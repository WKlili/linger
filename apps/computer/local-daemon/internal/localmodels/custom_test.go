package localmodels

import (
	"context"
	"encoding/json"
	"math"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"

	wire "github.com/simplexai-labs/linger/contracts-go/runnergateway"
)

func TestInPiCatalogGatesCustomModelsUntilVerifiedOrLoaded(t *testing.T) {
	base := wire.LocalModel{
		ID:      "custom.hf.bartowski--qwen2.5-7b-instruct-gguf:Q4_K_M",
		Origin:  "custom",
		PiModel: "localmodels-library/custom.hf.bartowski--qwen2.5-7b-instruct-gguf:Q4_K_M",
		State:   "idle",
	}
	if InPiCatalog(base) {
		t.Fatal("untested idle custom model must not enter Pi catalog")
	}
	untested := base
	untested.Verification = &wire.LocalModelVerification{Status: "untested"}
	if InPiCatalog(untested) {
		t.Fatal("explicitly untested custom model must not enter Pi catalog")
	}
	failed := base
	failed.Verification = &wire.LocalModelVerification{Status: "failed"}
	if InPiCatalog(failed) {
		t.Fatal("failed verification custom model must not enter Pi catalog")
	}
	running := base
	running.Verification = &wire.LocalModelVerification{Status: "running"}
	if InPiCatalog(running) {
		t.Fatal("smoke-testing custom model must not enter Pi catalog")
	}
	verified := base
	verified.Verification = &wire.LocalModelVerification{Status: "verified"}
	if !InPiCatalog(verified) {
		t.Fatal("verified idle custom model should enter Pi catalog")
	}
	loaded := base
	loaded.State = "loaded"
	if !InPiCatalog(loaded) {
		t.Fatal("loaded custom model should enter Pi catalog")
	}
	stopped := base
	stopped.State = "failed"
	stopped.Verification = &wire.LocalModelVerification{Status: "verified"}
	stopped.Error = &wire.LocalModelError{Code: "HUB_AUTH_REQUIRED"}
	if InPiCatalog(stopped) {
		t.Fatal("stopped custom download must not enter Pi catalog")
	}
}

func TestToolArgumentsCustomAndSmokeTest(t *testing.T) {
	tool := Tool{BaseDirectory: "/models"}
	dlArgs := tool.arguments(Action{
		Name: ActionCustomDownload,
		CustomDownload: &wire.LocalModelCustomDownloadInput{
			Hub: "huggingface", RepoID: "bartowski/Qwen", VariantID: "Q4_K_M",
			Token: "hf_SecretTokenValue1234567890",
		},
	})
	joined := strings.Join(dlArgs, " ")
	if strings.Contains(joined, "hf_SecretTokenValue") {
		t.Fatalf("token leaked into argv: %s", joined)
	}
	if !strings.Contains(joined, "library custom download --config-stdin --base-dir /models --jsonl") {
		t.Fatalf("unexpected custom download args: %v", dlArgs)
	}

	smokeArgs := tool.arguments(Action{Name: ActionSmokeTest, Model: "custom.hf.a--b:Q4_K_M", ContextTokens: 2048})
	if !strings.Contains(strings.Join(smokeArgs, " "), "library smoke-test custom.hf.a--b:Q4_K_M --ctx 2048 --base-dir /models --jsonl") {
		t.Fatalf("unexpected smoke-test args: %v", smokeArgs)
	}

	loadArgs := tool.arguments(Action{Name: ActionLoad, Model: "custom.hf.a--b:Q4_K_M", Force: true, ContextTokens: 2048})
	if !strings.Contains(strings.Join(loadArgs, " "), "library load custom.hf.a--b:Q4_K_M --force --ctx 2048 --base-dir /models --jsonl") {
		t.Fatalf("unexpected load args: %v", loadArgs)
	}
}

func TestMapStatusSanitizesCustomVerificationAndRedactsLog(t *testing.T) {
	longLog := "auth failed with hf_AbCdEfGhIjKlMnOpQrStUvWxYz012345 " + strings.Repeat("x", 4500)
	doc := map[string]any{
		"schema":       statusSchema,
		"tool_version": "0.1.0.dev60",
		"observed_at":  "2026-11-26T00:00:00Z",
		"host": map[string]any{
			"platform":          "darwin",
			"arch":              "arm64",
			"os_label":          "macOS 15",
			"engine_label":      "llama.cpp",
			"ram_total_bytes":   16000000000,
			"disk_free_bytes":   100000000000,
			"gpus":              []any{},
			"supported_formats": []string{"gguf", "mlx", "gguf", "unknown"},
		},
		"pools": []any{},
		"models": []any{
			map[string]any{
				"id": "custom.hf.bartowski--qwen2.5-7b-instruct-gguf:Q4_K_M", "name": "Qwen 2.5 7B",
				"description": "Custom", "quant": "Q4_K_M", "context_tokens": 32768, "vision": false,
				"download_bytes": 4683073248, "memory_bytes": 6400000000, "fit": "unified", "pool": "unified",
				"recommended": false, "availability": map[string]any{"downloadable": true}, "state": "idle",
				"engine": "mlx",
				"origin": "custom",
				"custom": map[string]any{
					"hub": "huggingface", "repo_id": "bartowski/Qwen2.5-7B-Instruct-GGUF",
					"format": "gguf", "variant_id": "Q4_K_M", "shard_count": 2, "standby_on_restart": true,
				},
				"verification": map[string]any{
					"status":         "failed",
					"context_tokens": 4096,
					"tested_at":      "2026-11-26T01:02:03Z",
					"failure": map[string]any{
						"kind": "oom", "code": "OUT_OF_MEMORY", "context_tokens": 4096,
						"can_retry_lower_ctx": true, "can_redownload": false,
						"diagnostic_log": longLog,
					},
				},
			},
		},
	}
	encoded, err := json.Marshal(doc)
	if err != nil {
		t.Fatal(err)
	}
	snap, err := mapStatus(encoded, time.Now())
	if err != nil {
		t.Fatalf("mapStatus: %v", err)
	}
	if len(snap.Host.SupportedFormats) != 2 || snap.Host.SupportedFormats[0] != "gguf" || snap.Host.SupportedFormats[1] != "mlx" {
		t.Fatalf("unexpected supported_formats: %v", snap.Host.SupportedFormats)
	}
	m := snap.Models[0]
	if m.Engine != "mlx" || m.Origin != "custom" || m.Custom == nil || m.Verification == nil || m.Verification.Failure == nil {
		t.Fatalf("custom metadata dropped: %+v", m)
	}
	diag := m.Verification.Failure.DiagnosticLog
	if strings.Contains(diag, "hf_AbCdEfGhIjKlMnOpQrStUvWxYz012345") {
		t.Fatalf("hf token survived in diagnostic_log: %q", diag)
	}
	if len([]rune(diag)) > 4000 {
		t.Fatalf("diagnostic_log exceeded 4000 runes: %d", len([]rune(diag)))
	}
}

