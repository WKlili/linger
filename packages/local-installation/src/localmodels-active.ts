import {
  createHash,
  createPublicKey,
  verify,
  type KeyObject,
} from "node:crypto";
import { lstat, readFile, realpath, rm } from "node:fs/promises";
import { isIP } from "node:net";
import path from "node:path";
import { isWindowsReservedName } from "@linger/service-kit";
import {
  atomicPrivate,
  privateDirectory,
  readPrivate,
} from "./private-files.js";
import type { LocalmodelsToolSource } from "./localmodels-tool.js";

export const KIT_MANIFEST_SCHEMA_VERSION = 2;
export const DEFAULT_KIT_PUBLIC_KEY_ID = "localmodels-ed25519-2026-01";
export const DEFAULT_KIT_PUBLIC_KEY_SPKI_BASE64 =
  "MCowBQYDK2VwAyEAF3D5zQZrI3Z+v4QTiYWS6pEne+x1EGjudhSLQjExpq0=";
export const MAX_KIT_MANIFEST_BYTES = 256 * 1024;
export const MAX_ACTIVE_KIT_FILE_BYTES = 640 * 1024;
export const MAX_TOOL_MANIFEST_BYTES = 4 * 1024 * 1024;
export const ACTIVE_KIT_RECORD_SCHEMA = "linger.localmodels-active/v1";
export const ACTIVE_KIT_FILE_NAME = "active.json";
export const BUNDLED_KIT_RECORD_SCHEMA = "linger.localmodels-bundled/v1";
export const BUNDLED_KIT_FILE_NAME = "bundled.json";
export const MAX_BUNDLED_KIT_FILE_BYTES = 64 * 1024;
export const SUPPORTED_CLI_CONTRACT_MAJOR = 3;
export const SUPPORTED_CLI_CONTRACT_MAJOR_V4 = 4;
export const SUPPORTED_CLI_CONTRACT_MAJORS = [
  SUPPORTED_CLI_CONTRACT_MAJOR,
  SUPPORTED_CLI_CONTRACT_MAJOR_V4,
] as const;
export const SUPPORTED_ARCHIVE_LAYOUT = "npm-package-v1";
export const SUPPORTED_ARCHIVE_LAYOUT_V2 = "npm-package-v2";
export const SUPPORTED_ARCHIVE_LAYOUTS = [
  SUPPORTED_ARCHIVE_LAYOUT,
  SUPPORTED_ARCHIVE_LAYOUT_V2,
] as const;
export const KIT_RUNTIMES_DIR_NAME = "python";
export const DEFAULT_MAX_CATALOG_MODELS = 1024;
export const MAX_KIT_ARCHIVE_BYTES = 5 * 1024 ** 3;
export const MAX_KIT_MIRRORS = 4;

export type KitChannel = "next" | "stable";
export type KitOrigin = "active" | "bundled" | "dev";
export type ManagedHarnessRuntime = "claude" | "codex" | "pi";

export const MANAGED_HARNESS_RUNTIMES: readonly ManagedHarnessRuntime[] = [
  "claude",
  "codex",
  "pi",
];

// Must stay aligned with apps/computer/local-daemon/internal/provider/native/version.go.
export const MINIMUM_RUNTIME_BASELINES: Readonly<
  Record<ManagedHarnessRuntime, string>
> = {
  claude: "2.1.282",
  codex: "0.166.0",
  pi: "1.2.0",
};

const REQUIRED_DISK_SCHEMAS: Readonly<Record<string, string>> = {
  runtimeIndex: "localmodels.runtime-index/v1",
  libraryStatus: "localmodels.library-status/v1",
  libraryJob: "localmodels.library-job/v1",
  speechStatus: "localmodels.speech-status/v1",
  ttsStatus: "localmodels.tts-status/v1",
};

const REQUIRED_HTTP_CONTRACTS: Readonly<Record<string, number>> = {
  speechSidecar: 1,
  ttsSidecar: 1,
};

export type KitManifestErrorCode =
  | "manifest_too_large"
  | "invalid_json"
  | "unknown_key_id"
  | "invalid_signature"
  | "unsupported_schema"
  | "invalid_manifest"
  | "incompatible_cli_contract"
  | "incompatible_archive_layout"
  | "incompatible_linger_version"
  | "incompatible_daemon_version"
  | "incompatible_catalog_limit"
  | "incompatible_disk_schema"
  | "incompatible_http_contract"
  | "incompatible_runtime_baseline"
  | "unsupported_target"
  | "invalid_kit";

const COMPATIBILITY_ERROR_CODES = new Set<KitManifestErrorCode>([
  "incompatible_cli_contract",
  "incompatible_archive_layout",
  "incompatible_linger_version",
  "incompatible_daemon_version",
  "incompatible_catalog_limit",
  "incompatible_disk_schema",
  "incompatible_http_contract",
  "incompatible_runtime_baseline",
  "unsupported_target",
]);

export class KitManifestError extends Error {
  readonly code: KitManifestErrorCode;

  constructor(code: KitManifestErrorCode, message: string) {
    super(`${code}: ${message}`);
    this.name = "KitManifestError";
    this.code = code;
  }
}

export function isKitCompatibilityError(error: unknown): boolean {
  return (
    error instanceof KitManifestError &&
    COMPATIBILITY_ERROR_CODES.has(error.code)
  );
}

export interface KitManifestCompatibility {
  cliContract: string;
  archiveLayout: string;
  minLingerVersion: string;
  maxLingerVersion: string | null;
  minDaemonVersion: string;
  kitPythonMinor: string;
  maxCatalogModels: number;
  diskSchemas: Record<string, string>;
  httpContracts: Record<string, number>;
}

export interface KitManifestRollout {
  percent: number;
  salt: string;
}

export interface KitManifestEngine {
  tag: string;
  version: string;
  platforms: string[];
}

export interface KitManifestPythonRuntime {
  package: string;
  version: string;
  url: string;
  mirrors?: string[];
  sha256: string;
  bytes: number;
  manifestSha256: string;
  python: string;
}

export interface KitManifestTarget {
  url: string;
  mirrors?: string[];
  sha256: string;
  bytes: number;
  sourceCommit: string;
  manifestSha256: string;
  pythonRuntime?: KitManifestPythonRuntime;
}

export interface KitManifestV2 {
  schema: 2;
  keyId: string;
  channel: KitChannel;
  sequence: number;
  publishedAt: string;
  version: string;
  npmVersion: string;
  sourceCommit: string;
  compatibility: KitManifestCompatibility;
  capabilities?: Record<string, string>;
  rollout: KitManifestRollout;
  engines?: Record<string, KitManifestEngine>;
  releaseNotes?: Record<string, string[]>;
  runtimeVersions: Record<string, string>;
  runtimeBaselines: Record<string, string>;
  kits: Record<string, KitManifestTarget>;
}

export interface VerifyLocalmodelsManifestOptions {
  /** Override pinned production Ed25519 keys for tests or key rotation. */
  publicKeys?: Readonly<Record<string, KeyObject | string>>;
  /** Platform target key in kits (defaults to `${process.platform}-${process.arch}`). */
  target?: string;
  /** Effective Linger app version checked against min/maxLingerVersion (required unless allowMissingLingerVersion is true). */
  lingerVersion?: string;
  /**
   * Running Local Computer Daemon version checked against minDaemonVersion.
   * Callers that do not know the running Daemon must omit it instead of
   * guessing and set allowMissingDaemonVersion; the Go Daemon is the
   * authoritative enforcement boundary for minDaemonVersion.
   */
  daemonVersion?: string;
  /**
   * Explicitly permits an empty daemonVersion. Kit resolution in TypeScript
   * never observes the running Daemon, so it defers minDaemonVersion to the Go
   * Daemon instead of inventing a version.
   */
  allowMissingDaemonVersion?: boolean;
  /**
   * Explicitly permits an empty lingerVersion for standalone headless
   * environments with no Desktop shell.
   */
  allowMissingLingerVersion?: boolean;
  /** Override maxCatalogModels upper bound (defaults to 1024). */
  maxCatalogModelsCap?: number;
  /** Override minimum managed runtime baselines for tests. */
  minimumRuntimeBaselines?: Readonly<Record<string, string>>;
}

export interface BundledKitRecord {
  schema: typeof BUNDLED_KIT_RECORD_SCHEMA;
  kitDir: string;
  python: string;
  moduleDirectory: string;
  version?: string;
  updatedAt?: string;
}

export interface ActiveKitSnapshot {
  manifestRaw: string;
  signature: string;
  target: string;
  kitDir: string;
  updatedAt: string;
}

export interface ActiveKitRecord extends ActiveKitSnapshot {
  schema: typeof ACTIVE_KIT_RECORD_SCHEMA;
  previous?: ActiveKitSnapshot;
}

export interface VerifiedActiveKit {
  record: ActiveKitRecord;
  manifest: KitManifestV2;
  target: string;
  kit: KitManifestTarget;
  kitDir: string;
  python: string;
  moduleDir: string;
  toolSource: LocalmodelsToolSource;
}

export interface ResolveEffectiveToolSourceOptions extends VerifyLocalmodelsManifestOptions {
  /** Delete active.json when overtaken by bundled, disallowed channel, or incompatible. */
  retireStale?: boolean;
  /** Optional platform override when verifying target metadata. */
  platform?: NodeJS.Platform;
  /** Optional arch override when verifying target metadata. */
  arch?: string;
}

export interface EffectiveToolSourceResolution {
  source: LocalmodelsToolSource | undefined;
  origin: "active" | "bundled";
  active?: VerifiedActiveKit;
  retiredStale: boolean;
  reason: string;
  error?: unknown;
}

interface KitToolManifestPythonRuntime {
  package: string;
  version: string;
  sha256: string;
  bytes: number;
  manifestSha256: string;
  python: string;
}

interface KitToolManifest {
  schemaVersion: number;
  archiveLayout?: string;
  platform: string;
  arch: string;
  sourceCommit: string;
  python: string;
  pythonRuntime?: KitToolManifestPythonRuntime;
  moduleDir: string;
  assets: Record<string, string>;
}

