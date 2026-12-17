#!/usr/bin/env node

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  readdirSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

import { isDirectRun } from "./ci/desktop-smoke-helpers.mjs";

export const DEFAULT_BASE_URL =
  "https://releases.heylinger.com/cli/localmodels";
export const CANONICAL_RELEASE_BASE_URL =
  "https://releases.heylinger.com/cli/localmodels";
export const REQUIRED_DESKTOP_TARGETS = [
  "darwin-arm64",
  "linux-x64",
  "win32-x64",
];
export const STACK_SH_TARGETS = [
  "darwin-arm64",
  "darwin-x64",
  "linux-arm64",
  "linux-x64",
];
export const STACK_PS1_TARGETS = [
  "darwin-arm64",
  "darwin-x64",
  "linux-arm64",
  "linux-x64",
  "win32-x64",
];

const REQUIRED_RUNTIMES = ["codex", "claude", "pi"];
const SHA256_PATTERN = /^[0-9a-f]{64}$/;
const COMMIT_SHA_PATTERN = /^[0-9a-f]{40}$/;
const INSTALL_PIN_BEGIN = "# >>> stack release pin";
const INSTALL_PIN_END = "# <<< stack release pin";
const INSTALL_PIN_BLOCK_PATTERN =
  /# >>> stack release pin\r?\n[\s\S]*?\r?\n# <<< stack release pin/g;
const README_STACK_BEGIN = "<!-- >>> llm-inference-lab: stack -->";
const README_STACK_END = "<!-- <<< llm-inference-lab: stack -->";
const FETCH_TIMEOUT_MS = 30_000;

const FIRST_RUN_DOC_PATH =
  ".agents/skills/verify-linger/features/first-run-local-model-setup.md";
const LOCAL_MODELS_DOC_PATH =
  ".agents/skills/verify-linger/features/local-models-and-byok.md";
const MODELS_SETUP_SPEC_PATH =
  ".agents/skills/verify-linger/models-setup.spec.ts";
const STACK_README_PATH = "scripts/installs/README.md";
const STACK_SH_PATH = "scripts/installs/stack.sh";
const STACK_PS1_PATH = "scripts/installs/stack.ps1";
const INSTALL_SH_PATH = "scripts/install/install.sh";
const INSTALL_PS1_PATH = "scripts/install/install.ps1";

const DEFAULT_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
);

export function usageText() {
  return [
    "Usage: node scripts/bump-localmodels-pin.mjs [options]",
    "",
    "Update or verify all pinned localmodels release files in this repository.",
    "",
    "Options:",
    "  --version <V>       Target localmodels release version (for example 0.2.3, 0.2.4rc7, 0.1.0.dev116)",
    "  --dry-run           Compute all changes and print per-file summary without modifying disk",
    "  --check             Verify all pinned files are consistent (and match <V> if --version is passed)",
    `  --base-url <url>    Release base URL or file:// URL (default: ${DEFAULT_BASE_URL})`,
    "  --fixture-dir <dir> Local directory containing release.json, stack.sh, stack.ps1 (or <dir>/<V>/...)",
    "  --root <dir>        Repository root directory (default: repository containing this script)",
    "  --skip-gates        Skip post-update repository validation gates",
    "  -h, --help          Show this help message",
  ].join("\n");
}

export function parseArgs(argv, defaultRoot = DEFAULT_ROOT) {
  const options = {
    version: undefined,
    dryRun: false,
    check: false,
    baseUrl: DEFAULT_BASE_URL,
    fixtureDir: undefined,
    root: defaultRoot,
    skipGates: false,
    help: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const requireValue = () => {
      const next = argv[i + 1];
      if (next === undefined || next.startsWith("-")) {
        throw new Error(`${arg} requires a value`);
      }
      i += 1;
      return next;
    };

    if (arg === "--version") {
      options.version = requireValue();
    } else if (arg.startsWith("--version=")) {
      options.version = arg.slice("--version=".length);
    } else if (arg === "--dry-run") {
      options.dryRun = true;
    } else if (arg === "--check") {
      options.check = true;
    } else if (arg === "--base-url") {
      options.baseUrl = requireValue();
    } else if (arg.startsWith("--base-url=")) {
      options.baseUrl = arg.slice("--base-url=".length);
    } else if (arg === "--fixture-dir") {
      options.fixtureDir = path.resolve(requireValue());
    } else if (arg.startsWith("--fixture-dir=")) {
      options.fixtureDir = path.resolve(arg.slice("--fixture-dir=".length));
    } else if (arg === "--root") {
      options.root = path.resolve(requireValue());
    } else if (arg.startsWith("--root=")) {
      options.root = path.resolve(arg.slice("--root=".length));
    } else if (arg === "--skip-gates") {
      options.skipGates = true;
    } else if (arg === "-h" || arg === "--help") {
      options.help = true;
    } else {
      throw new Error(`Unknown option: ${arg}`);
    }
  }

  if (options.help) {
    return options;
  }

  if (options.dryRun && options.check) {
    throw new Error("--dry-run cannot be combined with --check");
  }
  if (!options.check && !options.version) {
    throw new Error("Pass --version <V> (or --check to verify current pins)");
  }
  if (options.version !== undefined) {
    pep440ToNpmVersion(options.version);
  }
  return options;
}

export function pep440ToNpmVersion(version) {
  if (typeof version !== "string" || version.trim() !== version || !version) {
    throw new Error(`Invalid localmodels version: ${JSON.stringify(version)}`);
  }

  const npmStyleHint =
    /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)-(alpha|beta|rc|dev)\.(0|[1-9]\d*)$/.exec(
      version,
    );
  if (npmStyleHint) {
    const [, maj, min, pat, kind, num] = npmStyleHint;
    const suggestion =
      kind === "dev"
        ? `${maj}.${min}.${pat}.dev${num}`
        : `${maj}.${min}.${pat}${kind === "alpha" ? "a" : kind === "beta" ? "b" : "rc"}${num}`;
    throw new Error(
      `Invalid localmodels version "${version}": pass the PEP 440 release version (for example "${suggestion}") instead of the npm version`,
    );
  }

  const match =
    /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:(a|b|rc)(0|[1-9]\d*)|\.dev(0|[1-9]\d*))?$/.exec(
      version,
    );
  if (!match) {
    throw new Error(
      `Invalid localmodels version "${version}": expected X.Y.Z, X.Y.Z(a|b|rc)N, or X.Y.Z.devN`,
    );
  }

  const [, maj, min, pat, preTag, preNum, devNum] = match;
  if (preTag !== undefined) {
    const npmTag = preTag === "a" ? "alpha" : preTag === "b" ? "beta" : "rc";
    return `${maj}.${min}.${pat}-${npmTag}.${preNum}`;
  }
  if (devNum !== undefined) {
    return `${maj}.${min}.${pat}-dev.${devNum}`;
  }
  return `${maj}.${min}.${pat}`;
}

// Strip CR preceding LF on the raw Buffer so hashing is lossless and matches
// canonical LF release artifacts even on Windows core.autocrlf checkouts.
export function canonicalLfBytes(buffer) {
  const out = Buffer.allocUnsafe(buffer.length);
  let write = 0;
  for (let i = 0; i < buffer.length; i += 1) {
    if (buffer[i] === 0x0d && buffer[i + 1] === 0x0a) {
      continue;
    }
    out[write] = buffer[i];
    write += 1;
  }
  return out.subarray(0, write);
}

export function sha256Hex(buffer) {
  return createHash("sha256").update(buffer).digest("hex");
}

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function sortObjectKeys(record) {
  return Object.fromEntries(
    Object.entries(record).sort(([a], [b]) => a.localeCompare(b)),
  );
}

function recordsEqual(left, right) {
  const leftKeys = Object.keys(left).sort();
  const rightKeys = Object.keys(right).sort();
  if (leftKeys.length !== rightKeys.length) return false;
  return leftKeys.every(
    (key, index) => key === rightKeys[index] && left[key] === right[key],
  );
}

function isLoopbackHost(hostname) {
  const normalized = hostname.replace(/^\[|\]$/g, "").toLowerCase();
  return (
    normalized === "localhost" ||
    normalized === "127.0.0.1" ||
    normalized === "::1"
  );
}

