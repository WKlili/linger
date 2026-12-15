// The model sources the setup page offers before anything is installed: the
// subscription runtimes (Claude Code, Codex, Pi) with their install and
// sign-in, and the local model downloading in the background after the
// person left its installation's wait for another source. Each runs a headless installer command
// (installer.js --runtime-status, --prepare-runtime, --runtime-login,
// --download-local-model) that answers in JSON lines; LocalServer supplies
// how to run it.

import {
  steadyModelDownload,
  type SteadyModelDownload,
} from "@linger/service-kit/steady-download";

import type {
  SetupBackgroundModel,
  SetupRuntimeName,
  SetupRuntimeRow,
  SetupSignInReason,
} from "../shared/setup.js";

export const SETUP_RUNTIME_NAMES: readonly SetupRuntimeName[] = [
  "claude",
  "codex",
  "pi",
  "antigravity",
];

// A headless installer command. Each stdout line is parsed as JSON and
// handed to onLine; write sends a line on its stdin; stop ends it (SIGTERM),
// and done resolves with its exit code.
export interface SetupCommandProcess {
  write(line: string): void;
  stop(): void;
  readonly done: Promise<number>;
}
export type SetupCommandRunner = (
  args: readonly string[],
  options: {
    // Runs on the pinned Node.js an installation uses rather than the app's
    // own (an install of a runtime records the Node.js it runs on).
    readonly pinnedNode?: boolean;
    // The person's terminal environment, as the setup check uses.
    readonly inspect?: boolean;
    readonly onLine: (line: Record<string, unknown>) => void;
  },
) => Promise<SetupCommandProcess>;

const record = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" ? (value as Record<string, unknown>) : {};
const count = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isFinite(value) && value >= 0
    ? Math.round(value)
    : undefined;
const text = (value: unknown, max = 600): string | undefined =>
  typeof value === "string" && value ? value.slice(0, max) : undefined;
const signInReason = (value: unknown): SetupSignInReason | undefined =>
  value === "timed_out" || value === "ended" || value === "unavailable"
    ? value
    : undefined;

export class SetupRuntimes {
  readonly #run: SetupCommandRunner;
  readonly #changed: () => void;
  readonly #openExternal: ((url: string) => Promise<void>) | undefined;
  readonly #platform: NodeJS.Platform;
  #rows = new Map<SetupRuntimeName, SetupRuntimeRow>();
  #checked = false;
  #checking: Promise<void> | undefined;
  #checkProcess: SetupCommandProcess | undefined;
  #generation = 0;
  #processes = new Map<SetupRuntimeName, SetupCommandProcess>();
  #opened = new Map<SetupRuntimeName, string>();
  #cancelled = new Set<SetupRuntimeName>();
  #signInMode = new Map<SetupRuntimeName, "browser" | "device">();
  #signInGeneration = new Map<SetupRuntimeName, number>();

  constructor(options: {
    run: SetupCommandRunner;
    changed: () => void;
    openExternal?: (url: string) => Promise<void>;
    platform?: NodeJS.Platform;
  }) {
    this.#run = options.run;
    this.#changed = options.changed;
    this.#openExternal = options.openExternal;
    this.#platform = options.platform ?? process.platform;
  }

  // Absent until the first check, install or sign-in starts.
  rows(): readonly SetupRuntimeRow[] | undefined {
    if (!this.#checked && !this.#checking && !this.#rows.size) return undefined;
    return SETUP_RUNTIME_NAMES.map(
      (runtime) =>
        this.#rows.get(runtime) ?? {
          runtime,
          installed: false,
          signedIn: false,
          state: "checking",
        },
    );
  }

  // The subscription runtimes signed in now, Codex first: the one the
  // installation runs by default, then the others it also configures.
  signedIn(): ("codex" | "claude" | "antigravity")[] {
    return (["codex", "claude", "antigravity"] as const).filter(
      (runtime) => this.#rows.get(runtime)?.signedIn,
    );
  }