interface KitRuntimeManifest {
  schemaVersion: number;
  kind: string;
  platform: string;
  arch: string;
  pythonVersion?: string;
  pythonRelease?: string;
  sourceSha256?: string;
  python: string;
  assets: Record<string, string>;
}

const KEY_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const VERSION_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._+-]{0,63}$/;
const SEMVER_PATTERN =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/;
const PEP440_DEV_PATTERN = /^(\d+\.\d+\.\d+)\.dev(\d+(?:\.\d+)*)$/;
const PEP440_PRE_PATTERN = /^(\d+\.\d+\.\d+)(a|b|rc)(\d+(?:\.\d+)*)$/;
const MAJOR_MINOR_PATTERN = /^(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const HEX40_PATTERN = /^[a-f0-9]{40}$/;
const HEX64_PATTERN = /^[a-f0-9]{64}$/;
const STRICT_BASE64_PATTERN = /^[A-Za-z0-9+/]+={0,2}$/;
const TARGET_KEY_PATTERN = /^[a-z0-9]+-[a-z0-9]+$/;
const RFC3339_PATTERN =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/;

const INTERNAL_KIT_HOSTS = new Set([
  "localhost",
  "metadata.google.internal",
  "metadata.goog",
  "instance-data.ec2.internal",
]);

const INTERNAL_KIT_HOST_SUFFIXES = [
  ".localhost",
  ".local",
  ".lan",
  ".internal",
  ".intranet",
  ".corp",
  ".home.arpa",
  ".localdomain",
  ".localnet",
  ".private",
];

const PRODUCTION_KIT_PUBLIC_KEYS: Readonly<Record<string, KeyObject>> =
  Object.freeze({
    [DEFAULT_KIT_PUBLIC_KEY_ID]: parseEd25519SpkiBase64(
      DEFAULT_KIT_PUBLIC_KEY_SPKI_BASE64,
    ),
  });

const utf8Decoder = new TextDecoder("utf-8", { fatal: true });

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function stripAsciiWhitespace(raw: string): string {
  return raw.replace(/[ \t\r\n]+/g, "");
}

function isValidRfc3339(raw: unknown): raw is string {
  if (typeof raw !== "string" || !RFC3339_PATTERN.test(raw)) return false;
  const parsed = Date.parse(raw);
  return Number.isFinite(parsed);
}

export function parseEd25519SpkiBase64(encoded: string): KeyObject {
  let cleaned = encoded.trim();
  if (cleaned.startsWith("-----BEGIN PUBLIC KEY-----")) {
    cleaned = cleaned.slice("-----BEGIN PUBLIC KEY-----".length);
  }
  if (cleaned.endsWith("-----END PUBLIC KEY-----")) {
    cleaned = cleaned.slice(0, -"-----END PUBLIC KEY-----".length);
  }
  cleaned = stripAsciiWhitespace(cleaned);
  if (
    !cleaned ||
    cleaned.length % 4 !== 0 ||
    !STRICT_BASE64_PATTERN.test(cleaned)
  ) {
    throw new Error("Invalid SPKI base64 encoding");
  }
  const der = Buffer.from(cleaned, "base64");
  const key = createPublicKey({ key: der, format: "der", type: "spki" });
  if (key.asymmetricKeyType !== "ed25519") {
    throw new Error("Public key is not Ed25519");
  }
  return key;
}

export function productionKitPublicKeys(): Readonly<Record<string, KeyObject>> {
  return { ...PRODUCTION_KIT_PUBLIC_KEYS };
}

export function currentKitTarget(
  platform: string = process.platform,
  arch: string = process.arch,
): string {
  const normalizedPlatform = platform === "windows" ? "win32" : platform;
  const normalizedArch = arch === "amd64" ? "x64" : arch;
  return `${normalizedPlatform}-${normalizedArch}`;
}

function decodeEd25519Signature(encoded: string): Buffer {
  if (typeof encoded !== "string") {
    throw new KitManifestError(
      "invalid_signature",
      "signature must be a base64 string",
    );
  }
  const cleaned = stripAsciiWhitespace(encoded);
  if (
    !cleaned ||
    cleaned.length % 4 !== 0 ||
    !STRICT_BASE64_PATTERN.test(cleaned)
  ) {
    throw new KitManifestError(
      "invalid_signature",
      "signature is not valid base64",
    );
  }
  const sig = Buffer.from(cleaned, "base64");
  if (sig.length !== 64) {
    throw new KitManifestError(
      "invalid_signature",
      "signature must decode to 64 bytes",
    );
  }
  return sig;
}

function resolvePublicKey(
  keyId: string,
  override?: Readonly<Record<string, KeyObject | string>>,
): KeyObject {
  const registry = override ?? PRODUCTION_KIT_PUBLIC_KEYS;
  if (!Object.prototype.hasOwnProperty.call(registry, keyId)) {
    throw new KitManifestError(
      "unknown_key_id",
      `unknown signing keyId "${keyId}"`,
    );
  }
  const entry = registry[keyId];
  if (!entry) {
    throw new KitManifestError(
      "unknown_key_id",
      `unknown signing keyId "${keyId}"`,
    );
  }
  if (typeof entry === "string") {
    try {
      return parseEd25519SpkiBase64(entry);
    } catch {
      throw new KitManifestError(
        "unknown_key_id",
        `invalid public key configured for keyId "${keyId}"`,
      );
    }
  }
  if (entry.asymmetricKeyType !== "ed25519") {
    throw new KitManifestError(
      "unknown_key_id",
      `configured key for keyId "${keyId}" is not Ed25519`,
    );
  }
  return entry;
}

export function verifyLocalmodelsManifestV2(
  rawInput: Uint8Array | string,
  signature: string,
  options: VerifyLocalmodelsManifestOptions = {},
): KitManifestV2 {
  const rawBytes =
    typeof rawInput === "string"
      ? Buffer.from(rawInput, "utf8")
      : Buffer.from(rawInput.buffer, rawInput.byteOffset, rawInput.byteLength);
  if (rawBytes.length === 0 || rawBytes.length > MAX_KIT_MANIFEST_BYTES) {
    throw new KitManifestError(
      "manifest_too_large",
      `manifest size must be between 1 and ${MAX_KIT_MANIFEST_BYTES} bytes`,
    );
  }
  let utf8Text: string;
  try {
    utf8Text = utf8Decoder.decode(rawBytes);
  } catch {
    throw new KitManifestError("invalid_json", "manifest is not valid UTF-8");
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(utf8Text);
  } catch {
    throw new KitManifestError("invalid_json", "manifest is not valid JSON");
  }
  if (!isPlainRecord(parsed)) {
    throw new KitManifestError("invalid_json", "manifest is not a JSON object");
  }

  const keyId = parsed.keyId;
  if (typeof keyId !== "string" || !KEY_ID_PATTERN.test(keyId)) {
    throw new KitManifestError(
      "unknown_key_id",
      "manifest keyId is missing or invalid",
    );
  }
  const pubKey = resolvePublicKey(keyId, options.publicKeys);
  const sigBytes = decodeEd25519Signature(signature);
  if (!verify(null, rawBytes, pubKey, sigBytes)) {
    throw new KitManifestError(
      "invalid_signature",
      "manifest Ed25519 signature verification failed",
    );
  }

  if (parsed.schema !== KIT_MANIFEST_SCHEMA_VERSION) {
    throw new KitManifestError(
      "unsupported_schema",
      `unsupported manifest schema ${String(parsed.schema)}`,
    );
  }

  return parseManifestStructure(parsed);
}

function parseManifestStructure(raw: Record<string, unknown>): KitManifestV2 {
  const channel = raw.channel;
  if (channel !== "next" && channel !== "stable") {
    throw new KitManifestError(
      "invalid_manifest",
      `unsupported manifest channel "${String(channel)}"`,
    );
  }
  const sequence = raw.sequence;
  if (
    typeof sequence !== "number" ||
    !Number.isSafeInteger(sequence) ||
    sequence < 1
  ) {
    throw new KitManifestError(
      "invalid_manifest",
      "manifest sequence must be >= 1",
    );
  }
  if (!isValidRfc3339(raw.publishedAt)) {
    throw new KitManifestError(
      "invalid_manifest",
      "manifest publishedAt must be RFC3339",
    );
  }
  const version = raw.version;
  if (typeof version !== "string" || !VERSION_PATTERN.test(version)) {
    throw new KitManifestError(
      "invalid_manifest",
      "manifest version is invalid",
    );
  }
  const npmVersion = raw.npmVersion;
  if (typeof npmVersion !== "string" || !isValidSemver(npmVersion)) {
    throw new KitManifestError(
      "invalid_manifest",
      "manifest npmVersion must be valid semver",
    );
  }
  const mappedVersion = toNpmSemver(version);
  if (
    !mappedVersion ||
    canonicalKitNpmSemver(mappedVersion) !== canonicalKitNpmSemver(npmVersion)
  ) {
    throw new KitManifestError(
      "invalid_manifest",
      "manifest version does not match npmVersion",
    );
  }
  const sourceCommit = raw.sourceCommit;
  if (typeof sourceCommit !== "string" || !HEX40_PATTERN.test(sourceCommit)) {
    throw new KitManifestError(
      "invalid_manifest",
      "manifest sourceCommit must be 40 lowercase hex characters",
    );
  }

  if (!isPlainRecord(raw.compatibility)) {
    throw new KitManifestError(
      "invalid_manifest",
      "manifest compatibility object is required",
    );
  }
  const compatibility = parseCompatibilityObject(raw.compatibility);

  if (!isPlainRecord(raw.rollout)) {
    throw new KitManifestError(
      "invalid_manifest",
      "manifest rollout object is required",
    );
  }
  const percent = raw.rollout.percent;
  const salt = raw.rollout.salt;
  if (
    typeof percent !== "number" ||
    !Number.isSafeInteger(percent) ||
    percent < 0 ||
    percent > 100 ||
    typeof salt !== "string" ||
    !salt.trim() ||
    salt.length > 128
  ) {
    throw new KitManifestError(
      "invalid_manifest",
      "manifest rollout percent or salt is invalid",
    );
  }

  let capabilities: Record<string, string> | undefined;
  if (raw.capabilities !== undefined) {
    if (!isPlainRecord(raw.capabilities)) {
      throw new KitManifestError(
        "invalid_manifest",
        "manifest capabilities must be an object",
      );
    }
    capabilities = {};
    for (const [capName, capVersion] of Object.entries(raw.capabilities)) {
      if (
        !capName.trim() ||
        typeof capVersion !== "string" ||
        !MAJOR_MINOR_PATTERN.test(capVersion)
      ) {
        throw new KitManifestError(
          "invalid_manifest",
          `manifest capability "${capName}" has invalid version`,
        );
      }
      capabilities[capName] = capVersion;
    }
  }

  let engines: Record<string, KitManifestEngine> | undefined;
  if (raw.engines !== undefined) {
    if (!isPlainRecord(raw.engines)) {
      throw new KitManifestError(
        "invalid_manifest",
        "manifest engines must be an object",
      );
    }
    engines = {};
    for (const [engName, engVal] of Object.entries(raw.engines)) {
      if (!engName.trim() || !isPlainRecord(engVal)) {
        throw new KitManifestError(
          "invalid_manifest",
          `manifest engine "${engName}" is incomplete`,
        );
      }
      const tag = engVal.tag;
      const engVersion = engVal.version;
      const platforms = engVal.platforms;
      if (
        typeof tag !== "string" ||
        !tag.trim() ||
        typeof engVersion !== "string" ||
        !engVersion.trim() ||
        (platforms !== undefined &&
          (!Array.isArray(platforms) ||
            platforms.some((p) => typeof p !== "string")))
      ) {
        throw new KitManifestError(
          "invalid_manifest",
          `manifest engine "${engName}" is incomplete`,
        );
      }
      engines[engName] = {
        tag,
        version: engVersion,
        platforms: Array.isArray(platforms) ? (platforms as string[]) : [],
      };
    }
  }

  let releaseNotes: Record<string, string[]> | undefined;
  if (raw.releaseNotes !== undefined) {
    if (!isPlainRecord(raw.releaseNotes)) {
      throw new KitManifestError(
        "invalid_manifest",
        "manifest releaseNotes must be an object",
      );
    }
    releaseNotes = {};
    for (const [locale, notes] of Object.entries(raw.releaseNotes)) {
      if (
        !Array.isArray(notes) ||
        notes.some((entry) => typeof entry !== "string")
      ) {
        throw new KitManifestError(
          "invalid_manifest",
          `manifest releaseNotes "${locale}" must be a string array`,
        );
      }
      releaseNotes[locale] = [...notes];
    }
  }

  const runtimeVersions = parseStringMapField(
    raw.runtimeVersions,
    "runtimeVersions",
  );
  const runtimeBaselines = parseStringMapField(
    raw.runtimeBaselines,
    "runtimeBaselines",
  );

  if (!isPlainRecord(raw.kits) || Object.keys(raw.kits).length === 0) {
    throw new KitManifestError(
      "invalid_manifest",
      "manifest kits map must be non-empty",
    );
  }
  const kits: Record<string, KitManifestTarget> = {};
  for (const [target, targetValue] of Object.entries(raw.kits)) {
    if (!TARGET_KEY_PATTERN.test(target)) {
      throw new KitManifestError(
        "invalid_kit",
        `invalid kit target key "${target}"`,
      );
    }
    kits[target] = parseKitTargetEntry(
      target,
      targetValue,
      compatibility.archiveLayout,
    );
  }

  return {
    schema: 2,
    keyId: raw.keyId as string,
    channel,
    sequence,
    publishedAt: raw.publishedAt,
    version,
    npmVersion,
    sourceCommit,
    compatibility,
    ...(capabilities ? { capabilities } : {}),
    rollout: { percent, salt },
    ...(engines ? { engines } : {}),
    ...(releaseNotes ? { releaseNotes } : {}),
    runtimeVersions,
    runtimeBaselines,
    kits,
  };
}

function parseStringMapField(
  raw: unknown,
  fieldName: string,
): Record<string, string> {
  if (raw === undefined) return {};
  if (!isPlainRecord(raw)) {
    throw new KitManifestError(
      "invalid_manifest",
      `manifest ${fieldName} must be an object`,
    );
  }
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(raw)) {
    if (typeof value !== "string") {
      throw new KitManifestError(
        "invalid_manifest",
        `manifest ${fieldName}.${key} must be a string`,
      );
    }
    out[key] = value;
  }
  return out;
}

