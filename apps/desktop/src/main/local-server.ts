import { spawn } from "node:child_process";
import {
  createHash,
  randomBytes,
  randomUUID,
  type KeyObject,
} from "node:crypto";
import {
  closeSync,
  createReadStream,
  existsSync,
  openSync,
  readFileSync,
} from "node:fs";
import {
  chmod,
  constants as fsConstants,
  copyFile,
  cp,
  lstat,
  mkdir,
  readdir,
  readFile,
  realpath,
  rm,
  stat,
  statfs,
  writeFile,
} from "node:fs/promises";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { createInterface } from "node:readline";
import { Transform, type Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { setTimeout as delay } from "node:timers/promises";
import { createZstdDecompress } from "node:zlib";

import {
  LocalIdentityError,
  localSessionProof,
  proveLocalIdentity,
  readLocalIdentity,
  readLocalLogin,
  writeLocalLoginEmail,
  writeLocalLoginPassword,
} from "@linger/local-installation/account";
import {
  extractArchiveFallback,
  tarCommand,
} from "@linger/local-installation/archive";
import { stopLocalmodelsWithDaemon } from "@linger/local-installation/daemon-localmodels";
import { downloadInRegion } from "@linger/local-installation/region";
import { latestLegacyBackup } from "@linger/local-installation/legacy-database";
import { legacyMigrationPending } from "@linger/local-installation/home";
import {
  loadInstance,
  privateDirectory,
} from "@linger/local-installation/instance";
import {
  isStopCoveredByCompletion,
  readStopCompletion,
} from "@linger/local-installation/stop-completion";
import {
  foldersInUse,
  inspectNativeProcess,
} from "@linger/local-installation/native-process";
import {
  ENV_LOCALMODELS_UPDATE_CHANNEL,
  isValidSemver,
  resolveConfiguredKitChannel,
  resolveEffectiveToolSource,
} from "@linger/local-installation/localmodels-active";
import {
  localmodelsToolEnvironment,
  localmodelsToolFromEnvironment,
  type LocalmodelsComputerTool,
} from "@linger/local-installation/localmodels-computer";
import {
  bundledToolArchivePath,
  configuredDevTool,
  ensureLocalmodelsTool,
  installedPinnedTool,
  localmodelsBaseDirectory,
  localmodelsStateDirectory,
  readPublishedTool,
} from "@linger/local-installation/localmodels-tool";
import {
  formatGpuMemoryShortfall,
  type GpuMemoryShortfall,
  gpuMemoryShortfall,
  normalizeFailurePunctuation,
} from "@linger/local-installation/localmodels-failure";
import {
  canBuildNativeServicesFromSource,
  canCompileTeamhubFromSource,
  localRunnerGatewayUrl,
  validateSourceRepository,
} from "@linger/local-installation/source-checkout";
import type { LegacyInstanceSkipped } from "@linger/local-installation/legacy-migration";
import {
  GROUP_ID_PATTERN,
  SETUP_ENGINES,
  SETUP_ENGINE_DISPLAY_NAMES,
  SETUP_FITS,
  SETUP_OFFLOAD_MODES,
  SETUP_QUANT_FIDELITIES,
  SETUP_QUANT_METHODS,
  parseRecommendationReasons,
  parseSetupModelEnum,
  sanitizeBaselineComparison,
} from "@linger/local-installation/setup-models";
import {
  LIBRARY_MODEL_ID,
  parseGpuVendor,
  type SetupChoice,
  type SetupMemory,
  setupChoices,
} from "@linger/local-installation/setup-plan";
import {
  removeRetrying,
  renameRetrying,
} from "@linger/local-installation/fs-retry";
import {
  markNativeRuntimeVerified,
  nativeRuntimeVerified,
  NATIVE_RUNTIME_DIRECTORY,
  readNativeRuntime,
} from "@linger/local-installation/native-runtime";
import { linuxNodeFdHygieneArgs } from "@linger/local-installation/native-process-fds";
import { windowsTreeTermination } from "@linger/local-installation/process";
import {
  installTeamhubBinaries,
  readTeamhubBinaries,
  TEAMHUB_BINARY_DIRECTORY,
  teamhubBinaryStampsFile,
} from "@linger/local-installation/teamhub-binaries";
import { redact } from "@linger/local-installation/redaction";
import {
  windowsPrivateLocation,
  windowsPrivateRefusal,
  type WindowsPrivateRefusal,
} from "@linger/local-installation/windows-private";
import {
  adoptUserEnvironment,
  userEnvironmentPending,
} from "@linger/local-installation/user-environment";

import {
  NODE_RUNTIME_RELEASES,
  NODE_RUNTIME_VERSION,
  nodeRuntimeDownloadUrls,
} from "../../../../scripts/local-computer-node-distributions.mjs";
import type { DesktopConfig } from "./config.js";
import type { Logger } from "./log.js";
import type { Module, ModuleContext, StopReason } from "./modules.js";
import {
  type WindowLoadReason,
  parseServerUrl,
  sameOrigin,
} from "./navigation.js";
import { humanTenant, type EnrollmentModule } from "./enrollment.js";
import { compareVersions } from "./update-manifest.js";
import { systemProxy } from "./system-proxy.js";
import type { WindowManagerModule } from "./window-manager.js";
import type {
  DefaultWorkspaceGrantFailure,
  WorkspaceGrantsModule,
} from "./workspace-grants.js";
import {
  BackgroundModel,
  SetupRuntimes,
  type SetupCommandRunner,
} from "./setup-sources.js";
import {
  installerKeyChanges,
  savedProviderKeys,
  type ProviderKeyChanges,
} from "./provider-keys.js";
import type {
  SetupBackgroundModel,
  SetupByokCheck,
  SetupByokConfig,
  SetupByokEndpoint,
  SetupByokModels,
  SetupByokProtocol,
  SetupDetectedRuntime,
  SetupLocationError,
  SetupModelCheck,
  SetupModelOption,
  SetupProfile,
  SetupReason,
  SetupRuntimeRow,
  SetupTransferSubject,
} from "../shared/setup.js";

// The pinned linger source this build installs, written by the release build:
// downloaded from `url` (or a mirror of it), or bundled in the app at `file`.
export type SourceArchive =
  | {
      readonly url: string;
      readonly mirrors?: readonly string[];
      readonly sha256: string;
    }
  | { readonly file: string; readonly sha256: string };

// The source package's dependency store for this platform, published beside
// it; the native install then needs no package registry.
export interface SourceDependencies {
  readonly url: string;
  readonly mirrors?: readonly string[];
  readonly sha256: string;
}
// A file every complete source tree has.
const SOURCE_MARKER = "scripts/source-native.mjs";
// Where scripts/source-native.mjs looks for that store in the checkout.
const DEPENDENCY_STORE = ".linger-runtime/pnpm-store";

// The inference model the installer would deploy here, with what it needs.
export interface LocalModel {
  readonly name: string;
  readonly downloadBytes: number | null;
  readonly diskBytes: number | null;
  readonly memoryBytes: number | null;
  // The model as the model library names it (<id>:<quant>), which a
  // background download fetches.
  readonly library?: string;
}

// What the installer found on this computer, for the optional local model.
export type LocalModelsCheck =
  | { readonly state: "unchecked" | "unavailable" }
  // While the check first downloads the localmodels tool: its bytes.
  | { readonly state: "checking"; readonly download?: Transfer }
  | {
      readonly state: "checked";
      // Whether this computer can serve a local model now.
      readonly eligible: boolean;
      // A temporary blocker prevents installing right now (the tool's state
      // "blocked-now", such as memory held by other programs, gateway port in
      // use, or harness unavailable); shown on hold until a new check clears
      // it.
      readonly blockedNow?: true;
      // While blocked now: the memory free now and what the plan needs, as
      // the tool counts them (VRAM only for a discrete GPU).
      readonly freeMemory?: SetupMemory;
      readonly memoryBytes: number;
      readonly diskFreeBytes: number | null;
      readonly gpu?: string;
      // Present when eligible or when a blocked-now report included a plan.
      readonly model?: LocalModel;
      // Every model the localmodels catalog offers here, for the picker.
      readonly models?: readonly SetupModelOption[];
      readonly totalMemoryBytes?: number;
      // The memory free now; the rest is held by the system and other apps.
      readonly availableMemoryBytes?: number;
      // The localmodels tool's code for why not, or, when eligible, for
      // what could still stop the install, with the counts it carries.
      readonly reasons?: readonly SetupReason[];
      // The localmodels tool's pick for this computer, which Quick Install
      // installs; the page adds no rule of its own.
      readonly recommendation?: SetupChoice;
      // Harnesses discovered on this computer during inspect.
      readonly runtimes?: readonly SetupDetectedRuntime[];
    };

// A download under way: its bytes so far and in all, and the rate when the
// source reports one. partial: the counts cover only the file downloading
// now, so nothing says what remains.
export interface Transfer {
  readonly completed: number;
  readonly total?: number;
  readonly bytesPerSecond?: number;
  readonly partial?: boolean;
  // What the bytes are; `bundled` copies from the package, with no network.
  readonly subject?: SetupTransferSubject;
  readonly name?: string;
}

// What to install, chosen on the setup page; the installer applies it at once.
export interface LocalServerPlan {
  // "local" runs tasks on an inference model deployed on this computer.
  readonly runtime:
    | "recommended"
    | "codex"
    | "claude"
    | "pi"
    | "antigravity"
    | "local";
  // Optional BYOK configuration connected directly to Linger's bundled Pi.
  readonly byok?: SetupByokConfig;
  // Provider keys edited on the page, saved before the installer runs.
  readonly keys?: ProviderKeyChanges;
  // Other subscription runtimes signed in here that the installation also
  // configures beside the one it runs by default (codex, claude, or antigravity).
  readonly linkedRuntimes?: readonly ("codex" | "claude" | "antigravity")[];
  // The local model picked on the page (`<catalog id>:<quant>`); the local
  // runtime installs exactly it.
  readonly localModel?: string;
  // Optional profile (name and avatar data URL) to apply once signed in.
  readonly profile?: SetupProfile;
}

// What setup's Install asks for: a plan, or "subscription" for the runtimes
// signed in on the page (Codex by default when both are, the other linked).
export interface LocalServerRequest extends Omit<
  LocalServerPlan,
  "runtime" | "linkedRuntimes"
> {
  readonly runtime: LocalServerPlan["runtime"] | "subscription";
}

export const QUICK_INSTALL: LocalServerPlan = {
  runtime: "recommended",
};

// Whether the installer can set up PostgreSQL for a native install on
// `target`: it takes the source for it from LINGER_NATIVE_DEPENDENCIES_JSON
// or else the distribution.json beside it.
export function hasNativePostgres(
  installerDirectory: string,
  target: string,
  environment: NodeJS.ProcessEnv = process.env,
): boolean {
  // A bundled archive (Windows) must also be there; it is named relative to
  // the installer, or absolute in the environment.
  const covers = (sources: unknown) =>
    Array.isArray(sources) &&
    sources.some((source) => {
      const value = source as { target?: unknown; file?: unknown } | null;
      return (
        value?.target === target &&
        (value.file === undefined ||
          (typeof value.file === "string" &&
            existsSync(path.resolve(installerDirectory, value.file))))
      );
    });
  try {
    const raw = environment.LINGER_NATIVE_DEPENDENCIES_JSON;
    if (raw) return covers(JSON.parse(raw));
    const value = JSON.parse(
      readFileSync(path.join(installerDirectory, "distribution.json"), "utf8"),
    ) as { platform?: unknown; arch?: unknown; nativeSources?: unknown };
    return (
      `${String(value.platform)}-${String(value.arch)}` === target &&
      covers(value.nativeSources)
    );
  } catch {
    return false;
  }
}

// The steps the setup page shows, in order. "download" shows only when
// something big is downloaded: the source package.
// "signin" shows only when the AI runtime has no sign-in on this computer.
export const LOCAL_STEPS = [
  "prepare",
  "download",
  "services",
  "workspace",
  "signin",
  "connect",
  "agents",
] as const;
export type LocalServerStep = (typeof LOCAL_STEPS)[number];

export type LocalServerPreparing = "updating" | "starting";

export type LocalServerPhase =
  | "idle"
  | "preparing"
  | "installing"
  | "ready"
  | "failed";

// Where the installation goes: the installer home, holding the source, the
// build and the data.
export interface LocalServerLocation {
  readonly path: string;
  // Chosen on the setup page instead of the default.
  readonly custom: boolean;
  // Why the folder last chosen cannot be used.
  readonly error?: string;
  // The folder last chosen that failed validation (when `error` is set).
  readonly rejectedPath?: string;
  // Available disk space on the target path's filesystem (read-only statfs).
  readonly freeBytes?: number;
  // Base free space required for services before any local model disk budget.
  readonly minFreeBytes?: number;
}

export type LocalRuntime = "codex" | "claude" | "pi" | "antigravity";

// The AI runtime's own sign-in, which the installer runs; while the setup
// page waits for it. No secret passes through here: the person signs in on
// the vendor's page, and Claude Code's authorization code goes straight to
// its login process.
export interface RuntimeSignIn {
  readonly runtime: LocalRuntime;
  // required: not started; starting/waiting_user: the login runs, url is
  // the vendor's page and deviceCode what to enter there; failed: it ended
  // without a sign-in (message says why); signed_in: done, the step stays
  // on the list.
  readonly state:
    | "required"
    | "starting"
    | "waiting_user"
    | "failed"
    | "signed_in";
  readonly url?: string;
  readonly deviceCode?: string;
  // The vendor's page shows a code to paste back (Claude Code).
  readonly acceptsCode?: boolean;
  // Why a failed sign-in ended, which the page words itself; message is the
  // installer's own English for anything else.
  readonly reason?: RuntimeLoginReason;
  readonly message?: string;
  // The browser could not be opened on url; the page offers to copy it.
  readonly browserFailed?: boolean;
}

// unavailable: no native sign-in for this runtime; timed_out: nobody
// finished it in time; ended: the login stopped without a sign-in.
export type RuntimeLoginReason = "unavailable" | "timed_out" | "ended";

// Why an installation stopped, for failures the setup page words itself:
// the runtime lookup outlasted RUNTIME_LOOKUP_LIMIT_MS, the installer
// stopped answering while that lookup ran or while the job ran, or the
// graphics card lacked the free memory the local model needs.
export type LocalServerFailure =
  | "runtime_lookup_timed_out"
  | "runtime_lookup_unreachable"
  | "installer_unreachable"
  | "local_model_gpu_memory";

// What a running step still waits on once it has taken a while; the page
// says so, since the bar does not move meanwhile.
export type LocalServerWaiting = "runtime";

// Codex's two logins: browser calls back to this computer, so the browser
// must run here; device shows a code to enter in any browser, which needs
// device-code sign-in turned on in the person's ChatGPT settings.
export type RuntimeLoginMethod = "browser" | "device";

export interface LocalServerStatus {
  // Source installs ship for macOS arm64, Linux x64 and Windows x64 only, and need the
  // pinned source package or a developer checkout.
  readonly available: boolean;
  readonly phase: LocalServerPhase;
  readonly message: string;
  // While preparing: whether the services restart on a new version or
  // only start, for pages that word it themselves.
  readonly preparing?: LocalServerPreparing;
  // While installing: the steps shown, the current one and the overall share
  // done (0-1).
  readonly steps: readonly LocalServerStep[];
  readonly step: LocalServerStep;
  readonly progress: number;
  // While the current step downloads: what and how far.
  readonly transfer?: Transfer & { readonly label: string };
  // While installing: what a step that has run a while still waits on.
  readonly waiting?: LocalServerWaiting;
  // Which installation this is; each Install or Try Again starts a new one.
  readonly attempt: number;
  readonly localModels: LocalModelsCheck;
  readonly location: LocalServerLocation;
  // Which provider keys the installation location holds; never the
  // keys themselves.
  readonly keys: {
    readonly composio: boolean;
  };
  readonly origin?: string;
  // While the "signin" step waits for the person.
  readonly signIn?: RuntimeSignIn;
  readonly byokCheck?: SetupByokCheck;
  readonly byokModels?: SetupByokModels;
  // The latest picked local model priced again on this computer.
  readonly modelCheck?: SetupModelCheck;
  // Where this installation moved the data of the earlier Simplex app,
  // which it could not upgrade.
  readonly legacyBackup?: string;
  // While failed because the installer refused a folder as not private
  // (Windows): its code and reason.
  readonly refusal?: WindowsPrivateRefusal;
  // While failed for a reason the page words itself.
  readonly failure?: LocalServerFailure;
  // With local_model_gpu_memory, when localmodels reported free and needed GPU memory.
  readonly gpuMemory?: GpuMemoryShortfall;
  // While ready after a degraded resume where local models could not be restored.
  readonly localModelsDegraded?: LocalModelsDegradedStatus;
  // Setup's subscription runtimes, once first checked: each one's install
  // and sign-in on this computer and what setup is doing with it.
  readonly runtimes?: readonly SetupRuntimeRow[];
  // The local model downloading while another source runs.
  readonly backgroundModel?: SetupBackgroundModel;
  // While an installation runs or after it failed: the source it installs.
  readonly source?: "local" | "subscription" | "byok";
  // While an installer job is running or after it failed: the installer's own
  // stage (such as "runtime" or "services") and structured failure codes.
  readonly installerStage?: string;
  readonly errorCode?: string;
  readonly errorCauseCode?: string;
}

export interface LocalModelsDegradedStatus {
  readonly code: string;
  readonly message: string;
  readonly reasons?: readonly string[];
}

export interface LocalServerOptions {
  // The default LINGER_HOME of the installer.
  // The desktop keeps its Node runtime and its record here wherever the
  // installation goes.
  readonly home: string;
  // This app's version, recorded with the source package it unpacks.
  readonly version: string;
  // Effective Linger app version (active V2 release appVersion when present,
  // else Shell version) forwarded as LINGER_APP_VERSION for active.json checks.
  readonly effectiveAppVersion?:
    | string
    | (() => string | undefined | Promise<string | undefined>);
  // The resolved user terminal environment passed ONLY to read-only setup
  // inspection (--inspect) so daemon runtime probing can read profile
  // variables (e.g. ANTHROPIC_BASE_URL, OPENAI_API_KEY, CODEX_HOME). Never
  // forwarded to --resume, BYOK checks, --switch-release, or the serving
  // installer that starts local services.
  readonly inspectEnv?:
    | Readonly<Record<string, string>>
    | Promise<Readonly<Record<string, string>>>;
  // Bundled or active V2 backend linger-computer-daemon executable used as the
  // single source of truth for AI Runtime discovery and authentication probing
  // during setup. Accepts a resolver so V2 backend hot-reloads take effect
  // without restarting the Electron shell.
  readonly daemonExecutable?:
    | string
    | (() => string | undefined | Promise<string | undefined>);
  // The bundled installer (installer.js, native-process-worker.mjs, v2-esm-resolve.mjs).
  readonly installerDirectory: string;
  // Shared bundled Node.js executable shipped with Computer tools
  // (resources/runtime/bin/node(.exe)), reused for Native services.
  readonly bundledNodePath?: string;
  readonly sourceArchive?: SourceArchive;
  readonly sourceDependencies?: SourceDependencies;
  // A linger checkout installed instead of the source package, for developers
  // (LINGER_CHECKOUT).
  readonly checkout?: string;
  // Signs the app's web session in to the local server with its owner, once
  // the server proved it is this installation's (signInWithPassword).
  readonly signIn: (
    server: LocalServerIdentity,
    email: string,
    password: string,
  ) => Promise<void>;
  // Signs the app's web session in to the local server using the installation
  // identity key without a password (signInWithLocalIdentity).
  readonly signInLocal?: (
    server: LocalServerIdentity,
  ) => Promise<{ readonly email?: string } | void>;
  // The installed server's identity; read from its private files by default.
  readonly serverIdentity?: (
    home: string,
    origin: string,
  ) => Promise<LocalServerIdentity>;
  // Asks the server to prove it; proveLocalServer by default.
  readonly proveServer?: (server: LocalServerIdentity) => Promise<void>;
  // The cookie header of that web session, to follow the agents it sets up.
  readonly sessionCookie?: (origin: string) => Promise<string | undefined>;
  readonly platform?: NodeJS.Platform;
  readonly arch?: string;
  // This Mac's macOS version (Electron's process.getSystemVersion); not
  // checked without it.
  readonly macosVersion?: () => string | undefined;
  readonly fetch?: typeof fetch;
  readonly pollMs?: number;
  // The free space a picked folder needs; LOCATION_FREE_BYTES by default.
  readonly freeBytes?: number;
  // Read-only free-space lookup for the install location; freeDiskBytes by default.
  readonly freeDiskBytes?: (directory: string) => Promise<number | undefined>;
  // Where the Desktop Computer daemon stores its config and state
  // (<userData>/computer); validated on Windows during setup preflight so
  // private-path validation failures (such as symlink/junction ancestors or
  // foreign target ownership) fail immediately instead of after installation.
  readonly daemonDirectory?: string;
  // Checks Windows private-path safety for a candidate directory without
  // creating it or mutating ACLs; windowsPrivateLocation by default on Windows.
  readonly checkPrivateLocation?: (directory: string) => Promise<void>;
  // How long setup waits for the Another Me; AGENTS_TIMEOUT_MS by default.
  readonly agentsTimeoutMs?: number;
  // Opens the runtime's sign-in page in the browser.
  readonly openExternal?: (url: string) => Promise<void>;
  // How often the sign-in step checks for a sign-in; SIGN_IN_POLL_MS by
  // default.
  readonly signInPollMs?: number;
  // Moves an unpacked folder into place; fs.rename by default.
  readonly rename?: (from: string, to: string) => Promise<void>;
  // The glibc of this Linux computer; the running one's by default.
  readonly glibcVersion?: string;
  // Chromium's proxy for a URL (session.resolveProxy); without it the
  // services get no system proxy.
  readonly resolveProxy?: (url: string) => Promise<string>;
  // Login shell environment resolved at startup; its HTTP(S) proxy and
  // NO_PROXY feed systemProxy() when process.env has no HTTPS_PROXY.
  readonly loginShellEnv?: Promise<
    Readonly<Record<string, string>> | undefined
  >;
  // How often the running server the window shows is checked, and how long
  // one that does not answer gets to come back by itself before a resume;
  // WATCH_MS and UNREACHABLE_GRACE_MS by default.
  readonly watchMs?: number;
  readonly unreachableGraceMs?: number;
  // How long an explicit quit waits for the installer to stop local background
  // services before detaching and exiting; QUIT_STOP_WAIT_MS by default.
  readonly quitStopWaitMs?: number;
  // How long an explicit quit waits for the Go Computer Daemon to stop local
  // models and Speech/TTS sidecars before terminating the Daemon;
  // QUIT_LOCAL_MODELS_TIMEOUT_MS (15 s) by default.
  readonly quitLocalModelsTimeoutMs?: number;
  // Stops local models during explicit quit; `stopLocalmodelsWithDaemon` by
  // default.
  readonly stopLocalModels?: typeof stopLocalmodelsWithDaemon;
  // Runs the installer's headless setup commands; spawns installer.js by
  // default.
  readonly setupCommand?: SetupCommandRunner;
  // Runs after the local installation home is resolved and before local
  // services resume (used by V2 ReleaseOrchestrator to complete interrupted
  // pre-commit upgrade rollback before LocalServer boots services).
  readonly beforeResume?: () => Promise<void>;
  // Optional Ed25519 signing keys for localmodels active.json verification;
  // defaults to the pinned production key registry.
  readonly kitPublicKeys?: Readonly<Record<string, KeyObject | string>>;
}

// The starter Room the server makes for a new owner, with their Agents.
const STARTER_ROOM = "Getting Started";
const AGENTS_TIMEOUT_MS = 5 * 60_000;
// Each check runs the installer's runtime status, a short process.
const SIGN_IN_POLL_MS = 3_000;
// How long one check that the installed server still answers as itself
// serves the pages that ask whether to offer the owner account.
const SERVER_CHECK_TTL_MS = 2_000;
const WATCH_MS = 30_000;
// Longer than a service supervisor's restart delays (1, 2 and 5 seconds)
// plus a web start, so a restart it has under way is not doubled.
const UNREACHABLE_GRACE_MS = 20_000;
// How long an explicit quit waits for the detached stop helper to finish
// stopping all local background services before exiting anyway.
const QUIT_STOP_WAIT_MS = 20_000;
// Bounded timeout budget for stopping local models via Go Computer Daemon
// before terminating the Daemon on Desktop quit.
const QUIT_LOCAL_MODELS_TIMEOUT_MS = 15_000;
// Bounded waits while Desktop quit cancels in-flight setup/background
// `localmodels prepare` processes before invoking `localmodels stop`.
const QUIT_BACKGROUND_STOP_WAIT_MS = 3_000;
const QUIT_CANCEL_ACTIVE_TIMEOUT_MS = 3_000;
// How long an explicit quit waits for an aborted resume subprocess to release
// the instance lock before spawning `--stop`.
const RESUME_ABORT_WAIT_MS = 3_000;
// How long `suspendRecovery()` waits for an unaborted startup/retry `#resume()`
// to finish before yielding to a V2 release transition (matches the 30 s
// instance-lock wait window).
const SUSPEND_RESUME_WAIT_MS = 30_000;
// A ready server counts as stopped only after this many unanswered checks in
// a row, spread over the grace, each waiting longer than a launch's fast
// check: one under heavy load (such as local model inference) can answer
// slowly for a while, and resuming it would send the window to Starting.
const UNREACHABLE_PROBES = 3;
const UNREACHABLE_PROBE_TIMEOUT_MS = 5_000;
// A server that keeps going away is resumed at most this often on its own;
// Retry is never held back.
const RECOVERY_INTERVAL_MS = 60_000;

// Short initial polling interval while fast setup steps settle, before
// relaxing back to the caller's steady-state interval.
export const FAST_POLL_MS = 200;
export const FAST_POLL_WINDOW_MS = 10_000;

export function pollDelayMs(
  startedAt: number,
  basePollMs: number,
  now = Date.now(),
): number {
  return now - startedAt < FAST_POLL_WINDOW_MS
    ? Math.min(FAST_POLL_MS, basePollMs)
    : basePollMs;
}

// The instance the desktop installs.
export const LOCAL_INSTANCE = "desktop";

function daemonStateDirArgs(daemonDirectory: string | undefined): string[] {
  if (!daemonDirectory) return [];
  return ["--daemon-state-dir", path.join(daemonDirectory, "state")];
}

export interface LegacyMigrationRun {
  code: number | null;
  output: string;
  error: string;
}

/**
 * Reads `installer.js --migrate`: the instances it left unconverted, and why
 * `instance`, the one this app uses, could not be converted, if so.
 */
export function legacyMigrationResult(
  run: LegacyMigrationRun,
  instance: string,
): { failure?: string; skipped: LegacyInstanceSkipped[] } {
  if (run.code !== 0)
    return {
      failure:
        run.error.trim().slice(-1500) ||
        `The installer exited with code ${run.code}.`,
      skipped: [],
    };
  let skipped: LegacyInstanceSkipped[] = [];
  try {
    const parsed = JSON.parse(run.output.trim().split("\n").at(-1) ?? "") as {
      skipped?: unknown;
    };
    if (Array.isArray(parsed.skipped))
      skipped = parsed.skipped.filter(
        (entry): entry is LegacyInstanceSkipped =>
          typeof (entry as LegacyInstanceSkipped)?.instance === "string" &&
          typeof (entry as LegacyInstanceSkipped)?.reason === "string",
      );
  } catch {
    // An installer that answers no list converted everything it could.
  }
  const own = skipped.find((entry) => entry.instance === instance);
  return {
    skipped,
    ...(own && {
      failure: `Linger could not convert this computer's installation from the earlier Simplex app. ${own.reason}`,
    }),
  };
}
const NATIVE_TARGETS = new Set(["darwin-arm64", "linux-x64", "win32-x64"]);
const MiB = 1024 * 1024;
const GiB = 1024 * MiB;
// Minimum free space reserved for a first installation (native base services,
// download/extract staging, and runtime headroom); a local model adds its own
// disk budget on top.
export const LOCATION_FREE_BYTES = 6 * GiB;

interface PrestageTask {
  readonly home: string;
  readonly abort: AbortController;
  readonly promise: Promise<string>;
  readonly startedAt: number;
}

// Runs Linger on this computer: fetches a pinned Node 26 and the linger
// source, drives the bundled installer through its local API and signs the
// window in to the result. The desktop itself is the Computer, so the
// installer skips its own and the desktop enrolls once signed in.
export class LocalServerModule implements Module {
  readonly name = "LocalServer";
  readonly dependsOn = ["WindowManager", "Enrollment"];
  readonly #options: LocalServerOptions;
  #ctx: ModuleContext | undefined;
  #phase: LocalServerPhase = "idle";
  #message = "";
  #preparing: LocalServerPreparing = "starting";
  #step: LocalServerStep = "prepare";
  #progress = 0;
  #transfer: LocalServerStatus["transfer"];
  // Counts installations started, so the setup page restarts its timers.
  #attempt = 0;
  #origin: string | undefined;
  #resuming = false;
  #activeResume: Promise<void> | undefined;
  #activeReconcile: Promise<void> | undefined;
  readonly #activeBackgroundTools = new Set<Promise<void>>();
  #busyCount = 0;
  #started = false;
  #running: Promise<void> | undefined;
  #hadRunningInstallAtStop = false;
  readonly #failedQuitLocalModelsHomes = new Set<string>();
  #check: LocalModelsCheck = { state: "unchecked" };
  #checkedAt: number | undefined;
  // Read once from the bundled installer's distribution.
  #nativePostgres: boolean | undefined;
  // Where an installation goes unless the setup page chose another folder:
  // the one already installed, else the default home.
  #home: string;
  #location: string | undefined;
  #locationError: string | undefined;
  #locationErrorDetail: SetupLocationError | undefined;
  #locationRejectedPath: string | undefined;
  #locationFreeBytes: number | undefined;
  #locationChoiceSeq = 0;
  #refusal: WindowsPrivateRefusal | undefined;
  #failure: LocalServerFailure | undefined;
  #installerStage: string | undefined;
  #installerErrorCode: string | undefined;
  #installerErrorCauseCode: string | undefined;
  // While failed for low free GPU memory: how much was free and needed.
  #gpuMemory: GpuMemoryShortfall | undefined;
  #waiting: LocalServerWaiting | undefined;
  #localModelsDegraded: LocalModelsDegradedStatus | undefined;
  #node: Promise<string> | undefined;
  #abort = new AbortController();
  #reconcileAbort: AbortController | undefined;
  #inspectAbort: AbortController | undefined;
  #pruning: Promise<void> = Promise.resolve();
  #preStagedSources = new Map<string, PreStagedSourceState>();
  #stagingSources = new Map<string, Promise<void>>();
  #backgroundTool:
    | { home: string; controller: AbortController; promise: Promise<void> }
    | undefined;
  #runtimeToolVerifiedByInstaller = false;
  #abortedStaging = new WeakSet<Promise<void>>();
  #prestage: PrestageTask | undefined;
  readonly #prestageSettling = new Map<string, Promise<unknown>>();
  #offRetry: (() => void) | undefined;
  #offUnreachable: (() => void) | undefined;
  #watch: ReturnType<typeof setInterval> | undefined;
  #recovering = false;
  #recoveredAt: number | undefined;
  #recoverySuspendCount = 0;
  #beforeResumeBlocked = false;
  #recoveryGraceAbort: AbortController | undefined;
  #recoveryPromise: Promise<void> | undefined;
  #offReset: (() => void) | undefined;
  #offServerChanged: (() => void) | undefined;
  #offDaemon: (() => void) | undefined;
  #offDaemonConnection: (() => void) | undefined;
  #offComputerChanged: (() => void) | undefined;
  #reconcileChannelChain: Promise<void> = Promise.resolve();
  #daemonFailure: string | undefined;
  #daemonConnection: string | undefined;
  #signIn: RuntimeSignIn | undefined;
  #byokCheck: SetupByokCheck | undefined;
  #byokModels: SetupByokModels | undefined;
  #modelCheck: SetupModelCheck | undefined;
  // The local model picked on the page, for the download that goes on
  // after the person leaves its installation's wait.
  #pickedModel: string | undefined;
  #legacyBackup: string | undefined;
  // The installer that runs the sign-in, and what the person asked for
  // while the step waits.
  #signInInstaller: InstallerApi | undefined;
  #signInWake: (() => void) | undefined;
  #switchTo: LocalRuntime | undefined;
  #switchByok: SetupByokConfig | undefined;
  #opened: string | undefined;
  // The Codex login this app asked for; undefined leaves the choice, and
  // opening the browser, to the installer.
  #signInMethod: RuntimeLoginMethod | undefined;
  #serverCheck:
    | { readonly at: number; readonly ok: Promise<boolean> }
    | undefined;
  #serverOk: boolean | undefined;
  readonly #runtimes: SetupRuntimes;
  readonly #background: BackgroundModel;
  readonly #run: SetupCommandRunner;
  // The running installation's own stop, and what it installs.
  #installAbort: AbortController | undefined;
  #source: LocalServerStatus["source"];
  #installer: InstallerApi | undefined;
  #installerHome: string | undefined;

  constructor(options: LocalServerOptions) {
    this.#options = options;
    this.#home = options.home;
    const changed = () => this.#ctx?.bus.emit("local-server.changed");
    const run: SetupCommandRunner = (args, runOptions) =>
      (options.setupCommand ?? this.#setupCommand)(args, runOptions);
    this.#runtimes = new SetupRuntimes({
      run,
      changed,
      ...(options.openExternal ? { openExternal: options.openExternal } : {}),
      ...(options.platform ? { platform: options.platform } : {}),
    });
    this.#background = new BackgroundModel({ run, changed });
    this.#run = run;
  }

  async start(ctx: ModuleContext): Promise<void> {
    this.#ctx = ctx;
    // After a reboot the local services are gone; start them again while the
    // window still points at them. A record of a Quick Install that stopped
    // before this computer connected (the app quit or the computer went off
    // during its last steps) is not resumed: setup shows instead, and its
    // Install finishes that installation.
    let record = await this.#readRecord();
    // The record stays in the default home, but the installation it names
    // may be in a location the person chose; that home converts too, and
    // only its own instance holds the app back.
    const inUse = record?.home ?? this.#options.home;
    let migrationFailure: string | undefined;
    for (const home of new Set([this.#options.home, inUse])) {
      const failure = await this.#migrateLegacyHome(ctx, home);
      if (home === inUse) migrationFailure = failure;
    }
    if (record) this.#home = record.home;
    const config = ctx.config.get();
    const resumes =
      !!record &&
      config.serverUrl !== undefined &&
      sameOrigin(config.serverUrl, record.origin) &&
      !!config.computerId;
    if (
      !record &&
      !migrationFailure &&
      (await this.#isOrphanedLocalServer(config))
    ) {
      ctx.log.warn("local_server.orphaned_config_reset", {
        server_url: config.serverUrl,
      });
      await this.#reset();
    }
    this.#started = true;
    let beforeResumeFailure: string | undefined;
    if (this.#options.beforeResume) {
      try {
        await this.#options.beforeResume();
        this.#beforeResumeBlocked = false;
      } catch (error) {
        beforeResumeFailure =
          error instanceof Error ? error.message : String(error);
        this.#beforeResumeBlocked = true;
        ctx.log.error("local_server.before_resume_failed", {
          error: beforeResumeFailure,
        });
      }
    }
    const startFailure = migrationFailure ?? beforeResumeFailure;
    if (startFailure) {
      // Resume would either fail on a legacy record or boot V1 against an
      // un-restored non-rollbackSafe V2 database; fail closed until recovery
      // succeeds.
      this.#set("failed", startFailure);
      if (resumes)
        ctx
          .get<WindowManagerModule>("WindowManager")
          ?.showStartFailed(startFailure);
    } else if (record && resumes) void this.#resume(record, this.#abort.signal);
    this.#offDaemon = ctx.bus.on("computer.failed", (reason) => {
      this.#daemonFailure = reason;
    });
    this.#offDaemonConnection = ctx.bus.on("computer.connection", (state) => {
      this.#daemonConnection = state;
    });
    this.#offComputerChanged = ctx.bus.on("computer.changed", () => {
      this.#daemonConnection = undefined;
    });
    this.#offRetry = ctx.bus.on("local-server.retry", () => {
      if (this.#recoverySuspendCount > 0) return;
      if (this.#phase === "ready") {
        void this.#recoverUnreachable("retry", 0, false);
        return;
      }
      if (this.#phase !== "failed") return;
      void (async () => {
        if (this.#beforeResumeBlocked && this.#options.beforeResume) {
          try {
            await this.#options.beforeResume();
            this.#beforeResumeBlocked = false;
          } catch (error) {
            const retryFailure =
              error instanceof Error ? error.message : String(error);
            ctx.log.error("local_server.before_resume_failed", {
              error: retryFailure,
            });
            this.#set("failed", retryFailure);
            ctx
              .get<WindowManagerModule>("WindowManager")
              ?.showStartFailed(retryFailure);
            return;
          }
        }
        const latest = await this.#readRecord();
        const target = latest ?? record;
        if (
          target &&
          this.#phase === "failed" &&
          this.#recoverySuspendCount === 0 &&
          !this.#beforeResumeBlocked
        ) {
          record = target;
          void this.#resume(target, this.#abort.signal);
        }
      })();
    });
    this.#offReset = ctx.bus.on("local-server.reset", () => {
      record = undefined;
      void this.#reset();
    });
    this.#offServerChanged = ctx.bus.on("server.changed", (serverUrl) => {
      if (this.#origin && sameOrigin(this.#origin, serverUrl)) return;
      this.#cancelBackgroundReconcile();
      void this.#cancelBackgroundLocalmodelsTool();
      this.#origin = undefined;
      if (ctx.config.get().localServer !== false)
        ctx.config.update({ localServer: false });
    });
    const grace = this.#options.unreachableGraceMs ?? UNREACHABLE_GRACE_MS;
    this.#offUnreachable = ctx.bus.on("local-server.unreachable", () => {
      void this.#recoverUnreachable("load_failed", grace, true);
    });
    this.#watch = setInterval(
      () => void this.#recoverUnreachable("watch", grace, true),
      this.#options.watchMs ?? WATCH_MS,
    );
    this.#watch.unref?.();
  }

  async stop(_reason: StopReason): Promise<void> {
    this.#offRetry?.();
    this.#offUnreachable?.();
    clearInterval(this.#watch);
    this.#offReset?.();
    this.#offServerChanged?.();
    this.#offDaemon?.();
    this.#offDaemonConnection?.();
    this.#offComputerChanged?.();
    // Stop in-process work right away (setup runtime installs/sign-ins,
    // prestage, background model downloads, and any in-flight resume/reconcile).
    // On explicit Quit, `index.ts` calls `stopLocalServicesOnQuit()` after
    // `ModuleHost.stop()` finishes so ComputerDaemon and WindowManager are
    // already stopped and the bounded `--stop` wait is not clipped by
    // ModuleHost's 5 s module timeout.
    this.#hadRunningInstallAtStop =
      this.#hadRunningInstallAtStop || this.#running !== undefined;
    this.#cancelPrestage("stopped");
    this.#cancelBackgroundReconcile();
    void this.#cancelBackgroundLocalmodelsTool();
    this.#recoveryGraceAbort?.abort();
    this.#runtimes.stopAll();
    this.#background.stop();
    this.#abort.abort();
    if (this.#busyCount > 0) {
      this.#busyCount = 0;
      this.#ctx?.bus.emit("local-server.busy", false);
    }
  }

  // Runs BEFORE `ModuleHost.stop("quit")` terminates `ComputerDaemon` so local
  // LLM/Speech/TTS models stop through the live Daemon's owner-only control
  // endpoint (`POST /localmodels/stop`) under a 15 s budget, falling back
  // automatically to stateless `linger-computer-daemon localmodels stop` when
  // the Daemon is not running or owns another home.
  async stopLocalModelsOnQuit(
    daemonStateDirectory?: string,
    options?: { requestedAt?: number },
  ): Promise<void> {
    if (this.#running !== undefined) this.#hadRunningInstallAtStop = true;
    this.#failedQuitLocalModelsHomes.clear();
    // Stop any background local-model download and cancel any active Setup
    // install job before invoking `stopModels` so in-flight `localmodels
    // prepare` processes exit and release `daemon-localmodels.lock`.
    this.#installAbort?.abort();
    const backgroundToolStopped = this.#cancelBackgroundLocalmodelsTool();
    let backgroundToolTimer: ReturnType<typeof setTimeout> | undefined;
    await Promise.all([
      this.#background.stopAndWait(QUIT_BACKGROUND_STOP_WAIT_MS),
      Promise.race([
        backgroundToolStopped,
        new Promise<void>((resolve) => {
          backgroundToolTimer = setTimeout(
            resolve,
            QUIT_CANCEL_ACTIVE_TIMEOUT_MS,
          );
          backgroundToolTimer.unref?.();
        }),
      ]).finally(() => {
        clearTimeout(backgroundToolTimer);
      }),
      this.#installer
        ?.cancelActive(AbortSignal.timeout(QUIT_CANCEL_ACTIVE_TIMEOUT_MS))
        .catch(() => undefined),
    ]);
    const effectiveDaemonStateDir =
      daemonStateDirectory ??
      (this.#options.daemonDirectory
        ? path.join(this.#options.daemonDirectory, "state")
        : undefined);
    const { hasLocalState, allHomes, logHome } = await this.#collectQuitHomes();
    if (!hasLocalState) return;
    const homes =
      allHomes.length > 0 ? allHomes : [path.resolve(this.#options.home)];
    const validRequestedAt = normalizeRequestedAt(options?.requestedAt);
    if (validRequestedAt !== undefined) {
      const completion = await readStopCompletion(
        path.join(logHome, "installer"),
      );
      if (
        isStopCoveredByCompletion(
          completion,
          LOCAL_INSTANCE,
          homes,
          validRequestedAt,
          Date.now(),
          { requireLocalModels: true },
        )
      ) {
        this.#ctx?.log.info("local_server.quit_local_models_already_stopped", {
          homes,
          instance: LOCAL_INSTANCE,
        });
        return;
      }
    }
    const [daemonExecutable, daemonEnv, bundledToolSource] = await Promise.all([
      this.#resolveDaemonExecutable().catch(() => undefined),
      this.#daemonEnv().catch(async () => {
        const appVersion = await this.#resolveAppVersion();
        return {
          ...process.env,
          ...(!process.env.LINGER_APP_VERSION && appVersion
            ? { LINGER_APP_VERSION: appVersion }
            : {}),
          [ENV_LOCALMODELS_UPDATE_CHANNEL]: resolveConfiguredKitChannel(
            this.#ctx?.config.get().updateChannel,
            process.env,
          ),
        };
      }),
      readPublishedTool(
        path.join(this.#options.installerDirectory, "distribution.json"),
      ).catch(() => undefined),
    ]);
    const stopModels =
      this.#options.stopLocalModels ?? stopLocalmodelsWithDaemon;
    const timeoutMs =
      this.#options.quitLocalModelsTimeoutMs ?? QUIT_LOCAL_MODELS_TIMEOUT_MS;
    const startedAt = Date.now();
    this.#ctx?.log.info("local_server.quit_local_models_stopping", {
      homes,
      has_daemon_state: Boolean(effectiveDaemonStateDir),
    });
    for (const targetHome of homes) {
      try {
        const summary = await stopModels(targetHome, {
          signal: AbortSignal.timeout(timeoutMs + 5_000),
          daemonExecutable,
          ...(effectiveDaemonStateDir
            ? { daemonStateDirectory: effectiveDaemonStateDir }
            : {}),
          ...(bundledToolSource ? { toolSource: bundledToolSource } : {}),
          timeoutMs,
          env: daemonEnv,
          platform: this.#options.platform,
          ...(this.#options.arch ? { arch: this.#options.arch } : {}),
          log: (message) => {
            this.#ctx?.log.info("local_server.quit_local_models_log", {
              home: targetHome,
              message,
            });
          },
        });
        if (summary && !summary.ok) {
          this.#failedQuitLocalModelsHomes.add(targetHome);
          this.#ctx?.log.warn("local_server.quit_local_models_stop_failed", {
            home: targetHome,
            error:
              summary.errors.join("; ") || "localmodels stop returned ok=false",
          });
        }
      } catch (error) {
        this.#failedQuitLocalModelsHomes.add(targetHome);
        this.#ctx?.log.warn("local_server.quit_local_models_stop_failed", {
          home: targetHome,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
    this.#ctx?.log.info("local_server.quit_local_models_stopped", {
      homes,
      ...(this.#failedQuitLocalModelsHomes.size > 0
        ? { failed_homes: [...this.#failedQuitLocalModelsHomes] }
        : {}),
      duration_ms: Date.now() - startedAt,
    });
  }

  // Runs after `ModuleHost.stop("quit")` completes so ComputerDaemon and
  // WindowManager are already stopped and the bounded shutdown wait is not
  // capped by ModuleHost's 5 s per-module timeout.
  async stopLocalServicesOnQuit(options?: {
    requestedAt?: number;
  }): Promise<void> {
    await this.#waitForInFlightResume();
    await this.#stopLocalServices(options?.requestedAt);
  }

  async #collectQuitHomes(): Promise<{
    hasLocalState: boolean;
    extraHomes: string[];
    allHomes: string[];
    logHome: string;
  }> {
    const record = await this.#readRecord();
    const hasLocalState =
      record !== undefined ||
      this.#running !== undefined ||
      this.#hadRunningInstallAtStop ||
      this.#installer !== undefined ||
      this.#background.state() !== undefined;
    const defaultHomeResolved = path.resolve(this.#options.home);
    const extraHomes: string[] = [];
    for (const candidate of [
      this.#location,
      record?.home,
      this.#home,
      this.#installerHome,
    ]) {
      if (!candidate) continue;
      const resolved = path.resolve(candidate);
      if (resolved !== defaultHomeResolved && !extraHomes.includes(resolved)) {
        extraHomes.push(resolved);
      }
    }
    const allHomes: string[] = [defaultHomeResolved];
    for (const candidate of extraHomes) {
      if (!allHomes.includes(candidate)) allHomes.push(candidate);
    }
    // Keep quit logs inside the active installation home so a custom install
    // folder does not create files under the default home on quit.
    const logHome =
      this.#location ?? record?.home ?? this.#home ?? this.#options.home;
    return { hasLocalState, extraHomes, allHomes, logHome };
  }

  #acquireBusy(): void {
    this.#busyCount += 1;
    if (this.#busyCount === 1) this.#ctx?.bus.emit("local-server.busy", true);
  }

  #releaseBusy(): void {
    if (this.#busyCount === 0) return;
    this.#busyCount -= 1;
    if (this.#busyCount === 0) this.#ctx?.bus.emit("local-server.busy", false);
  }

  async #waitForInFlightResume(waitMs = RESUME_ABORT_WAIT_MS): Promise<void> {
    const active = [
      this.#activeResume,
      this.#activeReconcile,
      ...this.#activeBackgroundTools,
    ].filter((task): task is Promise<void> => task !== undefined);
    if (active.length === 0) return;
    let timer: NodeJS.Timeout | undefined;
    try {
      await Promise.race([
        Promise.allSettled(active),
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, waitMs);
          timer.unref?.();
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  // Closing the main window only hides it to the tray for warm reopen; an
  // explicit Quit stops local background services (installation manager,
  // teamhub, livekit, node-services, web, and postgres) through the bundled
  // installer's `--stop [--skip-localmodels] --instance desktop` command. Local
  // models are stopped separately via the Go Computer Daemon in
  // `stopLocalModelsOnQuit()` before `ModuleHost.stop("quit")` terminates the
  // Daemon; if that failed for any home, `--skip-localmodels` is omitted so
  // local models still stop after the installer manager exits. Waits bounded so
  // processes and ports are released before exit, detaching only if shutdown
  // takes longer than `quitStopWaitMs`. Updates, relaunches, and
  // setup/uninstaller `--quit --keep-services` pass `reason = "update"` and
  // skip this so they never kill warm `/update` services or race setup's own
  // `--stop`.
  async #stopLocalServices(requestedAt?: number): Promise<void> {
    const { hasLocalState, extraHomes, allHomes, logHome } =
      await this.#collectQuitHomes();
    const skipLocalModels = !allHomes.some((home) =>
      this.#failedQuitLocalModelsHomes.has(home),
    );
    this.#hadRunningInstallAtStop = false;
    this.#failedQuitLocalModelsHomes.clear();
    if (!hasLocalState || !existsSync(this.#installerScript())) return;
    const directory = path.join(logHome, "installer");
    const validRequestedAt = normalizeRequestedAt(requestedAt);
    // Skip spawning a second `--stop` helper when another stop (for example a
    // preserved older Windows uninstaller's `--stop`) already completed cleanly
    // for every target home after this quit began. When `stopLocalModelsOnQuit`
    // failed for any home (`skipLocalModels === false`), require that the
    // recorded stop also covered local models.
    if (validRequestedAt !== undefined) {
      const completion = await readStopCompletion(directory);
      if (
        isStopCoveredByCompletion(
          completion,
          LOCAL_INSTANCE,
          allHomes,
          validRequestedAt,
          Date.now(),
          { requireLocalModels: !skipLocalModels },
        )
      ) {
        this.#ctx?.log.info("local_server.quit_stop_already_completed", {
          home: this.#options.home,
          instance: LOCAL_INSTANCE,
        });
        return;
      }
    }
    let output: number;
    try {
      await mkdir(directory, { recursive: true, mode: 0o700 });
      output = openSync(path.join(directory, "quit-stop.log"), "w", 0o600);
    } catch (error) {
      this.#ctx?.log.warn("local_server.quit_stop_failed", {
        error: String(error),
      });
      return;
    }
    const waitMs = this.#options.quitStopWaitMs ?? QUIT_STOP_WAIT_MS;
    const startedAt = Date.now();
    let child: ReturnType<typeof spawn>;
    try {
      const daemonEnv = await this.#daemonEnv();
      child = spawn(
        process.execPath,
        [
          ...linuxNodeFdHygieneArgs(this.#options.platform),
          this.#installerScript(),
          "--home",
          this.#options.home,
          ...extraHomes.flatMap((extraHome) => ["--extra-home", extraHome]),
          ...(validRequestedAt !== undefined
            ? ["--requested-at", String(validRequestedAt)]
            : []),
          "--stop",
          ...(skipLocalModels ? ["--skip-localmodels"] : []),
          "--instance",
          LOCAL_INSTANCE,
        ],
        {
          detached: true,
          // A detached Windows process otherwise opens its own console window.
          windowsHide: true,
          // Keep cwd outside the app install directory so Windows never holds a
          // directory handle open if a later update renames the install folder.
          cwd: directory,
          stdio: ["ignore", output, output],
          env: { ...daemonEnv, ELECTRON_RUN_AS_NODE: "1" },
        },
      );
    } catch (error) {
      this.#ctx?.log.warn("local_server.quit_stop_failed", {
        error: String(error),
      });
      return;
    } finally {
      closeSync(output);
    }
    this.#ctx?.log.info("local_server.quit_stopping", {
      home: this.#options.home,
      instance: LOCAL_INSTANCE,
      skip_localmodels: skipLocalModels,
    });
    await new Promise<void>((resolve) => {
      let settled = false;
      const finish = (): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        child.off("exit", onExit);
        child.off("error", onError);
        resolve();
      };
      const onExit = (
        code: number | null,
        signal: NodeJS.Signals | null,
      ): void => {
        this.#ctx?.log.info("local_server.quit_stop_completed", {
          home: this.#options.home,
          code,
          ...(signal ? { signal } : {}),
          duration_ms: Date.now() - startedAt,
        });
        finish();
      };
      const onError = (error: Error): void => {
        this.#ctx?.log.warn("local_server.quit_stop_failed", {
          error: String(error),
        });
        finish();
      };
      const timer = setTimeout(() => {
        this.#ctx?.log.warn("local_server.quit_stop_timed_out", {
          home: this.#options.home,
          wait_ms: waitMs,
        });
        child.unref();
        finish();
      }, waitMs);
      timer.unref?.();
      child.once("exit", onExit);
      child.once("error", onError);
    });
  }

  async resumable(serverUrl: string): Promise<boolean> {
    if (this.#resuming && this.#origin && sameOrigin(this.#origin, serverUrl))
      return true;
    const record = await this.#readRecord();
    return record !== undefined && sameOrigin(record.origin, serverUrl);
  }

  // Whether the window should show "Starting Linger" instead of the retrying
  // offline page when `serverUrl` fails to load. True while a resume is active
  // for this origin, or during initial boot before LocalServer.start() begins
  // the resume; false once resume has settled so a later transient failure
  // never traps the window on the non-retrying Starting page.
  async isStarting(serverUrl: string): Promise<boolean> {
    if (this.#resuming)
      return this.#origin !== undefined && sameOrigin(this.#origin, serverUrl);
    if (!this.#started) return this.resumable(serverUrl);
    return false;
  }

  // Pre-fetches the updated release's pinned localmodels tool and pre-stages
  // its bundled source checkout, TeamHub binaries, offline runtime, and
  // shared Node.js binary before the user restarts to apply an update.
  async prepareUpdateTool(
    stagedBundle: string,
    signal: AbortSignal,
  ): Promise<void> {
    const effectiveSignal = AbortSignal.any([signal, this.#abort.signal]);
    effectiveSignal.throwIfAborted();
    const record = await this.#readRecord();
    const config = this.#ctx?.config.get();
    if (
      !record ||
      config?.serverUrl === undefined ||
      !sameOrigin(config.serverUrl, record.origin) ||
      !config.computerId
    )
      return;
    const isWindows = (this.#options.platform ?? process.platform) === "win32";
    const installerDirectory = isWindows
      ? path.join(stagedBundle, "resources", "app", "dist", "installer")
      : path.join(
          stagedBundle,
          "Contents",
          "Resources",
          "app",
          "dist",
          "installer",
        );
    const prepareTool = async (): Promise<void> => {
      const distributionFile = path.join(
        installerDirectory,
        "distribution.json",
      );
      const source = await readPublishedTool(distributionFile);
      if (!source) return;
      const startedAt = Date.now();
      await ensureLocalmodelsTool(
        record.home,
        { signal: effectiveSignal },
        {
          source,
          origin: "bundled",
          bundledArchivePath: bundledToolArchivePath(distributionFile),
          fetcher: followHttps(this.#options.fetch ?? fetch),
        },
      );
      this.#ctx?.log.info("local_server.update_tool_prepared", {
        sha256: source.sha256.slice(0, 12),
        ms: Date.now() - startedAt,
      });
    };
    const results = await Promise.allSettled([
      prepareTool(),
      this.#prepareUpdateSource(
        record.home,
        record.repo,
        installerDirectory,
        effectiveSignal,
      ),
      this.#prepareUpdateNode(installerDirectory, effectiveSignal),
    ]);
    effectiveSignal.throwIfAborted();
    const rejected = results.find((result) => result.status === "rejected");
    if (rejected) throw rejected.reason;
  }

  async #prepareUpdateNode(
    installerDirectory: string,
    signal: AbortSignal,
  ): Promise<void> {
    signal.throwIfAborted();
    const bundle = await this.#bundledRuntime(installerDirectory);
    signal.throwIfAborted();
    const isWindows = (this.#options.platform ?? process.platform) === "win32";
    const spec = this.#sharedNodeSpec(bundle, isWindows);
    if (!spec) return;
    const source = this.#sharedBundledNodePath(isWindows, installerDirectory);
    if (!source) return;
    const directory = this.#desktopDirectory("node", `v${spec.version}`);
    const relativeBinary = isWindows ? "node.exe" : path.join("bin", "node");
    if (existsSync(path.join(directory, relativeBinary))) return;
    const startedAt = Date.now();
    const copied = await this.#copySharedNode(
      source,
      directory,
      relativeBinary,
      spec.sha256,
      isWindows,
      signal,
    );
    if (copied) {
      this.#ctx?.log.info("local_server.update_node_prepared", {
        version: spec.version,
        ms: Date.now() - startedAt,
      });
    }
  }

  async #resolveUpdateSource(
    installerDirectory: string,
  ): Promise<{ archiveFile: string; sha256: string } | undefined> {
    const entries = await readdir(path.join(installerDirectory, "source"), {
      withFileTypes: true,
    }).catch(() => undefined);
    const archives = entries?.filter(
      (entry) =>
        entry.isFile() &&
        !entry.name.startsWith(".") &&
        !entry.name.endsWith(".partial") &&
        entry.name.endsWith(".tar.gz"),
    );
    if (archives?.length !== 1) return undefined;
    const target = this.#target();
    const [teamhubManifest, runtimeManifest] = await Promise.all([
      readTeamhubBinaries(
        path.join(installerDirectory, "native", `teamhub-${target}`),
      ).catch(() => undefined),
      this.#bundledRuntime(installerDirectory),
    ]);
    const teamhubDigest =
      teamhubManifest?.target === target
        ? teamhubManifest.sourceArchiveSha256
        : undefined;
    const runtimeDigest =
      runtimeManifest?.target === target &&
      typeof runtimeManifest.sourceArchiveSha256 === "string" &&
      /^[0-9a-f]{64}$/.test(runtimeManifest.sourceArchiveSha256)
        ? runtimeManifest.sourceArchiveSha256
        : undefined;
    if (!teamhubDigest && !runtimeDigest) return undefined;
    if (teamhubDigest && runtimeDigest && teamhubDigest !== runtimeDigest)
      return undefined;
    return {
      archiveFile: archives[0]!.name,
      sha256: (teamhubDigest ?? runtimeDigest)!,
    };
  }

  async #prepareUpdateSource(
    home: string,
    currentRepo: string,
    installerDirectory: string,
    signal: AbortSignal,
  ): Promise<void> {
    if (this.#options.checkout) return;
    signal.throwIfAborted();
    const resolvedSource = await this.#resolveUpdateSource(installerDirectory);
    signal.throwIfAborted();
    if (!resolvedSource) return;
    const { archiveFile, sha256 } = resolvedSource;
    const directory = path.join(home, "desktop", "source", sha256.slice(0, 16));
    if (
      path.resolve(directory) === path.resolve(currentRepo) ||
      path.basename(currentRepo) === sha256.slice(0, 16)
    )
      return;
    const resolved = path.resolve(directory);
    let entry = this.#preStagedSources.get(resolved);
    if (!entry) {
      entry = { active: 0, completed: false };
      this.#preStagedSources.set(resolved, entry);
    }
    entry.active += 1;
    const sourceStartedAt = Date.now();
    let succeeded = false;
    try {
      await this.#stageSourceFromInstaller(
        home,
        { file: path.join("source", archiveFile), sha256 },
        signal,
        { installerDirectory, reportProgress: false },
      );
      entry.completed = true;
      succeeded = true;
    } finally {
      entry.active -= 1;
      if (!succeeded && entry.active === 0 && !entry.completed) {
        const hasMarker = await isFile(path.join(directory, SOURCE_MARKER));
        if (
          !hasMarker &&
          this.#preStagedSources.get(resolved) === entry &&
          entry.active === 0 &&
          !entry.completed
        )
          this.#preStagedSources.delete(resolved);
      }
    }
    this.#ctx?.log.info("local_server.update_source_prepared", {
      source: path.basename(directory),
      ms: Date.now() - sourceStartedAt,
    });
  }

  status(): LocalServerStatus {
    // The services run natively, so the build must carry PostgreSQL for
    // this computer.
    this.#nativePostgres ??= hasNativePostgres(
      this.#options.installerDirectory,
      this.#target(),
    );
    const available =
      NATIVE_TARGETS.has(this.#target()) &&
      existsSync(this.#installerScript()) &&
      !!(this.#options.sourceArchive || this.#options.checkout) &&
      this.#nativePostgres;
    const keys = savedProviderKeys(
      this.#location ?? this.#home,
      LOCAL_INSTANCE,
    );
    const runtimes = this.#runtimes.rows();
    const backgroundModel = this.#background.state();
    return {
      available,
      phase: this.#phase,
      message: this.#message,
      ...(this.#phase === "preparing" ? { preparing: this.#preparing } : {}),
      steps: this.#steps(),
      step: this.#step,
      progress: this.#progress,
      ...(this.#transfer ? { transfer: this.#transfer } : {}),
      ...(this.#waiting && this.#phase === "installing"
        ? { waiting: this.#waiting }
        : {}),
      attempt: this.#attempt,
      localModels: this.#check,
      location: {
        path: this.#location ?? this.#home,
        custom: this.#location !== undefined,
        ...(this.#locationError ? { error: this.#locationError } : {}),
        ...(this.#locationErrorDetail
          ? { errorDetail: this.#locationErrorDetail }
          : {}),
        ...(this.#locationRejectedPath
          ? { rejectedPath: this.#locationRejectedPath }
          : {}),
        ...(this.#locationFreeBytes !== undefined
          ? {
              freeBytes: this.#locationFreeBytes,
              minFreeBytes: this.#freeBytes(),
            }
          : {}),
      },
      keys: {
        composio: !!keys.composio,
      },
      ...(this.#origin ? { origin: this.#origin } : {}),
      ...(this.#signIn ? { signIn: this.#signIn } : {}),
      ...(this.#byokCheck ? { byokCheck: this.#byokCheck } : {}),
      ...(this.#byokModels ? { byokModels: this.#byokModels } : {}),
      ...(this.#modelCheck ? { modelCheck: this.#modelCheck } : {}),
      ...(this.#legacyBackup ? { legacyBackup: this.#legacyBackup } : {}),
      ...(this.#refusal ? { refusal: this.#refusal } : {}),
      ...(this.#failure ? { failure: this.#failure } : {}),
      ...(this.#gpuMemory ? { gpuMemory: this.#gpuMemory } : {}),
      ...(this.#localModelsDegraded
        ? { localModelsDegraded: this.#localModelsDegraded }
        : {}),
      ...(runtimes ? { runtimes } : {}),
      ...(backgroundModel ? { backgroundModel } : {}),
      ...(this.#source &&
      (this.#phase === "installing" || this.#phase === "failed")
        ? { source: this.#source }
        : {}),
      ...(this.#installerStage &&
      (this.#phase === "installing" || this.#phase === "failed")
        ? { installerStage: this.#installerStage }
        : {}),
      ...(this.#installerErrorCode && this.#phase === "failed"
        ? { errorCode: this.#installerErrorCode }
        : {}),
      ...(this.#installerErrorCauseCode && this.#phase === "failed"
        ? { errorCauseCode: this.#installerErrorCauseCode }
        : {}),
    };
  }

  // Installs, signs in and connects this computer; resolves once the window
  // shows the local server. A second call joins the running installation.
  begin(plan: LocalServerPlan = QUICK_INSTALL): Promise<void> {
    this.#running ??= this.#install(plan).finally(() => {
      this.#running = undefined;
      if (this.#phase === "failed") void this.refreshLocationSpace();
    });
    return this.#running;
  }

  // Refreshes the target install location's free disk space non-destructively
  // (statfs only). Emits local-server.changed only when freeBytes changes.
  async refreshLocationSpace(): Promise<void> {
    if (
      this.#abort.signal.aborted ||
      this.#running ||
      (this.#phase !== "idle" && this.#phase !== "failed") ||
      !this.status().available
    )
      return;
    const target = this.#location ?? this.#home;
    const free = await this.#probeLocationSpace(target);
    if (
      this.#abort.signal.aborted ||
      this.#running ||
      (this.#phase !== "idle" && this.#phase !== "failed") ||
      (this.#location ?? this.#home) !== target
    )
      return;
    if (free !== this.#locationFreeBytes) {
      this.#locationFreeBytes = free;
      this.#ctx?.bus.emit("local-server.changed");
    }
  }

  async #probeLocationSpace(target: string): Promise<number | undefined> {
    try {
      return await (this.#options.freeDiskBytes ?? freeDiskBytes)(target);
    } catch {
      return undefined;
    }
  }

  // Setup's Install: resolves a subscription to the runtimes signed in on
  // the page. BYOK and a subscription download no local model; the Local
  // models page adds one later.
  beginSetup(request: LocalServerRequest): Promise<void> {
    if (this.#running) return this.#running;
    const { runtime, localModel, ...rest } = request;
    // Only a model the check listed; the installer validates it again.
    const listed =
      this.#check.state === "checked" &&
      this.#check.models?.some((model) => model.library === localModel)
        ? localModel
        : undefined;
    if (listed) this.#pickedModel = listed;
    let plan: LocalServerPlan;
    if (runtime === "subscription") {
      const signedIn = this.#runtimes.signedIn();
      if (!signedIn[0])
        return Promise.reject(
          new Error("Sign in to Claude Code or Codex first."),
        );
      plan = {
        ...rest,
        runtime: signedIn[0],
        ...(signedIn.length > 1 ? { linkedRuntimes: signedIn.slice(1) } : {}),
      };
    } else
      plan = {
        ...rest,
        runtime,
        ...(runtime === "local" && listed ? { localModel: listed } : {}),
      };
    return this.begin(plan);
  }

  // The disk a model picked in setup takes: its check's estimate, else
  // its download size from the list.
  #modelDiskBytes(plan: LocalServerPlan): number | undefined {
    const library = plan.runtime === "local" ? plan.localModel : undefined;
    if (!library) return undefined;
    const priced = this.#modelCheck;
    if (priced?.library === library && priced.state === "checked")
      if (priced.diskBytes) return priced.diskBytes;
    return this.#check.state === "checked"
      ? this.#check.models?.find((option) => option.library === library)
          ?.downloadBytes
      : undefined;
  }

  // Setup's subscription runtimes: their install and sign-in.
  setupRuntimes(): SetupRuntimes {
    return this.#runtimes;
  }

  // The local model left from its installation's wait, downloading into
  // the model library while another source installs; Settings › Models
  // offers it once done.
  #downloadInBackground(seed?: {
    readonly completed: number;
    readonly total?: number;
  }): void {
    const library =
      this.#pickedModel ??
      (this.#check.state === "checked"
        ? this.#check.model?.library
        : undefined);
    if (library) void this.#background.start(library, seed);
  }

  // Leaves the local model's installation for another source, from its
  // wait: the installer stops its job (the bytes downloaded so far stay),
  // the model downloads on in the background, and setup is back at
  // choosing, for the page to show the other source's settings.
  async leaveLocalModel(): Promise<void> {
    const running = this.#running;
    if (!running || this.#source !== "local") return;
    // How far the model had got, for the background download to start from.
    const last =
      this.#transfer?.subject === "model" ? this.#transfer : undefined;
    this.#installAbort?.abort();
    await running.catch(() => undefined);
    try {
      await this.#installer?.cancelActive();
    } catch (error) {
      // The next Install names another choice, which replaces the job too.
      this.#ctx?.log.warn("local_server.leave_local_cancel_failed", {
        error: error instanceof Error ? error.message : String(error),
      });
    }
    this.#endSignIn();
    this.#source = undefined;
    this.#set("idle", "");
    this.#downloadInBackground(
      last && {
        completed: last.completed,
        // A partial count is not the whole model's, so it carries no total.
        ...(last.total && !last.partial ? { total: last.total } : {}),
      },
    );
  }

  // Runs one of the installer's headless setup commands against the
  // install location; each stdout line is one JSON value. Never logs its
  // output: a sign-in prints the vendor's codes.
  #setupCommand: SetupCommandRunner = async (args, options) => {
    const home = this.#location ?? this.#home;
    const node = options.pinnedNode
      ? await this.#ensureNode(this.#abort.signal)
      : process.execPath;
    const env = options.inspect
      ? await this.#inspectEnv()
      : await this.#daemonEnv();
    const proxyEnv = await this.#systemProxyEnv();
    const child = spawn(
      node,
      [
        ...linuxNodeFdHygieneArgs(this.#options.platform),
        this.#installerScript(),
        "--home",
        home,
        ...daemonStateDirArgs(this.#options.daemonDirectory),
        ...args,
      ],
      {
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
        env: {
          ...env,
          ...proxyEnv,
          ELECTRON_RUN_AS_NODE: "1",
          LINGER_HOME: home,
        },
      },
    );
    child.stderr.resume();
    child.stdin.on("error", () => undefined);
    createInterface({ input: child.stdout }).on("line", (line) => {
      if (!line.trim()) return;
      let value: unknown;
      try {
        value = JSON.parse(line);
      } catch {
        return;
      }
      if (value && typeof value === "object" && !Array.isArray(value))
        options.onLine(value as Record<string, unknown>);
    });
    let stopping = false;
    let killTimer: ReturnType<typeof setTimeout> | undefined;
    const clearKillTimer = (): void => {
      if (killTimer) {
        clearTimeout(killTimer);
        killTimer = undefined;
      }
    };
    const done = new Promise<number>((resolve) => {
      child.once("error", (error) => {
        clearKillTimer();
        this.#ctx?.log.warn("local_server.setup_command_failed", {
          command: args[0],
          error: error.message,
        });
        resolve(1);
      });
      child.once("close", (code) => {
        clearKillTimer();
        resolve(code ?? 1);
      });
    });
    return {
      write: (line) => {
        if (child.stdin.writable) child.stdin.write(`${line}\n`);
      },
      stop: () => {
        if (stopping || child.exitCode !== null || child.signalCode !== null)
          return;
        stopping = true;
        if (process.platform === "win32") {
          const invocation = windowsTreeTermination(child);
          if (invocation) {
            spawn(invocation.command, invocation.args, {
              shell: false,
              windowsHide: true,
              stdio: "ignore",
            }).once("error", () => {
              try {
                child.kill();
              } catch {
                // Already exited.
              }
            });
            return;
          }
          try {
            child.kill();
          } catch {
            // Already exited.
          }
          return;
        }
        try {
          child.kill("SIGTERM");
        } catch {
          // Already exited.
        }
        killTimer = setTimeout(() => {
          if (child.exitCode !== null || child.signalCode !== null) return;
          try {
            child.kill("SIGKILL");
          } catch {
            // Already exited.
          }
        }, 2_000);
        killTimer.unref?.();
      },
      done,
    };
  };

  // Installs into a folder the person picked, once it can hold Linger; null
  // goes back to the default.
  async chooseLocation(picked: string | null): Promise<void> {
    if (this.#running) return;
    const choiceSeq = ++this.#locationChoiceSeq;
    let nextLocation: string | undefined;
    let nextError: string | undefined;
    let nextErrorDetail: SetupLocationError | undefined;
    let nextRejectedPath: string | undefined;
    let nextFreeBytes: number | undefined;
    let updateFreeBytes = false;
    if (picked === null) {
      nextLocation = undefined;
      nextError = undefined;
      nextErrorDetail = undefined;
      nextRejectedPath = undefined;
      nextFreeBytes = await this.#probeLocationSpace(this.#home);
      updateFreeBytes = true;
    } else {
      const home = await installLocation(picked);
      const checked = await checkLocationDetail(home, this.#freeBytes());
      let locationError = checked?.message;
      nextErrorDetail = checked?.detail;
      if (
        !locationError &&
        (this.#options.platform ?? process.platform) === "win32"
      ) {
        try {
          await this.#checkPrivateLocation(home);
        } catch (error) {
          locationError =
            error instanceof Error ? error.message : String(error);
          nextErrorDetail = undefined;
        }
      }
      nextError = locationError;
      if (!nextError) {
        nextLocation = home === this.#home ? undefined : home;
        nextRejectedPath = undefined;
        nextFreeBytes = await this.#probeLocationSpace(home);
        updateFreeBytes = true;
      } else {
        nextRejectedPath = home;
      }
    }
    if (
      this.#running ||
      this.#abort.signal.aborted ||
      choiceSeq !== this.#locationChoiceSeq
    )
      return;
    const previous = this.#location;
    this.#locationError = nextError;
    this.#locationErrorDetail = nextErrorDetail;
    this.#locationRejectedPath = nextRejectedPath;
    if (updateFreeBytes) {
      this.#location = nextLocation;
      this.#locationFreeBytes = nextFreeBytes;
    }
    if (previous !== this.#location) {
      this.#cancelPrestage("location_changed");
      this.#runtimes.reset();
      if (this.#check.state !== "unchecked") this.recheck();
    }
    this.#ctx?.bus.emit("local-server.changed");
  }

  // Stops idle background source pre-staging (such as when the setup
  // window closes before Install starts). Active installations
  // keep running unaffected.
  cancelPrestage(): void {
    if (this.#running) return;
    this.#cancelPrestage("setup_closed");
  }

  // Asks the installer whether this computer can serve a local model; the
  // setup window asks as it opens, before anything is installed, and again
  // through recheck(). Then fetches the Node runtime an installation starts
  // with.
  inspect(): void {
    if (
      this.#check.state !== "unchecked" ||
      this.#running ||
      (this.#phase !== "idle" && this.#phase !== "failed") ||
      !this.status().available
    )
      return;
    this.#check = { state: "checking" };
    this.#checkedAt = undefined;
    this.#modelCheck = undefined;
    this.#pickedModel = undefined;
    this.#ctx?.bus.emit("local-server.changed");
    void this.refreshLocationSpace();
    const started = Date.now();
    const appSignal = this.#abort.signal;
    const inspectAbort = new AbortController();
    this.#inspectAbort = inspectAbort;
    const signal = AbortSignal.any([appSignal, inspectAbort.signal]);
    if (!appSignal.aborted)
      void this.#ensureNode(appSignal).catch(() => undefined);
    const home = this.#location ?? this.#home;
    if (!this.#location) this.#startPrestage(home);
    void this.#inspect(home, signal, (download) => {
      if (this.#check.state !== "checking") return;
      this.#check = { state: "checking", download };
      this.#ctx?.bus.emit("local-server.changed");
    })
      .then(
        ({ check, reasonLog }) => {
          if (inspectAbort.signal.aborted && !appSignal.aborted)
            return { state: "unchecked" } as const;
          this.#ctx?.log.info("local_server.inspected", {
            ms: Date.now() - started,
            eligible: check.state === "checked" && check.eligible,
            ...(check.state === "checked" && check.blockedNow
              ? {
                  blocked_now: true,
                  ...(check.freeMemory
                    ? { free_memory: check.freeMemory }
                    : {}),
                }
              : {}),
            ...(check.state === "checked" && check.recommendation
              ? { recommendation: check.recommendation }
              : {}),
            ...(reasonLog.length ? { reasons: reasonLog } : {}),
          });
          return check;
        },
        (error: unknown) => {
          if (inspectAbort.signal.aborted && !appSignal.aborted)
            return { state: "unchecked" } as const;
          this.#ctx?.log.warn("local_server.inspect_failed", {
            ms: Date.now() - started,
            error: error instanceof Error ? error.message : String(error),
          });
          return { state: "unavailable" } as const;
        },
      )
      .then((check) => {
        if (this.#inspectAbort === inspectAbort) this.#inspectAbort = undefined;
        if (appSignal.aborted) return;
        if (inspectAbort.signal.aborted) {
          this.#check = { state: "unchecked" };
          this.#checkedAt = undefined;
          this.#ctx?.bus.emit("local-server.changed");
          return;
        }
        if (home !== (this.#location ?? this.#home)) {
          this.#check = { state: "unchecked" };
          this.inspect();
          return;
        }
        this.#check = check;
        this.#checkedAt =
          check.state === "unavailable" ? undefined : Date.now();
        this.#ctx?.bus.emit("local-server.changed");
      });
  }

  // Checks again, for example after the person closed other programs to free
  // the memory the local model needs.
  recheck(): void {
    if (this.#running || (this.#phase !== "idle" && this.#phase !== "failed"))
      return;
    if (this.#check.state === "checking") {
      void this.refreshLocationSpace();
      return;
    }
    this.#check = { state: "unchecked" };
    this.inspect();
  }

  // Tests the endpoint with one request from this computer. The page reads
  // the outcome from byokCheck in the state its command returns, and tells
  // a test in flight by itself.
  async checkByok(byok: SetupByokConfig): Promise<void> {
    const out = await this.#byokCommand("--check-byok", byok, 50_000);
    this.#byokCheck =
      out.ok === true &&
      isByokProtocol(out.protocol) &&
      typeof out.url === "string"
        ? {
            state: "ready",
            protocol: out.protocol,
            url: out.url,
            modelId:
              typeof out.modelId === "string" ? out.modelId : byok.modelId,
            contextWindow:
              typeof out.contextWindow === "number"
                ? out.contextWindow
                : 131_072,
          }
        : {
            state: "failed",
            message: byokFailure(out, "Could not test the BYOK endpoint."),
            ...(typeof out.code === "string" && out.code
              ? { code: out.code }
              : {}),
          };
  }

  // Prices the local model picked on the page with the install's own plan,
  // offline (installer.js --check-local-model), so memory and disk are
  // checked for the model Install downloads. A newer pick replaces an older
  // one's answer.
  async checkModel(library: string): Promise<void> {
    if (
      this.#check.state !== "checked" ||
      !this.#check.models?.some((model) => model.library === library)
    )
      throw new Error("Pick a model this computer offers.");
    this.#pickedModel = library;
    this.#modelCheck = { library, state: "checking" };
    this.#ctx?.bus.emit("local-server.changed");
    let answer: Record<string, unknown> = {};
    try {
      const child = await this.#run(["--check-local-model", library], {
        inspect: true,
        onLine: (line) => {
          if (line.library === library) answer = line;
        },
      });
      // A plan answers in seconds; a stuck one leaves the install to decide.
      const timer = setTimeout(() => child.stop(), 90_000);
      await child.done.finally(() => clearTimeout(timer));
    } catch (error) {
      this.#ctx?.log.warn("local_server.model_check_failed", {
        error: error instanceof Error ? error.message : String(error),
      });
    }
    if (this.#modelCheck?.library !== library) return;
    const count = (value: unknown) =>
      typeof value === "number" && Number.isFinite(value) && value >= 0
        ? value
        : undefined;
    const code =
      typeof answer.code === "string" && /^[A-Z0-9_]{1,60}$/.test(answer.code)
        ? answer.code
        : undefined;
    const numbers = {
      memoryBytes: count(answer.memoryBytes),
      downloadBytes: count(answer.downloadBytes),
      diskBytes: count(answer.diskBytes),
      diskFreeBytes: count(answer.diskFreeBytes),
    };
    this.#modelCheck = {
      library,
      state: "checked",
      // No answer: the install's own plan decides, as before the picker.
      fits: answer.fits === true || answer.fits === undefined,
      ...(answer.fits === false ? { code: code ?? "PLAN_FAILED" } : {}),
      ...Object.fromEntries(
        Object.entries(numbers).filter(([, value]) => value !== undefined),
      ),
    };
    this.#ctx?.log.info("local_server.model_checked", {
      library,
      fits: this.#modelCheck.fits,
      ...(code ? { code } : {}),
    });
    this.#ctx?.bus.emit("local-server.changed");
  }

  // Lists the models the endpoint serves at its base URL + path + /models,
  // read back like a test from byokModels.
  async listByokModels(endpoint: SetupByokEndpoint): Promise<void> {
    const out = await this.#byokCommand("--list-byok-models", endpoint, 35_000);
    this.#byokModels =
      typeof out.url === "string" && Array.isArray(out.models)
        ? {
            state: "ready",
            url: out.url,
            models: (out.models as unknown[]).flatMap((row) => {
              const { id, name, contextWindow } = (row ?? {}) as Record<
                string,
                unknown
              >;
              return typeof id === "string" && id
                ? [
                    {
                      id,
                      ...(typeof name === "string" && name ? { name } : {}),
                      ...(typeof contextWindow === "number"
                        ? { contextWindow }
                        : {}),
                    },
                  ]
                : [];
            }),
          }
        : {
            state: "failed",
            message: byokFailure(out, "Could not list the endpoint's models."),
          };
  }

  async #resolveDaemonExecutable(): Promise<string | undefined> {
    const configured = this.#options.daemonExecutable;
    return typeof configured === "function" ? await configured() : configured;
  }

  async #checkPrivateLocation(directory: string): Promise<void> {
    if (this.#options.checkPrivateLocation)
      return this.#options.checkPrivateLocation(directory);
    const daemonExecutable = await this.#resolveDaemonExecutable();
    return windowsPrivateLocation(directory, undefined, {
      daemonExecutable,
    });
  }

  async #resolveAppVersion(): Promise<string | undefined> {
    const configured = this.#options.effectiveAppVersion;
    let candidate: string | undefined;
    try {
      candidate =
        typeof configured === "function" ? await configured() : configured;
    } catch {
      candidate = undefined;
    }
    const effective = candidate?.trim() || this.#options.version?.trim();
    return effective && isValidSemver(effective) ? effective : undefined;
  }

  async #daemonEnv(): Promise<NodeJS.ProcessEnv> {
    const [daemon, appVersion] = await Promise.all([
      this.#resolveDaemonExecutable(),
      this.#resolveAppVersion(),
    ]);
    const env: NodeJS.ProcessEnv = { ...process.env };
    if (daemon) {
      env.LINGER_COMPUTER_DAEMON = daemon;
    }
    if (!env.LINGER_APP_VERSION && appVersion) {
      env.LINGER_APP_VERSION = appVersion;
    }
    env[ENV_LOCALMODELS_UPDATE_CHANNEL] = resolveConfiguredKitChannel(
      this.#ctx?.config.get().updateChannel,
      env,
    );
    return env;
  }

  async #inspectEnv(): Promise<NodeJS.ProcessEnv> {
    const [resolved, daemon, appVersion] = await Promise.all([
      this.#options.inspectEnv,
      this.#resolveDaemonExecutable(),
      this.#resolveAppVersion(),
    ]);
    const base: NodeJS.ProcessEnv = resolved
      ? { ...resolved }
      : { ...process.env };
    if (daemon) {
      base.LINGER_COMPUTER_DAEMON = daemon;
    }
    if (!base.LINGER_APP_VERSION && appVersion) {
      base.LINGER_APP_VERSION = appVersion;
    }
    base[ENV_LOCALMODELS_UPDATE_CHANNEL] = resolveConfiguredKitChannel(
      this.#ctx?.config.get().updateChannel,
      base,
    );
    return base;
  }

  // Runs the installer's headless BYOK command: the endpoint and key go on
  // stdin, never in argv, and its last stdout line is the JSON answer. A
  // failure to run it comes back as { ok: false, message }.
  async #byokCommand(
    flag: "--check-byok" | "--list-byok-models",
    input: SetupByokEndpoint,
    timeoutMs: number,
  ): Promise<Record<string, unknown>> {
    const home = this.#location ?? this.#home;
    try {
      const targetUrl = byokProxyTargetUrl(input.baseUrl);
      const [daemonEnv, proxyEnv] = await Promise.all([
        this.#daemonEnv(),
        this.#systemProxyEnv(targetUrl),
      ]);
      const output = await new Promise<string>((resolve, reject) => {
        const child = spawn(
          process.execPath,
          [
            ...linuxNodeFdHygieneArgs(this.#options.platform),
            this.#installerScript(),
            "--home",
            home,
            flag,
          ],
          {
            stdio: ["pipe", "pipe", "pipe"],
            windowsHide: true,
            env: {
              ...daemonEnv,
              ...proxyEnv,
              ELECTRON_RUN_AS_NODE: "1",
              LINGER_HOME: home,
            },
            signal: AbortSignal.timeout(timeoutMs),
          },
        );
        let last = "";
        createInterface({ input: child.stdout }).on("line", (line) => {
          if (line.trim()) last = line;
        });
        child.once("error", reject);
        child.once("close", () => resolve(last));
        child.stdin.end(JSON.stringify(input));
      });
      const parsed: unknown = JSON.parse(output);
      return parsed && typeof parsed === "object"
        ? (parsed as Record<string, unknown>)
        : {};
    } catch (error) {
      return {
        ok: false,
        message: error instanceof Error ? error.message : String(error),
      };
    }
  }

  async #inspect(
    targetHome: string,
    signal: AbortSignal,
    onDownload: (download: Transfer) => void,
  ): Promise<{
    check: LocalModelsCheck;
    // The tool's codes with its words, for the log only.
    reasonLog: string[];
  }> {
    const inspectEnv = await this.#inspectEnv();
    // The app's own Node runs the check, so it needs no download of its own;
    // installing still uses the pinned Node runtime.
    const output = await new Promise<string>((resolve, reject) => {
      const child = spawn(
        process.execPath,
        [
          ...linuxNodeFdHygieneArgs(this.#options.platform),
          this.#installerScript(),
          "--home",
          this.#options.home,
          ...daemonStateDirArgs(this.#options.daemonDirectory),
          "--inspect",
          "--inspect-target",
          targetHome,
        ],
        {
          stdio: ["ignore", "pipe", "pipe"],
          windowsHide: true,
          env: {
            ...inspectEnv,
            ELECTRON_RUN_AS_NODE: "1",
            LINGER_HOME: this.#options.home,
          },
          signal,
        },
      );
      // The check logs how long its parts took on stderr.
      let logged = 0;
      createInterface({ input: child.stderr }).on("line", (line) => {
        if (!line.trim() || logged++ >= 20) return;
        this.#ctx?.log.info("local_server.inspect_log", {
          line: line.slice(0, 300),
        });
      });
      // The report is the last line; lines before it count the bytes of the
      // localmodels tool while the check first downloads it.
      let last = "";
      createInterface({ input: child.stdout }).on("line", (line) => {
        if (!line.trim()) return;
        last = line;
        let event: { event?: unknown; completed?: unknown; total?: unknown };
        try {
          event = JSON.parse(line);
        } catch {
          return;
        }
        const count = (value: unknown) =>
          typeof value === "number" && Number.isFinite(value) && value >= 0
            ? value
            : undefined;
        const completed = count(event?.completed);
        const total = count(event?.total);
        if (event?.event === "download" && completed !== undefined)
          onDownload({ completed, ...(total ? { total } : {}) });
      });
      child.once("error", reject);
      child.once("close", () => resolve(last));
    });
    // A failed check prints null; its cause is in the logged stderr.
    const report = JSON.parse(output) as {
      recommendation?: unknown;
      runtimes?: unknown;
      localModels?: {
        eligible?: unknown;
        state?: unknown;
        libraryModel?: unknown;
        models?: unknown;
        selectedGpuIndex?: unknown;
        totalMemoryBytes?: unknown;
        availableMemoryBytes?: unknown;
        memory?: Record<string, unknown>;
        reasons?: unknown;
        estimate?: {
          model?: unknown;
          downloadBytes?: unknown;
          diskBytes?: unknown;
          memoryBytes?: unknown;
        };
      };
      hardware?: {
        totalMemoryBytes?: unknown;
        diskFreeBytes?: unknown;
        gpus?: {
          index?: unknown;
          name?: unknown;
          totalMemoryBytes?: unknown;
          freeMemoryBytes?: unknown;
        }[];
      };
    } | null;
    const hardware = report?.hardware;
    if (
      typeof report?.localModels?.eligible !== "boolean" ||
      typeof hardware?.totalMemoryBytes !== "number"
    )
      throw new Error("The installer could not check this computer");
    const selectedGpuIndex =
      typeof report.localModels.selectedGpuIndex === "number"
        ? report.localModels.selectedGpuIndex
        : null;
    const selectedGpu =
      (selectedGpuIndex !== null
        ? hardware.gpus?.find((item) => item.index === selectedGpuIndex)
        : undefined) ?? hardware.gpus?.[0];
    const gpu = selectedGpu?.name;
    const estimate = report.localModels.estimate;
    const bytes = (value: unknown) =>
      typeof value === "number" && value >= 0 ? value : null;
    const gpuTotalMemoryBytes = bytes(selectedGpu?.totalMemoryBytes);
    const gpuFreeMemoryBytes = bytes(selectedGpu?.freeMemoryBytes);
    const listed = Array.isArray(report.localModels.reasons)
      ? (report.localModels.reasons as Record<string, unknown>[]).filter(
          (reason) => typeof reason?.code === "string",
        )
      : [];
    // The page words each reason by its code and counts, never the tool's.
    const version = (value: unknown) =>
      typeof value === "string" && /^\d+(?:\.\d+){0,2}$/.test(value)
        ? value
        : null;
    const reasons = listed.map((reason): SetupReason => {
      const counted = (key: "gpuIndex" | "freeBytes" | "requiredBytes") =>
        bytes(reason[key]) !== null ? { [key]: reason[key] as number } : {};
      const versioned = (
        key: "detectedCudaVersion" | "requiredCudaVersion" | "driverVersion",
      ) => {
        const value = version(reason[key]);
        return value !== null ? { [key]: value } : {};
      };
      const vendor = parseGpuVendor(reason.gpuVendor);
      return {
        code: reason.code as string,
        ...counted("gpuIndex"),
        ...counted("freeBytes"),
        ...counted("requiredBytes"),
        ...versioned("detectedCudaVersion"),
        ...versioned("requiredCudaVersion"),
        ...versioned("driverVersion"),
        ...(vendor !== undefined ? { gpuVendor: vendor } : {}),
      };
    });
    const reasonLog = listed.map(({ code, message }) =>
      typeof message === "string" && message
        ? `${code}: ${message}`
        : `${code}`,
    );
    const models = setupModelOptions(report.localModels.models);
    const name =
      typeof estimate?.model === "string" && estimate.model
        ? estimate.model
        : undefined;
    // A blocked-now report holds local models even when no plan could be built
    // yet (for example gateway-port-in-use or harness-unavailable).
    const blockedNow = report.localModels.state === "blocked-now";
    const eligible = report.localModels.eligible && !!name && !blockedNow;
    const memory = report.localModels.memory;
    const freeMemory: SetupMemory | undefined =
      blockedNow &&
      bytes(memory?.ramAvailableBytes) !== null &&
      bytes(memory?.ramRequiredBytes) !== null
        ? {
            ramAvailableBytes: memory!.ramAvailableBytes as number,
            ramRequiredBytes: memory!.ramRequiredBytes as number,
            ...(bytes(memory?.vramFreeBytes) !== null &&
            bytes(memory?.vramRequiredBytes) !== null
              ? {
                  vramFreeBytes: memory!.vramFreeBytes as number,
                  vramRequiredBytes: memory!.vramRequiredBytes as number,
                }
              : {}),
          }
        : undefined;
    const model: LocalModel | undefined =
      (eligible || blockedNow) && name
        ? {
            name,
            downloadBytes: bytes(estimate?.downloadBytes),
            diskBytes: bytes(estimate?.diskBytes),
            memoryBytes: bytes(estimate?.memoryBytes),
            ...(typeof report.localModels.libraryModel === "string" &&
            LIBRARY_MODEL_ID.test(report.localModels.libraryModel)
              ? { library: report.localModels.libraryModel }
              : {}),
          }
        : undefined;
    const pick = report.recommendation;
    // The local model is recommended only with a model the page can show.
    const recommendation =
      typeof pick === "string" &&
      (setupChoices as readonly string[]).includes(pick) &&
      (pick !== "local-models" || eligible)
        ? (pick as SetupChoice)
        : undefined;
    const validRuntimes = new Set<SetupDetectedRuntime["runtime"]>([
      "codex",
      "claude",
      "pi",
      "antigravity",
    ]);
    const runtimes: SetupDetectedRuntime[] = Array.isArray(report.runtimes)
      ? report.runtimes.flatMap((entry): SetupDetectedRuntime[] => {
          if (!entry || typeof entry !== "object") return [];
          const row = entry as {
            choice?: unknown;
            installed?: unknown;
            auth?: unknown;
            status?: unknown;
          };
          if (
            typeof row.choice !== "string" ||
            !validRuntimes.has(row.choice as SetupDetectedRuntime["runtime"])
          )
            return [];
          const installed = row.installed === true;
          const authenticated = row.auth === "authenticated";
          const ready = row.status === "ready" || (installed && authenticated);
          return [
            {
              runtime: row.choice as SetupDetectedRuntime["runtime"],
              installed,
              authenticated,
              ready,
            },
          ];
        })
      : [];
    const check: LocalModelsCheck = {
      state: "checked",
      eligible,
      memoryBytes: hardware.totalMemoryBytes,
      diskFreeBytes:
        typeof hardware.diskFreeBytes === "number"
          ? hardware.diskFreeBytes
          : null,
      ...(typeof gpu === "string" ? { gpu } : {}),
      ...(gpuTotalMemoryBytes !== null && gpuTotalMemoryBytes > 0
        ? { gpuTotalMemoryBytes }
        : {}),
      ...(gpuFreeMemoryBytes !== null && gpuTotalMemoryBytes
        ? { gpuFreeMemoryBytes }
        : {}),
      ...(blockedNow ? { blockedNow } : {}),
      ...(freeMemory ? { freeMemory } : {}),
      ...(model ? { model } : {}),
      ...(reasons.length ? { reasons } : {}),
      ...(recommendation ? { recommendation } : {}),
      ...(models.length ? { models } : {}),
      ...(bytes(report.localModels.totalMemoryBytes) !== null
        ? { totalMemoryBytes: report.localModels.totalMemoryBytes as number }
        : {}),
      ...(bytes(report.localModels.availableMemoryBytes) !== null
        ? {
            availableMemoryBytes: report.localModels
              .availableMemoryBytes as number,
          }
        : {}),
      ...(runtimes.length ? { runtimes } : {}),
    };
    return { check, reasonLog };
  }

  // Logs how long one part of setup took, so a slow setup says which part.
  async #timed<T>(
    step: string,
    run: () => Promise<T>,
    extra?: Record<string, unknown>,
  ): Promise<T> {
    const started = Date.now();
    try {
      return await run();
    } finally {
      this.#ctx?.log.info("local_server.timing", {
        step,
        ms: Date.now() - started,
        ...extra,
      });
    }
  }

  #cancelPrestage(reason?: string): void {
    const prestage = this.#prestage;
    if (!prestage) return;
    this.#prestage = undefined;
    prestage.abort.abort(reason);
  }

  async #awaitSettling(
    previous: Promise<unknown> | undefined,
    signal: AbortSignal,
  ): Promise<void> {
    if (!previous) return;
    signal.throwIfAborted();
    let onAbort: (() => void) | undefined;
    try {
      await Promise.race([
        previous.catch(() => undefined),
        new Promise<never>((_resolve, reject) => {
          onAbort = () => reject(signal.reason);
          signal.addEventListener("abort", onAbort, { once: true });
        }),
      ]);
    } finally {
      if (onAbort) signal.removeEventListener("abort", onAbort);
    }
    signal.throwIfAborted();
  }

  // Silently unpacks a bundled local source archive and its offline runtimes
  // into the default home while the setup window is open, without mutating
  // setup UI state. Never runs for remote URLs, developer checkouts, or
  // unconfirmed custom locations.
  #startPrestage(home: string): void {
    if (
      this.#abort.signal.aborted ||
      this.#running ||
      (this.#phase !== "idle" && this.#phase !== "failed") ||
      this.#options.checkout ||
      !this.#options.sourceArchive ||
      !("file" in this.#options.sourceArchive)
    )
      return;
    const macos = this.#macos();
    if (macos && !atLeast(macos, MIN_MACOS)) return;
    const resolvedHome = path.resolve(home);
    if (resolvedHome !== path.resolve(this.#home)) return;
    if (this.#prestage) {
      if (this.#prestage.home === resolvedHome) return;
      this.#cancelPrestage("home_changed");
    }
    const previous = this.#prestageSettling.get(resolvedHome);
    const abort = new AbortController();
    const signal = AbortSignal.any([this.#abort.signal, abort.signal]);
    const startedAt = Date.now();
    const run = async (): Promise<string> => {
      await this.#awaitSettling(previous, signal);
      if ((this.#options.platform ?? process.platform) === "win32") {
        await this.#checkPrivateLocation(home);
        signal.throwIfAborted();
      }
      return this.#ensureSource(home, signal, { silent: true });
    };
    const promise = run().then(
      (repo) => {
        this.#ctx?.log.info("local_server.prestage", {
          status: "completed",
          ms: Date.now() - startedAt,
        });
        return repo;
      },
      (error: unknown) => {
        if (this.#prestage === entry) this.#prestage = undefined;
        if (signal.aborted) {
          this.#ctx?.log.info("local_server.prestage", {
            status: "aborted",
            ms: Date.now() - startedAt,
          });
        } else {
          this.#ctx?.log.warn("local_server.prestage", {
            status: "failed",
            ms: Date.now() - startedAt,
            error: error instanceof Error ? error.message : String(error),
          });
        }
        throw error;
      },
    );
    const entry: PrestageTask = {
      home: resolvedHome,
      abort,
      startedAt,
      promise,
    };
    promise.catch(() => undefined);
    // Keep the full transitive chain in #prestageSettling until every earlier
    // cancelled task's finally cleanup for this home has also settled.
    const settled = Promise.allSettled([previous, promise]);
    this.#prestageSettling.set(resolvedHome, settled);
    void settled.finally(() => {
      if (this.#prestageSettling.get(resolvedHome) === settled)
        this.#prestageSettling.delete(resolvedHome);
    });
    this.#prestage = entry;
  }

  // Joins an in-flight or completed background pre-stage for `home` when
  // available; falls through seamlessly to #ensureSource otherwise.
  async #joinOrEnsureSource(
    home: string,
    signal: AbortSignal,
  ): Promise<string> {
    const resolvedHome = path.resolve(home);
    const prestage = this.#prestage;
    if (prestage && prestage.home !== resolvedHome) {
      this.#cancelPrestage("location_changed");
    } else if (prestage) {
      const waitStarted = Date.now();
      const onAbort = () => prestage.abort.abort(signal.reason);
      signal.addEventListener("abort", onAbort, { once: true });
      let repo: string | undefined;
      try {
        if (signal.aborted) {
          prestage.abort.abort(signal.reason);
          throw signal.reason;
        }
        repo = await prestage.promise;
      } catch (error) {
        if (signal.aborted) throw error;
        repo = undefined;
      } finally {
        signal.removeEventListener("abort", onAbort);
        if (this.#prestage === prestage) this.#prestage = undefined;
      }
      if (repo && (await isFile(path.join(repo, SOURCE_MARKER)))) {
        this.#ctx?.log.info("local_server.prestage", {
          status: "joined",
          wait_ms: Date.now() - waitStarted,
        });
        return repo;
      }
    }
    await this.#awaitSettling(this.#prestageSettling.get(resolvedHome), signal);
    return this.#ensureSource(home, signal);
  }

  async #install(plan: LocalServerPlan): Promise<void> {
    const status = this.status();
    if (!status.available)
      throw new Error("Running Linger on this computer is not supported here");
    this.#cancelBackgroundReconcile();
    void this.#cancelBackgroundLocalmodelsTool();
    const installAbort = new AbortController();
    this.#installAbort = installAbort;
    const signal = AbortSignal.any([this.#abort.signal, installAbort.signal]);
    const home = this.#location ?? this.#home;
    const resolvedHome = path.resolve(home);
    // In-flight inspection downloads the localmodels kit into the default
    // home; abort it when installing into another folder so it does not
    // compete for bandwidth, while letting default-home inspection finish so
    // the installer can reuse its kit.
    if (resolvedHome !== path.resolve(this.#options.home))
      this.#inspectAbort?.abort();
    if (this.#prestage && this.#prestage.home !== resolvedHome)
      this.#cancelPrestage("location_changed");
    this.#source = plan.byok
      ? "byok"
      : plan.runtime === "local"
        ? "local"
        : plan.runtime === "codex" ||
            plan.runtime === "claude" ||
            plan.runtime === "antigravity"
          ? "subscription"
          : undefined;
    this.#attempt += 1;
    this.#acquireBusy();
    try {
      // A retry starts over from the first step.
      this.#step = "prepare";
      this.#progress = 0;
      this.#installerStage = undefined;
      this.#installerErrorCode = undefined;
      this.#installerErrorCauseCode = undefined;
      this.#endSignIn();
      this.#advance("prepare", 0, "Checking this computer…");
      if (this.#locationError) throw new Error(this.#locationError);
      const platform = this.#options.platform ?? process.platform;
      // On Windows, pre-check both the install home and the Computer daemon
      // directory (<userData>/computer) before changing install state so a
      // refusal leaves existing settings and source folders intact.
      if (platform === "win32") {
        await this.#timed("private_paths", async () => {
          await this.#checkPrivateLocation(home);
          const daemonDirectory = this.#options.daemonDirectory;
          if (
            daemonDirectory &&
            path.resolve(daemonDirectory) !== path.resolve(home)
          ) {
            try {
              await this.#checkPrivateLocation(daemonDirectory);
            } catch (error) {
              // Do not tag a daemon-directory refusal as an install-location
              // refusal; moving the install folder does not move <userData>.
              const detail =
                error instanceof Error ? error.message : String(error);
              throw new Error(
                `Desktop Computer directory validation failed: ${detail}`,
                { cause: error },
              );
            }
          }
        });
      }
      signal.throwIfAborted();
      const writableError = await checkLocationWritable(home);
      if (writableError) throw new Error(`${home}: ${writableError.message}`);
      await this.#adoptSourceKeys(home);
      // Keep what runs now until this version replaces it, and keep an
      // in-flight pre-stage's .partial folder for this same home.
      const record = await this.#readRecord();
      const sourcePrefix = this.#options.sourceArchive?.sha256.slice(0, 16);
      await this.#timed("prune_sources", () =>
        this.#schedulePruneSources(home, [
          record?.repo,
          sourcePrefix,
          ...(sourcePrefix &&
          (this.#prestage?.home === resolvedHome ||
            this.#prestageSettling.has(resolvedHome))
            ? [`${sourcePrefix}.partial`]
            : []),
        ]),
      );
      signal.throwIfAborted();
      // Count space reclaimed by source cleanup and reserve room for the
      // planned local model on the disk that holds the install location.
      const model =
        this.#check.state === "checked" &&
        (plan.runtime === "local" ||
          (plan.runtime === "recommended" &&
            this.#check.recommendation === "local-models"))
          ? this.#check.model
          : undefined;
      const spaceError = await checkLocationSpace(
        home,
        this.#freeBytes() +
          (this.#modelDiskBytes(plan) ?? model?.diskBytes ?? 0),
      );
      if (spaceError) throw new Error(`${home}: ${spaceError}`);
      const node = await this.#timed("node", () => this.#ensureNode(signal));
      const keysChanged = Object.keys(plan.keys ?? {}).length > 0;
      if (keysChanged)
        await this.#timed("keys", () =>
          this.#saveKeys(node, home, plan.keys!, signal),
        );
      this.#advance(
        "download",
        0,
        this.#downloadsSource() ? "Downloading Linger…" : "Unpacking Linger…",
      );
      const repo = await this.#timed("source", () =>
        this.#joinOrEnsureSource(home, signal),
      );
      await this.#timed("dependencies", () =>
        this.#ensureDependencies(repo, signal),
      );
      this.#advance("download", 0.1, "Starting the installer…");
      const installer = await this.#timed("installer_launch", () =>
        this.#launchInstaller(node, home, repo, signal),
      );
      this.#installer = installer;
      this.#installerHome = home;
      let prewarmedOrigin: string | undefined;
      const prewarm = (origin: string): void => {
        if (prewarmedOrigin && sameOrigin(prewarmedOrigin, origin)) return;
        prewarmedOrigin = origin;
        void this.#ctx
          ?.get<WindowManagerModule>("WindowManager")
          .prewarmAssets(origin);
      };
      const runInstaller = async (next: LocalServerPlan, fresh = false) => {
        const result = await this.#timed("installer_job", () =>
          installer.run(
            next,
            signal,
            (stage, share, text, transfer, installerStage) =>
              this.#advance(stage, share, text, transfer, installerStage),
            fresh,
            prewarm,
          ),
        );
        // Clear the finished job's stage before post-job steps (sign-in,
        // connect, enrollment, agents) run so later failures do not inherit it.
        this.#installerStage = undefined;
        return result;
      };
      // Reuse a fresh non-local recommendation from the setup window check
      // instead of running a duplicate setup inspection.
      const inspectedRuntime =
        plan.runtime === "recommended" &&
        !plan.byok &&
        !this.#location &&
        !keysChanged &&
        this.#check.state === "checked" &&
        this.#checkedAt !== undefined &&
        Date.now() - this.#checkedAt < 60_000 &&
        this.#check.recommendation &&
        this.#check.recommendation !== "local-models"
          ? this.#check.recommendation
          : undefined;
      const effectivePlan: LocalServerPlan = inspectedRuntime
        ? { ...plan, runtime: inspectedRuntime }
        : plan;
      // Changed keys reach the services only when the installation runs
      // again, even after one that finished.
      let job = await runInstaller(
        effectivePlan,
        keysChanged || Boolean(plan.byok),
      );
      // The runtime is installed but has no sign-in here: the server would
      // never create the Another Me, so ask for it now. Another runtime
      // reruns the installation for it.
      for (;;) {
        const nextChoice = job.signInRequired
          ? await this.#timed("await_signin", () =>
              this.#awaitSignIn(installer, signal, job.setupChoice),
            )
          : undefined;
        if (!nextChoice) break;
        this.#endSignIn();
        this.#step = "services";
        job =
          typeof nextChoice === "string"
            ? await runInstaller(
                {
                  runtime: nextChoice,
                  ...(plan.keys ? { keys: plan.keys } : {}),
                },
                true,
              )
            : await runInstaller(
                {
                  runtime: nextChoice.byok.runtime,
                  byok: nextChoice.byok,
                  ...(plan.keys ? { keys: plan.keys } : {}),
                },
                true,
              );
      }
      // Prewarm main-window assets in the background as soon as the server
      // origin is known (deduplicated against early prewarm during polling).
      prewarm(job.origin);
      const loadRuntime = async (lookupSignal: AbortSignal): Promise<void> => {
        // The desktop's Computer runs the runtime this installer set up, with
        // its profile, rather than whatever its PATH finds.
        const runtime = await this.#timed("installer_runtime", async () =>
          job.runtime && !job.signInRequired
            ? job.runtime
            : this.#runtimeOf(installer, lookupSignal),
        );
        const preferredRuntime = setupRuntime(runtime.setupChoice);
        this.#runtimeToolVerifiedByInstaller = Boolean(
          localmodelsToolFromEnvironment(runtime.environment),
        );
        this.#ctx?.config.update({
          runtimeEnvironment: runtime.environment,
          ...(preferredRuntime ? { preferredRuntime } : {}),
        });
        this.#ctx?.log.info("local_server.runtime", {
          runtime: runtime.setupChoice,
          keys: Object.keys(runtime.environment),
        });
      };
      const handleLegacyBackup = async (): Promise<void> => {
        // The installer set a database from before Linger aside for a fresh
        // one; this computer's enrollment belongs to the old one, so it
        // enrolls again. Noted in the config so that happens once.
        const legacyBackup = await latestLegacyBackup(
          path.join(home, "instances", LOCAL_INSTANCE),
        );
        if (
          legacyBackup &&
          legacyBackup !== this.#ctx?.config.get().legacyBackup
        ) {
          this.#ctx?.log.warn("local_server.legacy_data_set_aside", {
            backup: legacyBackup,
          });
          await this.#ctx?.get<EnrollmentModule>("Enrollment").unenroll();
          this.#ctx?.config.update({
            legacyBackup,
            savedEnrollments: undefined,
          });
          this.#legacyBackup = legacyBackup;
        }
      };
      const signInOwner = async (): Promise<void> => {
        if (this.#options.signInLocal) {
          try {
            const signedIn = await this.#timed("sign_in_as", async () =>
              this.#options.signInLocal!(
                await this.#serverIdentity(home, job.origin),
              ),
            );
            if (signedIn?.email) {
              await writeLocalLoginEmail(
                { root: path.join(home, "instances", LOCAL_INSTANCE) },
                signedIn.email,
              ).catch(() => undefined);
            }
            return;
          } catch (error) {
            if (error instanceof LocalServerUnverifiedError) {
              this.#ctx?.log.warn("local_server.identity_unverified", {
                reason: error.reason,
              });
              this.#serverCheck = undefined;
              throw error;
            }
            if (
              !(error instanceof SignInRejectedError && error.status === 404)
            ) {
              throw error;
            }
          }
        }
        const login = await installer.login();
        await this.#timed("sign_in_as", () =>
          this.#signInAs(home, job.origin, login.email, login.password),
        );
      };
      if (!job.signInRequired) {
        this.#advance("connect", 0, "Connecting this computer…");
        const parallelAbort = new AbortController();
        const parallelSignal = AbortSignal.any([signal, parallelAbort.signal]);
        try {
          await Promise.all([
            loadRuntime(parallelSignal),
            handleLegacyBackup(),
            signInOwner(),
          ]);
        } catch (error) {
          parallelAbort.abort();
          throw error;
        }
      } else {
        await loadRuntime(signal);
        await handleLegacyBackup();
        this.#advance("connect", 0, "Connecting this computer…");
        await signInOwner();
      }
      // The installation this window used in the same location is the same
      // server, at another origin when the installer moved its web port.
      const previous = await this.#readRecord();
      await this.#writeRecord({
        home,
        repo,
        origin: job.origin,
        version: this.#options.version,
      });
      const prune = this.#schedulePruneSources(home, [repo]);
      this.#home = home;
      this.#location = undefined;
      await this.#applyProfile(job.origin, plan.profile, signal);
      signal.throwIfAborted();
      this.#ready(
        job.origin,
        previous?.home === home ? previous.origin : undefined,
      );
      this.#daemonConnection = undefined;
      await this.#timed("enroll", () =>
        this.#ctx!.get<EnrollmentModule>("Enrollment").enroll(),
      );
      this.#advance("agents", 0, "Preparing your agents…");
      await this.#timed("await_agents", () =>
        this.#awaitAgents(job.origin, signal),
      );
      await prune;
      this.#ctx
        ?.get<WindowManagerModule>("WindowManager")
        .preloadAuthenticated(job.origin);
      this.#set("ready", "Linger is running on this computer.");
      this.#scheduleBackgroundLocalmodelsTool(home);
    } catch (error) {
      this.#endSignIn();
      if (signal.aborted) return;
      const message = error instanceof Error ? error.message : String(error);
      const jobFailure = error as {
        installerStage?: unknown;
        installerErrorCode?: unknown;
        installerErrorCauseCode?: unknown;
      } | null;
      const reportedStage =
        typeof jobFailure?.installerStage === "string" &&
        jobFailure.installerStage
          ? jobFailure.installerStage
          : undefined;
      const installerStage = reportedStage ?? this.#installerStage;
      const installerErrorCode =
        typeof jobFailure?.installerErrorCode === "string" &&
        jobFailure.installerErrorCode
          ? jobFailure.installerErrorCode
          : undefined;
      const installerErrorCauseCode =
        typeof jobFailure?.installerErrorCauseCode === "string" &&
        jobFailure.installerErrorCauseCode
          ? jobFailure.installerErrorCauseCode
          : undefined;
      if (reportedStage) {
        this.#installerStage = reportedStage;
        const failedStep = STAGES[reportedStage]?.[0];
        if (failedStep) {
          const steps = this.#steps();
          this.#step = steps.includes(failedStep) ? failedStep : "prepare";
        }
      }
      this.#installerErrorCode = installerErrorCode;
      this.#installerErrorCauseCode = installerErrorCauseCode;
      this.#ctx?.log.warn("local_server.install_failed", {
        step: this.#step,
        ...(installerStage ? { stage: installerStage } : {}),
        ...(installerErrorCode ? { error_code: installerErrorCode } : {}),
        ...(installerErrorCauseCode
          ? { error_cause_code: installerErrorCauseCode }
          : {}),
        error: message,
      });
      this.#set(
        "failed",
        message,
        windowsPrivateRefusal(
          (error as { refusal?: unknown } | null)?.refusal ?? error,
        ),
        localServerFailure((error as { code?: unknown } | null)?.code),
        (error as { gpuMemory?: GpuMemoryShortfall } | null)?.gpuMemory,
      );
      throw error;
    } finally {
      if (this.#installAbort === installAbort) this.#installAbort = undefined;
      this.#releaseBusy();
    }
  }

  #advance(
    step: LocalServerStep,
    share: number,
    message: string,
    transfer?: Transfer,
    installerStage?: string,
  ): void {
    const steps = this.#steps();
    share = Math.min(1, Math.max(0, share));
    // Without a download, its stages finish preparing instead.
    if (!steps.includes(step)) {
      step = "prepare";
      share = 0.5 + share / 2;
    }
    // The runtime prepares beside the checkout and both report; neither the
    // step nor the bar moves backwards.
    if (steps.indexOf(step) > steps.indexOf(this.#step)) this.#step = step;
    this.#progress = Math.max(
      this.#progress,
      (steps.indexOf(step) + share) / steps.length,
    );
    this.#transfer = transfer && { ...transfer, label: message };
    this.#installerStage = installerStage;
    this.#set("installing", message);
  }

  // Waits on the "signin" step until the installer finds the runtime signed
  // in, which the person does here or in a terminal; resolves with another
  // runtime when they choose one instead. Nothing shows when it already is.
  async #awaitSignIn(
    installer: InstallerApi,
    signal: AbortSignal,
    setupChoice?: string,
  ): Promise<LocalRuntime | { readonly byok: SetupByokConfig } | undefined> {
    const runtime =
      setupRuntime(setupChoice) ??
      setupRuntime((await this.#runtimeOf(installer, signal)).setupChoice) ??
      "pi";
    this.#signInInstaller = installer;
    this.#switchTo = undefined;
    this.#switchByok = undefined;
    try {
      for (;;) {
        signal.throwIfAborted();
        if (this.#switchByok) return { byok: this.#switchByok };
        if (this.#switchTo) return this.#switchTo;
        let login: RuntimeLogin;
        try {
          login = await installer.runtimeLogin();
        } catch (error) {
          if (signal.aborted || !isTransientRuntimeLoginPollError(error))
            throw error;
          const details = error as { status?: unknown; code?: unknown };
          this.#ctx?.log.warn("local_server.runtime_login_poll_failed", {
            runtime,
            ...(typeof details.status === "number"
              ? { status: details.status }
              : {}),
            ...(typeof details.code === "string" ? { code: details.code } : {}),
            error: error instanceof Error ? error.message : String(error),
          });
          const woken = new Promise<void>((resolve) => {
            this.#signInWake = resolve;
          });
          await Promise.race([
            woken,
            delay(this.#options.signInPollMs ?? SIGN_IN_POLL_MS, undefined, {
              signal,
            }),
          ]);
          continue;
        }
        if (login.state === "ready") {
          if (this.#signIn) {
            this.#ctx?.log.info("local_server.runtime_signed_in", { runtime });
            this.#signIn = { runtime, state: "signed_in" };
            this.#advance("signin", 1, "Signed in");
          }
          return undefined;
        }
        if (!this.#signIn)
          this.#ctx?.log.info("local_server.runtime_sign_in_required", {
            runtime,
          });
        this.#showSignIn(runtime, login);
        const woken = new Promise<void>((resolve) => {
          this.#signInWake = resolve;
        });
        await Promise.race([
          woken,
          delay(this.#options.signInPollMs ?? SIGN_IN_POLL_MS, undefined, {
            signal,
          }),
        ]);
      }
    } finally {
      this.#signInInstaller = undefined;
      this.#signInWake = undefined;
    }
  }

  // Shows the installer's login state on the step.
  #showSignIn(runtime: LocalRuntime, login: RuntimeLogin): void {
    const previous = this.#signIn;
    const state =
      login.state === "idle" || login.state === "ready"
        ? // A failure stays until the person tries again.
          previous?.state === "failed"
          ? "failed"
          : "required"
        : login.state;
    const url = state === "waiting_user" ? login.url : undefined;
    const reason =
      state === "failed"
        ? login.state === "failed"
          ? login.reason
          : previous?.reason
        : undefined;
    this.#signIn = {
      runtime,
      state,
      ...(url ? { url } : {}),
      ...(url && login.deviceCode ? { deviceCode: login.deviceCode } : {}),
      ...(url && login.acceptsCode ? { acceptsCode: true } : {}),
      ...(reason ? { reason } : {}),
      ...(state === "failed"
        ? { message: login.message ?? previous?.message ?? "" }
        : {}),
      ...(url && url === previous?.url && previous.browserFailed
        ? { browserFailed: true }
        : {}),
    };
    // When the daemon captured the browser-open hook, or for device-code and
    // Linux Codex logins where the CLI does not open a browser itself, open
    // the authorization page here so a failure to open is surfaced.
    if (
      url &&
      url !== this.#opened &&
      (this.#signIn.deviceCode ||
        this.#signInMethod === "browser" ||
        login.browserCaptured === true)
    ) {
      this.#opened = url;
      void this.openSignInPage();
    }
    this.#advance("signin", 0, `Sign in to ${RUNTIME_NAMES[runtime]}`);
  }

  #endSignIn(): void {
    this.#signIn = undefined;
    this.#signInInstaller = undefined;
    this.#signInWake = undefined;
    this.#opened = undefined;
    this.#signInMethod = undefined;
  }

  // Whether the window is pointed at this app's own local installation
  // regardless of startup phase (installing, preparing/resuming, or ready),
  // unlike servesWindow(), which also requires readiness and TeamHub proof
  // before posting the owner password.
  async ownsWindow(): Promise<boolean> {
    const serverUrl = this.#ctx?.config.get().serverUrl;
    if (!serverUrl) return false;
    if (this.#origin && sameOrigin(this.#origin, serverUrl)) return true;
    const record = await this.#readRecord();
    return Boolean(record && sameOrigin(record.origin, serverUrl));
  }

  // Whether the window shows the Linger this app installed here and its
  // server still answers as itself; only then can its owner account sign the
  // window in. The services can stop while the app runs, and another program
  // can take their port, so the server is asked every time, at most once per
  // SERVER_CHECK_TTL_MS.
  async servesWindow(): Promise<boolean> {
    const record = await this.#windowRecord();
    if (!record) return false;
    const now = Date.now();
    if (!this.#serverCheck || now - this.#serverCheck.at >= SERVER_CHECK_TTL_MS)
      this.#serverCheck = { at: now, ok: this.#checkServer(record) };
    return this.#serverCheck.ok;
  }

  /**
   * Returns true when this computer has a local Linger installation record
   * (`desktop/local-server.json`). Thin Client installations pointing at a
   * remote server return false so V2 local bundle seeds/updates are skipped.
   */
  async hasLocalInstance(): Promise<boolean> {
    return (await this.#readRecord()) !== undefined;
  }

  /**
   * Returns the active local installation home directory (reflecting a custom
   * setup install location when configured).
   */
  get home(): string {
    return this.#home;
  }

  /**
   * Resolves the active local installation home from `desktop/local-server.json`
   * before module startup so V2 store and cold-start daemon resolution match a
   * custom install location.
   */
  async activeHome(): Promise<string> {
    const record = await this.#readRecord();
    if (record) this.#home = record.home;
    return this.#home;
  }

  /**
   * Returns the bound local service ports from `instance.json` for the active
   * local installation, or `undefined` when no native instance exists yet.
   */
  async localPorts(): Promise<
    | Readonly<
        Record<
          "web" | "teamhub" | "nodeServices" | "document" | "postgres",
          number
        >
      >
    | undefined
  > {
    const record = await this.#readRecord();
    const home = record?.home ?? this.#home;
    const instance = await loadInstance({ name: LOCAL_INSTANCE, home }).catch(
      () => undefined,
    );
    return instance?.source?.ports;
  }

  /**
   * Suspends automatic unreachable-server recovery (`watch`, `load_failed`,
   * `retry`) while a V2 release transition or rollback owns service lifecycle.
   *
   * Aborts any in-flight recovery grace probe/wait and background reconcile,
   * waits for any already-running recovery resume to settle before callers
   * stop services or take a database backup, and returns an idempotent release
   * callback that re-enables recovery once all nested holds are released.
   */
  async suspendRecovery(reason = "release_transition"): Promise<() => void> {
    this.#recoverySuspendCount += 1;
    if (this.#recoverySuspendCount === 1) {
      this.#recoveryGraceAbort?.abort();
      this.#cancelBackgroundReconcile();
      void this.#cancelBackgroundLocalmodelsTool();
      this.#ctx?.log.info("local_server.recovery_suspended", { reason });
    }
    if (this.#recoveryPromise) {
      await this.#recoveryPromise.catch(() => undefined);
      // An already-in-flight resume could finish via fast-ready and spawn a
      // background reconcile or kit staging right before settling; cancel both
      // before yielding.
      this.#cancelBackgroundReconcile();
      void this.#cancelBackgroundLocalmodelsTool();
    }
    // Also wait boundedly for any in-flight startup/retry resume, aborted
    // background reconcile child process, or aborted background localmodels
    // staging task to unwind and release locks before the V2 transition
    // invokes installer commands.
    await this.#waitForInFlightResume(SUSPEND_RESUME_WAIT_MS);
    if (
      this.#activeReconcile ||
      this.#backgroundTool ||
      this.#activeBackgroundTools.size > 0
    ) {
      this.#cancelBackgroundReconcile();
      void this.#cancelBackgroundLocalmodelsTool();
      await this.#waitForInFlightResume(RESUME_ABORT_WAIT_MS);
    }
    let released = false;
    return () => {
      if (released) return;
      released = true;
      if (this.#recoverySuspendCount <= 0) return;
      this.#recoverySuspendCount -= 1;
      if (this.#recoverySuspendCount === 0) {
        this.#ctx?.log.info("local_server.recovery_resumed", { reason });
      }
    };
  }

  /**
   * Fails local service recovery closed when a live non-rollbackSafe V2
   * database restore fails so `#watch`, `load_failed`, and `retry` cannot
   * auto-resume older binaries against the un-restored V2 database, and
   * replaces the updating progress overlay with `showStartFailed(reason)` so
   * Retry re-runs `beforeResume()`.
   */
  blockForManualRecovery(reason: string): void {
    this.#beforeResumeBlocked = true;
    this.#recoveryGraceAbort?.abort();
    this.#cancelBackgroundReconcile();
    void this.#cancelBackgroundLocalmodelsTool();
    this.#set("failed", reason);
    this.#ctx
      ?.get<WindowManagerModule>("WindowManager")
      ?.showStartFailed(reason);
  }

  /**
   * Verifies that the supervised native process for `service` is currently
   * alive and, when `expectedReleaseVersion` is supplied, matches the target
   * V2 release version recorded in its process lease. Prevents a revived
   * older-version process on the same port from satisfying a faulty release's
   * pre-commit health gate.
   */
  async verifyServiceProcess(
    service: "teamhub" | "node-services",
    expectedReleaseVersion?: string,
  ): Promise<boolean> {
    const record = await this.#readRecord();
    const home = record?.home ?? this.#home;
    const instance = await loadInstance({ name: LOCAL_INSTANCE, home }).catch(
      () => undefined,
    );
    if (!instance?.root) return false;
    const state = await inspectNativeProcess(instance.root, service).catch(
      () => undefined,
    );
    if (!state?.running) return false;
    if (expectedReleaseVersion !== undefined) {
      return state.releaseVersion === expectedReleaseVersion;
    }
    return true;
  }

  /**
   * Verifies that the local TeamHub server proves knowledge of this
   * installation's `local-identity.key` via HMAC-SHA256 `/v0/local/identity`.
   */
  async verifyLocalIdentity(): Promise<boolean> {
    const record = await this.#readRecord();
    if (!record) return false;
    const prove =
      this.#options.proveServer ??
      ((server) => proveLocalServer(server, this.#options.fetch));
    try {
      await prove(await this.#serverIdentity(record.home, record.origin));
      return true;
    } catch {
      return false;
    }
  }

  async #runInstallerJsonCommand(
    args: readonly string[],
    label: string,
    signal: AbortSignal,
  ): Promise<{ ok?: boolean; message?: string }> {
    const record = await this.#readRecord();
    if (!record) {
      throw new Error(`Cannot ${label}: no local Linger installation.`);
    }
    if (!existsSync(this.#installerScript())) {
      throw new Error(`Cannot ${label}: bundled installer.js is missing.`);
    }
    const [daemonEnv, proxyEnv, node] = await Promise.all([
      this.#daemonEnv(),
      this.#systemProxyEnv(),
      this.#ensureNode(signal),
    ]);
    const env = {
      ...daemonEnv,
      ...proxyEnv,
      LINGER_HOME: record.home,
    };
    return new Promise<{ ok?: boolean; message?: string }>(
      (resolve, reject) => {
        const child = spawn(
          node,
          [
            ...linuxNodeFdHygieneArgs(this.#options.platform),
            this.#installerScript(),
            "--home",
            record.home,
            "--instance",
            LOCAL_INSTANCE,
            ...args,
          ],
          {
            stdio: ["ignore", "pipe", "pipe"],
            windowsHide: true,
            env,
            signal,
          },
        );
        let stdout = "";
        let stderr = "";
        let settled = false;
        const finish = (code: number | null) => {
          if (settled) return;
          settled = true;
          const lastLine = stdout.trim().split("\n").at(-1) ?? "";
          try {
            const parsed = JSON.parse(lastLine) as {
              ok?: boolean;
              message?: string;
            };
            if (code === 0 && parsed.ok) {
              resolve(parsed);
            } else {
              reject(
                new Error(
                  parsed.message ||
                    stderr.trim().slice(-500) ||
                    `installer ${args[0] ?? label} exited with code ${code}`,
                ),
              );
            }
          } catch {
            reject(
              new Error(
                stderr.trim().slice(-500) ||
                  `installer ${args[0] ?? label} exited with code ${code}`,
              ),
            );
          }
        };
        child.stdout.on("data", (chunk: Buffer) => {
          stdout += chunk.toString("utf8");
        });
        child.stderr.on("data", (chunk: Buffer) => {
          stderr = (stderr + chunk.toString("utf8")).slice(-8_192);
        });
        child.once("error", (error) => {
          if (settled) return;
          settled = true;
          reject(error);
        });
        child.once("close", (code) => finish(code));
      },
    );
  }

  /**
   * Delegates a V2 service release switch (`teamhub`, `node-services`, and/or
   * `web`) to the bundled `installer.js --instance desktop --switch-release <appVersion>`
   * so `installer.js` remains the single lifecycle & PID owner while keeping
   * PostgreSQL and LiveKit running.
   */
  async switchRelease(
    appVersion: string,
    optionsOrSignal:
      | AbortSignal
      | {
          readonly services?: readonly ("teamhub" | "node-services" | "web")[];
          readonly signal?: AbortSignal;
        } = this.#abort.signal,
  ): Promise<void> {
    const signal =
      optionsOrSignal instanceof AbortSignal
        ? optionsOrSignal
        : (optionsOrSignal.signal ?? this.#abort.signal);
    const services =
      optionsOrSignal instanceof AbortSignal
        ? undefined
        : optionsOrSignal.services;
    const outcome = await this.#runInstallerJsonCommand(
      [
        "--switch-release",
        appVersion,
        ...(services && services.length > 0
          ? ["--services", services.join(",")]
          : []),
      ],
      "switch release",
      signal,
    );
    this.#ctx?.log.info("local_server.release_switched", {
      appVersion,
      ok: Boolean(outcome.ok),
    });
  }

  /**
   * Restores selected local services (`teamhub`, `node-services`, and/or `web`)
   * back to the Shell's baseline runtime (`--switch-release baseline`) when the
   * first V2 upgrade fails before any previous V2 release existed.
   */
  async restoreBaselineRelease(
    optionsOrSignal:
      | AbortSignal
      | {
          readonly services?: readonly ("teamhub" | "node-services" | "web")[];
          readonly signal?: AbortSignal;
        } = this.#abort.signal,
  ): Promise<void> {
    return this.switchRelease("baseline", optionsOrSignal);
  }

  /**
   * Stops selected local application services (`teamhub`, `node-services`,
   * and/or `web`) via `installer.js --stop-services` while keeping PostgreSQL
   * and LiveKit running. Used before `pg_dump` and `pg_restore` during
   * non-rollbackSafe V2 backend upgrades.
   */
  async stopServices(
    services: readonly ("teamhub" | "node-services" | "web")[],
    signal: AbortSignal = this.#abort.signal,
  ): Promise<void> {
    if (services.length === 0) return;
    const outcome = await this.#runInstallerJsonCommand(
      ["--stop-services", services.join(",")],
      "stop services",
      signal,
    );
    this.#ctx?.log.info("local_server.services_stopped", {
      services,
      ok: Boolean(outcome.ok),
    });
  }

  /**
   * Starts only the local instance's private PostgreSQL cluster via
   * `installer.js --start-database` without starting TeamHub, node-services,
   * web, or LiveKit. Used during post-reboot V2 pre-commit crash recovery so
   * `restoreDatabase` can reach PostgreSQL before any application services boot.
   */
  async startDatabase(signal: AbortSignal = this.#abort.signal): Promise<void> {
    const outcome = await this.#runInstallerJsonCommand(
      ["--start-database"],
      "start database",
      signal,
    );
    this.#ctx?.log.info("local_server.database_started", {
      ok: Boolean(outcome.ok),
    });
  }

  // The owner account the installer created, read from its private file on
  // every call so the password is never kept in memory.
  async account(): Promise<LocalAccount> {
    const record = await this.#readRecord();
    if (!record) throw new Error("Linger is not installed on this computer.");
    return readLocalAccount(
      path.join(record.home, "instances", LOCAL_INSTANCE),
    );
  }

  // Signs the window in to the installed Linger with its owner account.
  // Prefers passwordless local identity sign-in (POST /v0/local/session) and
  // falls back to local-account.json on 404 for older TeamHub builds.
  async signInWithAccount(): Promise<void> {
    const record = await this.#windowRecord();
    if (!record)
      throw new Error(
        "This window is not showing the Linger on this computer.",
      );
    if (this.#options.signInLocal) {
      try {
        const signedIn = await this.#options.signInLocal(
          await this.#serverIdentity(record.home, record.origin),
        );
        if (signedIn?.email) {
          await writeLocalLoginEmail(
            { root: path.join(record.home, "instances", LOCAL_INSTANCE) },
            signedIn.email,
          ).catch(() => undefined);
        }
        return;
      } catch (error) {
        if (error instanceof LocalServerUnverifiedError) {
          this.#ctx?.log.warn("local_server.identity_unverified", {
            reason: error.reason,
          });
          this.#serverCheck = undefined;
          throw new Error(signInFailure(error, "local-identity"), {
            cause: error,
          });
        }
        if (!(error instanceof SignInRejectedError && error.status === 404)) {
          throw new Error(signInFailure(error, "local-identity"), {
            cause: error,
          });
        }
      }
    }
    const account = await this.account();
    try {
      await this.#signInAs(
        record.home,
        record.origin,
        account.email,
        account.password,
      );
    } catch (error) {
      throw new Error(signInFailure(error), { cause: error });
    }
  }

  // Changes the owner's password from the ready screen: TeamHub takes it
  // first (checking the current one from local-account.json), then the file
  // does, so the desktop keeps signing in; the window signs in again since
  // TeamHub ended its session. Neither password is kept or logged.
  async changePassword(next: string): Promise<void> {
    const record = await this.#windowRecord();
    if (!record)
      throw new Error(
        "This window is not showing the Linger on this computer.",
      );
    const account = await this.account();
    try {
      await changeOwnerPassword(
        await this.#serverIdentity(record.home, record.origin),
        account.email,
        account.password,
        next,
        this.#options.fetch,
      );
    } catch (error) {
      this.#ctx?.log.warn("local_server.password_change_failed", {
        ...(error instanceof PasswordChangeError
          ? { status: error.status }
          : error instanceof SignInRejectedError
            ? { status: error.status, step: "sign_in" }
            : { reason: unverifiedReason(error) }),
      });
      if (error instanceof PasswordChangeError) throw error;
      throw new Error(signInFailure(error), { cause: error });
    }
    await writeLocalLoginPassword(
      { root: path.join(record.home, "instances", LOCAL_INSTANCE) },
      next,
    );
    this.#ctx?.log.info("local_server.password_changed");
    try {
      await this.#signInAs(record.home, record.origin, account.email, next);
    } catch (error) {
      throw new Error(
        `The password was changed, but signing in again failed: ${signInFailure(error)}`,
        { cause: error },
      );
    }
  }

  // Refreshes local-account.json with the owner email verified directly from
  // this installation's TeamHub server (never trusts an email from the page).
  async syncAccountEmail(): Promise<void> {
    const record = await this.#windowRecord();
    if (!record) return;
    const email = await fetchLocalOwnerEmail(
      await this.#serverIdentity(record.home, record.origin),
      this.#options.fetch,
    );
    if (!email) return;
    await writeLocalLoginEmail(
      { root: path.join(record.home, "instances", LOCAL_INSTANCE) },
      email,
    );
    this.#ctx?.log.info("local_server.account_email_synced");
  }

  // Updates local-account.json after a password change in Web settings, only
  // once the installed TeamHub server verifies the new password.
  async syncAccountPassword(password: string): Promise<void> {
    const record = await this.#windowRecord();
    if (!record) return;
    const instance = {
      root: path.join(record.home, "instances", LOCAL_INSTANCE),
    };
    const account = await readLocalLogin(instance);
    const server = await this.#serverIdentity(record.home, record.origin);
    await verifyLocalPassword(
      server,
      account.email,
      password,
      this.#options.fetch,
    );
    await writeLocalLoginPassword(instance, password);
    this.#ctx?.log.info("local_server.account_password_synced");
  }

  // The installation the window shows while its services run.
  async #windowRecord(): Promise<LocalRecord | undefined> {
    if (this.#phase !== "ready") return undefined;
    const record = await this.#readRecord();
    const serverUrl = this.#ctx?.config.get().serverUrl;
    return record && serverUrl && sameOrigin(record.origin, serverUrl)
      ? record
      : undefined;
  }

  async #serverIdentity(
    home: string,
    origin: string,
  ): Promise<LocalServerIdentity> {
    try {
      if (this.#options.serverIdentity)
        return await this.#options.serverIdentity(home, origin);
      const identity = await readLocalIdentity({
        root: path.join(home, "instances", LOCAL_INSTANCE),
      });
      return { origin, ...identity };
    } catch (error) {
      throw new LocalServerUnverifiedError("no identity", { cause: error });
    }
  }

  async #checkServer(record: LocalRecord): Promise<boolean> {
    const prove =
      this.#options.proveServer ??
      ((server) => proveLocalServer(server, this.#options.fetch));
    let ok = true;
    let reason: string | undefined;
    try {
      await prove(await this.#serverIdentity(record.home, record.origin));
    } catch (error) {
      ok = false;
      reason = unverifiedReason(error);
    }
    // Only changes are logged, so the periodic checks stay out of the log.
    if (ok !== this.#serverOk)
      this.#ctx?.log[ok ? "info" : "warn"]("local_server.identity", {
        ok,
        ...(reason ? { reason } : {}),
      });
    this.#serverOk = ok;
    return ok;
  }

  async #signInAs(
    home: string,
    origin: string,
    email: string,
    password: string,
  ): Promise<void> {
    try {
      await this.#options.signIn(
        await this.#serverIdentity(home, origin),
        email,
        password,
      );
    } catch (error) {
      if (error instanceof LocalServerUnverifiedError) {
        this.#ctx?.log.warn("local_server.identity_unverified", {
          reason: error.reason,
        });
        // The next question about the account asks the server again.
        this.#serverCheck = undefined;
      }
      throw error;
    }
  }

  // Starts the runtime's own login (the installer runs it), or hands it the
  // code the vendor's page showed. device starts Codex's device-code login,
  // for a browser on another device. On Linux, Codex's browser login opens
  // its page from here rather than from the CLI, so a failure to open shows.
  async startSignIn(code?: string, device = false): Promise<void> {
    const installer = this.#signInInstaller;
    const runtime = this.#signIn?.runtime;
    if (!installer || !runtime) return;
    if (code === undefined)
      this.#signInMethod =
        runtime !== "codex"
          ? undefined
          : device
            ? "device"
            : (this.#options.platform ?? process.platform) === "linux"
              ? "browser"
              : undefined;
    this.#signIn = { runtime, state: "starting" };
    this.#ctx?.bus.emit("local-server.changed");
    const login = await installer
      .runtimeLogin(
        true,
        code,
        code === undefined ? this.#signInMethod : undefined,
      )
      .catch((error: unknown) => ({
        state: "failed" as const,
        message: error instanceof Error ? error.message : String(error),
      }));
    if (this.#signInInstaller !== installer) return;
    if (login.state === "ready") this.#signInWake?.();
    else this.#showSignIn(runtime, login);
  }

  // Stops the runtime's login the person started; they can start it again.
  async cancelSignIn(): Promise<void> {
    const installer = this.#signInInstaller;
    const runtime = this.#signIn?.runtime;
    if (!installer || !runtime) return;
    await installer.cancelRuntimeLogin();
    if (this.#signInInstaller !== installer) return;
    this.#signIn = { runtime, state: "required" };
    this.#opened = undefined;
    this.#signInMethod = undefined;
    this.#ctx?.bus.emit("local-server.changed");
  }

  // Leaves the sign-in for another AI runtime; the installation reruns for
  // it.
  switchRuntime(runtime: LocalRuntime): void {
    if (!this.#signInInstaller || runtime === this.#signIn?.runtime) return;
    this.#switchTo = runtime;
    this.#signInWake?.();
  }

  switchToByok(byok: SetupByokConfig): void {
    if (!this.#signInInstaller) return;
    this.#switchByok = byok;
    this.#signInWake?.();
  }

  // Opens the sign-in page in the default browser. When none opens, the
  // step says so and the page offers the link to copy; the link itself is
  // never logged, since it carries the login's state.
  async openSignInPage(): Promise<void> {
    const url = this.#signIn?.url;
    const open = this.#options.openExternal;
    if (!url || !open) return;
    try {
      if (new URL(url).protocol !== "https:") return;
    } catch {
      return;
    }
    let failed = false;
    try {
      await open(url);
    } catch (error) {
      failed = true;
      this.#ctx?.log.warn("local_server.sign_in_browser_failed", {
        error: error instanceof Error ? error.message : String(error),
      });
    }
    const signIn = this.#signIn;
    if (signIn?.url !== url || !!signIn.browserFailed === failed) return;
    const { browserFailed: _, ...rest } = signIn;
    this.#signIn = failed ? { ...rest, browserFailed: true } : rest;
    this.#ctx?.bus.emit("local-server.changed");
  }

  // Whether the source package comes over the network; a bundled one and a
  // developer's checkout are already here.
  #downloadsSource(): boolean {
    const archive = this.#options.sourceArchive;
    return !this.#options.checkout && !!archive && "url" in archive;
  }

  // The steps the setup page shows: downloading only when the source comes
  // over the network.
  #steps(): readonly LocalServerStep[] {
    return LOCAL_STEPS.filter(
      (step) =>
        (step !== "download" || this.#downloadsSource()) &&
        (step !== "signin" || this.#signIn !== undefined),
    );
  }

  // The runtime the installation set up. On Windows the installer's lookup
  // can run for minutes with nothing to report, so after a while the page
  // says what it waits on.
  async #runtimeOf(
    installer: InstallerApi,
    signal: AbortSignal,
  ): Promise<InstanceRuntime> {
    const slow = setTimeout(() => {
      this.#waiting = "runtime";
      this.#ctx?.bus.emit("local-server.changed");
    }, RUNTIME_LOOKUP_HINT_MS);
    try {
      return await installer.runtime(signal);
    } finally {
      clearTimeout(slow);
      this.#waiting = undefined;
    }
  }

  // A refusal or a failure reason stays only with the failure it caused.
  #set(
    phase: LocalServerPhase,
    message: string,
    refusal?: WindowsPrivateRefusal,
    failure?: LocalServerFailure,
    gpuMemory?: GpuMemoryShortfall,
  ): void {
    // A failure stays on the step it happened in.
    if (phase !== "installing" && phase !== "ready" && phase !== "failed") {
      this.#progress = 0;
      this.#step = "prepare";
    }
    if (phase !== "installing" && phase !== "failed") {
      this.#installerStage = undefined;
    }
    if (phase !== "failed") {
      this.#installerErrorCode = undefined;
      this.#installerErrorCauseCode = undefined;
    }
    if (phase === "ready") this.#progress = 1;
    if (phase !== "installing") this.#transfer = undefined;
    this.#phase = phase;
    this.#message = message;
    this.#refusal = phase === "failed" ? refusal : undefined;
    this.#failure = phase === "failed" ? failure : undefined;
    this.#gpuMemory =
      phase === "failed" && failure === "local_model_gpu_memory"
        ? gpuMemory
        : undefined;
    if (phase !== "ready") this.#localModelsDegraded = undefined;
    this.#ctx?.bus.emit("local-server.changed");
  }

  #freeBytes(): number {
    return this.#options.freeBytes ?? LOCATION_FREE_BYTES;
  }

  #macos(): string | undefined {
    if ((this.#options.platform ?? process.platform) !== "darwin")
      return undefined;
    return this.#options.macosVersion?.();
  }

  #target(): string {
    return `${this.#options.platform ?? process.platform}-${this.#options.arch ?? process.arch}`;
  }

  // An install from before the rename keeps legacy names in its instance
  // records; the bundled installer converts them once, before the services
  // start. Returns why this computer's instance in `home` stayed
  // unconverted, for the person to see; other instances it left behind are
  // only logged.
  async #migrateLegacyHome(
    ctx: ModuleContext,
    home: string,
  ): Promise<string | undefined> {
    if (
      !(await legacyMigrationPending(home)) ||
      !existsSync(this.#installerScript())
    )
      return undefined;
    const daemonEnv = await this.#daemonEnv();
    const outcome = await new Promise<LegacyMigrationRun>((resolve) => {
      const child = spawn(
        process.execPath,
        [
          ...linuxNodeFdHygieneArgs(this.#options.platform),
          this.#installerScript(),
          "--home",
          home,
          "--migrate",
        ],
        {
          stdio: ["ignore", "pipe", "pipe"],
          windowsHide: true,
          env: {
            ...daemonEnv,
            ELECTRON_RUN_AS_NODE: "1",
            LINGER_HOME: home,
          },
        },
      );
      let output = "";
      let error = "";
      child.stdout.on("data", (chunk: Buffer) => {
        output = (output + chunk.toString("utf8")).slice(-20_000);
      });
      child.stderr.on("data", (chunk: Buffer) => {
        error = (error + chunk.toString("utf8")).slice(-2000);
      });
      child.once("error", (failure) =>
        resolve({ code: null, output, error: failure.message }),
      );
      child.once("close", (code) => resolve({ code, output, error }));
    });
    const { failure, skipped } = legacyMigrationResult(outcome, LOCAL_INSTANCE);
    for (const entry of skipped)
      ctx.log.warn("local_server.legacy_instance_skipped", {
        home,
        instance: entry.instance,
        reason: entry.reason,
      });
    if (failure) {
      ctx.log.warn("local_server.home_migration_failed", {
        home,
        error: failure,
      });
      return failure;
    }
    ctx.log.info("local_server.home_migrated", { home });
    return undefined;
  }

  #installerScript(): string {
    return path.join(this.#options.installerDirectory, "installer.js");
  }

  // The desktop's own files in the default home.
  #desktopDirectory(...parts: string[]): string {
    return path.join(this.#options.home, "desktop", ...parts);
  }

  // Checking this computer and installing may both need Node at once.
  #ensureNode(signal: AbortSignal): Promise<string> {
    // The pinned Node.js and the native services do not start on an older
    // macOS; say so instead of running the installer.
    const macos = this.#macos();
    if (macos && !atLeast(macos, MIN_MACOS))
      return Promise.reject(
        new Error(
          `Linger needs macOS ${MIN_MACOS} or later. This Mac runs macOS ${macos}. Update macOS in System Settings > General > Software Update, then try again.`,
        ),
      );
    this.#node ??= this.#fetchNode(signal).catch((error: unknown) => {
      this.#node = undefined;
      throw error;
    });
    return this.#node;
  }

  async #fetchNode(signal: AbortSignal): Promise<string> {
    const release = NODE_RUNTIME_RELEASES[this.#target()];
    if (!release) throw new Error("No Node.js build for this computer");
    const directory = this.#desktopDirectory(
      "node",
      `v${NODE_RUNTIME_VERSION}`,
    );
    const isWindows = (this.#options.platform ?? process.platform) === "win32";
    // Windows builds are zips with node.exe at the top.
    const binary = isWindows
      ? path.join(directory, "node.exe")
      : path.join(directory, "bin", "node");
    if (existsSync(binary)) return binary;
    // A build that bundles the services also pins this same Node.js: shared
    // with the Computer tools under resources/runtime/bin/, or a legacy
    // archive / folder copy inside runtime-<target>/.
    const bundle = await this.#bundledRuntime();
    const bundled = bundle?.node;
    const sharedNode = this.#sharedNodeSpec(
      bundle,
      isWindows,
      NODE_RUNTIME_VERSION,
    );
    if (sharedNode) {
      const source = this.#sharedBundledNodePath(isWindows);
      if (source) {
        try {
          await this.#copySharedNode(
            source,
            directory,
            path.relative(directory, binary),
            sharedNode.sha256,
            isWindows,
            signal,
          );
          return binary;
        } catch (error) {
          if (signal.aborted) throw error;
          this.#ctx?.log.warn("local_server.shared_node_failed", {
            error: error instanceof Error ? error.message : String(error),
          });
        }
      } else {
        this.#ctx?.log.warn("local_server.shared_node_missing", {
          target: this.#target(),
        });
      }
    }
    if (
      bundle?.layout === "directory" &&
      bundled?.version === NODE_RUNTIME_VERSION &&
      typeof bundled.file === "string"
    ) {
      await this.#copyBundled(
        this.#bundledRuntimeFile(path.dirname(path.dirname(bundled.file))),
        directory,
        { file: path.relative(directory, binary), sha256: bundled.sha256 },
        signal,
      );
      return binary;
    }
    if (
      typeof bundled?.file === "string" &&
      bundled.file === release.archive &&
      bundled.sha256 === release.sha256
    ) {
      await this.#extract(
        {
          file: this.#bundledRuntimeFile(bundled.file),
          sha256: bundled.sha256,
        },
        directory,
        path.relative(directory, binary),
        signal,
      );
      return binary;
    }
    const [url, ...mirrors] = nodeRuntimeDownloadUrls(release.archive);
    await this.#unpack(
      {
        url: url!,
        mirrors,
        sha256: release.sha256,
        maxBytes: 256 * MiB,
      },
      directory,
      path.relative(directory, binary),
      this.#desktopDirectory("downloads"),
      signal,
    );
    return binary;
  }

  #sharedNodeSpec(
    bundle: BundledRuntime | undefined,
    isWindows: boolean,
    expectedVersion?: string,
  ): { version: string; sha256: string } | undefined {
    const bundled = bundle?.node;
    const expectedSharedBinary = isWindows
      ? "runtime/bin/node.exe"
      : "runtime/bin/node";
    if (
      bundle?.target !== this.#target() ||
      bundled?.shared !== true ||
      typeof bundled.version !== "string" ||
      !/^[0-9]+(?:\.[0-9]+){1,2}(?:-[0-9A-Za-z.-]+)?$/.test(bundled.version) ||
      (expectedVersion !== undefined && bundled.version !== expectedVersion) ||
      (bundled.binary !== undefined &&
        bundled.binary !== expectedSharedBinary) ||
      typeof bundled.sha256 !== "string" ||
      bundled.sha256.length === 0
    )
      return undefined;
    return { version: bundled.version, sha256: bundled.sha256 };
  }

  #sharedBundledNodePath(
    isWindows: boolean,
    installerDirectory?: string,
  ): string | undefined {
    const candidate =
      installerDirectory !== undefined
        ? path.resolve(
            installerDirectory,
            "../../..",
            "runtime",
            "bin",
            isWindows ? "node.exe" : "node",
          )
        : (this.#options.bundledNodePath ??
          path.resolve(
            this.#options.installerDirectory,
            "../../..",
            "runtime",
            "bin",
            isWindows ? "node.exe" : "node",
          ));
    return existsSync(candidate) ? candidate : undefined;
  }

  // Copies the single shared Node.js binary from the app bundle into the
  // user's home so running services never lock the app install directory on
  // Windows, verifies its digest after copying, and publishes atomically.
  async #copySharedNode(
    source: string,
    directory: string,
    relativeBinary: string,
    sha256: string,
    isWindows: boolean,
    signal: AbortSignal,
  ): Promise<boolean> {
    if (existsSync(path.join(directory, relativeBinary))) return false;
    let copiedAny = false;
    await this.#stageDirectory(directory, signal, async () => {
      if (existsSync(path.join(directory, relativeBinary))) return;
      const copied = `${directory}.partial`;
      const target = path.join(copied, relativeBinary);
      try {
        await removeRetrying(copied);
        await mkdir(path.dirname(target), { recursive: true });
        await copyFile(source, target, fsConstants.COPYFILE_FICLONE);
        const hash = createHash("sha256");
        for await (const chunk of createReadStream(target, { signal }))
          hash.update(chunk as Buffer);
        if (hash.digest("hex") !== sha256)
          throw new Error(`The bundled ${relativeBinary} is damaged`);
        if (!isWindows) await chmod(target, 0o755);
        await this.#unquarantine(copied, signal, [target, source]);
        await this.#publish(copied, directory, relativeBinary, signal);
        copiedAny = true;
      } finally {
        await removeRetrying(copied);
      }
    });
    return copiedAny;
  }

  // The source package, unpacked once into the installation folder; or the
  // developer's checkout.
  async #ensureSource(
    home: string,
    signal: AbortSignal,
    options: StageSourceOptions = {},
  ): Promise<string> {
    if (this.#options.checkout) {
      const repo = await realpath(this.#options.checkout);
      if (!(await isFile(path.join(repo, "scripts/source-native.mjs"))))
        throw new Error(
          "LINGER_CHECKOUT is not a Linger checkout (scripts/source-native.mjs is missing)",
        );
      return repo;
    }
    const archive = this.#options.sourceArchive;
    if (!archive) throw new Error("This build has no source package");
    const effectiveOptions: StageSourceOptions = options.silent
      ? {
          ...options,
          timingExtra: options.timingExtra ?? { prestage: true },
        }
      : options;
    if ("file" in archive)
      return this.#stageSourceFromInstaller(
        home,
        archive,
        signal,
        effectiveOptions,
      );
    const reportProgress =
      (effectiveOptions.reportProgress ?? true) && !effectiveOptions.silent;
    return this.#stageSource(
      home,
      archive.sha256,
      signal,
      effectiveOptions,
      (directory) =>
        this.#unpack(
          { ...archive, maxBytes: 1024 * MiB },
          directory,
          SOURCE_MARKER,
          path.join(home, "desktop", "downloads"),
          signal,
          reportProgress
            ? (bytes) =>
                this.#advance(
                  "download",
                  (bytes.completed / bytes.total) * 0.05,
                  "Downloading Linger…",
                  { ...bytes, subject: "source" },
                )
            : undefined,
        ),
    );
  }

  async #stageSourceFromInstaller(
    home: string,
    archive: { file: string; sha256: string },
    signal: AbortSignal,
    options: StageSourceOptions = {},
  ): Promise<string> {
    const installerDirectory =
      options.installerDirectory ?? this.#options.installerDirectory;
    return this.#stageSource(
      home,
      archive.sha256,
      signal,
      options,
      (directory) =>
        this.#extract(
          archive,
          directory,
          SOURCE_MARKER,
          signal,
          installerDirectory,
        ),
    );
  }

  async #stageSource(
    home: string,
    sha256: string,
    signal: AbortSignal,
    options: StageSourceOptions,
    unpack: (directory: string) => Promise<void>,
  ): Promise<string> {
    const directory = path.join(home, "desktop", "source", sha256.slice(0, 16));
    await this.#stageDirectory(directory, signal, async () => {
      const hasMarker = await isFile(path.join(directory, SOURCE_MARKER));
      const valid =
        hasMarker &&
        (await validateSourceRepository(directory).then(
          () => true,
          () => false,
        ));
      if (!valid) {
        if (hasMarker)
          this.#ctx?.log.warn("local_server.source_damaged", {
            source: path.basename(directory),
          });
        if (hasMarker || existsSync(directory)) await removeRetrying(directory);
        await unpack(directory);
        signal.throwIfAborted();
        if (!(await isFile(path.join(directory, SOURCE_MARKER))))
          throw new Error("The source package is not a Linger source tree");
      }
      await this.#ensureSourceAssets(directory, sha256, signal, options);
    });
    return directory;
  }

  // Deduplicates concurrent staging into the same versioned source directory
  // so background pre-staging and launch/resume wait rather than collide on
  // `<directory>.partial`.
  async #stageDirectory(
    directory: string,
    signal: AbortSignal,
    work: () => Promise<void>,
  ): Promise<void> {
    const key = path.resolve(directory);
    for (;;) {
      signal.throwIfAborted();
      const existing = this.#stagingSources.get(key);
      if (existing) {
        try {
          await raceAbort(existing, signal);
          return;
        } catch (error) {
          if (signal.aborted) throw error;
          if (this.#abortedStaging.has(existing)) continue;
          throw error;
        }
      }
      const task: Promise<void> = Promise.resolve()
        .then(async () => {
          await raceAbort(
            this.#pruning.catch(() => undefined),
            signal,
          );
          await work();
        })
        .catch((error: unknown) => {
          if (signal.aborted) this.#abortedStaging.add(task);
          throw error;
        })
        .finally(() => {
          if (this.#stagingSources.get(key) === task)
            this.#stagingSources.delete(key);
        });
      this.#stagingSources.set(key, task);
      return await task;
    }
  }

  async #ensureSourceAssets(
    directory: string,
    sha256: string,
    signal: AbortSignal,
    options: StageSourceOptions,
  ): Promise<void> {
    const installerDirectory =
      options.installerDirectory ?? this.#options.installerDirectory;
    const logTimings = options.reportProgress ?? true;
    const timingExtra = options.timingExtra;
    const runBinaries = () =>
      this.#ensureTeamhubBinaries(
        directory,
        sha256,
        signal,
        installerDirectory,
      );
    const runRuntime = () =>
      this.#ensureNativeRuntime(directory, sha256, signal, options);
    const results = await Promise.allSettled([
      logTimings
        ? this.#timed("teamhub_binaries", runBinaries, timingExtra)
        : runBinaries(),
      logTimings
        ? this.#timed("native_runtime", runRuntime, timingExtra)
        : runRuntime(),
    ]);
    const rejected = results.find((result) => result.status === "rejected");
    if (rejected) throw rejected.reason;
  }

  // The manifest of the services and Node.js this build bundles for this
  // computer (scripts/build-native-runtime.mjs), or undefined without them.
  async #bundledRuntime(
    installerDirectory = this.#options.installerDirectory,
  ): Promise<BundledRuntime | undefined> {
    try {
      return JSON.parse(
        await readFile(
          this.#bundledRuntimeFile("manifest.json", installerDirectory),
          "utf8",
        ),
      ) as BundledRuntime;
    } catch {
      return undefined;
    }
  }

  #bundledRuntimeFile(
    file: string,
    installerDirectory = this.#options.installerDirectory,
  ): string {
    return path.join(
      installerDirectory,
      "native",
      `runtime-${this.#target()}`,
      file,
    );
  }

  // Unpacks the services this build compiled from its source package into
  // the source, so Native installs no packages and needs no network. Release
  // packages ship a minimal source skeleton and fail fast if the host cannot
  // run these prebuilt binaries (for example Linux glibc < MIN_GLIBC), while
  // full development checkouts can still fall back to installing from source.
  async #ensureNativeRuntime(
    repo: string,
    sha256: string,
    signal: AbortSignal,
    options: StageSourceOptions = {},
  ): Promise<void> {
    signal.throwIfAborted();
    const installerDirectory =
      options.installerDirectory ?? this.#options.installerDirectory;
    const reportProgress = (options.reportProgress ?? true) && !options.silent;
    const logTimings = options.reportProgress ?? true;
    const timingExtra = options.timingExtra;
    const bundle = await this.#bundledRuntime(installerDirectory);
    if (!bundle) return;
    const target = this.#target();
    const directory = path.join(repo, NATIVE_RUNTIME_DIRECTORY);
    const glibc = this.#glibcVersion();
    if (glibc && !atLeast(glibc, MIN_GLIBC)) {
      // Its native packages, like the PostgreSQL build, need glibc >= MIN_GLIBC.
      // Fail fast on minimal release source skeletons that cannot compile from
      // source; full development checkouts can still fall back to source install.
      this.#ctx?.log.warn("local_server.native_runtime_skipped", {
        glibc,
        required: MIN_GLIBC,
      });
      if (!(await canBuildNativeServicesFromSource(repo))) {
        throw new Error(
          `Linger requires Linux with glibc ${MIN_GLIBC} or later (detected ${glibc}) because this release uses prebuilt offline services.`,
        );
      }
      return;
    }
    let replacing = false;
    try {
      if (bundle.target !== target || bundle.sourceArchiveSha256 !== sha256)
        throw new Error("The bundled services are for another source package");
      const current = await readNativeRuntime(directory).catch(() => undefined);
      if (
        current?.target === target &&
        current.sourceArchiveSha256 === sha256 &&
        (await nativeRuntimeVerified(directory))
      )
        return;
      signal.throwIfAborted();
      if (reportProgress)
        this.#advance("download", 0.05, "Unpacking Linger services…");
      replacing = true;
      await removeRetrying(directory);
      if (bundle.layout === "directory")
        await this.#copyBundled(
          this.#bundledRuntimeFile(
            path.dirname(bundle.directory!.file),
            installerDirectory,
          ),
          directory,
          {
            file: path.basename(bundle.directory!.file),
            sha256: bundle.directory!.sha256,
          },
          signal,
          installerDirectory,
          logTimings
            ? { prefix: "native_runtime", extra: timingExtra }
            : undefined,
        );
      else {
        const file = this.#bundledRuntimeFile(
          bundle.archive!.file,
          installerDirectory,
        );
        if (file.endsWith(".zst")) {
          // Unpack in place: renaming a folder of fresh files on Windows
          // waits up to ~30 s for scanners, and a stage adds no safety since
          // a failure removes the directory and the verified mark is written
          // last, so a partial tree is never treated as verified.
          await this.#unpackInto(file, directory, signal, {
            verifySha256: bundle.archive!.sha256,
            ...(bundle.archive!.bytes !== undefined
              ? { verifyBytes: bundle.archive!.bytes }
              : {}),
          });
        } else {
          await this.#checkArchive(file, bundle.archive!.sha256, signal);
          signal.throwIfAborted();
          await this.#unpackInto(file, directory, signal);
        }
      }
      signal.throwIfAborted();
      // The record written last marks it complete, and the installer then
      // need not hash every file.
      if (logTimings)
        await this.#timed(
          "native_runtime_mark_verified",
          () => markNativeRuntimeVerified(directory),
          timingExtra,
        );
      else await markNativeRuntimeVerified(directory);
      this.#ctx?.log.info("local_server.native_runtime", { target });
    } catch (error) {
      if (replacing || !signal.aborted)
        await removeRetrying(directory).catch(() => undefined);
      if (signal.aborted) throw error;
      const detail = error instanceof Error ? error.message : String(error);
      this.#ctx?.log.warn("local_server.native_runtime_failed", {
        error: detail,
      });
      if (!(await canBuildNativeServicesFromSource(repo))) {
        throw new Error(
          `The bundled offline Linger services could not be unpacked or verified (${detail}). Reinstall Linger to restore them.`,
          { cause: error },
        );
      }
    }
  }

  // The glibc this Linux computer runs, or undefined elsewhere.
  #glibcVersion(): string | undefined {
    if ((this.#options.platform ?? process.platform) !== "linux") return;
    if (this.#options.glibcVersion) return this.#options.glibcVersion;
    const report = process.report.getReport() as
      | { header?: { glibcVersionRuntime?: string } }
      | undefined;
    return report?.header?.glibcVersionRuntime;
  }

  // Copies a folder the app bundles unpacked (macOS) to `directory`, which
  // appears only once complete; `check` is a file in it with its sha256.
  // Files copied out of a downloaded app keep its quarantine, and macOS would
  // refuse to run the binaries among them.
  async #copyBundled(
    from: string,
    directory: string,
    check: { file: string; sha256: string },
    signal: AbortSignal,
    installerDirectory = this.#options.installerDirectory,
    timing?: { prefix: string; extra?: Record<string, unknown> },
  ): Promise<void> {
    if (existsSync(path.join(directory, check.file))) return;
    const timed = <T>(name: string, fn: () => Promise<T>): Promise<T> =>
      timing ? this.#timed(`${timing.prefix}_${name}`, fn, timing.extra) : fn();
    const copied = `${directory}.partial`;
    try {
      signal.throwIfAborted();
      await removeRetrying(copied);
      await mkdir(path.dirname(copied), { recursive: true });
      // A clone on APFS: no extra space and faster with system cp on macOS.
      await timed("cp", async () => {
        if (process.platform === "darwin") {
          try {
            await run(
              "/bin/cp",
              ["-Rpc", from, copied],
              path.dirname(copied),
              signal,
            );
            return;
          } catch (error) {
            if (signal.aborted) throw error;
            await removeRetrying(copied);
          }
        }
        await cp(from, copied, {
          recursive: true,
          mode: fsConstants.COPYFILE_FICLONE,
        });
      });
      signal.throwIfAborted();
      await timed("verify", async () => {
        const hash = createHash("sha256");
        for await (const chunk of createReadStream(
          path.join(copied, check.file),
          { signal },
        ))
          hash.update(chunk as Buffer);
        if (hash.digest("hex") !== check.sha256)
          throw new Error(`The bundled ${check.file} is damaged`);
      });
      signal.throwIfAborted();
      await timed("xattr", () =>
        this.#unquarantine(copied, signal, [
          path.join(copied, check.file),
          installerDirectory,
        ]),
      );
      signal.throwIfAborted();
      await timed("publish", () =>
        this.#publish(copied, directory, check.file, signal),
      );
    } finally {
      await removeRetrying(copied);
    }
  }

  async #hasQuarantine(
    probes: readonly string[],
    signal: AbortSignal,
  ): Promise<boolean> {
    const existing = probes.filter((entry) => existsSync(entry));
    if (!existing.length) return false;
    return new Promise<boolean>((resolve, reject) => {
      const child = spawn(
        "/usr/bin/xattr",
        ["-p", "com.apple.quarantine", ...existing],
        {
          stdio: ["ignore", "pipe", "ignore"],
          signal,
          windowsHide: true,
        },
      );
      let stdout = "";
      child.stdout.on("data", (chunk: Buffer) => {
        stdout += chunk.toString("utf8");
      });
      child.once("error", () => {
        if (signal.aborted) reject(signal.reason);
        else resolve(true);
      });
      child.once("close", (code) => {
        if (signal.aborted) reject(signal.reason);
        else if (code === 0) resolve(true);
        else if (code === 1) resolve(stdout.trim().length > 0);
        else resolve(true);
      });
    });
  }

  async #unquarantine(
    directory: string,
    signal: AbortSignal,
    probes: readonly string[] = [],
  ): Promise<void> {
    if ((this.#options.platform ?? process.platform) !== "darwin") return;
    if (
      process.platform === "darwin" &&
      !(await this.#hasQuarantine([directory, ...probes], signal))
    )
      return;
    await run(
      "/usr/bin/xattr",
      ["-dr", "com.apple.quarantine", directory],
      directory,
      signal,
    ).catch((error: unknown) => {
      if (signal.aborted) throw error;
      this.#ctx?.log.warn("local_server.unquarantine_failed", {
        directory,
        error: error instanceof Error ? error.message : String(error),
      });
    });
  }

  // Copies the TeamHub binaries this build compiled from its source package
  // into the source, so Native runs them instead of compiling. Without them
  // Native downloads Go and compiles TeamHub itself.
  async #ensureTeamhubBinaries(
    repo: string,
    sha256: string,
    signal: AbortSignal,
    installerDirectory = this.#options.installerDirectory,
  ): Promise<void> {
    signal.throwIfAborted();
    const target = this.#target();
    const binaryDir = path.join(repo, TEAMHUB_BINARY_DIRECTORY);
    let needsUnquarantine = false;
    try {
      signal.throwIfAborted();
      const state = await installTeamhubBinaries(
        path.join(installerDirectory, "native", `teamhub-${target}`),
        repo,
        { target, sourceArchiveSha256: sha256, signal },
      );
      if (state === "installed") {
        needsUnquarantine = true;
        signal.throwIfAborted();
        await this.#unquarantine(
          binaryDir,
          signal,
          ["teamhub", "migrate", "account"].map((command) =>
            path.join(binaryDir, command),
          ),
        );
        signal.throwIfAborted();
        needsUnquarantine = false;
        this.#ctx?.log.info("local_server.teamhub_binaries", { target });
      }
    } catch (error) {
      if (needsUnquarantine) await this.#removeTeamhubBinaries(binaryDir);
      if (signal.aborted) throw error;
      const detail = error instanceof Error ? error.message : String(error);
      this.#ctx?.log.warn("local_server.teamhub_binaries_failed", {
        error: detail,
      });
      if (!(await canCompileTeamhubFromSource(repo))) {
        throw new Error(
          `The bundled TeamHub binaries could not be verified (${detail}). Reinstall Linger to restore them.`,
          { cause: error },
        );
      }
    }
  }

  async #removeTeamhubBinaries(binaryDir: string): Promise<void> {
    await Promise.all([
      removeRetrying(binaryDir),
      removeRetrying(teamhubBinaryStampsFile(binaryDir)),
    ]).catch(() => undefined);
  }

  // Unpacks the published dependency store into the checkout, so installing
  // its packages needs no registry. Without it, the installer downloads them.
  async #ensureDependencies(repo: string, signal: AbortSignal): Promise<void> {
    const bundle = this.#options.sourceDependencies;
    if (this.#options.checkout || !bundle) return;
    const store = path.join(repo, DEPENDENCY_STORE);
    if (existsSync(store)) return;
    const message = "Downloading Linger dependencies…";
    this.#advance("download", 0.05, message);
    try {
      await this.#unpack(
        { ...bundle, maxBytes: 4 * GiB },
        store,
        ".",
        path.join(path.dirname(path.dirname(repo)), "downloads"),
        signal,
        (bytes) =>
          this.#advance(
            "download",
            0.05 + (bytes.completed / bytes.total) * 0.05,
            message,
            bytes,
          ),
      );
    } catch (error) {
      if (signal.aborted) throw error;
      this.#ctx?.log.warn("local_server.dependencies_failed", {
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  // Keys used to go in the unpacked source package's .env, which the next
  // update deleted. They move once into the instance's user.env, which the
  // installer reads and every update keeps; a developer's checkout is left
  // alone.
  async #adoptSourceKeys(home: string): Promise<boolean> {
    if (this.#options.checkout) return false;
    const parent = path.join(home, "desktop", "source");
    const root = path.join(home, "instances", LOCAL_INSTANCE);
    let movedAny = false;
    for (const entry of await readdir(parent).catch(() => [] as string[])) {
      const moved = await adoptUserEnvironment(
        root,
        path.join(parent, entry, ".env"),
        (keys) => this.#ctx?.log.warn("local_server.keys_not_moved", { keys }),
      );
      if (moved.length) {
        movedAny = true;
        this.#ctx?.log.info("local_server.keys_moved", { keys: moved });
      }
    }
    return movedAny;
  }

  #schedulePruneSources(
    home: string,
    keep: readonly (string | undefined)[],
  ): Promise<void> {
    const task = this.#pruning
      .catch(() => undefined)
      .then(async () => {
        if (this.#abort.signal.aborted) return;
        const current = await this.#readRecord();
        await this.#pruneSources(home, [
          ...keep,
          current?.repo,
          ...this.#preStagedSources.keys(),
        ]);
      });
    this.#pruning = task;
    return task;
  }

  // Each version unpacks beside the last and builds its own dependencies, so
  // once services run from this one the older ones only fill the disk.
  async #pruneSources(
    home: string,
    keep: readonly (string | undefined)[],
  ): Promise<void> {
    if (this.#options.checkout) return;
    const parent = path.join(home, "desktop", "source");
    const kept = new Set(
      keep.flatMap((item) => (item ? [path.basename(item)] : [])),
    );
    for (const preStaged of this.#preStagedSources.keys())
      kept.add(path.basename(preStaged));
    const isProtected = (entry: string, folder: string) => {
      if (kept.has(entry)) return true;
      if (
        entry.endsWith(".partial") &&
        this.#stagingSources.has(
          path.resolve(parent, entry.slice(0, -".partial".length)),
        )
      )
        return true;
      const resolved = path.resolve(folder);
      return (
        this.#stagingSources.has(resolved) ||
        this.#preStagedSources.has(resolved)
      );
    };
    const prunable = (
      await readdir(parent).catch(() => [] as string[])
    ).flatMap((entry) => {
      const folder = path.join(parent, entry);
      return isProtected(entry, folder) ? [] : [folder];
    });
    if (!prunable.length) return;
    // A service still running from a folder (its restart onto the kept one
    // has not happened, or failed) would lose its files under it.
    const inUse = await foldersInUse(prunable);
    if (this.#abort.signal.aborted) return;
    for (const folder of prunable) {
      if (isProtected(path.basename(folder), folder)) continue;
      if (inUse.has(folder)) {
        this.#ctx?.log.info("local_server.source_in_use", {
          source: path.basename(folder),
        });
        continue;
      }
      if (existsSync(path.join(folder, ".linger-keep"))) {
        this.#ctx?.log.info("local_server.source_retained", {
          source: path.basename(folder),
        });
        continue;
      }
      await rm(folder, { recursive: true, force: true }).catch(() => undefined);
    }
  }

  // Downloads a verified archive and unpacks its single top-level folder
  // into `directory`, which appears only once complete; `marker` is a file
  // every complete one has. Sources in the installation's download region
  // come first (nodejs.org or its China mirror for Node.js), and the
  // installer it starts reads the region resolved here.
  async #unpack(
    archive: {
      url: string;
      mirrors?: readonly string[];
      sha256: string;
      maxBytes: number;
    },
    directory: string,
    marker: string,
    downloads: string,
    signal: AbortSignal,
    onBytes?: (bytes: { completed: number; total: number }) => void,
  ): Promise<void> {
    await mkdir(downloads, { recursive: true, mode: 0o700 });
    const file = path.join(
      downloads,
      path.basename(new URL(archive.url).pathname),
    );
    const unpacked = `${directory}.partial`;
    try {
      await downloadInRegion(
        this.#location ?? this.#home,
        {
          url: archive.url,
          ...(archive.mirrors && { mirrors: archive.mirrors }),
          output: file,
          algorithm: "sha256",
          digest: archive.sha256,
          maxBytes: archive.maxBytes,
          signal,
          // A retry continues a large download where it stopped.
          resumable: true,
          onProgress: (completed, total) =>
            total && onBytes?.({ completed, total }),
        },
        followHttps(this.#options.fetch ?? fetch),
      );
      await this.#unpackInto(file, unpacked, signal);
      await this.#publish(unpacked, directory, marker, signal);
    } finally {
      await rm(file, { force: true });
      await removeRetrying(unpacked);
    }
  }

  // Unpacks an archive bundled in the app after checking its digest.
  async #extract(
    archive: { file: string; sha256: string },
    directory: string,
    marker: string,
    signal: AbortSignal,
    installerDirectory = this.#options.installerDirectory,
  ): Promise<void> {
    const file = path.resolve(installerDirectory, archive.file);
    await this.#checkArchive(file, archive.sha256, signal);
    signal.throwIfAborted();
    const unpacked = `${directory}.partial`;
    try {
      await this.#unpackInto(file, unpacked, signal);
      signal.throwIfAborted();
      await this.#publish(unpacked, directory, marker, signal);
    } finally {
      await removeRetrying(unpacked);
    }
  }

  async #checkArchive(
    file: string,
    sha256: string,
    signal: AbortSignal,
  ): Promise<void> {
    const hash = createHash("sha256");
    for await (const chunk of createReadStream(file, { signal }))
      hash.update(chunk as Buffer);
    if (hash.digest("hex") !== sha256)
      throw new Error(`The bundled ${path.basename(file)} is damaged`);
  }

  // Unpacks the archive's single top-level folder into an empty `unpacked`.
  // tar runs inside it and names the archive relative to it: those paths
  // stay ASCII under any user or chosen folder name, which Windows' tar.exe
  // may otherwise read in the ANSI code page.
  async #unpackInto(
    file: string,
    unpacked: string,
    signal: AbortSignal,
    verify?: { readonly verifySha256?: string; readonly verifyBytes?: number },
  ): Promise<void> {
    await unpackArchive(file, unpacked, signal, {
      ...verify,
      onFallback: (command) =>
        this.#ctx?.log.warn("local_server.tar_fallback", {
          command,
          archive: path.basename(file),
        }),
    });
  }

  // Moves a finished `unpacked` folder to `directory`. One that is already
  // complete there stays; a half-done one is replaced. Windows can hold the
  // fresh files for a moment (antivirus, indexing), so the move waits that
  // out and the log keeps each locked attempt.
  async #publish(
    unpacked: string,
    directory: string,
    marker: string,
    signal: AbortSignal,
  ): Promise<void> {
    if (existsSync(path.join(directory, marker))) return;
    await removeRetrying(directory);
    await renameRetrying(unpacked, directory, {
      ...(this.#options.platform ? { platform: this.#options.platform } : {}),
      ...(this.#options.rename ? { rename: this.#options.rename } : {}),
      signal,
      onRetry: (error, attempt) =>
        this.#ctx?.log.warn("local_server.rename_locked", {
          directory,
          attempt,
          code: error.code,
          error: error.message,
        }),
    });
  }

  // The system proxy for the installer runs that start the services or check
  // BYOK endpoints, passed under LINGER_SYSTEM_HTTPS_PROXY. Logged without its
  // address.
  async #systemProxyEnv(targetUrl?: string): Promise<Record<string, string>> {
    const startedAt = Date.now();
    const proxy = await systemProxy(process.env, this.#options.resolveProxy, {
      loginShellEnv: this.#options.loginShellEnv,
      ...(targetUrl ? { targetUrl } : {}),
    });
    this.#ctx?.log.info("local_server.system_proxy", {
      source: proxy.source,
      ms: Date.now() - startedAt,
    });
    return proxy.env;
  }

  // Saves the provider keys with the installer, before it installs; the keys go
  // over stdin, never in arguments or logs.
  async #saveKeys(
    node: string,
    home: string,
    changes: ProviderKeyChanges,
    signal: AbortSignal,
  ): Promise<void> {
    const daemonEnv = await this.#daemonEnv();
    const output = await new Promise<string>((resolve, reject) => {
      const child = spawn(
        node,
        [
          ...linuxNodeFdHygieneArgs(this.#options.platform),
          this.#installerScript(),
          "--home",
          home,
          "--instance",
          LOCAL_INSTANCE,
          "--user-keys",
        ],
        {
          stdio: ["pipe", "pipe", "ignore"],
          windowsHide: true,
          env: { ...daemonEnv, LINGER_HOME: home },
          signal,
        },
      );
      let text = "";
      child.stdout.on("data", (chunk: Buffer) => {
        text += chunk.toString("utf8");
      });
      child.once("error", reject);
      child.once("close", () => resolve(text));
      child.stdin.end(JSON.stringify(installerKeyChanges(changes)));
    });
    let outcome: { saved?: unknown; error?: unknown; refusal?: unknown } = {};
    try {
      outcome = JSON.parse(output.trim().split("\n").at(-1) ?? "") as never;
    } catch {
      // Reported below.
    }
    if (!Array.isArray(outcome.saved))
      throw Object.assign(
        new Error(
          typeof outcome.error === "string"
            ? `Keys could not be saved: ${outcome.error}`
            : "Keys could not be saved",
        ),
        { refusal: windowsPrivateRefusal(outcome.refusal) },
      );
    this.#ctx?.log.info("local_server.keys_saved", { saved: outcome.saved });
    this.#ctx?.bus.emit("local-server.changed");
  }

  // Starts the installer manager (or reaches the one already running) and
  // opens an API session with the one-time token from its private launcher.
  async #launchInstaller(
    node: string,
    home: string,
    repo: string,
    signal: AbortSignal,
  ): Promise<InstallerApi> {
    const [daemonEnv, proxyEnv] = await Promise.all([
      this.#daemonEnv(),
      this.#systemProxyEnv(),
    ]);
    const child = spawn(
      node,
      [
        ...linuxNodeFdHygieneArgs(this.#options.platform),
        this.#installerScript(),
        "--home",
        home,
        ...daemonStateDirArgs(this.#options.daemonDirectory),
        "--source-repo",
        repo,
        "--external-computer",
        "--instance",
        LOCAL_INSTANCE,
        "--no-open",
      ],
      {
        detached: true,
        // A detached Windows process otherwise opens its own console window.
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"],
        env: { ...daemonEnv, ...proxyEnv, LINGER_HOME: home },
      },
    );
    const log = this.#ctx?.log;
    // The installer explains a failed start on stderr in one write, which
    // can span lines (one reason per instance); keep the last one whole.
    let reason = "";
    child.stderr.on("data", (chunk: Buffer) => {
      const text = chunk.toString("utf8");
      reason = text.trim().slice(0, 1500) || reason;
    });
    // By line, so a timing event split across chunks still parses.
    createInterface({ input: child.stderr }).on("line", (line) => {
      if (!line.trim()) return;
      const event = installerTimingEvent(line);
      if (event)
        log?.info("local_server.installer_runtime_timings", { ...event });
      else
        log?.warn("local_server.installer_stderr", {
          line: line.slice(0, 1500),
        });
    });
    const origin = await new Promise<string>((resolve, reject) => {
      let output = "";
      const fail = (message: string) => {
        child.stdout.removeAllListeners("data");
        reject(
          Object.assign(new Error(message), {
            refusal: startRefusal(output),
          }),
        );
      };
      child.stdout.on("data", (chunk: Buffer) => {
        output += chunk.toString("utf8");
        const match =
          /Installer is running at (http:\/\/127\.0\.0\.1:\d+)/.exec(output);
        if (match) resolve(match[1]!);
      });
      child.once("error", () => fail("The installer could not start"));
      // "close" follows exit once stderr, which explains it, is drained.
      child.once("close", () =>
        fail(
          reason
            ? `The installer stopped while starting. ${reason}`
            : "The installer stopped while starting",
        ),
      );
      signal.addEventListener("abort", () => fail("Cancelled"), { once: true });
    });
    child.stdout.resume();
    child.unref();
    const launcher = await readFile(
      path.join(home, "installer", "launch.html"),
      "utf8",
    );
    const target = /url=([^"]+)"/.exec(launcher)?.[1]?.replaceAll("&amp;", "&");
    if (!target || new URL(target).origin !== origin)
      throw new Error("The installer did not provide a sign-in link");
    return InstallerApi.open(
      target,
      this.#options.fetch ?? fetch,
      this.#options.pollMs ?? 1000,
      this.#ctx?.log,
    );
  }

  // `previous` is the origin this installation answered at before.
  #ready(
    origin: string,
    previous?: string,
    reason: WindowLoadReason = "local_ready",
  ): void {
    this.#locationRejectedPath = undefined;
    this.#locationFreeBytes = undefined;
    this.#origin = origin;
    this.#ctx
      ?.get<WindowManagerModule>("WindowManager")
      ?.setServer(origin, previous, { reason });
    const serverUrl = this.#ctx?.config.get().serverUrl;
    const stillOurs =
      reason === "local_ready" ||
      !serverUrl ||
      sameOrigin(serverUrl, origin) ||
      (previous !== undefined && sameOrigin(serverUrl, previous));
    if (stillOurs && this.#ctx?.config.get().localServer !== true)
      this.#ctx?.config.update({ localServer: true });
  }

  // Applies the optional name and avatar chosen during setup to the local
  // owner's TeamHub account profile. Best-effort: older backends or transient
  // errors are logged without blocking installation completion.
  async #applyProfile(
    origin: string,
    profile: SetupProfile | undefined,
    signal: AbortSignal,
  ): Promise<void> {
    if (!profile) return;
    const name = profile.name?.trim();
    const avatarImage = profile.avatarImage;
    if (!name && !avatarImage) return;
    try {
      const cookie = await this.#options.sessionCookie?.(origin);
      if (!cookie) {
        this.#ctx?.log.warn("local_server.profile_skipped", {
          reason: "no_session_cookie",
        });
        return;
      }
      const request = this.#options.fetch ?? fetch;
      const meResponse = await request(new URL("/v0/me", origin), {
        headers: { accept: "application/json", cookie },
        redirect: "error",
        signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]),
      });
      if (!meResponse.ok) {
        this.#ctx?.log.warn("local_server.profile_me_failed", {
          status: meResponse.status,
        });
        return;
      }
      const tenant = humanTenant(await meResponse.json());
      if (!tenant) {
        this.#ctx?.log.warn("local_server.profile_skipped", {
          reason: "no_human_tenant",
        });
        return;
      }
      const body: Record<string, string> = {};
      if (name) body.name = name;
      if (avatarImage) body.avatar_image = avatarImage;
      const patchResponse = await request(
        new URL(
          `/v0/tenants/${encodeURIComponent(tenant)}/account-profile`,
          origin,
        ),
        {
          method: "PATCH",
          headers: {
            accept: "application/json",
            "content-type": "application/json",
            origin: new URL(origin).origin,
            cookie,
          },
          body: JSON.stringify(body),
          redirect: "error",
          signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]),
        },
      );
      if (!patchResponse.ok) {
        const responseBody = await patchResponse
          .text()
          .catch(() => "")
          .then((text) => text.slice(0, 512));
        this.#ctx?.log.warn("local_server.profile_patch_failed", {
          status: patchResponse.status,
          ...(responseBody ? { body: responseBody } : {}),
        });
        return;
      }
      this.#ctx?.log.info("local_server.profile_applied", {
        has_name: Boolean(name),
        has_avatar: Boolean(avatarImage),
      });
    } catch (error) {
      if (signal.aborted) throw error;
      this.#ctx?.log.warn("local_server.profile_apply_failed", {
        error: String(error),
      });
    }
  }

  // The server sets up the Another Me once this computer offers a signed-in
  // Runtime, then the starter Agents and their Room. Setup ends when they are
  // there, so the app opens with them rather than filling in afterwards.
  async #awaitAgents(origin: string, signal: AbortSignal): Promise<void> {
    const cookie = await this.#options.sessionCookie?.(origin);
    if (!cookie) return;
    const get = async (pathname: string): Promise<unknown> => {
      const response = await (this.#options.fetch ?? fetch)(
        new URL(pathname, origin),
        {
          headers: { accept: "application/json", cookie },
          redirect: "error",
          signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]),
        },
      );
      if (response.status === 404) return undefined;
      if (!response.ok)
        throw new Error(`${pathname} failed (${String(response.status)})`);
      return response.json();
    };
    const tenant = humanTenant(await get("/v0/me"));
    if (!tenant) return;
    const base = `/v0/tenants/${encodeURIComponent(tenant)}`;
    const timeout = this.#options.agentsTimeoutMs ?? AGENTS_TIMEOUT_MS;
    const pollStartedAt = Date.now();
    const deadline = pollStartedAt + timeout;
    let lastBlockerKey: string | undefined;
    for (;;) {
      signal.throwIfAborted();
      // A Computer service that cannot start never connects; waiting out the
      // deadline would only hide why.
      if (this.#daemonFailure) {
        this.#ctx?.log.warn("local_server.computer_failed", {
          reason: this.#daemonFailure,
        });
        throw new Error(computerServiceFailed(this.#daemonFailure));
      }
      if (this.#daemonConnection === "identity_conflict") {
        this.#ctx?.log.warn("local_server.computer_identity_conflict");
        throw new Error(
          "This computer's local identity is already connected to another Computer registration. Choose Reconnect This Computer in the Linger menu, or remove the duplicate Computer and try again.",
        );
      }
      if (this.#daemonConnection === "auth_failed") {
        this.#ctx?.log.warn("local_server.computer_auth_failed");
        throw new Error(
          "This computer's sign-in expired before it could connect. Choose Reconnect This Computer in the Linger menu, then try again.",
        );
      }
      if (this.#daemonConnection === "upgrade_required") {
        this.#ctx?.log.warn("local_server.computer_upgrade_required");
        throw new Error(
          "This computer's Linger app is too old for the server. Update Linger, then try again.",
        );
      }
      // The Another Me has an Agent once the server created it; there is no
      // status to wait for.
      const anotherMe = (await get(`${base}/another-me`)) as
        | {
            agent_actor_id?: string;
            placement_blocker?: AnotherMePlacementBlocker;
          }
        | undefined;
      if (!anotherMe) return;
      if (anotherMe.agent_actor_id) {
        const rooms = (await get(`${base}/rooms`)) as
          | { items?: { name?: string }[] }
          | undefined;
        const starterReady = rooms?.items?.some(
          (room) => room.name === STARTER_ROOM,
        );
        if (starterReady || Date.now() >= deadline) {
          const computerId = this.#ctx?.config.get().computerId;
          if (!computerId) return;
          const computers = (await get(`${base}/local-computers`).catch(
            () => undefined,
          )) as { items?: ReportedComputer[] } | undefined;
          if (!computers) return;
          const computer = computers.items?.find(
            (item) => item.computer_id === computerId,
          );
          if (computer?.status === "online" && !computer.upgrade_required)
            return;
          if (Date.now() >= deadline) {
            this.#ctx?.log.warn("local_server.computer_offline_after_agents", {
              computer_id: computerId,
              computer_status: computer?.status,
            });
            throw new Error(computerNotOnline(computer));
          }
          this.#advance("agents", 0.8, "Connecting this computer…");
        } else {
          this.#advance("agents", 0.6, "Adding your starter agents…");
        }
      } else {
        const blocker = anotherMe.placement_blocker;
        if (blocker?.reason) {
          const blockerRuntimes = blocker.runtimes?.map(
            (runtime) =>
              `${runtime.type ?? ""}:${runtime.status ?? ""}:${runtime.model_count ?? 0}`,
          );
          const blockerKey = [
            blocker.reason,
            blocker.computer_id ?? "",
            (blockerRuntimes ?? []).join(","),
          ].join("|");
          if (blockerKey !== lastBlockerKey) {
            lastBlockerKey = blockerKey;
            this.#ctx?.log.warn("local_server.another_me_placement_blocked", {
              reason: blocker.reason,
              ...(blocker.computer_id
                ? { computer_id: blocker.computer_id }
                : {}),
              ...(blockerRuntimes?.length ? { runtimes: blockerRuntimes } : {}),
            });
          }
        }
        const defaultGrantFailure = this.#ctx
          ?.get<WorkspaceGrantsModule>("WorkspaceGrants")
          .defaultFailure();
        const hasWritableGrant =
          this.#ctx?.config
            .get()
            .workspaceGrants.some((grant) => grant.access === "read_write") ??
          false;
        if (defaultGrantFailure && !hasWritableGrant) {
          this.#ctx?.log.warn("local_server.default_workspace_grant_failed", {
            directory: defaultGrantFailure.directory,
            error: defaultGrantFailure.error,
            ...(blocker?.reason ? { blocker_reason: blocker.reason } : {}),
          });
          throw new Error(defaultWorkspaceGrantFailed(defaultGrantFailure));
        }
        if (Date.now() >= deadline) {
          // Say what the server is missing, combining the server's placement
          // blocker with what this computer last reported.
          const computers = (await get(`${base}/local-computers`).catch(
            () => undefined,
          )) as { items?: ReportedComputer[] } | undefined;
          const computerId = this.#ctx?.config.get().computerId;
          const computer = computers?.items?.find(
            (item) => item.computer_id === computerId,
          );
          this.#ctx?.log.warn("local_server.another_me_missing", {
            computer_id: computerId,
            computer_status: computer?.status,
            ...(blocker?.reason ? { blocker_reason: blocker.reason } : {}),
            ...(blocker?.computer_id
              ? { blocker_computer_id: blocker.computer_id }
              : {}),
            runtimes:
              blocker?.runtimes?.map(
                (runtime) =>
                  `${runtime.type ?? ""}:${runtime.status ?? ""}:${runtime.model_count ?? 0}`,
              ) ??
              computer?.runtimes?.map(
                (runtime) =>
                  `${runtime.type}:${runtime.status}:${runtime.models?.length ?? 0}`,
              ),
          });
          throw new Error(
            anotherMeMissing(
              computers ? computer : null,
              timeout,
              blocker,
              hasWritableGrant ? undefined : defaultGrantFailure,
            ),
          );
        }
        this.#advance("agents", 0.2, anotherMeProgressMessage(blocker));
      }
      await delay(
        pollDelayMs(pollStartedAt, this.#options.pollMs ?? 1_000),
        undefined,
        { signal },
      );
    }
  }

  #cancelBackgroundReconcile(): void {
    this.#reconcileAbort?.abort();
    this.#reconcileAbort = undefined;
  }

  async #reconcileAfterFastReady(
    record: LocalRecord,
    controller: AbortController,
    signal: AbortSignal,
    startedAt: number,
  ): Promise<void> {
    let stage = "ensure_node";
    try {
      const serving = await this.#runResume(
        record,
        record.repo,
        signal,
        (next) => {
          stage = next;
        },
        { skipAdoptKeys: true },
      );
      if (signal.aborted) return;
      const origin =
        serving.origin ??
        (await this.#readInstanceOrigin(record.home)) ??
        record.origin;
      if (signal.aborted) return;
      if (!this.#origin || !sameOrigin(this.#origin, record.origin)) return;
      if (origin !== record.origin) {
        await this.#writeRecord({ ...record, origin });
        if (signal.aborted) return;
        if (!this.#origin || !sameOrigin(this.#origin, record.origin)) return;
        this.#ctx?.log.info("local_server.origin_moved", {
          from: record.origin,
          to: origin,
        });
        this.#ready(origin, record.origin, "port_moved");
        await this.#syncLocalGateway(record.home, origin, record.origin);
        if (signal.aborted) return;
      }
      this.#ctx?.bus.emit("local-server.changed");
      this.#scheduleBackgroundLocalmodelsTool(record.home);
      this.#ctx?.log.info("local_server.resume_succeeded", {
        total_ms: Date.now() - startedAt,
        background: true,
      });
    } catch (error) {
      if (signal.aborted) return;
      const message = error instanceof Error ? error.message : String(error);
      this.#ctx?.log.warn("local_server.resume_background_failed", {
        stage,
        total_ms: Date.now() - startedAt,
        error: this.#formatResumeError(message),
      });
    } finally {
      if (this.#reconcileAbort === controller) this.#reconcileAbort = undefined;
    }
  }

  // Runs the installer headless against the saved instance; it starts only
  // the services that are not running and asks for nothing. When this app
  // brings a newer source package (it was installed over an older one), the
  // services move to it first: the window and the Computer already are this
  // version, and the older services would serve the older interface.
  #resume(record: LocalRecord, signal: AbortSignal): Promise<void> {
    const task = this.#resumeInner(record, signal).finally(() => {
      if (this.#activeResume === task) this.#activeResume = undefined;
    });
    this.#activeResume = task;
    return task;
  }

  async #resumeInner(record: LocalRecord, signal: AbortSignal): Promise<void> {
    const retryingFromFailed = this.#phase === "failed";
    this.#cancelBackgroundReconcile();
    let currentRecord = record;
    this.#origin = record.origin;
    this.#resuming = true;
    const startedAt = Date.now();
    let stage = "fast_ready_check";
    this.#ctx?.log.info("local_server.resume_started");
    const windows = this.#ctx?.get<WindowManagerModule>("WindowManager");
    this.#acquireBusy();
    try {
      const update = this.#sourceUpdate(currentRecord);
      const versionChanged =
        !currentRecord.version ||
        compareVersions(this.#options.version, currentRecord.version) > 0;
      let repoValid: boolean | undefined;
      let keysAlreadyAdopted = false;
      if (update) {
        // The services restart even if they still answer. A same-version
        // bundle refresh shows Starting instead of claiming a new version.
        if (versionChanged) {
          this.#preparing = "updating";
          this.#set("preparing", "Updating Linger on this computer…");
          windows?.showUpdating();
        } else {
          this.#preparing = "starting";
          this.#set("preparing", "Starting Linger on this computer…");
          windows?.showStarting();
        }
      } else {
        this.#preparing = "starting";
        this.#set("preparing", "Starting Linger on this computer…");
        // The window would show the server as unreachable until it is back.
        const checkStartedAt = Date.now();
        let reachable = await this.#reachable(currentRecord.origin);
        let serverVerified = false;
        if (!reachable) {
          // If an earlier restart moved the instance onto a new port before
          // desktop state caught up, follow the live origin right away instead
          // of showing Starting with the stale port.
          const moved = await this.#readInstanceOrigin(currentRecord.home);
          if (
            moved &&
            !sameOrigin(moved, currentRecord.origin) &&
            (await this.#reachable(moved)) &&
            (await this.#checkServer({ ...currentRecord, origin: moved }))
          ) {
            const previous = currentRecord.origin;
            currentRecord = { ...currentRecord, origin: moved };
            await this.#writeRecord(currentRecord);
            this.#ctx?.log.info("local_server.origin_moved", {
              from: previous,
              to: moved,
            });
            this.#ready(moved, previous, "port_moved");
            await this.#syncLocalGateway(currentRecord.home, moved, previous);
            reachable = true;
            serverVerified = true;
          }
        }
        this.#ctx?.log.info("local_server.resume_stage", {
          stage: "fast_ready_check",
          ms: Date.now() - checkStartedAt,
        });
        if (!reachable) {
          windows?.showStarting();
        } else {
          repoValid = await validateSourceRepository(currentRecord.repo).then(
            () => true,
            () => false,
          );
          const existingRuntimeEnv = this.#ctx?.config.get().runtimeEnvironment;
          const hasRuntimeEnv = Boolean(
            existingRuntimeEnv && Object.keys(existingRuntimeEnv).length > 0,
          );
          if (repoValid && hasRuntimeEnv) {
            const verified =
              serverVerified || (await this.#checkServer(currentRecord));
            if (verified) {
              const keysMoved = await this.#adoptSourceKeys(currentRecord.home);
              keysAlreadyAdopted = true;
              signal.throwIfAborted();
              // Keys waiting in user.env make the background resume restart
              // the services, so that resume runs in the foreground instead.
              if (
                !keysMoved &&
                !(await this.#userEnvironmentPending(currentRecord.home))
              ) {
                if (!serverVerified) {
                  this.#ready(
                    currentRecord.origin,
                    currentRecord.origin,
                    "resume_ready",
                  );
                  await this.#syncLocalGateway(
                    currentRecord.home,
                    currentRecord.origin,
                    currentRecord.origin,
                  );
                  signal.throwIfAborted();
                }
                this.#set("ready", "Linger is running on this computer.");
                this.#ctx?.log.info("local_server.resume_fast_ready", {
                  ms: Date.now() - startedAt,
                });
                if (this.#recoverySuspendCount > 0) {
                  return;
                }
                const reconcileAbort = new AbortController();
                this.#reconcileAbort = reconcileAbort;
                const reconcileSignal = AbortSignal.any([
                  signal,
                  reconcileAbort.signal,
                ]);
                const reconcileTask = this.#reconcileAfterFastReady(
                  currentRecord,
                  reconcileAbort,
                  reconcileSignal,
                  startedAt,
                ).finally(() => {
                  if (this.#activeReconcile === reconcileTask) {
                    this.#activeReconcile = undefined;
                  }
                });
                this.#activeReconcile = reconcileTask;
                return;
              }
            }
          }
          // Fast-ready did not return, so foreground resume will run next;
          // replace the start-failed page with Starting before #ensureSource / #runResume.
          if (retryingFromFailed) {
            windows?.showStarting();
          }
        }
      }
      // A source folder the installer no longer runs is unpacked again from
      // this app's package: one removed since (by hand, or a cleanup that an
      // uninstall left half done), or one the earlier Simplex app unpacked.
      const repo =
        this.#options.sourceArchive &&
        !this.#options.checkout &&
        (update ||
          !(
            repoValid ??
            (await validateSourceRepository(currentRecord.repo).then(
              () => true,
              () => false,
            ))
          ))
          ? await this.#ensureSource(currentRecord.home, signal)
          : currentRecord.repo;
      const serving = await this.#runResume(
        currentRecord,
        repo,
        signal,
        (next) => {
          stage = next;
        },
        { skipAdoptKeys: keysAlreadyAdopted },
      );
      // The installer moves the web port off one another program took. The
      // record and the window follow the origin together (a launch resumes
      // only while they agree), and so does this computer's enrollment: it
      // is the same server.
      const origin =
        serving.origin ??
        (await this.#readInstanceOrigin(currentRecord.home)) ??
        currentRecord.origin;
      if (repo !== currentRecord.repo) {
        // The record moves, and the older folder goes, only once the
        // services run from the new one and answer; until then the older
        // services keep running from their folder, and Retry moves them.
        const [servingSource, expectedRepo] = await Promise.all([
          serving.source ? canonicalPath(serving.source) : undefined,
          canonicalPath(repo),
        ]);
        if (
          !servingSource ||
          servingSource !== expectedRepo ||
          !(await this.#reachable(origin))
        )
          throw new Error(
            "Linger could not restart on this version. The earlier version is still installed; try again.",
          );
        await this.#moved({ ...currentRecord, origin }, repo);
      } else if (origin !== currentRecord.origin)
        await this.#writeRecord({ ...currentRecord, origin });
      if (origin !== currentRecord.origin)
        this.#ctx?.log.info("local_server.origin_moved", {
          from: currentRecord.origin,
          to: origin,
        });
      if (update)
        this.#ctx?.log.info("local_server.source_updated", {
          source: path.basename(repo),
          from: currentRecord.version,
        });
      this.#ready(
        origin,
        currentRecord.origin,
        serving.revived ? "resume_revived" : "resume_ready",
      );
      await this.#syncLocalGateway(
        currentRecord.home,
        origin,
        currentRecord.origin,
      );
      this.#set("ready", "Linger is running on this computer.");
      this.#scheduleBackgroundLocalmodelsTool(currentRecord.home);
      this.#ctx?.log.info("local_server.resume_succeeded", {
        total_ms: Date.now() - startedAt,
      });
      if (repo !== currentRecord.repo)
        void this.#schedulePruneSources(currentRecord.home, [repo]);
    } catch (error) {
      if (signal.aborted) return;
      const message = error instanceof Error ? error.message : String(error);
      this.#ctx?.log.warn("local_server.resume_failed", {
        stage,
        total_ms: Date.now() - startedAt,
        error: this.#formatResumeError(message),
      });
      this.#set("failed", message);
      windows?.showStartFailed(message);
    } finally {
      this.#releaseBusy();
      this.#resuming = false;
    }
  }

  async #isOrphanedLocalServer(config: DesktopConfig): Promise<boolean> {
    if (!config.serverUrl || !config.computerId) return false;
    if (!isManagedLocalServerConfig(config)) return false;
    const recordFile = this.#recordFile();
    try {
      await stat(recordFile);
      return false;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") return false;
    }
    // Windows stat() reports ENOENT instead of ENOTDIR when traversing through
    // a regular file ancestor, so check ancestors before treating it as absent.
    if (await this.#hasNonDirectoryAncestor(recordFile)) return false;
    return !(await answers(
      this.#options.fetch ?? fetch,
      config.serverUrl,
      ORPHANED_SERVER_PROBE_MS,
      { ready: false },
    ));
  }

  async #hasNonDirectoryAncestor(target: string): Promise<boolean> {
    let current = path.dirname(target);
    while (true) {
      try {
        const info = await stat(current);
        return !info.isDirectory();
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") return true;
      }
      const parent = path.dirname(current);
      if (parent === current) return false;
      current = parent;
    }
  }

  // The person gave up on the installation the window used, whose services
  // do not start (it may have been removed or left broken by an uninstall):
  // forget it and this computer's enrollment with it, and show setup. Its
  // Install sets this computer up again in the same location, keeping what
  // is left of that instance.
  async #reset(): Promise<void> {
    this.#cancelBackgroundReconcile();
    void this.#cancelBackgroundLocalmodelsTool();
    const ctx = this.#ctx!;
    try {
      await rm(this.#recordFile(), { force: true });
      this.#origin = undefined;
      this.#set("idle", "");
      ctx.log.info("local_server.reset");
      await ctx.get<EnrollmentModule>("Enrollment").unenroll();
      ctx.config.update({ serverUrl: undefined, localServer: undefined });
      const windows = ctx.get<WindowManagerModule>("WindowManager");
      windows?.hide?.();
      windows?.loadServer();
    } catch (error) {
      ctx.log.warn("local_server.reset_failed", { error: String(error) });
    }
    ctx.bus.emit("setup.open");
  }

  // An unreadable instance counts as pending so the resume runs in front.
  async #userEnvironmentPending(home: string): Promise<boolean> {
    try {
      const instance = await loadInstance({ name: LOCAL_INSTANCE, home });
      return !instance || (await userEnvironmentPending(instance));
    } catch {
      return true;
    }
  }

  // The services can stop while the window shows them. Their supervisors
  // restart them, so one that does not answer first gets `graceMs` to come
  // back, checked again during it; one still silent after that (its
  // supervisor gave up or was ended too) is resumed like a launch: the
  // installer starts what is not running.
  async #recoverUnreachable(
    trigger: "retry" | "load_failed" | "watch",
    graceMs: number,
    throttled: boolean,
  ): Promise<void> {
    // A V2 release transition or background reconcile owns service lifecycle;
    // resuming now would race pre-backup stop, write-fence, health probe, or
    // rollback and could revive the previous release mid-switch.
    if (
      this.#beforeResumeBlocked ||
      this.#recoverySuspendCount > 0 ||
      this.#recovering ||
      this.#resuming ||
      this.#reconcileAbort ||
      this.#phase !== "ready"
    )
      return;
    if (
      throttled &&
      this.#recoveredAt !== undefined &&
      Date.now() - this.#recoveredAt < RECOVERY_INTERVAL_MS
    )
      return;
    this.#recovering = true;
    const graceAbort = new AbortController();
    this.#recoveryGraceAbort = graceAbort;
    const graceSignal = AbortSignal.any([
      this.#abort.signal,
      graceAbort.signal,
    ]);
    const run = (async () => {
      try {
        let record = await this.#windowRecord();
        if (
          this.#recoverySuspendCount > 0 ||
          graceSignal.aborted ||
          !record ||
          (await this.#stillAnswers(record.origin, graceSignal))
        )
          return;
        const checks = graceMs > 0 ? UNREACHABLE_PROBES - 1 : 0;
        for (let check = 0; check < checks; check++) {
          await delay(graceMs / checks, undefined, {
            signal: graceSignal,
          });
          if (
            this.#recoverySuspendCount > 0 ||
            this.#resuming ||
            this.#reconcileAbort ||
            this.#phase !== "ready"
          )
            return;
          record = await this.#windowRecord();
          if (
            this.#recoverySuspendCount > 0 ||
            graceSignal.aborted ||
            !record ||
            (await this.#stillAnswers(record.origin, graceSignal))
          )
            return;
        }
        if (
          this.#recoverySuspendCount > 0 ||
          graceSignal.aborted ||
          this.#resuming ||
          this.#reconcileAbort ||
          this.#phase !== "ready"
        )
          return;
        this.#recoveredAt = Date.now();
        this.#ctx?.log.warn("local_server.unreachable_resume", { trigger });
        await this.#resume(record, this.#abort.signal);
      } catch {
        // Aborted by stop or recovery suspension.
      } finally {
        if (this.#recoveryGraceAbort === graceAbort) {
          this.#recoveryGraceAbort = undefined;
        }
        this.#recovering = false;
      }
    })();
    this.#recoveryPromise = run;
    try {
      await run;
    } finally {
      if (this.#recoveryPromise === run) {
        this.#recoveryPromise = undefined;
      }
    }
  }

  // Whether the services already answer, such as after only the app quit.
  #reachable(origin: string): Promise<boolean> {
    return answers(this.#options.fetch ?? fetch, origin);
  }

  // Whether a ready server still answers, given more time than a launch's
  // fast check.
  #stillAnswers(origin: string, signal?: AbortSignal): Promise<boolean> {
    return answers(
      this.#options.fetch ?? fetch,
      origin,
      UNREACHABLE_PROBE_TIMEOUT_MS,
      signal ? { signal } : {},
    );
  }

  // Whether the services run another source package than this app brings,
  // one that an older app unpacked. An older app installed over a newer one
  // leaves its services as they are: the newer services may have changed
  // the data in ways the older ones do not know.
  #sourceUpdate(record: LocalRecord): boolean {
    const archive = this.#options.sourceArchive;
    if (
      this.#options.checkout ||
      !archive ||
      path.basename(record.repo) === archive.sha256.slice(0, 16)
    )
      return false;
    if (
      record.version &&
      compareVersions(record.version, this.#options.version) > 0
    ) {
      this.#ctx?.log.warn("local_server.source_newer_than_app", {
        installed: record.version,
        app: this.#options.version,
      });
      return false;
    }
    return true;
  }

  async #moved(record: LocalRecord, repo: string): Promise<void> {
    await this.#writeRecord({
      ...record,
      repo,
      version: this.#options.version,
    });
  }

  // Resolves with the source folder the installer reports the services
  // serving from, the origin they serve at, and whether resume cold-started
  // stopped services.
  async #runResume(
    record: LocalRecord,
    repo: string,
    signal: AbortSignal,
    onStage?: (stage: string) => void,
    options?: { readonly skipAdoptKeys?: boolean },
  ): Promise<{ source?: string; origin?: string; revived: boolean }> {
    if (!options?.skipAdoptKeys) await this.#adoptSourceKeys(record.home);
    // Resolved while the Node runtime is checked, so a slow PAC script does
    // not add to the start.
    const proxyEnv = this.#systemProxyEnv();
    onStage?.("ensure_node");
    const nodeStartedAt = Date.now();
    const node = await this.#ensureNode(signal);
    this.#ctx?.log.info("local_server.resume_stage", {
      stage: "ensure_node",
      ms: Date.now() - nodeStartedAt,
    });
    const env = {
      ...(await this.#daemonEnv()),
      ...(await proxyEnv),
      LINGER_HOME: record.home,
    };
    onStage?.("installer_resume");
    const resumeStartedAt = Date.now();
    signal.throwIfAborted();
    const outcome = await new Promise<ResumeOutcome>((resolve, reject) => {
      const child = spawn(
        node,
        [
          ...linuxNodeFdHygieneArgs(this.#options.platform),
          this.#installerScript(),
          "--home",
          record.home,
          "--source-repo",
          repo,
          "--external-computer",
          "--instance",
          LOCAL_INSTANCE,
          "--resume",
        ],
        {
          stdio: ["ignore", "pipe", "ignore"],
          // The pinned Node is a console program; without this Windows
          // opens a console window for it.
          windowsHide: true,
          env,
        },
      );
      let output = "";
      let settled = false;
      let exited = false;
      let exitedCode: number | null = null;
      let abortReason: unknown;
      let spawnError: unknown;
      let drainTimer: NodeJS.Timeout | undefined;
      let escalationTimer: NodeJS.Timeout | undefined;
      const cleanup = () => {
        signal.removeEventListener("abort", onAbort);
        if (drainTimer) {
          clearTimeout(drainTimer);
          drainTimer = undefined;
        }
        if (escalationTimer) {
          clearTimeout(escalationTimer);
          escalationTimer = undefined;
        }
      };
      const finish = (code: number | null, destroyStdout = false) => {
        if (settled) return;
        settled = true;
        cleanup();
        if (destroyStdout) child.stdout.destroy();
        if (abortReason !== undefined) {
          reject(abortReason);
          return;
        }
        if (spawnError !== undefined) {
          reject(spawnError);
          return;
        }
        const parsed = parseResumeOutcome(output);
        if (parsed) resolve(parsed);
        else reject(new Error(`The installer exited with code ${code}`));
      };
      // Handle abort manually instead of passing a signal option to Node's
      // child process spawner, which rejects immediately before the child
      // finishes its SIGTERM cleanup and releases the instance lock.
      const onAbort = () => {
        if (settled) return;
        abortReason ??=
          signal.reason ?? new DOMException("Aborted", "AbortError");
        try {
          if (process.platform === "win32") child.kill();
          else child.kill("SIGTERM");
        } catch {
          // Already exited.
        }
        escalationTimer ??= setTimeout(() => {
          if (settled) return;
          try {
            if (process.platform === "win32" && child.pid) {
              spawn("taskkill", ["/PID", String(child.pid), "/T", "/F"], {
                stdio: "ignore",
                windowsHide: true,
              }).once("error", () => {
                try {
                  child.kill("SIGKILL");
                } catch {
                  // Already exited.
                }
              });
            } else {
              child.kill("SIGKILL");
            }
          } catch {
            // Already exited.
          }
        }, 2_000);
        escalationTimer.unref?.();
      };
      signal.addEventListener("abort", onAbort, { once: true });
      child.stdout.on("data", (chunk: Buffer) => {
        output += chunk.toString("utf8");
        if (exited && !settled && parseResumeOutcome(output, true))
          finish(exitedCode, true);
      });
      child.once("error", (error) => {
        if (settled) return;
        if (child.pid === undefined) {
          settled = true;
          cleanup();
          child.stdout.destroy();
          reject(error);
          return;
        }
        spawnError ??= error;
      });
      child.once("close", (code) => finish(code));
      // Detached native services spawned during --resume can inherit the
      // stdout pipe handle on Windows and keep "close" from firing after the
      // installer already flushed its outcome JSON and exited. Settle at once
      // when a complete outcome line is already buffered; otherwise wait for
      // trailing pipe chunks or end up to a short safety cap.
      child.once("exit", (code) => {
        if (settled) return;
        exited = true;
        exitedCode = code;
        if (abortReason !== undefined) {
          finish(code, true);
          return;
        }
        if (parseResumeOutcome(output, true)) {
          finish(code, true);
          return;
        }
        child.stdout.once("end", () => finish(code));
        drainTimer = setTimeout(() => finish(code, true), 1_000);
        drainTimer.unref?.();
      });
    });
    signal.throwIfAborted();
    this.#ctx?.log.info("local_server.resume_stage", {
      stage: "installer_resume",
      ms: Date.now() - resumeStartedAt,
    });
    const lookupTimings = runtimeLookupTimingFields(
      outcome.runtimeLookupTimings,
    );
    if (lookupTimings)
      this.#ctx?.log.info("local_server.installer_runtime_timings", {
        instance: LOCAL_INSTANCE,
        ...lookupTimings,
      });
    const resumeTimings = resumeTimingFields(outcome.resumeTimings);
    if (resumeTimings)
      this.#ctx?.log.info("local_server.installer_resume_timings", {
        instance: LOCAL_INSTANCE,
        ...resumeTimings,
      });
    if (outcome.code !== 0) {
      const { code, causeCode, reasons } = outcome.details ?? {};
      const action =
        code === "LOCAL_MODELS_RECOVERY_REQUIRED" &&
        typeof causeCode === "string" &&
        REPLAN_ONLY_CAUSES.has(causeCode)
          ? RESUME_REPLAN_ACTION
          : typeof code === "string" && Object.hasOwn(RESUME_ACTIONS, code)
            ? RESUME_ACTIONS[code]
            : undefined;
      const notReady = localModelNotReadyMessage(reasons);
      throw new Error(
        [notReady, outcome.message || "The installation stopped", action]
          .filter(Boolean)
          .join(" "),
      );
    }
    // The services run without the BYOK gateway; the Computer mounts it
    // again before the next Run on it, so this only leaves a trace.
    const byokGateway = outcome.details?.byokGateway as
      | { code?: unknown; message?: unknown }
      | null
      | undefined;
    if (
      byokGateway &&
      typeof byokGateway === "object" &&
      typeof byokGateway.code === "string"
    )
      this.#ctx?.log.warn("local_server.byok_gateway_unavailable", {
        code: byokGateway.code,
        message:
          typeof byokGateway.message === "string" ? byokGateway.message : "",
      });
    // The services run without local models; the person can still reach the
    // workspace and the Models page to manage local models or switch runtimes.
    const localModelsDegraded = outcome.details?.localModelsDegraded as
      | { code?: unknown; message?: unknown; reasons?: unknown }
      | null
      | undefined;
    if (
      localModelsDegraded &&
      typeof localModelsDegraded === "object" &&
      typeof localModelsDegraded.code === "string"
    ) {
      const degradedReasons = Array.isArray(localModelsDegraded.reasons)
        ? localModelsDegraded.reasons.filter(
            (item): item is string => typeof item === "string",
          )
        : [];
      const degraded: LocalModelsDegradedStatus = {
        code: localModelsDegraded.code,
        message:
          typeof localModelsDegraded.message === "string"
            ? localModelsDegraded.message
            : "",
        ...(degradedReasons.length ? { reasons: degradedReasons } : {}),
      };
      this.#localModelsDegraded = degraded;
      this.#ctx?.log.warn("local_server.local_models_unavailable", {
        ...degraded,
      });
    } else {
      this.#localModelsDegraded = undefined;
    }
    await this.#adoptRuntime(outcome.runtime);
    const { source, origin } = outcome.details ?? {};
    return {
      ...(typeof source === "string" ? { source } : {}),
      ...(typeof origin === "string" && parseServerUrl(origin) === origin
        ? { origin }
        : {}),
      revived: resumeTimings?.path === "cold",
    };
  }

  #formatResumeError(message: string): string {
    const stripped = message
      .replace(/(https?:\/\/[^\s?#]+)\?[^\s#]*/g, "$1")
      .replace(/(https?:\/\/[^\s#]+)#[^\s#]*/g, "$1");
    const redacted = redact(stripped);
    return redacted.length > 500 ? `${redacted.slice(0, 497)}...` : redacted;
  }

  // Every resume reports the runtime and localmodels tool paths, so an
  // install from before the Computer knew one gains it. A change restarts
  // the Computer once its running tasks end. When --resume skips staging a
  // newly pinned kit (installIfMissing: false on BYOK/Subscription), preserve
  // existing verified LINGER_LOCALMODELS_* paths instead of wiping them so
  // offline upgrades never lose a working kit and online upgrades avoid an
  // intermediate disabled daemon boot.
  async #adoptRuntime(runtime: InstanceRuntime | undefined): Promise<boolean> {
    const ctx = this.#ctx;
    if (
      !ctx ||
      !runtime?.environment ||
      typeof runtime.environment !== "object" ||
      Object.values(runtime.environment).some(
        (value) => typeof value !== "string",
      )
    )
      return false;
    const previousEnv = ctx.config.get().runtimeEnvironment ?? {};
    let nextEnv: Record<string, string> = { ...runtime.environment };
    const adoptedTool = Boolean(localmodelsToolFromEnvironment(nextEnv));
    this.#runtimeToolVerifiedByInstaller = adoptedTool;
    let preservedTool = false;
    if (!adoptedTool) {
      const previousTool = localmodelsToolFromEnvironment(previousEnv);
      if (previousTool && (await isExistingLocalmodelsTool(previousTool))) {
        nextEnv = {
          ...nextEnv,
          ...localmodelsToolEnvironment(previousTool),
        };
        preservedTool = true;
      }
    }
    if (isDeepStrictEqual(previousEnv, nextEnv)) {
      if (preservedTool) {
        ctx.log.info("local_server.runtime_tool_preserved", {
          module_dir: nextEnv.LINGER_LOCALMODELS_MODULE_DIR,
        });
      }
      return false;
    }
    ctx.config.update({ runtimeEnvironment: nextEnv });
    ctx.log.info("local_server.runtime", {
      runtime: runtime.setupChoice,
      keys: Object.keys(nextEnv),
      ...(preservedTool ? { preservedTool: true } : {}),
    });
    ctx.bus.emit("computer.runtime");
    return true;
  }

  // Reconciles config.runtimeEnvironment against distribution.json and
  // active.json for the effective localmodels update channel, retiring
  // disallowed next kits strictly after ComputerDaemon stops the old daemon
  // and before it writes computer/config.json.
  reconcileLocalmodelsRuntimeEnvironment(options?: {
    readonly ctx?: ModuleContext;
    readonly env?: Readonly<Record<string, string | undefined>>;
  }): Promise<boolean> {
    let result = false;
    const next = this.#reconcileChannelChain
      .catch(() => undefined)
      .then(async () => {
        result =
          await this.#reconcileLocalmodelsRuntimeEnvironmentUnlocked(options);
      });
    this.#reconcileChannelChain = next.catch(() => undefined);
    return next.then(() => result);
  }

  async #reconcileLocalmodelsRuntimeEnvironmentUnlocked(options?: {
    readonly ctx?: ModuleContext;
    readonly env?: Readonly<Record<string, string | undefined>>;
  }): Promise<boolean> {
    const ctx = options?.ctx ?? this.#ctx;
    if (!ctx || this.#abort.signal.aborted || configuredDevTool()) return false;
    const initialConfig = ctx.config.get();
    const configuredTool = localmodelsToolFromEnvironment(
      initialConfig.runtimeEnvironment,
    );
    if (!configuredTool) return false;

    const record = await this.#readRecord();
    if (this.#abort.signal.aborted) return false;
    const targetHome =
      record &&
      (!initialConfig.serverUrl ||
        sameOrigin(initialConfig.serverUrl, record.origin))
        ? record.home
        : this.#home;
    const toolsRoot = path.resolve(targetHome, "tools", "localmodels");
    const rel = path.relative(
      toolsRoot,
      path.resolve(configuredTool.moduleDirectory),
    );
    if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) {
      return false;
    }

    const distributionFile = path.join(
      this.#options.installerDirectory,
      "distribution.json",
    );
    const source = await readPublishedTool(distributionFile);
    if (!source || this.#abort.signal.aborted) return false;

    const lingerVersion = await this.#resolveAppVersion();
    if (this.#abort.signal.aborted) return false;
    const latestBeforeResolve = ctx.config.get();
    const updateChannel = resolveConfiguredKitChannel(
      latestBeforeResolve.updateChannel,
      options?.env ?? process.env,
    );
    const effective = await resolveEffectiveToolSource(targetHome, source, {
      ...(lingerVersion ? { lingerVersion } : {}),
      updateChannel,
      retireStale: true,
      ...(this.#options.platform ? { platform: this.#options.platform } : {}),
      ...(this.#options.arch ? { arch: this.#options.arch } : {}),
      ...(this.#options.kitPublicKeys
        ? { publicKeys: this.#options.kitPublicKeys }
        : {}),
    });
    if (!effective.source || this.#abort.signal.aborted) return false;

    const platform = this.#options.platform ?? process.platform;
    const expectedKitDir = path.resolve(toolsRoot, effective.source.sha256);
    const configuredKitDir = kitDirForModuleDirectory(
      configuredTool.moduleDirectory,
    );
    if (
      effective.origin === "bundled" &&
      !effective.retiredStale &&
      sameKitDirectory(configuredKitDir, expectedKitDir, platform) &&
      (await isExistingLocalmodelsTool(configuredTool))
    ) {
      return false;
    }

    let resolvedTool: { python: string; moduleDir: string } | undefined;
    if (effective.origin === "active" && effective.active) {
      resolvedTool = {
        python: effective.active.python,
        moduleDir: effective.active.moduleDir,
      };
    } else {
      try {
        const installed = await installedPinnedTool(
          targetHome,
          effective.source,
          {
            ...(lingerVersion ? { lingerVersion } : {}),
            updateChannel,
            ...(this.#options.platform
              ? { platform: this.#options.platform }
              : {}),
            ...(this.#options.arch ? { arch: this.#options.arch } : {}),
            ...(this.#options.kitPublicKeys
              ? { publicKeys: this.#options.kitPublicKeys }
              : {}),
          },
        );
        if (installed) {
          resolvedTool = {
            python: installed.python,
            moduleDir: installed.moduleDir,
          };
        }
      } catch {
        resolvedTool = undefined;
      }
    }
    if (this.#abort.signal.aborted) return false;

    const currentConfig = ctx.config.get();
    const currentTool = localmodelsToolFromEnvironment(
      currentConfig.runtimeEnvironment,
    );
    if (!currentTool) return false;

    if (resolvedTool) {
      const candidateEnvironment: Record<string, string> = {
        ...(currentConfig.runtimeEnvironment ?? {}),
        ...localmodelsToolEnvironment({
          python: resolvedTool.python,
          moduleDirectory: resolvedTool.moduleDir,
          stateDirectory: currentTool.stateDirectory,
          baseDirectory: currentTool.baseDirectory,
        }),
      };
      if (
        isDeepStrictEqual(
          currentConfig.runtimeEnvironment ?? {},
          candidateEnvironment,
        )
      ) {
        return false;
      }
      // Cancel any in-flight background kit staging from the prior channel
      // before updating runtimeEnvironment so it cannot overwrite the change.
      await this.#cancelBackgroundLocalmodelsTool();
      if (this.#abort.signal.aborted) return false;
      const latestConfig = ctx.config.get();
      const latestTool = localmodelsToolFromEnvironment(
        latestConfig.runtimeEnvironment,
      );
      if (!latestTool) return false;
      const nextEnvironment: Record<string, string> = {
        ...(latestConfig.runtimeEnvironment ?? {}),
        ...localmodelsToolEnvironment({
          python: resolvedTool.python,
          moduleDirectory: resolvedTool.moduleDir,
          stateDirectory: latestTool.stateDirectory,
          baseDirectory: latestTool.baseDirectory,
        }),
      };
      if (
        isDeepStrictEqual(
          latestConfig.runtimeEnvironment ?? {},
          nextEnvironment,
        )
      ) {
        return false;
      }
      ctx.config.update({ runtimeEnvironment: nextEnvironment });
      ctx.log.info("local_server.runtime_tool_reconciled", {
        sha256: effective.source.sha256.slice(0, 12),
        origin: effective.origin,
        reason: effective.reason,
        retiredStale: effective.retiredStale,
        updateChannel,
      });
      return true;
    }

    const currentKitDir =
      kitDirForModuleDirectory(currentTool.moduleDirectory) ??
      path.dirname(path.resolve(currentTool.moduleDirectory));
    if (sameKitDirectory(currentKitDir, expectedKitDir, platform)) {
      return false;
    }
    // Preserve working kit paths across Shell upgrades when the newly pinned
    // bundled kit is not yet unpacked on disk (both no_active_record and
    // bundled_overtook_active); only clear stale paths when the active kit is
    // disallowed by channel policy, incompatible, or failed verification.
    if (
      effective.reason !== "active_channel_disallowed" &&
      effective.reason !== "active_incompatible" &&
      effective.reason !== "active_unverified"
    ) {
      return false;
    }
    await this.#cancelBackgroundLocalmodelsTool();
    if (this.#abort.signal.aborted) return false;
    const latestConfig = ctx.config.get();
    if (!localmodelsToolFromEnvironment(latestConfig.runtimeEnvironment)) {
      return false;
    }
    const nextEnvironment: Record<string, string> = {
      ...(latestConfig.runtimeEnvironment ?? {}),
    };
    delete nextEnvironment.LINGER_LOCALMODELS_PYTHON;
    delete nextEnvironment.LINGER_LOCALMODELS_MODULE_DIR;
    this.#runtimeToolVerifiedByInstaller = false;
    ctx.config.update({ runtimeEnvironment: nextEnvironment });
    ctx.log.info("local_server.runtime_tool_cleared_stale", {
      reason: effective.reason,
      retiredStale: effective.retiredStale,
      updateChannel,
    });
    this.#scheduleBackgroundLocalmodelsTool(targetHome);
    return true;
  }

  #cancelBackgroundLocalmodelsTool(): Promise<void> {
    const active = this.#backgroundTool;
    if (!active) return Promise.resolve();
    this.#backgroundTool = undefined;
    active.controller.abort();
    return active.promise;
  }

  // Non-local installs (BYOK / subscription) skip downloading the localmodels
  // kit during setup and resume so Ready never stalls on the network. Stage the
  // pinned kit asynchronously afterward and hand its paths to ComputerDaemon
  // when idle so local models, speech, TTS, and decoupled kit updates still
  // become available once online. When an older working kit was preserved
  // across an upgrade, still run so online upgrades stage and switch atomically
  // to the newly pinned kit.
  #scheduleBackgroundLocalmodelsTool(home: string): void {
    const ctx = this.#ctx;
    if (
      !ctx ||
      this.#abort.signal.aborted ||
      this.#recoverySuspendCount > 0 ||
      this.#beforeResumeBlocked
    ) {
      return;
    }
    if (
      this.#runtimeToolVerifiedByInstaller &&
      localmodelsToolFromEnvironment(ctx.config.get().runtimeEnvironment)
    ) {
      return;
    }
    const normalizedHome = path.resolve(home);
    if (
      this.#backgroundTool &&
      this.#backgroundTool.home === normalizedHome &&
      !this.#backgroundTool.controller.signal.aborted
    ) {
      return;
    }
    void this.#cancelBackgroundLocalmodelsTool();
    const controller = new AbortController();
    const signal = AbortSignal.any([this.#abort.signal, controller.signal]);
    const promise = this.#stageBackgroundLocalmodelsTool(home, signal)
      .catch((error: unknown) => {
        if (signal.aborted) return;
        this.#ctx?.log.warn("local_server.background_tool_failed", {
          error: error instanceof Error ? error.message : String(error),
        });
      })
      .finally(() => {
        this.#activeBackgroundTools.delete(promise);
        if (this.#backgroundTool?.controller === controller) {
          this.#backgroundTool = undefined;
        }
      });
    this.#activeBackgroundTools.add(promise);
    this.#backgroundTool = { home: normalizedHome, controller, promise };
  }

  async #stageBackgroundLocalmodelsTool(
    home: string,
    signal: AbortSignal,
  ): Promise<void> {
    if (
      signal.aborted ||
      this.#recoverySuspendCount > 0 ||
      this.#beforeResumeBlocked
    ) {
      return;
    }
    if (configuredDevTool()) return;
    const distributionFile = path.join(
      this.#options.installerDirectory,
      "distribution.json",
    );
    const source = await readPublishedTool(distributionFile);
    if (!source || signal.aborted) return;
    const lingerVersion = await this.#resolveAppVersion();
    if (signal.aborted) return;
    const effective = await resolveEffectiveToolSource(home, source, {
      ...(lingerVersion ? { lingerVersion } : {}),
      updateChannel: resolveConfiguredKitChannel(
        this.#ctx?.config.get().updateChannel,
        process.env,
      ),
      retireStale: true,
      ...(this.#options.platform ? { platform: this.#options.platform } : {}),
      ...(this.#options.arch ? { arch: this.#options.arch } : {}),
      ...(this.#options.kitPublicKeys
        ? { publicKeys: this.#options.kitPublicKeys }
        : {}),
    });
    if (!effective.source || signal.aborted) return;
    const startedAt = Date.now();
    const tool = await ensureLocalmodelsTool(
      home,
      { signal },
      {
        source: effective.source,
        origin: effective.origin,
        ...(effective.origin === "bundled"
          ? { bundledArchivePath: bundledToolArchivePath(distributionFile) }
          : {}),
        fetcher: followHttps(this.#options.fetch ?? fetch),
      },
    );
    if (signal.aborted) return;
    const stateDirectory = localmodelsStateDirectory(home);
    const baseDirectory = localmodelsBaseDirectory(home);
    await privateDirectory(stateDirectory);
    await privateDirectory(baseDirectory);
    if (signal.aborted) return;
    const record = await this.#readRecord();
    if (
      signal.aborted ||
      this.#recoverySuspendCount > 0 ||
      this.#beforeResumeBlocked
    ) {
      return;
    }
    const currentConfig = this.#ctx?.config.get();
    if (
      !this.#ctx ||
      !currentConfig ||
      record?.home !== home ||
      currentConfig.serverUrl === undefined ||
      !sameOrigin(currentConfig.serverUrl, record.origin) ||
      !currentConfig.computerId
    ) {
      return;
    }
    const nextEnvironment = {
      ...(currentConfig.runtimeEnvironment ?? {}),
      ...localmodelsToolEnvironment({
        python: tool.python,
        moduleDirectory: tool.moduleDir,
        stateDirectory,
        baseDirectory,
      }),
    };
    const sameEnvironment = isDeepStrictEqual(
      currentConfig.runtimeEnvironment ?? {},
      nextEnvironment,
    );
    const repairedInPlace = sameEnvironment && tool.changed === true;
    this.#runtimeToolVerifiedByInstaller = true;
    if (sameEnvironment && !repairedInPlace) {
      return;
    }
    const version =
      effective.active?.manifest.version ?? effective.source.version;
    if (!sameEnvironment) {
      this.#ctx.config.update({ runtimeEnvironment: nextEnvironment });
    }
    this.#ctx.log.info("local_server.background_tool_ready", {
      sha256: effective.source.sha256.slice(0, 12),
      origin: effective.origin,
      ...(version ? { version } : {}),
      reason: effective.reason,
      retiredStale: effective.retiredStale,
      ...(repairedInPlace ? { repaired: true } : {}),
      ms: Date.now() - startedAt,
    });
    this.#ctx.bus.emit("computer.runtime");
  }

  // Reads the desktop instance's current origin from instance.json via the
  // shared validated loader, where the installer persists port moves as soon
  // as a taken port is reassigned.
  async #readInstanceOrigin(home: string): Promise<string | undefined> {
    try {
      const instance = await loadInstance({ name: LOCAL_INSTANCE, home });
      return instance ? parseServerUrl(instance.origin) : undefined;
    } catch {
      return undefined;
    }
  }

  // Reads the desktop instance's current Runner Gateway URL from instance.json.
  async #readInstanceGatewayUrl(home: string): Promise<string | undefined> {
    try {
      const instance = await loadInstance({ name: LOCAL_INSTANCE, home });
      const port = instance?.source?.ports.nodeServices;
      return port === undefined ? undefined : localRunnerGatewayUrl(port);
    } catch {
      return undefined;
    }
  }

  // Keeps the enrolled desktop daemon pointed at this instance's Runner
  // Gateway when the installer reassigned node-services off a taken port.
  async #syncLocalGateway(
    home: string,
    origin: string,
    previous?: string,
  ): Promise<void> {
    const serverUrl = this.#ctx?.config.get().serverUrl;
    if (
      !serverUrl ||
      (!sameOrigin(serverUrl, origin) &&
        (!previous || !sameOrigin(serverUrl, previous)))
    )
      return;
    const gatewayUrl = await this.#readInstanceGatewayUrl(home);
    if (!gatewayUrl) return;
    this.#ctx
      ?.get<EnrollmentModule>("Enrollment")
      .syncLocalGatewayUrl(gatewayUrl);
  }

  // Kept in the default home, wherever the installation went.
  #recordFile(): string {
    return this.#desktopDirectory("local-server.json");
  }

  async #readRecord(): Promise<LocalRecord | undefined> {
    try {
      const value = JSON.parse(
        await readFile(this.#recordFile(), "utf8"),
      ) as Partial<LocalRecord>;
      return typeof value.repo === "string" && typeof value.origin === "string"
        ? {
            // Records from before the install location are in the default
            // home.
            home:
              typeof value.home === "string" && path.isAbsolute(value.home)
                ? value.home
                : this.#options.home,
            repo: value.repo,
            origin: value.origin,
            ...(typeof value.version === "string"
              ? { version: value.version }
              : {}),
          }
        : undefined;
    } catch {
      return undefined;
    }
  }

  async #writeRecord(record: LocalRecord): Promise<void> {
    await mkdir(this.#desktopDirectory(), { recursive: true, mode: 0o700 });
    // Written aside and moved into place: a record cut short by a power loss
    // would read as no installation while the window still points at it.
    const staged = `${this.#recordFile()}.${randomBytes(4).toString("hex")}.tmp`;
    try {
      await writeFile(staged, JSON.stringify(record), { mode: 0o600 });
      await renameRetrying(staged, this.#recordFile());
    } catch (error) {
      // Each failed write would otherwise leave one more staged file.
      await rm(staged, { force: true });
      throw error;
    }
  }
}

interface StageSourceOptions {
  readonly installerDirectory?: string;
  readonly reportProgress?: boolean;
  readonly silent?: boolean;
  readonly timingExtra?: Record<string, unknown>;
}

interface PreStagedSourceState {
  active: number;
  completed: boolean;
}

// What the desktop installed, so it can start the services again.
// dist/installer/native/runtime-<target>/manifest.json: an archive of the
// services (or on macOS a folder) plus the pinned Node.js metadata (shared
// with Computer tools, or legacy archive / folder copy).
interface BundledRuntime {
  target: string;
  sourceArchiveSha256: string;
  layout?: "archive" | "directory";
  archive?: { file: string; sha256: string; bytes?: number };
  // runtime/files.json, when the services are a folder.
  directory?: { file: string; sha256: string };
  // The shared Computer tools binary, or a legacy release archive / folder copy.
  node?: {
    version?: string;
    shared?: boolean;
    binary?: string;
    file?: string;
    sha256: string;
    bytes?: number;
  };
}

// The bundled services' native packages need this glibc or newer, like the
// PostgreSQL build: Ubuntu 22.04, Debian 12.
const MIN_GLIBC = "2.35";

// The oldest macOS every binary Linger runs on a Mac starts on: the bundled
// PostgreSQL and LiveKit's ffmpeg are built for 14.0 (Node.js 26 for 13.5,
// Electron for 13.0). packaging/mac/package.py writes the same value as
// LSMinimumSystemVersion.
export const MIN_MACOS = "14.0";

const atLeast = (version: string, minimum: string): boolean => {
  const [major = 0, minor = 0] = version.split(".").map(Number);
  const [wantMajor = 0, wantMinor = 0] = minimum.split(".").map(Number);
  return major !== wantMajor ? major > wantMajor : minor >= wantMinor;
};

// The single JSON line `installer.js --resume` prints.
interface ResumeOutcome {
  code: number;
  message: string;
  details?: {
    source?: unknown;
    origin?: unknown;
    code?: unknown;
    causeCode?: unknown;
    reasons?: unknown;
    // Why a saved BYOK source's gateway did not come back: `{ code, message }`.
    byokGateway?: unknown;
    // Why local models did not come back on resume: `{ code, message, reasons? }`.
    localModelsDegraded?: unknown;
  };
  runtime?: InstanceRuntime;
  // Resume stderr is not piped (detached services could hold it open), so
  // the runtime lookup's stage timings ride in the outcome instead.
  runtimeLookupTimings?: unknown;
  // Warm/cold resume breakdown from installer.js --resume, when reported.
  resumeTimings?: unknown;
}

interface RuntimeLookupTimingFields {
  config_ms: number;
  runtime_ms: number;
  local_models_ms: number;
  tool_ms: number;
  total_ms: number;
}

interface ResumeTimingFields {
  path: "warm" | "cold";
  probe_ms: number;
  total_ms: number;
  restore_local_models_ms?: number;
  restore_byok_gateway_ms?: number;
  cold_start_ms?: number;
}

function nonNegativeFinite(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? value
    : undefined;
}

// The installer's resume stage timings, or undefined unless the required
// fields have valid shapes; older installers omit this completely.
function resumeTimingFields(value: unknown): ResumeTimingFields | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value))
    return undefined;
  const {
    path: resumePath,
    probeMs,
    totalMs,
    restoreLocalModelsMs,
    restoreByokGatewayMs,
    coldStartMs,
  } = value as Record<string, unknown>;
  if (resumePath !== "warm" && resumePath !== "cold") return undefined;
  const probe = nonNegativeFinite(probeMs);
  const total = nonNegativeFinite(totalMs);
  if (probe === undefined || total === undefined) return undefined;
  const restoreLocalModels = nonNegativeFinite(restoreLocalModelsMs);
  const restoreByokGateway = nonNegativeFinite(restoreByokGatewayMs);
  const coldStart = nonNegativeFinite(coldStartMs);
  return {
    path: resumePath,
    probe_ms: probe,
    total_ms: total,
    ...(restoreLocalModels !== undefined
      ? { restore_local_models_ms: restoreLocalModels }
      : {}),
    ...(restoreByokGateway !== undefined
      ? { restore_byok_gateway_ms: restoreByokGateway }
      : {}),
    ...(coldStart !== undefined ? { cold_start_ms: coldStart } : {}),
  };
}

// The installer's runtime lookup timings, or undefined unless every stage is
// a finite number; an older or newer installer must never fail the caller.
function runtimeLookupTimingFields(
  value: unknown,
): RuntimeLookupTimingFields | undefined {
  if (!value || typeof value !== "object") return undefined;
  const { config, runtime, localModels, tool, total } = value as Record<
    string,
    unknown
  >;
  const stages = [config, runtime, localModels, tool, total];
  if (!stages.every((ms) => typeof ms === "number" && Number.isFinite(ms)))
    return undefined;
  return {
    config_ms: config as number,
    runtime_ms: runtime as number,
    local_models_ms: localModels as number,
    tool_ms: tool as number,
    total_ms: total as number,
  };
}

// The installer's `installer.runtime_lookup_timings` stderr event as log
// fields, keyed on the event name rather than the line's wording.
function installerTimingEvent(
  line: string,
): (RuntimeLookupTimingFields & { instance?: string }) | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    return undefined;
  }
  if (!parsed || typeof parsed !== "object") return undefined;
  const { event, instance, timings } = parsed as Record<string, unknown>;
  if (event !== "installer.runtime_lookup_timings") return undefined;
  const fields = runtimeLookupTimingFields(timings);
  if (!fields) return undefined;
  return { ...(typeof instance === "string" ? { instance } : {}), ...fields };
}

function parseResumeOutcomeLine(line: string): ResumeOutcome | undefined {
  const trimmed = line.trim();
  if (!trimmed.startsWith("{")) return undefined;
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (
      parsed &&
      typeof parsed === "object" &&
      !Array.isArray(parsed) &&
      typeof (parsed as { code?: unknown }).code === "number" &&
      Number.isFinite((parsed as { code: number }).code)
    )
      return parsed as ResumeOutcome;
  } catch {
    // Ignore non-JSON lines from installer logs or detached grandchildren.
  }
  return undefined;
}

// Scans stdout lines in reverse for the last valid ResumeOutcome JSON object so
// trailing non-JSON log lines from detached grandchildren never break parsing.
function parseResumeOutcome(
  output: string,
  requireNewline = false,
): ResumeOutcome | undefined {
  const lines = output.split("\n");
  const end = requireNewline ? lines.length - 1 : lines.length;
  for (let index = end - 1; index >= 0; index--) {
    const outcome = parseResumeOutcomeLine(lines[index]!);
    if (outcome) return outcome;
  }
  return undefined;
}

interface LocalRecord {
  // The installer home.
  readonly home: string;
  readonly repo: string;
  readonly origin: string;
  // The version of the app that unpacked `repo`; a record without one was
  // written by an app older than any that reads it.
  readonly version?: string;
}

// This computer as the server's Local Computers list reports it.
export interface ReportedComputer {
  readonly computer_id?: string;
  readonly status?: string;
  readonly upgrade_required?: boolean;
  readonly runtimes?: readonly {
    readonly type?: string;
    readonly status?: string;
    readonly message?: string;
    readonly models?: readonly unknown[];
  }[];
  readonly workspace_grants?: readonly { readonly mode?: string }[];
}

const RUNTIME_NAMES: Record<string, string> = {
  codex: "Codex",
  claude: "Claude Code",
  pi: "Pi",
  antigravity: "Antigravity",
};

const RUNTIME_STATES: Record<string, string> = {
  not_installed: "not found on this computer",
  authentication_required: "not signed in",
  incompatible: "version not supported",
  error: "check failed",
  unknown: "not checked yet",
};

// Server-reported diagnostic explaining why TeamHub skipped or failed creating
// the Human's Another Me on GET /v0/tenants/{tenantId}/another-me.
export interface AnotherMePlacementRuntimeStatus {
  readonly type?: string;
  readonly status?: string;
  readonly model_count?: number;
  readonly message?: string;
}

export interface AnotherMePlacementBlocker {
  readonly reason?: string;
  readonly computer_id?: string;
  readonly runtimes?: readonly AnotherMePlacementRuntimeStatus[];
}

const anotherMeProgressMessage = (
  blocker: AnotherMePlacementBlocker | undefined,
): string => {
  switch (blocker?.reason) {
    case "no_online_computer":
      return "Waiting for this computer to connect…";
    case "computer_upgrade_required":
      return "Waiting for an updated Computer service…";
    case "no_writable_workspace_grant":
      return "Waiting for a writable workspace folder…";
    case "no_ready_runtime_with_models":
      return "Waiting for a signed-in AI runtime…";
    case "create_failed":
      return "Retrying Another Me setup…";
    default:
      return "Preparing your Another Me…";
  }
};

export const defaultWorkspaceGrantFailed = (
  failure: DefaultWorkspaceGrantFailure,
): string =>
  `Linger could not create its default workspace folder (${failure.directory}): ${failure.error.replace(/[.\s]+$/, "")}. Choose a writable folder in Linger Settings, then try again.`;

// Why setup gave up on the Another Me. The server creates it once this
// computer is online, shares a writable folder and reports a signed-in
// runtime with a model; `computer` is what the server last heard from this
// computer, undefined when it does not list it, null when the list could not
// be read.
export const computerServiceFailed = (reason: string): string =>
  `The Computer service on this computer cannot start: ${reason.replace(/[.\s]+$/, "")}. computer-daemon.log in the logs has details.`;

export function computerNotOnline(
  computer: ReportedComputer | undefined,
): string {
  if (!computer)
    return "This computer did not come online on Linger: the server does not list this computer. Choose Reconnect This Computer in the Linger tray menu, then try again.";
  if (computer.status !== "online")
    return "This computer did not come online on Linger: its Computer service is not connected. computer-daemon.log in the logs says why.";
  if (computer.upgrade_required)
    return "This computer's Computer service is too old for the server. Update Linger, then try again.";
  return "This computer did not come online on Linger.";
}

const formatMissingRuntimes = (
  runtimes: readonly {
    readonly type?: string;
    readonly status?: string;
    readonly message?: string;
  }[],
): string => {
  const found = runtimes.map((runtime) => {
    const name = RUNTIME_NAMES[runtime.type ?? ""] ?? runtime.type;
    const state =
      runtime.status === "ready"
        ? "signed in but reports no models"
        : (RUNTIME_STATES[runtime.status ?? ""] ?? runtime.status);
    return `${name}: ${state}${runtime.message ? ` (${runtime.message})` : ""}`;
  });
  return [
    "No signed-in AI runtime is reported by this computer.",
    ...(found.length ? [`It found ${found.join("; ")}.`] : []),
    "Install Codex or Claude Code and sign in to it in a terminal (codex login, or claude), then restart Linger and try again.",
  ].join(" ");
};

export const anotherMeMissing = (
  computer: ReportedComputer | undefined | null,
  timeoutMs: number,
  blocker?: AnotherMePlacementBlocker,
  defaultGrantFailure?: DefaultWorkspaceGrantFailure,
): string => {
  const minutes = Math.max(1, Math.round(timeoutMs / 60_000));
  const waited = `Your Another Me was not created after ${minutes} minute${minutes === 1 ? "" : "s"}. The server creates it once this computer is connected with a signed-in AI runtime (Codex, Claude Code or Pi).`;
  const reason = ((): string => {
    switch (blocker?.reason) {
      case "no_online_computer":
        return "The server sees this computer as offline: its Computer service is not connected. computer-daemon.log in the logs says why.";
      case "computer_upgrade_required":
        return "This computer's Computer service is too old for the server. Update Linger, then try again.";
      case "no_writable_workspace_grant":
        return defaultGrantFailure
          ? defaultWorkspaceGrantFailed(defaultGrantFailure)
          : "This computer shares no folder that agents can write to.";
      case "no_ready_runtime_with_models":
        return formatMissingRuntimes(
          blocker.runtimes?.length
            ? blocker.runtimes
            : (computer?.runtimes ?? []),
        );
      case "create_failed":
        return "This computer reports a signed-in runtime, but the server did not create the Another Me; the server log says why (another_me.create_failed).";
    }
    if (
      defaultGrantFailure &&
      (!computer ||
        !computer.workspace_grants?.some(
          (grant) => grant.mode === "workspace-write",
        ))
    )
      return defaultWorkspaceGrantFailed(defaultGrantFailure);
    if (computer === null)
      return "Linger could not read this computer's status from the server.";
    if (!computer)
      return "The server does not list this computer: it never connected, or it shares no folder with agents. Choose Reconnect This Computer in the Linger tray menu, then try again.";
    if (computer.status !== "online")
      return "The server sees this computer as offline: its Computer service is not connected. computer-daemon.log in the logs says why.";
    if (computer.upgrade_required)
      return "This computer's Computer service is too old for the server. Update Linger, then try again.";
    if (
      !computer.workspace_grants?.some(
        (grant) => grant.mode === "workspace-write",
      )
    )
      return "This computer shares no folder that agents can write to.";
    const runtimes = computer.runtimes ?? [];
    if (
      runtimes.some(
        (runtime) => runtime.status === "ready" && runtime.models?.length,
      )
    )
      return "This computer reports a signed-in runtime, but the server did not create the Another Me; the server log says why (another_me.create_failed).";
    return formatMissingRuntimes(runtimes);
  })();
  return `${waited}\n${reason}`;
};

interface Job {
  readonly runtime?: InstanceRuntime;
  readonly setupChoice?: string;
  readonly localModel?: string;
  readonly id: string;
  readonly instance: string;
  readonly state: string;
  readonly createdAt: string;
  readonly preparation?: string;
  readonly stage?: string;
  readonly message?: string;
  readonly origin?: string;
  readonly errorCode?: string;
  readonly errorCauseCode?: string;
  readonly errorReasons?: readonly string[];
  // How much GPU memory was free and needed when that stopped the local model.
  readonly errorGpuMemory?: GpuMemoryShortfall;
  // The deployment the installer asks to approve before a local model.
  readonly localModelsPlan?: { readonly planId: string };
  readonly stages: readonly {
    readonly id: string;
    readonly state: string;
    readonly progress?: {
      readonly completed: number;
      readonly total?: number;
      readonly unit?: string;
      readonly bytesPerSecond?: number;
      readonly partial?: boolean;
      readonly subject?: SetupTransferSubject;
      readonly name?: string;
    };
  }[];
}

// Where each installer stage sits among the steps the setup page shows, as
// the share of that step it starts and ends at.
const STAGES: Record<string, readonly [LocalServerStep, number, number]> = {
  preflight: ["download", 0.1, 0.2],
  release: ["download", 0.2, 0.3],
  images: ["download", 0.3, 1],
  runtime: ["services", 0, 0.25],
  services: ["services", 0.25, 1],
  account: ["workspace", 0, 1],
  computer: ["workspace", 1, 1],
};

// Whether a server is ready to serve at an origin. When `ready` is true
// (default), probes /readyz first so a web host whose TeamHub or database
// upstream is down is not mistaken for ready, falling back to HEAD / when an
// older server returns 404. When `ready` is false, checks plain liveness at
// HEAD / so transient backend blips do not look like a removed installation.
async function answers(
  fetcher: typeof fetch,
  origin: string,
  timeoutMs = 1_000,
  options: { ready?: boolean; signal?: AbortSignal } = {},
): Promise<boolean> {
  const probeSignal = (ms: number): AbortSignal =>
    options.signal
      ? AbortSignal.any([AbortSignal.timeout(ms), options.signal])
      : AbortSignal.timeout(ms);
  if (options.ready === false) {
    try {
      const response = await fetcher(origin, {
        method: "HEAD",
        redirect: "manual",
        signal: probeSignal(timeoutMs),
      });
      await response.body?.cancel().catch(() => {});
      return true;
    } catch {
      return false;
    }
  }
  const startedAt = Date.now();
  try {
    const response = await fetcher(new URL("/readyz", origin).toString(), {
      method: "HEAD",
      redirect: "manual",
      signal: probeSignal(timeoutMs),
    });
    await response.body?.cancel().catch(() => {});
    if (response.ok) return true;
    if (response.status !== 404) return false;
  } catch {
    return false;
  }
  const remainingMs = Math.max(200, timeoutMs - (Date.now() - startedAt));
  try {
    const fallback = await fetcher(origin, {
      method: "HEAD",
      redirect: "manual",
      signal: probeSignal(remainingMs),
    });
    await fallback.body?.cancel().catch(() => {});
    return fallback.status < 500;
  } catch {
    return false;
  }
}

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]", "::1"]);
const ORPHANED_SERVER_PROBE_MS = 1_500;

const canonicalPath = (file: string): Promise<string> =>
  realpath(file).catch(() => path.resolve(file));

// Whether Desktop's saved server config belongs to a Desktop-managed local
// server rather than a remote team server or an external developer server.
export function isManagedLocalServerConfig(
  config: Pick<
    DesktopConfig,
    "serverUrl" | "localServer" | "preferredRuntime" | "runtimeEnvironment"
  >,
): boolean {
  if (!config.serverUrl) return false;
  let hostname: string;
  try {
    hostname = new URL(config.serverUrl).hostname.toLowerCase();
  } catch {
    return false;
  }
  if (!LOOPBACK_HOSTS.has(hostname)) return false;
  if (config.localServer === true) return true;
  if (config.localServer === false) return false;
  return Boolean(config.preferredRuntime || config.runtimeEnvironment);
}

// Done: services run and the owner exists. A runtime sign-in still missing
// is the setup page's own step.
const finished = (job: Job): boolean =>
  !!job.origin &&
  (job.state === "succeeded" ||
    (job.state === "waiting_user" &&
      job.errorCode === "RUNTIME_AUTH_REQUIRED"));

// The runtime has no sign-in on this computer. The desktop connects the
// Computer itself (--external-computer), so the job succeeds and only its
// runtime stage waits; an installation that connects one ends waiting with
// RUNTIME_AUTH_REQUIRED instead.
const signInRequired = (job: Job): boolean =>
  job.errorCode === "RUNTIME_AUTH_REQUIRED" ||
  job.stages.some(
    (stage) => stage.id === "runtime" && stage.state === "waiting_user",
  );

// Why a local model could not be deployed after all.
const LOCAL_MODEL_FAILURES = new Set([
  "LOCAL_MODELS_APPROVAL_REQUIRED",
  "LOCAL_MODELS_UNAVAILABLE",
  "LOCAL_MODELS_RECOVERY_REQUIRED",
  "GPU_SHARING_REVOCATION_FAILED",
]);

// What works from the start-failure page when the local model stops a
// restart: a restart applies the approved plan again, but only setup can
// approve a new one or switch the runtime.
const RESUME_REPLAN_ACTION =
  "Set Up Again to review a new plan or choose another AI runtime.";
const RESUME_ACTIONS: Record<string, string> = {
  LOCAL_MODELS_RECOVERY_REQUIRED:
    "Try Again to apply the approved local model plan again, or Set Up Again to review a new plan or choose another AI runtime.",
  LOCAL_MODELS_APPROVAL_REQUIRED:
    "Set Up Again to review the local model plan or choose another AI runtime.",
};
// Upstream stack guard codes where re-applying the same saved plan without
// replanning cannot succeed (for example after a localmodels kit or catalog
// update, or when the saved plan no longer fits).
const REPLAN_ONLY_CAUSES = new Set([
  "STACK_REPLAN_FAILED",
  "STACK_PLAN_CHANGED",
  "STACK_APPROVAL_MISMATCH",
  "STACK_PLAN_INVALID",
]);
// Upstream apply failures where re-applying the same approved plan resumes
// interrupted downloads or component setup without replanning over the network.
// Low free GPU memory is not one: the GPU is still busy a moment later, and a
// new plan can pick a model that fits what is free now.
const RETRY_APPLY_CAUSES = new Set([
  "STACK_COMPONENT_FAILED",
  "STACK_APPLY_INTERRUPTED",
]);
// Upstream cause codes saying the graphics card lacks the memory the local
// model needs. A library refusal on a GPU pool (for example LOAD_NO_ROOM)
// says so through the job's errorGpuMemory instead; only these blame GPU
// memory.
const GPU_MEMORY_CAUSES = new Set([
  "INSUFFICIENT_VRAM",
  "VRAM_INSUFFICIENT",
  "STACK_VRAM_INSUFFICIENT",
]);
function gpuMemoryFailure(
  job: Pick<Job, "errorCauseCode" | "errorGpuMemory">,
): boolean {
  return (
    (!!job.errorCauseCode && GPU_MEMORY_CAUSES.has(job.errorCauseCode)) ||
    !!gpuMemoryShortfall(
      job.errorGpuMemory?.freeBytes,
      job.errorGpuMemory?.requiredBytes,
    )
  );
}
// The installer's job JSON is checked again before its counts are shown.
function gpuMemoryGuidance(shortfall: GpuMemoryShortfall | undefined): string {
  const counts = gpuMemoryShortfall(
    shortfall?.freeBytes,
    shortfall?.requiredBytes,
  );
  return `The graphics card doesn't have enough free memory for this local model${counts ? ` (${formatGpuMemoryShortfall(counts)})` : ""}. Close programs that use the GPU and try again, or choose another AI runtime.`;
}

// A failed installer job as an error; carries the installer's failing stage
// and structured error codes for diagnostics, plus low free GPU memory counts
// so the setup page says it in the person's language.
function installJobError(
  job: Pick<
    Job,
    | "stage"
    | "errorCode"
    | "errorCauseCode"
    | "errorReasons"
    | "errorGpuMemory"
    | "message"
  >,
): Error {
  const error = new Error(formatInstallJobFailure(job));
  const gpuMemory =
    (job.errorCode === "LOCAL_MODELS_UNAVAILABLE" ||
      job.errorCode === "LOCAL_MODELS_RECOVERY_REQUIRED") &&
    gpuMemoryFailure(job);
  const counts = gpuMemoryShortfall(
    job.errorGpuMemory?.freeBytes,
    job.errorGpuMemory?.requiredBytes,
  );
  const metadata: {
    code?: LocalServerFailure;
    gpuMemory?: GpuMemoryShortfall;
    installerStage?: string;
    installerErrorCode?: string;
    installerErrorCauseCode?: string;
  } = {};
  if (gpuMemory) {
    metadata.code = "local_model_gpu_memory";
    if (counts) metadata.gpuMemory = counts;
  }
  if (job.stage) metadata.installerStage = job.stage;
  if (job.errorCode) metadata.installerErrorCode = job.errorCode;
  if (job.errorCauseCode) metadata.installerErrorCauseCode = job.errorCauseCode;
  return Object.keys(metadata).length > 0
    ? Object.assign(error, metadata)
    : error;
}

// Formats a failed installer job into user-facing guidance based on its
// structured error code, cause code, and reason codes so Hub/disk/GPU
// failures, interrupted downloads, and repairable setup/verification errors
// report accurate guidance without blaming memory or hardware incompatibility.
export function formatInstallJobFailure(
  job: Pick<
    Job,
    | "errorCode"
    | "errorCauseCode"
    | "errorReasons"
    | "errorGpuMemory"
    | "message"
  >,
): string {
  const detail = job.message
    ? normalizeFailurePunctuation(job.message)
    : undefined;
  const suffix = detail ? ` (${detail})` : "";
  const gpuMemory = gpuMemoryFailure(job);
  if (job.errorCode === "LOCAL_MODELS_UNAVAILABLE") {
    if (gpuMemory) return `${gpuMemoryGuidance(job.errorGpuMemory)}${suffix}`;
    switch (job.errorCauseCode) {
      case "HUB_UNREACHABLE":
        return `Couldn't reach the model download service to prepare the local model. Check your internet connection or proxy settings and try again, or choose another AI runtime.${suffix}`;
      case "DISK_INSUFFICIENT":
        return `This computer doesn't have enough free disk space for the local model. Free up disk space, or choose another AI runtime, and try again.${suffix}`;
      case "PORT_PROBE_FAILED":
        return `Couldn't check whether the local ports the local model needs are free. Wait a moment and try again.${suffix}`;
      case "PORTS_IN_USE":
        return `Some local ports the local model needs are in use. Close the programs using them and try again.${suffix}`;
      case "GPU_CONFLICT":
      case "STACK_PLAN_FAILED":
        return `This computer can't run the local model right now. Choose another AI runtime and try again.${suffix}`;
      default:
        // MEMORY_INSUFFICIENT, or an older localmodels kit that emits no
        // structured stack-plan error code.
        return `This computer can't run the local model right now. Close other programs to free memory, or choose another AI runtime, and try again.${suffix}`;
    }
  }
  const notReady = localModelNotReadyMessage(job.errorReasons);
  if (job.errorCode === "LOCAL_MODELS_RECOVERY_REQUIRED") {
    if (
      !notReady &&
      job.errorCauseCode &&
      RETRY_APPLY_CAUSES.has(job.errorCauseCode)
    )
      return `Local model download or setup was interrupted. Check your internet connection and try again, or choose another AI runtime.${suffix}`;
    // The installer's message carries the localmodels tool's own reason, and
    // the cause code names it; both stay so a failure can be diagnosed.
    const cause = job.errorCauseCode;
    const details = detail
      ? ` Details${cause ? ` (${cause})` : ""}: ${detail}`
      : cause
        ? ` Details: ${cause}`
        : "";
    const guidance = gpuMemory
      ? gpuMemoryGuidance(job.errorGpuMemory)
      : "Try again, or choose another AI runtime.";
    return `${notReady ?? "The local model service didn't start or couldn't be verified."} ${guidance}${details}`;
  }
  if (LOCAL_MODEL_FAILURES.has(job.errorCode ?? "")) {
    return `${notReady ? `${notReady} ` : ""}This computer can't run the local model right now. Choose another AI runtime and try again.${!notReady ? suffix : ""}`;
  }
  return detail || "The installation stopped";
}

// Why the local model stack was not ready, by the reason code localmodels'
// setup binding gives.
const LOCAL_MODEL_NOT_READY: Record<string, string> = {
  "pi-extensions-unavailable":
    "The local model's Pi can't load extensions, which every Linger run needs.",
  "deployment-unavailable": "The local model service isn't running.",
  "acceptance-unavailable": "The local model stack hasn't passed its checks.",
  "gateway-ownership": "The local model gateway isn't running.",
  "gateway-unavailable": "The local model gateway isn't running.",
  "pi-model-unavailable": "Pi can't reach the local model.",
  "pi-config-changed": "Pi's settings changed while they were checked.",
  "plan-invalid": "The approved local model plan can't be read.",
  "binding-unavailable": "The local model stack couldn't be checked.",
};

function localModelNotReadyMessage(reasons: unknown): string | undefined {
  if (!Array.isArray(reasons)) return undefined;
  const code = reasons.find(
    (item): item is string =>
      typeof item === "string" && Object.hasOwn(LOCAL_MODEL_NOT_READY, item),
  );
  return code ? LOCAL_MODEL_NOT_READY[code] : undefined;
}

export interface Reconnect {
  readonly windowMs: number;
  readonly maxBackoffMs: number;
}

const RECONNECT: Reconnect = { windowMs: 60_000, maxBackoffMs: 5_000 };
// The runtime lookup runs a harness status probe (120 s at most) with
// private folder and pinned tool checks around it; on Windows each of those
// is a PowerShell ACL request of up to 30 s, so a slow machine takes a few
// minutes and the worst case of every inner limit stays near seven. The
// installer runs one lookup per instance and keeps its answer, so waiting
// costs nothing and asking again joins it. This limit only ends a lookup
// that has stopped making progress; it is not a performance budget.
export const RUNTIME_LOOKUP_LIMIT_MS = 10 * 60_000;
// When the setup page starts saying what the bar is waiting on.
export const RUNTIME_LOOKUP_HINT_MS = 15_000;

const FAILURES: ReadonlySet<string> = new Set<LocalServerFailure>([
  "runtime_lookup_timed_out",
  "runtime_lookup_unreachable",
  "installer_unreachable",
  "local_model_gpu_memory",
]);
const localServerFailure = (code: unknown): LocalServerFailure | undefined =>
  typeof code === "string" && FAILURES.has(code)
    ? (code as LocalServerFailure)
    : undefined;

const TRANSIENT_CODES = new Set([
  "ECONNRESET",
  "ECONNREFUSED",
  "EPIPE",
  "ETIMEDOUT",
  "UND_ERR_SOCKET",
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_CLOSED",
  // fetch stops waiting for response headers after 300 s; the installer may
  // still be working on the answer.
  "UND_ERR_HEADERS_TIMEOUT",
]);

// The code of a transport failure worth retrying, found on the error or its
// causes; undefined for anything else, HTTP and JSON errors included.
const transientCode = (error: unknown): string | undefined => {
  for (let at = error, depth = 0; at && depth < 5; depth++) {
    if (!(at instanceof Error)) return undefined;
    // The per-request timeout; the caller's own abort is ruled out before.
    if (at.name === "TimeoutError" || at.name === "AbortError") return at.name;
    const code = (at as { code?: unknown }).code;
    if (typeof code === "string" && TRANSIENT_CODES.has(code)) return code;
    at = at.cause;
  }
  return undefined;
};

// The desktop is the installer's only client here: it starts the job and
// follows it, and nothing of the installer UI is shown.
export class InstallerApi {
  readonly #origin: string;
  readonly #fetch: typeof fetch;
  readonly #pollMs: number;
  readonly #log: Logger | undefined;
  readonly #reconnect: Reconnect;
  #cookie = "";

  private constructor(
    origin: string,
    fetcher: typeof fetch,
    pollMs: number,
    log: Logger | undefined,
    reconnect: Reconnect,
  ) {
    this.#origin = origin;
    this.#fetch = fetcher;
    this.#pollMs = pollMs;
    this.#log = log;
    this.#reconnect = reconnect;
  }

  // Exchanges the one-time token in the launcher URL for a session.
  static async open(
    url: string,
    fetcher: typeof fetch,
    pollMs: number,
    log?: Logger,
    reconnect: Reconnect = RECONNECT,
  ): Promise<InstallerApi> {
    const target = new URL(url);
    const token = new URLSearchParams(target.hash.slice(1)).get("token");
    if (!token) throw new Error("The installer did not provide a sign-in link");
    const api = new InstallerApi(
      target.origin,
      fetcher,
      pollMs,
      log,
      reconnect,
    );
    const response = await api.#call("/api/session", { token });
    if (!response.ok)
      throw new Error(`The installer refused the session (${response.status})`);
    const session = response.headers
      .getSetCookie()
      .map(parseSetCookie)
      .find((cookie) => cookie?.name === "linger_installer_session");
    if (!session) throw new Error("The installer did not open a session");
    api.#cookie = `${session.name}=${session.value}`;
    return api;
  }

  // Runs the installation for the plan, or follows the one already running,
  // and resolves once the local server is up.
  // `fresh` installs again for a runtime chosen since.
  async run(
    plan: LocalServerPlan,
    signal: AbortSignal,
    onStep: (
      step: LocalServerStep,
      share: number,
      message: string,
      transfer?: Transfer,
      installerStage?: string,
    ) => void,
    fresh = false,
    onOriginReady?: (origin: string) => void,
  ): Promise<{
    readonly origin: string;
    readonly signInRequired: boolean;
    readonly setupChoice?: string;
    readonly runtime?: InstanceRuntime;
  }> {
    const pollStartedAt = Date.now();
    const { items } = await this.#json<{ items: Job[] }>("/api/jobs");
    const latest = items
      .filter((item) => item.instance === LOCAL_INSTANCE && !item.preparation)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0];
    let job: Job;
    if (
      !fresh &&
      latest &&
      // A job for another choice is the person's earlier answer: after a quit
      // part way through the local model download, choosing a subscription
      // must not follow that download. The installer replaces it.
      runsPlan(latest, plan) &&
      (["queued", "running"].includes(latest.state) ||
        // A finished one only while its instance is still there; its data
        // may have been removed since. Its services must still run too: after
        // the app or the computer stopped part way through setup, a new job
        // starts them again.
        (finished(latest) &&
          (await this.#call(`/api/instances/${LOCAL_INSTANCE}/login`)).ok &&
          (await answers(this.#fetch, latest.origin!))))
    )
      job = latest;
    else {
      // The installer answers a new request with a job still waiting for
      // the person, so an attempt that stopped there would be handed back,
      // failed as it ended, on every later attempt.
      if (latest?.state === "waiting_user")
        await this.#json(
          `/api/jobs/${encodeURIComponent(latest.id)}/cancel`,
          {},
        );
      const setupChoice = plan.byok
        ? plan.byok.runtime
        : plan.runtime === "local"
          ? "local-models"
          : plan.runtime === "recommended"
            ? await this.#json<{ recommendation?: string }>("/api/setup").then(
                recommended,
                // Inspection probes GPUs and model tools; when it cannot run,
                // Codex is the runtime that needs nothing on this computer.
                () => "codex",
              )
            : plan.runtime;
      const linkedRuntimes =
        setupChoice === "codex" ||
        setupChoice === "claude" ||
        setupChoice === "antigravity"
          ? (plan.linkedRuntimes ?? []).filter(
              (runtime) => runtime !== setupChoice,
            )
          : [];
      job = await this.#json<Job>("/api/jobs", {
        instance: LOCAL_INSTANCE,
        ...(setupChoice ? { setupChoice } : {}),
        ...(setupChoice === "local-models" && plan.localModel
          ? { localModel: plan.localModel }
          : {}),
        ...(plan.byok ? { byok: plan.byok } : {}),
        ...(linkedRuntimes.length ? { linkedRuntimes } : {}),
      });
    }
    // The person chose the local model after seeing what it needs, so its
    // deployment plan is approved here; once, against a plan that keeps
    // changing. An interrupted deployment resumes the approved plan once before
    // giving up; a stale or incompatible saved plan replans once.
    let approved: string | undefined;
    let retriedApply = false;
    let replanned = false;
    // The failure a replan was asked for; it stays the reason when the replan
    // only offers the plan that just failed.
    let replanCause: Job | undefined;
    let originLookupStarted = false;
    let notifiedOrigin = false;
    const notifyOrigin = (origin: string): void => {
      if (notifiedOrigin) return;
      notifiedOrigin = true;
      onOriginReady?.(origin);
    };
    // Where the bar last stood, kept while the installer cannot be reached.
    let shown: [LocalServerStep, number] | undefined;
    for (;;) {
      signal.throwIfAborted();
      const at = job.stage ? STAGES[job.stage] : undefined;
      if (at) {
        const current = job.stage;
        const stage = job.stages.find((item) => item.id === current);
        const counter = stage?.progress;
        // Native services report readiness only in the message ("2/4 ready").
        const ready = /\((\d+)\/(\d+) ready\)/.exec(job.message ?? "");
        const part =
          stage?.state === "succeeded" || stage?.state === "skipped"
            ? 1
            : counter?.total
              ? counter.completed / counter.total
              : ready
                ? Number(ready[1]) / Math.max(1, Number(ready[2]))
                : 0;
        // A byte counter on the running step is a transfer to show: with
        // its size, or without one when the installer says what it is (a
        // Harness download can come without a size).
        const bytes =
          stage?.state === "running" &&
          counter?.unit === "bytes" &&
          (counter.total || counter.subject)
            ? counter
            : undefined;
        shown = [at[0], at[1] + (at[2] - at[1]) * part];
        onStep(
          shown[0],
          shown[1],
          job.message ?? "",
          bytes && {
            completed: bytes.completed,
            total: bytes.total,
            ...(bytes.bytesPerSecond !== undefined
              ? { bytesPerSecond: bytes.bytesPerSecond }
              : {}),
            ...(bytes.partial ? { partial: true } : {}),
            ...(bytes.subject ? { subject: bytes.subject } : {}),
            ...(bytes.subject === "harness" &&
            bytes.name &&
            /^(codex|claude|pi)$/.test(bytes.name)
              ? { name: bytes.name }
              : {}),
          },
          job.stage,
        );
      }
      if (finished(job)) {
        const live = job === latest ? undefined : job;
        return {
          origin: job.origin!,
          signInRequired: signInRequired(job),
          setupChoice: live?.runtime?.setupChoice ?? live?.setupChoice,
          runtime: live?.runtime,
        };
      }
      if (
        onOriginReady &&
        !originLookupStarted &&
        job.stages.some(
          (stage) =>
            (stage.id === "services" && stage.state === "succeeded") ||
            (stage.id === "account" &&
              (stage.state === "running" || stage.state === "succeeded")),
        )
      ) {
        originLookupStarted = true;
        const jobOrigin =
          typeof job.origin === "string"
            ? parseServerUrl(job.origin)
            : undefined;
        if (jobOrigin) {
          notifyOrigin(jobOrigin);
        } else {
          void this.instanceOrigin()
            .then((origin) => {
              if (origin && !signal.aborted) notifyOrigin(origin);
            })
            .catch(() => undefined);
        }
      }
      const planId = job.localModelsPlan?.planId;
      if (
        job.state === "waiting_user" &&
        job.errorCode === "LOCAL_MODELS_APPROVAL_REQUIRED" &&
        plan.runtime === "local" &&
        planId &&
        planId !== approved
      ) {
        approved = planId;
        replanCause = undefined;
        onStep(
          "services",
          0,
          "Deploying the local model",
          undefined,
          "runtime",
        );
        job = await this.#json<Job>(
          `/api/jobs/${encodeURIComponent(job.id)}/retry`,
          { localModelsApproval: planId },
        );
        continue;
      }
      if (
        job.state === "waiting_user" &&
        job.errorCode === "LOCAL_MODELS_RECOVERY_REQUIRED" &&
        plan.runtime === "local" &&
        !job.errorReasons?.includes("binding-unavailable")
      ) {
        const retryableApply =
          !!job.errorCauseCode && RETRY_APPLY_CAUSES.has(job.errorCauseCode);
        if (approved && !retriedApply && retryableApply) {
          retriedApply = true;
          onStep(
            "services",
            0,
            "Deploying the local model",
            undefined,
            "runtime",
          );
          job = await this.#json<Job>(
            `/api/jobs/${encodeURIComponent(job.id)}/retry`,
            { localModelsApproval: approved },
          );
          continue;
        }
        if (!replanned && !(retriedApply && retryableApply)) {
          replanned = true;
          replanCause = job;
          onStep(
            "services",
            0,
            "Deploying the local model",
            undefined,
            "runtime",
          );
          job = await this.#json<Job>(
            `/api/jobs/${encodeURIComponent(job.id)}/retry`,
            { localModelsReplan: true },
          );
          continue;
        }
      }
      if (!["queued", "running"].includes(job.state))
        throw installJobError(
          replanCause &&
            job.errorCode === "LOCAL_MODELS_APPROVAL_REQUIRED" &&
            planId === approved
            ? replanCause
            : job,
        );
      await delay(pollDelayMs(pollStartedAt, this.#pollMs), undefined, {
        signal,
      });
      job = await this.#poll(job.id, signal, () => {
        if (shown)
          onStep(
            shown[0],
            shown[1],
            "Reconnecting to the installer…",
            undefined,
            job.stage,
          );
      });
    }
  }

  // Stops the desktop installation's job still running or waiting, as
  // when setup leaves the local model for another source or the app quits.
  async cancelActive(signal?: AbortSignal): Promise<void> {
    const { items } = await this.#json<{ items: Job[] }>(
      "/api/jobs",
      undefined,
      "GET",
      signal,
    );
    for (const job of items)
      if (
        job.instance === LOCAL_INSTANCE &&
        !job.preparation &&
        ["queued", "running", "waiting_user"].includes(job.state)
      )
        await this.#json(
          `/api/jobs/${encodeURIComponent(job.id)}/cancel`,
          {},
          "POST",
          signal,
        );
  }

  // Reads the job again. The read is idempotent, so a dropped connection is
  // retried for a while: the job keeps running in the installer either way.
  async #poll(
    id: string,
    signal: AbortSignal,
    onReconnect: () => void,
  ): Promise<Job> {
    let since: number | undefined;
    let wait = this.#pollMs;
    for (let attempt = 1; ; attempt++) {
      try {
        return await this.#json<Job>(`/api/jobs/${encodeURIComponent(id)}`);
      } catch (error) {
        if (signal.aborted) throw error;
        const code = transientCode(error);
        if (!code) throw error;
        this.#log?.warn("local_server.installer_unreachable", {
          stage: "poll_job",
          job_id: id,
          code,
          attempt,
        });
        since ??= Date.now();
        if (Date.now() - since >= this.#reconnect.windowMs)
          throw Object.assign(
            new Error("Couldn't reconnect to the installation.", {
              cause: error,
            }),
            { code: "installer_unreachable" },
          );
        onReconnect();
        await delay(wait, undefined, { signal });
        wait = Math.min(wait * 2, this.#reconnect.maxBackoffMs);
      }
    }
  }

  // Best-effort lookup of this instance's origin from GET /api/instances.
  async instanceOrigin(): Promise<string | undefined> {
    const { items } = await this.#json<{
      items?: { name?: unknown; origin?: unknown }[];
    }>("/api/instances");
    const entry = items?.find((item) => item?.name === LOCAL_INSTANCE);
    return typeof entry?.origin === "string"
      ? parseServerUrl(entry.origin)
      : undefined;
  }

  // The owner account the installer created for this instance.
  login(): Promise<{ readonly email: string; readonly password: string }> {
    return this.#json(`/api/instances/${LOCAL_INSTANCE}/login`);
  }

  // The runtime the installation set up, with the paths of its executable
  // and profile. The installer answers once its lookup ends, and asking
  // again joins the running one, so a dropped connection is asked again
  // like a job poll; only RUNTIME_LOOKUP_LIMIT_MS in all ends the wait.
  async runtime(signal: AbortSignal): Promise<InstanceRuntime> {
    const deadline = AbortSignal.timeout(RUNTIME_LOOKUP_LIMIT_MS);
    const either = AbortSignal.any([signal, deadline]);
    let since: number | undefined;
    let wait = this.#pollMs;
    for (let attempt = 1; ; attempt++) {
      try {
        return await this.#json(
          `/api/instances/${LOCAL_INSTANCE}/runtime`,
          undefined,
          "GET",
          either,
        );
      } catch (error) {
        if (signal.aborted) throw error;
        if (deadline.aborted)
          throw Object.assign(
            new Error(
              "Checking the AI runtime on this computer did not finish in time.",
              { cause: error },
            ),
            { code: "runtime_lookup_timed_out" },
          );
        const code = transientCode(error);
        if (!code) throw error;
        this.#log?.warn("local_server.installer_unreachable", {
          stage: "runtime",
          code,
          attempt,
        });
        // A lookup that outlasted fetch's wait for an answer is still
        // running in the installer: ask again at once to join it.
        if (code === "UND_ERR_HEADERS_TIMEOUT") continue;
        since ??= Date.now();
        if (Date.now() - since >= this.#reconnect.windowMs)
          throw Object.assign(
            new Error(
              "Lost the connection to the installer while checking the AI runtime.",
              { cause: error },
            ),
            { code: "runtime_lookup_unreachable" },
          );
        await delay(wait, undefined, { signal });
        wait = Math.min(wait * 2, this.#reconnect.maxBackoffMs);
      }
    }
  }

  // The runtime's sign-in: checks it, or with `start` begins the runtime's
  // own login (or gives it the code the vendor's page showed).
  cancelRuntimeLogin(): Promise<RuntimeLogin> {
    return this.#json(
      `/api/runtime-login?instance=${LOCAL_INSTANCE}`,
      undefined,
      "DELETE",
    );
  }

  runtimeLogin(
    start = false,
    code?: string,
    method?: RuntimeLoginMethod,
  ): Promise<RuntimeLogin> {
    return start
      ? this.#json("/api/runtime-login", {
          instance: LOCAL_INSTANCE,
          ...(code ? { code } : {}),
          ...(method ? { method } : {}),
        })
      : this.#json(`/api/runtime-login?instance=${LOCAL_INSTANCE}`);
  }

  #call(
    pathname: string,
    body?: unknown,
    method = body === undefined ? "GET" : "POST",
    signal = AbortSignal.timeout(60_000),
  ): Promise<Response> {
    return this.#fetch(new URL(pathname, this.#origin), {
      method,
      headers: {
        accept: "application/json",
        // The installer only takes writes from its own origin.
        origin: this.#origin,
        ...(this.#cookie ? { cookie: this.#cookie } : {}),
        ...(body === undefined ? {} : { "content-type": "application/json" }),
      },
      redirect: "error",
      signal,
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  }

  async #json<T>(
    pathname: string,
    body?: unknown,
    method?: string,
    signal?: AbortSignal,
  ): Promise<T> {
    const response = await this.#call(pathname, body, method, signal);
    if (!response.ok) {
      const error = (await response.json().catch(() => null)) as {
        code?: string;
        message?: string;
      } | null;
      throw Object.assign(
        new Error(
          error?.message || `The installer request failed (${response.status})`,
        ),
        {
          status: response.status,
          ...(typeof error?.code === "string" && error.code
            ? { code: error.code }
            : {}),
        },
      );
    }
    return (await response.json()) as T;
  }
}

