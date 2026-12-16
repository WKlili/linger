package webaccess

import (
	"bytes"
	"context"
	"crypto/subtle"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math/rand/v2"
	"net"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"runtime"
	"strings"
	"sync"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/clicredential"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/platform/privatefs"
	"golang.org/x/net/publicsuffix"
)

const (
	// ChannelLoggedInWindow is CH4: zero-CDP window in the user's everyday
	// local browser carrying their existing sign-ins. It NEVER uses CDP flags
	// or an isolated --user-data-dir profile.
	ChannelLoggedInWindow = "logged_in_window"

	defaultLoginWindowTimeout    = 35 * time.Second
	defaultAuthVerifyTimeout     = 10 * time.Second
	everydayBrowserSettle        = 1200 * time.Millisecond
	everydayBrowserEmptySettle   = 3 * time.Second
	everydayBrowserColdStartWait = 15 * time.Second
)

var chromiumProfileDirPattern = regexp.MustCompile(`^(Default|Profile [0-9]+)$`)

// ErrSiteNotAuthorized indicates TeamHub reported no active signed-in browsing
// grant for this (Human, Agent, site_domain), or the caller's Agent credential
// did not match the Daemon's trusted credential store.
var ErrSiteNotAuthorized = errors.New("site is not authorized for signed-in local browsing")

// LoginOpenRequest is the payload for POST /v1/web/login-open.
type LoginOpenRequest struct {
	URL        string `json:"url"`
	TenantID   string `json:"tenant_id"`
	AgentID    string `json:"agent_id"`
	AgentToken string `json:"agent_token"`
	RunID      string `json:"run_id,omitempty"`
	TaskID     string `json:"task_id,omitempty"`
	RoomID     string `json:"room_id,omitempty"`
}

// SiteReceiptRequest carries the Room audit receipt recorded by the Daemon
// after a successful CH4 logged-in local browser read.
type SiteReceiptRequest struct {
	TenantID       string
	AgentID        string
	AgentToken     string
	RoomID         string
	TaskID         string
	RunID          string
	SiteDomain     string
	URL            string
	PagesIncrement int
}

// SiteReceiptRecorder persists Room audit receipts directly from the Daemon
// CH4 enforcement boundary.
type SiteReceiptRecorder interface {
	RecordReceipt(ctx context.Context, req SiteReceiptRequest) error
}

// LoginOpenResponse is returned by POST /v1/web/login-open.
type LoginOpenResponse struct {
	Channel        string `json:"channel"`
	SiteDomain     string `json:"site_domain"`
	URL            string `json:"url"`
	FinalURL       string `json:"final_url"`
	Title          string `json:"title,omitempty"`
	Text           string `json:"text"`
	Truncated      bool   `json:"truncated"`
	Signal         string `json:"signal"`
	TaskPagesUsed  int    `json:"task_pages_used"`
	DailyPagesUsed int    `json:"daily_pages_used"`
	MaxPagesTask   int    `json:"max_pages_per_task"`
	MaxPagesDay    int    `json:"max_pages_per_day"`
}

// SiteAuthorizer verifies at L5 directly against TeamHub that (tenantID,
// agentID) holds an active signed-in browsing grant for targetURL.
type SiteAuthorizer interface {
	Verify(ctx context.Context, tenantID, agentID, agentToken, targetURL string) (siteDomain string, authorized bool, err error)
}

// TeamHubSiteAuthorizer verifies CH4 site grants directly with TeamHub using
// ONLY the trusted TeamHub URL and Agent credential stored by the Daemon in
// clicredential.Store. Caller-supplied TeamHub URLs are never accepted.
type TeamHubSiteAuthorizer struct {
	store  *clicredential.Store
	client *http.Client
}

// NewTeamHubSiteAuthorizer constructs an L5 authorizer backed by the Daemon's
// private Agent CLI credential store.
func NewTeamHubSiteAuthorizer(store *clicredential.Store, client *http.Client) *TeamHubSiteAuthorizer {
	if client == nil {
		client = &http.Client{Timeout: defaultAuthVerifyTimeout}
	}
	return &TeamHubSiteAuthorizer{store: store, client: client}
}

