package websearch

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

func makeRustXNGPayload(count int, domain string, engines []string) rustXNGSearchPayload {
	items := make([]rustXNGSearchItem, 0, count)
	for i := 0; i < count; i++ {
		host := domain
		if host == "" {
			host = "example-" + string(rune('a'+(i%8))) + ".org"
		}
		items = append(items, rustXNGSearchItem{
			Title:         "Result " + string(rune('A'+i)),
			URL:           "https://" + host + "/article/" + string(rune('a'+i)) + "?utm_source=test",
			Content:       "Detailed informative snippet content for search result.",
			Engines:       engines,
			PublishedDate: "2026-11-25",
		})
	}
	return rustXNGSearchPayload{Results: items}
}

func TestRustXNGSingleflightCacheAndSWR(t *testing.T) {
	var hits atomic.Int32
	firstStarted := make(chan struct{}, 1)
	releaseFirst := make(chan struct{})
	refreshDone := make(chan struct{}, 1)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		n := hits.Add(1)
		if n == 1 {
			firstStarted <- struct{}{}
			<-releaseFirst
		}
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(makeRustXNGPayload(8, "", []string{"bing", "keenable"}))
		if n == 2 {
			select {
			case refreshDone <- struct{}{}:
			default:
			}
		}
	}))
	defer srv.Close()

	client := newRustXNGClient(srv.URL, srv.Client(), nil)
	now := time.Date(2026, 12, 8, 12, 0, 0, 0, time.UTC)
	var nowMu sync.Mutex
	client.now = func() time.Time {
		nowMu.Lock()
		defer nowMu.Unlock()
		return now
	}

	req := Request{Command: CommandSearch, Query: "PostgreSQL MVCC internals", Limit: 10}

	// Launch leader first and wait until it enters the upstream handler, then
	// launch 19 peers and release the barrier so singleflight deterministically
	// coalesces all 20 callers into 1 upstream request.
	var wg sync.WaitGroup
	errs := make(chan error, 20)
	runOne := func() {
		defer wg.Done()
		out, passed, err := client.Search(context.Background(), req)
		if err != nil {
			errs <- err
			return
		}
		if !passed || len(out.Results) != 8 || out.Backend != RustXNG {
			errs <- fmt.Errorf("unexpected result: passed=%v len=%d backend=%s", passed, len(out.Results), out.Backend)
		}
	}
	wg.Add(1)
	go runOne()
	<-firstStarted
	for i := 0; i < 19; i++ {
		wg.Add(1)
		go runOne()
	}
	close(releaseFirst)
	wg.Wait()
	close(errs)
	for err := range errs {
		t.Fatalf("concurrent search failed: %v", err)
	}
	if got := hits.Load(); got != 1 {
		t.Fatalf("upstream hits = %d, want 1 (singleflight)", got)
	}

	// Fresh cache hit within softTTL makes 0 upstream calls.
	if _, passed, err := client.Search(context.Background(), req); err != nil || !passed {
		t.Fatalf("fresh cache hit failed: passed=%v err=%v", passed, err)
	}
	if got := hits.Load(); got != 1 {
		t.Fatalf("upstream hits after fresh cache = %d, want 1", got)
	}

	// Advance past softTTL (3m) into SWR stale window: returns immediately and refreshes asynchronously.
	nowMu.Lock()
	now = now.Add(4 * time.Minute)
	nowMu.Unlock()
	if _, passed, err := client.Search(context.Background(), req); err != nil || !passed {
		t.Fatalf("stale cache hit failed: passed=%v err=%v", passed, err)
	}
	select {
	case <-refreshDone:
	case <-time.After(2 * time.Second):
		t.Fatalf("timed out waiting for SWR refresh")
	}
	if got := hits.Load(); got != 2 {
		t.Fatalf("upstream hits after SWR refresh = %d, want 2", got)
	}
}

