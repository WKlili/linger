import { app, ipcMain, type IpcMainInvokeEvent } from "electron";
import { LOCAL_MODEL_ID_PATTERN } from "@linger/service-kit/local-model-id";
import { z } from "zod";

import {
  IPC,
  type ComputerStatus,
  type DesktopSettings,
  type DesktopUpdateState,
  type DesktopVersionInfo,
  type LocalAccountSignIn,
  type WorkspaceGrantView,
} from "../shared/api.js";
import { LANGUAGES } from "../i18n/language.js";
import type { ArtifactFilesHost } from "./artifact-files.js";
import type { ArtifactFoldersHost } from "./artifact-folders.js";
import type { BundleStoreModule } from "./bundle-store.js";
import type { BundleUpdaterModule } from "./bundle-updater.js";
import type { BundledPiPrewarmHost } from "./bundled-pi-prewarm.js";
import type { ChangelogReader } from "./changelog.js";
import type { ComputerDaemonModule } from "./computer-daemon.js";
import { configuredUpdateFeedUrl, type WorkspaceGrant } from "./config.js";
import { ConnectorOAuth } from "./connector-oauth.js";
import type { DiagnosticsModule } from "./diagnostics.js";
import type { DriverUpdaterHost } from "./driver-updater.js";
import type { EnrollmentModule } from "./enrollment.js";
import type { IMessageModule } from "./imessage.js";
import type { LanguageModule } from "./language.js";
import type { LocalModelsStorageHost } from "./local-models-storage.js";
import type { LocalServerModule } from "./local-server.js";
import type { Module, ModuleContext } from "./modules.js";
import { sameOrigin } from "./navigation.js";
import type { PowerGuardModule } from "./power-guard.js";
import type { ReleaseOrchestratorModule } from "./release-orchestrator.js";
import type { SetupTelemetryHost } from "./setup-telemetry.js";
import {
  runDesktopPermissionStep,
  type DesktopPermissionHost,
} from "./system-permissions.js";
import { DEFAULT_FEED_URL } from "./update-manifest.js";
import {
  installDesktopUpdate,
  mergeDesktopUpdateState,
  shellUpdateView,
} from "./update-state.js";
import type { UpdaterModule } from "./updater.js";
import type { WindowManagerModule } from "./window-manager.js";
import type { WorkspaceGrantsModule } from "./workspace-grants.js";

const grantIdInput = z.string().min(1).max(128);
const languageInput = z.enum(LANGUAGES);
const channelInput = z.enum(["stable", "beta", "canary"]);
const changelogVersionInput = z
  .string()
  .trim()
  .min(1)
  .max(64)
  .regex(/^\d+\.\d+\.\d+(-[0-9A-Za-z][0-9A-Za-z.-]*)?$/);
const voiceWindowFrameNameInput = z.string().min(1).max(128);
const voiceWindowBoundsInput = z
  .object({
    expanded: z.boolean(),
    width: z.number().finite().int().min(240).max(4096),
    height: z.number().finite().int().min(48).max(4096),
  })
  .strict();
// The server address is not settable from the SPA: a page served by one
// server must not be able to repoint the app. It changes on app://offline.
const settingsPatchInput = z
  .object({
    displayName: z.string().min(1).max(120).optional(),
    preventSleep: z.boolean().optional(),
  })
  .strict();

const permissionId = z.enum([
  "screen_recording",
  "accessibility",
  "microphone",
]);
const permissionStepInput = z.discriminatedUnion("action", [
  z
    .object({
      action: z.literal("prompt"),
      subject: z.literal("linger"),
      permission: permissionId,
    })
    .strict(),
  z
    .object({
      action: z.literal("open_settings"),
      subject: z.enum(["linger", "computer_use"]),
      permission: permissionId,
    })
    .strict(),
  z
    .object({ action: z.literal("relaunch"), subject: z.literal("linger") })
    .strict(),
]);

const driverInstallRequestInput = z
  .object({
    gpuName: z.string().trim().min(1).max(200).optional(),
    requiredCuda: z
      .string()
      .trim()
      .regex(/^\d+(?:\.\d+){0,2}$/)
      .optional(),
    resumeModelId: z.string().trim().regex(LOCAL_MODEL_ID_PATTERN).optional(),
  })
  .strict();

