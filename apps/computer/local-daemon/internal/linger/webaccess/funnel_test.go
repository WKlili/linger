package webaccess

import (
	"context"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

func buildMockDDGHTML(count int, domain string) string {
	var b strings.Builder
	b.WriteString("<html><body>")
	for i := 0; i < count; i++ {
		host := domain
		if host == "" {
			host = fmt.Sprintf("site-%d.example.org", i)
		}
		fmt.Fprintf(&b, `<div class="result"><a class="result__a" href="https://%s/post/%d">Title %d</a><div class="result__snippet">Useful snippet text number %d for verification.</div></div>`, host, i, i, i)
	}
	b.WriteString("</body></html>")
	return b.String()
}

func TestSearchMultiHTTPFirstSkipsHeadlessWhenQualityGatePasses(t *testing.T) {
	// Deliberately point browser detection at an empty executable so any
	// accidental Phase 2 headless invocation would return browser_unavailable.
	withMockBrowserExec(t, "")
	ddgSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		_, _ = w.Write([]byte(buildMockDDGHTML(8, "")))
	}))
	defer ddgSrv.Close()

	pool := NewHeadlessPool(HeadlessOptions{})
	free := NewFreeSearchRunner(FreeSearchOptions{
		Client:             &http.Client{Timeout: 2 * time.Second},
		DuckDuckGoEndpoint: ddgSrv.URL,
		Timeout:            2 * time.Second,
	})

	resp, err := SearchMulti(context.Background(), pool, free, SearchRequest{
		Query:       "fast http first query",
		Limit:       10,
		Sources:     []string{"google", "bing", "baidu"},
		FreeSources: []string{"duckduckgo"},
		DeadlineMS:  4000,
	})
	if err != nil {
		t.Fatalf("SearchMulti returned error: %v", err)
	}
	if resp.Signal != SignalOK || len(resp.Results) != 8 {
		t.Fatalf("unexpected response: signal=%s len=%d", resp.Signal, len(resp.Results))
	}
	// Only duckduckgo should appear in Engines; headless engines must not have run.
	if len(resp.Engines) != 1 || resp.Engines[0].Engine != "duckduckgo" {
		t.Fatalf("expected only duckduckgo to run, got outcomes: %+v", resp.Engines)
	}
}

func TestSearchFunnelCoalescesAndCaches(t *testing.T) {
	var hits atomic.Int32
	started := make(chan struct{}, 1)
	release := make(chan struct{})
	ddgSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		if hits.Add(1) == 1 {
			started <- struct{}{}
			<-release
		}
		_, _ = w.Write([]byte(buildMockDDGHTML(6, "")))
	}))
	defer ddgSrv.Close()

	free := NewFreeSearchRunner(FreeSearchOptions{
		Client:             &http.Client{Timeout: 2 * time.Second},
		DuckDuckGoEndpoint: ddgSrv.URL,
		Timeout:            2 * time.Second,
	})
	funnel := newSearchFunnel(context.Background())
	req := SearchRequest{
		Query:       "coalesced query",
		Limit:       10,
		Sources:     []string{"google", "bing"},
		FreeSources: []string{"duckduckgo"},
	}

	var wg sync.WaitGroup
	errs := make(chan error, 10)
	runOne := func() {
		defer wg.Done()
		resp, err := funnel.Search(context.Background(), nil, free, req)
		if err != nil {
			errs <- err
			return
		}
		if len(resp.Results) != 6 {
			errs <- fmt.Errorf("len=%d, want 6", len(resp.Results))
		}
	}
	wg.Add(1)
	go runOne()
	<-started
	for i := 0; i < 9; i++ {
		wg.Add(1)
		go runOne()
	}
	close(release)
	wg.Wait()
	close(errs)
	for err := range errs {
		t.Fatalf("concurrent funnel search failed: %v", err)
	}
	if got := hits.Load(); got != 1 {
		t.Fatalf("upstream hits = %d, want 1", got)
	}

	// Second call hits fresh SWR cache with 0 upstream calls.
	if resp, err := funnel.Search(context.Background(), nil, free, req); err != nil || len(resp.Results) != 6 {
		t.Fatalf("cache hit failed: err=%v len=%d", err, len(resp.Results))
	}
	if got := hits.Load(); got != 1 {
		t.Fatalf("upstream hits after cache = %d, want 1", got)
	}
}

