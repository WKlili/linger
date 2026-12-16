import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import {
  closedLidHelper,
  MODEL_ACTIVITY_TAIL_MS,
  PowerGuardModule,
  type PowerApi,
} from "./power-guard.js";
import {
  stubModule,
  tempDirectory,
  testHost,
  waitForInstaller,
} from "./test-support.js";

afterEach(() => {
  vi.useRealTimers();
});

const setup = async (
  preventSleep = false,
  initial: {
    readonly running?: number;
    readonly modelInvokes?: number;
    readonly helper?: PowerApi["closedLidHelper"];
  } = {},
) => {
  const blocks: number[] = [];
  let powerListener: Parameters<PowerApi["onPowerEvent"]>[0] | undefined;
  let next = 0;
  const power: PowerApi = {
    closedLidHelper: initial.helper,
    block: () => {
      next += 1;
      blocks.push(next);
      return next;
    },
    unblock: (id) => {
      blocks.splice(blocks.indexOf(id), 1);
    },
    onPowerEvent: (listener) => {
      powerListener = listener;
      return () => (powerListener = undefined);
    },
  };
  const daemon = {
    ...stubModule("ComputerDaemon"),
    running: () => initial.running ?? 0,
    modelInvokes: () => initial.modelInvokes ?? 0,
  };
  const guard = new PowerGuardModule(power);
  const host = testHost([daemon, guard], {
    preventSleep,
  });
  await host.start();
  return { host, guard, blocks, power: () => powerListener };
};

describe("PowerGuard module", () => {
  it("blocks sleep only while operations run", async () => {
    const { host, guard, blocks } = await setup();
    expect(guard.active()).toBe(false);
    host.ctx.bus.emit("runtime.activity", 2);
    expect(blocks).toEqual([1]);
    host.ctx.bus.emit("runtime.activity", 1);
    expect(blocks).toEqual([1]);
    host.ctx.bus.emit("runtime.activity", 0);
    expect(blocks).toEqual([]);
  });

  it("blocks sleep during background model invocations and their release tail", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const { host, guard, blocks } = await setup();
    let changes = 0;
    host.ctx.bus.on("power.changed", () => {
      changes += 1;
    });
    // Zero before any model call does not arm a tail.
    host.ctx.bus.emit("runtime.model_activity", 0);
    expect(guard.active()).toBe(false);
    expect(changes).toBe(0);

    host.ctx.bus.emit("runtime.model_activity", 1);
    expect(guard.active()).toBe(true);
    expect(blocks).toEqual([1]);
    expect(changes).toBe(1);

    // Additional model calls do not re-emit power.changed while already active.
    host.ctx.bus.emit("runtime.model_activity", 2);
    expect(blocks).toEqual([1]);
    expect(changes).toBe(1);

    // Dropping to 0 keeps the blocker through the tail to bridge chained steps.
    host.ctx.bus.emit("runtime.model_activity", 0);
    vi.advanceTimersByTime(MODEL_ACTIVITY_TAIL_MS - 1);
    expect(guard.active()).toBe(true);
    expect(blocks).toEqual([1]);

    // A follow-up model call cancels the tail and shares the same blocker.
    host.ctx.bus.emit("runtime.model_activity", 1);
    vi.advanceTimersByTime(MODEL_ACTIVITY_TAIL_MS);
    expect(guard.active()).toBe(true);
    expect(blocks).toEqual([1]);

    host.ctx.bus.emit("runtime.model_activity", 0);
    vi.advanceTimersByTime(MODEL_ACTIVITY_TAIL_MS);
    expect(guard.active()).toBe(false);
    expect(blocks).toEqual([]);
    expect(changes).toBe(2);
    await host.stop("quit");
  });

  it("takes the union of model invocations, operations, and always-on mode", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const { host, guard, blocks } = await setup(true);
    expect(blocks).toEqual([1]);
    host.ctx.bus.emit("runtime.model_activity", 1);
    host.ctx.bus.emit("runtime.activity", 1);
    expect(blocks).toEqual([1]);

    guard.setAlwaysOn(false);
    expect(blocks).toEqual([1]);
    host.ctx.bus.emit("runtime.model_activity", 0);
    expect(blocks).toEqual([1]);
    host.ctx.bus.emit("runtime.activity", 0);
    expect(guard.active()).toBe(true);

    vi.advanceTimersByTime(MODEL_ACTIVITY_TAIL_MS);
    expect(guard.active()).toBe(false);
    expect(blocks).toEqual([]);
    await host.stop("quit");
  });

  it("clears a pending model-activity tail and releases on stop", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const { host, guard, blocks } = await setup();
    host.ctx.bus.emit("runtime.model_activity", 1);
    host.ctx.bus.emit("runtime.model_activity", 0);
    expect(guard.active()).toBe(true);
    await host.stop("quit");
    expect(guard.active()).toBe(false);
    expect(blocks).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("seeds active background model invocations on start and arms the tail on completion", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const { host, guard, blocks } = await setup(false, { modelInvokes: 1 });
    expect(guard.active()).toBe(true);
    expect(blocks).toEqual([1]);

    host.ctx.bus.emit("runtime.model_activity", 0);
    vi.advanceTimersByTime(MODEL_ACTIVITY_TAIL_MS - 1);
    expect(guard.active()).toBe(true);
    expect(blocks).toEqual([1]);

    vi.advanceTimersByTime(1);
    expect(guard.active()).toBe(false);
    expect(blocks).toEqual([]);
    await host.stop("quit");
  });

  it("blocks sleep while a local server installation or resume is busy", async () => {
    const { host, guard, blocks } = await setup();
    expect(guard.active()).toBe(false);
    host.ctx.bus.emit("local-server.busy", true);
    expect(guard.active()).toBe(true);
    expect(guard.alwaysOn()).toBe(false);
    expect(blocks).toEqual([1]);
    // Runtime activity overlapping an install shares the single blocker.
    host.ctx.bus.emit("runtime.activity", 1);
    expect(blocks).toEqual([1]);
    host.ctx.bus.emit("local-server.busy", false);
    expect(blocks).toEqual([1]);
    host.ctx.bus.emit("runtime.activity", 0);
    expect(guard.active()).toBe(false);
    expect(blocks).toEqual([]);
    await host.stop("quit");
  });

  it("keeps blocking in always-on mode and saves the choice", async () => {
    const { host, guard, blocks } = await setup(true);
    expect(blocks).toHaveLength(1);
    guard.setAlwaysOn(false);
    expect(blocks).toHaveLength(0);
    expect(host.ctx.config.get().preventSleep).toBe(false);
    await host.stop("quit");
  });

  it("stops listening for power events when stopped", async () => {
    const { host, power } = await setup();
    expect(power()).toBeDefined();
    await host.stop("quit");
    expect(power()).toBeUndefined();
  });
});