func TestApplyProgressShardAndSmokeTest(t *testing.T) {
	id := "custom.hf.bartowski--qwen2.5-7b-instruct-gguf:Q4_K_M"
	snap := wire.LocalModelsSnapshot{
		Available: true,
		Models:    []wire.LocalModel{{ID: id, State: "idle", Origin: "custom"}},
	}
	idx, cnt := 2.0, 3.0
	if !applyProgress(&snap, libraryEvent{
		Event: "progress", Model: json.RawMessage(`"` + id + `"`),
		Phase: "download", Done: 500, Total: 1000, BytesPerSecond: 100,
		ShardIndex: &idx, ShardCount: &cnt,
	}) {
		t.Fatal("expected shard download progress to apply")
	}
	if snap.Models[0].Download == nil || snap.Models[0].Download.ShardIndex == nil || *snap.Models[0].Download.ShardIndex != 2 ||
		snap.Models[0].Download.ShardCount == nil || *snap.Models[0].Download.ShardCount != 3 {
		t.Fatalf("unexpected shard download progress: %+v", snap.Models[0].Download)
	}
	// Engine bytes ride inside total and are capped to it.
	engine, engineDone := 1500.0, 1200.0
	if !applyProgress(&snap, libraryEvent{
		Event: "progress", Model: json.RawMessage(`"` + id + `"`),
		Phase: "download", Done: 600, Total: 1000, EngineTotal: &engine, EngineDone: &engineDone,
	}) {
		t.Fatal("expected engine download progress to apply")
	}
	if got := snap.Models[0].Download.EngineTotalBytes; got == nil || *got != 1000 {
		t.Fatalf("engine_total_bytes = %v, want 1000 (capped to total)", got)
	}
	if got := snap.Models[0].Download.EngineDoneBytes; got == nil || *got != 1000 {
		t.Fatalf("engine_done_bytes = %v, want 1000 (capped to the engine total)", got)
	}
	zero := 0.0
	applyProgress(&snap, libraryEvent{
		Event: "progress", Model: json.RawMessage(`"` + id + `"`),
		Phase: "download", Done: 700, Total: 1000, EngineTotal: &zero,
	})
	if got := snap.Models[0].Download.EngineTotalBytes; got != nil {
		t.Fatalf("engine_total_bytes = %v, want absent once the engine is not part of the download", *got)
	}
	snap.Models[0].State = "idle"
	ctxTokens := 4096.0
	if !applyProgress(&snap, libraryEvent{
		Event: "progress", Model: json.RawMessage(`"` + id + `"`),
		Phase: "smoke_test", ContextTokens: &ctxTokens,
	}) {
		t.Fatal("expected smoke_test progress to apply")
	}
	if snap.Models[0].State != "idle" || snap.Models[0].Verification == nil || snap.Models[0].Verification.Status != "running" ||
		snap.Models[0].Verification.ContextTokens == nil || *snap.Models[0].Verification.ContextTokens != 4096 {
		t.Fatalf("unexpected smoke_test state: %+v", snap.Models[0])
	}
}

func TestRunCustomSearchProbeAndCustomDownloadStdinTokenSafety(t *testing.T) {
	dir := t.TempDir()
	stdinCapture := filepath.Join(dir, "stdin.json")
	argvCapture := filepath.Join(dir, "argv.txt")
	scriptPath, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	tool := Tool{Python: scriptPath, ModuleDirectory: dir, StateDirectory: filepath.Join(dir, "state"), BaseDirectory: filepath.Join(dir, "models")}
	if err := os.MkdirAll(tool.StateDirectory, 0o700); err != nil {
		t.Fatal(err)
	}
	environment := map[string]string{
		"LOCALMODELS_FAKE_TOOL":            "1",
		"LOCALMODELS_CUSTOM_FAKE_TOOL":     "1",
		"LOCALMODELS_CUSTOM_ARGV_CAPTURE":  argvCapture,
		"LOCALMODELS_CUSTOM_STDIN_CAPTURE": stdinCapture,
		"PATH":                             os.Getenv("PATH"),
	}
	secret := "hf_SuperSecretReadOnlyToken987654321"
	searchRes, err := tool.runCustomSearch(context.Background(), environment, dir, wire.LocalModelCustomSearchInput{
		Hub: "huggingface", Query: "qwen", Token: secret,
	})
	if err != nil {
		argvBytes, _ := os.ReadFile(argvCapture)
		stdinBytes, _ := os.ReadFile(stdinCapture)
		t.Fatalf("runCustomSearch: %v argv=%q stdin=%q", err, argvBytes, stdinBytes)
	}
	if len(searchRes.Results) != 1 || searchRes.Results[0].RepoID != "bartowski/Qwen2.5-7B-Instruct-GGUF" {
		t.Fatalf("unexpected search result: %+v", searchRes)
	}
	// The tool reports per-hub warnings as objects; an unknown hub is dropped
	// and the detail is redacted.
	if len(searchRes.Warnings) != 1 || searchRes.Warnings[0].Hub != "modelscope" || searchRes.Warnings[0].Code != "HUB_UNREACHABLE" {
		t.Fatalf("unexpected search warnings: %+v", searchRes.Warnings)
	}
	if strings.Contains(searchRes.Warnings[0].Detail, secret) {
		t.Fatalf("secret leaked in warning detail: %q", searchRes.Warnings[0].Detail)
	}
	argvBytes, _ := os.ReadFile(argvCapture)
	if strings.Contains(string(argvBytes), secret) {
		t.Fatalf("secret leaked on argv: %s", argvBytes)
	}
	stdinBytes, _ := os.ReadFile(stdinCapture)
	if !strings.Contains(string(stdinBytes), secret) {
		t.Fatalf("expected token on stdin, got: %s", stdinBytes)
	}

	probeRes, err := tool.runCustomProbe(context.Background(), environment, dir, wire.LocalModelCustomProbeInput{
		Target: "meta-llama/Llama-3.1-8B-GGUF", Hub: "huggingface", Token: secret,
	})
	if err != nil {
		t.Fatalf("runCustomProbe: %v", err)
	}
	if probeRes.Outcome != "gated" || probeRes.HubHTTPStatus == nil || *probeRes.HubHTTPStatus != 401 {
		t.Fatalf("unexpected probe result: %+v", probeRes)
	}
	if probeRes.AccessReason != "not_found_or_private" {
		t.Fatalf("access_reason = %q, want not_found_or_private", probeRes.AccessReason)
	}

	lib := New(Options{
		Tool:             &tool,
		Environment:      environment,
		JobDirectory:     filepath.Join(dir, "jobs"),
		ProgressInterval: 10 * time.Millisecond,
		ActionTimeout:    5 * time.Second,
		StatusTimeout:    5 * time.Second,
	})
	defer lib.Close()
	modelID, refusal, answered := lib.ActWithResult(context.Background(), Action{
		Name: ActionCustomDownload,
		CustomDownload: &wire.LocalModelCustomDownloadInput{
			Hub: "huggingface", RepoID: "bartowski/Qwen", VariantID: "Q4_K_M", Token: secret,
		},
	}, time.Now().Add(5*time.Second))
	if !answered || refusal != nil || modelID != "custom.hf.bartowski--qwen:Q4_K_M" {
		t.Fatalf("custom_download got modelID=%q refusal=%+v answered=%v", modelID, refusal, answered)
	}
	argvBytes, _ = os.ReadFile(argvCapture)
	if strings.Contains(string(argvBytes), secret) {
		t.Fatalf("secret leaked on custom download argv: %s", argvBytes)
	}
	// The detached job must receive its input intact, not a buffer the Daemon
	// already cleared.
	stdinBytes, _ = os.ReadFile(stdinCapture)
	if !strings.Contains(string(stdinBytes), `"repo_id":"bartowski/Qwen"`) || !strings.Contains(string(stdinBytes), secret) {
		t.Fatalf("custom download stdin = %q", stdinBytes)
	}
}

