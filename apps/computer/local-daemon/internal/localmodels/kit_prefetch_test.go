package localmodels

import (
	"archive/tar"
	"context"
	"encoding/json"
	"errors"
	"fmt"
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

	wire "github.com/simplexai-labs/linger/contracts-go/runnergateway"
)

type capturedHTTPRequest struct {
	Method   string
	URL      string
	RawQuery string
	Headers  http.Header
}

func makeFakePrefetchRuntime(t *testing.T, rtVersion string, upgradeBehavior string) builtTestV2Runtime {
	t.Helper()
	target := CurrentKitTarget()
	parts := strings.SplitN(target, "-", 2)
	var (
		pythonRel string
		pyBytes   []byte
	)
	if runtime.GOOS == "windows" {
		pythonRel = "python/python.exe"
		pyBytes = buildWindowsPrefetchFakePython(t)
	} else {
		pythonRel = "python/bin/python3"
		script := fmt.Sprintf(`#!/bin/sh
set -eu
MOD="${PYTHONPATH:-}"
STATE="${LOCALMODELS_STATE:-}"
ARGS="$*"
case "$ARGS" in
  *" capabilities "*)
    cat "$MOD/cap.json"
    exit 0
    ;;
  *" kit migrate "*)
    printf '{"migrated":[],"skipped_running":[],"errors":[]}\n'
    exit 0
    ;;
  *" library status "*)
    if [ -n "$STATE" ] && [ -f "$STATE/live_status.json" ]; then
      cat "$STATE/live_status.json"
      exit 0
    fi
    cat "$MOD/status.json"
    exit 0
    ;;
  *" library upgrade "*)
    if [ -n "$STATE" ]; then
      printf '%%s\n' "$ARGS" >> "$STATE/upgrade_calls.log"
    fi
    %s
    printf '{"schema":"localmodels.library-upgrade-event/v1","event":"stage_done","ok":true}\n'
    printf '{"schema":"localmodels.library-upgrade-event/v1","event":"result","ok":true}\n'
    exit 0
    ;;
  *)
    echo "unexpected args: $ARGS" >&2
    exit 2
    ;;
esac
`, upgradeBehavior)
		pyBytes = []byte(script)
	}
	pkg := "@simplexai/localmodels-python-" + target
	runtimeManifest := map[string]any{
		"schemaVersion": 1,
		"kind":          "python-runtime",
		"platform":      parts[0],
		"arch":          parts[1],
		"pythonVersion": "3.12.16",
		"pythonRelease": "20260325",
		"sourceSha256":  strings.Repeat("9", 64),
		"python":        pythonRel,
		"assets": map[string]string{
			pythonRel: sha256HexBytes(pyBytes),
		},
	}
	runtimeJSON, err := json.Marshal(runtimeManifest)
	if err != nil {
		t.Fatal(err)
	}
	manifestSHA := sha256HexBytes(runtimeJSON)
	bootstrap := fmt.Sprintf("%s  runtime.json\n%s  %s\n", manifestSHA, sha256HexBytes(pyBytes), pythonRel)
	archivePath := filepath.Join(t.TempDir(), "prefetch-rt-"+rtVersion+".tgz")
	archiveSHA, archiveSize := writeTarGzFixture(t, archivePath, []tarFixtureEntry{
		{Name: "package/", Typeflag: tar.TypeDir, Mode: 0o755},
		{Name: "package/runtime.json", Body: runtimeJSON, Mode: 0o644},
		{Name: "package/bootstrap.sha256", Body: []byte(bootstrap), Mode: 0o644},
		{Name: "package/" + pythonRel, Body: pyBytes, Mode: 0o755},
	})
	raw, err := os.ReadFile(archivePath)
	if err != nil {
		t.Fatal(err)
	}
	return builtTestV2Runtime{
		pkg:            pkg,
		version:        rtVersion,
		pythonRel:      pythonRel,
		sha256:         archiveSHA,
		bytes:          archiveSize,
		manifestSHA256: manifestSHA,
		archiveBytes:   raw,
		pyBytes:        pyBytes,
	}
}

var (
	winPrefetchPyOnce sync.Once
	winPrefetchPyBin  []byte
	winPrefetchPyErr  error
)

func buildWindowsPrefetchFakePython(t *testing.T) []byte {
	t.Helper()
	winPrefetchPyOnce.Do(func() {
		dir, err := os.MkdirTemp("", "linger-win-prefetchpy-*")
		if err != nil {
			winPrefetchPyErr = err
			return
		}
		defer func() { _ = os.RemoveAll(dir) }()
		src := `package main

import (
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"time"
)

func main() {
	modDir := os.Getenv("PYTHONPATH")
	stateDir := os.Getenv("LOCALMODELS_STATE")
	joined := strings.Join(os.Args[1:], " ")
	switch {
	case strings.Contains(joined, "capabilities"):
		data, _ := os.ReadFile(filepath.Join(modDir, "cap.json"))
		os.Stdout.Write(data)
	case strings.Contains(joined, "kit migrate"):
		fmt.Println("{\"migrated\":[],\"skipped_running\":[],\"errors\":[]}")
	case strings.Contains(joined, "library status"):
		if stateDir != "" {
			if data, err := os.ReadFile(filepath.Join(stateDir, "live_status.json")); err == nil {
				os.Stdout.Write(data)
				return
			}
		}
		data, _ := os.ReadFile(filepath.Join(modDir, "status.json"))
		os.Stdout.Write(data)
	case strings.Contains(joined, "library upgrade"):
		if stateDir != "" {
			f, err := os.OpenFile(filepath.Join(stateDir, "upgrade_calls.log"), os.O_CREATE|os.O_WRONLY|os.O_APPEND, 0o600)
			if err == nil {
				_, _ = f.WriteString(joined + "\n")
				_ = f.Close()
			}
			holdPath := filepath.Join(stateDir, "rollback-stage-hold")
			for {
				if _, err := os.Stat(holdPath); err != nil {
					break
				}
				time.Sleep(50 * time.Millisecond)
			}
		}
		fmt.Println("{\"schema\":\"localmodels.library-upgrade-event/v1\",\"event\":\"stage_done\",\"ok\":true}")
		fmt.Println("{\"schema\":\"localmodels.library-upgrade-event/v1\",\"event\":\"result\",\"ok\":true}")
	default:
		fmt.Fprintln(os.Stderr, "unexpected args:", joined)
		os.Exit(2)
	}
}
`
		srcPath := filepath.Join(dir, "main.go")
		outPath := filepath.Join(dir, "python.exe")
		if err := os.WriteFile(srcPath, []byte(src), 0o600); err != nil {
			winPrefetchPyErr = err
			return
		}
		cmd := exec.Command("go", "build", "-o", outPath, srcPath)
		if out, err := cmd.CombinedOutput(); err != nil {
			winPrefetchPyErr = fmt.Errorf("build windows prefetch fake python: %w: %s", err, string(out))
			return
		}
		winPrefetchPyBin, winPrefetchPyErr = os.ReadFile(outPath)
	})
	if winPrefetchPyErr != nil {
		t.Fatalf("%v", winPrefetchPyErr)
	}
	return winPrefetchPyBin
}

func buildPrefetchV2ThinKit(
	t *testing.T,
	version string,
	commit string,
	rt builtTestV2Runtime,
	engineUpgradeCap string,
	statusJSON string,
) builtTestV2Kit {
	t.Helper()
	npmVer, ok := ToNpmSemver(version)
	if !ok {
		t.Fatalf("invalid version %q", version)
	}
	target := CurrentKitTarget()
	parts := strings.SplitN(target, "-", 2)
	capJSON := []byte(`{"schema":"localmodels.capabilities/v1","compatibility":{"cliContract":"4.0"}}`)
	if statusJSON == "" {
		statusJSON = fmt.Sprintf(
			`{"schema":"localmodels.library-status/v1","tool_version":%q,"observed_at":"2026-12-10T00:00:00Z","host":{"platform":"linux","arch":"x86_64","os_label":"Linux","engine_label":"llama.cpp","ram_total_bytes":17179869184,"disk_free_bytes":10737418240,"gpus":[]},"pools":[],"models":[]}`,
			version,
		)
	}
	statusBytes := []byte(statusJSON)
	sampleSrc := []byte("MOD_VERSION = \"" + version + "\"\n")
	wantMtime := uint32(1_715_000_234)
	samplePyc := buildPEP552Pyc(wantMtime, uint32(len(sampleSrc)))
	pkgJSON, err := json.Marshal(map[string]string{
		"name":    "@simplexai/localmodels-" + target,
		"version": npmVer,
	})
	if err != nil {
		t.Fatal(err)
	}
	assets := map[string]string{
		"modules/cap.json":                                       sha256HexBytes(capJSON),
		"modules/status.json":                                    sha256HexBytes(statusBytes),
		"modules/localmodels/sample.py":                          sha256HexBytes(sampleSrc),
		"modules/localmodels/__pycache__/sample.cpython-312.pyc": sha256HexBytes(samplePyc),
	}
	entries := []tarFixtureEntry{
		{Name: "package/", Typeflag: tar.TypeDir, Mode: 0o755},
		{Name: "package/package.json", Body: pkgJSON, Mode: 0o644},
		{Name: "package/modules/cap.json", Body: capJSON, Mode: 0o644},
		{Name: "package/modules/status.json", Body: statusBytes, Mode: 0o644},
		{Name: "package/modules/localmodels/sample.py", Body: sampleSrc, Mode: 0o644},
		{Name: "package/modules/localmodels/__pycache__/sample.cpython-312.pyc", Body: samplePyc, Mode: 0o644},
	}
	toolManifest := map[string]any{
		"schemaVersion": 2,
		"archiveLayout": SupportedKitArchiveLayoutV2,
		"platform":      parts[0],
		"arch":          parts[1],
		"sourceCommit":  commit,
		"python":        rt.pythonRel,
		"pythonRuntime": map[string]any{
			"package":        rt.pkg,
			"version":        rt.version,
			"sha256":         rt.sha256,
			"bytes":          rt.bytes,
			"manifestSha256": rt.manifestSHA256,
			"python":         rt.pythonRel,
		},
		"moduleDir": "modules",
		"version":   version,
		"assets":    assets,
	}
	if engineUpgradeCap != "" {
		toolManifest["capabilities"] = map[string]any{
			"engineUpgrade": engineUpgradeCap,
		}
	}
	toolJSON, err := json.Marshal(toolManifest)
	if err != nil {
		t.Fatal(err)
	}
	manifestSHA := sha256HexBytes(toolJSON)
	bootstrap := fmt.Sprintf("%s  tool.json\n%s  modules/localmodels/sample.py\n", manifestSHA, sha256HexBytes(sampleSrc))
	entries = append(entries,
		tarFixtureEntry{Name: "package/tool.json", Body: toolJSON, Mode: 0o644},
		tarFixtureEntry{Name: "package/bootstrap.sha256", Body: []byte(bootstrap), Mode: 0o644},
	)
	archivePath := filepath.Join(t.TempDir(), "prefetch-kit-v2-"+version+".tgz")
	archiveSHA, archiveSize := writeTarGzFixture(t, archivePath, entries)
	raw, err := os.ReadFile(archivePath)
	if err != nil {
		t.Fatal(err)
	}
	return builtTestV2Kit{
		version:        version,
		npmVersion:     npmVer,
		commit:         commit,
		sha256:         archiveSHA,
		bytes:          archiveSize,
		manifestSHA256: manifestSHA,
		archiveBytes:   raw,
		runtime:        rt,
		pycSourceMtime: wantMtime,
	}
}

