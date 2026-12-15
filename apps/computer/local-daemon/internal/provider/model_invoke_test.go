package provider

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider/native"
)

func TestModelInvokeTimeoutAllowsWikiRefreshDeadline(t *testing.T) {
	if got := modelInvokeTimeout(4 * time.Hour); got != 4*time.Hour {
		t.Fatalf("four-hour invocation was shortened to %s", got)
	}
	if got := modelInvokeTimeout(0); got != 10*time.Minute {
		t.Fatalf("default timeout changed to %s", got)
	}
}

func argValue(args []string, name string) string {
	for index, arg := range args {
		if arg == name && index+1 < len(args) {
			return args[index+1]
		}
	}
	return ""
}

func disabledFeatures(args []string) []string {
	var features []string
	for index, arg := range args {
		if (arg == "-c" || arg == "--config") && index+1 < len(args) {
			if name, ok := strings.CutPrefix(args[index+1], "features."); ok {
				if feature, isFalse := strings.CutSuffix(name, "=false"); isFalse {
					features = append(features, feature)
				}
			}
		}
	}
	return features
}

func TestCodexModelInvokeArgsPinEffortIsolationAndNoPrompt(t *testing.T) {
	args := codexModelInvokeArgs(ModelInvokeStructured, "low", "", "/tmp/call/work", "/tmp/call/schema.json", "/tmp/call/last.txt")
	if args[0] != "exec" || !slices.Contains(args, "--skip-git-repo-check") || !slices.Contains(args, "--ephemeral") ||
		!slices.Contains(args, "--ignore-rules") || argValue(args, "--sandbox") != "read-only" ||
		argValue(args, "--color") != "never" || argValue(args, "-C") != "/tmp/call/work" ||
		argValue(args, "--output-schema") != "/tmp/call/schema.json" || argValue(args, "-o") != "/tmp/call/last.txt" ||
		!slices.Contains(args, "--json") {
		t.Fatalf("args = %q", args)
	}
	if !slices.Contains(args, `model_reasoning_effort="low"`) || !slices.Contains(args, `web_search="disabled"`) ||
		!slices.Contains(args, "skills.include_instructions=false") {
		t.Fatalf("args lack effort, web search or Skill list override: %q", args)
	}
	if slices.Contains(args, "--disable") {
		t.Fatalf("codex exec must disable features via -c overrides rather than --disable: %q", args)
	}
	want := []string{
		"shell_tool", "unified_exec", "code_mode_host", "goals",
		"browser_use", "browser_use_external", "browser_use_full_cdp_access",
		"computer_use", "in_app_browser", "apps", "plugins", "hooks",
		"image_generation", "view_image", "tool_suggest", "skill_search", "sleep_tool",
		"multi_agent", "multi_agent_v2",
	}
	if got := disabledFeatures(args); !slices.Equal(got, want) {
		t.Fatalf("disabled features = %q", got)
	}
	if !slices.Contains(args, "agents.enabled=false") {
		t.Fatalf("sub-agents stay on: %q", args)
	}
	// Every option takes its value; nothing is left over as a PROMPT argument.
	if last := args[len(args)-1]; last != "/tmp/call/last.txt" {
		t.Fatalf("argv ends with %q", last)
	}

	text := codexModelInvokeArgs(ModelInvokeText, "high", "gpt-account-default", "/w", "", "/l")
	if slices.Contains(text, "--output-schema") || !slices.Contains(text, `model_reasoning_effort="high"`) ||
		argValue(text, "-m") != "gpt-account-default" || slices.Contains(args, "-m") {
		t.Fatalf("text args = %q", text)
	}

	workspace := codexModelInvokeArgs(ModelInvokeWorkspace, "medium", "", "/w", "", "/l")
	if argValue(workspace, "--sandbox") != "workspace-write" {
		t.Fatalf("workspace args = %q", workspace)
	}
	if slices.Contains(workspace, "--disable") {
		t.Fatalf("workspace mode passed --disable: %q", workspace)
	}
	// Workspace mode keeps only the code-mode host, which carries apply_patch;
	// a shell could read any file the user can.
	if got := disabledFeatures(workspace); !slices.Equal(got, slices.DeleteFunc(slices.Clone(want), func(f string) bool { return f == "code_mode_host" })) {
		t.Fatalf("workspace disabled features = %q", got)
	}
	for _, setting := range []string{"sandbox_workspace_write.exclude_slash_tmp=true", "sandbox_workspace_write.exclude_tmpdir_env_var=true"} {
		if !slices.Contains(workspace, setting) || slices.Contains(text, setting) {
			t.Fatalf("workspace writable roots are not confined: %q", workspace)
		}
	}
}

func TestCodexModelInvokeAvoidsUnknownDisableFlagsOnOlderCodex(t *testing.T) {
	// Codex 0.150.1 rejects unknown --disable names (such as sleep_tool) at
	// startup while ignoring unknown -c features.<name>=false overrides.
	fixture := newCodexInvokeFixture(t, func(_ context.Context, command *exec.Cmd) error {
		for index, arg := range command.Args {
			if arg == "--disable" && index+1 < len(command.Args) && command.Args[index+1] == "sleep_tool" {
				_, _ = io.WriteString(command.Stderr, "Error: Unknown feature flag: sleep_tool\n")
				return errors.New("exit status 1")
			}
		}
		return os.WriteFile(argValue(command.Args, "-o"), []byte(`{"answer":"ok"}`), 0o600)
	})
	lookup := fixture.invoker.Lookup
	fixture.invoker.Lookup = func(ctx context.Context, runtimeType string) (ModelInvokeRuntime, bool, error) {
		installed, ok, err := lookup(ctx, runtimeType)
		installed.Version = "codex-cli 0.150.1"
		return installed, ok, err
	}
	for _, request := range []ModelInvokeRequest{
		structuredRequest(),
		{RuntimeType: "codex", Mode: ModelInvokeText, ReasoningEffort: "low", Input: "hello", Timeout: time.Minute},
		{RuntimeType: "codex", Mode: ModelInvokeWorkspace, ReasoningEffort: "low", Input: "edit", Timeout: time.Minute},
	} {
		result := fixture.invoker.Invoke(context.Background(), request)
		if result.Outcome != ModelInvokeCompleted {
			t.Fatalf("mode %s on Codex 0.150.1: %+v", request.Mode, result)
		}
	}
}

func TestClaudeModelInvokeArgsDisableToolsAndCustomizations(t *testing.T) {
	schema := json.RawMessage(`{"type":"object"}`)
	args := claudeModelInvokeArgs(ModelInvokeStructured, "low", "claude-sonnet-4-6", schema)
	for _, flag := range []string{"-p", "--safe-mode", "--strict-mcp-config", "--no-session-persistence", "--disable-slash-commands"} {
		if !slices.Contains(args, flag) {
			t.Fatalf("args lack %s: %q", flag, args)
		}
	}
	if argValue(args, "--output-format") != "json" || argValue(args, "--json-schema") != `{"type":"object"}` ||
		argValue(args, "--model") != "claude-sonnet-4-6" ||
		argValue(args, "--effort") != "low" || argValue(args, "--permission-mode") != "dontAsk" {
		t.Fatalf("args = %q", args)
	}
	if index := slices.Index(args, "--tools"); index < 0 || args[index+1] != "" {
		t.Fatalf("tools are not disabled: %q", args)
	}
	if slices.Contains(args, "--restricted") {
		t.Fatalf("structured mode is restricted: %q", args)
	}

	text := claudeModelInvokeArgs(ModelInvokeText, "medium", "", nil)
	if slices.Contains(text, "--json-schema") || slices.Contains(text, "--model") || argValue(text, "--effort") != "medium" {
		t.Fatalf("text args = %q", text)
	}

	workspace := claudeModelInvokeArgs(ModelInvokeWorkspace, "high", "", nil)
	if argValue(workspace, "--tools") != "Read,Write,Edit,Glob,Grep" || !slices.Contains(workspace, "--restricted") ||
		argValue(workspace, "--permission-mode") != "acceptEdits" {
		t.Fatalf("workspace args = %q", workspace)
	}

	noneArgs := claudeModelInvokeArgs(ModelInvokeText, "none", "", nil)
	if slices.Contains(noneArgs, "--effort") || argValue(noneArgs, "--thinking") != "disabled" {
		t.Fatalf("none args = %q; want --thinking disabled without --effort", noneArgs)
	}

	emptyArgs := claudeModelInvokeArgs(ModelInvokeText, "", "", nil)
	if slices.Contains(emptyArgs, "--effort") || slices.Contains(emptyArgs, "--thinking") {
		t.Fatalf("empty effort args = %q; want neither --effort nor --thinking", emptyArgs)
	}

	codexEmpty := codexModelInvokeArgs(ModelInvokeText, "", "", "/w", "", "/l")
	for _, arg := range codexEmpty {
		if strings.HasPrefix(arg, "model_reasoning_effort=") {
			t.Fatalf("codex empty effort included reasoning override: %q", codexEmpty)
		}
	}
}