func ptrFloat(value float64) *float64 { return &value }

func TestSanitizeCustomProbeDropsOverlongPathsAndClampsWireBounds(t *testing.T) {
	tooBig := uint64(maxWireInteger) + 999
	longPath := strings.Repeat("a/", 260) + "model.gguf"
	longHash := strings.Repeat("b", 200)
	longRev := strings.Repeat("c", 200)
	negBPW := -1.5
	nanBPW := math.NaN()

	got, err := sanitizeCustomProbeResult(wire.LocalModelCustomProbeResult{
		Outcome: "ready",
		GgufMeta: &wire.LocalModelCustomGgufMeta{
			Architecture: "qwen2",
			NCtxTrain:    &tooBig,
			NLayer:       &tooBig,
		},
		Host: &wire.LocalModelCustomProbeHost{
			Platform:             "darwin",
			Arch:                 "arm64",
			SupportedFormats:     []string{"gguf"},
			DiskFreeBytes:        tooBig,
			PoolTotalBytes:       &tooBig,
			PoolSoftBudgetBytes:  &tooBig,
			PoolHardCeilingBytes: &tooBig,
			EngineDownloadBytes:  &tooBig,
		},
		MmprojCandidates: []wire.LocalModelCustomMmprojCandidate{
			{Path: "   ", SizeBytes: 100, Recommended: false},
			{Path: longPath, SizeBytes: 200, Recommended: true},
			{Path: "mmproj-f16.gguf", SizeBytes: tooBig, SHA256: longHash, Recommended: true},
		},
		QuantVariants: []wire.LocalModelCustomQuantVariant{
			{
				ID:            "bad-long-file",
				CustomModelID: "custom.hf.org--repo:bad-long-file",
				Label:         "Bad Long File",
				Quant:         "Q4_K_M",
				ShardCount:    1,
				Files: []wire.LocalModelCustomQuantFile{
					{Path: "ok.gguf", SizeBytes: 10},
					{Path: longPath, SizeBytes: 20},
				},
			},
			{
				ID:            "bad-empty-file",
				CustomModelID: "custom.hf.org--repo:bad-empty-file",
				Label:         "Bad Empty File",
				Quant:         "Q4_K_M",
				ShardCount:    1,
				Files:         []wire.LocalModelCustomQuantFile{{Path: "  ", SizeBytes: 10}},
			},
			{
				ID:                   "Q4_K_M",
				CustomModelID:        "custom.hf.org--repo:Q4_K_M",
				Label:                "Q4_K_M",
				Quant:                "Q4_K_M",
				BitsPerWeight:        &negBPW,
				ShardCount:           tooBig,
				MmprojFile:           longPath,
				MmprojBytes:          tooBig,
				WeightsBytes:         tooBig,
				TotalDownloadBytes:   tooBig,
				DiskRequiredBytes:    tooBig,
				EstimatedMemoryBytes: tooBig,
				Files: []wire.LocalModelCustomQuantFile{
					{Path: "weights/q4.gguf", SizeBytes: tooBig, SHA256: longHash, Revision: longRev},
				},
			},
			{
				ID:            "Q8_0",
				CustomModelID: "custom.hf.org--repo:Q8_0",
				Label:         "Q8_0",
				Quant:         "Q8_0",
				BitsPerWeight: &nanBPW,
				ShardCount:    1,
				Files:         []wire.LocalModelCustomQuantFile{{Path: "q8.gguf", SizeBytes: 42}},
			},
		},
	}, "")
	if err != nil {
		t.Fatalf("sanitizeCustomProbeResult: %v", err)
	}
	if len(got.MmprojCandidates) != 1 || got.MmprojCandidates[0].Path != "mmproj-f16.gguf" {
		t.Fatalf("MmprojCandidates = %+v, want only valid mmproj-f16.gguf", got.MmprojCandidates)
	}
	if got.MmprojCandidates[0].SizeBytes != maxWireInteger || len(got.MmprojCandidates[0].SHA256) != 128 {
		t.Fatalf("sanitized mmproj bounds = %+v", got.MmprojCandidates[0])
	}
	if len(got.QuantVariants) != 2 || got.QuantVariants[0].ID != "Q4_K_M" || got.QuantVariants[1].ID != "Q8_0" {
		t.Fatalf("QuantVariants = %+v, want overlong/empty-file variants dropped", got.QuantVariants)
	}
	v := got.QuantVariants[0]
	if v.BitsPerWeight != nil || got.QuantVariants[1].BitsPerWeight != nil {
		t.Fatalf("negative/NaN BitsPerWeight survived: %v / %v", v.BitsPerWeight, got.QuantVariants[1].BitsPerWeight)
	}
	if v.MmprojFile != "" || v.MmprojBytes != 0 {
		t.Fatalf("overlong MmprojFile not cleared: file=%q bytes=%d", v.MmprojFile, v.MmprojBytes)
	}
	if v.ShardCount != maxWireInteger || v.WeightsBytes != maxWireInteger || v.TotalDownloadBytes != maxWireInteger ||
		v.DiskRequiredBytes != maxWireInteger || v.EstimatedMemoryBytes != maxWireInteger {
		t.Fatalf("variant counters not clamped: %+v", v)
	}
	if len(v.Files) != 1 || v.Files[0].SizeBytes != maxWireInteger || len(v.Files[0].SHA256) != 128 || len(v.Files[0].Revision) != 128 {
		t.Fatalf("quant file not sanitized: %+v", v.Files)
	}
	if *got.GgufMeta.NCtxTrain != maxWireInteger || *got.GgufMeta.NLayer != maxWireInteger {
		t.Fatalf("gguf_meta counters not clamped: %+v", got.GgufMeta)
	}
	if got.Host.DiskFreeBytes != maxWireInteger || *got.Host.PoolTotalBytes != maxWireInteger ||
		*got.Host.PoolSoftBudgetBytes != maxWireInteger || *got.Host.PoolHardCeilingBytes != maxWireInteger ||
		*got.Host.EngineDownloadBytes != maxWireInteger {
		t.Fatalf("host counters not clamped: %+v", got.Host)
	}
}

