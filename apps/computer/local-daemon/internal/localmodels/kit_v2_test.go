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
	"path/filepath"
	"runtime"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	wire "github.com/simplexai-labs/linger/contracts-go/runnergateway"
)

type builtTestV2Runtime struct {
	pkg            string
	version        string
	pythonRel      string
	sha256         string
	bytes          int64
	manifestSHA256 string
	archiveBytes   []byte
	pyBytes        []byte
}

type builtTestV2Kit struct {
	version        string
	npmVersion     string
	commit         string
	sha256         string
	bytes          int64
	manifestSHA256 string
	archiveBytes   []byte
	runtime        builtTestV2Runtime
	pycSourceMtime uint32
}

func buildRunnableV2RuntimeArchive(t *testing.T, rtVersion string, pyCfg fakeKitPythonConfig) builtTestV2Runtime {
	t.Helper()
	target := CurrentKitTarget()
	parts := strings.SplitN(target, "-", 2)
	pythonRel, pyBytes, _ := makeFakeKitPythonAndModuleFiles(t, pyCfg)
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

	archivePath := filepath.Join(t.TempDir(), "runtime-"+rtVersion+".tgz")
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

func buildRunnableV2ThinKitArchive(
	t *testing.T,
	version string,
	commit string,
	rt builtTestV2Runtime,
	pyCfg fakeKitPythonConfig,
) builtTestV2Kit {
	t.Helper()
	npmVer, ok := ToNpmSemver(version)
	if !ok {
		t.Fatalf("invalid version %q", version)
	}
	target := CurrentKitTarget()
	parts := strings.SplitN(target, "-", 2)
	pyCfg.ToolVersion = version
	if pyCfg.CapabilitiesJSON == "" {
		pyCfg.CapabilitiesJSON = `{"schema":"localmodels.capabilities/v1","compatibility":{"cliContract":"4.0"}}`
	}
	_, _, modFiles := makeFakeKitPythonAndModuleFiles(t, pyCfg)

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
		"modules/localmodels/sample.py":                          sha256HexBytes(sampleSrc),
		"modules/localmodels/__pycache__/sample.cpython-312.pyc": sha256HexBytes(samplePyc),
	}
	entries := []tarFixtureEntry{
		{Name: "package/", Typeflag: tar.TypeDir, Mode: 0o755},
		{Name: "package/package.json", Body: pkgJSON, Mode: 0o644},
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

	archivePath := filepath.Join(t.TempDir(), "kit-v2-"+version+".tgz")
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

func signV2KitManifestForArchive(
	t *testing.T,
	signer testKitSigner,
	channel string,
	seq int64,
	arch builtTestV2Kit,
	customize manifestCustomizeFunc,
) ([]byte, string) {
	t.Helper()
	target := CurrentKitTarget()
	doc := map[string]any{
		"schema":       2,
		"keyId":        signer.keyID,
		"channel":      channel,
		"sequence":     seq,
		"publishedAt":  "2026-12-08T00:00:00Z",
		"version":      arch.version,
		"npmVersion":   arch.npmVersion,
		"sourceCommit": arch.commit,
		"compatibility": map[string]any{
			"cliContract":      "4.0",
			"archiveLayout":    SupportedKitArchiveLayoutV2,
			"minLingerVersion": "0.2.3",
			"maxLingerVersion": nil,
			"minDaemonVersion": "0.77.0",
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
				"url":            "https://releases.heylinger.com/cli/localmodels/" + arch.version + "/" + target + ".tgz",
				"sha256":         arch.sha256,
				"bytes":          arch.bytes,
				"sourceCommit":   arch.commit,
				"manifestSha256": arch.manifestSHA256,
				"pythonRuntime": map[string]any{
					"package":        arch.runtime.pkg,
					"version":        arch.runtime.version,
					"url":            "https://releases.heylinger.com/cli/localmodels/python/" + arch.runtime.version + "/" + target + ".tgz",
					"sha256":         arch.runtime.sha256,
					"bytes":          arch.runtime.bytes,
					"manifestSha256": arch.runtime.manifestSHA256,
					"python":         arch.runtime.pythonRel,
				},
			},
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

func TestUnpackAndVerifyV2SharedRuntimeAndThinKit(t *testing.T) {
	toolsRoot := filepath.Join(t.TempDir(), "tools", "localmodels")
	target := CurrentKitTarget()
	rt := buildRunnableV2RuntimeArchive(t, "3.12.16-r20260325.1a2b3c4d", fakeKitPythonConfig{})
	kit := buildRunnableV2ThinKitArchive(t, "0.2.0rc1", strings.Repeat("a", 40), rt, fakeKitPythonConfig{})

	rtArchivePath := filepath.Join(t.TempDir(), "rt.tgz")
	if err := os.WriteFile(rtArchivePath, rt.archiveBytes, 0o600); err != nil {
		t.Fatal(err)
	}
	rtSpec := KitManifestPythonRuntime{
		Package:        rt.pkg,
		Version:        rt.version,
		URL:            "https://releases.heylinger.com/cli/localmodels/python/" + rt.version + "/" + target + ".tgz",
		SHA256:         rt.sha256,
		Bytes:          rt.bytes,
		ManifestSHA256: rt.manifestSHA256,
		Python:         rt.pythonRel,
	}
	unpackedRT, err := unpackAndVerifyRuntimeArchive(context.Background(), rtArchivePath, toolsRoot, target, rtSpec)
	if err != nil {
		t.Fatalf("unpackAndVerifyRuntimeArchive: %v", err)
	}
	expectedRTDir := filepath.Join(toolsRoot, kitRuntimesDirName, rt.sha256)
	expectedRTPython := filepath.Join(expectedRTDir, filepath.FromSlash(rt.pythonRel))
	if unpackedRT != expectedRTPython {
		t.Fatalf("unpacked runtime python = %q, want %q", unpackedRT, expectedRTPython)
	}
	if _, err := verifyExistingRuntimeDir(context.Background(), toolsRoot, target, rtSpec); err != nil {
		t.Fatalf("verifyExistingRuntimeDir: %v", err)
	}

	kitArchivePath := filepath.Join(t.TempDir(), "thin.tgz")
	if err := os.WriteFile(kitArchivePath, kit.archiveBytes, 0o600); err != nil {
		t.Fatal(err)
	}
	kitSpec := KitManifestTarget{
		URL:            "https://releases.heylinger.com/cli/localmodels/0.2.0rc1/" + target + ".tgz",
		SHA256:         kit.sha256,
		Bytes:          kit.bytes,
		SourceCommit:   kit.commit,
		ManifestSHA256: kit.manifestSHA256,
		PythonRuntime:  &rtSpec,
	}
	unpackedKit, err := unpackAndVerifyKitArchive(context.Background(), kitArchivePath, toolsRoot, target, kitSpec, "")
	if err != nil {
		t.Fatalf("unpackAndVerifyKitArchive v2: %v", err)
	}
	if unpackedKit.Python != unpackedRT {
		t.Fatalf("v2 Python = %q, want shared runtime %q", unpackedKit.Python, unpackedRT)
	}
	if unpackedKit.ModuleDirectory != filepath.Join(toolsRoot, kit.sha256, "modules") {
		t.Fatalf("v2 ModuleDirectory = %q, want %q", unpackedKit.ModuleDirectory, filepath.Join(toolsRoot, kit.sha256, "modules"))
	}

	reused, err := verifyExistingKitDir(context.Background(), toolsRoot, target, kitSpec)
	if err != nil {
		t.Fatalf("verifyExistingKitDir v2: %v", err)
	}
	if reused.Python != unpackedRT || reused.ModuleDirectory != unpackedKit.ModuleDirectory {
		t.Fatalf("reused v2 mismatch: %+v", reused)
	}

	// Verify KitDirFromTool recognizes v2 kits whose Python lives under <toolsRoot>/python/<rtSha>.
	tool := &Tool{Python: unpackedKit.Python, ModuleDirectory: unpackedKit.ModuleDirectory}
	gotRoot, kitDir, ok := KitDirFromTool(tool)
	if !ok || gotRoot != toolsRoot || kitDir != unpackedKit.KitDir {
		t.Fatalf("KitDirFromTool = (%q, %q, %v), want (%q, %q, true)", gotRoot, kitDir, ok, toolsRoot, unpackedKit.KitDir)
	}

	// Verify PruneUnusedKitDirs preserves the shared runtime referenced by the kept kit
	// while removing an unreferenced stale runtime directory.
	staleRTDir := filepath.Join(toolsRoot, kitRuntimesDirName, strings.Repeat("f", 64))
	if err := os.MkdirAll(staleRTDir, 0o700); err != nil {
		t.Fatal(err)
	}
	if _, err := PruneUnusedKitDirs(toolsRoot, PruneKitDirsOptions{
		KeepDirs: []string{unpackedKit.KitDir},
	}); err != nil {
		t.Fatalf("PruneUnusedKitDirs: %v", err)
	}
	if _, err := os.Stat(expectedRTDir); err != nil {
		t.Fatalf("kept shared runtime was pruned: %v", err)
	}
	if _, err := os.Stat(staleRTDir); !os.IsNotExist(err) {
		t.Fatalf("expected stale runtime dir to be pruned, stat err=%v", err)
	}

	// Tampering runtime.json must fail closed on verifyExistingKitDir.
	if runtime.GOOS != "windows" {
		_ = os.Chmod(expectedRTDir, 0o700)
	}
	if err := os.WriteFile(filepath.Join(expectedRTDir, "runtime.json"), []byte(`{"tampered":true}`), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := verifyExistingKitDir(context.Background(), toolsRoot, target, kitSpec); err == nil {
		t.Fatal("expected verifyExistingKitDir to fail on tampered shared runtime.json")
	}
}

func TestKitUpdaterV1ToV2UpgradeSharedRuntimeCacheReuseAndChannelsV4(t *testing.T) {
	env := setupKitUpdaterTestEnv(t, "0.1.0.dev114")
	target := CurrentKitTarget()

	rt := buildRunnableV2RuntimeArchive(t, "3.12.16-r20260325.1a2b3c4d", fakeKitPythonConfig{})
	kitV2First := buildRunnableV2ThinKitArchive(t, "0.2.0rc1", strings.Repeat("2", 40), rt, fakeKitPythonConfig{})
	kitV2Second := buildRunnableV2ThinKitArchive(t, "0.2.0", strings.Repeat("3", 40), rt, fakeKitPythonConfig{})

	manifest1, sig1 := signV2KitManifestForArchive(t, env.signer, KitChannelNext, 200, kitV2First, nil)
	manifest2, sig2 := signV2KitManifestForArchive(t, env.signer, KitChannelNext, 201, kitV2Second, nil)

	var currentManifest atomic.Pointer[[]byte]
	var currentSig atomic.Pointer[string]
	currentManifest.Store(&manifest1)
	currentSig.Store(&sig1)

	var v4FeedHits atomic.Int32
	var rootFeedHits atomic.Int32
	var runtimeDownloads atomic.Int32
	var kit1Downloads atomic.Int32
	var kit2Downloads atomic.Int32

	ts := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/cli/localmodels/channels/v4/next/manifest.json":
			v4FeedHits.Add(1)
			_, _ = w.Write(*currentManifest.Load())
		case "/cli/localmodels/channels/v4/next/manifest.json.sig":
			_, _ = w.Write([]byte(*currentSig.Load()))
		case "/cli/localmodels/channels/next/manifest.json", "/cli/localmodels/channels/next/manifest.json.sig":
			rootFeedHits.Add(1)
			http.NotFound(w, r)
		case "/cli/localmodels/python/" + rt.version + "/" + target + ".tgz":
			runtimeDownloads.Add(1)
			_, _ = w.Write(rt.archiveBytes)
		case "/cli/localmodels/0.2.0rc1/" + target + ".tgz":
			kit1Downloads.Add(1)
			_, _ = w.Write(kitV2First.archiveBytes)
		case "/cli/localmodels/0.2.0/" + target + ".tgz":
			kit2Downloads.Add(1)
			_, _ = w.Write(kitV2Second.archiveBytes)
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
		ComputerID:         "comp-v2-test",
		LingerVersion:      "0.2.3",
		DaemonVersion:      "0.77.0",
		UpdateChannel:      KitChannelNext,
		PublicKeys:         env.signer.publicKeys(),
		HTTPClient:         newRoutedTLSClient(ts),
		DisableNpmFallback: true,
		DisableAutoCheck:   true,
	})

	// 1. Check prefers channels/v4/ and counts thin kit + uncached runtime bytes.
	st1, err := updater.Check(context.Background(), KitCheckOptions{})
	if err != nil {
		t.Fatalf("first Check: %v", err)
	}
	if st1.State != KitUpdateStateAvailable || st1.AvailableVersion != "0.2.0rc1" {
		t.Fatalf("first Check = %+v, want available 0.2.0rc1", st1)
	}
	if wantBytes := kitV2First.bytes + rt.bytes; st1.DownloadBytes != wantBytes {
		t.Fatalf("first DownloadBytes = %d, want %d (kit %d + runtime %d)", st1.DownloadBytes, wantBytes, kitV2First.bytes, rt.bytes)
	}
	if v4FeedHits.Load() == 0 || rootFeedHits.Load() != 0 {
		t.Fatalf("expected channels/v4/ precedence (v4=%d, root=%d)", v4FeedHits.Load(), rootFeedHits.Load())
	}

	// 2. Apply v1 -> v2 upgrade: downloads shared runtime once + thin kit 1 once.
	if _, err := updater.Apply(context.Background(), KitApplyOptions{}); err != nil {
		t.Fatalf("first Apply (v1->v2): %v", err)
	}
	if runtimeDownloads.Load() != 1 || kit1Downloads.Load() != 1 {
		t.Fatalf("downloads after v1->v2 = (runtime=%d, kit1=%d), want (1, 1)", runtimeDownloads.Load(), kit1Downloads.Load())
	}
	afterFirst := env.handle.Current()
	expectedPython := filepath.Join(env.toolsRoot, kitRuntimesDirName, rt.sha256, filepath.FromSlash(rt.pythonRel))
	if afterFirst.Python != expectedPython {
		t.Fatalf("active Python after v1->v2 = %q, want %q", afterFirst.Python, expectedPython)
	}
	if afterFirst.ModuleDirectory != filepath.Join(env.toolsRoot, kitV2First.sha256, "modules") {
		t.Fatalf("active ModuleDirectory after v1->v2 = %q", afterFirst.ModuleDirectory)
	}

	// 3. Publish second v2 thin kit sharing the exact same Python runtime.
	currentManifest.Store(&manifest2)
	currentSig.Store(&sig2)
	st2, err := updater.Check(context.Background(), KitCheckOptions{})
	if err != nil {
		t.Fatalf("second Check: %v", err)
	}
	if st2.State != KitUpdateStateAvailable || st2.AvailableVersion != "0.2.0" {
		t.Fatalf("second Check = %+v, want available 0.2.0", st2)
	}
	if st2.DownloadBytes != kitV2Second.bytes {
		t.Fatalf("second DownloadBytes = %d, want thin-kit-only %d (shared runtime already cached)", st2.DownloadBytes, kitV2Second.bytes)
	}

	// 4. Apply v2 -> v2 upgrade: ZERO additional downloads of shared runtime!
	if _, err := updater.Apply(context.Background(), KitApplyOptions{}); err != nil {
		t.Fatalf("second Apply (v2->v2): %v", err)
	}
	if runtimeDownloads.Load() != 1 || kit2Downloads.Load() != 1 {
		t.Fatalf("downloads after v2->v2 = (runtime=%d, kit2=%d), want (1, 1)", runtimeDownloads.Load(), kit2Downloads.Load())
	}
	afterSecond := env.handle.Current()
	if afterSecond.Python != expectedPython {
		t.Fatalf("active Python after v2->v2 = %q, want reused %q", afterSecond.Python, expectedPython)
	}
	if afterSecond.ModuleDirectory != filepath.Join(env.toolsRoot, kitV2Second.sha256, "modules") {
		t.Fatalf("active ModuleDirectory after v2->v2 = %q", afterSecond.ModuleDirectory)
	}
}

func TestKitUpdaterV2LiveFailureRollsBackToV1(t *testing.T) {
	env := setupKitUpdaterTestEnv(t, "0.1.0.dev114")
	target := CurrentKitTarget()

	liveFailCfg := fakeKitPythonConfig{
		LiveStateDir:   env.stateDir,
		LiveStatusExit: 1, // Passes isolated smoke tests, fails live refresh -> forces rollback!
	}
	rt := buildRunnableV2RuntimeArchive(t, "3.12.16-r20260325.1a2b3c4d", liveFailCfg)
	badV2 := buildRunnableV2ThinKitArchive(t, "0.2.0rc1", strings.Repeat("4", 40), rt, liveFailCfg)
	manifestRaw, sig := signV2KitManifestForArchive(t, env.signer, KitChannelNext, 200, badV2, nil)

	ts := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/cli/localmodels/channels/v4/next/manifest.json":
			_, _ = w.Write(manifestRaw)
		case "/cli/localmodels/channels/v4/next/manifest.json.sig":
			_, _ = w.Write([]byte(sig))
		case "/cli/localmodels/python/" + rt.version + "/" + target + ".tgz":
			_, _ = w.Write(rt.archiveBytes)
		case "/cli/localmodels/0.2.0rc1/" + target + ".tgz":
			_, _ = w.Write(badV2.archiveBytes)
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
		ComputerID:         "comp-v2-rollback",
		LingerVersion:      "0.2.3",
		DaemonVersion:      "0.77.0",
		UpdateChannel:      KitChannelNext,
		PublicKeys:         env.signer.publicKeys(),
		HTTPClient:         newRoutedTLSClient(ts),
		DisableNpmFallback: true,
		DisableAutoCheck:   true,
	})

	st, err := updater.Check(context.Background(), KitCheckOptions{})
	if err != nil {
		t.Fatalf("Check: %v", err)
	}
	if st.State != KitUpdateStateAvailable {
		t.Fatalf("Check = %+v, want available", st)
	}
	if _, err := updater.Apply(context.Background(), KitApplyOptions{}); err == nil {
		t.Fatal("expected Apply to fail and roll back on live refresh error")
	}
	if got := env.handle.Current(); got.Python != env.bundled.Python || got.ModuleDirectory != env.bundled.ModuleDirectory {
		t.Fatalf("expected rollback to v1 bundled kit (%q, %q), got (%q, %q)", env.bundled.Python, env.bundled.ModuleDirectory, got.Python, got.ModuleDirectory)
	}
	final := updater.Status()
	if final.State != KitUpdateStateRolledBack {
		t.Fatalf("final state = %q, want %q (status=%+v)", final.State, KitUpdateStateRolledBack, final)
	}
	// Give async status listeners a beat if any.
	_ = time.Now()
}

func TestNormalizeToolVersionPrereleases(t *testing.T) {
	cases := map[string]string{
		"0.1.0-dev.114": "0.1.0.dev114",
		"0.2.0-rc.1":    "0.2.0rc1",
		"0.2.0-a.1":     "0.2.0a1",
		"0.2.0-b.2":     "0.2.0b2",
		"0.2.0rc1":      "0.2.0rc1",
		"0.2.0":         "0.2.0",
	}
	for input, want := range cases {
		if got := normalizeToolVersion(input); got != want {
			t.Errorf("normalizeToolVersion(%q) = %q, want %q", input, got, want)
		}
	}
}

func TestKitUpdaterV4TrackFallsBackToRootWhenIneligible(t *testing.T) {
	target := CurrentKitTarget()
	rt := buildRunnableV2RuntimeArchive(t, "3.12.16-r20260325.1a2b3c4d", fakeKitPythonConfig{})
	kitV2 := buildRunnableV2ThinKitArchive(t, "0.2.0rc1", strings.Repeat("5", 40), rt, fakeKitPythonConfig{})
	kitV1 := buildRunnableKitArchive(t, "0.1.0.dev120", strings.Repeat("6", 40), fakeKitPythonConfig{})

	// Pick a deterministic computerID that lands outside a 1% rollout bucket so
	// partial-rollout exclusion fallback is tested without flakiness.
	partialExcludedComputerID := "comp-v4-partial-excluded"
	for i := range 200 {
		candidate := fmt.Sprintf("comp-v4-partial-%d", i)
		if !IsInRollout(candidate, KitManifestRollout{Percent: 1, Salt: kitV2.version}) {
			partialExcludedComputerID = candidate
			break
		}
	}

	cases := []struct {
		name         string
		customizeV4  manifestCustomizeFunc
		v4StatusCode int
		wantRootHits int32
		wantState    KitUpdateState
		wantVersion  string
	}{
		{
			name: "v4 partial rollout exclusion falls back to compatible root v3",
			customizeV4: func(doc map[string]any) {
				doc["rollout"].(map[string]any)["percent"] = 1
			},
			wantRootHits: 1,
			wantState:    KitUpdateStateAvailable,
			wantVersion:  "0.1.0.dev120",
		},
		{
			name: "v4 incompatible minLingerVersion falls back to compatible root v3",
			customizeV4: func(doc map[string]any) {
				doc["compatibility"].(map[string]any)["minLingerVersion"] = "0.9.0"
			},
			wantRootHits: 1,
			wantState:    KitUpdateStateAvailable,
			wantVersion:  "0.1.0.dev120",
		},
		{
			name:         "v4 HTTP 404 (not published) falls back to root v3",
			v4StatusCode: http.StatusNotFound,
			wantRootHits: 1,
			wantState:    KitUpdateStateAvailable,
			wantVersion:  "0.1.0.dev120",
		},
		{
			name:         "v4 HTTP 403 (legacy CDN missing object) falls back to root v3",
			v4StatusCode: http.StatusForbidden,
			wantRootHits: 1,
			wantState:    KitUpdateStateAvailable,
			wantVersion:  "0.1.0.dev120",
		},
		{
			name:         "v4 HTTP 503 skips redundant root CDN probe",
			v4StatusCode: http.StatusServiceUnavailable,
			wantRootHits: 0,
			wantState:    KitUpdateStateFailed,
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			env := setupKitUpdaterTestEnv(t, "0.1.0.dev114")
			v4Raw, v4Sig := signV2KitManifestForArchive(t, env.signer, KitChannelNext, 200, kitV2, tc.customizeV4)
			rootRaw, rootSig := signKitManifestForArchive(t, env.signer, KitChannelNext, 120, kitV1, nil, nil)

			var rootHits atomic.Int32
			ts := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				switch r.URL.Path {
				case "/cli/localmodels/channels/v4/next/manifest.json":
					if tc.v4StatusCode != 0 {
						w.WriteHeader(tc.v4StatusCode)
						return
					}
					_, _ = w.Write(v4Raw)
				case "/cli/localmodels/channels/v4/next/manifest.json.sig":
					if tc.v4StatusCode != 0 {
						w.WriteHeader(tc.v4StatusCode)
						return
					}
					_, _ = w.Write([]byte(v4Sig))
				case "/cli/localmodels/channels/next/manifest.json":
					rootHits.Add(1)
					_, _ = w.Write(rootRaw)
				case "/cli/localmodels/channels/next/manifest.json.sig":
					_, _ = w.Write([]byte(rootSig))
				case "/cli/localmodels/channels/v4/stable/manifest.json",
					"/cli/localmodels/channels/v4/stable/manifest.json.sig",
					"/cli/localmodels/channels/stable/manifest.json",
					"/cli/localmodels/channels/stable/manifest.json.sig":
					http.NotFound(w, r)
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
				ComputerID:         partialExcludedComputerID,
				LingerVersion:      "0.2.4",
				DaemonVersion:      "0.77.0",
				PublicKeys:         env.signer.publicKeys(),
				HTTPClient:         newRoutedTLSClient(ts),
				DisableNpmFallback: true,
				DisableAutoCheck:   true,
			})
			st, err := updater.Check(context.Background(), KitCheckOptions{Channel: KitChannelNext})
			if tc.wantState == KitUpdateStateFailed {
				if err == nil {
					t.Fatalf("expected Check error for %s, got status %+v", tc.name, st)
				}
			} else if err != nil {
				t.Fatalf("Check(%s): %v", tc.name, err)
			}
			if st.State != tc.wantState {
				t.Fatalf("state = %q, want %q (status=%+v)", st.State, tc.wantState, st)
			}
			if tc.wantVersion != "" && st.AvailableVersion != tc.wantVersion {
				t.Fatalf("AvailableVersion = %q, want %q", st.AvailableVersion, tc.wantVersion)
			}
			if got := rootHits.Load(); got != tc.wantRootHits {
				t.Fatalf("rootFeedHits = %d, want %d", got, tc.wantRootHits)
			}
		})
	}
	_ = target
}

