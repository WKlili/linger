import { AsyncLocalStorage } from "node:async_hooks";
import { createHash, randomUUID, type KeyObject } from "node:crypto";
import { existsSync, type Stats } from "node:fs";
import { lstat, readdir, readFile, rm, chmod } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Transform } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import { isWindowsReservedName, sleep } from "@linger/service-kit";
import { isLocalModelId } from "@linger/service-kit/local-model-id";
import { x as extract, type ReadEntry } from "tar";
import {
  downloadInRegion,
  formatRegionDownloadEvent,
  localmodelsRegionValue,
} from "./region.js";
import {
  atomicPrivate,
  INSTANCE_BUSY,
  privateDirectory,
  readPrivate,
  withInstanceLock,
  type Instance,
} from "./instance.js";
import { runProcess, type ProcessOptions } from "./process.js";
import {
  validatePublishedServiceSource,
  type PublishedServiceSource,
} from "./published-source.js";
import { excerptLine, redact } from "./redaction.js";
import type { InstallerEvent, ProgressSubject } from "./events.js";
import { renameRetrying } from "./fs-retry.js";
import { preserveKitBytecode } from "./kit-bytecode.js";
import {
  ensureStableBundledPi,
  resolveBundledPi,
  withBundledPiPath,
  type BundledPi,
} from "./bundled-pi.js";
import { runBounded, sha256File } from "./verified-stamps.js";
import { retireLegacyFoundationsController } from "./model-gateway.js";
import {
  windowsProcesses,
  type WindowsProcess,
} from "./native-process-identity.js";
import {
  resolveEffectiveToolSource,
  verifySharedRuntimeContainer,
} from "./localmodels-active.js";
const TOOL_VERSION_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._+-]{0,63}$/;
const RUNTIME_PACKAGE_PATTERN =
  /^@simplexai\/localmodels-python-[a-z0-9]+-[a-z0-9]+$/;

export type LocalmodelsPythonRuntimeSource = PublishedServiceSource & {
  package: string;
  version: string;
  manifestSha256: string;
  python: string;
};

export type LocalmodelsToolSource = PublishedServiceSource & {
  version?: string;
  sourceCommit: string;
  manifestSha256: string;
  pythonRuntime?: LocalmodelsPythonRuntimeSource;
  runtimeBaselines?: Partial<
    Record<"codex" | "claude" | "pi" | "antigravity", string>
  >;
};
interface ToolManifestPythonRuntime {
  package: string;
  version: string;
  sha256: string;
  bytes: number;
  manifestSha256: string;
  python: string;
}
interface ToolManifest {
  schemaVersion: number;
  archiveLayout?: string;
  platform: string;
  arch: string;
  sourceCommit: string;
  python: string;
  pythonRuntime?: ToolManifestPythonRuntime;
  moduleDir: string;
  assets: Record<string, string>;
}
interface RuntimeManifest {
  schemaVersion: number;
  kind: string;
  platform: string;
  arch: string;
  python: string;
  assets: Record<string, string>;
}
type Options = ProcessOptions & {
  onEvent?: (event: InstallerEvent) => void;
  bundledPi?: BundledPi | null;
  // Names what a `harness apply` download installs (codex, claude or pi),
  // carried on its byte progress.
  progressName?: string;
  // Passed only to legacy `stack down` during upgrade stops so a pre-direct-Pi
  // kit locates its per-home Bifrost directory.
  legacyBifrostDir?: string;
};
export function validatePythonRuntimeSource(
  value: unknown,
): LocalmodelsPythonRuntimeSource {
  const source = validatePublishedServiceSource(value);
  const extra = value as Partial<LocalmodelsPythonRuntimeSource>;
  if (
    typeof extra.package !== "string" ||
    !RUNTIME_PACKAGE_PATTERN.test(extra.package)
  ) {
    throw new Error(
      "Upstream tool Python runtime distribution package is invalid.",
    );
  }
  if (
    typeof extra.version !== "string" ||
    !TOOL_VERSION_PATTERN.test(extra.version)
  ) {
    throw new Error(
      "Upstream tool Python runtime distribution version is invalid.",
    );
  }
  if (!/^[a-f0-9]{64}$/.test(extra.manifestSha256 ?? "")) {
    throw new Error(
      "Upstream tool Python runtime distribution requires a pinned manifest checksum.",
    );
  }
  if (typeof extra.python !== "string" || !safeRelative(extra.python)) {
    throw new Error(
      "Upstream tool Python runtime distribution python path is invalid.",
    );
  }
  return {
    ...source,
    package: extra.package,
    version: extra.version,
    manifestSha256: extra.manifestSha256!,
    python: extra.python,
  };
}

export function validateToolSource(value: unknown): LocalmodelsToolSource {
  const source = validatePublishedServiceSource(value);
  const extra = value as LocalmodelsToolSource;
  let version: string | undefined;
  if (extra.version !== undefined) {
    if (
      typeof extra.version !== "string" ||
      !TOOL_VERSION_PATTERN.test(extra.version)
    ) {
      throw new Error("Upstream tool distribution version is invalid.");
    }
    version = extra.version;
  }
  if (
    !/^[a-f0-9]{40}$/.test(extra.sourceCommit ?? "") ||
    !/^[a-f0-9]{64}$/.test(extra.manifestSha256 ?? "")
  )
    throw new Error(
      "Upstream tool distribution metadata requires a pinned commit and manifest checksum.",
    );
  const pythonRuntime =
    extra.pythonRuntime !== undefined
      ? validatePythonRuntimeSource(extra.pythonRuntime)
      : undefined;
  const rawBaselines = extra.runtimeBaselines;
  let runtimeBaselines:
    | Partial<Record<"codex" | "claude" | "pi" | "antigravity", string>>
    | undefined;
  if (
    rawBaselines &&
    typeof rawBaselines === "object" &&
    !Array.isArray(rawBaselines)
  ) {
    const parsed: Partial<
      Record<"codex" | "claude" | "pi" | "antigravity", string>
    > = {};
    for (const key of ["codex", "claude", "pi", "antigravity"] as const) {
      const candidate = (rawBaselines as Record<string, unknown>)[key];
      if (typeof candidate === "string" && candidate.trim()) {
        parsed[key] = candidate.trim();
      }
    }
    if (Object.keys(parsed).length > 0) runtimeBaselines = parsed;
  }
  return {
    ...source,
    ...(version ? { version } : {}),
    sourceCommit: extra.sourceCommit,
    manifestSha256: extra.manifestSha256,
    ...(pythonRuntime ? { pythonRuntime } : {}),
    ...(runtimeBaselines ? { runtimeBaselines } : {}),
  };
}
function safeRelative(name: string): boolean {
  return (
    !!name &&
    !name.startsWith("/") &&
    !name.includes("\\") &&
    !name.includes(":") &&
    !name
      .split("/")
      .some(
        (p) =>
          p === ".." ||
          p === "." ||
          !p ||
          [...p].some((c) => c.charCodeAt(0) < 32) ||
          /[. ]$/.test(p) ||
          isWindowsReservedName(p),
      )
  );
}
async function verifyDirectory(
  directory: string,
  checkedDirs?: Map<string, Promise<void>>,
) {
  if (!checkedDirs) {
    const s = await lstat(directory);
    if (s.isSymbolicLink())
      throw new Error("Linked upstream tool paths are forbidden.");
    return;
  }
  let pending = checkedDirs.get(directory);
  if (!pending) {
    pending = lstat(directory).then((s) => {
      if (s.isSymbolicLink())
        throw new Error("Linked upstream tool paths are forbidden.");
    });
    checkedDirs.set(directory, pending);
  }
  await pending;
}
async function regular(
  root: string,
  relative: string,
  checkedDirs?: Map<string, Promise<void>>,
) {
  if (!safeRelative(relative)) throw new Error("Unsafe upstream tool path.");
  const parts = relative.split("/");
  let current = root;
  for (let i = 0; i < parts.length - 1; i++) {
    current = path.join(current, parts[i]!);
    await verifyDirectory(current, checkedDirs);
  }
  const file = path.join(current, parts[parts.length - 1]!);
  const info = await lstat(file);
  if (info.isSymbolicLink())
    throw new Error("Linked upstream tool paths are forbidden.");
  if (!info.isFile())
    throw new Error("Upstream tool payload must be a regular file.");
  return { file, info };
}
// Size and modification time of each asset when it last matched its
// checksum. An asset whose stamp still matches is not hashed again: the kit
// has ~4.7k files, and hashing them all made every Windows check of this
// computer take over a minute.
type Stamps = Record<string, [size: number, mtimeMs: number]>;
const stampsFile = (directory: string) => `${directory}.verified.json`;
async function readStamps(
  directory: string,
  manifestSha256: string,
): Promise<Stamps | undefined> {
  try {
    const value = JSON.parse(await readFile(stampsFile(directory), "utf8")) as {
      manifestSha256?: unknown;
      stamps?: Stamps;
    };
    return value.manifestSha256 === manifestSha256 &&
      value.stamps &&
      typeof value.stamps === "object"
      ? value.stamps
      : undefined;
  } catch {
    return undefined;
  }
}
async function writeStamps(
  directory: string,
  manifestSha256: string,
  stamps: Stamps,
) {
  await atomicPrivate(
    stampsFile(directory),
    JSON.stringify({ manifestSha256, stamps }),
  ).catch(() => undefined);
}
/** Marks a stop that could not verify the pinned localmodels kit. */
export const LOCALMODELS_KIT_VERIFICATION_FAILED =
  "LOCALMODELS_KIT_VERIFICATION_FAILED";
// Assets hashed at once.
const CONCURRENCY = 32;
interface StreamedToolFileHash {
  readonly sha256: string;
  readonly bytes: number;
}

async function verifyAssets(
  directory: string,
  assetsMap: Record<string, string>,
  checkedDirs: Map<string, Promise<void>>,
  known: Stamps,
  precomputedHashes: ReadonlyMap<string, StreamedToolFileHash> | undefined,
  writable: string[],
): Promise<{ stamps: Stamps; hashed: number }> {
  const assets = Object.entries(assetsMap);
  const stamps: Stamps = {};
  let hashed = 0;
  // Recovery may move or remove this kit, so wait for all active reads even
  // when one worker has already found a mismatched asset.
  await runBounded(assets, CONCURRENCY, async ([name, expected]) => {
    if (!/^[a-f0-9]{64}$/.test(expected))
      throw new Error("Upstream tool payload checksum mismatch.");
    const { file, info } = await regular(directory, name, checkedDirs);
    if (process.platform === "win32" && info.mode & 0o200) writable.push(file);
    const stamp: [number, number] = [info.size, info.mtimeMs];
    const seen = known[name];
    if (!seen || seen[0] !== stamp[0] || seen[1] !== stamp[1]) {
      const precomputed = precomputedHashes?.get(name);
      if (precomputed && precomputed.bytes === info.size) {
        if (precomputed.sha256 !== expected)
          throw new Error("Upstream tool payload checksum mismatch.");
      } else {
        hashed += 1;
        if ((await sha256File(file)) !== expected)
          throw new Error("Upstream tool payload checksum mismatch.");
      }
    }
    stamps[name] = stamp;
  });
  return { stamps, hashed };
}

