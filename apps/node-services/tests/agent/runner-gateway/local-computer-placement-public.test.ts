import { testComputerRelease } from "../test-support/runner-gateway.js";
import { describe, expect, it, vi } from "vitest";
import type {
  LocalModelsSnapshot,
  RunnerHello,
} from "@linger/wire-contracts/runner-gateway/types";
import {
  DEFAULT_LOCAL_RUNTIME_MODELS,
  findRuntimeModel,
  LocalComputerModelError,
  LocalComputerOfflineError,
  LocalComputerPlacementError,
  localComputerRunFailure,
  LocalModelUnavailableError,
  LocalRuntimeAdmissionUnavailableError,
  LocalRuntimeAuthenticationRequiredError,
  MINIMUM_CURRENT_COMPUTER_VERSION,
  reasoningEffortRank,
  resolveSupportedReasoningEffort,
  runtimeModelCatalogForComputer,
} from "../../../src/agent/runner-gateway/local-computer-management.js";
import {
  createTestRunnerGateway,
  testRegistryOf,
} from "../test-support/runner-gateway.js";
import { runtimeDiagnostics } from "./runtime-diagnostics-fixture.js";
import { readyContextScope } from "../test-support/ready-context-view.js";

import {
  hello,
  contextHello,
  authenticatedPrincipal,
  RecordingPeer,
  assignmentFence,
  placeAgent,
  defaultAgentPlacement,
  acknowledgeEnsuredAgent,
  acceptReadyConnection,
} from "./runner-gateway-fixtures.js";

