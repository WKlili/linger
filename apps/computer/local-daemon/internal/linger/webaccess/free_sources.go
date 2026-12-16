package webaccess

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strings"
	"time"

	"golang.org/x/net/html"
)

const (
	defaultDuckDuckGoEndpoint   = "https://html.duckduckgo.com"
	defaultYouMCPEndpoint       = "https://api.you.com/mcp/free"
	youMCPProtocolVersion       = "2025-06-18"
	maxFreeSearchResponseSize   = 2 << 20
	maxConcurrentDuckDuckGoReqs = 3
)

var duckDuckGoRecencyMap = map[string]string{
	"day":   "d",
	"week":  "w",
	"month": "m",
	"year":  "y",
}

// FreeSearchOptions configures FreeSearchRunner.
type FreeSearchOptions struct {
	Client             *http.Client
	DuckDuckGoEndpoint string
	YouMCPEndpoint     string
	Timeout            time.Duration
}

// FreeSearchRunner executes built-in keyless HTTP search sources (DuckDuckGo
// HTML and You.com keyless MCP) directly from the user's computer so requests
// use the user's own IP and consume zero headless browser slots.
type FreeSearchRunner struct {
	client             *http.Client
	duckDuckGoEndpoint string
	youMCPEndpoint     string
	timeout            time.Duration
	ddgSem             chan struct{}
}

// NewFreeSearchRunner builds a FreeSearchRunner with safe defaults.
func NewFreeSearchRunner(opts FreeSearchOptions) *FreeSearchRunner {
	client := opts.Client
	if client == nil {
		transport := http.DefaultTransport.(*http.Transport).Clone()
		transport.MaxIdleConns = 64
		transport.MaxIdleConnsPerHost = 16
		transport.IdleConnTimeout = 90 * time.Second
		client = &http.Client{
			Transport: transport,
			Timeout:   10 * time.Second,
			CheckRedirect: func(_ *http.Request, via []*http.Request) error {
				if len(via) >= 5 {
					return errors.New("too many redirects")
				}
				return nil
			},
		}
	}
	ddg := strings.TrimRight(strings.TrimSpace(opts.DuckDuckGoEndpoint), "/")
	if ddg == "" {
		ddg = defaultDuckDuckGoEndpoint
	}
	you := strings.TrimSpace(opts.YouMCPEndpoint)
	if you == "" {
		you = defaultYouMCPEndpoint
	}
	timeout := opts.Timeout
	if timeout <= 0 {
		timeout = defaultPerEngineTimeout
	}
	return &FreeSearchRunner{
		client:             client,
		duckDuckGoEndpoint: ddg,
		youMCPEndpoint:     you,
		timeout:            timeout,
		ddgSem:             make(chan struct{}, maxConcurrentDuckDuckGoReqs),
	}
}

// Search runs one named built-in keyless source ("duckduckgo" or "you").
func (r *FreeSearchRunner) Search(ctx context.Context, source string, req SearchRequest) EngineSearchOutcome {
	callCtx, cancel := context.WithTimeout(ctx, r.timeout)
	defer cancel()
	switch source {
	case "duckduckgo":
		return r.searchDuckDuckGo(callCtx, req)
	case "you":
		return r.searchYou(callCtx, req)
	default:
		return EngineSearchOutcome{Engine: source, Signal: SignalError, Error: "unsupported free source"}
	}
}

