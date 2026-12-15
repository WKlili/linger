import { spawnSync } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { parse as parseYaml } from "yaml";
import {
  assertNoFreshHarnessPi,
  assertPidLoopbackOnly,
  isDirectRun,
  isLoopbackHost,
  parsePidListeners,
  piToolsForPlatform,
  runPackagedInstallerPiSmoke,
  verifyInstallerSecurity,
  windowsNetstatExecutable,
} from "./desktop-smoke-helpers.mjs";
import {
  removeSmokeHome,
  resolvePosixPackagePaths,
  verifyMacSignature,
  verifyPosixPackageFiles,
} from "./posix-desktop-smoke.mjs";

const tempDirs: string[] = [];
const activeServers: Array<ReturnType<typeof createServer>> = [];

async function makeTempDir(prefix = "linger-desktop-smoke-") {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

interface SecurityFixtureOptions {
  unauthInstancesStatus?: number;
  crossOriginSessionStatus?: number;
  replaySessionStatus?: number;
  omitSetCookie?: boolean;
}

async function startInstallerFixture(options: SecurityFixtureOptions = {}) {
  const bootstrapToken = "A".repeat(43);
  let consumed = false;
  let origin = "";
  const connectionHeaders: Array<string | undefined> = [];

  const server = createServer(async (req, res) => {
    connectionHeaders.push(req.headers.connection);
    const chunks: Buffer[] = [];
    for await (const chunk of req) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    }
    const rawBody = Buffer.concat(chunks).toString("utf8");
    const parsed = rawBody ? (JSON.parse(rawBody) as { token?: string }) : {};

    if (req.url === "/api/instances" && req.method === "GET") {
      const status = options.unauthInstancesStatus ?? 401;
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: status === 200 }));
      return;
    }

    if (req.url === "/api/session" && req.method === "POST") {
      if (req.headers.origin !== origin) {
        const status = options.crossOriginSessionStatus ?? 403;
        if (status === 200) {
          res.setHeader(
            "Set-Cookie",
            "linger_installer_session=leaked; Path=/api; HttpOnly; SameSite=Strict",
          );
        }
        res.writeHead(status, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: status === 200 }));
        return;
      }

      if (parsed.token !== bootstrapToken) {
        res.writeHead(401, { "content-type": "application/json" });
        res.end(JSON.stringify({ code: "UNAUTHORIZED" }));
        return;
      }

      if (consumed) {
        const status = options.replaySessionStatus ?? 401;
        res.writeHead(status, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: status === 200 }));
        return;
      }

      consumed = true;
      if (!options.omitSetCookie) {
        res.setHeader(
          "Set-Cookie",
          "linger_installer_session=valid-session-token; Path=/api; HttpOnly; SameSite=Strict",
        );
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
      return;
    }

    res.writeHead(404, { "content-type": "application/json" });
    res.end(JSON.stringify({ code: "NOT_FOUND" }));
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.removeListener("error", reject);
      resolve();
    });
  });
  activeServers.push(server);
  const address = server.address() as AddressInfo;
  origin = `http://127.0.0.1:${address.port}`;
  return { origin, token: bootstrapToken, connectionHeaders };
}

async function createPosixFixture(
  target: "darwin-arm64" | "linux-x64",
  root: string,
  { includeCuaDriver = true } = {},
) {
  const paths = resolvePosixPackagePaths(target, root);
  const executables = [
    paths.appExecutable,
    paths.daemon,
    paths.node,
    paths.bundledPi,
  ];
  if ("windowShare" in paths && paths.windowShare) {
    executables.push(paths.windowShare);
  }
  for (const bin of executables) {
    await mkdir(dirname(bin), { recursive: true });
    await writeFile(bin, "#!/bin/sh\nexit 0\n");
    await chmod(bin, 0o755);
  }
  for (const file of [paths.installer, paths.extension]) {
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, "export {};\n");
  }
  if (
    includeCuaDriver &&
    "cuaDriverApp" in paths &&
    typeof paths.cuaDriverApp === "string"
  ) {
    await mkdir(join(paths.cuaDriverApp, "Contents", "MacOS"), {
      recursive: true,
    });
  }
  return paths;
}

afterEach(async () => {
  await Promise.all(
    activeServers.splice(0).map(
      (server) =>
        new Promise<void>((resolve) => {
          server.close(() => resolve());
        }),
    ),
  );
  await Promise.all(
    tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })),
  );
});

