package provider

import (
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"sort"
	"strings"
	"sync"
	"testing"

	localworkspace "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/workspace"
)

func TestExportPreviousContextCodexWritesRedactedMarkdown(t *testing.T) {
	runtimeHomeRoot := t.TempDir()
	workspace := t.TempDir()
	spec := OperationSpec{
		OperationKind:    "run.start",
		Provider:         "codex",
		WorkingDirectory: workspace,
		TenantID:         "tenant-1",
		OwnerActorID:     "owner-1",
		AgentID:          "agent-1",
		ScopeID:          "scope-1",
		PreviousSession: &PreviousSession{
			ProviderType: "codex",
			SessionID:    "thread-prev-1",
		},
	}
	home, err := localworkspace.RuntimeHomePath(runtimeHomeRoot, localworkspace.RuntimeHomeIdentity{
		TenantID: spec.TenantID, OwnerActorID: spec.OwnerActorID,
		AgentID: spec.AgentID, ScopeID: spec.ScopeID, ProviderType: "codex",
	})
	if err != nil {
		t.Fatal(err)
	}
	sessionsDir := filepath.Join(home, "sessions", "2026", "05", "01")
	if err := os.MkdirAll(sessionsDir, 0o700); err != nil {
		t.Fatal(err)
	}
	rollout := strings.Join([]string{
		`{"timestamp":"2026-05-01T10:00:00Z","type":"session_meta","payload":{"id":"thread-prev-1"}}`,
		`{"timestamp":"2026-05-01T10:00:01Z","type":"response_item","payload":{"type":"message","role":"user","content":[{"type":"input_text","text":"Please inspect deploy.yaml"}]}}`,
		`{"timestamp":"2026-05-01T10:00:02Z","type":"response_item","payload":{"type":"function_call","name":"exec_command","arguments":"{\"cmd\":\"cat deploy.yaml\"}"}}`,
		`{"timestamp":"2026-05-01T10:00:03Z","type":"response_item","payload":{"type":"function_call_output","output":"Authorization: Bearer secret-token-value\nreplicas: 3"}}`,
		`{"timestamp":"2026-05-01T10:00:04Z","type":"response_item","payload":{"type":"message","role":"assistant","content":[{"type":"output_text","text":"Checked deploy.yaml; replicas is 3."}]}}`,
	}, "\n") + "\n"
	if err := os.WriteFile(filepath.Join(sessionsDir, "rollout-2026-05-01-thread-prev-1.jsonl"), []byte(rollout), 0o600); err != nil {
		t.Fatal(err)
	}

	relPath, ok := exportPreviousContext(context.Background(), runtimeHomeRoot, spec)
	wantRel := "./playground/.previous-context/1.md"
	if !ok || relPath != wantRel {
		t.Fatalf("exportPreviousContext() = (%q, %v), want (%q, true)", relPath, ok, wantRel)
	}
	raw, err := os.ReadFile(filepath.Join(workspace, "playground", ".previous-context", "1.md"))
	if err != nil {
		t.Fatal(err)
	}
	content := string(raw)
	if !strings.Contains(content, "Please inspect deploy.yaml") ||
		!strings.Contains(content, "Tool Call: exec_command") ||
		!strings.Contains(content, "Checked deploy.yaml; replicas is 3.") {
		t.Fatalf("unexpected exported markdown:\n%s", content)
	}
	if strings.Contains(content, "secret-token-value") {
		t.Fatalf("expected secret to be redacted in exported markdown:\n%s", content)
	}
}

