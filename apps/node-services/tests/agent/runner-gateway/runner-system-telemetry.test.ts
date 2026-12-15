import type {
  AgentToDaemonEnvelope,
  CapabilitySystemTelemetrySubscribe,
  CapabilitySystemTelemetryUnsubscribe,
  LocalModelTelemetrySnapshot,
} from "@linger/wire-contracts/runner-gateway/types";
import { Hono } from "hono";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  createLocalComputerRouteHandlers,
  LocalComputerHttpError,
  registerLocalComputerLocalModelTelemetryRoutes,
} from "../../../src/agent/executor/http/local-computer-http.js";
import {
  LocalComputerNotFoundError,
  LocalComputerOfflineError,
  type LocalComputerManagement,
} from "../../../src/agent/runner-gateway/local-computer-management.js";
import type { RunnerGatewayConnection } from "../../../src/agent/runner-gateway/runner-gateway.js";
import {
  SystemTelemetryTimeoutError,
  SystemTelemetryUnavailableError,
  SystemTelemetryUnsupportedError,
  type LocalSystemTelemetryEvent,
} from "../../../src/agent/runner-gateway/runner-system-telemetry.js";
import { createTestLocalComputerRegistry } from "../test-support/local-computer-registry.js";
import {
  CURRENT_RUNNER_CAPABILITIES,
  currentRunnerIdentity,
} from "../test-support/runner-capabilities.js";
import { createTestRunnerGateway } from "../test-support/runner-gateway.js";
import { runtimeDiagnostics } from "./runtime-diagnostics-fixture.js";

const connections: RunnerGatewayConnection[] = [];
afterEach(() => {
  for (const connection of connections.splice(0)) {
    connection.disconnect();
  }
});

const target = {
  computerId: "computer-telemetry",
  tenantId: "tenant-1",
  ownerActorId: "actor-1",
} as const;

function sampleSnapshot(decodeTokS: number): LocalModelTelemetrySnapshot {
  return {
    schema_version: "2.0",
    observed_at: "2026-12-13T16:10:00.000Z",
    computer: {
      id: target.computerId,
      name: "Mac Studio",
      os: "darwin",
      arch: "arm64",
      status: "online",
      last_seen_at: "2026-12-13T16:10:00.000Z",
    },
    engine_state: "generating",
    active_model: {
      id: "qwen3-32b:Q4_K_M",
      name: "Qwen3 32B",
      engine: "polystrata",
      context_tokens: 65_536,
      queued_requests: 0,
    },
    loaded_models: [],
    speed: {
      decode_now_tok_s: decodeTokS,
      decode_avg_tok_s: decodeTokS,
      decode_min_tok_s: decodeTokS,
      decode_max_tok_s: decodeTokS,
      effective_bandwidth_gb_s: 310.4,
      memory_bandwidth_ceiling_gb_s: 400,
      bandwidth_utilization_pct: 77.6,
    },
    session_totals: {
      requests: 3,
      prompt_tokens: 4_000,
      reused_tokens: 3_200,
      output_tokens: 600,
      prompt_ms: 1_200,
      decode_ms: 8_000,
    },
    context_fill: {
      total_tokens: 65_536,
      cached_tokens: 3_200,
      reading_tokens: 0,
      answer_tokens: 120,
      free_tokens: 62_216,
      utilization_pct: 5.1,
      source: "live",
    },
    hardware: {
      unified_memory: true,
      gpu: { count: 1, util_pct: 84, mem_used_bytes: 22_000_000_000 },
      cpu: { util_pct: 12, physical_cores: 12, logical_threads: 12 },
      memory: {
        ram_used_bytes: 28_000_000_000,
        ram_total_bytes: 68_719_476_736,
        pressure: "normal",
      },
      disk: { read_mb_s: 0.4, write_mb_s: 0.1 },
    },
    bottleneck: {
      code: "healthy",
      severity: "ok",
      summary: "Healthy generation",
    },
    history: {
      decode_tok_s: [decodeTokS],
      prefill_tok_s: [null],
      gpu_util_pct: [84],
      vram_used_bytes: [22_000_000_000],
      gpu_temp_c: [null],
      gpu_power_w: [null],
      pcie_rx_mb_s: [null],
      cpu_util_pct: [12],
      disk_read_mb_s: [0.4],
      ram_used_bytes: [28_000_000_000],
    },
    recent_requests: [],
    provenance: {
      engine: "live",
      speed: "live",
      context_fill: "live",
      gpu: "measured",
      pcie: "unavailable",
      cpu: "measured",
      memory: "measured",
      disk: "measured",
      requests: "live",
    },
  };
}

