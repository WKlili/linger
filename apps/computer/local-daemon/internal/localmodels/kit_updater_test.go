package localmodels

import (
	"archive/tar"
	"bytes"
	"context"
	"crypto/tls"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"net"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"net/url"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/platform/netguard"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider"
	wire "github.com/simplexai-labs/linger/contracts-go/runnergateway"
)

type builtTestKitArchive struct {
	version        string
	npmVersion     string
	commit         string
	sha256         string
	bytes          int64
	manifestSHA256 string
	archiveBytes   []byte
	pycSourceMtime uint32
}

func buildRunnableKitArchive(t *testing.T, version, commit string, pyCfg fakeKitPythonConfig) builtTestKitArchive {
	t.Helper()
	npmVer, ok := ToNpmSemver(version)
	if !ok {
		t.Fatalf("invalid version %q", version)
	}
	target := CurrentKitTarget()
	parts := strings.SplitN(target, "-", 2)
	pyCfg.ToolVersion = version
	pythonRel, pyBytes, modFiles := makeFakeKitPythonAndModuleFiles(t, pyCfg)

	sampleSrc := []byte("MOD_VERSION = \"" + version + "\"\n")
	wantMtime := uint32(1_715_000_234)
	samplePyc := buildPEP552Pyc(wantMtime, uint32(len(sampleSrc)))
	pkgJSON, err := json.Marshal(map[string]string{
		"name":    "@simplexai/localmodels",
		"version": npmVer,
	})
	if err != nil {
		t.Fatal(err)
	}

	assets := map[string]string{
		pythonRel:                       sha256HexBytes(pyBytes),
		"modules/localmodels/sample.py": sha256HexBytes(sampleSrc),
		"modules/localmodels/__pycache__/sample.cpython-312.pyc": sha256HexBytes(samplePyc),
	}
	entries := []tarFixtureEntry{
		{Name: "package/", Typeflag: tar.TypeDir, Mode: 0o755},
		{Name: "package/package.json", Body: pkgJSON, Mode: 0o644},
		{Name: "package/" + pythonRel, Body: pyBytes, Mode: 0o755},
		{Name: "package/modules/localmodels/sample.py", Body: sampleSrc, Mode: 0o644},
		{Name: "package/modules/localmodels/__pycache__/sample.cpython-312.pyc", Body: samplePyc, Mode: 0o644},
	}
	for rel, body := range modFiles {
		assets[rel] = sha256HexBytes(body)
		entries = append(entries, tarFixtureEntry{
			Name: "package/" + rel,
			Body: body,
			Mode: 0o644,
		})
	}

	toolManifest := map[string]any{
		"schemaVersion": 1,
		"platform":      parts[0],
		"arch":          parts[1],
		"sourceCommit":  commit,
		"python":        pythonRel,
		"moduleDir":     "modules",
		"assets":        assets,
	}
	toolJSON, err := json.Marshal(toolManifest)
	if err != nil {
		t.Fatal(err)
	}
	manifestSHA := sha256HexBytes(toolJSON)
	bootstrap := fmt.Sprintf("%s  tool.json\n%s  %s\n", manifestSHA, sha256HexBytes(pyBytes), pythonRel)

	entries = append(entries,
		tarFixtureEntry{Name: "package/tool.json", Body: toolJSON, Mode: 0o644},
		tarFixtureEntry{Name: "package/bootstrap.sha256", Body: []byte(bootstrap), Mode: 0o644},
	)

	archivePath := filepath.Join(t.TempDir(), "kit-"+version+".tgz")
	archiveSHA, archiveSize := writeTarGzFixture(t, archivePath, entries)
	raw, err := os.ReadFile(archivePath)
	if err != nil {
		t.Fatal(err)
	}
	return builtTestKitArchive{
		version:        version,
		npmVersion:     npmVer,
		commit:         commit,
		sha256:         archiveSHA,
		bytes:          archiveSize,
		manifestSHA256: manifestSHA,
		archiveBytes:   raw,
		pycSourceMtime: wantMtime,
	}
}

type manifestCustomizeFunc func(doc map[string]any)

func signKitManifestForArchive(
	t *testing.T,
	signer testKitSigner,
	channel string,
	seq int64,
	arch builtTestKitArchive,
	mirrors []string,
	customize manifestCustomizeFunc,
) ([]byte, string) {
	t.Helper()
	target := CurrentKitTarget()
	kitEntry := map[string]any{
		"url":            "https://releases.heylinger.com/cli/localmodels/" + arch.version + "/" + target + ".tgz",
		"sha256":         arch.sha256,
		"bytes":          arch.bytes,
		"sourceCommit":   arch.commit,
		"manifestSha256": arch.manifestSHA256,
	}
	if len(mirrors) > 0 {
		kitEntry["mirrors"] = mirrors
	}
	doc := map[string]any{
		"schema":       2,
		"keyId":        signer.keyID,
		"channel":      channel,
		"sequence":     seq,
		"publishedAt":  "2026-12-06T00:00:00Z",
		"version":      arch.version,
		"npmVersion":   arch.npmVersion,
		"sourceCommit": arch.commit,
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
			"httpContracts": map[string]int{
				"speechSidecar": 1,
				"ttsSidecar":    1,
			},
		},
		"rollout": map[string]any{
			"percent": 100,
			"salt":    arch.version,
		},
		"engines": map[string]any{
			"polystrata": map[string]any{
				"tag":       "poly.12",
				"version":   "poly.12",
				"platforms": []string{target},
			},
		},
		"releaseNotes": map[string][]string{
			"en":    {"Faster KV cache"},
			"zh-CN": {"KV Cache optimization"},
		},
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
			target: kitEntry,
		},
	}
	if customize != nil {
		customize(doc)
	}
	raw, err := json.MarshalIndent(doc, "", "  ")
	if err != nil {
		t.Fatal(err)
	}
	return raw, signer.sign(raw)
}

// newRoutedTLSClient builds an *http.Client that routes any HTTPS host
// (such as releases.heylinger.com or registry.npmmirror.com) to ts while
// preserving the original Host header and request URL so real public URL
// validation and region ordering run unmodified.
func newRoutedTLSClient(ts *httptest.Server) *http.Client {
	addr := ts.Listener.Addr().String()
	return &http.Client{
		Transport: &http.Transport{
			TLSClientConfig: &tls.Config{InsecureSkipVerify: true},
			DialContext: func(ctx context.Context, network, _ string) (net.Conn, error) {
				var d net.Dialer
				return d.DialContext(ctx, network, addr)
			},
		},
	}
}

type kitUpdaterTestEnv struct {
	home       string
	toolsRoot  string
	stateDir   string
	baseDir    string
	bundledDir string
	bundled    *Tool
	handle     *ToolHandle
	signer     testKitSigner
}

func setupKitUpdaterTestEnv(t *testing.T, bundledVersion string) *kitUpdaterTestEnv {
	t.Helper()
	return setupKitUpdaterTestEnvWithConfig(t, bundledVersion, fakeKitPythonConfig{})
}

func setupKitUpdaterTestEnvWithConfig(t *testing.T, bundledVersion string, bundledCfg fakeKitPythonConfig) *kitUpdaterTestEnv {
	t.Helper()
	home := t.TempDir()
	toolsRoot := filepath.Join(home, "tools", "localmodels")
	stateDir := filepath.Join(home, "runtime", "localmodels", "state")
	baseDir := filepath.Join(home, "runtime", "localmodels", "models")
	for _, dir := range []string{toolsRoot, stateDir, baseDir} {
		if err := os.MkdirAll(dir, 0o700); err != nil {
			t.Fatal(err)
		}
	}

	commit := strings.Repeat("1", 40)
	bundledArch := buildRunnableKitArchive(t, bundledVersion, commit, bundledCfg)
	archivePath := filepath.Join(t.TempDir(), "bundled.tgz")
	if err := os.WriteFile(archivePath, bundledArch.archiveBytes, 0o600); err != nil {
		t.Fatal(err)
	}
	target := CurrentKitTarget()
	unpacked, err := unpackAndVerifyKitArchive(context.Background(), archivePath, toolsRoot, target, KitManifestTarget{
		URL:            "https://releases.heylinger.com/cli/localmodels/" + bundledVersion + "/" + target + ".tgz",
		SHA256:         bundledArch.sha256,
		Bytes:          bundledArch.bytes,
		SourceCommit:   commit,
		ManifestSHA256: bundledArch.manifestSHA256,
	}, "")
	if err != nil {
		t.Fatalf("stage bundled kit: %v", err)
	}
	bundledTool := &Tool{
		Python:          unpacked.Python,
		ModuleDirectory: unpacked.ModuleDirectory,
		StateDirectory:  stateDir,
		BaseDirectory:   baseDir,
	}
	return &kitUpdaterTestEnv{
		home:       home,
		toolsRoot:  toolsRoot,
		stateDir:   stateDir,
		baseDir:    baseDir,
		bundledDir: unpacked.KitDir,
		bundled:    bundledTool,
		handle:     NewToolHandleWithOrigin(bundledTool, KitOriginBundled),
		signer:     newTestKitSigner(t, "test-updater-key", 0x42),
	}
}

func TestKitUpdaterSilentCheckAndBackgroundPollNoTarballDownload(t *testing.T) {
	env := setupKitUpdaterTestEnv(t, "0.1.0.dev111")
	nextArch := buildRunnableKitArchive(t, "0.1.0.dev120", strings.Repeat("2", 40), fakeKitPythonConfig{})
	rawManifest, sig := signKitManifestForArchive(t, env.signer, KitChannelNext, 120, nextArch, nil, nil)

	var tarballHits atomic.Int32
	var manifestHits atomic.Int32
	ts := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/cli/localmodels/channels/next/manifest.json":
			manifestHits.Add(1)
			_, _ = w.Write(rawManifest)
		case "/cli/localmodels/channels/next/manifest.json.sig":
			_, _ = w.Write([]byte(sig))
		case "/cli/localmodels/channels/stable/manifest.json":
			http.NotFound(w, r)
		default:
			if strings.HasSuffix(r.URL.Path, ".tgz") {
				tarballHits.Add(1)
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
		ComputerID:         "comp-1",
		LingerVersion:      "0.2.5",
		DaemonVersion:      "0.75.0",
		UpdateChannel:      KitChannelNext,
		PublicKeys:         env.signer.publicKeys(),
		HTTPClient:         newRoutedTLSClient(ts),
		DisableNpmFallback: true,
		InitialDelay:       15 * time.Millisecond,
		InitialJitter:      -1,
		PollInterval:       time.Hour,
	})
	defer updater.Close()

	var observedMu sync.Mutex
	var observed []KitUpdateState
	availableCh := make(chan KitUpdateStatus, 1)
	updater.OnStatus(func(st KitUpdateStatus) {
		observedMu.Lock()
		observed = append(observed, st.State)
		observedMu.Unlock()
		if st.State == KitUpdateStateAvailable {
			select {
			case availableCh <- st:
			default:
			}
		}
	})

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	updater.Start(ctx)

	select {
	case st := <-availableCh:
		if st.AvailableVersion != "0.1.0.dev120" || st.Channel != KitChannelNext || st.DownloadBytes != nextArch.bytes {
			t.Fatalf("unexpected available status: %+v", st)
		}
		if st.AvailableEngines["polystrata"] != "poly.12" || len(st.ReleaseNotes["en"]) != 1 {
			t.Fatalf("missing engines/release notes: %+v", st)
		}
		if st.CheckedAt == "" || !st.AutoCheckEnabled {
			t.Fatalf("expected checked_at and auto_check_enabled, got %+v", st)
		}
	case <-time.After(5 * time.Second):
		t.Fatalf("timed out waiting for background check (manifestHits=%d, status=%+v)", manifestHits.Load(), updater.Status())
	}

	if tarballHits.Load() != 0 {
		t.Fatalf("background check downloaded tarball %d times; expected 0", tarballHits.Load())
	}
	observedMu.Lock()
	if !slices.Contains(observed, KitUpdateStateChecking) || !slices.Contains(observed, KitUpdateStateAvailable) {
		t.Fatalf("expected checking->available transitions, got %v", observed)
	}
	observedMu.Unlock()
}

func TestKitUpdaterIncompatibleManifestSurfacesReasonAndMinLinger(t *testing.T) {
	cases := []struct {
		name          string
		customize     manifestCustomizeFunc
		wantReason    string
		wantMinLinger string
	}{
		{
			name: "unsupported cliContract major 5",
			customize: func(doc map[string]any) {
				doc["compatibility"].(map[string]any)["cliContract"] = "5.0"
			},
			wantReason:    string(ErrCodeIncompatibleCLIContract),
			wantMinLinger: "0.2.2",
		},
		{
			name: "minLingerVersion above current",
			customize: func(doc map[string]any) {
				doc["compatibility"].(map[string]any)["minLingerVersion"] = "0.9.0"
			},
			wantReason:    string(ErrCodeIncompatibleLingerVersion),
			wantMinLinger: "0.9.0",
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			env := setupKitUpdaterTestEnv(t, "0.1.0.dev111")
			arch := buildRunnableKitArchive(t, "0.1.0.dev120", strings.Repeat("3", 40), fakeKitPythonConfig{})
			rawManifest, sig := signKitManifestForArchive(t, env.signer, KitChannelNext, 120, arch, nil, tc.customize)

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

			updater := NewKitUpdater(KitUpdaterOptions{
				ToolHandle:         env.handle,
				BundledTool:        env.bundled,
				ToolsRoot:          env.toolsRoot,
				StateDirectory:     env.stateDir,
				BaseDirectory:      env.baseDir,
				ComputerID:         "comp-1",
				LingerVersion:      "0.2.5",
				DaemonVersion:      "0.75.0",
				UpdateChannel:      KitChannelNext,
				PublicKeys:         env.signer.publicKeys(),
				HTTPClient:         newRoutedTLSClient(ts),
				DisableNpmFallback: true,
				DisableAutoCheck:   true,
			})
			defer updater.Close()

			st, err := updater.Check(context.Background(), KitCheckOptions{})
			if err != nil {
				t.Fatalf("Check returned unexpected err: %v", err)
			}
			if st.State != KitUpdateStateIncompatible || st.IncompatibleReason != tc.wantReason || st.MinLingerVersion != tc.wantMinLinger {
				t.Fatalf("status = %+v, want incompatible reason=%q minLinger=%q", st, tc.wantReason, tc.wantMinLinger)
			}
		})
	}
}

func TestKitUpdaterRolloutZeroKillSwitchBlocksManualCheck(t *testing.T) {
	env := setupKitUpdaterTestEnv(t, "0.1.0.dev111")
	arch := buildRunnableKitArchive(t, "0.1.0.dev120", strings.Repeat("4", 40), fakeKitPythonConfig{})
	rawManifest, sig := signKitManifestForArchive(t, env.signer, KitChannelNext, 120, arch, nil, func(doc map[string]any) {
		doc["rollout"] = map[string]any{"percent": 0, "salt": arch.version}
	})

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

	var checkLogs bytes.Buffer
	updater := NewKitUpdater(KitUpdaterOptions{
		ToolHandle:         env.handle,
		BundledTool:        env.bundled,
		ToolsRoot:          env.toolsRoot,
		StateDirectory:     env.stateDir,
		BaseDirectory:      env.baseDir,
		ComputerID:         "comp-1",
		LingerVersion:      "0.2.5",
		DaemonVersion:      "0.75.0",
		UpdateChannel:      KitChannelNext,
		PublicKeys:         env.signer.publicKeys(),
		HTTPClient:         newRoutedTLSClient(ts),
		DisableNpmFallback: true,
		DisableAutoCheck:   true,
		Logger:             slog.New(slog.NewJSONHandler(&checkLogs, nil)),
	})
	defer updater.Close()

	st, err := updater.Check(context.Background(), KitCheckOptions{ForceRetry: true})
	if err != nil {
		t.Fatalf("Check: %v", err)
	}
	if st.State != KitUpdateStateUpToDate || st.AvailableVersion != "" {
		t.Fatalf("expected rollout=0 kill-switch to yield up_to_date, got %+v", st)
	}
	logged := checkLogs.String()
	for _, want := range []string{`"msg":"localmodels.kit_update.check_completed"`, `"state":"up_to_date"`, `"current_origin":"bundled"`} {
		if !strings.Contains(logged, want) {
			t.Fatalf("expected check log to contain %s, got: %s", want, logged)
		}
	}
}

func TestKitUpdaterAntiRollbackSequenceGuard(t *testing.T) {
	env := setupKitUpdaterTestEnv(t, "0.1.0.dev111")
	// Stage and activate dev115 with sequence 200.
	v115 := buildRunnableKitArchive(t, "0.1.0.dev115", strings.Repeat("5", 40), fakeKitPythonConfig{})
	raw115, sig115 := signKitManifestForArchive(t, env.signer, KitChannelNext, 200, v115, nil, nil)
	v116OldSeq := buildRunnableKitArchive(t, "0.1.0.dev116", strings.Repeat("6", 40), fakeKitPythonConfig{})
	raw116, sig116 := signKitManifestForArchive(t, env.signer, KitChannelNext, 199, v116OldSeq, nil, nil)

	var phase atomic.Int32
	target := CurrentKitTarget()
	ts := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/cli/localmodels/channels/next/manifest.json":
			if phase.Load() == 0 {
				_, _ = w.Write(raw115)
			} else {
				_, _ = w.Write(raw116)
			}
		case "/cli/localmodels/channels/next/manifest.json.sig":
			if phase.Load() == 0 {
				_, _ = w.Write([]byte(sig115))
			} else {
				_, _ = w.Write([]byte(sig116))
			}
		case "/cli/localmodels/" + v115.version + "/" + target + ".tgz":
			_, _ = w.Write(v115.archiveBytes)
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
		ComputerID:         "comp-1",
		LingerVersion:      "0.2.5",
		DaemonVersion:      "0.75.0",
		UpdateChannel:      KitChannelNext,
		PublicKeys:         env.signer.publicKeys(),
		HTTPClient:         newRoutedTLSClient(ts),
		DisableNpmFallback: true,
		DisableAutoCheck:   true,
	})
	defer updater.Close()

	st, err := updater.Apply(context.Background(), KitApplyOptions{})
	if err != nil || st.State != KitUpdateStateUpToDate || st.CurrentVersion != "0.1.0.dev115" {
		t.Fatalf("Apply v115 failed: st=%+v err=%v", st, err)
	}

	phase.Store(1)
	st, err = updater.Check(context.Background(), KitCheckOptions{})
	if err == nil || st.State != KitUpdateStateFailed || st.ErrorCode != "sequence_rollback" {
		t.Fatalf("expected sequence_rollback failure, got st=%+v err=%v", st, err)
	}
}

func TestKitUpdaterNpmDistTagFallbackAndMetaTarball(t *testing.T) {
	t.Run("CN region prefers npmmirror and fetches immutable CDN manifest", func(t *testing.T) {
		env := setupKitUpdaterTestEnv(t, "0.1.0.dev111")
		if _, err := SetDownloadSourcePreference(nil, InstallerRegionFile(env.stateDir), LegacyRuntimeRegionFile(env.stateDir), "cn"); err != nil {
			t.Fatal(err)
		}
		arch := buildRunnableKitArchive(t, "0.1.0.dev120", strings.Repeat("7", 40), fakeKitPythonConfig{})
		rawManifest, sig := signKitManifestForArchive(t, env.signer, KitChannelNext, 120, arch, nil, nil)

		var reqHosts []string
		var mu sync.Mutex
		ts := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			mu.Lock()
			reqHosts = append(reqHosts, r.Host+r.URL.Path)
			mu.Unlock()
			switch {
			case strings.HasPrefix(r.URL.Path, "/cli/localmodels/channels/"):
				http.Error(w, "cdn outage", http.StatusServiceUnavailable)
			case r.Host == "registry.npmmirror.com" && r.URL.Path == "/@simplexai/localmodels/next":
				_, _ = w.Write([]byte(`{"name":"@simplexai/localmodels","version":"0.1.0-dev.120"}`))
			case r.Host == "releases.heylinger.com" && r.URL.Path == "/cli/localmodels/0.1.0.dev120/manifest.json":
				_, _ = w.Write(rawManifest)
			case r.Host == "releases.heylinger.com" && r.URL.Path == "/cli/localmodels/0.1.0.dev120/manifest.json.sig":
				_, _ = w.Write([]byte(sig))
			default:
				http.NotFound(w, r)
			}
		}))
		defer ts.Close()

		updater := NewKitUpdater(KitUpdaterOptions{
			ToolHandle:       env.handle,
			BundledTool:      env.bundled,
			ToolsRoot:        env.toolsRoot,
			StateDirectory:   env.stateDir,
			BaseDirectory:    env.baseDir,
			ComputerID:       "comp-1",
			LingerVersion:    "0.2.5",
			DaemonVersion:    "0.75.0",
			PublicKeys:       env.signer.publicKeys(),
			HTTPClient:       newRoutedTLSClient(ts),
			DisableAutoCheck: true,
		})
		defer updater.Close()

		st, err := updater.Check(context.Background(), KitCheckOptions{Channel: KitChannelNext})
		if err != nil {
			t.Fatalf("Check via npm fallback: %v", err)
		}
		if st.State != KitUpdateStateAvailable || st.AvailableVersion != "0.1.0.dev120" {
			t.Fatalf("unexpected status: %+v", st)
		}
		mu.Lock()
		defer mu.Unlock()
		if !slices.Contains(reqHosts, "registry.npmmirror.com/@simplexai/localmodels/next") {
			t.Fatalf("expected CN region to hit registry.npmmirror.com first, requests=%v", reqHosts)
		}
	})

	t.Run("extracts signed manifest from npm meta-package tarball when CDN unreachable", func(t *testing.T) {
		env := setupKitUpdaterTestEnv(t, "0.1.0.dev111")
		arch := buildRunnableKitArchive(t, "0.1.0.dev121", strings.Repeat("8", 40), fakeKitPythonConfig{})
		rawManifest, sig := signKitManifestForArchive(t, env.signer, KitChannelNext, 121, arch, nil, nil)

		metaTarPath := filepath.Join(t.TempDir(), "meta.tgz")
		writeTarGzFixture(t, metaTarPath, []tarFixtureEntry{
			{Name: "package/manifest.json", Body: rawManifest},
			{Name: "package/manifest.json.sig", Body: []byte(sig)},
		})
		metaTarBytes, err := os.ReadFile(metaTarPath)
		if err != nil {
			t.Fatal(err)
		}

		ts := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			switch {
			case r.Host == "releases.heylinger.com":
				http.Error(w, "cdn down", http.StatusServiceUnavailable)
			case r.URL.Path == "/@simplexai/localmodels/next":
				_, _ = w.Write([]byte(`{"name":"@simplexai/localmodels","version":"0.1.0-dev.121","dist":{"tarball":"https://registry.npmjs.org/@simplexai/localmodels/-/localmodels-0.1.0-dev.121.tgz"}}`))
			case r.URL.Path == "/@simplexai/localmodels/-/localmodels-0.1.0-dev.121.tgz":
				_, _ = w.Write(metaTarBytes)
			default:
				http.NotFound(w, r)
			}
		}))
		defer ts.Close()

		updater := NewKitUpdater(KitUpdaterOptions{
			ToolHandle:       env.handle,
			BundledTool:      env.bundled,
			ToolsRoot:        env.toolsRoot,
			StateDirectory:   env.stateDir,
			BaseDirectory:    env.baseDir,
			ComputerID:       "comp-1",
			LingerVersion:    "0.2.5",
			DaemonVersion:    "0.75.0",
			PublicKeys:       env.signer.publicKeys(),
			HTTPClient:       newRoutedTLSClient(ts),
			DisableAutoCheck: true,
		})
		defer updater.Close()

		st, err := updater.Check(context.Background(), KitCheckOptions{Channel: KitChannelNext})
		if err != nil {
			t.Fatalf("Check via npm meta-tarball fallback: %v", err)
		}
		if st.State != KitUpdateStateAvailable || st.AvailableVersion != "0.1.0.dev121" {
			t.Fatalf("unexpected status: %+v", st)
		}
	})
}