type codexInvokeFixture struct {
	source  string
	base    string
	invoker ModelInvoker
}

func newCodexInvokeFixture(t *testing.T, run func(ctx context.Context, command *exec.Cmd) error) codexInvokeFixture {
	t.Helper()
	source := t.TempDir()
	if err := os.WriteFile(filepath.Join(source, "config.toml"), []byte("model = \"fixture-model\"\n[mcp_servers.secret]\ncommand = \"secret\"\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(source, "auth.json"), []byte(`{}`), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(source, "AGENTS.md"), []byte("private"), 0o600); err != nil {
		t.Fatal(err)
	}
	base := filepath.Join(t.TempDir(), "operation-tmp")
	return codexInvokeFixture{source: source, base: base, invoker: ModelInvoker{
		TempBase: base,
		Lookup: func(_ context.Context, runtimeType string) (ModelInvokeRuntime, bool, error) {
			if runtimeType != "codex" {
				return ModelInvokeRuntime{}, false, nil
			}
			return ModelInvokeRuntime{
				ExecutablePath: "/fixture/codex", Version: "0.166.0",
				Environment: map[string]string{
					"CODEX_HOME": source, "HOME": t.TempDir(), "PATH": "/usr/bin",
					"TEAMHUB_CLI_TOKEN": "secret", "LINGER_RUNNER_TOKEN": "secret",
				},
			}, true, nil
		},
		Run: run,
	}}
}

func environmentMap(command *exec.Cmd) map[string]string {
	result := make(map[string]string)
	for _, entry := range command.Env {
		if key, value, ok := strings.Cut(entry, "="); ok {
			result[key] = value
		}
	}
	return result
}

func structuredRequest() ModelInvokeRequest {
	return ModelInvokeRequest{
		RuntimeType: "codex", Mode: ModelInvokeStructured, ReasoningEffort: "low",
		Instructions: "Answer in JSON.", Input: "secret prompt body",
		OutputSchema: json.RawMessage(`{"type":"object","properties":{"answer":{"type":"string"}},"required":["answer"],"additionalProperties":false}`),
		Timeout:      time.Minute,
	}
}

func TestModelInvokerRunsCodexInATemporaryDirectoryWithPromptOnStdin(t *testing.T) {
	var workDir, scratchDir, codexHome string
	fixture := newCodexInvokeFixture(t, func(_ context.Context, command *exec.Cmd) error {
		environment := environmentMap(command)
		workDir, scratchDir, codexHome = command.Dir, environment["TMPDIR"], environment["CODEX_HOME"]
		if filepath.Base(command.Dir) != "model-invoke-work" {
			return fmt.Errorf("cwd = %s", command.Dir)
		}
		for key := range environment {
			if strings.HasPrefix(key, "TEAMHUB_") || strings.HasPrefix(key, "LINGER_") {
				return fmt.Errorf("environment leaks %s", key)
			}
		}
		for _, key := range []string{"TMPDIR", "TMP", "TEMP"} {
			if environment[key] != scratchDir || filepath.Base(scratchDir) != "tmp" {
				return fmt.Errorf("%s = %s", key, environment[key])
			}
		}
		entries, err := os.ReadDir(codexHome)
		if err != nil {
			return err
		}
		if len(entries) != 2 || codexHome == "" || strings.HasPrefix(codexHome, "/fixture") {
			return fmt.Errorf("CODEX_HOME %s has %d entries", codexHome, len(entries))
		}
		prompt, err := io.ReadAll(command.Stdin)
		if err != nil {
			return err
		}
		if string(prompt) != "Answer in JSON.\n\n<input>\nsecret prompt body\n</input>\n" {
			return fmt.Errorf("stdin = %q", prompt)
		}
		for _, arg := range command.Args {
			if strings.Contains(arg, "secret prompt body") {
				return errors.New("prompt is in argv")
			}
		}
		schema, err := os.ReadFile(argValue(command.Args, "--output-schema"))
		if err != nil || !json.Valid(schema) {
			return fmt.Errorf("schema file: %w", err)
		}
		_, _ = io.WriteString(command.Stdout, `{"type":"thread.started"}`+"\n"+
			`{"type":"turn.completed","usage":{"input_tokens":120,"cached_input_tokens":20,"output_tokens":7}}`+"\n")
		return os.WriteFile(argValue(command.Args, "-o"), []byte(`{"answer":"ok"}`), 0o600)
	})
	result := fixture.invoker.Invoke(context.Background(), structuredRequest())
	if result.Outcome != ModelInvokeCompleted || result.Text != `{"answer":"ok"}` || result.Model != "fixture-model" ||
		result.RuntimeVersion != "0.166.0" || result.Usage == nil || *result.Usage != (ModelInvokeUsage{InputTokens: 120, CachedInputTokens: 20, OutputTokens: 7}) {
		t.Fatalf("result = %+v", result)
	}
	if workDir != filepath.Join(fixture.base, "model-invoke-work") {
		t.Fatalf("work dir = %s; want %s", workDir, filepath.Join(fixture.base, "model-invoke-work"))
	}
	if !strings.HasPrefix(scratchDir, fixture.base) {
		t.Fatalf("scratch dir %s is outside the temp base %s", scratchDir, fixture.base)
	}
	if _, err := os.Stat(workDir); err != nil {
		t.Fatalf("shared fixed work dir did not survive the call: %v", err)
	}
	if _, err := os.Stat(filepath.Dir(scratchDir)); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("per-call temporary directory survived the call: %v", err)
	}
	if _, err := os.Stat(filepath.Join(fixture.source, "auth.json")); err != nil {
		t.Fatalf("the source auth.json was removed: %v", err)
	}
}

func TestModelInvokerBoundsTheReply(t *testing.T) {
	fixture := newCodexInvokeFixture(t, func(_ context.Context, command *exec.Cmd) error {
		return os.WriteFile(argValue(command.Args, "-o"), make([]byte, ModelInvokeMaxTextBytes+1), 0o600)
	})
	if result := fixture.invoker.Invoke(context.Background(), structuredRequest()); result.Outcome != ModelInvokeFailed ||
		!strings.Contains(result.Reason, "1 MiB") {
		t.Fatalf("result = %+v", result)
	}
	empty := newCodexInvokeFixture(t, func(context.Context, *exec.Cmd) error { return nil })
	if result := empty.invoker.Invoke(context.Background(), structuredRequest()); result.Outcome != ModelInvokeFailed ||
		result.Reason != "Runtime exited without a reply" {
		t.Fatalf("result = %+v", result)
	}
}

