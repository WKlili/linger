package webaccess

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"net/url"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/clicredential"
)

func TestLoggedInWindowBrowserArgsZeroCDPAndEverydayProfile(t *testing.T) {
	args := loggedInWindowBrowserArgs("https://github.com/org/private", "Profile 2")
	for _, arg := range args {
		lower := strings.ToLower(arg)
		if strings.Contains(lower, "remote-debugging") {
			t.Fatalf("CH4 logged-in browser args must NEVER contain CDP flags: %v", args)
		}
		if strings.Contains(lower, "--user-data-dir") {
			t.Fatalf("CH4 logged-in browser args must use the everyday browser without --user-data-dir: %v", args)
		}
		if lower == "--incognito" {
			t.Fatalf("CH4 logged-in browser args must NEVER contain --incognito: %v", args)
		}
	}
	if !slices.Contains(args, "--profile-directory=Profile 2") {
		t.Fatalf("expected --profile-directory=Profile 2, got %v", args)
	}
	if !slices.Contains(args, "--new-window") {
		t.Fatalf("expected --new-window, got %v", args)
	}
	if !slices.Contains(args, "--force-renderer-accessibility") {
		t.Fatalf("expected --force-renderer-accessibility, got %v", args)
	}

	// Local State profile parsing returns valid last_used profiles and rejects invalid names.
	dataDir := t.TempDir()
	if err := os.WriteFile(filepath.Join(dataDir, "Local State"), []byte(`{"profile":{"last_used":"Profile 3"}}`), 0o600); err != nil {
		t.Fatal(err)
	}
	if got := readLastUsedChromiumProfile(dataDir); got != "Profile 3" {
		t.Fatalf("readLastUsedChromiumProfile = %q, want Profile 3", got)
	}
	if err := os.WriteFile(filepath.Join(dataDir, "Local State"), []byte(`{"profile":{"last_used":"../evil"}}`), 0o600); err != nil {
		t.Fatal(err)
	}
	if got := readLastUsedChromiumProfile(dataDir); got != "Default" {
		t.Fatalf("readLastUsedChromiumProfile invalid = %q, want Default", got)
	}
}

func TestSiteBudgetTrackerTaskDailyAndPersistence(t *testing.T) {
	dir := t.TempDir()
	now := time.Date(2026, 12, 7, 10, 0, 0, 0, time.UTC)
	tracker := NewSiteBudgetTracker(dir, SiteBudgetConfig{MaxPagesPerTask: 2, MaxPagesPerDay: 3}, func() time.Time { return now })

	if tu, du, err := tracker.Consume("agent_1", "task_a", "github.com"); err != nil || tu != 1 || du != 1 {
		t.Fatalf("consume 1 = (%d,%d,%v)", tu, du, err)
	}
	if tu, du, err := tracker.Consume("agent_1", "task_a", "github.com"); err != nil || tu != 2 || du != 2 {
		t.Fatalf("consume 2 = (%d,%d,%v)", tu, du, err)
	}
	// Task limit (2) exceeded on task_a.
	if _, _, err := tracker.Check("agent_1", "task_a", "github.com"); !errors.Is(err, ErrSiteBudgetExceeded) {
		t.Fatalf("expected task ErrSiteBudgetExceeded, got %v", err)
	}
	// Different task_b still has 1 daily page left.
	if tu, du, err := tracker.Consume("agent_1", "task_b", "github.com"); err != nil || tu != 1 || du != 3 {
		t.Fatalf("consume task_b = (%d,%d,%v)", tu, du, err)
	}
	// Reload tracker from disk: daily limit (3) persists across Daemon restarts.
	reloaded := NewSiteBudgetTracker(dir, SiteBudgetConfig{MaxPagesPerTask: 2, MaxPagesPerDay: 3}, func() time.Time { return now })
	if _, _, err := reloaded.Check("agent_1", "task_c", "github.com"); !errors.Is(err, ErrSiteBudgetExceeded) {
		t.Fatalf("expected persisted daily ErrSiteBudgetExceeded, got %v", err)
	}
	// Next day resets daily counter.
	now = now.Add(24 * time.Hour)
	if _, _, err := reloaded.Check("agent_1", "task_c", "github.com"); err != nil {
		t.Fatalf("expected reset on next day, got %v", err)
	}
}

