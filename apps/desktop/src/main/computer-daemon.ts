import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  createWriteStream,
  mkdirSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { createInterface } from "node:readline";
import { finished } from "node:stream";

import {
  ENV_LOCALMODELS_UPDATE_CHANNEL,
  resolveConfiguredKitChannel,
  type KitChannel,
} from "@linger/local-installation/localmodels-active";
import {
  localModelsConfig,
  localmodelsToolFromEnvironment,
  type LocalmodelsComputerTool,
} from "@linger/local-installation/localmodels-computer";
import { mergeCaseInsensitiveEnv } from "@linger/local-installation/service-proxy";

import type { RuntimeState } from "../shared/api.js";
import type {
  ComputerCredential,
  CredentialStore,
} from "./computer-credential.js";
import type { DesktopConfig } from "./config.js";
import {
  applyDevLocalmodelsEnvironment,
  ensureDevLocalmodelsDirectories,
} from "./dev-localmodels.js";
import type { Module, ModuleContext } from "./modules.js";
import {
  SYSTEM_PERMISSION_IDS,
  type SystemPermissions,
} from "./system-permissions.js";
import { openDaemonProxy } from "./system-proxy.js";

// The child process seam; tests use a fake child.
export interface DaemonChild {
  // reason is the last line the daemon wrote to stderr, which names why a
  // daemon that failed to start exited.
  onExit(listener: (code: number | null, reason?: string) => void): void;
  // One line the daemon wrote to stdout.
  onLine(listener: (line: string) => void): void;
  // Writes one line to the daemon's stdin; a daemon that already exited
  // drops it.
  write(line: string): void;
  // Closes stdin, which the daemon takes as the request to shut down.
  stop(): void;
  kill(): void;
}
export type SpawnDaemon = (
  configFile: string,
  env: Record<string, string>,
) => DaemonChild;

interface HostDriver {
  readonly socket: string;
  start(ctx: ModuleContext): Promise<void>;
  stop(): Promise<void>;
}

export interface ComputerDaemonOptions {
  readonly createEmbeddedDriver?: (selected: () => boolean) => HostDriver;
  readonly spawn: SpawnDaemon;
  readonly credentials: CredentialStore;
  // Holds the daemon config and, under state/, its own state.
  readonly directory: string;
  // The bundled teamhub CLI, so runtimes reply with a matching version.
  readonly teamhubCliDirectory?: string;
  // The approval card names the computer; setup may leave the name unset.
  readonly defaultDisplayName?: string;
  // The daemon's environment. Resolving the login shell takes a moment, so
  // the first launch waits for it instead of the app start.
  readonly env?:
    | Readonly<Record<string, string>>
    | Promise<Readonly<Record<string, string>>>;
  // The app's own macOS permissions, which the daemon asks about over stdio.
  // Only set on macOS; without it the daemon gets no hello and reports the
  // permissions as unknown.
  readonly permissions?: Pick<
    SystemPermissions,
    "status" | "prompt" | "openSettings"
  >;
  // Quits and starts the app again, for a Screen Recording grant to apply.
  readonly relaunch?: () => void;
  // Gives the given directories and the files directly in them an owner-only
  // ACL before the first launch. Only set on Windows, where Node's file modes
  // do nothing and the daemon refuses a config other users could read.
  readonly protect?: (directories: readonly string[]) => Promise<void>;
  // Development override pointing the daemon's localmodels runner at a local
  // llm-inference-lab checkout, even when connecting directly to `pnpm dev`.
  readonly devLocalmodels?: LocalmodelsComputerTool;
  // Resolves OS system proxy settings (fixed or PAC, e.g. Windows WinINET)
  // into standard HTTP_PROXY / HTTPS_PROXY / NO_PROXY when the environment has
  // no explicit HTTPS_PROXY.
  readonly resolveProxy?: (url: string) => Promise<string>;
  // Reconciles persisted localmodels runtimeEnvironment against distribution.json
  // and active.json before writing computer/config.json on daemon launch/restart.
  readonly reconcileLocalmodelsRuntime?: (
    ctx: ModuleContext,
    env: Readonly<Record<string, string>>,
  ) => Promise<void>;
}

// One desktop application currently controlled by an active Computer Use task.
export interface ComputerUseApp {
  readonly bundleId: string;
  readonly appName: string;
  readonly pid: number;
  readonly windowIds: readonly number[];
}

