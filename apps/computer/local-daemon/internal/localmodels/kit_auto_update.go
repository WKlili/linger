package localmodels

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/platform/privatefs"
)

const (
	// KitAutoUpdateEnvVar explicitly forces silent localmodels kit auto-updates
	// on ("1"/"true") or off ("0"/"false"/"off"/"disabled").
	KitAutoUpdateEnvVar = "LINGER_LOCALMODELS_KIT_AUTO_UPDATE"

	// AutoUpdatePrefsSchema identifies <toolsRoot>/auto-update.json documents.
	AutoUpdatePrefsSchema = "linger.localmodels-auto-update/v1"
	// AutoUpdatePrefsFileName persists the user's automatic update preference,
	// post-auto-update audit notice, and per-version anti-loop failure backoff.
	AutoUpdatePrefsFileName = "auto-update.json"
	// MaxAutoUpdatePrefsBytes bounds reads of <toolsRoot>/auto-update.json.
	MaxAutoUpdatePrefsBytes = 64 * 1024
	// MaxAutoUpdateFailures caps persisted per-version failure records.
	MaxAutoUpdateFailures = 32

	defaultAutoUpdateRetryBase            = 15 * time.Minute
	defaultAutoUpdateMaxRetryDelay        = 6 * time.Hour
	defaultAutoUpdateMaxTransientAttempts = 3

	// KitAutoUpdateSkipDisabled indicates the user turned off silent auto-updates.
	KitAutoUpdateSkipDisabled = "disabled"
	// KitAutoUpdateSkipEnvDisabled indicates LINGER_LOCALMODELS_KIT_AUTO_UPDATE disabled auto-updates.
	KitAutoUpdateSkipEnvDisabled = "env_disabled"
	// KitAutoUpdateSkipNonStable indicates the candidate is on a non-stable or prerelease channel.
	KitAutoUpdateSkipNonStable = "non_stable_channel"
	// KitAutoUpdateSkipNonThinKit indicates the candidate is not an npm-package-v2 thin kit.
	KitAutoUpdateSkipNonThinKit = "non_thin_kit"
	// KitAutoUpdateSkipRetryBackoff indicates a previous transient failure is cooling down.
	KitAutoUpdateSkipRetryBackoff = "retry_backoff"
	// KitAutoUpdateSkipFailureSuppressed indicates repeated or verification failures suppressed auto-apply.
	KitAutoUpdateSkipFailureSuppressed = "failure_suppressed"
)

// ErrKitAutoUpdateEnvForced is returned when LINGER_LOCALMODELS_KIT_AUTO_UPDATE
// locks automatic updates so the persisted user toggle cannot override it.
var ErrKitAutoUpdateEnvForced = errors.New("automatic localmodels kit updates are locked by LINGER_LOCALMODELS_KIT_AUTO_UPDATE")

var errAutoUpdateDisabledByUser = errors.New("automatic localmodels kit update canceled after opt-out")

// AutoUpdateFailureRecord tracks per-version silent auto-update failures and
// deterministic retry backoff so broken or unreachable releases never loop.
type AutoUpdateFailureRecord struct {
	Key           string `json:"key"`
	Version       string `json:"version"`
	SHA256        string `json:"sha256"`
	Attempts      int    `json:"attempts"`
	LastErrorCode string `json:"lastErrorCode,omitempty"`
	LastError     string `json:"lastError,omitempty"`
	LastFailedAt  string `json:"lastFailedAt"`
	NextRetryAt   string `json:"nextRetryAt,omitempty"`
	Suppressed    bool   `json:"suppressed,omitempty"`
}

// LastAutoUpdateRecord preserves auditable metadata for the most recent silent
// automatic update so UI transparency and rollback survive Daemon restarts.
type LastAutoUpdateRecord struct {
	Version         string              `json:"version"`
	PreviousVersion string              `json:"previousVersion,omitempty"`
	AppliedAt       string              `json:"appliedAt"`
	ReleaseNotes    map[string][]string `json:"releaseNotes,omitempty"`
	ReleaseNotesURL string              `json:"releaseNotesUrl,omitempty"`
	Acknowledged    bool                `json:"acknowledged,omitempty"`
}