func TestSanitizeCustomSearchClampsWireBoundsAndDropsNegativeParams(t *testing.T) {
	tooBig := uint64(maxWireInteger) + 42
	got := sanitizeCustomSearchResult(wire.LocalModelCustomSearchResult{
		Query: "qwen",
		Results: []wire.LocalModelCustomSearchResultItem{
			{
				Hub:               "huggingface",
				RepoID:            "org/repo",
				URL:               "https://huggingface.co/org/repo",
				Title:             "Repo",
				Owner:             "org",
				Format:            "gguf",
				ParameterBillions: ptrFloat(-7.0),
				ContextTokens:     &tooBig,
				Downloads:         tooBig,
				Likes:             tooBig,
				QuantCount:        &tooBig,
				DefaultQuant:      &wire.LocalModelCustomDefaultQuant{ID: "Q4_K_M", Label: "Q4_K_M", SizeBytes: tooBig},
			},
		},
	}, "")
	if len(got.Results) != 1 {
		t.Fatalf("Results = %+v", got.Results)
	}
	item := got.Results[0]
	if item.ParameterBillions != nil {
		t.Fatalf("negative ParameterBillions survived: %v", *item.ParameterBillions)
	}
	if *item.ContextTokens != maxWireInteger || item.Downloads != maxWireInteger ||
		item.Likes != maxWireInteger || *item.QuantCount != maxWireInteger ||
		item.DefaultQuant.SizeBytes != maxWireInteger {
		t.Fatalf("search counters not clamped: %+v", item)
	}
}

func TestParseCustomHubFailureValidatesWireErrorCode(t *testing.T) {
	for _, tc := range []struct {
		name     string
		code     string
		wantCode string
	}{
		{"valid uppercase code", "HUB_UNREACHABLE", "HUB_UNREACHABLE"},
		{"valid id punctuation", "hub.error:v1-rate_limit", "hub.error:v1-rate_limit"},
		{"empty code", "", CodeToolFailed},
		{"spaces in code", "HUB UNREACHABLE", CodeToolFailed},
		{"leading punctuation", "_BAD_CODE", CodeToolFailed},
		{"invalid slash char", "HUB/ERROR", CodeToolFailed},
		{"overlong 129-char code", strings.Repeat("A", 129), CodeToolFailed},
	} {
		t.Run(tc.name, func(t *testing.T) {
			doc, err := json.Marshal(map[string]string{"code": tc.code, "message": "failed"})
			if err != nil {
				t.Fatal(err)
			}
			got := parseCustomHubFailure(doc, "fallback", "")
			if got.Code != tc.wantCode {
				t.Fatalf("code = %q, want %q", got.Code, tc.wantCode)
			}
		})
	}
}

func TestSanitizeCustomProbeAccessReason(t *testing.T) {
	for _, tc := range []struct {
		outcome, reason, want string
	}{
		{"gated", "gated", "gated"},
		{"gated", "not_found_or_private", "not_found_or_private"},
		// A value from a newer tool reads as absent.
		{"gated", "license_required", ""},
		// The field only qualifies a gated outcome.
		{"not_found", "not_found_or_private", ""},
	} {
		got, err := sanitizeCustomProbeResult(wire.LocalModelCustomProbeResult{Outcome: tc.outcome, AccessReason: tc.reason}, "")
		if err != nil {
			t.Fatal(err)
		}
		if got.AccessReason != tc.want {
			t.Fatalf("%s/%s: access_reason = %q, want %q", tc.outcome, tc.reason, got.AccessReason, tc.want)
		}
	}
}

func TestMapStatusKeepsEngineBytesOfADownloadRow(t *testing.T) {
	fixture, err := os.ReadFile("testdata/library-status-dev38.json")
	if err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct {
		name                string
		engine              map[string]any
		wantTotal, wantDone *uint64
	}{
		{"engine in progress", map[string]any{"engine_total_bytes": 1000, "engine_done_bytes": 400}, ptrUint(1000), ptrUint(400)},
		{"engine larger than total", map[string]any{"engine_total_bytes": 9000, "engine_done_bytes": 9000}, ptrUint(1500), ptrUint(1500)},
		{"no engine", map[string]any{"engine_total_bytes": 0, "engine_done_bytes": 0}, nil, nil},
		{"done without total", map[string]any{"engine_done_bytes": 400}, nil, nil},
	} {
		t.Run(tc.name, func(t *testing.T) {
			var doc map[string]any
			if err := json.Unmarshal(fixture, &doc); err != nil {
				t.Fatal(err)
			}
			row := doc["models"].([]any)[0].(map[string]any)
			download := map[string]any{"step": "download", "done_bytes": 600, "total_bytes": 1500}
			for key, value := range tc.engine {
				download[key] = value
			}
			row["state"], row["download"] = "downloading", download
			encoded, err := json.Marshal(doc)
			if err != nil {
				t.Fatal(err)
			}
			snapshot, err := mapStatus(encoded, time.Now())
			if err != nil {
				t.Fatal(err)
			}
			got := snapshot.Models[0].Download
			if got == nil {
				t.Fatalf("download dropped from %+v", snapshot.Models[0])
			}
			if !equalUint(got.EngineTotalBytes, tc.wantTotal) || !equalUint(got.EngineDoneBytes, tc.wantDone) {
				t.Fatalf("engine bytes done/total = %v/%v, want %v/%v", deref(got.EngineDoneBytes), deref(got.EngineTotalBytes), deref(tc.wantDone), deref(tc.wantTotal))
			}
		})
	}
}

func ptrUint(value uint64) *uint64 { return &value }

func deref(value *uint64) any {
	if value == nil {
		return nil
	}
	return *value
}

func equalUint(got, want *uint64) bool {
	if got == nil || want == nil {
		return got == want
	}
	return *got == *want
}

