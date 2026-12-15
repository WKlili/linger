import { existsSync } from "node:fs";
import path from "node:path";

import { resolveDaemonExecutable } from "./daemon-executable.js";
import { effectiveLingerAppVersion } from "./localmodels-active.js";
import {
  installedPinnedTool,
  LOCALMODELS_KIT_VERIFICATION_FAILED,
  localmodelsBaseDirectory,
  localmodelsStateDirectory,
  modelServicesRoot,
  retireLegacyBifrost,
  stopLocalmodels,
  type LocalmodelsToolLocation,
  type LocalmodelsToolSource,
} from "./localmodels-tool.js";
import { retireLegacyFoundationsController } from "./model-gateway.js";
import { runProcess } from "./process.js";

const DEFAULT_DAEMON_STOP_TIMEOUT_MS = 15_000;
const MAX_DAEMON_STOP_TIMEOUT_MS = 120_000;
const PROCESS_EXIT_GRACE_MS = 5_000;

// Older linger-computer-daemon binaries reject the `localmodels` subcommand
// with empty stdout and an argument/config error on stderr.
const UNSUPPORTED_LOCALMODELS_SUBCOMMAND =
  /requires --config|unknown command|flag provided but not defined/i;

export interface DaemonLocalModelsStopOptions {
  readonly signal: AbortSignal;
  readonly log?: (message: string) => void;
  readonly daemonStateDirectory?: string;
  readonly daemonExecutable?: string;
  readonly toolSource?: LocalmodelsToolSource;
  readonly keepController?: boolean;
  readonly deadlineAt?: number;
  readonly timeoutMs?: number;
  readonly env?: NodeJS.ProcessEnv;
  readonly platform?: NodeJS.Platform;
  readonly arch?: string;
}

export interface DaemonLocalModelsStopDependencies {
  readonly run?: typeof runProcess;
  readonly resolveTool?: (
    home: string,
  ) => Promise<LocalmodelsToolLocation | undefined>;
  readonly fallbackStop?: typeof stopLocalmodels;
  readonly retireController?: typeof retireLegacyFoundationsController;
  readonly retireBifrost?: typeof retireLegacyBifrost;
}

export interface DaemonLocalModelsStopSummary {
  readonly ok: boolean;
  readonly delegated: boolean;
  readonly usedFullShutdown: boolean;
  readonly resumableModels: readonly string[];
  readonly unloadedModels: readonly string[];
  readonly stoppedSidecars: readonly string[];
  readonly errors: readonly string[];
}

function hasOfflineStopState(home: string): boolean {
  const stateDir = localmodelsStateDirectory(home);
  return (
    existsSync(path.join(stateDir, "speech", "runtime.json")) ||
    existsSync(path.join(stateDir, "tts", "runtime.json")) ||
    existsSync(path.join(modelServicesRoot(home), "control.json"))
  );
}

function resolveStopTimeoutMs(options: DaemonLocalModelsStopOptions): number {
  if (options.timeoutMs !== undefined && Number.isFinite(options.timeoutMs)) {
    return Math.max(
      1_000,
      Math.min(MAX_DAEMON_STOP_TIMEOUT_MS, Math.round(options.timeoutMs)),
    );
  }
  if (options.deadlineAt !== undefined && Number.isFinite(options.deadlineAt)) {
    return Math.max(
      1_000,
      Math.min(
        MAX_DAEMON_STOP_TIMEOUT_MS,
        Math.round(options.deadlineAt - Date.now()),
      ),
    );
  }
  return DEFAULT_DAEMON_STOP_TIMEOUT_MS;
}

function parseStopJson(stdout: string): Record<string, unknown> | undefined {
  const trimmed = stdout.trim();
  if (!trimmed) return undefined;
  try {
    const value = JSON.parse(trimmed) as unknown;
    return value && typeof value === "object" && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

function stringList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is string => typeof item === "string");
}

/**
 * Stops local models, Speech/TTS sidecars, and any legacy foundations
 * controller via `linger-computer-daemon localmodels stop`. When a resident
 * Daemon owns the state directory, the CLI delegates to its owner-only
 * `POST /localmodels/stop` endpoint; otherwise Go executes the same stop
 * sequence offline under a lightweight lock without creating `operation.sqlite`.
 */