const isTransientRuntimeLoginPollError = (error: unknown): boolean => {
  if (transientCode(error)) return true;
  let current: unknown = error;
  for (
    let depth = 0;
    depth < 4 && current && typeof current === "object";
    depth++
  ) {
    const value = current as {
      name?: unknown;
      code?: unknown;
      status?: unknown;
      cause?: unknown;
    };
    if (
      value.name === "TimeoutError" ||
      value.code === "COMMAND_TIMEOUT" ||
      value.code === "RUNTIME_LOGIN_TIMEOUT" ||
      value.status === 503 ||
      value.status === 504
    )
      return true;
    current = value.cause;
  }
  return false;
};

interface InstanceRuntime {
  readonly setupChoice?: string;
  readonly environment: Record<string, string>;
}

interface RuntimeLogin {
  readonly state: "idle" | "starting" | "waiting_user" | "ready" | "failed";
  readonly url?: string;
  readonly deviceCode?: string;
  readonly acceptsCode?: boolean;
  readonly browserCaptured?: boolean;
  readonly reason?: RuntimeLoginReason;
  readonly message?: string;
}

// The runtime an installation's setup choice runs; local models run on pi.
const isByokProtocol = (value: unknown): value is SetupByokProtocol =>
  value === "openai-chat" ||
  value === "openai-responses" ||
  value === "anthropic";