func (r *FreeSearchRunner) searchDuckDuckGo(ctx context.Context, req SearchRequest) EngineSearchOutcome {
	// Pace concurrent DuckDuckGo HTML calls per host IP so burst workloads
	// queue gently instead of tripping instant anti-bot CAPTCHA walls.
	if r.ddgSem != nil {
		select {
		case r.ddgSem <- struct{}{}:
			defer func() { <-r.ddgSem }()
		case <-ctx.Done():
			return EngineSearchOutcome{Engine: "duckduckgo", Signal: SignalError, Error: ctx.Err().Error(), LocalOnly: true}
		}
	}
	query := formatScopedQuery(req.Query, req.Sites)
	form := url.Values{"q": {query}, "kl": {"wt-wt"}}
	if df := duckDuckGoRecencyMap[req.Recency]; df != "" {
		form.Set("df", df)
	}
	httpReq, err := http.NewRequestWithContext(ctx, http.MethodPost, r.duckDuckGoEndpoint+"/html/", strings.NewReader(form.Encode()))
	if err != nil {
		return EngineSearchOutcome{Engine: "duckduckgo", Signal: SignalError, Error: err.Error()}
	}
	httpReq.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	httpReq.Header.Set("Accept", "text/html")
	httpReq.Header.Set("User-Agent", "Mozilla/5.0 (compatible; LingerLocalSearch/1.0)")

	resp, err := r.client.Do(httpReq)
	if err != nil {
		return EngineSearchOutcome{Engine: "duckduckgo", Signal: SignalError, Error: err.Error()}
	}
	defer func() { _ = resp.Body.Close() }()

	if resp.StatusCode == http.StatusAccepted || resp.StatusCode == http.StatusTooManyRequests {
		return EngineSearchOutcome{Engine: "duckduckgo", Signal: SignalCaptcha, Error: fmt.Sprintf("http_%d", resp.StatusCode)}
	}
	if resp.StatusCode != http.StatusOK {
		return EngineSearchOutcome{Engine: "duckduckgo", Signal: SignalError, Error: fmt.Sprintf("http_%d", resp.StatusCode)}
	}
	body, err := io.ReadAll(io.LimitReader(resp.Body, maxFreeSearchResponseSize))
	if err != nil {
		return EngineSearchOutcome{Engine: "duckduckgo", Signal: SignalError, Error: err.Error()}
	}
	results := parseDuckDuckGoHTML(body, req.Limit)
	return EngineSearchOutcome{
		Engine:  "duckduckgo",
		Signal:  SignalOK,
		Count:   len(results),
		Results: results,
	}
}

func parseDuckDuckGoHTML(body []byte, limit int) []SearchResult {
	doc, err := html.Parse(bytes.NewReader(body))
	if err != nil {
		return nil
	}
	if limit <= 0 {
		limit = defaultSearchLimit
	}
	var results []SearchResult
	seen := make(map[string]bool, limit)
	var walk func(*html.Node)
	walk = func(n *html.Node) {
		if len(results) >= limit {
			return
		}
		if n.Type == html.ElementNode && hasHTMLClass(n, "result") && !hasHTMLClass(n, "result--ad") {
			title, href, snippet := extractDDGResultNode(n)
			resolved := unwrapDuckDuckGoURL(href)
			if resolved != "" && title != "" && !seen[resolved] {
				seen[resolved] = true
				results = append(results, SearchResult{
					Title:   title,
					URL:     resolved,
					Snippet: snippet,
				})
			}
			return
		}
		for c := n.FirstChild; c != nil; c = c.NextSibling {
			walk(c)
		}
	}
	walk(doc)
	return results
}

func extractDDGResultNode(root *html.Node) (title, href, snippet string) {
	var walk func(*html.Node)
	walk = func(n *html.Node) {
		if n.Type == html.ElementNode {
			if n.Data == "a" && hasHTMLClass(n, "result__a") && href == "" {
				href = htmlAttr(n, "href")
				title = collapseSpaces(nodeText(n))
			}
			if hasHTMLClass(n, "result__snippet") && snippet == "" {
				snippet = collapseSpaces(nodeText(n))
			}
		}
		for c := n.FirstChild; c != nil; c = c.NextSibling {
			walk(c)
		}
	}
	walk(root)
	return title, href, snippet
}

