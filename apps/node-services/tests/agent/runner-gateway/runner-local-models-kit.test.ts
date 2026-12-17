import type {
  AgentToDaemonEnvelope,
  CapabilityLocalModelsKitExecute,
  LocalModelsKitUpdateStatus,
} from "@linger/wire-contracts/runner-gateway/types";
import { parseDaemonToAgentEnvelope } from "@linger/wire-contracts/runner-gateway/validator";
import { Hono } from "hono";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  createLocalComputerRouteHandlers,
  LocalComputerHttpError,
  registerLocalComputerModelsKitRoutes,
} from "../../../src/agent/executor/http/local-computer-http.js";
import {
  LocalComputerCapabilityError,
  LocalComputerNotFoundError,
  LocalComputerOfflineError,
} from "../../../src/agent/runner-gateway/local-computer-management.js";
import { type RunnerGatewayConnection } from "../../../src/agent/runner-gateway/runner-gateway.js";
import { LocalModelsKitActionTimeoutError } from "../../../src/agent/runner-gateway/runner-local-models-kit.js";
import {
  createTestLocalComputerRegistry,
  type TestLocalComputerRegistry,
} from "../test-support/local-computer-registry.js";
import {
  CURRENT_RUNNER_CAPABILITIES,
  currentRunnerIdentity,
} from "../test-support/runner-capabilities.js";
import { createTestRunnerGateway } from "../test-support/runner-gateway.js";
import { runtimeDiagnostics } from "./runtime-diagnostics-fixture.js";

const connections: RunnerGatewayConnection[] = [];
afterEach(() => {
  for (const connection of connections.splice(0)) connection.disconnect();
});

const target = {
  computerId: "computer-local",
  tenantId: "tenant-1",
  ownerActorId: "actor-1",
} as const;

const availableStatus: LocalModelsKitUpdateStatus = {
  state: "available",
  channel: "stable",
  current_version: "0.1.0",
  current_origin: "bundled",
  current_engines: { "llama.cpp": "b4900", polystrata: "0.2.20-poly.9" },
  available_version: "0.2.0",
  available_engines: { "llama.cpp": "b5000" },
  release_notes: { en: ["Faster decoding"] },
  download_bytes: 2048,
  auto_check_enabled: true,
};

async function connect(
  registry?: TestLocalComputerRegistry,
  daemonVersion = "dev",
) {
  const computerRegistry = registry ?? createTestLocalComputerRegistry();
  computerRegistry.enroll({ ...target });
  const gateway = createTestRunnerGateway({
    heartbeatIntervalMs: 60_000,
    computerRegistry,
  });
  const sent: AgentToDaemonEnvelope[] = [];
  const close = vi.fn();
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
      runner_id: target.computerId,
      display_name: "Test Mac",
      connection_nonce: "nonce-kit",
      sent_at: new Date().toISOString(),
      runtimes: ["codex"],
      runtime_diagnostics: runtimeDiagnostics(),
      workspace_grants: [],
      capabilities: [...CURRENT_RUNNER_CAPABILITIES],
      runtime_registrations: [],
      agent_runners: [],
      active_operations: [],
    },
    {
      send: async (envelope) => {
        sent.push(envelope);
      },
      close,
    },
  );
  connections.push(connection);
  return { gateway, connection, sent, close, computerRegistry };
}

function kitStatusFrame(
  revision: number,
  status: LocalModelsKitUpdateStatus,
  observedAt = "2026-12-06T00:00:00Z",
) {
  return parseDaemonToAgentEnvelope({
    type: "runner.local_models_kit",
    protocol_version: "2",
    runner_id: target.computerId,
    sent_at: observedAt,
    revision,
    observed_at: observedAt,
    status,
  });
}

