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
	return mergeEngineResultsWithCap(outcomes, limit, false)
}

func resultHostForDiversity(rawURL string) string {
	parsed, err := url.Parse(strings.TrimSpace(rawURL))
	if err != nil {
		return ""
	}
	return strings.TrimPrefix(strings.ToLower(parsed.Hostname()), "www.")
}

func effectiveMultiSearchDeadline(req SearchRequest) time.Duration {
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
	return deadline
}

// SearchMulti executes the HTTP-first fast-path search funnel (built-in local
// HTTP free sources first; headless browser engines only when HTTP sources are
// absent or fail the quality gate), merging and deduplicating results within
// the caller's deadline.
func SearchMulti(
	ctx context.Context,
	headless *HeadlessPool,
	free *FreeSearchRunner,
	req SearchRequest,
) (SearchResponse, error) {
	return searchMultiWithBreaker(ctx, headless, free, nil, req)
}

func searchMultiWithBreaker(
	ctx context.Context,
	headless *HeadlessPool,
	free *FreeSearchRunner,
	breakers *engineBreakerRegistry,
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

	deadline := effectiveMultiSearchDeadline(req)
	searchCtx, cancel := context.WithTimeout(ctx, deadline)
	defer cancel()

	outcomes := make([]EngineSearchOutcome, 0, len(freeSources)+len(browserEngines))

	// Phase 1: HTTP-first fast path (zero Headless Chrome slots). If free HTTP
	// sources satisfy the quality gate on their own, return immediately without
	// launching Chromium.
	if free != nil && len(freeSources) > 0 {
		httpBudget := min(deadline/2, httpFirstMaxWait)
		if len(browserEngines) == 0 {
			httpBudget = deadline
		}
		httpCtx, httpCancel := context.WithTimeout(searchCtx, httpBudget)
		httpOutcomes := runFreeSourcesConcurrently(httpCtx, free, breakers, freeSources, req)
		httpCancel()
		outcomes = append(outcomes, httpOutcomes...)

		httpMerged, httpEngines := mergeEngineResultsWithCap(outcomes, req.Limit, len(req.Sites) > 0)
		if len(browserEngines) == 0 || passesLocalHTTPQualityGate(httpMerged, req) {
			return buildMultiSearchResponse(req, outcomes, httpMerged, httpEngines, headless, browserEngines, freeSources)
		}
	}

	// Phase 2: Headless browser fallback (runs only when HTTP-first was not
	// requested or did not satisfy the quality gate).
	if headless != nil && len(browserEngines) > 0 {
		browserOutcomes := runBrowserEnginesConcurrently(searchCtx, cancel, headless, breakers, browserEngines, req)
		outcomes = append(outcomes, browserOutcomes...)
	}

	merged, enginesUsed := mergeEngineResultsWithCap(outcomes, req.Limit, len(req.Sites) > 0)
	return buildMultiSearchResponse(req, outcomes, merged, enginesUsed, headless, browserEngines, freeSources)
}

func runFreeSourcesConcurrently(
	ctx context.Context,
	free *FreeSearchRunner,
	breakers *engineBreakerRegistry,
	freeSources []string,
	req SearchRequest,
) []EngineSearchOutcome {
	ch := make(chan EngineSearchOutcome, len(freeSources))
	var wg sync.WaitGroup
	for _, src := range freeSources {
		allowed, isProbe, skippedSig := breakers.allow(src)
		if !allowed {
			ch <- EngineSearchOutcome{Engine: src, Signal: skippedSig, Error: "circuit_open"}
			continue
		}
		wg.Add(1)
		go func(source string, probe bool) {
			defer wg.Done()
			recorded := false
			defer func() {
				if probe && !recorded {
					breakers.releaseProbe(source)
				}
			}()
			out := free.Search(ctx, source, req)
			if !(out.Signal == SignalError && errors.Is(ctx.Err(), context.Canceled)) {
				breakers.record(source, out, probe)
				recorded = true
			}
			ch <- out
		}(src, isProbe)
	}
	go func() {
		wg.Wait()
		close(ch)
	}()
	out := make([]EngineSearchOutcome, 0, len(freeSources))
	for item := range ch {
		out = append(out, item)
	}
	return out
}

