package native

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"maps"
	"strings"
	"time"
)

const (
	piStatusCancelled  = "cancelled"
	piStartupBudget    = 30 * time.Second
	piCompactionBudget = 10 * time.Minute
	piProbeBudget      = 2 * time.Second
)

var piAbortBudget = 2 * time.Second

// drive runs the startup exchange, waits for the turn to settle (and runs any
// stop-hook continuation on the same bound Pi process), then parks the process
// or stops it, and delivers the single Outcome.
func (t *piTurn) drive(prompt string) {
	began := time.Now()
	status, failure, startupFailureCode := statusCompleted, "", ""
	settled := false
	if err := t.startup(prompt); err != nil {
		status, failure = statusFailed, err.Error()
		if errors.Is(err, ErrPiModelAuthenticationRequired) {
			startupFailureCode = "authentication_required"
		}
	} else {
		stopHookActive := false
		for {
			settled = false
			settledCh := t.settledCh()
			select {
			case <-settledCh:
				settled = true
			case <-t.proc.closed:
				select {
				case <-settledCh:
					settled = true
				default:
				}
			case <-t.runCtx.Done():
			}
			if !settled {
				break
			}
			t.timing("pi.agent_settled")
			if t.stopHook == nil || t.oneShot {
				break
			}
			t.mu.Lock()
			clean := t.failure == "" && t.sawAssistant && t.steering == nil
			t.mu.Unlock()
			if !clean || t.runCtx.Err() != nil || !t.proc.alive() {
				break
			}
			decision := t.stopHook(t.runCtx, StopHookRequest{
				Runtime:        "pi",
				StopHookActive: stopHookActive,
			})
			reason := strings.TrimSpace(decision.Reason)
			if decision.Action != "block" || reason == "" || t.runCtx.Err() != nil || !t.proc.alive() {
				break
			}
			t.resetForContinuation()
			stopHookActive = true
			if err := t.sendPrompt(reason); err != nil {
				settled = false
				status, failure = statusFailed, err.Error()
				break
			}
		}
	}
	t.mu.Lock()
	t.stopping = true
	streamFailure, aborted := t.failure, t.aborted
	t.mu.Unlock()
	interrupted := t.runCtx.Err() != nil && !settled
	switch {
	case interrupted:
		status, failure = piInterruption(t.runCtx)
	case status == statusCompleted && !settled:
		status, failure = statusFailed, "Pi exited before agent_settled"
		if aborted {
			status, failure = statusAborted, streamFailure
		} else if streamFailure != "" {
			failure = streamFailure
		}
	}
	t.recordTurnLink(true)
	if status == statusCompleted && settled && t.park(began) {
		return
	}
	t.finish(began, status, failure, startupFailureCode, interrupted)
}

// startup checks the session identity of a fresh process, then submits the
// prompt. A reused process already passed the idle probe.
func (t *piTurn) startup(prompt string) error {
	if !t.reused && !t.oneShot {
		ctx, cancel := context.WithTimeout(t.runCtx, piStartupBudget)
		defer cancel()
		state, err := t.proc.sessionState(ctx)
		if err != nil {
			return err
		}
		window := piModelPositiveInt(state.Model.ContextWindow)
		maxTokens := piModelPositiveInt(state.Model.MaxTokens)
		if window > 0 || maxTokens > 0 {
			t.mu.Lock()
			if window > 0 {
				t.contextWindow = window
			}
			if maxTokens > 0 {
				t.maxTokens = maxTokens
			}
			t.mu.Unlock()
		}
		t.timing("pi.get_state_ok")
		if err := t.proc.applyThinkingLevel(ctx, state, t.requestedThinking); err != nil {
			return err
		}
	}
	t.snapshotTranscriptOffset()
	return t.sendPrompt(prompt)
}

type piPromptWait struct {
	changed    chan struct{}
	compacting bool
	changedAt  time.Time
}

func (t *piTurn) promptCompaction(active bool, observed time.Time) {
	t.mu.Lock()
	defer t.mu.Unlock()
	w := t.promptWait
	if w == nil || w.compacting == active {
		return
	}
	w.compacting, w.changedAt = active, observed
	select {
	case w.changed <- struct{}{}:
	default:
	}
}

func (t *piTurn) sendPrompt(prompt string) error {
	return t.sendPromptWithBudgets(prompt, piStartupBudget, piCompactionBudget)
}

