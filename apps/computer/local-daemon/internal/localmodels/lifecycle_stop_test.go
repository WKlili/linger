package localmodels

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"testing"
	"time"

	wire "github.com/simplexai-labs/linger/contracts-go/runnergateway"
)

func writeFakeSidecarRuntime(t *testing.T, stateDir, subdir, baseURL, token string) {
	t.Helper()
	dir := filepath.Join(stateDir, subdir)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		t.Fatal(err)
	}
	keyPath := filepath.Join(dir, "api-key")
	if err := os.WriteFile(keyPath, []byte(token+"\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	rt, err := json.Marshal(map[string]any{
		"base_url": baseURL,
		"key_file": keyPath,
	})
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "runtime.json"), rt, 0o600); err != nil {
		t.Fatal(err)
	}
}

func startFakeSidecarServer(t *testing.T, subdir, expectedToken string) (*httptest.Server, *atomic.Int32) {
	t.Helper()
	var shutdownHits atomic.Int32
	var stopped atomic.Bool
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method == http.MethodGet && r.URL.Path == "/health" {
			if stopped.Load() {
				w.WriteHeader(http.StatusServiceUnavailable)
				return
			}
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write([]byte(`{"ok":true}`))
			return
		}
		if r.Method == http.MethodPost && r.URL.Path == "/v1/"+subdir+"/shutdown" {
			if r.Header.Get("Authorization") != "Bearer "+expectedToken {
				w.WriteHeader(http.StatusUnauthorized)
				return
			}
			shutdownHits.Add(1)
			stopped.Store(true)
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write([]byte(`{"ok":true,"state":"stopped"}`))
			return
		}
		w.WriteHeader(http.StatusNotFound)
	}))
	t.Cleanup(srv.Close)
	return srv, &shutdownHits
}

func TestStopAllDirectSidecarHTTPAndFullShutdown(t *testing.T) {
	fake := newFakeTool(t)
	speechSrv, speechHits := startFakeSidecarServer(t, "speech", "speech-secret-1")
	ttsSrv, ttsHits := startFakeSidecarServer(t, "tts", "tts-secret-2")
	writeFakeSidecarRuntime(t, fake.state, "speech", speechSrv.URL, "speech-secret-1")
	writeFakeSidecarRuntime(t, fake.state, "tts", ttsSrv.URL, "tts-secret-2")

	// Write a loaded LLM record on disk and a failed download record (must be skipped from resume-models.json).
	modelsDir := filepath.Join(fake.state, "library", "models")
	if err := os.MkdirAll(modelsDir, 0o700); err != nil {
		t.Fatal(err)
	}
	writeDiskModelJSON(t, modelsDir, "qwen3_4b_Q4_K_M.json", map[string]any{
		"schema":   "localmodels.library-model/v2",
		"id":       "qwen3-4b:Q4_K_M",
		"state":    "loaded",
		"pi_model": testPiModel,
		"plan": map[string]any{
			"endpoint": map[string]any{"base_url": "http://127.0.0.1:18100/v1", "model": "Qwen3-4B"},
		},
	})
	writeDiskModelJSON(t, modelsDir, "dl_failed.json", map[string]any{
		"schema": "localmodels.library-model/v2",
		"id":     "dl-failed:Q4_K_M",
		"state":  "failed",
		"error":  map[string]any{"code": "DOWNLOAD_FAILED"},
	})

	// Configure single-call `stack down --all --json` response.
	fake.write("stack-down-all.json", map[string]any{
		"schema": stackDownSchema,
		"scope":  "all",
		"ok":     true,
		"parts": []any{
			map[string]any{"name": "qwen3-4b:Q4_K_M", "task": "library", "action": "stopped", "detail": ""},
		},
		"notes": []any{},
		"subsystems": map[string]any{
			"stack":       map[string]any{"stopped": []any{}, "skipped": []any{}, "errors": []any{}},
			"library":     map[string]any{"stopped": []any{"qwen3-4b:Q4_K_M"}, "skipped": []any{"dl-failed:Q4_K_M"}, "errors": []any{}},
			"sidecars":    map[string]any{"stopped": []any{}, "skipped": []any{"speech", "tts"}, "errors": []any{}},
			"foundations": map[string]any{"stopped": []any{}, "skipped": []any{}, "errors": []any{}},
		},
		"runtime_index_refreshed": true,
	})

	var publishedMu sync.Mutex
	var published []wire.LocalModelsSnapshot
	var runtimeChanged atomic.Int32
	lib := New(Options{
		Tool:         &fake.tool,
		Environment:  map[string]string{"LOCALMODELS_FAKE_TOOL": "1"},
		JobDirectory: filepath.Join(t.TempDir(), "jobs"),
		Publish: func(s wire.LocalModelsSnapshot) {
			publishedMu.Lock()
			published = append(published, s)
			publishedMu.Unlock()
		},
		RuntimeChanged: func() { runtimeChanged.Add(1) },
	})
	defer lib.Close()
	lib.mu.Lock()
	lib.current = &wire.LocalModelsSnapshot{
		Available: true,
		Models: []wire.LocalModel{
			{ID: "qwen3-4b:Q4_K_M", State: "loaded", PiModel: testPiModel, Endpoint: &wire.LocalModelEndpoint{BaseURL: "http://127.0.0.1:18100/v1"}},
		},
	}
	lib.mu.Unlock()

	speech := NewSpeech(SpeechOptions{Tool: &fake.tool, Environment: map[string]string{"LOCALMODELS_FAKE_TOOL": "1"}})
	defer speech.Close()
	speech.mu.Lock()
	speech.sidecarBaseURL = speechSrv.URL
	speech.current = &wire.LocalSpeechSnapshot{
		Available: true,
		Runtime:   &wire.LocalSpeechRuntime{Running: true, State: "loaded", ActiveModel: "sensevoice-small"},
		Models:    []wire.LocalSpeechModel{{ID: "sensevoice-small", State: "loaded"}},
	}
	speech.mu.Unlock()

	tts := NewTts(TtsOptions{Tool: &fake.tool, Environment: map[string]string{"LOCALMODELS_FAKE_TOOL": "1"}})
	defer tts.Close()
	tts.mu.Lock()
	tts.sidecarBaseURL = ttsSrv.URL
	tts.current = &wire.LocalTtsSnapshot{
		Available: true,
		Runtime:   &wire.LocalTtsRuntime{Running: true, State: "loaded", ActiveModel: "kokoro-82m"},
		Models:    []wire.LocalTtsModel{{ID: "kokoro-82m", State: "loaded"}},
	}
	tts.mu.Unlock()

	res, err := lib.StopAll(context.Background(), StopOptions{
		Timeout: 10 * time.Second,
		Speech:  speech,
		Tts:     tts,
	})
	if err != nil {
		t.Fatalf("StopAll error: %v", err)
	}
	if !res.OK || !res.UsedFullShutdown {
		t.Fatalf("StopAll result = %+v, want OK=true UsedFullShutdown=true", res)
	}
	if speechHits.Load() != 1 || ttsHits.Load() != 1 {
		t.Fatalf("direct HTTP shutdown hits speech=%d tts=%d, want 1 and 1", speechHits.Load(), ttsHits.Load())
	}
	if !slices.Equal(res.UnloadedModels, []string{"qwen3-4b:Q4_K_M"}) {
		t.Fatalf("UnloadedModels = %v", res.UnloadedModels)
	}
	if !slices.Contains(res.StoppedSidecars, "speech") || !slices.Contains(res.StoppedSidecars, "tts") {
		t.Fatalf("StoppedSidecars = %v", res.StoppedSidecars)
	}

	// Verify resume-models.json persisted loaded model and excluded stopped download.
	resumeModels, ok := ReadResumeLocalModels(fake.state)
	if !ok || !slices.Equal(resumeModels, []string{"qwen3-4b:Q4_K_M"}) {
		t.Fatalf("resume-models.json = (%v, %v), want ([qwen3-4b:Q4_K_M], true)", resumeModels, ok)
	}

	// Verify in-memory snapshots cleared cleanly (no stale loaded state).
	if snap := lib.Snapshot(); snap == nil || snap.Models[0].State != "idle" || snap.Models[0].Endpoint != nil {
		t.Fatalf("Library snapshot not cleared: %+v", snap)
	}
	if runtimeChanged.Load() == 0 {
		t.Fatal("expected RuntimeChanged callback after unloading loaded model")
	}
	speech.mu.Lock()
	if speech.sidecarBaseURL != "" || speech.current.Runtime.Running || speech.current.Runtime.State != "stopped" || speech.current.Models[0].State != "idle" {
		t.Fatalf("SpeechLibrary state not cleared: base=%q rt=%+v models=%+v", speech.sidecarBaseURL, speech.current.Runtime, speech.current.Models)
	}
	speech.mu.Unlock()
	tts.mu.Lock()
	if tts.sidecarBaseURL != "" || tts.current.Runtime.Running || tts.current.Runtime.State != "stopped" || tts.current.Models[0].State != "idle" {
		t.Fatalf("TtsLibrary state not cleared: base=%q rt=%+v models=%+v", tts.sidecarBaseURL, tts.current.Runtime, tts.current.Models)
	}
	tts.mu.Unlock()
}

