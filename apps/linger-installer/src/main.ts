import path from "node:path";
import {
  legacyMigrationEnabled,
  lingerHome,
} from "@linger/local-installation/home";
import {
  windowsPrivateRefusal,
  type WindowsPrivateRefusal,
} from "@linger/local-installation/windows-private";
import type { LegacyInstanceSkipped } from "@linger/local-installation/legacy-migration";
import type { RuntimeDescriptor } from "@linger/local-installation/managed-runtimes";
import type { RuntimeLookupTimings } from "./server/instance-runtime.js";
import type { ResumeTimings } from "./server/resume.js";
import { fileURLToPath } from "node:url";
import { launchInstaller } from "./server/launch.js";
import { libraryModel, setupRuntime } from "./server/setup-commands.js";
export { startInstallerServer } from "./server/server.js";
export { launchInstaller } from "./server/launch.js";
export function parseInstallerArguments(args: string[]) {
  const options: {
    home: string;
    extraHomes?: string[];
    sourceRepo?: string;
    externalComputer?: boolean;
    instanceName?: string;
    port?: number;
    noOpen?: boolean;
    resume?: boolean;
    inspect?: boolean;
    inspectTarget?: string;
    byokCommand?: "check" | "models";
    userKeys?: boolean;
    migrate?: boolean;
    stop?: boolean;
    skipLocalModels?: boolean;
    daemonStateDirectory?: string;
    requestedAt?: number;
    stopServices?: ("teamhub" | "node-services" | "web")[];
    startDatabase?: boolean;
    switchRelease?: string;
    switchServices?: ("teamhub" | "node-services" | "web")[];
    prepareVoiceTools?: boolean;
    // Setup commands the desktop runs before anything is installed.
    runtimeStatus?: boolean;
    prepareRuntime?: string;
    runtimeLogin?: string;
    deviceLogin?: boolean;
    browserLogin?: boolean;
    downloadModel?: string;
    checkModel?: string;
  } = {
    home: lingerHome(),
  };
  for (let i = 0; i < args.length; i++) {
    const flag = args[i];
    if (flag === "--no-open") {
      options.noOpen = true;
      continue;
    }
    if (flag === "--resume") {
      options.resume = true;
      continue;
    }
    if (flag === "--inspect") {
      options.inspect = true;
      continue;
    }
    if (flag === "--check-byok" || flag === "--list-byok-models") {
      options.byokCommand = flag === "--check-byok" ? "check" : "models";
      continue;
    }
    if (flag === "--migrate") {
      options.migrate = true;
      continue;
    }
    if (flag === "--stop") {
      options.stop = true;
      continue;
    }
    if (flag === "--skip-localmodels") {
      options.skipLocalModels = true;
      continue;
    }
    if (flag === "--start-database") {
      options.startDatabase = true;
      continue;
    }
    if (flag === "--prepare-voice-tools") {
      options.prepareVoiceTools = true;
      continue;
    }
    if (flag === "--user-keys") {
      options.userKeys = true;
      continue;
    }
    if (flag === "--external-computer") {
      options.externalComputer = true;
      continue;
    }
    if (flag === "--runtime-status") {
      options.runtimeStatus = true;
      continue;
    }
    if (flag === "--device-login") {
      options.deviceLogin = true;
      continue;
    }
    if (flag === "--browser-login") {
      options.browserLogin = true;
      continue;
    }
    if (
      ![
        "--home",
        "--extra-home",
        "--daemon-state-dir",
        "--requested-at",
        "--port",
        "--source-repo",
        "--instance",
        "--inspect-target",
        "--switch-release",
        "--services",
        "--stop-services",
        "--prepare-runtime",
        "--runtime-login",
        "--download-local-model",
        "--check-local-model",
      ].includes(flag ?? "")
    )
      throw new Error("Invalid installer option.");
    const value = args[++i];
    if (!value || value.startsWith("--"))
      throw new Error("Installer option is missing a value.");
    if (flag === "--home") options.home = path.resolve(value);
    else if (flag === "--extra-home") {
      options.extraHomes ??= [];
      options.extraHomes.push(path.resolve(value));
    } else if (flag === "--daemon-state-dir")
      options.daemonStateDirectory = path.resolve(value);
    else if (flag === "--inspect-target")
      options.inspectTarget = path.resolve(value);
    else if (flag === "--source-repo") options.sourceRepo = path.resolve(value);
    else if (flag === "--switch-release") {
      if (!/^[A-Za-z0-9._+-]{1,64}$/.test(value))
        throw new Error("Invalid release version.");
      options.switchRelease = value;
    } else if (flag === "--services" || flag === "--stop-services") {
      const valid = new Set(["teamhub", "node-services", "web"]);
      const parsed = value
        .split(",")
        .map((item) => item.trim())
        .filter(Boolean);
      if (parsed.length === 0 || parsed.some((item) => !valid.has(item)))
        throw new Error(
          flag === "--stop-services"
            ? "Invalid stop-services list."
            : "Invalid switch-release services.",
        );
      if (flag === "--stop-services") {
        options.stopServices = parsed as (
          | "teamhub"
          | "node-services"
          | "web"
        )[];
      } else {
        options.switchServices = parsed as (
          | "teamhub"
          | "node-services"
          | "web"
        )[];
      }
    } else if (flag === "--prepare-runtime" || flag === "--runtime-login") {
      const runtime = setupRuntime(value);
      if (flag === "--prepare-runtime") options.prepareRuntime = runtime;
      else options.runtimeLogin = runtime;
    } else if (
      flag === "--download-local-model" ||
      flag === "--check-local-model"
    ) {
      const model = libraryModel(value);
      if (flag === "--check-local-model") options.checkModel = model;
      else options.downloadModel = model;
    } else if (flag === "--requested-at") {
      if (!/^\d+$/.test(value))
        throw new Error("Invalid requested-at timestamp.");
      const requestedAt = Number(value);
      if (!Number.isSafeInteger(requestedAt))
        throw new Error("Invalid requested-at timestamp.");
      options.requestedAt = requestedAt;
    } else if (flag === "--instance") {
      if (!/^[a-z][a-z0-9-]{0,39}$/.test(value))
        throw new Error("Invalid instance name.");
      options.instanceName = value;
    } else {
      const port = Number(value);
      if (!Number.isSafeInteger(port) || port < 0 || port > 65535)
        throw new Error("Invalid installer port.");
      options.port = port;
    }
  }
  if (
    !options.sourceRepo &&
    !options.inspect &&
    !options.byokCommand &&
    !options.userKeys &&
    !options.migrate &&
    !options.stop &&
    !options.stopServices &&
    !options.startDatabase &&
    !options.switchRelease &&
    !options.prepareVoiceTools &&
    !setupCommand(options)
  )
    throw new Error("The installer needs a source checkout (--source-repo).");
  if (options.deviceLogin && options.runtimeLogin !== "codex")
    throw new Error("A device login needs --runtime-login codex.");
  if (options.browserLogin && options.runtimeLogin !== "codex")
    throw new Error("A browser login needs --runtime-login codex.");
  if (options.deviceLogin && options.browserLogin)
    throw new Error("Choose either --device-login or --browser-login.");
  if (options.inspectTarget && !options.inspect)
    throw new Error("An inspection target requires --inspect.");
  if (options.resume && !options.instanceName)
    throw new Error("Resume needs a source checkout and an instance.");
  if (options.userKeys && !options.instanceName)
    throw new Error("Keys need an instance.");
  if (options.stop && !options.instanceName)
    throw new Error("Stop needs an instance.");
  if (options.extraHomes && !options.stop)
    throw new Error("--extra-home requires --stop.");
  if (options.skipLocalModels && !options.stop)
    throw new Error("--skip-localmodels requires --stop.");
  if (options.requestedAt !== undefined && !options.stop)
    throw new Error("--requested-at requires --stop.");
  if (options.stopServices && !options.instanceName)
    throw new Error("Stop services needs an instance.");
  if (options.startDatabase && !options.instanceName)
    throw new Error("Start database needs an instance.");
  if (options.switchRelease && !options.instanceName)
    throw new Error("Switch release needs an instance.");
  if (options.switchServices && !options.switchRelease)
    throw new Error("Services option requires --switch-release.");
  if (options.prepareVoiceTools && !options.instanceName)
    throw new Error("Voice tools preparation needs an instance.");
  return options;
}
// The setup commands the desktop runs before anything is installed.
function setupCommand(options: {
  runtimeStatus?: boolean;
  prepareRuntime?: string;
  runtimeLogin?: string;
  downloadModel?: string;
  checkModel?: string;
}): boolean {
  return Boolean(
    options.runtimeStatus ||
    options.prepareRuntime ||
    options.runtimeLogin ||
    options.downloadModel ||
    options.checkModel,
  );
}
// The desktop client shows this line, so it carries the real cause; only an
// access error points at permissions.
export function startFailure(error: unknown) {
  const code = (error as { code?: unknown } | undefined)?.code;
  // Every line: a cause can list one reason per line.
  const reason =
    error instanceof Error ? error.message.trim().slice(0, 1500) : "";
  if (code === "EACCES" || code === "EPERM")
    return `Installer could not start: ${reason} Check the installation package and home directory permissions.`;
  return `Installer could not start${typeof code === "string" && code ? ` (${code})` : ""}: ${reason || "unknown error."}`;
}
// A leftover instance does not hold Linger back; the person still learns
// which one stayed behind and why.
export function legacySkippedWarning(skipped: LegacyInstanceSkipped): string {
  return `Linger could not convert the instance "${skipped.instance}" from the earlier Simplex app and left it as it was; it tries again at the next start. ${skipped.reason}`;
}
const failedToStart = (error: unknown) => {
  process.stderr.write(`${startFailure(error)}\n`);
  process.exitCode = 1;
};
// The line the desktop client reads on stdout when the installer manager
// could not start, so it acts on the cause by code, not by the words above.
export function startFailureLine(error: unknown): string | undefined {
  const refusal = windowsPrivateRefusal(error);
  return refusal ? `${JSON.stringify({ startFailure: refusal })}\n` : undefined;
}
const serveFailed = (error: unknown) => {
  const line = startFailureLine(error);
  if (line) process.stdout.write(line);
  failedToStart(error);
};
async function resume(options: ReturnType<typeof parseInstallerArguments>) {
  // Headless restart for the desktop client: progress on stderr, the outcome
  // as one JSON line on stdout.
  const [
    { resumeSourceInstance },
    { withLocalmodelsToolCache },
    { openResumeLog },
  ] = await Promise.all([
    import("./server/resume.js"),
    import("@linger/local-installation/localmodels-tool"),
    import("./server/resume-log.js"),
  ]);
  const resumeLog = await openResumeLog(options.home);
  const controller = new AbortController();
  process.once("SIGTERM", () => controller.abort());
  let runtimeDescriptors: RuntimeDescriptor[] | undefined;
  let resumeTimings: ResumeTimings | undefined;
  let runtimeLookupTimings: RuntimeLookupTimings | undefined;
  const { outcome, runtime } = await (async () => {
    try {
      return await withLocalmodelsToolCache(async () => {
        const resumeOutcome = await resumeSourceInstance({
          home: options.home,
          sourceRepo: options.sourceRepo!,
          instanceName: options.instanceName!,
          externalComputer: options.externalComputer,
          onRuntimeDescriptors: (descriptors) => {
            runtimeDescriptors = descriptors;
          },
          onTimings: (timings) => {
            resumeTimings = timings;
          },
          signal: controller.signal,
          log: (message) => {
            process.stderr.write(message.replace(/\n?$/, "\n"));
            resumeLog.write(message);
          },
        }).catch((error: unknown) => ({
          code: 1,
          state: "failed",
          message: error instanceof Error ? error.message : String(error),
          details: undefined,
        }));
        resumeLog.write(
          `outcome code=${resumeOutcome.code} state=${resumeOutcome.state}: ${resumeOutcome.message}`,
        );
        // The desktop's own Computer takes the runtime and localmodels tool paths
        // from every resume, so an install from before it knew one gains it.
        // The desktop does not read resume stderr, so timings ride in the outcome.
        const instanceRuntimeResult =
          resumeOutcome.code === 0 && options.externalComputer
            ? await import("./server/instance-runtime.js")
                .then(({ instanceRuntime }) =>
                  instanceRuntime(options.home, options.instanceName!, {
                    runtimeDescriptors,
                    onTimings: (timings) => {
                      runtimeLookupTimings = timings;
                    },
                  }),
                )
                .catch(() => undefined)
            : undefined;
        return { outcome: resumeOutcome, runtime: instanceRuntimeResult };
      });
    } finally {
      resumeLog.close();
    }
  })();
  // Detached service processes may keep handles open; exit once flushed.
  process.stdout.write(
    `${JSON.stringify({
      ...outcome,
      ...(runtime ? { runtime } : {}),
      ...(runtimeLookupTimings ? { runtimeLookupTimings } : {}),
      ...(resumeTimings ? { resumeTimings } : {}),
    })}\n`,
    () => process.exit(outcome.code),
  );
}
// Headless check of this computer for the desktop client: the setup report
// as the last JSON line on stdout. Before it, {"event":"download"} lines
// count the bytes while the check first downloads the localmodels tool.
async function inspect(options: ReturnType<typeof parseInstallerArguments>) {
  const { inspectSetup } =
    await import("@linger/local-installation/setup-plan");
  const startedAt = Date.now();
  let counted = 0;
  let refusal: WindowsPrivateRefusal | undefined;
  let failureMessage: string | undefined;
  const controller = new AbortController();
  const onTerm = () => controller.abort();
  process.once("SIGTERM", onTerm);
  // The desktop logs stderr, so a slow check says which part was slow.
  let report: Awaited<ReturnType<typeof inspectSetup>> | null;
  try {
    report = await inspectSetup({
      home: options.home,
      ...(options.daemonStateDirectory
        ? { daemonStateDirectory: options.daemonStateDirectory }
        : {}),
      targetHome: options.inspectTarget,
      signal: AbortSignal.any([
        controller.signal,
        AbortSignal.timeout(10 * 60_000),
      ]),
      onEvent: (event) => {
        if (event.kind === "log")
          process.stderr.write(event.message.replace(/\n?$/, "\n"));
        const progress = event.progress;
        if (event.kind !== "stage" || progress?.unit !== "bytes") return;
        // A download reports every chunk; a few lines a second are enough.
        const done = progress.total === progress.completed;
        if (!done && Date.now() - counted < 250) return;
        counted = Date.now();
        process.stdout.write(
          `${JSON.stringify({
            event: "download",
            completed: progress.completed,
            ...(progress.total ? { total: progress.total } : {}),
          })}\n`,
        );
      },
    }).catch((error: unknown) => {
      refusal = windowsPrivateRefusal(error);
      failureMessage = error instanceof Error ? error.message : String(error);
      process.stderr.write(
        `The check failed${refusal ? ` (${refusal.code})` : ""}: ${failureMessage}\n`,
      );
      return null;
    });
  } finally {
    process.off("SIGTERM", onTerm);
  }
  process.stderr.write(
    `Checked this computer in ${((Date.now() - startedAt) / 1000).toFixed(1)}s.\n`,
  );
  const output =
    report ?? (refusal ? { error: failureMessage ?? "", refusal } : null);
  process.stdout.write(`${JSON.stringify(output)}\n`, () =>
    process.exit(report ? 0 : 1),
  );
}
// Headless key update for the desktop client: the changes arrive as JSON on
// stdin so keys never appear in process arguments, and the names now set in
// the instance's user.env leave as one JSON line on stdout. Values are never
// echoed.
export async function saveUserKeys(
  options: { home: string; instanceName?: string },
  input: string,
): Promise<
  { saved: string[] } | { error: string; refusal?: WindowsPrivateRefusal }
