package webaccess

import (
	"context"
	"crypto/rand"
	"crypto/subtle"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/clicredential"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/platform/privatefs"
)

const (
	bridgeVersion      = 1
	maxBridgeBodyBytes = 256 * 1024
)

// BridgeConfig is persisted to <StateDirectory>/runtime/web-access.json (mode
// 0600) and passed to Agent Runtime environments via LINGER_WEB_ACCESS_CONFIG.
type BridgeConfig struct {
	Version           int      `json:"version"`
	URL               string   `json:"url"`
	Token             string   `json:"token"`
	Capabilities      []string `json:"capabilities"`
	SearchEngines     []string `json:"search_engines,omitempty"`
	FreeSearchSources []string `json:"free_search_sources,omitempty"`
}

// CapabilitiesResponse is returned by GET /v1/web/capabilities.
type CapabilitiesResponse struct {
	Version           int      `json:"version"`
	Capabilities      []string `json:"capabilities"`
	SearchEngines     []string `json:"search_engines,omitempty"`
	FreeSearchSources []string `json:"free_search_sources,omitempty"`
	BrowserInstalled  bool     `json:"browser_installed"`
	DesktopAvailable  bool     `json:"desktop_available"`
}

// AnonymousWindowRunner is the optional zero-CDP real desktop browser window
// fallback (CH3) plugged into Bridge when available.
type AnonymousWindowRunner interface {
	DesktopAvailable() bool
	Open(ctx context.Context, rawURL string) (OpenResponse, error)
	Search(ctx context.Context, req SearchRequest) (SearchResponse, error)
	Close() error
}

// BridgeOptions configures StartBridge.
type BridgeOptions struct {
	StateDirectory string
	Environment    map[string]string
	Headless       *HeadlessPool
	Window         AnonymousWindowRunner
	LoginWindow    *LoginWindowRunner
	FreeSearch     *FreeSearchRunner
	CLICredentials *clicredential.Store
	SiteBudgets    SiteBudgetConfig
}

// Bridge serves authenticated loopback HTTP endpoints for local anonymous
// web search/page rendering (CH2/CH3) and authorized signed-in local browser
// reads (CH4) so the TeamHub CLI can invoke them without accessing the
// Daemon's privileged control socket.
type Bridge struct {
	url         string
	token       string
	configPath  string
	server      *http.Server
	baseCancel  context.CancelFunc
	proxy       *publicProxy
	headless    *HeadlessPool
	window      AnonymousWindowRunner
	loginWindow *LoginWindowRunner
	freeSearch  *FreeSearchRunner
	funnel      *searchFunnel
	closeOnce   sync.Once
}