func TestEngineBreakerSkipsCaptchaAndRecovers(t *testing.T) {
	reg := newEngineBreakerRegistry()
	now := time.Date(2026, 12, 8, 12, 0, 0, 0, time.UTC)
	reg.nowFunc = func() time.Time { return now }

	allowed, probe, _ := reg.allow("google")
	if !allowed || probe {
		t.Fatalf("initial allow = (%v, %v), want (true, false)", allowed, probe)
	}
	reg.record("google", EngineSearchOutcome{Engine: "google", Signal: SignalCaptcha}, false)

	// Immediately after CAPTCHA, google is skipped without calling upstream.
	allowed, _, skippedSig := reg.allow("google")
	if allowed || skippedSig != SignalCaptcha {
		t.Fatalf("while open allow=(%v, %q), want (false, captcha)", allowed, skippedSig)
	}

	// After cooldown elapses, exactly one half-open probe is permitted.
	now = now.Add(captchaCooldownTiers[0] + time.Second)
	allowed1, probe1, _ := reg.allow("google")
	allowed2, _, _ := reg.allow("google")
	if !allowed1 || !probe1 || allowed2 {
		t.Fatalf("half-open lock broken: first=(%v,%v) second=%v", allowed1, probe1, allowed2)
	}

	// Probe succeeds -> breaker closes.
	reg.record("google", EngineSearchOutcome{Engine: "google", Signal: SignalOK, Count: 5}, true)
	allowed3, probe3, _ := reg.allow("google")
	if !allowed3 || probe3 {
		t.Fatalf("after recovery allow=(%v,%v), want (true,false)", allowed3, probe3)
	}
}

func TestEngineBreakerReleaseProbePreventsWedge(t *testing.T) {
	reg := newEngineBreakerRegistry()
	now := time.Date(2026, 12, 8, 12, 0, 0, 0, time.UTC)
	reg.nowFunc = func() time.Time { return now }

	reg.record("bing", EngineSearchOutcome{Engine: "bing", Signal: SignalCaptcha}, false)
	now = now.Add(captchaCooldownTiers[0] + time.Second)

	allowed, isProbe, _ := reg.allow("bing")
	if !allowed || !isProbe {
		t.Fatalf("expected first half-open probe, got (%v, %v)", allowed, isProbe)
	}
	// Simulate probe canceled before executing upstream: releaseProbe must clear halfOpenProbing.
	reg.releaseProbe("bing")

	allowedAgain, isProbeAgain, _ := reg.allow("bing")
	if !allowedAgain || !isProbeAgain {
		t.Fatalf("probe wedged after releaseProbe: got (%v, %v), want (true, true)", allowedAgain, isProbeAgain)
	}
	reg.record("bing", EngineSearchOutcome{Engine: "bing", Signal: SignalOK, Count: 3}, true)
	allowedClosed, isProbeClosed, _ := reg.allow("bing")
	if !allowedClosed || isProbeClosed {
		t.Fatalf("expected closed breaker after successful probe, got (%v, %v)", allowedClosed, isProbeClosed)
	}
}

