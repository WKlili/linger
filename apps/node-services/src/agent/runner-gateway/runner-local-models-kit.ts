import type {
  CapabilityLocalModelsKitAccepted,
  CapabilityLocalModelsKitRefused,
  DaemonToAgentEnvelope,
  LocalModelsKitActionRefusal,
  LocalModelsKitChannel,
  LocalModelsKitUpdateActionKind,
  LocalModelsKitUpdateStatus,
  RunnerLocalModelsKit as RunnerLocalModelsKitFrame,
} from "@linger/wire-contracts/runner-gateway/types";
import {
  RUNNER_GATEWAY_PROTOCOL_VERSION,
  parseAgentToDaemonEnvelope,
} from "@linger/wire-contracts/runner-gateway/validator";
import { logAgentEvent } from "../observability/agent-log.js";
import {
  LocalComputerCapabilityError,
  LocalComputerNotFoundError,
  LocalComputerOfflineError,
} from "./local-computer-management.js";
import { isServingConnection } from "./runner-connections.js";
import type {
  ConnectedRunner,
  RunnerGatewayContext,
  RunnerGatewayControllers,
} from "./runner-gateway-context.js";
import { RunnerGatewayProtocolError } from "./runner-operation.js";
import { RunnerSnapshotRelay } from "./runner-snapshot-relay.js";

/** One owner action on a Computer's decoupled localmodels kit updater. */
export interface LocalModelsKitActionCommand {
  readonly tenantId: string;
  readonly ownerActorId: string;
  readonly computerId: string;
  readonly action: LocalModelsKitUpdateActionKind;
  readonly forceRetry?: boolean;
  readonly channel?: LocalModelsKitChannel;
  readonly autoUpdateEnabled?: boolean;
  readonly expiresAt: string;
  readonly signal?: AbortSignal;
}

/** The Computer's immediate acknowledgement of a localmodels kit action. */
export type LocalModelsKitActionAck =
  | {
      readonly outcome: "accepted";
      readonly status?: LocalModelsKitUpdateStatus;
    }
  | {
      readonly outcome: "refused";
      readonly refusal: LocalModelsKitActionRefusal;
    };

/** One status frame forwarded to TeamHub for persistence. */
export interface LocalModelsKitStatusReport {
  readonly observedAt: string;
  readonly status: LocalModelsKitUpdateStatus;
}

/** The Computer did not answer a kit update action before it expired. */
export class LocalModelsKitActionTimeoutError extends Error {
  constructor() {
    super("Local Computer did not answer the localmodels kit update action");
    this.name = "LocalModelsKitActionTimeoutError";
  }
}

type LocalModelsKitOutcome =
  | CapabilityLocalModelsKitAccepted
  | CapabilityLocalModelsKitRefused;

interface ActionWaiter {
  readonly connection: ConnectedRunner;
  readonly action: LocalModelsKitUpdateActionKind;
  readonly resolve: (outcome: LocalModelsKitOutcome) => void;
  readonly reject: (error: unknown) => void;
}

const MAX_ACTION_ACK_WAIT_MS = 30_000;

export function isLocalModelsKitOutcome(
  envelope: DaemonToAgentEnvelope,
): envelope is LocalModelsKitOutcome {
  return envelope.type === "executed" && envelope.kind === "local_models_kit";
}

/**
 * Relays a Computer's localmodels kit update status to TeamHub and forwards
 * owner-triggered kit actions to the Computer.
 */
export class RunnerLocalModelsKit {
  readonly #waiters = new Map<string, ActionWaiter>();
  readonly #lastStatusJson = new WeakMap<ConnectedRunner, string>();
  readonly #statusRelay: RunnerSnapshotRelay<LocalModelsKitStatusReport>;

