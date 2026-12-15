package localmodels

import (
	"bytes"
	"encoding/json"
	"log/slog"
	"os"
	"reflect"
	"slices"
	"strings"
	"testing"
	"time"
	"unicode/utf8"

	wire "github.com/simplexai-labs/linger/contracts-go/runnergateway"
)

// testdata/library-status-dev38.json is what localmodels 0.1.0.dev38 printed
// for library status --json on a Linux computer with one GPU and nothing
// downloaded, with the GPU's UUID zeroed.
func TestMapStatusKeepsTheModelCardOfARealDev38Status(t *testing.T) {
	encoded, err := os.ReadFile("testdata/library-status-dev38.json")
	if err != nil {
		t.Fatal(err)
	}
	// A row with a load record also carries the prefill speed, as
	// round(prompt_tokens_per_second, 1); nothing here has been loaded.
	var document map[string]any
	if err := json.Unmarshal(encoded, &document); err != nil {
		t.Fatal(err)
	}
	rows := document["models"].([]any)
	moe := rows[2].(map[string]any)
	moe["state"], moe["pi_model"] = "idle", "localmodels-library/qwen3-6-35b-a3b"
	moe["tokens_per_second"], moe["prompt_tokens_per_second"] = 151.3, 2840.6
	encoded, err = json.Marshal(document)
	if err != nil {
		t.Fatal(err)
	}

	snapshot, err := mapStatus(encoded, time.Now())
	if err != nil {
		t.Fatal(err)
	}
	if snapshot.ToolVersion != "0.1.0.dev38" || len(snapshot.Models) != 4 {
		t.Fatalf("snapshot = %s, %d models", snapshot.ToolVersion, len(snapshot.Models))
	}
	dense := modelState(snapshot, "qwen3.8-27b:UD-Q4_K_M")
	if dense == nil || dense.Family != "qwen" || dense.Publisher != "Qwen" || dense.Architecture != "dense" ||
		dense.Parameters != "27B" || dense.ActiveParameters != "" || dense.License != "Apache-2.0" ||
		dense.SourceURL != "https://huggingface.co/unsloth/Qwen3.8-27B-GGUF" ||
		!slices.Equal(dense.Capabilities, []string{"vision"}) || !dense.Recommended {
		t.Fatalf("dense model = %+v", dense)
	}
	mixture := modelState(snapshot, "qwen3.6-35b-a3b:UD-Q4_K_M")
	if mixture == nil || mixture.Architecture != "moe" || mixture.Parameters != "35B" || mixture.ActiveParameters != "3B" ||
		mixture.PromptTokensPerSecond == nil || *mixture.PromptTokensPerSecond != 2840.6 ||
		mixture.TokensPerSecond == nil || *mixture.TokensPerSecond != 151.3 || mixture.Recommended {
		t.Fatalf("moe model = %+v", mixture)
	}

	// The snapshot sends the contract's names.
	sent, err := json.Marshal(mixture)
	if err != nil {
		t.Fatal(err)
	}
	var fields map[string]any
	if err := json.Unmarshal(sent, &fields); err != nil {
		t.Fatal(err)
	}
	for _, name := range []string{"family", "publisher", "architecture", "parameters", "active_parameters", "license", "source_url", "capabilities", "prompt_tokens_per_second"} {
		if _, ok := fields[name]; !ok {
			t.Errorf("snapshot model has no %s: %s", name, sent)
		}
	}
}

func TestMapStatusPreservesSubsecondObservedAt(t *testing.T) {
	encoded, err := os.ReadFile("testdata/library-status-dev38.json")
	if err != nil {
		t.Fatal(err)
	}
	var document map[string]any
	if err := json.Unmarshal(encoded, &document); err != nil {
		t.Fatal(err)
	}
	document["observed_at"] = "2026-11-17T20:37:38.25Z"
	encoded, err = json.Marshal(document)
	if err != nil {
		t.Fatal(err)
	}
	snapshot, err := mapStatus(encoded, time.Date(2026, 11, 17, 20, 37, 38, 123456789, time.UTC))
	if err != nil {
		t.Fatal(err)
	}
	if snapshot.ObservedAt != "2026-11-17T20:37:38.25Z" {
		t.Fatalf("observed_at = %q, want 2026-11-17T20:37:38.25Z", snapshot.ObservedAt)
	}
	missing := unavailable(CodeToolFailed, "err", time.Date(2026, 11, 17, 20, 37, 38, 500000000, time.UTC))
	if missing.ObservedAt != "2026-11-17T20:37:38.5Z" {
		t.Fatalf("unavailable observed_at = %q, want 2026-11-17T20:37:38.5Z", missing.ObservedAt)
	}
}

func TestMapStatusKeepsAndSanitizesEngineMetadata(t *testing.T) {
	encoded, err := os.ReadFile("testdata/library-status-dev38.json")
	if err != nil {
		t.Fatal(err)
	}
	var document map[string]any
	if err := json.Unmarshal(encoded, &document); err != nil {
		t.Fatal(err)
	}
	rows := document["models"].([]any)
	first := rows[0].(map[string]any)
	first["engine"] = "polystrata"
	first["engine_label"] = "PolyStrata 0.2.19-poly.1 · CUDA"
	first["concurrency"] = 1
	first["host_ram_bytes"] = 19800000000

	second := rows[1].(map[string]any)
	second["engine"] = "future-engine"
	second["engine_label"] = "FutureEngine"
	second["concurrency"] = 99

	encoded, err = json.Marshal(document)
	if err != nil {
		t.Fatal(err)
	}
	snapshot, err := mapStatus(encoded, time.Now())
	if err != nil {
		t.Fatal(err)
	}
	m0 := snapshot.Models[0]
	if m0.Engine != "polystrata" || m0.EngineLabel != "PolyStrata 0.2.19-poly.1 · CUDA" ||
		m0.Concurrency == nil || *m0.Concurrency != 1 ||
		m0.HostRamBytes == nil || *m0.HostRamBytes != 19800000000 {
		t.Fatalf("model 0 engine metadata = %+v", m0)
	}
	m1 := snapshot.Models[1]
	if m1.Engine != "" || m1.EngineLabel != "FutureEngine" || m1.Concurrency != nil {
		t.Fatalf("model 1 sanitized engine metadata = %+v", m1)
	}
}