async function connectRunner(daemonVersion = "0.80.0") {
  const computerRegistry = createTestLocalComputerRegistry();
  computerRegistry.enroll({ ...target });
  const gateway = createTestRunnerGateway({
    heartbeatIntervalMs: 60_000,
    computerRegistry,
  });
  const sent: AgentToDaemonEnvelope[] = [];
  const connection = await gateway.acceptConnection(
    {
      runnerId: target.computerId,
      credentialGeneration: 0,
      tenantOwners: [
        { tenantId: target.tenantId, ownerActorId: target.ownerActorId },
      ],
    },
    {
      type: "runner.hello",
      platform: "darwin",
      protocol_version: "2",
      daemon_version: daemonVersion,
      ...currentRunnerIdentity(),
      capabilities: [...CURRENT_RUNNER_CAPABILITIES],
      runner_id: target.computerId,
      display_name: "Mac Studio",
      connection_nonce: "nonce-telemetry",
      sent_at: new Date().toISOString(),
      runtimes: ["codex"],
      runtime_diagnostics: runtimeDiagnostics(),
      workspace_grants: [],
      agent_runners: [],
      active_operations: [],
    },
    {
      send: vi.fn(async (envelope: AgentToDaemonEnvelope) => {
        sent.push(envelope);
      }),
      close: vi.fn(),
    },
  );
  connections.push(connection);

  const welcome = sent.find((frame) => frame.type === "runner.welcome");
  const connectionEpoch =
    welcome && welcome.type === "runner.welcome" ? welcome.connection_epoch : 0;

  const emitTelemetry = (
    revision: number,
    opts?: {
      status?: "ok" | "unsupported" | "unavailable";
      decodeTokS?: number;
      detail?: string;
    },
  ) =>
    connection.receive({
      type: "runner.system_telemetry",
      protocol_version: "2",
      runner_id: target.computerId,
      connection_epoch: connectionEpoch,
      sent_at: new Date().toISOString(),
      revision,
      status: opts?.status ?? "ok",
      ...(opts?.status === undefined || opts.status === "ok"
        ? { snapshot: sampleSnapshot(opts?.decodeTokS ?? 72.5) }
        : {
            reason: {
              code:
                opts.status === "unsupported"
                  ? "TELEMETRY_UNSUPPORTED"
                  : "COLLECTOR_FAILED",
              detail: opts.detail ?? "collector unavailable",
            },
          }),
    });

  const subscribes = (): CapabilitySystemTelemetrySubscribe[] =>
    sent.filter(
      (frame): frame is CapabilitySystemTelemetrySubscribe =>
        frame.type === "capability.system_telemetry.subscribe",
    );

  const unsubscribes = (): CapabilitySystemTelemetryUnsubscribe[] =>
    sent.filter(
      (frame): frame is CapabilitySystemTelemetryUnsubscribe =>
        frame.type === "capability.system_telemetry.unsubscribe",
    );

  return {
    gateway,
    connection,
    welcome,
    sent,
    emitTelemetry,
    subscribes,
    unsubscribes,
  };
}

