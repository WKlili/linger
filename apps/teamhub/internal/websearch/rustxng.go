package websearch

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"net/url"
	"slices"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"
	"unicode"

	"golang.org/x/sync/singleflight"
)

const (
	rustXNGCallTimeout          = 6 * time.Second
	rustXNGSoftTTL              = 3 * time.Minute
	rustXNGHardTTL              = 15 * time.Minute
	rustXNGCacheCapacity        = 1024
	rustXNGBreakerFailures      = 3
	rustXNGBreakerCooldown      = 30 * time.Second
	rustXNGMaxPerDomain         = 2
	rustXNGQualityMinResults    = 5
	rustXNGFilteredMinResults   = 2
	rustXNGMaxResponseBytes     = 4 << 20
	rustXNGDefaultHanThreshold  = 0.25
	rustXNGConsensusBonusWeight = 0.005
	rustXNGMaxEnginesUsed       = 32
	rustXNGMaxEngineNameRunes   = 64
)

var trackingQueryParams = map[string]struct{}{
	"fbclid":       {},
	"gclid":        {},
	"yclid":        {},
	"mc_cid":       {},
	"mc_eid":       {},
	"ref":          {},
	"ref_src":      {},
	"spm":          {},
	"vd_source":    {},
	"from":         {},
	"share_source": {},
	"igshid":       {},
	"_hsenc":       {},
	"mkt_tok":      {},
}

type rustXNGCacheEntry struct {
	outcome    Outcome
	softExpiry time.Time
	hardExpiry time.Time
	touchedAt  time.Time
}

type rustXNGBreaker struct {
	mu           sync.Mutex
	consecutive  int
	openUntil    time.Time
	halfOpenBusy bool
}

func (b *rustXNGBreaker) allow(now time.Time) (ok bool, isProbe bool) {
	b.mu.Lock()
	defer b.mu.Unlock()
	if b.openUntil.IsZero() {
		return true, false
	}
	if now.Before(b.openUntil) {
		return false, false
	}
	if b.halfOpenBusy {
		return false, false
	}
	b.halfOpenBusy = true
	return true, true
}

func (b *rustXNGBreaker) recordSuccess(isProbe bool) {
	b.mu.Lock()
	defer b.mu.Unlock()
	if isProbe {
		b.halfOpenBusy = false
	}
	b.consecutive = 0
	b.openUntil = time.Time{}
}

func (b *rustXNGBreaker) recordFailure(now time.Time, isProbe bool) {
	b.mu.Lock()
	defer b.mu.Unlock()
	if isProbe {
		b.halfOpenBusy = false
	}
	b.consecutive++
	if isProbe || b.consecutive >= rustXNGBreakerFailures {
		b.openUntil = now.Add(rustXNGBreakerCooldown)
	}
}

type rustXNGClient struct {
	baseURL string
	client  *http.Client
	logger  *slog.Logger
	now     func() time.Time

	sf      singleflight.Group
	breaker rustXNGBreaker

	cacheMu sync.RWMutex
	cache   map[string]rustXNGCacheEntry
}

func newRustXNGClient(baseURL string, customClient *http.Client, logger *slog.Logger) *rustXNGClient {
	trimmed := strings.TrimRight(strings.TrimSpace(baseURL), "/")
	if trimmed == "" {
		return nil
	}
	client := customClient
	if client == nil {
		transport := http.DefaultTransport.(*http.Transport).Clone()
		transport.MaxIdleConns = 128
		transport.MaxIdleConnsPerHost = 64
		transport.MaxConnsPerHost = 64
		transport.IdleConnTimeout = 90 * time.Second
		transport.TLSHandshakeTimeout = 3 * time.Second
		client = &http.Client{
			Transport: transport,
			Timeout:   rustXNGCallTimeout,
		}
	}
	if logger == nil {
		logger = slog.Default()
	}
	return &rustXNGClient{
		baseURL: trimmed,
		client:  client,
		logger:  logger,
		now:     time.Now,
		cache:   make(map[string]rustXNGCacheEntry, 64),
	}
}

type rustXNGSearchPayload struct {
	Results             []rustXNGSearchItem `json:"results"`
	UnresponsiveEngines []any               `json:"unresponsive_engines"`
}

type rustXNGSearchItem struct {
	Title         string   `json:"title"`
	URL           string   `json:"url"`
	Content       string   `json:"content"`
	Engine        string   `json:"engine"`
	Engines       []string `json:"engines"`
	PublishedDate any      `json:"publishedDate"`
}

