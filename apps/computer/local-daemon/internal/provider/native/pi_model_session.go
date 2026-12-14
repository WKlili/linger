package native

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"maps"
	"path/filepath"
	"strings"
	"sync"
	"time"
	"unicode/utf8"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/platform/privatefs"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider/redact"
	localworkspace "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/workspace"
)

const (
	piModelSessionIdle     = defaultModelSessionIdle
	piModelSessionMaxInput = defaultModelSessionMaxInput
	piModelSessionMaxProcs = defaultModelSessionMaxProcs

	piModelSessionMaxBuffer    = modelSessionMaxBuffer
	piModelSessionPartialBytes = modelSessionPartialBytes
	piModelSessionBlankRun     = modelSessionBlankRun
	piModelSessionAbortWait    = 300 * time.Millisecond
	piWarmupResetBudget        = 5 * time.Second
)

// ErrPiModelSessionBusy reports that the session's resident process is
// answering another call or the session pool is full. The caller runs this
// call on its own.
var ErrPiModelSessionBusy = errors.New("Pi model session is busy")

// ErrPiModelOutputLimit means the session turn exceeded its call's
// MaxOutputChars or output buffer limit and was stopped; the answer carries
// what it streamed.
var ErrPiModelOutputLimit = errors.New("Pi model reply exceeded its output limit")

// PiModelFailureError carries the classified failure metadata reported on a
// failed Pi model session turn.
type PiModelFailureError struct {
	FailureCode string
	ReasonKind  string
	StopReason  string
	Message     string
	Diagnostics RuntimeFailureDiagnostics
}

// Error returns the failure message.
func (e *PiModelFailureError) Error() string { return e.Message }

// PiModelRuntime describes the installed Pi runtime for resident model
// sessions.
type PiModelRuntime struct {
	Executable          string
	Version             string
	Model               string
	Environment         map[string]string
	Dir                 string
	Root                string
	ManagedMCPExtension string
	ConfigDigest        string
	LocalEngine         string
	Logger              *slog.Logger
}

// PiModelCall is one turn in a resident Pi model session.
type PiModelCall struct {
	Session                   string
	ExpectedSessionInstanceID string
	Instructions              string
	Input                     string
	OutputSchema              json.RawMessage
	PiNativeJSONSchema        bool
	Effort                    string
	MaxOutputChars            int
	// Warmup marks a speculative session warm-up call. Excluded from the
	// session signature so subsequent turns reuse the warmed process.
	Warmup bool
	// OnDelta, when non-nil, receives streamed reply chunks as Pi emits them.
	OnDelta func(string)
}

// PiModelAnswer is the final message of a Pi session turn and its per-turn
// token usage.
type PiModelAnswer struct {
	Text              string
	Model             string
	Input             int64
	CachedInput       int64
	CacheWrite        int64
	Output            int64
	Reasoning         int64
	SessionRetained   bool
	SessionInstanceID string
}

// PiModelSessions manages resident tool-free `pi --mode rpc --no-session --no-tools`
// processes for calls that share a Session key. Instructions and optional
// native JSON schema extensions are loaded once at startup and subsequent turns
// reuse the live RPC process in memory without per-turn Node.js startup or
// handshake overhead.
type PiModelSessions struct {
	// Idle stops an unused session after this long without a call; zero uses
	// ten minutes.
	Idle time.Duration
	// MaxInputTokens retires a session once a turn's total input reaches it;
	// zero uses 150,000 capped at 75% of the model's reported context window.
	MaxInputTokens int64
	// MaxProcs caps concurrent resident sessions; zero uses 4.
	MaxProcs int

	pool modelSessionPool[*piModelSession]
}

type piModelSession struct {
	opTemp            *localworkspace.OperationTemp
	proc              *piProcess
	model             string
	localEngine       string
	requestedThinking string
	contextWindow     int
	maxTokens         int
	turns             int
	logger            *slog.Logger
	abortOnce         sync.Once
	stopOnce          sync.Once
}

