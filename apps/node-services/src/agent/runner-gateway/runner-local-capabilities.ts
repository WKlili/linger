import type {
  ByokModelList,
  ByokTestResult,
  CapabilityDownloadSourceFailed,
  CapabilityDownloadSourceSucceeded,
  CapabilityBrowserConnected,
  CapabilityBrowserFailed,
  CapabilityComputerPermissionFailed,
  CapabilityComputerPermissionSucceeded,
  CapabilityLocalModelsCloseAppsFailed,
  CapabilityLocalModelsCloseAppsSucceeded,
  CapabilityModelSourceFailed,
  CapabilityModelSourceSucceeded,
  CapabilityRuntimeSetupFailed,
  CapabilityRuntimeSetupSucceeded,
  CapabilitySkillsScanned,
  DaemonToAgentEnvelope,
  DownloadSourceState,
  LocalModelsCloseAppsResult,
  ModelSourceStatus,
} from "@linger/wire-contracts/runner-gateway/types";
import {
  RUNNER_GATEWAY_PROTOCOL_VERSION,
  parseAgentToDaemonEnvelope,
} from "@linger/wire-contracts/runner-gateway/validator";
import {
  FIRST_BROWSER_PAIRING_COMPUTER_VERSION,
  FIRST_BYOK_CONCURRENCY_COMPUTER_VERSION,
  FIRST_BYOK_ENDPOINT_COMPUTER_VERSION,
  FIRST_DOWNLOAD_SOURCE_COMPUTER_VERSION,
  FIRST_LOCAL_MODELS_CLOSE_APPS_COMPUTER_VERSION,
  FIRST_MODEL_SOURCE_COMPUTER_VERSION,
  FIRST_RUNTIME_SETUP_COMPUTER_VERSION,
  isComputerVersionAtLeast,
  LocalBrowserConnectionError,
  LocalComputerCapabilityError,
  LocalComputerNotFoundError,
  LocalComputerOfflineError,
  LocalComputerPermissionError,
  LocalDownloadSourceError,
  LocalModelsCloseAppsError,
  LocalModelSourceError,
  LocalRuntimeSetupError,
  LocalSkillOperationError,
  type LocalBrowserConnectionCommand,
  type LocalBrowserConnectionStatus,
  type LocalComputerPermissionCommand,
  type LocalComputerPermissionStatus,
  type LocalDownloadSourceCommand,
  type LocalModelsCloseAppsCommand,
  type LocalModelSourceCommand,
  type LocalRuntimeSetupCommand,
  type LocalRuntimeSetupStatus,
  type LocalSkillScanCommand,
  type LocalSkillScanResult,
} from "./local-computer-management.js";
import { isServingConnection } from "./runner-connections.js";
import type {
  ConnectedRunner,
  LocalSkillOutcome,
  RunnerGatewayContext,
  RunnerGatewayControllers,
} from "./runner-gateway-context.js";
import { RunnerGatewayProtocolError } from "./runner-operation.js";

export class RunnerLocalCapabilities {
  readonly #localSkillWaiters = new Map<
    string,
    Set<{
      readonly connection: ConnectedRunner;
      resolve(outcome: LocalSkillOutcome): void;
      reject(error: unknown): void;
    }>
  >();

  readonly #browserWaiters = new Map<
    string,
    {
      readonly connection: ConnectedRunner;
      readonly tenantId: string;
      readonly ownerActorId: string;
      readonly action: LocalBrowserConnectionCommand["action"];
      readonly resolve: (
        outcome: CapabilityBrowserConnected | CapabilityBrowserFailed,
      ) => void;
      readonly reject: (error: unknown) => void;
    }
  >();

  readonly #permissionWaiters = new Map<
    string,
    {
      readonly connection: ConnectedRunner;
      readonly tenantId: string;
      readonly ownerActorId: string;
      readonly action: LocalComputerPermissionCommand["action"];
      readonly resolve: (
        outcome:
          | CapabilityComputerPermissionSucceeded
          | CapabilityComputerPermissionFailed,
      ) => void;
      readonly reject: (error: unknown) => void;
    }
  >();

  readonly #downloadSourceWaiters = new Map<
    string,
    {
      readonly connection: ConnectedRunner;
      readonly tenantId: string;
      readonly ownerActorId: string;
      readonly action: LocalDownloadSourceCommand["action"];
      readonly resolve: (
        outcome:
          | CapabilityDownloadSourceSucceeded
          | CapabilityDownloadSourceFailed,
      ) => void;
      readonly reject: (error: unknown) => void;
    }
  >();

  readonly #modelSourceWaiters = new Map<
    string,
    {
      readonly connection: ConnectedRunner;
      readonly tenantId: string;
      readonly ownerActorId: string;
      readonly action: LocalModelSourceCommand["action"];
      readonly resolve: (
        outcome: CapabilityModelSourceSucceeded | CapabilityModelSourceFailed,
      ) => void;
      readonly reject: (error: unknown) => void;
    }
  >();

