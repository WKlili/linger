package native

import (
	"context"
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

func TestWarmupPiPrefix(t *testing.T) {
	program, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	temp := t.TempDir()
	extDir := filepath.Join(temp, "tools", "ext")
	if err := os.MkdirAll(extDir, 0o700); err != nil {
		t.Fatal(err)
	}
	extPath := filepath.Join(extDir, "pi-mcp.mjs")
	if err := os.WriteFile(extPath, []byte("// fake extension\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	instructionsPath := filepath.Join(temp, "meta.md")
	if err := os.WriteFile(instructionsPath, []byte("Static prefix\n\n<!-- LINGER_STATIC_PREFIX_END -->"), 0o600); err != nil {
		t.Fatal(err)
	}
	pin := StrataPinSpec{
		Name:        "linger-meta",
		PrefillOnly: true,
		Resident:    "ram",
		Anchor:      "<!-- LINGER_STATIC_PREFIX_END -->",
	}

	baseTools := piBaseToolsFor(runtime.GOOS, false)
	for _, tc := range []struct {
		name      string
		mcpConfig json.RawMessage
		wantTools string
		wantMCP   bool
	}{
		{
			name:      "without_mcp",
			mcpConfig: nil,
			wantTools: baseTools,
			wantMCP:   false,
		},
		{
			name:      "with_mcp",
			mcpConfig: json.RawMessage(`{"mcpServers":{"computer":{"type":"http","url":"http://127.0.0.1:4321/mcp/warmup","tool_timeout_sec":600}}}`),
			wantTools: baseTools + ",tool_search,mcp__*",
			wantMCP:   true,
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
			workDir := filepath.Join(temp, "work-"+tc.name)
			if err := os.MkdirAll(workDir, 0o700); err != nil {
				t.Fatal(err)
			}
			argvPath := filepath.Join(temp, "argv-"+tc.name+".txt")
			recordPath := filepath.Join(temp, "record-"+tc.name+".json")
			profile := Profile{
				Program:             program,
				ManagedMCPExtension: extPath,
				Env: map[string]string{
					piFakeEnv:       "prefix-warmup",
					piFakeArgvEnv:   argvPath,
					piFakeRecordEnv: recordPath,
					"NODE_PATH":     "/existing/node_modules",
				},
			}
			if err := WarmupPiPrefix(t.Context(), profile, workDir, instructionsPath, "localmodels/test-qwen", "", pin, tc.mcpConfig); err != nil {
				t.Fatalf("WarmupPiPrefix: %v", err)
			}

			rawArgv, err := os.ReadFile(argvPath)
			if err != nil {
				t.Fatal(err)
			}
			argv := strings.Split(strings.TrimSpace(string(rawArgv)), "\n")
			for _, flag := range []string{"--mode", "--no-session", "--system-prompt", "--model", "--extension", "--tools"} {
				if !slices.Contains(argv, flag) {
					t.Fatalf("missing flag %s in argv %q", flag, argv)
				}
			}
			toolsIdx := slices.Index(argv, "--tools")
			if toolsIdx < 0 || toolsIdx+1 >= len(argv) || argv[toolsIdx+1] != tc.wantTools {
				t.Fatalf("tools argv = %q, want %q", argv, tc.wantTools)
			}
			sysIdx := slices.Index(argv, "--system-prompt")
			if sysIdx < 0 || sysIdx+1 >= len(argv) || argv[sysIdx+1] != instructionsPath {
				t.Fatalf("system-prompt argv = %q, want %q", argv, instructionsPath)
			}
			extIdx := slices.Index(argv, "--extension")
			if extIdx < 0 || extIdx+1 >= len(argv) || argv[extIdx+1] != extPath {
				t.Fatalf("extension argv = %q, want %q", argv, extPath)
			}

			rawRecord, err := os.ReadFile(recordPath)
			if err != nil {
				t.Fatal(err)
			}
			var record struct {
				StrataPin         string `json:"strata_pin"`
				NodePath          string `json:"node_path"`
				InheritedNodePath string `json:"inherited_node_path"`
				Prompt            string `json:"prompt"`
				MCPConfigPath     string `json:"mcp_config_path"`
				MCPConfig         string `json:"mcp_config"`
				MCPConfigMode     uint32 `json:"mcp_config_mode"`
			}
			if err := json.Unmarshal(rawRecord, &record); err != nil {
				t.Fatal(err)
			}
			if record.Prompt != "." {
				t.Fatalf("prompt = %q, want \".\"", record.Prompt)
			}
			expectedModules := filepath.Join(filepath.Dir(extDir), "node_modules")
			if !strings.HasPrefix(record.NodePath, expectedModules) {
				t.Fatalf("NODE_PATH = %q, want prefix %q", record.NodePath, expectedModules)
			}
			if record.InheritedNodePath != "/existing/node_modules" {
				t.Fatalf("inherited NODE_PATH = %q", record.InheritedNodePath)
			}

			if !tc.wantMCP {
				if record.MCPConfigPath != "" || record.MCPConfig != "" {
					t.Fatalf("unexpected MCP env without config: path=%q config=%q", record.MCPConfigPath, record.MCPConfig)
				}
			} else {
				wantPath := filepath.Join(workDir, piMCPConfigName)
				if record.MCPConfigPath != wantPath {
					t.Fatalf("LINGER_PI_MANAGED_MCP_CONFIG = %q, want %q", record.MCPConfigPath, wantPath)
				}
				if record.MCPConfig != string(tc.mcpConfig) {
					t.Fatalf("written MCP config = %q, want %q", record.MCPConfig, tc.mcpConfig)
				}
				if record.MCPConfigMode != 0o600 {
					t.Fatalf("MCP config mode = %#o, want 0o600", record.MCPConfigMode)
				}
				if _, err := os.Stat(wantPath); !os.IsNotExist(err) {
					t.Fatalf("expected MCP config %s to be cleaned up, stat err = %v", wantPath, err)
				}
			}

			var decodedPin map[string]any
			if err := json.Unmarshal([]byte(record.StrataPin), &decodedPin); err != nil {
				t.Fatal(err)
			}
			if _, hasPersist := decodedPin["persist"]; hasPersist {
				t.Fatalf("strata_pin unexpectedly carried persist field: %s", record.StrataPin)
			}
			if decodedPin["name"] != "linger-meta" || decodedPin["prefill_only"] != true ||
				decodedPin["resident"] != "ram" || decodedPin["anchor"] != "<!-- LINGER_STATIC_PREFIX_END -->" {
				t.Fatalf("unexpected strata_pin payload: %#v", decodedPin)
			}
		})
	}
}

func TestWarmupPiPrefixCancelsCleanly(t *testing.T) {
	program, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	temp := t.TempDir()
	extPath := filepath.Join(temp, "pi-mcp.mjs")
	if err := os.WriteFile(extPath, []byte("// fake extension\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	instructionsPath := filepath.Join(temp, "meta.md")
	if err := os.WriteFile(instructionsPath, []byte("Static"), 0o600); err != nil {
		t.Fatal(err)
	}
	promptedPath := filepath.Join(temp, "prompted")

	profile := Profile{
		Program:             program,
		ManagedMCPExtension: extPath,
		Env: map[string]string{
			piFakeEnv:    "prefix-warmup-cancel",
			piFakeLogEnv: promptedPath,
		},
	}
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()

	errCh := make(chan error, 1)
	go func() {
		errCh <- WarmupPiPrefix(ctx, profile, temp, instructionsPath, "localmodels/test", "", StrataPinSpec{
			Name:        "linger-meta",
			PrefillOnly: true,
			Resident:    "ram",
		}, nil)
	}()

	deadline := time.Now().Add(10 * time.Second)
	for time.Now().Before(deadline) {
		if _, err := os.Stat(promptedPath); err == nil {
			break
		}
		time.Sleep(10 * time.Millisecond)
	}
	cancel()

	select {
	case err := <-errCh:
		if err == nil {
			t.Fatal("expected cancellation error")
		}
	case <-time.After(10 * time.Second):
		t.Fatal("WarmupPiPrefix did not unwind after context cancellation")
	}
}

func TestWarmupPiPrefixStopReasonHandling(t *testing.T) {
	program, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	temp := t.TempDir()
	extPath := filepath.Join(temp, "pi-mcp.mjs")
	if err := os.WriteFile(extPath, []byte("// fake extension\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	instructionsPath := filepath.Join(temp, "meta.md")
	if err := os.WriteFile(instructionsPath, []byte("Static"), 0o600); err != nil {
		t.Fatal(err)
	}
	pin := StrataPinSpec{Name: "linger-meta", PrefillOnly: true, Resident: "ram"}

	t.Run("prefill_only_accepts_stop_reason_length", func(t *testing.T) {
		profile := Profile{
			Program:             program,
			ManagedMCPExtension: extPath,
			Env:                 map[string]string{piFakeEnv: "prefix-warmup-length"},
		}
		if err := WarmupPiPrefix(t.Context(), profile, temp, instructionsPath, "localmodels/test-qwen", "", pin, nil); err != nil {
			t.Fatalf("WarmupPiPrefix with prefill_only stopReason=length = %v, want nil", err)
		}
	})

	t.Run("stop_reason_error_fails_cleanly", func(t *testing.T) {
		profile := Profile{
			Program:             program,
			ManagedMCPExtension: extPath,
			Env:                 map[string]string{piFakeEnv: "prefix-warmup-error"},
		}
		err := WarmupPiPrefix(t.Context(), profile, temp, instructionsPath, "localmodels/test-qwen", "", pin, nil)
		if err == nil || !strings.Contains(err.Error(), "exceed_context_size_error") {
			t.Fatalf("WarmupPiPrefix error = %v, want exceed_context_size_error failure", err)
		}
	})
}

func TestWarmupPiPrefixEffortAndDiskPin(t *testing.T) {
	program, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	temp := t.TempDir()
	extPath := filepath.Join(temp, "pi-mcp.mjs")
	if err := os.WriteFile(extPath, []byte("// fake extension\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	instructionsPath := filepath.Join(temp, "meta.md")
	if err := os.WriteFile(instructionsPath, []byte("Static"), 0o600); err != nil {
		t.Fatal(err)
	}

	argvPath := filepath.Join(temp, "argv.txt")
	recordPath := filepath.Join(temp, "record.json")
	profile := Profile{
		Program:             program,
		ManagedMCPExtension: extPath,
		Env: map[string]string{
			piFakeEnv:       "prefix-warmup-reasoning",
			piFakeArgvEnv:   argvPath,
			piFakeRecordEnv: recordPath,
		},
	}
	pin := StrataPinSpec{
		Name:        "linger-meta-xhigh",
		PrefillOnly: true,
		Resident:    "disk",
		Anchor:      "<!-- LINGER_STATIC_PREFIX_END -->",
	}
	if err := WarmupPiPrefix(t.Context(), profile, temp, instructionsPath, "localmodels/test-qwen", "xhigh", pin, nil); err != nil {
		t.Fatalf("WarmupPiPrefix xhigh disk: %v", err)
	}
	rawArgv, err := os.ReadFile(argvPath)
	if err != nil {
		t.Fatal(err)
	}
	argv := strings.Split(strings.TrimSpace(string(rawArgv)), "\n")
	thinkIdx := slices.Index(argv, "--thinking")
	if thinkIdx < 0 || thinkIdx+1 >= len(argv) || argv[thinkIdx+1] != "xhigh" {
		t.Fatalf("argv = %q, want --thinking xhigh", argv)
	}
	rawRecord, err := os.ReadFile(recordPath)
	if err != nil {
		t.Fatal(err)
	}
	var record struct {
		StrataPin        string `json:"strata_pin"`
		SetThinkingLevel string `json:"set_thinking_level"`
	}
	if err := json.Unmarshal(rawRecord, &record); err != nil {
		t.Fatal(err)
	}
	if record.SetThinkingLevel != "xhigh" {
		t.Fatalf("set_thinking_level = %q, want xhigh (reconciled when get_state starts at low)", record.SetThinkingLevel)
	}
	var decodedPin map[string]any
	if err := json.Unmarshal([]byte(record.StrataPin), &decodedPin); err != nil {
		t.Fatal(err)
	}
	if decodedPin["name"] != "linger-meta-xhigh" || decodedPin["resident"] != "disk" {
		t.Fatalf("strata_pin = %#v, want name=linger-meta-xhigh resident=disk", decodedPin)
	}

	// Explicit-effort warm-up must fail closed when Pi clamps the effort (including
	// "none" when a reasoning model sets "off": null), returns malformed get_state
	// JSON, or runs against a non-reasoning model profile.
	for _, tc := range []struct {
		name      string
		mode      string
		effort    string
		wantMatch string
	}{
		{name: "clamped", mode: "prefix-warmup-clamped", effort: "xhigh", wantMatch: "does not support warm-up effort"},
		{name: "reasoning_off_null", mode: "prefix-warmup-reasoning", effort: "none", wantMatch: "does not support warm-up effort"},
		{name: "bad_state", mode: "prefix-warmup-bad-state", effort: "xhigh", wantMatch: "could not be parsed"},
		{name: "non_reasoning", mode: "prefix-warmup-non-reasoning", effort: "xhigh", wantMatch: "does not support reasoning"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			recPath := filepath.Join(temp, tc.name+"-record.json")
			failProfile := Profile{
				Program:             program,
				ManagedMCPExtension: extPath,
				Env: map[string]string{
					piFakeEnv:       tc.mode,
					piFakeRecordEnv: recPath,
				},
			}
			err := WarmupPiPrefix(t.Context(), failProfile, temp, instructionsPath, "localmodels/test-qwen", tc.effort, pin, nil)
			if err == nil || !strings.Contains(err.Error(), tc.wantMatch) {
				t.Fatalf("WarmupPiPrefix(%s) error = %v, want substring %q", tc.name, err, tc.wantMatch)
			}
			if _, statErr := os.Stat(recPath); !os.IsNotExist(statErr) {
				t.Fatalf("WarmupPiPrefix(%s) sent prompt despite unsupported effort", tc.name)
			}
		})
	}

	// Explicit "none" succeeds when a reasoning model maps "off" to a non-null
	// effort or when the model is non-reasoning.
	for _, tc := range []struct {
		name               string
		mode               string
		wantSetThinkingLvl string
	}{
		{name: "reasoning_with_off", mode: "prefix-warmup-reasoning-with-off", wantSetThinkingLvl: "off"},
		{name: "non_reasoning_none", mode: "prefix-warmup-non-reasoning", wantSetThinkingLvl: ""},
	} {
		t.Run(tc.name, func(t *testing.T) {
			recPath := filepath.Join(temp, tc.name+"-record.json")
			okProfile := Profile{
				Program:             program,
				ManagedMCPExtension: extPath,
				Env: map[string]string{
					piFakeEnv:       tc.mode,
					piFakeRecordEnv: recPath,
				},
			}
			nonePin := StrataPinSpec{Name: "linger-meta-none", PrefillOnly: true, Resident: "disk"}
			if err := WarmupPiPrefix(t.Context(), okProfile, temp, instructionsPath, "localmodels/test-qwen", "none", nonePin, nil); err != nil {
				t.Fatalf("WarmupPiPrefix(%s) error = %v, want nil", tc.name, err)
			}
			rawRec, err := os.ReadFile(recPath)
			if err != nil {
				t.Fatal(err)
			}
			var rec struct {
				SetThinkingLevel string `json:"set_thinking_level"`
			}
			if err := json.Unmarshal(rawRec, &rec); err != nil {
				t.Fatal(err)
			}
			if rec.SetThinkingLevel != tc.wantSetThinkingLvl {
				t.Fatalf("WarmupPiPrefix(%s) set_thinking_level = %q, want %q", tc.name, rec.SetThinkingLevel, tc.wantSetThinkingLvl)
			}
		})
	}
}

func TestWarmupPiPrefixWithResult(t *testing.T) {
	program, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	temp := t.TempDir()
	extDir := filepath.Join(temp, "tools", "ext")
	if err := os.MkdirAll(extDir, 0o700); err != nil {
		t.Fatal(err)
	}
	extPath := filepath.Join(extDir, "pi-mcp.mjs")
	if err := os.WriteFile(extPath, []byte("// fake extension\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	instructionsPath := filepath.Join(temp, "room.md")
	if err := os.WriteFile(instructionsPath, []byte("Room system instructions"), 0o600); err != nil {
		t.Fatal(err)
	}
	scratchDir := filepath.Join(temp, "scratch")
	workDir := filepath.Join(temp, "workspace")
	skillsDir := filepath.Join(workDir, ".agents", "skills")
	for _, dir := range []string{scratchDir, skillsDir} {
		if err := os.MkdirAll(dir, 0o700); err != nil {
			t.Fatal(err)
		}
	}
	argvPath := filepath.Join(temp, "argv.txt")
	recordPath := filepath.Join(temp, "record.json")
	profile := Profile{
		Program:             program,
		ManagedMCPExtension: extPath,
		Env: map[string]string{
			piFakeEnv:       "prefix-warmup",
			piFakeArgvEnv:   argvPath,
			piFakeRecordEnv: recordPath,
		},
	}

	// resident="cache" requires prefill_only=true.
	if _, err := WarmupPiPrefixWithResult(
		t.Context(),
		profile,
		PiPrefixWarmupOptions{ScratchDir: scratchDir, WorkDir: workDir},
		instructionsPath,
		"localmodels/test-qwen",
		"",
		StrataPinSpec{Name: "linger-room-ephemeral", PrefillOnly: false, Resident: "cache"},
		nil,
	); err == nil {
		t.Fatal("expected error when resident=cache without prefill_only=true")
	}

	mcpConfig := json.RawMessage(`{"mcpServers":{"computer":{"type":"http","url":"http://127.0.0.1:4321/mcp/warmup","tool_timeout_sec":600}}}`)
	tokens, err := WarmupPiPrefixWithResult(
		t.Context(),
		profile,
		PiPrefixWarmupOptions{
			ScratchDir: scratchDir,
			WorkDir:    workDir,
			SkillsDir:  skillsDir,
		},
		instructionsPath,
		"localmodels/test-qwen",
		"",
		StrataPinSpec{Name: "linger-room-ephemeral", PrefillOnly: true, Resident: "cache"},
		mcpConfig,
	)
	if err != nil {
		t.Fatalf("WarmupPiPrefixWithResult: %v", err)
	}
	// pi_fake_test emits input=100, cacheRead=0, cacheWrite=100 -> 200 total prompt tokens.
	if tokens != 200 {
		t.Fatalf("tokens = %d, want 200", tokens)
	}
	rawArgv, err := os.ReadFile(argvPath)
	if err != nil {
		t.Fatal(err)
	}
	argv := strings.Split(strings.TrimSpace(string(rawArgv)), "\n")
	skillIdx := slices.Index(argv, "--skill")
	if skillIdx < 0 || skillIdx+1 >= len(argv) || argv[skillIdx+1] != skillsDir {
		t.Fatalf("argv missing --skill %q: %v", skillsDir, argv)
	}
	rawRec, err := os.ReadFile(recordPath)
	if err != nil {
		t.Fatal(err)
	}
	var rec struct {
		Cwd           string `json:"cwd"`
		StrataPin     string `json:"strata_pin"`
		MCPConfigPath string `json:"mcp_config_path"`
	}
	if err := json.Unmarshal(rawRec, &rec); err != nil {
		t.Fatal(err)
	}
	resolvedWork, err := filepath.EvalSymlinks(workDir)
	if err != nil {
		t.Fatal(err)
	}
	resolvedCwd, err := filepath.EvalSymlinks(rec.Cwd)
	if err != nil {
		t.Fatal(err)
	}
	if resolvedCwd != resolvedWork {
		t.Fatalf("child cwd = %q, want %q", resolvedCwd, resolvedWork)
	}
	if !strings.HasPrefix(rec.MCPConfigPath, scratchDir+string(os.PathSeparator)) {
		t.Fatalf("mcp_config_path = %q, want inside scratchDir %q", rec.MCPConfigPath, scratchDir)
	}
	var pin StrataPinSpec
	if err := json.Unmarshal([]byte(rec.StrataPin), &pin); err != nil {
		t.Fatal(err)
	}
	if pin != (StrataPinSpec{Name: "linger-room-ephemeral", PrefillOnly: true, Resident: "cache"}) {
		t.Fatalf("strata_pin = %+v", pin)
	}

	t.Run("resident cache clamps unsupported or non-reasoning effort instead of failing closed", func(t *testing.T) {
		for _, tc := range []struct {
			name               string
			mode               string
			effort             string
			wantSetThinkingLvl string
		}{
			{name: "clamped_reasoning", mode: "prefix-warmup-clamped", effort: "xhigh", wantSetThinkingLvl: "high"},
			{name: "non_reasoning", mode: "prefix-warmup-non-reasoning", effort: "xhigh", wantSetThinkingLvl: ""},
		} {
			t.Run(tc.name, func(t *testing.T) {
				recPath := filepath.Join(temp, "cache-"+tc.name+"-record.json")
				clampProfile := Profile{
					Program:             program,
					ManagedMCPExtension: extPath,
					Env: map[string]string{
						piFakeEnv:       tc.mode,
						piFakeRecordEnv: recPath,
					},
				}
				gotTokens, gotErr := WarmupPiPrefixWithResult(
					t.Context(),
					clampProfile,
					PiPrefixWarmupOptions{ScratchDir: scratchDir, WorkDir: workDir},
					instructionsPath,
					"localmodels/test-qwen",
					tc.effort,
					StrataPinSpec{Name: "linger-room-ephemeral", PrefillOnly: true, Resident: "cache"},
					nil,
				)
				if gotErr != nil {
					t.Fatalf("WarmupPiPrefixWithResult(%s) err = %v, want nil", tc.name, gotErr)
				}
				if gotTokens != 200 {
					t.Fatalf("WarmupPiPrefixWithResult(%s) tokens = %d, want 200", tc.name, gotTokens)
				}
				rawClampRec, readErr := os.ReadFile(recPath)
				if readErr != nil {
					t.Fatal(readErr)
				}
				var clampRec struct {
					SetThinkingLevel string `json:"set_thinking_level"`
				}
				if err := json.Unmarshal(rawClampRec, &clampRec); err != nil {
					t.Fatal(err)
				}
				if clampRec.SetThinkingLevel != tc.wantSetThinkingLvl {
					t.Fatalf("set_thinking_level = %q, want %q", clampRec.SetThinkingLevel, tc.wantSetThinkingLvl)
				}
			})
		}
	})

	t.Run("already canceled context returns context.Canceled without writing MCP config or spawning Pi", func(t *testing.T) {
		canceledCtx, cancel := context.WithCancel(t.Context())
		cancel()
		canceledScratch := filepath.Join(temp, "scratch-canceled")
		if err := os.MkdirAll(canceledScratch, 0o700); err != nil {
			t.Fatal(err)
		}
		canceledArgv := filepath.Join(temp, "argv-canceled.txt")
		canceledRecord := filepath.Join(temp, "record-canceled.json")
		canceledProfile := Profile{
			Program:             program,
			ManagedMCPExtension: extPath,
			Env: map[string]string{
				piFakeEnv:       "prefix-warmup",
				piFakeArgvEnv:   canceledArgv,
				piFakeRecordEnv: canceledRecord,
			},
		}
		gotTokens, gotErr := WarmupPiPrefixWithResult(
			canceledCtx,
			canceledProfile,
			PiPrefixWarmupOptions{ScratchDir: canceledScratch, WorkDir: workDir, SkillsDir: skillsDir},
			instructionsPath,
			"localmodels/test-qwen",
			"",
			StrataPinSpec{Name: "linger-room-ephemeral", PrefillOnly: true, Resident: "cache"},
			mcpConfig,
		)
		if !errors.Is(gotErr, context.Canceled) {
			t.Fatalf("err = %v, want context.Canceled", gotErr)
		}
		if gotTokens != 0 {
			t.Fatalf("tokens = %d, want 0", gotTokens)
		}
		if entries, readErr := os.ReadDir(canceledScratch); readErr != nil || len(entries) != 0 {
			t.Fatalf("canceledScratch entries = %v, err = %v; want empty", entries, readErr)
		}
		if _, statErr := os.Stat(canceledArgv); !os.IsNotExist(statErr) {
			t.Fatalf("Pi was spawned despite canceled context (argv file exists)")
		}
		if _, statErr := os.Stat(canceledRecord); !os.IsNotExist(statErr) {
			t.Fatalf("Pi recorded a turn despite canceled context")
		}
	})
}

func TestPiSessionHasHistory(t *testing.T) {
	root := t.TempDir()
	workDir := t.TempDir()
	profile := Profile{Env: map[string]string{piSessionRootKey: root}}
	baseSpec := RunSpec{Dir: workDir, AssignSessionID: "sess-cold"}

	writeTranscript := func(id string, lines ...string) string {
		t.Helper()
		dir := filepath.Join(root, id)
		if err := os.MkdirAll(dir, 0o700); err != nil {
			t.Fatal(err)
		}
		header, err := json.Marshal(map[string]string{
			"type": "session",
			"id":   id,
			"cwd":  workDir,
		})
		if err != nil {
			t.Fatal(err)
		}
		content := string(header) + "\n" + strings.Join(lines, "\n") + "\n"
		path := filepath.Join(dir, "2026-01-01T00-00-00Z_"+id+".jsonl")
		if err := os.WriteFile(path, []byte(content), 0o600); err != nil {
			t.Fatal(err)
		}
		return path
	}

	t.Run("missing session dir returns false", func(t *testing.T) {
		if PiSessionHasHistory(profile, baseSpec) {
			t.Fatal("missing session dir reported history")
		}
	})

	t.Run("empty session dir without transcript returns false", func(t *testing.T) {
		spec := RunSpec{Dir: workDir, AssignSessionID: "sess-empty-dir"}
		if err := os.MkdirAll(filepath.Join(root, spec.AssignSessionID), 0o700); err != nil {
			t.Fatal(err)
		}
		if PiSessionHasHistory(profile, spec) {
			t.Fatal("empty session dir reported history")
		}
	})

	t.Run("metadata-only transcript returns false", func(t *testing.T) {
		writeTranscript(
			"sess-meta-only",
			`{"type":"model_change","id":"e1","modelId":"qwen"}`,
			`{"type":"thinking_level_change","id":"e2","thinkingLevel":"low"}`,
		)
		if PiSessionHasHistory(profile, RunSpec{Dir: workDir, ResumeID: "sess-meta-only"}) {
			t.Fatal("metadata-only session reported history")
		}
	})

	t.Run("message entry returns true", func(t *testing.T) {
		writeTranscript(
			"sess-msg",
			`{"type":"message","id":"m1","message":{"role":"user","content":"hi"}}`,
		)
		if !PiSessionHasHistory(profile, RunSpec{Dir: workDir, ResumeID: "sess-msg"}) {
			t.Fatal("session with message reported no history")
		}
	})

	t.Run("compaction entry returns true", func(t *testing.T) {
		writeTranscript(
			"sess-compact",
			`{"type":"compaction","id":"c1","summary":"earlier turns"}`,
		)
		if !PiSessionHasHistory(profile, RunSpec{Dir: workDir, ResumeID: "sess-compact"}) {
			t.Fatal("session with compaction reported no history")
		}
	})

	t.Run("branch_summary entry returns true", func(t *testing.T) {
		writeTranscript(
			"sess-branch",
			`{"type":"branch_summary","id":"b1","summary":"branch"}`,
		)
		if !PiSessionHasHistory(profile, RunSpec{Dir: workDir, ResumeID: "sess-branch"}) {
			t.Fatal("session with branch_summary reported no history")
		}
	})

	t.Run("missing root or identity or dir fails closed", func(t *testing.T) {
		if !PiSessionHasHistory(Profile{}, baseSpec) {
			t.Fatal("missing session root did not fail closed")
		}
		if !PiSessionHasHistory(profile, RunSpec{Dir: workDir}) {
			t.Fatal("missing session identity did not fail closed")
		}
		if !PiSessionHasHistory(profile, RunSpec{Dir: filepath.Join(workDir, "does-not-exist"), AssignSessionID: "sess-cold"}) {
			t.Fatal("missing working dir did not fail closed")
		}
	})

	t.Run("corrupt or mismatched candidate jsonl fails closed", func(t *testing.T) {
		writeRawCandidate := func(id, content string) {
			t.Helper()
			dir := filepath.Join(root, id)
			if err := os.MkdirAll(dir, 0o700); err != nil {
				t.Fatal(err)
			}
			path := filepath.Join(dir, "2026-01-01T00-00-00Z_"+id+".jsonl")
			if err := os.WriteFile(path, []byte(content), 0o600); err != nil {
				t.Fatal(err)
			}
		}

		writeRawCandidate("sess-corrupt-header", "{not valid json\n")
		if !PiSessionHasHistory(profile, RunSpec{Dir: workDir, ResumeID: "sess-corrupt-header"}) {
			t.Fatal("corrupt header jsonl did not fail closed")
		}

		otherDir := t.TempDir()
		wrongCwdHeader, err := json.Marshal(map[string]string{
			"type": "session",
			"id":   "sess-wrong-cwd",
			"cwd":  otherDir,
		})
		if err != nil {
			t.Fatal(err)
		}
		writeRawCandidate("sess-wrong-cwd", string(wrongCwdHeader)+"\n")
		if !PiSessionHasHistory(profile, RunSpec{Dir: workDir, ResumeID: "sess-wrong-cwd"}) {
			t.Fatal("mismatched cwd candidate jsonl did not fail closed")
		}

		writeTranscript(
			"sess-malformed-body",
			`{"type":"model_change","id":"e1","modelId":"qwen"}`,
			`{truncated json line`,
		)
		if !PiSessionHasHistory(profile, RunSpec{Dir: workDir, ResumeID: "sess-malformed-body"}) {
			t.Fatal("malformed body line did not fail closed")
		}
	})

	t.Run("early-exit streaming stops on first history entry", func(t *testing.T) {
		writeTranscript(
			"sess-early-exit",
			`{"type":"message","id":"m1","message":{"role":"user","content":"first turn"}}`,
			`{"type":"model_change","id":"e2","modelId":"qwen"}`,
		)
		if !PiSessionHasHistory(profile, RunSpec{Dir: workDir, ResumeID: "sess-early-exit"}) {
			t.Fatal("early-exit session with message reported no history")
		}
	})

	if runtime.GOOS != "windows" {
		t.Run("unreadable session dir fails closed", func(t *testing.T) {
			id := "sess-unreadable"
			dir := filepath.Join(root, id)
			if err := os.MkdirAll(dir, 0o700); err != nil {
				t.Fatal(err)
			}
			if err := os.Chmod(dir, 0o000); err != nil {
				t.Fatal(err)
			}
			t.Cleanup(func() { _ = os.Chmod(dir, 0o700) })
			if !PiSessionHasHistory(profile, RunSpec{Dir: workDir, AssignSessionID: id}) {
				t.Fatal("unreadable session dir did not fail closed")
			}
		})

		t.Run("unreadable or symlink candidate jsonl fails closed", func(t *testing.T) {
			path := writeTranscript("sess-unreadable-file", `{"type":"model_change","id":"e1"}`)
			if err := os.Chmod(path, 0o000); err != nil {
				t.Fatal(err)
			}
			t.Cleanup(func() { _ = os.Chmod(path, 0o600) })
			if !PiSessionHasHistory(profile, RunSpec{Dir: workDir, ResumeID: "sess-unreadable-file"}) {
				t.Fatal("unreadable candidate jsonl did not fail closed")
			}

			symID := "sess-symlink-file"
			symDir := filepath.Join(root, symID)
			if err := os.MkdirAll(symDir, 0o700); err != nil {
				t.Fatal(err)
			}
			target := filepath.Join(root, "outside.jsonl")
			if err := os.WriteFile(target, []byte("{}\n"), 0o600); err != nil {
				t.Fatal(err)
			}
			if err := os.Symlink(target, filepath.Join(symDir, "2026-01-01T00-00-00Z_"+symID+".jsonl")); err != nil {
				t.Fatal(err)
			}
			if !PiSessionHasHistory(profile, RunSpec{Dir: workDir, ResumeID: symID}) {
				t.Fatal("symlink candidate jsonl did not fail closed")
			}
		})
	}
}