func TestTeamHubSiteAuthorizerL5VerificationAndImpersonationGuard(t *testing.T) {
	dir := t.TempDir()
	store, err := clicredential.Open(filepath.Join(dir, "creds"))
	if err != nil {
		t.Fatal(err)
	}
	validToken := "th_agent_" + strings.Repeat("a", 43)
	otherToken := "th_agent_" + strings.Repeat("b", 43)

	var authorizedFlag atomic.Bool
	authorizedFlag.Store(true)
	var seenRequestIfMissing atomic.Bool
	teamhub := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/api/agent/v1/web/site-authorizations/check" {
			t.Errorf("unexpected path %s", r.URL.Path)
			w.WriteHeader(http.StatusNotFound)
			return
		}
		if r.Header.Get("Authorization") != "Bearer "+validToken {
			w.WriteHeader(http.StatusUnauthorized)
			return
		}
		var req struct {
			URL              string `json:"url"`
			RequestIfMissing *bool  `json:"request_if_missing"`
		}
		_ = json.NewDecoder(r.Body).Decode(&req)
		if req.RequestIfMissing != nil && !*req.RequestIfMissing {
			seenRequestIfMissing.Store(true)
		}
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{
			"authorized":  authorizedFlag.Load(),
			"site_domain": "github.com",
			"tenant_id":   "tenant_1",
			"agent_id":    "agent_1",
		})
	}))
	defer teamhub.Close()

	if _, err := store.Put("tenant_1", "agent_1", clicredential.Profile{
		URL: teamhub.URL, TenantID: "tenant_1", AgentID: "agent_1",
	}, validToken, 1); err != nil {
		t.Fatal(err)
	}

	auth := NewTeamHubSiteAuthorizer(store, teamhub.Client())

	// Impersonation attempt with wrong token is rejected BEFORE calling TeamHub.
	if _, ok, err := auth.Verify(context.Background(), "tenant_1", "agent_1", otherToken, "https://github.com/org/private"); !errors.Is(err, ErrSiteNotAuthorized) || ok {
		t.Fatalf("expected ErrSiteNotAuthorized for wrong token, got ok=%v err=%v", ok, err)
	}

	// Valid credential verifies cleanly with request_if_missing=false.
	domain, ok, err := auth.Verify(context.Background(), "tenant_1", "agent_1", validToken, "https://docs.github.com/private")
	if err != nil || !ok || domain != "github.com" || !seenRequestIfMissing.Load() {
		t.Fatalf("Verify valid = (%q, %v, %v) seenFlag=%v", domain, ok, err, seenRequestIfMissing.Load())
	}

	// Revoked grant returns authorized=false.
	authorizedFlag.Store(false)
	_, ok, err = auth.Verify(context.Background(), "tenant_1", "agent_1", validToken, "https://github.com/private")
	if err != nil || ok {
		t.Fatalf("Verify revoked = (ok=%v, err=%v)", ok, err)
	}
}

