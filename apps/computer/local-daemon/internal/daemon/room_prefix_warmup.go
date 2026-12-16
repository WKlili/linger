package daemon

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"log/slog"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/localmodels"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/protocol"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider/native"
)

const (
	defaultRoomWarmupDebounce    = 300 * time.Millisecond
	defaultRoomWarmupTimeout     = 25 * time.Second
	roomPreparePresenceTTL       = 2 * time.Minute
	maxRoomPrepareAgents         = 64
	roomWarmupWarmedTTL          = 5 * time.Minute
	maxRoomWarmupWarmed          = 32
	roomCustomMCPRelaysTTL       = 30 * time.Minute
	maxRoomCustomMCPRelays       = 64
	roomWarmupCapCacheTTL        = 30 * time.Second
	maxRoomWarmupCapCache        = 16
	legacyEngineRecentRoomWindow = 5 * time.Minute
)

type roomPrepareRecord struct {
	agentIDs map[string]struct{}
	lastSeen time.Time
}

type roomWarmupCapEntry struct {
	caps     localmodels.PolyStrataWarmupCapabilities
	probedAt time.Time
}

type roomPrefixWarmupTarget struct {
	agentID     string
	roomID      string
	fingerprint string
	spec        provider.OperationSpec
	req         RoomPrefixWarmupRequest
}

func timeIdentity(t time.Time) time.Time                    { return t }
func roomPrepareTimestamp(r roomPrepareRecord) time.Time    { return r.lastSeen }
func roomWarmupCapTimestamp(e roomWarmupCapEntry) time.Time { return e.probedAt }

func evictOldestMapKey[V any](entries map[string]V, timestamp func(V) time.Time) {
	var oldestKey string
	var oldestTime time.Time
	first := true
	for key, entry := range entries {
		ts := timestamp(entry)
		if first || ts.Before(oldestTime) || (ts.Equal(oldestTime) && key < oldestKey) {
			oldestKey = key
			oldestTime = ts
			first = false
		}
	}
	if !first {
		delete(entries, oldestKey)
	}
}

func pruneBoundedTTLMap[V any](entries map[string]V, now time.Time, ttl time.Duration, maxEntries int, timestamp func(V) time.Time) {
	for key, entry := range entries {
		if now.Sub(timestamp(entry)) > ttl {
			delete(entries, key)
		}
	}
	for len(entries) > maxEntries {
		evictOldestMapKey(entries, timestamp)
	}
}

func putBoundedTTLMap[V any](entries *map[string]V, key string, value V, now time.Time, ttl time.Duration, maxEntries int, timestamp func(V) time.Time) {
	if *entries == nil {
		*entries = make(map[string]V)
	}
	pruneBoundedTTLMap(*entries, now, ttl, maxEntries, timestamp)
	if _, exists := (*entries)[key]; !exists {
		for len(*entries) >= maxEntries {
			evictOldestMapKey(*entries, timestamp)
		}
	}
	(*entries)[key] = value
}

func parseMetaRoomContextKey(key string) (agentID, roomID string, ok bool) {
	var parts []string
	if json.Unmarshal([]byte(key), &parts) != nil {
		return "", "", false
	}
	if len(parts) != 4 || parts[0] != "meta" || parts[2] != "room" {
		return "", "", false
	}
	if strings.TrimSpace(parts[1]) == "" || strings.TrimSpace(parts[3]) == "" {
		return "", "", false
	}
	return parts[1], parts[3], true
}

func hasCustomMCPRelays(raw json.RawMessage) bool {
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 || bytes.Equal(trimmed, []byte("null")) || bytes.Equal(trimmed, []byte("[]")) {
		return false
	}
	var items []json.RawMessage
	if err := json.Unmarshal(trimmed, &items); err != nil {
		// Fail closed on unrecognized non-empty relay payloads.
		return true
	}
	return len(items) > 0
}

func roomPrefixWarmupFingerprint(model, effort, workingDir, skillsDir, contextSkillDigest, effectivePrompt string) string {
	h := sha256.New()
	for i, part := range []string{model, effort, workingDir, skillsDir, contextSkillDigest, effectivePrompt} {
		if i > 0 {
			_, _ = h.Write([]byte{0})
		}
		_, _ = h.Write([]byte(part))
	}
	return hex.EncodeToString(h.Sum(nil))
}

func (d *Daemon) roomWarmupNow() time.Time {
	if d != nil && d.now != nil {
		return d.now()
	}
	return time.Now()
}

