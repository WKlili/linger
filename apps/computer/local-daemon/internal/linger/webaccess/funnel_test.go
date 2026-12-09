package webaccess

import (
	"context"
	"fmt"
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
	funnel := newSearchFunnel()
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
}