func TestStopAllLegacyDev106FallbackWithPartialFailureIsolation(t *testing.T) {
	fake := newFakeTool(t)
	// Pin kit version <= dev106 on disk via tool.json so we go straight to fallback
	// (zero wasted --all forks!).
	if err := os.WriteFile(filepath.Join(fake.tool.ModuleDirectory, "tool.json"), []byte(`{"version":"0.1.0.dev106"}`), 0o600); err != nil {
		t.Fatal(err)
	}

	// Set up library status with:
	// - model-a: loading (cancelled -> becomes idle)
	// - model-b: loaded (unload fails -> error isolated)
	// - model-c: loaded (unload succeeds)
	// - model-dl: failed with DOWNLOAD_FAILED (skipped from both unload & resume)
	// - model-retired: failed with INVALID_STATE (skipped from both unload & resume)
	fake.write("status.json", status(
		model("model-a:Q4_K_M", "loading"),
		model("model-b:Q4_K_M", "loaded"),
		model("model-c:Q4_K_M", "loaded"),
		map[string]any{"id": "model-dl:Q4_K_M", "state": "failed", "error": map[string]any{"code": "DOWNLOAD_FAILED"}},
		map[string]any{"id": "model-retired:Q4_K_M", "state": "failed", "error": map[string]any{"code": "INVALID_STATE"}},
	))
	afterCancel, _ := json.Marshal(status(
		model("model-a:Q4_K_M", "idle"),
		model("model-b:Q4_K_M", "loaded"),
		model("model-c:Q4_K_M", "loaded"),
		map[string]any{"id": "model-dl:Q4_K_M", "state": "failed", "error": map[string]any{"code": "DOWNLOAD_FAILED"}},
		map[string]any{"id": "model-retired:Q4_K_M", "state": "failed", "error": map[string]any{"code": "INVALID_STATE"}},
	))
	fake.script("cancel", fakeScript{
		Lines:       []fakeLine{{Line: json.RawMessage(`{"schema":"localmodels.library-event/v1","event":"result","ok":true}`)}},
		StatusAfter: afterCancel,
	})
	fake.write("unload-"+sanitizeModelFilename("model-b:Q4_K_M")+".json", fakeScript{
		Lines: []fakeLine{{Line: json.RawMessage(`{"code":"ENGINE_STOP_FAILED","error":"process busy"}`)}},
		Exit:  1,
	})
	fake.write("unload-"+sanitizeModelFilename("model-c:Q4_K_M")+".json", fakeScript{
		Lines: []fakeLine{{Line: json.RawMessage(`{"schema":"localmodels.library-event/v1","event":"result","ok":true}`)}},
		Exit:  0,
	})

	// Set up speech + tts state dirs WITHOUT live HTTP servers so CLI fallback runs.
	if err := os.MkdirAll(filepath.Join(fake.state, "speech"), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(fake.state, "tts"), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(fake.state, "tts", "server.pid"), []byte("99999"), 0o600); err != nil {
		t.Fatal(err)
	}
	fake.write("speech-status.json", map[string]any{
		"models":  []any{map[string]any{"id": "sensevoice-small", "state": "loaded"}},
		"runtime": map[string]any{"running": true},
	})
	fake.write("tts-status.json", map[string]any{
		"models":  []any{map[string]any{"id": "kokoro-82m", "state": "loading"}},
		"runtime": map[string]any{"running": true},
	})

	// Legacy stack run file triggers `stack down --json` at the end.
	if err := os.MkdirAll(filepath.Join(fake.state, "stacks"), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(fake.state, "stacks", "legacy.run.json"), []byte(`{}`), 0o600); err != nil {
		t.Fatal(err)
	}

	res, err := StopAllOffline(context.Background(), &fake.tool, map[string]string{"LOCALMODELS_FAKE_TOOL": "1"}, StopOptions{
		Timeout:          20 * time.Second,
		CancelPollEvery:  20 * time.Millisecond,
		CancelWaitMax:    2 * time.Second,
		StackDownReserve: 2 * time.Second,
	})
	if err != nil {
		t.Fatalf("StopAllOffline error: %v", err)
	}
	if res.UsedFullShutdown {
		t.Fatalf("expected legacy dev106 fallback without --all, got UsedFullShutdown=true")
	}
	if res.OK {
		t.Fatalf("expected OK=false due to model-b unload failure, got %+v", res)
	}
	// Partial failure isolation: model-c still unloaded, speech and tts still stopped.
	if !slices.Contains(res.CancelledModels, "model-a:Q4_K_M") {
		t.Fatalf("expected model-a cancelled, got %+v", res)
	}
	if !slices.Contains(res.UnloadedModels, "model-c:Q4_K_M") {
		t.Fatalf("expected model-c unloaded despite model-b failure, got %+v", res)
	}
	if !slices.Contains(res.StoppedSidecars, "speech") || !slices.Contains(res.StoppedSidecars, "tts") {
		t.Fatalf("expected speech and tts stopped, got %+v", res.StoppedSidecars)
	}
	if len(res.Errors) != 1 || !strings.Contains(res.Errors[0], "model-b:Q4_K_M") || !strings.Contains(res.Errors[0], "ENGINE_STOP_FAILED") {
		t.Fatalf("Errors = %v", res.Errors)
	}

	// Verify resume-models.json kept active/loading models and skipped DOWNLOAD_FAILED and INVALID_STATE.
	resumeModels, ok := ReadResumeLocalModels(fake.state)
	if !ok {
		t.Fatal("expected resume-models.json to be written")
	}
	wantResume := []string{"model-a:Q4_K_M", "model-b:Q4_K_M", "model-c:Q4_K_M"}
	if !slices.Equal(resumeModels, wantResume) {
		t.Fatalf("resume-models.json = %v, want %v", resumeModels, wantResume)
	}

	// Verify no `--all` was called and legacy `stack down --json` ran.
	calls := fake.calls()
	joined := strings.Join(calls, "\n")
	if strings.Contains(joined, "--all") {
		t.Fatalf("unexpected --all fork on dev106 kit:\n%s", joined)
	}
	if !strings.Contains(joined, "stack down --json") {
		t.Fatalf("expected legacy stack down --json call:\n%s", joined)
	}
	if !strings.Contains(joined, "tts cancel kokoro-82m") || !strings.Contains(joined, "tts stop") {
		t.Fatalf("expected tts cancel and stop calls:\n%s", joined)
	}
}

func TestStopAllUnknownFlagFallsBackAutomatically(t *testing.T) {
	fake := newFakeTool(t)
	// No tool.json version -> tries stack down --all -> gets exit 2 unrecognized flag
	// -> tries library unload --all -> gets exit 2 unrecognized flag -> falls back to legacy status/unload.
	fake.write("status.json", status(model("qwen3-4b:Q4_K_M", "loaded")))
	fake.script("unload", fakeScript{
		Lines: []fakeLine{{Line: json.RawMessage(`{"schema":"localmodels.library-event/v1","event":"result","ok":true}`)}},
	})

	res, err := StopAllOffline(context.Background(), &fake.tool, map[string]string{"LOCALMODELS_FAKE_TOOL": "1"}, StopOptions{
		Timeout: 10 * time.Second,
	})
	if err != nil {
		t.Fatalf("StopAllOffline error: %v", err)
	}
	if !res.OK || res.UsedFullShutdown {
		t.Fatalf("expected OK=true UsedFullShutdown=false after unknown-flag fallback, got %+v", res)
	}
	if !slices.Equal(res.UnloadedModels, []string{"qwen3-4b:Q4_K_M"}) {
		t.Fatalf("UnloadedModels = %v", res.UnloadedModels)
	}
}

func TestStopAllStackDownBudgetReservation(t *testing.T) {
	fake := newFakeTool(t)
	if err := os.WriteFile(filepath.Join(fake.tool.ModuleDirectory, "tool.json"), []byte(`{"version":"0.1.0.dev106"}`), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(fake.state, "stacks"), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(fake.state, "stacks", "legacy.run.json"), []byte(`{}`), 0o600); err != nil {
		t.Fatal(err)
	}
	fake.write("status.json", status(model("qwen3-4b:Q4_K_M", "loaded")))

	// Total budget 2s with 1.8s reserved for stack down -> remaining pre-step budget
	// is 0.2s < minStepBudget, so library status is skipped and stack down still runs.
	res, err := StopAllOffline(context.Background(), &fake.tool, map[string]string{"LOCALMODELS_FAKE_TOOL": "1"}, StopOptions{
		Timeout:          2 * time.Second,
		StackDownReserve: 1800 * time.Millisecond,
	})
	if err != nil {
		t.Fatalf("StopAllOffline error: %v", err)
	}
	if res.OK || len(res.Errors) == 0 || !strings.Contains(res.Errors[0], "reserve budget for stack down") {
		t.Fatalf("expected stack-down budget reservation skip error, got %+v", res)
	}
	calls := strings.Join(fake.calls(), "\n")
	if !strings.Contains(calls, "stack down --json") {
		t.Fatalf("expected stack down --json to still execute within reserved budget:\n%s", calls)
	}
}

