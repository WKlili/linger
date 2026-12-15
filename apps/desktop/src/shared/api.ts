// Contract between the remote SPA (through preload) and the main process.
// The SPA detects the desktop shell with `typeof window.lingerDesktop`.

import type {
  DesktopDriverActionResult,
  DesktopDriverCapabilities,
  DesktopDriverInstallRequest,
  DesktopDriverInstallState,
} from "@linger/service-kit/nvidia-driver";

export type {
  DesktopDriverActionResult,
  DesktopDriverCapabilities,
  DesktopDriverInstallRequest,
  DesktopDriverInstallState,
};

export type RuntimeState =
  | "stopped"
  | "starting"
  | "ready"
  | "draining"
  | "crashed";

export interface ComputerStatus {
  readonly bridge: string;
  readonly runtime: RuntimeState;
  readonly computerId?: string;
  readonly activeOperations: number;
  readonly preventSleep: boolean;
}

export interface WorkspaceGrantView {
  readonly grantId: string;
  readonly path: string;
  readonly label: string;
  readonly access: "read_write" | "read_only";
  readonly createdAt: string;
}

export interface DesktopSettings {
  readonly serverUrl: string;
  readonly displayName: string;
  readonly preventSleep: boolean;
}

// Signing in with the owner account of the Linger this app installed; the
// password stays in the main process.
export type LocalAccountSignIn =
  | { readonly ok: true }
  | { readonly ok: false; readonly message: string };

export type LocalModelsStorageErrorCode =
  | "NOT_AVAILABLE"
  | "NOT_FOUND"
  | "OUTSIDE_ROOT"
  | "INVALID_PATH"
  | "OPEN_FAILED";

export type LocalModelsStorageActionResult =
  | { readonly ok: true }
  | {
      readonly ok: false;
      readonly code: LocalModelsStorageErrorCode;
      readonly message?: string;
    };

export type DesktopPermissionId =
  | "screen_recording"
  | "accessibility"
  | "microphone";

// A permission step this app takes on its own Mac. Linger is this app, so
// every step for it runs here; CuaDriver's own prompt and restart belong to
// the daemon, so only its System Settings pane opens from here.
export type DesktopPermissionStep =
  | {
      readonly action: "prompt";
      readonly subject: "linger";
      readonly permission: DesktopPermissionId;
    }
  | {
      readonly action: "open_settings";
      readonly subject: "linger" | "computer_use";
      readonly permission: DesktopPermissionId;
    }
  | { readonly action: "relaunch"; readonly subject: "linger" };

export type UpdateChannel = "stable" | "beta" | "canary";
export type UpdateScope = "shell" | "backend" | "web";
export type UpdateActionKind =
  | "reload-page"
  | "restart-services"
  | "restart-app"
  | "download-shell";

export type DesktopChangelogIcon =
  | "sparkles"
  | "zap"
  | "message"
  | "cpu"
  | "shield"
  | "wrench"
  | "layout"
  | "plug";

export interface DesktopChangelogHighlight {
  readonly icon: DesktopChangelogIcon;
  readonly title: string;
  readonly summary: string;
  readonly image?: string;
}

export interface DesktopChangelogLocaleBlock {
  readonly headline: string;
  readonly highlights: readonly DesktopChangelogHighlight[];
  readonly fixes: readonly string[];
}

export interface DesktopChangelogEntry {
  readonly version: string;
  readonly publishedAt: string;
  readonly zh: DesktopChangelogLocaleBlock;
  readonly en: DesktopChangelogLocaleBlock;
}

export interface DesktopChangelogFeed {
  readonly schema: 1;
  readonly generatedAt: string;
  readonly releases: readonly DesktopChangelogEntry[];
}

export interface DesktopVersionInfo {
  readonly shellVersion: string;
  readonly appVersion: string;
  readonly channel: UpdateChannel;
  readonly lastSeenChangelogVersion?: string;
  readonly rollbackNotice?: {
    readonly fromVersion: string;
    readonly toVersion: string;
    readonly reason: string;
  };
}

export interface SetupTelemetryState {
  readonly eligible: boolean;
}

export type SetupTelemetryDecision = "share" | "dismiss";

