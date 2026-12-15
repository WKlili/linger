package native

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"strings"
	"sync"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/runtimehistory"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/permission"
)

const piEventBuffer = 256

// piTurn is one Operation on a Pi process. Its Run's events, outcome and
// steering belong to this turn only, never to a later turn of the same
// reused process.
type piTurn struct {
	proc        *piProcess
	id          string
	operationID string
	reused      bool
	oneShot     bool
	// prefillOnly marks a prefill-only prefix warm-up turn so stopReason=length
	// is accepted when the backend stops immediately after prefix prefill.
	prefillOnly       bool
	strataPinActive   bool
	localEngine       string
	contextWindow     int
	maxTokens         int
	requestedThinking string
	fence             releaseFence
	logger            *slog.Logger

	runCtx context.Context
	cancel context.CancelFunc

	events       chan Event
	outcome      chan Outcome
	emitMu       sync.RWMutex
	eventsClosed bool

	steerMu sync.Mutex

	requests  *modelRequestClock
	readiness *ReadinessCounters
	// reviewer judges the calls the managed extension asks about; nil
	// allows them all. dir is the workspace commands are judged in.
	reviewer *permission.Reviewer
	dir      string
	stopHook StopHookFunc

	// steering is the steer waiting for Pi to show its user message; at most
	// one, as steerMu serializes steers.
	steering *piSteering

	mu            sync.Mutex
	settled       chan struct{}
	settledClosed bool
	promptWait    *piPromptWait
	piTurnState
}

type piExecution struct {
	name         string
	lastProgress time.Time
}

// piTurnState is what the event stream has taught the turn so far.
type piTurnState struct {
	loopEnded                 bool
	active                    bool
	stopping                  bool
	running                   bool
	sawAssistant              bool
	aborted                   bool
	compactionAbortRequested  bool
	settleAborted             bool
	modelPending              bool
	prefillPending            bool
	prefillActive             bool
	lengthTruncated           bool
	requestMaxTokens          int
	failure                   string
	failureCode               string
	diagnostics               RuntimeFailureDiagnostics
	output                    string
	textID                    string
	filter                    piMarkupFilter
	anonymousComposition      int
	messageGen                int
	compositions              []piComposition
	openExecutions            map[string]piExecution
	thinkingOpen              bool
	sawThinkingDelta          bool
	thinkingClosed            bool
	usage                     map[string]TokenCount
	lastUsage                 map[string]TokenCount
	compactions               int64
	turnIndex                 int
	sawTurnStart              bool
	deferredToolsLoaded       bool
	pendingKVCache            *piKVCacheMeta
	kvRequestIndex            int
	incompleteResponseRetries int
	transcriptOffset          int64
	turnLinked                bool
	deniedCallIDs             map[string]bool
}

func newPiTurn(runCtx context.Context, cancel context.CancelFunc, p *piProcess, reused bool, fence releaseFence, logger *slog.Logger) *piTurn {
	t := &piTurn{
		proc: p, id: piRandomHex(16), reused: reused, fence: fence, logger: logger,
		runCtx: runCtx, cancel: cancel,
		events:   make(chan Event, piEventBuffer),
		outcome:  make(chan Outcome, 1),
		settled:  make(chan struct{}),
		requests: newModelRequestClock(GranularityDelta),
	}
	t.usage, t.lastUsage = map[string]TokenCount{}, map[string]TokenCount{}
	t.deniedCallIDs = map[string]bool{}
	return t
}

func (t *piTurn) snapshotTranscriptOffset() {
	if t.proc == nil || t.proc.sessionDir == "" || t.proc.sessionID == "" {
		return
	}
	offset := runtimehistory.PiTranscriptOffset(t.proc.sessionDir, t.proc.sessionID)
	t.mu.Lock()
	t.transcriptOffset = offset
	t.turnLinked = false
	t.mu.Unlock()
}

func (t *piTurn) recordTurnLink(force bool) {
	if t.proc == nil || t.proc.sessionDir == "" || t.proc.sessionID == "" || t.id == "" {
		return
	}
	t.mu.Lock()
	if !force && t.turnLinked {
		t.mu.Unlock()
		return
	}
	offset := t.transcriptOffset
	t.mu.Unlock()
	if recorded, err := runtimehistory.RecordPiTurn(t.proc.sessionDir, t.proc.sessionID, t.id, offset); err == nil && recorded {
		t.mu.Lock()
		t.turnLinked = true
		t.mu.Unlock()
	}
}

