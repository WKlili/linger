package localmodels

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

func TestPrefixWarmupSelectionStateAndDedup(t *testing.T) {
	fake := newFakeTool(t)
	mPoly := model("poly-one", "loaded")
	mPoly["engine"] = "polystrata"
	mPoly["concurrency"] = 1

	mStrata := model("strata-nil", "loaded")
	mStrata["engine"] = "strata"

	mLlama := model("llama-ignored", "loaded")
	mLlama["engine"] = "llama.cpp"

	fake.write("status.json", status(mPoly, mStrata, mLlama))

	started := make(chan string, 4)
	release := make(chan struct{})
	var mu sync.Mutex
	calls := map[string]int{}

	record := &recorder{}
	library := New(Options{
		Tool:             &fake.tool,
		Environment:      map[string]string{"LOCALMODELS_FAKE_TOOL": "1", "PYTHONHOME": "/elsewhere", "PATH": os.Getenv("PATH")},
		JobDirectory:     filepath.Join(t.TempDir(), "jobs"),
		Publish:          record.publish,
		RuntimeChanged:   record.runtimeChanged,
		ProgressInterval: time.Second,
		WarmupPrefix: func(ctx context.Context, target PrefixWarmupTarget) (bool, error) {
			mu.Lock()
			calls[target.ModelID]++
			mu.Unlock()
			started <- target.ModelID
			select {
			case <-release:
				return true, nil
			case <-ctx.Done():
				return false, ctx.Err()
			}
		},
	})
	t.Cleanup(library.Close)

	snap := library.Refresh(context.Background())
	// Warmup never overlays "loading" onto model.State even while in flight.
	if got := modelState(snap, "poly-one"); got == nil || got.State != "loaded" || got.ConcurrencyProbing != nil {
		t.Fatalf("poly-one snapshot during warmup = %+v, want loaded without ConcurrencyProbing", got)
	}
	if got := modelState(snap, "strata-nil"); got == nil || got.State != "loaded" || got.ConcurrencyProbing != nil {
		t.Fatalf("strata-nil snapshot during warmup = %+v, want loaded without ConcurrencyProbing", got)
	}

	gotIDs := map[string]bool{}
	for range 2 {
		select {
		case id := <-started:
			gotIDs[id] = true
		case <-time.After(5 * time.Second):
			t.Fatalf("timed out waiting for warmup start; got %v", gotIDs)
		}
	}
	if !gotIDs["poly-one"] || !gotIDs["strata-nil"] {
		t.Fatalf("unexpected warmed models: %v", gotIDs)
	}
	close(release)

	waitFor(t, "warmup goroutines to settle", func() bool {
		library.mu.Lock()
		defer library.mu.Unlock()
		return len(library.prefixWarmups) == 0 && len(library.prefixWarmed) == 2
	})

	// Repeated refresh deduplicates identical loaded models; llama.cpp stays ignored.
	library.Refresh(context.Background())
	library.mu.Lock()
	inFlight := len(library.prefixWarmups)
	_, polyWarmed := library.prefixWarmed["poly-one"]
	_, strataWarmed := library.prefixWarmed["strata-nil"]
	_, llamaWarmed := library.prefixWarmed["llama-ignored"]
	library.mu.Unlock()
	if inFlight != 0 || !polyWarmed || !strataWarmed || llamaWarmed {
		t.Fatalf("dedup state = (inFlight=%d, poly=%t, strata=%t, llama=%t), want (0, true, true, false)",
			inFlight, polyWarmed, strataWarmed, llamaWarmed)
	}
	mu.Lock()
	if calls["poly-one"] != 1 || calls["strata-nil"] != 1 || calls["llama-ignored"] != 0 {
		mu.Unlock()
		t.Fatalf("calls after dedup refresh = %#v", calls)
	}
	mu.Unlock()

	// Unload clears warmed state; reloading triggers a fresh warm-up.
	mPolyIdle := model("poly-one", "idle")
	mPolyIdle["engine"] = "polystrata"
	fake.write("status.json", status(mPolyIdle, mStrata, mLlama))
	library.Refresh(context.Background())

	fake.write("status.json", status(mPoly, mStrata, mLlama))
	library.Refresh(context.Background())
	waitFor(t, "poly-one reload warmup", func() bool {
		mu.Lock()
		defer mu.Unlock()
		return calls["poly-one"] == 2 && calls["strata-nil"] == 1
	})
}

