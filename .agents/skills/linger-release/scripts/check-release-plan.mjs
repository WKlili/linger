#!/usr/bin/env node
// Deterministic Linger release mode & version checker.
// Classifies changes since the latest release tag into:
//   - "desktop" (shell changed -> unified desktop-vX.Y.Z with minShellVersion=X.Y.Z)
//   - "app"     (2+1 incremental-compatible -> unified desktop-vX.Y.Z on stable
//                inheriting minShellVersion, or prerelease app-vX.Y.Z on beta/canary)
//   - "none"    (only docs/tests/CI changed)
// Reuses apps/desktop/scripts/compute-bundle-inputs.mjs,
// scripts/prepare-source-archive.mjs, and scripts/ci/changelog.mjs.
// Requires repository dependencies installed (`pnpm install`).

import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  BUNDLE_INPUT_SPECS,
  computeNativeDepsHash,
  planBundleBuilds,
} from "../../../../apps/desktop/scripts/compute-bundle-inputs.mjs";
import {
  baseSemverOf,
  compareSemver,
} from "../../../../scripts/ci/changelog.mjs";
import { SOURCE_SKELETON_FILES } from "../../../../scripts/prepare-source-archive.mjs";

const REPO_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../../..",
);
const DEFAULT_RELEASE_REPO =
  process.env.RELEASE_REPO || "simplexai-labs/linger";
const SEMVER_RE = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z][0-9A-Za-z.-]*))?$/;
const VALID_CHANNELS = new Set(["stable", "beta", "canary"]);

// Paths whose non-test changes require a full desktop-vX.Y.Z installer.
// Includes Electron shell, native packaging/distribution, bundled Computer
// Tools, bundled installer, @linger/local-installation, and source skeleton.
export const SHELL_REQUIRED_PREFIXES = [
  "apps/desktop/src/",
  "apps/desktop/packaging/",
  "apps/desktop/distribution/",
  "apps/desktop/resources/",
  "apps/linger-installer/",
  "packages/local-installation/",
  "apps/computer/tools/",
  "apps/computer/assets/cursor-themes/",
  "apps/computer/local-daemon/cmd/linger-pi-launcher/",
  "patches/playwright-core@",
];

// Exceptions under SHELL_REQUIRED_PREFIXES that ARE delivered by 2+1 bundles.
export const SHELL_REQUIRED_EXCEPTIONS = new Set([
  "packages/local-installation/src/v2-esm-resolve.mjs",
]);

export const SHELL_REQUIRED_EXACT = new Set([
  "apps/desktop/package.json",
  "apps/desktop/build.mjs",
  "apps/desktop/scripts/build-steps.mjs",
  "apps/desktop/scripts/build-shell-seed-manifest.mjs",
  "apps/desktop/scripts/stage-bundled-localmodels-kit.mjs",
  "apps/desktop/scripts/stage-computer-tools.mjs",
  "apps/desktop/scripts/diagnostics-upload-url.mjs",
  "apps/desktop/scripts/teamhub.sh",
  "apps/computer/scripts/bundle-computer-tools.mjs",
  "scripts/computer-tool-bundle.mjs",
  "scripts/local-computer-node-distributions.mjs",
  "scripts/prepare-local-computer-release.mjs",
  "scripts/prepare-source-archive.mjs",
  // apps/teamhub/go.mod is only a directory marker in the offline skeleton;
  // actual TeamHub Go dependency updates ship in the 2+1 backend bundle.
  ...SOURCE_SKELETON_FILES.filter((file) => file !== "apps/teamhub/go.mod"),
  ".node-version",
]);

export const SHELL_ADVISORY_PATHS = new Set([
  ".github/workflows/desktop-release.yml",
  "scripts/ci/desktop-release.sh",
]);

const TEST_OR_DOC_EXCLUDE = [
  /(?:^|\/)__tests__\//,
  /\.(?:test|spec)\.[cm]?[jt]sx?$/,
  /_test\.go$/,
  /_test\.py$/,
  /(?:^|\/)test_[^/]+\.py$/,
  /\.d\.mts$/,
  /(?:^|\/)AGENTS\.md$/,
  /(?:^|\/)README\.md$/,
];

const DESTRUCTIVE_SQL_RE =
  /\b(?:DROP\s+TABLE|DROP\s+COLUMN|ALTER\s+TABLE\s+\S+\s+DROP|ALTER\s+COLUMN\s+\S+\s+(?:SET\s+DATA\s+)?TYPE|ALTER\s+TYPE|TRUNCATE\s+TABLE)\b/i;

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

export function isTestOrDoc(filePath) {
  return TEST_OR_DOC_EXCLUDE.some((re) => re.test(filePath));
}

