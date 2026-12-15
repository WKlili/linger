import type { ModelLease } from "../../model-tasks.js";
import type {
  SessionCompact,
  SessionCompacted,
} from "@linger/wire-contracts/runner-gateway/types";
import {
  RUNNER_GATEWAY_PROTOCOL_VERSION,
  parseAgentToDaemonEnvelope,
} from "@linger/wire-contracts/runner-gateway/validator";
import { COMPACTION_PRIORITY } from "../../model-tasks.js";
import { LocalComputerOfflineError } from "./local-computer-management.js";
import { resolveQueueEndpoint } from "./model-queue.js";
import type {
  ConnectedRunner,
  RunnerGatewayContext,
  RunnerGatewayControllers,
} from "./runner-gateway-context.js";
import {
  RunnerGatewayError,
  RunnerGatewayProtocolError,
  type RunnerSessionCompactOptions,
  type RunnerSessionCompactOutcome,
  type RunnerSessionCompactTarget,
} from "./runner-operation.js";

/**
 * How long a sent compaction keeps its receipt registration after the caller's
 * wait signal aborts so a late `session_compact` receipt from the Daemon still
 * reports spent tokens before releasing its place.
 */
const SESSION_COMPACT_REPLY_GRACE_MS = 30_000;

interface InFlightCompaction {
  readonly runnerId: string;
  readonly connectionEpoch: number;
  readonly runtimeType: SessionCompact["runtime_type"];
  readonly executionContextKey: string;
  readonly fallbackModel?: string;
  graceTimer?: NodeJS.Timeout;
  waiter?: {
    readonly signal: AbortSignal;
    readonly onAbort: () => void;
    resolve(outcome: SessionCompacted): void;
    reject(error: unknown): void;
  };
}

export class RunnerSessionCompaction {
  // Keyed by compact id. Only the caller's signal bounds a wait: compaction
  // runs as long as the Runtime needs, while an aborted wait keeps the in-flight
  // entry under a bounded reply-grace timer so late receipts still account usage.
  readonly #inFlight = new Map<string, InFlightCompaction>();

  constructor(
    private readonly context: RunnerGatewayContext,
    private readonly owners: Pick<
      RunnerGatewayControllers,
      "connections" | "lifecycle" | "preparation" | "queue"
    >,
  ) {}

  /**
   * Asks the Daemon to compact the process it keeps parked for this Context,
   * once the model queue admits it. The Daemon never starts a process for
   * it, and it interrupts the compaction itself when the Context's next work
   * arrives, so aborting the signal only stops waiting and sends nothing.
   */
  async compactParkedSession(
    target: RunnerSessionCompactTarget,
    options: RunnerSessionCompactOptions,
  ): Promise<RunnerSessionCompactOutcome> {
    options.signal.throwIfAborted();
    const unavailable = {
      outcome: "no_process",
      reason: "computer_unavailable",
    } as const;
    if (!this.#available(target, options)) return unavailable;
    let lease: ModelLease;
    try {
      const endpoint = resolveQueueEndpoint(
        target.runnerId,
        options.runtimeType,
        options.fallbackModel,
        this.owners.preparation().runtimeModelsForComputer(target.runnerId),
      );
      lease = await this.owners.queue().acquire(
        endpoint,
        {
          priority: COMPACTION_PRIORITY,
          kind: "compaction",
          key: target.executionContextKey,
        },
        options.signal,
      );
    } catch (error) {
      if (error instanceof LocalComputerOfflineError) return unavailable;
      throw error;
    }
    let leaseOutcome = "lost";
    try {
      if (!this.#available(target, options)) {
        leaseOutcome = "not_sent";
        return unavailable;
      }
      if (options.signal.aborted) {
        leaseOutcome = "not_sent";
        options.signal.throwIfAborted();
      }
      const outcome = await this.#compact(target, options);
      leaseOutcome = outcome.outcome;
      return outcome;
    } finally {
      lease.release({ outcome: leaseOutcome });
    }
  }

  #available(
    target: RunnerSessionCompactTarget,
    options: RunnerSessionCompactOptions,
  ): boolean {
    const connections = this.owners.connections();
    return (
      connections.getConnection(target.runnerId) !== undefined &&
      connections.supportsSessionCompaction(
        target.runnerId,
        options.runtimeType,
      )
    );
  }