// AutoUpdatePrefsRecord is the persisted <toolsRoot>/auto-update.json document.
// It stores only version/toggle/backoff metadata and never user PII or content.
type AutoUpdatePrefsRecord struct {
	Schema         string                    `json:"schema"`
	Enabled        *bool                     `json:"enabled,omitempty"`
	UpdatedAt      string                    `json:"updatedAt,omitempty"`
	LastAutoUpdate *LastAutoUpdateRecord     `json:"lastAutoUpdate,omitempty"`
	Failures       []AutoUpdateFailureRecord `json:"failures,omitempty"`
}

// AutoUpdatePrefsFilePath returns <toolsRoot>/auto-update.json, or "" when
// toolsRoot is empty.
func AutoUpdatePrefsFilePath(toolsRoot string) string {
	trimmed := strings.TrimSpace(toolsRoot)
	if trimmed == "" {
		return ""
	}
	return filepath.Join(filepath.Clean(trimmed), AutoUpdatePrefsFileName)
}

// ParseKitAutoUpdateEnv reads LINGER_LOCALMODELS_KIT_AUTO_UPDATE from env.
// Returns (value, true) when set to a recognized boolean token, or (true, false)
// when unset, empty, or unrecognized.
func ParseKitAutoUpdateEnv(environment map[string]string) (enabled bool, forced bool) {
	enabled, forced, _ = parseKitAutoUpdateEnv(environment)
	return enabled, forced
}

// UnrecognizedKitAutoUpdateEnv returns the trimmed non-empty value of
// LINGER_LOCALMODELS_KIT_AUTO_UPDATE when it is set to an unrecognized token.
func UnrecognizedKitAutoUpdateEnv(environment map[string]string) string {
	_, _, invalidRaw := parseKitAutoUpdateEnv(environment)
	return invalidRaw
}

func parseKitAutoUpdateEnv(environment map[string]string) (enabled bool, forced bool, invalidRaw string) {
	raw, ok := lookupEnvCaseInsensitive(environment, KitAutoUpdateEnvVar)
	if !ok {
		return true, false, ""
	}
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return true, false, ""
	}
	switch strings.ToLower(trimmed) {
	case "0", "false", "off", "no", "disabled":
		return false, true, ""
	case "1", "true", "on", "yes", "enabled":
		return true, true, ""
	default:
		return true, false, trimmed
	}
}

// ReadAutoUpdatePrefs reads <toolsRoot>/auto-update.json with bounded private
// file checks, returning an empty default record when the file does not exist.
func ReadAutoUpdatePrefs(toolsRoot string) (AutoUpdatePrefsRecord, error) {
	empty := AutoUpdatePrefsRecord{Schema: AutoUpdatePrefsSchema}
	filePath := AutoUpdatePrefsFilePath(toolsRoot)
	if filePath == "" {
		return empty, nil
	}
	raw, err := privatefs.ReadFile(filePath, MaxAutoUpdatePrefsBytes)
	if errors.Is(err, os.ErrNotExist) {
		return empty, nil
	}
	if err != nil {
		return empty, err
	}
	var doc AutoUpdatePrefsRecord
	if err := json.Unmarshal(raw, &doc); err != nil {
		return empty, fmt.Errorf("parse auto-update.json: %w", err)
	}
	if doc.Schema != AutoUpdatePrefsSchema {
		return empty, fmt.Errorf("unsupported auto-update.json schema %q", doc.Schema)
	}
	validFailures := make([]AutoUpdateFailureRecord, 0, len(doc.Failures))
	for _, rec := range doc.Failures {
		rec.Version = strings.TrimSpace(rec.Version)
		rec.SHA256 = strings.ToLower(strings.TrimSpace(rec.SHA256))
		if rec.Version == "" || !kitHex64Pattern.MatchString(rec.SHA256) || rec.Attempts < 1 {
			continue
		}
		rec.Key = RejectedKitKey(rec.Version, rec.SHA256)
		validFailures = append(validFailures, rec)
	}
	doc.Failures = validFailures
	if doc.LastAutoUpdate != nil {
		doc.LastAutoUpdate.Version = strings.TrimSpace(doc.LastAutoUpdate.Version)
		doc.LastAutoUpdate.PreviousVersion = strings.TrimSpace(doc.LastAutoUpdate.PreviousVersion)
		doc.LastAutoUpdate.AppliedAt = strings.TrimSpace(doc.LastAutoUpdate.AppliedAt)
		doc.LastAutoUpdate.ReleaseNotesURL = strings.TrimSpace(doc.LastAutoUpdate.ReleaseNotesURL)
		if doc.LastAutoUpdate.Version == "" || doc.LastAutoUpdate.AppliedAt == "" {
			doc.LastAutoUpdate = nil
		} else if doc.LastAutoUpdate.ReleaseNotesURL != "" && validatePublicHTTPSURL(doc.LastAutoUpdate.ReleaseNotesURL) != nil {
			doc.LastAutoUpdate.ReleaseNotesURL = ""
		}
	}
	return doc, nil
}

