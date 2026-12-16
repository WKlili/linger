package webaccess

import (
	"context"
	"errors"
	"net/url"
	"slices"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"
)

const (
	// CapabilityMultiEngineSearch advertises multi-engine local browser +
	// parallel local free source search support on the loopback bridge.
	CapabilityMultiEngineSearch = "multi_engine_search"

	maxEnginesPerSearch        = 7
	maxConcurrentSearchPages   = 3
	defaultPerEngineTimeout    = 8 * time.Second
	defaultMultiSearchDeadline = 15 * time.Second
	minMultiSearchDeadline     = 2 * time.Second
	maxMultiSearchDeadline     = 25 * time.Second
	multiSearchGraceWindow     = 4 * time.Second
)

var (
	// SupportedSearchEngines lists all anonymous headless browser search engines.
	SupportedSearchEngines = []string{"google", "bing", "baidu", "brave_web", "sogou", "yahoo", "yandex"}
	// SupportedFreeSearchSources lists built-in keyless HTTP free sources run locally.
	SupportedFreeSearchSources = []string{"duckduckgo", "you"}
)

// EngineSearchOutcome summarizes one engine's participation in a multi-engine search.
type EngineSearchOutcome struct {
	Engine  string         `json:"engine"`
	Signal  string         `json:"signal"`
	Count   int            `json:"count"`
	Error   string         `json:"error,omitempty"`
	Results []SearchResult `json:"-"`
}

func buildEngineSearchURL(opts HeadlessOptions, engine string, req SearchRequest) string {
	if opts.EngineSearchURL != nil {
		if custom := opts.EngineSearchURL(engine, req); custom != "" {
			return custom
		}
	}
	switch engine {
	case "google":
		if opts.GoogleSearchURL != nil {
			return opts.GoogleSearchURL(req)
		}
		return buildGoogleSearchURL(req)
	case "bing":
		if opts.BingSearchURL != nil {
			return opts.BingSearchURL(req)
		}
		return buildBingSearchURL(req)
	case "baidu":
		return buildBaiduSearchURL(req)
	case "brave_web":
		return buildBraveWebSearchURL(req)
	case "sogou":
		return buildSogouSearchURL(req)
	case "yahoo":
		return buildYahooSearchURL(req)
	case "yandex":
		return buildYandexSearchURL(req)
	default:
		return ""
	}
}

func buildBaiduSearchURL(req SearchRequest) string {
	q := url.Values{}
	q.Set("wd", formatScopedQuery(req.Query, req.Sites))
	q.Set("rn", strconv.Itoa(min(max(req.Limit, 1), maxSearchLimit)))
	return "https://www.baidu.com/s?" + q.Encode()
}

func buildBraveWebSearchURL(req SearchRequest) string {
	q := url.Values{}
	q.Set("q", formatScopedQuery(req.Query, req.Sites))
	q.Set("source", "web")
	switch req.Recency {
	case "day":
		q.Set("tf", "pd")
	case "week":
		q.Set("tf", "pw")
	case "month":
		q.Set("tf", "pm")
	case "year":
		q.Set("tf", "py")
	}
	return "https://search.brave.com/search?" + q.Encode()
}

func buildSogouSearchURL(req SearchRequest) string {
	q := url.Values{}
	q.Set("query", formatScopedQuery(req.Query, req.Sites))
	return "https://www.sogou.com/web?" + q.Encode()
}

func buildYahooSearchURL(req SearchRequest) string {
	q := url.Values{}
	q.Set("p", formatScopedQuery(req.Query, req.Sites))
	switch req.Recency {
	case "day":
		q.Set("btf", "d")
	case "week":
		q.Set("btf", "w")
	case "month":
		q.Set("btf", "m")
	}
	return "https://search.yahoo.com/search?" + q.Encode()
}

func buildYandexSearchURL(req SearchRequest) string {
	q := url.Values{}
	q.Set("text", formatScopedQuery(req.Query, req.Sites))
	return "https://yandex.com/search/?" + q.Encode()
}

func isOpaqueRedirectURL(rawURL string) bool {
	parsed, err := url.Parse(strings.TrimSpace(rawURL))
	if err != nil {
		return false
	}
	host := strings.ToLower(parsed.Hostname())
	p := parsed.Path
	if (host == "www.baidu.com" || host == "baidu.com") && strings.HasPrefix(p, "/link") {
		return true
	}
	if (host == "www.sogou.com" || host == "sogou.com") && strings.HasPrefix(p, "/link") {
		return true
	}
	if host == "r.search.yahoo.com" || strings.HasSuffix(host, ".search.yahoo.com") && strings.Contains(p, "/RU=") {
		return true
	}
	return false
}

