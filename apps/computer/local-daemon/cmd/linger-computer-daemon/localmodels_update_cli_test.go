package main

import (
	"archive/tar"
	"bytes"
	"compress/gzip"
	"context"
	"crypto/ed25519"
	"crypto/sha256"
	"crypto/tls"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/computerconfig"
	lingercontrol "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/control"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/transport"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/localmodels"
)

type stubLocalModelsKitUpdateController struct {
	stubLocalModelsStopController
	mu       sync.Mutex
	status   localmodels.KitUpdateStatus
	action   lingercontrol.LocalModelsKitUpdateRequest
	actionFn func(lingercontrol.LocalModelsKitUpdateRequest) (any, error)
	getCalls atomic.Int32
	actCalls atomic.Int32
}

func (c *stubLocalModelsKitUpdateController) LocalModelsKitUpdateStatus(context.Context) (any, error) {
	c.getCalls.Add(1)
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.status, nil
}

func (c *stubLocalModelsKitUpdateController) LocalModelsKitUpdateAction(_ context.Context, req lingercontrol.LocalModelsKitUpdateRequest) (any, error) {
	c.actCalls.Add(1)
	c.mu.Lock()
	c.action = req
	fn := c.actionFn
	st := c.status
	c.mu.Unlock()
	if fn != nil {
		return fn(req)
	}
	return st, nil
}

func TestRunLocalModelsUpdateCLIDelegatesToLiveDaemon(t *testing.T) {
	daemonState := t.TempDir()
	if runtime.GOOS == "windows" {
		lease, err := lingercontrol.AcquireLease(context.Background(), daemonState)
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _ = lease.Release(context.Background()) })
	}

	ctrl := &stubLocalModelsKitUpdateController{
		status: localmodels.KitUpdateStatus{
			State:            localmodels.KitUpdateStateAvailable,
			Channel:          localmodels.KitChannelNext,
			CurrentVersion:   "0.1.0.dev111",
			CurrentOrigin:    localmodels.KitOriginBundled,
			AvailableVersion: "0.1.0.dev120",
		},
		actionFn: func(req lingercontrol.LocalModelsKitUpdateRequest) (any, error) {
			switch req.Action {
			case "check":
				return localmodels.KitUpdateStatus{
					State:            localmodels.KitUpdateStateAvailable,
					Channel:          localmodels.KitChannelNext,
					CurrentVersion:   "0.1.0.dev111",
					AvailableVersion: "0.1.0.dev120",
				}, nil
			case "apply":
				return localmodels.KitUpdateStatus{
					State:          localmodels.KitUpdateStateUpToDate,
					CurrentVersion: "0.1.0.dev120",
					CurrentOrigin:  localmodels.KitOriginActive,
				}, nil
			case "rollback":
				return localmodels.KitUpdateStatus{
					State:          localmodels.KitUpdateStateRolledBack,
					RolledBackFrom: "0.1.0.dev120",
					RolledBackTo:   "0.1.0.dev111",
				}, nil
			default:
				return nil, lingercontrol.ErrLocalModelsKitUpdateBusy
			}
		},
	}
	srv, err := lingercontrol.New(daemonState, ctrl)
	if err != nil {
		t.Fatal(err)
	}
	if err := srv.Start(); err != nil {
		t.Fatal(err)
	}
	defer srv.Close(context.Background())

	// 1. --status delegates via GET /localmodels/kit-update.
	var out bytes.Buffer
	code := runLocalModelsCLI(context.Background(), []string{
		"update", "--status", "--daemon-state-dir", daemonState, "--json",
	}, map[string]string{}, &out)
	if code != 0 {
		t.Fatalf("--status exit=%d out=%s", code, out.String())
	}
	var statusResp localModelsUpdateCLIResponse
	if err := json.Unmarshal(out.Bytes(), &statusResp); err != nil {
		t.Fatalf("unmarshal: %v", err)
	}
	if !statusResp.OK || !statusResp.Delegated || statusResp.Status.AvailableVersion != "0.1.0.dev120" || ctrl.getCalls.Load() != 1 {
		t.Fatalf("unexpected --status resp=%+v getCalls=%d", statusResp, ctrl.getCalls.Load())
	}

	// 2. --apply with --channel and --force-retry delegates via POST /localmodels/kit-update.
	out.Reset()
	code = runLocalModelsCLI(context.Background(), []string{
		"update", "--apply", "--channel", "next", "--force-retry", "--daemon-state-dir", daemonState, "--json",
	}, map[string]string{}, &out)
	if code != 0 {
		t.Fatalf("--apply exit=%d out=%s", code, out.String())
	}
	var applyResp localModelsUpdateCLIResponse
	if err := json.Unmarshal(out.Bytes(), &applyResp); err != nil {
		t.Fatalf("unmarshal apply: %v", err)
	}
	if !applyResp.OK || !applyResp.Delegated || applyResp.Status.CurrentVersion != "0.1.0.dev120" {
		t.Fatalf("unexpected --apply resp=%+v", applyResp)
	}
	ctrl.mu.Lock()
	gotReq := ctrl.action
	ctrl.mu.Unlock()
	if gotReq.Action != "apply" || gotReq.Channel != "next" || !gotReq.ForceRetry {
		t.Fatalf("unexpected forwarded request: %+v", gotReq)
	}

	// 3. --rollback delegates cleanly and returns exit 0 on rolled_back.
	out.Reset()
	code = runLocalModelsCLI(context.Background(), []string{
		"update", "--rollback", "--daemon-state-dir", daemonState, "--json",
	}, map[string]string{}, &out)
	if code != 0 {
		t.Fatalf("--rollback exit=%d out=%s", code, out.String())
	}
	var rbResp localModelsUpdateCLIResponse
	if err := json.Unmarshal(out.Bytes(), &rbResp); err != nil {
		t.Fatalf("unmarshal rollback: %v", err)
	}
	if !rbResp.OK || !rbResp.Delegated || rbResp.Status.State != localmodels.KitUpdateStateRolledBack {
		t.Fatalf("unexpected --rollback resp=%+v", rbResp)
	}

	// 4. Mutually exclusive mode flags return exit code 2.
	out.Reset()
	code = runLocalModelsCLI(context.Background(), []string{"update", "--check", "--apply"}, map[string]string{}, &out)
	if code != 2 {
		t.Fatalf("expected exit 2 for conflicting flags, got %d (%s)", code, out.String())
	}
}