func newFakeInferenceServer(t *testing.T) *httptest.Server {
	t.Helper()
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch r.URL.Path {
		case "/v1/status":
			_, _ = w.Write([]byte(`{"status":"ok","concurrency":{"serving":2}}`))
		case "/props":
			_, _ = w.Write([]byte(`{"total_slots":2}`))
		default:
			_, _ = w.Write([]byte(`{"status":"ok"}`))
		}
	}))
	t.Cleanup(srv.Close)
	return srv
}

func withFakeEndpoint(row map[string]any, serverURL, id string) map[string]any {
	if row["state"] == "loaded" {
		row["endpoint"] = map[string]any{
			"base_url":      serverURL + "/v1",
			"gateway_model": "localmodels-library/" + id,
		}
	}
	return row
}

func setupPhase2LibraryAndUpdater(t *testing.T, toolCapsJSON string, statusDoc map[string]any) (*fakeTool, *Library, *KitUpdater, *atomic.Int32) {
	t.Helper()
	fake := newFakeTool(t)
	if toolCapsJSON != "" {
		if err := os.WriteFile(filepath.Join(fake.tool.ModuleDirectory, "tool.json"), []byte(toolCapsJSON), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	inferenceSrv := newFakeInferenceServer(t)
	if rawModels, ok := statusDoc["models"].([]map[string]any); ok {
		for _, m := range rawModels {
			id, _ := m["id"].(string)
			withFakeEndpoint(m, inferenceSrv.URL, id)
		}
	}
	fake.write("status.json", statusDoc)
	toolCopy := fake.tool
	handle := NewToolHandle(&toolCopy)
	lib := New(Options{
		ToolHandle:     handle,
		Environment:    map[string]string{"LOCALMODELS_FAKE_TOOL": "1"},
		JobDirectory:   t.TempDir(),
		Publish:        func(wire.LocalModelsSnapshot) {},
		RuntimeChanged: func() {},
		CatalogChanged: func() {},
	})
	t.Cleanup(lib.Close)
	lib.Refresh(t.Context())

	var hits atomic.Int32
	ts := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		hits.Add(1)
		http.NotFound(w, r)
	}))
	t.Cleanup(ts.Close)

	toolsRoot := filepath.Join(t.TempDir(), "tools", "localmodels")
	if err := os.MkdirAll(toolsRoot, 0o700); err != nil {
		t.Fatal(err)
	}
	updater := NewKitUpdater(KitUpdaterOptions{
		ToolHandle:         handle,
		BundledTool:        &toolCopy,
		ToolsRoot:          toolsRoot,
		StateDirectory:     fake.state,
		BaseDirectory:      fake.tool.BaseDirectory,
		ComputerID:         "comp-phase2",
		LingerVersion:      "0.2.14",
		DaemonVersion:      "0.80.0",
		Library:            lib,
		HTTPClient:         newRoutedTLSClient(ts),
		DisableNpmFallback: true,
		DisableAutoCheck:   true,
	})
	t.Cleanup(updater.Close)
	return fake, lib, updater, &hits
}

func TestAppUpdatePrefetchGuardsNoOp(t *testing.T) {
	// 1. nil updater is a clean no-op.
	var nilUpdater *KitUpdater
	nilUpdater.TriggerAppUpdatePrefetch(t.Context(), "0.2.15", "desktop_shell")

	var hits atomic.Int32
	ts := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		hits.Add(1)
		http.NotFound(w, r)
	}))
	defer ts.Close()

	env := setupKitUpdaterTestEnv(t, "0.2.2")

	// 2. Dev mode (LINGER_LOCALMODELS_DEV_PYTHON) is a clean no-op.
	devUpdater := NewKitUpdater(KitUpdaterOptions{
		ToolHandle:         env.handle,
		BundledTool:        env.bundled,
		ToolsRoot:          env.toolsRoot,
		StateDirectory:     env.stateDir,
		BaseDirectory:      env.baseDir,
		Environment:        map[string]string{"LINGER_LOCALMODELS_DEV_PYTHON": env.bundled.Python},
		PublicKeys:         env.signer.publicKeys(),
		HTTPClient:         newRoutedTLSClient(ts),
		DisableNpmFallback: true,
		DisableAutoCheck:   true,
	})
	defer devUpdater.Close()
	devUpdater.TriggerAppUpdatePrefetch(t.Context(), "0.2.15", "desktop_shell")

	// 3. Missing installed tool on disk is a clean no-op.
	missingTool := &Tool{
		Python:          filepath.Join(t.TempDir(), "missing-python"),
		ModuleDirectory: env.bundled.ModuleDirectory,
		StateDirectory:  env.stateDir,
		BaseDirectory:   env.baseDir,
	}
	missingUpdater := NewKitUpdater(KitUpdaterOptions{
		ToolHandle:         NewToolHandle(missingTool),
		BundledTool:        missingTool,
		ToolsRoot:          env.toolsRoot,
		StateDirectory:     env.stateDir,
		BaseDirectory:      env.baseDir,
		PublicKeys:         env.signer.publicKeys(),
		HTTPClient:         newRoutedTLSClient(ts),
		DisableNpmFallback: true,
		DisableAutoCheck:   true,
	})
	defer missingUpdater.Close()
	missingUpdater.TriggerAppUpdatePrefetch(t.Context(), "0.2.15", "desktop_shell")

	// 4. Empty/malformed targetAppVersion and pre-canceled ctx are clean no-ops.
	normalUpdater := NewKitUpdater(KitUpdaterOptions{
		ToolHandle:         env.handle,
		BundledTool:        env.bundled,
		ToolsRoot:          env.toolsRoot,
		StateDirectory:     env.stateDir,
		BaseDirectory:      env.baseDir,
		PublicKeys:         env.signer.publicKeys(),
		HTTPClient:         newRoutedTLSClient(ts),
		DisableNpmFallback: true,
		DisableAutoCheck:   true,
	})
	defer normalUpdater.Close()
	normalUpdater.TriggerAppUpdatePrefetch(t.Context(), "   ", "desktop_shell")
	normalUpdater.TriggerAppUpdatePrefetch(t.Context(), "0.2.15\nheader", "desktop_shell")

	canceledCtx, cancel := context.WithCancel(t.Context())
	cancel()
	normalUpdater.TriggerAppUpdatePrefetch(canceledCtx, "0.2.15", "desktop_shell")

	if got := hits.Load(); got != 0 {
		t.Fatalf("expected 0 outbound HTTP calls across guarded no-ops, got %d", got)
	}
}

func TestAppUpdatePrefetchDedupeCooldownAndSingleFlight(t *testing.T) {
	env := setupKitUpdaterTestEnv(t, "0.2.2")

	var (
		clockMu sync.Mutex
		now     = time.Date(2026, 12, 10, 12, 0, 0, 0, time.UTC)
	)
	nowFn := func() time.Time {
		clockMu.Lock()
		defer clockMu.Unlock()
		return now
	}
	advance := func(d time.Duration) {
		clockMu.Lock()
		now = now.Add(d)
		clockMu.Unlock()
	}

	var (
		hits        atomic.Int32
		blockFirst  atomic.Bool
		inFlight    = make(chan struct{}, 1)
		releaseCall = make(chan struct{})
	)
	ts := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		hits.Add(1)
		if blockFirst.CompareAndSwap(true, false) {
			inFlight <- struct{}{}
			<-releaseCall
		}
		http.NotFound(w, r)
	}))
	defer ts.Close()

	updater := NewKitUpdater(KitUpdaterOptions{
		ToolHandle:         env.handle,
		BundledTool:        env.bundled,
		ToolsRoot:          env.toolsRoot,
		StateDirectory:     env.stateDir,
		BaseDirectory:      env.baseDir,
		LingerVersion:      "0.2.14",
		DaemonVersion:      "0.80.0",
		PublicKeys:         env.signer.publicKeys(),
		HTTPClient:         newRoutedTLSClient(ts),
		DisableNpmFallback: true,
		DisableAutoCheck:   true,
		Now:                nowFn,
	})
	defer updater.Close()

	// 1. Single-flight: concurrent trigger while first is in flight is a no-op.
	blockFirst.Store(true)
	firstDone := make(chan struct{})
	go func() {
		defer close(firstDone)
		updater.TriggerAppUpdatePrefetch(t.Context(), "0.2.15", "desktop_shell")
	}()
	<-inFlight
	updater.TriggerAppUpdatePrefetch(t.Context(), "0.2.99", "app_bundle")
	close(releaseCall)
	<-firstDone
	if got := hits.Load(); got != 1 {
		t.Fatalf("hits after single-flight = %d, want 1", got)
	}

	// 2. Cooldown dedupe within 5 minutes for same normalized version (including "v" prefix / whitespace).
	advance(4*time.Minute + 59*time.Second)
	updater.TriggerAppUpdatePrefetch(t.Context(), "0.2.15", "desktop_shell")
	updater.TriggerAppUpdatePrefetch(t.Context(), " v0.2.15 ", "app_bundle")
	if got := hits.Load(); got != 1 {
		t.Fatalf("hits within 5-minute cooldown = %d, want 1", got)
	}

	// 3. Different target version IS allowed immediately within cooldown window.
	updater.TriggerAppUpdatePrefetch(t.Context(), "0.2.16", "app_bundle")
	if got := hits.Load(); got != 2 {
		t.Fatalf("hits after different version = %d, want 2", got)
	}

	// 4. Original version becomes eligible again after the 5-minute cooldown expires.
	advance(2 * time.Second)
	updater.TriggerAppUpdatePrefetch(t.Context(), "0.2.15", "desktop_shell")
	if got := hits.Load(); got != 3 {
		t.Fatalf("hits after cooldown expiry = %d, want 3", got)
	}
}