  busy(): boolean {
    return SETUP_RUNTIME_NAMES.some((runtime) => this.#working(runtime));
  }

  #working(runtime: SetupRuntimeName): boolean {
    const state = this.#rows.get(runtime)?.state;
    return state === "installing" || state === "signing_in";
  }

  // Reads each runtime's install and sign-in from this computer again.
  check(): Promise<void> {
    const generation = this.#generation;
    if (!this.#checking) {
      const running = this.#check(generation).finally(() => {
        if (this.#checking === running) this.#checking = undefined;
        if (this.#generation === generation) this.#changed();
      });
      this.#checking = running;
    }
    this.#changed();
    return this.#checking;
  }

  async #check(generation: number): Promise<void> {
    let report: Record<string, unknown> = {};
    let child: SetupCommandProcess | undefined;
    try {
      child = await this.#run(["--runtime-status"], {
        inspect: true,
        onLine: (line) => {
          if (this.#generation !== generation) return;
          if (Array.isArray(line.runtimes)) report = line;
        },
      });
      if (this.#generation !== generation) {
        child.stop();
        return;
      }
      this.#checkProcess = child;
      await child.done;
    } catch {
      // Unknown rows read as not installed; Check again asks once more.
    } finally {
      if (child && this.#checkProcess === child) this.#checkProcess = undefined;
    }
    if (this.#generation !== generation) return;
    const found = new Map<string, Record<string, unknown>>();
    for (const row of Array.isArray(report.runtimes) ? report.runtimes : [])
      found.set(String(record(row).runtime), record(row));
    for (const runtime of SETUP_RUNTIME_NAMES) {
      const current = this.#rows.get(runtime);
      // A runtime setup is installing or signing in keeps that state.
      if (current && current.state !== "checking" && current.state !== "idle")
        continue;
      const row = found.get(runtime) ?? {};
      const version = text(row.version, 80);
      this.#rows.set(runtime, {
        runtime,
        installed: row.installed === true,
        signedIn: runtime !== "pi" && row.signedIn === true,
        ...(version ? { version } : {}),
        state: "idle",
        ...(current?.failed
          ? {
              failed: current.failed,
              ...(current.reason ? { reason: current.reason } : {}),
              message: current.message ?? "",
            }
          : {}),
      });
    }
    this.#checked = true;
  }

  #set(runtime: SetupRuntimeName, row: Partial<SetupRuntimeRow>): void {
    const current = this.#rows.get(runtime) ?? {
      runtime,
      installed: false,
      signedIn: false,
      state: "idle" as const,
    };
    this.#rows.set(runtime, { ...current, ...row });
    this.#changed();
  }

  // Installs the runtime the way an installation does, with its bytes.
  async install(runtime: SetupRuntimeName): Promise<void> {
    if (this.#working(runtime)) return;
    const generation = this.#generation;
    const {
      failed: _f,
      reason: _r,
      message: _m,
      ...current
    } = this.#rows.get(runtime) ??
    ({ runtime, installed: false, signedIn: false, state: "idle" } as const);
    this.#rows.set(runtime, {
      ...current,
      state: "installing",
      install: { completed: 0 },
    });
    this.#changed();
    let outcome: Record<string, unknown> = {};
    let error: string | undefined;
    let child: SetupCommandProcess | undefined;
    try {
      child = await this.#run(["--prepare-runtime", runtime], {
        pinnedNode: true,
        onLine: (line) => {
          if (this.#generation !== generation) return;
          if (line.event === "progress") {
            const completed = count(line.completed);
            const total = count(line.total);
            if (completed === undefined) return;
            this.#set(runtime, {
              install: { completed, ...(total ? { total } : {}) },
            });
          } else if (line.outcome) outcome = record(line.outcome);
          else if (line.error) error = text(line.error);
        },
      });
      if (this.#generation !== generation) {
        child.stop();
        return;
      }
      this.#processes.set(runtime, child);
      // Cancelled while it was starting.
      if (this.#cancelled.has(runtime)) child.stop();
      await child.done;
    } catch (failure) {
      error = failure instanceof Error ? failure.message : String(failure);
    } finally {
      if (child && this.#processes.get(runtime) === child)
        this.#processes.delete(runtime);
    }
    if (this.#generation !== generation) return;
    const installed = outcome.installed === true;
    const cancelled = this.#cancelled.delete(runtime);
    const { install: _i, ...rest } = this.#rows.get(runtime)!;
    this.#rows.set(runtime, {
      ...rest,
      installed: installed || rest.installed,
      signedIn: runtime !== "pi" && outcome.signedIn === true,
      state: "idle",
      ...(installed || cancelled
        ? {}
        : {
            failed: "install" as const,
            message: text(outcome.message) ?? error ?? "",
          }),
    });
    this.#changed();
  }

  // Starts the runtime's own sign-in: the vendor's page opens in the
  // browser (the CLI opens it on macOS and Windows; a device login and
  // Linux open it from here). Snapshots follow until signed in or ended.
  async signIn(
    runtime: "codex" | "claude" | "antigravity",
    device = false,
  ): Promise<void> {
    const mode: "browser" | "device" =
      runtime === "codex" && device ? "device" : "browser";
    const existing = this.#rows.get(runtime);
    const switching =
      existing?.state === "signing_in" &&
      runtime === "codex" &&
      this.#signInMode.get(runtime) !== mode;
    if (this.#working(runtime) && !switching) return;
    const baseGeneration = this.#generation;
    const generation = (this.#signInGeneration.get(runtime) ?? 0) + 1;
    this.#signInGeneration.set(runtime, generation);
    this.#signInMode.set(runtime, mode);
    this.#cancelled.delete(runtime);
    if (switching) {
      const previous = this.#processes.get(runtime);
      this.#processes.delete(runtime);
      previous?.stop();
    }
    const {
      failed: _f,
      reason: _r,
      message: _m,
      signIn: _s,
      ...current
    } = existing ?? {
      runtime,
      installed: true,
      signedIn: false,
      state: "idle" as const,
    };
    this.#rows.set(runtime, { ...current, state: "signing_in", signIn: {} });
    this.#opened.delete(runtime);
    this.#changed();
    let failed: string | undefined;
    let reason: SetupSignInReason | undefined;
    let ready = false;
    let child: SetupCommandProcess | undefined;
    const browser =
      runtime === "codex" && !device && this.#platform === "linux";
    const stale = () =>
      this.#generation !== baseGeneration ||
      this.#signInGeneration.get(runtime) !== generation;
    try {
      child = await this.#run(
        [
          "--runtime-login",
          runtime,
          ...(device && runtime === "codex"
            ? ["--device-login"]
            : browser
              ? ["--browser-login"]
              : []),
        ],
        {
          onLine: (line) => {
            if (stale()) return;
            if (line.state === "ready") {
              ready = true;
              return;
            }
            if (line.state === "failed") {
              reason = signInReason(line.reason);
              failed = text(line.message) ?? text(line.reason) ?? "";
              return;
            }
            if (line.error) {
              failed = text(line.error) ?? "";
              return;
            }
            if (line.state !== "waiting_user" && line.state !== "starting")
              return;
            const url = text(line.url, 4096);
            const deviceCode = text(line.deviceCode, 64);
            const previous = this.#rows.get(runtime)?.signIn;
            this.#set(runtime, {
              signIn: {
                ...(url ? { url } : {}),
                ...(url && deviceCode ? { deviceCode } : {}),
                ...(url && line.acceptsCode === true
                  ? { acceptsCode: true }
                  : {}),
                ...(previous?.browserFailed && previous.url === url
                  ? { browserFailed: true }
                  : {}),
              },
            });
            if (
              url &&
              (deviceCode || browser || line.browserCaptured === true) &&
              this.#opened.get(runtime) !== url
            ) {
              this.#opened.set(runtime, url);
              void this.openPage(runtime);
            }
          },
        },
      );
      if (stale()) {
        child.stop();
        return;
      }
      this.#processes.set(runtime, child);
      // Cancelled while it was starting.
      if (this.#cancelled.has(runtime)) child.stop();
      await child.done;
    } catch (error) {
      failed = error instanceof Error ? error.message : String(error);
    } finally {
      if (child && this.#processes.get(runtime) === child)
        this.#processes.delete(runtime);
    }
    if (stale()) return;
    this.#signInMode.delete(runtime);
    if (this.#cancelled.delete(runtime)) {
      failed = undefined;
      reason = undefined;
    }
    const { signIn: _signIn, ...rest } = this.#rows.get(runtime)!;
    this.#rows.set(runtime, {
      ...rest,
      state: "idle",
      signedIn: ready || rest.signedIn,
      ...(ready || failed === undefined
        ? {}
        : {
            failed: "signin" as const,
            ...(reason ? { reason } : {}),
            message: failed,
          }),
    });
    this.#changed();
  }

  // Gives Claude Code's login the code its page showed.
  code(runtime: "codex" | "claude" | "antigravity", code: string): void {
    this.#processes.get(runtime)?.write(code.trim());
  }

  // Stops an install or sign-in setup started; the row reads as before it.
  cancel(runtime: SetupRuntimeName): void {
    if (!this.#working(runtime)) return;
    this.#cancelled.add(runtime);
    this.#processes.get(runtime)?.stop();
  }

  async openPage(runtime: SetupRuntimeName): Promise<void> {
    const url = this.#rows.get(runtime)?.signIn?.url;
    if (!url || !this.#openExternal || new URL(url).protocol !== "https:")
      return;
    let failed = false;
    try {
      await this.#openExternal(url);
    } catch {
      failed = true;
    }
    const signIn = this.#rows.get(runtime)?.signIn;
    if (signIn?.url !== url || !!signIn.browserFailed === failed) return;
    this.#set(runtime, { signIn: { ...signIn, browserFailed: failed } });
  }

  signInLink(runtime: SetupRuntimeName, what: "url" | "code"): string {
    const signIn = this.#rows.get(runtime)?.signIn;
    return (what === "code" ? signIn?.deviceCode : signIn?.url) ?? "";
  }

  // Stops any in-flight check, install or sign-in and clears cached rows so a
  // fresh check reads the newly chosen install location.
  reset(): void {
    const shouldRecheck =
      this.#checked || this.#checking !== undefined || this.#rows.size > 0;
    if (!shouldRecheck) return;
    this.#generation += 1;
    this.#checked = false;
    this.#checking = undefined;
    this.#checkProcess?.stop();
    this.#checkProcess = undefined;
    for (const process of this.#processes.values()) process.stop();
    this.#processes.clear();
    this.#rows.clear();
    this.#opened.clear();
    this.#cancelled.clear();
    this.#signInMode.clear();
    this.#signInGeneration.clear();
    void this.check();
  }

  stopAll(): void {
    this.#checkProcess?.stop();
    for (const runtime of SETUP_RUNTIME_NAMES) this.cancel(runtime);
  }
}

// The local model left from its installation's wait, downloading into the
// model library while another source runs; once done, Settings › Models offers it. It stops with the app;
// Settings › Models resumes a download that stopped.
export class BackgroundModel {
  readonly #run: SetupCommandRunner;
  readonly #changed: () => void;
  #state: SetupBackgroundModel | undefined;
  #process: SetupCommandProcess | undefined;
  #active: Promise<void> | undefined;
  #starting = false;
  #stopped = false;

  constructor(options: { run: SetupCommandRunner; changed: () => void }) {
    this.#run = options.run;
    this.#changed = options.changed;
  }

  state(): SetupBackgroundModel | undefined {
    return this.#state;
  }

  // Starts the download once; a failed one starts again. `seed` is how far
  // the install had got before the person left its wait, shown until the
  // download's own first count arrives.
  start(
    model: string,
    seed?: { readonly completed: number; readonly total?: number },
  ): Promise<void> {
    if (
      this.#starting ||
      this.#stopped ||
      (this.#state?.model === model && this.#state.state === "done")
    )
      return Promise.resolve();
    this.#starting = true;
    const run = this.#start(model, seed).finally(() => {
      if (this.#active === run) this.#active = undefined;
    });
    this.#active = run;
    return run;
  }

  async #start(
    model: string,
    seed?: { readonly completed: number; readonly total?: number },
  ): Promise<void> {
    const earlier =
      this.#state?.model === model
        ? { completed: this.#state.completed, total: this.#state.total }
        : seed;
    this.#state = {
      model,
      state: "downloading",
      completed: earlier?.completed ?? 0,
      ...(earlier?.total ? { total: earlier.total } : {}),
    };
    this.#changed();
    let steady: SteadyModelDownload | null = earlier
      ? steadyModelDownload(null, "downloading", {
          done_bytes: earlier.completed,
          step: "download",
          total_bytes: earlier.total ?? 0,
        })
      : null;
    let outcome: Record<string, unknown> = {};
    let error: string | undefined;
    try {
      this.#process = await this.#run(["--download-local-model", model], {
        onLine: (line) => {
          if (line.event === "progress") {
            const incomingCompleted = count(line.completed);
            if (incomingCompleted === undefined) return;
            const incomingTotal = count(line.total);
            const incomingRate = count(line.bytesPerSecond);
            const incomingPhase =
              line.phase === "verify" ? "verify" : "download";
            const merged = steadyModelDownload(
              steady,
              "downloading",
              {
                bytes_per_second: incomingRate,
                done_bytes: incomingCompleted,
                step: incomingPhase,
                total_bytes: incomingTotal ?? 0,
              },
              { nowMs: Date.now() },
            );
            if (!merged) return;
            steady = merged;
            const rate = merged.verifying
              ? 0
              : merged.bytesPerSecond > 0
                ? merged.bytesPerSecond
                : incomingRate;
            this.#state = {
              model,
              state: "downloading",
              phase: merged.verifying ? "verify" : "download",
              completed: merged.doneBytes,
              ...(merged.totalBytes > 0 ? { total: merged.totalBytes } : {}),
              ...(rate !== undefined ? { bytesPerSecond: rate } : {}),
            };
            this.#changed();
          } else if (line.outcome) outcome = record(line.outcome);
          else if (line.error) error = text(line.error);
        },
      });
      if (this.#stopped) this.#process.stop();
      await this.#process.done;
    } catch (failure) {
      error = failure instanceof Error ? failure.message : String(failure);
    } finally {
      this.#process = undefined;
      this.#starting = false;
    }
    const previous = this.#state!;
    const code = text(outcome.code, 80);
    this.#state =
      outcome.state === "done"
        ? {
            model,
            state: "done",
            completed: previous.total ?? previous.completed,
            ...(previous.total ? { total: previous.total } : {}),
          }
        : {
            model,
            state: "failed",
            completed: previous.completed,
            ...(previous.total ? { total: previous.total } : {}),
            ...(code ? { code } : {}),
            message: text(outcome.message) ?? error ?? "",
          };
    this.#changed();
  }

  // Ends the download for good: the app is quitting.
  stop(): void {
    this.#stopped = true;
    this.#process?.stop();
  }

  // Stops any active download and waits briefly for its child process to exit
  // so it releases `daemon-localmodels.lock` before quit stops local models.
  async stopAndWait(timeoutMs = 3_000): Promise<void> {
    this.stop();
    const active = this.#active;
    if (!active) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        active.catch(() => undefined),
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, timeoutMs);
          timer.unref?.();
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }
}