func TestRunLocalModelsUpdateCLIStandaloneEndToEnd(t *testing.T) {
	prevRelease := transport.ReleaseVersion
	transport.ReleaseVersion = "0.79.0"
	t.Cleanup(func() { transport.ReleaseVersion = prevRelease })

	home := t.TempDir()
	toolsRoot := filepath.Join(home, "tools", "localmodels")
	lmState := filepath.Join(home, "runtime", "localmodels", "state")
	lmBase := filepath.Join(home, "runtime", "localmodels", "models")
	daemonState := filepath.Join(home, "daemon-state")
	for _, dir := range []string{toolsRoot, lmState, lmBase, daemonState} {
		if err := os.MkdirAll(dir, 0o700); err != nil {
			t.Fatal(err)
		}
	}

	// Create bundled v111 kit on disk.
	v111Sha := strings.Repeat("1", 64)
	_, bundledPy, bundledMod := createRunnableCLIKitDir(t, toolsRoot, v111Sha, "0.1.0-dev.111", strings.Repeat("1", 40))

	// Write a valid computer.json pointing at bundled v111.
	configPath := writeTestComputerConfig(t, daemonState, bundledPy, bundledMod, lmState, lmBase)

	// Build a signed v120 tarball + manifest served over loopback TLS.
	seed := make([]byte, ed25519.SeedSize)
	for i := range seed {
		seed[i] = 0x55
	}
	priv := ed25519.NewKeyFromSeed(seed)
	pub := priv.Public().(ed25519.PublicKey)
	keyID := "cli-test-key"
	keys := map[string]ed25519.PublicKey{keyID: pub}

	v120Commit := strings.Repeat("2", 40)
	v120Bytes, v120SHA, v120ManifestSHA := buildRunnableCLIKitTarball(t, "0.1.0.dev120", "0.1.0-dev.120", v120Commit)
	target := localmodels.CurrentKitTarget()
	manifestDoc := map[string]any{
		"schema":       2,
		"keyId":        keyID,
		"channel":      localmodels.KitChannelNext,
		"sequence":     120,
		"publishedAt":  "2026-12-06T00:00:00Z",
		"version":      "0.1.0.dev120",
		"npmVersion":   "0.1.0-dev.120",
		"sourceCommit": v120Commit,
		"compatibility": map[string]any{
			"cliContract":      "3.1",
			"archiveLayout":    "npm-package-v1",
			"minLingerVersion": "0.2.2",
			"maxLingerVersion": nil,
			"minDaemonVersion": "0.79.0",
			"kitPythonMinor":   "3.12",
			"maxCatalogModels": 256,
			"diskSchemas": map[string]string{
				"runtimeIndex":  "localmodels.runtime-index/v1",
				"libraryStatus": "localmodels.library-status/v1",
				"libraryJob":    "localmodels.library-job/v1",
				"speechStatus":  "localmodels.speech-status/v1",
				"ttsStatus":     "localmodels.tts-status/v1",
			},
			"httpContracts": map[string]int{
				"speechSidecar": 1,
				"ttsSidecar":    1,
			},
		},
		"rollout": map[string]any{"percent": 100, "salt": "0.1.0.dev120"},
		"runtimeVersions": map[string]string{
			"claude": "2.1.290",
			"codex":  "0.170.0",
			"pi":     "1.3.0",
		},
		"runtimeBaselines": map[string]string{
			"claude": "2.1.282",
			"codex":  "0.166.0",
			"pi":     "1.2.0",
		},
		"kits": map[string]any{
			target: map[string]any{
				"url":            "https://releases.heylinger.com/cli/localmodels/0.1.0.dev120/" + target + ".tgz",
				"sha256":         v120SHA,
				"bytes":          len(v120Bytes),
				"sourceCommit":   v120Commit,
				"manifestSha256": v120ManifestSHA,
			},
		},
	}
	rawManifest, err := json.Marshal(manifestDoc)
	if err != nil {
		t.Fatal(err)
	}
	sig := base64.StdEncoding.EncodeToString(ed25519.Sign(priv, rawManifest))

	ts := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/cli/localmodels/channels/next/manifest.json":
			_, _ = w.Write(rawManifest)
		case "/cli/localmodels/channels/next/manifest.json.sig":
			_, _ = w.Write([]byte(sig))
		case "/cli/localmodels/0.1.0.dev120/" + target + ".tgz":
			_, _ = w.Write(v120Bytes)
		default:
			http.NotFound(w, r)
		}
	}))
	defer ts.Close()

	routedClient := &http.Client{
		Transport: &http.Transport{
			TLSClientConfig: &tls.Config{InsecureSkipVerify: true},
			DialContext: func(ctx context.Context, network, _ string) (net.Conn, error) {
				var d net.Dialer
				return d.DialContext(ctx, network, ts.Listener.Addr().String())
			},
		},
	}
	hooks := localModelsUpdateCLIHooks{
		publicKeys:         keys,
		httpClient:         routedClient,
		disableNpmFallback: true,
	}
	env := map[string]string{
		"LINGER_APP_VERSION": "0.2.5",
		"TEST_GATEWAY_TOKEN": makeTestGatewayToken("runner-cli-1"),
	}

	// 1. Standalone --check (Daemon is not running).
	var out bytes.Buffer
	code := runLocalModelsUpdateCLIWithHooks(context.Background(), []string{
		"--check", "--config", configPath, "--json",
	}, env, &out, hooks)
	if code != 0 {
		t.Fatalf("standalone --check exit=%d out=%s", code, out.String())
	}
	var checkResp localModelsUpdateCLIResponse
	if err := json.Unmarshal(out.Bytes(), &checkResp); err != nil {
		t.Fatal(err)
	}
	if !checkResp.OK || checkResp.Delegated || checkResp.Status.State != localmodels.KitUpdateStateAvailable || checkResp.Status.AvailableVersion != "0.1.0.dev120" {
		t.Fatalf("unexpected standalone --check resp: %+v", checkResp)
	}

	// 2. Standalone --apply updates active.json and computer.json.
	out.Reset()
	code = runLocalModelsUpdateCLIWithHooks(context.Background(), []string{
		"--apply", "--config", configPath, "--json",
	}, env, &out, hooks)
	if code != 0 {
		t.Fatalf("standalone --apply exit=%d out=%s", code, out.String())
	}
	var applyResp localModelsUpdateCLIResponse
	if err := json.Unmarshal(out.Bytes(), &applyResp); err != nil {
		t.Fatal(err)
	}
	if !applyResp.OK || applyResp.Delegated || applyResp.Status.State != localmodels.KitUpdateStateUpToDate || applyResp.Status.CurrentVersion != "0.1.0.dev120" {
		t.Fatalf("unexpected standalone --apply resp: %+v", applyResp)
	}

	reloaded, err := computerconfig.Load(configPath, env)
	if err != nil {
		t.Fatalf("reload updated computer.json: %v", err)
	}
	if !strings.Contains(reloaded.LocalModels.Python, v120SHA) {
		t.Fatalf("computer.json python was not updated to v120 kit: %q", reloaded.LocalModels.Python)
	}
	if _, err := localmodels.ReadVerifiedActiveKit(toolsRoot, localmodels.VerifyKitManifestOptions{
		PublicKeys:    keys,
		LingerVersion: "0.2.5",
		DaemonVersion: "0.79.0",
	}); err != nil {
		t.Fatalf("active.json failed verification: %v", err)
	}

	// 3. Standalone --rollback using ONLY --config computer.json (without
	// --python/--module-dir) recovers the bundled baseline from bundled.json
	// and reverts computer.json cleanly.
	out.Reset()
	code = runLocalModelsUpdateCLIWithHooks(context.Background(), []string{
		"--rollback", "--offline",
		"--config", configPath,
		"--json",
	}, env, &out, hooks)
	if code != 0 {
		t.Fatalf("standalone --rollback exit=%d out=%s", code, out.String())
	}
	var rbResp localModelsUpdateCLIResponse
	if err := json.Unmarshal(out.Bytes(), &rbResp); err != nil {
		t.Fatal(err)
	}
	if !rbResp.OK || rbResp.Delegated || rbResp.Status.State != localmodels.KitUpdateStateRolledBack || rbResp.Status.RolledBackFrom != "0.1.0.dev120" || rbResp.Status.RolledBackTo != "0.1.0.dev111" {
		t.Fatalf("unexpected standalone --rollback resp: %+v", rbResp)
	}
	reloadedAfterRB, err := computerconfig.Load(configPath, env)
	if err != nil {
		t.Fatalf("reload config after rollback: %v", err)
	}
	if reloadedAfterRB.LocalModels.Python != bundledPy {
		t.Fatalf("computer.json python after rollback = %q, want %q", reloadedAfterRB.LocalModels.Python, bundledPy)
	}
}

