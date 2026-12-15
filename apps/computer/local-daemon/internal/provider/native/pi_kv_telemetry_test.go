package native

import (
	"context"
	"encoding/json"
	"log/slog"
	"math"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

type piKVCacheLogRecord struct {
	Msg                 string  `json:"msg"`
	OperationID         string  `json:"operation_id"`
	TurnIndex           int     `json:"turn_index"`
	Provider            string  `json:"provider"`
	Model               string  `json:"model"`
	Engine              string  `json:"engine"`
	InputTokens         int64   `json:"input_tokens"`
	CacheReadTokens     int64   `json:"cache_read_tokens"`
	CacheWriteTokens    int64   `json:"cache_write_tokens"`
	PromptTokens        int64   `json:"prompt_tokens"`
	OutputTokens        int64   `json:"output_tokens"`
	KVHitRatio          float64 `json:"kv_hit_ratio"`
	DeferredToolsLoaded bool    `json:"deferred_tools_loaded"`
}

func parsePiKVCacheLogs(t *testing.T, raw string) []piKVCacheLogRecord {
	t.Helper()
	var out []piKVCacheLogRecord
	for _, line := range strings.Split(strings.TrimSpace(raw), "\n") {
		if strings.TrimSpace(line) == "" {
			continue
		}
		var record piKVCacheLogRecord
		if err := json.Unmarshal([]byte(line), &record); err != nil {
			t.Fatalf("unmarshal log line %q: %v", line, err)
		}
		if record.Msg == piTurnKVCacheEvent {
			out = append(out, record)
		}
	}
	return out
}

func piDecodeEventFrame(t *testing.T, payload map[string]any) piEventFrame {
	t.Helper()
	raw, err := json.Marshal(payload)
	if err != nil {
		t.Fatal(err)
	}
	var frame piEventFrame
	if err := json.Unmarshal(raw, &frame); err != nil {
		t.Fatal(err)
	}
	return frame
}

func TestPiClassifyEngine(t *testing.T) {
	cases := []struct {
		name            string
		provider        string
		localEngine     string
		baseURL         string
		api             string
		strataPinActive bool
		want            string
	}{
		{
			name:            "strata_pin_active",
			provider:        "localmodels",
			localEngine:     "llama.cpp",
			strataPinActive: true,
			want:            "polystrata",
		},
		{
			name:        "local_engine_polystrata_without_poly_slug",
			provider:    "localmodels-lib-gemma-4-26b-q4-k-m",
			localEngine: "polystrata",
			baseURL:     "http://127.0.0.1:18100/v1",
			api:         "openai-completions",
			want:        "polystrata",
		},
		{
			name:        "local_engine_strata_normalizes_to_polystrata",
			provider:    "localmodels-lib-swift-1-5-iq3-s",
			localEngine: "strata",
			want:        "polystrata",
		},
		{
			name:        "local_engine_mlx",
			provider:    "localmodels-lib-qwen3-8b-mlx-4bit",
			localEngine: "mlx",
			baseURL:     "http://127.0.0.1:18100/v1",
			api:         "openai-completions",
			want:        "mlx",
		},
		{
			name:     "mlx_provider",
			provider: "mlx",
			want:     "mlx",
		},
		{
			name:     "polystrata_provider",
			provider: "polystrata",
			want:     "polystrata",
		},
		{
			name:     "strata_provider_normalizes_to_polystrata",
			provider: "strata",
			want:     "polystrata",
		},
		{
			name:        "llama_cpp_poly_coder_slug_is_not_polystrata",
			provider:    "localmodels-lib-poly-coder-q4-k-m",
			localEngine: "",
			baseURL:     "http://127.0.0.1:18100/v1",
			api:         "openai-completions",
			want:        "llama.cpp",
		},
		{
			name:     "localmodels_llama_cpp",
			provider: "localmodels-lib-inkling-2-mini-ud-q4-k-m",
			baseURL:  "http://127.0.0.1:18100/v1",
			api:      "openai-completions",
			want:     "llama.cpp",
		},
		{
			name:     "loopback_openai_completions",
			provider: "custom-local",
			baseURL:  "http://127.0.0.1:18199/v1",
			api:      "openai-completions",
			want:     "llama.cpp",
		},
		{
			name:     "byok_loopback_path_proxy_stays_byok",
			provider: "localmodels-byok",
			baseURL:  "http://127.0.0.1:54321/v1",
			api:      "openai-completions",
			want:     "localmodels-byok",
		},
		{
			name:     "cloud_provider",
			provider: "anthropic",
			baseURL:  "https://api.anthropic.com",
			api:      "anthropic-messages",
			want:     "anthropic",
		},
		{
			name: "empty_fallback",
			want: "cloud",
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			got := piClassifyEngine(tc.provider, tc.localEngine, tc.baseURL, tc.api, tc.strataPinActive)
			if got != tc.want {
				t.Fatalf("piClassifyEngine(%q, %q, %q, %q, %v) = %q, want %q", tc.provider, tc.localEngine, tc.baseURL, tc.api, tc.strataPinActive, got, tc.want)
			}
		})
	}
}