func TestModelInvokerClassifiesFailures(t *testing.T) {
	for _, test := range []struct {
		stderr, event, outcome string
	}{
		{stderr: "Reading prompt from stdin...\nError: Unknown feature flag: sleep_tool\n", outcome: ModelInvokeRuntimeIncompatible},
		{stderr: "error: unexpected argument '--ignore-rules' found\n", outcome: ModelInvokeRuntimeIncompatible},
		{event: `{"type":"turn.failed","error":{"message":"401 Unauthorized: token expired"}}`, outcome: ModelInvokeAuthRequired},
		// A model the account cannot use fails the same way on every attempt,
		// so it is not reported as a transient failure.
		{event: modelNotFoundEvent, outcome: ModelInvokeRuntimeIncompatible},
		{stderr: "Error: stream disconnected before completion\n", outcome: ModelInvokeFailed},
		{event: `{"type":"turn.failed","error":{"message":"context window exceeded","codexErrorInfo":"contextWindowExceeded"}}`, outcome: ModelInvokeContextTooLong},
		{event: `{"type":"turn.failed","error":{"message":"{\"error\":{\"type\":\"exceed_context_size_error\",\"message\":\"request exceeds context\"}}"}}`, outcome: ModelInvokeContextTooLong},
		{event: `{"type":"turn.failed","error":{"message":"400: {\"type\":\"exceed_context_size_error\",\"code\":\"400\",\"message\":\"request exceeds context\"}"}}`, outcome: ModelInvokeContextTooLong},
		{event: `{"type":"turn.failed","error":{"message":"400: {\"type\":\"exceed_context_size_error\",\"code\":400,\"message\":\"request exceeds context\"}"}}`, outcome: ModelInvokeContextTooLong},
		{event: `{"type":"turn.failed","error":{"message":"{\"type\":\"exceed_context_size_error\"}"}}`, outcome: ModelInvokeContextTooLong},
		{event: `{"type":"turn.failed","error":{"message":"{\"error\":{\"code\":\"context_length_exceeded\",\"message\":\"too long\"}}"}}`, outcome: ModelInvokeContextTooLong},
		{event: `{"type":"turn.failed","error":{"message":"upstream unavailable","codexErrorInfo":{"internalServerError":{"httpStatusCode":503}}}}`, outcome: ModelInvokeRuntimeUnavailable},
	} {
		fixture := newCodexInvokeFixture(t, func(_ context.Context, command *exec.Cmd) error {
			_, _ = io.WriteString(command.Stderr, test.stderr)
			if test.event != "" {
				_, _ = io.WriteString(command.Stdout, test.event+"\n")
			}
			return errors.New("exit status 1")
		})
		result := fixture.invoker.Invoke(context.Background(), structuredRequest())
		if result.Outcome != test.outcome || result.Reason == "" {
			t.Fatalf("%q: result = %+v", test.stderr+test.event, result)
		}
	}

	// Claude structured terminal_reason=prompt_too_long maps to context_too_long
	// without matching error prose.
	claudePromptTooLong := classifyModelInvokeFailureWithDiagnostics(
		context.Background(), context.Background(), "claude", errors.New("exit status 1"), "", "Prompt is too long", "context_too_long", native.RuntimeFailureDiagnostics{},
	)
	if claudePromptTooLong.Outcome != ModelInvokeContextTooLong {
		t.Fatalf("claude prompt_too_long = %+v", claudePromptTooLong)
	}
}

// modelNotFoundEvent is how codex exec --json reports a model the signed-in
// account cannot use: the API error body is the event's message.
const modelNotFoundEvent = `{"type":"turn.failed","error":{"message":"{\"type\":\"error\",\"status\":400,\"error\":{\"type\":\"invalid_request_error\",\"message\":\"The 'gpt-builtin' model is not supported when using Codex with a ChatGPT account.\",\"code\":\"model_not_found\"}}"}}`

func TestModelInvokerReportsAnUnavailableModelReadably(t *testing.T) {
	fixture := newCodexInvokeFixture(t, func(_ context.Context, command *exec.Cmd) error {
		_, _ = io.WriteString(command.Stdout, modelNotFoundEvent+"\n")
		return errors.New("exit status 1")
	})
	result := fixture.invoker.Invoke(context.Background(), structuredRequest())
	if result.Outcome != ModelInvokeRuntimeIncompatible ||
		result.Reason != "The model is not available to this account: The 'gpt-builtin' model is not supported when using Codex with a ChatGPT account." {
		t.Fatalf("result = %+v", result)
	}
}

// writeCodexConfig replaces the fixture's config.toml.
func writeCodexConfig(t *testing.T, fixture codexInvokeFixture, config string) {
	t.Helper()
	if err := os.WriteFile(filepath.Join(fixture.source, "config.toml"), []byte(config), 0o600); err != nil {
		t.Fatal(err)
	}
}

// withDefaultModel makes the fixture's Codex catalog mark model as default.
func withDefaultModel(fixture *codexInvokeFixture, model string) {
	lookup := fixture.invoker.Lookup
	fixture.invoker.Lookup = func(ctx context.Context, runtimeType string) (ModelInvokeRuntime, bool, error) {
		installed, ok, err := lookup(ctx, runtimeType)
		installed.DefaultModel = model
		return installed, ok, err
	}
}

func TestCodexModelInvokeRunsTheCatalogDefaultWhenConfigNamesNoModel(t *testing.T) {
	// Without -m, Codex runs its built-in default, which this account rejects.
	var args []string
	fixture := newCodexInvokeFixture(t, func(_ context.Context, command *exec.Cmd) error {
		args = command.Args
		if argValue(command.Args, "-m") == "" {
			_, _ = io.WriteString(command.Stdout, modelNotFoundEvent+"\n")
			return errors.New("exit status 1")
		}
		return os.WriteFile(argValue(command.Args, "-o"), []byte(`{"answer":"ok"}`), 0o600)
	})
	writeCodexConfig(t, fixture, "")
	withDefaultModel(&fixture, "gpt-account-default")
	result := fixture.invoker.Invoke(context.Background(), structuredRequest())
	if result.Outcome != ModelInvokeCompleted || result.Model != "gpt-account-default" || argValue(args, "-m") != "gpt-account-default" {
		t.Fatalf("result = %+v, args = %q", result, args)
	}

	// A model the user configured, directly or through the active profile,
	// still decides.
	for _, config := range []string{
		"model = \"fixture-model\"\n",
		"profile = \"fast\"\n[profiles.fast]\nmodel = \"fixture-model\"\n",
	} {
		writeCodexConfig(t, fixture, config)
		fixture.invoker.Invoke(context.Background(), structuredRequest())
		if slices.Contains(args, "-m") {
			t.Fatalf("config %q: args = %q", config, args)
		}
	}

	// A catalog that marks no default leaves the choice to Codex.
	writeCodexConfig(t, fixture, "")
	withDefaultModel(&fixture, "")
	fixture.invoker.Invoke(context.Background(), structuredRequest())
	if slices.Contains(args, "-m") {
		t.Fatalf("args = %q", args)
	}

	// An explicit request model always wins, overriding an incompatible model
	// configured in config.toml or its active profile.
	for _, config := range []string{
		"model = \"unsupported-local-model\"\n",
		"profile = \"custom\"\n[profiles.custom]\nmodel = \"unsupported-local-model\"\n",
	} {
		writeCodexConfig(t, fixture, config)
		withDefaultModel(&fixture, "gpt-account-default")
		req := structuredRequest()
		req.Model = "gpt-explicit"
		result := fixture.invoker.Invoke(context.Background(), req)
		if result.Outcome != ModelInvokeCompleted || result.Model != "gpt-explicit" || argValue(args, "-m") != "gpt-explicit" {
			t.Fatalf("config %q: result = %+v, args = %q", config, result, args)
		}
	}
}

func TestModelInvokerReportsTimeoutAndCancellation(t *testing.T) {
	block := func(ctx context.Context, _ *exec.Cmd) error {
		<-ctx.Done()
		return ctx.Err()
	}
	fixture := newCodexInvokeFixture(t, block)
	request := structuredRequest()
	request.Timeout = 20 * time.Millisecond
	if result := fixture.invoker.Invoke(context.Background(), request); result.Outcome != ModelInvokeTimedOut {
		t.Fatalf("timeout result = %+v", result)
	}
	ctx, cancel := context.WithCancel(context.Background())
	time.AfterFunc(20*time.Millisecond, cancel)
	if result := fixture.invoker.Invoke(ctx, structuredRequest()); result.Outcome != ModelInvokeCanceled {
		t.Fatalf("cancel result = %+v", result)
	}
}