func TestKitUpdaterMirrorFailoverPermissionsAndBytecodeMtime(t *testing.T) {
	env := setupKitUpdaterTestEnv(t, "0.1.0.dev111")
	if _, err := SetDownloadSourcePreference(nil, InstallerRegionFile(env.stateDir), LegacyRuntimeRegionFile(env.stateDir), "cn"); err != nil {
		t.Fatal(err)
	}
	arch := buildRunnableKitArchive(t, "0.1.0.dev122", strings.Repeat("9", 40), fakeKitPythonConfig{})
	target := CurrentKitTarget()
	cnMirrorURL := "https://registry.npmmirror.com/@simplexai/localmodels-" + target + "/-/localmodels-" + target + "-" + arch.npmVersion + ".tgz"
	rawManifest, sig := signKitManifestForArchive(t, env.signer, KitChannelNext, 122, arch, []string{cnMirrorURL}, nil)

	var downloadOrder []string
	var mu sync.Mutex
	ts := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.URL.Path == "/cli/localmodels/channels/next/manifest.json":
			_, _ = w.Write(rawManifest)
		case r.URL.Path == "/cli/localmodels/channels/next/manifest.json.sig":
			_, _ = w.Write([]byte(sig))
		case r.Host == "registry.npmmirror.com":
			mu.Lock()
			downloadOrder = append(downloadOrder, r.Host)
			mu.Unlock()
			http.Error(w, "mirror unavailable", http.StatusBadGateway)
		case r.Host == "releases.heylinger.com" && strings.HasSuffix(r.URL.Path, ".tgz"):
			mu.Lock()
			downloadOrder = append(downloadOrder, r.Host)
			mu.Unlock()
			_, _ = w.Write(arch.archiveBytes)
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
		ComputerID:         "comp-1",
		LingerVersion:      "0.2.5",
		DaemonVersion:      "0.75.0",
		UpdateChannel:      KitChannelNext,
		PublicKeys:         env.signer.publicKeys(),
		HTTPClient:         newRoutedTLSClient(ts),
		DisableNpmFallback: true,
		DisableAutoCheck:   true,
	})
	defer updater.Close()

	st, err := updater.Apply(context.Background(), KitApplyOptions{})
	if err != nil {
		t.Fatalf("Apply with mirror failover: %v", err)
	}
	if st.State != KitUpdateStateUpToDate || st.CurrentVersion != "0.1.0.dev122" {
		t.Fatalf("unexpected status: %+v", st)
	}
	mu.Lock()
	if !slices.Equal(downloadOrder, []string{"registry.npmmirror.com", "releases.heylinger.com"}) {
		t.Fatalf("expected CN mirror first then primary failover, got %v", downloadOrder)
	}
	mu.Unlock()

	installedDir := filepath.Join(env.toolsRoot, arch.sha256)
	sampleInfo, err := os.Lstat(filepath.Join(installedDir, "modules", "localmodels", "sample.py"))
	if err != nil {
		t.Fatal(err)
	}
	if sampleInfo.ModTime().Unix() != int64(arch.pycSourceMtime) {
		t.Fatalf("sample.py mtime=%d, want %d", sampleInfo.ModTime().Unix(), arch.pycSourceMtime)
	}
	if runtime.GOOS != "windows" {
		if sampleInfo.Mode().Perm() != 0o600 {
			t.Fatalf("regular file mode=%o, want 0600", sampleInfo.Mode().Perm())
		}
		pyInfo, err := os.Lstat(env.handle.Current().Python)
		if err != nil {
			t.Fatal(err)
		}
		if pyInfo.Mode().Perm() != 0o700 {
			t.Fatalf("python mode=%o, want 0700", pyInfo.Mode().Perm())
		}
	}
}

func TestKitUpdaterFailClosedSecurityRejections(t *testing.T) {
	t.Run("bad Ed25519 signature rejected without touching active.json", func(t *testing.T) {
		env := setupKitUpdaterTestEnv(t, "0.1.0.dev111")
		arch := buildRunnableKitArchive(t, "0.1.0.dev120", strings.Repeat("a", 40), fakeKitPythonConfig{})
		rawManifest, _ := signKitManifestForArchive(t, env.signer, KitChannelNext, 120, arch, nil, nil)
		otherSigner := newTestKitSigner(t, env.signer.keyID, 0x99)
		badSig := otherSigner.sign(rawManifest)

		ts := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			switch r.URL.Path {
			case "/cli/localmodels/channels/next/manifest.json":
				_, _ = w.Write(rawManifest)
			case "/cli/localmodels/channels/next/manifest.json.sig":
				_, _ = w.Write([]byte(badSig))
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
			UpdateChannel:      KitChannelNext,
			PublicKeys:         env.signer.publicKeys(),
			HTTPClient:         newRoutedTLSClient(ts),
			DisableNpmFallback: true,
			DisableAutoCheck:   true,
		})
		defer updater.Close()

		st, err := updater.Apply(context.Background(), KitApplyOptions{})
		if err == nil || st.State != KitUpdateStateFailed {
			t.Fatalf("expected signature failure, got st=%+v err=%v", st, err)
		}
		if _, statErr := os.Stat(ActiveKitFilePath(env.toolsRoot)); !os.IsNotExist(statErr) {
			t.Fatalf("active.json must not exist after bad signature")
		}
	})

	t.Run("tampered tarball bytes rejected fail-closed", func(t *testing.T) {
		env := setupKitUpdaterTestEnv(t, "0.1.0.dev111")
		arch := buildRunnableKitArchive(t, "0.1.0.dev120", strings.Repeat("b", 40), fakeKitPythonConfig{})
		rawManifest, sig := signKitManifestForArchive(t, env.signer, KitChannelNext, 120, arch, nil, nil)
		tampered := slices.Clone(arch.archiveBytes)
		tampered[len(tampered)-1] ^= 0xff

		target := CurrentKitTarget()
		ts := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			switch r.URL.Path {
			case "/cli/localmodels/channels/next/manifest.json":
				_, _ = w.Write(rawManifest)
			case "/cli/localmodels/channels/next/manifest.json.sig":
				_, _ = w.Write([]byte(sig))
			case "/cli/localmodels/" + arch.version + "/" + target + ".tgz":
				_, _ = w.Write(tampered)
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
			UpdateChannel:      KitChannelNext,
			PublicKeys:         env.signer.publicKeys(),
			HTTPClient:         newRoutedTLSClient(ts),
			DisableNpmFallback: true,
			DisableAutoCheck:   true,
		})
		defer updater.Close()

		st, err := updater.Apply(context.Background(), KitApplyOptions{})
		if err == nil || st.State != KitUpdateStateFailed || st.ErrorCode != "checksum_mismatch" {
			t.Fatalf("expected checksum_mismatch failure, got st=%+v err=%v", st, err)
		}
		if _, statErr := os.Stat(ActiveKitFilePath(env.toolsRoot)); !os.IsNotExist(statErr) {
			t.Fatalf("active.json must not exist after tampered tarball")
		}
	})

	t.Run("tar traversal and bad manifestSha256 rejected before active.json", func(t *testing.T) {
		env := setupKitUpdaterTestEnv(t, "0.1.0.dev111")
		badTarPath := filepath.Join(t.TempDir(), "escape.tgz")
		badSHA, badSize := writeTarGzFixture(t, badTarPath, []tarFixtureEntry{
			{Name: "../escape.txt", Body: []byte("evil")},
		})
		badBytes, _ := os.ReadFile(badTarPath)
		arch := builtTestKitArchive{
			version:        "0.1.0.dev120",
			npmVersion:     "0.1.0-dev.120",
			commit:         strings.Repeat("c", 40),
			sha256:         badSHA,
			bytes:          badSize,
			manifestSHA256: strings.Repeat("d", 64),
			archiveBytes:   badBytes,
		}
		rawManifest, sig := signKitManifestForArchive(t, env.signer, KitChannelNext, 120, arch, nil, nil)
		target := CurrentKitTarget()
		ts := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			switch r.URL.Path {
			case "/cli/localmodels/channels/next/manifest.json":
				_, _ = w.Write(rawManifest)
			case "/cli/localmodels/channels/next/manifest.json.sig":
				_, _ = w.Write([]byte(sig))
			case "/cli/localmodels/" + arch.version + "/" + target + ".tgz":
				_, _ = w.Write(badBytes)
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
			UpdateChannel:      KitChannelNext,
			PublicKeys:         env.signer.publicKeys(),
			HTTPClient:         newRoutedTLSClient(ts),
			DisableNpmFallback: true,
			DisableAutoCheck:   true,
		})
		defer updater.Close()

		st, err := updater.Apply(context.Background(), KitApplyOptions{})
		if err == nil || st.State != KitUpdateStateFailed || st.ErrorCode != "unpack_verify_failed" {
			t.Fatalf("expected unpack_verify_failed, got st=%+v err=%v", st, err)
		}
		if _, statErr := os.Stat(ActiveKitFilePath(env.toolsRoot)); !os.IsNotExist(statErr) {
			t.Fatalf("active.json must not exist after tar traversal rejection")
		}
	})
}

func TestKitUpdaterWaitingForJobsDefersWhilePreservingActiveLLMLeases(t *testing.T) {
	env := setupKitUpdaterTestEnv(t, "0.1.0.dev111")
	lib := New(Options{ToolHandle: env.handle, JobDirectory: filepath.Join(t.TempDir(), "jobs")})
	defer lib.Close()
	speech := NewSpeech(SpeechOptions{ToolHandle: env.handle})
	defer speech.Close()
	tts := NewTts(TtsOptions{ToolHandle: env.handle})
	defer tts.Close()

	// Seed an active LLM inference lease + runtime-index healthURL — must NEVER block or be disturbed.
	runtimeIndex, err := json.Marshal(map[string]any{
		"schema": runtimeIndexSchemaV1,
		"models": []map[string]any{
			{
				"id":         "qwen3-4b:Q4_K_M",
				"state":      "loaded",
				"pool":       "system",
				"engine":     "llama.cpp",
				"base_url":   "http://127.0.0.1:18080/v1",
				"health_url": "http://127.0.0.1:18080/health",
			},
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(env.stateDir, runtimeIndexFilename), runtimeIndex, 0o600); err != nil {
		t.Fatal(err)
	}
	lib.mu.Lock()
	lib.activity["qwen3-4b:Q4_K_M"] = &modelActivity{activeLeases: 2, lastUsedAt: time.Now()}
	lib.healthURLs["qwen3-4b:Q4_K_M"] = cachedHealthEndpoint{baseURL: "http://127.0.0.1:18080/v1", healthURL: "http://127.0.0.1:18080/health"}
	// Seed an active download CLI job — MUST defer activation in waiting_for_jobs!
	lib.jobs["qwen3-8b:Q4_K_M"] = &job{action: Action{Name: ActionDownload, Model: "qwen3-8b:Q4_K_M"}}
	lib.mu.Unlock()

	// Also verify SpeechLibrary and TtsLibrary ActiveJobCount helpers directly.
	speech.mu.Lock()
	speech.jobs["asr-1"] = 1
	speech.mu.Unlock()
	tts.mu.Lock()
	tts.jobs["tts-1"] = 1
	tts.mu.Unlock()
	if lib.ActiveJobCount() != 1 || speech.ActiveJobCount() != 1 || tts.ActiveJobCount() != 1 {
		t.Fatalf("ActiveJobCount mismatch: lib=%d speech=%d tts=%d", lib.ActiveJobCount(), speech.ActiveJobCount(), tts.ActiveJobCount())
	}
	speech.mu.Lock()
	delete(speech.jobs, "asr-1")
	speech.mu.Unlock()
	tts.mu.Lock()
	delete(tts.jobs, "tts-1")
	tts.mu.Unlock()

	arch := buildRunnableKitArchive(t, "0.1.0.dev125", strings.Repeat("e", 40), fakeKitPythonConfig{})
	rawManifest, sig := signKitManifestForArchive(t, env.signer, KitChannelNext, 125, arch, nil, nil)
	target := CurrentKitTarget()
	ts := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/cli/localmodels/channels/next/manifest.json":
			_, _ = w.Write(rawManifest)
		case "/cli/localmodels/channels/next/manifest.json.sig":
			_, _ = w.Write([]byte(sig))
		case "/cli/localmodels/" + arch.version + "/" + target + ".tgz":
			_, _ = w.Write(arch.archiveBytes)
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
		Library:            lib,
		Speech:             speech,
		Tts:                tts,
		LingerVersion:      "0.2.5",
		DaemonVersion:      "0.75.0",
		UpdateChannel:      KitChannelNext,
		PublicKeys:         env.signer.publicKeys(),
		HTTPClient:         newRoutedTLSClient(ts),
		DisableNpmFallback: true,
		DisableAutoCheck:   true,
		JobPollInterval:    20 * time.Millisecond,
		JobWaitTimeout:     5 * time.Second,
	})
	defer updater.Close()

	waitingCh := make(chan struct{}, 1)
	updater.OnStatus(func(st KitUpdateStatus) {
		if st.State == KitUpdateStateWaitingForJobs {
			select {
			case waitingCh <- struct{}{}:
			default:
			}
		}
	})

	type applyRes struct {
		st  KitUpdateStatus
		err error
	}
	done := make(chan applyRes, 1)
	go func() {
		st, err := updater.Apply(context.Background(), KitApplyOptions{})
		done <- applyRes{st: st, err: err}
	}()

	select {
	case <-waitingCh:
	case <-time.After(5 * time.Second):
		t.Fatal("timed out waiting for waiting_for_jobs state")
	}

	// Ensure activation has NOT swapped ToolHandle while the CLI download job is active.
	if env.handle.Generation() != 1 {
		t.Fatalf("ToolHandle swapped prematurely while CLI job was running (gen=%d)", env.handle.Generation())
	}

	// Finish the CLI job while keeping active LLM inference leases untouched!
	lib.mu.Lock()
	delete(lib.jobs, "qwen3-8b:Q4_K_M")
	lib.mu.Unlock()

	res := <-done
	if res.err != nil || res.st.State != KitUpdateStateUpToDate || res.st.CurrentVersion != "0.1.0.dev125" {
		t.Fatalf("Apply after job drain failed: st=%+v err=%v", res.st, res.err)
	}
	if env.handle.Generation() != 2 {
		t.Fatalf("expected ToolHandle generation 2, got %d", env.handle.Generation())
	}

	// Verify active LLM lease and healthURL survived hot-swap untouched!
	lib.mu.Lock()
	act := lib.activity["qwen3-4b:Q4_K_M"]
	health := lib.healthURLs["qwen3-4b:Q4_K_M"]
	lib.mu.Unlock()
	if act == nil || act.activeLeases != 2 || health.healthURL != "http://127.0.0.1:18080/health" {
		t.Fatalf("active LLM leases or healthURL disturbed by hot-swap: act=%+v health=%+v", act, health)
	}
}

func TestKitUpdaterHotSwapMigrateCacheInvalidationAndPruneSafety(t *testing.T) {
	env := setupKitUpdaterTestEnv(t, "0.1.0.dev111")
	lib := New(Options{ToolHandle: env.handle, JobDirectory: filepath.Join(t.TempDir(), "jobs")})
	defer lib.Close()
	speech := NewSpeech(SpeechOptions{ToolHandle: env.handle})
	defer speech.Close()
	tts := NewTts(TtsOptions{ToolHandle: env.handle})
	defer tts.Close()

	// Seed Speech/TTS support caches and TTS voicesCache on gen 1.
	gen1 := env.handle.Generation()
	speech.setSpeechSupport(gen1, speechSupportNo, "0.1.0.dev111")
	tts.setTtsSupport(gen1, speechSupportYes, "0.1.0.dev111")
	tts.mu.Lock()
	tts.voicesCacheVersion = "0.1.0.dev111"
	tts.voicesCache = map[string][]wire.LocalTtsVoice{"m1": {{ID: "v1", Name: "V1"}}}
	tts.mu.Unlock()

	// Plant two extra old unreferenced kit dirs to verify prune safety when kit migrate
	// reports skipped_running.
	oldUnref1 := filepath.Join(env.toolsRoot, strings.Repeat("1", 64))
	oldUnref2 := filepath.Join(env.toolsRoot, strings.Repeat("2", 64))
	for _, d := range []string{oldUnref1, oldUnref2} {
		if err := os.MkdirAll(d, 0o700); err != nil {
			t.Fatal(err)
		}
	}

	migrateLog := filepath.Join(t.TempDir(), "migrate.log")
	arch := buildRunnableKitArchive(t, "0.1.0.dev126", strings.Repeat("f", 40), fakeKitPythonConfig{
		MigrateJSON:    `{"migrated":["m1"],"skipped_running":["running-llm"],"errors":[]}`,
		MigrateLogFile: migrateLog,
	})
	rawManifest, sig := signKitManifestForArchive(t, env.signer, KitChannelNext, 126, arch, nil, nil)
	target := CurrentKitTarget()
	ts := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/cli/localmodels/channels/next/manifest.json":
			_, _ = w.Write(rawManifest)
		case "/cli/localmodels/channels/next/manifest.json.sig":
			_, _ = w.Write([]byte(sig))
		case "/cli/localmodels/" + arch.version + "/" + target + ".tgz":
			_, _ = w.Write(arch.archiveBytes)
		default:
			http.NotFound(w, r)
		}
	}))
	defer ts.Close()

	var updatedConfigPy, updatedConfigMod string
	updater := NewKitUpdater(KitUpdaterOptions{
		ToolHandle:     env.handle,
		BundledTool:    env.bundled,
		ToolsRoot:      env.toolsRoot,
		StateDirectory: env.stateDir,
		BaseDirectory:  env.baseDir,
		Library:        lib,
		Speech:         speech,
		Tts:            tts,
		LingerVersion:  "0.2.5",
		DaemonVersion:  "0.75.0",
		UpdateChannel:  KitChannelNext,
		PublicKeys:     env.signer.publicKeys(),
		HTTPClient:     newRoutedTLSClient(ts),
		UpdateComputerConfig: func(py, mod string) error {
			updatedConfigPy = py
			updatedConfigMod = mod
			return nil
		},
		DisableNpmFallback: true,
		DisableAutoCheck:   true,
	})
	defer updater.Close()

	st, err := updater.Apply(context.Background(), KitApplyOptions{})
	if err != nil {
		t.Fatalf("Apply: %v", err)
	}
	if st.State != KitUpdateStateUpToDate || st.CurrentOrigin != KitOriginActive || st.LastAppliedAt == "" {
		t.Fatalf("unexpected status after hot-swap: %+v", st)
	}
	if env.handle.Generation() != gen1+1 {
		t.Fatalf("ToolHandle generation = %d, want %d", env.handle.Generation(), gen1+1)
	}
	cur := env.handle.Current()
	if updatedConfigPy != cur.Python || updatedConfigMod != cur.ModuleDirectory {
		t.Fatalf("computer.json callback got (%q, %q), want (%q, %q)", updatedConfigPy, updatedConfigMod, cur.Python, cur.ModuleDirectory)
	}
	if _, err := ReadVerifiedActiveKit(env.toolsRoot, VerifyKitManifestOptions{
		PublicKeys:    env.signer.publicKeys(),
		LingerVersion: "0.2.5",
		DaemonVersion: "0.75.0",
	}); err != nil {
		t.Fatalf("active.json did not verify after swap: %v", err)
	}
	if raw, err := os.ReadFile(migrateLog); err != nil || !strings.Contains(string(raw), "--base-dir "+env.baseDir) {
		t.Fatalf("expected kit migrate invocation with real base-dir, got %q err=%v", string(raw), err)
	}

	// Verify Speech/TTS caches invalidated.
	if sState, _ := speech.speechSupportSnapshot(); sState != speechSupportUnknown {
		t.Fatalf("speech cache not invalidated: %v", sState)
	}
	if tState, _ := tts.ttsSupportSnapshot(); tState != speechSupportUnknown {
		t.Fatalf("tts cache not invalidated: %v", tState)
	}
	tts.mu.Lock()
	voicesLeft := len(tts.voicesCache)
	tts.mu.Unlock()
	if voicesLeft != 0 {
		t.Fatalf("tts voicesCache not cleared: %d entries left", voicesLeft)
	}

	// Because kit migrate reported skipped_running, old kits MUST NOT have been pruned!
	for _, kept := range []string{env.bundledDir, oldUnref1, oldUnref2} {
		if _, err := os.Stat(kept); err != nil {
			t.Fatalf("kit dir %s was unexpectedly pruned while skipped_running was non-empty: %v", kept, err)
		}
	}
}