async function verifyRuntime(
  directory: string,
  runtime: LocalmodelsPythonRuntimeSource,
  known: Stamps = {},
  precomputedHashes?: ReadonlyMap<string, StreamedToolFileHash>,
) {
  const checkedDirs = new Map<string, Promise<void>>();
  const { file: manifestFile, info: manifestInfo } = await regular(
    directory,
    "runtime.json",
    checkedDirs,
  );
  const body = await readFile(manifestFile);
  if (
    createHash("sha256").update(body).digest("hex") !== runtime.manifestSha256
  )
    throw new Error("Upstream tool runtime manifest checksum mismatch.");
  const m = JSON.parse(body.toString()) as RuntimeManifest;
  if (
    m.schemaVersion !== 1 ||
    m.kind !== "python-runtime" ||
    m.platform !== process.platform ||
    m.arch !== process.arch ||
    !m.assets ||
    typeof m.assets !== "object" ||
    Array.isArray(m.assets) ||
    typeof m.python !== "string" ||
    m.python !== runtime.python ||
    !m.assets[m.python]
  )
    throw new Error(
      "Upstream tool runtime distribution target or identity does not match.",
    );
  const writable: string[] = [];
  if (process.platform === "win32" && manifestInfo.mode & 0o200)
    writable.push(manifestFile);
  const { stamps, hashed } = await verifyAssets(
    directory,
    m.assets,
    checkedDirs,
    known,
    precomputedHashes,
    writable,
  );
  return {
    python: path.join(directory, ...m.python.split("/")),
    pythonRel: m.python,
    stamps,
    hashed,
    writable,
  };
}

