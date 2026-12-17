package webaccess

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/gorilla/websocket"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/process"
)

const (
	defaultMaxConcurrentPages  = 3
	defaultHeadlessIdleTimeout = 2 * time.Minute
	defaultHeadlessOpenTimeout = 15 * time.Second
	defaultGoogleProbeTimeout  = 5 * time.Second
	defaultHeadlessStartLimit  = 15 * time.Second
	defaultHeadlessSettleDelay = 900 * time.Millisecond
)

// HeadlessOptions configures HeadlessPool.
type HeadlessOptions struct {
	Environment            []string
	MaxConcurrentPages     int
	IdleTimeout            time.Duration
	OpenTimeout            time.Duration
	GoogleProbeTimeout     time.Duration
	SettleDelay            time.Duration
	PerEngineTimeout       time.Duration
	MultiSearchGraceWindow time.Duration
	Proxy                  *publicProxy
	// GoogleSearchURL, BingSearchURL, and EngineSearchURL optionally override URL builders in tests.
	GoogleSearchURL func(req SearchRequest) string
	BingSearchURL   func(req SearchRequest) string
	EngineSearchURL func(engine string, req SearchRequest) string
}

type headlessInstance struct {
	endpoint          string
	webSocketEndpoint string
	profileDir        string
	stop              context.CancelFunc
	done              chan struct{}
	closeOnce         sync.Once
}

// HeadlessPool supervises a single lazily-started anonymous headless Chromium
// browser with per-request isolated BrowserContexts, separate bounded open and
// search concurrency lanes (openSem up to MaxConcurrentPages, searchSem up to
// min(3, MaxConcurrentPages)), and automatic idle shutdown + temp profile deletion.
type HeadlessPool struct {
	opts      HeadlessOptions
	openSem   chan struct{}
	searchSem chan struct{}

	mu         sync.Mutex
	closed     bool
	active     int
	instance   *headlessInstance
	ownedProxy *publicProxy
	idleTimer  *time.Timer
	startMu    sync.Mutex
}

// NewHeadlessPool creates an anonymous headless browser pool.
func NewHeadlessPool(opts HeadlessOptions) *HeadlessPool {
	if opts.MaxConcurrentPages <= 0 {
		opts.MaxConcurrentPages = defaultMaxConcurrentPages
	}
	if opts.IdleTimeout <= 0 {
		opts.IdleTimeout = defaultHeadlessIdleTimeout
	}
	if opts.OpenTimeout <= 0 {
		opts.OpenTimeout = defaultHeadlessOpenTimeout
	}
	if opts.GoogleProbeTimeout <= 0 {
		opts.GoogleProbeTimeout = defaultGoogleProbeTimeout
	}
	if opts.SettleDelay <= 0 {
		opts.SettleDelay = defaultHeadlessSettleDelay
	}
	if opts.PerEngineTimeout <= 0 {
		opts.PerEngineTimeout = defaultPerEngineTimeout
	}
	if opts.MultiSearchGraceWindow <= 0 {
		opts.MultiSearchGraceWindow = multiSearchGraceWindow
	}
	if opts.GoogleSearchURL == nil {
		opts.GoogleSearchURL = buildGoogleSearchURL
	}
	if opts.BingSearchURL == nil {
		opts.BingSearchURL = buildBingSearchURL
	}
	if len(opts.Environment) == 0 {
		opts.Environment = stripProxyEnv(os.Environ())
	} else {
		opts.Environment = stripProxyEnv(opts.Environment)
	}
	searchCap := min(maxConcurrentSearchPages, opts.MaxConcurrentPages)
	return &HeadlessPool{
		opts:      opts,
		openSem:   make(chan struct{}, opts.MaxConcurrentPages),
		searchSem: make(chan struct{}, searchCap),
	}
}

// BrowserAvailable reports whether a system Chrome/Edge/Chromium executable exists.
func (p *HeadlessPool) BrowserAvailable() bool {
	return discoverBrowserExecutable(p.opts.Environment) != ""
}