describe("RunnerSystemTelemetry", () => {
  it("gates system_telemetry service feature on Computer >= 0.80.0 and dev", async () => {
    const legacy = await connectRunner("0.79.0");
    expect(legacy.welcome?.type).toBe("runner.welcome");
    if (legacy.welcome?.type === "runner.welcome") {
      expect(legacy.welcome.service_features).not.toContain("system_telemetry");
    }
    await expect(
      legacy.gateway.getSystemTelemetrySnapshot(target),
    ).rejects.toThrow(SystemTelemetryUnsupportedError);
    expect(legacy.subscribes()).toHaveLength(0);

    const v080 = await connectRunner("0.80.0");
    if (v080.welcome?.type === "runner.welcome") {
      expect(v080.welcome.service_features).toContain("system_telemetry");
    }

    const dev = await connectRunner("dev");
    if (dev.welcome?.type === "runner.welcome") {
      expect(dev.welcome.service_features).toContain("system_telemetry");
    }
  });

  it("multiplexes viewers onto one lease, coalesces frames, serves fresh cache, and unsubscribes when last viewer closes", async () => {
    const { gateway, emitTelemetry, subscribes, unsubscribes } =
      await connectRunner("0.80.0");

    const sub1 = await gateway.subscribeSystemTelemetry(target);
    const sub2 = await gateway.subscribeSystemTelemetry(target);
    expect(subscribes()).toHaveLength(1);
    expect(unsubscribes()).toHaveLength(0);

    // Emit 3 frames rapidly before slow viewers consume -> coalesced to revision 3.
    await emitTelemetry(1, { decodeTokS: 50 });
    await emitTelemetry(2, { decodeTokS: 60 });
    await emitTelemetry(3, { decodeTokS: 75.5 });

    const it1 = sub1.events[Symbol.asyncIterator]();
    const it2 = sub2.events[Symbol.asyncIterator]();
    const first1 = await it1.next();
    const first2 = await it2.next();

    expect(first1.done).toBe(false);
    expect(first1.value).toMatchObject({
      type: "snapshot",
      envelope: {
        computerId: target.computerId,
        revision: 3,
        snapshot: { speed: { decode_now_tok_s: 75.5 } },
      },
    });
    expect(first2.value).toMatchObject({
      type: "snapshot",
      envelope: { revision: 3 },
    });

    // One-shot snapshot reuses the fresh active lease cache without opening a new lease.
    const cached = await gateway.getSystemTelemetrySnapshot(target);
    expect(cached.revision).toBe(3);
    expect(subscribes()).toHaveLength(1);

    // Closing viewer 1 keeps the lease alive; closing viewer 2 unsubscribes immediately.
    sub1.close();
    expect(unsubscribes()).toHaveLength(0);

    sub2.close();
    await vi.waitFor(() => expect(unsubscribes()).toHaveLength(1));
  });

  it("broadcasts offline status on disconnect and caches daemon unsupported frames", async () => {
    const first = await connectRunner("0.80.0");
    const sub = await first.gateway.subscribeSystemTelemetry(target);
    const iter = sub.events[Symbol.asyncIterator]();

    first.connection.disconnect();
    const offlineEvent = await iter.next();
    expect(offlineEvent.done).toBe(false);
    expect(offlineEvent.value).toMatchObject({
      type: "status",
      status: "offline",
      code: "LOCAL_COMPUTER_OFFLINE",
    });
    const ended = await iter.next();
    expect(ended.done).toBe(true);

    const second = await connectRunner("0.80.0");
    const subUnsupported =
      await second.gateway.subscribeSystemTelemetry(target);
    const iterUnsupported = subUnsupported.events[Symbol.asyncIterator]();
    await second.emitTelemetry(1, {
      status: "unsupported",
      detail: "sensors disabled by policy",
    });

    const unsupportedEvent = await iterUnsupported.next();
    expect(unsupportedEvent.value).toMatchObject({
      type: "status",
      status: "unsupported",
      code: "LOCAL_MODEL_TELEMETRY_UNSUPPORTED",
      message: "sensors disabled by policy",
    });
    await expect(
      second.gateway.getSystemTelemetrySnapshot(target),
    ).rejects.toThrow(SystemTelemetryUnsupportedError);
  });

  it("serves internal HTTP snapshot and SSE stream endpoints with status mapping", async () => {
    const basePath =
      "/v1/tenants/tenant-1/owners/actor-1/local-computers/computer-telemetry/local-model-telemetry";

    const createApp = (
      overrides: Partial<
        Pick<
          LocalComputerManagement,
          "getSystemTelemetrySnapshot" | "subscribeSystemTelemetry"
        >
      >,
    ) => {
      const handlers = createLocalComputerRouteHandlers({
        localComputerManagement:
          overrides as unknown as LocalComputerManagement,
        pathId: (context, name) => context.req.param(name) ?? "",
        readJsonBody: (context) => context.req.json(),
      });
      const app = new Hono();
      registerLocalComputerLocalModelTelemetryRoutes(app, handlers);
      app.onError((error, context) =>
        error instanceof LocalComputerHttpError
          ? context.json(
              { code: error.errorCode, message: error.message },
              error.status,
            )
          : context.json({ code: "internal" }, 500),
      );
      return app;
    };

    // 200 snapshot envelope
    const snapshotApp = createApp({
      getSystemTelemetrySnapshot: async () => ({
        computerId: target.computerId,
        revision: 7,
        observedAt: "2026-12-13T16:10:00.000Z",
        snapshot: sampleSnapshot(81.2),
      }),
      subscribeSystemTelemetry: vi.fn(),
    });
    const snapRes = await snapshotApp.request(basePath);
    expect(snapRes.status).toBe(200);
    expect(snapRes.headers.get("cache-control")).toBe("no-store");
    expect(await snapRes.json()).toMatchObject({
      computer_id: target.computerId,
      revision: 7,
      snapshot: { speed: { decode_now_tok_s: 81.2 } },
    });

    // Error status code mappings
    for (const [err, status, code] of [
      [new LocalComputerNotFoundError(), 404, "LOCAL_COMPUTER_NOT_FOUND"],
      [new LocalComputerOfflineError(), 503, "LOCAL_COMPUTER_OFFLINE"],
      [
        new SystemTelemetryUnsupportedError(),
        409,
        "LOCAL_MODEL_TELEMETRY_UNSUPPORTED",
      ],
      [
        new SystemTelemetryUnavailableError(),
        503,
        "LOCAL_MODEL_TELEMETRY_UNAVAILABLE",
      ],
      [new SystemTelemetryTimeoutError(), 504, "LOCAL_MODEL_TELEMETRY_TIMEOUT"],
    ] as const) {
      const errApp = createApp({
        getSystemTelemetrySnapshot: async () => {
          throw err;
        },
        subscribeSystemTelemetry: vi.fn(),
      });
      const res = await errApp.request(basePath);
      expect(res.status).toBe(status);
      expect(await res.json()).toMatchObject({ code });
    }

    // 405 method not allowed
    const postRes = await snapshotApp.request(basePath, { method: "POST" });
    expect(postRes.status).toBe(405);
    expect(postRes.headers.get("allow")).toBe("GET");

    // SSE stream emits telemetry.snapshot and telemetry.status and closes subscription
    const closeSpy = vi.fn();
    const events: LocalSystemTelemetryEvent[] = [
      {
        type: "snapshot",
        envelope: {
          computerId: target.computerId,
          revision: 9,
          observedAt: "2026-12-13T16:10:01.000Z",
          snapshot: sampleSnapshot(92.0),
        },
      },
      {
        type: "status",
        computerId: target.computerId,
        status: "offline",
        code: "LOCAL_COMPUTER_OFFLINE",
        message: "Local Computer disconnected",
      },
    ];
    const sseApp = createApp({
      getSystemTelemetrySnapshot: vi.fn(),
      subscribeSystemTelemetry: async () => ({
        events: (async function* () {
          for (const event of events) {
            yield event;
          }
        })(),
        close: closeSpy,
      }),
    });

    const sseRes = await sseApp.request(`${basePath}/stream`);
    expect(sseRes.status).toBe(200);
    expect(sseRes.headers.get("content-type")).toBe("text/event-stream");
    expect(sseRes.headers.get("x-accel-buffering")).toBe("no");
    const sseText = await sseRes.text();
    expect(sseText).toContain("event: telemetry.snapshot\ndata: ");
    expect(sseText).toContain('"revision":9');
    expect(sseText).toContain("event: telemetry.status\ndata: ");
    expect(sseText).toContain('"LOCAL_COMPUTER_OFFLINE"');
    expect(closeSpy).toHaveBeenCalled();
  });
});