export function matchesBundleSpec(filePath, spec) {
  if (spec.exclude?.some((re) => re.test(filePath))) return false;
  return spec.paths.some((p) => filePath === p || filePath.startsWith(`${p}/`));
}

export function classifyChangedFiles(
  files,
  { nativeDepsLockChanged = true } = {},
) {
  const shellRequired = [];
  const shellAdvisory = [];
  const migrations = [];
  const appBundles = { web: [], backend: [], "node-native-deps": [] };
  const other = [];

  for (const file of files) {
    if (!file) continue;
    if (SHELL_ADVISORY_PATHS.has(file)) {
      shellAdvisory.push(file);
      continue;
    }
    if (isTestOrDoc(file)) {
      other.push(file);
      continue;
    }
    if (file.startsWith("apps/teamhub/migrations/") && file.endsWith(".sql")) {
      migrations.push(file);
    }

    const isShellPath =
      !SHELL_REQUIRED_EXCEPTIONS.has(file) &&
      (SHELL_REQUIRED_EXACT.has(file) ||
        SHELL_REQUIRED_PREFIXES.some((prefix) => file.startsWith(prefix)));
    if (isShellPath) {
      shellRequired.push(file);
      // .node-version also affects node-native-deps
      if (file === ".node-version") {
        appBundles["node-native-deps"].push(file);
      }
      continue;
    }

    let matchedAnyBundle = false;
    for (const [bundleId, spec] of Object.entries(BUNDLE_INPUT_SPECS)) {
      const matchedLock =
        Boolean(spec.usesNativeDepsLock) &&
        file === "pnpm-lock.yaml" &&
        nativeDepsLockChanged;
      if (matchesBundleSpec(file, spec) || matchedLock) {
        appBundles[bundleId].push(file);
        matchedAnyBundle = true;
      }
    }
    if (!matchedAnyBundle) {
      other.push(file);
    }
  }

  return { shellRequired, shellAdvisory, migrations, appBundles, other };
}

export function parseReleaseTag(tag) {
  if (typeof tag !== "string") return null;
  if (tag.startsWith("desktop-v")) {
    const version = tag.slice("desktop-v".length);
    if (SEMVER_RE.test(version)) {
      return {
        kind: "desktop",
        tag,
        version,
        prerelease: version.includes("-"),
      };
    }
  }
  if (tag.startsWith("app-v")) {
    const version = tag.slice("app-v".length);
    if (SEMVER_RE.test(version)) {
      return { kind: "app", tag, version, prerelease: version.includes("-") };
    }
  }
  return null;
}

export function computeNextPatchVersion(versions) {
  const stable = versions
    .filter(
      (v) => typeof v === "string" && SEMVER_RE.test(v) && !v.includes("-"),
    )
    .sort((a, b) => compareSemver(b, a));
  if (stable.length === 0) return "0.1.0";
  const [, major, minor, patch] = SEMVER_RE.exec(stable[0]);
  return `${Number(major)}.${Number(minor)}.${Number(patch) + 1}`;
}

/**
 * Validates that a proposed release version does not reuse or downgrade any
 * already-published desktop-v*, app-v*, draft-release, or channel-manifest
 * version.
 */
export function validateProposedVersion(candidate, occupiedVersions) {
  if (typeof candidate !== "string" || !SEMVER_RE.test(candidate)) {
    throw new Error(
      `Invalid SemVer version "${String(candidate)}". Expected X.Y.Z or X.Y.Z-prerelease.`,
    );
  }
  const normalizedKnown = occupiedVersions.filter(
    (v) => typeof v === "string" && SEMVER_RE.test(v),
  );
  if (normalizedKnown.includes(candidate)) {
    throw new Error(
      `Version ${candidate} is already used across desktop-v*/app-v* releases or channel manifest. Never reuse the same X.Y.Z across desktop-v* and app-v* releases; use ${computeNextPatchVersion(normalizedKnown)} instead.`,
    );
  }
  const stableKnown = normalizedKnown
    .filter((v) => !v.includes("-"))
    .sort((a, b) => compareSemver(b, a));
  if (stableKnown.length > 0) {
    const highestStable = stableKnown[0];
    const candidateBase = baseSemverOf(candidate);
    if (compareSemver(candidateBase, highestStable) <= 0) {
      throw new Error(
        `Version ${candidate} is not strictly greater than the latest released stable version ${highestStable}. Reusing or downgrading a version fails changelog validation and client updater comparisons; use ${computeNextPatchVersion(normalizedKnown)} or higher.`,
      );
    }
  }
  return candidate;
}

export function stripSqlComments(sql) {
  return sql.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/--[^\n]*/g, " ");
}

export function hasDestructiveSql(sql) {
  if (typeof sql !== "string" || !sql) return false;
  return DESTRUCTIVE_SQL_RE.test(stripSqlComments(sql));
}