// The refusal the installer names in its startFailure line on stdout when
// it could not start (startFailureLine in apps/linger-installer).
const startRefusal = (output: string): WindowsPrivateRefusal | undefined => {
  for (const line of output.split("\n")) {
    if (!line.startsWith('{"startFailure"')) continue;
    try {
      const parsed = JSON.parse(line) as { startFailure?: unknown };
      return windowsPrivateRefusal(parsed.startFailure);
    } catch {
      return undefined;
    }
  }
  return undefined;
};
// The installer's own words when it failed with { ok: false, message }:
// localmodels names the address and HTTP status there.
const byokFailure = (out: Record<string, unknown>, fallback: string): string =>
  typeof out.message === "string" && out.message ? out.message : fallback;

function byokProxyTargetUrl(baseUrl: string | undefined): string | undefined {
  if (!baseUrl) return undefined;
  try {
    const parsed = new URL(baseUrl.trim());
    return parsed.protocol === "http:" || parsed.protocol === "https:"
      ? parsed.href
      : undefined;
  } catch {
    return undefined;
  }
}

const setupRuntime = (choice: string | undefined): LocalRuntime | undefined =>
  choice === "local-models"
    ? "pi"
    : choice === "codex" ||
        choice === "claude" ||
        choice === "pi" ||
        choice === "antigravity"
      ? choice
      : undefined;