async function verify(
  directory: string,
  source: LocalmodelsToolSource,
  known: Stamps = {},
  precomputedHashes?: ReadonlyMap<string, StreamedToolFileHash>,
  resolvedRuntimePython?: string,
) {
  const checkedDirs = new Map<string, Promise<void>>();
  const { file: manifestFile, info: manifestInfo } = await regular(
    directory,
    "tool.json",
    checkedDirs,
  );
  const body = await readFile(manifestFile);
  if (createHash("sha256").update(body).digest("hex") !== source.manifestSha256)
    throw new Error("Upstream tool manifest checksum mismatch.");
  const m = JSON.parse(body.toString()) as ToolManifest;
  let python: string;
  let pythonRel: string | undefined;
  if (source.pythonRuntime) {
    const expected = source.pythonRuntime;
    const declared = m.pythonRuntime;
    if (
      m.schemaVersion !== 2 ||
      m.archiveLayout !== "npm-package-v2" ||
      m.platform !== process.platform ||
      m.arch !== process.arch ||
      m.sourceCommit !== source.sourceCommit ||
      !m.assets ||
      typeof m.assets !== "object" ||
      Array.isArray(m.assets) ||
      typeof m.python !== "string" ||
      m.python !== expected.python ||
      !safeRelative(m.moduleDir) ||
      !declared ||
      declared.package !== expected.package ||
      declared.version !== expected.version ||
      declared.sha256 !== expected.sha256 ||
      declared.bytes !== expected.bytes ||
      declared.manifestSha256 !== expected.manifestSha256 ||
      declared.python !== expected.python
    )
      throw new Error(
        "Upstream tool distribution target or source does not match.",
      );
    if (!resolvedRuntimePython) {
      throw new Error(
        "Upstream tool shared Python runtime must be verified before verifying a v2 kit.",
      );
    }
    python = resolvedRuntimePython;
    pythonRel = undefined;
  } else {
    if (
      m.schemaVersion !== 1 ||
      (m.archiveLayout !== undefined && m.archiveLayout !== "npm-package-v1") ||
      m.pythonRuntime !== undefined ||
      m.platform !== process.platform ||
      m.arch !== process.arch ||
      m.sourceCommit !== source.sourceCommit ||
      !m.assets ||
      typeof m.assets !== "object" ||
      Array.isArray(m.assets) ||
      typeof m.python !== "string" ||
      !m.assets[m.python] ||
      !safeRelative(m.moduleDir)
    )
      throw new Error(
        "Upstream tool distribution target or source does not match.",
      );
    python = path.join(directory, ...m.python.split("/"));
    pythonRel = m.python;
  }
  const writable: string[] = [];
  if (process.platform === "win32" && manifestInfo.mode & 0o200)
    writable.push(manifestFile);
  const { stamps, hashed } = await verifyAssets(
    directory,
    m.assets,
    checkedDirs,
    known,
    precomputedHashes,
    writable,
  );
  return {
    python,
    pythonRel,
    moduleDir: path.join(directory, m.moduleDir),
    moduleDirRel: m.moduleDir,
    sourceCommit: m.sourceCommit,
    stamps,
    hashed,
    writable,
  };
}
const location = (tool: Awaited<ReturnType<typeof verify>>) => ({
  python: tool.python,
  moduleDir: tool.moduleDir,
  sourceCommit: tool.sourceCommit,
});
async function unpack(
  archive: string,
  directory: string,
): Promise<Map<string, StreamedToolFileHash>> {
  let size = 0;
  // tar calls the filter from a stream event, so an error thrown there would
  // escape as an uncaught exception and leave extract() pending forever.
  // Record the first refusal, skip every later member, and throw afterwards,
  // as native-dependencies.ts does.
  let refused: Error | undefined;
  const refuse = (message: string) => {
    refused ??= new Error(message);
    return false;
  };
  const streamedHashes = new Map<string, StreamedToolFileHash>();
  await extract({
    file: archive,
    cwd: directory,
    strict: true,
    preservePaths: false,
    noMtime: true,
    ...(process.platform === "linux" ? { dmode: 0o700 } : {}),
    filter: (name, entry) => {
      const type =
        "type" in entry
          ? entry.type
          : entry.isDirectory()
            ? "Directory"
            : entry.isFile()
              ? "File"
              : "Unsupported";
      if (refused) return false;
      const relative = name.replace(/^\.\//, "").replace(/\/$/, "");
      if (!relative) return type === "Directory";
      if (!safeRelative(relative) || !["File", "Directory"].includes(type))
        return refuse("Unsafe upstream tool archive.");
      if (process.platform === "linux") {
        entry.mode =
          type === "Directory" || (entry.mode ?? 0) & 0o111 ? 0o700 : 0o600;
      }
      size += entry.size;
      if (size > 1024 ** 3)
        return refuse(
          "Upstream tool archive exceeds its extracted size limit.",
        );
      return true;
    },
    transform: (entry: ReadEntry) => {
      const relative = entry.path.replace(/\\/g, "/").replace(/^\.\//, "");
      const hash = createHash("sha256");
      let bytes = 0;
      const tx = new Transform({
        transform(chunk: Buffer, _encoding, callback) {
          bytes += chunk.length;
          hash.update(chunk);
          callback(null, chunk);
        },
        flush(callback) {
          streamedHashes.set(relative, { sha256: hash.digest("hex"), bytes });
          callback();
        },
      });
      return tx as unknown as ReadEntry;
    },
  });
  if (refused) throw refused;
  return streamedHashes;
}
const publishedDirectoryMode = process.platform === "linux" ? 0o700 : 0o500;
async function setKitMode(directory: string, purpose: "publish" | "remove") {
  if (process.platform === "win32") return;
  if (process.platform === "linux") {
    const info = await lstat(directory);
    if (!info.isDirectory() || info.uid !== process.getuid?.()) return;
  }
  if (purpose === "remove") await chmod(directory, 0o700);
  const subdirs: string[] = [];
  const files: string[] = [];
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const file = path.join(directory, entry.name);
    if (entry.isDirectory()) subdirs.push(file);
    else if (purpose === "publish" && entry.isFile()) files.push(file);
  }
  await runBounded(files, CONCURRENCY, async (file) => {
    const info = await lstat(file);
    if (process.platform === "linux") {
      // A retained kit may contain user-added links. Never chmod another inode outside it.
      if (!info.isFile() || info.nlink !== 1 || info.uid !== process.getuid?.())
        return;
      const mode = info.mode & 0o111 ? 0o700 : 0o600;
      if ((info.mode & 0o7777) !== mode) await chmod(file, mode);
      if (file.endsWith(".pyc")) await preserveKitBytecode(file);
    } else {
      await chmod(file, info.mode & 0o500);
    }
  });
  for (const subdir of subdirs) await setKitMode(subdir, purpose);
  // The root changes last: an interrupted repair still looks like a sealed kit.
  await chmod(
    directory,
    purpose === "publish" ? publishedDirectoryMode : 0o700,
  );
}

async function ownedLinuxKitMode(directory: string) {
  const info = await lstat(directory).catch(() => undefined);
  return info?.isDirectory() && info.uid === process.getuid?.()
    ? info.mode & 0o7777
    : undefined;
}

async function linuxKitsNeedingRepair(current: string) {
  const kits: string[] = [];
  if (process.platform !== "linux") return kits;
  const base = path.dirname(current);
  if ((await ownedLinuxKitMode(base)) === undefined) return kits;
  for (const entry of await readdir(base, { withFileTypes: true })) {
    if (!entry.isDirectory() || !/^[a-f0-9]{64}$/.test(entry.name)) continue;
    const directory = path.join(base, entry.name);
    const mode = await ownedLinuxKitMode(directory);
    if (
      mode === 0o500 ||
      (directory === current &&
        mode !== undefined &&
        mode !== publishedDirectoryMode)
    )
      kits.push(directory);
  }
  return kits;
}

/** Called under the publication lock; verification handles the current kit separately. */
async function restoreRetainedKits(kits: string[], current: string) {
  for (const directory of kits) {
    if (directory === current || (await ownedLinuxKitMode(directory)) !== 0o500)
      continue;
    try {
      await rm(stampsFile(directory), { force: true });
      await setKitMode(directory, "publish");
    } catch {
      // A damaged or inaccessible older deployment must not block the active one.
    }
  }
}
/** The Windows read-only attribute prevents CPython from replacing a verified cache file. */
async function sealWindowsFiles(writable: string[]) {
  for (let offset = 0; offset < writable.length; offset += CONCURRENCY)
    await Promise.all(
      writable
        .slice(offset, offset + CONCURRENCY)
        .map((file) => chmod(file, 0o400)),
    );
}
async function verifyInstalledDirectory<
  TVerified extends { writable: string[]; hashed: number; stamps: Stamps },
  TResult,
>(
  directory: string,
  manifestSha256: string,
  access: "ready" | "repair" | "inspect",
  statDirectory: () => Promise<Stats | undefined>,
  verifyDir: (stamps: Stamps | undefined) => Promise<TVerified>,
  toResult: (verified: TVerified) => TResult,
): Promise<TResult | undefined> {
  const info = await statDirectory();
  if (!info) return undefined;
  if (
    !info.isDirectory() ||
    info.isSymbolicLink() ||
    (process.platform !== "win32" && info.uid !== process.getuid?.())
  )
    throw new Error("Upstream tool kit must be an owned directory.");
  if (process.platform === "win32") await privateDirectory(directory);
  const needsMode =
    process.platform !== "win32" &&
    (info.mode & 0o7777) !== publishedDirectoryMode;
  if (process.platform === "linux" && needsMode && access === "ready")
    return undefined;
  const verified = await verifyDir(await readStamps(directory, manifestSha256));
  if (process.platform === "linux" && access === "inspect")
    return toResult(verified);
  if (needsMode) {
    // Restoring Python source mtimes invalidates both saved and just-verified stamps.
    if (process.platform === "linux")
      await rm(stampsFile(directory), { force: true });
    await setKitMode(directory, "publish");
    if (process.platform === "linux") return toResult(verified);
  }
  await sealWindowsFiles(verified.writable);
  if (verified.hashed > 0)
    await writeStamps(directory, manifestSha256, verified.stamps);
  return toResult(verified);
}

async function installedRuntime(
  directory: string,
  runtime: LocalmodelsPythonRuntimeSource,
  access: "ready" | "repair" | "inspect" = "ready",
): Promise<{ python: string; pythonRel: string } | undefined> {
  return verifyInstalledDirectory(
    directory,
    runtime.manifestSha256,
    access,
    async () => {
      try {
        return await verifySharedRuntimeContainer(
          path.dirname(path.dirname(directory)),
          directory,
          runtime.sha256,
        );
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT")
          return undefined;
        throw error;
      }
    },
    (stamps) => verifyRuntime(directory, runtime, stamps),
    (rt) => ({ python: rt.python, pythonRel: rt.pythonRel }),
  );
}

async function installedKit(
  directory: string,
  source: LocalmodelsToolSource,
  access: "ready" | "repair" | "inspect" = "ready",
  resolvedRuntimePython?: string,
) {
  return verifyInstalledDirectory(
    directory,
    source.manifestSha256,
    access,
    async () => {
      try {
        return await lstat(directory);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT")
          return undefined;
        throw error;
      }
    },
    (stamps) =>
      verify(directory, source, stamps, undefined, resolvedRuntimePython),
    (tool) => location(tool),
  );
}
/** Filename of an optional pre-bundled kit archive staged beside distribution.json. */
export const BUNDLED_LOCALMODELS_KIT_FILENAME = "bundled-localmodels-kit.tgz";
/** Filename of an optional pre-bundled shared Python runtime archive staged beside distribution.json. */
export const BUNDLED_LOCALMODELS_RUNTIME_FILENAME =
  "bundled-localmodels-runtime.tgz";

/**
 * Resolves the optional pre-bundled localmodels kit archive path beside the
 * given distribution.json, or from LINGER_LOCALMODELS_TOOL_ARCHIVE when omitted.
 */
export function bundledToolArchivePath(
  distributionFile?: string,
): string | undefined {
  if (distributionFile !== undefined) {
    return path.join(
      path.dirname(path.resolve(distributionFile)),
      BUNDLED_LOCALMODELS_KIT_FILENAME,
    );
  }
  const configured = process.env.LINGER_LOCALMODELS_TOOL_ARCHIVE?.trim();
  return configured ? path.resolve(configured) : undefined;
}

/**
 * Resolves the optional pre-bundled shared Python runtime archive path beside
 * the given distribution.json or kit archive, or beside LINGER_LOCALMODELS_TOOL_ARCHIVE
 * when omitted.
 */
export function bundledRuntimeArchivePath(
  distributionFileOrKitArchive?: string,
): string | undefined {
  if (distributionFileOrKitArchive !== undefined) {
    return path.join(
      path.dirname(path.resolve(distributionFileOrKitArchive)),
      BUNDLED_LOCALMODELS_RUNTIME_FILENAME,
    );
  }
  const configured = process.env.LINGER_LOCALMODELS_TOOL_ARCHIVE?.trim();
  return configured
    ? path.join(
        path.dirname(path.resolve(configured)),
        BUNDLED_LOCALMODELS_RUNTIME_FILENAME,
      )
    : undefined;
}

async function verifyBundledArchive(
  archivePath: string,
  expected: { bytes: number; sha256: string },
  label: string,
): Promise<boolean> {
  let info;
  try {
    info = await lstat(archivePath);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return false;
    throw error;
  }
  if (info.isSymbolicLink() || !info.isFile()) {
    throw new Error(`${label} must be a regular non-symlink file.`);
  }
  if (info.size !== expected.bytes) {
    throw new Error(
      `${label} size mismatch: expected ${expected.bytes} bytes, got ${info.size}.`,
    );
  }
  const actualSha256 = await sha256File(archivePath);
  if (actualSha256 !== expected.sha256) {
    throw new Error(
      `${label} checksum mismatch: expected ${expected.sha256}, got ${actualSha256}.`,
    );
  }
  return true;
}

export interface ToolPrepareDependencies {
  source?: LocalmodelsToolSource;
  origin?: "active" | "bundled";
  bundledArchivePath?: string | null;
  bundledRuntimeArchivePath?: string | null;
  fetcher?: typeof fetch;
  lockPollMs?: number;
  lockWaitMs?: number;
  publicKeys?: Readonly<Record<string, KeyObject | string>>;
}
const KIT_LOCK_POLL_MS = 250;
const KIT_LOCK_WAIT_MS = 10 * 60_000;

async function resolveToolForPrepare(
  home: string,
  dependencies: ToolPrepareDependencies,
): Promise<{ source: LocalmodelsToolSource; origin: "active" | "bundled" }> {
  if (dependencies.source !== undefined && dependencies.origin !== undefined) {
    return {
      source: validateToolSource(dependencies.source),
      origin: dependencies.origin,
    };
  }
  const baseline = dependencies.source ?? pinnedToolSource();
  const resolved = await resolveEffectiveToolSource(home, baseline, {
    retireStale: true,
    // Installer and headless callers have no Desktop shell version; the Go
    // Daemon enforces the kit's compatibility when it activates it.
    allowMissingLingerVersion: true,
    ...(dependencies.publicKeys ? { publicKeys: dependencies.publicKeys } : {}),
  });
  if (!resolved.source) {
    throw new Error(
      "Upstream tool distribution metadata is unavailable. Download the current Linger installer.",
    );
  }
  return {
    source: validateToolSource(resolved.source),
    origin: resolved.origin,
  };
}

function resolveBundledKitArchivePath(
  effectiveOrigin: "active" | "bundled",
  dependencies: ToolPrepareDependencies,
): string | undefined {
  if (effectiveOrigin !== "bundled") return undefined;
  if (dependencies.bundledArchivePath !== undefined) {
    return dependencies.bundledArchivePath ?? undefined;
  }
  return dependencies.source === undefined
    ? bundledToolArchivePath()
    : undefined;
}

function resolveBundledRuntimeArchivePath(
  effectiveOrigin: "active" | "bundled",
  dependencies: ToolPrepareDependencies,
): string | undefined {
  if (effectiveOrigin !== "bundled") return undefined;
  if (dependencies.bundledRuntimeArchivePath !== undefined) {
    return dependencies.bundledRuntimeArchivePath ?? undefined;
  }
  if (dependencies.bundledArchivePath !== undefined) {
    return dependencies.bundledArchivePath
      ? bundledRuntimeArchivePath(dependencies.bundledArchivePath)
      : undefined;
  }
  return dependencies.source === undefined
    ? bundledRuntimeArchivePath()
    : undefined;
}

interface ArchivePublishSpec<
  TVerified extends {
    python: string;
    pythonRel?: string;
    writable: string[];
    stamps: Stamps;
  },
  TResult,
> {
  directory: string;
  source: PublishedServiceSource & { manifestSha256: string };
  manifestFilename: "tool.json" | "runtime.json";
  bundledArchive: string | undefined;
  bundledLabel: string;
  bundledStageMessage?: string;
  bundledLogMessage: string;
  preparingMessage: string;
  repairingMessage: string;
  downloadingMessage: string;
  waitingStageMessage: string;
  waitingLogMessage: string;
  preparedBundledPrefix: string;
  preparedDownloadPrefix: string;
  checkInstalled: (
    access: "ready" | "repair" | "inspect",
  ) => Promise<TResult | undefined>;
  verifyStaged: (
    stagedDir: string,
    streamedHashes: Map<string, StreamedToolFileHash>,
  ) => Promise<TVerified>;
  finalizePublished: (verified: TVerified) => Promise<TResult>;
}

async function prepareArchivedPackage<
  TVerified extends {
    python: string;
    pythonRel?: string;
    writable: string[];
    stamps: Stamps;
  },
  TResult,
>(
  home: string,
  spec: ArchivePublishSpec<TVerified, TResult>,
  options: Options,
  dependencies: ToolPrepareDependencies,
): Promise<{ value: TResult; changed: boolean }> {
  const { directory, source } = spec;
  const base = path.dirname(directory);
  await privateDirectory(base);
  const needingRepair = await linuxKitsNeedingRepair(directory);
  // A healthy installation can be read even while a different package is being published.
  const ready = async () =>
    needingRepair.length
      ? undefined
      : spec.checkInstalled("ready").catch(() => undefined);
  const existing = await ready();
  if (existing) return { value: existing, changed: false };
  const signal = options.signal ?? new AbortController().signal;
  const lock = path.join(base, "lock");
  await privateDirectory(lock);
  const lockPollMs = dependencies.lockPollMs ?? KIT_LOCK_POLL_MS;
  const lockWaitMs = dependencies.lockWaitMs ?? KIT_LOCK_WAIT_MS;
  const lockDeadline = Date.now() + lockWaitMs;
  let waited = false;
  for (;;) {
    signal.throwIfAborted();
    const published = await ready();
    if (published) return { value: published, changed: waited };
    let acquired = false;
    try {
      return await withInstanceLock({ root: lock } as Instance, async () => {
        acquired = true;
        await restoreRetainedKits(needingRepair, directory);
        let damaged = false;
        try {
          const verified = await spec.checkInstalled("repair");
          if (verified) return { value: verified, changed: true };
        } catch (error) {
          if (/owned directory/.test((error as Error).message)) throw error;
          damaged = true;
        }
        signal.throwIfAborted();
        if (damaged) {
          // Move altered copy aside first so the published path only ever holds a verified package.
          const invalid = path.join(base, `invalid-${randomUUID()}`);
          if (process.platform !== "win32") await chmod(directory, 0o700);
          await renameRetrying(directory, invalid, { signal });
          await setKitMode(invalid, "remove");
          await rm(invalid, { recursive: true, force: true });
        }
        const stage = path.join(base, `pending-${randomUUID()}`);
        await privateDirectory(stage);
        const downloadedArchive = path.join(base, `${randomUUID()}.tgz`);
        let usedBundledArchive = false;
        let archive = downloadedArchive;
        try {
          options.onEvent?.({
            kind: "stage",
            stage: "preflight",
            state: "running",
            message: damaged ? spec.repairingMessage : spec.preparingMessage,
          });
          const downloadStartedAt = Date.now();
          if (
            spec.bundledArchive &&
            (await verifyBundledArchive(
              spec.bundledArchive,
              source,
              spec.bundledLabel,
            ))
          ) {
            usedBundledArchive = true;
            archive = spec.bundledArchive;
            if (spec.bundledStageMessage) {
              options.onEvent?.({
                kind: "stage",
                stage: "preflight",
                state: "running",
                message: spec.bundledStageMessage,
              });
            }
            options.onEvent?.({
              kind: "log",
              stage: "preflight",
              message: spec.bundledLogMessage,
            });
          } else {
            await downloadInRegion(
              home,
              {
                url: source.url,
                mirrors: source.mirrors,
                output: downloadedArchive,
                algorithm: "sha256",
                digest: source.sha256,
                maxBytes: source.bytes,
                signal,
                onEvent: (event) =>
                  options.onEvent?.({
                    kind: "log",
                    stage: "preflight",
                    message: `${formatRegionDownloadEvent(event)}\n`,
                  }),
                onProgress: (completed, total) =>
                  options.onEvent?.({
                    kind: "stage",
                    stage: "preflight",
                    state: "running",
                    message: spec.downloadingMessage,
                    progress: {
                      completed,
                      total,
                      unit: "bytes",
                      subject: "kit",
                    },
                  }),
              },
              dependencies.fetcher,
            );
          }
          signal.throwIfAborted();
          const unpackStartedAt = Date.now();
          const unpackedHashes = await unpack(archive, stage);
          // Published archives are npm tarballs: files sit under package/.
          const stagedDir = path.join(stage, "package");
          const pkgHashes = new Map<string, StreamedToolFileHash>();
          for (const [relative, entry] of unpackedHashes) {
            if (relative.startsWith("package/")) {
              pkgHashes.set(relative.slice("package/".length), entry);
            }
          }
          const verifyStartedAt = Date.now();
          if (process.platform === "linux")
            await setKitMode(stagedDir, "publish");
          const verified = await spec.verifyStaged(stagedDir, pkgHashes);
          const verifiedAt = Date.now();
          if (process.platform !== "win32" && verified.pythonRel)
            await chmod(verified.python, 0o700);
          // Manifest is private state; publisher bytes stay unchanged for digest checks.
          const manifest = path.join(stagedDir, spec.manifestFilename);
          const body = await readFile(manifest, "utf8");
          if (
            process.platform === "win32" &&
            !verified.writable.includes(manifest)
          ) {
            await chmod(manifest, 0o600);
            verified.writable.push(manifest);
          }
          await atomicPrivate(manifest, body);
          await sealWindowsFiles(verified.writable);
          signal.throwIfAborted();
          await renameRetrying(stagedDir, directory, { signal });
          const result = await spec.finalizePublished(verified);
          if (process.platform !== "linux")
            await setKitMode(directory, "publish");
          await writeStamps(directory, source.manifestSha256, verified.stamps);
          const seconds = (ms: number) => (ms / 1000).toFixed(1);
          options.onEvent?.({
            kind: "log",
            stage: "preflight",
            message: usedBundledArchive
              ? `${spec.preparedBundledPrefix} (s): verify-archive ${seconds(unpackStartedAt - downloadStartedAt)}, unpack ${seconds(verifyStartedAt - unpackStartedAt)}, verify ${seconds(verifiedAt - verifyStartedAt)}.\n`
              : `${spec.preparedDownloadPrefix} (s): download ${seconds(unpackStartedAt - downloadStartedAt)}, unpack ${seconds(verifyStartedAt - unpackStartedAt)}, verify ${seconds(verifiedAt - verifyStartedAt)}.\n`,
          });
          return { value: result, changed: true };
        } finally {
          await rm(stage, { recursive: true, force: true });
          if (!usedBundledArchive) {
            await rm(downloadedArchive, { force: true });
          }
        }
      });
    } catch (error) {
      if (
        acquired ||
        (error as { code?: unknown } | null)?.code !== INSTANCE_BUSY
      )
        throw error;
      if (Date.now() >= lockDeadline) throw error;
      if (!waited) {
        waited = true;
        options.onEvent?.({
          kind: "stage",
          stage: "preflight",
          state: "running",
          message: spec.waitingStageMessage,
        });
        options.onEvent?.({
          kind: "log",
          stage: "preflight",
          message: spec.waitingLogMessage,
        });
      }
      await delay(
        Math.min(lockPollMs, Math.max(1, lockDeadline - Date.now())),
        undefined,
        { signal },
      );
    }
  }
}

async function prepareSharedPythonRuntime(
  home: string,
  runtime: LocalmodelsPythonRuntimeSource,
  effectiveOrigin: "active" | "bundled",
  options: Options,
  dependencies: ToolPrepareDependencies,
): Promise<{ value: { python: string }; changed: boolean }> {
  const directory = runtimeDirectory(home, runtime);
  return prepareArchivedPackage(
    home,
    {
      directory,
      source: runtime,
      manifestFilename: "runtime.json",
      bundledArchive: resolveBundledRuntimeArchivePath(
        effectiveOrigin,
        dependencies,
      ),
      bundledLabel: "Bundled localmodels Python runtime archive",
      bundledLogMessage:
        "Using verified bundled localmodels Python runtime archive; skipping network download.\n",
      preparingMessage: "Preparing the Python runtime for local models…",
      repairingMessage: "Repairing the Python runtime for local models…",
      downloadingMessage: "Downloading the Python runtime for local models…",
      waitingStageMessage:
        "Waiting for the Python runtime download already in progress…",
      waitingLogMessage:
        "Waiting for another process preparing the localmodels Python runtime…\n",
      preparedBundledPrefix:
        "localmodels Python runtime prepared from bundled archive",
      preparedDownloadPrefix: "localmodels Python runtime prepared",
      checkInstalled: async (access) => {
        const installed = await installedRuntime(directory, runtime, access);
        return installed ? { python: installed.python } : undefined;
      },
      verifyStaged: (stagedDir, hashes) =>
        verifyRuntime(stagedDir, runtime, undefined, hashes),
      finalizePublished: async (rt) => {
        const { file: publishedPython } = await regular(
          directory,
          rt.pythonRel,
        );
        return { python: publishedPython };
      },
    },
    options,
    dependencies,
  );
}

async function prepareLocalmodelsTool(
  home: string,
  options: Options = {},
  dependencies: ToolPrepareDependencies = {},
  resolved?: { source: LocalmodelsToolSource; origin: "active" | "bundled" },
) {
  const { source, origin: effectiveOrigin } =
    resolved ?? (await resolveToolForPrepare(home, dependencies));
  const sharedRuntime = source.pythonRuntime
    ? await prepareSharedPythonRuntime(
        home,
        source.pythonRuntime,
        effectiveOrigin,
        options,
        dependencies,
      )
    : undefined;
  const sharedRuntimePython = sharedRuntime?.value.python;
  const directory = kitDirectory(home, source);
  const kit = await prepareArchivedPackage(
    home,
    {
      directory,
      source,
      manifestFilename: "tool.json",
      // The Shell-bundled archive only matches the Shell's bundled baseline,
      // never an independently upgraded active kit.
      bundledArchive: resolveBundledKitArchivePath(
        effectiveOrigin,
        dependencies,
      ),
      bundledLabel: "Bundled localmodels kit archive",
      bundledStageMessage:
        "Using verified bundled model and Harness installation tool…",
      bundledLogMessage:
        "Using verified bundled localmodels kit archive; skipping network download.\n",
      preparingMessage: "Preparing the model and Harness installation tool…",
      repairingMessage: "Repairing the model and Harness installation tool…",
      downloadingMessage:
        "Downloading the model and Harness installation tool…",
      waitingStageMessage:
        "Waiting for the model and Harness installation tool download already in progress…",
      waitingLogMessage:
        "Waiting for another process preparing the localmodels kit…\n",
      preparedBundledPrefix: "localmodels kit prepared from bundled archive",
      preparedDownloadPrefix: "localmodels kit prepared",
      checkInstalled: (access) =>
        installedKit(directory, source, access, sharedRuntimePython),
      verifyStaged: (stagedDir, hashes) =>
        verify(stagedDir, source, undefined, hashes, sharedRuntimePython),
      finalizePublished: async (tool) => {
        let publishedPython: string;
        if (tool.pythonRel) {
          const { file } = await regular(directory, tool.pythonRel);
          publishedPython = file;
        } else {
          await regular(directory, "tool.json");
          publishedPython = sharedRuntimePython!;
        }
        return {
          python: publishedPython,
          moduleDir: path.join(directory, tool.moduleDirRel),
          sourceCommit: tool.sourceCommit,
        };
      },
    },
    options,
    dependencies,
  );
  return {
    ...kit.value,
    changed: kit.changed || Boolean(sharedRuntime?.changed),
  };
}
export interface LocalmodelsToolLocation {
  python: string;
  moduleDir: string;
  sourceCommit: string;
  /** True when staging wrote, unpacked, or repaired files on disk. */
  changed?: boolean;
}
type ToolLocation = LocalmodelsToolLocation;
const preparing = new Map<string, Promise<ToolLocation>>();
const verifiedToolSession = new AsyncLocalStorage<Map<string, ToolLocation>>();

/**
 * Reuses already-verified localmodels tool locations across sequential calls in
 * one installation or resume run so the kit's assets are not re-statted for
 * each CLI invocation.
 */
export function withLocalmodelsToolCache<T>(run: () => Promise<T>): Promise<T> {
  const existing = verifiedToolSession.getStore();
  if (existing) return run();
  return verifiedToolSession.run(new Map(), run);
}

/**
 * Reads the optional development localmodels checkout override from env.
 * Rejects partial or relative values so installer and Desktop fail fast
 * with the same contract.
 */
export function configuredDevTool(
  env: Readonly<Record<string, string | undefined>> = process.env,
  platformPath: typeof path = path,
): LocalmodelsToolLocation | undefined {
  const python = env.LINGER_LOCALMODELS_DEV_PYTHON?.trim();
  const moduleDir = env.LINGER_LOCALMODELS_DEV_MODULE_DIR?.trim();
  if (!python && !moduleDir) return undefined;
  if (!python || !moduleDir)
    throw new Error(
      "LINGER_LOCALMODELS_DEV_PYTHON and LINGER_LOCALMODELS_DEV_MODULE_DIR must be set together.",
    );
  if (!platformPath.isAbsolute(python) || !platformPath.isAbsolute(moduleDir))
    throw new Error(
      "LINGER_LOCALMODELS_DEV_PYTHON and LINGER_LOCALMODELS_DEV_MODULE_DIR must be absolute paths.",
    );
  return { python, moduleDir, sourceCommit: "0".repeat(40) };
}
export async function ensureLocalmodelsTool(
  home: string,
  options: Options = {},
  dependencies: ToolPrepareDependencies = {},
): Promise<ToolLocation> {
  options.signal?.throwIfAborted();
  const devTool = configuredDevTool();
  if (
    devTool &&
    (!dependencies.source ||
      dependencies.source.url.startsWith("https://dev.invalid/"))
  )
    return { ...devTool, changed: false };
  const resolved = await resolveToolForPrepare(home, dependencies);
  const key = `${path.resolve(home)}:${resolved.origin}:${JSON.stringify(resolved.source)}`;
  const sessionCache = verifiedToolSession.getStore();
  const cached = sessionCache?.get(key);
  if (cached && existsSync(cached.python)) return cached;
  const toCached = (loc: ToolLocation): ToolLocation => ({
    python: loc.python,
    moduleDir: loc.moduleDir,
    sourceCommit: loc.sourceCommit,
    changed: false,
  });
  const running = preparing.get(key);
  if (running) {
    const result = await running;
    options.signal?.throwIfAborted();
    sessionCache?.set(key, toCached(result));
    return result;
  }
  const task = prepareLocalmodelsTool(home, options, dependencies, resolved);
  preparing.set(key, task);
  try {
    const result = await task;
    sessionCache?.set(key, toCached(result));
    return result;
  } finally {
    preparing.delete(key);
  }
}
const MAX_OWNED_MANIFEST_BYTES = 1024 * 1024;

interface RunCommandControl {
  resolveBundledPi?: typeof resolveBundledPi;
}

const STRIPPED_LOCALMODELS_ENVIRONMENT = new Set([
  "PYTHONHOME",
  "PYTHONSTARTUP",
  "PYTHONINSPECT",
  "PYTHONPATH",
  "PYTHONUTF8",
  "PYTHONIOENCODING",
  "LOCALMODELS_STATE",
  "LOCALMODELS_TOOLS_DIR",
  "LOCALMODELS_BIFROST_DIR",
  "LOCALMODELS_BIFROST_ADDR",
  "SIMPLEX_REGION",
  "SIMPLEX_REGION_FILE",
]);

/** LOCALMODELS_STATE of every call for this home. */
export function localmodelsStateDirectory(
  home: string,
  platformPath: typeof path = path,
): string {
  return platformPath.join(
    platformPath.resolve(home),
    "runtime",
    "localmodels",
    "state",
  );
}
/** Where this home's models live: every call's --base-dir. */
export function localmodelsBaseDirectory(
  home: string,
  platformPath: typeof path = path,
): string {
  return platformPath.join(
    platformPath.resolve(home),
    "runtime",
    "localmodels",
    "models",
  );
}
/** LOCALMODELS_TOOLS_DIR of every call for this home. */
export function localmodelsToolsDirectory(home: string): string {
  return path.join(path.resolve(home), "runtime", "localmodels", "tools");
}
/**
 * The approved stack plan Quick Install saved for this home. The path is
 * fixed by the installer, not by localmodels.
 */
export function localmodelsPlanFile(home: string): string {
  return path.join(path.resolve(home), "runtime", "localmodels", "plan.json");
}
/**
 * Records library model IDs that were active before a quit or upgrade stop so
 * the next launch reloads them even after `stopLocalmodels` resets them to
 * `idle` (or an empty array when the stop ran with downloaded models all idle).
 */
export function localmodelsResumeModelsFile(home: string): string {
  return path.join(
    path.resolve(home),
    "runtime",
    "localmodels",
    "resume-models.json",
  );
}
const RESUME_MODELS_SCHEMA = "linger.localmodels-resume/v1";

/** Reports whether `id` is a valid localmodels library model identifier. */
export function isLibraryModelId(id: unknown): id is string {
  return isLocalModelId(id);
}

/** Filters valid library model IDs and deduplicates them in order. */
export function uniqueLibraryModelIds(values: readonly unknown[]): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const value of values) {
    if (!isLibraryModelId(value) || seen.has(value)) continue;
    seen.add(value);
    result.push(value);
  }
  return result;
}