describe("loopback host and PID listener parsing", () => {
  it("accepts numeric loopback addresses and rejects hostnames, wildcard, or LAN addresses", () => {
    expect(isLoopbackHost("127.0.0.1")).toBe(true);
    expect(isLoopbackHost("::1")).toBe(true);
    expect(isLoopbackHost("[::1]")).toBe(true);
    expect(isLoopbackHost("::ffff:127.0.0.1")).toBe(true);
    expect(isLoopbackHost("127.0.0.1%lo")).toBe(true);
    expect(isLoopbackHost("[::1]%lo0")).toBe(true);
    expect(isLoopbackHost("[::1%1]")).toBe(true);

    expect(isLoopbackHost("localhost")).toBe(false);
    expect(isLoopbackHost("0.0.0.0")).toBe(false);
    expect(isLoopbackHost("*")).toBe(false);
    expect(isLoopbackHost("::")).toBe(false);
    expect(isLoopbackHost("[::]")).toBe(false);
    expect(isLoopbackHost("[fe80::1%12]")).toBe(false);
    expect(isLoopbackHost("192.168.1.42")).toBe(false);
    expect(isLoopbackHost("10.0.0.5")).toBe(false);
    expect(isLoopbackHost("")).toBe(false);
  });

  it("parses macOS lsof -Fn listener output", () => {
    const output = [
      "p4242",
      "f19",
      "n127.0.0.1:41234",
      "f20",
      "n[::1]:41235",
      "p9999",
      "f4",
      "n*:8080",
    ].join("\n");

    expect(parsePidListeners(output, "darwin", 4242)).toEqual([
      { address: "127.0.0.1", port: 41234 },
      { address: "[::1]", port: 41235 },
    ]);
    expect(parsePidListeners(output, "darwin", 9999)).toEqual([
      { address: "*", port: 8080 },
    ]);
  });

  it("parses Linux ss -ltnpH listener output filtered by pid", () => {
    const output = [
      'LISTEN 0 511 127.0.0.1:41234 0.0.0.0:* users:(("node",pid=4242,fd=19))',
      'LISTEN 0 511 [::1]:41235 [::]:* users:(("node",pid=4242,fd=20))',
      'LISTEN 0 128 0.0.0.0:22 0.0.0.0:* users:(("sshd",pid=100,fd=3))',
      'LISTEN 0 128 *:9000 *:* users:(("node",pid=7777,fd=12))',
    ].join("\n");

    expect(parsePidListeners(output, "linux", 4242)).toEqual([
      { address: "127.0.0.1", port: 41234 },
      { address: "[::1]", port: 41235 },
    ]);
    expect(parsePidListeners(output, "linux", 7777)).toEqual([
      { address: "*", port: 9000 },
    ]);
  });

  it("resolves Windows System32 netstat.exe from SystemRoot or default", () => {
    expect(windowsNetstatExecutable("D:\\Windows")).toBe(
      "D:\\Windows\\System32\\netstat.exe",
    );
    expect(windowsNetstatExecutable("")).toBe(
      "C:\\Windows\\System32\\netstat.exe",
    );
    expect(windowsNetstatExecutable("   ")).toBe(
      "C:\\Windows\\System32\\netstat.exe",
    );
    expect(windowsNetstatExecutable(undefined)).toBe(
      "C:\\Windows\\System32\\netstat.exe",
    );
  });

  it("parses Windows netstat.exe -ano listener output with locale-agnostic matching and PID filtering", () => {
    const output = [
      "",
      "Active Connections",
      "",
      "  Proto  Local Address          Foreign Address        State           PID",
      "  TCP    127.0.0.1:41234        0.0.0.0:0              LISTENING       4242",
      "  TCP    127.0.0.1:41234        0.0.0.0:0              LISTENING       4242",
      "  TCP    0.0.0.0:8080           0.0.0.0:0              ABH\u00d6REN         4242",
      "  TCP    [::1]:41235            [::]:0                 EN \u00c9COUTE       4242",
      "  TCP    [::]:445               [::]:0                 \u4fa6\u542c            4",
      "  TCP    [fe80::1%12]:8443      [::]:0                 \u4fa6\u542c            4242",
      "  TCP    127.0.0.1:41234        127.0.0.1:52001        ESTABLISHED     4242",
      "  TCP    127.0.0.1:52001        127.0.0.1:41234        TIME_WAIT       0",
      "  TCP    127.0.0.1:41234        127.0.0.1:52002        CLOSE_WAIT      4242",
      "  TCP    127.0.0.1:9999         0.0.0.0:0              LISTENING       9999",
      "  UDP    0.0.0.0:5353           *:*                                    4242",
      "  UDP    [::1]:55123            *:*                                    4242",
      "  TCP    127.0.0.1:41236        0.0.0.0:0              4242",
      "  TCP    127.0.0.1:not-a-port   0.0.0.0:0              LISTENING       4242",
      "  TCP    127.0.0.1:41237        0.0.0.0:0              LISTENING       0",
      "  TCP    127.0.0.1:41238        0.0.0.0:0              LISTENING       not-a-pid",
      "   ",
    ].join("\r\n");

    expect(parsePidListeners(output, "win32", 4242)).toEqual([
      { address: "127.0.0.1", port: 41234 },
      { address: "0.0.0.0", port: 8080 },
      { address: "[::1]", port: 41235 },
      { address: "[fe80::1%12]", port: 8443 },
    ]);

    expect(parsePidListeners(output, "win32", 4)).toEqual([
      { address: "[::]", port: 445 },
    ]);

    expect(parsePidListeners(output, "win32", null)).toEqual([
      { address: "127.0.0.1", port: 41234 },
      { address: "0.0.0.0", port: 8080 },
      { address: "[::1]", port: 41235 },
      { address: "[::]", port: 445 },
      { address: "[fe80::1%12]", port: 8443 },
      { address: "127.0.0.1", port: 9999 },
    ]);

    expect(parsePidListeners(output, "win32", undefined)).toEqual([
      { address: "127.0.0.1", port: 41234 },
      { address: "0.0.0.0", port: 8080 },
      { address: "[::1]", port: 41235 },
      { address: "[::]", port: 445 },
      { address: "[fe80::1%12]", port: 8443 },
      { address: "127.0.0.1", port: 9999 },
    ]);
  });

  it("accepts loopback-only listeners and rejects non-loopback or empty listener sets", () => {
    const loopbackOnly = [
      { address: "127.0.0.1", port: 41234 },
      { address: "[::1]", port: 41235 },
    ];
    expect(assertPidLoopbackOnly(4242, { listeners: loopbackOnly })).toEqual(
      loopbackOnly,
    );

    expect(() => assertPidLoopbackOnly(4242, { listeners: [] })).toThrow(
      /at least one listening TCP socket/,
    );

    expect(() =>
      assertPidLoopbackOnly(4242, {
        listeners: [
          { address: "127.0.0.1", port: 41234 },
          { address: "0.0.0.0", port: 8080 },
        ],
      }),
    ).toThrow("0.0.0.0:8080");

    expect(() =>
      assertPidLoopbackOnly(4242, {
        listeners: [{ address: "*", port: 8081 }],
      }),
    ).toThrow("*:8081");

    expect(() =>
      assertPidLoopbackOnly(4242, {
        listeners: [{ address: "192.168.1.25", port: 8082 }],
      }),
    ).toThrow("192.168.1.25:8082");
  });
});

