import { lstat, readFile, readdir, realpath, stat } from "node:fs/promises";
import path from "node:path";
import { parseEnv } from "node:util";
import {
  defaultTeamHubMobileLanAddress,
  defaultTeamHubSessionCookieName,
} from "./home.js";
import {
  atomicPrivate,
  initializeInstance,
  loadInstance,
  readPrivate,
  withInstanceLock,
  type Instance,
  type InstanceLockOptions,
} from "./instance.js";
import {
  liveKitEnvironment,
  prepareLiveKitSettings,
  readLiveKitSettings,
  type LiveKitSettings,
} from "./native-livekit.js";
import { hasNativeSearchToolsForHost } from "./native-dependencies.js";
import {
  prepareRustXNGSettings,
  readRustXNGSettings,
  rustXNGEnvironment,
  type RustXNGSettings,
} from "./native-rustxng.js";
import { readUserEnvironment } from "./user-environment.js";
import { localAccountProvisioned } from "./account.js";
import { latestLegacyBackup } from "./legacy-database.js";
import {
  inspectNativeProcesses,
  reclaimNativeOrphans,
  type NativeService,
} from "./native-process.js";
import { PortAllocationError, freePort, portFree } from "./ports.js";
import type { SetupChoice } from "./setup-plan.js";
import type { ByokConfiguration } from "./byok-source.js";
import type { RuntimeDescriptor } from "./managed-runtimes.js";
import type { InstallerEvent } from "./events.js";

// Loopback WebSocket URL for a native source instance's Runner Gateway; shared
// between the installer environment and Desktop so both derive the same URL.
export function localRunnerGatewayUrl(port: number): string {
  return `ws://127.0.0.1:${port}/v1/runner-gateway`;
}

export interface BackgroundVoiceToolsHandle {
  commit(): void;
  abort(): void;
}
export interface BackgroundVoiceToolsLaunchOptions {
  home: string;
  instanceName: string;
  env: NodeJS.ProcessEnv;
}
// A Native installation of one Linger source checkout: the desktop client's
// unpacked source package, or a developer's clone.
export interface SourceInstallOptions {
  setupChoice?: SetupChoice;
  // Subscription runtimes signed in at setup, configured beside setupChoice.
  linkedRuntimes?: ("codex" | "claude" | "antigravity")[];
  byok?: ByokConfiguration;
  shareGpu?: boolean;
  // The local model picked in setup (`<catalog id>:<quant>`), for local-models.
  localModel?: string;
  localModelsApproval?: string;
  localModelsReplan?: boolean;
  name: string;
  home?: string;
  port?: number;
  email?: string;
  password?: string;
  computerName?: string;
  model?: { baseUrl: string; model: string; apiKey: string };
  runtimeModel?: { baseUrl: string; model: string; apiKey: string };
  signal: AbortSignal;
  // Optional immediate cancellation signal for parallel runtime/local-model
  // work (e.g. `localmodels prepare` holding `daemon-localmodels.lock`) that
  // aborts right away on job cancellation even while `services` or `account`
  // completes cleanly.
  runtimeSignal?: AbortSignal;
  onEvent: (event: InstallerEvent) => void;
  repo: string;
  // The desktop client is this machine's Computer: source installs skip the
  // Go Computer build and enrollment, and the client signs in itself.
  externalComputer?: boolean;
  // Cold-resume restarts of an existing checkout reuse an installed runtime
  // after one inspection and overlap runtime preparation with service startup.
  resume?: boolean;
  // Cross-version updates onto a new checkout skip `localmodels harness plan`
  // and `apply` when the daemon probe confirms an already-installed runtime
  // meets the pinned runtime baseline.
  reuseInstalledIfCompatible?: boolean;
  // A start from the saved setup (a resume, including the first one after an
  // app update onto a new checkout) reports local models that do not come
  // back instead of failing, so the person still reaches the workspace and
  // the Models page.
  degradeLocalModels?: boolean;
  // Passes runtime descriptors inspected during startup so callers avoid a
  // second runtime status probe.
  onRuntimeDescriptors?: (descriptors: RuntimeDescriptor[]) => void;
  // Launches the detached background voice-tools worker on cold first installs;
  // omit or set to false to keep voice-tools preparation synchronous.
  launchVoiceToolsBackground?:
    | ((
        options: BackgroundVoiceToolsLaunchOptions,
      ) => BackgroundVoiceToolsHandle | undefined)
    | false;
  daemonExecutable?: string;
  daemonStateDirectory?: string;
  // Maximum milliseconds to wait for an in-flight operation (such as a detached
  // quit `--stop`) to release the instance lock before failing with INSTANCE_BUSY.
  // Defaults to 30 s on resume/update paths and 0 otherwise.
  lockWaitMs?: number;
}
export interface EnvironmentReport {
  platform: string;
  arch: string;
  releaseAvailable: boolean;
  checks: {
    id: string;
    title: string;
    state: "ready" | "action_required" | "failed";
    detail: string;
  }[];
  availableBytes?: number;
  requiredBytes?: number;
}
export async function validateSourceRepository(
  repository: string,
): Promise<string> {
  const repo = await realpath(repository);
  try {
    const manifest = JSON.parse(
      await readFile(path.join(repo, "package.json"), "utf8"),
    ) as { name?: string };
    if (manifest.name !== "linger") throw new Error("Wrong repository");
    const info = await lstat(path.join(repo, "scripts/source-native.mjs"));
    if (!info.isFile() || info.isSymbolicLink())
      throw new Error("Invalid native source script");
  } catch (cause) {
    throw new Error(
      "Source checkout must be a Linger checkout with scripts/source-native.mjs.",
      { cause },
    );
  }
  return repo;
}
async function isExistingFile(file: string): Promise<boolean> {
  try {
    return (await stat(file)).isFile();
  } catch {
    return false;
  }
}
async function isExistingDirectory(directory: string): Promise<boolean> {
  try {
    return (await stat(directory)).isDirectory();
  } catch {
    return false;
  }
}
// Unpacked desktop release skeletons carry these markers, whereas synthetic
// unit-test checkouts only create package.json and scripts/source-native.mjs.
async function hasReleaseSkeletonMarkers(repo: string): Promise<boolean> {
  const [goMod, envInventory] = await Promise.all([
    isExistingFile(path.join(repo, "apps/teamhub/go.mod")),
    isExistingFile(path.join(repo, "scripts/env-inventory.json")),
  ]);
  return goMod && envInventory;
}
/**
 * Reports whether `repo` holds Go sources to compile TeamHub if prebuilt
 * binaries are unavailable. A minimal offline release skeleton carries
 * `apps/teamhub/go.mod` and `scripts/env-inventory.json` without
 * `apps/teamhub/cmd`.
 */