func TestPiWireUsageBoundsAndSaturatingPromptTokens(t *testing.T) {
	got := (piWireUsage{
		Input:      math.NaN(),
		Output:     math.Inf(1),
		CacheRead:  math.Inf(-1),
		CacheWrite: -42,
		Reasoning:  math.NaN(),
	}).count()
	if got != (TokenCount{}) {
		t.Fatalf("non-finite usage count = %+v, want zero TokenCount", got)
	}

	huge := (piWireUsage{
		Input:      1e30,
		Output:     100,
		CacheRead:  1e30,
		CacheWrite: 1e30,
		Reasoning:  1e30,
	}).count()
	if huge.Input != math.MaxInt64 || huge.CacheRead != math.MaxInt64 || huge.CacheWrite != math.MaxInt64 || huge.Reasoning != 100 {
		t.Fatalf("huge usage count = %+v", huge)
	}
	if sum := piSaturatingAddInt64(piSaturatingAddInt64(huge.Input, huge.CacheRead), huge.CacheWrite); sum != math.MaxInt64 {
		t.Fatalf("saturating sum = %d, want MaxInt64", sum)
	}
}

func TestPiTurnKVCacheTelemetryMultiTurnAndEngines(t *testing.T) {
	now := time.Unix(1_700_000_000, 0)

	t.Run("extension_status_turn0_turn1_deferred_turn2_timings_and_zero_usage_rejection", func(t *testing.T) {
		var logs piSyncBuffer
		logger := slog.New(slog.NewJSONHandler(&logs, nil))
		ctx, cancel := context.WithCancel(t.Context())
		t.Cleanup(cancel)

		proc := &piProcess{sessionID: "sess-kv-ext", pending: map[string]chan piReply{}}
		turn := newPiTurn(ctx, cancel, proc, false, releaseFence{}, logger)
		turn.operationID = "op-kv-ext"
		if err := proc.bind(turn); err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { proc.unbind(turn) })

		sendKVStatus := func(meta map[string]any) {
			statusText, err := json.Marshal(meta)
			if err != nil {
				t.Fatal(err)
			}
			raw, err := json.Marshal(map[string]any{
				"type":       "extension_ui_request",
				"id":         "kv-status",
				"method":     "setStatus",
				"statusKey":  piKVCacheStatusKey,
				"statusText": string(statusText),
			})
			if err != nil {
				t.Fatal(err)
			}
			proc.answerDialog(raw)
		}

		turn.apply(piDecodeEventFrame(t, map[string]any{"type": "agent_start"}), now)

		// Zeroed usage on pre-response error or aborted assistant messages must
		// not emit any pi.turn.kv_cache record.
		turn.apply(piDecodeEventFrame(t, map[string]any{"type": "turn_start", "turnIndex": 0}), now)
		turn.apply(piDecodeEventFrame(t, map[string]any{
			"type": "message_end",
			"message": map[string]any{
				"role":         "assistant",
				"provider":     "localmodels-lib-inkling-2-mini-ud-q4-k-m",
				"model":        "Inkling-2-Mini-UD-Q4_K_M",
				"stopReason":   "error",
				"errorMessage": "connection refused",
				"content":      []any{},
				"usage":        map[string]any{"input": 0, "output": 0, "cacheRead": 0, "cacheWrite": 0},
			},
		}), now)
		turn.apply(piDecodeEventFrame(t, map[string]any{
			"type": "message_end",
			"message": map[string]any{
				"role":       "assistant",
				"provider":   "localmodels-lib-inkling-2-mini-ud-q4-k-m",
				"model":      "Inkling-2-Mini-UD-Q4_K_M",
				"stopReason": "aborted",
				"content":    []any{},
				"usage":      map[string]any{"input": 0, "output": 10, "cacheRead": 0, "cacheWrite": 0},
			},
		}), now)
		if got := parsePiKVCacheLogs(t, logs.String()); len(got) != 0 {
			t.Fatalf("zero-prompt error/aborted messages logged %+v, want none", got)
		}

		// Turn 0: Poly-Coder on llama.cpp (bare "poly" in model & provider slug)
		// must classify as llama.cpp, never polystrata.
		turn.apply(piDecodeEventFrame(t, map[string]any{"type": "turn_start", "turnIndex": 0}), now)
		sendKVStatus(map[string]any{
			"turnIndex":           0,
			"provider":            "localmodels-lib-poly-coder-q4-k-m",
			"model":               "Poly-Coder-Q4_K_M",
			"strataPinActive":     false,
			"deferredToolsLoaded": false,
		})
		turn.apply(piDecodeEventFrame(t, map[string]any{
			"type": "message_end",
			"message": map[string]any{
				"role":       "assistant",
				"provider":   "localmodels-lib-poly-coder-q4-k-m",
				"model":      "Poly-Coder-Q4_K_M",
				"stopReason": "toolUse",
				"content":    []any{},
				"usage":      map[string]any{"input": 2000, "output": 30, "cacheRead": 0, "cacheWrite": 0},
			},
		}), now)

		// Turn 1: deferred MCP tools loaded after tool_search.
		turn.apply(piDecodeEventFrame(t, map[string]any{"type": "turn_start", "turnIndex": 1}), now)
		sendKVStatus(map[string]any{
			"turnIndex":           1,
			"provider":            "localmodels-lib-poly-coder-q4-k-m",
			"model":               "Poly-Coder-Q4_K_M",
			"strataPinActive":     false,
			"deferredToolsLoaded": true,
		})
		turn.apply(piDecodeEventFrame(t, map[string]any{
			"type": "message_end",
			"message": map[string]any{
				"role":       "assistant",
				"provider":   "localmodels-lib-poly-coder-q4-k-m",
				"model":      "Poly-Coder-Q4_K_M",
				"stopReason": "toolUse",
				"content":    []any{},
				"usage":      map[string]any{"input": 500, "output": 45, "cacheRead": 1500, "cacheWrite": 0},
			},
		}), now)

		// Turn 2: llama.cpp SSE timings.cache_n=7200, timings.prompt_n=800 when
		// message.usage has input=8000, cacheRead=0 because cached_tokens was absent.
		turn.apply(piDecodeEventFrame(t, map[string]any{"type": "turn_start", "turnIndex": 2}), now)
		sendKVStatus(map[string]any{
			"turnIndex":           2,
			"provider":            "localmodels-lib-poly-coder-q4-k-m",
			"model":               "Poly-Coder-Q4_K_M",
			"strataPinActive":     false,
			"inputTokens":         800,
			"cacheReadTokens":     7200,
			"cacheWriteTokens":    0,
			"outputTokens":        120,
			"deferredToolsLoaded": true,
		})
		turn.apply(piDecodeEventFrame(t, map[string]any{
			"type": "message_end",
			"message": map[string]any{
				"role":       "assistant",
				"provider":   "localmodels-lib-poly-coder-q4-k-m",
				"model":      "Poly-Coder-Q4_K_M",
				"stopReason": "stop",
				"content":    []any{map[string]any{"type": "text", "text": "done"}},
				"usage":      map[string]any{"input": 8000, "output": 120, "cacheRead": 0, "cacheWrite": 0},
			},
		}), now)

		records := parsePiKVCacheLogs(t, logs.String())
		if len(records) != 3 {
			t.Fatalf("records = %+v, want 3", records)
		}
		want := []piKVCacheLogRecord{
			{
				Msg: piTurnKVCacheEvent, OperationID: "op-kv-ext", TurnIndex: 0,
				Provider: "localmodels-lib-poly-coder-q4-k-m", Model: "Poly-Coder-Q4_K_M", Engine: "llama.cpp",
				InputTokens: 2000, CacheReadTokens: 0, CacheWriteTokens: 0, PromptTokens: 2000, OutputTokens: 30,
				KVHitRatio: 0, DeferredToolsLoaded: false,
			},
			{
				Msg: piTurnKVCacheEvent, OperationID: "op-kv-ext", TurnIndex: 1,
				Provider: "localmodels-lib-poly-coder-q4-k-m", Model: "Poly-Coder-Q4_K_M", Engine: "llama.cpp",
				InputTokens: 500, CacheReadTokens: 1500, CacheWriteTokens: 0, PromptTokens: 2000, OutputTokens: 45,
				KVHitRatio: 0.75, DeferredToolsLoaded: true,
			},
			{
				Msg: piTurnKVCacheEvent, OperationID: "op-kv-ext", TurnIndex: 2,
				Provider: "localmodels-lib-poly-coder-q4-k-m", Model: "Poly-Coder-Q4_K_M", Engine: "llama.cpp",
				InputTokens: 800, CacheReadTokens: 7200, CacheWriteTokens: 0, PromptTokens: 8000, OutputTokens: 120,
				KVHitRatio: 0.9, DeferredToolsLoaded: true,
			},
		}
		for i := range want {
			if records[i] != want[i] {
				t.Fatalf("record[%d] = %+v, want %+v", i, records[i], want[i])
			}
		}

		var modelResponses []ModelResponse
		for {
			select {
			case ev := <-turn.events:
				if ev.Kind == EventModelResponse && ev.Response != nil {
					modelResponses = append(modelResponses, *ev.Response)
				}
			default:
				goto drained
			}
		}
	drained:
		if len(modelResponses) < 3 {
			t.Fatalf("expected at least 3 EventModelResponse events, got %d", len(modelResponses))
		}
		last := modelResponses[len(modelResponses)-1]
		if last.Usage.CacheRead != 7200 || last.Usage.Input != 800 || last.Usage.Output != 120 {
			t.Fatalf("timings.cache_n fallback not propagated to ModelResponse.Usage: got %+v, want Input=800 CacheRead=7200 Output=120", last.Usage)
		}
	})

	t.Run("rpc_frames_zero_match_tool_search_and_intra_run_agent_start_reset", func(t *testing.T) {
		agentDir := t.TempDir()
		if err := os.WriteFile(filepath.Join(agentDir, "models.json"), []byte(`{
  "providers": {
    "loopback-llama": {
      "baseUrl": "http://127.0.0.1:18199/v1",
      "api": "openai-completions"
    }
  }
}`), 0o600); err != nil {
			t.Fatal(err)
		}
		var logs piSyncBuffer
		logger := slog.New(slog.NewJSONHandler(&logs, nil))
		ctx, cancel := context.WithCancel(t.Context())
		t.Cleanup(cancel)

		proc := &piProcess{
			sessionID:         "sess-kv-rpc",
			providerEndpoints: piLoadProviderEndpoints(agentDir),
		}
		turn := newPiTurn(ctx, cancel, proc, false, releaseFence{}, logger)
		turn.operationID = "op-kv-rpc"

		turn.apply(piDecodeEventFrame(t, map[string]any{"type": "agent_start"}), now)
		// Turn 0 calls tool_search with 0 matches (details.loaded = []): must stay false.
		turn.apply(piDecodeEventFrame(t, map[string]any{
			"type": "message_end",
			"message": map[string]any{
				"role":       "assistant",
				"provider":   "loopback-llama",
				"model":      "Inkling-2-Mini-UD-Q4_K_M",
				"stopReason": "toolUse",
				"content":    []any{},
				"usage":      map[string]any{"input": 0, "output": 20, "cacheRead": 0, "cacheWrite": 1600},
			},
		}), now)
		turn.apply(piDecodeEventFrame(t, map[string]any{
			"type":       "tool_execution_end",
			"toolName":   "tool_search",
			"toolCallId": "call-ts-empty",
			"isError":    false,
			"result": map[string]any{
				"content": []any{map[string]any{"type": "text", "text": "No matching tools found."}},
				"details": map[string]any{"loaded": []string{}},
			},
		}), now)

		// Turn 1 still has DeferredToolsLoaded == false, then loads 1 deferred tool.
		turn.apply(piDecodeEventFrame(t, map[string]any{
			"type": "message_end",
			"message": map[string]any{
				"role":       "assistant",
				"provider":   "loopback-llama",
				"model":      "Inkling-2-Mini-UD-Q4_K_M",
				"stopReason": "toolUse",
				"content":    []any{},
				"usage":      map[string]any{"input": 100, "output": 20, "cacheRead": 1500, "cacheWrite": 0},
			},
		}), now)
		turn.apply(piDecodeEventFrame(t, map[string]any{
			"type":       "tool_execution_end",
			"toolName":   "tool_search",
			"toolCallId": "call-ts-loaded",
			"isError":    false,
			"result": map[string]any{
				"content": []any{map[string]any{"type": "text", "text": "Loaded 1 tool."}},
				"details": map[string]any{"loaded": []string{"mcp__computer__ui_exec"}},
			},
		}), now)

		// Intra-run retry emits a second agent_start while t.running is already true:
		// turnIndex resets to 0 while deferred_tools_loaded stays true.
		turn.apply(piDecodeEventFrame(t, map[string]any{"type": "agent_start"}), now)
		turn.apply(piDecodeEventFrame(t, map[string]any{
			"type": "message_end",
			"message": map[string]any{
				"role":       "assistant",
				"provider":   "loopback-llama",
				"model":      "Inkling-2-Mini-UD-Q4_K_M",
				"stopReason": "stop",
				"content":    []any{},
				"usage":      map[string]any{"input": 400, "output": 35, "cacheRead": 1600, "cacheWrite": 0},
			},
		}), now)

		records := parsePiKVCacheLogs(t, logs.String())
		if len(records) != 3 {
			t.Fatalf("records = %+v, want 3", records)
		}
		if records[0].TurnIndex != 0 || records[0].Engine != "llama.cpp" || records[0].PromptTokens != 1600 || records[0].DeferredToolsLoaded {
			t.Fatalf("turn 0 record = %+v", records[0])
		}
		if records[1].TurnIndex != 1 || records[1].DeferredToolsLoaded {
			t.Fatalf("turn 1 after 0-match tool_search = %+v, want DeferredToolsLoaded=false", records[1])
		}
		if records[2].TurnIndex != 0 || !records[2].DeferredToolsLoaded || records[2].KVHitRatio != 0.8 {
			t.Fatalf("retry turn 0 record = %+v, want TurnIndex=0 DeferredToolsLoaded=true KVHitRatio=0.8", records[2])
		}
	})

	t.Run("structured_local_engine_supports_polystrata_mlx_llama_and_updates_on_resident_reuse", func(t *testing.T) {
		h := piNewResidentHome(t, nil)
		var logs piSyncBuffer
		h.profile.Logger = slog.New(slog.NewJSONHandler(&logs, nil))
		h.profile.TaskID = "op-poly-1"
		h.profile.LocalEngine = "polystrata"

		const gemmaModel = "localmodels-lib-gemma-4-26b-q4-k-m/Gemma-4-26B-Q4_K_M"
		if _, out := h.turn("first", RunSpec{AssignSessionID: "sess-gemma", Model: gemmaModel}); out.Status != statusCompleted {
			t.Fatalf("first turn = %+v", out)
		}

		h.profile.TaskID = "op-mlx-2"
		h.profile.LocalEngine = "mlx"
		if _, out := h.turn("second", RunSpec{ResumeID: "sess-gemma", Model: gemmaModel}); out.Status != statusCompleted || h.lines("spawn") != 1 {
			t.Fatalf("mlx reused turn = %+v spawns=%d", out, h.lines("spawn"))
		}

		// Reusing the same parked process with updated Profile.LocalEngine must
		// adopt the new Operation's LocalEngine rather than freezing on piProcess.
		h.profile.TaskID = "op-llama-3"
		h.profile.LocalEngine = "llama.cpp"
		if _, out := h.turn("third", RunSpec{ResumeID: "sess-gemma", Model: gemmaModel}); out.Status != statusCompleted || h.lines("spawn") != 1 {
			t.Fatalf("llama reused turn = %+v spawns=%d", out, h.lines("spawn"))
		}

		records := parsePiKVCacheLogs(t, logs.String())
		if len(records) != 3 {
			t.Fatalf("records = %+v, want 3", records)
		}
		if records[0].OperationID != "op-poly-1" || records[0].Engine != "polystrata" {
			t.Fatalf("run 1 record = %+v, want op-poly-1 / polystrata", records[0])
		}
		if records[1].OperationID != "op-mlx-2" || records[1].Engine != "mlx" {
			t.Fatalf("run 2 record = %+v, want op-mlx-2 / mlx", records[1])
		}
		if records[2].OperationID != "op-llama-3" || records[2].Engine != "llama.cpp" {
			t.Fatalf("run 3 record = %+v, want op-llama-3 / llama.cpp", records[2])
		}
	})

	t.Run("warmup_pi_prefix_logs_polystrata_kv_cache", func(t *testing.T) {
		program, err := os.Executable()
		if err != nil {
			t.Fatal(err)
		}
		temp := t.TempDir()
		extPath := filepath.Join(temp, "pi-mcp.mjs")
		if err := os.WriteFile(extPath, []byte("// fake extension\n"), 0o600); err != nil {
			t.Fatal(err)
		}
		instructionsPath := filepath.Join(temp, "meta.md")
		if err := os.WriteFile(instructionsPath, []byte("Static prefix"), 0o600); err != nil {
			t.Fatal(err)
		}
		var logs piSyncBuffer
		profile := Profile{
			Program:             program,
			ManagedMCPExtension: extPath,
			TaskID:              "op-warmup-kv",
			Logger:              slog.New(slog.NewJSONHandler(&logs, nil)),
			Env: map[string]string{
				piFakeEnv: "prefix-warmup",
			},
		}
		pin := StrataPinSpec{Name: "linger-meta", PrefillOnly: true, Resident: "ram"}
		if err := WarmupPiPrefix(t.Context(), profile, temp, instructionsPath, "localmodels/test-qwen", "", pin, nil); err != nil {
			t.Fatalf("WarmupPiPrefix: %v", err)
		}
		records := parsePiKVCacheLogs(t, logs.String())
		if len(records) != 1 {
			t.Fatalf("records = %+v, want 1", records)
		}
		got := records[0]
		if got.OperationID != "op-warmup-kv" || got.TurnIndex != 0 || got.Provider != "localmodels" || got.Model != "test-qwen" || got.Engine != "polystrata" || got.InputTokens != 100 || got.CacheWriteTokens != 100 || got.PromptTokens != 200 || got.KVHitRatio != 0 || got.DeferredToolsLoaded {
			t.Fatalf("warmup record = %+v", got)
		}
	})
}