/**
 * Reads the persisted model list saved before a quit or upgrade stop, or
 * undefined when no valid record exists.
 */
export async function readResumeLocalModels(
  home: string,
): Promise<string[] | undefined> {
  try {
    const raw = await readPrivate(localmodelsResumeModelsFile(home));
    if (!raw) return undefined;
    const parsed = JSON.parse(raw) as { schema?: unknown; models?: unknown };
    if (
      parsed?.schema !== RESUME_MODELS_SCHEMA ||
      !Array.isArray(parsed.models)
    )
      return undefined;
    return uniqueLibraryModelIds(parsed.models);
  } catch {
    return undefined;
  }
}

/**
 * Atomically persists the library model IDs to restore on the next launch.
 */
export async function writeResumeLocalModels(
  home: string,
  models: readonly string[],
): Promise<void> {
  const file = localmodelsResumeModelsFile(home);
  await privateDirectory(path.dirname(file));
  await atomicPrivate(
    file,
    JSON.stringify({
      schema: RESUME_MODELS_SCHEMA,
      models: uniqueLibraryModelIds(models),
    }),
  );
}

/** Removes any persisted post-stop local model resume record. */
export async function clearResumeLocalModels(home: string): Promise<void> {
  await rm(localmodelsResumeModelsFile(home), { force: true });
}