// WriteAutoUpdatePrefs atomically persists <toolsRoot>/auto-update.json with
// 0600 owner-only permissions.
func WriteAutoUpdatePrefs(toolsRoot string, doc AutoUpdatePrefsRecord) error {
	cleanRoot := filepath.Clean(strings.TrimSpace(toolsRoot))
	if cleanRoot == "" || cleanRoot == "." {
		return errors.New("tools root is required")
	}
	doc.Schema = AutoUpdatePrefsSchema
	if len(doc.Failures) > MaxAutoUpdateFailures {
		doc.Failures = doc.Failures[len(doc.Failures)-MaxAutoUpdateFailures:]
	}
	encoded, err := json.MarshalIndent(doc, "", "  ")
	if err != nil {
		return err
	}
	encoded = append(encoded, '\n')
	return privatefs.WriteFile(AutoUpdatePrefsFilePath(cleanRoot), encoded, false)
}

// SetAutoUpdateEnabled persists the owner's silent auto-update toggle and
// immediately publishes an updated KitUpdateStatus snapshot. Disabling while a
// silent background auto-update is in flight cancels it before activation.
func (u *KitUpdater) SetAutoUpdateEnabled(enabled bool) (KitUpdateStatus, error) {
	if u == nil || u.disabled {
		return KitUpdateStatus{State: KitUpdateStateDisabled}, ErrKitUpdateDisabled
	}
	if u.autoUpdateEnvForced {
		return u.Status(), ErrKitAutoUpdateEnvForced
	}
	if u.toolsRoot == "" {
		return u.Status(), ErrKitUpdateDisabled
	}

	u.prefsMu.Lock()
	u.mu.Lock()
	if u.closed {
		u.mu.Unlock()
		u.prefsMu.Unlock()
		return KitUpdateStatus{State: KitUpdateStateDisabled}, context.Canceled
	}
	u.mu.Unlock()

	doc, err := ReadAutoUpdatePrefs(u.toolsRoot)
	if err != nil {
		doc = AutoUpdatePrefsRecord{Schema: AutoUpdatePrefsSchema}
	}
	val := enabled
	doc.Enabled = &val
	doc.UpdatedAt = u.now().UTC().Format(time.RFC3339)
	if err := WriteAutoUpdatePrefs(u.toolsRoot, doc); err != nil {
		u.prefsMu.Unlock()
		return u.Status(), err
	}

	u.mu.Lock()
	if u.closed {
		u.mu.Unlock()
		u.prefsMu.Unlock()
		return KitUpdateStatus{State: KitUpdateStateDisabled}, context.Canceled
	}
	u.autoUpdatePrefEnabled = enabled
	effective, envForced := u.effectiveAutoUpdateEnabledLocked()
	u.status.AutoUpdateEnabled = effective
	u.status.AutoUpdateEnvForced = envForced
	var cancelAutoApply context.CancelFunc
	if !effective {
		cancelAutoApply = u.autoApplyCancel
		if u.status.State == KitUpdateStateAvailable && u.status.AutoUpdateSkipReason == "" {
			u.status.AutoUpdateSkipReason = KitAutoUpdateSkipDisabled
		}
	} else if u.status.AutoUpdateSkipReason == KitAutoUpdateSkipDisabled {
		u.status.AutoUpdateSkipReason = ""
	}
	u.statusSeq++
	seq := u.statusSeq
	snap := cloneKitUpdateStatus(u.status)
	u.mu.Unlock()
	u.prefsMu.Unlock()

	u.notifySeq(seq, snap)
	if cancelAutoApply != nil {
		cancelAutoApply()
	}
	return snap, nil
}

