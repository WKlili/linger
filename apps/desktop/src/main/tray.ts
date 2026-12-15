import {
  Menu,
  Tray,
  app,
  dialog,
  nativeImage,
  nativeTheme,
  type MenuItemConstructorOptions,
  type NativeImage,
} from "electron";

import mark16 from "../../resources/tray/mark-16.png";
import mark32 from "../../resources/tray/mark-32.png";
import tile16 from "../../resources/tray/tile-16.png";
import tile32 from "../../resources/tray/tile-32.png";
import type { BundleUpdaterModule } from "./bundle-updater.js";
import type {
  ComputerDaemonModule,
  ComputerUseApp,
} from "./computer-daemon.js";
import { configuredUpdateFeedUrl } from "./config.js";
import type { DiagnosticsModule } from "./diagnostics.js";
import { diagnosticsDialogs } from "./diagnostics-dialogs.js";
import { sendWithPrompts } from "./diagnostics-upload.js";
import { EnrollmentError, type EnrollmentModule } from "./enrollment.js";
import { DESKTOP_FLAVOR } from "./flavor.js";
import type { LanguageModule } from "./language.js";
import type { Module, ModuleContext } from "./modules.js";
import type { PowerGuardModule } from "./power-guard.js";
import type { ReleaseOrchestratorModule } from "./release-orchestrator.js";
import type { SetupWindowModule } from "./setup-window.js";
import type { StatusModule, StatusTone } from "./status.js";
import {
  renderComputerUseBadgeIcon,
  renderTrayIcon,
  type TrayArtwork,
} from "./tray-icon.js";
import {
  trayMenu,
  type TrayAction,
  type TrayMenuItem,
  type TrayUpdateState,
} from "./tray-menu.js";
import { probeLinuxStatusNotifierHost } from "./linux-tray-probe.js";
import { trayMessages } from "./tray.messages.js";
import {
  checkDesktopUpdates,
  installDesktopUpdate,
  mergeDesktopUpdateState,
  shellUpdateView,
  toTrayUpdateState,
} from "./update-state.js";
import type { UpdaterModule } from "./updater.js";
import type { WindowManagerModule } from "./window-manager.js";

export interface TrayOptions {
  // Owned by the app lifecycle.
  readonly quit: () => void;
  // Linux-only probe for a registered StatusNotifierHost; defaults to
  // probing org.kde.StatusNotifierWatcher over the session D-Bus.
  readonly probeLinuxTray?: typeof probeLinuxStatusNotifierHost;
}

const BUSY_FRAME_MS = 400;

const ARTWORK: Record<number, TrayArtwork> = {
  1: { mark: Buffer.from(mark16), tile: Buffer.from(tile16) },
  2: { mark: Buffer.from(mark32), tile: Buffer.from(tile32) },
};

const FLAVOR_ACCENT =
  DESKTOP_FLAVOR.id === "stable" ? undefined : ("canary" as const);

const icon = (
  tone: StatusTone,
  frame: number,
  computerUseActive: boolean,
  darkMenuBar: boolean,
): NativeImage => {
  const isMac = process.platform === "darwin";
  const useTemplate = isMac && !computerUseActive && !FLAVOR_ACCENT;
  const image = nativeImage.createEmpty();
  for (const scale of [1, 2]) {
    image.addRepresentation({
      scaleFactor: scale,
      buffer: renderTrayIcon({
        tone,
        frame,
        size: 16 * scale,
        template: isMac,
        artwork: ARTWORK[scale]!,
        computerUseActive,
        darkMenuBar,
        ...(FLAVOR_ACCENT ? { flavorAccent: FLAVOR_ACCENT } : {}),
      }),
    });
  }
  if (useTemplate) image.setTemplateImage(true);
  return image;
};

const computerUseBadgeIcon = (): NativeImage => {
  const image = nativeImage.createEmpty();
  for (const scale of [1, 2]) {
    image.addRepresentation({
      scaleFactor: scale,
      buffer: renderComputerUseBadgeIcon(16 * scale),
    });
  }
  return image;
};

// GTK aborts the process when a tray or menu is created without a display.
const headless = (): boolean =>
  app.commandLine.getSwitchValue("ozone-platform") === "headless";

// The system tray. The same menu opens from the title bar status.
export class TrayModule implements Module {
  readonly name = "Tray";
  readonly dependsOn = [
    "ComputerDaemon",
    "Status",
    "PowerGuard",
    "WindowManager",
    "Enrollment",
    "SetupWindow",
    "Updater",
    "Diagnostics",
    "Language",
  ];
  readonly #options: TrayOptions;
  #ctx: ModuleContext | undefined;
  #tray: Tray | undefined;
  #started = false;
  #frame = 0;
  #animation: NodeJS.Timeout | undefined;
  readonly #icons = new Map<string, NativeImage>();
  #computerUseBadge: NativeImage | undefined;
  readonly #unsubscribe: (() => void)[] = [];

  constructor(options: TrayOptions) {
    this.#options = options;
  }

