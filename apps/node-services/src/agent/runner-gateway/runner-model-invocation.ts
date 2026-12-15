import { isBackgroundModelCall, type ModelLease } from "../../model-tasks.js";
import { modelInvokeInputIncludesCached } from "../../usage-totals.js";
import type {
  ModelInvoke,
  ModelInvokeDelta,
  ModelInvoked,
} from "@linger/wire-contracts/runner-gateway/types";
import {
  RUNNER_GATEWAY_PROTOCOL_VERSION,
  parseAgentToDaemonEnvelope,
  RUNNER_GATEWAY_FRAME_LIMITS,
} from "@linger/wire-contracts/runner-gateway/validator";
import {
  LocalComputerOfflineError,
  normalizeLocalPiModel,
} from "./local-computer-management.js";
import type { ModelSignal } from "./adaptive-limit.js";
import {
  resolveQueueEndpoint,
  sameModelEndpoint,
  type ModelEndpoint,
  type ModelWork,
} from "./model-queue.js";
import type {
  ConnectedRunner,
  RunnerGatewayContext,
  RunnerGatewayControllers,
} from "./runner-gateway-context.js";
import {
  RunnerGatewayError,
  RunnerGatewayProtocolError,
} from "./runner-operation.js";

/** Instructions plus input, in UTF-8 bytes; leaves room in the 4 MiB frame. */
export const MODEL_INVOKE_MAX_PROMPT_BYTES = 3 * 1024 * 1024;

/**
 * How long a sent call keeps its place past its own timeout when no executed
 * model_invoke reply arrives, so a lost reply cannot hold a place forever.
 */
const MODEL_INVOKE_REPLY_GRACE_MS = 30_000;

/**
 * Extra wait grace granted to interactive Pi calls that may wake and JIT-load
 * a standby local model before running inference.
 */
export const MODEL_INVOKE_LOCAL_LOAD_GRACE_MS = 120_000;

export interface RunnerModelInvokeRequest {
  readonly tenantId: string;
  readonly ownerActorId: string;
  /** The owner's Agent on this Computer; the Daemon refuses it when locally stopped. */
  readonly agentId: string;
  readonly runtimeType: ModelInvoke["runtime_type"];
  readonly model?: ModelInvoke["model"];
  readonly mode: ModelInvoke["mode"];
  readonly reasoningEffort: ModelInvoke["reasoning_effort"];
  readonly instructions?: string;
  readonly input: string;
  readonly outputSchema?: ModelInvoke["output_schema"];
  readonly workspaceFiles?: ModelInvoke["workspace_files"];
  readonly sessionKey?: ModelInvoke["session_key"];
  readonly expectedSessionInstanceId?: ModelInvoke["expected_session_instance_id"];
  readonly timeoutMs: number;
  readonly maxOutputChars?: ModelInvoke["max_output_chars"];
  readonly callLease?: ModelLease;
  readonly queue: ModelWork & {
    /** A one-shot call's priority is its kind's and never changes. */
    readonly priority: number;
    /** The Run Operation an approval reviews. While that Operation holds its
     * place on the same endpoint, the approval runs in it: the Run waits for
     * the verdict, so queuing behind it would never end. */
    readonly runOperationId?: string;
  };
  /** Aborting stops waiting, including in the queue; the Daemon is not told. */
  readonly signal: AbortSignal;
  /** Optional streaming callback invoked as raw text deltas arrive from the Daemon. */
  readonly onDelta?: (delta: string) => void;
}

export type RunnerModelInvokeOutcome = Omit<
  ModelInvoked,
  "type" | "kind" | "command_id" | "runner_id" | "invoke_id"
>;

/**
 * The Computer is connected but cannot run this call: the Runtime is not
 * ready there. Signing the Runtime in fixes it.
 */
export class RunnerModelInvokeUnavailableError extends RunnerGatewayError {
  constructor(message: string) {
    super(message);
    this.name = "RunnerModelInvokeUnavailableError";
  }
}

/**
 * A background call swapped out for interactive work. The Computer stopped it
 * and freed its place; the same attempt runs again once admitted.
 */
