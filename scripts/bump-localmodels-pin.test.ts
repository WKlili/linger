import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, statSync } from "node:fs";
import {
  copyFile,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";

import { afterEach, describe, expect, it } from "vitest";

import {
  parseArgs,
  pep440ToNpmVersion,
  runBump,
  validateReleasePayload,
} from "./bump-localmodels-pin.mjs";

const execFileAsync = promisify(execFile);
const repositoryRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
);
const bumpScriptPath = path.join(
  repositoryRoot,
  "scripts",
  "bump-localmodels-pin.mjs",
);
const syncScriptPath = path.join(
  repositoryRoot,
  "scripts",
  "sync-install-stack-pin.mjs",
);

const PINNED_FILES = [
  "apps/desktop/distribution/darwin-arm64.json",
  "apps/desktop/distribution/linux-x64.json",
  "apps/desktop/distribution/win32-x64.json",
  "scripts/installs/stack.sh",
  "scripts/installs/stack.ps1",
  "scripts/install/install.sh",
  "scripts/install/install.ps1",
  "scripts/installs/README.md",
  ".agents/skills/verify-linger/features/first-run-local-model-setup.md",
  ".agents/skills/verify-linger/features/local-models-and-byok.md",
  ".agents/skills/verify-linger/models-setup.spec.ts",
] as const;

const ALL_TARGETS = [
  "darwin-arm64",
  "darwin-x64",
  "linux-arm64",
  "linux-x64",
  "win32-x64",
] as const;

interface FixtureOptions {
  version: string;
  sourceCommit?: string;
  runtimeVersions?: Record<string, string>;
  runtimeBaselines?: Record<string, string>;
  darwinRuntimeVersion?: string;
}

interface GeneratedFixture {
  version: string;
  npmVersion: string;
  sourceCommit: string;
  release: Record<string, unknown>;
  releaseJsonText: string;
  stackShBytes: Buffer;
  stackPs1Bytes: Buffer;
  stackShSha256: string;
  stackPs1Sha256: string;
}

function sha256(input: string | Buffer): string {
  return createHash("sha256").update(input).digest("hex");
}

function fakeHash(seed: string): string {
  return sha256(`fixture:${seed}`);
}