func TestRustXNGCallerCancelDoesNotPoisonPeers(t *testing.T) {
	started := make(chan struct{}, 1)
	release := make(chan struct{})
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		started <- struct{}{}
		<-release
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(makeRustXNGPayload(6, "", []string{"bing"}))
	}))
	defer srv.Close()

	client := newRustXNGClient(srv.URL, srv.Client(), nil)
	req := Request{Command: CommandSearch, Query: "detached singleflight context", Limit: 10}

	ctxCancel, cancel := context.WithCancel(context.Background())
	leaderDone := make(chan error, 1)
	go func() {
		_, _, err := client.Search(ctxCancel, req)
		leaderDone <- err
	}()
	<-started

	// Join a peer onto the in-flight singleflight call, cancel the leader, then release upstream.
	peerDone := make(chan struct {
		passed bool
		err    error
	}, 1)
	go func() {
		_, passed, err := client.Search(context.Background(), req)
		peerDone <- struct {
			passed bool
			err    error
		}{passed: passed, err: err}
	}()

	cancel()
	if err := <-leaderDone; err == nil {
		t.Fatalf("expected canceled leader to return context error")
	}
	close(release)

	peer := <-peerDone
	if peer.err != nil || !peer.passed {
		t.Fatalf("peer caller poisoned by canceled leader: passed=%v err=%v", peer.passed, peer.err)
	}
}

func TestRustXNGCircuitBreakerAndRecovery(t *testing.T) {
	var failMode atomic.Bool
	failMode.Store(true)
	var hits atomic.Int32

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		hits.Add(1)
		if failMode.Load() {
			w.WriteHeader(http.StatusBadGateway)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(makeRustXNGPayload(6, "", []string{"bing"}))
	}))
	defer srv.Close()

	client := newRustXNGClient(srv.URL, srv.Client(), nil)
	now := time.Date(2026, 12, 8, 12, 0, 0, 0, time.UTC)
	client.now = func() time.Time { return now }

	for i := 0; i < rustXNGBreakerFailures; i++ {
		_, passed, err := client.Search(context.Background(), Request{
			Command: CommandSearch,
			Query:   "breaker fail " + string(rune('a'+i)),
			Limit:   10,
		})
		if err != nil || passed {
			t.Fatalf("expected failed attempt %d, got passed=%v err=%v", i, passed, err)
		}
	}
	if hits.Load() != rustXNGBreakerFailures {
		t.Fatalf("hits = %d, want %d", hits.Load(), rustXNGBreakerFailures)
	}

	// Circuit is now open: next call skips upstream immediately.
	_, passed, err := client.Search(context.Background(), Request{Command: CommandSearch, Query: "skipped while open", Limit: 10})
	if err != nil || passed {
		t.Fatalf("expected skip while open, got passed=%v err=%v", passed, err)
	}
	if hits.Load() != rustXNGBreakerFailures {
		t.Fatalf("expected 0 hits while open, got %d", hits.Load())
	}

	// Advance past cooldown and restore upstream: half-open probe succeeds and closes circuit.
	failMode.Store(false)
	now = now.Add(rustXNGBreakerCooldown + time.Second)
	out, passed, err := client.Search(context.Background(), Request{Command: CommandSearch, Query: "half-open probe", Limit: 10})
	if err != nil || !passed || len(out.Results) != 6 {
		t.Fatalf("expected recovery on half-open probe, got passed=%v len=%d err=%v", passed, len(out.Results), err)
	}
}

