package main

import (
	"bytes"
	"context"
	"crypto/ed25519"
	"encoding/base64"
	"encoding/json"
	"os"
	"os/exec"
	"os/signal"
	"path/filepath"
	"runtime"
	"strings"
	"syscall"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/localmodels"
)

func TestSetupCheckAcceptsModelIDBeforeFlags(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("shell fake tool")
	}
	root := t.TempDir()
	python := filepath.Join(root, "python")
	script := `#!/bin/sh
out=""
prev=""
for arg in "$@"; do
  if [ "$prev" = "--out" ]; then
    out="$arg"
  fi
  prev="$arg"
done
if [ -n "$out" ]; then
  printf '%s\n' '{"llm":{"model":{"id":"qwen3-8b","quant":"Q4_K_M"}},"budget":{"ram_needed_bytes":4,"ram_available_bytes":8,"download_bytes":1,"disk_needed_bytes":1,"disk_free_bytes":9}}' > "$out"
fi
exit 0
`
	if err := os.WriteFile(python, []byte(script), 0o755); err != nil {
		t.Fatal(err)
	}
	state := filepath.Join(root, "state")
	base := filepath.Join(root, "models")
	module := filepath.Join(root, "kit")
	for _, dir := range []string{state, base, module} {
		if err := os.MkdirAll(dir, 0o700); err != nil {
			t.Fatal(err)
		}
	}
	args := []string{
		"qwen3-8b:Q4_K_M",
		"--json",
		"--state-dir", state,
		"--base-dir", base,
		"--python", python,
		"--module-dir", module,
	}
	var out bytes.Buffer
	code := runLocalModelsSetupCheckCLI(context.Background(), args, nil, &out)
	if code != 0 || strings.Contains(out.String(), "INVALID_ARGUMENTS") || !strings.Contains(out.String(), `"fits":true`) {
		t.Fatalf("code=%d stdout=%s", code, out.String())
	}
}

func TestSetupCLIRejectsRelativeDaemonStateDir(t *testing.T) {
	root := t.TempDir()
	python := filepath.Join(root, "python")
	if err := os.WriteFile(python, []byte("#!/bin/sh\nexit 0\n"), 0o755); err != nil {
		t.Fatal(err)
	}
	var out bytes.Buffer
	code := runLocalModelsPrepareCLI(context.Background(), []string{
		"--state-dir", filepath.Join(root, "state"),
		"--base-dir", filepath.Join(root, "models"),
		"--python", python,
		"--module-dir", filepath.Join(root, "kit"),
		"--daemon-state-dir", "relative/state",
		"qwen3-8b:Q4_K_M",
	}, nil, &out)
	if code != 2 || !strings.Contains(out.String(), "absolute path") {
		t.Fatalf("code=%d stdout=%s", code, out.String())
	}
	if !strings.Contains(out.String(), localmodelsPrepareSchema()) {
		t.Fatalf("wrong schema: %s", out.String())
	}
}

func localmodelsPrepareSchema() string {
	return "linger.localmodels-prepare/v1"
}

func TestSetupPrepareSIGTERMSubprocessHelper(t *testing.T) {
	if os.Getenv("LINGER_TEST_PREPARE_SIGTERM_HELPER") != "1" {
		return
	}
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	code := runLocalModelsCLI(ctx, []string{
		"prepare",
		"--jsonl",
		"--state-dir", os.Getenv("LINGER_TEST_STATE_DIR"),
		"--base-dir", os.Getenv("LINGER_TEST_BASE_DIR"),
		"--python", os.Getenv("LINGER_TEST_PYTHON"),
		"--module-dir", os.Getenv("LINGER_TEST_MODULE_DIR"),
		"qwen3-8b:Q4_K_M",
	}, nil, os.Stdout)
	stop()
	os.Exit(code)
}