// Search executes the 4-step fast-first HTTP metasearch funnel:
//  1. L1 SWR cache lookup + singleflight coalescing (detached context so one
//     caller cancellation never aborts waiting peers).
//  2. RustXNG HTTP query with per-service circuit breaker and Unicode Han
//     script locale routing.
//  3. URL canonicalization, weighted RRF consensus ranking, and per-domain
//     diversity cap (bypassed when sites filter is set).
//  4. Quality gate checking minimum clean result count and snippet density
//     before accepting the result; failing returns passed=false so the caller
//     can seamlessly escalate to Local Computer browser fallback.
func (c *rustXNGClient) Search(ctx context.Context, req Request) (Outcome, bool, error) {
	if c == nil {
		return Outcome{}, false, nil
	}
	key := rustXNGCacheKey(req)
	now := c.now()

	if cached, state := c.getCache(key, now); state == cacheFresh {
		return cached, true, nil
	} else if state == cacheStale {
		go c.refreshDetached(key, req)
		return cached, true, nil
	}

	ch := c.sf.DoChan(key, func() (any, error) {
		execCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), rustXNGCallTimeout)
		defer cancel()
		return c.execute(execCtx, key, req)
	})

	select {
	case <-ctx.Done():
		return Outcome{}, false, ctx.Err()
	case res := <-ch:
		if res.Err != nil {
			return Outcome{}, false, res.Err
		}
		execRes := res.Val.(rustXNGExecResult)
		return execRes.outcome, execRes.passed, nil
	}
}

type cacheState uint8

const (
	cacheMiss cacheState = iota
	cacheFresh
	cacheStale
)

type rustXNGExecResult struct {
	outcome Outcome
	passed  bool
}

func (c *rustXNGClient) refreshDetached(key string, req Request) {
	_, _, _ = c.sf.Do(key, func() (any, error) {
		execCtx, cancel := context.WithTimeout(context.Background(), rustXNGCallTimeout)
		defer cancel()
		return c.execute(execCtx, key, req)
	})
}

func (c *rustXNGClient) execute(ctx context.Context, key string, req Request) (rustXNGExecResult, error) {
	now := c.now()
	allowed, isProbe := c.breaker.allow(now)
	if !allowed {
		c.logger.Debug("web_search.rustxng_circuit_open")
		return rustXNGExecResult{passed: false}, nil
	}

	raw, err := c.fetch(ctx, req)
	if err != nil {
		c.breaker.recordFailure(c.now(), isProbe)
		c.logger.Warn("web_search.rustxng_failed", "error", err.Error())
		return rustXNGExecResult{passed: false}, nil
	}
	c.breaker.recordSuccess(isProbe)

	results, enginesUsed := fuseRustXNGResults(raw.Results, req.Limit, len(req.Sites) > 0)
	if !passesQualityGate(results, req) {
		c.logger.Debug("web_search.rustxng_quality_gate_missed", "count", len(results), "limit", req.Limit)
		return rustXNGExecResult{passed: false}, nil
	}

	outcome := Outcome{
		Backend:     RustXNG,
		Results:     results,
		EnginesUsed: enginesUsed,
	}
	c.putCache(key, outcome, c.now())
	return rustXNGExecResult{outcome: outcome, passed: true}, nil
}

func (c *rustXNGClient) fetch(ctx context.Context, req Request) (rustXNGSearchPayload, error) {
	q := formatRustXNGQuery(req.Query, req.Sites)
	params := url.Values{}
	params.Set("q", q)
	params.Set("format", "json")
	params.Set("language", detectSearchLanguage(req.Query))
	if req.Recency != "" {
		params.Set("time_range", req.Recency)
	}

	httpReq, err := http.NewRequestWithContext(ctx, http.MethodGet, c.baseURL+"/search?"+params.Encode(), nil)
	if err != nil {
		return rustXNGSearchPayload{}, err
	}
	httpReq.Header.Set("Accept", "application/json")

	resp, err := c.client.Do(httpReq)
	if err != nil {
		return rustXNGSearchPayload{}, err
	}
	defer func() { _ = resp.Body.Close() }()

	if resp.StatusCode != http.StatusOK {
		_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 4096))
		return rustXNGSearchPayload{}, fmt.Errorf("rustxng http_%d", resp.StatusCode)
	}

	body, err := io.ReadAll(io.LimitReader(resp.Body, rustXNGMaxResponseBytes))
	if err != nil {
		return rustXNGSearchPayload{}, err
	}
	var payload rustXNGSearchPayload
	if err := json.Unmarshal(body, &payload); err != nil {
		return rustXNGSearchPayload{}, err
	}
	return payload, nil
}

func (c *rustXNGClient) getCache(key string, now time.Time) (Outcome, cacheState) {
	c.cacheMu.RLock()
	entry, ok := c.cache[key]
	c.cacheMu.RUnlock()
	if !ok || !now.Before(entry.hardExpiry) {
		return Outcome{}, cacheMiss
	}
	if now.Before(entry.softExpiry) {
		return cloneOutcome(entry.outcome), cacheFresh
	}
	return cloneOutcome(entry.outcome), cacheStale
}

