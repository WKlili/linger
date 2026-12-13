import { execFileSync } from "node:child_process";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { EventEmitter } from "node:events";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import * as fsPromises from "node:fs/promises";
import http from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";

import { describe, expect, it, vi } from "vitest";
import { ZipFile } from "yazl";

import type { ComputerDaemonModule } from "./computer-daemon.js";
import type { DesktopConfig } from "./config.js";
import { createProxiedFetch } from "./system-proxy.js";
import { stubModule, tempDirectory, testHost } from "./test-support.js";
import { updateFetch } from "./update-fetch.js";
import {
  type SpawnSetup,
  type UpdateState,
  type UpdaterOptions,
  UpdaterModule,
  appBundleOf,
  updateInstallFor,
} from "./updater.js";

const RELEASES = "https://github.com/simplexai-labs/linger/releases";
const PACKAGE = Buffer.from("new app archive");

vi.mock("node:fs/promises", { spy: true });
vi.mock("./update-fetch.js", { spy: true });
const { updateFetch: realUpdateFetch } =
  await vi.importActual<typeof import("./update-fetch.js")>(
    "./update-fetch.js",
  );

// Capture unfaked setTimeout so deferred-cleanup helpers wait real wall-clock
// time while tests fake setTimeout and clearTimeout.
const realSetTimeout = globalThis.setTimeout;

const release = (
  version: string,
  {
    body = PACKAGE,
    target = "darwin-arm64",
    file = `Linger-${version}-macos-arm64.app.tar.gz`,
    feed = RELEASES,
  } = {},
) => {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const manifest = Buffer.from(
    JSON.stringify({
      schema: 2,
      version,
      packages: {
        [target]: {
          file,
          sha256: createHash("sha256").update(PACKAGE).digest("hex"),
          size: PACKAGE.length,
        },
      },
    }),
  );
  const files: Record<string, Buffer> = {
    [`${feed}/latest/download/manifest.json`]: manifest,
    [`${feed}/latest/download/manifest.json.sig`]: Buffer.from(
      sign(null, manifest, privateKey).toString("base64"),
    ),
    [`${feed}/download/desktop-v${version}/${file}`]: body,
  };
  const requested: string[] = [];
  const fetch = (async (url: URL) => {
    requested.push(url.toString());
    const content = files[url.toString()];
    return content
      ? new Response(new Uint8Array(content))
      : new Response("missing", { status: 404 });
  }) as unknown as typeof globalThis.fetch;
  return {
    fetch,
    files,
    requested,
    publicKey: publicKey.export({ type: "spki", format: "pem" }).toString(),
  };
};

const setup = async (
  feed: ReturnType<typeof release>,
  options: Partial<UpdaterOptions> = {},
  config: Partial<DesktopConfig> = {},
) => {
  const root = tempDirectory();
  const applications = path.join(root, "Applications");
  const bundle = path.join(applications, "Linger.app");
  mkdirSync(bundle, { recursive: true });
  writeFileSync(path.join(bundle, "version"), "0.16.7");
  const downloads = path.join(root, "updates");
  const logs = path.join(root, "logs");
  let running = 0;
  let restarts = 0;
  let quits = 0;
  const opened: string[] = [];
  const announced: UpdateState[] = [];
  const runtime = {
    ...stubModule("ComputerDaemon"),
    running: () => running,
  } as unknown as ComputerDaemonModule;
  const updater = new UpdaterModule({
    version: "0.16.7",
    platform: "darwin",
    arch: "arm64",
    install: { kind: "app-bundle", appBundle: bundle },
    downloadDirectory: downloads,
    logDirectory: logs,
    restart: async () => {
      restarts += 1;
    },
    quit: async () => {
      quits += 1;
    },
    openExternal: async (url) => {
      opened.push(url);
    },
    announce: (state) => announced.push(state),
    fetch: feed.fetch,
    publicKey: feed.publicKey,
    checkDelayMs: 60 * 60_000,
    downloadRetryDelayMs: 0,
    // The test archive holds the new version marker, not a real tarball.
    extract: async (archive, directory) => {
      const app = path.join(directory, "Linger.app");
      mkdirSync(app);
      writeFileSync(path.join(app, "version"), readFileSync(archive));
    },
    ...options,
  });
  const host = testHost([stubModule("Config"), runtime, updater], config);
  await host.start();
  const setRunning = (n: number) => {
    running = n;
    host.ctx.bus.emit("runtime.activity", n);
  };
  return {
    host,
    updater,
    bundle,
    applications,
    downloads,
    logs,
    setRunning,
    opened,
    announced,
    restarts: () => restarts,
    quits: () => quits,
  };
};

