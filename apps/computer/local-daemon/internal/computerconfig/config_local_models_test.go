package computerconfig

import (
	"fmt"
	"os"
	"path/filepath"
	"testing"
)

func TestLocalModelsConfigIsOptional(t *testing.T) {
	config, err := loadConfigFields(t, "")
	if err != nil {
		t.Fatal(err)
	}
	if config.LocalModels != nil {
		t.Fatalf("config without local_models has LocalModels = %+v", config.LocalModels)
	}
}

func TestLocalModelsConfigReadsToolLocation(t *testing.T) {
	root := t.TempDir()
	want := LocalModels{
		Python: filepath.Join(root, "kit", "python", "bin", "python3"), ModuleDirectory: filepath.Join(root, "kit"),
		StateDirectory: filepath.Join(root, "state"), BaseDirectory: filepath.Join(root, "models"),
	}
	config, err := loadConfigFields(t, fmt.Sprintf(`,"local_models":{"python":%q,"module_directory":%q,"state_directory":%q,"base_directory":%q}`, want.Python, want.ModuleDirectory, want.StateDirectory, want.BaseDirectory))
	if err != nil {
		t.Fatal(err)
	}
	if config.LocalModels == nil || *config.LocalModels != want {
		t.Fatalf("LocalModels = %+v", config.LocalModels)
	}
}

func TestLocalModelsConfigRejectsRelativeOrMissingPaths(t *testing.T) {
	for _, field := range []string{
		`,"local_models":{"python":"python3","module_directory":"/kit","state_directory":"/s","base_directory":"/b"}`,
		`,"local_models":{"python":"/kit/python3","module_directory":"/kit","state_directory":"/s"}`,
		`,"local_models":{"python":"/kit/python3","module_directory":"/kit","state_directory":"/s","base_directory":"/b","extra":"/x"}`,
	} {
		if _, err := loadConfigFields(t, field); err == nil {
			t.Fatalf("invalid local_models accepted: %s", field)
		}
	}
}

func writeLocalModelsConfigFixture(t *testing.T, extraFields string) (string, map[string]string) {
	t.Helper()
	root := t.TempDir()
	if err := os.Chmod(root, 0o700); err != nil {
		t.Fatal(err)
	}
	stateDir := filepath.Join(root, "state")
	if err := os.MkdirAll(stateDir, 0o700); err != nil {
		t.Fatal(err)
	}
	configPath := filepath.Join(root, "computer.json")
	encoded := fmt.Sprintf(
		`{"runner_id":"computer-1","display_name":"Computer","gateway":{"url":"wss://agent.example.test/v1/runner-gateway","token_env":"TEST_TOKEN"},"state_directory":%q,"workspace_grants":[]%s}`,
		stateDir,
		extraFields,
	)
	if err := os.WriteFile(configPath, []byte(encoded), 0o600); err != nil {
		t.Fatal(err)
	}
	return configPath, map[string]string{"TEST_TOKEN": testToken("computer-1", "tenant-1", "owner-1")}
}

func TestUpdateLocalModelsToolAtomicallyPreservesOtherFields(t *testing.T) {
	root := t.TempDir()
	oldPy := filepath.Join(root, "tools", "old", "python3")
	oldMod := filepath.Join(root, "tools", "old", "modules")
	newPy := filepath.Join(root, "tools", "new", "python3")
	newMod := filepath.Join(root, "tools", "new", "modules")
	stateDir := filepath.Join(root, "lm-state")
	baseDir := filepath.Join(root, "lm-models")

	configPath, env := writeLocalModelsConfigFixture(t, fmt.Sprintf(
		`,"preferred_runtime":"pi","local_models":{"python":%q,"module_directory":%q,"state_directory":%q,"base_directory":%q}`,
		oldPy, oldMod, stateDir, baseDir,
	))

	if err := UpdateLocalModelsTool(configPath, newPy, newMod); err != nil {
		t.Fatalf("UpdateLocalModelsTool: %v", err)
	}
	loaded, err := Load(configPath, env)
	if err != nil {
		t.Fatalf("Load updated config: %v", err)
	}
	if loaded.PreferredRuntime != "pi" {
		t.Fatalf("preferred_runtime lost: %q", loaded.PreferredRuntime)
	}
	if loaded.LocalModels == nil ||
		loaded.LocalModels.Python != newPy ||
		loaded.LocalModels.ModuleDirectory != newMod ||
		loaded.LocalModels.StateDirectory != stateDir ||
		loaded.LocalModels.BaseDirectory != baseDir {
		t.Fatalf("unexpected LocalModels after update: %+v", loaded.LocalModels)
	}

	// Idempotent no-op when already pointing at newPy/newMod.
	if err := UpdateLocalModelsTool(configPath, newPy, newMod); err != nil {
		t.Fatalf("idempotent UpdateLocalModelsTool: %v", err)
	}

	// Reject relative paths.
	if err := UpdateLocalModelsTool(configPath, "relative/python3", newMod); err == nil {
		t.Fatal("expected error for relative python path")
	}

	// Reject config without local_models section.
	noLMPath, _ := writeLocalModelsConfigFixture(t, "")
	if err := UpdateLocalModelsTool(noLMPath, newPy, newMod); err == nil {
		t.Fatal("expected error when config has no local_models section")
	}
}

