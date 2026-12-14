// Deterministic planning, signature verification, asset staging, and workflow
// summary helpers for the unified Desktop + 2+1 Incremental release pipeline.
//
// Usage:
//   node scripts/ci/unified-release-plan.mjs inspect-latest-probe \
//     --file <gh-api-include-output>
//   node scripts/ci/unified-release-plan.mjs resolve-min-shell \
//     --version <X.Y.Z> [--input <auto|X.Y.Z>] [--prev-manifest <path>] \
//     [--ref HEAD] [--repo <dir>] [--json]
//   node scripts/ci/unified-release-plan.mjs verify-manifest \
//     --manifest <path> --sig <path> [--update-manifest-ts <path>]
//   node scripts/ci/unified-release-plan.mjs collect-built \
//     --in <dir> --out <built.json>
//   node scripts/ci/unified-release-plan.mjs stage-assets \
//     --manifest-dir <dir> --release-dir <dir> [--require-signature] \
//     [--update-manifest-ts <path>]
//   node scripts/ci/unified-release-plan.mjs summary \
//     --manifest-dir <dir> --tag <tag> --repo <owner/name> \
//     [--min-shell-reason <reason>] [--publish <true|false>] [--out <path>]

import { execFileSync } from "node:child_process";
import { createHash, createPublicKey, verify } from "node:crypto";
import {
  appendFileSync,
  copyFileSync,
  existsSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { classifyChangedFiles } from "../../.agents/skills/linger-release/scripts/check-release-plan.mjs";
import {
  computeNativeDepsHash,
  PLATFORM_TARGETS,
} from "../../apps/desktop/scripts/compute-bundle-inputs.mjs";
import { compareSemver } from "./changelog.mjs";

const REPO_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../..",
);
const DEFAULT_UPDATE_MANIFEST_TS = path.join(
  REPO_ROOT,
  "apps/desktop/src/main/update-manifest.ts",
);
const SEMVER_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z][0-9A-Za-z.-]*)?$/;

function defaultGitExec(args, { cwd = REPO_ROOT, allowFailure = false } = {}) {
  try {
    return execFileSync("git", args, {
      cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      maxBuffer: 32 * 1024 * 1024,
    }).trim();
  } catch (error) {
    if (allowFailure) return "";
    throw error;
  }
}

function readNodeMajorAtRef(cwd, ref, gitExec) {
  const raw = gitExec(["show", `${ref}:.node-version`], {
    cwd,
    allowFailure: true,
  });
  const match = /^v?(\d+)/.exec(raw.trim());
  return match ? match[1] : undefined;
}

/**
 * Resolves `compat.minShellVersion` for a unified desktop-v<version> release.
 *
 * Rules:
 * - Explicit SemVer input overrides auto detection.
 * - Without a prior verified Schema 3 manifest (e.g. initial unified baseline),
 *   uses `releaseVersion` so pre-unified clients take one clean shell upgrade.
 * - When a prior verified Schema 3 manifest exists, inspects every file changed
 *   between `desktop-v<prevMinShell>` and the target ref. If any shell-required
 *   file changed (or the baseline tag cannot be resolved locally), bumps
 *   `minShellVersion` to `releaseVersion`; otherwise inherits `prevMinShell`
 *   so compatible installed clients take a small 2+1 hot-update instead of
 *   downloading the full installer.
 */