export async function canCompileTeamhubFromSource(
  repo: string,
): Promise<boolean> {
  if (!(await hasReleaseSkeletonMarkers(repo))) return true;
  return isExistingDirectory(path.join(repo, "apps/teamhub/cmd"));
}
/**
 * Reports whether `repo` holds workspace sources to build Native services if
 * the prebuilt offline runtime is unavailable.
 */
export async function canBuildNativeServicesFromSource(
  repo: string,
): Promise<boolean> {
  if (!(await hasReleaseSkeletonMarkers(repo))) return true;
  const [lockfile, nodeServices, web] = await Promise.all([
    isExistingFile(path.join(repo, "pnpm-lock.yaml")),
    isExistingFile(path.join(repo, "apps/node-services/package.json")),
    isExistingFile(path.join(repo, "apps/web/package.json")),
  ]);
  return lockfile && nodeServices && web;
}
/**
 * Reports whether `repo` is a minimal offline release skeleton lacking full
 * Go or Node workspace compilation sources.
 */
export async function isMinimalSourceSkeleton(repo: string): Promise<boolean> {
  if (!(await hasReleaseSkeletonMarkers(repo))) return false;
  const [canCompile, canBuild] = await Promise.all([
    canCompileTeamhubFromSource(repo),
    canBuildNativeServicesFromSource(repo),
  ]);
  return !canCompile || !canBuild;
}
// Points an instance at another checkout of the same source; its data and
// ports stay.
function rebind(instance: Instance, repo: string): void {
  const previous = instance.releaseDir;
  instance.releaseDir = repo;
  instance.source!.repo = repo;
  if (instance.computerExecutable.startsWith(previous + path.sep))
    instance.computerExecutable = path.join(
      repo,
      path.relative(previous, instance.computerExecutable),
    );
}
/**
 * Records that the instance's services run from the checkout it was
 * prepared with. Call it under the instance lock. Until then instance.json
 * keeps naming the checkout the running services came from, so a resume
 * never takes services left on an older checkout for the new one.
 */
export async function saveSourceBinding(instance: Instance): Promise<void> {
  const stored = await loadInstance({
    name: instance.name,
    home: path.resolve(instance.root, "../.."),
  });
  if (!stored?.source || stored.releaseDir === instance.releaseDir) return;
  rebind(stored, instance.releaseDir);
  await atomicPrivate(
    path.join(stored.root, "instance.json"),
    JSON.stringify(stored, null, 2) + "\n",
  );
}
// Which native service listens on each of the instance's ports.
const portOwners = {
  web: "web",
  teamhub: "teamhub",
  nodeServices: "node-services",
  document: "node-services",
  postgres: "postgres",
} as const satisfies Record<
  keyof NonNullable<Instance["source"]>["ports"],
  NativeService