describe("verifyInstallerSecurity", () => {
  it("rejects non-loopback origins before issuing requests", async () => {
    await expect(
      verifyInstallerSecurity("http://0.0.0.0:45123", "A".repeat(43)),
    ).rejects.toThrow(/Expected loopback installer origin/);
    await expect(
      verifyInstallerSecurity("http://192.168.1.10:45123", "A".repeat(43)),
    ).rejects.toThrow(/Expected loopback installer origin/);
    await expect(
      verifyInstallerSecurity("https://127.0.0.1:45123", "A".repeat(43)),
    ).rejects.toThrow(/Expected loopback installer origin/);
  });

  it("passes on a secure installer server and returns the session cookie", async () => {
    const fixture = await startInstallerFixture();
    await expect(
      verifyInstallerSecurity(fixture.origin, fixture.token),
    ).resolves.toEqual({
      cookie: "linger_installer_session=valid-session-token",
    });
    expect(fixture.connectionHeaders).toEqual([
      "close",
      "close",
      "close",
      "close",
    ]);
  });

  it("fails when unauthenticated GET /api/instances does not return 401", async () => {
    const fixture = await startInstallerFixture({ unauthInstancesStatus: 200 });
    await expect(
      verifyInstallerSecurity(fixture.origin, fixture.token),
    ).rejects.toThrow("GET /api/instances to return 401, got 200");
  });

  it("fails when cross-origin POST /api/session is not refused", async () => {
    const fixture = await startInstallerFixture({
      crossOriginSessionStatus: 200,
    });
    await expect(
      verifyInstallerSecurity(fixture.origin, fixture.token),
    ).rejects.toThrow("cross-origin POST /api/session to be refused");
  });

  it("fails when bootstrap token replay returns 200 instead of 401", async () => {
    const fixture = await startInstallerFixture({ replaySessionStatus: 200 });
    await expect(
      verifyInstallerSecurity(fixture.origin, fixture.token),
    ).rejects.toThrow(
      "bootstrap token replay at POST /api/session to return 401",
    );
  });
});