func TestKitUpdaterAutoRollbackRejectedAndForceRetry(t *testing.T) {
	env := setupKitUpdaterTestEnv(t, "0.1.0.dev111")
	lib := New(Options{ToolHandle: env.handle, JobDirectory: filepath.Join(t.TempDir(), "jobs")})
	defer lib.Close()

	// Build a kit whose isolated smoke test PASSES (temp state dir), but whose
	// live `library status` against env.stateDir FAILS with exit 1 (TOOL_FAILED)!
	brokenLiveArch := buildRunnableKitArchive(t, "0.1.0.dev130", strings.Repeat("a", 40), fakeKitPythonConfig{
		LiveStateDir:   env.stateDir,
		LiveStatusExit: 1,
	})
	rawBroken, sigBroken := signKitManifestForArchive(t, env.signer, KitChannelNext, 130, brokenLiveArch, nil, nil)

	// Also build a repaired archive for the same version or retry check (to test ForceRetry).
	target := CurrentKitTarget()
	ts := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/cli/localmodels/channels/next/manifest.json":
			_, _ = w.Write(rawBroken)
		case "/cli/localmodels/channels/next/manifest.json.sig":
			_, _ = w.Write([]byte(sigBroken))
		case "/cli/localmodels/" + brokenLiveArch.version + "/" + target + ".tgz":
			_, _ = w.Write(brokenLiveArch.archiveBytes)
		default:
			http.NotFound(w, r)
		}
	}))
	defer ts.Close()

	var configHistory []string
	updater := NewKitUpdater(KitUpdaterOptions{
		ToolHandle:     env.handle,
		BundledTool:    env.bundled,
		ToolsRoot:      env.toolsRoot,
		StateDirectory: env.stateDir,
		BaseDirectory:  env.baseDir,
		Library:        lib,
		LingerVersion:  "0.2.5",
		DaemonVersion:  "0.75.0",
		UpdateChannel:  KitChannelNext,
		PublicKeys:     env.signer.publicKeys(),
		HTTPClient:     newRoutedTLSClient(ts),
		UpdateComputerConfig: func(py, _ string) error {
			configHistory = append(configHistory, py)
			return nil
		},
		DisableNpmFallback: true,
		DisableAutoCheck:   true,
	})
	defer updater.Close()

	st, err := updater.Apply(context.Background(), KitApplyOptions{})
	if err == nil {
		t.Fatalf("expected live verify rollback error, got status=%+v", st)
	}
	if st.State != KitUpdateStateRolledBack ||
		st.RolledBackFrom != "0.1.0.dev130" ||
		st.RolledBackTo != "0.1.0.dev111" ||
		st.ErrorCode != "live_verify_failed" {
		t.Fatalf("unexpected rollback status: %+v", st)
	}
	// Verify ToolHandle, active.json, and computer.json reverted cleanly back to bundled!
	if cur := env.handle.Current(); cur == nil || cur.Python != env.bundled.Python || env.handle.ActiveOrigin() != KitOriginBundled {
		t.Fatalf("ToolHandle did not roll back to bundled: cur=%+v origin=%q", cur, env.handle.ActiveOrigin())
	}
	if _, statErr := os.Stat(ActiveKitFilePath(env.toolsRoot)); !os.IsNotExist(statErr) {
		t.Fatalf("active.json should be removed when rolling back to bundled")
	}
	if len(configHistory) != 2 || configHistory[1] != env.bundled.Python {
		t.Fatalf("expected computer.json updated then reverted to bundled, got %v", configHistory)
	}
	if !IsKitRejected(env.toolsRoot, "0.1.0.dev130", brokenLiveArch.sha256) {
		t.Fatalf("expected 0.1.0.dev130 to be recorded in rejected.json")
	}
	if snap := lib.Snapshot(); snap == nil || !snap.Available {
		t.Fatalf("expected Library.Refresh after rollback to restore available snapshot, got %+v", snap)
	}

	// Next non-forced Check MUST skip the rejected version and report up_to_date.
	st, err = updater.Check(context.Background(), KitCheckOptions{})
	if err != nil || st.State != KitUpdateStateUpToDate {
		t.Fatalf("expected rejected version skipped on normal Check, got st=%+v err=%v", st, err)
	}

	// ForceRetry: true MUST surface the rejected version again!
	st, err = updater.Check(context.Background(), KitCheckOptions{ForceRetry: true})
	if err != nil || st.State != KitUpdateStateAvailable || st.AvailableVersion != "0.1.0.dev130" {
		t.Fatalf("expected ForceRetry Check to surface rejected version, got st=%+v err=%v", st, err)
	}

	// Simulate a healed kit on ForceRetry Apply (replacing the broken live status
	// gate) and confirm Apply succeeds and clears rejected.json.
	healedArch := buildRunnableKitArchive(t, "0.1.0.dev131", strings.Repeat("b", 40), fakeKitPythonConfig{})
	if err := RecordRejectedKit(env.toolsRoot, RejectedKitEntry{
		Version: healedArch.version,
		SHA256:  healedArch.sha256,
		Reason:  "transient_failure",
	}); err != nil {
		t.Fatal(err)
	}
	rawHealed, sigHealed := signKitManifestForArchive(t, env.signer, KitChannelNext, 131, healedArch, nil, nil)
	healedTS := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/cli/localmodels/channels/next/manifest.json":
			_, _ = w.Write(rawHealed)
		case "/cli/localmodels/channels/next/manifest.json.sig":
			_, _ = w.Write([]byte(sigHealed))
		case "/cli/localmodels/" + healedArch.version + "/" + target + ".tgz":
			_, _ = w.Write(healedArch.archiveBytes)
		default:
			http.NotFound(w, r)
		}
	}))
	defer healedTS.Close()

	retryUpdater := NewKitUpdater(KitUpdaterOptions{
		ToolHandle:         env.handle,
		BundledTool:        env.bundled,
		ToolsRoot:          env.toolsRoot,
		StateDirectory:     env.stateDir,
		BaseDirectory:      env.baseDir,
		Library:            lib,
		LingerVersion:      "0.2.5",
		DaemonVersion:      "0.75.0",
		UpdateChannel:      KitChannelNext,
		PublicKeys:         env.signer.publicKeys(),
		HTTPClient:         newRoutedTLSClient(healedTS),
		DisableNpmFallback: true,
		DisableAutoCheck:   true,
	})
	defer retryUpdater.Close()

	st, err = retryUpdater.Apply(context.Background(), KitApplyOptions{ForceRetry: true})
	if err != nil || st.State != KitUpdateStateUpToDate || st.CurrentVersion != healedArch.version {
		t.Fatalf("ForceRetry Apply failed: st=%+v err=%v", st, err)
	}
	if IsKitRejected(env.toolsRoot, healedArch.version, healedArch.sha256) {
		t.Fatalf("expected successful ForceRetry Apply to clear %s from rejected.json", healedArch.version)
	}
}

func TestKitUpdaterManualRollbackRestoresPreviousAndBundled(t *testing.T) {
	env := setupKitUpdaterTestEnv(t, "0.1.0.dev111")
	lib := New(Options{ToolHandle: env.handle, JobDirectory: filepath.Join(t.TempDir(), "jobs")})
	defer lib.Close()

	v115 := buildRunnableKitArchive(t, "0.1.0.dev115", strings.Repeat("5", 40), fakeKitPythonConfig{})
	raw115, sig115 := signKitManifestForArchive(t, env.signer, KitChannelNext, 115, v115, nil, nil)
	v118 := buildRunnableKitArchive(t, "0.1.0.dev118", strings.Repeat("8", 40), fakeKitPythonConfig{})
	raw118, sig118 := signKitManifestForArchive(t, env.signer, KitChannelNext, 118, v118, nil, nil)

	var stage atomic.Int32
	target := CurrentKitTarget()
	ts := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/cli/localmodels/channels/next/manifest.json":
			if stage.Load() == 0 {
				_, _ = w.Write(raw115)
			} else {
				_, _ = w.Write(raw118)
			}
		case "/cli/localmodels/channels/next/manifest.json.sig":
			if stage.Load() == 0 {
				_, _ = w.Write([]byte(sig115))
			} else {
				_, _ = w.Write([]byte(sig118))
			}
		case "/cli/localmodels/" + v115.version + "/" + target + ".tgz":
			_, _ = w.Write(v115.archiveBytes)
		case "/cli/localmodels/" + v118.version + "/" + target + ".tgz":
			_, _ = w.Write(v118.archiveBytes)
		default:
			http.NotFound(w, r)
		}
	}))
	defer ts.Close()

	var lastConfigPy string
	updater := NewKitUpdater(KitUpdaterOptions{
		ToolHandle:     env.handle,
		BundledTool:    env.bundled,
		ToolsRoot:      env.toolsRoot,
		StateDirectory: env.stateDir,
		BaseDirectory:  env.baseDir,
		Library:        lib,
		LingerVersion:  "0.2.5",
		DaemonVersion:  "0.75.0",
		UpdateChannel:  KitChannelNext,
		PublicKeys:     env.signer.publicKeys(),
		HTTPClient:     newRoutedTLSClient(ts),
		UpdateComputerConfig: func(py, _ string) error {
			lastConfigPy = py
			return nil
		},
		DisableNpmFallback: true,
		DisableAutoCheck:   true,
	})
	defer updater.Close()

	// Apply dev115, then dev118 (so active.json.Previous == dev115).
	if st, err := updater.Apply(context.Background(), KitApplyOptions{}); err != nil || st.CurrentVersion != "0.1.0.dev115" {
		t.Fatalf("Apply v115: st=%+v err=%v", st, err)
	}
	v115Py := env.handle.Current().Python

	stage.Store(1)
	if st, err := updater.Apply(context.Background(), KitApplyOptions{}); err != nil || st.CurrentVersion != "0.1.0.dev118" {
		t.Fatalf("Apply v118: st=%+v err=%v", st, err)
	}

	// First Rollback: v118 -> v115 (previous active snapshot).
	st, err := updater.Rollback(context.Background())
	if err != nil {
		t.Fatalf("Rollback v118->v115: %v", err)
	}
	if st.State != KitUpdateStateRolledBack || st.RolledBackFrom != "0.1.0.dev118" || st.RolledBackTo != "0.1.0.dev115" || st.CurrentOrigin != KitOriginActive {
		t.Fatalf("unexpected rollback status: %+v", st)
	}
	if env.handle.Current().Python != v115Py || lastConfigPy != v115Py {
		t.Fatalf("expected python=%q after rollback, got handle=%q cfg=%q", v115Py, env.handle.Current().Python, lastConfigPy)
	}
	if !IsKitRejected(env.toolsRoot, "0.1.0.dev118", v118.sha256) {
		t.Fatalf("expected manually rolled-back v118 recorded in rejected.json")
	}

	// Second Rollback: v115 (Previous == nil) -> bundled dev111 (clears active.json).
	st, err = updater.Rollback(context.Background())
	if err != nil {
		t.Fatalf("Rollback v115->bundled: %v", err)
	}
	if st.State != KitUpdateStateRolledBack || st.RolledBackFrom != "0.1.0.dev115" || st.RolledBackTo != "0.1.0.dev111" || st.CurrentOrigin != KitOriginBundled {
		t.Fatalf("unexpected bundled rollback status: %+v", st)
	}
	if env.handle.Current().Python != env.bundled.Python || lastConfigPy != env.bundled.Python {
		t.Fatalf("expected bundled python after second rollback")
	}
	if _, statErr := os.Stat(ActiveKitFilePath(env.toolsRoot)); !os.IsNotExist(statErr) {
		t.Fatalf("expected active.json cleared after rolling back to bundled")
	}
}

func TestKitUpdaterDevOverrideDisabledAndDismiss(t *testing.T) {
	env := setupKitUpdaterTestEnv(t, "0.1.0.dev111")
	var hits atomic.Int32
	ts := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		hits.Add(1)
		w.WriteHeader(http.StatusOK)
	}))
	defer ts.Close()

	devHandle := NewToolHandleWithOrigin(env.bundled, KitOriginDev)
	devUpdater := NewKitUpdater(KitUpdaterOptions{
		ToolHandle:     devHandle,
		BundledTool:    env.bundled,
		ToolsRoot:      env.toolsRoot,
		StateDirectory: env.stateDir,
		Environment:    map[string]string{"LINGER_LOCALMODELS_DEV_PYTHON": env.bundled.Python},
		HTTPClient:     newRoutedTLSClient(ts),
		InitialDelay:   10 * time.Millisecond,
		InitialJitter:  -1,
	})
	defer devUpdater.Close()

	devUpdater.Start(context.Background())
	devUpdater.Close()
	if devUpdater.started {
		t.Fatal("expected disabled dev updater not to start background poller")
	}
	if hits.Load() != 0 {
		t.Fatalf("dev updater polled %d times; expected 0", hits.Load())
	}
	if st := devUpdater.Status(); st.State != KitUpdateStateDisabled || st.CurrentOrigin != KitOriginDev || st.AutoCheckEnabled {
		t.Fatalf("unexpected dev status: %+v", st)
	}
	if _, err := devUpdater.Check(context.Background(), KitCheckOptions{}); err == nil {
		t.Fatal("expected Check error when disabled")
	}
	if _, err := devUpdater.Apply(context.Background(), KitApplyOptions{}); err == nil {
		t.Fatal("expected Apply error when disabled")
	}

	// Verify Dismiss clears failed/notice status cleanly on an enabled updater.
	enabled := NewKitUpdater(KitUpdaterOptions{
		ToolHandle:         env.handle,
		BundledTool:        env.bundled,
		ToolsRoot:          env.toolsRoot,
		StateDirectory:     env.stateDir,
		HTTPClient:         newRoutedTLSClient(ts),
		DisableNpmFallback: true,
		DisableAutoCheck:   true,
	})
	defer enabled.Close()
	_, _ = enabled.Check(context.Background(), KitCheckOptions{FeedURL: "http://insecure.example.com"})
	if enabled.Status().State != KitUpdateStateFailed {
		t.Fatalf("expected failed state before Dismiss, got %+v", enabled.Status())
	}
	dismissed := enabled.Dismiss()
	if dismissed.State != KitUpdateStateIdle || dismissed.ErrorCode != "" || dismissed.ErrorMessage != "" {
		t.Fatalf("expected clean idle state after Dismiss, got %+v", dismissed)
	}
}

func TestKitUpdaterRollbackAcrossRestartPreservesBundledBaseline(t *testing.T) {
	env := setupKitUpdaterTestEnv(t, "0.1.0.dev111")
	v2Arch := buildRunnableKitArchive(t, "0.1.0.dev120", strings.Repeat("2", 40), fakeKitPythonConfig{})
	rawV2, sigV2 := signKitManifestForArchive(t, env.signer, KitChannelNext, 120, v2Arch, nil, nil)

	ts := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/cli/localmodels/channels/next/manifest.json":
			_, _ = w.Write(rawV2)
		case "/cli/localmodels/channels/next/manifest.json.sig":
			_, _ = w.Write([]byte(sigV2))
		case "/cli/localmodels/0.1.0.dev120/" + CurrentKitTarget() + ".tgz":
			_, _ = w.Write(v2Arch.archiveBytes)
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer ts.Close()

	configPython := env.bundled.Python
	configModule := env.bundled.ModuleDirectory
	updater1 := NewKitUpdater(KitUpdaterOptions{
		ToolHandle:         env.handle,
		BundledTool:        env.bundled,
		ToolsRoot:          env.toolsRoot,
		StateDirectory:     env.stateDir,
		BaseDirectory:      env.baseDir,
		LingerVersion:      "0.2.5",
		DaemonVersion:      "0.2.5",
		UpdateChannel:      KitChannelNext,
		PublicKeys:         env.signer.publicKeys(),
		HTTPClient:         newRoutedTLSClient(ts),
		DisableNpmFallback: true,
		DisableAutoCheck:   true,
		UpdateComputerConfig: func(py, mod string) error {
			configPython = py
			configModule = mod
			return nil
		},
	})
	defer updater1.Close()

	st, err := updater1.Apply(context.Background(), KitApplyOptions{})
	if err != nil {
		t.Fatalf("initial Apply failed: %v (status=%+v)", err, st)
	}
	if !strings.Contains(configPython, v2Arch.sha256) {
		t.Fatalf("expected computer.json python updated to v2, got %q", configPython)
	}

	// Simulate a Daemon restart where computer.json now points at v2 and
	// active.json has Previous == nil.
	restartedCfgTool := &Tool{
		Python:          configPython,
		ModuleDirectory: configModule,
		StateDirectory:  env.stateDir,
		BaseDirectory:   env.baseDir,
	}
	res := ResolveEffectiveKit(env.toolsRoot, restartedCfgTool, ResolveEffectiveKitOptions{
		VerifyKitManifestOptions: VerifyKitManifestOptions{
			PublicKeys:    env.signer.publicKeys(),
			LingerVersion: "0.2.5",
			DaemonVersion: "0.2.5",
		},
		UpdateChannel: KitChannelNext,
	})
	if res.Origin != KitOriginActive || res.BundledTool == nil || res.BundledTool.Python != env.bundled.Python {
		t.Fatalf("expected restart resolution to recover bundled v1 baseline, got %+v", res)
	}
	restartedHandle := NewToolHandleWithOrigin(res.Tool, res.Origin)
	updater2 := NewKitUpdater(KitUpdaterOptions{
		ToolHandle:         restartedHandle,
		BundledTool:        restartedCfgTool, // even if caller passes overwritten computer.json tool
		ToolsRoot:          env.toolsRoot,
		StateDirectory:     env.stateDir,
		BaseDirectory:      env.baseDir,
		LingerVersion:      "0.2.5",
		DaemonVersion:      "0.2.5",
		UpdateChannel:      KitChannelNext,
		PublicKeys:         env.signer.publicKeys(),
		HTTPClient:         newRoutedTLSClient(ts),
		DisableNpmFallback: true,
		DisableAutoCheck:   true,
		UpdateComputerConfig: func(py, mod string) error {
			configPython = py
			configModule = mod
			return nil
		},
	})
	defer updater2.Close()

	rbStatus, rbErr := updater2.Rollback(context.Background())
	if rbErr != nil {
		t.Fatalf("Rollback after restart failed: %v (status=%+v)", rbErr, rbStatus)
	}
	if rbStatus.State != KitUpdateStateRolledBack || rbStatus.RolledBackFrom != "0.1.0.dev120" || rbStatus.RolledBackTo != "0.1.0.dev111" {
		t.Fatalf("unexpected rollback status after restart: %+v", rbStatus)
	}
	if restartedHandle.Current().Python != env.bundled.Python || restartedHandle.ActiveOrigin() != KitOriginBundled {
		t.Fatalf("expected ToolHandle restored to bundled v1, got %q origin=%s", restartedHandle.Current().Python, restartedHandle.ActiveOrigin())
	}
	if configPython != env.bundled.Python || configModule != env.bundled.ModuleDirectory {
		t.Fatalf("expected computer.json reverted to bundled v1, got py=%q mod=%q", configPython, configModule)
	}
	if _, err := os.Stat(ActiveKitFilePath(env.toolsRoot)); !os.IsNotExist(err) {
		t.Fatalf("expected active.json cleared after rollback to bundled, stat err=%v", err)
	}
	if !IsKitRejected(env.toolsRoot, "0.1.0.dev120", v2Arch.sha256) {
		t.Fatal("expected rolled-back v2 recorded in rejected.json")
	}
}

