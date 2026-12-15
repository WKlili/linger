import { existsSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";

import type {
  BundleModuleId,
  LocalReleaseDescriptor,
} from "@linger/local-installation/release-descriptor";

import type { UpdateActionKind, UpdateScope } from "../shared/api.js";
import type { BundleStoreModule } from "./bundle-store.js";
import type { HealthProbe, HealthWatchdogModule } from "./health-watchdog.js";
import type { Module, ModuleContext } from "./modules.js";
import { appendRollbackHistory } from "./v2-rollback-history.js";
import {
  probeNameToServiceLog,
  redactServiceLogText,
} from "./v2-service-logs.js";

export interface ReleaseDiff {
  readonly changedModules: readonly BundleModuleId[];
  readonly nodeDepsChanged: boolean;
  readonly scope: UpdateScope;
  readonly action: UpdateActionKind;
  readonly requiresDrain: boolean;
}

export interface RollbackNotice {
  readonly fromVersion: string;
  readonly toVersion: string;
  readonly reason: string;
  readonly manualRecoveryRequired?: boolean;
  readonly dbBackupFile?: string;
}

export interface CompletedUpdateNotice {
  readonly version: string;
  readonly fromVersion?: string;
}

export type ReleaseProgressStage =
  | "preparing"
  | "stopping"
  | "switching"
  | "verifying"
  | "complete"
  | "rolling_back"
  | "rolled_back";

export interface ReleaseProgressUpdate {
  readonly stage: ReleaseProgressStage;
  readonly percent: number;
  readonly tone: "normal" | "rollback";
  readonly version: string;
  readonly targetVersion?: string;
}

export interface ReleaseOrchestratorHooks {
  readonly activeOperations: () => number;
  readonly isVoiceIdle?: () => Promise<boolean>;
  /**
   * Suspends automatic unreachable-server recovery (e.g. `LocalServer` watch /
   * load_failed / retry) for the full duration of a release transition or
   * rollback so background recovery cannot revive the previous release during
   * pre-backup stop, write-fence, health probe, or rollback. Returns a release
   * callback invoked in `finally`.
   */
  readonly suspendAutoRecovery?: (
    reason: string,
  ) => Promise<(() => void) | void> | (() => void) | void;
  readonly stopServicesBeforeBackup?: (
    services: readonly ("teamhub" | "node-services" | "web")[],
  ) => Promise<void>;
  /**
   * Ensures PostgreSQL is running (without starting TeamHub, node-services,
   * web, or LiveKit) right before `restoreDatabase` during pre-commit rollback
   * or post-reboot startup recovery.
   */
  readonly ensureDatabaseRunning?: () => Promise<void>;
  readonly backupDatabase?: (
    appVersion: string,
    signal?: AbortSignal,
  ) => Promise<string | undefined>;
  readonly restoreDatabase?: (backupFile: string) => Promise<void>;
  readonly restartServices: (
    release: LocalReleaseDescriptor,
    changed: readonly BundleModuleId[],
  ) => Promise<void>;
  readonly restoreBaselineServices?: (
    changed: readonly BundleModuleId[],
  ) => Promise<void>;
  readonly buildHealthProbes: (
    release: LocalReleaseDescriptor | undefined,
    changed: readonly BundleModuleId[],
  ) => readonly HealthProbe[];
  readonly readFailedServiceLogs?: (
    failedProbes: readonly string[],
  ) => Promise<Record<string, string>>;
  readonly onProgress?: (progress: ReleaseProgressUpdate) => void;
  readonly onComplete?: (
    release: LocalReleaseDescriptor,
  ) => Promise<void> | void;
  readonly onRollbackComplete?: (
    notice: RollbackNotice,
  ) => Promise<void> | void;
  /**
   * Invoked while `suspendAutoRecovery` is still held whenever a pre-commit
   * `rollbackSafe: false` database restore fails so the host fails local
   * auto-recovery closed and shows a manual-recovery error screen instead of
   * letting watch recovery resume V1 against the un-restored V2 database.
   */
  readonly onManualRecoveryBlocked?: (
    reason: string,
    dbBackupFile?: string,
  ) => Promise<void> | void;
  readonly onAbort?: (version: string, reason: string) => Promise<void> | void;
  readonly completePauseMs?: number;
  readonly rollbackPauseMs?: number;
  readonly healthGateTimeoutMs?: number;
  readonly healthGateIntervalMs?: number;
  readonly observationWindowMs?: number;
  readonly observationMaxCrashes?: number;
  readonly observationPollIntervalMs?: number;
  /**
   * Maximum time `prepareShutdown()` waits for an active V2 apply, recovery,
   * or rollback transition to settle before allowing `LocalServer` shutdown.
   */
  readonly shutdownWaitMs?: number;
  /**
   * When true, `start()` skips automatic startup pending recovery because the
   * caller (e.g. `LocalServer.beforeResume`) runs `recoverInterruptedPending()`
   * right before resuming local services.
   */
  readonly deferStartupRecovery?: boolean;
}

export type OrchestratorState =
  | { readonly kind: "idle" }
  | {
      readonly kind: "ready";
      readonly version: string;
      readonly diff: ReleaseDiff;
    }
  | {
      readonly kind: "waiting";
      readonly version: string;
      readonly diff: ReleaseDiff;
    }
  | {
      readonly kind: "applying";
      readonly version: string;
      readonly diff: ReleaseDiff;
    }
  | {
      readonly kind: "rolled_back";
      readonly notice: RollbackNotice;
    };

const ALL_MODULES: readonly BundleModuleId[] = ["web", "backend"];
const DEFAULT_SHUTDOWN_WAIT_MS = 15_000;

/**
 * Computes the minimal set of changed modules between two 2+1 release descriptors
 * and derives one of two clean update paths:
 *   - web-only (with unchanged nodeDeps): 0-downtime static-host hot reload (`scope: "web"`)
 *   - backend or nodeDeps changed: atomic backend drain + rolling restart/rollback (`scope: "backend"`)
 */
export function diffReleaseModules(
  current: LocalReleaseDescriptor | undefined,
  next: LocalReleaseDescriptor,
): ReleaseDiff {
  const changed: BundleModuleId[] = [];
  for (const mod of ALL_MODULES) {
    if (!current || current.modules[mod].sha256 !== next.modules[mod].sha256) {
      changed.push(mod);
    }
  }
  const nodeDepsChanged =
    !current || current.infra.nodeDeps !== next.infra.nodeDeps;
  if (nodeDepsChanged && !changed.includes("backend")) {
    changed.push("backend");
  }

  const onlyWeb =
    !nodeDepsChanged && changed.length === 1 && changed[0] === "web";

  if (onlyWeb) {
    return {
      changedModules: changed,
      nodeDepsChanged,
      scope: "web",
      action: "reload-page",
      requiresDrain: false,
    };
  }
  return {
    changedModules: changed,
    nodeDepsChanged,
    scope: "backend",
    action: "restart-services",
    requiresDrain: true,
  };
}

/**
 * Coordinates safe V2 bundle transitions:
 *   - Drains active ComputerDaemon tasks & voice recordings before backend restarts
 *   - Applies 0-downtime hot swaps for `web`-only updates
 *   - Protects non-rollbackSafe DB migrations with pre-migration `pg_dump`
 *   - Enforces HealthWatchdog 60s probe gate + 2-min crash rollback & denylist
 */
export class ReleaseOrchestratorModule implements Module {
  readonly name = "ReleaseOrchestrator";
  readonly dependsOn = ["Config", "BundleStore", "HealthWatchdog"];
  readonly #hooks: ReleaseOrchestratorHooks;
  #ctx: ModuleContext | undefined;
  #state: OrchestratorState = { kind: "idle" };
  #stagedVersion: string | undefined;
  #deferredStagedVersion: string | undefined;
  #stagingPromise: Promise<void> | undefined;
  #applyingPromise: Promise<boolean> | undefined;
  #recoveryPromise: Promise<boolean> | undefined;
  #activeRollback:
    | Promise<{ readonly manualRecoveryBlocked: boolean }>
    | undefined;
  #shuttingDown = false;
  #shutdownController = new AbortController();
  #prepareShutdownPromise: Promise<void> | undefined;
  #rollbackNotice: RollbackNotice | undefined;
  #completedUpdate: CompletedUpdateNotice | undefined;
  readonly #unsubscribe: (() => void)[] = [];

  constructor(hooks: ReleaseOrchestratorHooks) {
    this.#hooks = hooks;
  }

  state(): OrchestratorState {
    return this.#state;
  }

  isTransitioning(): boolean {
    return Boolean(
      this.#applyingPromise ||
      this.#recoveryPromise ||
      this.#activeRollback ||
      this.#state.kind === "applying",
    );
  }

  rollbackNotice(): RollbackNotice | undefined {
    return this.#rollbackNotice;
  }

  dismissRollbackNotice(): void {
    this.#rollbackNotice = undefined;
    if (this.#state.kind === "rolled_back") {
      this.#setState({ kind: "idle" });
    }
  }

  completedUpdate(): CompletedUpdateNotice | undefined {
    return this.#completedUpdate;
  }

  dismissCompletedUpdate(version?: string): void {
    if (!this.#completedUpdate) return;
    if (version && this.#completedUpdate.version !== version) return;
    this.#completedUpdate = undefined;
  }

  waitForStaging(): Promise<void> {
    return this.#stagingPromise?.catch(() => undefined) ?? Promise.resolve();
  }

  async start(ctx: ModuleContext): Promise<void> {
    this.#ctx = ctx;
    this.#shuttingDown = false;
    this.#deferredStagedVersion = undefined;
    this.#shutdownController = new AbortController();
    this.#prepareShutdownPromise = undefined;
    this.#unsubscribe.push(
      ctx.bus.on("bundle.staged", (appVersion) => {
        void this.onBundleStaged(appVersion).catch((err) => {
          ctx.log.warn("release_orchestrator.bundle_staged_failed", {
            appVersion,
            error: err instanceof Error ? err.message : String(err),
          });
        });
      }),
      ctx.bus.on("runtime.activity", (running) => {
        if (running === 0 && this.#state.kind === "waiting") {
          void this.applyStaged();
        }
      }),
    );
    if (!this.#hooks.deferStartupRecovery) {
      await this.recoverInterruptedPending();
    }
  }

  /**
   * Executes crash recovery for any pre-commit upgrade interrupted before
   * `commitPending()` (indicated by `state/pending.json` surviving startup).
   * Runs single-flight and idempotently: stops any fenced services, restores
   * `dbBackupFile` when present, denylists the interrupted version (unless the
   * transition was interrupted by a graceful app quit), restarts `current`,
   * clears `upgrade-write-fence`, then removes `pending.json`.
   */
  recoverInterruptedPending(): Promise<boolean> {
    if (this.#recoveryPromise) return this.#recoveryPromise;
    const task = (async (): Promise<boolean> => {
      const ctx = this.#ctx;
      if (!ctx) return false;
      const store = ctx.get<BundleStoreModule>("BundleStore");
      const pending = await store.readPending().catch(() => undefined);
      if (!pending) return false;

      const skipDenylist = pending.abortedByShutdown === true;
      ctx.log.warn("release_orchestrator.recovering_interrupted_pending", {
        appVersion: pending.appVersion,
        hasDbBackup: Boolean(pending.dbBackupFile),
        writeFenceActive: existsSync(store.upgradeWriteFencePath),
        abortedByShutdown: skipDenylist,
      });
      const current = await store.currentRelease().catch(() => undefined);
      const pendingRelease = await store
        .readRelease(pending.appVersion)
        .catch(() => undefined);
      const changedModules: readonly BundleModuleId[] = pendingRelease
        ? diffReleaseModules(current, pendingRelease).changedModules
        : ["backend", "web"];
      const writeFenceActive = existsSync(store.upgradeWriteFencePath);
      const rollbackResult = await this.#performRollback(
        pending.appVersion,
        current,
        changedModules,
        "healthcheck",
        skipDenylist
          ? "Upgrade interrupted by application quit"
          : "Interrupted upgrade detected on startup",
        pending.dbBackupFile,
        pendingRelease?.compat.rollbackSafe ?? false,
        [],
        undefined,
        writeFenceActive,
        skipDenylist,
      );
      if (rollbackResult.manualRecoveryBlocked) {
        throw new Error(
          `Automatic database restore failed for non-rollbackSafe upgrade ${pending.appVersion}; manual recovery from ${pending.dbBackupFile ?? "backup"} is required before starting local services.`,
        );
      }
      await store.ensureSeeded().catch(() => undefined);
      return true;
    })().finally(() => {
      this.#recoveryPromise = undefined;
    });
    this.#recoveryPromise = task;
    return task;
  }

  /**
   * Coordinates graceful application shutdown before `LocalServer.stop()` or
   * `stopLocalServicesOnQuit()` tears down PostgreSQL and local services:
   * stops future transitions and crash-watchdog polling, aborts any in-flight
   * health-gate probe or pre-switch backup cleanly without denylisting the
   * release, and waits boundedly for an active apply, recovery, or rollback
   * (including atomic `pg_restore`) to finish.
   */
  prepareShutdown(
    waitMs = this.#hooks.shutdownWaitMs ?? DEFAULT_SHUTDOWN_WAIT_MS,
  ): Promise<void> {
    if (this.#prepareShutdownPromise) return this.#prepareShutdownPromise;
    this.#shuttingDown = true;
    this.#deferredStagedVersion = undefined;
    for (const off of this.#unsubscribe.splice(0)) off();
    if (this.#ctx) {
      this.#ctx.get<HealthWatchdogModule>("HealthWatchdog").stopObservation();
    }
    this.#shutdownController.abort();
    const active: Promise<unknown>[] = [
      this.#applyingPromise,
      this.#recoveryPromise,
      this.#activeRollback,
    ].filter((task) => task !== undefined);
    if (active.length === 0) {
      this.#prepareShutdownPromise = Promise.resolve();
      return this.#prepareShutdownPromise;
    }
    this.#ctx?.log.info("release_orchestrator.shutdown_waiting", {
      waitMs,
      activeCount: active.length,
    });
    let timer: NodeJS.Timeout | undefined;
    const wait = Promise.race([
      Promise.allSettled(active).then(() => undefined),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, waitMs);
        timer.unref?.();
      }),
    ]).finally(() => {
      if (timer) clearTimeout(timer);
    });
    this.#prepareShutdownPromise = wait;
    return wait;
  }

  async stop(): Promise<void> {
    await this.prepareShutdown();
  }

  async onBundleStaged(appVersion: string): Promise<void> {
    if (this.#shuttingDown) return;
    if (this.#applyingPromise || this.#state.kind === "applying") {
      this.#deferredStagedVersion = appVersion;
      return;
    }
    if (this.#state.kind === "waiting" && this.#state.version === appVersion) {
      return;
    }
    const task = (async () => {
      const store = this.#ctx!.get<BundleStoreModule>("BundleStore");
      const next = await store.readRelease(appVersion);
      if (!next) return;
      const current = await store.currentRelease();
      const diff = diffReleaseModules(current, next);
      if (this.#shuttingDown) {
        return;
      }
      if (this.#applyingPromise || this.#state.kind === "applying") {
        this.#deferredStagedVersion = appVersion;
        return;
      }
      if (this.#state.kind === "waiting") {
        if (this.#state.version === appVersion) return;
        this.#stagedVersion = appVersion;
        this.#setState({ kind: "waiting", version: appVersion, diff });
        return;
      }
      this.#stagedVersion = appVersion;
      this.#setState({ kind: "ready", version: appVersion, diff });
    })();
    const tracked = task.finally(() => {
      if (this.#stagingPromise === tracked) this.#stagingPromise = undefined;
    });
    this.#stagingPromise = tracked;
    await tracked;
  }

  applyStaged(): Promise<boolean> {
    if (this.#shuttingDown) return Promise.resolve(false);
    if (this.#applyingPromise) return this.#applyingPromise;
    let appliedVersion: string | undefined;
    const run = this.#applyStagedInternal((version) => {
      appliedVersion = version;
    }).finally(() => {
      if (this.#applyingPromise === run) this.#applyingPromise = undefined;
      const deferred = this.#deferredStagedVersion;
      this.#deferredStagedVersion = undefined;
      if (
        deferred &&
        !this.#shuttingDown &&
        deferred !== appliedVersion &&
        !this.#rollbackNotice?.manualRecoveryRequired
      ) {
        void this.onBundleStaged(deferred).catch((err) => {
          this.#ctx?.log.warn("release_orchestrator.deferred_stage_failed", {
            appVersion: deferred,
            error: err instanceof Error ? err.message : String(err),
          });
        });
      }
    });
    this.#applyingPromise = run;
    return run;
  }

  async #applyStagedInternal(
    onVersionResolved?: (version: string) => void,
  ): Promise<boolean> {
    if (this.#recoveryPromise) await this.#recoveryPromise;
    if (this.#stagingPromise) await this.#stagingPromise;
    const version = this.#stagedVersion;
    if (!version) return false;
    onVersionResolved?.(version);
    return this.#applyVersion(version);
  }

  async #applyVersion(version: string): Promise<boolean> {
    const ctx = this.#ctx!;
    const store = ctx.get<BundleStoreModule>("BundleStore");
    const watchdog = ctx.get<HealthWatchdogModule>("HealthWatchdog");
    const next = await store.readRelease(version);
    if (!next) return false;
    const current = await store.currentRelease();
    const diff = diffReleaseModules(current, next);

    if (diff.requiresDrain) {
      const busy =
        this.#hooks.activeOperations() > 0 ||
        (this.#hooks.isVoiceIdle ? !(await this.#hooks.isVoiceIdle()) : false);
      if (busy) {
        this.#setState({ kind: "waiting", version, diff });
        return false;
      }
    }

    this.#setState({ kind: "applying", version, diff });
    // Cancel any active post-commit observation window from the prior release
    // before stopping or switching services, so its 15s probes cannot race this
    // transition and roll back a healthy previous release mid-switch.
    watchdog.stopObservation();
    ctx.bus.emit("release.switching", version);
    this.#hooks.onProgress?.({
      stage: "preparing",
      percent: 10,
      tone: "normal",
      version,
    });

    const requiresWriteFence =
      !next.compat.rollbackSafe && diff.scope === "backend";
    let dbBackupFile: string | undefined;
    let switchStarted = false;
    let stoppedBeforeBackup = false;
    let writeFenceEnabled = false;
    let failedServices: readonly string[] | undefined;
    let capturedServiceLogTails: Readonly<Record<string, string>> | undefined;
    let releaseRecoveryGuard: (() => void) | void = undefined;
    try {
      releaseRecoveryGuard = await this.#hooks.suspendAutoRecovery?.(
        `apply:${version}`,
      );
      if (this.#shuttingDown) {
        await this.#handleShutdownAbort(store, {
          version,
          requiresWriteFence,
          switchStarted,
          writeFenceEnabled,
          dbBackupFile,
          reason: "Application shutting down before release switch",
        });
        return false;
      }
      if (requiresWriteFence) {
        this.#hooks.onProgress?.({
          stage: "stopping",
          percent: 20,
          tone: "normal",
          version,
        });
        if (this.#hooks.stopServicesBeforeBackup) {
          await this.#hooks.stopServicesBeforeBackup([
            "teamhub",
            "node-services",
          ]);
          stoppedBeforeBackup = true;
        }
        if (this.#shuttingDown) {
          await this.#handleShutdownAbort(store, {
            version,
            requiresWriteFence,
            switchStarted,
            writeFenceEnabled,
            dbBackupFile,
            reason: "Application shutting down before database backup",
          });
          return false;
        }
        if (this.#hooks.backupDatabase) {
          dbBackupFile = await this.#hooks.backupDatabase(
            version,
            this.#shutdownController.signal,
          );
        }
        if (this.#shuttingDown) {
          await this.#handleShutdownAbort(store, {
            version,
            requiresWriteFence,
            switchStarted,
            writeFenceEnabled,
            dbBackupFile,
            reason: "Application shutting down after database backup",
          });
          return false;
        }
        await store.enableUpgradeWriteFence(version);
        writeFenceEnabled = true;
      }

      if (this.#shuttingDown) {
        await this.#handleShutdownAbort(store, {
          version,
          requiresWriteFence,
          switchStarted,
          writeFenceEnabled,
          dbBackupFile,
          reason: "Application shutting down before beginPending",
        });
        return false;
      }
      switchStarted = true;
      await store.beginPending({
        appVersion: version,
        releaseFile: `releases/${version}/release.json`,
        updatedAt: new Date().toISOString(),
        ...(dbBackupFile ? { dbBackupFile } : {}),
      });

      if (!requiresWriteFence) {
        this.#hooks.onProgress?.({
          stage: "stopping",
          percent: 25,
          tone: "normal",
          version,
        });
      }
      this.#hooks.onProgress?.({
        stage: "switching",
        percent: 45,
        tone: "normal",
        version,
      });
      await this.#hooks.restartServices(next, diff.changedModules);
      if (this.#shuttingDown) {
        await this.#handleShutdownAbort(store, {
          version,
          requiresWriteFence,
          switchStarted,
          writeFenceEnabled,
          dbBackupFile,
          reason: "Application shutting down during release switch",
        });
        return false;
      }

      this.#hooks.onProgress?.({
        stage: "verifying",
        percent: 75,
        tone: "normal",
        version,
      });
      const probes = this.#hooks.buildHealthProbes(next, diff.changedModules);
      const health = await watchdog.waitForHealthy(probes, {
        timeoutMs: this.#hooks.healthGateTimeoutMs,
        intervalMs: this.#hooks.healthGateIntervalMs,
        signal: this.#shutdownController.signal,
      });
      if (health.aborted || this.#shuttingDown) {
        await this.#handleShutdownAbort(store, {
          version,
          requiresWriteFence,
          switchStarted,
          writeFenceEnabled,
          dbBackupFile,
          reason: "Application shutting down during health verification",
        });
        return false;
      }
      if (!health.ok) {
        failedServices = this.#resolveFailedServices(
          health.failedProbes,
          diff.changedModules,
        );
        capturedServiceLogTails = await this.#captureServiceLogTails(
          version,
          health.failedProbes,
        );
        ctx.log.warn("release_orchestrator.health_probe_failed", {
          appVersion: version,
          failedProbes: health.failedProbes,
          ...(capturedServiceLogTails
            ? { serviceLogTails: capturedServiceLogTails }
            : {}),
        });
        throw new Error(
          `Health probes failed: ${health.failedProbes.join(", ")}`,
        );
      }

      await store.commitPending();
      if (writeFenceEnabled) {
        await store.clearUpgradeWriteFence();
        writeFenceEnabled = false;
      }
      this.#stagedVersion = undefined;
      this.#rollbackNotice = undefined;
      this.#completedUpdate = {
        version,
        ...(current?.appVersion ? { fromVersion: current.appVersion } : {}),
      };
      this.#setState({ kind: "idle" });
      ctx.log.info("release_orchestrator.committed", {
        appVersion: version,
        changedModules: diff.changedModules,
      });
      ctx.bus.emit("release.committed", version);
      ctx.bus.emit("update.changed", "idle");

      if (this.#shuttingDown) {
        return true;
      }

      this.#hooks.onProgress?.({
        stage: "complete",
        percent: 100,
        tone: "normal",
        version,
      });
      const completePauseMs = this.#hooks.completePauseMs ?? 350;
      if (completePauseMs > 0) await delay(completePauseMs);
      if (this.#shuttingDown) {
        return true;
      }
      await this.#hooks.onComplete?.(next);

      // Post-commit 2-minute crash observation window for backend restarts.
      if (
        !this.#shuttingDown &&
        diff.requiresDrain &&
        (current || this.#hooks.restoreBaselineServices)
      ) {
        watchdog.startObservation({
          appVersion: version,
          windowMs: this.#hooks.observationWindowMs,
          maxCrashes: this.#hooks.observationMaxCrashes,
          ...(this.#hooks.observationPollIntervalMs !== undefined
            ? { pollIntervalMs: this.#hooks.observationPollIntervalMs }
            : {}),
          probes: this.#hooks.buildHealthProbes(next, diff.changedModules),
          onRollback: async (reason, crashedServices) => {
            const services = this.#resolveFailedServices(
              crashedServices ?? [],
              diff.changedModules,
            );
            const tails = await this.#captureServiceLogTails(version, services);
            await this.#performRollback(
              version,
              current,
              diff.changedModules,
              "crash-watchdog",
              reason,
              dbBackupFile,
              next.compat.rollbackSafe,
              services,
              tails,
              false,
            );
          },
        });
      }

      // Async GC in background after a healthy commit.
      void store.gc().catch(() => undefined);
      return true;
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      if (this.#shuttingDown) {
        await this.#handleShutdownAbort(store, {
          version,
          requiresWriteFence,
          switchStarted,
          writeFenceEnabled,
          dbBackupFile,
          reason,
        });
        return false;
      }
      if (!switchStarted) {
        ctx.log.warn("release_orchestrator.preflight_aborted", {
          appVersion: version,
          reason,
        });
        if (writeFenceEnabled) {
          await store.clearUpgradeWriteFence().catch(() => undefined);
        }
        if (stoppedBeforeBackup) {
          if (current) {
            await this.#hooks
              .restartServices(current, ["backend"])
              .catch((restoreErr) => {
                ctx.log.warn(
                  "release_orchestrator.preflight_restore_services_failed",
                  {
                    appVersion: version,
                    targetVersion: current.appVersion,
                    error:
                      restoreErr instanceof Error
                        ? restoreErr.message
                        : String(restoreErr),
                  },
                );
              });
          } else if (this.#hooks.restoreBaselineServices) {
            await this.#hooks
              .restoreBaselineServices(["backend"])
              .catch((restoreErr) => {
                ctx.log.warn(
                  "release_orchestrator.preflight_restore_baseline_failed",
                  {
                    appVersion: version,
                    error:
                      restoreErr instanceof Error
                        ? restoreErr.message
                        : String(restoreErr),
                  },
                );
              });
          }
        }
        this.#setState({ kind: "ready", version, diff });
        await this.#hooks.onAbort?.(version, reason);
        return false;
      }
      const services =
        failedServices ?? this.#resolveFailedServices([], diff.changedModules);
      const tails =
        capturedServiceLogTails ??
        (await this.#captureServiceLogTails(version, services));
      await this.#performRollback(
        version,
        current,
        diff.changedModules,
        "healthcheck",
        reason,
        dbBackupFile,
        next.compat.rollbackSafe,
        services,
        tails,
        writeFenceEnabled,
      );
      return false;
    } finally {
      releaseRecoveryGuard?.();
    }
  }

  #resolveFailedServices(
    probesOrServices: readonly string[],
    changedModules: readonly BundleModuleId[],
  ): string[] {
    const resolved = new Set<string>();
    for (const item of probesOrServices) {
      const mapped = probeNameToServiceLog(item);
      if (mapped) {
        resolved.add(mapped);
      } else if (item.trim()) {
        resolved.add(item.trim());
      }
    }
    if (resolved.size === 0) {
      if (changedModules.includes("backend")) {
        resolved.add("teamhub");
        resolved.add("node-services");
      }
      if (changedModules.includes("web")) {
        resolved.add("web");
      }
    }
    return [...resolved];
  }

  async #captureServiceLogTails(
    appVersion: string,
    probesOrServices: readonly string[],
  ): Promise<Readonly<Record<string, string>> | undefined> {
    if (!this.#hooks.readFailedServiceLogs || probesOrServices.length === 0) {
      return undefined;
    }
    try {
      const tails = await this.#hooks.readFailedServiceLogs(probesOrServices);
      return Object.keys(tails).length > 0 ? tails : undefined;
    } catch (logReadError) {
      this.#ctx?.log.warn("release_orchestrator.service_log_read_failed", {
        appVersion,
        failedProbes: probesOrServices,
        error:
          logReadError instanceof Error
            ? logReadError.message
            : String(logReadError),
      });
      return undefined;
    }
  }

  async #handleShutdownAbort(
    store: BundleStoreModule,
    details: {
      readonly version: string;
      readonly requiresWriteFence: boolean;
      readonly switchStarted: boolean;
      readonly writeFenceEnabled: boolean;
      readonly dbBackupFile: string | undefined;
      readonly reason: string;
    },
  ): Promise<void> {
    this.#ctx?.log.info("release_orchestrator.aborted_by_shutdown", {
      appVersion: details.version,
      switchStarted: details.switchStarted,
      requiresWriteFence: details.requiresWriteFence,
      hasDbBackup: Boolean(details.dbBackupFile),
      reason: redactServiceLogText(details.reason),
    });
    if (!details.switchStarted) {
      if (details.writeFenceEnabled) {
        await store.clearUpgradeWriteFence().catch(() => undefined);
      }
    } else if (details.requiresWriteFence) {
      // Preserve `pending.json` (marked `abortedByShutdown: true`) and
      // `upgrade-write-fence` so the next launch restores the pre-upgrade DB
      // dump cleanly without adding the healthy release to `denylist.json`.
      await store
        .beginPending({
          appVersion: details.version,
          releaseFile: `releases/${details.version}/release.json`,
          updatedAt: new Date().toISOString(),
          ...(details.dbBackupFile
            ? { dbBackupFile: details.dbBackupFile }
            : {}),
          abortedByShutdown: true,
        })
        .catch(() => undefined);
    } else {
      if (details.writeFenceEnabled) {
        await store.clearUpgradeWriteFence().catch(() => undefined);
      }
      await store.clearPending().catch(() => undefined);
    }
    this.#setState({ kind: "idle" });
  }

  #performRollback(
    failedVersion: string,
    previousRelease: LocalReleaseDescriptor | undefined,
    changedModules: readonly BundleModuleId[],
    stage: "migrate" | "healthcheck" | "crash-watchdog",
    reason: string,
    dbBackupFile?: string,
    rollbackSafe = true,
    failedServices: readonly string[] = [],
    serviceLogTails?: Readonly<Record<string, string>>,
    writeFenceActive = false,
    skipDenylist = false,
  ): Promise<{ readonly manualRecoveryBlocked: boolean }> {
    const run = this.#performRollbackInner(
      failedVersion,
      previousRelease,
      changedModules,
      stage,
      reason,
      dbBackupFile,
      rollbackSafe,
      failedServices,
      serviceLogTails,
      writeFenceActive,
      skipDenylist,
    ).finally(() => {
      if (this.#activeRollback === run) this.#activeRollback = undefined;
    });
    this.#activeRollback = run;
    return run;
  }

  async #performRollbackInner(
    failedVersion: string,
    previousRelease: LocalReleaseDescriptor | undefined,
    changedModules: readonly BundleModuleId[],
    stage: "migrate" | "healthcheck" | "crash-watchdog",
    reason: string,
    dbBackupFile?: string,
    rollbackSafe = true,
    failedServices: readonly string[] = [],
    serviceLogTails?: Readonly<Record<string, string>>,
    writeFenceActive = false,
    skipDenylist = false,
  ): Promise<{ readonly manualRecoveryBlocked: boolean }> {
    const ctx = this.#ctx!;
    const store = ctx.get<BundleStoreModule>("BundleStore");
    const isPreCommit = stage === "migrate" || stage === "healthcheck";
    const resolvedFailedServices =
      failedServices.length > 0
        ? [...failedServices]
        : this.#resolveFailedServices([], changedModules);
    const sanitizedReason = redactServiceLogText(reason);

    // Safety invariant: NEVER run automated pg_restore after commit
    // (`crash-watchdog`), because live user writes may have occurred after the
    // release was committed. If the committed migration was also irreversible
    // (`rollbackSafe === false`), halt automatic rollback rather than running
    // older incompatible binaries against the migrated schema, and preserve
    // `dbBackupFile` for explicit manual recovery.
    if (!isPreCommit && !rollbackSafe) {
      const manualReason = `${sanitizedReason} (non-rollbackSafe schema already committed; automatic DB restore suppressed to prevent data loss)`;
      ctx.log.error("release_orchestrator.manual_recovery_required", {
        failedVersion,
        restoredVersion: failedVersion,
        previousVersion: previousRelease?.appVersion,
        stage,
        changedModules,
        failedServices: resolvedFailedServices,
        reason: manualReason,
        ...(serviceLogTails ? { serviceLogTails } : {}),
        rollbackSafe,
        ...(dbBackupFile ? { dbBackupFile } : {}),
        dbRestored: false,
        manualRecoveryRequired: true,
        denylisted: true,
      });
      await store.addDenylist({
        appVersion: failedVersion,
        failedAt: new Date().toISOString(),
        stage,
        reason: sanitizedReason,
      });
      await appendRollbackHistory(store.home, {
        timestamp: new Date().toISOString(),
        failedVersion,
        restoredVersion: failedVersion,
        stage,
        changedModules,
        failedServices: resolvedFailedServices,
        reason: manualReason,
        ...(serviceLogTails ? { serviceLogTails } : {}),
        rollbackSafe,
        ...(dbBackupFile ? { dbBackupFile } : {}),
        dbRestored: false,
        manualRecoveryRequired: true,
        denylisted: true,
      }).catch((err) => {
        ctx.log.warn("release_orchestrator.rollback_history_write_failed", {
          error: err instanceof Error ? err.message : String(err),
        });
      });
      this.#stagedVersion = undefined;
      const notice: RollbackNotice = {
        fromVersion: failedVersion,
        toVersion: failedVersion,
        reason: manualReason,
        manualRecoveryRequired: true,
        ...(dbBackupFile ? { dbBackupFile } : {}),
      };
      this.#completedUpdate = undefined;
      this.#rollbackNotice = notice;
      this.#state = { kind: "rolled_back", notice };
      ctx.bus.emit(
        "release.rolled_back",
        notice.fromVersion,
        notice.toVersion,
        notice.reason,
      );
      ctx.bus.emit("update.changed", "rolled_back");
      return { manualRecoveryBlocked: true };
    }

    ctx.log.warn("release_orchestrator.rolling_back", {
      failedVersion,
      previousVersion: previousRelease?.appVersion,
      stage,
      failedServices: resolvedFailedServices,
      reason: sanitizedReason,
    });
    this.#hooks.onProgress?.({
      stage: "rolling_back",
      percent: 55,
      tone: "rollback",
      version: failedVersion,
      targetVersion: previousRelease?.appVersion,
    });
    let dbRestored = false;
    let dbRestoreFailed = false;
    let blockBootForManualRecovery = false;
    let restoreRestartFailed = false;
    let restoreFailedProbes: readonly string[] = [];
    let releaseRecoveryGuard: (() => void) | void = undefined;
    try {
      releaseRecoveryGuard = await this.#hooks.suspendAutoRecovery?.(
        `rollback:${failedVersion}`,
      );
      if (isPreCommit && dbBackupFile && this.#hooks.restoreDatabase) {
        // Stop new backend processes FIRST (while the write fence remains
        // active) so atomic restore never collides with live DB connections
        // from a running new TeamHub process.
        if (this.#hooks.stopServicesBeforeBackup) {
          await this.#hooks
            .stopServicesBeforeBackup(["teamhub", "node-services"])
            .catch((stopErr) => {
              ctx.log.warn(
                "release_orchestrator.rollback_stop_services_failed",
                {
                  failedVersion,
                  error:
                    stopErr instanceof Error
                      ? stopErr.message
                      : String(stopErr),
                },
              );
            });
        }
        try {
          // After a reboot during an interrupted pre-commit upgrade, PostgreSQL
          // is not running yet; start only PostgreSQL (never TeamHub or
          // node-services) before attempting the database restore.
          if (this.#hooks.ensureDatabaseRunning) {
            await this.#hooks.ensureDatabaseRunning();
          }
          await this.#hooks.restoreDatabase(dbBackupFile);
          dbRestored = true;
        } catch (err) {
          dbRestoreFailed = true;
          ctx.log.warn("release_orchestrator.db_restore_failed", {
            error: redactServiceLogText(
              err instanceof Error ? err.message : String(err),
            ),
          });
        }
      }
      const restoredPtr = await store.rollbackToPrevious(
        failedVersion,
        stage,
        sanitizedReason,
        {
          keepPending: true,
          ...(skipDenylist ? { skipDenylist: true } : {}),
        },
      );
      // Fail closed when restoring a non-rollbackSafe pre-commit DB backup
      // failed: never start older incompatible services against the un-restored
      // V2 database, and keep `upgrade-write-fence` + `pending.json` on disk so
      // subsequent boots cannot bypass manual recovery.
      blockBootForManualRecovery = dbRestoreFailed && !rollbackSafe;
      if (blockBootForManualRecovery) {
        ctx.log.error("release_orchestrator.manual_recovery_blocked", {
          failedVersion,
          previousVersion: previousRelease?.appVersion,
          stage,
          rollbackSafe,
          ...(dbBackupFile ? { dbBackupFile } : {}),
          writeFencePreserved: writeFenceActive,
        });
      } else {
        if (!this.#shuttingDown) {
          if (previousRelease) {
            await this.#hooks
              .restartServices(previousRelease, changedModules)
              .catch((err) => {
                restoreRestartFailed = true;
                ctx.log.warn("release_orchestrator.rollback_restart_failed", {
                  failedVersion,
                  targetVersion: previousRelease.appVersion,
                  error: redactServiceLogText(
                    err instanceof Error ? err.message : String(err),
                  ),
                });
              });
          } else if (this.#hooks.restoreBaselineServices) {
            await this.#hooks
              .restoreBaselineServices(changedModules)
              .catch((err) => {
                restoreRestartFailed = true;
                ctx.log.warn("release_orchestrator.baseline_restore_failed", {
                  failedVersion,
                  error: redactServiceLogText(
                    err instanceof Error ? err.message : String(err),
                  ),
                });
              });
          }
        }
        if (writeFenceActive) {
          await store.clearUpgradeWriteFence().catch(() => undefined);
          writeFenceActive = false;
        }
        await store.clearPending().catch(() => undefined);
        if (
          !this.#shuttingDown &&
          (previousRelease || this.#hooks.restoreBaselineServices)
        ) {
          const watchdog = ctx.get<HealthWatchdogModule>("HealthWatchdog");
          const restoreProbes = this.#hooks.buildHealthProbes(
            previousRelease,
            changedModules,
          );
          if (restoreProbes.length > 0) {
            const restoreHealth = await watchdog
              .waitForHealthy(restoreProbes, {
                timeoutMs: this.#hooks.healthGateTimeoutMs,
                intervalMs: this.#hooks.healthGateIntervalMs,
                signal: this.#shutdownController.signal,
              })
              .catch(() => ({
                ok: false as const,
                aborted: false as const,
                failedProbes: restoreProbes.map((probe) => probe.name),
              }));
            if (!restoreHealth.ok && !restoreHealth.aborted) {
              restoreFailedProbes = restoreHealth.failedProbes;
              ctx.log.error("release_orchestrator.rollback_target_unhealthy", {
                failedVersion,
                restoredVersion: previousRelease?.appVersion ?? "baseline",
                failedProbes: restoreHealth.failedProbes,
              });
            }
          }
        }
      }
      this.#stagedVersion = undefined;
      const restoredVersion =
        restoredPtr?.appVersion ??
        previousRelease?.appVersion ??
        (this.#hooks.restoreBaselineServices ? "baseline" : "previous");
      const manualRecoveryRequired =
        dbRestoreFailed ||
        restoreRestartFailed ||
        restoreFailedProbes.length > 0;
      const notice: RollbackNotice = {
        fromVersion: failedVersion,
        toVersion: restoredVersion,
        reason: sanitizedReason,
        ...(manualRecoveryRequired ? { manualRecoveryRequired: true } : {}),
        ...(manualRecoveryRequired && dbBackupFile ? { dbBackupFile } : {}),
      };
      ctx.log.warn("release_orchestrator.rolled_back", {
        failedVersion,
        restoredVersion,
        stage,
        changedModules,
        failedServices: resolvedFailedServices,
        reason: sanitizedReason,
        ...(serviceLogTails ? { serviceLogTails } : {}),
        rollbackSafe,
        ...(dbBackupFile ? { dbBackupFile } : {}),
        dbRestored,
        manualRecoveryRequired,
        ...(restoreFailedProbes.length > 0 ? { restoreFailedProbes } : {}),
        denylisted: !skipDenylist,
      });
      await appendRollbackHistory(store.home, {
        timestamp: new Date().toISOString(),
        failedVersion,
        restoredVersion,
        stage,
        changedModules,
        failedServices: resolvedFailedServices,
        reason: sanitizedReason,
        ...(serviceLogTails ? { serviceLogTails } : {}),
        rollbackSafe,
        ...(dbBackupFile ? { dbBackupFile } : {}),
        dbRestored,
        manualRecoveryRequired,
        denylisted: !skipDenylist,
      }).catch((err) => {
        ctx.log.warn("release_orchestrator.rollback_history_write_failed", {
          error: err instanceof Error ? err.message : String(err),
        });
      });
      this.#completedUpdate = undefined;
      this.#rollbackNotice = notice;
      this.#state = { kind: "rolled_back", notice };
      ctx.bus.emit(
        "release.rolled_back",
        notice.fromVersion,
        notice.toVersion,
        notice.reason,
      );
      ctx.bus.emit("update.changed", "rolled_back");
      if (blockBootForManualRecovery) {
        const blockReason = `Automatic database restore failed for non-rollbackSafe upgrade ${failedVersion}; manual recovery from ${dbBackupFile ?? "backup"} is required before starting local services.`;
        await this.#hooks.onManualRecoveryBlocked?.(blockReason, dbBackupFile);
      } else {
        this.#hooks.onProgress?.({
          stage: "rolled_back",
          percent: 100,
          tone: "rollback",
          version: failedVersion,
          targetVersion: notice.toVersion,
        });
        const rollbackPauseMs = this.#hooks.rollbackPauseMs ?? 900;
        if (!this.#shuttingDown && rollbackPauseMs > 0) {
          await delay(rollbackPauseMs);
        }
        if (!this.#shuttingDown) {
          await this.#hooks.onRollbackComplete?.(notice);
        }
      }
      return { manualRecoveryBlocked: blockBootForManualRecovery };
    } finally {
      try {
        if (!blockBootForManualRecovery) {
          if (writeFenceActive) {
            await store.clearUpgradeWriteFence().catch(() => undefined);
          }
          await store.clearPending().catch(() => undefined);
        }
      } finally {
        releaseRecoveryGuard?.();
      }
    }
  }

  #setState(state: OrchestratorState): void {
    this.#state = state;
    this.#ctx?.bus.emit("update.changed", state.kind);
  }
}
