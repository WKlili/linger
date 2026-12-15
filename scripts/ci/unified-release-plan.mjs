// Deterministic planning, signature verification, asset staging, and workflow
// summary helpers shared by both desktop-release.yml (unified stable) and
// app-release.yml (prerelease beta/canary).
//
// Usage:
//   node scripts/ci/unified-release-plan.mjs inspect-latest-probe \
//     --file <gh-api-include-output>
//   node scripts/ci/unified-release-plan.mjs resolve-min-shell \
//     --version <X.Y.Z> [--input <auto|X.Y.Z>] [--prev-manifest <path>] \
//     [--ref HEAD] [--repo <dir>]
//   node scripts/ci/unified-release-plan.mjs verify-manifest \
//     --manifest <path> --sig <path> [--update-manifest-ts <path>]
//   node scripts/ci/unified-release-plan.mjs collect-built \
//     --in <dir> --out <built.json>
//   node scripts/ci/unified-release-plan.mjs stage-assets \
//     --manifest-dir <dir> --release-dir <dir> [--channel-dir <dir>] \
//     [--include-changelog] [--write-checksums] [--require-signature] \
//     [--update-manifest-ts <path>]
//   node scripts/ci/unified-release-plan.mjs summary \
//     --manifest-dir <dir> --tag <tag> --repo <owner/name> \
//     [--min-shell-reason <reason>] [--publish <true|false>] [--out <path>]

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

import {
  resolveUnifiedMinShellFromGit,
  resolveUnifiedMinShellVersion,
} from "./release-classification.mjs";
import { PLATFORM_TARGETS } from "../../apps/desktop/scripts/compute-bundle-inputs.mjs";

export { resolveUnifiedMinShellFromGit, resolveUnifiedMinShellVersion };

const REPO_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../..",
);
const DEFAULT_UPDATE_MANIFEST_TS = path.join(
  REPO_ROOT,
  "apps/desktop/src/main/update-manifest.ts",
);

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
 * Merges per-job 2+1 bundle descriptors uploaded by app-bundle-build jobs into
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

function writeChecksumsFile(dir, names) {
  const sorted = [...new Set(names)].sort();
  const lines = sorted.map(
    (name) => `${sha256File(path.join(dir, name))}  ${name}`,
  );
  writeFileSync(
    path.join(dir, "SHA256SUMS.txt"),
    `${lines.join("\n")}\n`,
    "utf8",
  );
}

/**
 * Self-verifies the assembled Schema 3 app-manifest.json(.sig) and every
 * changed `.tar.zst` bundle listed in `manifest-summary.json`, then copies
 * them into `releaseDir` (and optionally a floating `channelDir` pointer,
 * writing `SHA256SUMS.txt` when requested).
 */
export function verifyAndStageUnifiedBundleAssets({
  manifestDir,
  releaseDir,
  channelDir = null,
  includeChangelog = false,
  writeChecksums = false,
  updateManifestTsPath = DEFAULT_UPDATE_MANIFEST_TS,
  requireSignature = false,
}) {
  const manifestPath = path.join(manifestDir, "app-manifest.json");
  const sigPath = path.join(manifestDir, "app-manifest.json.sig");
  const summaryPath = path.join(manifestDir, "manifest-summary.json");
  const changelogPath = path.join(manifestDir, "changelog.json");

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
  const commonFiles = ["app-manifest.json", "manifest-summary.json"];
  if (includeChangelog && existsSync(changelogPath)) {
    commonFiles.push("changelog.json");
  }
  if (hasSig) commonFiles.push("app-manifest.json.sig");

  const stagedFiles = [...commonFiles];
  for (const name of commonFiles) {
    copyFileSync(path.join(manifestDir, name), path.join(releaseDir, name));
    if (channelDir) {
      copyFileSync(path.join(manifestDir, name), path.join(channelDir, name));
    }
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

  if (writeChecksums) {
    writeChecksumsFile(releaseDir, stagedFiles);
    if (channelDir) {
      writeChecksumsFile(channelDir, commonFiles);
    }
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
  const heading = tag.startsWith("app-v")
    ? `## Linger Prerelease 2+1 App Bundle Release - \`${tag}\``
    : `## Linger Unified Desktop + 2+1 Release - \`${tag}\``;

  const lines = [
    heading,
    "",
    `- **Release URL**: ${publish === "true" ? `https://github.com/${repo}/releases/tag/${tag}` : "dry-run workflow artifacts only"}`,
    `- **Channel**: \`${manifest.channel}\` | **App Version**: \`${manifest.appVersion}\``,
    `- **Min Shell Version**: ${minShellDetail}`,
    ...(manifest.shell
      ? [
          `- **Embedded Shell Packages**: ${shellTargetCount} target(s)${manifest.shell.version ? ` (\`${manifest.shell.version}\`)` : ""}`,
        ]
      : []),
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
    const channelDir = parseFlag(args, "--channel-dir");
    const updateManifestTsPath =
      parseFlag(args, "--update-manifest-ts") ?? DEFAULT_UPDATE_MANIFEST_TS;
    if (!manifestDir || !releaseDir) {
      throw new Error("stage-assets requires --manifest-dir and --release-dir");
    }
    const result = verifyAndStageUnifiedBundleAssets({
      manifestDir: path.resolve(manifestDir),
      releaseDir: path.resolve(releaseDir),
      channelDir: channelDir ? path.resolve(channelDir) : null,
      includeChangelog: args.includes("--include-changelog"),
      writeChecksums: args.includes("--write-checksums"),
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