func TestModelInvokerWorkspaceModeRoundTripsFiles(t *testing.T) {
	fixture := newCodexInvokeFixture(t, func(_ context.Context, command *exec.Cmd) error {
		input, err := os.ReadFile(filepath.Join(command.Dir, "raw", "notes.md"))
		if err != nil || string(input) != "notes" {
			return fmt.Errorf("input file %q: %w", input, err)
		}
		// Codex has no file-reading tool in workspace mode, so the input
		// files travel in the prompt.
		prompt, err := io.ReadAll(command.Stdin)
		if err != nil {
			return err
		}
		if !strings.HasPrefix(string(prompt), "Write pages.") ||
			!strings.Contains(string(prompt), "<workspace_file path=\"raw/notes.md\">\nnotes\n</workspace_file>") ||
			!strings.Contains(string(prompt), `<workspace_file path="raw/blob.bin" bytes="2" binary="true"/>`) {
			return fmt.Errorf("stdin = %q", prompt)
		}
		if err := os.MkdirAll(filepath.Join(command.Dir, "pages"), 0o700); err != nil {
			return err
		}
		if err := os.WriteFile(filepath.Join(command.Dir, "pages", "a.json"), []byte(`{"page":1}`), 0o600); err != nil {
			return err
		}
		if err := createTestModelFileLink(t, filepath.Join(command.Dir, "pages", "link")); err != nil {
			return err
		}
		return os.WriteFile(argValue(command.Args, "-o"), []byte("done"), 0o600)
	})
	request := ModelInvokeRequest{
		RuntimeType: "codex", Mode: ModelInvokeWorkspace, ReasoningEffort: "medium", Input: "Write pages.",
		WorkspaceFiles: []ModelInvokeFile{
			{Path: "raw/notes.md", Content: []byte("notes")}, {Path: "raw/blob.bin", Content: []byte{0xff, 0xfe}},
		}, Timeout: time.Minute,
	}
	result := fixture.invoker.Invoke(context.Background(), request)
	if result.Outcome != ModelInvokeCompleted || len(result.WorkspaceFiles) != 3 ||
		result.WorkspaceFiles[0].Path != "pages/a.json" || string(result.WorkspaceFiles[0].Content) != `{"page":1}` ||
		result.WorkspaceFiles[2].Path != "raw/notes.md" {
		t.Fatalf("result = %+v", result)
	}

	for _, path := range []string{
		"../escape.md", "AGENTS.md", "agents.override.md", "CLAUDE.md", ".codex/config.toml",
		"raw/.claude/settings.json", "raw/.CODEX/x", ".claude",
	} {
		request.WorkspaceFiles = []ModelInvokeFile{{Path: path, Content: []byte("x")}}
		if result := fixture.invoker.Invoke(context.Background(), request); result.Outcome != ModelInvokeFailed {
			t.Fatalf("%s accepted: %+v", path, result)
		}
	}
	// Instruction file names are only reserved at the root.
	if modelInvokeReservedPath("raw/AGENTS.md") || modelInvokeReservedPath("raw/claude.md.json") {
		t.Fatal("nested instruction-like names are reserved")
	}

	large := newCodexInvokeFixture(t, func(_ context.Context, command *exec.Cmd) error {
		if err := os.WriteFile(filepath.Join(command.Dir, "big.bin"), make([]byte, ModelInvokeMaxWorkspaceBytes+1), 0o600); err != nil {
			return err
		}
		return os.WriteFile(argValue(command.Args, "-o"), []byte("done"), 0o600)
	})
	request.WorkspaceFiles = nil
	if result := large.invoker.Invoke(context.Background(), request); result.Outcome != ModelInvokeFailed ||
		!strings.Contains(result.Reason, "2 MiB") {
		t.Fatalf("oversized workspace accepted: %+v", result)
	}
}

func TestModelInvokerRejectsUnsupportedOrMissingRuntimes(t *testing.T) {
	called := false
	fixture := newCodexInvokeFixture(t, func(context.Context, *exec.Cmd) error { called = true; return nil })
	request := structuredRequest()
	request.RuntimeType = "unsupported"
	if result := fixture.invoker.Invoke(context.Background(), request); result.Outcome != ModelInvokeRuntimeUnavailable {
		t.Fatalf("unsupported result = %+v", result)
	}
	request.RuntimeType = "claude"
	if result := fixture.invoker.Invoke(context.Background(), request); result.Outcome != ModelInvokeRuntimeUnavailable {
		t.Fatalf("missing claude result = %+v", result)
	}
	if err := os.Remove(filepath.Join(fixture.source, "auth.json")); err != nil {
		t.Fatal(err)
	}
	if result := fixture.invoker.Invoke(context.Background(), structuredRequest()); result.Outcome != ModelInvokeAuthRequired {
		t.Fatalf("signed-out result = %+v", result)
	}
	if called {
		t.Fatal("a process was started for an unusable Runtime")
	}
}

func TestClaudeInvokeOutputReadsStructuredResultAndUsage(t *testing.T) {
	var output native.ClaudeStreamResult
	encoded := `{"type":"result","is_error":false,"result":"","structured_output":{"answer":"ok"},` +
		`"usage":{"input_tokens":30,"cache_read_input_tokens":5,"output_tokens":4},"modelUsage":{"claude-fixture":{}}}`
	if err := json.Unmarshal([]byte(encoded), &output); err != nil {
		t.Fatal(err)
	}
	if string(output.StructuredOutput) != `{"answer":"ok"}` || output.SingleModel() != "claude-fixture" ||
		*claudeStreamResultUsage(output) != (ModelInvokeUsage{InputTokens: 35, CachedInputTokens: 5, OutputTokens: 4}) {
		t.Fatalf("output = %+v", output)
	}
	var detailed native.ClaudeStreamResult
	detailedJSON := `{"type":"result","is_error":true,"result":"context exhausted","terminal_reason":"prompt_too_long",` +
		`"usage":{"input_tokens":100,"cache_read_input_tokens":400,"cache_creation_input_tokens":50,"output_tokens":30,"reasoning_tokens":12},` +
		`"modelUsage":{"claude-sonnet-4-6":{}}}`
	if err := json.Unmarshal([]byte(detailedJSON), &detailed); err != nil {
		t.Fatal(err)
	}
	wantDetailed := ModelInvokeUsage{
		InputTokens:           550,
		CachedInputTokens:     400,
		CacheWriteInputTokens: 50,
		OutputTokens:          30,
		ReasoningTokens:       12,
	}
	if detailed.SingleModel() != "claude-sonnet-4-6" || claudeStreamResultUsage(detailed) == nil || *claudeStreamResultUsage(detailed) != wantDetailed {
		t.Fatalf("detailed usage = %+v, want %+v", claudeStreamResultUsage(detailed), wantDetailed)
	}
	failed := classifyModelInvokeFailure(context.Background(), context.Background(), errors.New("exit status 1"), "", "Not logged in · Please run /login")
	if failed.Outcome != ModelInvokeAuthRequired {
		t.Fatalf("signed-out Claude = %+v", failed)
	}
}

func TestCodexInvokeEventsSkipOversizedLines(t *testing.T) {
	events := &codexInvokeEvents{}
	long := `{"type":"item.completed","item":{"text":"` + strings.Repeat("x", modelInvokeMaxEventLineBytes) + `"}}`
	for _, chunk := range []string{long[:100], long[100:] + "\n" + `{"type":"turn.completed","usage":{"input_tokens":1,`, `"output_tokens":2}}` + "\n"} {
		if _, err := events.Write([]byte(chunk)); err != nil {
			t.Fatal(err)
		}
	}
	if usage := events.usage(); usage == nil || usage.InputTokens != 1 || usage.OutputTokens != 2 {
		t.Fatalf("usage = %+v", usage)
	}
}

func TestModelInvokerPreservesUsageAndModelOnFailures(t *testing.T) {
	t.Run("codex_failed_after_turn_completed", func(t *testing.T) {
		fixture := newCodexInvokeFixture(t, func(_ context.Context, command *exec.Cmd) error {
			_, _ = io.WriteString(command.Stdout, `{"type":"turn.completed","usage":{"input_tokens":500,"cached_input_tokens":300,"output_tokens":40,"reasoning_output_tokens":15}}`+"\n")
			return errors.New("exit status 1")
		})
		res := fixture.invoker.Invoke(context.Background(), structuredRequest())
		want := ModelInvokeUsage{
			InputTokens:       500,
			CachedInputTokens: 300,
			OutputTokens:      40,
			ReasoningTokens:   15,
		}
		if res.Outcome != ModelInvokeFailed || res.Model != "fixture-model" || res.Usage == nil || *res.Usage != want {
			t.Fatalf("codex failed res = %+v (usage=%+v), want usage=%+v", res, res.Usage, want)
		}
	})

	t.Run("claude_error_result_preserves_usage", func(t *testing.T) {
		home := t.TempDir()
		claudeDir := filepath.Join(home, ".claude")
		if err := os.MkdirAll(claudeDir, 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(claudeDir, ".credentials.json"), []byte(`{}`), 0o600); err != nil {
			t.Fatal(err)
		}
		invoker := ModelInvoker{
			TempBase: filepath.Join(t.TempDir(), "operation-tmp"),
			Lookup: func(_ context.Context, runtimeType string) (ModelInvokeRuntime, bool, error) {
				if runtimeType != "claude" {
					return ModelInvokeRuntime{}, false, nil
				}
				return ModelInvokeRuntime{
					ExecutablePath: "/fixture/claude",
					Version:        "2.1.309",
					Environment:    map[string]string{"HOME": home, "CLAUDE_CONFIG_DIR": claudeDir, "PATH": "/usr/bin"},
				}, true, nil
			},
			Run: func(_ context.Context, command *exec.Cmd) error {
				_, _ = io.WriteString(command.Stdout, `{"type":"result","is_error":true,"result":"prompt is too long","terminal_reason":"prompt_too_long",`+
					`"usage":{"input_tokens":80,"cache_read_input_tokens":200,"cache_creation_input_tokens":20,"output_tokens":10,"thinking_tokens":4},`+
					`"modelUsage":{"claude-sonnet-4-6":{}}}`)
				return nil
			},
		}
		res := invoker.Invoke(context.Background(), ModelInvokeRequest{
			RuntimeType: "claude",
			Mode:        ModelInvokeText,
			Input:       "hello",
			Timeout:     time.Minute,
		})
		want := ModelInvokeUsage{
			InputTokens:           300,
			CachedInputTokens:     200,
			CacheWriteInputTokens: 20,
			OutputTokens:          10,
			ReasoningTokens:       4,
		}
		if res.Outcome != ModelInvokeContextTooLong || res.Model != "claude-sonnet-4-6" || res.Usage == nil || *res.Usage != want {
			t.Fatalf("claude error res = %+v (usage=%+v), want usage=%+v", res, res.Usage, want)
		}
	})
}