func TestAppUpdatePrefetchZeroUploadHTTPAuditAndRedirects(t *testing.T) {
	env := setupKitUpdaterTestEnv(t, "0.2.2")
	target := CurrentKitTarget()

	rt := makeFakePrefetchRuntime(t, "3.12.16-r20260325.1a2b3c4d", "")
	kit := buildPrefetchV2ThinKit(t, "0.2.5", strings.Repeat("b", 40), rt, "1.1", "")
	manifestRaw, sig := signV2KitManifestForArchive(t, env.signer, KitChannelStable, 42, kit, func(doc map[string]any) {
		doc["compatibility"].(map[string]any)["minLingerVersion"] = "0.2.10"
		doc["compatibility"].(map[string]any)["minDaemonVersion"] = "0.70.0"
	})

	const canaryTargetVersion = "9.88.77-canary"
	const canarySource = "desktop_shell"

	var (
		mu       sync.Mutex
		captured []capturedHTTPRequest
	)
	ts := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		captured = append(captured, capturedHTTPRequest{
			Method:   r.Method,
			URL:      r.URL.String(),
			RawQuery: r.URL.RawQuery,
			Headers:  r.Header.Clone(),
		})
		mu.Unlock()

		switch r.URL.Path {
		case "/cli/localmodels/channels/v4/stable/manifest.json":
			// Issue a 302 redirect with Set-Cookie to verify Jar: nil and
			// redirect header stripping (Referer, Cookie, Authorization, X-Forwarded-For).
			w.Header().Set("Set-Cookie", "tracker=should-never-echo; Path=/")
			w.Header().Set("Location", "https://releases.heylinger.com/redirected/v4/stable/manifest.json")
			w.WriteHeader(http.StatusFound)
		case "/redirected/v4/stable/manifest.json":
			_, _ = w.Write(manifestRaw)
		case "/cli/localmodels/channels/v4/stable/manifest.json.sig":
			_, _ = w.Write([]byte(sig))
		case "/cli/localmodels/python/" + rt.version + "/" + target + ".tgz":
			w.Header().Set("Location", "https://releases.heylinger.com/cdn/python.tgz")
			w.WriteHeader(http.StatusFound)
		case "/cdn/python.tgz":
			_, _ = w.Write(rt.archiveBytes)
		case "/cli/localmodels/" + kit.version + "/" + target + ".tgz":
			w.Header().Set("Location", "https://releases.heylinger.com/cdn/kit.tgz")
			w.WriteHeader(http.StatusFound)
		case "/cdn/kit.tgz":
			_, _ = w.Write(kit.archiveBytes)
		default:
			http.NotFound(w, r)
		}
	}))
	defer ts.Close()

	updater := NewKitUpdater(KitUpdaterOptions{
		ToolHandle:         env.handle,
		BundledTool:        env.bundled,
		ToolsRoot:          env.toolsRoot,
		StateDirectory:     env.stateDir,
		BaseDirectory:      env.baseDir,
		ComputerID:         "comp-audit",
		LingerVersion:      "0.2.14",
		DaemonVersion:      "0.80.0",
		PublicKeys:         env.signer.publicKeys(),
		HTTPClient:         newRoutedTLSClient(ts),
		DisableNpmFallback: true,
		DisableAutoCheck:   true,
	})
	defer updater.Close()

	updater.TriggerAppUpdatePrefetch(t.Context(), canaryTargetVersion, canarySource)

	if gotVer := env.handle.Current().VersionFromDisk(); gotVer != "0.2.5" {
		t.Fatalf("expected active kit 0.2.5 after redirect prefetch, got %q", gotVer)
	}

	mu.Lock()
	reqs := append([]capturedHTTPRequest(nil), captured...)
	mu.Unlock()
	if len(reqs) < 6 {
		t.Fatalf("expected redirected manifest/sig/runtime/kit requests, got %d: %+v", len(reqs), reqs)
	}
	for i, req := range reqs {
		if req.Method != http.MethodGet {
			t.Fatalf("req[%d] method = %q, want GET", i, req.Method)
		}
		if req.RawQuery != "" {
			t.Fatalf("req[%d] unexpected query string %q on %s", i, req.RawQuery, req.URL)
		}
		if ua := req.Headers.Get("User-Agent"); ua != kitUpdaterUserAgent {
			t.Fatalf("req[%d] User-Agent = %q, want %q", i, ua, kitUpdaterUserAgent)
		}
		for _, forbidden := range []string{"Cookie", "Referer", "Authorization", "X-Forwarded-For"} {
			if val := req.Headers.Get(forbidden); val != "" {
				t.Fatalf("req[%d] (%s) leaked forbidden header %s=%q", i, req.URL, forbidden, val)
			}
		}
		if strings.Contains(req.URL, canaryTargetVersion) || strings.Contains(req.URL, canarySource) {
			t.Fatalf("req[%d] URL leaked local metadata: %q", i, req.URL)
		}
		for name, values := range req.Headers {
			joined := name + ":" + strings.Join(values, ",")
			if strings.Contains(joined, canaryTargetVersion) || strings.Contains(joined, canarySource) {
				t.Fatalf("req[%d] header leaked local metadata: %q", i, joined)
			}
		}
	}

	// Verify production newKitHTTPClientWithDialDeps directly has Jar == nil
	// and strips sensitive headers on redirects.
	prodClient := newKitHTTPClient(nil)
	if prodClient.Jar != nil {
		t.Fatal("expected production kit HTTP client Jar to be nil")
	}
	redirectReq, err := http.NewRequest(http.MethodGet, "https://releases.heylinger.com/redirected", nil)
	if err != nil {
		t.Fatal(err)
	}
	redirectReq.Header.Set("Referer", "https://releases.heylinger.com/source")
	redirectReq.Header.Set("Cookie", "sid=123")
	redirectReq.Header.Set("Authorization", "Bearer secret")
	redirectReq.Header.Set("X-Forwarded-For", "10.0.0.1")
	prevReq, _ := http.NewRequest(http.MethodGet, "https://releases.heylinger.com/source", nil)
	if err := prodClient.CheckRedirect(redirectReq, []*http.Request{prevReq}); err != nil {
		t.Fatalf("prodClient.CheckRedirect unexpected error: %v", err)
	}
	for _, forbidden := range []string{"Cookie", "Referer", "Authorization", "X-Forwarded-For"} {
		if val := redirectReq.Header.Get(forbidden); val != "" {
			t.Fatalf("prodClient.CheckRedirect kept header %s=%q", forbidden, val)
		}
	}
	if ua := redirectReq.Header.Get("User-Agent"); ua != kitUpdaterUserAgent {
		t.Fatalf("prodClient.CheckRedirect User-Agent = %q, want %q", ua, kitUpdaterUserAgent)
	}
}

func TestAppUpdatePrefetchRejectsPrereleaseNonStableAndV1Kits(t *testing.T) {
	cases := []struct {
		name      string
		buildFeed func(t *testing.T, env *kitUpdaterTestEnv) (manifestRaw []byte, sig string)
	}{
		{
			name: "rejects_prerelease_version_on_stable_track",
			buildFeed: func(t *testing.T, env *kitUpdaterTestEnv) ([]byte, string) {
				rt := makeFakePrefetchRuntime(t, "3.12.16-r20260325.1a2b3c4d", "")
				kit := buildPrefetchV2ThinKit(t, "0.2.5rc1", strings.Repeat("c", 40), rt, "1.1", "")
				return signV2KitManifestForArchive(t, env.signer, KitChannelStable, 50, kit, func(doc map[string]any) {
					doc["compatibility"].(map[string]any)["minLingerVersion"] = "0.2.10"
					doc["compatibility"].(map[string]any)["minDaemonVersion"] = "0.70.0"
				})
			},
		},
		{
			name: "rejects_next_channel_manifest",
			buildFeed: func(t *testing.T, env *kitUpdaterTestEnv) ([]byte, string) {
				rt := makeFakePrefetchRuntime(t, "3.12.16-r20260325.1a2b3c4d", "")
				kit := buildPrefetchV2ThinKit(t, "0.2.5", strings.Repeat("d", 40), rt, "1.1", "")
				return signV2KitManifestForArchive(t, env.signer, KitChannelNext, 51, kit, func(doc map[string]any) {
					doc["compatibility"].(map[string]any)["minLingerVersion"] = "0.2.10"
					doc["compatibility"].(map[string]any)["minDaemonVersion"] = "0.70.0"
				})
			},
		},
		{
			name: "rejects_monolithic_v1_archive_layout",
			buildFeed: func(t *testing.T, env *kitUpdaterTestEnv) ([]byte, string) {
				arch := buildRunnableKitArchive(t, "0.2.5", strings.Repeat("e", 40), fakeKitPythonConfig{})
				return signKitManifestForArchive(t, env.signer, KitChannelStable, 52, arch, nil, func(doc map[string]any) {
					doc["compatibility"].(map[string]any)["minLingerVersion"] = "0.2.10"
					doc["compatibility"].(map[string]any)["minDaemonVersion"] = "0.70.0"
				})
			},
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			// Use a prerelease baseline so adaptive channel gating alone would
			// allow prereleases; app-update prefetch must still strictly reject them.
			env := setupKitUpdaterTestEnv(t, "0.2.0rc1")
			manifestRaw, sig := tc.buildFeed(t, env)

			var (
				mu            sync.Mutex
				paths         []string
				downloadCount atomic.Int32
			)
			ts := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				mu.Lock()
				paths = append(paths, r.URL.Path)
				mu.Unlock()
				switch r.URL.Path {
				case "/cli/localmodels/channels/v4/stable/manifest.json":
					_, _ = w.Write(manifestRaw)
				case "/cli/localmodels/channels/v4/stable/manifest.json.sig":
					_, _ = w.Write([]byte(sig))
				default:
					if strings.HasSuffix(r.URL.Path, ".tgz") {
						downloadCount.Add(1)
					}
					http.NotFound(w, r)
				}
			}))
			defer ts.Close()

			updater := NewKitUpdater(KitUpdaterOptions{
				ToolHandle:         env.handle,
				BundledTool:        env.bundled,
				ToolsRoot:          env.toolsRoot,
				StateDirectory:     env.stateDir,
				BaseDirectory:      env.baseDir,
				ComputerID:         "comp-reject",
				LingerVersion:      "0.2.14",
				DaemonVersion:      "0.80.0",
				PublicKeys:         env.signer.publicKeys(),
				HTTPClient:         newRoutedTLSClient(ts),
				DisableNpmFallback: true,
				DisableAutoCheck:   true,
			})
			defer updater.Close()

			updater.TriggerAppUpdatePrefetch(t.Context(), "0.2.15", "desktop_shell")

			if gotVer := env.handle.Current().VersionFromDisk(); gotVer != "0.2.0rc1" {
				t.Fatalf("kit unexpectedly changed to %q", gotVer)
			}
			if downloadCount.Load() != 0 {
				t.Fatalf("expected 0 archive downloads, got %d", downloadCount.Load())
			}
			mu.Lock()
			defer mu.Unlock()
			for _, p := range paths {
				if strings.Contains(p, "/next/") || p == "/cli/localmodels/channels/stable/manifest.json" {
					t.Fatalf("unexpected non-v4-stable feed request: %s", p)
				}
			}
		})
	}
}