// Close shuts down any running headless browser and removes its throwaway profile.
func (p *HeadlessPool) Close() error {
	p.mu.Lock()
	p.closed = true
	if p.idleTimer != nil {
		p.idleTimer.Stop()
		p.idleTimer = nil
	}
	inst := p.instance
	p.instance = nil
	ownedProxy := p.ownedProxy
	p.ownedProxy = nil
	p.mu.Unlock()
	if inst != nil {
		inst.close()
	}
	if ownedProxy != nil {
		_ = ownedProxy.Close()
	}
	return nil
}

func (p *HeadlessPool) acquire(ctx context.Context) (func(), error) {
	return p.acquireLane(ctx, p.openSem)
}

func (p *HeadlessPool) acquireSearch(ctx context.Context) (func(), error) {
	return p.acquireLane(ctx, p.searchSem)
}

func (p *HeadlessPool) acquireLane(ctx context.Context, lane chan struct{}) (func(), error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	select {
	case lane <- struct{}{}:
	case <-ctx.Done():
		return nil, ctx.Err()
	}
	p.mu.Lock()
	if p.closed {
		p.mu.Unlock()
		<-lane
		return nil, errors.New("headless pool closed")
	}
	p.active++
	if p.idleTimer != nil {
		p.idleTimer.Stop()
		p.idleTimer = nil
	}
	p.mu.Unlock()

	var once sync.Once
	return func() {
		once.Do(func() {
			p.mu.Lock()
			p.active--
			if p.active == 0 && !p.closed && p.instance != nil {
				inst := p.instance
				p.idleTimer = time.AfterFunc(p.opts.IdleTimeout, func() {
					p.expireIdle(inst)
				})
			}
			p.mu.Unlock()
			<-lane
		})
	}, nil
}

func (p *HeadlessPool) expireIdle(target *headlessInstance) {
	p.mu.Lock()
	if p.closed || p.active > 0 || p.instance != target {
		p.mu.Unlock()
		return
	}
	p.instance = nil
	p.idleTimer = nil
	p.mu.Unlock()
	target.close()
}

func (p *HeadlessPool) ensureBrowser(ctx context.Context) (*headlessInstance, error) {
	p.mu.Lock()
	if p.closed {
		p.mu.Unlock()
		return nil, errors.New("headless pool closed")
	}
	if p.instance != nil && p.instance.alive() {
		inst := p.instance
		p.mu.Unlock()
		return inst, nil
	}
	p.mu.Unlock()

	p.startMu.Lock()
	defer p.startMu.Unlock()
	if err := ctx.Err(); err != nil {
		return nil, err
	}

	p.mu.Lock()
	if p.closed {
		p.mu.Unlock()
		return nil, errors.New("headless pool closed")
	}
	if p.instance != nil {
		if p.instance.alive() {
			inst := p.instance
			p.mu.Unlock()
			return inst, nil
		}
		stale := p.instance
		p.instance = nil
		p.mu.Unlock()
		stale.close()
	} else {
		p.mu.Unlock()
	}

	proxyURL, err := p.ensureProxyURL()
	if err != nil {
		return nil, err
	}
	inst, err := startHeadlessBrowser(ctx, p.opts.Environment, proxyURL)
	if err != nil {
		return nil, err
	}
	p.mu.Lock()
	if p.closed {
		p.mu.Unlock()
		inst.close()
		return nil, errors.New("headless pool closed")
	}
	p.instance = inst
	p.mu.Unlock()
	return inst, nil
}

func (p *HeadlessPool) ensureProxyURL() (string, error) {
	if proxyURL := p.opts.Proxy.URL(); proxyURL != "" {
		return proxyURL, nil
	}
	p.mu.Lock()
	owned := p.ownedProxy
	p.mu.Unlock()
	if owned == nil {
		started, err := startPublicProxy()
		if err != nil {
			return "", fmt.Errorf("start headless public proxy: %w", err)
		}
		p.mu.Lock()
		if p.closed {
			p.mu.Unlock()
			_ = started.Close()
			return "", errors.New("headless pool closed")
		}
		p.ownedProxy = started
		owned = started
		p.mu.Unlock()
	}
	return owned.URL(), nil
}

func (i *headlessInstance) alive() bool {
	if i == nil {
		return false
	}
	select {
	case <-i.done:
		return false
	default:
		return true
	}
}