func TestCodexInvokeSandboxConfigKeepsWindowsUnelevated(t *testing.T) {
	if args := codexInvokeSandboxConfig("windows"); !slices.Equal(args, []string{"--config", `windows.sandbox="unelevated"`}) {
		t.Fatalf("windows args = %q", args)
	}
	if args := codexInvokeSandboxConfig("darwin"); args != nil {
		t.Fatalf("darwin args = %q", args)
	}
}

func TestClaudeModelInvokeDisablesNonessentialTrafficAndPreservesOverride(t *testing.T) {
	home := t.TempDir()
	claudeDir := filepath.Join(home, ".claude")
	if err := os.MkdirAll(claudeDir, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(claudeDir, ".credentials.json"), []byte(`{}`), 0o600); err != nil {
		t.Fatal(err)
	}

	for _, test := range []struct {
		name     string
		override string
		want     string
	}{
		{name: "default", want: "1"},
		{name: "caller override", override: "0", want: "0"},
	} {
		t.Run(test.name, func(t *testing.T) {
			callerEnv := map[string]string{
				"HOME":              home,
				"CLAUDE_CONFIG_DIR": claudeDir,
				"PATH":              "/usr/bin",
			}
			if test.override != "" {
				callerEnv["CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC"] = test.override
			}
			var observed string
			invoker := ModelInvoker{
				TempBase: filepath.Join(t.TempDir(), "operation-tmp"),
				Lookup: func(_ context.Context, runtimeType string) (ModelInvokeRuntime, bool, error) {
					if runtimeType != "claude" {
						return ModelInvokeRuntime{}, false, nil
					}
					return ModelInvokeRuntime{
						ExecutablePath: "/fixture/claude",
						Version:        "2.1.309",
						Environment:    callerEnv,
					}, true, nil
				},
				Run: func(_ context.Context, command *exec.Cmd) error {
					observed = environmentMap(command)["CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC"]
					_, _ = io.WriteString(command.Stdout, `{"type":"result","is_error":false,"result":"OK"}`)
					return nil
				},
			}
			result := invoker.Invoke(context.Background(), ModelInvokeRequest{
				RuntimeType:     "claude",
				Mode:            ModelInvokeText,
				ReasoningEffort: "low",
				Input:           "hello",
				Timeout:         time.Minute,
			})
			if result.Outcome != ModelInvokeCompleted || observed != test.want {
				t.Fatalf("outcome = %+v, observed = %q, want %q", result, observed, test.want)
			}
			if test.override == "" {
				if _, mutated := callerEnv["CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC"]; mutated {
					t.Fatal("claudeModelInvocation mutated caller environment map")
				}
			}
		})
	}
}

func TestModelInvokerClampsCodexNoneEffortAndKeepsSupported(t *testing.T) {
	codexModels := []RuntimeModel{
		{
			ID:                     "gpt-with-none",
			AllowedReasoningEffort: []string{"none", "low", "medium", "high"},
			DefaultReasoningEffort: "medium",
			IsDefault:              true,
		},
		{
			ID:                     "gpt-no-none",
			AllowedReasoningEffort: []string{"low", "medium", "high"},
			DefaultReasoningEffort: "medium",
		},
	}

	var observedArgs []string
	fixture := newCodexInvokeFixture(t, func(_ context.Context, command *exec.Cmd) error {
		observedArgs = append([]string(nil), command.Args...)
		return os.WriteFile(argValue(command.Args, "-o"), []byte(`{"answer":"ok"}`), 0o600)
	})
	lookup := fixture.invoker.Lookup
	fixture.invoker.Lookup = func(ctx context.Context, runtimeType string) (ModelInvokeRuntime, bool, error) {
		installed, ok, err := lookup(ctx, runtimeType)
		installed.DefaultModel = "gpt-with-none"
		installed.Models = codexModels
		return installed, ok, err
	}

	// 1. Explicit model offering "none" keeps "none".
	req := structuredRequest()
	req.Model = "gpt-with-none"
	req.ReasoningEffort = "none"
	if res := fixture.invoker.Invoke(context.Background(), req); res.Outcome != ModelInvokeCompleted {
		t.Fatalf("supported none result = %+v", res)
	}
	if !slices.Contains(observedArgs, `model_reasoning_effort="none"`) {
		t.Fatalf("args = %q; want model_reasoning_effort=\"none\"", observedArgs)
	}

	// 2. Explicit model omitting "none" clamps to "low".
	req.Model = "gpt-no-none"
	if res := fixture.invoker.Invoke(context.Background(), req); res.Outcome != ModelInvokeCompleted {
		t.Fatalf("clamped explicit result = %+v", res)
	}
	if !slices.Contains(observedArgs, `model_reasoning_effort="low"`) {
		t.Fatalf("args = %q; want model_reasoning_effort=\"low\"", observedArgs)
	}

	// 3. Omitted request.Model resolves config.toml model ("gpt-no-none") and clamps to "low".
	writeCodexConfig(t, fixture, "model = \"gpt-no-none\"\n")
	req.Model = ""
	if res := fixture.invoker.Invoke(context.Background(), req); res.Outcome != ModelInvokeCompleted {
		t.Fatalf("clamped config.toml result = %+v", res)
	}
	if !slices.Contains(observedArgs, `model_reasoning_effort="low"`) {
		t.Fatalf("args = %q; want model_reasoning_effort=\"low\" for config.toml model", observedArgs)
	}

	// 4. Omitted request.Model with empty config.toml uses installed.DefaultModel ("gpt-with-none") and keeps "none".
	writeCodexConfig(t, fixture, "")
	if res := fixture.invoker.Invoke(context.Background(), req); res.Outcome != ModelInvokeCompleted {
		t.Fatalf("default model none result = %+v", res)
	}
	if !slices.Contains(observedArgs, `model_reasoning_effort="none"`) {
		t.Fatalf("args = %q; want model_reasoning_effort=\"none\" for default model", observedArgs)
	}

	// 5. Omitted request.Model with DefaultModel lacking "none" still preserves "none" when config.toml names a supporting model.
	withDefaultModel(&fixture, "gpt-no-none")
	writeCodexConfig(t, fixture, "model = \"gpt-with-none\"\n")
	if res := fixture.invoker.Invoke(context.Background(), req); res.Outcome != ModelInvokeCompleted {
		t.Fatalf("config.toml overriding default none result = %+v", res)
	}
	if !slices.Contains(observedArgs, `model_reasoning_effort="none"`) {
		t.Fatalf("args = %q; want model_reasoning_effort=\"none\" when config.toml model supports none", observedArgs)
	}
}