function parseCompatibilityObject(
  raw: Record<string, unknown>,
): KitManifestCompatibility {
  const cliContract =
    typeof raw.cliContract === "string" ? raw.cliContract : "";
  const archiveLayout =
    typeof raw.archiveLayout === "string" ? raw.archiveLayout : "";
  const minLingerVersion =
    typeof raw.minLingerVersion === "string" ? raw.minLingerVersion : "";
  let maxLingerVersion: string | null = null;
  if (raw.maxLingerVersion !== undefined && raw.maxLingerVersion !== null) {
    if (typeof raw.maxLingerVersion !== "string") {
      throw new KitManifestError(
        "invalid_manifest",
        "compatibility.maxLingerVersion must be a string or null",
      );
    }
    maxLingerVersion = raw.maxLingerVersion;
  }
  const minDaemonVersion =
    typeof raw.minDaemonVersion === "string" ? raw.minDaemonVersion : "";
  const kitPythonMinor =
    typeof raw.kitPythonMinor === "string" ? raw.kitPythonMinor : "";
  if (
    typeof raw.maxCatalogModels !== "number" ||
    !Number.isSafeInteger(raw.maxCatalogModels)
  ) {
    throw new KitManifestError(
      "invalid_manifest",
      "compatibility.maxCatalogModels must be an integer",
    );
  }
  const diskSchemas = parseStringMapField(
    raw.diskSchemas,
    "compatibility.diskSchemas",
  );
  const httpContracts: Record<string, number> = {};
  if (raw.httpContracts !== undefined) {
    if (!isPlainRecord(raw.httpContracts)) {
      throw new KitManifestError(
        "invalid_manifest",
        "compatibility.httpContracts must be an object",
      );
    }
    for (const [key, val] of Object.entries(raw.httpContracts)) {
      if (typeof val !== "number" || !Number.isSafeInteger(val)) {
        throw new KitManifestError(
          "invalid_manifest",
          `compatibility.httpContracts.${key} must be an integer`,
        );
      }
      httpContracts[key] = val;
    }
  }
  return {
    cliContract,
    archiveLayout,
    minLingerVersion,
    maxLingerVersion,
    minDaemonVersion,
    kitPythonMinor,
    maxCatalogModels: raw.maxCatalogModels,
    diskSchemas,
    httpContracts,
  };
}

export function isSupportedCliContractMajor(major: number): boolean {
  return (
    major === SUPPORTED_CLI_CONTRACT_MAJOR ||
    major === SUPPORTED_CLI_CONTRACT_MAJOR_V4
  );
}

export function isSupportedArchiveLayout(layout: string): boolean {
  return (
    layout === SUPPORTED_ARCHIVE_LAYOUT ||
    layout === SUPPORTED_ARCHIVE_LAYOUT_V2
  );
}

function parseKitPythonRuntimeEntry(
  target: string,
  raw: unknown,
): KitManifestPythonRuntime {
  if (!isPlainRecord(raw)) {
    throw new KitManifestError(
      "invalid_kit",
      "kit pythonRuntime must be an object",
    );
  }
  const expectedPkg = `@simplexai/localmodels-python-${target}`;
  if (typeof raw.package !== "string" || raw.package !== expectedPkg) {
    const gotPkg = typeof raw.package === "string" ? raw.package : "";
    throw new KitManifestError(
      "invalid_kit",
      `kit pythonRuntime package "${gotPkg}" does not match "${expectedPkg}"`,
    );
  }
  if (typeof raw.version !== "string" || !isValidSemver(raw.version)) {
    throw new KitManifestError(
      "invalid_kit",
      "kit pythonRuntime.version must be valid semver",
    );
  }
  if (typeof raw.url !== "string") {
    throw new KitManifestError(
      "invalid_kit",
      "kit pythonRuntime.url must be a string",
    );
  }
  validatePublicHttpsUrl(raw.url, "kit pythonRuntime url");

  let mirrors: string[] | undefined;
  if (raw.mirrors !== undefined) {
    if (!Array.isArray(raw.mirrors) || raw.mirrors.length > MAX_KIT_MIRRORS) {
      throw new KitManifestError(
        "invalid_kit",
        `kit pythonRuntime mirrors must be an array of at most ${MAX_KIT_MIRRORS} URLs`,
      );
    }
    mirrors = [];
    for (const mirror of raw.mirrors) {
      if (typeof mirror !== "string") {
        throw new KitManifestError(
          "invalid_kit",
          "kit pythonRuntime mirror url must be a string",
        );
      }
      validatePublicHttpsUrl(mirror, "kit pythonRuntime mirror url");
      mirrors.push(mirror);
    }
  }
  if (typeof raw.sha256 !== "string" || !HEX64_PATTERN.test(raw.sha256)) {
    throw new KitManifestError(
      "invalid_kit",
      "kit pythonRuntime.sha256 must be 64 lowercase hex characters",
    );
  }
  if (
    typeof raw.manifestSha256 !== "string" ||
    !HEX64_PATTERN.test(raw.manifestSha256)
  ) {
    throw new KitManifestError(
      "invalid_kit",
      "kit pythonRuntime.manifestSha256 must be 64 lowercase hex characters",
    );
  }
  if (
    typeof raw.bytes !== "number" ||
    !Number.isSafeInteger(raw.bytes) ||
    raw.bytes <= 0 ||
    raw.bytes > MAX_KIT_ARCHIVE_BYTES
  ) {
    throw new KitManifestError(
      "invalid_kit",
      "kit pythonRuntime.bytes must be positive and within bounds",
    );
  }
  if (typeof raw.python !== "string" || !safeRelativeKitPath(raw.python)) {
    throw new KitManifestError(
      "invalid_kit",
      "kit pythonRuntime.python path is invalid",
    );
  }
  return {
    package: raw.package,
    version: raw.version,
    url: raw.url,
    ...(mirrors && mirrors.length > 0 ? { mirrors } : {}),
    sha256: raw.sha256,
    bytes: raw.bytes,
    manifestSha256: raw.manifestSha256,
    python: raw.python,
  };
}

