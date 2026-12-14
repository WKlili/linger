import { execFileSync } from "node:child_process";
import { createHash, generateKeyPairSync, verify } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, describe, expect, it } from "vitest";
import YAML from "yaml";

import {
  assembleManifestV3,
  buildShellSectionFromManifestV2,
  writeSignedManifestV3,
} from "../../apps/desktop/scripts/build-app-bundles.mjs";
import {
  collectBuiltBundles,
  formatUnifiedReleaseSummary,
  inspectLatestReleaseProbe,
  parseHttpApiJson,
  resolveUnifiedMinShellFromGit,
  resolveUnifiedMinShellVersion,
  verifyAndStageUnifiedBundleAssets,
} from "./unified-release-plan.mjs";

const REPO_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../..",
);
const tempDirs: string[] = [];

function makeTempDir(prefix = "unified-release-") {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("buildShellSectionFromManifestV2 & Schema 3 shell embedding", () => {
  it("converts Schema 2 manifest.json packages into Schema 3 shell.packages with download URLs and mirrors", () => {
    const manifestV2 = {
      schema: 2,
      version: "0.2.5",
      packages: {
        "darwin-arm64": {
          file: "Linger-0.2.5-macos-arm64.app.tar.gz",
          sha256: "a".repeat(64),
          size: 320_000_000,
        },
        "linux-x64": {
          file: "Linger-0.2.5-linux-x64.tar.gz",
          sha256: "b".repeat(64),
          size: 290_000_000,
        },
        "win32-x64": {
          file: "Linger-0.2.5-windows-x64-setup.exe",
          sha256: "c".repeat(64),
          size: 310_000_000,
        },
        "win32-x64-archive": {
          file: "Linger-0.2.5-windows-x64-portable.zip",
          sha256: "d".repeat(64),
          size: 350_000_000,
        },
      },
    };

    const shell = buildShellSectionFromManifestV2(
      manifestV2,
      "https://github.com/simplexai-labs/linger/releases/download/desktop-v0.2.5/",
      ["https://mirror.example.com/releases/desktop-v0.2.5"],
    );

    expect(shell.version).toBe("0.2.5");
    expect(shell.packages["darwin-arm64"]).toEqual({
      file: "Linger-0.2.5-macos-arm64.app.tar.gz",
      url: "https://github.com/simplexai-labs/linger/releases/download/desktop-v0.2.5/Linger-0.2.5-macos-arm64.app.tar.gz",
      mirrors: [
        "https://mirror.example.com/releases/desktop-v0.2.5/Linger-0.2.5-macos-arm64.app.tar.gz",
      ],
      sha256: "a".repeat(64),
      size: 320_000_000,
    });
    expect(shell.packages["win32-x64-archive"].url).toBe(
      "https://github.com/simplexai-labs/linger/releases/download/desktop-v0.2.5/Linger-0.2.5-windows-x64-portable.zip",
    );
  });

  it("embeds shell section into assembled Schema 3 app-manifest.json via CLI --shell-manifest", () => {
    const dir = makeTempDir("assemble-shell-");
    const planPath = path.join(dir, "plan.json");
    const builtPath = path.join(dir, "built.json");
    const shellManifestPath = path.join(dir, "manifest.json");
    const outDir = path.join(dir, "out");

    const plan = {
      nativeDepsHash: "n".repeat(64),
      bundles: {
        web: { arch: "noarch", action: "BUILD", inputHash: "1".repeat(64) },
        backend: {
          arch: "per-target",
          action: "BUILD",
          inputHash: "2".repeat(64),
        },
        "node-native-deps": {
          arch: "per-target",
          action: "BUILD",
          inputHash: "3".repeat(64),
        },
      },
    };
    const mkTarget = (bundleId: string) =>
      Object.fromEntries(
        ["darwin-arm64", "win32-x64", "linux-x64"].map((target) => [
          target,
          {
            artifactId: `${bundleId}-${target}-1234567890ab`,
            fileName: `${bundleId}-${target}-1234567890ab.tar.zst`,
            sha256: "e".repeat(64),
            size: 1024,
            uncompressedSize: 2048,
            signed: target === "darwin-arm64" ? "developer-id" : "none",
          },
        ]),
      );
    const built = {
      web: {
        artifactId: "web-1234567890ab",
        fileName: "web-1234567890ab.tar.zst",
        sha256: "f".repeat(64),
        size: 512,
        uncompressedSize: 1024,
      },
      backend: mkTarget("backend"),
      "node-native-deps": mkTarget("node-native-deps"),
    };
    const manifestV2 = {
      schema: 2,
      version: "0.2.5",
      packages: {
        "darwin-arm64": {
          file: "Linger-0.2.5-macos-arm64.app.tar.gz",
          sha256: "a".repeat(64),
          size: 100,
        },
        "linux-x64": {
          file: "Linger-0.2.5-linux-x64.tar.gz",
          sha256: "b".repeat(64),
          size: 200,
        },
        "win32-x64": {
          file: "Linger-0.2.5-windows-x64-setup.exe",
          sha256: "c".repeat(64),
          size: 300,
        },
      },
    };
    writeFileSync(planPath, JSON.stringify(plan));
    writeFileSync(builtPath, JSON.stringify(built));
    writeFileSync(shellManifestPath, JSON.stringify(manifestV2));

    execFileSync(
      process.execPath,
      [
        path.join(REPO_ROOT, "apps/desktop/scripts/build-app-bundles.mjs"),
        "--mode",
        "assemble-manifest",
        "--version",
        "0.2.5",
        "--channel",
        "stable",
        "--plan",
        planPath,
        "--built",
        builtPath,
        "--shell-manifest",
        shellManifestPath,
        "--base-url",
        "https://github.com/simplexai-labs/linger/releases/download/desktop-v0.2.5",
        "--url-layout",
        "flat",
        "--min-shell",
        "0.2.5",
        "--out",
        outDir,
      ],
      { encoding: "utf8" },
    );

    const manifest = JSON.parse(
      readFileSync(path.join(outDir, "app-manifest.json"), "utf8"),
    );
    expect(manifest.schema).toBe(3);
    expect(manifest.shell.version).toBe("0.2.5");
    expect(manifest.shell.packages["darwin-arm64"].url).toBe(
      "https://github.com/simplexai-labs/linger/releases/download/desktop-v0.2.5/Linger-0.2.5-macos-arm64.app.tar.gz",
    );
    expect(manifest.bundles.web.artifact.url).toBe(
      "https://github.com/simplexai-labs/linger/releases/download/desktop-v0.2.5/web-1234567890ab.tar.zst",
    );
  });
});

describe("unified-release-plan: resolveUnifiedMinShellVersion", () => {
  it("honors explicit SemVer input and rejects invalid values", () => {
    expect(
      resolveUnifiedMinShellVersion({
        inputMinShell: "0.2.5",
        releaseVersion: "0.2.6",
      }),
    ).toEqual({
      minShellVersion: "0.2.5",
      reason: "explicit",
      shellRequiredFiles: [],
    });

    expect(() =>
      resolveUnifiedMinShellVersion({
        inputMinShell: "not-a-version",
        releaseVersion: "0.2.6",
      }),
    ).toThrow(/Invalid min_shell_version/);
  });

  it("sets minShellVersion to releaseVersion on initial baseline or missing baseline tag", () => {
    expect(
      resolveUnifiedMinShellVersion({
        inputMinShell: "auto",
        releaseVersion: "0.2.5",
        prevManifest: null,
      }),
    ).toEqual({
      minShellVersion: "0.2.5",
      reason: "initial-baseline",
      shellRequiredFiles: [],
    });

    expect(
      resolveUnifiedMinShellVersion({
        inputMinShell: "auto",
        releaseVersion: "0.2.6",
        prevManifest: { compat: { minShellVersion: "0.2.5" } },
        prevMinTagFound: false,
      }),
    ).toEqual({
      minShellVersion: "0.2.6",
      reason: "prev-min-tag-missing",
      shellRequiredFiles: [],
    });
  });

  it("inherits prevMinShell when only web/backend/docs/tests changed and bumps when shell files changed", () => {
    const inherited = resolveUnifiedMinShellVersion({
      inputMinShell: "auto",
      releaseVersion: "0.2.6",
      prevManifest: { compat: { minShellVersion: "0.2.5" } },
      changedFilesSincePrevMin: [
        "apps/web/src/features/rooms/room-shell.tsx",
        "apps/teamhub/internal/service/room.go",
        "apps/desktop/src/main/updater.test.ts",
        "docs/changelog/releases.json",
      ],
    });
    expect(inherited).toEqual({
      minShellVersion: "0.2.5",
      reason: "inherited",
      shellRequiredFiles: [],
    });

    const bumped = resolveUnifiedMinShellVersion({
      inputMinShell: "auto",
      releaseVersion: "0.2.7",
      prevManifest: { compat: { minShellVersion: "0.2.5" } },
      changedFilesSincePrevMin: [
        "apps/web/src/features/rooms/room-shell.tsx",
        "apps/desktop/src/main/tray.ts",
      ],
    });
    expect(bumped).toEqual({
      minShellVersion: "0.2.7",
      reason: "shell-changed",
      shellRequiredFiles: ["apps/desktop/src/main/tray.ts"],
    });
  });

  it("evaluates real git diff against desktop-v<prevMinShell>", () => {
    const repo = makeTempDir("unified-git-");
    const git = (...args: string[]) =>
      execFileSync("git", args, {
        cwd: repo,
        env: {
          ...process.env,
          GIT_AUTHOR_NAME: "Test",
          GIT_AUTHOR_EMAIL: "test@example.com",
          GIT_COMMITTER_NAME: "Test",
          GIT_COMMITTER_EMAIL: "test@example.com",
        },
        stdio: ["ignore", "pipe", "pipe"],
      });

    git("init");
    mkdirSync(path.join(repo, "apps/web/src"), { recursive: true });
    mkdirSync(path.join(repo, "apps/desktop/src/main"), { recursive: true });
    writeFileSync(
      path.join(repo, "apps/web/src/app.tsx"),
      "export const v = 1;\n",
    );
    writeFileSync(
      path.join(repo, "apps/desktop/src/main/tray.ts"),
      "export const tray = 1;\n",
    );
    git("add", ".");
    git("commit", "-m", "v0.2.5 baseline");
    git("tag", "desktop-v0.2.5");

    writeFileSync(
      path.join(repo, "apps/web/src/app.tsx"),
      "export const v = 2;\n",
    );
    git("add", ".");
    git("commit", "-m", "web only change");

    const webOnly = resolveUnifiedMinShellFromGit({
      repoRoot: repo,
      releaseVersion: "0.2.6",
      prevManifest: { compat: { minShellVersion: "0.2.5" } },
    });
    expect(webOnly.minShellVersion).toBe("0.2.5");
    expect(webOnly.reason).toBe("inherited");

    writeFileSync(
      path.join(repo, "apps/desktop/src/main/tray.ts"),
      "export const tray = 2;\n",
    );
    git("add", ".");
    git("commit", "-m", "shell tray change");

    const shellChanged = resolveUnifiedMinShellFromGit({
      repoRoot: repo,
      releaseVersion: "0.2.7",
      inputMinShell: " auto ",
      prevManifest: { compat: { minShellVersion: "0.2.5" } },
    });
    expect(shellChanged.minShellVersion).toBe("0.2.7");
    expect(shellChanged.reason).toBe("shell-changed");
    expect(shellChanged.shellRequiredFiles).toEqual([
      "apps/desktop/src/main/tray.ts",
    ]);
  });
});

describe("unified-release-plan: HTTP probe parsing, asset staging & summary", () => {
  it("parses redirected gh api --include responses even when release body contains blank lines", () => {
    const raw = [
      "HTTP/2 301 ",
      "location: https://api.github.com/repositories/1/releases/latest",
      "",
      "HTTP/2 200 ",
      "content-type: application/json",
      "",
      JSON.stringify({
        tag_name: "desktop-v0.2.5",
        body: "Paragraph 1\n\nParagraph 2",
        assets: [
          { name: "Linger-0.2.5-macos-arm64.dmg" },
          { name: "app-manifest.json" },
          { name: "app-manifest.json.sig" },
        ],
      }),
    ].join("\r\n");

    expect(parseHttpApiJson(raw).body).toBe("Paragraph 1\n\nParagraph 2");
    expect(inspectLatestReleaseProbe(raw)).toEqual({
      tag: "desktop-v0.2.5",
      hasManifest: true,
      hasSig: true,
    });
  });

  it("collects built descriptors, verifies signature & bundle SHA-256, and stages assets into release dir", async () => {
    const root = makeTempDir("stage-assets-");
    const inDir = path.join(root, "in");
    const manifestDir = path.join(root, "manifest");
    const releaseDir = path.join(root, "release");
    mkdirSync(path.join(inDir, "web/bundles/web"), { recursive: true });
    mkdirSync(path.join(inDir, "backend/bundles/backend"), { recursive: true });
    mkdirSync(path.join(inDir, "node-native-deps/bundles/node-native-deps"), {
      recursive: true,
    });
    mkdirSync(releaseDir, { recursive: true });

    const webBytes = Buffer.from("web-tar-zst-bytes");
    const webSha = createHash("sha256").update(webBytes).digest("hex");
    const webFile = "web-111111111111.tar.zst";
    writeFileSync(path.join(inDir, "web/bundles/web", webFile), webBytes);
    writeFileSync(
      path.join(inDir, "web/web.json"),
      JSON.stringify({
        artifactId: "web-111111111111",
        fileName: webFile,
        sha256: webSha,
        size: webBytes.length,
        uncompressedSize: 100,
      }),
    );

    for (const bundleId of ["backend", "node-native-deps"] as const) {
      for (const target of ["darwin-arm64", "win32-x64", "linux-x64"]) {
        const bytes = Buffer.from(`${bundleId}-${target}`);
        const sha = createHash("sha256").update(bytes).digest("hex");
        const fileName = `${bundleId}-${target}-222222222222.tar.zst`;
        writeFileSync(
          path.join(inDir, bundleId, "bundles", bundleId, fileName),
          bytes,
        );
        writeFileSync(
          path.join(inDir, bundleId, `${bundleId}-${target}.json`),
          JSON.stringify({
            artifactId: `${bundleId}-${target}-222222222222`,
            fileName,
            sha256: sha,
            size: bytes.length,
            uncompressedSize: 200,
            signed: target === "darwin-arm64" ? "developer-id" : "none",
          }),
        );
      }
    }

    const built = collectBuiltBundles(inDir);
    expect(built.web.filePath).toBe(
      path.join(inDir, "web/bundles/web", webFile),
    );
    expect(Object.keys(built.backend)).toEqual([
      "darwin-arm64",
      "win32-x64",
      "linux-x64",
    ]);

    const { privateKey, publicKey } = generateKeyPairSync("ed25519");
    const pubPem = publicKey.export({ type: "spki", format: "pem" }).toString();
    const privPem = privateKey
      .export({ type: "pkcs8", format: "pem" })
      .toString();
    const updateManifestTs = path.join(root, "update-manifest.ts");
    writeFileSync(
      updateManifestTs,
      `export const UPDATE_PUBLIC_KEY = \`${pubPem.trim()}\`;\n`,
    );

    const plan = {
      nativeDepsHash: "a".repeat(64),
      bundles: {
        web: { arch: "noarch", action: "BUILD", inputHash: "1".repeat(64) },
        backend: {
          arch: "per-target",
          action: "BUILD",
          inputHash: "2".repeat(64),
        },
        "node-native-deps": {
          arch: "per-target",
          action: "BUILD",
          inputHash: "3".repeat(64),
        },
      },
    };
    const manifest = assembleManifestV3({
      appVersion: "0.2.5",
      channel: "stable",
      compat: {
        minShellVersion: "0.2.5",
        minNativeDepsHash: plan.nativeDepsHash,
        runnerGatewayProtocol: 1,
        dbSchemaEpoch: 10,
        rollbackSafe: true,
      },
      shell: {
        version: "0.2.5",
        packages: {
          "darwin-arm64": {
            file: "Linger-0.2.5-macos-arm64.app.tar.gz",
            url: "https://github.com/simplexai-labs/linger/releases/download/desktop-v0.2.5/Linger-0.2.5-macos-arm64.app.tar.gz",
            sha256: "9".repeat(64),
            size: 123,
          },
        },
      },
      plan,
      builtArtifacts: built,
      baseUrl:
        "https://github.com/simplexai-labs/linger/releases/download/desktop-v0.2.5",
      urlLayout: "flat",
    });

    await writeSignedManifestV3(manifestDir, manifest, {
      privateKeyPem: privPem,
      expectedPublicKeyPem: pubPem,
    });
    writeFileSync(
      path.join(manifestDir, "manifest-summary.json"),
      JSON.stringify({
        appVersion: "0.2.5",
        channel: "stable",
        releaseId: manifest.releaseId,
        changedBundles: ["web", "backend", "node-native-deps"],
        inheritedBundles: [],
        filesToUpload: [
          {
            bundleId: "web",
            target: null,
            fileName: webFile,
            filePath: built.web.filePath,
            sha256: webSha,
            size: webBytes.length,
          },
        ],
      }),
    );

    const staged = verifyAndStageUnifiedBundleAssets({
      manifestDir,
      releaseDir,
      updateManifestTsPath: updateManifestTs,
      requireSignature: true,
    });

    expect(staged.stagedFiles).toEqual([
      "app-manifest.json",
      "manifest-summary.json",
      "app-manifest.json.sig",
      webFile,
    ]);
    expect(existsSync(path.join(releaseDir, "app-manifest.json"))).toBe(true);
    expect(existsSync(path.join(releaseDir, "app-manifest.json.sig"))).toBe(
      true,
    );
    expect(existsSync(path.join(releaseDir, webFile))).toBe(true);
    expect(
      verify(
        null,
        readFileSync(path.join(releaseDir, "app-manifest.json")),
        publicKey,
        Buffer.from(
          readFileSync(path.join(releaseDir, "app-manifest.json.sig"), "utf8"),
          "base64",
        ),
      ),
    ).toBe(true);

    const md = formatUnifiedReleaseSummary({
      manifest: staged.manifest,
      summary: staged.summary,
      tag: "desktop-v0.2.5",
      repo: "simplexai-labs/linger",
      minShellReason: "initial-baseline",
      publish: "true",
    });
    expect(md).toContain("desktop-v0.2.5");
    expect(md).toContain("initial-baseline");
    expect(md).toContain("Embedded Shell Packages");
    expect(md).toContain(webFile);

    const preMd = formatUnifiedReleaseSummary({
      manifest: { ...staged.manifest, shell: undefined, channel: "beta" },
      summary: staged.summary,
      tag: "app-v0.2.6-beta.1",
      repo: "simplexai-labs/linger",
      publish: "false",
    });
    expect(preMd).toContain("Prerelease 2+1 App Bundle Release");
    expect(preMd).not.toContain("Embedded Shell Packages");

    // Tampering with bundle bytes must fail closed.
    writeFileSync(built.web.filePath, Buffer.from("corrupted"));
    expect(() =>
      verifyAndStageUnifiedBundleAssets({
        manifestDir,
        releaseDir,
        updateManifestTsPath: updateManifestTs,
        requireSignature: true,
      }),
    ).toThrow(/SHA-256 mismatch/);
  });
});

describe("GitHub Actions workflow invariants for unified single release", () => {
  it("desktop-release.yml builds 3-OS installers and 2+1 bundles via shared composite action into one Release", () => {
    const wf = YAML.parse(
      readFileSync(
        path.join(REPO_ROOT, ".github/workflows/desktop-release.yml"),
        "utf8",
      ),
    );
    const action = YAML.parse(
      readFileSync(
        path.join(REPO_ROOT, ".github/actions/app-bundle-build/action.yml"),
        "utf8",
      ),
    );
    expect(action.runs.using).toBe("composite");
    expect(wf.on.push.tags).toEqual(["desktop-v*"]);
    expect(wf.on.workflow_dispatch.inputs.min_shell_version.default).toBe(
      "auto",
    );
    expect(wf.jobs["plan-bundles"]).toBeDefined();
    expect(wf.jobs["plan-bundles"].if).toContain("has_update_key == 'true'");
    for (const jobName of [
      "build-bundle-web",
      "build-bundle-backend",
      "build-bundle-node-native-deps",
    ]) {
      expect(
        wf.jobs[jobName].steps.some(
          (s: { uses?: string }) =>
            s.uses === "./.github/actions/app-bundle-build",
        ),
      ).toBe(true);
    }
    expect(wf.jobs.release.needs).toEqual(
      expect.arrayContaining([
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
      ]),
    );
  });

  it("app-release.yml is restricted to prerelease channels only, shares app-bundle-build, and has no app-v* push trigger", () => {
    const wf = YAML.parse(
      readFileSync(
        path.join(REPO_ROOT, ".github/workflows/app-release.yml"),
        "utf8",
      ),
    );
    expect(wf.on.push).toBeUndefined();
    expect(wf.on.workflow_dispatch.inputs.channel.options).toEqual([
      "auto",
      "beta",
      "canary",
    ]);
    for (const jobName of [
      "build-web",
      "build-backend",
      "build-node-native-deps",
    ]) {
      expect(
        wf.jobs[jobName].steps.some(
          (s: { uses?: string }) =>
            s.uses === "./.github/actions/app-bundle-build",
        ),
      ).toBe(true);
    }
  });
});
