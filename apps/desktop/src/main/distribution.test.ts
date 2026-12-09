import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import {
  mkdir,
  mkdtemp,
  readFile,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { validateToolSource } from "@linger/local-installation/localmodels-tool";
import {
  validateNativeSearchTools,
  validateNativeSource,
  validateNativeVoiceTools,
} from "@linger/local-installation/native-dependencies";
import { afterEach, describe, expect, it } from "vitest";

import { resolveDistributionFile } from "../../scripts/build-steps.mjs";
import {
  BUNDLED_LOCALMODELS_KIT_FILENAME,
  BUNDLED_LOCALMODELS_RUNTIME_FILENAME,
  stageBundledLocalmodelsKit,
} from "../../scripts/stage-bundled-localmodels-kit.mjs";

// The tracked distribution/<target>.json that build.mjs puts beside the
// bundled installer.
const desktop = fileURLToPath(new URL("../..", import.meta.url));
const read = (target: string) =>
  JSON.parse(
    readFileSync(path.join(desktop, "distribution", `${target}.json`), "utf8"),
  ) as {
    platform: string;
    arch: string;
    localmodelsTool: {
      version?: string;
      url: string;
      sha256: string;
      sourceCommit: string;
      runtimeVersions: Record<string, string>;
      runtimeBaselines: Record<string, string>;
    };
    nativeSources: unknown[];
    voiceTools: unknown[];
    searchTools: unknown[];
  };

// The localmodels release scripts/installs/stack.sh and stack.ps1 pin; the
// installer pins the same one by convention.
const stack = readFileSync(
  path.join(desktop, "../../scripts/installs/stack.sh"),
  "utf8",
);
const stackPs1 = readFileSync(
  path.join(desktop, "../../scripts/installs/stack.ps1"),
  "utf8",
);
const pin = (name: string) =>
  new RegExp(`^${name}='([^']+)'\\r?$`, "m").exec(stack)?.[1];
const ps1Pin = (name: string) =>
  new RegExp(`^\\$${name} = '([^']+)'\\r?$`, "m").exec(stackPs1)?.[1];
// The release pins a Runtime set as `claude=2.1.311 codex=0.171.0 pi=1.5.2`.
const runtimes = (name: string) =>
  Object.fromEntries(
    (pin(name) ?? "").split(" ").map((entry) => entry.split("=")),
  );

function parseStackKits(source: string): Record<string, string> {
  const block = /^\$StackKits = @\{\r?\n([\s\S]*?)^\}/m.exec(source)?.[1];
  if (!block) {
    throw new Error("Missing $StackKits block in scripts/installs/stack.ps1");
  }
  const kits: Record<string, string> = {};
  for (const match of block.matchAll(
    /^\s*'([a-z0-9-]+)'\s*=\s*'([^']+)'\r?$/gm,
  )) {
    const [, target, sha256] = match;
    if (target && sha256) kits[target] = sha256;
  }
  return kits;
}

function parseStackBootstrap(
  source: string,
): Record<string, Record<string, string>> {
  const block = /^\$StackBootstrap = @\{\r?\n([\s\S]*?)^\}/m.exec(source)?.[1];
  if (!block) {
    throw new Error(
      "Missing $StackBootstrap block in scripts/installs/stack.ps1",
    );
  }
  const bootstrap: Record<string, Record<string, string>> = {};
  for (const targetMatch of block.matchAll(
    /^\s*'([a-z0-9-]+)'\s*=\s*@\{\r?\n([\s\S]*?)^\s*\}\r?$/gm,
  )) {
    const [, target, body] = targetMatch;
    if (!target || !body) continue;
    const fields: Record<string, string> = {};
    for (const fieldMatch of body.matchAll(
      /^\s*([a-z_]+)\s*=\s*'([^']*)'\r?$/gm,
    )) {
      const [, key, val] = fieldMatch;
      if (key !== undefined && val !== undefined) fields[key] = val;
    }
    bootstrap[target] = fields;
  }
  return bootstrap;
}

const stackKits = parseStackKits(stackPs1);
const stackBootstrap = parseStackBootstrap(stackPs1);