function parseKitTargetEntry(
  target: string,
  raw: unknown,
  archiveLayout?: string,
): KitManifestTarget {
  if (!isPlainRecord(raw)) {
    throw new KitManifestError("invalid_kit", "kit entry must be an object");
  }
  if (typeof raw.url !== "string") {
    throw new KitManifestError("invalid_kit", "kit url must be a string");
  }
  validatePublicHttpsUrl(raw.url, "kit url");

  let mirrors: string[] | undefined;
  if (raw.mirrors !== undefined) {
    if (!Array.isArray(raw.mirrors) || raw.mirrors.length > MAX_KIT_MIRRORS) {
      throw new KitManifestError(
        "invalid_kit",
        `kit mirrors must be an array of at most ${MAX_KIT_MIRRORS} URLs`,
      );
    }
    mirrors = [];
    for (const mirror of raw.mirrors) {
      if (typeof mirror !== "string") {
        throw new KitManifestError(
          "invalid_kit",
          "kit mirror url must be a string",
        );
      }
      validatePublicHttpsUrl(mirror, "kit mirror url");
      mirrors.push(mirror);
    }
  }
  if (typeof raw.sha256 !== "string" || !HEX64_PATTERN.test(raw.sha256)) {
    throw new KitManifestError(
      "invalid_kit",
      "kit sha256 must be 64 lowercase hex characters",
    );
  }
  if (
    typeof raw.manifestSha256 !== "string" ||
    !HEX64_PATTERN.test(raw.manifestSha256)
  ) {
    throw new KitManifestError(
      "invalid_kit",
      "kit manifestSha256 must be 64 lowercase hex characters",
    );
  }
  if (
    typeof raw.sourceCommit !== "string" ||
    !HEX40_PATTERN.test(raw.sourceCommit)
  ) {
    throw new KitManifestError(
      "invalid_kit",
      "kit sourceCommit must be 40 lowercase hex characters",
    );
  }
  if (
    typeof raw.bytes !== "number" ||
    !Number.isSafeInteger(raw.bytes) ||
    raw.bytes <= 0 ||
    raw.bytes > MAX_KIT_ARCHIVE_BYTES
  ) {
    throw new KitManifestError(
      "invalid_kit",
      "kit bytes must be positive and within bounds",
    );
  }
  let pythonRuntime: KitManifestPythonRuntime | undefined;
  if (archiveLayout === SUPPORTED_ARCHIVE_LAYOUT_V2) {
    if (raw.pythonRuntime === undefined) {
      throw new KitManifestError(
        "invalid_kit",
        `archiveLayout "${SUPPORTED_ARCHIVE_LAYOUT_V2}" requires pythonRuntime for target "${target}"`,
      );
    }
    pythonRuntime = parseKitPythonRuntimeEntry(target, raw.pythonRuntime);
  } else if (archiveLayout === SUPPORTED_ARCHIVE_LAYOUT) {
    if (raw.pythonRuntime !== undefined) {
      throw new KitManifestError(
        "invalid_kit",
        `kit pythonRuntime is not allowed for archiveLayout "${archiveLayout}"`,
      );
    }
  } else if (raw.pythonRuntime !== undefined) {
    pythonRuntime = parseKitPythonRuntimeEntry(target, raw.pythonRuntime);
  }
  return {
    url: raw.url,
    ...(mirrors && mirrors.length > 0 ? { mirrors } : {}),
    sha256: raw.sha256,
    bytes: raw.bytes,
    sourceCommit: raw.sourceCommit,
    manifestSha256: raw.manifestSha256,
    ...(pythonRuntime ? { pythonRuntime } : {}),
  };
}

function validatePublicHttpsUrl(raw: string, label: string): void {
  if (!raw || raw.trim() !== raw) {
    throw new KitManifestError(
      "invalid_kit",
      `${label}: URL must not be empty or contain surrounding whitespace`,
    );
  }
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new KitManifestError("invalid_kit", `${label}: malformed URL`);
  }
  if (parsed.protocol !== "https:") {
    throw new KitManifestError(
      "invalid_kit",
      `${label}: scheme "${parsed.protocol}" is not https`,
    );
  }
  const schemeSep = raw.indexOf("://");
  const afterScheme = schemeSep === -1 ? raw : raw.slice(schemeSep + 3);
  const slashIdx = afterScheme.indexOf("/");
  const authority =
    slashIdx === -1 ? afterScheme : afterScheme.slice(0, slashIdx);
  if (parsed.username || parsed.password || authority.includes("@")) {
    throw new KitManifestError(
      "invalid_kit",
      `${label}: embedded credentials are forbidden`,
    );
  }
  if (parsed.search || parsed.hash || raw.includes("?") || raw.includes("#")) {
    throw new KitManifestError(
      "invalid_kit",
      `${label}: query strings and fragments are forbidden`,
    );
  }
  let host = parsed.hostname.trim().toLowerCase().replace(/\.+$/, "");
  if (host.startsWith("[") && host.endsWith("]")) {
    host = host.slice(1, -1);
  }
  if (!host) {
    throw new KitManifestError("invalid_kit", `${label}: missing hostname`);
  }
  if (host.includes("%")) {
    throw new KitManifestError(
      "invalid_kit",
      `${label}: non-public IP host "${host}"`,
    );
  }
  const ipKind = isIP(host);
  if (ipKind === 4) {
    if (!isPublicIpv4(host)) {
      throw new KitManifestError(
        "invalid_kit",
        `${label}: non-public IP host "${host}"`,
      );
    }
    return;
  }
  if (ipKind === 6) {
    if (!isPublicIpv6(host)) {
      throw new KitManifestError(
        "invalid_kit",
        `${label}: non-public IP host "${host}"`,
      );
    }
    return;
  }
  if (INTERNAL_KIT_HOSTS.has(host) || !host.includes(".")) {
    throw new KitManifestError(
      "invalid_kit",
      `${label}: non-public host "${host}"`,
    );
  }
  for (const suffix of INTERNAL_KIT_HOST_SUFFIXES) {
    if (host.endsWith(suffix)) {
      throw new KitManifestError(
        "invalid_kit",
        `${label}: non-public host "${host}"`,
      );
    }
  }
}

function isPublicIpv4(host: string): boolean {
  const parts = host.split(".").map((part) => Number(part));
  if (
    parts.length !== 4 ||
    parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)
  ) {
    return false;
  }
  const [a, b, c] = parts as [number, number, number, number];
  if (a === 0) return false; // 0.0.0.0/8
  if (a === 10) return false; // 10.0.0.0/8
  if (a === 100 && b >= 64 && b <= 127) return false; // 100.64.0.0/10
  if (a === 127) return false; // 127.0.0.0/8
  if (a === 169 && b === 254) return false; // 169.254.0.0/16
  if (a === 172 && b >= 16 && b <= 31) return false; // 172.16.0.0/12
  if (a === 192 && b === 0 && c === 0) return false; // 192.0.0.0/24
  if (a === 192 && b === 0 && c === 2) return false; // 192.0.2.0/24
  if (a === 192 && b === 168) return false; // 192.168.0.0/16
  if (a === 198 && (b === 18 || b === 19)) return false; // 198.18.0.0/15
  if (a === 198 && b === 51 && c === 100) return false; // 198.51.100.0/24
  if (a === 203 && b === 0 && c === 113) return false; // 203.0.113.0/24
  if (a >= 224) return false; // 224.0.0.0/4 multicast + 240.0.0.0/4 reserved
  return true;
}

function parseIpv6Groups(host: string): number[] | undefined {
  let normalized = host.toLowerCase();
  const lastColon = normalized.lastIndexOf(":");
  if (lastColon !== -1 && normalized.includes(".")) {
    const v4Part = normalized.slice(lastColon + 1);
    if (isIP(v4Part) !== 4) return undefined;
    const octets = v4Part.split(".").map((n) => Number(n));
    const hi = ((octets[0]! << 8) | octets[1]!).toString(16);
    const lo = ((octets[2]! << 8) | octets[3]!).toString(16);
    normalized = `${normalized.slice(0, lastColon + 1)}${hi}:${lo}`;
  }
  const halves = normalized.split("::");
  if (halves.length > 2) return undefined;
  const left = halves[0] ? halves[0].split(":") : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(":") : [];
  const missing = 8 - (left.length + right.length);
  if (halves.length === 1 && missing !== 0) return undefined;
  if (halves.length === 2 && missing < 1) return undefined;
  const parts =
    halves.length === 2
      ? [...left, ...Array<string>(missing).fill("0"), ...right]
      : left;
  if (parts.length !== 8) return undefined;
  const groups: number[] = [];
  for (const part of parts) {
    if (!/^[0-9a-f]{1,4}$/.test(part)) return undefined;
    groups.push(Number.parseInt(part, 16));
  }
  return groups;
}

function isPublicIpv6(host: string): boolean {
  const g = parseIpv6Groups(host);
  if (!g) return false;
  // IPv4-mapped ::ffff:0:0/96
  if (
    g[0] === 0 &&
    g[1] === 0 &&
    g[2] === 0 &&
    g[3] === 0 &&
    g[4] === 0 &&
    g[5] === 0xffff
  ) {
    const v4 = `${g[6]! >> 8}.${g[6]! & 0xff}.${g[7]! >> 8}.${g[7]! & 0xff}`;
    return isPublicIpv4(v4);
  }
  // NAT64 well-known prefix 64:ff9b::/96
  if (
    g[0] === 0x0064 &&
    g[1] === 0xff9b &&
    g[2] === 0 &&
    g[3] === 0 &&
    g[4] === 0 &&
    g[5] === 0
  ) {
    const v4 = `${g[6]! >> 8}.${g[6]! & 0xff}.${g[7]! >> 8}.${g[7]! & 0xff}`;
    return isPublicIpv4(v4);
  }
  // Unspecified :: or loopback ::1
  const allZeroPrefix =
    g[0] === 0 &&
    g[1] === 0 &&
    g[2] === 0 &&
    g[3] === 0 &&
    g[4] === 0 &&
    g[5] === 0 &&
    g[6] === 0;
  if (allZeroPrefix && (g[7] === 0 || g[7] === 1)) return false;
  // Multicast ff00::/8
  if ((g[0]! & 0xff00) === 0xff00) return false;
  // Unique local fc00::/7
  if ((g[0]! & 0xfe00) === 0xfc00) return false;
  // Link-local fe80::/10 and site-local fec0::/10
  if ((g[0]! & 0xffc0) === 0xfe80 || (g[0]! & 0xffc0) === 0xfec0) return false;
  // Documentation 2001:db8::/32
  if (g[0] === 0x2001 && g[1] === 0x0db8) return false;
  // Global unicast 2000::/3
  return (g[0]! & 0xe000) === 0x2000;
}