func (t *piTurn) recordDeniedCall(toolCallID, toolName string) {
	t.mu.Lock()
	defer t.mu.Unlock()
	if toolCallID == "" {
		for id, execution := range t.openExecutions {
			if execution.name == toolName {
				if toolCallID != "" {
					return
				}
				toolCallID = id
			}
		}
	}
	if toolCallID != "" {
		if t.deniedCallIDs == nil {
			t.deniedCallIDs = map[string]bool{}
		}
		t.deniedCallIDs[toolCallID] = true
	}
}

func (t *piTurn) finishExecution(id string) bool {
	t.mu.Lock()
	defer t.mu.Unlock()
	delete(t.openExecutions, id)
	denied := t.deniedCallIDs[id]
	delete(t.deniedCallIDs, id)
	return denied
}

func (t *piTurn) run() *Run {
	return &Run{Events: t.events, Outcome: t.outcome, Steer: t.steer}
}

// timing records one lifecycle observation of this turn.
func (t *piTurn) timing(event string, attrs ...any) {
	recordTiming(t.logger, time.Now(), event, append([]any{"turn_id", t.id, "session_id", t.proc.sessionID}, attrs...)...)
}

// emit blocks until the consumer takes the event or the run context ends.
func (t *piTurn) emit(event Event) {
	t.emitMu.RLock()
	defer t.emitMu.RUnlock()
	if t.eventsClosed || t.runCtx.Err() != nil {
		return
	}
	select {
	case t.events <- event:
	case <-t.runCtx.Done():
	}
}

// deliver closes the event stream and sends the single Outcome.
func (t *piTurn) deliver(outcome Outcome) {
	t.cancel()
	t.emitMu.Lock()
	t.eventsClosed = true
	close(t.events)
	t.emitMu.Unlock()
	t.outcome <- outcome
	close(t.outcome)
}

// settledCh returns the settlement signal for the current prompt pass.
func (t *piTurn) settledCh() <-chan struct{} {
	t.mu.Lock()
	defer t.mu.Unlock()
	return t.settled
}

// markSettled records agent_settled for the current prompt pass.
func (t *piTurn) markSettled(aborted bool) {
	t.mu.Lock()
	defer t.mu.Unlock()
	t.active = false
	if aborted && t.failure == "" {
		// A settle alone cannot confirm which request stopped. A previous
		// tool call may already have set sawAssistant on this turn.
		t.modelPending = false
		t.aborted = true
		t.failure = "Pi aborted the turn"
	}
	if !t.settledClosed {
		t.settleAborted = aborted
		t.settledClosed = true
		close(t.settled)
	}
}

// resetForContinuation prepares the turn to wait for a follow-up prompt pass
// on the same bound Pi process.
func (t *piTurn) resetForContinuation() {
	t.abandonCompositions("canceled")
	t.mu.Lock()
	defer t.mu.Unlock()
	t.settled = make(chan struct{})
	t.settledClosed = false
	t.compactionAbortRequested = false
	t.settleAborted = false
	t.modelPending = false
	t.sawAssistant = false
	t.lengthTruncated = false
	t.requestMaxTokens = 0
	t.turnIndex = 0
	t.sawTurnStart = false
	t.deferredToolsLoaded = false
	t.pendingKVCache = nil
	t.failure = ""
	t.failureCode = ""
	t.diagnostics = RuntimeFailureDiagnostics{}
	t.deniedCallIDs = map[string]bool{}
	clear(t.openExecutions)
}

// live: the turn runs and is not stopping. The caller may hold proc.mu.
func (t *piTurn) live() bool {
	t.mu.Lock()
	defer t.mu.Unlock()
	return t.active && !t.stopping && t.runCtx.Err() == nil
}

// admitted reports whether steering may still write into this turn.
func (t *piTurn) admitted() bool {
	return t.proc.boundTurn() == t && t.live()
}

// piSteering is a steer Pi queued, applied once Pi shows it as a user
// message. The message is matched to our own input bytes, which Pi echoes
// unchanged; no other Pi output is compared.
type piSteering struct {
	input    string
	consumed chan struct{}
}