func TestKitUpdaterVerifyLiveSwapAbortsOnStopAllWithoutRejecting(t *testing.T) {
	for _, warmCache := range []bool{true, false} {
		name := "cold_cache"
		if warmCache {
			name = "warm_cache"
		}
		t.Run(name, func(t *testing.T) {
			env := setupKitUpdaterTestEnv(t, "0.1.0.dev111")
			syncDir := t.TempDir()
			migrateMarker := filepath.Join(syncDir, "migrate-started")
			migrateResume := filepath.Join(syncDir, "migrate-resume")

			v2Arch := buildRunnableKitArchive(t, "0.1.0.dev120", strings.Repeat("2", 40), fakeKitPythonConfig{
				MigrateLogFile:  migrateMarker,
				MigrateWaitFile: migrateResume,
			})
			rawV2, sigV2 := signKitManifestForArchive(t, env.signer, KitChannelNext, 120, v2Arch, nil, nil)

			ts := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				switch r.URL.Path {
				case "/cli/localmodels/channels/next/manifest.json":
					_, _ = w.Write(rawV2)
				case "/cli/localmodels/channels/next/manifest.json.sig":
					_, _ = w.Write([]byte(sigV2))
				case "/cli/localmodels/0.1.0.dev120/" + CurrentKitTarget() + ".tgz":
					_, _ = w.Write(v2Arch.archiveBytes)
				default:
					w.WriteHeader(http.StatusNotFound)
				}
			}))
			defer ts.Close()

			lib := New(Options{
				ToolHandle:   env.handle,
				JobDirectory: t.TempDir(),
				Publish:      func(wire.LocalModelsSnapshot) {},
			})
			defer lib.Close()
			if warmCache {
				snap := lib.Refresh(context.Background())
				if !snap.Available {
					t.Fatalf("expected warm cache snapshot available, got %+v", snap)
				}
			}

			configPython := env.bundled.Python
			updater := NewKitUpdater(KitUpdaterOptions{
				ToolHandle:         env.handle,
				BundledTool:        env.bundled,
				ToolsRoot:          env.toolsRoot,
				StateDirectory:     env.stateDir,
				BaseDirectory:      env.baseDir,
				LingerVersion:      "0.2.5",
				DaemonVersion:      "0.2.5",
				UpdateChannel:      KitChannelNext,
				Library:            lib,
				PublicKeys:         env.signer.publicKeys(),
				HTTPClient:         newRoutedTLSClient(ts),
				DisableNpmFallback: true,
				DisableAutoCheck:   true,
				UpdateComputerConfig: func(py, _ string) error {
					configPython = py
					return nil
				},
			})
			defer updater.Close()

			type applyRes struct {
				status KitUpdateStatus
				err    error
			}
			done := make(chan applyRes, 1)
			go func() {
				st, err := updater.Apply(context.Background(), KitApplyOptions{})
				done <- applyRes{status: st, err: err}
			}()

			// Wait until commitActivationLocked holds lifecycleMu and executes kit migrate.
			deadline := time.Now().Add(10 * time.Second)
			for time.Now().Before(deadline) {
				if _, err := os.Stat(migrateMarker); err == nil {
					break
				}
				time.Sleep(10 * time.Millisecond)
			}
			if _, err := os.Stat(migrateMarker); err != nil {
				t.Fatalf("kit migrate did not start: %v", err)
			}

			// Simulate StopAll entering beginStopAll() while lifecycleMu is held.
			endStop := lib.beginStopAll()
			if err := os.WriteFile(migrateResume, []byte("go"), 0o600); err != nil {
				endStop()
				t.Fatal(err)
			}

			res := <-done
			endStop()

			if res.err == nil {
				t.Fatalf("expected Apply to abort when StopAll started during activation (warmCache=%v), got status=%+v", warmCache, res.status)
			}
			if res.status.ErrorCode != "library_stopping" {
				t.Fatalf("expected error_code=library_stopping, got %+v (err=%v)", res.status, res.err)
			}
			if env.handle.Current().Python != env.bundled.Python || env.handle.ActiveOrigin() != KitOriginBundled {
				t.Fatalf("expected ToolHandle rolled back to v1, got %q origin=%s", env.handle.Current().Python, env.handle.ActiveOrigin())
			}
			if configPython != env.bundled.Python {
				t.Fatalf("expected computer.json restored to v1, got %q", configPython)
			}
			if _, err := os.Stat(ActiveKitFilePath(env.toolsRoot)); !os.IsNotExist(err) {
				t.Fatalf("expected active.json cleared on aborted activation, stat err=%v", err)
			}
			if IsKitRejected(env.toolsRoot, "0.1.0.dev120", v2Arch.sha256) {
				t.Fatal("healthy kit must NOT be blacklisted in rejected.json when StopAll interrupts activation")
			}
		})
	}
}

func TestKitUpdaterVerifyLiveSwapCanceledDoesNotRejectKit(t *testing.T) {
	env := setupKitUpdaterTestEnv(t, "0.1.0.dev111")
	syncDir := t.TempDir()
	liveMarker := filepath.Join(syncDir, "live-verify-started")
	liveNever := filepath.Join(syncDir, "live-verify-never-created")

	v2Arch := buildRunnableKitArchive(t, "0.1.0.dev120", strings.Repeat("2", 40), fakeKitPythonConfig{
		LiveStateDir:         env.stateDir,
		LiveStatusMarkerFile: liveMarker,
		LiveStatusWaitFile:   liveNever,
	})
	rawV2, sigV2 := signKitManifestForArchive(t, env.signer, KitChannelNext, 120, v2Arch, nil, nil)

	ts := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/cli/localmodels/channels/next/manifest.json":
			_, _ = w.Write(rawV2)
		case "/cli/localmodels/channels/next/manifest.json.sig":
			_, _ = w.Write([]byte(sigV2))
		case "/cli/localmodels/0.1.0.dev120/" + CurrentKitTarget() + ".tgz":
			_, _ = w.Write(v2Arch.archiveBytes)
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer ts.Close()

	lib := New(Options{
		ToolHandle:   env.handle,
		JobDirectory: t.TempDir(),
		Publish:      func(wire.LocalModelsSnapshot) {},
	})
	defer lib.Close()

	configPython := env.bundled.Python
	updater := NewKitUpdater(KitUpdaterOptions{
		ToolHandle:         env.handle,
		BundledTool:        env.bundled,
		ToolsRoot:          env.toolsRoot,
		StateDirectory:     env.stateDir,
		BaseDirectory:      env.baseDir,
		LingerVersion:      "0.2.5",
		DaemonVersion:      "0.2.5",
		UpdateChannel:      KitChannelNext,
		Library:            lib,
		PublicKeys:         env.signer.publicKeys(),
		HTTPClient:         newRoutedTLSClient(ts),
		DisableNpmFallback: true,
		DisableAutoCheck:   true,
		LiveVerifyTimeout:  10 * time.Second,
		UpdateComputerConfig: func(py, _ string) error {
			configPython = py
			return nil
		},
	})
	defer updater.Close()

	applyCtx, cancelApply := context.WithCancel(context.Background())
	defer cancelApply()

	type applyRes struct {
		status KitUpdateStatus
		err    error
	}
	done := make(chan applyRes, 1)
	go func() {
		st, err := updater.Apply(applyCtx, KitApplyOptions{})
		done <- applyRes{status: st, err: err}
	}()

	deadline := time.Now().Add(10 * time.Second)
	for time.Now().Before(deadline) {
		if _, err := os.Stat(liveMarker); err == nil {
			break
		}
		time.Sleep(10 * time.Millisecond)
	}
	if _, err := os.Stat(liveMarker); err != nil {
		t.Fatalf("live verify did not start: %v", err)
	}
	cancelApply()

	res := <-done
	if res.err == nil {
		t.Fatalf("expected canceled Apply to fail, got status=%+v", res.status)
	}
	if res.status.ErrorCode != "canceled" {
		t.Fatalf("expected error_code=canceled, got %+v (err=%v)", res.status, res.err)
	}
	if env.handle.Current().Python != env.bundled.Python || env.handle.ActiveOrigin() != KitOriginBundled {
		t.Fatalf("expected ToolHandle rolled back to v1, got %q origin=%s", env.handle.Current().Python, env.handle.ActiveOrigin())
	}
	if configPython != env.bundled.Python {
		t.Fatalf("expected computer.json restored to v1, got %q", configPython)
	}
	if IsKitRejected(env.toolsRoot, "0.1.0.dev120", v2Arch.sha256) {
		t.Fatal("healthy kit must NOT be blacklisted in rejected.json when caller cancels verifyLiveSwap")
	}
}

func TestKitUpdaterCloseCancelsAndWaitsForInFlightApply(t *testing.T) {
	env := setupKitUpdaterTestEnv(t, "0.1.0.dev111")
	v2Arch := buildRunnableKitArchive(t, "0.1.0.dev120", strings.Repeat("2", 40), fakeKitPythonConfig{})
	rawV2, sigV2 := signKitManifestForArchive(t, env.signer, KitChannelNext, 120, v2Arch, nil, nil)

	downloadStarted := make(chan struct{})
	downloadReleased := make(chan struct{})
	var closeOnce sync.Once
	ts := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/cli/localmodels/channels/next/manifest.json":
			_, _ = w.Write(rawV2)
		case "/cli/localmodels/channels/next/manifest.json.sig":
			_, _ = w.Write([]byte(sigV2))
		case "/cli/localmodels/0.1.0.dev120/" + CurrentKitTarget() + ".tgz":
			closeOnce.Do(func() { close(downloadStarted) })
			<-r.Context().Done()
			close(downloadReleased)
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer ts.Close()

	updater := NewKitUpdater(KitUpdaterOptions{
		ToolHandle:         env.handle,
		BundledTool:        env.bundled,
		ToolsRoot:          env.toolsRoot,
		StateDirectory:     env.stateDir,
		BaseDirectory:      env.baseDir,
		LingerVersion:      "0.2.5",
		DaemonVersion:      "0.2.5",
		UpdateChannel:      KitChannelNext,
		PublicKeys:         env.signer.publicKeys(),
		HTTPClient:         newRoutedTLSClient(ts),
		DisableNpmFallback: true,
		DisableAutoCheck:   true,
	})

	applyDone := make(chan error, 1)
	go func() {
		_, err := updater.Apply(context.Background(), KitApplyOptions{})
		applyDone <- err
	}()

	select {
	case <-downloadStarted:
	case <-time.After(5 * time.Second):
		t.Fatal("timed out waiting for download to start")
	}
	select {
	case err := <-applyDone:
		t.Fatalf("Apply returned early while download was blocked: %v", err)
	default:
	}

	updater.Close()
	updater.mu.Lock()
	busy := updater.opBusy
	updater.mu.Unlock()
	if busy {
		t.Fatal("Close() returned before in-flight Apply released updater op")
	}
	select {
	case <-downloadReleased:
	case <-time.After(2 * time.Second):
		t.Fatal("expected Close() to cancel in-flight download HTTP request")
	}
	select {
	case err := <-applyDone:
		if err == nil {
			t.Fatal("expected Apply to return cancellation error after Close")
		}
	case <-time.After(2 * time.Second):
		t.Fatal("timed out waiting for canceled Apply to return")
	}
	if _, err := updater.Check(context.Background(), KitCheckOptions{}); !errors.Is(err, context.Canceled) {
		t.Fatalf("expected Check after Close to return context.Canceled, got %v", err)
	}
}

func TestKitUpdaterDismissSerializesWithObserverOrder(t *testing.T) {
	env := setupKitUpdaterTestEnv(t, "0.1.0.dev111")
	ts := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusNotFound)
	}))
	defer ts.Close()

	updater := NewKitUpdater(KitUpdaterOptions{
		ToolHandle:         env.handle,
		BundledTool:        env.bundled,
		ToolsRoot:          env.toolsRoot,
		StateDirectory:     env.stateDir,
		HTTPClient:         newRoutedTLSClient(ts),
		DisableNpmFallback: true,
		DisableAutoCheck:   true,
	})
	defer updater.Close()

	_, _ = updater.Check(context.Background(), KitCheckOptions{FeedURL: "http://insecure.example.com"})

	idleEntered := make(chan struct{})
	releaseIdle := make(chan struct{})
	var mu sync.Mutex
	var observed []KitUpdateState
	updater.OnStatus(func(st KitUpdateStatus) {
		mu.Lock()
		observed = append(observed, st.State)
		mu.Unlock()
		if st.State == KitUpdateStateIdle {
			close(idleEntered)
			<-releaseIdle
		}
	})

	dismissDone := make(chan KitUpdateStatus, 1)
	go func() {
		dismissDone <- updater.Dismiss()
	}()

	select {
	case <-idleEntered:
	case <-time.After(5 * time.Second):
		t.Fatal("timed out waiting for Dismiss observer notification")
	}

	// Concurrent Check while Dismiss is notifying must see ErrKitUpdateInProgress
	// so observer order can never invert to [checking, idle].
	if _, err := updater.Check(context.Background(), KitCheckOptions{}); !errors.Is(err, ErrKitUpdateInProgress) {
		t.Fatalf("expected ErrKitUpdateInProgress while Dismiss notifies, got %v", err)
	}
	close(releaseIdle)
	st := <-dismissDone
	if st.State != KitUpdateStateIdle {
		t.Fatalf("expected idle after Dismiss, got %+v", st)
	}
	mu.Lock()
	defer mu.Unlock()
	if !slices.Equal(observed, []KitUpdateState{KitUpdateStateIdle}) {
		t.Fatalf("unexpected observer state sequence during Dismiss: %v", observed)
	}
}

func TestValidatePublicHTTPSHostRejectsNonPublicAndObfuscatedHosts(t *testing.T) {
	allowed := []string{
		"releases.heylinger.com",
		"registry.npmmirror.com.",
		"1.1.1.1",
		"2606:4700:4700::1111",
	}
	for _, host := range allowed {
		if err := validatePublicHTTPSHost(host); err != nil {
			t.Errorf("validatePublicHTTPSHost(%q) unexpected error: %v", host, err)
		}
	}

	rejected := []string{
		"",
		"localhost",
		"intranet",
		"service.local",
		"host.internal",
		"printer.lan",
		"metadata.google.internal",
		"127.0.0.1",
		"::1",
		"10.0.0.1",
		"172.16.0.1",
		"192.168.1.1",
		"100.64.0.1",
		"169.254.169.254",
		"198.18.1.1",
		"198.19.255.254",
		"fd00:ec2::254",
		"::ffff:127.0.0.1",
		"::ffff:198.18.1.1",
		"127.1",
		"198.18.1",
		"0177.0.0.1",
		"0x7f.0.0.1",
		"169.254.43518",
	}
	for _, host := range rejected {
		if err := validatePublicHTTPSHost(host); err == nil {
			t.Errorf("validatePublicHTTPSHost(%q) expected error, got nil", host)
		}
	}
	if err := validatePublicHTTPSURL("https://198.18.1.1/manifest.json"); err == nil {
		t.Error("validatePublicHTTPSURL(\"https://198.18.1.1/manifest.json\") expected error, got nil")
	}
}

func TestNewKitHTTPClientCheckRedirectPolicy(t *testing.T) {
	client := newKitHTTPClient(nil)
	makeReq := func(raw string) *http.Request {
		u, err := url.Parse(raw)
		if err != nil {
			t.Fatalf("parse url %q: %v", raw, err)
		}
		return &http.Request{URL: u}
	}

	if err := client.CheckRedirect(makeReq("https://releases.heylinger.com/a.tgz"), []*http.Request{makeReq("https://releases.heylinger.com/start")}); err != nil {
		t.Fatalf("expected valid public HTTPS redirect to pass, got %v", err)
	}
	if err := client.CheckRedirect(makeReq("http://releases.heylinger.com/a.tgz"), nil); err == nil {
		t.Fatal("expected HTTP redirect downgrade to be rejected")
	}
	if err := client.CheckRedirect(makeReq("https://user:pass@releases.heylinger.com/a.tgz"), nil); err == nil {
		t.Fatal("expected redirect with embedded credentials to be rejected")
	}
	for _, badTarget := range []string{
		"https://127.0.0.1/a.tgz",
		"https://169.254.169.254/latest/meta-data/",
		"https://198.18.1.1/manifest.json",
		"https://internal.local/a.tgz",
		"https://0x7f.0.0.1/a.tgz",
	} {
		if err := client.CheckRedirect(makeReq(badTarget), nil); err == nil {
			t.Errorf("expected redirect to %q to be rejected", badTarget)
		}
	}
	tooMany := make([]*http.Request, maxKitRedirects)
	for i := range tooMany {
		tooMany[i] = makeReq("https://releases.heylinger.com/hop")
	}
	if err := client.CheckRedirect(makeReq("https://releases.heylinger.com/final"), tooMany); err == nil {
		t.Fatal("expected redirect hop limit to reject 6th hop")
	}
}

func TestKitProxySelectionAndHostCollection(t *testing.T) {
	env := map[string]string{
		"https_proxy": "http://proxy.corp.example:8443",
		"http_proxy":  "proxy-http.corp.example:8080",
		"no_proxy":    "direct.example.com",
	}
	hosts := collectConfiguredProxyHosts(env)
	if _, ok := hosts["proxy.corp.example"]; !ok {
		t.Fatalf("expected proxy.corp.example in proxy hosts, got %v", hosts)
	}
	if _, ok := hosts["proxy-http.corp.example"]; !ok {
		t.Fatalf("expected proxy-http.corp.example in proxy hosts, got %v", hosts)
	}

	proxyFn := buildKitProxyFunc(env)
	proxiedReq, _ := http.NewRequest(http.MethodGet, "https://releases.heylinger.com/manifest.json", nil)
	proxyURL, err := proxyFn(proxiedReq)
	if err != nil || proxyURL == nil || proxyURL.Host != "proxy.corp.example:8443" {
		t.Fatalf("expected releases.heylinger.com to use https_proxy, got url=%v err=%v", proxyURL, err)
	}
	directReq, _ := http.NewRequest(http.MethodGet, "https://direct.example.com/manifest.json", nil)
	directProxy, err := proxyFn(directReq)
	if err != nil || directProxy != nil {
		t.Fatalf("expected NO_PROXY host to bypass proxy, got url=%v err=%v", directProxy, err)
	}
}

func TestNewKitHTTPClientDialContextRejectsNonPublicIPs(t *testing.T) {
	client := newKitHTTPClient(nil)
	transport, ok := client.Transport.(*http.Transport)
	if !ok || transport.DialContext == nil {
		t.Fatal("expected *http.Transport with custom DialContext")
	}
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()

	for _, addr := range []string{
		"127.0.0.1:443",
		"169.254.169.254:443",
		"10.0.0.1:443",
		"198.18.1.1:443",
		"[::ffff:198.18.1.1]:443",
		"198.18.1:443",
		"[::1]:443",
		"localhost:443",
	} {
		conn, err := transport.DialContext(ctx, "tcp", addr)
		if conn != nil {
			_ = conn.Close()
		}
		if !errors.Is(err, netguard.ErrDisallowedIP) {
			t.Errorf("DialContext(%q) error = %v, want netguard.ErrDisallowedIP", addr, err)
		}
	}

	// Even when a user sets HTTPS_PROXY to cloud IMDS, netguard must block it.
	imdsClient := newKitHTTPClient(map[string]string{"HTTPS_PROXY": "http://169.254.169.254:8080"})
	imdsTransport := imdsClient.Transport.(*http.Transport)
	conn, err := imdsTransport.DialContext(ctx, "tcp", "169.254.169.254:8080")
	if conn != nil {
		_ = conn.Close()
	}
	if !errors.Is(err, netguard.ErrDisallowedIP) {
		t.Fatalf("expected IMDS proxy dial to fail with netguard.ErrDisallowedIP, got %v", err)
	}

	// Configured local loopback proxy IS permitted to connect (corporate/local proxy).
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatalf("listen loopback: %v", err)
	}
	defer ln.Close()
	accepted := make(chan struct{})
	go func() {
		c, acceptErr := ln.Accept()
		if acceptErr == nil && c != nil {
			_ = c.Close()
		}
		close(accepted)
	}()
	localProxyClient := newKitHTTPClient(map[string]string{"HTTPS_PROXY": "http://" + ln.Addr().String()})
	localProxyTransport := localProxyClient.Transport.(*http.Transport)
	conn, err = localProxyTransport.DialContext(ctx, "tcp", ln.Addr().String())
	if err != nil {
		t.Fatalf("expected configured loopback proxy to connect, got %v", err)
	}
	_ = conn.Close()
	<-accepted
}

func TestIsFakeIPProxyAddr(t *testing.T) {
	fakeIPs := []string{
		"198.18.0.0",
		"198.18.0.95",
		"198.18.167.61",
		"198.19.255.255",
		"::ffff:198.18.0.96",
	}
	for _, raw := range fakeIPs {
		addr := netip.MustParseAddr(raw)
		if !isFakeIPProxyAddr(addr) {
			t.Errorf("isFakeIPProxyAddr(%q) = false, want true", raw)
		}
		// Keep 198.18.0.0/15 rejected as a literal public IP.
		if isPublicIP(addr) {
			t.Errorf("isPublicIP(%q) = true, want false", raw)
		}
	}

	nonFakeIPs := []netip.Addr{
		{},
		netip.MustParseAddr("198.17.255.255"),
		netip.MustParseAddr("198.20.0.0"),
		netip.MustParseAddr("198.51.100.1"),
		netip.MustParseAddr("127.0.0.1"),
		netip.MustParseAddr("10.0.0.1"),
		netip.MustParseAddr("172.16.0.1"),
		netip.MustParseAddr("192.168.1.1"),
		netip.MustParseAddr("100.64.0.1"),
		netip.MustParseAddr("169.254.169.254"),
		netip.MustParseAddr("fe80::1"),
		netip.MustParseAddr("fc00::1"),
		netip.MustParseAddr("fd00::1"),
		netip.MustParseAddr("::1"),
		netip.MustParseAddr("64:ff9b::198.18.0.1"),
		netip.MustParseAddr("::ffff:198.18.0.1%eth0"),
	}
	for _, addr := range nonFakeIPs {
		if isFakeIPProxyAddr(addr) {
			t.Errorf("isFakeIPProxyAddr(%q) = true, want false", addr.String())
		}
	}
}

