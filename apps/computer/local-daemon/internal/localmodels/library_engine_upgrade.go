package localmodels

import (
	"bufio"
	"bytes"
	"context"
	"log/slog"
	"os"
	"slices"
	"strings"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/process"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider/redact"
	wire "github.com/simplexai-labs/linger/contracts-go/runnergateway"
)

const (
	engineUpgradeStateStaging        = "staging"
	engineUpgradeStateWaitingForIdle = "waiting_for_idle"
	engineUpgradeStateRestarting     = "restarting"
	engineUpgradeStateRolledBack     = "rolled_back"
	engineUpgradeStateFailed         = "failed"
)

type engineUpgradeOverlay struct {
	id         uint64
	state      string
	restarting bool
	progress   *wire.LocalModelDownloadProgress
}

type engineUpgradeNotice struct {
	state string
	err   *wire.LocalModelError
}

type pendingEngineUpgrade struct {
	action Action
	staged bool
}

type deferredEngineUpgradeLaunch struct {
	action    Action
	overlayID uint64
}

type engineUpgradeLaunchOpts struct {
	fromDeferred        bool
	preclaimedOverlayID uint64
}

// advanceObservedAtLocked stamps l.current.ObservedAt with a strictly newer
// UTC timestamp so overlay-only publications always advance observed_at.
// Caller holds l.mu.
func (l *Library) advanceObservedAtLocked() {
	if l.current == nil {
		return
	}
	now := l.now().UTC()
	if prev, err := time.Parse(time.RFC3339Nano, l.current.ObservedAt); err == nil && !now.After(prev) {
		now = prev.Add(time.Nanosecond)
	}
	l.current.ObservedAt = now.Format(time.RFC3339Nano)
}

func cloneDownloadProgress(progress *wire.LocalModelDownloadProgress) *wire.LocalModelDownloadProgress {
	if progress == nil {
		return nil
	}
	copied := *progress
	if progress.BytesPerSecond != nil {
		rate := *progress.BytesPerSecond
		copied.BytesPerSecond = &rate
	}
	return &copied
}

func cloneLocalModelError(modelErr *wire.LocalModelError) *wire.LocalModelError {
	if modelErr == nil {
		return nil
	}
	copied := *modelErr
	if modelErr.NeedBytes != nil {
		v := *modelErr.NeedBytes
		copied.NeedBytes = &v
	}
	if modelErr.FreeBytes != nil {
		v := *modelErr.FreeBytes
		copied.FreeBytes = &v
	}
	if modelErr.ShortfallBytes != nil {
		v := *modelErr.ShortfallBytes
		copied.ShortfallBytes = &v
	}
	if modelErr.CanForce != nil {
		v := *modelErr.CanForce
		copied.CanForce = &v
	}
	return &copied
}

func cloneEngineUpdate(update *wire.LocalModelEngineUpdate) *wire.LocalModelEngineUpdate {
	if update == nil {
		return nil
	}
	copied := *update
	if update.DownloadBytes != nil {
		v := *update.DownloadBytes
		copied.DownloadBytes = &v
	}
	if update.DiskDeltaBytes != nil {
		v := *update.DiskDeltaBytes
		copied.DiskDeltaBytes = &v
	}
	if update.ReusesWeights != nil {
		v := *update.ReusesWeights
		copied.ReusesWeights = &v
	}
	if update.RequiresRestart != nil {
		v := *update.RequiresRestart
		copied.RequiresRestart = &v
	}
	if update.Deferred != nil {
		v := *update.Deferred
		copied.Deferred = &v
	}
	copied.Progress = cloneDownloadProgress(update.Progress)
	copied.Error = cloneLocalModelError(update.Error)
	return &copied
}

func (l *Library) isEngineRestartingLocked(id string) bool {
	overlay := l.engineUpgrades[id]
	return overlay != nil && overlay.restarting
}

func (l *Library) hasPendingOrActiveEngineUpgradeLocked(id string) bool {
	if _, active := l.engineUpgrades[id]; active {
		return true
	}
	_, pending := l.pendingEngineUpgrades[id]
	return pending
}