// steer queues input into the live turn. Pi queues a steer whatever its turn
// does next, so the ack waits until Pi shows the user message. A turn that
// settles first did not apply it; the process is then not parked, so the
// queued input cannot surface in a later turn. Only a lost process or caller
// leaves the outcome uncertain.
func (t *piTurn) steer(ctx context.Context, request SteerRequest) (SteerAck, error) {
	t.steerMu.Lock()
	defer t.steerMu.Unlock()
	if request.ExpectedTurnID != t.id || strings.TrimSpace(request.Input) == "" || !t.admitted() {
		return SteerAck{}, t.steerRefusal(request.ExpectedTurnID)
	}
	steering := &piSteering{input: request.Input, consumed: make(chan struct{})}
	uncertain := func(message string) error {
		return &SteerError{Effect: "uncertain", Reason: "transport", ExpectedTurnID: request.ExpectedTurnID, ActualTurnID: t.id, Message: "Pi steer outcome is uncertain: " + message}
	}
	// The steer is held from the moment it is written, under the write lock
	// that admission is checked with, so Pi cannot show it before it is held
	// and a refused steer never keeps the process from parking.
	reply, err := t.proc.call(ctx, "steer", map[string]any{"message": request.Input}, func() bool {
		if !t.admitted() {
			return false
		}
		t.mu.Lock()
		t.steering = steering
		t.mu.Unlock()
		return true
	})
	if errors.Is(err, errPiNotAdmitted) {
		return SteerAck{}, t.steerRefusal(request.ExpectedTurnID)
	}
	if err != nil {
		return SteerAck{}, uncertain(err.Error())
	}
	var data struct {
		Disposition string `json:"disposition"`
	}
	_ = json.Unmarshal(reply.Data, &data)
	if data.Disposition != "queued" {
		return SteerAck{}, uncertain(fmt.Sprintf("Pi did not queue steer input (disposition %q)", data.Disposition))
	}
	settledCh := t.settledCh()
	notApplied := func() error {
		return &SteerError{Effect: "definitely_not_applied", Reason: "no_active_turn", ExpectedTurnID: request.ExpectedTurnID, ActualTurnID: t.id,
			Message: "Pi ended the turn before applying the steered input"}
	}
	select {
	case <-steering.consumed:
		return SteerAck{TurnID: t.id}, nil
	case <-settledCh:
		select {
		case <-steering.consumed:
			return SteerAck{TurnID: t.id}, nil
		default:
		}
		return SteerAck{}, notApplied()
	case <-t.proc.closed:
		select {
		case <-steering.consumed:
			return SteerAck{TurnID: t.id}, nil
		default:
		}
		select {
		case <-settledCh:
			return SteerAck{}, notApplied()
		default:
		}
		return SteerAck{}, uncertain("Pi exited before showing the steered input")
	case <-ctx.Done():
		select {
		case <-steering.consumed:
			return SteerAck{TurnID: t.id}, nil
		default:
		}
		select {
		case <-settledCh:
			return SteerAck{}, notApplied()
		default:
		}
		return SteerAck{}, uncertain("the steer confirmation was abandoned")
	}
}

// consumeSteer records that Pi showed a user message: when it is the queued
// steer's input, the steer was applied.
func (t *piTurn) consumeSteer(text string) {
	t.mu.Lock()
	defer t.mu.Unlock()
	if t.steering != nil && t.steering.input == text {
		close(t.steering.consumed)
		t.steering = nil
	}
}

func (t *piTurn) observeProviderRequest(payload string) {
	var meta piProviderRequestMeta
	if json.Unmarshal([]byte(payload), &meta) != nil {
		return
	}
	t.mu.Lock()
	active := t.active && !t.stopping
	t.modelPending = active && len(t.openExecutions) == 0
	t.prefillPending = active && len(t.openExecutions) == 0
	t.prefillActive = false
	if meta.RequestMaxTokens > 0 {
		t.requestMaxTokens = meta.RequestMaxTokens
	} else {
		t.requestMaxTokens = 0
	}
	if meta.ModelMaxTokens > 0 {
		t.maxTokens = meta.ModelMaxTokens
	}
	if meta.ContextWindow > 0 {
		t.contextWindow = meta.ContextWindow
	}
	t.mu.Unlock()
	if active {
		t.emit(Event{Kind: EventAwaitingModel, ObservedAt: time.Now()})
	}
}

// maxPrefillProgressCounter matches the Runner Gateway schema safe-integer ceiling.
const maxPrefillProgressCounter int64 = 9007199254740991