export function resolveUnifiedMinShellVersion({
  inputMinShell = "auto",
  releaseVersion,
  prevManifest = null,
  changedFilesSincePrevMin = [],
  prevMinTagFound = true,
  nativeDepsLockChanged = true,
}) {
  if (typeof releaseVersion !== "string" || !SEMVER_RE.test(releaseVersion)) {
    throw new Error(`Invalid release version: ${String(releaseVersion)}`);
  }

  const normalizedInput =
    typeof inputMinShell === "string" ? inputMinShell.trim() : "";
  if (normalizedInput && normalizedInput !== "auto") {
    if (!SEMVER_RE.test(normalizedInput)) {
      throw new Error(`Invalid min_shell_version: ${normalizedInput}`);
    }
    return {
      minShellVersion: normalizedInput,
      reason: "explicit",
      shellRequiredFiles: [],
    };
  }

  const prevMin = prevManifest?.compat?.minShellVersion;
  if (typeof prevMin !== "string" || !SEMVER_RE.test(prevMin.trim())) {
    return {
      minShellVersion: releaseVersion,
      reason: "initial-baseline",
      shellRequiredFiles: [],
    };
  }
  const trimmedPrevMin = prevMin.trim();

  if (compareSemver(trimmedPrevMin, releaseVersion) > 0) {
    return {
      minShellVersion: releaseVersion,
      reason: "release-below-prev-min",
      shellRequiredFiles: [],
    };
  }

  if (!prevMinTagFound) {
    return {
      minShellVersion: releaseVersion,
      reason: "prev-min-tag-missing",
      shellRequiredFiles: [],
    };
  }

  const classified = classifyChangedFiles(changedFilesSincePrevMin, {
    nativeDepsLockChanged,
  });
  if (classified.shellRequired.length > 0) {
    return {
      minShellVersion: releaseVersion,
      reason: "shell-changed",
      shellRequiredFiles: classified.shellRequired,
    };
  }

  return {
    minShellVersion: trimmedPrevMin,
    reason: "inherited",
    shellRequiredFiles: [],
  };
}

/**
 * Resolves `minShellVersion` against a real git checkout by diffing
 * `desktop-v<prevMinShell>..ref` when a prior manifest is present.
 */
export function resolveUnifiedMinShellFromGit({
  repoRoot = REPO_ROOT,
  ref = "HEAD",
  releaseVersion,
  inputMinShell = "auto",
  prevManifest = null,
  gitExec = defaultGitExec,
}) {
  const prevMin = prevManifest?.compat?.minShellVersion?.trim();
  if (!prevMin || (inputMinShell && inputMinShell !== "auto")) {
    return resolveUnifiedMinShellVersion({
      inputMinShell,
      releaseVersion,
      prevManifest,
    });
  }

  const prevMinTag = `desktop-v${prevMin}`;
  const resolvedTag = gitExec(
    ["rev-parse", "--verify", `${prevMinTag}^{commit}`],
    {
      cwd: repoRoot,
      allowFailure: true,
    },
  );
  if (!resolvedTag) {
    return resolveUnifiedMinShellVersion({
      inputMinShell,
      releaseVersion,
      prevManifest,
      prevMinTagFound: false,
    });
  }

  const diffOut = gitExec(
    ["diff", "--name-only", "--no-renames", `${prevMinTag}..${ref}`],
    { cwd: repoRoot },
  );
  const changedFilesSincePrevMin = diffOut
    ? diffOut.split("\n").filter(Boolean)
    : [];

  let nativeDepsLockChanged = true;
  if (changedFilesSincePrevMin.includes("pnpm-lock.yaml")) {
    const refLock = gitExec(["show", `${ref}:pnpm-lock.yaml`], {
      cwd: repoRoot,
      allowFailure: true,
    });
    const sinceLock = gitExec(["show", `${prevMinTag}:pnpm-lock.yaml`], {
      cwd: repoRoot,
      allowFailure: true,
    });
    if (refLock && sinceLock) {
      const prevHash = computeNativeDepsHash(sinceLock, {
        nodeMajor: readNodeMajorAtRef(repoRoot, prevMinTag, gitExec) ?? "26",
      });
      const nextHash = computeNativeDepsHash(refLock, {
        nodeMajor: readNodeMajorAtRef(repoRoot, ref, gitExec) ?? "26",
      });
      nativeDepsLockChanged = prevHash.hash !== nextHash.hash;
    }
  }

  return resolveUnifiedMinShellVersion({
    inputMinShell,
    releaseVersion,
    prevManifest,
    changedFilesSincePrevMin,
    prevMinTagFound: true,
    nativeDepsLockChanged,
  });
}

export function parseHttpApiJson(raw) {
  let offset = 0;
  while (raw.startsWith("HTTP/", offset)) {
    const crlf = raw.indexOf("\r\n\r\n", offset);
    const lf = raw.indexOf("\n\n", offset);
    if (crlf >= 0 && (lf < 0 || crlf < lf)) {
      offset = crlf + 4;
    } else if (lf >= 0) {
      offset = lf + 2;
    } else {
      break;
    }
  }
  return JSON.parse(raw.slice(offset));
}