func (d *Daemon) effectiveRoomWarmupDebounce() time.Duration {
	if d != nil && d.roomWarmupDebounce > 0 {
		return d.roomWarmupDebounce
	}
	return defaultRoomWarmupDebounce
}

func (d *Daemon) effectiveRoomWarmupTimeout() time.Duration {
	if d != nil && d.roomWarmupTimeout > 0 {
		return d.roomWarmupTimeout
	}
	return defaultRoomWarmupTimeout
}

func (d *Daemon) hostRAMBytes() uint64 {
	if d == nil || d.hostRAMBytesFn == nil {
		return 0
	}
	return d.hostRAMBytesFn()
}

// hasActiveRoomWarmupBlocker checks whether draining, active Operations, a
// locally stopped Agent, active session compactions, or active model
// invocations should block Layer-2 Room warm-up. Callers must not hold
// d.roomWarmupMu so d.roomWarmupMu stays strictly a leaf lock.
func (d *Daemon) hasActiveRoomWarmupBlocker(agentID string) bool {
	d.admissionMu.Lock()
	draining := d.draining
	d.admissionMu.Unlock()
	if draining {
		return true
	}
	d.activeMu.Lock()
	activeOps := len(d.activeOperations)
	stopped := agentID != "" && d.locallyStopped[agentID]
	d.activeMu.Unlock()
	if activeOps > 0 || stopped {
		return true
	}
	d.sessionCompactMu.Lock()
	activeCompacts := len(d.sessionCompacts)
	d.sessionCompactMu.Unlock()
	if activeCompacts > 0 {
		return true
	}
	d.modelInvokeMu.Lock()
	activeInvokes := len(d.modelInvokes)
	d.modelInvokeMu.Unlock()
	return activeInvokes > 0
}

// recordRoomOperationActivity remembers the latest Meta Room activity (on
// Operation start and completion) so legacy PolyStrata servers without
// ephemeral_non_evicting can protect a recently active Room's KV cache from
// eviction by another Room.
func (d *Daemon) recordRoomOperationActivity(executionContextKey string) {
	if d == nil {
		return
	}
	_, roomID, ok := parseMetaRoomContextKey(executionContextKey)
	if !ok {
		return
	}
	now := d.roomWarmupNow()
	d.roomWarmupMu.Lock()
	d.lastOperationRoomID = roomID
	d.lastOperationAt = now
	d.roomWarmupMu.Unlock()
}

func (d *Daemon) shouldProtectRecentRoom(roomID string, now time.Time) bool {
	if d == nil {
		return false
	}
	d.roomWarmupMu.Lock()
	defer d.roomWarmupMu.Unlock()
	return d.lastOperationRoomID != "" &&
		d.lastOperationRoomID != roomID &&
		now.Sub(d.lastOperationAt) < legacyEngineRecentRoomWindow
}

// recordRoomCustomMCPRelays tracks whether a Meta Room execution context was
// observed on operation.start with custom external MCP relays attached. It
// acquires only the leaf lock d.roomWarmupMu, so callers may invoke it while
// holding d.admissionMu.
func (d *Daemon) recordRoomCustomMCPRelays(executionContextKey string, hasCustom bool) {
	if d == nil {
		return
	}
	if _, _, ok := parseMetaRoomContextKey(executionContextKey); !ok {
		return
	}
	now := d.roomWarmupNow()
	d.roomWarmupMu.Lock()
	if !hasCustom {
		delete(d.roomCustomMCPRelays, executionContextKey)
		d.roomWarmupMu.Unlock()
		return
	}
	putBoundedTTLMap(&d.roomCustomMCPRelays, executionContextKey, now, now, roomCustomMCPRelaysTTL, maxRoomCustomMCPRelays, timeIdentity)
	d.roomWarmupMu.Unlock()
}

func (d *Daemon) roomHasObservedCustomMCPRelays(executionContextKey string) bool {
	if d == nil {
		return false
	}
	now := d.roomWarmupNow()
	d.roomWarmupMu.Lock()
	defer d.roomWarmupMu.Unlock()
	if len(d.roomCustomMCPRelays) == 0 {
		return false
	}
	pruneBoundedTTLMap(d.roomCustomMCPRelays, now, roomCustomMCPRelaysTTL, maxRoomCustomMCPRelays, timeIdentity)
	observedAt, exists := d.roomCustomMCPRelays[executionContextKey]
	return exists && now.Sub(observedAt) <= roomCustomMCPRelaysTTL
}