function listLocalReleaseTags(cwd, gitExec) {
  const out = gitExec(["tag", "-l", "desktop-v*", "app-v*"], {
    cwd,
    allowFailure: true,
  });
  return out
    .split("\n")
    .map((t) => parseReleaseTag(t.trim()))
    .filter(Boolean);
}

function readChangelogVersions(cwd, ref, gitExec) {
  const fromRef = gitExec(["show", `${ref}:docs/changelog/releases.json`], {
    cwd,
    allowFailure: true,
  });
  if (fromRef) {
    try {
      const data = JSON.parse(fromRef);
      return (data.releases ?? []).map((r) => r.version).filter(Boolean);
    } catch {
      // Fall back to worktree file if ref content could not be parsed.
    }
  }
  const p = path.join(cwd, "docs/changelog/releases.json");
  if (!existsSync(p)) return [];
  const data = JSON.parse(readFileSync(p, "utf8"));
  return (data.releases ?? []).map((r) => r.version).filter(Boolean);
}

function readNodeMajorAtRef(cwd, ref, gitExec) {
  const raw = gitExec(["show", `${ref}:.node-version`], {
    cwd,
    allowFailure: true,
  });
  const match = /^v?(\d+)/.exec(raw.trim());
  return match ? match[1] : undefined;
}

function hasNativeDepsLockChanged(
  cwd,
  sinceRef,
  targetRef,
  changedFiles,
  gitExec,
) {
  if (!changedFiles.includes("pnpm-lock.yaml")) return true;
  const refLock = gitExec(["show", `${targetRef}:pnpm-lock.yaml`], {
    cwd,
    allowFailure: true,
  });
  const sinceLock = gitExec(["show", `${sinceRef}:pnpm-lock.yaml`], {
    cwd,
    allowFailure: true,
  });
  if (!refLock || !sinceLock) return true;
  const prevNative = computeNativeDepsHash(sinceLock, {
    nodeMajor: readNodeMajorAtRef(cwd, sinceRef, gitExec) ?? "26",
  });
  const nextNative = computeNativeDepsHash(refLock, {
    nodeMajor: readNodeMajorAtRef(cwd, targetRef, gitExec) ?? "26",
  });
  return prevNative.hash !== nextNative.hash;
}

/**
 * Resolves `compat.minShellVersion` for a unified `desktop-v<version>` release.
 *
 * Shared by both CI (`scripts/ci/unified-release-plan.mjs`) and pre-flight
 * checks (`check-release-plan.mjs`) so local predictions and CI agree 100%.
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
 * Resolves `compat.minShellVersion` against a git checkout by diffing
 * `desktop-v<prevMinShell>..ref` when a prior verified Schema 3 manifest exists.
 */