func runBrowserEnginesConcurrently(
	searchCtx context.Context,
	cancel context.CancelFunc,
	headless *HeadlessPool,
	breakers *engineBreakerRegistry,
	browserEngines []string,
	req SearchRequest,
) []EngineSearchOutcome {
	if !headless.BrowserAvailable() {
		out := make([]EngineSearchOutcome, 0, len(browserEngines))
		for _, eng := range browserEngines {
			out = append(out, EngineSearchOutcome{Engine: eng, Signal: SignalError, Error: ErrBrowserUnavailable.Error()})
		}
		return out
	}

	outcomeCh := make(chan EngineSearchOutcome, len(browserEngines))
	workerSem := make(chan struct{}, maxConcurrentSearchPages)
	var wg sync.WaitGroup
	expected := 0
	for _, engine := range browserEngines {
		allowed, isProbe, skippedSig := breakers.allow(engine)
		if !allowed {
			outcomeCh <- EngineSearchOutcome{Engine: engine, Signal: skippedSig, Error: "circuit_open"}
			expected++
			continue
		}
		expected++
		wg.Add(1)
		go func(eng string, probe bool) {
			defer wg.Done()
			recorded := false
			defer func() {
				if probe && !recorded {
					breakers.releaseProbe(eng)
				}
			}()
			select {
			case workerSem <- struct{}{}:
				defer func() { <-workerSem }()
			case <-searchCtx.Done():
				outcomeCh <- EngineSearchOutcome{Engine: eng, Signal: SignalError, Error: searchCtx.Err().Error()}
				return
			}
			engineCtx, engCancel := context.WithTimeout(searchCtx, defaultPerEngineTimeout)
			defer engCancel()
			resp, err := headless.searchSingleEngine(engineCtx, eng, req)
			var out EngineSearchOutcome
			if err != nil {
				out = EngineSearchOutcome{Engine: eng, Signal: SignalError, Error: err.Error()}
			} else {
				out = EngineSearchOutcome{
					Engine:  eng,
					Signal:  resp.Signal,
					Count:   len(resp.Results),
					Results: resp.Results,
				}
			}
			// Grace-window or caller cancellations do not indicate an upstream
			// engine failure; avoid tripping healthy slower engines into cooldown.
			if !(err != nil && errors.Is(searchCtx.Err(), context.Canceled)) {
				breakers.record(eng, out, probe)
				recorded = true
			}
			outcomeCh <- out
		}(engine, isProbe)
	}

	go func() {
		wg.Wait()
		close(outcomeCh)
	}()

	outcomes := make([]EngineSearchOutcome, 0, expected)
	var graceTimer *time.Timer
	var graceCh <-chan time.Time
	defer func() {
		if graceTimer != nil {
			graceTimer.Stop()
		}
	}()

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
				if headless.opts.MultiSearchGraceWindow > 0 {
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
	return outcomes
}

func mergeEngineResultsWithCap(outcomes []EngineSearchOutcome, limit int, bypassDomainCap bool) ([]SearchResult, []string) {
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
				ordered = append(ordered, &mergedEntry{
					result:     item,
					engines:    map[string]struct{}{outcome.Engine: {}},
					rrfScore:   rrf,
					firstOrder: seq,
				})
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
	overflow := make([]*mergedEntry, 0, len(ordered))
	domainCount := make(map[string]int, limit)
	for _, entry := range ordered {
		if len(results) >= limit {
			break
		}
		host := resultHostForDiversity(entry.result.URL)
		if !bypassDomainCap && host != "" && domainCount[host] >= localMaxPerDomain {
			overflow = append(overflow, entry)
			continue
		}
		if host != "" {
			domainCount[host]++
		}
		results = append(results, entry.result)
	}
	for _, entry := range overflow {
		if len(results) >= limit {
			break
		}
		results = append(results, entry.result)
	}
	return results, enginesUsed
}

func buildMultiSearchResponse(
	req SearchRequest,
	outcomes []EngineSearchOutcome,
	merged []SearchResult,
	enginesUsed []string,
	headless *HeadlessPool,
	browserEngines []string,
	freeSources []string,
) (SearchResponse, error) {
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
