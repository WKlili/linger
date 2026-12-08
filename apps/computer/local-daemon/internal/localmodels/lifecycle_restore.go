package localmodels

import (
	"context"
	"encoding/json"
	"fmt"
	"log/slog"
	"os"
	"slices"
	"strings"
	"time"

	wire "github.com/simplexai-labs/linger/contracts-go/runnergateway"
)

const maxPlanFileBytes = 256 << 10

// RestoreOptions configures Go Daemon startup restoration of local models.
type RestoreOptions struct {
	// ModelSource optionally reconciles legacy model-source.json entries when a
	// local model is active in local mode without restarting the Daemon.
	ModelSource *ModelSource
}

// RestoreResult summarizes one startup restore pass.
type RestoreResult struct {
	AlreadyHealthy []string `json:"already_healthy,omitempty"`
	Restored       []string `json:"restored,omitempty"`
	Skipped        []string `json:"skipped,omitempty"`
	Errors         []string `json:"errors,omitempty"`
}

func (l *Library) cancelStartupRestoreLocked() {
	for id, cancel := range l.restoreCancels {
		delete(l.restoreCancels, id)
		cancel()
	}
}

func (l *Library) registerRestoreContext(parent context.Context, replaceExisting bool) (context.Context, func(), error) {
	if parent == nil {
		parent = context.Background()
	}
	l.mu.Lock()
	if l.closed {
		l.mu.Unlock()
		return nil, nil, errLibraryClosed
	}
	if l.stoppingCount > 0 {
		l.mu.Unlock()
		return nil, nil, context.Canceled
	}
	if replaceExisting {
		l.cancelStartupRestoreLocked()
	}
	restoreCtx, cancel := context.WithCancel(parent)
	id := l.nextRestoreID
	l.nextRestoreID++
	if l.restoreCancels == nil {
		l.restoreCancels = make(map[uint64]context.CancelFunc)
	}
	l.restoreCancels[id] = cancel
	l.mu.Unlock()

	cleanup := func() {
		l.mu.Lock()
		delete(l.restoreCancels, id)
		l.mu.Unlock()
		cancel()
	}
	return restoreCtx, cleanup, nil
}

// StartStartupRestore launches startup local-model restoration asynchronously
// under Library's lifecycle tracking so Gateway startup is never blocked while
// stopped models reload, and StopAll or Close preempts it cleanly.
func (l *Library) StartStartupRestore(ctx context.Context, opts RestoreOptions) {
	tool := l.currentTool()
	if tool == nil || !tool.installed() || strings.TrimSpace(tool.StateDirectory) == "" {
		return
	}
	if !l.track(1) {
		return
	}
	restoreCtx, cleanupRestore, err := l.registerRestoreContext(l.ctx, true)
	if err != nil {
		l.wg.Done()
		return
	}
	stopAfter := func() bool { return false }
	if ctx != nil && ctx != l.ctx {
		stopAfter = context.AfterFunc(ctx, cleanupRestore)
	}

	go func() {
		defer l.wg.Done()
		defer stopAfter()
		defer cleanupRestore()
		res, err := l.RestoreOnStartup(restoreCtx, opts)
		if err != nil && restoreCtx.Err() == nil {
			slog.Warn("local_models.startup_restore_failed", "error", err)
			return
		}
		if len(res.AlreadyHealthy) > 0 || len(res.Restored) > 0 || len(res.Errors) > 0 {
			slog.Info("local_models.startup_restore_finished",
				"already_healthy", len(res.AlreadyHealthy),
				"restored", len(res.Restored),
				"skipped", len(res.Skipped),
				"errors", len(res.Errors),
			)
		}
	}()
}