/**
 * Reads localmodels' own per-model records under `<state>/library/models/*.json`
 * and returns IDs whose on-disk state is `loaded`. Used to recover models that
 * were active before a reboot or crash (when `stopLocalmodels` never ran)
 * without spawning Python on homes with no loaded models.
 */
export async function readOnDiskLoadedLibraryModels(
  home: string,
): Promise<string[]> {
  const modelsDir = path.join(
    localmodelsStateDirectory(home),
    "library",
    "models",
  );
  let entries;
  try {
    entries = await readdir(modelsDir, { withFileTypes: true });
  } catch {
    return [];
  }
  const names = entries
    .filter((entry) => !entry.isDirectory() && entry.name.endsWith(".json"))
    .map((entry) => entry.name)
    .sort();
  const loaded: string[] = [];
  for (const name of names) {
    const record = await readOwnedJson(path.join(modelsDir, name));
    if (!record) continue;
    const state = field(record, "state");
    const id = field(record, "id");
    if (state === "loaded" && isLibraryModelId(id)) loaded.push(id);
  }
  return uniqueLibraryModelIds(loaded);
}
/**
 * Records the shared tools directory a home kept from before per-home
 * isolation; holds that directory's absolute path.
 */
export function localmodelsLegacyToolsMarkerFile(home: string): string {
  return path.join(path.resolve(home), "runtime", "localmodels", "tools-dir");
}
/**
 * localmodels' own default tools directory (its TOOLS_DIR,
 * ~/.local/share/localmodels/tools on every platform), which every home
 * shared before Linger gave each home its own.
 */
export function legacyLocalmodelsToolsDirectory(): string {
  return path.join(os.homedir(), ".local", "share", "localmodels", "tools");
}
// owned.json and plan.json are written by localmodels with the process umask
// rather than 0600, so this checks for a regular owned file of bounded size.
async function readOwnedJson(file: string): Promise<object | undefined> {
  try {
    const info = await lstat(file);
    if (
      !info.isFile() ||
      info.isSymbolicLink() ||
      info.size > MAX_OWNED_MANIFEST_BYTES ||
      (process.platform !== "win32" && info.uid !== process.getuid?.())
    )
      return undefined;
    const parsed: unknown = JSON.parse(await readFile(file, "utf8"));
    return parsed && typeof parsed === "object" ? parsed : undefined;
  } catch {
    return undefined;
  }
}
function field(value: unknown, key: string): unknown {
  return value && typeof value === "object" && key in value
    ? (value as Record<string, unknown>)[key]
    : undefined;
}
// Deployment names of every service a stack plan deploys, as localmodels'
// stack_verify.parts lists them.
function planDeploymentNames(plan: unknown): string[] {
  const parts = [
    field(plan, "llm"),
    field(plan, "llm_fast"),
    field(plan, "decision"),
    field(plan, "decision_front"),
    ...(Array.isArray(field(plan, "aux"))
      ? (field(plan, "aux") as unknown[])
      : []),
  ];
  return parts
    .map((part) => field(part, "name"))
    .filter((name): name is string => typeof name === "string" && !!name);
}
/**
 * The shared tools directory this home still runs from, or undefined when it
 * uses its own. A home whose plan was applied before per-home isolation keeps
 * its deployments' ownership in localmodels' default tools directory; running
 * it against an empty per-home directory reads as "deployments removed" and the
 * plan as changed, so the home stays where its plan was applied. Only a
 * deployment the shared owned.json places under this home's models counts,
 * since names repeat across homes. The choice is recorded once.
 */