export class RunnerModelInvokeYieldedError extends RunnerGatewayError {
  constructor() {
    super("The model invocation yielded its place to interactive work");
    this.name = "RunnerModelInvokeYieldedError";
  }
}

interface InFlightCall {
  readonly runnerId: string;
  readonly connectionEpoch: number;
  readonly runtimeType: ModelInvoke["runtime_type"];
  readonly agentId: string;
  readonly startedAtUnixMs: number;
  readonly kind: string;
  readonly endpoint: ModelEndpoint;
  readonly requestedModel?: string;
  readonly batchKey?: string;
  readonly priority: number;
  /** Background work nobody waits on, which may be swapped out. */
  readonly yieldable: boolean;
  readonly lease: Pick<ModelLease, "release">;
  readonly timer: NodeJS.Timeout;
  /** Whether the execute command has finished sending to the current Runner. */
  sent: boolean;
  /** Cancel was requested while execute was still in-flight on the transport. */
  cancelPending: boolean;
  /** A cancel to swap it out was sent; its reply frees the place. */
  yielding: boolean;
  waiter?: {
    readonly signal: AbortSignal;
    readonly onAbort: () => void;
    readonly onDelta?: (delta: string) => void;
    resolve(outcome: RunnerModelInvokeOutcome): void;
    reject(error: unknown): void;
  };
}

export class RunnerModelInvocation {
  // Keyed by invoke id. A call keeps its place until its reply, a disconnect
  // or the reply grace ends, even after its caller stopped waiting.
  readonly #inFlight = new Map<string, InFlightCall>();

  constructor(
    private readonly context: RunnerGatewayContext,
    private readonly owners: Pick<
      RunnerGatewayControllers,
      "connections" | "operations" | "preparation" | "queue" | "systemTelemetry"
    >,
  ) {}

