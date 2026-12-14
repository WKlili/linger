package main

import (
	"bytes"
	"crypto/ed25519"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"log/slog"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/localmodels"
)

func createStartupKitFixture(t *testing.T, toolsRoot, shaHex, version, commit string) (kitDir, pyPath, modDir, manifestSha string) {
	t.Helper()
	kitDir = filepath.Join(toolsRoot, shaHex)
	pythonRel := "python/bin/python3"
	if runtime.GOOS == "windows" {
		pythonRel = "python/python.exe"
	}
	moduleRel := "modules"
	pyPath = filepath.Join(kitDir, filepath.FromSlash(pythonRel))
	modDir = filepath.Join(kitDir, filepath.FromSlash(moduleRel))
	if err := os.MkdirAll(filepath.Dir(pyPath), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(modDir, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(pyPath, []byte("#!/bin/sh\n"), 0o700); err != nil {
		t.Fatal(err)
	}
	pkgBytes, err := json.Marshal(map[string]string{"name": "@simplex/localmodels", "version": version})
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(kitDir, "package.json"), pkgBytes, 0o600); err != nil {
		t.Fatal(err)
	}
	target := localmodels.CurrentKitTarget()
	parts := strings.SplitN(target, "-", 2)
	toolJSON, err := json.Marshal(map[string]any{
		"schemaVersion": 1,
		"platform":      parts[0],
		"arch":          parts[1],
		"sourceCommit":  commit,
		"python":        pythonRel,
		"moduleDir":     moduleRel,
		"assets":        map[string]string{pythonRel: strings.Repeat("a", 64)},
	})
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(kitDir, "tool.json"), toolJSON, 0o600); err != nil {
		t.Fatal(err)
	}
	sum := sha256.Sum256(toolJSON)
	return kitDir, pyPath, modDir, hex.EncodeToString(sum[:])
}