// StartBridge binds 127.0.0.1:0, writes the private 0600 runtime/web-access.json
// file when StateDirectory is non-empty, and starts serving requests.
func StartBridge(opts BridgeOptions) (*Bridge, error) {
	tokenBytes := make([]byte, 32)
	if _, err := rand.Read(tokenBytes); err != nil {
		return nil, fmt.Errorf("generate web-access bridge token: %w", err)
	}
	token := hex.EncodeToString(tokenBytes)

	proxy, err := startPublicProxy()
	if err != nil {
		return nil, fmt.Errorf("start web-access public proxy: %w", err)
	}

	envSlice := filteredBrowserEnv(opts.Environment)
	headless := opts.Headless
	if headless == nil {
		headless = NewHeadlessPool(HeadlessOptions{Environment: envSlice, Proxy: proxy})
	}
	window := opts.Window
	if window == nil {
		window = NewWindowRunner(WindowOptions{Environment: envSlice, Proxy: proxy})
	}
	loginWindow := opts.LoginWindow
	if loginWindow == nil && opts.CLICredentials != nil {
		authorizer := NewTeamHubSiteAuthorizer(opts.CLICredentials, nil)
		loginWindow = NewLoginWindowRunner(LoginWindowOptions{
			StateDirectory: opts.StateDirectory,
			Environment:    envSlice,
			Authorizer:     authorizer,
			Receipts:       authorizer,
			Budgets:        NewSiteBudgetTracker(opts.StateDirectory, opts.SiteBudgets, nil),
		})
	}

	freeSearch := opts.FreeSearch
	if freeSearch == nil {
		freeSearch = NewFreeSearchRunner(FreeSearchOptions{})
	}

	cleanupResources := func() {
		_ = headless.Close()
		if window != nil {
			_ = window.Close()
		}
		if loginWindow != nil {
			_ = loginWindow.Close()
		}
		_ = proxy.Close()
	}

	listener, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		cleanupResources()
		return nil, fmt.Errorf("listen web-access bridge: %w", err)
	}

	baseCtx, baseCancel := context.WithCancel(context.Background())
	b := &Bridge{
		url:         "http://" + listener.Addr().String(),
		token:       token,
		baseCancel:  baseCancel,
		proxy:       proxy,
		headless:    headless,
		window:      window,
		loginWindow: loginWindow,
		freeSearch:  freeSearch,
		funnel:      newSearchFunnel(baseCtx),
	}

	mux := http.NewServeMux()
	mux.HandleFunc("GET /v1/web/capabilities", b.handleCapabilities)
	mux.HandleFunc("POST /v1/web/search", b.handleSearch)
	mux.HandleFunc("POST /v1/web/open", b.handleOpen)
	mux.HandleFunc("POST /v1/web/login-open", b.handleLoginOpen)

	b.server = &http.Server{
		Handler:           b.authenticate(mux),
		ReadHeaderTimeout: 5 * time.Second,
		IdleTimeout:       60 * time.Second,
		BaseContext:       func(net.Listener) context.Context { return baseCtx },
	}

	if strings.TrimSpace(opts.StateDirectory) != "" {
		runtimeDir := filepath.Join(opts.StateDirectory, "runtime")
		if err := privatefs.EnsureDir(runtimeDir); err != nil {
			baseCancel()
			_ = listener.Close()
			cleanupResources()
			return nil, fmt.Errorf("create web-access runtime dir: %w", err)
		}
		configPath := filepath.Join(runtimeDir, "web-access.json")
		encoded, err := json.Marshal(BridgeConfig{
			Version:           bridgeVersion,
			URL:               b.url,
			Token:             b.token,
			Capabilities:      b.capabilities(),
			SearchEngines:     SupportedSearchEngines,
			FreeSearchSources: SupportedFreeSearchSources,
		})
		if err != nil {
			baseCancel()
			_ = listener.Close()
			cleanupResources()
			return nil, err
		}
		if err := privatefs.WriteFile(configPath, encoded, false); err != nil {
			baseCancel()
			_ = listener.Close()
			cleanupResources()
			return nil, fmt.Errorf("write web-access config: %w", err)
		}
		b.configPath = configPath
	}

	go func() { _ = b.server.Serve(listener) }()
	return b, nil
}

// ConfigPath returns the path to runtime/web-access.json, or "" if none was written.
func (b *Bridge) ConfigPath() string {
	if b == nil {
		return ""
	}
	return b.configPath
}

// URL returns the loopback base URL of the bridge.
func (b *Bridge) URL() string {
	if b == nil {
		return ""
	}
	return b.url
}

// Close stops the loopback server, removes runtime/web-access.json, and closes
// the headless browser pool and window runner.
func (b *Bridge) Close() error {
	if b == nil {
		return nil
	}
	var closeErr error
	b.closeOnce.Do(func() {
		if b.configPath != "" {
			if err := os.Remove(b.configPath); err != nil && !errors.Is(err, os.ErrNotExist) {
				closeErr = errors.Join(closeErr, err)
			}
		}
		if b.baseCancel != nil {
			b.baseCancel()
		}
		ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
		defer cancel()
		if b.server != nil {
			if err := b.server.Shutdown(ctx); err != nil {
				_ = b.server.Close()
				closeErr = errors.Join(closeErr, err)
			}
		}
		if b.window != nil {
			closeErr = errors.Join(closeErr, b.window.Close())
		}
		if b.loginWindow != nil {
			closeErr = errors.Join(closeErr, b.loginWindow.Close())
		}
		if b.headless != nil {
			closeErr = errors.Join(closeErr, b.headless.Close())
		}
		if b.proxy != nil {
			closeErr = errors.Join(closeErr, b.proxy.Close())
		}
	})
	return closeErr
}