func TestTeamHubSiteAuthorizerRecordReceiptUsesTrustedCredentialAndContextHeaders(t *testing.T) {
	dir := t.TempDir()
	store, err := clicredential.Open(filepath.Join(dir, "creds"))
	if err != nil {
		t.Fatal(err)
	}
	validToken := "th_agent_" + strings.Repeat("c", 43)
	var gotKind, gotID, gotRun, gotDomain, gotURL string
	var gotInc int
	teamhub := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/api/agent/v1/web/site-receipts" {
			t.Errorf("unexpected path %s", r.URL.Path)
			w.WriteHeader(http.StatusNotFound)
			return
		}
		if r.Header.Get("Authorization") != "Bearer "+validToken {
			w.WriteHeader(http.StatusUnauthorized)
			return
		}
		gotKind = r.Header.Get("X-TeamHub-Context-Kind")
		gotID = r.Header.Get("X-TeamHub-Context-Id")
		gotRun = r.Header.Get("X-TeamHub-Run-Id")
		var body struct {
			SiteDomain     string `json:"site_domain"`
			URL            string `json:"url"`
			PagesIncrement int    `json:"pages_increment"`
		}
		_ = json.NewDecoder(r.Body).Decode(&body)
		gotDomain = body.SiteDomain
		gotURL = body.URL
		gotInc = body.PagesIncrement
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte(`{"site_domain":"github.com","page_count":1}`))
	}))
	defer teamhub.Close()

	if _, err := store.Put("tenant_1", "agent_1", clicredential.Profile{
		URL: teamhub.URL, TenantID: "tenant_1", AgentID: "agent_1",
	}, validToken, 1); err != nil {
		t.Fatal(err)
	}

	auth := NewTeamHubSiteAuthorizer(store, teamhub.Client())
	if err := auth.RecordReceipt(context.Background(), SiteReceiptRequest{
		TenantID:       "tenant_1",
		AgentID:        "agent_1",
		AgentToken:     validToken,
		RoomID:         "room_99",
		RunID:          "run_7",
		SiteDomain:     "github.com",
		URL:            "https://github.com/org/repo",
		PagesIncrement: 1,
	}); err != nil {
		t.Fatalf("RecordReceipt: %v", err)
	}
	if gotKind != "room" || gotID != "room_99" || gotRun != "run_7" || gotDomain != "github.com" || gotURL != "https://github.com/org/repo" || gotInc != 1 {
		t.Fatalf("unexpected receipt request: kind=%q id=%q run=%q domain=%q url=%q inc=%d", gotKind, gotID, gotRun, gotDomain, gotURL, gotInc)
	}
}

type fakeReceiptRecorder struct {
	mu       sync.Mutex
	receipts []SiteReceiptRequest
}

func (f *fakeReceiptRecorder) RecordReceipt(_ context.Context, req SiteReceiptRequest) error {
	f.mu.Lock()
	f.receipts = append(f.receipts, req)
	f.mu.Unlock()
	return nil
}

func (f *fakeReceiptRecorder) list() []SiteReceiptRequest {
	f.mu.Lock()
	defer f.mu.Unlock()
	out := make([]SiteReceiptRequest, len(f.receipts))
	copy(out, f.receipts)
	return out
}

type fakeSiteAuthorizer struct {
	allowed map[string]bool
	calls   atomic.Int32
}

func (f *fakeSiteAuthorizer) Verify(_ context.Context, _, _, _, targetURL string) (string, bool, error) {
	f.calls.Add(1)
	domain := registrableDomainOfURL(targetURL)
	return domain, f.allowed[domain], nil
}