func TestRustXNGLanguageRoutingDomainCapAndQualityGate(t *testing.T) {
	var seenLangs []string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		seenLangs = append(seenLangs, r.URL.Query().Get("language"))
		w.Header().Set("Content-Type", "application/json")
		switch r.URL.Query().Get("q") {
		case "too few":
			_ = json.NewEncoder(w).Encode(makeRustXNGPayload(2, "", []string{"bing"}))
		default:
			// 5 items on same host + 4 items on distinct hosts; domain cap should keep <=2 on same host first.
			p := makeRustXNGPayload(5, "github.com", []string{"keenable"})
			p.Results = append(p.Results, makeRustXNGPayload(4, "", []string{"bing"}).Results...)
			_ = json.NewEncoder(w).Encode(p)
		}
	}))
	defer srv.Close()

	client := newRustXNGClient(srv.URL, srv.Client(), nil)

	// Chinese query (escaped Unicode Han code points) -> language=zh-CN.
	zhQuery := "\u9ec4\u4ec1\u52cb \u6700\u65b0\u65b0\u95fb 2026"
	out, passed, err := client.Search(context.Background(), Request{Command: CommandSearch, Query: zhQuery, Limit: 6})
	if err != nil || !passed {
		t.Fatalf("zh search failed: passed=%v err=%v", passed, err)
	}
	if len(out.Results) != 6 {
		t.Fatalf("len(results) = %d, want 6", len(out.Results))
	}
	// Verify domain cap limited github.com to 2 in top-6 (4 distinct hosts filled the rest).
	ghCount := 0
	for _, r := range out.Results {
		if _, host, ok := canonicalizeSearchURL(r.URL); ok && host == "github.com" {
			ghCount++
		}
	}
	if ghCount != rustXNGMaxPerDomain {
		t.Fatalf("github.com count = %d, want %d (domain diversity cap)", ghCount, rustXNGMaxPerDomain)
	}

	// English, Japanese (Kanji + Kana), and Korean queries route to language=auto.
	_, _, _ = client.Search(context.Background(), Request{Command: CommandSearch, Query: "NVIDIA latest earnings", Limit: 6})
	_, _, _ = client.Search(context.Background(), Request{Command: CommandSearch, Query: "\u6771\u4eac\u306e\u5929\u6c17", Limit: 6})
	_, _, _ = client.Search(context.Background(), Request{Command: CommandSearch, Query: "\uc11c\uc6b8 \ub0a0\uc528", Limit: 6})

	// Quality gate rejects <5 unfiltered results so caller escalates to local fallback.
	_, passed, err = client.Search(context.Background(), Request{Command: CommandSearch, Query: "too few", Limit: 10})
	if err != nil || passed {
		t.Fatalf("expected quality gate rejection for 2 results, got passed=%v err=%v", passed, err)
	}

	wantLangs := []string{"zh-CN", "auto", "auto", "auto"}
	if len(seenLangs) < len(wantLangs) {
		t.Fatalf("seenLangs = %v, want prefix %v", seenLangs, wantLangs)
	}
	for i, want := range wantLangs {
		if seenLangs[i] != want {
			t.Fatalf("seenLangs[%d] = %q, want %q (all=%v)", i, seenLangs[i], want, seenLangs)
		}
	}
}

func TestRustXNGSanitizesHTMLRejectsUnsafeURLsAndCapsEngines(t *testing.T) {
	manyEngines := make([]string, 40)
	for i := range manyEngines {
		manyEngines[i] = fmt.Sprintf("engine-%02d-%s", i, strings.Repeat("x", 80))
	}
	items := []rustXNGSearchItem{
		{
			Title:   "<b>Clean</b> &amp; Title",
			URL:     "https://docs.example.org/guide",
			Content: "Read <em>this</em> &lt;tag&gt; snippet.",
			Engines: manyEngines,
		},
		{
			Title:   "Credentialed URL must be dropped",
			URL:     "https://user:secret@evil.example.org/leak",
			Content: "should drop",
			Engines: []string{"bing"},
		},
		{
			Title:   "Oversized URL must be dropped",
			URL:     "https://long.example.org/" + strings.Repeat("a", MaxURLBytes+10),
			Content: "should drop",
			Engines: []string{"bing"},
		},
	}
	results, engines := fuseRustXNGResults(items, 10, false)
	if len(results) != 1 {
		t.Fatalf("len(results) = %d, want 1 (unsafe URLs dropped)", len(results))
	}
	if results[0].Title != "Clean & Title" {
		t.Fatalf("title = %q, want %q", results[0].Title, "Clean & Title")
	}
	if results[0].Snippet != "Read this <tag> snippet." {
		t.Fatalf("snippet = %q, want %q", results[0].Snippet, "Read this <tag> snippet.")
	}
	if len(engines) != rustXNGMaxEnginesUsed {
		t.Fatalf("len(engines) = %d, want %d", len(engines), rustXNGMaxEnginesUsed)
	}
	for _, eng := range engines {
		if len([]rune(eng)) > rustXNGMaxEngineNameRunes {
			t.Fatalf("engine name exceeded cap: len=%d (%q)", len([]rune(eng)), eng)
		}
	}
}
