import type { LocalModelTelemetrySnapshot } from "@linger/wire-contracts/runner-gateway/types";
import { describe, expect, it } from "vitest";

import { encodeExecutionContextRef } from "../../../src/agent/executor/context-ref.js";
import {
  isLocalModelRequest,
  LocalModelRequestBuffer,
} from "../../../src/agent/runner-gateway/local-model-request-buffer.js";

function baseSnapshot(
  overrides: Partial<LocalModelTelemetrySnapshot> = {},
): LocalModelTelemetrySnapshot {
  return {
    schema_version: "2.0",
    observed_at: "2026-12-13T16:00:00.000Z",
    computer: {
      id: "comp-1",
      name: "Workstation",
      os: "darwin",
      arch: "arm64",
      status: "online",
      last_seen_at: "2026-12-13T16:00:00.000Z",
    },
    engine_state: "idle",
    active_model: {
      id: "qwen3-32b:Q4_K_M",
      name: "Qwen3 32B",
      engine: "llama.cpp",
      context_tokens: 32_768,
      queued_requests: 0,
    },
    loaded_models: [],
    speed: {},
    session_totals: {
      requests: 0,
      prompt_tokens: 0,
      reused_tokens: 0,
      output_tokens: 0,
      prompt_ms: 0,
      decode_ms: 0,
    },
    context_fill: {
      total_tokens: 32_768,
      cached_tokens: 0,
      reading_tokens: 0,
      answer_tokens: 0,
      free_tokens: 32_768,
      utilization_pct: 0,
      source: "none",
    },
    hardware: {
      unified_memory: true,
      gpu: { count: 1 },
      cpu: { physical_cores: 10, logical_threads: 10 },
      memory: { pressure: "normal" },
      disk: {},
    },
    bottleneck: {
      code: "idle",
      severity: "ok",
      summary: "Model loaded and idle",
    },
    history: {
      decode_tok_s: [],
      prefill_tok_s: [],
      gpu_util_pct: [],
      vram_used_bytes: [],
      gpu_temp_c: [],
      gpu_power_w: [],
      pcie_rx_mb_s: [],
      cpu_util_pct: [],
      disk_read_mb_s: [],
      ram_used_bytes: [],
    },
    recent_requests: [],
    provenance: {
      engine: "live",
      speed: "measured",
      context_fill: "unavailable",
      gpu: "unavailable",
      pcie: "unavailable",
      cpu: "measured",
      memory: "measured",
      disk: "unavailable",
      requests: "unavailable",
    },
    ...overrides,
  };
}