// recordRoomPresencePrepare records every Meta Room Agent observed on
// provider.prepare so multi-Agent Room fan-out is detected immediately as
// defense-in-depth and any pending Layer-2 warm-up for that Room is canceled.
func (d *Daemon) recordRoomPresencePrepare(contextKey string) {
	if d == nil {
		return
	}
	agentID, roomID, ok := parseMetaRoomContextKey(contextKey)
	if !ok {
		return
	}
	now := d.roomWarmupNow()
	var cancel context.CancelFunc
	d.roomWarmupMu.Lock()
	if d.roomPrepareAgents == nil {
		d.roomPrepareAgents = make(map[string]roomPrepareRecord)
	}
	pruneBoundedTTLMap(d.roomPrepareAgents, now, roomPreparePresenceTTL, maxRoomPrepareAgents, roomPrepareTimestamp)
	rec, exists := d.roomPrepareAgents[roomID]
	if !exists {
		for len(d.roomPrepareAgents) >= maxRoomPrepareAgents {
			evictOldestMapKey(d.roomPrepareAgents, roomPrepareTimestamp)
		}
		rec = roomPrepareRecord{agentIDs: make(map[string]struct{}, 2)}
	}
	rec.agentIDs[agentID] = struct{}{}
	rec.lastSeen = now
	d.roomPrepareAgents[roomID] = rec
	if len(rec.agentIDs) > 1 && d.roomWarmupRoomID == roomID && d.roomWarmupCancel != nil {
		d.roomWarmupGen++
		cancel = d.roomWarmupCancel
		d.roomWarmupCancel = nil
		d.roomWarmupRoomID = ""
		d.roomWarmupAgentID = ""
	}
	d.roomWarmupMu.Unlock()
	if cancel != nil {
		cancel()
	}
}

func (d *Daemon) probeRoomWarmupCapabilities(ctx context.Context, model string) localmodels.PolyStrataWarmupCapabilities {
	if d == nil || d.probeRoomWarmupCaps == nil || strings.TrimSpace(model) == "" {
		return localmodels.PolyStrataWarmupCapabilities{}
	}
	now := d.roomWarmupNow()
	d.roomWarmupMu.Lock()
	pruneBoundedTTLMap(d.roomWarmupCapCache, now, roomWarmupCapCacheTTL, maxRoomWarmupCapCache, roomWarmupCapTimestamp)
	if entry, ok := d.roomWarmupCapCache[model]; ok && now.Sub(entry.probedAt) < roomWarmupCapCacheTTL {
		d.roomWarmupMu.Unlock()
		return entry.caps
	}
	capGen := d.roomWarmupCapGen
	probeFn := d.probeRoomWarmupCaps
	d.roomWarmupMu.Unlock()

	caps := probeFn(ctx, model)
	if ctx.Err() != nil || !caps.Probed {
		return caps
	}

	cacheAt := d.roomWarmupNow()
	d.roomWarmupMu.Lock()
	if !d.roomWarmupClosed && d.roomWarmupCapGen == capGen {
		putBoundedTTLMap(&d.roomWarmupCapCache, model, roomWarmupCapEntry{caps: caps, probedAt: cacheAt}, cacheAt, roomWarmupCapCacheTTL, maxRoomWarmupCapCache, roomWarmupCapTimestamp)
	}
	d.roomWarmupMu.Unlock()
	return caps
}

func (d *Daemon) roomWarmupStillEligible(roomID string, gen uint64) bool {
	now := d.roomWarmupNow()
	d.roomWarmupMu.Lock()
	defer d.roomWarmupMu.Unlock()
	if d.roomWarmupClosed || d.roomWarmupGen != gen {
		return false
	}
	pruneBoundedTTLMap(d.roomPrepareAgents, now, roomPreparePresenceTTL, maxRoomPrepareAgents, roomPrepareTimestamp)
	if rec, exists := d.roomPrepareAgents[roomID]; exists && len(rec.agentIDs) > 1 {
		return false
	}
	return true
}

func (d *Daemon) clearRoomWarmupSlot(gen uint64) {
	d.roomWarmupMu.Lock()
	if d.roomWarmupGen == gen {
		d.roomWarmupCancel = nil
		d.roomWarmupRoomID = ""
		d.roomWarmupAgentID = ""
	}
	d.roomWarmupMu.Unlock()
}