export function inspectLatestReleaseProbe(raw) {
  const rel = parseHttpApiJson(raw);
  const names = new Set((rel.assets ?? []).map((asset) => asset?.name));
  return {
    tag: typeof rel.tag_name === "string" ? rel.tag_name : "",
    hasManifest: names.has("app-manifest.json"),
    hasSig: names.has("app-manifest.json.sig"),
  };
}

export function extractPublicKeyPem(
  updateManifestTsPath = DEFAULT_UPDATE_MANIFEST_TS,
) {
  const src = readFileSync(updateManifestTsPath, "utf8");
  const match =
    /-----BEGIN PUBLIC KEY-----[\s\S]+?-----END PUBLIC KEY-----/.exec(src);
  if (!match) {
    throw new Error(
      `Built-in UPDATE_PUBLIC_KEY not found in ${updateManifestTsPath}`,
    );
  }
  return match[0];
}

export function verifyManifestSignatureFile(
  manifestPath,
  sigPath,
  updateManifestTsPath = DEFAULT_UPDATE_MANIFEST_TS,
) {
  const pubPem = extractPublicKeyPem(updateManifestTsPath);
  const manifestBytes = readFileSync(manifestPath);
  const sig = Buffer.from(readFileSync(sigPath, "utf8").trim(), "base64");
  if (!verify(null, manifestBytes, createPublicKey(pubPem), sig)) {
    throw new Error(
      `Signature verification failed for ${path.basename(manifestPath)} against UPDATE_PUBLIC_KEY`,
    );
  }
  const parsed = JSON.parse(manifestBytes.toString("utf8"));
  if (parsed.schema !== 3) {
    throw new Error(`Expected schema 3 manifest, got ${parsed.schema}`);
  }
  return parsed;
}

/**
 * Merges per-job 2+1 bundle descriptors uploaded by build-bundle-* jobs into
 * the `built.json` structure consumed by `build-app-bundles.mjs --mode assemble-manifest`.
 */
export function collectBuiltBundles(inDir) {
  const built = {};
  const webMeta = path.join(inDir, "web/web.json");
  if (existsSync(webMeta)) {
    const info = JSON.parse(readFileSync(webMeta, "utf8"));
    info.filePath = path.join(inDir, "web/bundles/web", info.fileName);
    built.web = info;
  }

  for (const [bundleId, dirName] of [
    ["backend", "backend"],
    ["node-native-deps", "node-native-deps"],
  ]) {
    const map = {};
    for (const target of PLATFORM_TARGETS) {
      const metaPath = path.join(inDir, dirName, `${bundleId}-${target}.json`);
      if (existsSync(metaPath)) {
        const info = JSON.parse(readFileSync(metaPath, "utf8"));
        info.filePath = path.join(
          inDir,
          dirName,
          "bundles",
          bundleId,
          info.fileName,
        );
        map[target] = info;
      }
    }
    if (Object.keys(map).length > 0) {
      built[bundleId] = map;
    }
  }

  return built;
}

function sha256File(filePath) {
  return createHash("sha256").update(readFileSync(filePath)).digest("hex");
}

/**
 * Self-verifies the assembled Schema 3 app-manifest.json(.sig) and every
 * changed `.tar.zst` bundle listed in `manifest-summary.json`, then copies
 * them into `releaseDir` beside the full desktop installers.
 */
