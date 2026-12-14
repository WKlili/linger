import {
  createHash,
  generateKeyPairSync,
  sign,
  type KeyObject,
} from "node:crypto";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { packDeterministicTarZst } from "../../scripts/build-app-bundles.mjs";
import { BundleStoreModule } from "./bundle-store.js";
import { BundleUpdaterModule } from "./bundle-updater.js";
import type { ComputerDaemonModule } from "./computer-daemon.js";
import { ConfigStore } from "./config.js";
import { EventBus, ModuleHost } from "./modules.js";
import { stubModule } from "./test-support.js";
import {
  DEFAULT_FEED_URL,
  compareVersions,
  type AppManifestV3,
} from "./update-manifest.js";
import {
  checkDesktopUpdates,
  mergeDesktopUpdateState,
  shellUpdateView,
} from "./update-state.js";
import { UpdaterModule } from "./updater.js";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  vi.useRealTimers();
  delete process.env.LINGER_UPDATE_FEED_URL;
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

const noopLog = { info: () => {}, warn: () => {}, error: () => {} };
const SHELL_ARCHIVE_BODY = Buffer.from("unified-shell-archive-payload");

function signBytes(bytes: Buffer, privateKey: KeyObject): string {
  return sign(null, bytes, privateKey).toString("base64");
}