export function resolveUnifiedMinShellFromGit({
  repoRoot = REPO_ROOT,
  ref = "HEAD",
  releaseVersion,
  inputMinShell = "auto",
  prevManifest = null,
  gitExec = defaultGitExec,
}) {
  const normalizedInput =
    typeof inputMinShell === "string" ? inputMinShell.trim() : "";
  const prevMin = prevManifest?.compat?.minShellVersion?.trim();
  if (!prevMin || (normalizedInput && normalizedInput !== "auto")) {
    return resolveUnifiedMinShellVersion({
      inputMinShell: normalizedInput || "auto",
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
      inputMinShell: normalizedInput || "auto",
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

  const nativeDepsLockChanged = hasNativeDepsLockChanged(
    repoRoot,
    prevMinTag,
    ref,
    changedFilesSincePrevMin,
    gitExec,
  );

  return resolveUnifiedMinShellVersion({
    inputMinShell: normalizedInput || "auto",
    releaseVersion,
    prevManifest,
    changedFilesSincePrevMin,
    prevMinTagFound: true,
    nativeDepsLockChanged,
  });
}

function extractExecErrorMessage(error) {
  const stderr =
    error && typeof error === "object" && "stderr" in error && error.stderr
      ? String(error.stderr).trim()
      : "";
  if (stderr) return stderr.split("\n")[0];
  return error instanceof Error ? error.message : String(error);
}

function isHttp404Error(error) {
  const text = `${extractExecErrorMessage(error)} ${error instanceof Error ? error.message : ""}`;
  return /\b404\b|not found/i.test(text);
}

function probeGithubState({ repo, channel, offline }) {
  const channelSource =
    channel === "stable" ? "releases/latest" : `channel-${channel}`;
  if (offline) {
    return {
      checked: false,
      latestDesktopTag: null,
      channelStatus: "skipped",
      channelSource,
      channelError: null,
      channelManifest: null,
      remoteTags: [],
      draftTags: [],
    };
  }
  let latestDesktopTag = null;
  let channelManifest = null;
  let channelStatus;
  let channelError = null;
  const remoteTags = [];
  const draftTags = [];

  try {
    const relJson = execFileSync(
      "gh",
      [
        "release",
        "list",
        "--repo",
        repo,
        "--limit",
        "50",
        "--json",
        "tagName,isDraft,isPrerelease,isLatest",
      ],
      { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
    );
    const releases = JSON.parse(relJson);
    for (const r of releases) {
      const parsed = parseReleaseTag(r.tagName);
      if (r.isDraft) {
        if (parsed) draftTags.push(parsed);
        continue;
      }
      if (parsed) remoteTags.push(parsed);
      if (r.isLatest && r.tagName?.startsWith("desktop-v")) {
        latestDesktopTag = r.tagName;
      }
    }
  } catch (error) {
    return {
      checked: false,
      latestDesktopTag: null,
      channelStatus: "skipped",
      channelSource,
      channelError: extractExecErrorMessage(error),
      channelManifest: null,
      remoteTags: [],
      draftTags: [],
    };
  }

  let downloadTag = `channel-${channel}`;
  if (channel === "stable") {
    try {
      const latestRaw = execFileSync(
        "gh",
        ["api", `repos/${repo}/releases/latest`],
        {
          encoding: "utf8",
          stdio: ["ignore", "pipe", "pipe"],
        },
      );
      const latest = JSON.parse(latestRaw);
      const assetNames = new Set((latest.assets ?? []).map((a) => a?.name));
      if (!assetNames.has("app-manifest.json")) {
        return {
          checked: true,
          latestDesktopTag: latest.tag_name ?? latestDesktopTag,
          channelStatus: "missing",
          channelSource,
          channelError: null,
          channelManifest: null,
          remoteTags,
          draftTags,
        };
      }
      downloadTag = latest.tag_name;
      if (
        typeof latest.tag_name === "string" &&
        latest.tag_name.startsWith("desktop-v")
      ) {
        latestDesktopTag = latest.tag_name;
      }
    } catch (error) {
      if (isHttp404Error(error)) {
        return {
          checked: true,
          latestDesktopTag,
          channelStatus: "missing",
          channelSource,
          channelError: null,
          channelManifest: null,
          remoteTags,
          draftTags,
        };
      }
      return {
        checked: true,
        latestDesktopTag,
        channelStatus: "error",
        channelSource,
        channelError: extractExecErrorMessage(error),
        channelManifest: null,
        remoteTags,
        draftTags,
      };
    }
  } else {
    // Distinguish uninitialized prerelease channel (HTTP 404) from transient
    // network, rate-limit, auth, or missing-asset failures.
    try {
      execFileSync(
        "gh",
        ["api", `repos/${repo}/releases/tags/channel-${channel}`],
        {
          encoding: "utf8",
          stdio: ["ignore", "pipe", "pipe"],
        },
      );
    } catch (error) {
      if (isHttp404Error(error)) {
        return {
          checked: true,
          latestDesktopTag,
          channelStatus: "missing",
          channelSource,
          channelError: null,
          channelManifest: null,
          remoteTags,
          draftTags,
        };
      }
      return {
        checked: true,
        latestDesktopTag,
        channelStatus: "error",
        channelSource,
        channelError: extractExecErrorMessage(error),
        channelManifest: null,
        remoteTags,
        draftTags,
      };
    }
  }

  const tmpDir = mkdtempSync(path.join(os.tmpdir(), "linger-release-check-"));
  try {
    execFileSync(
      "gh",
      [
        "release",
        "download",
        downloadTag,
        "--repo",
        repo,
        "-p",
        "app-manifest.json",
        "-D",
        tmpDir,
      ],
      { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
    );
    const manifestPath = path.join(tmpDir, "app-manifest.json");
    if (existsSync(manifestPath)) {
      channelManifest = JSON.parse(readFileSync(manifestPath, "utf8"));
      channelStatus = "ready";
    } else {
      channelStatus = "error";
      channelError = `${downloadTag} release is missing app-manifest.json`;
    }
  } catch (error) {
    channelManifest = null;
    channelStatus = "error";
    channelError = extractExecErrorMessage(error);
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }

  return {
    checked: true,
    latestDesktopTag,
    channelStatus,
    channelSource,
    channelError,
    channelManifest,
    remoteTags,
    draftTags,
  };
}

function inspectDestructiveMigrations(migrations, ref, cwd, gitExec) {
  const risky = [];
  for (const file of migrations) {
    const content = gitExec(["show", `${ref}:${file}`], {
      cwd,
      allowFailure: true,
    });
    if (hasDestructiveSql(content)) {
      risky.push(file);
    }
  }
  return risky;
}

export function parseArgs(argv) {
  const opts = {
    ref: "HEAD",
    since: undefined,
    channel: "stable",
    repo: DEFAULT_RELEASE_REPO,
    version: undefined,
    offline: false,
    json: false,
    help: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "-h" || arg === "--help") {
      opts.help = true;
      continue;
    }
    if (arg === "--offline") {
      opts.offline = true;
      continue;
    }
    if (arg === "--json") {
      opts.json = true;
      continue;
    }
    if (
      arg === "--since" ||
      arg === "--ref" ||
      arg === "--channel" ||
      arg === "--repo" ||
      arg === "--version"
    ) {
      const value = argv[i + 1];
      if (!value || value.startsWith("-")) {
        throw new Error(`Flag ${arg} requires a value.`);
      }
      opts[arg.slice(2)] = value;
      i += 1;
      continue;
    }
    throw new Error(`Unknown argument: ${arg}`);
  }
  if (!VALID_CHANNELS.has(opts.channel)) {
    throw new Error(
      `Invalid --channel "${opts.channel}". Expected one of: stable, beta, canary.`,
    );
  }
  return opts;
}

function resolveChannelStatus(ghState) {
  if (ghState.channelStatus) return ghState.channelStatus;
  if (!ghState.checked) return "skipped";
  return ghState.channelManifest ? "ready" : "missing";
}

export function evaluateReleasePlan({
  repoRoot = REPO_ROOT,
  ref = "HEAD",
  since,
  channel = "stable",
  offline = false,
  repo = DEFAULT_RELEASE_REPO,
  version: proposedVersion,
  ghState: providedGhState,
  gitExec = defaultGitExec,
  changelogVersions: providedChangelogVersions,
  bundlePlan: providedBundlePlan,
} = {}) {
  if (!VALID_CHANNELS.has(channel)) {
    throw new Error(
      `Invalid channel "${channel}". Expected one of: stable, beta, canary.`,
    );
  }

  const localTags = listLocalReleaseTags(repoRoot, gitExec);
  const changelogVersions =
    providedChangelogVersions ?? readChangelogVersions(repoRoot, ref, gitExec);
  const ghState =
    providedGhState ?? probeGithubState({ repo, channel, offline });
  const channelStatus = resolveChannelStatus(ghState);
  const channelSource =
    ghState.channelSource ??
    (channel === "stable" ? "releases/latest" : `channel-${channel}`);
  const channelError = ghState.channelError ?? null;

  const dedupedTags = new Map();
  for (const tag of [...localTags, ...(ghState.remoteTags ?? [])]) {
    dedupedTags.set(tag.tag, tag);
  }
  const allTags = [...dedupedTags.values()];
  const stableTags = allTags
    .filter((t) => !t.prerelease)
    .sort((a, b) => compareSemver(b.version, a.version));
  const latestDesktop =
    (ghState.latestDesktopTag && parseReleaseTag(ghState.latestDesktopTag)) ||
    stableTags.find((t) => t.kind === "desktop") ||
    null;

  const sinceTag = since ?? stableTags[0]?.tag ?? latestDesktop?.tag;
  if (!sinceTag) {
    throw new Error(
      "Could not find a baseline desktop-v* or app-v* tag. Pass --since <tag> explicitly.",
    );
  }

  const resolvedSince = gitExec(
    ["rev-parse", "--verify", `${sinceTag}^{commit}`],
    { cwd: repoRoot, allowFailure: true },
  );
  if (!resolvedSince) {
    throw new Error(
      `Baseline tag ${sinceTag} is not in local git. Run 'git fetch --tags origin' first.`,
    );
  }

  const diffOut = gitExec(
    ["diff", "--name-only", "--no-renames", `${sinceTag}..${ref}`],
    { cwd: repoRoot },
  );
  const changedFiles = diffOut ? diffOut.split("\n").filter(Boolean) : [];

  // Compare native-deps hash when pnpm-lock.yaml changed so pure JS/TS lockfile
  // edits do not falsely trigger a node-native-deps rebuild.
  const refLock = gitExec(["show", `${ref}:pnpm-lock.yaml`], {
    cwd: repoRoot,
    allowFailure: true,
  });
  const refNodeMajor = readNodeMajorAtRef(repoRoot, ref, gitExec);
  const nativeDepsLockChanged = hasNativeDepsLockChanged(
    repoRoot,
    sinceTag,
    ref,
    changedFiles,
    gitExec,
  );

  const classified = classifyChangedFiles(changedFiles, {
    nativeDepsLockChanged,
  });

  const bundlePlan =
    providedBundlePlan ??
    planBundleBuilds(repoRoot, {
      ref,
      prevManifest: ghState.channelManifest,
      ...(refLock ? { lockfileText: refLock } : {}),
      ...(refNodeMajor ? { toolchain: { nodeMajor: refNodeMajor } } : {}),
    });

  const hasAppBundleChanges =
    classified.appBundles.web.length > 0 ||
    classified.appBundles.backend.length > 0 ||
    classified.appBundles["node-native-deps"].length > 0;

  let mode = "none";
  if (classified.shellRequired.length > 0) {
    mode = "desktop";
  } else if (hasAppBundleChanges) {
    mode = "app";
  }

  // Occupied versions come strictly from released tags, draft releases, and
  // the active channel manifest — never from docs/changelog/releases.json,
  // because Step 1 merges the upcoming release's changelog entry before tagging.
  const occupiedVersions = [
    ...allTags.map((t) => t.version),
    ...(ghState.draftTags ?? []).map((t) => t.version),
    ...(ghState.channelManifest?.appVersion
      ? [ghState.channelManifest.appVersion]
      : []),
  ];

  const baseNextVersion = proposedVersion
    ? validateProposedVersion(proposedVersion, occupiedVersions)
    : computeNextPatchVersion(occupiedVersions);

  // Stable releases ALWAYS ship as one unified `desktop-v<version>` Latest
  // Release containing both full installers and 2+1 incremental bundles.
  // Standalone `app-v*` releases are restricted to prerelease channels.
  const delivery =
    mode === "none"
      ? "none"
      : channel === "stable" || mode === "desktop"
        ? "unified-desktop-release"
        : "prerelease-app-bundle";

  const nextVersion =
    delivery === "prerelease-app-bundle" && !baseNextVersion.includes("-")
      ? `${baseNextVersion}-${channel}.1`
      : baseNextVersion;

  const nextTag =
    delivery === "unified-desktop-release"
      ? `desktop-v${nextVersion}`
      : delivery === "prerelease-app-bundle"
        ? `app-v${nextVersion}`
        : null;

  // Use the exact same `desktop-v<prevMinShell>..ref` resolution logic as CI
  // (`desktop-release.yml`) whenever we have a verified channel manifest or
  // know the channel is uninitialized, so pre-flight and CI never disagree.
  let minShellResolution = null;
  if (delivery === "unified-desktop-release") {
    if (mode === "desktop") {
      minShellResolution = {
        minShellVersion: nextVersion,
        reason: "shell-changed",
        shellRequiredFiles: classified.shellRequired,
      };
    } else if (channelStatus === "ready") {
      minShellResolution = resolveUnifiedMinShellFromGit({
        repoRoot,
        ref,
        releaseVersion: nextVersion,
        inputMinShell: "auto",
        prevManifest: ghState.channelManifest,
        gitExec,
      });
    } else if (channelStatus === "missing") {
      minShellResolution = {
        minShellVersion: nextVersion,
        reason: "initial-baseline",
        shellRequiredFiles: [],
      };
    }
  } else if (delivery === "prerelease-app-bundle") {
    minShellResolution =
      channelStatus === "ready" &&
      ghState.channelManifest?.compat?.minShellVersion
        ? {
            minShellVersion: ghState.channelManifest.compat.minShellVersion,
            reason: "inherited",
            shellRequiredFiles: [],
          }
        : latestDesktop
          ? {
              minShellVersion: latestDesktop.version,
              reason: "latest-desktop",
              shellRequiredFiles: [],
            }
          : null;
  }

  const recommendedMinShellVersion =
    minShellResolution?.minShellVersion ?? null;
  const effectiveShellRequiredFiles =
    classified.shellRequired.length > 0
      ? classified.shellRequired
      : (minShellResolution?.shellRequiredFiles ?? []);
  const shellUpgradeRequired =
    mode === "desktop" ||
    (delivery === "unified-desktop-release" &&
      recommendedMinShellVersion === nextVersion);

  const riskyMigrations = inspectDestructiveMigrations(
    classified.migrations,
    ref,
    repoRoot,
    gitExec,
  );

  const warnings = [];
  if (classified.shellAdvisory.length > 0 && !shellUpgradeRequired) {
    warnings.push(
      `Release workflow/script changed (${classified.shellAdvisory.join(", ")}); confirm whether min_shell_version should bump to ${nextVersion}.`,
    );
  }
  if (mode === "app" && channelStatus === "missing") {
    if (delivery === "unified-desktop-release") {
      warnings.push(
        `Latest release on ${repo} does not carry app-manifest.json yet; the first unified desktop-v* publish will build all 3 baseline 2+1 bundles (web + backend + node-native-deps) with minShellVersion=${nextVersion}.`,
      );
    } else {
      warnings.push(
        `channel-${channel} does not exist yet on ${repo}; the first app-v* publish will build all 3 baseline bundles (web + backend + node-native-deps).`,
      );
    }
  }
  if (channelStatus === "error") {
    warnings.push(
      `Could not fetch ${channelSource} manifest from ${repo} (${channelError ?? "unknown error"}); channel appVersion, min_shell_version, and bundle reuse checks were skipped.`,
    );
  }
  if (
    delivery === "unified-desktop-release" &&
    mode === "app" &&
    minShellResolution?.reason === "shell-changed"
  ) {
    warnings.push(
      `Shell files changed since desktop-v${ghState.channelManifest?.compat?.minShellVersion} (${effectiveShellRequiredFiles.slice(0, 3).join(", ")}${effectiveShellRequiredFiles.length > 3 ? ", ..." : ""}); CI auto mode will bump minShellVersion to ${nextVersion} (full shell upgrade).`,
    );
  }
  if (
    mode === "app" &&
    channelStatus === "ready" &&
    !shellUpgradeRequired &&
    ghState.channelManifest?.compat?.minShellVersion &&
    latestDesktop &&
    compareSemver(
      latestDesktop.version,
      ghState.channelManifest.compat.minShellVersion,
    ) > 0
  ) {
    const workflowName =
      delivery === "unified-desktop-release"
        ? "desktop-release.yml"
        : "app-release.yml";
    warnings.push(
      `${channelSource} minShellVersion is ${ghState.channelManifest.compat.minShellVersion}, older than latest desktop shell ${latestDesktop.version}. If these app changes depend on ${latestDesktop.version} shell APIs, dispatch ${workflowName} with min_shell_version=${latestDesktop.version}.`,
    );
  }
  if (riskyMigrations.length > 0) {
    const workflowName =
      delivery === "unified-desktop-release"
        ? "desktop-release.yml"
        : "app-release.yml";
    warnings.push(
      `Potentially irreversible SQL migration(s) detected (${riskyMigrations.join(", ")}); review and dispatch ${workflowName} with rollback_safe=false if not backward-compatible.`,
    );
  }
  const hasChangelogEntry = changelogVersions.includes(nextVersion);
  if (
    !hasChangelogEntry &&
    nextTag &&
    delivery === "unified-desktop-release" &&
    !nextVersion.includes("-")
  ) {
    warnings.push(
      `Add version ${nextVersion} to docs/changelog/releases.json and run 'node scripts/ci/changelog.mjs validate --require-version ${nextVersion}' before tagging.`,
    );
  }

  return {
    ref,
    sinceTag,
    latestDesktopTag: latestDesktop?.tag ?? null,
    channel,
    channelSource,
    githubChecked: Boolean(ghState.checked),
    channelStatus,
    channelError,
    channelManifestVersion: ghState.channelManifest?.appVersion ?? null,
    channelMinShellVersion:
      ghState.channelManifest?.compat?.minShellVersion ?? null,
    hasChangelogEntry,
    changedFileCount: changedFiles.length,
    mode,
    delivery,
    shellUpgradeRequired,
    recommendedMinShellVersion,
    recommendedMinShellReason: minShellResolution?.reason ?? null,
    recommendedVersion: nextVersion,
    recommendedTag: nextTag,
    shellRequiredFiles: effectiveShellRequiredFiles,
    shellAdvisoryFiles: classified.shellAdvisory,
    changedByBundlePath: {
      web: classified.appBundles.web.length,
      backend: classified.appBundles.backend.length,
      "node-native-deps": classified.appBundles["node-native-deps"].length,
    },
    exactBundlePlan: {
      toBuild: bundlePlan.toBuild,
      reused: bundlePlan.reused,
    },
    migrations: classified.migrations,
    riskyMigrations,
    warnings,
  };
}

export function formatReleasePlan(result) {
  const channelSummary =
    result.channelStatus === "ready"
      ? `appVersion=${result.channelManifestVersion}, minShellVersion=${result.channelMinShellVersion}`
      : result.channelStatus === "missing"
        ? "not initialized yet (no app-manifest.json)"
        : result.channelStatus === "error"
          ? `unavailable (${result.channelError ?? "fetch failed"})`
          : "skipped (--offline or gh unavailable)";

  const modeLabel =
    result.mode === "none"
      ? "NO RUNTIME RELEASE NEEDED (docs/tests/CI only)"
      : result.delivery === "prerelease-app-bundle"
        ? "PRERELEASE 2+1 APP BUNDLE (app-v*)"
        : result.shellUpgradeRequired
          ? "UNIFIED RELEASE - FULL DESKTOP SHELL UPGRADE (desktop-v*)"
          : "UNIFIED RELEASE - 2+1 INCREMENTAL FOR EXISTING CLIENTS (desktop-v*)";

  const lines = [
    `=== Linger Release Plan (${result.sinceTag}..${result.ref}) ===`,
    `Mode:                ${modeLabel}`,
    `Recommended Version: ${result.recommendedVersion}${result.recommendedTag ? `  (tag: ${result.recommendedTag})` : ""}`,
    ...(result.recommendedMinShellVersion
      ? [
          `Min Shell Version:   ${result.recommendedMinShellVersion}${result.shellUpgradeRequired ? " (shell upgrade required)" : " (compatible clients take 2+1 hot-update)"}`,
        ]
      : []),
    `Latest Desktop Tag:  ${result.latestDesktopTag ?? "(unknown)"}`,
    `Channel (${result.channel}):    ${channelSummary} [${result.channelSource ?? "releases/latest"}]`,
    `Changed Files:       ${result.changedFileCount} total (shell=${result.shellRequiredFiles.length}, web=${result.changedByBundlePath.web}, backend=${result.changedByBundlePath.backend}, nativeDeps=${result.changedByBundlePath["node-native-deps"]})`,
    `2+1 Plan toBuild:    ${result.exactBundlePlan.toBuild.join(", ") || "none"} (reused: ${result.exactBundlePlan.reused.join(", ") || "none"})`,
  ];

  if (result.shellRequiredFiles.length > 0) {
    lines.push(
      "",
      "Files requiring Desktop Shell upgrade (bumps minShellVersion):",
    );
    for (const f of result.shellRequiredFiles.slice(0, 20)) {
      lines.push(`  - ${f}`);
    }
    if (result.shellRequiredFiles.length > 20) {
      lines.push(`  ... and ${result.shellRequiredFiles.length - 20} more`);
    }
  }

  if (result.warnings.length > 0) {
    lines.push("", "Warnings / Pre-flight checks:");
    for (const w of result.warnings) lines.push(`  ! ${w}`);
  }

  if (result.delivery === "unified-desktop-release") {
    lines.push(
      "",
      "Next commands (Unified Desktop + 2+1 Release):",
      `  1. Add "${result.recommendedVersion}" to docs/changelog/releases.json and merge to main`,
      `     node scripts/ci/changelog.mjs validate --require-version ${result.recommendedVersion}`,
      `  2. git checkout main && git pull --ff-only origin main`,
      `     git tag desktop-v${result.recommendedVersion} && git push origin desktop-v${result.recommendedVersion}`,
      `     (Or use 'gh workflow run desktop-release.yml -f version=${result.recommendedVersion} -f publish=true' if overriding min_shell_version / rollback_safe / rollout_percent / urgent.)`,
      `  3. After Draft Release passes 3-OS smoke & upgrade verification:`,
      `     scripts/ci/desktop-release.sh publish desktop-v${result.recommendedVersion}`,
      `     (During legacy 0.2.4 cutover, append --sync-channel-stable to refresh the temporary channel-stable pointer.)`,
    );
  } else if (result.delivery === "prerelease-app-bundle") {
    lines.push(
      "",
      `Next commands (Prerelease 2+1 App Bundle on ${result.channel}):`,
      `  gh workflow run app-release.yml --ref main \\`,
      `    -f version=${result.recommendedVersion} \\`,
      `    -f channel=${result.channel} \\`,
      `    -f publish=true`,
    );
  }

  return `${lines.join("\n")}\n`;
}

function usageText() {
  return [
    "Usage: node .agents/skills/linger-release/scripts/check-release-plan.mjs [options]",
    "",
    "Options:",
    "  --since <tag>                    Baseline release tag (default: latest stable desktop-v*/app-v*)",
    "  --ref <git-ref>                  Target git ref to evaluate (default: HEAD)",
    "  --channel <stable|beta|canary>   Update channel to inspect (default: stable)",
    "  --version <X.Y.Z>                Validate a proposed release version against released versions",
    "  --repo <owner/name>              GitHub release repository (default: simplexai-labs/linger)",
    "  --offline                        Skip gh queries; inspect local git tags and changelog only",
    "  --json                           Print machine-readable JSON output",
    "  -h, --help                       Show this help text",
    "",
  ].join("\n");
}

function runCli(argv) {
  const opts = parseArgs(argv);
  if (opts.help) {
    process.stdout.write(usageText());
    return;
  }
  const result = evaluateReleasePlan({
    ref: opts.ref,
    since: opts.since,
    channel: opts.channel,
    offline: opts.offline,
    repo: opts.repo,
    version: opts.version,
  });
  if (opts.json) {
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    return;
  }
  process.stdout.write(formatReleasePlan(result));
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    runCli(process.argv.slice(2));
  } catch (error) {
    process.stderr.write(
      `check-release-plan: ${error instanceof Error ? error.message : String(error)}\n`,
    );
    process.exit(1);
  }
}