> {
  const [{ instanceRoot }, { updateUserKeys }] = await Promise.all([
    import("@linger/local-installation/instance"),
    import("@linger/local-installation/user-environment"),
  ]);
  try {
    let changes: unknown;
    try {
      changes = JSON.parse(input);
    } catch {
      throw new Error("Invalid keys");
    }
    const saved = await updateUserKeys(
      instanceRoot({ name: options.instanceName!, home: options.home }),
      changes as never,
    );
    return { saved };
  } catch (error) {
    // The desktop client acts on a refused folder by its code and reason.
    const refusal = windowsPrivateRefusal(error);
    return {
      error: error instanceof Error ? error.message : "Cannot save keys",
      ...(refusal ? { refusal } : {}),
    };
  }
}
async function userKeys(options: ReturnType<typeof parseInstallerArguments>) {
  let input = "";
  for await (const chunk of process.stdin) input += String(chunk);
  const outcome = await saveUserKeys(options, input);
  process.stdout.write(`${JSON.stringify(outcome)}\n`, () =>
    process.exit("error" in outcome ? 1 : 0),
  );
}
// Headless BYOK endpoint check or model listing for the desktop setup page:
// the endpoint and key on stdin, one JSON line on stdout.
async function byokEndpointCommand(
  options: ReturnType<typeof parseInstallerArguments>,
  command: "check" | "models",
) {
  let input = "";
  for await (const chunk of process.stdin) input += String(chunk);
  const byok = await import("@linger/local-installation/byok-source");
  try {
    const value: unknown = JSON.parse(input);
    const result =
      command === "check"
        ? await byok.checkByokEndpoint(
            options.home,
            byok.validateByokConfiguration(value),
            AbortSignal.timeout(45_000),
          )
        : await byok.listByokModels(
            options.home,
            byok.validateByokEndpoint(value),
            AbortSignal.timeout(30_000),
          );
    process.stdout.write(`${JSON.stringify(result)}\n`, () => process.exit(0));
  } catch (error) {
    const message =
      error instanceof Error
        ? error.message
        : "Could not reach the BYOK endpoint.";
    const code =
      error instanceof Error &&
      "code" in error &&
      typeof error.code === "string"
        ? error.code
        : undefined;
    process.stdout.write(
      `${JSON.stringify({ ok: false, message, ...(code ? { code } : {}) })}\n`,
      () => process.exit(1),
    );
  }
}
// Headless stop for the desktop's uninstall: the outcome as one JSON line on
// stdout. The uninstall waits for it, so it ends on its own after a while.
async function stopInstallation(
  options: ReturnType<typeof parseInstallerArguments>,
) {
  const { stopDesktopInstallation, stopDiagnosticsHome } =
    await import("./server/stop.js");
  const { recordStopOutcome, stopFailure } =
    await import("./server/stop-diagnostics.js");
  const diagnosticsHome = await stopDiagnosticsHome(
    options.home,
    options.extraHomes,
  );
  const failures: ReturnType<typeof stopFailure>[] = [];
  const save = () =>
    Promise.race([
      recordStopOutcome(diagnosticsHome, failures).catch(() => {
        process.stderr.write("Could not save stop diagnostics.\n");
      }),
      new Promise<void>((resolve) => setTimeout(resolve, 6_000)),
    ]);
  const stopBudgetMs = options.skipLocalModels ? 30_000 : 120_000;
  const watchdogMs = options.skipLocalModels ? 45_000 : 150_000;
  let expired = false;
  const watchdog = setTimeout(() => {
    expired = true;
    failures.push(stopFailure("helper", { name: "TimeoutError" }));
    void save().finally(() => process.exit(1));
  }, watchdogMs).unref();
  const deadlineAt = Date.now() + stopBudgetMs;
  const outcome = await stopDesktopInstallation({
    home: options.home,
    ...(options.extraHomes ? { extraHomes: options.extraHomes } : {}),
    ...(options.skipLocalModels ? { skipLocalModels: true } : {}),
    ...(options.daemonStateDirectory
      ? { daemonStateDirectory: options.daemonStateDirectory }
      : {}),
    ...(options.requestedAt !== undefined
      ? { requestedAt: options.requestedAt }
      : {}),
    instanceName: options.instanceName!,
    signal: AbortSignal.timeout(stopBudgetMs),
    deadlineAt,
    log: (message) => process.stderr.write(message.replace(/\n?$/, "\n")),
    onFailure: (stage, error) => failures.push(stopFailure(stage, error)),
  }).catch((error: unknown) => {
    failures.push(stopFailure("helper", error));
    return {
      failed: [
        {
          home: options.home,
          message: error instanceof Error ? error.message : String(error),
        },
      ],
    };
  });
  if (expired) return;
  clearTimeout(watchdog);
  await save();
  process.stdout.write(`${JSON.stringify(outcome)}\n`, () =>
    process.exit(outcome.failed.length ? 1 : 0),
  );
}
// Headless selective service stop for V2 upgrades: stops only the requested
// switchable services (`teamhub`, `node-services`, `web`) while keeping
// PostgreSQL and LiveKit running.
async function stopServicesCommand(
  options: ReturnType<typeof parseInstallerArguments>,
) {
  const [{ loadInstance }, { stopNativeReleaseServices }] = await Promise.all([
    import("@linger/local-installation/instance"),
    import("@linger/local-installation/native-source"),
  ]);
  const controller = new AbortController();
  process.once("SIGTERM", () => controller.abort());
  try {
    const instance = await loadInstance({
      name: options.instanceName!,
      home: options.home,
    });
    if (!instance) {
      process.stdout.write(
        `${JSON.stringify({
          ok: false,
          message: `No source instance named ${options.instanceName}.`,
        })}\n`,
        () => process.exit(1),
      );
      return;
    }
    const result = await stopNativeReleaseServices(instance, {
      services: options.stopServices!,
      signal: controller.signal,
      log: (message) => process.stderr.write(message.replace(/\n?$/, "\n")),
    });
    process.stdout.write(`${JSON.stringify({ ok: true, ...result })}\n`, () =>
      process.exit(0),
    );
  } catch (error: unknown) {
    process.stdout.write(
      `${JSON.stringify({
        ok: false,
        message: error instanceof Error ? error.message : String(error),
      })}\n`,
      () => process.exit(1),
    );
  }
}
// Starts only the instance's private PostgreSQL cluster without starting
// TeamHub, node-services, web, or LiveKit. Used during post-reboot V2
// pre-commit crash recovery so pg_restore can reach PostgreSQL first.
async function startDatabaseCommand(
  options: ReturnType<typeof parseInstallerArguments>,
) {
  const [{ loadInstance }, { startNativeDatabaseOnly }] = await Promise.all([
    import("@linger/local-installation/instance"),
    import("@linger/local-installation/native-source"),
  ]);
  const controller = new AbortController();
  process.once("SIGTERM", () => controller.abort());
  try {
    const instance = await loadInstance({
      name: options.instanceName!,
      home: options.home,
    });
    if (!instance) {
      process.stdout.write(
        `${JSON.stringify({
          ok: false,
          message: `No source instance named ${options.instanceName}.`,
        })}\n`,
        () => process.exit(1),
      );
      return;
    }
    const result = await startNativeDatabaseOnly(instance, {
      home: options.home,
      signal: controller.signal,
      log: (message) => process.stderr.write(message.replace(/\n?$/, "\n")),
    });
    process.stdout.write(`${JSON.stringify({ ok: true, ...result })}\n`, () =>
      process.exit(0),
    );
  } catch (error: unknown) {
    process.stdout.write(
      `${JSON.stringify({
        ok: false,
        message: error instanceof Error ? error.message : String(error),
      })}\n`,
      () => process.exit(1),
    );
  }
}
// Headless backend release switch for V2 incremental updates: switches only
// `teamhub` and `node-services` under the instance lock and native/state PID
// tracking while keeping PostgreSQL, LiveKit, and Web alive.
async function switchReleaseCommand(
  options: ReturnType<typeof parseInstallerArguments>,
) {
  const [
    { loadInstance },
    { restoreBaselineNativeRelease, switchNativeRelease },
  ] = await Promise.all([
    import("@linger/local-installation/instance"),
    import("@linger/local-installation/native-source"),
  ]);
  const controller = new AbortController();
  process.once("SIGTERM", () => controller.abort());
  try {
    const instance = await loadInstance({
      name: options.instanceName!,
      home: options.home,
    });
    if (!instance) {
      process.stdout.write(
        `${JSON.stringify({
          ok: false,
          message: `No source instance named ${options.instanceName}.`,
        })}\n`,
        () => process.exit(1),
      );
      return;
    }
    const result =
      options.switchRelease === "baseline"
        ? await restoreBaselineNativeRelease(instance, {
            home: options.home,
            ...(options.switchServices
              ? { services: options.switchServices }
              : {}),
            signal: controller.signal,
            log: (message) =>
              process.stderr.write(message.replace(/\n?$/, "\n")),
          })
        : await switchNativeRelease(instance, {
            home: options.home,
            appVersion: options.switchRelease!,
            ...(options.switchServices
              ? { services: options.switchServices }
              : {}),
            signal: controller.signal,
            log: (message) =>
              process.stderr.write(message.replace(/\n?$/, "\n")),
          });
    process.stdout.write(`${JSON.stringify({ ok: true, ...result })}\n`, () =>
      process.exit(0),
    );
  } catch (error: unknown) {
    process.stdout.write(
      `${JSON.stringify({
        ok: false,
        message: error instanceof Error ? error.message : String(error),
      })}\n`,
      () => process.exit(1),
    );
  }
}
// Detached background worker for cold first installs: extracts and verifies
// voice tools while the main install proceeds, then waits for "go\n" on stdin
// before starting native LiveKit.
async function prepareVoiceTools(
  options: ReturnType<typeof parseInstallerArguments>,
) {
  const { prepareVoiceToolsAndStartLiveKit } =
    await import("@linger/local-installation/native-source");
  const controller = new AbortController();
  const onStop = () => controller.abort();
  process.once("SIGTERM", onStop);
  process.once("SIGINT", onStop);
  try {
    await prepareVoiceToolsAndStartLiveKit({
      home: options.home,
      instanceName: options.instanceName!,
      waitForGoOnStdin: true,
      signal: controller.signal,
    });
  } catch (error) {
    process.stderr.write(
      `Background voice tools preparation failed: ${error instanceof Error ? error.message : String(error)}\n`,
    );
  } finally {
    process.off("SIGTERM", onStop);
    process.off("SIGINT", onStop);
  }
  process.exit(0);
}
// Headless setup commands for the desktop setup page, before anything is
// installed: JSON lines on stdout, codes on stdin only. SIGTERM stops a
// runtime install, sign-in or model download.
async function runSetupCommand(
  options: ReturnType<typeof parseInstallerArguments>,
) {
  const commands = await import("./server/setup-commands.js");
  const controller = new AbortController();
  const stop = () => controller.abort();
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  const write = (line: Record<string, unknown>) =>
    process.stdout.write(`${JSON.stringify(line)}\n`);
  const finish = (line: Record<string, unknown>, code: number) =>
    process.stdout.write(`${JSON.stringify(line)}\n`, () => process.exit(code));
  try {
    if (options.runtimeStatus) {
      finish(await commands.runtimeStatus(options.home), 0);
    } else if (options.prepareRuntime) {
      const outcome = await commands.prepareSetupRuntime(
        options.home,
        commands.setupRuntime(options.prepareRuntime),
        { signal: controller.signal, write },
      );
      finish({ outcome }, outcome.installed ? 0 : 1);
    } else if (options.runtimeLogin) {
      const { createInterface } = await import("node:readline");
      const method = options.deviceLogin
        ? ("device" as const)
        : options.browserLogin
          ? ("browser" as const)
          : undefined;
      await commands.setupRuntimeLogin(
        options.home,
        commands.setupRuntime(options.runtimeLogin),
        {
          signal: controller.signal,
          write,
          codes: createInterface({ input: process.stdin }),
          ...(method ? { method } : {}),
        },
      );
      finish({ ended: true }, 0);
    } else if (options.checkModel) {
      const check = await commands.checkLocalModel(
        options.home,
        commands.libraryModel(options.checkModel),
        {
          signal: controller.signal,
          ...(options.daemonStateDirectory
            ? { daemonStateDirectory: options.daemonStateDirectory }
            : {}),
        },
      );
      finish({ ...check }, 0);
    } else if (options.downloadModel) {
      const outcome = await commands.downloadLocalModel(
        options.home,
        commands.libraryModel(options.downloadModel),
        {
          signal: controller.signal,
          write,
          ...(options.daemonStateDirectory
            ? { daemonStateDirectory: options.daemonStateDirectory }
            : {}),
        },
      );
      finish({ outcome }, outcome.state === "done" ? 0 : 1);
    }
  } catch (error) {
    finish(
      {
        error: controller.signal.aborted
          ? "Stopped."
          : error instanceof Error
            ? error.message.slice(0, 600)
            : String(error),
      },
      controller.signal.aborted ? 130 : 1,
    );
  }
}
async function serve(options: ReturnType<typeof parseInstallerArguments>) {
  const { createVoiceToolsBackgroundLauncher } =
    await import("@linger/local-installation/native-source");
  const server = await launchInstaller({
    ...options,
    sourceRepo: options.sourceRepo!,
    launchVoiceToolsBackground: createVoiceToolsBackgroundLauncher(
      fileURLToPath(import.meta.url),
    ),
  });
  process.stdout.write(
    `Installer is running at ${server.origin}\nPrivate session launcher: ${path.join(options.home, "installer", "launch.html")}\n`,
  );
  const stop = () => {
    void server.close();
  };
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  await server.closed;
}
// A packaged installer (the desktop client bundles one) carries the
// publisher's pinned localmodels, native PostgreSQL and Native voice tools
// next to it, in distribution.json.
export async function loadPublishedSources(
  file: string,
  environment: NodeJS.ProcessEnv = process.env,
) {
  const [
    localmodelsTool,
    {
      readPublishedNativeSources,
      readPublishedSearchTools,
      readPublishedVoiceTools,
    },
  ] = await Promise.all([
    import("@linger/local-installation/localmodels-tool"),
    import("@linger/local-installation/native-dependencies"),
  ]);
  const tool = await localmodelsTool.readPublishedTool(file);
  if (tool && !environment.LINGER_LOCALMODELS_TOOL_JSON) {
    environment.LINGER_LOCALMODELS_TOOL_JSON = JSON.stringify(tool);
    if (!environment.LINGER_LOCALMODELS_TOOL_ARCHIVE) {
      const bundledArchive = localmodelsTool.bundledToolArchivePath(file);
      if (bundledArchive)
        environment.LINGER_LOCALMODELS_TOOL_ARCHIVE = bundledArchive;
    }
  }
  const native = await readPublishedNativeSources(file);
  if (native && !environment.LINGER_NATIVE_DEPENDENCIES_JSON)
    environment.LINGER_NATIVE_DEPENDENCIES_JSON = JSON.stringify(native);
  const voice = await readPublishedVoiceTools(file);
  if (voice && !environment.LINGER_NATIVE_VOICE_TOOLS_JSON)
    environment.LINGER_NATIVE_VOICE_TOOLS_JSON = JSON.stringify(voice);
  const search = await readPublishedSearchTools(file);
  if (search && !environment.LINGER_NATIVE_SEARCH_TOOLS_JSON)
    environment.LINGER_NATIVE_SEARCH_TOOLS_JSON = JSON.stringify(search);
}
if (
  process.argv[1] &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  let options: ReturnType<typeof parseInstallerArguments> | undefined;
  try {
    options = parseInstallerArguments(process.argv.slice(2));
    await loadPublishedSources(
      fileURLToPath(new URL("distribution.json", import.meta.url)),
    );
  } catch (error) {
    failedToStart(error);
  }
  // Installs from before the rename move to the Linger home once, before
  // any mode opens it; --migrate does only that, for the desktop client.
  // Inspecting or stopping for an uninstall or a quit never migrates it.
  // Only --migrate reports the instances it skipped, as warnings and as one
  // JSON line on stdout: the desktop runs it first, and in the other modes a
  // warning on stderr would read as the reason a start failed. A skipped
  // instance is refused with its own error when a mode opens it.
  let skipped: LegacyInstanceSkipped[] = [];
  // Setup commands run before an installation and need no migration.
  if (
    options &&
    legacyMigrationEnabled() &&
    !options.inspect &&
    !options.stop &&
    !options.stopServices &&
    !options.startDatabase &&
    !options.switchRelease &&
    !options.prepareVoiceTools &&
    !setupCommand(options)
  )
    await import("@linger/local-installation/legacy-migration")
      .then(async ({ migrateLegacyInstallation }) => {
        skipped = await migrateLegacyInstallation({ home: options!.home });
        if (options?.migrate)
          for (const entry of skipped)
            process.stderr.write(`${legacySkippedWarning(entry)}\n`);
      })
      .catch((error: unknown) => {
        failedToStart(error);
        options = undefined;
      });
  if (options?.stop) await stopInstallation(options);
  else if (options?.stopServices) await stopServicesCommand(options);
  else if (options?.startDatabase) await startDatabaseCommand(options);
  else if (options?.switchRelease) await switchReleaseCommand(options);
  else if (options?.prepareVoiceTools) await prepareVoiceTools(options);
  else if (options?.migrate)
    process.stdout.write(`${JSON.stringify({ skipped })}\n`, () =>
      process.exit(0),
    );
  else if (options?.userKeys) await userKeys(options);
  else if (options && setupCommand(options)) await runSetupCommand(options);
  else if (options?.byokCommand)
    await byokEndpointCommand(options, options.byokCommand);
  else if (options?.inspect) await inspect(options);
  else if (options?.resume) await resume(options);
  else if (options) await serve(options).catch(serveFailed);
}