func (i *headlessInstance) close() {
	if i == nil {
		return
	}
	i.closeOnce.Do(func() {
		if i.alive() && i.webSocketEndpoint != "" {
			ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
			if sock, _, err := (&websocket.Dialer{HandshakeTimeout: time.Second}).DialContext(ctx, i.webSocketEndpoint, nil); err == nil { //nolint:bodyclose // gorilla/websocket documents no body close
				_ = sock.SetWriteDeadline(time.Now().Add(time.Second))
				_ = sock.WriteJSON(map[string]any{"id": 1, "method": "Browser.close"})
				_ = sock.Close()
			}
			select {
			case <-i.done:
			case <-ctx.Done():
			}
			cancel()
		}
		if i.stop != nil {
			i.stop()
		}
		select {
		case <-i.done:
		case <-time.After(5 * time.Second):
		}
		if i.profileDir != "" {
			_ = os.RemoveAll(i.profileDir)
		}
	})
}

// headlessBrowserArgs returns the Chromium launch flags for CH2 anonymous
// headless mode. It always uses an isolated throwaway profile and incognito
// mode so no user cookies or login state can ever enter the headless browser.
func headlessBrowserArgs(profileDir, proxyURL string) []string {
	args := []string{
		"--headless=new",
		"--user-data-dir=" + profileDir,
		"--remote-debugging-address=127.0.0.1",
		"--remote-debugging-port=0",
		"--incognito",
		"--disable-extensions",
		"--no-first-run",
		"--no-default-browser-check",
		"--disable-background-mode",
		"--disable-gpu",
		"--mute-audio",
		"--use-mock-keychain",
		"--disable-blink-features=AutomationControlled",
		"--window-size=1280,900",
	}
	if proxyURL != "" {
		args = append(args,
			"--proxy-server="+proxyURL,
			"--proxy-bypass-list=<-loopback>",
			"--disable-quic",
			"--force-webrtc-ip-handling-policy=disable_non_proxied_udp",
		)
	}
	if runtime.GOOS == "linux" {
		args = append(args, "--password-store=basic")
	}
	return append(args, "about:blank")
}

func startHeadlessBrowser(ctx context.Context, env []string, proxyURL string) (*headlessInstance, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	executable := discoverBrowserExecutable(env)
	if executable == "" {
		return nil, ErrBrowserUnavailable
	}
	profileDir, err := createAnonymousProfileDir(executable, env, "linger-web-headless")
	if err != nil {
		return nil, fmt.Errorf("create headless profile directory: %w", err)
	}
	portFile := filepath.Join(profileDir, "DevToolsActivePort")
	args := headlessBrowserArgs(profileDir, proxyURL)
	cmd := exec.Command(executable, args...)
	cmd.Env = stripProxyEnv(env)
	if runtime.GOOS == "linux" {
		cmd.Env = withoutEnvKey(cmd.Env, "DBUS_SESSION_BUS_ADDRESS")
	}
	procCtx, stop := context.WithCancel(context.Background())
	inst := &headlessInstance{
		profileDir: profileDir,
		stop:       stop,
		done:       make(chan struct{}),
	}
	go func() {
		_ = process.RunWindowed(procCtx, cmd, time.Second)
		close(inst.done)
	}()

	loopbackClient := &http.Client{
		Timeout:   time.Second,
		Transport: &http.Transport{Proxy: nil},
	}
	defer loopbackClient.CloseIdleConnections()

	readyCtx, cancel := context.WithTimeout(ctx, defaultHeadlessStartLimit)
	defer cancel()
	for {
		select {
		case <-inst.done:
			inst.close()
			return nil, fmt.Errorf("%w: headless browser exited before opening DevTools port", ErrBrowserUnavailable)
		default:
		}
		if data, readErr := os.ReadFile(portFile); readErr == nil && len(data) < 4096 {
			lines := strings.Split(strings.TrimSpace(string(data)), "\n")
			if len(lines) >= 2 && strings.HasPrefix(strings.TrimSpace(lines[1]), "/devtools/browser/") {
				port, parseErr := strconv.Atoi(strings.TrimSpace(lines[0]))
				if parseErr == nil && port > 0 && port < 65536 {
					inst.endpoint = fmt.Sprintf("http://127.0.0.1:%d", port)
					inst.webSocketEndpoint = fmt.Sprintf("ws://127.0.0.1:%d%s", port, strings.TrimSpace(lines[1]))
					req, _ := http.NewRequestWithContext(readyCtx, http.MethodGet, inst.endpoint+"/json/version", nil)
					resp, reqErr := loopbackClient.Do(req)
					if reqErr == nil {
						_ = resp.Body.Close()
						if resp.StatusCode == http.StatusOK {
							return inst, nil
						}
					}
				}
			}
		}
		select {
		case <-readyCtx.Done():
			inst.close()
			return nil, fmt.Errorf("%w: headless browser did not become ready: %w", ErrBrowserUnavailable, readyCtx.Err())
		case <-time.After(100 * time.Millisecond):
		}
	}
}