func (a *TeamHubSiteAuthorizer) lookupVerifiedCredential(tenantID, agentID, agentToken string) (string, string, error) {
	if a == nil || a.store == nil {
		return "", "", fmt.Errorf("%w: credential store unavailable", ErrSiteNotAuthorized)
	}
	tenantID = strings.TrimSpace(tenantID)
	agentID = strings.TrimSpace(agentID)
	agentToken = strings.TrimSpace(agentToken)
	if tenantID == "" || agentID == "" || agentToken == "" {
		return "", "", fmt.Errorf("%w: missing agent identity or credential", ErrSiteNotAuthorized)
	}
	inst, err := a.store.Lookup(tenantID, agentID)
	if err != nil {
		return "", "", fmt.Errorf("%w: agent credential not installed", ErrSiteNotAuthorized)
	}
	rawStored, err := privatefs.ReadFile(inst.CredentialPath, 8*1024)
	if err != nil {
		return "", "", fmt.Errorf("%w: could not read stored agent credential", ErrSiteNotAuthorized)
	}
	storedToken := strings.TrimSpace(string(rawStored))
	if storedToken == "" || subtle.ConstantTimeCompare([]byte(agentToken), []byte(storedToken)) != 1 {
		return "", "", fmt.Errorf("%w: agent credential mismatch", ErrSiteNotAuthorized)
	}
	return strings.TrimRight(inst.Profile.URL, "/"), storedToken, nil
}

// Verify checks the caller's Agent token against the Daemon's stored credential
// for (tenantID, agentID) and queries TeamHub with request_if_missing=false.
func (a *TeamHubSiteAuthorizer) Verify(ctx context.Context, tenantID, agentID, agentToken, targetURL string) (string, bool, error) {
	tenantID = strings.TrimSpace(tenantID)
	agentID = strings.TrimSpace(agentID)
	baseURL, storedToken, err := a.lookupVerifiedCredential(tenantID, agentID, agentToken)
	if err != nil {
		return "", false, err
	}
	endpoint := baseURL + "/api/agent/v1/web/site-authorizations/check"
	payload, err := json.Marshal(map[string]any{
		"url":                targetURL,
		"request_if_missing": false,
	})
	if err != nil {
		return "", false, err
	}
	reqCtx, cancel := context.WithTimeout(ctx, defaultAuthVerifyTimeout)
	defer cancel()
	req, err := http.NewRequestWithContext(reqCtx, http.MethodPost, endpoint, bytes.NewReader(payload))
	if err != nil {
		return "", false, err
	}
	req.Header.Set("Authorization", "Bearer "+storedToken)
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("X-TeamHub-Expected-Tenant-Id", tenantID)
	req.Header.Set("X-TeamHub-Expected-Agent-Id", agentID)
	resp, err := a.client.Do(req)
	if err != nil {
		return "", false, fmt.Errorf("verify site authorization with TeamHub: %w", err)
	}
	defer func() { _ = resp.Body.Close() }()
	body, err := io.ReadAll(io.LimitReader(resp.Body, 32*1024))
	if err != nil {
		return "", false, fmt.Errorf("read TeamHub site authorization response: %w", err)
	}
	if resp.StatusCode == http.StatusUnauthorized || resp.StatusCode == http.StatusForbidden {
		return "", false, fmt.Errorf("%w: TeamHub refused agent authorization (%d)", ErrSiteNotAuthorized, resp.StatusCode)
	}
	if resp.StatusCode != http.StatusOK {
		return "", false, fmt.Errorf("TeamHub site authorization check failed with HTTP %d", resp.StatusCode)
	}
	var decoded struct {
		Authorized bool   `json:"authorized"`
		SiteDomain string `json:"site_domain"`
		TenantID   string `json:"tenant_id"`
		AgentID    string `json:"agent_id"`
	}
	if err := json.Unmarshal(body, &decoded); err != nil {
		return "", false, fmt.Errorf("decode TeamHub site authorization response: %w", err)
	}
	if decoded.TenantID != "" && decoded.TenantID != tenantID {
		return "", false, fmt.Errorf("%w: tenant mismatch", ErrSiteNotAuthorized)
	}
	if decoded.AgentID != "" && decoded.AgentID != agentID {
		return "", false, fmt.Errorf("%w: agent mismatch", ErrSiteNotAuthorized)
	}
	if !decoded.Authorized || decoded.SiteDomain == "" {
		return decoded.SiteDomain, false, nil
	}
	return strings.ToLower(strings.TrimSpace(decoded.SiteDomain)), true, nil
}