func TestStopAllPreservesPendingResumeListAcrossChainedIdleStop(t *testing.T) {
	fake := newFakeTool(t)
	if err := os.WriteFile(filepath.Join(fake.tool.ModuleDirectory, "tool.json"), []byte(`{"version":"0.1.0.dev106"}`), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := WriteResumeLocalModels(fake.state, []string{"qwen3-4b:Q4_K_M"}); err != nil {
		t.Fatal(err)
	}
	// Chained stop (e.g. setup --stop after quit) sees models already idle.
	fake.write("status.json", status(model("qwen3-4b:Q4_K_M", "idle")))

	res, err := StopAllOffline(context.Background(), &fake.tool, map[string]string{"LOCALMODELS_FAKE_TOOL": "1"}, StopOptions{
		Timeout: 10 * time.Second,
	})
	if err != nil {
		t.Fatalf("StopAllOffline error: %v", err)
	}
	if !res.OK {
		t.Fatalf("StopAllOffline failed: %+v", res)
	}
	got, ok := ReadResumeLocalModels(fake.state)
	if !ok || !slices.Equal(got, []string{"qwen3-4b:Q4_K_M"}) {
		t.Fatalf("chained idle stop wiped pending resume-models.json: got (%v, %v)", got, ok)
	}
}

func TestIsConnectionRefused(t *testing.T) {
	if !isConnectionRefused(fmt.Errorf("dial tcp 127.0.0.1:1: %w", syscall.ECONNREFUSED)) {
		t.Fatal("expected syscall.ECONNREFUSED to be recognized")
	}
	if !isConnectionRefused(fmt.Errorf("dial tcp 127.0.0.1:1: %w", wsaeConnRefused)) {
		t.Fatal("expected Windows WSAECONNREFUSED (10061) to be recognized")
	}
	if isConnectionRefused(errors.New("connection refused")) {
		t.Fatal("must not classify arbitrary error prose as connection refused")
	}
}

func TestResetStateAfterStopSerializesPublishesAndResetsSidecars(t *testing.T) {
	fake := newFakeTool(t)
	var (
		llmMu      sync.Mutex
		llmSnaps   []wire.LocalModelsSnapshot
		speechMu   sync.Mutex
		speechSnap *wire.LocalSpeechSnapshot
		ttsMu      sync.Mutex
		ttsSnap    *wire.LocalTtsSnapshot
		changed    atomic.Int32
	)
	lib := New(Options{
		Tool:        &fake.tool,
		Environment: map[string]string{"LOCALMODELS_FAKE_TOOL": "1"},
		Publish: func(snap wire.LocalModelsSnapshot) {
			llmMu.Lock()
			llmSnaps = append(llmSnaps, snap)
			llmMu.Unlock()
		},
		RuntimeChanged: func() {
			changed.Add(1)
		},
	})
	t.Cleanup(lib.Close)

	speech := NewSpeech(SpeechOptions{
		Tool:        &fake.tool,
		Environment: map[string]string{"LOCALMODELS_FAKE_TOOL": "1"},
		Publish: func(snap wire.LocalSpeechSnapshot) {
			speechMu.Lock()
			copied := cloneJSON(snap)
			speechSnap = &copied
			speechMu.Unlock()
		},
	})
	t.Cleanup(speech.Close)

	tts := NewTts(TtsOptions{
		Tool:        &fake.tool,
		Environment: map[string]string{"LOCALMODELS_FAKE_TOOL": "1"},
		Publish: func(snap wire.LocalTtsSnapshot) {
			ttsMu.Lock()
			copied := cloneJSON(snap)
			ttsSnap = &copied
			ttsMu.Unlock()
		},
	})
	t.Cleanup(tts.Close)

	lib.mu.Lock()
	lib.current = &wire.LocalModelsSnapshot{
		Models: []wire.LocalModel{{ID: testModel, State: "loaded"}},
	}
	lib.progressTimer = time.AfterFunc(time.Hour, func() {})
	lib.mu.Unlock()

	speech.mu.Lock()
	speech.current = &wire.LocalSpeechSnapshot{
		Available: true,
		Runtime:   &wire.LocalSpeechRuntime{Running: true, State: "running"},
		Models:    []wire.LocalSpeechModel{{ID: "whisper-small", State: "loading", Download: &wire.LocalSpeechDownloadProgress{Step: "downloading"}}},
	}
	speech.mu.Unlock()

	tts.mu.Lock()
	tts.current = &wire.LocalTtsSnapshot{
		Available: true,
		Runtime:   &wire.LocalTtsRuntime{Running: true, State: "running"},
		Models:    []wire.LocalTtsModel{{ID: "kokoro", State: "loaded"}},
	}
	tts.mu.Unlock()

	var wg sync.WaitGroup
	wg.Add(2)
	go func() {
		defer wg.Done()
		resetInMemoryAfterStop(lib, speech, tts, fake.state)
	}()
	go func() {
		defer wg.Done()
		lib.Close()
		speech.Close()
		tts.Close()
	}()
	wg.Wait()

	// Also verify deterministic state transition without concurrent Close.
	speech2 := NewSpeech(SpeechOptions{
		Tool:        &fake.tool,
		Environment: map[string]string{"LOCALMODELS_FAKE_TOOL": "1"},
		Publish: func(snap wire.LocalSpeechSnapshot) {
			speechMu.Lock()
			copied := cloneJSON(snap)
			speechSnap = &copied
			speechMu.Unlock()
		},
	})
	t.Cleanup(speech2.Close)
	speech2.mu.Lock()
	speech2.current = &wire.LocalSpeechSnapshot{
		Available: true,
		Runtime:   &wire.LocalSpeechRuntime{Running: true, State: "running"},
		Models:    []wire.LocalSpeechModel{{ID: "whisper-small", State: "loading", Active: true, Download: &wire.LocalSpeechDownloadProgress{Step: "downloading"}}},
	}
	beforeSpeechCommits := speech2.publisher.commits
	beforeSpeechSeq := speech2.mutationSeq
	speech2.mu.Unlock()

	tts2 := NewTts(TtsOptions{
		Tool:        &fake.tool,
		Environment: map[string]string{"LOCALMODELS_FAKE_TOOL": "1"},
		Publish: func(snap wire.LocalTtsSnapshot) {
			ttsMu.Lock()
			copied := cloneJSON(snap)
			ttsSnap = &copied
			ttsMu.Unlock()
		},
	})
	t.Cleanup(tts2.Close)
	tts2.mu.Lock()
	tts2.current = &wire.LocalTtsSnapshot{
		Available: true,
		Runtime:   &wire.LocalTtsRuntime{Running: true, State: "running"},
		Models:    []wire.LocalTtsModel{{ID: "kokoro", State: "loaded"}},
	}
	beforeTtsCommits := tts2.publisher.commits
	tts2.mu.Unlock()

	resetInMemoryAfterStop(nil, speech2, tts2, "")

	speech2.mu.Lock()
	if speech2.publisher.commits != beforeSpeechCommits+1 {
		t.Fatalf("speech publisher commits = %d, want %d", speech2.publisher.commits, beforeSpeechCommits+1)
	}
	if speech2.mutationSeq <= beforeSpeechSeq {
		t.Fatalf("speech mutationSeq = %d, want > %d", speech2.mutationSeq, beforeSpeechSeq)
	}
	speech2.mu.Unlock()
	tts2.mu.Lock()
	if tts2.publisher.commits != beforeTtsCommits+1 {
		t.Fatalf("tts publisher commits = %d, want %d", tts2.publisher.commits, beforeTtsCommits+1)
	}
	tts2.mu.Unlock()

	speechMu.Lock()
	if speechSnap == nil || speechSnap.Runtime == nil || speechSnap.Runtime.Running || speechSnap.Runtime.State != "stopped" || speechSnap.Models[0].State != "idle" || speechSnap.Models[0].Active || speechSnap.Models[0].Download != nil {
		t.Fatalf("unexpected speech snapshot after reset: %+v", speechSnap)
	}
	speechMu.Unlock()
	ttsMu.Lock()
	if ttsSnap == nil || ttsSnap.Runtime == nil || ttsSnap.Runtime.Running || ttsSnap.Runtime.State != "stopped" || ttsSnap.Models[0].State != "idle" {
		t.Fatalf("unexpected tts snapshot after reset: %+v", ttsSnap)
	}
	ttsMu.Unlock()
}

func TestStopAllLegacyBifrostEnvStrippingAndTeardown(t *testing.T) {
	t.Run("full_shutdown_injects_local_bifrost_dir_and_strips_inherited_env", func(t *testing.T) {
		fake := newFakeTool(t)
		runtimeDir := filepath.Dir(fake.state)
		bifrostDir := filepath.Join(runtimeDir, "bifrost")
		if err := os.MkdirAll(bifrostDir, 0o700); err != nil {
			t.Fatal(err)
		}
		fake.write("stack-down-all.json", map[string]any{
			"schema": stackDownSchema,
			"scope":  "all",
			"ok":     true,
			"parts":  []any{},
			"notes":  []any{},
			"subsystems": map[string]any{
				"stack":       map[string]any{"stopped": []any{}, "skipped": []any{}, "errors": []any{}},
				"library":     map[string]any{"stopped": []any{}, "skipped": []any{}, "errors": []any{}},
				"sidecars":    map[string]any{"stopped": []any{}, "skipped": []any{}, "errors": []any{}},
				"foundations": map[string]any{"stopped": []any{}, "skipped": []any{}, "errors": []any{}},
			},
		})
		res, err := StopAllOffline(context.Background(), &fake.tool, map[string]string{
			"LOCALMODELS_FAKE_TOOL":    "1",
			"LOCALMODELS_BIFROST_DIR":  "/inherited/other/bifrost",
			"LOCALMODELS_BIFROST_ADDR": "http://127.0.0.1:9999",
		}, StopOptions{Timeout: 10 * time.Second})
		if err != nil || !res.OK {
			t.Fatalf("StopAllOffline = (%+v, %v)", res, err)
		}
		rawCalls, err := os.ReadFile(filepath.Join(fake.state, "calls.log"))
		if err != nil {
			t.Fatalf("read calls.log: %v", err)
		}
		calls := string(rawCalls)
		wantEnv := "LOCALMODELS_BIFROST_DIR=" + bifrostDir + "|LOCALMODELS_BIFROST_ADDR="
		if !strings.Contains(calls, wantEnv) {
			t.Fatalf("expected stack down --all to receive local LOCALMODELS_BIFROST_DIR and empty LOCALMODELS_BIFROST_ADDR, got:\n%s", calls)
		}
		if strings.Contains(calls, "/inherited/other/bifrost") || strings.Contains(calls, "127.0.0.1:9999") {
			t.Fatalf("inherited bifrost env leaked into subprocess:\n%s", calls)
		}
	})

	t.Run("legacy_kit_runs_stack_down_when_bifrost_dir_or_owned_json_present", func(t *testing.T) {
		fake := newFakeTool(t)
		if err := os.WriteFile(filepath.Join(fake.tool.ModuleDirectory, "tool.json"), []byte(`{"version":"0.1.0.dev106"}`), 0o600); err != nil {
			t.Fatal(err)
		}
		runtimeDir := filepath.Dir(fake.state)
		bifrostDir := filepath.Join(runtimeDir, "bifrost")
		if err := os.MkdirAll(bifrostDir, 0o700); err != nil {
			t.Fatal(err)
		}
		fake.write("status.json", status(model(testModel, "idle")))

		res, err := StopAllOffline(context.Background(), &fake.tool, map[string]string{
			"LOCALMODELS_FAKE_TOOL":    "1",
			"LOCALMODELS_BIFROST_DIR":  "/inherited/bifrost",
			"LOCALMODELS_BIFROST_ADDR": "http://127.0.0.1:9999",
		}, StopOptions{Timeout: 10 * time.Second})
		if err != nil || !res.OK {
			t.Fatalf("StopAllOffline = (%+v, %v)", res, err)
		}
		rawCalls, err := os.ReadFile(filepath.Join(fake.state, "calls.log"))
		if err != nil {
			t.Fatalf("read calls.log: %v", err)
		}
		calls := string(rawCalls)
		if !strings.Contains(calls, "stack down --json|LOCALMODELS_BIFROST_DIR="+bifrostDir+"|LOCALMODELS_BIFROST_ADDR=") {
			t.Fatalf("expected legacy stack down --json with LOCALMODELS_BIFROST_DIR=%s, got:\n%s", bifrostDir, calls)
		}

		// Also verify owned.json gateway.bifrost triggers hasLegacyStackRuns even without bifrost dir.
		fakeOwned := newFakeTool(t)
		toolsDir := ToolsDirectory(fakeOwned.state)
		if err := os.MkdirAll(toolsDir, 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(toolsDir, "owned.json"), []byte(`{"gateway":{"bifrost":{"app_dir":"/opt/bifrost"}}}`), 0o600); err != nil {
			t.Fatal(err)
		}
		if !hasLegacyStackRuns(fakeOwned.state) {
			t.Fatal("expected hasLegacyStackRuns to detect tools/owned.json gateway.bifrost")
		}
	})
}

func TestStopAllSkipsPythonOnUntouchedHome(t *testing.T) {
	fake := newFakeTool(t)
	untouchedHome := t.TempDir()
	untouchedState := filepath.Join(untouchedHome, "runtime", "localmodels", "state")
	tool := fake.tool
	tool.StateDirectory = untouchedState
	tool.BaseDirectory = filepath.Join(untouchedHome, "runtime", "localmodels", "models")

	res, err := StopAllOffline(context.Background(), &tool, map[string]string{
		"LOCALMODELS_FAKE_TOOL": "1",
	}, StopOptions{
		Timeout:        5 * time.Second,
		StateDirectory: untouchedState,
	})
	if err != nil || !res.OK {
		t.Fatalf("StopAllOffline(untouchedHome) = (%+v, %v)", res, err)
	}
	if _, statErr := os.Stat(filepath.Join(untouchedHome, "runtime", "localmodels")); !os.IsNotExist(statErr) {
		t.Fatalf("expected untouched home runtime/localmodels not to be created, statErr=%v", statErr)
	}
	if rawCalls, readErr := os.ReadFile(filepath.Join(fake.state, "calls.log")); readErr == nil && len(rawCalls) > 0 {
		t.Fatalf("expected zero Python calls on untouched home, got:\n%s", string(rawCalls))
	}
}

func writeDiskModelJSON(t *testing.T, dir, name string, doc map[string]any) {
	t.Helper()
	encoded, err := json.Marshal(doc)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, name), encoded, 0o600); err != nil {
		t.Fatal(err)
	}
}

