import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

// The stop path's default tool lookup is what an unknown Shell version must not
// downgrade, so capture the options it passes without a real kit on disk.
const stopLookup = vi.hoisted(() => ({ options: [] as unknown[] }));
vi.mock("./localmodels-tool.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./localmodels-tool.js")>();
  return {
    ...actual,
    installedPinnedTool: vi.fn(
      async (_home: string, _source: unknown, options: unknown) => {
        stopLookup.options.push(options);
        return {
          python: "/kit/python",
          moduleDir: "/kit/mod",
          sourceCommit: "a".repeat(40),
        };
      },
    ),
  };
});

import { stopLocalmodelsWithDaemon } from "./daemon-localmodels.js";
import {
  LOCALMODELS_KIT_VERIFICATION_FAILED,
  localmodelsBaseDirectory,
  localmodelsStateDirectory,
  modelServicesRoot,
} from "./localmodels-tool.js";

const tempDirs: string[] = [];

async function makeHome(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "linger-daemon-lm-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(
    tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })),
  );
});

describe("stopLocalmodelsWithDaemon", () => {
  it("delegates to linger-computer-daemon localmodels stop with verified tool and daemon state dir", async () => {
    const home = await makeHome();
    const daemonStateDir = path.join(home, "computer", "state");
    const run = vi.fn(async () => ({
      code: 0,
      stdout: JSON.stringify({
        schema: "localmodels.daemon-stop/v1",
        ok: true,
        delegated: true,
        used_full_shutdown: true,
        resumable_models: ["qwen3-4b:Q4_K_M"],
        unloaded_models: ["qwen3-4b:Q4_K_M"],
        stopped_sidecars: ["speech"],
      }),
      stderr: "",
    }));
    const logs: string[] = [];

    const summary = await stopLocalmodelsWithDaemon(
      home,
      {
        signal: new AbortController().signal,
        daemonExecutable: "/bin/linger-computer-daemon",
        daemonStateDirectory: daemonStateDir,
        timeoutMs: 15_000,
        env: {
          PATH: "/usr/bin",
          LINGER_SYSTEM_HTTPS_PROXY: "http://127.0.0.1:7890",
        },
        log: (m) => logs.push(m),
      },
      {
        run,
        resolveTool: async () => ({
          python: "/kit/python",
          moduleDir: "/kit/mod",
          sourceCommit: "a".repeat(40),
        }),
      },
    );

    expect(run).toHaveBeenCalledTimes(1);
    const [exe, args, opts] = run.mock.calls[0] as unknown as [
      string,
      string[],
      { timeoutMs?: number; env?: NodeJS.ProcessEnv },
    ];
    expect(exe).toBe("/bin/linger-computer-daemon");
    expect(opts.env?.HTTPS_PROXY).toBeUndefined();
    expect(opts.env?.HTTP_PROXY).toBeUndefined();
    expect(args).toEqual([
      "localmodels",
      "stop",
      "--json",
      "--timeout",
      "15000ms",
      "--state-dir",
      localmodelsStateDirectory(home),
      "--base-dir",
      localmodelsBaseDirectory(home),
      "--foundations-root",
      modelServicesRoot(home),
      "--daemon-state-dir",
      daemonStateDir,
      "--python",
      "/kit/python",
      "--module-dir",
      "/kit/mod",
    ]);
    expect(opts.timeoutMs).toBe(20_000);
    expect(summary).toEqual({
      ok: true,
      delegated: true,
      usedFullShutdown: true,
      resumableModels: ["qwen3-4b:Q4_K_M"],
      unloadedModels: ["qwen3-4b:Q4_K_M"],
      stoppedSidecars: ["speech"],
      errors: [],
    });
    expect(logs.some((line) => line.includes("delegated=true"))).toBe(true);
  });

  it("resolves the active kit with an unknown Shell version so --stop never downgrades it", async () => {
    const home = await makeHome();
    const run = vi.fn(async () => ({
      code: 0,
      stdout: JSON.stringify({
        schema: "localmodels.daemon-stop/v1",
        ok: true,
        delegated: false,
        used_full_shutdown: true,
        resumable_models: [],
        unloaded_models: [],
        stopped_sidecars: [],
        errors: [],
      }),
      stderr: "",
    }));
    stopLookup.options.length = 0;

    const prevAmbientLingerVersion = process.env.LINGER_APP_VERSION;
    process.env.LINGER_APP_VERSION = "0.0.1";
    try {
      await stopLocalmodelsWithDaemon(
        home,
        {
          signal: new AbortController().signal,
          daemonExecutable: "/bin/linger-computer-daemon",
          env: { PATH: "/usr/bin" },
          log: () => {},
        },
        { run },
      );
    } finally {
      if (prevAmbientLingerVersion === undefined) {
        delete process.env.LINGER_APP_VERSION;
      } else {
        process.env.LINGER_APP_VERSION = prevAmbientLingerVersion;
      }
    }

    expect(stopLookup.options[0]).toMatchObject({
      lingerVersion: "",
      allowMissingLingerVersion: true,
    });
    const [, args] = run.mock.calls[0] as unknown as [string, string[]];
    expect(args).toContain("--python");
    expect(args).toContain("/kit/python");
  });

  it("rethrows kit verification failures with LOCALMODELS_KIT_VERIFICATION_FAILED without spawning daemon", async () => {
    const home = await makeHome();
    const run = vi.fn();

    await expect(
      stopLocalmodelsWithDaemon(
        home,
        {
          signal: new AbortController().signal,
          daemonExecutable: "/bin/linger-computer-daemon",
        },
        {
          run,
          resolveTool: async () => {
            throw new Error("tampered kit");
          },
        },
      ),
    ).rejects.toMatchObject({
      message: "tampered kit",
      code: LOCALMODELS_KIT_VERIFICATION_FAILED,
    });
    expect(run).not.toHaveBeenCalled();
  });

  it("skips spawning when no kit, daemon state dir, or offline sidecar/controller state exists", async () => {
    const home = await makeHome();
    const run = vi.fn();

    const summary = await stopLocalmodelsWithDaemon(
      home,
      {
        signal: new AbortController().signal,
        daemonExecutable: "/bin/linger-computer-daemon",
      },
      {
        run,
        resolveTool: async () => undefined,
      },
    );
    expect(summary).toBeUndefined();
    expect(run).not.toHaveBeenCalled();
  });

  it("still runs daemon stop without --python/--module-dir when offline sidecar state exists", async () => {
    const home = await makeHome();
    const speechDir = path.join(localmodelsStateDirectory(home), "speech");
    await mkdir(speechDir, { recursive: true });
    await writeFile(path.join(speechDir, "runtime.json"), "{}");
    const run = vi.fn(async () => ({
      code: 0,
      stdout: JSON.stringify({
        schema: "localmodels.daemon-stop/v1",
        ok: true,
        stopped_sidecars: ["speech"],
      }),
      stderr: "",
    }));

    const summary = await stopLocalmodelsWithDaemon(
      home,
      {
        signal: new AbortController().signal,
        daemonExecutable: "/bin/linger-computer-daemon",
      },
      {
        run,
        resolveTool: async () => undefined,
      },
    );
    expect(run).toHaveBeenCalledTimes(1);
    expect((run.mock.calls[0] as unknown[])[1]).not.toContain("--python");
    expect(summary?.stoppedSidecars).toEqual(["speech"]);
  });

  it("falls back to legacy stopLocalmodels when an older daemon binary rejects the localmodels subcommand", async () => {
    const home = await makeHome();
    const fallbackStop = vi.fn(async () => undefined);
    const run = vi.fn(async () => ({
      code: 2,
      stdout: "",
      stderr: "linger-computer-daemon requires --config",
    }));

    const summary = await stopLocalmodelsWithDaemon(
      home,
      {
        signal: new AbortController().signal,
        daemonExecutable: "/bin/old-daemon",
      },
      {
        run,
        fallbackStop,
        resolveTool: async () => ({
          python: "/kit/python",
          moduleDir: "/kit/mod",
          sourceCommit: "a".repeat(40),
        }),
      },
    );
    expect(summary).toBeUndefined();
    expect(fallbackStop).toHaveBeenCalledTimes(1);
  });

  it("throws structured errors reported by daemon localmodels stop", async () => {
    const home = await makeHome();
    const run = vi.fn(async () => ({
      code: 1,
      stdout: JSON.stringify({
        schema: "localmodels.daemon-stop/v1",
        ok: false,
        errors: ["library unload qwen3-4b: timeout"],
      }),
      stderr: "",
    }));

    await expect(
      stopLocalmodelsWithDaemon(
        home,
        {
          signal: new AbortController().signal,
          daemonExecutable: "/bin/linger-computer-daemon",
        },
        {
          run,
          resolveTool: async () => ({
            python: "/kit/python",
            moduleDir: "/kit/mod",
            sourceCommit: "a".repeat(40),
          }),
        },
      ),
    ).rejects.toThrow("library unload qwen3-4b: timeout");
  });
});