// The installer's own pick; local models stand for the pi runtime.
const recommended = (report: { recommendation?: string }) =>
  report.recommendation === "local-models"
    ? "pi"
    : (report.recommendation ?? "codex");

// Whether the job installs what the plan asks for. The installer picks for
// "recommended", which never deploys the local model (see `recommended`).
// A job that names no choice used the saved one and is followed as before.
// A local model picked on the page must be the one the job installs.
const runsPlan = (job: Job, plan: LocalServerPlan): boolean =>
  !job.setupChoice ||
  (plan.runtime === "recommended"
    ? job.setupChoice !== "local-models"
    : job.setupChoice ===
        (plan.runtime === "local" ? "local-models" : plan.runtime) &&
      (plan.runtime !== "local" ||
        !plan.localModel ||
        job.localModel === plan.localModel));

// The picker's models from the installer's report, each checked; one that
// is malformed is left out rather than failing the check.
export function setupModelOptions(value: unknown): SetupModelOption[] {
  if (!Array.isArray(value)) return [];
  const count = (entry: unknown): entry is number =>
    typeof entry === "number" && Number.isFinite(entry) && entry >= 0;
  const label = (entry: unknown, max: number): entry is string =>
    typeof entry === "string" && entry.length > 0 && entry.length <= max;
  return value.slice(0, 200).flatMap((raw): SetupModelOption[] => {
    const row = (raw ?? {}) as Record<string, unknown>;
    if (
      !label(row.library, 200) ||
      !LIBRARY_MODEL_ID.test(row.library) ||
      !label(row.name, 120) ||
      typeof row.quant !== "string" ||
      row.quant.length > 60 ||
      !count(row.downloadBytes) ||
      !count(row.memoryBytes) ||
      typeof row.fits !== "boolean"
    )
      return [];
    const engine = parseSetupModelEnum(row.engine, SETUP_ENGINES);
    const engineDisplayName = parseSetupModelEnum(
      row.engineDisplayName,
      SETUP_ENGINE_DISPLAY_NAMES,
    );
    const fit = parseSetupModelEnum(row.fit, SETUP_FITS);
    const offloadMode = parseSetupModelEnum(
      row.offloadMode,
      SETUP_OFFLOAD_MODES,
    );
    const quantMethod = parseSetupModelEnum(
      row.quantMethod,
      SETUP_QUANT_METHODS,
    );
    const quantFidelity = parseSetupModelEnum(
      row.quantFidelity,
      SETUP_QUANT_FIDELITIES,
    );
    const reasons = parseRecommendationReasons(row.recommendationReasons);
    const baselineComparison = sanitizeBaselineComparison(
      row.baselineComparison,
    );
    return [
      {
        library: row.library,
        name: row.name,
        ...(label(row.displayName, 120)
          ? { displayName: row.displayName }
          : {}),
        ...(label(row.groupId, 120) && GROUP_ID_PATTERN.test(row.groupId)
          ? { groupId: row.groupId }
          : {}),
        quant: row.quant,
        ...(label(row.publisher, 80) ? { publisher: row.publisher } : {}),
        ...(label(row.family, 20) && /^[a-z0-9_-]+$/.test(row.family)
          ? { family: row.family }
          : {}),
        ...(row.featured === true ? { featured: true as const } : {}),
        ...(label(row.sourceOrg, 96) &&
        /^[a-z0-9][a-z0-9._-]*$/.test(row.sourceOrg)
          ? { sourceOrg: row.sourceOrg }
          : {}),
        ...(engine ? { engine } : {}),
        ...(label(row.engineLabel, 120)
          ? { engineLabel: row.engineLabel }
          : {}),
        ...(engineDisplayName ? { engineDisplayName } : {}),
        ...(count(row.hostRamBytes) && row.hostRamBytes > 0
          ? { hostRamBytes: row.hostRamBytes }
          : {}),
        ...(count(row.contextTokens) && row.contextTokens > 0
          ? { contextTokens: row.contextTokens }
          : {}),
        ...(fit ? { fit } : {}),
        ...(offloadMode ? { offloadMode } : {}),
        ...(typeof row.suitabilityRank === "number" &&
        Number.isSafeInteger(row.suitabilityRank) &&
        row.suitabilityRank >= 1
          ? { suitabilityRank: row.suitabilityRank }
          : {}),
        ...(row.bestForHost === true ? { bestForHost: true as const } : {}),
        ...(row.bestForTier === true ? { bestForTier: true as const } : {}),
        ...(quantMethod ? { quantMethod } : {}),
        ...(typeof row.bitsPerWeight === "number" &&
        Number.isFinite(row.bitsPerWeight) &&
        row.bitsPerWeight > 0 &&
        row.bitsPerWeight <= 32
          ? { bitsPerWeight: row.bitsPerWeight }
          : {}),
        ...(quantFidelity ? { quantFidelity } : {}),
        ...(reasons ? { recommendationReasons: reasons } : {}),
        ...(baselineComparison ? { baselineComparison } : {}),
        ...(count(row.quality) ? { quality: row.quality } : {}),
        ...(count(row.decodeTokS) ? { decodeTokS: row.decodeTokS } : {}),
        downloadBytes: row.downloadBytes,
        memoryBytes: row.memoryBytes,
        fits: row.fits,
        ...(count(row.needsMemoryBytes)
          ? { needsMemoryBytes: row.needsMemoryBytes }
          : {}),
        ...(row.tooLarge === true ? { tooLarge: true as const } : {}),
        ...(row.recommended === true ? { recommended: true as const } : {}),
        ...(row.role === "smartest" || row.role === "fastest"
          ? { role: row.role }
          : {}),
      },
    ];
  });
}

