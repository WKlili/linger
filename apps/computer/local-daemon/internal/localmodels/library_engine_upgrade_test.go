package localmodels

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

func writeEngineUpgradeCapableKit(t *testing.T, fake *fakeTool) {
	t.Helper()
	manifest := `{
		"schemaVersion": 1,
		"version": "0.1.0.dev115",
		"compatibility": {"cliContract": "3.2"},
		"capabilities": {"engineUpgrade": "1.0", "library": "2.1", "fullShutdown": "1.0"}
	}`
	if err := os.WriteFile(filepath.Join(fake.tool.ModuleDirectory, "tool.json"), []byte(manifest), 0o600); err != nil {
		t.Fatal(err)
	}
}

func modelWithEngineUpdate(id, state string, upgradeable bool, blockedReason string) map[string]any {
	row := model(id, state)
	row["engine"] = "polystrata"
	row["engine_label"] = "PolyStrata 0.2.19-poly.1 · CUDA"
	row["concurrency"] = 2
	row["installed_engine"] = map[string]any{
		"family":  "polystrata",
		"tag":     "polystrata-0.2.19-poly.1-cu128",
		"version": "0.2.19-poly.1",
		"backend": "cuda",
		"label":   "PolyStrata 0.2.19-poly.1 · CUDA",
	}
	row["target_engine"] = map[string]any{
		"family":  "polystrata",
		"tag":     "polystrata-0.2.20-poly.1-cu128",
		"version": "0.2.20-poly.1",
		"backend": "cuda",
		"label":   "PolyStrata 0.2.20-poly.1 · CUDA",
	}
	update := map[string]any{
		"available":        true,
		"upgradeable":      upgradeable,
		"download_bytes":   120_000_000,
		"disk_delta_bytes": -15_000_000,
		"reuses_weights":   true,
		"requires_restart": state == "loaded",
		"release_notes":    "Faster prefix cache and lower VRAM footprint.",
	}
	if blockedReason != "" {
		update["blocked_reason"] = blockedReason
	}
	row["engine_update"] = update
	return row
}

func TestStatusParsesEngineUpdateAndToleratesLegacySnapshots(t *testing.T) {
	t.Run("parses_additive_engine_update_fields", func(t *testing.T) {
		doc := status(modelWithEngineUpdate(testModel, "loaded", true, ""))
		encoded, err := json.Marshal(doc)
		if err != nil {
			t.Fatal(err)
		}
		snap, err := mapStatus(encoded, time.Date(2026, 12, 6, 12, 0, 0, 0, time.UTC))
		if err != nil {
			t.Fatalf("mapStatus error = %v", err)
		}
		row := modelState(snap, testModel)
		if row == nil || row.EngineUpdate == nil {
			t.Fatalf("expected engine_update on loaded model, got %+v", row)
		}
		eu := row.EngineUpdate
		if !eu.Available || !eu.Upgradeable ||
			eu.InstalledVersion != "0.2.19-poly.1" || eu.TargetVersion != "0.2.20-poly.1" ||
			eu.InstalledLabel != "PolyStrata 0.2.19-poly.1 · CUDA" || eu.TargetLabel != "PolyStrata 0.2.20-poly.1 · CUDA" ||
			eu.DownloadBytes == nil || *eu.DownloadBytes != 120_000_000 ||
			eu.DiskDeltaBytes == nil || *eu.DiskDeltaBytes != -15_000_000 ||
			eu.ReusesWeights == nil || !*eu.ReusesWeights ||
			eu.RequiresRestart == nil || !*eu.RequiresRestart ||
			eu.ReleaseNotes != "Faster prefix cache and lower VRAM footprint." {
			t.Fatalf("unexpected engine_update: %+v", eu)
		}
	})

	t.Run("sanitizes_blocked_reason_and_ignores_absent_rows", func(t *testing.T) {
		blocked := modelWithEngineUpdate("blocked:Q4", "idle", false, "CUDA_DRIVER_UPDATE_REQUIRED")
		badReason := modelWithEngineUpdate("bad-reason:Q4", "idle", false, "not valid reason!!!")
		absent := modelWithEngineUpdate("absent:Q4", "absent", true, "")
		doc := status(blocked, badReason, absent)
		encoded, _ := json.Marshal(doc)
		snap, err := mapStatus(encoded, time.Now())
		if err != nil {
			t.Fatal(err)
		}
		if row := modelState(snap, "blocked:Q4"); row == nil || row.EngineUpdate == nil || row.EngineUpdate.BlockedReason != "cuda_driver_update_required" || row.EngineUpdate.Upgradeable {
			t.Fatalf("blocked row = %+v", row)
		}
		if row := modelState(snap, "bad-reason:Q4"); row == nil || row.EngineUpdate == nil || row.EngineUpdate.BlockedReason != "" {
			t.Fatalf("invalid blocked_reason should be dropped, got %+v", row)
		}
		if row := modelState(snap, "absent:Q4"); row == nil || row.EngineUpdate != nil {
			t.Fatalf("absent model must not carry engine_update, got %+v", row)
		}
	})

	t.Run("tolerates_legacy_kit_without_engine_update", func(t *testing.T) {
		doc := status(model(testModel, "loaded"))
		encoded, _ := json.Marshal(doc)
		snap, err := mapStatus(encoded, time.Now())
		if err != nil {
			t.Fatal(err)
		}
		if row := modelState(snap, testModel); row == nil || row.EngineUpdate != nil {
			t.Fatalf("legacy snapshot should have nil engine_update, got %+v", row)
		}
	})
}