func (u *KitUpdater) isAutoApplyDisabled() (disabled bool, envForced bool) {
	u.mu.Lock()
	enabled, forced := u.effectiveAutoUpdateEnabledLocked()
	u.mu.Unlock()
	return !enabled, forced
}

func (u *KitUpdater) effectiveAutoUpdateEnabledLocked() (enabled bool, envForced bool) {
	if u.disabled {
		return false, false
	}
	if u.autoUpdateEnvForced {
		if u.disableAutoUpdate {
			return false, true
		}
		return u.autoUpdateEnvValue, true
	}
	if u.disableAutoUpdate {
		return false, false
	}
	return u.autoUpdatePrefEnabled, false
}

func (u *KitUpdater) hydrateAutoUpdateState(curVer string, curOrig KitOrigin, st *KitUpdateStatus) {
	if u == nil {
		return
	}
	prefs, err := ReadAutoUpdatePrefs(u.toolsRoot)
	if err != nil {
		u.logger.Warn("localmodels.kit_update.prefs_read_failed", "error", err)
		prefs = AutoUpdatePrefsRecord{Schema: AutoUpdatePrefsSchema}
	}
	u.autoUpdatePrefEnabled = true
	if prefs.Enabled != nil {
		u.autoUpdatePrefEnabled = *prefs.Enabled
	}
	enabled, envForced := u.effectiveAutoUpdateEnabledLocked()
	st.AutoUpdateEnabled = enabled
	st.AutoUpdateEnvForced = envForced

	rollbackAvail, prevVer := u.inspectRollbackTarget()
	st.RollbackAvailable = rollbackAvail
	if prevVer != "" {
		st.PreviousVersion = prevVer
	}

	if prefs.LastAutoUpdate != nil &&
		!prefs.LastAutoUpdate.Acknowledged &&
		curOrig == KitOriginActive &&
		curVer != "" &&
		prefs.LastAutoUpdate.Version == curVer {
		st.AutoUpdated = true
		st.AutoUpdatedAt = prefs.LastAutoUpdate.AppliedAt
		if prefs.LastAutoUpdate.PreviousVersion != "" {
			st.PreviousVersion = prefs.LastAutoUpdate.PreviousVersion
		}
		if len(prefs.LastAutoUpdate.ReleaseNotes) > 0 {
			st.ReleaseNotes = cloneReleaseNotes(prefs.LastAutoUpdate.ReleaseNotes)
		}
		if prefs.LastAutoUpdate.ReleaseNotesURL != "" {
			st.ReleaseNotesURL = prefs.LastAutoUpdate.ReleaseNotesURL
		}
		if st.LastAppliedAt == "" {
			st.LastAppliedAt = prefs.LastAutoUpdate.AppliedAt
		}
	}
}

func (u *KitUpdater) inspectRollbackTarget() (available bool, previousVersion string) {
	if u == nil || u.disabled || u.toolsRoot == "" {
		return false, ""
	}
	if u.toolHandle.ActiveOrigin() != KitOriginActive {
		return false, ""
	}
	verifyOpts := u.verifyManifestOptions()
	active, err := ReadVerifiedActiveKit(u.toolsRoot, verifyOpts)
	if err != nil || active == nil {
		return false, ""
	}
	if active.Record.Previous != nil {
		prevSnap := *active.Record.Previous
		prevOpts := verifyOpts
		prevOpts.Target = prevSnap.Target
		prevManifest, prevKit, err := VerifyAndValidateKitManifest([]byte(prevSnap.ManifestRaw), prevSnap.Signature, prevOpts)
		if err != nil {
			return false, ""
		}
		if _, _, _, err := verifyKitDirectory(u.toolsRoot, prevSnap.KitDir, prevSnap.Target, &prevKit); err != nil {
			return false, ""
		}
		return true, prevManifest.Version
	}

	bundledTarget := u.bundledTool
	if bundledTarget != nil {
		if _, bundledDir, okBundled := KitDirFromTool(bundledTarget); okBundled && samePathOrResolvedParent(bundledDir, active.KitDir) {
			bundledTarget = nil
		}
	}
	if bundledTarget == nil {
		if persisted, _, readErr := ReadVerifiedBundledKit(u.toolsRoot, u.toolHandle.Current()); readErr == nil && persisted != nil {
			if _, persistedDir, okPersisted := KitDirFromTool(persisted); !okPersisted || !samePathOrResolvedParent(persistedDir, active.KitDir) {
				bundledTarget = persisted
			}
		}
	}
	if bundledTarget == nil || !bundledTarget.installed() {
		return false, ""
	}
	ver := bundledTarget.VersionFromDisk()
	if ver == "" {
		ver = u.bundledVersion
	}
	return true, ver
}