func TestMapStatusKeepsAndSanitizesCatalogMetadata(t *testing.T) {
	encoded, err := os.ReadFile("testdata/library-status-dev38.json")
	if err != nil {
		t.Fatal(err)
	}
	var document map[string]any
	if err := json.Unmarshal(encoded, &document); err != nil {
		t.Fatal(err)
	}
	rows := document["models"].([]any)
	first := rows[0].(map[string]any)
	first["fits_now"] = true
	first["group_id"] = "inkling-2-mini"
	first["display_name"] = "Inkling 2 Mini"
	first["suitability_rank"] = 1
	first["best_for_host"] = true
	first["best_for_tier"] = true
	first["quant_method"] = "gsq_rco"
	first["bits_per_weight"] = 3.5
	first["quant_fidelity"] = "high_fidelity_compact"
	first["engine_display_name"] = "PolyStrata"
	first["offload_mode"] = "gpu_resident"
	first["recommendation_reasons"] = []any{"best_quality_for_hardware", "future_reason", "polystrata_engine", "polystrata_engine"}
	first["baseline_comparison"] = map[string]any{
		"reference_quant": "UD-Q4_K_XL", "download_saved_bytes": 6206228070,
		"memory_saved_bytes": 5476083302, "context_delta_tokens": -1024,
	}
	first["quality_score"] = 53
	first["estimated_tokens_per_second"] = 95.0

	// Malformed or newer values drop the field, never the snapshot.
	second := rows[1].(map[string]any)
	second["fits_now"] = "yes"
	second["group_id"] = "Not A Slug"
	second["suitability_rank"] = 0
	second["best_for_host"] = 1
	second["best_for_tier"] = "yes"
	second["quant_method"] = "future_method"
	second["bits_per_weight"] = "3.5"
	second["quant_fidelity"] = "future_tier"
	second["engine_display_name"] = "FutureEngine"
	second["offload_mode"] = 7
	second["recommendation_reasons"] = []any{"future_reason"}
	second["baseline_comparison"] = map[string]any{"reference_quant": "UD-Q4_K_XL", "download_saved_bytes": -1}
	second["quality_score"] = nil
	second["estimated_tokens_per_second"] = nil

	encoded, err = json.Marshal(document)
	if err != nil {
		t.Fatal(err)
	}
	snapshot, err := mapStatus(encoded, time.Now())
	if err != nil {
		t.Fatal(err)
	}
	m0 := snapshot.Models[0]
	if m0.FitsNow == nil || !*m0.FitsNow || m0.GroupID != "inkling-2-mini" || m0.DisplayName != "Inkling 2 Mini" ||
		m0.SuitabilityRank == nil || *m0.SuitabilityRank != 1 || m0.BestForHost == nil || !*m0.BestForHost ||
		m0.BestForTier == nil || !*m0.BestForTier ||
		m0.QuantMethod != "gsq_rco" || m0.BitsPerWeight == nil || *m0.BitsPerWeight != 3.5 ||
		m0.QuantFidelity != "high_fidelity_compact" || m0.EngineDisplayName != "PolyStrata" ||
		m0.OffloadMode != "gpu_resident" || m0.QualityScore == nil || *m0.QualityScore != 53 ||
		m0.EstimatedTokensPerSecond == nil || *m0.EstimatedTokensPerSecond != 95 {
		t.Fatalf("model 0 catalog metadata = %+v", m0)
	}
	if !slices.Equal(m0.RecommendationReasons, []string{"best_quality_for_hardware", "polystrata_engine"}) {
		t.Fatalf("model 0 reasons = %v", m0.RecommendationReasons)
	}
	if !reflect.DeepEqual(m0.BaselineComparison, &wire.LocalModelBaselineComparison{
		ReferenceQuant: "UD-Q4_K_XL", DownloadSavedBytes: 6206228070, MemorySavedBytes: 5476083302, ContextDeltaTokens: -1024,
	}) {
		t.Fatalf("model 0 baseline = %+v", m0.BaselineComparison)
	}
	m1 := snapshot.Models[1]
	if m1.FitsNow != nil || m1.GroupID != "" || m1.SuitabilityRank != nil || m1.BestForHost != nil || m1.BestForTier != nil ||
		m1.QuantMethod != "" || m1.BitsPerWeight != nil || m1.QuantFidelity != "" || m1.EngineDisplayName != "" ||
		m1.OffloadMode != "" || m1.RecommendationReasons != nil || m1.BaselineComparison != nil ||
		m1.QualityScore != nil || m1.EstimatedTokensPerSecond != nil {
		t.Fatalf("model 1 sanitized catalog metadata = %+v", m1)
	}
}

func TestMapStatusPreservesExternalHolders(t *testing.T) {
	encoded, err := os.ReadFile("testdata/library-status-dev38.json")
	if err != nil {
		t.Fatal(err)
	}
	var document map[string]any
	if err := json.Unmarshal(encoded, &document); err != nil {
		t.Fatal(err)
	}
	pools := document["pools"].([]any)
	gpuPool := pools[0].(map[string]any)
	gpuPool["external_holders"] = []any{
		map[string]any{"name": " msedge ", "bytes": float64(188743680), "pids": []any{float64(1234)}},
		map[string]any{"name": "   ", "bytes": float64(100)},
	}

	encoded, err = json.Marshal(document)
	if err != nil {
		t.Fatal(err)
	}
	snapshot, err := mapStatus(encoded, time.Now())
	if err != nil {
		t.Fatal(err)
	}
	if len(snapshot.Pools) < 2 {
		t.Fatalf("expected at least 2 pools, got %d", len(snapshot.Pools))
	}
	pool0 := snapshot.Pools[0]
	if len(pool0.ExternalHolders) != 1 {
		t.Fatalf("expected 1 external holder, got %d: %+v", len(pool0.ExternalHolders), pool0.ExternalHolders)
	}
	holder := pool0.ExternalHolders[0]
	if holder.Name != "msedge" || holder.Bytes != 188743680 {
		t.Fatalf("unexpected external holder: %+v", holder)
	}

	if pool1 := snapshot.Pools[1]; pool1.ExternalHolders != nil {
		t.Fatalf("expected no external holders on pool 1, got %+v", pool1.ExternalHolders)
	}
	out, err := json.Marshal(snapshot.Pools[1])
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(out), "external_holders") {
		t.Fatalf("pool without external holders encoded the field: %s", out)
	}
}

func TestMapStatusKeepsReportedEmptyExternalHolders(t *testing.T) {
	for name, reported := range map[string][]any{
		"empty":       {},
		"blank names": {map[string]any{"name": "  ", "bytes": float64(100)}},
	} {
		t.Run(name, func(t *testing.T) {
			encoded, err := os.ReadFile("testdata/library-status-dev38.json")
			if err != nil {
				t.Fatal(err)
			}
			var document map[string]any
			if err := json.Unmarshal(encoded, &document); err != nil {
				t.Fatal(err)
			}
			document["pools"].([]any)[0].(map[string]any)["external_holders"] = reported
			encoded, err = json.Marshal(document)
			if err != nil {
				t.Fatal(err)
			}
			snapshot, err := mapStatus(encoded, time.Now())
			if err != nil {
				t.Fatal(err)
			}
			pool0 := snapshot.Pools[0]
			if pool0.ExternalHolders == nil || len(pool0.ExternalHolders) != 0 {
				t.Fatalf("expected a non-nil empty list, got %#v", pool0.ExternalHolders)
			}
			out, err := json.Marshal(pool0)
			if err != nil {
				t.Fatal(err)
			}
			if !strings.Contains(string(out), `"external_holders":[]`) {
				t.Fatalf("reported empty list was not encoded as []: %s", out)
			}
		})
	}
}

func TestMapStatusDropsMalformedExternalHolders(t *testing.T) {
	encoded, err := os.ReadFile("testdata/library-status-dev38.json")
	if err != nil {
		t.Fatal(err)
	}
	baseline, err := mapStatus(encoded, time.Now())
	if err != nil {
		t.Fatal(err)
	}
	var document map[string]any
	if err := json.Unmarshal(encoded, &document); err != nil {
		t.Fatal(err)
	}
	document["pools"].([]any)[0].(map[string]any)["external_holders"] = []any{
		map[string]any{"name": "negative", "bytes": -1},
		map[string]any{"name": "fraction", "bytes": 1.5},
		map[string]any{"name": 123, "bytes": 10},
		json.RawMessage(`{"name":"sentinel","bytes":18446744073709551615}`),
		map[string]any{"name": "msedge", "bytes": 42},
	}
	encoded, err = json.Marshal(document)
	if err != nil {
		t.Fatal(err)
	}
	snapshot, err := mapStatus(encoded, time.Now())
	if err != nil {
		t.Fatal(err)
	}
	want := []wire.LocalModelPoolExternalHolder{
		{Name: "sentinel", Bytes: 9007199254740991},
		{Name: "msedge", Bytes: 42},
	}
	if !reflect.DeepEqual(snapshot.Pools[0].ExternalHolders, want) {
		t.Fatalf("external holders = %+v, want %+v", snapshot.Pools[0].ExternalHolders, want)
	}
	if len(snapshot.Models) != len(baseline.Models) || len(snapshot.Pools) != len(baseline.Pools) ||
		!reflect.DeepEqual(snapshot.Pools[1:], baseline.Pools[1:]) {
		t.Fatalf("malformed holders changed the rest of the snapshot")
	}
}