export async function stopLocalmodelsWithDaemon(
  home: string,
  options: DaemonLocalModelsStopOptions,
  dependencies: DaemonLocalModelsStopDependencies = {},
): Promise<DaemonLocalModelsStopSummary | undefined> {
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  const lingerVersion = effectiveLingerAppVersion(env);

  let tool: LocalmodelsToolLocation | undefined;
  try {
    tool = await (
      dependencies.resolveTool ??
      ((targetHome) =>
        installedPinnedTool(targetHome, options.toolSource, {
          ...(lingerVersion ? { lingerVersion } : {}),
          // Stopping never installs a kit, so an unknown Shell version must not
          // downgrade the active kit to the bundled one.
          allowMissingLingerVersion: true,
          platform,
          ...(options.arch ? { arch: options.arch } : {}),
        }))
    )(home);
  } catch (error) {
    throw Object.assign(
      new Error(error instanceof Error ? error.message : String(error), {
        cause: error,
      }),
      {
        code: LOCALMODELS_KIT_VERIFICATION_FAILED,
      },
    );
  }

  const daemon = dependencies.run
    ? (options.daemonExecutable ?? env.LINGER_COMPUTER_DAEMON ?? null)
    : resolveDaemonExecutable(env, options.daemonExecutable, platform);

  const retireBifrost = () =>
    (dependencies.retireBifrost ?? retireLegacyBifrost)(home, {
      signal: options.signal,
      log: options.log,
    });

  if (!tool && !options.daemonStateDirectory && !hasOfflineStopState(home)) {
    await retireBifrost();
    return undefined;
  }
  options.signal.throwIfAborted();

  if (!daemon) {
    if (!tool) {
      if (!options.keepController) {
        await (
          dependencies.retireController ?? retireLegacyFoundationsController
        )(home, options.signal);
      }
      await retireBifrost();
      return undefined;
    }
    await (dependencies.fallbackStop ?? stopLocalmodels)(home, {
      signal: options.signal,
      log: options.log,
      keepController: options.keepController,
      deadlineAt: options.deadlineAt,
    });
    return undefined;
  }

  const timeoutMs = resolveStopTimeoutMs(options);
  const stateDir = localmodelsStateDirectory(home);
  const baseDir = localmodelsBaseDirectory(home);
  const foundationsRoot = modelServicesRoot(home);
  const args = [
    "localmodels",
    "stop",
    "--json",
    "--timeout",
    `${timeoutMs}ms`,
    "--state-dir",
    stateDir,
    "--base-dir",
    baseDir,
    "--foundations-root",
    foundationsRoot,
  ];
  if (options.daemonStateDirectory) {
    args.push("--daemon-state-dir", options.daemonStateDirectory);
  }
  if (tool) {
    args.push("--python", tool.python, "--module-dir", tool.moduleDir);
  }
  if (options.keepController) {
    args.push("--keep-controller");
  }

  const run = dependencies.run ?? runProcess;
  const startedAt = Date.now();
  const result = await run(daemon, args, {
    env,
    signal: options.signal,
    timeoutMs: timeoutMs + PROCESS_EXIT_GRACE_MS,
  });

  if (
    result.code !== 0 &&
    !result.stdout.trim() &&
    UNSUPPORTED_LOCALMODELS_SUBCOMMAND.test(result.stderr)
  ) {
    if (!tool) {
      if (!options.keepController) {
        await (
          dependencies.retireController ?? retireLegacyFoundationsController
        )(home, options.signal);
      }
      await retireBifrost();
      return undefined;
    }
    options.log?.(
      "Computer daemon does not support localmodels stop; falling back to localmodels CLI stop.",
    );
    await (dependencies.fallbackStop ?? stopLocalmodels)(home, {
      signal: options.signal,
      log: options.log,
      keepController: options.keepController,
      deadlineAt: options.deadlineAt,
    });
    return undefined;
  }

  const parsed = parseStopJson(result.stdout);
  const elapsed = ((Date.now() - startedAt) / 1000).toFixed(1);
  const errors = stringList(parsed?.errors);
  const singleError =
    typeof parsed?.error === "string" && parsed.error
      ? parsed.error
      : undefined;
  if (singleError && !errors.includes(singleError)) {
    errors.push(singleError);
  }
  const summary: DaemonLocalModelsStopSummary = {
    ok: result.code === 0 && parsed?.ok === true,
    delegated: parsed?.delegated === true,
    usedFullShutdown: parsed?.used_full_shutdown === true,
    resumableModels: stringList(parsed?.resumable_models),
    unloadedModels: stringList(parsed?.unloaded_models),
    stoppedSidecars: stringList(parsed?.stopped_sidecars),
    errors,
  };

  if (!summary.ok) {
    await retireBifrost().catch(() => undefined);
    const detail =
      errors.join("; ") ||
      result.stderr.trim() ||
      `daemon localmodels stop exited with code ${result.code}`;
    options.log?.(`Computer daemon localmodels stop failed in ${elapsed}s.`);
    throw new Error(detail);
  }

  await retireBifrost();
  options.log?.(
    `Stopped local models via Computer daemon in ${elapsed}s (delegated=${summary.delegated}, full=${summary.usedFullShutdown}).`,
  );
  return summary;
}