func (u *KitUpdater) autoApplySkipReason(cand *verifiedKitCandidate, now time.Time) (reason string, lastErr string) {
	if cand == nil {
		return KitAutoUpdateSkipDisabled, ""
	}
	u.mu.Lock()
	enabled, envForced := u.effectiveAutoUpdateEnabledLocked()
	u.mu.Unlock()
	if !enabled {
		if envForced {
			return KitAutoUpdateSkipEnvDisabled, ""
		}
		return KitAutoUpdateSkipDisabled, ""
	}
	// Silent auto-update strictly applies stable non-prerelease signed thin kits
	// (npm-package-v2) and never next/RC channels or monolithic v1 archives.
	if cand.manifest.Channel != KitChannelStable || IsPrereleaseVersion(cand.manifest.Version) {
		return KitAutoUpdateSkipNonStable, ""
	}
	if cand.manifest.Compatibility.ArchiveLayout != SupportedKitArchiveLayoutV2 {
		return KitAutoUpdateSkipNonThinKit, ""
	}
	if IsKitRejected(u.toolsRoot, cand.manifest.Version, cand.kit.SHA256) {
		return KitAutoUpdateSkipFailureSuppressed, ""
	}
	u.prefsMu.Lock()
	prefs, err := ReadAutoUpdatePrefs(u.toolsRoot)
	u.prefsMu.Unlock()
	if err != nil {
		return "", ""
	}
	wantKey := RejectedKitKey(cand.manifest.Version, cand.kit.SHA256)
	for _, rec := range prefs.Failures {
		if rec.Key != wantKey {
			continue
		}
		if rec.Suppressed {
			return KitAutoUpdateSkipFailureSuppressed, rec.LastError
		}
		if rec.NextRetryAt != "" {
			if nextAt, parseErr := time.Parse(time.RFC3339, rec.NextRetryAt); parseErr == nil && nextAt.After(now) {
				return KitAutoUpdateSkipRetryBackoff, rec.LastError
			}
		}
	}
	return "", ""
}

func isDeterministicKitAutoUpdateFailure(code string) bool {
	switch code {
	case "smoke_test_failed",
		"unpack_verify_failed",
		"kit_migrate_failed",
		"live_verify_failed",
		"checksum_mismatch",
		"size_mismatch",
		"invalid_download_url":
		return true
	default:
		return false
	}
}