func (d *Daemon) prepareRoomPrefixWarmupTarget(command protocol.Command, spec provider.OperationSpec) (roomPrefixWarmupTarget, bool) {
	if command.RuntimeType != "pi" || spec.OperationKind != "run.start" {
		return roomPrefixWarmupTarget{}, false
	}
	model := strings.TrimSpace(spec.Model)
	if model == "" || model == "pi-default" {
		model = strings.TrimSpace(spec.DefaultModel)
	}
	if model == "" || model == "pi-default" {
		return roomPrefixWarmupTarget{}, false
	}
	if _, normalized := d.managedPiDirForModel("pi", model); normalized != "" {
		model = normalized
	}
	if d.isLocalModelStandby("pi", model) {
		return roomPrefixWarmupTarget{}, false
	}
	if spec.LocalEngine == "" {
		spec.LocalEngine = d.resolveLocalPiEngine("pi", model)
		spec.ThinkingLevel = d.resolveLocalPiThinkingLevel("pi", model, spec.ThinkingLevel)
		spec.ContextWindow = d.resolveLocalModelContextWindow("pi", model, spec.ContextWindow)
	}
	if !native.IsPolyStrataLocalEngine(spec.LocalEngine) {
		return roomPrefixWarmupTarget{}, false
	}
	agentID, roomID, ok := parseMetaRoomContextKey(command.ExecutionContextKey)
	if !ok {
		return roomPrefixWarmupTarget{}, false
	}
	if hasCustomMCPRelays(spec.MCPRelays) || d.roomHasObservedCustomMCPRelays(command.ExecutionContextKey) {
		return roomPrefixWarmupTarget{}, false
	}
	workingDir := strings.TrimSpace(spec.WorkingDirectory)
	if workingDir == "" {
		return roomPrefixWarmupTarget{}, false
	}
	if info, err := os.Stat(workingDir); err != nil || !info.IsDir() {
		return roomPrefixWarmupTarget{}, false
	}
	if d.executor.PiSessionHasHistory(spec) {
		slog.Info("local_models.room_prefix_warmup_skipped",
			"agent_id", agentID,
			"room_id", roomID,
			"model", model,
			"engine", spec.LocalEngine,
			"reason", "session_has_history",
		)
		return roomPrefixWarmupTarget{}, false
	}

	runSpec := native.RunSpec{
		Dir:                workingDir,
		Model:              spec.Model,
		DefaultModel:       spec.DefaultModel,
		ContextWindow:      spec.ContextWindow,
		DisableMicroPrefix: d.executor.DisableMicroPrefix,
		SystemPrompt:       spec.SystemPrompt,
	}
	var skillsDir string
	if !native.UsesMinimalSkillIndex(runSpec) {
		candidate := filepath.Join(workingDir, ".agents", "skills")
		if info, err := os.Stat(candidate); err == nil && info.IsDir() {
			skillsDir = candidate
		}
	}
	effectivePrompt := native.EffectivePiSystemPrompt(runSpec)
	if strings.TrimSpace(effectivePrompt) == "" {
		return roomPrefixWarmupTarget{}, false
	}
	if d.hasActiveRoomWarmupBlocker(agentID) {
		return roomPrefixWarmupTarget{}, false
	}

	return roomPrefixWarmupTarget{
		agentID:     agentID,
		roomID:      roomID,
		fingerprint: roomPrefixWarmupFingerprint(model, spec.ThinkingLevel, workingDir, skillsDir, spec.ContextSkillDigest, effectivePrompt),
		spec:        spec,
		req: RoomPrefixWarmupRequest{
			Model:        model,
			Effort:       spec.ThinkingLevel,
			Engine:       spec.LocalEngine,
			WorkingDir:   workingDir,
			SkillsDir:    skillsDir,
			SystemPrompt: effectivePrompt,
		},
	}, true
}