func TestFilterKitDialAddrsFakeIPAndDisallowedRanges(t *testing.T) {
	t.Run("permits_fakeip_for_validated_public_host", func(t *testing.T) {
		ips := []netip.Addr{
			netip.MustParseAddr("fc00::1234"),
			netip.MustParseAddr("198.18.167.61"),
			netip.MustParseAddr("::ffff:198.18.0.95"),
			netip.MustParseAddr("127.0.0.1"),
		}
		got, err := filterKitDialAddrs("releases.heylinger.com", ips)
		if err != nil {
			t.Fatalf("filterKitDialAddrs unexpected error: %v", err)
		}
		want := []netip.Addr{
			netip.MustParseAddr("198.18.167.61"),
			netip.MustParseAddr("198.18.0.95"),
		}
		if !slices.Equal(got, want) {
			t.Fatalf("filterKitDialAddrs = %v, want %v", got, want)
		}
	})

	t.Run("rejects_disallowed_and_private_resolved_ips", func(t *testing.T) {
		disallowed := []string{
			"127.0.0.1",
			"::1",
			"::ffff:127.0.0.1",
			"10.0.0.1",
			"172.16.0.1",
			"192.168.1.1",
			"100.64.0.1",
			"169.254.169.254",
			"fe80::1",
			"100.100.100.200",
			"fd00:ec2::254",
			"fc00::1",
			"fd00::1",
			"0.0.0.0",
			"::",
			"224.0.0.1",
			"198.51.100.1",
			"64:ff9b::198.18.0.1",
			"::ffff:198.18.0.1%eth0",
		}
		for _, raw := range disallowed {
			got, err := filterKitDialAddrs("releases.heylinger.com", []netip.Addr{netip.MustParseAddr(raw)})
			if !errors.Is(err, netguard.ErrDisallowedIP) || len(got) != 0 {
				t.Errorf("filterKitDialAddrs(releases.heylinger.com, [%s]) = (%v, %v), want (nil, ErrDisallowedIP)", raw, got, err)
			}
		}
	})

	t.Run("rejects_non_public_or_literal_hosts_resolving_to_fakeip", func(t *testing.T) {
		badHosts := []string{
			"internal.local",
			"localhost",
			"metadata.google.internal",
			"service.lan",
			"intranet",
			"198.18.1.1",
			"::ffff:198.18.1.1",
			"198.18.1",
			"0xc6.0x12.0x00.0x01",
		}
		fakeIP := []netip.Addr{netip.MustParseAddr("198.18.1.1")}
		for _, host := range badHosts {
			got, err := filterKitDialAddrs(host, fakeIP)
			if !errors.Is(err, netguard.ErrDisallowedIP) || len(got) != 0 {
				t.Errorf("filterKitDialAddrs(%q, [198.18.1.1]) = (%v, %v), want (nil, ErrDisallowedIP)", host, got, err)
			}
		}
	})
}

func TestNewKitHTTPClientDialContextFakeIPAndPolicy(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()

	t.Run("permits_dns_resolved_fakeip_for_public_host", func(t *testing.T) {
		var dialed []string
		var peerConns []net.Conn
		defer func() {
			for _, c := range peerConns {
				_ = c.Close()
			}
		}()

		client := newKitHTTPClientWithDialDeps(
			nil,
			func(_ context.Context, _, host string) ([]netip.Addr, error) {
				switch host {
				case "releases.heylinger.com":
					return []netip.Addr{netip.MustParseAddr("198.18.167.61")}, nil
				case "registry.npmmirror.com":
					return []netip.Addr{
						netip.MustParseAddr("fc00::42"),
						netip.MustParseAddr("198.18.0.95"),
					}, nil
				default:
					return nil, fmt.Errorf("unexpected lookup for %q", host)
				}
			},
			func(_ context.Context, _, address string) (net.Conn, error) {
				dialed = append(dialed, address)
				clientConn, serverConn := net.Pipe()
				peerConns = append(peerConns, serverConn)
				return clientConn, nil
			},
		)
		transport := client.Transport.(*http.Transport)

		for _, tc := range []struct {
			input string
			want  string
		}{
			{input: "releases.heylinger.com:443", want: "198.18.167.61:443"},
			{input: "registry.npmmirror.com:443", want: "198.18.0.95:443"},
		} {
			conn, err := transport.DialContext(ctx, "tcp", tc.input)
			if err != nil {
				t.Fatalf("DialContext(%q) unexpected error: %v", tc.input, err)
			}
			_ = conn.Close()
		}
		wantDialed := []string{"198.18.167.61:443", "198.18.0.95:443"}
		if !slices.Equal(dialed, wantDialed) {
			t.Fatalf("dialed addresses = %v, want %v", dialed, wantDialed)
		}
	})

	t.Run("rejects_literal_fakeip_disallowed_dns_ips_and_non_public_hosts", func(t *testing.T) {
		var dialCalled bool
		var lookupHosts []string
		resolvedByHost := map[string][]netip.Addr{
			"loopback.example.com":  {netip.MustParseAddr("127.0.0.1")},
			"rfc1918a.example.com":  {netip.MustParseAddr("10.0.0.1")},
			"rfc1918b.example.com":  {netip.MustParseAddr("172.16.0.1")},
			"rfc1918c.example.com":  {netip.MustParseAddr("192.168.1.1")},
			"cgnat.example.com":     {netip.MustParseAddr("100.64.0.1")},
			"imds.example.com":      {netip.MustParseAddr("169.254.169.254")},
			"linklocal.example.com": {netip.MustParseAddr("fe80::1")},
			"ula.example.com":       {netip.MustParseAddr("fd00::1")},
			"ula2.example.com":      {netip.MustParseAddr("fc00::1")},
			"v6loop.example.com":    {netip.MustParseAddr("::1")},
			"multicast.example.com": {netip.MustParseAddr("224.0.0.1")},
			"unspec.example.com":    {netip.MustParseAddr("0.0.0.0")},
			"internal.local":        {netip.MustParseAddr("198.18.1.1")},
			"localhost":             {netip.MustParseAddr("198.18.1.1")},
		}
		client := newKitHTTPClientWithDialDeps(
			nil,
			func(_ context.Context, _, host string) ([]netip.Addr, error) {
				lookupHosts = append(lookupHosts, host)
				if ips, ok := resolvedByHost[host]; ok {
					return ips, nil
				}
				return nil, fmt.Errorf("unexpected lookup for %q", host)
			},
			func(_ context.Context, _, _ string) (net.Conn, error) {
				dialCalled = true
				return nil, errors.New("dial must not be called")
			},
		)
		transport := client.Transport.(*http.Transport)

		rejectedAddrs := []string{
			"198.18.1.1:443",
			"[::ffff:198.18.1.1]:443",
			"198.18.1:443",
			"internal.local:443",
			"localhost:443",
			"loopback.example.com:443",
			"rfc1918a.example.com:443",
			"rfc1918b.example.com:443",
			"rfc1918c.example.com:443",
			"cgnat.example.com:443",
			"imds.example.com:443",
			"linklocal.example.com:443",
			"ula.example.com:443",
			"ula2.example.com:443",
			"v6loop.example.com:443",
			"multicast.example.com:443",
			"unspec.example.com:443",
		}
		for _, addr := range rejectedAddrs {
			conn, err := transport.DialContext(ctx, "tcp", addr)
			if conn != nil {
				_ = conn.Close()
			}
			if !errors.Is(err, netguard.ErrDisallowedIP) {
				t.Errorf("DialContext(%q) error = %v, want netguard.ErrDisallowedIP", addr, err)
			}
		}
		if dialCalled {
			t.Fatal("publicDial was invoked for a rejected address")
		}
		for _, forbiddenLookup := range []string{"198.18.1.1", "198.18.1", "internal.local", "localhost"} {
			if slices.Contains(lookupHosts, forbiddenLookup) {
				t.Errorf("DNS lookup was invoked for rejected host %q", forbiddenLookup)
			}
		}
	})
}

func TestKitUpdaterMigrateStructuredObjectsPruneBehavior(t *testing.T) {
	t.Run("skips_prune_when_structured_skipped_running_non_empty", func(t *testing.T) {
		env := setupKitUpdaterTestEnv(t, "0.1.0.dev111")
		oldUnref := filepath.Join(env.toolsRoot, strings.Repeat("3", 64))
		if err := os.MkdirAll(oldUnref, 0o700); err != nil {
			t.Fatal(err)
		}

		arch := buildRunnableKitArchive(t, "0.1.0.dev114", strings.Repeat("a", 40), fakeKitPythonConfig{
			MigrateJSON: `{
				"schema": "localmodels.kit-migrate/v1",
				"tool_version": "0.1.0.dev114",
				"ok": true,
				"migrated": [],
				"skipped_running": [
					{
						"kind": "deployment",
						"name": "ornith-1.5-9b-18101",
						"path": "/tmp/test/deployments/ornith-1.5-9b-18101",
						"reason": "deployment ornith-1.5-9b-18101 is running"
					}
				],
				"unchanged": [],
				"foundations": [],
				"errors": []
			}`,
		})
		rawManifest, sig := signKitManifestForArchive(t, env.signer, KitChannelNext, 114, arch, nil, nil)
		target := CurrentKitTarget()
		ts := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			switch r.URL.Path {
			case "/cli/localmodels/channels/next/manifest.json":
				_, _ = w.Write(rawManifest)
			case "/cli/localmodels/channels/next/manifest.json.sig":
				_, _ = w.Write([]byte(sig))
			case "/cli/localmodels/" + arch.version + "/" + target + ".tgz":
				_, _ = w.Write(arch.archiveBytes)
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
			LingerVersion:      "0.2.5",
			DaemonVersion:      "0.75.0",
			UpdateChannel:      KitChannelNext,
			PublicKeys:         env.signer.publicKeys(),
			HTTPClient:         newRoutedTLSClient(ts),
			DisableNpmFallback: true,
			DisableAutoCheck:   true,
		})
		defer updater.Close()

		st, err := updater.Apply(context.Background(), KitApplyOptions{})
		if err != nil || st.State != KitUpdateStateUpToDate || st.CurrentVersion != "0.1.0.dev114" {
			t.Fatalf("Apply failed: st=%+v err=%v", st, err)
		}
		if _, statErr := os.Stat(oldUnref); statErr != nil {
			t.Fatalf("old unreferenced kit dir was unexpectedly pruned when structured skipped_running was non-empty: %v", statErr)
		}
	})

	t.Run("prunes_old_kits_when_structured_migrate_has_no_skipped_running_or_errors", func(t *testing.T) {
		env := setupKitUpdaterTestEnv(t, "0.1.0.dev111")
		oldUnref := filepath.Join(env.toolsRoot, strings.Repeat("4", 64))
		if err := os.MkdirAll(oldUnref, 0o700); err != nil {
			t.Fatal(err)
		}

		arch := buildRunnableKitArchive(t, "0.1.0.dev114", strings.Repeat("b", 40), fakeKitPythonConfig{
			MigrateJSON: `{
				"schema": "localmodels.kit-migrate/v1",
				"tool_version": "0.1.0.dev114",
				"ok": true,
				"migrated": [
					{
						"kind": "deployment",
						"name": "ornith-1.5-9b-18101",
						"path": "/tmp/test/deployments/ornith-1.5-9b-18101"
					}
				],
				"skipped_running": [],
				"unchanged": [],
				"foundations": [],
				"errors": []
			}`,
		})
		rawManifest, sig := signKitManifestForArchive(t, env.signer, KitChannelNext, 114, arch, nil, nil)
		target := CurrentKitTarget()
		ts := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			switch r.URL.Path {
			case "/cli/localmodels/channels/next/manifest.json":
				_, _ = w.Write(rawManifest)
			case "/cli/localmodels/channels/next/manifest.json.sig":
				_, _ = w.Write([]byte(sig))
			case "/cli/localmodels/" + arch.version + "/" + target + ".tgz":
				_, _ = w.Write(arch.archiveBytes)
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
			LingerVersion:      "0.2.5",
			DaemonVersion:      "0.75.0",
			UpdateChannel:      KitChannelNext,
			PublicKeys:         env.signer.publicKeys(),
			HTTPClient:         newRoutedTLSClient(ts),
			DisableNpmFallback: true,
			DisableAutoCheck:   true,
		})
		defer updater.Close()

		st, err := updater.Apply(context.Background(), KitApplyOptions{})
		if err != nil || st.State != KitUpdateStateUpToDate || st.CurrentVersion != "0.1.0.dev114" {
			t.Fatalf("Apply failed: st=%+v err=%v", st, err)
		}
		if _, statErr := os.Stat(oldUnref); !os.IsNotExist(statErr) {
			t.Fatalf("expected old unreferenced kit dir %s to be pruned when migrate succeeded with empty skipped_running, statErr=%v", oldUnref, statErr)
		}
		if _, statErr := os.Stat(env.bundledDir); statErr != nil {
			t.Fatalf("expected bundled kit dir to be preserved: %v", statErr)
		}
	})
}

func TestKitUpdaterLaggingNpmMirrorFallbackAndAntiRollback(t *testing.T) {
	setupActiveDev114 := func(t *testing.T) (*kitUpdaterTestEnv, builtTestKitArchive, []byte, string, builtTestKitArchive, []byte, string) {
		t.Helper()
		env := setupKitUpdaterTestEnv(t, "0.1.0.dev111")
		if _, err := SetDownloadSourcePreference(nil, InstallerRegionFile(env.stateDir), LegacyRuntimeRegionFile(env.stateDir), "cn"); err != nil {
			t.Fatal(err)
		}
		v113 := buildRunnableKitArchive(t, "0.1.0.dev113", strings.Repeat("3", 40), fakeKitPythonConfig{})
		raw113, sig113 := signKitManifestForArchive(t, env.signer, KitChannelNext, 113, v113, nil, nil)
		v114 := buildRunnableKitArchive(t, "0.1.0.dev114", strings.Repeat("4", 40), fakeKitPythonConfig{})
		raw114, sig114 := signKitManifestForArchive(t, env.signer, KitChannelNext, 114, v114, nil, nil)

		target := CurrentKitTarget()
		initTS := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			switch r.URL.Path {
			case "/cli/localmodels/channels/next/manifest.json":
				_, _ = w.Write(raw114)
			case "/cli/localmodels/channels/next/manifest.json.sig":
				_, _ = w.Write([]byte(sig114))
			case "/cli/localmodels/" + v114.version + "/" + target + ".tgz":
				_, _ = w.Write(v114.archiveBytes)
			default:
				http.NotFound(w, r)
			}
		}))
		defer initTS.Close()

		initUpdater := NewKitUpdater(KitUpdaterOptions{
			ToolHandle:         env.handle,
			BundledTool:        env.bundled,
			ToolsRoot:          env.toolsRoot,
			StateDirectory:     env.stateDir,
			BaseDirectory:      env.baseDir,
			ComputerID:         "comp-1",
			LingerVersion:      "0.2.5",
			DaemonVersion:      "0.75.0",
			UpdateChannel:      KitChannelNext,
			PublicKeys:         env.signer.publicKeys(),
			HTTPClient:         newRoutedTLSClient(initTS),
			DisableNpmFallback: true,
			DisableAutoCheck:   true,
		})
		defer initUpdater.Close()

		st, err := initUpdater.Apply(context.Background(), KitApplyOptions{})
		if err != nil || st.State != KitUpdateStateUpToDate || st.CurrentVersion != "0.1.0.dev114" {
			t.Fatalf("seed active dev114 failed: st=%+v err=%v", st, err)
		}
		return env, v113, raw113, sig113, v114, raw114, sig114
	}

	t.Run("lagging_first_npm_mirror_tries_second_registry_and_settles_up_to_date", func(t *testing.T) {
		env, _, raw113, sig113, _, raw114, sig114 := setupActiveDev114(t)
		var mu sync.Mutex
		var queriedRegistries []string
		ts := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			switch {
			case strings.HasPrefix(r.URL.Path, "/cli/localmodels/channels/"):
				http.Error(w, "cdn outage", http.StatusServiceUnavailable)
			case r.Host == "registry.npmmirror.com" && r.URL.Path == "/@simplexai/localmodels/next":
				mu.Lock()
				queriedRegistries = append(queriedRegistries, r.Host)
				mu.Unlock()
				_, _ = w.Write([]byte(`{"name":"@simplexai/localmodels","version":"0.1.0-dev.113"}`))
			case r.Host == "registry.npmjs.org" && r.URL.Path == "/@simplexai/localmodels/next":
				mu.Lock()
				queriedRegistries = append(queriedRegistries, r.Host)
				mu.Unlock()
				_, _ = w.Write([]byte(`{"name":"@simplexai/localmodels","version":"0.1.0-dev.114"}`))
			case r.Host == "releases.heylinger.com" && r.URL.Path == "/cli/localmodels/0.1.0.dev113/manifest.json":
				_, _ = w.Write(raw113)
			case r.Host == "releases.heylinger.com" && r.URL.Path == "/cli/localmodels/0.1.0.dev113/manifest.json.sig":
				_, _ = w.Write([]byte(sig113))
			case r.Host == "releases.heylinger.com" && r.URL.Path == "/cli/localmodels/0.1.0.dev114/manifest.json":
				_, _ = w.Write(raw114)
			case r.Host == "releases.heylinger.com" && r.URL.Path == "/cli/localmodels/0.1.0.dev114/manifest.json.sig":
				_, _ = w.Write([]byte(sig114))
			default:
				http.NotFound(w, r)
			}
		}))
		defer ts.Close()

		updater := NewKitUpdater(KitUpdaterOptions{
			ToolHandle:       env.handle,
			BundledTool:      env.bundled,
			ToolsRoot:        env.toolsRoot,
			StateDirectory:   env.stateDir,
			BaseDirectory:    env.baseDir,
			ComputerID:       "comp-1",
			LingerVersion:    "0.2.5",
			DaemonVersion:    "0.75.0",
			UpdateChannel:    KitChannelNext,
			PublicKeys:       env.signer.publicKeys(),
			HTTPClient:       newRoutedTLSClient(ts),
			DisableAutoCheck: true,
		})
		defer updater.Close()

		st, err := updater.Check(context.Background(), KitCheckOptions{})
		if err != nil {
			t.Fatalf("Check with lagging first mirror returned error: %v (status=%+v)", err, st)
		}
		if st.State != KitUpdateStateUpToDate || st.CurrentVersion != "0.1.0.dev114" || st.ErrorCode != "" || st.AvailableVersion != "" {
			t.Fatalf("unexpected status: %+v", st)
		}
		mu.Lock()
		defer mu.Unlock()
		wantOrder := []string{"registry.npmmirror.com", "registry.npmjs.org"}
		if !slices.Equal(queriedRegistries, wantOrder) {
			t.Fatalf("queried registries = %v, want %v", queriedRegistries, wantOrder)
		}
	})

	t.Run("lagging_first_npm_mirror_discovers_upgrade_from_second_registry", func(t *testing.T) {
		env, _, _, _, _, _, _ := setupActiveDev114(t)
		v115 := buildRunnableKitArchive(t, "0.1.0.dev115", strings.Repeat("5", 40), fakeKitPythonConfig{})
		raw115, sig115 := signKitManifestForArchive(t, env.signer, KitChannelNext, 115, v115, nil, nil)

		ts := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			switch {
			case strings.HasPrefix(r.URL.Path, "/cli/localmodels/channels/"):
				http.Error(w, "cdn outage", http.StatusServiceUnavailable)
			case r.Host == "registry.npmmirror.com" && r.URL.Path == "/@simplexai/localmodels/next":
				_, _ = w.Write([]byte(`{"name":"@simplexai/localmodels","version":"0.1.0-dev.113"}`))
			case r.Host == "registry.npmjs.org" && r.URL.Path == "/@simplexai/localmodels/next":
				_, _ = w.Write([]byte(`{"name":"@simplexai/localmodels","version":"0.1.0-dev.115"}`))
			case r.Host == "releases.heylinger.com" && r.URL.Path == "/cli/localmodels/0.1.0.dev115/manifest.json":
				_, _ = w.Write(raw115)
			case r.Host == "releases.heylinger.com" && r.URL.Path == "/cli/localmodels/0.1.0.dev115/manifest.json.sig":
				_, _ = w.Write([]byte(sig115))
			default:
				http.NotFound(w, r)
			}
		}))
		defer ts.Close()

		updater := NewKitUpdater(KitUpdaterOptions{
			ToolHandle:       env.handle,
			BundledTool:      env.bundled,
			ToolsRoot:        env.toolsRoot,
			StateDirectory:   env.stateDir,
			BaseDirectory:    env.baseDir,
			ComputerID:       "comp-1",
			LingerVersion:    "0.2.5",
			DaemonVersion:    "0.75.0",
			PublicKeys:       env.signer.publicKeys(),
			HTTPClient:       newRoutedTLSClient(ts),
			DisableAutoCheck: true,
		})
		defer updater.Close()

		st, err := updater.Check(context.Background(), KitCheckOptions{Channel: KitChannelNext})
		if err != nil {
			t.Fatalf("Check returned error: %v (status=%+v)", err, st)
		}
		if st.State != KitUpdateStateAvailable || st.AvailableVersion != "0.1.0.dev115" {
			t.Fatalf("expected available dev115 from second registry, got %+v", st)
		}
	})

	t.Run("all_npm_fallback_registries_lagging_settles_up_to_date_without_downgrade", func(t *testing.T) {
		env, _, raw113, sig113, _, _, _ := setupActiveDev114(t)
		ts := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			switch {
			case strings.HasPrefix(r.URL.Path, "/cli/localmodels/channels/"):
				http.Error(w, "cdn outage", http.StatusServiceUnavailable)
			case r.URL.Path == "/@simplexai/localmodels/next":
				_, _ = w.Write([]byte(`{"name":"@simplexai/localmodels","version":"0.1.0-dev.113"}`))
			case r.Host == "releases.heylinger.com" && r.URL.Path == "/cli/localmodels/0.1.0.dev113/manifest.json":
				_, _ = w.Write(raw113)
			case r.Host == "releases.heylinger.com" && r.URL.Path == "/cli/localmodels/0.1.0.dev113/manifest.json.sig":
				_, _ = w.Write([]byte(sig113))
			default:
				http.NotFound(w, r)
			}
		}))
		defer ts.Close()

		updater := NewKitUpdater(KitUpdaterOptions{
			ToolHandle:       env.handle,
			BundledTool:      env.bundled,
			ToolsRoot:        env.toolsRoot,
			StateDirectory:   env.stateDir,
			BaseDirectory:    env.baseDir,
			ComputerID:       "comp-1",
			LingerVersion:    "0.2.5",
			DaemonVersion:    "0.75.0",
			UpdateChannel:    KitChannelNext,
			PublicKeys:       env.signer.publicKeys(),
			HTTPClient:       newRoutedTLSClient(ts),
			DisableAutoCheck: true,
		})
		defer updater.Close()

		st, err := updater.Check(context.Background(), KitCheckOptions{})
		if err != nil {
			t.Fatalf("Check when all npm mirrors lag returned error: %v (status=%+v)", err, st)
		}
		if st.State != KitUpdateStateUpToDate || st.CurrentVersion != "0.1.0.dev114" || st.ErrorCode != "" || st.ErrorMessage != "" || st.AvailableVersion != "" {
			t.Fatalf("expected clean up_to_date without downgrade or error, got %+v", st)
		}
	})

	t.Run("primary_cdn_and_direct_feed_still_reject_lower_sequence_rollback", func(t *testing.T) {
		env, _, raw113, sig113, _, _, _ := setupActiveDev114(t)
		ts := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			switch r.URL.Path {
			case "/cli/localmodels/channels/next/manifest.json", "/cli/localmodels/0.1.0.dev113/manifest.json":
				_, _ = w.Write(raw113)
			case "/cli/localmodels/channels/next/manifest.json.sig", "/cli/localmodels/0.1.0.dev113/manifest.json.sig":
				_, _ = w.Write([]byte(sig113))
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
			ComputerID:         "comp-1",
			LingerVersion:      "0.2.5",
			DaemonVersion:      "0.75.0",
			PublicKeys:         env.signer.publicKeys(),
			HTTPClient:         newRoutedTLSClient(ts),
			DisableNpmFallback: true,
			DisableAutoCheck:   true,
		})
		defer updater.Close()

		// Primary CDN channel feed rollback on active channel must still fail closed.
		st, err := updater.Check(context.Background(), KitCheckOptions{Channel: KitChannelNext})
		if err == nil || st.State != KitUpdateStateFailed || st.ErrorCode != "sequence_rollback" {
			t.Fatalf("expected primary CDN rollback to fail with sequence_rollback, got st=%+v err=%v", st, err)
		}

		// Explicit direct --feed-url manifest rollback must still fail closed.
		st, err = updater.Check(context.Background(), KitCheckOptions{
			Channel: KitChannelNext,
			FeedURL: "https://releases.heylinger.com/cli/localmodels/0.1.0.dev113/manifest.json",
		})
		if err == nil || st.State != KitUpdateStateFailed || st.ErrorCode != "sequence_rollback" {
			t.Fatalf("expected direct feed rollback to fail with sequence_rollback, got st=%+v err=%v", st, err)
		}
	})

	t.Run("npm_fallback_upgrade_or_same_version_with_lower_sequence_still_rejected", func(t *testing.T) {
		env, _, _, _, v114, _, _ := setupActiveDev114(t)
		v115 := buildRunnableKitArchive(t, "0.1.0.dev115", strings.Repeat("5", 40), fakeKitPythonConfig{})
		raw115LowSeq, sig115LowSeq := signKitManifestForArchive(t, env.signer, KitChannelNext, 113, v115, nil, nil)
		raw114LowSeq, sig114LowSeq := signKitManifestForArchive(t, env.signer, KitChannelNext, 113, v114, nil, nil)

		var serveSameVersion atomic.Bool
		ts := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			switch {
			case strings.HasPrefix(r.URL.Path, "/cli/localmodels/channels/"):
				http.Error(w, "cdn outage", http.StatusServiceUnavailable)
			case r.URL.Path == "/@simplexai/localmodels/next":
				if serveSameVersion.Load() {
					_, _ = w.Write([]byte(`{"name":"@simplexai/localmodels","version":"0.1.0-dev.114"}`))
				} else {
					_, _ = w.Write([]byte(`{"name":"@simplexai/localmodels","version":"0.1.0-dev.115"}`))
				}
			case r.Host == "releases.heylinger.com" && r.URL.Path == "/cli/localmodels/0.1.0.dev115/manifest.json":
				_, _ = w.Write(raw115LowSeq)
			case r.Host == "releases.heylinger.com" && r.URL.Path == "/cli/localmodels/0.1.0.dev115/manifest.json.sig":
				_, _ = w.Write([]byte(sig115LowSeq))
			case r.Host == "releases.heylinger.com" && r.URL.Path == "/cli/localmodels/0.1.0.dev114/manifest.json":
				_, _ = w.Write(raw114LowSeq)
			case r.Host == "releases.heylinger.com" && r.URL.Path == "/cli/localmodels/0.1.0.dev114/manifest.json.sig":
				_, _ = w.Write([]byte(sig114LowSeq))
			default:
				http.NotFound(w, r)
			}
		}))
		defer ts.Close()

		updater := NewKitUpdater(KitUpdaterOptions{
			ToolHandle:       env.handle,
			BundledTool:      env.bundled,
			ToolsRoot:        env.toolsRoot,
			StateDirectory:   env.stateDir,
			BaseDirectory:    env.baseDir,
			ComputerID:       "comp-1",
			LingerVersion:    "0.2.5",
			DaemonVersion:    "0.75.0",
			PublicKeys:       env.signer.publicKeys(),
			HTTPClient:       newRoutedTLSClient(ts),
			DisableAutoCheck: true,
		})
		defer updater.Close()

		st, err := updater.Check(context.Background(), KitCheckOptions{Channel: KitChannelNext})
		if err == nil || st.State != KitUpdateStateFailed || st.ErrorCode != "sequence_rollback" {
			t.Fatalf("expected npm fallback dev115 with seq 113 < activeSeq 114 to fail with sequence_rollback, got st=%+v err=%v", st, err)
		}

		serveSameVersion.Store(true)
		st, err = updater.Check(context.Background(), KitCheckOptions{Channel: KitChannelNext})
		if err == nil || st.State != KitUpdateStateFailed || st.ErrorCode != "sequence_rollback" {
			t.Fatalf("expected npm fallback same-version dev114 with seq 113 < activeSeq 114 to fail with sequence_rollback, got st=%+v err=%v", st, err)
		}
	})
}