export interface SetCookie {
  readonly name: string;
  readonly value: string;
  readonly path?: string;
  readonly httpOnly: boolean;
  readonly secure: boolean;
  readonly sameSite?: "lax" | "strict" | "no_restriction";
  // Seconds since the epoch; absent for a session cookie.
  readonly expirationDate?: number;
}

export const parseSetCookie = (header: string): SetCookie | undefined => {
  const [pair = "", ...attributes] = header.split(";");
  const split = pair.indexOf("=");
  if (split <= 0) return undefined;
  const cookie: {
    -readonly [K in keyof SetCookie]: SetCookie[K];
  } = {
    name: pair.slice(0, split).trim(),
    value: pair.slice(split + 1).trim(),
    httpOnly: false,
    secure: false,
  };
  for (const attribute of attributes) {
    const [key = "", ...rest] = attribute.split("=");
    const value = rest.join("=").trim();
    switch (key.trim().toLowerCase()) {
      case "path":
        cookie.path = value;
        break;
      case "httponly":
        cookie.httpOnly = true;
        break;
      case "secure":
        cookie.secure = true;
        break;
      case "samesite":
        cookie.sameSite =
          value.toLowerCase() === "none"
            ? "no_restriction"
            : value.toLowerCase() === "strict"
              ? "strict"
              : "lax";
        break;
      case "max-age":
        cookie.expirationDate = Date.now() / 1000 + Number(value);
        break;
      case "expires":
        cookie.expirationDate ??= Date.parse(value) / 1000;
        break;
    }
  }
  return cookie;
};