func TestRestoreOnStartupSkipsCustomModels(t *testing.T) {
	customID := "custom.hf.bartowski--qwen2.5-7b-instruct-gguf:Q4_K_M"
	customPiModel := "localmodels-library/" + customID
	records := []diskModelRecord{
		{ID: customID, Origin: "custom", State: "idle", PiModel: customPiModel},
		{ID: "qwen3-4b:Q4_K_M", Origin: "curated", State: "idle", PiModel: "localmodels-library/qwen3-4b:Q4_K_M"},
	}
	if got := matchFallbackRestoreModel(records, customPiModel, customID); got != "" {
		t.Fatalf("matchFallbackRestoreModel returned custom model %q, want empty", got)
	}
	snap := wire.LocalModelsSnapshot{
		Available: true,
		Models: []wire.LocalModel{
			{ID: customID, Origin: "custom", State: "idle", PiModel: customPiModel},
		},
	}
	if got := matchFallbackSnapshotModel(snap, customPiModel, customID); got != "" {
		t.Fatalf("matchFallbackSnapshotModel returned custom model %q, want empty", got)
	}
	fake := newFakeTool(t)
	if err := WriteResumeLocalModels(fake.tool.StateDirectory, []string{customID}); err != nil {
		t.Fatal(err)
	}
	lib := New(Options{Tool: &fake.tool})
	defer lib.Close()
	res, err := lib.RestoreOnStartup(t.Context(), RestoreOptions{})
	if err != nil {
		t.Fatalf("RestoreOnStartup returned error: %v", err)
	}
	if len(res.Restored) != 0 || len(res.Errors) != 0 {
		t.Fatalf("custom model should never auto-load on startup: %+v", res)
	}
	// Filtering custom IDs at read/write preserves an explicit empty resume
	// record so later restarts never fall back to auto-loading curated models.
	if persisted, exists := ReadResumeLocalModels(fake.tool.StateDirectory); !exists || len(persisted) != 0 {
		t.Fatalf("ReadResumeLocalModels after RestoreOnStartup = (%v, %v), want ([], true)", persisted, exists)
	}
}

func TestPollAdoptedSmokeTestRefreshesUntilVerified(t *testing.T) {
	customID := "custom.hf.bartowski--qwen2.5-7b-instruct-gguf:Q4_K_M"
	customPiModel := "localmodels-library/" + customID
	customRow := func(verStatus string) map[string]any {
		row := model(customID, "idle")
		row["origin"] = "custom"
		row["pi_model"] = customPiModel
		row["verification"] = map[string]any{
			"status":         verStatus,
			"context_tokens": 4096,
		}
		return row
	}

	fake := newFakeTool(t)
	fake.write("status.json", status(customRow("running")))
	record := &recorder{}
	lib := newLibrary(t, fake, record, 20*time.Millisecond)

	initial := lib.Refresh(t.Context())
	got := modelState(initial, customID)
	if got == nil || got.Verification == nil || got.Verification.Status != "running" {
		t.Fatalf("initial custom model = %+v, want verification.status=running", got)
	}
	if InPiCatalog(*got) {
		t.Fatalf("expected unverified custom model excluded from Pi catalog while smoke test is running")
	}

	// Simulate the detached smoke_test finishing on disk after a Daemon restart.
	fake.write("status.json", status(customRow("verified")))

	var settled *wire.LocalModel
	waitFor(t, "adopted running smoke_test to refresh to verified", func() bool {
		snap := lib.Snapshot()
		if snap == nil {
			return false
		}
		m := modelState(*snap, customID)
		if m != nil && m.Verification != nil && m.Verification.Status == "verified" {
			settled = m
			return true
		}
		return false
	})
	if !InPiCatalog(*settled) {
		t.Fatalf("expected verified custom model admitted into Pi catalog after adopted smoke test settled")
	}
}

func TestParseLibraryStatusForStopExcludesCustomModelsFromResumable(t *testing.T) {
	raw := []byte(`{
		"models": [
			{"id": "qwen3.5-9b", "state": "loaded", "origin": "curated"},
			{"id": "custom.hf.bartowski--smollm2-135m-instruct-gguf:Q4_K_M", "state": "loaded", "origin": "custom"},
			{"id": "custom.hf.org--loading:Q4_K_M", "state": "loading", "origin": "custom"},
			{"id": "custom-origin-only", "state": "failed", "origin": "custom", "error": {"code": "SERVER_CRASHED"}},
			{"id": "custom.ms.org--stopped:Q4_K_M", "state": "failed", "origin": "custom", "error": {"code": "HUB_AUTH_REQUIRED"}}
		]
	}`)
	parsed, ok := parseLibraryStatusForStop(raw)
	if !ok || !parsed.hasAny {
		t.Fatalf("parseLibraryStatusForStop ok=%v hasAny=%v, want true/true", ok, parsed.hasAny)
	}
	wantLoading := []string{"custom.hf.org--loading:Q4_K_M"}
	if !slices.Equal(parsed.loading, wantLoading) {
		t.Fatalf("loading = %v, want %v", parsed.loading, wantLoading)
	}
	wantUnloadable := []string{
		"qwen3.5-9b",
		"custom.hf.bartowski--smollm2-135m-instruct-gguf:Q4_K_M",
		"custom-origin-only",
	}
	if !slices.Equal(parsed.unloadable, wantUnloadable) {
		t.Fatalf("unloadable = %v, want %v", parsed.unloadable, wantUnloadable)
	}
	wantResumable := []string{"qwen3.5-9b"}
	if !slices.Equal(parsed.resumable, wantResumable) {
		t.Fatalf("resumable = %v, want %v", parsed.resumable, wantResumable)
	}
}