describe("POSIX package layout and file verification", () => {
  it("resolves and verifies darwin-arm64 package files", async () => {
    const root = join(await makeTempDir(), "Linger.app");
    const paths = await createPosixFixture("darwin-arm64", root);

    expect(paths).toEqual({
      appExecutable: join(root, "Contents", "MacOS", "Linger"),
      daemon: join(
        root,
        "Contents",
        "Resources",
        "computer",
        "linger-computer-daemon",
      ),
      windowShare: join(
        root,
        "Contents",
        "Resources",
        "computer",
        "LingerWindowShare.app",
        "Contents",
        "MacOS",
        "linger-window-share",
      ),
      node: join(root, "Contents", "Resources", "runtime", "bin", "node"),
      installer: join(
        root,
        "Contents",
        "Resources",
        "app",
        "dist",
        "installer",
        "installer.js",
      ),
      bundledPi: join(
        root,
        "Contents",
        "Resources",
        "cli",
        "computer-tools",
        "bin",
        "pi",
      ),
      extension: join(
        root,
        "Contents",
        "Resources",
        "cli",
        "computer-tools",
        "extensions",
        "pi-mcp.mjs",
      ),
      cuaDriverApp: join(
        root,
        "Contents",
        "Resources",
        "cli",
        "computer-tools",
        "cua",
        "CuaDriver.app",
      ),
    });

    await expect(
      verifyPosixPackageFiles("darwin-arm64", root),
    ).resolves.toEqual(paths);

    await rm(paths.windowShare);
    await expect(verifyPosixPackageFiles("darwin-arm64", root)).rejects.toThrow(
      /Missing required packaged binary \(windowShare\)/,
    );
  });

  it("resolves and verifies linux-x64 package files and executable bit", async () => {
    const root = join(await makeTempDir(), "Linger-0.16.36-linux-x64");
    const paths = await createPosixFixture("linux-x64", root);

    expect(paths).toEqual({
      appExecutable: join(root, "linger"),
      daemon: join(root, "resources", "computer", "linger-computer-daemon"),
      node: join(root, "resources", "runtime", "bin", "node"),
      installer: join(
        root,
        "resources",
        "app",
        "dist",
        "installer",
        "installer.js",
      ),
      bundledPi: join(root, "resources", "cli", "computer-tools", "bin", "pi"),
      extension: join(
        root,
        "resources",
        "cli",
        "computer-tools",
        "extensions",
        "pi-mcp.mjs",
      ),
    });

    await expect(verifyPosixPackageFiles("linux-x64", root)).resolves.toEqual(
      paths,
    );

    if (process.platform !== "win32") {
      await chmod(paths.daemon, 0o644);
      await expect(verifyPosixPackageFiles("linux-x64", root)).rejects.toThrow(
        /is not executable/,
      );
      await chmod(paths.daemon, 0o755);
    }

    await rm(paths.extension);
    await expect(verifyPosixPackageFiles("linux-x64", root)).rejects.toThrow(
      /Missing required packaged file \(extension\)/,
    );
  });

  it("removes smoke home containing read-only toolkit dirs without modifying external symlink targets", async () => {
    const smokeHome = await makeTempDir("linger-smoke-home-");
    const outsideDir = await makeTempDir("linger-smoke-outside-");
    const outsideFile = join(outsideDir, "external.identity");
    const outsideSealedDir = join(outsideDir, "sealed-outside");
    const sealedDir = join(smokeHome, "tools", "localmodels", "abc123");
    const identityFile = join(sealedDir, "bootstrap.identity");

    await writeFile(outsideFile, "outside-readonly\n");
    await mkdir(outsideSealedDir, { recursive: true });
    await mkdir(sealedDir, { recursive: true });
    await writeFile(identityFile, "sealed-toolkit\n");
    if (process.platform !== "win32") {
      await symlink(outsideFile, join(sealedDir, "linked-outside.identity"));
      await symlink(outsideSealedDir, join(smokeHome, "linked-outside-dir"));
      await chmod(outsideFile, 0o444);
      await chmod(outsideSealedDir, 0o555);
      await chmod(identityFile, 0o444);
      await chmod(sealedDir, 0o555);
    }

    try {
      await removeSmokeHome(smokeHome);

      expect(existsSync(smokeHome)).toBe(false);
      expect(existsSync(outsideFile)).toBe(true);
      expect(await readFile(outsideFile, "utf8")).toBe("outside-readonly\n");
      if (process.platform !== "win32") {
        expect((await lstat(outsideFile)).mode & 0o777).toBe(0o444);
        expect((await lstat(outsideSealedDir)).mode & 0o777).toBe(0o555);
      }
    } finally {
      if (process.platform !== "win32") {
        await chmod(outsideSealedDir, 0o700).catch(() => {});
        await chmod(sealedDir, 0o700).catch(() => {});
      }
    }
  });
});