describe("UpdaterModule", () => {
  it("installs a verified update from the latest release once running tasks finish", async () => {
    const feed = release("0.17.0");
    const {
      updater,
      bundle,
      applications,
      downloads,
      setRunning,
      restarts,
      host,
      announced,
    } = await setup(feed);
    await updater.check();
    expect(updater.state()).toEqual({ kind: "ready", version: "0.17.0" });
    expect(feed.requested).toEqual([
      `${RELEASES}/latest/download/manifest.json`,
      `${RELEASES}/latest/download/manifest.json.sig`,
      // From the release the signed manifest names, not whatever is latest
      // by the time of the download.
      `${RELEASES}/download/desktop-v0.17.0/Linger-0.17.0-macos-arm64.app.tar.gz`,
    ]);
    expect(announced).toEqual([{ kind: "ready", version: "0.17.0" }]);
    expect(readFileSync(path.join(bundle, "version"), "utf8")).toBe("0.16.7");
    expect(readdirSync(applications)).toEqual(["Linger.app"]);
    expect(readdirSync(downloads)).toEqual([".Linger-update-0.17.0"]);

    setRunning(1);
    await updater.install();
    expect(updater.state()).toEqual({ kind: "waiting", version: "0.17.0" });
    expect(restarts()).toBe(0);

    setRunning(0);
    await waitFor(() => restarts() === 1);
    expect(readFileSync(path.join(bundle, "version"), "utf8")).toBe(
      PACKAGE.toString(),
    );
    // Both staging and the replaced bundle stay in downloadDirectory, leaving
    // /Applications untouched until the next launch cleans downloadDirectory.
    expect(readdirSync(applications)).toEqual(["Linger.app"]);
    expect(readdirSync(downloads)).toEqual([
      expect.stringMatching(/^\.Linger-old-/),
    ]);
    await host.stop("update");
    const next = new UpdaterModule({
      version: "0.17.0",
      platform: "darwin",
      arch: "arm64",
      install: { kind: "app-bundle", appBundle: bundle },
      downloadDirectory: downloads,
      logDirectory: path.join(tempDirectory(), "logs"),
      restart: async () => {},
      quit: async () => {},
      openExternal: async () => {},
      checkDelayMs: 60 * 60_000,
      cleanupDelayMs: 0,
    });
    const nextHost = testHost([
      stubModule("Config"),
      stubModule("ComputerDaemon"),
      next,
    ]);
    await nextHost.start();
    await waitFor(() => readdirSync(downloads).length === 0);
    expect(readdirSync(downloads)).toEqual([]);
    expect(readdirSync(applications)).toEqual(["Linger.app"]);
    await nextHost.stop("quit");
  });

  it("refuses a manifest signed by another key", async () => {
    const feed = {
      ...release("0.17.0"),
      publicKey: release("0.17.0").publicKey,
    };
    const { updater } = await setup(feed);
    await updater.check();
    expect(updater.state()).toEqual({
      kind: "failed",
      error: "Update signature does not match",
    });
    expect(feed.requested).toHaveLength(2);
  });

  it("refuses a package that does not match its checksum", async () => {
    const feed = release("0.17.0", { body: Buffer.from("new app archivX") });
    const { updater, downloads, applications } = await setup(feed);
    await updater.check();
    expect(updater.state()).toEqual({
      kind: "failed",
      error: "Update package does not match its checksum",
    });
    expect(readdirSync(downloads)).toEqual([]);
    expect(readdirSync(applications)).toEqual(["Linger.app"]);
    await updater.install();
    expect(updater.state().kind).toBe("failed");
  });

  it("retries a dropped download soon instead of waiting a full interval", async () => {
    const feed = release("0.17.0");
    let drops = 1;
    const flaky = (async (url: URL) => {
      if (url.pathname.endsWith(".tar.gz") && drops-- > 0)
        throw new TypeError("terminated");
      return feed.fetch(url);
    }) as unknown as typeof globalThis.fetch;
    const { updater, host } = await setup(feed, {
      fetch: flaky,
      checkDelayMs: 1,
      retryDelayMs: 1,
      checkIntervalMs: 60 * 60_000,
    });
    await waitFor(() => updater.state().kind === "ready");
    expect(updater.state()).toEqual({ kind: "ready", version: "0.17.0" });
    await host.stop("quit");
  });

  it("downloads through Node's HTTP client and fails cleanly when the connection drops mid-package", async () => {
    const feed = release("0.17.0");
    let drops = 1;
    const server = http.createServer((request, response) => {
      const body = feed.files[`https://github.com${request.url}`];
      if (!body) {
        response.writeHead(404, { connection: "close" });
        response.end();
        return;
      }
      response.writeHead(200, {
        "content-length": body.length,
        connection: "close",
      });
      if (request.url!.endsWith(".tar.gz") && drops-- > 0)
        response.write(body.subarray(0, 4), () => response.socket?.destroy());
      else response.end(body);
    });
    await new Promise<void>((resolve) =>
      server.listen(0, "127.0.0.1", resolve),
    );
    const { port } = server.address() as AddressInfo;
    // The feed stays https; only the host is swapped for the local server.
    vi.mocked(updateFetch).mockImplementation((url, init) =>
      realUpdateFetch(new URL(url.pathname, `http://127.0.0.1:${port}`), init),
    );
    vi.stubGlobal("fetch", () => {
      throw new Error("The updater must not use the global fetch");
    });
    try {
      const { updater, downloads } = await setup(feed, {
        fetch: undefined,
        downloadMaxAttempts: 1,
      });
      await updater.check();
      expect(updater.state().kind).toBe("failed");
      expect(
        readdirSync(downloads).filter((name) => !name.endsWith(".part")),
      ).toEqual([]);
      await updater.check();
      expect(updater.state()).toEqual({ kind: "ready", version: "0.17.0" });
      expect(readdirSync(downloads)).toEqual([".Linger-update-0.17.0"]);
      expect(vi.mocked(updateFetch)).toHaveBeenCalledTimes(6);
    } finally {
      vi.unstubAllGlobals();
      vi.mocked(updateFetch).mockReset();
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it("applies exponential backoff capped at checkIntervalMs and deduplicates repeated update.check_failed warnings", async () => {
    vi.useFakeTimers();
    try {
      const feed = release("0.16.7");
      let mode: "offline" | "timeout" | "ok" = "offline";
      const attempts: number[] = [];
      const failingFetch = (async (url: URL) => {
        if (url.pathname.endsWith("/manifest.json")) attempts.push(Date.now());
        if (mode === "offline") throw new TypeError("fetch failed");
        if (mode === "timeout") throw new Error("timed out");
        return feed.fetch(url);
      }) as unknown as typeof globalThis.fetch;

      const root = tempDirectory();
      const warnings: Array<{
        event: string;
        fields?: Record<string, unknown>;
      }> = [];
      const updater = new UpdaterModule({
        version: "0.16.7",
        platform: "darwin",
        arch: "arm64",
        install: { kind: "download" },
        downloadDirectory: path.join(root, "updates"),
        logDirectory: path.join(tempDirectory(), "logs"),
        restart: async () => {},
        quit: async () => {},
        openExternal: async () => {},
        fetch: failingFetch,
        publicKey: feed.publicKey,
        checkDelayMs: 60_000,
        retryDelayMs: 5 * 60_000,
        checkIntervalMs: 60 * 60_000,
      });
      const host = testHost([
        stubModule("Config"),
        stubModule("ComputerDaemon"),
        updater,
      ]);
      const warnSpy = vi
        .spyOn(host.ctx.log, "warn")
        .mockImplementation((event, fields) => {
          warnings.push({ event, fields });
        });
      await host.start();

      // 1st failure at +1m -> next retry in 5m.
      await vi.advanceTimersByTimeAsync(60_000);
      expect(attempts).toHaveLength(1);
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toEqual({
        event: "update.check_failed",
        fields: { error: "TypeError: fetch failed", retry_ms: 5 * 60_000 },
      });

      // 2nd failure at +5m -> next retry in 10m; identical error is deduplicated.
      await vi.advanceTimersByTimeAsync(5 * 60_000 - 1);
      expect(attempts).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(attempts).toHaveLength(2);
      expect(warnings).toHaveLength(1);

      // 3rd failure at +10m -> next retry in 20m; still deduplicated.
      await vi.advanceTimersByTimeAsync(10 * 60_000 - 1);
      expect(attempts).toHaveLength(2);
      await vi.advanceTimersByTimeAsync(1);
      expect(attempts).toHaveLength(3);
      expect(warnings).toHaveLength(1);

      // 4th failure at +20m with a different error -> logs again with suppressed count; next retry 40m.
      mode = "timeout";
      await vi.advanceTimersByTimeAsync(20 * 60_000);
      expect(attempts).toHaveLength(4);
      expect(warnings).toHaveLength(2);
      expect(warnings[1]).toEqual({
        event: "update.check_failed",
        fields: {
          error: "Error: timed out",
          retry_ms: 40 * 60_000,
          suppressed_failures: 2,
        },
      });

      // 5th failure at +40m -> capped at checkIntervalMs (60m).
      await vi.advanceTimersByTimeAsync(40 * 60_000);
      expect(attempts).toHaveLength(5);
      expect(warnings).toHaveLength(2);

      // 6th check at +60m succeeds -> resets backoff and failure dedup state.
      mode = "ok";
      await vi.advanceTimersByTimeAsync(60 * 60_000 - 1);
      expect(attempts).toHaveLength(5);
      await vi.advanceTimersByTimeAsync(1);
      expect(attempts).toHaveLength(6);
      expect(updater.state()).toEqual({ kind: "idle" });

      // Next scheduled check after recovery runs at checkIntervalMs (60m);
      // if it fails again, it logs and resets backoff to 5m.
      mode = "offline";
      await vi.advanceTimersByTimeAsync(60 * 60_000);
      expect(attempts).toHaveLength(7);
      expect(warnings).toHaveLength(3);
      expect(warnings[2]).toEqual({
        event: "update.check_failed",
        fields: { error: "TypeError: fetch failed", retry_ms: 5 * 60_000 },
      });

      warnSpy.mockRestore();
      await host.stop("quit");
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not reschedule or duplicate timers when stop() or stop()/start() races an in-flight check()", async () => {
    vi.useFakeTimers();
    try {
      const feed = release("0.16.7");
      const gates: Array<() => void> = [];
      let manifestCalls = 0;
      const gatedFetch = (async (url: URL) => {
        if (url.pathname.endsWith("/manifest.json")) {
          manifestCalls += 1;
          await new Promise<void>((resolve) => {
            gates.push(resolve);
          });
          throw new TypeError("fetch failed");
        }
        return feed.fetch(url);
      }) as unknown as typeof globalThis.fetch;

      const root = tempDirectory();
      const updater = new UpdaterModule({
        version: "0.16.7",
        platform: "darwin",
        arch: "arm64",
        install: { kind: "download" },
        downloadDirectory: path.join(root, "updates"),
        logDirectory: path.join(tempDirectory(), "logs"),
        restart: async () => {},
        quit: async () => {},
        openExternal: async () => {},
        fetch: gatedFetch,
        publicKey: feed.publicKey,
        checkDelayMs: 1_000,
        retryDelayMs: 5_000,
        checkIntervalMs: 60_000,
      });
      const host = testHost([
        stubModule("Config"),
        stubModule("ComputerDaemon"),
        updater,
      ]);
      await host.start();

      // Trigger first scheduled check and leave it in flight.
      await vi.advanceTimersByTimeAsync(1_000);
      expect(manifestCalls).toBe(1);
      expect(gates).toHaveLength(1);

      // Stop while check() is in flight, then settle the check; no retry timer should fire.
      await updater.stop();
      gates.shift()!();
      await vi.advanceTimersByTimeAsync(120_000);
      expect(manifestCalls).toBe(1);

      // Restart, kick off another in-flight check, then stop() + start() before it settles.
      await updater.start(host.ctx);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(manifestCalls).toBe(2);
      expect(gates).toHaveLength(1);

      await updater.stop();
      await updater.start(host.ctx);
      // Settle the stale check from the previous generation: it must not schedule a duplicate timer.
      gates.shift()!();
      await vi.advanceTimersByTimeAsync(999);
      expect(manifestCalls).toBe(2);

      // Only the new generation's single timer fires at +1000ms.
      await vi.advanceTimersByTimeAsync(1);
      expect(manifestCalls).toBe(3);
      gates.shift()!();
      await updater.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it("guards backoff against zero retryDelayMs and large consecutive failure counts", async () => {
    vi.useFakeTimers();
    try {
      const feed = release("0.16.7");
      const warnings: Array<Record<string, unknown> | undefined> = [];
      const updater = new UpdaterModule({
        version: "0.16.7",
        platform: "darwin",
        arch: "arm64",
        install: { kind: "download" },
        downloadDirectory: path.join(tempDirectory(), "updates"),
        logDirectory: path.join(tempDirectory(), "logs"),
        restart: async () => {},
        quit: async () => {},
        openExternal: async () => {},
        fetch: (async () => {
          throw new TypeError("offline");
        }) as unknown as typeof globalThis.fetch,
        publicKey: feed.publicKey,
        checkDelayMs: 60_000,
        retryDelayMs: 0,
        checkIntervalMs: 60_000,
      });
      const host = testHost([
        stubModule("Config"),
        stubModule("ComputerDaemon"),
        updater,
      ]);
      const warnSpy = vi
        .spyOn(host.ctx.log, "warn")
        .mockImplementation((_event, fields) => {
          warnings.push(fields);
        });
      await host.start();
      await updater.check();
      expect(warnings[0]?.retry_ms).toBe(0);
      expect(Number.isFinite(warnings[0]?.retry_ms)).toBe(true);
      warnSpy.mockRestore();
      await host.stop("quit");
    } finally {
      vi.useRealTimers();
    }
  });

  it("stays idle when the latest release is not newer", async () => {
    const feed = release("0.16.7");
    const { updater } = await setup(feed);
    await updater.check();
    expect(updater.state()).toEqual({ kind: "idle" });
    expect(feed.requested).toHaveLength(2);
  });

  it("updates a prerelease to its release", async () => {
    const feed = release("0.16.7");
    const { updater } = await setup(feed, { version: "0.16.7-rc.2" });
    await updater.check();
    expect(updater.state()).toEqual({ kind: "ready", version: "0.16.7" });
  });

  it("stays idle when the latest release has no manifest", async () => {
    const feed = release("0.17.0");
    delete feed.files[`${RELEASES}/latest/download/manifest.json.sig`];
    const { updater, announced } = await setup(feed);
    await updater.check();
    expect(updater.state()).toEqual({ kind: "idle" });
    expect(announced).toEqual([]);
  });

  it("reads the feed the config names and refuses one without https", async () => {
    const own = "https://releases.example.com/linger";
    const feed = release("0.17.0", { feed: own });
    const { updater } = await setup(feed, {}, { updateFeedUrl: own });
    await updater.check();
    expect(updater.state()).toEqual({ kind: "ready", version: "0.17.0" });
    expect(feed.requested[0]).toBe(`${own}/latest/download/manifest.json`);

    const plain = await setup(
      release("0.17.0"),
      {},
      { updateFeedUrl: "http://releases.example.com/linger" },
    );
    await plain.updater.check();
    expect(plain.updater.state()).toEqual({
      kind: "failed",
      error: "The update feed must use https",
    });
  });

  it("runs prepareUpdate on the staged app bundle before announcing ready", async () => {
    const feed = release("0.17.0");
    const order: string[] = [];
    const prepared: string[] = [];
    const { updater, applications, downloads, announced } = await setup(feed, {
      announce: (state) => {
        order.push(`announce:${state.kind}`);
      },
      prepareUpdate: async (stagedPath, signal) => {
        expect(signal.aborted).toBe(false);
        expect(updater.state()).toEqual({
          kind: "downloading",
          version: "0.17.0",
        });
        expect(announced).toEqual([]);
        prepared.push(stagedPath);
        order.push("prepare");
      },
    });
    await updater.check();
    expect(prepared).toEqual([
      path.join(downloads, ".Linger-update-0.17.0", "Linger.app"),
    ]);
    expect(readdirSync(applications)).toEqual(["Linger.app"]);
    expect(order).toEqual(["prepare", "announce:ready"]);
    expect(updater.state()).toEqual({ kind: "ready", version: "0.17.0" });
  });

  it("still announces ready when prepareUpdate fails", async () => {
    const feed = release("0.17.0");
    const warnings: Array<{ event: string; fields?: unknown }> = [];
    const { updater, host, announced } = await setup(feed, {
      prepareUpdate: async () => {
        throw new Error("mirror down");
      },
    });
    const spy = vi
      .spyOn(host.ctx.log, "warn")
      .mockImplementation((event, fields) => {
        warnings.push({ event, fields });
      });
    await updater.check();
    expect(updater.state()).toEqual({ kind: "ready", version: "0.17.0" });
    expect(announced).toEqual([{ kind: "ready", version: "0.17.0" }]);
    expect(warnings).toEqual([
      {
        event: "update.prepare_failed",
        fields: { version: "0.17.0", error: "Error: mirror down" },
      },
    ]);
    spy.mockRestore();
  });

  it("aborts an active prepareUpdate on stop() without announcing ready", async () => {
    const feed = release("0.17.0");
    let releasePrepare!: () => void;
    let preparedSignal: AbortSignal | undefined;
    const { updater, announced } = await setup(feed, {
      prepareUpdate: async (_stagedPath, signal) => {
        preparedSignal = signal;
        await new Promise<void>((resolve) => {
          releasePrepare = resolve;
        });
      },
    });
    const checking = updater.check();
    await waitFor(() => preparedSignal !== undefined);
    await updater.stop();
    expect(preparedSignal!.aborted).toBe(true);
    releasePrepare();
    await checking;
    expect(announced).toEqual([]);
    expect(updater.state()).toEqual({
      kind: "downloading",
      version: "0.17.0",
    });
  });

  it("stages and swaps macOS updates inside downloadDirectory with zero temporary entries in /Applications", async () => {
    const snapshots: string[][] = [];
    const feed = release("0.17.0");
    let applicationsDir = "";
    const {
      updater,
      bundle,
      applications,
      downloads,
      setRunning,
      restarts,
      host,
    } = await setup(feed, {
      extract: async (archive, directory) => {
        snapshots.push(readdirSync(applicationsDir));
        const app = path.join(directory, "Linger.app");
        mkdirSync(app);
        writeFileSync(path.join(app, "version"), readFileSync(archive));
      },
      prepareUpdate: async () => {
        snapshots.push(readdirSync(applicationsDir));
      },
    });
    applicationsDir = applications;

    await updater.check();
    snapshots.push(readdirSync(applications));
    expect(readdirSync(downloads)).toEqual([".Linger-update-0.17.0"]);

    setRunning(1);
    await updater.install();
    snapshots.push(readdirSync(applications));

    setRunning(0);
    await waitFor(() => restarts() === 1);
    snapshots.push(readdirSync(applications));

    for (const entries of snapshots) {
      expect(entries).toEqual(["Linger.app"]);
    }
    expect(readFileSync(path.join(bundle, "version"), "utf8")).toBe(
      PACKAGE.toString(),
    );
    expect(readdirSync(downloads)).toEqual([
      expect.stringMatching(/^\.Linger-old-/),
    ]);
    await host.stop("update");

    // A malformed archive without Linger.app cleans both archive and stage in downloadDirectory.
    const bad = await setup(release("0.17.0"), {
      extract: async () => {},
    });
    await bad.updater.check();
    expect(bad.updater.state()).toEqual({
      kind: "failed",
      error: "Update package has no app",
    });
    expect(readdirSync(bad.downloads)).toEqual([]);
    expect(readdirSync(bad.applications)).toEqual(["Linger.app"]);
    await bad.host.stop("quit");
  });

  it("falls back to staging and swapping in /Applications across volumes and restores Linger.app if the second rename fails", async () => {
    const { stat: realStat, rename: realRename } =
      await vi.importActual<typeof import("node:fs/promises")>(
        "node:fs/promises",
      );

    // 1. Mismatched stat.dev at #extract time stages and swaps inside /Applications without EXDEV.
    const devRun = await setup(release("0.17.0"));
    const statSpy = vi
      .spyOn(fsPromises, "stat")
      .mockImplementation(async (target, options) => {
        const stats = await realStat(target, options as never);
        const resolved = path.resolve(String(target));
        const dev = resolved.startsWith(path.resolve(devRun.applications))
          ? 77
          : 11;
        return Object.assign(
          Object.create(Object.getPrototypeOf(stats)),
          stats,
          {
            dev,
          },
        );
      });
    const strictRenameSpy = vi
      .spyOn(fsPromises, "rename")
      .mockImplementation(async (oldPath, newPath) => {
        const fromInApps = path
          .resolve(String(oldPath))
          .startsWith(path.resolve(devRun.applications));
        const toInApps = path
          .resolve(String(newPath))
          .startsWith(path.resolve(devRun.applications));
        if (fromInApps !== toInApps) {
          throw Object.assign(new Error("EXDEV: cross-device link"), {
            code: "EXDEV",
          });
        }
        return realRename(oldPath, newPath);
      });
    try {
      await devRun.updater.check();
      expect(devRun.updater.state()).toEqual({
        kind: "ready",
        version: "0.17.0",
      });
      expect(readdirSync(devRun.downloads)).toEqual([]);
      expect(readdirSync(devRun.applications).sort()).toEqual([
        ".Linger-update-0.17.0",
        "Linger.app",
      ]);
      await devRun.updater.install();
      expect(devRun.restarts()).toBe(1);
      expect(readFileSync(path.join(devRun.bundle, "version"), "utf8")).toBe(
        PACKAGE.toString(),
      );
      expect(readdirSync(devRun.applications).sort()).toEqual([
        expect.stringMatching(/^\.Linger-old-/),
        "Linger.app",
      ]);
    } finally {
      strictRenameSpy.mockRestore();
      statSpy.mockRestore();
      await devRun.host.stop("update");
    }

    // 2. Runtime EXDEV during #swap when staged in downloadDirectory copies preserving symlinks and swaps cleanly.
    const exdevRun = await setup(release("0.17.0"), {
      extract: async (archive, directory) => {
        const app = path.join(directory, "Linger.app");
        mkdirSync(app);
        writeFileSync(path.join(app, "version"), readFileSync(archive));
        symlinkSync("version", path.join(app, "Current"));
      },
    });
    await exdevRun.updater.check();
    expect(readdirSync(exdevRun.downloads)).toEqual([".Linger-update-0.17.0"]);
    const exdevRenameSpy = vi
      .spyOn(fsPromises, "rename")
      .mockImplementation(async (oldPath, newPath) => {
        const fromInApps = path
          .resolve(String(oldPath))
          .startsWith(path.resolve(exdevRun.applications));
        const toInApps = path
          .resolve(String(newPath))
          .startsWith(path.resolve(exdevRun.applications));
        if (fromInApps !== toInApps) {
          throw Object.assign(new Error("EXDEV: cross-device link"), {
            code: "EXDEV",
          });
        }
        return realRename(oldPath, newPath);
      });
    try {
      await exdevRun.updater.install();
      expect(exdevRun.restarts()).toBe(1);
      expect(readFileSync(path.join(exdevRun.bundle, "version"), "utf8")).toBe(
        PACKAGE.toString(),
      );
      expect(
        lstatSync(path.join(exdevRun.bundle, "Current")).isSymbolicLink(),
      ).toBe(true);
      expect(readdirSync(exdevRun.downloads)).toEqual([]);
      expect(readdirSync(exdevRun.applications).sort()).toEqual([
        expect.stringMatching(/^\.Linger-old-/),
        "Linger.app",
      ]);
    } finally {
      exdevRenameSpy.mockRestore();
      await exdevRun.host.stop("update");
    }

    // 3. Same-volume failed second rename restores /Applications/Linger.app from downloadDirectory backup.
    const rollbackRun = await setup(release("0.17.0"));
    await rollbackRun.updater.check();
    const stagedBundlePath = path.join(
      rollbackRun.downloads,
      ".Linger-update-0.17.0",
      "Linger.app",
    );
    const rollbackRenameSpy = vi
      .spyOn(fsPromises, "rename")
      .mockImplementation(async (oldPath, newPath) => {
        if (
          path.resolve(String(oldPath)) === path.resolve(stagedBundlePath) &&
          path.resolve(String(newPath)) === path.resolve(rollbackRun.bundle)
        ) {
          throw Object.assign(new Error("EACCES: permission denied"), {
            code: "EACCES",
          });
        }
        return realRename(oldPath, newPath);
      });
    try {
      await rollbackRun.updater.install();
      expect(rollbackRun.updater.state()).toEqual({
        kind: "failed",
        error: "Error: EACCES: permission denied",
      });
      expect(rollbackRun.restarts()).toBe(0);
      expect(existsSync(rollbackRun.bundle)).toBe(true);
      expect(
        readFileSync(path.join(rollbackRun.bundle, "version"), "utf8"),
      ).toBe("0.16.7");
      expect(readdirSync(rollbackRun.applications)).toEqual(["Linger.app"]);
    } finally {
      rollbackRenameSpy.mockRestore();
      await rollbackRun.host.stop("quit");
    }

    // 4. Cross-volume fallback failed second rename also restores /Applications/Linger.app and cleans temporary stage.
    const crossRollback = await setup(release("0.17.0"));
    await crossRollback.updater.check();
    const crossRollbackSpy = vi
      .spyOn(fsPromises, "rename")
      .mockImplementation(async (oldPath, newPath) => {
        const resolvedOld = path.resolve(String(oldPath));
        const resolvedNew = path.resolve(String(newPath));
        const fromInApps = resolvedOld.startsWith(
          path.resolve(crossRollback.applications),
        );
        const toInApps = resolvedNew.startsWith(
          path.resolve(crossRollback.applications),
        );
        if (fromInApps !== toInApps) {
          throw Object.assign(new Error("EXDEV: cross-device link"), {
            code: "EXDEV",
          });
        }
        if (
          resolvedNew === path.resolve(crossRollback.bundle) &&
          path.basename(path.dirname(resolvedOld)).startsWith(".Linger-update-")
        ) {
          throw Object.assign(new Error("EACCES: fallback promotion denied"), {
            code: "EACCES",
          });
        }
        return realRename(oldPath, newPath);
      });
    try {
      await crossRollback.updater.install();
      expect(crossRollback.updater.state()).toEqual({
        kind: "failed",
        error: "Error: EACCES: fallback promotion denied",
      });
      expect(crossRollback.restarts()).toBe(0);
      expect(existsSync(crossRollback.bundle)).toBe(true);
      expect(
        readFileSync(path.join(crossRollback.bundle, "version"), "utf8"),
      ).toBe("0.16.7");
      expect(readdirSync(crossRollback.applications)).toEqual(["Linger.app"]);
    } finally {
      crossRollbackSpy.mockRestore();
      await crossRollback.host.stop("quit");
    }
  });

  it("never renames Linger.app when the staged macOS bundle was deleted or replaced before install()", async () => {
    const run = await setup(release("0.17.0"));
    await run.updater.check();
    expect(run.updater.state()).toEqual({ kind: "ready", version: "0.17.0" });

    // Simulate a cache cleaner removing .Linger-update-0.17.0 in downloadDirectory while waiting to restart.
    rmSync(path.join(run.downloads, ".Linger-update-0.17.0"), {
      recursive: true,
      force: true,
    });
    const renameSpy = vi.spyOn(fsPromises, "rename");
    renameSpy.mockClear();
    try {
      await run.updater.install();
      expect(run.updater.state()).toEqual({
        kind: "failed",
        error: "Staged update is missing; check for updates again.",
      });
      expect(renameSpy).not.toHaveBeenCalled();
      expect(run.restarts()).toBe(0);
      expect(existsSync(run.bundle)).toBe(true);
      expect(readFileSync(path.join(run.bundle, "version"), "utf8")).toBe(
        "0.16.7",
      );
      expect(readdirSync(run.applications)).toEqual(["Linger.app"]);
    } finally {
      renameSpy.mockRestore();
    }

    // Because #staged was cleared and state moved to failed, check() can stage cleanly again.
    await run.updater.check();
    expect(run.updater.state()).toEqual({ kind: "ready", version: "0.17.0" });

    // Replacing staged Linger.app with a symlink is also rejected without touching /Applications/Linger.app.
    const stagedApp = path.join(
      run.downloads,
      ".Linger-update-0.17.0",
      "Linger.app",
    );
    const Decoy = path.join(tempDirectory(), "Decoy.app");
    mkdirSync(Decoy, { recursive: true });
    rmSync(stagedApp, { recursive: true, force: true });
    symlinkSync(Decoy, stagedApp, "dir");

    const symlinkRenameSpy = vi.spyOn(fsPromises, "rename");
    symlinkRenameSpy.mockClear();
    try {
      await run.updater.install();
      expect(run.updater.state()).toEqual({
        kind: "failed",
        error: "Staged update is missing; check for updates again.",
      });
      expect(symlinkRenameSpy).not.toHaveBeenCalled();
      expect(run.restarts()).toBe(0);
      expect(readFileSync(path.join(run.bundle, "version"), "utf8")).toBe(
        "0.16.7",
      );
    } finally {
      symlinkRenameSpy.mockRestore();
    }

    // Replacing the .Linger-update-0.17.0 wrapper itself with a symlink to a directory containing a real Linger.app is also rejected.
    await run.updater.check();
    expect(run.updater.state()).toEqual({ kind: "ready", version: "0.17.0" });
    const stagedWrapper = path.join(run.downloads, ".Linger-update-0.17.0");
    const externalWrapper = path.join(tempDirectory(), "external-stage");
    mkdirSync(path.join(externalWrapper, "Linger.app"), { recursive: true });
    rmSync(stagedWrapper, { recursive: true, force: true });
    symlinkSync(externalWrapper, stagedWrapper, "dir");

    const wrapperRenameSpy = vi.spyOn(fsPromises, "rename");
    wrapperRenameSpy.mockClear();
    try {
      await run.updater.install();
      expect(run.updater.state()).toEqual({
        kind: "failed",
        error: "Staged update is missing; check for updates again.",
      });
      expect(wrapperRenameSpy).not.toHaveBeenCalled();
      expect(run.restarts()).toBe(0);
      expect(readFileSync(path.join(run.bundle, "version"), "utf8")).toBe(
        "0.16.7",
      );
    } finally {
      wrapperRenameSpy.mockRestore();
      await run.host.stop("quit");
    }
  });

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "falls back to a same-directory backup when a 0o555 Linger.app sits inside a writable /Applications directory",
    async () => {
      const feed = release("0.17.0");
      const run = await setup(feed);
      chmodSync(run.bundle, 0o555);
      try {
        await run.updater.check();
        expect(run.updater.state()).toEqual({
          kind: "ready",
          version: "0.17.0",
        });
        expect(readdirSync(run.downloads)).toEqual([".Linger-update-0.17.0"]);
        expect(readdirSync(run.applications)).toEqual(["Linger.app"]);

        await run.updater.install();
        expect(run.restarts()).toBe(1);
        expect(readFileSync(path.join(run.bundle, "version"), "utf8")).toBe(
          PACKAGE.toString(),
        );
        expect(readdirSync(run.downloads)).toEqual([]);
        expect(readdirSync(run.applications).sort()).toEqual([
          expect.stringMatching(/^\.Linger-old-/),
          "Linger.app",
        ]);
      } finally {
        for (const entry of readdirSync(run.applications)) {
          chmodSync(path.join(run.applications, entry), 0o755);
        }
        await run.host.stop("update");
      }
    },
  );

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "fails early in check() without downloading or announcing ready when /Applications is not writable",
    async () => {
      const feed = release("0.17.0");
      const prepareUpdate = vi.fn(async () => {});
      const run = await setup(feed, { prepareUpdate });
      chmodSync(run.applications, 0o555);
      try {
        await run.updater.check();
        expect(run.updater.state().kind).toBe("failed");
        expect(feed.requested).toEqual([
          `${RELEASES}/latest/download/manifest.json`,
          `${RELEASES}/latest/download/manifest.json.sig`,
        ]);
        expect(prepareUpdate).not.toHaveBeenCalled();
        expect(run.announced).toEqual([]);
        expect(existsSync(run.downloads)).toBe(false);
      } finally {
        chmodSync(run.applications, 0o755);
        await run.host.stop("quit");
      }
    },
  );

  it.runIf(process.platform === "darwin")(
    "copies via /usr/bin/ditto on cross-volume EXDEV when using real macOS archive extraction",
    async () => {
      const { rename: realRename } =
        await vi.importActual<typeof import("node:fs/promises")>(
          "node:fs/promises",
        );
      const archiveRoot = tempDirectory();
      const sourceBundle = path.join(archiveRoot, "Linger.app");
      mkdirSync(sourceBundle, { recursive: true });
      writeFileSync(path.join(sourceBundle, "version"), "0.17.0-ditto");
      symlinkSync("version", path.join(sourceBundle, "Current"));
      const tarPath = path.join(archiveRoot, "app.tar.gz");
      execFileSync("/usr/bin/tar", [
        "-czf",
        tarPath,
        "-C",
        archiveRoot,
        "Linger.app",
      ]);
      const tarBytes = readFileSync(tarPath);

      const { privateKey, publicKey } = generateKeyPairSync("ed25519");
      const file = "Linger-0.17.0-macos-arm64.app.tar.gz";
      const manifest = Buffer.from(
        JSON.stringify({
          schema: 2,
          version: "0.17.0",
          packages: {
            "darwin-arm64": {
              file,
              sha256: createHash("sha256").update(tarBytes).digest("hex"),
              size: tarBytes.length,
            },
          },
        }),
      );
      const files: Record<string, Buffer> = {
        [`${RELEASES}/latest/download/manifest.json`]: manifest,
        [`${RELEASES}/latest/download/manifest.json.sig`]: Buffer.from(
          sign(null, manifest, privateKey).toString("base64"),
        ),
        [`${RELEASES}/download/desktop-v0.17.0/${file}`]: tarBytes,
      };
      const darwinFeed = {
        fetch: (async (url: URL) => {
          const content = files[url.toString()];
          return content
            ? new Response(new Uint8Array(content))
            : new Response("missing", { status: 404 });
        }) as unknown as typeof globalThis.fetch,
        files,
        requested: [] as string[],
        publicKey: publicKey.export({ type: "spki", format: "pem" }).toString(),
      };

      const run = await setup(darwinFeed, { extract: undefined });
      await run.updater.check();
      expect(run.updater.state()).toEqual({ kind: "ready", version: "0.17.0" });

      const renameSpy = vi
        .spyOn(fsPromises, "rename")
        .mockImplementation(async (oldPath, newPath) => {
          const fromInApps = path
            .resolve(String(oldPath))
            .startsWith(path.resolve(run.applications));
          const toInApps = path
            .resolve(String(newPath))
            .startsWith(path.resolve(run.applications));
          if (fromInApps !== toInApps) {
            throw Object.assign(new Error("EXDEV: cross-device link"), {
              code: "EXDEV",
            });
          }
          return realRename(oldPath, newPath);
        });
      try {
        await run.updater.install();
        expect(run.restarts()).toBe(1);
        expect(readFileSync(path.join(run.bundle, "version"), "utf8")).toBe(
          "0.17.0-ditto",
        );
        expect(
          lstatSync(path.join(run.bundle, "Current")).isSymbolicLink(),
        ).toBe(true);
        expect(readdirSync(run.downloads)).toEqual([]);
      } finally {
        renameSpy.mockRestore();
        await run.host.stop("update");
      }
    },
  );
});

describe("UpdaterModule with the Windows setup program", () => {
  const SETUP = "Linger-0.17.0-windows-x64-setup.exe";
  const windows = async (spawn: SpawnSetup) => {
    const feed = release("0.17.0", { target: "win32-x64", file: SETUP });
    return {
      feed,
      ...(await setup(feed, {
        platform: "win32",
        arch: "x64",
        install: { kind: "windows-setup" },
        spawn,
      })),
    };
  };
  const recorder = () => {
    const calls: { file: string; args: readonly string[]; options: object }[] =
      [];
    const spawn: SpawnSetup = (file, args, options) => {
      calls.push({ file, args, options });
      const child = Object.assign(new EventEmitter(), { unref: () => {} });
      queueMicrotask(() => child.emit("spawn"));
      return child;
    };
    return { calls, spawn };
  };

  it("runs the verified setup program silently once tasks finish, then quits", async () => {
    const { calls, spawn } = recorder();
    const { updater, downloads, feed, setRunning, quits, restarts } =
      await windows(spawn);
    await updater.check();
    expect(feed.requested.at(-1)).toBe(
      `${RELEASES}/download/desktop-v0.17.0/${SETUP}`,
    );
    expect(updater.state()).toEqual({ kind: "ready", version: "0.17.0" });
    expect(readdirSync(downloads)).toEqual([SETUP]);

    setRunning(2);
    await updater.install();
    expect(updater.state()).toEqual({ kind: "waiting", version: "0.17.0" });
    expect(calls).toEqual([]);

    setRunning(0);
    await waitFor(() => quits() === 1);
    expect(calls).toEqual([
      {
        file: path.join(downloads, SETUP),
        args: ["/update", "/relaunch"],
        options: { detached: true, stdio: "ignore" },
      },
    ]);
    expect(restarts()).toBe(0);
  });

  it("does not run a setup program that changed after its download", async () => {
    const { calls, spawn } = recorder();
    const { updater, downloads, quits } = await windows(spawn);
    await updater.check();
    writeFileSync(path.join(downloads, SETUP), "something else");
    await updater.install();
    expect(updater.state()).toEqual({
      kind: "failed",
      error: "Update package does not match its checksum",
    });
    expect(calls).toEqual([]);
    expect(quits()).toBe(0);
  });

  it("stays when the setup program cannot start", async () => {
    const spawn: SpawnSetup = () => {
      const child = Object.assign(new EventEmitter(), { unref: () => {} });
      queueMicrotask(() => child.emit("error", new Error("spawn EACCES")));
      return child;
    };
    const { updater, quits } = await windows(spawn);
    await updater.check();
    await updater.install();
    expect(updater.state()).toEqual({
      kind: "failed",
      error: "Error: spawn EACCES",
    });
    expect(quits()).toBe(0);
  });

  it("does not invoke prepareUpdate for windows-setup updates", async () => {
    const feed = release("0.17.0", { target: "win32-x64", file: SETUP });
    const prepareUpdate = vi.fn(async () => {});
    const { updater } = await setup(feed, {
      platform: "win32",
      arch: "x64",
      install: { kind: "windows-setup" },
      spawn: recorder().spawn,
      prepareUpdate,
    });
    await updater.check();
    expect(updater.state()).toEqual({ kind: "ready", version: "0.17.0" });
    expect(prepareUpdate).not.toHaveBeenCalled();
  });
});

describe("UpdaterModule with Windows archive self-update", () => {
  const SETUP = "Linger-0.17.0-windows-x64-setup.exe";
  const ARCHIVE = "Linger-0.17.0-windows-x64-portable.zip";
  const SETUP_BODY = Buffer.from("windows setup exe");
  const ARCHIVE_BODY = Buffer.from("windows portable zip");
  const HELPER_BODY = Buffer.from("MZ-fake-daemon-helper");

  const windowsRelease = (
    version: string,
    {
      includeArchive = true,
      archiveBody = ARCHIVE_BODY,
      setupBody = SETUP_BODY,
      feed = RELEASES,
    } = {},
  ) => {
    const { privateKey, publicKey } = generateKeyPairSync("ed25519");
    const packages: Record<
      string,
      { file: string; sha256: string; size: number }
    > = {
      "win32-x64": {
        file: `Linger-${version}-windows-x64-setup.exe`,
        sha256: createHash("sha256").update(setupBody).digest("hex"),
        size: setupBody.length,
      },
    };
    const files: Record<string, Buffer> = {
      [`${feed}/download/desktop-v${version}/Linger-${version}-windows-x64-setup.exe`]:
        setupBody,
    };
    if (includeArchive) {
      const archiveFile = `Linger-${version}-windows-x64-portable.zip`;
      packages["win32-x64-archive"] = {
        file: archiveFile,
        sha256: createHash("sha256").update(archiveBody).digest("hex"),
        size: archiveBody.length,
      };
      files[`${feed}/download/desktop-v${version}/${archiveFile}`] =
        archiveBody;
    }
    const manifest = Buffer.from(
      JSON.stringify({ schema: 2, version, packages }),
    );
    files[`${feed}/latest/download/manifest.json`] = manifest;
    files[`${feed}/latest/download/manifest.json.sig`] = Buffer.from(
      sign(null, manifest, privateKey).toString("base64"),
    );
    const requested: string[] = [];
    const fetch = (async (url: URL) => {
      requested.push(url.toString());
      const content = files[url.toString()];
      return content
        ? new Response(new Uint8Array(content))
        : new Response("missing", { status: 404 });
    }) as unknown as typeof globalThis.fetch;
    return {
      fetch,
      files,
      requested,
      publicKey: publicKey.export({ type: "spki", format: "pem" }).toString(),
    };
  };

  const validWinExtract = async (_archive: string, app: string) => {
    const computer = path.join(app, "resources", "computer");
    mkdirSync(computer, { recursive: true });
    writeFileSync(path.join(app, "Linger.exe"), "MZ-new-linger");
    writeFileSync(
      path.join(computer, "linger-computer-daemon.exe"),
      HELPER_BODY,
    );
  };

  const recorder = () => {
    const calls: {
      file: string;
      args: readonly string[];
      options: Parameters<SpawnSetup>[2];
    }[] = [];
    const spawn: SpawnSetup = (file, args, options) => {
      calls.push({ file, args, options });
      const child = Object.assign(new EventEmitter(), { unref: () => {} });
      queueMicrotask(() => child.emit("spawn"));
      return child;
    };
    return { calls, spawn };
  };

  const setupWin = async (
    feed: ReturnType<typeof windowsRelease>,
    options: Partial<UpdaterOptions> = {},
  ) => {
    const root = tempDirectory();
    const programs = path.join(root, "Programs");
    const installDir = path.join(programs, "Linger");
    mkdirSync(installDir, { recursive: true });
    writeFileSync(path.join(installDir, "Linger.exe"), "MZ-old-linger");
    writeFileSync(
      path.join(installDir, "Uninstall Linger.exe"),
      "MZ-uninstaller",
    );
    const result = await setup(feed, {
      platform: "win32",
      arch: "x64",
      install: { kind: "windows-setup", installDir },
      extract: validWinExtract,
      ...options,
    });
    return { ...result, programs, installDir };
  };

  it("downloads, extracts, pre-stages via prepareUpdate, and spawns a detached external helper before quitting", async () => {
    const feed = windowsRelease("0.17.0");
    const { calls, spawn } = recorder();
    const order: string[] = [];
    const preparedPaths: string[] = [];
    const {
      updater,
      programs,
      installDir,
      downloads,
      logs,
      setRunning,
      quits,
      restarts,
      host,
    } = await setupWin(feed, {
      spawn,
      announce: (state) => {
        order.push(`announce:${state.kind}`);
      },
      prepareUpdate: async (stagedPath, signal) => {
        expect(signal.aborted).toBe(false);
        expect(updater.state()).toEqual({
          kind: "downloading",
          version: "0.17.0",
        });
        preparedPaths.push(stagedPath);
        order.push("prepare");
      },
    });

    await updater.check();
    const expectedStaged = path.join(
      programs,
      ".Linger-update-0.17.0",
      "Linger",
    );
    expect(feed.requested).toEqual([
      `${RELEASES}/latest/download/manifest.json`,
      `${RELEASES}/latest/download/manifest.json.sig`,
      `${RELEASES}/download/desktop-v0.17.0/${ARCHIVE}`,
    ]);
    expect(preparedPaths).toEqual([expectedStaged]);
    expect(order).toEqual(["prepare", "announce:ready"]);
    expect(updater.state()).toEqual({ kind: "ready", version: "0.17.0" });
    // Downloaded zip was deleted after extraction.
    expect(readdirSync(downloads)).toEqual([]);

    setRunning(1);
    await updater.install();
    expect(updater.state()).toEqual({ kind: "waiting", version: "0.17.0" });
    expect(calls).toEqual([]);

    setRunning(0);
    await waitFor(() => quits() === 1);
    expect(restarts()).toBe(0);
    expect(calls).toHaveLength(1);
    const call = calls[0]!;
    // Helper binary is copied into downloadDirectory, outside both installDir and stagedDir.
    expect(path.dirname(call.file)).toBe(downloads);
    expect(path.basename(call.file)).toMatch(/^update-helper-.*\.exe$/);
    expect(readFileSync(call.file)).toEqual(HELPER_BODY);
    expect(call.args[0]).toBe("apply-windows-update");
    const configPath = call.args[1]!;
    expect(path.dirname(configPath)).toBe(downloads);
    expect(path.basename(configPath)).toMatch(/^update-apply-.*\.json$/);
    expect(call.options).toEqual({
      detached: true,
      stdio: "ignore",
      windowsHide: true,
      cwd: downloads,
    });
    // Windows cannot rename a directory that is the helper's cwd.
    const fromInstall = path.relative(installDir, call.options.cwd!);
    expect(fromInstall.startsWith("..") || path.isAbsolute(fromInstall)).toBe(
      true,
    );
    const config = JSON.parse(readFileSync(configPath, "utf8")) as Record<
      string,
      unknown
    >;
    expect(config).toEqual({
      parentPid: process.pid,
      installDir,
      stagedDir: expectedStaged,
      version: "0.17.0",
      logPath: path.join(logs, "update-apply-0.17.0.log"),
    });
    await host.stop("update");
  });

  it("falls back to setup.exe when win32-x64-archive is absent from the manifest", async () => {
    const feed = windowsRelease("0.17.0", { includeArchive: false });
    const { calls, spawn } = recorder();
    const prepareUpdate = vi.fn(async () => {});
    const { updater, downloads, quits, host } = await setupWin(feed, {
      spawn,
      prepareUpdate,
    });

    await updater.check();
    expect(feed.requested.at(-1)).toBe(
      `${RELEASES}/download/desktop-v0.17.0/${SETUP}`,
    );
    expect(prepareUpdate).not.toHaveBeenCalled();
    expect(updater.state()).toEqual({ kind: "ready", version: "0.17.0" });

    await updater.install();
    expect(quits()).toBe(1);
    expect(calls).toEqual([
      {
        file: path.join(downloads, SETUP),
        args: ["/update", "/relaunch"],
        options: { detached: true, stdio: "ignore" },
      },
    ]);
    await host.stop("update");
  });

  it("falls back to setup.exe when installDir is omitted even if win32-x64-archive exists", async () => {
    const feed = windowsRelease("0.17.0", { includeArchive: true });
    const { calls, spawn } = recorder();
    const prepareUpdate = vi.fn(async () => {});
    const { updater, downloads, quits, host } = await setup(feed, {
      platform: "win32",
      arch: "x64",
      install: { kind: "windows-setup" },
      spawn,
      prepareUpdate,
    });

    await updater.check();
    expect(feed.requested.at(-1)).toBe(
      `${RELEASES}/download/desktop-v0.17.0/${SETUP}`,
    );
    expect(prepareUpdate).not.toHaveBeenCalled();
    await updater.install();
    expect(quits()).toBe(1);
    expect(calls[0]?.file).toBe(path.join(downloads, SETUP));
    await host.stop("update");
  });

  it.each([
    [
      "missing Linger.exe",
      async (_archive: string, app: string) => {
        const computer = path.join(app, "resources", "computer");
        mkdirSync(computer, { recursive: true });
        writeFileSync(
          path.join(computer, "linger-computer-daemon.exe"),
          HELPER_BODY,
        );
      },
      "Update package has no Linger.exe",
    ],
    [
      "missing linger-computer-daemon.exe",
      async (_archive: string, app: string) => {
        mkdirSync(path.join(app, "resources", "computer"), { recursive: true });
        writeFileSync(path.join(app, "Linger.exe"), "MZ-new");
      },
      "Update package has no update helper",
    ],
    [
      "missing helper directory",
      async (_archive: string, app: string) => {
        mkdirSync(app, { recursive: true });
        writeFileSync(path.join(app, "Linger.exe"), "MZ-new");
      },
      "Update package has an invalid helper directory",
    ],
  ])(
    "fails and cleans staged folder and zip when extracted archive has %s",
    async (_label, extract, expectedError) => {
      const feed = windowsRelease("0.17.0");
      const prepareUpdate = vi.fn(async () => {});
      const { updater, programs, downloads, host } = await setupWin(feed, {
        extract,
        prepareUpdate,
      });

      await updater.check();
      expect(updater.state()).toEqual({
        kind: "failed",
        error: expectedError,
      });
      expect(prepareUpdate).not.toHaveBeenCalled();
      expect(readdirSync(programs)).toEqual(["Linger"]);
      expect(readdirSync(downloads)).toEqual([]);
      await host.stop("quit");
    },
  );

  it("cleans .Linger-old-* and .Linger-update-* case-insensitively beside installDir on Windows", async () => {
    const feed = windowsRelease("0.16.7");
    const { host, programs, downloads } = await setupWin(feed, {
      cleanupDelayMs: 0,
    });
    await host.stop("quit");

    mkdirSync(path.join(programs, ".linger-old-1111"), { recursive: true });
    mkdirSync(path.join(programs, ".LINGER-UPDATE-0.16.6"), {
      recursive: true,
    });
    mkdirSync(downloads, { recursive: true });
    writeFileSync(path.join(downloads, "update-helper-old.exe"), "old");
    writeFileSync(path.join(downloads, "update-apply-old.json"), "{}");

    const next = new UpdaterModule({
      version: "0.17.0",
      platform: "win32",
      arch: "x64",
      install: {
        kind: "windows-setup",
        installDir: path.join(programs, "Linger"),
      },
      downloadDirectory: downloads,
      logDirectory: path.join(tempDirectory(), "logs"),
      restart: async () => {},
      quit: async () => {},
      openExternal: async () => {},
      checkDelayMs: 60 * 60_000,
      cleanupDelayMs: 0,
    });
    const nextHost = testHost([
      stubModule("Config"),
      stubModule("ComputerDaemon"),
      next,
    ]);
    await nextHost.start();
    await waitFor(
      () =>
        readdirSync(programs).length === 1 &&
        readdirSync(downloads).length === 0,
    );
    expect(readdirSync(programs)).toEqual(["Linger"]);
    await nextHost.stop("quit");
  });

  it("writes Windows apply helper log into logDirectory so diagnostics retain it across cleanup", async () => {
    const feed = windowsRelease("0.17.0");
    const logDir = path.join(tempDirectory(), "logs");
    const { calls, spawn } = recorder();
    const { updater, downloads, quits, host } = await setupWin(feed, {
      logDirectory: logDir,
      spawn,
    });
    await updater.check();
    await updater.install();
    expect(quits()).toBe(1);
    const configPath = calls[0]!.args[1]!;
    const config = JSON.parse(readFileSync(configPath, "utf8")) as {
      logPath: string;
    };
    expect(config.logPath).toBe(path.join(logDir, "update-apply-0.17.0.log"));
    expect(existsSync(logDir)).toBe(true);
    await host.stop("update");

    // Simulate helper writing log, then verify next-launch cleanup removes
    // downloadDirectory leftovers while keeping logDirectory untouched.
    writeFileSync(config.logPath, "apply failed\n");
    const next = new UpdaterModule({
      version: "0.17.0",
      platform: "win32",
      arch: "x64",
      install: { kind: "windows-setup" },
      downloadDirectory: downloads,
      logDirectory: logDir,
      restart: async () => {},
      quit: async () => {},
      openExternal: async () => {},
      checkDelayMs: 60 * 60_000,
      cleanupDelayMs: 0,
    });
    const nextHost = testHost([
      stubModule("Config"),
      stubModule("ComputerDaemon"),
      next,
    ]);
    await nextHost.start();
    await waitFor(() => readdirSync(downloads).length === 0);
    expect(readFileSync(config.logPath, "utf8")).toBe("apply failed\n");
    await nextHost.stop("quit");
  });

  it("retries spawning the copied Windows update helper on transient Defender EBUSY locks and fails cleanly after exhausting retries", async () => {
    const feed = windowsRelease("0.17.0");
    let attempts = 0;
    const flakySpawn: SpawnSetup = () => {
      attempts += 1;
      const child = Object.assign(new EventEmitter(), { unref: () => {} });
      queueMicrotask(() => {
        if (attempts <= 2) {
          child.emit(
            "error",
            Object.assign(new Error("spawn EBUSY"), { code: "EBUSY" }),
          );
        } else {
          child.emit("spawn");
        }
      });
      return child;
    };
    const okRun = await setupWin(feed, {
      spawn: flakySpawn,
      spawnRetryDelayMs: 5,
    });
    await okRun.updater.check();
    await okRun.updater.install();
    expect(attempts).toBe(3);
    expect(okRun.quits()).toBe(1);
    await okRun.host.stop("update");

    let exhaustedAttempts = 0;
    const failingSpawn: SpawnSetup = () => {
      exhaustedAttempts += 1;
      const child = Object.assign(new EventEmitter(), { unref: () => {} });
      queueMicrotask(() =>
        child.emit(
          "error",
          Object.assign(new Error("spawn EPERM"), { code: "EPERM" }),
        ),
      );
      return child;
    };
    const failRun = await setupWin(windowsRelease("0.17.0"), {
      spawn: failingSpawn,
      spawnRetryDelayMs: 5,
    });
    await failRun.updater.check();
    await failRun.updater.install();
    expect(exhaustedAttempts).toBe(10);
    expect(failRun.quits()).toBe(0);
    expect(failRun.updater.state()).toEqual({
      kind: "failed",
      error: "Error: spawn EPERM",
    });
    expect(readdirSync(failRun.downloads)).toEqual([]);
    await failRun.host.stop("quit");
  });

  it("refuses install without spawning or quitting when staged files or helper directory vanish or become a link before install()", async () => {
    // 1. Staged Linger.exe deleted between check() and install().
    const { calls: calls1, spawn: spawn1 } = recorder();
    const run1 = await setupWin(windowsRelease("0.17.0"), { spawn: spawn1 });
    await run1.updater.check();
    const stagedApp1 = path.join(
      run1.programs,
      ".Linger-update-0.17.0",
      "Linger",
    );
    rmSync(path.join(stagedApp1, "Linger.exe"));
    await run1.updater.install();
    expect(run1.updater.state()).toEqual({
      kind: "failed",
      error: "Update package has no Linger.exe",
    });
    expect(calls1).toEqual([]);
    expect(run1.quits()).toBe(0);
    await run1.host.stop("quit");

    // 2. resources/computer replaced by a directory junction/symlink before install().
    const { calls: calls2, spawn: spawn2 } = recorder();
    const run2 = await setupWin(windowsRelease("0.17.0"), { spawn: spawn2 });
    await run2.updater.check();
    const computerDir = path.join(
      run2.programs,
      ".Linger-update-0.17.0",
      "Linger",
      "resources",
      "computer",
    );
    const outsideDir = path.join(tempDirectory(), "outside-computer");
    mkdirSync(outsideDir, { recursive: true });
    writeFileSync(
      path.join(outsideDir, "linger-computer-daemon.exe"),
      HELPER_BODY,
    );
    rmSync(computerDir, { recursive: true, force: true });
    if (process.platform === "win32") {
      execFileSync("cmd.exe", ["/c", "mklink", "/J", computerDir, outsideDir], {
        windowsHide: true,
      });
    } else {
      symlinkSync(outsideDir, computerDir, "dir");
    }
    await run2.updater.install();
    expect(run2.updater.state()).toEqual({
      kind: "failed",
      error: "Update package has an invalid helper directory",
    });
    expect(calls2).toEqual([]);
    expect(run2.quits()).toBe(0);
    await run2.host.stop("quit");
  });

  it("aborts Windows archive prepareUpdate on stop() without announcing ready, and ignores prepareUpdate errors", async () => {
    const feed = windowsRelease("0.17.0");
    let releasePrepare!: () => void;
    let capturedSignal: AbortSignal | undefined;
    const { updater, announced, host } = await setupWin(feed, {
      prepareUpdate: async (_stagedPath, signal) => {
        capturedSignal = signal;
        await new Promise<void>((resolve) => {
          releasePrepare = resolve;
        });
      },
    });
    const checking = updater.check();
    await waitFor(() => capturedSignal !== undefined);
    await updater.stop();
    expect(capturedSignal!.aborted).toBe(true);
    releasePrepare();
    await checking;
    expect(announced).toEqual([]);
    await host.stop("quit");

    const resilient = await setupWin(windowsRelease("0.17.0"), {
      prepareUpdate: async () => {
        throw new Error("offline cache miss");
      },
    });
    await resilient.updater.check();
    expect(resilient.updater.state()).toEqual({
      kind: "ready",
      version: "0.17.0",
    });
    expect(resilient.announced).toEqual([{ kind: "ready", version: "0.17.0" }]);
    await resilient.host.stop("quit");
  });

  it("cleans up copied helper and config without quitting if spawning the Windows update helper fails", async () => {
    const feed = windowsRelease("0.17.0");
    const spawn: SpawnSetup = () => {
      const child = Object.assign(new EventEmitter(), { unref: () => {} });
      queueMicrotask(() => child.emit("error", new Error("spawn EPERM")));
      return child;
    };
    const { updater, downloads, quits, host } = await setupWin(feed, { spawn });
    await updater.check();
    expect(updater.state()).toEqual({ kind: "ready", version: "0.17.0" });

    await updater.install();
    expect(updater.state()).toEqual({
      kind: "failed",
      error: "Error: spawn EPERM",
    });
    expect(quits()).toBe(0);
    expect(readdirSync(downloads)).toEqual([]);
    await host.stop("quit");
  });

  it("stages a portable zip's top-level Linger folder as the app folder", async () => {
    const zip = new ZipFile();
    zip.addBuffer(Buffer.from("MZ-zip-linger"), "Linger/Linger.exe");
    zip.addBuffer(
      HELPER_BODY,
      "Linger/resources/computer/linger-computer-daemon.exe",
    );
    zip.end();
    const chunks: Buffer[] = [];
    for await (const chunk of zip.outputStream) chunks.push(chunk as Buffer);
    const feed = windowsRelease("0.17.0", {
      archiveBody: Buffer.concat(chunks),
    });
    // The updater unpacks for win32: System32\\tar.exe on Windows, and on
    // any other host its absence (ENOENT) selects the built-in extractor,
    // so the host's own tar never sees the zip.
    const { updater, programs, host } = await setupWin(feed, {
      extract: undefined,
    });

    await updater.check();
    expect(updater.state()).toEqual({ kind: "ready", version: "0.17.0" });
    const staged = path.join(programs, ".Linger-update-0.17.0");
    expect(readdirSync(staged)).toEqual(["Linger"]);
    expect(
      readFileSync(path.join(staged, "Linger", "Linger.exe"), "utf8"),
    ).toBe("MZ-zip-linger");
    await host.stop("quit");
  });

  it.skipIf(process.platform !== "win32")(
    "extracts a real Windows portable zip using native System32\\tar.exe",
    async () => {
      const sourceRoot = tempDirectory();
      const zipStage = path.join(sourceRoot, "Linger");
      mkdirSync(path.join(zipStage, "resources", "computer"), {
        recursive: true,
      });
      writeFileSync(path.join(zipStage, "Linger.exe"), "MZ-real-zip-linger");
      writeFileSync(
        path.join(
          zipStage,
          "resources",
          "computer",
          "linger-computer-daemon.exe",
        ),
        HELPER_BODY,
      );
      const zipFile = path.join(sourceRoot, "portable.zip");
      const systemRoot =
        process.env.SystemRoot?.trim() ||
        process.env.windir?.trim() ||
        "C:\\Windows";
      execFileSync(
        path.win32.join(systemRoot, "System32", "tar.exe"),
        ["-a", "-cf", zipFile, "-C", sourceRoot, "Linger"],
        { windowsHide: true },
      );
      const zipBytes = readFileSync(zipFile);

      const feed = windowsRelease("0.17.0", { archiveBody: zipBytes });
      const { calls, spawn } = recorder();
      const { updater, programs, downloads, quits, host } = await setupWin(
        feed,
        {
          extract: undefined,
          spawn,
        },
      );

      await updater.check();
      expect(updater.state()).toEqual({ kind: "ready", version: "0.17.0" });
      const stagedExe = path.join(
        programs,
        ".Linger-update-0.17.0",
        "Linger",
        "Linger.exe",
      );
      expect(existsSync(stagedExe)).toBe(true);
      expect(readFileSync(stagedExe, "utf8")).toBe("MZ-real-zip-linger");
      expect(readdirSync(downloads)).toEqual([]);

      await updater.install();
      expect(quits()).toBe(1);
      expect(calls).toHaveLength(1);
      await host.stop("update");

      // A non-ASCII download folder skips tar.exe for the built-in extractor.
      const nonAsciiDownloads = path.join(
        tempDirectory(),
        "caf\u00e9-downloads",
      );
      const nonAsciiRun = await setupWin(
        windowsRelease("0.17.0", { archiveBody: zipBytes }),
        {
          downloadDirectory: nonAsciiDownloads,
          extract: undefined,
          spawn,
        },
      );
      await nonAsciiRun.updater.check();
      expect(nonAsciiRun.updater.state()).toEqual({
        kind: "ready",
        version: "0.17.0",
      });
      expect(
        readFileSync(
          path.join(
            nonAsciiRun.programs,
            ".Linger-update-0.17.0",
            "Linger",
            "Linger.exe",
          ),
          "utf8",
        ),
      ).toBe("MZ-real-zip-linger");
      await nonAsciiRun.host.stop("quit");
    },
  );
});

describe("UpdaterModule for a download", () => {
  it("links a newer release without downloading it", async () => {
    const feed = release("0.17.0", {
      target: "linux-x64",
      file: "Linger-0.17.0-linux-x64.tar.gz",
    });
    const { updater, opened, announced, downloads } = await setup(feed, {
      platform: "linux",
      arch: "x64",
      install: { kind: "download" },
    });
    await updater.check();
    const available = {
      kind: "available",
      version: "0.17.0",
      url: `${RELEASES}/tag/desktop-v0.17.0`,
    };
    expect(updater.state()).toEqual(available);
    expect(feed.requested).toHaveLength(2);
    expect(() => readdirSync(downloads)).toThrow();

    await updater.check();
    expect(announced).toEqual([available]);
    await updater.install();
    expect(opened).toEqual([available.url]);
    expect(updater.state()).toEqual(available);
  });

  it("stays idle when the release has nothing for this platform", async () => {
    const feed = release("0.17.0");
    const { updater } = await setup(feed, {
      platform: "linux",
      arch: "x64",
      install: { kind: "download" },
    });
    await updater.check();
    expect(updater.state()).toEqual({ kind: "idle" });
  });
});

describe("UpdaterModule deferred startup cleanup", () => {
  const flushIo = async (): Promise<void> => {
    for (let i = 0; i < 6; i++)
      await new Promise<void>((resolve) => setImmediate(resolve));
    await new Promise<void>((resolve) => realSetTimeout(resolve, 10));
  };

  const waitForIo = async (condition: () => boolean): Promise<void> => {
    const deadline = Date.now() + 5_000;
    while (!condition()) {
      if (Date.now() > deadline) {
        throw new Error("Timed out waiting for deferred cleanup");
      }
      await new Promise<void>((resolve) => realSetTimeout(resolve, 10));
    }
  };

  const seedLeftovers = (applications: string, downloads: string) => {
    const oldBundle = path.join(applications, ".Linger-old-12345");
    const staleStage = path.join(applications, ".Linger-update-0.16.0");
    mkdirSync(oldBundle, { recursive: true });
    writeFileSync(path.join(oldBundle, "marker"), "old");
    mkdirSync(staleStage, { recursive: true });
    writeFileSync(path.join(staleStage, "marker"), "stale");
    mkdirSync(downloads, { recursive: true });
    writeFileSync(path.join(downloads, "Linger-0.16.0-stale.tar.gz"), "stale");
  };

  const createDeferred = (
    feed: ReturnType<typeof release>,
    options: Partial<UpdaterOptions> = {},
  ) => {
    const root = tempDirectory();
    const applications = path.join(root, "Applications");
    const bundle = path.join(applications, "Linger.app");
    mkdirSync(bundle, { recursive: true });
    writeFileSync(path.join(bundle, "version"), "0.16.7");
    const downloads = path.join(root, "updates");
    let restarts = 0;
    let quits = 0;
    const runtime = {
      ...stubModule("ComputerDaemon"),
      running: () => 0,
    } as unknown as ComputerDaemonModule;
    const updater = new UpdaterModule({
      version: "0.16.7",
      platform: "darwin",
      arch: "arm64",
      install: { kind: "app-bundle", appBundle: bundle },
      downloadDirectory: downloads,
      logDirectory: path.join(tempDirectory(), "logs"),
      restart: async () => {
        restarts += 1;
      },
      quit: async () => {
        quits += 1;
      },
      openExternal: async () => {},
      fetch: feed.fetch,
      publicKey: feed.publicKey,
      checkDelayMs: 60 * 60_000,
      extract: async (archive, directory) => {
        const app = path.join(directory, "Linger.app");
        mkdirSync(app);
        writeFileSync(path.join(app, "version"), readFileSync(archive));
      },
      ...options,
    });
    const host = testHost([stubModule("Config"), runtime, updater]);
    return {
      host,
      updater,
      bundle,
      applications,
      downloads,
      restarts: () => restarts,
      quits: () => quits,
    };
  };

  it("defers startup cleanup until the default 60s fallback when no local-server.busy event arrives", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const feed = release("0.16.7");
      const { host, applications, downloads } = createDeferred(feed);
      seedLeftovers(applications, downloads);

      await host.start();
      await flushIo();
      expect(readdirSync(applications).sort()).toEqual([
        ".Linger-old-12345",
        ".Linger-update-0.16.0",
        "Linger.app",
      ]);
      expect(readdirSync(downloads)).toEqual(["Linger-0.16.0-stale.tar.gz"]);

      await vi.advanceTimersByTimeAsync(59_999);
      await flushIo();
      expect(readdirSync(applications).sort()).toEqual([
        ".Linger-old-12345",
        ".Linger-update-0.16.0",
        "Linger.app",
      ]);
      expect(readdirSync(downloads)).toEqual(["Linger-0.16.0-stale.tar.gz"]);

      await vi.advanceTimersByTimeAsync(1);
      await waitForIo(
        () =>
          readdirSync(applications).length === 1 &&
          readdirSync(downloads).length === 0,
      );
      expect(readdirSync(applications)).toEqual(["Linger.app"]);
      expect(readdirSync(downloads)).toEqual([]);
      await host.stop("quit");
    } finally {
      vi.useRealTimers();
    }
  });

  it("pauses cleanup while local-server.busy is true and runs after the 5s post-busy settle delay", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const feed = release("0.16.7");
      const { host, applications, downloads } = createDeferred(feed);
      seedLeftovers(applications, downloads);

      await host.start();
      host.ctx.bus.emit("local-server.busy", true);

      // Even well past the 60s fallback, cleanup stays paused while busy.
      await vi.advanceTimersByTimeAsync(120_000);
      await flushIo();
      expect(readdirSync(applications).sort()).toEqual([
        ".Linger-old-12345",
        ".Linger-update-0.16.0",
        "Linger.app",
      ]);
      expect(readdirSync(downloads)).toEqual(["Linger-0.16.0-stale.tar.gz"]);

      // Transition to idle arms the 5s settle timer; another busy(true) pauses it again.
      host.ctx.bus.emit("local-server.busy", false);
      await vi.advanceTimersByTimeAsync(4_999);
      await flushIo();
      expect(readdirSync(applications)).toHaveLength(3);

      host.ctx.bus.emit("local-server.busy", true);
      await vi.advanceTimersByTimeAsync(10_000);
      await flushIo();
      expect(readdirSync(applications)).toHaveLength(3);

      host.ctx.bus.emit("local-server.busy", false);
      await vi.advanceTimersByTimeAsync(5_000);
      await waitForIo(
        () =>
          readdirSync(applications).length === 1 &&
          readdirSync(downloads).length === 0,
      );
      expect(readdirSync(applications)).toEqual(["Linger.app"]);
      expect(readdirSync(downloads)).toEqual([]);
      await host.stop("quit");
    } finally {
      vi.useRealTimers();
    }
  });

  it("handles local-server.busy(false) without a preceding true and caps settle delay at cleanupDelayMs", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const feed = release("0.16.7");
      const { host, applications, downloads } = createDeferred(feed);
      seedLeftovers(applications, downloads);

      await host.start();
      await vi.advanceTimersByTimeAsync(2_000);
      host.ctx.bus.emit("local-server.busy", false);

      await vi.advanceTimersByTimeAsync(4_999);
      await flushIo();
      expect(readdirSync(applications)).toHaveLength(3);

      await vi.advanceTimersByTimeAsync(1);
      await waitForIo(
        () =>
          readdirSync(applications).length === 1 &&
          readdirSync(downloads).length === 0,
      );
      expect(readdirSync(applications)).toEqual(["Linger.app"]);
      await host.stop("quit");

      // When cleanupDelayMs < 5_000, the post-busy settle delay is capped at cleanupDelayMs.
      const short = createDeferred(feed, { cleanupDelayMs: 1_000 });
      seedLeftovers(short.applications, short.downloads);
      await short.host.start();
      short.host.ctx.bus.emit("local-server.busy", true);
      await vi.advanceTimersByTimeAsync(5_000);
      short.host.ctx.bus.emit("local-server.busy", false);
      await vi.advanceTimersByTimeAsync(999);
      await flushIo();
      expect(readdirSync(short.applications)).toHaveLength(3);
      await vi.advanceTimersByTimeAsync(1);
      await waitForIo(() => readdirSync(short.applications).length === 1);
      expect(readdirSync(short.applications)).toEqual(["Linger.app"]);
      await short.host.stop("quit");
    } finally {
      vi.useRealTimers();
    }
  });

  it("cancels pending cleanup and unsubscribes local-server.busy on stop()", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const feed = release("0.16.7");
      const { host, applications, downloads } = createDeferred(feed);
      seedLeftovers(applications, downloads);

      await host.start();
      await host.stop("quit");
      host.ctx.bus.emit("local-server.busy", false);
      await vi.advanceTimersByTimeAsync(120_000);
      await flushIo();
      expect(readdirSync(applications).sort()).toEqual([
        ".Linger-old-12345",
        ".Linger-update-0.16.0",
        "Linger.app",
      ]);
      expect(readdirSync(downloads)).toEqual(["Linger-0.16.0-stale.tar.gz"]);

      // Even with cleanupDelayMs: 0, synchronous stop() cancels before cleanup runs.
      const zero = createDeferred(feed, { cleanupDelayMs: 0 });
      seedLeftovers(zero.applications, zero.downloads);
      await zero.host.start();
      await zero.host.stop("quit");
      await vi.advanceTimersByTimeAsync(1_000);
      await flushIo();
      expect(readdirSync(zero.applications)).toHaveLength(3);
      expect(readdirSync(zero.downloads)).toEqual([
        "Linger-0.16.0-stale.tar.gz",
      ]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("flushes cleanup before downloading in check() and preserves newly staged macOS and Windows updates", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      // macOS app-bundle path
      const macFeed = release("0.17.0");
      let macCleanedBeforeDownload = false;
      const mac = createDeferred(macFeed, {
        fetch: (async (url: URL) => {
          if (url.pathname.endsWith(".tar.gz")) {
            macCleanedBeforeDownload =
              readdirSync(mac.applications).length === 1 &&
              readdirSync(mac.downloads).length === 0;
          }
          return macFeed.fetch(url);
        }) as unknown as typeof globalThis.fetch,
      });
      seedLeftovers(mac.applications, mac.downloads);

      await mac.host.start();
      await mac.updater.check();
      expect(macCleanedBeforeDownload).toBe(true);
      expect(mac.updater.state()).toEqual({ kind: "ready", version: "0.17.0" });
      expect(readdirSync(mac.applications)).toEqual(["Linger.app"]);
      expect(readdirSync(mac.downloads)).toEqual([".Linger-update-0.17.0"]);

      // Neither local-server.busy(false) nor fallback timer deletes the active staged bundle.
      mac.host.ctx.bus.emit("local-server.busy", false);
      await vi.advanceTimersByTimeAsync(120_000);
      await flushIo();
      expect(readdirSync(mac.applications)).toEqual(["Linger.app"]);
      expect(readdirSync(mac.downloads)).toEqual([".Linger-update-0.17.0"]);
      await mac.updater.install();
      expect(mac.restarts()).toBe(1);
      expect(readdirSync(mac.applications)).toEqual(["Linger.app"]);
      expect(readdirSync(mac.downloads)).toEqual([
        expect.stringMatching(/^\.Linger-old-/),
      ]);
      await mac.host.stop("quit");

      // Windows setup path
      const setupExe = "Linger-0.17.0-windows-x64-setup.exe";
      const winFeed = release("0.17.0", {
        target: "win32-x64",
        file: setupExe,
      });
      const spawned: string[] = [];
      const spawn: SpawnSetup = (file) => {
        spawned.push(file);
        const child = Object.assign(new EventEmitter(), { unref: () => {} });
        queueMicrotask(() => child.emit("spawn"));
        return child;
      };
      let winCleanedBeforeDownload = false;
      const win = createDeferred(winFeed, {
        platform: "win32",
        arch: "x64",
        install: { kind: "windows-setup" },
        spawn,
        fetch: (async (url: URL) => {
          if (url.pathname.endsWith(".exe")) {
            winCleanedBeforeDownload = readdirSync(win.downloads).length === 0;
          }
          return winFeed.fetch(url);
        }) as unknown as typeof globalThis.fetch,
      });
      mkdirSync(win.downloads, { recursive: true });
      writeFileSync(
        path.join(win.downloads, "Linger-0.16.0-windows-x64-setup.exe"),
        "stale setup",
      );

      await win.host.start();
      await win.updater.check();
      expect(winCleanedBeforeDownload).toBe(true);
      expect(win.updater.state()).toEqual({ kind: "ready", version: "0.17.0" });
      expect(readdirSync(win.downloads)).toEqual([setupExe]);

      win.host.ctx.bus.emit("local-server.busy", false);
      await vi.advanceTimersByTimeAsync(120_000);
      await flushIo();
      expect(readdirSync(win.downloads)).toEqual([setupExe]);
      await win.updater.install();
      expect(spawned).toEqual([path.join(win.downloads, setupExe)]);
      expect(win.quits()).toBe(1);
      await win.host.stop("quit");
    } finally {
      vi.useRealTimers();
    }
  });

  it("coalesces a concurrent check() onto an in-flight timer cleanup before downloading", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const { rm: realRm } =
      await vi.importActual<typeof import("node:fs/promises")>(
        "node:fs/promises",
      );
    let releaseCleanup: (() => void) | undefined;
    let staleRmCalls = 0;
    let rmSpy: ReturnType<typeof vi.spyOn> | undefined;
    try {
      const setupExe = "Linger-0.17.0-windows-x64-setup.exe";
      const winFeed = release("0.17.0", {
        target: "win32-x64",
        file: setupExe,
      });
      const spawned: string[] = [];
      const spawn: SpawnSetup = (file) => {
        spawned.push(file);
        const child = Object.assign(new EventEmitter(), { unref: () => {} });
        queueMicrotask(() => child.emit("spawn"));
        return child;
      };
      let downloadStarted = false;
      let cleanedBeforeDownload = false;
      const win = createDeferred(winFeed, {
        platform: "win32",
        arch: "x64",
        install: { kind: "windows-setup" },
        spawn,
        fetch: (async (url: URL) => {
          if (url.pathname.endsWith(".exe")) {
            downloadStarted = true;
            cleanedBeforeDownload = readdirSync(win.downloads).length === 0;
          }
          return winFeed.fetch(url);
        }) as unknown as typeof globalThis.fetch,
      });
      mkdirSync(win.downloads, { recursive: true });
      const staleFile = path.join(
        win.downloads,
        "Linger-0.16.0-windows-x64-setup.exe",
      );
      writeFileSync(staleFile, "stale setup");

      rmSpy = vi
        .spyOn(fsPromises, "rm")
        .mockImplementation(async (target, options) => {
          if (String(target) === staleFile) {
            staleRmCalls += 1;
            await new Promise<void>((resolve) => {
              releaseCleanup = resolve;
            });
          }
          return realRm(target, options);
        });

      await win.host.start();
      // Fire the fallback cleanup timer and pause inside #cleanup's rm().
      await vi.advanceTimersByTimeAsync(60_000);
      await waitForIo(() => releaseCleanup !== undefined);
      expect(staleRmCalls).toBe(1);

      // Start check() while #cleanup is in flight: it must coalesce onto the
      // existing cleanup task and wait before downloading.
      const checking = win.updater.check();
      await flushIo();
      expect(win.updater.state()).toEqual({
        kind: "downloading",
        version: "0.17.0",
      });
      expect(downloadStarted).toBe(false);
      expect(staleRmCalls).toBe(1);

      releaseCleanup!();
      await checking;
      expect(downloadStarted).toBe(true);
      expect(cleanedBeforeDownload).toBe(true);
      expect(staleRmCalls).toBe(1);
      expect(win.updater.state()).toEqual({ kind: "ready", version: "0.17.0" });
      expect(readdirSync(win.downloads)).toEqual([setupExe]);

      await win.updater.install();
      expect(spawned).toEqual([path.join(win.downloads, setupExe)]);
      expect(win.quits()).toBe(1);
      await win.host.stop("quit");
    } finally {
      releaseCleanup?.();
      rmSpy?.mockRestore();
      vi.useRealTimers();
    }
  });

  it("exits check() without emitting downloading if stop() races manifest fetch", async () => {
    const feed = release("0.17.0");
    let releaseManifest: (() => void) | undefined;
    let downloadRequested = false;
    const { host, updater, applications, downloads } = createDeferred(feed, {
      fetch: (async (url: URL) => {
        if (url.pathname.endsWith("/manifest.json")) {
          await new Promise<void>((resolve) => {
            releaseManifest = resolve;
          });
        }
        if (url.pathname.endsWith(".tar.gz")) downloadRequested = true;
        return feed.fetch(url);
      }) as unknown as typeof globalThis.fetch,
    });
    seedLeftovers(applications, downloads);
    const states: string[] = [];
    host.ctx.bus.on("update.changed", (state) => states.push(state));

    await host.start();
    const checking = updater.check();
    await waitFor(() => releaseManifest !== undefined);
    expect(states).toEqual(["checking"]);

    await updater.stop();
    releaseManifest!();
    await checking;

    expect(states).toEqual(["checking"]);
    expect(updater.state()).toEqual({ kind: "checking" });
    expect(downloadRequested).toBe(false);
    expect(readdirSync(applications).sort()).toEqual([
      ".Linger-old-12345",
      ".Linger-update-0.16.0",
      "Linger.app",
    ]);
    expect(readdirSync(downloads)).toEqual(["Linger-0.16.0-stale.tar.gz"]);
  });

  it("keeps available steady during periodic background polls without transient checking or concurrent checks", async () => {
    vi.useFakeTimers();
    try {
      const feed = release("0.17.0");
      let manifestCalls = 0;
      let releaseSecondPoll: (() => void) | undefined;
      const gatedFetch = (async (url: URL) => {
        if (url.pathname.endsWith("/manifest.json")) {
          manifestCalls += 1;
          if (manifestCalls === 2) {
            await new Promise<void>((resolve) => {
              releaseSecondPoll = resolve;
            });
          }
        }
        return feed.fetch(url);
      }) as unknown as typeof globalThis.fetch;

      const root = tempDirectory();
      const updater = new UpdaterModule({
        version: "0.16.7",
        platform: "darwin",
        arch: "arm64",
        install: { kind: "download" },
        downloadDirectory: path.join(root, "updates"),
        logDirectory: path.join(tempDirectory(), "logs"),
        restart: async () => {},
        quit: async () => {},
        openExternal: async () => {},
        fetch: gatedFetch,
        publicKey: feed.publicKey,
        checkDelayMs: 1_000,
        retryDelayMs: 5_000,
        checkIntervalMs: 10_000,
      });
      const host = testHost([
        stubModule("Config"),
        stubModule("ComputerDaemon"),
        updater,
      ]);
      const transitions: string[] = [];
      host.ctx.bus.on("update.changed", (state) => transitions.push(state));
      await host.start();

      // First poll transitions idle -> checking -> available.
      await vi.advanceTimersByTimeAsync(1_000);
      expect(updater.state().kind).toBe("available");
      expect(transitions).toEqual(["checking", "available"]);

      // Second (periodic) poll keeps state on `available` and coalesces overlapping check().
      await vi.advanceTimersByTimeAsync(10_000);
      expect(manifestCalls).toBe(2);
      expect(updater.state().kind).toBe("available");
      expect(transitions).toEqual(["checking", "available"]);
      const overlapped = updater.check();
      expect(manifestCalls).toBe(2);
      releaseSecondPoll!();
      await overlapped;
      expect(transitions).toEqual(["checking", "available"]);

      // Manual check after completion still surfaces checking feedback.
      await updater.check();
      expect(transitions).toEqual([
        "checking",
        "available",
        "checking",
        "available",
      ]);
      await updater.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it("exits check() without downloading if stop() races in-flight cleanup", async () => {
    const { rm: realRm } =
      await vi.importActual<typeof import("node:fs/promises")>(
        "node:fs/promises",
      );
    let releaseCleanup: (() => void) | undefined;
    let downloadRequested = false;
    let rmSpy: ReturnType<typeof vi.spyOn> | undefined;
    try {
      const feed = release("0.17.0");
      const { host, updater, applications, downloads } = createDeferred(feed, {
        fetch: (async (url: URL) => {
          if (url.pathname.endsWith(".tar.gz")) downloadRequested = true;
          return feed.fetch(url);
        }) as unknown as typeof globalThis.fetch,
      });
      seedLeftovers(applications, downloads);
      const staleDownload = path.join(downloads, "Linger-0.16.0-stale.tar.gz");
      rmSpy = vi
        .spyOn(fsPromises, "rm")
        .mockImplementation(async (target, options) => {
          if (String(target) === staleDownload) {
            await new Promise<void>((resolve) => {
              releaseCleanup = resolve;
            });
          }
          return realRm(target, options);
        });

      await host.start();
      const checking = updater.check();
      await waitFor(() => releaseCleanup !== undefined);

      await updater.stop();
      releaseCleanup!();
      await checking;

      expect(downloadRequested).toBe(false);
      expect(updater.state()).toEqual({
        kind: "downloading",
        version: "0.17.0",
      });
    } finally {
      releaseCleanup?.();
      rmSpy?.mockRestore();
    }
  });

  it("preserves active unpacking, preparing, and ready stages in downloadDirectory when cleanup runs while sweeping legacy /Applications leftovers", async () => {
    // 1. Cleanup running concurrently with an active download/extract in downloadDirectory.
    let releaseExtract!: () => void;
    let extractArchivePath = "";
    let extractStageDir = "";
    const extractFeed = release("0.17.0");
    const activeExtract = createDeferred(extractFeed, {
      cleanupDelayMs: 0,
      extract: async (archive, directory) => {
        extractArchivePath = archive;
        extractStageDir = directory;
        const app = path.join(directory, "Linger.app");
        mkdirSync(app);
        writeFileSync(path.join(app, "version"), readFileSync(archive));
        await new Promise<void>((resolve) => {
          releaseExtract = resolve;
        });
      },
    });
    await activeExtract.host.start();
    const inFlightCheck = activeExtract.updater.check();
    await waitForIo(() => extractStageDir !== "");

    // Seed stale entries in both /Applications and downloadDirectory while extract holds archive + stage open.
    seedLeftovers(activeExtract.applications, activeExtract.downloads);
    mkdirSync(path.join(activeExtract.downloads, ".Linger-old-88888"), {
      recursive: true,
    });

    // Restarting schedules a fresh cleanup pass while the active archive and stage are still tracked.
    await activeExtract.updater.stop();
    await activeExtract.updater.start(activeExtract.host.ctx);
    await waitForIo(
      () =>
        readdirSync(activeExtract.applications).length === 1 &&
        !existsSync(
          path.join(activeExtract.downloads, "Linger-0.16.0-stale.tar.gz"),
        ) &&
        !existsSync(path.join(activeExtract.downloads, ".Linger-old-88888")),
    );
    expect(readdirSync(activeExtract.applications)).toEqual(["Linger.app"]);
    expect(existsSync(extractArchivePath)).toBe(true);
    expect(existsSync(path.join(extractStageDir, "Linger.app"))).toBe(true);
    releaseExtract();
    await inFlightCheck;
    await activeExtract.host.stop("quit");

    // 2. Cleanup timers during prepareUpdate ("downloading") and live cleanup pass while "ready" in downloadDirectory.
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      let releasePrepare!: () => void;
      let inPrepare = false;
      const readyFeed = release("0.17.0");
      const readyRun = createDeferred(readyFeed, {
        prepareUpdate: async () => {
          inPrepare = true;
          await new Promise<void>((resolve) => {
            releasePrepare = resolve;
          });
        },
      });
      seedLeftovers(readyRun.applications, readyRun.downloads);
      await readyRun.host.start();

      const checking = readyRun.updater.check();
      await waitForIo(() => inPrepare);
      expect(readyRun.updater.state()).toEqual({
        kind: "downloading",
        version: "0.17.0",
      });
      expect(readdirSync(readyRun.applications)).toEqual(["Linger.app"]);
      expect(readdirSync(readyRun.downloads)).toEqual([
        ".Linger-update-0.17.0",
      ]);

      // Fire both post-busy (5s) and fallback (60s) delays while prepareUpdate is running.
      readyRun.host.ctx.bus.emit("local-server.busy", false);
      await vi.advanceTimersByTimeAsync(65_000);
      await flushIo();
      expect(readdirSync(readyRun.downloads)).toEqual([
        ".Linger-update-0.17.0",
      ]);

      releasePrepare();
      await checking;
      expect(readyRun.updater.state()).toEqual({
        kind: "ready",
        version: "0.17.0",
      });

      // Seed fresh legacy leftovers in /Applications and stale entries in downloadDirectory,
      // then run a live post-busy cleanup pass while the 0.17.0 stage sits ready in downloadDirectory.
      seedLeftovers(readyRun.applications, readyRun.downloads);
      mkdirSync(path.join(readyRun.downloads, ".Linger-old-99999"), {
        recursive: true,
      });
      mkdirSync(path.join(readyRun.downloads, ".Linger-update-0.16.0"), {
        recursive: true,
      });
      await readyRun.updater.stop();
      await readyRun.updater.start(readyRun.host.ctx);
      readyRun.host.ctx.bus.emit("local-server.busy", false);
      await vi.advanceTimersByTimeAsync(5_000);
      await waitForIo(
        () =>
          readdirSync(readyRun.applications).length === 1 &&
          readdirSync(readyRun.downloads).length === 1,
      );
      expect(readdirSync(readyRun.applications)).toEqual(["Linger.app"]);
      expect(readdirSync(readyRun.downloads)).toEqual([
        ".Linger-update-0.17.0",
      ]);

      await readyRun.updater.install();
      expect(readyRun.restarts()).toBe(1);
      expect(readFileSync(path.join(readyRun.bundle, "version"), "utf8")).toBe(
        PACKAGE.toString(),
      );
      expect(readdirSync(readyRun.applications)).toEqual(["Linger.app"]);
      await readyRun.host.stop("update");
    } finally {
      vi.useRealTimers();
    }
  });

  it("checks and downloads updates through createProxiedFetch for login-shell and system proxies", async () => {
    const feed = release("0.17.0");
    const requestedViaProxy: string[] = [];
    const setProxy = vi.fn(async () => undefined);
    const defaultFetch = vi.fn(async () => {
      throw new Error("should not bypass login-shell proxy");
    });
    const proxiedFetch = createProxiedFetch({
      env: {},
      loginShellEnv: Promise.resolve({
        HTTPS_PROXY: "http://127.0.0.1:7890",
        NO_PROXY: "corp.example",
      }),
      defaultFetch,
      createProxySession: () => ({
        setProxy,
        fetch: async (input, init) => {
          expect(typeof input).toBe("string");
          // Electron's net.fetch / session.fetch rejects 3xx under redirect:"manual".
          if (init?.redirect === "manual")
            throw new Error("Redirect was cancelled");
          requestedViaProxy.push(String(input));
          return feed.fetch(new URL(String(input)));
        },
      }),
    });

    const { updater, host } = await setup(feed, { fetch: proxiedFetch });
    try {
      await updater.check();
      expect(updater.state()).toEqual({ kind: "ready", version: "0.17.0" });
      expect(defaultFetch).not.toHaveBeenCalled();
      expect(setProxy).toHaveBeenCalledTimes(1);
      expect(setProxy).toHaveBeenCalledWith({
        mode: "fixed_servers",
        proxyRules: "https=http://127.0.0.1:7890",
        proxyBypassRules: "corp.example,localhost,127.0.0.1,[::1],<local>",
      });
      expect(requestedViaProxy).toEqual([
        `${RELEASES}/latest/download/manifest.json`,
        `${RELEASES}/latest/download/manifest.json.sig`,
        `${RELEASES}/download/desktop-v0.17.0/Linger-0.17.0-macos-arm64.app.tar.gz`,
      ]);
    } finally {
      await host.stop("quit");
    }

    const directFeed = release("0.17.1");
    const requestedViaSystem: string[] = [];
    const createProxySession = vi.fn();
    const systemProxiedFetch = createProxiedFetch({
      env: {},
      loginShellEnv: Promise.resolve({}),
      defaultFetch: async (input, init) => {
        expect(typeof input).toBe("string");
        if (init?.redirect === "manual")
          throw new Error("Redirect was cancelled");
        requestedViaSystem.push(String(input));
        return directFeed.fetch(new URL(String(input)));
      },
      createProxySession,
    });
    const second = await setup(directFeed, { fetch: systemProxiedFetch });
    try {
      await second.updater.check();
      expect(second.updater.state()).toEqual({
        kind: "ready",
        version: "0.17.1",
      });
      expect(createProxySession).not.toHaveBeenCalled();
      expect(requestedViaSystem).toEqual([
        `${RELEASES}/latest/download/manifest.json`,
        `${RELEASES}/latest/download/manifest.json.sig`,
        `${RELEASES}/download/desktop-v0.17.1/Linger-0.17.1-macos-arm64.app.tar.gz`,
      ]);
    } finally {
      await second.host.stop("quit");
    }
  });
});