func TestAcquireOfflineLifecycleLockChild(t *testing.T) {
	dir := os.Getenv("LINGER_LOCALMODELS_LIFECYCLE_LOCK_CHILD")
	if dir == "" {
		return
	}
	unlock, err := AcquireOfflineLifecycleLock(context.Background(), dir)
	if err != nil {
		fmt.Fprintf(os.Stderr, "acquire lock: %v\n", err)
		os.Exit(2)
	}
	defer unlock()
	_, _ = fmt.Fprintln(os.Stdout, "locked")
	_, _ = io.Copy(io.Discard, os.Stdin)
	os.Exit(0)
}

func TestAcquireOfflineLifecycleLockReleasesOnHardKill(t *testing.T) {
	stateDir := t.TempDir()
	binary, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	childCtx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()
	child := exec.CommandContext(childCtx, binary, "-test.run=^TestAcquireOfflineLifecycleLockChild$")
	child.Env = append(os.Environ(), "LINGER_LOCALMODELS_LIFECYCLE_LOCK_CHILD="+stateDir)
	stdin, err := child.StdinPipe()
	if err != nil {
		t.Fatal(err)
	}
	stdout, err := child.StdoutPipe()
	if err != nil {
		t.Fatal(err)
	}
	if err := child.Start(); err != nil {
		t.Fatal(err)
	}
	defer func() {
		_ = stdin.Close()
		_ = child.Process.Kill()
		_ = child.Wait()
	}()

	ready := bufio.NewScanner(stdout)
	if !ready.Scan() || ready.Text() != "locked" {
		t.Fatalf("child did not report locked (text=%q, err=%v)", ready.Text(), ready.Err())
	}

	// Competing acquire must block and time out while the child holds the lock.
	busyCtx, busyCancel := context.WithTimeout(context.Background(), 200*time.Millisecond)
	defer busyCancel()
	if unlock, lockErr := AcquireOfflineLifecycleLock(busyCtx, stateDir); !errors.Is(lockErr, context.DeadlineExceeded) {
		if unlock != nil {
			unlock()
		}
		t.Fatalf("competing AcquireOfflineLifecycleLock error = %v, want DeadlineExceeded", lockErr)
	}

	// Hard-kill the child so its deferred unlock never runs; the OS must
	// release the kernel-managed lock immediately.
	if err := child.Process.Kill(); err != nil {
		t.Fatal(err)
	}
	_ = child.Wait()

	reacquireCtx, reacquireCancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer reacquireCancel()
	unlock, lockErr := AcquireOfflineLifecycleLock(reacquireCtx, stateDir)
	if lockErr != nil {
		t.Fatalf("AcquireOfflineLifecycleLock after hard kill failed: %v", lockErr)
	}
	unlock()
}