describe("verifyMacSignature", () => {
  it("runs codesign on bundle binaries and optional CuaDriver.app in ad-hoc mode", async () => {
    const root = join(await makeTempDir(), "Linger.app");
    const paths = await createPosixFixture("darwin-arm64", root, {
      includeCuaDriver: true,
    });
    const calls: Array<[string, string[]]> = [];
    const mockExec = vi.fn((command: string, args: string[]) => {
      calls.push([command, args]);
      return "";
    });

    verifyMacSignature(root, {
      requireNotarized: false,
      execFileSync: mockExec as never,
    });

    const windowShareApp = join(
      root,
      "Contents",
      "Resources",
      "computer",
      "LingerWindowShare.app",
    );
    expect(calls).toEqual([
      ["codesign", ["--verify", "--strict", root]],
      ["codesign", ["--verify", "--strict", paths.daemon]],
      ["codesign", ["--verify", "--strict", windowShareApp]],
      ["codesign", ["--verify", "--strict", paths.node]],
      ["codesign", ["--verify", "--strict", paths.cuaDriverApp]],
    ]);

    await rm(paths.cuaDriverApp, { recursive: true, force: true });
    calls.length = 0;
    verifyMacSignature(root, {
      requireNotarized: false,
      execFileSync: mockExec as never,
    });
    expect(calls).toHaveLength(4);
  });

  it("verifies CodeResources, stapler validate on app and DMG, and spctl when notarized", async () => {
    const dir = await makeTempDir();
    const appPath = join(dir, "Linger.app");
    const dmgPath = join(dir, "Linger-0.16.36-macos-arm64.dmg");
    await createPosixFixture("darwin-arm64", appPath, {
      includeCuaDriver: false,
    });
    await writeFile(dmgPath, "dmg-bytes");
    const mockExec = vi.fn(() => "");

    expect(() =>
      verifyMacSignature(appPath, {
        dmgPath,
        requireNotarized: true,
        execFileSync: mockExec as never,
      }),
    ).toThrow(/Missing stapled notarization ticket/);

    const codeResourcesPath = join(appPath, "Contents", "CodeResources");
    await writeFile(codeResourcesPath, "");
    expect(() =>
      verifyMacSignature(appPath, {
        dmgPath,
        requireNotarized: true,
        execFileSync: mockExec as never,
      }),
    ).toThrow(/empty or not a regular file/);

    await writeFile(codeResourcesPath, "ticket-bytes");
    const calls: Array<[string, string[]]> = [];
    const recordingExec = vi.fn((command: string, args: string[]) => {
      calls.push([command, args]);
      return "";
    });

    verifyMacSignature(appPath, {
      dmgPath,
      requireNotarized: true,
      execFileSync: recordingExec as never,
    });

    expect(calls.slice(4)).toEqual([
      ["xcrun", ["stapler", "validate", appPath]],
      ["xcrun", ["stapler", "validate", dmgPath]],
      ["spctl", ["--assess", "--type", "execute", "--verbose=2", appPath]],
    ]);
  });
});

