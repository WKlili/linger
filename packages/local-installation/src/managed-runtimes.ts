import {
  mkdtemp,
  readdir,
  readFile,
  rm,
  realpath,
  stat,
} from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { readLinkedRuntimes, readSetupChoice } from "./setup-selection.js";
import { privateDirectory, readPrivate } from "./instance.js";
import { resolveEffectiveToolSource } from "./localmodels-active.js";
import {
  configuredDevTool,
  localmodelsStateDirectory,
  localmodelsToolsDirectory,
  pinnedToolSource,
  runLocalmodels,
} from "./localmodels-tool.js";
import { runProcess } from "./process.js";
import { localmodelsFailure } from "./localmodels-failure.js";
import type { InstallOutcome, InstallerEvent } from "./events.js";
import type { PreparationOptions } from "./dependencies.js";
import {
  compareSemver,
  ensureStableBundledPi,
  findHigherPrecedencePi,
  resolveBundledPi,
  semverAtLeast,
} from "./bundled-pi.js";
import { localmodelsComputerTool } from "./localmodels-computer.js";
import {
  probeRuntimesWithDaemon,
  type DaemonRuntimeObservation,
  type DaemonRuntimeStatus,
} from "./daemon-runtime-probe.js";
import {
  installRuntimeWithDaemon,
  isDaemonRuntimeSetupRuntime,
} from "./daemon-runtime-setup.js";

export type NativeRuntime = "codex" | "claude" | "pi" | "antigravity";
export type RuntimePreparationOptions = Omit<PreparationOptions, "dependency">;
export interface RuntimeDependencies {
  run?: typeof runProcess;
  localmodels?: typeof runLocalmodels;
  probeRuntimes?: typeof probeRuntimesWithDaemon;
  installWithDaemon?: typeof installRuntimeWithDaemon;
  daemonExecutable?: string;
  resolveBundledPi?: typeof resolveBundledPi;
  runtimeBaselines?: Partial<Record<NativeRuntime, string>>;
}
export interface RuntimeDescriptor {
  configFingerprint?: string | null;
  computer?: { authFile?: string };
  modelConfig?: { baseUrl: string; model: string; keySaved: boolean };
  environment?: Record<string, string>;
  runtime: NativeRuntime;
  executable: string | null;
  argvPrefix: string[];
  installed: boolean;
  authenticated: boolean;
  authMode: string | null;
  status?: DaemonRuntimeStatus;
  version?: string | null;
  requiredVersion?: string | null;
  loginCommand: {
    executable: string;
    args: string[];
    env: Record<string, string>;
  } | null;
  deviceLoginCommand?: {
    executable: string;
    args: string[];
    env: Record<string, string>;
  } | null;
}
const root = (home: string) =>
  path.join(path.resolve(home), "runtime", "harness");
const bundledPiRoot = (home: string) =>
  path.join(path.resolve(home), "runtime", "bundled-pi");
const versionFailures: Record<string, string> = {
  RUNTIME_VERSION_TIMEOUT:
    "Runtime version verification timed out after two bounded attempts.",
  RUNTIME_VERSION_EXECUTION_FAILED: "Runtime version executable failed.",
  RUNTIME_VERSION_MISMATCH: "Runtime did not report the approved version.",
};
export function runtimeVersionFailure(
  value: unknown,
): { code: string; message: string } | undefined {
  const code = (value as { code?: unknown } | null)?.code;
  return typeof code === "string" && Object.hasOwn(versionFailures, code)
    ? { code, message: versionFailures[code]! }
    : undefined;
}
/**
 * The failures this module reports with their own code: a harness plan
 * refused before anything changed (an unusable SIMPLEX_PI_PATH, a Windows
 * runtime root too long for Pi without long paths), an apply that left the
 * runtime unusable, a Pi that cannot load extensions, and any other
 * localmodels failure.
 */