// applyEngineUpgradeOverlaysLocked overlays active, deferred, and terminal
// rollback/failure engine-upgrade states onto snapshot.Models without mutating
// model.State (so loaded models remain visibly loaded during staging, deferral,
// and rollback). Caller holds l.mu.
func (l *Library) applyEngineUpgradeOverlaysLocked(snapshot *wire.LocalModelsSnapshot) {
	if snapshot == nil || !snapshot.Available {
		return
	}
	present := make(map[string]wire.LocalModel, len(snapshot.Models))
	for i := range snapshot.Models {
		model := &snapshot.Models[i]
		present[model.ID] = *model

		active := l.engineUpgrades[model.ID]
		_, pending := l.pendingEngineUpgrades[model.ID]
		notice := l.engineUpgradeNotices[model.ID]

		if model.State == "absent" {
			delete(l.engineUpgradeNotices, model.ID)
			delete(l.pendingEngineUpgrades, model.ID)
			continue
		}
		if pending && model.State != "loaded" {
			// Deferred upgrades only apply while the model stays loaded; prune
			// before stamping waiting_for_idle so idle/failed rows never wedge.
			delete(l.pendingEngineUpgrades, model.ID)
			pending = false
		}
		if notice != nil && active == nil && !pending {
			// Clear rolled_back/failed notices once the kit no longer reports
			// an available engine update (upgraded, up to date, or rolled back
			// to a kit that does not emit engine_update).
			if model.EngineUpdate == nil || !model.EngineUpdate.Available {
				delete(l.engineUpgradeNotices, model.ID)
				notice = nil
			}
		}

		if active == nil && !pending && notice == nil {
			if model.EngineUpdate != nil {
				cleaned := cloneEngineUpdate(model.EngineUpdate)
				cleaned.UpgradeState = ""
				cleaned.Progress = nil
				cleaned.Error = nil
				cleaned.Deferred = nil
				model.EngineUpdate = cleaned
			}
			continue
		}

		update := cloneEngineUpdate(model.EngineUpdate)
		if update == nil {
			update = &wire.LocalModelEngineUpdate{Available: true, Upgradeable: true}
		}
		update.UpgradeState = ""
		update.Progress = nil
		update.Error = nil
		update.Deferred = nil

		switch {
		case active != nil:
			update.UpgradeState = active.state
			update.Progress = cloneDownloadProgress(active.progress)
		case pending:
			update.UpgradeState = engineUpgradeStateWaitingForIdle
			deferred := true
			update.Deferred = &deferred
		case notice != nil:
			update.UpgradeState = notice.state
			update.Error = cloneLocalModelError(notice.err)
		}
		model.EngineUpdate = update
	}
	for id := range l.engineUpgradeNotices {
		if _, exists := present[id]; !exists {
			delete(l.engineUpgradeNotices, id)
		}
	}
	for id := range l.pendingEngineUpgrades {
		if row, exists := present[id]; !exists || row.State != "loaded" {
			delete(l.pendingEngineUpgrades, id)
		}
	}
}

// publishEngineUpgradeSnapshot re-applies live engine upgrade overlays onto
// l.current and publishes the snapshot either immediately or throttled.
func (l *Library) publishEngineUpgradeSnapshot(immediate bool) {
	l.publishMu.Lock()
	defer l.publishMu.Unlock()
	l.mu.Lock()
	if l.closed || l.current == nil || !l.current.Available {
		l.mu.Unlock()
		return
	}
	l.advanceObservedAtLocked()
	l.applyEngineUpgradeOverlaysLocked(l.current)
	l.signalLocked()
	if immediate {
		if l.progressTimer != nil {
			l.progressTimer.Stop()
			l.progressTimer = nil
		}
		l.lastProgress = l.now()
		published := cloneSnapshot(*l.current)
		l.mu.Unlock()
		l.publish(published)
		return
	}
	l.publishThrottledLocked()
	l.mu.Unlock()
}

func blockedReasonRefusal(reason string) *wire.LocalModelActionRefusal {
	switch reason {
	case "cuda_driver_update_required":
		return &wire.LocalModelActionRefusal{Code: "DRIVER_UPDATE_REQUIRED", Detail: "update the NVIDIA driver before upgrading this engine"}
	case "insufficient_disk":
		return &wire.LocalModelActionRefusal{Code: "DISK_INSUFFICIENT", Detail: "not enough free disk space to stage the engine upgrade"}
	case "unsupported_platform":
		return &wire.LocalModelActionRefusal{Code: "PLATFORM_UNSUPPORTED", Detail: "the target engine is not supported on this host"}
	case "glibc_too_old", "missing_host_library":
		return &wire.LocalModelActionRefusal{Code: "RUNTIME_DEPENDENCY_MISSING", Detail: "missing required system runtime libraries for the target engine"}
	default:
		return &wire.LocalModelActionRefusal{Code: "INVALID_STATE", Detail: "this model's engine upgrade is blocked on this host"}
	}
}