function parseComputerUseApps(raw: unknown): ComputerUseApp[] {
  if (!Array.isArray(raw)) return [];
  const apps: ComputerUseApp[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const record = item as Record<string, unknown>;
    const bundleId =
      typeof record.bundle_id === "string" ? record.bundle_id.trim() : "";
    const pid =
      typeof record.pid === "number" && Number.isFinite(record.pid)
        ? Math.trunc(record.pid)
        : 0;
    const rawName =
      typeof record.app_name === "string" ? record.app_name.trim() : "";
    const appName = rawName || bundleId || (pid > 0 ? `PID ${pid}` : "");
    if (!appName && !bundleId && pid <= 0) continue;
    const windowIds = Array.isArray(record.window_ids)
      ? record.window_ids
          .filter(
            (id): id is number =>
              typeof id === "number" && Number.isFinite(id) && id > 0,
          )
          .map((id) => Math.trunc(id))
      : [];
    apps.push({ bundleId, appName, pid, windowIds });
  }
  return apps;
}

function sameComputerUseApps(
  left: readonly ComputerUseApp[],
  right: readonly ComputerUseApp[],
): boolean {
  if (left.length !== right.length) return false;
  for (let i = 0; i < left.length; i++) {
    const a = left[i]!;
    const b = right[i]!;
    if (
      a.bundleId !== b.bundleId ||
      a.appName !== b.appName ||
      a.pid !== b.pid ||
      a.windowIds.length !== b.windowIds.length
    ) {
      return false;
    }
    for (let j = 0; j < a.windowIds.length; j++) {
      if (a.windowIds[j] !== b.windowIds[j]) return false;
    }
  }
  return true;
}

// The stdio features this Desktop offers the daemon in its hello line.
export const DAEMON_FEATURES = ["permissions.v1"];

interface PermissionRequest {
  readonly id: string;
  readonly op: unknown;
  readonly permission: unknown;
}

// The daemon reads the Gateway credential from this variable (gateway.token_env).
export const TOKEN_ENV = "LINGER_COMPUTER_TOKEN";

const BACKOFF_START_MS = 1_000;
const BACKOFF_MAX_MS = 60_000;
// A daemon that stayed up this long resets the backoff.
const HEALTHY_AFTER_MS = 60_000;
// After this many consecutive attempts without a status line, setup stops
// waiting for the daemon and shows the reason.
export const FAILED_AFTER_EXITS = 3;
// After stdin closes the daemon cancels its tasks and exits; this bounds it
// below the module stop timeout.
const STOP_GRACE_MS = 4_000;

export const restartDelay = (failures: number): number =>
  Math.min(BACKOFF_START_MS * 2 ** Math.max(0, failures - 1), BACKOFF_MAX_MS);

// The connection value of the status the SPA reads (ComputerStatus.bridge).
export const connectionState = (gatewayState: string): string => {
  switch (gatewayState) {
    case "connected":
      return "online";
    case "authentication-failed":
      return "auth_failed";
    case "identity-conflict":
      return "identity_conflict";
    case "upgrade-required":
      return "upgrade_required";
    default:
      return "connecting";
  }
};

export const RUNTIME_PATHS = {
  codex: "LINGER_CODEX_PATH",
  claude: "LINGER_CLAUDE_PATH",
  pi: "LINGER_PI_PATH",
  antigravity: "LINGER_ANTIGRAVITY_PATH",
} as const;

// The daemon's environment: the app's, with the runtime the local server's
// installer set up (its executables and profiles: CODEX_HOME,
// CLAUDE_CONFIG_DIR, PI_CODING_AGENT_DIR) in place of what was inherited.
// Windows names are case-insensitive, so an inherited "Codex_Home" goes too.
export const daemonEnvironment = (
  env: Readonly<Record<string, string>>,
  runtime: Readonly<Record<string, string>> | undefined,
  platformPath: typeof path = path,
): Record<string, string> => {
  const own = Object.entries(runtime ?? {}).filter(([, value]) =>
    platformPath.isAbsolute(value),
  );
  const names = new Set(own.map(([name]) => name.toUpperCase()));
  return {
    ...Object.fromEntries(
      Object.entries(env).filter(([name]) => !names.has(name.toUpperCase())),
    ),
    ...Object.fromEntries(own),
  };
};