export function verifyAndStageUnifiedBundleAssets({
  manifestDir,
  releaseDir,
  updateManifestTsPath = DEFAULT_UPDATE_MANIFEST_TS,
  requireSignature = false,
}) {
  const manifestPath = path.join(manifestDir, "app-manifest.json");
  const sigPath = path.join(manifestDir, "app-manifest.json.sig");
  const summaryPath = path.join(manifestDir, "manifest-summary.json");

  const manifestBytes = readFileSync(manifestPath);
  const manifest = JSON.parse(manifestBytes.toString("utf8"));
  if (manifest.schema !== 3) {
    throw new Error(`Expected schema 3 manifest, got ${manifest.schema}`);
  }

  const hasSig = existsSync(sigPath);
  if (requireSignature && !hasSig) {
    throw new Error(
      "Missing required app-manifest.json.sig for signed unified release",
    );
  }
  if (hasSig) {
    verifyManifestSignatureFile(manifestPath, sigPath, updateManifestTsPath);
  }

  const summary = JSON.parse(readFileSync(summaryPath, "utf8"));
  const stagedFiles = ["app-manifest.json", "manifest-summary.json"];
  if (hasSig) stagedFiles.push("app-manifest.json.sig");

  for (const name of stagedFiles) {
    copyFileSync(path.join(manifestDir, name), path.join(releaseDir, name));
  }

  for (const item of summary.filesToUpload ?? []) {
    if (!item.filePath || !existsSync(item.filePath)) {
      throw new Error(`Missing bundle file for upload: ${item.fileName}`);
    }
    const actualSha = sha256File(item.filePath);
    if (actualSha !== item.sha256) {
      throw new Error(
        `SHA-256 mismatch for ${item.fileName}: expected ${item.sha256}, got ${actualSha}`,
      );
    }
    copyFileSync(item.filePath, path.join(releaseDir, item.fileName));
    stagedFiles.push(item.fileName);
  }

  return { stagedFiles, summary, manifest };
}

export function formatUnifiedReleaseSummary({
  manifest,
  summary,
  tag,
  repo,
  minShellReason = "",
  publish = "true",
}) {
  const fmtSize = (bytes) => `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
  const shellTargetCount = Object.keys(manifest.shell?.packages ?? {}).length;
  const minShellDetail = minShellReason
    ? `\`${manifest.compat.minShellVersion}\` (${minShellReason})`
    : `\`${manifest.compat.minShellVersion}\``;

  const lines = [
    `## Linger Unified Desktop + 2+1 Release - \`${tag}\``,
    "",
    `- **Release URL**: ${publish === "true" ? `https://github.com/${repo}/releases/tag/${tag}` : "dry-run workflow artifacts only"}`,
    `- **Channel**: \`${manifest.channel}\` | **App Version**: \`${manifest.appVersion}\``,
    `- **Min Shell Version**: ${minShellDetail}`,
    `- **Embedded Shell Packages**: ${shellTargetCount} target(s)${manifest.shell?.version ? ` (\`${manifest.shell.version}\`)` : ""}`,
    `- **Rollback Safe**: \`${manifest.compat.rollbackSafe}\` | **DB Epoch**: \`${manifest.compat.dbSchemaEpoch}\` | **Rollout**: \`${manifest.rollout.percent}%\`${manifest.rollout.urgent ? " (**urgent**)" : ""}`,
    `- **Changed 2+1 Bundles**: ${summary.changedBundles.length ? summary.changedBundles.map((b) => `\`${b}\``).join(", ") : "_none (all inherited)_"}`,
    `- **Inherited 2+1 Bundles**: ${summary.inheritedBundles.length ? summary.inheritedBundles.map((b) => `\`${b}\``).join(", ") : "_none_"}`,
    "",
    "### Uploaded 2+1 Bundle Archives",
    "| Bundle | Target | File | Size |",
    "|---|---|---|---|",
    ...(summary.filesToUpload.length
      ? summary.filesToUpload.map(
          (f) =>
            `| \`${f.bundleId}\` | \`${f.target ?? "noarch"}\` | \`${f.fileName}\` | ${fmtSize(f.size)} |`,
        )
      : [
          "| _none_ | - | _all 2+1 bundles inherited from previous release_ | 0 MB |",
        ]),
    "",
  ];
  return `${lines.join("\n")}\n`;
}

function parseFlag(args, name) {
  const idx = args.indexOf(name);
  return idx >= 0 ? args[idx + 1] : undefined;
}