  async start(ctx: ModuleContext): Promise<void> {
    this.#ctx = ctx;
    this.#started = false;
    const setup = ctx.get<SetupWindowModule>("SetupWindow");
    try {
      if (headless()) throw new Error("No display");
      this.#tray = new Tray(this.#icon());
      this.#tray.setToolTip(DESKTOP_FLAVOR.displayName);
      // Windows and Linux open the window on click; macOS shows the menu.
      if (process.platform !== "darwin")
        this.#tray.on("click", () => setup.showApp());
    } catch (error) {
      ctx.log.warn("tray.unavailable", { error: String(error) });
    }
    this.#started = true;
    const onThemeUpdated = (): void => {
      if (this.#computerUseApps().length > 0 || FLAVOR_ACCENT) this.#refresh();
    };
    nativeTheme.on("updated", onThemeUpdated);
    this.#unsubscribe.push(
      ctx.bus.on("status.changed", () => this.#refresh()),
      ctx.bus.on("computer_use.changed", () => this.#refresh()),
      ctx.bus.on("power.changed", () => this.#refresh()),
      ctx.bus.on("update.changed", () => this.#refresh()),
      ctx.bus.on("bundle.update_changed", () => this.#refresh()),
      ctx.bus.on("language.changed", () => this.#refresh()),
      () => nativeTheme.off("updated", onThemeUpdated),
    );
    this.#refresh();
  }

  async stop(): Promise<void> {
    this.#started = false;
    for (const off of this.#unsubscribe.splice(0)) off();
    clearInterval(this.#animation);
    this.#tray?.destroy();
    this.#tray = undefined;
  }

  // Live check for whether a visible system tray can reopen a hidden window.
  // Probed on demand rather than cached at startup so Linux sessions that start
  // Linger before the panel/AppIndicator extension (or toggle the panel later)
  // always observe current StatusNotifierHost availability.
  async checkAvailable(): Promise<boolean> {
    if (this.#started && !this.#tray) return false;
    if (process.platform !== "linux") return true;
    try {
      const probe =
        this.#options.probeLinuxTray ?? probeLinuxStatusNotifierHost;
      const status = await probe();
      if (status === "registered") return true;
      this.#ctx?.log.warn("tray.linux_host_unavailable", { reason: status });
    } catch {
      this.#ctx?.log.warn("tray.linux_host_unavailable", {
        reason: "probe_failed",
      });
    }
    return false;
  }

  #status() {
    return this.#ctx!.get<StatusModule>("Status").current();
  }

  #computerUseApps(): readonly ComputerUseApp[] {
    return this.#ctx!.get<ComputerDaemonModule>(
      "ComputerDaemon",
    ).computerUseApps();
  }

  #badge(): NativeImage {
    this.#computerUseBadge ??= computerUseBadgeIcon();
    return this.#computerUseBadge;
  }

  #refresh(): void {
    const tone = this.#status().tone;
    const computerUseActive = this.#computerUseApps().length > 0;
    const animate =
      tone === "busy" && !computerUseActive && process.platform !== "darwin";
    if (animate && !this.#animation) {
      this.#animation = setInterval(() => {
        this.#frame = (this.#frame + 1) % 3;
        this.#tray?.setImage(this.#icon());
      }, BUSY_FRAME_MS);
    } else if (!animate && this.#animation) {
      clearInterval(this.#animation);
      this.#animation = undefined;
      this.#frame = 0;
    }
    if (!this.#tray) return;
    this.#tray.setImage(this.#icon());
    this.#tray.setToolTip(
      DESKTOP_FLAVOR.id === "stable"
        ? this.#t(trayMessages.tooltip, { status: this.#status().label })
        : `${DESKTOP_FLAVOR.displayName} \u00b7 ${this.#status().label}`,
    );
    this.#tray.setContextMenu(this.#menu());
  }

  get #t() {
    return this.#ctx!.get<LanguageModule>("Language").t;
  }

