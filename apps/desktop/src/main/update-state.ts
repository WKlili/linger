import type { DesktopUpdateState } from "../shared/api.js";
import type { BundleUpdaterState } from "./bundle-updater.js";
import type { OrchestratorState } from "./release-orchestrator.js";
import type { TrayUpdateState } from "./tray-menu.js";
import type { ShellDownloadProgress, UpdateState } from "./updater.js";

export function shellUpdateView(
  state: UpdateState,
  progress?: ShellDownloadProgress,
): DesktopUpdateState {
  if (state.kind === "available") {
    return { kind: state.kind, version: state.version };
  }
  if (
    state.kind === "downloading" &&
    progress &&
    progress.version === state.version &&
    progress.bytesTotal > 0
  ) {
    return {
      kind: "downloading",
      version: state.version,
      scope: "shell",
      progress: {
        bytesDownloaded: progress.bytesDownloaded,
        bytesTotal: progress.bytesTotal,
        changedModules: ["shell"],
      },
    };
  }
  return state;
}

const ACTIVE_SHELL_UPDATE_KINDS = new Set<DesktopUpdateState["kind"]>([
  "available",
  "downloading",
  "ready",
  "waiting",
  "installing",
]);

export interface MergeUpdateStateInput {
  readonly shellState: DesktopUpdateState;
  readonly orchestratorState?: OrchestratorState;
  readonly bundleState?: BundleUpdaterState;
  readonly bundleLastCheckSucceeded?: boolean;
  readonly hasCustomV2Feed: boolean;
}

/**
 * Merges Shell updater, V2 BundleUpdater, and V2 ReleaseOrchestrator states
 * into one canonical `DesktopUpdateState` used by both IPC and the Tray menu.
 */
export function mergeDesktopUpdateState({
  shellState,
  orchestratorState,
  bundleState,
  bundleLastCheckSucceeded,
  hasCustomV2Feed,
}: MergeUpdateStateInput): DesktopUpdateState {
  if (ACTIVE_SHELL_UPDATE_KINDS.has(shellState.kind)) return shellState;

  if (orchestratorState?.kind === "ready") {
    return {
      kind: "ready",
      version: orchestratorState.version,
      scope: orchestratorState.diff.scope,
      action: orchestratorState.diff.action,
    };
  }
  if (orchestratorState?.kind === "waiting") {
    return {
      kind: "waiting",
      version: orchestratorState.version,
      scope: orchestratorState.diff.scope,
      action: orchestratorState.diff.action,
    };
  }
  if (orchestratorState?.kind === "applying") {
    return {
      kind: "installing",
      version: orchestratorState.version,
      scope: orchestratorState.diff.scope,
      action: orchestratorState.diff.action,
    };
  }

  if (bundleState?.kind === "downloading") {
    const onlyWeb =
      bundleState.changedModules.length > 0 &&
      bundleState.changedModules.every((m) => m === "web");
    return {
      kind: "downloading",
      version: bundleState.version,
      scope: onlyWeb ? "web" : "backend",
      progress: {
        bytesDownloaded: bundleState.bytesDownloaded,
        bytesTotal: bundleState.bytesTotal,
        changedModules: bundleState.changedModules,
      },
    };
  }
  if (bundleState?.kind === "staged") {
    if (!orchestratorState) {
      const onlyWeb =
        bundleState.changedModules.length > 0 &&
        bundleState.changedModules.every((m) => m === "web");
      return {
        kind: "ready",
        version: bundleState.version,
        scope: onlyWeb ? "web" : "backend",
        action: onlyWeb ? "reload-page" : "restart-services",
      };
    }
    // Bridge the brief async handoff while ReleaseOrchestrator.onBundleStaged
    // reads the staged descriptor from disk so we never flash a transient
    // `idle` ("up to date") or expose `ready` before `applyStaged()` can run.
    // Only bridge from `idle` so a `rolled_back` state (e.g. manual recovery)
    // is never masked behind `checking`.
    if (orchestratorState.kind === "idle") {
      return { kind: "checking" };
    }
  }
  if (bundleState?.kind === "shell-required") {
    if (shellState.kind === "failed") {
      return shellState;
    }
    return {
      kind: "available",
      version: bundleState.minShellVersion,
      scope: "shell",
      action: "download-shell",
    };
  }
  if (bundleState?.kind === "checking" || shellState.kind === "checking") {
    return { kind: "checking" };
  }

  if (shellState.kind === "failed") {
    if (hasCustomV2Feed) {
      if (bundleState?.kind === "failed") {
        return { kind: "failed", error: bundleState.error };
      }
      if (bundleLastCheckSucceeded) {
        return { kind: "idle" };
      }
    }
    return shellState;
  }
  if (bundleState?.kind === "failed") {
    return { kind: "failed", error: bundleState.error };
  }
  return { kind: "idle" };
}