func TestBuildDaemonKitUpdaterEnforcesRawLingerAppVersion(t *testing.T) {
	prevRelease := transport.ReleaseVersion
	transport.ReleaseVersion = "0.79.0"
	t.Cleanup(func() { transport.ReleaseVersion = prevRelease })

	home := t.TempDir()
	toolsRoot := filepath.Join(home, "tools", "localmodels")
	lmState := filepath.Join(home, "runtime", "localmodels", "state")
	lmBase := filepath.Join(home, "runtime", "localmodels", "models")
	for _, dir := range []string{toolsRoot, lmState, lmBase} {
		if err := os.MkdirAll(dir, 0o700); err != nil {
			t.Fatal(err)
		}
	}

	bundledSHA := strings.Repeat("a", 64)
	_, bundledPy, bundledMod := createRunnableCLIKitDir(t, toolsRoot, bundledSHA, "0.1.0-dev.111", strings.Repeat("1", 40))
	bundledTool := &localmodels.Tool{
		Python:          bundledPy,
		ModuleDirectory: bundledMod,
		StateDirectory:  lmState,
		BaseDirectory:   lmBase,
	}

	rawEnv := map[string]string{
		"LINGER_APP_VERSION":              "0.2.2",
		"LINGER_LOCALMODELS_KIT_FEED_URL": "https://releases.heylinger.com/cli/localmodels/0.2.0rc1/manifest.json",
		"HTTPS_PROXY":                     "",
	}
	providerEnv := computerconfig.RuntimeEnvironment(rawEnv, "")
	if providerEnv["LINGER_APP_VERSION"] != "" {
		t.Fatalf("expected RuntimeEnvironment to strip LINGER_APP_VERSION, got %q", providerEnv["LINGER_APP_VERSION"])
	}
	if providerEnv["LINGER_LOCALMODELS_KIT_FEED_URL"] != "" {
		t.Fatalf("expected RuntimeEnvironment to strip LINGER_LOCALMODELS_KIT_FEED_URL, got %q", providerEnv["LINGER_LOCALMODELS_KIT_FEED_URL"])
	}

	handle, _ := resolveStartupLocalModelsTool(bundledTool, rawEnv, startupLocalModelsOptions{})
	opts := buildDaemonKitUpdaterOptions(
		computerconfig.Config{ComputerID: "comp-test"},
		"",
		handle,
		bundledTool,
		lmState,
		resolveLingerAppVersion(rawEnv),
		resolveKitFeedURL(rawEnv),
		providerEnv,
		nil,
		nil,
		nil,
	)
	if opts.LingerVersion != "0.2.2" {
		t.Fatalf("expected LingerVersion=0.2.2 from raw env, got %q", opts.LingerVersion)
	}
	if opts.FeedBaseURL != "https://releases.heylinger.com/cli/localmodels/0.2.0rc1/manifest.json" {
		t.Fatalf("expected FeedBaseURL from raw env, got %q", opts.FeedBaseURL)
	}

	// Verify the built updater rejects a kit requiring minLingerVersion 0.3.0.
	seed := bytes.Repeat([]byte{0x61}, ed25519.SeedSize)
	priv := ed25519.NewKeyFromSeed(seed)
	pub := priv.Public().(ed25519.PublicKey)
	keys := map[string]ed25519.PublicKey{"cli-linger-ver-key": pub}

	target := localmodels.CurrentKitTarget()
	v120Commit := strings.Repeat("2", 40)
	v120Bytes, v120SHA, v120ManifestSHA := buildRunnableCLIKitTarball(t, "0.1.0.dev120", "0.1.0-dev.120", v120Commit)
	manifestDoc := map[string]any{
		"schema":       2,
		"keyId":        "cli-linger-ver-key",
		"channel":      localmodels.KitChannelNext,
		"sequence":     120,
		"publishedAt":  "2026-12-06T00:00:00Z",
		"version":      "0.1.0.dev120",
		"npmVersion":   "0.1.0-dev.120",
		"sourceCommit": v120Commit,
		"compatibility": map[string]any{
			"cliContract":      "3.1",
			"archiveLayout":    "npm-package-v1",
			"minLingerVersion": "0.3.0",
			"maxLingerVersion": nil,
			"minDaemonVersion": "0.79.0",
			"kitPythonMinor":   "3.12",
			"maxCatalogModels": 256,
			"diskSchemas": map[string]string{
				"runtimeIndex":  "localmodels.runtime-index/v1",
				"libraryStatus": "localmodels.library-status/v1",
				"libraryJob":    "localmodels.library-job/v1",
				"speechStatus":  "localmodels.speech-status/v1",
				"ttsStatus":     "localmodels.tts-status/v1",
			},
			"httpContracts": map[string]int{
				"speechSidecar": 1,
				"ttsSidecar":    1,
			},
		},
		"rollout": map[string]any{"percent": 100, "salt": "0.1.0.dev120"},
		"runtimeVersions": map[string]string{
			"claude": "2.1.290",
			"codex":  "0.170.0",
			"pi":     "1.3.0",
		},
		"runtimeBaselines": map[string]string{
			"claude": "2.1.282",
			"codex":  "0.166.0",
			"pi":     "1.2.0",
		},
		"kits": map[string]any{
			target: map[string]any{
				"url":            "https://releases.heylinger.com/cli/localmodels/0.1.0.dev120/" + target + ".tgz",
				"sha256":         v120SHA,
				"bytes":          len(v120Bytes),
				"sourceCommit":   v120Commit,
				"manifestSha256": v120ManifestSHA,
			},
		},
	}
	rawManifest, err := json.Marshal(manifestDoc)
	if err != nil {
		t.Fatal(err)
	}
	sig := base64.StdEncoding.EncodeToString(ed25519.Sign(priv, rawManifest))
	ts := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/cli/localmodels/0.2.0rc1/manifest.json":
			_, _ = w.Write(rawManifest)
		case "/cli/localmodels/0.2.0rc1/manifest.json.sig":
			_, _ = w.Write([]byte(sig))
		default:
			http.NotFound(w, r)
		}
	}))
	defer ts.Close()

	opts.PublicKeys = keys
	opts.DisableNpmFallback = true
	opts.DisableAutoCheck = true
	opts.HTTPClient = &http.Client{
		Transport: &http.Transport{
			TLSClientConfig: &tls.Config{InsecureSkipVerify: true},
			DialContext: func(ctx context.Context, network, _ string) (net.Conn, error) {
				var d net.Dialer
				return d.DialContext(ctx, network, ts.Listener.Addr().String())
			},
		},
	}
	updater := localmodels.NewKitUpdater(opts)
	defer updater.Close()

	st, err := updater.Check(context.Background(), localmodels.KitCheckOptions{})
	if err != nil {
		t.Fatalf("Check failed: %v", err)
	}
	if st.State != localmodels.KitUpdateStateIncompatible || st.MinLingerVersion != "0.3.0" {
		t.Fatalf("expected incompatible state with min_linger_version=0.3.0, got %+v", st)
	}
}