func TestToolSupportsEngineUpgradeCapabilityGate(t *testing.T) {
	t.Run("version_string_capability_in_tool_json", func(t *testing.T) {
		root := t.TempDir()
		modDir := filepath.Join(root, "modules")
		if err := os.MkdirAll(modDir, 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(root, "tool.json"), []byte(`{"capabilities":{"engineUpgrade":"1.0"}}`), 0o600); err != nil {
			t.Fatal(err)
		}
		tool := &Tool{ModuleDirectory: modDir}
		if !tool.SupportsEngineUpgrade() {
			t.Fatal("expected SupportsEngineUpgrade() = true for engineUpgrade '1.0'")
		}
	})

	t.Run("compatibility_json_cli_contract_3_2", func(t *testing.T) {
		root := t.TempDir()
		modDir := filepath.Join(root, "modules")
		pkgDir := filepath.Join(modDir, "localmodels")
		if err := os.MkdirAll(pkgDir, 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(pkgDir, "compatibility.json"), []byte(`{"compatibility":{"cliContract":"3.2"}}`), 0o600); err != nil {
			t.Fatal(err)
		}
		tool := &Tool{ModuleDirectory: modDir}
		if !tool.SupportsEngineUpgrade() {
			t.Fatal("expected SupportsEngineUpgrade() = true for cliContract 3.2")
		}
	})

	t.Run("legacy_dev111_kit_without_engine_upgrade_returns_false", func(t *testing.T) {
		root := t.TempDir()
		modDir := filepath.Join(root, "modules")
		if err := os.MkdirAll(modDir, 0o700); err != nil {
			t.Fatal(err)
		}
		manifest := `{"schemaVersion":1,"version":"0.1.0.dev111","assets":{"modules/localmodels/__main__.py":"a","modules/localmodels/library_cli.py":"b"}}`
		if err := os.WriteFile(filepath.Join(root, "tool.json"), []byte(manifest), 0o600); err != nil {
			t.Fatal(err)
		}
		tool := &Tool{ModuleDirectory: modDir}
		if tool.SupportsEngineUpgrade() {
			t.Fatal("expected SupportsEngineUpgrade() = false for legacy dev111 kit")
		}
	})

	t.Run("explicit_false_disables_engine_upgrade", func(t *testing.T) {
		root := t.TempDir()
		modDir := filepath.Join(root, "modules")
		if err := os.MkdirAll(modDir, 0o700); err != nil {
			t.Fatal(err)
		}
		manifest := `{"compatibility":{"cliContract":"3.2"},"capabilities":{"engineUpgrade":false}}`
		if err := os.WriteFile(filepath.Join(root, "tool.json"), []byte(manifest), 0o600); err != nil {
			t.Fatal(err)
		}
		tool := &Tool{ModuleDirectory: modDir}
		if tool.SupportsEngineUpgrade() {
			t.Fatal("expected SupportsEngineUpgrade() = false when explicitly false")
		}
	})
}

func TestEngineUpgradeOlderKitRefusesUnsupported(t *testing.T) {
	fake := newFakeTool(t)
	if err := os.WriteFile(filepath.Join(fake.tool.ModuleDirectory, "tool.json"), []byte(`{"version":"0.1.0.dev111","assets":{"localmodels/library_cli.py":"a"}}`), 0o600); err != nil {
		t.Fatal(err)
	}
	fake.write("status.json", status(model(testModel, "idle")))
	record := &recorder{}
	lib := newLibrary(t, fake, record, 10*time.Millisecond)
	lib.Refresh(context.Background())

	refusal, answered := lib.Act(context.Background(), Action{Name: ActionUpgradeEngine, Model: testModel}, soon())
	if !answered || refusal == nil || refusal.Code != CodeEngineUpgradeUnsupported {
		t.Fatalf("Act(upgrade_engine) on older kit = (%+v, %v), want ENGINE_UPGRADE_UNSUPPORTED", refusal, answered)
	}
	for _, call := range fake.calls() {
		if strings.HasPrefix(call, "upgrade ") {
			t.Fatalf("older kit should never spawn library upgrade, saw %q", call)
		}
	}
}

func TestEngineUpgradeIdleModelImmediateRebind(t *testing.T) {
	fake := newFakeTool(t)
	writeEngineUpgradeCapableKit(t, fake)
	fake.write("status.json", status(modelWithEngineUpdate(testModel, "idle", true, "")))

	upgradedRow := model(testModel, "idle")
	upgradedRow["engine"] = "polystrata"
	upgradedRow["engine_label"] = "PolyStrata 0.2.20-poly.1 · CUDA"
	upgradedRow["engine_update"] = map[string]any{"available": false, "upgradeable": false}
	afterStatus, _ := json.Marshal(status(upgradedRow))

	fake.script("upgrade", fakeScript{
		Lines: []fakeLine{
			{Line: json.RawMessage(`{"schema":"localmodels.library-upgrade-event/v1","event":"plan","models":[{"model_id":"` + testModel + `"}]}`)},
			{Line: json.RawMessage(`{"schema":"localmodels.library-upgrade-event/v1","event":"stage_start","engine_tag":"polystrata-0.2.20-poly.1-cu128","total_bytes":1000}`)},
			{Line: json.RawMessage(`{"schema":"localmodels.library-upgrade-event/v1","event":"stage_done","engine_tag":"polystrata-0.2.20-poly.1-cu128","ok":true}`)},
			{Line: json.RawMessage(`{"schema":"localmodels.library-upgrade-event/v1","event":"model_swap_start","model_id":"` + testModel + `","was_loaded":false}`)},
			{Line: json.RawMessage(`{"schema":"localmodels.library-upgrade-event/v1","event":"model_done","model_id":"` + testModel + `","ok":true,"was_loaded":false,"rolled_back":false}`)},
			{Line: json.RawMessage(`{"schema":"localmodels.library-upgrade-event/v1","event":"result","ok":true,"upgraded":["` + testModel + `"],"failed":[],"rolled_back":[]}`)},
		},
		StatusAfter: afterStatus,
	})

	record := &recorder{}
	lib := newLibrary(t, fake, record, 10*time.Millisecond)
	lib.Refresh(context.Background())
	changesBefore := record.changes()

	refusal, answered := lib.Act(context.Background(), Action{Name: ActionUpgradeEngine, Model: testModel}, soon())
	if !answered || refusal != nil {
		t.Fatalf("Act(upgrade_engine) on idle model = (%+v, %v), want accepted", refusal, answered)
	}

	waitFor(t, "idle engine upgrade refresh and runtimeChanged", func() bool {
		row := modelState(record.last(), testModel)
		return row != nil && row.State == "idle" &&
			row.EngineLabel == "PolyStrata 0.2.20-poly.1 · CUDA" &&
			row.EngineUpdate != nil && !row.EngineUpdate.Available &&
			record.changes() > changesBefore
	})
}