func TestPrefixWarmupRetriesUnreadyOnRefresh(t *testing.T) {
	fake := newFakeTool(t)
	mPoly := model("poly-one", "loaded")
	mPoly["engine"] = "polystrata"
	fake.write("status.json", status(mPoly))

	var piReady atomic.Bool
	var attempts atomic.Int32

	record := &recorder{}
	library := New(Options{
		Tool:             &fake.tool,
		Environment:      map[string]string{"LOCALMODELS_FAKE_TOOL": "1", "PYTHONHOME": "/elsewhere", "PATH": os.Getenv("PATH")},
		JobDirectory:     filepath.Join(t.TempDir(), "jobs"),
		Publish:          record.publish,
		RuntimeChanged:   record.runtimeChanged,
		ProgressInterval: time.Second,
		WarmupPrefix: func(context.Context, PrefixWarmupTarget) (bool, error) {
			attempts.Add(1)
			if !piReady.Load() {
				return false, nil
			}
			return true, nil
		},
	})
	t.Cleanup(library.Close)

	library.Refresh(context.Background())
	waitFor(t, "initial unready warmup attempt", func() bool { return attempts.Load() >= 1 })
	// Still unready: another explicit Refresh retries.
	library.Refresh(context.Background())
	waitFor(t, "second unready retry on Refresh", func() bool { return attempts.Load() >= 2 })

	// Once ready, a subsequent Refresh finishes warmup and records it.
	piReady.Store(true)
	library.Refresh(context.Background())
	waitFor(t, "warmup completes on Refresh once ready", func() bool {
		library.mu.Lock()
		defer library.mu.Unlock()
		return library.prefixWarmed["poly-one"].ModelID == "poly-one"
	})
	if attempts.Load() < 3 {
		t.Fatalf("attempts = %d, want >= 3", attempts.Load())
	}
}

func TestPrefixWarmupCancelsOnLifecycleEvents(t *testing.T) {
	newLoadedLibrary := func(t *testing.T) (*fakeTool, *Library, <-chan struct{}, <-chan struct{}) {
		t.Helper()
		fake := newFakeTool(t)
		mPoly := model("poly-one", "loaded")
		mPoly["engine"] = "polystrata"
		fake.write("status.json", status(mPoly))

		started := make(chan struct{}, 1)
		cancelled := make(chan struct{}, 1)
		record := &recorder{}
		library := New(Options{
			Tool:             &fake.tool,
			Environment:      map[string]string{"LOCALMODELS_FAKE_TOOL": "1", "PYTHONHOME": "/elsewhere", "PATH": os.Getenv("PATH")},
			JobDirectory:     filepath.Join(t.TempDir(), "jobs"),
			Publish:          record.publish,
			RuntimeChanged:   record.runtimeChanged,
			ProgressInterval: time.Second,
			WarmupPrefix: func(ctx context.Context, _ PrefixWarmupTarget) (bool, error) {
				select {
				case started <- struct{}{}:
				default:
				}
				<-ctx.Done()
				select {
				case cancelled <- struct{}{}:
				default:
				}
				return false, ctx.Err()
			},
		})
		t.Cleanup(library.Close)
		library.Refresh(context.Background())
		select {
		case <-started:
		case <-time.After(5 * time.Second):
			t.Fatal("timed out waiting for warmup start")
		}
		return fake, library, started, cancelled
	}

	awaitCancel := func(t *testing.T, ch <-chan struct{}, what string) {
		t.Helper()
		select {
		case <-ch:
		case <-time.After(5 * time.Second):
			t.Fatalf("timed out waiting for cancel on %s", what)
		}
	}

	t.Run("unload", func(t *testing.T) {
		fake, library, _, cancelled := newLoadedLibrary(t)
		idle, _ := json.Marshal(status(model("poly-one", "idle")))
		fake.script("unload", fakeScript{Lines: []fakeLine{{Line: resultLine("poly-one")}}, StatusAfter: idle})
		if refusal, answered := library.Act(context.Background(), Action{Name: ActionUnload, Model: "poly-one"}, soon()); refusal != nil || !answered {
			t.Fatalf("unload refused=%+v answered=%t", refusal, answered)
		}
		awaitCancel(t, cancelled, "unload")
	})

	t.Run("remove", func(t *testing.T) {
		fake, library, _, cancelled := newLoadedLibrary(t)
		absent, _ := json.Marshal(status(model("poly-one", "absent")))
		fake.script("remove", fakeScript{Lines: []fakeLine{{Line: resultLine("poly-one")}}, StatusAfter: absent})
		if refusal, answered := library.Act(context.Background(), Action{Name: ActionRemove, Model: "poly-one"}, soon()); refusal != nil || !answered {
			t.Fatalf("remove refused=%+v answered=%t", refusal, answered)
		}
		awaitCancel(t, cancelled, "remove")
	})

	t.Run("load cancels UnloadFirst", func(t *testing.T) {
		fake, library, _, cancelled := newLoadedLibrary(t)
		second := model("other", "loaded")
		second["engine"] = "polystrata"
		loaded, _ := json.Marshal(status(model("poly-one", "idle"), second))
		fake.script("load", fakeScript{
			Lines:       []fakeLine{{Line: progressLine("other", "load", 0, 2)}, {Line: resultLine("other")}},
			StatusAfter: loaded,
		})
		if refusal, answered := library.Act(context.Background(), Action{Name: ActionLoad, Model: "other", UnloadFirst: []string{"poly-one"}}, soon()); refusal != nil || !answered {
			t.Fatalf("load refused=%+v answered=%t", refusal, answered)
		}
		awaitCancel(t, cancelled, "load UnloadFirst")
	})

	t.Run("unavailable snapshot", func(t *testing.T) {
		fake, library, _, cancelled := newLoadedLibrary(t)
		failStatus(t, fake, true)
		library.Refresh(context.Background())
		awaitCancel(t, cancelled, "unavailable")
	})

	t.Run("Close", func(t *testing.T) {
		_, library, _, cancelled := newLoadedLibrary(t)
		library.Close()
		awaitCancel(t, cancelled, "Close")
	})
}