const storageTargetPathInput = z
  .string()
  .min(1)
  .max(4096)
  .refine((value) => !value.includes("\0"), "Path must not contain NUL bytes");

const artifactFolderOpenInput = z
  .object({
    publicationGroupId: z
      .string()
      .trim()
      .regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/),
    rootPath: z
      .string()
      .trim()
      .min(1)
      .max(1024)
      .refine((value) => !value.includes("\0")),
    roomId: z
      .string()
      .trim()
      .regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/)
      .optional(),
  })
  .strict();

const artifactFileInput = z
  .object({
    documentId: z
      .string()
      .trim()
      .regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/),
    versionId: z
      .string()
      .trim()
      .regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/)
      .optional(),
    filename: z
      .string()
      .trim()
      .min(1)
      .max(1024)
      .refine((value) => !value.includes("\0")),
    mediaType: z.string().trim().max(256).optional(),
  })
  .strict();

const artifactFileDownloadInput = artifactFileInput
  .extend({
    saveCopy: z.boolean().optional(),
  })
  .strict();

const piPrewarmReasonInput = z.enum(["byok", "local", "pi"]);
const setupTelemetryDecisionInput = z.enum(["share", "dismiss"]);
const imessagePatchInput = z
  .object({
    enabled: z.boolean().optional(),
    // The module checks each handle; this only bounds the input.
    handles: z.array(z.string().max(320)).max(50).optional(),
  })
  .strict();
const imessageActionInput = z.enum([
  "request_automation",
  "open_full_disk_settings",
  "open_automation_settings",
  "open_messages",
  "retry_install",
  "start_pairing",
]);

const view = (grant: WorkspaceGrant): WorkspaceGrantView => ({ ...grant });

// The page learns what the tray shows; Install opens a release page itself,
// so its URL stays in the main process.
// The preload API handlers. Every call must come from a frame on
// the configured server origin; inputs are validated with zod.
export class DesktopIpcModule implements Module {
  readonly name = "DesktopIpc";
  readonly dependsOn: readonly string[];
  readonly #defaultDisplayName: string;
  readonly #shellVersion: string | undefined;
  // Whether the IMessage module runs (macOS only).
  readonly #imessage: boolean;
  // Set on macOS only.
  readonly #permissions: DesktopPermissionHost | undefined;
  readonly #driverUpdater: DriverUpdaterHost | undefined;
  readonly #localModelsStorage: LocalModelsStorageHost | undefined;
  readonly #artifactFiles: ArtifactFilesHost | undefined;
  readonly #artifactFolders: ArtifactFoldersHost | undefined;
  readonly #piPrewarmer: BundledPiPrewarmHost | undefined;
  readonly #changelog: ChangelogReader | undefined;
  readonly #setupTelemetry: SetupTelemetryHost | undefined;
  readonly #unsubscribe: (() => void)[] = [];