func TestSetupPrepareSIGTERMExitsAndReleasesLifecycleLock(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("POSIX SIGTERM delivery")
	}
	root := t.TempDir()
	state := filepath.Join(root, "state")
	base := filepath.Join(root, "models")
	module := filepath.Join(root, "kit")
	for _, dir := range []string{state, base, module} {
		if err := os.MkdirAll(dir, 0o700); err != nil {
			t.Fatal(err)
		}
	}
	startedMarker := filepath.Join(state, "download-started")
	python := filepath.Join(root, "python")
	script := `#!/bin/sh
for arg in "$@"; do
  if [ "$arg" = "status" ]; then
    printf '%s\n' '{"schema":"localmodels.library-status/v1","models":[{"id":"qwen3-8b:Q4_K_M","state":"absent"}]}'
    exit 0
  fi
  if [ "$arg" = "download" ]; then
    : > "` + startedMarker + `"
    sleep 60
    exit 0
  fi
done
exit 1
`
	if err := os.WriteFile(python, []byte(script), 0o755); err != nil {
		t.Fatal(err)
	}

	cmd := exec.Command(os.Args[0], "-test.run=^TestSetupPrepareSIGTERMSubprocessHelper$")
	cmd.Env = append(os.Environ(),
		"LINGER_TEST_PREPARE_SIGTERM_HELPER=1",
		"LINGER_TEST_STATE_DIR="+state,
		"LINGER_TEST_BASE_DIR="+base,
		"LINGER_TEST_PYTHON="+python,
		"LINGER_TEST_MODULE_DIR="+module,
	)
	var stdout bytes.Buffer
	cmd.Stdout = &stdout
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	defer func() {
		if cmd.Process != nil {
			_ = cmd.Process.Kill()
		}
	}()

	deadline := time.Now().Add(5 * time.Second)
	for {
		if _, err := os.Stat(startedMarker); err == nil {
			break
		}
		if time.Now().After(deadline) {
			t.Fatalf("download did not start; stdout=%s", stdout.String())
		}
		time.Sleep(20 * time.Millisecond)
	}

	busyCtx, busyCancel := context.WithTimeout(context.Background(), 120*time.Millisecond)
	defer busyCancel()
	if unlock, err := localmodels.AcquireOfflineLifecycleLock(busyCtx, state); err == nil {
		unlock()
		t.Fatal("expected prepare to hold daemon-localmodels.lock while downloading")
	}

	if err := cmd.Process.Signal(syscall.SIGTERM); err != nil {
		t.Fatalf("signal SIGTERM: %v", err)
	}
	done := make(chan error, 1)
	go func() { done <- cmd.Wait() }()
	select {
	case err := <-done:
		if err == nil {
			t.Fatalf("expected non-zero exit after SIGTERM; stdout=%s", stdout.String())
		}
	case <-time.After(5 * time.Second):
		t.Fatalf("prepare did not exit promptly after SIGTERM; stdout=%s", stdout.String())
	}
	if !strings.Contains(stdout.String(), `"code":"CANCELLED"`) {
		t.Fatalf("expected CANCELLED event; stdout=%s", stdout.String())
	}

	freeCtx, freeCancel := context.WithTimeout(context.Background(), 500*time.Millisecond)
	defer freeCancel()
	unlock, err := localmodels.AcquireOfflineLifecycleLock(freeCtx, state)
	if err != nil {
		t.Fatalf("daemon-localmodels.lock remained held after SIGTERM: %v", err)
	}
	unlock()
}

func TestResolveSetupToolHonorsConfigLocalModelsUpdateChannel(t *testing.T) {
	seed := bytes.Repeat([]byte{0x71}, ed25519.SeedSize)
	priv := ed25519.NewKeyFromSeed(seed)
	pub := priv.Public().(ed25519.PublicKey)
	keyID := "setup-cli-channel-key"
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

	bundledSHA := strings.Repeat("1", 64)
	activeSHA := strings.Repeat("2", 64)
	_, bundledPy, bundledMod, _ := createStartupKitFixture(t, toolsRoot, bundledSHA, "0.2.0", strings.Repeat("a", 40))
	activeDir, activePy, activeMod, activeManifestSHA := createStartupKitFixture(t, toolsRoot, activeSHA, "0.2.1-rc.1", strings.Repeat("b", 40))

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

	writeCfg := func(updateChannel string) string {
		t.Helper()
		cfgDir := t.TempDir()
		if err := os.Chmod(cfgDir, 0o700); err != nil {
			t.Fatal(err)
		}
		lmCfg := map[string]any{
			"python":           bundledPy,
			"module_directory": bundledMod,
			"state_directory":  lmState,
			"base_directory":   lmBase,
		}
		if updateChannel != "" {
			lmCfg["update_channel"] = updateChannel
		}
		raw, err := json.Marshal(map[string]any{
			"runner_id":        "runner-setup-ch",
			"display_name":     "Setup Channel Test",
			"gateway":          map[string]any{"url": "wss://gateway.example.com/ws", "token_env": "TEST_GATEWAY_TOKEN"},
			"state_directory":  daemonState,
			"workspace_grants": []any{},
			"local_models":     lmCfg,
		})
		if err != nil {
			t.Fatal(err)
		}
		cfgPath := filepath.Join(cfgDir, "computer.json")
		if err := os.WriteFile(cfgPath, raw, 0o600); err != nil {
			t.Fatal(err)
		}
		return cfgPath
	}

	env := map[string]string{
		"LINGER_APP_VERSION": "0.2.5",
		"TEST_GATEWAY_TOKEN": makeTestGatewayToken("runner-setup-ch"),
	}

	// Default config without update_channel rejects unsolicited next active.json -> bundled.
	var out bytes.Buffer
	defaultPaths := setupCLIPaths{configPath: writeCfg("")}
	code, defaultTool := resolveSetupToolWithKeys(&out, &defaultPaths, env, localmodelsPrepareSchema(), keys)
	if code != 0 || defaultTool.Python != bundledPy {
		t.Fatalf("default config resolved code=%d tool=%+v, want bundled %q", code, defaultTool, bundledPy)
	}

	// Hand-edited computer.json with local_models.update_channel="next" selects active next kit.
	out.Reset()
	nextPaths := setupCLIPaths{configPath: writeCfg(localmodels.KitChannelNext)}
	code, nextTool := resolveSetupToolWithKeys(&out, &nextPaths, env, localmodelsPrepareSchema(), keys)
	if code != 0 || nextTool.Python != activePy || nextTool.ModuleDirectory != activeMod {
		t.Fatalf("next config resolved code=%d tool=%+v, want active (%q, %q)", code, nextTool, activePy, activeMod)
	}
}