func TestModelInvokerNormalizesCodexEfforts(t *testing.T) {
	tests := []struct {
		name      string
		model     RuntimeModel
		requested string
		want      string
	}{
		{
			name: "clamps medium to declared high default",
			model: RuntimeModel{
				ID:                     "custom-model",
				AllowedReasoningEffort: []string{"low", "high"},
				DefaultReasoningEffort: "high",
				IsDefault:              true,
			},
			requested: "medium",
			want:      "high",
		},
		{
			name: "clamps medium upward to high on tie even with low default",
			model: RuntimeModel{
				ID:                     "custom-model",
				AllowedReasoningEffort: []string{"low", "high"},
				DefaultReasoningEffort: "low",
				IsDefault:              true,
			},
			requested: "medium",
			want:      "high",
		},
		{
			name: "filters malformed effort tokens from allowed list",
			model: RuntimeModel{
				ID:                     "custom-model",
				AllowedReasoningEffort: []string{"low", "-invalid", "bad effort"},
				IsDefault:              true,
			},
			requested: "high",
			want:      "low",
		},
		{
			name: "preserves dynamically advertised ultra effort",
			model: RuntimeModel{
				ID:                     "custom-model",
				AllowedReasoningEffort: []string{"ultra"},
				DefaultReasoningEffort: "ultra",
				IsDefault:              true,
			},
			requested: "high",
			want:      "ultra",
		},
	}

	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			var observedArgs []string
			fixture := newCodexInvokeFixture(t, func(_ context.Context, command *exec.Cmd) error {
				observedArgs = append([]string(nil), command.Args...)
				return os.WriteFile(argValue(command.Args, "-o"), []byte(`{"answer":"ok"}`), 0o600)
			})
			lookup := fixture.invoker.Lookup
			fixture.invoker.Lookup = func(ctx context.Context, runtimeType string) (ModelInvokeRuntime, bool, error) {
				installed, ok, err := lookup(ctx, runtimeType)
				installed.DefaultModel = tc.model.ID
				installed.Models = []RuntimeModel{tc.model}
				return installed, ok, err
			}
			writeCodexConfig(t, fixture, "")
			req := structuredRequest()
			req.Model = ""
			req.ReasoningEffort = tc.requested
			if res := fixture.invoker.Invoke(context.Background(), req); res.Outcome != ModelInvokeCompleted {
				t.Fatalf("invoke result = %+v", res)
			}
			if !slices.Contains(observedArgs, fmt.Sprintf("model_reasoning_effort=%q", tc.want)) {
				t.Fatalf("args = %q; want model_reasoning_effort=%q", observedArgs, tc.want)
			}
		})
	}
}

func TestModelInvokerRunsClaudeWithNoneEffort(t *testing.T) {
	home := t.TempDir()
	claudeDir := filepath.Join(home, ".claude")
	if err := os.MkdirAll(claudeDir, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(claudeDir, ".credentials.json"), []byte(`{}`), 0o600); err != nil {
		t.Fatal(err)
	}
	var observedArgs []string
	invoker := ModelInvoker{
		TempBase: filepath.Join(t.TempDir(), "operation-tmp"),
		Lookup: func(_ context.Context, runtimeType string) (ModelInvokeRuntime, bool, error) {
			return ModelInvokeRuntime{
				ExecutablePath: "/fixture/claude",
				Version:        "2.1.309",
				Environment:    map[string]string{"HOME": home, "CLAUDE_CONFIG_DIR": claudeDir, "PATH": "/usr/bin"},
			}, runtimeType == "claude", nil
		},
		Run: func(_ context.Context, command *exec.Cmd) error {
			observedArgs = append([]string(nil), command.Args...)
			_, _ = io.WriteString(command.Stdout, `{"type":"result","is_error":false,"result":"OK"}`)
			return nil
		},
	}
	res := invoker.Invoke(context.Background(), ModelInvokeRequest{
		RuntimeType:     "claude",
		Mode:            ModelInvokeText,
		ReasoningEffort: "none",
		Input:           "hello",
		Timeout:         time.Minute,
	})
	if res.Outcome != ModelInvokeCompleted {
		t.Fatalf("claude none result = %+v", res)
	}
	if slices.Contains(observedArgs, "--effort") || argValue(observedArgs, "--thinking") != "disabled" {
		t.Fatalf("claude args = %q; want --thinking disabled without --effort", observedArgs)
	}
}

func TestModelInvokerClampsClaudeEfforts(t *testing.T) {
	home := t.TempDir()
	claudeDir := filepath.Join(home, ".claude")
	if err := os.MkdirAll(claudeDir, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(claudeDir, ".credentials.json"), []byte(`{}`), 0o600); err != nil {
		t.Fatal(err)
	}

	tests := []struct {
		name         string
		defaultModel string
		models       []RuntimeModel
		requestModel string
		requested    string
		wantFlag     string
		wantValue    string
	}{
		{
			name: "preserves dynamically advertised custom effort token",
			models: []RuntimeModel{{
				ID:                     "claude-custom",
				AllowedReasoningEffort: []string{"custom_2"},
				DefaultReasoningEffort: "custom_2",
				IsDefault:              true,
			}},
			requested: "medium",
			wantFlag:  "--effort",
			wantValue: "custom_2",
		},
		{
			name: "preserves supported none effort via thinking disabled",
			models: []RuntimeModel{{
				ID:                     "claude-with-none",
				AllowedReasoningEffort: []string{"none", "low", "high"},
				DefaultReasoningEffort: "low",
				IsDefault:              true,
			}},
			requested: "none",
			wantFlag:  "--thinking",
			wantValue: "disabled",
		},
		{
			name: "preserves none effort via thinking disabled even when catalog only lists effort levels",
			models: []RuntimeModel{{
				ID:                     "claude-sonnet",
				AllowedReasoningEffort: []string{"low", "medium", "high"},
				IsDefault:              true,
			}},
			requested: "none",
			wantFlag:  "--thinking",
			wantValue: "disabled",
		},
		{
			name: "model without effort options preserves none via thinking disabled",
			models: []RuntimeModel{{
				ID:                     "claude-haiku",
				AllowedReasoningEffort: []string{},
				IsDefault:              true,
			}},
			requested: "none",
			wantFlag:  "--thinking",
			wantValue: "disabled",
		},
		{
			name: "none-only model normalizes medium to none",
			models: []RuntimeModel{{
				ID:                     "claude-none",
				AllowedReasoningEffort: []string{"none"},
				IsDefault:              true,
			}},
			requested: "medium",
			wantFlag:  "--thinking",
			wantValue: "disabled",
		},
		{
			name: "clamps against requested model rather than catalog default",
			models: []RuntimeModel{
				{ID: "claude-default", IsDefault: true, AllowedReasoningEffort: []string{"low", "medium"}, DefaultReasoningEffort: "low"},
				{ID: "claude-high-only", AllowedReasoningEffort: []string{"high"}, DefaultReasoningEffort: "high"},
			},
			requestModel: "claude-high-only",
			requested:    "low",
			wantFlag:     "--effort",
			wantValue:    "high",
		},
		{
			name:         "falls back to DefaultModel ID when IsDefault is unset",
			defaultModel: "claude-sonnet",
			models: []RuntimeModel{
				{ID: "claude-sonnet", AllowedReasoningEffort: []string{"low"}},
				{ID: "claude-opus", AllowedReasoningEffort: []string{"medium", "high"}},
			},
			requested: "medium",
			wantFlag:  "--effort",
			wantValue: "low",
		},
		{
			name: "unlisted explicit model avoids clamping against default model",
			models: []RuntimeModel{{
				ID:                     "claude-default",
				AllowedReasoningEffort: []string{"low", "medium"},
				IsDefault:              true,
			}},
			requestModel: "claude-future-model",
			requested:    "none",
			wantFlag:     "--thinking",
			wantValue:    "disabled",
		},
	}

	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			var observedArgs []string
			invoker := ModelInvoker{
				TempBase: filepath.Join(t.TempDir(), "operation-tmp"),
				Lookup: func(_ context.Context, runtimeType string) (ModelInvokeRuntime, bool, error) {
					return ModelInvokeRuntime{
						ExecutablePath: "/fixture/claude",
						Version:        "2.1.309",
						DefaultModel:   tc.defaultModel,
						Models:         tc.models,
						Environment:    map[string]string{"HOME": home, "CLAUDE_CONFIG_DIR": claudeDir, "PATH": "/usr/bin"},
					}, runtimeType == "claude", nil
				},
				Run: func(_ context.Context, command *exec.Cmd) error {
					observedArgs = append([]string(nil), command.Args...)
					_, _ = io.WriteString(command.Stdout, `{"type":"result","is_error":false,"result":"OK"}`)
					return nil
				},
			}
			res := invoker.Invoke(context.Background(), ModelInvokeRequest{
				RuntimeType:     "claude",
				Model:           tc.requestModel,
				Mode:            ModelInvokeText,
				ReasoningEffort: tc.requested,
				Input:           "hello",
				Timeout:         time.Minute,
			})
			if res.Outcome != ModelInvokeCompleted {
				t.Fatalf("claude result = %+v", res)
			}
			if got := argValue(observedArgs, tc.wantFlag); got != tc.wantValue {
				t.Fatalf("claude args = %q; want %s %s", observedArgs, tc.wantFlag, tc.wantValue)
			}
			if tc.wantFlag == "--thinking" && slices.Contains(observedArgs, "--effort") {
				t.Fatalf("claude args = %q; unexpected --effort alongside --thinking", observedArgs)
			}
			if tc.wantFlag == "--effort" && slices.Contains(observedArgs, "--thinking") {
				t.Fatalf("claude args = %q; unexpected --thinking alongside --effort", observedArgs)
			}
		})
	}
}