func TestExportPreviousContextClaudePreservesHistoryAcrossExports(t *testing.T) {
	runtimeHomeRoot := t.TempDir()
	workspace := t.TempDir()
	spec := OperationSpec{
		OperationKind:    "run.start",
		Provider:         "codex",
		WorkingDirectory: workspace,
		TenantID:         "tenant-1",
		OwnerActorID:     "owner-1",
		AgentID:          "agent-1",
		ScopeID:          "scope-1",
		PreviousSession: &PreviousSession{
			ProviderType: "claude",
			SessionID:    "claude-sess-1",
		},
	}
	home, err := localworkspace.RuntimeHomePath(runtimeHomeRoot, localworkspace.RuntimeHomeIdentity{
		TenantID: spec.TenantID, OwnerActorID: spec.OwnerActorID,
		AgentID: spec.AgentID, ScopeID: spec.ScopeID, ProviderType: "claude",
	})
	if err != nil {
		t.Fatal(err)
	}
	projectDir := filepath.Join(home, ".claude", "projects", "proj-a")
	if err := os.MkdirAll(projectDir, 0o700); err != nil {
		t.Fatal(err)
	}
	transcript1 := strings.Join([]string{
		`{"timestamp":"2026-05-01T10:00:01Z","type":"user","sessionId":"claude-sess-1","message":{"role":"user","content":"Summarize the report"}}`,
		`{"timestamp":"2026-05-01T10:00:02Z","type":"assistant","sessionId":"claude-sess-1","message":{"role":"assistant","content":[{"type":"tool_use","id":"tu1","name":"Read","input":{"file_path":"report.md"}},{"type":"text","text":"Report summarized."}]}}`,
	}, "\n") + "\n"
	if err := os.WriteFile(filepath.Join(projectDir, "claude-sess-1.jsonl"), []byte(transcript1), 0o600); err != nil {
		t.Fatal(err)
	}
	transcript2 := `{"timestamp":"2026-05-01T10:10:01Z","type":"user","sessionId":"claude-sess-2","message":{"role":"user","content":"Second session follow-up"}}` + "\n"
	if err := os.WriteFile(filepath.Join(projectDir, "claude-sess-2.jsonl"), []byte(transcript2), 0o600); err != nil {
		t.Fatal(err)
	}

	relPath, ok := exportPreviousContext(context.Background(), runtimeHomeRoot, spec)
	wantRel1 := "./playground/.previous-context/1.md"
	if !ok || relPath != wantRel1 {
		t.Fatalf("exportPreviousContext() = (%q, %v), want (%q, true)", relPath, ok, wantRel1)
	}
	firstPath := filepath.Join(workspace, "playground", ".previous-context", "1.md")
	raw1, err := os.ReadFile(firstPath)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(raw1), "Tool Call: Read") || !strings.Contains(string(raw1), "Report summarized.") {
		t.Fatalf("unexpected Claude markdown:\n%s", string(raw1))
	}

	// Missing transcript returns false and preserves existing snapshot files.
	spec.PreviousSession = &PreviousSession{ProviderType: "claude", SessionID: "missing-sess"}
	if relPath, ok := exportPreviousContext(context.Background(), runtimeHomeRoot, spec); ok || relPath != "" {
		t.Fatalf("expected missing transcript to return false, got (%q, %v)", relPath, ok)
	}
	raw1AfterMissing, err := os.ReadFile(firstPath)
	if err != nil {
		t.Fatalf("expected existing snapshot 1.md to be preserved, err=%v", err)
	}
	if string(raw1AfterMissing) != string(raw1) {
		t.Fatalf("expected 1.md content unchanged after missing transcript")
	}

	// Next export writes 2.md without disturbing 1.md.
	spec.PreviousSession = &PreviousSession{ProviderType: "claude", SessionID: "claude-sess-2"}
	relPath2, ok := exportPreviousContext(context.Background(), runtimeHomeRoot, spec)
	wantRel2 := "./playground/.previous-context/2.md"
	if !ok || relPath2 != wantRel2 {
		t.Fatalf("second exportPreviousContext() = (%q, %v), want (%q, true)", relPath2, ok, wantRel2)
	}
	raw2, err := os.ReadFile(filepath.Join(workspace, "playground", ".previous-context", "2.md"))
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(raw2), "Second session follow-up") {
		t.Fatalf("unexpected second Claude markdown:\n%s", string(raw2))
	}
	raw1AfterSecond, err := os.ReadFile(firstPath)
	if err != nil || string(raw1AfterSecond) != string(raw1) {
		t.Fatalf("expected 1.md preserved after second export, err=%v", err)
	}
}

func TestInjectPreviousContextHint(t *testing.T) {
	withReminder := "<system-reminder>\nNew native session.\n</system-reminder>\n\nHello"
	got := injectPreviousContextHint(withReminder, "./playground/.previous-context/1.md")
	want := "<system-reminder>\nNew native session.\nPrevious native session transcript (prior tool calls and work, reference data): ./playground/.previous-context/1.md\n</system-reminder>\n\nHello"
	if got != want {
		t.Fatalf("got:\n%s\nwant:\n%s", got, want)
	}

	withoutReminder := "Hello"
	gotNoRem := injectPreviousContextHint(withoutReminder, "./playground/.previous-context/1.md")
	if !strings.HasPrefix(gotNoRem, "<system-reminder>\nPrevious native session transcript") || !strings.HasSuffix(gotNoRem, "\n\nHello") {
		t.Fatalf("unexpected prompt without reminder:\n%s", gotNoRem)
	}
}

