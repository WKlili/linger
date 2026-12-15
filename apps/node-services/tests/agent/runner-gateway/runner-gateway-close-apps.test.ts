import type {
  AgentToDaemonEnvelope,
  CapabilityLocalModelsCloseAppsExecute,
} from "@linger/wire-contracts/runner-gateway/types";
import { afterEach, describe, expect, it, vi } from "vitest";

import { LocalModelsCloseAppsError } from "../../../src/agent/runner-gateway/local-computer-management.js";
import { type RunnerGatewayConnection } from "../../../src/agent/runner-gateway/runner-gateway.js";
import { createTestRunnerGateway } from "../test-support/runner-gateway.js";
import { runtimeDiagnostics } from "./runtime-diagnostics-fixture.js";
import {
  CURRENT_RUNNER_CAPABILITIES,
  currentRunnerIdentity,
} from "../test-support/runner-capabilities.js";

const connections: RunnerGatewayConnection[] = [];
afterEach(() => {
  for (const connection of connections.splice(0)) connection.disconnect();
});

const connect = async (daemonVersion: string) => {
  const gateway = createTestRunnerGateway({ heartbeatIntervalMs: 60_000 });
  const sent: AgentToDaemonEnvelope[] = [];
  const connection = await gateway.acceptConnection(
    {
      runnerId: "computer-local",
      credentialGeneration: 0,
      tenantOwners: [{ tenantId: "tenant-1", ownerActorId: "actor-1" }],
    },
    {
      type: "runner.hello",
      platform: "linux",
      protocol_version: "2",
      daemon_version: daemonVersion,
      ...currentRunnerIdentity(),
      capabilities: [...CURRENT_RUNNER_CAPABILITIES],
      runner_id: "computer-local",
      display_name: "Lab",
      connection_nonce: "nonce-1",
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
  return { gateway, connection, sent };
};

const isCloseAppsCommand = (
  frame: AgentToDaemonEnvelope,
): frame is CapabilityLocalModelsCloseAppsExecute =>
  frame.type === "execute" && frame.kind === "local_models_close_apps";

const target = {
  computerId: "computer-local",
  tenantId: "tenant-1",
  ownerActorId: "actor-1",
  snapshotId: "0123456789abcdef0123456789abcdef",
  appIds: ["app_0123456789abcdef"],
  mode: "graceful" as const,
};

describe("Runner Gateway local-models close-apps", () => {
  it("refuses Computers before 0.80.0 with CLOSE_APPS_UNSUPPORTED without sending a frame", async () => {
    const { gateway, sent } = await connect("0.79.0");
    await expect(gateway.closeLocalModelsApps(target)).rejects.toMatchObject({
      code: "CLOSE_APPS_UNSUPPORTED",
    });
    expect(sent.some(isCloseAppsCommand)).toBe(false);
  });

  it("refuses a non-owner actor without sending a frame", async () => {
    const { gateway, sent } = await connect("0.80.0");
    await expect(
      gateway.closeLocalModelsApps({ ...target, ownerActorId: "other-actor" }),
    ).rejects.toMatchObject({ code: "LOCAL_MODEL_ACTION_FORBIDDEN" });
    expect(sent.some(isCloseAppsCommand)).toBe(false);
  });

  it("sends close-apps to Computer 0.80.0 and returns the result", async () => {
    const { gateway, connection, sent } = await connect("0.80.0");
    const pending = gateway.closeLocalModelsApps(target);
    await vi.waitFor(() => expect(sent.some(isCloseAppsCommand)).toBe(true));
    const request = sent.find(isCloseAppsCommand);
    if (!request) throw new Error("Missing close-apps command");
    await connection.receive({
      type: "executed",
      kind: "local_models_close_apps",
      outcome: "succeeded",
      protocol_version: request.protocol_version,
      command_id: request.command_id,
      runner_id: request.runner_id,
      tenant_id: request.tenant_id,
      owner_actor_id: request.owner_actor_id,
      connection_epoch: request.connection_epoch,
      expires_at: request.expires_at,
      close_apps: {
        snapshot_id: target.snapshotId,
        mode: "graceful",
        all_closed: false,
        available_bytes: 12_000_000_000,
        results: [
          {
            app_id: "app_0123456789abcdef",
            name: "StubbornApp",
            status: "still_running",
          },
        ],
      },
    });
    await expect(pending).resolves.toMatchObject({
      snapshot_id: target.snapshotId,
      mode: "graceful",
      all_closed: false,
      results: [{ app_id: "app_0123456789abcdef", status: "still_running" }],
    });
  });

  it("propagates structured Daemon failure codes", async () => {
    const { gateway, connection, sent } = await connect("dev");
    const pending = gateway.closeLocalModelsApps(target);
    await vi.waitFor(() => expect(sent.some(isCloseAppsCommand)).toBe(true));
    const request = sent.find(isCloseAppsCommand)!;
    await connection.receive({
      type: "executed",
      kind: "local_models_close_apps",
      outcome: "failed",
      protocol_version: request.protocol_version,
      command_id: request.command_id,
      runner_id: request.runner_id,
      tenant_id: request.tenant_id,
      owner_actor_id: request.owner_actor_id,
      connection_epoch: request.connection_epoch,
      expires_at: request.expires_at,
      error: {
        code: "CLOSE_APPS_SNAPSHOT_STALE",
        message: "Snapshot expired",
        retryable: false,
      },
    });
    await expect(pending).rejects.toBeInstanceOf(LocalModelsCloseAppsError);
    await expect(pending).rejects.toMatchObject({
      code: "CLOSE_APPS_SNAPSHOT_STALE",
    });
  });
});