// Exercise the real pipe lifetime without changing the test machine's power policy.
describe("closed-lid helper", () => {
  function fixture(body: string, platform: "win32" | "darwin" = "darwin") {
    const directory = tempDirectory();
    const file = path.join(directory, "helper.cjs");
    const native = closedLidHelper(platform, directory)!;
    writeFileSync(
      file,
      `if (process.argv[2] !== "--keep-online" && process.argv[2] !== "--restore-power") process.exit(64);
require("node:fs").appendFileSync(__filename + ".log", process.argv[2] + "\\n");
${body}`,
    );
    const helper = {
      ...native,
      command: process.execPath,
      args: [file, ...native.args],
      restoreArgs: native.restoreArgs && [file, ...native.restoreArgs],
    };
    return { helper, file, log: () => readFileSync(file + ".log", "utf8") };
  }

  const hold = `process.stdout.write(Buffer.from([1]));
process.stdin.resume();
process.stdin.on("end", () => require("node:fs").appendFileSync(__filename + ".log","stop\\n"));`;

  it.skipIf(process.platform === "win32")(
    "takes Linux sleep and lid locks before acknowledging and releases both on EOF",
    async () => {
      const linux = closedLidHelper("linux", "/unused")!;
      expect(path.basename(linux.command)).toMatch(
        /^(systemd|elogind)-inhibit$/,
      );
      expect(linux.args.slice(2, 4)).toEqual([
        "--what=handle-lid-switch:sleep",
        "--mode=block",
      ]);
      const [command, ...args] = linux.args.slice(4);
      const { host, guard } = await setup(true, {
        helper: { ...linux, command: command!, args },
      });
      await waitForInstaller(() => expect(guard.closedLid).toBe("active"));
      guard.setAlwaysOn(false);
      await host.stop("quit");
      expect(guard.closedLid).toBe("off");
    },
  );

  it("does not report Linux protection if the inhibitor exits without a lock", async () => {
    const { host, guard } = await setup(true, {
      helper: {
        ...closedLidHelper("linux", "")!,
        command: process.execPath,
        args: ["-e", "process.exit(0)"],
      },
    });
    await waitForInstaller(() => expect(guard.closedLid).toBe("failed"));
    expect(guard.active()).toBe(true);
    await host.stop("quit");
  });

  it("recovers a stale Windows plan with the switch off and retries a failed release", async () => {
    const { helper, log } = fixture(
      `if (process.argv[2] === "--restore-power") process.exit(0);
${hold}
process.exitCode=1;`,
      "win32",
    );
    expect(path.basename(closedLidHelper("win32", "")!.command)).toBe(
      "linger-computer-daemon.exe",
    );
    const { host, guard } = await setup(false, { helper });
    await waitForInstaller(() => expect(log()).toBe("--restore-power\n"));
    expect(guard.active()).toBe(false);
    guard.setAlwaysOn(true);
    await waitForInstaller(() => expect(guard.closedLid).toBe("active"));
    guard.setAlwaysOn(false);
    await host.stop("quit");
    expect(log()).toBe(
      "--restore-power\n--keep-online\nstop\n--restore-power\n",
    );
  });

  it("shows a failed Windows recovery even with the switch off", async () => {
    const { helper } = fixture("process.exit(1)", "win32");
    const { host, guard } = await setup(false, { helper });
    await waitForInstaller(() => expect(guard.closedLid).toBe("failed"));
    host.ctx.bus.emit("runtime.activity", 1);
    expect(guard.closedLid).toBe("failed");
    expect(guard.alwaysOn()).toBe(false);
    await host.stop("quit");
  });

  it("refreshes the Mac hold in place on wake and power source changes", async () => {
    const { helper, log } = fixture(`${hold}
process.stdin.on("data", chunk => require("node:fs").appendFileSync(__filename + ".log", "x".repeat(chunk.length)));`);
    const { guard, host, power } = await setup(true, { helper });
    // The initial hold already covers events before acknowledgement. Input
    // at startup would make the native helper mistake it for a closed pipe.
    power()?.("on-battery");
    await waitForInstaller(() => expect(guard.closedLid).toBe("active"));
    for (const event of [
      "lock-screen",
      "suspend",
      "resume",
      "on-battery",
      "on-ac",
      "unlock-screen",
    ] as const)
      power()?.(event);
    await host.stop("quit");
    expect(log()).toBe("--keep-online\nxxxstop\n");
  });

  it("reports a failed Mac release and retries cleanup with the switch off", async () => {
    const { helper, log } = fixture(`
if (process.argv[2] === "--restore-power") process.exit(74);
${hold}
process.exitCode = 74;`);
    const { guard, host } = await setup(true, { helper });
    await waitForInstaller(() => expect(guard.closedLid).toBe("active"));
    guard.setAlwaysOn(false);
    await host.stop("quit");
    expect(guard.closedLid).toBe("failed");
    expect(log()).toBe("--keep-online\nstop\n--restore-power\n");
    const restart = await setup(false, { helper });
    await restart.host.stop("quit");
    expect(restart.guard.closedLid).toBe("failed");
  });

  it("keeps Linux off after a nonzero inhibitor exit and ignores stale exits", async () => {
    const f = fixture(`${hold}
process.exitCode = 74;`);
    const { guard, host } = await setup(true, {
      helper: { ...f.helper, platform: "linux", restoreArgs: undefined },
    });
    await waitForInstaller(() => expect(guard.closedLid).toBe("active"));
    guard.setAlwaysOn(false);
    guard.setAlwaysOn(true);
    await waitForInstaller(() => expect(guard.closedLid).toBe("active"));
    guard.setAlwaysOn(false);
    await host.stop("quit");
    expect(guard.closedLid).toBe("off");
  });

  it("bounds diagnostics and finishes fallback recovery before the host quit deadline", async () => {
    const { helper, log } = fixture(
      `
if (process.argv[2] === "--restore-power") process.exit(0);
process.stderr.write("x".repeat(8192));
${hold}
setInterval(() => {}, 1000);`,
      "win32",
    );
    const { host, guard } = await setup(true, { helper });
    const warn = vi.spyOn(host.ctx.log, "warn");
    try {
      await waitForInstaller(() => expect(guard.closedLid).toBe("active"));
      await host.stop("quit");
      expect(log()).toBe("--keep-online\nstop\n--restore-power\n");
      expect(warn).toHaveBeenCalledWith(
        "power.lid_release_failed",
        expect.objectContaining({ stderr: "x".repeat(2048) }),
      );
      expect(warn).not.toHaveBeenCalledWith(
        "module.stop_timeout",
        expect.anything(),
      );
    } finally {
      warn.mockRestore();
    }
  }, 10000);

  it("does not reacquire a Windows plan on a clean session-end exit", async () => {
    const { helper, log } = fixture(
      `if(process.argv[2] === "--keep-online")process.stdout.write(Buffer.from([1]));`,
      "win32",
    );
    const { guard, host } = await setup(true, { helper });
    await waitForInstaller(() => expect(guard.closedLid).toBe("failed"));
    await host.stop("quit");
    expect(log().match(/--keep-online/g)).toHaveLength(1);
  });

  it("holds only for explicit Keep online and stops while a task still runs", async () => {
    const { helper, log } =
      fixture(`if (process.argv[2] === "--restore-power") process.exit(0);
${hold}`);
    const { host, guard, blocks, power } = await setup(false, {
      running: 1,
      helper,
    });
    expect(guard.closedLid).toBe("off");
    await waitForInstaller(() => expect(log()).toBe("--restore-power\n"));
    guard.setAlwaysOn(true);
    expect(guard.closedLid).toBe("starting");
    await waitForInstaller(() => expect(guard.closedLid).toBe("active"));
    guard.setAlwaysOn(true);
    power()?.("resume");
    host.ctx.bus.emit("runtime.activity", 2);
    guard.setAlwaysOn(false);
    expect(guard.closedLid).toBe("off");
    expect(blocks).toEqual([1]);
    await waitForInstaller(() =>
      expect(log()).toBe("--restore-power\n--keep-online\nstop\n"),
    );
    await host.stop("quit");
  });

  it("restores the preference at start and ignores stale exits after rapid toggles", async () => {
    const { helper, log } = fixture(hold);
    const { host, guard } = await setup(true, { helper });
    await waitForInstaller(() => expect(guard.closedLid).toBe("active"));
    guard.setAlwaysOn(false);
    guard.setAlwaysOn(true);
    await waitForInstaller(() => expect(guard.closedLid).toBe("active"));
    await host.stop("quit");
    expect(log().match(/stop/g)).toHaveLength(2);
    expect(host.ctx.config.get().preventSleep).toBe(true);
  });

  it("restarts a crashed helper once and exposes failure without losing idle protection", async () => {
    const { helper, log } = fixture(
      "process.stdout.write(Buffer.from([1]), () => process.exit(2));",
    );
    const { host, guard } = await setup(true, { helper });
    await waitForInstaller(() => expect(guard.closedLid).toBe("failed"));
    host.ctx.bus.emit("runtime.activity", 0);
    await waitForInstaller(() =>
      expect(log()).toBe("--keep-online\n--keep-online\n--restore-power\n"),
    );
    expect(guard.active()).toBe(true);
    await host.stop("quit");
  });

  it("times out a missing acknowledgement and allows an explicit retry", async () => {
    const { helper, file } = fixture(
      'if (process.argv[2] === "--keep-online") process.stdin.resume()',
    );
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const { host, guard } = await setup(true, { helper });
    vi.advanceTimersByTime(5_000);
    vi.useRealTimers();
    await waitForInstaller(() => expect(guard.closedLid).toBe("failed"));
    expect(guard.active()).toBe(true);
    guard.setAlwaysOn(false);
    writeFileSync(
      file,
      `if (process.argv[2] === "--restore-power") process.exit(0);
${hold}`,
    );
    guard.setAlwaysOn(true);
    await waitForInstaller(() => expect(guard.closedLid).toBe("active"));
    await host.stop("quit");
  });

  it("handles a missing binary and a Mac without a lid", async () => {
    const { helper } = fixture("process.exit(0)");
    const missing = await setup(true, {
      helper: { ...helper, command: helper.command + ".missing" },
    });
    await waitForInstaller(() =>
      expect(missing.guard.closedLid).toBe("failed"),
    );
    expect(missing.guard.active()).toBe(true);
    await missing.host.stop("quit");
    const desktop = await setup(true, { helper });
    await waitForInstaller(() =>
      expect(desktop.guard.closedLid).toBeUndefined(),
    );
    expect(desktop.guard.active()).toBe(true);
    await desktop.host.stop("quit");
  });
});