func TestAppUpdatePrefetchMinLingerVersionIncompatibleSkipsCleanly(t *testing.T) {
	fake := newFakeTool(t)
	writeEngineUpgradeCapableKit(t, fake)
	fake.write("status.json", status(modelWithEngineUpdate(testModel, "idle", true, "")))
	toolCopy := fake.tool
	handle := NewToolHandle(&toolCopy)
	lib := New(Options{
		ToolHandle:     handle,
		Environment:    map[string]string{"LOCALMODELS_FAKE_TOOL": "1"},
		JobDirectory:   t.TempDir(),
		Publish:        func(wire.LocalModelsSnapshot) {},
		RuntimeChanged: func() {},
		CatalogChanged: func() {},
	})
	defer lib.Close()
	lib.Refresh(t.Context())

	signer := newTestKitSigner(t, DefaultKitPublicKeyID, 0x33)
	rt := makeFakePrefetchRuntime(t, "3.12.16-r20260325.1a2b3c4d", "")
	kit := buildPrefetchV2ThinKit(t, "0.3.0", strings.Repeat("f", 40), rt, "1.1", "")
	manifestRaw, sig := signV2KitManifestForArchive(t, signer, KitChannelStable, 60, kit, func(doc map[string]any) {
		doc["compatibility"].(map[string]any)["minLingerVersion"] = "0.3.0"
		doc["compatibility"].(map[string]any)["minDaemonVersion"] = "0.70.0"
	})

	var downloadCount atomic.Int32
	ts := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/cli/localmodels/channels/v4/stable/manifest.json":
			_, _ = w.Write(manifestRaw)
		case "/cli/localmodels/channels/v4/stable/manifest.json.sig":
			_, _ = w.Write([]byte(sig))
		default:
			if strings.HasSuffix(r.URL.Path, ".tgz") {
				downloadCount.Add(1)
			}
			http.NotFound(w, r)
		}
	}))
	defer ts.Close()

	toolsRoot := filepath.Join(t.TempDir(), "tools", "localmodels")
	if err := os.MkdirAll(toolsRoot, 0o700); err != nil {
		t.Fatal(err)
	}
	updater := NewKitUpdater(KitUpdaterOptions{
		ToolHandle:         handle,
		BundledTool:        &toolCopy,
		ToolsRoot:          toolsRoot,
		StateDirectory:     fake.state,
		BaseDirectory:      fake.tool.BaseDirectory,
		ComputerID:         "comp-incompat",
		LingerVersion:      "0.2.14",
		DaemonVersion:      "0.80.0",
		Library:            lib,
		PublicKeys:         signer.publicKeys(),
		HTTPClient:         newRoutedTLSClient(ts),
		DisableNpmFallback: true,
		DisableAutoCheck:   true,
	})
	defer updater.Close()

	updater.TriggerAppUpdatePrefetch(t.Context(), "0.3.0", "desktop_shell")

	if downloadCount.Load() != 0 {
		t.Fatalf("incompatible manifest must not download archives, got %d", downloadCount.Load())
	}
	if handle.ActiveOrigin() != KitOriginBundled {
		t.Fatalf("expected active origin to stay bundled, got %q", handle.ActiveOrigin())
	}
	if calls := strings.Join(fake.calls(), "\n"); strings.Contains(calls, "upgrade") {
		t.Fatalf("Phase 2 must be skipped when Phase 1 stops on incompatible minLingerVersion; calls:\n%s", calls)
	}
}

func TestAppUpdatePrefetchDoesNotInterruptActiveInferenceLease(t *testing.T) {
	env := setupKitUpdaterTestEnv(t, "0.2.2")
	target := CurrentKitTarget()

	inferenceSrv := newFakeInferenceServer(t)
	loadedRow := withFakeEndpoint(modelWithEngineUpdate(testModel, "loaded", true, ""), inferenceSrv.URL, testModel)
	loadedRow["pi_model"] = testPiModel
	statusDoc := status(loadedRow)
	statusDoc["tool_version"] = "0.2.5"
	liveStatusBytes, err := json.Marshal(statusDoc)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(env.stateDir, "live_status.json"), liveStatusBytes, 0o600); err != nil {
		t.Fatal(err)
	}

	rt := makeFakePrefetchRuntime(t, "3.12.16-r20260325.1a2b3c4d", "")
	kit := buildPrefetchV2ThinKit(t, "0.2.5", strings.Repeat("1", 40), rt, "1.1", string(liveStatusBytes))
	manifestRaw, sig := signV2KitManifestForArchive(t, env.signer, KitChannelStable, 70, kit, func(doc map[string]any) {
		doc["compatibility"].(map[string]any)["minLingerVersion"] = "0.2.10"
		doc["compatibility"].(map[string]any)["minDaemonVersion"] = "0.70.0"
	})

	ts := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/cli/localmodels/channels/v4/stable/manifest.json":
			_, _ = w.Write(manifestRaw)
		case "/cli/localmodels/channels/v4/stable/manifest.json.sig":
			_, _ = w.Write([]byte(sig))
		case "/cli/localmodels/python/" + rt.version + "/" + target + ".tgz":
			_, _ = w.Write(rt.archiveBytes)
		case "/cli/localmodels/" + kit.version + "/" + target + ".tgz":
			_, _ = w.Write(kit.archiveBytes)
		default:
			http.NotFound(w, r)
		}
	}))
	defer ts.Close()

	lib := New(Options{
		ToolHandle:     env.handle,
		JobDirectory:   t.TempDir(),
		Publish:        func(wire.LocalModelsSnapshot) {},
		RuntimeChanged: func() {},
		CatalogChanged: func() {},
	})
	defer lib.Close()

	// Seed initial loaded snapshot and hold an active inference lease (chat turn in flight).
	initialSnap, err := mapStatus(liveStatusBytes, time.Now())
	if err != nil {
		t.Fatal(err)
	}
	initialSnap.ToolVersion = "0.2.2"
	lib.commit(initialSnap, true)

	releaseLease := lib.AcquireUse(testPiModel)
	defer releaseLease()

	lib.mu.Lock()
	leasesBefore := lib.activity[testModel].activeLeases
	lib.mu.Unlock()
	if leasesBefore != 1 {
		t.Fatalf("expected activeLeases == 1 before prefetch, got %d", leasesBefore)
	}

	updater := NewKitUpdater(KitUpdaterOptions{
		ToolHandle:         env.handle,
		BundledTool:        env.bundled,
		ToolsRoot:          env.toolsRoot,
		StateDirectory:     env.stateDir,
		BaseDirectory:      env.baseDir,
		ComputerID:         "comp-lease",
		LingerVersion:      "0.2.14",
		DaemonVersion:      "0.80.0",
		Library:            lib,
		PublicKeys:         env.signer.publicKeys(),
		HTTPClient:         newRoutedTLSClient(ts),
		DisableNpmFallback: true,
		DisableAutoCheck:   true,
	})
	defer updater.Close()

	updater.TriggerAppUpdatePrefetch(t.Context(), "0.2.15", "desktop_shell")

	// Phase 1 hot-swapped to 0.2.5 while activeLeases remained 1.
	if gotVer := env.handle.Current().VersionFromDisk(); gotVer != "0.2.5" {
		t.Fatalf("expected active kit 0.2.5, got %q", gotVer)
	}
	// Phase 2 staged the drifted loaded model via --stage-only without restarting it.
	upgradeLogBytes, err := os.ReadFile(filepath.Join(env.stateDir, "upgrade_calls.log"))
	if err != nil {
		t.Fatalf("expected Phase 2 upgrade_calls.log: %v", err)
	}
	upgradeLog := string(upgradeLogBytes)
	if !strings.Contains(upgradeLog, "library upgrade --model "+testModel+" --stage-only") {
		t.Fatalf("expected --stage-only call for %s, got:\n%s", testModel, upgradeLog)
	}

	// Active inference lease is intact and model remains loaded with zero notices/overlays.
	lib.mu.Lock()
	leasesAfter := lib.activity[testModel].activeLeases
	pendingCount := len(lib.pendingEngineUpgrades)
	overlayCount := len(lib.engineUpgrades)
	noticeCount := len(lib.engineUpgradeNotices)
	lib.mu.Unlock()
	if leasesAfter != 1 {
		t.Fatalf("activeLeases disturbed during prefetch: got %d, want 1", leasesAfter)
	}
	if pendingCount != 0 || overlayCount != 0 || noticeCount != 0 {
		t.Fatalf("prefetch mutated upgrade overlays/notices: pending=%d overlays=%d notices=%d", pendingCount, overlayCount, noticeCount)
	}
	snap := lib.Snapshot()
	if row := modelState(*snap, testModel); row == nil || row.State != "loaded" {
		t.Fatalf("expected model to stay loaded, got %+v", row)
	}
}

