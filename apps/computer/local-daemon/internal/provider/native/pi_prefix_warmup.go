package native

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"math"
	"runtime"
	"strings"
)

const piStrataPinEnvKey = "LINGER_PI_STRATA_PIN"

// StrataPinSpec describes the PolyStrata `strata_pin` payload attached to a
// one-shot Pi prefix warm-up turn via LINGER_PI_STRATA_PIN. Resident uses the
// canonical values "ram" (kept in host RAM), "disk" (persisted on SSD with
// lazy on-demand loading), and "cache" (ephemeral KV cache fill with
// prefill_only: true and no long-term pin slot). Only fields accepted by
// PolyStrata's strict request validator are serialized.
type StrataPinSpec struct {
	Name        string `json:"name"`
	PrefillOnly bool   `json:"prefill_only"`
	Resident    string `json:"resident,omitempty"`
	Anchor      string `json:"anchor,omitempty"`
}

// PiPrefixWarmupOptions configures scratch files, Pi child working directory,
// and optional skills directory for a one-shot Pi prefix warm-up turn.
type PiPrefixWarmupOptions struct {
	ScratchDir string
	WorkDir    string
	SkillsDir  string
}

// WarmupPiPrefix runs one tool-0-matching Pi RPC turn with prefill-only KV
// pinning enabled through the managed Pi extension, without writing a session
// file on disk. When effort is non-empty, Pi is launched with the matching
// --thinking level and reconciled against get_state before sending the warm-up
// prompt. When mcpConfig configures managed MCP servers, Pi loads them and
// exposes mcp__* tools in the warm-up turn's tool declarations.
func WarmupPiPrefix(ctx context.Context, profile Profile, dir, instructionsFile, model, effort string, pin StrataPinSpec, mcpConfig json.RawMessage) error {
	_, err := WarmupPiPrefixWithResult(ctx, profile, PiPrefixWarmupOptions{
		ScratchDir: dir,
		WorkDir:    dir,
	}, instructionsFile, model, effort, pin, mcpConfig)
	return err
}

// WarmupPiPrefixWithResult runs one tool-0-matching Pi RPC prefix warm-up turn
// with explicit scratch, working, and optional skills directories, returning
// the total prefilled prompt tokens reported by Pi's turn usage.
func WarmupPiPrefixWithResult(
	ctx context.Context,
	profile Profile,
	opts PiPrefixWarmupOptions,
	instructionsFile, model, effort string,
	pin StrataPinSpec,
	mcpConfig json.RawMessage,
) (int, error) {
	if err := ctx.Err(); err != nil {
		return 0, err
	}
	if err := piCheckExtension(profile.ManagedMCPExtension); err != nil {
		return 0, err
	}
	if strings.TrimSpace(instructionsFile) == "" {
		return 0, errors.New("Pi prefix warm-up requires an instructions file")
	}
	if strings.TrimSpace(model) == "" || model == piDefaultModel {
		return 0, errors.New("Pi prefix warm-up requires a resolved model")
	}
	if strings.TrimSpace(pin.Name) == "" {
		return 0, errors.New("Pi prefix warm-up requires a pin name")
	}
	if pin.Resident == "cache" && !pin.PrefillOnly {
		return 0, errors.New("Pi prefix warm-up resident \"cache\" requires prefill_only")
	}
	scratchDir := strings.TrimSpace(opts.ScratchDir)
	if scratchDir == "" {
		return 0, errors.New("Pi prefix warm-up requires a working directory")
	}
	workDir := strings.TrimSpace(opts.WorkDir)
	if workDir == "" {
		workDir = scratchDir
	}
	skillsDir := strings.TrimSpace(opts.SkillsDir)
	thinking, err := piThinkingLevel(strings.ToLower(strings.TrimSpace(effort)))
	if err != nil {
		return 0, err
	}
	pinJSON, err := json.Marshal(pin)
	if err != nil {
		return 0, fmt.Errorf("encode Pi strata_pin payload: %w", err)
	}
	if err := ctx.Err(); err != nil {
		return 0, err
	}
	var mcp piMCPWiring
	if len(bytes.TrimSpace(mcpConfig)) > 0 {
		if mcp, err = piPrepareMCP(mcpConfig, profile.ManagedMCPExtension, scratchDir); err != nil {
			return 0, err
		}
		defer mcp.remove()
	}
	program, err := piResolveProgram(profile.Program)
	if err != nil {
		return 0, err
	}
	if profile.Logger == nil {
		profile.Logger = slog.Default()
	}

	env := make(map[string]string, len(profile.Env)+4)
	for key, value := range profile.Env {
		env[key] = value
	}
	env[piStrataPinEnvKey] = string(pinJSON)
	piExtensionNodePath(env, profile.ManagedMCPExtension)
	hasWindowsGitBash := runtime.GOOS == "windows" && strings.TrimSpace(profile.WindowsGitBashPath) != ""
	if hasWindowsGitBash {
		env[piGitBashPathEnvKey] = strings.TrimSpace(profile.WindowsGitBashPath)
	}
	tools := piBaseToolsFor(runtime.GOOS, hasWindowsGitBash)
	if mcp.wired() {
		env[piMCPConfigEnvKey] = mcp.configPath
		tools += ",tool_search,mcp__*"
	}

	args := append([]string{"--mode", "rpc", "--no-session"}, PiRPCResourceArgs(instructionsFile)...)
	args = append(args, "--model", model)
	if thinking != "" {
		args = append(args, "--thinking", thinking)
	}
	if skillsDir != "" {
		args = append(args, "--skill", skillsDir)
	}
	args = append(args, "--extension", profile.ManagedMCPExtension, "--tools", tools)

	if err := ctx.Err(); err != nil {
		return 0, err
	}
	procCtx, stop := context.WithCancel(context.Background())
	defer stop()
	cmd := ownedCommand(procCtx, profileInvocation(program, nil, env), args...)
	cmd.Dir, cmd.WaitDelay = workDir, piChildPipeDrain
	proc, err := piLaunch(profile, cmd)
	if err != nil {
		return 0, err
	}
	proc.sessionDir, proc.cancel = scratchDir, stop
	proc.strataPinActive = true
	proc.providerEndpoints = piLoadProviderEndpoints(piAgentDirFromEnv(childEnvironment(env)))
	proc.res.bind(workDir, profile)
	proc.run()
	defer func() {
		if proc.stop() {
			piResidents.forget(proc)
		} else {
			piResidents.hold(proc)
		}
	}()

	probeCtx, cancelProbe := context.WithTimeout(ctx, piStartupBudget)
	state, err := proc.call(probeCtx, "get_state", nil, nil)
	if err != nil {
		cancelProbe()
		return 0, fmt.Errorf("Pi prefix warm-up state could not be read: %w", err)
	}
	var catalog piCatalogState
	unmarshalErr := json.Unmarshal(state.Data, &catalog)
	if thinking != "" && pin.Resident != "cache" {
		if unmarshalErr != nil {
			cancelProbe()
			return 0, fmt.Errorf("Pi prefix warm-up state could not be parsed for effort %q: %w", effort, unmarshalErr)
		}
		if err := reconcileExplicitWarmupThinking(probeCtx, proc, catalog, model, effort, thinking); err != nil {
			cancelProbe()
			return 0, err
		}
	} else if unmarshalErr == nil {
		if clamped, ok := piStateThinkingLevel(catalog, thinking); ok {
			if _, err := proc.call(probeCtx, "set_thinking_level", map[string]any{"level": clamped}, nil); err != nil {
				cancelProbe()
				return 0, fmt.Errorf("Pi prefix warm-up thinking level could not be applied: %w", err)
			}
		}
	}
	cancelProbe()

	runCtx, cancel := context.WithCancel(ctx)
	defer cancel()
	turn := newPiTurn(runCtx, cancel, proc, false, releaseFence{}, profile.Logger)
	turn.operationID = profile.TaskID
	turn.oneShot = true
	turn.strataPinActive = true
	turn.localEngine = normalizePiLocalEngine(profile.LocalEngine)
	// Prefill-only warm-up stops generation right after prefilling the static
	// prefix, so backends may legitimately emit stopReason="length".
	turn.prefillOnly = pin.PrefillOnly
	if err := proc.bind(turn); err != nil {
		return 0, err
	}
	go turn.drive(".")
	for range turn.events {
	}
	outcome := <-turn.outcome
	if outcome.Status != statusCompleted {
		if outcome.Error != "" {
			return 0, fmt.Errorf("Pi prefix warm-up %s: %s", outcome.Status, outcome.Error)
		}
		return 0, fmt.Errorf("Pi prefix warm-up finished with status %s", outcome.Status)
	}
	var totalPromptTokens int64
	for _, count := range outcome.Usage {
		promptTokens := piSaturatingAddInt64(piSaturatingAddInt64(count.Input, count.CacheRead), count.CacheWrite)
		totalPromptTokens = piSaturatingAddInt64(totalPromptTokens, promptTokens)
	}
	if totalPromptTokens > math.MaxInt {
		totalPromptTokens = math.MaxInt
	}
	return int(totalPromptTokens), nil
}