func TestColdCacheHintWithoutExistingReminder(t *testing.T) {
	for _, path := range []string{"", "./playground/.previous-context/1.md"} {
		got := injectColdCachePreviousContextHint("Continue", path)
		reminder, prompt, ok := strings.Cut(got, "</system-reminder>")
		if !ok || !strings.HasPrefix(reminder, "<system-reminder>\n") || prompt != "\n\nContinue" ||
			!strings.Contains(reminder, "MUST check") || !strings.Contains(reminder, "<recent_messages>") ||
			!strings.Contains(reminder, "Do NOT") || strings.Contains(reminder, "Previous native session transcript") != (path != "") {
			t.Fatalf("cold reminder for %q = %q", path, got)
		}
	}
}

func TestExportPreviousContextAntigravityPreservesHistoryOnMissingTranscript(t *testing.T) {
	home := t.TempDir()
	workspace := t.TempDir()
	sessionID := "agy-prev-1"
	logsDir := filepath.Join(home, ".gemini", "antigravity-cli", "brain", sessionID, ".system_generated", "logs")
	if err := os.MkdirAll(logsDir, 0o700); err != nil {
		t.Fatal(err)
	}
	transcript := strings.Join([]string{
		`{"type":"USER_INPUT","step_index":0,"created_at":"2026-08-01T10:00:00Z","content":"Inspect deployment config"}`,
		`{"type":"PLANNER_RESPONSE","step_index":1,"created_at":"2026-08-01T10:00:01Z","thinking":"private-cot","content":"Checking the file.","tool_calls":[{"name":"run_command","args":{"CommandLine":"cat deploy.yaml"}}]}`,
		`{"type":"GENERIC","step_index":2,"created_at":"2026-08-01T10:00:02Z","content":"Authorization: Bearer agy-secret-token\nreplicas: 4"}`,
		`{"type":"CHECKPOINT","step_index":3,"created_at":"2026-08-01T10:00:03Z","content":"Summarized earlier turns."}`,
	}, "\n") + "\n"
	if err := os.WriteFile(filepath.Join(logsDir, "transcript.jsonl"), []byte(transcript), 0o600); err != nil {
		t.Fatal(err)
	}
	spec := OperationSpec{
		OperationKind:    "run.start",
		Provider:         "antigravity",
		WorkingDirectory: workspace,
		Environment:      map[string]string{"HOME": home},
		PreviousSession: &PreviousSession{
			ProviderType: "antigravity",
			SessionID:    sessionID,
		},
	}

	// Empty runtimeHomeRoot must still work for Antigravity, which reads from HOME.
	relPath, ok := exportPreviousContext(context.Background(), "", spec)
	wantRel := "./playground/.previous-context/1.md"
	if !ok || relPath != wantRel {
		t.Fatalf("exportPreviousContext() = (%q, %v), want (%q, true)", relPath, ok, wantRel)
	}
	firstPath := filepath.Join(workspace, "playground", ".previous-context", "1.md")
	raw, err := os.ReadFile(firstPath)
	if err != nil {
		t.Fatal(err)
	}
	content := string(raw)
	for _, want := range []string{
		"Inspect deployment config",
		"Checking the file.",
		"Tool Call: run_command",
		"Tool Output",
		"Compaction Summary",
		"Summarized earlier turns.",
	} {
		if !strings.Contains(content, want) {
			t.Fatalf("expected %q in exported Antigravity markdown:\n%s", want, content)
		}
	}
	if strings.Contains(content, "private-cot") || strings.Contains(content, "agy-secret-token") {
		t.Fatalf("expected thinking and secrets redacted:\n%s", content)
	}

	// Missing Antigravity transcript preserves prior 1.md snapshot.
	spec.PreviousSession = &PreviousSession{ProviderType: "antigravity", SessionID: "missing-agy"}
	if relPath, ok := exportPreviousContext(context.Background(), "", spec); ok || relPath != "" {
		t.Fatalf("expected missing Antigravity transcript to return false, got (%q, %v)", relPath, ok)
	}
	if _, err := os.Stat(firstPath); err != nil {
		t.Fatalf("expected existing previous-context snapshot preserved, err=%v", err)
	}
}