function buildReleaseFixture(options: FixtureOptions): GeneratedFixture {
  const version = options.version;
  const npmVersion = pep440ToNpmVersion(version);
  const sourceCommit =
    options.sourceCommit ?? sha256(`commit:${version}`).slice(0, 40);
  const runtimeVersions = options.runtimeVersions ?? {
    antigravity: "1.5.21",
    claude: "2.1.330",
    codex: "0.172.0",
    pi: "1.5.3",
  };
  const runtimeBaselines = options.runtimeBaselines ?? {
    antigravity: "1.5.12",
    claude: "2.1.282",
    codex: "0.166.0",
    pi: "1.2.0",
  };

  const kits: Record<string, Record<string, unknown>> = {};
  const runtimes: Record<string, Record<string, unknown>> = {};
  const shBootstrapLines: string[] = [];
  const psKitsLines: string[] = [];
  const psBootstrapBlocks: string[] = [];

  for (let i = 0; i < ALL_TARGETS.length; i += 1) {
    const target = ALL_TARGETS[i]!;
    const isWin = target.startsWith("win32-");
    const pythonPath = isWin ? "python/python.exe" : "python/bin/python3.12";
    const kitSha = fakeHash(`kit:${version}:${target}`);
    const manifestSha = fakeHash(`manifest:${version}:${target}`);
    const inventorySha = fakeHash(`inventory:${version}:${target}`);
    const kitBytes = 2_300_000 + i * 11;

    const rtVersion =
      target === "darwin-arm64" && options.darwinRuntimeVersion
        ? options.darwinRuntimeVersion
        : `3.12.16-r20261026.h${fakeHash(`rtv:${target}`).slice(0, 12)}`;
    const rtPackage = `@simplexai/localmodels-python-${target}`;
    const rtName = rtPackage.replace(/^@simplexai\//, "");
    const rtSha = fakeHash(`rt:${rtVersion}:${target}`);
    const rtManifestSha = fakeHash(`rt-manifest:${rtVersion}:${target}`);
    const rtInventorySha = fakeHash(`rt-inventory:${rtVersion}:${target}`);
    const rtSourceSha = fakeHash(`rt-source:${rtVersion}:${target}`);
    const rtBytes = 11_500_000 + i * 1_000;
    const rtFiles = isWin ? 1050 : target.startsWith("linux-") ? 1206 : 1012;
    const rtEntries = isWin ? 1174 : target.startsWith("linux-") ? 1345 : 1135;

    kits[target] = {
      bootstrap: {
        entries: 360,
        files: 347,
        inventorySha256: inventorySha,
        moduleDir: "modules",
        python: pythonPath,
      },
      bytes: kitBytes,
      manifestSha256: manifestSha,
      pythonRuntime: {
        bytes: rtBytes,
        manifestSha256: rtManifestSha,
        package: rtPackage,
        python: pythonPath,
        sha256: rtSha,
        version: rtVersion,
      },
      sha256: kitSha,
      sourceCommit,
      url: `https://registry.npmjs.org/@simplexai/localmodels-${target}/-/localmodels-${target}-${npmVersion}.tgz`,
    };

    runtimes[target] = {
      bootstrap: {
        entries: rtEntries,
        files: rtFiles,
        inventorySha256: rtInventorySha,
        python: pythonPath,
      },
      bytes: rtBytes,
      cdnUrl: `https://releases.heylinger.com/cli/localmodels/python/${rtVersion}/${target}.tgz`,
      manifestSha256: rtManifestSha,
      package: rtPackage,
      pythonRelease: "20261026",
      pythonVersion: "3.12.16",
      sha256: rtSha,
      sourceSha256: rtSourceSha,
      url: `https://registry.npmjs.org/${rtPackage}/-/${rtName}-${rtVersion}.tgz`,
      version: rtVersion,
    };

    psKitsLines.push(`    '${target}' = '${kitSha}'`);
    psBootstrapBlocks.push(
      [
        `    '${target}' = @{`,
        `        manifest = '${manifestSha}'`,
        `        inventory = '${inventorySha}'`,
        `        bytes = '${kitBytes}'`,
        `        files = '347'`,
        `        entries = '360'`,
        `        python = '${pythonPath}'`,
        `        modules = 'modules'`,
        `        rt_package = '${rtPackage}'`,
        `        rt_version = '${rtVersion}'`,
        `        rt_py_version = '3.12.16'`,
        `        rt_py_release = '20261026'`,
        `        rt_source_sha = '${rtSourceSha}'`,
        `        rt_kit = '${rtSha}'`,
        `        rt_manifest = '${rtManifestSha}'`,
        `        rt_inventory = '${rtInventorySha}'`,
        `        rt_bytes = '${rtBytes}'`,
        `        rt_files = '${rtFiles}'`,
        `        rt_entries = '${rtEntries}'`,
        `    }`,
      ].join("\n"),
    );

    if (!isWin) {
      shBootstrapLines.push(
        `  ${target}) manifest='${manifestSha}'; inventory='${inventorySha}'; bytes='${kitBytes}'; files='347'; entries='360'; python='${pythonPath}'; modules='modules'; rt_package='${rtPackage}'; rt_version='${rtVersion}'; rt_py_version='3.12.16'; rt_py_release='20261026'; rt_source_sha='${rtSourceSha}'; rt_kit='${rtSha}'; rt_manifest='${rtManifestSha}'; rt_inventory='${rtInventorySha}'; rt_bytes='${rtBytes}'; rt_files='${rtFiles}'; rt_entries='${rtEntries}' ;;`,
      );
    }
  }

  const formatRuntimeAssignments = (map: Record<string, string>) =>
    Object.entries(map)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([k, v]) => `${k}=${v}`)
      .join(" ");

  const stackShText = [
    "#!/bin/sh",
    "set -eu",
    "",
    "# >>> release pin",
    `STACK_VERSION='${version}'`,
    `STACK_SOURCE_COMMIT='${sourceCommit}'`,
    `STACK_NPM_VERSION='${npmVersion}'`,
    `STACK_CAPABILITIES='{"library":"2.1"}'`,
    "# shellcheck disable=SC2034",
    `STACK_RUNTIMES='${formatRuntimeAssignments(runtimeVersions)}'`,
    "# shellcheck disable=SC2034",
    `STACK_RUNTIME_BASELINES='${formatRuntimeAssignments(runtimeBaselines)}'`,
    `STACK_KIT_darwin_arm64='${String(kits["darwin-arm64"]!.sha256)}'`,
    `STACK_KIT_darwin_x64='${String(kits["darwin-x64"]!.sha256)}'`,
    `STACK_KIT_linux_arm64='${String(kits["linux-arm64"]!.sha256)}'`,
    `STACK_KIT_linux_x64='${String(kits["linux-x64"]!.sha256)}'`,
    "# <<< release pin",
    "",
    "# >>> bootstrap targets",
    'case "$target" in',
    ...shBootstrapLines,
    "  *) exit 2 ;;",
    "esac",
    "# <<< bootstrap targets",
    "",
  ].join("\n");

  const stackPs1Text = [
    "Set-StrictMode -Version 3.0",
    "$ErrorActionPreference = 'Stop'",
    "",
    "# >>> release pin",
    `$StackVersion = '${version}'`,
    `$StackSourceCommit = '${sourceCommit}'`,
    `$StackNpmVersion = '${npmVersion}'`,
    "$StackKits = @{",
    ...psKitsLines,
    "}",
    "$StackBootstrap = @{",
    ...psBootstrapBlocks,
    "}",
    "# <<< release pin",
    "",
  ].join("\n");

  const stackShBytes = Buffer.from(stackShText, "utf8");
  const stackPs1Bytes = Buffer.from(stackPs1Text, "utf8");
  const stackShSha256 = sha256(stackShBytes);
  const stackPs1Sha256 = sha256(stackPs1Bytes);

  const release: Record<string, unknown> = {
    archiveLayout: "npm-package-v2",
    baseUrl: `https://releases.heylinger.com/cli/localmodels/${version}`,
    kits,
    launchers: {
      "stack.ps1": {
        bytes: stackPs1Bytes.length,
        schema: "localmodels.kit-location/v1",
        sha256: stackPs1Sha256,
        sourceCommit,
        targets: [...ALL_TARGETS],
        url: `https://cdn.jsdelivr.net/npm/@simplexai/localmodels@${npmVersion}/stack.ps1`,
        version,
      },
      "stack.sh": {
        bytes: stackShBytes.length,
        schema: "localmodels.kit-location/v1",
        sha256: stackShSha256,
        sourceCommit,
        targets: ALL_TARGETS.filter((t) => !t.startsWith("win32-")),
        url: `https://cdn.jsdelivr.net/npm/@simplexai/localmodels@${npmVersion}/stack.sh`,
        version,
      },
    },
    npmVersion,
    runtimeBaselines,
    runtimeVersions,
    runtimes,
    schemaVersion: 1,
    sourceCommit,
    version,
  };

  return {
    version,
    npmVersion,
    sourceCommit,
    release,
    releaseJsonText: `${JSON.stringify(release, null, 2)}\n`,
    stackShBytes,
    stackPs1Bytes,
    stackShSha256,
    stackPs1Sha256,
  };
}