func TestKitUpdaterV4RolloutZeroKillSwitchDoesNotFallbackToRoot(t *testing.T) {
	rt := buildRunnableV2RuntimeArchive(t, "3.12.16-r20260325.1a2b3c4d", fakeKitPythonConfig{})
	kitV4Stable := buildRunnableV2ThinKitArchive(t, "0.2.1", strings.Repeat("5", 40), rt, fakeKitPythonConfig{})
	kitRootStable := buildRunnableKitArchive(t, "0.2.1", strings.Repeat("6", 40), fakeKitPythonConfig{})
	kitV4Next := buildRunnableV2ThinKitArchive(t, "0.2.0rc1", strings.Repeat("7", 40), rt, fakeKitPythonConfig{})
	kitRootNext := buildRunnableKitArchive(t, "0.1.0.dev120", strings.Repeat("8", 40), fakeKitPythonConfig{})

	cases := []struct {
		name           string
		bundledVersion string
		channel        string
		v4Kit          builtTestV2Kit
		rootKit        builtTestKitArchive
	}{
		{
			name:           "stable_v4_rollout_zero_blocks_root_and_npm_fallback",
			bundledVersion: "0.2.0",
			channel:        KitChannelStable,
			v4Kit:          kitV4Stable,
			rootKit:        kitRootStable,
		},
		{
			name:           "next_v4_rollout_zero_blocks_root_v3_fallback",
			bundledVersion: "0.1.0.dev114",
			channel:        KitChannelNext,
			v4Kit:          kitV4Next,
			rootKit:        kitRootNext,
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			env := setupKitUpdaterTestEnv(t, tc.bundledVersion)
			v4Raw, v4Sig := signV2KitManifestForArchive(t, env.signer, tc.channel, 210, tc.v4Kit, func(doc map[string]any) {
				doc["rollout"].(map[string]any)["percent"] = 0
			})
			rootRaw, rootSig := signKitManifestForArchive(t, env.signer, tc.channel, 200, tc.rootKit, nil, nil)

			var v4Hits atomic.Int32
			var rootHits atomic.Int32
			var npmHits atomic.Int32
			ts := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				switch r.URL.Path {
				case "/cli/localmodels/channels/v4/" + tc.channel + "/manifest.json":
					v4Hits.Add(1)
					_, _ = w.Write(v4Raw)
				case "/cli/localmodels/channels/v4/" + tc.channel + "/manifest.json.sig":
					_, _ = w.Write([]byte(v4Sig))
				case "/cli/localmodels/channels/" + tc.channel + "/manifest.json":
					rootHits.Add(1)
					_, _ = w.Write(rootRaw)
				case "/cli/localmodels/channels/" + tc.channel + "/manifest.json.sig":
					_, _ = w.Write([]byte(rootSig))
				default:
					if strings.Contains(r.Host, "npmjs.org") || strings.Contains(r.Host, "npmmirror.com") {
						npmHits.Add(1)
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
				ComputerID:         "comp-v4-killswitch",
				LingerVersion:      "0.2.5",
				DaemonVersion:      "0.79.0",
				PublicKeys:         env.signer.publicKeys(),
				HTTPClient:         newRoutedTLSClient(ts),
				DisableNpmFallback: false,
				DisableAutoCheck:   true,
			})
			defer updater.Close()

			st, err := updater.Check(context.Background(), KitCheckOptions{Channel: tc.channel})
			if err != nil {
				t.Fatalf("Check(%s): %v", tc.name, err)
			}
			if st.State != KitUpdateStateUpToDate || st.AvailableVersion != "" {
				t.Fatalf("kill-switched v4 track must settle up_to_date without candidate, got %+v", st)
			}
			if v4Hits.Load() != 1 || rootHits.Load() != 0 || npmHits.Load() != 0 {
				t.Fatalf("feed hits = (v4=%d, root=%d, npm=%d), want (1, 0, 0)", v4Hits.Load(), rootHits.Load(), npmHits.Load())
			}
		})
	}
}