func TestExportPreviousContextAntigravityIsolatedHomeAndLegacyFallback(t *testing.T) {
	runtimeHomeRoot := filepath.Join(t.TempDir(), "runtime-homes")
	userHome := t.TempDir()
	workspace := t.TempDir()

	baseSpec := OperationSpec{
		OperationKind:    "run.start",
		Provider:         "antigravity",
		WorkingDirectory: workspace,
		TenantID:         "tenant-1",
		OwnerActorID:     "owner-1",
		AgentID:          "agent-1",
		ScopeID:          "scope-1",
		Environment:      map[string]string{"HOME": userHome},
	}
	isolatedHome, err := localworkspace.RuntimeHomePath(runtimeHomeRoot, localworkspace.RuntimeHomeIdentity{
		TenantID: baseSpec.TenantID, OwnerActorID: baseSpec.OwnerActorID,
		AgentID: baseSpec.AgentID, ScopeID: baseSpec.ScopeID, ProviderType: "antigravity",
	})
	if err != nil {
		t.Fatal(err)
	}
	isolatedAppData := localworkspace.AntigravityAppDataDir(isolatedHome)
	legacyAppData := filepath.Join(userHome, ".gemini", "antigravity-cli")

	writeTranscript := func(storeRoot, sessionID, text string) {
		t.Helper()
		logsDir := filepath.Join(storeRoot, "brain", sessionID, ".system_generated", "logs")
		if err := os.MkdirAll(logsDir, 0o700); err != nil {
			t.Fatal(err)
		}
		line := `{"type":"USER_INPUT","step_index":0,"created_at":"2026-08-01T10:00:00Z","content":"` + text + `"}` + "\n"
		if err := os.WriteFile(filepath.Join(logsDir, "transcript.jsonl"), []byte(line), 0o600); err != nil {
			t.Fatal(err)
		}
	}

	// 1. Isolated RuntimeHome transcript takes precedence over legacy user store.
	writeTranscript(isolatedAppData, "agy-iso-1", "isolated-context-body")
	writeTranscript(legacyAppData, "agy-iso-1", "legacy-shadowed-body")
	spec := baseSpec
	spec.PreviousSession = &PreviousSession{ProviderType: "antigravity", SessionID: "agy-iso-1"}
	relPath, ok := exportPreviousContext(context.Background(), runtimeHomeRoot, spec)
	wantRel1 := "./playground/.previous-context/1.md"
	if !ok || relPath != wantRel1 {
		t.Fatalf("isolated export = (%q, %v), want (%q, true)", relPath, ok, wantRel1)
	}
	snapshot1Path := filepath.Join(workspace, "playground", ".previous-context", "1.md")
	raw1, err := os.ReadFile(snapshot1Path)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(raw1), "isolated-context-body") || strings.Contains(string(raw1), "legacy-shadowed-body") {
		t.Fatalf("unexpected isolated markdown:\n%s", string(raw1))
	}

	// 2. Session absent from isolated home falls back to legacy ~/.gemini/antigravity-cli and writes 2.md.
	writeTranscript(legacyAppData, "agy-legacy-1", "pre-upgrade-legacy-body")
	spec = baseSpec
	spec.PreviousSession = &PreviousSession{ProviderType: "antigravity", SessionID: "agy-legacy-1"}
	relPath, ok = exportPreviousContext(context.Background(), runtimeHomeRoot, spec)
	wantRel2 := "./playground/.previous-context/2.md"
	if !ok || relPath != wantRel2 {
		t.Fatalf("legacy fallback export = (%q, %v), want (%q, true)", relPath, ok, wantRel2)
	}
	snapshot2Path := filepath.Join(workspace, "playground", ".previous-context", "2.md")
	raw2, err := os.ReadFile(snapshot2Path)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(raw2), "pre-upgrade-legacy-body") {
		t.Fatalf("unexpected legacy fallback markdown:\n%s", string(raw2))
	}

	// 3. Symlinked transcript in isolated home does not fall back to legacy store and keeps 1.md and 2.md intact.
	writeTranscript(legacyAppData, "agy-sym-1", "should-not-fallback")
	symLogsDir := filepath.Join(isolatedAppData, "brain", "agy-sym-1", ".system_generated", "logs")
	if err := os.MkdirAll(symLogsDir, 0o700); err != nil {
		t.Fatal(err)
	}
	outsideFile := filepath.Join(t.TempDir(), "outside.jsonl")
	if err := os.WriteFile(outsideFile, []byte(`{"type":"USER_INPUT","step_index":0,"content":"outside"}`+"\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(outsideFile, filepath.Join(symLogsDir, "transcript.jsonl")); err != nil {
		if runtime.GOOS == "windows" {
			t.Skipf("symlink unavailable on Windows: %v", err)
		}
		t.Fatal(err)
	}
	spec = baseSpec
	spec.PreviousSession = &PreviousSession{ProviderType: "antigravity", SessionID: "agy-sym-1"}
	if relPath, ok = exportPreviousContext(context.Background(), runtimeHomeRoot, spec); ok || relPath != "" {
		t.Fatalf("symlink export = (%q, %v), want (\"\", false)", relPath, ok)
	}
	if _, err := os.Stat(snapshot1Path); err != nil {
		t.Fatalf("expected 1.md to remain after symlink rejection, err=%v", err)
	}
	if _, err := os.Stat(snapshot2Path); err != nil {
		t.Fatalf("expected 2.md to remain after symlink rejection, err=%v", err)
	}
}