func TestResolveStartupLocalModelsToolUsesVerifiedActiveKit(t *testing.T) {
	seed := make([]byte, ed25519.SeedSize)
	for i := range seed {
		seed[i] = 0x77
	}
	priv := ed25519.NewKeyFromSeed(seed)
	pub := priv.Public().(ed25519.PublicKey)
	keyID := "startup-test-key"
	keys := map[string]ed25519.PublicKey{keyID: pub}

	base := t.TempDir()
	toolsRoot := filepath.Join(base, "tools", "localmodels")
	if err := os.MkdirAll(toolsRoot, 0o700); err != nil {
		t.Fatal(err)
	}
	commitOld := strings.Repeat("1", 40)
	commitNew := strings.Repeat("2", 40)
	bundledSha := strings.Repeat("a", 64)
	activeSha := strings.Repeat("b", 64)

	_, bundledPy, bundledMod, _ := createStartupKitFixture(t, toolsRoot, bundledSha, "0.1.0-dev.112", commitOld)
	activeDir, activePy, activeMod, manifestSha := createStartupKitFixture(t, toolsRoot, activeSha, "0.1.0-dev.115", commitNew)

	target := localmodels.CurrentKitTarget()
	manifestObj := map[string]any{
		"schema":       2,
		"keyId":        keyID,
		"channel":      localmodels.KitChannelNext,
		"sequence":     115,
		"publishedAt":  "2026-12-06T00:00:00Z",
		"version":      "0.1.0.dev115",
		"npmVersion":   "0.1.0-dev.115",
		"sourceCommit": commitNew,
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
		"rollout": map[string]any{"percent": 100, "salt": "0.1.0.dev115"},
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
				"url":            "https://downloads.example.com/kits/0.1.0.dev115/" + target + ".tgz",
				"sha256":         activeSha,
				"bytes":          102400,
				"sourceCommit":   commitNew,
				"manifestSha256": manifestSha,
			},
		},
	}
	raw, err := json.Marshal(manifestObj)
	if err != nil {
		t.Fatal(err)
	}
	sig := base64.StdEncoding.EncodeToString(ed25519.Sign(priv, raw))
	if err := localmodels.WriteActiveKitRecord(toolsRoot, localmodels.ActiveKitRecord{
		Schema:      localmodels.ActiveKitRecordSchema,
		ManifestRaw: string(raw),
		Signature:   sig,
		Target:      target,
		KitDir:      activeDir,
		UpdatedAt:   "2026-12-06T01:02:03Z",
	}); err != nil {
		t.Fatal(err)
	}

	bundledTool := &localmodels.Tool{
		Python:          bundledPy,
		ModuleDirectory: bundledMod,
		StateDirectory:  filepath.Join(base, "state"),
		BaseDirectory:   filepath.Join(base, "models"),
	}

	// 0. Unsolicited next active.json is rejected & retired under default stable policy.
	defaultHandle, defaultRes := resolveStartupLocalModelsToolWithKeys(bundledTool, map[string]string{
		"LINGER_APP_VERSION": "0.2.5",
	}, true, keys)
	if defaultRes.Origin != localmodels.KitOriginBundled || !defaultRes.RetiredStale || defaultRes.Reason != "active_channel_disallowed" || defaultHandle.Current().Python != bundledPy {
		t.Fatalf("expected unsolicited next active kit to retire under default stable policy, got res=%+v tool=%+v", defaultRes, defaultHandle.Current())
	}
	if _, err := os.Stat(localmodels.ActiveKitFilePath(toolsRoot)); !os.IsNotExist(err) {
		t.Fatalf("expected unsolicited next active.json to be retired")
	}

	// Re-write active.json and opt into next channel via LINGER_LOCALMODELS_UPDATE_CHANNEL.
	if err := localmodels.WriteActiveKitRecord(toolsRoot, localmodels.ActiveKitRecord{
		Schema:      localmodels.ActiveKitRecordSchema,
		ManifestRaw: string(raw),
		Signature:   sig,
		Target:      target,
		KitDir:      activeDir,
		UpdatedAt:   "2026-12-06T01:02:03Z",
	}); err != nil {
		t.Fatal(err)
	}

	// 1. Compatible Linger app version with opted-in next channel boots on verified active.json kit.
	handle, res := resolveStartupLocalModelsToolWithKeys(bundledTool, map[string]string{
		"LINGER_APP_VERSION":                "0.2.5",
		"LINGER_LOCALMODELS_UPDATE_CHANNEL": localmodels.KitChannelNext,
	}, true, keys)
	if res.Origin != localmodels.KitOriginActive || handle.ActiveOrigin() != localmodels.KitOriginActive {
		t.Fatalf("expected active origin, got res=%+v origin=%q", res, handle.ActiveOrigin())
	}
	if cur := handle.Current(); cur == nil || cur.Python != activePy || cur.ModuleDirectory != activeMod {
		t.Fatalf("expected active python/moduleDir, got %+v", cur)
	}

	// Desktop beta channel env also enables next active.json.
	betaHandle, betaRes := resolveStartupLocalModelsToolWithKeys(bundledTool, map[string]string{
		"LINGER_APP_VERSION":    "0.2.5",
		"LINGER_UPDATE_CHANNEL": "beta",
	}, true, keys)
	if betaRes.Origin != localmodels.KitOriginActive || betaHandle.Current().Python != activePy {
		t.Fatalf("expected LINGER_UPDATE_CHANNEL=beta to allow next active kit, got res=%+v", betaRes)
	}

	// 2. Dev override bypasses active.json without retiring it.
	devHandle, devRes := resolveStartupLocalModelsToolWithKeys(bundledTool, map[string]string{
		"LINGER_LOCALMODELS_DEV_PYTHON":     bundledPy,
		"LINGER_LOCALMODELS_DEV_MODULE_DIR": bundledMod,
	}, true, keys)
	if devRes.Origin != localmodels.KitOriginDev || devHandle.Current().Python != bundledPy {
		t.Fatalf("expected dev override, got res=%+v tool=%+v", devRes, devHandle.Current())
	}
	if _, err := os.Stat(localmodels.ActiveKitFilePath(toolsRoot)); err != nil {
		t.Fatalf("dev override deleted active.json: %v", err)
	}

	// 3. Untrusted production verification fails closed to bundledTool.
	prodHandle, prodRes := resolveStartupLocalModelsTool(bundledTool, map[string]string{
		"LINGER_APP_VERSION":                "0.2.5",
		"LINGER_LOCALMODELS_UPDATE_CHANNEL": localmodels.KitChannelNext,
	}, true)
	if prodRes.Origin != localmodels.KitOriginBundled || prodHandle.Current().Python != bundledPy {
		t.Fatalf("expected untrusted active.json to fail closed to bundled, got %+v", prodRes)
	}

	// 4. Incompatible LINGER_APP_VERSION retires active.json cleanly on startup.
	incompatHandle, incompatRes := resolveStartupLocalModelsToolWithKeys(bundledTool, map[string]string{
		"LINGER_APP_VERSION":                "0.2.0",
		"LINGER_LOCALMODELS_UPDATE_CHANNEL": localmodels.KitChannelNext,
	}, true, keys)
	if incompatRes.Origin != localmodels.KitOriginBundled || !incompatRes.RetiredStale || incompatRes.Reason != "active_incompatible" || incompatHandle.Current().Python != bundledPy {
		t.Fatalf("expected incompatible LINGER_APP_VERSION retirement, got %+v", incompatRes)
	}
	if _, err := os.Stat(localmodels.ActiveKitFilePath(toolsRoot)); !os.IsNotExist(err) {
		t.Fatalf("expected active.json to be retired on incompatible LINGER_APP_VERSION")
	}

	// 5. Explicit CLI opt-in (RequestedChannel: "next") persists on startup even under default stable policy.
	if err := localmodels.WriteActiveKitRecord(toolsRoot, localmodels.ActiveKitRecord{
		Schema:           localmodels.ActiveKitRecordSchema,
		ManifestRaw:      string(raw),
		Signature:        sig,
		Target:           target,
		KitDir:           activeDir,
		UpdatedAt:        "2026-12-06T01:02:03Z",
		RequestedChannel: localmodels.KitChannelNext,
	}); err != nil {
		t.Fatal(err)
	}
	explicitHandle, explicitRes := resolveStartupLocalModelsToolWithKeys(bundledTool, map[string]string{
		"LINGER_APP_VERSION": "0.2.5",
	}, true, keys)
	if explicitRes.Origin != localmodels.KitOriginActive || explicitRes.RetiredStale || explicitHandle.Current().Python != activePy {
		t.Fatalf("expected explicit requestedChannel=next to persist under default stable policy, got res=%+v", explicitRes)
	}
}