func unwrapDuckDuckGoURL(raw string) string {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return ""
	}
	if strings.HasPrefix(trimmed, "//") {
		trimmed = "https:" + trimmed
	}
	parsed, err := url.Parse(trimmed)
	if err != nil {
		return ""
	}
	host := strings.ToLower(parsed.Hostname())
	if (host == "duckduckgo.com" || strings.HasSuffix(host, ".duckduckgo.com")) && strings.HasPrefix(parsed.Path, "/l/") {
		if uddg := strings.TrimSpace(parsed.Query().Get("uddg")); uddg != "" {
			return unwrapSearchResultURL(uddg)
		}
		return ""
	}
	return unwrapSearchResultURL(trimmed)
}

func (r *FreeSearchRunner) searchYou(ctx context.Context, req SearchRequest) EngineSearchOutcome {
	sessionID, err := r.youMCPInitialize(ctx)
	if err != nil {
		signal := SignalError
		if errors.Is(err, errFreeRateLimited) {
			signal = SignalCaptcha
		}
		return EngineSearchOutcome{Engine: "you", Signal: signal, Error: err.Error()}
	}
	args := map[string]any{
		"query": formatScopedQuery(req.Query, req.Sites),
		"count": min(max(req.Limit, 1), maxSearchLimit),
	}
	if req.Recency != "" {
		args["freshness"] = req.Recency
	}
	rawResult, err := r.youMCPCall(ctx, sessionID, 2, "tools/call", map[string]any{
		"name":      "you-search",
		"arguments": args,
	})
	if err != nil {
		signal := SignalError
		if errors.Is(err, errFreeRateLimited) {
			signal = SignalCaptcha
		}
		return EngineSearchOutcome{Engine: "you", Signal: signal, Error: err.Error()}
	}
	results, parseErr := parseYouMCPResults(rawResult, req.Limit)
	if parseErr != nil {
		signal := SignalError
		if errors.Is(parseErr, errFreeRateLimited) {
			signal = SignalCaptcha
		}
		return EngineSearchOutcome{Engine: "you", Signal: signal, Error: parseErr.Error()}
	}
	return EngineSearchOutcome{
		Engine:  "you",
		Signal:  SignalOK,
		Count:   len(results),
		Results: results,
	}
}

var errFreeRateLimited = errors.New("rate limited")

func (r *FreeSearchRunner) youMCPInitialize(ctx context.Context) (string, error) {
	payload := map[string]any{
		"jsonrpc": "2.0",
		"id":      1,
		"method":  "initialize",
		"params": map[string]any{
			"protocolVersion": youMCPProtocolVersion,
			"capabilities":    map[string]any{},
			"clientInfo":      map[string]any{"name": "linger-local-search", "version": "1.0"},
		},
	}
	body, _ := json.Marshal(payload)
	httpReq, err := http.NewRequestWithContext(ctx, http.MethodPost, r.youMCPEndpoint, bytes.NewReader(body))
	if err != nil {
		return "", err
	}
	httpReq.Header.Set("Content-Type", "application/json")
	httpReq.Header.Set("Accept", "application/json, text/event-stream")
	httpReq.Header.Set("MCP-Protocol-Version", youMCPProtocolVersion)
	resp, err := r.client.Do(httpReq)
	if err != nil {
		return "", err
	}
	defer func() { _ = resp.Body.Close() }()
	_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 256<<10))
	if resp.StatusCode == http.StatusTooManyRequests {
		return "", errFreeRateLimited
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return "", fmt.Errorf("you mcp init http_%d", resp.StatusCode)
	}
	sessionID := strings.TrimSpace(resp.Header.Get("Mcp-Session-Id"))

	// Complete MCP Streamable HTTP handshake with notifications/initialized.
	notifBody, _ := json.Marshal(map[string]any{
		"jsonrpc": "2.0",
		"method":  "notifications/initialized",
	})
	notifReq, err := http.NewRequestWithContext(ctx, http.MethodPost, r.youMCPEndpoint, bytes.NewReader(notifBody))
	if err == nil {
		notifReq.Header.Set("Content-Type", "application/json")
		notifReq.Header.Set("Accept", "application/json, text/event-stream")
		notifReq.Header.Set("MCP-Protocol-Version", youMCPProtocolVersion)
		if sessionID != "" {
			notifReq.Header.Set("Mcp-Session-Id", sessionID)
		}
		if notifResp, notifErr := r.client.Do(notifReq); notifErr == nil {
			_, _ = io.Copy(io.Discard, io.LimitReader(notifResp.Body, 64<<10))
			_ = notifResp.Body.Close()
		}
	}
	return sessionID, nil
}