  readonly #runtimeSetupWaiters = new Map<
    string,
    {
      readonly connection: ConnectedRunner;
      readonly tenantId: string;
      readonly ownerActorId: string;
      readonly runtime: LocalRuntimeSetupCommand["runtime"];
      readonly action: LocalRuntimeSetupCommand["action"];
      readonly resolve: (
        outcome: CapabilityRuntimeSetupSucceeded | CapabilityRuntimeSetupFailed,
      ) => void;
      readonly reject: (error: unknown) => void;
    }
  >();

  readonly #closeAppsWaiters = new Map<
    string,
    {
      readonly connection: ConnectedRunner;
      readonly tenantId: string;
      readonly ownerActorId: string;
      readonly resolve: (
        outcome:
          | CapabilityLocalModelsCloseAppsSucceeded
          | CapabilityLocalModelsCloseAppsFailed,
      ) => void;
      readonly reject: (error: unknown) => void;
    }
  >();

  constructor(
    private readonly context: RunnerGatewayContext,
    private readonly owners: Pick<RunnerGatewayControllers, "connections">,
  ) {}

  /**
   * Sends one browser connection command and waits for its outcome. The
   * extension token travels only inside the envelope; it is never logged,
   * stored, or echoed back.
   */
  async connectLocalBrowser(
    command: LocalBrowserConnectionCommand,
  ): Promise<LocalBrowserConnectionStatus> {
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
    if (!connection.capabilities.has("browser_connection")) {
      throw new LocalComputerCapabilityError(
        "Local Computer must be upgraded to connect the user's browser",
      );
    }
    if (
      (command.action === "start_pairing" ||
        command.action === "cancel_pairing") &&
      !isComputerVersionAtLeast(
        connection.hello.daemon_version,
        FIRST_BROWSER_PAIRING_COMPUTER_VERSION,
      )
    ) {
      throw new LocalComputerCapabilityError(
        "Local Computer must be upgraded to pair the Linger Chrome extension",
      );
    }
    if (
      (command.action === "configure") !==
      (command.extensionToken !== undefined)
    ) {
      throw new LocalBrowserConnectionError(
        "BROWSER_CONNECTION_INVALID",
        "Only configure carries an extension token",
        false,
      );
    }
    const commandId = this.context.createId();
    const envelope = parseAgentToDaemonEnvelope({
      type: "execute",
      kind: "browser_connect",
      protocol_version: RUNNER_GATEWAY_PROTOCOL_VERSION,
      command_id: commandId,
      runner_id: command.computerId,
      tenant_id: command.tenantId,
      owner_actor_id: command.ownerActorId,
      connection_epoch: connection.connectionEpoch,
      expires_at: new Date(
        Date.now() + BROWSER_CONNECTION_TIMEOUT_MS,
      ).toISOString(),
      action: command.action,
      ...(command.profile ? { profile: command.profile } : {}),
      ...(command.extensionToken !== undefined
        ? { extension_token: command.extensionToken }
        : {}),
    });
    const signal = command.signal;
    let onAbort: (() => void) | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const outcome = new Promise<
      CapabilityBrowserConnected | CapabilityBrowserFailed
    >((resolve, reject) => {
      timer = setTimeout(() => {
        reject(
          new LocalBrowserConnectionError(
            "BROWSER_CONNECTION_TIMEOUT",
            "Local Computer did not answer the browser connection command",
            true,
          ),
        );
      }, BROWSER_CONNECTION_TIMEOUT_MS);
      timer.unref();
      onAbort = () => reject(signal?.reason);
      signal?.addEventListener("abort", onAbort, { once: true });
      this.#browserWaiters.set(commandId, {
        connection,
        tenantId: command.tenantId,
        ownerActorId: command.ownerActorId,
        action: command.action,
        resolve,
        reject,
      });
    });
    let result: CapabilityBrowserConnected | CapabilityBrowserFailed;
    try {
      [, result] = await Promise.all([
        this.owners.connections().sendToCurrentRunner(envelope),
        outcome,
      ]);
    } finally {
      clearTimeout(timer);
      if (onAbort) signal?.removeEventListener("abort", onAbort);
      this.#browserWaiters.delete(commandId);
    }
    if (result.outcome === "failed") {
      throw new LocalBrowserConnectionError(
        result.error.code,
        result.error.message,
        result.error.retryable,
      );
    }
    return result.status;
  }

  /** Sends one macOS permission command and waits for the resulting status. */
  async computerPermissions(
    command: LocalComputerPermissionCommand,
  ): Promise<LocalComputerPermissionStatus> {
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
    if (!connection.capabilities.has("computer_permissions")) {
      throw new LocalComputerCapabilityError(
        "Local Computer must be upgraded to manage macOS permissions",
      );
    }
    if (
      (command.action === "status") !== (command.subject === undefined) ||
      (command.action === "prompt" || command.action === "open_settings") !==
        (command.permission !== undefined)
    ) {
      throw new LocalComputerPermissionError(
        "COMPUTER_PERMISSION_INVALID",
        "Only prompt and open_settings name a permission, and only status omits the subject",
        false,
      );
    }
    const commandId = this.context.createId();
    const envelope = parseAgentToDaemonEnvelope({
      type: "execute",
      kind: "computer_permission",
      protocol_version: RUNNER_GATEWAY_PROTOCOL_VERSION,
      command_id: commandId,
      runner_id: command.computerId,
      tenant_id: command.tenantId,
      owner_actor_id: command.ownerActorId,
      connection_epoch: connection.connectionEpoch,
      expires_at: new Date(
        Date.now() + COMPUTER_PERMISSION_TIMEOUT_MS,
      ).toISOString(),
      action: command.action,
      ...(command.subject ? { subject: command.subject } : {}),
      ...(command.permission ? { permission: command.permission } : {}),
    });
    const signal = command.signal;
    let onAbort: (() => void) | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const outcome = new Promise<
      CapabilityComputerPermissionSucceeded | CapabilityComputerPermissionFailed
    >((resolve, reject) => {
      timer = setTimeout(() => {
        reject(
          new LocalComputerPermissionError(
            "COMPUTER_PERMISSION_TIMEOUT",
            "Local Computer did not answer the permission command",
            true,
          ),
        );
      }, COMPUTER_PERMISSION_TIMEOUT_MS);
      timer.unref();
      onAbort = () => reject(signal?.reason);
      signal?.addEventListener("abort", onAbort, { once: true });
      this.#permissionWaiters.set(commandId, {
        connection,
        tenantId: command.tenantId,
        ownerActorId: command.ownerActorId,
        action: command.action,
        resolve,
        reject,
      });
    });
    let result:
      | CapabilityComputerPermissionSucceeded
      | CapabilityComputerPermissionFailed;
    try {
      [, result] = await Promise.all([
        this.owners.connections().sendToCurrentRunner(envelope),
        outcome,
      ]);
    } finally {
      clearTimeout(timer);
      if (onAbort) signal?.removeEventListener("abort", onAbort);
      this.#permissionWaiters.delete(commandId);
    }
    if (result.outcome === "failed") {
      throw new LocalComputerPermissionError(
        result.error.code,
        result.error.message,
        result.error.retryable,
      );
    }
    return result.status;
  }

  /**
   * Sends one model-source status, test, models, or apply command to the Computer.
   * API keys stay strictly inside the transient envelope and are never logged,
   * stored, or echoed back.
   */
  async modelSource(command: LocalModelSourceCommand): Promise<{
    readonly status?: ModelSourceStatus;
    readonly testResult?: ByokTestResult;
    readonly modelList?: ByokModelList;
  }> {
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
        FIRST_MODEL_SOURCE_COMPUTER_VERSION,
      )
    ) {
      throw new LocalComputerCapabilityError(
        "Local Computer must be upgraded to switch model sources",
      );
    }
    if (
      command.byok &&
      !isComputerVersionAtLeast(
        connection.hello.daemon_version,
        FIRST_BYOK_ENDPOINT_COMPUTER_VERSION,
      )
    ) {
      throw new LocalComputerCapabilityError(
        "Local Computer must be upgraded to use a BYOK endpoint",
      );
    }
    if (
      command.byok?.concurrency !== undefined &&
      !isComputerVersionAtLeast(
        connection.hello.daemon_version,
        FIRST_BYOK_CONCURRENCY_COMPUTER_VERSION,
      )
    ) {
      throw new LocalComputerCapabilityError(
        "Local Computer must be upgraded to configure BYOK concurrency",
      );
    }
    if (
      command.runtime === "antigravity" &&
      !isComputerVersionAtLeast(
        connection.hello.daemon_version,
        FIRST_RUNTIME_SETUP_COMPUTER_VERSION,
      )
    ) {
      throw new LocalComputerCapabilityError(
        "Local Computer must be upgraded to use Antigravity as a model source",
      );
    }
    const timeoutMs =
      command.action === "apply"
        ? MODEL_SOURCE_APPLY_TIMEOUT_MS
        : MODEL_SOURCE_STATUS_TIMEOUT_MS;
    const commandId = this.context.createId();
    const envelope = parseAgentToDaemonEnvelope({
      type: "execute",
      kind: "model_source",
      protocol_version: RUNNER_GATEWAY_PROTOCOL_VERSION,
      command_id: commandId,
      runner_id: command.computerId,
      tenant_id: command.tenantId,
      owner_actor_id: command.ownerActorId,
      connection_epoch: connection.connectionEpoch,
      expires_at: new Date(Date.now() + timeoutMs).toISOString(),
      action: command.action,
      ...(command.mode ? { mode: command.mode } : {}),
      ...(command.runtime ? { runtime: command.runtime } : {}),
      ...(command.localModelId ? { local_model_id: command.localModelId } : {}),
      ...(command.byok ? { byok: command.byok } : {}),
    });
    const signal = command.signal;
    let onAbort: (() => void) | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const outcome = new Promise<
      CapabilityModelSourceSucceeded | CapabilityModelSourceFailed
    >((resolve, reject) => {
      timer = setTimeout(() => {
        reject(
          new LocalModelSourceError(
            "MODEL_SOURCE_TIMEOUT",
            "Local Computer did not answer the model source command",
            true,
          ),
        );
      }, timeoutMs);
      timer.unref();
      onAbort = () => reject(signal?.reason);
      signal?.addEventListener("abort", onAbort, { once: true });
      this.#modelSourceWaiters.set(commandId, {
        connection,
        tenantId: command.tenantId,
        ownerActorId: command.ownerActorId,
        action: command.action,
        resolve,
        reject,
      });
    });
    let result: CapabilityModelSourceSucceeded | CapabilityModelSourceFailed;
    try {
      [, result] = await Promise.all([
        this.owners.connections().sendToCurrentRunner(envelope),
        outcome,
      ]);
    } finally {
      clearTimeout(timer);
      if (onAbort) signal?.removeEventListener("abort", onAbort);
      this.#modelSourceWaiters.delete(commandId);
    }
    if (result.outcome === "failed") {
      throw new LocalModelSourceError(
        result.error.code,
        result.error.message,
        result.error.retryable,
      );
    }
    return {
      ...(result.status ? { status: result.status } : {}),
      ...(result.test_result ? { testResult: result.test_result } : {}),
      ...(result.model_list ? { modelList: result.model_list } : {}),
    };
  }

  async downloadSource(
    command: LocalDownloadSourceCommand,
  ): Promise<DownloadSourceState> {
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
        FIRST_DOWNLOAD_SOURCE_COMPUTER_VERSION,
      )
    ) {
      throw new LocalComputerCapabilityError(
        "Local Computer must be upgraded to change its download source",
      );
    }
    const timeoutMs = 15_000;
    const commandId = this.context.createId();
    const envelope = parseAgentToDaemonEnvelope({
      type: "execute",
      kind: "download_source",
      protocol_version: RUNNER_GATEWAY_PROTOCOL_VERSION,
      command_id: commandId,
      runner_id: command.computerId,
      tenant_id: command.tenantId,
      owner_actor_id: command.ownerActorId,
      connection_epoch: connection.connectionEpoch,
      expires_at: new Date(Date.now() + timeoutMs).toISOString(),
      action: command.action,
      ...(command.preference ? { preference: command.preference } : {}),
    });
    const signal = command.signal;
    let onAbort: (() => void) | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const outcome = new Promise<
      CapabilityDownloadSourceSucceeded | CapabilityDownloadSourceFailed
    >((resolve, reject) => {
      timer = setTimeout(() => {
        reject(
          new LocalDownloadSourceError(
            "DOWNLOAD_SOURCE_TIMEOUT",
            "Local Computer did not answer the download source command",
            true,
          ),
        );
      }, timeoutMs);
      timer.unref();
      onAbort = () => reject(signal?.reason);
      signal?.addEventListener("abort", onAbort, { once: true });
      this.#downloadSourceWaiters.set(commandId, {
        connection,
        tenantId: command.tenantId,
        ownerActorId: command.ownerActorId,
        action: command.action,
        resolve,
        reject,
      });
    });
    let result:
      | CapabilityDownloadSourceSucceeded
      | CapabilityDownloadSourceFailed;
    try {
      [, result] = await Promise.all([
        this.owners.connections().sendToCurrentRunner(envelope),
        outcome,
      ]);
    } finally {
      clearTimeout(timer);
      if (onAbort) signal?.removeEventListener("abort", onAbort);
      this.#downloadSourceWaiters.delete(commandId);
    }
    if (result.outcome === "failed") {
      throw new LocalDownloadSourceError(
        result.error.code,
        result.error.message,
        result.error.retryable,
      );
    }
    return result.download_source;
  }

  /** Sends one managed runtime setup command (status, install, login, submit_code, cancel). */
  async runtimeSetup(
    command: LocalRuntimeSetupCommand,
  ): Promise<LocalRuntimeSetupStatus> {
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
        FIRST_RUNTIME_SETUP_COMPUTER_VERSION,
      )
    ) {
      throw new LocalComputerCapabilityError(
        "Local Computer must be upgraded to run one-click runtime setup",
      );
    }
    const commandId = this.context.createId();
    const envelope = parseAgentToDaemonEnvelope({
      type: "execute",
      kind: "runtime_setup",
      protocol_version: RUNNER_GATEWAY_PROTOCOL_VERSION,
      command_id: commandId,
      runner_id: command.computerId,
      tenant_id: command.tenantId,
      owner_actor_id: command.ownerActorId,
      connection_epoch: connection.connectionEpoch,
      expires_at: new Date(Date.now() + RUNTIME_SETUP_TIMEOUT_MS).toISOString(),
      runtime: command.runtime,
      action: command.action,
      ...(command.method ? { method: command.method } : {}),
      ...(command.code ? { code: command.code } : {}),
    });
    const signal = command.signal;
    let onAbort: (() => void) | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const outcome = new Promise<
      CapabilityRuntimeSetupSucceeded | CapabilityRuntimeSetupFailed
    >((resolve, reject) => {
      timer = setTimeout(() => {
        reject(
          new LocalRuntimeSetupError(
            "RUNTIME_SETUP_TIMEOUT",
            "Local Computer did not answer the runtime setup command",
            true,
          ),
        );
      }, RUNTIME_SETUP_TIMEOUT_MS);
      timer.unref();
      onAbort = () => reject(signal?.reason);
      signal?.addEventListener("abort", onAbort, { once: true });
      this.#runtimeSetupWaiters.set(commandId, {
        connection,
        tenantId: command.tenantId,
        ownerActorId: command.ownerActorId,
        runtime: command.runtime,
        action: command.action,
        resolve,
        reject,
      });
    });
    let result: CapabilityRuntimeSetupSucceeded | CapabilityRuntimeSetupFailed;
    try {
      [, result] = await Promise.all([
        this.owners.connections().sendToCurrentRunner(envelope),
        outcome,
      ]);
    } finally {
      clearTimeout(timer);
      if (onAbort) signal?.removeEventListener("abort", onAbort);
      this.#runtimeSetupWaiters.delete(commandId);
    }
    if (result.outcome === "failed") {
      throw new LocalRuntimeSetupError(
        result.error.code,
        result.error.message,
        result.error.retryable,
      );
    }
    return result.status;
  }

  /** Sends one synchronous close-apps command to free host memory for local models. */
  async closeLocalModelsApps(
    command: LocalModelsCloseAppsCommand,
  ): Promise<LocalModelsCloseAppsResult> {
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
      throw new LocalModelsCloseAppsError(
        "LOCAL_MODEL_ACTION_FORBIDDEN",
        "Only the Computer owner can close apps.",
        false,
      );
    }
    if (
      !isComputerVersionAtLeast(
        connection.hello.daemon_version,
        FIRST_LOCAL_MODELS_CLOSE_APPS_COMPUTER_VERSION,
      )
    ) {
      throw new LocalModelsCloseAppsError(
        "CLOSE_APPS_UNSUPPORTED",
        "Local Computer must be upgraded to close apps from Linger",
        false,
      );
    }
    const commandId = this.context.createId();
    const envelope = parseAgentToDaemonEnvelope({
      type: "execute",
      kind: "local_models_close_apps",
      protocol_version: RUNNER_GATEWAY_PROTOCOL_VERSION,
      command_id: commandId,
      runner_id: command.computerId,
      tenant_id: command.tenantId,
      owner_actor_id: command.ownerActorId,
      connection_epoch: connection.connectionEpoch,
      expires_at: new Date(
        Date.now() + LOCAL_MODELS_CLOSE_APPS_TIMEOUT_MS,
      ).toISOString(),
      snapshot_id: command.snapshotId,
      app_ids: [...command.appIds],
      mode: command.mode,
    });
    const signal = command.signal;
    let onAbort: (() => void) | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const outcome = new Promise<
      | CapabilityLocalModelsCloseAppsSucceeded
      | CapabilityLocalModelsCloseAppsFailed
    >((resolve, reject) => {
      timer = setTimeout(() => {
        reject(
          new LocalModelsCloseAppsError(
            "LOCAL_MODELS_CLOSE_APPS_TIMEOUT",
            "Local Computer did not answer the close-apps command in time",
            true,
          ),
        );
      }, LOCAL_MODELS_CLOSE_APPS_TIMEOUT_MS);
      timer.unref();
      onAbort = () => reject(signal?.reason);
      signal?.addEventListener("abort", onAbort, { once: true });
      this.#closeAppsWaiters.set(commandId, {
        connection,
        tenantId: command.tenantId,
        ownerActorId: command.ownerActorId,
        resolve,
        reject,
      });
    });
    let result:
      | CapabilityLocalModelsCloseAppsSucceeded
      | CapabilityLocalModelsCloseAppsFailed;
    try {
      [, result] = await Promise.all([
        this.owners.connections().sendToCurrentRunner(envelope),
        outcome,
      ]);
    } finally {
      clearTimeout(timer);
      if (onAbort) signal?.removeEventListener("abort", onAbort);
      this.#closeAppsWaiters.delete(commandId);
    }
    if (result.outcome === "failed") {
      throw new LocalModelsCloseAppsError(
        result.error.code,
        result.error.message,
        result.error.retryable,
      );
    }
    return result.close_apps;
  }

  /** Fails every browser, permission, model-source, download-source, runtime-setup, close-apps, and local-skill command waiting on this connection. */
  rejectConnectionWaiters(connection: ConnectedRunner): void {
    for (const [commandId, waiter] of this.#browserWaiters) {
      if (waiter.connection !== connection) continue;
      this.#browserWaiters.delete(commandId);
      waiter.reject(new LocalComputerOfflineError());
    }
    for (const [commandId, waiter] of this.#permissionWaiters) {
      if (waiter.connection !== connection) continue;
      this.#permissionWaiters.delete(commandId);
      waiter.reject(new LocalComputerOfflineError());
    }
    for (const [commandId, waiter] of this.#modelSourceWaiters) {
      if (waiter.connection !== connection) continue;
      this.#modelSourceWaiters.delete(commandId);
      waiter.reject(new LocalComputerOfflineError());
    }
    for (const [commandId, waiter] of this.#downloadSourceWaiters) {
      if (waiter.connection !== connection) continue;
      this.#downloadSourceWaiters.delete(commandId);
      waiter.reject(new LocalComputerOfflineError());
    }
    for (const [commandId, waiter] of this.#runtimeSetupWaiters) {
      if (waiter.connection !== connection) continue;
      this.#runtimeSetupWaiters.delete(commandId);
      waiter.reject(new LocalComputerOfflineError());
    }
    for (const [commandId, waiter] of this.#closeAppsWaiters) {
      if (waiter.connection !== connection) continue;
      this.#closeAppsWaiters.delete(commandId);
      waiter.reject(new LocalComputerOfflineError());
    }
    for (const [commandId, waiters] of this.#localSkillWaiters) {
      for (const waiter of [...waiters]) {
        if (waiter.connection !== connection) continue;
        waiter.reject(new LocalComputerOfflineError());
      }
      if (waiters.size === 0) this.#localSkillWaiters.delete(commandId);
    }
  }

  async scanLocalSkills(
    command: LocalSkillScanCommand,
  ): Promise<LocalSkillScanResult> {
    command.signal?.throwIfAborted();
    const connection = this.#requireLocalSkillConnection(command);
    if (!connection.hello.runtimes.includes(command.runtimeType)) {
      throw new LocalComputerCapabilityError(
        `Local Computer does not support Runtime "${command.runtimeType}"`,
      );
    }
    const envelope = parseAgentToDaemonEnvelope({
      type: "execute",
      kind: "skills_scan",
      protocol_version: RUNNER_GATEWAY_PROTOCOL_VERSION,
      command_id: command.commandId,
      runner_id: command.computerId,
      tenant_id: command.tenantId,
      owner_actor_id: command.ownerActorId,
      connection_epoch: connection.connectionEpoch,
      expires_at: command.expiresAt,
      scan_id: command.scanId,
      runtime_type: command.runtimeType,
    });
    if (envelope.type !== "execute" || envelope.kind !== "skills_scan") {
      throw new RunnerGatewayProtocolError("Invalid Local Skill scan command");
    }
    const outcome = this.#waitForLocalSkillOutcome(
      command.commandId,
      connection,
      command.expiresAt,
      command.signal,
    );
    await this.owners
      .connections()
      .sendToCurrentRunner(envelope)
      .catch(() => undefined);
    const result = requireLocalSkillScan(await outcome);
    return {
      scanId: result.scan_id,
      computerId: result.runner_id,
      runtimeType: result.runtime_type,
      expiresAt: result.expires_at,
      items: result.items.map((item) => ({
        candidateRef: item.candidate_ref,
        ...(item.native_source
          ? {
              nativeSource: item.native_source,
              nativeEnabled: item.native_enabled,
            }
          : {}),
        name: item.name,
        description: item.description,
        packageSha256: item.package_sha256,
        fileCount: item.file_count,
        sizeBytes: item.size_bytes,
        normalizations: [...item.normalizations],
        riskFlags: [...item.risk_flags],
        importability: item.importability,
        ...(item.error_code ? { errorCode: item.error_code } : {}),
        ...(item.error_detail ? { errorDetail: item.error_detail } : {}),
        ...(item.manifest_excerpt
          ? { manifestExcerpt: item.manifest_excerpt }
          : {}),
      })),
    };
  }

  receiveLocalSkillOutcome(outcome: LocalSkillOutcome): void {
    const waiters = this.#localSkillWaiters.get(outcome.command_id);
    if (!waiters) return;
    this.#localSkillWaiters.delete(outcome.command_id);
    for (const waiter of waiters) waiter.resolve(outcome);
  }

  #waitForLocalSkillOutcome(
    commandId: string,
    connection: ConnectedRunner,
    expiresAt: string,
    signal?: AbortSignal,
  ): Promise<LocalSkillOutcome> {
    return new Promise<LocalSkillOutcome>((resolve, reject) => {
      const waiters = this.#localSkillWaiters.get(commandId) ?? new Set();
      const finish = (
        result:
          | { readonly outcome: LocalSkillOutcome }
          | { readonly error: unknown },
      ) => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        waiters.delete(waiter);
        if (waiters.size === 0) this.#localSkillWaiters.delete(commandId);
        if ("outcome" in result) resolve(result.outcome);
        else reject(result.error);
      };
      const waiter = {
        connection,
        resolve: (outcome: LocalSkillOutcome) => finish({ outcome }),
        reject: (error: unknown) => finish({ error }),
      };
      const onAbort = () => finish({ error: signal?.reason });
      const timeoutMs = Math.min(
        2_147_483_647,
        Math.max(0, Date.parse(expiresAt) - Date.now()),
      );
      const timer = setTimeout(
        () =>
          finish({
            error: new LocalSkillOperationError(
              "LOCAL_SKILL_COMMAND_EXPIRED",
              "Local Skill command expired",
              false,
            ),
          }),
        timeoutMs,
      );
      timer.unref();
      waiters.add(waiter);
      this.#localSkillWaiters.set(commandId, waiters);
      signal?.addEventListener("abort", onAbort, { once: true });
      if (signal?.aborted) onAbort();
    });
  }

  #requireLocalSkillConnection(command: {
    readonly computerId: string;
    readonly tenantId: string;
    readonly ownerActorId: string;
  }): ConnectedRunner {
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
    return connection;
  }

  receiveBrowserOutcome(
    connection: ConnectedRunner,
    envelope: CapabilityBrowserConnected | CapabilityBrowserFailed,
  ): void {
    if (
      envelope.connection_epoch !== connection.connectionEpoch ||
      connection.tenantOwners.get(envelope.tenant_id) !==
        envelope.owner_actor_id
    ) {
      throw new RunnerGatewayProtocolError(
        "Runner browser connection outcome identity mismatch",
      );
    }
    const waiter = this.#browserWaiters.get(envelope.command_id);
    if (!waiter) return;
    if (
      waiter.connection !== connection ||
      waiter.tenantId !== envelope.tenant_id ||
      waiter.ownerActorId !== envelope.owner_actor_id ||
      waiter.action !== envelope.action
    ) {
      throw new RunnerGatewayProtocolError(
        "Runner browser connection command identity mismatch",
      );
    }
    this.#browserWaiters.delete(envelope.command_id);
    waiter.resolve(envelope);
    return;
  }

  receivePermissionOutcome(
    connection: ConnectedRunner,
    envelope:
      | CapabilityComputerPermissionSucceeded
      | CapabilityComputerPermissionFailed,
  ): void {
    if (
      envelope.connection_epoch !== connection.connectionEpoch ||
      connection.tenantOwners.get(envelope.tenant_id) !==
        envelope.owner_actor_id
    ) {
      throw new RunnerGatewayProtocolError(
        "Runner computer permission outcome identity mismatch",
      );
    }
    const waiter = this.#permissionWaiters.get(envelope.command_id);
    if (!waiter) return;
    if (
      waiter.connection !== connection ||
      waiter.tenantId !== envelope.tenant_id ||
      waiter.ownerActorId !== envelope.owner_actor_id ||
      waiter.action !== envelope.action
    ) {
      throw new RunnerGatewayProtocolError(
        "Runner computer permission command identity mismatch",
      );
    }
    this.#permissionWaiters.delete(envelope.command_id);
    waiter.resolve(envelope);
  }

  receiveModelSourceOutcome(
    connection: ConnectedRunner,
    envelope: CapabilityModelSourceSucceeded | CapabilityModelSourceFailed,
  ): void {
    if (
      envelope.connection_epoch !== connection.connectionEpoch ||
      connection.tenantOwners.get(envelope.tenant_id) !==
        envelope.owner_actor_id
    ) {
      throw new RunnerGatewayProtocolError(
        "Runner model source outcome identity mismatch",
      );
    }
    const waiter = this.#modelSourceWaiters.get(envelope.command_id);
    if (!waiter) return;
    if (
      waiter.connection !== connection ||
      waiter.tenantId !== envelope.tenant_id ||
      waiter.ownerActorId !== envelope.owner_actor_id ||
      waiter.action !== envelope.action
    ) {
      throw new RunnerGatewayProtocolError(
        "Runner model source command identity mismatch",
      );
    }
    this.#modelSourceWaiters.delete(envelope.command_id);
    waiter.resolve(envelope);
  }

  receiveDownloadSourceOutcome(
    connection: ConnectedRunner,
    envelope:
      | CapabilityDownloadSourceSucceeded
      | CapabilityDownloadSourceFailed,
  ): void {
    if (
      envelope.connection_epoch !== connection.connectionEpoch ||
      connection.tenantOwners.get(envelope.tenant_id) !==
        envelope.owner_actor_id
    ) {
      throw new RunnerGatewayProtocolError(
        "Runner download source outcome identity mismatch",
      );
    }
    const waiter = this.#downloadSourceWaiters.get(envelope.command_id);
    if (!waiter) return;
    if (
      waiter.connection !== connection ||
      waiter.tenantId !== envelope.tenant_id ||
      waiter.ownerActorId !== envelope.owner_actor_id ||
      waiter.action !== envelope.action
    ) {
      throw new RunnerGatewayProtocolError(
        "Runner download source command identity mismatch",
      );
    }
    this.#downloadSourceWaiters.delete(envelope.command_id);
    waiter.resolve(envelope);
  }

  receiveRuntimeSetupOutcome(
    connection: ConnectedRunner,
    envelope: CapabilityRuntimeSetupSucceeded | CapabilityRuntimeSetupFailed,
  ): void {
    if (
      envelope.connection_epoch !== connection.connectionEpoch ||
      connection.tenantOwners.get(envelope.tenant_id) !==
        envelope.owner_actor_id
    ) {
      throw new RunnerGatewayProtocolError(
        "Runner runtime setup outcome identity mismatch",
      );
    }
    const waiter = this.#runtimeSetupWaiters.get(envelope.command_id);
    if (!waiter) return;
    if (
      waiter.connection !== connection ||
      waiter.tenantId !== envelope.tenant_id ||
      waiter.ownerActorId !== envelope.owner_actor_id ||
      waiter.runtime !== envelope.runtime ||
      waiter.action !== envelope.action
    ) {
      throw new RunnerGatewayProtocolError(
        "Runner runtime setup command identity mismatch",
      );
    }
    this.#runtimeSetupWaiters.delete(envelope.command_id);
    waiter.resolve(envelope);
  }

  receiveLocalModelsCloseAppsOutcome(
    connection: ConnectedRunner,
    envelope:
      | CapabilityLocalModelsCloseAppsSucceeded
      | CapabilityLocalModelsCloseAppsFailed,
  ): void {
    if (
      envelope.connection_epoch !== connection.connectionEpoch ||
      connection.tenantOwners.get(envelope.tenant_id) !==
        envelope.owner_actor_id
    ) {
      throw new RunnerGatewayProtocolError(
        "Runner local models close-apps outcome identity mismatch",
      );
    }
    const waiter = this.#closeAppsWaiters.get(envelope.command_id);
    if (!waiter) return;
    if (
      waiter.connection !== connection ||
      waiter.tenantId !== envelope.tenant_id ||
      waiter.ownerActorId !== envelope.owner_actor_id
    ) {
      throw new RunnerGatewayProtocolError(
        "Runner local models close-apps command identity mismatch",
      );
    }
    this.#closeAppsWaiters.delete(envelope.command_id);
    waiter.resolve(envelope);
  }
}

export const isLocalSkillOutcome = (
  envelope: DaemonToAgentEnvelope,
): envelope is LocalSkillOutcome =>
  envelope.type === "executed" && envelope.kind === "skills_scan";

// The Computer verifies a configure by connecting through the extension.
const BROWSER_CONNECTION_TIMEOUT_MS = 60_000;
// A prompt can hold the Computer briefly while macOS shows its dialog; the
// Computer itself gives Desktop 10 s per step.
const COMPUTER_PERMISSION_TIMEOUT_MS = 30_000;
const MODEL_SOURCE_STATUS_TIMEOUT_MS = 45_000;
const MODEL_SOURCE_APPLY_TIMEOUT_MS = 180_000;
const RUNTIME_SETUP_TIMEOUT_MS = 35_000;
const LOCAL_MODELS_CLOSE_APPS_TIMEOUT_MS = 30_000;

const requireLocalSkillScan = (
  outcome: LocalSkillOutcome,
): CapabilitySkillsScanned => {
  if (outcome.outcome === "failed") {
    throw new LocalSkillOperationError(
      outcome.error.code,
      outcome.error.message,
      outcome.error.retryable,
    );
  }
  return outcome;
};
