package main

import (
	"bytes"
	"context"
	"crypto/ed25519"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"sync/atomic"
	"testing"

	lingercontrol "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/control"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/localmodels"
)

type stubLocalModelsStopController struct {
	stateDir string
	calls    atomic.Int32
	result   localmodels.StopResult
}

func (c *stubLocalModelsStopController) Status(context.Context) (map[string]any, error) {
	return map[string]any{"state": "running"}, nil
}
func (c *stubLocalModelsStopController) Runtimes(context.Context) (any, error) { return []any{}, nil }
func (c *stubLocalModelsStopController) Runners(context.Context) (any, error)  { return []any{}, nil }
func (c *stubLocalModelsStopController) Runner(context.Context, string) (any, bool, error) {
	return nil, false, nil
}
func (c *stubLocalModelsStopController) StopRunner(context.Context, string) (any, bool, error) {
	return nil, false, nil
}
func (c *stubLocalModelsStopController) Services(context.Context) (any, error) { return []any{}, nil }
func (c *stubLocalModelsStopController) StartService(context.Context, lingercontrol.ServiceStart) (any, bool, error) {
	return nil, false, nil
}
func (c *stubLocalModelsStopController) StopService(context.Context, string) (any, bool, error) {
	return nil, false, nil
}
func (c *stubLocalModelsStopController) Shutdown()           {}
func (c *stubLocalModelsStopController) ShutdownIfIdle() int { return 0 }
func (c *stubLocalModelsStopController) StopLocalModels(_ context.Context, opts lingercontrol.LocalModelsStopOptions) (any, error) {
	c.calls.Add(1)
	if opts.StateDir != "" && c.stateDir != "" && !sameCleanPath(opts.StateDir, c.stateDir) {
		return nil, lingercontrol.ErrLocalModelsStateMismatch
	}
	return c.result, nil
}

func TestRunLocalModelsStopCLIDelegatesToLiveDaemon(t *testing.T) {
	daemonState := t.TempDir()
	if runtime.GOOS == "windows" {
		lease, err := lingercontrol.AcquireLease(context.Background(), daemonState)
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _ = lease.Release(context.Background()) })
	}
	lmState := filepath.Join(t.TempDir(), "runtime", "localmodels", "state")
	if err := os.MkdirAll(lmState, 0o700); err != nil {
		t.Fatal(err)
	}
	ctrl := &stubLocalModelsStopController{
		stateDir: lmState,
		result: localmodels.StopResult{
			OK:              true,
			UnloadedModels:  []string{"qwen3-4b:Q4_K_M"},
			StoppedSidecars: []string{"speech", "tts"},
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

	var out bytes.Buffer
	code := runLocalModelsCLI(
		context.Background(),
		[]string{"stop", "--daemon-state-dir", daemonState, "--state-dir", lmState, "--timeout", "10s", "--json"},
		map[string]string{},
		&out,
	)
	if code != 0 {
		t.Fatalf("exit=%d stdout=%s", code, out.String())
	}
	if ctrl.calls.Load() != 1 {
		t.Fatalf("expected 1 control call, got %d", ctrl.calls.Load())
	}
	var resp localModelsStopCLIResponse
	if err := json.Unmarshal(out.Bytes(), &resp); err != nil {
		t.Fatalf("unmarshal stdout %q: %v", out.String(), err)
	}
	if !resp.OK || !resp.Delegated || !slices.Equal(resp.UnloadedModels, []string{"qwen3-4b:Q4_K_M"}) {
		t.Fatalf("unexpected response: %+v", resp)
	}
}

func TestRunLocalModelsStopCLIOfflineFallbackWhenDaemonAbsentOrMismatched(t *testing.T) {
	// Live legacy foundations controller proves offline execution runs cleanly
	// without a resident Daemon or Python tool installed.
	var controllerStopped atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method == http.MethodPost && r.URL.Path == "/v1/controller/stop" && r.Header.Get("Authorization") == "Bearer secret-ctrl" {
			controllerStopped.Add(1)
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write([]byte(`{"ok":true}`))
			return
		}
		w.WriteHeader(http.StatusNotFound)
	}))
	defer srv.Close()

	home := t.TempDir()
	lmState := filepath.Join(home, "runtime", "localmodels", "state")
	foundationsRoot := filepath.Join(home, "runtime", "model-services")
	if err := os.MkdirAll(lmState, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(foundationsRoot, 0o700); err != nil {
		t.Fatal(err)
	}
	var port int
	if n, err := parseLoopbackPort(srv.URL); err != nil {
		t.Fatal(err)
	} else {
		port = n
	}
	cfgJSON, _ := json.Marshal(map[string]any{"schema": "localmodels.service-controller/v1", "port": port})
	if err := os.WriteFile(filepath.Join(foundationsRoot, "control.json"), cfgJSON, 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(foundationsRoot, "control.key"), []byte(`"secret-ctrl"`), 0o600); err != nil {
		t.Fatal(err)
	}

	var out bytes.Buffer
	code := runLocalModelsCLI(
		context.Background(),
		[]string{
			"stop",
			"--daemon-state-dir", filepath.Join(t.TempDir(), "nonexistent-daemon"),
			"--state-dir", lmState,
			"--foundations-root", foundationsRoot,
			"--timeout", "10s",
			"--json",
		},
		map[string]string{},
		&out,
	)
	if code != 0 {
		t.Fatalf("exit=%d stdout=%s", code, out.String())
	}
	var resp localModelsStopCLIResponse
	if err := json.Unmarshal(out.Bytes(), &resp); err != nil {
		t.Fatalf("unmarshal stdout %q: %v", out.String(), err)
	}
	if !resp.OK || resp.Delegated {
		t.Fatalf("expected offline OK=true Delegated=false, got %+v", resp)
	}
	if controllerStopped.Load() != 1 {
		t.Fatalf("expected legacy foundations controller stop hit=1, got %d", controllerStopped.Load())
	}

	// Verify state_dir_mismatch (409) from a live Daemon owning a different home
	// falls back cleanly to offline execution without failing.
	daemonState := t.TempDir()
	if runtime.GOOS == "windows" {
		lease, err := lingercontrol.AcquireLease(context.Background(), daemonState)
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _ = lease.Release(context.Background()) })
	}
	ctrl := &stubLocalModelsStopController{
		stateDir: filepath.Join(t.TempDir(), "other-home", "runtime", "localmodels", "state"),
		result:   localmodels.StopResult{OK: true},
	}
	ctrlSrv, err := lingercontrol.New(daemonState, ctrl)
	if err != nil {
		t.Fatal(err)
	}
	if err := ctrlSrv.Start(); err != nil {
		t.Fatal(err)
	}
	defer ctrlSrv.Close(context.Background())

	out.Reset()
	code = runLocalModelsCLI(
		context.Background(),
		[]string{
			"stop",
			"--daemon-state-dir", daemonState,
			"--state-dir", lmState,
			"--timeout", "10s",
			"--json",
		},
		map[string]string{},
		&out,
	)
	if code != 0 {
		t.Fatalf("mismatch fallback exit=%d stdout=%s", code, out.String())
	}
	var mismatchResp localModelsStopCLIResponse
	if err := json.Unmarshal(out.Bytes(), &mismatchResp); err != nil {
		t.Fatalf("unmarshal mismatch stdout %q: %v", out.String(), err)
	}
	if !mismatchResp.OK || mismatchResp.Delegated || ctrl.calls.Load() != 1 {
		t.Fatalf("expected offline fallback after 409 mismatch, resp=%+v calls=%d", mismatchResp, ctrl.calls.Load())
	}
}

