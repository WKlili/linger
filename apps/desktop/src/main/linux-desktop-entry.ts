import { randomBytes } from "node:crypto";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";

import { isNodeError } from "@linger/service-kit";

import { allowLoopbackUpdateFeed } from "./config.js";
import { DESKTOP_FLAVOR } from "./flavor.js";

// Single source of truth for Linux window identity: Electron 44 derives both
// X11 WM_CLASS and Wayland app_id from `app.setDesktopName` stripped of `.desktop`.
export const LINUX_DESKTOP_APP_ID = DESKTOP_FLAVOR.linux.desktopAppId;
export const LINUX_DESKTOP_ENTRY_NAME = `${LINUX_DESKTOP_APP_ID}.desktop`;

// Development and test isolation overrides that redirect the app away from the
// user's default Linux installation. Skip touching the host application menu
// whenever any of these is set.
const ISOLATION_ENV_KEYS = [
  "LINGER_DESKTOP_USER_DATA",
  "LINGER_HOME",
  "LINGER_BRIDGE_STATE_DIR",
  "LINGER_CHECKOUT",
  "LINGER_COMPUTER_DAEMON",
] as const;

// Reserved characters in freedesktop Desktop Entry Spec v1.5 `Exec` arguments.
const EXEC_RESERVED_PATTERN = /[ \t"'\\><~|&;$*?()#`]/;

export interface LinuxDesktopEntryDependencies {
  readonly home: string;
  readonly execPath: string;
  readonly resourcesPath: string;
  readonly env: NodeJS.ProcessEnv;
  readonly appId?: string;
  readonly displayName?: string;
  readonly exists?: (file: string) => boolean;
  readonly onWriteError?: (error: unknown) => void;
}

function hasUnsafeControlChars(value: string): boolean {
  return value.includes("\0") || value.includes("\r") || value.includes("\n");
}

function validPosixAbsolutePath(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  if (!trimmed || hasUnsafeControlChars(trimmed)) return undefined;
  if (!path.posix.isAbsolute(trimmed)) return undefined;
  return trimmed;
}

/**
 * Returns true when running with test/development isolation environment
 * overrides that should never mutate the host's XDG application menu.
 */
export function isIsolatedLinuxEnvironment(env: NodeJS.ProcessEnv): boolean {
  if (allowLoopbackUpdateFeed(env)) return true;
  return ISOLATION_ENV_KEYS.some((key) => Boolean(env[key]?.trim()));
}

/**
 * Resolves `$XDG_DATA_HOME/applications/linger.desktop`, ignoring relative
 * `XDG_DATA_HOME` values per the XDG Base Directory Specification and falling
 * back to `$HOME/.local/share/applications/linger.desktop`.
 */
export function linuxDesktopEntryPath(
  home: string,
  env: NodeJS.ProcessEnv,
  appId: string = LINUX_DESKTOP_APP_ID,
): string | undefined {
  const xdgDataHome = validPosixAbsolutePath(env.XDG_DATA_HOME);
  const safeHome = validPosixAbsolutePath(home);
  const dataHome =
    xdgDataHome ??
    (safeHome ? path.posix.join(safeHome, ".local", "share") : undefined);
  if (!dataHome) return undefined;
  return path.posix.join(dataHome, "applications", `${appId}.desktop`);
}

/**
 * Escapes a single-line value for freedesktop Desktop Entry `string` keys
 * (`TryExec`, `Icon`, and the outer layer of `Exec`).
 */
export function escapeDesktopString(value: string): string {
  return value
    .replaceAll("\\", "\\\\")
    .replaceAll("\t", "\\t")
    .replace(/^ /, "\\s");
}

/**
 * Formats one executable path / argument for the freedesktop `Exec` key:
 * escapes `%` field codes, double-quotes arguments containing reserved
 * characters with inner backslash escaping for `"`, `` ` ``, `$`, and `\`, then
 * applies Desktop Entry general `string` escaping.
 */
export function formatDesktopExecArg(arg: string): string {
  const percentEscaped = arg.replaceAll("%", "%%");
  const execToken = EXEC_RESERVED_PATTERN.test(percentEscaped)
    ? `"${percentEscaped.replace(/(["`$\\])/g, "\\$1")}"`
    : percentEscaped;
  return escapeDesktopString(execToken);
}