describe("UpdaterModule ready-state re-check", () => {
  const createMutableFeed = (defaultTarget = "darwin-arm64") => {
    const { privateKey, publicKey } = generateKeyPairSync("ed25519");
    const files: Record<string, Buffer> = {};
    const requested: string[] = [];
    let failMode: "none" | "network" | "no-manifest" | "bad-checksum" = "none";
    const publish = (
      version: string,
      options: {
        body?: Buffer;
        file?: string;
        target?: string;
        packages?: Record<string, { file: string; body: Buffer }>;
      } = {},
    ) => {
      const target = options.target ?? defaultTarget;
      const entries = options.packages ?? {
        [target]: {
          file:
            options.file ??
            (target.startsWith("win32")
              ? `Linger-${version}-windows-x64-setup.exe`
              : `Linger-${version}-macos-arm64.app.tar.gz`),
          body: options.body ?? Buffer.from(`payload-${version}`),
        },
      };
      const manifestPackages: Record<
        string,
        { file: string; sha256: string; size: number }
      > = {};
      for (const [key, pkg] of Object.entries(entries)) {
        manifestPackages[key] = {
          file: pkg.file,
          sha256: createHash("sha256").update(pkg.body).digest("hex"),
          size: pkg.body.length,
        };
        files[`${RELEASES}/download/desktop-v${version}/${pkg.file}`] =
          pkg.body;
      }
      const manifest = Buffer.from(
        JSON.stringify({ schema: 2, version, packages: manifestPackages }),
      );
      files[`${RELEASES}/latest/download/manifest.json`] = manifest;
      files[`${RELEASES}/latest/download/manifest.json.sig`] = Buffer.from(
        sign(null, manifest, privateKey).toString("base64"),
      );
    };
    const fetch = (async (url: URL) => {
      const href = url.toString();
      requested.push(href);
      if (failMode === "network") {
        throw new Error("network unreachable");
      }
      if (
        failMode === "no-manifest" &&
        (href.endsWith("/manifest.json") || href.endsWith("/manifest.json.sig"))
      ) {
        return new Response("missing", { status: 404 });
      }
      const content = files[href];
      if (!content) return new Response("missing", { status: 404 });
      if (failMode === "bad-checksum" && href.includes("/download/desktop-v")) {
        return new Response(new Uint8Array(Buffer.from("corrupted")));
      }
      return new Response(new Uint8Array(content));
    }) as unknown as typeof globalThis.fetch;
    return {
      fetch,
      files,
      publicKey: publicKey.export({ type: "spki", format: "pem" }).toString(),
      publish,
      requested,
      setFailMode: (next: typeof failMode) => {
        failMode = next;
      },
    };
  };

  it("re-checks from ready, skips re-download on same version, upgrades directly to a newer version, and removes the old stage", async () => {
    const feed = createMutableFeed();
    feed.publish("0.2.0");
    const prepared: string[] = [];
    const { updater, bundle, downloads, host, announced, restarts } =
      await setup(feed, {
        version: "0.1.14",
        prepareUpdate: async (stagedPath) => {
          prepared.push(path.basename(path.dirname(stagedPath)));
        },
      });
    const emitted: string[] = [];
    host.ctx.bus.on("update.changed", (kind) => emitted.push(kind));

    await updater.check();
    expect(updater.state()).toEqual({ kind: "ready", version: "0.2.0" });
    expect(readdirSync(downloads)).toEqual([".Linger-update-0.2.0"]);
    expect(announced).toEqual([{ kind: "ready", version: "0.2.0" }]);
    expect(prepared).toEqual([".Linger-update-0.2.0"]);

    // Same version re-check reads manifest only, emits no state flicker, and skips download.
    emitted.length = 0;
    const beforeSame = feed.requested.length;
    await updater.check();
    expect(feed.requested.slice(beforeSame)).toEqual([
      `${RELEASES}/latest/download/manifest.json`,
      `${RELEASES}/latest/download/manifest.json.sig`,
    ]);
    expect(emitted).toEqual([]);
    expect(updater.state()).toEqual({ kind: "ready", version: "0.2.0" });
    expect(announced).toEqual([{ kind: "ready", version: "0.2.0" }]);

    // Newer version 0.2.2 replaces 0.2.0 silently without dropping ready, then removes 0.2.0.
    feed.publish("0.2.2");
    await updater.check();
    expect(emitted).toEqual(["ready"]);
    expect(updater.state()).toEqual({ kind: "ready", version: "0.2.2" });
    expect(announced).toEqual([
      { kind: "ready", version: "0.2.0" },
      { kind: "ready", version: "0.2.2" },
    ]);
    expect(prepared).toEqual([".Linger-update-0.2.0", ".Linger-update-0.2.2"]);
    expect(readdirSync(downloads)).toEqual([".Linger-update-0.2.2"]);

    await updater.install();
    expect(restarts()).toBe(1);
    expect(readFileSync(path.join(bundle, "version"), "utf8")).toBe(
      "payload-0.2.2",
    );
    await host.stop("quit");
  });

  it("keeps the staged ready update intact on offline errors, bad checksums, 404 manifests, or older versions", async () => {
    const feed = createMutableFeed();
    feed.publish("0.2.0");
    const { updater, downloads, host } = await setup(feed, {
      version: "0.1.14",
    });

    await updater.check();
    expect(updater.state()).toEqual({ kind: "ready", version: "0.2.0" });

    feed.setFailMode("network");
    await updater.check();
    expect(updater.state()).toEqual({ kind: "ready", version: "0.2.0" });
    expect(readdirSync(downloads)).toEqual([".Linger-update-0.2.0"]);

    feed.setFailMode("no-manifest");
    await updater.check();
    expect(updater.state()).toEqual({ kind: "ready", version: "0.2.0" });
    expect(readdirSync(downloads)).toEqual([".Linger-update-0.2.0"]);

    // Older/rolled-back feed leaves the verified 0.2.0 stage untouched.
    feed.setFailMode("none");
    feed.publish("0.1.19");
    await updater.check();
    expect(updater.state()).toEqual({ kind: "ready", version: "0.2.0" });
    expect(readdirSync(downloads)).toEqual([".Linger-update-0.2.0"]);

    // Bad checksum on newer 0.2.2 keeps 0.2.0 ready and removes the corrupt download.
    feed.publish("0.2.2");
    feed.setFailMode("bad-checksum");
    await updater.check();
    expect(updater.state()).toEqual({ kind: "ready", version: "0.2.0" });
    expect(readdirSync(downloads)).toEqual([".Linger-update-0.2.0"]);

    // Subsequent clean check promotes straight to 0.2.2.
    feed.setFailMode("none");
    await updater.check();
    expect(updater.state()).toEqual({ kind: "ready", version: "0.2.2" });
    expect(readdirSync(downloads)).toEqual([".Linger-update-0.2.2"]);
    await host.stop("quit");
  });

  it("re-downloads when the staged bundle is deleted externally and coalesces concurrent ready re-checks", async () => {
    const feed = createMutableFeed();
    feed.publish("0.2.0");
    let releaseManifest: (() => void) | undefined;
    let holdManifest = false;
    const controlledFetch = (async (url: URL) => {
      if (holdManifest && url.pathname.endsWith("/manifest.json")) {
        await new Promise<void>((resolve) => {
          releaseManifest = resolve;
        });
      }
      return feed.fetch(url);
    }) as unknown as typeof globalThis.fetch;

    const { updater, downloads, host } = await setup(feed, {
      version: "0.1.14",
      fetch: controlledFetch,
    });
    await updater.check();
    expect(updater.state()).toEqual({ kind: "ready", version: "0.2.0" });

    // Coalesce concurrent re-checks while state stays ready.
    holdManifest = true;
    const before = feed.requested.length;
    const first = updater.check();
    const second = updater.check();
    expect(second).toBe(first);
    await waitFor(() => releaseManifest !== undefined);
    holdManifest = false;
    releaseManifest!();
    await Promise.all([first, second]);
    expect(
      feed.requested.slice(before).filter((u) => u.endsWith("/manifest.json"))
        .length,
    ).toBe(1);

    // Deleting the staged folder externally drops out of ready immediately and re-stages it.
    const recoveryStates: string[] = [];
    const offRecovery = host.ctx.bus.on("update.changed", (kind) =>
      recoveryStates.push(kind),
    );
    rmSync(path.join(downloads, ".Linger-update-0.2.0"), {
      recursive: true,
      force: true,
    });
    await updater.check();
    offRecovery();
    expect(recoveryStates).toEqual(["checking", "downloading", "ready"]);
    expect(updater.state()).toEqual({ kind: "ready", version: "0.2.0" });
    expect(readdirSync(downloads)).toEqual([".Linger-update-0.2.0"]);
    await host.stop("quit");
  });

  it("lets install() apply the prior ready version if clicked mid-prepareUpdate of a newer version and discards the superseded stage", async () => {
    const feed = createMutableFeed();
    feed.publish("0.2.0");
    let releaseSecondPrepare!: () => void;
    let secondPrepareSignal: AbortSignal | undefined;
    let prepareCount = 0;
    const { updater, bundle, downloads, host, announced, restarts } =
      await setup(feed, {
        version: "0.1.14",
        prepareUpdate: async (_stagedPath, signal) => {
          prepareCount += 1;
          if (prepareCount === 2) {
            secondPrepareSignal = signal;
            await new Promise<void>((resolve) => {
              releaseSecondPrepare = resolve;
            });
          }
        },
      });
    await updater.check();
    expect(updater.state()).toEqual({ kind: "ready", version: "0.2.0" });

    feed.publish("0.2.2");
    const upgradeCheck = updater.check();
    await waitFor(() => secondPrepareSignal !== undefined);

    // User clicks Restart to Update while 0.2.2 is still preparing.
    await updater.install();
    expect(secondPrepareSignal!.aborted).toBe(true);
    expect(restarts()).toBe(1);
    expect(readFileSync(path.join(bundle, "version"), "utf8")).toBe(
      "payload-0.2.0",
    );

    releaseSecondPrepare();
    await upgradeCheck;
    expect(updater.state()).toEqual({ kind: "installing", version: "0.2.0" });
    expect(announced).toEqual([{ kind: "ready", version: "0.2.0" }]);
    expect(existsSync(path.join(downloads, ".Linger-update-0.2.2"))).toBe(
      false,
    );
    await host.stop("quit");
  });

  it("replaces and cleans up older Windows archive and colliding setup.exe stages", async () => {
    // 1. windows-archive mode beside installDir.
    const archFeed = createMutableFeed("win32-x64-archive");
    archFeed.publish("0.2.0", { file: "Linger-0.2.0-windows-x64.zip" });
    const winRoot = tempDirectory();
    const installDir = path.join(winRoot, "Linger");
    mkdirSync(installDir, { recursive: true });
    const winDownloads = path.join(winRoot, "updates");
    const archRun = await setup(archFeed, {
      version: "0.1.14",
      platform: "win32",
      arch: "x64",
      install: { kind: "windows-setup", installDir },
      downloadDirectory: winDownloads,
      extract: async (archive, directory) => {
        const compDir = path.join(directory, "resources", "computer");
        mkdirSync(compDir, { recursive: true });
        writeFileSync(
          path.join(directory, "Linger.exe"),
          readFileSync(archive),
        );
        writeFileSync(
          path.join(compDir, "linger-computer-daemon.exe"),
          "helper",
        );
      },
    });
    await archRun.updater.check();
    expect(archRun.updater.state()).toEqual({
      kind: "ready",
      version: "0.2.0",
    });
    expect(existsSync(path.join(winRoot, ".Linger-update-0.2.0"))).toBe(true);

    archFeed.publish("0.2.2", { file: "Linger-0.2.2-windows-x64.zip" });
    await archRun.updater.check();
    expect(archRun.updater.state()).toEqual({
      kind: "ready",
      version: "0.2.2",
    });
    expect(existsSync(path.join(winRoot, ".Linger-update-0.2.0"))).toBe(false);
    expect(existsSync(path.join(winRoot, ".Linger-update-0.2.2"))).toBe(true);
    await archRun.host.stop("quit");

    // 2. windows-setup fallback with unversioned colliding filename.
    const setupFeed = createMutableFeed("win32-x64");
    setupFeed.publish("0.2.0", { file: "Linger-setup.exe" });
    const spawned: string[] = [];
    const spawnMock: SpawnSetup = (file) => {
      spawned.push(file);
      const child = new EventEmitter() as EventEmitter & { unref: () => void };
      child.unref = () => undefined;
      queueMicrotask(() => child.emit("spawn"));
      return child;
    };
    const setupRun = await setup(setupFeed, {
      version: "0.1.14",
      platform: "win32",
      arch: "x64",
      install: { kind: "windows-setup" },
      spawn: spawnMock,
    });
    await setupRun.updater.check();
    expect(readdirSync(setupRun.downloads)).toEqual(["Linger-setup.exe"]);

    setupFeed.publish("0.2.2", { file: "Linger-setup.exe" });
    await setupRun.updater.check();
    expect(setupRun.updater.state()).toEqual({
      kind: "ready",
      version: "0.2.2",
    });
    expect(readdirSync(setupRun.downloads)).toEqual(["0.2.2-Linger-setup.exe"]);
    await setupRun.updater.install();
    expect(spawned).toEqual([
      path.join(setupRun.downloads, "0.2.2-Linger-setup.exe"),
    ]);
    await setupRun.host.stop("quit");
  });

  it("advances staged version automatically on the periodic check timer and retries on backoff after ready-state errors", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const feed = createMutableFeed();
      feed.publish("0.2.0");
      const { updater, host } = await setup(feed, {
        version: "0.1.14",
        checkDelayMs: 1000,
        checkIntervalMs: 60_000,
        retryDelayMs: 5_000,
      });

      const waitRealIo = async (predicate: () => boolean): Promise<void> => {
        for (let i = 0; i < 100; i++) {
          if (predicate()) return;
          await new Promise<void>((resolve) => realSetTimeout(resolve, 10));
        }
        throw new Error("Timed out waiting for async update I/O");
      };

      await vi.advanceTimersByTimeAsync(1000);
      await waitRealIo(
        () =>
          updater.state().kind === "ready" &&
          (updater.state() as { version?: string }).version === "0.2.0",
      );
      expect(updater.state()).toEqual({ kind: "ready", version: "0.2.0" });

      // Next periodic check hits a transient network error -> keeps 0.2.0 ready and schedules 5s retry.
      const beforeFail = feed.requested.length;
      feed.publish("0.2.2");
      feed.setFailMode("network");
      await vi.advanceTimersByTimeAsync(60_000);
      await waitRealIo(() => feed.requested.length > beforeFail);
      expect(updater.state()).toEqual({ kind: "ready", version: "0.2.0" });

      // Recovers after retryDelayMs (5s), well before the 60s normal interval.
      feed.setFailMode("none");
      await vi.advanceTimersByTimeAsync(5_000);
      await waitRealIo(
        () =>
          updater.state().kind === "ready" &&
          (updater.state() as { version?: string }).version === "0.2.2",
      );
      expect(updater.state()).toEqual({ kind: "ready", version: "0.2.2" });
      await host.stop("quit");
    } finally {
      vi.useRealTimers();
    }
  });

  it("emits monotonic live byte progress on update.progress without spamming update.changed and clears progress when ready", async () => {
    const payload = Buffer.from("0123456789abcdefghijklmnopqrstuvwxyz");
    const { privateKey, publicKey } = generateKeyPairSync("ed25519");
    const file = "Linger-0.17.0-macos-arm64.app.tar.gz";
    const manifest = Buffer.from(
      JSON.stringify({
        schema: 2,
        version: "0.17.0",
        packages: {
          "darwin-arm64": {
            file,
            sha256: createHash("sha256").update(payload).digest("hex"),
            size: payload.length,
          },
        },
      }),
    );
    const sig = Buffer.from(
      sign(null, manifest, privateKey).toString("base64"),
    );
    const chunkedFetch = async (url: URL) => {
      if (url.pathname.endsWith("/manifest.json")) {
        return new Response(new Uint8Array(manifest));
      }
      if (url.pathname.endsWith("/manifest.json.sig")) {
        return new Response(new Uint8Array(sig));
      }
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new Uint8Array(payload.subarray(0, 9)));
          controller.enqueue(new Uint8Array(payload.subarray(9, 18)));
          controller.enqueue(new Uint8Array(payload.subarray(18, 27)));
          controller.enqueue(new Uint8Array(payload.subarray(27)));
          controller.close();
        },
      });
      return new Response(stream, { status: 200 });
    };

    let progressDuringPrepare: ReturnType<UpdaterModule["downloadProgress"]>;
    const { updater, host } = await setup(
      {
        fetch: chunkedFetch as unknown as typeof globalThis.fetch,
        files: {},
        requested: [],
        publicKey: publicKey.export({ type: "spki", format: "pem" }).toString(),
      },
      {
        prepareUpdate: async () => {
          progressDuringPrepare = updater.downloadProgress();
        },
      },
    );
    const transitions: string[] = [];
    const observedProgress: number[] = [];
    host.ctx.bus.on("update.changed", (kind) => transitions.push(kind));
    host.ctx.bus.on("update.progress", () => {
      const p = updater.downloadProgress();
      if (p) observedProgress.push(p.bytesDownloaded);
    });

    await updater.check();

    expect(transitions).toEqual(["checking", "downloading", "ready"]);
    expect(observedProgress[0]).toBe(0);
    expect(observedProgress.at(-1)).toBe(payload.length);
    for (let i = 1; i < observedProgress.length; i++) {
      expect(observedProgress[i]).toBeGreaterThanOrEqual(
        observedProgress[i - 1]!,
      );
    }
    expect(progressDuringPrepare).toEqual({
      version: "0.17.0",
      bytesDownloaded: payload.length,
      bytesTotal: payload.length,
    });
    expect(updater.downloadProgress()).toBeUndefined();
    expect(updater.state()).toEqual({ kind: "ready", version: "0.17.0" });
    await host.stop("quit");
  });

  it("resumes interrupted downloads via HTTP 206 Range + strong If-Range across transient drops and manual Retry", async () => {
    const payload = Buffer.from(
      "Linger-Canary-resumable-archive-payload-0123456789ABCDEF",
    );
    const { privateKey, publicKey } = generateKeyPairSync("ed25519");
    const file = "Linger-0.17.0-macos-arm64.app.tar.gz";
    const sha256 = createHash("sha256").update(payload).digest("hex");
    const manifest = Buffer.from(
      JSON.stringify({
        schema: 2,
        version: "0.17.0",
        packages: {
          "darwin-arm64": { file, sha256, size: payload.length },
        },
      }),
    );
    const sig = Buffer.from(
      sign(null, manifest, privateKey).toString("base64"),
    );

    const rangeHeaders: Array<{ range?: string; ifRange?: string }> = [];
    let packageCalls = 0;
    let activeDropSocket: AddressInfo | import("node:net").Socket | null = null;
    let dropAtBytes = 0;
    const server = http.createServer((req, res) => {
      if (req.url?.endsWith("/manifest.json")) {
        res.writeHead(200);
        res.end(manifest);
        return;
      }
      if (req.url?.endsWith("/manifest.json.sig")) {
        res.writeHead(200);
        res.end(sig);
        return;
      }
      packageCalls += 1;
      const range = req.headers.range;
      const ifRange = req.headers["if-range"];
      rangeHeaders.push({
        range,
        ifRange: Array.isArray(ifRange) ? ifRange[0] : ifRange,
      });
      const match = /^bytes=(\d+)-$/.exec(range ?? "");
      const start = match ? Number(match[1]) : 0;
      const slice = payload.subarray(start);
      if (start > 0) {
        res.writeHead(206, {
          "content-length": slice.length,
          "content-range": `bytes ${start}-${payload.length - 1}/${payload.length}`,
          etag: '"strong-etag-1"',
          connection: "close",
        });
      } else {
        res.writeHead(200, {
          "content-length": payload.length,
          etag: '"strong-etag-1"',
          connection: "close",
        });
      }
      // Drop first 3 attempts deterministically once the 12-byte chunk is flushed
      // so check #1 (max 2 attempts) fails at 24 bytes and check #2 (manual Retry)
      // drops once at 36 bytes before finishing cleanly on its in-flight retry.
      if (packageCalls <= 3) {
        dropAtBytes = start + 12;
        activeDropSocket = res.socket;
        res.write(slice.subarray(0, 12));
      } else {
        res.end(slice);
      }
    });
    await new Promise<void>((resolve) =>
      server.listen(0, "127.0.0.1", resolve),
    );
    const { port } = server.address() as AddressInfo;
    vi.mocked(updateFetch).mockImplementation((url, init) =>
      realUpdateFetch(new URL(url.pathname, `http://127.0.0.1:${port}`), init),
    );
    try {
      const { updater, downloads, bundle, host } = await setup(
        {
          fetch: undefined as unknown as typeof globalThis.fetch,
          files: {},
          requested: [],
          publicKey: publicKey
            .export({ type: "spki", format: "pem" })
            .toString(),
        },
        {
          fetch: undefined,
          downloadMaxAttempts: 2,
          downloadRetryDelayMs: 0,
        },
      );
      host.ctx.bus.on("update.progress", () => {
        if (
          activeDropSocket &&
          "destroy" in activeDropSocket &&
          (updater.downloadProgress()?.bytesDownloaded ?? 0) >= dropAtBytes
        ) {
          const sock = activeDropSocket;
          activeDropSocket = null;
          sock.destroy();
        }
      });

      // First check exhausts 2 attempts (0->12, 12->24) and retains only the .part file.
      await updater.check();
      expect(updater.state().kind).toBe("failed");
      const partName = `${file}.${sha256.slice(0, 16)}.part`;
      expect(readdirSync(downloads)).toEqual([partName]);
      expect(lstatSync(path.join(downloads, partName)).size).toBe(24);

      // Manual Retry (second check) resumes from byte 24, survives one more drop at 36, and finishes.
      await updater.check();
      expect(updater.state()).toEqual({ kind: "ready", version: "0.17.0" });
      expect(readdirSync(downloads)).toEqual([".Linger-update-0.17.0"]);
      expect(rangeHeaders).toEqual([
        { range: undefined, ifRange: undefined },
        { range: "bytes=12-", ifRange: '"strong-etag-1"' },
        { range: "bytes=24-", ifRange: undefined },
        { range: "bytes=36-", ifRange: '"strong-etag-1"' },
      ]);

      await updater.install();
      expect(readFileSync(path.join(bundle, "version"))).toEqual(payload);
      await host.stop("quit");
    } finally {
      vi.mocked(updateFetch).mockReset();
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it("falls back to a clean full download on HTTP 416, invalid Content-Range, weak ETag, or corrupted .part prefix", async () => {
    const payload = Buffer.from("verified-full-shell-archive-bytes");
    const sha256 = createHash("sha256").update(payload).digest("hex");
    const file = "Linger-0.17.0-macos-arm64.app.tar.gz";
    const partName = `${file}.${sha256.slice(0, 16)}.part`;

    for (const scenario of [
      "416",
      "bad-content-range",
      "corrupt-part",
    ] as const) {
      const { privateKey, publicKey } = generateKeyPairSync("ed25519");
      const manifest = Buffer.from(
        JSON.stringify({
          schema: 2,
          version: "0.17.0",
          packages: {
            "darwin-arm64": { file, sha256, size: payload.length },
          },
        }),
      );
      const sig = Buffer.from(
        sign(null, manifest, privateKey).toString("base64"),
      );
      const seenIfRanges: Array<string | undefined> = [];
      const customFetch = async (url: URL, init?: RequestInit) => {
        if (url.pathname.endsWith("/manifest.json")) {
          return new Response(new Uint8Array(manifest));
        }
        if (url.pathname.endsWith("/manifest.json.sig")) {
          return new Response(new Uint8Array(sig));
        }
        const headers = new Headers(init?.headers);
        seenIfRanges.push(headers.get("if-range") ?? undefined);
        const range = headers.get("range");
        if (range) {
          if (scenario === "416") {
            return new Response(null, { status: 416 });
          }
          if (scenario === "bad-content-range") {
            return new Response(new Uint8Array(payload.subarray(0, 5)), {
              status: 206,
              headers: {
                "content-range": `bytes 0-4/${payload.length}`,
                etag: 'W/"weak-etag"',
              },
            });
          }
          const start = Number(/^bytes=(\d+)-$/.exec(range)![1]);
          return new Response(new Uint8Array(payload.subarray(start)), {
            status: 206,
            headers: {
              "content-range": `bytes ${start}-${payload.length - 1}/${payload.length}`,
              etag: 'W/"weak-etag"',
            },
          });
        }
        return new Response(new Uint8Array(payload), {
          status: 200,
          headers: { etag: 'W/"weak-etag"' },
        });
      };

      const run = await setup(
        {
          fetch: customFetch as unknown as typeof globalThis.fetch,
          files: {},
          requested: [],
          publicKey: publicKey
            .export({ type: "spki", format: "pem" })
            .toString(),
        },
        { fetch: customFetch },
      );
      mkdirSync(run.downloads, { recursive: true });
      writeFileSync(
        path.join(run.downloads, partName),
        scenario === "corrupt-part"
          ? Buffer.from("CORRUPTED")
          : payload.subarray(0, 9),
      );

      await run.updater.check();
      expect(run.updater.state()).toEqual({ kind: "ready", version: "0.17.0" });
      expect(readdirSync(run.downloads)).toEqual([".Linger-update-0.17.0"]);
      expect(seenIfRanges.every((v) => v === undefined)).toBe(true);
      await run.updater.install();
      expect(readFileSync(path.join(run.bundle, "version"))).toEqual(payload);
      await run.host.stop("quit");
    }
  });

  it("handles capped 206 sub-ranges, premature clean EOF truncation, non-retryable 403 .part retention, stop() abort, and Windows rename lock retries", async () => {
    const payload = Buffer.from("0123456789abcdefghijABCDEFGHIJ");
    const sha256 = createHash("sha256").update(payload).digest("hex");
    const file = "Linger-0.17.0-macos-arm64.app.tar.gz";
    const partName = `${file}.${sha256.slice(0, 16)}.part`;
    const { privateKey, publicKey } = generateKeyPairSync("ed25519");
    const winFile = "Linger-0.17.0-windows-x64-setup.exe";
    const manifest = Buffer.from(
      JSON.stringify({
        schema: 2,
        version: "0.17.0",
        packages: {
          "darwin-arm64": { file, sha256, size: payload.length },
          "win32-x64": { file: winFile, sha256, size: payload.length },
        },
      }),
    );
    const sig = Buffer.from(
      sign(null, manifest, privateKey).toString("base64"),
    );

    // 1. Clean premature EOF (0..9) -> non-retryable 403 keeps .part -> capped 206 sub-ranges (10..19, 20..29).
    let phase: "truncate" | "403" | "capped-206" = "truncate";
    const seenRanges: Array<string | null> = [];
    const customFetch = async (url: URL, init?: RequestInit) => {
      if (url.pathname.endsWith("/manifest.json")) {
        return new Response(new Uint8Array(manifest));
      }
      if (url.pathname.endsWith("/manifest.json.sig")) {
        return new Response(new Uint8Array(sig));
      }
      const headers = new Headers(init?.headers);
      const range = headers.get("range");
      seenRanges.push(range);
      if (phase === "truncate") {
        // Stream ends cleanly at 10/30 bytes without Content-Length.
        return new Response(new Uint8Array(payload.subarray(0, 10)), {
          status: 200,
        });
      }
      if (phase === "403") {
        return new Response(null, { status: 403 });
      }
      const start = Number(/^bytes=(\d+)-$/.exec(range ?? "")![1]);
      const end = Math.min(start + 9, payload.length - 1);
      return new Response(new Uint8Array(payload.subarray(start, end + 1)), {
        status: 206,
        headers: {
          "content-range": `bytes ${start}-${end}/${payload.length}`,
          etag: '"subrange-etag"',
        },
      });
    };

    const run1 = await setup(
      {
        fetch: customFetch as unknown as typeof globalThis.fetch,
        files: {},
        requested: [],
        publicKey: publicKey.export({ type: "spki", format: "pem" }).toString(),
      },
      {
        fetch: customFetch,
        downloadMaxAttempts: 1,
        downloadRetryDelayMs: 0,
      },
    );
    await run1.updater.check();
    expect(run1.updater.state().kind).toBe("failed");
    expect(lstatSync(path.join(run1.downloads, partName)).size).toBe(10);

    phase = "403";
    await run1.updater.check();
    expect(run1.updater.state()).toEqual({
      kind: "failed",
      error: expect.stringContaining("returned 403"),
    });
    // Non-retryable 403 must keep the valid 10-byte .part prefix intact.
    expect(lstatSync(path.join(run1.downloads, partName)).size).toBe(10);

    phase = "capped-206";
    await run1.updater.check();
    expect(run1.updater.state()).toEqual({ kind: "ready", version: "0.17.0" });
    expect(seenRanges).toEqual([null, "bytes=10-", "bytes=10-", "bytes=20-"]);
    await run1.host.stop("quit");

    // 2. stop() mid-download aborts the active fetch Signal, preserves .part, and does not emit failed after stop.
    let streamSignal: AbortSignal | undefined;
    const hangingFetch = async (url: URL, init?: RequestInit) => {
      if (url.pathname.endsWith("/manifest.json")) {
        return new Response(new Uint8Array(manifest));
      }
      if (url.pathname.endsWith("/manifest.json.sig")) {
        return new Response(new Uint8Array(sig));
      }
      streamSignal = init?.signal ?? undefined;
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new Uint8Array(payload.subarray(0, 8)));
          init?.signal?.addEventListener(
            "abort",
            () => {
              controller.error(new Error("aborted"));
            },
            { once: true },
          );
        },
      });
      return new Response(stream, { status: 200 });
    };
    const run2 = await setup(
      {
        fetch: hangingFetch as unknown as typeof globalThis.fetch,
        files: {},
        requested: [],
        publicKey: publicKey.export({ type: "spki", format: "pem" }).toString(),
      },
      { fetch: hangingFetch },
    );
    const pendingCheck = run2.updater.check();
    await waitFor(
      () => (run2.updater.downloadProgress()?.bytesDownloaded ?? 0) === 8,
    );
    await run2.host.stop("quit");
    await pendingCheck;
    expect(streamSignal?.aborted).toBe(true);
    expect(run2.updater.state().kind).not.toBe("failed");
    expect(lstatSync(path.join(run2.downloads, partName)).size).toBe(8);

    // 3. Windows transient EPERM/EBUSY lock on .part -> file promotion retries via renameRetrying.
    const renameSpy = vi.spyOn(fsPromises, "rename");
    renameSpy.mockClear();
    renameSpy
      .mockRejectedValueOnce(
        Object.assign(new Error("EBUSY"), { code: "EBUSY" }),
      )
      .mockRejectedValueOnce(
        Object.assign(new Error("EPERM"), { code: "EPERM" }),
      );
    try {
      const winFetch = async (url: URL) => {
        if (url.pathname.endsWith("/manifest.json")) {
          return new Response(new Uint8Array(manifest));
        }
        if (url.pathname.endsWith("/manifest.json.sig")) {
          return new Response(new Uint8Array(sig));
        }
        return new Response(new Uint8Array(payload));
      };
      const winRun = await setup(
        {
          fetch: winFetch as unknown as typeof globalThis.fetch,
          files: {},
          requested: [],
          publicKey: publicKey
            .export({ type: "spki", format: "pem" })
            .toString(),
        },
        {
          platform: "win32",
          arch: "x64",
          install: { kind: "windows-setup" },
          fetch: winFetch,
        },
      );
      await winRun.updater.check();
      expect(renameSpy.mock.calls.length).toBeGreaterThanOrEqual(3);
      expect(winRun.updater.state()).toEqual({
        kind: "ready",
        version: "0.17.0",
      });
      await winRun.host.stop("quit");
    } finally {
      renameSpy.mockRestore();
    }
  });

  it("fires onDownloadStarted before download completes across app-bundle, windows-archive, and windows-setup, and ignores callback errors", async () => {
    // 1. macOS app-bundle: fires before package download completes.
    const macFeed = release("0.17.1");
    let releaseMacPackage!: () => void;
    const macPackageGate = new Promise<void>((resolve) => {
      releaseMacPackage = resolve;
    });
    const macDownloadStarted: Array<{ version: string; source: string }> = [];
    let packageFetchStarted = false;
    let packageFetchCompleted = false;
    const macFetch = (async (url: URL) => {
      if (url.pathname.endsWith(".tar.gz")) {
        packageFetchStarted = true;
        await macPackageGate;
        packageFetchCompleted = true;
      }
      return macFeed.fetch(url);
    }) as unknown as typeof globalThis.fetch;

    const macRun = await setup(
      { ...macFeed, fetch: macFetch },
      {
        fetch: macFetch,
        onDownloadStarted: (info) => {
          expect(packageFetchCompleted).toBe(false);
          macDownloadStarted.push(info);
        },
      },
    );
    const macCheck = macRun.updater.check();
    await waitFor(() => packageFetchStarted);
    expect(macDownloadStarted).toEqual([
      { version: "0.17.1", source: "desktop_shell" },
    ]);
    expect(packageFetchCompleted).toBe(false);
    releaseMacPackage();
    await macCheck;
    expect(macRun.updater.state()).toEqual({
      kind: "ready",
      version: "0.17.1",
    });
    await macRun.host.stop("quit");

    // 2. Windows portable archive mode: fires before archive download completes.
    const { privateKey, publicKey } = generateKeyPairSync("ed25519");
    const archiveBody = Buffer.from("win-archive-bytes");
    const setupBody = Buffer.from("win-setup-bytes");
    const winManifestBytes = Buffer.from(
      JSON.stringify({
        schema: 2,
        version: "0.17.2",
        packages: {
          "win32-x64": {
            file: "Linger-0.17.2-windows-x64-setup.exe",
            sha256: createHash("sha256").update(setupBody).digest("hex"),
            size: setupBody.length,
          },
          "win32-x64-archive": {
            file: "Linger-0.17.2-windows-x64-portable.zip",
            sha256: createHash("sha256").update(archiveBody).digest("hex"),
            size: archiveBody.length,
          },
        },
      }),
    );
    const winSig = Buffer.from(
      sign(null, winManifestBytes, privateKey).toString("base64"),
    );
    const winPubPem = publicKey
      .export({ type: "spki", format: "pem" })
      .toString();
    const winArchiveStarted: Array<{ version: string; source: string }> = [];
    const winRoot = tempDirectory();
    const winInstallDir = path.join(winRoot, "Programs", "Linger");
    mkdirSync(winInstallDir, { recursive: true });
    const winArchiveFetch = (async (url: URL) => {
      if (url.pathname.endsWith("/manifest.json")) {
        return new Response(new Uint8Array(winManifestBytes));
      }
      if (url.pathname.endsWith("/manifest.json.sig")) {
        return new Response(new Uint8Array(winSig));
      }
      if (url.pathname.endsWith("-portable.zip")) {
        return new Response(new Uint8Array(archiveBody));
      }
      return new Response(new Uint8Array(setupBody));
    }) as unknown as typeof globalThis.fetch;
    const winArchiveRun = await setup(
      {
        fetch: winArchiveFetch,
        files: {},
        requested: [],
        publicKey: winPubPem,
      },
      {
        platform: "win32",
        arch: "x64",
        install: { kind: "windows-setup", installDir: winInstallDir },
        fetch: winArchiveFetch,
        extract: async (_archive, appDir) => {
          const computer = path.join(appDir, "resources", "computer");
          mkdirSync(computer, { recursive: true });
          writeFileSync(path.join(appDir, "Linger.exe"), "MZ-new");
          writeFileSync(
            path.join(computer, "linger-computer-daemon.exe"),
            "MZ-helper",
          );
        },
        onDownloadStarted: (info) => {
          winArchiveStarted.push(info);
        },
      },
    );
    await winArchiveRun.updater.check();
    expect(winArchiveStarted).toEqual([
      { version: "0.17.2", source: "desktop_shell" },
    ]);
    expect(winArchiveRun.updater.state()).toEqual({
      kind: "ready",
      version: "0.17.2",
    });
    await winArchiveRun.host.stop("quit");

    // 3. Windows setup.exe fallback mode (no installDir): fires and swallows errors.
    const winSetupStarted: Array<{ version: string; source: string }> = [];
    const winSetupRun = await setup(
      {
        fetch: winArchiveFetch,
        files: {},
        requested: [],
        publicKey: winPubPem,
      },
      {
        platform: "win32",
        arch: "x64",
        install: { kind: "windows-setup" },
        fetch: winArchiveFetch,
        onDownloadStarted: (info) => {
          winSetupStarted.push(info);
          throw new Error("prefetch hook failure must not block update");
        },
      },
    );
    await winSetupRun.updater.check();
    expect(winSetupStarted).toEqual([
      { version: "0.17.2", source: "desktop_shell" },
    ]);
    expect(winSetupRun.updater.state()).toEqual({
      kind: "ready",
      version: "0.17.2",
    });
    await winSetupRun.host.stop("quit");

    // 4. External download mode never fires onDownloadStarted.
    const externalStarted: Array<{ version: string; source: string }> = [];
    const externalRun = await setup(macFeed, {
      install: { kind: "download" },
      onDownloadStarted: (info) => {
        externalStarted.push(info);
      },
    });
    await externalRun.updater.check();
    expect(externalRun.updater.state().kind).toBe("available");
    expect(externalStarted).toEqual([]);
    await externalRun.host.stop("quit");
  });
});