export async function legacyLocalmodelsTools(
  home: string,
): Promise<string | undefined> {
  const marker = localmodelsLegacyToolsMarkerFile(home);
  const recorded = (await readPrivate(marker).catch(() => undefined))?.trim();
  if (recorded && path.isAbsolute(recorded)) return path.normalize(recorded);
  if (
    await readOwnedJson(
      path.join(localmodelsToolsDirectory(home), "owned.json"),
    )
  )
    return undefined;
  const names = planDeploymentNames(
    await readOwnedJson(localmodelsPlanFile(home)),
  );
  if (!names.length) return undefined;
  const legacy = legacyLocalmodelsToolsDirectory();
  const deployments = field(
    await readOwnedJson(path.join(legacy, "owned.json")),
    "deployments",
  );
  if (!deployments || typeof deployments !== "object") return undefined;
  // Deployment names are only <model>-<port>, so another home may own the
  // same name; only a deployment living under this home's models counts.
  const base = localmodelsBaseDirectory(home);
  const ownsHere = (name: string) => {
    const entry = field(deployments, name);
    const deployDir = field(entry, "deploy_dir");
    if (field(entry, "removed") === true || typeof deployDir !== "string")
      return false;
    const relative = path.relative(base, deployDir);
    return (
      !!relative && !relative.startsWith("..") && !path.isAbsolute(relative)
    );
  };
  if (!names.some(ownsHere)) return undefined;
  await privateDirectory(path.dirname(marker));
  await atomicPrivate(marker, `${legacy}\n`);
  return legacy;
}
function stripInheritedEnvironment(base: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const cleaned: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(base)) {
    if (!STRIPPED_LOCALMODELS_ENVIRONMENT.has(key.toUpperCase()))
      cleaned[key] = value;
  }
  return cleaned;
}
function formatDownloadedBytes(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  if (bytes >= 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${bytes} B`;
}
export async function runLocalmodels(
  home: string,
  args: string[],
  options: Options = {},
  dependencies: {
    run?: typeof runProcess;
    resolveBundledPi?: typeof resolveBundledPi;
  } = {},
) {
  return runLocalmodelsCommand(
    home,
    args,
    options,
    () => ensureLocalmodelsTool(home, options),
    dependencies.run,
    {
      resolveBundledPi: dependencies.resolveBundledPi,
    },
  );
}
// Hosts come from the kit's mirror list; anything else is not shown.
function displayHost(value: unknown): string | undefined {
  return typeof value === "string" &&
    value.length <= 253 &&
    /^[A-Za-z0-9](?:[A-Za-z0-9.-]*[A-Za-z0-9])?$/.test(value)
    ? value
    : undefined;
}
function downloadStageMessage(
  value: Record<string, unknown>,
  label: string,
  harnessApply: boolean,
): string | undefined {
  if (value.state === "connecting") {
    const host = displayHost(value.host);
    return host ? `${label}: connecting to ${host}…` : `${label}: connecting…`;
  }
  if (value.state === "switching") {
    const host = displayHost(value.to);
    return host ? `${label}: switching to ${host}…` : `${label}: switching…`;
  }
  if (value.state === "retrying")
    return harnessApply
      ? "Retrying the Harness download…"
      : `${label}: retrying…`;
  return undefined;
}

// LOCALMODELS_TOOLS_DIR for one call. A legacy home keeps its shared tools
// directory recorded before per-home isolation.
async function localmodelsIsolation(home: string): Promise<NodeJS.ProcessEnv> {
  const legacy = await legacyLocalmodelsTools(home);
  if (legacy) {
    return {
      LOCALMODELS_TOOLS_DIR: legacy,
    };
  }
  const tools = localmodelsToolsDirectory(home);
  await privateDirectory(tools);
  return {
    LOCALMODELS_TOOLS_DIR: tools,
  };
}

async function localmodelsEnvironment(
  home: string,
  tool: ToolLocation,
  options: Options,
): Promise<NodeJS.ProcessEnv> {
  const state = localmodelsStateDirectory(home);
  await privateDirectory(state);
  const isolation = await localmodelsIsolation(home);
  const resolvedRegion = await localmodelsRegionValue(home);
  const env: NodeJS.ProcessEnv = {
    ...stripInheritedEnvironment({ ...process.env, ...options.env }),
    // Only an explicit env or user preference forces the child; auto lets
    // localmodels own $LOCALMODELS_STATE/region.json without sharing a file.
    SIMPLEX_REGION: resolvedRegion,
    PYTHONPATH: tool.moduleDir,
    LOCALMODELS_STATE: state,
    ...isolation,
    ...(options.legacyBifrostDir
      ? { LOCALMODELS_BIFROST_DIR: options.legacyBifrostDir }
      : {}),
    PYTHONNOUSERSITE: "1",
    PYTHONDONTWRITEBYTECODE: "1",
    // Force UTF-8 mode so Python reads and writes UTF-8 state files and stdio
    // instead of falling back to a legacy Windows ANSI code page.
    PYTHONUTF8: "1",
    PYTHONIOENCODING: "utf-8",
  };
  delete env.PYTHONHOME;
  delete env.PYTHONSTARTUP;
  delete env.PYTHONINSPECT;
  return env;
}

async function runLocalmodelsCommand(
  home: string,
  args: string[],
  options: Options,
  loadTool: () => Promise<ToolLocation | undefined>,
  run: typeof runProcess = runProcess,
  control: RunCommandControl = {},
) {
  const startedAt = Date.now();
  const tool = await loadTool();
  if (!tool) throw new Error("The installed localmodels tool kit is missing.");
  const checkedAt = Date.now();
  const env = await localmodelsEnvironment(home, tool, options);
  const isSetupInspect = args[0] === "setup" && args[1] === "inspect";
  const resolvedBundledPi =
    options.bundledPi !== undefined
      ? (options.bundledPi ?? undefined)
      : isSetupInspect
        ? undefined
        : await (control.resolveBundledPi ?? resolveBundledPi)();
  const bundledPi = resolvedBundledPi
    ? await ensureStableBundledPi(home, resolvedBundledPi)
    : undefined;
  const effectiveEnv = bundledPi
    ? await withBundledPiPath(env, { home, bundledPi })
    : env;
  const harnessApply = args[0] === "harness" && args[1] === "apply";
  const label = "Downloading the selected Harness";
  const subject: ProgressSubject = "harness";
  const named = options.progressName ? { name: options.progressName } : {};
  type LocalmodelsPhase = "download" | "extract" | "verify" | "install";
  const phaseMs: Partial<Record<LocalmodelsPhase, number>> = {};
  let activePhase: LocalmodelsPhase | undefined;
  let phaseStartedAt: number | undefined;
  let downloadRetries = 0;
  let downloadSwitches = 0;
  const closePhase = (at: number) => {
    if (!activePhase || phaseStartedAt === undefined) return;
    phaseMs[activePhase] =
      (phaseMs[activePhase] ?? 0) + Math.max(0, at - phaseStartedAt);
    activePhase = undefined;
    phaseStartedAt = undefined;
  };
  const enterPhase = (phase: LocalmodelsPhase, at: number) => {
    if (activePhase === phase) return;
    closePhase(at);
    activePhase = phase;
    phaseStartedAt = at;
    phaseMs[phase] ??= 0;
  };
  let pending = "";
  const onOutput = (chunk: string) => {
    options.onOutput?.(chunk);
    pending += chunk;
    if (pending.length > 65536) pending = pending.slice(-65536);
    const lines = pending.split("\n");
    pending = lines.pop() ?? "";
    for (const line of lines) {
      let value: Record<string, unknown>;
      try {
        value = JSON.parse(line);
      } catch {
        continue;
      }
      if (value?.kind === "stage" && value.stage === "download") {
        const now = Date.now();
        if (value.state === "retrying") downloadRetries += 1;
        else if (value.state === "switching") downloadSwitches += 1;
        enterPhase("download", now);
        const message = downloadStageMessage(value, label, harnessApply);
        if (message)
          options.onEvent?.({
            kind: "stage",
            stage: "runtime",
            state: "running",
            message,
          });
        continue;
      }
      if (harnessApply && value?.kind === "stage") {
        const now = Date.now();
        const key = `${String(value.stage)}:${String(value.state)}`;
        if (key === "extract:running") enterPhase("extract", now);
        else if (key === "verify:running") enterPhase("verify", now);
        else if (key === "install:running") enterPhase("install", now);
        else if (key === "install:succeeded" || key === "reuse:succeeded")
          closePhase(now);
        const messages: Record<string, string> = {
          "extract:running":
            "Extracting Harness files and applying private permissions…",
          "verify:running": "Verifying the installed Harness executable…",
          "install:running": "Installing the selected Harness…",
          "install:succeeded":
            "Harness files installed; checking runtime status…",
          "reuse:succeeded":
            "Reusing the existing Harness; checking runtime status…",
        };
        const message = messages[key];
        if (message)
          options.onEvent?.({
            kind: "stage",
            stage: "runtime",
            state: "running",
            message,
          });
        continue;
      }
      if (
        !value ||
        value.kind !== "progress" ||
        value.unit !== "bytes" ||
        typeof value.completed !== "number" ||
        !Number.isSafeInteger(value.completed) ||
        value.completed < 0
      )
        continue;
      const hasTotal = value.total !== null && value.total !== undefined;
      if (
        hasTotal &&
        (typeof value.total !== "number" ||
          !Number.isSafeInteger(value.total) ||
          value.total <= 0 ||
          value.completed > value.total)
      )
        continue;
      const now = Date.now();
      enterPhase("download", now);
      options.onEvent?.({
        kind: "stage",
        stage: "runtime",
        state: "running",
        message: hasTotal
          ? `${label}…`
          : `${label} (${formatDownloadedBytes(value.completed)})…`,
        progress: hasTotal
          ? {
              completed: value.completed,
              total: value.total as number,
              unit: "bytes",
              subject,
              ...named,
            }
          : { completed: value.completed, unit: "bytes", subject, ...named },
      });
    }
  };
  const commandLabel = `localmodels ${args.slice(0, 2).join(" ")}`.trim();
  const seconds = (ms: number) => (ms / 1000).toFixed(1);
  const phaseSummary = (): string[] => {
    const parts: string[] = [];
    if (phaseMs.download !== undefined)
      parts.push(`download ${seconds(phaseMs.download)}s`);
    if (downloadRetries > 0) parts.push(`retries ${downloadRetries}`);
    if (downloadSwitches > 0) parts.push(`switches ${downloadSwitches}`);
    if (phaseMs.extract !== undefined)
      parts.push(`extract ${seconds(phaseMs.extract)}s`);
    if (phaseMs.verify !== undefined)
      parts.push(`verify ${seconds(phaseMs.verify)}s`);
    if (phaseMs.install !== undefined)
      parts.push(`install ${seconds(phaseMs.install)}s`);
    return parts;
  };
  let result: Awaited<ReturnType<typeof runProcess>>;
  try {
    result = await run(
      tool.python,
      ["-P", "-s", "-m", "localmodels", ...args],
      {
        ...options,
        cwd: tool.moduleDir,
        env: effectiveEnv,
        onOutput,
      },
    );
  } catch (error) {
    const endedAt = Date.now();
    closePhase(endedAt);
    if (!options.signal?.aborted) {
      const parts = phaseSummary();
      if (parts.length > 0) {
        options.onEvent?.({
          kind: "log",
          stage: "runtime",
          message: `${commandLabel} phases: ${parts.join(", ")}.\n`,
        });
      }
      const detail = excerptLine(
        redact(error instanceof Error ? error.message : String(error)),
      );
      options.onEvent?.({
        kind: "log",
        stage: "runtime",
        message: `${commandLabel} failed after ${seconds(endedAt - checkedAt)}s (tool checked in ${seconds(checkedAt - startedAt)}s): ${detail}\n`,
      });
    }
    throw error;
  }
  const endedAt = Date.now();
  closePhase(endedAt);
  const parts = phaseSummary();
  if (parts.length > 0) {
    options.onEvent?.({
      kind: "log",
      stage: "runtime",
      message: `${commandLabel} phases: ${parts.join(", ")}.\n`,
    });
  }
  options.onEvent?.({
    kind: "log",
    message: `${commandLabel}: tool checked in ${seconds(checkedAt - startedAt)}s, ran in ${seconds(endedAt - checkedAt)}s.\n`,
  });
  return result;
}
// How often and how long a quit-time stop reads the library after
// cancelling loads, until none is loading.
const CANCEL_POLL_MS = 500;
const CANCEL_WAIT_MS = 10_000;
const STOP_PROBE_TIMEOUT_MS = 30_000;
const STOP_UNLOAD_TIMEOUT_MS = 60_000;
const STOP_STACK_DOWN_TIMEOUT_MS = 120_000;
const STACK_DOWN_RESERVE_MS = 30_000;
const MIN_STOP_STEP_TIMEOUT_MS = 5_000;
const DEFAULT_STOP_DEADLINE_MS = 120_000;
/**
 * Stops what the pinned kit runs for a home, through that kit: first every
 * load the model library is running (`library cancel`), reading the library
 * every 500 ms for up to 10 s until none is loading, then every model the
 * last read shows loaded or failed after a server/load failure (`library unload`),
 * so a load that finished before its cancel is unloaded. A model still loading
 * after the wait is a stop failure. Nothing is downloaded. An absent pinned
 * kit is skipped; a pinned kit that is present but fails verification is
 * reported as a stop failure. Every stop command runs even when an earlier
 * command fails; the error names each that did not stop.
 */
interface LegacyBifrostState {
  present: boolean;
  bifrostDir?: string;
  appDir?: string;
  addrFile: string;
}

async function detectLegacyBifrost(home: string): Promise<LegacyBifrostState> {
  const root = path.join(path.resolve(home), "runtime", "localmodels");
  const bifrostDir = path.join(root, "bifrost");
  const addrFile = path.join(root, "bifrost-addr");
  const hasDir = existsSync(bifrostDir);
  const hasAddr = existsSync(addrFile);
  let appDir: string | undefined;
  let hasOwnedBifrost = false;
  for (const toolsDir of [
    localmodelsToolsDirectory(home),
    await legacyLocalmodelsTools(home).catch(() => undefined),
  ]) {
    if (!toolsDir) continue;
    const owned = await readOwnedJson(path.join(toolsDir, "owned.json"));
    const bifrost = field(field(owned, "gateway"), "bifrost");
    if (bifrost && typeof bifrost === "object") {
      hasOwnedBifrost = true;
      const rawAppDir = field(bifrost, "app_dir");
      if (typeof rawAppDir === "string" && path.isAbsolute(rawAppDir)) {
        appDir = path.normalize(rawAppDir);
      }
      break;
    }
  }
  return {
    present: hasDir || hasAddr || hasOwnedBifrost,
    ...(hasDir ? { bifrostDir } : {}),
    ...(appDir ? { appDir } : {}),
    addrFile,
  };
}

function normalizeMatchPath(value: string): string {
  return path.resolve(value).replaceAll("\\", "/").toLowerCase();
}

function hasPathPrefix(command: string, prefix: string): boolean {
  const clean = prefix.replace(/\/+$/, "");
  if (!clean) return false;
  let index = command.indexOf(clean);
  while (index !== -1) {
    const before = index === 0 ? "" : command[index - 1]!;
    const after = command[index + clean.length] ?? "";
    const leftOk =
      before === "" || before === '"' || before === "=" || /\s/.test(before);
    const rightOk =
      after === "" || after === "/" || after === '"' || /\s/.test(after);
    if (leftOk && rightOk) return true;
    index = command.indexOf(clean, index + 1);
  }
  return false;
}

function matchesWindowsBifrostCommand(
  command: string,
  prefixes: readonly string[],
): boolean {
  const trimmed = command.trim();
  if (!trimmed) return false;
  const normalized = trimmed.replaceAll("\\", "/").toLowerCase();
  let executable: string;
  if (trimmed.startsWith('"')) {
    const end = trimmed.indexOf('"', 1);
    executable = (end > 1 ? trimmed.slice(1, end) : trimmed.slice(1))
      .replaceAll("\\", "/")
      .toLowerCase();
  } else {
    const exeMatch = /^(?:[a-z]:\/|\/)[^"<>|?*:]+?\.exe(?=\s|$)/i.exec(
      normalized,
    );
    executable =
      exeMatch && !/\s[-/]/.test(exeMatch[0])
        ? exeMatch[0]
        : (normalized.split(/\s+/, 1)[0] ?? "");
  }
  const basename = path.posix.basename(executable);
  if (basename !== "bifrost-http.exe" && basename !== "bifrost-http") {
    return false;
  }
  return prefixes.some((prefix) => hasPathPrefix(normalized, prefix));
}

async function retireLegacyBifrostProcess(
  home: string,
  legacy: LegacyBifrostState,
  options: { signal: AbortSignal; log?: (message: string) => void },
  dependencies: {
    listWindowsProcesses?: () => Promise<WindowsProcess[]>;
    killProcess?: (pid: number) => void;
  } = {},
): Promise<void> {
  if (!legacy.present) return;
  if (process.platform === "win32" || dependencies.listWindowsProcesses) {
    options.signal.throwIfAborted();
    const list = dependencies.listWindowsProcesses ?? windowsProcesses;
    const kill =
      dependencies.killProcess ??
      ((pid: number) => process.kill(pid, "SIGKILL"));
    const prefixes = [
      normalizeMatchPath(
        path.join(path.resolve(home), "runtime", "localmodels"),
      ),
      ...(legacy.appDir ? [normalizeMatchPath(legacy.appDir)] : []),
    ];
    let processes: WindowsProcess[];
    try {
      processes = await list();
    } catch {
      return;
    }
    for (const candidate of processes) {
      if (!matchesWindowsBifrostCommand(candidate.command, prefixes)) continue;
      try {
        kill(candidate.pid);
        options.log?.(
          `Stopped legacy bifrost-http process (PID ${candidate.pid}).`,
        );
      } catch {
        // Already exited or not permitted.
      }
    }
  }
  await rm(legacy.addrFile, { force: true }).catch(() => undefined);
}

/** Best-effort retirement of a legacy Bifrost gateway process and stale addr file left by 0.1.12 or earlier. */
export async function retireLegacyBifrost(
  home: string,
  options: { signal: AbortSignal; log?: (message: string) => void },
  dependencies: {
    listWindowsProcesses?: () => Promise<WindowsProcess[]>;
    killProcess?: (pid: number) => void;
  } = {},
): Promise<void> {
  const runtimeDir = path.join(path.resolve(home), "runtime", "localmodels");
  if (!existsSync(runtimeDir)) return;
  const legacy = await detectLegacyBifrost(home);
  await retireLegacyBifrostProcess(home, legacy, options, dependencies);
}

export async function stopLocalmodels(
  home: string,
  options: {
    signal: AbortSignal;
    log?: (message: string) => void;
    keepController?: boolean;
    deadlineAt?: number;
  },
  dependencies: {
    run?: typeof runLocalmodels;
    runProcess?: typeof runProcess;
    installed?: (home: string) => Promise<boolean>;
    hasState?: (home: string) => boolean;
    listWindowsProcesses?: () => Promise<WindowsProcess[]>;
    killProcess?: (pid: number) => void;
    cancelPollMs?: number;
    cancelWaitMs?: number;
  } = {},
): Promise<void> {
  let installed: boolean;
  try {
    installed = await (dependencies.installed ?? hasPinnedTool)(home);
  } catch (error) {
    throw Object.assign(
      new Error(error instanceof Error ? error.message : String(error), {
        cause: error,
      }),
      {
        code: LOCALMODELS_KIT_VERIFICATION_FAILED,
      },
    );
  }
  const runtimeDir = path.join(path.resolve(home), "runtime", "localmodels");
  const hasRuntimeDir = dependencies.hasState
    ? dependencies.hasState(home)
    : dependencies.run
      ? true
      : existsSync(runtimeDir);
  const legacyBifrost = hasRuntimeDir
    ? await detectLegacyBifrost(home)
    : {
        present: false,
        addrFile: path.join(runtimeDir, "bifrost-addr"),
      };
  if (!installed || !hasRuntimeDir) {
    if (!options.keepController) {
      await retireLegacyFoundationsController(home, options.signal);
    }
    await retireLegacyBifrostProcess(
      home,
      legacyBifrost,
      options,
      dependencies,
    );
    return;
  }
  const run =
    dependencies.run ??
    ((home, args, options = {}) =>
      runLocalmodelsCommand(
        home,
        args,
        options,
        // A stop never installs a kit, so an unknown Shell version must not
        // downgrade or hide the active kit the caller is stopping.
        () =>
          installedPinnedTool(home, undefined, {
            allowMissingLingerVersion: true,
          }),
        dependencies.runProcess,
      ));
  const deadlineAt =
    options.deadlineAt ?? Date.now() + DEFAULT_STOP_DEADLINE_MS;
  const base = localmodelsBaseDirectory(home);
  const stateDir = localmodelsStateDirectory(home);
  // If an earlier stack-managed or Bifrost release left run records or gateway
  // state behind, reserve budget for a best-effort `stack down` at the end.
  const legacyRunEntries = await Promise.all(
    ["stacks", "runs"].map((dir) =>
      readdir(path.join(stateDir, dir)).catch(() => [] as string[]),
    ),
  );
  const hasLegacyStacks =
    legacyBifrost.present ||
    legacyRunEntries.some((entries) =>
      entries.some((name) => name.endsWith(".run.json")),
    );
  const reserveMs = hasLegacyStacks ? STACK_DOWN_RESERVE_MS : 0;
  const failed: string[] = [];
  const step = async (
    args: string[],
    {
      name = args.slice(0, 2).join(" "),
      report = true,
      timeoutCapMs,
      reserveForStackDown = true,
      legacyBifrostDir,
    }: {
      name?: string;
      report?: boolean;
      timeoutCapMs: number;
      reserveForStackDown?: boolean;
      legacyBifrostDir?: string;
    },
  ) => {
    options.signal.throwIfAborted();
    const remaining = deadlineAt - Date.now();
    const effectiveReserveMs = reserveForStackDown ? reserveMs : 0;
    const availableForPreStep = remaining - effectiveReserveMs;
    if (
      effectiveReserveMs > 0 &&
      availableForPreStep < MIN_STOP_STEP_TIMEOUT_MS
    ) {
      options.log?.(
        `Skipping localmodels ${name} to reserve stop budget for stack down.`,
      );
      if (report) {
        failed.push(
          `localmodels ${name}: skipped to reserve budget for stack down`,
        );
      }
      return {
        code: 1,
        stdout: "",
        stderr: "",
        skipped: true,
      };
    }
    const timeoutMs =
      effectiveReserveMs > 0
        ? Math.min(timeoutCapMs, availableForPreStep)
        : Math.min(timeoutCapMs, Math.max(MIN_STOP_STEP_TIMEOUT_MS, remaining));
    options.log?.(`Stopping the local models (localmodels ${name}).`);
    const startedAt = Date.now();
    const result = await run(home, args, {
      signal: options.signal,
      timeoutMs,
      ...(legacyBifrostDir ? { legacyBifrostDir } : {}),
    }).catch((error: unknown) => {
      options.signal.throwIfAborted();
      return {
        code: 1,
        stdout: JSON.stringify({
          error: error instanceof Error ? error.message : String(error),
        }),
        stderr: "",
      };
    });
    const elapsed = ((Date.now() - startedAt) / 1000).toFixed(1);
    options.log?.(
      result.code === 0
        ? `Stopped localmodels ${name} in ${elapsed}s.`
        : `localmodels ${name} failed in ${elapsed}s.`,
    );
    if (report && result.code !== 0)
      failed.push(`localmodels ${name}: ${stopFailure(result)}`);
    return { ...result, skipped: false };
  };
  const status = await step(
    ["library", "status", "--base-dir", base, "--json"],
    { timeoutCapMs: STOP_PROBE_TIMEOUT_MS },
  );
  const unloadAll = async (models: string[]) => {
    for (let i = 0; i < models.length; i++) {
      const model = models[i]!;
      const result = await step(
        ["library", "unload", model, "--base-dir", base, "--json"],
        {
          name: `library unload ${model}`,
          timeoutCapMs: STOP_UNLOAD_TIMEOUT_MS,
        },
      );
      if (result.skipped) {
        for (const remainingModel of models.slice(i + 1)) {
          failed.push(
            `localmodels library unload ${remainingModel}: skipped to reserve budget for stack down`,
          );
        }
        break;
      }
    }
  };
  if (status.code === 0) {
    let last = status.stdout;
    const allModels = libraryModels(last, () => true);
    const loading = libraryModelsIn(last, "loading");
    const resumable = resumableLibraryModels(last);
    if (!unloadableLibraryModels(last) || !loading || !resumable)
      failed.push("localmodels library status: no model list");
    // Record active models before cancelling or unloading so the next launch
    // restores them across quit, reboot, or upgrade stops regardless of active
    // model source mode. Never wipe an already-pending non-empty list when a
    // chained stop (such as Windows setup `--stop` after a quit) finds models
    // already idle.
    if (resumable) {
      try {
        const existing = await readResumeLocalModels(home);
        if (resumable.length > 0) {
          await writeResumeLocalModels(home, [
            ...resumable,
            ...(existing ?? []),
          ]);
        } else if (allModels && allModels.length > 0 && !existing?.length) {
          await writeResumeLocalModels(home, []);
        }
      } catch (error) {
        options.log?.(
          `Could not record local models for next launch: ${error instanceof Error ? error.message : String(error)}.`,
        );
      }
    }
    // A load left running would make its model resident after the app is
    // gone. A cancel that fails because the load just finished is not a
    // failure: that model is unloaded below.
    const cancelFailures = new Map<string, string>();
    for (const model of loading ?? []) {
      const name = `library cancel ${model}`;
      const result = await step(
        ["library", "cancel", model, "--base-dir", base, "--json"],
        { name, report: false, timeoutCapMs: STOP_PROBE_TIMEOUT_MS },
      );
      if (result.skipped) break;
      if (result.code !== 0)
        cancelFailures.set(
          model,
          `localmodels ${name}: ${stopFailure(result)}`,
        );
    }
    if (loading?.length) {
      // A cancelled load leaves loading only once its engine stopped.
      const deadline =
        Date.now() + (dependencies.cancelWaitMs ?? CANCEL_WAIT_MS);
      for (;;) {
        const again = await step(
          ["library", "status", "--base-dir", base, "--json"],
          {
            name: "library status",
            report: false,
            timeoutCapMs: STOP_PROBE_TIMEOUT_MS,
          },
        );
        if (again.skipped) break;
        if (again.code === 0 && libraryModelsIn(again.stdout, "loading"))
          last = again.stdout;
        if (!libraryModelsIn(last, "loading")?.length || Date.now() >= deadline)
          break;
        await sleep(
          dependencies.cancelPollMs ?? CANCEL_POLL_MS,
          options.signal,
        );
      }
      for (const model of libraryModelsIn(last, "loading") ?? [])
        failed.push(
          cancelFailures.get(model) ??
            `localmodels library cancel ${model}: still loading`,
        );
    }
    await unloadAll(unloadableLibraryModels(last) ?? []);
  }
  if (existsSync(path.join(stateDir, "speech"))) {
    const speechStatus = await step(
      ["speech", "status", "--base-dir", base, "--json"],
      {
        name: "speech status",
        report: false,
        timeoutCapMs: STOP_PROBE_TIMEOUT_MS,
      },
    );
    if (speechStatus.skipped) {
      failed.push(
        "localmodels speech status: skipped to reserve budget for stack down",
      );
    } else if (speechStatus.code === 0) {
      const parsed = parseSidecarStatusForStop(speechStatus.stdout);
      for (const model of parsed.activeJobs) {
        const result = await step(
          ["speech", "cancel", model, "--base-dir", base, "--json"],
          {
            name: `speech cancel ${model}`,
            report: false,
            timeoutCapMs: STOP_PROBE_TIMEOUT_MS,
          },
        );
        if (result.skipped) break;
      }
      if (parsed.shouldStop) {
        await step(["speech", "stop", "--base-dir", base, "--json"], {
          name: "speech stop",
          timeoutCapMs: STOP_UNLOAD_TIMEOUT_MS,
        });
      }
    }
  }
  const ttsStateDir = path.join(stateDir, "tts");
  if (await hasActiveTtsState(ttsStateDir)) {
    const ttsStatus = await step(
      ["tts", "status", "--base-dir", base, "--json"],
      {
        name: "tts status",
        report: false,
        timeoutCapMs: STOP_PROBE_TIMEOUT_MS,
      },
    );
    if (ttsStatus.skipped) {
      failed.push(
        "localmodels tts status: skipped to reserve budget for stack down",
      );
    } else if (ttsStatus.code === 0) {
      const parsed = parseSidecarStatusForStop(ttsStatus.stdout);
      for (const model of parsed.activeJobs) {
        const result = await step(
          ["tts", "cancel", model, "--base-dir", base, "--json"],
          {
            name: `tts cancel ${model}`,
            report: false,
            timeoutCapMs: STOP_PROBE_TIMEOUT_MS,
          },
        );
        if (result.skipped) break;
      }
      if (parsed.shouldStop) {
        await step(["tts", "stop", "--base-dir", base, "--json"], {
          name: "tts stop",
          timeoutCapMs: STOP_UNLOAD_TIMEOUT_MS,
        });
      }
    } else {
      options.log?.(
        `Skipping localmodels tts stop: tts status exited with ${stopFailure(ttsStatus)}.`,
      );
    }
  }
  if (!options.keepController) {
    await retireLegacyFoundationsController(home, options.signal);
  }
  // Ask localmodels to bring down legacy stack run records or Bifrost gateway
  // best-effort so upgraded installs never leak legacy engines or gateways.
  if (hasLegacyStacks) {
    await step(["stack", "down", "--json"], {
      name: "stack down",
      report: false,
      timeoutCapMs: STOP_STACK_DOWN_TIMEOUT_MS,
      reserveForStackDown: false,
      ...(legacyBifrost.bifrostDir
        ? { legacyBifrostDir: legacyBifrost.bifrostDir }
        : {}),
    });
  }
  await retireLegacyBifrostProcess(home, legacyBifrost, options, dependencies);
  if (failed.length) throw new Error(failed.join("; "));
}

async function hasActiveTtsState(ttsStateDir: string): Promise<boolean> {
  if (
    existsSync(path.join(ttsStateDir, "runtime.json")) ||
    existsSync(path.join(ttsStateDir, "server.pid"))
  ) {
    return true;
  }
  const jobEntries = await readdir(path.join(ttsStateDir, "jobs")).catch(
    () => [] as string[],
  );
  return jobEntries.some(
    (name) => name.endsWith(".json") || name.endsWith(".pid"),
  );
}

function parseSidecarStatusForStop(stdout: string): {
  activeJobs: string[];
  shouldStop: boolean;
} {
  try {
    const doc = JSON.parse(stdout) as {
      models?: { id?: unknown; state?: unknown }[];
      runtime?: { running?: unknown; state?: unknown };
    };
    const activeJobs: string[] = [];
    let hasLoadedOrLoading = false;
    if (Array.isArray(doc.models)) {
      for (const model of doc.models) {
        if (!isLocalModelId(model?.id) || typeof model?.state !== "string")
          continue;
        if (model.state === "downloading" || model.state === "loading") {
          activeJobs.push(model.id);
        }
        if (model.state === "loading" || model.state === "loaded") {
          hasLoadedOrLoading = true;
        }
      }
    }
    const running = doc.runtime?.running === true;
    return { activeJobs, shouldStop: running || hasLoadedOrLoading };
  } catch {
    return { activeJobs: [], shouldStop: false };
  }
}
const STOPPED_DOWNLOAD_ERROR_CODES = new Set([
  "DOWNLOAD_FAILED",
  "NETWORK_UNAVAILABLE",
  "DISK_INSUFFICIENT",
]);

const NON_RECOVERABLE_FAILED_ERROR_CODES = new Set([
  ...STOPPED_DOWNLOAD_ERROR_CODES,
  "INVALID_STATE",
]);

/**
 * Reports whether a failed library model row represents a stopped download
 * rather than a downloaded model whose server or load failed.
 */
export function isStoppedDownloadErrorCode(code: unknown): boolean {
  return typeof code === "string" && STOPPED_DOWNLOAD_ERROR_CODES.has(code);
}

/**
 * Reports whether a failed library model row cannot be automatically unloaded
 * or reloaded on startup (stopped downloads and retired INVALID_STATE models).
 */
export function isNonRecoverableFailedErrorCode(code: unknown): boolean {
  return (
    typeof code === "string" && NON_RECOVERABLE_FAILED_ERROR_CODES.has(code)
  );
}

// Parses `library status` JSON output and returns valid model IDs matching
// include, or undefined when stdout is not a status report.
function libraryModels(
  stdout: string,
  include: (model: { id: string; state?: unknown; error?: unknown }) => boolean,
): string[] | undefined {
  try {
    const models = (JSON.parse(stdout) as { models?: unknown }).models;
    if (!Array.isArray(models)) return undefined;
    return models.flatMap(
      (model: { id?: unknown; state?: unknown; error?: unknown }) => {
        if (!isLibraryModelId(model?.id)) return [];
        return include({ id: model.id, state: model.state, error: model.error })
          ? [model.id]
          : [];
      },
    );
  } catch {
    return undefined;
  }
}
// The ids of the models `library status` reports in state, or undefined
// when its output is not a status report.
function libraryModelsIn(
  stdout: string,
  state: "loaded" | "loading",
): string[] | undefined {
  return libraryModels(stdout, (model) => model.state === state);
}
function isRecoverableFailedLibraryModel(error: unknown): boolean {
  const errorCode =
    error && typeof error === "object"
      ? (error as { code?: unknown }).code
      : undefined;
  return !isNonRecoverableFailedErrorCode(errorCode);
}
// The ids of the models `library status` reports as loaded or failed after a
// server/load failure (excluding stopped downloads, which hold no library
// record to unload), or undefined when its output is not a status report.
function unloadableLibraryModels(stdout: string): string[] | undefined {
  return libraryModels(stdout, (model) => {
    if (model.state === "loaded") return true;
    if (model.state !== "failed") return false;
    return isRecoverableFailedLibraryModel(model.error);
  });
}
// The ids of models active before stop that should be restored on next launch:
// loaded, currently loading, or failed after a server/load failure (excluding
// stopped downloads).
function resumableLibraryModels(stdout: string): string[] | undefined {
  const ids = libraryModels(stdout, (model) => {
    if (model.state === "loaded" || model.state === "loading") return true;
    if (model.state !== "failed") return false;
    return isRecoverableFailedLibraryModel(model.error);
  });
  return ids ? uniqueLibraryModelIds(ids) : undefined;
}
// A failed step's structured cause: the library's error code, the tool's
// error, or its exit status.
function stopFailure(result: { code: number; stdout: string }): string {
  try {
    const report = JSON.parse(result.stdout) as {
      code?: unknown;
      error?: unknown;
    };
    if (
      typeof report.code === "string" &&
      /^[A-Z][A-Z_]{0,63}$/.test(report.code)
    )
      return report.code;
    if (typeof report.error === "string" && report.error) return report.error;
  } catch {
    // No report: the exit status is all there is.
  }
  return `exit ${result.code}`;
}
async function hasPinnedTool(home: string): Promise<boolean> {
  return (
    (await installedPinnedTool(home, undefined, {
      allowMissingLingerVersion: true,
    })) !== undefined
  );
}
async function verifyInstalledWithRepairLock<T>(
  directory: string,
  checkInstalled: (
    access: "ready" | "repair" | "inspect",
  ) => Promise<T | undefined>,
): Promise<T | undefined> {
  const needingRepair = await linuxKitsNeedingRepair(directory);
  if (needingRepair.length) {
    const lock = path.join(path.dirname(directory), "lock");
    await privateDirectory(lock);
    try {
      return await withInstanceLock({ root: lock } as Instance, async () => {
        await restoreRetainedKits(needingRepair, directory);
        return checkInstalled("repair");
      });
    } catch (error) {
      if ((error as { code?: unknown })?.code !== INSTANCE_BUSY) throw error;
      // Setup owns the repair. Quit can still verify and use the pinned package.
      return checkInstalled("inspect");
    }
  }
  return checkInstalled("ready");
}

/**
 * Verifies and returns the already-installed pinned localmodels kit (or dev
 * override) without downloading anything, returning undefined when no kit is
 * installed and throwing when a present kit fails verification.
 */
export async function installedPinnedTool(
  home: string,
  pinnedSource?: LocalmodelsToolSource,
  options: {
    lingerVersion?: string;
    daemonVersion?: string;
    allowMissingLingerVersion?: boolean;
    retireStale?: boolean;
    platform?: NodeJS.Platform;
    arch?: string;
    publicKeys?: Readonly<Record<string, KeyObject | string>>;
  } = {},
): Promise<LocalmodelsToolLocation | undefined> {
  const devTool = configuredDevTool();
  if (devTool) return devTool;
  const resolved = await resolveEffectiveToolSource(
    home,
    pinnedSource ?? pinnedToolSource(),
    {
      retireStale: options.retireStale ?? false,
      ...(options.lingerVersion !== undefined
        ? { lingerVersion: options.lingerVersion }
        : {}),
      ...(options.daemonVersion !== undefined
        ? { daemonVersion: options.daemonVersion }
        : {}),
      ...(options.allowMissingLingerVersion !== undefined
        ? { allowMissingLingerVersion: options.allowMissingLingerVersion }
        : {}),
      ...(options.platform ? { platform: options.platform } : {}),
      ...(options.arch ? { arch: options.arch } : {}),
      ...(options.publicKeys ? { publicKeys: options.publicKeys } : {}),
    },
  );
  const source = resolved.source;
  if (!source) return;
  const directory = kitDirectory(home, source);
  try {
    let resolvedRuntimePython: string | undefined;
    if (source.pythonRuntime) {
      const rtDir = runtimeDirectory(home, source.pythonRuntime);
      const rt = await verifyInstalledWithRepairLock(rtDir, (access) =>
        installedRuntime(rtDir, source.pythonRuntime!, access),
      );
      if (!rt) return undefined;
      resolvedRuntimePython = rt.python;
    }
    return await verifyInstalledWithRepairLock(directory, (access) =>
      installedKit(directory, source, access, resolvedRuntimePython),
    );
  } catch (cause) {
    throw new Error(
      "Cannot stop local models: the installed tool kit could not be verified. Start Linger to repair the kit, then try again.",
      { cause },
    );
  }
}
/**
 * The kit this release pins, from the installer's published metadata
 * (LINGER_LOCALMODELS_TOOL_JSON), or undefined when it ships none. The one
 * reader of that variable.
 */
export function pinnedToolSource(): LocalmodelsToolSource | undefined {
  if (configuredDevTool()) {
    return {
      url: "https://dev.invalid/localmodels.tgz",
      sha256: "0".repeat(64),
      bytes: 1,
      sourceCommit: "0".repeat(40),
      manifestSha256: "0".repeat(64),
    };
  }
  const raw = process.env.LINGER_LOCALMODELS_TOOL_JSON;
  return raw ? validateToolSource(JSON.parse(raw)) : undefined;
}
function kitDirectory(home: string, source: LocalmodelsToolSource): string {
  return path.join(path.resolve(home), "tools", "localmodels", source.sha256);
}
function runtimeDirectory(
  home: string,
  runtime: LocalmodelsPythonRuntimeSource,
): string {
  return path.join(
    path.resolve(home),
    "tools",
    "localmodels",
    "python",
    runtime.sha256,
  );
}
/** Where the foundations controller of a home keeps its state. */
export function modelServicesRoot(home: string): string {
  return path.join(path.resolve(home), "runtime", "model-services");
}
export async function readPublishedTool(
  file: string,
): Promise<LocalmodelsToolSource | undefined> {
  let value: { platform?: unknown; arch?: unknown; localmodelsTool?: unknown };
  try {
    value = JSON.parse(await readFile(file, "utf8"));
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return;
    throw error;
  }
  if (value.localmodelsTool === undefined) return;
  if (value.platform !== process.platform || value.arch !== process.arch)
    throw new Error(
      "Upstream tool distribution target does not match this computer.",
    );
  return validateToolSource(value.localmodelsTool);
}