func TestMergeEngineResultsDomainCapAndSitesBypass(t *testing.T) {
	outcomes := []EngineSearchOutcome{
		{
			Engine: "duckduckgo",
			Signal: SignalOK,
			Count:  6,
			Results: []SearchResult{
				{Title: "GH 1", URL: "https://github.com/a/1", Snippet: "s1"},
				{Title: "GH 2", URL: "https://github.com/a/2", Snippet: "s2"},
				{Title: "GH 3", URL: "https://github.com/a/3", Snippet: "s3"},
				{Title: "GH 4", URL: "https://github.com/a/4", Snippet: "s4"},
				{Title: "Other 1", URL: "https://docs.rs/axum", Snippet: "s5"},
				{Title: "Other 2", URL: "https://rust-lang.org/learn", Snippet: "s6"},
			},
		},
	}

	capped, _ := mergeEngineResultsWithCap(outcomes, 4, false)
	ghCount := 0
	for _, r := range capped {
		if resultHostForDiversity(r.URL) == "github.com" {
			ghCount++
		}
	}
	if ghCount != localMaxPerDomain {
		t.Fatalf("capped github.com count = %d, want %d", ghCount, localMaxPerDomain)
	}

	uncapped, _ := mergeEngineResultsWithCap(outcomes, 4, true)
	ghUncapped := 0
	for _, r := range uncapped {
		if resultHostForDiversity(r.URL) == "github.com" {
			ghUncapped++
		}
	}
	if ghUncapped != 4 {
		t.Fatalf("bypassed sites github.com count = %d, want 4", ghUncapped)
	}

	// Unresolved opaque engine redirects (e.g., baidu.com/link?url=...) must
	// not be collapsed onto the redirect host by the per-host diversity cap.
	opaqueOutcomes := []EngineSearchOutcome{
		{
			Engine: "baidu",
			Signal: SignalOK,
			Count:  4,
			Results: []SearchResult{
				{Title: "Baidu 1", URL: "https://www.baidu.com/link?url=opaque1", Snippet: "s1", Unresolved: true},
				{Title: "Baidu 2", URL: "https://www.baidu.com/link?url=opaque2", Snippet: "s2", Unresolved: true},
				{Title: "Baidu 3", URL: "https://www.baidu.com/link?url=opaque3", Snippet: "s3", Unresolved: true},
				{Title: "Baidu 4", URL: "https://www.baidu.com/link?url=opaque4", Snippet: "s4", Unresolved: true},
			},
		},
		{
			Engine: "bing",
			Signal: SignalOK,
			Count:  1,
			Results: []SearchResult{
				{Title: "Bing Low", URL: "https://other.example/low", Snippet: "s5"},
			},
		},
	}
	mergedOpaque, _ := mergeEngineResultsWithCap(opaqueOutcomes, 4, false)
	baiduCount := 0
	for _, r := range mergedOpaque {
		if strings.Contains(r.URL, "baidu.com/link") {
			baiduCount++
		}
	}
	if baiduCount != 3 {
		t.Fatalf("opaque baidu redirect count in top 4 = %d, want 3 (top 3 baidu + rank-1 bing); got %+v", baiduCount, mergedOpaque)
	}
}

func TestSearchFunnelBaseCtxCancelsDetachedFlight(t *testing.T) {
	baseCtx, baseCancel := context.WithCancel(context.Background())
	inFlight := make(chan struct{}, 1)
	canceled := make(chan struct{}, 1)
	releaseHandler := make(chan struct{})
	ddgSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = io.Copy(io.Discard, r.Body)
		inFlight <- struct{}{}
		select {
		case <-r.Context().Done():
			canceled <- struct{}{}
		case <-releaseHandler:
		}
		w.WriteHeader(http.StatusServiceUnavailable)
	}))
	defer func() {
		close(releaseHandler)
		ddgSrv.Close()
	}()

	free := NewFreeSearchRunner(FreeSearchOptions{
		Client:             &http.Client{Timeout: 5 * time.Second},
		DuckDuckGoEndpoint: ddgSrv.URL,
		Timeout:            5 * time.Second,
	})
	funnel := newSearchFunnel(baseCtx)
	reqCtx, reqCancel := context.WithCancel(context.Background())
	done := make(chan error, 1)
	go func() {
		_, err := funnel.Search(reqCtx, nil, free, SearchRequest{
			Query:       "shutdown test",
			FreeSources: []string{"duckduckgo"},
			DeadlineMS:  5000,
		})
		done <- err
	}()
	<-inFlight
	// Per-request cancel detaches caller without killing the shared flight.
	reqCancel()
	if err := <-done; err == nil {
		t.Fatalf("expected caller cancel error")
	}
	select {
	case <-canceled:
		t.Fatalf("caller cancel must not cancel detached singleflight")
	case <-time.After(50 * time.Millisecond):
	}
	// Bridge shutdown (baseCancel) must immediately cancel the detached flight.
	baseCancel()
	select {
	case <-canceled:
	case <-time.After(2 * time.Second):
		t.Fatalf("baseCtx cancel did not propagate to detached singleflight")
	}
}

