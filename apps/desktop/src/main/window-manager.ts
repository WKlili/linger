import {
  BaseWindow,
  Menu,
  WebContentsView,
  app,
  clipboard,
  ipcMain,
  nativeImage,
  net,
  protocol,
  screen,
  session,
  shell,
  type BaseWindowConstructorOptions,
  type BrowserWindow,
  type IpcMainEvent,
  type WebContents,
} from "electron";

import geistWoff2 from "@fontsource-variable/geist/files/geist-latin-wght-normal.woff2";

import iconPng from "../../resources/icon.png";
import canaryIconPng from "../../resources/flavors/canary/icon.png";
import { localizePage } from "../i18n/page.js";
import messagesHtml from "../shell/messages.html";
import offlineHtml from "../shell/offline.html";
import { offlineMessages } from "../shell/offline.messages.js";
import titlebarHtml from "../shell/titlebar.html";
import { titlebarMessages } from "../shell/titlebar.messages.js";
import {
  SHELL_IPC,
  type ShellCommand,
  type ShellPlatform,
  type TitlebarState,
} from "../shared/shell.js";
import { IPC, type VoiceWindowBoundsResult } from "../shared/api.js";
import { attachContentContextMenu } from "./context-menu.js";
import type { DiagnosticsModule } from "./diagnostics.js";
import { diagnosticsDialogs } from "./diagnostics-dialogs.js";
import { sendWithPrompts } from "./diagnostics-upload.js";
import { DESKTOP_FLAVOR, localizeTitlebarBrand } from "./flavor.js";
import type { LanguageModule } from "./language.js";
import type { Module, ModuleContext } from "./modules.js";
import { PreviewViews } from "./preview-views.js";
import {
  OFFLINE_ORIGIN,
  PREVIEW_FRAME_PREFIX,
  SHELL_ORIGIN,
  type WindowLoadReason,
  type WindowLoadState,
  framableHeaders,
  navigationDecision,
  parseServerUrl,
  permissionAllowed,
  refusesFraming,
  sameOrigin,
  serverSwitch,
  windowLoadDecision,
  isVoiceIslandFrameName,
  isVoiceIslandInsetFrameName,
  voiceWindowRequest,
} from "./navigation.js";
import {
  type VoiceWindowKind,
  voiceIslandBounds,
  voiceIslandInset,
  voiceIslandMinSize,
  voiceIslandSupported,
  voiceWindowOptions,
  acceptVoiceWindow,
  voiceWindowPosition,
} from "./voice-window.js";

// Must run before app "ready".
export const registerAppScheme = (): void => {
  protocol.registerSchemesAsPrivileged([
    { scheme: "app", privileges: { standard: true, secure: true } },
  ]);
};

export interface MicrophoneAccessApi {
  readonly getStatus: () => string;
  readonly ask: () => Promise<boolean>;
}

export interface WindowManagerOptions {
  readonly preload: string;
  readonly shellPreload: string;
  readonly background: boolean;
  readonly localServerResumable?: (serverUrl: string) => Promise<boolean>;
  // macOS system microphone permission gate so getUserMedia asks or denies
  // instead of silently receiving zero-filled PCM buffers from CoreAudio.
  readonly microphoneAccess?: MicrophoneAccessApi;
  // Whether closing the main window should hide it to the tray (default: true).
  // When false (for example on Linux without a system tray), closing quits.
  readonly hideOnClose?: () => boolean | Promise<boolean>;
  // Requests app quit when the main window closes without a tray to hide to.
  readonly requestQuit?: () => void | Promise<void>;
}

export interface UpdatingProgressState {
  readonly title: string;
  readonly detail: string;
  readonly percent: number;
  readonly tone?: "normal" | "rollback";
}

