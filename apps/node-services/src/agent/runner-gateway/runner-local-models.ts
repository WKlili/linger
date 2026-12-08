import type {
  CapabilityLocalModelsAccepted,
  CapabilityLocalModelsCustomFailed,
  CapabilityLocalModelsCustomSucceeded,
  CapabilityLocalModelsRefused,
  DaemonToAgentEnvelope,
  LocalModelActionRefusal,
  LocalModelCustomDownloadInput,
  LocalModelCustomProbeInput,
  LocalModelCustomProbeResult,
  LocalModelCustomSearchInput,
  LocalModelCustomSearchResult,
  LocalModelError,
  LocalModelErrorCode,
  LocalModelsSnapshot,
  RunnerLocalModels as RunnerLocalModelsFrame,
} from "@linger/wire-contracts/runner-gateway/types";
import {
  RUNNER_GATEWAY_PROTOCOL_VERSION,
  parseAgentToDaemonEnvelope,
} from "@linger/wire-contracts/runner-gateway/validator";
import { logAgentEvent } from "../observability/agent-log.js";
import {
  FIRST_LOCAL_MODELS_ENGINE_UPGRADE_COMPUTER_VERSION,
  FIRST_LOCAL_MODELS_FORCE_LOAD_COMPUTER_VERSION,
  FIRST_LOCAL_MODELS_CUSTOM_COMPUTER_VERSION,
  isComputerVersionAtLeast,
  LocalComputerCapabilityError,
  LocalComputerNotFoundError,
  LocalComputerOfflineError,
  LocalModelUnavailableError,
  normalizeLocalPiModel,
} from "./local-computer-management.js";
import { isServingConnection } from "./runner-connections.js";
import type {
  ConnectedRunner,
  RunnerGatewayContext,
  RunnerGatewayControllers,
} from "./runner-gateway-context.js";
import { RunnerGatewayProtocolError } from "./runner-operation.js";
import { RunnerSnapshotRelay } from "./runner-snapshot-relay.js";

export type LocalModelActionKind =
  | "download"
  | "cancel"
  | "load"
  | "unload"
  | "remove"
  | "refresh"
  | "upgrade_engine"
  | "smoke_test"
  | "custom_download";

/** One action on an owned Computer's model library. */
export interface LocalModelActionCommand {
  readonly tenantId: string;
  readonly ownerActorId: string;
  readonly computerId: string;
  readonly action: LocalModelActionKind;
  /** Absent only for refresh and custom_download. */
  readonly modelId?: string;
  /** Only for load. */
  readonly unloadFirst?: readonly string[];
  /** Only for load. Override the memory safety guard when allowed. */
  readonly force?: boolean;
  /** Only for upgrade_engine. Defer swap until active inference leases finish. */
  readonly deferUntilIdle?: boolean;
  /** Only for upgrade_engine. Start swap immediately after stopping active Runs. */
  readonly forceTerminate?: boolean;
  /** For load or smoke_test. */
  readonly contextTokens?: number;
  /** Only for custom_download. */
  readonly customDownload?: LocalModelCustomDownloadInput;
  readonly expiresAt: string;
  readonly signal?: AbortSignal;
}

export interface LocalModelCustomSearchCommand {
  readonly tenantId: string;
  readonly ownerActorId: string;
  readonly computerId: string;
  readonly input: LocalModelCustomSearchInput;
  readonly signal?: AbortSignal;
}

export interface LocalModelCustomProbeCommand {
  readonly tenantId: string;
  readonly ownerActorId: string;
  readonly computerId: string;
  readonly input: LocalModelCustomProbeInput;
  readonly signal?: AbortSignal;
}

export interface LocalModelCustomDownloadCommand {
  readonly tenantId: string;
  readonly ownerActorId: string;
  readonly computerId: string;
  readonly customDownload: LocalModelCustomDownloadInput;
  readonly expiresAt: string;
  readonly signal?: AbortSignal;
}

