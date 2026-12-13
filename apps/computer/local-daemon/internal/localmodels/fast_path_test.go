package localmodels

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"testing"
	"time"

	wire "github.com/simplexai-labs/linger/contracts-go/runnergateway"
)

func recordedCalls(fake *fakeTool) []string {
	encoded, err := os.ReadFile(filepath.Join(fake.state, "calls.log"))
	if err != nil {
		return nil
	}
	trimmed := strings.TrimSpace(string(encoded))
	if trimmed == "" {
		return nil
	}
	return strings.Split(trimmed, "\n")
}

func writeDiskModelRecord(t *testing.T, stateDir, fileName string, doc map[string]any) {
	t.Helper()
	modelsDir := filepath.Join(stateDir, "library", "models")
	if err := os.MkdirAll(modelsDir, 0o700); err != nil {
		t.Fatal(err)
	}
	encoded, err := json.Marshal(doc)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(modelsDir, fileName), encoded, 0o600); err != nil {
		t.Fatal(err)
	}
}

func makeDiskModelRecord(id, state, piModel, baseURL, servedModel, deployDir string) map[string]any {
	doc := map[string]any{
		"schema":   "localmodels.library-model/v2",
		"id":       id,
		"state":    state,
		"pi_model": piModel,
		"plan": map[string]any{
			"model": map[string]any{
				"display_name": "Qwen3 4B",
				"quant":        "Q4_K_M",
				"model_id":     servedModel,
			},
			"launch": map[string]any{
				"window": 32768,
				"vision": "off",
			},
			"endpoint": map[string]any{
				"base_url": baseURL,
				"model":    servedModel,
			},
			"service": map[string]any{
				"deploy_dir": deployDir,
			},
		},
	}
	return doc
}

func TestEnsureLoadedColdCacheDiskFastPathZeroPython(t *testing.T) {
	const directPiModel = "localmodels-lib-qwen3-4b-q4-k-m/Qwen3-4B-Q4_K_M"

	t.Run("synthesized_pi_spec_dev103", func(t *testing.T) {
		engine := startHealthServer(t)
		fake := newFakeTool(t)
		deployDir := filepath.Join(t.TempDir(), "deploy-qwen")
		if err := os.MkdirAll(deployDir, 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(deployDir, "api-key"), []byte("secret-local-token\n"), 0o600); err != nil {
			t.Fatal(err)
		}
		writeDiskModelRecord(t, fake.state, sanitizeModelFilename(testModel)+".json",
			makeDiskModelRecord(testModel, "loaded", directPiModel, engine.URL+"/v1", "Qwen3-4B-Q4_K_M", deployDir))

		library := newEnsureLibrary(t, fake, 0)
		library.healthCheck = gatewayAnswers
		var bgCount atomic.Int32
		library.backgroundRefresh = func() { bgCount.Add(1) }

		// l.current is nil (cold daemon before initial Refresh finishes).
		if library.Snapshot() != nil {
			t.Fatalf("expected cold nil snapshot, got %+v", library.Snapshot())
		}
		if err := library.EnsureLoaded(context.Background(), testPiModel); err != nil {
			t.Fatalf("EnsureLoaded returned error: %v", err)
		}
		if calls := recordedCalls(fake); len(calls) != 0 {
			t.Fatalf("expected 0 Python executions on cold disk fast path, got %v", calls)
		}
		if bgCount.Load() != 1 {
			t.Fatalf("expected 1 async background refresh scheduled, got %d", bgCount.Load())
		}

		// Managed Pi profile must be synced with loopback URL and api-key.
		providers := readManagedPiModels(ManagedPiDir(fake.state))
		entry, ok := providers["localmodels-lib-qwen3-4b-q4-k-m"]
		if !ok {
			t.Fatalf("missing provider in synced models.json: %+v", providers)
		}
		if entry.BaseURL != engine.URL+"/v1" || entry.APIKey != "secret-local-token" || len(entry.Models) != 1 || entry.Models[0].ID != "Qwen3-4B-Q4_K_M" {
			t.Fatalf("unexpected synced provider entry: %+v", entry)
		}
		// ManagedPiDirFor must work even before l.current is populated.
		if gotDir := library.ManagedPiDirFor(testPiModel); gotDir != ManagedPiDir(fake.state) {
			t.Fatalf("ManagedPiDirFor = %q, want %q", gotDir, ManagedPiDir(fake.state))
		}
	})

	t.Run("persisted_pi_spec_newer_kit", func(t *testing.T) {
		engine := startHealthServer(t)
		fake := newFakeTool(t)
		deployDir := filepath.Join(t.TempDir(), "deploy-persisted")
		if err := os.MkdirAll(deployDir, 0o700); err != nil {
			t.Fatal(err)
		}
		keyFile := filepath.Join(deployDir, "api-key")
		if err := os.WriteFile(keyFile, []byte("persisted-key\n"), 0o600); err != nil {
			t.Fatal(err)
		}
		doc := makeDiskModelRecord(testModel, "loaded", directPiModel, engine.URL+"/v1", "Qwen3-4B-Q4_K_M", deployDir)
		doc["pi_spec"] = map[string]any{
			"provider":       "localmodels-lib-qwen3-4b-q4-k-m",
			"model":          "Qwen3-4B-Q4_K_M",
			"pi_model":       directPiModel,
			"name":           "Qwen3 4B Vision",
			"api":            "openai-completions",
			"base_url":       engine.URL + "/v1",
			"context_tokens": 131072,
			"vision":         true,
			"efforts":        []string{"minimal", "high"},
			"default_effort": "high",
			"api_key_file":   keyFile,
		}
		writeDiskModelRecord(t, fake.state, sanitizeModelFilename(testModel)+".json", doc)

		library := newEnsureLibrary(t, fake, 0)
		library.healthCheck = gatewayAnswers
		library.backgroundRefresh = func() {}

		if err := library.EnsureLoaded(context.Background(), directPiModel); err != nil {
			t.Fatalf("EnsureLoaded error: %v", err)
		}
		if calls := recordedCalls(fake); len(calls) != 0 {
			t.Fatalf("expected 0 Python executions, got %v", calls)
		}
		providers := readManagedPiModels(ManagedPiDir(fake.state))
		entry := providers["localmodels-lib-qwen3-4b-q4-k-m"]
		if entry.APIKey != "persisted-key" || len(entry.Models) != 1 {
			t.Fatalf("unexpected entry: %+v", entry)
		}
		m := entry.Models[0]
		if m.Name != "Qwen3 4B Vision" || m.ContextWindow != 131072 || len(m.Input) != 2 {
			t.Fatalf("persisted pi_spec was not applied: %+v", m)
		}
	})

	t.Run("async_background_refresh_runs_off_critical_path", func(t *testing.T) {
		engine := startHealthServer(t)
		fake := newFakeTool(t)
		fake.write("status.json", status(loadedRowWithBaseURL(engine.URL+"/v1")))
		writeDiskModelRecord(t, fake.state, sanitizeModelFilename(testModel)+".json",
			makeDiskModelRecord(testModel, "loaded", directPiModel, engine.URL+"/v1", "Qwen3-4B-Q4_K_M", ""))

		// Hold status-wait so any synchronous Python call would block for 5s.
		waitGate := filepath.Join(fake.state, "status-wait")
		if err := os.WriteFile(waitGate, nil, 0o600); err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _ = os.Remove(waitGate) })

		library := newEnsureLibrary(t, fake, 0)
		library.healthCheck = gatewayAnswers
		library.bgRefreshDelay = 0

		started := time.Now()
		if err := library.EnsureLoaded(context.Background(), testPiModel); err != nil {
			t.Fatalf("EnsureLoaded error: %v", err)
		}
		if elapsed := time.Since(started); elapsed > 3*time.Second {
			t.Fatalf("EnsureLoaded blocked %v while status-wait was held", elapsed)
		}
		if snap := library.Snapshot(); snap != nil {
			t.Fatalf("expected nil snapshot while status-wait was held, got %+v", snap)
		}
		_ = os.Remove(waitGate)
		waitFor(t, "async background refresh populates snapshot", func() bool {
			snap := library.Snapshot()
			return snap != nil && snap.Available
		})
	})
}

func TestEnsureLoadedPostSettleUntrustedCacheZeroPython(t *testing.T) {
	engine := startHealthServer(t)
	fake := newFakeTool(t)
	fake.write("status.json", status(loadedRowWithBaseURL(engine.URL+"/v1")))
	writeDiskModelRecord(t, fake.state, sanitizeModelFilename(testModel)+".json",
		makeDiskModelRecord(testModel, "loaded", "localmodels-lib-qwen3-4b-q4-k-m/Qwen3-4B-Q4_K_M", engine.URL+"/v1", "Qwen3-4B-Q4_K_M", ""))

	release := holdInstallerLock(t, installerLockPath(&fake.tool))
	library := newEnsureLibrary(t, fake, 0)
	library.healthCheck = gatewayAnswers
	quickLockRetry(library)
	probes := busyProbes(library)
	var bgCount atomic.Int32
	library.backgroundRefresh = func() { bgCount.Add(1) }

	// Populate a pre-settle snapshot, then wait while lock is busy so
	// settleWaited == true and postSettleSnapshot == false.
	library.Refresh(context.Background())
	library.StartSettling()
	drainAndAwait(t, probes)
	release()
	waitFor(t, "settled after busy lock release", library.settled)

	library.mu.Lock()
	waited := library.settleWaited
	postSettle := library.postSettleSnapshot
	library.mu.Unlock()
	if !waited || postSettle {
		t.Fatalf("expected settleWaited=true postSettleSnapshot=false, got waited=%v postSettle=%v", waited, postSettle)
	}

	before := len(recordedCalls(fake))
	if err := library.EnsureLoaded(context.Background(), testPiModel); err != nil {
		t.Fatalf("EnsureLoaded returned error: %v", err)
	}
	if after := len(recordedCalls(fake)); after != before {
		t.Fatalf("post-settle healthy loopback engine ran Python: %v", recordedCalls(fake)[before:])
	}
	if bgCount.Load() != 1 {
		t.Fatalf("expected 1 async background refresh scheduled, got %d", bgCount.Load())
	}
}