export interface LocalAccount {
  readonly email: string;
  readonly password: string;
  // The private local-account.json it came from.
  readonly file: string;
}

// Reads an instance's owner account; a missing file says where it should be.
export async function readLocalAccount(root: string): Promise<LocalAccount> {
  try {
    return await readLocalLogin({ root });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    throw new Error(
      `The account file of Linger on this computer is missing (${path.join(root, "local-account.json")}).`,
      { cause: error },
    );
  }
}

// A sign-in the local server answered with an error status.
export class SignInRejectedError extends Error {
  readonly status: number;

  constructor(status: number) {
    super(`Signing in to Linger failed (${status})`);
    this.name = "SignInRejectedError";
    this.status = status;
  }
}

// What a person can do about a failed sign-in with this computer's account.
export const signInFailure = (
  error: unknown,
  mode: "password" | "local-identity" = "password",
): string => {
  if (error instanceof SignInRejectedError && error.status === 401)
    return mode === "local-identity"
      ? "Could not verify this computer's session with Linger. Log in with your email and password."
      : "The saved password no longer works. Log in with your email and password.";
  // fetch rejects with a TypeError when nothing answers, and with a
  // TimeoutError or AbortError when the answer takes too long. What answers
  // without proving it is this installation's server is not Linger either.
  if (
    error instanceof LocalServerUnverifiedError ||
    error instanceof TypeError ||
    (error instanceof Error &&
      (error.name === "TimeoutError" || error.name === "AbortError"))
  )
    return "Linger on this computer is not responding.";
  return error instanceof Error ? error.message : String(error);
};

