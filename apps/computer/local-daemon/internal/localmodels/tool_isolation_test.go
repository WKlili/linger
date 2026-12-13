package localmodels

import (
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"testing"
	"time"
)

func envEntries(env []string) map[string][]string {
	entries := make(map[string][]string, len(env))
	for _, item := range env {
		key, value, ok := strings.Cut(item, "=")
		if !ok {
			continue
		}
		entries[key] = append(entries[key], value)
	}
	return entries
}

func envValue(t *testing.T, env []string, key string) string {
	t.Helper()
	entries := envEntries(env)
	values := entries[key]
	if len(values) != 1 {
		t.Fatalf("%s occurrences = %v, want exactly 1", key, values)
	}
	return values[0]
}

func TestDerivedLocalmodelsSiblingPaths(t *testing.T) {
	if ToolsDirectory("") != "" || HarnessRoot("") != "" ||
		LingerHomeFromStateDir("") != "" ||
		InstallerRegionFile("") != "" ||
		LegacyRuntimeRegionFile("") != "" {
		t.Fatal("empty stateDir must return empty sibling paths")
	}
	for _, invalid := range []string{
		"relative/runtime/localmodels/state",
		"state",
		filepath.Join(t.TempDir(), "state"),
		filepath.Join(t.TempDir(), "model-source"),
	} {
		if got := InstallerRegionFile(invalid); got != "" {
			t.Fatalf("InstallerRegionFile(%q) = %q, want empty", invalid, got)
		}
		if got := LegacyRuntimeRegionFile(invalid); got != "" {
			t.Fatalf("LegacyRuntimeRegionFile(%q) = %q, want empty", invalid, got)
		}
	}
	home := t.TempDir()
	stateDir := filepath.Join(home, "runtime", "localmodels", "state")
	parent := filepath.Dir(stateDir)
	if got := ToolsDirectory(stateDir); got != filepath.Join(parent, "tools") {
		t.Fatalf("ToolsDirectory = %q, want %q", got, filepath.Join(parent, "tools"))
	}
	if got := HarnessRoot(stateDir); got != filepath.Join(filepath.Dir(parent), "harness") {
		t.Fatalf("HarnessRoot = %q, want %q", got, filepath.Join(filepath.Dir(parent), "harness"))
	}
	if got := LingerHomeFromStateDir(stateDir); got != home {
		t.Fatalf("LingerHomeFromStateDir = %q, want %q", got, home)
	}
	if got := InstallerRegionFile(stateDir); got != filepath.Join(home, "installer", "region.json") {
		t.Fatalf("InstallerRegionFile = %q, want %q", got, filepath.Join(home, "installer", "region.json"))
	}
	if got := LegacyRuntimeRegionFile(stateDir); got != filepath.Join(home, "runtime", "region.json") {
		t.Fatalf("LegacyRuntimeRegionFile = %q, want %q", got, filepath.Join(home, "runtime", "region.json"))
	}
}