export interface LocalModelSmokeTestCommand {
  readonly tenantId: string;
  readonly ownerActorId: string;
  readonly computerId: string;
  readonly modelId: string;
  readonly contextTokens: 2048 | 4096;
  readonly expiresAt: string;
  readonly signal?: AbortSignal;
}

/** The Computer's immediate answer; progress arrives only as snapshots. */
export type LocalModelActionAck =
  | { readonly outcome: "accepted"; readonly modelId?: string }
  | { readonly outcome: "refused"; readonly refusal: LocalModelActionRefusal };

/** The Computer did not answer an action before it expired. */
export class LocalModelsActionTimeoutError extends Error {
  constructor() {
    super("Local Computer did not answer the local-models action");
    this.name = "LocalModelsActionTimeoutError";
  }
}

/** The connected Computer release predates custom local models (0.80.0). */
export class LocalModelsCustomUnsupportedError extends LocalComputerCapabilityError {
  constructor() {
    super(
      "Local Computer must be updated to 0.80.0 or later for custom local models",
    );
    this.name = "LocalModelsCustomUnsupportedError";
  }
}

/** Structured refusal or failure returned by a synchronous custom hub call. */
export class LocalModelsCustomError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly retryable = false,
  ) {
    super(message);
    this.name = "LocalModelsCustomError";
  }
}

type LocalModelsOutcome =
  | CapabilityLocalModelsAccepted
  | CapabilityLocalModelsRefused;

type LocalModelsCustomOutcome =
  | CapabilityLocalModelsCustomSucceeded
  | CapabilityLocalModelsCustomFailed;

interface ActionWaiter {
  readonly connection: ConnectedRunner;
  readonly action: LocalModelActionKind;
  readonly modelId: string | undefined;
  readonly resolve: (outcome: LocalModelsOutcome) => void;
  readonly reject: (error: unknown) => void;
}

interface CustomWaiter {
  readonly connection: ConnectedRunner;
  readonly action: "search" | "probe";
  readonly resolve: (outcome: LocalModelsCustomOutcome) => void;
  readonly reject: (error: unknown) => void;
}

const CUSTOM_HUB_RPC_TIMEOUT_MS = 45_000;
// The Computer answers once localmodels has validated the action, which can
// take a few seconds. Past the command's expiry (and never past this bound)
// the action is unconfirmed, not refused: the Computer may still run it, and
// its snapshots show the outcome.
const MAX_ACTION_ACK_WAIT_MS = 30_000;
const UNCONFIRMED_LOAD_GRACE_MS = 90_000;
const UNCONFIRMED_RESET_UNLOAD_GRACE_MS = 4 * 60_000;

const STOPPED_DOWNLOAD_ERROR_CODES = new Set<LocalModelErrorCode>([
  "DOWNLOAD_FAILED",
  "NETWORK_UNAVAILABLE",
  "DISK_INSUFFICIENT",
  "HUB_AUTH_REQUIRED",
  "HUB_FORBIDDEN",
  "HUB_UNREACHABLE",
]);

const isStoppedDownloadError = (
  code: LocalModelErrorCode | undefined,
): boolean => code !== undefined && STOPPED_DOWNLOAD_ERROR_CODES.has(code);

const localModelErrorSignature = (
  error: LocalModelError | undefined,
): string =>
  error === undefined
    ? ""
    : JSON.stringify([
        error.code,
        error.cause ?? null,
        error.path ?? null,
        error.detail ?? null,
        error.pool ?? null,
        error.need_bytes ?? null,
        error.free_bytes ?? null,
        error.shortfall_bytes ?? null,
        error.can_force ?? null,
      ]);

const notifyLoading = (onLoading: (() => void) | undefined): void => {
  if (!onLoading) return;
  try {
    onLoading();
  } catch {
    // Loading status notification must not alter model load semantics.
  }
};

/**
 * Relays a Computer's model library to TeamHub and its actions to the
 * Computer. The Computer reports each library change as a runner.local_models
 * snapshot; this keeps only the newest one per Computer in flight, so TeamHub
 * receives one Computer's snapshots one at a time and never an older one last.
 */