describe("platform-aware Pi helpers", () => {
  it("checks pi on POSIX and pi.exe on Windows in assertNoFreshHarnessPi", async () => {
    const posixHome = await makeTempDir("linger-posix-pi-");
    const posixPiDir = join(
      posixHome,
      "runtime",
      "harness",
      "tools",
      "pi",
      "1.5.2",
    );
    await mkdir(posixPiDir, { recursive: true });
    await writeFile(join(posixPiDir, "pi.exe"), "MZ");
    await expect(
      assertNoFreshHarnessPi(posixHome, "darwin"),
    ).resolves.toBeUndefined();
    await expect(
      assertNoFreshHarnessPi(posixHome, "linux"),
    ).resolves.toBeUndefined();
    await expect(assertNoFreshHarnessPi(posixHome, "win32")).rejects.toThrow(
      "Expected bundled Pi reuse",
    );

    await writeFile(join(posixPiDir, "pi"), "#!/bin/sh\n");
    await expect(assertNoFreshHarnessPi(posixHome, "darwin")).rejects.toThrow(
      "Expected bundled Pi reuse",
    );
    await expect(assertNoFreshHarnessPi(posixHome, "linux")).rejects.toThrow(
      "Expected bundled Pi reuse",
    );
  });

  it("returns platform-appropriate Pi tools list", () => {
    expect(piToolsForPlatform("win32")).toBe(
      "read,bash,powershell,edit,write,grep,find,ls,mcp__*",
    );
    expect(piToolsForPlatform("darwin")).toBe(
      "read,bash,edit,write,grep,find,ls,mcp__*",
    );
    expect(piToolsForPlatform("linux")).toBe(
      "read,bash,edit,write,grep,find,ls,mcp__*",
    );
  });
});

describe("desktop release workflow and action YAML sanity", () => {
  it("wires macos-smoke, linux-smoke, windows-smoke, packaged smoke scripts, and digest verification", async () => {
    const workflowRaw = await readFile(
      join(process.cwd(), ".github/workflows/desktop-release.yml"),
      "utf8",
    );
    const actionRaw = await readFile(
      join(process.cwd(), ".github/actions/desktop-build/action.yml"),
      "utf8",
    );

    const workflow = parseYaml(workflowRaw) as {
      jobs: Record<
        string,
        {
          needs?: string[] | string;
          "runs-on"?: string;
          steps?: Array<{ run?: string; with?: Record<string, unknown> }>;
        }
      >;
    };
    const action = parseYaml(actionRaw) as {
      runs: {
        steps: Array<{
          name?: string;
          run?: string;
          with?: Record<string, unknown>;
        }>;
      };
    };

    expect(workflow.jobs["macos-smoke"]?.["runs-on"]).toBe("macos-15");
    expect(workflow.jobs["linux-smoke"]?.["runs-on"]).toBe("ubuntu-24.04");
    expect(workflow.jobs["windows-smoke"]?.["runs-on"]).toBe("windows-2022");
    expect(workflow.jobs.release?.needs).toEqual([
      "prepare",
      "build",
      "build-win32",
      "macos-smoke",
      "linux-smoke",
      "windows-smoke",
      "plan-bundles",
      "build-bundle-web",
      "build-bundle-backend",
      "build-bundle-node-native-deps",
    ]);

    const stepRuns = (jobName: string) =>
      (workflow.jobs[jobName]?.steps ?? []).map((step) => step.run ?? "");

    expect(
      stepRuns("macos-smoke").some(
        (run) =>
          run.includes("Contents/Resources/runtime/bin/node") &&
          run.includes("scripts/ci/posix-desktop-smoke.mjs"),
      ),
    ).toBe(true);
    expect(
      stepRuns("linux-smoke").some(
        (run) =>
          run.includes("resources/runtime/bin/node") &&
          run.includes("scripts/ci/posix-desktop-smoke.mjs"),
      ),
    ).toBe(true);
    expect(
      stepRuns("windows-smoke").some((run) =>
        run.includes("scripts/ci/windows-desktop-smoke.ps1"),
      ),
    ).toBe(true);

    for (const jobName of ["macos-smoke", "linux-smoke", "windows-smoke"]) {
      const joinedRuns = stepRuns(jobName).join("\n");
      expect(joinedRuns).not.toContain("verify-network-faults.mjs");
    }

    const releaseRuns = (workflow.jobs.release?.steps ?? [])
      .map((step) => step.run ?? "")
      .join("\n");
    expect(releaseRuns).toContain(
      "sha256sum -c macos-arm64.sha256 linux-x64.sha256 windows-setup.sha256",
    );

    const actionRuns = action.runs.steps
      .map((step) => step.run ?? "")
      .join("\n");
    expect(actionRuns).toContain("macos-arm64.sha256");
    expect(actionRuns).toContain("linux-x64.sha256");
    expect(actionRuns).toContain("windows-setup.sha256");

    const uploadPaths = action.runs.steps
      .map((step) => String(step.with?.path ?? ""))
      .filter(Boolean);
    expect(uploadPaths.some((p) => p.endsWith("/macos-arm64.sha256"))).toBe(
      true,
    );
    expect(uploadPaths.some((p) => p.endsWith("/linux-x64.sha256"))).toBe(true);
    expect(uploadPaths.some((p) => p.endsWith("/windows-setup.sha256"))).toBe(
      true,
    );
  });
});