if (
  process.argv[1] &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  const [subcommand, ...args] = process.argv.slice(2);
  if (subcommand === "inspect-latest-probe") {
    const filePath = parseFlag(args, "--file");
    if (!filePath) {
      throw new Error("inspect-latest-probe requires --file");
    }
    const raw = readFileSync(path.resolve(filePath), "utf8");
    const info = inspectLatestReleaseProbe(raw);
    process.stdout.write(`${JSON.stringify(info)}\n`);
  } else if (subcommand === "resolve-min-shell") {
    const releaseVersion = parseFlag(args, "--version");
    const inputMinShell = parseFlag(args, "--input") ?? "auto";
    const prevPath = parseFlag(args, "--prev-manifest");
    const ref = parseFlag(args, "--ref") ?? "HEAD";
    const repoRoot = path.resolve(parseFlag(args, "--repo") ?? REPO_ROOT);
    const prevManifest = prevPath
      ? JSON.parse(readFileSync(path.resolve(prevPath), "utf8"))
      : null;
    const result = resolveUnifiedMinShellFromGit({
      repoRoot,
      ref,
      releaseVersion,
      inputMinShell,
      prevManifest,
    });
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  } else if (subcommand === "verify-manifest") {
    const manifestPath = parseFlag(args, "--manifest");
    const sigPath = parseFlag(args, "--sig");
    const updateManifestTsPath =
      parseFlag(args, "--update-manifest-ts") ?? DEFAULT_UPDATE_MANIFEST_TS;
    if (!manifestPath || !sigPath) {
      throw new Error("verify-manifest requires --manifest and --sig");
    }
    const parsed = verifyManifestSignatureFile(
      path.resolve(manifestPath),
      path.resolve(sigPath),
      path.resolve(updateManifestTsPath),
    );
    process.stdout.write(
      `Verified Schema 3 manifest: ${parsed.appVersion} (${parsed.releaseId})\n`,
    );
  } else if (subcommand === "collect-built") {
    const inDir = parseFlag(args, "--in");
    const outPath = parseFlag(args, "--out");
    if (!inDir || !outPath) {
      throw new Error("collect-built requires --in and --out");
    }
    const built = collectBuiltBundles(path.resolve(inDir));
    writeFileSync(
      path.resolve(outPath),
      `${JSON.stringify(built, null, 2)}\n`,
      "utf8",
    );
  } else if (subcommand === "stage-assets") {
    const manifestDir = parseFlag(args, "--manifest-dir");
    const releaseDir = parseFlag(args, "--release-dir");
    const updateManifestTsPath =
      parseFlag(args, "--update-manifest-ts") ?? DEFAULT_UPDATE_MANIFEST_TS;
    if (!manifestDir || !releaseDir) {
      throw new Error("stage-assets requires --manifest-dir and --release-dir");
    }
    const result = verifyAndStageUnifiedBundleAssets({
      manifestDir: path.resolve(manifestDir),
      releaseDir: path.resolve(releaseDir),
      updateManifestTsPath: path.resolve(updateManifestTsPath),
      requireSignature: args.includes("--require-signature"),
    });
    process.stdout.write(
      `Staged ${result.stagedFiles.length} unified bundle asset(s): ${result.stagedFiles.join(", ")}\n`,
    );
  } else if (subcommand === "summary") {
    const manifestDir = parseFlag(args, "--manifest-dir");
    const tag = parseFlag(args, "--tag");
    const repo = parseFlag(args, "--repo") ?? "simplexai-labs/linger";
    const minShellReason = parseFlag(args, "--min-shell-reason") ?? "";
    const publish = parseFlag(args, "--publish") ?? "true";
    const outPath = parseFlag(args, "--out");
    if (!manifestDir || !tag) {
      throw new Error("summary requires --manifest-dir and --tag");
    }
    const manifest = JSON.parse(
      readFileSync(
        path.join(path.resolve(manifestDir), "app-manifest.json"),
        "utf8",
      ),
    );
    const summary = JSON.parse(
      readFileSync(
        path.join(path.resolve(manifestDir), "manifest-summary.json"),
        "utf8",
      ),
    );
    const markdown = formatUnifiedReleaseSummary({
      manifest,
      summary,
      tag,
      repo,
      minShellReason,
      publish,
    });
    if (outPath) {
      appendFileSync(outPath, markdown, "utf8");
    } else {
      process.stdout.write(markdown);
    }
  } else {
    throw new Error(
      `Unknown unified-release-plan subcommand: ${String(subcommand)}`,
    );
  }
}