func (u *KitUpdater) recordAutoUpdateFailure(cand *verifiedKitCandidate, code, message string) (skipReason string) {
	if u == nil || cand == nil || u.toolsRoot == "" {
		return ""
	}
	if code == "canceled" || code == "library_stopping" {
		return ""
	}
	now := u.now().UTC()
	nowStr := now.Format(time.RFC3339)
	key := RejectedKitKey(cand.manifest.Version, cand.kit.SHA256)
	cleanMessage := clip(strings.TrimSpace(message), 400)

	// Deterministic package/verification failures also record in rejected.json so
	// broken builds are never retried until a new version/sha256 is published or
	// the user explicitly force-retries.
	if code == "smoke_test_failed" || code == "unpack_verify_failed" {
		if rejErr := RecordRejectedKit(u.toolsRoot, RejectedKitEntry{
			Version:    cand.manifest.Version,
			SHA256:     cand.kit.SHA256,
			Reason:     code + ": " + cleanMessage,
			RejectedAt: nowStr,
		}); rejErr != nil {
			u.logger.Warn("localmodels.kit_update.record_rejected_failed", "error", rejErr)
		}
	}

	u.prefsMu.Lock()
	defer u.prefsMu.Unlock()

	doc, err := ReadAutoUpdatePrefs(u.toolsRoot)
	if err != nil {
		doc = AutoUpdatePrefsRecord{Schema: AutoUpdatePrefsSchema}
	}
	var existing AutoUpdateFailureRecord
	filtered := make([]AutoUpdateFailureRecord, 0, len(doc.Failures)+1)
	for _, rec := range doc.Failures {
		if rec.Key == key {
			existing = rec
			continue
		}
		filtered = append(filtered, rec)
	}

	attempts := existing.Attempts + 1
	rec := AutoUpdateFailureRecord{
		Key:           key,
		Version:       cand.manifest.Version,
		SHA256:        cand.kit.SHA256,
		Attempts:      attempts,
		LastErrorCode: code,
		LastError:     cleanMessage,
		LastFailedAt:  nowStr,
	}

	maxAttempts := u.autoUpdateMaxAttempts
	if maxAttempts <= 0 {
		maxAttempts = defaultAutoUpdateMaxTransientAttempts
	}
	if isDeterministicKitAutoUpdateFailure(code) || attempts >= maxAttempts {
		rec.Suppressed = true
		skipReason = KitAutoUpdateSkipFailureSuppressed
	} else {
		base := u.autoUpdateRetryBase
		if base <= 0 {
			base = defaultAutoUpdateRetryBase
		}
		delay := base
		for range attempts - 1 {
			if delay >= defaultAutoUpdateMaxRetryDelay/4 {
				delay = defaultAutoUpdateMaxRetryDelay
				break
			}
			delay *= 4
		}
		if delay > defaultAutoUpdateMaxRetryDelay {
			delay = defaultAutoUpdateMaxRetryDelay
		}
		rec.NextRetryAt = now.Add(delay).Format(time.RFC3339)
		skipReason = KitAutoUpdateSkipRetryBackoff
	}

	filtered = append(filtered, rec)
	doc.Failures = filtered
	doc.UpdatedAt = nowStr
	if writeErr := WriteAutoUpdatePrefs(u.toolsRoot, doc); writeErr != nil {
		u.logger.Warn("localmodels.kit_update.prefs_write_failed", "error", writeErr)
	}
	return skipReason
}

func (u *KitUpdater) recordAutoUpdateSuccess(cand *verifiedKitCandidate, prevVersion, appliedAt string) {
	if u == nil || cand == nil || u.toolsRoot == "" {
		return
	}
	u.prefsMu.Lock()
	defer u.prefsMu.Unlock()

	doc, err := ReadAutoUpdatePrefs(u.toolsRoot)
	if err != nil {
		doc = AutoUpdatePrefsRecord{Schema: AutoUpdatePrefsSchema}
	}
	key := RejectedKitKey(cand.manifest.Version, cand.kit.SHA256)
	filtered := make([]AutoUpdateFailureRecord, 0, len(doc.Failures))
	for _, rec := range doc.Failures {
		if rec.Key == key {
			continue
		}
		filtered = append(filtered, rec)
	}
	doc.Failures = filtered
	doc.LastAutoUpdate = &LastAutoUpdateRecord{
		Version:         cand.manifest.Version,
		PreviousVersion: strings.TrimSpace(prevVersion),
		AppliedAt:       appliedAt,
		ReleaseNotes:    cloneReleaseNotes(cand.manifest.ReleaseNotes),
		ReleaseNotesURL: strings.TrimSpace(cand.manifest.ReleaseNotesURL),
		Acknowledged:    false,
	}
	doc.UpdatedAt = appliedAt
	if writeErr := WriteAutoUpdatePrefs(u.toolsRoot, doc); writeErr != nil {
		u.logger.Warn("localmodels.kit_update.prefs_write_failed", "error", writeErr)
	}
}

func (u *KitUpdater) clearAutoUpdateAfterManualAction(clearVersion, clearSHA string) {
	if u == nil || u.toolsRoot == "" {
		return
	}
	u.prefsMu.Lock()
	defer u.prefsMu.Unlock()

	doc, err := ReadAutoUpdatePrefs(u.toolsRoot)
	if err != nil {
		return
	}
	changed := false
	if doc.LastAutoUpdate != nil {
		doc.LastAutoUpdate = nil
		changed = true
	}
	if clearVersion != "" && clearSHA != "" {
		wantKey := RejectedKitKey(clearVersion, clearSHA)
		filtered := make([]AutoUpdateFailureRecord, 0, len(doc.Failures))
		for _, rec := range doc.Failures {
			if rec.Key == wantKey {
				changed = true
				continue
			}
			filtered = append(filtered, rec)
		}
		doc.Failures = filtered
	}
	if !changed {
		return
	}
	doc.UpdatedAt = u.now().UTC().Format(time.RFC3339)
	if writeErr := WriteAutoUpdatePrefs(u.toolsRoot, doc); writeErr != nil {
		u.logger.Warn("localmodels.kit_update.prefs_write_failed", "error", writeErr)
	}
}