func TestPrefixWarmupWaitsForConcurrencyProbeOverlay(t *testing.T) {
	fake := newFakeTool(t)
	probeGate := make(chan struct{})
	probeEntered := make(chan struct{}, 1)
	var closeProbeOnce sync.Once
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/v1/models":
			w.WriteHeader(http.StatusOK)
			_, _ = io.WriteString(w, `{"data":[]}`)
		case "/v1/chat/completions":
			_, _ = io.Copy(io.Discard, r.Body)
			select {
			case probeEntered <- struct{}{}:
			default:
			}
			<-probeGate
			w.Header().Set("Content-Type", "application/json")
			_, _ = io.WriteString(w, `{"choices":[{"message":{"role":"assistant","content":"OK"}}]}`)
		default:
			http.NotFound(w, r)
		}
	}))
	defer server.Close()
	defer closeProbeOnce.Do(func() { close(probeGate) })

	mPoly := model("poly-probed", "loaded")
	mPoly["engine"] = "polystrata"
	mPoly["concurrency"] = 2
	mPoly["endpoint"] = map[string]any{"base_url": server.URL + "/v1", "gateway_model": "localmodels-library/poly-probed"}
	fake.write("status.json", status(mPoly))

	var warmedCount atomic.Int32
	record := &recorder{}
	library := New(Options{
		Tool:                &fake.tool,
		Environment:         map[string]string{"LOCALMODELS_FAKE_TOOL": "1", "PYTHONHOME": "/elsewhere", "PATH": os.Getenv("PATH")},
		JobDirectory:        filepath.Join(t.TempDir(), "jobs"),
		ProbeCacheDirectory: t.TempDir(),
		Publish:             record.publish,
		RuntimeChanged:      record.runtimeChanged,
		ProgressInterval:    time.Second,
		WarmupPrefix: func(context.Context, PrefixWarmupTarget) (bool, error) {
			warmedCount.Add(1)
			return true, nil
		},
	})
	t.Cleanup(library.Close)
	library.prober.cfg.promptWords = 16

	snap := library.Refresh(context.Background())
	if got := modelState(snap, "poly-probed"); got == nil || got.State != "loading" || got.ConcurrencyProbing == nil || !*got.ConcurrencyProbing {
		t.Fatalf("expected concurrency_probing to overlay state=loading, got %+v", got)
	}
	select {
	case <-probeEntered:
	case <-time.After(5 * time.Second):
		t.Fatal("timed out waiting for concurrency probe request")
	}
	if warmedCount.Load() != 0 {
		t.Fatalf("warmedCount = %d while concurrency probe still running, want 0", warmedCount.Load())
	}

	closeProbeOnce.Do(func() { close(probeGate) })
	waitFor(t, "warmup after concurrency probe finishes", func() bool {
		return warmedCount.Load() == 1
	})
}

func TestPrefixWarmupDoesNotSpinAfterErrorUntilReload(t *testing.T) {
	fake := newFakeTool(t)
	mPoly := model("poly-err", "loaded")
	mPoly["engine"] = "polystrata"
	fake.write("status.json", status(mPoly))

	var calls atomic.Int32
	record := &recorder{}
	library := New(Options{
		Tool:             &fake.tool,
		Environment:      map[string]string{"LOCALMODELS_FAKE_TOOL": "1", "PYTHONHOME": "/elsewhere", "PATH": os.Getenv("PATH")},
		JobDirectory:     filepath.Join(t.TempDir(), "jobs"),
		Publish:          record.publish,
		ProgressInterval: time.Second,
		WarmupPrefix: func(context.Context, PrefixWarmupTarget) (bool, error) {
			calls.Add(1)
			return false, errors.New("boom")
		},
	})
	t.Cleanup(library.Close)

	library.Refresh(context.Background())
	waitFor(t, "initial failing warmup", func() bool {
		library.mu.Lock()
		defer library.mu.Unlock()
		_, warmed := library.prefixWarmed["poly-err"]
		return calls.Load() == 1 && len(library.prefixWarmups) == 0 && warmed
	})
	library.Refresh(context.Background())
	library.mu.Lock()
	inFlight := len(library.prefixWarmups)
	_, warmed := library.prefixWarmed["poly-err"]
	library.mu.Unlock()
	if inFlight != 0 || !warmed {
		t.Fatalf("error dedup state = (inFlight=%d, warmed=%t), want (0, true)", inFlight, warmed)
	}
	if calls.Load() != 1 {
		t.Fatalf("calls = %d, want 1 after error dedup", calls.Load())
	}
}