// RestoreOnStartup reconciles resume-models.json and on-disk loaded model
// records on Daemon startup: already-healthy engines are reused via loopback
// GET /health with zero Python forks, stopped or crashed models are reloaded
// cleanly without switching away from subscription or BYOK sources,
// resume-models.json is cleared atomically once settled, and snapshots and Pi
// catalogs are republished in-place without restarting the Daemon.
func (l *Library) RestoreOnStartup(ctx context.Context, opts RestoreOptions) (RestoreResult, error) {
	tool := l.currentTool()
	if tool == nil || !tool.installed() || strings.TrimSpace(tool.StateDirectory) == "" {
		return RestoreResult{}, nil
	}
	ctx, cleanupRestore, err := l.registerRestoreContext(ctx, false)
	if err != nil {
		return RestoreResult{}, err
	}
	defer cleanupRestore()
	if !l.settled() {
		if err := l.awaitSettled(ctx); err != nil {
			return RestoreResult{}, err
		}
	}
	l.lifecycleMu.Lock()
	defer l.lifecycleMu.Unlock()
	if err := ctx.Err(); err != nil {
		return RestoreResult{}, err
	}
	if l.ctx.Err() != nil {
		return RestoreResult{}, errLibraryClosed
	}

	stateDir := tool.StateDirectory
	unlockFile, lockErr := AcquireOfflineLifecycleLock(ctx, stateDir)
	if lockErr != nil {
		return RestoreResult{}, lockErr
	}
	defer unlockFile()
	if err := ctx.Err(); err != nil {
		return RestoreResult{}, err
	}
	if l.ctx.Err() != nil {
		return RestoreResult{}, errLibraryClosed
	}
	resumeFileModels, hasResumeRecord := ReadResumeLocalModels(stateDir)
	explicitlyEmptyResume := hasResumeRecord && len(resumeFileModels) == 0

	scan := readDiskModelRecords(stateDir)
	records := scan.records
	if scan.fromRuntimeIndex {
		fallback := scanLibraryModelFiles(stateDir)
		records = mergeDiskRecords(records, fallback.records)
		scan.dirExists = scan.dirExists || fallback.dirExists
		scan.hadParseErrors = scan.hadParseErrors || fallback.hadParseErrors
	}
	scan.records = records

	var onDiskLoaded []string
	for _, rec := range records {
		if rec.State == "loaded" && !isCustomOriginModel(rec.Origin, rec.ID) {
			onDiskLoaded = append(onDiskLoaded, rec.ID)
		}
	}

	overlay := ReadOverlay(stateDir)
	savedPlanModelID := readSavedPlanModelID(stateDir)
	isLocalSource := (overlay != nil && overlay.Mode == "local") || (overlay == nil && savedPlanModelID != "")
	savedRuntimeModel := ""
	if overlay != nil && overlay.Mode == "local" {
		savedRuntimeModel = overlay.RuntimeModel
	}

	wantedModelIDs := uniqueValidModelIDs(append(append([]string(nil), resumeFileModels...), onDiskLoaded...))
	if len(wantedModelIDs) == 0 {
		if explicitlyEmptyResume {
			// Preserve explicit empty resume-models.json (`[]`) across Daemon
			// restarts (workspace grants, renames, runtime updates, or headless
			// daemon restarts) so Standby/unloaded models are not reloaded into
			// VRAM until the owner loads a model again.
			return RestoreResult{}, nil
		}
		if isLocalSource {
			if candidate := matchFallbackRestoreModel(records, savedRuntimeModel, savedPlanModelID); candidate != "" {
				wantedModelIDs = []string{candidate}
			} else if !scan.dirExists && (IsLocalRuntimeModel(savedRuntimeModel) || savedPlanModelID != "") {
				snap := l.Refresh(ctx)
				if err := ctx.Err(); err != nil {
					return RestoreResult{}, err
				}
				if snap.Available {
					if candidate := matchFallbackSnapshotModel(snap, savedRuntimeModel, savedPlanModelID); candidate != "" {
						wantedModelIDs = []string{candidate}
					}
				}
			}
		}
	}

	if len(wantedModelIDs) == 0 {
		return RestoreResult{}, nil
	}

	remainingPending := uniqueValidModelIDs(resumeFileModels)
	settlePending := func(modelID string) {
		if !hasResumeRecord {
			return
		}
		idx := slices.Index(remainingPending, modelID)
		if idx < 0 {
			return
		}
		remainingPending = slices.Delete(remainingPending, idx, idx+1)
		if len(remainingPending) > 0 {
			_ = WriteResumeLocalModels(stateDir, remainingPending)
		} else {
			_ = ClearResumeLocalModels(stateDir)
		}
	}

	var result RestoreResult
	var activeModelIDs []string
	for _, modelID := range wantedModelIDs {
		if err := ctx.Err(); err != nil {
			return result, err
		}
		if l.ctx.Err() != nil {
			return result, errLibraryClosed
		}

		// Respect live in-process Daemon state first: a concurrency probe only
		// runs against an already-loaded healthy engine, while an explicit
		// owner unload or active job must not be overridden by startup restore.
		l.mu.Lock()
		unloading := l.isUnloadingLocked(modelID)
		_, jobRunning := l.jobs[modelID]
		_, probing := l.probes[modelID]
		l.mu.Unlock()
		if unloading || jobRunning {
			result.Skipped = append(result.Skipped, modelID)
			settlePending(modelID)
			continue
		}
		if probing {
			result.AlreadyHealthy = append(result.AlreadyHealthy, modelID)
			activeModelIDs = append(activeModelIDs, modelID)
			settlePending(modelID)
			continue
		}

		recScan, rec, found := findDiskModelByID(stateDir, modelID)
		// Standby-First: custom hub models never auto-load on Daemon startup.
		if isCustomOriginModel(rec.Origin, modelID) {
			result.Skipped = append(result.Skipped, modelID)
			settlePending(modelID)
			continue
		}
		if hasDiskJobFile(stateDir, modelID) || (found && rec.State == "loading") {
			result.Skipped = append(result.Skipped, modelID)
			settlePending(modelID)
			continue
		}
		if found && rec.State == "loaded" {
			if l.tryDiskLoadedFastPath(ctx, recScan, rec, diskLoadedFastPathOptions{
				touchActivity:   true,
				scheduleRefresh: false,
			}) {
				result.AlreadyHealthy = append(result.AlreadyHealthy, modelID)
				activeModelIDs = append(activeModelIDs, modelID)
				settlePending(modelID)
				continue
			}
			// A fast-path miss does not prove the engine died: a concurrent
			// probe, owner unload, slow warm /health reply (>300ms), or
			// incomplete disk Pi metadata also misses tryDiskLoadedFastPath.
			// Re-check live state and run an authoritative Refresh (2s probe)
			// before unloading or reloading.
			l.mu.Lock()
			unloading = l.isUnloadingLocked(modelID)
			_, jobRunning = l.jobs[modelID]
			_, probing = l.probes[modelID]
			l.mu.Unlock()
			if unloading || jobRunning {
				result.Skipped = append(result.Skipped, modelID)
				settlePending(modelID)
				continue
			}
			if probing {
				result.AlreadyHealthy = append(result.AlreadyHealthy, modelID)
				activeModelIDs = append(activeModelIDs, modelID)
				settlePending(modelID)
				continue
			}

			snap := l.Refresh(ctx)
			if err := ctx.Err(); err != nil {
				return result, err
			}
			if l.ctx.Err() != nil {
				return result, errLibraryClosed
			}
			l.mu.Lock()
			unloading = l.isUnloadingLocked(modelID)
			_, jobRunning = l.jobs[modelID]
			_, probing = l.probes[modelID]
			l.mu.Unlock()
			if unloading || jobRunning {
				result.Skipped = append(result.Skipped, modelID)
				settlePending(modelID)
				continue
			}
			if probing {
				result.AlreadyHealthy = append(result.AlreadyHealthy, modelID)
				activeModelIDs = append(activeModelIDs, modelID)
				settlePending(modelID)
				continue
			}
			if !snap.Available {
				result.Errors = append(result.Errors, fmt.Sprintf("%s: library status unavailable during startup restore", modelID))
				settlePending(modelID)
				continue
			}
			idx := slices.IndexFunc(snap.Models, func(m wire.LocalModel) bool { return m.ID == modelID })
			if idx < 0 {
				result.Skipped = append(result.Skipped, modelID)
				settlePending(modelID)
				continue
			}
			row := snap.Models[idx]
			switch row.State {
			case "loaded":
				if !l.touchActivityIfNotUnloading(row.ID) {
					result.Skipped = append(result.Skipped, modelID)
					settlePending(modelID)
					continue
				}
				result.AlreadyHealthy = append(result.AlreadyHealthy, modelID)
				activeModelIDs = append(activeModelIDs, modelID)
				settlePending(modelID)
				continue
			case "loading", "absent":
				result.Skipped = append(result.Skipped, modelID)
				settlePending(modelID)
				continue
			case "failed":
				errCode := ""
				if row.Error != nil {
					errCode = row.Error.Code
				}
				if isNonRecoverableFailedErrorCode(errCode) {
					result.Errors = append(result.Errors, fmt.Sprintf("%s: %s", modelID, errCode))
					settlePending(modelID)
					continue
				}
				// EnsureLoadedByID / needsUnloadBeforeLoad resets HEALTH_CHECK_FAILED
				// before loading; only reset other recoverable failed records explicitly.
				if errCode != "HEALTH_CHECK_FAILED" {
					unloadCtx, unloadCancel := context.WithTimeout(ctx, l.actionTimeout)
					stdout, exitCode, err := l.runOnce(unloadCtx, Action{Name: ActionUnload, Model: modelID})
					unloadCancel()
					if err := ctx.Err(); err != nil {
						return result, err
					}
					if refusal := documentRefusal(stdout, exitCode, err); refusal != nil {
						result.Errors = append(result.Errors, fmt.Sprintf("%s: unload before restore failed (%s)", modelID, refusal.Code))
						settlePending(modelID)
						continue
					}
				}
			}
		} else {
			if found && rec.State == "failed" && isNonRecoverableFailedErrorCode(rec.ErrorCode) {
				result.Errors = append(result.Errors, fmt.Sprintf("%s: %s", modelID, rec.ErrorCode))
				settlePending(modelID)
				continue
			}
			if !found && scan.dirExists && !scan.hadParseErrors {
				// Model was removed from the library since stop; drop from pending.
				result.Skipped = append(result.Skipped, modelID)
				settlePending(modelID)
				continue
			}
			if found && rec.State == "failed" && rec.ErrorCode != "" && rec.ErrorCode != "HEALTH_CHECK_FAILED" {
				// Recoverable non-HEALTH_CHECK_FAILED record on disk: reset to idle
				// before reloading (HEALTH_CHECK_FAILED is handled by EnsureLoadedByID).
				unloadCtx, unloadCancel := context.WithTimeout(ctx, l.actionTimeout)
				stdout, exitCode, err := l.runOnce(unloadCtx, Action{Name: ActionUnload, Model: modelID})
				unloadCancel()
				if err := ctx.Err(); err != nil {
					return result, err
				}
				if refusal := documentRefusal(stdout, exitCode, err); refusal != nil {
					result.Errors = append(result.Errors, fmt.Sprintf("%s: unload before restore failed (%s)", modelID, refusal.Code))
					settlePending(modelID)
					continue
				}
			}
		}

		loadErr := l.EnsureLoadedByID(ctx, modelID)
		if err := ctx.Err(); err != nil {
			return result, err
		}
		if loadErr != nil {
			result.Errors = append(result.Errors, fmt.Sprintf("%s: %v", modelID, loadErr))
			settlePending(modelID)
			continue
		}
		result.Restored = append(result.Restored, modelID)
		activeModelIDs = append(activeModelIDs, modelID)
		settlePending(modelID)
	}

	if hasResumeRecord && len(remainingPending) == 0 {
		if err := ClearResumeLocalModels(stateDir); err != nil {
			slog.Warn("local_models.resume_record_clear_failed", "error", err)
		}
	}

	// Re-read model-source.json after the loading loop so an owner switch to
	// subscription or BYOK during a long load is never overwritten back to local.
	currentOverlay := ReadOverlay(stateDir)
	currentIsLocal := (currentOverlay != nil && currentOverlay.Mode == "local") || (currentOverlay == nil && savedPlanModelID != "")
	needsSourceMigration := currentOverlay == nil ||
		currentOverlay.NeedsCleanup ||
		strings.TrimSpace(currentOverlay.RuntimeModel) == "" ||
		strings.HasPrefix(currentOverlay.RuntimeModel, "localmodels/") ||
		strings.HasPrefix(currentOverlay.RuntimeModel, "localmodels-library/")
	if currentIsLocal && opts.ModelSource != nil && len(activeModelIDs) > 0 && needsSourceMigration {
		currentSavedRuntimeModel := ""
		if currentOverlay != nil && currentOverlay.Mode == "local" {
			currentSavedRuntimeModel = currentOverlay.RuntimeModel
		}
		primaryID := activeModelIDs[0]
		if currentSavedRuntimeModel != "" {
			for _, id := range activeModelIDs {
				if _, rec, ok := findDiskModelByID(stateDir, id); ok && sameLocalPiModel(rec.PiModel, currentSavedRuntimeModel) {
					primaryID = id
					break
				}
			}
		}
		applyCtx, applyCancel := context.WithTimeout(ctx, 30*time.Second)
		if _, err := opts.ModelSource.Apply(applyCtx, ModelSourceApply{
			Mode:         "local",
			Runtime:      "pi",
			LocalModelID: primaryID,
		}); err != nil {
			slog.Warn("local_models.startup_restore_source_apply_failed", "model", primaryID, "error", err)
		}
		applyCancel()
	}

	if len(result.Restored) > 0 {
		l.Refresh(ctx)
		l.runtimeChanged()
		l.catalogChanged()
	} else if len(result.AlreadyHealthy) > 0 {
		l.scheduleBackgroundRefresh()
	}
	return result, nil
}