// Open renders a single public URL inside a fresh isolated headless
// BrowserContext and classifies structured page signals.
func (p *HeadlessPool) Open(ctx context.Context, rawURL string) (OpenResponse, error) {
	validated, err := ValidatePublicURL(ctx, rawURL)
	if err != nil {
		return OpenResponse{}, err
	}
	openCtx, cancel := context.WithTimeout(ctx, p.opts.OpenTimeout)
	defer cancel()

	release, err := p.acquire(openCtx)
	if err != nil {
		return OpenResponse{}, err
	}
	defer release()

	inst, err := p.ensureBrowser(openCtx)
	if err != nil {
		return OpenResponse{}, err
	}
	obs, _, err := p.runIsolatedPage(openCtx, inst, validated.String(), openPageExtractJS)
	if err != nil {
		return OpenResponse{}, err
	}
	body, truncated := truncateBody(obs.Text)
	obs.Text = body
	signal := ClassifyPage(obs)
	finalURL := obs.URL
	if finalURL == "" {
		finalURL = validated.String()
	}
	return OpenResponse{
		Channel:    ChannelAnonymousHeadless,
		URL:        validated.String(),
		FinalURL:   finalURL,
		Title:      strings.TrimSpace(obs.Title),
		Text:       body,
		Truncated:  truncated,
		HTTPStatus: obs.HTTPStatus,
		Signal:     signal,
	}, nil
}

// Search queries Google first (5s reachability timeout) and falls back to Bing
// if Google is unreachable or blocked in headless mode.
func (p *HeadlessPool) Search(ctx context.Context, req SearchRequest) (SearchResponse, error) {
	req = normalizeSearchRequest(req)
	if req.Query == "" {
		return SearchResponse{}, errors.New("query is required")
	}
	searchCtx, cancel := context.WithTimeout(ctx, p.opts.OpenTimeout)
	defer cancel()

	release, err := p.acquireSearch(searchCtx)
	if err != nil {
		return SearchResponse{}, err
	}
	defer release()

	inst, err := p.ensureBrowser(searchCtx)
	if err != nil {
		return SearchResponse{}, err
	}

	googleURL := p.opts.GoogleSearchURL(req)
	googleCtx, googleCancel := context.WithTimeout(searchCtx, p.opts.GoogleProbeTimeout)
	googleResp, googleErr := p.searchOnEngine(googleCtx, inst, "google", googleURL, req)
	googleCancel()
	if googleErr == nil && googleResp.Signal == SignalOK {
		return googleResp, nil
	}
	if googleErr != nil {
		slog.Debug("webaccess.headless.google_fallback_bing", "error", googleErr)
	}

	bingURL := p.opts.BingSearchURL(req)
	bingResp, bingErr := p.searchOnEngine(searchCtx, inst, "bing", bingURL, req)
	if bingErr != nil {
		if googleErr == nil {
			return googleResp, nil
		}
		return SearchResponse{}, fmt.Errorf("search failed on google (%w) and bing (%w)", googleErr, bingErr)
	}
	return bingResp, nil
}