func TestEnsureLoadedDiskIdleAndUnhealthySkipPreloadStatusFork(t *testing.T) {
	t.Run("disk_idle_skips_preload_status", func(t *testing.T) {
		fake := newFakeTool(t)
		writeDiskModelRecord(t, fake.state, sanitizeModelFilename(testModel)+".json",
			makeDiskModelRecord(testModel, "idle", "localmodels-lib-qwen3-4b-q4-k-m/Qwen3-4B-Q4_K_M", "", "Qwen3-4B-Q4_K_M", ""))
		loadedJSON, _ := json.Marshal(status(model(testModel, "loaded")))
		fake.script("load", fakeScript{
			Lines:       []fakeLine{{Line: progressLine(testModel, "load", 0, 2)}, {Line: resultLine(testModel)}},
			StatusAfter: loadedJSON,
		})
		fake.write("status.json", status(model(testModel, "idle")))

		library := newEnsureLibrary(t, fake, 0)
		library.healthCheck = gatewayAnswers

		if err := library.EnsureLoaded(context.Background(), testPiModel); err != nil {
			t.Fatalf("EnsureLoaded error: %v", err)
		}
		calls := recordedCalls(fake)
		if len(calls) == 0 || !strings.HasPrefix(calls[0], "load "+testModel+" ") {
			t.Fatalf("expected first Python call to be direct library load (no pre-load status), got %v", calls)
		}
	})

	t.Run("disk_loaded_failed_health_falls_through_to_refresh_and_trusts_status", func(t *testing.T) {
		closedEngine := startHealthServer(t)
		closedEngine.Close()

		fake := newFakeTool(t)
		writeDiskModelRecord(t, fake.state, sanitizeModelFilename(testModel)+".json",
			makeDiskModelRecord(testModel, "loaded", "localmodels-lib-qwen3-4b-q4-k-m/Qwen3-4B-Q4_K_M", closedEngine.URL+"/v1", "Qwen3-4B-Q4_K_M", ""))
		// Simulate an engine slow under heavy generation that missed the 300ms
		// probe while `library status` (3x3s retry /health probe) still reports it loaded.
		fake.write("status.json", status(loadedRowWithBaseURL(closedEngine.URL+"/v1")))

		library := newEnsureLibrary(t, fake, 0)
		library.healthCheck = gatewayAnswers

		if err := library.EnsureLoaded(context.Background(), testPiModel); err != nil {
			t.Fatalf("EnsureLoaded error: %v", err)
		}
		if loads := callsWithPrefix(fake, "load "); len(loads) != 0 {
			t.Fatalf("expected Refresh to trust loaded row instead of restarting, got loads=%v", loads)
		}
	})

	t.Run("disk_health_check_failed_falls_through_to_refresh_and_unloads_before_load", func(t *testing.T) {
		fake := newFakeTool(t)
		doc := makeDiskModelRecord(testModel, "failed", "localmodels-lib-qwen3-4b-q4-k-m/Qwen3-4B-Q4_K_M", "", "Qwen3-4B-Q4_K_M", "")
		doc["error"] = map[string]any{"code": "HEALTH_CHECK_FAILED"}
		writeDiskModelRecord(t, fake.state, sanitizeModelFilename(testModel)+".json", doc)

		failedRow := model(testModel, "failed")
		failedRow["error"] = map[string]any{"code": "HEALTH_CHECK_FAILED", "detail": "server did not answer"}
		fake.write("status.json", status(failedRow))
		fake.script("unload", fakeScript{
			Lines:       []fakeLine{{Line: resultLine(testModel)}},
			StatusAfter: statusJSON(model(testModel, "idle")),
		})
		fake.script("load", fakeScript{
			Lines:       []fakeLine{{Line: progressLine(testModel, "load", 0, 2)}, {Line: resultLine(testModel)}},
			StatusAfter: statusJSON(model(testModel, "loaded")),
		})

		library := newEnsureLibrary(t, fake, 0)
		if err := library.EnsureLoaded(context.Background(), testPiModel); err != nil {
			t.Fatalf("EnsureLoaded error: %v", err)
		}
		if unloads := callsWithPrefix(fake, "unload "); len(unloads) != 1 {
			t.Fatalf("expected 1 unload reset for HEALTH_CHECK_FAILED, got %v", unloads)
		}
		if loads := callsWithPrefix(fake, "load "); len(loads) != 1 {
			t.Fatalf("expected 1 load after unload reset, got %v", loads)
		}
	})

	t.Run("stale_untrusted_loaded_snapshot_does_not_skip_disk_idle_load", func(t *testing.T) {
		engine := startHealthServer(t)
		fake := newFakeTool(t)
		fake.write("status.json", status(loadedRowWithBaseURL(engine.URL+"/v1")))
		release := holdInstallerLock(t, installerLockPath(&fake.tool))

		library := newEnsureLibrary(t, fake, 0)
		library.healthCheck = gatewayAnswers
		quickLockRetry(library)
		probes := busyProbes(library)

		// Pre-settle snapshot shows loaded, then busy installer stop unloads
		// the model to idle on disk and closes the engine.
		library.Refresh(context.Background())
		library.StartSettling()
		drainAndAwait(t, probes)
		engine.Close()
		writeDiskModelRecord(t, fake.state, sanitizeModelFilename(testModel)+".json",
			makeDiskModelRecord(testModel, "idle", "localmodels-lib-qwen3-4b-q4-k-m/Qwen3-4B-Q4_K_M", "", "Qwen3-4B-Q4_K_M", ""))
		fake.script("load", fakeScript{
			Lines:       []fakeLine{{Line: progressLine(testModel, "load", 0, 2)}, {Line: resultLine(testModel)}},
			StatusAfter: statusJSON(model(testModel, "loaded")),
		})
		release()
		waitFor(t, "settled after busy installer stop", library.settled)

		if err := library.EnsureLoaded(context.Background(), testPiModel); err != nil {
			t.Fatalf("EnsureLoaded error: %v", err)
		}
		if loads := callsWithPrefix(fake, "load "); len(loads) != 1 {
			t.Fatalf("expected 1 reload when post-settle disk is idle despite stale pre-settle loaded snapshot, got %v", loads)
		}
	})

	t.Run("ensure_loaded_by_id_reloads_when_warm_cached_loaded_engine_crashed_and_disk_is_idle", func(t *testing.T) {
		engine := startHealthServer(t)
		fake := newFakeTool(t)
		fake.write("status.json", status(loadedRowWithBaseURL(engine.URL+"/v1")))
		library := newEnsureLibrary(t, fake, 0)
		library.healthCheck = gatewayAnswers
		library.Refresh(context.Background())
		if err := library.awaitSettled(context.Background()); err != nil {
			t.Fatal(err)
		}

		// Model was unloaded externally: cached snapshot still shows loaded,
		// engine is dead, and disk record is idle.
		engine.Close()
		writeDiskModelRecord(t, fake.state, sanitizeModelFilename(testModel)+".json",
			makeDiskModelRecord(testModel, "idle", "localmodels-lib-qwen3-4b-q4-k-m/Qwen3-4B-Q4_K_M", "", "Qwen3-4B-Q4_K_M", ""))
		fake.script("load", fakeScript{
			Lines:       []fakeLine{{Line: progressLine(testModel, "load", 0, 2)}, {Line: resultLine(testModel)}},
			StatusAfter: statusJSON(model(testModel, "loaded")),
		})

		if err := library.EnsureLoadedByID(context.Background(), testModel); err != nil {
			t.Fatalf("EnsureLoadedByID error: %v", err)
		}
		if loads := callsWithPrefix(fake, "load "); len(loads) != 1 {
			t.Fatalf("expected EnsureLoadedByID to reload idle model despite stale loaded cache, got %v", loads)
		}
	})

	t.Run("active_concurrency_probe_blocks_disk_fast_path", func(t *testing.T) {
		engine := startHealthServer(t)
		fake := newFakeTool(t)
		writeDiskModelRecord(t, fake.state, sanitizeModelFilename(testModel)+".json",
			makeDiskModelRecord(testModel, "loaded", "localmodels-lib-qwen3-4b-q4-k-m/Qwen3-4B-Q4_K_M", engine.URL+"/v1", "Qwen3-4B-Q4_K_M", ""))
		library := newEnsureLibrary(t, fake, 0)
		library.healthCheck = gatewayAnswers

		scan := readDiskModelRecords(fake.state)
		rec, found := matchDiskModelByID(scan.records, testModel)
		if !found {
			t.Fatalf("expected disk record for %s", testModel)
		}
		library.mu.Lock()
		library.probes[testModel] = &activeProbe{cancel: func() {}}
		library.mu.Unlock()
		if library.tryDiskLoadedFastPath(context.Background(), scan, rec, diskLoadedFastPathOptions{}) {
			t.Fatal("expected tryDiskLoadedFastPath to return false while a concurrency probe is active")
		}
		library.mu.Lock()
		delete(library.probes, testModel)
		library.mu.Unlock()
		if !library.tryDiskLoadedFastPath(context.Background(), scan, rec, diskLoadedFastPathOptions{}) {
			t.Fatal("expected tryDiskLoadedFastPath to succeed once concurrency probe completes")
		}
	})
}

func TestIsLoadedHealthyColdCacheZeroPython(t *testing.T) {
	const directPiModel = "localmodels-lib-qwen3-4b-q4-k-m/Qwen3-4B-Q4_K_M"

	t.Run("healthy_loaded_model", func(t *testing.T) {
		engine := startHealthServer(t)
		fake := newFakeTool(t)
		writeDiskModelRecord(t, fake.state, sanitizeModelFilename(testModel)+".json",
			makeDiskModelRecord(testModel, "loaded", directPiModel, engine.URL+"/v1", "Qwen3-4B-Q4_K_M", ""))

		library := newEnsureLibrary(t, fake, 0)
		library.healthCheck = gatewayAnswers

		if !library.IsLoadedHealthy(context.Background(), testPiModel) {
			t.Fatal("expected IsLoadedHealthy == true for healthy on-disk loaded model")
		}
		if calls := recordedCalls(fake); len(calls) != 0 {
			t.Fatalf("expected 0 Python executions, got %v", calls)
		}
		providers := readManagedPiModels(ManagedPiDir(fake.state))
		if _, ok := providers["localmodels-lib-qwen3-4b-q4-k-m"]; !ok {
			t.Fatalf("expected models.json synced, got %+v", providers)
		}
	})

	t.Run("unhealthy_loaded_model", func(t *testing.T) {
		closedEngine := startHealthServer(t)
		closedEngine.Close()
		fake := newFakeTool(t)
		writeDiskModelRecord(t, fake.state, sanitizeModelFilename(testModel)+".json",
			makeDiskModelRecord(testModel, "loaded", directPiModel, closedEngine.URL+"/v1", "Qwen3-4B-Q4_K_M", ""))

		library := newEnsureLibrary(t, fake, 0)
		library.healthCheck = gatewayAnswers

		if library.IsLoadedHealthy(context.Background(), testPiModel) {
			t.Fatal("expected IsLoadedHealthy == false when loopback /health fails")
		}
		if calls := recordedCalls(fake); len(calls) != 0 {
			t.Fatalf("expected 0 Python executions, got %v", calls)
		}
	})

	t.Run("idle_disk_model", func(t *testing.T) {
		fake := newFakeTool(t)
		writeDiskModelRecord(t, fake.state, sanitizeModelFilename(testModel)+".json",
			makeDiskModelRecord(testModel, "idle", directPiModel, "", "Qwen3-4B-Q4_K_M", ""))

		library := newEnsureLibrary(t, fake, 0)
		library.healthCheck = gatewayAnswers

		if library.IsLoadedHealthy(context.Background(), testPiModel) {
			t.Fatal("expected IsLoadedHealthy == false for idle disk model")
		}
		if calls := recordedCalls(fake); len(calls) != 0 {
			t.Fatalf("expected 0 Python executions, got %v", calls)
		}
	})

	t.Run("non_library_and_absent_models", func(t *testing.T) {
		fake := newFakeTool(t)
		library := newEnsureLibrary(t, fake, 0)
		library.healthCheck = gatewayAnswers

		if !library.IsLoadedHealthy(context.Background(), "openai/gpt-5") {
			t.Fatal("expected non-library model to return true")
		}
		if library.IsLoadedHealthy(context.Background(), directPiModel) {
			t.Fatal("expected absent local library model to return false")
		}
		if calls := recordedCalls(fake); len(calls) != 0 {
			t.Fatalf("expected 0 Python executions, got %v", calls)
		}
	})
}