func TestAppUpdatePrefetchPhase2SequentialAlreadyStagedAndSkips(t *testing.T) {
	alreadyStaged := modelWithEngineUpdate("model-staged:Q4", "idle", true, "")
	alreadyStaged["engine_update"].(map[string]any)["download_bytes"] = 0
	alreadyStaged["engine_update"].(map[string]any)["disk_delta_bytes"] = 0

	needsDiskDelta := modelWithEngineUpdate("model-first:Q4", "idle", true, "")
	needsDiskDelta["engine_update"].(map[string]any)["download_bytes"] = 0
	needsDiskDelta["engine_update"].(map[string]any)["disk_delta_bytes"] = 4096

	secondDrifted := modelWithEngineUpdate("model-second:Q4", "loaded", true, "")
	blocked := modelWithEngineUpdate("model-blocked:Q4", "idle", false, "insufficient_disk")
	absent := model("model-absent:Q4", "absent")

	statusDoc := status(alreadyStaged, needsDiskDelta, secondDrifted, blocked, absent)
	fake, _, updater, _ := setupPhase2LibraryAndUpdater(
		t,
		`{"schemaVersion":1,"version":"0.2.2","compatibility":{"cliContract":"4.0"},"capabilities":{"engineUpgrade":"1.1"}}`,
		statusDoc,
	)
	updater.prefetch.goos = "linux"

	// Make each --stage-only call take a short delay so any concurrent overlap
	// would show >1 active jobs in fake.state/jobs.
	fake.script("upgrade-stage", fakeScript{
		Lines: []fakeLine{
			{Line: json.RawMessage(`{"schema":"localmodels.library-upgrade-event/v1","event":"stage_start","total_bytes":1024}`), DelayMS: 30},
			{Line: json.RawMessage(`{"schema":"localmodels.library-upgrade-event/v1","event":"stage_done","ok":true}`)},
			{Line: json.RawMessage(`{"schema":"localmodels.library-upgrade-event/v1","event":"result","ok":true}`)},
		},
	})

	// Observe max concurrent fake jobs while Phase 2 runs.
	done := make(chan struct{})
	var maxConcurrent atomic.Int32
	go func() {
		defer close(done)
		updater.TriggerAppUpdatePrefetch(t.Context(), "0.2.15", "app_bundle")
	}()
	for {
		select {
		case <-done:
			goto finished
		default:
			entries, _ := os.ReadDir(filepath.Join(fake.state, "jobs"))
			if n := int32(len(entries)); n > maxConcurrent.Load() {
				maxConcurrent.Store(n)
			}
			time.Sleep(5 * time.Millisecond)
		}
	}
finished:

	if got := maxConcurrent.Load(); got > 1 {
		t.Fatalf("expected strictly sequential 1-at-a-time staging, saw %d concurrent jobs", got)
	}

	calls := strings.Join(fake.calls(), "\n")
	var upgradeCalls []string
	for _, line := range strings.Split(strings.TrimSpace(calls), "\n") {
		if strings.HasPrefix(line, "upgrade ") {
			upgradeCalls = append(upgradeCalls, line)
		}
	}
	if len(upgradeCalls) != 2 {
		t.Fatalf("expected exactly 2 sequential upgrade --stage-only calls, got %d:\n%s", len(upgradeCalls), calls)
	}
	if !strings.Contains(upgradeCalls[0], "--model model-first:Q4 --stage-only") {
		t.Fatalf("first call = %q, want model-first:Q4 --stage-only", upgradeCalls[0])
	}
	if !strings.Contains(upgradeCalls[1], "--model model-second:Q4 --stage-only") {
		t.Fatalf("second call = %q, want model-second:Q4 --stage-only", upgradeCalls[1])
	}
	if strings.Contains(calls, "model-staged:Q4") {
		t.Fatalf("already-staged model (download_bytes==0 && disk_delta_bytes==0) must be skipped:\n%s", calls)
	}
	if strings.Contains(calls, "model-blocked:Q4") || strings.Contains(calls, "model-absent:Q4") {
		t.Fatalf("blocked/absent models must be skipped:\n%s", calls)
	}
}

func TestAppUpdatePrefetchWindowsPolyStrataLiveVenvGuard(t *testing.T) {
	cases := []struct {
		name         string
		goos         string
		engineCap    string
		models       []map[string]any
		wantStaged   []string
		wantDeferred []string
	}{
		{
			name:      "windows_engineUpgrade_1_0_with_loaded_polystrata_defers_all_polystrata_stages_llamacpp",
			goos:      "windows",
			engineCap: "1.0",
			models: func() []map[string]any {
				loadedPoly := modelWithEngineUpdate("poly-loaded:Q4", "loaded", true, "")
				loadedPoly["engine"] = "polystrata"
				loadedStrataPoly := modelWithEngineUpdate("strata-poly-loaded:Q4", "loaded", true, "")
				loadedStrataPoly["engine"] = "strata-poly"
				idlePoly := modelWithEngineUpdate("poly-idle:Q4", "idle", true, "")
				idlePoly["engine"] = "polystrata"
				loadedLlama := modelWithEngineUpdate("llama-loaded:Q4", "loaded", true, "")
				loadedLlama["engine"] = "llama.cpp"
				loadedLlama["engine_label"] = "llama.cpp b5100 · CUDA"
				return []map[string]any{loadedPoly, loadedStrataPoly, idlePoly, loadedLlama}
			}(),
			wantStaged:   []string{"llama-loaded:Q4"},
			wantDeferred: []string{"poly-loaded:Q4", "strata-poly-loaded:Q4", "poly-idle:Q4"},
		},
		{
			name:      "windows_engineUpgrade_1_0_with_loaded_strata_defers_all_polystrata_and_strata_stages_llamacpp",
			goos:      "windows",
			engineCap: "1.0",
			models: func() []map[string]any {
				loadedStrata := modelWithEngineUpdate("strata-loaded:Q4", "loaded", true, "")
				loadedStrata["engine"] = "strata"
				idlePoly := modelWithEngineUpdate("poly-idle-with-strata:Q4", "idle", true, "")
				idlePoly["engine"] = "polystrata"
				loadedLlama := modelWithEngineUpdate("llama-loaded-with-strata:Q4", "loaded", true, "")
				loadedLlama["engine"] = "llama.cpp"
				return []map[string]any{loadedStrata, idlePoly, loadedLlama}
			}(),
			wantStaged:   []string{"llama-loaded-with-strata:Q4"},
			wantDeferred: []string{"strata-loaded:Q4", "poly-idle-with-strata:Q4"},
		},
		{
			name:      "windows_engineUpgrade_1_0_with_zero_loaded_polystrata_stages_idle_polystrata",
			goos:      "windows",
			engineCap: "1.0",
			models: func() []map[string]any {
				idlePoly := modelWithEngineUpdate("poly-idle-only:Q4", "idle", true, "")
				idlePoly["engine"] = "polystrata"
				loadedLlama := modelWithEngineUpdate("llama-loaded-only:Q4", "loaded", true, "")
				loadedLlama["engine"] = "llama.cpp"
				return []map[string]any{idlePoly, loadedLlama}
			}(),
			wantStaged: []string{"poly-idle-only:Q4", "llama-loaded-only:Q4"},
		},
		{
			name:      "windows_engineUpgrade_1_1_stages_loaded_and_idle_polystrata",
			goos:      "windows",
			engineCap: "1.1",
			models: func() []map[string]any {
				loadedPoly := modelWithEngineUpdate("poly-loaded-v11:Q4", "loaded", true, "")
				loadedPoly["engine"] = "polystrata"
				idlePoly := modelWithEngineUpdate("poly-idle-v11:Q4", "idle", true, "")
				idlePoly["engine"] = "polystrata"
				return []map[string]any{loadedPoly, idlePoly}
			}(),
			wantStaged: []string{"poly-loaded-v11:Q4", "poly-idle-v11:Q4"},
		},
		{
			name:      "linux_engineUpgrade_1_0_stages_loaded_polystrata",
			goos:      "linux",
			engineCap: "1.0",
			models: func() []map[string]any {
				loadedPoly := modelWithEngineUpdate("poly-loaded-linux:Q4", "loaded", true, "")
				loadedPoly["engine"] = "polystrata"
				return []map[string]any{loadedPoly}
			}(),
			wantStaged: []string{"poly-loaded-linux:Q4"},
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			capsJSON := fmt.Sprintf(`{"schemaVersion":1,"version":"0.2.2","compatibility":{"cliContract":"3.2"},"capabilities":{"engineUpgrade":%q}}`, tc.engineCap)
			fake, _, updater, _ := setupPhase2LibraryAndUpdater(t, capsJSON, status(tc.models...))
			updater.prefetch.goos = tc.goos
			fake.script("upgrade-stage", fakeScript{
				Lines: []fakeLine{
					{Line: json.RawMessage(`{"schema":"localmodels.library-upgrade-event/v1","event":"stage_done","ok":true}`)},
					{Line: json.RawMessage(`{"schema":"localmodels.library-upgrade-event/v1","event":"result","ok":true}`)},
				},
			})

			updater.TriggerAppUpdatePrefetch(t.Context(), "0.2.15", "desktop_shell")

			calls := strings.Join(fake.calls(), "\n")
			for _, id := range tc.wantStaged {
				if !strings.Contains(calls, "upgrade --model "+id+" --stage-only") {
					t.Fatalf("expected %s to be staged; calls:\n%s", id, calls)
				}
			}
			for _, id := range tc.wantDeferred {
				if strings.Contains(calls, "upgrade --model "+id+" --stage-only") {
					t.Fatalf("expected %s to be deferred on %s with engineUpgrade %s; calls:\n%s", id, tc.goos, tc.engineCap, calls)
				}
			}
		})
	}
}

func TestAppUpdatePrefetchPhase2FailureAndBusyDoNotSetFailureBanners(t *testing.T) {
	firstModel := modelWithEngineUpdate("model-fail:Q4", "idle", true, "")
	secondModel := modelWithEngineUpdate("model-busy:Q4", "idle", true, "")
	fake, lib, updater, _ := setupPhase2LibraryAndUpdater(
		t,
		`{"schemaVersion":1,"version":"0.2.2","compatibility":{"cliContract":"4.0"},"capabilities":{"engineUpgrade":"1.1"}}`,
		status(firstModel, secondModel),
	)
	updater.prefetch.goos = "linux"

	// Return a failure / BUSY error from --stage-only.
	fake.script("upgrade-stage", fakeScript{
		Lines: []fakeLine{
			{Line: json.RawMessage(`{"schema":"localmodels.library-upgrade-event/v1","event":"error","code":"DOWNLOAD_FAILED","detail":"mirror timeout"}`)},
		},
		Exit: 1,
	})

	updater.TriggerAppUpdatePrefetch(t.Context(), "0.2.15", "desktop_shell")

	lib.mu.Lock()
	notices := len(lib.engineUpgradeNotices)
	causes := len(lib.causes)
	overlays := len(lib.engineUpgrades)
	lib.mu.Unlock()
	if notices != 0 || causes != 0 || overlays != 0 {
		t.Fatalf("background stage failure must not pollute user-visible banners: notices=%d causes=%d overlays=%d", notices, causes, overlays)
	}
	snap := lib.Snapshot()
	for _, id := range []string{"model-fail:Q4", "model-busy:Q4"} {
		row := modelState(*snap, id)
		if row == nil || row.EngineUpdate == nil {
			t.Fatalf("missing row for %s", id)
		}
		if row.EngineUpdate.UpgradeState != "" || row.EngineUpdate.Error != nil {
			t.Fatalf("unexpected user-visible error overlay on %s: %+v", id, row.EngineUpdate)
		}
	}

	// Also verify BUSY / MODEL_BUSY refusal yields cleanly with no error overlay.
	fake.script("upgrade-stage", fakeScript{
		Lines: []fakeLine{
			{Line: json.RawMessage(`{"schema":"localmodels.library-upgrade-event/v1","event":"error","code":"MODEL_BUSY","detail":"another job holds lock"}`)},
		},
		Exit: 1,
	})
	updater.TriggerAppUpdatePrefetch(t.Context(), "0.2.16", "app_bundle")

	lib.mu.Lock()
	noticesAfterBusy := len(lib.engineUpgradeNotices)
	causesAfterBusy := len(lib.causes)
	overlaysAfterBusy := len(lib.engineUpgrades)
	lib.mu.Unlock()
	if noticesAfterBusy != 0 || causesAfterBusy != 0 || overlaysAfterBusy != 0 {
		t.Fatalf("BUSY refusal must not pollute user-visible banners: notices=%d causes=%d overlays=%d", noticesAfterBusy, causesAfterBusy, overlaysAfterBusy)
	}
}