describe("runPackagedInstallerPiSmoke", () => {
  it("runs security checks, loopback audit, Pi preparation, Pi RPC probe, and cleans up the installer", async () => {
    const dir = await makeTempDir("linger-installer-e2e-");
    const home = join(dir, "home");
    const installerEntry = join(dir, "fake-installer.mjs");
    const extension = join(dir, "pi-mcp.mjs");
    const piScript = join(dir, "fake-pi.cjs");
    const piArgsRecord = join(dir, "pi-args.json");
    const installerPidFile = join(dir, "installer.pid");

    await writeFile(extension, "export {};\n");
    await writeFile(
      installerEntry,
      `
        import http from "node:http";
        import { mkdir, writeFile } from "node:fs/promises";
        import { join } from "node:path";

        const homeIndex = process.argv.indexOf("--home");
        const smokeHome = process.argv[homeIndex + 1];
        const token = "B".repeat(43);
        const cookie = "linger_installer_session=smoke-cookie";
        const jobId = "11111111-2222-4333-8444-555555555555";
        let consumed = false;
        let origin = "";

        const server = http.createServer(async (req, res) => {
          const chunks = [];
          for await (const chunk of req) chunks.push(chunk);
          const raw = Buffer.concat(chunks).toString("utf8");
          const body = raw ? JSON.parse(raw) : {};

          if (req.url === "/api/instances" && req.method === "GET") {
            res.writeHead(req.headers.cookie === cookie ? 200 : 401, {
              "content-type": "application/json",
            });
            res.end(JSON.stringify({ items: [] }));
            return;
          }
          if (req.url === "/api/session" && req.method === "POST") {
            if (req.headers.origin !== origin) {
              res.writeHead(403, { "content-type": "application/json" });
              res.end(JSON.stringify({ code: "FORBIDDEN" }));
              return;
            }
            if (body.token !== token || consumed) {
              res.writeHead(401, { "content-type": "application/json" });
              res.end(JSON.stringify({ code: "UNAUTHORIZED" }));
              return;
            }
            consumed = true;
            res.setHeader("Set-Cookie", cookie + "; Path=/api; HttpOnly; SameSite=Strict");
            res.writeHead(200, { "content-type": "application/json" });
            res.end(JSON.stringify({ ok: true }));
            return;
          }
          if (req.url === "/api/jobs" && req.method === "POST") {
            if (req.headers.cookie !== cookie) {
              res.writeHead(401, { "content-type": "application/json" });
              res.end(JSON.stringify({ code: "UNAUTHORIZED" }));
              return;
            }
            res.writeHead(202, { "content-type": "application/json" });
            res.end(JSON.stringify({ id: jobId, state: "succeeded" }));
            return;
          }
          res.writeHead(404, { "content-type": "application/json" });
          res.end(JSON.stringify({ code: "NOT_FOUND" }));
        });

        server.listen(0, "127.0.0.1", async () => {
          const { port } = server.address();
          origin = "http://127.0.0.1:" + port;
          await writeFile(${JSON.stringify(installerPidFile)}, String(process.pid));
          const launcherDir = join(smokeHome, "installer");
          await mkdir(launcherDir, { recursive: true });
          await writeFile(
            join(launcherDir, "launch.html"),
            '<a href="' + origin + '/#token=' + token + '">Open</a>',
          );
        });
      `,
    );

    await writeFile(
      piScript,
      `
        const fs = require("node:fs");
        const readline = require("node:readline");
        fs.writeFileSync(${JSON.stringify(piArgsRecord)}, JSON.stringify(process.argv.slice(2)));
        const lines = readline.createInterface({ input: process.stdin });
        lines.on("line", (line) => {
          const { id, type } = JSON.parse(line);
          console.log(JSON.stringify({
            id,
            type: "response",
            command: type,
            success: true,
            data: type === "get_commands" ? { commands: [{ name: "mcp", source: "extension" }] } : {},
          }));
        });
      `,
    );

    let bundledPi: string;
    if (process.platform === "win32") {
      bundledPi = join(dir, "pi.cmd");
      await writeFile(
        bundledPi,
        `@echo off\r\n"${process.execPath}" "${piScript}" %*\r\n`,
      );
    } else {
      bundledPi = join(dir, "pi");
      await writeFile(
        bundledPi,
        `#!/bin/sh\nexec "${process.execPath}" "${piScript}" "$@"\n`,
      );
      await chmod(bundledPi, 0o755);
    }

    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      await runPackagedInstallerPiSmoke({
        nodeExecutable: process.execPath,
        installerEntry,
        home,
        bundledPi,
        extension,
        platform: process.platform,
        prepTimeoutMs: 15_000,
      });
    } finally {
      logSpy.mockRestore();
    }

    const piArgs = JSON.parse(await readFile(piArgsRecord, "utf8")) as string[];
    expect(piArgs).toContain("--extension");
    expect(piArgs).toContain(extension);
    expect(piArgs).toContain("--tools");
    expect(piArgs).toContain(piToolsForPlatform(process.platform));

    const installerPid = Number(
      (await readFile(installerPidFile, "utf8")).trim(),
    );
    expect(() => process.kill(installerPid, 0)).toThrow();
  });
});