func (u *KitUpdater) acknowledgeAutoUpdateNotice() {
	if u == nil || u.toolsRoot == "" {
		return
	}
	u.prefsMu.Lock()
	defer u.prefsMu.Unlock()

	doc, err := ReadAutoUpdatePrefs(u.toolsRoot)
	if err != nil || doc.LastAutoUpdate == nil || doc.LastAutoUpdate.Acknowledged {
		return
	}
	doc.LastAutoUpdate.Acknowledged = true
	doc.UpdatedAt = u.now().UTC().Format(time.RFC3339)
	if writeErr := WriteAutoUpdatePrefs(u.toolsRoot, doc); writeErr != nil {
		u.logger.Warn("localmodels.kit_update.prefs_write_failed", "error", writeErr)
	}
}

func (u *KitUpdater) restoreAvailableAfterAutoOptOut(cand *verifiedKitCandidate, curVer string, curOrig KitOrigin, envForced bool) {
	skipReason := KitAutoUpdateSkipDisabled
	if envForced {
		skipReason = KitAutoUpdateSkipEnvDisabled
	}
	u.logger.Info("localmodels.kit_update.auto_apply_canceled_by_opt_out",
		"version", cand.manifest.Version,
		"reason", skipReason,
	)
	u.updateStatus(func(s *KitUpdateStatus) {
		s.State = KitUpdateStateAvailable
		s.Channel = cand.manifest.Channel
		s.CurrentVersion = curVer
		s.CurrentOrigin = curOrig
		s.AvailableVersion = cand.manifest.Version
		s.DownloadedBytes = 0
		s.SpeedBps = 0
		s.ErrorCode = ""
		s.ErrorMessage = ""
		s.AutoUpdateSkipReason = skipReason
		s.AutoUpdateLastError = ""
	})
}