describe("bump-localmodels-pin", () => {
  const tempDirs: string[] = [];
  const servers: http.Server[] = [];

  afterEach(async () => {
    await Promise.all(
      servers.splice(0).map(
        (server) =>
          new Promise<void>((resolve) => {
            server.close(() => resolve());
          }),
      ),
    );
    await Promise.all(
      tempDirs
        .splice(0)
        .map((dir) => rm(dir, { recursive: true, force: true })),
    );
  });

  async function makeTempDir(prefix: string): Promise<string> {
    const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  async function createClonedPinRepo(): Promise<string> {
    const root = await makeTempDir("linger-pin-repo-");
    for (const rel of PINNED_FILES) {
      const src = path.join(repositoryRoot, rel);
      const dst = path.join(root, rel);
      await mkdir(path.dirname(dst), { recursive: true });
      await copyFile(src, dst);
      const srcMode = statSync(src).mode & 0o777;
      chmodSync(dst, srcMode);
    }
    return root;
  }

  async function writeFixtureDir(
    fixture: GeneratedFixture,
    nested = true,
  ): Promise<string> {
    const baseDir = await makeTempDir("linger-pin-fixture-");
    const targetDir = nested ? path.join(baseDir, fixture.version) : baseDir;
    await mkdir(targetDir, { recursive: true });
    await Promise.all([
      writeFile(
        path.join(targetDir, "release.json"),
        fixture.releaseJsonText,
        "utf8",
      ),
      writeFile(path.join(targetDir, "stack.sh"), fixture.stackShBytes),
      writeFile(path.join(targetDir, "stack.ps1"), fixture.stackPs1Bytes),
    ]);
    return baseDir;
  }

  async function snapshotFiles(root: string): Promise<Map<string, Buffer>> {
    const entries = await Promise.all(
      PINNED_FILES.map(
        async (rel) => [rel, await readFile(path.join(root, rel))] as const,
      ),
    );
    return new Map(entries);
  }

  function makeIo() {
    let out = "";
    let err = "";
    return {
      stdout: (text: string) => {
        out += text;
      },
      stderr: (text: string) => {
        err += text;
      },
      getOut: () => out,
      getErr: () => err,
    };
  }

  it("maps PEP 440 versions to npm semver and rejects invalid inputs", () => {
    expect(pep440ToNpmVersion("0.2.3")).toBe("0.2.3");
    expect(pep440ToNpmVersion("0.2.4rc7")).toBe("0.2.4-rc.7");
    expect(pep440ToNpmVersion("0.3.0a1")).toBe("0.3.0-alpha.1");
    expect(pep440ToNpmVersion("0.3.0b2")).toBe("0.3.0-beta.2");
    expect(pep440ToNpmVersion("0.1.0.dev113")).toBe("0.1.0-dev.113");

    expect(() => pep440ToNpmVersion("0.2.4-rc.7")).toThrow(/0\.2\.4rc7/);
    expect(() => pep440ToNpmVersion("0.1.0-dev.113")).toThrow(
      /0\.1\.0\.dev113/,
    );
    expect(() => pep440ToNpmVersion("../0.2.3")).toThrow(/Invalid/);
    expect(() => pep440ToNpmVersion("01.2.3")).toThrow(/Invalid/);
    expect(() => pep440ToNpmVersion("0.2")).toThrow(/Invalid/);
  });

  it("parses CLI options and rejects invalid flag combinations", () => {
    expect(parseArgs(["--version", "0.2.3", "--dry-run"])).toMatchObject({
      version: "0.2.3",
      dryRun: true,
      check: false,
    });
    expect(parseArgs(["--check"])).toMatchObject({
      check: true,
      version: undefined,
    });
    expect(parseArgs(["--check", "--version=0.2.4rc7"])).toMatchObject({
      check: true,
      version: "0.2.4rc7",
    });
    expect(() => parseArgs([])).toThrow(/Pass --version/);
    expect(() =>
      parseArgs(["--dry-run", "--check", "--version", "0.2.3"]),
    ).toThrow(/cannot be combined/);
    expect(() => parseArgs(["--unknown"])).toThrow(/Unknown option/);
  });

  it("updates all 11 pinned files deterministically, preserves permissions, and is idempotent", async () => {
    const repoRoot = await createClonedPinRepo();
    const fixture = buildReleaseFixture({
      version: "0.2.4rc7",
      darwinRuntimeVersion: "3.12.16-r20261101.haabbccddeeff",
    });
    const fixtureDir = await writeFixtureDir(fixture);

    const gatesCalled: string[] = [];
    const io1 = makeIo();
    const first = await runBump(
      {
        version: "0.2.4rc7",
        dryRun: false,
        check: false,
        fixtureDir,
        root: repoRoot,
        skipGates: true,
        help: false,
      },
      {
        stdout: io1.stdout,
        stderr: io1.stderr,
        runCommand: (cmd: string) => gatesCalled.push(cmd),
      },
    );

    expect(first.exitCode).toBe(0);
    expect(first.changedFiles).toEqual([...PINNED_FILES]);
    expect(gatesCalled).toEqual([]);

    for (const target of ["darwin-arm64", "linux-x64", "win32-x64"] as const) {
      const dist = JSON.parse(
        await readFile(
          path.join(
            repoRoot,
            "apps",
            "desktop",
            "distribution",
            `${target}.json`,
          ),
          "utf8",
        ),
      ) as {
        platform: string;
        arch: string;
        localmodelsTool: {
          version: string;
          url: string;
          mirrors: string[];
          sha256: string;
          bytes: number;
          sourceCommit: string;
          manifestSha256: string;
          pythonRuntime: {
            package: string;
            version: string;
            url: string;
            mirrors: string[];
            sha256: string;
            bytes: number;
            manifestSha256: string;
            python: string;
          };
          runtimeVersions: Record<string, string>;
          runtimeBaselines: Record<string, string>;
        };
        nativeSources: unknown[];
        voiceTools: unknown[];
      };

      const expectedKit = (
        fixture.release.kits as Record<string, Record<string, unknown>>
      )[target]!;
      const expectedRt = expectedKit.pythonRuntime as Record<string, unknown>;
      expect(dist.localmodelsTool.version).toBe("0.2.4rc7");
      expect(dist.localmodelsTool.url).toBe(
        `https://releases.heylinger.com/cli/localmodels/0.2.4rc7/${target}.tgz`,
      );
      expect(dist.localmodelsTool.mirrors).toEqual([
        `https://registry.npmjs.org/@simplexai/localmodels-${target}/-/localmodels-${target}-0.2.4-rc.7.tgz`,
        `https://cdn.npmmirror.com/packages/@simplexai/localmodels-${target}/0.2.4-rc.7/localmodels-${target}-0.2.4-rc.7.tgz`,
      ]);
      expect(dist.localmodelsTool.sha256).toBe(expectedKit.sha256);
      expect(dist.localmodelsTool.bytes).toBe(expectedKit.bytes);
      expect(dist.localmodelsTool.sourceCommit).toBe(fixture.sourceCommit);
      expect(dist.localmodelsTool.manifestSha256).toBe(
        expectedKit.manifestSha256,
      );
      expect(dist.localmodelsTool.pythonRuntime.version).toBe(
        expectedRt.version,
      );
      expect(dist.localmodelsTool.pythonRuntime.sha256).toBe(expectedRt.sha256);
      expect(dist.localmodelsTool.runtimeVersions).toEqual(
        fixture.release.runtimeVersions,
      );
      expect(dist.localmodelsTool.runtimeBaselines).toEqual(
        fixture.release.runtimeBaselines,
      );
      expect(dist.nativeSources.length).toBeGreaterThan(0);
      expect(dist.voiceTools.length).toBeGreaterThan(0);
    }

    expect(
      await readFile(path.join(repoRoot, "scripts/installs/stack.sh")),
    ).toEqual(fixture.stackShBytes);
    expect(
      await readFile(path.join(repoRoot, "scripts/installs/stack.ps1")),
    ).toEqual(fixture.stackPs1Bytes);

    if (process.platform !== "win32") {
      expect(
        statSync(path.join(repoRoot, "scripts/installs/stack.sh")).mode & 0o111,
      ).not.toBe(0);
      expect(
        statSync(path.join(repoRoot, "scripts/install/install.sh")).mode &
          0o111,
      ).not.toBe(0);
    }

    const installSh = await readFile(
      path.join(repoRoot, "scripts/install/install.sh"),
      "utf8",
    );
    expect(installSh).toContain("STACK_PIN_NPM_VERSION='0.2.4-rc.7'");
    expect(installSh).toContain(`STACK_PIN_SHA256='${fixture.stackShSha256}'`);

    const installPs1 = await readFile(
      path.join(repoRoot, "scripts/install/install.ps1"),
      "utf8",
    );
    expect(installPs1).toContain("$script:StackPinNpmVersion = '0.2.4-rc.7'");
    expect(installPs1).toContain(
      `$script:StackPinSha256 = '${fixture.stackPs1Sha256}'`,
    );

    const readme = await readFile(
      path.join(repoRoot, "scripts/installs/README.md"),
      "utf8",
    );
    expect(readme).toContain(
      "https://cdn.jsdelivr.net/npm/@simplexai/localmodels@0.2.4-rc.7/stack.sh",
    );
    expect(readme).toContain(
      "https://releases.heylinger.com/cli/localmodels/0.2.4rc7/stack.sh",
    );
    expect(readme).toContain(
      "https://cdn.jsdelivr.net/npm/@simplexai/localmodels@0.2.4-rc.7/stack.ps1",
    );
    expect(readme).toContain(
      "https://releases.heylinger.com/cli/localmodels/0.2.4rc7/stack.ps1",
    );

    const firstRunDoc = await readFile(
      path.join(
        repoRoot,
        ".agents/skills/verify-linger/features/first-run-local-model-setup.md",
      ),
      "utf8",
    );
    expect(firstRunDoc).toContain("(`localmodelsTool` `0.2.4rc7`)");

    const localModelsDoc = await readFile(
      path.join(
        repoRoot,
        ".agents/skills/verify-linger/features/local-models-and-byok.md",
      ),
      "utf8",
    );
    expect(localModelsDoc).toContain("currently pinned at `0.2.4rc7`");
    expect(localModelsDoc.match(/pinned `0\.2\.4rc7`/g)?.length).toBe(3);

    const specText = await readFile(
      path.join(repoRoot, ".agents/skills/verify-linger/models-setup.spec.ts"),
      "utf8",
    );
    expect(specText).toContain(
      "localmodels kit 0.2.4rc7; run verify-models-setup-live.mjs",
    );

    // Existing sync-install-stack-pin.mjs must agree with the bumped repo.
    const { stdout: syncOut } = await execFileAsync(
      process.execPath,
      [syncScriptPath, "--check", "--root", repoRoot],
      { cwd: repositoryRoot, encoding: "utf8" },
    );
    expect(syncOut).toContain(
      "Verified install stack pins (0.2.4rc7 / 0.2.4-rc.7)",
    );

    // Second run must be strictly idempotent (zero changes).
    const beforeSecond = await snapshotFiles(repoRoot);
    const io2 = makeIo();
    const second = await runBump(
      {
        version: "0.2.4rc7",
        dryRun: false,
        check: false,
        fixtureDir,
        root: repoRoot,
        skipGates: true,
        help: false,
      },
      { stdout: io2.stdout, stderr: io2.stderr },
    );
    expect(second.exitCode).toBe(0);
    expect(second.changedFiles).toEqual([]);
    expect(io2.getOut()).toContain("0 updated, 11 unchanged");
    const afterSecond = await snapshotFiles(repoRoot);
    for (const rel of PINNED_FILES) {
      expect(afterSecond.get(rel)).toEqual(beforeSecond.get(rel));
    }

    // Both offline --check and --check --version must pass on the updated repo.
    const ioCheckOffline = makeIo();
    const offlineCheck = await runBump(
      {
        version: undefined,
        dryRun: false,
        check: true,
        root: repoRoot,
        skipGates: true,
        help: false,
      },
      { stdout: ioCheckOffline.stdout, stderr: ioCheckOffline.stderr },
    );
    expect(offlineCheck.exitCode).toBe(0);
    expect(ioCheckOffline.getOut()).toContain("0.2.4rc7 / 0.2.4-rc.7");

    const ioCheckVersion = makeIo();
    const versionCheck = await runBump(
      {
        version: "0.2.4rc7",
        dryRun: false,
        check: true,
        fixtureDir,
        root: repoRoot,
        skipGates: true,
        help: false,
      },
      { stdout: ioCheckVersion.stdout, stderr: ioCheckVersion.stderr },
    );
    expect(versionCheck.exitCode).toBe(0);
    expect(ioCheckVersion.getOut()).toContain(
      "Verified localmodels pins match 0.2.4rc7",
    );
  });

  it("reformats the Markdown pin table cleanly for longer versions such as 0.1.0.dev116", async () => {
    const repoRoot = await createClonedPinRepo();
    const fixture = buildReleaseFixture({ version: "0.1.0.dev116" });
    const fixtureDir = await writeFixtureDir(fixture);

    const io = makeIo();
    const result = await runBump(
      {
        version: "0.1.0.dev116",
        dryRun: false,
        check: false,
        fixtureDir,
        root: repoRoot,
        skipGates: true,
        help: false,
      },
      { stdout: io.stdout, stderr: io.stderr },
    );
    expect(result.exitCode).toBe(0);

    const doc = await readFile(
      path.join(
        repoRoot,
        ".agents/skills/verify-linger/features/local-models-and-byok.md",
      ),
      "utf8",
    );
    const tableLines = doc
      .split("\n")
      .filter((line) => line.startsWith("| "))
      .slice(0, 9);
    const widths = tableLines.map((line) => line.length);
    expect(new Set(widths).size).toBe(1);
    expect(doc).toContain("pinned `0.1.0.dev116`");
  });

  it("discovers and updates optional desktop targets such as darwin-x64 when present", async () => {
    const repoRoot = await createClonedPinRepo();
    const baseDarwin = JSON.parse(
      await readFile(
        path.join(repoRoot, "apps/desktop/distribution/darwin-arm64.json"),
        "utf8",
      ),
    ) as Record<string, unknown>;
    await writeFile(
      path.join(repoRoot, "apps/desktop/distribution/darwin-x64.json"),
      `${JSON.stringify({ ...baseDarwin, platform: "darwin", arch: "x64" }, null, 2)}\n`,
      "utf8",
    );

    const fixture = buildReleaseFixture({ version: "0.2.3" });
    const fixtureDir = await writeFixtureDir(fixture, false);
    const io = makeIo();
    const result = await runBump(
      {
        version: "0.2.3",
        dryRun: false,
        check: false,
        fixtureDir,
        root: repoRoot,
        skipGates: true,
        help: false,
      },
      { stdout: io.stdout, stderr: io.stderr },
    );
    expect(result.exitCode).toBe(0);
    expect(result.changedFiles).toContain(
      "apps/desktop/distribution/darwin-x64.json",
    );
    const darwinX64 = JSON.parse(
      await readFile(
        path.join(repoRoot, "apps/desktop/distribution/darwin-x64.json"),
        "utf8",
      ),
    ) as { localmodelsTool: { url: string; sha256: string } };
    expect(darwinX64.localmodelsTool.url).toBe(
      "https://releases.heylinger.com/cli/localmodels/0.2.3/darwin-x64.tgz",
    );
    expect(darwinX64.localmodelsTool.sha256).toBe(
      (fixture.release.kits as Record<string, Record<string, unknown>>)[
        "darwin-x64"
      ]!.sha256,
    );
  });

  it("reports planned changes in --dry-run without modifying any files on disk", async () => {
    const repoRoot = await createClonedPinRepo();
    const before = await snapshotFiles(repoRoot);
    const fixture = buildReleaseFixture({ version: "0.2.3" });
    const fixtureDir = await writeFixtureDir(fixture);

    const gatesCalled: string[] = [];
    const io = makeIo();
    const result = await runBump(
      {
        version: "0.2.3",
        dryRun: true,
        check: false,
        fixtureDir,
        root: repoRoot,
        skipGates: false,
        help: false,
      },
      {
        stdout: io.stdout,
        stderr: io.stderr,
        runCommand: (cmd: string) => gatesCalled.push(cmd),
      },
    );

    expect(result.exitCode).toBe(0);
    expect(result.changedFiles).toEqual([...PINNED_FILES]);
    expect(gatesCalled).toEqual([]);
    expect(io.getOut()).toContain("Dry-run summary: 11 to update, 0 unchanged");
    expect(io.getOut()).toContain(
      "would edit apps/desktop/distribution/darwin-arm64.json",
    );

    const after = await snapshotFiles(repoRoot);
    for (const rel of PINNED_FILES) {
      expect(after.get(rel)).toEqual(before.get(rel));
    }
  });

  it("verifies the live repository passes offline --check and tolerates CRLF stack scripts", async () => {
    const ioLive = makeIo();
    const liveResult = await runBump(
      {
        version: undefined,
        dryRun: false,
        check: true,
        root: repositoryRoot,
        skipGates: true,
        help: false,
      },
      { stdout: ioLive.stdout, stderr: ioLive.stderr },
    );
    expect(liveResult.exitCode).toBe(0);
    expect(ioLive.getOut()).toContain("Verified localmodels pins");

    // Simulate Windows core.autocrlf=true CRLF line endings on stack.sh / stack.ps1.
    const repoRoot = await createClonedPinRepo();
    for (const rel of [
      "scripts/installs/stack.sh",
      "scripts/installs/stack.ps1",
    ]) {
      const fullPath = path.join(repoRoot, rel);
      const text = await readFile(fullPath, "utf8");
      await writeFile(fullPath, text.replace(/\r?\n/g, "\r\n"), "utf8");
    }
    const ioCrlf = makeIo();
    const crlfResult = await runBump(
      {
        version: undefined,
        dryRun: false,
        check: true,
        root: repoRoot,
        skipGates: true,
        help: false,
      },
      { stdout: ioCrlf.stdout, stderr: ioCrlf.stderr },
    );
    expect(crlfResult.exitCode).toBe(0);
  });

  it("fails --check with clear diagnostics when any single pinned file drifts", async () => {
    const mutations: Array<{ file: string; mutate: (text: string) => string }> =
      [
        {
          file: "apps/desktop/distribution/darwin-arm64.json",
          mutate: (text) => text.replace(/"bytes": \d+/, '"bytes": 999'),
        },
        {
          file: "apps/desktop/distribution/linux-x64.json",
          mutate: (text) =>
            text.replace(
              /"sha256": "[0-9a-f]{64}"/,
              `"sha256": "${"0".repeat(64)}"`,
            ),
        },
        {
          file: "apps/desktop/distribution/win32-x64.json",
          mutate: (text) =>
            text.replace(/"version": "[^"]+"/, '"version": "0.1.9"'),
        },
        {
          file: "scripts/installs/stack.sh",
          mutate: (text) =>
            text.replace(/^STACK_VERSION='[^']+'/m, "STACK_VERSION='0.1.9'"),
        },
        {
          file: "scripts/installs/stack.ps1",
          mutate: (text) =>
            text.replace(
              /^\$StackVersion = '[^']+'/m,
              "$StackVersion = '0.1.9'",
            ),
        },
        {
          file: "scripts/install/install.sh",
          mutate: (text) =>
            text.replace(
              /^STACK_PIN_SHA256='[0-9a-f]{64}'/m,
              `STACK_PIN_SHA256='${"a".repeat(64)}'`,
            ),
        },
        {
          file: "scripts/install/install.ps1",
          mutate: (text) =>
            text.replace(
              /^\$script:StackPinNpmVersion = '[^']+'/m,
              "$script:StackPinNpmVersion = '0.1.9'",
            ),
        },
        {
          file: "scripts/installs/README.md",
          mutate: (text) =>
            text.replace(
              /https:\/\/releases\.heylinger\.com\/cli\/localmodels\/[^/\s]+\/stack\.sh/,
              "https://releases.heylinger.com/cli/localmodels/0.1.9/stack.sh",
            ),
        },
        {
          file: ".agents/skills/verify-linger/features/first-run-local-model-setup.md",
          mutate: (text) =>
            text.replace(
              /`localmodelsTool` `[^`]+`/,
              "`localmodelsTool` `0.1.9`",
            ),
        },
        {
          file: ".agents/skills/verify-linger/features/local-models-and-byok.md",
          mutate: (text) => text.replace(/pinned `[^`]+`/, "pinned `0.1.9`"),
        },
        {
          file: ".agents/skills/verify-linger/models-setup.spec.ts",
          mutate: (text) =>
            text.replace(
              /and localmodels kit [^\s;]+; run verify-models-setup-live\.mjs/,
              "and localmodels kit 0.1.9; run verify-models-setup-live.mjs",
            ),
        },
      ];

    for (const { file, mutate } of mutations) {
      const repoRoot = await createClonedPinRepo();
      const fullPath = path.join(repoRoot, file);
      const original = await readFile(fullPath, "utf8");
      const mutated = mutate(original);
      expect(mutated).not.toBe(original);
      await writeFile(fullPath, mutated, "utf8");

      const io = makeIo();
      const result = await runBump(
        {
          version: undefined,
          dryRun: false,
          check: true,
          root: repoRoot,
          skipGates: true,
          help: false,
        },
        { stdout: io.stdout, stderr: io.stderr },
      );
      expect(result.exitCode, `expected drift detection for ${file}`).toBe(1);
      expect(io.getErr()).toContain(file);
    }

    // --check --version <newVersion> against an older repo must also fail closed.
    const repoRoot = await createClonedPinRepo();
    const fixture = buildReleaseFixture({ version: "0.2.3" });
    const fixtureDir = await writeFixtureDir(fixture);
    const io = makeIo();
    const checkOther = await runBump(
      {
        version: "0.2.3",
        dryRun: false,
        check: true,
        fixtureDir,
        root: repoRoot,
        skipGates: true,
        help: false,
      },
      { stdout: io.stdout, stderr: io.stderr },
    );
    expect(checkOther.exitCode).toBe(1);
    expect(checkOther.driftedFiles.length).toBe(PINNED_FILES.length);
    expect(io.getErr()).toContain("Localmodels pin drift against 0.2.3");
  });

  it("fails closed with zero partial writes on malformed release payloads, hash mismatches, or network errors", async () => {
    const baseFixture = buildReleaseFixture({ version: "0.2.3" });

    // 1. Missing platform kit in release.json.
    const missingKitRelease = structuredClone(baseFixture.release) as {
      kits: Record<string, unknown>;
    };
    delete missingKitRelease.kits["win32-x64"];
    expect(() =>
      validateReleasePayload({
        version: "0.2.3",
        releaseJsonText: JSON.stringify(missingKitRelease),
        stackShBytes: baseFixture.stackShBytes,
        stackPs1Bytes: baseFixture.stackPs1Bytes,
      }),
    ).toThrow(/missing required kit "win32-x64"/);

    // 2. SHA-256 format mismatch in release.json.
    const badShaRelease = structuredClone(baseFixture.release) as {
      kits: Record<string, { sha256: string }>;
    };
    badShaRelease.kits["linux-x64"]!.sha256 = "not-a-sha256";
    expect(() =>
      validateReleasePayload({
        version: "0.2.3",
        releaseJsonText: JSON.stringify(badShaRelease),
        stackShBytes: baseFixture.stackShBytes,
        stackPs1Bytes: baseFixture.stackPs1Bytes,
      }),
    ).toThrow(
      /kits\.linux-x64\.sha256 must be a 64-char lowercase hex SHA-256/,
    );

    // 3. stack.sh embedded version mismatch.
    const wrongShBytes = Buffer.from(
      baseFixture.stackShBytes
        .toString("utf8")
        .replace("STACK_VERSION='0.2.3'", "STACK_VERSION='0.2.2'"),
      "utf8",
    );
    expect(() =>
      validateReleasePayload({
        version: "0.2.3",
        releaseJsonText: baseFixture.releaseJsonText,
        stackShBytes: wrongShBytes,
        stackPs1Bytes: baseFixture.stackPs1Bytes,
      }),
    ).toThrow(/STACK_VERSION "0\.2\.2" does not match "0\.2\.3"/);

    // 4. Unsupported archiveLayout.
    const legacyRelease = structuredClone(baseFixture.release) as {
      archiveLayout: string;
    };
    legacyRelease.archiveLayout = "npm-package-v1";
    expect(() =>
      validateReleasePayload({
        version: "0.2.3",
        releaseJsonText: JSON.stringify(legacyRelease),
        stackShBytes: baseFixture.stackShBytes,
        stackPs1Bytes: baseFixture.stackPs1Bytes,
      }),
    ).toThrow(/archiveLayout "npm-package-v1" is unsupported/);

    // 5. HTTP 404 leaves disk untouched.
    const repoRoot = await createClonedPinRepo();
    const before = await snapshotFiles(repoRoot);
    await expect(
      runBump(
        {
          version: "0.2.3",
          dryRun: false,
          check: false,
          baseUrl: "https://releases.heylinger.com/cli/localmodels",
          root: repoRoot,
          skipGates: true,
          help: false,
        },
        {
          fetchImpl: async () => new Response("Not Found", { status: 404 }),
        },
      ),
    ).rejects.toThrow(/HTTP 404/);

    // 6. Network error leaves disk untouched.
    await expect(
      runBump(
        {
          version: "0.2.3",
          dryRun: false,
          check: false,
          baseUrl: "https://releases.heylinger.com/cli/localmodels",
          root: repoRoot,
          skipGates: true,
          help: false,
        },
        {
          fetchImpl: async () => {
            throw new Error("ECONNRESET");
          },
        },
      ),
    ).rejects.toThrow(/ECONNRESET/);

    // 7. Insecure non-loopback HTTP base URL is rejected.
    await expect(
      runBump({
        version: "0.2.3",
        dryRun: false,
        check: false,
        baseUrl: "http://releases.example.com/cli/localmodels",
        root: repoRoot,
        skipGates: true,
        help: false,
      }),
    ).rejects.toThrow(/Refusing insecure --base-url/);

    // 8. A corrupted downstream file aborts planning before ANY earlier file is written.
    const fixtureDir = await writeFixtureDir(baseFixture);
    const specPath = path.join(
      repoRoot,
      ".agents/skills/verify-linger/models-setup.spec.ts",
    );
    await writeFile(specPath, "export const corrupted = true;\n", "utf8");
    const beforeCorrupted = await snapshotFiles(repoRoot);
    await expect(
      runBump({
        version: "0.2.3",
        dryRun: false,
        check: false,
        fixtureDir,
        root: repoRoot,
        skipGates: true,
        help: false,
      }),
    ).rejects.toThrow(/Expected 1 match\(es\) for .*models-setup\.spec\.ts/);

    const afterCorrupted = await snapshotFiles(repoRoot);
    for (const rel of PINNED_FILES) {
      expect(afterCorrupted.get(rel)).toEqual(beforeCorrupted.get(rel));
    }
    // Also confirm step 5/6 never altered the repo before step 8's explicit edit.
    expect(
      afterCorrupted.get("apps/desktop/distribution/darwin-arm64.json"),
    ).toEqual(before.get("apps/desktop/distribution/darwin-arm64.json"));
  });

  it("supports file:// base URLs, loopback HTTP CLI execution, and runs validation gates by default", async () => {
    const fixture = buildReleaseFixture({ version: "0.2.4rc7" });
    const fixtureDir = await writeFixtureDir(fixture, true);

    // 1. file:// base URL + default validation gate invocation.
    const fileRepoRoot = await createClonedPinRepo();
    const recordedGates: Array<{
      command: string;
      args: string[];
      cwd: string;
    }> = [];
    const io = makeIo();
    const fileResult = await runBump(
      {
        version: "0.2.4rc7",
        dryRun: false,
        check: false,
        baseUrl: pathToFileURL(fixtureDir).href,
        root: fileRepoRoot,
        skipGates: false,
        help: false,
      },
      {
        stdout: io.stdout,
        stderr: io.stderr,
        runCommand: (command: string, args: string[], cwd: string) => {
          recordedGates.push({ command, args, cwd });
        },
      },
    );
    expect(fileResult.exitCode).toBe(0);
    expect(recordedGates.map((g) => g.args.join(" "))).toEqual([
      expect.stringContaining("sync-install-stack-pin.mjs --check"),
      "--filter @linger/desktop exec vitest run src/main/distribution.test.ts",
      "test ./internal/provider/native -run TestDesktopKitInstallsRuntimesTheDaemonAccepts -count=1",
      expect.stringContaining("exec prettier --check"),
    ]);

    // Gate failures surface the failing gate name.
    await expect(
      runBump(
        {
          version: "0.2.4rc7",
          dryRun: false,
          check: false,
          fixtureDir,
          root: fileRepoRoot,
          skipGates: false,
          help: false,
        },
        {
          stdout: () => {},
          stderr: () => {},
          runCommand: () => {
            throw new Error("exit status 1");
          },
        },
      ),
    ).rejects.toThrow(
      /Validation gate "sync-install-stack-pin --check" failed/,
    );

    // 2. Real CLI execution against a private loopback HTTP server bound to port 0.
    const httpRepoRoot = await createClonedPinRepo();
    const server = http.createServer((req, res) => {
      if (req.url === "/cli/localmodels/0.2.4rc7/release.json") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(fixture.releaseJsonText);
        return;
      }
      if (req.url === "/cli/localmodels/0.2.4rc7/stack.sh") {
        res.writeHead(200, { "content-type": "text/plain" });
        res.end(fixture.stackShBytes);
        return;
      }
      if (req.url === "/cli/localmodels/0.2.4rc7/stack.ps1") {
        res.writeHead(200, { "content-type": "text/plain" });
        res.end(fixture.stackPs1Bytes);
        return;
      }
      res.writeHead(404);
      res.end("not found");
    });
    servers.push(server);
    await new Promise<void>((resolve) => {
      server.listen(0, "127.0.0.1", () => resolve());
    });
    const address = server.address();
    if (!address || typeof address === "string") {
      throw new Error("Expected TCP address");
    }
    const baseUrl = `http://127.0.0.1:${address.port}/cli/localmodels`;

    const { stdout: cliOut } = await execFileAsync(
      process.execPath,
      [
        bumpScriptPath,
        "--version",
        "0.2.4rc7",
        "--base-url",
        baseUrl,
        "--root",
        httpRepoRoot,
        "--skip-gates",
      ],
      { cwd: repositoryRoot, encoding: "utf8" },
    );
    expect(cliOut).toContain("Bumped localmodels pin to 0.2.4rc7");
    expect(cliOut).toContain("Summary: 11 updated, 0 unchanged");

    const { stdout: checkOut } = await execFileAsync(
      process.execPath,
      [
        bumpScriptPath,
        "--check",
        "--version",
        "0.2.4rc7",
        "--base-url",
        baseUrl,
        "--root",
        httpRepoRoot,
      ],
      { cwd: repositoryRoot, encoding: "utf8" },
    );
    expect(checkOut).toContain("Verified localmodels pins match 0.2.4rc7");
  });
});