func TestCommandArgsIsolatesStateAndStripsAmbientEnvCaseInsensitively(t *testing.T) {
	root := t.TempDir()
	stateDir := filepath.Join(root, "runtime", "localmodels", "state")
	if err := os.MkdirAll(stateDir, 0o700); err != nil {
		t.Fatal(err)
	}
	tool := Tool{
		Python:          filepath.Join(root, "python"),
		ModuleDirectory: filepath.Join(root, "modules"),
		StateDirectory:  stateDir,
		BaseDirectory:   filepath.Join(root, "runtime", "localmodels", "models"),
	}
	ambient := map[string]string{
		"PATH":                  "/usr/bin",
		"localmodels_state":     "/foreign/state",
		"LOCALMODELS_TOOLS_DIR": "/foreign/tools",
		"localmodels_tools_dir": "/foreign/tools-lower",
		"pythonhome":            "/foreign/python",
	}

	cmd := tool.commandArgs(ambient, tool.arguments(Action{Name: ActionRefresh}))
	entries := envEntries(cmd.Env)

	for _, stripped := range []string{
		"localmodels_state",
		"localmodels_tools_dir",
		"LOCALMODELS_DIRECT",
		"pythonhome",
		"PYTHONHOME",
	} {
		if _, found := entries[stripped]; found {
			t.Fatalf("unexpected key %q in cmd.Env: %v", stripped, entries[stripped])
		}
	}
	if got := envValue(t, cmd.Env, "LOCALMODELS_STATE"); got != stateDir {
		t.Fatalf("LOCALMODELS_STATE = %q, want %q", got, stateDir)
	}
	if got := envValue(t, cmd.Env, "LOCALMODELS_TOOLS_DIR"); got != ToolsDirectory(stateDir) {
		t.Fatalf("LOCALMODELS_TOOLS_DIR = %q, want %q", got, ToolsDirectory(stateDir))
	}
	if runtime.GOOS != "windows" {
		info, err := os.Stat(ToolsDirectory(stateDir))
		if err != nil {
			t.Fatalf("expected private tools dir: %v", err)
		}
		if perm := info.Mode().Perm(); perm != 0o700 {
			t.Fatalf("tools dir perm = %o, want 700", perm)
		}
	}

	// Empty StateDirectory strips inherited LOCALMODELS_* and SIMPLEX_REGION_FILE
	// without setting relative paths.
	emptyTool := Tool{Python: tool.Python, ModuleDirectory: tool.ModuleDirectory}
	emptyCmd := emptyTool.commandArgs(ambient, []string{"-P", "-s", "-m", "localmodels", "library", "status"})
	emptyEntries := envEntries(emptyCmd.Env)
	if _, found := emptyEntries["LOCALMODELS_TOOLS_DIR"]; found {
		t.Fatalf("empty StateDirectory set LOCALMODELS_TOOLS_DIR = %v", emptyEntries["LOCALMODELS_TOOLS_DIR"])
	}
	if _, found := emptyEntries["SIMPLEX_REGION_FILE"]; found {
		t.Fatalf("empty StateDirectory set SIMPLEX_REGION_FILE = %v", emptyEntries["SIMPLEX_REGION_FILE"])
	}
	if got := envValue(t, emptyCmd.Env, "SIMPLEX_REGION"); got != "auto" {
		t.Fatalf("empty StateDirectory SIMPLEX_REGION = %q, want auto", got)
	}
}