  constructor(options: {
    defaultDisplayName: string;
    shellVersion?: string;
    permissions?: DesktopPermissionHost;
    driverUpdater?: DriverUpdaterHost;
    localModelsStorage?: LocalModelsStorageHost;
    artifactFiles?: ArtifactFilesHost;
    artifactFolders?: ArtifactFoldersHost;
    piPrewarmer?: BundledPiPrewarmHost;
    changelog?: ChangelogReader;
    setupTelemetry?: SetupTelemetryHost;
    imessage?: boolean;
  }) {
    this.#defaultDisplayName = options.defaultDisplayName;
    this.#shellVersion = options.shellVersion;
    this.#imessage = options.imessage ?? false;
    this.dependsOn = [
      "Enrollment",
      "LocalServer",
      "PowerGuard",
      "ComputerDaemon",
      "Diagnostics",
      "WindowManager",
      "WorkspaceGrants",
      "Updater",
      "Language",
      ...(this.#imessage ? ["IMessage"] : []),
    ];
    this.#permissions = options.permissions;
    this.#driverUpdater = options.driverUpdater;
    this.#localModelsStorage = options.localModelsStorage;
    this.#artifactFiles = options.artifactFiles;
    this.#artifactFolders = options.artifactFolders;
    this.#piPrewarmer = options.piPrewarmer;
    this.#changelog = options.changelog;
    this.#setupTelemetry = options.setupTelemetry;
  }

  async start(ctx: ModuleContext): Promise<void> {
    const daemon = ctx.get<ComputerDaemonModule>("ComputerDaemon");
    const enrollment = ctx.get<EnrollmentModule>("Enrollment");
    const grants = ctx.get<WorkspaceGrantsModule>("WorkspaceGrants");
    const windows = ctx.get<WindowManagerModule>("WindowManager");
    const power = ctx.get<PowerGuardModule>("PowerGuard");
    const localServer = ctx.get<LocalServerModule>("LocalServer");
    const updater = ctx.get<UpdaterModule>("Updater");
    const language = ctx.get<LanguageModule>("Language");
    const diagnostics = ctx.get<DiagnosticsModule>("Diagnostics");

    const oauth = new ConnectorOAuth();
    ipcMain.handle(IPC.connectorOAuthPrepare, (event: IpcMainInvokeEvent) => {
      const contents = windows.webContents();
      const origin = ctx.config.get().serverUrl;
      if (
        !contents ||
        !origin ||
        event.sender !== contents ||
        event.senderFrame !== contents.mainFrame ||
        !sameOrigin(contents.getURL(), origin)
      ) {
        throw new Error("Not allowed");
      }
      return oauth.prepare((account) => {
        if (
          contents.isDestroyed() ||
          !sameOrigin(contents.getURL(), origin) ||
          contents !== windows.webContents()
        )
          return;
        windows.show();
        if (process.platform === "darwin") app.focus({ steal: true });
        contents.send(IPC.connectorOAuthReturn, account);
      });
    });
    this.#unsubscribe.push(() => {
      ipcMain.removeHandler(IPC.connectorOAuthPrepare);
      oauth.stop();
    });

    const status = (): ComputerStatus => {
      const computerId = ctx.config.get().computerId;
      return {
        bridge: daemon.connection(),
        runtime: daemon.state(),
        ...(computerId ? { computerId } : {}),
        activeOperations: daemon.running(),
        preventSleep: power.active(),
      };
    };
    const settings = (): DesktopSettings => {
      const config = ctx.config.get();
      return {
        serverUrl: config.serverUrl ?? "",
        displayName: config.displayName ?? this.#defaultDisplayName,
        preventSleep: power.alwaysOn(),
      };
    };
    const handle = (
      channel: string,
      handler: (...args: unknown[]) => unknown,
    ): void => {
      ipcMain.handle(channel, (event: IpcMainInvokeEvent, ...args) => {
        const serverUrl = ctx.config.get().serverUrl;
        const origin = event.senderFrame?.origin;
        if (!serverUrl || !origin || !sameOrigin(origin, serverUrl)) {
          ctx.log.warn("ipc.rejected_origin", { channel });
          throw new Error("Not allowed");
        }
        return handler(...args);
      });
      this.#unsubscribe.push(() => ipcMain.removeHandler(channel));
    };

    handle(IPC.computerStatus, () => status());
    handle(IPC.computerEnroll, () => enrollment.enroll());
    handle(IPC.computerUnenroll, () => enrollment.unenroll());
    handle(IPC.workspacePick, async () => {
      const grant = await grants.pick();
      return grant ? view(grant) : null;
    });
    handle(IPC.workspaceList, () => grants.list().map(view));
    handle(IPC.workspaceRevoke, (grantId) => {
      grants.revoke(grantIdInput.parse(grantId));
    });
    handle(IPC.settingsGet, () => settings());
    handle(IPC.settingsSet, (patch) => {
      const parsed = settingsPatchInput.parse(patch);
      const before = settings().displayName;
      if (parsed.displayName !== undefined) {
        ctx.config.update({ displayName: parsed.displayName });
        // The daemon announces the name; a new name restarts it when idle.
        if (settings().displayName !== before) ctx.bus.emit("computer.renamed");
      }
      if (parsed.preventSleep !== undefined)
        power.setAlwaysOn(parsed.preventSleep);
      return settings();
    });