func TestResolveStartupLocalModelsToolLogsKitSelectedOnBundledStartup(t *testing.T) {
	var buf bytes.Buffer
	prev := slog.Default()
	slog.SetDefault(slog.New(slog.NewJSONHandler(&buf, nil)))
	defer slog.SetDefault(prev)

	base := t.TempDir()
	toolsRoot := filepath.Join(base, "tools", "localmodels")
	bundledSHA := strings.Repeat("c", 64)
	bundledDir, bundledPy, bundledMod, _ := createStartupKitFixture(t, toolsRoot, bundledSHA, "0.2.0", strings.Repeat("d", 40))

	bundledTool := &localmodels.Tool{
		Python:          bundledPy,
		ModuleDirectory: bundledMod,
		StateDirectory:  filepath.Join(base, "state"),
		BaseDirectory:   filepath.Join(base, "models"),
	}

	_, res := resolveStartupLocalModelsTool(bundledTool, map[string]string{
		"LINGER_APP_VERSION": "0.2.5",
	}, true)
	if res.Origin != localmodels.KitOriginBundled || res.Reason != "no_active_record" {
		t.Fatalf("unexpected bundled resolution: %+v", res)
	}
	logged := buf.String()
	for _, want := range []string{`"msg":"localmodels.kit_selected"`, `"origin":"bundled"`, `"version":"0.2.0"`, `"reason":"no_active_record"`, filepath.Base(bundledDir)} {
		if !strings.Contains(logged, want) {
			t.Fatalf("expected startup log to contain %s, got: %s", want, logged)
		}
	}
}