const runtimeFailures = new Set([
  "RUNTIME_PLAN_REFUSED",
  "RUNTIME_ACTION_FAILED",
  "RUNTIME_EXTENSIONS_FAILED",
  "LOCALMODELS_RUNTIME_UNAVAILABLE",
]);
export function runtimeFailureCode(error: unknown): string | undefined {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === "string" && runtimeFailures.has(code)
    ? code
    : undefined;
}
type LocalmodelsResult = Awaited<ReturnType<typeof runLocalmodels>>;
function unavailable(failed?: {
  args: string[];
  result: LocalmodelsResult;
  onEvent?: (event: InstallerEvent) => void;
}): Error {
  if (failed) {
    try {
      const value = JSON.parse(
        failed.result.stdout.trim().split("\n").at(-1) ?? "",
      );
      const failure =
        value?.schema === "localmodels.harness-error/v1"
          ? runtimeVersionFailure(value)
          : undefined;
      if (failure)
        return Object.assign(new Error(failure.message), {
          code: failure.code,
        });
    } catch {
      /* Non-JSON output is read below as redacted diagnostics. */
    }
    const { code, cause, log } = localmodelsFailure(failed.args, failed.result);
    for (const message of log)
      failed.onEvent?.({ kind: "log", stage: "runtime", message });
    if (code === "RUNTIME_EXTENSIONS_FAILED")
      return Object.assign(
        new Error(
          "Pi cannot load extensions, which Linger needs on every run. Reinstall or update Linger and try again.",
        ),
        { code },
      );
    if (code === "RUNTIME_ACTION_FAILED") {
      const planned = failed.args[1] === "plan";
      return Object.assign(
        new Error(
          `The localmodels Runtime ${planned ? "plan was refused" : "operation failed"}${cause ? `: ${cause}` : "."}`,
        ),
        { code: planned ? "RUNTIME_PLAN_REFUSED" : code },
      );
    }
    if (cause)
      return Object.assign(
        new Error(`The localmodels Runtime operation failed: ${cause}`),
        { code: "LOCALMODELS_RUNTIME_UNAVAILABLE" },
      );
  }

  return Object.assign(
    new Error(
      "The localmodels Runtime operation is unavailable. Check the verified tool installation and retry.",
    ),
    { code: "LOCALMODELS_RUNTIME_UNAVAILABLE" },
  );
}
function isRuntimeDescriptor(value: unknown): value is RuntimeDescriptor {
  if (!value || typeof value !== "object") return false;
  const row = value as Partial<RuntimeDescriptor>;
  return (
    typeof row.runtime === "string" &&
    ["codex", "claude", "pi", "antigravity"].includes(row.runtime) &&
    typeof row.installed === "boolean" &&
    typeof row.authenticated === "boolean" &&
    Array.isArray(row.argvPrefix)
  );
}
function parseRuntimeDescriptors(
  stdout: string,
): RuntimeDescriptor[] | undefined {
  const line = stdout.trim().split("\n").at(-1)?.trim();
  if (!line) return undefined;
  let value: { schema?: unknown; runtimes?: unknown };
  try {
    value = JSON.parse(line) as { schema?: unknown; runtimes?: unknown };
  } catch {
    return undefined;
  }
  if (
    value?.schema !== "localmodels.harness-status/v1" ||
    !Array.isArray(value.runtimes) ||
    !value.runtimes.every(isRuntimeDescriptor)
  )
    return undefined;
  return value.runtimes;
}
function inspectionFromDescriptor(
  runtime: NativeRuntime,
  row: RuntimeDescriptor,
  platform?: NodeJS.Platform,
): RuntimeInspection {
  const targetPlatform = platform ?? process.platform;
  const quote = (value: string) =>
    targetPlatform === "win32"
      ? `'${value.replaceAll("'", "''")}'`
      : `'${value.replaceAll("'", "'\\''")}'`;
  const login = row.loginCommand;
  return {
    runtime,
    executable: row.executable ?? runtime,
    installed: row.installed,
    ready: row.authenticated,
    loginCommand: login
      ? `${targetPlatform === "win32" ? "& " : ""}${[login.executable, ...login.args].map(quote).join(" ")}`
      : "",
    ...(login
      ? {}
      : {
          loginInstructions:
            "Choose an API provider and enter its key in Linger.",
        }),
    descriptor: row,
  };
}
function defaultLoginCommands(
  runtime: NativeRuntime,
  executable: string,
): Pick<RuntimeDescriptor, "loginCommand" | "deviceLoginCommand"> {
  if (runtime === "codex") {
    return {
      loginCommand: { executable, args: ["login"], env: {} },
      deviceLoginCommand: {
        executable,
        args: ["login", "--device-auth"],
        env: {},
      },
    };
  }
  if (runtime === "claude") {
    return {
      loginCommand: { executable, args: ["auth", "login"], env: {} },
    };
  }
  if (runtime === "antigravity") {
    return {
      loginCommand: { executable, args: [], env: {} },
    };
  }
  return { loginCommand: null };
}

function isWithinRoot(baseDir: string, executable: string | null): boolean {
  if (!executable || !path.isAbsolute(executable)) return false;
  const relative = path.relative(baseDir, executable);
  return (
    !!relative &&
    relative !== ".." &&
    !relative.startsWith(`..${path.sep}`) &&
    !path.isAbsolute(relative)
  );
}

function isManagedExecutable(home: string, executable: string | null): boolean {
  return isWithinRoot(root(home), executable);
}

function isStableBundledPiExecutable(
  home: string,
  executable: string | null,
): boolean {
  return isWithinRoot(bundledPiRoot(home), executable);
}

const PROFILE_ENV_KEY: Partial<Record<NativeRuntime, string>> = {
  codex: "CODEX_HOME",
  claude: "CLAUDE_CONFIG_DIR",
  pi: "PI_CODING_AGENT_DIR",
};

export interface ModelSourceRuntimeHints {
  readonly environment: Record<string, string>;
  readonly runtimePaths: Partial<Record<NativeRuntime, string>>;
}

/**
 * Returns only the saved profile environment variable belonging to `runtime`,
 * preventing unselected runtimes' profile directories from leaking into probes.
 */
export function runtimeProfileEnvFor(
  runtime: NativeRuntime,
  environment: Readonly<Record<string, string>>,
): Record<string, string> {
  const key = PROFILE_ENV_KEY[runtime];
  if (!key) return {};
  const value = environment[key];
  return value ? { [key]: value } : {};
}

/**
 * Reads saved runtime profile environment variables and explicit runtime paths
 * from `<home>/.../model-source.json` without spawning Python.
 */