func TestEngineUpgradeLoadedFourPhaseProgressEnsureLoadedAndCacheInvalidation(t *testing.T) {
	fake := newFakeTool(t)
	writeEngineUpgradeCapableKit(t, fake)

	// Stub healthy loopback server for the loaded model so EnsureLoaded and health checks succeed.
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte(`{"status":"ok"}`))
	}))
	defer server.Close()

	beforeRow := modelWithEngineUpdate(testModel, "loaded", true, "")
	beforeRow["endpoint"] = map[string]any{"base_url": server.URL + "/v1", "gateway_model": "localmodels-library/" + testModel}
	fake.write("status.json", status(beforeRow))

	afterRow := model(testModel, "loaded")
	afterRow["engine"] = "polystrata"
	afterRow["engine_label"] = "PolyStrata 0.2.20-poly.1 · CUDA"
	afterRow["concurrency"] = 2
	afterRow["endpoint"] = map[string]any{"base_url": server.URL + "/v1", "gateway_model": "localmodels-library/" + testModel}
	afterRow["engine_update"] = map[string]any{"available": false, "upgradeable": false}
	afterStatus, _ := json.Marshal(status(afterRow))

	stageGate := filepath.Join(fake.state, "gate-stage")
	swapGate := filepath.Join(fake.state, "gate-swap")
	if err := os.WriteFile(stageGate, []byte("1"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(swapGate, []byte("1"), 0o600); err != nil {
		t.Fatal(err)
	}

	fake.script("upgrade-stage", fakeScript{
		Lines: []fakeLine{
			{Line: json.RawMessage(`{"schema":"localmodels.library-upgrade-event/v1","event":"plan","models":[{"model_id":"` + testModel + `"}]}`)},
			{Line: json.RawMessage(`{"schema":"localmodels.library-upgrade-event/v1","event":"stage_start","engine_tag":"polystrata-0.2.20-poly.1-cu128","total":100000}`)},
			{Line: json.RawMessage(`{"schema":"localmodels.library-upgrade-event/v1","event":"stage_progress","engine_tag":"polystrata-0.2.20-poly.1-cu128","done":40000,"total":100000,"bytes_per_second":20000,"source":"huggingface"}`)},
			{WaitFile: "gate-stage", Line: json.RawMessage(`{"schema":"localmodels.library-upgrade-event/v1","event":"stage_done","engine_tag":"polystrata-0.2.20-poly.1-cu128","ok":true}`)},
			{Line: json.RawMessage(`{"schema":"localmodels.library-upgrade-event/v1","event":"result","ok":true,"upgraded":[],"failed":[],"rolled_back":[]}`)},
		},
	})
	fake.script("upgrade", fakeScript{
		Lines: []fakeLine{
			{Line: json.RawMessage(`{"schema":"localmodels.library-upgrade-event/v1","event":"plan","models":[{"model_id":"` + testModel + `"}]}`)},
			{Line: json.RawMessage(`{"schema":"localmodels.library-upgrade-event/v1","event":"model_swap_start","model_id":"` + testModel + `","was_loaded":true}`)},
			{Line: json.RawMessage(`{"schema":"localmodels.library-upgrade-event/v1","event":"model_step","model_id":"` + testModel + `","step":"stop_old"}`)},
			{WaitFile: "gate-swap", Line: json.RawMessage(`{"schema":"localmodels.library-upgrade-event/v1","event":"model_step","model_id":"` + testModel + `","step":"verify"}`)},
			{Line: json.RawMessage(`{"schema":"localmodels.library-upgrade-event/v1","event":"model_done","model_id":"` + testModel + `","ok":true,"was_loaded":true,"rolled_back":false}`)},
			{Line: json.RawMessage(`{"schema":"localmodels.library-upgrade-event/v1","event":"result","ok":true,"upgraded":["` + testModel + `"],"failed":[],"rolled_back":[]}`)},
		},
		StatusAfter: afterStatus,
	})

	record := &recorder{}
	var warmupMu sync.Mutex
	var warmups []string
	probeCacheDir := filepath.Join(t.TempDir(), "probe-cache")
	lib := New(Options{
		Tool:                &fake.tool,
		Environment:         map[string]string{"LOCALMODELS_FAKE_TOOL": "1", "PATH": os.Getenv("PATH")},
		JobDirectory:        filepath.Join(t.TempDir(), "jobs"),
		ProbeCacheDirectory: probeCacheDir,
		Publish:             record.publish,
		RuntimeChanged:      record.runtimeChanged,
		ProgressInterval:    5 * time.Millisecond,
		WarmupPrefix: func(_ context.Context, target PrefixWarmupTarget) (bool, error) {
			warmupMu.Lock()
			warmups = append(warmups, target.EngineLabel)
			warmupMu.Unlock()
			return true, nil
		},
	})
	t.Cleanup(lib.Close)

	initial := lib.Refresh(context.Background())
	// Seed a persisted concurrency-probe cache entry for testModel and verify warmup ran once.
	initialRow := modelState(initial, testModel)
	if initialRow == nil {
		t.Fatal("missing initial row")
	}
	staleFP := probeFingerprintFor(initial.ToolVersion, *initialRow)
	lib.prober.cache.put(staleFP, 2, time.Now())
	waitFor(t, "initial prefix warmup", func() bool {
		warmupMu.Lock()
		defer warmupMu.Unlock()
		return len(warmups) == 1
	})

	changesBefore := record.changes()
	refusal, answered := lib.Act(context.Background(), Action{Name: ActionUpgradeEngine, Model: testModel}, soon())
	if !answered || refusal != nil {
		t.Fatalf("Act(upgrade_engine) = (%+v, %v), want accepted", refusal, answered)
	}

	// Phase 2 (staging): model stays loaded and usable with staging progress overlaid.
	waitFor(t, "staging progress overlay", func() bool {
		row := modelState(record.last(), testModel)
		return row != nil && row.State == "loaded" &&
			row.EngineUpdate != nil && row.EngineUpdate.UpgradeState == "staging" &&
			row.EngineUpdate.Progress != nil && row.EngineUpdate.Progress.DoneBytes == 40000
	})
	if err := lib.EnsureLoaded(context.Background(), testPiModel); err != nil {
		t.Fatalf("EnsureLoaded during staging should succeed immediately, got %v", err)
	}
	if count := lib.ActiveJobCount(); count < 1 {
		t.Fatalf("ActiveJobCount during staging = %d, want >= 1", count)
	}

	// Advance into Phase 3 (restarting): EnsureLoaded must wait cleanly until swap completes.
	_ = os.Remove(stageGate)
	waitFor(t, "restarting overlay", func() bool {
		row := modelState(record.last(), testModel)
		return row != nil && row.State == "loaded" &&
			row.EngineUpdate != nil && row.EngineUpdate.UpgradeState == "restarting"
	})

	var ensureDone atomic.Bool
	ensureErrCh := make(chan error, 1)
	go func() {
		err := lib.EnsureLoaded(context.Background(), testPiModel)
		ensureDone.Store(true)
		ensureErrCh <- err
	}()
	time.Sleep(60 * time.Millisecond)
	if ensureDone.Load() {
		t.Fatal("EnsureLoaded returned before engine restart completed")
	}

	// Release swap completion.
	_ = os.Remove(swapGate)
	select {
	case err := <-ensureErrCh:
		if err != nil {
			t.Fatalf("EnsureLoaded after restart returned error = %v", err)
		}
	case <-time.After(10 * time.Second):
		t.Fatal("timed out waiting for EnsureLoaded after restart")
	}

	// Verify final snapshot, unconditional runtimeChanged(), probe cache eviction, and fresh prefix warmup!
	waitFor(t, "post-upgrade refresh, runtimeChanged, and fresh warmup", func() bool {
		row := modelState(record.last(), testModel)
		warmupMu.Lock()
		wCount := len(warmups)
		lastWarmup := ""
		if wCount > 0 {
			lastWarmup = warmups[wCount-1]
		}
		warmupMu.Unlock()
		return row != nil && row.State == "loaded" &&
			row.EngineLabel == "PolyStrata 0.2.20-poly.1 · CUDA" &&
			row.EngineUpdate != nil && !row.EngineUpdate.Available && row.EngineUpdate.UpgradeState == "" &&
			record.changes() > changesBefore &&
			wCount >= 2 && lastWarmup == "PolyStrata 0.2.20-poly.1 · CUDA"
	})
	if _, stillCached := lib.prober.cache.get(staleFP); stillCached {
		t.Fatal("stale concurrency probe cache entry was not invalidated on engine upgrade completion")
	}
	sawStageOnly, sawSwap := false, false
	for _, call := range fake.calls() {
		if strings.HasPrefix(call, "load ") {
			t.Fatalf("EnsureLoaded during restart must wait on upgrade instead of spawning library load: %q", call)
		}
		if strings.HasPrefix(call, "upgrade ") {
			if strings.Contains(call, "--stage-only") {
				sawStageOnly = true
			} else {
				sawSwap = true
			}
		}
	}
	if !sawStageOnly || !sawSwap {
		t.Fatalf("expected two-phase stage-only then swap upgrade calls, sawStageOnly=%v sawSwap=%v calls=%v", sawStageOnly, sawSwap, fake.calls())
	}
}

func TestEngineUpgradeBusyRefusalDeferUntilIdleAndCancel(t *testing.T) {
	fake := newFakeTool(t)
	writeEngineUpgradeCapableKit(t, fake)
	beforeRow := modelWithEngineUpdate(testModel, "loaded", true, "")
	beforeRow["concurrency"] = 1
	fake.write("status.json", status(beforeRow))

	afterRow := model(testModel, "loaded")
	afterRow["engine"] = "polystrata"
	afterRow["engine_label"] = "PolyStrata 0.2.20-poly.1 · CUDA"
	afterRow["concurrency"] = 1
	afterRow["engine_update"] = map[string]any{"available": false, "upgradeable": false}
	afterStatus, _ := json.Marshal(status(afterRow))

	fake.script("upgrade-stage", fakeScript{
		Lines: []fakeLine{
			{Line: json.RawMessage(`{"schema":"localmodels.library-upgrade-event/v1","event":"stage_start","engine_tag":"polystrata-0.2.20-poly.1-cu128","total":100}`)},
			{Line: json.RawMessage(`{"schema":"localmodels.library-upgrade-event/v1","event":"stage_done","engine_tag":"polystrata-0.2.20-poly.1-cu128","ok":true}`)},
			{Line: json.RawMessage(`{"schema":"localmodels.library-upgrade-event/v1","event":"result","ok":true,"upgraded":[],"failed":[],"rolled_back":[]}`)},
		},
	})
	fake.script("upgrade", fakeScript{
		Lines: []fakeLine{
			{Line: json.RawMessage(`{"schema":"localmodels.library-upgrade-event/v1","event":"model_swap_start","model_id":"` + testModel + `","was_loaded":true}`)},
			{Line: json.RawMessage(`{"schema":"localmodels.library-upgrade-event/v1","event":"model_done","model_id":"` + testModel + `","ok":true,"was_loaded":true,"rolled_back":false}`)},
			{Line: json.RawMessage(`{"schema":"localmodels.library-upgrade-event/v1","event":"result","ok":true,"upgraded":["` + testModel + `"],"failed":[],"rolled_back":[]}`)},
		},
		StatusAfter: afterStatus,
	})

	record := &recorder{}
	lib := newLibrary(t, fake, record, 10*time.Millisecond)
	lib.Refresh(context.Background())
	initialObservedAt := record.last().ObservedAt

	// Acquire an active inference lease.
	releaseLease := lib.AcquireUse(testPiModel)

	// 1. Without defer_until_idle or force_terminate -> MODEL_BUSY refusal.
	refusal, answered := lib.Act(context.Background(), Action{Name: ActionUpgradeEngine, Model: testModel}, soon())
	if !answered || refusal == nil || refusal.Code != CodeModelBusy {
		t.Fatalf("Act(upgrade_engine) while leased = (%+v, %v), want MODEL_BUSY", refusal, answered)
	}

	// 2. With defer_until_idle -> accepted, waiting_for_idle published with strictly newer ObservedAt.
	refusal, answered = lib.Act(context.Background(), Action{Name: ActionUpgradeEngine, Model: testModel, DeferUntilIdle: true}, soon())
	if !answered || refusal != nil {
		t.Fatalf("Act(upgrade_engine, defer_until_idle) = (%+v, %v), want accepted", refusal, answered)
	}
	deferredSnap := record.last()
	if deferredSnap.ObservedAt == initialObservedAt {
		t.Fatalf("deferred overlay snapshot did not advance ObservedAt (%q)", deferredSnap.ObservedAt)
	}
	row := modelState(deferredSnap, testModel)
	if row == nil || row.State != "loaded" || row.EngineUpdate == nil ||
		row.EngineUpdate.UpgradeState != "waiting_for_idle" ||
		row.EngineUpdate.Deferred == nil || !*row.EngineUpdate.Deferred {
		t.Fatalf("expected waiting_for_idle overlay on loaded model, got %+v", row)
	}

	// 3. ActionCancel clears queued deferral without spawning Python and advances ObservedAt.
	refusal, answered = lib.Act(context.Background(), Action{Name: ActionCancel, Model: testModel}, soon())
	if !answered || refusal != nil {
		t.Fatalf("Act(cancel) on deferred upgrade = (%+v, %v), want accepted", refusal, answered)
	}
	cancelledSnap := record.last()
	if cancelledSnap.ObservedAt == deferredSnap.ObservedAt {
		t.Fatalf("cancelled overlay snapshot did not advance ObservedAt (%q)", cancelledSnap.ObservedAt)
	}
	row = modelState(cancelledSnap, testModel)
	if row == nil || row.EngineUpdate == nil || row.EngineUpdate.UpgradeState != "" || row.EngineUpdate.Deferred != nil {
		t.Fatalf("expected waiting_for_idle cleared after cancel, got %+v", row)
	}

	// 4. Defer again, then release the active lease -> auto-launches upgrade!
	refusal, answered = lib.Act(context.Background(), Action{Name: ActionUpgradeEngine, Model: testModel, DeferUntilIdle: true}, soon())
	if !answered || refusal != nil {
		t.Fatalf("second defer_until_idle = (%+v, %v), want accepted", refusal, answered)
	}
	changesBefore := record.changes()
	releaseLease()

	waitFor(t, "deferred upgrade auto-launch and completion", func() bool {
		cur := modelState(record.last(), testModel)
		return cur != nil && cur.State == "loaded" &&
			cur.EngineLabel == "PolyStrata 0.2.20-poly.1 · CUDA" &&
			cur.EngineUpdate != nil && !cur.EngineUpdate.Available &&
			record.changes() > changesBefore
	})
}

func TestEngineUpgradeRollbackPreservesLoadedStateWithRolledBackOverlay(t *testing.T) {
	fake := newFakeTool(t)
	writeEngineUpgradeCapableKit(t, fake)
	beforeRow := modelWithEngineUpdate(testModel, "loaded", true, "")
	beforeRow["concurrency"] = 1
	beforeDoc := status(beforeRow)
	fake.write("status.json", beforeDoc)
	afterStatus, _ := json.Marshal(beforeDoc)

	fake.script("upgrade-stage", fakeScript{
		Lines: []fakeLine{
			{Line: json.RawMessage(`{"schema":"localmodels.library-upgrade-event/v1","event":"stage_start","engine_tag":"polystrata-0.2.20-poly.1-cu128","total":100}`)},
			{Line: json.RawMessage(`{"schema":"localmodels.library-upgrade-event/v1","event":"stage_done","engine_tag":"polystrata-0.2.20-poly.1-cu128","ok":true}`)},
			{Line: json.RawMessage(`{"schema":"localmodels.library-upgrade-event/v1","event":"result","ok":true,"upgraded":[],"failed":[],"rolled_back":[]}`)},
		},
	})
	fake.script("upgrade", fakeScript{
		Lines: []fakeLine{
			{Line: json.RawMessage(`{"schema":"localmodels.library-upgrade-event/v1","event":"model_swap_start","model_id":"` + testModel + `","was_loaded":true}`)},
			{Line: json.RawMessage(`{"schema":"localmodels.library-upgrade-event/v1","event":"model_rollback_start","model_id":"` + testModel + `","error_code":"HEALTH_CHECK_FAILED","reason":"new engine failed /health"}`)},
			{Line: json.RawMessage(`{"schema":"localmodels.library-upgrade-event/v1","event":"model_done","model_id":"` + testModel + `","ok":false,"was_loaded":true,"rolled_back":true,"rollback_ok":true,"error_code":"HEALTH_CHECK_FAILED","error":"new engine failed /health"}`)},
			{Line: json.RawMessage(`{"schema":"localmodels.library-upgrade-event/v1","event":"result","ok":false,"upgraded":[],"failed":["` + testModel + `"],"rolled_back":["` + testModel + `"]}`)},
		},
		Exit:        1,
		StatusAfter: afterStatus,
	})

	record := &recorder{}
	lib := newLibrary(t, fake, record, 10*time.Millisecond)
	lib.Refresh(context.Background())
	changesBefore := record.changes()

	refusal, answered := lib.Act(context.Background(), Action{Name: ActionUpgradeEngine, Model: testModel}, soon())
	if !answered || refusal != nil {
		t.Fatalf("Act(upgrade_engine) = (%+v, %v), want accepted", refusal, answered)
	}

	waitFor(t, "rollback preserves loaded state with rolled_back overlay", func() bool {
		row := modelState(record.last(), testModel)
		return row != nil && row.State == "loaded" &&
			row.EngineUpdate != nil && row.EngineUpdate.UpgradeState == "rolled_back" &&
			row.EngineUpdate.Error != nil && row.EngineUpdate.Error.Code == "HEALTH_CHECK_FAILED" &&
			record.changes() > changesBefore
	})

	// Rolling back the kit (or refreshing with no engine_update) must clear the
	// stale notice instead of fabricating available: true / upgradeable: true.
	kitRolledBackRow := model(testModel, "loaded")
	kitRolledBackRow["concurrency"] = 1
	fake.write("status.json", status(kitRolledBackRow))
	lib.Refresh(context.Background())
	afterKitRollback := modelState(record.last(), testModel)
	if afterKitRollback == nil || afterKitRollback.EngineUpdate != nil {
		t.Fatalf("expected stale rolled_back notice cleared when engine_update is absent, got %+v", afterKitRollback)
	}
}

func TestEngineUpgradeDefersSwapWhenRequestStartsDuringStaging(t *testing.T) {
	fake := newFakeTool(t)
	writeEngineUpgradeCapableKit(t, fake)

	beforeRow := modelWithEngineUpdate(testModel, "loaded", true, "")
	beforeRow["concurrency"] = 1
	fake.write("status.json", status(beforeRow))

	afterRow := model(testModel, "loaded")
	afterRow["engine"] = "polystrata"
	afterRow["engine_label"] = "PolyStrata 0.2.20-poly.1 · CUDA"
	afterRow["concurrency"] = 1
	afterRow["engine_update"] = map[string]any{"available": false, "upgradeable": false}
	afterStatus, _ := json.Marshal(status(afterRow))

	stageGate := filepath.Join(fake.state, "gate-stage")
	if err := os.WriteFile(stageGate, []byte("1"), 0o600); err != nil {
		t.Fatal(err)
	}
	fake.script("upgrade-stage", fakeScript{
		Lines: []fakeLine{
			{Line: json.RawMessage(`{"schema":"localmodels.library-upgrade-event/v1","event":"stage_start","engine_tag":"polystrata-0.2.20-poly.1-cu128","total":100}`)},
			{WaitFile: "gate-stage", Line: json.RawMessage(`{"schema":"localmodels.library-upgrade-event/v1","event":"stage_done","engine_tag":"polystrata-0.2.20-poly.1-cu128","ok":true}`)},
			{Line: json.RawMessage(`{"schema":"localmodels.library-upgrade-event/v1","event":"result","ok":true,"upgraded":[],"failed":[],"rolled_back":[]}`)},
		},
	})
	fake.script("upgrade", fakeScript{
		Lines: []fakeLine{
			{Line: json.RawMessage(`{"schema":"localmodels.library-upgrade-event/v1","event":"model_swap_start","model_id":"` + testModel + `","was_loaded":true}`)},
			{Line: json.RawMessage(`{"schema":"localmodels.library-upgrade-event/v1","event":"model_done","model_id":"` + testModel + `","ok":true,"was_loaded":true,"rolled_back":false}`)},
			{Line: json.RawMessage(`{"schema":"localmodels.library-upgrade-event/v1","event":"result","ok":true,"upgraded":["` + testModel + `"],"failed":[],"rolled_back":[]}`)},
		},
		StatusAfter: afterStatus,
	})

	record := &recorder{}
	lib := newLibrary(t, fake, record, 10*time.Millisecond)
	lib.Refresh(context.Background())

	refusal, answered := lib.Act(context.Background(), Action{Name: ActionUpgradeEngine, Model: testModel}, soon())
	if !answered || refusal != nil {
		t.Fatalf("Act(upgrade_engine) = (%+v, %v), want accepted", refusal, answered)
	}
	waitFor(t, "staging phase active", func() bool {
		row := modelState(record.last(), testModel)
		return row != nil && row.EngineUpdate != nil && row.EngineUpdate.UpgradeState == "staging"
	})

	// A new Run acquires a lease while binaries are staging; finishing staging
	// must defer the swap instead of killing the in-flight Run.
	releaseLease := lib.AcquireUse(testPiModel)
	_ = os.Remove(stageGate)

	waitFor(t, "swap deferred to waiting_for_idle after staging", func() bool {
		row := modelState(record.last(), testModel)
		return row != nil && row.State == "loaded" &&
			row.EngineUpdate != nil && row.EngineUpdate.UpgradeState == "waiting_for_idle" &&
			row.EngineUpdate.Deferred != nil && *row.EngineUpdate.Deferred
	})

	// Verify no swap invocation ran while leased.
	for _, call := range fake.calls() {
		if strings.HasPrefix(call, "upgrade ") && !strings.Contains(call, "--stage-only") {
			t.Fatalf("swap started while an active lease acquired during staging was still held: %q", call)
		}
	}

	// Releasing the lease launches Phase 2 swap directly without re-staging.
	releaseLease()
	waitFor(t, "staged swap finishes after lease releases", func() bool {
		row := modelState(record.last(), testModel)
		return row != nil && row.State == "loaded" &&
			row.EngineLabel == "PolyStrata 0.2.20-poly.1 · CUDA" &&
			row.EngineUpdate != nil && !row.EngineUpdate.Available
	})
	stageCalls, swapCalls := 0, 0
	for _, call := range fake.calls() {
		if strings.HasPrefix(call, "upgrade ") {
			if strings.Contains(call, "--stage-only") {
				stageCalls++
			} else {
				swapCalls++
			}
		}
	}
	if stageCalls != 1 || swapCalls != 1 {
		t.Fatalf("expected exactly 1 --stage-only call and 1 swap call, got stage=%d swap=%d calls=%v", stageCalls, swapCalls, fake.calls())
	}
}

func TestEngineUpgradePrunesPendingDeferralBeforeOverlayWhenModelBecomesIdle(t *testing.T) {
	fake := newFakeTool(t)
	writeEngineUpgradeCapableKit(t, fake)

	loadedRow := modelWithEngineUpdate(testModel, "loaded", true, "")
	loadedRow["concurrency"] = 1
	fake.write("status.json", status(loadedRow))

	record := &recorder{}
	lib := newLibrary(t, fake, record, 10*time.Millisecond)
	lib.Refresh(context.Background())

	releaseLease := lib.AcquireUse(testPiModel)
	defer releaseLease()

	refusal, answered := lib.Act(context.Background(), Action{Name: ActionUpgradeEngine, Model: testModel, DeferUntilIdle: true}, soon())
	if !answered || refusal != nil {
		t.Fatalf("Act(upgrade_engine, defer_until_idle) = (%+v, %v), want accepted", refusal, answered)
	}

	// Model transitions externally to idle before lease releases: Refresh must
	// prune pendingEngineUpgrades before applying overlays so the committed
	// idle row never carries waiting_for_idle.
	idleRow := modelWithEngineUpdate(testModel, "idle", true, "")
	idleRow["concurrency"] = 1
	fake.write("status.json", status(idleRow))
	snap := lib.Refresh(context.Background())

	row := modelState(snap, testModel)
	if row == nil || row.State != "idle" {
		t.Fatalf("expected idle row after refresh, got %+v", row)
	}
	if row.EngineUpdate == nil || row.EngineUpdate.UpgradeState != "" || row.EngineUpdate.Deferred != nil {
		t.Fatalf("idle row must not carry waiting_for_idle overlay, got %+v", row.EngineUpdate)
	}
}

func TestEngineUpgradeStageCancelledClearsOverlayWithoutFailureNotice(t *testing.T) {
	fake := newFakeTool(t)
	writeEngineUpgradeCapableKit(t, fake)

	beforeRow := modelWithEngineUpdate(testModel, "loaded", true, "")
	beforeRow["concurrency"] = 1
	fake.write("status.json", status(beforeRow))

	stageGate := filepath.Join(fake.state, "gate-stage")
	if err := os.WriteFile(stageGate, []byte("1"), 0o600); err != nil {
		t.Fatal(err)
	}
	fake.script("upgrade-stage", fakeScript{
		Lines: []fakeLine{
			{Line: json.RawMessage(`{"schema":"localmodels.library-upgrade-event/v1","event":"stage_start","engine_tag":"polystrata-0.2.20-poly.1-cu128","total":100}`)},
			{WaitFile: "gate-stage", Line: json.RawMessage(`{"schema":"localmodels.library-upgrade-event/v1","event":"error","ok":false,"code":"CANCELLED","detail":"upgrade cancelled"}`)},
		},
		Exit: 130,
	})

	record := &recorder{}
	lib := newLibrary(t, fake, record, 10*time.Millisecond)
	lib.Refresh(context.Background())

	refusal, answered := lib.Act(context.Background(), Action{Name: ActionUpgradeEngine, Model: testModel}, soon())
	if !answered || refusal != nil {
		t.Fatalf("Act(upgrade_engine) = (%+v, %v), want accepted", refusal, answered)
	}
	waitFor(t, "staging phase active", func() bool {
		row := modelState(record.last(), testModel)
		return row != nil && row.EngineUpdate != nil && row.EngineUpdate.UpgradeState == "staging"
	})

	// Seed an unrelated job entry to prove a Phase 1 staging error never deletes
	// another job's l.jobs slot.
	sentinelJob := &job{action: Action{Name: ActionLoad, Model: testModel}}
	lib.mu.Lock()
	lib.jobs[testModel] = sentinelJob
	lib.mu.Unlock()

	_ = os.Remove(stageGate)
	waitFor(t, "cancelled stage clears overlay without failed notice", func() bool {
		row := modelState(record.last(), testModel)
		return row != nil && row.EngineUpdate != nil &&
			row.EngineUpdate.UpgradeState == "" && row.EngineUpdate.Error == nil
	})
	lib.mu.Lock()
	keptJob := lib.jobs[testModel]
	delete(lib.jobs, testModel)
	lib.mu.Unlock()
	if keptJob != sentinelJob {
		t.Fatalf("Phase 1 staging stop clobbered unrelated l.jobs entry: got %p, want %p", keptJob, sentinelJob)
	}
}

func TestEngineUpgradeStageSkipsSwapWhenConcurrentJobOrUnloadActive(t *testing.T) {
	fake := newFakeTool(t)
	writeEngineUpgradeCapableKit(t, fake)

	beforeRow := modelWithEngineUpdate(testModel, "loaded", true, "")
	beforeRow["concurrency"] = 1
	fake.write("status.json", status(beforeRow))

	stageGate := filepath.Join(fake.state, "gate-stage")
	if err := os.WriteFile(stageGate, []byte("1"), 0o600); err != nil {
		t.Fatal(err)
	}
	fake.script("upgrade-stage", fakeScript{
		Lines: []fakeLine{
			{Line: json.RawMessage(`{"schema":"localmodels.library-upgrade-event/v1","event":"stage_start","engine_tag":"polystrata-0.2.20-poly.1-cu128","total":100}`)},
			{WaitFile: "gate-stage", Line: json.RawMessage(`{"schema":"localmodels.library-upgrade-event/v1","event":"stage_done","engine_tag":"polystrata-0.2.20-poly.1-cu128","ok":true}`)},
			{Line: json.RawMessage(`{"schema":"localmodels.library-upgrade-event/v1","event":"result","ok":true,"upgraded":[],"failed":[],"rolled_back":[]}`)},
		},
	})

	record := &recorder{}
	lib := newLibrary(t, fake, record, 10*time.Millisecond)
	lib.Refresh(context.Background())

	refusal, answered := lib.Act(context.Background(), Action{Name: ActionUpgradeEngine, Model: testModel}, soon())
	if !answered || refusal != nil {
		t.Fatalf("Act(upgrade_engine) = (%+v, %v), want accepted", refusal, answered)
	}
	waitFor(t, "staging phase active", func() bool {
		row := modelState(record.last(), testModel)
		return row != nil && row.EngineUpdate != nil && row.EngineUpdate.UpgradeState == "staging"
	})

	// Simulate an unload or concurrent load claiming the model during staging.
	sentinelJob := &job{action: Action{Name: ActionLoad, Model: testModel}}
	lib.mu.Lock()
	lib.jobs[testModel] = sentinelJob
	lib.mu.Unlock()

	_ = os.Remove(stageGate)
	waitFor(t, "overlay cleared without spawning Phase 2 swap", func() bool {
		lib.mu.Lock()
		_, stillActive := lib.engineUpgrades[testModel]
		lib.mu.Unlock()
		return !stillActive
	})

	lib.mu.Lock()
	keptJob := lib.jobs[testModel]
	delete(lib.jobs, testModel)
	lib.mu.Unlock()
	if keptJob != sentinelJob {
		t.Fatalf("completeEngineUpgradeStage overwrote concurrent l.jobs entry: got %p, want %p", keptJob, sentinelJob)
	}
	for _, call := range fake.calls() {
		if strings.HasPrefix(call, "upgrade ") && !strings.Contains(call, "--stage-only") {
			t.Fatalf("Phase 2 swap must not spawn when another job is active, saw %q", call)
		}
	}
}

func TestEngineUpgradeStagingProgressMonotonicAcrossMultiArchiveStageStart(t *testing.T) {
	fake := newFakeTool(t)
	writeEngineUpgradeCapableKit(t, fake)

	beforeRow := modelWithEngineUpdate(testModel, "idle", true, "")
	fake.write("status.json", status(beforeRow))
	afterRow := model(testModel, "idle")
	afterEncoded, _ := json.Marshal(status(afterRow))

	fake.script("upgrade", fakeScript{
		Lines: []fakeLine{
			{Line: json.RawMessage(`{"schema":"localmodels.library-upgrade-event/v1","event":"stage_start","engine_tag":"polystrata-0.2.20-poly.1-cu128","total":1000}`)},
			{DelayMS: 20, Line: json.RawMessage(`{"schema":"localmodels.library-upgrade-event/v1","event":"stage_progress","engine_tag":"polystrata-0.2.20-poly.1-cu128","done":600,"total":1000,"bytes_per_second":100,"source":"modelscope"}`)},
			// Second archive stage_start must not roll back DoneBytes to 0.
			{DelayMS: 20, Line: json.RawMessage(`{"schema":"localmodels.library-upgrade-event/v1","event":"stage_start","engine_tag":"polystrata-0.2.20-poly.1-cu128","total":1000}`)},
			{DelayMS: 20, Line: json.RawMessage(`{"schema":"localmodels.library-upgrade-event/v1","event":"stage_progress","engine_tag":"polystrata-0.2.20-poly.1-cu128","done":200,"total":1000,"bytes_per_second":0,"source":"modelscope"}`)},
			{DelayMS: 20, Line: json.RawMessage(`{"schema":"localmodels.library-upgrade-event/v1","event":"stage_progress","engine_tag":"polystrata-0.2.20-poly.1-cu128","done":1000,"total":1000,"bytes_per_second":150,"source":"modelscope"}`)},
			{DelayMS: 20, Line: json.RawMessage(`{"schema":"localmodels.library-upgrade-event/v1","event":"result","ok":true,"upgraded":["` + testModel + `"],"failed":[],"rolled_back":[]}`)},
		},
		StatusAfter: afterEncoded,
	})

	record := &recorder{}
	lib := newLibrary(t, fake, record, 10*time.Millisecond)
	lib.Refresh(context.Background())

	refusal, answered := lib.Act(context.Background(), Action{Name: ActionUpgradeEngine, Model: testModel}, soon())
	if !answered || refusal != nil {
		t.Fatalf("Act(upgrade_engine) = (%+v, %v), want accepted", refusal, answered)
	}
	waitFor(t, "engine upgrade completes", func() bool {
		row := modelState(record.last(), testModel)
		return row != nil && row.EngineUpdate == nil
	})

	record.mu.Lock()
	defer record.mu.Unlock()
	var highWater uint64
	sawStaging := false
	for _, snap := range record.snapshots {
		row := modelState(snap, testModel)
		if row == nil || row.EngineUpdate == nil || row.EngineUpdate.UpgradeState != "staging" || row.EngineUpdate.Progress == nil {
			continue
		}
		sawStaging = true
		if row.EngineUpdate.Progress.DoneBytes < highWater {
			t.Fatalf("engine upgrade staging regressed DoneBytes %d after %d", row.EngineUpdate.Progress.DoneBytes, highWater)
		}
		highWater = row.EngineUpdate.Progress.DoneBytes
	}
	if !sawStaging || highWater < 600 {
		t.Fatalf("expected staging progress >= 600, sawStaging=%v highWater=%d", sawStaging, highWater)
	}
}

func TestBlockedReasonRefusalMapsGpuArchUnsupported(t *testing.T) {
	if got := blockedReasonRefusal("gpu_arch_unsupported"); got == nil || got.Code != "GPU_ARCH_UNSUPPORTED" {
		t.Fatalf("blockedReasonRefusal(gpu_arch_unsupported) = %+v, want GPU_ARCH_UNSUPPORTED", got)
	}
	if got := blockedReasonRefusal("cuda_driver_update_required"); got == nil || got.Code != "DRIVER_UPDATE_REQUIRED" {
		t.Fatalf("blockedReasonRefusal(cuda_driver_update_required) = %+v, want DRIVER_UPDATE_REQUIRED", got)
	}
}