// The Go daemon config (computerconfig.Load). Owners come from the
// credential's claims.
export const daemonConfig = (
  config: DesktopConfig,
  credential: ComputerCredential,
  options: {
    readonly directory: string;
    readonly teamhubCliDirectory?: string;
    readonly defaultDisplayName?: string;
    readonly env?: Readonly<Record<string, string>>;
    readonly platformPath?: typeof path;
    readonly cuaSocket?: string;
  },
) => {
  const platformPath = options.platformPath ?? path;
  const runtimePaths: Record<string, string> = {};
  for (const [runtime, name] of Object.entries(RUNTIME_PATHS)) {
    const value = options.env?.[name];
    if (value && platformPath.isAbsolute(value)) runtimePaths[runtime] = value;
  }
  const localModels = localmodelsToolFromEnvironment(options.env, platformPath);
  return {
    runner_id: credential.computerId,
    display_name:
      config.displayName || options.defaultDisplayName || "Linger Desktop",
    gateway: { url: credential.gatewayUrl, token_env: TOKEN_ENV },
    state_directory: platformPath.join(options.directory, "state"),
    ...(Object.keys(runtimePaths).length > 0
      ? { runtime_paths: runtimePaths }
      : {}),
    ...(config.preferredRuntime
      ? { preferred_runtime: config.preferredRuntime }
      : {}),
    workspace_grants: config.workspaceGrants.map((g) => ({
      grant_id: g.grantId,
      label: g.label,
      tenant_id: config.tenantId!,
      root_path: g.path,
      mode: g.access === "read_only" ? "read-only" : "workspace-write",
      scope: "owner",
    })),
    desktop: {
      ...(options.teamhubCliDirectory
        ? { teamhub_cli_directory: options.teamhubCliDirectory }
        : {}),
      ...(options.cuaSocket ? { cua_socket: options.cuaSocket } : {}),
    },
    ...(localModels ? { local_models: localModelsConfig(localModels) } : {}),
  };
};

// Runs the Go daemon as a child while this computer is enrolled, restarts it
// with exponential backoff after a crash, and restarts it when the Computer,
// its name or its workspace grants change. It exits with the app.
export class ComputerDaemonModule implements Module {
  readonly name = "ComputerDaemon";
  readonly dependsOn = ["Config", "WorkspaceGrants"];
  readonly #options: ComputerDaemonOptions;
  #spawnOverride: SpawnDaemon | undefined;
  #teamhubCliOverride: string | undefined;
  #extraEnv: Readonly<Record<string, string>> | undefined;
  #ctx: ModuleContext | undefined;
  #child: DaemonChild | undefined;
  #driver?: HostDriver;
  #closingDriver?: Promise<void>;
  #state: RuntimeState = "stopped";
  #connection = "disconnected";
  #running = 0;
  #modelInvokes = 0;
  #computerUseApps: readonly ComputerUseApp[] = [];
  #failures = 0;
  #startedAt = 0;
  #retry: NodeJS.Timeout | undefined;
  #stopping = false;
  #restartPending = false;
  #cancelIdleRestart?: () => void;
  #restarting: Promise<void> = Promise.resolve();
  #env: Readonly<Record<string, string>> | undefined;
  #launchedKitChannel: KitChannel | undefined;
  #failure: string | undefined;
  // Consecutive launches that never reported a status.
  #startFailures = 0;
  // Invalidates in-flight async launches when a restart or stop overtakes them.
  #launchGeneration = 0;
  readonly #unsubscribe: (() => void)[] = [];

  constructor(options: ComputerDaemonOptions) {
    this.#options = options;
  }

  state(): RuntimeState {
    return this.#state;
  }