func TestEnsureLoadedByIDUnloadAllLoadedAndApplyFastPaths(t *testing.T) {
	const directPiModel = "localmodels-lib-qwen3-4b-q4-k-m/Qwen3-4B-Q4_K_M"

	t.Run("ensure_loaded_by_id_healthy_zero_python", func(t *testing.T) {
		engine := startHealthServer(t)
		fake := newFakeTool(t)
		writeDiskModelRecord(t, fake.state, sanitizeModelFilename(testModel)+".json",
			makeDiskModelRecord(testModel, "loaded", directPiModel, engine.URL+"/v1", "Qwen3-4B-Q4_K_M", ""))

		library := newEnsureLibrary(t, fake, 0)
		library.healthCheck = gatewayAnswers
		var bgCount atomic.Int32
		library.backgroundRefresh = func() { bgCount.Add(1) }

		if err := library.EnsureLoadedByID(context.Background(), testModel); err != nil {
			t.Fatalf("EnsureLoadedByID error: %v", err)
		}
		if calls := recordedCalls(fake); len(calls) != 0 {
			t.Fatalf("expected 0 Python executions, got %v", calls)
		}
		if bgCount.Load() != 1 {
			t.Fatalf("expected 1 background refresh, got %d", bgCount.Load())
		}
	})

	t.Run("unload_all_loaded_zero_models_zero_python", func(t *testing.T) {
		fake := newFakeTool(t)
		writeDiskModelRecord(t, fake.state, sanitizeModelFilename(testModel)+".json",
			makeDiskModelRecord(testModel, "idle", directPiModel, "", "Qwen3-4B-Q4_K_M", ""))

		library := newEnsureLibrary(t, fake, 0)
		library.UnloadAllLoaded(context.Background())
		if calls := recordedCalls(fake); len(calls) != 0 {
			t.Fatalf("expected 0 Python executions when no models are loaded on disk, got %v", calls)
		}
	})

	t.Run("unload_all_loaded_disk_loaded_skips_status_forks", func(t *testing.T) {
		engine := startHealthServer(t)
		fake := newFakeTool(t)
		writeDiskModelRecord(t, fake.state, sanitizeModelFilename(testModel)+".json",
			makeDiskModelRecord(testModel, "loaded", directPiModel, engine.URL+"/v1", "Qwen3-4B-Q4_K_M", ""))
		fake.script("unload", fakeScript{
			Lines:       []fakeLine{{Line: resultLine(testModel)}},
			StatusAfter: statusJSON(model(testModel, "idle")),
		})

		library := newEnsureLibrary(t, fake, 0)
		library.healthCheck = gatewayAnswers
		var bgCount atomic.Int32
		library.backgroundRefresh = func() { bgCount.Add(1) }

		// Pre-populate specs via fast path so we verify UnloadAllLoaded clears them.
		if err := library.EnsureLoadedByID(context.Background(), testModel); err != nil {
			t.Fatalf("EnsureLoadedByID error: %v", err)
		}
		if len(library.Specs()) != 1 {
			t.Fatalf("expected 1 spec before unload, got %+v", library.Specs())
		}

		library.UnloadAllLoaded(context.Background())
		calls := recordedCalls(fake)
		if len(calls) != 1 || !strings.HasPrefix(calls[0], "unload "+testModel+" ") {
			t.Fatalf("expected exactly 1 unload call (0 status calls), got %v", calls)
		}
		if len(library.Specs()) != 0 {
			t.Fatalf("expected specs cleared after unload, got %+v", library.Specs())
		}
	})

	t.Run("model_source_apply_local_healthy_zero_python", func(t *testing.T) {
		engine := startHealthServer(t)
		fake := newFakeTool(t)
		writeDiskModelRecord(t, fake.state, sanitizeModelFilename(testModel)+".json",
			makeDiskModelRecord(testModel, "loaded", directPiModel, engine.URL+"/v1", "Qwen3-4B-Q4_K_M", ""))

		library := newEnsureLibrary(t, fake, 0)
		library.healthCheck = gatewayAnswers
		library.backgroundRefresh = func() {}

		ms := NewModelSource(ModelSourceOptions{
			StateDirectory: fake.state,
			Tool:           &fake.tool,
			Library:        library,
			Environment:    map[string]string{"LOCALMODELS_FAKE_TOOL": "1"},
			JobDirectory:   filepath.Join(t.TempDir(), "jobs"),
			OnApplied: func(context.Context) map[string][]RuntimeModelOption {
				return map[string][]RuntimeModelOption{
					"pi": {{ID: directPiModel, IsDefault: true}},
				}
			},
		})
		defer ms.Close()

		got, err := ms.Apply(context.Background(), ModelSourceApply{Mode: "local", Runtime: "pi", LocalModelID: testModel})
		if err != nil {
			t.Fatalf("ModelSource.Apply error: %v", err)
		}
		if got.Mode != "local" || got.RuntimeModel != directPiModel {
			t.Fatalf("unexpected ModelSourceStatus: %+v", got)
		}
		if calls := recordedCalls(fake); len(calls) != 0 {
			t.Fatalf("expected 0 Python executions for ModelSource.Apply on healthy local model, got %v", calls)
		}
	})

	t.Run("model_source_apply_handles_stale_absent_or_legacy_snapshot_rows", func(t *testing.T) {
		engine := startHealthServer(t)
		fake := newFakeTool(t)
		writeDiskModelRecord(t, fake.state, sanitizeModelFilename(testModel)+".json",
			makeDiskModelRecord(testModel, "loaded", directPiModel, engine.URL+"/v1", "Qwen3-4B-Q4_K_M", ""))

		// Cached snapshot starts with the model absent (empty pi_model), while
		// disk + status.json already reflect the newly downloaded & loaded model.
		fake.write("status.json", status(model(testModel, "absent")))
		library := newEnsureLibrary(t, fake, 0)
		library.healthCheck = gatewayAnswers
		library.backgroundRefresh = func() {}
		library.Refresh(context.Background())

		loadedRow := loadedRowWithBaseURL(engine.URL + "/v1")
		loadedRow["pi_model"] = directPiModel
		fake.write("status.json", status(loadedRow))

		ms := NewModelSource(ModelSourceOptions{
			StateDirectory:  fake.state,
			Tool:            &fake.tool,
			Library:         library,
			LibrarySnapshot: library.Snapshot,
			Environment:     map[string]string{"LOCALMODELS_FAKE_TOOL": "1"},
			JobDirectory:    filepath.Join(t.TempDir(), "jobs"),
			OnApplied: func(context.Context) map[string][]RuntimeModelOption {
				return map[string][]RuntimeModelOption{
					"pi": {{ID: directPiModel, IsDefault: true}},
				}
			},
		})
		defer ms.Close()

		got, err := ms.Apply(context.Background(), ModelSourceApply{Mode: "local", Runtime: "pi", LocalModelID: testModel})
		if err != nil {
			t.Fatalf("ModelSource.Apply with stale absent snapshot returned error: %v", err)
		}
		if got.RuntimeModel != directPiModel {
			t.Fatalf("got RuntimeModel = %q, want %q", got.RuntimeModel, directPiModel)
		}
	})
}