func TestPrefixWarmupUsesEffectivePostureContextTokens(t *testing.T) {
	fake := newFakeTool(t)
	mPoly := model("poly-posture", "loaded")
	mPoly["engine"] = "polystrata"
	mPoly["concurrency"] = 1
	mPoly["context_tokens"] = 131072
	mPoly["effective_posture"] = map[string]any{
		"context_tokens": 16384,
		"slots":          1,
	}
	fake.write("status.json", status(mPoly))

	gotTarget := make(chan PrefixWarmupTarget, 1)
	record := &recorder{}
	library := New(Options{
		Tool:             &fake.tool,
		Environment:      map[string]string{"LOCALMODELS_FAKE_TOOL": "1", "PYTHONHOME": "/elsewhere", "PATH": os.Getenv("PATH")},
		JobDirectory:     filepath.Join(t.TempDir(), "jobs"),
		Publish:          record.publish,
		ProgressInterval: time.Second,
		WarmupPrefix: func(_ context.Context, target PrefixWarmupTarget) (bool, error) {
			gotTarget <- target
			return true, nil
		},
	})
	t.Cleanup(library.Close)

	library.Refresh(context.Background())
	select {
	case target := <-gotTarget:
		if target.ContextTokens != 16384 {
			t.Fatalf("target.ContextTokens = %d, want 16384", target.ContextTokens)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("timed out waiting for prefix warmup target")
	}
}

func TestPrefixWarmupMacOSUnifiedDualEngine(t *testing.T) {
	fake := newFakeTool(t)

	mPoly := model("inkling-2-mini-q4-poly:UD-Q4_K_XL", "loaded")
	mPoly["engine"] = "polystrata"
	mPoly["engine_label"] = "PolyStrata 0.2.20-poly.9 · Metal"
	mPoly["fit"] = "unified"
	mPoly["pool"] = "unified"
	mPoly["concurrency"] = 1
	mPoly["context_tokens"] = 204800
	mPoly["endpoint"] = map[string]any{
		"base_url":      "http://127.0.0.1:18201/v1",
		"gateway_model": "Inkling-2-Mini",
	}

	mLlama := model("inkling-2-mini:UD-Q4_K_M", "loaded")
	mLlama["engine"] = "llama.cpp"
	mLlama["engine_label"] = "llama.cpp b12588 · Metal"
	mLlama["fit"] = "unified"
	mLlama["pool"] = "unified"
	mLlama["concurrency"] = 1

	doc := status(mPoly, mLlama)
	doc["host"].(map[string]any)["platform"] = "darwin"
	doc["host"].(map[string]any)["arch"] = "arm64"
	doc["host"].(map[string]any)["gpus"] = []any{}
	doc["pools"] = []any{
		map[string]any{"id": "unified", "kind": "unified", "total_bytes": 50 << 30, "used_bytes": 26 << 30, "holders": []any{}},
	}
	fake.write("status.json", doc)

	warmed := make(chan PrefixWarmupTarget, 2)
	record := &recorder{}
	library := New(Options{
		Tool:             &fake.tool,
		Environment:      map[string]string{"LOCALMODELS_FAKE_TOOL": "1", "PYTHONHOME": "/elsewhere", "PATH": os.Getenv("PATH")},
		JobDirectory:     filepath.Join(t.TempDir(), "jobs"),
		Publish:          record.publish,
		ProgressInterval: time.Second,
		WarmupPrefix: func(_ context.Context, target PrefixWarmupTarget) (bool, error) {
			warmed <- target
			return true, nil
		},
	})
	t.Cleanup(library.Close)

	library.Refresh(context.Background())
	select {
	case target := <-warmed:
		if target.ModelID != "inkling-2-mini-q4-poly:UD-Q4_K_XL" || target.Engine != "polystrata" || target.ContextTokens != 204800 {
			t.Fatalf("unexpected macOS unified warmup target = %+v", target)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("timed out waiting for macOS unified PolyStrata prefix warmup")
	}

	waitFor(t, "macOS unified warmup settled", func() bool {
		library.mu.Lock()
		defer library.mu.Unlock()
		_, polyDone := library.prefixWarmed["inkling-2-mini-q4-poly:UD-Q4_K_XL"]
		_, llamaDone := library.prefixWarmed["inkling-2-mini:UD-Q4_K_M"]
		return len(library.prefixWarmups) == 0 && polyDone && !llamaDone
	})
}

func TestProbePolyStrataReasoningEffortAndTargetBeginIdleStep(t *testing.T) {
	// Non-loopback URL is rejected fail-closed without issuing HTTP traffic.
	if got := ProbePolyStrataReasoningEffort(t.Context(), nil, "https://example.com/v1", "secret"); got.EffortPosition != "" {
		t.Fatalf("non-loopback probe = %+v, want empty", got)
	}

	var mode atomic.Int32 // 0 = status, 1 = props fallback, 2 = legacy empty
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "Bearer key-123" {
			http.Error(w, "unauthorized", http.StatusUnauthorized)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		switch r.URL.Path {
		case "/v1/status":
			if mode.Load() == 0 {
				_ = json.NewEncoder(w).Encode(map[string]any{
					"reasoning_effort": map[string]any{
						"effort_position":   "start",
						"default_effort":    "low",
						"supported_efforts": []string{"none", "low", "high", "xhigh"},
					},
				})
				return
			}
			_ = json.NewEncoder(w).Encode(map[string]any{"service": "strata"})
		case "/props":
			if mode.Load() == 1 {
				_ = json.NewEncoder(w).Encode(map[string]any{
					"reasoning_effort": map[string]any{
						"effort_position":   "end",
						"default_effort":    "high",
						"supported_efforts": []string{"low", "high"},
					},
				})
				return
			}
			_ = json.NewEncoder(w).Encode(map[string]any{"total_slots": 1})
		default:
			http.NotFound(w, r)
		}
	}))
	defer server.Close()

	got := ProbePolyStrataReasoningEffort(t.Context(), server.Client(), server.URL+"/v1", "key-123")
	if got.EffortPosition != "start" || got.DefaultEffort != "low" || len(got.SupportedEfforts) != 4 {
		t.Fatalf("status probe = %+v, want start/low/4 efforts", got)
	}

	mode.Store(1)
	got = ProbePolyStrataReasoningEffort(t.Context(), server.Client(), server.URL+"/v1", "key-123")
	if got.EffortPosition != "end" || got.DefaultEffort != "high" || len(got.SupportedEfforts) != 2 {
		t.Fatalf("props fallback probe = %+v, want end/high/2 efforts", got)
	}

	mode.Store(2)
	got = ProbePolyStrataReasoningEffort(t.Context(), server.Client(), server.URL+"/v1", "key-123")
	if got.EffortPosition != "" || len(got.SupportedEfforts) != 0 {
		t.Fatalf("legacy empty probe = %+v, want empty", got)
	}

	// Redirects must be refused even when caller injects a custom *http.Client.
	var redirectTargetHits atomic.Int32
	redirectTarget := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		redirectTargetHits.Add(1)
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{
			"reasoning_effort": map[string]any{"effort_position": "start"},
		})
	}))
	defer redirectTarget.Close()
	redirectServer := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		http.Redirect(w, r, redirectTarget.URL+r.URL.Path, http.StatusFound)
	}))
	defer redirectServer.Close()
	customClient := &http.Client{Transport: &http.Transport{}}
	if safe := loopbackProbeClient(customClient); safe.Transport == nil {
		t.Fatal("loopbackProbeClient returned nil transport")
	} else if tr, ok := safe.Transport.(*http.Transport); !ok || !tr.DisableKeepAlives || tr.Proxy != nil {
		t.Fatalf("loopbackProbeClient transport = %#v, want DisableKeepAlives=true and Proxy=nil", safe.Transport)
	}
	if got := ProbePolyStrataReasoningEffort(t.Context(), customClient, redirectServer.URL+"/v1", "key-123"); got.EffortPosition != "" {
		t.Fatalf("redirect probe = %+v, want empty", got)
	}
	if redirectTargetHits.Load() != 0 {
		t.Fatalf("redirect target received %d hits, want 0", redirectTargetHits.Load())
	}

	// Endpoint credential isolation: mismatched BaseURL must never return another server's API key.
	wrongKeyFile := filepath.Join(t.TempDir(), "other-api-key")
	if err := os.WriteFile(wrongKeyFile, []byte("other-secret\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if gotKey := resolveWarmupEndpointAPIKey("", "qwen4:Q4", server.URL+"/v1", redirectTarget.URL+"/v1", wrongKeyFile); gotKey != "" {
		t.Fatalf("mismatched spec BaseURL leaked api key %q, want empty", gotKey)
	}

	// Deploy-record API key fallback enforces endpoint match and header safety.
	stateDir := t.TempDir()
	modelsDir := filepath.Join(stateDir, "library", "models")
	if err := os.MkdirAll(modelsDir, 0o700); err != nil {
		t.Fatal(err)
	}
	deployDir := filepath.Join(stateDir, "deploy-qwen4")
	if err := os.MkdirAll(deployDir, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(deployDir, "api-key"), []byte("deploy-secret\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	deployRecordJSON, err := json.Marshal(map[string]any{
		"id": "qwen4:Q4",
		"plan": map[string]any{
			"endpoint": map[string]any{"base_url": server.URL + "/v1", "model": "qwen4"},
			"service":  map[string]any{"deploy_dir": deployDir},
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(modelsDir, "qwen4_Q4.json"), deployRecordJSON, 0o600); err != nil {
		t.Fatal(err)
	}
	if gotKey := resolveWarmupEndpointAPIKey(stateDir, "qwen4:Q4", server.URL+"/v1", "", ""); gotKey != "deploy-secret" {
		t.Fatalf("deploy-record fallback key = %q, want deploy-secret", gotKey)
	}
	if gotKey := resolveWarmupEndpointAPIKey(stateDir, "qwen4:Q4", redirectTarget.URL+"/v1", "", ""); gotKey != "" {
		t.Fatalf("mismatched deploy-record endpoint leaked key %q, want empty", gotKey)
	}
	if err := os.WriteFile(filepath.Join(deployDir, "api-key"), []byte("bad\r\nheader\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if gotKey := resolveWarmupEndpointAPIKey(stateDir, "qwen4:Q4", server.URL+"/v1", "", ""); gotKey != "" {
		t.Fatalf("unsafe CRLF deploy api key = %q, want empty", gotKey)
	}

	// Verify reconcilePrefixWarmups forwards Efforts, DefaultEffort, EndpointAPIKey,
	// and BeginIdleStep (blocks while lease active and preempts mid-step).
	fake := newFakeTool(t)
	keyPath := filepath.Join(t.TempDir(), "api-key")
	if err := os.WriteFile(keyPath, []byte("key-123\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	mPoly := model("qwen4:Q4", "loaded")
	mPoly["engine"] = "polystrata"
	mPoly["concurrency"] = 1
	mPoly["endpoint"] = map[string]any{"base_url": server.URL + "/v1", "gateway_model": "qwen4"}
	mPoly["pi_spec"] = map[string]any{
		"provider":       "localmodels-lib-qwen4",
		"model":          "qwen4",
		"pi_model":       "localmodels-lib-qwen4/qwen4",
		"api":            "openai-completions",
		"base_url":       server.URL + "/v1",
		"context_tokens": 65536,
		"efforts":        []string{"low", "high", "xhigh"},
		"default_effort": "low",
		"api_key_file":   keyPath,
	}
	mPoly["pi_model"] = "localmodels-lib-qwen4/qwen4"
	fake.write("status.json", status(mPoly))

	gotTargetCh := make(chan PrefixWarmupTarget, 2)
	record := &recorder{}
	library := New(Options{
		Tool:             &fake.tool,
		Environment:      map[string]string{"LOCALMODELS_FAKE_TOOL": "1", "PYTHONHOME": "/elsewhere", "PATH": os.Getenv("PATH")},
		JobDirectory:     filepath.Join(t.TempDir(), "jobs"),
		Publish:          record.publish,
		ProgressInterval: time.Second,
		WarmupPrefix: func(_ context.Context, target PrefixWarmupTarget) (bool, error) {
			gotTargetCh <- target
			return true, nil
		},
	})
	t.Cleanup(library.Close)

	library.Refresh(context.Background())
	var target PrefixWarmupTarget
	select {
	case target = <-gotTargetCh:
	case <-time.After(5 * time.Second):
		t.Fatal("timed out waiting for prefix warmup target")
	}
	if target.EndpointAPIKey != "key-123" || target.DefaultEffort != "low" || len(target.Efforts) != 3 {
		t.Fatalf("target = %+v, want apiKey=key-123 default=low efforts=[low high xhigh]", target)
	}
	if target.BeginIdleStep == nil {
		t.Fatal("target.BeginIdleStep is nil")
	}

	release := library.AcquireUse("localmodels-lib-qwen4/qwen4")
	type beginResult struct {
		stepCtx     context.Context
		isPreempted func() bool
		releaseStep func()
		err         error
	}
	unblocked := make(chan beginResult, 1)
	go func() {
		stepCtx, isPreempted, releaseStep, err := target.BeginIdleStep(t.Context(), t.Context())
		unblocked <- beginResult{stepCtx: stepCtx, isPreempted: isPreempted, releaseStep: releaseStep, err: err}
	}()
	select {
	case res := <-unblocked:
		if res.releaseStep != nil {
			res.releaseStep()
		}
		t.Fatalf("BeginIdleStep returned early while lease active: %v", res.err)
	case <-time.After(80 * time.Millisecond):
	}
	release()
	var res beginResult
	select {
	case res = <-unblocked:
		if res.err != nil {
			t.Fatalf("BeginIdleStep after lease release returned %v, want nil", res.err)
		}
		res.releaseStep()
	case <-time.After(5 * time.Second):
		t.Fatal("BeginIdleStep did not wake after AcquireUse lease release")
	}

	// BeginIdleStep immediately cancels stepCtx and marks preempted when a lease is acquired mid-step.
	waitCtx, cancelWait := context.WithTimeout(t.Context(), time.Second)
	stepCtx, isPreempted, releaseStep, err := target.BeginIdleStep(t.Context(), waitCtx)
	cancelWait()
	if err != nil {
		t.Fatalf("BeginIdleStep when idle: %v", err)
	}
	defer releaseStep()
	if stepCtx.Err() != nil {
		t.Fatalf("stepCtx cancelled after waitCtx cancel: %v", stepCtx.Err())
	}
	release2 := library.AcquireUse("localmodels-lib-qwen4/qwen4")
	defer release2()
	select {
	case <-stepCtx.Done():
	case <-time.After(2 * time.Second):
		t.Fatal("BeginIdleStep stepCtx was not cancelled on AcquireUse")
	}
	if !isPreempted() {
		t.Fatal("BeginIdleStep isPreempted = false after AcquireUse, want true")
	}

	// StopAll fence: reconcilePrefixWarmups with stale stopGen must not launch warmups.
	library.mu.Lock()
	staleStopGen := library.stopGen
	library.stopGen++
	clear(library.prefixWarmed)
	library.mu.Unlock()
	snap := library.Snapshot()
	library.reconcilePrefixWarmups(snap, staleStopGen)
	select {
	case extra := <-gotTargetCh:
		t.Fatalf("stale stopGen launched warmup for %+v", extra)
	case <-time.After(80 * time.Millisecond):
	}
}

func TestProbePolyStrataWarmupCapabilities(t *testing.T) {
	t.Run("parses full status payload with bearer auth", func(t *testing.T) {
		var gotAuth string
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if r.URL.Path != "/v1/status" {
				http.NotFound(w, r)
				return
			}
			gotAuth = r.Header.Get("Authorization")
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{
				"all_cached": false,
				"ephemeral_non_evicting": true,
				"last_timings": {"prompt_per_second": 245.5},
				"hardware": {"ram_total_gib": 16.0}
			}`))
		}))
		defer srv.Close()

		caps := ProbePolyStrataWarmupCapabilities(t.Context(), srv.Client(), srv.URL+"/v1", "secret-token")
		if gotAuth != "Bearer secret-token" {
			t.Fatalf("Authorization = %q, want Bearer secret-token", gotAuth)
		}
		if !caps.Probed || caps.AllCached == nil || *caps.AllCached != false || !caps.EphemeralNonEvicting ||
			caps.PromptPerSecond != 245.5 || caps.RAMTotalGiB != 16.0 {
			t.Fatalf("caps = %+v", caps)
		}
	})

	t.Run("parses top-level ram_total_gib", func(t *testing.T) {
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"all_cached": true, "ram_total_gib": 64.0}`))
		}))
		defer srv.Close()

		caps := ProbePolyStrataWarmupCapabilities(t.Context(), srv.Client(), srv.URL, "")
		if !caps.Probed || caps.AllCached == nil || !*caps.AllCached || caps.RAMTotalGiB != 64.0 {
			t.Fatalf("caps = %+v", caps)
		}
	})

	t.Run("rejects non-loopback and unreachable endpoints", func(t *testing.T) {
		if caps := ProbePolyStrataWarmupCapabilities(t.Context(), nil, "http://example.com:8080/v1", ""); caps.Probed {
			t.Fatalf("non-loopback probed = true: %+v", caps)
		}
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
			w.WriteHeader(http.StatusInternalServerError)
		}))
		defer srv.Close()
		if caps := ProbePolyStrataWarmupCapabilities(t.Context(), srv.Client(), srv.URL, ""); caps.Probed {
			t.Fatalf("500 response probed = true: %+v", caps)
		}
	})
}