func TestModelInvokerStableWorkDirReusedOnlyForNonWorkspaceCalls(t *testing.T) {
	home := t.TempDir()
	claudeDir := filepath.Join(home, ".claude")
	if err := os.MkdirAll(claudeDir, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(claudeDir, ".credentials.json"), []byte(`{"claudeAiOauth":{"accessToken":"tok"}}`), 0o600); err != nil {
		t.Fatal(err)
	}
	stableWork := filepath.Join(t.TempDir(), "stable-work")
	var observedDirs []string
	invoker := ModelInvoker{
		TempBase:      filepath.Join(t.TempDir(), "operation-tmp"),
		StableWorkDir: stableWork,
		Lookup: func(_ context.Context, runtimeType string) (ModelInvokeRuntime, bool, error) {
			return ModelInvokeRuntime{
				ExecutablePath: "/fixture/claude",
				Version:        "2.1.309",
				Environment:    map[string]string{"HOME": home, "CLAUDE_CONFIG_DIR": claudeDir, "PATH": "/usr/bin"},
			}, runtimeType == "claude", nil
		},
		Run: func(_ context.Context, command *exec.Cmd) error {
			observedDirs = append(observedDirs, command.Dir)
			_, _ = io.WriteString(command.Stdout, `{"type":"result","is_error":false,"result":"OK"}`)
			return nil
		},
	}

	for range 2 {
		res := invoker.Invoke(context.Background(), ModelInvokeRequest{
			RuntimeType: "claude",
			Mode:        ModelInvokeText,
			Input:       "hello",
			Timeout:     time.Minute,
		})
		if res.Outcome != ModelInvokeCompleted {
			t.Fatalf("non-workspace result = %+v", res)
		}
	}
	wsRes := invoker.Invoke(context.Background(), ModelInvokeRequest{
		RuntimeType:    "claude",
		Mode:           ModelInvokeWorkspace,
		Input:          "edit",
		WorkspaceFiles: []ModelInvokeFile{{Path: "note.txt", Content: []byte("hi")}},
		Timeout:        time.Minute,
	})
	if wsRes.Outcome != ModelInvokeCompleted {
		t.Fatalf("workspace result = %+v", wsRes)
	}
	if len(observedDirs) != 3 || observedDirs[0] != stableWork || observedDirs[1] != stableWork || observedDirs[2] == stableWork {
		t.Fatalf("observed dirs = %q, want [%q %q <isolated>]", observedDirs, stableWork, stableWork)
	}
}

func TestModelInvokerReusesFixedEmptyWorkDirAcrossConcurrentNonWorkspaceCalls(t *testing.T) {
	home := t.TempDir()
	claudeDir := filepath.Join(home, ".claude")
	if err := os.MkdirAll(claudeDir, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(claudeDir, ".credentials.json"), []byte(`{"claudeAiOauth":{"accessToken":"tok"}}`), 0o600); err != nil {
		t.Fatal(err)
	}
	tempBase := filepath.Join(t.TempDir(), "operation-tmp")
	bothRunning := make(chan struct{}, 2)
	release := make(chan struct{})
	var mu sync.Mutex
	var dirs, scratches []string
	invoker := ModelInvoker{
		TempBase: tempBase,
		Lookup: func(_ context.Context, runtimeType string) (ModelInvokeRuntime, bool, error) {
			return ModelInvokeRuntime{
				ExecutablePath: "/fixture/claude",
				Version:        "2.1.309",
				Environment:    map[string]string{"HOME": home, "CLAUDE_CONFIG_DIR": claudeDir, "PATH": "/usr/bin"},
			}, runtimeType == "claude", nil
		},
		Run: func(_ context.Context, command *exec.Cmd) error {
			env := environmentMap(command)
			mu.Lock()
			dirs = append(dirs, command.Dir)
			scratches = append(scratches, env["TMPDIR"])
			mu.Unlock()
			bothRunning <- struct{}{}
			<-release
			_, _ = io.WriteString(command.Stdout, `{"type":"result","is_error":false,"result":"OK"}`)
			return nil
		},
	}

	var wg sync.WaitGroup
	results := make([]ModelInvokeResult, 2)
	for i := range 2 {
		wg.Add(1)
		go func(idx int) {
			defer wg.Done()
			results[idx] = invoker.Invoke(context.Background(), ModelInvokeRequest{
				RuntimeType: "claude",
				Mode:        ModelInvokeText,
				Input:       "hello",
				Timeout:     time.Minute,
			})
		}(i)
	}
	<-bothRunning
	<-bothRunning
	close(release)
	wg.Wait()

	wantWork := filepath.Join(tempBase, "model-invoke-work")
	for i, res := range results {
		if res.Outcome != ModelInvokeCompleted {
			t.Fatalf("call %d result = %+v", i, res)
		}
	}
	if len(dirs) != 2 || dirs[0] != wantWork || dirs[1] != wantWork {
		t.Fatalf("dirs = %v; want both %s", dirs, wantWork)
	}
	if len(scratches) != 2 || scratches[0] == scratches[1] {
		t.Fatalf("scratches = %v; want distinct per-call scratch dirs", scratches)
	}
	for _, s := range scratches {
		if _, err := os.Stat(filepath.Dir(s)); !errors.Is(err, os.ErrNotExist) {
			t.Fatalf("per-call temp dir %s survived: %v", filepath.Dir(s), err)
		}
	}

	// Non-empty shared work dir is rejected rather than cleared.
	if err := os.WriteFile(filepath.Join(wantWork, "unexpected.txt"), []byte("dirty"), 0o600); err != nil {
		t.Fatal(err)
	}
	dirtyRes := invoker.Invoke(context.Background(), ModelInvokeRequest{
		RuntimeType: "claude",
		Mode:        ModelInvokeText,
		Input:       "hello",
		Timeout:     time.Minute,
	})
	if dirtyRes.Outcome != ModelInvokeFailed || !strings.Contains(dirtyRes.Reason, "not empty") {
		t.Fatalf("dirty shared work dir result = %+v; want failed not empty", dirtyRes)
	}
	if _, err := os.Stat(filepath.Join(wantWork, "unexpected.txt")); err != nil {
		t.Fatalf("unexpected file was deleted instead of rejecting: %v", err)
	}
}

func TestModelInvokerPrepareTempRetainWithoutTempBase(t *testing.T) {
	root, retain, cleanup, err := (ModelInvoker{}).prepareTemp()
	if err != nil {
		t.Fatalf("prepareTemp: %v", err)
	}
	release, err := retain()
	if err != nil {
		t.Fatalf("retain: %v", err)
	}
	cleanup()
	if _, err := os.Stat(root); err != nil {
		t.Fatalf("retained root removed before release: %v", err)
	}
	if err := release(); err != nil {
		t.Fatalf("release: %v", err)
	}
	if _, err := os.Stat(root); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("root survived after release: %v", err)
	}
}