func (u *KitUpdater) runBackgroundCycle(ctx context.Context) {
	if u == nil {
		return
	}
	if err := u.acquireOp(); err != nil {
		if !errors.Is(err, ErrKitUpdateInProgress) && !errors.Is(err, context.Canceled) {
			u.logger.Debug("localmodels.kit_update.background_check_skipped", "error", err)
		}
		return
	}
	defer u.releaseOp()
	opCtx, cancelOp := u.bindOperationContext(ctx)
	defer cancelOp()

	status, err := u.checkLocked(opCtx, KitCheckOptions{})
	if err != nil {
		if !errors.Is(err, context.Canceled) {
			u.logger.Debug("localmodels.kit_update.background_check_failed", "error", err)
		}
		return
	}
	if status.State != KitUpdateStateAvailable {
		return
	}

	u.mu.Lock()
	cand := u.candidate
	u.mu.Unlock()
	if cand == nil {
		return
	}

	skipReason, lastErr := u.autoApplySkipReason(cand, u.now().UTC())
	if skipReason != "" {
		u.logger.Info("localmodels.kit_update.auto_apply_skipped",
			"version", cand.manifest.Version,
			"channel", cand.manifest.Channel,
			"reason", skipReason,
		)
		u.updateStatus(func(s *KitUpdateStatus) {
			s.AutoUpdateSkipReason = skipReason
			if lastErr != "" {
				s.AutoUpdateLastError = lastErr
			}
		})
		return
	}

	autoApplyCtx, autoApplyCancel := context.WithCancel(opCtx)
	u.mu.Lock()
	enabled, envForced := u.effectiveAutoUpdateEnabledLocked()
	if !enabled {
		u.mu.Unlock()
		autoApplyCancel()
		curVer, curOrig, _, _ := u.inspectCurrentKit()
		u.restoreAvailableAfterAutoOptOut(cand, curVer, curOrig, envForced)
		return
	}
	u.autoApplyCancel = autoApplyCancel
	u.mu.Unlock()
	defer func() {
		u.mu.Lock()
		u.autoApplyCancel = nil
		u.mu.Unlock()
		autoApplyCancel()
	}()

	u.logger.Info("localmodels.kit_update.auto_apply_started",
		"version", cand.manifest.Version,
		"channel", cand.manifest.Channel,
		"bytes", cand.kit.Bytes,
	)

	curVer, curOrig, _, _ := u.inspectCurrentKit()
	staged, stageErr := u.stageAndVerifyCandidate(autoApplyCtx, cand, curVer, curOrig)
	if stageErr != nil {
		if disabled, envDisabled := u.isAutoApplyDisabled(); disabled {
			u.restoreAvailableAfterAutoOptOut(cand, curVer, curOrig, envDisabled)
			return
		}
		code := errorCodeFor(stageErr, "stage_failed")
		if opCtx.Err() != nil || u.ctx.Err() != nil || errors.Is(stageErr, context.Canceled) || code == "canceled" || code == "library_stopping" {
			u.logger.Debug("localmodels.kit_update.auto_apply_canceled",
				"version", cand.manifest.Version,
				"error_code", code,
			)
			return
		}
		recordedSkip := u.recordAutoUpdateFailure(cand, code, stageErr.Error())
		u.logger.Warn("localmodels.kit_update.auto_apply_failed",
			"version", cand.manifest.Version,
			"error_code", code,
			"skip_reason", recordedSkip,
			"error", stageErr,
		)
		u.updateStatus(func(s *KitUpdateStatus) {
			s.State = KitUpdateStateFailed
			s.CurrentVersion = curVer
			s.CurrentOrigin = curOrig
			s.ErrorCode = code
			s.ErrorMessage = stageErr.Error()
			s.SpeedBps = 0
			if recordedSkip != "" {
				s.AutoUpdateSkipReason = recordedSkip
				s.AutoUpdateLastError = stageErr.Error()
			}
		})
		return
	}

	if disabled, envDisabled := u.isAutoApplyDisabled(); disabled {
		u.restoreAvailableAfterAutoOptOut(cand, curVer, curOrig, envDisabled)
		return
	}

	appliedStatus, activateErr := u.activateStagedKit(autoApplyCtx, cand, staged, false, true)
	if activateErr != nil {
		if errors.Is(activateErr, errAutoUpdateDisabledByUser) {
			_, envDisabled := u.isAutoApplyDisabled()
			u.restoreAvailableAfterAutoOptOut(cand, curVer, curOrig, envDisabled)
			return
		}
		if disabled, envDisabled := u.isAutoApplyDisabled(); disabled && appliedStatus.State != KitUpdateStateRolledBack {
			u.restoreAvailableAfterAutoOptOut(cand, curVer, curOrig, envDisabled)
			return
		}
		code := errorCodeFor(activateErr, "activate_failed")
		if appliedStatus.State == KitUpdateStateRolledBack {
			if appliedStatus.ErrorCode != "" {
				code = appliedStatus.ErrorCode
			} else {
				code = "live_verify_failed"
			}
		}
		if opCtx.Err() != nil || u.ctx.Err() != nil || errors.Is(activateErr, context.Canceled) || code == "canceled" || code == "library_stopping" {
			u.logger.Debug("localmodels.kit_update.auto_apply_activation_canceled",
				"version", cand.manifest.Version,
				"error_code", code,
			)
			return
		}
		recordedSkip := u.recordAutoUpdateFailure(cand, code, activateErr.Error())
		u.logger.Warn("localmodels.kit_update.auto_apply_activation_failed",
			"version", cand.manifest.Version,
			"state", appliedStatus.State,
			"skip_reason", recordedSkip,
			"error", activateErr,
		)
		if recordedSkip != "" {
			u.updateStatus(func(s *KitUpdateStatus) {
				s.AutoUpdateSkipReason = recordedSkip
				s.AutoUpdateLastError = activateErr.Error()
			})
		}
		return
	}

	u.logger.Info("localmodels.kit_update.auto_apply_completed",
		"version", appliedStatus.CurrentVersion,
		"previous_version", appliedStatus.PreviousVersion,
	)
}