func (c *rustXNGClient) putCache(key string, outcome Outcome, now time.Time) {
	c.cacheMu.Lock()
	defer c.cacheMu.Unlock()
	if len(c.cache) >= rustXNGCacheCapacity {
		c.evictCacheLocked(now)
	}
	c.cache[key] = rustXNGCacheEntry{
		outcome:    cloneOutcome(outcome),
		softExpiry: now.Add(rustXNGSoftTTL),
		hardExpiry: now.Add(rustXNGHardTTL),
		touchedAt:  now,
	}
}

func (c *rustXNGClient) evictCacheLocked(now time.Time) {
	for k, v := range c.cache {
		if !now.Before(v.hardExpiry) {
			delete(c.cache, k)
		}
	}
	if len(c.cache) < rustXNGCacheCapacity {
		return
	}
	var oldestKey string
	var oldestTime time.Time
	for k, v := range c.cache {
		if oldestKey == "" || v.touchedAt.Before(oldestTime) {
			oldestKey = k
			oldestTime = v.touchedAt
		}
	}
	if oldestKey != "" {
		delete(c.cache, oldestKey)
	}
}

func cloneOutcome(in Outcome) Outcome {
	out := Outcome{
		Backend:     in.Backend,
		Results:     slices.Clone(in.Results),
		EnginesUsed: slices.Clone(in.EnginesUsed),
	}
	return out
}

func rustXNGCacheKey(req Request) string {
	normalizedQuery := strings.ToLower(strings.Join(strings.Fields(req.Query), " "))
	sites := slices.Clone(req.Sites)
	sort.Strings(sites)
	return strings.Join([]string{
		normalizedQuery,
		strconv.Itoa(req.Limit),
		req.Recency,
		strings.Join(sites, ","),
		detectSearchLanguage(req.Query),
	}, "|")
}

// detectSearchLanguage inspects Unicode script ratios so routing never relies
// on language keyword lists. Queries containing Japanese Kana or Korean Hangul
// defer to RustXNG's native "auto" detection; Han-dominant queries without Kana
// route to "zh-CN"; all other scripts use "auto" so non-English Latin/Cyrillic
// queries are never forced to "en-US".
func detectSearchLanguage(query string) string {
	var letters, han int
	for _, r := range query {
		if unicode.Is(unicode.Hiragana, r) || unicode.Is(unicode.Katakana, r) || unicode.Is(unicode.Hangul, r) {
			return "auto"
		}
		if unicode.Is(unicode.Han, r) {
			han++
			letters++
		} else if unicode.IsLetter(r) {
			letters++
		}
	}
	if letters > 0 && float64(han)/float64(letters) >= rustXNGDefaultHanThreshold {
		return "zh-CN"
	}
	return "auto"
}

func formatRustXNGQuery(query string, sites []string) string {
	if len(sites) == 0 {
		return query
	}
	if len(sites) == 1 {
		return query + " site:" + sites[0]
	}
	clauses := make([]string, len(sites))
	for i, s := range sites {
		clauses[i] = "site:" + s
	}
	return query + " (" + strings.Join(clauses, " OR ") + ")"
}

// canonicalizeSearchURL produces a dedup key and clean host by lowercasing
// scheme/host, stripping fragments, tracking query parameters, and trailing
// slashes, and folding a leading "www." for deduplication only.
func canonicalizeSearchURL(rawURL string) (dedupKey string, host string, ok bool) {
	trimmed := strings.TrimSpace(rawURL)
	if trimmed == "" {
		return "", "", false
	}
	parsed, err := url.Parse(trimmed)
	if err != nil || parsed.Host == "" {
		return "", "", false
	}
	scheme := strings.ToLower(parsed.Scheme)
	if scheme != "http" && scheme != "https" {
		return "", "", false
	}
	h := strings.ToLower(parsed.Hostname())
	if h == "" {
		return "", "", false
	}
	normHost := strings.TrimPrefix(h, "www.")
	normPath := parsed.EscapedPath()
	if len(normPath) > 1 {
		normPath = strings.TrimRight(normPath, "/")
	}
	q := parsed.Query()
	for k := range q {
		lk := strings.ToLower(k)
		if strings.HasPrefix(lk, "utm_") {
			q.Del(k)
			continue
		}
		if _, drop := trackingQueryParams[lk]; drop {
			q.Del(k)
		}
	}
	key := "https://" + normHost + normPath
	if encoded := q.Encode(); encoded != "" {
		key += "?" + encoded
	}
	return key, normHost, true
}