    // The handler already checked that the caller is the window's server, so
    // only the window's server needs to be the installed one.
    handle(IPC.localAccountAvailable, () => localServer.servesWindow());
    handle(IPC.localServerOwned, () => localServer.ownsWindow());
    handle(IPC.localAccountSignIn, async (): Promise<LocalAccountSignIn> => {
      try {
        await localServer.signInWithAccount();
        ctx.log.info("local_server.account_signed_in", {});
        return { ok: true };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        ctx.log.warn("local_server.account_sign_in_failed", { error: message });
        return { ok: false, message };
      }
    });
    handle(IPC.localAccountSyncEmail, async (): Promise<void> => {
      try {
        await localServer.syncAccountEmail();
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        ctx.log.warn("local_server.account_email_sync_failed", {
          error: message,
        });
      }
    });
    handle(
      IPC.localAccountSyncPassword,
      async (password: unknown): Promise<void> => {
        if (typeof password !== "string" || !password) return;
        try {
          await localServer.syncAccountPassword(password);
        } catch (error) {
          const message =
            error instanceof Error ? error.message : String(error);
          ctx.log.warn("local_server.account_password_sync_failed", {
            error: message,
          });
        }
      },
    );

    // The language picked in the page's Settings, for the shell's own text.
    handle(IPC.languageSet, (tag) => {
      language.choose(languageInput.parse(tag));
    });
    handle(IPC.voiceWindowSetBounds, (frameName, bounds) =>
      windows.setVoiceWindowBounds(
        voiceWindowFrameNameInput.parse(frameName),
        voiceWindowBoundsInput.parse(bounds),
      ),
    );
    // The same save as the tray's; the page learns only whether it worked.
    handle(IPC.diagnosticsSave, async () => {
      try {
        await diagnostics.save();
      } catch (error) {
        ctx.log.warn("ipc.diagnostics_failed", { error: String(error) });
        throw error;
      }
    });
    const optionalModule = <T extends Module>(name: string): T | undefined => {
      try {
        return ctx.get<T>(name);
      } catch {
        return undefined;
      }
    };
    const bundleStore = optionalModule<BundleStoreModule>("BundleStore");
    const bundleUpdater = optionalModule<BundleUpdaterModule>("BundleUpdater");
    const orchestrator = optionalModule<ReleaseOrchestratorModule>(
      "ReleaseOrchestrator",
    );

    const mergedUpdateState = (): DesktopUpdateState =>
      mergeDesktopUpdateState({
        shellState: shellUpdateView(
          updater.state(),
          updater.downloadProgress?.(),
        ),
        orchestratorState: orchestrator?.state(),
        bundleState: bundleUpdater?.state(),
        bundleLastCheckSucceeded: bundleUpdater?.lastCheckSucceeded(),
        hasCustomV2Feed: Boolean(configuredUpdateFeedUrl(ctx.config.get())),
      });

    const versionInfo = async (): Promise<DesktopVersionInfo> => {
      const cfg = ctx.config.get();
      const current = await bundleStore?.readCurrent();
      const notice = orchestrator?.rollbackNotice();
      const shellVersion = this.#shellVersion ?? app.getVersion();
      return {
        shellVersion,
        appVersion: current?.appVersion ?? shellVersion,
        channel: cfg.updateChannel ?? "stable",
        ...(cfg.lastSeenChangelogVersion
          ? { lastSeenChangelogVersion: cfg.lastSeenChangelogVersion }
          : {}),
        ...(notice ? { rollbackNotice: notice } : {}),
      };
    };