  /**
   * Runs one model call on the Computer's Runtime once the model queue
   * admits it, independently of the Operation capacity.
   */
  async invokeModel(
    computerId: string,
    request: RunnerModelInvokeRequest,
  ): Promise<RunnerModelInvokeOutcome> {
    request.signal.throwIfAborted();
    const promptBytes =
      Buffer.byteLength(request.instructions ?? "", "utf8") +
      Buffer.byteLength(request.input, "utf8");
    if (promptBytes > MODEL_INVOKE_MAX_PROMPT_BYTES) {
      throw new RangeError("Model invocation prompt exceeds 3 MiB");
    }
    this.#assertAvailable(computerId, request.runtimeType);
    if (request.expectedSessionInstanceId !== undefined) {
      const connections = this.owners.connections();
      const initialConnection = connections.getConnection(computerId);
      if (
        initialConnection &&
        !connections.supportsModelInvokeDelta(
          computerId,
          initialConnection.connectionEpoch,
        )
      ) {
        return {
          outcome: "failed",
          duration_ms: 0,
          reason: "Resident model session is no longer active",
          session_mismatch: true,
        };
      }
    }
    const endpoint = resolveQueueEndpoint(
      computerId,
      request.runtimeType,
      request.model,
      this.owners.preparation().runtimeModelsForComputer(computerId),
    );
    const { queue } = request;
    const batchKey = isBackgroundModelCall(queue.kind)
      ? (queue.batchKey ??
        `${queue.kind}|${request.model ?? ""}|${request.reasoningEffort}`)
      : undefined;
    const queueWork: ModelWork = {
      ...queue,
      batchKey,
      ...(request.sessionKey
        ? {
            affinity: JSON.stringify([
              "invoke",
              request.tenantId,
              request.agentId,
              request.sessionKey,
            ]),
          }
        : {}),
    };
    const borrowed =
      request.callLease?.borrow() ??
      (queue.kind === "approval"
        ? this.owners
            .operations()
            .borrowModelPlace(queue.runOperationId, endpoint)
        : undefined);
    const lease =
      borrowed ??
      (await this.owners.queue().acquire(endpoint, queueWork, request.signal));
    let sent = false;
    try {
      request.signal.throwIfAborted();
      const connections = this.owners.connections();
      const connection = connections.getConnection(computerId);
      this.#assertAvailable(computerId, request.runtimeType);
      if (!connection) throw new LocalComputerOfflineError();
      const supportsDeltaFields = connections.supportsModelInvokeDelta(
        computerId,
        connection.connectionEpoch,
      );
      if (
        request.expectedSessionInstanceId !== undefined &&
        !supportsDeltaFields
      ) {
        return {
          outcome: "failed",
          duration_ms: 0,
          reason: "Resident model session is no longer active",
          session_mismatch: true,
        };
      }
      const wakeLocalModel = !isBackgroundModelCall(request.queue.kind);
      const command = this.#command(
        computerId,
        connection.connectionEpoch,
        request,
        wakeLocalModel,
      );
      const outcome = this.#wait(
        command,
        request,
        endpoint,
        lease,
        wakeLocalModel,
        batchKey,
      );
      outcome.catch(() => undefined);
      sent = true;
      try {
        await connections.sendToCurrentRunner(command);
        const call = this.#inFlight.get(command.invoke_id);
        if (call) {
          call.sent = true;
          if (call.cancelPending) {
            call.cancelPending = false;
            this.#sendCancel(command.invoke_id, call);
          }
        }
      } catch {
        this.#finish(command.invoke_id, {
          error: new LocalComputerOfflineError(),
        });
      }
      return await outcome;
    } finally {
      if (!sent) lease.release({ outcome: "not_sent" });
    }
  }

  /** Advisory: streamed text delta for an in-flight model invocation. */
  receiveModelInvokeDelta(runnerId: string, envelope: ModelInvokeDelta): void {
    const call = this.#inFlight.get(envelope.invoke_id);
    if (call?.runnerId !== runnerId || !call.waiter?.onDelta) return;
    if (!envelope.delta) return;
    try {
      call.waiter.onDelta(envelope.delta);
    } catch {
      // Delta observers are advisory and never disrupt the invocation lifecycle.
    }
  }

  /** Advisory: a reply nobody waits for only frees its place. */
  receiveModelInvoked(runnerId: string, envelope: ModelInvoked): void {
    const call = this.#inFlight.get(envelope.invoke_id);
    if (call?.runnerId !== runnerId) return;
    const {
      type: _type,
      kind: _kind,
      command_id: _commandId,
      runner_id: _runnerId,
      invoke_id: _invokeId,
      ...outcome
    } = envelope;
    const model = envelope.model?.trim() || call.requestedModel?.trim();
    this.owners
      .systemTelemetry()
      .requestBuffer()
      .recordModelInvoke({
        computerId: call.runnerId,
        invokeId: envelope.invoke_id,
        kind: call.kind,
        runtimeType: call.runtimeType,
        agentId: call.agentId,
        ...(model ? { model } : {}),
        startedAtUnixMs: call.startedAtUnixMs,
        durationMs: envelope.duration_ms,
        outcome: envelope.outcome,
        ...(envelope.usage ? { usage: envelope.usage } : {}),
      });
    if (envelope.usage) {
      try {
        this.context.options.onModelInvokeUsage?.({
          kind: call.kind,
          runtimeType: call.runtimeType,
          ...(model ? { model } : {}),
          outcome: envelope.outcome,
          usage: envelope.usage,
        });
      } catch {
        // Usage reporting is fire-and-forget and never alters invocation outcomes.
      }
    }
    this.#finish(envelope.invoke_id, { outcome });
  }

  /**
   * Swaps out up to count lowest-priority background calls below priority on
   * endpoint: the Computer stops them, and their replies free places for the
   * waiting work. Returns how many calls on endpoint are now yielding.
   */
  yieldCall(endpoint: ModelEndpoint, priority: number, count = 1): number {
    const calls = [...this.#inFlight].filter(([, call]) =>
      sameModelEndpoint(call.endpoint, endpoint),
    );
    const alreadyYielding = calls.filter(([, call]) => call.yielding).length;
    if (alreadyYielding >= count) return alreadyYielding;
    const connections = this.owners.connections();
    const candidates = calls
      .filter(
        ([, call]) =>
          !call.yielding &&
          call.yieldable &&
          call.priority > priority &&
          connections.supportsModelInvokeCancel(
            call.runnerId,
            call.connectionEpoch,
          ),
      )
      .sort(([, a], [, b]) => b.priority - a.priority)
      .slice(0, count - alreadyYielding);
    for (const [invokeId, call] of candidates) {
      call.yielding = true;
      if (call.sent) {
        this.#sendCancel(invokeId, call);
      } else {
        call.cancelPending = true;
      }
    }
    return alreadyYielding + candidates.length;
  }

  rejectWaitersForComputer(connection: ConnectedRunner): void {
    for (const [invokeId, call] of this.#inFlight) {
      if (
        call.runnerId !== connection.runnerId ||
        call.connectionEpoch !== connection.connectionEpoch
      ) {
        continue;
      }
      this.#finish(invokeId, { error: new LocalComputerOfflineError() });
    }
  }

  #assertAvailable(
    computerId: string,
    runtimeType: RunnerModelInvokeRequest["runtimeType"],
  ): void {
    const connections = this.owners.connections();
    if (!connections.isLocalComputerExecutionReady(computerId)) {
      throw new LocalComputerOfflineError();
    }
    if (!connections.supportsModelInvoke(computerId, runtimeType)) {
      throw new RunnerModelInvokeUnavailableError(
        runtimeType === "pi"
          ? "Pi is not ready for background model calls. Update the Local Computer and check that Pi is ready."
          : runtimeType === "antigravity"
            ? "Antigravity is not ready for background model calls. Update the Local Computer and check that Antigravity is ready."
            : `Local Computer Runtime ${runtimeType} is not ready`,
      );
    }
  }

  #command(
    computerId: string,
    connectionEpoch: number,
    request: RunnerModelInvokeRequest,
    wakeLocalModel: boolean,
  ): ModelInvoke {
    const connections = this.owners.connections();
    const includeModel =
      request.model !== undefined &&
      connections.supportsModelInvokeModel(computerId, connectionEpoch);
    const includeWakeLocalModel = connections.supportsModelInvokeWakeLocalModel(
      computerId,
      connectionEpoch,
    );
    const supportsDeltaFields = connections.supportsModelInvokeDelta(
      computerId,
      connectionEpoch,
    );
    const includeStreamDeltas =
      request.onDelta !== undefined && supportsDeltaFields;
    const includeExpectedSessionInstance =
      request.expectedSessionInstanceId !== undefined && supportsDeltaFields;
    const reasoningEffort =
      request.reasoningEffort === "none" &&
      !connections.supportsModelInvokeNoneEffort(computerId, connectionEpoch)
        ? "low"
        : request.reasoningEffort;
    const command = parseAgentToDaemonEnvelope({
      type: "execute",
      kind: "model_invoke",
      protocol_version: RUNNER_GATEWAY_PROTOCOL_VERSION,
      command_id: this.context.createId(),
      invoke_id: this.context.createId(),
      runner_id: computerId,
      connection_epoch: connectionEpoch,
      tenant_id: request.tenantId,
      owner_actor_id: request.ownerActorId,
      agent_id: request.agentId,
      runtime_type: request.runtimeType,
      ...(includeModel ? { model: request.model } : {}),
      mode: request.mode,
      reasoning_effort: reasoningEffort,
      ...(request.instructions ? { instructions: request.instructions } : {}),
      input: request.input,
      ...(request.outputSchema ? { output_schema: request.outputSchema } : {}),
      ...(request.workspaceFiles
        ? { workspace_files: request.workspaceFiles }
        : {}),
      ...(request.sessionKey ? { session_key: request.sessionKey } : {}),
      ...(includeExpectedSessionInstance
        ? { expected_session_instance_id: request.expectedSessionInstanceId }
        : {}),
      ...(includeWakeLocalModel ? { wake_local_model: wakeLocalModel } : {}),
      ...(includeStreamDeltas ? { stream_deltas: true } : {}),
      timeout_ms: request.timeoutMs,
      ...(request.maxOutputChars === undefined
        ? {}
        : { max_output_chars: request.maxOutputChars }),
    });
    if (command.type !== "execute" || command.kind !== "model_invoke") {
      throw new RunnerGatewayProtocolError("Invalid model invocation command");
    }
    // The Daemon drops the connection on a frame over its read limit.
    if (
      Buffer.byteLength(JSON.stringify(command), "utf8") >
      RUNNER_GATEWAY_FRAME_LIMITS.maxBytes
    ) {
      throw new RangeError("Model invocation exceeds the Runner frame limit");
    }
    return command;
  }

  #needsLocalModelLoadGrace(
    computerId: string,
    request: RunnerModelInvokeRequest,
    wakeLocalModel: boolean,
  ): boolean {
    if (!wakeLocalModel || request.runtimeType !== "pi") return false;
    const snapshot = this.owners
      .connections()
      .getConnection(computerId)?.localModelsSnapshot;
    if (!snapshot?.available) return false;
    const normalized = request.model
      ? normalizeLocalPiModel(request.model)
      : "";
    if (normalized) {
      if (normalized === "localmodels/localmodels-agent") {
        return (
          snapshot.models.some((model) => Boolean(model.pi_model)) &&
          !snapshot.models.some((model) => model.state === "loaded")
        );
      }
      const target = snapshot.models.find(
        (model) =>
          model.pi_model !== undefined &&
          normalizeLocalPiModel(model.pi_model) === normalized,
      );
      return target !== undefined && target.state !== "loaded";
    }
    return (
      snapshot.models.some((model) => Boolean(model.pi_model)) &&
      !snapshot.models.some((model) => model.state === "loaded")
    );
  }

  #wait(
    command: ModelInvoke,
    request: RunnerModelInvokeRequest,
    endpoint: ModelEndpoint,
    lease: Pick<ModelLease, "release">,
    wakeLocalModel: boolean,
    batchKey?: string,
  ): Promise<RunnerModelInvokeOutcome> {
    return new Promise<RunnerModelInvokeOutcome>((resolve, reject) => {
      const { signal } = request;
      const loadGraceMs = this.#needsLocalModelLoadGrace(
        command.runner_id,
        request,
        wakeLocalModel,
      )
        ? MODEL_INVOKE_LOCAL_LOAD_GRACE_MS
        : 0;
      const timer = setTimeout(
        () =>
          this.#finish(command.invoke_id, {
            error: new RunnerGatewayError(
              "Local Computer did not answer the model invocation",
            ),
          }),
        command.timeout_ms + MODEL_INVOKE_REPLY_GRACE_MS + loadGraceMs,
      );
      timer.unref();
      const onAbort = () => {
        const call = this.#inFlight.get(command.invoke_id);
        if (!call?.waiter) return;
        call.waiter = undefined;
        reject(signal.reason ?? new Error("Model invocation was abandoned"));
        // Stop abandoned interactive calls (such as barged-in voice_live turns)
        // on the Computer so they free the model queue immediately instead of
        // blocking the replacement turn.
        if (
          !call.yieldable &&
          !call.yielding &&
          this.owners
            .connections()
            .supportsModelInvokeCancel(call.runnerId, call.connectionEpoch)
        ) {
          call.yielding = true;
          if (call.sent) {
            this.#sendCancel(command.invoke_id, call);
          } else {
            call.cancelPending = true;
          }
        }
      };
      const { kind, priority } = request.queue;
      const requestedModel = command.model ?? request.model;
      this.#inFlight.set(command.invoke_id, {
        runnerId: command.runner_id,
        connectionEpoch: command.connection_epoch,
        runtimeType: command.runtime_type,
        agentId: command.agent_id,
        startedAtUnixMs: (this.context.options.now ?? Date.now)(),
        endpoint,
        kind,
        ...(requestedModel !== undefined ? { requestedModel } : {}),
        ...(batchKey !== undefined ? { batchKey } : {}),
        priority,
        yieldable: isBackgroundModelCall(kind),
        lease,
        timer,
        sent: false,
        cancelPending: false,
        yielding: false,
        waiter: {
          signal,
          onAbort,
          ...(request.onDelta ? { onDelta: request.onDelta } : {}),
          resolve,
          reject,
        },
      });
      signal.addEventListener("abort", onAbort, { once: true });
      if (signal.aborted) onAbort();
      // Interactive work may have queued while this call was being admitted.
      this.owners.queue().recheckInteractiveWait(endpoint);
    });
  }

  #finish(
    invokeId: string,
    result:
      | { readonly outcome: RunnerModelInvokeOutcome }
      | { readonly error: unknown },
  ): void {
    const call = this.#inFlight.get(invokeId);
    if (!call) return;
    this.#inFlight.delete(invokeId);
    clearTimeout(call.timer);
    // Each Runtime reply supplies a latency sample, including a borrowed approval.
    const signal =
      "outcome" in result
        ? modelSignal(result.outcome, call.runtimeType, call.batchKey)
        : undefined;
    if (signal)
      this.owners.queue().observe(call.endpoint, signal, {
        deferDrain: call.yieldable,
      });
    call.lease.release(
      "outcome" in result
        ? {
            outcome: result.outcome.outcome,
            ...(result.outcome.usage ? { usage: result.outcome.usage } : {}),
          }
        : { outcome: "lost" },
    );
    const waiter = call.waiter;
    if (!waiter) return;
    waiter.signal.removeEventListener("abort", waiter.onAbort);
    // A call that finished before its cancel arrived keeps its answer.
    if (
      call.yielding &&
      "outcome" in result &&
      result.outcome.outcome === "canceled"
    )
      waiter.reject(new RunnerModelInvokeYieldedError());
    else if ("outcome" in result) waiter.resolve(result.outcome);
    else waiter.reject(result.error);
  }

  #sendCancel(invokeId: string, call: InFlightCall): void {
    const cancelCommand = parseAgentToDaemonEnvelope({
      type: "cancel",
      target: "model_invoke",
      protocol_version: RUNNER_GATEWAY_PROTOCOL_VERSION,
      command_id: this.context.createId(),
      invoke_id: invokeId,
      runner_id: call.runnerId,
      connection_epoch: call.connectionEpoch,
      reason: "scheduler_yield",
    });
    // A lost connection stops every call on it and rejects its waiters.
    this.owners
      .connections()
      .sendToCurrentRunner(cancelCommand)
      .catch(() => undefined);
  }
}