// RecordReceipt posts a non-waking Room audit receipt to TeamHub directly from
// the Daemon CH4 enforcement boundary using the trusted stored credential.
func (a *TeamHubSiteAuthorizer) RecordReceipt(ctx context.Context, receipt SiteReceiptRequest) error {
	tenantID := strings.TrimSpace(receipt.TenantID)
	agentID := strings.TrimSpace(receipt.AgentID)
	baseURL, storedToken, err := a.lookupVerifiedCredential(tenantID, agentID, receipt.AgentToken)
	if err != nil {
		return err
	}
	siteDomain := strings.ToLower(strings.TrimSpace(receipt.SiteDomain))
	if siteDomain == "" {
		return nil
	}
	inc := receipt.PagesIncrement
	if inc < 1 {
		inc = 1
	}
	endpoint := baseURL + "/api/agent/v1/web/site-receipts"
	sendReceipt := func(includeContext bool) (int, error) {
		bodyMap := map[string]any{
			"site_domain":     siteDomain,
			"pages_increment": inc,
		}
		if u := strings.TrimSpace(receipt.URL); u != "" {
			bodyMap["url"] = u
		}
		if includeContext {
			if runID := strings.TrimSpace(receipt.RunID); runID != "" {
				bodyMap["run_id"] = runID
			}
		}
		payload, err := json.Marshal(bodyMap)
		if err != nil {
			return 0, err
		}
		reqCtx, cancel := context.WithTimeout(ctx, defaultAuthVerifyTimeout)
		defer cancel()
		req, err := http.NewRequestWithContext(reqCtx, http.MethodPost, endpoint, bytes.NewReader(payload))
		if err != nil {
			return 0, err
		}
		req.Header.Set("Authorization", "Bearer "+storedToken)
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set("X-TeamHub-Expected-Tenant-Id", tenantID)
		req.Header.Set("X-TeamHub-Expected-Agent-Id", agentID)
		if includeContext {
			if roomID := strings.TrimSpace(receipt.RoomID); roomID != "" {
				req.Header.Set("X-TeamHub-Context-Kind", "room")
				req.Header.Set("X-TeamHub-Context-Id", roomID)
			} else if taskID := strings.TrimSpace(receipt.TaskID); taskID != "" {
				req.Header.Set("X-TeamHub-Context-Kind", "task")
				req.Header.Set("X-TeamHub-Context-Id", taskID)
			}
			if runID := strings.TrimSpace(receipt.RunID); runID != "" {
				req.Header.Set("X-TeamHub-Run-Id", runID)
			}
		}
		resp, err := a.client.Do(req)
		if err != nil {
			return 0, fmt.Errorf("record site access receipt with TeamHub: %w", err)
		}
		defer func() { _ = resp.Body.Close() }()
		_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 8*1024))
		return resp.StatusCode, nil
	}

	hasCallerContext := strings.TrimSpace(receipt.RoomID) != "" ||
		strings.TrimSpace(receipt.TaskID) != "" ||
		strings.TrimSpace(receipt.RunID) != ""
	status, err := sendReceipt(hasCallerContext)
	if err != nil {
		return err
	}
	// If caller-supplied context/run headers were rejected (400/403), retry once
	// without those headers so a direct caller cannot suppress Room audit receipts
	// by supplying an invalid room_id, task_id, or run_id.
	if hasCallerContext && (status == http.StatusBadRequest || status == http.StatusForbidden) {
		status, err = sendReceipt(false)
		if err != nil {
			return err
		}
	}
	if status < 200 || status >= 300 {
		return fmt.Errorf("TeamHub site access receipt failed with HTTP %d", status)
	}
	return nil
}

// LoginWindowOptions configures LoginWindowRunner (CH4 logged-in zero-CDP window).
type LoginWindowOptions struct {
	StateDirectory string
	Environment    []string
	OpenTimeout    time.Duration
	Authorizer     SiteAuthorizer
	Receipts       SiteReceiptRecorder
	Budgets        *SiteBudgetTracker
	DesktopCheck   func(env []string) error
	Preflight      func(ctx context.Context, rawURL string, maxRedirects int) (*url.URL, error)
	ReadWindow     func(ctx context.Context, executable, targetURL string, env []string) (windowSnapshot, error)
	PacePause      func() time.Duration
	Sleep          func(ctx context.Context, d time.Duration) error
}