func TestCommandArgsResolvesRegionFromEnvAndRegionFile(t *testing.T) {
	writeRegion := func(t *testing.T, path string, payload any) {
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

	assertNoRegionFileEnv := func(t *testing.T, env []string) {
		t.Helper()
		for _, item := range env {
			key, _, ok := strings.Cut(item, "=")
			if ok && strings.EqualFold(key, "SIMPLEX_REGION_FILE") {
				t.Fatalf("unexpected SIMPLEX_REGION_FILE in child env: %q", item)
			}
		}
	}

	newHomeTool := func(t *testing.T) (Tool, string, string) {
		t.Helper()
		root := t.TempDir()
		stateDir := filepath.Join(root, "runtime", "localmodels", "state")
		if err := os.MkdirAll(stateDir, 0o700); err != nil {
			t.Fatal(err)
		}
		tool := Tool{
			Python:          filepath.Join(root, "python"),
			ModuleDirectory: filepath.Join(root, "modules"),
			StateDirectory:  stateDir,
			BaseDirectory:   filepath.Join(root, "runtime", "localmodels", "models"),
		}
		return tool, InstallerRegionFile(stateDir), LegacyRuntimeRegionFile(stateDir)
	}

	t.Run("explicit SIMPLEX_REGION overrides region files and strips SIMPLEX_REGION_FILE", func(t *testing.T) {
		tool, installerPath, _ := newHomeTool(t)
		writeRegion(t, installerPath, map[string]any{
			"schema":      installerRegionSchema,
			"region":      "global",
			"resolved_at": time.Now().UTC().Format(time.RFC3339Nano),
			"method":      "probe",
		})
		cmd := tool.commandArgs(map[string]string{
			"simplex_region":      "cn",
			"simplex_region_file": "/foreign/region.json",
			"SIMPLEX_REGION_FILE": "/foreign/upper-region.json",
		}, tool.arguments(Action{Name: ActionRefresh}))
		if got := envValue(t, cmd.Env, "SIMPLEX_REGION"); got != "cn" {
			t.Fatalf("SIMPLEX_REGION = %q, want cn", got)
		}
		assertNoRegionFileEnv(t, cmd.Env)
		entries := envEntries(cmd.Env)
		if _, found := entries["simplex_region"]; found {
			t.Fatalf("expected lowercase simplex_region stripped: %v", entries)
		}
	})

	t.Run("passes auto for probe/fallback in installer, legacy runtime, or localmodels state", func(t *testing.T) {
		tool, installerPath, legacyPath := newHomeTool(t)
		now := time.Now().UTC().Format(time.RFC3339Nano)
		writeRegion(t, installerPath, map[string]any{
			"schema":      installerRegionSchema,
			"region":      "cn",
			"resolved_at": now,
			"method":      "fallback",
		})
		writeRegion(t, legacyPath, map[string]any{
			"schema":      legacyRegionSchema,
			"region":      "cn",
			"resolved_at": now,
			"method":      "probe",
		})
		writeRegion(t, filepath.Join(tool.StateDirectory, "region.json"), map[string]any{
			"schema":      legacyRegionSchema,
			"region":      "cn",
			"resolved_at": now,
			"method":      "user",
		})
		for _, env := range []map[string]string{
			{},
			{"SIMPLEX_REGION": "auto"},
			{"SIMPLEX_REGION": ""},
		} {
			cmd := tool.commandArgs(env, tool.arguments(Action{Name: ActionRefresh}))
			if got := envValue(t, cmd.Env, "SIMPLEX_REGION"); got != "auto" {
				t.Fatalf("env %v -> SIMPLEX_REGION = %q, want auto", env, got)
			}
			assertNoRegionFileEnv(t, cmd.Env)
		}
	})

	t.Run("passes a user preference from installer or legacy runtime even after probe TTL", func(t *testing.T) {
		tool, installerPath, legacyPath := newHomeTool(t)
		writeRegion(t, legacyPath, map[string]any{
			"schema":      legacyRegionSchema,
			"region":      "cn",
			"resolved_at": time.Now().UTC().Add(-48 * time.Hour).Format(time.RFC3339Nano),
			"method":      "user",
		})
		// Even when installer/region.json holds a fresh probe, legacy method:user still wins.
		writeRegion(t, installerPath, map[string]any{
			"schema":      installerRegionSchema,
			"region":      "global",
			"resolved_at": time.Now().UTC().Format(time.RFC3339Nano),
			"method":      "probe",
		})
		cmd := tool.commandArgs(map[string]string{}, tool.arguments(Action{Name: ActionRefresh}))
		if got := envValue(t, cmd.Env, "SIMPLEX_REGION"); got != "cn" {
			t.Fatalf("legacy user preference SIMPLEX_REGION = %q, want cn", got)
		}
		assertNoRegionFileEnv(t, cmd.Env)
		state := ReadDownloadSourceState(map[string]string{}, installerPath, legacyPath, time.Now().UTC())
		if state.Preference != "cn" || state.Method != "user" || state.EnvForced {
			t.Fatalf("user state = %+v", state)
		}
		if _, err := SetDownloadSourcePreference(map[string]string{"SIMPLEX_REGION": "global"}, installerPath, legacyPath, "cn"); !errors.Is(err, ErrDownloadSourceEnvForced) {
			t.Fatalf("env override err = %v", err)
		}
	})

	t.Run("missing, malformed, stale, or invalid region.json falls back to auto safely", func(t *testing.T) {
		tool, installerPath, _ := newHomeTool(t)
		// Missing file.
		cmd := tool.commandArgs(map[string]string{"SIMPLEX_REGION": "invalid"}, tool.arguments(Action{Name: ActionRefresh}))
		if got := envValue(t, cmd.Env, "SIMPLEX_REGION"); got != "auto" {
			t.Fatalf("missing region.json SIMPLEX_REGION = %q, want auto", got)
		}
		assertNoRegionFileEnv(t, cmd.Env)

		// Malformed JSON.
		if err := os.MkdirAll(filepath.Dir(installerPath), 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(installerPath, []byte("{not json"), 0o600); err != nil {
			t.Fatal(err)
		}
		cmd = tool.commandArgs(map[string]string{}, tool.arguments(Action{Name: ActionRefresh}))
		if got := envValue(t, cmd.Env, "SIMPLEX_REGION"); got != "auto" {
			t.Fatalf("malformed region.json SIMPLEX_REGION = %q, want auto", got)
		}

		// Stale probe (older than 6h) is not a forced region.
		writeRegion(t, installerPath, map[string]any{
			"schema":      installerRegionSchema,
			"region":      "cn",
			"resolved_at": time.Now().UTC().Add(-7 * time.Hour).Format(time.RFC3339Nano),
			"method":      "probe",
		})
		cmd = tool.commandArgs(map[string]string{}, tool.arguments(Action{Name: ActionRefresh}))
		if got := envValue(t, cmd.Env, "SIMPLEX_REGION"); got != "auto" {
			t.Fatalf("stale region.json SIMPLEX_REGION = %q, want auto", got)
		}

		// Wrong schema or unsupported region value.
		writeRegion(t, installerPath, map[string]any{
			"schema":      "other/v1",
			"region":      "cn",
			"resolved_at": time.Now().UTC().Format(time.RFC3339Nano),
			"method":      "user",
		})
		cmd = tool.commandArgs(map[string]string{}, tool.arguments(Action{Name: ActionRefresh}))
		if got := envValue(t, cmd.Env, "SIMPLEX_REGION"); got != "auto" {
			t.Fatalf("wrong schema region.json SIMPLEX_REGION = %q, want auto", got)
		}

		writeRegion(t, installerPath, map[string]any{
			"schema":      installerRegionSchema,
			"region":      "mars",
			"resolved_at": time.Now().UTC().Format(time.RFC3339Nano),
			"method":      "user",
		})
		cmd = tool.commandArgs(map[string]string{}, tool.arguments(Action{Name: ActionRefresh}))
		if got := envValue(t, cmd.Env, "SIMPLEX_REGION"); got != "auto" {
			t.Fatalf("unknown region value SIMPLEX_REGION = %q, want auto", got)
		}

		// Symlink region.json is rejected rather than dereferenced.
		targetPath := filepath.Join(t.TempDir(), "outside-region.json")
		writeRegion(t, targetPath, map[string]any{
			"schema":      installerRegionSchema,
			"region":      "cn",
			"resolved_at": time.Now().UTC().Format(time.RFC3339Nano),
			"method":      "user",
		})
		if err := os.Remove(installerPath); err != nil {
			t.Fatal(err)
		}
		if err := os.Symlink(targetPath, installerPath); err == nil {
			cmd = tool.commandArgs(map[string]string{}, tool.arguments(Action{Name: ActionRefresh}))
			if got := envValue(t, cmd.Env, "SIMPLEX_REGION"); got != "auto" {
				t.Fatalf("symlink region.json SIMPLEX_REGION = %q, want auto", got)
			}
		}
	})
}

func TestToolArgumentsBuildStatelessLibraryCommands(t *testing.T) {
	tool := Tool{BaseDirectory: "/models"}
	for _, action := range []Action{
		{Name: ActionRefresh},
		{Name: ActionDownload, Model: "qwen3-4b:Q4_K_M"},
		{Name: ActionLoad, Model: "qwen3-4b:Q4_K_M", UnloadFirst: []string{"other:Q4"}},
		{Name: ActionUnload, Model: "qwen3-4b:Q4_K_M"},
		{Name: ActionRemove, Model: "qwen3-4b:Q4_K_M"},
		{Name: ActionCancel, Model: "qwen3-4b:Q4_K_M"},
	} {
		args := tool.arguments(action)
		if slices.Contains(args, "--direct") {
			t.Fatalf("action %q args = %v, must not pass removed --direct flag", action.Name, args)
		}
		if !slices.Contains(args, "--base-dir") {
			t.Fatalf("action %q args = %v, want --base-dir", action.Name, args)
		}
	}
}

func TestCommandArgsHonorsLegacyToolsDirMarker(t *testing.T) {
	root := t.TempDir()
	stateDir := filepath.Join(root, "runtime", "localmodels", "state")
	sharedTools := filepath.Join(root, "shared-legacy-tools")
	if err := os.MkdirAll(stateDir, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(sharedTools, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(LegacyToolsMarkerFile(stateDir), []byte(sharedTools+"\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	tool := Tool{
		Python:          filepath.Join(root, "python"),
		ModuleDirectory: filepath.Join(root, "modules"),
		StateDirectory:  stateDir,
		BaseDirectory:   filepath.Join(root, "runtime", "localmodels", "models"),
	}
	cmd := tool.commandArgs(map[string]string{"PATH": "/usr/bin"}, tool.arguments(Action{Name: ActionRefresh}))
	if got := envValue(t, cmd.Env, "LOCALMODELS_TOOLS_DIR"); got != sharedTools {
		t.Fatalf("LOCALMODELS_TOOLS_DIR = %q, want legacy shared tools dir %q", got, sharedTools)
	}
}

func TestCommandArgsPreservesLocalmodelsAPIKeyEnvVars(t *testing.T) {
	root := t.TempDir()
	stateDir := filepath.Join(root, "runtime", "localmodels", "state")
	if err := os.MkdirAll(stateDir, 0o700); err != nil {
		t.Fatal(err)
	}
	tool := Tool{
		Python:          filepath.Join(root, "python"),
		ModuleDirectory: filepath.Join(root, "modules"),
		StateDirectory:  stateDir,
		BaseDirectory:   filepath.Join(root, "runtime", "localmodels", "models"),
	}
	wantPreserved := map[string]string{
		"LOCALMODELS_API_KEY":             "shared-static-key",
		"LOCALMODELS_API_KEY_FILE":        filepath.Join(root, "pinned.key"),
		"LOCALMODELS_STATIC_API_KEY_FILE": filepath.Join(root, "static-pinned.key"),
		"LOCALMODELS_API_KEYS":            "key-a,key-b",
	}
	ambient := map[string]string{
		"PATH":                  "/usr/bin",
		"LOCALMODELS_STATE":     "/foreign/state",
		"LOCALMODELS_TOOLS_DIR": "/foreign/tools",
		"PYTHONHOME":            "/foreign/python",
	}
	for k, v := range wantPreserved {
		ambient[k] = v
	}

	for _, action := range []Action{
		{Name: ActionRefresh},
		{Name: ActionUnload, Model: "qwen3-4b:Q4_K_M"},
		{Name: ActionLoad, Model: "qwen3-4b:Q4_K_M"},
	} {
		cmd := tool.commandArgs(ambient, tool.arguments(action))
		for k, want := range wantPreserved {
			if got := envValue(t, cmd.Env, k); got != want {
				t.Fatalf("action %q: %s = %q, want %q", action.Name, k, got, want)
			}
		}
		if got := envValue(t, cmd.Env, "LOCALMODELS_STATE"); got != stateDir {
			t.Fatalf("action %q: LOCALMODELS_STATE = %q, want %q", action.Name, got, stateDir)
		}
		if _, found := envEntries(cmd.Env)["PYTHONHOME"]; found {
			t.Fatalf("action %q: PYTHONHOME was not stripped", action.Name)
		}
	}
}