describe("updateInstallFor", () => {
  it("swaps the macOS bundle, runs the Windows setup and links elsewhere", () => {
    const none = () => false;
    expect(
      updateInstallFor(
        "darwin",
        "/Applications/Linger.app/Contents/MacOS/Linger",
        none,
      ),
    ).toEqual({
      kind: "app-bundle",
      appBundle: path.resolve("/Applications/Linger.app"),
    });
    const installed = "C:\\Users\\a\\AppData\\Local\\Programs\\Linger";
    expect(
      updateInstallFor(
        "win32",
        `${installed}\\Linger.exe`,
        (file) => file === `${installed}\\Uninstall Linger.exe`,
      ),
    ).toEqual({ kind: "windows-setup", installDir: installed });
    // The portable folder has no uninstaller.
    expect(updateInstallFor("win32", "D:\\Linger\\Linger.exe", none)).toEqual({
      kind: "download",
    });
    expect(updateInstallFor("linux", "/opt/linger/linger", none)).toEqual({
      kind: "download",
    });
  });
});

describe("appBundleOf", () => {
  it("finds the app bundle around the executable", () => {
    expect(appBundleOf("/Applications/Linger.app/Contents/MacOS/Linger")).toBe(
      path.resolve("/Applications/Linger.app"),
    );
    expect(appBundleOf("/usr/lib/electron/electron")).toBeUndefined();
  });
});

const waitFor = async (condition: () => boolean): Promise<void> => {
  for (let i = 0; i < 100; i++) {
    if (condition()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error("Timed out");
};