/** Formats the `<appId>.desktop` file contents according to Desktop Entry 1.0. */
export function formatLinuxDesktopEntry(options: {
  readonly execPath: string;
  readonly iconPath?: string;
  readonly appId?: string;
  readonly displayName?: string;
}): string {
  const appId = options.appId ?? LINUX_DESKTOP_APP_ID;
  const displayName = options.displayName ?? DESKTOP_FLAVOR.displayName;
  const lines = [
    "[Desktop Entry]",
    "Version=1.0",
    "Type=Application",
    `Name=${escapeDesktopString(displayName)}`,
    "Comment=Where people and agents work together in Rooms",
    `TryExec=${escapeDesktopString(options.execPath)}`,
    `Exec=${formatDesktopExecArg(options.execPath)}`,
    ...(options.iconPath
      ? [`Icon=${escapeDesktopString(options.iconPath)}`]
      : []),
    "Terminal=false",
    "Categories=Network;Chat;",
    "StartupNotify=true",
    `StartupWMClass=${appId}`,
  ];
  return `${lines.join("\n")}\n`;
}

/**
 * Writes or refreshes `$XDG_DATA_HOME/applications/linger.desktop` for packaged
 * Linux builds running in normal (non-isolated) mode. Returns `true` when the
 * entry was created or updated, and `false` when skipped, already up to date,
 * or on a non-fatal filesystem error.
 */
export function ensureLinuxDesktopEntry(
  deps: LinuxDesktopEntryDependencies,
): boolean {
  if (isIsolatedLinuxEnvironment(deps.env)) return false;

  const execPath = validPosixAbsolutePath(deps.execPath);
  if (!execPath) return false;
  const exists = deps.exists ?? existsSync;
  if (!exists(execPath)) return false;

  const appId = deps.appId ?? LINUX_DESKTOP_APP_ID;
  const displayName = deps.displayName ?? DESKTOP_FLAVOR.displayName;
  const entryName = `${appId}.desktop`;
  const entryPath = linuxDesktopEntryPath(deps.home, deps.env, appId);
  if (!entryPath) return false;

  const resourcesPath = validPosixAbsolutePath(deps.resourcesPath);
  const candidateIcon = resourcesPath
    ? path.posix.join(resourcesPath, "icon.png")
    : undefined;
  const iconPath =
    candidateIcon && exists(candidateIcon) ? candidateIcon : undefined;

  const desired = formatLinuxDesktopEntry({
    execPath,
    iconPath,
    appId,
    displayName,
  });

  try {
    try {
      const stat = lstatSync(entryPath);
      // Leave symlinks (e.g. Nix/Home Manager/user dotfiles) and non-regular files alone.
      if (!stat.isFile()) return false;
      if (readFileSync(entryPath, "utf8") === desired) return false;
    } catch (error) {
      if (!isNodeError(error, "ENOENT")) throw error;
    }

    const applicationsDir = path.posix.dirname(entryPath);
    mkdirSync(applicationsDir, { recursive: true, mode: 0o755 });

    const tempPath = path.posix.join(
      applicationsDir,
      `.${entryName}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`,
    );
    try {
      writeFileSync(tempPath, desired, {
        encoding: "utf8",
        mode: 0o644,
        flag: "wx",
      });
      renameSync(tempPath, entryPath);
    } catch (error) {
      try {
        unlinkSync(tempPath);
      } catch {
        // Best-effort temp cleanup.
      }
      throw error;
    }
    return true;
  } catch (error) {
    deps.onWriteError?.(error);
    return false;
  }
}