func TestMapStatusSanitizesHostAndModelStorage(t *testing.T) {
	encoded, err := os.ReadFile("testdata/library-status-dev38.json")
	if err != nil {
		t.Fatal(err)
	}
	var document map[string]any
	if err := json.Unmarshal(encoded, &document); err != nil {
		t.Fatal(err)
	}
	host := document["host"].(map[string]any)
	host["models_dir"] = "  /home/alice/.simplexai/runtime/localmodels/models/models  "
	host["models_dir_exists"] = true

	rows := document["models"].([]any)
	// Row 0 is absent: storage must always be cleared even if present in JSON.
	absentRow := rows[0].(map[string]any)
	absentRow["state"] = "absent"
	absentRow["storage"] = map[string]any{
		"dir": "/home/alice/models", "primary_path": "/home/alice/models/a.gguf",
		"dedicated_dir": false, "disk_bytes": 100, "files_present": true,
		"files": []any{map[string]any{"path": "/home/alice/models/a.gguf", "role": "weights", "size_bytes": 100, "present": true, "shared": false}},
	}

	// Row 1 is idle: trims/clips paths, clamps negatives, drops empty file paths, coerces unknown role.
	idleRow := rows[1].(map[string]any)
	idleRow["state"] = "idle"
	idleRow["storage"] = map[string]any{
		"dir":           "  /home/alice/models  ",
		"primary_path":  "  /home/alice/models/qwen.gguf  ",
		"dedicated_dir": false,
		"disk_bytes":    -42,
		"files_present": true,
		"files": []any{
			map[string]any{"path": "  /home/alice/models/qwen.gguf ", "role": "weights", "size_bytes": 1234, "present": true, "shared": false},
			map[string]any{"path": "   ", "role": "mmproj", "size_bytes": 10, "present": true, "shared": false},
			map[string]any{"path": "/home/alice/models/assets/extra.bin", "role": "future_role", "size_bytes": -9, "present": false, "shared": true},
		},
	}

	// Row 2 is idle with empty files after dropping blank paths: storage becomes nil.
	emptyRow := rows[2].(map[string]any)
	emptyRow["state"] = "idle"
	emptyRow["storage"] = map[string]any{
		"dir": "/home/alice/models", "primary_path": "/home/alice/models/empty.gguf",
		"dedicated_dir": false, "disk_bytes": 0, "files_present": false,
		"files": []any{map[string]any{"path": "   ", "role": "weights", "size_bytes": 0, "present": false, "shared": false}},
	}

	encoded, err = json.Marshal(document)
	if err != nil {
		t.Fatal(err)
	}
	snapshot, err := mapStatus(encoded, time.Now())
	if err != nil {
		t.Fatal(err)
	}
	if snapshot.Host == nil || snapshot.Host.ModelsDir != "/home/alice/.simplexai/runtime/localmodels/models/models" ||
		snapshot.Host.ModelsDirExists == nil || !*snapshot.Host.ModelsDirExists {
		t.Fatalf("host storage = %+v", snapshot.Host)
	}
	if snapshot.Models[0].Storage != nil {
		t.Fatalf("absent model kept storage: %+v", snapshot.Models[0].Storage)
	}
	got := snapshot.Models[1].Storage
	want := &wire.LocalModelStorage{
		Dir:          "/home/alice/models",
		PrimaryPath:  "/home/alice/models/qwen.gguf",
		DedicatedDir: false,
		DiskBytes:    0,
		FilesPresent: true,
		Files: []wire.LocalModelStorageFile{
			{Path: "/home/alice/models/qwen.gguf", Role: "weights", SizeBytes: 1234, Present: true, Shared: false},
			{Path: "/home/alice/models/assets/extra.bin", Role: "other", SizeBytes: 0, Present: false, Shared: true},
		},
	}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("sanitized storage = %+v, want %+v", got, want)
	}
	if snapshot.Models[2].Storage != nil {
		t.Fatalf("model with no valid storage files kept storage: %+v", snapshot.Models[2].Storage)
	}
}

func TestMapStatusPreservesAndSanitizesElasticAdmissionFields(t *testing.T) {
	encoded, err := os.ReadFile("testdata/library-status-dev38.json")
	if err != nil {
		t.Fatal(err)
	}
	var document map[string]any
	if err := json.Unmarshal(encoded, &document); err != nil {
		t.Fatal(err)
	}
	rows := document["models"].([]any)
	first := rows[0].(map[string]any)
	first["state"] = "loaded"
	first["minimum_memory_bytes"] = float64(4_000_000_000)
	first["degraded"] = true
	first["requested_posture"] = map[string]any{"context_tokens": float64(65536), "slots": float64(2), "kv_cache_quant": "f16"}
	first["effective_posture"] = map[string]any{"context_tokens": float64(32768), "slots": float64(1), "kv_cache_quant": "q8_0"}
	first["degradation_reason"] = "reduced_context"
	first["memory_pressure_warning"] = map[string]any{
		"level": "soft", "pool": "unified", "free_bytes": float64(2_000_000_000), "budget_bytes": float64(12_000_000_000),
	}
	first["oom_retries"] = float64(1)
	first["forced"] = true

	second := rows[1].(map[string]any)
	second["state"] = "failed"
	second["error"] = map[string]any{
		"code": "LOAD_NO_ROOM", "detail": "short", "pool": "gpu:0",
		"need_bytes": float64(10_000_000_000), "free_bytes": float64(6_000_000_000),
		"shortfall_bytes": float64(4_000_000_000), "can_force": true,
	}

	third := rows[2].(map[string]any)
	third["state"] = "loaded"
	third["degradation_reason"] = "future_reason"
	third["requested_posture"] = map[string]any{"context_tokens": float64(0), "slots": float64(1)}
	third["effective_posture"] = map[string]any{"context_tokens": float64(16384), "slots": float64(1), "kv_cache_quant": "unknown_kv"}
	third["memory_pressure_warning"] = map[string]any{"level": "critical", "pool": "gpu:0", "free_bytes": float64(1), "budget_bytes": float64(2)}
	third["oom_retries"] = float64(0)
	third["forced"] = false

	encoded, err = json.Marshal(document)
	if err != nil {
		t.Fatal(err)
	}
	snapshot, err := mapStatus(encoded, time.Now())
	if err != nil {
		t.Fatal(err)
	}
	m0 := snapshot.Models[0]
	if m0.MinimumMemoryBytes == nil || *m0.MinimumMemoryBytes != 4_000_000_000 ||
		m0.Degraded == nil || !*m0.Degraded ||
		m0.RequestedPosture == nil || m0.RequestedPosture.ContextTokens != 65536 || m0.RequestedPosture.Slots != 2 || m0.RequestedPosture.KvCacheQuant != "f16" ||
		m0.EffectivePosture == nil || m0.EffectivePosture.ContextTokens != 32768 || m0.EffectivePosture.Slots != 1 || m0.EffectivePosture.KvCacheQuant != "q8_0" ||
		m0.DegradationReason != "reduced_context" ||
		m0.MemoryPressureWarning == nil || m0.MemoryPressureWarning.Level != "soft" || m0.MemoryPressureWarning.Pool != "unified" ||
		m0.OomRetries == nil || *m0.OomRetries != 1 ||
		m0.Forced == nil || !*m0.Forced {
		t.Fatalf("model 0 elastic fields = %+v", m0)
	}
	m1 := snapshot.Models[1]
	if m1.Error == nil || m1.Error.Code != "LOAD_NO_ROOM" || m1.Error.Pool != "gpu:0" ||
		m1.Error.NeedBytes == nil || *m1.Error.NeedBytes != 10_000_000_000 ||
		m1.Error.FreeBytes == nil || *m1.Error.FreeBytes != 6_000_000_000 ||
		m1.Error.ShortfallBytes == nil || *m1.Error.ShortfallBytes != 4_000_000_000 ||
		m1.Error.CanForce == nil || !*m1.Error.CanForce {
		t.Fatalf("model 1 error room fields = %+v", m1.Error)
	}
	m2 := snapshot.Models[2]
	if m2.DegradationReason != "" || m2.RequestedPosture != nil ||
		m2.EffectivePosture == nil || m2.EffectivePosture.KvCacheQuant != "" ||
		m2.MemoryPressureWarning != nil || m2.OomRetries != nil || m2.Forced != nil {
		t.Fatalf("model 2 sanitized elastic fields = %+v", m2)
	}

	var event libraryEvent
	if err := json.Unmarshal([]byte(`{"event":"error","code":"LOAD_NO_ROOM","pool":"unified","need_bytes":12000,"free_bytes":9000,"shortfall_bytes":3000,"can_force":true}`), &event); err != nil {
		t.Fatal(err)
	}
	refusal := event.refusal()
	if refusal.Code != "LOAD_NO_ROOM" || refusal.Pool != "unified" ||
		refusal.NeedBytes == nil || *refusal.NeedBytes != 12000 ||
		refusal.FreeBytes == nil || *refusal.FreeBytes != 9000 ||
		refusal.ShortfallBytes == nil || *refusal.ShortfallBytes != 3000 ||
		refusal.CanForce == nil || !*refusal.CanForce {
		t.Fatalf("refusal = %+v", refusal)
	}
	cause := event.cause()
	if cause == nil || cause.ShortfallBytes == nil || *cause.ShortfallBytes != 3000 || cause.CanForce == nil || !*cause.CanForce {
		t.Fatalf("cause = %+v", cause)
	}
}