export interface WindowBounds {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

export interface DisplayWorkArea {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

const TITLEBAR_HEIGHT = 40;
const MIN_VISIBLE_TITLEBAR_WIDTH = 300;
const DEFAULT_WINDOW_WIDTH = 1280;
const DEFAULT_WINDOW_HEIGHT = 820;
const REVEAL_FALLBACK_MS = 1_500;
const ERROR_SURFACE_PROBE_TIMEOUT_MS = 250;
// Matches both current Web builds (`data-route-error-surface`) and older Web
// builds rendering the unreachable surface before the attribute existed.
const ROUTE_ERROR_SURFACE_PROBE = `Boolean(document.querySelector('[data-route-error-surface], main.unreachable-stage[data-state]:not([data-state="recovered"])'))`;
const CANVAS = "#f6f6f6";
const COMMANDS = new Set<ShellCommand>(["minimize", "maximize", "close"]);

function toInt(value: number): number {
  const rounded = Math.round(value);
  return rounded === 0 ? 0 : rounded;
}

function isValidRect(rect: WindowBounds | DisplayWorkArea): boolean {
  return (
    Number.isFinite(rect.x) &&
    Number.isFinite(rect.y) &&
    Number.isFinite(rect.width) &&
    Number.isFinite(rect.height) &&
    rect.width > 0 &&
    rect.height > 0
  );
}

function isTitlebarReachableOnArea(
  bounds: WindowBounds,
  area: DisplayWorkArea,
): boolean {
  const overlapX =
    Math.min(bounds.x + bounds.width, area.x + area.width) -
    Math.max(bounds.x, area.x);
  return (
    overlapX >= Math.min(bounds.width, MIN_VISIBLE_TITLEBAR_WIDTH) &&
    bounds.y >= area.y &&
    bounds.y + Math.min(bounds.height, TITLEBAR_HEIGHT) <= area.y + area.height
  );
}

function intersectionArea(bounds: WindowBounds, area: DisplayWorkArea): number {
  const overlapX =
    Math.min(bounds.x + bounds.width, area.x + area.width) -
    Math.max(bounds.x, area.x);
  const overlapY =
    Math.min(bounds.y + bounds.height, area.y + area.height) -
    Math.max(bounds.y, area.y);
  return overlapX > 0 && overlapY > 0 ? overlapX * overlapY : 0;
}

// Keeps the window reachable when saved bounds point at an unplugged or
// resized display while preserving deliberate off-edge and multi-monitor positions.
export function clampWindowBounds(
  bounds: WindowBounds,
  workAreas: readonly DisplayWorkArea[],
  primaryWorkArea?: DisplayWorkArea,
): WindowBounds {
  const validAreas = workAreas.filter(isValidRect);
  if (validAreas.length === 0) return bounds;
  const validPrimary =
    primaryWorkArea && isValidRect(primaryWorkArea)
      ? primaryWorkArea
      : undefined;
  const boundsValid = isValidRect(bounds);
  if (boundsValid) {
    const preserved =
      validAreas.length === 1
        ? bounds.width <= validAreas[0]!.width &&
          bounds.height <= validAreas[0]!.height &&
          isTitlebarReachableOnArea(bounds, validAreas[0]!)
        : validAreas.some((area) => isTitlebarReachableOnArea(bounds, area));
    if (preserved) return bounds;
  }
  let target: DisplayWorkArea | undefined;
  if (boundsValid) {
    let bestArea = 0;
    for (const area of validAreas) {
      const areaOverlap = intersectionArea(bounds, area);
      if (areaOverlap > bestArea) {
        bestArea = areaOverlap;
        target = area;
      }
    }
  }
  target ??= validPrimary ?? validAreas[0]!;
  const source = boundsValid
    ? bounds
    : {
        x: target.x,
        y: target.y,
        width: DEFAULT_WINDOW_WIDTH,
        height: DEFAULT_WINDOW_HEIGHT,
      };
  const width = Math.max(1, toInt(Math.min(source.width, target.width)));
  const height = Math.max(1, toInt(Math.min(source.height, target.height)));
  const x = toInt(
    Math.min(Math.max(source.x, target.x), target.x + target.width - width),
  );
  const y = toInt(
    Math.min(Math.max(source.y, target.y), target.y + target.height - height),
  );
  return { x, y, width, height };
}

const chrome = (platform: NodeJS.Platform): BaseWindowConstructorOptions => {
  if (platform === "darwin")
    return {
      titleBarStyle: "hiddenInset",
      trafficLightPosition: { x: 14, y: 13 },
    };
  if (platform === "win32")
    return {
      titleBarStyle: "hidden",
      titleBarOverlay: {
        color: CANVAS,
        symbolColor: "#404040",
        height: TITLEBAR_HEIGHT - 1,
      },
    };
  return { frame: false };
};

// The offline page's code for an address it shows its own message for.
const INVALID_SERVER = "invalid-server";

const html = (body: string): Response =>
  new Response(body, {
    headers: { "content-type": "text/html; charset=utf-8" },
  });

// macOS keeps the native traffic lights over a full-height SPA, which leaves
// room for them (see the preload); elsewhere a desktop-owned title bar sits on
// top of the SPA.
const drawsTitlebar = (platform: NodeJS.Platform): boolean =>
  platform !== "darwin";

// Strip query and hash so tokens or room fragments never reach logs.
const sanitizeTargetUrl = (rawUrl: string): string => {
  try {
    const parsed = new URL(rawUrl);
    return `${parsed.origin}${parsed.pathname}`;
  } catch {
    return "";
  }
};

const ASSET_SCRIPT_RE = /<script\b[^>]*\bsrc=["'](\/assets\/[^"']+)["']/gi;
const ASSET_LINK_RE = /<link\b[^>]*>/gi;
const LINK_REL_RE = /\brel=["'](?:modulepreload|stylesheet)["']/i;
const LINK_HREF_RE = /\bhref=["'](\/assets\/[^"']+)["']/i;

const extractAssetPaths = (documentHtml: string): string[] => {
  const paths = new Set<string>();
  for (const match of documentHtml.matchAll(ASSET_SCRIPT_RE)) {
    if (match[1]) paths.add(match[1]);
  }
  for (const match of documentHtml.matchAll(ASSET_LINK_RE)) {
    const tag = match[0];
    if (!LINK_REL_RE.test(tag)) continue;
    const href = LINK_HREF_RE.exec(tag)?.[1];
    if (href) paths.add(href);
  }
  return [...paths];
};

// The main window. Native window controls stay native (macOS
// traffic lights, the Windows caption overlay); Linux gets drawn controls.
// Closing hides to the tray when available, or quits when no tray can reopen it.
export class WindowManagerModule implements Module {
  readonly name = "WindowManager";
  readonly dependsOn = ["Config", "Language"];
  readonly #options: WindowManagerOptions;
  #ctx: ModuleContext | undefined;
  #window: BaseWindow | undefined;
  #titlebar: WebContentsView | undefined;
  #content: WebContentsView | undefined;
  #quitting = false;
  #handlingClose = false;
  #openFromSetupAt: number | undefined;
  #pendingTargetOrigin: string | undefined;
  #showingShellPage: WindowLoadState["showingShellPage"] = "none";
  #loadFailed = false;
  #loadFailureSeq = 0;
  #loadStartedAt: number | undefined;
  #lastLoadReason: WindowLoadReason | undefined;
  #pendingShow = false;
  #revealTimer: NodeJS.Timeout | undefined;
  #updatingProgress: UpdatingProgressState | undefined;
  #updatingPageLoaded = false;
  // Tracks the active floating voice window, when there is one.
  #voiceWindow:
    | {
        readonly child: BrowserWindow;
        readonly close: () => void;
        readonly frameName: string;
        readonly inset: number;
        readonly kind: VoiceWindowKind;
      }
    | undefined;
  #microphonePrompt: Promise<boolean> | undefined;
  readonly #previews = new PreviewViews({
    window: () => this.#window,
    content: () => this.#content,
    serverUrl: () => this.#serverUrl(),
    warn: (event, fields) => this.#ctx?.log.warn(event, fields),
  });
  readonly #unsubscribe: (() => void)[] = [];

  constructor(options: WindowManagerOptions) {
    this.#options = options;
  }

  async start(ctx: ModuleContext): Promise<void> {
    this.#ctx = ctx;
    this.#secureSession();
    protocol.handle("app", (request) => this.#serveApp(request));
    const onState = (event: IpcMainEvent | Electron.IpcMainInvokeEvent) =>
      this.#fromTitlebar(event);
    ipcMain.handle(SHELL_IPC.state, (event) => {
      if (!onState(event)) throw new Error("Not allowed");
      return this.#titlebarState();
    });
    ipcMain.on(SHELL_IPC.command, (event, name: unknown) => {
      if (!onState(event) || !COMMANDS.has(name as ShellCommand)) return;
      this.#command(name as ShellCommand);
    });
    const onDisplayChange = (): void => this.#ensureWindowOnScreen();
    screen?.on?.("display-removed", onDisplayChange);
    screen?.on?.("display-metrics-changed", onDisplayChange);
    this.#unsubscribe.push(
      () => screen?.off?.("display-removed", onDisplayChange),
      () => screen?.off?.("display-metrics-changed", onDisplayChange),
      this.#previews.register(),
      () => ipcMain.removeHandler(SHELL_IPC.state),
      () => ipcMain.removeAllListeners(SHELL_IPC.command),
      // The title bar's button labels are filled in when it loads.
      ctx.bus.on("language.changed", () =>
        this.#titlebar?.webContents.reload(),
      ),
    );
    if (!this.#options.background) this.show();
  }

  async stop(): Promise<void> {
    this.#quitting = true;
    this.#clearRevealTimer();
    for (const off of this.#unsubscribe.splice(0)) off();
    protocol.unhandle("app");
    this.#window?.destroy();
    this.#window = undefined;
  }

  // Lets the next close really close the window and hides it immediately so
  // explicit quit feels instant while local services finish shutting down.
  prepareQuit(): void {
    this.#quitting = true;
    this.hide();
    this.#voiceWindow?.close();
  }

  window(): BaseWindow | undefined {
    return this.#window;
  }

  webContents(): WebContents | undefined {
    return this.#content?.webContents;
  }

  // Programmatically resizes the frameless Voice Mode capsule without toggling
  // native user resizability (transparent Electron windows stay resizable: false).
  // Returns whether the OS applied the requested bounds together with the
  // window's measured dimensions so the SPA never assumes a silent resize.
  setVoiceWindowBounds(
    frameName: string,
    bounds: {
      readonly expanded: boolean;
      readonly height: number;
      readonly width: number;
    },
  ): VoiceWindowBoundsResult {
    const active = this.#voiceWindow;
    if (
      !active ||
      active.frameName !== frameName ||
      active.kind !== "island" ||
      active.child.isDestroyed()
    )
      return { applied: false };
    const current = active.child.getBounds();
    const { workArea } = screen.getDisplayMatching(current);
    const next = voiceIslandBounds(current, bounds, workArea, active.inset);
    const min = voiceIslandMinSize(bounds.expanded, workArea, active.inset);
    active.child.setMinimumSize(min.width, min.height);
    active.child.setBounds(next);
    const actual =
      typeof active.child.getContentBounds === "function"
        ? active.child.getContentBounds()
        : active.child.getBounds();
    // Allow small physical-pixel DPI rounding variance (e.g. 125%/150% on Windows).
    const applied =
      Math.abs(actual.width - next.width) <= 4 &&
      Math.abs(actual.height - next.height) <= 4;
    return {
      applied,
      bounds: { width: actual.width, height: actual.height },
    };
  }

  markOpenFromSetup(): void {
    const contents = this.#content?.webContents;
    const target = this.#serverUrl();
    if (
      target &&
      contents &&
      !contents.isDestroyed() &&
      !contents.isLoading() &&
      !this.#loadFailed &&
      this.#showingShellPage === "none" &&
      sameOrigin(contents.getURL(), target)
    ) {
      this.#openFromSetupAt = undefined;
      this.#ctx?.log.info("local_server.timing", {
        step: "open_linger_to_load",
        ms: 0,
      });
      return;
    }
    this.#openFromSetupAt = Date.now();
  }