export function validateLocalmodelsManifestCompatibility(
  manifest: KitManifestV2,
  options: VerifyLocalmodelsManifestOptions = {},
): KitManifestTarget {
  const compat = manifest.compatibility;
  const cliMatch = MAJOR_MINOR_PATTERN.exec(compat.cliContract.trim());
  const cliMajor = cliMatch ? Number.parseInt(cliMatch[1]!, 10) : Number.NaN;
  if (!cliMatch || !isSupportedCliContractMajor(cliMajor)) {
    throw new KitManifestError(
      "incompatible_cli_contract",
      `cliContract "${compat.cliContract}" is not supported (requires major ${SUPPORTED_CLI_CONTRACT_MAJOR} or ${SUPPORTED_CLI_CONTRACT_MAJOR_V4})`,
    );
  }
  if (!isSupportedArchiveLayout(compat.archiveLayout)) {
    throw new KitManifestError(
      "incompatible_archive_layout",
      `archiveLayout "${compat.archiveLayout}" is not supported`,
    );
  }
  if (!MAJOR_MINOR_PATTERN.test(compat.kitPythonMinor)) {
    throw new KitManifestError(
      "invalid_manifest",
      `kitPythonMinor "${compat.kitPythonMinor}" is invalid`,
    );
  }
  if (!isValidSemver(compat.minLingerVersion)) {
    throw new KitManifestError(
      "incompatible_linger_version",
      "minLingerVersion must be valid semver",
    );
  }
  if (compat.maxLingerVersion !== null) {
    if (!isValidSemver(compat.maxLingerVersion)) {
      throw new KitManifestError(
        "incompatible_linger_version",
        "maxLingerVersion must be valid semver",
      );
    }
    if (compareSemver(compat.maxLingerVersion, compat.minLingerVersion) < 0) {
      throw new KitManifestError(
        "incompatible_linger_version",
        "maxLingerVersion must be >= minLingerVersion",
      );
    }
  }
  const lingerVersion = options.lingerVersion?.trim() ?? "";
  if (!lingerVersion) {
    if (!options.allowMissingLingerVersion) {
      throw new KitManifestError(
        "incompatible_linger_version",
        "current Linger version is missing",
      );
    }
  } else {
    if (!isValidSemver(lingerVersion)) {
      throw new KitManifestError(
        "incompatible_linger_version",
        `current Linger version "${lingerVersion}" is not valid semver`,
      );
    }
    if (compareSemver(lingerVersion, compat.minLingerVersion) < 0) {
      throw new KitManifestError(
        "incompatible_linger_version",
        `Linger ${lingerVersion} is below minLingerVersion ${compat.minLingerVersion}`,
      );
    }
    if (
      compat.maxLingerVersion !== null &&
      compareSemver(lingerVersion, compat.maxLingerVersion) > 0
    ) {
      throw new KitManifestError(
        "incompatible_linger_version",
        `Linger ${lingerVersion} exceeds maxLingerVersion ${compat.maxLingerVersion}`,
      );
    }
  }

  if (!isValidSemver(compat.minDaemonVersion)) {
    throw new KitManifestError(
      "incompatible_daemon_version",
      "minDaemonVersion must be valid semver",
    );
  }
  const daemonVersion = options.daemonVersion?.trim() ?? "";
  if (!daemonVersion && !options.allowMissingDaemonVersion) {
    throw new KitManifestError(
      "incompatible_daemon_version",
      "current Daemon version is missing",
    );
  }
  if (daemonVersion && !isValidSemver(daemonVersion)) {
    throw new KitManifestError(
      "incompatible_daemon_version",
      `current Daemon version "${daemonVersion}" is not valid semver`,
    );
  }
  if (
    daemonVersion &&
    compareSemver(daemonVersion, compat.minDaemonVersion) < 0
  ) {
    throw new KitManifestError(
      "incompatible_daemon_version",
      `Daemon ${daemonVersion} is below minDaemonVersion ${compat.minDaemonVersion}`,
    );
  }

  const capLimit =
    options.maxCatalogModelsCap && options.maxCatalogModelsCap > 0
      ? options.maxCatalogModelsCap
      : DEFAULT_MAX_CATALOG_MODELS;
  if (compat.maxCatalogModels < 1 || compat.maxCatalogModels > capLimit) {
    throw new KitManifestError(
      "incompatible_catalog_limit",
      `maxCatalogModels ${compat.maxCatalogModels} outside supported range [1, ${capLimit}]`,
    );
  }

  for (const [key, want] of Object.entries(REQUIRED_DISK_SCHEMAS)) {
    const got = compat.diskSchemas[key];
    if (got !== want) {
      throw new KitManifestError(
        "incompatible_disk_schema",
        `diskSchemas.${key} "${got ?? ""}" does not match "${want}"`,
      );
    }
  }

  for (const [key, want] of Object.entries(REQUIRED_HTTP_CONTRACTS)) {
    const got = compat.httpContracts[key];
    if (got !== want) {
      throw new KitManifestError(
        "incompatible_http_contract",
        `httpContracts.${key} ${String(got)} does not match ${want}`,
      );
    }
  }

  const minBaselines =
    options.minimumRuntimeBaselines ?? MINIMUM_RUNTIME_BASELINES;
  for (const [rt, minVer] of Object.entries(minBaselines)) {
    const baseline = manifest.runtimeBaselines[rt];
    if (!baseline || !isValidSemver(baseline)) {
      throw new KitManifestError(
        "incompatible_runtime_baseline",
        `runtimeBaselines.${rt} is missing or invalid`,
      );
    }
    if (compareSemver(baseline, minVer) < 0) {
      throw new KitManifestError(
        "incompatible_runtime_baseline",
        `runtimeBaselines.${rt} ${baseline} is below minimum ${minVer}`,
      );
    }
    const rtVersion = manifest.runtimeVersions[rt];
    if (!rtVersion || !isValidSemver(rtVersion)) {
      throw new KitManifestError(
        "incompatible_runtime_baseline",
        `runtimeVersions.${rt} is missing or invalid`,
      );
    }
    if (compareSemver(rtVersion, minVer) < 0) {
      throw new KitManifestError(
        "incompatible_runtime_baseline",
        `runtimeVersions.${rt} ${rtVersion} is below minimum ${minVer}`,
      );
    }
  }

  const target = options.target?.trim() || currentKitTarget();
  const kit = Object.prototype.hasOwnProperty.call(manifest.kits, target)
    ? manifest.kits[target]
    : undefined;
  if (!kit) {
    throw new KitManifestError(
      "unsupported_target",
      `manifest has no kit for target "${target}"`,
    );
  }
  parseKitTargetEntry(target, kit, compat.archiveLayout);
  if (
    compat.archiveLayout === SUPPORTED_ARCHIVE_LAYOUT_V2 &&
    !kit.pythonRuntime
  ) {
    throw new KitManifestError(
      "invalid_kit",
      `archiveLayout "${SUPPORTED_ARCHIVE_LAYOUT_V2}" requires pythonRuntime for target "${target}"`,
    );
  }
  return kit;
}

export function verifyAndValidateLocalmodelsManifest(
  rawInput: Uint8Array | string,
  signature: string,
  options: VerifyLocalmodelsManifestOptions = {},
): { manifest: KitManifestV2; kit: KitManifestTarget } {
  const manifest = verifyLocalmodelsManifestV2(rawInput, signature, options);
  const kit = validateLocalmodelsManifestCompatibility(manifest, options);
  return { manifest, kit };
}

export function toNpmSemver(raw: string): string | undefined {
  let trimmed = raw.trim();
  if (!trimmed) return undefined;
  const devMatch = PEP440_DEV_PATTERN.exec(trimmed);
  if (devMatch) {
    trimmed = `${devMatch[1]}-dev.${devMatch[2]}`;
  } else {
    const preMatch = PEP440_PRE_PATTERN.exec(trimmed);
    if (preMatch) {
      trimmed = `${preMatch[1]}-${preMatch[2]}.${preMatch[3]}`;
    }
  }
  return isValidSemver(trimmed) ? trimmed : undefined;
}

export function isValidSemver(raw: string): boolean {
  return SEMVER_PATTERN.test(raw.trim());
}

export function isPrereleaseVersion(raw: string): boolean {
  const mapped = toNpmSemver(raw);
  return mapped !== undefined && mapped.includes("-");
}

interface ParsedSemver {
  core: [bigint, bigint, bigint];
  pre: string[];
}

function parseSemver(raw: string): ParsedSemver {
  const match = SEMVER_PATTERN.exec(raw.trim());
  if (!match) {
    throw new Error(`Invalid semver "${raw}"`);
  }
  return {
    core: [BigInt(match[1]!), BigInt(match[2]!), BigInt(match[3]!)],
    pre: match[4] ? match[4].split(".") : [],
  };
}

function compareSemverPrerelease(
  a: readonly string[],
  b: readonly string[],
): -1 | 0 | 1 {
  const limit = Math.min(a.length, b.length);
  for (let i = 0; i < limit; i++) {
    const x = a[i]!;
    const y = b[i]!;
    if (x === y) continue;
    const xNumeric = /^\d+$/.test(x);
    const yNumeric = /^\d+$/.test(y);
    if (xNumeric && yNumeric) {
      const nx = BigInt(x);
      const ny = BigInt(y);
      if (nx < ny) return -1;
      if (nx > ny) return 1;
      continue;
    }
    if (xNumeric) return -1;
    if (yNumeric) return 1;
    return x < y ? -1 : 1;
  }
  if (a.length < b.length) return -1;
  if (a.length > b.length) return 1;
  return 0;
}