func (d *Daemon) scheduleRoomPrefixWarmupSlot(target roomPrefixWarmupTarget) (context.Context, context.CancelFunc, uint64, bool) {
	now := d.roomWarmupNow()
	timeout := d.effectiveRoomWarmupTimeout()

	var (
		prevCancel context.CancelFunc
		warmCtx    context.Context
		cancel     context.CancelFunc
		myGen      uint64
	)
	d.roomWarmupMu.Lock()
	if d.roomWarmupClosed {
		d.roomWarmupMu.Unlock()
		return nil, nil, 0, false
	}
	pruneBoundedTTLMap(d.roomPrepareAgents, now, roomPreparePresenceTTL, maxRoomPrepareAgents, roomPrepareTimestamp)
	pruneBoundedTTLMap(d.roomWarmupWarmed, now, roomWarmupWarmedTTL, maxRoomWarmupWarmed, timeIdentity)
	if rec, exists := d.roomPrepareAgents[target.roomID]; exists && len(rec.agentIDs) > 1 {
		d.roomWarmupMu.Unlock()
		return nil, nil, 0, false
	}
	if warmedAt, warmed := d.roomWarmupWarmed[target.fingerprint]; warmed && now.Sub(warmedAt) <= roomWarmupWarmedTTL {
		d.roomWarmupMu.Unlock()
		return nil, nil, 0, false
	}
	prevCancel = d.roomWarmupCancel
	d.roomWarmupGen++
	myGen = d.roomWarmupGen
	warmCtx, cancel = context.WithTimeout(context.Background(), timeout)
	d.roomWarmupCancel = cancel
	d.roomWarmupRoomID = target.roomID
	d.roomWarmupAgentID = target.agentID
	d.roomWarmupWG.Add(1)
	d.roomWarmupMu.Unlock()

	if prevCancel != nil {
		prevCancel()
	}
	return warmCtx, cancel, myGen, true
}

func (d *Daemon) runRoomPrefixWarmup(
	warmCtx context.Context,
	cancel context.CancelFunc,
	gen uint64,
	target roomPrefixWarmupTarget,
	warmupFn func(context.Context, RoomPrefixWarmupRequest) (int, error),
) {
	defer d.roomWarmupWG.Done()
	defer cancel()
	defer d.clearRoomWarmupSlot(gen)

	timer := time.NewTimer(d.effectiveRoomWarmupDebounce())
	select {
	case <-warmCtx.Done():
		if !timer.Stop() {
			select {
			case <-timer.C:
			default:
			}
		}
		return
	case <-timer.C:
	}

	if d.hasActiveRoomWarmupBlocker(target.agentID) || !d.roomWarmupStillEligible(target.roomID, gen) {
		return
	}

	caps := d.probeRoomWarmupCapabilities(warmCtx, target.req.Model)
	if warmCtx.Err() != nil {
		return
	}
	if allow, reason := localmodels.ShouldRunRoomPrefixWarmup(caps, d.hostRAMBytes()); !allow {
		slog.Info("local_models.room_prefix_warmup_skipped",
			"agent_id", target.agentID,
			"room_id", target.roomID,
			"model", target.req.Model,
			"engine", target.req.Engine,
			"reason", reason,
		)
		return
	}
	if !caps.EphemeralNonEvicting && d.shouldProtectRecentRoom(target.roomID, d.roomWarmupNow()) {
		slog.Info("local_models.room_prefix_warmup_skipped",
			"agent_id", target.agentID,
			"room_id", target.roomID,
			"model", target.req.Model,
			"engine", target.req.Engine,
			"reason", "legacy_engine_protect_recent_room",
		)
		return
	}
	if d.executor.PiSessionHasHistory(target.spec) {
		slog.Info("local_models.room_prefix_warmup_skipped",
			"agent_id", target.agentID,
			"room_id", target.roomID,
			"model", target.req.Model,
			"engine", target.req.Engine,
			"reason", "session_has_history",
		)
		return
	}
	if d.hasActiveRoomWarmupBlocker(target.agentID) || !d.roomWarmupStillEligible(target.roomID, gen) {
		return
	}

	warmedTokens, err := func() (int, error) {
		releaseUse := d.acquireLocalModelUse("pi", target.req.Model)
		defer releaseUse()
		if warmCtx.Err() != nil {
			return 0, warmCtx.Err()
		}
		return warmupFn(warmCtx, target.req)
	}()

	recorded := false
	d.roomWarmupMu.Lock()
	if d.roomWarmupGen == gen {
		d.roomWarmupCancel = nil
		d.roomWarmupRoomID = ""
		d.roomWarmupAgentID = ""
		if err == nil && warmCtx.Err() == nil && warmedTokens > 0 && !d.roomWarmupClosed {
			now := d.roomWarmupNow()
			putBoundedTTLMap(&d.roomWarmupWarmed, target.fingerprint, now, now, roomWarmupWarmedTTL, maxRoomWarmupWarmed, timeIdentity)
			recorded = true
		}
	}
	d.roomWarmupMu.Unlock()

	if recorded {
		slog.Info("local_models.room_prefix_warmed",
			"agent_id", target.agentID,
			"room_id", target.roomID,
			"model", target.req.Model,
			"engine", target.req.Engine,
			"prompt_tokens", warmedTokens,
		)
	} else if err == nil && warmCtx.Err() == nil && warmedTokens == 0 {
		slog.Info("local_models.room_prefix_warmup_skipped",
			"agent_id", target.agentID,
			"room_id", target.roomID,
			"model", target.req.Model,
			"engine", target.req.Engine,
			"reason", "zero_tokens",
		)
	} else {
		slog.Debug("local_models.room_prefix_warmup_aborted",
			"agent_id", target.agentID,
			"room_id", target.roomID,
			"model", target.req.Model,
			"engine", target.req.Engine,
			"error", err,
			"ctx_error", warmCtx.Err(),
		)
	}
}

