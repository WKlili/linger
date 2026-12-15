package native

import (
	"encoding/json"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
)

func TestPiCatalogListAppliesPerModelThinkingDefaults(t *testing.T) {
	agentDir := t.TempDir()
	settingsRaw := `{
		"defaultProvider": "localmodels-lib-other",
		"defaultModel": "Other-Model",
		"defaultThinkingLevel": "low",
		"modelThinkingLevels": {
			"localmodels-lib-other/Other-Model": "medium",
			"localmodels-lib-qwen4/Qwen4-35B-A3B": "high"
		}
	}`
	if err := os.WriteFile(filepath.Join(agentDir, "settings.json"), []byte(settingsRaw), 0o600); err != nil {
		t.Fatal(err)
	}
	levels := piLoadModelThinkingLevels(agentDir)
	state := piCatalogState{
		Model:         piCatalogModel{Provider: "localmodels-lib-other", ID: "Other-Model"},
		ThinkingLevel: "low",
	}
	list, err := piCatalogListWithDefaults(state, []json.RawMessage{
		json.RawMessage(`{
			"provider": "localmodels-lib-other",
			"id": "Other-Model",
			"reasoning": true,
			"thinkingLevelMap": {"off": null, "minimal": null, "low": "low", "medium": "medium", "high": "high"}
		}`),
		json.RawMessage(`{
			"provider": "localmodels-lib-qwen4",
			"id": "Qwen4-35B-A3B",
			"reasoning": true,
			"thinkingLevelMap": {"off": null, "minimal": null, "low": "low", "medium": null, "high": "high", "xhigh": "xhigh"}
		}`),
	}, levels)
	if err != nil {
		t.Fatal(err)
	}
	if len(list.Models) != 2 {
		t.Fatalf("models = %+v", list.Models)
	}
	if list.Models[0].Effort == nil || list.Models[0].Effort.Default != "medium" {
		t.Fatalf("default model Effort = %+v, want Default=medium from modelThinkingLevels", list.Models[0].Effort)
	}
	if list.Models[1].Effort == nil || list.Models[1].Effort.Default != "high" {
		t.Fatalf("non-default qwen4 Effort = %+v, want Default=high from modelThinkingLevels", list.Models[1].Effort)
	}
}