func TestKitUpdaterV4RejectedVersionDoesNotBypassViaRoot(t *testing.T) {
	rt := buildRunnableV2RuntimeArchive(t, "3.12.16-r20260325.1a2b3c4d", fakeKitPythonConfig{})
	kitV4 := buildRunnableV2ThinKitArchive(t, "0.2.1", strings.Repeat("5", 40), rt, fakeKitPythonConfig{})
	kitRoot := buildRunnableKitArchive(t, "0.2.1", strings.Repeat("6", 40), fakeKitPythonConfig{})

	env := setupKitUpdaterTestEnv(t, "0.2.0")
	if err := RecordRejectedKit(env.toolsRoot, RejectedKitEntry{
		Version:    kitV4.version,
		SHA256:     kitV4.sha256,
		Reason:     "live_verify_failed",
		RejectedAt: time.Now().UTC().Format(time.RFC3339),
	}); err != nil {
		t.Fatalf("RecordRejectedKit: %v", err)
	}

	v4Raw, v4Sig := signV2KitManifestForArchive(t, env.signer, KitChannelStable, 210, kitV4, nil)
	rootRaw, rootSig := signKitManifestForArchive(t, env.signer, KitChannelStable, 200, kitRoot, nil, nil)

	var v4Hits atomic.Int32
	var rootHits atomic.Int32
	var npmHits atomic.Int32
	ts := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/cli/localmodels/channels/v4/stable/manifest.json":
			v4Hits.Add(1)
			_, _ = w.Write(v4Raw)
		case "/cli/localmodels/channels/v4/stable/manifest.json.sig":
			_, _ = w.Write([]byte(v4Sig))
		case "/cli/localmodels/channels/stable/manifest.json":
			rootHits.Add(1)
			_, _ = w.Write(rootRaw)
		case "/cli/localmodels/channels/stable/manifest.json.sig":
			_, _ = w.Write([]byte(rootSig))
		default:
			if strings.Contains(r.Host, "npmjs.org") || strings.Contains(r.Host, "npmmirror.com") {
				npmHits.Add(1)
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
		ComputerID:         "comp-v4-rejected",
		LingerVersion:      "0.2.5",
		DaemonVersion:      "0.79.0",
		PublicKeys:         env.signer.publicKeys(),
		HTTPClient:         newRoutedTLSClient(ts),
		DisableNpmFallback: false,
		DisableAutoCheck:   true,
	})
	defer updater.Close()

	// Normal Check must honor rejected.json and NOT bypass via root track or npm.
	st, err := updater.Check(context.Background(), KitCheckOptions{Channel: KitChannelStable})
	if err != nil {
		t.Fatalf("Check(normal): %v", err)
	}
	if st.State != KitUpdateStateUpToDate || st.AvailableVersion != "" {
		t.Fatalf("rejected v4 version must stay up_to_date without root bypass, got %+v", st)
	}
	if v4Hits.Load() != 1 || rootHits.Load() != 0 || npmHits.Load() != 0 {
		t.Fatalf("normal check hits = (v4=%d, root=%d, npm=%d), want (1, 0, 0)", v4Hits.Load(), rootHits.Load(), npmHits.Load())
	}

	// Explicit ForceRetry surfaces the rejected v4 candidate directly, still with zero root hits.
	st, err = updater.Check(context.Background(), KitCheckOptions{Channel: KitChannelStable, ForceRetry: true})
	if err != nil {
		t.Fatalf("Check(ForceRetry): %v", err)
	}
	if st.State != KitUpdateStateAvailable || st.AvailableVersion != "0.2.1" {
		t.Fatalf("ForceRetry should surface v4 candidate, got %+v", st)
	}
	if rootHits.Load() != 0 || npmHits.Load() != 0 {
		t.Fatalf("ForceRetry should not fall back to root/npm: root=%d npm=%d", rootHits.Load(), npmHits.Load())
	}
}