func TestStopAllCancelsAndFencesPreLaunchStartLoad(t *testing.T) {
	t.Run("act_load_preempted_during_reset_unload", func(t *testing.T) {
		fake := newFakeTool(t)
		failedRow := model(testModel, "failed")
		failedRow["error"] = map[string]any{"code": "HEALTH_CHECK_FAILED", "detail": "engine unresponsive"}
		fake.write("status.json", status(failedRow))
		fake.write("unload.json", fakeScript{
			Lines: []fakeLine{
				{WaitFile: "unload-gate", Line: json.RawMessage(`{"schema":"localmodels.library-event/v1","event":"result","ok":true}`)},
			},
		})
		fake.write("load.json", fakeScript{
			Lines: []fakeLine{
				{Line: json.RawMessage(`{"schema":"localmodels.library-event/v1","event":"result","ok":true,"model":"` + testModel + `"}`)},
			},
			StatusAfter: statusJSON(model(testModel, "loaded")),
		})
		fake.write("stack-down-all.json", map[string]any{
			"schema": stackDownSchema,
			"scope":  "all",
			"ok":     true,
			"parts":  []any{},
			"notes":  []any{},
			"subsystems": map[string]any{
				"stack":       map[string]any{"stopped": []any{}, "skipped": []any{}, "errors": []any{}},
				"library":     map[string]any{"stopped": []any{testModel}, "skipped": []any{}, "errors": []any{}},
				"sidecars":    map[string]any{"stopped": []any{}, "skipped": []any{}, "errors": []any{}},
				"foundations": map[string]any{"stopped": []any{}, "skipped": []any{}, "errors": []any{}},
			},
		})
		gatePath := filepath.Join(fake.state, "unload-gate")
		if err := os.WriteFile(gatePath, []byte("1"), 0o600); err != nil {
			t.Fatal(err)
		}

		lib := newLibrary(t, fake, &recorder{}, time.Second)
		lib.Refresh(context.Background())

		type actOutcome struct {
			refusal  *wire.LocalModelActionRefusal
			answered bool
		}
		actDone := make(chan actOutcome, 1)
		go func() {
			refusal, answered := lib.Act(context.Background(), Action{Name: ActionLoad, Model: testModel}, soon())
			actDone <- actOutcome{refusal: refusal, answered: answered}
		}()

		waitFor(t, "startLoad entered reset-unload", func() bool {
			for _, call := range fake.calls() {
				if strings.HasPrefix(call, "unload "+testModel+" ") {
					return true
				}
			}
			return false
		})

		// StopAll runs while lib.ctx is still live (Desktop Quit calls
		// POST /localmodels/stop before Close). It must cancel the gated
		// reset-unload, drain startLoad, and succeed without spawning load.
		res, err := lib.StopAll(context.Background(), StopOptions{Timeout: 5 * time.Second})
		if err != nil || !res.OK {
			t.Fatalf("StopAll = (%+v, %v), want OK", res, err)
		}

		select {
		case out := <-actDone:
			if !out.answered || out.refusal == nil || out.refusal.Code != CodeToolFailed {
				t.Fatalf("preempted Act(ActionLoad) = (%+v, %v), want TOOL_FAILED refusal", out.refusal, out.answered)
			}
		case <-time.After(3 * time.Second):
			t.Fatal("timed out waiting for preempted Act(ActionLoad) to finish")
		}

		_ = os.Remove(gatePath)
		time.Sleep(150 * time.Millisecond)

		for _, call := range fake.calls() {
			if strings.HasPrefix(call, "load "+testModel+" ") {
				t.Fatalf("preempted startLoad spawned detached load after StopAll: %v", fake.calls())
			}
		}

		// Subsequent loads after StopAll completes must work cleanly on the
		// rotated launch generation.
		fake.write("status.json", status(model(testModel, "idle")))
		lib.Refresh(context.Background())
		refusal, answered := lib.Act(context.Background(), Action{Name: ActionLoad, Model: testModel}, soon())
		if !answered || refusal != nil {
			t.Fatalf("post-StopAll Act(ActionLoad) = (%+v, %v), want accepted", refusal, answered)
		}
	})

	t.Run("startup_restore_preempted_during_reset_unload", func(t *testing.T) {
		fake := newFakeTool(t)
		failedRow := model(testModel, "failed")
		failedRow["error"] = map[string]any{"code": "HEALTH_CHECK_FAILED", "detail": "engine unresponsive"}
		fake.write("status.json", status(failedRow))
		fake.write("unload.json", fakeScript{
			Lines: []fakeLine{
				{WaitFile: "unload-gate", Line: json.RawMessage(`{"schema":"localmodels.library-event/v1","event":"result","ok":true}`)},
			},
		})
		fake.write("load.json", fakeScript{
			Lines: []fakeLine{
				{Line: json.RawMessage(`{"schema":"localmodels.library-event/v1","event":"result","ok":true,"model":"` + testModel + `"}`)},
			},
			StatusAfter: statusJSON(model(testModel, "loaded")),
		})
		fake.write("stack-down-all.json", map[string]any{
			"schema": stackDownSchema,
			"scope":  "all",
			"ok":     true,
			"parts":  []any{},
			"notes":  []any{},
			"subsystems": map[string]any{
				"stack":       map[string]any{"stopped": []any{}, "skipped": []any{}, "errors": []any{}},
				"library":     map[string]any{"stopped": []any{testModel}, "skipped": []any{}, "errors": []any{}},
				"sidecars":    map[string]any{"stopped": []any{}, "skipped": []any{}, "errors": []any{}},
				"foundations": map[string]any{"stopped": []any{}, "skipped": []any{}, "errors": []any{}},
			},
		})
		if err := WriteResumeLocalModels(fake.state, []string{testModel}); err != nil {
			t.Fatal(err)
		}
		gatePath := filepath.Join(fake.state, "unload-gate")
		if err := os.WriteFile(gatePath, []byte("1"), 0o600); err != nil {
			t.Fatal(err)
		}

		lib := newLibrary(t, fake, &recorder{}, time.Second)
		lib.Refresh(context.Background())

		restoreDone := make(chan error, 1)
		go func() {
			_, err := lib.RestoreOnStartup(context.Background(), RestoreOptions{})
			restoreDone <- err
		}()

		waitFor(t, "RestoreOnStartup startLoad entered reset-unload", func() bool {
			for _, call := range fake.calls() {
				if strings.HasPrefix(call, "unload "+testModel+" ") {
					return true
				}
			}
			return false
		})

		res, err := lib.StopAll(context.Background(), StopOptions{Timeout: 5 * time.Second})
		if err != nil || !res.OK {
			t.Fatalf("StopAll during RestoreOnStartup = (%+v, %v), want OK", res, err)
		}

		select {
		case restoreErr := <-restoreDone:
			if !errors.Is(restoreErr, context.Canceled) {
				t.Fatalf("cancelled RestoreOnStartup err = %v, want context.Canceled", restoreErr)
			}
		case <-time.After(3 * time.Second):
			t.Fatal("timed out waiting for cancelled RestoreOnStartup to exit")
		}

		_ = os.Remove(gatePath)
		time.Sleep(150 * time.Millisecond)

		for _, call := range fake.calls() {
			if strings.HasPrefix(call, "load "+testModel+" ") {
				t.Fatalf("orphaned RestoreOnStartup startLoad spawned load after StopAll: %v", fake.calls())
			}
		}
		if resumed, ok := ReadResumeLocalModels(fake.state); !ok || !slices.Equal(resumed, []string{testModel}) {
			t.Fatalf("expected resume-models.json to preserve %q after preempted restore, got (%v, %v)", testModel, resumed, ok)
		}
	})
}

func TestActRefreshDuringStopBeforeFirstSnapshotDoesNotPanic(t *testing.T) {
	fake := newFakeTool(t)
	lib := New(Options{
		Tool:        &fake.tool,
		Environment: map[string]string{"LOCALMODELS_FAKE_TOOL": "1"},
	})
	t.Cleanup(lib.Close)
	end := lib.beginStopAll()
	defer end()

	refusal, answered := lib.Act(context.Background(), Action{Name: ActionRefresh}, time.Now().Add(time.Second))
	if !answered || refusal == nil || refusal.Code == "" || refusal.Detail == "" {
		t.Fatalf("Act refresh before first snapshot = (%v, %v), want a stopping refusal", refusal, answered)
	}

	lib.mu.Lock()
	lib.current = &wire.LocalModelsSnapshot{
		Available: true,
		Models:    []wire.LocalModel{{ID: testModel, State: "idle"}},
	}
	lib.mu.Unlock()
	snap := lib.Refresh(context.Background())
	if !snap.Available || len(snap.Models) != 1 || snap.Models[0].State != "idle" {
		t.Fatalf("fenced refresh changed the stopped snapshot: %+v", snap)
	}
}