func TestKitUpdaterCurrentEffectiveRegionReadsInstallerCacheAndIgnoresLocalmodelsState(t *testing.T) {
	env := setupKitUpdaterTestEnv(t, "0.1.0.dev111")
	now := time.Now().UTC()
	writeRegion := func(path string, payload map[string]any) {
		t.Helper()
		if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
			t.Fatal(err)
		}
		raw, err := json.Marshal(payload)
		if err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(path, raw, 0o600); err != nil {
			t.Fatal(err)
		}
	}

	updater := NewKitUpdater(KitUpdaterOptions{
		ToolHandle:       env.handle,
		BundledTool:      env.bundled,
		ToolsRoot:        env.toolsRoot,
		StateDirectory:   env.stateDir,
		BaseDirectory:    env.baseDir,
		ComputerID:       "comp-1",
		Now:              func() time.Time { return now },
		DisableAutoCheck: true,
	})
	defer updater.Close()

	// $LOCALMODELS_STATE/region.json and non-user legacy runtime/region.json are ignored.
	writeRegion(filepath.Join(env.stateDir, "region.json"), map[string]any{
		"schema":      legacyRegionSchema,
		"region":      "cn",
		"resolved_at": now.Format(time.RFC3339Nano),
		"method":      "probe",
	})
	writeRegion(LegacyRuntimeRegionFile(env.stateDir), map[string]any{
		"schema":      legacyRegionSchema,
		"region":      "cn",
		"resolved_at": now.Format(time.RFC3339Nano),
		"method":      "probe",
	})
	if got := updater.currentEffectiveRegion(); got != "global" {
		t.Fatalf("localmodels + legacy probe -> currentEffectiveRegion() = %q, want global", got)
	}

	// Linger's installer/region.json probe drives KitUpdater's mirror ordering
	// even when Desktop injects HTTPS_PROXY into the daemon environment.
	writeRegion(InstallerRegionFile(env.stateDir), map[string]any{
		"schema":      installerRegionSchema,
		"region":      "cn",
		"resolved_at": now.Format(time.RFC3339Nano),
		"method":      "probe",
	})
	if got := updater.currentEffectiveRegion(); got != "cn" {
		t.Fatalf("installer probe -> currentEffectiveRegion() = %q, want cn", got)
	}
	proxiedUpdater := NewKitUpdater(KitUpdaterOptions{
		ToolHandle:       env.handle,
		BundledTool:      env.bundled,
		ToolsRoot:        env.toolsRoot,
		StateDirectory:   env.stateDir,
		BaseDirectory:    env.baseDir,
		ComputerID:       "comp-1",
		Environment:      map[string]string{"HTTPS_PROXY": "http://127.0.0.1:7890"},
		Now:              func() time.Time { return now },
		DisableAutoCheck: true,
	})
	defer proxiedUpdater.Close()
	if got := proxiedUpdater.currentEffectiveRegion(); got != "cn" {
		t.Fatalf("proxied daemon installer probe -> currentEffectiveRegion() = %q, want cn", got)
	}
}

func TestKitUpdaterKitMigrateFailureTriggersRollbackAndPreservesActiveLeases(t *testing.T) {
	cases := []struct {
		name        string
		migrateExit int
		migrateJSON string
	}{
		{
			name:        "exit_1",
			migrateExit: 1,
			migrateJSON: "",
		},
		{
			name:        "ok_false",
			migrateExit: 0,
			migrateJSON: `{"schema":"localmodels.kit-migrate/v1","tool_version":"0.1.0.dev132","ok":false,"migrated":[],"skipped_running":[],"errors":[{"kind":"deployment","name":"m1","error":"corrupt state"}]}`,
		},
		{
			name:        "non_empty_errors",
			migrateExit: 0,
			migrateJSON: `{"schema":"localmodels.kit-migrate/v1","tool_version":"0.1.0.dev132","ok":true,"migrated":[],"skipped_running":[],"errors":[{"kind":"deployment","name":"m1","error":"permission denied"}]}`,
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			env := setupKitUpdaterTestEnv(t, "0.1.0.dev111")
			lib := New(Options{ToolHandle: env.handle, JobDirectory: filepath.Join(t.TempDir(), "jobs")})
			defer lib.Close()

			// Seed an active LLM inference lease + runtime-index healthURL — rollback must preserve them untouched.
			runtimeIndex, err := json.Marshal(map[string]any{
				"schema": runtimeIndexSchemaV1,
				"models": []map[string]any{
					{
						"id":         "qwen3-4b:Q4_K_M",
						"state":      "loaded",
						"pool":       "system",
						"engine":     "llama.cpp",
						"base_url":   "http://127.0.0.1:18080/v1",
						"health_url": "http://127.0.0.1:18080/health",
					},
				},
			})
			if err != nil {
				t.Fatal(err)
			}
			if err := os.WriteFile(filepath.Join(env.stateDir, runtimeIndexFilename), runtimeIndex, 0o600); err != nil {
				t.Fatal(err)
			}
			lib.mu.Lock()
			lib.activity["qwen3-4b:Q4_K_M"] = &modelActivity{activeLeases: 2, lastUsedAt: time.Now()}
			lib.healthURLs["qwen3-4b:Q4_K_M"] = cachedHealthEndpoint{baseURL: "http://127.0.0.1:18080/v1", healthURL: "http://127.0.0.1:18080/health"}
			lib.mu.Unlock()

			badArch := buildRunnableKitArchive(t, "0.1.0.dev132", strings.Repeat("c", 40), fakeKitPythonConfig{
				MigrateExit: tc.migrateExit,
				MigrateJSON: tc.migrateJSON,
			})
			rawManifest, sig := signKitManifestForArchive(t, env.signer, KitChannelNext, 132, badArch, nil, nil)
			target := CurrentKitTarget()
			ts := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				switch r.URL.Path {
				case "/cli/localmodels/channels/next/manifest.json":
					_, _ = w.Write(rawManifest)
				case "/cli/localmodels/channels/next/manifest.json.sig":
					_, _ = w.Write([]byte(sig))
				case "/cli/localmodels/" + badArch.version + "/" + target + ".tgz":
					_, _ = w.Write(badArch.archiveBytes)
				default:
					http.NotFound(w, r)
				}
			}))
			defer ts.Close()

			var configHistory []string
			updater := NewKitUpdater(KitUpdaterOptions{
				ToolHandle:     env.handle,
				BundledTool:    env.bundled,
				ToolsRoot:      env.toolsRoot,
				StateDirectory: env.stateDir,
				BaseDirectory:  env.baseDir,
				Library:        lib,
				LingerVersion:  "0.2.5",
				DaemonVersion:  "0.79.0",
				UpdateChannel:  KitChannelNext,
				PublicKeys:     env.signer.publicKeys(),
				HTTPClient:     newRoutedTLSClient(ts),
				UpdateComputerConfig: func(py, _ string) error {
					configHistory = append(configHistory, py)
					return nil
				},
				DisableNpmFallback: true,
				DisableAutoCheck:   true,
			})
			defer updater.Close()

			st, err := updater.Apply(context.Background(), KitApplyOptions{})
			if err == nil {
				t.Fatalf("expected kit migrate failure to roll back, got status=%+v", st)
			}
			if st.State != KitUpdateStateRolledBack ||
				st.ErrorCode != "kit_migrate_failed" ||
				st.RolledBackFrom != "0.1.0.dev132" ||
				st.RolledBackTo != "0.1.0.dev111" {
				t.Fatalf("unexpected rollback status: %+v", st)
			}
			if cur := env.handle.Current(); cur == nil || cur.Python != env.bundled.Python || env.handle.ActiveOrigin() != KitOriginBundled {
				t.Fatalf("ToolHandle did not roll back to bundled: cur=%+v origin=%q", cur, env.handle.ActiveOrigin())
			}
			if _, statErr := os.Stat(ActiveKitFilePath(env.toolsRoot)); !os.IsNotExist(statErr) {
				t.Fatalf("expected active.json cleared after rollback, stat err=%v", statErr)
			}
			if len(configHistory) != 2 || configHistory[1] != env.bundled.Python {
				t.Fatalf("expected computer.json reverted to bundled, got %v", configHistory)
			}
			if !IsKitRejected(env.toolsRoot, badArch.version, badArch.sha256) {
				t.Fatalf("expected failed migrate kit %s recorded in rejected.json", badArch.version)
			}
			lib.mu.Lock()
			act := lib.activity["qwen3-4b:Q4_K_M"]
			health := lib.healthURLs["qwen3-4b:Q4_K_M"]
			lib.mu.Unlock()
			if act == nil || act.activeLeases != 2 || health.healthURL != "http://127.0.0.1:18080/health" {
				t.Fatalf("active LLM lease or healthURL disturbed by migrate rollback: act=%+v health=%+v", act, health)
			}
		})
	}
}