func TestReconcileStartupLocalModelsConfigRevertsComputerJSONOnRetirement(t *testing.T) {
	prevRelease := transport.ReleaseVersion
	transport.ReleaseVersion = "0.79.0"
	t.Cleanup(func() { transport.ReleaseVersion = prevRelease })

	home := t.TempDir()
	toolsRoot := filepath.Join(home, "tools", "localmodels")
	daemonState := filepath.Join(home, "daemon-state")
	lmState := filepath.Join(home, "runtime", "localmodels", "state")
	lmBase := filepath.Join(home, "runtime", "localmodels", "models")
	for _, dir := range []string{toolsRoot, daemonState, lmState, lmBase} {
		if err := os.MkdirAll(dir, 0o700); err != nil {
			t.Fatal(err)
		}
	}

	v1SHA := strings.Repeat("1", 64)
	v2SHA := strings.Repeat("2", 64)
	_, v1Py, v1Mod := createRunnableCLIKitDir(t, toolsRoot, v1SHA, "0.1.0-dev.111", strings.Repeat("a", 40))
	v2Dir, v2Py, v2Mod := createRunnableCLIKitDir(t, toolsRoot, v2SHA, "0.1.0-dev.120", strings.Repeat("b", 40))

	v1Tool := &localmodels.Tool{Python: v1Py, ModuleDirectory: v1Mod, StateDirectory: lmState, BaseDirectory: lmBase}
	v2Tool := &localmodels.Tool{Python: v2Py, ModuleDirectory: v2Mod, StateDirectory: lmState, BaseDirectory: lmBase}
	if err := localmodels.WriteBundledKitRecord(toolsRoot, v1Tool); err != nil {
		t.Fatalf("WriteBundledKitRecord: %v", err)
	}

	// Write computer.json pointing at upgraded v2, and active.json requiring Linger 0.9.0.
	configPath := writeTestComputerConfig(t, daemonState, v2Py, v2Mod, lmState, lmBase)
	toolJSONBytes, err := os.ReadFile(filepath.Join(v2Dir, "tool.json"))
	if err != nil {
		t.Fatal(err)
	}
	v2ManifestSum := sha256.Sum256(toolJSONBytes)
	seed := bytes.Repeat([]byte{0x62}, ed25519.SeedSize)
	priv := ed25519.NewKeyFromSeed(seed)
	pub := priv.Public().(ed25519.PublicKey)
	keys := map[string]ed25519.PublicKey{"cli-retire-key": pub}
	target := localmodels.CurrentKitTarget()
	manifestDoc := map[string]any{
		"schema":       2,
		"keyId":        "cli-retire-key",
		"channel":      localmodels.KitChannelNext,
		"sequence":     120,
		"publishedAt":  "2026-12-06T00:00:00Z",
		"version":      "0.1.0.dev120",
		"npmVersion":   "0.1.0-dev.120",
		"sourceCommit": strings.Repeat("b", 40),
		"compatibility": map[string]any{
			"cliContract":      "3.1",
			"archiveLayout":    "npm-package-v1",
			"minLingerVersion": "0.9.0",
			"maxLingerVersion": nil,
			"minDaemonVersion": "0.79.0",
			"kitPythonMinor":   "3.12",
			"maxCatalogModels": 256,
			"diskSchemas": map[string]string{
				"runtimeIndex":  "localmodels.runtime-index/v1",
				"libraryStatus": "localmodels.library-status/v1",
				"libraryJob":    "localmodels.library-job/v1",
				"speechStatus":  "localmodels.speech-status/v1",
				"ttsStatus":     "localmodels.tts-status/v1",
			},
			"httpContracts": map[string]int{"speechSidecar": 1, "ttsSidecar": 1},
		},
		"rollout": map[string]any{"percent": 100, "salt": "0.1.0.dev120"},
		"runtimeVersions": map[string]string{
			"claude": "2.1.290",
			"codex":  "0.170.0",
			"pi":     "1.3.0",
		},
		"runtimeBaselines": map[string]string{
			"claude": "2.1.282",
			"codex":  "0.166.0",
			"pi":     "1.2.0",
		},
		"kits": map[string]any{
			target: map[string]any{
				"url":            "https://releases.heylinger.com/cli/localmodels/0.1.0.dev120/" + target + ".tgz",
				"sha256":         v2SHA,
				"bytes":          1024,
				"sourceCommit":   strings.Repeat("b", 40),
				"manifestSha256": hex.EncodeToString(v2ManifestSum[:]),
			},
		},
	}
	rawManifest, err := json.Marshal(manifestDoc)
	if err != nil {
		t.Fatal(err)
	}
	sig := base64.StdEncoding.EncodeToString(ed25519.Sign(priv, rawManifest))
	if err := localmodels.WriteActiveKitRecord(toolsRoot, localmodels.ActiveKitRecord{
		Schema:      localmodels.ActiveKitRecordSchema,
		ManifestRaw: string(rawManifest),
		Signature:   sig,
		Target:      target,
		KitDir:      v2Dir,
		UpdatedAt:   "2026-12-06T00:00:00Z",
	}); err != nil {
		t.Fatalf("WriteActiveKitRecord: %v", err)
	}

	env := map[string]string{
		"LINGER_APP_VERSION": "0.2.5",
		"TEST_GATEWAY_TOKEN": makeTestGatewayToken("runner-cli-1"),
	}
	handle, res := resolveStartupLocalModelsTool(v2Tool, env, startupLocalModelsOptions{
		retireStale: true,
		publicKeys:  keys,
	})
	if !res.RetiredStale || res.Origin != localmodels.KitOriginBundled || handle.Current().Python != v1Py {
		t.Fatalf("expected incompatible active kit retired and fallen back to v1 %q, got handle=%q res=%+v", v1Py, handle.Current().Python, res)
	}
	reconcileStartupLocalModelsConfig(configPath, v2Tool, res)

	reloaded, err := computerconfig.Load(configPath, env)
	if err != nil {
		t.Fatalf("reload computer.json after retirement: %v", err)
	}
	if reloaded.LocalModels.Python != v1Py || reloaded.LocalModels.ModuleDirectory != v1Mod {
		t.Fatalf("expected computer.json reverted to v1 (%q, %q), got (%q, %q)", v1Py, v1Mod, reloaded.LocalModels.Python, reloaded.LocalModels.ModuleDirectory)
	}
}