func TestDiskReaderRejectsNonLoopbackCorruptAndTraversalFailClosed(t *testing.T) {
	nonLoopbackURLs := []string{
		"http://10.0.0.5:18100/v1",
		"http://192.168.1.20:18100/v1",
		"http://evil.example.com:18100/v1",
		"https://127.0.0.1:18100/v1",
		"http://user:pass@127.0.0.1:18100/v1",
		"http://127.0.0.1/v1",
		"http://127.0.0.1:18100/v1?foo=bar",
	}

	for _, badURL := range nonLoopbackURLs {
		t.Run(badURL, func(t *testing.T) {
			fake := newFakeTool(t)
			doc := makeDiskModelRecord(testModel, "loaded", "localmodels-lib-qwen3-4b-q4-k-m/Qwen3-4B-Q4_K_M", badURL, "Qwen3-4B-Q4_K_M", "/tmp/safe/../../etc")
			writeDiskModelRecord(t, fake.state, sanitizeModelFilename(testModel)+".json", doc)

			scan := readDiskModelRecords(fake.state)
			if len(scan.records) != 1 {
				t.Fatalf("expected 1 parsed record, got %d", len(scan.records))
			}
			rec := scan.records[0]
			if rec.healthURL() != "" {
				t.Fatalf("expected empty healthURL for non-loopback %q, got %q", badURL, rec.healthURL())
			}
			if _, ok := rec.toDirectPiSpec(); ok {
				t.Fatalf("expected toDirectPiSpec to reject non-loopback %q", badURL)
			}
			if rec.APIKeyFile != "" {
				t.Fatalf("expected path-traversal deploy_dir to be rejected, got APIKeyFile=%q", rec.APIKeyFile)
			}

			library := newEnsureLibrary(t, fake, 0)
			var probed atomic.Int32
			library.healthCheck = func(context.Context, string) bool {
				probed.Add(1)
				return true
			}
			if library.IsLoadedHealthy(context.Background(), testPiModel) {
				t.Fatalf("IsLoadedHealthy accepted non-loopback URL %q", badURL)
			}
			if probed.Load() != 0 {
				t.Fatalf("non-loopback URL %q was probed %d times", badURL, probed.Load())
			}
			if calls := recordedCalls(fake); len(calls) != 0 {
				t.Fatalf("expected 0 Python executions, got %v", calls)
			}
		})
	}

	t.Run("non_loopback_persisted_pi_spec_rejected", func(t *testing.T) {
		engine := startHealthServer(t)
		fake := newFakeTool(t)
		doc := makeDiskModelRecord(testModel, "loaded", "localmodels-lib-qwen3-4b-q4-k-m/Qwen3-4B-Q4_K_M", engine.URL+"/v1", "Qwen3-4B-Q4_K_M", "")
		doc["pi_spec"] = map[string]any{
			"provider": "localmodels-lib-qwen3-4b-q4-k-m",
			"model":    "Qwen3-4B-Q4_K_M",
			"pi_model": "localmodels-lib-qwen3-4b-q4-k-m/Qwen3-4B-Q4_K_M",
			"base_url": "http://10.0.0.9:18100/v1",
		}
		writeDiskModelRecord(t, fake.state, sanitizeModelFilename(testModel)+".json", doc)

		library := newEnsureLibrary(t, fake, 0)
		var probed atomic.Int32
		library.healthCheck = func(context.Context, string) bool {
			probed.Add(1)
			return true
		}
		if library.IsLoadedHealthy(context.Background(), testPiModel) {
			t.Fatal("expected IsLoadedHealthy == false when persisted pi_spec has non-loopback base_url")
		}
		if probed.Load() != 0 {
			t.Fatalf("expected 0 probes, got %d", probed.Load())
		}
	})

	t.Run("corrupt_json_and_symlink_skipped_safely", func(t *testing.T) {
		engine := startHealthServer(t)
		fake := newFakeTool(t)
		modelsDir := filepath.Join(fake.state, "library", "models")
		if err := os.MkdirAll(modelsDir, 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(modelsDir, "00-corrupt.json"), []byte(`{"id": "broken", "state":`), 0o600); err != nil {
			t.Fatal(err)
		}
		if runtime.GOOS != "windows" {
			outside := filepath.Join(t.TempDir(), "outside.json")
			encoded, _ := json.Marshal(makeDiskModelRecord("evil:Q4", "loaded", "localmodels-lib-evil/Evil", engine.URL+"/v1", "Evil", ""))
			if err := os.WriteFile(outside, encoded, 0o600); err != nil {
				t.Fatal(err)
			}
			if err := os.Symlink(outside, filepath.Join(modelsDir, "01-symlink.json")); err != nil {
				t.Fatal(err)
			}
		}
		writeDiskModelRecord(t, fake.state, sanitizeModelFilename(testModel)+".json",
			makeDiskModelRecord(testModel, "loaded", "localmodels-lib-qwen3-4b-q4-k-m/Qwen3-4B-Q4_K_M", engine.URL+"/v1", "Qwen3-4B-Q4_K_M", ""))

		scan := readDiskModelRecords(fake.state)
		if !scan.hadParseErrors {
			t.Fatal("expected hadParseErrors == true for corrupt/symlink entries")
		}
		if len(scan.records) != 1 || scan.records[0].ID != testModel {
			t.Fatalf("expected only valid regular record %q, got %+v", testModel, scan.records)
		}
	})
}

func TestToolVersionCachingFromToolJSONZeroPython(t *testing.T) {
	t.Run("reads_tool_json_and_memoizes_in_memory", func(t *testing.T) {
		fake := newFakeTool(t)
		manifestPath := filepath.Join(fake.tool.ModuleDirectory, "tool.json")
		if err := os.WriteFile(manifestPath, []byte(`{"schemaVersion":1,"version":"0.1.0.dev103"}`), 0o600); err != nil {
			t.Fatal(err)
		}

		v, ok := fake.tool.Version(context.Background(), fakeSpeechEnv(), t.TempDir())
		if !ok || v != "0.1.0.dev103" {
			t.Fatalf("Version() = (%q, %v), want (0.1.0.dev103, true)", v, ok)
		}
		if calls := recordedCalls(fake); len(calls) != 0 {
			t.Fatalf("expected 0 Python executions when tool.json provides version, got %v", calls)
		}

		// Delete tool.json to verify in-memory memoization serves subsequent reads.
		if err := os.Remove(manifestPath); err != nil {
			t.Fatal(err)
		}
		v2, ok2 := fake.tool.Version(context.Background(), fakeSpeechEnv(), t.TempDir())
		if !ok2 || v2 != "0.1.0.dev103" {
			t.Fatalf("cached Version() = (%q, %v), want (0.1.0.dev103, true)", v2, ok2)
		}
		if calls := recordedCalls(fake); len(calls) != 0 {
			t.Fatalf("expected 0 Python executions from memoized cache, got %v", calls)
		}
	})

	t.Run("speech_and_tts_unsupported_from_tool_json_zero_python", func(t *testing.T) {
		fake := newFakeTool(t)
		manifestPath := filepath.Join(fake.tool.ModuleDirectory, "tool.json")
		manifest := `{
			"schemaVersion": 1,
			"version": "0.1.0.dev60",
			"assets": {
				"modules/localmodels/__main__.py": "abc123"
			}
		}`
		if err := os.WriteFile(manifestPath, []byte(manifest), 0o600); err != nil {
			t.Fatal(err)
		}

		speech := NewSpeech(SpeechOptions{
			Tool:         &fake.tool,
			Environment:  fakeSpeechEnv(),
			JobDirectory: filepath.Join(t.TempDir(), "speech-jobs"),
		})
		defer speech.Close()
		speechSnap := speech.Refresh(context.Background())
		if speechSnap.Available || speechSnap.Reason == nil || speechSnap.Reason.Code != CodeSpeechUnsupported || !strings.Contains(speechSnap.Reason.Detail, "0.1.0.dev60") {
			t.Fatalf("unexpected speech snapshot: %+v", speechSnap)
		}

		tts := NewTts(TtsOptions{
			Tool:         &fake.tool,
			Environment:  fakeSpeechEnv(),
			JobDirectory: filepath.Join(t.TempDir(), "tts-jobs"),
		})
		defer tts.Close()
		ttsSnap := tts.Refresh(context.Background())
		if ttsSnap.Available || ttsSnap.Reason == nil || ttsSnap.Reason.Code != CodeTtsUnsupported || !strings.Contains(ttsSnap.Reason.Detail, "0.1.0.dev60") {
			t.Fatalf("unexpected tts snapshot: %+v", ttsSnap)
		}

		if calls := recordedCalls(fake); len(calls) != 0 {
			t.Fatalf("expected 0 Python executions for version/capability checks via tool.json, got %v", calls)
		}
	})

	t.Run("tts_supported_in_tool_json_skips_help_and_library_status_forks_on_error", func(t *testing.T) {
		fake := newFakeTool(t)
		manifestPath := filepath.Join(fake.tool.ModuleDirectory, "tool.json")
		manifest := `{
			"schemaVersion": 1,
			"version": "0.1.0.dev103",
			"assets": {
				"modules/localmodels/__main__.py": "abc123",
				"modules/localmodels/tts_cli.py": "def456"
			}
		}`
		if err := os.WriteFile(manifestPath, []byte(manifest), 0o600); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(fake.state, "tts-exit"), []byte("1\n"), 0o600); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(fake.state, "tts-stderr"), []byte("transient failure\n"), 0o600); err != nil {
			t.Fatal(err)
		}

		tts := NewTts(TtsOptions{
			Tool:         &fake.tool,
			Environment:  fakeSpeechEnv(),
			JobDirectory: filepath.Join(t.TempDir(), "tts-jobs"),
		})
		defer tts.Close()

		snap := tts.Refresh(context.Background())
		if snap.Available || snap.Reason == nil || snap.Reason.Code != CodeToolFailed {
			t.Fatalf("expected TOOL_FAILED, got %+v", snap.Reason)
		}
		calls := recordedCalls(fake)
		if len(calls) != 1 || !strings.HasPrefix(calls[0], "tts status ") {
			t.Fatalf("expected only tts status call (0 library status and 0 tts --help forks), got %v", calls)
		}
	})

	t.Run("tts_version_floor_dev102_ignores_missing_private_cli_filename", func(t *testing.T) {
		fake := newFakeTool(t)
		manifestPath := filepath.Join(fake.tool.ModuleDirectory, "tool.json")
		// Simulate a future kit >= 0.1.0.dev102 that reorganized tts_cli.py into
		// a subpackage without adding a subcommands list.
		manifest := `{
			"schemaVersion": 1,
			"version": "0.2.0",
			"assets": {
				"modules/localmodels/__main__.py": "abc123",
				"modules/localmodels/tts/cli.py": "def456"
			}
		}`
		if err := os.WriteFile(manifestPath, []byte(manifest), 0o600); err != nil {
			t.Fatal(err)
		}
		fake.write("tts-status.json", map[string]any{
			"schema":       ttsStatusSchema,
			"tool_version": "0.2.0",
			"observed_at":  "2026-12-02T12:00:00Z",
			"models":       []any{},
		})

		tts := NewTts(TtsOptions{
			Tool:         &fake.tool,
			Environment:  fakeSpeechEnv(),
			JobDirectory: filepath.Join(t.TempDir(), "tts-jobs"),
		})
		defer tts.Close()

		snap := tts.Refresh(context.Background())
		if !snap.Available {
			t.Fatalf("expected available TTS snapshot for kit 0.2.0 despite reorganized filename, got %+v", snap.Reason)
		}
	})

	t.Run("cli_fallback_caches_version_after_one_call", func(t *testing.T) {
		fake := newFakeTool(t)
		st := status()
		st["tool_version"] = "0.1.0.dev103"
		fake.write("status.json", st)

		v1, ok1 := fake.tool.Version(context.Background(), fakeSpeechEnv(), t.TempDir())
		if !ok1 || v1 != "0.1.0.dev103" {
			t.Fatalf("first Version() = (%q, %v), want (0.1.0.dev103, true)", v1, ok1)
		}
		if calls := recordedCalls(fake); len(calls) != 1 {
			t.Fatalf("expected 1 Python fallback call, got %v", calls)
		}

		v2, ok2 := fake.tool.Version(context.Background(), fakeSpeechEnv(), t.TempDir())
		if !ok2 || v2 != "0.1.0.dev103" {
			t.Fatalf("second Version() = (%q, %v), want (0.1.0.dev103, true)", v2, ok2)
		}
		if calls := recordedCalls(fake); len(calls) != 1 {
			t.Fatalf("expected memoized second Version() to make 0 extra Python calls, got %v", calls)
		}
	})
}

