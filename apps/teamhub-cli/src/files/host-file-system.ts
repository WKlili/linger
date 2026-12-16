import { execFile } from "node:child_process";
import { constants, statSync } from "node:fs";
import { copyFile, link, lstat, open, rename } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { isRecord } from "@linger/service-kit";
import {
  WINDOWS_PRIVATE_SCRIPT,
  parseWindowsPrivateFailure,
  windowsPowerShellArguments,
  windowsPowerShellEnv,
  windowsPowerShellPath,
  type ParsedWindowsPrivateFailure,
} from "@linger/service-kit/windows-private";
import { TeamHubFileError } from "./teamhub-working-copies.js";

/** Node cannot open or fsync directory handles on Windows (EPERM). */
export async function syncHostDirectory(directory: string): Promise<void> {
  if (process.platform === "win32") return;
  const handle = await open(directory, constants.O_RDONLY);
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

const WINDOWS_SHARING_CODES = new Set(["EPERM", "EACCES", "EBUSY"]);
const REPLACE_RETRY_BUDGET_MS = 3_000;
const WINDOWS_PROTECT_TIMEOUT_MS = 30_000;
const WINDOWS_PROTECT_PROTOCOL = "linger-win-private-v1";
const WINDOWS_DRIVE_ABSOLUTE_PATH = /^[a-z]:[\\/]/iu;

function isWindowsLocalAbsolutePath(candidate: string): boolean {
  return WINDOWS_DRIVE_ABSOLUTE_PATH.test(candidate);
}

/**
 * Windows refuses to replace a file another process holds open without
 * delete sharing (antivirus scans briefly, Office for as long as it is open),
 * so retry only those sharing errors there; other platforms rename directly.
 */
export async function replaceHostFile(
  source: string,
  target: string,
  beforeReplace?: () => Promise<void>,
): Promise<void> {
  if (process.platform !== "win32") {
    await beforeReplace?.();
    return rename(source, target);
  }
  let delay = 25;
  let waited = 0;
  for (;;) {
    try {
      // The target can change while sharing violations delay replacement.
      await beforeReplace?.();
      return await rename(source, target);
    } catch (error) {
      if (
        !isWindowsFileSharingError(error) ||
        waited >= REPLACE_RETRY_BUDGET_MS
      )
        throw error;
    }
    const wait = Math.min(delay, REPLACE_RETRY_BUDGET_MS - waited);
    await new Promise((resolve) => setTimeout(resolve, wait));
    waited += wait;
    delay *= 2;
  }
}

/** Recognizes sharing errors even when a file reader wraps the OS error. */
export function isWindowsFileSharingError(error: unknown): boolean {
  if (process.platform !== "win32" || !(error instanceof Error)) return false;
  const cause = error.cause instanceof Error ? error.cause : error;
  return WINDOWS_SHARING_CODES.has((cause as NodeJS.ErrnoException).code ?? "");
}

/**
 * Installs source at target and refuses an existing target with EEXIST.
 * exFAT/FAT32 volumes and some network shares lack hard links, so any other
 * link failure falls back to an exclusive copy. That copy is not atomic: a
 * crash mid-copy can leave a partial target, but an existing target is still
 * never replaced.
 */
export async function createHostFileExclusive(
  source: string,
  target: string,
): Promise<void> {
  try {
    await link(source, target);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") throw error;
    await copyFile(source, target, constants.COPYFILE_EXCL);
  }
}

export interface WindowsHelperExecOptions {
  readonly input: string;
  readonly timeoutMs: number;
  readonly env?: Readonly<Record<string, string | undefined>>;
}

export interface WindowsHelperExecResult {
  readonly code: number;
  readonly stdout: string;
  readonly errorCode?: string;
}

export interface ProtectWindowsDirectoriesOptions {
  readonly platform?: NodeJS.Platform;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly entryPath?: string;
  readonly execFile?: (
    file: string,
    args: readonly string[],
    options: WindowsHelperExecOptions,
  ) => Promise<WindowsHelperExecResult>;
  readonly existsSync?: (filePath: string) => boolean;
  readonly lstat?: typeof lstat;
}

function defaultIsExistingFile(candidate: string): boolean {
  try {
    return statSync(candidate).isFile();
  } catch {
    return false;
  }
}

function defaultExecWindowsHelper(
  file: string,
  args: readonly string[],
  options: WindowsHelperExecOptions,
): Promise<WindowsHelperExecResult> {
  return new Promise((resolve) => {
    const child = execFile(
      file,
      [...args],
      {
        encoding: "utf8",
        timeout: options.timeoutMs,
        ...(options.env ? { env: options.env } : {}),
        windowsHide: true,
      },
      (error, stdout) => {
        if (!error) {
          resolve({ code: 0, stdout: stdout ?? "" });
          return;
        }
        const code = typeof error.code === "number" ? error.code : 1;
        const errorCode =
          typeof error.code === "string"
            ? error.code
            : error.killed
              ? "TIMEOUT"
              : undefined;
        resolve({
          code,
          stdout: stdout ?? "",
          ...(errorCode ? { errorCode } : {}),
        });
      },
    );
    child.stdin?.on("error", () => {
      // The exit callback settles the helper invocation.
    });
    child.stdin?.end(options.input);
  });
}

function parseJsonObject(stdout: string): Record<string, unknown> | undefined {
  const trimmed = stdout.trim();
  if (!trimmed.startsWith("{")) return undefined;
  try {
    const parsed: unknown = JSON.parse(trimmed);
    return isRecord(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

function formatProtectFailureMessage(
  parsed: ParsedWindowsPrivateFailure,
): string {
  const codeDetail =
    parsed.reason === "UNCHECKED" && parsed.diagnostic
      ? `${parsed.reason}: ${parsed.diagnostic}`
      : parsed.reason;
  return `Could not protect local recovery metadata (${codeDetail}). Check workspace ownership and permissions before retrying.`;
}

function throwNativeFailure(failure: unknown): never {
  const payload = isRecord(failure) ? JSON.stringify(failure) : "";
  const parsed = parseWindowsPrivateFailure(payload);
  throw new TeamHubFileError(
    "state_unavailable",
    formatProtectFailureMessage(parsed),
    { reason: parsed.reason },
  );
}

function resolveColocatedTeamHubExe(
  entryPath: string | undefined,
  isExistingFile: (filePath: string) => boolean,
): string | undefined {
  const candidates: string[] = [];
  if (entryPath && isWindowsLocalAbsolutePath(entryPath)) {
    candidates.push(
      path.win32.join(path.win32.dirname(entryPath), "teamhub.exe"),
    );
  }
  try {
    const modulePath = fileURLToPath(import.meta.url);
    if (isWindowsLocalAbsolutePath(modulePath)) {
      const moduleDir = path.win32.dirname(modulePath);
      if (path.win32.basename(moduleDir) === "teamhub-chunks") {
        candidates.push(
          path.win32.join(path.win32.dirname(moduleDir), "teamhub.exe"),
        );
      }
      candidates.push(path.win32.join(moduleDir, "teamhub.exe"));
    }
  } catch {
    // Ignore non-file module URLs.
  }
  const seen = new Set<string>();
  for (const candidate of candidates) {
    if (!isWindowsLocalAbsolutePath(candidate) || seen.has(candidate)) continue;
    seen.add(candidate);
    if (isExistingFile(candidate)) return candidate;
  }
  return undefined;
}

async function readDirectoryIdentity(
  directory: string,
  statLstat: typeof lstat,
): Promise<{ readonly dev: bigint; readonly ino: bigint }> {
  let metadata;
  try {
    metadata = await statLstat(directory, { bigint: true });
  } catch (error) {
    const errno = (error as NodeJS.ErrnoException | undefined)?.code;
    const diagnostic =
      typeof errno === "string" && /^[A-Za-z0-9_]{1,32}$/.test(errno)
        ? `lstat=${errno}`
        : undefined;
    const parsed: ParsedWindowsPrivateFailure = {
      reason: "UNCHECKED",
      ...(diagnostic ? { diagnostic } : {}),
    };
    throw new TeamHubFileError(
      "state_unavailable",
      formatProtectFailureMessage(parsed),
      { reason: parsed.reason },
    );
  }
  if (!metadata.isDirectory() || metadata.isSymbolicLink()) {
    const parsed: ParsedWindowsPrivateFailure = { reason: "UNSAFE_TYPE" };
    throw new TeamHubFileError(
      "state_unavailable",
      formatProtectFailureMessage(parsed),
      { reason: parsed.reason },
    );
  }
  return { dev: metadata.dev, ino: metadata.ino };
}

/** mkdir's mode is ignored on Windows; protect recovery bytes with a DACL. */
export async function protectWindowsDirectories(
  directories: readonly string[],
  options?: ProtectWindowsDirectoriesOptions,
): Promise<void> {
  if ((options?.platform ?? process.platform) !== "win32") return;
  if (directories.length === 0) return;

  const env = options?.env ?? process.env;
  const runHelper = options?.execFile ?? defaultExecWindowsHelper;
  const isExistingFile = options?.existsSync ?? defaultIsExistingFile;
  const statLstat = options?.lstat ?? lstat;

  const identities = await Promise.all(
    directories.map((directory) => readDirectoryIdentity(directory, statLstat)),
  );
  const resolvedDirectories = directories.map((directory) =>
    path.win32.resolve(directory),
  );

  let protectedByNative = false;

  // Path 1: native Go helper in co-located teamhub.exe.
  const teamhubExe = resolveColocatedTeamHubExe(
    options?.entryPath ?? process.argv[1],
    isExistingFile,
  );
  if (teamhubExe) {
    const result = await runHelper(
      teamhubExe,
      ["--linger-internal-protect-windows-dirs"],
      {
        input: JSON.stringify({ paths: resolvedDirectories }),
        timeoutMs: WINDOWS_PROTECT_TIMEOUT_MS,
      },
    );
    const parsed = parseJsonObject(result.stdout);
    if (parsed?.protocol === WINDOWS_PROTECT_PROTOCOL) {
      if (parsed.ok === true) {
        protectedByNative = true;
      } else if (parsed.ok === false) {
        throwNativeFailure(parsed.failure);
      }
    }
  }

  // Path 2: native Go helper in LINGER_COMPUTER_DAEMON if configured.
  if (!protectedByNative) {
    const daemonPath = env.LINGER_COMPUTER_DAEMON?.trim();
    if (
      daemonPath &&
      isWindowsLocalAbsolutePath(daemonPath) &&
      isExistingFile(daemonPath)
    ) {
      let allSucceeded = true;
      for (const resolved of resolvedDirectories) {
        const result = await runHelper(daemonPath, ["platform"], {
          input: JSON.stringify({
            action: "validate-private-path",
            path: resolved,
            kind: "directory",
            repair: true,
          }),
          timeoutMs: WINDOWS_PROTECT_TIMEOUT_MS,
        });
        const parsed = parseJsonObject(result.stdout);
        if (parsed && typeof parsed.ok === "boolean") {
          if (parsed.ok) continue;
          throwNativeFailure(parsed.failure);
        }
        allSucceeded = false;
        break;
      }
      if (allSucceeded) protectedByNative = true;
    }
  }

  // Path 3: shared hardened Windows PowerShell 5.1 fallback.
  if (!protectedByNative) {
    const powershell = windowsPowerShellPath(env);
    const powershellArgs = windowsPowerShellArguments(WINDOWS_PRIVATE_SCRIPT);
    const powershellEnv = windowsPowerShellEnv(env);
    for (const resolved of resolvedDirectories) {
      const result = await runHelper(powershell, powershellArgs, {
        input: JSON.stringify({
          path: resolved,
          kind: "directory",
          repair: true,
        }),
        timeoutMs: WINDOWS_PROTECT_TIMEOUT_MS,
        env: powershellEnv,
      });
      if (result.code !== 0) {
        const workerDiag = result.errorCode
          ? `exec=${result.errorCode}`
          : `exit=${result.code}`;
        const parsed = parseWindowsPrivateFailure(result.stdout, workerDiag);
        throw new TeamHubFileError(
          "state_unavailable",
          formatProtectFailureMessage(parsed),
          { reason: parsed.reason },
        );
      }
    }
  }

  for (const [index, directory] of directories.entries()) {
    const metadata = await readDirectoryIdentity(directory, statLstat);
    if (
      metadata.dev !== identities[index]!.dev ||
      metadata.ino !== identities[index]!.ino
    ) {
      const parsed: ParsedWindowsPrivateFailure = { reason: "UNSAFE_TYPE" };
      throw new TeamHubFileError(
        "state_unavailable",
        formatProtectFailureMessage(parsed),
        { reason: parsed.reason },
      );
    }
  }
}