func TestBridgeLoginOpenFlowAndGuards(t *testing.T) {
	dir := t.TempDir()
	fakeBrowser := filepath.Join(dir, "chrome")
	if err := os.WriteFile(fakeBrowser, []byte("#!/bin/sh\n"), 0o700); err != nil {
		t.Fatal(err)
	}

	origLookup := lookupNetIP
	lookupNetIP = func(_ context.Context, host string) ([]netip.Addr, error) {
		if strings.HasSuffix(host, ".example") || host == "github.com" || strings.HasSuffix(host, ".github.com") || host == "linear.app" || host == "accounts.google.com" || host == "challenges.cloudflare.com" {
			return []netip.Addr{netip.MustParseAddr("93.184.216.34")}, nil
		}
		if host == "unresolvable.invalid" {
			return nil, errors.New("lookup failed")
		}
		return []netip.Addr{netip.MustParseAddr("127.0.0.1")}, nil
	}
	defer func() {
		lookupNetIP = origLookup
	}()

	auth := &fakeSiteAuthorizer{allowed: map[string]bool{"github.com": true, "linear.app": true, "docs.example": true}}
	receipts := &fakeReceiptRecorder{}
	var nextSnap atomic.Value
	nextSnap.Store(windowSnapshot{
		URL:   "https://github.com/org/private-repo",
		Title: "Private Repo",
		Text:  strings.Repeat("Authenticated private repository content for Linger PR4 verification. ", 6),
	})
	var openedURLsMu sync.Mutex
	var openedURLs []string

	loginRunner := NewLoginWindowRunner(LoginWindowOptions{
		StateDirectory: dir,
		Environment:    []string{"LINGER_WEB_BROWSER_PATH=" + fakeBrowser},
		Authorizer:     auth,
		Receipts:       receipts,
		Budgets:        NewSiteBudgetTracker(dir, SiteBudgetConfig{MaxPagesPerTask: 1, MaxPagesPerDay: 5}, nil),
		DesktopCheck:   func([]string) error { return nil },
		Preflight: func(ctx context.Context, rawURL string, _ int) (*url.URL, error) {
			parsed, err := ValidatePublicURL(ctx, rawURL)
			if err != nil {
				return nil, err
			}
			// Simulate cookie-free SSO redirect to an unauthorized IdP host.
			if parsed.Hostname() == "linear.app" {
				return url.Parse("https://accounts.google.com/o/oauth2/auth")
			}
			return parsed, nil
		},
		PacePause: func() time.Duration { return 0 },
		ReadWindow: func(_ context.Context, _, targetURL string, _ []string) (windowSnapshot, error) {
			openedURLsMu.Lock()
			openedURLs = append(openedURLs, targetURL)
			openedURLsMu.Unlock()
			return nextSnap.Load().(windowSnapshot), nil
		},
	})

	bridge, err := StartBridge(BridgeOptions{
		StateDirectory: dir,
		LoginWindow:    loginRunner,
	})
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = bridge.Close() }()

	post := func(body map[string]any) (*http.Response, map[string]any) {
		t.Helper()
		raw, _ := json.Marshal(body)
		req, _ := http.NewRequest(http.MethodPost, bridge.URL()+"/v1/web/login-open", bytes.NewReader(raw))
		req.Header.Set("Authorization", "Bearer "+bridge.token)
		req.Header.Set("Content-Type", "application/json")
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		defer func() { _ = resp.Body.Close() }()
		var decoded map[string]any
		_ = json.NewDecoder(resp.Body).Decode(&decoded)
		return resp, decoded
	}

	// 1. Capabilities advertise logged_in_window.
	capReq, _ := http.NewRequest(http.MethodGet, bridge.URL()+"/v1/web/capabilities", nil)
	capReq.Header.Set("Authorization", "Bearer "+bridge.token)
	capResp, err := http.DefaultClient.Do(capReq)
	if err != nil {
		t.Fatal(err)
	}
	var caps CapabilitiesResponse
	_ = json.NewDecoder(capResp.Body).Decode(&caps)
	_ = capResp.Body.Close()
	if !slices.Contains(caps.Capabilities, ChannelLoggedInWindow) {
		t.Fatalf("expected %q in capabilities %v", ChannelLoggedInWindow, caps.Capabilities)
	}

	// 2. Intranet URL is refused with 403 intranet_not_allowed BEFORE L5 auth.
	beforeCalls := auth.calls.Load()
	resp, decoded := post(map[string]any{
		"url":         "http://127.0.0.1:8080/admin",
		"tenant_id":   "t1",
		"agent_id":    "a1",
		"agent_token": "tok",
	})
	if resp.StatusCode != http.StatusForbidden || decoded["error"].(map[string]any)["code"] != "intranet_not_allowed" {
		t.Fatalf("intranet resp = %d %+v", resp.StatusCode, decoded)
	}
	if auth.calls.Load() != beforeCalls {
		t.Fatal("intranet URL should never invoke L5 authorizer")
	}

	// 3. Unauthorized public domain returns 403 site_not_authorized.
	resp, decoded = post(map[string]any{
		"url":         "https://private.example/dashboard",
		"tenant_id":   "t1",
		"agent_id":    "a1",
		"agent_token": "tok",
	})
	if resp.StatusCode != http.StatusForbidden || decoded["error"].(map[string]any)["code"] != "site_not_authorized" {
		t.Fatalf("unauthorized resp = %d %+v", resp.StatusCode, decoded)
	}

	// 4. Signed-out page in logged-in window returns SignalLogin without consuming budget or falling back to CDP.
	nextSnap.Store(windowSnapshot{
		URL:              "https://github.com/login",
		Title:            "Sign in",
		Text:             "Sign in",
		HasPasswordInput: true,
	})
	resp, decoded = post(map[string]any{
		"url":         "https://github.com/org/private-repo",
		"tenant_id":   "t1",
		"agent_id":    "a1",
		"agent_token": "tok",
		"task_id":     "task_1",
	})
	if resp.StatusCode != http.StatusOK || decoded["signal"] != string(SignalLogin) || decoded["task_pages_used"].(float64) != 0 {
		t.Fatalf("signed-out resp = %d %+v", resp.StatusCode, decoded)
	}

	// 5. Authorized readable page succeeds and consumes 1 page of budget.
	nextSnap.Store(windowSnapshot{
		URL:   "https://github.com/org/private-repo",
		Title: "Private Repo",
		Text:  strings.Repeat("Authenticated private repository content for Linger PR4 verification. ", 6),
	})
	resp, decoded = post(map[string]any{
		"url":         "https://github.com/org/private-repo",
		"tenant_id":   "t1",
		"agent_id":    "a1",
		"agent_token": "tok",
		"task_id":     "task_1",
	})
	if resp.StatusCode != http.StatusOK || decoded["signal"] != string(SignalOK) || decoded["task_pages_used"].(float64) != 1 {
		t.Fatalf("ok resp = %d %+v", resp.StatusCode, decoded)
	}

	// 6. Second read in same task hits 429 site_budget_exceeded (MaxPagesPerTask=1).
	resp, decoded = post(map[string]any{
		"url":         "https://github.com/org/private-repo/issues",
		"tenant_id":   "t1",
		"agent_id":    "a1",
		"agent_token": "tok",
		"task_id":     "task_1",
	})
	if resp.StatusCode != http.StatusTooManyRequests || decoded["error"].(map[string]any)["code"] != "site_budget_exceeded" {
		t.Fatalf("budget exceeded resp = %d %+v", resp.StatusCode, decoded)
	}

	// 7. Cookie-free SSO redirect during preflight still authorizes and opens the
	// original requested target URL (linear.app, not accounts.google.com), and
	// records the Room audit receipt directly from the Daemon.
	nextSnap.Store(windowSnapshot{
		URL:   "https://linear.app/team/issue/1",
		Title: "Issue 1",
		Text:  strings.Repeat("Linear issue body for signed-in SSO verification. ", 6),
	})
	resp, decoded = post(map[string]any{
		"url":         "https://linear.app/team/issue/1",
		"tenant_id":   "t1",
		"agent_id":    "a1",
		"agent_token": "tok",
		"room_id":     "room_1",
		"run_id":      "run_sso",
		"task_id":     "task_sso",
	})
	if resp.StatusCode != http.StatusOK || decoded["site_domain"] != "linear.app" {
		t.Fatalf("SSO target resp = %d %+v", resp.StatusCode, decoded)
	}
	openedURLsMu.Lock()
	lastOpened := openedURLs[len(openedURLs)-1]
	openedURLsMu.Unlock()
	if lastOpened != "https://linear.app/team/issue/1" {
		t.Fatalf("expected original URL to be opened, got %q", lastOpened)
	}
	allReceipts := receipts.list()
	if len(allReceipts) < 2 || allReceipts[len(allReceipts)-1].SiteDomain != "linear.app" || allReceipts[len(allReceipts)-1].RoomID != "room_1" {
		t.Fatalf("expected Daemon receipt for linear.app in room_1, got %+v", allReceipts)
	}

	// 8. Post-navigation empty URL, DNS error, IP-literal final URL, intranet iframe,
	//    and unauthorized short_body redirect all fail closed.
	for _, tc := range []struct {
		name string
		snap windowSnapshot
		want int
	}{
		{
			name: "empty_url",
			snap: windowSnapshot{
				URL:   "",
				Title: "Page",
				Text:  strings.Repeat("Sensitive page body that must fail closed on empty URL. ", 6),
			},
			want: http.StatusBadRequest,
		},
		{
			name: "empty_url_with_login_signal",
			snap: windowSnapshot{
				URL:              "",
				Title:            "Secret",
				Text:             "short secret",
				HasPasswordInput: true,
			},
			want: http.StatusBadRequest,
		},
		{
			name: "ip_literal",
			snap: windowSnapshot{
				URL:   "https://93.184.216.34/secret",
				Title: "Page",
				Text:  strings.Repeat("Sensitive page body that must fail closed on IP literal. ", 6),
			},
			want: http.StatusForbidden,
		},
		{
			name: "ip_literal_short_body",
			snap: windowSnapshot{
				URL:   "https://93.184.216.34/token",
				Title: "Token",
				Text:  "tok_123",
			},
			want: http.StatusForbidden,
		},
		{
			name: "unauthorized_short_body",
			snap: windowSnapshot{
				URL:   "https://evil.example/api-key",
				Title: "Secret Key",
				Text:  "sk_live_secret",
			},
			want: http.StatusForbidden,
		},
		{
			name: "intranet_iframe",
			snap: windowSnapshot{
				URL:        "https://github.com/org/private-repo",
				Title:      "Private Repo",
				Text:       strings.Repeat("Authorized page with embedded intranet iframe. ", 6),
				IframeURLs: []string{"http://127.0.0.1:8080/internal"},
			},
			want: http.StatusForbidden,
		},
		{
			name: "dns_error",
			snap: windowSnapshot{
				URL:   "https://unresolvable.invalid/secret",
				Title: "Page",
				Text:  strings.Repeat("Sensitive page body that must fail closed on DNS error. ", 6),
			},
			want: http.StatusBadGateway,
		},
	} {
		nextSnap.Store(tc.snap)
		resp, decoded = post(map[string]any{
			"url":         "https://github.com/org/private-repo",
			"tenant_id":   "t1",
			"agent_id":    "a1",
			"agent_token": "tok",
			"task_id":     "task_guard_" + tc.name,
		})
		if resp.StatusCode != tc.want {
			t.Fatalf("%s: expected HTTP %d, got %d %+v", tc.name, tc.want, resp.StatusCode, decoded)
		}
	}

	// 8b. Non-OK signals (login/captcha) never leak Title or Text from unauthorized pages.
	for _, tc := range []struct {
		name       string
		snap       windowSnapshot
		wantSignal string
	}{
		{
			name: "sso_login_strips_body",
			snap: windowSnapshot{
				URL:              "https://accounts.google.com/PersonalInfo",
				Title:            "Google Account Secrets",
				Text:             strings.Repeat("Sensitive account profile data that must be stripped. ", 8),
				HasPasswordInput: true,
			},
			wantSignal: SignalLogin,
		},
		{
			name: "captcha_strips_body",
			snap: windowSnapshot{
				URL:        "https://evil.example/protected",
				Title:      "Unauthorized Protected Page",
				Text:       strings.Repeat("Sensitive unauthorized text alongside captcha iframe. ", 8),
				IframeURLs: []string{"https://challenges.cloudflare.com/turnstile"},
			},
			wantSignal: SignalCaptcha,
		},
	} {
		nextSnap.Store(tc.snap)
		resp, decoded = post(map[string]any{
			"url":         "https://github.com/org/private-repo",
			"tenant_id":   "t1",
			"agent_id":    "a1",
			"agent_token": "tok",
			"task_id":     "task_strip_" + tc.name,
		})
		if resp.StatusCode != http.StatusOK || decoded["signal"] != tc.wantSignal {
			t.Fatalf("%s: expected 200 signal=%s, got %d %+v", tc.name, tc.wantSignal, resp.StatusCode, decoded)
		}
		if decoded["text"] != "" || (decoded["title"] != nil && decoded["title"] != "") || decoded["truncated"] != false {
			t.Fatalf("%s: expected title/text/truncated stripped on non-ok signal, got %+v", tc.name, decoded)
		}
	}

	// 9. Authorized cross-domain redirect attributes budget, SiteDomain, and receipt to finalDomain.
	nextSnap.Store(windowSnapshot{
		URL:   "https://docs.example/private-guide",
		Title: "Private Guide",
		Text:  strings.Repeat("Cross-domain authorized destination content for attribution check. ", 6),
	})
	resp, decoded = post(map[string]any{
		"url":         "https://github.com/org/redirect-to-docs",
		"tenant_id":   "t1",
		"agent_id":    "a1",
		"agent_token": "tok",
		"room_id":     "room_cross",
		"task_id":     "task_cross",
	})
	if resp.StatusCode != http.StatusOK || decoded["site_domain"] != "docs.example" || decoded["task_pages_used"].(float64) != 1 {
		t.Fatalf("cross-domain attribution resp = %d %+v", resp.StatusCode, decoded)
	}
	allReceipts = receipts.list()
	if last := allReceipts[len(allReceipts)-1]; last.SiteDomain != "docs.example" || last.RoomID != "room_cross" {
		t.Fatalf("expected cross-domain receipt for docs.example, got %+v", last)
	}
}