/** Prompt tokens cost far less than generated ones, on a local model about
 * this many times less. */
const OUTPUT_TOKEN_WEIGHT = 10;

export function modelSignal(
  outcome: RunnerModelInvokeOutcome,
  runtimeType?: ModelInvoke["runtime_type"],
  batchKey?: string,
): ModelSignal | undefined {
  // Rate limits and timeouts reflect endpoint overload; other failures say
  // nothing about its load.
  if (outcome.outcome === "rate_limited")
    return { type: "overload", reason: "rate_limit" };
  if (outcome.outcome === "timed_out")
    return { type: "overload", reason: "transient" };
  if (
    (outcome.outcome !== "completed" && outcome.outcome !== "output_limited") ||
    !outcome.usage
  )
    return undefined;
  const { input_tokens, cached_input_tokens, output_tokens } = outcome.usage;
  // Total-input payloads include cached reads/writes, while legacy Claude and Pi
  // payloads without input_includes_cached already report uncached input_tokens.
  const includesCached = runtimeType
    ? modelInvokeInputIncludesCached(runtimeType, outcome.usage)
    : outcome.usage.input_includes_cached !== false;
  const uncachedPrompt = includesCached
    ? Math.max(input_tokens - cached_input_tokens, 0)
    : Math.max(input_tokens, 0);
  return {
    type: "latency",
    source: "call",
    latencyMs: outcome.duration_ms,
    endedMsAgo: 0,
    workTokens: uncachedPrompt + OUTPUT_TOKEN_WEIGHT * output_tokens,
    ...(batchKey
      ? {
          batchKey,
          inputTokens: uncachedPrompt,
          outputTokens: output_tokens,
        }
      : {}),
  };
}