func TestLocalModelsUpdateChannelPrecedenceAndPreservation(t *testing.T) {
	root := t.TempDir()
	oldPy := filepath.Join(root, "tools", "old", "python3")
	oldMod := filepath.Join(root, "tools", "old", "modules")
	newPy := filepath.Join(root, "tools", "new", "python3")
	newMod := filepath.Join(root, "tools", "new", "modules")
	stateDir := filepath.Join(root, "lm-state")
	baseDir := filepath.Join(root, "lm-models")

	// Default config and env fail closed to "stable".
	defaultPath, baseEnv := writeLocalModelsConfigFixture(t, fmt.Sprintf(
		`,"local_models":{"python":%q,"module_directory":%q,"state_directory":%q,"base_directory":%q}`,
		oldPy, oldMod, stateDir, baseDir,
	))
	loaded, err := Load(defaultPath, baseEnv)
	if err != nil {
		t.Fatalf("Load default: %v", err)
	}
	if loaded.LocalModelsUpdateChannel != "stable" {
		t.Fatalf("default LocalModelsUpdateChannel = %q, want stable", loaded.LocalModelsUpdateChannel)
	}

	// Config local_models.update_channel accepts beta/canary/next -> "next" and survives UpdateLocalModelsTool.
	betaPath, betaEnv := writeLocalModelsConfigFixture(t, fmt.Sprintf(
		`,"local_models":{"python":%q,"module_directory":%q,"state_directory":%q,"base_directory":%q,"update_channel":"beta"}`,
		oldPy, oldMod, stateDir, baseDir,
	))
	if err := UpdateLocalModelsTool(betaPath, newPy, newMod); err != nil {
		t.Fatalf("UpdateLocalModelsTool: %v", err)
	}
	loadedBeta, err := Load(betaPath, betaEnv)
	if err != nil {
		t.Fatalf("Load beta config: %v", err)
	}
	if loadedBeta.LocalModelsUpdateChannel != "next" {
		t.Fatalf("beta config LocalModelsUpdateChannel = %q, want next", loadedBeta.LocalModelsUpdateChannel)
	}

	// LINGER_UPDATE_CHANNEL overrides config, and LINGER_LOCALMODELS_UPDATE_CHANNEL overrides both.
	desktopOverrideEnv := map[string]string{
		"TEST_TOKEN":            baseEnv["TEST_TOKEN"],
		"LINGER_UPDATE_CHANNEL": "canary",
	}
	loadedDesktop, err := Load(defaultPath, desktopOverrideEnv)
	if err != nil {
		t.Fatalf("Load desktop override: %v", err)
	}
	if loadedDesktop.LocalModelsUpdateChannel != "next" {
		t.Fatalf("LINGER_UPDATE_CHANNEL=canary -> %q, want next", loadedDesktop.LocalModelsUpdateChannel)
	}

	explicitStableEnv := map[string]string{
		"TEST_TOKEN":                        betaEnv["TEST_TOKEN"],
		"LINGER_UPDATE_CHANNEL":             "canary",
		"LINGER_LOCALMODELS_UPDATE_CHANNEL": "stable",
	}
	loadedExplicit, err := Load(betaPath, explicitStableEnv)
	if err != nil {
		t.Fatalf("Load explicit stable override: %v", err)
	}
	if loadedExplicit.LocalModelsUpdateChannel != "stable" {
		t.Fatalf("LINGER_LOCALMODELS_UPDATE_CHANNEL=stable -> %q, want stable", loadedExplicit.LocalModelsUpdateChannel)
	}

	// Unknown channel values fail closed to "stable".
	unknownEnv := map[string]string{
		"TEST_TOKEN":                        betaEnv["TEST_TOKEN"],
		"LINGER_LOCALMODELS_UPDATE_CHANNEL": "nightly",
	}
	loadedUnknown, err := Load(betaPath, unknownEnv)
	if err != nil {
		t.Fatalf("Load unknown env: %v", err)
	}
	if loadedUnknown.LocalModelsUpdateChannel != "stable" {
		t.Fatalf("unknown LINGER_LOCALMODELS_UPDATE_CHANNEL -> %q, want stable", loadedUnknown.LocalModelsUpdateChannel)
	}
}