  constructor(
    private readonly context: RunnerGatewayContext,
    private readonly owners: Pick<RunnerGatewayControllers, "connections">,
  ) {
    this.#statusRelay = new RunnerSnapshotRelay(
      "runner.local_models_kit.record_failed",
      async (computerId, report) => {
        await this.context.computerRegistry?.recordLocalModelsKit?.(
          computerId,
          report,
        );
      },
    );
  }

  receiveStatus(
    connection: ConnectedRunner,
    frame: RunnerLocalModelsKitFrame,
  ): void {
    if (frame.revision <= connection.localModelsKitRevision) {
      logAgentEvent("warn", "runner.local_models_kit.stale", {
        runnerId: connection.runnerId,
        revision: frame.revision,
        currentRevision: connection.localModelsKitRevision,
      });
      return;
    }
    const isInitial = connection.localModelsKitRevision === 0;
    connection.localModelsKitRevision = frame.revision;
    connection.localModelsKitStatus = frame.status;
    const serialized = JSON.stringify(frame.status);
    if (!isInitial && this.#lastStatusJson.get(connection) === serialized) {
      return;
    }
    this.#lastStatusJson.set(connection, serialized);
    this.#statusRelay.enqueue(connection.runnerId, {
      observedAt: frame.observed_at,
      status: frame.status,
    });
  }

  /**
   * Sends one kit update action and waits for the Computer's accept or refusal.
   * Only a connection that reported runner.local_models_kit receives commands,
   * so older Daemons never get an unknown command kind.
   */
  async act(
    command: LocalModelsKitActionCommand,
  ): Promise<LocalModelsKitActionAck> {
    command.signal?.throwIfAborted();
    const connection = this.owners
      .connections()
      .getConnection(command.computerId);
    if (!isServingConnection(connection)) {
      throw new LocalComputerOfflineError();
    }
    if (
      connection.tenantOwners.get(command.tenantId) !== command.ownerActorId
    ) {
      throw new LocalComputerNotFoundError();
    }
    if (connection.localModelsKitRevision === 0) {
      throw new LocalComputerCapabilityError(
        "Local Computer does not support localmodels kit updates",
      );
    }
    if (
      command.action === "set_auto_update" &&
      connection.localModelsKitStatus?.auto_update_enabled === undefined
    ) {
      throw new LocalComputerCapabilityError(
        "Local Computer does not support automatic localmodels kit update settings",
      );
    }
    const commandId = this.context.createId();
    const envelope = parseAgentToDaemonEnvelope({
      type: "execute",
      kind: "local_models_kit",
      protocol_version: RUNNER_GATEWAY_PROTOCOL_VERSION,
      command_id: commandId,
      runner_id: command.computerId,
      tenant_id: command.tenantId,
      owner_actor_id: command.ownerActorId,
      connection_epoch: connection.connectionEpoch,
      expires_at: command.expiresAt,
      action: command.action,
      ...(command.forceRetry === undefined
        ? {}
        : { force_retry: command.forceRetry }),
      ...(command.channel === undefined ? {} : { channel: command.channel }),
      ...(command.autoUpdateEnabled === undefined
        ? {}
        : { auto_update_enabled: command.autoUpdateEnabled }),
    });
    const signal = command.signal;
    let onAbort: (() => void) | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const outcome = new Promise<LocalModelsKitOutcome>((resolve, reject) => {
      const waitMs = Math.min(
        MAX_ACTION_ACK_WAIT_MS,
        Math.max(0, Date.parse(command.expiresAt) - Date.now()),
      );
      timer = setTimeout(
        () => reject(new LocalModelsKitActionTimeoutError()),
        waitMs,
      );
      timer.unref();
      onAbort = () => reject(signal?.reason);
      signal?.addEventListener("abort", onAbort, { once: true });
      this.#waiters.set(commandId, {
        connection,
        action: command.action,
        resolve,
        reject,
      });
    });
    let result: LocalModelsKitOutcome;
    try {
      [, result] = await Promise.all([
        this.owners.connections().sendToCurrentRunner(envelope),
        outcome,
      ]);
    } finally {
      clearTimeout(timer);
      if (onAbort) signal?.removeEventListener("abort", onAbort);
      this.#waiters.delete(commandId);
    }
    if (result.outcome === "accepted") {
      // Do not overwrite monotonic-revision runner.local_models_kit state from
      // unversioned command acks; KitUpdater.OnStatus is the single status stream.
      return {
        outcome: "accepted",
        ...(result.status === undefined ? {} : { status: result.status }),
      };
    }
    return { outcome: "refused", refusal: result.refusal };
  }

  receiveOutcome(
    connection: ConnectedRunner,
    envelope: LocalModelsKitOutcome,
  ): void {
    if (
      envelope.connection_epoch !== connection.connectionEpoch ||
      connection.tenantOwners.get(envelope.tenant_id) !==
        envelope.owner_actor_id
    ) {
      throw new RunnerGatewayProtocolError(
        "Runner localmodels kit outcome identity mismatch",
      );
    }
    const waiter = this.#waiters.get(envelope.command_id);
    if (!waiter) {
      logAgentEvent("info", "runner.local_models_kit.late_outcome", {
        runnerId: connection.runnerId,
        commandId: envelope.command_id,
        outcome: envelope.outcome,
      });
      return;
    }
    if (waiter.connection !== connection || waiter.action !== envelope.action) {
      throw new RunnerGatewayProtocolError(
        "Runner localmodels kit command identity mismatch",
      );
    }
    this.#waiters.delete(envelope.command_id);
    waiter.resolve(envelope);
  }

  disconnected(connection: ConnectedRunner): void {
    for (const [commandId, waiter] of this.#waiters) {
      if (waiter.connection !== connection) continue;
      this.#waiters.delete(commandId);
      waiter.reject(new LocalComputerOfflineError());
    }
  }
}