func TestStopAllExcludesCustomModelsFromResumeRecordAcrossFullShutdownPaths(t *testing.T) {
	const customID = "custom.hf.bartowski--smollm2-135m-instruct-gguf:Q4_K_M"
	const curatedID = "qwen3-4b:Q4_K_M"

	t.Run("stack down --all preserves explicit empty resume when only custom model stopped", func(t *testing.T) {
		fake := newFakeTool(t)
		if err := WriteResumeLocalModels(fake.state, []string{}); err != nil {
			t.Fatalf("seed empty resume: %v", err)
		}
		modelsDir := filepath.Join(fake.state, "library", "models")
		if err := os.MkdirAll(modelsDir, 0o700); err != nil {
			t.Fatal(err)
		}
		writeDiskModelJSON(t, modelsDir, "custom.json", map[string]any{
			"schema": "localmodels.library-model/v2",
			"id":     customID,
			"origin": "custom",
			"state":  "loaded",
		})
		fake.write("stack-down-all.json", map[string]any{
			"schema": stackDownSchema,
			"scope":  "all",
			"ok":     true,
			"parts": []any{
				map[string]any{"name": customID, "task": "library", "action": "stopped", "detail": ""},
			},
			"subsystems": map[string]any{
				"stack":       map[string]any{"stopped": []any{}, "skipped": []any{}, "errors": []any{}},
				"library":     map[string]any{"stopped": []any{customID}, "skipped": []any{}, "errors": []any{}},
				"sidecars":    map[string]any{"stopped": []any{}, "skipped": []any{}, "errors": []any{}},
				"foundations": map[string]any{"stopped": []any{}, "skipped": []any{}, "errors": []any{}},
			},
		})
		res, err := StopAllOffline(t.Context(), &fake.tool, map[string]string{"LOCALMODELS_FAKE_TOOL": "1"}, StopOptions{
			Timeout: 10 * time.Second,
		})
		if err != nil {
			t.Fatalf("StopAllOffline error: %v", err)
		}
		if !res.UsedFullShutdown {
			t.Fatalf("expected UsedFullShutdown=true, got %+v", res)
		}
		if !slices.Equal(res.UnloadedModels, []string{customID}) {
			t.Fatalf("UnloadedModels = %v, want [%s]", res.UnloadedModels, customID)
		}
		if len(res.ResumableModels) != 0 {
			t.Fatalf("ResumableModels = %v, want empty", res.ResumableModels)
		}
		persisted, exists := ReadResumeLocalModels(fake.state)
		if !exists || len(persisted) != 0 {
			t.Fatalf("ReadResumeLocalModels = (%v, %v), want ([], true)", persisted, exists)
		}
	})

	t.Run("library unload --all keeps curated resumable and excludes custom model", func(t *testing.T) {
		fake := newFakeTool(t)
		modelsDir := filepath.Join(fake.state, "library", "models")
		if err := os.MkdirAll(modelsDir, 0o700); err != nil {
			t.Fatal(err)
		}
		writeDiskModelJSON(t, modelsDir, "custom.json", map[string]any{
			"schema": "localmodels.library-model/v2",
			"id":     customID,
			"origin": "custom",
			"state":  "loaded",
		})
		if err := os.WriteFile(filepath.Join(fake.state, "stack-down-all-exit"), []byte("2"), 0o600); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(fake.state, "stack-down-all-stderr"), []byte("error: unrecognized arguments: --all"), 0o600); err != nil {
			t.Fatal(err)
		}
		fake.write("unload-all.json", map[string]any{
			"schema": libraryUnloadAllSchema,
			"ok":     true,
			"unloaded": []any{
				map[string]any{"id": curatedID, "previous_state": "loaded", "action": "unloaded", "detail": ""},
				map[string]any{"id": customID, "previous_state": "loaded", "action": "unloaded", "detail": ""},
			},
			"skipped": []any{},
			"errors":  []any{},
		})
		res, err := StopAllOffline(t.Context(), &fake.tool, map[string]string{"LOCALMODELS_FAKE_TOOL": "1"}, StopOptions{
			Timeout: 10 * time.Second,
		})
		if err != nil {
			t.Fatalf("StopAllOffline error: %v", err)
		}
		if !res.UsedFullShutdown {
			t.Fatalf("expected UsedFullShutdown=true on library unload --all, got %+v", res)
		}
		if !slices.Equal(res.UnloadedModels, []string{curatedID, customID}) {
			t.Fatalf("UnloadedModels = %v, want [%s %s]", res.UnloadedModels, curatedID, customID)
		}
		if !slices.Equal(res.ResumableModels, []string{curatedID}) {
			t.Fatalf("ResumableModels = %v, want [%s]", res.ResumableModels, curatedID)
		}
		persisted, exists := ReadResumeLocalModels(fake.state)
		if !exists || !slices.Equal(persisted, []string{curatedID}) {
			t.Fatalf("ReadResumeLocalModels = (%v, %v), want ([%s], true)", persisted, exists, curatedID)
		}
	})

	t.Run("WriteResumeLocalModels and ReadResumeLocalModels filter custom IDs", func(t *testing.T) {
		stateDir := t.TempDir()
		if err := WriteResumeLocalModels(stateDir, []string{customID, curatedID}); err != nil {
			t.Fatalf("WriteResumeLocalModels: %v", err)
		}
		persisted, exists := ReadResumeLocalModels(stateDir)
		if !exists || !slices.Equal(persisted, []string{curatedID}) {
			t.Fatalf("ReadResumeLocalModels = (%v, %v), want ([%s], true)", persisted, exists, curatedID)
		}
		// Simulate a legacy or tampered file containing a custom ID.
		raw, _ := json.Marshal(resumeModelsDoc{Schema: resumeModelsSchema, Models: []string{customID}})
		if err := os.WriteFile(ResumeModelsFile(stateDir), raw, 0o600); err != nil {
			t.Fatal(err)
		}
		persisted, exists = ReadResumeLocalModels(stateDir)
		if !exists || len(persisted) != 0 {
			t.Fatalf("ReadResumeLocalModels on custom-only file = (%v, %v), want ([], true)", persisted, exists)
		}
	})

	t.Run("custom ActionLoad does not clear explicit empty resume-models.json", func(t *testing.T) {
		fake := newFakeTool(t)
		if err := WriteResumeLocalModels(fake.state, []string{}); err != nil {
			t.Fatalf("seed empty resume: %v", err)
		}
		idleRow := model(customID, "idle")
		idleRow["origin"] = "custom"
		idleRow["verification"] = map[string]any{"status": "verified", "context_tokens": 4096}
		loadedRow := model(customID, "loaded")
		loadedRow["origin"] = "custom"
		loadedRow["verification"] = map[string]any{"status": "verified", "context_tokens": 4096}
		fake.write("status.json", status(idleRow))
		loadedBytes, err := json.Marshal(status(loadedRow))
		if err != nil {
			t.Fatal(err)
		}
		fake.script("load", fakeScript{
			Lines: []fakeLine{
				{Line: progressLine(customID, "load", 0, 2)},
				{Line: resultLine(customID)},
			},
			StatusAfter: loadedBytes,
		})
		record := &recorder{}
		lib := newLibrary(t, fake, record, 20*time.Millisecond)
		defer lib.Close()
		lib.Refresh(t.Context())
		if refusal, answered := lib.Act(t.Context(), Action{Name: ActionLoad, Model: customID}, time.Now().Add(5*time.Second)); !answered || refusal != nil {
			t.Fatalf("Act(ActionLoad) answered=%v refusal=%+v, want true/nil", answered, refusal)
		}
		waitFor(t, "custom load job to complete", func() bool {
			m := modelState(record.last(), customID)
			return lib.ActiveJobCount() == 0 && m != nil && m.State == "loaded"
		})
		persisted, exists := ReadResumeLocalModels(fake.state)
		if !exists || len(persisted) != 0 {
			t.Fatalf("ReadResumeLocalModels after custom load = (%v, %v), want ([], true)", persisted, exists)
		}
	})

	t.Run("persistStandbyResumeIfIdle ignores custom models and custom MakeRoom load records empty resume", func(t *testing.T) {
		fake := newFakeTool(t)
		curatedRow := model(curatedID, "loaded")
		curatedRow["origin"] = "curated"
		customIdle := model(customID, "idle")
		customIdle["origin"] = "custom"
		customIdle["verification"] = map[string]any{"status": "verified", "context_tokens": 4096}
		customLoaded := model(customID, "loaded")
		customLoaded["origin"] = "custom"
		customLoaded["verification"] = map[string]any{"status": "verified", "context_tokens": 4096}
		curatedIdle := model(curatedID, "idle")
		curatedIdle["origin"] = "curated"

		fake.write("status.json", status(curatedRow, customIdle))
		afterBytes, err := json.Marshal(status(curatedIdle, customLoaded))
		if err != nil {
			t.Fatal(err)
		}
		fake.script("load", fakeScript{
			Lines: []fakeLine{
				{Line: progressLine(customID, "load", 0, 2)},
				{Line: resultLine(customID)},
			},
			StatusAfter: afterBytes,
		})
		record := &recorder{}
		lib := newLibrary(t, fake, record, 20*time.Millisecond)
		defer lib.Close()
		lib.Refresh(t.Context())
		if refusal, answered := lib.Act(t.Context(), Action{
			Name:        ActionLoad,
			Model:       customID,
			UnloadFirst: []string{curatedID},
		}, time.Now().Add(5*time.Second)); !answered || refusal != nil {
			t.Fatalf("Act(MakeRoom custom load) answered=%v refusal=%+v, want true/nil", answered, refusal)
		}
		waitFor(t, "custom MakeRoom load to publish loaded state", func() bool {
			m := modelState(record.last(), customID)
			return lib.ActiveJobCount() == 0 && m != nil && m.State == "loaded"
		})
		// resume-models.json must already be durable before "loaded" is published.
		persisted, exists := ReadResumeLocalModels(fake.state)
		if !exists || len(persisted) != 0 {
			t.Fatalf("ReadResumeLocalModels after MakeRoom custom load = (%v, %v), want ([], true)", persisted, exists)
		}
	})

	t.Run("failed custom MakeRoom load still records empty resume after evicting curated model", func(t *testing.T) {
		fake := newFakeTool(t)
		curatedRow := model(curatedID, "loaded")
		curatedRow["origin"] = "curated"
		customIdle := model(customID, "idle")
		customIdle["origin"] = "custom"
		customIdle["verification"] = map[string]any{"status": "verified", "context_tokens": 4096}
		curatedIdle := model(curatedID, "idle")
		curatedIdle["origin"] = "curated"
		customFailed := model(customID, "failed")
		customFailed["origin"] = "custom"
		customFailed["error"] = map[string]any{"code": "SERVER_CRASHED", "detail": "OOM"}

		fake.write("status.json", status(curatedRow, customIdle))
		afterBytes, err := json.Marshal(status(curatedIdle, customFailed))
		if err != nil {
			t.Fatal(err)
		}
		fake.script("load", fakeScript{
			Lines: []fakeLine{
				{Line: progressLine(customID, "load", 0, 2)},
				{Line: json.RawMessage(`{"schema":"localmodels.library-event/v1","event":"error","model":"` + customID + `","code":"SERVER_CRASHED","detail":"OOM"}`)},
			},
			Exit:        1,
			StatusAfter: afterBytes,
		})
		record := &recorder{}
		lib := newLibrary(t, fake, record, 20*time.Millisecond)
		defer lib.Close()
		lib.Refresh(t.Context())
		if refusal, answered := lib.Act(t.Context(), Action{
			Name:        ActionLoad,
			Model:       customID,
			UnloadFirst: []string{curatedID},
		}, time.Now().Add(5*time.Second)); !answered || refusal != nil {
			t.Fatalf("Act(failed MakeRoom custom load) answered=%v refusal=%+v, want true/nil", answered, refusal)
		}
		waitFor(t, "failed custom MakeRoom load to publish post-eviction state", func() bool {
			m := modelState(record.last(), customID)
			c := modelState(record.last(), curatedID)
			return lib.ActiveJobCount() == 0 && m != nil && m.State == "failed" && c != nil && c.State == "idle"
		})
		persisted, exists := ReadResumeLocalModels(fake.state)
		if !exists || len(persisted) != 0 {
			t.Fatalf("ReadResumeLocalModels after failed MakeRoom custom load = (%v, %v), want ([], true)", persisted, exists)
		}
	})
}