func TestMapStatusMacOSUnifiedDualEngine(t *testing.T) {
	payload := `{
		"schema": "localmodels.library-status/v1",
		"tool_version": "0.1.0.dev104",
		"observed_at": "2026-12-02T12:00:00Z",
		"host": {
			"platform": "darwin",
			"arch": "arm64",
			"os_label": "macOS 15.4 · Apple M4 Max",
			"engine_label": "llama.cpp b12588 · Metal + PolyStrata 0.2.20-poly.9 · Metal",
			"ram_total_bytes": 68719476736,
			"gpus": []
		},
		"pools": [
			{
				"id": "unified",
				"kind": "unified",
				"total_bytes": 51539607552,
				"used_bytes": 26164568756,
				"holders": [
					{"kind": "model", "id": "inkling-2-mini-q4-poly:UD-Q4_K_XL", "name": "Inkling 2 Mini (UD-Q4_K_XL)", "bytes": 26164568756}
				]
			}
		],
		"models": [
			{
				"id": "inkling-2-mini:UD-Q4_K_M",
				"name": "Inkling 2 Mini (UD-Q4_K_M)",
				"quant": "UD-Q4_K_M",
				"state": "idle",
				"engine": "llama.cpp",
				"engine_label": "llama.cpp b12588 · Metal",
				"fit": "unified",
				"pool": "unified",
				"recommended": true,
				"download_bytes": 17252349088,
				"memory_bytes": 26164568756,
				"minimum_memory_bytes": 19847946932,
				"context_tokens": 204800,
				"vision": true,
				"capabilities": ["vision", "coding"],
				"pi_model": "localmodels-lib-inkling-2-mini/Inkling-2-Mini",
				"source_url": "https://huggingface.co/ThinkingMachines/Inkling-2-Mini-GGUF",
				"availability": {"downloadable": true}
			},
			{
				"id": "inkling-2-mini-q4-poly:UD-Q4_K_XL",
				"name": "Inkling 2 Mini (UD-Q4_K_XL)",
				"quant": "UD-Q4_K_XL",
				"state": "loaded",
				"engine": "polystrata",
				"engine_label": "PolyStrata 0.2.20-poly.9 · Metal",
				"fit": "unified",
				"pool": "unified",
				"concurrency": 1,
				"download_bytes": 18100000000,
				"memory_bytes": 26164568756,
				"minimum_memory_bytes": 19847946932,
				"context_tokens": 204800,
				"vision": true,
				"capabilities": ["vision", "coding"],
				"pi_model": "localmodels-lib-inkling-2-mini-q4-poly/Inkling-2-Mini",
				"endpoint": {
					"base_url": "http://127.0.0.1:18201/v1",
					"gateway_model": "Inkling-2-Mini"
				},
				"pi_spec": {
					"provider": "localmodels-lib-inkling-2-mini-q4-poly",
					"model": "Inkling-2-Mini",
					"pi_model": "localmodels-lib-inkling-2-mini-q4-poly/Inkling-2-Mini",
					"name": "Inkling 2 Mini (UD-Q4_K_XL)",
					"api": "openai-completions",
					"base_url": "http://127.0.0.1:18201/v1",
					"context_tokens": 204800,
					"vision": true,
					"efforts": ["low", "medium", "high"],
					"default_effort": "medium"
				},
				"source_url": "https://huggingface.co/ThinkingMachines/Inkling-2-Mini-GGUF",
				"availability": {"downloadable": true}
			}
		]
	}`

	snapshot, specs, err := mapStatusWithSpecs([]byte(payload), time.Now())
	if err != nil {
		t.Fatalf("mapStatusWithSpecs: %v", err)
	}
	if snapshot.Host == nil || snapshot.Host.Platform != "darwin" || snapshot.Host.Arch != "arm64" {
		t.Fatalf("host = %+v", snapshot.Host)
	}
	if len(snapshot.Pools) != 1 || snapshot.Pools[0].ID != "unified" || snapshot.Pools[0].Kind != "unified" {
		t.Fatalf("pools = %+v", snapshot.Pools)
	}
	llama := modelState(snapshot, "inkling-2-mini:UD-Q4_K_M")
	if llama == nil || llama.Engine != "llama.cpp" || llama.Fit != "unified" || llama.Pool != "unified" || !llama.Recommended || llama.HostRamBytes != nil {
		t.Fatalf("llama model = %+v", llama)
	}
	poly := modelState(snapshot, "inkling-2-mini-q4-poly:UD-Q4_K_XL")
	if poly == nil || poly.Engine != "polystrata" || poly.EngineLabel != "PolyStrata 0.2.20-poly.9 · Metal" ||
		poly.Fit != "unified" || poly.Pool != "unified" || poly.HostRamBytes != nil ||
		poly.Concurrency == nil || *poly.Concurrency != 1 ||
		poly.Endpoint == nil || poly.Endpoint.BaseURL != "http://127.0.0.1:18201/v1" {
		t.Fatalf("polystrata model = %+v", poly)
	}
	if len(specs) != 1 || specs[0].Provider != "localmodels-lib-inkling-2-mini-q4-poly" ||
		specs[0].PiModel != "localmodels-lib-inkling-2-mini-q4-poly/Inkling-2-Mini" || !specs[0].Vision {
		t.Fatalf("polystrata pi_specs = %+v", specs)
	}
}