func TestAppUpdatePrefetchPhase2CancelsCleanlyOnContextCancel(t *testing.T) {
	m1 := modelWithEngineUpdate("model-slow-1:Q4", "idle", true, "")
	m2 := modelWithEngineUpdate("model-slow-2:Q4", "idle", true, "")
	fake, lib, updater, _ := setupPhase2LibraryAndUpdater(
		t,
		`{"schemaVersion":1,"version":"0.2.2","compatibility":{"cliContract":"4.0"},"capabilities":{"engineUpgrade":"1.1"}}`,
		status(m1, m2),
	)
	updater.prefetch.goos = "linux"

	// Gate the first --stage-only job so it stays running until ctx cancels.
	gatePath := filepath.Join(fake.state, "stage-hold")
	if err := os.WriteFile(gatePath, []byte("hold"), 0o600); err != nil {
		t.Fatal(err)
	}
	fake.script("upgrade-stage", fakeScript{
		Lines: []fakeLine{
			{Line: json.RawMessage(`{"schema":"localmodels.library-upgrade-event/v1","event":"stage_start","total_bytes":100}`), WaitFile: "stage-hold"},
			{Line: json.RawMessage(`{"schema":"localmodels.library-upgrade-event/v1","event":"result","ok":true}`)},
		},
	})

	ctx, cancel := context.WithCancel(t.Context())
	done := make(chan struct{})
	go func() {
		defer close(done)
		updater.TriggerAppUpdatePrefetch(ctx, "0.2.15", "desktop_shell")
	}()

	// Wait until the first --stage-only subprocess actually starts.
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		if strings.Contains(strings.Join(fake.calls(), "\n"), "upgrade --model model-slow-1:Q4 --stage-only") {
			break
		}
		time.Sleep(10 * time.Millisecond)
	}
	if !strings.Contains(strings.Join(fake.calls(), "\n"), "upgrade --model model-slow-1:Q4 --stage-only") {
		t.Fatal("first --stage-only subprocess did not start in time")
	}

	cancel()
	select {
	case <-done:
	case <-time.After(5 * time.Second):
		_ = os.Remove(gatePath)
		t.Fatal("TriggerAppUpdatePrefetch did not terminate promptly on ctx cancel")
	}
	_ = os.Remove(gatePath)

	// Second model must never have been started after cancellation.
	if calls := strings.Join(fake.calls(), "\n"); strings.Contains(calls, "model-slow-2:Q4") {
		t.Fatalf("second model started after cancellation:\n%s", calls)
	}
	if active := lib.ActiveJobCount(); active != 0 {
		t.Fatalf("expected ActiveJobCount == 0 after cancellation, got %d", active)
	}
}

func TestAppUpdatePrefetchPhase2YieldsToUserEngineUpgrade(t *testing.T) {
	m1 := modelWithEngineUpdate("model-yield:Q4", "idle", true, "")
	fake, lib, updater, _ := setupPhase2LibraryAndUpdater(
		t,
		`{"schemaVersion":1,"version":"0.2.2","compatibility":{"cliContract":"4.0"},"capabilities":{"engineUpgrade":"1.1"}}`,
		status(m1),
	)
	updater.prefetch.goos = "linux"

	gatePath := filepath.Join(fake.state, "stage-hold")
	if err := os.WriteFile(gatePath, []byte("hold"), 0o600); err != nil {
		t.Fatal(err)
	}
	fake.script("upgrade-stage", fakeScript{
		Lines: []fakeLine{
			{Line: json.RawMessage(`{"schema":"localmodels.library-upgrade-event/v1","event":"stage_start","total_bytes":100}`), WaitFile: "stage-hold"},
			{Line: json.RawMessage(`{"schema":"localmodels.library-upgrade-event/v1","event":"result","ok":true}`)},
		},
	})
	fake.script("upgrade", fakeScript{
		Lines: []fakeLine{
			{Line: json.RawMessage(`{"schema":"localmodels.library-upgrade-event/v1","event":"model_swap_start","model_id":"model-yield:Q4"}`)},
			{Line: json.RawMessage(`{"schema":"localmodels.library-upgrade-event/v1","event":"model_done","model_id":"model-yield:Q4","ok":true}`)},
			{Line: json.RawMessage(`{"schema":"localmodels.library-upgrade-event/v1","event":"result","ok":true}`)},
		},
	})

	prefetchDone := make(chan struct{})
	go func() {
		defer close(prefetchDone)
		updater.TriggerAppUpdatePrefetch(t.Context(), "0.2.15", "desktop_shell")
	}()

	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		if strings.Contains(strings.Join(fake.calls(), "\n"), "upgrade --model model-yield:Q4 --stage-only") {
			break
		}
		time.Sleep(10 * time.Millisecond)
	}
	if !strings.Contains(strings.Join(fake.calls(), "\n"), "upgrade --model model-yield:Q4 --stage-only") {
		t.Fatal("background --stage-only did not start in time")
	}

	// Owner initiates a real engine upgrade: background staging must yield immediately.
	refusal, answered := lib.Act(t.Context(), Action{Name: ActionUpgradeEngine, Model: "model-yield:Q4"}, time.Now().Add(5*time.Second))
	if !answered || refusal != nil {
		t.Fatalf("user engine upgrade failed: answered=%v refusal=%+v", answered, refusal)
	}

	select {
	case <-prefetchDone:
	case <-time.After(5 * time.Second):
		_ = os.Remove(gatePath)
		t.Fatal("background prefetch did not yield cleanly to user engine upgrade")
	}
	_ = os.Remove(gatePath)
}

func TestParseCapabilityVersionAtLeastAliasFallback(t *testing.T) {
	cases := []struct {
		name        string
		raw         string
		wantAtLeast bool
		wantKnown   bool
	}{
		{
			name:        "boolean_snake_case_falls_through_to_versioned_camelCase",
			raw:         `{"engine_upgrade": true, "engineUpgrade": "1.1"}`,
			wantAtLeast: true,
			wantKnown:   true,
		},
		{
			name:        "boolean_snake_case_falls_through_to_older_camelCase",
			raw:         `{"engine_upgrade": true, "engineUpgrade": "1.0"}`,
			wantAtLeast: false,
			wantKnown:   true,
		},
		{
			name:        "boolean_true_only_leaves_known_false_for_compat_fallthrough",
			raw:         `{"engine_upgrade": true}`,
			wantAtLeast: false,
			wantKnown:   false,
		},
		{
			name:        "explicit_boolean_false_marks_known_false",
			raw:         `{"engine_upgrade": false}`,
			wantAtLeast: false,
			wantKnown:   true,
		},
		{
			name:        "object_supported_false_marks_known_false",
			raw:         `{"engine_upgrade": {"supported": false, "version": "1.1"}}`,
			wantAtLeast: false,
			wantKnown:   true,
		},
		{
			name:        "object_version_with_supported_true",
			raw:         `{"engine_upgrade": {"supported": true, "version": "1.2"}}`,
			wantAtLeast: true,
			wantKnown:   true,
		},
		{
			name:        "absent_capability_is_unknown",
			raw:         `{"other_cap": "2.0"}`,
			wantAtLeast: false,
			wantKnown:   false,
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			gotAtLeast, gotKnown := parseCapabilityVersionAtLeast(json.RawMessage(tc.raw), "engine_upgrade", 1, 1)
			if gotAtLeast != tc.wantAtLeast || gotKnown != tc.wantKnown {
				t.Fatalf("parseCapabilityVersionAtLeast(%s) = (%v, %v), want (%v, %v)",
					tc.raw, gotAtLeast, gotKnown, tc.wantAtLeast, tc.wantKnown)
			}
		})
	}

	t.Run("tool_json_boolean_true_falls_through_to_compatibility_json_version", func(t *testing.T) {
		modDir := t.TempDir()
		if err := os.WriteFile(filepath.Join(modDir, "tool.json"), []byte(`{"schemaVersion":1,"capabilities":{"engine_upgrade":true}}`), 0o600); err != nil {
			t.Fatal(err)
		}
		compatDir := filepath.Join(modDir, "localmodels")
		if err := os.MkdirAll(compatDir, 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(compatDir, "compatibility.json"), []byte(`{"capabilities":{"engineUpgrade":"1.1"}}`), 0o600); err != nil {
			t.Fatal(err)
		}
		tool := &Tool{ModuleDirectory: modDir}
		if !tool.supportsVersionedEngineStaging() {
			t.Fatal("expected boolean-only tool.json capability to fall through to compatibility.json version 1.1")
		}
	})

	t.Run("tool_json_explicit_false_stops_compatibility_json_fallthrough", func(t *testing.T) {
		modDir := t.TempDir()
		if err := os.WriteFile(filepath.Join(modDir, "tool.json"), []byte(`{"schemaVersion":1,"capabilities":{"engine_upgrade":false}}`), 0o600); err != nil {
			t.Fatal(err)
		}
		compatDir := filepath.Join(modDir, "localmodels")
		if err := os.MkdirAll(compatDir, 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(compatDir, "compatibility.json"), []byte(`{"capabilities":{"engineUpgrade":"1.1"}}`), 0o600); err != nil {
			t.Fatal(err)
		}
		tool := &Tool{ModuleDirectory: modDir}
		if tool.supportsVersionedEngineStaging() {
			t.Fatal("expected explicit false in tool.json to block compatibility.json fallthrough")
		}
	})
}