export async function readModelSourceRuntimeHints(
  home: string,
): Promise<ModelSourceRuntimeHints> {
  try {
    const raw = await readPrivate(
      path.join(localmodelsStateDirectory(home), "model-source.json"),
    );
    if (!raw) return { environment: {}, runtimePaths: {} };
    const parsed = JSON.parse(raw) as {
      schema?: unknown;
      environment?: unknown;
      runtime_paths?: unknown;
    };
    if (parsed.schema !== "localmodels.model-source/v1") {
      return { environment: {}, runtimePaths: {} };
    }
    const stateDir = localmodelsStateDirectory(home);
    const toolsDir = localmodelsToolsDirectory(home);
    const sharedLocalmodels = path.join(
      homedir(),
      ".local",
      "share",
      "localmodels",
    );
    const legacyBifrostHomes = [
      path.join(stateDir, "byok-home"),
      path.join(stateDir, "gateway-home"),
      path.join(toolsDir, "byok-home"),
      path.join(toolsDir, "gateway-home"),
      path.join(sharedLocalmodels, "tools", "byok-home"),
      path.join(sharedLocalmodels, "tools", "gateway-home"),
      path.join(sharedLocalmodels, "state", "byok-home"),
      path.join(sharedLocalmodels, "state", "gateway-home"),
    ];
    const environment: Record<string, string> = {};
    if (parsed.environment && typeof parsed.environment === "object") {
      for (const key of [
        "CODEX_HOME",
        "CLAUDE_CONFIG_DIR",
        "PI_CODING_AGENT_DIR",
      ]) {
        const val = (parsed.environment as Record<string, unknown>)[key];
        if (typeof val !== "string" || !path.isAbsolute(val)) continue;
        if (
          key !== "PI_CODING_AGENT_DIR" &&
          legacyBifrostHomes.some((legacy) => isWithinRoot(legacy, val))
        ) {
          continue;
        }
        environment[key] = val;
      }
    }
    const runtimePaths: Partial<Record<NativeRuntime, string>> = {};
    if (parsed.runtime_paths && typeof parsed.runtime_paths === "object") {
      for (const runtime of ["codex", "claude", "pi", "antigravity"] as const) {
        const val = (parsed.runtime_paths as Record<string, unknown>)[runtime];
        if (typeof val !== "string" || !path.isAbsolute(val)) continue;
        if (
          runtime === "pi" &&
          !isManagedExecutable(home, val) &&
          !isStableBundledPiExecutable(home, val)
        ) {
          continue;
        }
        runtimePaths[runtime] = val;
      }
    }
    return { environment, runtimePaths };
  } catch {
    return { environment: {}, runtimePaths: {} };
  }
}

async function isExistingFile(candidate: string): Promise<boolean> {
  try {
    return (await stat(candidate)).isFile();
  } catch {
    return false;
  }
}

function runtimeExecutableNames(
  runtime: NativeRuntime,
  platform: NodeJS.Platform,
): string[] {
  const binName = runtime === "antigravity" ? "agy" : runtime;
  return platform === "win32"
    ? [
        `${binName}.exe`,
        `${binName}.cmd`,
        `${binName}.bat`,
        `${binName}.ps1`,
        binName,
      ]
    : [binName];
}

/**
 * Fast filesystem lookup for a managed runtime binary under `<home>/runtime`,
 * mirroring the daemon's harness layout so `probe-runtimes` can verify managed
 * installs without spawning Python `localmodels harness status`.
 */
export async function discoverManagedRuntimeExecutable(
  home: string,
  runtime: NativeRuntime,
  platform: NodeJS.Platform = process.platform,
  runtimePaths?: Partial<Record<NativeRuntime, string>>,
): Promise<string | undefined> {
  const configured = runtimePaths?.[runtime];
  if (configured && (await isExistingFile(configured))) {
    return configured;
  }
  const names = runtimeExecutableNames(runtime, platform);
  const harnessRoot = root(home);
  for (const name of names) {
    const candidate = path.join(harnessRoot, "bin", name);
    if (await isExistingFile(candidate)) return candidate;
  }
  const toolDir = path.join(harnessRoot, "tools", runtime);
  try {
    const entries = await readdir(toolDir, { withFileTypes: true });
    const versions = entries
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort((a, b) => compareSemver(b, a));
    for (const version of versions) {
      for (const name of names) {
        const direct = path.join(toolDir, version, name);
        if (await isExistingFile(direct)) return direct;
        const nested = path.join(toolDir, version, "bin", name);
        if (await isExistingFile(nested)) return nested;
      }
    }
  } catch {
    // Managed tools directory absent or unreadable.
  }
  if (runtime === "pi") {
    const bundledCandidate = path.join(
      bundledPiRoot(home),
      "bin",
      platform === "win32" ? "pi.exe" : "pi",
    );
    if (await isExistingFile(bundledCandidate)) return bundledCandidate;
  }
  return undefined;
}

export function descriptorFromDaemonObservation(
  runtime: NativeRuntime,
  obs: DaemonRuntimeObservation,
  existing?: RuntimeDescriptor,
): RuntimeDescriptor {
  const base: RuntimeDescriptor = existing ?? {
    runtime,
    executable: null,
    argvPrefix: [],
    installed: false,
    authenticated: false,
    authMode: null,
    loginCommand: null,
  };
  const executable = obs.executable ?? base.executable;
  if (obs.status === "ready") {
    return {
      ...base,
      executable,
      installed: true,
      authenticated: true,
      authMode: base.authMode ?? "authenticated",
      status: "ready",
      version: obs.version ?? null,
      requiredVersion: obs.requiredVersion ?? null,
      ...(executable && !base.loginCommand
        ? defaultLoginCommands(runtime, executable)
        : {}),
    };
  }
  if (obs.status === "authentication_required") {
    return {
      ...base,
      executable,
      installed: true,
      authenticated: false,
      authMode: null,
      status: "authentication_required",
      version: obs.version ?? null,
      requiredVersion: obs.requiredVersion ?? null,
      ...(executable && !base.loginCommand
        ? defaultLoginCommands(runtime, executable)
        : {}),
    };
  }
  if (obs.status === "incompatible") {
    return {
      ...base,
      executable,
      installed: false,
      authenticated: false,
      authMode: null,
      status: "incompatible",
      version: obs.version ?? null,
      requiredVersion: obs.requiredVersion ?? null,
    };
  }
  if (obs.status === "not_installed") {
    return {
      ...base,
      executable: null,
      installed: false,
      authenticated: false,
      authMode: null,
      status: "not_installed",
      version: null,
      requiredVersion: obs.requiredVersion ?? null,
    };
  }
  return {
    ...base,
    executable,
    installed: base.installed || obs.installed,
    authenticated: false,
    authMode: null,
    status: "error",
    version: obs.version ?? null,
    requiredVersion: obs.requiredVersion ?? null,
  };
}