func TestFallbackRestoreStopsWhenSelectedRuntimeModelIsCustom(t *testing.T) {
	const customID = "custom.hf.bartowski--smollm2-135m-instruct-gguf:Q4_K_M"
	const customPi = "localmodels-library/" + customID
	const curatedID = "qwen3-4b:Q4_K_M"
	const curatedPi = "localmodels-library/" + curatedID

	records := []diskModelRecord{
		{ID: customID, Origin: "custom", State: "idle", PiModel: customPi},
		{ID: curatedID, Origin: "curated", State: "idle", PiModel: curatedPi},
	}
	if got := matchFallbackRestoreModel(records, customPi, curatedID); got != "" {
		t.Fatalf("matchFallbackRestoreModel fell through to %q when custom model was selected, want empty", got)
	}
	snap := wire.LocalModelsSnapshot{
		Available: true,
		Models: []wire.LocalModel{
			{ID: customID, Origin: "custom", State: "idle", PiModel: customPi},
			{ID: curatedID, Origin: "curated", State: "idle", PiModel: curatedPi},
		},
	}
	if got := matchFallbackSnapshotModel(snap, customPi, curatedID); got != "" {
		t.Fatalf("matchFallbackSnapshotModel fell through to %q when custom model was selected, want empty", got)
	}
}