func TestMapStatusIsolatesIncompatibleRowsAndPools(t *testing.T) {
	encoded, err := os.ReadFile("testdata/library-status-dev38.json")
	if err != nil {
		t.Fatal(err)
	}
	var document map[string]any
	if err := json.Unmarshal(encoded, &document); err != nil {
		t.Fatal(err)
	}

	// Add an unknown future pool (npu:0) and a malformed pool alongside healthy pools.
	pools := document["pools"].([]any)
	pools = append(pools,
		map[string]any{"id": "npu:0", "total_bytes": float64(8 << 30), "used_bytes": float64(0), "holders": []any{}},
		map[string]any{"id": "gpu:9", "total_bytes": "bad-number"},
	)
	document["pools"] = pools

	// Mix healthy rows with incompatible/future rows across all failure modes.
	rows := document["models"].([]any)
	healthyCount := len(rows)
	baseRow := func() map[string]any {
		raw, _ := json.Marshal(rows[0])
		var cp map[string]any
		_ = json.Unmarshal(raw, &cp)
		return cp
	}

	compatRow := baseRow()
	compatRow["id"] = "future-upgrading-compat:Q4"
	compatRow["state"] = "upgrading"
	compatRow["compat_state"] = "loading"

	unknownStateRow := baseRow()
	unknownStateRow["id"] = "future-unknown-state:Q4"
	unknownStateRow["state"] = "upgrading"

	unknownFitRow := baseRow()
	unknownFitRow["id"] = "future-npu-fit:Q4"
	unknownFitRow["fit"] = "npu"

	unknownPoolRow := baseRow()
	unknownPoolRow["id"] = "future-npu-pool:Q4"
	unknownPoolRow["pool"] = "npu:0"

	badSourceURLRow := baseRow()
	badSourceURLRow["id"] = "future-hf-scheme:Q4"
	badSourceURLRow["source_url"] = "hf://org/model"

	oversizedPiModelRow := baseRow()
	oversizedPiModelRow["id"] = "future-long-pi:Q4"
	oversizedPiModelRow["pi_model"] = strings.Repeat("a", 201)

	invalidIDRow := baseRow()
	invalidIDRow["id"] = "../escape-model"

	typeDriftRow := baseRow()
	typeDriftRow["id"] = "future-type-drift:Q4"
	typeDriftRow["download_bytes"] = "not-a-uint64"

	rows = append(rows,
		compatRow,
		unknownStateRow,
		unknownFitRow,
		unknownPoolRow,
		badSourceURLRow,
		oversizedPiModelRow,
		invalidIDRow,
		typeDriftRow,
	)
	document["models"] = rows

	payload, err := json.Marshal(document)
	if err != nil {
		t.Fatal(err)
	}

	var logBuf bytes.Buffer
	prevLogger := slog.Default()
	slog.SetDefault(slog.New(slog.NewJSONHandler(&logBuf, &slog.HandlerOptions{Level: slog.LevelWarn})))
	defer slog.SetDefault(prevLogger)

	snapshot, err := mapStatus(payload, time.Now())
	if err != nil {
		t.Fatalf("mapStatus aborted whole snapshot on incompatible row/pool: %v", err)
	}
	if len(snapshot.Pools) != 2 {
		t.Fatalf("healthy pools = %d, want 2: %+v", len(snapshot.Pools), snapshot.Pools)
	}
	if len(snapshot.Models) != healthyCount+1 {
		t.Fatalf("surviving models = %d, want %d", len(snapshot.Models), healthyCount+1)
	}
	mapped := modelState(snapshot, "future-upgrading-compat:Q4")
	if mapped == nil || mapped.State != "loading" {
		t.Fatalf("compat_state model = %+v, want state=loading", mapped)
	}
	for _, skippedID := range []string{
		"future-unknown-state:Q4",
		"future-npu-fit:Q4",
		"future-npu-pool:Q4",
		"future-hf-scheme:Q4",
		"future-long-pi:Q4",
		"../escape-model",
		"future-type-drift:Q4",
	} {
		if modelState(snapshot, skippedID) != nil {
			t.Errorf("incompatible model %q should have been skipped", skippedID)
		}
	}
	logs := logBuf.String()
	if !strings.Contains(logs, "local_models.row_skipped_incompatible") {
		t.Errorf("expected local_models.row_skipped_incompatible warning in logs, got %s", logs)
	}
	if !strings.Contains(logs, "local_models.pool_skipped_incompatible") {
		t.Errorf("expected local_models.pool_skipped_incompatible warning in logs, got %s", logs)
	}
	if !strings.Contains(logs, "future-type-drift:Q4") || !strings.Contains(logs, "npu:0") {
		t.Errorf("expected skipped identifiers in warning logs, got %s", logs)
	}
}

func TestMapStatusEngineMlxAndFutureEngineWireSafety(t *testing.T) {
	encoded, err := os.ReadFile("testdata/library-status-dev38.json")
	if err != nil {
		t.Fatal(err)
	}
	var document map[string]any
	if err := json.Unmarshal(encoded, &document); err != nil {
		t.Fatal(err)
	}
	rows := document["models"].([]any)

	mlxRow := rows[0].(map[string]any)
	mlxRow["engine"] = "mlx"
	mlxRow["engine_label"] = "MLX 0.25 · Metal"
	mlxRow["engine_display_name"] = "MLX"

	futureWithLabel := rows[1].(map[string]any)
	futureWithLabel["engine"] = "vllm"
	futureWithLabel["engine_label"] = "vLLM 0.9 · CUDA"

	futureNoLabel := rows[2].(map[string]any)
	futureNoLabel["engine"] = "sglang"
	delete(futureNoLabel, "engine_label")

	futureUnsafe := rows[3].(map[string]any)
	futureUnsafe["engine"] = "bad\x00engine"
	delete(futureUnsafe, "engine_label")

	payload, err := json.Marshal(document)
	if err != nil {
		t.Fatal(err)
	}
	snapshot, err := mapStatus(payload, time.Now())
	if err != nil {
		t.Fatalf("mapStatus: %v", err)
	}
	if snapshot.Models[0].Engine != "mlx" || snapshot.Models[0].EngineLabel != "MLX 0.25 · Metal" || snapshot.Models[0].EngineDisplayName != "MLX" {
		t.Fatalf("mlx row = %+v", snapshot.Models[0])
	}
	if snapshot.Models[1].Engine != "" || snapshot.Models[1].EngineLabel != "vLLM 0.9 · CUDA" {
		t.Fatalf("future engine with label = %+v", snapshot.Models[1])
	}
	if snapshot.Models[2].Engine != "" || snapshot.Models[2].EngineLabel != "sglang" {
		t.Fatalf("future engine without label = %+v", snapshot.Models[2])
	}
	if snapshot.Models[3].Engine != "" || snapshot.Models[3].EngineLabel != "" {
		t.Fatalf("unsafe future engine = %+v", snapshot.Models[3])
	}
}