func (t *piTurn) observePrefillProgress(payload string) {
	var meta piPrefillProgressMeta
	if json.Unmarshal([]byte(payload), &meta) != nil {
		return
	}
	if meta.Stage != "queued" && meta.Stage != "prefilling" {
		return
	}
	t.mu.Lock()
	eligible := t.active && !t.stopping && t.prefillPending && len(t.openExecutions) == 0 &&
		!t.strataPinActive && normalizePiLocalEngine(t.localEngine) == "polystrata"
	if eligible {
		t.prefillActive = meta.Stage == "prefilling"
	}
	t.mu.Unlock()
	if !eligible {
		return
	}
	progress := &PrefillProgress{Stage: meta.Stage}
	if meta.Stage == "prefilling" {
		if meta.PrefillTotal > 0 && meta.PrefillTotal <= maxPrefillProgressCounter &&
			meta.PrefillDone >= 0 && meta.PrefillDone <= maxPrefillProgressCounter {
			progress.Total = meta.PrefillTotal
			progress.Done = min(meta.PrefillDone, progress.Total)
			if meta.CachedTokens > 0 && meta.CachedTokens <= maxPrefillProgressCounter {
				progress.Cached = meta.CachedTokens
			}
			var pct int
			if meta.Percent != nil {
				pct = min(99, max(0, *meta.Percent))
			} else {
				pct = int(min(99, max(0, (progress.Done*100)/progress.Total)))
			}
			progress.Percent = &pct
		} else if meta.CachedTokens > 0 && meta.CachedTokens <= maxPrefillProgressCounter {
			progress.Cached = meta.CachedTokens
		}
	}
	t.emit(Event{Kind: EventPrefillProgress, PrefillProgress: progress, ObservedAt: time.Now()})
}

func (t *piTurn) observeCompactionFailure(payload string) {
	var meta piCompactionFailureMeta
	if json.Unmarshal([]byte(payload), &meta) != nil || meta.Code != "context_too_long" {
		return
	}
	detail := strings.TrimSpace(meta.Detail)
	if detail == "" {
		detail = "Pi compaction cannot fit within context window"
	}
	t.mu.Lock()
	defer t.mu.Unlock()
	if t.aborted || ((!t.active || t.loopEnded) && t.sawAssistant && t.failure == "") {
		return
	}
	if t.lengthTruncated && t.failureCode != "context_too_long" && meta.Status != "unexecutable" {
		return
	}
	if meta.AbortRequested {
		t.compactionAbortRequested = true
	}
	t.failureCode = "context_too_long"
	t.diagnostics.Code = "contextWindowExceeded"
	if t.failure == "" || !t.sawAssistant {
		t.failure = detail
	}
}

func (t *piTurn) admitIncompleteResponseRetry(payload string) piIncompleteResponseRetryVerdict {
	var meta piIncompleteResponseRetryMeta
	if json.Unmarshal([]byte(payload), &meta) != nil {
		return piIncompleteResponseRetryVerdict{Allow: false}
	}
	maxRun := meta.MaxRunRetries
	if maxRun <= 0 {
		return piIncompleteResponseRetryVerdict{Allow: false}
	}
	t.mu.Lock()
	active := t.active && !t.stopping
	if !active || t.incompleteResponseRetries >= maxRun {
		count := t.incompleteResponseRetries
		t.mu.Unlock()
		return piIncompleteResponseRetryVerdict{Allow: false, RunAttempt: count}
	}
	t.incompleteResponseRetries++
	runAttempt := t.incompleteResponseRetries
	t.mu.Unlock()
	t.requests.ready("", time.Now())
	t.timing(
		"pi.incomplete_response_retry",
		"attempt", meta.Attempt,
		"max_retries", meta.MaxRetries,
		"run_attempt", runAttempt,
		"max_run_retries", maxRun,
		"had_tool_calls", meta.HadToolCalls,
	)
	return piIncompleteResponseRetryVerdict{Allow: true, RunAttempt: runAttempt}
}

func (t *piTurn) observeIncompleteResponseRetry(payload string) {
	var meta piIncompleteResponseRetryMeta
	if json.Unmarshal([]byte(payload), &meta) != nil {
		return
	}
	t.mu.Lock()
	active := t.active && !t.stopping
	t.mu.Unlock()
	if !active {
		return
	}
	t.requests.ready("", time.Now())
	t.timing(
		"pi.incomplete_response_retry",
		"attempt", meta.Attempt,
		"max_retries", meta.MaxRetries,
		"run_attempt", meta.RunAttempt,
		"max_run_retries", meta.MaxRunRetries,
		"had_tool_calls", meta.HadToolCalls,
	)
}

// steerRefusal names the turn now bound to the process, if any.
func (t *piTurn) steerRefusal(expected string) *SteerError {
	actual := ""
	if bound := t.proc.boundTurn(); bound != nil {
		actual = bound.id
	}
	return &SteerError{Effect: "definitely_not_applied", Reason: "no_active_turn", ExpectedTurnID: expected, ActualTurnID: actual, Message: "Pi has no matching active turn"}
}
