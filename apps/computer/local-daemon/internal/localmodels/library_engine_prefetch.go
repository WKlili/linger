package localmodels

import (
	"bufio"
	"bytes"
	"context"
	"io"
	"log/slog"
	"os"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/process"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider/redact"
	wire "github.com/simplexai-labs/linger/contracts-go/runnergateway"
)

const (
	maxPrefetchStageLogBytes = 16 << 20
	prefetchYieldWaitBudget  = 2 * time.Second
)

type bgPrefetchStageHandle struct {
	cancel func()
	done   chan struct{}
}

// libraryPrefetchState coordinates background --stage-only preemption with
// user-initiated Library actions and KitUpdater Apply/Rollback without nesting
// locks with Library.mu.
type libraryPrefetchState struct {
	mu           sync.Mutex
	activeHandle *bgPrefetchStageHandle
	userOpCount  int
}

type prefetchStageStatus string

const (
	prefetchStageStaged   prefetchStageStatus = "staged"
	prefetchStageSkipped  prefetchStageStatus = "skipped"
	prefetchStageDeferred prefetchStageStatus = "deferred"
	prefetchStageYielded  prefetchStageStatus = "yielded"
	prefetchStageCanceled prefetchStageStatus = "canceled"
	prefetchStageFailed   prefetchStageStatus = "failed"
)

type prefetchStageOutcome struct {
	status   prefetchStageStatus
	reason   string
	userBusy bool
}

func isEngineUpdateAlreadyStaged(eu *wire.LocalModelEngineUpdate) bool {
	return eu != nil &&
		eu.DownloadBytes != nil && *eu.DownloadBytes == 0 &&
		eu.DiskDeltaBytes != nil && *eu.DiskDeltaBytes == 0
}

func effectivePrefetchModelState(model wire.LocalModel) string {
	if model.State == "loading" && model.ConcurrencyProbing != nil && *model.ConcurrencyProbing {
		return "loaded"
	}
	return model.State
}

func hasLoadedPolyStrataModel(models []wire.LocalModel) bool {
	for _, model := range models {
		if effectivePrefetchModelState(model) == "loaded" && isPolyStrataEngine(normalizeEngineName(model.Engine)) {
			return true
		}
	}
	return false
}

func shouldDeferWindowsPolyStrataLiveVenv(goos string, model wire.LocalModel, anyLoadedPolyStrata, supportsVersionedStaging bool) bool {
	return goos == "windows" &&
		!supportsVersionedStaging &&
		isPolyStrataEngine(normalizeEngineName(model.Engine)) &&
		(anyLoadedPolyStrata || effectivePrefetchModelState(model) == "loaded")
}

// yieldBackgroundPrefetchStage cancels any active background --stage-only
// subprocess owned by l and waits briefly for it to exit so user-initiated
// actions and KitUpdater Apply/Rollback never race with background staging.
func (l *Library) yieldBackgroundPrefetchStage(ctx context.Context) {
	if l == nil {
		return
	}
	l.prefetchStage.mu.Lock()
	handle := l.prefetchStage.activeHandle
	l.prefetchStage.mu.Unlock()
	waitPrefetchHandleDone(ctx, handle)
}

// beginUserPrefetchPreemption blocks new background --stage-only launches and
// preempts any in-flight background stage until the returned release callback
// runs. Used by non-preLaunch user actions (ActionUnload and ActionRemove).
func (l *Library) beginUserPrefetchPreemption(ctx context.Context) func() {
	if l == nil {
		return func() {}
	}
	l.prefetchStage.mu.Lock()
	l.prefetchStage.userOpCount++
	handle := l.prefetchStage.activeHandle
	l.prefetchStage.mu.Unlock()
	waitPrefetchHandleDone(ctx, handle)
	var released atomic.Bool
	return func() {
		if released.CompareAndSwap(false, true) {
			l.prefetchStage.mu.Lock()
			if l.prefetchStage.userOpCount > 0 {
				l.prefetchStage.userOpCount--
			}
			l.prefetchStage.mu.Unlock()
		}
	}
}

func waitPrefetchHandleDone(ctx context.Context, handle *bgPrefetchStageHandle) {
	if handle == nil {
		return
	}
	handle.cancel()
	timer := time.NewTimer(prefetchYieldWaitBudget)
	defer timer.Stop()
	if ctx == nil {
		select {
		case <-handle.done:
		case <-timer.C:
		}
		return
	}
	select {
	case <-handle.done:
	case <-ctx.Done():
	case <-timer.C:
	}
}