describe("desktop distributions", () => {
  // Native installs need PostgreSQL and the voice tools for their target.
  // Every target bundles them beside the installer (build.mjs copies it), so they need no network.
  for (const [target, bundled] of [
    ["darwin-arm64", true],
    ["darwin-x64", true],
    ["linux-x64", true],
    ["win32-x64", true],
  ] as const)
    it(`pins ${target}`, () => {
      const value = read(target);
      expect(`${value.platform}-${value.arch}`).toBe(target);
      const sources = value.nativeSources.map((source) =>
        validateNativeSource(source, "/installer"),
      );
      expect(sources.map((source) => source.target)).toEqual([target]);
      expect(sources.map((source) => source.file !== undefined)).toEqual([
        bundled,
      ]);
      // Voice runs LiveKit and ffmpeg from the bundle, offline too.
      const voice = value.voiceTools.map((source) =>
        validateNativeVoiceTools(source, "/installer"),
      );
      expect(
        voice.map((source) => [source.target, source.file !== undefined]),
      ).toEqual([[target, true]]);
      // Search runs RustXNG from the bundle beside the native services.
      const search = value.searchTools.map((source) =>
        validateNativeSearchTools(source, "/installer"),
      );
      expect(
        search.map((source) => [source.target, source.file !== undefined]),
      ).toEqual([[target, true]]);
      const tool = validateToolSource(value.localmodelsTool);
      expect(ps1Pin("StackVersion")).toBe(pin("STACK_VERSION"));
      expect(ps1Pin("StackSourceCommit")).toBe(pin("STACK_SOURCE_COMMIT"));
      expect(ps1Pin("StackNpmVersion")).toBe(pin("STACK_NPM_VERSION"));
      expect(tool.version).toBe(pin("STACK_VERSION"));
      expect(tool.url.endsWith(`/${pin("STACK_VERSION")}/${target}.tgz`)).toBe(
        true,
      );
      expect(value.localmodelsTool.sourceCommit).toBe(
        pin("STACK_SOURCE_COMMIT"),
      );
      // The Daemon's Go tests check these against its Runtime minimums, so
      // they must be the pinned release's, not a hand-entered copy.
      expect(value.localmodelsTool.runtimeVersions).toEqual(
        runtimes("STACK_RUNTIMES"),
      );
      expect(value.localmodelsTool.runtimeBaselines).toEqual(
        runtimes("STACK_RUNTIME_BASELINES"),
      );
      const ps1Kit = stackKits[target];
      expect(ps1Kit).toBeTruthy();
      expect(tool.sha256).toBe(ps1Kit);
      const kit = pin(`STACK_KIT_${target.replace("-", "_")}`);
      if (kit) expect(tool.sha256).toBe(kit);
      const bootstrap = stackBootstrap[target];
      expect(bootstrap).toBeDefined();
      expect(tool.bytes).toBe(Number(bootstrap?.bytes));
      expect(tool.manifestSha256).toBe(bootstrap?.manifest);
      // The same kit as published on npm (and its China mirror), in the
      // stack's npm version; the pinned sha256 decides either way.
      const name = `localmodels-${target}`;
      const version = pin("STACK_NPM_VERSION");
      expect(tool.mirrors).toEqual([
        `https://registry.npmjs.org/@simplexai/${name}/-/${name}-${version}.tgz`,
        `https://cdn.npmmirror.com/packages/@simplexai/${name}/${version}/${name}-${version}.tgz`,
      ]);
      // Cross-check the shared Python runtime pin (npm-package-v2) against
      // stack.ps1 so a bump cannot leave a stale runtime block on any target.
      const rtPackage = bootstrap?.rt_package;
      const rtVersion = bootstrap?.rt_version;
      expect(rtPackage).toBeTruthy();
      expect(rtVersion).toBeTruthy();
      expect(tool.pythonRuntime).toBeDefined();
      const rtName = rtPackage!.replace(/^@simplexai\//, "");
      expect(tool.pythonRuntime).toEqual({
        package: rtPackage,
        version: rtVersion,
        url: `https://releases.heylinger.com/cli/localmodels/python/${rtVersion}/${target}.tgz`,
        mirrors: [
          `https://registry.npmjs.org/${rtPackage}/-/${rtName}-${rtVersion}.tgz`,
          `https://cdn.npmmirror.com/packages/${rtPackage}/${rtVersion}/${rtName}-${rtVersion}.tgz`,
        ],
        sha256: bootstrap?.rt_kit,
        bytes: Number(bootstrap?.rt_bytes),
        manifestSha256: bootstrap?.rt_manifest,
        python: bootstrap?.python,
      });
    });

  it("refuses ambiguous multi-target builds without LINGER_DESKTOP_DISTRIBUTION", () => {
    expect(resolveDistributionFile(desktop, ["darwin-arm64"], {})).toBe(
      path.join(desktop, "distribution", "darwin-arm64.json"),
    );
    expect(resolveDistributionFile(desktop, ["darwin-x64"], {})).toBe(
      path.join(desktop, "distribution", "darwin-x64.json"),
    );
    expect(() =>
      resolveDistributionFile(desktop, ["darwin-arm64", "darwin-x64"], {}),
    ).toThrow(/Multiple tracked distributions matched/);
    expect(
      resolveDistributionFile(desktop, ["darwin-arm64", "darwin-x64"], {
        LINGER_DESKTOP_DISTRIBUTION: "/custom/distribution.json",
      }),
    ).toBe("/custom/distribution.json");
  });
});

describe("stageBundledLocalmodelsKit", () => {
  const dirs: string[] = [];

  afterEach(async () => {
    await Promise.all(
      dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })),
    );
  });

  async function workspace() {
    const root = await mkdtemp(path.join(os.tmpdir(), "linger-bundled-kit-"));
    dirs.push(root);
    const kitDir = path.join(root, "kits");
    const installerDir = path.join(root, "dist", "installer");
    await mkdir(kitDir, { recursive: true });
    await mkdir(installerDir, { recursive: true });
    return { root, kitDir, installerDir };
  }

  it("stages a verified <target>.tgz as bundled-localmodels-kit.tgz", async () => {
    const { kitDir, installerDir } = await workspace();
    const payload = Buffer.from("fake-localmodels-kit-archive");
    const sha256 = createHash("sha256").update(payload).digest("hex");
    await writeFile(path.join(kitDir, "linux-x64.tgz"), payload);

    const staged = await stageBundledLocalmodelsKit({
      kitDir,
      distribution: {
        platform: "linux",
        arch: "x64",
        localmodelsTool: { sha256, bytes: payload.length },
      },
      installerDir,
    });

    const destination = path.join(
      installerDir,
      BUNDLED_LOCALMODELS_KIT_FILENAME,
    );
    expect(staged).toEqual({
      source: path.join(kitDir, "linux-x64.tgz"),
      destination,
      target: "linux-x64",
      bytes: payload.length,
      sha256,
    });
    expect(await readFile(destination)).toEqual(payload);
  });

  it("removes any stale bundled-localmodels-kit.tgz when LINGER_BUNDLED_LOCALMODELS_KIT_DIR is unset or empty", async () => {
    const { installerDir } = await workspace();
    const stale = path.join(installerDir, BUNDLED_LOCALMODELS_KIT_FILENAME);
    await writeFile(stale, "stale");

    expect(
      await stageBundledLocalmodelsKit({
        kitDir: undefined,
        distribution: undefined,
        installerDir,
      }),
    ).toBeNull();
    expect(existsSync(stale)).toBe(false);

    await writeFile(stale, "stale-2");
    expect(
      await stageBundledLocalmodelsKit({
        kitDir: "   ",
        distribution: undefined,
        installerDir,
      }),
    ).toBeNull();
    expect(existsSync(stale)).toBe(false);
  });

  it("fails closed when <target>.tgz is missing, mismatched, or a symlink", async () => {
    const { root, kitDir, installerDir } = await workspace();
    const payload = Buffer.from("expected-kit-bytes");
    const sha256 = createHash("sha256").update(payload).digest("hex");
    const dist = {
      platform: "darwin",
      arch: "arm64",
      localmodelsTool: { sha256, bytes: payload.length },
    };
    const destination = path.join(
      installerDir,
      BUNDLED_LOCALMODELS_KIT_FILENAME,
    );

    await expect(
      stageBundledLocalmodelsKit({
        kitDir,
        distribution: dist,
        installerDir,
      }),
    ).rejects.toThrow(/does not exist/i);
    expect(existsSync(destination)).toBe(false);

    // Wrong size.
    await writeFile(
      path.join(kitDir, "darwin-arm64.tgz"),
      Buffer.from("short"),
    );
    await expect(
      stageBundledLocalmodelsKit({
        kitDir,
        distribution: dist,
        installerDir,
      }),
    ).rejects.toThrow(/size mismatch/i);
    expect(existsSync(destination)).toBe(false);

    // Same size, wrong sha256.
    const tampered = Buffer.from(payload);
    tampered[0] = (tampered[0] ?? 0) ^ 0xff;
    await writeFile(path.join(kitDir, "darwin-arm64.tgz"), tampered);
    await expect(
      stageBundledLocalmodelsKit({
        kitDir,
        distribution: dist,
        installerDir,
      }),
    ).rejects.toThrow(/sha256 mismatch/i);
    expect(existsSync(destination)).toBe(false);

    // Symlink to valid file.
    if (process.platform !== "win32") {
      const real = path.join(root, "real.tgz");
      await writeFile(real, payload);
      await rm(path.join(kitDir, "darwin-arm64.tgz"));
      await symlink(real, path.join(kitDir, "darwin-arm64.tgz"));
      await expect(
        stageBundledLocalmodelsKit({
          kitDir,
          distribution: dist,
          installerDir,
        }),
      ).rejects.toThrow(/regular non-symlink/i);
      expect(existsSync(destination)).toBe(false);
    }

    // Missing resolved distribution when kitDir is set.
    await expect(
      stageBundledLocalmodelsKit({
        kitDir,
        distribution: undefined,
        installerDir,
      }),
    ).rejects.toThrow(/distribution\.json/i);
  });

  it("stages both kit and shared Python runtime archives for npm-package-v2 and cleans stale runtime copies", async () => {
    const { kitDir, installerDir } = await workspace();
    const kitPayload = Buffer.from("thin-kit-v2-bytes");
    const kitSha = createHash("sha256").update(kitPayload).digest("hex");
    const rtPayload = Buffer.from("shared-python-runtime-bytes");
    const rtSha = createHash("sha256").update(rtPayload).digest("hex");
    await writeFile(path.join(kitDir, "linux-x64.tgz"), kitPayload);
    await mkdir(path.join(kitDir, "runtimes"), { recursive: true });
    await writeFile(path.join(kitDir, "runtimes", "linux-x64.tgz"), rtPayload);

    const staged = await stageBundledLocalmodelsKit({
      kitDir,
      distribution: {
        platform: "linux",
        arch: "x64",
        localmodelsTool: {
          sha256: kitSha,
          bytes: kitPayload.length,
          pythonRuntime: { sha256: rtSha, bytes: rtPayload.length },
        },
      },
      installerDir,
    });
    const rtDest = path.join(
      installerDir,
      BUNDLED_LOCALMODELS_RUNTIME_FILENAME,
    );
    expect(staged?.pythonRuntime).toEqual({
      source: path.join(kitDir, "runtimes", "linux-x64.tgz"),
      destination: rtDest,
      target: "linux-x64",
      bytes: rtPayload.length,
      sha256: rtSha,
    });
    expect(await readFile(rtDest)).toEqual(rtPayload);

    // Switching back to a v1 distribution removes the stale runtime archive.
    await stageBundledLocalmodelsKit({
      kitDir,
      distribution: {
        platform: "linux",
        arch: "x64",
        localmodelsTool: { sha256: kitSha, bytes: kitPayload.length },
      },
      installerDir,
    });
    expect(existsSync(rtDest)).toBe(false);

    // Missing runtime archive fails closed for v2.
    await rm(path.join(kitDir, "runtimes", "linux-x64.tgz"));
    await expect(
      stageBundledLocalmodelsKit({
        kitDir,
        distribution: {
          platform: "linux",
          arch: "x64",
          localmodelsTool: {
            sha256: kitSha,
            bytes: kitPayload.length,
            pythonRuntime: { sha256: rtSha, bytes: rtPayload.length },
          },
        },
        installerDir,
      }),
    ).rejects.toThrow(/does not exist/i);
  });
});