func readSavedPlanModelID(stateDir string) string {
	path := PlanFile(stateDir)
	if path == "" {
		return ""
	}
	info, err := os.Lstat(path)
	if err != nil || !info.Mode().IsRegular() || !ownedByCurrentUser(info) || info.Size() > maxPlanFileBytes {
		return ""
	}
	raw, err := readBounded(path, maxPlanFileBytes)
	if err != nil {
		return ""
	}
	var doc struct {
		ModelID string `json:"model_id"`
		LLM     *struct {
			Model *struct {
				ID    string `json:"id"`
				Quant string `json:"quant"`
			} `json:"model"`
			ModelID string `json:"model_id"`
			Quant   string `json:"quant"`
		} `json:"llm"`
	}
	if json.Unmarshal(raw, &doc) != nil {
		return ""
	}
	if id := strings.TrimSpace(doc.ModelID); ValidModelID(id) {
		return id
	}
	if doc.LLM != nil {
		if doc.LLM.Model != nil {
			base := strings.TrimSpace(doc.LLM.Model.ID)
			quant := strings.TrimSpace(doc.LLM.Model.Quant)
			if base != "" && quant != "" {
				if candidate := base + ":" + quant; ValidModelID(candidate) {
					return candidate
				}
			}
			if ValidModelID(base) {
				return base
			}
		}
		base := strings.TrimSpace(doc.LLM.ModelID)
		quant := strings.TrimSpace(doc.LLM.Quant)
		if base != "" && quant != "" {
			if candidate := base + ":" + quant; ValidModelID(candidate) {
				return candidate
			}
		}
		if ValidModelID(base) {
			return base
		}
	}
	return ""
}