export const DEFAULT_LOCAL_MODEL_LOAD_WAIT_MS = 10 * 60_000;

export interface EnsureLocalModelLoadedOptions {
  readonly computerId: string;
  readonly piModel: string;
  readonly signal: AbortSignal;
  readonly waitTimeoutMs?: number;
  readonly onLoading?: () => void;
}

interface PendingLoadEntry {
  readonly connection: ConnectedRunner;
  readonly promise: Promise<boolean>;
}

interface SnapshotWaiter {
  readonly connection: ConnectedRunner;
  readonly resolve: () => void;
  readonly reject: (error: unknown) => void;
}

const raceAbortSignal = async <T>(
  promise: Promise<T>,
  signal: AbortSignal,
): Promise<T> => {
  signal.throwIfAborted();
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      reject(signal.reason);
    };
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
};

export class RunnerLocalModels {
  readonly #waiters = new Map<string, ActionWaiter>();
  readonly #snapshotWaiters = new Set<SnapshotWaiter>();
  readonly #pendingLoads = new Map<string, PendingLoadEntry>();
  readonly #disconnectedConnections = new WeakSet<ConnectedRunner>();

  readonly #snapshotRelay: RunnerSnapshotRelay<LocalModelsSnapshot>;
  readonly #customWaiters = new Map<string, CustomWaiter>();