describe("RunnerLocalModelsKit", () => {
  it("advertises local_models_kit_update in runner.welcome service_features", async () => {
    const { sent } = await connect();
    const welcome = sent.find((frame) => frame.type === "runner.welcome");
    expect(welcome?.type).toBe("runner.welcome");
    if (welcome?.type === "runner.welcome") {
      expect(welcome.service_features).toContain("local_models_kit_update");
      expect(welcome.service_features).toContain(
        "local_models_kit_current_engines",
      );
      expect(welcome.service_features).toContain(
        "local_models_kit_auto_update",
      );
    }
  });

  it("refuses set_auto_update for older daemons that omit auto_update_enabled and forwards for capable daemons", async () => {
    const { gateway, connection, sent } = await connect();
    // Legacy status frame without auto_update_enabled.
    await connection.receive(kitStatusFrame(1, availableStatus));

    await expect(
      gateway.actOnLocalModelsKit({
        ...target,
        action: "set_auto_update",
        autoUpdateEnabled: false,
        expiresAt: new Date(Date.now() + 10_000).toISOString(),
      }),
    ).rejects.toBeInstanceOf(LocalComputerCapabilityError);
    expect(
      sent.some(
        (frame) =>
          frame.type === "execute" && frame.kind === "local_models_kit",
      ),
    ).toBe(false);

    // Capable daemon reports auto_update_enabled.
    const capableStatus: LocalModelsKitUpdateStatus = {
      ...availableStatus,
      auto_update_enabled: true,
    };
    await connection.receive(kitStatusFrame(2, capableStatus));

    const pending = gateway.actOnLocalModelsKit({
      ...target,
      action: "set_auto_update",
      autoUpdateEnabled: false,
      expiresAt: new Date(Date.now() + 10_000).toISOString(),
    });
    await vi.waitFor(() =>
      expect(
        sent.some(
          (frame) =>
            frame.type === "execute" && frame.kind === "local_models_kit",
        ),
      ).toBe(true),
    );
    const execute = sent.find(
      (frame): frame is CapabilityLocalModelsKitExecute =>
        frame.type === "execute" && frame.kind === "local_models_kit",
    )!;
    expect(execute.action).toBe("set_auto_update");
    expect(execute.auto_update_enabled).toBe(false);

    const updatedStatus: LocalModelsKitUpdateStatus = {
      ...capableStatus,
      auto_update_enabled: false,
      auto_update_skip_reason: "disabled",
    };
    await connection.receive(
      parseDaemonToAgentEnvelope({
        type: "executed",
        kind: "local_models_kit",
        outcome: "accepted",
        protocol_version: "2",
        command_id: execute.command_id,
        runner_id: target.computerId,
        tenant_id: target.tenantId,
        owner_actor_id: target.ownerActorId,
        connection_epoch: execute.connection_epoch,
        expires_at: execute.expires_at,
        action: "set_auto_update",
        status: updatedStatus,
      }),
    );
    const ack = await pending;
    expect(ack).toEqual({ outcome: "accepted", status: updatedStatus });
  });

  it("relays status updates, ignores stale revisions, and deduplicates identical status payloads", async () => {
    const { connection, computerRegistry } = await connect();
    await connection.receive(kitStatusFrame(1, availableStatus));
    await vi.waitFor(() =>
      expect(computerRegistry.localModelsKit(target.computerId)).toHaveLength(
        1,
      ),
    );

    // Stale revision is ignored.
    await connection.receive(
      kitStatusFrame(1, { ...availableStatus, state: "downloading" }),
    );
    // Identical payload at a newer revision is deduplicated.
    await connection.receive(kitStatusFrame(2, availableStatus));
    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(computerRegistry.localModelsKit(target.computerId)).toHaveLength(1);

    // Changed status is relayed.
    const downloading: LocalModelsKitUpdateStatus = {
      ...availableStatus,
      state: "downloading",
      downloaded_bytes: 512,
      speed_bps: 1024,
    };
    await connection.receive(kitStatusFrame(3, downloading));
    await vi.waitFor(() =>
      expect(computerRegistry.localModelsKit(target.computerId)).toHaveLength(
        2,
      ),
    );
    expect(
      computerRegistry.localModelsKit(target.computerId)[1]?.status.state,
    ).toBe("downloading");
  });

  it("refuses actions with LocalComputerCapabilityError before sending execute when daemon has not reported kit status", async () => {
    const { gateway, sent } = await connect();
    await expect(
      gateway.actOnLocalModelsKit({
        ...target,
        action: "check",
        expiresAt: new Date(Date.now() + 10_000).toISOString(),
      }),
    ).rejects.toBeInstanceOf(LocalComputerCapabilityError);
    expect(
      sent.some(
        (frame) =>
          frame.type === "execute" && frame.kind === "local_models_kit",
      ),
    ).toBe(false);
  });

  it("forwards kit actions, returns accepted/refused acks, and rejects pending actions on disconnect", async () => {
    const { gateway, connection, sent } = await connect();
    await connection.receive(kitStatusFrame(1, availableStatus));

    const pending = gateway.actOnLocalModelsKit({
      ...target,
      action: "apply",
      forceRetry: true,
      channel: "stable",
      expiresAt: new Date(Date.now() + 10_000).toISOString(),
    });
    await vi.waitFor(() =>
      expect(
        sent.some(
          (frame) =>
            frame.type === "execute" && frame.kind === "local_models_kit",
        ),
      ).toBe(true),
    );
    const execute = sent.find(
      (frame): frame is CapabilityLocalModelsKitExecute =>
        frame.type === "execute" && frame.kind === "local_models_kit",
    )!;
    expect(execute.action).toBe("apply");
    expect(execute.force_retry).toBe(true);
    expect(execute.channel).toBe("stable");

    await connection.receive(
      parseDaemonToAgentEnvelope({
        type: "executed",
        kind: "local_models_kit",
        outcome: "accepted",
        protocol_version: "2",
        command_id: execute.command_id,
        runner_id: target.computerId,
        tenant_id: target.tenantId,
        owner_actor_id: target.ownerActorId,
        connection_epoch: execute.connection_epoch,
        expires_at: execute.expires_at,
        action: "apply",
      }),
    );
    const ack = await pending;
    expect(ack).toEqual({ outcome: "accepted" });

    // Refused outcome
    const pendingRefusal = gateway.actOnLocalModelsKit({
      ...target,
      action: "rollback",
      expiresAt: new Date(Date.now() + 10_000).toISOString(),
    });
    await vi.waitFor(() =>
      expect(
        sent.filter(
          (frame) =>
            frame.type === "execute" && frame.kind === "local_models_kit",
        ),
      ).toHaveLength(2),
    );
    const rollbackExec = sent.filter(
      (frame): frame is CapabilityLocalModelsKitExecute =>
        frame.type === "execute" && frame.kind === "local_models_kit",
    )[1]!;
    await connection.receive(
      parseDaemonToAgentEnvelope({
        type: "executed",
        kind: "local_models_kit",
        outcome: "refused",
        protocol_version: "2",
        command_id: rollbackExec.command_id,
        runner_id: target.computerId,
        tenant_id: target.tenantId,
        owner_actor_id: target.ownerActorId,
        connection_epoch: rollbackExec.connection_epoch,
        expires_at: rollbackExec.expires_at,
        action: "rollback",
        refusal: {
          code: "KIT_NO_ROLLBACK_TARGET",
          detail: "no previous kit",
        },
      }),
    );
    const refusalAck = await pendingRefusal;
    expect(refusalAck).toEqual({
      outcome: "refused",
      refusal: { code: "KIT_NO_ROLLBACK_TARGET", detail: "no previous kit" },
    });

    // Disconnect rejects waiting action as offline.
    const pendingDisconnect = gateway.actOnLocalModelsKit({
      ...target,
      action: "check",
      expiresAt: new Date(Date.now() + 10_000).toISOString(),
    });
    connection.disconnect();
    await expect(pendingDisconnect).rejects.toBeInstanceOf(
      LocalComputerOfflineError,
    );
  });

  it("does not overwrite newer revisioned kit status with stale status in an accepted ack", async () => {
    const { gateway, connection, sent, computerRegistry } = await connect();
    await connection.receive(kitStatusFrame(1, availableStatus));
    await vi.waitFor(() =>
      expect(computerRegistry.localModelsKit(target.computerId)).toHaveLength(
        1,
      ),
    );

    const pending = gateway.actOnLocalModelsKit({
      ...target,
      action: "apply",
      expiresAt: new Date(Date.now() + 10_000).toISOString(),
    });
    await vi.waitFor(() =>
      expect(
        sent.some(
          (frame) =>
            frame.type === "execute" && frame.kind === "local_models_kit",
        ),
      ).toBe(true),
    );
    const execute = sent.find(
      (frame): frame is CapabilityLocalModelsKitExecute =>
        frame.type === "execute" && frame.kind === "local_models_kit",
    )!;

    // Revisioned status frame arrives first with the newer state.
    const downloading: LocalModelsKitUpdateStatus = {
      ...availableStatus,
      state: "downloading",
      downloaded_bytes: 512,
    };
    await connection.receive(kitStatusFrame(2, downloading));
    await vi.waitFor(() =>
      expect(computerRegistry.localModelsKit(target.computerId)).toHaveLength(
        2,
      ),
    );

    // Even if a peer sends a stale pre-action status inside the accepted ack,
    // Agent Service must not overwrite or relay it to TeamHub.
    await connection.receive(
      parseDaemonToAgentEnvelope({
        type: "executed",
        kind: "local_models_kit",
        outcome: "accepted",
        protocol_version: "2",
        command_id: execute.command_id,
        runner_id: target.computerId,
        tenant_id: target.tenantId,
        owner_actor_id: target.ownerActorId,
        connection_epoch: execute.connection_epoch,
        expires_at: execute.expires_at,
        action: "apply",
        status: availableStatus,
      }),
    );
    const ack = await pending;
    expect(ack.outcome).toBe("accepted");

    await new Promise((resolve) => setTimeout(resolve, 25));
    const recorded = computerRegistry.localModelsKit(target.computerId);
    expect(recorded).toHaveLength(2);
    expect(recorded[1]?.status.state).toBe("downloading");
  });

  it("rejects wrong owner and expires timed out actions", async () => {
    const { gateway, connection } = await connect();
    await connection.receive(kitStatusFrame(1, availableStatus));

    await expect(
      gateway.actOnLocalModelsKit({
        ...target,
        ownerActorId: "other-actor",
        action: "check",
        expiresAt: new Date(Date.now() + 10_000).toISOString(),
      }),
    ).rejects.toBeInstanceOf(LocalComputerNotFoundError);

    await expect(
      gateway.actOnLocalModelsKit({
        ...target,
        action: "check",
        expiresAt: new Date(Date.now() + 10).toISOString(),
      }),
    ).rejects.toBeInstanceOf(LocalModelsKitActionTimeoutError);
  });

  it("validates HTTP route requests and maps errors to contract status codes", async () => {
    const actOnLocalModelsKit = vi.fn();
    const app = new Hono();
    app.onError((error, c) => {
      if (error instanceof LocalComputerHttpError) {
        return c.json(
          { error: { code: error.errorCode, message: error.message } },
          error.status,
        );
      }
      return c.json(
        { error: { code: "internal", message: String(error) } },
        500,
      );
    });
    const handlers = createLocalComputerRouteHandlers({
      localComputerManagement: {
        removeLocalComputer: vi.fn(),
        runLocalComputerMutation: async (_id, op) => op(),
        requireLocalPlacement: vi.fn(),
        actOnLocalModelsKit,
      },
      pathId: (c, name) => c.req.param(name)!,
      readJsonBody: async (c) => c.req.json(),
    });
    registerLocalComputerModelsKitRoutes(app, handlers);

    const url =
      "/v1/tenants/tenant-1/owners/actor-1/local-computers/computer-local/local-models-kit-actions";

    // Invalid force_retry on rollback -> 400
    const badRes = await app.request(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        request_id: "req-1",
        action: "rollback",
        force_retry: true,
        expires_at: "2026-12-06T01:00:00Z",
      }),
    });
    expect(badRes.status).toBe(400);

    // Unsupported daemon -> 409 LOCAL_MODELS_KIT_UNSUPPORTED
    actOnLocalModelsKit.mockRejectedValueOnce(
      new LocalComputerCapabilityError("unsupported"),
    );
    const unsupportedRes = await app.request(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        request_id: "req-2",
        action: "check",
        expires_at: "2026-12-06T01:00:00Z",
      }),
    });
    expect(unsupportedRes.status).toBe(409);
    expect(await unsupportedRes.json()).toMatchObject({
      error: { code: "LOCAL_MODELS_KIT_UNSUPPORTED" },
    });

    // Accepted -> 200
    actOnLocalModelsKit.mockResolvedValueOnce({
      outcome: "accepted",
      status: availableStatus,
    });
    const okRes = await app.request(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        request_id: "req-3",
        action: "apply",
        force_retry: true,
        channel: "stable",
        expires_at: "2026-12-06T01:00:00Z",
      }),
    });
    expect(okRes.status).toBe(200);
    expect(await okRes.json()).toMatchObject({
      request_id: "req-3",
      outcome: "accepted",
      status: { state: "available" },
    });

    // set_auto_update without boolean auto_update_enabled -> 400
    const badAutoRes = await app.request(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        request_id: "req-4",
        action: "set_auto_update",
        expires_at: "2026-12-06T01:00:00Z",
      }),
    });
    expect(badAutoRes.status).toBe(400);

    // Valid set_auto_update -> 200 and passes autoUpdateEnabled
    actOnLocalModelsKit.mockResolvedValueOnce({
      outcome: "accepted",
      status: { ...availableStatus, auto_update_enabled: false },
    });
    const okAutoRes = await app.request(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        request_id: "req-5",
        action: "set_auto_update",
        auto_update_enabled: false,
        expires_at: "2026-12-06T01:00:00Z",
      }),
    });
    expect(okAutoRes.status).toBe(200);
    expect(actOnLocalModelsKit).toHaveBeenLastCalledWith(
      expect.objectContaining({
        action: "set_auto_update",
        autoUpdateEnabled: false,
      }),
    );
  });
});
