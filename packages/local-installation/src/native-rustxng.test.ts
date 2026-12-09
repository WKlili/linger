import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  prepareRustXNGSettings,
  readRustXNGSettings,
  rustXNGEnvironment,
  rustXNGProxyEnv,
} from "./native-rustxng.js";

const dirs: string[] = [];

afterEach(async () => {
  while (dirs.length > 0) {
    await rm(dirs.pop()!, { recursive: true, force: true });
  }
});

describe("native-rustxng settings", () => {
  it("persists and reloads a reserved loopback HTTP port", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "linger-rustxng-test-"));
    dirs.push(root);

    expect(await readRustXNGSettings(root)).toBeUndefined();

    const reserved = new Set<number>();
    const created = await prepareRustXNGSettings(root, reserved);
    expect(created.httpPort).toBeGreaterThanOrEqual(1024);
    expect(created.httpPort).toBeLessThanOrEqual(65535);
    expect(rustXNGEnvironment(created)).toEqual({
      RUSTXNG_URL: `http://127.0.0.1:${created.httpPort}`,
    });

    const reloaded = await readRustXNGSettings(root);
    expect(reloaded).toEqual(created);

    // Calling prepare again while the port is free keeps the same port.
    const kept = await prepareRustXNGSettings(root, new Set<number>());
    expect(kept).toEqual(created);
  });

  it("forwards system and inherited proxy environment variables to Native RustXNG", () => {
    expect(
      rustXNGProxyEnv({
        LINGER_SYSTEM_HTTPS_PROXY: "http://127.0.0.1:7890",
        LINGER_SYSTEM_NO_PROXY: "corp.internal",
      }),
    ).toEqual({
      HTTP_PROXY: "http://127.0.0.1:7890",
      HTTPS_PROXY: "http://127.0.0.1:7890",
      NO_PROXY: "corp.internal,localhost,127.0.0.1,::1",
    });

    // Preserves explicit user proxy env vars when set.
    expect(
      rustXNGProxyEnv({
        HTTPS_PROXY: "http://proxy.corp:8080",
        NO_PROXY: "example.com",
        LINGER_SYSTEM_HTTPS_PROXY: "http://127.0.0.1:7890",
      }),
    ).toEqual({
      HTTPS_PROXY: "http://proxy.corp:8080",
      NO_PROXY: "example.com",
    });

    expect(rustXNGProxyEnv({})).toEqual({});
  });
});