func TestValidCustomPathsRepoIDAndRevision(t *testing.T) {
	for _, good := range []string{
		"model.gguf",
		"Q4_K_M/model-00001-of-00002.gguf",
		"sub/dir/mmproj-F16.gguf",
	} {
		if !ValidCustomFilePath(good) {
			t.Fatalf("ValidCustomFilePath(%q) = false, want true", good)
		}
	}
	for _, bad := range []string{
		"",
		"../../.bashrc",
		"/tmp/evil.gguf",
		"foo/../../evil.gguf",
		`..\startup\evil.cmd`,
		`C:\evil.gguf`,
		"C:/evil.gguf",
		"a//b.gguf",
		"./model.gguf",
		"dir/./model.gguf",
		"model.gguf/",
		"model\x00.gguf",
		"model\n.gguf",
	} {
		if ValidCustomFilePath(bad) {
			t.Fatalf("ValidCustomFilePath(%q) = true, want false", bad)
		}
	}
	for _, good := range []string{"bartowski/SmolLM2-135M-Instruct-GGUF", "Qwen/Qwen2.5-7B-Instruct-GGUF", "org.1/model_v2"} {
		if !ValidCustomRepoID(good) {
			t.Fatalf("ValidCustomRepoID(%q) = false, want true", good)
		}
	}
	for _, bad := range []string{"", "single", "../evil", "org/..", "org/./repo", "a/b/c", `org\repo`, "org/repo name", "org/repo\x00"} {
		if ValidCustomRepoID(bad) {
			t.Fatalf("ValidCustomRepoID(%q) = true, want false", bad)
		}
	}
	for _, good := range []string{"main", "09816acd5d99df7be770d85ea30822623dab342c", "refs/heads/main"} {
		if !ValidCustomRevision(good) {
			t.Fatalf("ValidCustomRevision(%q) = false, want true", good)
		}
	}
	for _, bad := range []string{"", "../main", "a..b", "/main", `a\b`, "bad ref", "bad\nref"} {
		if ValidCustomRevision(bad) {
			t.Fatalf("ValidCustomRevision(%q) = true, want false", bad)
		}
	}

	// sanitizeCustomProbeResult must drop variants with traversal file paths and strip traversal mmproj.
	res, err := sanitizeCustomProbeResult(wire.LocalModelCustomProbeResult{
		Outcome: "ready",
		Repo: &wire.LocalModelCustomProbeRepo{
			Hub: "huggingface", RepoID: "bartowski/SmolLM2-135M-Instruct-GGUF", URL: "https://huggingface.co/bartowski/SmolLM2-135M-Instruct-GGUF",
		},
		QuantVariants: []wire.LocalModelCustomQuantVariant{
			{
				ID: "BAD", Label: "BAD", Quant: "Q4_K_M",
				CustomModelID: "custom.hf.bartowski--smollm2-135m-instruct-gguf:BAD",
				Files:         []wire.LocalModelCustomQuantFile{{Path: "../../.bashrc", SizeBytes: 10}},
			},
			{
				ID: "GOOD", Label: "GOOD", Quant: "Q4_K_M",
				CustomModelID: "custom.hf.bartowski--smollm2-135m-instruct-gguf:GOOD",
				Files:         []wire.LocalModelCustomQuantFile{{Path: "SmolLM2-Q4_K_M.gguf", SizeBytes: 10}},
				MmprojFile:    "/etc/passwd",
				MmprojBytes:   123,
			},
		},
	}, "")
	if err != nil {
		t.Fatalf("sanitizeCustomProbeResult error: %v", err)
	}
	if len(res.QuantVariants) != 1 || res.QuantVariants[0].ID != "GOOD" || res.QuantVariants[0].MmprojFile != "" || res.QuantVariants[0].MmprojBytes != 0 {
		t.Fatalf("unexpected sanitized variants: %+v", res.QuantVariants)
	}
}

func TestRefreshWithHookFencesBeforeCommitOnStopAndCancel(t *testing.T) {
	const customID = "custom.hf.bartowski--smollm2-135m-instruct-gguf:Q4_K_M"
	postLoad := status(model(testModel, "idle"), model(customID, "loaded"))

	for _, tc := range []struct {
		name string
		stop bool
	}{
		{name: "stop during read", stop: true},
		{name: "cancel during read"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			fake := newFakeTool(t)
			fake.write("status.json", postLoad)
			if tc.stop {
				fake.write("stack-down-all.json", map[string]any{
					"schema": stackDownSchema, "scope": "all", "ok": true,
					"parts": []any{map[string]any{"name": testModel, "task": "library", "action": "stopped"}},
				})
			} else if err := WriteResumeLocalModels(fake.state, []string{testModel}); err != nil {
				t.Fatal(err)
			}

			lib := newLibrary(t, fake, &recorder{}, time.Second)
			gate := filepath.Join(fake.state, "status-wait")
			if err := os.WriteFile(gate, nil, 0o600); err != nil {
				t.Fatal(err)
			}
			ctx, cancel := context.WithCancel(t.Context())
			done := make(chan struct{})
			t.Cleanup(func() {
				cancel()
				_ = os.Remove(gate)
				<-done
			})
			go func() {
				defer close(done)
				lib.refreshWithHook(ctx, func(snap wire.LocalModelsSnapshot) {
					t.Error("discarded refresh ran beforeCommit")
					lib.persistStandbyResumeIfIdle(snap)
				})
			}()
			waitFor(t, "status read to start", func() bool {
				_, err := os.Stat(filepath.Join(fake.state, "status-entered"))
				return err == nil
			})

			if tc.stop {
				// Finish the stop before the read returns so only stopGen fences it.
				if _, err := lib.StopAll(t.Context(), StopOptions{}); err != nil {
					t.Fatal(err)
				}
			} else {
				cancel()
			}
			if err := os.Remove(gate); err != nil {
				t.Fatal(err)
			}
			<-done

			if got, exists := ReadResumeLocalModels(fake.state); !exists || !slices.Equal(got, []string{testModel}) {
				t.Fatalf("resume models = (%v, %v), want ([%s], true)", got, exists, testModel)
			}
			if snap := lib.Snapshot(); snap != nil {
				t.Fatalf("discarded refresh committed a snapshot: %+v", snap)
			}
		})
	}

	t.Run("cancel after read during profile sync", func(t *testing.T) {
		fake := newFakeTool(t)
		fake.write("status.json", postLoad)
		lib := newLibrary(t, fake, &recorder{}, time.Second)
		ctx, cancel := context.WithCancel(t.Context())
		defer cancel()
		lib.withPiSettingsSync = func(syncProfile func()) {
			syncProfile()
			cancel()
		}
		lib.refreshWithHook(ctx, lib.persistStandbyResumeIfIdle)
		if ctx.Err() == nil {
			t.Fatal("refresh did not reach profile sync")
		}
		if _, exists := ReadResumeLocalModels(fake.state); exists || lib.Snapshot() != nil {
			t.Fatal("cancelled refresh wrote standby state or committed a snapshot")
		}
	})

	t.Run("standby is durable at publication", func(t *testing.T) {
		fake := newFakeTool(t)
		fake.write("status.json", postLoad)
		published := false
		lib := New(Options{
			Tool:         &fake.tool,
			Environment:  map[string]string{"LOCALMODELS_FAKE_TOOL": "1", "PATH": os.Getenv("PATH")},
			JobDirectory: filepath.Join(t.TempDir(), "jobs"),
			Publish: func(snap wire.LocalModelsSnapshot) {
				if custom := modelState(snap, customID); custom == nil || custom.State != "loaded" {
					t.Errorf("published custom model = %+v, want loaded", custom)
				}
				if got, exists := ReadResumeLocalModels(fake.state); !exists || len(got) != 0 {
					t.Errorf("resume models at publication = (%v, %v), want ([], true)", got, exists)
				}
				published = true
			},
		})
		defer lib.Close()
		lib.refreshWithHook(t.Context(), lib.persistStandbyResumeIfIdle)
		if !published {
			t.Fatal("refresh did not publish the post-load snapshot")
		}
	})
}