func TestPublishCachedIfFreshForLibrarySpeechAndTts(t *testing.T) {
	t.Run("library_republishes_cached_when_fresh_and_invalidates_when_engine_dies_or_expires", func(t *testing.T) {
		engine := startHealthServer(t)
		fake := newFakeTool(t)
		fake.write("status.json", status(loadedRowWithBaseURL(engine.URL+"/v1")))
		writeDiskModelRecord(t, fake.state, sanitizeModelFilename(testModel)+".json",
			makeDiskModelRecord(testModel, "loaded", "localmodels-lib-qwen3-4b-q4-k-m/Qwen3-4B-Q4_K_M", engine.URL+"/v1", "Qwen3-4B-Q4_K_M", ""))

		clock := newTestClock(time.Date(2026, 12, 2, 12, 0, 0, 0, time.UTC))
		var mu sync.Mutex
		var published []wire.LocalModelsSnapshot
		library := New(Options{
			Tool:         &fake.tool,
			Environment:  map[string]string{"LOCALMODELS_FAKE_TOOL": "1", "PATH": os.Getenv("PATH")},
			JobDirectory: filepath.Join(t.TempDir(), "jobs"),
			Publish: func(s wire.LocalModelsSnapshot) {
				mu.Lock()
				published = append(published, s)
				mu.Unlock()
			},
			Now: clock.Now,
		})
		library.healthCheck = gatewayAnswers
		t.Cleanup(library.Close)

		library.Refresh(context.Background())
		beforeCalls := len(recordedCalls(fake))
		if !library.PublishCachedIfFresh(context.Background()) {
			t.Fatal("expected PublishCachedIfFresh == true for fresh healthy library cache")
		}
		if len(recordedCalls(fake)) != beforeCalls {
			t.Fatalf("PublishCachedIfFresh ran Python: %v", recordedCalls(fake)[beforeCalls:])
		}
		mu.Lock()
		pubCount := len(published)
		mu.Unlock()
		if pubCount != 2 {
			t.Fatalf("expected 2 published snapshots (initial + cached reconnect), got %d", pubCount)
		}

		// Stale TTL forces a fresh Refresh.
		clock.Advance(welcomeSnapshotCacheTTL + time.Second)
		if library.PublishCachedIfFresh(context.Background()) {
			t.Fatal("expected PublishCachedIfFresh == false once cache TTL expires")
		}

		// Reset clock and kill engine -> health failure invalidates cache.
		clock.Advance(-(welcomeSnapshotCacheTTL + time.Second))
		engine.Close()
		if library.PublishCachedIfFresh(context.Background()) {
			t.Fatal("expected PublishCachedIfFresh == false when loopback engine dies")
		}
	})

	t.Run("speech_and_tts_republish_cached_when_sidecar_healthy", func(t *testing.T) {
		sidecar := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if r.URL.Path == "/health" {
				w.WriteHeader(http.StatusOK)
				return
			}
			w.WriteHeader(http.StatusNotFound)
		}))
		defer sidecar.Close()
		keyFile := filepath.Join(t.TempDir(), "api-key")
		if err := os.WriteFile(keyFile, []byte("tok\n"), 0o600); err != nil {
			t.Fatal(err)
		}

		fake := newFakeTool(t)
		fake.write("speech-status.json", map[string]any{
			"schema":       speechStatusSchema,
			"tool_version": "0.1.0.dev103",
			"observed_at":  "2026-12-02T12:00:00Z",
			"runtime": map[string]any{
				"running":  true,
				"state":    "standby",
				"base_url": sidecar.URL,
				"key_file": keyFile,
			},
			"models": []any{},
		})
		fake.write("tts-status.json", map[string]any{
			"schema":       ttsStatusSchema,
			"tool_version": "0.1.0.dev103",
			"observed_at":  "2026-12-02T12:00:00Z",
			"runtime": map[string]any{
				"running":  true,
				"state":    "standby",
				"base_url": sidecar.URL,
				"key_file": keyFile,
			},
			"models": []any{},
		})

		var speechPubs, ttsPubs atomic.Int32
		speech := NewSpeech(SpeechOptions{
			Tool:         &fake.tool,
			Environment:  fakeSpeechEnv(),
			JobDirectory: filepath.Join(t.TempDir(), "speech-jobs"),
			Publish:      func(wire.LocalSpeechSnapshot) { speechPubs.Add(1) },
		})
		defer speech.Close()
		tts := NewTts(TtsOptions{
			Tool:         &fake.tool,
			Environment:  fakeSpeechEnv(),
			JobDirectory: filepath.Join(t.TempDir(), "tts-jobs"),
			Publish:      func(wire.LocalTtsSnapshot) { ttsPubs.Add(1) },
		})
		defer tts.Close()

		speech.Refresh(context.Background())
		tts.Refresh(context.Background())
		before := len(recordedCalls(fake))

		if !speech.PublishCachedIfFresh(context.Background()) {
			t.Fatal("expected SpeechLibrary.PublishCachedIfFresh == true")
		}
		if !tts.PublishCachedIfFresh(context.Background()) {
			t.Fatal("expected TtsLibrary.PublishCachedIfFresh == true")
		}
		if len(recordedCalls(fake)) != before {
			t.Fatalf("cached speech/tts reconnect ran Python: %v", recordedCalls(fake)[before:])
		}
		if speechPubs.Load() != 2 || ttsPubs.Load() != 2 {
			t.Fatalf("expected 2 publishes each, got speech=%d tts=%d", speechPubs.Load(), ttsPubs.Load())
		}

		// Closing the sidecar invalidates both caches immediately.
		sidecar.Close()
		if speech.PublishCachedIfFresh(context.Background()) {
			t.Fatal("expected SpeechLibrary.PublishCachedIfFresh == false after sidecar stopped")
		}
		if tts.PublishCachedIfFresh(context.Background()) {
			t.Fatal("expected TtsLibrary.PublishCachedIfFresh == false after sidecar stopped")
		}
	})

	t.Run("library_publish_cached_skips_stale_republish_when_newer_commit_lands_during_probe", func(t *testing.T) {
		engine := startHealthServer(t)
		fake := newFakeTool(t)
		fake.write("status.json", status(loadedRowWithBaseURL(engine.URL+"/v1")))

		var mu sync.Mutex
		var publishedStates []string
		library := New(Options{
			Tool:         &fake.tool,
			Environment:  map[string]string{"LOCALMODELS_FAKE_TOOL": "1", "PATH": os.Getenv("PATH")},
			JobDirectory: filepath.Join(t.TempDir(), "jobs"),
			Publish: func(s wire.LocalModelsSnapshot) {
				mu.Lock()
				if len(s.Models) > 0 {
					publishedStates = append(publishedStates, s.Models[0].State)
				}
				mu.Unlock()
			},
		})
		t.Cleanup(library.Close)
		library.healthCheck = gatewayAnswers
		library.Refresh(context.Background())

		// While PublishCachedIfFresh is inside its health probe, commit a newer
		// "idle" snapshot and ensure PublishCachedIfFresh does NOT overwrite it
		// with the older "loaded" cached snapshot.
		probeEntered := make(chan struct{})
		probeRelease := make(chan struct{})
		library.healthCheck = func(context.Context, string) bool {
			close(probeEntered)
			<-probeRelease
			return true
		}

		done := make(chan bool, 1)
		go func() {
			done <- library.PublishCachedIfFresh(context.Background())
		}()
		<-probeEntered
		fake.write("status.json", status(model(testModel, "idle")))
		library.Refresh(context.Background())
		close(probeRelease)

		if !<-done {
			t.Fatal("expected PublishCachedIfFresh to return true when newer snapshot already published")
		}
		mu.Lock()
		defer mu.Unlock()
		if len(publishedStates) != 2 || publishedStates[0] != "loaded" || publishedStates[1] != "idle" {
			t.Fatalf("published states = %v, want [loaded idle] (must not republish stale loaded over idle)", publishedStates)
		}
	})

	t.Run("refresh_async_runs_trailing_refresh_and_fires_runtime_changed_after_mid_refresh_unload", func(t *testing.T) {
		fake := newFakeTool(t)
		fake.write("status.json", status(model(testModel, "loaded")))

		var runtimeChanges atomic.Int32
		library := New(Options{
			Tool:           &fake.tool,
			Environment:    map[string]string{"LOCALMODELS_FAKE_TOOL": "1", "PATH": os.Getenv("PATH")},
			JobDirectory:   filepath.Join(t.TempDir(), "jobs"),
			RuntimeChanged: func() { runtimeChanges.Add(1) },
		})
		t.Cleanup(library.Close)
		library.bgRefreshDelay = 0
		library.Refresh(context.Background())

		// Hold the in-flight RefreshAsync inside status-wait while UnloadAllLoaded
		// updates status.json to idle and schedules a trailing RefreshAsync.
		waitGate := filepath.Join(fake.state, "status-wait")
		enteredGate := filepath.Join(fake.state, "status-entered")
		if err := os.WriteFile(waitGate, nil, 0o600); err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _ = os.Remove(waitGate) })

		library.RefreshAsync()
		waitFor(t, "first async refresh enters status", func() bool {
			_, err := os.Stat(enteredGate)
			return err == nil
		})

		fake.script("unload", fakeScript{
			Lines:       []fakeLine{{Line: resultLine(testModel)}},
			StatusAfter: statusJSON(model(testModel, "idle")),
		})
		library.UnloadAllLoaded(context.Background())
		_ = os.Remove(waitGate)

		waitFor(t, "trailing async refresh converges snapshot to idle and fires runtimeChanged", func() bool {
			snap := library.Snapshot()
			if snap == nil || !snap.Available {
				return false
			}
			row := modelState(*snap, testModel)
			return row != nil && row.State == "idle" && runtimeChanges.Load() >= 1
		})
	})
}

func writeRuntimeIndex(t *testing.T, stateDir string, payload map[string]any) {
	t.Helper()
	if err := os.MkdirAll(stateDir, 0o700); err != nil {
		t.Fatal(err)
	}
	encoded, err := json.Marshal(payload)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(stateDir, runtimeIndexFilename), encoded, 0o600); err != nil {
		t.Fatal(err)
	}
}