func TestSearchFunnelSWRStaleRefreshAndHardExpiry(t *testing.T) {
	var hits atomic.Int32
	refreshed := make(chan struct{}, 2)
	ddgSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		n := hits.Add(1)
		_, _ = w.Write([]byte(buildMockDDGHTML(6, fmt.Sprintf("v%d.example.org", n))))
		if n >= 2 {
			select {
			case refreshed <- struct{}{}:
			default:
			}
		}
	}))
	defer ddgSrv.Close()

	free := NewFreeSearchRunner(FreeSearchOptions{
		Client:             &http.Client{Timeout: 2 * time.Second},
		DuckDuckGoEndpoint: ddgSrv.URL,
		Timeout:            2 * time.Second,
	})
	funnel := newSearchFunnel(context.Background())
	var mu sync.Mutex
	now := time.Date(2026, 12, 16, 10, 0, 0, 0, time.UTC)
	funnel.nowFunc = func() time.Time {
		mu.Lock()
		defer mu.Unlock()
		return now
	}
	advance := func(d time.Duration) {
		mu.Lock()
		now = now.Add(d)
		mu.Unlock()
	}

	req := SearchRequest{Query: "swr lifecycle", Limit: 10, FreeSources: []string{"duckduckgo"}}
	first, err := funnel.Search(context.Background(), nil, free, req)
	if err != nil || len(first.Results) == 0 || !strings.Contains(first.Results[0].URL, "v1.example.org") {
		t.Fatalf("initial search = %+v err=%v", first, err)
	}

	// Past soft TTL (3m) but within hard TTL (15m): serves stale v1 and triggers background refresh to v2.
	advance(localCacheSoftTTL + time.Second)
	staleResp, err := funnel.Search(context.Background(), nil, free, req)
	if err != nil || !strings.Contains(staleResp.Results[0].URL, "v1.example.org") {
		t.Fatalf("expected stale v1 response, got %+v err=%v", staleResp, err)
	}
	select {
	case <-refreshed:
	case <-time.After(2 * time.Second):
		t.Fatalf("background SWR refresh did not run")
	}
	// Wait briefly for putCache to finish after handler returned.
	deadline := time.Now().Add(time.Second)
	for time.Now().Before(deadline) {
		freshResp, _ := funnel.Search(context.Background(), nil, free, req)
		if len(freshResp.Results) > 0 && strings.Contains(freshResp.Results[0].URL, "v2.example.org") {
			break
		}
		time.Sleep(15 * time.Millisecond)
	}
	freshResp, _ := funnel.Search(context.Background(), nil, free, req)
	if !strings.Contains(freshResp.Results[0].URL, "v2.example.org") {
		t.Fatalf("expected refreshed v2 cached response, got %+v", freshResp.Results)
	}

	// Past hard TTL (15m): cache entry expires and blocks synchronously for v3.
	advance(localCacheHardTTL + time.Second)
	expiredResp, err := funnel.Search(context.Background(), nil, free, req)
	if err != nil || !strings.Contains(expiredResp.Results[0].URL, "v3.example.org") {
		t.Fatalf("expected fresh v3 after hard TTL expiry, got %+v err=%v", expiredResp, err)
	}
}

