package localmodels

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
)

const telemetryPromptSecret = "SECRET_PROMPT_TEXT_SHOULD_NOT_LEAK"
const telemetryNextTokenSecret = "SECRET_NEXT_TOKEN_SHOULD_NOT_LEAK"
const telemetryAPIKey = "telemetry-secret-key"

func TestScrapeEngineTelemetryStripsPromptsAndParsesMetrics(t *testing.T) {
	var hits atomic.Int32
	var authHits atomic.Int32
	var missingAuth atomic.Int32
	engine := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		hits.Add(1)
		if r.Header.Get("Authorization") == "Bearer "+telemetryAPIKey {
			authHits.Add(1)
		} else if r.Header.Get("Authorization") == "" {
			missingAuth.Add(1)
		}
		switch r.URL.Path {
		case "/slots":
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`[
				{"id":0,"is_processing":true,"n_ctx":4096,"n_past":12,"n_decoded":3,"t_token_generation":18.5,"prompt":"` + telemetryPromptSecret + `","next_token":[{"text":"` + telemetryNextTokenSecret + `"}]},
				{"id":1,"is_processing":false,"n_ctx":2048}
			]`))
		case "/metrics":
			w.Header().Set("Content-Type", "text/plain")
			_, _ = w.Write([]byte(`# HELP llamacpp:prompt_tokens_total processed prompt tokens
# TYPE llamacpp:prompt_tokens_total counter
llamacpp:requests_processing 2
llamacpp:requests_deferred 1
llamacpp:prompt_tokens_total 120
llamacpp:tokens_predicted_total 45
llamacpp:prompt_seconds_total 1.5
llamacpp:tokens_predicted_seconds_total 0.25
llamacpp:kv_cache_usage_ratio{id="0"} 0.125
llamacpp:n_busy_slots_per_decode 1
`))
		default:
			http.NotFound(w, r)
		}
	}))
	t.Cleanup(engine.Close)

	fake := newFakeTool(t)
	keyFile := filepath.Join(t.TempDir(), "api-key")
	if err := os.WriteFile(keyFile, []byte(telemetryAPIKey+"\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	writeRuntimeIndex(t, fake.state, map[string]any{
		"schema": runtimeIndexSchemaV1,
		"models": []any{
			map[string]any{
				"id":                    testModel,
				"state":                 "loaded",
				"pool":                  "gpu:0",
				"engine":                "llama.cpp",
				"base_url":              engine.URL + "/v1",
				"health_url":            engine.URL + "/health",
				"slots_url":             engine.URL + "/slots",
				"metrics_url":           engine.URL + "/metrics",
				"metrics_requires_auth": true,
				"api_key_file":          keyFile,
			},
		},
	})
	library := &Library{toolHandle: NewToolHandle(&fake.tool)}
	snapshot, err := library.ScrapeEngineTelemetry(context.Background())
	if err != nil {
		t.Fatalf("scrape failed: %v", err)
	}
	if calls := recordedCalls(fake); len(calls) != 0 {
		t.Fatalf("expected 0 Python executions, got %v", calls)
	}
	if hits.Load() != 2 || authHits.Load() != 2 || missingAuth.Load() != 0 {
		t.Fatalf("hits=%d auth=%d missing=%d", hits.Load(), authHits.Load(), missingAuth.Load())
	}
	if !snapshot.Available || len(snapshot.Models) != 1 {
		t.Fatalf("unexpected snapshot: %+v", snapshot)
	}
	model := snapshot.Models[0]
	if model.ID != testModel || model.Engine != "llama.cpp" || model.Pool != "gpu:0" || model.Basis != EngineTelemetryBasisRuntimeIndex {
		t.Fatalf("unexpected model identity: %+v", model)
	}
	if !model.SlotsAvailable || !model.MetricsAvailable || model.Slots == nil || model.Metrics == nil {
		t.Fatalf("expected both scrapes, got %+v", model)
	}
	if model.Slots.TotalSlots != 2 || model.Slots.BusySlots != 1 || model.Slots.IdleSlots != 1 || len(model.Slots.Slots) != 2 {
		t.Fatalf("unexpected slot totals: %+v", model.Slots)
	}
	slot := model.Slots.Slots[0]
	if slot.ID != 0 || !slot.IsProcessing || slot.NCtx == nil || *slot.NCtx != 4096 || slot.NPast == nil || *slot.NPast != 12 || slot.NDecoded == nil || *slot.NDecoded != 3 || slot.TTokenGeneration == nil || *slot.TTokenGeneration != 18.5 {
		t.Fatalf("unexpected slot: %+v", slot)
	}
	assertFloat(t, model.Metrics.RequestsProcessing, 2)
	assertFloat(t, model.Metrics.RequestsDeferred, 1)
	assertFloat(t, model.Metrics.PromptTokensTotal, 120)
	assertFloat(t, model.Metrics.TokensPredictedTotal, 45)
	assertFloat(t, model.Metrics.PromptSecondsTotal, 1.5)
	assertFloat(t, model.Metrics.TokensPredictedSecondsTotal, 0.25)
	assertFloat(t, model.Metrics.KVCacheUsageRatio, 0.125)
	assertFloat(t, model.Metrics.NBusySlotsPerDecode, 1)
	encoded, err := json.Marshal(snapshot)
	if err != nil {
		t.Fatal(err)
	}
	text := string(encoded)
	if strings.Contains(text, telemetryPromptSecret) || strings.Contains(text, telemetryNextTokenSecret) || strings.Contains(text, telemetryAPIKey) {
		t.Fatalf("snapshot retained private text: %s", text)
	}
}