func TestRuntimeIndexTwoTierFastPathAndFallback(t *testing.T) {
	const directPiModel = "localmodels-lib-qwen3-4b-q4-k-m/Qwen3-4B-Q4_K_M"

	t.Run("runtime_index_v1_loaded_hit_uses_explicit_health_url_zero_python", func(t *testing.T) {
		var customHits atomic.Int32
		var defaultHits atomic.Int32
		engine := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			switch r.URL.Path {
			case "/custom/health":
				customHits.Add(1)
				w.WriteHeader(http.StatusOK)
			case "/health":
				defaultHits.Add(1)
				w.WriteHeader(http.StatusServiceUnavailable)
			default:
				w.WriteHeader(http.StatusNotFound)
			}
		}))
		t.Cleanup(engine.Close)

		fake := newFakeTool(t)
		keyFile := filepath.Join(t.TempDir(), "api-key")
		if err := os.WriteFile(keyFile, []byte("index-secret-key\n"), 0o600); err != nil {
			t.Fatal(err)
		}
		// No library/models/*.json directory exists: only runtime-index.json.
		writeRuntimeIndex(t, fake.state, map[string]any{
			"schema":       runtimeIndexSchemaV1,
			"updated_at":   "2026-12-02T14:00:00Z",
			"tool_version": "0.1.0.dev104",
			"models": []any{
				map[string]any{
					"id":                    testModel,
					"state":                 "loaded",
					"pool":                  "gpu:0",
					"engine":                "llama.cpp",
					"pi_model":              directPiModel,
					"base_url":              engine.URL + "/v1",
					"health_url":            engine.URL + "/custom/health",
					"slots_url":             engine.URL + "/slots",
					"metrics_url":           engine.URL + "/metrics",
					"metrics_requires_auth": true,
					"api_key_file":          keyFile,
					"pi_spec": map[string]any{
						"provider":       "localmodels-lib-qwen3-4b-q4-k-m",
						"model":          "Qwen3-4B-Q4_K_M",
						"pi_model":       directPiModel,
						"name":           "Qwen3 4B Index (Q4_K_M)",
						"api":            "openai-completions",
						"base_url":       engine.URL + "/v1",
						"context_tokens": 65536,
						"vision":         true,
						"efforts":        []string{"low", "medium", "high"},
						"default_effort": "medium",
						"api_key_file":   keyFile,
					},
				},
			},
		})

		library := newEnsureLibrary(t, fake, 0)
		library.healthCheck = gatewayAnswers
		var bgCalls atomic.Int32
		library.backgroundRefresh = func() { bgCalls.Add(1) }

		if err := library.EnsureLoaded(context.Background(), testPiModel); err != nil {
			t.Fatalf("EnsureLoaded via runtime-index.json failed: %v", err)
		}
		if !library.IsLoadedHealthy(context.Background(), testPiModel) {
			t.Fatal("expected IsLoadedHealthy == true via runtime-index.json")
		}
		if calls := recordedCalls(fake); len(calls) != 0 {
			t.Fatalf("expected 0 Python executions on runtime-index.json hit, got %v", calls)
		}
		if customHits.Load() < 2 || defaultHits.Load() != 0 {
			t.Fatalf("expected explicit health_url probed (custom=%d, default=%d)", customHits.Load(), defaultHits.Load())
		}
		if bgCalls.Load() != 1 {
			t.Fatalf("expected 1 background refresh scheduled, got %d", bgCalls.Load())
		}
		providers := readManagedPiModels(ManagedPiDir(fake.state))
		entry, ok := providers["localmodels-lib-qwen3-4b-q4-k-m"]
		if !ok {
			t.Fatalf("expected models.json provider synced from runtime-index.json, got %+v", providers)
		}
		if entry.APIKey != "index-secret-key" || entry.BaseURL != engine.URL+"/v1" {
			t.Fatalf("unexpected synced entry from runtime-index.json: %+v", entry)
		}
	})

	t.Run("runtime_index_v1_empty_pi_spec_and_missing_health_url_zero_python", func(t *testing.T) {
		engine := startHealthServer(t)
		fake := newFakeTool(t)
		keyFile := filepath.Join(t.TempDir(), "api-key")
		if err := os.WriteFile(keyFile, []byte("synthesized-index-key"), 0o600); err != nil {
			t.Fatal(err)
		}
		const libraryPiModel = "localmodels-library/qwen3-4b:Q4_K_M"
		writeRuntimeIndex(t, fake.state, map[string]any{
			"schema":       runtimeIndexSchemaV1,
			"updated_at":   "2026-12-02T14:00:00Z",
			"tool_version": "0.1.0.dev104",
			"models": []any{
				map[string]any{
					"id":           testModel,
					"state":        "loaded",
					"pi_model":     libraryPiModel,
					"base_url":     engine.URL + "/v1",
					"api_key_file": keyFile,
					"pi_spec":      map[string]any{},
				},
			},
		})

		library := newEnsureLibrary(t, fake, 0)
		library.healthCheck = gatewayAnswers
		library.backgroundRefresh = func() {}

		if err := library.EnsureLoaded(context.Background(), libraryPiModel); err != nil {
			t.Fatalf("EnsureLoaded with empty pi_spec failed: %v", err)
		}
		if calls := recordedCalls(fake); len(calls) != 0 {
			t.Fatalf("expected 0 Python executions, got %v", calls)
		}
		providers := readManagedPiModels(ManagedPiDir(fake.state))
		entry, ok := providers["localmodels-library"]
		if !ok || entry.APIKey != "synthesized-index-key" || entry.BaseURL != engine.URL+"/v1" {
			t.Fatalf("expected synthesized models.json entry for localmodels-library, got %+v", providers)
		}
	})

	t.Run("runtime_index_v1_idle_model_skips_preload_status_fork", func(t *testing.T) {
		fake := newFakeTool(t)
		writeRuntimeIndex(t, fake.state, map[string]any{
			"schema":       runtimeIndexSchemaV1,
			"tool_version": "0.1.0.dev104",
			"models": []any{
				map[string]any{
					"id":       testModel,
					"state":    "idle",
					"pi_model": directPiModel,
				},
			},
		})
		fake.script("load", fakeScript{
			Lines:       []fakeLine{{Line: progressLine(testModel, "load", 0, 2)}, {Line: resultLine(testModel)}},
			StatusAfter: statusJSON(model(testModel, "loaded")),
		})
		fake.write("status.json", status(model(testModel, "idle")))

		library := newEnsureLibrary(t, fake, 0)
		library.healthCheck = gatewayAnswers

		if err := library.EnsureLoaded(context.Background(), testPiModel); err != nil {
			t.Fatalf("EnsureLoaded idle runtime-index model failed: %v", err)
		}
		calls := recordedCalls(fake)
		if len(calls) == 0 || !strings.HasPrefix(calls[0], "load "+testModel+" ") {
			t.Fatalf("expected direct library load without pre-load status fork, got %v", calls)
		}
	})

	t.Run("fallback_to_library_models_when_absent_malformed_wrong_schema_or_missing_target", func(t *testing.T) {
		cases := []struct {
			name  string
			setup func(t *testing.T, stateDir string)
		}{
			{
				name: "absent_dev103",
				setup: func(t *testing.T, _ string) {
					t.Helper()
				},
			},
			{
				name: "malformed_json",
				setup: func(t *testing.T, stateDir string) {
					t.Helper()
					if err := os.WriteFile(filepath.Join(stateDir, runtimeIndexFilename), []byte("{corrupt"), 0o600); err != nil {
						t.Fatal(err)
					}
				},
			},
			{
				name: "wrong_schema",
				setup: func(t *testing.T, stateDir string) {
					t.Helper()
					writeRuntimeIndex(t, stateDir, map[string]any{
						"schema": "localmodels.runtime-index/v99",
						"models": []any{},
					})
				},
			},
			{
				name: "valid_v1_missing_target_model",
				setup: func(t *testing.T, stateDir string) {
					t.Helper()
					writeRuntimeIndex(t, stateDir, map[string]any{
						"schema": runtimeIndexSchemaV1,
						"models": []any{
							map[string]any{
								"id":       "other-model:Q4_K_M",
								"state":    "idle",
								"pi_model": "localmodels-lib-other-model-q4-k-m/Other",
							},
						},
					})
				},
			},
		}

		for _, tc := range cases {
			t.Run(tc.name, func(t *testing.T) {
				engine := startHealthServer(t)
				fake := newFakeTool(t)
				tc.setup(t, fake.state)
				writeDiskModelRecord(t, fake.state, sanitizeModelFilename(testModel)+".json",
					makeDiskModelRecord(testModel, "loaded", directPiModel, engine.URL+"/v1", "Qwen3-4B-Q4_K_M", ""))

				library := newEnsureLibrary(t, fake, 0)
				library.healthCheck = gatewayAnswers
				library.backgroundRefresh = func() {}

				if err := library.EnsureLoaded(context.Background(), testPiModel); err != nil {
					t.Fatalf("EnsureLoaded fallback (%s) failed: %v", tc.name, err)
				}
				if calls := recordedCalls(fake); len(calls) != 0 {
					t.Fatalf("expected 0 Python executions on %s fallback, got %v", tc.name, calls)
				}
			})
		}
	})

	t.Run("runtime_index_rejects_non_loopback_health_url_and_symlink_fail_closed", func(t *testing.T) {
		stateDir := t.TempDir()
		writeRuntimeIndex(t, stateDir, map[string]any{
			"schema": runtimeIndexSchemaV1,
			"models": []any{
				map[string]any{
					"id":         testModel,
					"state":      "loaded",
					"pi_model":   directPiModel,
					"base_url":   "http://127.0.0.1:18080/v1",
					"health_url": "http://10.0.0.5:18080/health",
				},
			},
		})
		_, rec, found := findDiskModelByID(stateDir, testModel)
		if !found {
			t.Fatal("expected model record matched from runtime-index.json")
		}
		if rec.healthURL() != "" {
			t.Fatalf("expected non-loopback health_url rejected fail-closed, got %q", rec.healthURL())
		}
		if _, ok := rec.toDirectPiSpec(); ok {
			t.Fatal("expected toDirectPiSpec to reject record with non-loopback health_url")
		}

		// Symlinked runtime-index.json must be ignored so fallback runs safely.
		symState := t.TempDir()
		target := filepath.Join(t.TempDir(), "outside.json")
		if err := os.WriteFile(target, []byte(`{"schema":"localmodels.runtime-index/v1","models":[]}`), 0o600); err != nil {
			t.Fatal(err)
		}
		if err := os.Symlink(target, filepath.Join(symState, runtimeIndexFilename)); err == nil {
			if _, ok := readRuntimeIndex(symState); ok {
				t.Fatal("expected symlinked runtime-index.json to be rejected")
			}
		}
	})

	t.Run("runtime_index_sidecars_speech_and_tts_prefer_index_and_fail_closed", func(t *testing.T) {
		stateDir := t.TempDir()
		writeRuntimeIndex(t, stateDir, map[string]any{
			"schema": runtimeIndexSchemaV1,
			"sidecars": map[string]any{
				"speech": map[string]any{
					"base_url":   "http://127.0.0.1:18370",
					"health_url": "http://127.0.0.1:18370/custom-speech-health",
				},
				"tts": map[string]any{
					"base_url": "http://127.0.0.1:18380",
				},
			},
		})
		if got, ok := readSidecarRuntimeHealthURL(stateDir, "speech"); !ok || got != "http://127.0.0.1:18370/custom-speech-health" {
			t.Fatalf("speech health url = (%q, %v), want custom health url", got, ok)
		}
		if got, ok := readSidecarRuntimeHealthURL(stateDir, "tts"); !ok || got != "http://127.0.0.1:18380/health" {
			t.Fatalf("tts health url = (%q, %v), want derived /health url", got, ok)
		}

		// Non-loopback sidecar URL in runtime-index.json fails closed even if
		// fallback runtime.json exists.
		if err := os.MkdirAll(filepath.Join(stateDir, "speech"), 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(stateDir, "speech", "runtime.json"), []byte(`{"base_url":"http://127.0.0.1:18370"}`), 0o600); err != nil {
			t.Fatal(err)
		}
		writeRuntimeIndex(t, stateDir, map[string]any{
			"schema": runtimeIndexSchemaV1,
			"sidecars": map[string]any{
				"speech": map[string]any{
					"base_url":   "http://127.0.0.1:18370",
					"health_url": "http://10.0.0.9:18370/health",
				},
			},
		})
		if got, ok := readSidecarRuntimeHealthURL(stateDir, "speech"); ok || got != "" {
			t.Fatalf("expected non-loopback sidecar health_url to fail closed, got (%q, %v)", got, ok)
		}
	})

	t.Run("warm_cache_honors_runtime_index_custom_health_url_across_ensure_is_loaded_healthy_and_publish_cached", func(t *testing.T) {
		var customHits atomic.Int32
		var defaultHits atomic.Int32
		engine := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			switch r.URL.Path {
			case "/custom/health":
				customHits.Add(1)
				w.WriteHeader(http.StatusOK)
			case "/health":
				defaultHits.Add(1)
				w.WriteHeader(http.StatusServiceUnavailable)
			default:
				w.WriteHeader(http.StatusNotFound)
			}
		}))
		t.Cleanup(engine.Close)

		fake := newFakeTool(t)
		fake.write("status.json", status(loadedRowWithBaseURL(engine.URL+"/v1")))
		writeRuntimeIndex(t, fake.state, map[string]any{
			"schema":       runtimeIndexSchemaV1,
			"tool_version": "0.1.0.dev104",
			"models": []any{
				map[string]any{
					"id":         testModel,
					"state":      "loaded",
					"pi_model":   directPiModel,
					"base_url":   engine.URL + "/v1",
					"health_url": engine.URL + "/custom/health",
				},
			},
		})

		var published atomic.Int32
		var bgCalls atomic.Int32
		library := New(Options{
			Tool:         &fake.tool,
			Environment:  map[string]string{"LOCALMODELS_FAKE_TOOL": "1", "PATH": os.Getenv("PATH")},
			JobDirectory: filepath.Join(t.TempDir(), "jobs"),
			Publish:      func(wire.LocalModelsSnapshot) { published.Add(1) },
		})
		t.Cleanup(library.Close)
		library.healthCheck = gatewayAnswers
		library.backgroundRefresh = func() { bgCalls.Add(1) }

		// Populate warm l.current via Refresh so all warm-cache paths are tested.
		library.Refresh(context.Background())
		if err := library.awaitSettled(context.Background()); err != nil {
			t.Fatal(err)
		}

		callsBefore := len(recordedCalls(fake))
		pubBefore := published.Load()

		if !library.IsLoadedHealthy(context.Background(), testPiModel) {
			t.Fatal("expected warm IsLoadedHealthy == true using runtime-index custom health_url")
		}
		if err := library.EnsureLoaded(context.Background(), testPiModel); err != nil {
			t.Fatalf("expected warm EnsureLoaded == nil using custom health_url, got %v", err)
		}
		if err := library.EnsureLoadedByID(context.Background(), testModel); err != nil {
			t.Fatalf("expected warm EnsureLoadedByID == nil using custom health_url, got %v", err)
		}
		if !library.PublishCachedIfFresh(context.Background()) {
			t.Fatal("expected warm PublishCachedIfFresh == true using custom health_url")
		}

		if got := recordedCalls(fake)[callsBefore:]; len(got) != 0 {
			t.Fatalf("expected 0 Python calls on warm custom health_url checks, got %v", got)
		}
		if bgCalls.Load() != 0 {
			t.Fatalf("expected 0 background Refresh calls on warm healthy checks, got %d", bgCalls.Load())
		}
		if published.Load() != pubBefore+1 {
			t.Fatalf("expected 1 cached republish, got %d", published.Load()-pubBefore)
		}
		if customHits.Load() < 4 || defaultHits.Load() != 0 {
			t.Fatalf("expected all warm probes to hit /custom/health (custom=%d, default=%d)", customHits.Load(), defaultHits.Load())
		}

		// Also verify SpeechLibrary and TtsLibrary PublishCachedIfFresh honor
		// custom sidecar health_url when runtimeRunning == true.
		var sidecarCustomHits atomic.Int32
		var sidecarDefaultHits atomic.Int32
		sidecarSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			switch r.URL.Path {
			case "/custom-speech-health", "/custom-tts-health":
				sidecarCustomHits.Add(1)
				w.WriteHeader(http.StatusOK)
			case "/health":
				sidecarDefaultHits.Add(1)
				w.WriteHeader(http.StatusServiceUnavailable)
			default:
				w.WriteHeader(http.StatusNotFound)
			}
		}))
		t.Cleanup(sidecarSrv.Close)

		sidecarFake := newFakeTool(t)
		sidecarKey := filepath.Join(t.TempDir(), "sidecar-key")
		if err := os.WriteFile(sidecarKey, []byte("secret"), 0o600); err != nil {
			t.Fatal(err)
		}
		writeRuntimeIndex(t, sidecarFake.state, map[string]any{
			"schema": runtimeIndexSchemaV1,
			"sidecars": map[string]any{
				"speech": map[string]any{
					"base_url":   sidecarSrv.URL,
					"health_url": sidecarSrv.URL + "/custom-speech-health",
				},
				"tts": map[string]any{
					"base_url":   sidecarSrv.URL,
					"health_url": sidecarSrv.URL + "/custom-tts-health",
				},
			},
		})
		sidecarFake.write("speech-status.json", map[string]any{
			"schema":       speechStatusSchema,
			"tool_version": "0.1.0.dev104",
			"observed_at":  "2026-12-02T14:00:00Z",
			"runtime": map[string]any{
				"running":  true,
				"state":    "standby",
				"base_url": sidecarSrv.URL,
				"key_file": sidecarKey,
			},
			"models": []any{},
		})
		sidecarFake.write("tts-status.json", map[string]any{
			"schema":       ttsStatusSchema,
			"tool_version": "0.1.0.dev104",
			"observed_at":  "2026-12-02T14:00:00Z",
			"runtime": map[string]any{
				"running":  true,
				"state":    "standby",
				"base_url": sidecarSrv.URL,
				"key_file": sidecarKey,
			},
			"models": []any{},
		})

		speechLib := NewSpeech(SpeechOptions{
			Tool:         &sidecarFake.tool,
			Environment:  fakeSpeechEnv(),
			JobDirectory: filepath.Join(t.TempDir(), "speech-jobs"),
		})
		t.Cleanup(speechLib.Close)
		speechLib.Refresh(context.Background())

		ttsLib := NewTts(TtsOptions{
			Tool:         &sidecarFake.tool,
			Environment:  fakeSpeechEnv(),
			JobDirectory: filepath.Join(t.TempDir(), "tts-jobs"),
		})
		t.Cleanup(ttsLib.Close)
		ttsLib.Refresh(context.Background())

		sidecarCallsBefore := len(recordedCalls(sidecarFake))
		if !speechLib.PublishCachedIfFresh(context.Background()) {
			t.Fatal("expected SpeechLibrary.PublishCachedIfFresh == true with custom sidecar health_url")
		}
		if !ttsLib.PublishCachedIfFresh(context.Background()) {
			t.Fatal("expected TtsLibrary.PublishCachedIfFresh == true with custom sidecar health_url")
		}
		if got := recordedCalls(sidecarFake)[sidecarCallsBefore:]; len(got) != 0 {
			t.Fatalf("expected 0 Python calls on sidecar PublishCachedIfFresh, got %v", got)
		}
		if sidecarCustomHits.Load() != 2 || sidecarDefaultHits.Load() != 0 {
			t.Fatalf("expected both sidecars to probe custom health_url (custom=%d, default=%d)", sidecarCustomHits.Load(), sidecarDefaultHits.Load())
		}
	})

	t.Run("runtime_index_failed_without_error_code_falls_through_to_refresh", func(t *testing.T) {
		t.Run("health_check_failed_resets_via_unload_before_load", func(t *testing.T) {
			fake := newFakeTool(t)
			writeRuntimeIndex(t, fake.state, map[string]any{
				"schema": runtimeIndexSchemaV1,
				"models": []any{
					map[string]any{
						"id":       testModel,
						"state":    "failed",
						"pi_model": directPiModel,
					},
				},
			})
			failedRow := model(testModel, "failed")
			failedRow["error"] = map[string]any{"code": "HEALTH_CHECK_FAILED", "detail": "server dead"}
			fake.write("status.json", status(failedRow))
			fake.script("unload", fakeScript{
				Lines:       []fakeLine{{Line: resultLine(testModel)}},
				StatusAfter: statusJSON(model(testModel, "idle")),
			})
			fake.script("load", fakeScript{
				Lines:       []fakeLine{{Line: progressLine(testModel, "load", 0, 2)}, {Line: resultLine(testModel)}},
				StatusAfter: statusJSON(model(testModel, "loaded")),
			})

			library := newEnsureLibrary(t, fake, 0)
			if err := library.EnsureLoaded(context.Background(), testPiModel); err != nil {
				t.Fatalf("EnsureLoaded failed: %v", err)
			}
			if unloads := callsWithPrefix(fake, "unload "); len(unloads) != 1 {
				t.Fatalf("expected 1 unload reset after falling through to Refresh, got %v", unloads)
			}
			if loads := callsWithPrefix(fake, "load "); len(loads) != 1 {
				t.Fatalf("expected 1 load after unload reset, got %v", loads)
			}
		})

		t.Run("stopped_download_returns_model_not_downloaded", func(t *testing.T) {
			fake := newFakeTool(t)
			writeRuntimeIndex(t, fake.state, map[string]any{
				"schema": runtimeIndexSchemaV1,
				"models": []any{
					map[string]any{
						"id":       testModel,
						"state":    "failed",
						"pi_model": directPiModel,
					},
				},
			})
			failedRow := model(testModel, "failed")
			failedRow["error"] = map[string]any{"code": "DOWNLOAD_FAILED", "detail": "interrupted"}
			fake.write("status.json", status(failedRow))

			library := newEnsureLibrary(t, fake, 0)
			err := library.EnsureLoaded(context.Background(), testPiModel)
			if loadCodeOf(err) != CodeModelNotDownloaded {
				t.Fatalf("expected %s, got %v", CodeModelNotDownloaded, err)
			}
			if loads := callsWithPrefix(fake, "load "); len(loads) != 0 {
				t.Fatalf("expected 0 load calls for stopped download, got %v", loads)
			}
		})
	})

	t.Run("find_disk_model_by_pi_model_rejects_conflicting_non_empty_index_pi_model", func(t *testing.T) {
		stateDir := t.TempDir()
		const legacyPiModel = "localmodels-library/qwen3-4b:Q4_K_M"

		// Tier 1 has a different non-empty pi_model for testModel than Tier 2:
		// must reject rather than silently returning the conflicting Tier 1 record.
		writeRuntimeIndex(t, stateDir, map[string]any{
			"schema": runtimeIndexSchemaV1,
			"models": []any{
				map[string]any{
					"id":       testModel,
					"state":    "loaded",
					"pi_model": directPiModel,
					"base_url": "http://127.0.0.1:18080/v1",
				},
			},
		})
		writeDiskModelRecord(t, stateDir, sanitizeModelFilename(testModel)+".json",
			makeDiskModelRecord(testModel, "loaded", legacyPiModel, "http://127.0.0.1:18080/v1", "Qwen3-4B-Q4_K_M", ""))

		if _, rec, found := findDiskModelByPiModel(stateDir, legacyPiModel); found {
			t.Fatalf("expected conflicting non-empty Tier-1 pi_model to miss and fall through to Refresh, got %+v", rec)
		}

		// When Tier 1 omits pi_model on an idle entry, Tier 2 can resolve the ID
		// while preserving Tier 1's authoritative idle state.
		writeRuntimeIndex(t, stateDir, map[string]any{
			"schema": runtimeIndexSchemaV1,
			"models": []any{
				map[string]any{
					"id":    testModel,
					"state": "idle",
				},
			},
		})
		_, rec, found := findDiskModelByPiModel(stateDir, legacyPiModel)
		if !found || rec.ID != testModel || rec.State != "idle" || rec.PiModel != legacyPiModel {
			t.Fatalf("expected Tier-1 authoritative idle state with resolved pi_model, got found=%v rec=%+v", found, rec)
		}
	})

	t.Run("disk_invalid_state_fails_fast_without_spawning_python", func(t *testing.T) {
		for _, useIndex := range []bool{true, false} {
			name := "library_model_file"
			if useIndex {
				name = "runtime_index"
			}
			t.Run(name, func(t *testing.T) {
				fake := newFakeTool(t)
				if useIndex {
					writeRuntimeIndex(t, fake.tool.StateDirectory, map[string]any{
						"schema": runtimeIndexSchemaV1,
						"models": []any{
							map[string]any{
								"id":       testModel,
								"state":    "failed",
								"pi_model": testPiModel,
								"error":    map[string]any{"code": "INVALID_STATE"},
							},
						},
					})
				} else {
					rec := makeDiskModelRecord(testModel, "failed", testPiModel, "http://127.0.0.1:18080/v1", "Qwen3-4B-Q4_K_M", "")
					rec["error"] = map[string]any{"code": "INVALID_STATE", "detail": "retired"}
					writeDiskModelRecord(t, fake.tool.StateDirectory, sanitizeModelFilename(testModel)+".json", rec)
				}

				library := newEnsureLibrary(t, fake, 0)
				err := library.EnsureLoaded(context.Background(), testPiModel)
				if loadCodeOf(err) != "INVALID_STATE" {
					t.Fatalf("expected INVALID_STATE, got %v", err)
				}
				if calls := recordedCalls(fake); len(calls) != 0 {
					t.Fatalf("expected 0 Python calls for disk INVALID_STATE, got %v", calls)
				}
			})
		}
	})
}