// The installed server as the desktop checks it: the origin the window
// uses, TeamHub's own loopback address and the key only TeamHub and this
// computer's account hold.
export interface LocalServerIdentity {
  readonly origin: string;
  readonly teamhub: string;
  readonly key: Uint8Array;
}

// The installed server did not prove it is this installation's.
export class LocalServerUnverifiedError extends Error {
  // Says what failed, never with what.
  readonly reason: string;

  constructor(reason: string, options?: ErrorOptions) {
    super("Linger on this computer is not responding.", options);
    this.name = "LocalServerUnverifiedError";
    this.reason = reason;
  }
}

const unverifiedReason = (error: unknown): string =>
  error instanceof LocalServerUnverifiedError
    ? error.reason
    : error instanceof Error
      ? error.name
      : "unknown";

export const LOCAL_IDENTITY_TIMEOUT_MS = 5_000;

// Asks TeamHub to prove it holds this installation's identity key. The
// challenge goes to TeamHub's own port: a program on the web port could
// pass it on to a TeamHub still running, but whatever answers on TeamHub's
// port and holds the key is TeamHub.
export const proveLocalServer = async (
  server: LocalServerIdentity,
  fetcher: typeof fetch = fetch,
  timeoutMs = LOCAL_IDENTITY_TIMEOUT_MS,
): Promise<void> => {
  try {
    await proveLocalIdentity({
      url: new URL("/v0/local/identity", server.teamhub),
      origin: server.origin,
      key: server.key,
      signal: AbortSignal.timeout(timeoutMs),
      fetch: fetcher,
    });
  } catch (error) {
    if (error instanceof LocalIdentityError)
      throw new LocalServerUnverifiedError(error.reason, {
        cause: error.cause,
      });
    throw error;
  }
};