func (l *Library) startEngineUpgrade(ctx context.Context, action Action, deadline time.Time) (*wire.LocalModelActionRefusal, bool) {
	l.yieldBackgroundPrefetchStage(ctx)
	tool := l.currentTool()
	if tool == nil || !tool.installed() {
		return &wire.LocalModelActionRefusal{Code: CodeToolNotInstalled}, true
	}
	if !tool.SupportsEngineUpgrade() {
		return &wire.LocalModelActionRefusal{
			Code:   CodeEngineUpgradeUnsupported,
			Detail: "the installed localmodels kit does not support in-place engine upgrades",
		}, true
	}

	l.mu.Lock()
	known := l.current != nil
	l.mu.Unlock()
	if !known {
		l.Refresh(ctx)
	}

	l.publishMu.Lock()
	l.mu.Lock()
	if l.closed {
		l.mu.Unlock()
		l.publishMu.Unlock()
		refusal := closedRefusal
		return &refusal, true
	}
	if l.stoppingCount > 0 {
		l.mu.Unlock()
		l.publishMu.Unlock()
		refusal := stoppingRefusal
		return &refusal, true
	}
	if l.current == nil || !l.current.Available {
		l.mu.Unlock()
		l.publishMu.Unlock()
		return &wire.LocalModelActionRefusal{Code: CodeToolFailed, Detail: "localmodels library is not available"}, true
	}
	row := l.rowLocked(func(model wire.LocalModel) bool { return model.ID == action.Model })
	if row == nil {
		l.mu.Unlock()
		l.publishMu.Unlock()
		return &wire.LocalModelActionRefusal{Code: "MODEL_UNKNOWN", Detail: "the Computer does not know this model"}, true
	}
	if row.State != "idle" && row.State != "loaded" {
		l.mu.Unlock()
		l.publishMu.Unlock()
		return &wire.LocalModelActionRefusal{Code: "INVALID_STATE", Detail: "only installed models can upgrade their engine"}, true
	}
	if _, running := l.jobs[action.Model]; running || l.engineUpgrades[action.Model] != nil || l.isUnloadingLocked(action.Model) {
		l.mu.Unlock()
		l.publishMu.Unlock()
		return &wire.LocalModelActionRefusal{Code: "JOB_RUNNING", Detail: "another operation is already running on this model"}, true
	}
	if _, alreadyPending := l.pendingEngineUpgrades[action.Model]; alreadyPending {
		if action.DeferUntilIdle {
			l.mu.Unlock()
			l.publishMu.Unlock()
			return nil, true
		}
		if !action.ForceTerminate {
			l.mu.Unlock()
			l.publishMu.Unlock()
			return &wire.LocalModelActionRefusal{Code: "JOB_RUNNING", Detail: "an engine upgrade is already queued for this model"}, true
		}
		delete(l.pendingEngineUpgrades, action.Model)
	}
	if row.EngineUpdate != nil && row.EngineUpdate.Available && !row.EngineUpdate.Upgradeable {
		reason := row.EngineUpdate.BlockedReason
		l.mu.Unlock()
		l.publishMu.Unlock()
		return blockedReasonRefusal(reason), true
	}
	delete(l.engineUpgradeNotices, action.Model)

	action.StageOnly = false
	if row.State == "loaded" {
		activeLeases := 0
		if act := l.activity[action.Model]; act != nil {
			activeLeases = act.activeLeases
		}
		if activeLeases > 0 && !action.ForceTerminate {
			if action.DeferUntilIdle {
				l.pendingEngineUpgrades[action.Model] = pendingEngineUpgrade{action: action}
				l.advanceObservedAtLocked()
				l.applyEngineUpgradeOverlaysLocked(l.current)
				l.signalLocked()
				if l.progressTimer != nil {
					l.progressTimer.Stop()
					l.progressTimer = nil
				}
				l.lastProgress = l.now()
				published := cloneSnapshot(*l.current)
				l.mu.Unlock()
				l.publish(published)
				l.publishMu.Unlock()
				slog.Info("local_models.engine_upgrade_deferred", "model", action.Model, "active_leases", activeLeases)
				return nil, true
			}
			l.mu.Unlock()
			l.publishMu.Unlock()
			return &wire.LocalModelActionRefusal{
				Code:   CodeModelBusy,
				Detail: "model has active inference requests in flight",
			}, true
		}
		if !action.ForceTerminate {
			// Stage engine binaries first while the loaded model keeps serving,
			// then re-verify activeLeases atomically before swapping.
			action.StageOnly = true
		}
	}
	l.mu.Unlock()
	l.publishMu.Unlock()

	return l.startEngineUpgradeJob(ctx, action, deadline)
}

func (l *Library) cancelDeferredEngineUpgrade(modelID string) bool {
	l.publishMu.Lock()
	defer l.publishMu.Unlock()
	l.mu.Lock()
	if l.closed {
		l.mu.Unlock()
		return false
	}
	if _, active := l.engineUpgrades[modelID]; active {
		l.mu.Unlock()
		return false
	}
	if _, running := l.jobs[modelID]; running {
		l.mu.Unlock()
		return false
	}
	if _, pending := l.pendingEngineUpgrades[modelID]; !pending {
		l.mu.Unlock()
		return false
	}
	delete(l.pendingEngineUpgrades, modelID)
	var published *wire.LocalModelsSnapshot
	if l.current != nil && l.current.Available {
		l.advanceObservedAtLocked()
		l.applyEngineUpgradeOverlaysLocked(l.current)
		l.signalLocked()
		if l.progressTimer != nil {
			l.progressTimer.Stop()
			l.progressTimer = nil
		}
		l.lastProgress = l.now()
		copied := cloneSnapshot(*l.current)
		published = &copied
	}
	l.mu.Unlock()
	if published != nil {
		l.publish(*published)
	}
	slog.Info("local_models.engine_upgrade_deferred_cancelled", "model", modelID)
	return true
}