func TestRunLocalModelsUpdateCLIOfflineHostCompatAndHeadlessFailClosed(t *testing.T) {
	prevRelease := transport.ReleaseVersion
	transport.ReleaseVersion = "0.79.0"
	t.Cleanup(func() { transport.ReleaseVersion = prevRelease })

	home := t.TempDir()
	toolsRoot := filepath.Join(home, "tools", "localmodels")
	lmState := filepath.Join(home, "runtime", "localmodels", "state")
	lmBase := filepath.Join(home, "runtime", "localmodels", "models")
	desktopDaemonState := filepath.Join(home, "desktop-daemon-state")
	headlessDaemonState := filepath.Join(home, "headless-daemon-state")
	for _, dir := range []string{toolsRoot, lmState, lmBase, desktopDaemonState, headlessDaemonState} {
		if err := os.MkdirAll(dir, 0o700); err != nil {
			t.Fatal(err)
		}
	}

	v111Sha := strings.Repeat("1", 64)
	_, bundledPy, bundledMod := createRunnableCLIKitDir(t, toolsRoot, v111Sha, "0.1.0-dev.111", strings.Repeat("1", 40))

	writeCfg := func(stateDir string, desktop bool) string {
		cfgDir := t.TempDir()
		if err := os.Chmod(cfgDir, 0o700); err != nil {
			t.Fatal(err)
		}
		cfgPath := filepath.Join(cfgDir, "computer.json")
		doc := map[string]any{
			"runner_id":        "runner-cli-compat",
			"display_name":     "CLI Compat Test Computer",
			"gateway":          map[string]any{"url": "wss://gateway.example.com/ws", "token_env": "TEST_GATEWAY_TOKEN"},
			"state_directory":  stateDir,
			"workspace_grants": []any{},
			"local_models": map[string]any{
				"python":           bundledPy,
				"module_directory": bundledMod,
				"state_directory":  lmState,
				"base_directory":   lmBase,
			},
		}
		if desktop {
			doc["desktop"] = map[string]any{}
		}
		raw, err := json.MarshalIndent(doc, "", "  ")
		if err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(cfgPath, raw, 0o600); err != nil {
			t.Fatal(err)
		}
		return cfgPath
	}

	desktopCfg := writeCfg(desktopDaemonState, true)
	headlessCfg := writeCfg(headlessDaemonState, false)

	seed := bytes.Repeat([]byte{0x65}, ed25519.SeedSize)
	priv := ed25519.NewKeyFromSeed(seed)
	pub := priv.Public().(ed25519.PublicKey)
	keyID := "cli-compat-key"
	keys := map[string]ed25519.PublicKey{keyID: pub}

	v120Commit := strings.Repeat("2", 40)
	v120Bytes, v120SHA, v120ManifestSHA := buildRunnableCLIKitTarball(t, "0.1.0.dev120", "0.1.0-dev.120", v120Commit)
	target := localmodels.CurrentKitTarget()
	manifestDoc := map[string]any{
		"schema":       2,
		"keyId":        keyID,
		"channel":      localmodels.KitChannelNext,
		"sequence":     120,
		"publishedAt":  "2026-12-06T00:00:00Z",
		"version":      "0.1.0.dev120",
		"npmVersion":   "0.1.0-dev.120",
		"sourceCommit": v120Commit,
		"compatibility": map[string]any{
			"cliContract":      "3.1",
			"archiveLayout":    "npm-package-v1",
			"minLingerVersion": "0.2.2",
			"maxLingerVersion": nil,
			"minDaemonVersion": "0.79.0",
			"kitPythonMinor":   "3.12",
			"maxCatalogModels": 256,
			"diskSchemas": map[string]string{
				"runtimeIndex":  "localmodels.runtime-index/v1",
				"libraryStatus": "localmodels.library-status/v1",
				"libraryJob":    "localmodels.library-job/v1",
				"speechStatus":  "localmodels.speech-status/v1",
				"ttsStatus":     "localmodels.tts-status/v1",
			},
			"httpContracts": map[string]int{
				"speechSidecar": 1,
				"ttsSidecar":    1,
			},
		},
		"rollout": map[string]any{"percent": 100, "salt": "0.1.0.dev120"},
		"runtimeVersions": map[string]string{
			"claude": "2.1.290",
			"codex":  "0.170.0",
			"pi":     "1.3.0",
		},
		"runtimeBaselines": map[string]string{
			"claude": "2.1.282",
			"codex":  "0.166.0",
			"pi":     "1.2.0",
		},
		"kits": map[string]any{
			target: map[string]any{
				"url":            "https://releases.heylinger.com/cli/localmodels/0.1.0.dev120/" + target + ".tgz",
				"sha256":         v120SHA,
				"bytes":          len(v120Bytes),
				"sourceCommit":   v120Commit,
				"manifestSha256": v120ManifestSHA,
			},
		},
	}
	rawManifest, err := json.Marshal(manifestDoc)
	if err != nil {
		t.Fatal(err)
	}
	sig := base64.StdEncoding.EncodeToString(ed25519.Sign(priv, rawManifest))
	ts := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/cli/localmodels/channels/next/manifest.json":
			_, _ = w.Write(rawManifest)
		case "/cli/localmodels/channels/next/manifest.json.sig":
			_, _ = w.Write([]byte(sig))
		default:
			http.NotFound(w, r)
		}
	}))
	defer ts.Close()

	hooks := localModelsUpdateCLIHooks{
		publicKeys:         keys,
		disableNpmFallback: true,
		httpClient: &http.Client{
			Transport: &http.Transport{
				TLSClientConfig: &tls.Config{InsecureSkipVerify: true},
				DialContext: func(ctx context.Context, network, _ string) (net.Conn, error) {
					var d net.Dialer
					return d.DialContext(ctx, network, ts.Listener.Addr().String())
				},
			},
		},
	}
	noLingerEnv := map[string]string{
		"TEST_GATEWAY_TOKEN": makeTestGatewayToken("runner-cli-compat"),
	}

	// 1. Desktop config without LINGER_APP_VERSION and without host-compat file fails closed.
	var out bytes.Buffer
	code := runLocalModelsUpdateCLIWithHooks(context.Background(), []string{
		"--check", "--offline", "--config", desktopCfg, "--json",
	}, noLingerEnv, &out, hooks)
	var resp localModelsUpdateCLIResponse
	if err := json.Unmarshal(out.Bytes(), &resp); err != nil {
		t.Fatalf("unmarshal desktop missing compat: %v (%s)", err, out.String())
	}
	if code != 0 || resp.Status.State != localmodels.KitUpdateStateIncompatible || resp.Status.IncompatibleReason != string(localmodels.ErrCodeIncompatibleLingerVersion) {
		t.Fatalf("expected desktop offline check without LINGER_APP_VERSION to report incompatible_linger_version, got code=%d resp=%+v", code, resp)
	}

	// 2. Once Desktop persists HostCompatRecord, offline CLI resolves it automatically.
	if err := localmodels.WriteHostCompatRecord(desktopDaemonState, "0.2.5"); err != nil {
		t.Fatal(err)
	}
	out.Reset()
	code = runLocalModelsUpdateCLIWithHooks(context.Background(), []string{
		"--check", "--offline", "--config", desktopCfg, "--json",
	}, noLingerEnv, &out, hooks)
	resp = localModelsUpdateCLIResponse{}
	if err := json.Unmarshal(out.Bytes(), &resp); err != nil {
		t.Fatal(err)
	}
	if code != 0 || resp.Status.State != localmodels.KitUpdateStateAvailable || resp.Status.AvailableVersion != "0.1.0.dev120" {
		t.Fatalf("expected desktop offline check with HostCompatRecord to discover dev120, got code=%d resp=%+v", code, resp)
	}

	// 3. Headless config (Desktop == nil) without LINGER_APP_VERSION succeeds when DaemonVersion >= 0.79.0,
	//    and fails closed with incompatible_daemon_version when DaemonVersion is "dev".
	out.Reset()
	code = runLocalModelsUpdateCLIWithHooks(context.Background(), []string{
		"--check", "--offline", "--config", headlessCfg, "--json",
	}, noLingerEnv, &out, hooks)
	resp = localModelsUpdateCLIResponse{}
	if err := json.Unmarshal(out.Bytes(), &resp); err != nil {
		t.Fatal(err)
	}
	if code != 0 || resp.Status.State != localmodels.KitUpdateStateAvailable || resp.Status.AvailableVersion != "0.1.0.dev120" {
		t.Fatalf("expected headless offline check with daemon 0.79.0 to discover dev120, got code=%d resp=%+v", code, resp)
	}

	transport.ReleaseVersion = "dev"
	out.Reset()
	code = runLocalModelsUpdateCLIWithHooks(context.Background(), []string{
		"--check", "--offline", "--config", headlessCfg, "--json",
	}, noLingerEnv, &out, hooks)
	resp = localModelsUpdateCLIResponse{}
	if err := json.Unmarshal(out.Bytes(), &resp); err != nil {
		t.Fatal(err)
	}
	if code != 0 || resp.Status.State != localmodels.KitUpdateStateIncompatible || resp.Status.IncompatibleReason != string(localmodels.ErrCodeIncompatibleDaemonVersion) {
		t.Fatalf("expected headless offline check with dev daemon to report incompatible_daemon_version, got code=%d resp=%+v", code, resp)
	}
	transport.ReleaseVersion = "0.79.0"

	// 4. Bare --tools-root without --config and without LINGER_APP_VERSION fails closed.
	out.Reset()
	code = runLocalModelsUpdateCLIWithHooks(context.Background(), []string{
		"--check", "--offline",
		"--tools-root", toolsRoot,
		"--python", bundledPy,
		"--module-dir", bundledMod,
		"--state-dir", lmState,
		"--base-dir", lmBase,
		"--json",
	}, map[string]string{}, &out, hooks)
	resp = localModelsUpdateCLIResponse{}
	if err := json.Unmarshal(out.Bytes(), &resp); err != nil {
		t.Fatal(err)
	}
	if code != 0 || resp.Status.State != localmodels.KitUpdateStateIncompatible || resp.Status.IncompatibleReason != string(localmodels.ErrCodeIncompatibleLingerVersion) {
		t.Fatalf("expected bare --tools-root without LINGER_APP_VERSION to fail closed, got code=%d resp=%+v", code, resp)
	}
}

