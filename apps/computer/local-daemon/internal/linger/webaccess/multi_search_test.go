package webaccess

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/gorilla/websocket"
)

func TestBuildEngineSearchURLs(t *testing.T) {
	req := normalizeSearchRequest(SearchRequest{
		Query:   "rust 1.86",
		Limit:   8,
		Recency: "week",
		Sites:   []string{"rust-lang.org"},
	})
	opts := HeadlessOptions{}

	cases := []struct {
		engine   string
		contains []string
	}{
		{"google", []string{"https://www.google.com/search?", "tbs=qdr%3Aw", "site%3Arust-lang.org"}},
		{"bing", []string{"https://www.bing.com/search?", "count=8", "ez2"}},
		{"baidu", []string{"https://www.baidu.com/s?", "wd=", "rn=8", "site%3Arust-lang.org"}},
		{"brave_web", []string{"https://search.brave.com/search?", "source=web", "tf=pw"}},
		{"sogou", []string{"https://www.sogou.com/web?", "query="}},
		{"yahoo", []string{"https://search.yahoo.com/search?", "p=", "btf=w"}},
		{"yandex", []string{"https://yandex.com/search/?", "text="}},
	}
	for _, tc := range cases {
		got := buildEngineSearchURL(opts, tc.engine, req)
		for _, want := range tc.contains {
			if !strings.Contains(got, want) {
				t.Errorf("buildEngineSearchURL(%q) = %q, missing %q", tc.engine, got, want)
			}
		}
	}
	if got := buildEngineSearchURL(opts, "unknown", req); got != "" {
		t.Fatalf("expected empty URL for unknown engine, got %q", got)
	}
}

func TestNormalizeResultURLForDedup(t *testing.T) {
	// Lowercase host, strip utm/gclid/fbclid and fragment, trim trailing slash, preserve path case & non-tracking params.
	a, ok := normalizeResultURLForDedup("https://Docs.Example.COM/API/V2/?utm_source=google&id=42&fbclid=xyz#top")
	if !ok {
		t.Fatal("expected dedupable URL")
	}
	b, ok := normalizeResultURLForDedup("https://docs.example.com/API/V2?id=42&gclid=abc")
	if !ok {
		t.Fatal("expected dedupable URL")
	}
	if a != b {
		t.Fatalf("normalized URLs mismatch: %q vs %q", a, b)
	}

	// Path case MUST be preserved.
	lowerPath, _ := normalizeResultURLForDedup("https://docs.example.com/api/v2?id=42")
	if lowerPath == a {
		t.Fatalf("path case must not be folded: %q == %q", lowerPath, a)
	}

	// Scheme and www are not folded.
	httpURL, _ := normalizeResultURLForDedup("http://docs.example.com/API/V2?id=42")
	if httpURL == a {
		t.Fatalf("scheme must not be folded: %q == %q", httpURL, a)
	}
	wwwURL, _ := normalizeResultURLForDedup("https://www.docs.example.com/API/V2?id=42")
	if wwwURL == a {
		t.Fatalf("www host must not be folded: %q == %q", wwwURL, a)
	}

	// Opaque engine redirect URLs cannot be deduplicated offline.
	for _, opaque := range []string{
		"https://www.baidu.com/link?url=abc123",
		"http://www.sogou.com/link?url=def456",
		"https://r.search.yahoo.com/_ylt=abc/RU=opaque/RK=2",
	} {
		if _, dedupable := normalizeResultURLForDedup(opaque); dedupable {
			t.Errorf("expected opaque redirect %q to skip dedup", opaque)
		}
	}
}