// prepareDeferredEngineUpgradeLocked converts a pending deferred upgrade into
// a launch descriptor when activeLeases reaches zero. When binaries were
// already staged, it atomically pre-claims the restarting overlay and job slot
// under l.mu so no new EnsureLoaded fast path can race ahead of the swap.
// Caller holds l.mu.
func (l *Library) prepareDeferredEngineUpgradeLocked(id string, pending pendingEngineUpgrade) *deferredEngineUpgradeLaunch {
	if l.engineUpgrades[id] != nil || l.jobs[id] != nil || l.isUnloadingLocked(id) {
		return nil
	}
	row := l.rowLocked(func(model wire.LocalModel) bool { return model.ID == id })
	if row != nil && row.State != "loaded" && row.State != "idle" {
		return nil
	}
	action := pending.action
	if pending.staged {
		action.StageOnly = false
		l.engineUpgradeSeq++
		overlayID := l.engineUpgradeSeq
		l.engineUpgrades[id] = &engineUpgradeOverlay{
			id:         overlayID,
			state:      engineUpgradeStateRestarting,
			restarting: true,
		}
		l.jobs[id] = &job{action: action}
		l.cancelProbeLocked(id)
		l.cancelPrefixWarmupLocked(id)
		delete(l.engineUpgradeNotices, id)
		delete(l.causes, id)
		return &deferredEngineUpgradeLaunch{action: action, overlayID: overlayID}
	}
	action.StageOnly = row == nil || row.State == "loaded"
	return &deferredEngineUpgradeLaunch{action: action}
}

func (l *Library) releasePreclaimedEngineUpgrade(modelID string, overlayID uint64) {
	if overlayID == 0 {
		return
	}
	l.mu.Lock()
	if cur := l.engineUpgrades[modelID]; cur != nil && cur.id == overlayID {
		delete(l.engineUpgrades, modelID)
	}
	delete(l.jobs, modelID)
	l.jobEnded[modelID] = l.commits
	l.mu.Unlock()
}

func (l *Library) launchDeferredEngineUpgrade(action Action, preclaimedOverlayID uint64) {
	launchCtx, gen, refusal := l.enterPreLaunch()
	if refusal != nil {
		if preclaimedOverlayID != 0 {
			l.releasePreclaimedEngineUpgrade(action.Model, preclaimedOverlayID)
			l.publishEngineUpgradeSnapshot(true)
		}
		return
	}
	answer := newPendingAnswer()
	go func() {
		defer l.wg.Done()
		defer l.leavePreLaunch()
		slog.Info("local_models.engine_upgrade_deferred_starting", "model", action.Model, "stage_only", action.StageOnly)
		l.launchEngineUpgradeJob(launchCtx, action, answer, gen, engineUpgradeLaunchOpts{
			fromDeferred:        true,
			preclaimedOverlayID: preclaimedOverlayID,
		})
	}()
}

func (l *Library) startEngineUpgradeJob(ctx context.Context, action Action, deadline time.Time) (*wire.LocalModelActionRefusal, bool) {
	launchCtx, gen, refusal := l.enterPreLaunch()
	if refusal != nil {
		return refusal, true
	}
	answer := newPendingAnswer()
	go func() {
		defer l.wg.Done()
		defer l.leavePreLaunch()
		l.launchEngineUpgradeJob(launchCtx, action, answer, gen, engineUpgradeLaunchOpts{})
	}()
	return answer.await(ctx, deadline)
}