  #icon(): NativeImage {
    const tone = this.#status().tone;
    const computerUseActive = this.#computerUseApps().length > 0;
    const darkMenuBar = nativeTheme.shouldUseDarkColors;
    const frame =
      tone === "busy" && !computerUseActive && process.platform !== "darwin"
        ? this.#frame
        : 0;
    const key = `${tone}:${frame}:${computerUseActive ? 1 : 0}:${darkMenuBar ? 1 : 0}`;
    let image = this.#icons.get(key);
    if (!image) {
      image = icon(tone, frame, computerUseActive, darkMenuBar);
      this.#icons.set(key, image);
    }
    return image;
  }

  #optional<T extends Module>(name: string): T | undefined {
    try {
      return this.#ctx!.get<T>(name);
    } catch {
      return undefined;
    }
  }

  #mergedUpdateState(): TrayUpdateState {
    const shellRawState = this.#ctx!.get<UpdaterModule>("Updater").state();
    const bundleUpdater = this.#optional<BundleUpdaterModule>("BundleUpdater");
    return toTrayUpdateState(
      mergeDesktopUpdateState({
        shellState: shellUpdateView(shellRawState),
        orchestratorState: this.#optional<ReleaseOrchestratorModule>(
          "ReleaseOrchestrator",
        )?.state(),
        bundleState: bundleUpdater?.state(),
        bundleLastCheckSucceeded: bundleUpdater?.lastCheckSucceeded(),
        hasCustomV2Feed: Boolean(
          configuredUpdateFeedUrl(this.#ctx!.config.get()),
        ),
      }),
      shellRawState,
    );
  }

  #menu(): Menu {
    const power = this.#ctx!.get<PowerGuardModule>("PowerGuard");
    const status = this.#status();
    const update = this.#mergedUpdateState();
    const items = trayMenu(
      {
        status,
        preventSleep: power.alwaysOn(),
        enrolled: !!this.#ctx!.config.get().computerId,
        computerUseApps: this.#computerUseApps(),
        update,
        canSendDiagnostics:
          !!this.#ctx!.get<DiagnosticsModule>("Diagnostics").uploadUrl(),
      },
      this.#t,
    );
    return Menu.buildFromTemplate(items.map((item) => this.#item(item)));
  }

  #item(item: TrayMenuItem): MenuItemConstructorOptions {
    if (item.kind === "separator") return { type: "separator" };
    if (item.kind === "label") return { label: item.label, enabled: false };
    if (item.kind === "submenu") {
      return {
        label: item.label,
        ...(item.icon === "computer-use" ? { icon: this.#badge() } : {}),
        submenu: item.items.map((child) => this.#item(child)),
      };
    }
    return {
      label: item.label,
      ...(item.checked === undefined
        ? {}
        : { type: "checkbox" as const, checked: item.checked }),
      click: () => this.#run(item.action, item.app),
    };
  }

  #run(action: TrayAction, app?: ComputerUseApp): void {
    const ctx = this.#ctx!;
    switch (action) {
      case "enroll":
        // A new computer goes through setup; a connected one re-enrolls.
        if (ctx.config.get().computerId) void this.#enroll();
        else ctx.get<SetupWindowModule>("SetupWindow").show();
        break;
      case "open":
        ctx.get<SetupWindowModule>("SetupWindow").showApp();
        break;
      case "toggle-prevent-sleep": {
        const power = ctx.get<PowerGuardModule>("PowerGuard");
        power.setAlwaysOn(!power.alwaysOn());
        break;
      }
      case "stop-computer-use-app":
        if (app)
          ctx
            .get<ComputerDaemonModule>("ComputerDaemon")
            .stopComputerUseApp(app);
        break;
      case "stop-all-computer-use":
        ctx.get<ComputerDaemonModule>("ComputerDaemon").stopAllComputerUse();
        break;
      case "install-update": {
        const updater = ctx.get<UpdaterModule>("Updater");
        const orchestrator = this.#optional<ReleaseOrchestratorModule>(
          "ReleaseOrchestrator",
        );
        const bundleUpdater =
          this.#optional<BundleUpdaterModule>("BundleUpdater");
        void installDesktopUpdate({ updater, orchestrator, bundleUpdater });
        break;
      }
      case "check-update":
        void checkDesktopUpdates({
          updater: ctx.get<UpdaterModule>("Updater"),
          bundleUpdater: this.#optional<BundleUpdaterModule>("BundleUpdater"),
        });
        break;
      case "show-logs":
      case "save-diagnostics": {
        const diagnostics = ctx.get<DiagnosticsModule>("Diagnostics");
        void (
          action === "show-logs" ? diagnostics.openLogs() : diagnostics.save()
        ).catch((error: unknown) =>
          ctx.log.warn("tray.diagnostics_failed", { error: String(error) }),
        );
        break;
      }
      case "send-diagnostics":
        void sendWithPrompts(
          ctx.get<DiagnosticsModule>("Diagnostics").sender,
          diagnosticsDialogs(
            () => ctx.get<WindowManagerModule>("WindowManager").window(),
            this.#t,
          ),
        );
        break;
      case "quit":
        this.#options.quit();
        break;
    }
  }

  async #enroll(): Promise<void> {
    const ctx = this.#ctx!;
    const windows = ctx.get<WindowManagerModule>("WindowManager");
    windows.show();
    try {
      await ctx.get<EnrollmentModule>("Enrollment").enroll();
    } catch (error) {
      ctx.log.warn("tray.enroll_failed", { error: String(error) });
      const signedOut =
        error instanceof EnrollmentError && error.code === "NOT_SIGNED_IN";
      const window = windows.window();
      const options = {
        type: "warning" as const,
        message: signedOut
          ? this.#t(trayMessages.signInFirst)
          : this.#t(trayMessages.enrollFailed),
        detail: signedOut
          ? this.#t(trayMessages.signInFirstDetail)
          : error instanceof Error
            ? error.message
            : String(error),
      };
      await (window
        ? dialog.showMessageBox(window, options)
        : dialog.showMessageBox(options));
    }
  }
}
