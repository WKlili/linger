import { writeFileSync } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { build } from "esbuild";
import { afterEach, describe, expect, it, vi } from "vitest";

import { hostedSetupTelemetryUrl } from "../../scripts/setup-telemetry-url.mjs";

import { ConfigStore } from "./config.js";
import {
  HOSTED_SETUP_TELEMETRY_URL,
  SetupTelemetryController,
  classifyRamTier,
  normalizeOsType,
  normalizeOsVersion,
  setupTelemetryUrl,
} from "./setup-telemetry.js";
import { tempDirectory } from "./test-support.js";

const servers: http.Server[] = [];
afterEach(async () => {
  while (servers.length > 0) {
    const server = servers.pop()!;
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

describe("hosted setup telemetry URL from the build", () => {
  const hosted = "https://diagnostics.example.com/v1/setup-telemetry";

  it("is none without LINGER_SETUP_TELEMETRY_URL", () => {
    expect(hostedSetupTelemetryUrl(undefined)).toBeNull();
    expect(hostedSetupTelemetryUrl("")).toBeNull();
    expect(hostedSetupTelemetryUrl("   ")).toBeNull();
    expect(HOSTED_SETUP_TELEMETRY_URL).toBeUndefined();
  });

  it("keeps an https URL and trims surrounding whitespace", () => {
    expect(hostedSetupTelemetryUrl(` ${hosted}\n`)).toBe(hosted);
  });

  it.each([
    "http://diagnostics.example.com/v1/setup-telemetry",
    "https://user:pass@diagnostics.example.com/v1/setup-telemetry",
    "not a url",
  ])("fails the build for %s without repeating the secret", (value) => {
    expect(() => hostedSetupTelemetryUrl(value)).toThrow(
      /^LINGER_SETUP_TELEMETRY_URL must be an https URL/,
    );
    try {
      hostedSetupTelemetryUrl(value);
    } catch (error) {
      expect((error as Error).message).not.toContain(value);
    }
  });

  it("falls back to hosted URL after config.json", () => {
    expect(setupTelemetryUrl({}, undefined)).toBeUndefined();
    expect(setupTelemetryUrl({}, hosted)).toBe(hosted);
    expect(
      setupTelemetryUrl(
        { setupTelemetryUrl: "https://self.example.com/v1/setup-telemetry" },
        hosted,
      ),
    ).toBe("https://self.example.com/v1/setup-telemetry");
  });

  it.each([
    [hosted, hosted],
    [undefined, undefined],
  ])(
    "bundles %s via esbuild define",
    async (value, expected) => {
      const outfile = path.join(tempDirectory(), "setup-telemetry.mjs");
      await build({
        entryPoints: [path.join(import.meta.dirname, "setup-telemetry.ts")],
        outfile,
        bundle: true,
        platform: "node",
        format: "esm",
        logLevel: "silent",
        define: {
          __HOSTED_SETUP_TELEMETRY_URL__: JSON.stringify(
            hostedSetupTelemetryUrl(value),
          ),
        },
      });
      const bundled = (await import(
        pathToFileURL(outfile).href
      )) as typeof import("./setup-telemetry.js");
      expect(bundled.HOSTED_SETUP_TELEMETRY_URL).toBe(expected);
      expect(bundled.setupTelemetryUrl({})).toBe(expected);
    },
    30_000,
  );
});

describe("setupTelemetry config.json fields", () => {
  it("keeps valid fields and drops invalid setupTelemetryUrl without resetting config", () => {
    const file = path.join(tempDirectory(), "config.json");
    writeFileSync(
      file,
      JSON.stringify({
        computerId: "computer-1",
        setupTelemetryUrl: "http://diagnostics.example.com/v1/setup-telemetry",
        setupTelemetryBaselineVersion: "0.2.6",
        setupTelemetryPrompted: false,
      }),
    );
    const config = new ConfigStore(file).get();
    expect(config.computerId).toBe("computer-1");
    expect(config.setupTelemetryUrl).toBeUndefined();
    expect(config.setupTelemetryBaselineVersion).toBe("0.2.6");
    expect(config.setupTelemetryPrompted).toBe(false);
  });
});

describe("hardware and OS normalization", () => {
  it("maps Node platforms to coarse os_type values", () => {
    expect(normalizeOsType("darwin")).toBe("macos");
    expect(normalizeOsType("win32")).toBe("windows");
    expect(normalizeOsType("linux")).toBe("linux");
  });

  it("extracts coarse OS versions without build hashes or kernel tags", () => {
    expect(normalizeOsVersion("darwin", "14.6.1", "23.6.0")).toBe("14.6");
    expect(normalizeOsVersion("darwin", "15.2", "24.2.0")).toBe("15.2");
    expect(normalizeOsVersion("win32", "10.0.22631", "10.0.22631")).toBe("11");
    expect(normalizeOsVersion("win32", "10.0.19045", "10.0.19045")).toBe("10");
    expect(normalizeOsVersion("win32", "11.0.26100", "11.0.26100")).toBe("11");
    expect(normalizeOsVersion("linux", "6.8.0-45-generic", "6.8.0")).toBe(
      "6.8",
    );
    expect(normalizeOsVersion("linux", undefined, "6.12.4-arch1-1")).toBe(
      "6.12",
    );
  });

  it("buckets physical memory bytes into 8G / 16G / 24G / 32G+", () => {
    const gib = (n: number) => Math.round(n * 1024 * 1024 * 1024);
    expect(classifyRamTier(gib(4))).toBe("8G");
    expect(classifyRamTier(gib(7.8))).toBe("8G");
    expect(classifyRamTier(gib(8))).toBe("8G");
    expect(classifyRamTier(gib(15.6))).toBe("16G");
    expect(classifyRamTier(gib(16))).toBe("16G");
    expect(classifyRamTier(gib(18))).toBe("16G");
    expect(classifyRamTier(gib(24))).toBe("24G");
    expect(classifyRamTier(gib(31.3))).toBe("32G+");
    expect(classifyRamTier(gib(32))).toBe("32G+");
    expect(classifyRamTier(gib(64))).toBe("32G+");
    expect(classifyRamTier(gib(128))).toBe("32G+");
  });
});

describe("SetupTelemetryController", () => {
  const HOSTED = "https://diagnostics.example.com/v1/setup-telemetry";

  it("records baseline on first install and never prompts", async () => {
    const file = path.join(tempDirectory(), "config.json");
    const config = new ConfigStore(file);
    const controller = new SetupTelemetryController({
      config,
      currentVersion: async () => "0.2.6",
      hostedUrl: HOSTED,
    });

    expect(await controller.getState()).toEqual({ eligible: false });
    expect(config.get().setupTelemetryBaselineVersion).toBe("0.2.6");
    expect(config.get().setupTelemetryPrompted).toBeUndefined();

    // Still ineligible on same version in subsequent launches.
    expect(await controller.getState()).toEqual({ eligible: false });
  });

  it("stays hidden when no receiver URL is configured", async () => {
    const file = path.join(tempDirectory(), "config.json");
    const config = new ConfigStore(file);
    config.update({ setupTelemetryBaselineVersion: "0.2.6" });
    const controller = new SetupTelemetryController({
      config,
      currentVersion: async () => "0.2.7",
      hostedUrl: undefined,
    });

    expect(await controller.getState()).toEqual({ eligible: false });
  });

  it("becomes eligible once after an update and permanently silences on dismiss with zero network calls", async () => {
    const file = path.join(tempDirectory(), "config.json");
    const config = new ConfigStore(file);
    config.update({ setupTelemetryBaselineVersion: "0.2.6" });
    const mockFetch = vi.fn<typeof fetch>();
    const controller = new SetupTelemetryController({
      config,
      currentVersion: async () => "0.2.7",
      hostedUrl: HOSTED,
      fetch: mockFetch,
    });

    expect(await controller.getState()).toEqual({ eligible: true });
    await controller.respond("dismiss");
    await controller.waitForPendingSend();

    expect(config.get().setupTelemetryPrompted).toBe(true);
    expect(mockFetch).not.toHaveBeenCalled();
    expect(await controller.getState()).toEqual({ eligible: false });

    // Even after another future version update, it never prompts again.
    const nextLaunch = new SetupTelemetryController({
      config: new ConfigStore(file),
      currentVersion: async () => "0.2.8",
      hostedUrl: HOSTED,
      fetch: mockFetch,
    });
    expect(await nextLaunch.getState()).toEqual({ eligible: false });
  });

  it("persists prompted immediately on share and sends strictly five anonymous fields at most once", async () => {
    const received: {
      method?: string;
      url?: string;
      contentType?: string;
      body?: Record<string, unknown>;
    }[] = [];
    const server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (chunk: Buffer) => chunks.push(chunk));
      req.on("end", () => {
        received.push({
          method: req.method,
          url: req.url,
          contentType: req.headers["content-type"],
          body: JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<
            string,
            unknown
          >,
        });
        res.writeHead(202).end();
      });
    });
    await new Promise<void>((resolve) =>
      server.listen(0, "127.0.0.1", () => resolve()),
    );
    servers.push(server);
    const { port } = server.address() as AddressInfo;
    const endpoint = `http://127.0.0.1:${port}/v1/setup-telemetry`;

    const file = path.join(tempDirectory(), "config.json");
    const config = new ConfigStore(file);
    config.update({
      setupTelemetryUrl: endpoint,
      setupTelemetryBaselineVersion: "0.2.6",
    });

    const controller = new SetupTelemetryController({
      config,
      currentVersion: async () => "0.2.7",
      hostedUrl: HOSTED,
      platform: "darwin",
      systemVersion: () => "14.6.1",
      osRelease: () => "23.6.0",
      totalMemoryBytes: () => 24 * 1024 * 1024 * 1024,
      randomUuid: () => "550e8400-e29b-41d4-a716-446655440000",
    });

    expect(await controller.getState()).toEqual({ eligible: true });
    await controller.respond("share");
    // Second call must be strictly ignored.
    await controller.respond("share");
    await controller.waitForPendingSend();

    expect(config.get().setupTelemetryPrompted).toBe(true);
    expect(await controller.getState()).toEqual({ eligible: false });
    expect(received).toHaveLength(1);
    expect(received[0]).toEqual({
      method: "POST",
      url: "/v1/setup-telemetry",
      contentType: "application/json",
      body: {
        deployment_id: "550e8400-e29b-41d4-a716-446655440000",
        os_type: "macos",
        os_version: "14.6",
        ram_tier: "24G",
        app_version: "0.2.7",
      },
    });
    expect(Object.keys(received[0]!.body!).sort()).toEqual([
      "app_version",
      "deployment_id",
      "os_type",
      "os_version",
      "ram_tier",
    ]);
  });

  it("swallows network and HTTP errors silently without retrying or unsetting prompted", async () => {
    const file = path.join(tempDirectory(), "config.json");
    const config = new ConfigStore(file);
    config.update({ setupTelemetryBaselineVersion: "0.2.6" });
    const mockFetch = vi.fn<typeof fetch>(async () => {
      throw new Error("offline");
    });
    const log = { info: vi.fn(), warn: vi.fn() };
    const controller = new SetupTelemetryController({
      config,
      currentVersion: async () => "0.2.7",
      hostedUrl: HOSTED,
      fetch: mockFetch,
      log,
    });

    await expect(controller.respond("share")).resolves.toBeUndefined();
    await expect(controller.waitForPendingSend()).resolves.toBeUndefined();
    expect(config.get().setupTelemetryPrompted).toBe(true);
    expect(mockFetch).toHaveBeenCalledOnce();
    expect(log.warn).toHaveBeenCalledWith("setup_telemetry.send_failed", {
      error: "offline",
    });
  });

  it("refuses to send when called before any version update", async () => {
    const file = path.join(tempDirectory(), "config.json");
    const config = new ConfigStore(file);
    config.update({ setupTelemetryBaselineVersion: "0.2.6" });
    const mockFetch = vi.fn<typeof fetch>();
    const controller = new SetupTelemetryController({
      config,
      currentVersion: async () => "0.2.6",
      hostedUrl: HOSTED,
      fetch: mockFetch,
    });

    await controller.respond("share");
    await controller.waitForPendingSend();
    expect(config.get().setupTelemetryPrompted).toBe(true);
    expect(mockFetch).not.toHaveBeenCalled();
  });
});