func (l *Library) launchEngineUpgradeJob(launchCtx context.Context, action Action, answer *pendingAnswer, gen uint64, opts engineUpgradeLaunchOpts) {
	if fenced := l.checkLaunchAllowed(gen); fenced != nil {
		l.releasePreclaimedEngineUpgrade(action.Model, opts.preclaimedOverlayID)
		answer.give(fenced)
		if opts.fromDeferred {
			l.publishEngineUpgradeSnapshot(true)
		}
		return
	}
	l.yieldBackgroundPrefetchStage(launchCtx)
	if fenced := l.checkLaunchAllowed(gen); fenced != nil {
		l.releasePreclaimedEngineUpgrade(action.Model, opts.preclaimedOverlayID)
		answer.give(fenced)
		if opts.fromDeferred {
			l.publishEngineUpgradeSnapshot(true)
		}
		return
	}
	output, err := l.jobOutput()
	if err != nil {
		l.releasePreclaimedEngineUpgrade(action.Model, opts.preclaimedOverlayID)
		slog.Warn("local_models.engine_upgrade_output_failed", "model", action.Model, "error", err)
		refusal := &wire.LocalModelActionRefusal{Code: CodeToolFailed, Detail: "the Computer could not start localmodels"}
		answer.give(refusal)
		if opts.fromDeferred {
			l.recordEngineUpgradeFailure(action.Model, "UNKNOWN_ERROR", refusal.Detail)
		}
		return
	}
	if fenced := l.reserveLaunch(gen); fenced != nil {
		l.releasePreclaimedEngineUpgrade(action.Model, opts.preclaimedOverlayID)
		_ = output.Close()
		_ = os.Remove(output.Name())
		answer.give(fenced)
		if opts.fromDeferred {
			l.publishEngineUpgradeSnapshot(true)
		}
		return
	}
	tool := l.currentTool()
	if tool == nil || !tool.installed() {
		l.wg.Add(-2)
		l.releasePreclaimedEngineUpgrade(action.Model, opts.preclaimedOverlayID)
		_ = output.Close()
		_ = os.Remove(output.Name())
		answer.give(&wire.LocalModelActionRefusal{Code: CodeToolNotInstalled})
		if opts.fromDeferred {
			l.publishEngineUpgradeSnapshot(true)
		}
		return
	}
	cmd := tool.command(l.environment, action)
	cmd.Stdout, cmd.Stderr = output, output
	process.Prepare(cmd)
	if err := cmd.Start(); err != nil {
		l.wg.Add(-2)
		l.releasePreclaimedEngineUpgrade(action.Model, opts.preclaimedOverlayID)
		_ = output.Close()
		_ = os.Remove(output.Name())
		slog.Warn("local_models.engine_upgrade_start_failed", "model", action.Model, "error", err)
		refusal := &wire.LocalModelActionRefusal{Code: CodeToolFailed, Detail: "the Computer could not start localmodels"}
		answer.give(refusal)
		if opts.fromDeferred {
			l.recordEngineUpgradeFailure(action.Model, "UNKNOWN_ERROR", refusal.Detail)
		}
		return
	}
	_ = output.Close()

	l.mu.Lock()
	fencedByStop := l.stoppingCount > 0 || l.stopGen != gen
	l.mu.Unlock()
	if fencedByStop {
		_ = cmd.Process.Kill()
		_ = cmd.Wait()
		_ = os.Remove(output.Name())
		l.wg.Add(-2)
		l.releasePreclaimedEngineUpgrade(action.Model, opts.preclaimedOverlayID)
		refusal := stoppingRefusal
		answer.give(&refusal)
		if opts.fromDeferred {
			l.publishEngineUpgradeSnapshot(true)
		}
		return
	}

	slog.Info("local_models.engine_upgrade_started", "model", action.Model, "pid", cmd.Process.Pid, "deferred", opts.fromDeferred, "stage_only", action.StageOnly)
	exited := make(chan int, 1)
	go func() {
		_ = cmd.Wait()
		exited <- cmd.ProcessState.ExitCode()
	}()
	events := make(chan upgradeEvent, 64)
	ended := make(chan int, 1)
	go func() {
		defer l.wg.Done()
		ended <- l.tailUpgrade(output.Name(), exited, events)
	}()
	go func() {
		defer l.wg.Done()
		l.superviseEngineUpgrade(action, events, ended, answer, opts)
	}()
}

func (l *Library) tailUpgrade(path string, exited <-chan int, events chan<- upgradeEvent) int {
	defer close(events)
	defer func() { _ = os.Remove(path) }()
	file, err := os.Open(path)
	if err != nil {
		select {
		case code := <-exited:
			return code
		case <-l.ctx.Done():
			return -1
		}
	}
	defer file.Close()
	reader := bufio.NewReader(file)
	var pending []byte
	drain := func() {
		for {
			chunk, err := reader.ReadBytes('\n')
			pending = append(pending, chunk...)
			if len(pending) > maxEventLine {
				pending = nil
			}
			if err != nil {
				return
			}
			if event, ok := parseUpgradeEvent(bytes.TrimSpace(pending)); ok {
				events <- event
			}
			pending = nil
		}
	}
	ticker := time.NewTicker(tailPollInterval)
	defer ticker.Stop()
	for {
		drain()
		select {
		case code := <-exited:
			drain()
			if event, ok := parseUpgradeEvent(bytes.TrimSpace(pending)); ok {
				events <- event
			}
			return code
		case <-l.ctx.Done():
			return -1
		case <-ticker.C:
		}
	}
}