// normalizeResultURLForDedup normalizes a URL for cross-engine deduplication:
// lowercases host only (preserving path case), strips common tracking params
// (utm_*, gclid, fbclid), keeps other query params, and does not fold www or
// scheme. Returns ("", false) for opaque engine redirects that cannot be
// compared offline without probing.
func normalizeResultURLForDedup(rawURL string) (string, bool) {
	trimmed := strings.TrimSpace(rawURL)
	if trimmed == "" || isOpaqueRedirectURL(trimmed) {
		return "", false
	}
	parsed, err := url.Parse(trimmed)
	if err != nil || parsed.Host == "" {
		return "", false
	}
	scheme := strings.ToLower(parsed.Scheme)
	if scheme != "http" && scheme != "https" {
		return "", false
	}
	parsed.Scheme = scheme
	parsed.Host = strings.ToLower(parsed.Host)
	parsed.Fragment = ""
	if parsed.RawQuery != "" {
		vals := parsed.Query()
		for k := range vals {
			lower := strings.ToLower(k)
			if strings.HasPrefix(lower, "utm_") || lower == "gclid" || lower == "fbclid" {
				vals.Del(k)
			}
		}
		parsed.RawQuery = vals.Encode()
	}
	if len(parsed.Path) > 1 {
		parsed.Path = strings.TrimRight(parsed.Path, "/")
	}
	return parsed.String(), true
}

// mergeEngineResults fuses results across multiple engines using consensus
// count + Reciprocal Rank Fusion while leaving unresolved opaque redirect URLs
// intact without false deduplication.
func mergeEngineResults(outcomes []EngineSearchOutcome, limit int) ([]SearchResult, []string) {
	if limit <= 0 {
		limit = defaultSearchLimit
	}
	type mergedEntry struct {
		result     SearchResult
		engines    map[string]struct{}
		rrfScore   float64
		firstOrder int
	}
	byKey := make(map[string]*mergedEntry)
	ordered := make([]*mergedEntry, 0, limit*2)
	enginesUsed := make([]string, 0, len(outcomes))
	seq := 0

	for _, outcome := range outcomes {
		if len(outcome.Results) == 0 {
			continue
		}
		enginesUsed = append(enginesUsed, outcome.Engine)
		for rank, item := range outcome.Results {
			seq++
			rrf := 1.0 / float64(60+rank+1)
			key, dedupable := normalizeResultURLForDedup(item.URL)
			if item.Unresolved || !dedupable {
				entry := &mergedEntry{
					result:     item,
					engines:    map[string]struct{}{outcome.Engine: {}},
					rrfScore:   rrf,
					firstOrder: seq,
				}
				ordered = append(ordered, entry)
				continue
			}
			existing, ok := byKey[key]
			if !ok {
				entry := &mergedEntry{
					result:     item,
					engines:    map[string]struct{}{outcome.Engine: {}},
					rrfScore:   rrf,
					firstOrder: seq,
				}
				byKey[key] = entry
				ordered = append(ordered, entry)
				continue
			}
			existing.engines[outcome.Engine] = struct{}{}
			existing.rrfScore += rrf
			if len(item.Snippet) > len(existing.result.Snippet) {
				existing.result.Snippet = item.Snippet
			}
			if len(existing.result.Title) == 0 && len(item.Title) > 0 {
				existing.result.Title = item.Title
			}
		}
	}

	sort.SliceStable(ordered, func(i, j int) bool {
		ci, cj := len(ordered[i].engines), len(ordered[j].engines)
		if ci != cj {
			return ci > cj
		}
		if ordered[i].rrfScore != ordered[j].rrfScore {
			return ordered[i].rrfScore > ordered[j].rrfScore
		}
		return ordered[i].firstOrder < ordered[j].firstOrder
	})

	results := make([]SearchResult, 0, min(len(ordered), limit))
	for _, entry := range ordered {
		results = append(results, entry.result)
		if len(results) >= limit {
			break
		}
	}
	return results, enginesUsed
}

