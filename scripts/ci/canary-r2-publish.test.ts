import { execFileSync } from "node:child_process";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import {
  buildR2UploadPlan,
  checkCanaryMigrations,
  checkPublishedVersionImmutability,
  collectChangesSinceLatestRelease,
  deriveCanaryPublicKey,
  fetchPublishedCanaryState,
  pruneOldCanaryR2Versions,
  refreshCanaryR2Portal,
  runCli,
  selectCanaryVersionsToPrune,
  stageCanaryR2Release,
  uploadCanaryR2Stage,
} from "./canary-r2-publish.mjs";
import { compareSemver } from "./changelog.mjs";

const temporary: string[] = [];

function folder() {
  const dir = mkdtempSync(path.join(tmpdir(), "canary-r2-test-"));
  temporary.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of temporary.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function createAssetsFixture(version = "0.2.4-canary.1") {
  const dir = folder();
  const files = {
    [`Linger-Canary-${version}-macos-arm64.dmg`]: "dmg-bytes",
    [`Linger-Canary-${version}-macos-arm64.app.tar.gz`]: "app-tar-bytes",
    [`Linger-Canary-${version}-windows-x64-setup.exe`]: "setup-exe-bytes",
    [`Linger-Canary-${version}-windows-x64-portable.zip`]: "portable-zip-bytes",
    [`Linger-Canary-${version}-linux-x64.tar.gz`]: "linux-tar-bytes",
  };
  const { privateKey } = generateKeyPairSync("ed25519");
  for (const [name, content] of Object.entries(files)) {
    writeFileSync(path.join(dir, name), content);
  }
  const manifestObj = {
    schema: 2,
    version,
    packages: {
      "darwin-arm64": {
        file: `Linger-Canary-${version}-macos-arm64.app.tar.gz`,
        sha256: createHash("sha256").update("app-tar-bytes").digest("hex"),
        size: "app-tar-bytes".length,
      },
      "win32-x64": {
        file: `Linger-Canary-${version}-windows-x64-setup.exe`,
        sha256: createHash("sha256").update("setup-exe-bytes").digest("hex"),
        size: "setup-exe-bytes".length,
      },
      "linux-x64": {
        file: `Linger-Canary-${version}-linux-x64.tar.gz`,
        sha256: createHash("sha256").update("linux-tar-bytes").digest("hex"),
        size: "linux-tar-bytes".length,
      },
    },
  };
  const manifestBytes = Buffer.from(
    `${JSON.stringify(manifestObj, null, 2)}\n`,
  );
  const sig = `${sign(null, manifestBytes, privateKey).toString("base64")}\n`;
  writeFileSync(path.join(dir, "manifest.json"), manifestBytes);
  writeFileSync(path.join(dir, "manifest.json.sig"), sig);

  const sumNames = [
    ...Object.keys(files),
    "manifest.json",
    "manifest.json.sig",
  ].sort();
  const sums = sumNames
    .map((name) => {
      const digest = createHash("sha256")
        .update(readFileSync(path.join(dir, name)))
        .digest("hex");
      return `${digest}  ${name}\n`;
    })
    .join("");
  writeFileSync(path.join(dir, "SHA256SUMS.txt"), sums);
  return dir;
}

describe("canary-r2-publish", () => {
  it("stages the full R2 layout, handles leading-dash notes via --notes-file, escapes HTML metadata, and generates a valid changelog feed", async () => {
    const version = "0.2.4-canary.1";
    const assetsDir = createAssetsFixture(version);
    const outDir = path.join(folder(), "r2-stage");
    const notesFile = path.join(folder(), "notes.txt");
    const commitsFile = path.join(folder(), "commits.txt");
    writeFileSync(
      notesFile,
      '- Verify <script>alert("xss")</script> isolation & updater\n- Verify tray pip',
    );
    writeFileSync(
      commitsFile,
      'abcdef12 feat(web): escape <script>alert("xss")</script> in portal\n',
    );
    await runCli([
      "write-changelog",
      `--version=${version}`,
      `--out=${path.join(assetsDir, "changelog.json")}`,
      "--commit=abcdef1234567890",
      `--notes-file=${notesFile}`,
      `--commits-file=${commitsFile}`,
    ]);
    const changelogSha = createHash("sha256")
      .update(readFileSync(path.join(assetsDir, "changelog.json")))
      .digest("hex");
    writeFileSync(
      path.join(assetsDir, "SHA256SUMS.txt"),
      `${readFileSync(path.join(assetsDir, "SHA256SUMS.txt"), "utf8")}${changelogSha}  changelog.json\n`,
    );

    await runCli([
      "stage",
      `--assets=${assetsDir}`,
      `--version=${version}`,
      `--out=${outDir}`,
      "--commit=abcdef1234567890",
      "--branch=canary",
      `--notes-file=${notesFile}`,
      `--commits-file=${commitsFile}`,
    ]);
    const metadata = JSON.parse(
      readFileSync(path.join(outDir, "releases.json"), "utf8"),
    ) as { version: string; downloads: unknown[] };

    expect(metadata.version).toBe(version);
    expect(metadata.downloads).toHaveLength(4);
    expect(existsSync(path.join(outDir, "index.html"))).toBe(true);
    expect(existsSync(path.join(outDir, "releases.json"))).toBe(true);
    expect(existsSync(path.join(outDir, "changelog.json"))).toBe(true);
    expect(existsSync(path.join(outDir, "latest/download/manifest.json"))).toBe(
      true,
    );
    expect(
      existsSync(path.join(outDir, "latest/download/manifest.json.sig")),
    ).toBe(true);
    expect(
      existsSync(path.join(outDir, "latest/download/changelog.json")),
    ).toBe(true);
    expect(
      existsSync(
        path.join(
          outDir,
          `download/desktop-v${version}/Linger-Canary-${version}-macos-arm64.dmg`,
        ),
      ),
    ).toBe(true);

    const html = readFileSync(path.join(outDir, "index.html"), "utf8");
    expect(html).not.toContain("<script>alert");
    expect(html).not.toContain("Side-by-Side Isolated Test Build");
    expect(html).not.toContain("QA Focus Notes");
    expect(html).not.toContain("Signed &amp; notarized Apple Silicon image");
    expect(html).toContain(
      "feat(web): escape &lt;script&gt;alert(&quot;xss&quot;)&lt;/script&gt; in portal",
    );
    expect(html).toContain(
      "https://github.com/simplexai-labs/linger/commit/abcdef1234567890",
    );
    expect(html).toContain(
      `./download/desktop-v${version}/Linger-Canary-${version}-macos-arm64.dmg`,
    );
    expect(html).toContain("Data home: <code>~/.linger-canary</code>");
    expect(html).toContain("Workspace: <code>~/Linger Canary</code>");
    expect(html).toContain("Web port: <code>3100+</code>");
    expect(html).not.toContain("(LAN");

    const changelog = JSON.parse(
      readFileSync(path.join(outDir, "changelog.json"), "utf8"),
    ) as {
      schema: number;
      releases: Array<{
        version: string;
        publishedAt: string;
        en: { headline: string; highlights: unknown[]; fixes: string[] };
        zh: { headline: string; highlights: unknown[]; fixes: string[] };
      }>;
    };
    expect(changelog.schema).toBe(1);
    expect(changelog.releases[0]?.version).toBe(version);
    expect(changelog.releases[0]?.en.highlights.length).toBeGreaterThan(0);
    expect(changelog.releases[0]?.zh.highlights.length).toBeGreaterThan(0);
  });

  it("rejects non-numeric canary versions and checksum tampering", async () => {
    const version = "0.2.4-canary.2";
    const assetsDir = createAssetsFixture(version);

    for (const badVersion of [
      "0.2.4",
      "0.2.4-canary.hotfix1",
      "0.2.4-canary.01",
      "0.2.4-canary.1..2",
    ]) {
      await expect(
        stageCanaryR2Release({
          assetsDir,
          version: badVersion,
          outDir: path.join(folder(), "out-bad"),
        }),
      ).rejects.toThrow(/X\.Y\.Z-canary\.<N>/);
    }

    writeFileSync(
      path.join(assetsDir, `Linger-Canary-${version}-macos-arm64.dmg`),
      "tampered",
    );
    await expect(
      stageCanaryR2Release({
        assetsDir,
        version,
        outDir: path.join(folder(), "out-tampered"),
      }),
    ).rejects.toThrow(/SHA-256 mismatch/);
  });

  it("uploads binaries before commit markers and explicit latest/root s3 cp pointers, and supports partial-upload retries", async () => {
    const version = "0.2.4-canary.3";
    const assetsDir = createAssetsFixture(version);
    const stageDir = path.join(folder(), "r2-upload");
    await stageCanaryR2Release({ assetsDir, version, outDir: stageDir });

    const plan = buildR2UploadPlan({
      stageDir,
      version,
      bucket: "linger-canary",
      endpoint: "https://account.r2.cloudflarestorage.com",
    });

    expect(plan.map((step) => step.phase)).toEqual([
      "versioned-binaries",
      "versioned-commit",
      "versioned-commit",
      "versioned-commit",
      "latest-pointers",
      "latest-pointers",
      "latest-pointers",
      "latest-pointers",
      "root-pointers",
      "root-pointers",
      "root-pointers",
    ]);
    expect(plan[0]?.args).toContain("public, max-age=31536000, immutable");
    expect(plan[0]?.args).toContain(
      `s3://linger-canary/download/desktop-v${version}`,
    );
    // Versioned manifest.json is committed after manifest.json.sig and SHA256SUMS.txt.
    expect(plan[3]?.args).toContain(
      `s3://linger-canary/download/desktop-v${version}/manifest.json`,
    );
    // latest/download/* uses explicit ordered `s3 cp` with manifest.json after .sig.
    const latestSteps = plan.filter((step) => step.phase === "latest-pointers");
    expect(latestSteps.every((step) => step.args[1] === "cp")).toBe(true);
    expect(latestSteps[2]?.args).toContain(
      "s3://linger-canary/latest/download/manifest.json.sig",
    );
    expect(latestSteps[3]?.args).toContain(
      "s3://linger-canary/latest/download/manifest.json",
    );
    expect(plan[plan.length - 1]?.args).toContain(
      "s3://linger-canary/index.html",
    );

    const invoked: Array<{
      args: string[];
      env: Record<string, string | undefined>;
    }> = [];
    uploadCanaryR2Stage({
      stageDir,
      version,
      bucket: "linger-canary",
      endpoint: "https://account.r2.cloudflarestorage.com",
      exec: (_cmd, args, options) => {
        invoked.push({
          args,
          env: (options?.env ?? {}) as Record<string, string | undefined>,
        });
        if (args[0] === "s3api" && args[1] === "list-objects-v2") {
          return { status: 0, stdout: JSON.stringify({ Contents: [] }) };
        }
        if (
          args[0] === "s3" &&
          args[1] === "cp" &&
          args[3] === "-" &&
          args[2]?.endsWith("/latest/download/manifest.json")
        ) {
          return { status: 1, stderr: "Not Found (404)" };
        }
        return { status: 0 };
      },
    });
    expect(invoked).toHaveLength(plan.length + 2);
    expect(invoked[0]?.args).toContain("--no-paginate");
    expect(invoked[0]?.args).toContain("--output");
    expect(invoked[2]?.env.AWS_PAGER).toBe("");
    expect(invoked[2]?.env.AWS_DEFAULT_REGION).toBe("auto");
    expect(invoked[2]?.env.AWS_REQUEST_CHECKSUM_CALCULATION).toBe(
      "when_required",
    );

    // Partial binary upload without committed manifest.json is allowed to retry.
    const partialRetryInvoked: string[][] = [];
    uploadCanaryR2Stage({
      stageDir,
      version,
      bucket: "linger-canary",
      endpoint: "https://account.r2.cloudflarestorage.com",
      exec: (_cmd, args) => {
        partialRetryInvoked.push(args);
        if (args[0] === "s3api" && args[1] === "list-objects-v2") {
          return {
            status: 0,
            stdout: JSON.stringify({
              Contents: [
                {
                  Key: `download/desktop-v${version}/Linger-Canary-${version}-macos-arm64.dmg`,
                },
              ],
            }),
          };
        }
        if (
          args[0] === "s3" &&
          args[1] === "cp" &&
          args[3] === "-" &&
          args[2]?.endsWith("/latest/download/manifest.json")
        ) {
          return { status: 1, stderr: "Not Found (404)" };
        }
        return { status: 0 };
      },
    });
    expect(partialRetryInvoked).toHaveLength(plan.length + 2);

    // Committed R2 version prefix (manifest.json present) with differing SHA256SUMS.txt MUST fail closed.
    expect(() =>
      uploadCanaryR2Stage({
        stageDir,
        version,
        bucket: "linger-canary",
        endpoint: "https://account.r2.cloudflarestorage.com",
        exec: (_cmd, args) => {
          if (args[0] === "s3api" && args[1] === "list-objects-v2") {
            return {
              status: 0,
              stdout: JSON.stringify({
                Contents: [
                  { Key: `download/desktop-v${version}/manifest.json` },
                ],
              }),
            };
          }
          if (args[0] === "s3" && args[1] === "cp" && args[3] === "-") {
            return { status: 0, stdout: "different-checksum  manifest.json\n" };
          }
          return { status: 0 };
        },
      }),
    ).toThrow(/Refusing to overwrite immutable Canary version/);

    // Exact-digest retry across fresh write-changelog + checksums + stage runs
    // (using persisted --published-at and leading-dash `--notes "- ..."`) succeeds,
    // while live downgrade attempts fail closed.
    const retryVersion = "0.2.4-canary.3";
    const fixedPublishedAt = "2026-12-08T14:00:00Z";
    const baseRetryAssets = createAssetsFixture(retryVersion);
    const baseSums = readFileSync(
      path.join(baseRetryAssets, "SHA256SUMS.txt"),
      "utf8",
    );
    const buildRetryStage = async () => {
      const retryAssets = folder();
      for (const name of [
        `Linger-Canary-${retryVersion}-macos-arm64.dmg`,
        `Linger-Canary-${retryVersion}-macos-arm64.app.tar.gz`,
        `Linger-Canary-${retryVersion}-windows-x64-setup.exe`,
        `Linger-Canary-${retryVersion}-windows-x64-portable.zip`,
        `Linger-Canary-${retryVersion}-linux-x64.tar.gz`,
        "manifest.json",
        "manifest.json.sig",
      ]) {
        copyFileSync(
          path.join(baseRetryAssets, name),
          path.join(retryAssets, name),
        );
      }
      await runCli([
        "write-changelog",
        `--version=${retryVersion}`,
        `--published-at=${fixedPublishedAt}`,
        `--out=${path.join(retryAssets, "changelog.json")}`,
        "--commit=12345678abcdef00",
        "--notes",
        "- retry determinism check",
      ]);
      const clSha = createHash("sha256")
        .update(readFileSync(path.join(retryAssets, "changelog.json")))
        .digest("hex");
      writeFileSync(
        path.join(retryAssets, "SHA256SUMS.txt"),
        `${baseSums}${clSha}  changelog.json\n`,
      );
      const retryStage = path.join(folder(), "retry-stage");
      await runCli([
        "stage",
        `--assets=${retryAssets}`,
        `--version=${retryVersion}`,
        `--published-at=${fixedPublishedAt}`,
        `--out=${retryStage}`,
        "--commit=12345678abcdef00",
        "--notes",
        "- retry determinism check",
      ]);
      return retryStage;
    };
    const firstRetryStage = await buildRetryStage();
    const committedSums = readFileSync(
      path.join(
        firstRetryStage,
        "download",
        `desktop-v${retryVersion}`,
        "SHA256SUMS.txt",
      ),
      "utf8",
    );
    const secondRetryStage = await buildRetryStage();
    const retryPlan = buildR2UploadPlan({
      stageDir: secondRetryStage,
      version: retryVersion,
      bucket: "linger-canary",
      endpoint: "https://account.r2.cloudflarestorage.com",
    });
    const retryInvoked: string[][] = [];
    uploadCanaryR2Stage({
      stageDir: secondRetryStage,
      version: retryVersion,
      bucket: "linger-canary",
      endpoint: "https://account.r2.cloudflarestorage.com",
      exec: (_cmd, args) => {
        retryInvoked.push(args);
        if (args[0] === "s3api" && args[1] === "list-objects-v2") {
          return {
            status: 0,
            stdout: JSON.stringify({
              Contents: [
                { Key: `download/desktop-v${retryVersion}/manifest.json` },
              ],
            }),
          };
        }
        if (args[0] === "s3" && args[1] === "cp" && args[3] === "-") {
          if (args[2]?.endsWith("/SHA256SUMS.txt")) {
            return { status: 0, stdout: committedSums };
          }
          if (args[2]?.endsWith("/latest/download/manifest.json")) {
            return {
              status: 0,
              stdout: JSON.stringify({ version: retryVersion }),
            };
          }
        }
        return { status: 0 };
      },
    });
    expect(retryInvoked).toHaveLength(retryPlan.length + 3);

    // Re-running an older job (`0.2.4-canary.3`) after `0.2.4-canary.4` went live
    // must refuse to downgrade at both stage and upload write boundaries.
    await expect(
      stageCanaryR2Release({
        assetsDir: createAssetsFixture("0.2.4-canary.3"),
        version: "0.2.4-canary.3",
        outDir: path.join(folder(), "downgrade-stage"),
        previousLatestVersion: "0.2.4-canary.4",
      }),
    ).rejects.toThrow(/Refusing to stage older Canary version/);

    expect(() =>
      uploadCanaryR2Stage({
        stageDir: secondRetryStage,
        version: retryVersion,
        bucket: "linger-canary",
        endpoint: "https://account.r2.cloudflarestorage.com",
        exec: (_cmd, args) => {
          if (args[0] === "s3api" && args[1] === "list-objects-v2") {
            return { status: 0, stdout: JSON.stringify({ Contents: [] }) };
          }
          if (
            args[0] === "s3" &&
            args[1] === "cp" &&
            args[2]?.endsWith("/latest/download/manifest.json")
          ) {
            return {
              status: 0,
              stdout: JSON.stringify({ version: "0.2.4-canary.4" }),
            };
          }
          return { status: 0 };
        },
      }),
    ).toThrow(/Refusing to downgrade live Canary release 0\.2\.4-canary\.4/);
  });

  it("fails closed when fetching published releases.json fails or a version already exists", async () => {
    // Verified 404 is the ONLY state that means no Canary has been published yet.
    const first = await fetchPublishedCanaryState({
      feedUrl: "https://canary.heylinger.com/",
      fetchFn: async () => new Response("Not Found", { status: 404 }),
    });
    expect(first).toEqual({ exists: false, latest: null });

    // HTTP 503, network error, corrupt JSON, and missing commit MUST all fail closed.
    await expect(
      fetchPublishedCanaryState({
        feedUrl: "https://canary.heylinger.com",
        fetchFn: async () =>
          new Response("Service Unavailable", { status: 503 }),
      }),
    ).rejects.toThrow(/HTTP 503/);

    await expect(
      fetchPublishedCanaryState({
        feedUrl: "https://canary.heylinger.com",
        fetchFn: async () => {
          throw new Error("ETIMEDOUT");
        },
      }),
    ).rejects.toThrow(/ETIMEDOUT/);

    await expect(
      fetchPublishedCanaryState({
        feedUrl: "https://canary.heylinger.com",
        fetchFn: async () => new Response("{bad json", { status: 200 }),
      }),
    ).rejects.toThrow(/Invalid JSON/);

    await expect(
      fetchPublishedCanaryState({
        feedUrl: "https://canary.heylinger.com",
        fetchFn: async () =>
          new Response(JSON.stringify({ version: "0.2.4-canary.1" }), {
            status: 200,
          }),
      }),
    ).rejects.toThrow(/valid Canary version and git commit SHA/);

    const existing = await fetchPublishedCanaryState({
      feedUrl: "https://canary.heylinger.com",
      fetchFn: async () =>
        new Response(
          JSON.stringify({
            version: "0.2.4-canary.2",
            commit: "a".repeat(40),
            publishedVersions: ["0.2.4-canary.1", "0.2.4-canary.2"],
          }),
          { status: 200 },
        ),
    });
    expect(existing).toEqual({
      exists: true,
      latest: {
        version: "0.2.4-canary.2",
        commit: "a".repeat(40),
        publishedVersions: ["0.2.4-canary.1", "0.2.4-canary.2"],
      },
    });

    // Reject versions listed in releases.json, lower than latest, or present on R2 manifest HEAD.
    await expect(
      checkPublishedVersionImmutability({
        feedUrl: "https://canary.heylinger.com",
        version: "0.2.4-canary.1",
        publishedState: existing,
        fetchFn: async () => new Response(null, { status: 404 }),
      }),
    ).rejects.toThrow(/already published/);

    await expect(
      checkPublishedVersionImmutability({
        feedUrl: "https://canary.heylinger.com",
        version: "0.2.3-canary.99",
        publishedState: existing,
        fetchFn: async () => new Response(null, { status: 404 }),
      }),
    ).rejects.toThrow(/strictly newer/);

    await expect(
      checkPublishedVersionImmutability({
        feedUrl: "https://canary.heylinger.com",
        version: "0.2.4-canary.3",
        publishedState: existing,
        fetchFn: async () => new Response(null, { status: 200 }),
      }),
    ).rejects.toThrow(/already exists/);

    await expect(
      checkPublishedVersionImmutability({
        feedUrl: "https://canary.heylinger.com",
        version: "0.2.4-canary.3",
        publishedState: existing,
        fetchFn: async () => new Response(null, { status: 503 }),
      }),
    ).rejects.toThrow(/HTTP 503/);

    await expect(
      checkPublishedVersionImmutability({
        feedUrl: "https://canary.heylinger.com",
        version: "0.2.4-canary.3",
        publishedState: existing,
        fetchFn: async () => new Response(null, { status: 404 }),
      }),
    ).resolves.toEqual({ available: true });
  });

  it("derives an Ed25519 SPKI public key and refuses reusing the stable key", () => {
    const { privateKey, publicKey } = generateKeyPairSync("ed25519");
    const privatePem = privateKey
      .export({ type: "pkcs8", format: "pem" })
      .toString();
    const expectedPublicPem = publicKey
      .export({ type: "spki", format: "pem" })
      .toString()
      .trim();

    expect(deriveCanaryPublicKey({ privateKeyPem: privatePem })).toBe(
      expectedPublicPem,
    );

    const fakeDesktop = folder();
    mkdirSync(path.join(fakeDesktop, "src/main"), { recursive: true });
    writeFileSync(
      path.join(fakeDesktop, "src/main/update-manifest.ts"),
      `export const UPDATE_PUBLIC_KEY = \`${expectedPublicPem}\`;\n`,
    );
    expect(() =>
      deriveCanaryPublicKey({
        privateKeyPem: privatePem,
        desktopDir: fakeDesktop,
      }),
    ).toThrow(/cannot match the stable UPDATE_PUBLIC_KEY/);

    // Fails closed if update-manifest.ts or UPDATE_PUBLIC_KEY cannot be read.
    expect(() =>
      deriveCanaryPublicKey({
        privateKeyPem: privatePem,
        desktopDir: folder(),
      }),
    ).toThrow();
  });

  it("enforces migration history against base and previous Canary commits", () => {
    const repo = folder();
    const runGit = (...args: string[]) =>
      execFileSync("git", ["-C", repo, ...args], {
        encoding: "utf8",
        env: {
          ...process.env,
          GIT_AUTHOR_NAME: "Test",
          GIT_AUTHOR_EMAIL: "test@example.com",
          GIT_COMMITTER_NAME: "Test",
          GIT_COMMITTER_EMAIL: "test@example.com",
        },
      }).trim();

    runGit("init", "-b", "main");
    mkdirSync(path.join(repo, "apps/teamhub/scripts"), { recursive: true });
    mkdirSync(path.join(repo, "apps/teamhub/migrations"), { recursive: true });
    copyFileSync(
      path.join(
        process.cwd(),
        "apps/teamhub/scripts/check-migration-history.sh",
      ),
      path.join(repo, "apps/teamhub/scripts/check-migration-history.sh"),
    );
    writeFileSync(
      path.join(repo, "apps/teamhub/migrations/00900_base.sql"),
      "SELECT 1;\n",
    );
    runGit("add", ".");
    runGit("commit", "-m", "base");
    const mainSha = runGit("rev-parse", "HEAD");

    // Previous Canary shipped experimental migration 00901_exp.sql.
    runGit("checkout", "-b", "canary-exp");
    writeFileSync(
      path.join(repo, "apps/teamhub/migrations/00901_exp.sql"),
      "CREATE TABLE exp_a (id int);\n",
    );
    runGit("add", ".");
    runGit("commit", "-m", "exp migration");
    const prevCanarySha = runGit("rev-parse", "HEAD");

    // 1. Linear forward migration on top of previous Canary passes both checks.
    runGit("checkout", "-b", "canary-linear");
    writeFileSync(
      path.join(repo, "apps/teamhub/migrations/00902_next.sql"),
      "CREATE TABLE next_a (id int);\n",
    );
    runGit("add", ".");
    runGit("commit", "-m", "linear migration");
    // Base is the candidate itself: Canary may only ship migrations main has.
    const linearCheck = checkCanaryMigrations({
      repoDir: repo,
      baseRef: "HEAD",
      candidateRef: "HEAD",
      previousRef: prevCanarySha,
    });
    expect(linearCheck.ok).toBe(true);
    expect(linearCheck.warning).toBeNull();

    // 2. Resetting canary back to main (dropping 00901_exp.sql with no new files)
    // must FAIL CLOSED against previous Canary unless allowPreviousReset=true.
    runGit("checkout", "main");
    expect(() =>
      checkCanaryMigrations({
        repoDir: repo,
        baseRef: mainSha,
        candidateRef: "HEAD",
        previousRef: prevCanarySha,
      }),
    ).toThrow(/missing target migration: .*00901_exp\.sql/);
    const resetToMainAllowed = checkCanaryMigrations({
      repoDir: repo,
      baseRef: mainSha,
      candidateRef: "HEAD",
      previousRef: prevCanarySha,
      allowPreviousReset: true,
    });
    expect(resetToMainAllowed.ok).toBe(true);
    expect(resetToMainAllowed.warning).toContain("allow_migration_reset=true");

    // 3. Dropping 00901_exp.sql and adding a higher version 00902_real.sql
    // must ALSO fail closed against previous Canary.
    runGit("checkout", "-b", "canary-skip-901");
    writeFileSync(
      path.join(repo, "apps/teamhub/migrations/00902_real.sql"),
      "CREATE TABLE real_b (id int);\n",
    );
    runGit("add", ".");
    runGit("commit", "-m", "skip 901");
    expect(() =>
      checkCanaryMigrations({
        repoDir: repo,
        baseRef: "HEAD",
        candidateRef: "HEAD",
        previousRef: prevCanarySha,
      }),
    ).toThrow(/missing target migration: .*00901_exp\.sql/);

    // 4. Unreachable previousRef (e.g. force-pushed away) must fail closed
    // unless allowPreviousReset=true.
    const missingSha = "deadbeef".repeat(5);
    expect(() =>
      checkCanaryMigrations({
        repoDir: repo,
        baseRef: "HEAD",
        candidateRef: "HEAD",
        previousRef: missingSha,
      }),
    ).toThrow(/unreachable in git history/);
    const unreachableAllowed = checkCanaryMigrations({
      repoDir: repo,
      baseRef: "HEAD",
      candidateRef: "HEAD",
      previousRef: missingSha,
      allowPreviousReset: true,
    });
    expect(unreachableAllowed.ok).toBe(true);
    expect(unreachableAllowed.warning).toContain("allow_migration_reset=true");

    // 5. Standalone Canary publish MUST include all active origin/main migrations
    // (cannot skip a migration landed on origin/main after branching, even if adding a higher number).
    runGit("checkout", "main");
    writeFileSync(
      path.join(repo, "apps/teamhub/migrations/00901_main_landed.sql"),
      "CREATE TABLE main_a (id int);\n",
    );
    runGit("add", ".");
    runGit("commit", "-m", "main landed 901");
    const advancedMainSha = runGit("rev-parse", "HEAD");
    runGit("checkout", "canary-skip-901");
    expect(() =>
      checkCanaryMigrations({
        repoDir: repo,
        baseRef: advancedMainSha,
        candidateRef: "HEAD",
        requireFullBase: true,
        allowPreviousReset: true,
      }),
    ).toThrow(/missing .*00901_main_landed\.sql/);
    // PR preview dry-runs (`publish=false` -> requireFullBase: false) still allow PR merge-base rules.
    expect(
      checkCanaryMigrations({
        repoDir: repo,
        baseRef: advancedMainSha,
        candidateRef: "HEAD",
        requireFullBase: false,
      }).ok,
    ).toBe(true);

    // 6. A publish may not carry a migration main lacks, even above main's
    // maximum version; a PR preview dry-run still may.
    runGit("checkout", "-b", "canary-unmerged", advancedMainSha);
    writeFileSync(
      path.join(repo, "apps/teamhub/migrations/00902_unmerged.sql"),
      "CREATE TABLE unmerged_a (id int);\n",
    );
    runGit("add", ".");
    runGit("commit", "-m", "unmerged 902");
    expect(() =>
      checkCanaryMigrations({
        repoDir: repo,
        baseRef: advancedMainSha,
        candidateRef: "HEAD",
        allowPreviousReset: true,
      }),
    ).toThrow(/not on .* with identical bytes: .*00902_unmerged\.sql/);
    expect(
      checkCanaryMigrations({
        repoDir: repo,
        baseRef: advancedMainSha,
        candidateRef: "HEAD",
        requireFullBase: false,
      }).ok,
    ).toBe(true);
    runGit("checkout", "canary-skip-901");

    // 7. Rewriting a migration on main ALWAYS fails closed even with allowPreviousReset=true.
    writeFileSync(
      path.join(repo, "apps/teamhub/migrations/00900_base.sql"),
      "SELECT 2;\n",
    );
    runGit("add", ".");
    runGit("commit", "-m", "rewrite base");
    expect(() =>
      checkCanaryMigrations({
        repoDir: repo,
        baseRef: mainSha,
        candidateRef: "HEAD",
        previousRef: prevCanarySha,
        allowPreviousReset: true,
      }),
    ).toThrow(/Migration history check against .* failed/);
  });

  it("prunes old R2 Canary version prefixes beyond --keep 4 while always protecting the current release", () => {
    expect(compareSemver("0.2.4-canary.10", "0.2.4-canary.2")).toBeGreaterThan(
      0,
    );
    expect(compareSemver("0.2.5-canary.1", "0.2.4-canary.99")).toBeGreaterThan(
      0,
    );

    // Keeps the latest 4 by SemVer, deletes older prefixes oldest-first.
    const selected = selectCanaryVersionsToPrune({
      versions: [
        "0.2.4-canary.1",
        "0.2.4-canary.2",
        "0.2.4-canary.10",
        "0.2.4-canary.3",
        "0.2.4-canary.9",
        "0.2.4-canary.11",
      ],
      currentVersion: "0.2.4-canary.11",
      keep: 4,
    });
    expect(selected.kept).toEqual([
      "0.2.4-canary.11",
      "0.2.4-canary.10",
      "0.2.4-canary.9",
      "0.2.4-canary.3",
    ]);
    expect(selected.prune).toEqual(["0.2.4-canary.1", "0.2.4-canary.2"]);

    // Always protects currentVersion even if 4 higher SemVer versions exist.
    const protectedCurrent = selectCanaryVersionsToPrune({
      versions: [
        "0.2.4-canary.1",
        "0.2.4-canary.2",
        "0.2.4-canary.3",
        "0.2.4-canary.4",
        "0.2.4-canary.5",
      ],
      currentVersion: "0.2.4-canary.1",
      keep: 4,
    });
    expect(protectedCurrent.kept).toContain("0.2.4-canary.1");
    expect(protectedCurrent.kept).toHaveLength(4);
    expect(protectedCurrent.prune).toEqual(["0.2.4-canary.2"]);

    // Rejects invalid keep count and invalid version.
    expect(() =>
      selectCanaryVersionsToPrune({
        versions: ["0.2.4-canary.1"],
        currentVersion: "0.2.4-canary.1",
        keep: 0,
      }),
    ).toThrow(/positive integer/);
    expect(() =>
      selectCanaryVersionsToPrune({
        versions: ["0.2.4-canary.1"],
        currentVersion: "0.2.4",
        keep: 4,
      }),
    ).toThrow(/X\.Y\.Z-canary\.<N>/);

    // End-to-end paginated R2 listing + live latest manifest protection + recursive deletion.
    const calls: string[][] = [];
    const result = pruneOldCanaryR2Versions({
      currentVersion: "0.2.4-canary.2",
      bucket: "linger-canary",
      endpoint: "https://account.r2.cloudflarestorage.com",
      keep: 4,
      exec: (_cmd, args) => {
        calls.push(args);
        if (args[0] === "s3" && args[1] === "cp") {
          return {
            status: 0,
            stdout: JSON.stringify({ version: "0.2.4-canary.6" }),
          };
        }
        if (args[0] === "s3api" && args[1] === "list-objects-v2") {
          if (!args.includes("--continuation-token")) {
            return {
              status: 0,
              stdout: JSON.stringify({
                IsTruncated: true,
                NextContinuationToken: "page-2",
                CommonPrefixes: [
                  { Prefix: "download/desktop-v0.2.4-canary.1/" },
                  { Prefix: "download/desktop-v0.2.4-canary.2/" },
                  { Prefix: "download/desktop-v0.2.4-canary.3/" },
                  { Prefix: "download/other-prefix/" },
                  { Prefix: "download/desktop-v0.2.3/" },
                ],
              }),
            };
          }
          return {
            status: 0,
            stdout: JSON.stringify({
              IsTruncated: false,
              CommonPrefixes: [
                { Prefix: "download/desktop-v0.2.4-canary.4/" },
                { Prefix: "download/desktop-v0.2.4-canary.5/" },
                { Prefix: "download/desktop-v0.2.4-canary.6/" },
              ],
            }),
          };
        }
        return { status: 0 };
      },
    });

    // Protects BOTH currentVersion (canary.2) and live R2 latest (canary.6)!
    expect(result.kept).toEqual([
      "0.2.4-canary.6",
      "0.2.4-canary.5",
      "0.2.4-canary.4",
      "0.2.4-canary.2",
    ]);
    expect(result.pruned).toEqual(["0.2.4-canary.1", "0.2.4-canary.3"]);
    expect(calls).toHaveLength(5);
    expect(calls[1]).toContain("--no-paginate");
    expect(calls[1]).toContain("--output");
    expect(calls[3]).toEqual([
      "s3",
      "rm",
      "s3://linger-canary/download/desktop-v0.2.4-canary.1/",
      "--recursive",
      "--endpoint-url",
      "https://account.r2.cloudflarestorage.com",
    ]);
    expect(calls[4]).toEqual([
      "s3",
      "rm",
      "s3://linger-canary/download/desktop-v0.2.4-canary.3/",
      "--recursive",
      "--endpoint-url",
      "https://account.r2.cloudflarestorage.com",
    ]);

    // dryRun lists without invoking aws s3 rm (even when latest manifest is 404).
    const dryCalls: string[][] = [];
    const dryOutcome = pruneOldCanaryR2Versions({
      currentVersion: "0.2.4-canary.5",
      bucket: "linger-canary",
      endpoint: "https://account.r2.cloudflarestorage.com",
      keep: 4,
      dryRun: true,
      exec: (_cmd, args) => {
        dryCalls.push(args);
        if (args[0] === "s3" && args[1] === "cp") {
          return { status: 1, stderr: "Not Found (404)" };
        }
        return {
          status: 0,
          stdout: JSON.stringify({
            IsTruncated: false,
            CommonPrefixes: [
              { Prefix: "download/desktop-v0.2.4-canary.1/" },
              { Prefix: "download/desktop-v0.2.4-canary.2/" },
              { Prefix: "download/desktop-v0.2.4-canary.3/" },
              { Prefix: "download/desktop-v0.2.4-canary.4/" },
              { Prefix: "download/desktop-v0.2.4-canary.5/" },
            ],
          }),
        };
      },
    });
    expect(dryOutcome.pruned).toEqual(["0.2.4-canary.1"]);
    expect(dryCalls).toHaveLength(2);
  });

  it("collects linked PRs and standalone commits since the latest stable desktop-v* tag and refreshes the R2 portal", async () => {
    const repo = folder();
    const runGit = (...args: string[]) =>
      execFileSync("git", ["-C", repo, ...args], {
        encoding: "utf8",
        env: {
          ...process.env,
          GIT_AUTHOR_NAME: "Test",
          GIT_AUTHOR_EMAIL: "test@example.com",
          GIT_COMMITTER_NAME: "Test",
          GIT_COMMITTER_EMAIL: "test@example.com",
        },
      }).trim();

    runGit("init", "-b", "main");
    writeFileSync(path.join(repo, "a.txt"), "v0.2.2\n");
    runGit("add", ".");
    runGit("commit", "-m", "chore: 0.2.2");
    runGit("tag", "desktop-v0.2.2");

    writeFileSync(path.join(repo, "a.txt"), "v0.2.3\n");
    runGit("add", ".");
    runGit("commit", "-m", "chore: 0.2.3");
    runGit("tag", "desktop-v0.2.3");
    // Prerelease tag must be ignored when selecting latest stable release base.
    runGit("tag", "desktop-v0.2.4-rc.1");

    writeFileSync(path.join(repo, "a.txt"), "pr-part-1\n");
    runGit("add", ".");
    runGit("commit", "-m", "feat(web): model market part 1");
    const prSha1 = runGit("rev-parse", "HEAD");

    writeFileSync(path.join(repo, "a.txt"), "pr-part-2\n");
    runGit("add", ".");
    runGit("commit", "-m", "feat(web): model market part 2");
    const prSha2 = runGit("rev-parse", "HEAD");

    writeFileSync(path.join(repo, "a.txt"), "canary-infra\n");
    runGit("add", ".");
    runGit("commit", "-m", "feat(ci): add canary tag workflow");
    const canarySha = runGit("rev-parse", "HEAD");

    const mockFetch: typeof fetch = async (input) => {
      const url = String(input);
      if (url === "https://api.github.com/graphql") {
        return new Response(
          JSON.stringify({
            data: {
              repository: {
                c0: { associatedPullRequests: { nodes: [] } },
                c1: {
                  associatedPullRequests: {
                    nodes: [
                      {
                        number: 1257,
                        title: "feat(web): split Settings › Models",
                        url: "https://github.com/simplexai-labs/linger/pull/1257",
                        merged: true,
                      },
                    ],
                  },
                },
                c2: {
                  associatedPullRequests: {
                    nodes: [
                      {
                        number: 1257,
                        title: "feat(web): split Settings › Models",
                        url: "https://github.com/simplexai-labs/linger/pull/1257",
                        merged: true,
                      },
                    ],
                  },
                },
              },
            },
          }),
          { status: 200 },
        );
      }
      if (url === "https://canary.heylinger.com/releases.json") {
        return new Response(
          JSON.stringify({
            schema: 1,
            flavor: "canary",
            version: "0.2.4-canary.1",
            publishedVersions: ["0.2.4-canary.1"],
            publishedAt: "2026-12-08T15:02:24.000Z",
            commit: canarySha,
            branch: "canary",
            feedUrl: "https://canary.heylinger.com",
            downloads: [
              {
                platform: "macOS (Apple Silicon)",
                label: "macOS Installer",
                primary: true,
                filename: "Linger-Canary-0.2.4-canary.1-macos-arm64.dmg",
                relativePath:
                  "./download/desktop-v0.2.4-canary.1/Linger-Canary-0.2.4-canary.1-macos-arm64.dmg",
                size: 352823361,
                sha256: "a".repeat(64),
              },
            ],
          }),
          { status: 200 },
        );
      }
      return new Response("Not Found", { status: 404 });
    };

    const collected = await collectChangesSinceLatestRelease({
      repoDir: repo,
      repoSlug: "simplexai-labs/linger",
      headRef: canarySha,
      githubToken: "ghs_test_token",
      fetchFn: mockFetch,
    });
    expect(collected.baseReleaseTag).toBe("desktop-v0.2.3");
    expect(collected.compareUrl).toBe(
      `https://github.com/simplexai-labs/linger/compare/desktop-v0.2.3...${canarySha}`,
    );
    // prSha1 and prSha2 belong to the same PR #1257 and collapse into 1 PR entry.
    expect(collected.changes).toEqual([
      {
        kind: "commit",
        sha: canarySha,
        shortSha: canarySha.slice(0, 8),
        commitUrl: `https://github.com/simplexai-labs/linger/commit/${canarySha}`,
        title: "feat(ci): add canary tag workflow",
      },
      {
        kind: "pr",
        prNumber: 1257,
        prUrl: "https://github.com/simplexai-labs/linger/pull/1257",
        title: "feat(web): split Settings › Models",
        sha: prSha2,
        shortSha: prSha2.slice(0, 8),
        commitUrl: `https://github.com/simplexai-labs/linger/commit/${prSha2}`,
      },
    ]);
    expect(prSha1).not.toBe(prSha2);

    const outDir = path.join(folder(), "portal-refresh");
    const awsUploads: string[][] = [];
    await refreshCanaryR2Portal({
      feedUrl: "https://canary.heylinger.com",
      repoDir: repo,
      repoSlug: "simplexai-labs/linger",
      githubToken: "ghs_test_token",
      outDir,
      bucket: "linger-canary",
      endpoint: "https://account.r2.cloudflarestorage.com",
      fetchFn: mockFetch,
      exec: (cmd, args, opts) => {
        if (cmd === "aws") {
          awsUploads.push(args);
          return { status: 0, stdout: "", stderr: "" };
        }
        return {
          status: 0,
          stdout: execFileSync(cmd, args, {
            encoding: "utf8",
            ...(opts?.cwd ? { cwd: String(opts.cwd) } : {}),
          }),
          stderr: "",
        };
      },
    });
    expect(awsUploads).toHaveLength(2);
    expect(awsUploads[0]).toContain("s3://linger-canary/releases.json");
    expect(awsUploads[1]).toContain("s3://linger-canary/index.html");

    const refreshedHtml = readFileSync(path.join(outDir, "index.html"), "utf8");
    expect(refreshedHtml).toContain(
      "https://github.com/simplexai-labs/linger/releases/tag/desktop-v0.2.3",
    );
    expect(refreshedHtml).toContain(
      `https://github.com/simplexai-labs/linger/compare/desktop-v0.2.3...${canarySha}`,
    );
    expect(refreshedHtml).toContain(
      "https://github.com/simplexai-labs/linger/pull/1257",
    );
    expect(refreshedHtml).toContain("#1257");
    expect(refreshedHtml).toContain(
      `https://github.com/simplexai-labs/linger/commit/${canarySha}`,
    );
    expect(refreshedHtml).toContain('id="mobile-canary-downloads"');
    expect(refreshedHtml).toContain("https://testflight.apple.com/join/3xDCePBx");
    expect(refreshedHtml).toContain("./mobile/canary/Linger-Canary-android-latest.apk");
    expect(refreshedHtml).toContain("./mobile/canary/SHA256SUMS.txt");
    expect(refreshedHtml).toContain('fetch("./mobile/canary.json", { cache: "no-store" })');
    expect(refreshedHtml).toContain('id="mobile-downloads"');
    expect(refreshedHtml).toContain("https://testflight.apple.com/join/vgz851MA");
    expect(refreshedHtml).toContain("./mobile/latest/Linger-android-latest.apk");
    expect(refreshedHtml).toContain("./mobile/latest/SHA256SUMS.txt");
    expect(refreshedHtml).toContain('fetch("./mobile/latest.json", { cache: "no-store" })');
  });
});