// searchSingleEngine runs a single named search engine in the dedicated search
// semaphore lane so concurrent searches never starve page-open requests.
func (p *HeadlessPool) searchSingleEngine(ctx context.Context, engine string, req SearchRequest) (SearchResponse, error) {
	targetURL := buildEngineSearchURL(p.opts, engine, req)
	if targetURL == "" {
		return SearchResponse{}, fmt.Errorf("unsupported search engine %q", engine)
	}
	release, err := p.acquireSearch(ctx)
	if err != nil {
		return SearchResponse{}, fmt.Errorf("%w: %w", errLocalQueueWait, err)
	}
	defer release()

	inst, err := p.ensureBrowser(ctx)
	if err != nil {
		return SearchResponse{}, fmt.Errorf("%w: %w", errLocalQueueWait, err)
	}
	// Apply the per-engine timeout only after a searchSem slot is acquired and
	// Chromium is running, so queued engines and cold startups do not exhaust an
	// engine's page-load budget before navigation begins.
	engineCtx, cancel := context.WithTimeout(ctx, p.opts.PerEngineTimeout)
	defer cancel()
	return p.searchOnEngine(engineCtx, inst, engine, targetURL, req)
}

func (p *HeadlessPool) searchOnEngine(ctx context.Context, inst *headlessInstance, engine, targetURL string, req SearchRequest) (SearchResponse, error) {
	if _, err := ValidatePublicURL(ctx, targetURL); err != nil {
		return SearchResponse{}, err
	}
	obs, links, err := p.runIsolatedPage(ctx, inst, targetURL, serpExtractJS)
	if err != nil {
		return SearchResponse{}, err
	}
	signal := ClassifySERP(obs)
	results := extractSERPResults(engine, links, req.Limit)
	finalURL := obs.URL
	if finalURL == "" {
		finalURL = targetURL
	}
	return SearchResponse{
		Channel:  ChannelAnonymousHeadless,
		Engine:   engine,
		Query:    req.Query,
		FinalURL: finalURL,
		Signal:   signal,
		Results:  results,
	}, nil
}

type isolatedCDPTarget struct {
	browserContextID string
	targetID         string
	sessionID        string
}

func createIsolatedTarget(ctx context.Context, client *cdpClient) (isolatedCDPTarget, func(), error) {
	rawCtx, err := client.call(ctx, "", "Target.createBrowserContext", map[string]any{"disposeOnDetach": true})
	if err != nil {
		return isolatedCDPTarget{}, nil, err
	}
	var ctxResp struct {
		BrowserContextID string `json:"browserContextId"`
	}
	if err := json.Unmarshal(rawCtx, &ctxResp); err != nil || ctxResp.BrowserContextID == "" {
		return isolatedCDPTarget{}, nil, errors.New("cdp createBrowserContext returned empty id")
	}
	dispose := func() {
		cleanupCtx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
		_, _ = client.call(cleanupCtx, "", "Target.disposeBrowserContext", map[string]any{"browserContextId": ctxResp.BrowserContextID})
		cancel()
	}

	rawTarget, err := client.call(ctx, "", "Target.createTarget", map[string]any{
		"url":              "about:blank",
		"browserContextId": ctxResp.BrowserContextID,
	})
	if err != nil {
		dispose()
		return isolatedCDPTarget{}, nil, err
	}
	var targetResp struct {
		TargetID string `json:"targetId"`
	}
	if err := json.Unmarshal(rawTarget, &targetResp); err != nil || targetResp.TargetID == "" {
		dispose()
		return isolatedCDPTarget{}, nil, errors.New("cdp createTarget returned empty targetId")
	}

	rawAttach, err := client.call(ctx, "", "Target.attachToTarget", map[string]any{
		"targetId": targetResp.TargetID,
		"flatten":  true,
	})
	if err != nil {
		dispose()
		return isolatedCDPTarget{}, nil, err
	}
	var attachResp struct {
		SessionID string `json:"sessionId"`
	}
	if err := json.Unmarshal(rawAttach, &attachResp); err != nil || attachResp.SessionID == "" {
		dispose()
		return isolatedCDPTarget{}, nil, errors.New("cdp attachToTarget returned empty sessionId")
	}

	sessionID := attachResp.SessionID
	if _, err := client.call(ctx, sessionID, "Page.enable", nil); err != nil {
		dispose()
		return isolatedCDPTarget{}, nil, err
	}
	if _, err := client.call(ctx, sessionID, "Network.enable", nil); err != nil {
		dispose()
		return isolatedCDPTarget{}, nil, err
	}
	// Subresources are enforced at the TCP boundary by publicProxy; scope CDP
	// Fetch interception to Document requests so asset-heavy pages avoid
	// per-subresource DNS round-trips while keeping clean Document-block errors.
	if _, err := client.call(ctx, sessionID, "Fetch.enable", map[string]any{
		"patterns": []map[string]any{{"urlPattern": "*", "resourceType": "Document", "requestStage": "Request"}},
	}); err != nil {
		dispose()
		return isolatedCDPTarget{}, nil, err
	}
	return isolatedCDPTarget{
		browserContextID: ctxResp.BrowserContextID,
		targetID:         targetResp.TargetID,
		sessionID:        sessionID,
	}, dispose, nil
}