func makeTestGatewayToken(runnerID string) string {
	payload, _ := json.Marshal(map[string]any{
		"runner_id": runnerID,
		"tenant_owners": []map[string]string{
			{"tenant_id": "tenant-1", "owner_actor_id": "actor-1"},
		},
	})
	return "sr1." + base64.RawURLEncoding.EncodeToString(payload) + ".sig"
}

func writeTestComputerConfig(t *testing.T, stateDir, pythonPath, moduleDir, lmState, lmBase string) string {
	t.Helper()
	cfgDir := t.TempDir()
	if err := os.Chmod(cfgDir, 0o700); err != nil {
		t.Fatal(err)
	}
	cfgPath := filepath.Join(cfgDir, "computer.json")
	doc := map[string]any{
		"runner_id":        "runner-cli-1",
		"display_name":     "CLI Test Computer",
		"gateway":          map[string]any{"url": "wss://gateway.example.com/ws", "token_env": "TEST_GATEWAY_TOKEN"},
		"state_directory":  stateDir,
		"workspace_grants": []any{},
		"local_models": map[string]any{
			"python":           pythonPath,
			"module_directory": moduleDir,
			"state_directory":  lmState,
			"base_directory":   lmBase,
		},
	}
	raw, err := json.MarshalIndent(doc, "", "  ")
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(cfgPath, raw, 0o600); err != nil {
		t.Fatal(err)
	}
	return cfgPath
}