func TestMapStatusUnknownErrorCodePreservesRefusalMetadata(t *testing.T) {
	encoded, err := os.ReadFile("testdata/library-status-dev38.json")
	if err != nil {
		t.Fatal(err)
	}
	var document map[string]any
	if err := json.Unmarshal(encoded, &document); err != nil {
		t.Fatal(err)
	}
	rows := document["models"].([]any)
	row0 := rows[0].(map[string]any)
	row0["state"] = "failed"
	row0["error"] = map[string]any{
		"code":            "FUTURE_KV_CACHE_EXHAUSTED",
		"detail":          "Not enough VRAM for KV cache",
		"cause":           "FUTURE_CAUSE",
		"path":            "/tmp/ignored",
		"pool":            "gpu:0",
		"need_bytes":      float64(12_000_000_000),
		"free_bytes":      float64(8_000_000_000),
		"shortfall_bytes": float64(4_000_000_000),
		"can_force":       true,
	}
	row1 := rows[1].(map[string]any)
	row1["state"] = "failed"
	row1["error"] = map[string]any{
		"code":       "FUTURE_NPU_FULL",
		"pool":       "npu:0",
		"need_bytes": float64(6_000_000_000),
		"free_bytes": float64(2_000_000_000),
		"can_force":  false,
	}

	payload, err := json.Marshal(document)
	if err != nil {
		t.Fatal(err)
	}
	snapshot, err := mapStatus(payload, time.Now())
	if err != nil {
		t.Fatalf("mapStatus: %v", err)
	}
	err0 := snapshot.Models[0].Error
	if err0 == nil || err0.Code != "UNKNOWN_ERROR" || err0.Cause != "" || err0.Path != "" ||
		err0.Detail != "Not enough VRAM for KV cache" || err0.Pool != "gpu:0" ||
		err0.NeedBytes == nil || *err0.NeedBytes != 12_000_000_000 ||
		err0.FreeBytes == nil || *err0.FreeBytes != 8_000_000_000 ||
		err0.ShortfallBytes == nil || *err0.ShortfallBytes != 4_000_000_000 ||
		err0.CanForce == nil || !*err0.CanForce {
		t.Fatalf("unknown error code dropped refusal metadata: %+v", err0)
	}
	err1 := snapshot.Models[1].Error
	if err1 == nil || err1.Code != "UNKNOWN_ERROR" || err1.Pool != "" ||
		err1.NeedBytes == nil || *err1.NeedBytes != 6_000_000_000 ||
		err1.FreeBytes == nil || *err1.FreeBytes != 2_000_000_000 ||
		err1.CanForce == nil || *err1.CanForce {
		t.Fatalf("unknown error code with invalid pool = %+v", err1)
	}

	var event libraryEvent
	if err := json.Unmarshal([]byte(`{"event":"error","code":"FUTURE_KV_CACHE_EXHAUSTED","pool":"gpu:0","need_bytes":12000,"free_bytes":8000,"shortfall_bytes":4000,"can_force":true}`), &event); err != nil {
		t.Fatal(err)
	}
	cause := event.cause()
	if cause == nil || cause.Code != "UNKNOWN_ERROR" || cause.Pool != "gpu:0" ||
		cause.NeedBytes == nil || *cause.NeedBytes != 12000 ||
		cause.FreeBytes == nil || *cause.FreeBytes != 8000 ||
		cause.ShortfallBytes == nil || *cause.ShortfallBytes != 4000 ||
		cause.CanForce == nil || !*cause.CanForce {
		t.Fatalf("unknown event cause = %+v", cause)
	}
}

func TestMapStatusPreservesMemoryShortfallOnDownloadableNonFittingModels(t *testing.T) {
	encoded, err := os.ReadFile("testdata/library-status-dev38.json")
	if err != nil {
		t.Fatal(err)
	}
	var document map[string]any
	if err := json.Unmarshal(encoded, &document); err != nil {
		t.Fatal(err)
	}
	rows := document["models"].([]any)

	// Download-only absent model: downloadable=true, fit=none, MEMORY_INSUFFICIENT reason preserved.
	downloadOnly := rows[0].(map[string]any)
	downloadOnly["state"] = "absent"
	downloadOnly["fit"] = "none"
	delete(downloadOnly, "pool")
	downloadOnly["availability"] = map[string]any{
		"downloadable": true,
		"reason": map[string]any{
			"code":        "MEMORY_INSUFFICIENT",
			"memory_kind": "vram",
			"need_bytes":  float64(24 << 30),
			"have_bytes":  float64(8 << 30),
		},
	}

	// Standby downloaded model: state=idle, fit=none, NO_ROOM_TO_LOAD + MEMORY_INSUFFICIENT preserved.
	standby := rows[1].(map[string]any)
	standby["state"] = "idle"
	standby["fit"] = "none"
	delete(standby, "pool")
	standby["note"] = map[string]any{"code": "NO_ROOM_TO_LOAD"}
	standby["availability"] = map[string]any{
		"downloadable": true,
		"reason": map[string]any{
			"code":        "MEMORY_INSUFFICIENT",
			"memory_kind": "ram",
			"need_bytes":  float64(32 << 30),
			"have_bytes":  float64(16 << 30),
		},
	}

	// Fitting downloadable model with a stale non-memory reason: reason is stripped.
	fitting := rows[2].(map[string]any)
	fitting["state"] = "absent"
	fitting["fit"] = "gpu"
	fitting["pool"] = "gpu:0"
	fitting["availability"] = map[string]any{
		"downloadable": true,
		"reason":       map[string]any{"code": "PLATFORM_UNSUPPORTED"},
	}

	// Legacy/blocked model: downloadable=false keeps sanitized reason.
	blocked := rows[3].(map[string]any)
	blocked["state"] = "absent"
	blocked["fit"] = "none"
	delete(blocked, "pool")
	blocked["availability"] = map[string]any{
		"downloadable": false,
		"reason": map[string]any{
			"code":       "DISK_INSUFFICIENT",
			"need_bytes": float64(48 << 30),
			"have_bytes": float64(10 << 30),
		},
	}

	cloneRow := func(src any, id string) map[string]any {
		raw, _ := json.Marshal(src)
		var cp map[string]any
		_ = json.Unmarshal(raw, &cp)
		cp["id"] = id
		return cp
	}

	// Cross-case 1: downloadable=true, fit=none with non-memory reason must strip Reason
	// so it never leaks a false hostBlocker or violates the wire contract.
	nonMemoryOnFitNone := cloneRow(rows[0], "dl-fit-none-driver:Q4")
	nonMemoryOnFitNone["state"] = "absent"
	nonMemoryOnFitNone["fit"] = "none"
	delete(nonMemoryOnFitNone, "pool")
	nonMemoryOnFitNone["availability"] = map[string]any{
		"downloadable": true,
		"reason": map[string]any{
			"code": "DRIVER_UPDATE_REQUIRED",
		},
	}

	// Cross-case 2: downloadable=true, fit=gpu with stale MEMORY_INSUFFICIENT must strip Reason
	// so fitting models are never misclassified as download_only.
	staleMemoryOnFitting := cloneRow(rows[0], "dl-fit-gpu-stale-mem:Q4")
	staleMemoryOnFitting["state"] = "absent"
	staleMemoryOnFitting["fit"] = "gpu"
	staleMemoryOnFitting["pool"] = "gpu:0"
	staleMemoryOnFitting["availability"] = map[string]any{
		"downloadable": true,
		"reason": map[string]any{
			"code":        "MEMORY_INSUFFICIENT",
			"memory_kind": "vram",
			"need_bytes":  float64(24 << 30),
			"have_bytes":  float64(8 << 30),
		},
	}
	document["models"] = append(rows, nonMemoryOnFitNone, staleMemoryOnFitting)

	encoded, err = json.Marshal(document)
	if err != nil {
		t.Fatal(err)
	}
	snapshot, err := mapStatus(encoded, time.Now())
	if err != nil {
		t.Fatal(err)
	}

	m0 := snapshot.Models[0]
	if !m0.Availability.Downloadable || m0.Fit != "none" || m0.Availability.Reason == nil ||
		m0.Availability.Reason.Code != "MEMORY_INSUFFICIENT" ||
		m0.Availability.Reason.MemoryKind != "vram" ||
		m0.Availability.Reason.NeedBytes == nil || *m0.Availability.Reason.NeedBytes != 24<<30 ||
		m0.Availability.Reason.HaveBytes == nil || *m0.Availability.Reason.HaveBytes != 8<<30 {
		t.Fatalf("download-only model = %+v, reason = %+v", m0, m0.Availability.Reason)
	}

	m1 := snapshot.Models[1]
	if m1.State != "idle" || m1.Fit != "none" || m1.Note == nil || m1.Note.Code != "NO_ROOM_TO_LOAD" ||
		!m1.Availability.Downloadable || m1.Availability.Reason == nil ||
		m1.Availability.Reason.Code != "MEMORY_INSUFFICIENT" || m1.Availability.Reason.MemoryKind != "ram" {
		t.Fatalf("standby model = %+v, reason = %+v", m1, m1.Availability.Reason)
	}

	m2 := snapshot.Models[2]
	if !m2.Availability.Downloadable || m2.Availability.Reason != nil {
		t.Fatalf("fitting model should strip stale non-memory reason, got %+v", m2.Availability.Reason)
	}

	m3 := snapshot.Models[3]
	if m3.Availability.Downloadable || m3.Availability.Reason == nil || m3.Availability.Reason.Code != "DISK_INSUFFICIENT" {
		t.Fatalf("blocked model = %+v, reason = %+v", m3, m3.Availability.Reason)
	}

	m4 := modelState(snapshot, "dl-fit-none-driver:Q4")
	if m4 == nil || !m4.Availability.Downloadable || m4.Fit != "none" || m4.Availability.Reason != nil {
		t.Fatalf("downloadable fit=none non-memory reason should be stripped, got %+v", m4)
	}

	m5 := modelState(snapshot, "dl-fit-gpu-stale-mem:Q4")
	if m5 == nil || !m5.Availability.Downloadable || m5.Fit != "gpu" || m5.Availability.Reason != nil {
		t.Fatalf("downloadable fitting model stale MEMORY_INSUFFICIENT should be stripped, got %+v", m5)
	}
}