func startCDPEventLoop(ctx context.Context, client *cdpClient, target isolatedCDPTarget, guard *cdpPageGuard, docResp *cdpDocResponse) {
	go func() {
		for {
			select {
			case <-ctx.Done():
				return
			case <-client.done:
				return
			case ev := <-client.events:
				if ev.SessionID != target.sessionID {
					continue
				}
				switch ev.Method {
				case "Fetch.requestPaused":
					var paused struct {
						RequestID    string `json:"requestId"`
						FrameID      string `json:"frameId"`
						ResourceType string `json:"resourceType"`
						Request      struct {
							URL string `json:"url"`
						} `json:"request"`
					}
					if json.Unmarshal(ev.Params, &paused) != nil || paused.RequestID == "" {
						continue
					}
					isMainDoc := paused.ResourceType == "Document" && (paused.FrameID == "" || paused.FrameID == target.targetID)
					reqID := paused.RequestID
					reqURL := paused.Request.URL
					go func() {
						if checkErr := guard.checkURL(ctx, reqURL, isMainDoc); checkErr != nil {
							_, _ = client.call(ctx, target.sessionID, "Fetch.failRequest", map[string]any{
								"requestId":   reqID,
								"errorReason": "BlockedByClient",
							})
						} else {
							_, _ = client.call(ctx, target.sessionID, "Fetch.continueRequest", map[string]any{
								"requestId": reqID,
							})
						}
					}()
				case "Network.responseReceived":
					var rec struct {
						FrameID  string `json:"frameId"`
						Type     string `json:"type"`
						Response struct {
							URL     string         `json:"url"`
							Status  int            `json:"status"`
							Headers map[string]any `json:"headers"`
						} `json:"response"`
					}
					if json.Unmarshal(ev.Params, &rec) == nil {
						docResp.recordResponse(rec.FrameID, rec.Type, rec.Response.URL, rec.Response.Status, rec.Response.Headers)
					}
				case "Page.loadEventFired":
					docResp.markLoaded()
				}
			}
		}
	}()
}

func (p *HeadlessPool) waitForLoadAndSettle(ctx context.Context, guard *cdpPageGuard, docResp *cdpDocResponse) error {
	waitDeadline := time.Now().Add(p.opts.OpenTimeout)
	if dl, ok := ctx.Deadline(); ok {
		waitDeadline = dl.Add(-1 * time.Second)
	}
	if waitFor := time.Until(waitDeadline); waitFor > 0 {
		timer := time.NewTimer(waitFor)
		select {
		case <-docResp.loadFired:
			timer.Stop()
		case <-timer.C:
		case <-ctx.Done():
			timer.Stop()
			if blockErr := guard.documentBlockError(); blockErr != nil {
				return blockErr
			}
			return ctx.Err()
		}
	}
	if blockErr := guard.documentBlockError(); blockErr != nil {
		return blockErr
	}
	if p.opts.SettleDelay > 0 {
		settleFor := p.opts.SettleDelay
		if dl, ok := ctx.Deadline(); ok {
			if remaining := time.Until(dl) - 1500*time.Millisecond; remaining < settleFor {
				settleFor = remaining
			}
		}
		if settleFor > 0 {
			timer := time.NewTimer(settleFor)
			select {
			case <-timer.C:
			case <-ctx.Done():
				timer.Stop()
			}
		}
	}
	return guard.documentBlockError()
}