func TestTryDirectSidecarShutdownSkipsStoppedRuntimeAndUsesRuntimeIndex(t *testing.T) {
	stoppedDir := t.TempDir()
	var hits atomic.Int32
	stoppedSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		hits.Add(1)
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte(`{"ok":true}`))
	}))
	t.Cleanup(stoppedSrv.Close)
	writeLegacySidecarRuntimeFile(t, stoppedDir, "speech", map[string]any{
		"running":  false,
		"state":    "stopped",
		"base_url": stoppedSrv.URL,
	})
	if err := os.WriteFile(filepath.Join(stoppedDir, "speech", "api-key"), []byte("secret\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	stopped, hasJobs := tryDirectSidecarShutdown(context.Background(), stoppedDir, "speech", stoppedSrv.Client())
	if stopped || hasJobs || hits.Load() != 0 {
		t.Fatalf("stopped runtime shutdown = (%v, %v) hits=%d, want no request", stopped, hasJobs, hits.Load())
	}

	indexDir := t.TempDir()
	srv, shutdownHits := startFakeSidecarServer(t, "speech", "index-secret")
	keyPath := filepath.Join(indexDir, "speech", "api-key")
	if err := os.MkdirAll(filepath.Dir(keyPath), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(keyPath, []byte("index-secret\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	writeRuntimeIndexFile(t, indexDir, map[string]any{
		"speech": map[string]any{
			"base_url":     srv.URL,
			"health_url":   srv.URL + "/health",
			"status_url":   srv.URL + "/v1/speech/status",
			"api_key_file": keyPath,
		},
	})
	indexStopped, _ := tryDirectSidecarShutdown(context.Background(), indexDir, "speech", srv.Client())
	if !indexStopped || shutdownHits.Load() != 1 {
		t.Fatalf("runtime-index shutdown = %v hits=%d, want stopped with one shutdown", indexStopped, shutdownHits.Load())
	}
}

func TestStopAllInFlightLoadChild(t *testing.T) {
	if os.Getenv("LINGER_LOCALMODELS_INFLIGHT_LOAD_CHILD") == "" {
		return
	}
	_, _ = fmt.Fprintln(os.Stdout, "running")
	_, _ = io.Copy(io.Discard, os.Stdin)
	os.Exit(0)
}

func TestStopAllKillsInFlightSidecarLoad(t *testing.T) {
	binary, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	cmd := exec.Command(binary, "-test.run=^TestStopAllInFlightLoadChild$")
	cmd.Env = append(os.Environ(), "LINGER_LOCALMODELS_INFLIGHT_LOAD_CHILD=1")
	stdin, err := cmd.StdinPipe()
	if err != nil {
		t.Fatal(err)
	}
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		t.Fatal(err)
	}
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	ready := bufio.NewScanner(stdout)
	if !ready.Scan() || ready.Text() != "running" {
		t.Fatalf("in-flight child did not start (text=%q, err=%v)", ready.Text(), ready.Err())
	}
	done := make(chan struct{})
	go func() {
		_ = cmd.Wait()
		close(done)
	}()
	speech := NewSpeech(SpeechOptions{})
	t.Cleanup(func() {
		_ = stdin.Close()
		if cmd.Process != nil {
			_ = cmd.Process.Kill()
		}
		speech.Close()
	})
	speech.mu.Lock()
	speech.activeLoad = &runningSpeechLoad{model: "whisper-small", cmd: cmd, done: done}
	speech.mu.Unlock()

	lib := New(Options{})
	t.Cleanup(lib.Close)
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	if _, err := lib.StopAll(ctx, StopOptions{Speech: speech, Timeout: 3 * time.Second, KeepController: true}); err != nil {
		t.Fatal(err)
	}
	select {
	case <-done:
	case <-time.After(2 * time.Second):
		t.Fatal("StopAll left the in-flight speech load running")
	}
}

func TestStopAllFlushesLoadedModelCachesBeforeUnloadAndIgnores404(t *testing.T) {
	fake := newFakeTool(t)

	var mu sync.Mutex
	var flushSeen []string
	var flushAuth string
	var flushTimeoutMs int
	var idleHits atomic.Int32

	// Loaded model 1 supports POST /v1/cache/flush and asserts stack down has not run yet.
	okSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost || r.URL.Path != "/v1/cache/flush" {
			w.WriteHeader(http.StatusNotFound)
			return
		}
		if !strings.EqualFold(r.Header.Get("Connection"), "close") {
			t.Errorf("Connection header = %q, want close", r.Header.Get("Connection"))
		}
		if _, err := os.Stat(filepath.Join(fake.state, "calls.log")); err == nil {
			t.Errorf("POST /v1/cache/flush ran AFTER fake tool was already invoked")
		}
		body, _ := io.ReadAll(r.Body)
		var reqDoc struct {
			TimeoutMs int `json:"timeout_ms"`
		}
		_ = json.Unmarshal(body, &reqDoc)
		mu.Lock()
		flushSeen = append(flushSeen, "ok-model")
		flushAuth = r.Header.Get("Authorization")
		flushTimeoutMs = reqDoc.TimeoutMs
		mu.Unlock()
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte(`{"status":"ok","flushed":2,"skipped":0,"timed_out":false,"ms":11.5}`))
	}))
	t.Cleanup(okSrv.Close)

	// Loaded model 2 returns 404 (older engine / Splash / 2x2 version skew): must be ignored cleanly.
	oldSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method == http.MethodPost && r.URL.Path == "/v1/cache/flush" {
			mu.Lock()
			flushSeen = append(flushSeen, "old-model")
			mu.Unlock()
		}
		w.WriteHeader(http.StatusNotFound)
	}))
	t.Cleanup(oldSrv.Close)

	// Idle model must never be contacted.
	idleSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		idleHits.Add(1)
		w.WriteHeader(http.StatusOK)
	}))
	t.Cleanup(idleSrv.Close)

	keyPath := filepath.Join(t.TempDir(), "api-key")
	if err := os.WriteFile(keyPath, []byte("flush-bearer-token\n"), 0o600); err != nil {
		t.Fatal(err)
	}

	idxDoc, err := json.Marshal(map[string]any{
		"schema": runtimeIndexSchemaV1,
		"models": []any{
			map[string]any{
				"id":           "qwen4-poly:IQ3_XXS",
				"state":        "loaded",
				"base_url":     okSrv.URL + "/v1",
				"api_key_file": keyPath,
			},
			map[string]any{
				"id":       "splash-model:Q4_K_M",
				"state":    "loaded",
				"base_url": oldSrv.URL + "/v1",
			},
			map[string]any{
				"id":       "idle-model:Q4_K_M",
				"state":    "idle",
				"base_url": idleSrv.URL + "/v1",
			},
			map[string]any{
				"id":       "remote-bad:Q4_K_M",
				"state":    "loaded",
				"base_url": "https://example.invalid/v1",
			},
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(fake.state, runtimeIndexFilename), idxDoc, 0o600); err != nil {
		t.Fatal(err)
	}

	fake.write("stack-down-all.json", map[string]any{
		"schema": stackDownSchema,
		"scope":  "all",
		"ok":     true,
		"parts": []any{
			map[string]any{"name": "qwen4-poly:IQ3_XXS", "task": "library", "action": "stopped", "detail": ""},
			map[string]any{"name": "splash-model:Q4_K_M", "task": "library", "action": "stopped", "detail": ""},
		},
		"notes": []any{},
		"subsystems": map[string]any{
			"stack":       map[string]any{"stopped": []any{}, "skipped": []any{}, "errors": []any{}},
			"library":     map[string]any{"stopped": []any{"qwen4-poly:IQ3_XXS", "splash-model:Q4_K_M"}, "skipped": []any{}, "errors": []any{}},
			"sidecars":    map[string]any{"stopped": []any{}, "skipped": []any{}, "errors": []any{}},
			"foundations": map[string]any{"stopped": []any{}, "skipped": []any{}, "errors": []any{}},
		},
		"runtime_index_refreshed": true,
	})

	res, err := StopAllOffline(context.Background(), &fake.tool, map[string]string{"LOCALMODELS_FAKE_TOOL": "1"}, StopOptions{
		Timeout:        10 * time.Second,
		KeepController: false,
	})
	if err != nil {
		t.Fatalf("StopAllOffline error: %v", err)
	}
	if !res.OK || len(res.Errors) != 0 {
		t.Fatalf("StopAllOffline result = %+v, want OK with 0 errors", res)
	}

	mu.Lock()
	gotSeen := append([]string(nil), flushSeen...)
	gotAuth := flushAuth
	gotTimeout := flushTimeoutMs
	mu.Unlock()
	if !slices.Contains(gotSeen, "ok-model") || !slices.Contains(gotSeen, "old-model") {
		t.Fatalf("flushed models = %v, want both ok-model and old-model", gotSeen)
	}
	if gotAuth != "Bearer flush-bearer-token" {
		t.Fatalf("Authorization header = %q, want %q", gotAuth, "Bearer flush-bearer-token")
	}
	if gotTimeout < 100 || gotTimeout > cacheFlushBodyTimeoutMs {
		t.Fatalf("timeout_ms = %d, want in [100, %d]", gotTimeout, cacheFlushBodyTimeoutMs)
	}
	if idleHits.Load() != 0 {
		t.Fatalf("idle model received %d requests, want 0", idleHits.Load())
	}
	callsRaw, err := os.ReadFile(filepath.Join(fake.state, "calls.log"))
	if err != nil {
		t.Fatalf("expected stack down --all call log: %v", err)
	}
	if strings.Contains(string(callsRaw), "--purge-cache") {
		t.Fatalf("quit stop must never pass --purge-cache; calls:\n%s", string(callsRaw))
	}
}

func TestStopAllCacheFlushStrictlyBoundedOnSlowServer(t *testing.T) {
	fake := newFakeTool(t)

	unblock := make(chan struct{})
	slowSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		select {
		case <-r.Context().Done():
		case <-unblock:
		}
	}))
	t.Cleanup(func() {
		close(unblock)
		slowSrv.Close()
	})

	modelsDir := filepath.Join(fake.state, "library", "models")
	if err := os.MkdirAll(modelsDir, 0o700); err != nil {
		t.Fatal(err)
	}
	deployDir := filepath.Join(t.TempDir(), "deployments", "slow-18100")
	if err := os.MkdirAll(deployDir, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(deployDir, "api-key"), []byte("deploy-key\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	writeDiskModelJSON(t, modelsDir, "slow_model.json", map[string]any{
		"schema": "localmodels.library-model/v2",
		"id":     "slow-model:Q4_K_M",
		"state":  "loaded",
		"plan": map[string]any{
			"endpoint": map[string]any{"base_url": slowSrv.URL + "/v1", "model": "slow"},
			"service":  map[string]any{"deploy_dir": deployDir},
		},
	})

	fake.write("stack-down-all.json", map[string]any{
		"schema": stackDownSchema,
		"scope":  "all",
		"ok":     true,
		"parts":  []any{},
		"notes":  []any{},
		"subsystems": map[string]any{
			"stack":       map[string]any{"stopped": []any{}, "skipped": []any{}, "errors": []any{}},
			"library":     map[string]any{"stopped": []any{"slow-model:Q4_K_M"}, "skipped": []any{}, "errors": []any{}},
			"sidecars":    map[string]any{"stopped": []any{}, "skipped": []any{}, "errors": []any{}},
			"foundations": map[string]any{"stopped": []any{}, "skipped": []any{}, "errors": []any{}},
		},
		"runtime_index_refreshed": true,
	})

	started := time.Now()
	// Remaining < 6s caps flush budget to remaining/3 (~1.5s), leaving ample time
	// for stack down --all even when the -race test binary takes ~1s to start.
	res, err := StopAllOffline(context.Background(), &fake.tool, map[string]string{"LOCALMODELS_FAKE_TOOL": "1"}, StopOptions{
		Timeout: 4500 * time.Millisecond,
	})
	elapsed := time.Since(started)
	if err != nil {
		t.Fatalf("StopAllOffline error: %v", err)
	}
	if !res.OK || !res.UsedFullShutdown {
		t.Fatalf("StopAllOffline result = %+v, want OK with full shutdown", res)
	}
	if elapsed > 4000*time.Millisecond {
		t.Fatalf("StopAllOffline took %v on slow flush server; expected bounded <= 4s", elapsed)
	}
}