func TestKitManifestV1ForbidsPythonRuntimeAndRejectsSchemaMismatch(t *testing.T) {
	signer := newTestKitSigner(t, "test-v1-v2-key", 0x31)
	target := CurrentKitTarget()
	rt := buildRunnableV2RuntimeArchive(t, "3.12.16-r20260325.1a2b3c4d", fakeKitPythonConfig{})
	kitV2 := buildRunnableV2ThinKitArchive(t, "0.2.0rc1", strings.Repeat("7", 40), rt, fakeKitPythonConfig{})

	raw, sig := signV2KitManifestForArchive(t, signer, KitChannelNext, 200, kitV2, func(doc map[string]any) {
		doc["compatibility"].(map[string]any)["archiveLayout"] = SupportedKitArchiveLayout
	})
	_, err := VerifyKitManifestV2(raw, sig, VerifyKitManifestOptions{
		PublicKeys: signer.publicKeys(),
		Target:     target,
	})
	if err == nil {
		t.Fatal("expected VerifyKitManifestV2 to reject pythonRuntime under archiveLayout npm-package-v1")
	}

	// Verify schemaVersion: 1 tool.json is rejected when expected manifest specifies PythonRuntime (v2).
	toolsRoot := t.TempDir()
	kitV1 := buildRunnableKitArchive(t, "0.1.0.dev114", strings.Repeat("8", 40), fakeKitPythonConfig{})
	v1Archive := filepath.Join(t.TempDir(), "v1.tgz")
	if err := os.WriteFile(v1Archive, kitV1.archiveBytes, 0o600); err != nil {
		t.Fatal(err)
	}
	v1Spec := KitManifestTarget{
		URL:            "https://releases.heylinger.com/cli/localmodels/0.1.0.dev114/" + target + ".tgz",
		SHA256:         kitV1.sha256,
		Bytes:          kitV1.bytes,
		SourceCommit:   kitV1.commit,
		ManifestSHA256: kitV1.manifestSHA256,
	}
	unpackedV1, err := unpackAndVerifyKitArchive(context.Background(), v1Archive, toolsRoot, target, v1Spec, "")
	if err != nil {
		t.Fatalf("unpack v1 baseline: %v", err)
	}
	mismatchedV2Expected := v1Spec
	mismatchedV2Expected.PythonRuntime = &KitManifestPythonRuntime{
		Package:        rt.pkg,
		Version:        rt.version,
		URL:            "https://releases.heylinger.com/cli/localmodels/python/" + rt.version + "/" + target + ".tgz",
		SHA256:         rt.sha256,
		Bytes:          rt.bytes,
		ManifestSHA256: rt.manifestSHA256,
		Python:         rt.pythonRel,
	}
	if _, err := verifyKitDirectoryAssets(context.Background(), unpackedV1.KitDir, target, mismatchedV2Expected, nil); err == nil {
		t.Fatal("expected verifyKitDirectoryAssets to reject schemaVersion 1 tool.json when expected manifest specifies PythonRuntime")
	}
	if _, _, _, err := verifyKitDirectory(toolsRoot, unpackedV1.KitDir, target, &mismatchedV2Expected); err == nil {
		t.Fatal("expected verifyKitDirectory to reject schemaVersion 1 tool.json when expected manifest specifies PythonRuntime")
	}

	// Canceled context must abort verifyExistingKitDir / verifyExistingRuntimeDir promptly.
	canceledCtx, cancel := context.WithCancel(context.Background())
	cancel()
	if _, err := verifyExistingKitDir(canceledCtx, toolsRoot, target, v1Spec); !errors.Is(err, context.Canceled) {
		t.Fatalf("verifyExistingKitDir(canceled) err = %v, want context.Canceled", err)
	}
	if _, err := verifyExistingRuntimeDir(canceledCtx, toolsRoot, target, *mismatchedV2Expected.PythonRuntime); !errors.Is(err, context.Canceled) {
		t.Fatalf("verifyExistingRuntimeDir(canceled) err = %v, want context.Canceled", err)
	}
}