func evaluateDOMExtraction(ctx context.Context, client *cdpClient, sessionID, extractScript string) (rawDOMExtraction, error) {
	evalCtx := ctx
	if ctx.Err() != nil {
		var cancel context.CancelFunc
		evalCtx, cancel = context.WithTimeout(context.Background(), 2*time.Second)
		defer cancel()
	}
	rawEval, err := client.call(evalCtx, sessionID, "Runtime.evaluate", map[string]any{
		"expression":    extractScript,
		"returnByValue": true,
		"awaitPromise":  false,
	})
	if err != nil {
		return rawDOMExtraction{}, err
	}
	var evalResp struct {
		Result struct {
			Value json.RawMessage `json:"value"`
		} `json:"result"`
		ExceptionDetails *struct {
			Text string `json:"text"`
		} `json:"exceptionDetails"`
	}
	if err := json.Unmarshal(rawEval, &evalResp); err != nil {
		return rawDOMExtraction{}, err
	}
	if evalResp.ExceptionDetails != nil {
		return rawDOMExtraction{}, fmt.Errorf("page extraction error: %s", evalResp.ExceptionDetails.Text)
	}
	var extracted rawDOMExtraction
	if len(evalResp.Result.Value) > 0 {
		_ = json.Unmarshal(evalResp.Result.Value, &extracted)
	}
	return extracted, nil
}

func (p *HeadlessPool) runIsolatedPage(ctx context.Context, inst *headlessInstance, targetURL, extractScript string) (PageObservation, []serpLink, error) {
	client, err := dialCDP(ctx, inst.webSocketEndpoint)
	if err != nil {
		return PageObservation{}, nil, err
	}
	defer client.close()

	target, dispose, err := createIsolatedTarget(ctx, client)
	if err != nil {
		return PageObservation{}, nil, err
	}
	defer dispose()

	guard := newCDPPageGuard()
	docResp := newCDPDocResponse(target.targetID)
	eventCtx, cancelEvents := context.WithCancel(ctx)
	defer cancelEvents()
	startCDPEventLoop(eventCtx, client, target, guard, docResp)

	rawNav, err := client.call(ctx, target.sessionID, "Page.navigate", map[string]any{"url": targetURL})
	if err != nil {
		if blockErr := guard.documentBlockError(); blockErr != nil {
			return PageObservation{}, nil, blockErr
		}
		return PageObservation{}, nil, err
	}
	var navResp struct {
		FrameID   string `json:"frameId"`
		ErrorText string `json:"errorText"`
	}
	if json.Unmarshal(rawNav, &navResp) == nil && navResp.ErrorText != "" {
		if blockErr := guard.documentBlockError(); blockErr != nil {
			return PageObservation{}, nil, blockErr
		}
		return PageObservation{}, nil, fmt.Errorf("navigation failed: %s", navResp.ErrorText)
	}
	if err := p.waitForLoadAndSettle(ctx, guard, docResp); err != nil {
		return PageObservation{}, nil, err
	}

	status, wwwAuth, cfChallenge, proxyBlocked, respURL := docResp.snapshot()
	if proxyBlocked {
		return PageObservation{}, nil, fmt.Errorf("%w: blocked by public proxy", ErrIntranetAddress)
	}

	extracted, err := evaluateDOMExtraction(ctx, client, target.sessionID, extractScript)
	if err != nil {
		return PageObservation{}, nil, err
	}
	finalURL := strings.TrimSpace(extracted.URL)
	if finalURL == "" || finalURL == "about:blank" {
		finalURL = respURL
	}
	obs := PageObservation{
		URL:                  finalURL,
		Title:                extracted.Title,
		Text:                 extracted.Text,
		HTTPStatus:           status,
		WWWAuthenticate:      wwwAuth,
		CFMitigatedChallenge: cfChallenge,
		HasPasswordInput:     extracted.HasPasswordInput,
		IframeURLs:           extracted.IframeURLs,
	}
	return obs, extracted.Links, nil
}
