package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"slices"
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

func TestResolveHeadlessLocalModelsCompat(t *testing.T) {
	recordedHome := t.TempDir()
	if err := localmodels.WriteHostCompatRecord(recordedHome, "0.2.5"); err != nil {
		t.Fatal(err)
	}
	cases := []struct {
		name           string
		environment    map[string]string
		hasConfig      bool
		desktopMode    bool
		daemonStateDir string
		wantVersion    string
		wantAllow      bool
	}{
		{
			name:        "headless without a Shell version resolves the active kit",
			environment: map[string]string{},
			wantAllow:   true,
		},
		{
			name:           "headless reads the version the Daemon recorded",
			environment:    map[string]string{},
			daemonStateDir: recordedHome,
			wantVersion:    "0.2.5",
			wantAllow:      true,
		},
		{
			name:        "desktop without a Shell version stays strict",
			environment: map[string]string{},
			hasConfig:   true,
			desktopMode: true,
			wantAllow:   false,
		},
		{
			name:        "desktop uses the Shell environment version",
			environment: map[string]string{"LINGER_APP_VERSION": "0.2.6"},
			hasConfig:   true,
			desktopMode: true,
			wantVersion: "0.2.6",
			wantAllow:   false,
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			version, allow := resolveHeadlessLocalModelsCompat(tc.environment, tc.hasConfig, tc.desktopMode, tc.daemonStateDir)
			if version != tc.wantVersion || allow != tc.wantAllow {
				t.Fatalf("resolveHeadlessLocalModelsCompat() = (%q, %v), want (%q, %v)", version, allow, tc.wantVersion, tc.wantAllow)
			}
		})
	}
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