func TestKitUpdaterApplyReusesDirectFeedCandidateAndRefreshesVoicePublishers(t *testing.T) {
	env := setupKitUpdaterTestEnv(t, "0.1.0.dev114")
	target := CurrentKitTarget()
	rt := buildRunnableV2RuntimeArchive(t, "3.12.16-r20260325.1a2b3c4d", fakeKitPythonConfig{})
	v2Kit := buildRunnableV2ThinKitArchive(t, "0.2.0rc1", strings.Repeat("5", 40), rt, fakeKitPythonConfig{})
	manifestRaw, sig := signV2KitManifestForArchive(t, env.signer, KitChannelNext, 200, v2Kit, nil)

	var directHits atomic.Int32
	ts := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/cli/localmodels/0.2.0rc1/manifest.json":
			directHits.Add(1)
			_, _ = w.Write(manifestRaw)
		case "/cli/localmodels/0.2.0rc1/manifest.json.sig":
			_, _ = w.Write([]byte(sig))
		case "/cli/localmodels/python/" + rt.version + "/" + target + ".tgz":
			_, _ = w.Write(rt.archiveBytes)
		case "/cli/localmodels/0.2.0rc1/" + target + ".tgz":
			_, _ = w.Write(v2Kit.archiveBytes)
		default:
			http.NotFound(w, r)
		}
	}))
	defer ts.Close()

	speechPublished := make(chan wire.LocalSpeechSnapshot, 4)
	ttsPublished := make(chan wire.LocalTtsSnapshot, 4)
	speech := NewSpeech(SpeechOptions{
		ToolHandle: env.handle,
		Publish: func(snap wire.LocalSpeechSnapshot) {
			select {
			case speechPublished <- snap:
			default:
			}
		},
	})
	defer speech.Close()
	tts := NewTts(TtsOptions{
		ToolHandle: env.handle,
		Publish: func(snap wire.LocalTtsSnapshot) {
			select {
			case ttsPublished <- snap:
			default:
			}
		},
	})
	defer tts.Close()

	updater := NewKitUpdater(KitUpdaterOptions{
		ToolHandle:         env.handle,
		BundledTool:        env.bundled,
		ToolsRoot:          env.toolsRoot,
		StateDirectory:     env.stateDir,
		BaseDirectory:      env.baseDir,
		Speech:             speech,
		Tts:                tts,
		ComputerID:         "comp-direct-reuse",
		LingerVersion:      "0.2.3",
		DaemonVersion:      "0.77.0",
		PublicKeys:         env.signer.publicKeys(),
		HTTPClient:         newRoutedTLSClient(ts),
		DisableNpmFallback: true,
		DisableAutoCheck:   true,
	})
	defer updater.Close()

	st, err := updater.Check(context.Background(), KitCheckOptions{
		FeedURL: "https://releases.heylinger.com/cli/localmodels/0.2.0rc1/manifest.json",
	})
	if err != nil || st.State != KitUpdateStateAvailable {
		t.Fatalf("direct Check failed: st=%+v err=%v", st, err)
	}
	// UI-style Apply omits FeedURL and must reuse the fresh direct-feed candidate.
	st, err = updater.Apply(context.Background(), KitApplyOptions{})
	if err != nil || st.State != KitUpdateStateUpToDate || st.CurrentVersion != "0.2.0rc1" {
		t.Fatalf("Apply without FeedURL failed: st=%+v err=%v", st, err)
	}
	if directHits.Load() != 1 {
		t.Fatalf("expected direct manifest to be fetched once (reused by Apply), got %d", directHits.Load())
	}
	select {
	case <-speechPublished:
	case <-time.After(5 * time.Second):
		t.Fatal("expected SpeechLibrary with Publish callback to refresh asynchronously after hot-swap")
	}
	select {
	case <-ttsPublished:
	case <-time.After(5 * time.Second):
		t.Fatal("expected TtsLibrary with Publish callback to refresh asynchronously after hot-swap")
	}
}