func TestScrapeEngineTelemetryFailClosedAndFailOpen(t *testing.T) {
	t.Run("non_loopback", func(t *testing.T) {
		fake := newFakeTool(t)
		writeRuntimeIndex(t, fake.state, map[string]any{
			"schema": runtimeIndexSchemaV1,
			"models": []any{map[string]any{
				"id":          testModel,
				"state":       "loaded",
				"engine":      "llama.cpp",
				"base_url":    "http://10.255.255.1:9/v1",
				"slots_url":   "http://10.255.255.1:9/slots",
				"metrics_url": "http://10.255.255.1:9/metrics",
			}},
		})
		library := &Library{toolHandle: NewToolHandle(&fake.tool)}
		snapshot, err := library.ScrapeEngineTelemetry(context.Background())
		if err != nil {
			t.Fatal(err)
		}
		if len(snapshot.Models) != 1 || snapshot.Models[0].SlotsReason != "non_loopback" || snapshot.Models[0].MetricsReason != "non_loopback" || snapshot.Available {
			t.Fatalf("expected fail-closed non-loopback, got %+v", snapshot.Models)
		}
	})

	t.Run("not_supported", func(t *testing.T) {
		engine := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			http.NotFound(w, r)
		}))
		t.Cleanup(engine.Close)
		fake := newFakeTool(t)
		writeRuntimeIndex(t, fake.state, map[string]any{
			"schema": runtimeIndexSchemaV1,
			"models": []any{map[string]any{
				"id":          testModel,
				"state":       "loaded",
				"engine":      "llama.cpp",
				"base_url":    engine.URL + "/v1",
				"slots_url":   engine.URL + "/slots",
				"metrics_url": engine.URL + "/metrics",
			}},
		})
		snapshot, err := (&Library{toolHandle: NewToolHandle(&fake.tool)}).ScrapeEngineTelemetry(context.Background())
		if err != nil {
			t.Fatal(err)
		}
		model := snapshot.Models[0]
		if model.SlotsAvailable || model.MetricsAvailable || model.SlotsReason != "not_supported" || model.MetricsReason != "not_supported" || snapshot.Available {
			t.Fatalf("expected fail-open 404, got %+v", model)
		}
	})

	t.Run("mlx_not_exposed_and_strata_derives_metrics_only", func(t *testing.T) {
		var slotsHits atomic.Int32
		var metricsHits atomic.Int32
		engine := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			switch r.URL.Path {
			case "/slots":
				slotsHits.Add(1)
				w.WriteHeader(http.StatusOK)
			case "/metrics":
				metricsHits.Add(1)
				w.Header().Set("Content-Type", "application/json")
				_, _ = w.Write([]byte(`{"engine":{"model":"Strata-Model","max_context":65536},"live":{"state":"idle","queued":0},"prompt":"` + telemetryPromptSecret + `"}`))
			default:
				http.NotFound(w, r)
			}
		}))
		t.Cleanup(engine.Close)
		fake := newFakeTool(t)
		writeRuntimeIndex(t, fake.state, map[string]any{
			"schema": runtimeIndexSchemaV1,
			"models": []any{
				map[string]any{
					"id": "strata-model:Q4", "state": "loaded", "engine": "strata",
					"base_url": engine.URL + "/v1", "slots_url": nil, "metrics_url": nil,
				},
				map[string]any{
					"id": "mlx-model:4bit", "state": "loaded", "engine": "mlx",
					"base_url": engine.URL + "/v1", "slots_url": nil, "metrics_url": nil,
				},
			},
		})
		snapshot, err := (&Library{toolHandle: NewToolHandle(&fake.tool)}).ScrapeEngineTelemetry(context.Background())
		if err != nil {
			t.Fatal(err)
		}
		if slotsHits.Load() != 0 || metricsHits.Load() != 1 {
			t.Fatalf("slotsHits=%d metricsHits=%d, want 0 and 1", slotsHits.Load(), metricsHits.Load())
		}
		if len(snapshot.Models) != 2 {
			t.Fatalf("expected 2 models, got %+v", snapshot.Models)
		}
		for _, model := range snapshot.Models {
			switch model.ID {
			case "mlx-model:4bit":
				if model.SlotsReason != "not_exposed" || model.MetricsReason != "not_exposed" || model.SlotsAvailable || model.MetricsAvailable {
					t.Fatalf("expected fail-open not_exposed for mlx, got %+v", model)
				}
			case "strata-model:Q4":
				if model.SlotsAvailable || model.SlotsReason != "not_exposed" || !model.MetricsAvailable || model.PolyStrata == nil || model.Basis != EngineTelemetryBasisDerivedStrata {
					t.Fatalf("expected derived strata metrics, got %+v", model)
				}
			}
		}
		encoded, err := json.Marshal(snapshot)
		if err != nil {
			t.Fatal(err)
		}
		if strings.Contains(string(encoded), telemetryPromptSecret) {
			t.Fatalf("polystrata snapshot leaked prompt text: %s", string(encoded))
		}
	})
}