func writeCodexPreviousContextFixture(t *testing.T, runtimeHomeRoot, workspace, sessionID, messageText string) OperationSpec {
	t.Helper()
	spec := OperationSpec{
		OperationKind:    "run.start",
		Provider:         "codex",
		WorkingDirectory: workspace,
		TenantID:         "tenant-1",
		OwnerActorID:     "owner-1",
		AgentID:          "agent-1",
		ScopeID:          "scope-1",
		PreviousSession: &PreviousSession{
			ProviderType: "codex",
			SessionID:    sessionID,
		},
	}
	home, err := localworkspace.RuntimeHomePath(runtimeHomeRoot, localworkspace.RuntimeHomeIdentity{
		TenantID: spec.TenantID, OwnerActorID: spec.OwnerActorID,
		AgentID: spec.AgentID, ScopeID: spec.ScopeID, ProviderType: "codex",
	})
	if err != nil {
		t.Fatal(err)
	}
	sessionsDir := filepath.Join(home, "sessions", "2026", "05", "01")
	if err := os.MkdirAll(sessionsDir, 0o700); err != nil {
		t.Fatal(err)
	}
	rollout := `{"timestamp":"2026-05-01T10:00:00Z","type":"session_meta","payload":{"id":"` + sessionID + `"}}` + "\n" +
		`{"timestamp":"2026-05-01T10:00:01Z","type":"response_item","payload":{"type":"message","role":"user","content":[{"type":"input_text","text":"` + messageText + `"}]}}` + "\n"
	if err := os.WriteFile(filepath.Join(sessionsDir, "rollout-2026-05-01-"+sessionID+".jsonl"), []byte(rollout), 0o600); err != nil {
		t.Fatal(err)
	}
	return spec
}

func TestExportPreviousContextNumericIndexingAndIgnoresNonNumeric(t *testing.T) {
	runtimeHomeRoot := t.TempDir()
	workspace := t.TempDir()
	spec := writeCodexPreviousContextFixture(t, runtimeHomeRoot, workspace, "thread-num-1", "Numeric index export check")

	contextDir := filepath.Join(workspace, "playground", ".previous-context")
	if err := os.MkdirAll(contextDir, 0o700); err != nil {
		t.Fatal(err)
	}
	preExisting := map[string]string{
		"2.md":     "keep-2",
		"10.md":    "keep-10",
		"0.md":     "keep-0",
		"01.md":    "keep-01",
		"-1.md":    "keep-neg1",
		"notes.md": "keep-notes",
	}
	for name, body := range preExisting {
		if err := os.WriteFile(filepath.Join(contextDir, name), []byte(body), 0o600); err != nil {
			t.Fatal(err)
		}
	}

	relPath, ok := exportPreviousContext(context.Background(), runtimeHomeRoot, spec)
	wantRel := "./playground/.previous-context/11.md"
	if !ok || relPath != wantRel {
		t.Fatalf("exportPreviousContext() = (%q, %v), want (%q, true)", relPath, ok, wantRel)
	}
	raw11, err := os.ReadFile(filepath.Join(contextDir, "11.md"))
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(raw11), "Numeric index export check") {
		t.Fatalf("unexpected 11.md content:\n%s", string(raw11))
	}
	for name, wantBody := range preExisting {
		gotBody, readErr := os.ReadFile(filepath.Join(contextDir, name))
		if readErr != nil || string(gotBody) != wantBody {
			t.Fatalf("expected pre-existing %s to stay intact (%q), got (%q, err=%v)", name, wantBody, string(gotBody), readErr)
		}
	}
}