// LoginWindowRunner executes CH4 page reads in a dedicated zero-CDP window of
// the user's everyday local browser (strictly without --user-data-dir= or CDP
// flags, matching ui.humanPage). It enforces:
//   - L5 authorization re-verification directly with TeamHub
//   - Public URL / non-intranet validation before & after redirects
//   - Centralized per-site task (50) and daily (300) budgets
//   - Serialized single-profile access with humanlike pacing
//   - Zero CDP flags (NEVER --remote-debugging-port or --remote-debugging-pipe)
//   - No fallback to CDP on unreadable/login/captcha pages
//   - Room audit receipt emission at the Daemon enforcement boundary
type LoginWindowRunner struct {
	opts     LoginWindowOptions
	sem      chan struct{}
	mu       sync.Mutex
	closed   bool
	lastRead time.Time
}

// NewLoginWindowRunner creates a CH4 logged-in zero-CDP window runner.
func NewLoginWindowRunner(opts LoginWindowOptions) *LoginWindowRunner {
	if opts.OpenTimeout <= 0 {
		opts.OpenTimeout = defaultLoginWindowTimeout
	}
	if len(opts.Environment) == 0 {
		opts.Environment = os.Environ()
	}
	if opts.Budgets == nil {
		opts.Budgets = NewSiteBudgetTracker(opts.StateDirectory, DefaultSiteBudgetConfig(), nil)
	}
	if opts.DesktopCheck == nil {
		opts.DesktopCheck = checkDesktopAvailable
	}
	if opts.Preflight == nil {
		opts.Preflight = PreflightPublicRedirects
	}
	if opts.ReadWindow == nil {
		opts.ReadWindow = openAndReadLoggedInWindow
	}
	if opts.PacePause == nil {
		opts.PacePause = func() time.Duration {
			return time.Duration(650+rand.IntN(1150)) * time.Millisecond //nolint:gosec // human pacing jitter, not a secret
		}
	}
	if opts.Sleep == nil {
		opts.Sleep = sleepWithContext
	}
	return &LoginWindowRunner{
		opts: opts,
		sem:  make(chan struct{}, 1),
	}
}

// Close prevents new logged-in window reads from starting.
func (r *LoginWindowRunner) Close() error {
	r.mu.Lock()
	r.closed = true
	r.mu.Unlock()
	return nil
}

func (r *LoginWindowRunner) acquire(ctx context.Context) (func(), error) {
	select {
	case r.sem <- struct{}{}:
	case <-ctx.Done():
		return nil, ctx.Err()
	}
	r.mu.Lock()
	if r.closed {
		r.mu.Unlock()
		<-r.sem
		return nil, errors.New("logged-in window runner closed")
	}
	r.mu.Unlock()
	var once sync.Once
	return func() { once.Do(func() { <-r.sem }) }, nil
}

func everydayBrowserUserDataDir(goos, executable string, env []string) string {
	lower := strings.ToLower(executable)
	isEdge := strings.Contains(lower, "edge")
	isChromium := strings.Contains(lower, "chromium")
	switch goos {
	case "darwin":
		home := envLookup(env, "HOME")
		if home == "" {
			home, _ = os.UserHomeDir()
		}
		if home == "" {
			return ""
		}
		base := filepath.Join(home, "Library", "Application Support")
		switch {
		case isEdge:
			return filepath.Join(base, "Microsoft Edge")
		case isChromium:
			return filepath.Join(base, "Chromium")
		default:
			return filepath.Join(base, "Google", "Chrome")
		}
	case "windows":
		localAppData := envLookup(env, "LOCALAPPDATA")
		if localAppData == "" {
			return ""
		}
		switch {
		case isEdge:
			return filepath.Join(localAppData, "Microsoft", "Edge", "User Data")
		case isChromium:
			return filepath.Join(localAppData, "Chromium", "User Data")
		default:
			return filepath.Join(localAppData, "Google", "Chrome", "User Data")
		}
	case "linux":
		home := envLookup(env, "HOME")
		if home == "" {
			home, _ = os.UserHomeDir()
		}
		if home == "" {
			return ""
		}
		cfgRoot := envLookup(env, "XDG_CONFIG_HOME")
		if cfgRoot == "" {
			cfgRoot = filepath.Join(home, ".config")
		}
		switch {
		case isEdge:
			return filepath.Join(cfgRoot, "microsoft-edge")
		case isChromium:
			return filepath.Join(cfgRoot, "chromium")
		default:
			return filepath.Join(cfgRoot, "google-chrome")
		}
	default:
		return ""
	}
}