// reconcileExplicitWarmupThinking fails closed when an explicit warm-up effort
// is unsupported or clamped by Pi's active model profile so a disk pin is never
// stored under a mismatched effort slot name.
func reconcileExplicitWarmupThinking(
	ctx context.Context,
	proc *piProcess,
	catalog piCatalogState,
	model, effort, requestedThinking string,
) error {
	if strings.TrimSpace(catalog.Model.ID) == "" {
		return fmt.Errorf("Pi prefix warm-up get_state omitted active model for effort %q", effort)
	}
	wantCanonical := canonicalEffortName(requestedThinking)
	if catalog.Model.Reasoning {
		support := piEffortSupport(catalog.Model.ThinkingLevelMap, "")
		if support == nil {
			return fmt.Errorf("Pi model %q has no thinking capability map for warm-up effort %q", model, effort)
		}
		clamped := piClampThinkingToSupport(requestedThinking, support)
		if canonicalEffortName(clamped) != wantCanonical {
			return fmt.Errorf("Pi model %q does not support warm-up effort %q (effective level %q)", model, effort, clamped)
		}
	} else if wantCanonical != "none" {
		return fmt.Errorf("Pi model %q does not support reasoning for warm-up effort %q", model, effort)
	}
	if canonicalEffortName(catalog.ThinkingLevel) == wantCanonical {
		return nil
	}
	if _, err := proc.call(ctx, "set_thinking_level", map[string]any{"level": requestedThinking}, nil); err != nil {
		return fmt.Errorf("Pi prefix warm-up thinking level %q could not be applied: %w", requestedThinking, err)
	}
	verifyState, err := proc.call(ctx, "get_state", nil, nil)
	if err != nil {
		return fmt.Errorf("Pi prefix warm-up state verification failed for effort %q: %w", effort, err)
	}
	var updated piCatalogState
	if err := json.Unmarshal(verifyState.Data, &updated); err != nil {
		return fmt.Errorf("Pi prefix warm-up state verification returned invalid JSON for effort %q: %w", effort, err)
	}
	if canonicalEffortName(updated.ThinkingLevel) != wantCanonical {
		return fmt.Errorf("Pi prefix warm-up thinking level mismatch: requested %q, effective %q", requestedThinking, updated.ThinkingLevel)
	}
	return nil
}