func TestShouldRunRoomPrefixWarmup(t *testing.T) {
	boolPtr := func(v bool) *bool { return &v }
	const gib = uint64(1024 * 1024 * 1024)

	cases := []struct {
		name       string
		caps       PolyStrataWarmupCapabilities
		hostRAM    uint64
		wantRun    bool
		wantReason string
	}{
		{
			name:       "64GB all_cached true skips",
			caps:       PolyStrataWarmupCapabilities{Probed: true, AllCached: boolPtr(true), PromptPerSecond: 200, RAMTotalGiB: 16},
			hostRAM:    16 * gib,
			wantRun:    false,
			wantReason: "model_all_cached",
		},
		{
			name:       "fast prefill >= 600 skips even if offloaded",
			caps:       PolyStrataWarmupCapabilities{Probed: true, AllCached: boolPtr(false), PromptPerSecond: 600},
			hostRAM:    16 * gib,
			wantRun:    false,
			wantReason: "fast_prefill",
		},
		{
			name:       "16GB offloaded runs",
			caps:       PolyStrataWarmupCapabilities{Probed: true, AllCached: boolPtr(false), PromptPerSecond: 300, RAMTotalGiB: 16},
			hostRAM:    16 * gib,
			wantRun:    true,
			wantReason: "expert_offload",
		},
		{
			name:       "slow prefill < 500 runs when all_cached absent",
			caps:       PolyStrataWarmupCapabilities{Probed: true, PromptPerSecond: 499.9, RAMTotalGiB: 64},
			hostRAM:    64 * gib,
			wantRun:    true,
			wantReason: "slow_prefill",
		},
		{
			name:       "legacy 16GB fallback via caps RAMTotalGiB runs",
			caps:       PolyStrataWarmupCapabilities{Probed: true, RAMTotalGiB: 16},
			hostRAM:    0,
			wantRun:    true,
			wantReason: "low_ram_fallback",
		},
		{
			name:       "legacy 24GB fallback via hostRAMBytes runs",
			caps:       PolyStrataWarmupCapabilities{Probed: true},
			hostRAM:    24 * gib,
			wantRun:    true,
			wantReason: "low_ram_fallback",
		},
		{
			name:       "legacy 64GB skips",
			caps:       PolyStrataWarmupCapabilities{Probed: true, RAMTotalGiB: 64},
			hostRAM:    64 * gib,
			wantRun:    false,
			wantReason: "sufficient_ram_or_unknown",
		},
		{
			name:       "unreachable server falls back to 16GB hostRAM",
			caps:       PolyStrataWarmupCapabilities{Probed: false},
			hostRAM:    16 * gib,
			wantRun:    true,
			wantReason: "low_ram_fallback",
		},
		{
			name:       "unreachable server with unknown RAM skips",
			caps:       PolyStrataWarmupCapabilities{Probed: false},
			hostRAM:    0,
			wantRun:    false,
			wantReason: "sufficient_ram_or_unknown",
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			gotRun, gotReason := ShouldRunRoomPrefixWarmup(tc.caps, tc.hostRAM)
			if gotRun != tc.wantRun || gotReason != tc.wantReason {
				t.Fatalf("ShouldRunRoomPrefixWarmup = (%t, %q), want (%t, %q)", gotRun, gotReason, tc.wantRun, tc.wantReason)
			}
		})
	}
}