var (
	cliWinPyOnce sync.Once
	cliWinPyBin  []byte
	cliWinPyErr  error
)

func cliRunnablePythonBytes(t *testing.T, version string) (rel string, body []byte) {
	t.Helper()
	if runtime.GOOS != "windows" {
		script := fmt.Sprintf(`#!/bin/sh
ARGS="$*"
case "$ARGS" in
  *" capabilities "*)
    printf '{"schema":"localmodels.capabilities/v1","compatibility":{"cliContract":"3.1"}}\n'
    exit 0
    ;;
  *" kit migrate "*)
    printf '{"migrated":[],"skipped_running":[],"errors":[]}\n'
    exit 0
    ;;
  *" library status "*)
    printf '{"schema":"localmodels.library-status/v1","tool_version":"%s","observed_at":"2026-12-06T00:00:00Z","host":{"platform":"linux","arch":"x86_64","os_label":"Linux","engine_label":"llama.cpp","ram_total_bytes":17179869184,"disk_free_bytes":10737418240,"gpus":[]},"pools":[],"models":[]}\n'
    exit 0
    ;;
  *)
    exit 2
    ;;
esac
`, version)
		return "python/bin/python3", []byte(script)
	}

	cliWinPyOnce.Do(func() {
		dir, err := os.MkdirTemp("", "linger-cli-winpy-*")
		if err != nil {
			cliWinPyErr = err
			return
		}
		defer func() { _ = os.RemoveAll(dir) }()
		src := `package main

import (
	"fmt"
	"os"
	"strings"
)

func main() {
	joined := strings.Join(os.Args[1:], " ")
	switch {
	case strings.Contains(joined, "capabilities"):
		fmt.Print("{\"schema\":\"localmodels.capabilities/v1\",\"compatibility\":{\"cliContract\":\"3.1\"}}")
	case strings.Contains(joined, "kit migrate"):
		fmt.Print("{\"migrated\":[],\"skipped_running\":[],\"errors\":[]}")
	case strings.Contains(joined, "library status"):
		fmt.Print("{\"schema\":\"localmodels.library-status/v1\",\"tool_version\":\"0.1.0.dev120\",\"observed_at\":\"2026-12-06T00:00:00Z\",\"host\":{\"platform\":\"windows\",\"arch\":\"x86_64\",\"os_label\":\"Windows\",\"engine_label\":\"llama.cpp\",\"ram_total_bytes\":17179869184,\"disk_free_bytes\":10737418240,\"gpus\":[]},\"pools\":[],\"models\":[]}")
	default:
		os.Exit(2)
	}
}
`
		srcPath := filepath.Join(dir, "main.go")
		outPath := filepath.Join(dir, "python.exe")
		if err := os.WriteFile(srcPath, []byte(src), 0o600); err != nil {
			cliWinPyErr = err
			return
		}
		if out, err := exec.Command("go", "build", "-o", outPath, srcPath).CombinedOutput(); err != nil {
			cliWinPyErr = fmt.Errorf("build cli win py: %w: %s", err, string(out))
			return
		}
		cliWinPyBin, cliWinPyErr = os.ReadFile(outPath)
	})
	if cliWinPyErr != nil {
		t.Fatalf("%v", cliWinPyErr)
	}
	return "python/python.exe", cliWinPyBin
}