function validatePublicHttpsUrl(rawUrl, label, errors) {
  if (typeof rawUrl !== "string" || !rawUrl) {
    errors.push(`${label} must be a non-empty HTTPS URL`);
    return undefined;
  }
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    errors.push(`${label} is not a valid URL: ${rawUrl}`);
    return undefined;
  }
  if (parsed.protocol !== "https:") {
    errors.push(`${label} must use https: (${rawUrl})`);
    return undefined;
  }
  if (parsed.username || parsed.password) {
    errors.push(`${label} must not embed credentials (${rawUrl})`);
    return undefined;
  }
  if (isLoopbackHost(parsed.hostname)) {
    errors.push(`${label} must not point to loopback (${rawUrl})`);
    return undefined;
  }
  return parsed;
}

function parseRuntimeAssignmentMap(raw, label) {
  const result = {};
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new Error(`${label} is empty`);
  }
  for (const token of trimmed.split(/\s+/)) {
    const match = /^([a-z0-9_-]+)=([^\s=]+)$/.exec(token);
    if (!match) {
      throw new Error(`Invalid runtime pin token "${token}" in ${label}`);
    }
    const [, key, value] = match;
    result[key] = value;
  }
  return sortObjectKeys(result);
}

function readSingleMatch(text, pattern, label, file) {
  const match = pattern.exec(text);
  if (!match?.[1]) {
    throw new Error(`Missing ${label} in ${file}`);
  }
  return match[1];
}

export function parseStackSh(text, file = STACK_SH_PATH) {
  const version = readSingleMatch(
    text,
    /^STACK_VERSION='([^']+)'\r?$/m,
    "STACK_VERSION",
    file,
  );
  const sourceCommit = readSingleMatch(
    text,
    /^STACK_SOURCE_COMMIT='([^']+)'\r?$/m,
    "STACK_SOURCE_COMMIT",
    file,
  );
  const npmVersion = readSingleMatch(
    text,
    /^STACK_NPM_VERSION='([^']+)'\r?$/m,
    "STACK_NPM_VERSION",
    file,
  );
  const runtimesRaw = readSingleMatch(
    text,
    /^STACK_RUNTIMES='([^']+)'\r?$/m,
    "STACK_RUNTIMES",
    file,
  );
  const baselinesRaw = readSingleMatch(
    text,
    /^STACK_RUNTIME_BASELINES='([^']+)'\r?$/m,
    "STACK_RUNTIME_BASELINES",
    file,
  );

  const kits = {};
  for (const match of text.matchAll(
    /^STACK_KIT_([a-z0-9_]+)='([^']+)'\r?$/gm,
  )) {
    const target = match[1].replaceAll("_", "-");
    kits[target] = match[2];
  }

  const bootstrapBlock =
    /# >>> bootstrap targets\r?\n([\s\S]*?)\r?\n# <<< bootstrap targets/.exec(
      text,
    )?.[1];
  if (!bootstrapBlock) {
    throw new Error(`Missing bootstrap targets block in ${file}`);
  }

  const bootstrap = {};
  for (const match of bootstrapBlock.matchAll(
    /^\s*([a-z0-9-]+)\)\s+(.+?)\s*;;\r?$/gm,
  )) {
    const target = match[1];
    const body = match[2];
    const fields = {};
    for (const pair of body.matchAll(/([a-z_]+)='([^']*)'/g)) {
      fields[pair[1]] = pair[2];
    }
    bootstrap[target] = fields;
  }

  return {
    version,
    sourceCommit,
    npmVersion,
    runtimeVersions: parseRuntimeAssignmentMap(
      runtimesRaw,
      `${file}:STACK_RUNTIMES`,
    ),
    runtimeBaselines: parseRuntimeAssignmentMap(
      baselinesRaw,
      `${file}:STACK_RUNTIME_BASELINES`,
    ),
    kits,
    bootstrap,
  };
}

export function parseStackPs1(text, file = STACK_PS1_PATH) {
  const version = readSingleMatch(
    text,
    /^\$StackVersion = '([^']+)'\r?$/m,
    "$StackVersion",
    file,
  );
  const sourceCommit = readSingleMatch(
    text,
    /^\$StackSourceCommit = '([^']+)'\r?$/m,
    "$StackSourceCommit",
    file,
  );
  const npmVersion = readSingleMatch(
    text,
    /^\$StackNpmVersion = '([^']+)'\r?$/m,
    "$StackNpmVersion",
    file,
  );

  const kitsBlock = /^\$StackKits = @\{\r?\n([\s\S]*?)^\}\r?$/m.exec(text)?.[1];
  if (!kitsBlock) {
    throw new Error(`Missing $StackKits block in ${file}`);
  }
  const kits = {};
  for (const match of kitsBlock.matchAll(
    /^\s*'([a-z0-9-]+)'\s*=\s*'([^']+)'\r?$/gm,
  )) {
    kits[match[1]] = match[2];
  }

  const bootstrapBlock = /^\$StackBootstrap = @\{\r?\n([\s\S]*?)^\}\r?$/m.exec(
    text,
  )?.[1];
  if (!bootstrapBlock) {
    throw new Error(`Missing $StackBootstrap block in ${file}`);
  }
  const bootstrap = {};
  for (const targetMatch of bootstrapBlock.matchAll(
    /^\s*'([a-z0-9-]+)'\s*=\s*@\{\r?\n([\s\S]*?)^\s*\}\r?$/gm,
  )) {
    const target = targetMatch[1];
    const fields = {};
    for (const fieldMatch of targetMatch[2].matchAll(
      /^\s*([a-z_]+)\s*=\s*'([^']*)'\r?$/gm,
    )) {
      fields[fieldMatch[1]] = fieldMatch[2];
    }
    bootstrap[target] = fields;
  }

  return {
    version,
    sourceCommit,
    npmVersion,
    kits,
    bootstrap,
  };
}

export function discoverDistributionTargets(root) {
  const distDir = path.join(root, "apps", "desktop", "distribution");
  if (!existsSync(distDir)) {
    throw new Error(`Missing desktop distribution directory: ${distDir}`);
  }
  const targets = readdirSync(distDir)
    .filter((entry) => entry.endsWith(".json"))
    .map((entry) => entry.slice(0, -".json".length))
    .sort();
  for (const required of REQUIRED_DESKTOP_TARGETS) {
    if (!targets.includes(required)) {
      throw new Error(
        `Missing required desktop distribution manifest: apps/desktop/distribution/${required}.json`,
      );
    }
  }
  return targets;
}

function resolveReleaseArtifactDir(fixtureDir, version) {
  const versioned = path.join(fixtureDir, version);
  if (existsSync(path.join(versioned, "release.json"))) {
    return versioned;
  }
  return fixtureDir;
}