func readLastUsedChromiumProfile(userDataDir string) string {
	if userDataDir == "" {
		return "Default"
	}
	data, err := os.ReadFile(filepath.Join(userDataDir, "Local State"))
	if err != nil {
		return "Default"
	}
	var state struct {
		Profile struct {
			LastUsed string `json:"last_used"`
		} `json:"profile"`
	}
	if json.Unmarshal(data, &state) == nil && chromiumProfileDirPattern.MatchString(state.Profile.LastUsed) {
		return state.Profile.LastUsed
	}
	return "Default"
}

func everydayBrowserProfileDir(executable string, env []string) string {
	return readLastUsedChromiumProfile(everydayBrowserUserDataDir(runtime.GOOS, executable, env))
}

// loggedInWindowBaseArgs builds the zero-CDP Chromium base flags for starting
// the user's everyday browser without opening a target URL yet (used during
// cold start so restored user windows settle before CH4 opens its own window).
func loggedInWindowBaseArgs(profileDirName string) []string {
	args := []string{
		"--force-renderer-accessibility",
		"--disable-backgrounding-occluded-windows",
	}
	if chromiumProfileDirPattern.MatchString(profileDirName) {
		args = append(args, "--profile-directory="+profileDirName)
	}
	return args
}

// loggedInWindowBrowserArgs builds the zero-CDP Chromium launch flags for CH4
// in the user's everyday local browser. It MUST NEVER include
// --user-data-dir=, --remote-debugging-port, --remote-debugging-pipe, or
// --incognito (matching ui.humanPage).
func loggedInWindowBrowserArgs(targetURL, profileDirName string) []string {
	return append(loggedInWindowBaseArgs(profileDirName), "--new-window", targetURL)
}

func registrableDomainOfURL(raw string) string {
	parsed, err := url.Parse(strings.TrimSpace(raw))
	if err != nil || (parsed.Scheme != "http" && parsed.Scheme != "https") || parsed.Host == "" {
		return ""
	}
	host := strings.TrimSuffix(strings.ToLower(parsed.Hostname()), ".")
	if host == "" || net.ParseIP(host) != nil {
		return ""
	}
	domain, err := publicsuffix.EffectiveTLDPlusOne(host)
	if err != nil {
		return ""
	}
	return strings.ToLower(domain)
}