describe("Unified Release single-source update coordination (UpdaterModule + BundleUpdaterModule)", () => {
  async function createHarness(options: {
    shellVersion: string;
    isLocalMode?: boolean;
    feedBaseUrl?: string;
    install?: { kind: "app-bundle" } | { kind: "download" };
    platform?: NodeJS.Platform;
    arch?: string;
    manifestV3?: AppManifestV3 | null;
    extraSignedManifests?: Record<string, AppManifestV3>;
    manifestV2Version?: string | null;
    failShellDownload?: boolean;
    webPayload?: Buffer;
    webSha256?: string;
    webSize?: number;
    basePayload?: Buffer;
    baseSha256?: string;
    baseSize?: number;
    updaterCheckDelayMs?: number;
    bundleCheckIntervalMs?: number;
    bundleRetryDelayMs?: number;
  }) {
    const feedBase = options.feedBaseUrl ?? DEFAULT_FEED_URL;
    const targetPlatform = options.platform ?? "darwin";
    const targetArch = options.arch ?? "arm64";
    const root = makeTempDir("linger-unified-coord-");
    const home = path.join(root, "home");
    const applications = path.join(root, "Applications");
    const appBundle = path.join(applications, "Linger.app");
    mkdirSync(appBundle, { recursive: true });
    writeFileSync(path.join(appBundle, "version"), options.shellVersion);

    const { privateKey, publicKey } = generateKeyPairSync("ed25519");
    const publicPem = publicKey
      .export({ type: "spki", format: "pem" })
      .toString();

    const files = new Map<string, Buffer>();
    const registerManifestV3 = (
      manifestUrl: string,
      sigUrl: string,
      m: AppManifestV3,
    ) => {
      const bytes = Buffer.from(JSON.stringify(m));
      files.set(manifestUrl, bytes);
      files.set(sigUrl, Buffer.from(signBytes(bytes, privateKey)));
      if (m.shell && !options.failShellDownload) {
        const pkg = m.shell.packages[`${targetPlatform}-${targetArch}`];
        if (pkg) {
          files.set(pkg.url, SHELL_ARCHIVE_BODY);
        }
      }
      if (options.webPayload) {
        files.set(m.bundles.web.artifact.url, options.webPayload);
      }
      const backendUrl = m.bundles.backend.targets["darwin-arm64"]?.url;
      const depsUrl =
        m.bundles["node-native-deps"].targets["darwin-arm64"]?.url;
      if (backendUrl && options.basePayload) {
        files.set(backendUrl, options.basePayload);
      }
      if (depsUrl && options.basePayload) {
        files.set(depsUrl, options.basePayload);
      }
    };

    if (options.manifestV3) {
      registerManifestV3(
        `${feedBase}/latest/download/app-manifest.json`,
        `${feedBase}/latest/download/app-manifest.json.sig`,
        options.manifestV3,
      );
    }
    for (const [manifestUrl, extraManifest] of Object.entries(
      options.extraSignedManifests ?? {},
    )) {
      registerManifestV3(manifestUrl, `${manifestUrl}.sig`, extraManifest);
    }
    if (options.manifestV2Version) {
      const ver = options.manifestV2Version;
      const fileName = `Linger-${ver}-macos-arm64.app.tar.gz`;
      const v2Bytes = Buffer.from(
        JSON.stringify({
          schema: 2,
          version: ver,
          packages: {
            "darwin-arm64": {
              file: fileName,
              sha256: createHash("sha256")
                .update(SHELL_ARCHIVE_BODY)
                .digest("hex"),
              size: SHELL_ARCHIVE_BODY.length,
            },
          },
        }),
      );
      files.set(`${feedBase}/latest/download/manifest.json`, v2Bytes);
      files.set(
        `${feedBase}/latest/download/manifest.json.sig`,
        Buffer.from(signBytes(v2Bytes, privateKey)),
      );
      if (!options.failShellDownload) {
        files.set(
          `${feedBase}/download/desktop-v${ver}/${fileName}`,
          SHELL_ARCHIVE_BODY,
        );
      }
    }

    const requestedUrls: string[] = [];
    const mockFetch = (async (input: string | URL | Request) => {
      const url = input.toString();
      requestedUrls.push(url);
      if (options.failShellDownload && url.endsWith(".app.tar.gz")) {
        return new Response("server error", { status: 500 });
      }
      const data = files.get(url);
      return data
        ? new Response(new Uint8Array(data), { status: 200 })
        : new Response("not found", { status: 404 });
    }) as unknown as typeof fetch;

    const config = new ConfigStore(path.join(root, "config.json"), {
      updateChannel: "stable",
      installId: "coord-test-install",
    });
    const bus = new EventBus();
    const store = new BundleStoreModule({ home, target: "darwin-arm64" });
    const daemon = {
      ...stubModule("ComputerDaemon"),
      running: () => 0,
    } as unknown as ComputerDaemonModule;

    const bundleUpdaterRef: { current?: BundleUpdaterModule } = {};
    const isManagedSpy = vi.fn(
      () => bundleUpdaterRef.current?.shouldManageUpdates() ?? false,
    );
    const updater = new UpdaterModule({
      version: options.shellVersion,
      platform: targetPlatform,
      arch: targetArch,
      install:
        options.install?.kind === "download"
          ? { kind: "download" }
          : { kind: "app-bundle", appBundle },
      downloadDirectory: path.join(root, "updates"),
      logDirectory: path.join(root, "logs"),
      restart: async () => {},
      quit: async () => {},
      openExternal: async () => {},
      fetch: mockFetch,
      publicKey: publicPem,
      checkDelayMs: options.updaterCheckDelayMs ?? 60 * 60_000,
      downloadRetryDelayMs: 0,
      extract: async (archive, directory) => {
        const extracted = path.join(directory, "Linger.app");
        mkdirSync(extracted, { recursive: true });
        writeFileSync(path.join(extracted, "version"), readFileSync(archive));
      },
      isManagedByBundleUpdater: isManagedSpy,
    });

    const isLocalMode = options.isLocalMode ?? true;
    const bundleUpdater = new BundleUpdaterModule({
      shellVersion: options.shellVersion,
      target: "darwin-arm64",
      enabled: true,
      isLocalMode: () => isLocalMode,
      checkDelayMs: 60 * 60_000,
      ...(options.bundleCheckIntervalMs !== undefined
        ? { checkIntervalMs: options.bundleCheckIntervalMs }
        : {}),
      ...(options.bundleRetryDelayMs !== undefined
        ? { retryDelayMs: options.bundleRetryDelayMs }
        : {}),
      fetch: mockFetch,
      publicKey: publicPem,
      onShellUpgradeRequired: async ({ manifest, background }) => {
        if (
          manifest.shell &&
          compareVersions(manifest.shell.version, options.shellVersion) > 0
        ) {
          await updater.applyVerifiedShell(manifest.shell, {
            releaseNotesUrl:
              compareVersions(manifest.shell.version, manifest.appVersion) === 0
                ? manifest.releaseNotesUrl
                : undefined,
            background,
          });
          return { failed: updater.state().kind === "failed" };
        }
        await updater.check();
        return { failed: updater.state().kind === "failed" };
      },
      onManifestMissing: async ({ channel }) => {
        if (channel === "stable") {
          await updater.check();
          return { failed: updater.state().kind === "failed" };
        }
        return { failed: false };
      },
      onCompatibleManifest: () => {
        updater.clearFailure();
      },
    });
    bundleUpdaterRef.current = bundleUpdater;

    const host = new ModuleHost(
      [stubModule("Config"), store, daemon, bundleUpdater, updater],
      { config, log: noopLog, bus },
    );
    await host.start();
    return {
      host,
      bus,
      store,
      updater,
      bundleUpdater,
      requestedUrls,
      isManagedSpy,
    };
  }

  function makeUnifiedManifest({
    appVersion,
    minShellVersion,
    rolloutPercent = 100,
    webPack,
    basePack,
  }: {
    appVersion: string;
    minShellVersion: string;
    rolloutPercent?: number;
    webPack: {
      fileName: string;
      artifactId: string;
      sha256: string;
      size: number;
    };
    basePack: {
      fileName: string;
      artifactId: string;
      sha256: string;
      size: number;
    };
  }): AppManifestV3 {
    const tag = `desktop-v${appVersion}`;
    const baseUrl = `${DEFAULT_FEED_URL}/download/${tag}`;
    const shellFile = `Linger-${appVersion}-macos-arm64.app.tar.gz`;
    const nodeDepsHash = `sha256:${"a".repeat(64)}`;
    return {
      schema: 3,
      channel: "stable",
      releaseId: `${appVersion}-20261214`,
      appVersion,
      publishedAt: "2026-12-14T12:00:00Z",
      releaseNotesUrl: `${DEFAULT_FEED_URL}/tag/${tag}`,
      rollout: { percent: rolloutPercent },
      compat: {
        minShellVersion,
        minNativeDepsHash: nodeDepsHash,
        runnerGatewayProtocol: 1,
        dbSchemaEpoch: 900,
        rollbackSafe: true,
      },
      shell: {
        version: appVersion,
        packages: {
          "darwin-arm64": {
            file: shellFile,
            url: `${baseUrl}/${shellFile}`,
            sha256: createHash("sha256")
              .update(SHELL_ARCHIVE_BODY)
              .digest("hex"),
            size: SHELL_ARCHIVE_BODY.length,
          },
        },
      },
      bundles: {
        web: {
          arch: "noarch",
          originAppVersion: appVersion,
          inputHash: "1".repeat(64),
          artifact: {
            artifactId: webPack.artifactId,
            format: "tar.zst",
            url: `${baseUrl}/${webPack.fileName}`,
            sha256: webPack.sha256,
            size: webPack.size,
          },
        },
        backend: {
          arch: "per-target",
          originAppVersion: "0.2.5",
          inputHash: "2".repeat(64),
          nativeDepsHash: nodeDepsHash,
          targets: {
            "darwin-arm64": {
              artifactId: basePack.artifactId,
              format: "tar.zst",
              url: `${baseUrl}/${basePack.fileName}`,
              sha256: basePack.sha256,
              size: basePack.size,
            },
          },
        },
        "node-native-deps": {
          arch: "per-target",
          originAppVersion: "0.2.5",
          inputHash: "3".repeat(64),
          targets: {
            "darwin-arm64": {
              artifactId: `node-native-deps-${basePack.sha256.slice(0, 12)}`,
              format: "tar.zst",
              url: `${baseUrl}/node-native-deps.tar.zst`,
              sha256: basePack.sha256,
              size: basePack.size,
            },
          },
        },
      },
    };
  }

  it("skips full shell download and stages only changed 2+1 bundles when shellVersion >= minShellVersion", async () => {
    const work = makeTempDir("linger-unified-packs-");
    const p1 = path.join(work, "p1");
    const p2 = path.join(work, "p2");
    mkdirSync(p1, { recursive: true });
    mkdirSync(p2, { recursive: true });
    await writeFile(path.join(p1, "index.html"), "base", "utf8");
    await writeFile(path.join(p2, "index.html"), "v0.2.6", "utf8");
    const basePack = await packDeterministicTarZst(p1, work, "backend");
    const webPack = await packDeterministicTarZst(p2, work, "web");
    const basePayload = await readFile(basePack.filePath);
    const webPayload = await readFile(webPack.filePath);

    const manifestV3 = makeUnifiedManifest({
      appVersion: "0.2.6",
      minShellVersion: "0.2.5",
      webPack,
      basePack,
    });
    const harness = await createHarness({
      shellVersion: "0.2.5",
      manifestV3,
      manifestV2Version: "0.2.6",
      webPayload,
      basePayload,
    });
    try {
      await harness.store.stageNodeDepsArchive(
        `nd-${"a".repeat(16)}`,
        basePack.filePath,
        basePack.sha256,
      );
      await harness.store.stageModuleArchive(
        "backend",
        basePack.artifactId,
        basePack.filePath,
        basePack.sha256,
      );

      await checkDesktopUpdates({
        updater: harness.updater,
        bundleUpdater: harness.bundleUpdater,
      });

      expect(harness.bundleUpdater.state()).toEqual({
        kind: "staged",
        version: "0.2.6",
        changedModules: ["web"],
      });
      // UpdaterModule must remain idle and never fetch manifest.json or the shell archive.
      expect(harness.updater.state()).toEqual({ kind: "idle" });
      expect(
        harness.requestedUrls.some((u) => u.endsWith("/manifest.json")),
      ).toBe(false);
      expect(harness.requestedUrls.some((u) => u.endsWith(".app.tar.gz"))).toBe(
        false,
      );
      expect(harness.requestedUrls).toContain(
        `${DEFAULT_FEED_URL}/latest/download/app-manifest.json`,
      );
    } finally {
      await harness.host.stop("quit");
    }
  });

  it("stages the unified full shell directly from app-manifest.json in one step when shellVersion < minShellVersion", async () => {
    const work = makeTempDir("linger-unified-shell-");
    const p1 = path.join(work, "p1");
    mkdirSync(p1, { recursive: true });
    await writeFile(path.join(p1, "index.html"), "v0.2.7", "utf8");
    const pack = await packDeterministicTarZst(p1, work, "web");

    const manifestV3 = makeUnifiedManifest({
      appVersion: "0.2.7",
      minShellVersion: "0.2.6",
      webPack: pack,
      basePack: pack,
    });
    const harness = await createHarness({
      shellVersion: "0.2.4",
      manifestV3,
      manifestV2Version: "0.2.7",
    });
    try {
      await checkDesktopUpdates({
        updater: harness.updater,
        bundleUpdater: harness.bundleUpdater,
      });

      expect(harness.bundleUpdater.state()).toEqual({
        kind: "shell-required",
        version: "0.2.7",
        minShellVersion: "0.2.6",
      });
      expect(harness.updater.state()).toEqual({
        kind: "ready",
        version: "0.2.7",
      });
      expect(
        mergeDesktopUpdateState({
          shellState: shellUpdateView(harness.updater.state()),
          bundleState: harness.bundleUpdater.state(),
          bundleLastCheckSucceeded: harness.bundleUpdater.lastCheckSucceeded(),
          hasCustomV2Feed: false,
        }),
      ).toEqual({
        kind: "ready",
        version: "0.2.7",
      });
      // Single signed manifest fetch: zero manifest.json round-trip and zero .tar.zst downloads.
      expect(
        harness.requestedUrls.some((u) => u.endsWith("/manifest.json")),
      ).toBe(false);
      expect(harness.requestedUrls.some((u) => u.endsWith(".tar.zst"))).toBe(
        false,
      );
      expect(harness.requestedUrls).toContain(
        `${DEFAULT_FEED_URL}/download/desktop-v0.2.7/Linger-0.2.7-macos-arm64.app.tar.gz`,
      );
    } finally {
      await harness.host.stop("quit");
    }
  });

  it("falls back to legacy manifest.json when stable app-manifest.json returns 404", async () => {
    const harness = await createHarness({
      shellVersion: "0.2.4",
      manifestV3: null,
      manifestV2Version: "0.2.6",
    });
    try {
      await checkDesktopUpdates({
        updater: harness.updater,
        bundleUpdater: harness.bundleUpdater,
      });

      expect(harness.bundleUpdater.state()).toEqual({ kind: "idle" });
      expect(harness.updater.state()).toEqual({
        kind: "ready",
        version: "0.2.6",
      });
      expect(harness.requestedUrls).toContain(
        `${DEFAULT_FEED_URL}/latest/download/app-manifest.json`,
      );
      expect(harness.requestedUrls).toContain(
        `${DEFAULT_FEED_URL}/latest/download/manifest.json`,
      );
    } finally {
      await harness.host.stop("quit");
    }
  });

  it("keeps Thin Client mode using UpdaterModule directly without touching app-manifest.json", async () => {
    const harness = await createHarness({
      shellVersion: "0.2.4",
      isLocalMode: false,
      manifestV3: null,
      manifestV2Version: "0.2.6",
    });
    try {
      expect(await harness.bundleUpdater.shouldManageUpdates()).toBe(false);
      await checkDesktopUpdates({
        updater: harness.updater,
        bundleUpdater: harness.bundleUpdater,
      });

      expect(harness.updater.state()).toEqual({
        kind: "ready",
        version: "0.2.6",
      });
      expect(
        harness.requestedUrls.some((u) => u.endsWith("/app-manifest.json")),
      ).toBe(false);
    } finally {
      await harness.host.stop("quit");
    }
  });

  it("defers shell upgrade when rollout percent excludes this installation", async () => {
    const work = makeTempDir("linger-unified-rollout-");
    const p1 = path.join(work, "p1");
    mkdirSync(p1, { recursive: true });
    await writeFile(path.join(p1, "index.html"), "v0.2.7", "utf8");
    const pack = await packDeterministicTarZst(p1, work, "web");

    const manifestV3 = makeUnifiedManifest({
      appVersion: "0.2.7",
      minShellVersion: "0.2.6",
      rolloutPercent: 0,
      webPack: pack,
      basePack: pack,
    });
    const harness = await createHarness({
      shellVersion: "0.2.4",
      manifestV3,
      manifestV2Version: "0.2.7",
    });
    try {
      await checkDesktopUpdates({
        updater: harness.updater,
        bundleUpdater: harness.bundleUpdater,
      });

      expect(harness.bundleUpdater.state()).toEqual({ kind: "idle" });
      expect(harness.updater.state()).toEqual({ kind: "idle" });
      expect(harness.requestedUrls.some((u) => u.endsWith(".app.tar.gz"))).toBe(
        false,
      );
    } finally {
      await harness.host.stop("quit");
    }
  });

  it("skips UpdaterModule background timer polls while BundleUpdater manages local updates", async () => {
    vi.useFakeTimers();
    const harness = await createHarness({
      shellVersion: "0.2.5",
      isLocalMode: true,
      manifestV3: null,
      manifestV2Version: "0.2.6",
      updaterCheckDelayMs: 15,
    });
    try {
      await vi.advanceTimersByTimeAsync(20);
      expect(harness.isManagedSpy).toHaveBeenCalledTimes(1);
      expect(harness.updater.state()).toEqual({ kind: "idle" });
      expect(harness.requestedUrls).toEqual([]);
    } finally {
      await harness.host.stop("quit");
    }
  });

  it("still applies a 100%-rolled-out compatIndex fallback when a newer shell-requiring top-level manifest is at 0% rollout", async () => {
    const work = makeTempDir("linger-unified-compat-rollout-");
    const p1 = path.join(work, "p1");
    mkdirSync(p1, { recursive: true });
    await writeFile(path.join(p1, "index.html"), "v0.2.5-compat", "utf8");
    const pack = await packDeterministicTarZst(p1, work, "web");
    const payload = await readFile(pack.filePath);

    const compatManifest = makeUnifiedManifest({
      appVersion: "0.2.5",
      minShellVersion: "0.2.4",
      rolloutPercent: 100,
      webPack: pack,
      basePack: pack,
    });
    const compatUrl = `${DEFAULT_FEED_URL}/download/desktop-v0.2.5/app-manifest.json`;
    const topManifest: AppManifestV3 = {
      ...makeUnifiedManifest({
        appVersion: "0.2.7",
        minShellVersion: "0.2.6",
        rolloutPercent: 0,
        webPack: pack,
        basePack: pack,
      }),
      compatIndex: [
        {
          maxShellVersion: "0.2.5",
          appVersion: "0.2.5",
          manifestUrl: compatUrl,
          signatureUrl: `${compatUrl}.sig`,
        },
      ],
    };

    const harness = await createHarness({
      shellVersion: "0.2.4",
      manifestV3: topManifest,
      extraSignedManifests: { [compatUrl]: compatManifest },
      webPayload: payload,
      basePayload: payload,
    });
    try {
      await checkDesktopUpdates({
        updater: harness.updater,
        bundleUpdater: harness.bundleUpdater,
      });

      expect(harness.bundleUpdater.state()).toMatchObject({
        kind: "staged",
        version: "0.2.5",
      });
      expect(harness.updater.state()).toEqual({ kind: "idle" });
    } finally {
      await harness.host.stop("quit");
    }
  });

  it("derives the Shell release page URL from the inherited Shell package tag rather than an app-v* releaseNotesUrl", async () => {
    const work = makeTempDir("linger-unified-shell-page-");
    const p1 = path.join(work, "p1");
    mkdirSync(p1, { recursive: true });
    await writeFile(path.join(p1, "index.html"), "v0.2.7", "utf8");
    const pack = await packDeterministicTarZst(p1, work, "web");

    const baseManifest = makeUnifiedManifest({
      appVersion: "0.2.7",
      minShellVersion: "0.2.6",
      webPack: pack,
      basePack: pack,
    });
    const manifestWithInheritedShell: AppManifestV3 = {
      ...baseManifest,
      releaseNotesUrl: `${DEFAULT_FEED_URL}/tag/app-v0.2.7`,
      shell: {
        version: "0.2.6",
        packages: {
          "linux-x64": {
            file: "Linger-0.2.6-linux-x64.tar.gz",
            url: `${DEFAULT_FEED_URL}/download/desktop-v0.2.6/Linger-0.2.6-linux-x64.tar.gz`,
            sha256: createHash("sha256")
              .update(SHELL_ARCHIVE_BODY)
              .digest("hex"),
            size: SHELL_ARCHIVE_BODY.length,
          },
        },
      },
    };

    const harness = await createHarness({
      shellVersion: "0.2.5",
      platform: "linux",
      arch: "x64",
      install: { kind: "download" },
      manifestV3: manifestWithInheritedShell,
    });
    try {
      await checkDesktopUpdates({
        updater: harness.updater,
        bundleUpdater: harness.bundleUpdater,
      });

      expect(harness.updater.state()).toEqual({
        kind: "available",
        version: "0.2.6",
        url: `${DEFAULT_FEED_URL}/tag/desktop-v0.2.6`,
      });
    } finally {
      await harness.host.stop("quit");
    }
  });

  it("honors LINGER_UPDATE_FEED_URL when falling back from a 404 app-manifest.json to v2 manifest.json", async () => {
    const customFeed = "https://github.com/custom-org/custom-linger/releases";
    process.env.LINGER_UPDATE_FEED_URL = customFeed;
    const harness = await createHarness({
      shellVersion: "0.2.4",
      feedBaseUrl: customFeed,
      manifestV3: null,
      manifestV2Version: "0.2.5",
    });
    try {
      await checkDesktopUpdates({
        updater: harness.updater,
        bundleUpdater: harness.bundleUpdater,
      });

      expect(harness.updater.state()).toEqual({
        kind: "ready",
        version: "0.2.5",
      });
      expect(harness.requestedUrls.every((u) => u.startsWith(customFeed))).toBe(
        true,
      );
    } finally {
      await harness.host.stop("quit");
    }
  });

  it("uses retry backoff instead of the full poll interval when a delegated Shell download fails", async () => {
    vi.useFakeTimers();
    const work = makeTempDir("linger-unified-shell-retry-");
    const p1 = path.join(work, "p1");
    mkdirSync(p1, { recursive: true });
    await writeFile(path.join(p1, "index.html"), "v0.2.6", "utf8");
    const pack = await packDeterministicTarZst(p1, work, "web");

    const manifestV3 = makeUnifiedManifest({
      appVersion: "0.2.6",
      minShellVersion: "0.2.6",
      webPack: pack,
      basePack: pack,
    });
    const harness = await createHarness({
      shellVersion: "0.2.4",
      manifestV3,
      failShellDownload: true,
      bundleCheckIntervalMs: 60 * 60_000,
      bundleRetryDelayMs: 500,
    });
    try {
      await checkDesktopUpdates({
        updater: harness.updater,
        bundleUpdater: harness.bundleUpdater,
      });

      expect(harness.updater.state().kind).toBe("failed");
      const merged = mergeDesktopUpdateState({
        shellState: shellUpdateView(harness.updater.state()),
        bundleState: harness.bundleUpdater.state(),
        orchestratorState: { kind: "idle" },
        hasCustomV2Feed: false,
      });
      expect(merged.kind).toBe("failed");

      const callsBeforeRetry = harness.requestedUrls.filter((u) =>
        u.endsWith("/app-manifest.json"),
      ).length;
      expect(callsBeforeRetry).toBe(1);

      await vi.advanceTimersByTimeAsync(600);
      const callsAfterRetry = harness.requestedUrls.filter((u) =>
        u.endsWith("/app-manifest.json"),
      ).length;
      expect(callsAfterRetry).toBeGreaterThanOrEqual(2);
    } finally {
      await harness.host.stop("quit");
    }
  });

  it("keeps merged state in checking without flashing transient idle across 404 fallback to legacy manifest.json", async () => {
    const recordMergedTransitions = (
      harness: Awaited<ReturnType<typeof createHarness>>,
    ) => {
      const states: Array<ReturnType<typeof mergeDesktopUpdateState>> = [];
      const capture = () => {
        states.push(
          mergeDesktopUpdateState({
            shellState: shellUpdateView(harness.updater.state()),
            orchestratorState: { kind: "idle" },
            bundleState: harness.bundleUpdater.state(),
            bundleLastCheckSucceeded:
              harness.bundleUpdater.lastCheckSucceeded(),
            hasCustomV2Feed: false,
          }),
        );
      };
      harness.bus.on("update.changed", capture);
      harness.bus.on("bundle.update_changed", capture);
      return states;
    };

    // Case 1: 404 app-manifest.json falls back to manifest.json with a newer shell release.
    const updateHarness = await createHarness({
      shellVersion: "0.2.4",
      manifestV3: null,
      manifestV2Version: "0.2.6",
    });
    try {
      const states = recordMergedTransitions(updateHarness);
      await checkDesktopUpdates({
        updater: updateHarness.updater,
        bundleUpdater: updateHarness.bundleUpdater,
      });
      const kinds = states.map((s) => s.kind);
      expect(kinds[0]).toBe("checking");
      expect(kinds).not.toContain("idle");
      expect(kinds.at(-1)).toBe("ready");
    } finally {
      await updateHarness.host.stop("quit");
    }

    // Case 2: 404 app-manifest.json falls back to manifest.json whose download fails.
    const failHarness = await createHarness({
      shellVersion: "0.2.4",
      manifestV3: null,
      manifestV2Version: "0.2.6",
      failShellDownload: true,
    });
    try {
      const states = recordMergedTransitions(failHarness);
      await checkDesktopUpdates({
        updater: failHarness.updater,
        bundleUpdater: failHarness.bundleUpdater,
      });
      const kinds = states.map((s) => s.kind);
      expect(kinds[0]).toBe("checking");
      expect(kinds).not.toContain("idle");
      expect(kinds.at(-1)).toBe("failed");
    } finally {
      await failHarness.host.stop("quit");
    }
  });

  it("transitions directly from checking to downloading without emitting premature download-shell on self-update platforms", async () => {
    const work = makeTempDir("linger-unified-direct-shell-");
    const p1 = path.join(work, "p1");
    mkdirSync(p1, { recursive: true });
    await writeFile(path.join(p1, "index.html"), "v0.2.7", "utf8");
    const pack = await packDeterministicTarZst(p1, work, "web");

    const manifestV3 = makeUnifiedManifest({
      appVersion: "0.2.7",
      minShellVersion: "0.2.6",
      webPack: pack,
      basePack: pack,
    });
    const harness = await createHarness({
      shellVersion: "0.2.4",
      manifestV3,
    });
    try {
      const states: Array<ReturnType<typeof mergeDesktopUpdateState>> = [];
      const capture = () => {
        states.push(
          mergeDesktopUpdateState({
            shellState: shellUpdateView(harness.updater.state()),
            orchestratorState: { kind: "idle" },
            bundleState: harness.bundleUpdater.state(),
            bundleLastCheckSucceeded:
              harness.bundleUpdater.lastCheckSucceeded(),
            hasCustomV2Feed: false,
          }),
        );
      };
      harness.bus.on("update.changed", capture);
      harness.bus.on("bundle.update_changed", capture);

      await checkDesktopUpdates({
        updater: harness.updater,
        bundleUpdater: harness.bundleUpdater,
      });

      expect(states.map((s) => s.kind)[0]).toBe("checking");
      expect(
        states.some(
          (s) => s.kind === "available" && s.action === "download-shell",
        ),
      ).toBe(false);
      expect(
        states.some((s) => s.kind === "downloading" && s.version === "0.2.7"),
      ).toBe(true);
      expect(states.at(-1)).toEqual({ kind: "ready", version: "0.2.7" });
    } finally {
      await harness.host.stop("quit");
    }
  });

  it("never flashes transient idle between bundle staging and ReleaseOrchestrator readiness for cached 2+1 releases", async () => {
    const work = makeTempDir("linger-unified-cached-staged-");
    const p1 = path.join(work, "p1");
    mkdirSync(p1, { recursive: true });
    await writeFile(path.join(p1, "index.html"), "v0.2.6", "utf8");
    const pack = await packDeterministicTarZst(p1, work, "web");
    const payload = await readFile(pack.filePath);

    const manifestV3 = makeUnifiedManifest({
      appVersion: "0.2.6",
      minShellVersion: "0.2.5",
      webPack: pack,
      basePack: pack,
    });
    const harness = await createHarness({
      shellVersion: "0.2.5",
      manifestV3,
      webPayload: payload,
      basePayload: payload,
    });
    try {
      // Pre-populate all bundles so BundleUpdater stages immediately (tasks.length === 0),
      // mirroring a manual Check for Updates after restarting before applying a cached release.
      await harness.store.stageNodeDepsArchive(
        `nd-${"a".repeat(16)}`,
        pack.filePath,
        pack.sha256,
      );
      await harness.store.stageModuleArchive(
        "backend",
        pack.artifactId,
        pack.filePath,
        pack.sha256,
      );
      await harness.store.stageModuleArchive(
        "web",
        pack.artifactId,
        pack.filePath,
        pack.sha256,
      );

      let orchestratorState:
        | { readonly kind: "idle" }
        | {
            readonly kind: "ready";
            readonly version: string;
            readonly diff: {
              readonly changedModules: readonly ("web" | "backend")[];
              readonly nodeDepsChanged: boolean;
              readonly scope: "web" | "backend";
              readonly action: "reload-page" | "restart-services";
              readonly requiresDrain: boolean;
            };
          } = { kind: "idle" };
      const states: Array<ReturnType<typeof mergeDesktopUpdateState>> = [];
      const capture = () => {
        states.push(
          mergeDesktopUpdateState({
            shellState: shellUpdateView(harness.updater.state()),
            orchestratorState,
            bundleState: harness.bundleUpdater.state(),
            bundleLastCheckSucceeded:
              harness.bundleUpdater.lastCheckSucceeded(),
            hasCustomV2Feed: false,
          }),
        );
      };
      harness.bus.on("update.changed", capture);
      harness.bus.on("bundle.update_changed", capture);

      // Mirror ReleaseOrchestrator.onBundleStaged asynchronously reading the descriptor.
      let readyDone!: () => void;
      const readyPromise = new Promise<void>((resolve) => {
        readyDone = resolve;
      });
      harness.bus.on("bundle.staged", (appVersion) => {
        void harness.store.readRelease(appVersion).then(() => {
          orchestratorState = {
            kind: "ready",
            version: appVersion,
            diff: {
              changedModules: ["web"],
              nodeDepsChanged: false,
              scope: "web",
              action: "reload-page",
              requiresDrain: false,
            },
          };
          harness.bus.emit("update.changed", "ready");
          readyDone();
        });
      });

      await checkDesktopUpdates({
        updater: harness.updater,
        bundleUpdater: harness.bundleUpdater,
      });
      await readyPromise;

      const kinds = states.map((s) => s.kind);
      expect(kinds[0]).toBe("checking");
      expect(kinds).not.toContain("idle");
      expect(states.at(-1)).toEqual({
        kind: "ready",
        version: "0.2.6",
        scope: "web",
        action: "reload-page",
      });
    } finally {
      await harness.host.stop("quit");
    }
  });
});