func piModelSessionSignature(runtime PiModelRuntime, call PiModelCall) string {
	digest := sha256.New()
	modePart := "text"
	if len(bytes.TrimSpace(call.OutputSchema)) > 0 {
		if call.PiNativeJSONSchema {
			modePart = "structured-native"
		} else {
			modePart = "structured"
		}
	}
	envPart := strings.Join(piShapeEnv(childEnvironment(runtime.Environment)), "\x00")
	parts := []string{
		runtime.Executable,
		runtime.Version,
		runtime.Model,
		runtime.Dir,
		runtime.ManagedMCPExtension,
		runtime.ConfigDigest,
		normalizePiLocalEngine(runtime.LocalEngine),
		envPart,
		modePart,
		call.Instructions,
		string(call.OutputSchema),
		strings.TrimSpace(call.Effort),
	}
	for _, part := range parts {
		_, _ = fmt.Fprintf(digest, "%d:%s", len(part), part)
	}
	return hex.EncodeToString(digest.Sum(nil))
}

func (s *PiModelSessions) maxInputFor(contextWindow int) int64 {
	if s.MaxInputTokens > 0 {
		return s.MaxInputTokens
	}
	limit := piModelSessionMaxInput
	if contextWindow > 0 {
		if windowCap := int64(contextWindow) * 3 / 4; windowCap > 0 && windowCap < limit {
			limit = windowCap
		}
	}
	return limit
}

func (s *PiModelSessions) poolConfig() modelSessionPoolConfig[*piModelSession] {
	return modelSessionPoolConfig[*piModelSession]{
		idle:     s.Idle,
		maxProcs: s.MaxProcs,
		busyErr:  ErrPiModelSessionBusy,
		alive: func(sess *piModelSession) bool {
			return sess != nil && sess.proc != nil && sess.proc.alive()
		},
		stop: func(sess *piModelSession) {
			sess.stop()
		},
	}
}

// Run answers one call on its session's resident Pi process, starting one when
// needed. Any failure, limit breach, empty reply, or input-size threshold
// retires the process so the next call starts fresh.
func (s *PiModelSessions) Run(
	ctx context.Context,
	runtime PiModelRuntime,
	call PiModelCall,
) (PiModelAnswer, error) {
	sig := piModelSessionSignature(runtime, call)
	cfg := s.poolConfig()
	entry, err := s.pool.acquire(
		cfg,
		call.Session,
		call.ExpectedSessionInstanceID,
		sig,
		runtime.Root,
		runtime.Logger,
		func() (*piModelSession, error) {
			return startPiModelSession(ctx, runtime, call)
		},
	)
	if err != nil {
		return PiModelAnswer{}, err
	}

	sess := entry.session
	answer, totalInput, cancelTriggered, err := sess.runTurn(ctx, call)

	attemptedWarmupReset := call.Warmup &&
		!cancelTriggered &&
		ctx.Err() == nil &&
		totalInput < s.maxInputFor(sess.contextWindow) &&
		isRecoverableWarmupOutcome(err, answer.Text)
	recoverableWarmup := attemptedWarmupReset && sess.resetForWarmupReuse(ctx)
	shouldRetire := !recoverableWarmup && (err != nil ||
		cancelTriggered ||
		strings.TrimSpace(answer.Text) == "" ||
		totalInput >= s.maxInputFor(sess.contextWindow))
	var stopRetire func(*piModelSession)
	if shouldRetire && (err != nil || cancelTriggered || attemptedWarmupReset) {
		stopRetire = (*piModelSession).abortAndStop
	}
	if recoverableWarmup && err != nil {
		sess.turns++
	}
	answer.SessionRetained, answer.SessionInstanceID = s.pool.release(cfg, entry, shouldRetire, stopRetire)
	return answer, err
}

// Close stops every resident Pi model session and cleans up its temporary
// directories.
func (s *PiModelSessions) Close() {
	s.pool.close((*piModelSession).stop)
}