async function fetchArtifactBytes(url, fetchImpl) {
  let response;
  try {
    response = await fetchImpl(url, {
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`Failed to fetch ${url}: ${message}`, { cause: error });
  }
  if (!response.ok) {
    throw new Error(
      `Failed to fetch ${url}: HTTP ${response.status} ${response.statusText}`.trim(),
    );
  }
  return Buffer.from(await response.arrayBuffer());
}

export async function loadReleaseArtifacts({
  version,
  baseUrl = DEFAULT_BASE_URL,
  fixtureDir,
  fetchImpl = globalThis.fetch,
}) {
  pep440ToNpmVersion(version);

  if (fixtureDir) {
    const dir = resolveReleaseArtifactDir(fixtureDir, version);
    const readLocal = (name) => {
      const fullPath = path.join(dir, name);
      if (!existsSync(fullPath)) {
        throw new Error(`Missing release fixture file: ${fullPath}`);
      }
      return readFileSync(fullPath);
    };
    return {
      releaseJsonText: readLocal("release.json").toString("utf8"),
      stackShBytes: readLocal("stack.sh"),
      stackPs1Bytes: readLocal("stack.ps1"),
      sourceLabel: dir,
    };
  }

  let parsedBase;
  try {
    parsedBase = new URL(baseUrl);
  } catch {
    throw new Error(`Invalid --base-url: ${baseUrl}`);
  }

  if (parsedBase.protocol === "file:") {
    const dir = path.join(fileURLToPath(parsedBase), version);
    const readLocal = (name) => {
      const fullPath = path.join(dir, name);
      if (!existsSync(fullPath)) {
        throw new Error(`Missing local release artifact: ${fullPath}`);
      }
      return readFileSync(fullPath);
    };
    return {
      releaseJsonText: readLocal("release.json").toString("utf8"),
      stackShBytes: readLocal("stack.sh"),
      stackPs1Bytes: readLocal("stack.ps1"),
      sourceLabel: dir,
    };
  }

  if (
    parsedBase.protocol !== "https:" &&
    !(parsedBase.protocol === "http:" && isLoopbackHost(parsedBase.hostname))
  ) {
    throw new Error(
      `Refusing insecure --base-url "${baseUrl}": use https:, file:, or loopback http:`,
    );
  }

  if (typeof fetchImpl !== "function") {
    throw new Error("Global fetch is unavailable in this Node runtime");
  }

  const trimmedBase = baseUrl.replace(/\/+$/, "");
  const prefix = `${trimmedBase}/${version}`;
  const [releaseBytes, stackShBytes, stackPs1Bytes] = await Promise.all([
    fetchArtifactBytes(`${prefix}/release.json`, fetchImpl),
    fetchArtifactBytes(`${prefix}/stack.sh`, fetchImpl),
    fetchArtifactBytes(`${prefix}/stack.ps1`, fetchImpl),
  ]);

  return {
    releaseJsonText: releaseBytes.toString("utf8"),
    stackShBytes,
    stackPs1Bytes,
    sourceLabel: prefix,
  };
}

function readPositiveSafeInteger(value) {
  if (typeof value === "number" && Number.isSafeInteger(value) && value > 0) {
    return value;
  }
  return undefined;
}

function validateRuntimeVersionMap(raw, label, errors) {
  if (!isPlainObject(raw)) {
    errors.push(`${label} must be an object`);
    return undefined;
  }
  const normalized = {};
  for (const [key, value] of Object.entries(raw)) {
    if (!/^[a-z0-9_-]+$/.test(key)) {
      errors.push(`${label}.${key} has an invalid runtime name`);
      continue;
    }
    if (typeof value !== "string" || !value || /\s/.test(value)) {
      errors.push(`${label}.${key} must be a non-empty version string`);
      continue;
    }
    normalized[key] = value;
  }
  for (const required of REQUIRED_RUNTIMES) {
    if (!normalized[required]) {
      errors.push(`${label} is missing required runtime "${required}"`);
    }
  }
  return sortObjectKeys(normalized);
}

export function validateReleasePayload({
  version,
  releaseJsonText,
  stackShBytes,
  stackPs1Bytes,
  distributionTargets = REQUIRED_DESKTOP_TARGETS,
}) {
  const expectedNpmVersion = pep440ToNpmVersion(version);
  let rawRelease;
  try {
    rawRelease = JSON.parse(releaseJsonText);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`release.json is not valid JSON: ${message}`, {
      cause: error,
    });
  }
  if (!isPlainObject(rawRelease)) {
    throw new Error("release.json must be a JSON object");
  }

  const errors = [];
  if (rawRelease.version !== version) {
    errors.push(
      `release.json version "${String(rawRelease.version)}" does not match requested version "${version}"`,
    );
  }
  if (rawRelease.npmVersion !== expectedNpmVersion) {
    errors.push(
      `release.json npmVersion "${String(rawRelease.npmVersion)}" does not match expected "${expectedNpmVersion}"`,
    );
  }
  if (rawRelease.archiveLayout !== "npm-package-v2") {
    errors.push(
      `release.json archiveLayout "${String(rawRelease.archiveLayout)}" is unsupported; expected "npm-package-v2"`,
    );
  }
  if (
    typeof rawRelease.sourceCommit !== "string" ||
    !COMMIT_SHA_PATTERN.test(rawRelease.sourceCommit)
  ) {
    errors.push(
      `release.json sourceCommit must be a 40-char lowercase hex SHA-1 (got ${JSON.stringify(rawRelease.sourceCommit)})`,
    );
  }

  const releaseBaseUrl =
    rawRelease.baseUrl !== undefined
      ? String(rawRelease.baseUrl).replace(/\/+$/, "")
      : `${CANONICAL_RELEASE_BASE_URL}/${version}`;
  const parsedBaseUrl = validatePublicHttpsUrl(
    releaseBaseUrl,
    "release.json baseUrl",
    errors,
  );
  if (parsedBaseUrl && !releaseBaseUrl.endsWith(`/${version}`)) {
    errors.push(
      `release.json baseUrl "${releaseBaseUrl}" must end with "/${version}"`,
    );
  }
  const releaseRootBaseUrl = releaseBaseUrl.endsWith(`/${version}`)
    ? releaseBaseUrl.slice(0, -(version.length + 1))
    : CANONICAL_RELEASE_BASE_URL;

  const runtimeVersions = validateRuntimeVersionMap(
    rawRelease.runtimeVersions,
    "release.json runtimeVersions",
    errors,
  );
  const runtimeBaselines = validateRuntimeVersionMap(
    rawRelease.runtimeBaselines,
    "release.json runtimeBaselines",
    errors,
  );

  const requiredTargets = [
    ...new Set([
      ...distributionTargets,
      ...STACK_SH_TARGETS,
      ...STACK_PS1_TARGETS,
    ]),
  ].sort();

  const normalizedKits = {};
  if (!isPlainObject(rawRelease.kits)) {
    errors.push("release.json kits must be an object");
  } else {
    const rawRuntimes = isPlainObject(rawRelease.runtimes)
      ? rawRelease.runtimes
      : undefined;

    for (const target of requiredTargets) {
      const kit = rawRelease.kits[target];
      if (!isPlainObject(kit)) {
        errors.push(`release.json is missing required kit "${target}"`);
        continue;
      }
      if (typeof kit.sha256 !== "string" || !SHA256_PATTERN.test(kit.sha256)) {
        errors.push(
          `release.json kits.${target}.sha256 must be a 64-char lowercase hex SHA-256`,
        );
      }
      if (
        typeof kit.manifestSha256 !== "string" ||
        !SHA256_PATTERN.test(kit.manifestSha256)
      ) {
        errors.push(
          `release.json kits.${target}.manifestSha256 must be a 64-char lowercase hex SHA-256`,
        );
      }
      const kitBytes = readPositiveSafeInteger(
        kit.bytes !== undefined ? kit.bytes : kit.size,
      );
      if (kitBytes === undefined) {
        errors.push(
          `release.json kits.${target}.bytes must be a positive integer`,
        );
      }
      if (kit.sourceCommit !== rawRelease.sourceCommit) {
        errors.push(
          `release.json kits.${target}.sourceCommit "${String(kit.sourceCommit)}" does not match top-level sourceCommit "${String(rawRelease.sourceCommit)}"`,
        );
      }
      const parsedKitUrl = validatePublicHttpsUrl(
        kit.url,
        `release.json kits.${target}.url`,
        errors,
      );
      if (parsedKitUrl) {
        const expectedNpmSuffix = `/localmodels-${target}-${expectedNpmVersion}.tgz`;
        const expectedCdnSuffix = `/${version}/${target}.tgz`;
        if (
          !parsedKitUrl.pathname.endsWith(expectedNpmSuffix) &&
          !parsedKitUrl.pathname.endsWith(expectedCdnSuffix)
        ) {
          errors.push(
            `release.json kits.${target}.url "${kit.url}" does not match target "${target}" and version "${version}"`,
          );
        }
      }

      const rt = kit.pythonRuntime;
      if (!isPlainObject(rt)) {
        errors.push(
          `release.json kits.${target}.pythonRuntime is required for npm-package-v2`,
        );
        continue;
      }
      const expectedRtPkg = `@simplexai/localmodels-python-${target}`;
      if (typeof rt.package !== "string" || rt.package !== expectedRtPkg) {
        errors.push(
          `release.json kits.${target}.pythonRuntime.package must be "${expectedRtPkg}" (got ${JSON.stringify(rt.package)})`,
        );
      }
      if (
        typeof rt.version !== "string" ||
        !rt.version ||
        /[\s/]/.test(rt.version)
      ) {
        errors.push(
          `release.json kits.${target}.pythonRuntime.version must be a valid version string`,
        );
      }
      if (typeof rt.sha256 !== "string" || !SHA256_PATTERN.test(rt.sha256)) {
        errors.push(
          `release.json kits.${target}.pythonRuntime.sha256 must be a 64-char lowercase hex SHA-256`,
        );
      }
      if (
        typeof rt.manifestSha256 !== "string" ||
        !SHA256_PATTERN.test(rt.manifestSha256)
      ) {
        errors.push(
          `release.json kits.${target}.pythonRuntime.manifestSha256 must be a 64-char lowercase hex SHA-256`,
        );
      }
      const rtBytes = readPositiveSafeInteger(
        rt.bytes !== undefined ? rt.bytes : rt.size,
      );
      if (rtBytes === undefined) {
        errors.push(
          `release.json kits.${target}.pythonRuntime.bytes must be a positive integer`,
        );
      }
      if (
        typeof rt.python !== "string" ||
        !rt.python ||
        rt.python.startsWith("/") ||
        rt.python.includes("..")
      ) {
        errors.push(
          `release.json kits.${target}.pythonRuntime.python must be a relative path`,
        );
      }

      let runtimeCdnUrl = `${releaseRootBaseUrl}/python/${rt.version}/${target}.tgz`;
      const topRuntime = rawRuntimes?.[target];
      if (topRuntime !== undefined) {
        if (!isPlainObject(topRuntime)) {
          errors.push(`release.json runtimes.${target} must be an object`);
        } else {
          if (topRuntime.package !== rt.package) {
            errors.push(
              `release.json runtimes.${target}.package disagrees with kits.${target}.pythonRuntime.package`,
            );
          }
          if (topRuntime.version !== rt.version) {
            errors.push(
              `release.json runtimes.${target}.version disagrees with kits.${target}.pythonRuntime.version`,
            );
          }
          if (topRuntime.sha256 !== rt.sha256) {
            errors.push(
              `release.json runtimes.${target}.sha256 disagrees with kits.${target}.pythonRuntime.sha256`,
            );
          }
          if (topRuntime.manifestSha256 !== rt.manifestSha256) {
            errors.push(
              `release.json runtimes.${target}.manifestSha256 disagrees with kits.${target}.pythonRuntime.manifestSha256`,
            );
          }
          if (topRuntime.bytes !== rtBytes) {
            errors.push(
              `release.json runtimes.${target}.bytes disagrees with kits.${target}.pythonRuntime.bytes`,
            );
          }
          if (topRuntime.cdnUrl !== undefined) {
            const parsedRtCdn = validatePublicHttpsUrl(
              topRuntime.cdnUrl,
              `release.json runtimes.${target}.cdnUrl`,
              errors,
            );
            if (parsedRtCdn) {
              if (
                !String(topRuntime.cdnUrl).endsWith(
                  `/python/${rt.version}/${target}.tgz`,
                )
              ) {
                errors.push(
                  `release.json runtimes.${target}.cdnUrl "${topRuntime.cdnUrl}" does not match version "${rt.version}" and target "${target}"`,
                );
              } else {
                runtimeCdnUrl = String(topRuntime.cdnUrl);
              }
            }
          }
        }
      }

      const rtName = String(rt.package).replace(/^@simplexai\//, "");
      normalizedKits[target] = {
        url: `${releaseBaseUrl}/${target}.tgz`,
        mirrors: [
          `https://registry.npmjs.org/@simplexai/localmodels-${target}/-/localmodels-${target}-${expectedNpmVersion}.tgz`,
          `https://cdn.npmmirror.com/packages/@simplexai/localmodels-${target}/${expectedNpmVersion}/localmodels-${target}-${expectedNpmVersion}.tgz`,
        ],
        sha256: kit.sha256,
        bytes: kitBytes,
        sourceCommit: kit.sourceCommit,
        manifestSha256: kit.manifestSha256,
        pythonRuntime: {
          package: rt.package,
          version: rt.version,
          url: runtimeCdnUrl,
          mirrors: [
            `https://registry.npmjs.org/${rt.package}/-/${rtName}-${rt.version}.tgz`,
            `https://cdn.npmmirror.com/packages/${rt.package}/${rt.version}/${rtName}-${rt.version}.tgz`,
          ],
          sha256: rt.sha256,
          bytes: rtBytes,
          manifestSha256: rt.manifestSha256,
          python: rt.python,
        },
      };
    }
  }

  const canonicalSh = canonicalLfBytes(stackShBytes);
  const canonicalPs1 = canonicalLfBytes(stackPs1Bytes);
  const stackShSha256 = sha256Hex(canonicalSh);
  const stackPs1Sha256 = sha256Hex(canonicalPs1);

  if (rawRelease.launchers !== undefined) {
    if (!isPlainObject(rawRelease.launchers)) {
      errors.push("release.json launchers must be an object");
    } else {
      for (const [name, actualBytes, actualSha] of [
        ["stack.sh", canonicalSh, stackShSha256],
        ["stack.ps1", canonicalPs1, stackPs1Sha256],
      ]) {
        const entry = rawRelease.launchers[name];
        if (!isPlainObject(entry)) {
          errors.push(`release.json launchers.${name} is missing`);
          continue;
        }
        if (entry.version !== version) {
          errors.push(
            `release.json launchers.${name}.version "${String(entry.version)}" does not match "${version}"`,
          );
        }
        if (entry.sourceCommit !== rawRelease.sourceCommit) {
          errors.push(
            `release.json launchers.${name}.sourceCommit "${String(entry.sourceCommit)}" does not match "${String(rawRelease.sourceCommit)}"`,
          );
        }
        if (
          typeof entry.sha256 !== "string" ||
          !SHA256_PATTERN.test(entry.sha256)
        ) {
          errors.push(
            `release.json launchers.${name}.sha256 must be a 64-char lowercase hex SHA-256`,
          );
        } else if (entry.sha256 !== actualSha) {
          errors.push(
            `Downloaded ${name} SHA-256 ${actualSha} does not match release.json launchers.${name}.sha256 ${entry.sha256}`,
          );
        }
        if (entry.bytes !== undefined && entry.bytes !== actualBytes.length) {
          errors.push(
            `Downloaded ${name} size ${actualBytes.length} does not match release.json launchers.${name}.bytes ${String(entry.bytes)}`,
          );
        }
      }
    }
  }

  let parsedSh;
  try {
    parsedSh = parseStackSh(canonicalSh.toString("utf8"), "stack.sh");
  } catch (error) {
    errors.push(error instanceof Error ? error.message : String(error));
  }

  let parsedPs1;
  try {
    parsedPs1 = parseStackPs1(canonicalPs1.toString("utf8"), "stack.ps1");
  } catch (error) {
    errors.push(error instanceof Error ? error.message : String(error));
  }

  if (parsedSh) {
    if (parsedSh.version !== version) {
      errors.push(
        `stack.sh STACK_VERSION "${parsedSh.version}" does not match "${version}"`,
      );
    }
    if (parsedSh.npmVersion !== expectedNpmVersion) {
      errors.push(
        `stack.sh STACK_NPM_VERSION "${parsedSh.npmVersion}" does not match "${expectedNpmVersion}"`,
      );
    }
    if (parsedSh.sourceCommit !== rawRelease.sourceCommit) {
      errors.push(
        `stack.sh STACK_SOURCE_COMMIT "${parsedSh.sourceCommit}" does not match "${String(rawRelease.sourceCommit)}"`,
      );
    }
    if (
      runtimeVersions &&
      !recordsEqual(parsedSh.runtimeVersions, runtimeVersions)
    ) {
      errors.push(
        "stack.sh STACK_RUNTIMES does not match release.json runtimeVersions",
      );
    }
    if (
      runtimeBaselines &&
      !recordsEqual(parsedSh.runtimeBaselines, runtimeBaselines)
    ) {
      errors.push(
        "stack.sh STACK_RUNTIME_BASELINES does not match release.json runtimeBaselines",
      );
    }
    for (const target of STACK_SH_TARGETS) {
      const kit = normalizedKits[target];
      if (!kit) continue;
      if (parsedSh.kits[target] !== kit.sha256) {
        errors.push(
          `stack.sh kit SHA-256 for ${target} (${String(parsedSh.kits[target])}) does not match release.json (${kit.sha256})`,
        );
      }
      const boot = parsedSh.bootstrap[target];
      if (!boot) {
        errors.push(`stack.sh is missing bootstrap entry for ${target}`);
      } else {
        validateBootstrapAgainstKit("stack.sh", target, boot, kit, errors);
      }
    }
  }

  if (parsedPs1) {
    if (parsedPs1.version !== version) {
      errors.push(
        `stack.ps1 $StackVersion "${parsedPs1.version}" does not match "${version}"`,
      );
    }
    if (parsedPs1.npmVersion !== expectedNpmVersion) {
      errors.push(
        `stack.ps1 $StackNpmVersion "${parsedPs1.npmVersion}" does not match "${expectedNpmVersion}"`,
      );
    }
    if (parsedPs1.sourceCommit !== rawRelease.sourceCommit) {
      errors.push(
        `stack.ps1 $StackSourceCommit "${parsedPs1.sourceCommit}" does not match "${String(rawRelease.sourceCommit)}"`,
      );
    }
    for (const target of STACK_PS1_TARGETS) {
      const kit = normalizedKits[target];
      if (!kit) continue;
      if (parsedPs1.kits[target] !== kit.sha256) {
        errors.push(
          `stack.ps1 $StackKits['${target}'] (${String(parsedPs1.kits[target])}) does not match release.json (${kit.sha256})`,
        );
      }
      const boot = parsedPs1.bootstrap[target];
      if (!boot) {
        errors.push(`stack.ps1 is missing $StackBootstrap['${target}']`);
      } else {
        validateBootstrapAgainstKit("stack.ps1", target, boot, kit, errors);
      }
    }
  }

  if (errors.length > 0) {
    throw new Error(
      `Release validation failed for ${version}:\n${errors.map((entry) => `  - ${entry}`).join("\n")}`,
    );
  }

  return {
    version,
    npmVersion: expectedNpmVersion,
    sourceCommit: rawRelease.sourceCommit,
    baseUrl: releaseBaseUrl,
    runtimeVersions,
    runtimeBaselines,
    kits: normalizedKits,
    stackShBytes: canonicalSh,
    stackPs1Bytes: canonicalPs1,
    stackShSha256,
    stackPs1Sha256,
  };
}

function validateBootstrapAgainstKit(sourceName, target, boot, kit, errors) {
  const checks = [
    ["manifest", boot.manifest, kit.manifestSha256],
    ["bytes", boot.bytes, String(kit.bytes)],
    ["python", boot.python, kit.pythonRuntime.python],
    ["rt_package", boot.rt_package, kit.pythonRuntime.package],
    ["rt_version", boot.rt_version, kit.pythonRuntime.version],
    ["rt_kit", boot.rt_kit, kit.pythonRuntime.sha256],
    ["rt_manifest", boot.rt_manifest, kit.pythonRuntime.manifestSha256],
    ["rt_bytes", boot.rt_bytes, String(kit.pythonRuntime.bytes)],
  ];
  for (const [field, actual, expected] of checks) {
    if (actual !== expected) {
      errors.push(
        `${sourceName} bootstrap[${target}].${field} (${String(actual)}) does not match release.json (${expected})`,
      );
    }
  }
}

function replaceExactly(text, pattern, replacement, expectedCount, label) {
  const flags = pattern.flags.includes("g")
    ? pattern.flags
    : `${pattern.flags}g`;
  const globalPattern = new RegExp(pattern.source, flags);
  const matches = [...text.matchAll(globalPattern)];
  if (matches.length !== expectedCount) {
    throw new Error(
      `Expected ${expectedCount} match(es) for ${label}, found ${matches.length}`,
    );
  }
  return text.replace(globalPattern, replacement);
}

function splitMarkdownTableRow(line) {
  const trimmed = line.trim();
  if (!trimmed.startsWith("|") || !trimmed.endsWith("|")) {
    return undefined;
  }
  const inner = trimmed.slice(1, -1);
  const cells = [];
  let current = "";
  for (let i = 0; i < inner.length; i += 1) {
    if (inner[i] === "\\" && inner[i + 1] === "|") {
      current += "\\|";
      i += 1;
      continue;
    }
    if (inner[i] === "|") {
      cells.push(current.trim());
      current = "";
      continue;
    }
    current += inner[i];
  }
  cells.push(current.trim());
  return cells;
}

function isSeparatorRow(cells) {
  return (
    cells.length > 0 && cells.every((cell) => /^:?-{3,}:?$/.test(cell.trim()))
  );
}

function formatSeparatorCell(rawCell, width) {
  const leftColon = rawCell.startsWith(":");
  const rightColon = rawCell.endsWith(":");
  const dashes = Math.max(
    3,
    width - (leftColon ? 1 : 0) - (rightColon ? 1 : 0),
  );
  return `${leftColon ? ":" : ""}${"-".repeat(dashes)}${rightColon ? ":" : ""}`;
}

function updateMarkdownTablePinRow(text, targetRowPrefix, version, fileLabel) {
  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  const lines = text.split(/\r?\n/);
  const rowIndex = lines.findIndex((line) => line.startsWith(targetRowPrefix));
  if (rowIndex < 0) {
    throw new Error(
      `Could not find table row starting with "${targetRowPrefix}" in ${fileLabel}`,
    );
  }

  let tableStart = rowIndex;
  while (tableStart > 0 && lines[tableStart - 1].trim().startsWith("|")) {
    tableStart -= 1;
  }
  let tableEnd = rowIndex;
  while (
    tableEnd + 1 < lines.length &&
    lines[tableEnd + 1].trim().startsWith("|")
  ) {
    tableEnd += 1;
  }

  const parsedRows = [];
  for (let i = tableStart; i <= tableEnd; i += 1) {
    const cells = splitMarkdownTableRow(lines[i]);
    if (!cells) {
      throw new Error(`Malformed Markdown table row ${i + 1} in ${fileLabel}`);
    }
    parsedRows.push(cells);
  }

  const columnCount = parsedRows[0].length;
  if (parsedRows.some((row) => row.length !== columnCount)) {
    throw new Error(`Inconsistent column count in table in ${fileLabel}`);
  }

  const relativeRow = rowIndex - tableStart;
  let replacements = 0;
  parsedRows[relativeRow] = parsedRows[relativeRow].map((cell, colIndex) => {
    if (colIndex === 0) return cell;
    const matches = [...cell.matchAll(/pinned `[^`]+`/g)];
    replacements += matches.length;
    return cell.replace(/pinned `[^`]+`/g, `pinned \`${version}\``);
  });
  if (replacements !== 3) {
    throw new Error(
      `Expected 3 "pinned \`...\`" cells in "${targetRowPrefix}" row of ${fileLabel}, found ${replacements}`,
    );
  }

  const colWidths = new Array(columnCount).fill(3);
  for (const row of parsedRows) {
    if (isSeparatorRow(row)) continue;
    for (let col = 0; col < columnCount; col += 1) {
      colWidths[col] = Math.max(colWidths[col], row[col].length);
    }
  }

  for (let i = 0; i < parsedRows.length; i += 1) {
    const row = parsedRows[i];
    const formattedCells = isSeparatorRow(row)
      ? row.map((cell, col) => formatSeparatorCell(cell, colWidths[col]))
      : row.map((cell, col) => cell.padEnd(colWidths[col], " "));
    lines[tableStart + i] = `| ${formattedCells.join(" | ")} |`;
  }

  return lines.join(eol);
}

function buildDistributionContent(currentText, target, release) {
  const eol = currentText.includes("\r\n") ? "\r\n" : "\n";
  const parsed = JSON.parse(currentText);
  if (!isPlainObject(parsed)) {
    throw new Error(
      `apps/desktop/distribution/${target}.json must be a JSON object`,
    );
  }
  const actualTarget = `${String(parsed.platform)}-${String(parsed.arch)}`;
  if (actualTarget !== target) {
    throw new Error(
      `apps/desktop/distribution/${target}.json declares platform/arch "${actualTarget}"`,
    );
  }
  const kit = release.kits[target];
  if (!kit) {
    throw new Error(`Release payload lacks kit for desktop target "${target}"`);
  }

  const nextTool = {
    version: release.version,
    url: kit.url,
    mirrors: [...kit.mirrors],
    sha256: kit.sha256,
    bytes: kit.bytes,
    sourceCommit: kit.sourceCommit,
    manifestSha256: kit.manifestSha256,
    pythonRuntime: {
      package: kit.pythonRuntime.package,
      version: kit.pythonRuntime.version,
      url: kit.pythonRuntime.url,
      mirrors: [...kit.pythonRuntime.mirrors],
      sha256: kit.pythonRuntime.sha256,
      bytes: kit.pythonRuntime.bytes,
      manifestSha256: kit.pythonRuntime.manifestSha256,
      python: kit.pythonRuntime.python,
    },
    runtimeVersions: sortObjectKeys(release.runtimeVersions),
    runtimeBaselines: sortObjectKeys(release.runtimeBaselines),
  };

  const nextDoc = {};
  let replaced = false;
  for (const [key, value] of Object.entries(parsed)) {
    if (key === "localmodelsTool") {
      nextDoc[key] = nextTool;
      replaced = true;
    } else {
      nextDoc[key] = value;
    }
  }
  if (!replaced) {
    throw new Error(
      `Missing localmodelsTool object in apps/desktop/distribution/${target}.json`,
    );
  }

  return JSON.stringify(nextDoc, null, 2).replace(/\n/g, eol) + eol;
}

function buildInstallPinContent(currentText, relativePath, renderBlock) {
  const eol = currentText.includes("\r\n") ? "\r\n" : "\n";
  const matches = [...currentText.matchAll(INSTALL_PIN_BLOCK_PATTERN)];
  if (matches.length !== 1) {
    throw new Error(
      `Expected exactly one '${INSTALL_PIN_BEGIN}'..'${INSTALL_PIN_END}' block in ${relativePath}, found ${matches.length}`,
    );
  }
  const expectedBlock = renderBlock(eol);
  const existingBlock = matches[0][0];
  if (existingBlock === expectedBlock) {
    return currentText;
  }
  return (
    currentText.slice(0, matches[0].index) +
    expectedBlock +
    currentText.slice(matches[0].index + existingBlock.length)
  );
}

function buildReadmeContent(currentText, release) {
  const beginIndex = currentText.indexOf(README_STACK_BEGIN);
  const endIndex = currentText.indexOf(README_STACK_END);
  if (beginIndex < 0 || endIndex < 0 || endIndex <= beginIndex) {
    throw new Error(
      `Missing '${README_STACK_BEGIN}'..'${README_STACK_END}' section in ${STACK_README_PATH}`,
    );
  }

  let section = currentText.slice(
    beginIndex,
    endIndex + README_STACK_END.length,
  );
  section = replaceExactly(
    section,
    /https:\/\/cdn\.jsdelivr\.net\/npm\/@simplexai\/localmodels@[^/\s]+\/stack\.sh/,
    `https://cdn.jsdelivr.net/npm/@simplexai/localmodels@${release.npmVersion}/stack.sh`,
    1,
    `${STACK_README_PATH} jsDelivr stack.sh URL`,
  );
  section = replaceExactly(
    section,
    /https:\/\/releases\.heylinger\.com\/cli\/localmodels\/[^/\s]+\/stack\.sh/,
    `${release.baseUrl}/stack.sh`,
    1,
    `${STACK_README_PATH} CDN stack.sh URL`,
  );
  section = replaceExactly(
    section,
    /https:\/\/cdn\.jsdelivr\.net\/npm\/@simplexai\/localmodels@[^/\s]+\/stack\.ps1/,
    `https://cdn.jsdelivr.net/npm/@simplexai/localmodels@${release.npmVersion}/stack.ps1`,
    1,
    `${STACK_README_PATH} jsDelivr stack.ps1 URL`,
  );
  section = replaceExactly(
    section,
    /https:\/\/releases\.heylinger\.com\/cli\/localmodels\/[^/\s]+\/stack\.ps1/,
    `${release.baseUrl}/stack.ps1`,
    1,
    `${STACK_README_PATH} CDN stack.ps1 URL`,
  );

  return (
    currentText.slice(0, beginIndex) +
    section +
    currentText.slice(endIndex + README_STACK_END.length)
  );
}

function buildFirstRunDocContent(currentText, release) {
  return replaceExactly(
    currentText,
    /(`localmodelsTool` `)([^`]+)(`)/,
    `$1${release.version}$3`,
    1,
    `${FIRST_RUN_DOC_PATH} localmodelsTool version`,
  );
}

function buildLocalModelsDocContent(currentText, release) {
  const updatedIntro = replaceExactly(
    currentText,
    /(currently pinned at `)([^`]+)(` in `apps\/desktop\/distribution\/\*\.json`)/,
    `$1${release.version}$3`,
    1,
    `${LOCAL_MODELS_DOC_PATH} intro pin version`,
  );
  return updateMarkdownTablePinRow(
    updatedIntro,
    "| Shipped targets & `localmodels` kit",
    release.version,
    LOCAL_MODELS_DOC_PATH,
  );
}

function buildModelsSetupSpecContent(currentText, release) {
  return replaceExactly(
    currentText,
    /(and localmodels kit )([^\s;]+)(; run verify-models-setup-live\.mjs)/,
    `$1${release.version}$3`,
    1,
    `${MODELS_SETUP_SPEC_PATH} localmodels kit version`,
  );
}

function computeLineDiffs(currentText, nextText, maxSamples = 12) {
  const oldLines = currentText.split(/\r?\n/);
  const newLines = nextText.split(/\r?\n/);
  const maxLen = Math.max(oldLines.length, newLines.length);
  let changedLines = 0;
  const samples = [];

  for (let i = 0; i < maxLen; i += 1) {
    const before = oldLines[i];
    const after = newLines[i];
    if (before === after) continue;
    changedLines += 1;
    if (samples.length < maxSamples) {
      samples.push({ line: i + 1, before, after });
    }
  }
  return { changedLines, samples };
}

function planTextFile(root, relativePath, transform) {
  const fullPath = path.join(root, relativePath);
  if (!existsSync(fullPath)) {
    throw new Error(`Missing target file: ${relativePath}`);
  }
  const currentBytes = readFileSync(fullPath);
  const currentText = currentBytes.toString("utf8");
  const nextText = transform(currentText);
  const nextBytes = Buffer.from(nextText, "utf8");
  const changed = Buffer.compare(currentBytes, nextBytes) !== 0;
  const diff = changed ? computeLineDiffs(currentText, nextText) : undefined;
  return {
    relativePath,
    fullPath,
    currentBytes,
    nextBytes,
    changed,
    canonicalChanged: changed,
    diff,
  };
}

function planLauncherFile(root, relativePath, nextCanonicalBytes) {
  const fullPath = path.join(root, relativePath);
  if (!existsSync(fullPath)) {
    throw new Error(`Missing target file: ${relativePath}`);
  }
  const currentBytes = readFileSync(fullPath);
  const currentCanonical = canonicalLfBytes(currentBytes);
  const canonicalChanged =
    Buffer.compare(currentCanonical, nextCanonicalBytes) !== 0;
  const changed = Buffer.compare(currentBytes, nextCanonicalBytes) !== 0;
  const diff = canonicalChanged
    ? computeLineDiffs(
        currentCanonical.toString("utf8"),
        nextCanonicalBytes.toString("utf8"),
      )
    : undefined;
  return {
    relativePath,
    fullPath,
    currentBytes,
    nextBytes: nextCanonicalBytes,
    changed,
    canonicalChanged,
    diff,
  };
}

export function planUpdates({
  root,
  release,
  distributionTargets = discoverDistributionTargets(root),
}) {
  const plans = [];

  for (const target of distributionTargets) {
    const relativePath = `apps/desktop/distribution/${target}.json`;
    plans.push(
      planTextFile(root, relativePath, (current) =>
        buildDistributionContent(current, target, release),
      ),
    );
  }

  plans.push(planLauncherFile(root, STACK_SH_PATH, release.stackShBytes));
  plans.push(planLauncherFile(root, STACK_PS1_PATH, release.stackPs1Bytes));

  plans.push(
    planTextFile(root, INSTALL_SH_PATH, (current) =>
      buildInstallPinContent(current, INSTALL_SH_PATH, (eol) =>
        [
          INSTALL_PIN_BEGIN,
          `STACK_PIN_NPM_VERSION='${release.npmVersion}'`,
          `STACK_PIN_SHA256='${release.stackShSha256}'`,
          INSTALL_PIN_END,
        ].join(eol),
      ),
    ),
  );
  plans.push(
    planTextFile(root, INSTALL_PS1_PATH, (current) =>
      buildInstallPinContent(current, INSTALL_PS1_PATH, (eol) =>
        [
          INSTALL_PIN_BEGIN,
          `$script:StackPinNpmVersion = '${release.npmVersion}'`,
          `$script:StackPinSha256 = '${release.stackPs1Sha256}'`,
          INSTALL_PIN_END,
        ].join(eol),
      ),
    ),
  );

  plans.push(
    planTextFile(root, STACK_README_PATH, (current) =>
      buildReadmeContent(current, release),
    ),
  );
  plans.push(
    planTextFile(root, FIRST_RUN_DOC_PATH, (current) =>
      buildFirstRunDocContent(current, release),
    ),
  );
  plans.push(
    planTextFile(root, LOCAL_MODELS_DOC_PATH, (current) =>
      buildLocalModelsDocContent(current, release),
    ),
  );
  plans.push(
    planTextFile(root, MODELS_SETUP_SPEC_PATH, (current) =>
      buildModelsSetupSpecContent(current, release),
    ),
  );

  return plans;
}

export function checkLocalConsistency({
  root,
  distributionTargets = discoverDistributionTargets(root),
}) {
  const mismatches = [];
  const stackShFull = path.join(root, STACK_SH_PATH);
  const stackPs1Full = path.join(root, STACK_PS1_PATH);
  if (!existsSync(stackShFull)) {
    throw new Error(`Missing ${STACK_SH_PATH}`);
  }
  if (!existsSync(stackPs1Full)) {
    throw new Error(`Missing ${STACK_PS1_PATH}`);
  }

  const stackShBytes = canonicalLfBytes(readFileSync(stackShFull));
  const stackPs1Bytes = canonicalLfBytes(readFileSync(stackPs1Full));
  const sh = parseStackSh(stackShBytes.toString("utf8"), STACK_SH_PATH);
  const ps1 = parseStackPs1(stackPs1Bytes.toString("utf8"), STACK_PS1_PATH);

  const expectedNpmVersion = pep440ToNpmVersion(sh.version);
  if (!COMMIT_SHA_PATTERN.test(sh.sourceCommit)) {
    mismatches.push(
      `${STACK_SH_PATH}: STACK_SOURCE_COMMIT "${sh.sourceCommit}" is not a valid 40-char hex SHA-1`,
    );
  }
  if (!COMMIT_SHA_PATTERN.test(ps1.sourceCommit)) {
    mismatches.push(
      `${STACK_PS1_PATH}: $StackSourceCommit "${ps1.sourceCommit}" is not a valid 40-char hex SHA-1`,
    );
  }
  if (sh.npmVersion !== expectedNpmVersion) {
    mismatches.push(
      `${STACK_SH_PATH}: STACK_NPM_VERSION "${sh.npmVersion}" does not match expected "${expectedNpmVersion}" for "${sh.version}"`,
    );
  }
  if (sh.version !== ps1.version) {
    mismatches.push(
      `${STACK_PS1_PATH}: $StackVersion "${ps1.version}" does not match ${STACK_SH_PATH} STACK_VERSION "${sh.version}"`,
    );
  }
  if (sh.npmVersion !== ps1.npmVersion) {
    mismatches.push(
      `${STACK_PS1_PATH}: $StackNpmVersion "${ps1.npmVersion}" does not match ${STACK_SH_PATH} STACK_NPM_VERSION "${sh.npmVersion}"`,
    );
  }
  if (sh.sourceCommit !== ps1.sourceCommit) {
    mismatches.push(
      `${STACK_PS1_PATH}: $StackSourceCommit "${ps1.sourceCommit}" does not match ${STACK_SH_PATH} STACK_SOURCE_COMMIT "${sh.sourceCommit}"`,
    );
  }

  for (const target of STACK_SH_TARGETS) {
    if (sh.kits[target] !== ps1.kits[target]) {
      mismatches.push(
        `${STACK_PS1_PATH}: $StackKits['${target}'] (${String(ps1.kits[target])}) does not match ${STACK_SH_PATH} (${String(sh.kits[target])})`,
      );
    }
    const shBoot = sh.bootstrap[target];
    const psBoot = ps1.bootstrap[target];
    if (!shBoot) {
      mismatches.push(
        `${STACK_SH_PATH}: missing bootstrap entry for ${target}`,
      );
    } else if (!psBoot) {
      mismatches.push(
        `${STACK_PS1_PATH}: missing $StackBootstrap['${target}']`,
      );
    } else {
      for (const field of [
        "manifest",
        "inventory",
        "bytes",
        "files",
        "entries",
        "python",
        "modules",
        "rt_package",
        "rt_version",
        "rt_kit",
        "rt_manifest",
        "rt_bytes",
      ]) {
        if (shBoot[field] !== psBoot[field]) {
          mismatches.push(
            `${STACK_PS1_PATH}: $StackBootstrap['${target}'].${field} (${String(psBoot[field])}) does not match ${STACK_SH_PATH} (${String(shBoot[field])})`,
          );
        }
      }
    }
  }

  const releaseBaseUrl = `${CANONICAL_RELEASE_BASE_URL}/${sh.version}`;
  const kits = {};
  for (const target of new Set([
    ...distributionTargets,
    ...STACK_PS1_TARGETS,
  ])) {
    const kitSha = ps1.kits[target] ?? sh.kits[target];
    const boot = ps1.bootstrap[target] ?? sh.bootstrap[target];
    if (!kitSha || !boot) {
      mismatches.push(
        `Missing stack pin metadata for target "${target}" in ${STACK_PS1_PATH}`,
      );
      continue;
    }
    if (!SHA256_PATTERN.test(kitSha)) {
      mismatches.push(
        `Invalid kit SHA-256 "${kitSha}" for target "${target}" in ${STACK_PS1_PATH}`,
      );
    }
    if (!SHA256_PATTERN.test(boot.manifest ?? "")) {
      mismatches.push(
        `Invalid manifest SHA-256 "${String(boot.manifest)}" for target "${target}" in ${STACK_PS1_PATH}`,
      );
    }
    if (!SHA256_PATTERN.test(boot.rt_kit ?? "")) {
      mismatches.push(
        `Invalid runtime kit SHA-256 "${String(boot.rt_kit)}" for target "${target}" in ${STACK_PS1_PATH}`,
      );
    }
    if (!SHA256_PATTERN.test(boot.rt_manifest ?? "")) {
      mismatches.push(
        `Invalid runtime manifest SHA-256 "${String(boot.rt_manifest)}" for target "${target}" in ${STACK_PS1_PATH}`,
      );
    }
    const bytes = Number(boot.bytes);
    const rtBytes = Number(boot.rt_bytes);
    const rtPackage = boot.rt_package;
    const rtVersion = boot.rt_version;
    if (
      !rtPackage ||
      !rtVersion ||
      !Number.isSafeInteger(bytes) ||
      !Number.isSafeInteger(rtBytes)
    ) {
      mismatches.push(
        `Incomplete bootstrap metadata for target "${target}" in ${STACK_PS1_PATH}`,
      );
      continue;
    }
    const rtName = rtPackage.replace(/^@simplexai\//, "");
    kits[target] = {
      url: `${releaseBaseUrl}/${target}.tgz`,
      mirrors: [
        `https://registry.npmjs.org/@simplexai/localmodels-${target}/-/localmodels-${target}-${sh.npmVersion}.tgz`,
        `https://cdn.npmmirror.com/packages/@simplexai/localmodels-${target}/${sh.npmVersion}/localmodels-${target}-${sh.npmVersion}.tgz`,
      ],
      sha256: kitSha,
      bytes,
      sourceCommit: sh.sourceCommit,
      manifestSha256: boot.manifest,
      pythonRuntime: {
        package: rtPackage,
        version: rtVersion,
        url: `${CANONICAL_RELEASE_BASE_URL}/python/${rtVersion}/${target}.tgz`,
        mirrors: [
          `https://registry.npmjs.org/${rtPackage}/-/${rtName}-${rtVersion}.tgz`,
          `https://cdn.npmmirror.com/packages/${rtPackage}/${rtVersion}/${rtName}-${rtVersion}.tgz`,
        ],
        sha256: boot.rt_kit,
        bytes: rtBytes,
        manifestSha256: boot.rt_manifest,
        python: boot.python,
      },
    };
  }

  const synthesizedRelease = {
    version: sh.version,
    npmVersion: sh.npmVersion,
    sourceCommit: sh.sourceCommit,
    baseUrl: releaseBaseUrl,
    runtimeVersions: sh.runtimeVersions,
    runtimeBaselines: sh.runtimeBaselines,
    kits,
    stackShBytes,
    stackPs1Bytes,
    stackShSha256: sha256Hex(stackShBytes),
    stackPs1Sha256: sha256Hex(stackPs1Bytes),
  };

  let plans = [];
  if (Object.keys(kits).length >= distributionTargets.length) {
    plans = planUpdates({
      root,
      release: synthesizedRelease,
      distributionTargets,
    });
  }

  const driftedPlans = plans.filter((entry) => entry.canonicalChanged);
  for (const plan of driftedPlans) {
    const first = plan.diff?.samples?.[0];
    const hint = first
      ? `line ${first.line}: expected ${JSON.stringify(first.after)}, found ${JSON.stringify(first.before)}`
      : "content differs from pinned stack scripts";
    mismatches.push(`${plan.relativePath}: ${hint}`);
  }

  return {
    version: sh.version,
    npmVersion: sh.npmVersion,
    plans,
    driftedFiles: driftedPlans.map((entry) => entry.relativePath),
    mismatches,
  };
}

export function applyUpdates(plans) {
  const changed = plans.filter((entry) => entry.changed);
  for (let index = 0; index < changed.length; index += 1) {
    const entry = changed[index];
    const mode = statSync(entry.fullPath).mode & 0o777;
    const tempPath = `${entry.fullPath}.tmp-${process.pid}-${Date.now()}-${index}`;
    try {
      writeFileSync(tempPath, entry.nextBytes, { mode });
      chmodSync(tempPath, mode);
      renameSync(tempPath, entry.fullPath);
    } catch (error) {
      try {
        if (existsSync(tempPath)) unlinkSync(tempPath);
      } catch {
        // Ignore cleanup failure; rethrow original write error.
      }
      throw error;
    }
  }
  return changed.map((entry) => entry.relativePath);
}

export function formatDiffSummary(plans, { dryRun = false } = {}) {
  const lines = [];
  const changed = plans.filter((entry) => entry.changed);
  const unchanged = plans.filter((entry) => !entry.changed);

  for (const entry of plans) {
    if (!entry.changed) {
      lines.push(`  unchanged  ${entry.relativePath}`);
      continue;
    }
    const lineCount = entry.diff?.changedLines ?? 0;
    const action = dryRun ? "would edit" : "updated   ";
    lines.push(
      `  ${action} ${entry.relativePath} (${lineCount} changed line${lineCount === 1 ? "" : "s"})`,
    );
    for (const sample of entry.diff?.samples ?? []) {
      const truncate = (val) => {
        if (val === undefined) return "<EOF>";
        return val.length > 140 ? `${val.slice(0, 137)}...` : val;
      };
      lines.push(`    L${sample.line} - ${truncate(sample.before)}`);
      lines.push(`    L${sample.line} + ${truncate(sample.after)}`);
    }
    if (lineCount > (entry.diff?.samples?.length ?? 0)) {
      lines.push(
        `    ... (${lineCount - entry.diff.samples.length} more changed line(s))`,
      );
    }
  }

  lines.push(
    `${dryRun ? "Dry-run summary" : "Summary"}: ${changed.length} ${dryRun ? "to update" : "updated"}, ${unchanged.length} unchanged (${plans.length} total).`,
  );
  return lines.join("\n");
}

function defaultRunCommand(command, args, cwd) {
  execFileSync(command, args, {
    cwd,
    stdio: "inherit",
    windowsHide: true,
  });
}

export function buildValidationGates({ root, distributionTargets }) {
  const pnpmCmd = process.platform === "win32" ? "pnpm.cmd" : "pnpm";
  const prettierTargets = [
    ...distributionTargets.map(
      (target) => `apps/desktop/distribution/${target}.json`,
    ),
    STACK_README_PATH,
    FIRST_RUN_DOC_PATH,
    LOCAL_MODELS_DOC_PATH,
    MODELS_SETUP_SPEC_PATH,
  ];
  return [
    {
      name: "sync-install-stack-pin --check",
      command: process.execPath,
      args: [
        path.join(root, "scripts", "sync-install-stack-pin.mjs"),
        "--check",
        "--root",
        root,
      ],
      cwd: root,
    },
    {
      name: "desktop distribution.test.ts",
      command: pnpmCmd,
      args: [
        "--filter",
        "@linger/desktop",
        "exec",
        "vitest",
        "run",
        "src/main/distribution.test.ts",
      ],
      cwd: root,
    },
    {
      name: "computer daemon kit_pin_test.go",
      command: "go",
      args: [
        "test",
        "./internal/provider/native",
        "-run",
        "TestDesktopKitInstallsRuntimesTheDaemonAccepts",
        "-count=1",
      ],
      cwd: path.join(root, "apps", "computer", "local-daemon"),
    },
    {
      name: "prettier --check",
      command: pnpmCmd,
      args: ["exec", "prettier", "--check", ...prettierTargets],
      cwd: root,
    },
  ];
}

export function runValidationGates({
  root,
  distributionTargets,
  runCommand = defaultRunCommand,
  stdout = (text) => process.stdout.write(text),
}) {
  const gates = buildValidationGates({ root, distributionTargets });
  for (const gate of gates) {
    stdout(`Running gate: ${gate.name}\n`);
    try {
      runCommand(gate.command, gate.args, gate.cwd);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new Error(`Validation gate "${gate.name}" failed: ${message}`, {
        cause: error,
      });
    }
  }
}

export async function runBump(options, deps = {}) {
  const stdout = deps.stdout ?? ((text) => process.stdout.write(text));
  const stderr = deps.stderr ?? ((text) => process.stderr.write(text));
  const fetchImpl = deps.fetchImpl ?? globalThis.fetch;
  const runCommand = deps.runCommand ?? defaultRunCommand;

  if (options.help) {
    stdout(`${usageText()}\n`);
    return { exitCode: 0, changedFiles: [], driftedFiles: [], mismatches: [] };
  }

  const distributionTargets = discoverDistributionTargets(options.root);

  if (options.check && !options.version) {
    const result = checkLocalConsistency({
      root: options.root,
      distributionTargets,
    });
    if (result.mismatches.length > 0) {
      stderr(
        `Localmodels pin drift detected (${result.mismatches.length} issue${result.mismatches.length === 1 ? "" : "s"}):\n${result.mismatches.map((item) => `  - ${item}`).join("\n")}\n`,
      );
      return {
        exitCode: 1,
        changedFiles: [],
        driftedFiles: result.driftedFiles,
        mismatches: result.mismatches,
        plans: result.plans,
      };
    }
    stdout(
      `Verified localmodels pins (${result.version} / ${result.npmVersion}) across ${result.plans.length} files.\n`,
    );
    return {
      exitCode: 0,
      changedFiles: [],
      driftedFiles: [],
      mismatches: [],
      plans: result.plans,
    };
  }

  const artifacts = await loadReleaseArtifacts({
    version: options.version,
    baseUrl: options.baseUrl,
    fixtureDir: options.fixtureDir,
    fetchImpl,
  });
  const release = validateReleasePayload({
    version: options.version,
    releaseJsonText: artifacts.releaseJsonText,
    stackShBytes: artifacts.stackShBytes,
    stackPs1Bytes: artifacts.stackPs1Bytes,
    distributionTargets,
  });
  const plans = planUpdates({
    root: options.root,
    release,
    distributionTargets,
  });

  if (options.check) {
    const drifted = plans.filter((entry) => entry.canonicalChanged);
    if (drifted.length > 0) {
      const mismatches = drifted.map((entry) => {
        const first = entry.diff?.samples?.[0];
        const detail = first
          ? `line ${first.line}: expected ${JSON.stringify(first.after)}, found ${JSON.stringify(first.before)}`
          : "content differs";
        return `${entry.relativePath}: ${detail}`;
      });
      stderr(
        `Localmodels pin drift against ${release.version} (${drifted.length} file${drifted.length === 1 ? "" : "s"}):\n${mismatches.map((item) => `  - ${item}`).join("\n")}\n`,
      );
      return {
        exitCode: 1,
        changedFiles: [],
        driftedFiles: drifted.map((entry) => entry.relativePath),
        mismatches,
        plans,
      };
    }
    stdout(
      `Verified localmodels pins match ${release.version} (${release.npmVersion}, ${release.sourceCommit.slice(0, 12)}) across ${plans.length} files.\n`,
    );
    return {
      exitCode: 0,
      changedFiles: [],
      driftedFiles: [],
      mismatches: [],
      plans,
    };
  }

  if (options.dryRun) {
    stdout(
      `Planned localmodels pin bump to ${release.version} (${release.npmVersion}, commit ${release.sourceCommit.slice(0, 12)}) from ${artifacts.sourceLabel}:\n`,
    );
    stdout(`${formatDiffSummary(plans, { dryRun: true })}\n`);
    return {
      exitCode: 0,
      changedFiles: plans
        .filter((entry) => entry.changed)
        .map((entry) => entry.relativePath),
      driftedFiles: [],
      mismatches: [],
      plans,
    };
  }

  const changedFiles = applyUpdates(plans);
  stdout(
    `Bumped localmodels pin to ${release.version} (${release.npmVersion}, commit ${release.sourceCommit.slice(0, 12)}) from ${artifacts.sourceLabel}:\n`,
  );
  stdout(`${formatDiffSummary(plans, { dryRun: false })}\n`);

  if (!options.skipGates) {
    runValidationGates({
      root: options.root,
      distributionTargets,
      runCommand,
      stdout,
    });
  }

  return {
    exitCode: 0,
    changedFiles,
    driftedFiles: [],
    mismatches: [],
    plans,
  };
}

export async function main(argv = process.argv.slice(2)) {
  let options;
  try {
    options = parseArgs(argv);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(`${message}\n\n${usageText()}\n`);
    return 2;
  }

  try {
    const result = await runBump(options);
    return result.exitCode;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(`bump-localmodels-pin: ${message}\n`);
    return 1;
  }
}

if (isDirectRun(import.meta.url)) {
  process.exitCode = await main();
}