func TestAppUpdatePrefetchPhase1ActivationErrorPreservesAvailableDownloadBytesAndSuppressesFailedFlicker(t *testing.T) {
	env := setupKitUpdaterTestEnv(t, "0.2.0")
	target := CurrentKitTarget()
	rt := makeFakePrefetchRuntime(t, "3.12.16-r20260325.1a2b3c4d", "")
	kit := buildPrefetchV2ThinKit(t, "0.2.5", strings.Repeat("c", 40), rt, "1.1", "")
	manifestRaw, sig := signV2KitManifestForArchive(t, env.signer, KitChannelStable, 205, kit, func(doc map[string]any) {
		doc["compatibility"].(map[string]any)["minLingerVersion"] = "0.2.10"
		doc["compatibility"].(map[string]any)["minDaemonVersion"] = "0.70.0"
	})

	ts := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/cli/localmodels/channels/v4/stable/manifest.json":
			_, _ = w.Write(manifestRaw)
		case "/cli/localmodels/channels/v4/stable/manifest.json.sig":
			_, _ = w.Write([]byte(sig))
		case "/cli/localmodels/" + kit.version + "/" + target + ".tgz":
			_, _ = w.Write(kit.archiveBytes)
		case "/cli/localmodels/python/" + rt.version + "/" + target + ".tgz":
			_, _ = w.Write(rt.archiveBytes)
		default:
			http.NotFound(w, r)
		}
	}))
	t.Cleanup(ts.Close)

	updater := NewKitUpdater(KitUpdaterOptions{
		ToolHandle:         env.handle,
		BundledTool:        env.bundled,
		ToolsRoot:          env.toolsRoot,
		StateDirectory:     env.stateDir,
		BaseDirectory:      env.baseDir,
		ComputerID:         "comp-p3-status",
		LingerVersion:      "0.2.14",
		DaemonVersion:      "0.80.0",
		PublicKeys:         env.signer.publicKeys(),
		HTTPClient:         newRoutedTLSClient(ts),
		DisableNpmFallback: true,
		DisableAutoCheck:   true,
		UpdateComputerConfig: func(string, string) error {
			return errors.New("simulated config write failure")
		},
	})
	t.Cleanup(updater.Close)

	// Seed an Available status with a known DownloadBytes value before prefetch runs.
	const expectedDownloadBytes int64 = 2_457_600
	updater.updateStatus(func(s *KitUpdateStatus) {
		s.State = KitUpdateStateAvailable
		s.AvailableVersion = "0.2.5"
		s.DownloadBytes = expectedDownloadBytes
		s.DownloadedBytes = 0
		s.SpeedBps = 0
	})

	var (
		obsMu    sync.Mutex
		observed []KitUpdateStatus
	)
	updater.OnStatus(func(st KitUpdateStatus) {
		obsMu.Lock()
		observed = append(observed, st)
		obsMu.Unlock()
	})

	updater.TriggerAppUpdatePrefetch(t.Context(), "0.2.15", "desktop_shell")

	obsMu.Lock()
	for i, st := range observed {
		if st.State == KitUpdateStateFailed {
			obsMu.Unlock()
			t.Fatalf("status observer #%d observed transient failed state during background prefetch activation error: %+v", i, st)
		}
	}
	obsMu.Unlock()

	final := updater.Status()
	if final.State != KitUpdateStateAvailable {
		t.Fatalf("final status state = %q, want %q (%+v)", final.State, KitUpdateStateAvailable, final)
	}
	if final.DownloadBytes != expectedDownloadBytes {
		t.Fatalf("final DownloadBytes = %d, want preserved %d", final.DownloadBytes, expectedDownloadBytes)
	}
	if final.DownloadedBytes != 0 || final.SpeedBps != 0 {
		t.Fatalf("final progress fields not reset: downloaded=%d speed=%d", final.DownloadedBytes, final.SpeedBps)
	}
}

func TestAppUpdatePrefetchPhase2YieldsToKitUpdaterApplyAndRollback(t *testing.T) {
	m1 := modelWithEngineUpdate("model-kit-yield:Q4", "idle", true, "")
	fake := newFakeTool(t)
	capsJSON := `{"schemaVersion":1,"version":"0.2.0","compatibility":{"cliContract":"4.0"},"capabilities":{"engineUpgrade":"1.1"}}`
	if err := os.WriteFile(filepath.Join(fake.tool.ModuleDirectory, "tool.json"), []byte(capsJSON), 0o600); err != nil {
		t.Fatal(err)
	}
	fake.write("status.json", status(m1))
	bundledTool := fake.tool
	handle := NewToolHandle(&bundledTool)
	lib := New(Options{
		ToolHandle:     handle,
		Environment:    map[string]string{"LOCALMODELS_FAKE_TOOL": "1"},
		JobDirectory:   t.TempDir(),
		Publish:        func(wire.LocalModelsSnapshot) {},
		RuntimeChanged: func() {},
		CatalogChanged: func() {},
	})
	t.Cleanup(lib.Close)
	lib.Refresh(t.Context())

	signer := newTestKitSigner(t, "k-yield", 91)
	target := CurrentKitTarget()
	rt := makeFakePrefetchRuntime(t, "3.12.16-r20260325.1a2b3c4d", "")
	kit := buildPrefetchV2ThinKit(t, "0.2.5", strings.Repeat("d", 40), rt, "1.1", string(mustJSONBytes(t, status(m1))))
	manifestRaw, sig := signV2KitManifestForArchive(t, signer, KitChannelStable, 305, kit, func(doc map[string]any) {
		doc["compatibility"].(map[string]any)["minLingerVersion"] = "0.2.10"
		doc["compatibility"].(map[string]any)["minDaemonVersion"] = "0.70.0"
	})

	// Feed serves 404 during prefetch so Phase 1 is up_to_date and Phase 2 starts;
	// toggle serveFeed to true right before manual Apply.
	var (
		feedMu    sync.Mutex
		serveFeed bool
		curKit    = kit
		curRT     = rt
	)
	ts := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		feedMu.Lock()
		enabled := serveFeed
		activeKit := curKit
		activeRT := curRT
		raw := manifestRaw
		curSig := sig
		feedMu.Unlock()
		if !enabled {
			http.NotFound(w, r)
			return
		}
		switch r.URL.Path {
		case "/cli/localmodels/channels/v4/stable/manifest.json":
			_, _ = w.Write(raw)
		case "/cli/localmodels/channels/v4/stable/manifest.json.sig":
			_, _ = w.Write([]byte(curSig))
		case "/cli/localmodels/" + activeKit.version + "/" + target + ".tgz":
			_, _ = w.Write(activeKit.archiveBytes)
		case "/cli/localmodels/python/" + activeRT.version + "/" + target + ".tgz":
			_, _ = w.Write(activeRT.archiveBytes)
		default:
			http.NotFound(w, r)
		}
	}))
	t.Cleanup(ts.Close)

	toolsRoot := filepath.Join(t.TempDir(), "tools", "localmodels")
	if err := os.MkdirAll(toolsRoot, 0o700); err != nil {
		t.Fatal(err)
	}
	updater := NewKitUpdater(KitUpdaterOptions{
		ToolHandle:         handle,
		BundledTool:        &bundledTool,
		ToolsRoot:          toolsRoot,
		StateDirectory:     fake.state,
		BaseDirectory:      fake.tool.BaseDirectory,
		ComputerID:         "comp-kit-yield",
		LingerVersion:      "0.2.14",
		DaemonVersion:      "0.80.0",
		Library:            lib,
		PublicKeys:         signer.publicKeys(),
		HTTPClient:         newRoutedTLSClient(ts),
		DisableNpmFallback: true,
		DisableAutoCheck:   true,
		// Tight jobWaitTimeout proves Apply/Rollback preempt Phase 2 immediately
		// rather than stalling on Phase 2's activePreLaunch until timeout.
		JobWaitTimeout:  400 * time.Millisecond,
		JobPollInterval: 20 * time.Millisecond,
	})
	t.Cleanup(updater.Close)
	updater.prefetch.goos = "linux"

	gatePath := filepath.Join(fake.state, "stage-hold")
	if err := os.WriteFile(gatePath, []byte("hold"), 0o600); err != nil {
		t.Fatal(err)
	}
	defer func() { _ = os.Remove(gatePath) }()
	fake.script("upgrade-stage", fakeScript{
		Lines: []fakeLine{
			{Line: json.RawMessage(`{"schema":"localmodels.library-upgrade-event/v1","event":"stage_start","total_bytes":100}`), WaitFile: "stage-hold"},
			{Line: json.RawMessage(`{"schema":"localmodels.library-upgrade-event/v1","event":"result","ok":true}`)},
		},
	})

	// 1. Start Phase 2 staging, wait for it to hold activePreLaunch, then run manual Apply().
	prefetch1Done := make(chan struct{})
	go func() {
		defer close(prefetch1Done)
		updater.TriggerAppUpdatePrefetch(t.Context(), "0.2.15", "desktop_shell")
	}()

	waitForStageCall := func(wantCount int) {
		t.Helper()
		deadline := time.Now().Add(5 * time.Second)
		for time.Now().Before(deadline) {
			count := 0
			for _, call := range fake.calls() {
				if strings.Contains(call, "upgrade --model model-kit-yield:Q4 --stage-only") {
					count++
				}
			}
			if count >= wantCount {
				return
			}
			time.Sleep(10 * time.Millisecond)
		}
		t.Fatalf("timed out waiting for %d background --stage-only calls; calls:\n%s", wantCount, strings.Join(fake.calls(), "\n"))
	}
	waitForStageCall(1)

	feedMu.Lock()
	serveFeed = true
	feedMu.Unlock()
	applyStatus, applyErr := updater.Apply(t.Context(), KitApplyOptions{})
	if applyErr != nil {
		t.Fatalf("manual Apply() should preempt Phase 2 without jobs_busy_timeout, got err=%v status=%+v", applyErr, applyStatus)
	}
	select {
	case <-prefetch1Done:
	case <-time.After(5 * time.Second):
		t.Fatal("Phase 2 did not finish promptly after Apply preemption")
	}

	// 2. Apply kit 0.2.6 whose upgrade command blocks on rollback-stage-hold,
	//    start a background --stage-only subprocess, and verify manual
	//    Rollback() preempts it immediately without hitting jobs_busy_timeout.
	stageDone := make(chan prefetchStageOutcome, 1)
	if err := os.WriteFile(filepath.Join(fake.state, "live_status.json"), mustJSONBytes(t, status(m1)), 0o600); err != nil {
		t.Fatal(err)
	}
	lib.Refresh(t.Context())
	// Run a real blocking stage subprocess on lib while active.json points to 0.2.5.
	rollbackGate := filepath.Join(fake.state, "rollback-stage-hold")
	if err := os.WriteFile(rollbackGate, []byte("hold"), 0o600); err != nil {
		t.Fatal(err)
	}
	defer func() { _ = os.Remove(rollbackGate) }()
	rtSlow := makeFakePrefetchRuntime(t, "3.12.16-r20260326.5e6f7a8b", fmt.Sprintf(`while [ -f %q ]; do sleep 0.05; done`, rollbackGate))
	kitSlow := buildPrefetchV2ThinKit(t, "0.2.6", strings.Repeat("e", 40), rtSlow, "1.1", string(mustJSONBytes(t, status(m1))))
	manifestSlow, sigSlow := signV2KitManifestForArchive(t, signer, KitChannelStable, 306, kitSlow, func(doc map[string]any) {
		doc["compatibility"].(map[string]any)["minLingerVersion"] = "0.2.10"
		doc["compatibility"].(map[string]any)["minDaemonVersion"] = "0.70.0"
	})
	feedMu.Lock()
	manifestRaw = manifestSlow
	sig = sigSlow
	curKit = kitSlow
	curRT = rtSlow
	feedMu.Unlock()
	if _, err := updater.Apply(t.Context(), KitApplyOptions{}); err != nil {
		t.Fatalf("Apply(0.2.6) failed: %v", err)
	}

	upgradeLogPath := filepath.Join(fake.state, "upgrade_calls.log")
	_ = os.Remove(upgradeLogPath)
	go func() {
		stageDone <- lib.stageEngineUpgradeBackground(t.Context(), "model-kit-yield:Q4", "linux", updater.isOpBusy)
	}()

	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		if data, err := os.ReadFile(upgradeLogPath); err == nil && strings.Contains(string(data), "--stage-only") {
			break
		}
		time.Sleep(10 * time.Millisecond)
	}
	if data, err := os.ReadFile(upgradeLogPath); err != nil || !strings.Contains(string(data), "--stage-only") {
		t.Fatalf("second background --stage-only did not start in time: err=%v data=%q", err, string(data))
	}

	rbStatus, rbErr := updater.Rollback(t.Context())
	if rbErr != nil {
		t.Fatalf("manual Rollback() should preempt Phase 2 without jobs_busy_timeout, got err=%v status=%+v", rbErr, rbStatus)
	}
	select {
	case outcome := <-stageDone:
		if outcome.status != prefetchStageYielded {
			t.Fatalf("expected stage outcome yielded on Rollback, got %+v", outcome)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("background stage did not exit promptly after Rollback preemption")
	}
}