func TestControlControllerStopLocalModelsRequiresInstalledTool(t *testing.T) {
	stateDir := filepath.Join(t.TempDir(), "runtime", "localmodels", "state")
	// Even when localModelsStateDir matches opts.StateDir (e.g. LINGER_LOCALMODELS_STATE
	// set on a pure-BYOK/subscription daemon without an installed localmodels tool),
	// StopLocalModels returns ErrLocalModelsStateMismatch so CLI falls back cleanly.
	ctrl := &controlController{
		localModelsStateDir: stateDir,
		localModels:         nil,
	}
	if _, err := ctrl.StopLocalModels(context.Background(), lingercontrol.LocalModelsStopOptions{
		StateDir: stateDir,
	}); !errors.Is(err, lingercontrol.ErrLocalModelsStateMismatch) {
		t.Fatalf("StopLocalModels(nil library) err = %v, want ErrLocalModelsStateMismatch", err)
	}
}

func parseLoopbackPort(rawURL string) (int, error) {
	req, err := http.NewRequest(http.MethodGet, rawURL, nil)
	if err != nil {
		return 0, err
	}
	var port int
	err = json.Unmarshal([]byte(req.URL.Port()), &port)
	return port, err
}

func TestRunLocalModelsStopCLIOfflineHonorsConfigUpdateChannel(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("shell fake kit marker")
	}
	seed := bytes.Repeat([]byte{0x72}, ed25519.SeedSize)
	priv := ed25519.NewKeyFromSeed(seed)
	pub := priv.Public().(ed25519.PublicKey)
	keyID := "stop-cli-channel-key"
	keys := map[string]ed25519.PublicKey{keyID: pub}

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

	markerFile := filepath.Join(home, "invoked-kit.txt")
	writeMarkerKit := func(shaHex, npmVer, commit, label string) (kitDir, pyPath, modDir, manifestSHA string) {
		t.Helper()
		kitDir = filepath.Join(toolsRoot, shaHex)
		pyRel := "python/bin/python3"
		pyPath = filepath.Join(kitDir, filepath.FromSlash(pyRel))
		modDir = filepath.Join(kitDir, "modules")
		if err := os.MkdirAll(filepath.Dir(pyPath), 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.MkdirAll(modDir, 0o700); err != nil {
			t.Fatal(err)
		}
		script := "#!/bin/sh\nprintf '%s\\n' '" + label + "' >> '" + markerFile + "'\nprintf '{\"schema\":\"localmodels.stack-down/v1\",\"scope\":\"all\",\"ok\":true,\"parts\":[]}\\n'\nexit 0\n"
		if err := os.WriteFile(pyPath, []byte(script), 0o700); err != nil {
			t.Fatal(err)
		}
		pkgBytes, _ := json.Marshal(map[string]string{"name": "@simplexai/localmodels", "version": npmVer})
		if err := os.WriteFile(filepath.Join(kitDir, "package.json"), pkgBytes, 0o600); err != nil {
			t.Fatal(err)
		}
		target := localmodels.CurrentKitTarget()
		parts := strings.SplitN(target, "-", 2)
		pySum := sha256.Sum256([]byte(script))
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
		mSum := sha256.Sum256(toolJSON)
		return kitDir, pyPath, modDir, hex.EncodeToString(mSum[:])
	}

	bundledSHA := strings.Repeat("1", 64)
	activeSHA := strings.Repeat("2", 64)
	_, bundledPy, bundledMod, _ := writeMarkerKit(bundledSHA, "0.2.0", strings.Repeat("a", 40), "bundled")
	activeDir, _, _, activeManifestSHA := writeMarkerKit(activeSHA, "0.2.1-rc.1", strings.Repeat("b", 40), "active-next")

	target := localmodels.CurrentKitTarget()
	manifestDoc := map[string]any{
		"schema":       2,
		"keyId":        keyID,
		"channel":      localmodels.KitChannelNext,
		"sequence":     210,
		"publishedAt":  "2026-12-12T00:00:00Z",
		"version":      "0.2.1rc1",
		"npmVersion":   "0.2.1-rc.1",
		"sourceCommit": strings.Repeat("b", 40),
		"compatibility": map[string]any{
			"cliContract":      "3.1",
			"archiveLayout":    "npm-package-v1",
			"minLingerVersion": "0.2.2",
			"maxLingerVersion": nil,
			"minDaemonVersion": "0.2.2",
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
		"rollout": map[string]any{"percent": 100, "salt": "0.2.1rc1"},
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
				"url":            "https://releases.heylinger.com/cli/localmodels/0.2.1rc1/" + target + ".tgz",
				"sha256":         activeSHA,
				"bytes":          1024,
				"sourceCommit":   strings.Repeat("b", 40),
				"manifestSha256": activeManifestSHA,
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
		KitDir:      activeDir,
		UpdatedAt:   "2026-12-12T00:00:00Z",
	}); err != nil {
		t.Fatal(err)
	}

	cfgDir := t.TempDir()
	if err := os.Chmod(cfgDir, 0o700); err != nil {
		t.Fatal(err)
	}
	cfgPath := filepath.Join(cfgDir, "computer.json")
	cfgRaw, err := json.Marshal(map[string]any{
		"runner_id":        "runner-stop-ch",
		"display_name":     "Stop Channel Test",
		"gateway":          map[string]any{"url": "wss://gateway.example.com/ws", "token_env": "TEST_GATEWAY_TOKEN"},
		"state_directory":  daemonState,
		"workspace_grants": []any{},
		"local_models": map[string]any{
			"python":           bundledPy,
			"module_directory": bundledMod,
			"state_directory":  lmState,
			"base_directory":   lmBase,
			"update_channel":   localmodels.KitChannelNext,
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(cfgPath, cfgRaw, 0o600); err != nil {
		t.Fatal(err)
	}

	var out bytes.Buffer
	code := runLocalModelsStopCLIWithKeys(
		context.Background(),
		[]string{"--config", cfgPath, "--timeout", "10s", "--json"},
		map[string]string{
			"LINGER_APP_VERSION": "0.2.5",
			"TEST_GATEWAY_TOKEN": makeTestGatewayToken("runner-stop-ch"),
		},
		&out,
		keys,
	)
	if code != 0 {
		t.Fatalf("offline stop with config update_channel=next failed: exit=%d stdout=%s", code, out.String())
	}
	invoked, err := os.ReadFile(markerFile)
	if err != nil {
		t.Fatalf("expected active-next kit to be invoked during offline stop, read marker err=%v", err)
	}
	if !strings.Contains(string(invoked), "active-next") || strings.Contains(string(invoked), "bundled") {
		t.Fatalf("expected active-next kit invoked via computer.json update_channel, got %q", string(invoked))
	}
}