func TestKitUpdaterVerifyLiveSwapCatchesSilentCatalogWipeout(t *testing.T) {
	populatedStatus := func(ver string) string {
		return fmt.Sprintf(
			`{"schema":"localmodels.library-status/v1","tool_version":%q,"observed_at":"2026-12-12T00:00:00Z","host":{"platform":"linux","arch":"x86_64","os_label":"Linux","engine_label":"llama.cpp","ram_total_bytes":17179869184,"disk_free_bytes":10737418240,"gpus":[]},"pools":[{"id":"system","total_bytes":17179869184,"used_bytes":0,"holders":[]}],"models":[{"id":"qwen3-4b:Q4_K_M","name":"Qwen3 4B","quant":"Q4_K_M","fit":"system","pool":"system","state":"loaded","pi_model":"localmodels-lib-qwen3-4b/qwen3-4b:Q4_K_M","endpoint":{"base_url":"http://127.0.0.1:18080/v1","model":"qwen3-4b:Q4_K_M"},"pi_spec":{"provider":"localmodels-lib-qwen3-4b","model":"qwen3-4b:Q4_K_M","pi_model":"localmodels-lib-qwen3-4b/qwen3-4b:Q4_K_M","name":"Qwen3 4B","api":"openai-completions","base_url":"http://127.0.0.1:18080/v1","context_tokens":32768},"availability":{"downloadable":true}}]}`,
			ver,
		)
	}
	allRowsInvalidLiveStatus := `{"schema":"localmodels.library-status/v1","tool_version":"0.1.0.dev133","observed_at":"2026-12-12T00:00:00Z","host":{"platform":"linux","arch":"x86_64","os_label":"Linux","engine_label":"llama.cpp","ram_total_bytes":17179869184,"disk_free_bytes":10737418240,"gpus":[]},"pools":[],"models":[{"id":"qwen3-4b:Q4_K_M","fit":"npu","state":"unknown_future"}]}`
	literalEmptyLiveStatus := `{"schema":"localmodels.library-status/v1","tool_version":"0.1.0.dev133","observed_at":"2026-12-12T00:00:00Z","host":{"platform":"linux","arch":"x86_64","os_label":"Linux","engine_label":"llama.cpp","ram_total_bytes":17179869184,"disk_free_bytes":10737418240,"gpus":[]},"pools":[],"models":[]}`

	populatedWipeCases := []struct {
		name           string
		liveStatusJSON string
		wantErrPart    string
	}{
		{
			name:           "populated_library_all_rows_invalid_rolls_back_without_mutating_pi_state",
			liveStatusJSON: allRowsInvalidLiveStatus,
			wantErrPart:    "dropped all 1 model rows",
		},
		{
			name:           "populated_library_literal_empty_models_rolls_back_without_mutating_pi_state",
			liveStatusJSON: literalEmptyLiveStatus,
			wantErrPart:    "0 models",
		},
	}

	for _, tc := range populatedWipeCases {
		t.Run(tc.name, func(t *testing.T) {
			env := setupKitUpdaterTestEnvWithConfig(t, "0.1.0.dev111", fakeKitPythonConfig{
				StatusJSON: populatedStatus("0.1.0.dev111"),
			})
			piCatalogDir := t.TempDir()
			piCatalog := NewPiCatalog(piCatalogDir)
			modelsJSONPath := filepath.Join(ManagedPiDir(env.stateDir), "models.json")
			piCatalogPath := filepath.Join(piCatalogDir, piCatalogFileName)

			var (
				observeMu        sync.Mutex
				tracking         bool
				publishedDuring  []wire.LocalModelsSnapshot
				runtimeChanges   int
				catalogChanges   int
				modelsWipedMidOp bool
			)
			basePiDiag := []provider.RuntimeDiagnostic{
				{
					Type:   "pi",
					Status: "ready",
					Models: []provider.RuntimeModel{
						{
							ID:                     "localmodels-lib-qwen3-4b/qwen3-4b:Q4_K_M",
							Label:                  "Qwen3 4B",
							AllowedReasoningEffort: []string{"low", "high"},
							ContextWindow:          32768,
						},
					},
				},
			}

			var lib *Library
			lib = New(Options{
				ToolHandle:   env.handle,
				JobDirectory: filepath.Join(t.TempDir(), "jobs"),
				Publish: func(snap wire.LocalModelsSnapshot) {
					observeMu.Lock()
					defer observeMu.Unlock()
					if tracking {
						publishedDuring = append(publishedDuring, snap)
					}
				},
				RuntimeChanged: func() {
					observeMu.Lock()
					defer observeMu.Unlock()
					if tracking {
						runtimeChanges++
					}
				},
				CatalogChanged: func() {
					observeMu.Lock()
					isTracking := tracking
					if isTracking {
						catalogChanges++
					}
					observeMu.Unlock()
					if isTracking && lib != nil {
						piCatalog.Merge([]provider.RuntimeDiagnostic{{Type: "pi", Status: "ready"}}, nil, lib.Snapshot())
					}
				},
				WithPiSettingsSync: func(fn func()) {
					fn()
					observeMu.Lock()
					isTracking := tracking
					observeMu.Unlock()
					if isTracking {
						if data, readErr := os.ReadFile(modelsJSONPath); readErr != nil || !strings.Contains(string(data), "localmodels-lib-qwen3-4b") {
							observeMu.Lock()
							modelsWipedMidOp = true
							observeMu.Unlock()
						}
					}
				},
			})
			defer lib.Close()

			initial := lib.Refresh(context.Background())
			if !initial.Available || len(initial.Models) != 1 {
				t.Fatalf("expected populated pre-swap library with 1 model, got %+v", initial)
			}
			// Seed pi-catalog.json with the loaded model and verify models.json exists.
			piCatalog.Merge(basePiDiag, nil, &initial)
			if data, err := os.ReadFile(modelsJSONPath); err != nil || !strings.Contains(string(data), "localmodels-lib-qwen3-4b") {
				t.Fatalf("expected pre-swap models.json to contain localmodels-lib-qwen3-4b, err=%v data=%q", err, string(data))
			}
			if data, err := os.ReadFile(piCatalogPath); err != nil || !strings.Contains(string(data), "localmodels-lib-qwen3-4b/qwen3-4b:Q4_K_M") {
				t.Fatalf("expected pre-swap pi-catalog.json to remember model, err=%v data=%q", err, string(data))
			}

			lib.mu.Lock()
			lib.activity["qwen3-4b:Q4_K_M"] = &modelActivity{activeLeases: 1, lastUsedAt: time.Now()}
			lib.mu.Unlock()

			observeMu.Lock()
			tracking = true
			observeMu.Unlock()

			// Isolated smoke test sees a valid populated model, but live state dir wipes the catalog.
			wipeArch := buildRunnableKitArchive(t, "0.1.0.dev133", strings.Repeat("d", 40), fakeKitPythonConfig{
				StatusJSON:     populatedStatus("0.1.0.dev133"),
				LiveStateDir:   env.stateDir,
				LiveStatusJSON: tc.liveStatusJSON,
			})
			rawManifest, sig := signKitManifestForArchive(t, env.signer, KitChannelNext, 133, wipeArch, nil, nil)
			target := CurrentKitTarget()
			ts := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				switch r.URL.Path {
				case "/cli/localmodels/channels/next/manifest.json":
					_, _ = w.Write(rawManifest)
				case "/cli/localmodels/channels/next/manifest.json.sig":
					_, _ = w.Write([]byte(sig))
				case "/cli/localmodels/" + wipeArch.version + "/" + target + ".tgz":
					_, _ = w.Write(wipeArch.archiveBytes)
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
				Library:            lib,
				LingerVersion:      "0.2.5",
				DaemonVersion:      "0.79.0",
				UpdateChannel:      KitChannelNext,
				PublicKeys:         env.signer.publicKeys(),
				HTTPClient:         newRoutedTLSClient(ts),
				DisableNpmFallback: true,
				DisableAutoCheck:   true,
			})
			defer updater.Close()

			st, err := updater.Apply(context.Background(), KitApplyOptions{})
			if err == nil {
				t.Fatalf("expected silent catalog wipeout to trigger rollback, got status=%+v", st)
			}
			if st.State != KitUpdateStateRolledBack || st.ErrorCode != "live_verify_failed" ||
				st.RolledBackFrom != "0.1.0.dev133" || st.RolledBackTo != "0.1.0.dev111" {
				t.Fatalf("unexpected rollback status: %+v", st)
			}
			if !strings.Contains(st.ErrorMessage, tc.wantErrPart) {
				t.Fatalf("expected error message containing %q, got %q", tc.wantErrPart, st.ErrorMessage)
			}
			if cur := env.handle.Current(); cur == nil || cur.Python != env.bundled.Python || env.handle.ActiveOrigin() != KitOriginBundled {
				t.Fatalf("ToolHandle did not roll back to bundled: cur=%+v origin=%q", cur, env.handle.ActiveOrigin())
			}
			if !IsKitRejected(env.toolsRoot, wipeArch.version, wipeArch.sha256) {
				t.Fatalf("expected catalog-wipeout kit %s recorded in rejected.json", wipeArch.version)
			}

			// Verify rollback never published an empty/unavailable snapshot or wiped Pi state.
			observeMu.Lock()
			gotPublished := slices.Clone(publishedDuring)
			gotRuntimeChanges := runtimeChanges
			gotCatalogChanges := catalogChanges
			gotModelsWiped := modelsWipedMidOp
			observeMu.Unlock()
			for i, snap := range gotPublished {
				if !snap.Available || len(snap.Models) == 0 {
					t.Fatalf("published[%d] unexpectedly emitted empty/unavailable snapshot before rollback: %+v", i, snap)
				}
			}
			if gotRuntimeChanges != 0 || gotCatalogChanges != 0 {
				t.Fatalf("expected zero runtime/catalog change callbacks during failed live swap, got runtime=%d catalog=%d", gotRuntimeChanges, gotCatalogChanges)
			}
			if gotModelsWiped {
				t.Fatal("SyncLocalPiProfile wiped localmodels-lib-qwen3-4b from models.json during failed live swap")
			}
			if data, readErr := os.ReadFile(modelsJSONPath); readErr != nil || !strings.Contains(string(data), "localmodels-lib-qwen3-4b") {
				t.Fatalf("expected post-rollback models.json to retain localmodels-lib-qwen3-4b, err=%v data=%q", readErr, string(data))
			}
			if data, readErr := os.ReadFile(piCatalogPath); readErr != nil || !strings.Contains(string(data), "localmodels-lib-qwen3-4b/qwen3-4b:Q4_K_M") {
				t.Fatalf("expected post-rollback pi-catalog.json to retain remembered model, err=%v data=%q", readErr, string(data))
			}

			restored := lib.Snapshot()
			if restored == nil || !restored.Available || len(restored.Models) != 1 || restored.Models[0].ID != "qwen3-4b:Q4_K_M" {
				t.Fatalf("expected post-rollback snapshot to keep 1 model, got %+v", restored)
			}
			lib.mu.Lock()
			act := lib.activity["qwen3-4b:Q4_K_M"]
			lib.mu.Unlock()
			if act == nil || act.activeLeases != 1 {
				t.Fatalf("active LLM lease disturbed by live-verify rollback: %+v", act)
			}
		})
	}

	coldCases := []struct {
		name            string
		seedUnavailable bool
	}{
		{name: "cold_library_nil_snapshot_all_rows_invalid_rolls_back_and_rejects", seedUnavailable: false},
		{name: "cold_library_unavailable_snapshot_all_rows_invalid_rolls_back_and_rejects", seedUnavailable: true},
	}
	for _, tc := range coldCases {
		t.Run(tc.name, func(t *testing.T) {
			env := setupKitUpdaterTestEnvWithConfig(t, "0.1.0.dev111", fakeKitPythonConfig{
				StatusJSON: populatedStatus("0.1.0.dev111"),
			})
			lib := New(Options{ToolHandle: env.handle, JobDirectory: filepath.Join(t.TempDir(), "jobs")})
			defer lib.Close()

			if tc.seedUnavailable {
				// Seed an unavailable pre-swap snapshot (!Available, 0 models).
				unavail := unavailable(CodeToolFailed, "prior refresh failed", time.Now())
				lib.mu.Lock()
				lib.current = &unavail
				lib.mu.Unlock()
				if snap := lib.Snapshot(); snap == nil || snap.Available {
					t.Fatalf("expected unavailable pre-swap snapshot, got %+v", snap)
				}
			} else if snap := lib.Snapshot(); snap != nil {
				t.Fatalf("expected nil cold pre-swap snapshot, got %+v", snap)
			}

			wipeArch := buildRunnableKitArchive(t, "0.1.0.dev133", strings.Repeat("f", 40), fakeKitPythonConfig{
				StatusJSON:     populatedStatus("0.1.0.dev133"),
				LiveStateDir:   env.stateDir,
				LiveStatusJSON: allRowsInvalidLiveStatus,
			})
			rawManifest, sig := signKitManifestForArchive(t, env.signer, KitChannelNext, 133, wipeArch, nil, nil)
			target := CurrentKitTarget()
			ts := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				switch r.URL.Path {
				case "/cli/localmodels/channels/next/manifest.json":
					_, _ = w.Write(rawManifest)
				case "/cli/localmodels/channels/next/manifest.json.sig":
					_, _ = w.Write([]byte(sig))
				case "/cli/localmodels/" + wipeArch.version + "/" + target + ".tgz":
					_, _ = w.Write(wipeArch.archiveBytes)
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
				Library:            lib,
				LingerVersion:      "0.2.5",
				DaemonVersion:      "0.79.0",
				UpdateChannel:      KitChannelNext,
				PublicKeys:         env.signer.publicKeys(),
				HTTPClient:         newRoutedTLSClient(ts),
				DisableNpmFallback: true,
				DisableAutoCheck:   true,
			})
			defer updater.Close()

			st, err := updater.Apply(context.Background(), KitApplyOptions{})
			if err == nil {
				t.Fatalf("expected cold-library total row drop to trigger rollback, got status=%+v", st)
			}
			if st.State != KitUpdateStateRolledBack || st.ErrorCode != "live_verify_failed" ||
				st.RolledBackFrom != "0.1.0.dev133" || st.RolledBackTo != "0.1.0.dev111" {
				t.Fatalf("unexpected cold-library rollback status: %+v", st)
			}
			if !strings.Contains(st.ErrorMessage, "dropped all 1 model rows") {
				t.Fatalf("expected error mentioning dropped all 1 model rows, got %q", st.ErrorMessage)
			}
			if cur := env.handle.Current(); cur == nil || cur.Python != env.bundled.Python || env.handle.ActiveOrigin() != KitOriginBundled {
				t.Fatalf("ToolHandle did not roll back to bundled: cur=%+v origin=%q", cur, env.handle.ActiveOrigin())
			}
			if !IsKitRejected(env.toolsRoot, wipeArch.version, wipeArch.sha256) {
				t.Fatalf("expected cold-library wipeout kit %s recorded in rejected.json", wipeArch.version)
			}
		})
	}

	t.Run("healthy_live_swap_invokes_library_status_once", func(t *testing.T) {
		env := setupKitUpdaterTestEnvWithConfig(t, "0.1.0.dev111", fakeKitPythonConfig{
			StatusJSON: populatedStatus("0.1.0.dev111"),
		})
		lib := New(Options{ToolHandle: env.handle, JobDirectory: filepath.Join(t.TempDir(), "jobs")})
		defer lib.Close()

		initial := lib.Refresh(context.Background())
		if !initial.Available || len(initial.Models) != 1 {
			t.Fatalf("expected populated pre-swap library, got %+v", initial)
		}

		liveMarker := filepath.Join(t.TempDir(), "live-status-calls.log")
		goodArch := buildRunnableKitArchive(t, "0.1.0.dev135", strings.Repeat("1", 40), fakeKitPythonConfig{
			StatusJSON:           populatedStatus("0.1.0.dev135"),
			LiveStateDir:         env.stateDir,
			LiveStatusMarkerFile: liveMarker,
		})
		rawManifest, sig := signKitManifestForArchive(t, env.signer, KitChannelNext, 135, goodArch, nil, nil)
		target := CurrentKitTarget()
		ts := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			switch r.URL.Path {
			case "/cli/localmodels/channels/next/manifest.json":
				_, _ = w.Write(rawManifest)
			case "/cli/localmodels/channels/next/manifest.json.sig":
				_, _ = w.Write([]byte(sig))
			case "/cli/localmodels/" + goodArch.version + "/" + target + ".tgz":
				_, _ = w.Write(goodArch.archiveBytes)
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
			Library:            lib,
			LingerVersion:      "0.2.5",
			DaemonVersion:      "0.79.0",
			UpdateChannel:      KitChannelNext,
			PublicKeys:         env.signer.publicKeys(),
			HTTPClient:         newRoutedTLSClient(ts),
			DisableNpmFallback: true,
			DisableAutoCheck:   true,
		})
		defer updater.Close()

		st, err := updater.Apply(context.Background(), KitApplyOptions{})
		if err != nil || st.State != KitUpdateStateUpToDate || st.CurrentVersion != "0.1.0.dev135" {
			t.Fatalf("healthy live swap Apply failed: st=%+v err=%v", st, err)
		}
		data, readErr := os.ReadFile(liveMarker)
		if readErr != nil {
			t.Fatalf("read live status marker: %v", readErr)
		}
		if calls := strings.Count(string(data), "started"); calls != 1 {
			t.Fatalf("expected exactly 1 live library status invocation during verifyLiveSwap, got %d (%q)", calls, string(data))
		}
	})

	t.Run("concurrent_refresh_during_migrate_never_sees_unverified_empty_kit", func(t *testing.T) {
		env := setupKitUpdaterTestEnvWithConfig(t, "0.1.0.dev111", fakeKitPythonConfig{
			StatusJSON: populatedStatus("0.1.0.dev111"),
		})
		modelsJSONPath := filepath.Join(ManagedPiDir(env.stateDir), "models.json")
		lib := New(Options{ToolHandle: env.handle, JobDirectory: filepath.Join(t.TempDir(), "jobs")})
		defer lib.Close()

		initial := lib.Refresh(context.Background())
		if !initial.Available || len(initial.Models) != 1 {
			t.Fatalf("expected populated pre-swap library, got %+v", initial)
		}

		syncDir := t.TempDir()
		migrateMarker := filepath.Join(syncDir, "migrate-started")
		migrateRelease := filepath.Join(syncDir, "migrate-release")
		wipeArch := buildRunnableKitArchive(t, "0.1.0.dev136", strings.Repeat("2", 40), fakeKitPythonConfig{
			StatusJSON:      populatedStatus("0.1.0.dev136"),
			MigrateLogFile:  migrateMarker,
			MigrateWaitFile: migrateRelease,
			LiveStateDir:    env.stateDir,
			LiveStatusJSON:  literalEmptyLiveStatus,
		})
		rawManifest, sig := signKitManifestForArchive(t, env.signer, KitChannelNext, 136, wipeArch, nil, nil)
		target := CurrentKitTarget()
		ts := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			switch r.URL.Path {
			case "/cli/localmodels/channels/next/manifest.json":
				_, _ = w.Write(rawManifest)
			case "/cli/localmodels/channels/next/manifest.json.sig":
				_, _ = w.Write([]byte(sig))
			case "/cli/localmodels/" + wipeArch.version + "/" + target + ".tgz":
				_, _ = w.Write(wipeArch.archiveBytes)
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
			Library:            lib,
			LingerVersion:      "0.2.5",
			DaemonVersion:      "0.79.0",
			UpdateChannel:      KitChannelNext,
			PublicKeys:         env.signer.publicKeys(),
			HTTPClient:         newRoutedTLSClient(ts),
			DisableNpmFallback: true,
			DisableAutoCheck:   true,
		})
		defer updater.Close()

		type applyResult struct {
			st  KitUpdateStatus
			err error
		}
		done := make(chan applyResult, 1)
		go func() {
			st, err := updater.Apply(context.Background(), KitApplyOptions{})
			done <- applyResult{st: st, err: err}
		}()

		deadline := time.Now().Add(10 * time.Second)
		for time.Now().Before(deadline) {
			if _, err := os.Stat(migrateMarker); err == nil {
				break
			}
			time.Sleep(10 * time.Millisecond)
		}
		if _, err := os.Stat(migrateMarker); err != nil {
			t.Fatalf("kit migrate did not start: %v", err)
		}

		// A concurrent Refresh during kit migrate must still hit prevTool (not unverified newTool)
		// and preserve models.json intact.
		midSnap := lib.Refresh(context.Background())
		if !midSnap.Available || len(midSnap.Models) != 1 || midSnap.ToolVersion != "0.1.0.dev111" {
			t.Fatalf("concurrent Refresh during migrate saw unverified kit or lost models: %+v", midSnap)
		}
		if data, readErr := os.ReadFile(modelsJSONPath); readErr != nil || !strings.Contains(string(data), "localmodels-lib-qwen3-4b") {
			t.Fatalf("concurrent Refresh during migrate wiped models.json: err=%v data=%q", readErr, string(data))
		}

		if err := os.WriteFile(migrateRelease, []byte("go"), 0o600); err != nil {
			t.Fatal(err)
		}
		res := <-done
		if res.err == nil || res.st.State != KitUpdateStateRolledBack || res.st.ErrorCode != "live_verify_failed" {
			t.Fatalf("expected rollback on literal empty live status, got st=%+v err=%v", res.st, res.err)
		}
		if data, readErr := os.ReadFile(modelsJSONPath); readErr != nil || !strings.Contains(string(data), "localmodels-lib-qwen3-4b") {
			t.Fatalf("models.json lost localmodels-lib-qwen3-4b after rollback: err=%v data=%q", readErr, string(data))
		}
	})

	t.Run("empty_library_stays_empty_and_upgrades_cleanly", func(t *testing.T) {
		env := setupKitUpdaterTestEnv(t, "0.1.0.dev111")
		lib := New(Options{ToolHandle: env.handle, JobDirectory: filepath.Join(t.TempDir(), "jobs")})
		defer lib.Close()

		initial := lib.Refresh(context.Background())
		if !initial.Available || len(initial.Models) != 0 {
			t.Fatalf("expected empty pre-swap library, got %+v", initial)
		}

		emptyArch := buildRunnableKitArchive(t, "0.1.0.dev134", strings.Repeat("e", 40), fakeKitPythonConfig{})
		rawManifest, sig := signKitManifestForArchive(t, env.signer, KitChannelNext, 134, emptyArch, nil, nil)
		target := CurrentKitTarget()
		ts := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			switch r.URL.Path {
			case "/cli/localmodels/channels/next/manifest.json":
				_, _ = w.Write(rawManifest)
			case "/cli/localmodels/channels/next/manifest.json.sig":
				_, _ = w.Write([]byte(sig))
			case "/cli/localmodels/" + emptyArch.version + "/" + target + ".tgz":
				_, _ = w.Write(emptyArch.archiveBytes)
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
			Library:            lib,
			LingerVersion:      "0.2.5",
			DaemonVersion:      "0.79.0",
			UpdateChannel:      KitChannelNext,
			PublicKeys:         env.signer.publicKeys(),
			HTTPClient:         newRoutedTLSClient(ts),
			DisableNpmFallback: true,
			DisableAutoCheck:   true,
		})
		defer updater.Close()

		st, err := updater.Apply(context.Background(), KitApplyOptions{})
		if err != nil || st.State != KitUpdateStateUpToDate || st.CurrentVersion != "0.1.0.dev134" {
			t.Fatalf("normal empty library Apply failed: st=%+v err=%v", st, err)
		}
	})
}

func TestKitUpdaterDefaultChannelFailClosedOnDevAndEmptyBaseline(t *testing.T) {
	for _, tc := range []struct {
		name           string
		bundledVersion string
		clearBaseline  bool
	}{
		{name: "dev_baseline_never_queries_next", bundledVersion: "0.1.0.dev113"},
		{name: "empty_baseline_never_queries_next", bundledVersion: "0.1.0.dev113", clearBaseline: true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			env := setupKitUpdaterTestEnv(t, tc.bundledVersion)
			stableArch := buildRunnableKitArchive(t, "0.2.0", strings.Repeat("1", 40), fakeKitPythonConfig{})
			stableRaw, stableSig := signKitManifestForArchive(t, env.signer, KitChannelStable, 200, stableArch, nil, nil)
			nextArch := buildRunnableKitArchive(t, "0.2.1rc1", strings.Repeat("2", 40), fakeKitPythonConfig{})
			nextRaw, nextSig := signKitManifestForArchive(t, env.signer, KitChannelNext, 205, nextArch, nil, nil)

			var (
				stablePublished atomic.Bool
				nextHits        atomic.Int32
				npmHits         atomic.Int32
			)
			ts := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if strings.Contains(r.Host, "npmjs.org") || strings.Contains(r.Host, "npmmirror.com") {
					npmHits.Add(1)
					if r.URL.Path == "/@simplexai/localmodels/next" {
						_, _ = w.Write([]byte(`{"name":"@simplexai/localmodels","version":"0.2.1-rc.1"}`))
						return
					}
					_, _ = w.Write([]byte(`{"name":"@simplexai/localmodels","version":"0.2.0"}`))
					return
				}
				switch r.URL.Path {
				case "/cli/localmodels/channels/v4/next/manifest.json", "/cli/localmodels/channels/next/manifest.json":
					nextHits.Add(1)
					_, _ = w.Write(nextRaw)
				case "/cli/localmodels/channels/v4/next/manifest.json.sig", "/cli/localmodels/channels/next/manifest.json.sig":
					nextHits.Add(1)
					_, _ = w.Write([]byte(nextSig))
				case "/cli/localmodels/channels/v4/stable/manifest.json":
					if !stablePublished.Load() {
						http.Error(w, "forbidden", http.StatusForbidden)
						return
					}
					_, _ = w.Write(stableRaw)
				case "/cli/localmodels/channels/v4/stable/manifest.json.sig":
					if !stablePublished.Load() {
						http.Error(w, "forbidden", http.StatusForbidden)
						return
					}
					_, _ = w.Write([]byte(stableSig))
				case "/cli/localmodels/channels/stable/manifest.json", "/cli/localmodels/channels/stable/manifest.json.sig":
					http.NotFound(w, r)
				default:
					http.NotFound(w, r)
				}
			}))
			defer ts.Close()

			bundledTool := env.bundled
			if tc.clearBaseline {
				if err := os.Remove(filepath.Join(env.bundledDir, "package.json")); err != nil {
					t.Fatal(err)
				}
				bundledTool = nil
			}
			updater := NewKitUpdater(KitUpdaterOptions{
				ToolHandle:         env.handle,
				BundledTool:        bundledTool,
				ToolsRoot:          env.toolsRoot,
				StateDirectory:     env.stateDir,
				BaseDirectory:      env.baseDir,
				ComputerID:         "comp-fail-closed",
				LingerVersion:      "0.2.5",
				DaemonVersion:      "0.79.0",
				PublicKeys:         env.signer.publicKeys(),
				HTTPClient:         newRoutedTLSClient(ts),
				DisableNpmFallback: false,
				DisableAutoCheck:   true,
			})
			defer updater.Close()

			// 1. When stable returns 403/404, default updater must NEVER query next or npm.
			st, err := updater.Check(context.Background(), KitCheckOptions{})
			if err == nil || st.State != KitUpdateStateFailed {
				t.Fatalf("expected unpublished stable channel to fail closed, got st=%+v err=%v", st, err)
			}
			if nextHits.Load() != 0 || npmHits.Load() != 0 {
				t.Fatalf("default check leaked to next=%d or npm=%d; want 0, 0", nextHits.Load(), npmHits.Load())
			}

			// 2. When stable publishes 0.2.0 and next publishes newer 0.2.1rc1,
			// default updater picks ONLY stable 0.2.0 and never touches next.
			stablePublished.Store(true)
			st, err = updater.Check(context.Background(), KitCheckOptions{})
			if err != nil {
				t.Fatalf("Check with published stable failed: %v (status=%+v)", err, st)
			}
			if st.State != KitUpdateStateAvailable || st.Channel != KitChannelStable || st.AvailableVersion != "0.2.0" {
				t.Fatalf("expected stable 0.2.0 only, got %+v", st)
			}
			if nextHits.Load() != 0 || npmHits.Load() != 0 {
				t.Fatalf("default check leaked to next=%d or npm=%d; want 0, 0", nextHits.Load(), npmHits.Load())
			}
		})
	}
}