// SearchMulti concurrently runs selected anonymous headless browser engines
// (capped at max 3 concurrent browser pages on HeadlessPool.searchSem, up to
// 7 engines) together with built-in local HTTP free sources (DuckDuckGo,
// You.com), merging and deduplicating results within the caller's deadline.
func SearchMulti(
	ctx context.Context,
	headless *HeadlessPool,
	free *FreeSearchRunner,
	req SearchRequest,
) (SearchResponse, error) {
	req = normalizeSearchRequest(req)
	if req.Query == "" {
		return SearchResponse{}, errors.New("query is required")
	}
	browserEngines := filterUniqueAllowed(req.Sources, SupportedSearchEngines, maxEnginesPerSearch)
	freeSources := filterUniqueAllowed(req.FreeSources, SupportedFreeSearchSources, len(SupportedFreeSearchSources))
	if len(browserEngines) == 0 && len(freeSources) == 0 {
		browserEngines = []string{"google", "bing", "baidu"}
		freeSources = []string{"duckduckgo", "you"}
	}

	deadline := defaultMultiSearchDeadline
	if req.DeadlineMS > 0 {
		d := time.Duration(req.DeadlineMS) * time.Millisecond
		if d < minMultiSearchDeadline {
			d = minMultiSearchDeadline
		}
		if d > maxMultiSearchDeadline {
			d = maxMultiSearchDeadline
		}
		deadline = d
	}
	searchCtx, cancel := context.WithTimeout(ctx, deadline)
	defer cancel()

	totalJobs := len(browserEngines) + len(freeSources)
	outcomeCh := make(chan EngineSearchOutcome, totalJobs)

	var wg sync.WaitGroup
	// Launch local HTTP free sources immediately (zero browser slots).
	if free != nil {
		for _, source := range freeSources {
			wg.Add(1)
			go func(src string) {
				defer wg.Done()
				outcomeCh <- free.Search(searchCtx, src, req)
			}(source)
		}
	}

	// Launch browser engines against HeadlessPool.searchSem (max 3 concurrent
	// pages across all callers). Per-engine timeouts start inside
	// searchSingleEngine only AFTER acquiring searchSem and ensuring the
	// browser is started, so queued engines and cold Chromium startups do not
	// starve engine load budgets.
	if headless != nil && len(browserEngines) > 0 {
		if !headless.BrowserAvailable() {
			for _, eng := range browserEngines {
				outcomeCh <- EngineSearchOutcome{Engine: eng, Signal: SignalError, Error: ErrBrowserUnavailable.Error()}
			}
		} else {
			for _, engine := range browserEngines {
				wg.Add(1)
				go func(eng string) {
					defer wg.Done()
					resp, err := headless.searchSingleEngine(searchCtx, eng, req)
					if err != nil {
						outcomeCh <- EngineSearchOutcome{Engine: eng, Signal: SignalError, Error: err.Error()}
						return
					}
					outcomeCh <- EngineSearchOutcome{
						Engine:  eng,
						Signal:  resp.Signal,
						Count:   len(resp.Results),
						Results: resp.Results,
					}
				}(engine)
			}
		}
	}

	go func() {
		wg.Wait()
		close(outcomeCh)
	}()

	outcomes := make([]EngineSearchOutcome, 0, totalJobs)
	var graceTimer *time.Timer
	var graceCh <-chan time.Time
	defer func() {
		if graceTimer != nil {
			graceTimer.Stop()
		}
	}()

	expected := len(freeSources) + len(browserEngines)
	if free == nil {
		expected -= len(freeSources)
	}
	if headless == nil {
		expected -= len(browserEngines)
	}

collectLoop:
	for len(outcomes) < expected {
		select {
		case out, ok := <-outcomeCh:
			if !ok {
				break collectLoop
			}
			outcomes = append(outcomes, out)
			if len(out.Results) > 0 && graceTimer == nil && len(outcomes) < expected {
				grace := multiSearchGraceWindow
				if headless != nil && headless.opts.MultiSearchGraceWindow > 0 {
					grace = headless.opts.MultiSearchGraceWindow
				}
				graceTimer = time.NewTimer(grace)
				graceCh = graceTimer.C
			}
		case <-graceCh:
			cancel()
			break collectLoop
		case <-searchCtx.Done():
			break collectLoop
		}
	}

	merged, enginesUsed := mergeEngineResults(outcomes, req.Limit)
	primaryEngine := ""
	if len(enginesUsed) > 0 {
		primaryEngine = enginesUsed[0]
	} else if len(outcomes) > 0 {
		primaryEngine = outcomes[0].Engine
	}

	signal := SignalOK
	if len(merged) == 0 {
		anyOK := false
		anyCaptcha := false
		for _, o := range outcomes {
			if o.Signal == SignalOK {
				anyOK = true
			}
			if o.Signal == SignalCaptcha {
				anyCaptcha = true
			}
		}
		switch {
		case anyOK:
			signal = SignalOK
		case anyCaptcha:
			signal = SignalCaptcha
		case len(browserEngines) > 0 && headless != nil && !headless.BrowserAvailable():
			return SearchResponse{}, ErrBrowserUnavailable
		default:
			signal = SignalError
		}
	}

	return SearchResponse{
		Channel:     ChannelAnonymousHeadless,
		Engine:      primaryEngine,
		EnginesUsed: enginesUsed,
		Engines:     outcomes,
		Query:       req.Query,
		Signal:      signal,
		Results:     merged,
	}, nil
}

func filterUniqueAllowed(raw []string, allowed []string, maxLen int) []string {
	seen := make(map[string]struct{}, len(raw))
	out := make([]string, 0, min(len(raw), maxLen))
	for _, item := range raw {
		v := strings.ToLower(strings.TrimSpace(item))
		if v == "" || !slices.Contains(allowed, v) {
			continue
		}
		if _, dup := seen[v]; dup {
			continue
		}
		seen[v] = struct{}{}
		out = append(out, v)
		if len(out) >= maxLen {
			break
		}
	}
	return out
}