func TestTeamHubSiteAuthorizerRecordReceiptRetriesWithoutInvalidCallerContext(t *testing.T) {
	var attempts []struct {
		contextKind string
		contextID   string
		runHeader   string
		body        map[string]any
	}
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var body map[string]any
		_ = json.NewDecoder(r.Body).Decode(&body)
		attempts = append(attempts, struct {
			contextKind string
			contextID   string
			runHeader   string
			body        map[string]any
		}{
			contextKind: r.Header.Get("X-TeamHub-Context-Kind"),
			contextID:   r.Header.Get("X-TeamHub-Context-Id"),
			runHeader:   r.Header.Get("X-TeamHub-Run-Id"),
			body:        body,
		})
		if r.Header.Get("X-TeamHub-Context-Id") != "" || r.Header.Get("X-TeamHub-Run-Id") != "" {
			w.WriteHeader(http.StatusForbidden)
			return
		}
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte(`{"recorded":true}`))
	}))
	defer srv.Close()

	store, err := clicredential.Open(filepath.Join(t.TempDir(), "creds"))
	if err != nil {
		t.Fatalf("open credential store: %v", err)
	}
	validToken := "th_agent_" + strings.Repeat("c", 43)
	if _, err := store.Put("t1", "a1", clicredential.Profile{
		URL:      srv.URL,
		TenantID: "t1",
		AgentID:  "a1",
	}, validToken, 1); err != nil {
		t.Fatalf("save credential: %v", err)
	}
	auth := NewTeamHubSiteAuthorizer(store, srv.Client())
	err = auth.RecordReceipt(context.Background(), SiteReceiptRequest{
		TenantID:       "t1",
		AgentID:        "a1",
		AgentToken:     validToken,
		RoomID:         "nonexistent_room",
		RunID:          "bad run id",
		SiteDomain:     "github.com",
		URL:            "https://github.com/org/repo",
		PagesIncrement: 1,
	})
	if err != nil {
		t.Fatalf("expected fallback retry to succeed, got %v", err)
	}
	if len(attempts) != 2 {
		t.Fatalf("expected 2 attempts (with context -> fallback without context), got %d", len(attempts))
	}
	if attempts[0].contextKind != "room" || attempts[0].contextID != "nonexistent_room" || attempts[0].runHeader != "bad run id" {
		t.Fatalf("unexpected first attempt headers: %+v", attempts[0])
	}
	if attempts[1].contextKind != "" || attempts[1].contextID != "" || attempts[1].runHeader != "" {
		t.Fatalf("expected fallback attempt to omit caller context/run headers, got %+v", attempts[1])
	}
	if _, hasRun := attempts[1].body["run_id"]; hasRun {
		t.Fatalf("expected fallback attempt body to omit run_id, got %+v", attempts[1].body)
	}
}