func (l *Library) superviseEngineUpgrade(action Action, events <-chan upgradeEvent, ended <-chan int, answer *pendingAnswer, opts engineUpgradeLaunchOpts) {
	answered := opts.preclaimedOverlayID != 0
	accepted := opts.preclaimedOverlayID != 0
	overlayID := opts.preclaimedOverlayID

	reply := func(refusal *wire.LocalModelActionRefusal) {
		if answered {
			return
		}
		answered, accepted = true, refusal == nil
		if accepted {
			l.mu.Lock()
			l.engineUpgradeSeq++
			overlayID = l.engineUpgradeSeq
			l.engineUpgrades[action.Model] = &engineUpgradeOverlay{
				id:    overlayID,
				state: engineUpgradeStateStaging,
			}
			delete(l.engineUpgradeNotices, action.Model)
			delete(l.causes, action.Model)
			l.mu.Unlock()
		}
		answer.give(refusal)
	}

	var (
		modelDone     *upgradeEvent
		finalResult   *upgradeEvent
		lastError     *upgradeEvent
		rollbackStart *upgradeEvent
		stageTotal    uint64
	)

	for event := range events {
		switch event.Event {
		case "plan":
			// localmodels emits plan before claiming library upgrade locks, so
			// wait for the first post-lock event (stage_start, model_swap_start,
			// result, or error) before confirming acceptance.
		case "stage_start":
			reply(nil)
			stageTotal = event.totalValue()
			changed := false
			l.mu.Lock()
			if cur := l.engineUpgrades[action.Model]; cur != nil && cur.id == overlayID && !cur.restarting {
				cur.state = engineUpgradeStateStaging
				merged := mergeModelDownloadProgress(cur.progress, &wire.LocalModelDownloadProgress{
					Step:       "download",
					DoneBytes:  0,
					TotalBytes: stageTotal,
				})
				if !modelDownloadProgressEqual(cur.progress, merged) {
					cur.progress = merged
					changed = true
				}
			}
			l.mu.Unlock()
			if changed {
				l.publishEngineUpgradeSnapshot(true)
			}
		case "stage_progress":
			reply(nil)
			total := event.totalValue()
			if total == 0 {
				total = stageTotal
			}
			incoming := &wire.LocalModelDownloadProgress{
				Step:           "download",
				DoneBytes:      event.doneValue(),
				TotalBytes:     total,
				BytesPerSecond: event.speedValue(),
				Source:         clip(strings.TrimSpace(event.Source), 200),
			}
			changed := false
			l.mu.Lock()
			if cur := l.engineUpgrades[action.Model]; cur != nil && cur.id == overlayID && !cur.restarting {
				cur.state = engineUpgradeStateStaging
				merged := mergeModelDownloadProgress(cur.progress, incoming)
				if !modelDownloadProgressEqual(cur.progress, merged) {
					cur.progress = merged
					changed = true
				}
			}
			l.mu.Unlock()
			if changed {
				l.publishEngineUpgradeSnapshot(false)
			}
		case "stage_done":
			reply(nil)
			if event.OK != nil && !*event.OK {
				copied := event
				lastError = &copied
			}
		case "model_swap_start", "model_step":
			if event.ModelID != "" && event.ModelID != action.Model {
				continue
			}
			reply(nil)
			changedPhase := false
			l.mu.Lock()
			if cur := l.engineUpgrades[action.Model]; cur != nil && cur.id == overlayID {
				if !cur.restarting || cur.state != engineUpgradeStateRestarting {
					changedPhase = true
				}
				cur.state = engineUpgradeStateRestarting
				cur.restarting = true
				cur.progress = nil
			}
			if _, exists := l.jobs[action.Model]; !exists {
				l.jobs[action.Model] = &job{action: action}
			}
			l.cancelProbeLocked(action.Model)
			l.cancelPrefixWarmupLocked(action.Model)
			l.mu.Unlock()
			if changedPhase {
				l.publishEngineUpgradeSnapshot(true)
			}
		case "model_rollback_start":
			if event.ModelID != "" && event.ModelID != action.Model {
				continue
			}
			reply(nil)
			copied := event
			rollbackStart = &copied
		case "model_done":
			if event.ModelID != "" && event.ModelID != action.Model {
				continue
			}
			reply(nil)
			copied := event
			modelDone = &copied
		case "result":
			reply(nil)
			copied := event
			finalResult = &copied
		case "error":
			copied := event
			lastError = &copied
			reply(event.refusal())
		}
	}

	exitCode := <-ended
	if l.ctx.Err() != nil {
		return
	}
	if !answered {
		slog.Warn("local_models.engine_upgrade_without_events", "model", action.Model, "exit_code", exitCode)
		reply(&wire.LocalModelActionRefusal{Code: CodeToolFailed, Detail: "localmodels exited without a result"})
	}
	if !accepted {
		if opts.fromDeferred {
			code := "UNKNOWN_ERROR"
			detail := "the engine upgrade could not start"
			if lastError != nil {
				errVal := lastError.modelError()
				code, detail = errVal.Code, errVal.Detail
			}
			l.recordEngineUpgradeFailure(action.Model, code, detail)
		} else if answer.missed() {
			l.Refresh(l.ctx)
		}
		return
	}

	rolledBackOK := false
	upgradeFailed := false
	var noticeErr *wire.LocalModelError

	switch {
	case modelDone != nil && modelDone.RolledBack && (modelDone.RollbackOK == nil || *modelDone.RollbackOK):
		rolledBackOK = true
		noticeErr = modelDone.modelError()
		if noticeErr.Detail == "" && rollbackStart != nil {
			noticeErr.Detail = rollbackStart.effectiveDetail()
		}
	case modelDone != nil && modelDone.OK != nil && !*modelDone.OK:
		upgradeFailed = true
		noticeErr = modelDone.modelError()
	case finalResult != nil && slices.Contains(finalResult.RolledBackIDs, action.Model):
		rolledBackOK = true
		if rollbackStart != nil {
			noticeErr = rollbackStart.modelError()
		} else if lastError != nil {
			noticeErr = lastError.modelError()
		} else {
			noticeErr = &wire.LocalModelError{Code: "ENGINE_START_FAILED"}
		}
	case finalResult != nil && finalResult.OK != nil && !*finalResult.OK:
		upgradeFailed = true
		if lastError != nil {
			noticeErr = lastError.modelError()
		} else if rollbackStart != nil {
			noticeErr = rollbackStart.modelError()
		} else {
			noticeErr = &wire.LocalModelError{Code: "ENGINE_START_FAILED"}
		}
	case lastError != nil || exitCode != 0:
		upgradeFailed = true
		if lastError != nil {
			noticeErr = lastError.modelError()
		} else {
			noticeErr = &wire.LocalModelError{Code: "ENGINE_START_FAILED", Detail: "engine upgrade exited with an error"}
		}
	}

	if action.StageOnly {
		if !upgradeFailed && !rolledBackOK {
			l.completeEngineUpgradeStage(action, overlayID)
			return
		}
		code := ""
		if lastError != nil {
			code = strings.ToUpper(strings.TrimSpace(lastError.effectiveCode()))
		}
		canceled := code == "CANCELLED" || code == "CANCELED"
		slog.Info("local_models.engine_upgrade_stage_stopped", "model", action.Model, "exit_code", exitCode, "canceled", canceled)
		l.mu.Lock()
		if cur := l.engineUpgrades[action.Model]; cur != nil && cur.id == overlayID {
			delete(l.engineUpgrades, action.Model)
		}
		if canceled {
			delete(l.engineUpgradeNotices, action.Model)
		} else {
			l.engineUpgradeNotices[action.Model] = &engineUpgradeNotice{
				state: engineUpgradeStateFailed,
				err:   noticeErr,
			}
		}
		l.mu.Unlock()
		l.Refresh(l.ctx)
		return
	}

	outcome := "succeeded"
	if rolledBackOK {
		outcome = "rolled_back"
	} else if upgradeFailed {
		outcome = "failed"
	}
	attrs := []any{"model", action.Model, "exit_code", exitCode, "outcome", outcome}
	if noticeErr != nil && noticeErr.Detail != "" {
		attrs = append(attrs, "detail", redact.Text(clip(noticeErr.Detail, 500)))
	}
	slog.Info("local_models.engine_upgrade_finished", attrs...)

	l.mu.Lock()
	if cur := l.engineUpgrades[action.Model]; cur != nil && cur.id == overlayID {
		delete(l.engineUpgrades, action.Model)
	}
	delete(l.jobs, action.Model)
	l.jobEnded[action.Model] = l.commits
	switch {
	case rolledBackOK:
		l.engineUpgradeNotices[action.Model] = &engineUpgradeNotice{
			state: engineUpgradeStateRolledBack,
			err:   noticeErr,
		}
	case upgradeFailed:
		l.engineUpgradeNotices[action.Model] = &engineUpgradeNotice{
			state: engineUpgradeStateFailed,
			err:   noticeErr,
		}
	default:
		delete(l.engineUpgradeNotices, action.Model)
		l.touchActivityLocked(action.Model)
	}
	l.mu.Unlock()

	// Invalidate stale concurrency-probe and prefix-warmup caches before
	// Refresh so the new engine binary is probed and warmed immediately.
	l.invalidateEngineUpgradeCaches(action.Model)

	// Unconditionally refresh and notify runtimeChanged because loadedKey
	// tracks model ID + context tokens and does not detect an in-place engine
	// binary swap on the same loaded model.
	l.Refresh(l.ctx)
	l.runtimeChanged()
}

