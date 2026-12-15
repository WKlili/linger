import { useEffect, useState } from "react";

// The desktop app's updater (`window.lingerDesktop.update`), in the states
// its tray shows.
export type DesktopUpdateScope = "web" | "backend" | "shell";

export type DesktopUpdateActionKind =
  | "reload-page"
  | "restart-services"
  | "restart-app"
  | "download-shell";

export interface DesktopUpdateProgress {
  readonly bytesDownloaded: number;
  readonly bytesTotal: number;
  readonly changedModules: readonly string[];
}

export interface DesktopChangelogHighlight {
  readonly icon?: string;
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
  readonly shellVersion?: string;
  readonly appVersion?: string;
  readonly channel?: "stable" | "beta" | "canary";
  readonly lastSeenChangelogVersion?: string;
  readonly completedUpdate?: {
    readonly version: string;
    readonly fromVersion?: string;
  };
  readonly rollbackNotice?: {
    readonly fromVersion: string;
    readonly toVersion: string;
    readonly reason: string;
  };
}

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
      readonly scope?: DesktopUpdateScope;
      readonly action?: DesktopUpdateActionKind;
      readonly progress?: DesktopUpdateProgress;
    }
  | { readonly kind: "failed"; readonly error: string };

export interface DesktopUpdateApi {
  getState(): Promise<DesktopUpdateState>;
  getInfo?(): Promise<DesktopVersionInfo>;
  onState(callback: (state: DesktopUpdateState) => void): () => void;
  install(): Promise<void>;
  check(): Promise<void>;
  reloadPage?(): Promise<void>;
  dismissRollbackNotice?(): Promise<void>;
  getChangelog?(): Promise<DesktopChangelogFeed | null>;
  markChangelogSeen?(version: string): Promise<DesktopVersionInfo>;
}

export interface DesktopShellUpdateHost {
  readonly version?: string;
  readonly update?: DesktopUpdateApi;
}

type DesktopShellApi = DesktopShellUpdateHost;

export interface DesktopUpdate {
  // The running desktop app's version.
  readonly version: string;
  // False in desktop builds that predate the updater IPC bridge.
  readonly hasBridge: boolean;
  // Undefined until the desktop answers, and in builds without an updater
  // bridge.
  readonly state: DesktopUpdateState | undefined;
  // Restart to Update, or open the download page when this installation
  // cannot apply the update itself.
  install(): void;
  check(): void;
}

export function normalizeVersion(version: string): string {
  return version.trim().replace(/^v/i, "");
}

function desktopShellApi(): DesktopShellApi | undefined {
  return typeof window === "undefined"
    ? undefined
    : (window as { lingerDesktop?: DesktopShellApi }).lingerDesktop;
}

/**
 * The desktop app's version and update, or undefined in a browser. The
 * desktop's updater decides everything; the page only shows its state and
 * forwards the person's choice.
 */
export function useDesktopUpdate(): DesktopUpdate | undefined {
  const [shell] = useState(desktopShellApi);
  const [state, setState] = useState<DesktopUpdateState>();
  const [appVersion, setAppVersion] = useState<string>();
  const api = shell?.update;

  useEffect(() => {
    if (!api) return;
    let active = true;
    const refreshVersion = () => {
      void api
        .getInfo?.()
        .then((info) => {
          if (active && info?.appVersion) setAppVersion(info.appVersion);
        })
        .catch(() => undefined);
    };
    void api
      .getState()
      .then((next) => {
        if (active) setState(next);
      })
      .catch(() => undefined);
    refreshVersion();
    const off = api.onState((next) => {
      setState(next);
      if (next.kind === "idle") refreshVersion();
    });
    return () => {
      active = false;
      off();
    };
  }, [api]);

  if (!shell?.version) return undefined;
  return {
    version: appVersion ?? shell.version,
    hasBridge: Boolean(api),
    state,
    // A failure arrives as the next state, which the menu shows.
    install: () => void api?.install().catch(() => undefined),
    check: () => void api?.check().catch(() => undefined),
  };
}
