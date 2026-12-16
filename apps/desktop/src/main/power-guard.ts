import { execFile, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";

import type { DesktopSettings } from "../shared/api.js";
import type { ComputerDaemonModule } from "./computer-daemon.js";
import type { Module, ModuleContext } from "./modules.js";

interface LidHelper {
  readonly command: string;
  readonly args: readonly string[];
  readonly restoreArgs?: readonly string[];
  readonly platform: NodeJS.Platform;
}

export function closedLidHelper(
  platform: NodeJS.Platform,
  directory: string,
): LidHelper | undefined {
  switch (platform) {
    case "darwin":
      return {
        platform,
        command: path.join(
          directory,
          "LingerWindowShare.app/Contents/MacOS/linger-window-share",
        ),
        args: ["--keep-online"],
        restoreArgs: ["--restore-power"],
      };
    case "win32":
      return {
        platform,
        command: path.join(directory, "linger-computer-daemon.exe"),
        args: ["--keep-online"],
        restoreArgs: ["--restore-power"],
      };
    case "linux":
      return {
        platform,
        command:
          [
            "/usr/bin/systemd-inhibit",
            "/usr/bin/elogind-inhibit",
            "/run/current-system/sw/bin/systemd-inhibit",
          ].find(existsSync) ?? "/usr/bin/systemd-inhibit",
        args: [
          "--who=Linger",
          "--why=Keep online",
          "--what=handle-lid-switch:sleep",
          "--mode=block",
          "/bin/sh",
          "-c",
          // logind acquires both locks before starting this command. EOF
          // releases them even if Electron exits without shutting down.
          "printf '\\001'; read -r unused || :",
        ],
      };
  }
}

type PowerEvent =
  | "suspend"
  | "resume"
  | "on-ac"
  | "on-battery"
  | "lock-screen"
  | "unlock-screen";

// Electron's powerSaveBlocker and powerMonitor, injected for tests.
export interface PowerApi {
  readonly closedLidHelper?: LidHelper;
  block(): number;
  unblock(id: number): void;
  onPowerEvent(listener: (kind: PowerEvent) => void): () => void;
}

// Keeps the system awake briefly after a background model call finishes so
// chained steps (such as multi-batch Wiki refreshes or Wiki -> Daily ->
// dreaming) do not sleep between calls.
export const MODEL_ACTIVITY_TAIL_MS = 3 * 60_000;

// Keeps the system awake while operations, background model invocations, or
// installations run, or in always-on mode. The daemon reconnects by itself
// after a resume.
export class PowerGuardModule implements Module {
  readonly name = "PowerGuard";
  readonly dependsOn = ["ComputerDaemon"];
  readonly #power: PowerApi;
  #ctx: ModuleContext | undefined;
  #running = 0;
  #modelInvokes = 0;
  #modelTail: NodeJS.Timeout | undefined;
  #installing = false;
  #updatingDriver = false;
  #blocker: number | undefined;
  #closedLid: DesktopSettings["closedLid"];
  #stopLid?: () => void;
  #refreshLid?: () => void;
  #lidRevision = 0;
  readonly #children = new Set<Promise<void>>();
  #lastEmitted:
    | { readonly active: boolean; readonly alwaysOn: boolean }
    | undefined;
  readonly #unsubscribe: (() => void)[] = [];

  constructor(power: PowerApi) {
    this.#power = power;
    this.#closedLid = power.closedLidHelper ? "off" : undefined;
  }

  get closedLid(): DesktopSettings["closedLid"] {
    return this.#closedLid;
  }

  async start(ctx: ModuleContext): Promise<void> {
    this.#ctx = ctx;
    const daemon = ctx.get<ComputerDaemonModule>("ComputerDaemon");
    this.#running = daemon.running();
    this.#modelInvokes = daemon.modelInvokes();
    this.#unsubscribe.push(
      ctx.bus.on("runtime.activity", (running) => {
        this.#running = running;
        this.#apply();
      }),
      ctx.bus.on("runtime.model_activity", (modelInvokes) => {
        const previous = this.#modelInvokes;
        this.#modelInvokes = modelInvokes;
        if (modelInvokes > 0) this.#clearModelTail();
        else if (previous > 0) this.#armModelTail();
        this.#apply();
      }),
      ctx.bus.on("local-server.busy", (busy) => {
        this.#installing = busy;
        this.#apply();
      }),
      ctx.bus.on("driver-update.busy", (busy) => {
        this.#updatingDriver = busy;
        this.#apply();
      }),
      this.#power.onPowerEvent((kind) => {
        ctx.log.info("power.event", { kind });
        if (kind === "resume" || kind === "on-ac" || kind === "on-battery") {
          this.#refreshLid?.();
        }
      }),
    );
    this.#apply();
  }

  async stop(): Promise<void> {
    for (const off of this.#unsubscribe.splice(0)) off();
    this.#clearModelTail();
    this.#release();
    this.#stopLid?.();
    await Promise.all(this.#children);
  }

  alwaysOn(): boolean {
    return this.#ctx!.config.get().preventSleep;
  }

  setAlwaysOn(on: boolean): void {
    this.#ctx!.config.update({ preventSleep: on });
    this.#apply();
  }

  active(): boolean {
    return this.#blocker !== undefined;
  }

  #armModelTail(): void {
    this.#clearModelTail();
    this.#modelTail = setTimeout(() => {
      this.#modelTail = undefined;
      this.#apply();
    }, MODEL_ACTIVITY_TAIL_MS);
    this.#modelTail.unref?.();
  }

  #clearModelTail(): void {
    if (!this.#modelTail) return;
    clearTimeout(this.#modelTail);
    this.#modelTail = undefined;
  }

  #apply(): void {
    const alwaysOn = this.alwaysOn();
    // Only the user's explicit preference may change lid behavior. Operations
    // can keep the idle blocker alive independently of that preference.
    if (
      this.#closedLid !== undefined &&
      this.#lastEmitted?.alwaysOn !== alwaysOn
    ) {
      this.#lidRevision++;
      if (alwaysOn) this.#holdLid(true);
      else {
        if (!this.#lastEmitted || this.#closedLid === "failed")
          this.#recoverPower();
        this.#stopLid?.();
        this.#closedLid = "off";
      }
    }
    const want =
      alwaysOn ||
      this.#running > 0 ||
      this.#modelInvokes > 0 ||
      this.#modelTail !== undefined ||
      this.#installing ||
      this.#updatingDriver;
    if (want && this.#blocker === undefined) {
      this.#blocker = this.#power.block();
      this.#ctx!.log.info("power.blocking", {
        running: this.#running,
        model_invokes: this.#modelInvokes,
        installing: this.#installing,
        updating_driver: this.#updatingDriver,
      });
    } else if (!want) {
      this.#release();
    }
    const active = this.active();
    if (
      this.#lastEmitted?.active === active &&
      this.#lastEmitted.alwaysOn === alwaysOn
    )
      return;
    this.#lastEmitted = { active, alwaysOn };
    this.#ctx!.bus.emit("power.changed");
  }

  #track(child: Promise<void>): void {
    this.#children.add(child);
    void child.then(() => this.#children.delete(child));
  }

  // Native recovery checks for an outstanding claim and other live holders.
  // An older release cannot change the status of a newer preference.
  #recoverPower(releaseRevision?: number): Promise<void> | undefined {
    const helper = this.#power.closedLidHelper;
    // Linux inhibitors expire with the process and leave no settings to restore.
    if (!helper?.restoreArgs) return;
    const revision = releaseRevision ?? this.#lidRevision;
    const failed = () => {
      if (revision !== this.#lidRevision || this.alwaysOn()) return;
      this.#closedLid = "failed";
      this.#ctx!.bus.emit("power.changed");
    };
    const { command, restoreArgs } = helper;
    const recovery = new Promise<void>((resolve) => {
      execFile(
        command,
        restoreArgs,
        { windowsHide: true, timeout: 3500, killSignal: "SIGKILL" },
        (error, _stdout, stderr) => {
          if (error) {
            this.#ctx!.log.warn("power.restore_failed", {
              code: error.code,
              stderr: stderr.slice(0, 2048),
            });
            failed();
          }
          resolve();
        },
      );
    });
    this.#track(recovery);
    return recovery;
  }

  #holdLid(canRetry: boolean): void {
    const ctx = this.#ctx!;
    this.#closedLid = "starting";
    const helper = this.#power.closedLidHelper!;
    const child = spawn(helper.command, helper.args, {
      windowsHide: true,
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stderr = "";
    child.stderr.setEncoding("utf8").on("data", (text: string) => {
      if (stderr.length < 2048) stderr += text.slice(0, 2048 - stderr.length);
    });
    let releaseRevision: number | undefined;
    let timeout = setTimeout(() => {
      ctx.log.warn("power.lid_timeout");
      child.stdin.end();
      child.kill("SIGKILL");
    }, 5_000);
    const stopped = new Promise<void>((resolve) => {
      child.once("close", (code, signal) => {
        clearTimeout(timeout);
        if (this.#stopLid !== stop) {
          if (code !== 0) {
            ctx.log.warn("power.lid_release_failed", { code, signal, stderr });
            resolve(this.#recoverPower(releaseRevision));
          } else resolve();
          return;
        }
        this.#stopLid = undefined;
        this.#refreshLid = undefined;
        if (
          code === 0 &&
          !child.killed &&
          this.#closedLid === "starting" &&
          helper.platform === "darwin"
        ) {
          // A Mac without a lid exits normally without acknowledging a hold.
          this.#closedLid = undefined;
        } else if (
          canRetry &&
          !child.killed &&
          (signal ||
            (this.#closedLid === "active" &&
              code !== 0 &&
              !(helper.platform === "win32" && code === 1)))
        ) {
          ctx.log.warn("power.lid_restarting", { code, signal });
          this.#holdLid(false);
        } else {
          ctx.log.warn("power.lid_failed", { code, signal, stderr });
          this.#closedLid = "failed";
        }
        resolve(
          this.#closedLid === "failed" ? this.#recoverPower() : undefined,
        );
        ctx.bus.emit("power.changed");
      });
    });
    this.#track(stopped);
    const stop = () => {
      releaseRevision = this.#lidRevision;
      this.#stopLid = undefined;
      this.#refreshLid = undefined;
      child.stdin.end();
      // Budget 1.2 s for EOF and 3.5 s for recovery within the host's 5 s deadline.
      clearTimeout(timeout);
      timeout = setTimeout(() => {
        ctx.log.warn("power.lid_release_timeout");
        child.kill("SIGKILL");
      }, 1_200);
    };
    this.#stopLid = stop;
    child.stdin.on("error", (error) => {
      ctx.log.warn("power.lid_pipe_error", { error: String(error) });
    });
    child.once("error", (error) => {
      ctx.log.warn("power.lid_helper_error", { error: String(error) });
    });
    child.stdout.once("data", (chunk: Buffer) => {
      if (this.#stopLid !== stop || child.killed || chunk[0] !== 1) return;
      clearTimeout(timeout);
      if (helper.platform === "darwin")
        this.#refreshLid = () => child.stdin.write("1");
      this.#closedLid = "active";
      ctx.log.info("power.lid_active");
      ctx.bus.emit("power.changed");
    });
  }

  #release(): void {
    if (this.#blocker === undefined) return;
    this.#power.unblock(this.#blocker);
    this.#blocker = undefined;
    this.#ctx?.log.info("power.released");
  }
}