describe("LocalModelRequestBuffer", () => {
  it("tracks active Direct-Pi operations and completed turns for llama.cpp fallback", () => {
    const nowMs = 1_700_000_005_000;
    const buffer = new LocalModelRequestBuffer({ now: () => nowMs });

    const contextKey = encodeExecutionContextRef({
      kind: "meta",
      agentId: "agent_1",
      roomId: "room_42",
    });
    buffer.recordOperationStart({
      computerId: "comp-1",
      operationId: "op-1",
      agentId: "agent_1",
      executionContextKey: contextKey,
      runtimeType: "pi",
      model: "localmodels-lib-abc/qwen3-32b",
      startedAtUnixMs: 1_700_000_000_000,
    });

    // While active, enrichSnapshot includes the in-flight request row at the top.
    const liveSnap = buffer.enrichSnapshot(
      "comp-1",
      baseSnapshot({
        engine_state: "generating",
        active_model: {
          id: "qwen3-32b:Q4_K_M",
          name: "Qwen3 32B",
          engine: "llama.cpp",
          context_tokens: 32_768,
          queued_requests: 0,
          prompt_tokens: 1_200,
          reused_tokens: 900,
          generated_tokens: 80,
        },
      }),
    );

    expect(liveSnap.recent_requests).toHaveLength(1);
    expect(liveSnap.recent_requests[0]).toMatchObject({
      id: "active:op-1",
      status: "streaming",
      duration_s: 5,
      model: "qwen3-32b",
      engine: "llama.cpp",
      prompt_tokens: 1_200,
      reused_tokens: 900,
      output_tokens: 80,
      agent_id: "agent_1",
      room_id: "room_42",
      source_kind: "agent",
    });
    expect(liveSnap.provenance.requests).toBe("live");

    // Complete turn and retire operation.
    buffer.recordModelResponse({
      computerId: "comp-1",
      operationId: "op-1",
      agentId: "agent_1",
      executionContextKey: contextKey,
      runtimeType: "pi",
      model: "localmodels-lib-abc/qwen3-32b",
      messageId: "msg-101",
      startedAtUnixMs: 1_700_000_000_000,
      firstItemAtUnixMs: 1_700_000_000_500,
      respondedAtUnixMs: 1_700_000_004_500,
      usage: {
        input: 300,
        cache_read: 900,
        cache_write: 0,
        output: 200,
      },
    });
    buffer.recordOperationEnded("comp-1", "op-1");

    const doneSnap = buffer.enrichSnapshot("comp-1", baseSnapshot());
    expect(doneSnap.recent_requests).toHaveLength(1);
    expect(doneSnap.recent_requests[0]).toMatchObject({
      id: "msg-101",
      status: "done",
      duration_s: 4.5,
      prompt_tokens: 1_200,
      reused_tokens: 900,
      output_tokens: 200,
      ttft_ms: 500,
      decode_tok_s: 50,
      agent_id: "agent_1",
      room_id: "room_42",
      source_kind: "agent",
      engine: "llama.cpp",
    });
    expect(doneSnap.session_totals).toMatchObject({
      requests: 1,
      prompt_tokens: 1_200,
      reused_tokens: 900,
      output_tokens: 200,
      prompt_reused_pct: 75,
      avg_prompt_tokens: 1_200,
      avg_output_tokens: 200,
    });
    expect(doneSnap.provenance.requests).toBe("measured");
  });

  it("filters out cloud and BYOK providers while accepting local model_invoke calls", () => {
    const buffer = new LocalModelRequestBuffer();

    buffer.recordOperationStart({
      computerId: "comp-1",
      operationId: "op-cloud",
      agentId: "agent_1",
      executionContextKey: encodeExecutionContextRef({
        kind: "meta",
        agentId: "agent_1",
        roomId: "room_1",
      }),
      runtimeType: "pi",
      model: "anthropic/claude-sonnet-4-5",
      startedAtUnixMs: 1_700_000_000_000,
    });
    buffer.recordOperationStart({
      computerId: "comp-1",
      operationId: "op-byok",
      agentId: "agent_1",
      executionContextKey: encodeExecutionContextRef({
        kind: "meta",
        agentId: "agent_1",
        roomId: "room_1",
      }),
      runtimeType: "pi",
      model: "localmodels-byok/gpt-5",
      startedAtUnixMs: 1_700_000_000_000,
    });
    buffer.recordModelInvoke({
      computerId: "comp-1",
      invokeId: "inv-voice-1",
      kind: "voice_reply",
      runtimeType: "pi",
      agentId: "agent_voice",
      model: "localmodels/qwen3-8b",
      startedAtUnixMs: 1_700_000_001_000,
      durationMs: 2_000,
      outcome: "completed",
      usage: {
        input_tokens: 1_000,
        cached_input_tokens: 600,
        input_includes_cached: true,
        output_tokens: 100,
      },
    });
    buffer.recordModelInvoke({
      computerId: "comp-1",
      invokeId: "inv-summary-2",
      kind: "memory_extract",
      runtimeType: "pi",
      model: "polystrata/qwen3-32b",
      startedAtUnixMs: 1_700_000_005_000,
      durationMs: 1_000,
      outcome: "timed_out",
      usage: {
        input_tokens: 400,
        cached_input_tokens: 100,
        input_includes_cached: false,
        output_tokens: 0,
      },
    });

    const snap = buffer.enrichSnapshot("comp-1", baseSnapshot());
    expect(snap.recent_requests).toHaveLength(2);
    expect(snap.recent_requests[0]).toMatchObject({
      id: "invoke:inv-summary-2",
      status: "timeout",
      prompt_tokens: 500,
      reused_tokens: 100,
      output_tokens: 0,
      source_kind: "model_invoke",
    });
    expect(snap.recent_requests[1]).toMatchObject({
      id: "invoke:inv-voice-1",
      status: "done",
      prompt_tokens: 1_000,
      reused_tokens: 600,
      output_tokens: 100,
      decode_tok_s: 50,
      agent_id: "agent_voice",
      source_kind: "voice",
    });
  });

  it("annotates PolyStrata engine request rows without overwriting engine metrics", () => {
    const buffer = new LocalModelRequestBuffer();
    buffer.recordModelResponse({
      computerId: "comp-1",
      operationId: "op-ps",
      agentId: "agent_coder",
      executionContextKey: encodeExecutionContextRef({
        kind: "meta",
        agentId: "agent_coder",
        roomId: "room_dev",
      }),
      runtimeType: "pi",
      model: "polystrata/qwen3-coder-30b",
      messageId: "msg-ps-1",
      startedAtUnixMs: 1_700_000_010_200,
      firstItemAtUnixMs: 1_700_000_010_650,
      respondedAtUnixMs: 1_700_000_014_200,
      usage: {
        input: 200,
        cache_read: 1_800,
        cache_write: 0,
        output: 310,
      },
    });

    const polySnap = baseSnapshot({
      active_model: {
        id: "qwen3-coder-30b",
        name: "Qwen3 Coder 30B",
        engine: "polystrata",
        context_tokens: 65_536,
        queued_requests: 0,
      },
      recent_requests: [
        {
          id: "ps-req-77",
          started_at_unix_ms: 1_700_000_010_000,
          duration_s: 4.1,
          status: "done",
          model: "qwen3-coder-30b",
          engine: "polystrata",
          prompt_tokens: 2_000,
          reused_tokens: 1_800,
          output_tokens: 300,
          prefill_tok_s: 842.5,
          decode_tok_s: 88.2,
          vram_hit_rate_pct: 94.6,
          pcie_share_pct: 12.1,
          source_kind: "engine",
        },
      ],
    });

    const enriched = buffer.enrichSnapshot("comp-1", polySnap);
    expect(enriched.recent_requests).toHaveLength(1);
    expect(enriched.recent_requests[0]).toEqual({
      id: "ps-req-77",
      started_at_unix_ms: 1_700_000_010_000,
      duration_s: 4.1,
      status: "done",
      model: "qwen3-coder-30b",
      engine: "polystrata",
      prompt_tokens: 2_000,
      reused_tokens: 1_800,
      output_tokens: 300,
      ttft_ms: 450,
      prefill_tok_s: 842.5,
      decode_tok_s: 88.2,
      vram_hit_rate_pct: 94.6,
      pcie_share_pct: 12.1,
      agent_id: "agent_coder",
      room_id: "room_dev",
      source_kind: "agent",
    });
  });

  it("caps stored requests at 50 newest-first", () => {
    const buffer = new LocalModelRequestBuffer();
    for (let i = 0; i < 65; i += 1) {
      buffer.recordModelInvoke({
        computerId: "comp-1",
        invokeId: `inv-${i}`,
        kind: "summarize",
        runtimeType: "pi",
        model: "localmodels/qwen3-4b",
        startedAtUnixMs: 1_700_000_000_000 + i * 1_000,
        durationMs: 500,
        outcome: "completed",
        usage: {
          input_tokens: 100,
          cached_input_tokens: 0,
          input_includes_cached: false,
          output_tokens: 20,
        },
      });
    }

    const snap = buffer.enrichSnapshot("comp-1", baseSnapshot());
    expect(snap.recent_requests).toHaveLength(50);
    expect(snap.recent_requests[0]?.id).toBe("invoke:inv-64");
    expect(snap.recent_requests[49]?.id).toBe("invoke:inv-15");
  });

  it("enforces strict local-only allowlist and rejects BYOK, cloud, and empty models", () => {
    const accepted = [
      "localmodels-lib-abc/qwen3-32b",
      "localmodels-library/qwen3-32b",
      "localmodels/qwen3-8b",
      "polystrata/qwen3-30b-a3b",
      "llama.cpp/qwen3-8b",
      "strata/qwen3-30b",
      "mlx/qwen3-14b",
      "  PolyStrata/Qwen3-32B ",
    ];
    for (const model of accepted) {
      expect(isLocalModelRequest("pi", model)).toBe(true);
    }

    const rejected = [
      undefined,
      "",
      "   ",
      "qwen3-8b",
      "localmodels-byok",
      "localmodels-byok/gpt-5",
      "localmodels/localmodels-byok",
      "localmodels/localmodels-byok/gpt-5",
      "localmodels/localmodels-byok-custom",
      "bedrock/anthropic.claude-sonnet-4-5",
      "vertex/gemini-2.5-pro",
      "anthropic/claude-sonnet-4-5",
      "openai/gpt-5",
      "groq/llama-3.3-70b",
      "mistral/mistral-large",
    ];
    for (const model of rejected) {
      expect(isLocalModelRequest("pi", model)).toBe(false);
    }

    // Verify rejected models never enter the buffer.
    const buffer = new LocalModelRequestBuffer();
    const ctxKey = encodeExecutionContextRef({
      kind: "meta",
      agentId: "agent_1",
      roomId: "room_1",
    });
    for (const [idx, model] of rejected.entries()) {
      buffer.recordOperationStart({
        computerId: "comp-filter",
        operationId: `op-rej-${idx}`,
        agentId: "agent_1",
        executionContextKey: ctxKey,
        runtimeType: "pi",
        ...(model !== undefined ? { model } : {}),
        startedAtUnixMs: 1_700_000_000_000 + idx,
      });
      buffer.recordModelResponse({
        computerId: "comp-filter",
        operationId: `op-rej-${idx}`,
        agentId: "agent_1",
        executionContextKey: ctxKey,
        runtimeType: "pi",
        ...(model !== undefined ? { model } : {}),
        startedAtUnixMs: 1_700_000_000_000 + idx,
        respondedAtUnixMs: 1_700_000_001_000 + idx,
        usage: { input: 100, cache_read: 0, cache_write: 0, output: 20 },
      });
    }
    expect(buffer.trackedComputerCount).toBe(0);
    expect(
      buffer.enrichSnapshot("comp-filter", baseSnapshot()).recent_requests,
    ).toHaveLength(0);

    // An operation started with a local model still accepts responses whose echoed
    // model omits the provider prefix or omits model altogether.
    buffer.recordOperationStart({
      computerId: "comp-filter",
      operationId: "op-local-1",
      agentId: "agent_1",
      executionContextKey: ctxKey,
      runtimeType: "pi",
      model: "localmodels-lib-abc/qwen3-32b",
      startedAtUnixMs: 1_700_000_010_000,
    });
    buffer.recordModelResponse({
      computerId: "comp-filter",
      operationId: "op-local-1",
      agentId: "agent_1",
      executionContextKey: ctxKey,
      runtimeType: "pi",
      model: "qwen3-32b",
      messageId: "msg-local-echo",
      startedAtUnixMs: 1_700_000_010_000,
      respondedAtUnixMs: 1_700_000_012_000,
      usage: { input: 200, cache_read: 0, cache_write: 0, output: 40 },
    });
    buffer.recordOperationEnded("comp-filter", "op-local-1");
    expect(
      buffer.enrichSnapshot("comp-filter", baseSnapshot()).recent_requests,
    ).toHaveLength(1);
  });

  it("evicts least-recently-used computers at cap and prunes empty computer entries", () => {
    const buffer = new LocalModelRequestBuffer({ maxComputers: 3 });
    const ctxKey = encodeExecutionContextRef({
      kind: "meta",
      agentId: "agent_1",
      roomId: "room_1",
    });

    // Empty-entry pruning: start then end without any completed response.
    buffer.recordOperationStart({
      computerId: "comp-transient",
      operationId: "op-transient",
      agentId: "agent_1",
      executionContextKey: ctxKey,
      runtimeType: "pi",
      model: "localmodels/qwen3-8b",
      startedAtUnixMs: 1_700_000_000_000,
    });
    expect(buffer.trackedComputerCount).toBe(1);
    buffer.recordOperationEnded("comp-transient", "op-transient");
    expect(buffer.trackedComputerCount).toBe(0);

    // Fill to maxComputers=3: comp-a, comp-b, comp-c.
    for (const computerId of ["comp-a", "comp-b", "comp-c"]) {
      buffer.recordModelInvoke({
        computerId,
        invokeId: `inv-${computerId}`,
        kind: "summarize",
        runtimeType: "pi",
        model: "localmodels/qwen3-8b",
        startedAtUnixMs: 1_700_000_001_000,
        durationMs: 250,
        outcome: "completed",
        usage: {
          input_tokens: 50,
          cached_input_tokens: 0,
          input_includes_cached: false,
          output_tokens: 10,
        },
      });
    }
    expect(buffer.trackedComputerCount).toBe(3);

    // Touch comp-a so comp-b becomes least-recently-used.
    expect(
      buffer.enrichSnapshot("comp-a", baseSnapshot()).recent_requests,
    ).toHaveLength(1);

    // Adding comp-d evicts comp-b, preserving comp-a, comp-c, comp-d.
    buffer.recordModelInvoke({
      computerId: "comp-d",
      invokeId: "inv-comp-d",
      kind: "summarize",
      runtimeType: "pi",
      model: "localmodels/qwen3-8b",
      startedAtUnixMs: 1_700_000_002_000,
      durationMs: 250,
      outcome: "completed",
      usage: {
        input_tokens: 50,
        cached_input_tokens: 0,
        input_includes_cached: false,
        output_tokens: 10,
      },
    });
    expect(buffer.trackedComputerCount).toBe(3);
    expect(
      buffer.enrichSnapshot("comp-b", baseSnapshot()).recent_requests,
    ).toHaveLength(0);
    expect(
      buffer.enrichSnapshot("comp-a", baseSnapshot()).recent_requests,
    ).toHaveLength(1);
    expect(
      buffer.enrichSnapshot("comp-c", baseSnapshot()).recent_requests,
    ).toHaveLength(1);
    expect(
      buffer.enrichSnapshot("comp-d", baseSnapshot()).recent_requests,
    ).toHaveLength(1);

    // Default cap bounds at 512 computers.
    const defaultBuffer = new LocalModelRequestBuffer();
    for (let i = 0; i < 520; i += 1) {
      defaultBuffer.recordModelInvoke({
        computerId: `c-${i}`,
        invokeId: `inv-${i}`,
        kind: "summarize",
        runtimeType: "pi",
        model: "localmodels/qwen3-8b",
        startedAtUnixMs: 1_700_000_000_000 + i,
        durationMs: 100,
        outcome: "completed",
      });
    }
    expect(defaultBuffer.trackedComputerCount).toBe(512);
    expect(
      defaultBuffer.enrichSnapshot("c-0", baseSnapshot()).recent_requests,
    ).toHaveLength(0);
    expect(
      defaultBuffer.enrichSnapshot("c-519", baseSnapshot()).recent_requests,
    ).toHaveLength(1);
  });

  it("does not synthesize fake streaming rows when an operation is open while the engine is idle or unloaded", () => {
    const buffer = new LocalModelRequestBuffer({
      now: () => 1_700_000_030_000,
    });
    const ctxKey = encodeExecutionContextRef({
      kind: "meta",
      agentId: "agent_1",
      roomId: "room_42",
    });
    buffer.recordOperationStart({
      computerId: "comp-1",
      operationId: "op-tool-wait",
      agentId: "agent_1",
      executionContextKey: ctxKey,
      runtimeType: "pi",
      model: "localmodels-lib-abc/qwen3-32b",
      startedAtUnixMs: 1_700_000_000_000,
    });

    // llama.cpp while engine is idle (e.g. waiting on tool execution or permission review).
    const idleLlama = buffer.enrichSnapshot(
      "comp-1",
      baseSnapshot({ engine_state: "idle" }),
    );
    expect(idleLlama.recent_requests).toHaveLength(0);
    expect(idleLlama.provenance.requests).toBe("unavailable");

    const unloadedLlama = buffer.enrichSnapshot(
      "comp-1",
      baseSnapshot({ engine_state: "unloaded", active_model: undefined }),
    );
    expect(unloadedLlama.recent_requests).toHaveLength(0);

    // PolyStrata while engine is idle with one finished engine row.
    const idlePoly = buffer.enrichSnapshot(
      "comp-1",
      baseSnapshot({
        engine_state: "idle",
        active_model: {
          id: "qwen3-30b",
          name: "Qwen3 30B",
          engine: "polystrata",
          context_tokens: 65_536,
          queued_requests: 0,
        },
        recent_requests: [
          {
            id: "ps-done-1",
            started_at_unix_ms: 1_700_000_001_000,
            duration_s: 2.1,
            status: "done",
            model: "qwen3-30b",
            engine: "polystrata",
            prompt_tokens: 500,
            reused_tokens: 200,
            output_tokens: 80,
            source_kind: "engine",
          },
        ],
      }),
    );
    expect(idlePoly.recent_requests).toHaveLength(1);
    expect(idlePoly.recent_requests[0]?.id).toBe("ps-done-1");
    expect(idlePoly.recent_requests[0]?.status).toBe("done");

    // Once the engine actually enters reading or generating, the active row appears.
    const readingSnap = buffer.enrichSnapshot(
      "comp-1",
      baseSnapshot({ engine_state: "reading" }),
    );
    expect(readingSnap.recent_requests).toHaveLength(1);
    expect(readingSnap.recent_requests[0]).toMatchObject({
      id: "active:op-tool-wait",
      status: "reading",
    });
  });

  it("computes llama.cpp per-request averages strictly from matched buffered rows rather than lifetime counters", () => {
    const buffer = new LocalModelRequestBuffer();

    // Simulate reconnect while llama-server stays warm with 200 lifetime tokens,
    // and only 1 newly completed request buffered after reconnect.
    buffer.recordModelInvoke({
      computerId: "comp-1",
      invokeId: "inv-after-reconnect",
      kind: "summarize",
      runtimeType: "pi",
      model: "localmodels-lib-abc/qwen3-8b",
      startedAtUnixMs: 1_700_000_100_000,
      durationMs: 1_000,
      outcome: "completed",
      usage: {
        input_tokens: 40,
        cached_input_tokens: 10,
        input_includes_cached: false,
        output_tokens: 12,
      },
    });

    const afterReconnect = buffer.enrichSnapshot(
      "comp-1",
      baseSnapshot({
        session_totals: {
          requests: 0,
          prompt_tokens: 200,
          reused_tokens: 50,
          output_tokens: 80,
          prompt_ms: 1_000,
          decode_ms: 2_000,
        },
      }),
    );
    expect(afterReconnect.session_totals).toMatchObject({
      requests: 1,
      prompt_tokens: 200,
      reused_tokens: 50,
      output_tokens: 80,
      avg_prompt_tokens: 50,
      avg_output_tokens: 12,
    });

    // Simulate >50 requests (buffer capped at 50) with cumulative lifetime tokens:
    // averages must stay matched to the buffered window, not lifetime / 50.
    const busyBuffer = new LocalModelRequestBuffer();
    for (let i = 0; i < 65; i += 1) {
      busyBuffer.recordModelInvoke({
        computerId: "comp-busy",
        invokeId: `inv-${i}`,
        kind: "summarize",
        runtimeType: "pi",
        model: "localmodels-lib-abc/qwen3-8b",
        startedAtUnixMs: 1_700_000_000_000 + i * 1_000,
        durationMs: 500,
        outcome: "completed",
        usage: {
          input_tokens: 100,
          cached_input_tokens: 0,
          input_includes_cached: false,
          output_tokens: 20,
        },
      });
    }
    const busySnap = busyBuffer.enrichSnapshot(
      "comp-busy",
      baseSnapshot({
        session_totals: {
          requests: 0,
          prompt_tokens: 20_000,
          reused_tokens: 0,
          output_tokens: 4_000,
          prompt_ms: 5_000,
          decode_ms: 10_000,
        },
      }),
    );
    expect(busySnap.session_totals.requests).toBe(65);
    expect(busySnap.session_totals.prompt_tokens).toBe(20_000);
    expect(busySnap.session_totals.output_tokens).toBe(4_000);
    expect(busySnap.session_totals.avg_prompt_tokens).toBe(100);
    expect(busySnap.session_totals.avg_output_tokens).toBe(20);
  });

  it("keeps llama.cpp reused_tokens and prompt_reused_pct on matched populations across reloads and warm engines", () => {
    // Case 1: llama-server reloaded (engine prompt_tokens reset to 500, reused_tokens=0)
    // while connection buffer still holds 60,000 prompt / 50,000 reused from prior turns.
    const reloadBuffer = new LocalModelRequestBuffer();
    reloadBuffer.recordModelInvoke({
      computerId: "comp-reload",
      invokeId: "inv-prior",
      kind: "summarize",
      runtimeType: "pi",
      model: "localmodels-lib-abc/qwen3-8b",
      startedAtUnixMs: 1_700_000_000_000,
      durationMs: 2_000,
      outcome: "completed",
      usage: {
        input_tokens: 10_000,
        cached_input_tokens: 50_000,
        input_includes_cached: false,
        output_tokens: 400,
      },
    });

    const reloadSnap = reloadBuffer.enrichSnapshot(
      "comp-reload",
      baseSnapshot({
        session_totals: {
          requests: 0,
          prompt_tokens: 500,
          reused_tokens: 0,
          output_tokens: 40,
          prompt_ms: 200,
          decode_ms: 800,
        },
      }),
    );
    expect(reloadSnap.session_totals).toMatchObject({
      requests: 1,
      prompt_tokens: 500,
      reused_tokens: 0,
      output_tokens: 40,
      prompt_reused_pct: 83.3,
      avg_prompt_tokens: 60_000,
      avg_output_tokens: 400,
    });
    expect(reloadSnap.session_totals.reused_tokens).toBeLessThanOrEqual(
      reloadSnap.session_totals.prompt_tokens,
    );

    // Case 2: pre-existing warm llama-server without prompt_tokens_cached_total
    // (engine lifetime prompt_tokens=100,000, reused_tokens=0) and 1 buffered turn
    // with 2,000 prompt / 1,500 reused (75.0% cache reuse, not 1.5%).
    const warmBuffer = new LocalModelRequestBuffer();
    warmBuffer.recordModelInvoke({
      computerId: "comp-warm",
      invokeId: "inv-warm-1",
      kind: "summarize",
      runtimeType: "pi",
      model: "localmodels-lib-abc/qwen3-8b",
      startedAtUnixMs: 1_700_000_010_000,
      durationMs: 1_500,
      outcome: "completed",
      usage: {
        input_tokens: 500,
        cached_input_tokens: 1_500,
        input_includes_cached: false,
        output_tokens: 120,
      },
    });

    const warmSnap = warmBuffer.enrichSnapshot(
      "comp-warm",
      baseSnapshot({
        session_totals: {
          requests: 0,
          prompt_tokens: 100_000,
          reused_tokens: 0,
          output_tokens: 15_000,
          prompt_ms: 50_000,
          decode_ms: 120_000,
        },
      }),
    );
    expect(warmSnap.session_totals).toMatchObject({
      requests: 1,
      prompt_tokens: 100_000,
      reused_tokens: 0,
      output_tokens: 15_000,
      prompt_reused_pct: 75,
      avg_prompt_tokens: 2_000,
      avg_output_tokens: 120,
    });
  });
});