func TestClaudeModelInvokeStreamingOnlyWhenOnDeltaProvided(t *testing.T) {
	home := t.TempDir()
	claudeDir := filepath.Join(home, ".claude")
	if err := os.MkdirAll(claudeDir, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(claudeDir, ".credentials.json"), []byte(`{}`), 0o600); err != nil {
		t.Fatal(err)
	}
	schema := json.RawMessage(`{"type":"object","properties":{"speech":{"type":"string"},"tool_calls":{"type":"array"}}}`)

	t.Run("non_streaming_keeps_single_json_format", func(t *testing.T) {
		var seenArgs []string
		invoker := ModelInvoker{
			TempBase: filepath.Join(t.TempDir(), "tmp"),
			Lookup: func(_ context.Context, runtimeType string) (ModelInvokeRuntime, bool, error) {
				return ModelInvokeRuntime{
					ExecutablePath: "/fixture/claude",
					Version:        "2.1.309",
					Environment:    map[string]string{"HOME": home, "CLAUDE_CONFIG_DIR": claudeDir, "PATH": "/usr/bin"},
				}, runtimeType == "claude", nil
			},
			Run: func(_ context.Context, command *exec.Cmd) error {
				seenArgs = append([]string(nil), command.Args[1:]...)
				_, _ = io.WriteString(command.Stdout, `{"type":"result","is_error":false,"result":"","structured_output":{"speech":"Hello","tool_calls":[]},"usage":{"input_tokens":20,"cache_read_input_tokens":80,"output_tokens":5},"modelUsage":{"claude-sonnet-4-6":{}}}`)
				return nil
			},
		}
		res := invoker.Invoke(context.Background(), ModelInvokeRequest{
			RuntimeType:  "claude",
			Mode:         ModelInvokeStructured,
			Input:        "hi",
			OutputSchema: schema,
			SessionKey:   "voice-live:test:0",
			Timeout:      time.Minute,
		})
		if res.Outcome != ModelInvokeCompleted || res.StatefulSession {
			t.Fatalf("unexpected result = %+v", res)
		}
		if argValue(seenArgs, "--output-format") != "json" || slices.Contains(seenArgs, "--include-partial-messages") || slices.Contains(seenArgs, "--verbose") {
			t.Fatalf("non-streaming args changed unexpectedly: %q", seenArgs)
		}
	})

	t.Run("structured_streams_tool_input_json_and_ignores_thinking_and_prose", func(t *testing.T) {
		var seenArgs []string
		var gotDeltas []string
		invoker := ModelInvoker{
			TempBase: filepath.Join(t.TempDir(), "tmp"),
			Lookup: func(_ context.Context, runtimeType string) (ModelInvokeRuntime, bool, error) {
				return ModelInvokeRuntime{
					ExecutablePath: "/fixture/claude",
					Version:        "2.1.309",
					Environment:    map[string]string{"HOME": home, "CLAUDE_CONFIG_DIR": claudeDir, "PATH": "/usr/bin"},
				}, runtimeType == "claude", nil
			},
			Run: func(_ context.Context, command *exec.Cmd) error {
				seenArgs = append([]string(nil), command.Args[1:]...)
				lines := []string{
					`{"type":"system","subtype":"init","session_id":"s1"}`,
					`{"type":"stream_event","event":{"type":"content_block_start","index":0,"content_block":{"type":"thinking","thinking":""}}}`,
					`{"type":"stream_event","event":{"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":"secret reasoning"}}}`,
					`{"type":"stream_event","event":{"type":"content_block_stop","index":0}}`,
					`{"type":"stream_event","event":{"type":"content_block_start","index":1,"content_block":{"type":"text","text":""}}}`,
					`{"type":"stream_event","event":{"type":"content_block_delta","index":1,"delta":{"type":"text_delta","text":"Let me answer."}}}`,
					`{"type":"stream_event","event":{"type":"content_block_stop","index":1}}`,
					`{"type":"stream_event","event":{"type":"content_block_start","index":2,"content_block":{"type":"tool_use","id":"t1","name":"StructuredOutput","input":{}}}}`,
					`{"type":"stream_event","event":{"type":"content_block_delta","index":2,"delta":{"type":"input_json_delta","partial_json":"{\"speech\":\"Good "}}}`,
					`{"type":"stream_event","event":{"type":"content_block_delta","index":2,"delta":{"type":"input_json_delta","partial_json":"morning!\",\"tool_calls\":[]}"}}}`,
					`{"type":"stream_event","event":{"type":"content_block_stop","index":2}}`,
					`{"type":"result","is_error":false,"result":"","structured_output":{"speech":"Good morning!","tool_calls":[]},"usage":{"input_tokens":15,"cache_read_input_tokens":200,"output_tokens":9},"modelUsage":{"claude-sonnet-4-6":{}}}`,
				}
				_, _ = io.WriteString(command.Stdout, strings.Join(lines, "\n")+"\n")
				return nil
			},
		}
		res := invoker.Invoke(context.Background(), ModelInvokeRequest{
			RuntimeType:  "claude",
			Mode:         ModelInvokeStructured,
			Input:        "say hi",
			OutputSchema: schema,
			SessionKey:   "voice-live:test:0",
			Timeout:      time.Minute,
			OnDelta:      func(chunk string) { gotDeltas = append(gotDeltas, chunk) },
		})
		if res.Outcome != ModelInvokeCompleted || res.StatefulSession || res.Model != "claude-sonnet-4-6" {
			t.Fatalf("unexpected result = %+v", res)
		}
		if res.Text != `{"speech":"Good morning!","tool_calls":[]}` {
			t.Fatalf("res.Text = %q", res.Text)
		}
		if argValue(seenArgs, "--output-format") != "stream-json" || !slices.Contains(seenArgs, "--verbose") || !slices.Contains(seenArgs, "--include-partial-messages") {
			t.Fatalf("streaming args = %q", seenArgs)
		}
		wantDeltas := []string{`{"speech":"Good `, `morning!","tool_calls":[]}`}
		if !slices.Equal(gotDeltas, wantDeltas) {
			t.Fatalf("gotDeltas = %q, want %q", gotDeltas, wantDeltas)
		}
		if res.Usage == nil || res.Usage.InputTokens != 215 || res.Usage.CachedInputTokens != 200 || res.Usage.OutputTokens != 9 {
			t.Fatalf("unexpected usage = %+v", res.Usage)
		}
	})

	t.Run("structured_streams_native_json_text_deltas", func(t *testing.T) {
		var gotDeltas []string
		invoker := ModelInvoker{
			TempBase: filepath.Join(t.TempDir(), "tmp"),
			Lookup: func(_ context.Context, runtimeType string) (ModelInvokeRuntime, bool, error) {
				return ModelInvokeRuntime{
					ExecutablePath: "/fixture/claude",
					Version:        "2.1.309",
					Environment:    map[string]string{"HOME": home, "CLAUDE_CONFIG_DIR": claudeDir, "PATH": "/usr/bin"},
				}, runtimeType == "claude", nil
			},
			Run: func(_ context.Context, command *exec.Cmd) error {
				lines := []string{
					`{"type":"stream_event","event":{"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}}`,
					`{"type":"stream_event","event":{"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"  {\"speech\":\"Fast"}}}`,
					`{"type":"stream_event","event":{"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":" path\",\"tool_calls\":[]}"}}}`,
					`{"type":"result","is_error":false,"result":"{\"speech\":\"Fast path\",\"tool_calls\":[]}","structured_output":{"speech":"Fast path","tool_calls":[]}}`,
				}
				_, _ = io.WriteString(command.Stdout, strings.Join(lines, "\n")+"\n")
				return nil
			},
		}
		res := invoker.Invoke(context.Background(), ModelInvokeRequest{
			RuntimeType:  "claude",
			Mode:         ModelInvokeStructured,
			Input:        "say hi",
			OutputSchema: schema,
			Timeout:      time.Minute,
			OnDelta:      func(chunk string) { gotDeltas = append(gotDeltas, chunk) },
		})
		if res.Outcome != ModelInvokeCompleted {
			t.Fatalf("unexpected result = %+v", res)
		}
		if strings.Join(gotDeltas, "") != `{"speech":"Fast path","tool_calls":[]}` {
			t.Fatalf("joined deltas = %q", strings.Join(gotDeltas, ""))
		}
	})

	t.Run("text_mode_streams_text_deltas_and_preserves_error_result", func(t *testing.T) {
		var gotDeltas []string
		invoker := ModelInvoker{
			TempBase: filepath.Join(t.TempDir(), "tmp"),
			Lookup: func(_ context.Context, runtimeType string) (ModelInvokeRuntime, bool, error) {
				return ModelInvokeRuntime{
					ExecutablePath: "/fixture/claude",
					Version:        "2.1.309",
					Environment:    map[string]string{"HOME": home, "CLAUDE_CONFIG_DIR": claudeDir, "PATH": "/usr/bin"},
				}, runtimeType == "claude", nil
			},
			Run: func(_ context.Context, command *exec.Cmd) error {
				lines := []string{
					`{"type":"stream_event","event":{"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"Hello "}}}`,
					`{"type":"stream_event","event":{"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"world"}}}`,
					`{"type":"result","is_error":false,"result":"Hello world"}`,
				}
				_, _ = io.WriteString(command.Stdout, strings.Join(lines, "\n")+"\n")
				return nil
			},
		}
		res := invoker.Invoke(context.Background(), ModelInvokeRequest{
			RuntimeType: "claude",
			Mode:        ModelInvokeText,
			Input:       "say hi",
			Timeout:     time.Minute,
			OnDelta:     func(chunk string) { gotDeltas = append(gotDeltas, chunk) },
		})
		if res.Outcome != ModelInvokeCompleted || res.Text != "Hello world" || !slices.Equal(gotDeltas, []string{"Hello ", "world"}) {
			t.Fatalf("text streaming res = %+v deltas = %q", res, gotDeltas)
		}
	})
}