func fuseRustXNGResults(items []rustXNGSearchItem, limit int, bypassDomainCap bool) ([]Result, []string) {
	if limit <= 0 {
		limit = DefaultLimit
	}
	type candidate struct {
		result     Result
		host       string
		engines    map[string]struct{}
		score      float64
		firstOrder int
	}

	byKey := make(map[string]*candidate, len(items))
	ordered := make([]*candidate, 0, len(items))

	for rank, item := range items {
		rawURL := strings.TrimSpace(item.URL)
		title := plainText(item.Title, maxTitleRunes)
		if !webURL(rawURL) || title == "" {
			continue
		}
		dedupKey, host, ok := canonicalizeSearchURL(rawURL)
		if !ok {
			continue
		}
		snippet := plainText(item.Content, maxSnippetRunes)
		published := parsePublishedDate(item.PublishedDate)

		engs := item.Engines
		if len(engs) == 0 && strings.TrimSpace(item.Engine) != "" {
			engs = []string{item.Engine}
		}

		rrf := 1.0 / float64(60+rank+1)
		existing, exists := byKey[dedupKey]
		if !exists {
			engSet := make(map[string]struct{}, max(len(engs), 1))
			for _, e := range engs {
				if trimmed := truncateRunes(strings.TrimSpace(e), rustXNGMaxEngineNameRunes); trimmed != "" {
					engSet[trimmed] = struct{}{}
				}
			}
			cand := &candidate{
				result: Result{
					Title:       title,
					URL:         rawURL,
					Snippet:     snippet,
					PublishedAt: published,
				},
				host:       host,
				engines:    engSet,
				score:      rrf * float64(max(len(engSet), 1)),
				firstOrder: rank,
			}
			byKey[dedupKey] = cand
			ordered = append(ordered, cand)
			continue
		}
		for _, e := range engs {
			if trimmed := truncateRunes(strings.TrimSpace(e), rustXNGMaxEngineNameRunes); trimmed != "" {
				existing.engines[trimmed] = struct{}{}
			}
		}
		existing.score += rrf
		if len(snippet) > len(existing.result.Snippet) {
			existing.result.Snippet = snippet
		}
		if existing.result.PublishedAt == "" && published != "" {
			existing.result.PublishedAt = published
		}
	}

	for _, c := range ordered {
		if len(c.engines) >= 2 {
			c.score += rustXNGConsensusBonusWeight * float64(len(c.engines)-1)
		}
	}

	sort.SliceStable(ordered, func(i, j int) bool {
		if ordered[i].score != ordered[j].score {
			return ordered[i].score > ordered[j].score
		}
		return ordered[i].firstOrder < ordered[j].firstOrder
	})

	selected := make([]*candidate, 0, min(len(ordered), limit))
	overflow := make([]*candidate, 0, len(ordered))
	domainCount := make(map[string]int, limit)

	for _, cand := range ordered {
		if len(selected) >= limit {
			break
		}
		if !bypassDomainCap && domainCount[cand.host] >= rustXNGMaxPerDomain {
			overflow = append(overflow, cand)
			continue
		}
		domainCount[cand.host]++
		selected = append(selected, cand)
	}
	for _, cand := range overflow {
		if len(selected) >= limit {
			break
		}
		selected = append(selected, cand)
	}

	results := make([]Result, 0, len(selected))
	engineCounts := make(map[string]int)
	for _, cand := range selected {
		results = append(results, cand.result)
		for eng := range cand.engines {
			engineCounts[eng]++
		}
	}
	enginesUsed := make([]string, 0, len(engineCounts))
	for eng := range engineCounts {
		enginesUsed = append(enginesUsed, eng)
	}
	sort.Slice(enginesUsed, func(i, j int) bool {
		if engineCounts[enginesUsed[i]] != engineCounts[enginesUsed[j]] {
			return engineCounts[enginesUsed[i]] > engineCounts[enginesUsed[j]]
		}
		return enginesUsed[i] < enginesUsed[j]
	})
	if len(enginesUsed) > rustXNGMaxEnginesUsed {
		enginesUsed = enginesUsed[:rustXNGMaxEnginesUsed]
	}
	return results, enginesUsed
}

func passesQualityGate(results []Result, req Request) bool {
	minRequired := min(req.Limit, rustXNGQualityMinResults)
	if len(req.Sites) > 0 || req.Recency != "" {
		minRequired = min(req.Limit, rustXNGFilteredMinResults)
	}
	if minRequired <= 0 {
		minRequired = 1
	}
	if len(results) < minRequired {
		return false
	}
	nonEmptySnippets := 0
	for _, r := range results {
		if strings.TrimSpace(r.Snippet) != "" {
			nonEmptySnippets++
		}
	}
	return nonEmptySnippets*2 >= len(results)
}

func parsePublishedDate(raw any) string {
	s, ok := raw.(string)
	if !ok {
		return ""
	}
	s = strings.TrimSpace(s)
	if s == "" || strings.EqualFold(s, "none") || strings.EqualFold(s, "null") {
		return ""
	}
	return truncateRunes(s, maxDateRunes)
}