func TestLibraryPolyStrataWarmupEndpointAndHostRAM(t *testing.T) {
	fake := newFakeTool(t)
	mPoly := model("poly-room", "loaded")
	mPoly["engine"] = "polystrata"
	mPoly["endpoint"] = map[string]any{"base_url": "http://127.0.0.1:18899/v1", "gateway_model": "localmodels-library/poly-room"}
	doc := status(mPoly)
	doc["host"].(map[string]any)["ram_total_bytes"] = uint64(16 * 1024 * 1024 * 1024)
	fake.write("status.json", doc)

	record := &recorder{}
	library := New(Options{
		Tool:             &fake.tool,
		Environment:      map[string]string{"LOCALMODELS_FAKE_TOOL": "1", "PYTHONHOME": "/elsewhere", "PATH": os.Getenv("PATH")},
		JobDirectory:     filepath.Join(t.TempDir(), "jobs"),
		Publish:          record.publish,
		ProgressInterval: time.Second,
	})
	t.Cleanup(library.Close)

	library.Refresh(context.Background())
	baseURL, _, ok := library.PolyStrataWarmupEndpoint(testPiModel)
	if !ok || baseURL != "http://127.0.0.1:18899/v1" {
		t.Fatalf("PolyStrataWarmupEndpoint(pi_model) = (%q, %t), want http://127.0.0.1:18899/v1", baseURL, ok)
	}
	baseURL, _, ok = library.PolyStrataWarmupEndpoint("poly-room")
	if !ok || baseURL != "http://127.0.0.1:18899/v1" {
		t.Fatalf("PolyStrataWarmupEndpoint(id) = (%q, %t), want http://127.0.0.1:18899/v1", baseURL, ok)
	}
	if _, _, ok := library.PolyStrataWarmupEndpoint("localmodels/other"); ok {
		t.Fatal("unexpected endpoint match for unloaded model")
	}
	if got := library.HostRAMBytes(); got != 16*1024*1024*1024 {
		t.Fatalf("HostRAMBytes = %d, want 16 GiB", got)
	}
}