func TestExtractSERPResultsExtendedEngines(t *testing.T) {
	baidu := extractSERPResults("baidu", []serpLink{
		{Title: "Baidu Login", URL: "https://passport.baidu.com/v2/"},
		{Title: "Baike Entry", URL: "https://baike.baidu.com/item/Go", Snippet: "Encyclopedia"},
		{Title: "Opaque Redirect", URL: "https://www.baidu.com/link?url=token1", Unresolved: true},
		{Title: "Opaque Redirect 2", URL: "https://www.baidu.com/link?url=token2", Unresolved: true},
	}, 10)
	if len(baidu) != 3 {
		t.Fatalf("expected 3 baidu results (including baike and opaque links), got %+v", baidu)
	}
	if baidu[0].URL != "https://baike.baidu.com/item/Go" || baidu[0].Unresolved {
		t.Fatalf("unexpected baike item: %+v", baidu[0])
	}
	if !baidu[1].Unresolved || !baidu[2].Unresolved {
		t.Fatalf("expected opaque baidu links marked unresolved: %+v", baidu)
	}

	brave := extractSERPResults("brave_web", []serpLink{
		{Title: "Brave Home", URL: "https://search.brave.com/settings"},
		{Title: "Target Doc", URL: "https://rust-lang.org/learn"},
	}, 10)
	if len(brave) != 1 || brave[0].URL != "https://rust-lang.org/learn" {
		t.Fatalf("unexpected brave_web results: %+v", brave)
	}

	sogou := extractSERPResults("sogou", []serpLink{
		{Title: "Sogou Account", URL: "https://account.sogou.com/"},
		{Title: "WeChat Article", URL: "https://mp.weixin.qq.com/s/abc"},
	}, 10)
	if len(sogou) != 1 || sogou[0].URL != "https://mp.weixin.qq.com/s/abc" {
		t.Fatalf("unexpected sogou results: %+v", sogou)
	}

	yahoo := extractSERPResults("yahoo", []serpLink{
		{Title: "Yahoo Help", URL: "https://help.yahoo.com/kb/search"},
		{Title: "Yahoo Target", URL: "https://r.search.yahoo.com/_ylt=abc/RV=2/RE=1796/RO=10/RU=https%3a%2f%2fwww.reuters.com%2ftech%2fnvidia/RK=2/RS=xyz"},
	}, 10)
	if len(yahoo) != 1 || yahoo[0].URL != "https://www.reuters.com/tech/nvidia" {
		t.Fatalf("unexpected yahoo results: %+v", yahoo)
	}

	for _, captchaURL := range []string{
		"https://www.sogou.com/captcha/?m=1&antip=web_sh2",
		"https://bioc-static.cdn.bcebos.com/pages/ds_svcp.html?logid=123",
	} {
		if got := ClassifySERP(PageObservation{URL: captchaURL, HTTPStatus: 200}); got != SignalCaptcha {
			t.Fatalf("ClassifySERP(%q) = %q, want %q", captchaURL, got, SignalCaptcha)
		}
	}
}

func TestMergeEngineResultsConsensusAndUnresolved(t *testing.T) {
	outcomes := []EngineSearchOutcome{
		{
			Engine: "google",
			Signal: SignalOK,
			Results: []SearchResult{
				{Title: "Only Google", URL: "https://unique-a.example/page", Snippet: "short"},
				{Title: "Shared Doc", URL: "https://Docs.Example.com/Guide?utm_source=g", Snippet: "short"},
			},
		},
		{
			Engine: "bing",
			Signal: SignalOK,
			Results: []SearchResult{
				{Title: "Shared Doc Bing", URL: "https://docs.example.com/Guide", Snippet: "A much richer snippet from Bing."},
			},
		},
		{
			Engine: "baidu",
			Signal: SignalOK,
			Results: []SearchResult{
				{Title: "Baidu Opaque 1", URL: "https://www.baidu.com/link?url=aaa", Unresolved: true},
				{Title: "Baidu Opaque 2", URL: "https://www.baidu.com/link?url=bbb", Unresolved: true},
			},
		},
		{
			Engine: "duckduckgo",
			Signal: SignalOK,
			Results: []SearchResult{
				{Title: "Shared Doc DDG", URL: "https://docs.example.com/Guide/", Snippet: "med"},
			},
		},
	}

	merged, used := mergeEngineResults(outcomes, 4)
	if !slices.Equal(used, []string{"google", "bing", "baidu", "duckduckgo"}) {
		t.Fatalf("enginesUsed = %v", used)
	}
	if len(merged) != 4 {
		t.Fatalf("expected 4 merged results, got %d: %+v", len(merged), merged)
	}
	if merged[0].Title != "Shared Doc" {
		t.Fatalf("expected consensus result ranked first, got %+v", merged[0])
	}
	if merged[0].Snippet != "A much richer snippet from Bing." {
		t.Fatalf("expected longest snippet kept, got %q", merged[0].Snippet)
	}
	// Ensure both unresolved baidu links are preserved.
	opaqueCount := 0
	for _, r := range merged {
		if strings.Contains(r.URL, "baidu.com/link") {
			opaqueCount++
		}
	}
	if opaqueCount != 2 {
		t.Fatalf("expected both opaque baidu results preserved, got %d in %+v", opaqueCount, merged)
	}
}