func TestAppUpdatePrefetchPhase2YieldsToUserLibraryActions(t *testing.T) {
	type actionCase struct {
		name      string
		modelID   string
		state     string
		runAction func(t *testing.T, fake *fakeTool, lib *Library)
	}

	cases := []actionCase{
		{
			name:    "EnsureLoadedByID_idle_model",
			modelID: "model-jit-idle:Q4",
			state:   "idle",
			runAction: func(t *testing.T, fake *fakeTool, lib *Library) {
				srv := newFakeInferenceServer(t)
				loadedRow := withFakeEndpoint(modelWithEngineUpdate("model-jit-idle:Q4", "loaded", true, ""), srv.URL, "model-jit-idle:Q4")
				fake.script("load", fakeScript{
					Lines: []fakeLine{
						{Line: json.RawMessage(`{"schema":"localmodels.library-event/v1","event":"progress","phase":"load","model":"model-jit-idle:Q4","percent":50}`)},
						{Line: json.RawMessage(`{"schema":"localmodels.library-event/v1","event":"result","ok":true,"model":"model-jit-idle:Q4"}`)},
					},
					StatusAfter: json.RawMessage(mustJSONBytes(t, status(loadedRow))),
				})
				if err := lib.EnsureLoadedByID(t.Context(), "model-jit-idle:Q4"); err != nil {
					t.Fatalf("EnsureLoadedByID on idle model failed: %v", err)
				}
			},
		},
		{
			name:    "ActionLoad",
			modelID: "model-load-yield:Q4",
			state:   "idle",
			runAction: func(t *testing.T, fake *fakeTool, lib *Library) {
				srv := newFakeInferenceServer(t)
				loadedRow := withFakeEndpoint(modelWithEngineUpdate("model-load-yield:Q4", "loaded", true, ""), srv.URL, "model-load-yield:Q4")
				fake.script("load", fakeScript{
					Lines: []fakeLine{
						{Line: json.RawMessage(`{"schema":"localmodels.library-event/v1","event":"progress","phase":"load","model":"model-load-yield:Q4","percent":100}`)},
						{Line: json.RawMessage(`{"schema":"localmodels.library-event/v1","event":"result","ok":true,"model":"model-load-yield:Q4"}`)},
					},
					StatusAfter: json.RawMessage(mustJSONBytes(t, status(loadedRow))),
				})
				refusal, answered := lib.Act(t.Context(), Action{Name: ActionLoad, Model: "model-load-yield:Q4"}, time.Now().Add(5*time.Second))
				if !answered || refusal != nil {
					t.Fatalf("ActionLoad failed: answered=%v refusal=%+v", answered, refusal)
				}
			},
		},
		{
			name:    "ActionDownload",
			modelID: "model-stage-dl:Q4",
			state:   "idle",
			runAction: func(t *testing.T, fake *fakeTool, lib *Library) {
				fake.script("download", fakeScript{
					Lines: []fakeLine{
						{Line: json.RawMessage(`{"schema":"localmodels.library-event/v1","event":"progress","phase":"download","model":"model-new-dl:Q4","percent":50}`)},
						{Line: json.RawMessage(`{"schema":"localmodels.library-event/v1","event":"result","ok":true,"model":"model-new-dl:Q4"}`)},
					},
				})
				refusal, answered := lib.Act(t.Context(), Action{Name: ActionDownload, Model: "model-new-dl:Q4"}, time.Now().Add(5*time.Second))
				if !answered || refusal != nil {
					t.Fatalf("ActionDownload failed: answered=%v refusal=%+v", answered, refusal)
				}
			},
		},
		{
			name:    "ActionRemove",
			modelID: "model-remove-yield:Q4",
			state:   "idle",
			runAction: func(t *testing.T, fake *fakeTool, lib *Library) {
				fake.script("remove", fakeScript{
					Lines: []fakeLine{
						{Line: json.RawMessage(`{"schema":"localmodels.library-event/v1","event":"result","ok":true,"model":"model-remove-yield:Q4"}`)},
					},
					StatusAfter: json.RawMessage(mustJSONBytes(t, status())),
				})
				refusal, answered := lib.Act(t.Context(), Action{Name: ActionRemove, Model: "model-remove-yield:Q4"}, time.Now().Add(5*time.Second))
				if !answered || refusal != nil {
					t.Fatalf("ActionRemove failed: answered=%v refusal=%+v", answered, refusal)
				}
			},
		},
		{
			name:    "ActionUnload",
			modelID: "model-unload-yield:Q4",
			state:   "loaded",
			runAction: func(t *testing.T, fake *fakeTool, lib *Library) {
				fake.script("unload", fakeScript{
					Lines: []fakeLine{
						{Line: json.RawMessage(`{"schema":"localmodels.library-event/v1","event":"result","ok":true,"model":"model-unload-yield:Q4"}`)},
					},
					StatusAfter: json.RawMessage(mustJSONBytes(t, status(modelWithEngineUpdate("model-unload-yield:Q4", "idle", true, "")))),
				})
				refusal, answered := lib.Act(t.Context(), Action{Name: ActionUnload, Model: "model-unload-yield:Q4"}, time.Now().Add(5*time.Second))
				if !answered || refusal != nil {
					t.Fatalf("ActionUnload failed: answered=%v refusal=%+v", answered, refusal)
				}
			},
		},
		{
			name:    "UnloadAllLoaded",
			modelID: "model-unload-all:Q4",
			state:   "loaded",
			runAction: func(t *testing.T, fake *fakeTool, lib *Library) {
				fake.script("unload", fakeScript{
					Lines: []fakeLine{
						{Line: json.RawMessage(`{"schema":"localmodels.library-event/v1","event":"result","ok":true,"model":"model-unload-all:Q4"}`)},
					},
					StatusAfter: json.RawMessage(mustJSONBytes(t, status(modelWithEngineUpdate("model-unload-all:Q4", "idle", true, "")))),
				})
				lib.UnloadAllLoaded(t.Context())
			},
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			m := modelWithEngineUpdate(tc.modelID, tc.state, true, "")
			fake, lib, updater, _ := setupPhase2LibraryAndUpdater(
				t,
				`{"schemaVersion":1,"version":"0.2.2","compatibility":{"cliContract":"4.0"},"capabilities":{"engineUpgrade":"1.1"}}`,
				status(m),
			)
			updater.prefetch.goos = "linux"

			gatePath := filepath.Join(fake.state, "stage-hold")
			if err := os.WriteFile(gatePath, []byte("hold"), 0o600); err != nil {
				t.Fatal(err)
			}
			defer func() { _ = os.Remove(gatePath) }()
			fake.script("upgrade-stage", fakeScript{
				Lines: []fakeLine{
					{Line: json.RawMessage(`{"schema":"localmodels.library-upgrade-event/v1","event":"stage_start","total_bytes":100}`), WaitFile: "stage-hold"},
					{Line: json.RawMessage(`{"schema":"localmodels.library-upgrade-event/v1","event":"result","ok":true}`)},
				},
			})

			prefetchDone := make(chan struct{})
			go func() {
				defer close(prefetchDone)
				updater.TriggerAppUpdatePrefetch(t.Context(), "0.2.15", "desktop_shell")
			}()

			wantCall := "upgrade --model " + tc.modelID + " --stage-only"
			deadline := time.Now().Add(5 * time.Second)
			for time.Now().Before(deadline) {
				if strings.Contains(strings.Join(fake.calls(), "\n"), wantCall) {
					break
				}
				time.Sleep(10 * time.Millisecond)
			}
			if !strings.Contains(strings.Join(fake.calls(), "\n"), wantCall) {
				t.Fatalf("background --stage-only did not start in time; calls:\n%s", strings.Join(fake.calls(), "\n"))
			}

			tc.runAction(t, fake, lib)

			select {
			case <-prefetchDone:
			case <-time.After(5 * time.Second):
				t.Fatalf("background prefetch did not yield cleanly to %s", tc.name)
			}
		})
	}
}

func mustJSONBytes(t *testing.T, v any) []byte {
	t.Helper()
	b, err := json.Marshal(v)
	if err != nil {
		t.Fatal(err)
	}
	return b
}