func startPiModelSession(
	ctx context.Context,
	runtime PiModelRuntime,
	call PiModelCall,
) (*piModelSession, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	if strings.TrimSpace(runtime.Executable) == "" {
		return nil, errors.New("Pi executable path is empty")
	}
	thinking, err := piThinkingLevel(call.Effort)
	if err != nil {
		return nil, err
	}
	if runtime.Model != "" && runtime.Model != piDefaultModel && !IsManagedPiModel(runtime.Model) {
		return nil, ErrPiModelAuthenticationRequired
	}
	opTemp, err := localworkspace.PreparePrivateTemp(runtime.Root, "linger-pi-session-")
	if err != nil {
		return nil, err
	}
	instructionsFile := ""
	if call.Instructions != "" {
		instructionsFile = filepath.Join(opTemp.Path, "instructions.md")
		if err := privatefs.WriteFile(instructionsFile, []byte(call.Instructions), true); err != nil {
			_ = opTemp.Close()
			return nil, fmt.Errorf("write Pi session instructions: %w", err)
		}
	}
	extensionFile := ""
	if call.PiNativeJSONSchema && len(bytes.TrimSpace(call.OutputSchema)) > 0 {
		extensionFile, err = WritePiStructuredOutputExtension(opTemp.Path, call.OutputSchema)
		if err != nil {
			_ = opTemp.Close()
			return nil, fmt.Errorf("write Pi structured output extension: %w", err)
		}
	}
	args := append([]string{"--mode", "rpc", "--no-session", "--no-tools"}, PiRPCResourceArgs(instructionsFile)...)
	if extensionFile != "" {
		args = append(args, "--extension", extensionFile)
	}
	if runtime.Model != "" && runtime.Model != piDefaultModel {
		args = append(args, "--model", runtime.Model)
	}
	if thinking != "" {
		args = append(args, "--thinking", thinking)
	}
	env := runtime.Environment
	if extensionFile != "" && runtime.ManagedMCPExtension != "" {
		env = maps.Clone(runtime.Environment)
		if env == nil {
			env = make(map[string]string, 2)
		}
		piExtensionNodePath(env, runtime.ManagedMCPExtension)
	}
	retainTemp, err := opTemp.Retain()
	if err != nil {
		_ = opTemp.Close()
		return nil, err
	}
	var releaseOnce sync.Once
	releaseResources := func() error {
		var releaseErr error
		releaseOnce.Do(func() {
			releaseErr = retainTemp()
		})
		return releaseErr
	}
	logger := runtime.Logger
	if logger == nil {
		logger = slog.Default()
	}
	profile := Profile{
		Program:             runtime.Executable,
		Env:                 env,
		ManagedMCPExtension: runtime.ManagedMCPExtension,
		Logger:              logger,
	}
	procCtx, procCancel := context.WithCancel(context.Background())
	cmd := ownedCommand(procCtx, profileInvocation(runtime.Executable, nil, env), args...)
	cmd.Dir = runtime.Dir
	cmd.WaitDelay = piChildPipeDrain
	proc, err := piLaunch(profile, cmd)
	if err != nil {
		procCancel()
		_ = releaseResources()
		_ = opTemp.Close()
		return nil, err
	}
	proc.sessionDir = opTemp.Path
	proc.cancel = procCancel
	proc.releaseTemp = releaseResources
	proc.providerEndpoints = piLoadProviderEndpoints(piAgentDirFromEnv(childEnvironment(env)))
	proc.strataPinActive = strings.TrimSpace(env[piStrataPinEnvKey]) != ""
	proc.res.bind(opTemp.Path, profile)
	proc.run()

	sess := &piModelSession{
		opTemp:            opTemp,
		proc:              proc,
		model:             strings.TrimSpace(runtime.Model),
		localEngine:       normalizePiLocalEngine(runtime.LocalEngine),
		requestedThinking: thinking,
		logger:            logger,
	}

	watcher := watchSessionCancel(ctx, sess.stop)
	probeCtx, cancelProbe := context.WithTimeout(ctx, piStartupBudget)
	state, err := proc.call(probeCtx, "get_state", nil, nil)
	var catalog piCatalogState
	if err != nil || json.Unmarshal(state.Data, &catalog) != nil {
		cancelProbe()
		watcher.disarm()
		sess.stop()
		if ctx.Err() != nil {
			return nil, context.Cause(ctx)
		}
		return nil, errors.New("Pi background model state could not be read")
	}
	if !IsManagedPiProvider(catalog.Model.Provider) {
		cancelProbe()
		watcher.disarm()
		sess.stop()
		return nil, ErrPiModelAuthenticationRequired
	}
	if clamped, ok := piStateThinkingLevel(catalog, thinking); ok {
		if _, err := proc.call(probeCtx, "set_thinking_level", map[string]any{"level": clamped}, nil); err != nil {
			cancelProbe()
			watcher.disarm()
			sess.stop()
			if ctx.Err() != nil {
				return nil, context.Cause(ctx)
			}
			return nil, errors.New("Pi background thinking level could not be applied")
		}
	}
	cancelProbe()
	if watcher.disarm() {
		sess.stop()
		if ctx.Err() != nil {
			return nil, context.Cause(ctx)
		}
		return nil, context.Canceled
	}
	if reported := piQualifiedModel(catalog.Model.Provider, catalog.Model.ID); reported != "" {
		sess.model = reported
	}
	sess.contextWindow = piModelPositiveInt(catalog.Model.ContextWindow)
	sess.maxTokens = piModelPositiveInt(catalog.Model.MaxTokens)
	return sess, nil
}