  constructor(
    private readonly context: RunnerGatewayContext,
    private readonly owners: Pick<
      RunnerGatewayControllers,
      "connections" | "queue"
    >,
  ) {
    this.#snapshotRelay = new RunnerSnapshotRelay(
      "runner.local_models.record_failed",
      async (computerId, snapshot) => {
        await this.context.computerRegistry?.recordLocalModels(
          computerId,
          snapshot,
        );
      },
    );
  }

  receiveSnapshot(
    connection: ConnectedRunner,
    frame: RunnerLocalModelsFrame,
  ): void {
    if (frame.revision <= connection.localModelsRevision) {
      logAgentEvent("warn", "runner.local_models.stale", {
        runnerId: connection.runnerId,
        revision: frame.revision,
        currentRevision: connection.localModelsRevision,
      });
      return;
    }
    connection.localModelsRevision = frame.revision;
    connection.localModelsSnapshot = frame.local_models;
    this.owners.queue().refreshEndpoint({
      computerId: connection.runnerId,
      runtimeType: "pi",
    });
    this.#notifySnapshotWaiters(connection);
    this.#snapshotRelay.enqueue(connection.runnerId, frame.local_models);
  }

  /**
   * Sends one action and waits for the Computer's accept or refusal. Only a
   * connection that reported a library takes actions: an older Computer
   * would treat the unknown command as a protocol error.
   */
  async act(command: LocalModelActionCommand): Promise<LocalModelActionAck> {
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
    if (connection.localModelsRevision === 0) {
      throw new LocalComputerCapabilityError(
        "Local Computer has not reported a model library",
      );
    }
    if (
      command.force &&
      !isComputerVersionAtLeast(
        connection.hello.daemon_version,
        FIRST_LOCAL_MODELS_FORCE_LOAD_COMPUTER_VERSION,
      )
    ) {
      throw new LocalComputerCapabilityError(
        "Local Computer must be updated before force loading a model",
      );
    }
    if (
      (command.action === "upgrade_engine" ||
        command.deferUntilIdle ||
        command.forceTerminate) &&
      !isComputerVersionAtLeast(
        connection.hello.daemon_version,
        FIRST_LOCAL_MODELS_ENGINE_UPGRADE_COMPUTER_VERSION,
      )
    ) {
      return {
        outcome: "refused",
        refusal: {
          code: "ENGINE_UPGRADE_UNSUPPORTED",
          detail:
            "Local Computer must be updated before upgrading inference engines in place",
        },
      };
    }
    const requiresCustomSupport =
      command.action === "smoke_test" ||
      command.action === "custom_download" ||
      command.contextTokens !== undefined ||
      command.customDownload !== undefined;
    if (
      requiresCustomSupport &&
      !isComputerVersionAtLeast(
        connection.hello.daemon_version,
        FIRST_LOCAL_MODELS_CUSTOM_COMPUTER_VERSION,
      )
    ) {
      throw new LocalModelsCustomUnsupportedError();
    }
    const commandId = this.context.createId();
    const envelope = parseAgentToDaemonEnvelope({
      type: "execute",
      kind: "local_models",
      protocol_version: RUNNER_GATEWAY_PROTOCOL_VERSION,
      command_id: commandId,
      runner_id: command.computerId,
      tenant_id: command.tenantId,
      owner_actor_id: command.ownerActorId,
      connection_epoch: connection.connectionEpoch,
      expires_at: command.expiresAt,
      action: command.action,
      ...(command.modelId === undefined ? {} : { model_id: command.modelId }),
      ...(command.unloadFirst === undefined
        ? {}
        : { unload_first: [...command.unloadFirst] }),
      ...(command.force ? { force: true } : {}),
      ...(command.deferUntilIdle ? { defer_until_idle: true } : {}),
      ...(command.forceTerminate ? { force_terminate: true } : {}),
      ...(command.contextTokens === undefined
        ? {}
        : { context_tokens: command.contextTokens }),
      ...(command.customDownload === undefined
        ? {}
        : { custom_download: command.customDownload }),
    });
    const signal = command.signal;
    let onAbort: (() => void) | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const outcome = new Promise<LocalModelsOutcome>((resolve, reject) => {
      const waitMs = Math.min(
        MAX_ACTION_ACK_WAIT_MS,
        Math.max(0, Date.parse(command.expiresAt) - Date.now()),
      );
      timer = setTimeout(
        () => reject(new LocalModelsActionTimeoutError()),
        waitMs,
      );
      timer.unref();
      onAbort = () => reject(signal?.reason);
      signal?.addEventListener("abort", onAbort, { once: true });
      this.#waiters.set(commandId, {
        connection,
        action: command.action,
        modelId: command.modelId,
        resolve,
        reject,
      });
    });
    let result: LocalModelsOutcome;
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
    return result.outcome === "accepted"
      ? {
          outcome: "accepted",
          ...(command.action === "custom_download" &&
          result.model_id !== undefined
            ? { modelId: result.model_id }
            : {}),
        }
      : { outcome: "refused", refusal: result.refusal };
  }

  async searchCustom(
    command: LocalModelCustomSearchCommand,
  ): Promise<LocalModelCustomSearchResult> {
    const result = await this.#runCustomRpc({
      tenantId: command.tenantId,
      ownerActorId: command.ownerActorId,
      computerId: command.computerId,
      action: "search",
      search: command.input,
      signal: command.signal,
    });
    if (!result.search_result) {
      throw new LocalModelsCustomError(
        "TOOL_FAILED",
        "Local Computer returned no custom model search result",
        true,
      );
    }
    return result.search_result;
  }

  async probeCustom(
    command: LocalModelCustomProbeCommand,
  ): Promise<LocalModelCustomProbeResult> {
    const result = await this.#runCustomRpc({
      tenantId: command.tenantId,
      ownerActorId: command.ownerActorId,
      computerId: command.computerId,
      action: "probe",
      probe: command.input,
      signal: command.signal,
    });
    if (!result.probe_result) {
      throw new LocalModelsCustomError(
        "TOOL_FAILED",
        "Local Computer returned no custom model probe result",
        true,
      );
    }
    return result.probe_result;
  }

  async downloadCustom(
    command: LocalModelCustomDownloadCommand,
  ): Promise<LocalModelActionAck> {
    return this.act({
      tenantId: command.tenantId,
      ownerActorId: command.ownerActorId,
      computerId: command.computerId,
      action: "custom_download",
      customDownload: command.customDownload,
      expiresAt: command.expiresAt,
      signal: command.signal,
    });
  }

  async smokeTest(
    command: LocalModelSmokeTestCommand,
  ): Promise<LocalModelActionAck> {
    return this.act({
      tenantId: command.tenantId,
      ownerActorId: command.ownerActorId,
      computerId: command.computerId,
      action: "smoke_test",
      modelId: command.modelId,
      contextTokens: command.contextTokens,
      expiresAt: command.expiresAt,
      signal: command.signal,
    });
  }

  async #runCustomRpc(command: {
    readonly tenantId: string;
    readonly ownerActorId: string;
    readonly computerId: string;
    readonly action: "search" | "probe";
    readonly search?: LocalModelCustomSearchInput;
    readonly probe?: LocalModelCustomProbeInput;
    readonly signal?: AbortSignal;
  }): Promise<CapabilityLocalModelsCustomSucceeded> {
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
    if (
      !isComputerVersionAtLeast(
        connection.hello.daemon_version,
        FIRST_LOCAL_MODELS_CUSTOM_COMPUTER_VERSION,
      )
    ) {
      throw new LocalModelsCustomUnsupportedError();
    }
    if (connection.localModelsRevision === 0) {
      throw new LocalComputerCapabilityError(
        "Local Computer has not reported a model library",
      );
    }
    const commandId = this.context.createId();
    const expiresAt = new Date(
      Date.now() + CUSTOM_HUB_RPC_TIMEOUT_MS,
    ).toISOString();
    const envelope = parseAgentToDaemonEnvelope({
      type: "execute",
      kind: "local_models_custom",
      protocol_version: RUNNER_GATEWAY_PROTOCOL_VERSION,
      command_id: commandId,
      runner_id: command.computerId,
      tenant_id: command.tenantId,
      owner_actor_id: command.ownerActorId,
      connection_epoch: connection.connectionEpoch,
      expires_at: expiresAt,
      action: command.action,
      ...(command.search === undefined ? {} : { search: command.search }),
      ...(command.probe === undefined ? {} : { probe: command.probe }),
    });
    const signal = command.signal;
    let onAbort: (() => void) | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const outcome = new Promise<LocalModelsCustomOutcome>((resolve, reject) => {
      timer = setTimeout(
        () => reject(new LocalModelsActionTimeoutError()),
        CUSTOM_HUB_RPC_TIMEOUT_MS,
      );
      timer.unref();
      onAbort = () => reject(signal?.reason);
      signal?.addEventListener("abort", onAbort, { once: true });
      this.#customWaiters.set(commandId, {
        connection,
        action: command.action,
        resolve,
        reject,
      });
    });
    let result: LocalModelsCustomOutcome;
    try {
      [, result] = await Promise.all([
        this.owners.connections().sendToCurrentRunner(envelope),
        outcome,
      ]);
    } finally {
      clearTimeout(timer);
      if (onAbort) signal?.removeEventListener("abort", onAbort);
      this.#customWaiters.delete(commandId);
    }
    if (result.outcome === "failed") {
      throw new LocalModelsCustomError(
        result.error.code,
        result.error.message,
        result.error.retryable,
      );
    }
    return result;
  }

  receiveOutcome(connection: ConnectedRunner, envelope: LocalModelsOutcome) {
    if (
      envelope.connection_epoch !== connection.connectionEpoch ||
      connection.tenantOwners.get(envelope.tenant_id) !==
        envelope.owner_actor_id
    ) {
      throw new RunnerGatewayProtocolError(
        "Runner local-models outcome identity mismatch",
      );
    }
    const waiter = this.#waiters.get(envelope.command_id);
    if (!waiter) {
      // The action already expired; the Computer's next snapshot shows it.
      logAgentEvent("info", "runner.local_models.late_outcome", {
        runnerId: connection.runnerId,
        commandId: envelope.command_id,
        outcome: envelope.outcome,
      });
      return;
    }
    if (
      waiter.connection !== connection ||
      waiter.action !== envelope.action ||
      (waiter.action !== "custom_download" &&
        waiter.modelId !== envelope.model_id)
    ) {
      throw new RunnerGatewayProtocolError(
        "Runner local-models command identity mismatch",
      );
    }
    this.#waiters.delete(envelope.command_id);
    waiter.resolve(envelope);
  }

  /**
   * Ensures a library-managed Pi model is loaded before prompt tier selection.
   * Returns true only when this call initiated or waited for a load/transition.
   */
  async ensureLoaded(options: EnsureLocalModelLoadedOptions): Promise<boolean> {
    options.signal.throwIfAborted();
    const connection = this.owners
      .connections()
      .getConnection(options.computerId);
    if (!isServingConnection(connection)) {
      return false;
    }
    const snapshot = connection.localModelsSnapshot;
    if (connection.localModelsRevision === 0 || !snapshot?.available) {
      return false;
    }
    const normalizedPiModel = normalizeLocalPiModel(options.piModel);
    if (!normalizedPiModel) {
      return false;
    }
    const target = snapshot.models.find(
      (model) =>
        model.pi_model !== undefined &&
        normalizeLocalPiModel(model.pi_model) === normalizedPiModel,
    );
    if (!target) {
      return false;
    }
    if (target.state === "loaded") {
      return false;
    }
    if (
      target.state === "absent" ||
      target.state === "downloading" ||
      (target.state === "failed" && isStoppedDownloadError(target.error?.code))
    ) {
      throw new LocalModelUnavailableError(
        "pi",
        "Local model is not downloaded on this Computer",
      );
    }

    const waitTimeoutMs =
      options.waitTimeoutMs ?? DEFAULT_LOCAL_MODEL_LOAD_WAIT_MS;
    const key = `${options.computerId}\0${connection.connectionEpoch}\0${target.id}`;
    const existing = this.#pendingLoads.get(key);
    if (existing && existing.connection === connection) {
      notifyLoading(options.onLoading);
      return raceAbortSignal(existing.promise, options.signal);
    }

    notifyLoading(options.onLoading);
    const initialFailedSignature =
      target.state === "failed"
        ? localModelErrorSignature(target.error)
        : undefined;
    const needsResetUnloadBeforeLoad =
      target.state === "failed" && target.error?.code === "HEALTH_CHECK_FAILED";
    const loadPromise = this.#loadAndAwaitSnapshot(
      connection,
      target.id,
      target.state === "loading",
      waitTimeoutMs,
      initialFailedSignature,
      needsResetUnloadBeforeLoad,
    ).finally(() => {
      if (this.#pendingLoads.get(key)?.promise === loadPromise) {
        this.#pendingLoads.delete(key);
      }
    });
    loadPromise.catch(() => {});
    this.#pendingLoads.set(key, { connection, promise: loadPromise });
    return raceAbortSignal(loadPromise, options.signal);
  }

  #assertCurrentServingConnection(connection: ConnectedRunner): void {
    if (
      this.#disconnectedConnections.has(connection) ||
      !isServingConnection(connection) ||
      this.owners.connections().getConnection(connection.runnerId) !==
        connection
    ) {
      throw new LocalComputerOfflineError();
    }
  }

  async #loadAndAwaitSnapshot(
    connection: ConnectedRunner,
    modelId: string,
    initiallyLoading: boolean,
    waitTimeoutMs: number,
    initialFailedSignature: string | undefined,
    needsResetUnloadBeforeLoad: boolean,
  ): Promise<boolean> {
    const deadlineMs = Date.now() + Math.max(1, waitTimeoutMs);
    const startRevision = connection.localModelsRevision;
    let sawLoading = initiallyLoading;
    let leftInitialFailed = initialFailedSignature === undefined;
    let ackTimedOut = false;
    let unconfirmedDeadlineMs: number | undefined;

    if (!initiallyLoading) {
      const [ownerEntry] = connection.tenantOwners;
      if (!ownerEntry) {
        throw new LocalComputerNotFoundError();
      }
      const [tenantId, ownerActorId] = ownerEntry;
      const ackTimeoutMs = Math.min(
        MAX_ACTION_ACK_WAIT_MS,
        Math.max(1_000, waitTimeoutMs),
      );
      try {
        const ack = await this.act({
          tenantId,
          ownerActorId,
          computerId: connection.runnerId,
          action: "load",
          modelId,
          expiresAt: new Date(Date.now() + ackTimeoutMs).toISOString(),
        });
        this.#assertCurrentServingConnection(connection);
        if (ack.outcome === "refused") {
          const current = connection.localModelsSnapshot?.models.find(
            (model) => model.id === modelId,
          );
          if (current?.state === "loaded") {
            return true;
          }
          if (current?.state === "loading") {
            sawLoading = true;
            leftInitialFailed = true;
          } else {
            throw new LocalModelUnavailableError(
              "pi",
              ack.refusal.detail
                ? `Local model load refused (${ack.refusal.code}): ${ack.refusal.detail}`
                : `Local model load refused (${ack.refusal.code})`,
            );
          }
        }
      } catch (error) {
        this.#assertCurrentServingConnection(connection);
        if (error instanceof LocalModelsActionTimeoutError) {
          ackTimedOut = true;
          const current = connection.localModelsSnapshot?.models.find(
            (model) => model.id === modelId,
          );
          if (current?.state === "loaded") {
            return true;
          }
          if (current?.state === "loading") {
            sawLoading = true;
            leftInitialFailed = true;
          } else if (
            needsResetUnloadBeforeLoad &&
            current?.state === "failed"
          ) {
            unconfirmedDeadlineMs = Math.min(
              deadlineMs,
              Date.now() + UNCONFIRMED_RESET_UNLOAD_GRACE_MS,
            );
          } else {
            unconfirmedDeadlineMs = Math.min(
              deadlineMs,
              Date.now() + UNCONFIRMED_LOAD_GRACE_MS,
            );
          }
        } else {
          throw error;
        }
      }
      this.#assertCurrentServingConnection(connection);
    }

    for (;;) {
      this.#assertCurrentServingConnection(connection);
      const snapshot = connection.localModelsSnapshot;
      const revision = connection.localModelsRevision;
      if (snapshot?.available) {
        const current = snapshot.models.find((model) => model.id === modelId);
        if (!current) {
          throw new LocalModelUnavailableError(
            "pi",
            "Local model is no longer available on this Computer",
          );
        }
        if (current.state === "loaded") {
          return true;
        }
        if (current.state === "loading") {
          sawLoading = true;
          leftInitialFailed = true;
          unconfirmedDeadlineMs = undefined;
        } else if (
          current.state === "failed" &&
          (sawLoading ||
            leftInitialFailed ||
            (revision > startRevision &&
              localModelErrorSignature(current.error) !==
                initialFailedSignature))
        ) {
          throw new LocalModelUnavailableError(
            "pi",
            current.error?.code
              ? `Local model load failed (${current.error.code})`
              : "Local model failed to load",
          );
        } else if (
          current.state === "absent" ||
          current.state === "downloading"
        ) {
          throw new LocalModelUnavailableError(
            "pi",
            "Local model is not downloaded on this Computer",
          );
        } else if (current.state === "idle") {
          leftInitialFailed = true;
          if (sawLoading) {
            throw new LocalModelUnavailableError(
              "pi",
              current.error?.code
                ? `Local model load failed (${current.error.code})`
                : "Local model returned to standby before loading completed",
            );
          }
          if (ackTimedOut && needsResetUnloadBeforeLoad) {
            unconfirmedDeadlineMs = Math.min(
              unconfirmedDeadlineMs ?? deadlineMs,
              deadlineMs,
              Date.now() + UNCONFIRMED_LOAD_GRACE_MS,
            );
          }
        }
      }

      const activeDeadlineMs =
        sawLoading || unconfirmedDeadlineMs === undefined
          ? deadlineMs
          : Math.min(deadlineMs, unconfirmedDeadlineMs);
      const timeoutMessage =
        !sawLoading && unconfirmedDeadlineMs !== undefined
          ? "Local model load request timed out"
          : "Timed out waiting for local model to load";
      const remainingMs = activeDeadlineMs - Date.now();
      if (remainingMs <= 0) {
        throw new LocalModelUnavailableError("pi", timeoutMessage);
      }
      await this.#waitForSnapshotUpdate(
        connection,
        remainingMs,
        timeoutMessage,
      );
    }
  }

  #waitForSnapshotUpdate(
    connection: ConnectedRunner,
    timeoutMs: number,
    timeoutMessage: string,
  ): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      const waiter: SnapshotWaiter = {
        connection,
        resolve: () => {
          cleanup();
          resolve();
        },
        reject: (error) => {
          cleanup();
          reject(error);
        },
      };
      const timer = setTimeout(() => {
        waiter.reject(new LocalModelUnavailableError("pi", timeoutMessage));
      }, timeoutMs);
      timer.unref();
      const cleanup = () => {
        clearTimeout(timer);
        this.#snapshotWaiters.delete(waiter);
      };
      this.#snapshotWaiters.add(waiter);
      try {
        this.#assertCurrentServingConnection(connection);
      } catch (error) {
        waiter.reject(error);
      }
    });
  }

  #notifySnapshotWaiters(connection: ConnectedRunner): void {
    for (const waiter of [...this.#snapshotWaiters]) {
      if (waiter.connection === connection) {
        waiter.resolve();
      }
    }
  }

  receiveCustomOutcome(
    connection: ConnectedRunner,
    envelope: LocalModelsCustomOutcome,
  ) {
    if (
      envelope.connection_epoch !== connection.connectionEpoch ||
      connection.tenantOwners.get(envelope.tenant_id) !==
        envelope.owner_actor_id
    ) {
      throw new RunnerGatewayProtocolError(
        "Runner local-models custom outcome identity mismatch",
      );
    }
    const waiter = this.#customWaiters.get(envelope.command_id);
    if (!waiter) {
      logAgentEvent("info", "runner.local_models_custom.late_outcome", {
        runnerId: connection.runnerId,
        commandId: envelope.command_id,
        outcome: envelope.outcome,
      });
      return;
    }
    if (waiter.connection !== connection || waiter.action !== envelope.action) {
      throw new RunnerGatewayProtocolError(
        "Runner local-models custom command identity mismatch",
      );
    }
    this.#customWaiters.delete(envelope.command_id);
    waiter.resolve(envelope);
  }

  /** Fails every action still waiting on this connection. */
  disconnected(connection: ConnectedRunner): void {
    this.#disconnectedConnections.add(connection);
    for (const [key, pending] of this.#pendingLoads) {
      if (pending.connection === connection) {
        this.#pendingLoads.delete(key);
      }
    }
    for (const [commandId, waiter] of this.#waiters) {
      if (waiter.connection !== connection) continue;
      this.#waiters.delete(commandId);
      waiter.reject(new LocalComputerOfflineError());
    }
    for (const waiter of [...this.#snapshotWaiters]) {
      if (waiter.connection === connection) {
        waiter.reject(new LocalComputerOfflineError());
      }
    }
    for (const [commandId, waiter] of this.#customWaiters) {
      if (waiter.connection !== connection) continue;
      this.#customWaiters.delete(commandId);
      waiter.reject(new LocalComputerOfflineError());
    }
  }
}

export function isLocalModelsOutcome(
  envelope: DaemonToAgentEnvelope,
): envelope is LocalModelsOutcome {
  return envelope.type === "executed" && envelope.kind === "local_models";
}

export function isLocalModelsCustomOutcome(
  envelope: DaemonToAgentEnvelope,
): envelope is LocalModelsCustomOutcome {
  return (
    envelope.type === "executed" && envelope.kind === "local_models_custom"
  );
}