func TestEngineBreakerWaveDeduplicationErrorThresholdAndCleanZeroReset(t *testing.T) {
	reg := newEngineBreakerRegistry()
	now := time.Date(2026, 12, 16, 12, 0, 0, 0, time.UTC)
	reg.nowFunc = func() time.Time { return now }

	// Concurrent same-wave CAPTCHA failures must NOT escalate past tier 0 (60s).
	reg.record("google", EngineSearchOutcome{Engine: "google", Signal: SignalCaptcha}, false)
	reg.record("google", EngineSearchOutcome{Engine: "google", Signal: SignalCaptcha}, false)
	reg.record("google", EngineSearchOutcome{Engine: "google", Signal: SignalCaptcha}, false)
	st := reg.stateFor("google")
	if got := st.openUntil.Sub(now); got != captchaCooldownTiers[0] {
		t.Fatalf("same-wave captcha cooldown = %v, want %v", got, captchaCooldownTiers[0])
	}

	// Error breaker opens only after errorBreakerThreshold (3) consecutive errors,
	// and a clean 0-result SignalOK resets the error streak.
	reg.record("bing", EngineSearchOutcome{Engine: "bing", Signal: SignalError}, false)
	reg.record("bing", EngineSearchOutcome{Engine: "bing", Signal: SignalError}, false)
	if allowed, _, _ := reg.allow("bing"); !allowed {
		t.Fatalf("bing should stay closed after 2 errors (< threshold %d)", errorBreakerThreshold)
	}
	reg.record("bing", EngineSearchOutcome{Engine: "bing", Signal: SignalOK, Count: 0}, false)
	reg.record("bing", EngineSearchOutcome{Engine: "bing", Signal: SignalError}, false)
	reg.record("bing", EngineSearchOutcome{Engine: "bing", Signal: SignalError}, false)
	if allowed, _, _ := reg.allow("bing"); !allowed {
		t.Fatalf("clean 0-result SignalOK should have reset consecutiveError streak")
	}
	reg.record("bing", EngineSearchOutcome{Engine: "bing", Signal: SignalError}, false)
	if allowed, _, sig := reg.allow("bing"); allowed || sig != SignalError {
		t.Fatalf("expected bing open after 3 consecutive errors, got allowed=%v sig=%q", allowed, sig)
	}
	// Half-open probe returning clean 0-result SignalOK closes breaker and resets tiers.
	now = now.Add(errorCooldownTiers[0] + time.Second)
	allowed, isProbe, _ := reg.allow("bing")
	if !allowed || !isProbe {
		t.Fatalf("expected half-open probe for bing, got (%v,%v)", allowed, isProbe)
	}
	reg.record("bing", EngineSearchOutcome{Engine: "bing", Signal: SignalOK, Count: 0}, true)
	if allowed, probe, _ := reg.allow("bing"); !allowed || probe {
		t.Fatalf("expected bing closed after clean 0-result probe, got (%v,%v)", allowed, probe)
	}
}