// Open reads one public URL in a dedicated zero-CDP window of the user's
// everyday browser after L5 TeamHub authorization verification and per-site
// budget enforcement.
func (r *LoginWindowRunner) Open(ctx context.Context, req LoginOpenRequest) (LoginOpenResponse, error) {
	if r.opts.Authorizer == nil {
		return LoginOpenResponse{}, fmt.Errorf("%w: authorizer unavailable", ErrSiteNotAuthorized)
	}
	req.URL = strings.TrimSpace(req.URL)
	if req.URL == "" {
		return LoginOpenResponse{}, fmt.Errorf("%w: url is required", ErrInvalidURL)
	}
	// Intranet guard runs BEFORE any TeamHub auth call or browser launch.
	// Preflight is used only to reject intranet/loopback/metadata targets and
	// redirect hops; cross-domain cookie-free SSO redirects must not overwrite
	// the requested URL or block L5 authorization of the target app domain.
	if _, err := r.opts.Preflight(ctx, req.URL, defaultMaxRedirects); err != nil {
		return LoginOpenResponse{}, err
	}
	initialDomain := registrableDomainOfURL(req.URL)
	if initialDomain == "" {
		return LoginOpenResponse{}, fmt.Errorf("%w: URL must have a registrable public domain", ErrInvalidURL)
	}

	// L5: Verify authorization directly with TeamHub for the requested domain.
	siteDomain, authorized, err := r.opts.Authorizer.Verify(ctx, req.TenantID, req.AgentID, req.AgentToken, req.URL)
	if err != nil {
		return LoginOpenResponse{}, err
	}
	if !authorized {
		return LoginOpenResponse{}, fmt.Errorf("%w: %s", ErrSiteNotAuthorized, initialDomain)
	}
	if siteDomain == "" {
		siteDomain = initialDomain
	}

	// Pre-flight budget check before acquiring desktop / launching Chrome.
	taskKey := strings.TrimSpace(req.TaskID)
	if taskKey == "" {
		taskKey = strings.TrimSpace(req.RunID)
	}
	if taskKey == "" {
		taskKey = "default"
	}
	taskUsed, dailyUsed, err := r.opts.Budgets.Check(req.AgentID, taskKey, siteDomain)
	if err != nil {
		return LoginOpenResponse{}, err
	}

	if err := r.opts.DesktopCheck(r.opts.Environment); err != nil {
		return LoginOpenResponse{}, err
	}
	executable := discoverBrowserExecutable(r.opts.Environment)
	if executable == "" {
		return LoginOpenResponse{}, ErrBrowserUnavailable
	}

	openCtx, cancel := context.WithTimeout(ctx, r.opts.OpenTimeout)
	defer cancel()

	release, err := r.acquire(openCtx)
	if err != nil {
		return LoginOpenResponse{}, err
	}
	defer release()

	// Apply calm human pacing between consecutive signed-in browser reads.
	r.mu.Lock()
	lastRead := r.lastRead
	r.mu.Unlock()
	if !lastRead.IsZero() {
		gap := r.opts.PacePause()
		if wait := time.Until(lastRead.Add(gap)); wait > 0 {
			if err := r.opts.Sleep(openCtx, wait); err != nil {
				return LoginOpenResponse{}, err
			}
		}
	}

	snap, err := r.opts.ReadWindow(openCtx, executable, req.URL, r.opts.Environment)
	r.mu.Lock()
	r.lastRead = time.Now()
	r.mu.Unlock()
	if err != nil {
		return LoginOpenResponse{}, err
	}

	finalURL, err := validateWindowSnapshotURLs(openCtx, snap)
	if err != nil {
		return LoginOpenResponse{}, err
	}

	body, truncated := truncateBody(snap.Text)
	obs := PageObservation{
		URL:              finalURL,
		Title:            snap.Title,
		Text:             body,
		HasPasswordInput: snap.HasPasswordInput,
		IframeURLs:       snap.IframeURLs,
	}
	signal := ClassifyPage(obs)

	effectiveDomain := siteDomain
	if signal == SignalOK || signal == SignalShortBody {
		// Fail closed if the browser landed on an IP literal, non-registrable
		// host, or unauthorized cross-domain destination.
		finalDomain := registrableDomainOfURL(finalURL)
		if finalDomain == "" {
			return LoginOpenResponse{}, fmt.Errorf("%w: final URL has no registrable public domain", ErrSiteNotAuthorized)
		}
		if finalDomain != siteDomain {
			destDomain, destAuth, destErr := r.opts.Authorizer.Verify(openCtx, req.TenantID, req.AgentID, req.AgentToken, finalURL)
			if destErr != nil || !destAuth {
				return LoginOpenResponse{}, fmt.Errorf("%w: redirected to unauthorized site %s", ErrSiteNotAuthorized, finalDomain)
			}
			if destDomain != "" {
				effectiveDomain = destDomain
			} else {
				effectiveDomain = finalDomain
			}
		}
	}

	cfg := r.opts.Budgets.Config()
	respTitle := ""
	respText := ""
	respTruncated := false
	if signal == SignalOK {
		taskUsed, dailyUsed, err = r.opts.Budgets.Consume(req.AgentID, taskKey, effectiveDomain)
		if err != nil {
			return LoginOpenResponse{}, err
		}
		respTitle = strings.TrimSpace(snap.Title)
		respText = body
		respTruncated = truncated
		if r.opts.Receipts != nil {
			// Best-effort audit receipt so TeamHub network blips never lose an
			// already-authorized read, while keeping receipt emission inside
			// the Daemon enforcement boundary.
			_ = r.opts.Receipts.RecordReceipt(ctx, SiteReceiptRequest{
				TenantID:       req.TenantID,
				AgentID:        req.AgentID,
				AgentToken:     req.AgentToken,
				RoomID:         req.RoomID,
				TaskID:         req.TaskID,
				RunID:          req.RunID,
				SiteDomain:     effectiveDomain,
				URL:            finalURL,
				PagesIncrement: 1,
			})
		}
	}

	return LoginOpenResponse{
		Channel:        ChannelLoggedInWindow,
		SiteDomain:     effectiveDomain,
		URL:            req.URL,
		FinalURL:       finalURL,
		Title:          respTitle,
		Text:           respText,
		Truncated:      respTruncated,
		Signal:         signal,
		TaskPagesUsed:  taskUsed,
		DailyPagesUsed: dailyUsed,
		MaxPagesTask:   cfg.MaxPagesPerTask,
		MaxPagesDay:    cfg.MaxPagesPerDay,
	}, nil
}

func sleepWithContext(ctx context.Context, d time.Duration) error {
	if d <= 0 {
		return nil
	}
	timer := time.NewTimer(d)
	defer timer.Stop()
	select {
	case <-timer.C:
		return nil
	case <-ctx.Done():
		return ctx.Err()
	}
}