/**
 * Coordinates an update check through a single decision source. When
 * `bundleUpdater` actively manages local V2 updates, it inspects signed
 * `app-manifest.json` first and triggers `updater` only if a full Shell
 * upgrade is required or no Schema 3 manifest exists on the stable feed.
 * Otherwise falls back directly to `updater.check()`.
 */
export async function checkDesktopUpdates({
  updater,
  bundleUpdater,
}: {
  readonly updater: {
    check(): Promise<void>;
  };
  readonly bundleUpdater?: {
    shouldManageUpdates?(): Promise<boolean> | boolean;
    check(): Promise<void>;
  };
}): Promise<void> {
  if (bundleUpdater) {
    const managed = bundleUpdater.shouldManageUpdates
      ? await bundleUpdater.shouldManageUpdates()
      : false;
    if (managed) {
      await bundleUpdater.check();
      return;
    }
  }
  await updater.check();
}

/** Dispatches an update-install action across shell updater, V2 orchestrator, and shell-required download fallback. */
export async function installDesktopUpdate({
  updater,
  orchestrator,
  bundleUpdater,
}: {
  readonly updater: {
    state(): UpdateState;
    install(): Promise<void>;
    openDownloadPage(minShellVersion: string): Promise<void>;
  };
  readonly orchestrator?: {
    state(): OrchestratorState;
    applyStaged(): Promise<boolean>;
  };
  readonly bundleUpdater?: {
    state(): BundleUpdaterState;
  };
}): Promise<void> {
  const shellKind = updater.state().kind;
  const shellOwnsInstall =
    shellKind === "available" ||
    shellKind === "ready" ||
    shellKind === "waiting" ||
    shellKind === "installing";
  if (shellOwnsInstall) {
    await updater.install();
    return;
  }
  const orchState = orchestrator?.state();
  if (orchState?.kind === "ready" || orchState?.kind === "waiting") {
    await orchestrator!.applyStaged();
    return;
  }
  const bundleState = bundleUpdater?.state();
  if (bundleState?.kind === "shell-required") {
    await updater.openDownloadPage(bundleState.minShellVersion);
    return;
  }
  await updater.install();
}

/** Projects a merged `DesktopUpdateState` to the tray menu's view model. */
export function toTrayUpdateState(
  state: DesktopUpdateState,
  shellRawState?: UpdateState,
): TrayUpdateState {
  switch (state.kind) {
    case "available":
      return {
        kind: "available",
        version: state.version,
        url: shellRawState?.kind === "available" ? shellRawState.url : "",
        scope: state.scope ?? "shell",
      };
    case "downloading":
    case "ready":
    case "waiting":
    case "installing":
      return {
        kind: state.kind,
        version: state.version,
        scope: state.scope ?? "shell",
      };
    case "failed":
      return { kind: "failed", error: state.error };
    case "checking":
      return { kind: "checking" };
    case "idle":
      return { kind: "idle" };
  }
}