func (b *Bridge) authenticate(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		// Reject any browser cross-origin request or non-loopback Host header
		// (defense-in-depth against DNS rebinding).
		if r.Header.Get("Origin") != "" {
			writeBridgeError(w, http.StatusForbidden, "origin_not_allowed", "cross-origin requests are not allowed")
			return
		}
		if host, _, err := net.SplitHostPort(r.Host); err == nil {
			if host != "127.0.0.1" && !strings.EqualFold(host, "localhost") {
				writeBridgeError(w, http.StatusForbidden, "host_not_allowed", "non-loopback host is not allowed")
				return
			}
		} else if r.Host != "" && r.Host != "127.0.0.1" && !strings.EqualFold(r.Host, "localhost") {
			writeBridgeError(w, http.StatusForbidden, "host_not_allowed", "non-loopback host is not allowed")
			return
		}
		authHeader := strings.TrimSpace(r.Header.Get("Authorization"))
		const prefix = "Bearer "
		if !strings.HasPrefix(authHeader, prefix) {
			writeBridgeError(w, http.StatusUnauthorized, "unauthorized", "missing bearer token")
			return
		}
		provided := strings.TrimSpace(strings.TrimPrefix(authHeader, prefix))
		if subtle.ConstantTimeCompare([]byte(provided), []byte(b.token)) != 1 {
			writeBridgeError(w, http.StatusUnauthorized, "unauthorized", "invalid bearer token")
			return
		}
		next.ServeHTTP(w, r)
	})
}

func (b *Bridge) desktopAvailable() bool {
	return b.window != nil && b.window.DesktopAvailable()
}

func (b *Bridge) capabilities() []string {
	caps := []string{ChannelAnonymousHeadless, CapabilityMultiEngineSearch}
	if b.window != nil {
		caps = append(caps, ChannelAnonymousWindow)
	}
	if b.loginWindow != nil {
		caps = append(caps, ChannelLoggedInWindow)
	}
	return caps
}

func (b *Bridge) handleCapabilities(w http.ResponseWriter, _ *http.Request) {
	writeBridgeJSON(w, http.StatusOK, CapabilitiesResponse{
		Version:           bridgeVersion,
		Capabilities:      b.capabilities(),
		SearchEngines:     SupportedSearchEngines,
		FreeSearchSources: SupportedFreeSearchSources,
		BrowserInstalled:  b.headless.BrowserAvailable(),
		DesktopAvailable:  b.desktopAvailable(),
	})
}

func (b *Bridge) handleSearch(w http.ResponseWriter, r *http.Request) {
	r.Body = http.MaxBytesReader(w, r.Body, maxBridgeBodyBytes)
	var req SearchRequest
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		writeBridgeError(w, http.StatusBadRequest, "invalid_input", "invalid JSON request body")
		return
	}
	req = normalizeSearchRequest(req)
	if req.Query == "" {
		writeBridgeError(w, http.StatusBadRequest, "invalid_input", "query is required")
		return
	}
	channel := strings.ToLower(strings.TrimSpace(req.Channel))
	if channel == "" {
		channel = "auto"
	}

	multi := len(req.Sources) > 0 || len(req.FreeSources) > 0
	var (
		resp SearchResponse
		err  error
	)
	switch channel {
	case ChannelAnonymousHeadless:
		if multi {
			resp, err = b.funnel.Search(r.Context(), b.headless, b.freeSearch, req)
		} else {
			resp, err = b.headless.Search(r.Context(), req)
		}
	case ChannelAnonymousWindow:
		if b.window == nil {
			err = ErrDesktopUnavailable
		} else {
			resp, err = b.window.Search(r.Context(), req)
		}
	case "auto":
		if multi {
			resp, err = b.funnel.Search(r.Context(), b.headless, b.freeSearch, req)
		} else {
			resp, err = b.headless.Search(r.Context(), req)
		}
		if err == nil && resp.Signal == SignalCaptcha && b.desktopAvailable() {
			if winResp, winErr := b.window.Search(r.Context(), req); winErr == nil {
				resp = winResp
			}
		}
	default:
		writeBridgeError(w, http.StatusBadRequest, "invalid_input", fmt.Sprintf("unsupported channel %q", req.Channel))
		return
	}
	if err != nil {
		writeClassifiedBridgeError(w, err, "search_failed")
		return
	}
	writeBridgeJSON(w, http.StatusOK, resp)
}