/**
 * Reconciles runtime discovery, version checks and authentication status with
 * `linger-computer-daemon probe-runtimes --json --include-bundled` (single
 * source of truth). Managed binaries under `<home>/runtime/harness` and the
 * stable bundled Pi link under `<home>/runtime/bundled-pi` are passed via
 * `--<runtime>-path` so the daemon verifies those exact executables while
 * falling back cleanly to bundled runtimes when a link is dangling or absent
 * from PATH.
 */
async function reconcileDescriptorsWithDaemon(
  home: string,
  rows: RuntimeDescriptor[],
  options: {
    signal?: AbortSignal;
    env?: NodeJS.ProcessEnv;
    platform?: NodeJS.Platform;
  },
  dependencies: RuntimeDependencies,
): Promise<RuntimeDescriptor[]> {
  if (rows.length === 0) return rows;

  const probe = dependencies.probeRuntimes ?? probeRuntimesWithDaemon;
  const shouldConfigurePath = (row: RuntimeDescriptor): boolean =>
    row.installed &&
    (isManagedExecutable(home, row.executable) ||
      (row.runtime === "pi" &&
        isStableBundledPiExecutable(home, row.executable)));
  const hasCustomProfileEnv = rows.some(
    (row) => row.environment && Object.keys(row.environment).length > 0,
  );
  if (!hasCustomProfileEnv) {
    const configuredPaths: Partial<Record<NativeRuntime, string>> = {};
    for (const row of rows) {
      if (shouldConfigurePath(row)) {
        configuredPaths[row.runtime] = row.executable!;
      }
    }
    const observations = await probe({
      runtimes: rows.map((row) => row.runtime),
      configuredPaths,
      includeBundled: true,
      env: options.env ?? process.env,
      daemonExecutable: dependencies.daemonExecutable,
      platform: options.platform,
      signal: options.signal,
    });
    if (!observations) return rows;
    const byType = new Map(observations.map((obs) => [obs.type, obs]));
    return rows.map((row) => {
      const obs = byType.get(row.runtime);
      return obs ? descriptorFromDaemonObservation(row.runtime, obs, row) : row;
    });
  }

  return Promise.all(
    rows.map(async (row) => {
      const configuredPaths = shouldConfigurePath(row)
        ? { [row.runtime]: row.executable! }
        : undefined;
      const observations = await probe({
        runtimes: [row.runtime],
        configuredPaths,
        includeBundled: true,
        env: { ...(options.env ?? process.env), ...row.environment },
        daemonExecutable: dependencies.daemonExecutable,
        platform: options.platform,
        signal: options.signal,
      });
      const obs = observations?.find((item) => item.type === row.runtime);
      return obs ? descriptorFromDaemonObservation(row.runtime, obs, row) : row;
    }),
  );
}

/**
 * Reads runtime descriptors from `localmodels harness status` without probing
 * `local-daemon`. Callers that only need managed profile environment variables,
 * executable paths, or model configuration use this directly without triggering
 * CLI authentication probes.
 */
export async function inspectRuntimeDescriptors(
  home: string,
  options: {
    signal?: AbortSignal;
    env?: NodeJS.ProcessEnv;
    runtime?: NativeRuntime;
    platform?: NodeJS.Platform;
  } = {},
  dependencies: Pick<RuntimeDependencies, "localmodels"> = {},
): Promise<RuntimeDescriptor[]> {
  options.signal?.throwIfAborted();
  try {
    const result = await (dependencies.localmodels ?? runLocalmodels)(
      home,
      [
        "harness",
        "status",
        "--root",
        root(home),
        ...(options.runtime ? ["--runtime", options.runtime] : []),
        "--json",
      ],
      { signal: options.signal, env: options.env, timeoutMs: 120000 },
    );
    options.signal?.throwIfAborted();
    if (result.code !== 0)
      throw unavailable({ args: ["harness", "status"], result });
    const runtimes = parseRuntimeDescriptors(result.stdout);
    if (!runtimes) throw unavailable();
    return runtimes;
  } catch (error) {
    options.signal?.throwIfAborted();
    if ((error as { code?: string })?.code === "COMMAND_TIMEOUT") throw error;
    const failure = runtimeVersionFailure(error);
    if (failure)
      throw Object.assign(new Error(failure.message), { code: failure.code });
    if (error instanceof Error && runtimeFailureCode(error)) throw error;
    throw unavailable();
  }
}
/**
 * Only the instance's chosen Harness is an explicit Computer binding, with
 * the subscription runtimes setup linked beside it (linked-runtimes.json)
 * once they are installed. The chosen runtime's row comes first.
 */
