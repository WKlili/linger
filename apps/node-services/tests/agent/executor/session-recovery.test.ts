import { describe, expect, it, vi } from "vitest";
import {
  ProviderRunStartError,
  ProviderRunYieldedError,
  RuntimeExecutionError,
  type AgentInput,
  type AgentProvider,
  type AgentRun,
  type ExecutionSpec,
  type PreviousRuntimeSession,
  type RunEvent,
  type RunResult,
  type RuntimeSession,
} from "../../../src/agent/executor/provider.js";
import {
  createTeamHubContextRuntimeState,
  type SessionRecoveryReason,
} from "../../../src/agent/executor/context-runtime-state.js";
import { RunLoop } from "../../../src/agent/executor/run-loop.js";
import type { RuntimeStatusPublisher } from "../../../src/agent/executor/runtime-status.js";
import { createAgentLogger } from "../../../src/agent/observability/agent-log.js";
import type { Message } from "../../../src/agent/executor/types.js";
import { TestContextRuntimeState } from "../test-support/context-runtime-state.js";
import { createTeamHubRuntimeStateClientFake } from "../test-support/teamhub-runtime-state-client.js";
import type { RuntimeSession as TeamHubRuntimeSession } from "../../../src/agent/executor/teamhub-runtime-state-client.js";

interface LocalClearedSessionCase {
  readonly name: string;
  readonly session: TeamHubRuntimeSession;
  readonly nativeProviderType: PreviousRuntimeSession["providerType"];
  readonly expected: PreviousRuntimeSession | null;
}

const localExecutionResources = {
  version: 1 as const,
  effectiveSha256: "a".repeat(64),
  skills: [],
};

const testMessage = (id: string, inboxId = "room:room-1"): Message => ({
  messageId: id,
  rawMessage: `Body for ${id}`,
  segments: [{ type: "text", content: `Body for ${id}` }],
  sourceInboxIds: [inboxId],
});

class ControlledRun implements AgentRun {
  readonly events: AsyncIterable<RunEvent>;
  #resolve!: (result: RunResult) => void;
  #reject!: (error: unknown) => void;
  readonly #promise: Promise<RunResult>;

  constructor(extraEvents: readonly RunEvent[] = []) {
    this.#promise = new Promise<RunResult>((resolve, reject) => {
      this.#resolve = resolve;
      this.#reject = reject;
    });
    this.events = {
      async *[Symbol.asyncIterator]() {
        yield { type: "run.started" };
        for (const event of extraEvents) {
          yield event;
        }
      },
    };
  }

  complete(finalResponse = "done"): void {
    this.#resolve({ finalResponse });
  }

  fail(error: unknown): void {
    this.#reject(error);
  }

  wait(): Promise<RunResult> {
    return this.#promise;
  }

  cancel(): void {
    this.#reject(new Error("canceled"));
  }
}