func TestIsLoadedHealthyToleratesSlowHealthAndFastFailsOnConnRefused(t *testing.T) {
	const directPiModel = "localmodels-lib-qwen3-4b-q4-k-m/Qwen3-4B-Q4_K_M"

	t.Run("warm_and_cold_tolerate_slow_response_above_300ms", func(t *testing.T) {
		engine := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			select {
			case <-r.Context().Done():
				return
			case <-time.After(450 * time.Millisecond):
				w.WriteHeader(http.StatusOK)
			}
		}))
		t.Cleanup(engine.Close)

		fake := newFakeTool(t)
		writeDiskModelRecord(t, fake.state, sanitizeModelFilename(testModel)+".json",
			makeDiskModelRecord(testModel, "loaded", directPiModel, engine.URL+"/v1", "Qwen3-4B-Q4_K_M", ""))
		fake.write("status.json", status(loadedRowWithBaseURL(engine.URL+"/v1")))

		library := newEnsureLibrary(t, fake, 0)
		library.healthCheck = nil
		library.progressInterval = time.Hour

		// Cold cache: tolerates >300ms /health latency without spawning Python.
		if !library.IsLoadedHealthy(context.Background(), testPiModel) {
			t.Fatal("cold-cache IsLoadedHealthy = false for 450ms /health response, want true")
		}
		if calls := recordedCalls(fake); len(calls) != 0 {
			t.Fatalf("expected 0 Python calls on cold-cache IsLoadedHealthy, got %v", calls)
		}

		// Warm cache: also tolerates >300ms /health latency without spawning Python.
		library.Refresh(context.Background())
		if err := library.awaitSettled(context.Background()); err != nil {
			t.Fatal(err)
		}
		before := len(recordedCalls(fake))
		if !library.IsLoadedHealthy(context.Background(), testPiModel) {
			t.Fatal("warm-cache IsLoadedHealthy = false for 450ms /health response, want true")
		}
		if after := recordedCalls(fake)[before:]; len(after) != 0 {
			t.Fatalf("expected 0 Python calls on warm-cache IsLoadedHealthy, got %v", after)
		}
	})

	t.Run("retries_after_attempt_timeout_and_succeeds", func(t *testing.T) {
		var attempts atomic.Int32
		engine := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if attempts.Add(1) == 1 {
				select {
				case <-r.Context().Done():
				case <-time.After(2 * time.Second):
				}
				return
			}
			w.WriteHeader(http.StatusOK)
		}))
		t.Cleanup(engine.Close)

		fake := newFakeTool(t)
		writeDiskModelRecord(t, fake.state, sanitizeModelFilename(testModel)+".json",
			makeDiskModelRecord(testModel, "loaded", directPiModel, engine.URL+"/v1", "Qwen3-4B-Q4_K_M", ""))

		library := newEnsureLibrary(t, fake, 0)
		library.healthCheck = nil
		library.tolerantHealthAttemptTimeout = 120 * time.Millisecond
		library.tolerantHealthBackoff = 20 * time.Millisecond

		if !library.IsLoadedHealthy(context.Background(), testPiModel) {
			t.Fatal("expected IsLoadedHealthy == true after retrying timed-out first attempt")
		}
		if got := attempts.Load(); got != 2 {
			t.Fatalf("expected 2 /health attempts, got %d", got)
		}
	})

	t.Run("retries_after_transient_eof_and_succeeds", func(t *testing.T) {
		var attempts atomic.Int32
		engine := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if attempts.Add(1) == 1 {
				if hj, ok := w.(http.Hijacker); ok {
					conn, _, err := hj.Hijack()
					if err == nil {
						_ = conn.Close()
						return
					}
				}
			}
			w.WriteHeader(http.StatusOK)
		}))
		t.Cleanup(engine.Close)

		fake := newFakeTool(t)
		writeDiskModelRecord(t, fake.state, sanitizeModelFilename(testModel)+".json",
			makeDiskModelRecord(testModel, "loaded", directPiModel, engine.URL+"/v1", "Qwen3-4B-Q4_K_M", ""))

		library := newEnsureLibrary(t, fake, 0)
		library.healthCheck = nil
		library.tolerantHealthBackoff = 20 * time.Millisecond

		if !library.IsLoadedHealthy(context.Background(), testPiModel) {
			t.Fatal("expected IsLoadedHealthy == true after retrying transient EOF")
		}
		if got := attempts.Load(); got != 2 {
			t.Fatalf("expected 2 /health attempts after EOF, got %d", got)
		}
	})

	t.Run("fast_fails_immediately_on_connection_refused", func(t *testing.T) {
		closedEngine := startHealthServer(t)
		closedEngine.Close()

		fake := newFakeTool(t)
		writeDiskModelRecord(t, fake.state, sanitizeModelFilename(testModel)+".json",
			makeDiskModelRecord(testModel, "loaded", directPiModel, closedEngine.URL+"/v1", "Qwen3-4B-Q4_K_M", ""))
		fake.write("status.json", status(loadedRowWithBaseURL(closedEngine.URL+"/v1")))

		library := newEnsureLibrary(t, fake, 0)
		library.healthCheck = nil
		library.progressInterval = time.Hour
		// A large backoff makes any unintended retry on ECONNREFUSED immediately obvious.
		library.tolerantHealthBackoff = 5 * time.Second

		startCold := time.Now()
		if library.IsLoadedHealthy(context.Background(), testPiModel) {
			t.Fatal("cold-cache IsLoadedHealthy = true on closed port, want false")
		}
		if elapsed := time.Since(startCold); elapsed >= 3*time.Second {
			t.Fatalf("cold-cache ECONNREFUSED took %v, expected immediate fast-fail without retry backoff", elapsed)
		}

		library.Refresh(context.Background())
		if err := library.awaitSettled(context.Background()); err != nil {
			t.Fatal(err)
		}
		startWarm := time.Now()
		if library.IsLoadedHealthy(context.Background(), testPiModel) {
			t.Fatal("warm-cache IsLoadedHealthy = true on closed port, want false")
		}
		if elapsed := time.Since(startWarm); elapsed >= 3*time.Second {
			t.Fatalf("warm-cache ECONNREFUSED took %v, expected immediate fast-fail without retry backoff", elapsed)
		}
	})

	t.Run("fast_fails_immediately_on_non_200_status", func(t *testing.T) {
		var attempts atomic.Int32
		engine := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			attempts.Add(1)
			w.WriteHeader(http.StatusServiceUnavailable)
		}))
		t.Cleanup(engine.Close)

		fake := newFakeTool(t)
		writeDiskModelRecord(t, fake.state, sanitizeModelFilename(testModel)+".json",
			makeDiskModelRecord(testModel, "loaded", directPiModel, engine.URL+"/v1", "Qwen3-4B-Q4_K_M", ""))

		library := newEnsureLibrary(t, fake, 0)
		library.healthCheck = nil
		library.tolerantHealthBackoff = 5 * time.Second

		started := time.Now()
		if library.IsLoadedHealthy(context.Background(), testPiModel) {
			t.Fatal("IsLoadedHealthy = true for HTTP 503, want false")
		}
		if elapsed := time.Since(started); elapsed >= 2*time.Second {
			t.Fatalf("HTTP 503 took %v, expected immediate fast-fail", elapsed)
		}
		if got := attempts.Load(); got != 1 {
			t.Fatalf("expected 1 attempt on HTTP 503, got %d", got)
		}
	})

	t.Run("recognizes_posix_and_windows_connection_reset_errors", func(t *testing.T) {
		if !isConnectionReset(syscall.ECONNRESET) {
			t.Fatal("expected syscall.ECONNRESET to be recognized")
		}
		if !isConnectionReset(wsaeConnReset) {
			t.Fatal("expected Windows WSAECONNRESET (10054) to be recognized")
		}
		if isConnectionReset(syscall.ECONNREFUSED) {
			t.Fatal("syscall.ECONNREFUSED must not be classified as connection reset")
		}
	})
}