export async function inspectSelectedRuntimeDescriptors(
  home: string,
  instanceRoot: string,
  dependencies: Pick<RuntimeDependencies, "localmodels"> = {},
): Promise<RuntimeDescriptor[]> {
  const choice = await readSetupChoice({ root: instanceRoot });
  if (!choice || choice === "local-models") return [];
  const linked = await inspectLinkedRuntimeDescriptors(
    home,
    instanceRoot,
    dependencies,
  );
  const rows = await inspectRuntimeDescriptors(
    home,
    { runtime: choice },
    dependencies,
  );
  return [
    ...rows.filter((row) => row.runtime === choice),
    ...linked.filter((row) => row.runtime !== choice),
  ];
}
/** The installed runtimes setup linked beside the chosen one. */
export async function inspectLinkedRuntimeDescriptors(
  home: string,
  instanceRoot: string,
  dependencies: Pick<RuntimeDependencies, "localmodels"> = {},
): Promise<RuntimeDescriptor[]> {
  const choice = await readSetupChoice({ root: instanceRoot });
  if (choice !== "codex" && choice !== "claude" && choice !== "antigravity")
    return [];
  const linked = (await readLinkedRuntimes({ root: instanceRoot })).filter(
    (runtime) => runtime !== choice,
  );
  const rows: RuntimeDescriptor[] = [];
  for (const runtime of linked) {
    const found = await inspectRuntimeDescriptors(
      home,
      { runtime },
      dependencies,
    );
    rows.push(
      ...found.filter((row) => row.runtime === runtime && row.installed),
    );
  }
  return rows;
}
export function runtimeEnvironmentFromDescriptors(
  descriptors: RuntimeDescriptor[],
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const row of descriptors) {
    for (const key of [
      "CODEX_HOME",
      "CLAUDE_CONFIG_DIR",
      "PI_CODING_AGENT_DIR",
    ]) {
      if (row.environment?.[key] !== undefined) env[key] = row.environment[key];
    }
    const key = `LINGER_${row.runtime.toUpperCase()}_PATH`;
    if (row.installed && row.executable) {
      if (row.argvPrefix.length)
        throw new Error(
          "The upstream Runtime descriptor requires arguments unsupported by Computer.",
        );
      env[key] = row.executable;
    }
  }
  return env;
}
function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}

function matchesBundledPiVersion(stdout: string, version: string): boolean {
  const firstLine = stdout
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .find((line) => line.length > 0);
  if (!firstLine) return false;
  if (firstLine === version) return true;
  const pattern = new RegExp(`(?:^|\\s)${escapeRegExp(version)}(?:\\s|$)`, "u");
  return pattern.test(firstLine);
}

function mergeProcessEnvironment(
  base: NodeJS.ProcessEnv,
  overrides: NodeJS.ProcessEnv | undefined,
  platform: NodeJS.Platform,
): NodeJS.ProcessEnv {
  if (!overrides) return base;
  if (platform !== "win32") return { ...base, ...overrides };
  // Windows environment names are case-insensitive; remove differing-case keys
  // (such as inherited `Path` when an override supplies `PATH`) so overrides
  // replace rather than duplicate values.
  const overrideKeys = new Set(
    Object.keys(overrides).map((key) => key.toUpperCase()),
  );
  const merged: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(base)) {
    if (!overrideKeys.has(key.toUpperCase())) merged[key] = value;
  }
  return { ...merged, ...overrides };
}

async function tryFastBindBundledPi(
  options: RuntimePreparationOptions,
  dependencies: RuntimeDependencies,
): Promise<InstallOutcome | undefined> {
  const platform = options.platform ?? process.platform;
  const bundledPi = await (dependencies.resolveBundledPi ?? resolveBundledPi)({
    platform,
  });
  if (!bundledPi) return undefined;
  const effectiveEnv = mergeProcessEnvironment(
    process.env,
    options.env,
    platform,
  );
  const higher = await findHigherPrecedencePi(effectiveEnv, {
    home: options.home,
    bundledPi,
    platform,
  });
  if (higher) return undefined;
  options.signal.throwIfAborted();
  const stable = await ensureStableBundledPi(options.home, bundledPi, {
    platform,
  });
  options.signal.throwIfAborted();
  try {
    const result = await (dependencies.run ?? runProcess)(
      stable.executable,
      ["--version"],
      {
        env: effectiveEnv,
        signal: options.signal,
        timeoutMs: 15_000,
      },
    );
    if (
      result.code !== 0 ||
      !matchesBundledPiVersion(result.stdout, bundledPi.version)
    ) {
      options.onEvent({
        kind: "log",
        stage: "runtime",
        message: `Bundled Pi ${bundledPi.version} version check did not match; falling back to harness plan/apply.\n`,
      });
      return undefined;
    }
  } catch (error) {
    if (options.signal.aborted) throw error;
    options.onEvent({
      kind: "log",
      stage: "runtime",
      message: `Bundled Pi ${bundledPi.version} verification failed; falling back to harness plan/apply.\n`,
    });
    return undefined;
  }
  const descriptor: RuntimeDescriptor = {
    runtime: "pi",
    executable: stable.executable,
    argvPrefix: [],
    installed: true,
    authenticated: false,
    authMode: null,
    status: "authentication_required",
    version: bundledPi.version,
    loginCommand: null,
  };
  options.onEvent({
    kind: "log",
    stage: "runtime",
    message: `Reusing verified bundled Pi ${bundledPi.version} directly (skipped harness plan/apply).\n`,
  });
  return {
    code: 0,
    state: "ready",
    message: "pi is installed. Authentication will be checked separately.",
    details: { executable: stable.executable, descriptor },
  };
}