describe("RunnerGateway", () => {
  it("distinguishes an enrolled offline Computer from an invalid placement", async () => {
    const gateway = createTestRunnerGateway({ heartbeatIntervalMs: 1_000 });
    const connection = await gateway.acceptConnection(
      authenticatedPrincipal(),
      hello(),
      new RecordingPeer(),
    );
    connection.disconnect();

    expect(() =>
      gateway.requireLocalPlacement(
        {
          type: "local",
          assignmentRevision: 1,
          tenantId: "tenant-acme",
          ownerActorId: "actor-alice",
          computerId: "runner-local",
          workspaceGrantId: "grant-repo",
          runtimeType: "codex",
        },
        "codex-default",
      ),
    ).toThrow(LocalComputerOfflineError);
  });

  it("waits when the Computer has no live connection", () => {
    const gateway = createTestRunnerGateway({ heartbeatIntervalMs: 1_000 });

    expect(() =>
      gateway.requireLocalPlacement(
        {
          type: "local",
          assignmentRevision: 1,
          tenantId: "tenant-acme",
          ownerActorId: "actor-alice",
          computerId: "runner-local",
          workspaceGrantId: "grant-repo",
          runtimeType: "codex",
        },
        "codex-default",
      ),
    ).toThrow(LocalComputerOfflineError);
  });

  it("waits when the bound Runtime is not installed on a connected Computer", async () => {
    const gateway = createTestRunnerGateway({ heartbeatIntervalMs: 1_000 });
    const ready = vi.fn();
    gateway.subscribeLocalComputerReady(ready);
    const connection = await gateway.acceptConnection(
      authenticatedPrincipal(),
      {
        ...hello(),
        runtimes: ["pi"],
        runtime_diagnostics: runtimeDiagnostics({ ready: ["pi"] }),
        workspace_grants: [
          {
            grant_id: "grant-owner",
            tenant_id: "tenant-acme",
            label: "Linger managed workspace",
            mode: "workspace-write",
            scope: "owner",
          },
        ],
      },
      new RecordingPeer(),
    );
    expect(ready).toHaveBeenCalledTimes(1);

    const requirement = {
      type: "local" as const,
      assignmentRevision: 1,
      tenantId: "tenant-acme",
      ownerActorId: "actor-alice",
      computerId: "runner-local",
      workspaceGrantId: "grant-owner",
      runtimeType: "codex" as const,
    };
    expect(() =>
      gateway.requireLocalPlacement(requirement, "codex-default"),
    ).toThrow(LocalComputerOfflineError);
    expect(() =>
      gateway.requireLocalPlacement(requirement, "codex-default"),
    ).toThrow("Local Computer runtime is unavailable");
    expect(() =>
      gateway.requireLocalPlacement(requirement, "codex-default"),
    ).toThrow(LocalRuntimeAdmissionUnavailableError);
    expect(() =>
      gateway.requireLocalPlacement(
        { ...requirement, runtimeType: "pi", ownerActorId: "actor-bob" },
        "pi-default",
      ),
    ).toThrow(LocalComputerPlacementError);
    // A missing new-Run advertisement must not conceal revoked placement
    // from an active steer, which is allowed to defer diagnostic failures.
    expect(() =>
      gateway.requireLocalPlacement(
        { ...requirement, ownerActorId: "actor-bob" },
        "codex-default",
      ),
    ).toThrow(LocalComputerPlacementError);

    await connection.receive({
      type: "runner.runtime_diagnostics",
      protocol_version: "2",
      runner_id: "runner-local",
      sent_at: "2026-07-29T00:00:15.000Z",
      revision: 1,
      runtime_diagnostics: runtimeDiagnostics({ ready: ["codex", "pi"] }),
    });
    expect(ready).toHaveBeenCalledTimes(2);
    expect(() =>
      gateway.requireLocalPlacement(requirement, "codex-default"),
    ).not.toThrow();
    connection.disconnect();
  });

  it("retains a stopped Computer as offline and purges it only on explicit removal", async () => {
    const gateway = createTestRunnerGateway();
    const computerRegistry = testRegistryOf(gateway);
    computerRegistry.enroll({
      computerId: "runner-local",
      displayName: "Alice's Mac",
      ownerActorId: "actor-alice",
      tenantId: "tenant-acme",
    });
    const peer = new RecordingPeer();
    const connection = await gateway.acceptConnection(
      authenticatedPrincipal(),
      {
        ...hello(),
        daemon_version: MINIMUM_CURRENT_COMPUTER_VERSION,
        platform: "win32",
        workspace_grants: [
          {
            grant_id: "grant-repo",
            tenant_id: "tenant-acme",
            label: "Linger workspace",
            mode: "workspace-write",
            scope: "owner",
          },
        ],
      },
      peer,
    );

    const owner = { tenantId: "tenant-acme", ownerActorId: "actor-alice" };
    // TeamHub lists what the Gateway recorded at hello.
    expect(computerRegistry.list(owner)).toMatchObject([
      {
        status: "online",
        daemonVersion: MINIMUM_CURRENT_COMPUTER_VERSION,
        platform: "win32",
        recommendedVersion: testComputerRelease.version,
      },
    ]);

    connection.disconnect();
    expect(computerRegistry.list(owner)).toMatchObject([
      { status: "offline", platform: "win32" },
    ]);

    await gateway.removeLocalComputer({
      computerId: "runner-local",
      ownerActorId: "actor-alice",
      tenantId: "tenant-acme",
    });
    expect(computerRegistry.list(owner)).toEqual([]);
  });

  it("serializes Computer deletion behind an in-flight Agent placement", async () => {
    const gateway = createTestRunnerGateway();
    const computerRegistry = testRegistryOf(gateway);
    computerRegistry.enroll({
      computerId: "runner-local",
      displayName: "Alice's Mac",
      ownerActorId: "actor-alice",
      tenantId: "tenant-acme",
    });
    let releasePlacement!: () => void;
    let placementEntered = false;
    const placement = gateway.runLocalComputerMutation(
      "runner-local",
      async () => {
        placementEntered = true;
        await new Promise<void>((resolve) => {
          releasePlacement = resolve;
        });
        placeAgent(gateway, defaultAgentPlacement());
      },
    );
    await vi.waitFor(() => expect(placementEntered).toBe(true));
    const deletion = gateway.runLocalComputerMutation(
      "runner-local",
      async () =>
        gateway.removeLocalComputer({
          computerId: "runner-local",
          ownerActorId: "actor-alice",
          tenantId: "tenant-acme",
        }),
    );

    await expect(
      Promise.race([
        deletion.then(
          () => "deleted",
          () => "rejected",
        ),
        new Promise<string>((resolve) =>
          setTimeout(() => resolve("pending"), 20),
        ),
      ]),
    ).resolves.toBe("pending");
    releasePlacement();
    await placement;
    // The deletion runs after the placement and sees the placed Agent.
    await expect(deletion).rejects.toMatchObject({
      code: "local_computer_has_agents",
    });
  });

  it("retires a Computer with only historical Agent assignments", async () => {
    const gateway = createTestRunnerGateway();
    const computerRegistry = testRegistryOf(gateway);
    computerRegistry.enroll({
      computerId: "runner-local",
      displayName: "Alice's Mac",
      ownerActorId: "actor-alice",
      tenantId: "tenant-acme",
    });
    const peer = new RecordingPeer();
    const connection = await acceptReadyConnection(gateway, peer, {
      ...hello(),
      workspace_grants: [
        {
          grant_id: "grant-repo",
          tenant_id: "tenant-acme",
          label: "Linger workspace",
          mode: "workspace-write",
          scope: "owner",
        },
      ],
    });
    // TeamHub deleted the Agent's registration row.
    testRegistryOf(gateway).unplace(defaultAgentPlacement().agentId);
    const removal = gateway.finalizeDeletedLocalAgentRunner(
      defaultAgentPlacement().agentId,
    );
    await vi.waitFor(() =>
      expect(peer.sent.at(-1)?.type).toBe("agent_runner.remove"),
    );
    const command = peer.sent.at(-1);
    if (command?.type !== "agent_runner.remove") {
      throw new Error("Expected agent_runner.remove");
    }
    await connection.receive({
      type: "agent_runner.state",
      state: "removed",
      protocol_version: command.protocol_version,
      command_id: command.command_id,
      runner_id: command.runner_id,
      ...assignmentFence(command),
      tenant_id: command.tenant_id,
      agent_id: command.agent_id,
      connection_epoch: command.connection_epoch,
      runner_revision: command.runner_revision,
    });
    await removal;
    const computer = {
      computerId: "runner-local",
      ownerActorId: "actor-alice",
      tenantId: "tenant-acme",
    };

    await expect(
      gateway.removeLocalComputer(computer),
    ).resolves.toBeUndefined();
    expect(computerRegistry.list(computer)).toEqual([]);
  });

  it("does not disclose assigned Agents to a different owner during removal", async () => {
    const gateway = createTestRunnerGateway();
    const computerRegistry = testRegistryOf(gateway);
    computerRegistry.enroll({
      computerId: "runner-local",
      displayName: "Alice's Mac",
      ownerActorId: "actor-alice",
      tenantId: "tenant-acme",
    });
    placeAgent(gateway, defaultAgentPlacement());

    await expect(
      gateway.removeLocalComputer({
        computerId: "runner-local",
        ownerActorId: "actor-mallory",
        tenantId: "tenant-acme",
      }),
    ).rejects.toThrow("Local Computer was not found");
    await expect(
      computerRegistry.credentialGeneration("runner-local", {
        ownerActorId: "actor-alice",
        tenantId: "tenant-acme",
      }),
    ).resolves.toBe(0);
  });

  it("projects only ready owner-scoped grants for the requested Human and Tenant", async () => {
    const gateway = createTestRunnerGateway({
      heartbeatIntervalMs: 1_000,
    });
    const peer = new RecordingPeer();
    await gateway.acceptConnection(
      authenticatedPrincipal(),
      {
        ...hello(),
        runtimes: ["codex", "claude"],
        runtime_diagnostics: runtimeDiagnostics({
          ready: ["codex", "claude"],
        }),
        workspace_grants: [
          {
            grant_id: "grant-owner",
            tenant_id: "tenant-acme",
            label: "Linger workspace",
            mode: "workspace-write",
            scope: "owner",
          },
          {
            grant_id: "grant-bound",
            tenant_id: "tenant-acme",
            label: "Existing Agent only",
            mode: "read-only",
            scope: "bindings",
          },
        ],
      },
      peer,
    );
    expect(() =>
      gateway.requireLocalPlacement(
        {
          type: "local",
          assignmentRevision: 1,
          tenantId: "tenant-acme",
          ownerActorId: "actor-bob",
          computerId: "runner-local",
          workspaceGrantId: "grant-owner",
          runtimeType: "claude",
        },
        "claude-default",
      ),
    ).toThrow("Local Computer is unavailable");
    expect(() =>
      gateway.requireLocalPlacement(
        {
          type: "local",
          assignmentRevision: 1,
          tenantId: "tenant-acme",
          ownerActorId: "actor-alice",
          computerId: "runner-local",
          workspaceGrantId: "grant-owner",
          runtimeType: "claude",
        },
        "claude-default",
      ),
    ).not.toThrow();
    await expect(
      gateway.startOperation({
        tenantId: "tenant-acme",
        ownerActorId: "actor-bob",
        runnerId: "runner-local",
        ...readyContextScope(),
        agentId: "agent-reviewer",
        workspaceGrantId: "grant-owner",
        request: {
          kind: "run.start",
          runtime: { type: "codex", model: "codex-default" },
          session_options: {
            thread_name: "Reviewer",
          },
          session: { threadId: "" },
          input: { type: "text", text: "hello" },
          run_context: { execution_run_ref: "run-1", source_inbox_ids: [] },
          run_resources: { mcp_servers: [] },
        },
      }),
    ).rejects.toThrow("Runner workspace grant is unavailable");
    await expect(
      gateway.startOperation({
        tenantId: "tenant-acme",
        ownerActorId: "actor-alice",
        runnerId: "runner-local",
        ...readyContextScope(),
        agentId: "agent-reviewer",
        workspaceGrantId: "grant-bound",
        request: {
          kind: "run.start",
          runtime: { type: "claude", model: "claude-default" },
          session_options: {
            thread_name: "Reviewer",
          },
          session: { threadId: "" },
          input: { type: "text", text: "hello" },
          run_context: { execution_run_ref: "run-1", source_inbox_ids: [] },
          run_resources: { mcp_servers: [] },
        },
      }),
    ).rejects.toThrow("Runner workspace grant is read-only");
    expect(peer.sent.some((frame) => frame.type === "operation.start")).toBe(
      false,
    );
  });

  it("carries each model's gateway context window into the catalog", () => {
    const greeting = hello();
    greeting.runtime_diagnostics = runtimeDiagnostics({ ready: ["codex"] });
    greeting.runtime_diagnostics.find(({ type }) => type === "codex")!.models =
      [
        {
          id: "qwen",
          label: "Qwen",
          allowed_reasoning_effort: [],
          context_window: 131_072,
        },
        { id: "gpt", label: "GPT", allowed_reasoning_effort: [] },
      ];
    expect(
      runtimeModelCatalogForComputer(greeting, DEFAULT_LOCAL_RUNTIME_MODELS)
        .codex,
    ).toEqual([
      {
        id: "qwen",
        label: "Qwen",
        runtimeModel: "qwen",
        allowedReasoningEffort: [],
        contextWindow: 131_072,
      },
      {
        id: "gpt",
        label: "GPT",
        runtimeModel: "gpt",
        allowedReasoningEffort: [],
      },
    ]);
  });

  it.each(["codex", "claude", "pi"] as const)(
    "keeps an authoritative empty %s catalog empty",
    async (runtimeType) => {
      const greeting = hello();
      greeting.workspace_grants = greeting.workspace_grants.map((grant) => ({
        ...grant,
        scope: "owner",
      }));
      greeting.runtimes = [runtimeType];
      greeting.runtime_diagnostics = runtimeDiagnostics({
        ready: [runtimeType],
      });
      for (const diagnostic of greeting.runtime_diagnostics)
        diagnostic.models = [];
      const catalog = runtimeModelCatalogForComputer(
        greeting,
        DEFAULT_LOCAL_RUNTIME_MODELS,
      );
      expect(catalog[runtimeType]).toEqual([]);
      const gateway = createTestRunnerGateway({ heartbeatIntervalMs: 1000 });
      const connection = await gateway.acceptConnection(
        authenticatedPrincipal(),
        greeting,
        new RecordingPeer(),
      );
      try {
        await expect(
          gateway.ensureReadyLocalAgentRunner({
            placement: {
              type: "local",
              tenantId: "tenant-acme",
              ownerActorId: "actor-alice",
              computerId: "runner-local",
              runtimeType,
              workspaceGrantId: "grant-repo",
              assignmentRevision: 1,
            },
            modelId: `${runtimeType}-default`,
            agentId: "agent-reviewer",
          }),
        ).rejects.toThrow("Local Computer model is unavailable");
      } finally {
        connection.disconnect();
      }
    },
  );

  it.each(["codex", "pi"] as const)(
    "projects an empty model list when the %s catalog is unavailable",
    async (runtimeType) => {
      const gateway = createTestRunnerGateway({ heartbeatIntervalMs: 1_000 });
      const greeting = hello();
      greeting.runtimes = [];
      greeting.workspace_grants = greeting.workspace_grants.map((grant) => ({
        ...grant,
        scope: "owner" as const,
      }));
      greeting.runtime_diagnostics = runtimeDiagnostics({ ready: [] });
      for (const diagnostic of greeting.runtime_diagnostics) {
        diagnostic.models = [];
        if (diagnostic.type === runtimeType) {
          diagnostic.status = "error";
          diagnostic.model_catalog_error =
            "Configured Runtime model catalog is missing or unreadable";
          diagnostic.error = {
            code: "RUNTIME_DIAGNOSTIC_FAILED",
            message:
              "Configured Runtime model catalog is missing or unreadable",
          };
        }
      }
      await gateway.acceptConnection(
        authenticatedPrincipal(),
        greeting,
        new RecordingPeer(),
      );
      expect(
        runtimeModelCatalogForComputer(greeting, DEFAULT_LOCAL_RUNTIME_MODELS)[
          runtimeType
        ],
      ).toEqual([]);
    },
  );

  it("accepts a signed-out Pi and exposes real models after login", async () => {
    const gateway = createTestRunnerGateway({ heartbeatIntervalMs: 1_000 });
    const greeting = contextHello();
    greeting.runtimes = ["pi"];
    greeting.runtime_diagnostics = runtimeDiagnostics({ ready: [] });
    for (const diagnostic of greeting.runtime_diagnostics)
      diagnostic.models = [];
    greeting.runtime_diagnostics[2] = {
      type: "pi",
      status: "authentication_required",
      protocol: "rpc",
      checked_at: greeting.sent_at,
      models: [],
      error: {
        code: "RUNTIME_AUTHENTICATION_REQUIRED",
        message: "Sign in to Pi",
      },
    };
    const connection = await gateway.acceptConnection(
      authenticatedPrincipal(),
      greeting,
      new RecordingPeer(),
    );
    expect(
      runtimeModelCatalogForComputer(greeting, DEFAULT_LOCAL_RUNTIME_MODELS).pi,
    ).toEqual([]);
    await connection.receive({
      type: "runner.runtime_diagnostics",
      protocol_version: "2",
      runner_id: greeting.runner_id,
      sent_at: "2026-07-29T00:00:15.000Z",
      revision: 2,
      runtime_diagnostics: [
        greeting.runtime_diagnostics[0],
        greeting.runtime_diagnostics[1],
        {
          type: "pi",
          status: "ready",
          protocol: "rpc",
          checked_at: "2026-07-29T00:00:15.000Z",
          models: [
            {
              id: "anthropic/pi-model",
              label: "Pi model",
              allowed_reasoning_effort: [],
            },
          ],
        },
      ],
    });
    connection.disconnect();
  });

  it.each([
    { length: 160, count: 1 },
    { length: 10, count: 100 },
  ])(
    "accepts the model catalog boundary $length/$count without adding undiscovered defaults",
    async ({ length, count }) => {
      const gateway = createTestRunnerGateway({ heartbeatIntervalMs: 1_000 });
      const peer = new RecordingPeer();
      const models = Array.from({ length: count }, (_, index) => ({
        id: String(index).padEnd(length, "x"),
        label: "😀".repeat(length),
        allowed_reasoning_effort: [],
      }));
      const greeting = contextHello();
      for (const diagnostic of greeting.runtime_diagnostics) {
        diagnostic.models = diagnostic.type === "codex" ? models : [];
      }
      const connection = await gateway.acceptConnection(
        authenticatedPrincipal(),
        greeting,
        peer,
      );
      const runner = (modelId: string) => ({
        placement: {
          type: "local" as const,
          assignmentRevision: 1,
          tenantId: "tenant-acme",
          ownerActorId: "actor-alice",
          computerId: "runner-local",
          runtimeType: "codex" as const,
          workspaceGrantId: "grant-owner",
        },
        modelId,
        agentId: "agent-reviewer",
      });
      try {
        expect(peer.sent[0]).toMatchObject({ type: "runner.welcome" });
        const ensuring = gateway.ensureReadyLocalAgentRunner(
          runner(models[0]!.id),
        );
        await vi.waitFor(() =>
          expect(peer.sent.at(-1)).toMatchObject({
            type: "agent_runner.ensure",
            runtime: { type: "codex", model: models[0]!.id },
          }),
        );
        await acknowledgeEnsuredAgent(connection, peer);
        await expect(ensuring).resolves.toBe(1);
        expect(gateway.runtimeModels("runner-local", "codex")).toHaveLength(
          count,
        );
        await expect(
          gateway.ensureReadyLocalAgentRunner(runner("missing-model")),
        ).rejects.toThrow("unavailable");
        await expect(
          gateway.ensureReadyLocalAgentRunner(runner("codex-default")),
        ).resolves.toBe(1);
      } finally {
        connection.disconnect();
      }
    },
  );

  it.each(["antigravity", "claude"] as const)(
    "reports authentication_required rather than model_not_offered for an unauthenticated %s with an empty catalog",
    async (runtimeType) => {
      const gateway = createTestRunnerGateway({ heartbeatIntervalMs: 1_000 });
      const peer = new RecordingPeer();
      const diagnostics = runtimeDiagnostics({
        ready: [],
        authenticationRequired: [runtimeType],
      }).map((diagnostic) => ({
        ...diagnostic,
        models: [],
      })) as unknown as RunnerHello["runtime_diagnostics"];
      const connection = await gateway.acceptConnection(
        authenticatedPrincipal(),
        {
          ...hello(),
          runtimes: [runtimeType],
          runtime_diagnostics: diagnostics,
          workspace_grants: [
            {
              grant_id: "grant-owner",
              tenant_id: "tenant-acme",
              label: "Linger workspace",
              mode: "workspace-write",
              scope: "owner",
            },
          ],
        },
        peer,
      );
      const placement = {
        type: "local" as const,
        assignmentRevision: 1,
        tenantId: "tenant-acme",
        ownerActorId: "actor-alice",
        computerId: "runner-local",
        runtimeType,
        workspaceGrantId: "grant-owner",
      };
      const modelId = `${runtimeType}-default`;
      try {
        let caught: unknown;
        try {
          gateway.requireLocalPlacement(placement, modelId);
        } catch (error) {
          caught = error;
        }
        expect(caught).toBeInstanceOf(LocalRuntimeAuthenticationRequiredError);
        expect(caught).toMatchObject({
          code: "RUNTIME_AUTHENTICATION_REQUIRED",
          failure: {
            code: "authentication_required",
            runtime_type: runtimeType,
          },
        });
        await expect(
          gateway.ensureReadyLocalAgentRunner({
            placement,
            modelId,
            agentId: "agent-reviewer",
          }),
        ).rejects.toBeInstanceOf(LocalRuntimeAuthenticationRequiredError);
        // A revoked owner/grant must still win over a Runtime auth diagnostic.
        expect(() =>
          gateway.requireLocalPlacement(
            { ...placement, ownerActorId: "actor-bob" },
            modelId,
          ),
        ).toThrow(LocalComputerPlacementError);
        expect(() =>
          gateway.requireLocalPlacement(
            { ...placement, ownerActorId: "actor-bob" },
            modelId,
          ),
        ).not.toThrow(LocalRuntimeAuthenticationRequiredError);

        await connection.receive({
          type: "runner.runtime_diagnostics",
          protocol_version: "2",
          runner_id: "runner-local",
          sent_at: "2026-07-29T00:00:15.000Z",
          revision: 1,
          runtime_diagnostics: runtimeDiagnostics({ ready: [runtimeType] }),
        });
        expect(() =>
          gateway.requireLocalPlacement(placement, modelId),
        ).not.toThrow();
      } finally {
        connection.disconnect();
      }
    },
  );

  it("extracts structured Run failures only from local placement/readiness errors carrying one", () => {
    const modelError = new LocalComputerModelError("codex", "not offered");
    const unavailableError = new LocalModelUnavailableError(
      "pi",
      "insufficient memory",
    );
    const authError = new LocalRuntimeAuthenticationRequiredError("claude");

    expect(localComputerRunFailure(modelError)).toEqual(modelError.failure);
    expect(localComputerRunFailure(unavailableError)).toEqual(
      unavailableError.failure,
    );
    expect(localComputerRunFailure(authError)).toEqual(authError.failure);
    expect(
      localComputerRunFailure(new LocalComputerPlacementError()),
    ).toBeNull();
    expect(localComputerRunFailure(new Error("generic"))).toBeNull();
  });

  it.each(["claude", "codex"] as const)(
    "accepts a ready %s default model without forwarding its alias",
    async (runtimeType) => {
      const gateway = createTestRunnerGateway({ heartbeatIntervalMs: 1_000 });
      const peer = new RecordingPeer();
      const modelId = `${runtimeType}-default`;
      const diagnostics = runtimeDiagnostics({
        ready: [runtimeType],
      });
      for (const diagnostic of diagnostics) {
        diagnostic.models =
          diagnostic.type === runtimeType
            ? [
                {
                  id: modelId,
                  label: "Runtime default",
                  allowed_reasoning_effort: [],
                },
              ]
            : [];
      }
      const connection = await gateway.acceptConnection(
        authenticatedPrincipal(),
        {
          ...hello(),
          runtimes: [runtimeType],
          runtime_diagnostics: diagnostics,
          workspace_grants: [
            {
              grant_id: "grant-owner",
              tenant_id: "tenant-acme",
              mode: "workspace-write",
              scope: "owner",
            },
          ],
        },
        peer,
      );
      try {
        expect(peer.sent[0]).toMatchObject({ type: "runner.welcome" });
        const ensuring = gateway.ensureReadyLocalAgentRunner({
          placement: {
            type: "local",
            tenantId: "tenant-acme",
            ownerActorId: "actor-alice",
            computerId: "runner-local",
            runtimeType,
            workspaceGrantId: "grant-owner",
            assignmentRevision: 1,
          },
          modelId,
          agentId: "agent-reviewer",
        });
        await vi.waitFor(() =>
          expect(peer.sent.at(-1)).toMatchObject({
            type: "agent_runner.ensure",
            runtime: { type: runtimeType },
          }),
        );
        expect(peer.sent.at(-1)).not.toHaveProperty("runtime.model");
        await acknowledgeEnsuredAgent(connection, peer);
        await expect(ensuring).resolves.toBe(1);
      } finally {
        connection.disconnect();
      }
    },
  );

  it("lists a connected Computer's Runtime models with its default", async () => {
    const gateway = createTestRunnerGateway({ heartbeatIntervalMs: 1_000 });
    const diagnostics = runtimeDiagnostics().map((diagnostic) =>
      diagnostic.type === "codex"
        ? {
            ...diagnostic,
            models: [
              {
                id: "gpt-6.1-sol",
                label: "GPT-6.1-Sol",
                allowed_reasoning_effort: ["low", "medium"] as const,
                context_window: 500_000,
                link: "subscription" as const,
                is_default: true,
              },
              {
                id: "qwen",
                label: "Qwen",
                allowed_reasoning_effort: [],
                context_window: 131_072,
                link: "subscription" as const,
              },
            ],
          }
        : { ...diagnostic, models: [] },
    ) as unknown as RunnerHello["runtime_diagnostics"];
    expect(gateway.runtimeModels("runner-local", "codex")).toBeUndefined();
    const connection = await gateway.acceptConnection(
      authenticatedPrincipal(),
      { ...hello(), runtime_diagnostics: diagnostics },
      new RecordingPeer(),
    );
    expect(gateway.runtimeModels("runner-local", "codex")).toEqual([
      expect.objectContaining({
        id: "gpt-6.1-sol",
        contextWindow: 500_000,
        isDefault: true,
      }),
      expect.not.objectContaining({ isDefault: expect.anything() }),
    ]);
    expect(gateway.runtimeModels("runner-local", "claude")).toEqual([]);
    connection.disconnect();
    expect(gateway.runtimeModels("runner-local", "codex")).toBeUndefined();
  });

  it.each(["low", "xhigh"] as const)(
    "validates and prepares the selected Computer reasoning effort %s",
    async (reasoningEffort) => {
      const gateway = createTestRunnerGateway({ heartbeatIntervalMs: 1_000 });
      const peer = new RecordingPeer();
      const diagnostics = runtimeDiagnostics().map((diagnostic) =>
        diagnostic.type === "codex"
          ? {
              ...diagnostic,
              models: [
                {
                  id: "gpt-6-astra",
                  label: "GPT-6-Astra",
                  allowed_reasoning_effort: ["low", "xhigh"] as const,
                  default_reasoning_effort: "low" as const,
                },
              ],
            }
          : { ...diagnostic, models: [] },
      ) as unknown as RunnerHello["runtime_diagnostics"];
      const connection = await gateway.acceptConnection(
        authenticatedPrincipal(),
        {
          ...hello(),
          runtime_diagnostics: diagnostics,
          workspace_grants: [
            {
              grant_id: "grant-owner",
              tenant_id: "tenant-acme",
              label: "Linger workspace",
              mode: "workspace-write",
              scope: "owner",
            },
          ],
        },
        peer,
      );
      expect(
        gateway.requireLocalPlacement(
          {
            type: "local",
            assignmentRevision: 1,
            tenantId: "tenant-acme",
            ownerActorId: "actor-alice",
            computerId: "runner-local",
            runtimeType: "codex",
            workspaceGrantId: "grant-owner",
          },
          "gpt-6-astra",
          "ultra",
        ),
      ).toMatchObject({
        id: "gpt-6-astra",
        defaultReasoningEffort: "low",
      });

      const requirement = {
        placement: {
          type: "local" as const,
          assignmentRevision: 1,
          tenantId: "tenant-acme",
          ownerActorId: "actor-alice",
          computerId: "runner-local",
          runtimeType: "codex" as const,
          workspaceGrantId: "grant-owner",
        },
        modelId: "gpt-6-astra",
        reasoningEffort,
        agentId: "agent-reviewer",
      };
      expect(
        gateway.requireLocalPlacement(
          requirement.placement,
          requirement.modelId,
        ),
      ).toMatchObject({
        id: "gpt-6-astra",
        defaultReasoningEffort: "low",
      });
      expect(
        gateway.requireLocalPlacement(
          requirement.placement,
          requirement.modelId,
          "medium",
        ),
      ).toMatchObject({
        id: "gpt-6-astra",
        defaultReasoningEffort: "low",
      });
      const fallbackReadiness = gateway.ensureReadyLocalAgentRunner({
        ...requirement,
        agentId: "agent-fallback",
        reasoningEffort: "ultra",
      });
      await vi.waitFor(() =>
        expect(peer.sent.at(-1)).toMatchObject({
          type: "agent_runner.ensure",
          agent_id: "agent-fallback",
          runtime: {
            type: "codex",
            model: "gpt-6-astra",
            reasoning_effort: "xhigh",
          },
        }),
      );
      await acknowledgeEnsuredAgent(connection, peer);
      await expect(fallbackReadiness).resolves.toBe(1);
      const readiness = gateway.ensureReadyLocalAgentRunner(requirement);
      await vi.waitFor(() =>
        expect(peer.sent.at(-1)).toMatchObject({
          type: "agent_runner.ensure",
          agent_id: "agent-reviewer",
          runtime: {
            type: "codex",
            model: "gpt-6-astra",
            reasoning_effort: reasoningEffort,
          },
        }),
      );
      await acknowledgeEnsuredAgent(connection, peer);
      await expect(readiness).resolves.toBe(1);
      connection.disconnect();
    },
  );

  it("resolves a valid fallback reasoning effort when default_reasoning_effort is absent or medium is not offered", async () => {
    const gateway = createTestRunnerGateway({ heartbeatIntervalMs: 1_000 });
    const peer = new RecordingPeer();
    const diagnostics = runtimeDiagnostics({
      ready: ["codex", "claude", "pi"],
    }).map((diagnostic) =>
      diagnostic.type === "pi"
        ? {
            ...diagnostic,
            models: [
              {
                id: "local/spark-x2.6-4b",
                label: "Spark-X2.6-4B",
                allowed_reasoning_effort: ["none", "low", "high"] as const,
              },
              {
                id: "local/qwen4-35b-a3b",
                label: "Qwen4-35B-A3B",
                allowed_reasoning_effort: ["low", "high", "xhigh"] as const,
              },
              {
                id: "local/qwen4-high-default",
                label: "Qwen4-35B-A3B-HighDefault",
                allowed_reasoning_effort: ["low", "high", "xhigh"] as const,
                default_reasoning_effort: "high" as const,
              },
              {
                id: "local/qwen3.6-35b-a3b",
                label: "Qwen3.6-35B-A3B",
                allowed_reasoning_effort: [
                  "none",
                  "low",
                  "medium",
                  "high",
                ] as const,
              },
              {
                id: "local/high-only",
                label: "HighOnly",
                allowed_reasoning_effort: ["none", "high"] as const,
              },
              {
                id: "local/xhigh-only",
                label: "XHighOnly",
                allowed_reasoning_effort: ["none", "xhigh"] as const,
              },
              {
                id: "local/none-only",
                label: "NoneOnly",
                allowed_reasoning_effort: ["none"] as const,
              },
              {
                id: "local/explicit-none",
                label: "ExplicitNone",
                allowed_reasoning_effort: ["none", "low", "high"] as const,
                default_reasoning_effort: "none" as const,
              },
              {
                id: "local/invalid-default",
                label: "InvalidDefault",
                allowed_reasoning_effort: ["none", "low", "high"] as const,
                default_reasoning_effort: "medium" as const,
              },
            ],
          }
        : { ...diagnostic, models: [] },
    ) as unknown as RunnerHello["runtime_diagnostics"];
    const connection = await gateway.acceptConnection(
      authenticatedPrincipal(),
      {
        ...hello(),
        runtimes: ["codex", "claude", "pi"],
        runtime_diagnostics: diagnostics,
        workspace_grants: [
          {
            grant_id: "grant-owner",
            tenant_id: "tenant-acme",
            label: "Linger workspace",
            mode: "workspace-write",
            scope: "owner",
          },
        ],
      },
      peer,
    );

    expect(gateway.runtimeModels("runner-local", "pi")).toEqual([
      expect.objectContaining({
        id: "local/spark-x2.6-4b",
        allowedReasoningEffort: ["none", "low", "high"],
        defaultReasoningEffort: "low",
      }),
      expect.objectContaining({
        id: "local/qwen4-35b-a3b",
        allowedReasoningEffort: ["low", "high", "xhigh"],
        defaultReasoningEffort: "low",
      }),
      expect.objectContaining({
        id: "local/qwen4-high-default",
        allowedReasoningEffort: ["low", "high", "xhigh"],
        defaultReasoningEffort: "high",
      }),
      expect.objectContaining({
        id: "local/qwen3.6-35b-a3b",
        allowedReasoningEffort: ["none", "low", "medium", "high"],
        defaultReasoningEffort: "medium",
      }),
      expect.objectContaining({
        id: "local/high-only",
        defaultReasoningEffort: "high",
      }),
      expect.objectContaining({
        id: "local/xhigh-only",
        defaultReasoningEffort: "xhigh",
      }),
      expect.objectContaining({
        id: "local/none-only",
        defaultReasoningEffort: "none",
      }),
      expect.objectContaining({
        id: "local/explicit-none",
        defaultReasoningEffort: "none",
      }),
      expect.objectContaining({
        id: "local/invalid-default",
        defaultReasoningEffort: "low",
      }),
    ]);

    const placement = {
      type: "local" as const,
      assignmentRevision: 1,
      tenantId: "tenant-acme",
      ownerActorId: "actor-alice",
      computerId: "runner-local",
      runtimeType: "pi" as const,
      workspaceGrantId: "grant-owner",
    };

    expect(() =>
      gateway.requireLocalPlacement(placement, "local/spark-x2.6-4b"),
    ).not.toThrow();
    expect(() =>
      gateway.requireLocalPlacement(placement, "local/spark-x2.6-4b", "medium"),
    ).not.toThrow();

    const readiness = gateway.ensureReadyLocalAgentRunner({
      placement,
      modelId: "local/spark-x2.6-4b",
      reasoningEffort: "medium",
      agentId: "agent-spark",
    });
    await vi.waitFor(() =>
      expect(peer.sent.at(-1)).toMatchObject({
        type: "agent_runner.ensure",
        runtime: {
          type: "pi",
          model: "local/spark-x2.6-4b",
          reasoning_effort: "high",
        },
      }),
    );
    await acknowledgeEnsuredAgent(connection, peer);
    await expect(readiness).resolves.toBe(1);

    const omittedReadiness = gateway.ensureReadyLocalAgentRunner({
      placement,
      modelId: "local/qwen3.6-35b-a3b",
      agentId: "agent-qwen",
    });
    await vi.waitFor(() =>
      expect(peer.sent.at(-1)).toMatchObject({
        type: "agent_runner.ensure",
        runtime: {
          type: "pi",
          model: "local/qwen3.6-35b-a3b",
          reasoning_effort: "medium",
        },
      }),
    );
    await acknowledgeEnsuredAgent(connection, peer);
    await expect(omittedReadiness).resolves.toBe(1);

    const qwen4MediumReadiness = gateway.ensureReadyLocalAgentRunner({
      placement,
      modelId: "local/qwen4-35b-a3b",
      reasoningEffort: "medium",
      agentId: "agent-qwen4-medium",
    });
    await vi.waitFor(() =>
      expect(peer.sent.at(-1)).toMatchObject({
        type: "agent_runner.ensure",
        agent_id: "agent-qwen4-medium",
        runtime: {
          type: "pi",
          model: "local/qwen4-35b-a3b",
          reasoning_effort: "high",
        },
      }),
    );
    await acknowledgeEnsuredAgent(connection, peer);
    await expect(qwen4MediumReadiness).resolves.toBe(1);

    const qwen4OmittedReadiness = gateway.ensureReadyLocalAgentRunner({
      placement,
      modelId: "local/qwen4-35b-a3b",
      agentId: "agent-qwen4-default",
    });
    await vi.waitFor(() =>
      expect(peer.sent.at(-1)).toMatchObject({
        type: "agent_runner.ensure",
        agent_id: "agent-qwen4-default",
        runtime: {
          type: "pi",
          model: "local/qwen4-35b-a3b",
          reasoning_effort: "low",
        },
      }),
    );
    await acknowledgeEnsuredAgent(connection, peer);
    await expect(qwen4OmittedReadiness).resolves.toBe(1);

    // Unsupported xhigh on a [none, low, medium, high] model clamps to nearest
    // "high" instead of dropping to "medium" or "low".
    const qwenXHighReadiness = gateway.ensureReadyLocalAgentRunner({
      placement,
      modelId: "local/qwen3.6-35b-a3b",
      reasoningEffort: "xhigh",
      agentId: "agent-qwen36-xhigh",
    });
    await vi.waitFor(() =>
      expect(peer.sent.at(-1)).toMatchObject({
        type: "agent_runner.ensure",
        agent_id: "agent-qwen36-xhigh",
        runtime: {
          type: "pi",
          model: "local/qwen3.6-35b-a3b",
          reasoning_effort: "high",
        },
      }),
    );
    await acknowledgeEnsuredAgent(connection, peer);
    await expect(qwenXHighReadiness).resolves.toBe(1);

    // Persisted Agents with reasoningEffort="none" fall back cleanly to "low"
    // when the local model no longer advertises "none".
    const qwen4NoneReadiness = gateway.ensureReadyLocalAgentRunner({
      placement,
      modelId: "local/qwen4-35b-a3b",
      reasoningEffort: "none",
      agentId: "agent-qwen4-none",
    });
    await vi.waitFor(() =>
      expect(peer.sent.at(-1)).toMatchObject({
        type: "agent_runner.ensure",
        agent_id: "agent-qwen4-none",
        runtime: {
          type: "pi",
          model: "local/qwen4-35b-a3b",
          reasoning_effort: "low",
        },
      }),
    );
    await acknowledgeEnsuredAgent(connection, peer);
    await expect(qwen4NoneReadiness).resolves.toBe(1);

    // Even when a model declares default_reasoning_effort="high", an explicit
    // unsupported "none" clamps to nearest "low" instead of jumping to "high".
    const qwen4HighDefaultNoneReadiness = gateway.ensureReadyLocalAgentRunner({
      placement,
      modelId: "local/qwen4-high-default",
      reasoningEffort: "none",
      agentId: "agent-qwen4-high-default-none",
    });
    await vi.waitFor(() =>
      expect(peer.sent.at(-1)).toMatchObject({
        type: "agent_runner.ensure",
        agent_id: "agent-qwen4-high-default-none",
        runtime: {
          type: "pi",
          model: "local/qwen4-high-default",
          reasoning_effort: "low",
        },
      }),
    );
    await acknowledgeEnsuredAgent(connection, peer);
    await expect(qwen4HighDefaultNoneReadiness).resolves.toBe(1);

    for (const effort of ["low", "high", "xhigh"] as const) {
      const agentId = `agent-qwen4-${effort}`;
      const preservedReadiness = gateway.ensureReadyLocalAgentRunner({
        placement,
        modelId: "local/qwen4-35b-a3b",
        reasoningEffort: effort,
        agentId,
      });
      await vi.waitFor(() =>
        expect(peer.sent.at(-1)).toMatchObject({
          type: "agent_runner.ensure",
          agent_id: agentId,
          runtime: {
            type: "pi",
            model: "local/qwen4-35b-a3b",
            reasoning_effort: effort,
          },
        }),
      );
      await acknowledgeEnsuredAgent(connection, peer);
      await expect(preservedReadiness).resolves.toBe(1);
    }
    connection.disconnect();
  });

  it("normalizes mixed-case and whitespace effort tokens when ranking and clamping", () => {
    expect(reasoningEffortRank(" Medium ")).toBe(reasoningEffortRank("medium"));
    expect(reasoningEffortRank("OFF")).toBe(reasoningEffortRank("none"));
    expect(reasoningEffortRank(" XHigh ")).toBe(reasoningEffortRank("xhigh"));

    const qwen4 = {
      id: "local/qwen4-35b-a3b",
      label: "Qwen4-35B-A3B",
      allowedReasoningEffort: ["low", "high", "xhigh"],
      defaultReasoningEffort: "high",
    };
    expect(resolveSupportedReasoningEffort(qwen4, "Medium")).toBe("high");
    expect(resolveSupportedReasoningEffort(qwen4, "OFF")).toBe("low");
    expect(resolveSupportedReasoningEffort(qwen4, " HIGH ")).toBe("high");

    const threeTier = {
      id: "local/qwen3.6-35b-a3b",
      label: "Qwen3.6-35B-A3B",
      allowedReasoningEffort: ["low", "medium", "high"],
      defaultReasoningEffort: "medium",
    };
    expect(resolveSupportedReasoningEffort(threeTier, "XHIGH")).toBe("high");
    expect(resolveSupportedReasoningEffort(threeTier, " Medium ")).toBe(
      "medium",
    );
  });

  it("runs without the reasoning effort when the Computer's model offers none", async () => {
    const gateway = createTestRunnerGateway({ heartbeatIntervalMs: 1_000 });
    const peer = new RecordingPeer();
    // An old Claude Code without --effort reports its models without levels.
    const diagnostics = runtimeDiagnostics().map((diagnostic) =>
      diagnostic.type === "codex"
        ? {
            ...diagnostic,
            models: [
              {
                id: "gpt-6-astra",
                label: "GPT-6-Astra",
                allowed_reasoning_effort: [],
              },
            ],
          }
        : { ...diagnostic, models: [] },
    ) as unknown as RunnerHello["runtime_diagnostics"];
    const connection = await gateway.acceptConnection(
      authenticatedPrincipal(),
      {
        ...hello(),
        runtime_diagnostics: diagnostics,
        workspace_grants: [
          {
            grant_id: "grant-owner",
            tenant_id: "tenant-acme",
            label: "Linger workspace",
            mode: "workspace-write",
            scope: "owner",
          },
        ],
      },
      peer,
    );
    const placement = {
      type: "local" as const,
      assignmentRevision: 1,
      tenantId: "tenant-acme",
      ownerActorId: "actor-alice",
      computerId: "runner-local",
      runtimeType: "codex" as const,
      workspaceGrantId: "grant-owner",
    };
    expect(() =>
      gateway.requireLocalPlacement(placement, "gpt-6-astra", "xhigh"),
    ).not.toThrow();
    const readiness = gateway.ensureReadyLocalAgentRunner({
      placement,
      modelId: "gpt-6-astra",
      reasoningEffort: "xhigh",
      agentId: "agent-reviewer",
    });
    await vi.waitFor(() =>
      expect(peer.sent.at(-1)).toMatchObject({
        type: "agent_runner.ensure",
        runtime: { type: "codex", model: "gpt-6-astra" },
      }),
    );
    expect(peer.sent.at(-1)).not.toHaveProperty("runtime.reasoning_effort");
    await acknowledgeEnsuredAgent(connection, peer);
    await expect(readiness).resolves.toBe(1);
    connection.disconnect();
  });

  // The Daemon lists a downloaded local model that is not loaded in its Pi
  // diagnostic, shaped as a model without reasoning effort, so a Run on it
  // reaches the Computer, which loads it first.
  it("places a Pi Agent on a downloaded local model the Computer lists", async () => {
    const gateway = createTestRunnerGateway({ heartbeatIntervalMs: 1_000 });
    const piModel =
      "localmodels-library/localmodels-lib-qwen3-4b-q4-k-m/Qwen3-4B-Q4_K_M";
    const diagnostics = runtimeDiagnostics({ ready: ["codex", "pi"] }).map(
      (diagnostic) =>
        diagnostic.type === "pi"
          ? {
              ...diagnostic,
              models: [
                {
                  id: piModel,
                  label: "Qwen3 4B",
                  allowed_reasoning_effort: [],
                  context_window: 32768,
                },
              ],
            }
          : diagnostic,
    ) as unknown as RunnerHello["runtime_diagnostics"];
    const connection = await gateway.acceptConnection(
      authenticatedPrincipal(),
      {
        ...hello(),
        runtimes: ["codex", "pi"],
        runtime_diagnostics: diagnostics,
        workspace_grants: [
          {
            grant_id: "grant-owner",
            tenant_id: "tenant-acme",
            label: "Linger workspace",
            mode: "workspace-write",
            scope: "owner",
          },
        ],
      },
      new RecordingPeer(),
    );
    const placement = {
      type: "local" as const,
      assignmentRevision: 1,
      tenantId: "tenant-acme",
      ownerActorId: "actor-alice",
      computerId: "runner-local",
      runtimeType: "pi" as const,
      workspaceGrantId: "grant-owner",
    };
    expect(() =>
      gateway.requireLocalPlacement(placement, piModel),
    ).not.toThrow();
    connection.disconnect();
  });

  it("maps a discovered Runtime default sentinel back to an omitted provider model", () => {
    const diagnostics = runtimeDiagnostics().map((diagnostic) => ({
      ...diagnostic,
      models:
        diagnostic.type === "codex"
          ? [
              {
                id: "codex-default",
                label: "Codex default",
                allowed_reasoning_effort: [],
              },
            ]
          : [],
    })) as unknown as RunnerHello["runtime_diagnostics"];
    const catalog = runtimeModelCatalogForComputer(
      {
        ...hello(),
        runtime_diagnostics: diagnostics,
      },
      DEFAULT_LOCAL_RUNTIME_MODELS,
    );

    expect(catalog.codex).toEqual([
      {
        id: "codex-default",
        label: "Codex default",
        allowedReasoningEffort: [],
      },
    ]);
  });

  it("gives Claude models on the signed-in account their built-in window", () => {
    const catalog = runtimeModelCatalogForComputer(
      {
        ...hello(),
        runtime_diagnostics: runtimeDiagnostics().map((entry) => ({
          ...entry,
          models:
            entry.type === "claude"
              ? [
                  { id: "opus", label: "Opus", link: "subscription" },
                  {
                    id: "claude-fable-5-1[1m]",
                    label: "Fable",
                    link: "subscription",
                  },
                  {
                    id: "sonnet",
                    label: "Sonnet",
                    link: "subscription",
                    context_window: 500_000,
                  },
                  { id: "gateway-model", label: "Gateway", link: "api" },
                ]
              : [],
        })) as RunnerHello["runtime_diagnostics"],
      },
      DEFAULT_LOCAL_RUNTIME_MODELS,
    );
    expect(
      catalog.claude.map(({ id, contextWindow }) => [id, contextWindow]),
    ).toEqual([
      ["opus", 200_000],
      ["claude-fable-5-1[1m]", 1_000_000],
      ["sonnet", 500_000],
      ["gateway-model", undefined],
    ]);
  });

  it("accepts a discovered model that has the same id as a legacy default", () => {
    const catalog = runtimeModelCatalogForComputer(
      {
        ...hello(),
        runtime_diagnostics: runtimeDiagnostics().map((entry) => ({
          ...entry,
          models:
            entry.type === "pi"
              ? [{ id: "pi-default", label: "Current Pi default" }]
              : [],
        })) as RunnerHello["runtime_diagnostics"],
      },
      DEFAULT_LOCAL_RUNTIME_MODELS,
    );
    expect(catalog.pi.filter((model) => model.id === "pi-default")).toEqual([
      expect.objectContaining({
        label: "Current Pi default",
      }),
    ]);
    expect(
      catalog.pi.find((model) => model.id === "pi-default"),
    ).not.toHaveProperty("runtimeModel");
  });

  it("accepts model-advertised custom reasoning efforts like minimal", async () => {
    const gateway = createTestRunnerGateway({ heartbeatIntervalMs: 1_000 });
    const peer = new RecordingPeer();
    const diagnostics = runtimeDiagnostics().map((diagnostic) =>
      diagnostic.type === "codex"
        ? {
            ...diagnostic,
            models: [
              {
                id: "gpt-5.4-mini",
                label: "GPT-5.4 Mini",
                allowed_reasoning_effort: ["minimal", "low", "high"],
                default_reasoning_effort: "minimal",
              },
            ],
          }
        : { ...diagnostic, models: [] },
    ) as unknown as RunnerHello["runtime_diagnostics"];
    const connection = await gateway.acceptConnection(
      authenticatedPrincipal(),
      {
        ...hello(),
        runtime_diagnostics: diagnostics,
        workspace_grants: [
          {
            grant_id: "grant-owner",
            tenant_id: "tenant-acme",
            label: "Linger workspace",
            mode: "workspace-write",
            scope: "owner",
          },
        ],
      },
      peer,
    );
    const placement = {
      type: "local" as const,
      assignmentRevision: 1,
      tenantId: "tenant-acme",
      ownerActorId: "actor-alice",
      computerId: "runner-local",
      runtimeType: "codex" as const,
      workspaceGrantId: "grant-owner",
    };
    expect(
      gateway.requireLocalPlacement(placement, "gpt-5.4-mini", "minimal"),
    ).toMatchObject({
      id: "gpt-5.4-mini",
      allowedReasoningEffort: ["minimal", "low", "high"],
      defaultReasoningEffort: "minimal",
    });
    const readiness = gateway.ensureReadyLocalAgentRunner({
      placement,
      agentId: "agent-minimal",
      modelId: "gpt-5.4-mini",
      reasoningEffort: "minimal",
    });
    await vi.waitFor(() =>
      expect(peer.sent.at(-1)).toMatchObject({
        type: "agent_runner.ensure",
        agent_id: "agent-minimal",
        runtime: {
          type: "codex",
          model: "gpt-5.4-mini",
          reasoning_effort: "minimal",
        },
      }),
    );
    await acknowledgeEnsuredAgent(connection, peer);
    await expect(readiness).resolves.toBe(1);
    connection.disconnect();
  });

  it("maps legacy *-default model IDs and omitted diagnostic models safely", () => {
    const catalog = runtimeModelCatalogForComputer(
      {
        ...hello(),
        runtime_diagnostics: runtimeDiagnostics().map((entry) => {
          if (entry.type === "codex") {
            return {
              ...entry,
              models: [
                {
                  id: "gpt-5.4-mini",
                  label: "GPT-5.4 Mini",
                  allowed_reasoning_effort: ["minimal", "low"],
                },
                {
                  id: "gpt-5.4",
                  label: "GPT-5.4",
                  allowed_reasoning_effort: ["low", "high"],
                  is_default: true,
                },
              ],
            };
          }
          if (entry.type === "claude") {
            const { models: _omitted, ...withoutModels } = entry;
            return withoutModels;
          }
          return { ...entry, models: [] };
        }) as unknown as RunnerHello["runtime_diagnostics"],
      },
      DEFAULT_LOCAL_RUNTIME_MODELS,
    );
    expect(findRuntimeModel(catalog, "codex", "codex-default")).toMatchObject({
      id: "gpt-5.4",
      isDefault: true,
    });
    // Without an explicit isDefault entry, falls back to the first listed model.
    const noExplicitDefault = {
      ...catalog,
      codex: catalog.codex.map(({ isDefault: _drop, ...rest }) => rest),
    };
    expect(
      findRuntimeModel(noExplicitDefault, "codex", "codex-default"),
    ).toMatchObject({
      id: "gpt-5.4-mini",
    });
    // Omitted diagnostic.models falls back to legacy defaults.
    expect(catalog.claude).toEqual(DEFAULT_LOCAL_RUNTIME_MODELS.claude);
  });

  it("re-reconciles placements when post-welcome runtime_diagnostics unlocks dynamic efforts", async () => {
    const gateway = createTestRunnerGateway({ heartbeatIntervalMs: 1_000 });
    const registry = testRegistryOf(gateway);
    registry.place("runner-local", {
      agentId: "agent-minimal",
      tenantId: "tenant-acme",
      ownerActorId: "actor-alice",
      runtimeType: "codex",
      model: "gpt-5.4-mini",
      reasoningEffort: "minimal",
      workspaceGrantId: "grant-owner",
      assignmentRevision: 1,
    });
    const peer = new RecordingPeer();
    const filteredDiagnostics = runtimeDiagnostics().map((entry) =>
      entry.type === "codex"
        ? {
            ...entry,
            models: [
              {
                id: "gpt-5.4-mini",
                label: "GPT-5.4 Mini",
                allowed_reasoning_effort: ["low", "high"],
                is_default: true,
              },
            ],
          }
        : { ...entry, models: [] },
    ) as unknown as RunnerHello["runtime_diagnostics"];

    const connection = await gateway.acceptConnection(
      authenticatedPrincipal(),
      {
        ...hello(),
        runtime_diagnostics: filteredDiagnostics,
      },
      peer,
    );

    const ensureCommands = () =>
      peer.sent.filter((frame) => frame.type === "agent_runner.ensure");
    await vi.waitFor(() => expect(ensureCommands()).toHaveLength(1));
    expect(ensureCommands()[0]).toMatchObject({
      type: "agent_runner.ensure",
      agent_id: "agent-minimal",
      runtime: {
        type: "codex",
        model: "gpt-5.4-mini",
        reasoning_effort: "low",
      },
    });
    await acknowledgeEnsuredAgent(connection, peer);

    // Post-welcome runtime_diagnostics restores the dynamic "minimal" effort.
    const fullDiagnostics = runtimeDiagnostics().map((entry) =>
      entry.type === "codex"
        ? {
            ...entry,
            models: [
              {
                id: "gpt-5.4-mini",
                label: "GPT-5.4 Mini",
                allowed_reasoning_effort: ["minimal", "low", "high"],
                default_reasoning_effort: "minimal",
                is_default: true,
              },
            ],
          }
        : { ...entry, models: [] },
    ) as unknown as RunnerHello["runtime_diagnostics"];

    await connection.receive({
      type: "runner.runtime_diagnostics",
      protocol_version: "2",
      runner_id: "runner-local",
      revision: 1,
      sent_at: new Date().toISOString(),
      runtime_diagnostics: fullDiagnostics,
    });
    await vi.waitFor(() => expect(ensureCommands()).toHaveLength(2));
    expect(ensureCommands()[1]).toMatchObject({
      type: "agent_runner.ensure",
      agent_id: "agent-minimal",
      runtime: {
        type: "codex",
        model: "gpt-5.4-mini",
        reasoning_effort: "minimal",
      },
    });
    await acknowledgeEnsuredAgent(connection, peer);

    // A subsequent unchanged runtime_diagnostics must not emit another ensure.
    await connection.receive({
      type: "runner.runtime_diagnostics",
      protocol_version: "2",
      runner_id: "runner-local",
      revision: 2,
      sent_at: new Date().toISOString(),
      runtime_diagnostics: fullDiagnostics,
    });
    expect(ensureCommands()).toHaveLength(2);
    connection.disconnect();
  });

  it("caps runtime model allowed_reasoning_effort at 32 unique valid entries", () => {
    const manyEfforts = Array.from(
      { length: 40 },
      (_, index) => `tier_${String(index).padStart(2, "0")}`,
    );
    const catalog = runtimeModelCatalogForComputer(
      {
        ...hello(),
        runtime_diagnostics: runtimeDiagnostics().map((entry) =>
          entry.type === "codex"
            ? {
                ...entry,
                models: [
                  {
                    id: "gpt-many",
                    label: "GPT Many",
                    allowed_reasoning_effort: [
                      "tier_00",
                      "-invalid",
                      ...manyEfforts,
                    ],
                    default_reasoning_effort: "tier_35",
                  },
                ],
              }
            : { ...entry, models: [] },
        ) as unknown as RunnerHello["runtime_diagnostics"],
      },
      DEFAULT_LOCAL_RUNTIME_MODELS,
    );
    expect(catalog.codex[0]?.allowedReasoningEffort).toHaveLength(32);
    expect(catalog.codex[0]?.allowedReasoningEffort?.[0]).toBe("tier_00");
    expect(catalog.codex[0]?.allowedReasoningEffort?.[31]).toBe("tier_31");
    expect(catalog.codex[0]?.defaultReasoningEffort).toBe("tier_00");
  });

  it("overlays Pi local model context windows from live runner.local_models snapshots", () => {
    const makeSnapshot = (
      state: "idle" | "loaded",
      effectiveTokens?: number,
    ): LocalModelsSnapshot => ({
      available: true,
      observed_at: "2026-07-29T00:00:00.000Z",
      pools: [],
      models: [
        {
          id: "qwen3-4b:Q4_K_M",
          pi_model: "localmodels-library/qwen3-4b",
          name: "Qwen3 4B",
          description: "",
          quant: "Q4_K_M",
          context_tokens: 131_072,
          vision: false,
          download_bytes: 4_000,
          memory_bytes: 5_000,
          fit: "gpu",
          recommended: false,
          availability: { downloadable: true },
          state,
          ...(effectiveTokens !== undefined
            ? {
                effective_posture: {
                  context_tokens: effectiveTokens,
                  slots: 1,
                },
              }
            : {}),
        },
      ],
    });

    const helloWithPi = (piWindow: number): RunnerHello => ({
      ...hello(),
      runtime_diagnostics: runtimeDiagnostics({ ready: ["codex", "pi"] }).map(
        (entry) => {
          if (entry.type === "pi") {
            return {
              ...entry,
              models: [
                {
                  id: "localmodels-library/qwen3-4b",
                  label: "Qwen3 4B",
                  allowed_reasoning_effort: [],
                  context_window: piWindow,
                },
              ],
            };
          }
          if (entry.type === "codex") {
            return {
              ...entry,
              models: [
                {
                  id: "codex-default",
                  label: "Codex default",
                  allowed_reasoning_effort: [],
                  context_window: 128_000,
                },
              ],
            };
          }
          return entry;
        },
      ) as unknown as RunnerHello["runtime_diagnostics"],
    });

    const loadedDegraded = runtimeModelCatalogForComputer(
      helloWithPi(131_072),
      DEFAULT_LOCAL_RUNTIME_MODELS,
      makeSnapshot("loaded", 16_384),
    );
    expect(loadedDegraded.pi[0]?.contextWindow).toBe(16_384);
    expect(loadedDegraded.codex[0]?.contextWindow).toBe(128_000);

    const idleRestored = runtimeModelCatalogForComputer(
      helloWithPi(16_384),
      DEFAULT_LOCAL_RUNTIME_MODELS,
      makeSnapshot("idle"),
    );
    expect(idleRestored.pi[0]?.contextWindow).toBe(131_072);

    const loadedWithoutPosture = runtimeModelCatalogForComputer(
      helloWithPi(65_536),
      DEFAULT_LOCAL_RUNTIME_MODELS,
      makeSnapshot("loaded"),
    );
    expect(loadedWithoutPosture.pi[0]?.contextWindow).toBe(65_536);

    // Mixed legacy-prefix hello ID vs direct-Pi snapshot pi_model still overlays
    // live effective_posture context windows.
    const directLocalId = "localmodels-lib-qwen3-4b/Qwen3-4B";
    const directSnapshot = makeSnapshot("loaded", 24_576);
    const mixedHello = helloWithPi(131_072);
    const mixedOverlay = runtimeModelCatalogForComputer(
      {
        ...mixedHello,
        runtime_diagnostics: mixedHello.runtime_diagnostics.map((entry) =>
          entry.type === "pi"
            ? {
                ...entry,
                models: [
                  {
                    id: `localmodels-library/${directLocalId}`,
                    label: "Qwen3 4B",
                    allowed_reasoning_effort: [],
                    context_window: 131_072,
                  },
                ],
              }
            : entry,
        ) as unknown as RunnerHello["runtime_diagnostics"],
      },
      DEFAULT_LOCAL_RUNTIME_MODELS,
      {
        ...directSnapshot,
        models: [
          {
            ...directSnapshot.models[0]!,
            pi_model: directLocalId,
          },
        ],
      },
    );
    expect(mixedOverlay.pi[0]?.contextWindow).toBe(24_576);
  });

  it("maps legacy Bifrost-era Pi model IDs to direct-Pi catalog entries on lookup and placement", async () => {
    const directLocal = "localmodels-lib-qwen3-4b-q4-k-m/Qwen3-4B-Q4_K_M";
    const directLocalDefault = "localmodels-lib-gemma3-4b/Gemma-3-4B";
    const directByok = "localmodels-byok/gpt-5.4";
    const piModels = [
      {
        id: directLocal,
        label: "Qwen3 4B",
        allowed_reasoning_effort: [],
        link: "api" as const,
      },
      {
        id: directLocalDefault,
        label: "Gemma 3 4B",
        allowed_reasoning_effort: [],
        is_default: true,
        link: "api" as const,
      },
      {
        id: directByok,
        label: "GPT-5.4",
        allowed_reasoning_effort: ["low", "high"],
        default_reasoning_effort: "high",
        link: "api" as const,
      },
    ];
    const diagnostics = runtimeDiagnostics({ ready: ["pi"], link: "api" }).map(
      (entry) => (entry.type === "pi" ? { ...entry, models: piModels } : entry),
    ) as unknown as RunnerHello["runtime_diagnostics"];
    const catalog = runtimeModelCatalogForComputer(
      {
        ...hello(),
        runtimes: ["pi"],
        runtime_diagnostics: diagnostics,
      },
      DEFAULT_LOCAL_RUNTIME_MODELS,
    );

    expect(
      findRuntimeModel(catalog, "pi", `localmodels-library/${directLocal}`),
    ).toMatchObject({ id: directLocal, runtimeModel: directLocal });
    expect(
      findRuntimeModel(catalog, "pi", "localmodels/localmodels-agent"),
    ).toMatchObject({
      id: directLocalDefault,
      runtimeModel: directLocalDefault,
    });
    expect(
      findRuntimeModel(catalog, "pi", "localmodels/localmodels-byok"),
    ).toMatchObject({ id: directByok, runtimeModel: directByok });
    expect(findRuntimeModel(catalog, "pi", "localmodels-byok")).toMatchObject({
      id: directByok,
      runtimeModel: directByok,
    });
    expect(
      findRuntimeModel(catalog, "codex", `localmodels-library/${directLocal}`),
    ).toBeUndefined();

    // End-to-end placement reconciliation must emit normalized direct-Pi IDs
    // instead of dropping legacy Pi Agents on connect.
    const gateway = createTestRunnerGateway({ heartbeatIntervalMs: 1_000 });
    const registry = testRegistryOf(gateway);
    registry.place("runner-local", {
      agentId: "agent-legacy-local",
      tenantId: "tenant-acme",
      ownerActorId: "actor-alice",
      runtimeType: "pi",
      model: `localmodels-library/${directLocal}`,
      workspaceGrantId: "grant-owner",
      assignmentRevision: 1,
    });
    registry.place("runner-local", {
      agentId: "agent-legacy-byok",
      tenantId: "tenant-acme",
      ownerActorId: "actor-alice",
      runtimeType: "pi",
      model: "localmodels/localmodels-byok",
      workspaceGrantId: "grant-owner",
      assignmentRevision: 1,
    });
    const peer = new RecordingPeer();
    const connection = await gateway.acceptConnection(
      {
        runnerId: "runner-local",
        credentialGeneration: 0,
        tenantOwners: [
          { tenantId: "tenant-acme", ownerActorId: "actor-alice" },
        ],
      },
      {
        ...hello(),
        runtimes: ["pi"],
        runtime_diagnostics: diagnostics,
      },
      peer,
    );
    const ensured = () =>
      peer.sent.filter((msg) => msg.type === "agent_runner.ensure");
    await vi.waitFor(() => expect(ensured()).toHaveLength(2));
    expect(ensured()).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          agent_id: "agent-legacy-local",
          runtime: expect.objectContaining({ type: "pi", model: directLocal }),
        }),
        expect.objectContaining({
          agent_id: "agent-legacy-byok",
          runtime: expect.objectContaining({ type: "pi", model: directByok }),
        }),
      ]),
    );
    connection.disconnect();
  });
});