// completeEngineUpgradeStage runs after a non-disruptive --stage-only pass
// completes. It re-checks activeLeases under l.mu: if a Run started while
// staging, it defers the swap to waiting_for_idle (marked staged so the next
// lease release skips re-staging); otherwise it atomically claims restarting
// and l.jobs before launching the swap subprocess.
func (l *Library) completeEngineUpgradeStage(action Action, overlayID uint64) {
	swapAction := action
	swapAction.StageOnly = false

	l.publishMu.Lock()
	l.mu.Lock()
	if l.closed || l.stoppingCount > 0 {
		if cur := l.engineUpgrades[action.Model]; cur != nil && cur.id == overlayID {
			delete(l.engineUpgrades, action.Model)
		}
		l.mu.Unlock()
		l.publishMu.Unlock()
		return
	}
	row := l.rowLocked(func(model wire.LocalModel) bool { return model.ID == action.Model })
	if row == nil || (row.State != "loaded" && row.State != "idle") || l.jobs[action.Model] != nil || l.isUnloadingLocked(action.Model) {
		if cur := l.engineUpgrades[action.Model]; cur != nil && cur.id == overlayID {
			delete(l.engineUpgrades, action.Model)
		}
		l.mu.Unlock()
		l.publishMu.Unlock()
		l.Refresh(l.ctx)
		return
	}
	activeLeases := 0
	if act := l.activity[action.Model]; act != nil {
		activeLeases = act.activeLeases
	}
	if row.State == "loaded" && activeLeases > 0 && !action.ForceTerminate {
		if cur := l.engineUpgrades[action.Model]; cur != nil && cur.id == overlayID {
			delete(l.engineUpgrades, action.Model)
		}
		l.pendingEngineUpgrades[action.Model] = pendingEngineUpgrade{
			action: swapAction,
			staged: true,
		}
		var published *wire.LocalModelsSnapshot
		if l.current != nil && l.current.Available {
			l.advanceObservedAtLocked()
			l.applyEngineUpgradeOverlaysLocked(l.current)
			l.signalLocked()
			if l.progressTimer != nil {
				l.progressTimer.Stop()
				l.progressTimer = nil
			}
			l.lastProgress = l.now()
			copied := cloneSnapshot(*l.current)
			published = &copied
		}
		l.mu.Unlock()
		if published != nil {
			l.publish(*published)
		}
		l.publishMu.Unlock()
		slog.Info("local_models.engine_upgrade_deferred_after_stage", "model", action.Model, "active_leases", activeLeases)
		return
	}

	cur := l.engineUpgrades[action.Model]
	if cur == nil || cur.id != overlayID {
		l.engineUpgradeSeq++
		overlayID = l.engineUpgradeSeq
		cur = &engineUpgradeOverlay{id: overlayID}
		l.engineUpgrades[action.Model] = cur
	}
	cur.state = engineUpgradeStateRestarting
	cur.restarting = true
	cur.progress = nil
	l.jobs[action.Model] = &job{action: swapAction}
	l.cancelProbeLocked(action.Model)
	l.cancelPrefixWarmupLocked(action.Model)
	var published *wire.LocalModelsSnapshot
	if l.current != nil && l.current.Available {
		l.advanceObservedAtLocked()
		l.applyEngineUpgradeOverlaysLocked(l.current)
		l.signalLocked()
		if l.progressTimer != nil {
			l.progressTimer.Stop()
			l.progressTimer = nil
		}
		l.lastProgress = l.now()
		copied := cloneSnapshot(*l.current)
		published = &copied
	}
	l.mu.Unlock()
	if published != nil {
		l.publish(*published)
	}
	l.publishMu.Unlock()
	slog.Info("local_models.engine_upgrade_stage_complete_swapping", "model", action.Model)
	l.launchDeferredEngineUpgrade(swapAction, overlayID)
}

func (l *Library) recordEngineUpgradeFailure(modelID, code, detail string) {
	if !slices.Contains(errorCodes, code) {
		code = "UNKNOWN_ERROR"
	}
	l.mu.Lock()
	l.engineUpgradeNotices[modelID] = &engineUpgradeNotice{
		state: engineUpgradeStateFailed,
		err: &wire.LocalModelError{
			Code:   code,
			Detail: clip(strings.TrimSpace(detail), 4000),
		},
	}
	l.mu.Unlock()
	l.publishEngineUpgradeSnapshot(true)
}

func (l *Library) invalidateEngineUpgradeCaches(modelID string) {
	if modelID == "" {
		return
	}
	l.mu.Lock()
	l.cancelProbeLocked(modelID)
	delete(l.probeUnknown, modelID)
	delete(l.piInstances, modelID)
	l.cancelPrefixWarmupLocked(modelID)
	delete(l.prefixWarmed, modelID)
	l.evictThinkingControlsForModelLocked(modelID)
	prober := l.prober
	l.mu.Unlock()
	if prober != nil && prober.cache != nil {
		prober.cache.delete(modelID)
	}
}