func (s *piModelSession) verifyIdle(ctx context.Context) bool {
	if s == nil || s.proc == nil || !s.proc.alive() {
		return false
	}
	probeCtx, cancel := context.WithTimeout(ctx, piProbeBudget)
	defer cancel()
	reply, err := s.proc.call(probeCtx, "get_state", nil, nil)
	if err != nil {
		return false
	}
	var state piState
	if json.Unmarshal(reply.Data, &state) != nil {
		return false
	}
	return !state.IsStreaming && !state.IsCompacting && state.PendingMessageCount == 0
}

// resetForWarmupReuse verifies the resident Pi process is idle, wipes its
// in-memory transcript with `new_session`, re-verifies idle managed state, and
// reapplies any clamped thinking level before retaining the process for Turn 1.
func (s *piModelSession) resetForWarmupReuse(ctx context.Context) bool {
	if !s.verifyIdle(ctx) {
		return false
	}
	resetCtx, cancel := context.WithTimeout(ctx, piWarmupResetBudget)
	defer cancel()
	reply, err := s.proc.call(resetCtx, "new_session", nil, nil)
	if err != nil {
		return false
	}
	var resetResult *struct {
		Cancelled bool `json:"cancelled"`
	}
	if json.Unmarshal(reply.Data, &resetResult) != nil || resetResult == nil || resetResult.Cancelled {
		return false
	}
	stateReply, err := s.proc.call(resetCtx, "get_state", nil, nil)
	if err != nil {
		return false
	}
	var state piState
	if json.Unmarshal(stateReply.Data, &state) != nil {
		return false
	}
	if state.IsStreaming || state.IsCompacting || state.PendingMessageCount != 0 {
		return false
	}
	if !IsManagedPiProvider(state.Model.Provider) {
		return false
	}
	catalog := piCatalogState{
		Model:         state.Model,
		ThinkingLevel: state.ThinkingLevel,
	}
	if clamped, ok := piStateThinkingLevel(catalog, s.requestedThinking); ok {
		if _, err := s.proc.call(resetCtx, "set_thinking_level", map[string]any{"level": clamped}, nil); err != nil {
			return false
		}
	}
	if reported := piQualifiedModel(state.Model.Provider, state.Model.ID); reported != "" {
		s.model = reported
	}
	if cw := piModelPositiveInt(state.Model.ContextWindow); cw > 0 {
		s.contextWindow = cw
	}
	if mt := piModelPositiveInt(state.Model.MaxTokens); mt > 0 {
		s.maxTokens = mt
	}
	return true
}

func isRecoverableWarmupOutcome(err error, text string) bool {
	if err == nil {
		return strings.TrimSpace(text) == ""
	}
	var failureErr *PiModelFailureError
	if !errors.As(err, &failureErr) || failureErr.FailureCode != "" {
		return false
	}
	return failureErr.ReasonKind == "length" ||
		failureErr.ReasonKind == "no_assistant"
}

func sanitizePiFailureSummary(raw string, maxRunes int) string {
	// Redact before normalizing or truncating so boundary-spanning secrets are never leaked.
	redacted := redact.Text(raw)
	collapsed := strings.Join(strings.Fields(redacted), " ")
	if maxRunes <= 0 || collapsed == "" {
		return ""
	}
	runes := []rune(collapsed)
	if len(runes) <= maxRunes {
		return collapsed
	}
	return string(runes[:maxRunes])
}