export function compareSemver(a: string, b: string): -1 | 0 | 1 {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  for (let i = 0; i < 3; i++) {
    if (pa.core[i]! < pb.core[i]!) return -1;
    if (pa.core[i]! > pb.core[i]!) return 1;
  }
  if (pa.pre.length === 0 && pb.pre.length === 0) return 0;
  if (pa.pre.length === 0) return 1;
  if (pb.pre.length === 0) return -1;
  return compareSemverPrerelease(pa.pre, pb.pre);
}

function canonicalKitNpmSemver(npmVersion: string): string {
  const dash = npmVersion.indexOf("-");
  if (dash < 0) return npmVersion;
  const core = npmVersion.slice(0, dash);
  const pre = npmVersion.slice(dash + 1);
  if (pre.startsWith("alpha.")) {
    return `${core}-a.${pre.slice("alpha.".length)}`;
  }
  if (pre.startsWith("beta.")) {
    return `${core}-b.${pre.slice("beta.".length)}`;
  }
  return npmVersion;
}

function pep440PrereleaseTagRank(tag: string): number | undefined {
  switch (tag.toLowerCase()) {
    case "dev":
      return 0;
    case "a":
    case "alpha":
      return 1;
    case "b":
    case "beta":
      return 2;
    case "rc":
      return 3;
    default:
      return undefined;
  }
}

export function compareKitVersion(a: string, b: string): -1 | 0 | 1 {
  const na = toNpmSemver(a);
  if (!na) throw new Error(`Invalid kit version "${a}"`);
  const nb = toNpmSemver(b);
  if (!nb) throw new Error(`Invalid kit version "${b}"`);
  const pa = parseSemver(na);
  const pb = parseSemver(nb);
  for (let i = 0; i < 3; i++) {
    if (pa.core[i]! < pb.core[i]!) return -1;
    if (pa.core[i]! > pb.core[i]!) return 1;
  }
  if (pa.pre.length === 0 && pb.pre.length === 0) return 0;
  if (pa.pre.length === 0) return 1;
  if (pb.pre.length === 0) return -1;
  const rankA = pep440PrereleaseTagRank(pa.pre[0]!);
  const rankB = pep440PrereleaseTagRank(pb.pre[0]!);
  if (rankA !== undefined && rankB !== undefined) {
    if (rankA !== rankB) {
      return rankA < rankB ? -1 : 1;
    }
    return compareSemverPrerelease(pa.pre.slice(1), pb.pre.slice(1));
  }
  return compareSemverPrerelease(pa.pre, pb.pre);
}

export function allowedChannelsForBaseline(
  baselineVersion: string | undefined,
): KitChannel[] {
  const trimmed = baselineVersion?.trim() ?? "";
  if (!trimmed || isPrereleaseVersion(trimmed)) {
    return ["next", "stable"];
  }
  return ["stable"];
}

export function isChannelAllowedForBaseline(
  channel: string,
  candidateVersion: string,
  baselineVersion: string | undefined,
): boolean {
  if (channel !== "next" && channel !== "stable") return false;
  if (!toNpmSemver(candidateVersion)) return false;
  const trimmedBase = baselineVersion?.trim() ?? "";
  if (!trimmedBase) return true;
  if (!toNpmSemver(trimmedBase)) return false;
  if (!isPrereleaseVersion(trimmedBase)) {
    return channel === "stable" && !isPrereleaseVersion(candidateVersion);
  }
  return true;
}

export function rolloutBucketFor(computerId: string, salt: string): number {
  const digest = createHash("sha256")
    .update(`${computerId}:${salt}`, "utf8")
    .digest();
  return digest.readUInt32BE(0) % 100;
}

export function isInRollout(
  computerId: string,
  rollout: KitManifestRollout,
): boolean {
  if (rollout.percent <= 0) return false;
  if (rollout.percent >= 100) return true;
  if (!computerId.trim() || !rollout.salt.trim()) return false;
  return rolloutBucketFor(computerId, rollout.salt) < rollout.percent;
}

export function localmodelsToolsRoot(home: string): string {
  return path.join(path.resolve(home), "tools", "localmodels");
}

export function activeKitFilePath(toolsRoot: string): string {
  return path.join(path.resolve(toolsRoot), ACTIVE_KIT_FILE_NAME);
}

export function bundledKitFilePath(toolsRoot: string): string {
  return path.join(path.resolve(toolsRoot), BUNDLED_KIT_FILE_NAME);
}

function hasDotDotSegment(raw: string): boolean {
  return raw
    .replaceAll("\\", "/")
    .split("/")
    .some((segment) => segment === "..");
}

function samePathString(left: string, right: string): boolean {
  const cleanLeft = path.resolve(left);
  const cleanRight = path.resolve(right);
  return process.platform === "win32"
    ? cleanLeft.toLowerCase() === cleanRight.toLowerCase()
    : cleanLeft === cleanRight;
}

async function samePathOrResolvedParent(
  left: string,
  right: string,
): Promise<boolean> {
  if (samePathString(left, right)) return true;
  if (path.basename(left) !== path.basename(right)) return false;
  try {
    const [leftParent, rightParent] = await Promise.all([
      realpath(path.dirname(left)),
      realpath(path.dirname(right)),
    ]);
    return samePathString(leftParent, rightParent);
  } catch {
    return false;
  }
}

function safeRelativeKitPath(relative: string): boolean {
  return (
    Boolean(relative) &&
    !relative.startsWith("/") &&
    !relative.includes("\\") &&
    !relative.includes(":") &&
    !relative
      .split("/")
      .some(
        (segment) =>
          !segment ||
          segment === "." ||
          segment === ".." ||
          [...segment].some((c) => c.charCodeAt(0) < 32) ||
          /[. ]$/.test(segment) ||
          isWindowsReservedName(segment),
      )
  );
}

async function verifyRelativeKitEntry(
  kitDir: string,
  relative: string,
  expectDir: boolean,
): Promise<string> {
  if (!safeRelativeKitPath(relative)) {
    throw new Error("Unsafe relative path in active kit tool.json");
  }
  const parts = relative.split("/");
  let current = kitDir;
  for (let i = 0; i < parts.length; i++) {
    current = path.join(current, parts[i]!);
    const info = await lstat(current);
    if (info.isSymbolicLink()) {
      throw new Error("Symlinked entry in active kit is forbidden");
    }
    const isLast = i === parts.length - 1;
    if (!isLast || expectDir) {
      if (!info.isDirectory()) {
        throw new Error("Expected directory in active kit");
      }
    } else if (!info.isFile()) {
      throw new Error("Expected regular file in active kit");
    }
  }
  return current;
}

async function validateActiveKitSnapshot(
  cleanRoot: string,
  snapshot: ActiveKitSnapshot,
): Promise<void> {
  if (
    !snapshot.manifestRaw ||
    Buffer.byteLength(snapshot.manifestRaw, "utf8") > MAX_KIT_MANIFEST_BYTES
  ) {
    throw new Error("active kit manifestRaw is missing or oversized");
  }
  if (!snapshot.signature || !snapshot.signature.trim()) {
    throw new Error("active kit signature is required");
  }
  if (!TARGET_KEY_PATTERN.test(snapshot.target)) {
    throw new Error(`active kit target "${snapshot.target}" is invalid`);
  }
  if (!isValidRfc3339(snapshot.updatedAt)) {
    throw new Error("active kit updatedAt must be RFC3339");
  }
  const rawKitDir = snapshot.kitDir.trim();
  if (!path.isAbsolute(rawKitDir) || hasDotDotSegment(rawKitDir)) {
    throw new Error(
      "active kitDir must be a clean absolute <toolsRoot>/<sha256> path",
    );
  }
  const cleanKitDir = path.resolve(rawKitDir);
  const base = path.basename(cleanKitDir);
  if (!HEX64_PATTERN.test(base)) {
    throw new Error(
      "active kitDir must be an absolute <toolsRoot>/<sha256> path",
    );
  }
  const expectedDir = path.join(cleanRoot, base);
  if (!(await samePathOrResolvedParent(cleanKitDir, expectedDir))) {
    throw new Error("active kitDir escapes tools root");
  }
}

export async function writeActiveKitRecord(
  toolsRoot: string,
  record: ActiveKitRecord,
): Promise<void> {
  const cleanRoot = path.resolve(toolsRoot);
  if (record.schema !== ACTIVE_KIT_RECORD_SCHEMA) {
    throw new Error(
      `Unsupported active kit record schema "${String(record.schema)}"`,
    );
  }
  await privateDirectory(cleanRoot);
  await validateActiveKitSnapshot(cleanRoot, record);
  if (record.previous) {
    await validateActiveKitSnapshot(cleanRoot, record.previous);
  }
  await atomicPrivate(
    activeKitFilePath(cleanRoot),
    `${JSON.stringify(record, null, 2)}\n`,
  );
}

export async function clearActiveKitRecord(toolsRoot: string): Promise<void> {
  if (!toolsRoot.trim()) return;
  await rm(activeKitFilePath(toolsRoot), { force: true });
}

export async function verifySharedRuntimeContainer(
  toolsRoot: string,
  runtimeDir: string,
  sha256: string,
) {
  const cleanRoot = path.resolve(toolsRoot);
  const pythonParent = path.join(cleanRoot, KIT_RUNTIMES_DIR_NAME);
  const parentInfo = await lstat(pythonParent);
  if (
    parentInfo.isSymbolicLink() ||
    !parentInfo.isDirectory() ||
    (process.platform !== "win32" && parentInfo.uid !== process.getuid?.())
  ) {
    throw new Error(
      "Upstream tool kit runtime parent must be an owned directory.",
    );
  }
  const runtimeInfo = await lstat(runtimeDir);
  if (
    runtimeInfo.isSymbolicLink() ||
    !runtimeInfo.isDirectory() ||
    (process.platform !== "win32" && runtimeInfo.uid !== process.getuid?.())
  ) {
    throw new Error(
      "Upstream tool kit shared runtime must be an owned directory.",
    );
  }
  const [resolvedRoot, resolvedRuntime] = await Promise.all([
    realpath(cleanRoot),
    realpath(runtimeDir),
  ]);
  if (
    !samePathString(
      resolvedRuntime,
      path.join(resolvedRoot, KIT_RUNTIMES_DIR_NAME, sha256),
    )
  ) {
    throw new Error(
      "Upstream tool kit shared runtime escapes owned directory.",
    );
  }
  return runtimeInfo;
}