>;
export async function prepareSourceConfiguration(
  repository: string,
  options: {
    name: string;
    home?: string;
    port?: number;
    computerName?: string;
    externalComputer?: boolean;
    // A source instance bound to another checkout follows this one, in
    // memory only: the caller saves the binding (saveSourceBinding) once
    // the services run from it.
    rebindSource?: boolean;
    lock?: InstanceLockOptions;
  },
): Promise<{
  instance: Instance;
  env: NodeJS.ProcessEnv;
  warnings: string[];
  liveKit?: LiveKitSettings;
  rustXNG?: RustXNGSettings;
}> {
  const repo = await validateSourceRepository(repository);
  const instance = await initializeInstance({ ...options, releaseDir: repo });
  const runLocked = <T>(fn: () => Promise<T>) =>
    withInstanceLock(instance, fn, options.lock);
  return runLocked(async () => {
    if (
      options.rebindSource &&
      instance.mode === "source-native" &&
      instance.source &&
      instance.releaseDir !== repo
    )
      rebind(instance, repo);
    if (
      instance.releaseDir !== repo ||
      (!instance.source &&
        (await readPrivate(path.join(instance.root, "local-account.json"))) !==
          undefined)
    )
      throw new Error(
        "Instance is already bound to another release or checkout; select a new instance.",
      );
    // The ports every other instance of this home keeps, Native LiveKit's too.
    const reservedPorts = async () => {
      const reserved = new Set<number>([
        instance.port,
        ...Object.values(instance.source?.ports ?? {}),
      ]);
      for (const name of await readdir(path.dirname(instance.root))) {
        if (!/^[a-z][a-z0-9-]{0,39}$/.test(name) || name === instance.name)
          continue;
        const other = await loadInstance({
          name,
          home: path.resolve(instance.root, "../.."),
        });
        if (other) {
          reserved.add(other.port);
          for (const port of Object.values(other.source?.ports ?? {}))
            reserved.add(port);
          const livekit = await readLiveKitSettings(other.root).catch(
            () => undefined,
          );
          if (livekit) reserved.add(livekit.httpPort).add(livekit.rtcPort);
          const rustxng = await readRustXNGSettings(other.root).catch(
            () => undefined,
          );
          if (rustxng) reserved.add(rustxng.httpPort);
        }
      }
      const livekit = await readLiveKitSettings(instance.root);
      if (livekit) reserved.add(livekit.httpPort).add(livekit.rtcPort);
      const rustxng = await readRustXNGSettings(instance.root);
      if (rustxng) reserved.add(rustxng.httpPort);
      return reserved;
    };
    if (!instance.source) {
      const reserved = await reservedPorts();
      instance.source = {
        repo,
        ports: {
          web: instance.port,
          teamhub: await freePort(reserved),
          nodeServices: await freePort(reserved),
          document: await freePort(reserved),
          postgres: await freePort(reserved),
        },
      };
      await atomicPrivate(
        path.join(instance.root, "instance.json"),
        JSON.stringify(instance, null, 2) + "\n",
      );
    }
    const warnings: string[] = [];
    // A port another program took since it was chosen moves to a free one
    // while the service that listens there is stopped; the services then
    // restart because their environment names the new port. The web port is
    // the product origin. The desktop app follows it to a new port and keeps
    // its Computer and session, so for the desktop it moves like the others.
    // A Computer this installer enrolled keeps it once the owner account
    // exists (or a database set aside from an older install marks the
    // account to be made again): its self-update source and a pending
    // enrollment credential name the origin. There the web service reports
    // the program on its port instead.
    const keepsOrigin =
      !options.externalComputer &&
      ((await localAccountProvisioned(instance.root)) ||
        (await latestLegacyBackup(instance.root)) !== undefined);
    const movable = Object.entries(portOwners).filter(
      ([name]) => !keepsOrigin || name !== "web",
    ) as [keyof typeof portOwners, NativeService][];
    const uniqueOwners = [...new Set(movable.map(([, owner]) => owner))];
    const ownerStates = await inspectNativeProcesses(
      instance.root,
      uniqueOwners,
    );
    const runningByOwner = new Map<NativeService, boolean>(
      uniqueOwners.map((owner, index) => [
        owner,
        Boolean(ownerStates[index]?.running),
      ]),
    );
    let reserved: Set<number> | undefined;
    for (const [name, owner] of movable) {
      const port = instance.source.ports[name];
      if (runningByOwner.get(owner) || (await portFree(port))) continue;
      // The program may be one an earlier run left behind.
      await reclaimNativeOrphans(instance.root, {
        ports: [port],
        paths: [path.resolve(instance.root, "../.."), instance.root, repo],
      });
      if (await portFree(port)) continue;
      reserved ??= await reservedPorts();
      const next = await freePort(reserved);
      instance.source.ports[name] = next;
      if (name === "web") {
        instance.port = next;
        instance.origin = `http://localhost:${next}`;
      }
      // Only the ports change on disk: a checkout this run rebinds to is
      // saved once the services serve from it (saveSourceBinding).
      const stored = (await loadInstance({
        name: instance.name,
        home: path.resolve(instance.root, "../.."),
      }))!;
      await atomicPrivate(
        path.join(instance.root, "instance.json"),
        JSON.stringify(
          {
            ...stored,
            port: instance.port,
            origin: instance.origin,
            source: { ...stored.source!, ports: { ...instance.source.ports } },
          },
          null,
          2,
        ) + "\n",
      );
      warnings.push(
        `Port ${port} is in use by another program; Linger's ${owner} uses port ${next} instead.\n`,
      );
    }
    const envFile = path.join(instance.root, "native.env");
    // The desktop installs from a source package that each update replaces,
    // so only the instance's user.env configures it; a developer's checkout
    // also supplies its own .env, under user.env.
    let supplied: Record<string, string> = {};
    if (!options.externalComputer) {
      const selected = process.env.LOCAL_ENV_FILE
        ? path.resolve(repo, process.env.LOCAL_ENV_FILE)
        : path.join(repo, ".env");
      try {
        supplied = parseEnv(await readFile(selected, "utf8")) as Record<
          string,
          string
        >;
      } catch (error) {
        if (
          (error as NodeJS.ErrnoException).code !== "ENOENT" ||
          process.env.LOCAL_ENV_FILE
        )
          throw new Error("Cannot read source environment file.", {
            cause: error,
          });
      }
    }
    const user = await readUserEnvironment(instance.root, (message) =>
      warnings.push(message),
    );
    const secrets = parseEnv(
      (await readPrivate(path.join(instance.root, "services.env")))!,
    );
    const ports = instance.source.ports;
    let liveKit: LiveKitSettings | undefined;
    try {
      liveKit = await prepareLiveKitSettings(
        instance.root,
        await reservedPorts(),
        (message) => warnings.push(message),
      );
    } catch (error) {
      if (!(error instanceof PortAllocationError)) throw error;
      warnings.push(
        `Voice stays off: LiveKit could not reserve a local port (${error.message}).\n`,
      );
    }
    const flavorMobileLanAddress = defaultTeamHubMobileLanAddress();
    const flavorSessionCookieName = defaultTeamHubSessionCookieName();
    let rustXNG: RustXNGSettings | undefined;
    if (hasNativeSearchToolsForHost()) {
      try {
        rustXNG = await prepareRustXNGSettings(
          instance.root,
          await reservedPorts(),
          (message) => warnings.push(message),
        );
      } catch (error) {
        if (!(error instanceof PortAllocationError)) throw error;
        warnings.push(
          `Native RustXNG stays off: could not reserve a local port (${error.message}).\n`,
        );
      }
    }
    const generated = {
      ...(flavorMobileLanAddress !== undefined
        ? { TEAMHUB_MOBILE_LAN_ADDRESS: flavorMobileLanAddress }
        : {}),
      ...(flavorSessionCookieName
        ? { TEAMHUB_SESSION_COOKIE_NAME: flavorSessionCookieName }
        : {}),
      ...supplied,
      ...user,
      // An installed Linger turns local speech on by default unless the
      // installer runs with LINGER_LOCAL_SPEECH set or a developer checkout's
      // .env sets it.
      LINGER_LOCAL_SPEECH:
        process.env.LINGER_LOCAL_SPEECH?.trim() ||
        supplied.LINGER_LOCAL_SPEECH?.trim() ||
        "on",
      ...(process.env.TEAMHUB_MOBILE_LAN_ADDRESS !== undefined
        ? {
            TEAMHUB_MOBILE_LAN_ADDRESS:
              process.env.TEAMHUB_MOBILE_LAN_ADDRESS.trim(),
          }
        : {}),
      ...(process.env.TEAMHUB_SESSION_COOKIE_NAME?.trim()
        ? {
            TEAMHUB_SESSION_COOKIE_NAME:
              process.env.TEAMHUB_SESSION_COOKIE_NAME.trim(),
          }
        : {}),
      LOCAL_ENV_FILE: envFile,
      COMPUTER_RELEASE_TARGETS: `${process.platform}-${process.arch}`,
      WEB_HTTP_PORT: String(ports.web),
      TEAMHUB_HTTP_PORT: String(ports.teamhub),
      NODE_SERVICES_HTTP_PORT: String(ports.nodeServices),
      DOCUMENT_RUNTIME_HTTP_PORT: String(ports.document),
      POSTGRES_PORT: String(ports.postgres),
      WEB_PUBLIC_ORIGIN: instance.origin,
      // Serve Document previews through the Web proxy origin so desktop
      // clients never bypass localhost:<web-port> onto an IPv4-only random
      // TeamHub port. Both the response CSP and the Web iframe keep
      // `sandbox="allow-scripts"` without `allow-same-origin`.
      TEAMHUB_DOCUMENT_PREVIEW_PUBLIC_ORIGIN: instance.origin,
      AGENT_RUNNER_PUBLIC_GATEWAY_URL: localRunnerGatewayUrl(
        ports.nodeServices,
      ),
      LINGER_SECRET_SEED: secrets.LINGER_SECRET_SEED!,
      TEAMHUB_SECRET_ENCRYPTION_KEY: secrets.TEAMHUB_SECRET_ENCRYPTION_KEY!,
      TEAMHUB_DATABASE_URL: `postgres://simplexai:${encodeURIComponent(secrets.LINGER_POSTGRES_PASSWORD!)}@127.0.0.1:${ports.postgres}/simplexai?sslmode=disable`,
      TEAMHUB_HTTP_ADDRESS: `127.0.0.1:${ports.teamhub}`,
      TEAMHUB_BASE_URL: `http://127.0.0.1:${ports.teamhub}`,
      TEAMHUB_CLI_BASE_URL: `http://127.0.0.1:${ports.teamhub}`,
      TEAMHUB_NODE_SERVICES_URL: `http://127.0.0.1:${ports.nodeServices}`,
      TEAMHUB_ARTIFACT_STORAGE_ROOT: path.join(instance.root, "data/artifacts"),
      TEAMHUB_DOCUMENT_RUNTIME_URL: `http://127.0.0.1:${ports.document}`,
      NODE_SERVICES_HTTP_ADDRESS: `127.0.0.1:${ports.nodeServices}`,
      DOCUMENT_RUNTIME_HTTP_ADDRESS: `127.0.0.1:${ports.document}`,
      AGENT_HOME: path.join(instance.root, "data/agent"),
      COMPUTER_RELEASE_DIR: path.join(instance.root, "native/computer-release"),
      PORT: String(ports.web),
      // Both loopback addresses, so no other program answers for the origin.
      HOST: "127.0.0.1,::1",
      // Native runs its own LiveKit on loopback with this instance's ports
      // and keys when port reservation succeeds.
      ...(liveKit ? liveKitEnvironment(liveKit) : {}),
      // Native runs its own RustXNG on loopback when search tools are present.
      ...(rustXNG ? rustXNGEnvironment(rustXNG) : {}),
    };
    const quote = (value: string) => {
      if (!/[\r\n\0]/.test(value)) {
        // Match the launcher's parser, including literal Windows backslashes.
        for (const delimiter of ["'", "`", '"', ""]) {
          const quoted = `${delimiter}${value}${delimiter}`;
          if (parseEnv(`VALUE=${quoted}`).VALUE === value) return quoted;
        }
      }
      throw new Error("Source environment contains unsupported characters.");
    };
    const nativeFileOmissions = new Set([
      "WEB_HTTP_PORT",
      "TEAMHUB_HTTP_PORT",
      "DOCUMENT_RUNTIME_HTTP_PORT",
      "POSTGRES_PORT",
      "HOST",
      "LOCAL_ENV_FILE",
    ]);
    const entries = Object.entries(generated).filter(
      ([key]) => !nativeFileOmissions.has(key),
    );
    const text =
      entries.map(([key, value]) => `${key}=${quote(value)}`).join("\n") + "\n";
    // An unmatched leading quote can consume a later entry, even if the
    // isolated value round-trips. Validate exactly what the launcher reads.
    const parsed = parseEnv(text);
    if (entries.some(([key, value]) => parsed[key] !== value))
      throw new Error("Source environment contains unsupported characters.");
    await atomicPrivate(envFile, text);
    return { instance, env: generated, warnings, liveKit, rustXNG };
  });
}