    handle(IPC.updateState, () => mergedUpdateState());
    handle(IPC.updateInstall, async () => {
      await installDesktopUpdate({ updater, orchestrator, bundleUpdater });
    });
    handle(IPC.updateCheck, async () => {
      await Promise.all([updater.check(), bundleUpdater?.check()]);
    });
    handle(IPC.updateInfo, () => versionInfo());
    handle(IPC.updateSetChannel, async (channel) => {
      const parsed = channelInput.parse(channel);
      ctx.config.update({ updateChannel: parsed });
      void bundleUpdater?.check();
      return versionInfo();
    });
    handle(IPC.updateReloadPage, () => {
      windows.webContents()?.reloadIgnoringCache();
    });
    handle(IPC.updateDismissRollback, () => {
      orchestrator?.dismissRollbackNotice();
    });
    handle(IPC.updateChangelog, async () => {
      if (!this.#changelog) return null;
      const cfg = ctx.config.get();
      return this.#changelog.getChangelog({
        feedUrl: configuredUpdateFeedUrl(cfg) ?? DEFAULT_FEED_URL,
        channel: cfg.updateChannel ?? "stable",
      });
    });
    handle(IPC.updateMarkChangelogSeen, async (version) => {
      const parsed = changelogVersionInput.parse(version);
      ctx.config.update({ lastSeenChangelogVersion: parsed });
      return versionInfo();
    });

    const permissions = this.#permissions;
    if (permissions)
      handle(IPC.permissionAct, (step) =>
        runDesktopPermissionStep(permissions, permissionStepInput.parse(step)),
      );

    const driverUpdater = this.#driverUpdater;
    if (driverUpdater) {
      handle(IPC.driverUpdateCapabilities, () => driverUpdater.capabilities());
      handle(IPC.driverUpdateOpenNvidiaApp, () =>
        driverUpdater.openNvidiaApp(),
      );
      handle(IPC.driverUpdateOpenDownload, () =>
        driverUpdater.openOfficialDownload(),
      );
      handle(IPC.driverUpdateOpenGuide, () => driverUpdater.openGuide());
      handle(IPC.driverUpdateInstallState, () => driverUpdater.installState());
      handle(IPC.driverUpdateStartInstall, (request) =>
        driverUpdater.startInstall(driverInstallRequestInput.parse(request)),
      );
      handle(IPC.driverUpdateClearState, () => {
        driverUpdater.clearInstallState();
      });
    }

    const handleMainFrame = (
      channel: string,
      handler: (...args: unknown[]) => unknown,
    ): void => {
      ipcMain.handle(channel, (event: IpcMainInvokeEvent, ...args) => {
        const serverUrl = ctx.config.get().serverUrl;
        const origin = event.senderFrame?.origin;
        const contents = windows.webContents();
        if (
          !serverUrl ||
          !origin ||
          !sameOrigin(origin, serverUrl) ||
          !contents ||
          !contents.mainFrame ||
          event.sender !== contents ||
          event.senderFrame !== contents.mainFrame
        ) {
          ctx.log.warn("ipc.rejected_origin", { channel });
          throw new Error("Not allowed");
        }
        return handler(...args);
      });
      this.#unsubscribe.push(() => ipcMain.removeHandler(channel));
    };

    handleMainFrame(IPC.voiceWindowShowMain, () => {
      windows.show();
      if (process.platform === "darwin") app.focus({ steal: true });
    });

    const localModelsStorage = this.#localModelsStorage;
    if (localModelsStorage) {
      handleMainFrame(IPC.localModelsStorageOpenFolder, () =>
        localModelsStorage.openFolder(),
      );
      handleMainFrame(IPC.localModelsStorageRevealPath, (targetPath) => {
        const parsed = storageTargetPathInput.safeParse(targetPath);
        if (!parsed.success) {
          return { ok: false, code: "INVALID_PATH" } as const;
        }
        return localModelsStorage.revealPath(parsed.data);
      });
    }

    const artifactFolders = this.#artifactFolders;
    if (artifactFolders) {
      handleMainFrame(IPC.artifactFoldersOpen, (request) => {
        const parsed = artifactFolderOpenInput.safeParse(request);
        if (!parsed.success) {
          return { ok: false, code: "INVALID_REQUEST" } as const;
        }
        return artifactFolders.openFolder(parsed.data);
      });
      if (artifactFolders.downloadZip) {
        const downloadZip = artifactFolders.downloadZip.bind(artifactFolders);
        handleMainFrame(IPC.artifactFoldersDownloadZip, (request) => {
          const parsed = artifactFolderOpenInput.safeParse(request);
          if (!parsed.success) {
            return { ok: false, code: "INVALID_REQUEST" } as const;
          }
          return downloadZip(parsed.data);
        });
      }
      if (artifactFolders.revealZip) {
        const revealZip = artifactFolders.revealZip.bind(artifactFolders);
        handleMainFrame(IPC.artifactFoldersRevealZip, (request) => {
          const parsed = artifactFolderOpenInput.safeParse(request);
          if (!parsed.success) {
            return { ok: false, code: "INVALID_REQUEST" } as const;
          }
          return revealZip(parsed.data);
        });
      }
    }

    const artifactFiles = this.#artifactFiles;
    if (artifactFiles) {
      handleMainFrame(IPC.artifactFilesOpenDefault, (request) => {
        const parsed = artifactFileInput.safeParse(request);
        if (!parsed.success) {
          return { ok: false, code: "INVALID_REQUEST" } as const;
        }
        return artifactFiles.openWithDefaultApp(parsed.data);
      });
      handleMainFrame(IPC.artifactFilesDownload, (request) => {
        const parsed = artifactFileDownloadInput.safeParse(request);
        if (!parsed.success) {
          return { ok: false, code: "INVALID_REQUEST" } as const;
        }
        return artifactFiles.downloadFile(parsed.data);
      });
      handleMainFrame(IPC.artifactFilesReveal, (request) => {
        const parsed = artifactFileInput.safeParse(request);
        if (!parsed.success) {
          return { ok: false, code: "INVALID_REQUEST" } as const;
        }
        return artifactFiles.revealInFolder(parsed.data);
      });
    }

    const piPrewarmer = this.#piPrewarmer;
    if (piPrewarmer) {
      handleMainFrame(IPC.piRuntimePrewarm, (reason) => {
        piPrewarmer.prewarm(`settings:${piPrewarmReasonInput.parse(reason)}`);
      });
    }

    const setupTelemetry = this.#setupTelemetry;
    if (setupTelemetry) {
      void setupTelemetry.recordBaselineIfMissing().catch((error) => {
        ctx.log.warn("setup_telemetry.baseline_failed", {
          error: error instanceof Error ? error.message : String(error),
        });
      });
      handleMainFrame(IPC.setupTelemetryState, () => setupTelemetry.getState());
      handleMainFrame(IPC.setupTelemetryRespond, (decision) =>
        setupTelemetry.respond(setupTelemetryDecisionInput.parse(decision)),
      );
    }

    if (this.#imessage) {
      const imessage = ctx.get<IMessageModule>("IMessage");
      handleMainFrame(IPC.imessageStatus, () => imessage.refresh());
      handleMainFrame(IPC.imessageSet, (patch) =>
        imessage.set(imessagePatchInput.parse(patch)),
      );
      handleMainFrame(IPC.imessageAct, (action) =>
        imessage.act(imessageActionInput.parse(action)),
      );
      this.#unsubscribe.push(
        ctx.bus.on("imessage.changed", (next) => {
          windows.webContents()?.send(IPC.imessageStatusEvent, next);
        }),
      );
    }

    const push = (): void => {
      windows.webContents()?.send(IPC.computerStatusEvent, status());
    };
    const pushUpdate = (): void => {
      windows.webContents()?.send(IPC.updateStateEvent, mergedUpdateState());
    };
    const pushSettings = (): void => {
      windows.webContents()?.send(IPC.settingsEvent, settings());
    };
    this.#unsubscribe.push(
      ctx.bus.on("computer.connection", push),
      ctx.bus.on("runtime.state", push),
      ctx.bus.on("runtime.activity", push),
      ctx.bus.on("power.changed", () => {
        push();
        pushSettings();
      }),
      ctx.bus.on("computer.renamed", pushSettings),
      ctx.bus.on("computer.changed", push),
      ctx.bus.on("update.changed", pushUpdate),
      ctx.bus.on("update.progress", pushUpdate),
      ctx.bus.on("bundle.update_changed", pushUpdate),
      ...(driverUpdater
        ? [
            ctx.bus.on("driver-update.changed", () =>
              windows
                .webContents()
                ?.send(
                  IPC.driverUpdateInstallStateEvent,
                  driverUpdater.installState(),
                ),
            ),
          ]
        : []),
    );
  }

  async stop(): Promise<void> {
    this.#artifactFiles?.dispose();
    this.#artifactFolders?.dispose();
    for (const off of this.#unsubscribe.splice(0)) off();
  }
}