func (t *piTurn) sendPromptWithBudgets(prompt string, startup, ceiling time.Duration) error {
	writeCtx, cancel := context.WithTimeout(t.runCtx, startup)
	w := &piPromptWait{changed: make(chan struct{}, 1)}
	defer func() {
		cancel()
		t.mu.Lock()
		t.promptWait = nil
		t.mu.Unlock()
	}()
	admit := func() bool {
		t.mu.Lock()
		defer t.mu.Unlock()
		if writeCtx.Err() != nil {
			return false
		}
		t.promptWait = w
		return true
	}
	reply, err := t.proc.callWithWait(writeCtx, "prompt", map[string]any{"message": prompt}, admit, func(replies <-chan piReply) (piReply, error) {
		writtenAt := time.Now()
		timer := time.NewTimer(startup)
		defer timer.Stop()
		for {
			t.mu.Lock()
			deadline := writtenAt.Add(startup)
			if w.compacting {
				// All compactions before this reply share one ceiling.
				deadline = writtenAt.Add(ceiling)
			} else if w.changedAt.After(writtenAt) {
				deadline = w.changedAt.Add(startup)
			}
			t.mu.Unlock()
			remaining := time.Until(deadline)
			if remaining <= 0 {
				return piReply{}, context.DeadlineExceeded
			}
			timer.Reset(remaining)
			select {
			case reply := <-replies:
				return reply, nil
			case <-t.runCtx.Done():
				return piReply{}, t.runCtx.Err()
			case <-t.proc.closed:
				return piReply{}, t.proc.closedError()
			case <-w.changed:
			case <-timer.C:
			}
		}
	})
	if err != nil {
		return fmt.Errorf("Pi prompt did not start: %w", err)
	}
	var started struct {
		Disposition string `json:"disposition"`
	}
	_ = json.Unmarshal(reply.Data, &started)
	if started.Disposition != "started" {
		return fmt.Errorf("Pi prompt did not start (disposition %q)", started.Disposition)
	}
	t.timing("pi.prompt_ok")
	return nil
}

func piInterruption(ctx context.Context) (string, string) {
	if errors.Is(context.Cause(ctx), errRunBudgetExpired) || errors.Is(ctx.Err(), context.DeadlineExceeded) {
		return statusTimeout, "operation timed out"
	}
	return piStatusCancelled, "operation cancelled"
}

// park keeps a cleanly settled process for the next turn on its session.
// The Outcome then goes out while Pi still runs, with neither exit flag.
func (t *piTurn) park(began time.Time) bool {
	p := t.proc
	t.mu.Lock()
	clean := t.failure == "" && t.sawAssistant && t.steering == nil
	t.mu.Unlock()
	if p.shape == nil || !clean || p.res.isStopping() || t.runCtx.Err() != nil || !p.alive() || !piResidents.enabled() {
		return false
	}
	// Steer admission is closed, so no new input can overtake the probe.
	probeCtx, cancel := context.WithTimeout(context.Background(), piProbeBudget)
	err := p.probeIdle(probeCtx)
	cancel()
	if err != nil {
		return false
	}
	p.mu.Lock()
	if t.runCtx.Err() != nil || p.res.isStopping() || p.turn != t {
		p.mu.Unlock()
		return false
	}
	p.turn = nil
	p.mu.Unlock()
	p.front.Unbind()
	outcome := t.outcomeFor(began, statusCompleted, "")
	if !piResidents.park(p, t.fence, false, t.logger, t.readiness) {
		return false
	}
	t.timing("pi.turn.parked")
	t.deliver(outcome)
	return true
}

// finish stops the process and reports how the turn ended. An unconfirmed
// exit holds the process in the table so no spawn reuses its session.
func (t *piTurn) finish(began time.Time, status, failure, startupFailureCode string, interrupted bool) {
	p := t.proc
	// Skip abortQueue when startup failed with a pre-prompt rejection so we do
	// not synthesize an abort turn on an idle process.
	abortAccepted := status != statusCompleted && startupFailureCode == "" && t.abortQueue()
	// Closing stdin during stop can make Pi exit cleanly without emitting agent_settled.
	endedBeforeStop := piDone(p.closed) || piDone(p.exited)
	confirmed := p.stop()
	if confirmed && status == piStatusCancelled {
		t.mu.Lock()
		hasResult, running := t.settledClosed || t.aborted, t.running
		t.mu.Unlock()
		if hasResult {
			status, failure = t.settledStatus(abortAccepted)
		} else if running && endedBeforeStop && !p.terminated.Load() {
			status, failure = statusFailed, "Pi exited before agent_settled"
			interrupted = false
		}
	} else if status == statusCompleted {
		status, failure = t.settledStatus(false)
	}
	if (status == statusAborted || status == piStatusCancelled) && p.waitErr != nil && !p.terminated.Load() {
		status, failure = statusFailed, "Pi exited unsuccessfully: "+p.waitErr.Error()
		interrupted = false
	}
	outcome := t.outcomeFor(began, status, failure)
	if status == statusFailed && startupFailureCode != "" {
		outcome.FailureCode = startupFailureCode
	}
	outcome.ExitConfirmed, outcome.ExitUnconfirmed = confirmed, !confirmed
	if status == statusFailed && !interrupted && !p.terminated.Load() && p.cmd != nil {
		mergeProcessExitDiagnostics(&outcome.Diagnostics, p.cmd.ProcessState)
	}
	p.unbind(t)
	if confirmed {
		piResidents.forget(p)
	} else {
		piResidents.hold(p)
	}
	t.timing("pi.cleanup_completed", "code", status)
	t.deliver(outcome)
}