// The updater's progress as the page sees it; the same states the tray shows.
export type DesktopUpdateState =
  | { readonly kind: "idle" }
  | { readonly kind: "checking" }
  | {
      readonly kind:
        | "downloading"
        | "ready"
        | "waiting"
        | "installing"
        | "available";
      readonly version: string;
      readonly scope?: UpdateScope;
      readonly action?: UpdateActionKind;
      readonly progress?: {
        readonly bytesDownloaded: number;
        readonly bytesTotal: number;
        readonly changedModules: readonly string[];
      };
    }
  | { readonly kind: "failed"; readonly error: string };

// A rectangle in the page's CSS pixels, relative to its viewport.
export interface PreviewBounds {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

// Reported after each navigation of a view. The page learns the address,
// which may carry a site's tokens, but never the view's content.
export interface PreviewViewState {
  readonly url: string;
  readonly canGoBack: boolean;
  readonly canGoForward: boolean;
}

export type PreviewCommand = "back" | "forward" | "reload";

export interface PreviewViewApi {
  // Creates the view, hidden, or loads url in an existing one.
  open(id: string, url: string): Promise<void>;
  // Shows the view over bounds.
  place(id: string, bounds: PreviewBounds): Promise<void>;
  // Hides the view, such as while a menu or dialog covers the panel.
  hide(id: string): Promise<void>;
  command(id: string, command: PreviewCommand): Promise<void>;
  close(id: string): Promise<void>;
  onState(callback: (id: string, state: PreviewViewState) => void): () => void;
}

export interface VoiceWindowBoundsResult {
  readonly applied: boolean;
  readonly bounds?: {
    readonly height: number;
    readonly width: number;
  };
}

export type ArtifactFolderActionCode =
  | "INVALID_REQUEST"
  | "NOT_AVAILABLE"
  | "NOT_FOUND"
  | "DOWNLOAD_FAILED"
  | "INVALID_ARCHIVE"
  | "CANCELLED"
  | "OPEN_FAILED";

export type ArtifactFolderActionResult =
  | {
      readonly ok: true;
      readonly path: string;
      readonly redownloaded?: boolean;
    }
  | {
      readonly ok: false;
      readonly code: ArtifactFolderActionCode;
      readonly message?: string;
    };

export type ArtifactFileActionCode =
  | "INVALID_REQUEST"
  | "NOT_AVAILABLE"
  | "NOT_FOUND"
  | "DOWNLOAD_FAILED"
  | "FILE_TOO_LARGE"
  | "EXECUTABLE_BLOCKED"
  | "CANCELLED"
  | "OPEN_FAILED";

export interface ArtifactFileRequest {
  readonly documentId: string;
  readonly versionId?: string;
  readonly filename: string;
  readonly mediaType?: string;
}

export interface DownloadArtifactFileRequest extends ArtifactFileRequest {
  readonly saveCopy?: boolean;
}

export type ArtifactFileActionResult =
  | {
      readonly ok: true;
      readonly path: string;
      readonly cached?: boolean;
      readonly redownloaded?: boolean;
      readonly sizeBytes?: number;
    }
  | {
      readonly ok: false;
      readonly code: ArtifactFileActionCode;
      readonly message?: string;
      readonly path?: string;
    };

export type IMessageRuntimeState =
  | "missing"
  | "installing"
  | "ready"
  | "failed";

export type IMessageRuntimeError =
  | "download_failed"
  | "checksum_mismatch"
  | "extract_failed"
  | "executable_missing";

export type IMessageBridgeState =
  | "stopped"
  | "starting"
  | "running"
  | "signed_out"
  | "no_another_me"
  | "error";

export type IMessagePermissionState = "granted" | "denied" | "unknown";

// Chatting with Another Me from Messages on this Mac. `ready` holds when it
// is enabled, imsg is installed, every check passes and a handle is set.
export interface IMessageStatus {
  readonly enabled: boolean;
  readonly handles: readonly string[];
  readonly runtime: IMessageRuntimeState;
  readonly runtimeError?: IMessageRuntimeError;
  // `messagesNotSetUp`: Messages was never used on this Mac.
  readonly fullDisk: IMessagePermissionState | "messagesNotSetUp";
  readonly messagesAutomation: IMessagePermissionState;
  readonly iMessageSignedIn: "yes" | "no" | "unknown";
  readonly iMessageAccount?: string;
  readonly ready: boolean;
  readonly bridge: IMessageBridgeState;
  // A one-time code the person texts from their phone; the handle it arrives
  // from is added. Present only until it is used or expires.
  readonly pairing?: IMessagePairing;
}

export interface IMessagePairing {
  readonly code: string;
  readonly expiresAt: string;
  // The code came back from this Mac's own Apple ID, so it could not pair.
  readonly sameAppleId?: boolean;
}

export interface IMessagePatch {
  readonly enabled?: boolean;
  readonly handles?: readonly string[];
}

export type IMessageSetResult =
  | { readonly ok: true; readonly status: IMessageStatus }
  | {
      readonly ok: false;
      readonly code: "invalid_handle" | "too_many_handles";
      readonly message: string;
    };

export type IMessageAction =
  | "request_automation"
  | "open_full_disk_settings"
  | "open_automation_settings"
  | "open_messages"
  | "retry_install"
  | "start_pairing";

export interface LingerDesktopApi {
  readonly version: string;
  readonly platform: "darwin" | "win32" | "linux";
  readonly computer: {
    getStatus(): Promise<ComputerStatus>;
    onStatus(callback: (status: ComputerStatus) => void): () => void;
    enroll(): Promise<{ computerId: string }>;
    unenroll(): Promise<void>;
  };
  readonly workspace: {
    pick(): Promise<WorkspaceGrantView | null>;
    list(): Promise<WorkspaceGrantView[]>;
    revoke(grantId: string): Promise<void>;
  };
  readonly settings: {
    get(): Promise<DesktopSettings>;
    set(patch: {
      displayName?: string;
      preventSleep?: boolean;
    }): Promise<DesktopSettings>;
    onChange(callback: (settings: DesktopSettings) => void): () => void;
  };
  // The owner account of the Linger installed on this computer.
  readonly localAccount: {
    // Whether the window shows that Linger; false for any other server.
    available(): Promise<boolean>;
    signIn(): Promise<LocalAccountSignIn>;
    // Refreshes local-account.json with the owner email verified directly from
    // the installed TeamHub server (never accepts an email from the renderer).
    syncEmail?(): Promise<void>;
    // Updates local-account.json with a changed password only after the
    // installed TeamHub server verifies it.
    syncPassword?(password: string): Promise<void>;
  };
  // Whether the window is pointed at this app's own local installation,
  // independent of startup/resume readiness.
  readonly localServer: {
    owned(): Promise<boolean>;
  };
  // The app's own updates, as in the tray.
  readonly update: {
    getState(): Promise<DesktopUpdateState>;
    onState(callback: (state: DesktopUpdateState) => void): () => void;
    // Restart to Update, or open the release page of an update this
    // installation cannot apply itself.
    install(): Promise<void>;
    // Try Again after a failure.
    check(): Promise<void>;
    // V2 modular incremental update controls.
    getInfo?(): Promise<DesktopVersionInfo>;
    setChannel?(channel: UpdateChannel): Promise<DesktopVersionInfo>;
    reloadPage?(): Promise<void>;
    dismissRollbackNotice?(): Promise<void>;
    // Structured bilingual release notes feed and What's New read tracking.
    getChangelog?(): Promise<DesktopChangelogFeed | null>;
    markChangelogSeen?(version: string): Promise<DesktopVersionInfo>;
  };
  readonly connectorOAuth: {
    prepare(): Promise<string>;
    onReturn(callback: (connectedAccountId?: string) => void): () => void;
  };
  readonly preview: {
    // The link preview panel's frame, named PREVIEW_FRAME_PREFIX + an id,
    // refused to be framed; url is the page that refused. Web builds without
    // `view` support use it.
    onFrameRefused(
      callback: (frameName: string, url: string) => void,
    ): () => void;
    // Native previews: each is a browser view the app lays over the panel,
    // keyed by an id the page picks. A top-level page ignores framing rules
    // and keeps its sign-ins in the app's own preview session. Older apps
    // lack it, so the page frames sites instead.
    readonly view: PreviewViewApi;
  };
  // The page floats its Voice Mode and Recording windows in a window of their
  // own opened with `window.open("")`; present only when this app allows that,
  // so an older app keeps them in the page. On platforms where native
  // transparent capsules are supported (macOS and Windows), `framelessIsland`
  // is true and Voice Mode opens a non-resizable frameless capsule sized
  // through `setBounds`; other platforms and Recording keep a titled window.
  // `showMainWindow` restores and focuses the main window when a floating
  // voice window navigates it (such as opening Settings › Voice).
  readonly voiceWindow: {
    readonly floats: true;
    readonly framelessIsland: boolean;
    // Transparent outer padding (in CSS px per side) reserved for CSS drop
    // shadows on platforms using frameless transparent capsules (macOS and
    // Windows), where native window shadows and OS corner masks are disabled
    // to avoid outer dark border lines and DWM frame artifacts.
    readonly framelessIslandInset: number;
    // Fired when the floating voice window closes directly (user or WM close,
    // not main-process teardown), with the frame name passed to `window.open`.
    onClosed(callback: (frameName: string) => void): () => void;
    // Programmatically resizes the frameless Voice Mode capsule (keeping the
    // transparent window non-resizable throughout to stay within Electron's
    // supported transparent-window contract).
    setBounds(
      frameName: string,
      bounds: {
        readonly expanded: boolean;
        readonly height: number;
        readonly width: number;
      },
    ): Promise<VoiceWindowBoundsResult>;
    // Restores and focuses the main window behind a floating voice window.
    showMainWindow?(): Promise<void>;
  };
  // The page reports the language the person chose in Settings › Language,
  // and again on every change, so the app's menus, tray, notifications and
  // own windows follow it. No report means no choice yet.
  readonly language: {
    set(language: string): Promise<void>;
  };
  // The tray's Save Diagnostics…: writes the bundle and shows it in its
  // folder. Older apps lack it, so the page shows no entry for it there.
  readonly diagnostics: {
    save(): Promise<void>;
  };
  // One-time post-update anonymous setup telemetry opt-in. Older desktop apps
  // lack it, so the page skips prompting when absent.
  readonly setupTelemetry?: {
    getState(): Promise<SetupTelemetryState>;
    respond(decision: SetupTelemetryDecision): Promise<void>;
  };
  // macOS only.
  readonly permissions?: {
    act(step: DesktopPermissionStep): Promise<void>;
  };
  // Native NVIDIA driver update helpers (Windows / Linux). Older desktop apps
  // lack it, so the page falls back to direct browser links and copyable steps.
  readonly driverUpdate?: {
    getCapabilities(): Promise<DesktopDriverCapabilities>;
    openNvidiaApp(): Promise<DesktopDriverActionResult>;
    openOfficialDownload(): Promise<DesktopDriverActionResult>;
    openGuide(): Promise<DesktopDriverActionResult>;
    getInstallState(): Promise<DesktopDriverInstallState>;
    onInstallState(
      callback: (state: DesktopDriverInstallState) => void,
    ): () => void;
    startInstall(
      request: DesktopDriverInstallRequest,
    ): Promise<DesktopDriverActionResult>;
    clearInstallState?(): Promise<void>;
  };
  // Local model storage folder opener and file revealer scoped strictly to the
  // main-process-resolved models directory. Older desktop apps lack it, so the
  // page falls back to copy-only path display.
  readonly localModelsStorage?: {
    openFolder(): Promise<LocalModelsStorageActionResult>;
    revealPath(targetPath: string): Promise<LocalModelsStorageActionResult>;
  };
  // Downloads (when not already cached) and reveals a published artifact_tree
  // folder inside the OS file manager (Finder / Explorer / xdg-open). All cache
  // paths are fixed inside the main process.
  readonly artifactFolders?: {
    openFolder(request: {
      readonly publicationGroupId: string;
      readonly rootPath: string;
      readonly roomId?: string;
    }): Promise<ArtifactFolderActionResult>;
    downloadZip?(request: {
      readonly publicationGroupId: string;
      readonly rootPath: string;
      readonly roomId?: string;
    }): Promise<ArtifactFolderActionResult>;
    revealZip?(request: {
      readonly publicationGroupId: string;
      readonly rootPath: string;
      readonly roomId?: string;
    }): Promise<ArtifactFolderActionResult>;
  };
  // Opens individual output files in the OS default application (excluding
  // executable scripts/installers), downloads them to the user's Downloads
  // folder, and reveals downloaded files in Finder / Explorer.
  readonly artifactFiles?: {
    openWithDefaultApp(
      request: ArtifactFileRequest,
    ): Promise<ArtifactFileActionResult>;
    downloadFile(
      request: DownloadArtifactFileRequest,
    ): Promise<ArtifactFileActionResult>;
    revealInFolder(
      request: ArtifactFileRequest,
    ): Promise<ArtifactFileActionResult>;
  };
  // Silently prewarms the bundled Pi CLI once when the user opens a Pi-backed
  // Settings › Models tab for this computer. Older desktop apps lack it, so
  // the page treats it as an optional hint.
  readonly piRuntime?: {
    prewarm(reason: "byok" | "local" | "pi"): Promise<void>;
  };
  // macOS only.
  readonly imessage?: {
    // Checks again before answering.
    getStatus(): Promise<IMessageStatus>;
    onStatus(callback: (status: IMessageStatus) => void): () => void;
    set(patch: IMessagePatch): Promise<IMessageSetResult>;
    act(action: IMessageAction): Promise<IMessageStatus>;
  };
}

// Frameless transparent Voice Mode capsules are enabled on macOS and Windows,
// where Electron's transparent non-resizable window + programmatic setBounds
// path renders the floating pill cleanly. Linux stays on the framed window path
// because transparent windows depend on an active X11/Wayland compositor.
export function supportsFramelessVoiceIsland(platform: string): boolean {
  return platform === "darwin" || platform === "win32";
}

// Transparent outer buffer per side on supported frameless capsule platforms
// (macOS and Windows) so CSS renders the pill's soft drop shadow while native
// window shadows and OS corner masks stay disabled (preventing macOS's 1 px
// dark window outline and Windows DWM rectangular artifacts).
export const VOICE_ISLAND_SHADOW_INSET = 16;

export function framelessVoiceIslandInset(platform: string): number {
  return supportsFramelessVoiceIsland(platform) ? VOICE_ISLAND_SHADOW_INSET : 0;
}

export const IPC = {
  computerStatus: "computer.status",
  computerStatusEvent: "computer.status.event",
  computerEnroll: "computer.enroll",
  computerUnenroll: "computer.unenroll",
  workspacePick: "workspace.pick",
  workspaceList: "workspace.list",
  workspaceRevoke: "workspace.revoke",
  settingsGet: "settings.get",
  settingsSet: "settings.set",
  settingsEvent: "settings.event",
  permissionAct: "permission.act",
  driverUpdateCapabilities: "driver-update.capabilities",
  driverUpdateOpenNvidiaApp: "driver-update.open-nvidia-app",
  driverUpdateOpenDownload: "driver-update.open-download",
  driverUpdateOpenGuide: "driver-update.open-guide",
  driverUpdateInstallState: "driver-update.install-state",
  driverUpdateInstallStateEvent: "driver-update.install-state.event",
  driverUpdateStartInstall: "driver-update.start-install",
  driverUpdateClearState: "driver-update.clear-state",
  localModelsStorageOpenFolder: "local-models-storage.open-folder",
  localModelsStorageRevealPath: "local-models-storage.reveal-path",
  artifactFoldersOpen: "artifact-folders.open",
  artifactFoldersDownloadZip: "artifact-folders.download-zip",
  artifactFoldersRevealZip: "artifact-folders.reveal-zip",
  artifactFilesOpenDefault: "artifact-files.open-default",
  artifactFilesDownload: "artifact-files.download",
  artifactFilesReveal: "artifact-files.reveal",
  piRuntimePrewarm: "pi-runtime.prewarm",
  imessageStatus: "imessage.status",
  imessageStatusEvent: "imessage.status.event",
  imessageSet: "imessage.set",
  imessageAct: "imessage.act",
  localAccountAvailable: "local-account.available",
  localAccountSignIn: "local-account.sign-in",
  localAccountSyncEmail: "local-account.sync-email",
  localAccountSyncPassword: "local-account.sync-password",
  localServerOwned: "local-server.owned",
  updateState: "update.state",
  updateStateEvent: "update.state.event",
  updateInstall: "update.install",
  updateCheck: "update.check",
  updateInfo: "update.info",
  updateSetChannel: "update.set-channel",
  updateReloadPage: "update.reload-page",
  updateDismissRollback: "update.dismiss-rollback",
  updateChangelog: "update.changelog",
  updateMarkChangelogSeen: "update.mark-changelog-seen",
  connectorOAuthPrepare: "connector-oauth.prepare",
  connectorOAuthReturn: "connector-oauth.return",
  previewFrameRefused: "preview.frame-refused",
  previewOpen: "preview.open",
  previewPlace: "preview.place",
  previewHide: "preview.hide",
  previewCommand: "preview.command",
  previewClose: "preview.close",
  previewState: "preview.state",
  voiceWindowClosed: "voice-window.closed",
  voiceWindowSetBounds: "voice-window.set-bounds",
  voiceWindowShowMain: "voice-window.show-main",
  languageSet: "language.set",
  diagnosticsSave: "diagnostics.save",
  setupTelemetryState: "setup-telemetry.state",
  setupTelemetryRespond: "setup-telemetry.respond",
} as const;