  async #compact(
    target: RunnerSessionCompactTarget,
    options: RunnerSessionCompactOptions,
  ): Promise<SessionCompacted> {
    const connections = this.owners.connections();
    const connection = connections.getConnection(target.runnerId)!;
    const command = parseAgentToDaemonEnvelope({
      type: "execute",
      kind: "session_compact",
      protocol_version: RUNNER_GATEWAY_PROTOCOL_VERSION,
      command_id: this.context.createId(),
      compact_id: this.context.createId(),
      runner_id: target.runnerId,
      connection_epoch: connection.connectionEpoch,
      agent_id: target.agentId,
      runtime_type: options.runtimeType,
      execution_context_key: target.executionContextKey,
      ...(options.instructions ? { instructions: options.instructions } : {}),
    });
    if (command.type !== "execute" || command.kind !== "session_compact") {
      throw new RunnerGatewayProtocolError(
        "Invalid session compaction command",
      );
    }
    const outcome = this.#wait(command, options);
    try {
      await connections.sendToCurrentRunner(command);
    } catch (error) {
      this.#finish(command.compact_id, { error });
    }
    return outcome;
  }

  /**
   * Accounts usage once per matched receipt before resolving or dropping an
   * aborted waiter; unmatched or duplicate receipts are ignored.
   */
  receiveSessionCompacted(runnerId: string, envelope: SessionCompacted): void {
    const entry = this.#inFlight.get(envelope.compact_id);
    if (entry?.runnerId !== runnerId) return;
    if (envelope.execution_context_key !== entry.executionContextKey) {
      this.#finish(envelope.compact_id, {
        error: new RunnerGatewayProtocolError(
          "Session compaction outcome identity mismatch",
        ),
      });
      return;
    }
    if (
      envelope.outcome === "compacted" ||
      envelope.usage !== undefined ||
      (envelope.usage_entries?.length ?? 0) > 0
    ) {
      try {
        const model = envelope.model?.trim() || entry.fallbackModel?.trim();
        this.context.options.onSessionCompactUsage?.({
          runtimeType: entry.runtimeType,
          outcome: envelope.outcome,
          ...(model ? { model } : {}),
          ...(envelope.usage !== undefined ? { usage: envelope.usage } : {}),
          ...(envelope.usage_entries !== undefined &&
          envelope.usage_entries.length > 0
            ? { usageEntries: envelope.usage_entries }
            : {}),
        });
      } catch {
        // Usage reporting is fire-and-forget and never alters compaction outcomes.
      }
    }
    this.#finish(envelope.compact_id, { outcome: envelope });
  }

  rejectWaitersForComputer(connection: ConnectedRunner): void {
    for (const [compactId, entry] of this.#inFlight) {
      if (
        entry.runnerId !== connection.runnerId ||
        entry.connectionEpoch !== connection.connectionEpoch
      ) {
        continue;
      }
      this.#finish(compactId, { error: new LocalComputerOfflineError() });
    }
  }

  #wait(
    command: SessionCompact,
    options: RunnerSessionCompactOptions,
  ): Promise<SessionCompacted> {
    return new Promise<SessionCompacted>((resolve, reject) => {
      const onAbort = () => {
        const entry = this.#inFlight.get(command.compact_id);
        if (!entry?.waiter) return;
        const waiter = entry.waiter;
        entry.waiter = undefined;
        entry.graceTimer = setTimeout(
          () =>
            this.#finish(command.compact_id, {
              error: new RunnerGatewayError(
                "Local Computer did not answer the session compaction",
              ),
            }),
          SESSION_COMPACT_REPLY_GRACE_MS,
        );
        entry.graceTimer.unref();
        waiter.reject(
          options.signal.reason ??
            new Error("Session compaction was abandoned"),
        );
      };
      this.#inFlight.set(command.compact_id, {
        runnerId: command.runner_id,
        connectionEpoch: command.connection_epoch,
        runtimeType: command.runtime_type,
        executionContextKey: command.execution_context_key,
        ...(options.fallbackModel !== undefined
          ? { fallbackModel: options.fallbackModel }
          : {}),
        waiter: { signal: options.signal, onAbort, resolve, reject },
      });
      options.signal.addEventListener("abort", onAbort, { once: true });
      if (options.signal.aborted) onAbort();
    });
  }

  #finish(
    compactId: string,
    result:
      | { readonly outcome: SessionCompacted }
      | { readonly error: unknown },
  ): void {
    const entry = this.#inFlight.get(compactId);
    if (!entry) return;
    this.#inFlight.delete(compactId);
    if (entry.graceTimer) clearTimeout(entry.graceTimer);
    const waiter = entry.waiter;
    if (!waiter) return;
    entry.waiter = undefined;
    waiter.signal.removeEventListener("abort", waiter.onAbort);
    if ("outcome" in result) waiter.resolve(result.outcome);
    else waiter.reject(result.error);
  }
}