func TestKitUpdaterV4InvalidSignatureFailsClosedWithoutRootOrNpmFallback(t *testing.T) {
	rt := buildRunnableV2RuntimeArchive(t, "3.12.16-r20260325.1a2b3c4d", fakeKitPythonConfig{})
	kitV4 := buildRunnableV2ThinKitArchive(t, "0.2.1", strings.Repeat("5", 40), rt, fakeKitPythonConfig{})
	kitRoot := buildRunnableKitArchive(t, "0.2.1", strings.Repeat("6", 40), fakeKitPythonConfig{})

	env := setupKitUpdaterTestEnv(t, "0.2.0")
	v4Raw, _ := signV2KitManifestForArchive(t, env.signer, KitChannelStable, 210, kitV4, nil)
	badSigner := newTestKitSigner(t, env.signer.keyID, 0x99)
	badV4Sig := badSigner.sign(v4Raw)
	rootRaw, rootSig := signKitManifestForArchive(t, env.signer, KitChannelStable, 200, kitRoot, nil, nil)

	var v4Hits atomic.Int32
	var rootHits atomic.Int32
	var npmHits atomic.Int32
	ts := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/cli/localmodels/channels/v4/stable/manifest.json":
			v4Hits.Add(1)
			_, _ = w.Write(v4Raw)
		case "/cli/localmodels/channels/v4/stable/manifest.json.sig":
			_, _ = w.Write([]byte(badV4Sig))
		case "/cli/localmodels/channels/stable/manifest.json":
			rootHits.Add(1)
			_, _ = w.Write(rootRaw)
		case "/cli/localmodels/channels/stable/manifest.json.sig":
			_, _ = w.Write([]byte(rootSig))
		default:
			if strings.Contains(r.Host, "npmjs.org") || strings.Contains(r.Host, "npmmirror.com") {
				npmHits.Add(1)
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
		ComputerID:         "comp-v4-bad-sig",
		LingerVersion:      "0.2.5",
		DaemonVersion:      "0.79.0",
		PublicKeys:         env.signer.publicKeys(),
		HTTPClient:         newRoutedTLSClient(ts),
		DisableNpmFallback: false,
		DisableAutoCheck:   true,
	})
	defer updater.Close()

	st, err := updater.Check(context.Background(), KitCheckOptions{})
	if err == nil || st.State != KitUpdateStateFailed || st.ErrorCode != string(ErrCodeInvalidSignature) {
		t.Fatalf("expected fail-closed invalid_signature on bad v4 signature, got st=%+v err=%v", st, err)
	}
	if v4Hits.Load() != 1 || rootHits.Load() != 0 || npmHits.Load() != 0 {
		t.Fatalf("feed hits = (v4=%d, root=%d, npm=%d), want (1, 0, 0)", v4Hits.Load(), rootHits.Load(), npmHits.Load())
	}
}