describe("isDirectRun", () => {
  it("matches direct, relative, symlinked, and win32 case-insensitive paths while rejecting empty or non-matching args", async () => {
    const dir = await makeTempDir("linger-direct-run-");
    const realDir = join(dir, "real");
    await mkdir(realDir, { recursive: true });
    const entryFile = join(realDir, "entry.mjs");
    await writeFile(entryFile, "export {};\n");
    const metaUrl = pathToFileURL(realpathSync(entryFile)).href;

    expect(isDirectRun(metaUrl, entryFile)).toBe(true);

    const posixSmokePath = join(
      dirname(fileURLToPath(import.meta.url)),
      "posix-desktop-smoke.mjs",
    );
    const relativeSmokePath = relative(process.cwd(), posixSmokePath);
    expect(isAbsolute(relativeSmokePath)).toBe(false);
    expect(
      isDirectRun(pathToFileURL(posixSmokePath).href, relativeSmokePath),
    ).toBe(true);

    if (process.platform !== "win32") {
      const symlinkDir = join(dir, "linked");
      await symlink(realDir, symlinkDir);
      const symlinkEntry = join(symlinkDir, "entry.mjs");
      expect(isDirectRun(metaUrl, symlinkEntry)).toBe(true);
      expect(isDirectRun(pathToFileURL(symlinkEntry).href, entryFile)).toBe(
        true,
      );
    }

    expect(isDirectRun(metaUrl)).toBe(false);
    expect(isDirectRun(metaUrl, null)).toBe(false);
    expect(isDirectRun(metaUrl, "")).toBe(false);
    expect(isDirectRun(metaUrl, "   ")).toBe(false);
    expect(isDirectRun(metaUrl, join(realDir, "other.mjs"))).toBe(false);
    expect(isDirectRun(metaUrl, join(dir, "nonexistent.mjs"))).toBe(false);

    // Use a non-existent path so realpath falls back to path.resolve and keeps
    // exact casing even on case-insensitive filesystems such as macOS APFS.
    const syntheticPath = join(dir, "MixedCaseDir", "SmokeEntry.mjs");
    const syntheticUrl = pathToFileURL(syntheticPath).href;
    expect(
      isDirectRun(syntheticUrl, syntheticPath.toLowerCase(), "win32"),
    ).toBe(true);
    expect(
      isDirectRun(syntheticUrl, syntheticPath.toLowerCase(), "linux"),
    ).toBe(false);
  });

  it("executes posix-desktop-smoke.mjs main() when invoked through a symlinked directory", async () => {
    if (process.platform === "win32") return;
    const dir = await makeTempDir("linger-posix-smoke-symlink-");
    const symlinkDir = join(dir, "ci-link");
    const ciDir = dirname(fileURLToPath(import.meta.url));
    await symlink(ciDir, symlinkDir);

    const result = spawnSync(
      process.execPath,
      [join(symlinkDir, "posix-desktop-smoke.mjs"), "--target", "invalid"],
      { encoding: "utf8" },
    );
    expect(result.error).toBeUndefined();
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain(
      "Expected --target darwin-arm64 or linux-x64, got invalid",
    );
  });
});