// hasActiveUserWorkLocked reports whether any user-initiated or adopted library
// CLI job is active. Active LLM inference leases (activity[id].activeLeases)
// are intentionally excluded so background staging never disrupts chat turns
// and can run while a model serves requests. Caller holds l.mu.
func (l *Library) hasActiveUserWorkLocked(modelID string, selfHoldingPreLaunch bool) bool {
	if len(l.jobs) > 0 || len(l.engineUpgrades) > 0 || len(l.unloading) > 0 {
		return true
	}
	minPreLaunch := 0
	if selfHoldingPreLaunch {
		minPreLaunch = 1
	}
	if l.activePreLaunch > minPreLaunch {
		return true
	}
	if modelID != "" {
		if _, pending := l.pendingEngineUpgrades[modelID]; pending {
			return true
		}
	}
	if l.current != nil {
		for i := range l.current.Models {
			if l.isAdoptedJobLocked(&l.current.Models[i]) {
				return true
			}
		}
	}
	return false
}

func (l *Library) prefetchStageOutput() (*os.File, error) {
	if strings.TrimSpace(l.jobDirectory) != "" {
		return l.jobOutput()
	}
	return os.CreateTemp("", "localmodels-prefetch-*.jsonl")
}

// stageEngineUpgradeBackground runs `localmodels library upgrade --model <id>
// --stage-only --base-dir <base> --jsonl` in the background without modifying
// user-visible overlays or failure banners, without restarting any loaded
// server, yielding cleanly to user actions or BUSY, and terminating cleanly
// when ctx or StopAll cancels.
func (l *Library) stageEngineUpgradeBackground(ctx context.Context, modelID, effectiveGOOS string, shouldYield func() bool) prefetchStageOutcome {
	if l == nil {
		return prefetchStageOutcome{status: prefetchStageSkipped, reason: "nil_library"}
	}
	if ctx.Err() != nil {
		return prefetchStageOutcome{status: prefetchStageCanceled}
	}

	launchCtx, gen, refusal := l.enterPreLaunch()
	if refusal != nil {
		return prefetchStageOutcome{status: prefetchStageSkipped, reason: refusal.Code}
	}
	var preLaunchReleased atomic.Bool
	releasePreLaunch := func() {
		if preLaunchReleased.CompareAndSwap(false, true) {
			l.leavePreLaunch()
			l.wg.Done()
		}
	}
	defer releasePreLaunch()

	tool := l.currentTool()
	if tool == nil || !tool.installed() || !tool.SupportsEngineUpgrade() {
		return prefetchStageOutcome{status: prefetchStageSkipped, reason: "tool_unavailable"}
	}
	// Resolve manifest capabilities before acquiring l.mu so no synchronous
	// filesystem I/O runs while holding the hot-path mutex.
	supportsVersionedStaging := tool.supportsVersionedEngineStaging()

	timeout := l.actionTimeout
	if timeout <= 0 {
		timeout = defaultActionTimeout
	}
	stageCtx, stageCancel := context.WithTimeout(ctx, timeout)
	defer stageCancel()
	stopLaunchWatch := context.AfterFunc(launchCtx, stageCancel)
	defer stopLaunchWatch()

	var userYielded atomic.Bool
	handle := &bgPrefetchStageHandle{
		cancel: func() {
			userYielded.Store(true)
			stageCancel()
		},
		done: make(chan struct{}),
	}
	if !l.registerPrefetchStageHandle(handle) {
		return prefetchStageOutcome{status: prefetchStageYielded, reason: "user_activity", userBusy: true}
	}
	defer func() {
		releasePreLaunch()
		l.unregisterPrefetchStageHandle(handle)
		close(handle.done)
	}()

	if shouldYield != nil && shouldYield() {
		return prefetchStageOutcome{status: prefetchStageYielded, reason: "user_activity", userBusy: true}
	}
	if early, skip := l.checkPrefetchStagePreconditions(gen, modelID, effectiveGOOS, supportsVersionedStaging); skip {
		return early
	}

	stopWatcher := l.startPrefetchStageWatcher(stageCtx, stageCancel, gen, modelID, shouldYield, &userYielded)
	defer stopWatcher()

	return l.executePrefetchStageCommand(ctx, launchCtx, stageCtx, tool, modelID, &userYielded)
}