interface ExpectedKitRuntimeMetadata {
  package: string;
  version: string;
  sha256: string;
  bytes: number;
  manifestSha256: string;
  python: string;
}

async function verifyKitDirectory(
  cleanRoot: string,
  kitDir: string,
  expectedTarget: string,
  options: {
    expectedArchiveLayout?: string;
    expectedManifestSha256?: string;
    expectedSourceCommit?: string;
    expectedRuntime?: ExpectedKitRuntimeMetadata;
  } = {},
): Promise<{ python: string; moduleDir: string }> {
  const dirInfo = await lstat(kitDir);
  if (
    dirInfo.isSymbolicLink() ||
    !dirInfo.isDirectory() ||
    (process.platform !== "win32" && dirInfo.uid !== process.getuid?.())
  ) {
    throw new Error("active kit directory must be an owned non-symlink dir");
  }

  const toolJsonPath = await verifyRelativeKitEntry(kitDir, "tool.json", false);
  const toolJsonInfo = await lstat(toolJsonPath);
  if (toolJsonInfo.size > MAX_TOOL_MANIFEST_BYTES) {
    throw new Error("active kit tool.json exceeds maximum size");
  }
  const toolJsonRaw = await readFile(toolJsonPath);
  if (options.expectedManifestSha256) {
    const actualManifestHash = createHash("sha256")
      .update(toolJsonRaw)
      .digest("hex");
    if (actualManifestHash !== options.expectedManifestSha256) {
      throw new Error("active kit tool.json sha256 mismatch");
    }
  }
  const toolManifest = JSON.parse(
    toolJsonRaw.toString("utf8"),
  ) as Partial<KitToolManifest>;
  const isV2 =
    options.expectedArchiveLayout === SUPPORTED_ARCHIVE_LAYOUT_V2 ||
    (options.expectedArchiveLayout === undefined &&
      (options.expectedRuntime !== undefined ||
        toolManifest.schemaVersion === 2));
  let python: string;
  if (isV2) {
    const expectedRuntime = options.expectedRuntime;
    const declaredRuntime = toolManifest.pythonRuntime;
    if (
      (options.expectedArchiveLayout === SUPPORTED_ARCHIVE_LAYOUT_V2 &&
        !expectedRuntime) ||
      toolManifest.schemaVersion !== 2 ||
      toolManifest.archiveLayout !== SUPPORTED_ARCHIVE_LAYOUT_V2 ||
      typeof toolManifest.platform !== "string" ||
      typeof toolManifest.arch !== "string" ||
      `${toolManifest.platform}-${toolManifest.arch}` !== expectedTarget ||
      (options.expectedSourceCommit &&
        toolManifest.sourceCommit !== options.expectedSourceCommit) ||
      !isPlainRecord(toolManifest.assets) ||
      typeof toolManifest.python !== "string" ||
      typeof toolManifest.moduleDir !== "string" ||
      !isPlainRecord(declaredRuntime) ||
      typeof declaredRuntime.package !== "string" ||
      typeof declaredRuntime.version !== "string" ||
      typeof declaredRuntime.sha256 !== "string" ||
      !HEX64_PATTERN.test(declaredRuntime.sha256) ||
      typeof declaredRuntime.bytes !== "number" ||
      typeof declaredRuntime.manifestSha256 !== "string" ||
      !HEX64_PATTERN.test(declaredRuntime.manifestSha256) ||
      typeof declaredRuntime.python !== "string" ||
      toolManifest.python !== declaredRuntime.python ||
      (expectedRuntime &&
        (declaredRuntime.package !== expectedRuntime.package ||
          declaredRuntime.version !== expectedRuntime.version ||
          declaredRuntime.sha256 !== expectedRuntime.sha256 ||
          declaredRuntime.bytes !== expectedRuntime.bytes ||
          declaredRuntime.manifestSha256 !== expectedRuntime.manifestSha256 ||
          declaredRuntime.python !== expectedRuntime.python))
    ) {
      throw new Error("active kit tool.json metadata mismatch");
    }

    const runtimeSha256 = expectedRuntime?.sha256 ?? declaredRuntime.sha256;
    const runtimeManifestSha256 =
      expectedRuntime?.manifestSha256 ?? declaredRuntime.manifestSha256;
    const runtimePython = expectedRuntime?.python ?? declaredRuntime.python;
    const runtimeDir = path.join(
      cleanRoot,
      KIT_RUNTIMES_DIR_NAME,
      runtimeSha256,
    );
    await verifySharedRuntimeContainer(cleanRoot, runtimeDir, runtimeSha256);
    const runtimeJsonPath = await verifyRelativeKitEntry(
      runtimeDir,
      "runtime.json",
      false,
    );
    const runtimeJsonInfo = await lstat(runtimeJsonPath);
    if (runtimeJsonInfo.size > MAX_TOOL_MANIFEST_BYTES) {
      throw new Error("active kit runtime.json exceeds maximum size");
    }
    const runtimeJsonRaw = await readFile(runtimeJsonPath);
    const actualRuntimeHash = createHash("sha256")
      .update(runtimeJsonRaw)
      .digest("hex");
    if (actualRuntimeHash !== runtimeManifestSha256) {
      throw new Error("active kit runtime.json sha256 mismatch");
    }
    const runtimeManifest = JSON.parse(
      runtimeJsonRaw.toString("utf8"),
    ) as Partial<KitRuntimeManifest>;
    if (
      runtimeManifest.schemaVersion !== 1 ||
      runtimeManifest.kind !== "python-runtime" ||
      typeof runtimeManifest.platform !== "string" ||
      typeof runtimeManifest.arch !== "string" ||
      `${runtimeManifest.platform}-${runtimeManifest.arch}` !==
        expectedTarget ||
      !isPlainRecord(runtimeManifest.assets) ||
      typeof runtimeManifest.python !== "string" ||
      runtimeManifest.python !== runtimePython ||
      !runtimeManifest.assets[runtimeManifest.python]
    ) {
      throw new Error("active kit runtime.json metadata mismatch");
    }
    python = await verifyRelativeKitEntry(
      runtimeDir,
      runtimeManifest.python,
      false,
    );
  } else {
    if (
      toolManifest.schemaVersion !== 1 ||
      (toolManifest.archiveLayout !== undefined &&
        toolManifest.archiveLayout !== SUPPORTED_ARCHIVE_LAYOUT) ||
      toolManifest.pythonRuntime !== undefined ||
      typeof toolManifest.platform !== "string" ||
      typeof toolManifest.arch !== "string" ||
      `${toolManifest.platform}-${toolManifest.arch}` !== expectedTarget ||
      (options.expectedSourceCommit &&
        toolManifest.sourceCommit !== options.expectedSourceCommit) ||
      !toolManifest.assets ||
      typeof toolManifest.python !== "string" ||
      !toolManifest.assets[toolManifest.python] ||
      typeof toolManifest.moduleDir !== "string"
    ) {
      throw new Error("active kit tool.json metadata mismatch");
    }
    python = await verifyRelativeKitEntry(kitDir, toolManifest.python, false);
  }

  const moduleDir = await verifyRelativeKitEntry(
    kitDir,
    toolManifest.moduleDir,
    true,
  );
  return { python, moduleDir };
}

