package native

import (
	"context"
	_ "embed"
	"encoding/json"
	"errors"
	"log/slog"
	"maps"
	"path/filepath"
	"strings"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/platform/privatefs"
)

//go:embed pi_structured_output.mjs
var piStructuredOutputExtensionSource []byte

// WritePiStructuredOutputExtension writes the request options and the embedded minimal
// before_provider_request extension into scratchDir and returns the extension
// path to pass to `pi --extension`.
func WritePiStructuredOutputExtension(scratchDir string, schema json.RawMessage, reasoningBudget int) (string, error) {
	if err := privatefs.EnsureDir(scratchDir); err != nil {
		return "", err
	}
	options, err := json.Marshal(struct {
		Schema                json.RawMessage `json:"schema"`
		ReasoningBudgetTokens int             `json:"reasoning_budget_tokens,omitempty"`
	}{schema, reasoningBudget})
	if err != nil {
		return "", err
	}
	if err := privatefs.WriteFile(filepath.Join(scratchDir, "structured.json"), options, true); err != nil {
		return "", err
	}
	extPath := filepath.Join(scratchDir, "pi_structured_output.mjs")
	if err := privatefs.WriteFile(extPath, piStructuredOutputExtensionSource, true); err != nil {
		return "", err
	}
	return extPath, nil
}

// InvokePiModel runs a single tool-free RPC turn on Pi, using model when
// specified (or Pi's default model when omitted), with the same Pi profile
// and event handling as managed execution but no persistent session. scratchDir
// isolates per-call residency tracking when callers share an empty working
// directory. It returns the model Pi ran.
func InvokePiModel(ctx context.Context, profile Profile, dir, scratchDir, instructionsFile, model, prompt, effort string) (Outcome, string, error) {
	return InvokePiModelWithExtension(ctx, profile, dir, scratchDir, instructionsFile, "", model, prompt, effort)
}

// InvokePiModelWithExtension runs a single tool-free RPC turn on Pi and
// optionally loads extensionFile (used to inject native response_format
// json_schema for managed local llama.cpp models).
func InvokePiModelWithExtension(ctx context.Context, profile Profile, dir, scratchDir, instructionsFile, extensionFile, model, prompt, effort string) (outcome Outcome, reportedModel string, err error) {
	return InvokePiModelStreaming(ctx, profile, dir, scratchDir, instructionsFile, extensionFile, model, prompt, effort, nil)
}

// InvokePiModelStreaming runs a single tool-free RPC turn on Pi, optionally
// loading extensionFile and forwarding incremental text chunks to onDelta.
func InvokePiModelStreaming(ctx context.Context, profile Profile, dir, scratchDir, instructionsFile, extensionFile, model, prompt, effort string, onDelta func(string)) (outcome Outcome, reportedModel string, err error) {
	thinking, err := piThinkingLevel(effort)
	if err != nil {
		return Outcome{}, "", err
	}
	if model != "" && model != piDefaultModel && !IsManagedPiModel(model) {
		return Outcome{}, "", ErrPiModelAuthenticationRequired
	}
	args := append([]string{"--mode", "rpc", "--no-session", "--no-tools"}, PiRPCResourceArgs(instructionsFile)...)
	if extensionFile != "" {
		args = append(args, "--extension", extensionFile)
	}
	if model != "" && model != piDefaultModel {
		args = append(args, "--model", model)
	}
	if thinking != "" {
		args = append(args, "--thinking", thinking)
	}
	profile.Logger = slog.Default()
	env := profile.Env
	if extensionFile != "" && profile.ManagedMCPExtension != "" {
		env = maps.Clone(profile.Env)
		if env == nil {
			env = make(map[string]string, 2)
		}
		piExtensionNodePath(env, profile.ManagedMCPExtension)
	}
	procCtx, stop := context.WithCancel(context.Background())
	defer stop()
	var releaseTemp func() error
	if profile.RetainProcessTemp != nil {
		var retainErr error
		if releaseTemp, retainErr = profile.RetainProcessTemp(); retainErr != nil {
			return Outcome{}, "", retainErr
		}
	}
	cmd := ownedCommand(procCtx, profileInvocation(profile.Program, nil, env), args...)
	cmd.Dir, cmd.WaitDelay = dir, piChildPipeDrain
	proc, err := piLaunch(profile, cmd)
	if err != nil {
		if releaseTemp != nil {
			_ = releaseTemp()
		}
		return Outcome{}, "", err
	}
	residencyKey := scratchDir
	if residencyKey == "" {
		residencyKey = dir
	}
	proc.sessionDir, proc.cancel, proc.releaseTemp = residencyKey, stop, releaseTemp
	proc.providerEndpoints = piLoadProviderEndpoints(piAgentDirFromEnv(childEnvironment(env)))
	proc.strataPinActive = strings.TrimSpace(env[piStrataPinEnvKey]) != ""
	proc.res.bind(residencyKey, profile)
	proc.run()
	defer func() {
		confirmed := proc.stop()
		if confirmed {
			piResidents.forget(proc)
		} else {
			piResidents.hold(proc)
		}
		outcome.ExitConfirmed = confirmed
		outcome.ExitUnconfirmed = !confirmed
	}()

	probeCtx, cancelProbe := context.WithTimeout(ctx, piStartupBudget)
	state, err := proc.call(probeCtx, "get_state", nil, nil)
	var catalog piCatalogState
	if err != nil || json.Unmarshal(state.Data, &catalog) != nil {
		cancelProbe()
		return Outcome{}, "", errors.New("Pi background model state could not be read")
	}
	if !IsManagedPiProvider(catalog.Model.Provider) {
		cancelProbe()
		return Outcome{}, "", ErrPiModelAuthenticationRequired
	}
	if clamped, ok := piStateThinkingLevel(catalog, thinking); ok {
		if _, err := proc.call(probeCtx, "set_thinking_level", map[string]any{"level": clamped}, nil); err != nil {
			cancelProbe()
			return Outcome{}, "", errors.New("Pi background thinking level could not be applied")
		}
	}
	cancelProbe()
	reportedModel = piQualifiedModel(catalog.Model.Provider, catalog.Model.ID)
	runCtx, cancel := context.WithCancel(ctx)
	defer cancel()
	turn := newPiTurn(runCtx, cancel, proc, false, releaseFence{}, profile.Logger)
	turn.operationID = profile.TaskID
	turn.strataPinActive = proc.strataPinActive
	turn.localEngine = normalizePiLocalEngine(profile.LocalEngine)
	turn.oneShot = true
	turn.contextWindow = piModelPositiveInt(catalog.Model.ContextWindow)
	turn.maxTokens = piModelPositiveInt(catalog.Model.MaxTokens)
	if err := proc.bind(turn); err != nil {
		return Outcome{}, "", err
	}
	go turn.drive(prompt)
	for event := range turn.events {
		if onDelta != nil && event.Kind == EventText && event.Body != "" {
			onDelta(event.Body)
		}
	}
	return <-turn.outcome, reportedModel, nil
}