func createRunnableCLIKitDir(t *testing.T, toolsRoot, shaHex, npmVer, commit string) (kitDir, pyPath, modDir string) {
	t.Helper()
	kitDir = filepath.Join(toolsRoot, shaHex)
	pyRel, pyBytes := cliRunnablePythonBytes(t, npmVer)
	pyPath = filepath.Join(kitDir, filepath.FromSlash(pyRel))
	modDir = filepath.Join(kitDir, "modules")
	if err := os.MkdirAll(filepath.Dir(pyPath), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(modDir, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(pyPath, pyBytes, 0o700); err != nil {
		t.Fatal(err)
	}
	pkgBytes, _ := json.Marshal(map[string]string{"name": "@simplexai/localmodels", "version": npmVer})
	if err := os.WriteFile(filepath.Join(kitDir, "package.json"), pkgBytes, 0o600); err != nil {
		t.Fatal(err)
	}
	target := localmodels.CurrentKitTarget()
	parts := strings.SplitN(target, "-", 2)
	pySum := sha256.Sum256(pyBytes)
	toolJSON, _ := json.Marshal(map[string]any{
		"schemaVersion": 1,
		"platform":      parts[0],
		"arch":          parts[1],
		"sourceCommit":  commit,
		"python":        pyRel,
		"moduleDir":     "modules",
		"assets":        map[string]string{pyRel: hex.EncodeToString(pySum[:])},
	})
	if err := os.WriteFile(filepath.Join(kitDir, "tool.json"), toolJSON, 0o600); err != nil {
		t.Fatal(err)
	}
	return kitDir, pyPath, modDir
}

func buildRunnableCLIKitTarball(t *testing.T, version, npmVer, commit string) (archiveBytes []byte, archiveSHA, manifestSHA string) {
	t.Helper()
	pyRel, pyBytes := cliRunnablePythonBytes(t, version)
	pySum := sha256.Sum256(pyBytes)
	target := localmodels.CurrentKitTarget()
	parts := strings.SplitN(target, "-", 2)
	toolJSON, _ := json.Marshal(map[string]any{
		"schemaVersion": 1,
		"platform":      parts[0],
		"arch":          parts[1],
		"sourceCommit":  commit,
		"python":        pyRel,
		"moduleDir":     "modules",
		"assets":        map[string]string{pyRel: hex.EncodeToString(pySum[:])},
	})
	mSum := sha256.Sum256(toolJSON)
	manifestSHA = hex.EncodeToString(mSum[:])
	pkgBytes, _ := json.Marshal(map[string]string{"name": "@simplexai/localmodels", "version": npmVer})

	var buf bytes.Buffer
	gz := gzip.NewWriter(&buf)
	tw := tar.NewWriter(gz)
	writeEntry := func(name string, typeflag byte, mode int64, body []byte) {
		hdr := &tar.Header{
			Name:     name,
			Typeflag: typeflag,
			Mode:     mode,
			Size:     int64(len(body)),
			ModTime:  time.Unix(1_700_000_000, 0),
		}
		if err := tw.WriteHeader(hdr); err != nil {
			t.Fatal(err)
		}
		if len(body) > 0 {
			if _, err := tw.Write(body); err != nil {
				t.Fatal(err)
			}
		}
	}
	writeEntry("package/", tar.TypeDir, 0o755, nil)
	writeEntry("package/modules/", tar.TypeDir, 0o755, nil)
	writeEntry("package/package.json", tar.TypeReg, 0o644, pkgBytes)
	writeEntry("package/tool.json", tar.TypeReg, 0o644, toolJSON)
	writeEntry("package/"+pyRel, tar.TypeReg, 0o755, pyBytes)
	if err := tw.Close(); err != nil {
		t.Fatal(err)
	}
	if err := gz.Close(); err != nil {
		t.Fatal(err)
	}
	archiveBytes = buf.Bytes()
	aSum := sha256.Sum256(archiveBytes)
	return archiveBytes, hex.EncodeToString(aSum[:]), manifestSHA
}