func TestDuckDuckGoSemaphorePacingAndQueueTimeoutDoesNotTripBreaker(t *testing.T) {
	var active atomic.Int32
	var maxActive atomic.Int32
	release := make(chan struct{})
	allSlotsFilled := make(chan struct{}, 1)
	ddgSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		cur := active.Add(1)
		for {
			prev := maxActive.Load()
			if cur <= prev || maxActive.CompareAndSwap(prev, cur) {
				break
			}
		}
		if cur == maxConcurrentDuckDuckGoReqs {
			select {
			case allSlotsFilled <- struct{}{}:
			default:
			}
		}
		defer active.Add(-1)
		select {
		case <-release:
			_, _ = w.Write([]byte(buildMockDDGHTML(6, "")))
		case <-r.Context().Done():
		}
	}))
	defer ddgSrv.Close()

	free := NewFreeSearchRunner(FreeSearchOptions{
		Client:             &http.Client{Timeout: 3 * time.Second},
		DuckDuckGoEndpoint: ddgSrv.URL,
		Timeout:            2 * time.Second,
	})
	breakers := newEngineBreakerRegistry()

	// Saturate all 3 ddgSem slots.
	var wg sync.WaitGroup
	for i := 0; i < maxConcurrentDuckDuckGoReqs; i++ {
		wg.Add(1)
		go func(idx int) {
			defer wg.Done()
			_ = runFreeSourcesConcurrently(context.Background(), free, breakers, []string{"duckduckgo"}, SearchRequest{
				Query: fmt.Sprintf("slot-%d", idx),
			})
		}(i)
	}
	<-allSlotsFilled

	// 4 queued callers time out waiting on ddgSem before any HTTP request is made;
	// none of them may trip DuckDuckGo's circuit breaker.
	for i := 0; i < errorBreakerThreshold+1; i++ {
		shortCtx, cancel := context.WithTimeout(context.Background(), 20*time.Millisecond)
		outs := runFreeSourcesConcurrently(shortCtx, free, breakers, []string{"duckduckgo"}, SearchRequest{
			Query: fmt.Sprintf("queued-%d", i),
		})
		cancel()
		if len(outs) != 1 || !outs[0].LocalOnly {
			t.Fatalf("expected LocalOnly queue timeout outcome, got %+v", outs)
		}
	}
	if allowed, _, _ := breakers.allow("duckduckgo"); !allowed {
		t.Fatalf("local ddgSem queue timeouts must not trip DuckDuckGo breaker")
	}

	close(release)
	wg.Wait()
	if got := maxActive.Load(); got > maxConcurrentDuckDuckGoReqs {
		t.Fatalf("max concurrent DDG requests = %d, want <= %d", got, maxConcurrentDuckDuckGoReqs)
	}
}

func TestPassesLocalHTTPQualityGateThresholds(t *testing.T) {
	mkResults := func(n, withSnippet int) []SearchResult {
		out := make([]SearchResult, n)
		for i := 0; i < n; i++ {
			snip := ""
			if i < withSnippet {
				snip = "meaningful snippet"
			}
			out[i] = SearchResult{Title: fmt.Sprintf("R%d", i), URL: fmt.Sprintf("https://r%d.example", i), Snippet: snip}
		}
		return out
	}

	// Unfiltered requires >= 5 results and >= 50% non-empty snippets.
	if passesLocalHTTPQualityGate(mkResults(4, 4), SearchRequest{Query: "q", Limit: 10}) {
		t.Fatalf("expected 4 unfiltered results to fail quality gate")
	}
	if passesLocalHTTPQualityGate(mkResults(6, 2), SearchRequest{Query: "q", Limit: 10}) {
		t.Fatalf("expected 2/6 snippets (<50%%) to fail quality gate")
	}
	if !passesLocalHTTPQualityGate(mkResults(6, 3), SearchRequest{Query: "q", Limit: 10}) {
		t.Fatalf("expected 6 results with 3/6 snippets to pass quality gate")
	}
	// Filtered (--site or --recency) lowers minimum count to 2.
	if !passesLocalHTTPQualityGate(mkResults(2, 2), SearchRequest{Query: "q", Limit: 10, Sites: []string{"go.dev"}}) {
		t.Fatalf("expected 2 site-filtered results with snippets to pass quality gate")
	}
	if !passesLocalHTTPQualityGate(mkResults(2, 1), SearchRequest{Query: "q", Limit: 10, Recency: "week"}) {
		t.Fatalf("expected 2 recency-filtered results with 50%% snippets to pass quality gate")
	}
}