func (t *piTurn) outcomeFor(began time.Time, status, failure string) Outcome {
	outcome := Outcome{Status: status, Error: failure, SessionID: t.proc.sessionID, TurnID: t.id}
	t.mu.Lock()
	outcome.Output = t.output
	outcome.StopReason = t.stopReason
	outcome.Usage, outcome.LastUsage = maps.Clone(t.usage), maps.Clone(t.lastUsage)
	compactions := t.compactions
	if status != statusCompleted {
		outcome.PublicDetail = failure
		if status == statusFailed && t.failure != "" && failure == t.failure {
			outcome.FailureCode = t.failureCode
			outcome.Diagnostics = t.diagnostics.clone()
		}
		switch {
		case t.lengthTruncated || t.stopReason == "length":
			outcome.InternalReason = "length"
		case status == statusAborted || t.aborted || t.stopReason == "aborted":
			outcome.InternalReason = "aborted"
		case !t.settledClosed:
			outcome.InternalReason = "unsettled"
		case !t.sawAssistant && t.failure == "":
			outcome.InternalReason = "no_assistant"
		}
	}
	t.mu.Unlock()
	outcome.CompactionCount = &compactions
	outcome.ElapsedMs = time.Since(began).Milliseconds()
	return outcome
}

// abortQueue clears queued steering before aborting and reports whether Pi
// accepted the abort while the turn was still pending.
func (t *piTurn) abortQueue() bool {
	deadline := time.Now().Add(piAbortBudget)
	budget, endBudget := context.WithDeadline(context.Background(), deadline)
	defer endBudget()
	_, _ = t.proc.call(budget, "clear_queue", nil, nil)
	if budget.Err() != nil {
		return false
	}
	// An aborted assistant message may precede a slow extension's settle hook.
	// Keep the RPC open for a bounded grace period to receive Pi's actual verdict.
	ctx, cancel := context.WithDeadline(context.Background(), deadline.Add(piExitWait))
	defer cancel()
	stopTimer := context.AfterFunc(budget, func() {
		t.mu.Lock()
		aborted := t.aborted
		t.mu.Unlock()
		if !aborted {
			cancel()
		}
	})
	defer stopTimer()
	_, err := t.proc.call(ctx, "abort", nil, func() bool {
		t.mu.Lock()
		defer t.mu.Unlock()
		// Pi can report its own interruption while clear_queue is in flight.
		return !t.aborted && !t.settledClosed
	})
	return err == nil
}

// settledStatus decides a turn that settled normally, after the stop.
func (t *piTurn) settledStatus(abortAccepted bool) (string, string) {
	t.mu.Lock()
	failure, aborted, compactionAbortRequested, sawAssistant := t.failure, t.aborted, t.compactionAbortRequested, t.sawAssistant
	// An idle Pi also accepts abort. Only an aborted settle attributes it to this turn.
	cancelled := abortAccepted && t.settleAborted
	t.mu.Unlock()
	p := t.proc
	switch {
	case cancelled:
		return piStatusCancelled, "operation cancelled"
	case compactionAbortRequested:
		return statusFailed, failure
	case aborted:
		return statusAborted, failure
	case failure != "":
		return statusFailed, failure
	case !sawAssistant:
		return statusFailed, "Pi settled without an assistant result"
	case p.waitErr != nil:
		return statusFailed, "Pi exited unsuccessfully: " + p.waitErr.Error()
	}
	if !t.oneShot {
		if err := piValidateSession(p.sessionDir, p.sessionID, p.contextDir); err != nil {
			return statusFailed, err.Error()
		}
	}
	return statusCompleted, ""
}