func TestLibraryBeforeModelTeardownCalledBeforeUnloadAndClose(t *testing.T) {
	fake := newFakeTool(t)
	mPoly := model("poly-teardown", "loaded")
	mPoly["engine"] = "polystrata"
	mPoly["endpoint"] = map[string]any{"base_url": "http://127.0.0.1:18901/v1", "gateway_model": "localmodels-library/poly-teardown"}
	fake.write("status.json", status(mPoly))

	var (
		library           *Library
		teardownCalls     atomic.Int32
		sawLoadedEndpoint atomic.Bool
	)
	record := &recorder{}
	library = New(Options{
		Tool:             &fake.tool,
		Environment:      map[string]string{"LOCALMODELS_FAKE_TOOL": "1", "PYTHONHOME": "/elsewhere", "PATH": os.Getenv("PATH")},
		JobDirectory:     filepath.Join(t.TempDir(), "jobs"),
		Publish:          record.publish,
		RuntimeChanged:   record.runtimeChanged,
		ProgressInterval: time.Second,
		BeforeModelTeardown: func() {
			// Verify the callback runs outside Library.mu and before the unload
			// refreshes the model away from loaded state.
			if library != nil {
				if baseURL, _, ok := library.PolyStrataWarmupEndpoint("poly-teardown"); ok && baseURL == "http://127.0.0.1:18901/v1" {
					sawLoadedEndpoint.Store(true)
				}
			}
			teardownCalls.Add(1)
		},
	})
	t.Cleanup(library.Close)

	library.Refresh(context.Background())
	if teardownCalls.Load() != 0 {
		t.Fatalf("teardownCalls after healthy refresh = %d, want 0", teardownCalls.Load())
	}

	idle, _ := json.Marshal(status(model("poly-teardown", "idle")))
	fake.script("unload", fakeScript{Lines: []fakeLine{{Line: resultLine("poly-teardown")}}, StatusAfter: idle})
	if refusal, answered := library.Act(context.Background(), Action{Name: ActionUnload, Model: "poly-teardown"}, soon()); refusal != nil || !answered {
		t.Fatalf("unload refused=%+v answered=%t", refusal, answered)
	}
	if teardownCalls.Load() < 1 {
		t.Fatalf("BeforeModelTeardown calls on unload = %d, want >= 1", teardownCalls.Load())
	}
	if !sawLoadedEndpoint.Load() {
		t.Fatal("BeforeModelTeardown did not observe loaded endpoint before unload completed (or failed lock re-entry)")
	}

	beforeClose := teardownCalls.Load()
	library.Close()
	if teardownCalls.Load() <= beforeClose {
		t.Fatalf("BeforeModelTeardown was not invoked on Close (before=%d after=%d)", beforeClose, teardownCalls.Load())
	}
}