func TestScrapeEngineTelemetryLibraryFallbackDerivesLlama(t *testing.T) {
	var slotsHits atomic.Int32
	var metricsHits atomic.Int32
	engine := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "Bearer "+telemetryAPIKey {
			t.Errorf("derived llama scrape missing bearer, got %q", r.Header.Get("Authorization"))
		}
		switch r.URL.Path {
		case "/slots":
			slotsHits.Add(1)
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"total_slots":1,"busy_slots":0,"idle_slots":1,"slots":[{"id":3,"is_processing":false,"n_ctx":1024,"prompt":"` + telemetryPromptSecret + `"}]}`))
		case "/metrics":
			metricsHits.Add(1)
			_, _ = w.Write([]byte("llamacpp:requests_processing 0\n"))
		default:
			http.NotFound(w, r)
		}
	}))
	t.Cleanup(engine.Close)

	fake := newFakeTool(t)
	deploy := t.TempDir()
	if err := os.WriteFile(filepath.Join(deploy, "api-key"), []byte(telemetryAPIKey), 0o600); err != nil {
		t.Fatal(err)
	}
	writeDiskModelRecord(t, fake.state, "qwen.json", makeDiskModelRecord(testModel, "loaded", testPiModel, engine.URL+"/v1", "Qwen3-4B-Q4_K_M", deploy))
	if err := os.WriteFile(filepath.Join(fake.state, runtimeIndexFilename), []byte(`{"schema":"localmodels.runtime-index/v99"}`), 0o600); err != nil {
		t.Fatal(err)
	}
	snapshot, err := (&Library{toolHandle: NewToolHandle(&fake.tool)}).ScrapeEngineTelemetry(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	if slotsHits.Load() != 1 || metricsHits.Load() != 1 {
		t.Fatalf("derived endpoints not scraped slots=%d metrics=%d", slotsHits.Load(), metricsHits.Load())
	}
	if len(snapshot.Models) != 1 || snapshot.Models[0].Basis != EngineTelemetryBasisDerivedLlama || !snapshot.Models[0].SlotsAvailable {
		t.Fatalf("unexpected derived snapshot: %+v", snapshot.Models)
	}
	encoded, err := json.Marshal(snapshot)
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(encoded), telemetryPromptSecret) {
		t.Fatal("derived slots scrape retained prompt text")
	}
	if snapshot.Models[0].Slots.TotalSlots != 1 || snapshot.Models[0].Slots.Slots[0].ID != 3 {
		t.Fatalf("wrapper slot totals not honored: %+v", snapshot.Models[0].Slots)
	}
}

func TestScrapeEngineTelemetryKeyFileSendsAuthWhenRequiredFlagIsFalse(t *testing.T) {
	var auth atomic.Bool
	engine := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		auth.Store(r.Header.Get("Authorization") == "Bearer "+telemetryAPIKey)
		w.WriteHeader(http.StatusNoContent)
	}))
	t.Cleanup(engine.Close)
	fake := newFakeTool(t)
	keyFile := filepath.Join(t.TempDir(), "api-key")
	if err := os.WriteFile(keyFile, []byte(telemetryAPIKey), 0o600); err != nil {
		t.Fatal(err)
	}
	writeRuntimeIndex(t, fake.state, map[string]any{
		"schema": runtimeIndexSchemaV1,
		"models": []any{map[string]any{
			"id": testModel, "state": "loaded", "engine": "llama.cpp",
			"base_url": engine.URL + "/v1", "slots_url": engine.URL + "/slots", "metrics_url": engine.URL + "/metrics",
			"metrics_requires_auth": false, "api_key_file": keyFile,
		}},
	})
	_, err := (&Library{toolHandle: NewToolHandle(&fake.tool)}).ScrapeEngineTelemetry(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	if !auth.Load() {
		t.Fatal("expected bearer because a key file is configured")
	}
}

func TestScrapeEngineTelemetryHostMismatchAndInvalidSlots(t *testing.T) {
	t.Run("host_mismatch", func(t *testing.T) {
		var hits atomic.Int32
		other := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
			hits.Add(1)
			w.WriteHeader(http.StatusOK)
		}))
		t.Cleanup(other.Close)
		engine := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
			w.WriteHeader(http.StatusOK)
		}))
		t.Cleanup(engine.Close)
		fake := newFakeTool(t)
		writeRuntimeIndex(t, fake.state, map[string]any{
			"schema": runtimeIndexSchemaV1,
			"models": []any{map[string]any{
				"id": testModel, "state": "loaded", "engine": "llama.cpp",
				"base_url": engine.URL + "/v1", "slots_url": other.URL + "/slots", "metrics_url": engine.URL + "/metrics",
			}},
		})
		snapshot, err := (&Library{toolHandle: NewToolHandle(&fake.tool)}).ScrapeEngineTelemetry(context.Background())
		if err != nil {
			t.Fatal(err)
		}
		if hits.Load() != 0 || snapshot.Models[0].SlotsReason != "host_mismatch" {
			t.Fatalf("hits=%d model=%+v", hits.Load(), snapshot.Models[0])
		}
	})

	t.Run("null_slots_are_not_available", func(t *testing.T) {
		engine := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if r.URL.Path == "/slots" {
				_, _ = w.Write([]byte("null"))
				return
			}
			_, _ = w.Write([]byte("llamacpp:requests_processing 1\n"))
		}))
		t.Cleanup(engine.Close)
		fake := newFakeTool(t)
		writeRuntimeIndex(t, fake.state, map[string]any{
			"schema": runtimeIndexSchemaV1,
			"models": []any{map[string]any{
				"id": testModel, "state": "loaded", "engine": "llama.cpp",
				"base_url": engine.URL + "/v1", "slots_url": engine.URL + "/slots", "metrics_url": engine.URL + "/metrics",
			}},
		})
		snapshot, err := (&Library{toolHandle: NewToolHandle(&fake.tool)}).ScrapeEngineTelemetry(context.Background())
		if err != nil {
			t.Fatal(err)
		}
		model := snapshot.Models[0]
		if model.SlotsAvailable || model.SlotsReason != "parse_error" {
			t.Fatalf("null slots treated as available: %+v", model)
		}
	})

	t.Run("valid_index_ignores_stale_library_record", func(t *testing.T) {
		var hits atomic.Int32
		stale := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
			hits.Add(1)
			w.WriteHeader(http.StatusOK)
		}))
		t.Cleanup(stale.Close)
		fake := newFakeTool(t)
		writeRuntimeIndex(t, fake.state, map[string]any{
			"schema": runtimeIndexSchemaV1,
			"models": []any{},
		})
		writeDiskModelRecord(t, fake.state, "stale.json", makeDiskModelRecord(testModel, "loaded", testPiModel, stale.URL+"/v1", "Qwen3-4B-Q4_K_M", t.TempDir()))
		snapshot, err := (&Library{toolHandle: NewToolHandle(&fake.tool)}).ScrapeEngineTelemetry(context.Background())
		if err != nil {
			t.Fatal(err)
		}
		if hits.Load() != 0 || len(snapshot.Models) != 0 {
			t.Fatalf("stale library record scraped hits=%d models=%d", hits.Load(), len(snapshot.Models))
		}
	})
}

func assertFloat(t *testing.T, got *float64, want float64) {
	t.Helper()
	if got == nil || *got != want {
		t.Fatalf("got %v, want %v", got, want)
	}
}