func TestPiLoadModelThinkingLevelsHardening(t *testing.T) {
	t.Run("strips UTF-8 BOM and skips malformed entries", func(t *testing.T) {
		agentDir := t.TempDir()
		raw := append([]byte{0xEF, 0xBB, 0xBF}, []byte(`{
			"modelThinkingLevels": {
				"localmodels-lib-bad-num/Model": 42,
				"localmodels-lib-bad-null/Model": null,
				"localmodels-lib-bad-obj/Model": {"level": "high"},
				"localmodels-lib-blank/Model": "   ",
				"localmodels-lib-typo/Model": "typo",
				" localmodels-lib-qwen4/Qwen4-35B-A3B ": " high "
			}
		}`)...)
		if err := os.WriteFile(filepath.Join(agentDir, "settings.json"), raw, 0o600); err != nil {
			t.Fatal(err)
		}
		levels := piLoadModelThinkingLevels(agentDir)
		if len(levels) != 1 || levels["localmodels-lib-qwen4/Qwen4-35B-A3B"] != "high" {
			t.Fatalf("levels = %+v, want only qwen4=high", levels)
		}
	})

	t.Run("skips unrecognized thinking levels without overriding state fallback", func(t *testing.T) {
		agentDir := t.TempDir()
		settingsRaw := `{
			"modelThinkingLevels": {
				"localmodels-lib-default/Model": "typo",
				"localmodels-lib-other/Model": "typo"
			}
		}`
		if err := os.WriteFile(filepath.Join(agentDir, "settings.json"), []byte(settingsRaw), 0o600); err != nil {
			t.Fatal(err)
		}
		levels := piLoadModelThinkingLevels(agentDir)
		if levels != nil {
			t.Fatalf("levels = %+v, want nil when all entries are unrecognized", levels)
		}
		state := piCatalogState{
			Model:         piCatalogModel{Provider: "localmodels-lib-default", ID: "Model"},
			ThinkingLevel: "high",
		}
		list, err := piCatalogListWithDefaults(state, []json.RawMessage{
			json.RawMessage(`{
				"provider": "localmodels-lib-default",
				"id": "Model",
				"reasoning": true,
				"thinkingLevelMap": {"off": "none", "low": "low", "high": "high"}
			}`),
			json.RawMessage(`{
				"provider": "localmodels-lib-other",
				"id": "Model",
				"reasoning": true,
				"thinkingLevelMap": {"off": "none", "low": "low", "high": "high"}
			}`),
		}, levels)
		if err != nil {
			t.Fatal(err)
		}
		if list.Models[0].Effort == nil || list.Models[0].Effort.Default != "high" {
			t.Fatalf("default model Effort = %+v, want state fallback Default=high", list.Models[0].Effort)
		}
		if list.Models[1].Effort == nil || list.Models[1].Effort.Default != "" {
			t.Fatalf("non-default model Effort = %+v, want empty Default rather than degraded none", list.Models[1].Effort)
		}
	})

	t.Run("ignores non-regular settings.json directory", func(t *testing.T) {
		agentDir := t.TempDir()
		if err := os.Mkdir(filepath.Join(agentDir, "settings.json"), 0o700); err != nil {
			t.Fatal(err)
		}
		if levels := piLoadModelThinkingLevels(agentDir); levels != nil {
			t.Fatalf("levels = %+v, want nil for directory settings.json", levels)
		}
	})

	t.Run("ignores symlinked settings.json", func(t *testing.T) {
		outsideDir := t.TempDir()
		outsidePath := filepath.Join(outsideDir, "settings.json")
		if err := os.WriteFile(outsidePath, []byte(`{"modelThinkingLevels":{"localmodels-lib-qwen4/Qwen4-35B-A3B":"high"}}`), 0o600); err != nil {
			t.Fatal(err)
		}
		agentDir := t.TempDir()
		if err := os.Symlink(outsidePath, filepath.Join(agentDir, "settings.json")); err != nil {
			t.Skipf("symlink unsupported: %v", err)
		}
		if levels := piLoadModelThinkingLevels(agentDir); levels != nil {
			t.Fatalf("levels = %+v, want nil for symlinked settings.json", levels)
		}
	})
}

func TestProbePiProtocolAndModelsPreservesExitErrorAndStderr(t *testing.T) {
	t.Run("exit_code_and_stderr", func(t *testing.T) {
		inv := fixtureInvocation(t, "print", map[string]string{
			"FIXTURE_STDERR": "error: unexpected argument; api_key=sk-secret-value\n",
			"FIXTURE_EXIT":   "7",
		})
		result, err := ProbePiProtocolAndModels(t.Context(), inv)
		if result.ProtocolVerified {
			t.Fatalf("ProtocolVerified = true, want false (result=%+v, err=%v)", result, err)
		}
		if !errors.Is(err, errPiProtocolIncompatible) {
			t.Fatalf("err = %v, want errors.Is(errPiProtocolIncompatible)", err)
		}
		var exitErr *exec.ExitError
		if !errors.As(err, &exitErr) || exitErr.ExitCode() != 7 {
			t.Fatalf("err = %v, want *exec.ExitError with exit code 7", err)
		}
		if want := "error: unexpected argument; api_key=sk-secret-value"; result.Stderr != want {
			t.Fatalf("Stderr = %q, want %q", result.Stderr, want)
		}
	})

	t.Run("stderr_bounded_to_tail", func(t *testing.T) {
		const marker = "TAIL_DIAGNOSTIC_MARKER"
		noisy := strings.Repeat("a", catalogStderrLimit+2048) + marker + "\n"
		inv := fixtureInvocation(t, "print", map[string]string{
			"FIXTURE_STDERR": noisy,
			"FIXTURE_EXIT":   "5",
		})
		result, err := ProbePiProtocolAndModels(t.Context(), inv)
		if err == nil || result.ProtocolVerified {
			t.Fatalf("result = %+v, err = %v; want failure", result, err)
		}
		if len(result.Stderr) > catalogStderrLimit {
			t.Fatalf("len(Stderr) = %d, exceeds limit %d", len(result.Stderr), catalogStderrLimit)
		}
		if !strings.HasSuffix(result.Stderr, marker) {
			t.Fatalf("Stderr did not retain tail marker %q: len=%d", marker, len(result.Stderr))
		}
	})
}