func (l *Library) registerPrefetchStageHandle(handle *bgPrefetchStageHandle) bool {
	l.prefetchStage.mu.Lock()
	defer l.prefetchStage.mu.Unlock()
	if l.prefetchStage.userOpCount > 0 {
		return false
	}
	l.prefetchStage.activeHandle = handle
	return true
}

func (l *Library) unregisterPrefetchStageHandle(handle *bgPrefetchStageHandle) {
	l.prefetchStage.mu.Lock()
	if l.prefetchStage.activeHandle == handle {
		l.prefetchStage.activeHandle = nil
	}
	l.prefetchStage.mu.Unlock()
}

func (l *Library) checkPrefetchStagePreconditions(
	gen uint64,
	modelID, effectiveGOOS string,
	supportsVersionedStaging bool,
) (prefetchStageOutcome, bool) {
	l.mu.Lock()
	defer l.mu.Unlock()

	if l.launchRefusalLocked(gen) != nil {
		return prefetchStageOutcome{status: prefetchStageSkipped, reason: "library_stopping"}, true
	}
	if l.hasActiveUserWorkLocked(modelID, true) {
		return prefetchStageOutcome{status: prefetchStageYielded, reason: "user_activity", userBusy: true}, true
	}
	row := l.rowLocked(func(m wire.LocalModel) bool { return m.ID == modelID })
	if row == nil {
		return prefetchStageOutcome{}, false
	}
	state := effectivePrefetchModelState(*row)
	if state != "loaded" && state != "idle" {
		return prefetchStageOutcome{status: prefetchStageSkipped, reason: "state_changed"}, true
	}
	if row.EngineUpdate == nil || !row.EngineUpdate.Available || !row.EngineUpdate.Upgradeable || isEngineUpdateAlreadyStaged(row.EngineUpdate) {
		return prefetchStageOutcome{status: prefetchStageSkipped, reason: "not_upgradeable"}, true
	}
	anyLoadedPolyStrata := l.current != nil && hasLoadedPolyStrataModel(l.current.Models)
	if shouldDeferWindowsPolyStrataLiveVenv(effectiveGOOS, *row, anyLoadedPolyStrata, supportsVersionedStaging) {
		slog.Info("localmodels.kit_prefetch.phase2_deferred_windows_live_venv",
			"model", modelID,
			"engine", row.Engine,
		)
		return prefetchStageOutcome{status: prefetchStageDeferred, reason: "windows_live_venv"}, true
	}
	return prefetchStageOutcome{}, false
}

func (l *Library) startPrefetchStageWatcher(
	stageCtx context.Context,
	stageCancel context.CancelFunc,
	gen uint64,
	modelID string,
	shouldYield func() bool,
	userYielded *atomic.Bool,
) func() {
	watcherDone := make(chan struct{})
	go func() {
		defer close(watcherDone)
		for {
			l.mu.Lock()
			stopping := l.closed || l.stoppingCount > 0 || l.stopGen != gen
			busy := !stopping && l.hasActiveUserWorkLocked(modelID, true)
			ch := l.changed
			l.mu.Unlock()
			if stopping {
				stageCancel()
				return
			}
			if busy || (shouldYield != nil && shouldYield()) {
				userYielded.Store(true)
				stageCancel()
				return
			}
			select {
			case <-stageCtx.Done():
				return
			case <-ch:
			}
		}
	}()
	return func() {
		stageCancel()
		<-watcherDone
	}
}