func TestCollectCacheFlushTargetsDeduplicatesAndReadsDeployDirFallbackKey(t *testing.T) {
	stateDir := t.TempDir()
	modelsDir := filepath.Join(stateDir, "library", "models")
	if err := os.MkdirAll(modelsDir, 0o700); err != nil {
		t.Fatal(err)
	}
	deployDir := filepath.Join(t.TempDir(), "deployments", "m1-18120")
	if err := os.MkdirAll(deployDir, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(deployDir, "api-key"), []byte("fallback-key\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	writeDiskModelJSON(t, modelsDir, "a_m1_dup.json", map[string]any{
		"schema": "localmodels.library-model/v2",
		"id":     "m1-alias:Q4_K_M",
		"state":  "loaded",
		"plan": map[string]any{
			"endpoint": map[string]any{"base_url": "http://127.0.0.1:18120/v1", "model": "m1"},
		},
	})
	writeDiskModelJSON(t, modelsDir, "z_m1.json", map[string]any{
		"schema": "localmodels.library-model/v2",
		"id":     "m1:Q4_K_M",
		"state":  "loaded",
		"plan": map[string]any{
			"endpoint": map[string]any{"base_url": "http://127.0.0.1:18120/v1", "model": "m1"},
			"service":  map[string]any{"deploy_dir": deployDir},
		},
	})

	targets := collectCacheFlushTargets(stateDir, nil, nil)
	if len(targets) != 1 {
		t.Fatalf("targets = %+v, want 1 deduplicated target", targets)
	}
	if targets[0].flushURL != "http://127.0.0.1:18120/v1/cache/flush" || targets[0].apiKey != "fallback-key" {
		t.Fatalf("target = %+v, want flushURL + fallback-key", targets[0])
	}
	if only := collectCacheFlushTargets(stateDir, nil, []string{"other:Q4_K_M"}); len(only) != 0 {
		t.Fatalf("onlyModelIDs filter returned %+v, want empty", only)
	}
	if blanks := collectCacheFlushTargets(stateDir, nil, []string{"  ", ""}); len(blanks) != 0 {
		t.Fatalf("blank onlyModelIDs filter returned %+v, want empty", blanks)
	}

	// Verify direct stop client disables keep-alives so sockets close immediately before teardown.
	stopClient := newDirectLoopbackStopClient(time.Second)
	tr, ok := stopClient.Transport.(*http.Transport)
	if !ok || !tr.DisableKeepAlives {
		t.Fatalf("newDirectLoopbackStopClient DisableKeepAlives = %v, want true", ok && tr.DisableKeepAlives)
	}
}