  // Transitions from the Setup completion screen into the main window. If a
  // background preloaded window failed to load or landed on a Web route error
  // surface while hidden, reloads it before revealing instead of exposing a
  // dead error screen.
  async openFromSetup(): Promise<void> {
    if (!this.#ctx || this.#quitting) return;
    const window = this.#window;
    const contents = this.#content?.webContents;
    const target = this.#serverUrl();
    if (
      !window ||
      window.isDestroyed() ||
      !contents ||
      contents.isDestroyed()
    ) {
      this.markOpenFromSetup();
      this.show();
      return;
    }
    const hidden = this.#isWindowHidden(window);
    const loadedTarget =
      Boolean(target) &&
      !this.#loadFailed &&
      this.#showingShellPage === "none" &&
      !contents.isLoading() &&
      sameOrigin(contents.getURL(), target!);
    const loadingTarget =
      Boolean(target) &&
      !this.#loadFailed &&
      this.#showingShellPage === "none" &&
      contents.isLoading() &&
      ((this.#pendingTargetOrigin !== undefined &&
        sameOrigin(this.#pendingTargetOrigin, target!)) ||
        sameOrigin(contents.getURL(), target!));

    if (loadingTarget) {
      this.#openFromSetupAt = Date.now();
      if (hidden) {
        this.#pendingShow = true;
        this.#scheduleRevealFallback();
        if (process.env.LINGER_NO_FOCUS !== "1") {
          contents.focus();
        }
        return;
      }
      this.show();
      return;
    }

    if (target && !loadedTarget) {
      this.#openFromSetupAt = Date.now();
      this.#reloadForShow(hidden);
      return;
    }

    if (loadedTarget && (await this.#isShowingRouteErrorSurface(contents))) {
      if (
        !this.#ctx ||
        this.#quitting ||
        this.#window !== window ||
        window.isDestroyed()
      ) {
        return;
      }
      this.#ctx.log.info("window.preloaded_error_surface_reloaded", {
        target: sanitizeTargetUrl(contents.getURL()),
      });
      this.#openFromSetupAt = Date.now();
      this.#reloadForShow(this.#isWindowHidden(window));
      return;
    }

    if (
      !this.#ctx ||
      this.#quitting ||
      this.#window !== window ||
      window.isDestroyed()
    ) {
      return;
    }
    this.markOpenFromSetup();
    this.show();
  }

  show(): void {
    if (!this.#ctx || this.#quitting) return;
    if (this.#window) {
      if (
        this.#isWindowHidden(this.#window) &&
        this.#serverUrl() &&
        (this.#showingShellPage === "offline" ||
          (this.#showingShellPage === "none" && this.#loadFailed))
      ) {
        this.#reloadForShow(true);
        return;
      }
      this.#pendingShow = false;
      this.#clearRevealTimer();
      const wasMinimized = this.#window.isMinimized();
      if (wasMinimized) this.#window.restore();
      this.#ensureWindowOnScreen({ allowWhileMinimized: wasMinimized });
      if (process.env.LINGER_NO_FOCUS === "1") {
        this.#window.showInactive();
      } else {
        this.#window.show();
        this.#window.focus();
      }
      return;
    }
    this.#pendingShow = true;
    this.#ensureWindow();
    this.#scheduleRevealFallback();
    this.#loadConfiguredServer("boot");
    if (process.env.LINGER_NO_FOCUS !== "1") {
      this.#content?.webContents.focus();
    }
  }

  #isWindowHidden(window: BaseWindow): boolean {
    return typeof window.isVisible === "function" ? !window.isVisible() : false;
  }

  #reloadForShow(hidden: boolean): void {
    if (hidden) {
      this.#pendingShow = true;
      this.#scheduleRevealFallback();
      this.#loadConfiguredServer("retry");
      if (process.env.LINGER_NO_FOCUS !== "1") {
        this.#content?.webContents.focus();
      }
      return;
    }
    this.#loadConfiguredServer("retry");
    this.show();
  }

  async #isShowingRouteErrorSurface(contents: WebContents): Promise<boolean> {
    if (contents.isDestroyed()) return false;
    let timer: NodeJS.Timeout | undefined;
    try {
      const probe = Promise.resolve(
        contents.executeJavaScript(ROUTE_ERROR_SURFACE_PROBE),
      )
        .then((result) => result === true)
        .catch(() => false);
      const timeout = new Promise<boolean>((resolve) => {
        timer = setTimeout(
          () => resolve(false),
          ERROR_SURFACE_PROBE_TIMEOUT_MS,
        );
        timer.unref?.();
      });
      return await Promise.race([probe, timeout]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }

  hide(): void {
    this.#pendingShow = false;
    this.#clearRevealTimer();
    if (this.#window && !this.#window.isDestroyed()) this.#window.hide();
  }

  // Warms the default session HTTP cache with `/` HTML and `/assets/*` bundles
  // without mutating cookies or mounting a DOM.
  async prewarmAssets(origin: string): Promise<void> {
    const base = parseServerUrl(origin);
    if (!base) return;
    try {
      const response = await net.fetch(`${base}/`, {
        credentials: "omit",
      });
      if (!response.ok) return;
      const assets = extractAssetPaths(await response.text());
      await Promise.allSettled(
        assets.map(async (assetPath) => {
          const assetResponse = await net.fetch(
            new URL(assetPath, base).toString(),
            {
              credentials: "omit",
            },
          );
          await assetResponse.arrayBuffer();
        }),
      );
    } catch {
      // Best-effort cache warming; failures do not affect window loading.
    }
  }

  // Creates the hidden window and loads the enrolled server in the background
  // so opening the main window reveals an already-rendered SPA immediately.
  preloadAuthenticated(origin: string): void {
    const serverUrl = this.#serverUrl();
    if (
      !serverUrl ||
      !sameOrigin(serverUrl, origin) ||
      !this.#ctx?.config.get().computerId
    )
      return;
    if (!this.#window) {
      this.#pendingShow = false;
      this.#ensureWindow();
    }
    this.#navigateToServer(origin, { reason: "prewarm" });
  }

  #clampBounds(bounds: WindowBounds): WindowBounds {
    const displays = screen?.getAllDisplays?.() ?? [];
    const workAreas = displays
      .map((display) => display?.workArea)
      .filter((area): area is DisplayWorkArea => Boolean(area));
    const primaryWorkArea = screen?.getPrimaryDisplay?.()?.workArea;
    return clampWindowBounds(bounds, workAreas, primaryWorkArea);
  }

  #ensureWindowOnScreen(options?: {
    readonly allowWhileMinimized?: boolean;
  }): void {
    const window = this.#window;
    if (
      !window ||
      window.isDestroyed() ||
      (!options?.allowWhileMinimized && window.isMinimized()) ||
      window.isMaximized() ||
      window.isFullScreen?.()
    ) {
      return;
    }
    const current = window.getNormalBounds();
    const clamped = this.#clampBounds(current);
    if (!isValidRect(clamped)) return;
    if (
      clamped.x === current.x &&
      clamped.y === current.y &&
      clamped.width === current.width &&
      clamped.height === current.height
    ) {
      return;
    }
    window.setBounds(clamped);
    this.#ctx!.config.update({ window: clamped });
  }

  #ensureWindow(): void {
    if (this.#window) return;
    const saved = this.#ctx!.config.get().window;
    const bounds = saved ? this.#clampBounds(saved) : undefined;
    const window = new BaseWindow({
      ...(bounds ?? {
        width: DEFAULT_WINDOW_WIDTH,
        height: DEFAULT_WINDOW_HEIGHT,
      }),
      minWidth: 800,
      minHeight: 560,
      show: false,
      title: DESKTOP_FLAVOR.displayName,
      backgroundColor: CANVAS,
      icon: nativeImage.createFromBuffer(
        Buffer.from(DESKTOP_FLAVOR.id === "canary" ? canaryIconPng : iconPng),
      ),
      ...chrome(process.platform),
    });
    const titlebar = drawsTitlebar(process.platform)
      ? new WebContentsView({
          webPreferences: {
            preload: this.#options.shellPreload,
            contextIsolation: true,
            sandbox: true,
            nodeIntegration: false,
            spellcheck: false,
          },
        })
      : undefined;
    titlebar?.setBackgroundColor(CANVAS);
    const content = new WebContentsView({
      webPreferences: {
        preload: this.#options.preload,
        contextIsolation: true,
        sandbox: true,
        nodeIntegration: false,
        webSecurity: true,
        spellcheck: false,
      },
    });
    content.setBackgroundColor("#ffffff");
    if (titlebar) window.contentView.addChildView(titlebar);
    window.contentView.addChildView(content);
    this.#window = window;
    this.#titlebar = titlebar;
    this.#content = content;

    let lastLayoutWidth = -1;
    let lastLayoutHeight = -1;
    let htmlFullScreen = false;
    let lastLayoutHtmlFullScreen = false;
    const layout = (): void => {
      if (window.isDestroyed()) return;
      const viewBounds =
        typeof window.contentView.getBounds === "function"
          ? window.contentView.getBounds()
          : undefined;
      const contentBounds = window.getContentBounds();
      let width =
        viewBounds && viewBounds.width > 0
          ? viewBounds.width
          : contentBounds.width;
      let height =
        viewBounds && viewBounds.height > 0
          ? viewBounds.height
          : contentBounds.height;
      // On Linux X11 with frameless CSD windows, GNOME can briefly include
      // _GTK_FRAME_EXTENTS in window/content bounds while maximizing before
      // clearing the extents; cap maximized layout to the display's workArea.
      if (
        process.platform === "linux" &&
        window.isMaximized() &&
        !window.isFullScreen?.()
      ) {
        const workArea = screen?.getDisplayMatching?.(
          window.getBounds(),
        )?.workArea;
        if (workArea && workArea.width > 0 && workArea.height > 0) {
          width = Math.min(width, workArea.width);
          height = Math.min(height, workArea.height);
        }
      }
      if (width <= 0 || height <= 0) return;
      if (
        width === lastLayoutWidth &&
        height === lastLayoutHeight &&
        htmlFullScreen === lastLayoutHtmlFullScreen
      )
        return;
      lastLayoutWidth = width;
      lastLayoutHeight = height;
      lastLayoutHtmlFullScreen = htmlFullScreen;
      const top =
        titlebar && !htmlFullScreen ? Math.min(TITLEBAR_HEIGHT, height) : 0;
      titlebar?.setVisible?.(!htmlFullScreen);
      titlebar?.setBounds(
        htmlFullScreen
          ? { x: 0, y: 0, width: 0, height: 0 }
          : { x: 0, y: 0, width, height: top },
      );
      content.setBounds({
        x: 0,
        y: top,
        width,
        height: Math.max(0, height - top),
      });
    };
    const setHtmlFullScreen = (active: boolean): void => {
      if (htmlFullScreen === active) return;
      htmlFullScreen = active;
      if (
        process.platform === "darwin" &&
        !window.isDestroyed() &&
        typeof window.setWindowButtonVisibility === "function"
      ) {
        window.setWindowButtonVisibility(!active);
      }
      scheduleLayout();
    };
    const layoutTimers = new Set<ReturnType<typeof setTimeout>>();
    const clearLayoutTimers = (): void => {
      for (const timer of layoutTimers) clearTimeout(timer);
      layoutTimers.clear();
    };
    // GNOME X11 can emit `resize` before CSD frame extents update and settle
    // the final window size after `maximize`/`unmaximize` without a second
    // `resize`; re-check on `contentView` bounds-changed and after WM settle.
    const scheduleLayout = (): void => {
      layout();
      clearLayoutTimers();
      for (const delayMs of [50, 150, 300]) {
        const timer = setTimeout(() => {
          layoutTimers.delete(timer);
          layout();
        }, delayMs);
        timer.unref?.();
        layoutTimers.add(timer);
      }
    };
    layout();
    window.contentView.on?.("bounds-changed", layout);
    content.webContents.on("enter-html-full-screen", () =>
      setHtmlFullScreen(true),
    );
    content.webContents.on("leave-html-full-screen", () =>
      setHtmlFullScreen(false),
    );
    content.webContents.on("did-navigate", () => setHtmlFullScreen(false));
    content.webContents.on("render-process-gone", () =>
      setHtmlFullScreen(false),
    );
    window.on("leave-full-screen", () => {
      // BaseWindow + WebContentsView does not automatically exit DOM fullscreen
      // when OS fullscreen is exited via Ctrl+Cmd+F / F11 / menu bar.
      if (htmlFullScreen && !content.webContents.isDestroyed()) {
        void content.webContents
          .executeJavaScript(
            "if (document.fullscreenElement) void document.exitFullscreen().catch(() => {});",
          )
          .catch(() => undefined);
      }
      setHtmlFullScreen(false);
    });
    for (const event of [
      "maximize",
      "unmaximize",
      "enter-full-screen",
      "leave-full-screen",
      "focus",
      "blur",
    ] as const)
      window.on(event as "focus", () => this.#pushState());
    for (const event of ["unmaximize", "leave-full-screen", "restore"] as const)
      window.on(event as "restore", () => this.#ensureWindowOnScreen());
    for (const event of [
      "resize",
      "resized",
      "maximize",
      "unmaximize",
      "enter-full-screen",
      "leave-full-screen",
      "restore",
      "show",
    ] as const)
      window.on(event as "resize", scheduleLayout);
    // Keyboard focus belongs to the page, not the title bar: only hand it over
    // when the title bar holds focus so other child views (such as link
    // previews) keep their keyboard focus across window switches.
    if (titlebar) {
      const focusContent = (): void => {
        if (!content.webContents.isDestroyed()) content.webContents.focus();
      };
      window.on("focus", () => {
        if (
          !titlebar.webContents.isDestroyed() &&
          titlebar.webContents.isFocused()
        )
          focusContent();
      });
      titlebar.webContents.on("focus", focusContent);
    }

    if (titlebar) this.#guardTitlebar(titlebar.webContents);
    this.#guardContent(content.webContents);
    window.on("close", (event) => {
      this.#pendingShow = false;
      this.#clearRevealTimer();
      const { x, y, width, height } = window.getNormalBounds();
      this.#ctx!.config.update({ window: { x, y, width, height } });
      if (this.#quitting) return;
      event.preventDefault();
      if (this.#handlingClose) return;
      const hideDecision = this.#options.hideOnClose?.() ?? true;
      if (typeof hideDecision === "boolean") {
        if (hideDecision) {
          window.hide();
          return;
        }
        this.#quitFromClose(window);
        return;
      }
      this.#handlingClose = true;
      void hideDecision
        .catch(() => false)
        .then(async (shouldHide) => {
          if (this.#quitting || window.isDestroyed()) return;
          if (shouldHide) {
            window.hide();
            return;
          }
          await this.#quitFromCloseInner(window);
        })
        .finally(() => {
          this.#handlingClose = false;
        });
    });
    window.on("closed", () => {
      clearLayoutTimers();
      this.#voiceWindow?.close();
      this.#previews.closeAll();
      titlebar?.webContents.close();
      content.webContents.close();
      if (this.#window === window) {
        this.#clearRevealTimer();
        this.#window = undefined;
        this.#titlebar = undefined;
        this.#content = undefined;
        this.#pendingTargetOrigin = undefined;
        this.#showingShellPage = "none";
        this.#loadFailed = false;
        this.#pendingShow = false;
        this.#handlingClose = false;
      }
    });

    void titlebar?.webContents
      .loadURL(`${SHELL_ORIGIN}/titlebar`)
      .catch(() => undefined);
  }

  #quitFromClose(window: BaseWindow): void {
    const pending = this.#quitFromCloseInner(window);
    if (pending) {
      this.#handlingClose = true;
      void pending.finally(() => {
        this.#handlingClose = false;
      });
    }
  }

  #quitFromCloseInner(window: BaseWindow): Promise<void> | undefined {
    if (this.#options.requestQuit) {
      const result = this.#options.requestQuit();
      return result instanceof Promise ? result : undefined;
    }
    if (!window.isDestroyed()) {
      this.#quitting = true;
      window.close();
    }
    return undefined;
  }

  #scheduleRevealFallback(): void {
    this.#clearRevealTimer();
    const timer = setTimeout(() => {
      this.#revealTimer = undefined;
      this.#revealIfPending();
    }, REVEAL_FALLBACK_MS);
    timer.unref?.();
    this.#revealTimer = timer;
  }

  #clearRevealTimer(): void {
    if (!this.#revealTimer) return;
    clearTimeout(this.#revealTimer);
    this.#revealTimer = undefined;
  }

  #revealIfPending(): void {
    this.#clearRevealTimer();
    if (!this.#pendingShow || !this.#window || this.#window.isDestroyed())
      return;
    this.#pendingShow = false;
    const wasMinimized = this.#window.isMinimized();
    if (wasMinimized) this.#window.restore();
    this.#ensureWindowOnScreen({ allowWhileMinimized: wasMinimized });
    if (process.env.LINGER_NO_FOCUS === "1") {
      this.#window.showInactive();
    } else {
      this.#window.show();
      this.#window.focus();
    }
  }

  // Points the app at another server; false when the address is invalid.
  // `movedFrom` names the origin the same server answered at before (the
  // installer moved this computer's server off a taken port): the window
  // follows it as `server.moved`, which keeps this computer's enrollment,
  // instead of `server.changed`, which drops it.
  setServer(
    value: string,
    movedFrom?: string,
    options?: { reason?: WindowLoadReason },
  ): boolean {
    const serverUrl = parseServerUrl(value);
    if (!serverUrl) return false;
    const ctx = this.#ctx!;
    const previous = ctx.config.get().serverUrl;
    const { moved, changed } = serverSwitch(previous, serverUrl, movedFrom);
    const reason: WindowLoadReason =
      options?.reason ?? (moved ? "port_moved" : "server_changed");
    const decision = windowLoadDecision(
      this.#loadState(),
      previous,
      serverUrl,
      { ...(movedFrom !== undefined ? { movedFrom } : {}), reason },
    );
    if (
      decision.action === "noop" &&
      previous !== undefined &&
      !sameOrigin(previous, serverUrl)
    ) {
      return true;
    }
    if (serverUrl !== previous) ctx.config.update({ serverUrl });
    if (moved) ctx.bus.emit("server.moved", movedFrom!, serverUrl);
    if (changed) ctx.bus.emit("server.changed", serverUrl);
    // During re-setup ("Set Up Again" / "Back to Setup"), the existing main
    // window stays hidden until enroll() and awaitAgents() finish; defer
    // hidden `local_ready` navigation so `preloadAuthenticated()` owns it.
    const deferHiddenLocalReady =
      reason === "local_ready" &&
      this.#window !== undefined &&
      !this.#window.isDestroyed() &&
      this.#isWindowHidden(this.#window) &&
      !this.#pendingShow;
    if (!deferHiddenLocalReady) {
      setImmediate(() => {
        this.#navigateToServer(serverUrl, {
          ...(movedFrom !== undefined ? { movedFrom } : {}),
          reason,
        });
      });
    }
    return true;
  }

  loadServer(reason: WindowLoadReason = "retry"): void {
    this.#loadConfiguredServer(reason);
  }

  #loadConfiguredServer(reason: WindowLoadReason): void {
    const serverUrl = this.#serverUrl();
    if (!serverUrl) {
      this.#loadOffline();
      return;
    }
    this.#navigateToServer(serverUrl, { reason });
  }

  #loadState(): WindowLoadState {
    const contents = this.#content?.webContents;
    const currentUrl =
      contents && !contents.isDestroyed()
        ? contents.getURL() || undefined
        : undefined;
    return {
      ...(currentUrl ? { currentUrl } : {}),
      ...(this.#pendingTargetOrigin
        ? { pendingTargetOrigin: this.#pendingTargetOrigin }
        : {}),
      showingShellPage: this.#showingShellPage,
      loadFailed: this.#loadFailed,
    };
  }

  #navigateToServer(
    targetOrigin: string,
    options: { movedFrom?: string; reason: WindowLoadReason },
  ): void {
    const contents = this.#content?.webContents;
    if (!contents || contents.isDestroyed()) return;
    const decision = windowLoadDecision(
      this.#loadState(),
      this.#serverUrl(),
      targetOrigin,
      options,
    );
    if (decision.action === "noop" || !decision.targetUrl) return;
    this.#loadFailureSeq += 1;
    this.#pendingTargetOrigin = new URL(decision.targetUrl).origin;
    this.#showingShellPage = "none";
    this.#updatingProgress = undefined;
    this.#updatingPageLoaded = false;
    this.#loadFailed = false;
    this.#loadStartedAt = Date.now();
    this.#lastLoadReason = decision.reason;
    void contents.loadURL(decision.targetUrl).catch(() => undefined);
  }

  // While the services on this computer restart on a new version; the
  // server's own pages would fail until they are back.
  showUpdating(): void {
    this.#updatingProgress = undefined;
    this.#updatingPageLoaded = false;
    this.#loadLocal("updating", "1");
  }

  // Shows the minimal centered updating view on `app://offline/?updating=1`
  // and pushes subsequent stage updates in-place without reloading the page.
  showUpdatingProgress(progress: UpdatingProgressState): void {
    const normalized: UpdatingProgressState = {
      title: progress.title,
      detail: progress.detail,
      percent: Math.max(0, Math.min(100, Math.round(progress.percent))),
      tone: progress.tone === "rollback" ? "rollback" : "normal",
    };
    this.#updatingProgress = normalized;
    const contents = this.#content?.webContents;
    if (!contents || contents.isDestroyed()) return;
    if (
      this.#updatingPageLoaded &&
      this.#showingShellPage === "starting" &&
      contents.getURL().startsWith(OFFLINE_ORIGIN)
    ) {
      this.#pushUpdatingProgress(contents, normalized);
      return;
    }
    this.#updatingPageLoaded = false;
    this.#loadFailureSeq += 1;
    this.#pendingTargetOrigin = undefined;
    this.#showingShellPage = "starting";
    this.#loadFailed = false;
    const url = new URL(`${OFFLINE_ORIGIN}/`);
    url.searchParams.set("updating", "1");
    url.searchParams.set("title", normalized.title);
    url.searchParams.set("detail", normalized.detail);
    url.searchParams.set("percent", String(normalized.percent));
    url.searchParams.set("tone", normalized.tone ?? "normal");
    void contents.loadURL(url.toString()).catch(() => undefined);
  }

  #pushUpdatingProgress(
    contents: WebContents,
    progress: UpdatingProgressState,
  ): void {
    if (contents.isDestroyed()) return;
    const script = `window.__lingerSetUpdateProgress?.(${JSON.stringify(progress)})`;
    void contents.executeJavaScript(script).catch(() => undefined);
  }