  // Where the Go daemon stores its control socket / named pipe discovery
  // files and local instance state.
  stateDirectory(): string {
    return path.join(this.#options.directory, "state");
  }

  // Operations the daemon is executing right now.
  running(): number {
    return this.#running;
  }

  // One-shot background model invocations the daemon is executing right now.
  modelInvokes(): number {
    return this.#modelInvokes;
  }

  // Desktop applications currently operated by active Computer Use tasks.
  computerUseApps(): readonly ComputerUseApp[] {
    return this.#computerUseApps;
  }

  // Ask the daemon to stop ScreenCaptureKit overlays and cancel active tasks
  // targeting the given application.
  stopComputerUseApp(app: Pick<ComputerUseApp, "bundleId" | "pid">): void {
    const child = this.#child;
    if (!child) return;
    this.#send(child, {
      type: "computer_use.stop_app",
      bundle_id: app.bundleId,
      pid: app.pid,
    });
  }

  // Ask the daemon to stop all active Computer Use overlays and tasks.
  stopAllComputerUse(): void {
    const child = this.#child;
    if (!child) return;
    this.#send(child, { type: "computer_use.stop_all" });
  }

  // online, connecting, auth_failed, upgrade_required, or disconnected
  // while no daemon runs.
  connection(): string {
    return this.#connection;
  }

  // Why the daemon fails before it reports a status, once it failed
  // FAILED_AFTER_EXITS times in a row.
  failure(): string | undefined {
    return this.#failure;
  }

  /**
   * V2 incremental update hook: swaps the daemon executable, teamhub-cli path,
   * and shared Node/tools env overrides, then gracefully restarts when idle.
   */
  reloadBinary(options: {
    readonly spawn: SpawnDaemon;
    readonly teamhubCliDirectory?: string;
    readonly extraEnv?: Readonly<Record<string, string>>;
    readonly whenIdle?: boolean;
  }): void {
    this.#spawnOverride = options.spawn;
    if (options.teamhubCliDirectory !== undefined) {
      this.#teamhubCliOverride = options.teamhubCliDirectory;
    }
    if (options.extraEnv !== undefined) {
      this.#extraEnv = options.extraEnv;
    }
    this.#requestRestart(options.whenIdle ?? true);
  }

  // The localmodels --base-dir the daemon runs with, read from the same
  // environment it launches with; undefined until that environment resolves
  // or when it names no localmodels tool.
  localmodelsBaseDirectory(): string | undefined {
    if (!this.#env || !this.#ctx) return undefined;
    return localmodelsToolFromEnvironment(
      this.#launchEnvironment(this.#env, this.#ctx.config.get()),
    )?.baseDirectory;
  }

  #launchEnvironment(
    env: Readonly<Record<string, string>>,
    config: DesktopConfig,
  ): Record<string, string> {
    const baseEnv = daemonEnvironment(env, config.runtimeEnvironment);
    const envWithDev = this.#options.devLocalmodels
      ? applyDevLocalmodelsEnvironment(baseEnv, this.#options.devLocalmodels)
      : baseEnv;
    const merged: Record<string, string> = {
      ...envWithDev,
      ...(this.#extraEnv ?? {}),
    };
    merged[ENV_LOCALMODELS_UPDATE_CHANNEL] = resolveConfiguredKitChannel(
      config.updateChannel,
      merged,
    );
    return merged;
  }

  #onUpdateChannelChanged(): void {
    if (!this.#env || !this.#ctx) return;
    const nextChannel = resolveConfiguredKitChannel(
      this.#ctx.config.get().updateChannel,
      { ...this.#env, ...(this.#extraEnv ?? {}) },
    );
    if (this.#launchedKitChannel === nextChannel) return;
    this.#requestRestart(true);
  }

  async start(ctx: ModuleContext): Promise<void> {
    this.#ctx = ctx;
    this.#unsubscribe.push(
      // A different (or no) computer identity applies at once.
      ctx.bus.on("computer.changed", () => this.#requestRestart(false)),
      // New folders, a new name, or a release-channel change wait for running
      // tasks instead of cancelling them.
      ctx.bus.on("grants.changed", () => this.#requestRestart(true)),
      ctx.bus.on("computer.renamed", () => this.#requestRestart(true)),
      ctx.bus.on("computer.runtime", () => this.#requestRestart(true)),
      ctx.bus.on("update.channel_changed", () =>
        this.#onUpdateChannelChanged(),
      ),
    );
    const env = this.#options.env ?? {};
    const protect = this.#protect();
    if (!(env instanceof Promise) && !protect) {
      this.#env = env;
      this.#launch();
      return;
    }
    const ready = protect
      ? Promise.all([env, protect]).then(([resolved]) => resolved)
      : Promise.resolve(env);
    void ready.then((resolved) => {
      this.#env = resolved;
      this.#launch();
    });
  }

  // A failed repair still launches the daemon: it then names the path it
  // refuses, which setup shows.
  #protect(): Promise<void> | undefined {
    const protect = this.#options.protect;
    if (!protect) return undefined;
    const started = Date.now();
    const directory = this.#options.directory;
    return protect([directory, path.join(directory, "state")]).then(
      () =>
        this.#ctx?.log.info("computer_daemon.protected", {
          ms: Date.now() - started,
        }),
      (error: unknown) =>
        this.#ctx?.log.warn("computer_daemon.protect_failed", {
          error: String(error),
        }),
    );
  }

  async stop(): Promise<void> {
    this.#stopping = true;
    for (const off of this.#unsubscribe.splice(0)) off();
    clearTimeout(this.#retry);
    await this.#terminate();
    this.#setState("stopped");
  }

  // Events that arrive together (enrollment emits computer and grants
  // changes back to back) cause a single restart.
  #requestRestart(whenIdle: boolean): void {
    if (!whenIdle && this.#cancelIdleRestart) {
      this.#cancelIdleRestart();
      this.#cancelIdleRestart = undefined;
      this.#restartPending = false;
    }
    if (!this.#env || this.#restartPending) return;
    this.#restartPending = true;
    const restart = (): void => {
      this.#restartPending = false;
      this.#failures = 0;
      this.#startFailures = 0;
      this.#setFailure(undefined);
      this.#restart();
    };
    if (!whenIdle || this.#running === 0) {
      setImmediate(restart);
      return;
    }
    const off = this.#ctx!.bus.on("runtime.activity", (running) => {
      if (running !== 0) return;
      off();
      this.#cancelIdleRestart = undefined;
      restart();
    });
    this.#cancelIdleRestart = off;
    this.#unsubscribe.push(off);
  }

  // Restarts never overlap: the next daemon starts after the previous exited.
  #restart(): void {
    this.#restarting = this.#restarting
      .then(async () => {
        // An earlier restart can arm a retry while this one is queued.
        clearTimeout(this.#retry);
        await this.#terminate();
        this.#launch();
      })
      .catch((error: unknown) => {
        // A cycle that threw must not leave the chain rejected, or every
        // later restart would silently not run.
        this.#ctx?.log.warn("computer_daemon.restart_failed", {
          error: String(error),
        });
      });
  }

  #scheduleRetry(
    startFailure: string | undefined,
    log: (delay: number) => void,
  ): void {
    this.#failures += 1;
    const delay = restartDelay(this.#failures);
    this.#setState("crashed");
    log(delay);
    if (startFailure !== undefined) {
      this.#startFailures += 1;
      if (this.#startFailures >= FAILED_AFTER_EXITS)
        this.#setFailure(startFailure);
    }
    this.#retry = setTimeout(() => this.#launch(), delay);
  }

  #closeDriver(): Promise<void> | undefined {
    const driver = this.#driver;
    if (!driver) return this.#closingDriver;
    this.#driver = undefined;
    this.#closingDriver = driver
      .stop()
      .catch((error: unknown) => {
        this.#ctx?.log.warn("computer_daemon.driver_stop_failed", {
          error: String(error),
        });
      })
      .finally(() => {
        this.#closingDriver = undefined;
      });
    return this.#closingDriver;
  }

  async #launch(): Promise<void> {
    const generation = ++this.#launchGeneration;
    if (this.#closingDriver) await this.#closingDriver;
    if (
      this.#stopping ||
      this.#child ||
      this.#driver ||
      !this.#env ||
      generation !== this.#launchGeneration
    )
      return;
    const ctx = this.#ctx!;
    let child: DaemonChild;
    let startingDriver: HostDriver | undefined;
    let closeProxy: (() => void) | undefined;
    try {
      let config = ctx.config.get();
      if (!config.computerId || !config.tenantId) {
        this.#setConnection("disconnected");
        this.#setState("stopped");
        return;
      }
      const credential = this.#options.credentials.read();
      if (credential?.computerId !== config.computerId) {
        // Reconnecting this computer stores a new credential.
        ctx.log.warn("computer_daemon.no_credential");
        this.#setConnection("auth_failed");
        this.#setState("stopped");
        return;
      }
      if (this.#options.reconcileLocalmodelsRuntime) {
        const rawEnv = { ...this.#env, ...(this.#extraEnv ?? {}) };
        try {
          await this.#options.reconcileLocalmodelsRuntime(ctx, rawEnv);
        } catch (error) {
          ctx.log.warn("computer_daemon.localmodels_reconcile_failed", {
            error: error instanceof Error ? error.message : String(error),
          });
        }
        if (
          this.#stopping ||
          this.#child ||
          this.#driver ||
          generation !== this.#launchGeneration
        )
          return;
        config = ctx.config.get();
        if (!config.computerId || !config.tenantId) {
          this.#setConnection("disconnected");
          this.#setState("stopped");
          return;
        }
      }
      let env = this.#launchEnvironment(this.#env, config);
      this.#launchedKitChannel = resolveConfiguredKitChannel(
        config.updateChannel,
        env,
      );
      if (this.#options.resolveProxy) {
        const startedAt = Date.now();
        const directUrls = [
          credential.gatewayUrl,
          ...(config.serverUrl ? [config.serverUrl] : []),
        ];
        const proxy = await openDaemonProxy(
          env,
          this.#options.resolveProxy,
          directUrls,
        );
        closeProxy = proxy.close;
        if (
          this.#stopping ||
          this.#child ||
          this.#driver ||
          generation !== this.#launchGeneration
        )
          return;
        ctx.log.info("computer_daemon.system_proxy", {
          source: proxy.source,
          ms: Date.now() - startedAt,
        });
        env = mergeCaseInsensitiveEnv(env, proxy.env);
      }
      if (this.#options.devLocalmodels) {
        await ensureDevLocalmodelsDirectories(env);
        if (
          this.#stopping ||
          this.#child ||
          this.#driver ||
          generation !== this.#launchGeneration
        )
          return;
      }
      if (this.#options.createEmbeddedDriver) {
        const selected = (): boolean => {
          const current = ctx.config.get();
          return (
            this.#driver === driver &&
            !this.#stopping &&
            current.computerId === config.computerId &&
            current.tenantId === config.tenantId
          );
        };
        const driver = this.#options.createEmbeddedDriver(selected);
        startingDriver = driver;
        this.#driver = driver;
        await driver.start(ctx);
        if (this.#driver !== driver) return;
        if (
          !selected() ||
          this.#options.credentials.read()?.token !== credential.token
        ) {
          await this.#closeDriver();
          return;
        }
      }
      const configFile = this.#writeConfig(config, credential, env);
      this.#setState("starting");
      this.#setConnection("connecting");
      this.#startedAt = Date.now();
      child = (this.#spawnOverride ?? this.#options.spawn)(configFile, {
        ...env,
        [TOKEN_ENV]: credential.token,
      });
      if (closeProxy) child.onExit(closeProxy);
      closeProxy = undefined;
    } catch (error) {
      if (startingDriver && this.#driver !== startingDriver) return;
      void this.#closeDriver();
      if (this.#stopping) return;
      this.#setConnection("disconnected");
      // Node's invalid argument message can include a credential from env.
      const reason =
        error instanceof Error &&
        "code" in error &&
        error.code === "ERR_INVALID_ARG_VALUE"
          ? "Invalid daemon launch argument (ERR_INVALID_ARG_VALUE)"
          : String(error);
      this.#scheduleRetry(reason, (delay) =>
        ctx.log.warn("computer_daemon.launch_failed", {
          error: reason,
          restart_in_ms: delay,
        }),
      );
      return;
    } finally {
      // Until spawn succeeds, even a superseded launch owns its listener.
      closeProxy?.();
    }
    this.#child = child;
    if (this.#options.permissions)
      this.#send(child, { type: "hello", features: DAEMON_FEATURES });
    child.onLine((line) => {
      if (this.#child !== child) return;
      let status: {
        type?: unknown;
        id?: unknown;
        op?: unknown;
        permission?: unknown;
        gateway_state?: unknown;
        active_operations?: unknown;
        active_model_invokes?: unknown;
        computer_use_apps?: unknown;
      };
      try {
        status = JSON.parse(line) as typeof status;
      } catch {
        return;
      }
      if (status.type === "permission.request") {
        if (typeof status.id === "string")
          void this.#answer(child, {
            id: status.id,
            op: status.op,
            permission: status.permission,
          });
        return;
      }
      if (status.type !== "status") return;
      this.#startFailures = 0;
      this.#setFailure(undefined);
      this.#setState("ready");
      if (typeof status.gateway_state === "string")
        this.#setConnection(connectionState(status.gateway_state));
      if (typeof status.active_operations === "number")
        this.#setRunning(status.active_operations);
      if (typeof status.active_model_invokes === "number")
        this.#setModelInvokes(status.active_model_invokes);
      this.#setComputerUseApps(parseComputerUseApps(status.computer_use_apps));
    });
    child.onExit((code, reason) => {
      if (this.#child !== child) return;
      this.#child = undefined;
      void this.#closeDriver();
      this.#setRunning(0);
      this.#setModelInvokes(0);
      this.#setComputerUseApps([]);
      this.#setConnection("disconnected");
      if (this.#stopping) return;
      if (Date.now() - this.#startedAt >= HEALTHY_AFTER_MS) this.#failures = 0;
      const startFailure =
        this.#state === "ready"
          ? undefined
          : (reason ?? `exit code ${String(code)}`);
      this.#scheduleRetry(startFailure, (delay) =>
        ctx.log.warn("computer_daemon.exited", {
          code,
          restart_in_ms: delay,
          ...(reason ? { reason } : {}),
        }),
      );
    });
  }

  // Requests run independently; each writes its own complete response line.
  async #answer(child: DaemonChild, request: PermissionRequest): Promise<void> {
    const respond = (body: object): void =>
      this.#send(child, {
        type: "permission.response",
        id: request.id,
        ...body,
      });
    const permissions = this.#options.permissions;
    if (!permissions) return respond({ ok: false, error: "unsupported" });
    const id = SYSTEM_PERMISSION_IDS.find((p) => p === request.permission);
    let step: () => Promise<unknown>;
    switch (request.op) {
      case "status":
        step = async () => {};
        break;
      case "prompt":
      case "open_settings":
        if (!id) return respond({ ok: false, error: "invalid_permission" });
        step =
          request.op === "prompt"
            ? () => permissions.prompt(id)
            : () => permissions.openSettings(id);
        break;
      case "relaunch":
        if (!this.#options.relaunch)
          return respond({ ok: false, error: "unsupported" });
        step = async () => {};
        break;
      default:
        return respond({ ok: false, error: "unsupported" });
    }
    try {
      await step();
      respond({ ok: true, permissions: permissions.status() });
    } catch (error) {
      this.#ctx?.log.warn("computer_daemon.permission_failed", {
        op: request.op,
        error: String(error),
      });
      return respond({ ok: false, error: "failed" });
    }
    // The daemon has its answer before the app quits and closes its stdin.
    if (request.op === "relaunch") this.#options.relaunch!();
  }

  #send(child: DaemonChild, message: object): void {
    try {
      child.write(JSON.stringify(message));
    } catch (error) {
      this.#ctx?.log.warn("computer_daemon.write_failed", {
        error: String(error),
      });
    }
  }

  async #terminate(): Promise<void> {
    this.#launchGeneration += 1;
    const closingDriver = this.#closeDriver();
    const child = this.#child;
    if (!child) return closingDriver;
    this.#child = undefined;
    this.#setRunning(0);
    this.#setModelInvokes(0);
    this.#setComputerUseApps([]);
    this.#setConnection("disconnected");
    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        this.#ctx?.log.warn("computer_daemon.kill");
        child.kill();
      }, STOP_GRACE_MS);
      child.onExit(() => {
        clearTimeout(timer);
        resolve();
      });
      child.stop();
    });
    await closingDriver;
  }

  #writeConfig(
    config: DesktopConfig,
    credential: ComputerCredential,
    env: Readonly<Record<string, string>>,
  ): string {
    const directory = this.#options.directory;
    mkdirSync(path.join(directory, "state"), { recursive: true, mode: 0o700 });
    const file = path.join(directory, "config.json");
    const staged = `${file}.${randomBytes(4).toString("hex")}.tmp`;
    writeFileSync(
      staged,
      JSON.stringify(
        daemonConfig(config, credential, {
          directory,
          cuaSocket: this.#driver?.socket,
          ...((this.#teamhubCliOverride ?? this.#options.teamhubCliDirectory)
            ? {
                teamhubCliDirectory:
                  this.#teamhubCliOverride ?? this.#options.teamhubCliDirectory,
              }
            : {}),
          ...(this.#options.defaultDisplayName
            ? { defaultDisplayName: this.#options.defaultDisplayName }
            : {}),
          env,
        }),
        null,
        2,
      ),
      { mode: 0o600 },
    );
    renameSync(staged, file);
    return file;
  }

  #setFailure(failure: string | undefined): void {
    if (this.#failure === failure) return;
    this.#failure = failure;
    this.#ctx?.bus.emit("computer.failed", failure);
  }

  #setRunning(running: number): void {
    if (this.#running === running) return;
    this.#running = running;
    this.#ctx?.bus.emit("runtime.activity", running);
  }

  #setModelInvokes(modelInvokes: number): void {
    if (this.#modelInvokes === modelInvokes) return;
    this.#modelInvokes = modelInvokes;
    this.#ctx?.bus.emit("runtime.model_activity", modelInvokes);
  }

  #setComputerUseApps(apps: readonly ComputerUseApp[]): void {
    if (sameComputerUseApps(this.#computerUseApps, apps)) return;
    this.#computerUseApps = apps;
    this.#ctx?.bus.emit("computer_use.changed", apps);
  }

  #setConnection(connection: string): void {
    if (this.#connection === connection) return;
    this.#connection = connection;
    this.#ctx?.bus.emit("computer.connection", connection);
  }

  #setState(state: RuntimeState): void {
    if (this.#state === state) return;
    this.#state = state;
    this.#ctx?.bus.emit("runtime.state", state);
  }
}

// Starts the daemon executable with only the given environment. Its stderr
// (the daemon log) and any stdout that is not a status line go to logFile.
// A record of the daemon's log: Go's log package prefix, then the level.
const LOG_RECORD =
  /^\d{4}\/\d{2}\/\d{2} \d{2}:\d{2}:\d{2}(?:\.\d+)? (?:DEBUG|INFO|WARN|ERROR)\b/;
// The first line of a Go runtime crash.
const GO_CRASH = /^(?:panic|fatal error): /;

export const spawnDaemon =
  (executable: string, logFile: string): SpawnDaemon =>
  (configFile, env) => {
    mkdirSync(path.dirname(logFile), { recursive: true, mode: 0o700 });
    const child = spawn(executable, ["--config", configFile], {
      env,
      stdio: ["pipe", "pipe", "pipe"],
      // The daemon must lead its own process group, which it stops with its
      // runtimes. It still exits with the app: its stdin closes then.
      detached: process.platform !== "win32",
      windowsHide: true,
    });
    const log = createWriteStream(logFile, { flags: "a", mode: 0o600 });
    // A full disk can break the log while the daemon is still serving. Keep
    // consuming its output and reporting its status until it actually exits.
    log.on("error", () => {});
    const lines: ((line: string) => void)[] = [];
    const exits: ((code: number | null, reason?: string) => void)[] = [];
    let exiting = false;
    let exited: { code: number | null; reason?: string } | undefined;
    let reason: string | undefined;
    const exit = (code: number | null): void => {
      if (exiting) return;
      exiting = true;
      const result = { code, ...(reason ? { reason } : {}) };
      log.end();
      // Listeners hear of the exit once the log file holds everything the
      // daemon wrote, or once the log has failed.
      finished(log, () => {
        exited = result;
        for (const listener of exits) listener(result.code, result.reason);
      });
    };
    child.stderr.pipe(log, { end: false });
    // The daemon prints why it stopped as its last line outside its log;
    // its log records (a timestamp, then the level) may come from any time
    // before. A Go runtime crash leads with its panic line, then a trace.
    let crashed = false;
    createInterface({ input: child.stderr }).on("line", (line) => {
      const text = line.trim();
      if (!text || crashed || LOG_RECORD.test(text)) return;
      crashed = GO_CRASH.test(text);
      reason = text.slice(0, 500);
    });
    createInterface({ input: child.stdout }).on("line", (line) => {
      if (line.startsWith("{")) for (const listener of lines) listener(line);
      else if (!log.destroyed) log.write(`${line}\n`);
    });
    // stdin errors when the daemon already exited; exit reports that.
    child.stdin.on("error", () => {});
    child.on("error", (error) => {
      reason = `spawn failed: ${String(error)}`;
      if (!log.destroyed) log.write(`${reason}\n`);
      exit(null);
    });
    // close follows exit once stdout and stderr are drained into the log.
    child.on("close", (code) => exit(code));
    return {
      onExit: (listener) => {
        if (exited) listener(exited.code, exited.reason);
        else exits.push(listener);
      },
      onLine: (listener) => lines.push(listener),
      write: (line) => {
        if (child.stdin.writable) child.stdin.write(`${line}\n`);
      },
      stop: () => child.stdin.end(),
      // Its whole process group, for a daemon that hangs.
      kill: () => {
        try {
          if (process.platform !== "win32" && child.pid)
            process.kill(-child.pid, "SIGKILL");
          else child.kill("SIGKILL");
        } catch {
          // Already exited.
        }
      },
    };
  };

// Runs the daemon's Windows platform helper, which applies an owner-only ACL
// to each directory and the files directly in it.
export const protectWithDaemon =
  (executable: string, timeoutMs = 60_000) =>
  (directories: readonly string[]): Promise<void> =>
    new Promise((resolve, reject) => {
      const child = spawn(executable, ["platform"], {
        stdio: ["pipe", "ignore", "pipe"],
        windowsHide: true,
        timeout: timeoutMs,
      });
      let stderr = "";
      child.stderr.setEncoding("utf8");
      child.stderr.on("data", (chunk: string) => {
        stderr = (stderr + chunk).slice(-2_000);
      });
      child.on("error", reject);
      child.on("close", (code) => {
        if (code === 0) resolve();
        else
          reject(
            new Error(
              stderr.trim() || `platform helper exited ${String(code)}`,
            ),
          );
      });
      child.stdin.on("error", () => {});
      child.stdin.end(
        JSON.stringify({
          action: "protect-private-directories",
          paths: directories,
        }),
      );
    });