func isCustomOriginModel(origin, modelID string) bool {
	return strings.EqualFold(strings.TrimSpace(origin), "custom") ||
		strings.HasPrefix(strings.TrimSpace(modelID), "custom.")
}

func matchFallbackRestoreModel(records []diskModelRecord, savedRuntimeModel, savedPlanModelID string) string {
	for _, rec := range records {
		if rec.State == "failed" && isNonRecoverableFailedErrorCode(rec.ErrorCode) {
			continue
		}
		if savedRuntimeModel != "" && (sameLocalPiModel(rec.PiModel, savedRuntimeModel) ||
			(rec.PiSpec != nil && sameLocalPiModel(rec.PiSpec.PiModel, savedRuntimeModel))) {
			// Standby-First: if the selected runtime model is an installed custom
			// model, do not fall through to auto-loading an older curated plan model.
			if isCustomOriginModel(rec.Origin, rec.ID) {
				return ""
			}
			return rec.ID
		}
	}
	if savedPlanModelID != "" {
		for _, rec := range records {
			if isCustomOriginModel(rec.Origin, rec.ID) {
				continue
			}
			if rec.State == "failed" && isNonRecoverableFailedErrorCode(rec.ErrorCode) {
				continue
			}
			if rec.ID == savedPlanModelID {
				return rec.ID
			}
		}
	}
	return ""
}

func matchFallbackSnapshotModel(snapshot wire.LocalModelsSnapshot, savedRuntimeModel, savedPlanModelID string) string {
	for _, row := range snapshot.Models {
		if row.State == "absent" {
			continue
		}
		if row.State == "failed" && row.Error != nil && isNonRecoverableFailedErrorCode(row.Error.Code) {
			continue
		}
		if savedRuntimeModel != "" && sameLocalPiModel(row.PiModel, savedRuntimeModel) {
			// Standby-First: if the selected runtime model is an installed custom
			// model, do not fall through to auto-loading an older curated plan model.
			if isCustomOriginModel(row.Origin, row.ID) {
				return ""
			}
			return row.ID
		}
	}
	if savedPlanModelID != "" {
		for _, row := range snapshot.Models {
			if row.State == "absent" || isCustomOriginModel(row.Origin, row.ID) {
				continue
			}
			if row.State == "failed" && row.Error != nil && isNonRecoverableFailedErrorCode(row.Error.Code) {
				continue
			}
			if row.ID == savedPlanModelID {
				return row.ID
			}
		}
	}
	return ""
}