func TestCollectCacheFlushTargetsDoesNotLeakKeyToStalePortOrIdleSnapshot(t *testing.T) {
	stateDir := t.TempDir()
	modelsDir := filepath.Join(stateDir, "library", "models")
	if err := os.MkdirAll(modelsDir, 0o700); err != nil {
		t.Fatal(err)
	}
	staleDeployDir := filepath.Join(t.TempDir(), "deployments", "m1-18101")
	if err := os.MkdirAll(staleDeployDir, 0o700); err != nil {
		t.Fatal(err)
	}
	staleKeyPath := filepath.Join(staleDeployDir, "api-key")
	if err := os.WriteFile(staleKeyPath, []byte("old-key-p1\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	liveKeyPath := filepath.Join(t.TempDir(), "api-key-p2")
	if err := os.WriteFile(liveKeyPath, []byte("live-key-p2\n"), 0o600); err != nil {
		t.Fatal(err)
	}

	// Fallback library/models record still points to old port 18101 with old key.
	writeDiskModelJSON(t, modelsDir, "m1.json", map[string]any{
		"schema": "localmodels.library-model/v2",
		"id":     "m1:Q4_K_M",
		"state":  "loaded",
		"plan": map[string]any{
			"endpoint": map[string]any{"base_url": "http://127.0.0.1:18101/v1", "model": "m1"},
			"service":  map[string]any{"deploy_dir": staleDeployDir},
		},
	})
	// runtime-index.json has m1 reloaded onto 18102 with live-key-p2, m2 now idle,
	// and m3 on 18104 with no api_key_file (while m3 fallback sits on mismatched port 18105).
	writeDiskModelJSON(t, modelsDir, "m3.json", map[string]any{
		"schema": "localmodels.library-model/v2",
		"id":     "m3:Q4_K_M",
		"state":  "loaded",
		"plan": map[string]any{
			"endpoint": map[string]any{"base_url": "http://127.0.0.1:18105/v1", "model": "m3"},
			"service":  map[string]any{"deploy_dir": staleDeployDir},
		},
	})
	idxDoc, err := json.Marshal(map[string]any{
		"schema": runtimeIndexSchemaV1,
		"models": []any{
			map[string]any{
				"id":           "m1:Q4_K_M",
				"state":        "loaded",
				"base_url":     "http://127.0.0.1:18102/v1",
				"api_key_file": liveKeyPath,
			},
			map[string]any{
				"id":       "m2:Q4_K_M",
				"state":    "idle",
				"base_url": "http://127.0.0.1:18103/v1",
			},
			map[string]any{
				"id":       "m3:Q4_K_M",
				"state":    "loaded",
				"base_url": "http://127.0.0.1:18104/v1",
			},
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(stateDir, runtimeIndexFilename), idxDoc, 0o600); err != nil {
		t.Fatal(err)
	}

	// Stale in-memory Library snapshot still claims m1 is on old port 18101 and m2 is loaded on 18103.
	lib := New(Options{})
	t.Cleanup(lib.Close)
	lib.mu.Lock()
	lib.current = &wire.LocalModelsSnapshot{
		Available: true,
		Models: []wire.LocalModel{
			{ID: "m1:Q4_K_M", State: "loaded", Endpoint: &wire.LocalModelEndpoint{BaseURL: "http://127.0.0.1:18101/v1"}},
			{ID: "m2:Q4_K_M", State: "loaded", Endpoint: &wire.LocalModelEndpoint{BaseURL: "http://127.0.0.1:18103/v1"}},
		},
	}
	lib.mu.Unlock()

	targets := collectCacheFlushTargets(stateDir, lib, nil)
	if len(targets) != 2 {
		t.Fatalf("targets = %+v, want exactly 2 targets (m1 on 18102 and m3 on 18104)", targets)
	}
	byURL := make(map[string]cacheFlushTarget, len(targets))
	for _, tgt := range targets {
		byURL[tgt.flushURL] = tgt
	}
	if t1, ok := byURL["http://127.0.0.1:18102/v1/cache/flush"]; !ok || t1.apiKey != "live-key-p2" {
		t.Fatalf("m1 live target = %+v, want 18102 with live-key-p2", t1)
	}
	if _, leaked := byURL["http://127.0.0.1:18101/v1/cache/flush"]; leaked {
		t.Fatalf("stale port 18101 must not be targeted: %+v", targets)
	}
	if _, staleIdle := byURL["http://127.0.0.1:18103/v1/cache/flush"]; staleIdle {
		t.Fatalf("stale idle model m2 on 18103 must not be targeted: %+v", targets)
	}
	if t3, ok := byURL["http://127.0.0.1:18104/v1/cache/flush"]; !ok || t3.apiKey != "" {
		t.Fatalf("m3 target = %+v, want empty apiKey (must not borrow key from mismatched fallback port 18105)", t3)
	}
}

func TestLibraryUnloadAndUnloadAllFlushCachesBeforeUnload(t *testing.T) {
	fake := newFakeTool(t)

	var flushCount atomic.Int32
	var flushAuth atomic.Value
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method == http.MethodPost && r.URL.Path == "/v1/cache/flush" {
			flushCount.Add(1)
			flushAuth.Store(r.Header.Get("Authorization"))
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write([]byte(`{"status":"ok","flushed":1,"skipped":0,"timed_out":false,"ms":4.2}`))
			return
		}
		w.WriteHeader(http.StatusNotFound)
	}))
	t.Cleanup(srv.Close)

	keyPath := filepath.Join(t.TempDir(), "api-key")
	if err := os.WriteFile(keyPath, []byte("unload-bearer\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	idxDoc, err := json.Marshal(map[string]any{
		"schema": runtimeIndexSchemaV1,
		"models": []any{
			map[string]any{
				"id":           "qwen4-poly:IQ3_XXS",
				"state":        "loaded",
				"base_url":     srv.URL + "/v1",
				"api_key_file": keyPath,
			},
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(fake.state, runtimeIndexFilename), idxDoc, 0o600); err != nil {
		t.Fatal(err)
	}
	loadedRow := model("qwen4-poly:IQ3_XXS", "loaded")
	loadedRow["endpoint"] = map[string]any{
		"base_url": srv.URL + "/v1",
		"model":    "qwen4-poly",
	}
	fake.write("status.json", status(loadedRow))
	fake.write("unload.json", fakeScript{
		Lines: []fakeLine{{
			Line: json.RawMessage(`{"schema":"localmodels.library-event/v1","event":"result","ok":true,"model":"qwen4-poly:IQ3_XXS"}`),
		}},
	})

	lib := New(Options{
		Tool:          &fake.tool,
		Environment:   map[string]string{"LOCALMODELS_FAKE_TOOL": "1"},
		ActionTimeout: 10 * time.Second,
	})
	t.Cleanup(lib.Close)

	// 1. Explicit ActionUnload flushes before calling localmodels library unload.
	refusal, answered := lib.Act(context.Background(), Action{Name: ActionUnload, Model: "qwen4-poly:IQ3_XXS"}, time.Now().Add(10*time.Second))
	if !answered || refusal != nil {
		t.Fatalf("ActionUnload answered=%v refusal=%+v, want answered nil refusal", answered, refusal)
	}
	if flushCount.Load() != 1 {
		t.Fatalf("ActionUnload flushCount = %d, want 1", flushCount.Load())
	}
	if got, _ := flushAuth.Load().(string); got != "Bearer unload-bearer" {
		t.Fatalf("ActionUnload Authorization = %q, want Bearer unload-bearer", got)
	}

	// 2. UnloadAllLoaded (model-source switch) also flushes before calling localmodels library unload.
	lib.UnloadAllLoaded(context.Background())
	if flushCount.Load() != 2 {
		t.Fatalf("UnloadAllLoaded flushCount = %d, want 2", flushCount.Load())
	}
}

func TestActionLoadWithUnloadFirstFlushesEvictedModelsBeforeLaunch(t *testing.T) {
	fake := newFakeTool(t)

	var oldFlushCount atomic.Int32
	var otherFlushCount atomic.Int32
	oldSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method == http.MethodPost && r.URL.Path == "/v1/cache/flush" {
			if raw, err := os.ReadFile(filepath.Join(fake.state, "calls.log")); err == nil &&
				strings.Contains(string(raw), "load new-model:Q4_K_M") {
				t.Errorf("POST /v1/cache/flush ran AFTER load job was already launched")
			}
			if !strings.EqualFold(r.Header.Get("Connection"), "close") {
				t.Errorf("Connection header = %q, want close", r.Header.Get("Connection"))
			}
			oldFlushCount.Add(1)
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write([]byte(`{"status":"ok","flushed":1,"skipped":0,"timed_out":false,"ms":3.1}`))
			return
		}
		w.WriteHeader(http.StatusNotFound)
	}))
	t.Cleanup(oldSrv.Close)

	otherSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method == http.MethodPost && r.URL.Path == "/v1/cache/flush" {
			otherFlushCount.Add(1)
		}
		w.WriteHeader(http.StatusOK)
	}))
	t.Cleanup(otherSrv.Close)

	idxDoc, err := json.Marshal(map[string]any{
		"schema": runtimeIndexSchemaV1,
		"models": []any{
			map[string]any{"id": "old-model:Q4_K_M", "state": "loaded", "base_url": oldSrv.URL + "/v1"},
			map[string]any{"id": "keep-model:Q4_K_M", "state": "loaded", "base_url": otherSrv.URL + "/v1"},
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(fake.state, runtimeIndexFilename), idxDoc, 0o600); err != nil {
		t.Fatal(err)
	}
	oldRow := model("old-model:Q4_K_M", "loaded")
	oldRow["endpoint"] = map[string]any{"base_url": oldSrv.URL + "/v1", "model": "old"}
	keepRow := model("keep-model:Q4_K_M", "loaded")
	keepRow["endpoint"] = map[string]any{"base_url": otherSrv.URL + "/v1", "model": "keep"}
	newRow := model("new-model:Q4_K_M", "idle")
	fake.write("status.json", status(oldRow, keepRow, newRow))
	fake.write("load.json", fakeScript{
		Lines: []fakeLine{
			{Line: json.RawMessage(`{"schema":"localmodels.library-event/v1","event":"progress","model":"new-model:Q4_K_M","phase":"load"}`)},
			{Line: json.RawMessage(`{"schema":"localmodels.library-event/v1","event":"result","ok":true,"model":"new-model:Q4_K_M"}`)},
		},
	})

	lib := New(Options{
		Tool:          &fake.tool,
		Environment:   map[string]string{"LOCALMODELS_FAKE_TOOL": "1"},
		JobDirectory:  filepath.Join(t.TempDir(), "jobs"),
		ActionTimeout: 10 * time.Second,
	})
	t.Cleanup(lib.Close)

	refusal, answered := lib.Act(context.Background(), Action{
		Name:        ActionLoad,
		Model:       "new-model:Q4_K_M",
		UnloadFirst: []string{"old-model:Q4_K_M"},
	}, time.Now().Add(10*time.Second))
	if !answered || refusal != nil {
		t.Fatalf("ActionLoad(UnloadFirst) answered=%v refusal=%+v, want answered nil refusal", answered, refusal)
	}
	if oldFlushCount.Load() != 1 {
		t.Fatalf("old-model flush count = %d, want 1", oldFlushCount.Load())
	}
	if otherFlushCount.Load() != 0 {
		t.Fatalf("non-evicted keep-model flush count = %d, want 0", otherFlushCount.Load())
	}
}

func TestOfflineModelSourceSwitchFlushesLoadedModelsBeforeUnload(t *testing.T) {
	fake := newFakeTool(t)

	var flushCount atomic.Int32
	var flushAuth atomic.Value
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method == http.MethodPost && r.URL.Path == "/v1/cache/flush" {
			if raw, err := os.ReadFile(filepath.Join(fake.state, "calls.log")); err == nil &&
				strings.Contains(string(raw), "unload offline-model:Q4_K_M") {
				t.Errorf("POST /v1/cache/flush ran AFTER offline unload was already invoked")
			}
			flushCount.Add(1)
			flushAuth.Store(r.Header.Get("Authorization"))
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write([]byte(`{"status":"ok","flushed":1,"skipped":0,"timed_out":false,"ms":2.5}`))
			return
		}
		w.WriteHeader(http.StatusNotFound)
	}))
	t.Cleanup(srv.Close)

	keyPath := filepath.Join(t.TempDir(), "api-key")
	if err := os.WriteFile(keyPath, []byte("offline-key\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	idxDoc, err := json.Marshal(map[string]any{
		"schema": runtimeIndexSchemaV1,
		"models": []any{
			map[string]any{
				"id":           "offline-model:Q4_K_M",
				"state":        "loaded",
				"base_url":     srv.URL + "/v1",
				"api_key_file": keyPath,
			},
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(fake.state, runtimeIndexFilename), idxDoc, 0o600); err != nil {
		t.Fatal(err)
	}
	offlineRow := model("offline-model:Q4_K_M", "loaded")
	offlineRow["endpoint"] = map[string]any{"base_url": srv.URL + "/v1", "model": "offline"}
	fake.write("status.json", status(offlineRow))
	fake.write("unload.json", fakeScript{
		Lines: []fakeLine{{
			Line: json.RawMessage(`{"schema":"localmodels.library-event/v1","event":"result","ok":true,"model":"offline-model:Q4_K_M"}`),
		}},
	})

	// Standalone CLI path: ModelSource with library == nil.
	ms := NewModelSource(ModelSourceOptions{
		StateDirectory: t.TempDir(),
		Tool:           &fake.tool,
		Environment:    map[string]string{"LOCALMODELS_FAKE_TOOL": "1"},
	})
	ms.unloadLocalModelsLocked(context.Background())

	if flushCount.Load() != 1 {
		t.Fatalf("offline unload flushCount = %d, want 1", flushCount.Load())
	}
	if got, _ := flushAuth.Load().(string); got != "Bearer offline-key" {
		t.Fatalf("offline unload Authorization = %q, want Bearer offline-key", got)
	}
	callsRaw, err := os.ReadFile(filepath.Join(fake.state, "calls.log"))
	if err != nil || !strings.Contains(string(callsRaw), "unload offline-model:Q4_K_M") {
		t.Fatalf("expected offline unload call after flush; err=%v calls=%s", err, string(callsRaw))
	}
}