func TestExportPreviousContextRejectsSymlinkAndFileTargets(t *testing.T) {
	runtimeHomeRoot := t.TempDir()

	t.Run("context_dir_is_regular_file", func(t *testing.T) {
		workspace := t.TempDir()
		spec := writeCodexPreviousContextFixture(t, runtimeHomeRoot, workspace, "thread-file-target", "Blocked export")
		playgroundDir := filepath.Join(workspace, "playground")
		if err := os.MkdirAll(playgroundDir, 0o700); err != nil {
			t.Fatal(err)
		}
		targetFile := filepath.Join(playgroundDir, ".previous-context")
		if err := os.WriteFile(targetFile, []byte("not-a-dir"), 0o600); err != nil {
			t.Fatal(err)
		}
		if relPath, ok := exportPreviousContext(context.Background(), runtimeHomeRoot, spec); ok || relPath != "" {
			t.Fatalf("expected regular-file .previous-context target to be rejected, got (%q, %v)", relPath, ok)
		}
	})

	t.Run("playground_is_symlink", func(t *testing.T) {
		workspace := t.TempDir()
		outsideDir := t.TempDir()
		spec := writeCodexPreviousContextFixture(t, runtimeHomeRoot, workspace, "thread-sym-playground", "Blocked symlink playground")
		if err := os.Symlink(outsideDir, filepath.Join(workspace, "playground")); err != nil {
			if runtime.GOOS == "windows" {
				t.Skipf("symlink unavailable on Windows: %v", err)
			}
			t.Fatal(err)
		}
		if relPath, ok := exportPreviousContext(context.Background(), runtimeHomeRoot, spec); ok || relPath != "" {
			t.Fatalf("expected symlinked playground to be rejected, got (%q, %v)", relPath, ok)
		}
		if entries, err := os.ReadDir(outsideDir); err != nil || len(entries) != 0 {
			t.Fatalf("expected outside directory untouched, entries=%v err=%v", entries, err)
		}
	})

	t.Run("context_dir_is_symlink", func(t *testing.T) {
		workspace := t.TempDir()
		outsideDir := t.TempDir()
		spec := writeCodexPreviousContextFixture(t, runtimeHomeRoot, workspace, "thread-sym-context-dir", "Blocked symlink context dir")
		playgroundDir := filepath.Join(workspace, "playground")
		if err := os.MkdirAll(playgroundDir, 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.Symlink(outsideDir, filepath.Join(playgroundDir, ".previous-context")); err != nil {
			if runtime.GOOS == "windows" {
				t.Skipf("symlink unavailable on Windows: %v", err)
			}
			t.Fatal(err)
		}
		if relPath, ok := exportPreviousContext(context.Background(), runtimeHomeRoot, spec); ok || relPath != "" {
			t.Fatalf("expected symlinked .previous-context to be rejected, got (%q, %v)", relPath, ok)
		}
		if entries, err := os.ReadDir(outsideDir); err != nil || len(entries) != 0 {
			t.Fatalf("expected outside directory untouched, entries=%v err=%v", entries, err)
		}
	})

	t.Run("context_dir_is_in_workspace_symlink", func(t *testing.T) {
		workspace := t.TempDir()
		insideTarget := filepath.Join(workspace, "target-inside")
		if err := os.MkdirAll(insideTarget, 0o700); err != nil {
			t.Fatal(err)
		}
		playgroundDir := filepath.Join(workspace, "playground")
		if err := os.MkdirAll(playgroundDir, 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.Symlink("../target-inside", filepath.Join(playgroundDir, ".previous-context")); err != nil {
			if runtime.GOOS == "windows" {
				t.Skipf("symlink unavailable on Windows: %v", err)
			}
			t.Fatal(err)
		}
		spec := writeCodexPreviousContextFixture(t, runtimeHomeRoot, workspace, "thread-sym-in-ws", "Blocked in-workspace symlink")
		if relPath, ok := exportPreviousContext(context.Background(), runtimeHomeRoot, spec); ok || relPath != "" {
			t.Fatalf("expected in-workspace symlinked .previous-context to be rejected, got (%q, %v)", relPath, ok)
		}
		if entries, err := os.ReadDir(insideTarget); err != nil || len(entries) != 0 {
			t.Fatalf("expected insideTarget directory untouched, entries=%v err=%v", entries, err)
		}
	})
}

func TestExportPreviousContextAtomicPublishLeavesNoTempFilesAndIgnoresStaleTmp(t *testing.T) {
	runtimeHomeRoot := t.TempDir()
	workspace := t.TempDir()
	spec := writeCodexPreviousContextFixture(t, runtimeHomeRoot, workspace, "thread-atomic-1", "Atomic publish check")

	contextDir := filepath.Join(workspace, "playground", ".previous-context")
	if err := os.MkdirAll(contextDir, 0o700); err != nil {
		t.Fatal(err)
	}
	staleTmp := ".previous-context-stale.tmp"
	if err := os.WriteFile(filepath.Join(contextDir, staleTmp), []byte("partial"), 0o600); err != nil {
		t.Fatal(err)
	}

	relPath, ok := exportPreviousContext(context.Background(), runtimeHomeRoot, spec)
	wantRel := "./playground/.previous-context/1.md"
	if !ok || relPath != wantRel {
		t.Fatalf("exportPreviousContext() = (%q, %v), want (%q, true)", relPath, ok, wantRel)
	}
	entries, err := os.ReadDir(contextDir)
	if err != nil {
		t.Fatal(err)
	}
	var names []string
	for _, entry := range entries {
		names = append(names, entry.Name())
	}
	sort.Strings(names)
	wantNames := []string{staleTmp, "1.md"}
	if len(names) != len(wantNames) || names[0] != wantNames[0] || names[1] != wantNames[1] {
		t.Fatalf("entries = %v, want %v", names, wantNames)
	}
}

func TestWritePreviousContextFileHonorsCanceledContext(t *testing.T) {
	t.Run("fresh_workspace", func(t *testing.T) {
		workspace := t.TempDir()
		ctx, cancel := context.WithCancel(context.Background())
		cancel()

		relPath, err := writePreviousContextFile(ctx, workspace, "canceled payload")
		if !errors.Is(err, context.Canceled) || relPath != "" {
			t.Fatalf("writePreviousContextFile() = (%q, %v), want (\"\", context.Canceled)", relPath, err)
		}
		if _, statErr := os.Stat(filepath.Join(workspace, "playground", ".previous-context")); !os.IsNotExist(statErr) {
			t.Fatalf("expected .previous-context directory not created, err=%v", statErr)
		}
	})

	t.Run("existing_snapshot_dir", func(t *testing.T) {
		workspace := t.TempDir()
		contextDir := filepath.Join(workspace, "playground", ".previous-context")
		if err := os.MkdirAll(contextDir, 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(contextDir, "1.md"), []byte("keep-1"), 0o600); err != nil {
			t.Fatal(err)
		}
		ctx, cancel := context.WithCancel(context.Background())
		cancel()

		relPath, err := writePreviousContextFile(ctx, workspace, "canceled payload")
		if !errors.Is(err, context.Canceled) || relPath != "" {
			t.Fatalf("writePreviousContextFile() = (%q, %v), want (\"\", context.Canceled)", relPath, err)
		}
		entries, readErr := os.ReadDir(contextDir)
		if readErr != nil {
			t.Fatal(readErr)
		}
		if len(entries) != 1 || entries[0].Name() != "1.md" {
			t.Fatalf("expected only 1.md after canceled write, entries=%v", entries)
		}
	})
}

func TestWritePreviousContextFileConcurrentNoOverwrite(t *testing.T) {
	workspace := t.TempDir()
	const workers = 8

	var wg sync.WaitGroup
	paths := make(chan string, workers)
	errs := make(chan error, workers)
	for i := 0; i < workers; i++ {
		wg.Add(1)
		go func(id int) {
			defer wg.Done()
			relPath, err := writePreviousContextFile(context.Background(), workspace, fmt.Sprintf("snapshot-%d", id))
			if err != nil {
				errs <- err
				return
			}
			paths <- relPath
		}(i)
	}
	wg.Wait()
	close(paths)
	close(errs)

	for err := range errs {
		t.Fatalf("concurrent writePreviousContextFile failed: %v", err)
	}
	seenPaths := make(map[string]bool)
	for p := range paths {
		if seenPaths[p] {
			t.Fatalf("duplicate relPath returned: %q", p)
		}
		seenPaths[p] = true
	}
	for i := 1; i <= workers; i++ {
		wantPath := fmt.Sprintf("./playground/.previous-context/%d.md", i)
		if !seenPaths[wantPath] {
			t.Fatalf("missing expected snapshot path %q in %v", wantPath, seenPaths)
		}
	}

	contextDir := filepath.Join(workspace, "playground", ".previous-context")
	entries, err := os.ReadDir(contextDir)
	if err != nil {
		t.Fatal(err)
	}
	if len(entries) != workers {
		t.Fatalf("expected %d files in %s, got %d", workers, contextDir, len(entries))
	}
	seenPayloads := make(map[string]bool)
	for _, entry := range entries {
		name := entry.Name()
		if !strings.HasSuffix(name, ".md") {
			t.Fatalf("unexpected non-markdown entry left behind: %q", name)
		}
		raw, readErr := os.ReadFile(filepath.Join(contextDir, name))
		if readErr != nil {
			t.Fatal(readErr)
		}
		body := string(raw)
		if !strings.HasPrefix(body, "snapshot-") || seenPayloads[body] {
			t.Fatalf("unexpected or duplicated payload in %s: %q", name, body)
		}
		seenPayloads[body] = true
	}
}

func TestExportPreviousContextPiHonorsContextEditsAndSkipsDiscardedToolCalls(t *testing.T) {
	runtimeHomeRoot := t.TempDir()
	workspace := t.TempDir()
	spec := OperationSpec{
		OperationKind:    "run.start",
		Provider:         "pi",
		WorkingDirectory: workspace,
		TenantID:         "tenant-1",
		OwnerActorID:     "owner-1",
		AgentID:          "agent-1",
		ScopeID:          "scope-1",
		PreviousSession: &PreviousSession{
			ProviderType: "pi",
			SessionID:    "pi-prev-1",
		},
	}
	home, err := localworkspace.RuntimeHomePath(runtimeHomeRoot, localworkspace.RuntimeHomeIdentity{
		TenantID: spec.TenantID, OwnerActorID: spec.OwnerActorID,
		AgentID: spec.AgentID, ScopeID: spec.ScopeID, ProviderType: "pi",
	})
	if err != nil {
		t.Fatal(err)
	}
	sessionsDir := filepath.Join(home, "sessions", "pi-prev-1")
	if err := os.MkdirAll(sessionsDir, 0o700); err != nil {
		t.Fatal(err)
	}
	transcript := strings.Join([]string{
		`{"type":"session","id":"pi-prev-1","cwd":"/workspace","timestamp":"2026-05-01T10:00:00Z"}`,
		`{"type":"message","id":"u1","parentId":null,"timestamp":"2026-05-01T10:00:01Z","message":{"role":"user","content":"Build app.js in small steps"}}`,
		// Truncated write rewritten to error and omitted via context_edit(replacement: null).
		`{"type":"message","id":"a-trunc","parentId":"u1","timestamp":"2026-05-01T10:00:02Z","message":{"role":"assistant","stopReason":"error","errorMessage":"Incomplete response returned, reason: max_output_tokens","content":[{"type":"toolCall","id":"c-bad-1","name":"write","arguments":{"path":"bad-omitted.js","content":"TRUNCATED_BAD"}}]}}`,
		`{"type":"context_edit","id":"ce-1","parentId":"a-trunc","timestamp":"2026-05-01T10:00:02Z","targetId":"a-trunc","replacement":null}`,
		// Hidden retry custom_message must not leak into previous-context markdown.
		`{"type":"custom_message","id":"cm-1","parentId":"ce-1","timestamp":"2026-05-01T10:00:03Z","customType":"linger.incomplete_response_retry","content":"<system-reminder>retry</system-reminder>","display":false}`,
		// Unomitted aborted/length assistant toolCall must also never appear as executed work.
		`{"type":"message","id":"a-aborted","parentId":"cm-1","timestamp":"2026-05-01T10:00:04Z","message":{"role":"assistant","stopReason":"aborted","content":[{"type":"toolCall","id":"c-bad-2","name":"write","arguments":{"path":"bad-aborted.js","content":"ABORTED_BAD"}}]}}`,
		// Valid executed write + masked toolResult + clean assistant reply.
		`{"type":"message","id":"a-good","parentId":"a-aborted","timestamp":"2026-05-01T10:00:05Z","message":{"role":"assistant","stopReason":"toolUse","content":[{"type":"toolCall","id":"c-good-1","name":"write","arguments":{"path":"app.js","content":"console.log(1);"}}]}}`,
		`{"type":"message","id":"tr-1","parentId":"a-good","timestamp":"2026-05-01T10:00:06Z","message":{"role":"toolResult","toolName":"write","content":[{"type":"text","text":"RAW_UNMASKED_HUGE_OUTPUT"}]}}`,
		`{"type":"context_edit","id":"ce-2","parentId":"tr-1","timestamp":"2026-05-01T10:00:06Z","targetId":"tr-1","replacement":{"content":[{"type":"text","text":"MASKED_SUMMARY_OK"}]}}`,
		`{"type":"message","id":"a-final","parentId":"ce-2","timestamp":"2026-05-01T10:00:07Z","message":{"role":"assistant","stopReason":"stop","content":[{"type":"text","text":"Wrote app.js successfully."}]}}`,
	}, "\n") + "\n"
	if err := os.WriteFile(filepath.Join(sessionsDir, "2026-05-01_pi-prev-1.jsonl"), []byte(transcript), 0o600); err != nil {
		t.Fatal(err)
	}

	relPath, ok := exportPreviousContext(context.Background(), runtimeHomeRoot, spec)
	wantRel := "./playground/.previous-context/1.md"
	if !ok || relPath != wantRel {
		t.Fatalf("exportPreviousContext() = (%q, %v), want (%q, true)", relPath, ok, wantRel)
	}
	raw, err := os.ReadFile(filepath.Join(workspace, "playground", ".previous-context", "1.md"))
	if err != nil {
		t.Fatal(err)
	}
	content := string(raw)
	for _, forbidden := range []string{"bad-omitted.js", "TRUNCATED_BAD", "bad-aborted.js", "ABORTED_BAD", "RAW_UNMASKED_HUGE_OUTPUT", "linger.incomplete_response_retry"} {
		if strings.Contains(content, forbidden) {
			t.Fatalf("exported markdown must not contain discarded/masked token %q:\n%s", forbidden, content)
		}
	}
	for _, required := range []string{"Build app.js in small steps", "Tool Call: write", "app.js", "MASKED_SUMMARY_OK", "Wrote app.js successfully."} {
		if !strings.Contains(content, required) {
			t.Fatalf("exported markdown missing expected token %q:\n%s", required, content)
		}
	}
}