/** Upstream owns artifact locks, discovery, install strategy, verification and publication. */
export async function installNativeRuntime(
  runtime: NativeRuntime,
  options: RuntimePreparationOptions,
  dependencies: RuntimeDependencies = {},
): Promise<InstallOutcome> {
  options.signal.throwIfAborted();
  if (runtime === "pi" && options.skipHarnessWhenBundledPiMatches) {
    const fastBound = await tryFastBindBundledPi(options, dependencies);
    if (fastBound) return fastBound;
  }
  const effectiveEnv =
    options.env ??
    (options.resolveEnv ? await options.resolveEnv() : undefined);
  const effectiveOptions: RuntimePreparationOptions =
    effectiveEnv !== undefined ? { ...options, env: effectiveEnv } : options;

  // Delegate subscription runtimes to `linger-computer-daemon runtime-setup
  // install --jsonl` so Setup shares the exact same Go `runtimesetup.Manager`
  // + `localmodels harness` install engine as Web Settings. Pi is strictly
  // Linger-managed for Local Models and BYOK, so it stays on bundled Pi
  // fast-bind / direct `localmodels harness` plan/apply below. Skip only when
  // tests inject a mock `localmodels` runner directly without requesting
  // daemon delegation.
  if (
    isDaemonRuntimeSetupRuntime(runtime) &&
    (!dependencies.localmodels || dependencies.installWithDaemon)
  ) {
    const installViaDaemon =
      dependencies.installWithDaemon ?? installRuntimeWithDaemon;
    const pinned = pinnedToolSource();
    const computerTool = pinned
      ? await localmodelsComputerTool(options.home, pinned, {
          signal: options.signal,
          allowMissingLingerVersion: true,
        }).catch((error: unknown) => {
          options.signal.throwIfAborted();
          void error;
          return undefined;
        })
      : undefined;
    const daemonResult = await installViaDaemon({
      runtime,
      harnessRoot: root(options.home),
      ...(computerTool ? { tool: computerTool } : {}),
      nodeExecutable: process.execPath,
      env: effectiveEnv ?? process.env,
      daemonExecutable: dependencies.daemonExecutable,
      platform: options.platform,
      signal: options.signal,
      onEvent: options.onEvent,
    });
    if (daemonResult) {
      const executable = daemonResult.executable ?? null;
      const descriptor: RuntimeDescriptor = {
        runtime,
        executable,
        argvPrefix: [],
        installed: daemonResult.installed,
        authenticated: daemonResult.authenticated,
        authMode: daemonResult.authenticated ? "authenticated" : null,
        status: daemonResult.authenticated
          ? "ready"
          : "authentication_required",
        version: daemonResult.version ?? null,
        ...(executable
          ? defaultLoginCommands(runtime, executable)
          : { loginCommand: null }),
      };
      return {
        code: 0,
        state: "ready",
        message: `${runtime} is installed. Authentication will be checked separately.`,
        details: { executable: executable ?? runtime, descriptor },
      };
    }
  }

  const tool = dependencies.localmodels ?? runLocalmodels;
  const plans = path.join(path.resolve(options.home), "setup", "harness-plans");
  await privateDirectory(plans);
  options.signal.throwIfAborted();
  const temporary = await realpath(await mkdtemp(path.join(plans, "plan-")));
  try {
    await privateDirectory(temporary);
    const file = path.join(temporary, "plan.json");
    const planned = await tool(
      options.home,
      [
        "harness",
        "plan",
        "--runtime",
        runtime,
        "--root",
        root(options.home),
        "--node",
        process.execPath,
        "--out",
        file,
        "--json",
      ],
      {
        signal: options.signal,
        env: effectiveEnv,
        timeoutMs: 120000,
        onEvent: options.onEvent,
      },
    );
    if (planned.code !== 0)
      throw unavailable({
        args: ["harness", "plan"],
        result: planned,
        onEvent: options.onEvent,
      });
    const plan = JSON.parse(await readFile(file, "utf8")) as {
      schema: string;
      id: string;
      runtime: string;
    };
    if (
      plan.schema !== "localmodels.harness-plan/v1" ||
      plan.runtime !== runtime ||
      !/^[a-f0-9]{64}$/.test(plan.id)
    )
      throw unavailable();
    const apply = async () => {
      options.signal.throwIfAborted();
      const applied = await tool(
        options.home,
        ["harness", "apply", file, "--approve", plan.id, "--jsonl"],
        {
          signal: options.signal,
          env: effectiveEnv,
          timeoutMs: 20 * 60000,
          onEvent: options.onEvent,
          progressName: runtime,
        },
      );
      if (applied.code !== 0)
        throw unavailable({
          args: ["harness", "apply"],
          result: applied,
          onEvent: options.onEvent,
        });
      return applied;
    };
    let applied: LocalmodelsResult;
    try {
      applied = await apply();
    } catch (error) {
      // On Windows the kit's version probe right after unpacking can fail
      // to spawn the fresh executable (antivirus still holds it), which it
      // reports as an execution failure. One later attempt usually succeeds;
      // it downloads again because the kit discards its stage on failure.
      if (
        (options.platform ?? process.platform) !== "win32" ||
        options.signal.aborted ||
        (error as { code?: string })?.code !==
          "RUNTIME_VERSION_EXECUTION_FAILED"
      )
        throw error;
      options.onEvent?.({
        kind: "log",
        stage: "runtime",
        message: `The ${runtime} version check failed right after install; retrying once.\n`,
      });
      await delay(3_000, undefined, { signal: options.signal });
      applied = await apply();
    }
    // `localmodels harness apply --jsonl` prints the post-install
    // localmodels.harness-status/v1 document as its final stdout line.
    // Reusing it avoids a redundant status invocation right after apply.
    const appliedRow = parseRuntimeDescriptors(applied.stdout)?.find(
      (item) => item.runtime === runtime,
    );
    const reconciledAppliedRow = appliedRow
      ? (
          await reconcileDescriptorsWithDaemon(
            options.home,
            [appliedRow],
            effectiveOptions,
            dependencies,
          )
        )[0]
      : undefined;
    const state = reconciledAppliedRow
      ? inspectionFromDescriptor(
          runtime,
          reconciledAppliedRow,
          options.platform,
        )
      : await inspectRuntime(runtime, effectiveOptions, dependencies);
    if (!state.installed) throw unavailable();
    return {
      code: 0,
      state: "ready",
      message: `${runtime} is installed. Authentication will be checked separately.`,
      details: { executable: state.executable, descriptor: state.descriptor },
    };
  } catch (error) {
    options.signal.throwIfAborted();
    if ((error as { code?: string })?.code === "COMMAND_TIMEOUT") throw error;
    const failure = runtimeVersionFailure(error);
    if (failure)
      throw Object.assign(new Error(failure.message), { code: failure.code });
    if (error instanceof Error && runtimeFailureCode(error)) throw error;
    throw unavailable();
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
}
export interface RuntimeInspection {
  runtime: NativeRuntime;
  executable: string;
  installed: boolean;
  ready: boolean;
  loginCommand: string;
  loginInstructions?: string;
  descriptor: RuntimeDescriptor;
}
/**
 * Codex or Claude Code exactly as Local Computer sees it: the
 * local-computer daemon's discovery, version floor and sign-in check
 * (`probe-runtimes`), with nothing from localmodels. Undefined when no daemon
 * binary is available.
 */
export async function inspectRuntimeWithDaemon(
  runtime: NativeRuntime,
  options: Omit<RuntimePreparationOptions, "onEvent">,
  dependencies: RuntimeDependencies = {},
): Promise<RuntimeInspection | undefined> {
  const probe = dependencies.probeRuntimes ?? probeRuntimesWithDaemon;
  const observations = await probe({
    runtimes: [runtime],
    harnessRoot: root(options.home),
    includeBundled: true,
    env: { ...process.env, ...options.env },
    daemonExecutable: dependencies.daemonExecutable,
    platform: options.platform,
    signal: options.signal,
  });
  if (!observations) return undefined;
  const obs = observations.find((item) => item.type === runtime);
  const descriptor: RuntimeDescriptor = obs
    ? descriptorFromDaemonObservation(runtime, obs)
    : {
        runtime,
        executable: null,
        argvPrefix: [],
        installed: false,
        authenticated: false,
        authMode: null,
        status: "not_installed",
        loginCommand: null,
      };
  return inspectionFromDescriptor(runtime, descriptor, options.platform);
}

/**
 * Whether localmodels ever installed a Harness or private profile for
 * `runtime` under this home. Only such a runtime has a private copy (or
 * sign-in) that the daemon cannot find by itself; another runtime's managed
 * directory (for example switching from managed Claude Code to host Codex)
 * must not force a Python `localmodels harness status` probe.
 */
async function hasManagedHarness(
  home: string,
  runtime: NativeRuntime,
  platform: NodeJS.Platform = process.platform,
): Promise<boolean> {
  const harnessRoot = root(home);
  for (const dir of [
    path.join(harnessRoot, "tools", runtime),
    path.join(harnessRoot, "runtime", runtime),
  ]) {
    if (
      await stat(dir).then(
        (info) => info.isDirectory(),
        () => false,
      )
    )
      return true;
  }
  for (const name of runtimeExecutableNames(runtime, platform)) {
    if (await isExistingFile(path.join(harnessRoot, "bin", name))) return true;
  }
  return false;
}

/**
 * Codex and Claude Code come from the daemon alone unless localmodels
 * installed a private copy of that runtime here before; then its descriptor is
 * read and reconciled with the daemon as before. Pi keeps its bundled path.
 */
export async function inspectRuntime(
  runtime: NativeRuntime,
  options: Omit<RuntimePreparationOptions, "onEvent">,
  dependencies: RuntimeDependencies = {},
): Promise<RuntimeInspection> {
  // Prefer local-daemon directly so fresh installs and bundled Pi need no
  // Python subprocess when the daemon binary is available.
  if (
    (runtime === "pi" && !dependencies.localmodels) ||
    (runtime !== "pi" &&
      !(await hasManagedHarness(options.home, runtime, options.platform)))
  ) {
    const seen = await inspectRuntimeWithDaemon(runtime, options, dependencies);
    if (seen) return seen;
  }
  let row: RuntimeDescriptor | undefined;
  try {
    const rows = await inspectRuntimeDescriptors(
      options.home,
      {
        signal: options.signal,
        env: options.env,
        runtime,
        platform: options.platform,
      },
      dependencies,
    );
    row = rows.find((item) => item.runtime === runtime);
    if (!row) throw unavailable();
    const reconciled = await reconcileDescriptorsWithDaemon(
      options.home,
      [row],
      options,
      dependencies,
    );
    return inspectionFromDescriptor(
      runtime,
      reconciled[0] ?? row,
      options.platform,
    );
  } catch (error) {
    options.signal?.throwIfAborted();
    if ((error as { code?: string })?.code === "COMMAND_TIMEOUT") throw error;
    if (runtimeVersionFailure(error)) throw error;
    // When localmodels no longer provides harness status (or is unavailable),
    // local-daemon still supplies authoritative host runtime discovery and auth.
    const seen = await inspectRuntimeWithDaemon(runtime, options, dependencies);
    if (seen) return seen;
    throw error;
  }
}
export async function prepareRuntime(
  runtime: NativeRuntime,
  options: RuntimePreparationOptions & {
    reuseInstalled?: boolean;
    reuseInstalledIfCompatible?: boolean;
    // BYOK writes its model settings into the private Harness profile, so it
    // keeps installing through localmodels instead of using the system copy.
    managedHarness?: boolean;
    onDescriptor?: (descriptor: RuntimeDescriptor) => void;
  },
  dependencies: RuntimeDependencies = {},
): Promise<InstallOutcome> {
  let state: RuntimeInspection | undefined;
  let fallbackEnv = options.env;
  // Codex and Claude Code already on this computer (as the daemon finds and
  // checks them) are used as they are; only a missing or too old one is
  // installed. Cross-version updates (`reuseInstalledIfCompatible`) use the
  // baseline-checked reuse path below so outdated runtimes still upgrade.
  if (
    options.reuseInstalled ||
    (runtime !== "pi" &&
      !options.managedHarness &&
      !options.reuseInstalledIfCompatible)
  ) {
    try {
      const existing = await inspectRuntime(runtime, options, dependencies);
      if (existing.installed) {
        options.onEvent({
          kind: "log",
          stage: "runtime",
          message: `Reusing the installed ${runtime} runtime.\n`,
        });
        state = existing;
      } else if (!fallbackEnv) {
        fallbackEnv = runtimeEnvironmentFromDescriptors([existing.descriptor]);
      }
    } catch (error) {
      if (options.signal.aborted) throw error;
    }
  }
  if (!state && options.reuseInstalledIfCompatible) {
    try {
      const platform = options.platform ?? process.platform;
      const hints = await readModelSourceRuntimeHints(options.home);
      const profileEnv = runtimeProfileEnvFor(runtime, hints.environment);
      const configured = await discoverManagedRuntimeExecutable(
        options.home,
        runtime,
        platform,
        hints.runtimePaths,
      );
      const probe = dependencies.probeRuntimes ?? probeRuntimesWithDaemon;
      const observations = await probe({
        runtimes: [runtime],
        harnessRoot: root(options.home),
        ...(configured ? { configuredPaths: { [runtime]: configured } } : {}),
        includeBundled: true,
        env: { ...process.env, ...options.env, ...profileEnv },
        daemonExecutable: dependencies.daemonExecutable,
        platform,
        signal: options.signal,
      });
      const obs = observations?.find((item) => item.type === runtime);
      const baseline =
        dependencies.runtimeBaselines?.[runtime] ??
        (configuredDevTool()
          ? undefined
          : (
              await resolveEffectiveToolSource(
                options.home,
                pinnedToolSource(),
                { retireStale: false, allowMissingLingerVersion: true },
              )
            ).source?.runtimeBaselines?.[runtime]);
      const compatibleVersion =
        !baseline || semverAtLeast(obs?.version, baseline);
      const compatibleStatus =
        obs?.status === "ready" || obs?.status === "authentication_required";
      if (
        obs &&
        obs.installed &&
        compatibleStatus &&
        Boolean(obs.executable) &&
        compatibleVersion
      ) {
        const seedDescriptor: RuntimeDescriptor | undefined =
          Object.keys(profileEnv).length > 0
            ? {
                runtime,
                executable: null,
                argvPrefix: [],
                installed: false,
                authenticated: false,
                authMode: null,
                loginCommand: null,
                environment: profileEnv,
              }
            : undefined;
        const descriptor = descriptorFromDaemonObservation(
          runtime,
          obs,
          seedDescriptor,
        );
        const versionSuffix = obs.version ? ` (${obs.version})` : "";
        options.onEvent({
          kind: "log",
          stage: "runtime",
          message: `Reusing compatible installed ${runtime}${versionSuffix} across update (skipped harness plan/apply).\n`,
        });
        state = inspectionFromDescriptor(runtime, descriptor, platform);
      }
    } catch (error) {
      if (options.signal.aborted) throw error;
    }
  }
  if (!state) {
    const { prepareDependencies } = await import("./dependencies.js");
    const installed = await prepareDependencies(
      {
        ...options,
        ...(fallbackEnv ? { env: fallbackEnv } : {}),
        dependency: runtime,
      },
      dependencies,
    );
    if (installed.code !== 0) return installed;
    const details = installed.details as { descriptor?: unknown } | undefined;
    // installNativeRuntime already reconciled details.descriptor with local-daemon.
    state =
      isRuntimeDescriptor(details?.descriptor) &&
      details.descriptor.runtime === runtime
        ? inspectionFromDescriptor(
            runtime,
            details.descriptor,
            options.platform,
          )
        : await inspectRuntime(runtime, options, dependencies);
  }
  options.onDescriptor?.(state.descriptor);
  if (state.ready)
    return {
      code: 0,
      state: "ready",
      message: `${runtime} is installed and authenticated.`,
      details: state,
    };
  const message = `${runtime} requires authentication. Continue in Linger or choose to sign in later; business services remain available.`;
  options.onEvent({
    kind: "stage",
    stage: "runtime",
    state: "waiting_user",
    message,
  });
  return {
    code: 4,
    state: "action_required",
    message,
    details: {
      code: "RUNTIME_AUTH_REQUIRED",
      runtime,
      executable: state.executable,
      loginCommand: state.loginCommand,
      ...(state.loginInstructions
        ? { loginInstructions: state.loginInstructions }
        : {}),
    },
  };
}