func TestMapStatusGuardsEmptyAndOversizedNameAndQuant(t *testing.T) {
	encoded, err := os.ReadFile("testdata/library-status-dev38.json")
	if err != nil {
		t.Fatal(err)
	}
	var document map[string]any
	if err := json.Unmarshal(encoded, &document); err != nil {
		t.Fatal(err)
	}
	rows := document["models"].([]any)
	cloneRow := func(src any, id string) map[string]any {
		raw, _ := json.Marshal(src)
		var cp map[string]any
		_ = json.Unmarshal(raw, &cp)
		cp["id"] = id
		return cp
	}

	emptyBoth := cloneRow(rows[0], "empty-both:Q4")
	emptyBoth["name"] = ""
	emptyBoth["quant"] = ""
	delete(emptyBoth, "display_name")

	whitespaceWithDisplay := cloneRow(rows[0], "whitespace-display:Q4")
	whitespaceWithDisplay["name"] = "   \t\n  "
	whitespaceWithDisplay["display_name"] = "Fallback Display Name"
	whitespaceWithDisplay["quant"] = "   "

	oversized := cloneRow(rows[0], "oversized-fields:Q8")
	oversized["name"] = strings.Repeat("N", 240)
	oversized["quant"] = strings.Repeat("Q", 80)

	document["models"] = []any{emptyBoth, whitespaceWithDisplay, oversized}
	payload, err := json.Marshal(document)
	if err != nil {
		t.Fatal(err)
	}
	snapshot, err := mapStatus(payload, time.Now())
	if err != nil {
		t.Fatalf("mapStatus: %v", err)
	}
	if len(snapshot.Models) != 3 {
		t.Fatalf("len(snapshot.Models) = %d, want 3", len(snapshot.Models))
	}

	m0 := modelState(snapshot, "empty-both:Q4")
	if m0 == nil || m0.Name != "empty-both:Q4" || m0.Quant != "unknown" {
		t.Fatalf("emptyBoth sanitized = %+v", m0)
	}
	m1 := modelState(snapshot, "whitespace-display:Q4")
	if m1 == nil || m1.Name != "Fallback Display Name" || m1.Quant != "unknown" {
		t.Fatalf("whitespaceWithDisplay sanitized = %+v", m1)
	}
	m2 := modelState(snapshot, "oversized-fields:Q8")
	if m2 == nil || utf8.RuneCountInString(m2.Name) != 200 || utf8.RuneCountInString(m2.Quant) != 64 {
		t.Fatalf("oversized sanitized = %+v", m2)
	}

	// checkModel also rejects empty, whitespace-only, or oversized name/quant directly.
	validBase := wire.LocalModel{
		ID:    "qwen3-4b:Q4_K_M",
		Name:  "Qwen3 4B",
		Quant: "Q4_K_M",
		Fit:   "gpu",
		Pool:  "gpu:0",
		State: "idle",
	}
	if err := checkModel(validBase); err != nil {
		t.Fatalf("checkModel(validBase) = %v, want nil", err)
	}
	invalidCases := []struct {
		name      string
		mutate    func(*wire.LocalModel)
		wantField string
	}{
		{name: "empty_name", mutate: func(m *wire.LocalModel) { m.Name = "" }, wantField: "name"},
		{name: "whitespace_name", mutate: func(m *wire.LocalModel) { m.Name = "   " }, wantField: "name"},
		{name: "oversized_name", mutate: func(m *wire.LocalModel) { m.Name = strings.Repeat("a", 201) }, wantField: "name"},
		{name: "empty_quant", mutate: func(m *wire.LocalModel) { m.Quant = "" }, wantField: "quant"},
		{name: "whitespace_quant", mutate: func(m *wire.LocalModel) { m.Quant = "\t " }, wantField: "quant"},
		{name: "oversized_quant", mutate: func(m *wire.LocalModel) { m.Quant = strings.Repeat("q", 65) }, wantField: "quant"},
	}
	for _, tc := range invalidCases {
		t.Run(tc.name, func(t *testing.T) {
			candidate := validBase
			tc.mutate(&candidate)
			err := checkModel(candidate)
			if err == nil || !strings.Contains(err.Error(), tc.wantField) {
				t.Fatalf("checkModel(%s) = %v, want error mentioning %q", tc.name, err, tc.wantField)
			}
		})
	}
}