export async function readVerifiedActiveKit(
  toolsRoot: string,
  options: VerifyLocalmodelsManifestOptions & {
    platform?: NodeJS.Platform;
    arch?: string;
  } = {},
): Promise<VerifiedActiveKit | undefined> {
  const cleanRoot = path.resolve(toolsRoot);
  const filePath = activeKitFilePath(cleanRoot);
  let fileInfo;
  try {
    fileInfo = await lstat(filePath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === "ENOENT") {
      return undefined;
    }
    throw error;
  }
  if (fileInfo.isSymbolicLink() || !fileInfo.isFile()) {
    throw new Error("active.json must be a regular non-symlink file");
  }
  if (fileInfo.size > MAX_ACTIVE_KIT_FILE_BYTES) {
    throw new Error("active.json exceeds maximum allowed size");
  }
  const raw = await readPrivate(filePath);
  if (raw === undefined) return undefined;

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error("active.json is not valid JSON");
  }
  if (!isPlainRecord(parsed)) {
    throw new Error("active.json must be a JSON object");
  }
  if (parsed.schema !== ACTIVE_KIT_RECORD_SCHEMA) {
    throw new Error(
      `unsupported active.json schema "${String(parsed.schema)}"`,
    );
  }
  if (
    typeof parsed.manifestRaw !== "string" ||
    typeof parsed.signature !== "string" ||
    typeof parsed.target !== "string" ||
    typeof parsed.kitDir !== "string" ||
    !isValidRfc3339(parsed.updatedAt)
  ) {
    throw new Error("active.json is missing required fields");
  }

  const platform = options.platform ?? process.platform;
  const arch = options.arch ?? process.arch;
  const expectedTarget =
    options.target?.trim() || currentKitTarget(platform, arch);
  if (parsed.target !== expectedTarget) {
    throw new KitManifestError(
      "unsupported_target",
      `active.json target "${parsed.target}" does not match "${expectedTarget}"`,
    );
  }

  const { manifest, kit } = verifyAndValidateLocalmodelsManifest(
    parsed.manifestRaw,
    parsed.signature,
    { ...options, target: expectedTarget },
  );

  const rawKitDir = parsed.kitDir.trim();
  if (!path.isAbsolute(rawKitDir) || hasDotDotSegment(rawKitDir)) {
    throw new Error("active.json kitDir must be a clean absolute path");
  }
  const cleanKitDir = path.resolve(rawKitDir);
  const expectedDir = path.join(cleanRoot, kit.sha256);
  if (!(await samePathOrResolvedParent(cleanKitDir, expectedDir))) {
    throw new Error("active.json kitDir does not match <toolsRoot>/<sha256>");
  }

  const { python, moduleDir } = await verifyKitDirectory(
    cleanRoot,
    expectedDir,
    expectedTarget,
    {
      expectedArchiveLayout: manifest.compatibility.archiveLayout,
      expectedManifestSha256: kit.manifestSha256,
      expectedSourceCommit: kit.sourceCommit,
      ...(kit.pythonRuntime ? { expectedRuntime: kit.pythonRuntime } : {}),
    },
  );

  const runtimeBaselines: Partial<Record<ManagedHarnessRuntime, string>> = {};
  for (const rt of MANAGED_HARNESS_RUNTIMES) {
    const value = manifest.runtimeBaselines[rt]?.trim();
    if (value) runtimeBaselines[rt] = value;
  }

  const toolSource: LocalmodelsToolSource = {
    url: kit.url,
    ...(kit.mirrors && kit.mirrors.length > 0
      ? { mirrors: [...kit.mirrors] }
      : {}),
    sha256: kit.sha256,
    bytes: kit.bytes,
    version: manifest.version,
    sourceCommit: kit.sourceCommit,
    manifestSha256: kit.manifestSha256,
    ...(kit.pythonRuntime
      ? {
          pythonRuntime: {
            package: kit.pythonRuntime.package,
            version: kit.pythonRuntime.version,
            url: kit.pythonRuntime.url,
            ...(kit.pythonRuntime.mirrors &&
            kit.pythonRuntime.mirrors.length > 0
              ? { mirrors: [...kit.pythonRuntime.mirrors] }
              : {}),
            sha256: kit.pythonRuntime.sha256,
            bytes: kit.pythonRuntime.bytes,
            manifestSha256: kit.pythonRuntime.manifestSha256,
            python: kit.pythonRuntime.python,
          },
        }
      : {}),
    ...(Object.keys(runtimeBaselines).length > 0 ? { runtimeBaselines } : {}),
  };

  let previous: ActiveKitSnapshot | undefined;
  if (isPlainRecord(parsed.previous)) {
    const prev = parsed.previous;
    if (
      typeof prev.manifestRaw === "string" &&
      typeof prev.signature === "string" &&
      typeof prev.target === "string" &&
      typeof prev.kitDir === "string" &&
      isValidRfc3339(prev.updatedAt)
    ) {
      previous = {
        manifestRaw: prev.manifestRaw,
        signature: prev.signature,
        target: prev.target,
        kitDir: prev.kitDir,
        updatedAt: prev.updatedAt,
      };
    }
  }

  return {
    record: {
      schema: ACTIVE_KIT_RECORD_SCHEMA,
      manifestRaw: parsed.manifestRaw,
      signature: parsed.signature,
      target: parsed.target,
      kitDir: expectedDir,
      updatedAt: parsed.updatedAt,
      ...(previous ? { previous } : {}),
    },
    manifest,
    target: expectedTarget,
    kit,
    kitDir: expectedDir,
    python,
    moduleDir,
    toolSource,
  };
}

export function effectiveLingerAppVersion(
  env: Readonly<Record<string, string | undefined>> = process.env,
): string | undefined {
  const value = env.LINGER_APP_VERSION?.trim();
  return value || undefined;
}

function shouldRetireActiveOnCompatError(
  error: unknown,
  lingerVersion: string,
  daemonVersion: string,
): boolean {
  if (!(error instanceof KitManifestError)) return false;
  if (error.code === "incompatible_linger_version") {
    return Boolean(lingerVersion && isValidSemver(lingerVersion));
  }
  if (error.code === "incompatible_daemon_version") {
    return Boolean(daemonVersion && isValidSemver(daemonVersion));
  }
  return isKitCompatibilityError(error);
}

/**
 * Refreshes an existing `<toolsRoot>/bundled.json` to match `bundled` when the
 * bundled kit directory is already verified on disk. Never creates `bundled.json`
 * from scratch on installs that have never hot-updated, and never mutates when
 * `bundled` is absent or unverified on disk.
 */
export async function refreshBundledKitRecordIfPresent(
  toolsRoot: string,
  bundled: LocalmodelsToolSource | undefined,
  options: {
    target?: string;
    platform?: NodeJS.Platform;
    arch?: string;
    excludeKitDir?: string;
  } = {},
): Promise<boolean> {
  if (!bundled || !HEX64_PATTERN.test(bundled.sha256)) return false;
  const cleanRoot = path.resolve(toolsRoot);
  const bundledFile = bundledKitFilePath(cleanRoot);
  let fileInfo;
  try {
    fileInfo = await lstat(bundledFile);
  } catch {
    return false;
  }
  if (fileInfo.isSymbolicLink() || !fileInfo.isFile()) return false;

  const expectedDir = path.join(cleanRoot, bundled.sha256);
  if (
    options.excludeKitDir &&
    (await samePathOrResolvedParent(expectedDir, options.excludeKitDir))
  ) {
    return false;
  }

  try {
    if (fileInfo.size <= MAX_BUNDLED_KIT_FILE_BYTES) {
      const existingRaw = await readPrivate(bundledFile);
      if (existingRaw) {
        const parsed = JSON.parse(existingRaw) as Partial<BundledKitRecord>;
        if (
          parsed.schema === BUNDLED_KIT_RECORD_SCHEMA &&
          typeof parsed.kitDir === "string" &&
          (await samePathOrResolvedParent(parsed.kitDir, expectedDir))
        ) {
          return false;
        }
      }
    }
  } catch {
    // Existing bundled.json is corrupt or unreadable; overwrite once the new
    // bundled kit directory verifies cleanly on disk.
  }

  try {
    const expectedTarget =
      options.target?.trim() ||
      currentKitTarget(
        options.platform ?? process.platform,
        options.arch ?? process.arch,
      );
    const { python, moduleDir: moduleDirectory } = await verifyKitDirectory(
      cleanRoot,
      expectedDir,
      expectedTarget,
      {
        ...(bundled.manifestSha256
          ? { expectedManifestSha256: bundled.manifestSha256 }
          : {}),
        ...(bundled.sourceCommit
          ? { expectedSourceCommit: bundled.sourceCommit }
          : {}),
        ...(bundled.pythonRuntime
          ? { expectedRuntime: bundled.pythonRuntime }
          : {}),
      },
    );
    const record: BundledKitRecord = {
      schema: BUNDLED_KIT_RECORD_SCHEMA,
      kitDir: expectedDir,
      python,
      moduleDirectory,
      ...(bundled.version?.trim() ? { version: bundled.version.trim() } : {}),
      updatedAt: new Date().toISOString(),
    };
    await atomicPrivate(bundledFile, `${JSON.stringify(record, null, 2)}\n`);
    return true;
  } catch {
    return false;
  }
}

export async function resolveEffectiveToolSource(
  home: string,
  bundled: LocalmodelsToolSource | undefined,
  options: ResolveEffectiveToolSourceOptions = {},
): Promise<EffectiveToolSourceResolution> {
  const toolsRoot = localmodelsToolsRoot(home);
  const lingerVersion =
    options.lingerVersion !== undefined
      ? options.lingerVersion.trim()
      : (effectiveLingerAppVersion() ?? "");
  // TypeScript never observes the running Daemon, so it must not invent a
  // version: minDaemonVersion is enforced by the Daemon itself on activation.
  const daemonVersion = options.daemonVersion?.trim() ?? "";

  let active: VerifiedActiveKit | undefined;
  try {
    active = await readVerifiedActiveKit(toolsRoot, {
      ...options,
      lingerVersion,
      daemonVersion,
      allowMissingDaemonVersion: options.allowMissingDaemonVersion ?? true,
    });
  } catch (error) {
    if (isKitCompatibilityError(error)) {
      let retiredStale = false;
      if (
        options.retireStale &&
        shouldRetireActiveOnCompatError(error, lingerVersion, daemonVersion)
      ) {
        try {
          await clearActiveKitRecord(toolsRoot);
          retiredStale = true;
        } catch {
          retiredStale = false;
        }
      }
      if (retiredStale) {
        await refreshBundledKitRecordIfPresent(toolsRoot, bundled, options);
      }
      return {
        source: bundled,
        origin: "bundled",
        retiredStale,
        reason: "active_incompatible",
        error,
      };
    }
    return {
      source: bundled,
      origin: "bundled",
      retiredStale: false,
      reason: "active_unverified",
      error,
    };
  }

  if (!active) {
    if (options.retireStale) {
      await refreshBundledKitRecordIfPresent(toolsRoot, bundled, options);
    }
    return {
      source: bundled,
      origin: "bundled",
      retiredStale: false,
      reason: "no_active_record",
    };
  }

  const bundledVersion = bundled?.version?.trim() ?? "";
  if (bundledVersion) {
    if (
      !isChannelAllowedForBaseline(
        active.manifest.channel,
        active.manifest.version,
        bundledVersion,
      )
    ) {
      let retiredStale = false;
      if (options.retireStale) {
        try {
          await clearActiveKitRecord(toolsRoot);
          retiredStale = true;
        } catch {
          retiredStale = false;
        }
        await refreshBundledKitRecordIfPresent(toolsRoot, bundled, options);
      }
      return {
        source: bundled,
        origin: "bundled",
        retiredStale,
        reason: "active_channel_disallowed",
      };
    }

    let cmp: -1 | 0 | 1;
    try {
      cmp = compareKitVersion(active.manifest.version, bundledVersion);
    } catch (error) {
      return {
        source: bundled,
        origin: "bundled",
        retiredStale: false,
        reason: "version_compare_failed",
        error,
      };
    }
    if (cmp <= 0) {
      let retiredStale = false;
      if (options.retireStale) {
        try {
          await clearActiveKitRecord(toolsRoot);
          retiredStale = true;
        } catch {
          retiredStale = false;
        }
        await refreshBundledKitRecordIfPresent(toolsRoot, bundled, options);
      }
      return {
        source: bundled,
        origin: "bundled",
        retiredStale,
        reason: "bundled_overtook_active",
      };
    }
  }

  if (options.retireStale) {
    await refreshBundledKitRecordIfPresent(toolsRoot, bundled, {
      ...options,
      excludeKitDir: active.kitDir,
    });
  }

  return {
    source: active.toolSource,
    origin: "active",
    active,
    retiredStale: false,
    reason: "active_newer_than_bundled",
  };
}