describe("RunLoop session recovery and previous context forwarding", () => {
  it.each<SessionRecoveryReason>(["session_not_found", "context_too_long"])(
    "requeues the Run, clears the persisted session, and requests recovery on %s",
    async (reason) => {
      const state = new TestContextRuntimeState({
        databasePath: ":memory:",
        ref: { kind: "meta", agentId: "agent-1", roomId: "room-1" },
      });
      state.setRuntimeSession({ threadId: "old-thread" });
      const clearSpy = vi.spyOn(state, "clearRuntimeSession");
      const requeueSpy = vi.spyOn(state, "requeueLocalRun");
      const finishSpy = vi.spyOn(state, "finishLocalRun");

      const provider: AgentProvider = {
        createSession: vi.fn(),
        resumeSession: vi.fn(),
        startRun: vi.fn(async () => {
          if (reason === "session_not_found") {
            throw new RuntimeExecutionError({
              code: "session_not_found",
              runtime_type: "codex",
            });
          }
          const run = new ControlledRun();
          queueMicrotask(() =>
            run.fail(
              new RuntimeExecutionError({
                code: "context_too_long",
                runtime_type: "codex",
              }),
            ),
          );
          return run;
        }),
        close: vi.fn(async () => undefined),
        steer: vi.fn(),
      };

      const recoveryCalls: Array<{
        runId: string;
        reason: SessionRecoveryReason;
        hadPriorProgress: boolean;
      }> = [];
      const loop = new RunLoop({
        logger: createAgentLogger({ component: "test" }),
        executionContextRef: {
          kind: "meta",
          agentId: "agent-1",
          roomId: "room-1",
        },
        provider,
        runtimeName: "codex",
        runtimeSession: { threadId: "old-thread" },
        newSession: false,
        state,
        prepareInput: (message) => message,
        onRunEvent: () => [],
        canRecoverSession: () => true,
        onSessionRecoveryRequested: (
          runId,
          failureReason,
          hadPriorProgress,
        ) => {
          recoveryCalls.push({
            runId,
            reason: failureReason,
            hadPriorProgress,
          });
        },
      });

      const runId = state.enqueueTrustedTurn([testMessage("msg-1")]);
      loop.start();
      await vi.waitFor(() => expect(recoveryCalls).toHaveLength(1));
      await loop.drain({ cancelActive: false });

      expect(recoveryCalls[0]).toEqual({
        runId,
        reason,
        hadPriorProgress: false,
      });
      expect(requeueSpy).toHaveBeenCalledWith(runId);
      expect(clearSpy).toHaveBeenCalledWith({ recoveryReason: reason });
      expect(finishSpy).not.toHaveBeenCalled();
      expect(state.getLocalRun(runId)?.status).toBe("queued");
      state.close();
    },
  );

  it("does not loop when canRecoverSession rejects a second recovery or when already on a fresh session", async () => {
    for (const scenario of ["already_recovered", "fresh_session"] as const) {
      const state = new TestContextRuntimeState({
        databasePath: ":memory:",
        ref: { kind: "meta", agentId: "agent-1", roomId: "room-1" },
      });
      state.setRuntimeSession({ threadId: "thread-1" });
      const recoverySpy = vi.fn();
      const finishSpy = vi.spyOn(state, "finishLocalRun");

      const provider: AgentProvider = {
        createSession: vi.fn(),
        resumeSession: vi.fn(),
        startRun: vi.fn(async () => {
          const run = new ControlledRun();
          queueMicrotask(() =>
            run.fail(
              new RuntimeExecutionError({
                code: "context_too_long",
                runtime_type: "claude",
              }),
            ),
          );
          return run;
        }),
        close: vi.fn(async () => undefined),
        steer: vi.fn(),
      };

      const loop = new RunLoop({
        logger: createAgentLogger({ component: "test" }),
        executionContextRef: {
          kind: "meta",
          agentId: "agent-1",
          roomId: "room-1",
        },
        provider,
        runtimeName: "claude",
        runtimeSession: { threadId: "thread-1" },
        newSession: scenario === "fresh_session",
        state,
        prepareInput: (message) => message,
        onRunEvent: () => [],
        canRecoverSession: () => scenario !== "already_recovered",
        onSessionRecoveryRequested: recoverySpy,
      });

      const runId = state.enqueueTrustedTurn([testMessage(`msg-${scenario}`)]);
      loop.start();
      await vi.waitFor(() => expect(finishSpy).toHaveBeenCalledTimes(1));
      await loop.drain({ cancelActive: false });

      expect(recoverySpy).not.toHaveBeenCalled();
      expect(state.getLocalRun(runId)?.status).toBe("failed");
      state.close();
    }
  });

  it("forwards previousSession and inlines recentMessages only on the first Run of a new session", async () => {
    const state = new TestContextRuntimeState({
      databasePath: ":memory:",
      ref: { kind: "meta", agentId: "agent-1", roomId: "room-1" },
    });
    const baseClaim = state.claimLocalRun.bind(state);
    vi.spyOn(state, "claimLocalRun").mockImplementation(() => {
      const claimed = baseClaim();
      if (!claimed) return null;
      return {
        ...claimed,
        continuesContext: true,
        recentMessages: {
          inboxId: "room:room-1",
          nextCursor: "cur-prev",
          messages: [
            {
              messageId: "prev-1",
              author: "Bob",
              authorKind: "human",
              body: "Earlier instruction",
              createdAt: "2026-05-01T09:59:00Z",
            },
          ],
        },
      };
    });

    const starts: Array<{ input: AgentInput; spec: ExecutionSpec }> = [];
    const provider: AgentProvider = {
      createSession: vi.fn(),
      resumeSession: vi.fn(),
      startRun: vi.fn(
        async (
          _session: RuntimeSession,
          input: AgentInput,
          spec: ExecutionSpec = {},
        ) => {
          starts.push({ input, spec });
          const run = new ControlledRun();
          queueMicrotask(() => run.complete("ok"));
          return run;
        },
      ),
      close: vi.fn(async () => undefined),
      steer: vi.fn(),
    };

    const previousSession: PreviousRuntimeSession = {
      providerType: "codex",
      sessionId: "thread-old-9",
    };
    const loop = new RunLoop({
      logger: createAgentLogger({ component: "test" }),
      executionContextRef: {
        kind: "meta",
        agentId: "agent-1",
        roomId: "room-1",
      },
      provider,
      runtimeName: "codex",
      runtimeSession: { threadId: "thread-new-1" },
      newSession: true,
      previousSession,
      state,
      prepareInput: (message) => message,
      onRunEvent: () => [],
    });

    const run1 = state.enqueueTrustedTurn([testMessage("msg-first")]);
    loop.start();
    await vi.waitFor(() =>
      expect(state.getLocalRun(run1)?.status).toBe("succeeded"),
    );

    const run2 = state.enqueueTrustedTurn([testMessage("msg-second")]);
    loop.notifyWorkAvailable();
    await vi.waitFor(() =>
      expect(state.getLocalRun(run2)?.status).toBe("succeeded"),
    );
    await loop.drain({ cancelActive: false });

    expect(starts).toHaveLength(2);
    expect(starts[0]!.spec.previousSession).toEqual(previousSession);
    expect(starts[0]!.input.text).toContain("new native session");
    expect(starts[0]!.input.text).toContain(
      '<recent_messages inbox="room:room-1">',
    );
    expect(starts[0]!.input.text).toContain("Earlier instruction");
    expect(starts[0]!.input.text).toContain(
      "teamhub message read --cursor cur-prev",
    );

    expect(starts[1]!.spec.previousSession).toBeUndefined();
    expect(starts[1]!.input.text).not.toContain("new native session");
    expect(starts[1]!.input.text).not.toContain("<recent_messages");
    state.close();
  });

  it("TeamHubContextRuntimeState preserves cleared session identity and maps recent_messages", async () => {
    const ref = { kind: "meta", agentId: "agent-1", roomId: "room-1" } as const;
    const contextKey = JSON.stringify(["meta", "agent-1", "room", "room-1"]);
    const clearSession = vi.fn(async () => ({ cleared: true }));
    const client = createTeamHubRuntimeStateClientFake({
      getWorkState: async () => ({
        has_queued_runs: true,
        has_pending_work: true,
      }),
      getSession: async () => ({
        available: true,
        session: {
          expected_revision: "0",
          revision: "2",
          provider_kind: "claude",
          schema_version: "1",
          session: { sessionId: "claude-old-7" },
          configuration_revision: "3",
          updated_at: "2026-05-01T10:00:00.000Z",
        },
      }),
      clearSession,
      claimRun: async () => ({
        claimed: true,
        run: {
          run_id: "run-9",
          attempt_count: 2,
          continues_context: true,
          cancellation_requested: false,
          recent_messages: {
            inbox_id: "room:room-1",
            next_cursor: "cur-9",
            messages: [
              {
                message_id: "m-1",
                author: "Alice",
                author_kind: "human",
                body: "Prior message",
                truncated: true,
                created_at: "2026-05-01T09:58:00.000Z",
              },
            ],
          },
          inputs: [
            {
              input_id: "in-1",
              sequence: "5",
              status: "handled" as const,
              source_kind: "inbox" as const,
              created_at: "2026-05-01T10:00:00.000Z",
              payload: testMessage("m-2") as unknown as Record<string, unknown>,
            },
          ],
        },
      }),
    });

    const state = await createTeamHubContextRuntimeState({
      client,
      ref,
      configurationRevision: "3",
      providerKind: "claude",
    });

    const cleared = await state.clearRuntimeSession({
      recoveryReason: "context_too_long",
    });
    expect(cleared).toBe(true);
    expect(clearSession).toHaveBeenCalledWith({
      context_key: contextKey,
      epoch: client.epoch,
      configuration_revision: "3",
      recovery_reason: "context_too_long",
    });
    expect(state.consumeClearedSession?.()).toEqual({
      providerType: "claude",
      sessionId: "claude-old-7",
    });
    expect(state.consumeClearedSession?.()).toBeNull();

    const claimed = await state.claimLocalRun();
    expect(claimed?.recentMessages).toEqual({
      inboxId: "room:room-1",
      nextCursor: "cur-9",
      messages: [
        {
          messageId: "m-1",
          author: "Alice",
          authorKind: "human",
          body: "Prior message",
          truncated: true,
          createdAt: "2026-05-01T09:58:00.000Z",
        },
      ],
    });
    await state.close();
  });

  it.each<LocalClearedSessionCase>([
    {
      name: "uses nativeSession.provider over nativeProviderType for materialized Pi v2 checkpoints",
      session: {
        expected_revision: "0",
        revision: "2",
        provider_kind: "local",
        schema_version: "2",
        session: {
          nativeSession: {
            provider: "pi",
            sessionId: "pi-old-1",
            lingerMaterialized: true,
          },
          executionResources: localExecutionResources,
        },
        configuration_revision: "3",
        updated_at: "2026-05-01T10:00:00.000Z",
      },
      nativeProviderType: "codex",
      expected: { providerType: "pi", sessionId: "pi-old-1" },
    },
    {
      name: "falls back to nativeProviderType for Codex v2 checkpoints under provider_kind local",
      session: {
        expected_revision: "0",
        revision: "2",
        provider_kind: "local",
        schema_version: "2",
        thread_id: "codex-old-1",
        session: {
          nativeSession: { threadId: "codex-old-1" },
          executionResources: localExecutionResources,
        },
        configuration_revision: "3",
        updated_at: "2026-05-01T10:00:00.000Z",
      },
      nativeProviderType: "codex",
      expected: { providerType: "codex", sessionId: "codex-old-1" },
    },
    {
      name: "returns null when an unmaterialized Pi checkpoint is cleared",
      session: {
        expected_revision: "0",
        revision: "1",
        provider_kind: "local",
        schema_version: "2",
        session: {
          nativeSession: {
            provider: "pi",
            sessionId: "pi-pending-1",
            lingerMaterialized: false,
          },
          executionResources: localExecutionResources,
        },
        configuration_revision: "3",
        updated_at: "2026-05-01T10:00:00.000Z",
      },
      nativeProviderType: "pi",
      expected: null,
    },
    {
      name: "returns null for resources-only checkpoints without nativeSession",
      session: {
        expected_revision: "0",
        revision: "1",
        provider_kind: "local",
        schema_version: "2",
        session: {
          nativeSession: null,
          executionResources: localExecutionResources,
        },
        configuration_revision: "3",
        updated_at: "2026-05-01T10:00:00.000Z",
      },
      nativeProviderType: "pi",
      expected: null,
    },
    {
      name: "does not misattribute legacy threadId-only checkpoints without provider to claude",
      session: {
        expected_revision: "0",
        revision: "2",
        provider_kind: "local",
        schema_version: "2",
        thread_id: "codex-old-1",
        session: {
          nativeSession: { threadId: "codex-old-1" },
          executionResources: localExecutionResources,
        },
        configuration_revision: "3",
        updated_at: "2026-05-01T10:00:00.000Z",
      },
      nativeProviderType: "claude",
      expected: null,
    },
    {
      name: "does not misattribute legacy threadId-only checkpoints without provider to pi",
      session: {
        expected_revision: "0",
        revision: "2",
        provider_kind: "local",
        schema_version: "2",
        thread_id: "antigravity-old-1",
        session: {
          nativeSession: { threadId: "antigravity-old-1" },
          executionResources: localExecutionResources,
        },
        configuration_revision: "3",
        updated_at: "2026-05-01T10:00:00.000Z",
      },
      nativeProviderType: "pi",
      expected: null,
    },
    {
      name: "returns null for unknown non-local provider_kind even when nativeProviderType is set",
      session: {
        expected_revision: "0",
        revision: "2",
        provider_kind: "custom",
        schema_version: "1",
        thread_id: "custom-old-1",
        session: { threadId: "custom-old-1" },
        configuration_revision: "3",
        updated_at: "2026-05-01T10:00:00.000Z",
      },
      nativeProviderType: "codex",
      expected: null,
    },
  ])(
    "TeamHubContextRuntimeState $name",
    async ({ session, nativeProviderType, expected }) => {
      const ref = {
        kind: "meta",
        agentId: "agent-1",
        roomId: "room-1",
      } as const;
      const client = createTeamHubRuntimeStateClientFake({
        getWorkState: async () => ({
          has_queued_runs: false,
          has_pending_work: false,
        }),
        getSession: async () => ({ available: true, session }),
        clearSession: async () => ({ cleared: true }),
      });

      const state = await createTeamHubContextRuntimeState({
        client,
        ref,
        configurationRevision: "3",
        providerKind: "local",
        nativeProviderType,
      });

      const cleared = await state.clearRuntimeSession({
        recoveryReason: "context_too_long",
      });
      expect(cleared).toBe(true);
      expect(state.consumeClearedSession?.()).toEqual(expected);
      await state.close();
    },
  );

  it.each<
    readonly [
      PreviousRuntimeSession["providerType"],
      PreviousRuntimeSession["providerType"],
    ]
  >([
    ["codex", "claude"],
    ["codex", "antigravity"],
    ["antigravity", "pi"],
    ["antigravity", "codex"],
  ])(
    "TeamHubContextRuntimeState records native provider on %s checkpoints and preserves it when discarding stale session under %s",
    async (fromRuntime, toRuntime) => {
      const ref = {
        kind: "meta",
        agentId: "agent-1",
        roomId: "room-1",
      } as const;
      let persisted: TeamHubRuntimeSession | null = null;
      const clearSession = vi.fn(async () => {
        persisted = null;
        return { cleared: true };
      });
      const client = createTeamHubRuntimeStateClientFake({
        getWorkState: async () => ({
          has_queued_runs: false,
          has_pending_work: false,
        }),
        getSession: async () =>
          persisted
            ? { available: true, session: persisted }
            : { available: false },
        checkpointSession: async (body) => {
          persisted = {
            ...structuredClone(body.checkpoint),
            revision: "1",
            updated_at: "2026-05-01T10:00:00.000Z",
          };
          return persisted;
        },
        clearSession,
      });

      const previousState = await createTeamHubContextRuntimeState({
        client,
        ref,
        configurationRevision: "1",
        providerKind: "local",
        nativeProviderType: fromRuntime,
      });
      const inputSession = { threadId: "old-thread-1" };
      previousState.setExecutionResources(localExecutionResources);
      await previousState.setRuntimeSession(inputSession);

      expect(inputSession).toEqual({ threadId: "old-thread-1" });
      expect(persisted).toMatchObject({
        provider_kind: "local",
        schema_version: "2",
        thread_id: "old-thread-1",
        session: {
          nativeSession: {
            threadId: "old-thread-1",
            provider: fromRuntime,
          },
          executionResources: localExecutionResources,
        },
      });
      await previousState.close();

      const replacementState = await createTeamHubContextRuntimeState({
        client,
        ref,
        configurationRevision: "2",
        providerKind: "local",
        nativeProviderType: toRuntime,
      });
      await expect(
        replacementState.discardStaleRuntimeSession!(),
      ).resolves.toBe(true);
      expect(clearSession).toHaveBeenCalledWith({
        context_key: '["meta","agent-1","room","room-1"]',
        epoch: client.epoch,
        configuration_revision: "1",
        expected_current_configuration_revision: "2",
      });
      expect(replacementState.consumeClearedSession?.()).toEqual({
        providerType: fromRuntime,
        sessionId: "old-thread-1",
      });
      await replacementState.close();
    },
  );

  it("TeamHubContextRuntimeState still clears stale sessions with unknown checkpoint schema_version", async () => {
    const ref = {
      kind: "meta",
      agentId: "agent-1",
      roomId: "room-1",
    } as const;
    const clearSession = vi.fn(async () => ({ cleared: true }));
    const futureSession: TeamHubRuntimeSession = {
      expected_revision: "0",
      revision: "1",
      provider_kind: "local",
      schema_version: "3",
      session: {
        nativeSession: { provider: "codex", threadId: "thread-v3" },
        futureField: true,
      },
      configuration_revision: "1",
      updated_at: "2026-05-01T10:00:00.000Z",
    };
    const client = createTeamHubRuntimeStateClientFake({
      getWorkState: async () => ({
        has_queued_runs: false,
        has_pending_work: false,
      }),
      getSession: async () => ({ available: true, session: futureSession }),
      clearSession,
    });

    const state = await createTeamHubContextRuntimeState({
      client,
      ref,
      configurationRevision: "2",
      providerKind: "local",
      nativeProviderType: "codex",
    });

    await expect(state.discardStaleRuntimeSession!()).resolves.toBe(true);
    expect(clearSession).toHaveBeenCalledWith({
      context_key: '["meta","agent-1","room","room-1"]',
      epoch: client.epoch,
      configuration_revision: "1",
      expected_current_configuration_revision: "2",
    });
    expect(state.consumeClearedSession?.()).toBeNull();
    await state.close();
  });

  it("TeamHubContextRuntimeState still clears sessions during recovery when executionResources is unrecognized", async () => {
    const ref = {
      kind: "meta",
      agentId: "agent-1",
      roomId: "room-1",
    } as const;
    const clearSession = vi.fn(async () => ({ cleared: true }));
    const incompatibleSession: TeamHubRuntimeSession = {
      expected_revision: "0",
      revision: "1",
      provider_kind: "local",
      schema_version: "2",
      thread_id: "thread-bad-resources",
      session: {
        nativeSession: { provider: "codex", threadId: "thread-bad-resources" },
        executionResources: {
          ...localExecutionResources,
          unexpectedKey: true,
        },
      },
      configuration_revision: "3",
      updated_at: "2026-05-01T10:00:00.000Z",
    };
    const client = createTeamHubRuntimeStateClientFake({
      getWorkState: async () => ({
        has_queued_runs: false,
        has_pending_work: false,
      }),
      getSession: async () => ({
        available: true,
        session: incompatibleSession,
      }),
      clearSession,
    });

    const state = await createTeamHubContextRuntimeState({
      client,
      ref,
      configurationRevision: "3",
      providerKind: "local",
      nativeProviderType: "codex",
    });

    await expect(
      state.clearRuntimeSession({ recoveryReason: "context_too_long" }),
    ).resolves.toBe(true);
    expect(clearSession).toHaveBeenCalledWith({
      context_key: '["meta","agent-1","room","room-1"]',
      epoch: client.epoch,
      configuration_revision: "3",
      recovery_reason: "context_too_long",
    });
    expect(state.consumeClearedSession?.()).toBeNull();
    await state.close();
  });

  it("fails the Run visibly instead of leaving it queued when clearRuntimeSession rejects", async () => {
    const state = new TestContextRuntimeState({
      databasePath: ":memory:",
      ref: { kind: "meta", agentId: "agent-1", roomId: "room-1" },
    });
    state.setRuntimeSession({ threadId: "old-thread" });
    vi.spyOn(state, "clearRuntimeSession").mockRejectedValueOnce(
      new Error("invalid request (400)"),
    );
    const finishSpy = vi.spyOn(state, "finishLocalRun");
    const recoverySpy = vi.fn();
    const failedSpy = vi.fn();
    let recovered = false;

    const provider: AgentProvider = {
      createSession: vi.fn(),
      resumeSession: vi.fn(),
      startRun: vi.fn(async () => {
        const run = new ControlledRun();
        queueMicrotask(() =>
          run.fail(
            new RuntimeExecutionError({
              code: "context_too_long",
              runtime_type: "codex",
            }),
          ),
        );
        return run;
      }),
      close: vi.fn(async () => undefined),
      steer: vi.fn(),
    };

    const loop = new RunLoop({
      logger: createAgentLogger({ component: "test" }),
      executionContextRef: {
        kind: "meta",
        agentId: "agent-1",
        roomId: "room-1",
      },
      provider,
      runtimeName: "codex",
      runtimeSession: { threadId: "old-thread" },
      newSession: false,
      state,
      prepareInput: (message) => message,
      onRunEvent: () => [],
      canRecoverSession: () => !recovered,
      onSessionRecoveryFailed: (runId) => {
        recovered = true;
        failedSpy(runId);
      },
      onSessionRecoveryRequested: recoverySpy,
    });

    const runId = state.enqueueTrustedTurn([testMessage("msg-clear-fail")]);
    loop.start();
    await vi.waitFor(() => expect(finishSpy).toHaveBeenCalledTimes(1));
    await loop.drain({ cancelActive: false });

    expect(recoverySpy).not.toHaveBeenCalled();
    expect(failedSpy).toHaveBeenCalledWith(runId);
    expect(provider.startRun).toHaveBeenCalledTimes(1);
    expect(state.getLocalRun(runId)?.status).toBe("failed");
    state.close();
  });

  it("notes partial work in the continuation reminder after a mid-turn restart", async () => {
    const state = new TestContextRuntimeState({
      databasePath: ":memory:",
      ref: { kind: "meta", agentId: "agent-1", roomId: "room-1" },
    });
    const baseClaim = state.claimLocalRun.bind(state);
    vi.spyOn(state, "claimLocalRun").mockImplementation(() => {
      const claimed = baseClaim();
      return claimed ? { ...claimed, continuesContext: true } : null;
    });
    const starts: AgentInput[] = [];
    const provider: AgentProvider = {
      createSession: vi.fn(),
      resumeSession: vi.fn(),
      startRun: vi.fn(async (_session: RuntimeSession, input: AgentInput) => {
        starts.push(input);
        const run = new ControlledRun();
        queueMicrotask(() => run.complete("ok"));
        return run;
      }),
      close: vi.fn(async () => undefined),
      steer: vi.fn(),
    };

    const loop = new RunLoop({
      logger: createAgentLogger({ component: "test" }),
      executionContextRef: {
        kind: "meta",
        agentId: "agent-1",
        roomId: "room-1",
      },
      provider,
      runtimeName: "codex",
      runtimeSession: { threadId: "thread-new-2" },
      newSession: true,
      state,
      prepareInput: (message) => message,
      onRunEvent: () => [],
      consumePartialWorkRecovery: () => true,
    });

    const runId = state.enqueueTrustedTurn([testMessage("msg-partial")]);
    loop.start();
    await vi.waitFor(() =>
      expect(state.getLocalRun(runId)?.status).toBe("succeeded"),
    );
    await loop.drain({ cancelActive: false });

    expect(starts).toHaveLength(1);
    expect(starts[0]!.text).toContain("already ran some steps");
    state.close();
  });

  it("recovers a fresh alter_ego task session on context_too_long after in-run tool progress", async () => {
    const state = new TestContextRuntimeState({
      databasePath: ":memory:",
      ref: { kind: "alter_ego", agentId: "agent-1", taskId: "task-1" },
    });
    state.setRuntimeSession({
      provider: "pi",
      sessionId: "pi-fresh-1",
      lingerMaterialized: false,
    });
    const clearSpy = vi.spyOn(state, "clearRuntimeSession");
    const requeueSpy = vi.spyOn(state, "requeueLocalRun");
    const finishSpy = vi.spyOn(state, "finishLocalRun");

    const provider: AgentProvider = {
      createSession: vi.fn(),
      resumeSession: vi.fn(),
      startRun: vi.fn(async () => {
        const run = new ControlledRun([
          {
            type: "tool.called",
            callId: "call-1",
            toolName: "write",
            input: { path: "game.js" },
          },
          {
            type: "tool.returned",
            callId: "call-1",
            toolName: "write",
            output: "ok",
            isError: false,
          },
        ]);
        queueMicrotask(() =>
          run.fail(
            new RuntimeExecutionError({
              code: "context_too_long",
              runtime_type: "pi",
            }),
          ),
        );
        return run;
      }),
      close: vi.fn(async () => undefined),
      steer: vi.fn(),
    };

    const recoveryCalls: Array<{
      runId: string;
      reason: SessionRecoveryReason;
      hadPriorProgress: boolean;
    }> = [];
    const loop = new RunLoop({
      logger: createAgentLogger({ component: "test" }),
      executionContextRef: {
        kind: "alter_ego",
        agentId: "agent-1",
        taskId: "task-1",
      },
      provider,
      runtimeName: "pi",
      runtimeSession: {
        provider: "pi",
        sessionId: "pi-fresh-1",
        lingerMaterialized: false,
      },
      newSession: true,
      state,
      prepareInput: (message) => message,
      onRunEvent: () => [],
      canRecoverSession: () => true,
      onSessionRecoveryRequested: (runId, reason, hadPriorProgress) => {
        recoveryCalls.push({ runId, reason, hadPriorProgress });
      },
    });

    const runId = state.enqueueTrustedTurn([
      testMessage("task-brief", "meta:agent-1:task-1"),
    ]);
    loop.start();
    await vi.waitFor(() => expect(recoveryCalls).toHaveLength(1));
    await loop.drain({ cancelActive: false });

    expect(recoveryCalls[0]).toEqual({
      runId,
      reason: "context_too_long",
      hadPriorProgress: true,
    });
    expect(requeueSpy).toHaveBeenCalledWith(runId);
    expect(clearSpy).toHaveBeenCalledWith({
      recoveryReason: "context_too_long",
      sessionMaterialized: true,
    });
    expect(finishSpy).not.toHaveBeenCalled();
    expect(state.getLocalRun(runId)?.status).toBe("queued");
    state.close();
  });

  it("recovers a yielded alter_ego task on context_too_long without failing the run", async () => {
    const state = new TestContextRuntimeState({
      databasePath: ":memory:",
      ref: { kind: "alter_ego", agentId: "agent-1", taskId: "task-yield" },
    });
    state.setRuntimeSession({
      provider: "pi",
      sessionId: "pi-yield-1",
      lingerMaterialized: false,
    });
    const clearSpy = vi.spyOn(state, "clearRuntimeSession");
    const requeueSpy = vi.spyOn(state, "requeueLocalRun");
    const finishSpy = vi.spyOn(state, "finishLocalRun");

    let segment = 0;
    const provider: AgentProvider = {
      createSession: vi.fn(),
      resumeSession: vi.fn(),
      startRun: vi.fn(async () => {
        segment += 1;
        if (segment === 1) {
          const run = new ControlledRun([
            {
              type: "tool.called",
              callId: "call-1",
              toolName: "read",
              input: { path: "index.html" },
            },
          ]);
          queueMicrotask(() =>
            run.fail(
              new ProviderRunYieldedError({
                provider: "pi",
                sessionId: "pi-yield-1",
                lingerMaterialized: true,
              }),
            ),
          );
          return run;
        }
        const run = new ControlledRun();
        queueMicrotask(() =>
          run.fail(
            new RuntimeExecutionError({
              code: "context_too_long",
              runtime_type: "pi",
            }),
          ),
        );
        return run;
      }),
      close: vi.fn(async () => undefined),
      steer: vi.fn(),
    };

    const recoveryCalls: Array<{
      runId: string;
      reason: SessionRecoveryReason;
      hadPriorProgress: boolean;
    }> = [];
    const loop = new RunLoop({
      logger: createAgentLogger({ component: "test" }),
      executionContextRef: {
        kind: "alter_ego",
        agentId: "agent-1",
        taskId: "task-yield",
      },
      provider,
      runtimeName: "pi",
      runtimeSession: {
        provider: "pi",
        sessionId: "pi-yield-1",
        lingerMaterialized: false,
      },
      newSession: true,
      state,
      prepareInput: (message) => message,
      onRunEvent: () => [],
      canRecoverSession: () => true,
      onSessionRecoveryRequested: (runId, reason, hadPriorProgress) => {
        recoveryCalls.push({ runId, reason, hadPriorProgress });
      },
    });

    const runId = state.enqueueTrustedTurn([
      testMessage("task-brief-yield", "meta:agent-1:task-yield"),
    ]);
    loop.start();
    await vi.waitFor(() => expect(recoveryCalls).toHaveLength(1));
    await loop.drain({ cancelActive: false });

    expect(segment).toBe(2);
    expect(recoveryCalls[0]).toEqual({
      runId,
      reason: "context_too_long",
      hadPriorProgress: true,
    });
    expect(requeueSpy).toHaveBeenCalledWith(runId);
    expect(clearSpy).toHaveBeenCalledWith({
      recoveryReason: "context_too_long",
      sessionMaterialized: true,
    });
    expect(finishSpy).not.toHaveBeenCalled();
    expect(state.getLocalRun(runId)?.status).toBe("queued");
    state.close();
  });

  it("does not restart a fresh session when an oversized prompt fails on turn 1 without tool or multi-turn progress", async () => {
    const state = new TestContextRuntimeState({
      databasePath: ":memory:",
      ref: { kind: "alter_ego", agentId: "agent-1", taskId: "task-oversized" },
    });
    state.setRuntimeSession({
      provider: "pi",
      sessionId: "pi-oversized-1",
      lingerMaterialized: false,
    });
    const recoverySpy = vi.fn();
    const finishSpy = vi.spyOn(state, "finishLocalRun");

    const provider: AgentProvider = {
      createSession: vi.fn(),
      resumeSession: vi.fn(),
      startRun: vi.fn(async () => {
        const run = new ControlledRun([
          { type: "message.delta", messageId: "m-1", delta: "partial..." },
          {
            type: "model.responded",
            startedAtUnixMs: 1,
            respondedAtUnixMs: 2,
            granularity: "delta",
            usage: { input: 32000, cacheRead: 0, cacheWrite: 0, output: 10 },
          },
        ]);
        queueMicrotask(() =>
          run.fail(
            new RuntimeExecutionError({
              code: "context_too_long",
              runtime_type: "pi",
            }),
          ),
        );
        return run;
      }),
      close: vi.fn(async () => undefined),
      steer: vi.fn(),
    };

    const loop = new RunLoop({
      logger: createAgentLogger({ component: "test" }),
      executionContextRef: {
        kind: "alter_ego",
        agentId: "agent-1",
        taskId: "task-oversized",
      },
      provider,
      runtimeName: "pi",
      runtimeSession: {
        provider: "pi",
        sessionId: "pi-oversized-1",
        lingerMaterialized: false,
      },
      newSession: true,
      state,
      prepareInput: (message) => message,
      onRunEvent: () => [],
      canRecoverSession: () => true,
      onSessionRecoveryRequested: recoverySpy,
    });

    const runId = state.enqueueTrustedTurn([
      testMessage("huge-prompt", "meta:agent-1:task-oversized"),
    ]);
    loop.start();
    await vi.waitFor(() => expect(finishSpy).toHaveBeenCalledTimes(1));
    await loop.drain({ cancelActive: false });

    expect(recoverySpy).not.toHaveBeenCalled();
    expect(state.getLocalRun(runId)?.status).toBe("failed");
    state.close();
  });

  it("TeamHubContextRuntimeState preserves unmaterialized Pi session identity when sessionMaterialized is asserted", async () => {
    const ref = {
      kind: "alter_ego",
      agentId: "agent-1",
      taskId: "task-1",
    } as const;
    const unmaterializedPi: TeamHubRuntimeSession = {
      expected_revision: "0",
      revision: "1",
      provider_kind: "local",
      schema_version: "2",
      session: {
        nativeSession: {
          provider: "pi",
          sessionId: "pi-first-run-1",
          lingerMaterialized: false,
        },
        executionResources: localExecutionResources,
      },
      configuration_revision: "3",
      updated_at: "2026-05-01T10:00:00.000Z",
    };
    const client = createTeamHubRuntimeStateClientFake({
      getWorkState: async () => ({
        has_queued_runs: true,
        has_pending_work: true,
      }),
      getSession: async () => ({ available: true, session: unmaterializedPi }),
      clearSession: async () => ({ cleared: true }),
    });

    const state = await createTeamHubContextRuntimeState({
      client,
      ref,
      configurationRevision: "3",
      providerKind: "local",
      nativeProviderType: "pi",
    });

    await expect(
      state.clearRuntimeSession({
        recoveryReason: "context_too_long",
        sessionMaterialized: true,
      }),
    ).resolves.toBe(true);
    expect(state.consumeClearedSession?.()).toEqual({
      providerType: "pi",
      sessionId: "pi-first-run-1",
    });
    await state.close();
  });

  it("does not treat non-tool model.responded events (e.g. discarded truncation retry into overflow) as fresh-session progress", async () => {
    const runWithModelResponses = async (outputs: number[]) => {
      const state = new TestContextRuntimeState({
        databasePath: ":memory:",
        ref: { kind: "alter_ego", agentId: "agent-1", taskId: "task-models" },
      });
      state.setRuntimeSession({
        provider: "pi",
        sessionId: "pi-models-1",
        lingerMaterialized: false,
      });
      const recoverySpy = vi.fn();
      const finishSpy = vi.spyOn(state, "finishLocalRun");
      const events: RunEvent[] = outputs.map((output, idx) => ({
        type: "model.responded",
        startedAtUnixMs: idx * 10 + 1,
        respondedAtUnixMs: idx * 10 + 2,
        granularity: "delta",
        usage: { input: 2000, cacheRead: 0, cacheWrite: 0, output },
      }));
      const provider: AgentProvider = {
        createSession: vi.fn(),
        resumeSession: vi.fn(),
        startRun: vi.fn(async () => {
          const run = new ControlledRun(events);
          queueMicrotask(() =>
            run.fail(
              new RuntimeExecutionError({
                code: "context_too_long",
                runtime_type: "pi",
              }),
            ),
          );
          return run;
        }),
        close: vi.fn(async () => undefined),
        steer: vi.fn(),
      };
      const loop = new RunLoop({
        logger: createAgentLogger({ component: "test" }),
        executionContextRef: {
          kind: "alter_ego",
          agentId: "agent-1",
          taskId: "task-models",
        },
        provider,
        runtimeName: "pi",
        runtimeSession: {
          provider: "pi",
          sessionId: "pi-models-1",
          lingerMaterialized: false,
        },
        newSession: true,
        state,
        prepareInput: (message) => message,
        onRunEvent: () => [],
        canRecoverSession: () => true,
        onSessionRecoveryRequested: recoverySpy,
      });
      const runId = state.enqueueTrustedTurn([
        testMessage("task-brief", "meta:agent-1:task-models"),
      ]);
      loop.start();
      await vi.waitFor(() =>
        expect(
          recoverySpy.mock.calls.length + finishSpy.mock.calls.length,
        ).toBeGreaterThanOrEqual(1),
      );
      await loop.drain({ cancelActive: false });
      const status = state.getLocalRun(runId)?.status;
      state.close();
      return { recovered: recoverySpy.mock.calls.length, status };
    };

    // Zero-output error responses do not count as progress.
    await expect(runWithModelResponses([0, 0])).resolves.toEqual({
      recovered: 0,
      status: "failed",
    });
    // Discarded max_output_tokens (8192) -> internal retry overflow (4978) with zero tool calls
    // must NOT trigger fresh-session recovery (H1).
    await expect(runWithModelResponses([8192, 4978])).resolves.toEqual({
      recovered: 0,
      status: "failed",
    });
  });

  it("skips recovery and finishes canceled when cancellation arrives while draining events after context_too_long", async () => {
    const state = new TestContextRuntimeState({
      databasePath: ":memory:",
      ref: {
        kind: "alter_ego",
        agentId: "agent-1",
        taskId: "task-cancel-drain",
      },
    });
    state.setRuntimeSession({
      provider: "pi",
      sessionId: "pi-cancel-drain-1",
      lingerMaterialized: false,
    });
    const recoverySpy = vi.fn();
    const clearSpy = vi.spyOn(state, "clearRuntimeSession");
    const finishSpy = vi.spyOn(state, "finishLocalRun");

    let releaseDrain!: () => void;
    const drainGate = new Promise<void>((resolve) => {
      releaseDrain = resolve;
    });
    let eventEmitted!: () => void;
    const eventReady = new Promise<void>((resolve) => {
      eventEmitted = resolve;
    });

    const provider: AgentProvider = {
      createSession: vi.fn(),
      resumeSession: vi.fn(),
      startRun: vi.fn(async () => ({
        events: {
          async *[Symbol.asyncIterator](): AsyncGenerator<RunEvent> {
            yield {
              type: "tool.called",
              callId: "c-1",
              toolName: "write",
              input: { path: "a.js" },
            };
            eventEmitted();
            await drainGate;
          },
        },
        wait: async () => {
          await eventReady;
          throw new RuntimeExecutionError({
            code: "context_too_long",
            runtime_type: "pi",
          });
        },
        cancel: () => undefined,
      })),
      close: vi.fn(async () => undefined),
      steer: vi.fn(),
    };

    const loop = new RunLoop({
      logger: createAgentLogger({ component: "test" }),
      executionContextRef: {
        kind: "alter_ego",
        agentId: "agent-1",
        taskId: "task-cancel-drain",
      },
      provider,
      runtimeName: "pi",
      runtimeSession: {
        provider: "pi",
        sessionId: "pi-cancel-drain-1",
        lingerMaterialized: false,
      },
      newSession: true,
      state,
      prepareInput: (message) => message,
      onRunEvent: () => [],
      canRecoverSession: () => true,
      onSessionRecoveryRequested: recoverySpy,
    });

    const runId = state.enqueueTrustedTurn([
      testMessage("task-brief", "meta:agent-1:task-cancel-drain"),
    ]);
    loop.start();
    await eventReady;
    // Wait a tick so wait() rejects and #failExecution blocks inside #settleRuntimeStatusEvents.
    await new Promise((resolve) => setTimeout(resolve, 10));
    await expect(loop.requestCancellation(runId)).resolves.toBe(
      "cancel_requested",
    );
    releaseDrain();
    await vi.waitFor(() => expect(finishSpy).toHaveBeenCalledTimes(1));
    await loop.drain({ cancelActive: false });

    expect(recoverySpy).not.toHaveBeenCalled();
    expect(clearSpy).not.toHaveBeenCalled();
    expect(state.getLocalRun(runId)?.status).toBe("canceled");
    state.close();
  });

  it("keeps unyielded fresh session_not_found non-recoverable while allowing yielded session_not_found to recover", async () => {
    // 1) Unyielded fresh session hitting session_not_found fails without recovering.
    const unyieldedState = new TestContextRuntimeState({
      databasePath: ":memory:",
      ref: { kind: "alter_ego", agentId: "agent-1", taskId: "task-snf" },
    });
    unyieldedState.setRuntimeSession({
      provider: "pi",
      sessionId: "pi-snf-1",
      lingerMaterialized: false,
    });
    const unyieldedRecoverySpy = vi.fn();
    const unyieldedFinishSpy = vi.spyOn(unyieldedState, "finishLocalRun");

    const unyieldedProvider: AgentProvider = {
      createSession: vi.fn(),
      resumeSession: vi.fn(),
      startRun: vi.fn(async () => {
        const run = new ControlledRun([
          {
            type: "tool.called",
            callId: "call-1",
            toolName: "read",
            input: { path: "README.md" },
          },
        ]);
        queueMicrotask(() =>
          run.fail(
            new RuntimeExecutionError({
              code: "session_not_found",
              runtime_type: "pi",
            }),
          ),
        );
        return run;
      }),
      close: vi.fn(async () => undefined),
      steer: vi.fn(),
    };

    const unyieldedLoop = new RunLoop({
      logger: createAgentLogger({ component: "test" }),
      executionContextRef: {
        kind: "alter_ego",
        agentId: "agent-1",
        taskId: "task-snf",
      },
      provider: unyieldedProvider,
      runtimeName: "pi",
      runtimeSession: {
        provider: "pi",
        sessionId: "pi-snf-1",
        lingerMaterialized: false,
      },
      newSession: true,
      state: unyieldedState,
      prepareInput: (message) => message,
      onRunEvent: () => [],
      canRecoverSession: () => true,
      onSessionRecoveryRequested: unyieldedRecoverySpy,
    });

    const unyieldedRunId = unyieldedState.enqueueTrustedTurn([
      testMessage("task-brief", "meta:agent-1:task-snf"),
    ]);
    unyieldedLoop.start();
    await vi.waitFor(() => expect(unyieldedFinishSpy).toHaveBeenCalledTimes(1));
    await unyieldedLoop.drain({ cancelActive: false });
    expect(unyieldedRecoverySpy).not.toHaveBeenCalled();
    expect(unyieldedState.getLocalRun(unyieldedRunId)?.status).toBe("failed");
    unyieldedState.close();

    // 2) Yielded fresh session hitting session_not_found on segment 2 DOES recover.
    const yieldedState = new TestContextRuntimeState({
      databasePath: ":memory:",
      ref: { kind: "alter_ego", agentId: "agent-1", taskId: "task-snf-yield" },
    });
    yieldedState.setRuntimeSession({
      provider: "pi",
      sessionId: "pi-snf-yield-1",
      lingerMaterialized: false,
    });
    const yieldedRecoverySpy = vi.fn();
    let segment = 0;
    const yieldedProvider: AgentProvider = {
      createSession: vi.fn(),
      resumeSession: vi.fn(),
      startRun: vi.fn(async () => {
        segment += 1;
        const run = new ControlledRun();
        queueMicrotask(() =>
          run.fail(
            segment === 1
              ? new ProviderRunYieldedError({
                  provider: "pi",
                  sessionId: "pi-snf-yield-1",
                  lingerMaterialized: true,
                })
              : new RuntimeExecutionError({
                  code: "session_not_found",
                  runtime_type: "pi",
                }),
          ),
        );
        return run;
      }),
      close: vi.fn(async () => undefined),
      steer: vi.fn(),
    };

    const yieldedLoop = new RunLoop({
      logger: createAgentLogger({ component: "test" }),
      executionContextRef: {
        kind: "alter_ego",
        agentId: "agent-1",
        taskId: "task-snf-yield",
      },
      provider: yieldedProvider,
      runtimeName: "pi",
      runtimeSession: {
        provider: "pi",
        sessionId: "pi-snf-yield-1",
        lingerMaterialized: false,
      },
      newSession: true,
      state: yieldedState,
      prepareInput: (message) => message,
      onRunEvent: () => [],
      canRecoverSession: () => true,
      onSessionRecoveryRequested: yieldedRecoverySpy,
    });

    const yieldedRunId = yieldedState.enqueueTrustedTurn([
      testMessage("task-brief-yield", "meta:agent-1:task-snf-yield"),
    ]);
    yieldedLoop.start();
    await vi.waitFor(() => expect(yieldedRecoverySpy).toHaveBeenCalledTimes(1));
    await yieldedLoop.drain({ cancelActive: false });
    expect(segment).toBe(2);
    expect(yieldedRecoverySpy).toHaveBeenCalledWith(
      yieldedRunId,
      "session_not_found",
      true,
      undefined,
    );
    expect(yieldedState.getLocalRun(yieldedRunId)?.status).toBe("queued");
    yieldedState.close();
  });

  it("preserves recovered steers when an intervening run executes first and keeps status provenance scoped to initial inputs", async () => {
    const state = Object.assign(
      new TestContextRuntimeState({
        databasePath: ":memory:",
        ref: { kind: "meta", agentId: "agent-1", roomId: "room-1" },
      }),
      { executionEpoch: () => "epoch-1" },
    );
    const openedStatusSources: Array<readonly string[]> = [];
    const statusPublisher: RuntimeStatusPublisher = {
      open: vi.fn(async (input) => {
        openedStatusSources.push([...input.sourceInboxIds]);
        return {
          publish: vi.fn(async () => undefined),
        };
      }),
      close: vi.fn(async () => undefined),
    };
    const starts: AgentInput[] = [];
    const provider: AgentProvider = {
      createSession: vi.fn(),
      resumeSession: vi.fn(),
      startRun: vi.fn(async (_session: RuntimeSession, input: AgentInput) => {
        starts.push(input);
        const run = new ControlledRun();
        queueMicrotask(() => run.complete("ok"));
        return run;
      }),
      close: vi.fn(async () => undefined),
      steer: vi.fn(),
    };

    const run1Id = state.enqueueTrustedTurn([
      testMessage("chat-first", "room:room-1"),
    ]);
    const run2Id = state.enqueueTrustedTurn([
      testMessage("task-second", "task:task-99"),
    ]);
    const recoveredByRun = new Map<string, readonly Message[]>([
      [run2Id, [testMessage("steer-cross-inbox", "room:room-1")]],
    ]);

    const loop = new RunLoop({
      logger: createAgentLogger({ component: "test" }),
      executionContextRef: {
        kind: "meta",
        agentId: "agent-1",
        roomId: "room-1",
      },
      provider,
      runtimeName: "pi",
      runtimeSession: {
        provider: "pi",
        sessionId: "pi-replacement-1",
        lingerMaterialized: false,
      },
      newSession: true,
      runtimeStatusPublisher: statusPublisher,
      state,
      prepareInput: (message) => message,
      onRunEvent: () => [],
      peekRecoveredSteerMessages: (runId) => recoveredByRun.get(runId),
      clearRecoveredSteerMessages: (runId) => {
        recoveredByRun.delete(runId);
      },
    });

    loop.start();
    await vi.waitFor(() => {
      expect(state.getLocalRun(run1Id)?.status).toBe("succeeded");
      expect(state.getLocalRun(run2Id)?.status).toBe("succeeded");
    });
    await loop.drain({ cancelActive: false });

    expect(starts).toHaveLength(2);
    expect(starts[0]!.text).toContain("chat-first");
    // Even though run1 materialized the replacement session first (#firstSessionRun=false),
    // run2 still receives its preserved applied steer.
    expect(starts[1]!.text).toContain("task-second");
    expect(starts[1]!.text).toContain("steer-cross-inbox");
    // OpenRuntimeStatus for run2 must still receive ONLY initial-input provenance ("task:task-99"),
    // not the cross-inbox steer's "room:room-1".
    expect(openedStatusSources[1]).toEqual(["task:task-99"]);
    state.close();
  });

  it("recomputes terminal as canceled when cancellation arrives while preStartStatusPublish is pending", async () => {
    const state = Object.assign(
      new TestContextRuntimeState({
        databasePath: ":memory:",
        ref: { kind: "alter_ego", agentId: "agent-1", taskId: "task-prestart" },
      }),
      { executionEpoch: () => "epoch-1" },
    );
    state.setRuntimeSession({
      provider: "pi",
      sessionId: "pi-prestart-1",
      lingerMaterialized: false,
    });
    const finishSpy = vi.spyOn(state, "finishLocalRun");
    let releasePreStart!: () => void;
    const preStartGate = new Promise<void>((resolve) => {
      releasePreStart = resolve;
    });
    let publishStarted!: () => void;
    const publishReady = new Promise<void>((resolve) => {
      publishStarted = resolve;
    });
    const statusPublisher: RuntimeStatusPublisher = {
      open: vi.fn(async () => ({
        publish: vi.fn(async () => {
          publishStarted();
          await preStartGate;
        }),
      })),
      close: vi.fn(async () => undefined),
    };

    const provider: AgentProvider = {
      createSession: vi.fn(),
      resumeSession: vi.fn(),
      startRun: vi.fn(
        async (
          _session: RuntimeSession,
          _input: AgentInput,
          spec: ExecutionSpec = {},
        ) => {
          spec.onPreStartStatus?.({
            type: "status.changed",
            status: "working",
            stage: "loading_local_model",
          });
          throw new RuntimeExecutionError({
            code: "context_too_long",
            runtime_type: "pi",
          });
        },
      ),
      close: vi.fn(async () => undefined),
      steer: vi.fn(),
    };

    const loop = new RunLoop({
      logger: createAgentLogger({ component: "test" }),
      executionContextRef: {
        kind: "alter_ego",
        agentId: "agent-1",
        taskId: "task-prestart",
      },
      provider,
      runtimeName: "pi",
      runtimeSession: {
        provider: "pi",
        sessionId: "pi-prestart-1",
        lingerMaterialized: false,
      },
      newSession: true,
      runtimeStatusPublisher: statusPublisher,
      state,
      prepareInput: (message) => message,
      onRunEvent: () => [],
      onSessionRecoveryRequested: vi.fn(),
    });

    const runId = state.enqueueTrustedTurn([
      testMessage("task-brief", "meta:agent-1:task-prestart"),
    ]);
    loop.start();
    await publishReady;
    await new Promise((resolve) => setTimeout(resolve, 10));
    await expect(loop.requestCancellation(runId)).resolves.toBe(
      "cancel_requested",
    );
    releasePreStart();
    await vi.waitFor(() => expect(finishSpy).toHaveBeenCalledTimes(1));
    await loop.drain({ cancelActive: false });

    expect(state.getLocalRun(runId)?.status).toBe("canceled");
    state.close();
  });

  it("retains recovered steers across unstarted start-retry / preemption requeues until provider admission succeeds", async () => {
    const state = new TestContextRuntimeState({
      databasePath: ":memory:",
      ref: { kind: "meta", agentId: "agent-1", roomId: "room-1" },
    });
    const starts: AgentInput[] = [];
    let attempt = 0;
    const provider: AgentProvider = {
      createSession: vi.fn(),
      resumeSession: vi.fn(),
      startRun: vi.fn(async (_session: RuntimeSession, input: AgentInput) => {
        attempt += 1;
        starts.push(input);
        if (attempt === 1) {
          throw new ProviderRunStartError(
            "definitely_not_started",
            "transient admission failure before provider start",
          );
        }
        const run = new ControlledRun();
        queueMicrotask(() => run.complete("ok"));
        return run;
      }),
      close: vi.fn(async () => undefined),
      steer: vi.fn(),
    };

    const runId = state.enqueueTrustedTurn([
      testMessage("task-brief", "task:task-preempt"),
    ]);
    const recoveredByRun = new Map<string, readonly Message[]>([
      [runId, [testMessage("steer-keep-me", "room:room-1")]],
    ]);

    const loop = new RunLoop({
      logger: createAgentLogger({ component: "test" }),
      executionContextRef: {
        kind: "meta",
        agentId: "agent-1",
        roomId: "room-1",
      },
      provider,
      runtimeName: "pi",
      runtimeSession: {
        provider: "pi",
        sessionId: "pi-preempt-1",
        lingerMaterialized: false,
      },
      newSession: true,
      state,
      prepareInput: (message) => message,
      onRunEvent: () => [],
      peekRecoveredSteerMessages: (id) => recoveredByRun.get(id),
      clearRecoveredSteerMessages: (id) => {
        recoveredByRun.delete(id);
      },
    });

    loop.start();
    await vi.waitFor(() =>
      expect(state.getLocalRun(runId)?.status).toBe("succeeded"),
    );
    await loop.drain({ cancelActive: false });

    expect(attempt).toBe(2);
    expect(starts[1]!.text).toContain("task-brief");
    expect(starts[1]!.text).toContain("steer-keep-me");
    expect(recoveredByRun.has(runId)).toBe(false);
    state.close();
  });
});