func TestMapStatusRejectsTotalRowDropAndAllowsEmptyCatalog(t *testing.T) {
	now := time.Date(2026, 12, 12, 0, 0, 0, 0, time.UTC)

	t.Run("all_raw_rows_invalid_returns_error", func(t *testing.T) {
		raw := []byte(`{
			"schema": "localmodels.library-status/v1",
			"tool_version": "0.2.1",
			"observed_at": "2026-12-12T00:00:00Z",
			"host": {"platform": "linux", "arch": "x86_64", "os_label": "Linux", "engine_label": "llama.cpp", "ram_total_bytes": 17179869184, "disk_free_bytes": 10737418240, "gpus": []},
			"pools": [],
			"models": [
				{"id": "bad-1", "fit": "npu", "state": "future_unknown"},
				{"id": "bad-2", "download_bytes": "not-a-number"}
			]
		}`)
		if _, _, err := mapStatusWithSpecs(raw, now); err == nil || !strings.Contains(err.Error(), "dropped all 2 model rows") {
			t.Fatalf("mapStatusWithSpecs(all invalid) err = %v, want total row-drop error", err)
		}
	})

	t.Run("empty_raw_models_array_succeeds", func(t *testing.T) {
		raw := []byte(`{
			"schema": "localmodels.library-status/v1",
			"tool_version": "0.2.1",
			"observed_at": "2026-12-12T00:00:00Z",
			"host": {"platform": "linux", "arch": "x86_64", "os_label": "Linux", "engine_label": "llama.cpp", "ram_total_bytes": 17179869184, "disk_free_bytes": 10737418240, "gpus": []},
			"pools": [],
			"models": []
		}`)
		snap, _, err := mapStatusWithSpecs(raw, now)
		if err != nil {
			t.Fatalf("mapStatusWithSpecs(empty) err = %v, want nil", err)
		}
		if !snap.Available || len(snap.Models) != 0 {
			t.Fatalf("mapStatusWithSpecs(empty) = %+v, want Available=true with 0 models", snap)
		}
	})

	t.Run("mixed_valid_and_invalid_rows_keeps_valid", func(t *testing.T) {
		raw := []byte(`{
			"schema": "localmodels.library-status/v1",
			"tool_version": "0.2.1",
			"observed_at": "2026-12-12T00:00:00Z",
			"host": {"platform": "linux", "arch": "x86_64", "os_label": "Linux", "engine_label": "llama.cpp", "ram_total_bytes": 17179869184, "disk_free_bytes": 10737418240, "gpus": []},
			"pools": [{"id": "system", "total_bytes": 17179869184, "used_bytes": 0, "holders": []}],
			"models": [
				{"id": "bad-1", "fit": "npu", "state": "future_unknown"},
				{"id": "good-1:Q4", "name": "Good", "quant": "Q4", "fit": "system", "pool": "system", "state": "idle", "availability": {"downloadable": true}}
			]
		}`)
		snap, _, err := mapStatusWithSpecs(raw, now)
		if err != nil {
			t.Fatalf("mapStatusWithSpecs(mixed) err = %v, want nil", err)
		}
		if len(snap.Models) != 1 || snap.Models[0].ID != "good-1:Q4" {
			t.Fatalf("mapStatusWithSpecs(mixed) models = %+v, want [good-1:Q4]", snap.Models)
		}
	})
}

func TestMapStatusParsesMemoryReclaimFieldsAndDropsPIDs(t *testing.T) {
	now := time.Date(2026, 12, 15, 10, 0, 0, 0, time.UTC)
	raw := []byte(`{
		"schema": "localmodels.library-status/v1",
		"tool_version": "0.1.0.dev120",
		"observed_at": "2026-12-15T10:00:00Z",
		"snapshot_id": "0123456789abcdef0123456789abcdef",
		"snapshot_expires_at": "2026-12-15T10:01:00Z",
		"host": {"platform": "linux", "arch": "x86_64", "os_label": "Linux", "engine_label": "llama.cpp", "ram_total_bytes": 34359738368, "disk_free_bytes": 10737418240, "gpus": []},
		"pools": [{
			"id": "system",
			"total_bytes": 34359738368,
			"used_bytes": 10737418240,
			"holders": [],
			"external_holders": [
				{
					"app_id": "app_0123456789abcdef",
					"name": "Google Chrome",
					"bytes": 4294967296,
					"ram_bytes": 4000000000,
					"vram_bytes": 294967296,
					"process_count": 14,
					"can_close": true,
					"block_reason": null,
					"category": "browser",
					"pids": [101, 102, 103]
				},
				{
					"app_id": "app_fedcba9876543210",
					"name": "WSL VM",
					"bytes": 2147483648,
					"can_close": false,
					"block_reason": "wsl_vm",
					"category": "vm_container"
				},
				{
					"name": "Legacy Holder",
					"bytes": 536870912
				}
			]
		}],
		"models": []
	}`)

	snap, err := mapStatus(raw, now)
	if err != nil {
		t.Fatalf("mapStatus() error = %v", err)
	}
	if snap.SnapshotID != "0123456789abcdef0123456789abcdef" || snap.SnapshotExpiresAt != "2026-12-15T10:01:00Z" {
		t.Fatalf("snapshot metadata = (%q, %q)", snap.SnapshotID, snap.SnapshotExpiresAt)
	}
	holders := snap.Pools[0].ExternalHolders
	if len(holders) != 3 {
		t.Fatalf("len(external_holders) = %d, want 3", len(holders))
	}
	chrome := holders[0]
	if chrome.AppID != "app_0123456789abcdef" || chrome.Name != "Google Chrome" || chrome.Bytes != 4294967296 ||
		chrome.RamBytes == nil || *chrome.RamBytes != 4000000000 ||
		chrome.VramBytes == nil || *chrome.VramBytes != 294967296 ||
		chrome.ProcessCount == nil || *chrome.ProcessCount != 14 ||
		chrome.CanClose == nil || !*chrome.CanClose ||
		chrome.BlockReason != "" || chrome.Category != "browser" {
		t.Fatalf("chrome holder = %+v", chrome)
	}
	wsl := holders[1]
	if wsl.CanClose == nil || *wsl.CanClose || wsl.BlockReason != "wsl_vm" || wsl.Category != "vm_container" {
		t.Fatalf("wsl holder = %+v", wsl)
	}
	legacy := holders[2]
	if legacy.Name != "Legacy Holder" || legacy.Bytes != 536870912 || legacy.AppID != "" || legacy.CanClose != nil {
		t.Fatalf("legacy holder = %+v", legacy)
	}
	encoded, err := json.Marshal(snap)
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(encoded), `"pids"`) || strings.Contains(string(encoded), "101") {
		t.Fatalf("raw pids leaked onto wire snapshot: %s", encoded)
	}
}

func TestMapStatusIgnoresMalformedOptionalMemoryMetadata(t *testing.T) {
	doc := `{"schema":"localmodels.library-status/v1","tool_version":"1.0","snapshot_id":42,"snapshot_expires_at":true,
		"host":{"platform":"linux","arch":"x86_64","os_label":"Linux","engine_label":"llama.cpp","gpus":[]},
		"pools":[{"id":"system","total_bytes":5000,"used_bytes":1000,"holders":[],"external_holders":[{
			"name":"Editor","bytes":1000,"app_id":false,"ram_bytes":-1,"vram_bytes":"invalid","process_count":10001,
			"can_close":null,"block_reason":"bad value","category":9
		}]}],"models":[]}`
	snapshot, err := mapStatus([]byte(doc), time.Now())
	if err != nil {
		t.Fatal(err)
	}
	want := []wire.LocalModelPoolExternalHolder{{Name: "Editor", Bytes: 1000}}
	if snapshot.SnapshotID != "" || snapshot.SnapshotExpiresAt != "" || len(snapshot.Pools) != 1 || !reflect.DeepEqual(snapshot.Pools[0].ExternalHolders, want) {
		t.Fatalf("malformed optional fields affected snapshot: %+v", snapshot)
	}
}