func (r *FreeSearchRunner) youMCPCall(ctx context.Context, sessionID string, id int, method string, params any) (json.RawMessage, error) {
	payload := map[string]any{
		"jsonrpc": "2.0",
		"id":      id,
		"method":  method,
		"params":  params,
	}
	body, _ := json.Marshal(payload)
	httpReq, err := http.NewRequestWithContext(ctx, http.MethodPost, r.youMCPEndpoint, bytes.NewReader(body))
	if err != nil {
		return nil, err
	}
	httpReq.Header.Set("Content-Type", "application/json")
	httpReq.Header.Set("Accept", "application/json, text/event-stream")
	httpReq.Header.Set("MCP-Protocol-Version", youMCPProtocolVersion)
	if sessionID != "" {
		httpReq.Header.Set("Mcp-Session-Id", sessionID)
	}
	resp, err := r.client.Do(httpReq)
	if err != nil {
		return nil, err
	}
	defer func() { _ = resp.Body.Close() }()
	if resp.StatusCode == http.StatusTooManyRequests {
		return nil, errFreeRateLimited
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return nil, fmt.Errorf("you mcp call http_%d", resp.StatusCode)
	}
	ct := strings.ToLower(resp.Header.Get("Content-Type"))
	var raw []byte
	if strings.Contains(ct, "text/event-stream") {
		raw, err = readYouMCPSSEMessage(io.LimitReader(resp.Body, maxFreeSearchResponseSize), id)
		if err != nil {
			return nil, err
		}
	} else {
		raw, err = io.ReadAll(io.LimitReader(resp.Body, maxFreeSearchResponseSize))
		if err != nil {
			return nil, err
		}
	}
	var rpc struct {
		Result json.RawMessage `json:"result"`
		Error  *struct {
			Code    int    `json:"code"`
			Message string `json:"message"`
		} `json:"error"`
	}
	if err := json.Unmarshal(raw, &rpc); err != nil {
		return nil, err
	}
	if rpc.Error != nil {
		if rpc.Error.Code == http.StatusTooManyRequests {
			return nil, errFreeRateLimited
		}
		return nil, errors.New(rpc.Error.Message)
	}
	return rpc.Result, nil
}

// readYouMCPSSEMessage streams an SSE response line-by-line, joining multi-line
// data: blocks within each event frame until a JSON-RPC message matching wantID
// arrives (preventing io.ReadAll hangs on keep-alive streams and skipping
// unrelated server notifications).
func readYouMCPSSEMessage(r io.Reader, wantID int) ([]byte, error) {
	scanner := bufio.NewScanner(r)
	scanner.Buffer(make([]byte, 0, 64<<10), maxFreeSearchResponseSize)
	var dataLines []string
	var lastFrame []byte

	matchFrame := func(lines []string) ([]byte, bool) {
		if len(lines) == 0 {
			return nil, false
		}
		joined := strings.TrimSpace(strings.Join(lines, "\n"))
		if joined == "" || joined == "[DONE]" {
			return nil, false
		}
		frame := []byte(joined)
		lastFrame = frame
		var env struct {
			ID *int `json:"id"`
		}
		if json.Unmarshal(frame, &env) == nil && env.ID != nil && *env.ID == wantID {
			return frame, true
		}
		return nil, false
	}

	for scanner.Scan() {
		line := strings.TrimRight(scanner.Text(), "\r")
		if line == "" {
			if matched, ok := matchFrame(dataLines); ok {
				return matched, nil
			}
			dataLines = dataLines[:0]
			continue
		}
		if strings.HasPrefix(line, ":") {
			continue
		}
		if after, ok := strings.CutPrefix(line, "data:"); ok {
			if strings.HasPrefix(after, " ") {
				after = after[1:]
			}
			dataLines = append(dataLines, after)
		}
	}
	if err := scanner.Err(); err != nil {
		return nil, err
	}
	if matched, ok := matchFrame(dataLines); ok {
		return matched, nil
	}
	if len(lastFrame) > 0 {
		return lastFrame, nil
	}
	return nil, errors.New("empty you mcp sse stream")
}