interface LocalSessionResponse {
  readonly cookies: readonly SetCookie[];
  readonly cookieHeader: string;
  readonly email?: string;
}

async function requestLocalSession(
  server: LocalServerIdentity,
  fetcher: typeof fetch = fetch,
): Promise<LocalSessionResponse> {
  await proveLocalServer(server, fetcher);
  const nonce = randomBytes(32).toString("base64url");
  const timestamp = Math.floor(Date.now() / 1000);
  const proof = localSessionProof(
    server.key,
    nonce,
    timestamp,
    server.origin,
  ).toString("base64url");
  const response = await fetcher(new URL("/v0/local/session", server.teamhub), {
    method: "POST",
    headers: {
      accept: "application/json",
      "content-type": "application/json",
      origin: server.origin,
    },
    body: JSON.stringify({ nonce, timestamp, proof }),
    redirect: "error",
    signal: AbortSignal.timeout(30_000),
  });
  if (!response.ok) {
    await response.body?.cancel();
    throw new SignInRejectedError(response.status);
  }
  const cookies = response.headers
    .getSetCookie()
    .map(parseSetCookie)
    .filter((cookie) => cookie !== undefined);
  const cookieHeader = cookies
    .flatMap((entry) => (entry.value ? [`${entry.name}=${entry.value}`] : []))
    .join("; ");
  let email: string | undefined;
  try {
    const payload = (await response.json()) as {
      identity?: { account?: { email?: unknown } };
    } | null;
    const candidate = payload?.identity?.account?.email;
    if (typeof candidate === "string" && candidate) {
      email = candidate;
    }
  } catch {
    // Older or minimal test fixtures may return an empty body.
  }
  return { cookies, cookieHeader, email };
}

// Signs in to the local server using the installation's shared identity key
// (POST /v0/local/session) without reading or transmitting the owner password.
export async function signInWithLocalIdentity(
  server: LocalServerIdentity,
  setCookie: (cookie: SetCookie) => Promise<void>,
  fetcher: typeof fetch = fetch,
): Promise<{ readonly email?: string }> {
  const { cookies, email } = await requestLocalSession(server, fetcher);
  if (!cookies.length) throw new Error("Signing in to Linger failed");
  for (const cookie of cookies) await setCookie(cookie);
  return { email };
}

// Queries the verified local TeamHub server for its current owner email using
// a short-lived local-identity session and immediately revokes that session.
export async function fetchLocalOwnerEmail(
  server: LocalServerIdentity,
  fetcher: typeof fetch = fetch,
): Promise<string | undefined> {
  let session: LocalSessionResponse;
  try {
    session = await requestLocalSession(server, fetcher);
  } catch (error) {
    if (error instanceof SignInRejectedError && error.status === 404) {
      return undefined;
    }
    throw error;
  }
  if (session.cookieHeader) {
    await fetcher(new URL("/v0/auth/logout", server.teamhub), {
      method: "POST",
      headers: {
        accept: "application/json",
        origin: server.origin,
        cookie: session.cookieHeader,
      },
      redirect: "error",
      signal: AbortSignal.timeout(15_000),
    })
      .then((res) => res.body?.cancel())
      .catch(() => undefined);
  }
  return session.email;
}

// Signs in to the local server with its owner and hands the session cookies
// to the app's web session; the password is never stored, and is sent only
// after the server proved it is this installation's TeamHub. Both requests
// go to TeamHub's own loopback port, the cookies to the window's origin.
export const signInWithPassword = async (
  server: LocalServerIdentity,
  email: string,
  password: string,
  setCookie: (cookie: SetCookie) => Promise<void>,
  fetcher: typeof fetch = fetch,
): Promise<void> => {
  await proveLocalServer(server, fetcher);
  const response = await fetcher(new URL("/v0/auth/login", server.teamhub), {
    method: "POST",
    headers: {
      accept: "application/json",
      "content-type": "application/json",
      origin: server.origin,
    },
    body: JSON.stringify({ identifier: email, password }),
    redirect: "error",
    signal: AbortSignal.timeout(30_000),
  });
  await response.body?.cancel();
  if (!response.ok) throw new SignInRejectedError(response.status);
  const cookies = response.headers
    .getSetCookie()
    .map(parseSetCookie)
    .filter((cookie) => cookie !== undefined);
  if (!cookies.length) throw new Error("Signing in to Linger failed");
  for (const cookie of cookies) await setCookie(cookie);
};

// Confirms that the installed TeamHub server accepts `email` and `password`
// before updating local-account.json after a Web settings password change, and
// immediately logs out the throwaway verification session.
async function verifyLocalPassword(
  server: LocalServerIdentity,
  email: string,
  password: string,
  fetcher: typeof fetch = fetch,
): Promise<void> {
  await proveLocalServer(server, fetcher);
  const response = await fetcher(new URL("/v0/auth/login", server.teamhub), {
    method: "POST",
    headers: {
      accept: "application/json",
      "content-type": "application/json",
      origin: server.origin,
    },
    body: JSON.stringify({ identifier: email, password }),
    redirect: "error",
    signal: AbortSignal.timeout(30_000),
  });
  await response.body?.cancel();
  if (!response.ok) throw new SignInRejectedError(response.status);
  const cookie = response.headers
    .getSetCookie()
    .flatMap((header) => {
      const entry = parseSetCookie(header);
      return entry?.value ? [`${entry.name}=${entry.value}`] : [];
    })
    .join("; ");
  if (cookie) {
    await fetcher(new URL("/v0/auth/logout", server.teamhub), {
      method: "POST",
      headers: { accept: "application/json", origin: server.origin, cookie },
      redirect: "error",
      signal: AbortSignal.timeout(10_000),
    })
      .then((logout) => logout.body?.cancel())
      .catch(() => undefined);
  }
}

// A password change TeamHub refused, with what the person can do about it.
export class PasswordChangeError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.name = "PasswordChangeError";
    this.status = status;
  }
}

// Changes the owner's password on the installed server: once the server
// proved it is this installation's TeamHub, a sign-in with the current
// password opens a session of its own (the app's web session is left
// alone), that session changes the password (POST /v0/account/password,
// which revokes every other session) and then logs out. Both passwords go
// only to TeamHub's own loopback port.
export const changeOwnerPassword = async (
  server: LocalServerIdentity,
  email: string,
  current: string,
  next: string,
  fetcher: typeof fetch = fetch,
): Promise<void> => {
  await proveLocalServer(server, fetcher);
  const post = (route: string, body?: unknown, cookie?: string) =>
    fetcher(new URL(route, server.teamhub), {
      method: "POST",
      headers: {
        accept: "application/json",
        origin: server.origin,
        ...(body !== undefined ? { "content-type": "application/json" } : {}),
        ...(cookie ? { cookie } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      redirect: "error",
      signal: AbortSignal.timeout(30_000),
    });
  const login = await post("/v0/auth/login", {
    identifier: email,
    password: current,
  });
  await login.body?.cancel();
  if (!login.ok) throw new SignInRejectedError(login.status);
  const cookie = login.headers
    .getSetCookie()
    .flatMap((header) => {
      const entry = parseSetCookie(header);
      return entry?.value ? [`${entry.name}=${entry.value}`] : [];
    })
    .join("; ");
  if (!cookie) throw new Error("Signing in to Linger failed");
  try {
    const answer = await post(
      "/v0/account/password",
      { current_password: current, new_password: next },
      cookie,
    );
    if (answer.status === 204) return;
    let code: unknown;
    try {
      code = ((await answer.json()) as { error?: { code?: unknown } })?.error
        ?.code;
    } catch {
      code = undefined;
    }
    throw new PasswordChangeError(
      answer.status,
      answer.status === 400 && code === "INVALID_CURRENT_PASSWORD"
        ? "The saved password no longer works. Log in with your email and password."
        : answer.status === 400
          ? "Use 8–256 characters without control characters."
          : answer.status === 429
            ? "Too many password changes. Try again in a few minutes."
            : answer.status === 401
              ? "The saved password no longer works. Log in with your email and password."
              : `Couldn't change the password (${answer.status}).`,
    );
  } finally {
    // The session opened for the change is not kept.
    await post("/v0/auth/logout", undefined, cookie)
      .then((response) => response.body?.cancel())
      .catch(() => undefined);
  }
};

// Release assets redirect to a CDN; the digest, not the host, is what is
// trusted, but every hop stays on HTTPS.
export const followHttps =
  (fetcher: typeof fetch): typeof fetch =>
  async (input, init) => {
    let url = new URL(input instanceof Request ? input.url : String(input));
    for (let hop = 0; hop < 5; hop++) {
      const response = await fetcher(url, { ...init, redirect: "manual" });
      const location = response.headers.get("location");
      if (response.status < 300 || response.status >= 400 || !location)
        return response;
      await response.body?.cancel();
      url = new URL(location, url);
      if (url.protocol !== "https:")
        throw new Error("Download redirected away from HTTPS");
    }
    throw new Error("Too many download redirects");
  };

// The folder a picked one installs into: the folder itself when it is empty
// or already holds Linger, else a Linger folder inside it.
export const installLocation = async (picked: string): Promise<string> => {
  const entries = await readdir(picked).catch(() => [] as string[]);
  return entries.every((entry) => entry.startsWith(".")) ||
    entries.includes("instances") ||
    entries.includes("installer")
    ? picked
    : path.join(picked, "Linger");
};

// Walks up from `directory` to the nearest existing directory without creating
// anything; undefined for non-absolute paths or when the root does not exist.
const nearestExistingDirectory = async (
  directory: string,
): Promise<string | undefined> => {
  if (!path.isAbsolute(directory)) return undefined;
  let existing = directory;
  while (!(await isDirectory(existing))) {
    if (path.dirname(existing) === existing) return undefined;
    existing = path.dirname(existing);
  }
  return existing;
};

// Available disk bytes on `directory`'s filesystem without creating folders or
// writing probe files; undefined when the path or filesystem cannot be read.
export async function freeDiskBytes(
  directory: string,
): Promise<number | undefined> {
  const existing = await nearestExistingDirectory(directory);
  if (!existing) return undefined;
  try {
    const disk = await statfs(existing);
    const free = Number(disk.bavail) * Number(disk.bsize);
    return Number.isFinite(free) && free >= 0 ? free : undefined;
  } catch {
    return undefined;
  }
}

interface LocationCheckFailure {
  readonly message: string;
  readonly detail: SetupLocationError;
}

// Why Linger cannot write to `directory`, or undefined when it can.
async function checkLocationWritable(
  directory: string,
): Promise<LocationCheckFailure | undefined> {
  if (!path.isAbsolute(directory)) {
    return {
      message: "Choose a folder on this computer.",
      detail: { code: "not_local" },
    };
  }
  const existing = await nearestExistingDirectory(directory);
  if (!existing) {
    return {
      message: "This folder can't be found.",
      detail: { code: "not_found" },
    };
  }
  const probe = path.join(existing, `.linger-${randomUUID()}`);
  try {
    await writeFile(probe, "", { flag: "wx" });
  } catch {
    return {
      message: "Linger can't write to this folder. Choose another one.",
      detail: { code: "not_writable" },
    };
  } finally {
    await rm(probe, { force: true });
  }
  return undefined;
}

// Why `directory`'s disk lacks `neededBytes` free, or undefined when it fits.
async function checkLocationSpaceDetail(
  directory: string,
  neededBytes: number,
): Promise<LocationCheckFailure | undefined> {
  if (!path.isAbsolute(directory)) {
    return {
      message: "Choose a folder on this computer.",
      detail: { code: "not_local" },
    };
  }
  const existing = await nearestExistingDirectory(directory);
  if (!existing) {
    return {
      message: "This folder can't be found.",
      detail: { code: "not_found" },
    };
  }
  const disk = await statfs(existing);
  const free = Number(disk.bavail) * Number(disk.bsize);
  if (free < neededBytes) {
    const neededGb = Math.ceil(neededBytes / GiB);
    const freeGb = Math.floor(free / GiB);
    return {
      message: `Needs ${neededGb} GB free; this disk has ${freeGb} GB.`,
      detail: { code: "space_low", neededGb, freeGb },
    };
  }
  return undefined;
}

async function checkLocationSpace(
  directory: string,
  neededBytes: number,
): Promise<string | undefined> {
  return (await checkLocationSpaceDetail(directory, neededBytes))?.message;
}

async function checkLocationDetail(
  directory: string,
  neededBytes: number,
): Promise<LocationCheckFailure | undefined> {
  const writableError = await checkLocationWritable(directory);
  if (writableError) return writableError;
  return checkLocationSpaceDetail(directory, neededBytes);
}

// Why Linger cannot install into `directory`, or undefined when it can: the
// folder (or the one it will be made in) must take files and its disk must
// have `neededBytes` free.
export const checkLocation = async (
  directory: string,
  neededBytes: number,
): Promise<string | undefined> =>
  (await checkLocationDetail(directory, neededBytes))?.message;

const isDirectory = async (file: string): Promise<boolean> => {
  try {
    return (await stat(file)).isDirectory();
  } catch {
    return false;
  }
};

const isFile = async (file: string): Promise<boolean> => {
  try {
    return (await stat(file)).isFile();
  } catch {
    return false;
  }
};

export interface UnpackArchiveOptions {
  readonly command?: string;
  readonly platform?: NodeJS.Platform;
  readonly runCommand?: typeof run;
  readonly fallback?: typeof extractArchiveFallback;
  readonly onFallback?: (command: string) => void;
  readonly verifySha256?: string;
  readonly verifyBytes?: number;
}

async function digestArchiveFile(
  file: string,
  signal: AbortSignal,
): Promise<{ sha256: string; bytes: number }> {
  const hash = createHash("sha256");
  let bytes = 0;
  for await (const chunk of createReadStream(file, { signal })) {
    const buffer = chunk as Buffer;
    bytes += buffer.length;
    hash.update(buffer);
  }
  return { sha256: hash.digest("hex"), bytes };
}

function assertArchiveIntegrity(
  file: string,
  actual: { sha256: string; bytes: number },
  expected: { verifySha256?: string; verifyBytes?: number },
  cause?: unknown,
): void {
  if (
    (expected.verifyBytes !== undefined &&
      actual.bytes !== expected.verifyBytes) ||
    (expected.verifySha256 !== undefined &&
      actual.sha256 !== expected.verifySha256)
  ) {
    throw new Error(
      `The bundled ${path.basename(file)} is damaged`,
      cause !== undefined ? { cause } : undefined,
    );
  }
}

// Unpacks `file` (stripping its single top-level directory) into an empty
// `unpacked` folder. If system tar is missing (for example on stripped Windows
// images without System32\tar.exe), falls back to the pure-Node extractor and
// surfaces an actionable error if that also fails.
export async function unpackArchive(
  file: string,
  unpacked: string,
  signal: AbortSignal,
  options: UnpackArchiveOptions = {},
): Promise<void> {
  const platform = options.platform ?? process.platform;
  const command = options.command ?? tarCommand(platform);
  const runCommand = options.runCommand ?? run;
  const fallback = options.fallback ?? extractArchiveFallback;
  const shouldVerify =
    options.verifySha256 !== undefined || options.verifyBytes !== undefined;
  // `reason` says why tar was not used; `cause` is tar's own failure.
  // `verified` skips hashing the archive again when that already happened.
  const extractWithFallback = async (
    reason: string,
    cause?: unknown,
    verified = false,
  ): Promise<void> => {
    if (shouldVerify && !verified) {
      assertArchiveIntegrity(
        file,
        await digestArchiveFile(file, signal),
        options,
        cause,
      );
    }
    await removeRetrying(unpacked);
    await mkdir(unpacked, { recursive: true, mode: 0o700 });
    try {
      await fallback(file, unpacked, { strip: 1, signal });
    } catch (fallbackError) {
      const detail =
        fallbackError instanceof Error
          ? fallbackError.message
          : String(fallbackError);
      const hint =
        platform === "win32"
          ? "Restore Windows tar.exe or reinstall Linger."
          : "Install tar or reinstall Linger.";
      throw new Error(
        `Failed to unpack ${path.basename(file)}: ${reason} and the built-in extractor failed (${detail}). ${hint}`,
        { cause: fallbackError },
      );
    }
  };
  await removeRetrying(unpacked);
  await mkdir(unpacked, { recursive: true, mode: 0o700 });
  try {
    // Windows' tar may not read zstd; Node's zlib does, and tar reads stdin.
    if (file.endsWith(".zst")) {
      if (!shouldVerify) {
        const source = createReadStream(file, { signal });
        const decompressor = createZstdDecompress();
        source.on("error", (err) => {
          if (!decompressor.destroyed) decompressor.destroy(err);
        });
        decompressor.on("error", () => {
          // Handled through runCommand's pipeline/termination path.
        });
        try {
          await runCommand(
            command,
            ["-xf", "-", "--strip-components=1"],
            unpacked,
            signal,
            source.pipe(decompressor),
          );
        } finally {
          if (!source.destroyed) source.destroy();
          if (!decompressor.destroyed) decompressor.destroy();
        }
        return;
      }
      const hash = createHash("sha256");
      let bytes = 0;
      let meterFlushed = false;
      const source = createReadStream(file, { signal });
      const meter = new Transform({
        transform(chunk: Buffer, _encoding, callback) {
          bytes += chunk.length;
          hash.update(chunk);
          callback(null, chunk);
        },
        flush(callback) {
          meterFlushed = true;
          callback();
        },
      });
      const decompressor = createZstdDecompress();
      source.on("error", (err) => {
        if (!meter.destroyed) meter.destroy(err);
        if (!decompressor.destroyed) decompressor.destroy(err);
      });
      meter.on("error", (err) => {
        if (!decompressor.destroyed) decompressor.destroy(err);
      });
      decompressor.on("error", () => {
        // Handled through runCommand's pipeline/termination path.
      });
      const input = source.pipe(meter).pipe(decompressor);
      try {
        await runCommand(
          command,
          ["-xf", "-", "--strip-components=1"],
          unpacked,
          signal,
          input,
        );
      } catch (error) {
        if (
          signal.aborted ||
          (error as NodeJS.ErrnoException)?.code === "ENOENT"
        )
          throw error;
        const actual = meterFlushed
          ? { sha256: hash.digest("hex"), bytes }
          : await digestArchiveFile(file, signal);
        assertArchiveIntegrity(file, actual, options, error);
        throw error;
      } finally {
        if (!source.destroyed) source.destroy();
        if (!meter.destroyed) meter.destroy();
        if (!decompressor.destroyed) decompressor.destroy();
      }
      const actual = meterFlushed
        ? { sha256: hash.digest("hex"), bytes }
        : await digestArchiveFile(file, signal);
      assertArchiveIntegrity(file, actual, options);
      return;
    }
    if (shouldVerify) {
      assertArchiveIntegrity(
        file,
        await digestArchiveFile(file, signal),
        options,
      );
    }
    // Windows' tar.exe reads argv in the ANSI code page, so pass a relative path
    // from the resolved destination when both share a drive; POSIX tar is UTF-8
    // native and takes the archive path directly without symlink depth drift.
    let archiveArg = file;
    let cwd = unpacked;
    if (platform === "win32") {
      const realUnpacked = await realpath(unpacked).catch(() => unpacked);
      const realFile = await realpath(file).catch(() => file);
      archiveArg = path.relative(realUnpacked, realFile);
      cwd = realUnpacked;
      // A non-ASCII path would reach tar.exe mangled, so the slower built-in
      // extractor takes it; an ASCII path, even absolute across drives, is
      // fine for tar.exe.
      if (/\P{ASCII}/u.test(archiveArg)) {
        options.onFallback?.(command);
        // The archive was verified just above.
        await extractWithFallback(
          `${command} cannot read a non-ASCII archive path`,
          undefined,
          true,
        );
        return;
      }
    }
    await runCommand(
      command,
      ["-xf", archiveArg, "--strip-components=1"],
      cwd,
      signal,
    );
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") throw error;
    options.onFallback?.(command);
    await extractWithFallback(`${command} was not found (ENOENT)`, error);
  }
}

// Resolves once the child exited and closed its stdio, so nothing of it
// still holds the files it wrote.
// `input`, when given, is the child's stdin.
export function runChild(
  command: string,
  args: string[],
  cwd: string,
  signal: AbortSignal,
  input?: Readable,
): Promise<void> {
  if (signal.aborted)
    return Promise.reject(
      signal.reason ?? new DOMException("Aborted", "AbortError"),
    );
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd,
      stdio: [input ? "pipe" : "ignore", "ignore", "ignore"],
      windowsHide: true,
    });
    let settled = false;
    let failure: unknown;
    let escalated: ReturnType<typeof setTimeout> | undefined;
    const cleanup = () => {
      signal.removeEventListener("abort", onAbort);
      if (escalated) {
        clearTimeout(escalated);
        escalated = undefined;
      }
    };
    const terminate = (reason: unknown) => {
      if (settled) return;
      failure ??= reason;
      if (input && !input.destroyed) input.destroy();
      try {
        if (process.platform === "win32") child.kill();
        else child.kill("SIGTERM");
      } catch {
        // Already exited.
      }
      escalated ??= setTimeout(() => {
        if (settled) return;
        try {
          if (process.platform === "win32" && child.pid) {
            spawn("taskkill", ["/PID", String(child.pid), "/T", "/F"], {
              stdio: "ignore",
              windowsHide: true,
            }).once("error", () => {
              try {
                child.kill("SIGKILL");
              } catch {
                // Already exited.
              }
            });
          } else {
            child.kill("SIGKILL");
          }
        } catch {
          // Already exited.
        }
      }, 2_000);
      escalated.unref?.();
    };
    const onAbort = () =>
      terminate(signal.reason ?? new DOMException("Aborted", "AbortError"));
    signal.addEventListener("abort", onAbort, { once: true });
    child.once("error", (error) => {
      if (settled) return;
      if (child.pid === undefined) {
        settled = true;
        cleanup();
        if (input && !input.destroyed) input.destroy();
        reject(error);
        return;
      }
      failure ??= error;
    });
    if (input)
      pipeline(input, child.stdin!).catch((error: unknown) => {
        terminate(error);
      });
    child.once("close", (code) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (failure !== undefined) reject(failure);
      else if (code === 0) resolve();
      else reject(new Error(`${command} exited with code ${code}`));
    });
  });
}

const run = runChild;

function normalizeRequestedAt(
  requestedAt: number | undefined,
): number | undefined {
  return requestedAt !== undefined &&
    Number.isFinite(requestedAt) &&
    requestedAt >= 0
    ? Math.trunc(requestedAt)
    : undefined;
}

const KIT_SHA256_DIR_PATTERN = /^[a-f0-9]{64}$/;

function sameKitDirectory(
  left: string | undefined,
  right: string,
  platform: NodeJS.Platform,
): boolean {
  if (!left) return false;
  return platform === "win32"
    ? left.toLowerCase() === right.toLowerCase()
    : left === right;
}

function kitDirForModuleDirectory(moduleDirectory: string): string | undefined {
  let current = path.resolve(moduleDirectory);
  for (let depth = 0; depth < 3; depth += 1) {
    if (KIT_SHA256_DIR_PATTERN.test(path.basename(current))) {
      return current;
    }
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return undefined;
}

async function isExistingLocalmodelsTool(
  tool: LocalmodelsComputerTool,
): Promise<boolean> {
  const [pyInfo, modInfo] = await Promise.all([
    stat(tool.python).catch(() => undefined),
    stat(tool.moduleDirectory).catch(() => undefined),
  ]);
  if (!pyInfo?.isFile() || !modInfo?.isDirectory()) return false;
  const kitDir = kitDirForModuleDirectory(tool.moduleDirectory);
  if (kitDir) {
    const manifestInfo = await lstat(path.join(kitDir, "tool.json")).catch(
      () => undefined,
    );
    if (
      !manifestInfo ||
      manifestInfo.isSymbolicLink() ||
      !manifestInfo.isFile()
    ) {
      return false;
    }
  }
  return true;
}

const raceAbort = <T>(promise: Promise<T>, signal: AbortSignal): Promise<T> => {
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
};