// maybeScheduleRoomPrefixWarmup schedules one detached, single-flight,
// best-effort Layer-2 ephemeral warm-up for a cold single-Agent PolyStrata
// Meta Room after compose-intent provider.prepare.
func (d *Daemon) maybeScheduleRoomPrefixWarmup(command protocol.Command, spec provider.OperationSpec) {
	if d == nil || d.warmupRoomPrefix == nil {
		return
	}
	target, ok := d.prepareRoomPrefixWarmupTarget(command, spec)
	if !ok {
		return
	}
	warmCtx, cancel, gen, ok := d.scheduleRoomPrefixWarmupSlot(target)
	if !ok {
		return
	}
	go d.runRoomPrefixWarmup(warmCtx, cancel, gen, target, d.warmupRoomPrefix)
}

// cancelRoomPrefixWarmup cancels any pending or in-flight Layer-2 Room warm-up
// and advances the generation fence so a racing completion cannot record its
// fingerprint.
func (d *Daemon) cancelRoomPrefixWarmup() {
	if d == nil {
		return
	}
	d.roomWarmupMu.Lock()
	d.roomWarmupGen++
	cancel := d.roomWarmupCancel
	d.roomWarmupCancel = nil
	d.roomWarmupRoomID = ""
	d.roomWarmupAgentID = ""
	d.roomWarmupMu.Unlock()
	if cancel != nil {
		cancel()
	}
}

// cancelRoomPrefixWarmupForAgent cancels any pending or in-flight Layer-2 Room
// warm-up belonging to agentID without disturbing other Agents.
func (d *Daemon) cancelRoomPrefixWarmupForAgent(agentID string) {
	if d == nil || agentID == "" {
		return
	}
	var cancel context.CancelFunc
	d.roomWarmupMu.Lock()
	if d.roomWarmupAgentID == agentID && d.roomWarmupCancel != nil {
		d.roomWarmupGen++
		cancel = d.roomWarmupCancel
		d.roomWarmupCancel = nil
		d.roomWarmupRoomID = ""
		d.roomWarmupAgentID = ""
	}
	d.roomWarmupMu.Unlock()
	if cancel != nil {
		cancel()
	}
}

// closeRoomPrefixWarmup cancels any pending or in-flight Layer-2 Room warm-up
// and prevents new ones from starting while the Daemon shuts down.
func (d *Daemon) closeRoomPrefixWarmup() {
	if d == nil {
		return
	}
	d.roomWarmupMu.Lock()
	d.roomWarmupClosed = true
	d.roomWarmupGen++
	d.roomWarmupCapGen++
	cancel := d.roomWarmupCancel
	d.roomWarmupCancel = nil
	d.roomWarmupRoomID = ""
	d.roomWarmupAgentID = ""
	d.roomWarmupMu.Unlock()
	if cancel != nil {
		cancel()
	}
}

// InvalidateRoomPrefixWarmups cancels any active Layer-2 Room warm-up and
// clears both the warmed-fingerprint and PolyStrata capability probe caches
// when local models unload, reload, or switch. It is safe to call on a nil
// Daemon.
func (d *Daemon) InvalidateRoomPrefixWarmups() {
	if d == nil {
		return
	}
	d.roomWarmupMu.Lock()
	d.roomWarmupGen++
	d.roomWarmupCapGen++
	cancel := d.roomWarmupCancel
	d.roomWarmupCancel = nil
	d.roomWarmupRoomID = ""
	d.roomWarmupAgentID = ""
	clear(d.roomWarmupWarmed)
	clear(d.roomWarmupCapCache)
	d.roomWarmupMu.Unlock()
	if cancel != nil {
		cancel()
	}
}