func TestFreeSearchRunnerDuckDuckGoAndYou(t *testing.T) {
	ddgHTML := `<html><body>
		<div class="result result--ad"><a class="result__a" href="https://ad.example">Ad</a></div>
		<div class="result">
			<a class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fgo.dev%2Fdoc%2F">Go Documentation</a>
			<a class="result__snippet">Official Go docs and tutorials.</a>
		</div>
		<div class="result">
			<a class="result__a" href="https://pkg.go.dev/">Go Packages</a>
			<div class="result__snippet">Discover Go modules.</div>
		</div>
	</body></html>`

	var ddgStatus atomic.Int32
	ddgStatus.Store(http.StatusOK)
	ddgSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/html/" {
			http.NotFound(w, r)
			return
		}
		code := int(ddgStatus.Load())
		w.WriteHeader(code)
		if code == http.StatusOK {
			_, _ = w.Write([]byte(ddgHTML))
		}
	}))
	defer ddgSrv.Close()

	var youMode atomic.Int32 // 0 = JSON, 1 = SSE (multi-line + prelude), 2 = 429, 3 = isError
	var initializedNotified atomic.Bool
	var sawProtocolHeader atomic.Bool
	youSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if youMode.Load() == 2 {
			w.WriteHeader(http.StatusTooManyRequests)
			return
		}
		var req struct {
			ID     int    `json:"id"`
			Method string `json:"method"`
		}
		_ = json.NewDecoder(r.Body).Decode(&req)
		if req.Method == "initialize" {
			w.Header().Set("Mcp-Session-Id", "sess-you-1")
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":"2025-06-18"}}`))
			return
		}
		if r.Header.Get("Mcp-Session-Id") != "sess-you-1" {
			http.Error(w, "missing session", http.StatusBadRequest)
			return
		}
		if r.Header.Get("MCP-Protocol-Version") == "2025-06-18" {
			sawProtocolHeader.Store(true)
		}
		if req.Method == "notifications/initialized" {
			initializedNotified.Store(true)
			w.WriteHeader(http.StatusAccepted)
			return
		}
		if youMode.Load() == 3 {
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"jsonrpc":"2.0","id":2,"result":{"isError":true,"content":[{"type":"text","text":"upstream search error"}]}}`))
			return
		}
		payload := `{"jsonrpc":"2.0","id":2,"result":{"structuredContent":{"results":{"web":[{"title":"You Go Guide","url":"https://go.dev/doc/","description":"You.com summary for Go."}]}}}}`
		if youMode.Load() == 1 {
			w.Header().Set("Content-Type", "text/event-stream")
			_, _ = w.Write([]byte(": keep-alive\n\nevent: message\ndata: {\"jsonrpc\":\"2.0\",\"method\":\"notifications/progress\",\"params\":{}}\n\nevent: message\ndata: {\"jsonrpc\":\"2.0\",\"id\":2,\ndata: \"result\":{\"structuredContent\":{\"results\":{\"web\":[{\"title\":\"You Go Guide\",\"url\":\"https://go.dev/doc/\",\"description\":\"You.com summary for Go.\"}]}}}}\n\n"))
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(payload))
	}))
	defer youSrv.Close()

	runner := NewFreeSearchRunner(FreeSearchOptions{
		Client:             &http.Client{Timeout: 3 * time.Second},
		DuckDuckGoEndpoint: ddgSrv.URL,
		YouMCPEndpoint:     youSrv.URL,
		Timeout:            2 * time.Second,
	})

	ddgOut := runner.Search(context.Background(), "duckduckgo", SearchRequest{Query: "golang", Limit: 5})
	if ddgOut.Signal != SignalOK || len(ddgOut.Results) != 2 || ddgOut.Results[0].URL != "https://go.dev/doc/" {
		t.Fatalf("unexpected duckduckgo outcome: %+v", ddgOut)
	}

	youOut := runner.Search(context.Background(), "you", SearchRequest{Query: "golang", Limit: 5})
	if youOut.Signal != SignalOK || len(youOut.Results) != 1 || youOut.Results[0].URL != "https://go.dev/doc/" {
		t.Fatalf("unexpected you JSON outcome: %+v", youOut)
	}
	if !initializedNotified.Load() || !sawProtocolHeader.Load() {
		t.Fatalf("expected MCP handshake notifications/initialized (%v) and MCP-Protocol-Version header (%v)", initializedNotified.Load(), sawProtocolHeader.Load())
	}

	youMode.Store(1)
	youSSE := runner.Search(context.Background(), "you", SearchRequest{Query: "golang", Limit: 5})
	if youSSE.Signal != SignalOK || len(youSSE.Results) != 1 {
		t.Fatalf("unexpected you SSE outcome: %+v", youSSE)
	}

	youMode.Store(3)
	youErr := runner.Search(context.Background(), "you", SearchRequest{Query: "golang", Limit: 5})
	if youErr.Signal != SignalError {
		t.Fatalf("expected SignalError on You MCP isError=true, got %+v", youErr)
	}

	ddgStatus.Store(http.StatusAccepted)
	if out := runner.Search(context.Background(), "duckduckgo", SearchRequest{Query: "golang"}); out.Signal != SignalCaptcha {
		t.Fatalf("expected SignalCaptcha on DDG 202, got %+v", out)
	}

	youMode.Store(2)
	if out := runner.Search(context.Background(), "you", SearchRequest{Query: "golang"}); out.Signal != SignalCaptcha {
		t.Fatalf("expected SignalCaptcha on You 429, got %+v", out)
	}
}

func TestSearchMultiConcurrencyGraceAndOpenIsolation(t *testing.T) {
	withMockBrowserExec(t, "/fake/chrome")
	withMockLookup(t, func(_ context.Context, host string) ([]netip.Addr, error) {
		switch host {
		case "www.google.com", "www.bing.com", "www.baidu.com", "search.brave.com", "example.com":
			return []netip.Addr{netip.MustParseAddr("93.184.216.34")}, nil
		default:
			return nil, errors.New("nxdomain")
		}
	})

	var (
		activeSearchPages atomic.Int32
		maxSearchPages    atomic.Int32
		openCompleted     atomic.Bool
	)
	doneCh := make(chan struct{})
	var closeOnce sync.Once
	stopInst := func() { closeOnce.Do(func() { close(doneCh) }) }

	upgrader := websocket.Upgrader{CheckOrigin: func(*http.Request) bool { return true }}
	cdpSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		conn, err := upgrader.Upgrade(w, r, nil)
		if err != nil {
			return
		}
		defer conn.Close()

		var (
			writeMu  sync.Mutex
			navURL   string
			isSearch bool
		)
		sendJSON := func(v any) {
			writeMu.Lock()
			defer writeMu.Unlock()
			_ = conn.WriteJSON(v)
		}
		defer func() {
			if isSearch {
				activeSearchPages.Add(-1)
			}
		}()

		for {
			_, raw, err := conn.ReadMessage()
			if err != nil {
				return
			}
			var msg struct {
				ID     uint64          `json:"id"`
				Method string          `json:"method"`
				Params json.RawMessage `json:"params"`
			}
			if json.Unmarshal(raw, &msg) != nil {
				continue
			}
			switch msg.Method {
			case "Browser.close":
				sendJSON(map[string]any{"id": msg.ID, "result": map[string]any{}})
				stopInst()
				return
			case "Target.createBrowserContext":
				sendJSON(map[string]any{"id": msg.ID, "result": map[string]any{"browserContextId": "ctx-multi"}})
			case "Target.disposeBrowserContext":
				sendJSON(map[string]any{"id": msg.ID, "result": map[string]any{}})
			case "Target.createTarget":
				sendJSON(map[string]any{"id": msg.ID, "result": map[string]any{"targetId": "t-1"}})
			case "Target.attachToTarget":
				sendJSON(map[string]any{"id": msg.ID, "result": map[string]any{"sessionId": "s-1"}})
			case "Page.enable", "Network.enable", "Fetch.enable":
				sendJSON(map[string]any{"id": msg.ID, "result": map[string]any{}})
			case "Page.navigate":
				var p struct {
					URL string `json:"url"`
				}
				_ = json.Unmarshal(msg.Params, &p)
				navURL = p.URL
				if !strings.Contains(navURL, "example.com") {
					isSearch = true
					cur := activeSearchPages.Add(1)
					for {
						prev := maxSearchPages.Load()
						if cur <= prev || maxSearchPages.CompareAndSwap(prev, cur) {
							break
						}
					}
				}
				if strings.Contains(navURL, "google.com") {
					// Simulate unreachable Google hanging beyond grace window.
					time.Sleep(1500 * time.Millisecond)
				} else if !strings.Contains(navURL, "example.com") {
					time.Sleep(40 * time.Millisecond)
				}
				sendJSON(map[string]any{"id": msg.ID, "result": map[string]any{"frameId": "t-1"}})
				sendJSON(map[string]any{
					"sessionId": "s-1",
					"method":    "Network.responseReceived",
					"params": map[string]any{
						"frameId": "t-1",
						"type":    "Document",
						"response": map[string]any{
							"url":     navURL,
							"status":  200,
							"headers": map[string]any{},
						},
					},
				})
				sendJSON(map[string]any{"sessionId": "s-1", "method": "Page.loadEventFired", "params": map[string]any{}})
			case "Runtime.evaluate":
				val := rawDOMExtraction{
					URL:   navURL,
					Title: "Mock Page",
					Text:  strings.Repeat("Readable page text. ", 20),
				}
				switch {
				case strings.Contains(navURL, "bing.com"):
					val.Links = []serpLink{{Title: "Shared Guide", URL: "https://guide.example/doc", Snippet: "From Bing"}}
				case strings.Contains(navURL, "baidu.com"):
					val.Links = []serpLink{{Title: "Shared Guide Baidu", URL: "https://guide.example/doc", Snippet: "From Baidu long snippet"}}
				case strings.Contains(navURL, "brave.com"):
					val.Links = []serpLink{{Title: "Brave Extra", URL: "https://brave-only.example/doc", Snippet: "From Brave"}}
				}
				sendJSON(map[string]any{
					"id": msg.ID,
					"result": map[string]any{
						"result": map[string]any{"value": val},
					},
				})
			}
		}
	}))
	defer cdpSrv.Close()

	ddgSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		_, _ = w.Write([]byte(`<html><body><div class="result"><a class="result__a" href="https://guide.example/doc">Shared Guide DDG</a><div class="result__snippet">DDG snippet</div></div></body></html>`))
	}))
	defer ddgSrv.Close()

	pool := NewHeadlessPool(HeadlessOptions{
		MaxConcurrentPages:     3,
		OpenTimeout:            4 * time.Second,
		SettleDelay:            5 * time.Millisecond,
		MultiSearchGraceWindow: 250 * time.Millisecond,
	})
	pool.instance = &headlessInstance{
		endpoint:          cdpSrv.URL,
		webSocketEndpoint: "ws" + strings.TrimPrefix(cdpSrv.URL, "http"),
		profileDir:        t.TempDir(),
		stop:              stopInst,
		done:              doneCh,
	}
	defer func() { _ = pool.Close() }()

	free := NewFreeSearchRunner(FreeSearchOptions{
		Client:             &http.Client{Timeout: 2 * time.Second},
		DuckDuckGoEndpoint: ddgSrv.URL,
		Timeout:            2 * time.Second,
	})

	// Run pool.Open concurrently with a 4-engine multi-search to confirm openSem is never starved.
	var openErr error
	var wg sync.WaitGroup
	wg.Add(1)
	go func() {
		defer wg.Done()
		time.Sleep(25 * time.Millisecond)
		if _, err := pool.Open(context.Background(), "https://example.com/article"); err != nil {
			openErr = err
			return
		}
		openCompleted.Store(true)
	}()

	start := time.Now()
	resp, err := SearchMulti(context.Background(), pool, free, SearchRequest{
		Query:       "test multi",
		Limit:       10,
		Sources:     []string{"google", "bing", "baidu", "brave_web"},
		FreeSources: []string{"duckduckgo"},
		DeadlineMS:  4000,
	})
	elapsed := time.Since(start)
	wg.Wait()

	if err != nil {
		t.Fatalf("SearchMulti failed: %v", err)
	}
	if openErr != nil || !openCompleted.Load() {
		t.Fatalf("concurrent Open failed (err=%v, completed=%v)", openErr, openCompleted.Load())
	}
	if elapsed > 1200*time.Millisecond {
		t.Fatalf("SearchMulti should have returned via grace window before hanging google finished; elapsed=%v", elapsed)
	}
	if maxSearchPages.Load() > maxConcurrentSearchPages {
		t.Fatalf("max concurrent search pages = %d, want <= %d", maxSearchPages.Load(), maxConcurrentSearchPages)
	}
	if resp.Signal != SignalOK || len(resp.Results) == 0 {
		t.Fatalf("unexpected SearchMulti response: %+v", resp)
	}
	if resp.Results[0].URL != "https://guide.example/doc" {
		t.Fatalf("expected consensus URL ranked first, got %+v", resp.Results)
	}
	if !slices.Contains(resp.EnginesUsed, "duckduckgo") {
		t.Fatalf("expected duckduckgo in EnginesUsed, got %v", resp.EnginesUsed)
	}
}

func TestBridgeCapabilitiesAdvertiseMultiEngineSearch(t *testing.T) {
	withMockBrowserExec(t, "/fake/chrome")
	stateDir := t.TempDir()
	ddgSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		_, _ = w.Write([]byte(`<html><body><div class="result"><a class="result__a" href="https://example.org/hit">Example Hit</a><div class="result__snippet">Snippet</div></div></body></html>`))
	}))
	defer ddgSrv.Close()

	bridge, err := StartBridge(BridgeOptions{
		StateDirectory: stateDir,
		FreeSearch: NewFreeSearchRunner(FreeSearchOptions{
			Client:             &http.Client{Timeout: 2 * time.Second},
			DuckDuckGoEndpoint: ddgSrv.URL,
		}),
		Window: NewWindowRunner(WindowOptions{
			DesktopCheck: func([]string) error { return ErrDesktopUnavailable },
		}),
	})
	if err != nil {
		t.Fatalf("StartBridge failed: %v", err)
	}
	defer func() { _ = bridge.Close() }()

	client := &http.Client{Timeout: 3 * time.Second}
	req, _ := http.NewRequest(http.MethodGet, bridge.URL()+"/v1/web/capabilities", nil)
	req.Header.Set("Authorization", "Bearer "+bridge.token)
	resp, err := client.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	var caps CapabilitiesResponse
	if err := json.NewDecoder(resp.Body).Decode(&caps); err != nil {
		t.Fatal(err)
	}
	_ = resp.Body.Close()

	if !slices.Contains(caps.Capabilities, CapabilityMultiEngineSearch) {
		t.Fatalf("expected %q in capabilities: %v", CapabilityMultiEngineSearch, caps.Capabilities)
	}
	if !slices.Equal(caps.SearchEngines, SupportedSearchEngines) {
		t.Fatalf("search_engines = %v, want %v", caps.SearchEngines, SupportedSearchEngines)
	}
	if !slices.Equal(caps.FreeSearchSources, SupportedFreeSearchSources) {
		t.Fatalf("free_search_sources = %v, want %v", caps.FreeSearchSources, SupportedFreeSearchSources)
	}

	// Execute a free-source-only multi search over HTTP through the bridge.
	searchReq, _ := http.NewRequest(http.MethodPost, bridge.URL()+"/v1/web/search", bytes.NewBufferString(`{"query":"example","free_sources":["duckduckgo"],"limit":5}`))
	searchReq.Header.Set("Authorization", "Bearer "+bridge.token)
	searchReq.Header.Set("Content-Type", "application/json")
	sResp, err := client.Do(searchReq)
	if err != nil {
		t.Fatal(err)
	}
	var searchBody SearchResponse
	if err := json.NewDecoder(sResp.Body).Decode(&searchBody); err != nil {
		t.Fatal(err)
	}
	_ = sResp.Body.Close()
	if sResp.StatusCode != http.StatusOK || len(searchBody.Results) != 1 || searchBody.Results[0].URL != "https://example.org/hit" {
		t.Fatalf("unexpected bridge multi-search response (%d): %+v", sResp.StatusCode, searchBody)
	}
	if !slices.Equal(searchBody.EnginesUsed, []string{"duckduckgo"}) {
		t.Fatalf("unexpected engines_used: %v", searchBody.EnginesUsed)
	}
}

func TestSearchMultiEmptyResultSignalPrecedence(t *testing.T) {
	failSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusInternalServerError)
	}))
	defer failSrv.Close()

	captchaSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusAccepted)
	}))
	defer captchaSrv.Close()

	emptyOKSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte(`<html><body>no matches</body></html>`))
	}))
	defer emptyOKSrv.Close()

	t.Run("all free sources error returns SignalError", func(t *testing.T) {
		free := NewFreeSearchRunner(FreeSearchOptions{
			Client:             &http.Client{Timeout: 2 * time.Second},
			DuckDuckGoEndpoint: failSrv.URL,
			YouMCPEndpoint:     failSrv.URL,
		})
		resp, err := SearchMulti(context.Background(), nil, free, SearchRequest{
			Query:       "failing query",
			FreeSources: []string{"duckduckgo", "you"},
			DeadlineMS:  2000,
		})
		if err != nil {
			t.Fatalf("unexpected error: %v", err)
		}
		if resp.Signal != SignalError {
			t.Fatalf("signal = %q, want %q", resp.Signal, SignalError)
		}
	})

	t.Run("mixed captcha and error returns SignalCaptcha", func(t *testing.T) {
		free := NewFreeSearchRunner(FreeSearchOptions{
			Client:             &http.Client{Timeout: 2 * time.Second},
			DuckDuckGoEndpoint: captchaSrv.URL,
			YouMCPEndpoint:     failSrv.URL,
		})
		resp, err := SearchMulti(context.Background(), nil, free, SearchRequest{
			Query:       "captcha query",
			FreeSources: []string{"duckduckgo", "you"},
			DeadlineMS:  2000,
		})
		if err != nil {
			t.Fatalf("unexpected error: %v", err)
		}
		if resp.Signal != SignalCaptcha {
			t.Fatalf("signal = %q, want %q", resp.Signal, SignalCaptcha)
		}
	})

	t.Run("missing browser and failing free source returns ErrBrowserUnavailable", func(t *testing.T) {
		withMockBrowserExec(t, "")
		pool := NewHeadlessPool(HeadlessOptions{})
		free := NewFreeSearchRunner(FreeSearchOptions{
			Client:             &http.Client{Timeout: 2 * time.Second},
			DuckDuckGoEndpoint: failSrv.URL,
		})
		_, err := SearchMulti(context.Background(), pool, free, SearchRequest{
			Query:       "no browser",
			Sources:     []string{"google"},
			FreeSources: []string{"duckduckgo"},
			DeadlineMS:  2000,
		})
		if !errors.Is(err, ErrBrowserUnavailable) {
			t.Fatalf("err = %v, want ErrBrowserUnavailable", err)
		}
	})

	t.Run("missing browser with clean empty free source returns SignalOK", func(t *testing.T) {
		withMockBrowserExec(t, "")
		pool := NewHeadlessPool(HeadlessOptions{})
		free := NewFreeSearchRunner(FreeSearchOptions{
			Client:             &http.Client{Timeout: 2 * time.Second},
			DuckDuckGoEndpoint: emptyOKSrv.URL,
		})
		resp, err := SearchMulti(context.Background(), pool, free, SearchRequest{
			Query:       "clean zero results",
			Sources:     []string{"google"},
			FreeSources: []string{"duckduckgo"},
			DeadlineMS:  2000,
		})
		if err != nil {
			t.Fatalf("unexpected error: %v", err)
		}
		if resp.Signal != SignalOK {
			t.Fatalf("signal = %q, want %q", resp.Signal, SignalOK)
		}
	})
}

func TestSearchMultiQueuedEngineGetsFullPerEngineTimeout(t *testing.T) {
	withMockBrowserExec(t, "/fake/chrome")
	withMockLookup(t, func(_ context.Context, _ string) ([]netip.Addr, error) {
		return []netip.Addr{netip.MustParseAddr("93.184.216.34")}, nil
	})

	doneCh := make(chan struct{})
	var closeOnce sync.Once
	stopInst := func() { closeOnce.Do(func() { close(doneCh) }) }

	upgrader := websocket.Upgrader{CheckOrigin: func(*http.Request) bool { return true }}
	cdpSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		conn, err := upgrader.Upgrade(w, r, nil)
		if err != nil {
			return
		}
		defer conn.Close()
		var writeMu sync.Mutex
		var navURL string
		sendJSON := func(v any) {
			writeMu.Lock()
			defer writeMu.Unlock()
			_ = conn.WriteJSON(v)
		}
		for {
			_, raw, err := conn.ReadMessage()
			if err != nil {
				return
			}
			var msg struct {
				ID     uint64          `json:"id"`
				Method string          `json:"method"`
				Params json.RawMessage `json:"params"`
			}
			if json.Unmarshal(raw, &msg) != nil {
				continue
			}
			switch msg.Method {
			case "Browser.close":
				sendJSON(map[string]any{"id": msg.ID, "result": map[string]any{}})
				stopInst()
				return
			case "Target.createBrowserContext":
				sendJSON(map[string]any{"id": msg.ID, "result": map[string]any{"browserContextId": "ctx"}})
			case "Target.disposeBrowserContext":
				sendJSON(map[string]any{"id": msg.ID, "result": map[string]any{}})
			case "Target.createTarget":
				sendJSON(map[string]any{"id": msg.ID, "result": map[string]any{"targetId": "tgt"}})
			case "Target.attachToTarget":
				sendJSON(map[string]any{"id": msg.ID, "result": map[string]any{"sessionId": "sess"}})
			case "Network.enable", "Page.enable", "Fetch.enable", "Page.setDownloadBehavior":
				sendJSON(map[string]any{"id": msg.ID, "result": map[string]any{}})
			case "Page.navigate":
				var params struct {
					URL string `json:"url"`
				}
				_ = json.Unmarshal(msg.Params, &params)
				navURL = params.URL
				// Each engine takes 160ms; with MaxConcurrentPages=1 and PerEngineTimeout=260ms,
				// a queued 2nd engine waits 160ms for searchSem and would time out if its
				// per-engine timeout started before acquiring the semaphore.
				time.Sleep(160 * time.Millisecond)
				sendJSON(map[string]any{"id": msg.ID, "result": map[string]any{"frameId": "tgt"}})
				sendJSON(map[string]any{"method": "Network.responseReceived", "sessionId": "sess", "params": map[string]any{
					"frameId":  "tgt",
					"type":     "Document",
					"response": map[string]any{"url": navURL, "status": 200, "headers": map[string]any{}},
				}})
				sendJSON(map[string]any{"method": "Page.loadEventFired", "sessionId": "sess", "params": map[string]any{}})
			case "Runtime.evaluate":
				host := "bing.com"
				if strings.Contains(navURL, "google") {
					host = "google.com"
				}
				sendJSON(map[string]any{"id": msg.ID, "result": map[string]any{"result": map[string]any{"value": map[string]any{
					"url":   navURL,
					"title": "SERP",
					"text":  strings.Repeat("search results ", 25),
					"links": []map[string]any{{"title": "Result from " + host, "url": "https://" + host + ".example/hit", "snippet": "ok"}},
				}}}})
			}
		}
	}))
	defer cdpSrv.Close()

	pool := NewHeadlessPool(HeadlessOptions{
		MaxConcurrentPages:     1,
		OpenTimeout:            200 * time.Millisecond,
		PerEngineTimeout:       260 * time.Millisecond,
		SettleDelay:            1 * time.Millisecond,
		MultiSearchGraceWindow: 2 * time.Second,
	})
	pool.instance = &headlessInstance{
		endpoint:          cdpSrv.URL,
		webSocketEndpoint: "ws" + strings.TrimPrefix(cdpSrv.URL, "http"),
		stop:              stopInst,
		done:              doneCh,
	}
	defer func() { _ = pool.Close() }()

	resp, err := SearchMulti(context.Background(), pool, nil, SearchRequest{
		Query:      "queued budget",
		Sources:    []string{"google", "bing"},
		DeadlineMS: 3000,
	})
	if err != nil {
		t.Fatalf("SearchMulti failed: %v", err)
	}
	if len(resp.EnginesUsed) != 2 {
		t.Fatalf("expected both queued engines to succeed, got engines_used=%v outcomes=%+v", resp.EnginesUsed, resp.Engines)
	}
}