func (s *piModelSession) abortAndStop() {
	if s == nil {
		return
	}
	s.abortOnce.Do(func() {
		if s.proc != nil && s.proc.alive() {
			abortCtx, cancel := context.WithTimeout(context.Background(), piModelSessionAbortWait)
			_, _ = s.proc.call(abortCtx, "abort", nil, nil)
			cancel()
		}
	})
	s.stop()
}

func (s *piModelSession) stop() {
	if s == nil {
		return
	}
	s.stopOnce.Do(func() {
		if s.proc != nil {
			confirmed := s.proc.stop()
			if confirmed {
				piResidents.forget(s.proc)
			} else {
				piResidents.hold(s.proc)
			}
		}
		if s.opTemp != nil {
			_ = s.opTemp.Close()
		}
	})
}

type piSessionTurnOutcome struct {
	promptErr error
	settled   bool
}

func (s *piModelSession) runTurn(ctx context.Context, call PiModelCall) (answer PiModelAnswer, totalInput int64, cancelTriggered bool, err error) {
	if s.proc == nil || !s.proc.alive() {
		return PiModelAnswer{Model: s.model}, 0, false, &PiModelFailureError{Message: "Pi session process is no longer running"}
	}
	runCtx, cancel := context.WithCancel(ctx)
	defer cancel()

	watcher := watchSessionCancel(ctx, s.abortAndStop)
	defer func() {
		if watcher.disarm() {
			cancelTriggered = true
		}
	}()

	turn := newPiTurn(runCtx, cancel, s.proc, s.turns > 0, releaseFence{}, s.logger)
	turn.strataPinActive = s.proc.strataPinActive
	turn.localEngine = s.localEngine
	turn.oneShot = true
	turn.contextWindow = s.contextWindow
	turn.maxTokens = s.maxTokens
	if err := s.proc.bind(turn); err != nil {
		return PiModelAnswer{Model: s.model}, 0, watcher.disarm(), err
	}

	doneCh := make(chan piSessionTurnOutcome, 1)
	go func() {
		var outcome piSessionTurnOutcome
		if err := turn.sendPrompt(call.Input); err != nil {
			outcome.promptErr = err
		} else {
			settledCh := turn.settledCh()
			select {
			case <-settledCh:
				outcome.settled = true
			case <-s.proc.closed:
				select {
				case <-settledCh:
					outcome.settled = true
				default:
				}
			case <-runCtx.Done():
			}
			if outcome.settled {
				turn.timing("pi.agent_settled")
			}
		}
		turn.mu.Lock()
		turn.stopping = true
		turn.mu.Unlock()
		s.proc.unbind(turn)
		turn.emitMu.Lock()
		turn.eventsClosed = true
		close(turn.events)
		turn.emitMu.Unlock()
		doneCh <- outcome
	}()

	tracker := newOutputLimitTracker(piModelSessionMaxBuffer, call.MaxOutputChars, piModelSessionBlankRun)
	overflowTriggered := false
	for event := range turn.events {
		if event.Kind != EventText || event.Body == "" {
			continue
		}
		if overflowTriggered {
			continue
		}
		delta := event.Body
		if tracker.observe(delta) {
			overflowTriggered = true
			cancel()
			go s.abortAndStop()
		} else if call.OnDelta != nil {
			call.OnDelta(delta)
		}
	}

	outcome := <-doneCh
	cancelTriggered = watcher.disarm()

	turn.mu.Lock()
	output := turn.output
	failure := turn.failure
	failureCode := turn.failureCode
	diagnostics := turn.diagnostics.clone()
	aborted := turn.aborted
	sawAssistant := turn.sawAssistant
	lengthTruncated := turn.lengthTruncated
	stopReason := turn.stopReason
	usageMap := maps.Clone(turn.usage)
	turn.mu.Unlock()

	var (
		input, cacheRead, cacheWrite, outputTokens, reasoning int64
		reportedModel                                         string
	)
	for modelKey, count := range usageMap {
		if reportedModel == "" && modelKey != "" {
			reportedModel = modelKey
		}
		out := max(count.Output, 0)
		input += max(count.Input, 0) + max(count.CacheRead, 0) + max(count.CacheWrite, 0)
		cacheRead += max(count.CacheRead, 0)
		cacheWrite += max(count.CacheWrite, 0)
		outputTokens += out
		reasoning += min(max(count.Reasoning, 0), out)
	}
	if reportedModel != "" {
		s.model = reportedModel
	} else {
		reportedModel = s.model
	}

	answer = PiModelAnswer{
		Model:       reportedModel,
		Input:       input,
		CachedInput: cacheRead,
		CacheWrite:  cacheWrite,
		Output:      outputTokens,
		Reasoning:   reasoning,
	}

	if ctx.Err() != nil || cancelTriggered {
		answer.Text = tracker.partial(piModelSessionPartialBytes)
		cause := context.Cause(ctx)
		if cause == nil {
			cause = context.Canceled
		}
		return answer, input, true, cause
	}
	if tracker.overflowed {
		answer.Text = tracker.partial(piModelSessionPartialBytes)
		return answer, input, false, ErrPiModelOutputLimit
	}
	logTurnFailure := func(reason, failureDetail string) {
		if s.logger == nil {
			return
		}
		attrs := []any{
			"reason", reason,
			"settled", outcome.settled,
			"aborted", aborted,
			"saw_assistant", sawAssistant,
			"failure_code", failureCode,
			"has_prompt_err", outcome.promptErr != nil,
			"stop_reason", sanitizePiFailureSummary(stopReason, 64),
			"failure", sanitizePiFailureSummary(failureDetail, 256),
		}
		if sanitized := diagnostics.Sanitized(); sanitized != nil {
			if sanitized.Code != "" {
				attrs = append(attrs, "diag_code", sanitized.Code)
			}
			if sanitized.StatusCode != nil {
				attrs = append(attrs, "diag_status", *sanitized.StatusCode)
			}
			if sanitized.ExitCode != nil {
				attrs = append(attrs, "diag_exit", *sanitized.ExitCode)
			}
			if sanitized.Signal != "" {
				attrs = append(attrs, "diag_signal", sanitized.Signal)
			}
		}
		s.logger.Warn("pi.model_session.turn_failed", attrs...)
	}

	if outcome.promptErr != nil {
		msg := outcome.promptErr.Error()
		logTurnFailure("prompt_error", msg)
		answer.Text = tracker.partial(piModelSessionPartialBytes)
		return answer, input, false, &PiModelFailureError{
			ReasonKind: "prompt_error",
			StopReason: stopReason,
			Message:    msg,
		}
	}
	if !outcome.settled {
		msg := failure
		if msg == "" {
			msg = "Pi exited before agent_settled"
		}
		logTurnFailure("unsettled", msg)
		answer.Text = tracker.partial(piModelSessionPartialBytes)
		return answer, input, false, &PiModelFailureError{
			FailureCode: failureCode,
			ReasonKind:  "unsettled",
			StopReason:  stopReason,
			Message:     msg,
			Diagnostics: diagnostics,
		}
	}
	if aborted || failure != "" {
		msg := failure
		if msg == "" {
			msg = "Pi aborted the turn"
		}
		reasonKind := ""
		switch {
		case lengthTruncated || stopReason == "length":
			reasonKind = "length"
		case aborted || stopReason == "aborted":
			reasonKind = "aborted"
		}
		logTurnFailure("aborted_or_failed", msg)
		return answer, input, false, &PiModelFailureError{
			FailureCode: failureCode,
			ReasonKind:  reasonKind,
			StopReason:  stopReason,
			Message:     msg,
			Diagnostics: diagnostics,
		}
	}
	if !sawAssistant {
		msg := "Pi settled without an assistant result"
		logTurnFailure("no_assistant", msg)
		return answer, input, false, &PiModelFailureError{
			ReasonKind: "no_assistant",
			StopReason: stopReason,
			Message:    msg,
		}
	}
	if len(output) > piModelSessionMaxBuffer || (call.MaxOutputChars > 0 && utf8.RuneCountInString(output) > call.MaxOutputChars) {
		answer.Text = truncateBytes(output, piModelSessionPartialBytes)
		return answer, input, false, ErrPiModelOutputLimit
	}
	s.turns++
	answer.Text = output
	return answer, input, false, nil
}