func (l *Library) executePrefetchStageCommand(
	parentCtx, launchCtx, stageCtx context.Context,
	tool *Tool,
	modelID string,
	userYielded *atomic.Bool,
) prefetchStageOutcome {
	output, err := l.prefetchStageOutput()
	if err != nil {
		slog.Warn("localmodels.kit_prefetch.phase2_output_failed", "model", modelID, "error", err)
		return prefetchStageOutcome{status: prefetchStageFailed, reason: "output_failed"}
	}
	outputPath := output.Name()
	defer func() {
		_ = output.Close()
		_ = os.Remove(outputPath)
	}()

	cmd := tool.command(l.environment, Action{
		Name:      ActionUpgradeEngine,
		Model:     modelID,
		StageOnly: true,
	})
	cmd.Stdout, cmd.Stderr = output, output

	slog.Info("localmodels.kit_prefetch.phase2_stage_started", "model", modelID)
	runErr := process.Run(stageCtx, cmd, time.Second)
	_ = output.Close()

	if userYielded.Load() {
		slog.Info("localmodels.kit_prefetch.phase2_yielded", "model", modelID, "reason", "user_activity")
		return prefetchStageOutcome{status: prefetchStageYielded, reason: "user_activity", userBusy: true}
	}
	if parentCtx.Err() != nil || launchCtx.Err() != nil {
		slog.Info("localmodels.kit_prefetch.phase2_canceled", "model", modelID)
		return prefetchStageOutcome{status: prefetchStageCanceled}
	}

	return classifyPrefetchStageResult(modelID, outputPath, runErr)
}

func classifyPrefetchStageResult(modelID, outputPath string, runErr error) prefetchStageOutcome {
	parsed := parsePrefetchStageOutput(outputPath)
	errCode := ""
	errDetail := ""
	if parsed.lastError != nil {
		errCode = strings.ToUpper(strings.TrimSpace(parsed.lastError.effectiveCode()))
		errDetail = parsed.lastError.effectiveDetail()
	}
	if isPrefetchBusyCode(errCode) {
		slog.Info("localmodels.kit_prefetch.phase2_yielded", "model", modelID, "code", errCode)
		return prefetchStageOutcome{status: prefetchStageYielded, reason: errCode}
	}

	stageOK := parsed.stageDone == nil || parsed.stageDone.OK == nil || *parsed.stageDone.OK
	resultOK := parsed.finalResult == nil || parsed.finalResult.OK == nil || *parsed.finalResult.OK
	if runErr == nil && stageOK && resultOK && parsed.lastError == nil {
		slog.Info("localmodels.kit_prefetch.phase2_model_staged", "model", modelID)
		return prefetchStageOutcome{status: prefetchStageStaged}
	}

	attrs := []any{"model", modelID}
	if errCode != "" {
		attrs = append(attrs, "code", errCode)
	}
	if errDetail != "" {
		attrs = append(attrs, "detail", redact.Text(clip(errDetail, 500)))
	}
	if runErr != nil {
		attrs = append(attrs, "error", redact.Text(clip(runErr.Error(), 500)))
	}
	slog.Warn("localmodels.kit_prefetch.phase2_stage_failed", attrs...)
	return prefetchStageOutcome{status: prefetchStageFailed, reason: errCode}
}

type parsedPrefetchStageOutput struct {
	stageDone   *upgradeEvent
	finalResult *upgradeEvent
	lastError   *upgradeEvent
}

func parsePrefetchStageOutput(path string) parsedPrefetchStageOutput {
	var out parsedPrefetchStageOutput
	file, err := os.Open(path)
	if err != nil {
		return out
	}
	defer file.Close()

	reader := bufio.NewReader(io.LimitReader(file, maxPrefetchStageLogBytes))
	var pending []byte
	consume := func(line []byte) {
		event, ok := parseUpgradeEvent(bytes.TrimSpace(line))
		if !ok {
			return
		}
		switch event.Event {
		case "stage_done":
			copied := event
			out.stageDone = &copied
			if event.OK != nil && !*event.OK {
				out.lastError = &copied
			}
		case "result":
			copied := event
			out.finalResult = &copied
			if event.OK != nil && !*event.OK && out.lastError == nil {
				out.lastError = &copied
			}
		case "error":
			copied := event
			out.lastError = &copied
		}
	}
	for {
		chunk, readErr := reader.ReadBytes('\n')
		if len(chunk) > 0 {
			pending = append(pending, chunk...)
			if len(pending) > maxEventLine {
				pending = nil
			}
		}
		if readErr == nil {
			consume(pending)
			pending = nil
			continue
		}
		if len(pending) > 0 {
			consume(pending)
		}
		break
	}
	return out
}

func isPrefetchBusyCode(code string) bool {
	switch code {
	case "BUSY", "JOB_RUNNING", "MODEL_BUSY", "LOCK_BUSY", "CANCELLED", "CANCELED":
		return true
	default:
		return false
	}
}