  // While the services on this computer start again after the app or the
  // computer restarted.
  showStarting(): void {
    this.#updatingProgress = undefined;
    this.#updatingPageLoaded = false;
    this.#loadLocal("starting", "1");
  }

  // The services on this computer did not start; Try Again starts them again.
  showStartFailed(reason: string): void {
    this.#updatingProgress = undefined;
    this.#updatingPageLoaded = false;
    this.#loadLocal("failed", reason);
  }

  #loadLocal(mode: "updating" | "starting" | "failed", value: string): void {
    this.#loadFailureSeq += 1;
    this.#pendingTargetOrigin = undefined;
    this.#showingShellPage = mode === "failed" ? "start-failed" : "starting";
    this.#loadFailed = mode === "failed";
    const url = new URL(`${OFFLINE_ORIGIN}/`);
    url.searchParams.set(mode, value);
    // Send Diagnostics shows only while a diagnostics server is set up.
    if (
      mode === "failed" &&
      this.#ctx!.get<DiagnosticsModule>("Diagnostics").uploadUrl()
    )
      url.searchParams.set("send", "1");
    void this.#content?.webContents
      .loadURL(url.toString())
      .catch(() => undefined);
  }

  #serverUrl(): string | undefined {
    return this.#ctx!.config.get().serverUrl;
  }

  #loadOffline(error?: string): void {
    this.#loadFailureSeq += 1;
    this.#pendingTargetOrigin = undefined;
    this.#showingShellPage = "offline";
    this.#loadFailed = Boolean(error);
    const url = new URL(`${OFFLINE_ORIGIN}/`);
    const serverUrl = this.#serverUrl();
    if (serverUrl) url.searchParams.set("server", serverUrl);
    if (error) url.searchParams.set("error", error);
    void this.#content?.webContents
      .loadURL(url.toString())
      .catch(() => undefined);
  }

  #titlebarState(): TitlebarState {
    const window = this.#window;
    return {
      platform: process.platform as ShellPlatform,
      maximized: window?.isMaximized() ?? false,
      focused: window?.isFocused() ?? false,
    };
  }

  #pushState(): void {
    const contents = this.#titlebar?.webContents;
    if (contents && !contents.isDestroyed())
      contents.send(SHELL_IPC.stateEvent, this.#titlebarState());
  }

  #fromTitlebar(event: { sender: WebContents }): boolean {
    return (
      event.sender === this.#titlebar?.webContents &&
      event.sender.getURL().startsWith(`${SHELL_ORIGIN}/`)
    );
  }

  #command(name: ShellCommand): void {
    const window = this.#window;
    if (!window) return;
    switch (name) {
      case "minimize":
        window.minimize();
        break;
      case "maximize":
        if (window.isMaximized()) window.unmaximize();
        else window.maximize();
        break;
      case "close":
        window.close();
        break;
    }
  }

  // The title bar is a fixed local page: it never navigates or opens windows.
  #guardTitlebar(contents: WebContents): void {
    contents.on("will-navigate", (event) => event.preventDefault());
    contents.setWindowOpenHandler(() => ({ action: "deny" }));
    contents.on("will-attach-webview", (event) => event.preventDefault());
    contents.on("did-finish-load", () => this.#pushState());
  }

  #guardContent(contents: WebContents): void {
    contents.on("will-navigate", (event, url) =>
      this.#guard(event, url, contents.getURL()),
    );
    // Redirects inside frames, such as a site in the link preview panel, stay
    // in their frame.
    contents.on("will-redirect", (event) => {
      if (event.isMainFrame) this.#guard(event, event.url, contents.getURL());
    });
    // The one window the page may open: the floating voice window, which it
    // fills itself so the call stays in this page.
    contents.setWindowOpenHandler((details) => {
      if (voiceWindowRequest(details, this.#serverUrl(), contents.getURL())) {
        const kind: VoiceWindowKind =
          isVoiceIslandFrameName(details.frameName) &&
          voiceIslandSupported(process.platform)
            ? "island"
            : "recording";
        // Only apply the transparent shadow inset when the page explicitly
        // negotiated it via the `-inset` target prefix; older Web builds that
        // open the legacy `-island` target keep tight 360x48 geometry.
        const inset =
          kind === "island" && isVoiceIslandInsetFrameName(details.frameName)
            ? voiceIslandInset(process.platform)
            : 0;
        const main = this.#window;
        const workArea =
          main && !main.isDestroyed()
            ? screen.getDisplayMatching(main.getBounds()).workArea
            : undefined;
        return {
          action: "allow",
          overrideBrowserWindowOptions: {
            ...(kind === "recording" ? { backgroundColor: CANVAS } : {}),
            ...voiceWindowOptions(process.platform, kind, inset, workArea),
          },
        };
      }
      if (navigationDecision(details.url, this.#serverUrl()) !== "deny")
        this.#openExternal(details.url);
      return { action: "deny" };
    });
    contents.on("did-create-window", (child, details) => {
      const main = this.#window;
      const frameName = details?.frameName ?? "";
      const kind: VoiceWindowKind =
        isVoiceIslandFrameName(frameName) &&
        voiceIslandSupported(process.platform)
          ? "island"
          : "recording";
      const inset =
        kind === "island" && isVoiceIslandInsetFrameName(frameName)
          ? voiceIslandInset(process.platform)
          : 0;
      const close = acceptVoiceWindow(
        child,
        contents,
        this.#voiceWindow?.close,
        process.platform,
        [
          ...(main && !main.isDestroyed()
            ? [[main, ["show", "restore", "focus"]] as const]
            : []),
          [
            screen,
            ["display-added", "display-removed", "display-metrics-changed"],
          ],
        ],
        () => {
          if (!contents.isDestroyed())
            contents.send(IPC.voiceWindowClosed, frameName);
        },
      );
      if (!close) return;
      const tracked = { child, close, frameName, inset, kind };
      this.#voiceWindow = tracked;
      if (main && !main.isDestroyed()) {
        const { workArea } = screen.getDisplayMatching(main.getBounds());
        const current = child.getBounds();
        const clampedSize =
          kind === "island"
            ? {
                width: Math.min(workArea.width, current.width),
                height: Math.min(workArea.height, current.height),
              }
            : current;
        const { x, y } = voiceWindowPosition(clampedSize, workArea, inset);
        if (
          kind === "island" &&
          (clampedSize.width !== current.width ||
            clampedSize.height !== current.height)
        ) {
          const min = voiceIslandMinSize(false, workArea, inset);
          child.setMinimumSize(min.width, min.height);
          child.setBounds({ x, y, ...clampedSize });
        } else {
          child.setPosition(x, y);
        }
      }
      child.on("closed", () => {
        if (this.#voiceWindow === tracked) this.#voiceWindow = undefined;
      });
    });
    contents.on("will-attach-webview", (event) => event.preventDefault());
    contents.on("did-fail-load", (_event, code, description, url, isMain) => {
      // -3 is an aborted load, usually a navigation replacing another.
      if (!isMain || code === -3 || url.startsWith(OFFLINE_ORIGIN)) return;
      const serverUrl = this.#serverUrl();
      // Ignore late failures from an older origin after the server moved or
      // changed, so they never clobber the active navigation with Starting.
      if (serverUrl && !sameOrigin(url, serverUrl)) return;
      this.#revealIfPending();
      this.#loadFailed = true;
      this.#pendingTargetOrigin = undefined;
      this.#ctx!.log.warn("window.load_failed", {
        code,
        description,
        ...(this.#lastLoadReason ? { reason: this.#lastLoadReason } : {}),
      });
      const seq = ++this.#loadFailureSeq;
      const check =
        serverUrl && this.#options.localServerResumable
          ? this.#options.localServerResumable(serverUrl).catch(() => false)
          : Promise.resolve(false);
      void check.then((resumable) => {
        if (
          seq !== this.#loadFailureSeq ||
          this.#showingShellPage !== "none" ||
          !this.#loadFailed ||
          this.#serverUrl() !== serverUrl
        )
          return;
        if (resumable) this.showStarting();
        else {
          this.#loadOffline(description);
          // A local server that stopped is started again from there.
          this.#ctx!.bus.emit("local-server.unreachable");
        }
      });
    });
    contents.on("did-finish-load", () => {
      this.#revealIfPending();
      const loadedUrl = contents.getURL();
      const isOffline = loadedUrl.startsWith(OFFLINE_ORIGIN);
      if (isOffline && this.#updatingProgress) {
        this.#updatingPageLoaded = true;
        this.#pushUpdatingProgress(contents, this.#updatingProgress);
      }
      if (!isOffline) {
        this.#pendingTargetOrigin = undefined;
        this.#showingShellPage = "none";
        this.#loadFailed = false;
        if (this.#lastLoadReason !== undefined) {
          const durationMs =
            this.#loadStartedAt !== undefined
              ? Date.now() - this.#loadStartedAt
              : 0;
          const reason = this.#lastLoadReason;
          this.#loadStartedAt = undefined;
          this.#lastLoadReason = undefined;
          this.#ctx?.log.info("window.did_finish_load", {
            reason,
            duration_ms: durationMs,
            target: sanitizeTargetUrl(loadedUrl),
          });
        }
      }
      if (this.#openFromSetupAt === undefined) return;
      const target = this.#serverUrl();
      if (!target || !sameOrigin(loadedUrl, target)) return;
      const startedAt = this.#openFromSetupAt;
      this.#openFromSetupAt = undefined;
      this.#ctx?.log.info("local_server.timing", {
        step: "open_linger_to_load",
        ms: Date.now() - startedAt,
      });
    });
    // A new page in the window no longer knows the previews of the last one.
    contents.on("did-navigate", () => this.#previews.closeAll());
    contents.on("render-process-gone", () => this.#previews.closeAll());
    attachContentContextMenu({
      contents,
      getWindow: () => this.#window,
      getT: () => this.#language().t,
      popupMenu: (template, window) => {
        Menu.buildFromTemplate(template).popup({
          ...(window ? { window } : {}),
        });
      },
      writeClipboardText: (text) => clipboard.writeText(text),
      getDownloadsDir: () => {
        try {
          return app.getPath("downloads");
        } catch {
          return undefined;
        }
      },
    });
  }

  #guard(
    event: { preventDefault(): void },
    url: string,
    fromUrl: string,
  ): void {
    const decision = navigationDecision(url, this.#serverUrl(), fromUrl);
    if (decision === "allow") return;
    event.preventDefault();
    if (decision === "external") this.#openExternal(url);
  }

  // A link the system browser cannot take otherwise fails silently, so the
  // failure is logged with the link's origin.
  #openExternal(url: string): void {
    shell.openExternal(url).catch((error: unknown) => {
      this.#ctx?.log.warn("window.open_external_failed", {
        origin: new URL(url).origin,
        error: error instanceof Error ? error.message : String(error),
      });
    });
  }

  #checkMicrophoneAccess(access: MicrophoneAccessApi): boolean {
    try {
      return access.getStatus() === "granted";
    } catch (error) {
      this.#ctx?.log.warn("window.microphone_permission_check_failed", {
        error: error instanceof Error ? error.message : String(error),
      });
      return false;
    }
  }

  async #authorizeMicrophone(access: MicrophoneAccessApi): Promise<boolean> {
    let status: string;
    try {
      status = access.getStatus();
    } catch (error) {
      this.#ctx?.log.warn("window.microphone_permission_check_failed", {
        error: error instanceof Error ? error.message : String(error),
      });
      return false;
    }
    if (status === "granted") return true;
    if (status === "denied" || status === "restricted") {
      this.#ctx?.log.warn("window.microphone_permission_denied", { status });
      return false;
    }
    if (status === "not-determined") {
      // Share one in-flight OS prompt so concurrent getUserMedia calls wait on
      // the same dialog instead of queuing duplicate TCC requests.
      if (!this.#microphonePrompt) {
        const request = Promise.resolve()
          .then(() => access.ask())
          .catch((error: unknown) => {
            this.#ctx?.log.warn("window.microphone_permission_prompt_failed", {
              error: error instanceof Error ? error.message : String(error),
            });
            return false;
          })
          .finally(() => {
            if (this.#microphonePrompt === request)
              this.#microphonePrompt = undefined;
          });
        this.#microphonePrompt = request;
      }
      const granted = await this.#microphonePrompt;
      if (!granted)
        this.#ctx?.log.warn("window.microphone_permission_denied", {
          status: "not-determined",
        });
      return granted;
    }
    return true;
  }

  #secureSession(): void {
    const target = session.defaultSession;
    target.setPermissionRequestHandler(
      (_contents, permission, done, details) => {
        const allowed = permissionAllowed(
          permission,
          {
            requestingUrl: details.requestingUrl,
            ...("mediaTypes" in details
              ? { mediaTypes: details.mediaTypes ?? [] }
              : {}),
          },
          this.#serverUrl(),
        );
        if (!allowed) {
          done(false);
          return;
        }
        if (permission === "media" && this.#options.microphoneAccess) {
          void this.#authorizeMicrophone(this.#options.microphoneAccess).then(
            done,
          );
          return;
        }
        done(true);
      },
    );
    target.setPermissionCheckHandler(
      (_contents, permission, origin, details) => {
        const allowed = permissionAllowed(
          permission,
          {
            requestingUrl: origin,
            ...(details.mediaType ? { mediaTypes: [details.mediaType] } : {}),
          },
          this.#serverUrl(),
        );
        if (!allowed) return false;
        if (permission === "media" && this.#options.microphoneAccess)
          return this.#checkMicrophoneAccess(this.#options.microphoneAccess);
        return true;
      },
    );
    // Frames in the app's own page, such as the link preview panel.
    target.webRequest.onHeadersReceived((details, done) => {
      const contents = this.#content?.webContents;
      const server = this.#serverUrl();
      if (
        details.resourceType !== "subFrame" ||
        !details.responseHeaders ||
        !contents ||
        contents.isDestroyed() ||
        details.webContentsId !== contents.id ||
        !server ||
        !sameOrigin(contents.getURL(), server)
      ) {
        done({});
        return;
      }
      const name = details.frame?.name ?? "";
      if (!name.startsWith(PREVIEW_FRAME_PREFIX)) {
        done({ responseHeaders: framableHeaders(details.responseHeaders) });
        return;
      }
      // Chromium applies framing rules to the final response only.
      const redirect = details.statusCode >= 300 && details.statusCode < 400;
      if (
        !redirect &&
        refusesFraming(details.responseHeaders, new URL(server).protocol)
      )
        contents.send(IPC.previewFrameRefused, name, details.url);
      done({});
    });
  }

  #serveApp(request: Request): Response {
    const url = new URL(request.url);
    if (url.host === "shell" && url.pathname === "/titlebar")
      return html(
        localizeTitlebarBrand(
          this.#localize(titlebarHtml, titlebarMessages),
          DESKTOP_FLAVOR.displayName,
        ),
      );
    if (url.host !== "offline") return new Response(null, { status: 404 });
    if (url.pathname === "/logo.png")
      return new Response(
        Buffer.from(DESKTOP_FLAVOR.id === "canary" ? canaryIconPng : iconPng),
        {
          headers: { "content-type": "image/png" },
        },
      );
    if (url.pathname === "/geist.woff2")
      return new Response(Buffer.from(geistWoff2), {
        headers: { "content-type": "font/woff2" },
      });
    // The start failure page's Show Logs and Save Diagnostics.
    if (url.pathname === "/logs" || url.pathname === "/diagnostics") {
      const diagnostics = this.#ctx!.get<DiagnosticsModule>("Diagnostics");
      void (
        url.pathname === "/logs" ? diagnostics.openLogs() : diagnostics.save()
      ).catch((error: unknown) =>
        this.#ctx?.log.warn("window.diagnostics_failed", {
          error: String(error),
        }),
      );
      return new Response(null, { status: 204 });
    }
    if (url.pathname === "/send") {
      void sendWithPrompts(
        this.#ctx!.get<DiagnosticsModule>("Diagnostics").sender,
        diagnosticsDialogs(() => this.#window, this.#language().t),
      );
      return new Response(null, { status: 204 });
    }
    if (url.pathname === "/restart") {
      this.#ctx!.bus.emit("local-server.retry");
      return new Response(null, { status: 204 });
    }
    // Back to setup from the server address form, or, from the start failure
    // page, setting this computer up again.
    if (url.pathname === "/setup" || url.pathname === "/reset") {
      this.hide();
      if (url.pathname === "/reset") this.#ctx!.bus.emit("local-server.reset");
      else this.#ctx!.bus.emit("setup.open");
      return new Response(null, { status: 204 });
    }
    if (url.pathname === "/connect") {
      if (!this.setServer(url.searchParams.get("server") ?? ""))
        this.#loadOffline(INVALID_SERVER);
      return new Response(null, { status: 204 });
    }
    return html(this.#localize(offlineHtml, offlineMessages));
  }

  #language(): LanguageModule {
    return this.#ctx!.get<LanguageModule>("Language");
  }

  #localize(page: string, messages: Parameters<typeof localizePage>[2]) {
    return localizePage(
      page,
      messagesHtml,
      messages,
      this.#language().current(),
    );
  }
}