func parseYouMCPResults(raw json.RawMessage, limit int) ([]SearchResult, error) {
	var called struct {
		IsError           bool            `json:"isError"`
		StructuredContent json.RawMessage `json:"structuredContent"`
		Content           []struct {
			Type string `json:"type"`
			Text string `json:"text"`
		} `json:"content"`
	}
	if err := json.Unmarshal(raw, &called); err != nil {
		return nil, fmt.Errorf("decode you mcp tool response: %w", err)
	}
	if called.IsError {
		return nil, errors.New("you mcp tool returned isError=true")
	}
	structured := called.StructuredContent
	if len(structured) == 0 && len(called.Content) > 0 && called.Content[0].Type == "text" {
		structured = json.RawMessage(called.Content[0].Text)
	}
	if len(structured) == 0 {
		return nil, errors.New("you mcp tool returned empty content")
	}
	var decoded struct {
		Results struct {
			Web []struct {
				Title       string   `json:"title"`
				URL         string   `json:"url"`
				Description string   `json:"description"`
				Snippets    []string `json:"snippets"`
			} `json:"web"`
		} `json:"results"`
		Web []struct {
			Title       string   `json:"title"`
			URL         string   `json:"url"`
			Description string   `json:"description"`
			Snippets    []string `json:"snippets"`
		} `json:"web"`
	}
	if err := json.Unmarshal(structured, &decoded); err != nil {
		return nil, fmt.Errorf("decode you mcp structured results: %w", err)
	}
	items := decoded.Results.Web
	if len(items) == 0 {
		items = decoded.Web
	}
	if limit <= 0 {
		limit = defaultSearchLimit
	}
	out := make([]SearchResult, 0, min(len(items), limit))
	seen := make(map[string]bool, limit)
	for _, item := range items {
		resolved := unwrapSearchResultURL(item.URL)
		title := strings.TrimSpace(item.Title)
		if resolved == "" || title == "" || seen[resolved] {
			continue
		}
		seen[resolved] = true
		snippet := strings.TrimSpace(item.Description)
		if snippet == "" && len(item.Snippets) > 0 {
			snippet = strings.TrimSpace(item.Snippets[0])
		}
		out = append(out, SearchResult{Title: title, URL: resolved, Snippet: snippet})
		if len(out) >= limit {
			break
		}
	}
	return out, nil
}

func hasHTMLClass(n *html.Node, want string) bool {
	for _, attr := range n.Attr {
		if attr.Key == "class" {
			for _, cls := range strings.Fields(attr.Val) {
				if cls == want {
					return true
				}
			}
		}
	}
	return false
}

func htmlAttr(n *html.Node, key string) string {
	for _, attr := range n.Attr {
		if attr.Key == key {
			return attr.Val
		}
	}
	return ""
}

func nodeText(n *html.Node) string {
	var buf strings.Builder
	var walk func(*html.Node)
	walk = func(cur *html.Node) {
		if cur.Type == html.TextNode {
			buf.WriteString(cur.Data)
		}
		for c := cur.FirstChild; c != nil; c = c.NextSibling {
			walk(c)
		}
	}
	walk(n)
	return buf.String()
}

func collapseSpaces(s string) string {
	return strings.Join(strings.Fields(s), " ")
}