func TestKitUpdaterDesktopBetaCanaryOptInOverFormal020Baseline(t *testing.T) {
	for _, optIn := range []struct {
		name          string
		updateChannel string
		env           map[string]string
	}{
		{name: "desktop_beta_option", updateChannel: "beta"},
		{name: "desktop_canary_option", updateChannel: "canary"},
		{name: "localmodels_env_next", env: map[string]string{EnvLocalModelsUpdateChannel: KitChannelNext}},
		{name: "desktop_env_beta", env: map[string]string{EnvDesktopUpdateChannel: "beta"}},
	} {
		t.Run(optIn.name, func(t *testing.T) {
			env := setupKitUpdaterTestEnv(t, "0.2.0")
			nextRC := buildRunnableKitArchive(t, "0.2.1rc1", strings.Repeat("a", 40), fakeKitPythonConfig{})
			nextRaw, nextSig := signKitManifestForArchive(t, env.signer, KitChannelNext, 210, nextRC, nil, nil)
			stablePromoted := buildRunnableKitArchive(t, "0.2.1", strings.Repeat("b", 40), fakeKitPythonConfig{})
			stableRaw, stableSig := signKitManifestForArchive(t, env.signer, KitChannelStable, 211, stablePromoted, nil, nil)

			var servePromotedStable atomic.Bool
			target := CurrentKitTarget()
			ts := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				switch r.URL.Path {
				case "/cli/localmodels/channels/v4/next/manifest.json":
					_, _ = w.Write(nextRaw)
				case "/cli/localmodels/channels/v4/next/manifest.json.sig":
					_, _ = w.Write([]byte(nextSig))
				case "/cli/localmodels/channels/v4/stable/manifest.json":
					if !servePromotedStable.Load() {
						http.NotFound(w, r)
						return
					}
					_, _ = w.Write(stableRaw)
				case "/cli/localmodels/channels/v4/stable/manifest.json.sig":
					if !servePromotedStable.Load() {
						http.NotFound(w, r)
						return
					}
					_, _ = w.Write([]byte(stableSig))
				case "/cli/localmodels/0.2.1rc1/" + target + ".tgz":
					_, _ = w.Write(nextRC.archiveBytes)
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
				ComputerID:         "comp-opt-in",
				LingerVersion:      "0.2.5",
				DaemonVersion:      "0.79.0",
				Environment:        optIn.env,
				UpdateChannel:      optIn.updateChannel,
				PublicKeys:         env.signer.publicKeys(),
				HTTPClient:         newRoutedTLSClient(ts),
				DisableNpmFallback: true,
				DisableAutoCheck:   true,
			})
			defer updater.Close()

			// 1. Discovers & applies next 0.2.1rc1 over formal 0.2.0 baseline.
			st, err := updater.Apply(context.Background(), KitApplyOptions{})
			if err != nil || st.State != KitUpdateStateUpToDate || st.CurrentVersion != "0.2.1rc1" {
				t.Fatalf("Apply next over 0.2.0 failed: st=%+v err=%v", st, err)
			}

			// 2. Newer promoted stable (0.2.1 > 0.2.1rc1) wins cleanly on next policy.
			servePromotedStable.Store(true)
			st, err = updater.Check(context.Background(), KitCheckOptions{})
			if err != nil || st.State != KitUpdateStateAvailable || st.Channel != KitChannelStable || st.AvailableVersion != "0.2.1" {
				t.Fatalf("expected promoted stable 0.2.1 to beat active 0.2.1rc1, got st=%+v err=%v", st, err)
			}

			// 3. Restart on beta/canary retains 0.2.1rc1; switching back to stable retires it.
			restartedTool := env.handle.Current()
			resBeta := ResolveEffectiveKit(env.toolsRoot, restartedTool, ResolveEffectiveKitOptions{
				VerifyKitManifestOptions: VerifyKitManifestOptions{
					PublicKeys:    env.signer.publicKeys(),
					LingerVersion: "0.2.5",
					DaemonVersion: "0.79.0",
				},
				UpdateChannel: KitChannelNext,
				RetireStale:   true,
			})
			if resBeta.Origin != KitOriginActive || resBeta.RetiredStale || resBeta.Tool == nil || !strings.Contains(resBeta.Tool.Python, nextRC.sha256) {
				t.Fatalf("expected next active kit preserved on beta/canary restart, got %+v", resBeta)
			}

			resStable := ResolveEffectiveKit(env.toolsRoot, restartedTool, ResolveEffectiveKitOptions{
				VerifyKitManifestOptions: VerifyKitManifestOptions{
					PublicKeys:    env.signer.publicKeys(),
					LingerVersion: "0.2.5",
					DaemonVersion: "0.79.0",
				},
				UpdateChannel: KitChannelStable,
				RetireStale:   true,
			})
			if resStable.Origin != KitOriginBundled || !resStable.RetiredStale || resStable.Reason != "active_channel_disallowed" || resStable.Tool == nil || resStable.Tool.Python != env.bundled.Python {
				t.Fatalf("expected switching back to stable to retire next kit and restore 0.2.0, got %+v", resStable)
			}
		})
	}
}

func TestKitUpdaterExplicitCLIChannelNextOver020PersistsAcrossRestart(t *testing.T) {
	env := setupKitUpdaterTestEnv(t, "0.2.0")
	nextRC := buildRunnableKitArchive(t, "0.2.1rc1", strings.Repeat("c", 40), fakeKitPythonConfig{})
	nextRaw, nextSig := signKitManifestForArchive(t, env.signer, KitChannelNext, 220, nextRC, nil, nil)

	target := CurrentKitTarget()
	ts := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/cli/localmodels/channels/v4/next/manifest.json":
			_, _ = w.Write(nextRaw)
		case "/cli/localmodels/channels/v4/next/manifest.json.sig":
			_, _ = w.Write([]byte(nextSig))
		case "/cli/localmodels/0.2.1rc1/" + target + ".tgz":
			_, _ = w.Write(nextRC.archiveBytes)
		default:
			http.NotFound(w, r)
		}
	}))
	defer ts.Close()

	// Default stable policy (UpdateChannel omitted).
	updater := NewKitUpdater(KitUpdaterOptions{
		ToolHandle:         env.handle,
		BundledTool:        env.bundled,
		ToolsRoot:          env.toolsRoot,
		StateDirectory:     env.stateDir,
		BaseDirectory:      env.baseDir,
		ComputerID:         "comp-cli-next",
		LingerVersion:      "0.2.5",
		DaemonVersion:      "0.79.0",
		PublicKeys:         env.signer.publicKeys(),
		HTTPClient:         newRoutedTLSClient(ts),
		DisableNpmFallback: true,
		DisableAutoCheck:   true,
	})
	defer updater.Close()

	checkSt, err := updater.Check(context.Background(), KitCheckOptions{Channel: KitChannelNext})
	if err != nil || checkSt.State != KitUpdateStateAvailable || checkSt.AvailableVersion != "0.2.1rc1" {
		t.Fatalf("explicit Check(--channel next) on 0.2.0 failed: st=%+v err=%v", checkSt, err)
	}

	applySt, err := updater.Apply(context.Background(), KitApplyOptions{Channel: KitChannelNext})
	if err != nil || applySt.State != KitUpdateStateUpToDate || applySt.CurrentVersion != "0.2.1rc1" {
		t.Fatalf("explicit Apply(--channel next) on 0.2.0 failed: st=%+v err=%v", applySt, err)
	}

	active, err := ReadVerifiedActiveKit(env.toolsRoot, VerifyKitManifestOptions{
		PublicKeys:    env.signer.publicKeys(),
		LingerVersion: "0.2.5",
		DaemonVersion: "0.79.0",
	})
	if err != nil {
		t.Fatalf("ReadVerifiedActiveKit: %v", err)
	}
	if active.Record.RequestedChannel != KitChannelNext {
		t.Fatalf("active.json RequestedChannel = %q, want %q", active.Record.RequestedChannel, KitChannelNext)
	}

	// Simulated restart under default stable policy must keep explicit CLI --channel next active.
	res := ResolveEffectiveKit(env.toolsRoot, env.handle.Current(), ResolveEffectiveKitOptions{
		VerifyKitManifestOptions: VerifyKitManifestOptions{
			PublicKeys:    env.signer.publicKeys(),
			LingerVersion: "0.2.5",
			DaemonVersion: "0.79.0",
		},
		RetireStale: true,
	})
	if res.Origin != KitOriginActive || res.RetiredStale || res.Tool == nil || !strings.Contains(res.Tool.Python, nextRC.sha256) {
		t.Fatalf("explicit CLI --channel next kit did not survive restart under default stable policy: %+v", res)
	}
}

func TestKitUpdaterHTTP403And404NeverFallbackToNpmDistTags(t *testing.T) {
	for _, tc := range []struct {
		name               string
		channel            string
		v4StatusCode       int
		rootStatusCode     int
		v4TransportError   bool
		rootTransportError bool
		expectNpmHits      bool
		wantErrorCode      string
	}{
		{name: "stable_403_never_hits_npm", channel: KitChannelStable, v4StatusCode: http.StatusForbidden, rootStatusCode: http.StatusForbidden, expectNpmHits: false, wantErrorCode: "http_status_error"},
		{name: "stable_404_never_hits_npm", channel: KitChannelStable, v4StatusCode: http.StatusNotFound, rootStatusCode: http.StatusNotFound, expectNpmHits: false, wantErrorCode: "http_status_error"},
		{name: "next_403_never_hits_npm", channel: KitChannelNext, v4StatusCode: http.StatusForbidden, rootStatusCode: http.StatusForbidden, expectNpmHits: false, wantErrorCode: "http_status_error"},
		{name: "next_404_never_hits_npm", channel: KitChannelNext, v4StatusCode: http.StatusNotFound, rootStatusCode: http.StatusNotFound, expectNpmHits: false, wantErrorCode: "http_status_error"},
		{name: "stable_v4_404_root_503_never_hits_npm", channel: KitChannelStable, v4StatusCode: http.StatusNotFound, rootStatusCode: http.StatusServiceUnavailable, expectNpmHits: false, wantErrorCode: "http_status_error"},
		{name: "stable_v4_403_root_503_never_hits_npm", channel: KitChannelStable, v4StatusCode: http.StatusForbidden, rootStatusCode: http.StatusServiceUnavailable, expectNpmHits: false, wantErrorCode: "http_status_error"},
		{name: "next_v4_404_root_503_never_hits_npm", channel: KitChannelNext, v4StatusCode: http.StatusNotFound, rootStatusCode: http.StatusServiceUnavailable, expectNpmHits: false, wantErrorCode: "http_status_error"},
		{name: "stable_v4_404_root_transport_error_never_hits_npm", channel: KitChannelStable, v4StatusCode: http.StatusNotFound, rootTransportError: true, expectNpmHits: false, wantErrorCode: "fetch_failed"},
		{name: "next_v4_403_root_transport_error_never_hits_npm", channel: KitChannelNext, v4StatusCode: http.StatusForbidden, rootTransportError: true, expectNpmHits: false, wantErrorCode: "fetch_failed"},
		{name: "stable_503_falls_back_to_npm", channel: KitChannelStable, v4StatusCode: http.StatusServiceUnavailable, rootStatusCode: http.StatusServiceUnavailable, expectNpmHits: true},
		{name: "next_503_falls_back_to_npm", channel: KitChannelNext, v4StatusCode: http.StatusServiceUnavailable, rootStatusCode: http.StatusServiceUnavailable, expectNpmHits: true},
		{name: "stable_transport_error_falls_back_to_npm", channel: KitChannelStable, v4TransportError: true, expectNpmHits: true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			env := setupKitUpdaterTestEnv(t, "0.2.0")
			ver := "0.2.1"
			npmVer := "0.2.1"
			distTag := "latest"
			if tc.channel == KitChannelNext {
				ver = "0.2.1rc1"
				npmVer = "0.2.1-rc.1"
				distTag = "next"
			}
			arch := buildRunnableKitArchive(t, ver, strings.Repeat("d", 40), fakeKitPythonConfig{})
			rawManifest, sig := signKitManifestForArchive(t, env.signer, tc.channel, 230, arch, nil, nil)

			metaTarPath := filepath.Join(t.TempDir(), "meta.tgz")
			writeTarGzFixture(t, metaTarPath, []tarFixtureEntry{
				{Name: "package/manifest.json", Body: rawManifest},
				{Name: "package/manifest.json.sig", Body: []byte(sig)},
			})
			metaTarBytes, err := os.ReadFile(metaTarPath)
			if err != nil {
				t.Fatal(err)
			}

			var npmHits atomic.Int32
			closeConn := func(w http.ResponseWriter) {
				hj, ok := w.(http.Hijacker)
				if ok {
					if conn, _, hErr := hj.Hijack(); hErr == nil {
						_ = conn.Close()
					}
				}
			}
			ts := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if strings.Contains(r.Host, "npmjs.org") || strings.Contains(r.Host, "npmmirror.com") {
					npmHits.Add(1)
					switch r.URL.Path {
					case "/@simplexai/localmodels/" + distTag:
						_, _ = fmt.Fprintf(w, `{"name":"@simplexai/localmodels","version":%q,"dist":{"tarball":"https://registry.npmjs.org/@simplexai/localmodels/-/localmodels-%s.tgz"}}`, npmVer, npmVer)
					case "/@simplexai/localmodels/-/localmodels-" + npmVer + ".tgz":
						_, _ = w.Write(metaTarBytes)
					default:
						http.NotFound(w, r)
					}
					return
				}
				if strings.HasPrefix(r.URL.Path, "/cli/localmodels/channels/v4/") {
					if tc.v4TransportError {
						closeConn(w)
						return
					}
					w.WriteHeader(tc.v4StatusCode)
					return
				}
				if strings.HasPrefix(r.URL.Path, "/cli/localmodels/channels/") {
					if tc.rootTransportError {
						closeConn(w)
						return
					}
					w.WriteHeader(tc.rootStatusCode)
					return
				}
				if r.URL.Path == "/cli/localmodels/"+ver+"/manifest.json" {
					_, _ = w.Write(rawManifest)
					return
				}
				if r.URL.Path == "/cli/localmodels/"+ver+"/manifest.json.sig" {
					_, _ = w.Write([]byte(sig))
					return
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
				ComputerID:         "comp-http-fallback",
				LingerVersion:      "0.2.5",
				DaemonVersion:      "0.79.0",
				PublicKeys:         env.signer.publicKeys(),
				HTTPClient:         newRoutedTLSClient(ts),
				DisableNpmFallback: false,
				DisableAutoCheck:   true,
			})
			defer updater.Close()

			st, err := updater.Check(context.Background(), KitCheckOptions{Channel: tc.channel})
			if tc.expectNpmHits {
				if err != nil || st.State != KitUpdateStateAvailable || st.AvailableVersion != ver {
					t.Fatalf("expected npm fallback to discover %s, got st=%+v err=%v", ver, st, err)
				}
				if npmHits.Load() == 0 {
					t.Fatal("expected npm fallback to be queried on CDN outage, got 0 hits")
				}
				return
			}
			if err == nil || st.State != KitUpdateStateFailed || st.ErrorCode != tc.wantErrorCode {
				t.Fatalf("expected fail closed with %s, got st=%+v err=%v", tc.wantErrorCode, st, err)
			}
			if npmHits.Load() != 0 {
				t.Fatalf("case %s unexpectedly fell back to npm %d times; want 0", tc.name, npmHits.Load())
			}
		})
	}
}

func TestKitUpdaterLegacyRootPrereleaseOnFormal020StableChannel(t *testing.T) {
	t.Run("older_legacy_v3_prerelease_on_channels_stable_settles_up_to_date_with_zero_npm_hits", func(t *testing.T) {
		env := setupKitUpdaterTestEnv(t, "0.2.0")
		legacyArch := buildRunnableKitArchive(t, "0.1.0.dev116", strings.Repeat("e", 40), fakeKitPythonConfig{})
		legacyRaw, legacySig := signKitManifestForArchive(t, env.signer, KitChannelStable, 116, legacyArch, nil, nil)

		var npmHits atomic.Int32
		ts := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if strings.Contains(r.Host, "npmjs.org") || strings.Contains(r.Host, "npmmirror.com") {
				npmHits.Add(1)
				http.NotFound(w, r)
				return
			}
			switch r.URL.Path {
			case "/cli/localmodels/channels/v4/stable/manifest.json",
				"/cli/localmodels/channels/v4/stable/manifest.json.sig":
				http.NotFound(w, r)
			case "/cli/localmodels/channels/stable/manifest.json":
				_, _ = w.Write(legacyRaw)
			case "/cli/localmodels/channels/stable/manifest.json.sig":
				_, _ = w.Write([]byte(legacySig))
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
			ComputerID:         "comp-legacy-v3-stable",
			LingerVersion:      "0.2.5",
			DaemonVersion:      "0.79.0",
			PublicKeys:         env.signer.publicKeys(),
			HTTPClient:         newRoutedTLSClient(ts),
			DisableNpmFallback: false,
			DisableAutoCheck:   true,
		})
		defer updater.Close()

		// Default/background check must settle up_to_date without triggering an error banner.
		st, err := updater.Check(context.Background(), KitCheckOptions{})
		if err != nil {
			t.Fatalf("expected up_to_date for older legacy stable prerelease, got err=%v st=%+v", err, st)
		}
		if st.State != KitUpdateStateUpToDate || st.ErrorCode != "" || st.AvailableVersion != "" {
			t.Fatalf("expected clean up_to_date, got %+v", st)
		}
		if npmHits.Load() != 0 {
			t.Fatalf("unexpected npm fallback hits: %d", npmHits.Load())
		}

		// Explicit --channel stable check still fails closed with channel_disallowed.
		explicitSt, explicitErr := updater.Check(context.Background(), KitCheckOptions{Channel: KitChannelStable})
		if explicitErr == nil || explicitSt.State != KitUpdateStateFailed || explicitSt.ErrorCode != "channel_disallowed" {
			t.Fatalf("expected explicit --channel stable to fail closed with channel_disallowed, got st=%+v err=%v", explicitSt, explicitErr)
		}
		if npmHits.Load() != 0 {
			t.Fatalf("unexpected npm fallback hits after explicit check: %d", npmHits.Load())
		}
	})

	t.Run("newer_disallowed_prerelease_on_channels_stable_still_fails_closed", func(t *testing.T) {
		env := setupKitUpdaterTestEnv(t, "0.2.0")
		newerRC := buildRunnableKitArchive(t, "0.2.1rc1", strings.Repeat("f", 40), fakeKitPythonConfig{})
		newerRaw, newerSig := signKitManifestForArchive(t, env.signer, KitChannelStable, 210, newerRC, nil, nil)

		var npmHits atomic.Int32
		ts := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if strings.Contains(r.Host, "npmjs.org") || strings.Contains(r.Host, "npmmirror.com") {
				npmHits.Add(1)
				http.NotFound(w, r)
				return
			}
			switch r.URL.Path {
			case "/cli/localmodels/channels/v4/stable/manifest.json",
				"/cli/localmodels/channels/v4/stable/manifest.json.sig":
				http.NotFound(w, r)
			case "/cli/localmodels/channels/stable/manifest.json":
				_, _ = w.Write(newerRaw)
			case "/cli/localmodels/channels/stable/manifest.json.sig":
				_, _ = w.Write([]byte(newerSig))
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
			ComputerID:         "comp-newer-prerelease-stable",
			LingerVersion:      "0.2.5",
			DaemonVersion:      "0.79.0",
			PublicKeys:         env.signer.publicKeys(),
			HTTPClient:         newRoutedTLSClient(ts),
			DisableNpmFallback: false,
			DisableAutoCheck:   true,
		})
		defer updater.Close()

		st, err := updater.Check(context.Background(), KitCheckOptions{})
		if err == nil || st.State != KitUpdateStateFailed || st.ErrorCode != "channel_disallowed" {
			t.Fatalf("expected newer disallowed prerelease on channels/stable to fail closed with channel_disallowed, got st=%+v err=%v", st, err)
		}
		if npmHits.Load() != 0 {
			t.Fatalf("unexpected npm fallback hits: %d", npmHits.Load())
		}
	})
}