func (b *Bridge) handleOpen(w http.ResponseWriter, r *http.Request) {
	r.Body = http.MaxBytesReader(w, r.Body, maxBridgeBodyBytes)
	var req OpenRequest
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		writeBridgeError(w, http.StatusBadRequest, "invalid_input", "invalid JSON request body")
		return
	}
	req.URL = strings.TrimSpace(req.URL)
	if req.URL == "" {
		writeBridgeError(w, http.StatusBadRequest, "invalid_input", "url is required")
		return
	}
	channel := strings.ToLower(strings.TrimSpace(req.Channel))
	if channel == "" {
		channel = ChannelAnonymousHeadless
	}

	var (
		resp OpenResponse
		err  error
	)
	switch channel {
	case ChannelAnonymousHeadless:
		resp, err = b.headless.Open(r.Context(), req.URL)
	case ChannelAnonymousWindow:
		if b.window == nil {
			err = ErrDesktopUnavailable
		} else {
			resp, err = b.window.Open(r.Context(), req.URL)
		}
	default:
		writeBridgeError(w, http.StatusBadRequest, "invalid_input", fmt.Sprintf("unsupported channel %q", req.Channel))
		return
	}
	if err != nil {
		writeClassifiedBridgeError(w, err, "open_failed")
		return
	}
	writeBridgeJSON(w, http.StatusOK, resp)
}

func (b *Bridge) handleLoginOpen(w http.ResponseWriter, r *http.Request) {
	if b.loginWindow == nil {
		writeBridgeError(w, http.StatusNotImplemented, "capability_unavailable", "logged-in local browser reading is not enabled")
		return
	}
	r.Body = http.MaxBytesReader(w, r.Body, maxBridgeBodyBytes)
	var req LoginOpenRequest
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		writeBridgeError(w, http.StatusBadRequest, "invalid_input", "invalid JSON request body")
		return
	}
	req.URL = strings.TrimSpace(req.URL)
	if req.URL == "" {
		writeBridgeError(w, http.StatusBadRequest, "invalid_input", "url is required")
		return
	}
	resp, err := b.loginWindow.Open(r.Context(), req)
	if err != nil {
		writeClassifiedBridgeError(w, err, "login_open_failed")
		return
	}
	writeBridgeJSON(w, http.StatusOK, resp)
}

func writeClassifiedBridgeError(w http.ResponseWriter, err error, fallbackCode string) {
	switch {
	case errors.Is(err, ErrInvalidURL), errors.Is(err, ErrTooManyRedirects):
		writeBridgeError(w, http.StatusBadRequest, "invalid_input", err.Error())
	case errors.Is(err, ErrIntranetAddress):
		writeBridgeError(w, http.StatusForbidden, "intranet_not_allowed", err.Error())
	case errors.Is(err, ErrSiteNotAuthorized):
		writeBridgeError(w, http.StatusForbidden, "site_not_authorized", err.Error())
	case errors.Is(err, ErrSiteBudgetExceeded):
		writeBridgeError(w, http.StatusTooManyRequests, "site_budget_exceeded", err.Error())
	case errors.Is(err, ErrBrowserUnavailable):
		writeBridgeError(w, http.StatusServiceUnavailable, "browser_unavailable", err.Error())
	case errors.Is(err, ErrDesktopUnavailable):
		writeBridgeError(w, http.StatusServiceUnavailable, "desktop_unavailable", err.Error())
	case errors.Is(err, context.DeadlineExceeded):
		writeBridgeError(w, http.StatusGatewayTimeout, "timeout", err.Error())
	default:
		writeBridgeError(w, http.StatusBadGateway, fallbackCode, err.Error())
	}
}

func writeBridgeError(w http.ResponseWriter, status int, code, message string) {
	writeBridgeJSON(w, status, map[string]any{
		"error": map[string]any{
			"code":    code,
			"message": message,
		},
	})
}

func writeBridgeJSON(w http.ResponseWriter, status int, body any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(body)
}
