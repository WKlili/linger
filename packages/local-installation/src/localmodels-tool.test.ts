import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, renameSync, rmSync } from "node:fs";
import {
  chmod,
  mkdtemp,
  mkdir,
  writeFile,
  rm,
  readFile,
  readdir,
  realpath,
  rename,
  stat,
  utimes,
  symlink,
  link,
} from "node:fs/promises";
import { createHash } from "node:crypto";
import path from "node:path";
import os from "node:os";
import { tarCommand } from "./archive.js";
import {
  atomicPrivate,
  INSTANCE_BUSY,
  withInstanceLock,
  type Instance,
} from "./instance.js";
import {
  LEGACY_REGION_SCHEMA,
  legacyRuntimeRegionFile,
  REGION_SCHEMA,
  regionFile,
} from "./region.js";
import { requestUrlText } from "@linger/service-kit";
import { afterEach, expect, test, vi } from "vitest";
import {
  BUNDLED_LOCALMODELS_KIT_FILENAME,
  BUNDLED_LOCALMODELS_RUNTIME_FILENAME,
  bundledRuntimeArchivePath,
  bundledToolArchivePath,
  clearResumeLocalModels,
  configuredDevTool,
  ensureLocalmodelsTool,
  installedPinnedTool,
  isStoppedDownloadErrorCode,
  localmodelsLegacyToolsMarkerFile,
  localmodelsResumeModelsFile,
  localmodelsStateDirectory,
  localmodelsToolsDirectory,
  readOnDiskLoadedLibraryModels,
  readPublishedTool,
  readResumeLocalModels,
  runLocalmodels,
  stopLocalmodels,
  validateToolSource,
  withLocalmodelsToolCache,
  writeResumeLocalModels,
  type LocalmodelsPythonRuntimeSource,
  type LocalmodelsToolSource,
} from "./localmodels-tool.js";
const roots: string[] = [];
async function reopenDirectories(directory: string): Promise<void> {
  await chmod(directory, 0o700);
  for (const entry of await readdir(directory, { withFileTypes: true }))
    if (entry.isDirectory())
      await reopenDirectories(path.join(directory, entry.name));
}
afterEach(async () => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  await Promise.all(
    roots.splice(0).map(async (p) => {
      // macOS kits and legacy Linux fixtures can still be sealed.
      if (process.platform !== "win32" && existsSync(p))
        await reopenDirectories(p);
      await rm(p, { recursive: true, force: true });
    }),
  );
});
const hash = (b: string | Buffer) =>
  createHash("sha256").update(b).digest("hex");
async function fixture() {
  const home = await mkdtemp(path.join(os.tmpdir(), "linger-model-tool-"));
  roots.push(home);
  // A region resolved earlier, so no test probes the registries.
  await mkdir(path.dirname(regionFile(home)), { recursive: true });
  await writeFile(
    regionFile(home),
    JSON.stringify({
      schema: REGION_SCHEMA,
      region: "global",
      resolved_at: new Date().toISOString(),
      method: "probe",
    }),
  );
  const manifest = {
    schemaVersion: 1,
    platform: process.platform,
    arch: process.arch,
    sourceCommit: "a".repeat(40),
    python: "python/python",
    moduleDir: "modules",
    assets: {
      "python/python": hash("python"),
      "modules/localmodels/__init__.py": hash("package"),
    },
  };
  const body = JSON.stringify(manifest);
  const source = {
    url: "https://example.com/tool.tgz",
    sha256: "b".repeat(64),
    bytes: 100,
    manifestSha256: hash(body),
    sourceCommit: "a".repeat(40),
  };
  const directory = path.join(home, "tools", "localmodels", source.sha256);
  await mkdir(path.join(directory, "python"), { recursive: true, mode: 0o700 });
  await mkdir(path.join(directory, "modules/localmodels"), { recursive: true });
  if (process.platform === "linux") await chmod(directory, 0o700);
  await writeFile(path.join(directory, "tool.json"), body, { mode: 0o600 });
  await writeFile(path.join(directory, "python/python"), "python", {
    mode: 0o700,
  });
  await writeFile(
    path.join(directory, "modules/localmodels/__init__.py"),
    "package",
  );
  return { home, source, directory };
}
// The published archive of the fixture kit: an npm tarball, whose files sit
// under package/. The fixture's own directory is moved into it.
async function packed(
  f: Awaited<ReturnType<typeof fixture>>,
  tarOptions: string[] = [],
) {
  const root = path.join(f.home, "packed");
  await mkdir(root);
  await rename(f.directory, path.join(root, "package"));
  const archive = path.join(f.home, "kit.tgz");
  execFileSync(
    tarCommand(),
    [...tarOptions, "-czf", archive, "-C", root, "package"],
    {
      env: { ...process.env, COPYFILE_DISABLE: "1" },
    },
  );
  return readFile(archive);
}
test("requires a fixed authenticated-free tool source and source identity", () => {
  expect(() =>
    validateToolSource({
      url: "https://example.com/tool",
      sha256: "a".repeat(64),
      bytes: 1,
    }),
  ).toThrow();
  expect(() =>
    validateToolSource({
      url: "https://user:pass@example.com/tool",
      sha256: "a".repeat(64),
      bytes: 1,
      sourceCommit: "b".repeat(40),
      manifestSha256: "c".repeat(64),
    }),
  ).toThrow();
});
test("reuses only a complete checksum-verified private upstream kit", async () => {
  const f = await fixture();
  const tool = await ensureLocalmodelsTool(f.home, {}, { source: f.source });
  expect(tool.python).toBe(path.join(f.directory, "python/python"));
  await chmod(path.join(f.directory, "modules/localmodels"), 0o700);
  await chmod(path.join(f.directory, "modules/localmodels/__init__.py"), 0o600);
  await writeFile(
    path.join(f.directory, "modules/localmodels/__init__.py"),
    "corrupt",
  );
  // The altered kit is replaced from its pinned source, never trusted as is.
  await expect(
    ensureLocalmodelsTool(
      f.home,
      {},
      {
        source: f.source,
        fetcher: async () => new Response("not the kit", { status: 200 }),
      },
    ),
  ).rejects.toThrow(/checksum|size|SHA/i);
});
test("hashes a verified kit again only where an asset's size or time changed", async () => {
  const f = await fixture();
  const file = path.join(f.directory, "modules/localmodels/__init__.py");
  // Whole seconds, which utimes sets exactly.
  const time = 1_800_000_000;
  await utimes(file, time, time);
  await ensureLocalmodelsTool(f.home, {}, { source: f.source });
  const stamps = JSON.parse(
    await readFile(`${f.directory}.verified.json`, "utf8"),
  ) as { manifestSha256: string; stamps: Record<string, unknown> };
  expect(stamps.manifestSha256).toBe(f.source.manifestSha256);
  expect(Object.keys(stamps.stamps).sort()).toEqual([
    "modules/localmodels/__init__.py",
    "python/python",
  ]);
  await chmod(path.dirname(file), 0o700);
  await chmod(file, 0o600);
  // Same size and time: the recorded stamp stands for the checksum.
  await writeFile(file, "PACKAGE");
  await utimes(file, time, time);
  await expect(
    ensureLocalmodelsTool(f.home, {}, { source: f.source }),
  ).resolves.toMatchObject({ moduleDir: path.join(f.directory, "modules") });
  // A new time makes it hash the asset, which no longer matches.
  await utimes(file, time, time + 5);
  await expect(
    ensureLocalmodelsTool(
      f.home,
      {},
      {
        source: f.source,
        fetcher: async () => new Response("not the kit", { status: 200 }),
      },
    ),
  ).rejects.toThrow(/checksum|size|SHA/i);
});
test.skipIf(process.platform !== "linux").each(["Node", "rm -rf"])(
  "unpacks a read-only bundled kit privately and allows cleanup with %s",
  async (cleanup) => {
    const f = await fixture();
    const bytes = await packed(f, ["--mode=u=rX,go=rX"]);
    const source = { ...f.source, sha256: hash(bytes), bytes: bytes.length };
    const home = path.join(f.home, ".simplexai");
    const tool = await ensureLocalmodelsTool(
      home,
      {},
      {
        source,
        bundledArchivePath: path.join(f.home, "kit.tgz"),
      },
    );
    const kit = path.dirname(tool.moduleDir);
    for (const [name, mode] of Object.entries({
      ".": 0o700,
      modules: 0o700,
      "modules/localmodels": 0o700,
      "modules/localmodels/__init__.py": 0o600,
      python: 0o700,
      "python/python": 0o700,
      "tool.json": 0o600,
    }))
      expect((await stat(path.join(kit, name))).mode & 0o7777).toBe(mode);
    if (cleanup === "Node") rmSync(home, { recursive: true, force: true });
    else execFileSync("rm", ["-rf", "--", home]);
    expect(existsSync(home)).toBe(false);
  },
);
test.skipIf(process.platform !== "linux")(
  "publishes and reopens a kit with bytecode but no sibling Python source",
  async () => {
    const f = await fixture();
    const relative = path.join("__pycache__", "orphan.cpython-312.pyc");
    const payload = Buffer.alloc(16);
    await mkdir(path.join(f.directory, "modules", "__pycache__"));
    await writeFile(path.join(f.directory, "modules", relative), payload);
    const bytes = await packed(f);
    const source = { ...f.source, sha256: hash(bytes), bytes: bytes.length };
    const tool = await ensureLocalmodelsTool(
      f.home,
      {},
      {
        source,
        bundledArchivePath: path.join(f.home, "kit.tgz"),
      },
    );
    const cache = path.join(tool.moduleDir, relative);
    await chmod(cache, 0o400);
    await chmod(path.dirname(tool.moduleDir), 0o500);
    vi.stubEnv("LINGER_LOCALMODELS_TOOL_JSON", JSON.stringify(source));
    await stopLocalmodels(f.home, { signal: new AbortController().signal });
    expect((await stat(cache)).mode & 0o777).toBe(0o600);
    expect(await readFile(cache)).toEqual(payload);
    expect(existsSync(path.join(tool.moduleDir, "orphan.py"))).toBe(false);
  },
);
test.skipIf(process.platform !== "linux")(
  "an isolated Python child does not replace published bytecode in a writable kit",
  async () => {
    const f = await fixture();
    const module = path.join(f.directory, "modules", "probe.py");
    await writeFile(module, "value = 42\n");
    await utimes(module, 1700000000, 1700000000);
    const cache = execFileSync(
      "python3",
      [
        "-I",
        "-c",
        "import py_compile,sys; print(py_compile.compile(sys.argv[1], invalidation_mode=py_compile.PycInvalidationMode.TIMESTAMP))",
        module,
      ],
      { encoding: "utf8" },
    ).trim();
    const original = await readFile(cache);
    const bytes = await packed(f);
    const source = { ...f.source, sha256: hash(bytes), bytes: bytes.length };
    const tool = await ensureLocalmodelsTool(
      f.home,
      {},
      { source, bundledArchivePath: path.join(f.home, "kit.tgz") },
    );
    execFileSync("python3", [
      "-I",
      "-c",
      "import sys; sys.path.insert(0, sys.argv[1]); import probe; assert probe.value == 42",
      tool.moduleDir,
    ]);
    expect(
      await readFile(
        path.join(tool.moduleDir, "__pycache__", path.basename(cache)),
      ),
    ).toEqual(original);
  },
);
test.skipIf(process.platform !== "linux")(
  "quit reopens a sealed kit without changing files linked from outside the kit",
  async () => {
    const f = await fixture();
    const outside = path.join(f.home, "outside");
    await writeFile(outside, "not part of the kit", { mode: 0o400 });
    await link(outside, path.join(f.directory, "hardlink"));
    await symlink(outside, path.join(f.directory, "symlink"));
    const module = path.join(f.directory, "modules/localmodels/__init__.py");
    await chmod(module, 0o400);
    await chmod(path.dirname(module), 0o500);
    await chmod(f.directory, 0o500);
    vi.stubEnv("LINGER_LOCALMODELS_TOOL_JSON", JSON.stringify(f.source));
    await stopLocalmodels(f.home, { signal: new AbortController().signal });
    expect((await stat(outside)).mode & 0o777).toBe(0o400);
    expect((await stat(module)).mode & 0o777).toBe(0o600);
    rmSync(f.home, { recursive: true, force: true });
  },
);
test.skipIf(process.platform !== "linux").each(["setup", "quit"])(
  "%s proceeds past a broken retained sealed kit and restores the healthy kits",
  async (operation) => {
    const f = await fixture();
    const base = path.dirname(f.directory);
    const broken = path.join(base, "0".repeat(64));
    const healthy = path.join(base, "1".repeat(64));
    await mkdir(broken, { mode: 0o500 });
    // A directory where the old stamp file belonged cannot be unlinked as a file.
    await mkdir(`${broken}.verified.json`);
    await mkdir(healthy, { mode: 0o500 });
    await chmod(f.directory, 0o500);
    if (operation === "setup") {
      const tool = await ensureLocalmodelsTool(
        f.home,
        {},
        { source: f.source },
      );
      expect(tool.python).toBe(path.join(f.directory, "python/python"));
    } else {
      vi.stubEnv("LINGER_LOCALMODELS_TOOL_JSON", JSON.stringify(f.source));
      await stopLocalmodels(f.home, { signal: new AbortController().signal });
    }
    expect((await stat(healthy)).mode & 0o777).toBe(0o700);
    expect((await stat(f.directory)).mode & 0o777).toBe(0o700);
  },
);
test.skipIf(process.platform !== "linux" || process.getuid?.() === 0)(
  "replaces a damaged sealed current kit even when it contains an unreadable directory",
  async () => {
    const f = await fixture();
    const bytes = await packed(f);
    const source = { ...f.source, sha256: hash(bytes), bytes: bytes.length };
    const fetcher = vi.fn(async () => new Response(bytes));
    const tool = await ensureLocalmodelsTool(f.home, {}, { source, fetcher });
    await writeFile(tool.python, "damaged");
    await mkdir(path.join(tool.moduleDir, "unreadable"), { mode: 0 });
    await chmod(path.dirname(tool.moduleDir), 0o500);
    const repaired = await ensureLocalmodelsTool(
      f.home,
      {},
      { source, fetcher },
    );
    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(await readFile(repaired.python, "utf8")).toBe("python");
    expect(await readdir(repaired.moduleDir)).toEqual(["localmodels"]);
  },
);
test.skipIf(process.platform !== "linux")(
  "does not reopen a sealed kit while another process holds the publication lock",
  async () => {
    const f = await fixture();
    await chmod(f.directory, 0o500);
    const lock = path.join(path.dirname(f.directory), "lock");
    await mkdir(lock, { mode: 0o700 });
    await withInstanceLock({ root: lock } as Instance, async () => {
      await expect(
        ensureLocalmodelsTool(f.home, {}, { source: f.source, lockWaitMs: 0 }),
      ).rejects.toHaveProperty("code", INSTANCE_BUSY);
      vi.stubEnv("LINGER_LOCALMODELS_TOOL_JSON", JSON.stringify(f.source));
      await stopLocalmodels(f.home, { signal: new AbortController().signal });
      expect((await stat(f.directory)).mode & 0o777).toBe(0o500);
    });
    await ensureLocalmodelsTool(f.home, {}, { source: f.source });
    expect((await stat(f.directory)).mode & 0o777).toBe(0o700);
  },
);
test.skipIf(process.platform !== "linux").each([true, false])(
  "discards pre-repair stamps instead of persisting them (existing: %s)",
  async (existing) => {
    const f = await fixture();
    const stamps = `${f.directory}.verified.json`;
    await chmod(f.directory, 0o700);
    if (existing) {
      await ensureLocalmodelsTool(f.home, {}, { source: f.source });
      expect(existsSync(stamps)).toBe(true);
    }
    await chmod(f.directory, 0o755);
    await ensureLocalmodelsTool(f.home, {}, { source: f.source });
    expect(existsSync(stamps)).toBe(false);
    await ensureLocalmodelsTool(f.home, {}, { source: f.source });
    expect(existsSync(stamps)).toBe(true);
  },
);
test.skipIf(process.platform !== "darwin")(
  "seals a verified kit read-only so upstream bytecode writes cannot alter it",
  async () => {
    const f = await fixture();
    await ensureLocalmodelsTool(f.home, {}, { source: f.source });
    const mode = async (file: string) =>
      (await stat(path.join(f.directory, file))).mode & 0o777;
    expect(await mode(".")).toBe(0o500);
    expect(await mode("modules/localmodels")).toBe(0o500);
    expect(await mode("python/python")).toBe(0o500);
    expect(await mode("modules/localmodels/__init__.py")).toBe(0o400);
  },
);
test.skipIf(process.platform !== "win32")(
  "seals verified Windows files against bytecode replacement and republishes a damaged kit",
  async () => {
    const f = await fixture();
    await chmod(path.join(f.directory, "tool.json"), 0o400);
    const bytes = await packed(f);
    const source = { ...f.source, sha256: hash(bytes), bytes: bytes.length };
    const fetcher = vi.fn(async () => new Response(bytes));
    const tool = await ensureLocalmodelsTool(f.home, {}, { source, fetcher });
    const manifest = path.join(tool.moduleDir, "..", "tool.json");
    expect((await stat(manifest)).mode & 0o200).toBe(0);
    const file = path.join(tool.moduleDir, "localmodels/__init__.py");
    const replacement = path.join(path.dirname(file), "__init__.py.tmp");
    await writeFile(replacement, "changed bytecode");
    await expect(rename(replacement, file)).rejects.toHaveProperty(
      "code",
      "EPERM",
    );
    await expect(readFile(file, "utf8")).resolves.toBe("package");

    await chmod(file, 0o600);
    await writeFile(file, "damaged");
    await ensureLocalmodelsTool(f.home, {}, { source, fetcher });
    expect(fetcher).toHaveBeenCalledTimes(2);
    await expect(readFile(file, "utf8")).resolves.toBe("package");
    expect((await stat(file)).mode & 0o200).toBe(0);
    expect(await readdir(path.dirname(file))).toEqual(["__init__.py"]);
  },
  60_000,
);
test.skipIf(process.platform === "win32")(
  "repairs a kit altered after verification by fetching the same pinned archive",
  async () => {
    const f = await fixture();
    const bytes = await packed(f);
    const source = { ...f.source, sha256: hash(bytes), bytes: bytes.length };
    const directory = path.join(f.home, "tools/localmodels", source.sha256);
    const first = vi.fn(async () => new Response(bytes));
    await ensureLocalmodelsTool(f.home, {}, { source, fetcher: first });
    expect(first).toHaveBeenCalledTimes(1);
    // Simulate a Python child recompiling bytecode inside the kit.
    await chmod(path.join(directory, "modules/localmodels"), 0o700);
    await mkdir(path.join(directory, "modules/localmodels/__pycache__"));
    await chmod(path.join(directory, "modules/localmodels/__init__.py"), 0o600);
    await writeFile(
      path.join(directory, "modules/localmodels/__init__.py"),
      "recompiled",
    );
    const events: string[] = [];
    const repair = vi.fn(async () => new Response(bytes));
    const tool = await ensureLocalmodelsTool(
      f.home,
      { onEvent: (event) => events.push(event.message) },
      { source, fetcher: repair },
    );
    expect(repair).toHaveBeenCalledTimes(1);
    expect(events).toContain(
      "Repairing the model and Harness installation tool…",
    );
    expect(tool.moduleDir).toBe(path.join(directory, "modules"));
    expect(
      await readFile(
        path.join(directory, "modules/localmodels/__init__.py"),
        "utf8",
      ),
    ).toBe("package");
    expect(await readdir(path.join(directory, "modules/localmodels"))).toEqual([
      "__init__.py",
    ]);
    expect((await stat(directory)).mode & 0o777).toBe(
      process.platform === "linux" ? 0o700 : 0o500,
    );
    expect(
      (await readdir(path.join(f.home, "tools/localmodels"))).filter((name) =>
        /^(?:invalid|pending)-|\.tgz$/.test(name),
      ),
    ).toEqual([]);
  },
);
test.skipIf(process.platform === "win32")(
  "installs the published kit, whose files sit under package/",
  async () => {
    const f = await fixture();
    const bytes = await packed(f);
    const source = { ...f.source, sha256: hash(bytes), bytes: bytes.length };
    const directory = path.join(f.home, "tools/localmodels", source.sha256);
    const tool = await ensureLocalmodelsTool(
      f.home,
      {},
      { source, fetcher: async () => new Response(bytes) },
    );
    expect(tool.python).toBe(path.join(directory, "python/python"));
    expect((await readdir(directory)).sort()).toEqual([
      "modules",
      "python",
      "tool.json",
    ]);
    expect((await stat(directory)).mode & 0o777).toBe(
      process.platform === "linux" ? 0o700 : 0o500,
    );
  },
);
test.skipIf(process.platform === "win32")(
  "installing a newer pinned kit preserves the previous release's kit for existing stack deployments",
  async () => {
    const older = await fixture();
    const olderPython = path.join(older.directory, "python/python");
    if (process.platform === "linux") {
      await chmod(olderPython, 0o500);
      await chmod(path.dirname(olderPython), 0o500);
      await chmod(older.directory, 0o500);
    }
    const newer = await fixture();
    const newerBytes = await packed(newer);
    const newerSource = {
      ...newer.source,
      sha256: hash(newerBytes),
      bytes: newerBytes.length,
    };
    const installed = await ensureLocalmodelsTool(
      older.home,
      {},
      { source: newerSource, fetcher: async () => new Response(newerBytes) },
    );
    expect(installed.python).toBe(
      path.join(
        older.home,
        "tools/localmodels",
        newerSource.sha256,
        "python/python",
      ),
    );
    // Existing deployments created by the earlier release (for example
    // slot_cache.py on macOS/Linux) reference the previous kit's Python binary
    // in argv[0]; `stack up` requires it to remain on disk across upgrades.
    expect((await stat(olderPython)).isFile()).toBe(true);
    if (process.platform === "linux") {
      expect((await stat(olderPython)).mode & 0o777).toBe(0o700);
      rmSync(older.home, { recursive: true, force: true });
    }
  },
);
test.skipIf(process.platform === "win32")(
  "downloads the kit from the publisher's mirror when the primary host fails",
  async () => {
    const f = await fixture();
    const bytes = await packed(f);
    const source = {
      ...f.source,
      mirrors: ["https://mirror.example/tool.tgz"],
      sha256: hash(bytes),
      bytes: bytes.length,
    };
    const hosts: string[] = [];
    const tool = await ensureLocalmodelsTool(
      f.home,
      {},
      {
        source,
        fetcher: async (url) => {
          hosts.push(new URL(url as URL).host);
          return new URL(url as URL).host === "example.com"
            ? new Response("missing", { status: 404 })
            : new Response(bytes);
        },
      },
    );
    expect(hosts).toEqual(["example.com", "mirror.example"]);
    expect(tool.moduleDir).toBe(
      path.join(f.home, "tools/localmodels", source.sha256, "modules"),
    );
  },
);
test.skipIf(process.platform === "win32")(
  "downloads the kit from the npm China mirror first in the cn region",
  async () => {
    const f = await fixture();
    const bytes = await packed(f);
    const npm = "https://registry.npmjs.org/@simplexai/kit/-/kit-1.tgz";
    const mirror =
      "https://cdn.npmmirror.com/packages/@simplexai/kit/1/kit-1.tgz";
    const source = {
      ...f.source,
      mirrors: [npm, mirror],
      sha256: hash(bytes),
      bytes: bytes.length,
    };
    await writeFile(
      regionFile(f.home),
      JSON.stringify({
        schema: REGION_SCHEMA,
        region: "cn",
        resolved_at: new Date().toISOString(),
        method: "probe",
      }),
    );
    const requested: string[] = [];
    await ensureLocalmodelsTool(
      f.home,
      {},
      {
        source,
        fetcher: async (url) => {
          requested.push(requestUrlText(url));
          return new Response(bytes);
        },
      },
    );
    expect(requested).toEqual([mirror]);
  },
);
// A refused member must reject the install, not leave the extraction pending.
for (const [label, add] of [
  [
    "a symlink",
    (kit: string) => symlink("/etc/passwd", path.join(kit, "link")),
  ],
  [
    "a hard link",
    (kit: string) =>
      link(path.join(kit, "tool.json"), path.join(kit, "tool-copy.json")),
  ],
  [
    "a Windows superscript device name",
    (kit: string) => writeFile(path.join(kit, "COM\u00b9.py"), "x\n"),
  ],
  [
    "a Windows console alias",
    (kit: string) => writeFile(path.join(kit, "CONIN$.txt"), "x\n"),
  ],
] as const)
  test.skipIf(process.platform === "win32")(
    `rejects a kit archive holding ${label} instead of hanging`,
    async () => {
      const f = await fixture();
      await chmod(f.directory, 0o700);
      await add(f.directory);
      const archive = path.join(f.home, "kit.tgz");
      execFileSync(tarCommand(), ["-czf", archive, "-C", f.directory, "."], {
        env: { ...process.env, COPYFILE_DISABLE: "1" },
      });
      await rm(f.directory, { recursive: true, force: true });
      const bytes = await readFile(archive);
      const source = { ...f.source, sha256: hash(bytes), bytes: bytes.length };
      await expect(
        ensureLocalmodelsTool(
          f.home,
          {},
          { source, fetcher: async () => new Response(bytes) },
        ),
      ).rejects.toThrow("Unsafe upstream tool archive.");
      expect(
        (await readdir(path.join(f.home, "tools/localmodels"))).filter((name) =>
          /^pending-|\.tgz$/.test(name),
        ),
      ).toEqual([]);
    },
    5000,
  );
test("does not silently fall back to a user Python or local implementation", async () => {
  const f = await fixture();
  vi.stubEnv("LINGER_LOCALMODELS_TOOL_JSON", "");
  await expect(ensureLocalmodelsTool(f.home)).rejects.toThrow(
    /distribution|metadata/i,
  );
});
test("invokes the verified upstream module with isolated module and state paths", async () => {
  const f = await fixture();
  vi.stubEnv("LINGER_LOCALMODELS_TOOL_JSON", JSON.stringify(f.source));
  const run = vi.fn(async () => ({ code: 0, stdout: "{}", stderr: "" }));
  await runLocalmodels(
    f.home,
    ["setup", "inspect", "--json"],
    {
      input: "private",
      env: { PYTHONPATH: "/untrusted", LOCALMODELS_STATE: "/untrusted" },
    },
    { run },
  );
  expect(run).toHaveBeenCalledWith(
    path.join(f.directory, "python/python"),
    ["-P", "-s", "-m", "localmodels", "setup", "inspect", "--json"],
    expect.objectContaining({
      input: "private",
      env: expect.objectContaining({
        PYTHONPATH: path.join(f.directory, "modules"),
        LOCALMODELS_STATE: path.join(f.home, "runtime/localmodels/state"),
        PYTHONUTF8: "1",
        PYTHONIOENCODING: "utf-8",
      }),
    }),
  );
  expect(await readFile(path.join(f.directory, "tool.json"), "utf8")).toContain(
    "sourceCommit",
  );
});
test("forces Python UTF-8 mode and strips conflicting case variants from the environment", async () => {
  const f = await fixture();
  vi.stubEnv("LINGER_LOCALMODELS_TOOL_JSON", JSON.stringify(f.source));
  vi.stubEnv("PYTHONUTF8", "0");
  vi.stubEnv("pythonutf8", "0");
  vi.stubEnv("PYTHONIOENCODING", "gbk");
  vi.stubEnv("PythonIOEncoding", "cp936");
  const run = vi.fn(async () => ({ code: 0, stdout: "{}", stderr: "" }));
  await runLocalmodels(
    f.home,
    ["foundations", "stop", "--json"],
    {
      env: {
        PYTHONUTF8: "0",
        PythonUtf8: "0",
        PYTHONIOENCODING: "cp932",
        pythonioencoding: "cp949",
      },
    },
    { run },
  );
  expect(run).toHaveBeenCalledTimes(1);
  const env = (
    run.mock.calls[0] as unknown as [
      string,
      string[],
      { env: NodeJS.ProcessEnv },
    ]
  )[2].env;
  expect(env.PYTHONUTF8).toBe("1");
  expect(env.PYTHONIOENCODING).toBe("utf-8");
  expect(
    Object.keys(env).filter((key) => key.toUpperCase() === "PYTHONUTF8"),
  ).toEqual(["PYTHONUTF8"]);
  expect(
    Object.keys(env).filter((key) => key.toUpperCase() === "PYTHONIOENCODING"),
  ).toEqual(["PYTHONIOENCODING"]);
});
test("passes auto for a probe or fallback cache and the user region when chosen", async () => {
  const f = await fixture();
  vi.stubEnv("LINGER_LOCALMODELS_TOOL_JSON", JSON.stringify(f.source));
  vi.stubEnv("SIMPLEX_REGION", "auto");
  await writeFile(
    regionFile(f.home),
    JSON.stringify({
      schema: REGION_SCHEMA,
      region: "cn",
      resolved_at: new Date().toISOString(),
      method: "fallback",
      host_net_fp: "kept",
    }),
  );
  const run = vi.fn(async () => ({ code: 0, stdout: "{}", stderr: "" }));
  for (const args of [
    ["stack", "apply", "--json"],
    ["foundations", "start", "--json"],
    ["harness", "apply", "plan", "--jsonl"],
  ])
    await runLocalmodels(
      f.home,
      args,
      { env: { SIMPLEX_REGION: "global" } },
      { run },
    );
  expect(run).toHaveBeenCalledTimes(3);
  for (const call of run.mock.calls as unknown as [
    string,
    string[],
    { env: NodeJS.ProcessEnv },
  ][]) {
    expect(call[2].env.SIMPLEX_REGION).toBe("auto");
    expect(call[2].env.SIMPLEX_REGION_FILE).toBeUndefined();
  }

  await writeFile(
    regionFile(f.home),
    JSON.stringify({
      schema: REGION_SCHEMA,
      region: "cn",
      resolved_at: new Date(Date.now() - 48 * 60 * 60_000).toISOString(),
      method: "user",
    }),
  );
  await runLocalmodels(f.home, ["harness", "status", "--json"], {}, { run });
  const userEnv = (
    run.mock.calls.at(-1) as unknown as [
      string,
      string[],
      { env: NodeJS.ProcessEnv },
    ]
  )[2].env;
  expect(userEnv.SIMPLEX_REGION).toBe("cn");
  expect(userEnv.SIMPLEX_REGION_FILE).toBeUndefined();
});
test("passes SIMPLEX_REGION=auto and strips SIMPLEX_REGION_FILE on a cold home without probing npm registries", async () => {
  const f = await fixture();
  await rm(regionFile(f.home));
  vi.stubEnv("LINGER_LOCALMODELS_TOOL_JSON", JSON.stringify(f.source));
  vi.stubEnv("SIMPLEX_REGION", "");
  vi.stubEnv("SIMPLEX_REGION_FILE", "/inherited/region.json");
  const fetcher = vi.fn();
  vi.stubGlobal("fetch", fetcher);
  const run = vi.fn(async () => ({ code: 0, stdout: "{}", stderr: "" }));

  await runLocalmodels(
    f.home,
    ["harness", "status", "--json"],
    {
      env: {
        simplex_region: "cn",
        simplex_region_file: "/override/region.json",
      },
    },
    { run },
  );

  expect(fetcher).not.toHaveBeenCalled();
  expect(run).toHaveBeenCalledTimes(1);
  const env = (
    run.mock.calls[0] as unknown as [
      string,
      string[],
      { env: NodeJS.ProcessEnv },
    ]
  )[2].env;
  expect(env.SIMPLEX_REGION).toBe("auto");
  expect(env.SIMPLEX_REGION_FILE).toBeUndefined();
  expect(
    Object.keys(env).filter((key) => key.toUpperCase() === "SIMPLEX_REGION"),
  ).toEqual(["SIMPLEX_REGION"]);
  expect(
    Object.keys(env).filter(
      (key) => key.toUpperCase() === "SIMPLEX_REGION_FILE",
    ),
  ).toEqual([]);
});
test("passes forced SIMPLEX_REGION and omits SIMPLEX_REGION_FILE on localmodels children", async () => {
  const f = await fixture();
  await rm(regionFile(f.home));
  vi.stubEnv("LINGER_LOCALMODELS_TOOL_JSON", JSON.stringify(f.source));
  vi.stubEnv("SIMPLEX_REGION", "cn");
  vi.stubEnv("SIMPLEX_REGION_FILE", "/inherited/region.json");
  const fetcher = vi.fn();
  vi.stubGlobal("fetch", fetcher);
  const run = vi.fn(async () => ({ code: 0, stdout: "{}", stderr: "" }));

  await runLocalmodels(f.home, ["harness", "status", "--json"], {}, { run });

  expect(fetcher).not.toHaveBeenCalled();
  const env = (
    run.mock.calls[0] as unknown as [
      string,
      string[],
      { env: NodeJS.ProcessEnv },
    ]
  )[2].env;
  expect(env.SIMPLEX_REGION).toBe("cn");
  expect(env.SIMPLEX_REGION_FILE).toBeUndefined();
});
test("forwards legacy runtime/region.json method:user as SIMPLEX_REGION while ignoring legacy probes", async () => {
  const f = await fixture();
  await rm(regionFile(f.home));
  vi.stubEnv("LINGER_LOCALMODELS_TOOL_JSON", JSON.stringify(f.source));
  vi.stubEnv("SIMPLEX_REGION", "");
  const run = vi.fn(async () => ({ code: 0, stdout: "{}", stderr: "" }));

  await mkdir(path.dirname(legacyRuntimeRegionFile(f.home)), {
    recursive: true,
  });
  await writeFile(
    legacyRuntimeRegionFile(f.home),
    JSON.stringify({
      schema: LEGACY_REGION_SCHEMA,
      region: "cn",
      resolved_at: new Date().toISOString(),
      method: "probe",
    }),
  );
  await runLocalmodels(f.home, ["harness", "status", "--json"], {}, { run });
  const probeEnv = (
    run.mock.calls.at(-1) as unknown as [
      string,
      string[],
      { env: NodeJS.ProcessEnv },
    ]
  )[2].env;
  expect(probeEnv.SIMPLEX_REGION).toBe("auto");
  expect(probeEnv.SIMPLEX_REGION_FILE).toBeUndefined();

  await writeFile(
    legacyRuntimeRegionFile(f.home),
    JSON.stringify({
      schema: LEGACY_REGION_SCHEMA,
      region: "cn",
      resolved_at: new Date(Date.now() - 48 * 60 * 60_000).toISOString(),
      method: "user",
    }),
  );
  await runLocalmodels(f.home, ["harness", "status", "--json"], {}, { run });
  const userEnv = (
    run.mock.calls.at(-1) as unknown as [
      string,
      string[],
      { env: NodeJS.ProcessEnv },
    ]
  )[2].env;
  expect(userEnv.SIMPLEX_REGION).toBe("cn");
  expect(userEnv.SIMPLEX_REGION_FILE).toBeUndefined();
});
// What `library status` prints, cut to the fields the stop reads.
const libraryStatus = (
  models: {
    id: string;
    state: string;
    error?: { code?: string; detail?: string };
  }[],
) => ({
  code: 0,
  stdout: JSON.stringify({ schema: "localmodels.library-status/v1", models }),
  stderr: "",
});
test("unloads the library's loaded models through the installed pinned kit without --direct, foundations, or stack down", async () => {
  const f = await fixture();
  vi.stubEnv("LINGER_LOCALMODELS_TOOL_JSON", JSON.stringify(f.source));
  const base = path.join(f.home, "runtime/localmodels/models");
  const run = vi.fn<typeof runLocalmodels>(async (_home, args) =>
    args[1] === "status"
      ? libraryStatus([
          { id: "qwen3-8b:Q4_K_M", state: "loaded" },
          { id: "spark-x2.6-4b:Q4_K_M", state: "idle" },
          { id: "gemma4-4b:Q4_K_M", state: "loaded" },
        ])
      : { code: 0, stdout: "{}", stderr: "" },
  );
  await stopLocalmodels(f.home, { signal: AbortSignal.timeout(5000) }, { run });
  expect(run.mock.calls.map(([home, args]) => [home, args])).toEqual([
    [f.home, ["library", "status", "--base-dir", base, "--json"]],
    [
      f.home,
      ["library", "unload", "qwen3-8b:Q4_K_M", "--base-dir", base, "--json"],
    ],
    [
      f.home,
      ["library", "unload", "gemma4-4b:Q4_K_M", "--base-dir", base, "--json"],
    ],
  ]);
});
// A library whose reads follow `reads` in turn, repeating the last.
function libraryReads(
  reads: { id: string; state: string }[][],
  failCancel?: string,
) {
  let index = 0;
  return vi.fn<typeof runLocalmodels>(async (_home, args) => {
    if (args[1] === "status")
      return libraryStatus(reads[Math.min(index++, reads.length - 1)] ?? []);
    if (args[1] === "cancel" && args[2] === failCancel)
      return {
        code: 1,
        stdout: JSON.stringify({ ok: false, code: "JOB_NOT_FOUND" }),
        stderr: "",
      };
    return { code: 0, stdout: "{}", stderr: "" };
  });
}
const quickCancel = { cancelPollMs: 1, cancelWaitMs: 200 };
test("cancels a running load, waits until it is no longer loading, then unloads what the last read shows loaded", async () => {
  const run = libraryReads([
    [
      { id: "qwen3-8b:Q4_K_M", state: "loading" },
      { id: "gemma4-4b:Q4_K_M", state: "loaded" },
    ],
    [
      { id: "qwen3-8b:Q4_K_M", state: "loading" },
      { id: "gemma4-4b:Q4_K_M", state: "loaded" },
    ],
    [
      { id: "qwen3-8b:Q4_K_M", state: "idle" },
      { id: "gemma4-4b:Q4_K_M", state: "loaded" },
    ],
  ]);
  await stopLocalmodels(
    "/home",
    { signal: AbortSignal.timeout(5000), keepController: true },
    { run, installed: async () => true, ...quickCancel },
  );
  expect(run.mock.calls.map(([, args]) => args.slice(0, 3))).toEqual([
    ["library", "status", "--base-dir"],
    ["library", "cancel", "qwen3-8b:Q4_K_M"],
    ["library", "status", "--base-dir"],
    ["library", "status", "--base-dir"],
    ["library", "unload", "gemma4-4b:Q4_K_M"],
  ]);
});
test("unloads a load that finished before its cancel, without reporting the cancel", async () => {
  const run = libraryReads(
    [
      [{ id: "qwen3-8b:Q4_K_M", state: "loading" }],
      [{ id: "qwen3-8b:Q4_K_M", state: "loaded" }],
    ],
    "qwen3-8b:Q4_K_M",
  );
  await stopLocalmodels(
    "/home",
    { signal: AbortSignal.timeout(5000), keepController: true },
    { run, installed: async () => true, ...quickCancel },
  );
  expect(run.mock.calls.map(([, args]) => args.slice(0, 3))).toEqual([
    ["library", "status", "--base-dir"],
    ["library", "cancel", "qwen3-8b:Q4_K_M"],
    ["library", "status", "--base-dir"],
    ["library", "unload", "qwen3-8b:Q4_K_M"],
  ]);
});
test("reports a model still loading after the wait, with its cancel failure, and still unloads loaded models", async () => {
  const run = libraryReads(
    [
      [
        { id: "qwen3-8b:Q4_K_M", state: "loading" },
        { id: "gemma4-4b:Q4_K_M", state: "loaded" },
      ],
    ],
    "qwen3-8b:Q4_K_M",
  );
  await expect(
    stopLocalmodels(
      "/home",
      { signal: AbortSignal.timeout(5000), keepController: true },
      { run, installed: async () => true, ...quickCancel },
    ),
  ).rejects.toThrow(
    "localmodels library cancel qwen3-8b:Q4_K_M: JOB_NOT_FOUND",
  );
  const verbs = run.mock.calls.map(([, args]) => args[1]);
  expect(verbs.filter((verb) => verb === "status").length).toBeGreaterThan(2);
  expect(verbs.at(-1)).toBe("unload");
});
test("a quit on a clean direct-Pi home stops only the library's models without foundations or stack down", async () => {
  const run = vi.fn<typeof runLocalmodels>(async (_home, args) =>
    args[1] === "status"
      ? libraryStatus([{ id: "qwen3-8b:Q4_K_M", state: "loaded" }])
      : { code: 0, stdout: "{}", stderr: "" },
  );
  await stopLocalmodels(
    "/home",
    { signal: AbortSignal.timeout(5000), keepController: true },
    { run, installed: async () => true },
  );
  expect(run.mock.calls.map(([, args]) => args.slice(0, 2))).toEqual([
    ["library", "status"],
    ["library", "unload"],
  ]);
});
test("unloads failed server models on quit while skipping stopped downloads", async () => {
  const run = vi.fn<typeof runLocalmodels>(async (_home, args) =>
    args[1] === "status"
      ? libraryStatus([
          { id: "qwen3-8b:Q4_K_M", state: "loaded" },
          {
            id: "inkling-2-mini-q4-poly:UD-Q4_K_XL",
            state: "failed",
            error: {
              code: "HEALTH_CHECK_FAILED",
              detail: "the model server does not answer; load it again",
            },
          },
          {
            id: "gemma4-4b:Q4_K_M",
            state: "failed",
            error: { code: "ENGINE_START_FAILED", detail: "exited" },
          },
          {
            id: "stopped-net:Q4_K_M",
            state: "failed",
            error: { code: "NETWORK_UNAVAILABLE", detail: "offline" },
          },
          {
            id: "stopped-dl:Q4_K_M",
            state: "failed",
            error: { code: "DOWNLOAD_FAILED", detail: "interrupted" },
          },
          {
            id: "stopped-disk:Q4_K_M",
            state: "failed",
            error: { code: "DISK_INSUFFICIENT", detail: "disk full" },
          },
          { id: "idle-model:Q4_K_M", state: "idle" },
        ])
      : { code: 0, stdout: "{}", stderr: "" },
  );
  await stopLocalmodels(
    "/home",
    { signal: AbortSignal.timeout(5000), keepController: true },
    { run, installed: async () => true },
  );
  expect(run.mock.calls.map(([, args]) => args.slice(0, 3))).toEqual([
    ["library", "status", "--base-dir"],
    ["library", "unload", "qwen3-8b:Q4_K_M"],
    ["library", "unload", "inkling-2-mini-q4-poly:UD-Q4_K_XL"],
    ["library", "unload", "gemma4-4b:Q4_K_M"],
  ]);
});
test("cancels active speech jobs and stops the speech sidecar on quit when speech state exists", async () => {
  const f = await fixture();
  const speechStateDir = path.join(f.home, "runtime/localmodels/state/speech");
  await mkdir(speechStateDir, { recursive: true });
  vi.stubEnv("LINGER_LOCALMODELS_TOOL_JSON", JSON.stringify(f.source));
  const base = path.join(f.home, "runtime/localmodels/models");
  const run = vi.fn<typeof runLocalmodels>(async (_home, args) => {
    if (args[0] === "library" && args[1] === "status") {
      return libraryStatus([]);
    }
    if (args[0] === "speech" && args[1] === "status") {
      return {
        code: 0,
        stdout: JSON.stringify({
          schema: "localmodels.speech-status/v1",
          runtime: { running: true, state: "loaded" },
          models: [
            { id: "sensevoice-small", state: "downloading" },
            { id: "whisper-large-v3-turbo", state: "loaded" },
          ],
        }),
        stderr: "",
      };
    }
    return { code: 0, stdout: "{}", stderr: "" };
  });
  await stopLocalmodels(
    f.home,
    { signal: AbortSignal.timeout(5000), keepController: true },
    { run, installed: async () => true },
  );
  expect(run.mock.calls.map(([, args]) => args)).toEqual([
    ["library", "status", "--base-dir", base, "--json"],
    ["speech", "status", "--base-dir", base, "--json"],
    ["speech", "cancel", "sensevoice-small", "--base-dir", base, "--json"],
    ["speech", "stop", "--base-dir", base, "--json"],
  ]);
});
test("cancels active TTS jobs and stops the TTS sidecar on quit when TTS runtime state exists", async () => {
  const f = await fixture();
  const ttsStateDir = path.join(f.home, "runtime/localmodels/state/tts");
  await mkdir(ttsStateDir, { recursive: true });
  await writeFile(path.join(ttsStateDir, "runtime.json"), '{"running":true}\n');
  vi.stubEnv("LINGER_LOCALMODELS_TOOL_JSON", JSON.stringify(f.source));
  const base = path.join(f.home, "runtime/localmodels/models");
  const run = vi.fn<typeof runLocalmodels>(async (_home, args) => {
    if (args[0] === "library" && args[1] === "status") {
      return libraryStatus([]);
    }
    if (args[0] === "tts" && args[1] === "status") {
      return {
        code: 0,
        stdout: JSON.stringify({
          schema: "localmodels.tts-status/v1",
          runtime: { running: true, state: "loaded" },
          models: [
            { id: "qwen3-tts-0.6b-customvoice", state: "downloading" },
            { id: "kokoro-v1.1-zh", state: "loaded" },
          ],
        }),
        stderr: "",
      };
    }
    return { code: 0, stdout: "{}", stderr: "" };
  });
  await stopLocalmodels(
    f.home,
    { signal: AbortSignal.timeout(5000), keepController: true },
    { run, installed: async () => true },
  );
  expect(run.mock.calls.map(([, args]) => args)).toEqual([
    ["library", "status", "--base-dir", base, "--json"],
    ["tts", "status", "--base-dir", base, "--json"],
    [
      "tts",
      "cancel",
      "qwen3-tts-0.6b-customvoice",
      "--base-dir",
      base,
      "--json",
    ],
    ["tts", "stop", "--base-dir", base, "--json"],
  ]);
});
test("cancels in-flight TTS download job when only a TTS job record exists and skips TTS when idle or absent", async () => {
  const f = await fixture();
  const ttsJobsDir = path.join(f.home, "runtime/localmodels/state/tts/jobs");
  await mkdir(ttsJobsDir, { recursive: true });
  await writeFile(path.join(ttsJobsDir, "kokoro-v1.1-zh.json"), "{}\n");
  vi.stubEnv("LINGER_LOCALMODELS_TOOL_JSON", JSON.stringify(f.source));
  const base = path.join(f.home, "runtime/localmodels/models");
  const run = vi.fn<typeof runLocalmodels>(async (_home, args) => {
    if (args[0] === "library" && args[1] === "status") {
      return libraryStatus([]);
    }
    if (args[0] === "tts" && args[1] === "status") {
      return {
        code: 0,
        stdout: JSON.stringify({
          schema: "localmodels.tts-status/v1",
          runtime: { running: false, state: "stopped" },
          models: [{ id: "kokoro-v1.1-zh", state: "downloading" }],
        }),
        stderr: "",
      };
    }
    return { code: 0, stdout: "{}", stderr: "" };
  });
  await stopLocalmodels(
    f.home,
    { signal: AbortSignal.timeout(5000), keepController: true },
    { run, installed: async () => true },
  );
  expect(run.mock.calls.map(([, args]) => args)).toEqual([
    ["library", "status", "--base-dir", base, "--json"],
    ["tts", "status", "--base-dir", base, "--json"],
    ["tts", "cancel", "kokoro-v1.1-zh", "--base-dir", base, "--json"],
  ]);

  // Removing the active job file leaves only passive TTS state; quit skips tts status.
  await rm(path.join(ttsJobsDir, "kokoro-v1.1-zh.json"));
  await writeFile(
    path.join(f.home, "runtime/localmodels/state/tts/config.json"),
    "{}\n",
  );
  run.mockClear();
  await stopLocalmodels(
    f.home,
    { signal: AbortSignal.timeout(5000), keepController: true },
    { run, installed: async () => true },
  );
  expect(run.mock.calls.map(([, args]) => args)).toEqual([
    ["library", "status", "--base-dir", base, "--json"],
  ]);
});
test("treats unsupported tts subcommand on older localmodels kits as a non-fatal no-op on quit", async () => {
  const f = await fixture();
  const ttsStateDir = path.join(f.home, "runtime/localmodels/state/tts");
  await mkdir(ttsStateDir, { recursive: true });
  await writeFile(path.join(ttsStateDir, "runtime.json"), '{"running":true}\n');
  vi.stubEnv("LINGER_LOCALMODELS_TOOL_JSON", JSON.stringify(f.source));
  const base = path.join(f.home, "runtime/localmodels/models");
  const logs: string[] = [];
  const run = vi.fn<typeof runLocalmodels>(async (_home, args) => {
    if (args[0] === "library" && args[1] === "status") {
      return libraryStatus([]);
    }
    if (args[0] === "tts" && args[1] === "status") {
      return {
        code: 2,
        stdout: "",
        stderr: "error: argument command: invalid choice: 'tts'",
      };
    }
    return { code: 0, stdout: "{}", stderr: "" };
  });
  await expect(
    stopLocalmodels(
      f.home,
      {
        signal: AbortSignal.timeout(5000),
        keepController: true,
        log: (message) => logs.push(message),
      },
      { run, installed: async () => true },
    ),
  ).resolves.toBeUndefined();
  expect(run.mock.calls.map(([, args]) => args)).toEqual([
    ["library", "status", "--base-dir", base, "--json"],
    ["tts", "status", "--base-dir", base, "--json"],
  ]);
  expect(
    logs.some((line) => line.includes("Skipping localmodels tts stop")),
  ).toBe(true);
});
test("unloads mixed-case and colon-less model IDs during stopLocalmodels", async () => {
  const f = await fixture();
  vi.stubEnv("LINGER_LOCALMODELS_TOOL_JSON", JSON.stringify(f.source));
  const run = vi.fn<typeof runLocalmodels>(async (_home, args) =>
    args[1] === "status"
      ? libraryStatus([
          { id: "Qwen3-4B:Q4_K_M", state: "loaded" },
          { id: "CustomLocalModel", state: "loaded" },
          { id: "--evil-flag", state: "loaded" },
        ])
      : { code: 0, stdout: "{}", stderr: "" },
  );
  await stopLocalmodels(
    f.home,
    { signal: AbortSignal.timeout(5000), keepController: true },
    { run, installed: async () => true },
  );
  expect(run.mock.calls.map(([, args]) => args.slice(0, 3))).toEqual([
    ["library", "status", "--base-dir"],
    ["library", "unload", "Qwen3-4B:Q4_K_M"],
    ["library", "unload", "CustomLocalModel"],
  ]);
});
test("reports library status or unload failures during stop", async () => {
  const f = await fixture();
  const unloadFailed = vi.fn<typeof runLocalmodels>(async (_home, args) =>
    args[1] === "status"
      ? libraryStatus([{ id: "qwen3-8b:Q4_K_M", state: "loaded" }])
      : args[1] === "unload"
        ? {
            code: 1,
            stdout: JSON.stringify({
              schema: "localmodels.library-event/v1",
              event: "error",
              ok: false,
              code: "JOB_RUNNING",
              detail: "a download is running",
            }),
            stderr: "",
          }
        : { code: 0, stdout: "{}", stderr: "" },
  );
  await expect(
    stopLocalmodels(
      f.home,
      { signal: AbortSignal.timeout(5000), keepController: true },
      { run: unloadFailed, installed: async () => true },
    ),
  ).rejects.toThrow("localmodels library unload qwen3-8b:Q4_K_M: JOB_RUNNING");
  const statusFailed = vi.fn<typeof runLocalmodels>(async (_home, args) =>
    args[1] === "status"
      ? { code: 1, stdout: "", stderr: "error: library status failed" }
      : { code: 0, stdout: "{}", stderr: "" },
  );
  await expect(
    stopLocalmodels(
      f.home,
      { signal: AbortSignal.timeout(5000), keepController: true },
      { run: statusFailed, installed: async () => true },
    ),
  ).rejects.toThrow("localmodels library status: exit 1");
  expect(statusFailed.mock.calls.map(([, args]) => args[1])).toEqual([
    "status",
  ]);
});
test("a home without the pinned kit has nothing to stop and downloads nothing", async () => {
  const f = await fixture();
  vi.stubEnv(
    "LINGER_LOCALMODELS_TOOL_JSON",
    JSON.stringify({ ...f.source, sha256: "c".repeat(64) }),
  );
  const run = vi.fn<typeof runLocalmodels>();
  await stopLocalmodels(f.home, { signal: AbortSignal.timeout(5000) }, { run });
  vi.stubEnv("LINGER_LOCALMODELS_TOOL_JSON", "");
  await stopLocalmodels(f.home, { signal: AbortSignal.timeout(5000) }, { run });
  expect(run).not.toHaveBeenCalled();
  expect(await readdir(path.join(f.home, "tools/localmodels"))).toEqual([
    f.source.sha256,
  ]);
});
test.for([false, true])(
  "reports a corrupt installed kit as a stop failure (keepController=%s)",
  { timeout: 15_000 },
  async (keepController) => {
    const f = await fixture();
    const file = path.join(f.directory, "modules/localmodels/__init__.py");
    await writeFile(file, "corrupt");
    vi.stubEnv("LINGER_LOCALMODELS_TOOL_JSON", JSON.stringify(f.source));
    const fetcher = vi.fn<typeof fetch>();
    vi.stubGlobal("fetch", fetcher);
    const run = vi.fn<typeof runLocalmodels>();
    await expect(
      stopLocalmodels(
        f.home,
        { signal: AbortSignal.timeout(5000), keepController },
        { run },
      ),
    ).rejects.toThrow("the installed tool kit could not be verified");
    expect(run).not.toHaveBeenCalled();
    expect(fetcher).not.toHaveBeenCalled();
    expect(await readFile(file, "utf8")).toBe("corrupt");
  },
);

test("a kit disappearing after verification is not downloaded during stop", async () => {
  const f = await fixture();
  await mkdir(localmodelsStateDirectory(f.home), { recursive: true });
  vi.stubEnv("LINGER_LOCALMODELS_TOOL_JSON", JSON.stringify(f.source));
  const fetcher = vi.fn<typeof fetch>();
  vi.stubGlobal("fetch", fetcher);
  let moved = false;
  await expect(
    stopLocalmodels(f.home, {
      signal: AbortSignal.timeout(10_000),
      keepController: true,
      log: (message) => {
        if (!moved && message.includes("library status")) {
          moved = true;
          if (process.platform !== "win32") chmodSync(f.directory, 0o700);
          renameSync(f.directory, f.directory + ".moved");
        }
      },
    }),
  ).rejects.toThrow("The installed localmodels tool kit is missing");
  expect(fetcher).not.toHaveBeenCalled();
}, 15_000);

test("reads a publisher-pinned upstream kit only for this host target", async () => {
  const f = await fixture();
  const file = path.join(f.home, "distribution.json");
  await writeFile(
    file,
    JSON.stringify({
      platform: process.platform,
      arch: process.arch,
      localmodelsTool: f.source,
    }),
  );
  const { readPublishedTool } = await import("./localmodels-tool.js");
  expect(await readPublishedTool(file)).toEqual(f.source);
  await writeFile(
    file,
    JSON.stringify({
      platform: "unsupported",
      arch: process.arch,
      localmodelsTool: f.source,
    }),
  );
  await expect(readPublishedTool(file)).rejects.toThrow(/target/i);
});
test("deduplicates concurrent first-page tool preparation instead of rejecting one request as busy", async () => {
  const f = await fixture();
  const result = await Promise.all([
    ensureLocalmodelsTool(f.home, {}, { source: f.source }),
    ensureLocalmodelsTool(f.home, {}, { source: f.source }),
  ]);
  expect(result[0]).toEqual(result[1]);
});
test("verified tool reads do not contend with another process holding the publication lock", async () => {
  const f = await fixture();
  const lock = path.join(f.home, "tools", "localmodels", "lock");
  await mkdir(lock, { mode: 0o700 });
  await withInstanceLock({ root: lock } as Instance, async () => {
    const tool = await ensureLocalmodelsTool(f.home, {}, { source: f.source });
    expect(tool.python).toBe(path.join(f.directory, "python/python"));
  });
});
test("forwards real Harness byte progress without forwarding native logs or secret fields", async () => {
  const f = await fixture();
  vi.stubEnv("LINGER_LOCALMODELS_TOOL_JSON", JSON.stringify(f.source));
  const onEvent = vi.fn();
  const run = vi.fn<typeof import("./process.js").runProcess>(
    async (_file, _args, options) => {
      options?.onOutput?.(
        'private token=hidden\n{"kind":"progress","stage":"download","completed":4,',
      );
      options?.onOutput?.('"total":10,"unit":"bytes","apiKey":"hidden"}\n');
      return { code: 0, stdout: "{}", stderr: "" };
    },
  );
  await runLocalmodels(
    f.home,
    ["harness", "apply", "plan", "--jsonl"],
    { onEvent, progressName: "codex" },
    { run },
  );
  expect(onEvent).toHaveBeenCalledWith(
    expect.objectContaining({
      progress: {
        completed: 4,
        total: 10,
        unit: "bytes",
        subject: "harness",
        name: "codex",
      },
    }),
  );
  expect(JSON.stringify(onEvent.mock.calls)).not.toContain("hidden");
});
test("emits download:retrying stage and byte progress without a total when total is null", async () => {
  const f = await fixture();
  vi.stubEnv("LINGER_LOCALMODELS_TOOL_JSON", JSON.stringify(f.source));
  const onEvent = vi.fn();
  const run = vi.fn<typeof import("./process.js").runProcess>(
    async (_file, _args, options) => {
      options?.onOutput?.(
        '{"kind":"stage","stage":"download","state":"retrying"}\n' +
          '{"kind":"progress","stage":"download","completed":2097152,"total":null,"unit":"bytes"}\n',
      );
      return { code: 0, stdout: "{}", stderr: "" };
    },
  );
  await runLocalmodels(
    f.home,
    ["harness", "apply", "plan", "--jsonl"],
    { onEvent },
    { run },
  );
  expect(onEvent).toHaveBeenCalledWith({
    kind: "stage",
    stage: "runtime",
    state: "running",
    message: "Retrying the Harness download…",
  });
  expect(onEvent).toHaveBeenCalledWith({
    kind: "stage",
    stage: "runtime",
    state: "running",
    message: "Downloading the selected Harness (2.0 MB)…",
    progress: { completed: 2097152, unit: "bytes", subject: "harness" },
  });
});

test("forwards safe extraction and verification stages after Harness downloads finish", async () => {
  const f = await fixture();
  vi.stubEnv("LINGER_LOCALMODELS_TOOL_JSON", JSON.stringify(f.source));
  const onEvent = vi.fn();
  const run = vi.fn<typeof import("./process.js").runProcess>(
    async (_file, _args, options) => {
      for (const stage of [
        "extract",
        "verify",
        "install",
        "private-secret-stage",
      ])
        options?.onOutput?.(
          JSON.stringify({
            kind: "stage",
            stage,
            state: stage === "install" ? "succeeded" : "running",
            message: "private-secret-message",
          }) + "\n",
        );
      return { code: 0, stdout: "{}", stderr: "" };
    },
  );
  await runLocalmodels(
    f.home,
    ["harness", "apply", "plan", "--jsonl"],
    { onEvent },
    { run },
  );
  expect(onEvent).toHaveBeenCalledWith(
    expect.objectContaining({
      message: "Extracting Harness files and applying private permissions…",
    }),
  );
  expect(onEvent).toHaveBeenCalledWith(
    expect.objectContaining({
      message: "Verifying the installed Harness executable…",
    }),
  );
  expect(onEvent).toHaveBeenCalledWith(
    expect.objectContaining({
      message: "Harness files installed; checking runtime status…",
    }),
  );
  // The three stages, then the phase breakdown and summary logs.
  expect(
    onEvent.mock.calls.filter(
      ([event]) => (event as { kind: string }).kind === "stage",
    ),
  ).toHaveLength(3);
  expect(onEvent).toHaveBeenCalledTimes(5);
  expect(onEvent).toHaveBeenLastCalledWith({
    kind: "log",
    message: expect.stringMatching(
      /^localmodels harness apply: tool checked in [\d.]+s, ran in [\d.]+s\.\n$/,
    ),
  });
  expect(JSON.stringify(onEvent.mock.calls)).not.toContain("private-secret");
});
test("configuredDevTool validates partial, relative, POSIX, and Windows dev overrides", () => {
  expect(configuredDevTool({})).toBeUndefined();
  expect(
    configuredDevTool({
      LINGER_LOCALMODELS_DEV_PYTHON: "  ",
      LINGER_LOCALMODELS_DEV_MODULE_DIR: "",
    }),
  ).toBeUndefined();
  expect(() =>
    configuredDevTool({
      LINGER_LOCALMODELS_DEV_PYTHON: "/opt/venv/bin/python",
    }),
  ).toThrow(/set together/i);
  expect(() =>
    configuredDevTool({
      LINGER_LOCALMODELS_DEV_MODULE_DIR: "/src/llm-inference-lab",
    }),
  ).toThrow(/set together/i);
  expect(() =>
    configuredDevTool({
      LINGER_LOCALMODELS_DEV_PYTHON: "python3",
      LINGER_LOCALMODELS_DEV_MODULE_DIR: "/src/llm-inference-lab",
    }),
  ).toThrow(/absolute paths/i);
  expect(
    configuredDevTool(
      {
        LINGER_LOCALMODELS_DEV_PYTHON: " /opt/venv/bin/python ",
        LINGER_LOCALMODELS_DEV_MODULE_DIR: "/src/llm-inference-lab",
      },
      path.posix,
    ),
  ).toEqual({
    python: "/opt/venv/bin/python",
    moduleDir: "/src/llm-inference-lab",
    sourceCommit: "0".repeat(40),
  });
  expect(
    configuredDevTool(
      {
        LINGER_LOCALMODELS_DEV_PYTHON: "C:\\lab\\.venv\\Scripts\\python.exe",
        LINGER_LOCALMODELS_DEV_MODULE_DIR: "C:\\lab",
      },
      path.win32,
    ),
  ).toEqual({
    python: "C:\\lab\\.venv\\Scripts\\python.exe",
    moduleDir: "C:\\lab",
    sourceCommit: "0".repeat(40),
  });
});

test("uses a configured development localmodels checkout without downloading a kit", async () => {
  const f = await fixture();
  vi.stubEnv("LINGER_LOCALMODELS_TOOL_JSON", "");
  vi.stubEnv(
    "LINGER_LOCALMODELS_DEV_PYTHON",
    path.join(f.directory, "python/python"),
  );
  vi.stubEnv(
    "LINGER_LOCALMODELS_DEV_MODULE_DIR",
    path.join(f.directory, "modules"),
  );
  const run = vi.fn(async () => ({ code: 0, stdout: "{}", stderr: "" }));
  await runLocalmodels(f.home, ["debug", "status", "--json"], {}, { run });
  expect(run).toHaveBeenCalledWith(
    path.join(f.directory, "python/python"),
    ["-P", "-s", "-m", "localmodels", "debug", "status", "--json"],
    expect.objectContaining({
      cwd: path.join(f.directory, "modules"),
    }),
  );
});
test.skipIf(process.platform === "win32")(
  "rejects a symlinked ancestor directory inside a kit during verification",
  async () => {
    const f = await fixture();
    const external = path.join(f.home, "external-modules");
    await mkdir(path.join(external, "localmodels"), { recursive: true });
    await writeFile(path.join(external, "localmodels/__init__.py"), "package");
    await rm(path.join(f.directory, "modules"), {
      recursive: true,
      force: true,
    });
    await symlink(external, path.join(f.directory, "modules"));
    await expect(
      ensureLocalmodelsTool(
        f.home,
        {},
        {
          source: f.source,
          fetcher: async () => new Response("not the kit", { status: 200 }),
        },
      ),
    ).rejects.toThrow(/checksum|size|SHA|link/i);
  },
);

test("maps harness download stage events safely and drops invalid hosts", async () => {
  const f = await fixture();
  vi.stubEnv("LINGER_LOCALMODELS_TOOL_JSON", JSON.stringify(f.source));
  const onEvent = vi.fn();
  const lines = [
    {
      kind: "stage",
      stage: "download",
      state: "connecting",
      host: "registry.npmmirror.com",
      attempt: 1,
      attempts: 3,
    },
    {
      kind: "stage",
      stage: "download",
      state: "connecting",
      host: "evil.example/path?x=<b>",
    },
    {
      kind: "stage",
      stage: "download",
      state: "switching",
      from: "registry.npmmirror.com",
      to: "registry.npmjs.org",
      reason: "slow",
      completed: 10,
    },
    { kind: "stage", stage: "download", state: "switching", to: 42 },
    {
      kind: "stage",
      stage: "download",
      state: "retrying",
      attempt: 2,
      attempts: 3,
      reason: "private-secret-reason",
      completed: 5,
      waitSeconds: 2,
    },
    { kind: "stage", stage: "download", state: "teleporting" },
    {
      kind: "stage",
      stage: "download",
      state: "connecting",
      host: "a".repeat(254),
    },
    {
      kind: "progress",
      stage: "download",
      completed: 4,
      total: 10,
      unit: "bytes",
    },
  ];
  const run = vi.fn<typeof import("./process.js").runProcess>(
    async (_file, _args, options) => {
      options?.onOutput?.(
        lines.map((line) => JSON.stringify(line)).join("\n") +
          '\nnot json\n{"kind":"stage","stage":null}\n',
      );
      return { code: 0, stdout: "{}", stderr: "" };
    },
  );
  await runLocalmodels(
    f.home,
    ["harness", "apply", "plan", "--jsonl"],
    { onEvent },
    { run },
  );
  const messages = onEvent.mock.calls
    .map(([event]) => event as { kind: string; message: string })
    .filter((event) => event.kind === "stage")
    .map((event) => event.message);
  expect(messages).toEqual([
    "Downloading the selected Harness: connecting to registry.npmmirror.com…",
    "Downloading the selected Harness: connecting…",
    "Downloading the selected Harness: switching to registry.npmjs.org…",
    "Downloading the selected Harness: switching…",
    "Retrying the Harness download…",
    "Downloading the selected Harness: connecting…",
    "Downloading the selected Harness…",
  ]);
  expect(onEvent).toHaveBeenCalledWith(
    expect.objectContaining({
      progress: { completed: 4, total: 10, unit: "bytes", subject: "harness" },
    }),
  );
  expect(JSON.stringify(onEvent.mock.calls)).not.toContain("private-secret");
});

test("isolates state and tools dir per home without setting LOCALMODELS_DIRECT", async () => {
  const f = await fixture();
  vi.stubEnv("LINGER_LOCALMODELS_TOOL_JSON", JSON.stringify(f.source));
  vi.stubEnv("LOCALMODELS_TOOLS_DIR", "/ambient/tools");
  const run = vi.fn(async () => ({ code: 0, stdout: "{}", stderr: "" }));
  await runLocalmodels(
    f.home,
    ["library", "status", "--json"],
    {
      env: {
        localmodels_tools_dir: "/lower/tools",
        localmodels_state: "/lower/state",
      },
    },
    { run },
  );
  const passedEnv = (
    run.mock.calls[0] as unknown as [
      string,
      string[],
      { env: NodeJS.ProcessEnv },
    ]
  )[2].env;
  expect(passedEnv.LOCALMODELS_STATE).toBe(localmodelsStateDirectory(f.home));
  expect(passedEnv.LOCALMODELS_TOOLS_DIR).toBe(
    localmodelsToolsDirectory(f.home),
  );
  expect(passedEnv.LOCALMODELS_DIRECT).toBeUndefined();
  expect(passedEnv.localmodels_tools_dir).toBeUndefined();
  expect(passedEnv.localmodels_state).toBeUndefined();
  if (process.platform !== "win32") {
    expect((await stat(localmodelsToolsDirectory(f.home))).mode & 0o777).toBe(
      0o700,
    );
  }
});

test("stopLocalmodels and read-only commands stay isolated per home", async () => {
  const f = await fixture();
  await mkdir(localmodelsStateDirectory(f.home), { recursive: true });
  vi.stubEnv("LINGER_LOCALMODELS_TOOL_JSON", JSON.stringify(f.source));
  vi.stubEnv("LOCALMODELS_TOOLS_DIR", "/foreign/tools");
  const invokedEnvs: NodeJS.ProcessEnv[] = [];
  const runProc = vi.fn<typeof import("./process.js").runProcess>(
    async (_file, args, options) => {
      invokedEnvs.push(options?.env ?? {});
      if (args.includes("status"))
        return {
          code: 0,
          stdout: JSON.stringify({
            schema: "localmodels.library-status/v1",
            models: [],
          }),
          stderr: "",
        };
      return { code: 0, stdout: "{}", stderr: "" };
    },
  );
  await stopLocalmodels(
    f.home,
    { signal: AbortSignal.timeout(5000) },
    { runProcess: runProc },
  );
  expect(invokedEnvs).toHaveLength(1);
  for (const env of invokedEnvs) {
    expect(env.LOCALMODELS_TOOLS_DIR).toBe(localmodelsToolsDirectory(f.home));
    expect(env.LOCALMODELS_DIRECT).toBeUndefined();
  }

  const inspectRun = vi.fn(async () => ({ code: 0, stdout: "{}", stderr: "" }));
  await runLocalmodels(
    f.home,
    ["setup", "inspect", "--json"],
    {},
    { run: inspectRun },
  );
  // Read-only library custom search and probe also never allocate or persist a port.
  await runLocalmodels(
    f.home,
    ["library", "custom", "search", "--config-stdin", "--json"],
    {},
    { run: inspectRun },
  );
  await runLocalmodels(
    f.home,
    ["library", "custom", "probe", "--config-stdin", "--json"],
    {},
    { run: inspectRun },
  );
  const inspectEnv = (
    inspectRun.mock.calls[0] as unknown as [
      string,
      string[],
      { env: NodeJS.ProcessEnv },
    ]
  )[2].env;
  expect(inspectEnv.LOCALMODELS_TOOLS_DIR).toBe(
    localmodelsToolsDirectory(f.home),
  );
  expect(inspectEnv.LOCALMODELS_DIRECT).toBeUndefined();
});

async function legacyLayout(
  home: string,
  deployment: string,
  deploymentOwner?: string,
  removed = false,
) {
  const userHome = await mkdtemp(path.join(os.tmpdir(), "linger-legacy-home-"));
  roots.push(userHome);
  vi.stubEnv("HOME", userHome);
  vi.stubEnv("USERPROFILE", userHome);
  const legacyTools = path.join(
    userHome,
    ".local",
    "share",
    "localmodels",
    "tools",
  );
  await mkdir(path.join(legacyTools, "gateway-home", ".pi", "agent"), {
    recursive: true,
    mode: 0o700,
  });
  await writeFile(
    path.join(legacyTools, "owned.json"),
    JSON.stringify({
      schema: "localmodels.owned/v1",
      deployments: {
        "qwen3.8-27b-18100": {
          deploy_dir: path.join(
            deploymentOwner ?? home,
            "runtime",
            "localmodels",
            "models",
            "deployments",
            "qwen3.8-27b-18100",
          ),
          removed,
        },
      },
    }),
    { mode: 0o644 },
  );
  await mkdir(path.join(home, "runtime", "localmodels"), { recursive: true });
  await writeFile(
    path.join(home, "runtime", "localmodels", "plan.json"),
    JSON.stringify({ llm: { name: deployment }, decision: null, aux: [] }),
    { mode: 0o644 },
  );
  return { legacyTools };
}
function passedEnvironment(run: ReturnType<typeof vi.fn>, call = 0) {
  return (
    run.mock.calls[call] as unknown as [
      string,
      string[],
      { env: NodeJS.ProcessEnv },
    ]
  )[2].env;
}

test("keeps a home whose plan was applied in the shared tools directory on that directory", async () => {
  const f = await fixture();
  vi.stubEnv("LINGER_LOCALMODELS_TOOL_JSON", JSON.stringify(f.source));
  const { legacyTools } = await legacyLayout(f.home, "qwen3.8-27b-18100");
  const run = vi.fn(async () => ({ code: 0, stdout: "{}", stderr: "" }));
  await runLocalmodels(f.home, ["stack", "up", "--json"], {}, { run });
  const env = passedEnvironment(run);
  expect(env.LOCALMODELS_TOOLS_DIR).toBe(legacyTools);
  expect(env.LOCALMODELS_DIRECT).toBeUndefined();
  await expect(stat(localmodelsToolsDirectory(f.home))).rejects.toMatchObject({
    code: "ENOENT",
  });
  expect(
    (await readFile(localmodelsLegacyToolsMarkerFile(f.home), "utf8")).trim(),
  ).toBe(legacyTools);

  // The recorded choice holds after the plan is replaced.
  await rm(path.join(f.home, "runtime", "localmodels", "plan.json"));
  await runLocalmodels(f.home, ["library", "status", "--json"], {}, { run });
  expect(passedEnvironment(run, 1).LOCALMODELS_TOOLS_DIR).toBe(legacyTools);
});

test("isolates a home whose plan the shared tools directory does not own", async () => {
  const f = await fixture();
  vi.stubEnv("LINGER_LOCALMODELS_TOOL_JSON", JSON.stringify(f.source));
  await legacyLayout(f.home, "inkling-2-mini-q4-poly-18100");
  const run = vi.fn(async () => ({ code: 0, stdout: "{}", stderr: "" }));
  await runLocalmodels(f.home, ["stack", "apply", "--json"], {}, { run });
  expect(passedEnvironment(run).LOCALMODELS_TOOLS_DIR).toBe(
    localmodelsToolsDirectory(f.home),
  );
  await expect(
    stat(localmodelsLegacyToolsMarkerFile(f.home)),
  ).rejects.toMatchObject({ code: "ENOENT" });
});

test("keeps a home that owns its per-home tools directory isolated", async () => {
  const f = await fixture();
  vi.stubEnv("LINGER_LOCALMODELS_TOOL_JSON", JSON.stringify(f.source));
  await legacyLayout(f.home, "qwen3.8-27b-18100");
  const toolsDir = localmodelsToolsDirectory(f.home);
  await mkdir(toolsDir, { recursive: true, mode: 0o700 });
  await writeFile(
    path.join(toolsDir, "owned.json"),
    JSON.stringify({ schema: "localmodels.owned/v1", deployments: {} }),
    { mode: 0o644 },
  );
  const run = vi.fn(async () => ({ code: 0, stdout: "{}", stderr: "" }));
  await runLocalmodels(f.home, ["stack", "up", "--json"], {}, { run });
  expect(passedEnvironment(run).LOCALMODELS_TOOLS_DIR).toBe(toolsDir);
  await expect(
    stat(localmodelsLegacyToolsMarkerFile(f.home)),
  ).rejects.toMatchObject({ code: "ENOENT" });
});

test("isolates a new home whose plan reuses a deployment name another home owns", async () => {
  const f = await fixture();
  vi.stubEnv("LINGER_LOCALMODELS_TOOL_JSON", JSON.stringify(f.source));
  const otherHome = await mkdtemp(path.join(os.tmpdir(), "linger-other-home-"));
  roots.push(otherHome);
  await legacyLayout(f.home, "qwen3.8-27b-18100", otherHome);
  const run = vi.fn(async () => ({ code: 0, stdout: "{}", stderr: "" }));
  await runLocalmodels(f.home, ["stack", "apply", "--json"], {}, { run });
  expect(passedEnvironment(run).LOCALMODELS_TOOLS_DIR).toBe(
    localmodelsToolsDirectory(f.home),
  );
  await expect(
    stat(localmodelsLegacyToolsMarkerFile(f.home)),
  ).rejects.toMatchObject({ code: "ENOENT" });
});

test("isolates a home whose shared deployment localmodels marked removed", async () => {
  const f = await fixture();
  vi.stubEnv("LINGER_LOCALMODELS_TOOL_JSON", JSON.stringify(f.source));
  await legacyLayout(f.home, "qwen3.8-27b-18100", undefined, true);
  const run = vi.fn(async () => ({ code: 0, stdout: "{}", stderr: "" }));
  await runLocalmodels(f.home, ["stack", "apply", "--json"], {}, { run });
  expect(passedEnvironment(run).LOCALMODELS_TOOLS_DIR).toBe(
    localmodelsToolsDirectory(f.home),
  );
  await expect(
    stat(localmodelsLegacyToolsMarkerFile(f.home)),
  ).rejects.toMatchObject({ code: "ENOENT" });
});

test.skipIf(process.platform === "win32")(
  "logs region resolution, mirror switch, fallback, and kit preparation timings when downloading the kit",
  async () => {
    const f = await fixture();
    const bytes = await packed(f);
    const npm = "https://registry.npmjs.org/@simplexai/kit/-/kit-1.tgz";
    const mirror =
      "https://cdn.npmmirror.com/packages/@simplexai/kit/1/kit-1.tgz";
    const source = {
      ...f.source,
      url: npm,
      mirrors: [mirror],
      sha256: hash(bytes),
      bytes: bytes.length,
    };
    await writeFile(
      regionFile(f.home),
      JSON.stringify({
        schema: REGION_SCHEMA,
        region: "cn",
        resolved_at: new Date().toISOString(),
        method: "probe",
      }),
    );
    const logs: { stage?: string; message: string }[] = [];
    await ensureLocalmodelsTool(
      f.home,
      {
        onEvent: (event) => {
          if (event.kind === "log")
            logs.push({ stage: event.stage, message: event.message });
        },
      },
      {
        source,
        fetcher: async (url) => {
          if (requestUrlText(url).includes("npmmirror"))
            throw new Error("connect ECONNREFUSED");
          return new Response(bytes);
        },
      },
    );
    expect(logs.every((entry) => entry.stage === "preflight")).toBe(true);
    const joined = logs.map((entry) => entry.message).join("");
    expect(joined).toMatch(/Download region: cn \(cache, \d+ms\)\./);
    expect(joined).toContain(
      "Download failed on cdn.npmmirror.com (no connection); switching to registry.npmjs.org.",
    );
    expect(joined).toContain(
      "Download region fallback: cn -> global (registry.npmjs.org).",
    );
    expect(joined).toMatch(
      /localmodels kit prepared \(s\): download [\d.]+, unpack [\d.]+, verify [\d.]+\./,
    );
  },
);

test("logs phase breakdowns for harness apply and source apply alongside the command timing line", async () => {
  const f = await fixture();
  vi.stubEnv("LINGER_LOCALMODELS_TOOL_JSON", JSON.stringify(f.source));
  vi.useFakeTimers({ toFake: ["Date"] });
  try {
    const harnessEvents: { kind: string; stage?: string; message: string }[] =
      [];
    await runLocalmodels(
      f.home,
      ["harness", "apply", "plan", "--jsonl"],
      { onEvent: (event) => harnessEvents.push(event) },
      {
        run: async (_file, _args, options) => {
          options?.onOutput?.(
            '{"kind":"stage","stage":"download","state":"connecting","host":"registry.npmjs.org"}\n',
          );
          vi.advanceTimersByTime(1_200);
          options?.onOutput?.(
            '{"kind":"stage","stage":"download","state":"switching","to":"cdn.npmmirror.com"}\n',
          );
          vi.advanceTimersByTime(300);
          options?.onOutput?.(
            '{"kind":"stage","stage":"download","state":"retrying"}\n',
          );
          vi.advanceTimersByTime(500);
          options?.onOutput?.(
            '{"kind":"stage","stage":"extract","state":"running"}\n',
          );
          vi.advanceTimersByTime(400);
          options?.onOutput?.(
            '{"kind":"stage","stage":"verify","state":"running"}\n',
          );
          vi.advanceTimersByTime(200);
          options?.onOutput?.(
            '{"kind":"stage","stage":"install","state":"running"}\n',
          );
          vi.advanceTimersByTime(600);
          options?.onOutput?.(
            '{"kind":"stage","stage":"install","state":"succeeded"}\n',
          );
          return { code: 0, stdout: "{}", stderr: "" };
        },
      },
    );
    const harnessLogs = harnessEvents
      .filter((event) => event.kind === "log")
      .map((event) => event.message);
    expect(harnessLogs).toEqual([
      "localmodels harness apply phases: download 2.0s, retries 1, switches 1, extract 0.4s, verify 0.2s, install 0.6s.\n",
      expect.stringMatching(
        /^localmodels harness apply: tool checked in [\d.]+s, ran in [\d.]+s\.\n$/,
      ),
    ]);
  } finally {
    vi.useRealTimers();
  }
});

test("logs per-step durations when stopping localmodels", async () => {
  const home = await mkdtemp(path.join(os.tmpdir(), "linger-stop-log-"));
  roots.push(home);
  const logs: string[] = [];
  const run = vi.fn<typeof runLocalmodels>(async (_home, args) =>
    args[1] === "status"
      ? libraryStatus([{ id: "qwen3-8b:Q4_K_M", state: "loaded" }])
      : { code: 0, stdout: "{}", stderr: "" },
  );
  await stopLocalmodels(
    home,
    {
      signal: AbortSignal.timeout(5000),
      log: (message) => logs.push(message),
    },
    { run, installed: async () => true },
  );
  expect(logs).toEqual([
    "Stopping the local models (localmodels library status).",
    expect.stringMatching(/^Stopped localmodels library status in [\d.]+s\.$/),
    "Stopping the local models (localmodels library unload qwen3-8b:Q4_K_M).",
    expect.stringMatching(
      /^Stopped localmodels library unload qwen3-8b:Q4_K_M in [\d.]+s\.$/,
    ),
  ]);
});

test("waits for an in-progress cross-process kit download and reuses the published kit without re-fetching", async () => {
  const f = await fixture();
  const staged = path.join(f.home, "staged-kit");
  await rename(f.directory, staged);
  const lock = path.join(f.home, "tools", "localmodels", "lock");
  await mkdir(lock, { recursive: true, mode: 0o700 });
  let releaseLock!: () => void;
  let lockHeld!: () => void;
  const holding = new Promise<void>((resolve) => {
    lockHeld = resolve;
  });
  const holder = withInstanceLock({ root: lock } as Instance, async () => {
    lockHeld();
    await new Promise<void>((resolve) => {
      releaseLock = resolve;
    });
  });
  await holding;
  const events: { kind: string; stage?: string; message: string }[] = [];
  const fetcher = vi.fn<typeof fetch>();
  try {
    const waiting = ensureLocalmodelsTool(
      f.home,
      { onEvent: (event) => events.push(event) },
      { source: f.source, fetcher, lockPollMs: 10, lockWaitMs: 5_000 },
    );
    await vi.waitFor(() =>
      expect(
        events.some((event) =>
          event.message.includes("download already in progress"),
        ),
      ).toBe(true),
    );
    await rename(staged, f.directory);
    releaseLock();
    await holder;
    const tool = await waiting;
    expect(tool.python).toBe(path.join(f.directory, "python/python"));
    expect(fetcher).not.toHaveBeenCalled();
    expect(
      events.filter((event) =>
        event.message.includes("download already in progress"),
      ),
    ).toHaveLength(1);
    expect(
      events.filter((event) =>
        event.message.includes("Waiting for another process preparing"),
      ),
    ).toHaveLength(1);
  } finally {
    releaseLock?.();
    await holder.catch(() => {});
  }
});

test.skipIf(process.platform === "win32")(
  "takes over downloading the kit when the previous lock holder releases without publishing",
  async () => {
    const f = await fixture();
    const bytes = await packed(f);
    const source = { ...f.source, sha256: hash(bytes), bytes: bytes.length };
    const lock = path.join(f.home, "tools", "localmodels", "lock");
    await mkdir(lock, { recursive: true, mode: 0o700 });
    let releaseLock!: () => void;
    let lockHeld!: () => void;
    const holding = new Promise<void>((resolve) => {
      lockHeld = resolve;
    });
    const holder = withInstanceLock({ root: lock } as Instance, async () => {
      lockHeld();
      await new Promise<void>((resolve) => {
        releaseLock = resolve;
      });
    });
    await holding;
    const events: string[] = [];
    const fetcher = vi.fn<typeof fetch>(async () => new Response(bytes));
    try {
      const waiting = ensureLocalmodelsTool(
        f.home,
        { onEvent: (event) => events.push(event.message) },
        { source, fetcher, lockPollMs: 10, lockWaitMs: 5_000 },
      );
      await vi.waitFor(() =>
        expect(
          events.some((message) =>
            message.includes("download already in progress"),
          ),
        ).toBe(true),
      );
      releaseLock();
      await holder;
      const tool = await waiting;
      expect(fetcher).toHaveBeenCalledTimes(1);
      expect(tool.python).toBe(
        path.join(f.home, "tools/localmodels", source.sha256, "python/python"),
      );
    } finally {
      releaseLock?.();
      await holder.catch(() => {});
    }
  },
);

test("aborts immediately while waiting for another process preparing the kit", async () => {
  const f = await fixture();
  await rm(f.directory, { recursive: true, force: true });
  const lock = path.join(f.home, "tools", "localmodels", "lock");
  await mkdir(lock, { recursive: true, mode: 0o700 });
  let releaseLock!: () => void;
  let lockHeld!: () => void;
  const holding = new Promise<void>((resolve) => {
    lockHeld = resolve;
  });
  const holder = withInstanceLock({ root: lock } as Instance, async () => {
    lockHeld();
    await new Promise<void>((resolve) => {
      releaseLock = resolve;
    });
  });
  await holding;
  const controller = new AbortController();
  const events: string[] = [];
  const fetcher = vi.fn<typeof fetch>();
  try {
    const waiting = ensureLocalmodelsTool(
      f.home,
      {
        signal: controller.signal,
        onEvent: (event) => events.push(event.message),
      },
      { source: f.source, fetcher, lockPollMs: 500, lockWaitMs: 10_000 },
    );
    await vi.waitFor(() =>
      expect(
        events.some((message) =>
          message.includes("download already in progress"),
        ),
      ).toBe(true),
    );
    controller.abort();
    await expect(waiting).rejects.toMatchObject({ name: "AbortError" });
    expect(fetcher).not.toHaveBeenCalled();
  } finally {
    releaseLock?.();
    await holder.catch(() => {});
  }
});

test("rejects with INSTANCE_BUSY when the kit lock stays held past lockWaitMs", async () => {
  const f = await fixture();
  await rm(f.directory, { recursive: true, force: true });
  const lock = path.join(f.home, "tools", "localmodels", "lock");
  await mkdir(lock, { recursive: true, mode: 0o700 });
  let releaseLock!: () => void;
  let lockHeld!: () => void;
  const holding = new Promise<void>((resolve) => {
    lockHeld = resolve;
  });
  const holder = withInstanceLock({ root: lock } as Instance, async () => {
    lockHeld();
    await new Promise<void>((resolve) => {
      releaseLock = resolve;
    });
  });
  await holding;
  const fetcher = vi.fn<typeof fetch>();
  try {
    await expect(
      ensureLocalmodelsTool(
        f.home,
        {},
        { source: f.source, fetcher, lockPollMs: 10, lockWaitMs: 40 },
      ),
    ).rejects.toMatchObject({ code: INSTANCE_BUSY });
    expect(fetcher).not.toHaveBeenCalled();
  } finally {
    releaseLock?.();
    await holder.catch(() => {});
  }
});

test("skips bundled Pi PATH injection for setup inspect while keeping it for harness commands", async () => {
  const f = await fixture();
  vi.stubEnv("LINGER_LOCALMODELS_TOOL_JSON", JSON.stringify(f.source));
  const bundledBin = path.join(f.home, "app-bundled-pi", "bin");
  await mkdir(bundledBin, { recursive: true });
  const bundledExecutable = path.join(
    bundledBin,
    process.platform === "win32" ? "pi.exe" : "pi",
  );
  await writeFile(
    bundledExecutable,
    process.platform === "win32" ? "MZ" : "#!/bin/sh\n",
    { mode: 0o755 },
  );
  const resolveBundled = vi.fn(async () => ({
    binDir: bundledBin,
    executable: bundledExecutable,
    version: "1.5.2",
  }));
  const run = vi.fn(async () => ({ code: 0, stdout: "{}", stderr: "" }));
  const basePath = path.join(f.home, "empty-path");

  await runLocalmodels(
    f.home,
    ["setup", "inspect", "--json"],
    { env: { PATH: basePath } },
    { run, resolveBundledPi: resolveBundled },
  );
  expect(resolveBundled).not.toHaveBeenCalled();
  const inspectEnv = (
    run.mock.calls[0] as unknown as [
      string,
      string[],
      { env: NodeJS.ProcessEnv },
    ]
  )[2].env;
  const inspectPathKey = Object.keys(inspectEnv).find(
    (key) => key.toUpperCase() === "PATH",
  );
  const inspectEntries = inspectEnv[inspectPathKey!]!.split(path.delimiter);
  const stableBin = path.join(
    path.resolve(f.home),
    "runtime",
    "bundled-pi",
    "bin",
  );
  expect(inspectEntries).not.toContain(bundledBin);
  expect(inspectEntries).not.toContain(stableBin);

  for (const args of [
    ["harness", "status", "--json"],
    ["harness", "apply", "plan", "--jsonl"],
  ]) {
    run.mockClear();
    resolveBundled.mockClear();
    await runLocalmodels(
      f.home,
      args,
      { env: { PATH: basePath } },
      { run, resolveBundledPi: resolveBundled },
    );
    expect(resolveBundled).toHaveBeenCalledTimes(1);
    const passedEnv = (
      run.mock.calls[0] as unknown as [
        string,
        string[],
        { env: NodeJS.ProcessEnv },
      ]
    )[2].env;
    const pathKey = Object.keys(passedEnv).find(
      (key) => key.toUpperCase() === "PATH",
    );
    const entries = passedEnv[pathKey!]!.split(path.delimiter);
    expect(entries[0]).toBe(
      process.platform === "win32" ? bundledBin : stableBin,
    );
  }
});

test("withLocalmodelsToolCache reuses a verified kit within one session while verifying outside it", async () => {
  const f = await fixture();
  let calls = 0;
  await withLocalmodelsToolCache(async () => {
    const first = await ensureLocalmodelsTool(f.home, {}, { source: f.source });
    calls += 1;
    // Remove the stamp file after the first verified call; an in-session
    // call still hits the session cache instead of re-verifying assets.
    await rm(`${f.directory}.verified.json`, { force: true });
    await chmod(path.join(f.directory, "modules/localmodels"), 0o700);
    await chmod(
      path.join(f.directory, "modules/localmodels/__init__.py"),
      0o600,
    );
    await writeFile(
      path.join(f.directory, "modules/localmodels/__init__.py"),
      "tampered-after-session-verify",
    );
    const second = await ensureLocalmodelsTool(
      f.home,
      {},
      { source: f.source },
    );
    calls += 1;
    expect(second).toEqual(first);
  });
  expect(calls).toBe(2);
  // Outside the session, verification still detects the tampered asset immediately.
  await expect(
    ensureLocalmodelsTool(
      f.home,
      {},
      {
        source: f.source,
        fetcher: async () => new Response("bad", { status: 200 }),
      },
    ),
  ).rejects.toThrow(/checksum|size|SHA/i);
});

test("readPublishedTool returns undefined when the staged path is not a directory (ENOTDIR)", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "linger-tool-enotdir-"));
  roots.push(root);
  const setupFile = path.join(root, "setup.exe");
  await writeFile(setupFile, "setup-binary");
  await expect(
    readPublishedTool(path.join(setupFile, "Contents", "distribution.json")),
  ).resolves.toBeUndefined();
});

const UNCACHED_KIT_DOWNLOAD_TIMEOUT_MS = 30_000;

interface EnsurePinnedKitOptions {
  kitHome: string;
  source: NonNullable<Awaited<ReturnType<typeof readPublishedTool>>>;
  alreadyCached: boolean;
  requireNetwork: boolean;
  skip: (note: string) => void;
  timeoutMs?: number;
  fetcher?: typeof fetch;
}

async function ensurePinnedKitOrSkip(
  options: EnsurePinnedKitOptions,
): Promise<Awaited<ReturnType<typeof ensureLocalmodelsTool>> | undefined> {
  const skipOnDownloadFailure =
    !options.alreadyCached && !options.requireNetwork;
  const controller = skipOnDownloadFailure ? new AbortController() : undefined;
  const timeoutMs = options.timeoutMs ?? UNCACHED_KIT_DOWNLOAD_TIMEOUT_MS;
  const timer = controller
    ? setTimeout(
        () =>
          controller.abort(
            new Error(`The operation timed out after ${timeoutMs} ms`),
          ),
        timeoutMs,
      )
    : undefined;
  const downloadOptions = controller ? { signal: controller.signal } : {};
  try {
    return await ensureLocalmodelsTool(options.kitHome, downloadOptions, {
      source: options.source,
      ...(options.fetcher ? { fetcher: options.fetcher } : {}),
    });
  } catch (error) {
    if (skipOnDownloadFailure) {
      options.skip(
        `Skipped real localmodels kit contract test (uncached kit download unavailable: ${error instanceof Error ? error.message : String(error)})`,
      );
      return undefined;
    }
    throw error;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

test("ensurePinnedKitOrSkip aborts slow uncached downloads on timeout and skips unless network is required", async () => {
  vi.stubEnv("LINGER_LOCALMODELS_DEV_PYTHON", "");
  vi.stubEnv("LINGER_LOCALMODELS_DEV_MODULE_DIR", "");
  const kitHome = await realpath(
    await mkdtemp(path.join(os.tmpdir(), "linger-kit-timeout-")),
  );
  roots.push(kitHome);
  await mkdir(path.dirname(regionFile(kitHome)), {
    recursive: true,
    mode: 0o700,
  });
  await writeFile(
    regionFile(kitHome),
    JSON.stringify({
      schema: REGION_SCHEMA,
      region: "global",
      resolved_at: new Date().toISOString(),
      method: "probe",
    }),
  );
  const source = {
    url: "https://downloads.example.invalid/localmodels-kit.tgz",
    sha256: "a".repeat(64),
    bytes: 1024,
    manifestSha256: "b".repeat(64),
    sourceCommit: "1".repeat(40),
  };

  // Fake only setTimeout/clearTimeout and advance virtual time after the
  // fetcher has actually started so real filesystem lock/directory I/O under
  // CI load cannot burn the 50 ms timeout before fetch is reached.
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    let receivedSignal: AbortSignal | undefined;
    let markHangingStarted!: () => void;
    const hangingStarted = new Promise<void>((resolve) => {
      markHangingStarted = resolve;
    });
    const hangingFetcher = vi.fn<typeof fetch>(
      (_input, init) =>
        new Promise<Response>((_resolve, reject) => {
          receivedSignal = init?.signal ?? undefined;
          markHangingStarted();
          if (receivedSignal?.aborted) {
            reject(receivedSignal.reason);
            return;
          }
          receivedSignal?.addEventListener(
            "abort",
            () => reject(receivedSignal?.reason),
            { once: true },
          );
        }),
    );
    const skip = vi.fn<(note: string) => void>();
    const startedAt = Date.now();
    const pendingResult = ensurePinnedKitOrSkip({
      kitHome,
      source,
      alreadyCached: false,
      requireNetwork: false,
      skip,
      timeoutMs: 50,
      fetcher: hangingFetcher,
    });
    await Promise.race([hangingStarted, pendingResult]);
    await vi.advanceTimersByTimeAsync(50);
    const result = await pendingResult;
    expect(Date.now() - startedAt).toBeLessThan(5_000);
    expect(result).toBeUndefined();
    expect(hangingFetcher).toHaveBeenCalledTimes(1);
    expect(receivedSignal?.aborted).toBe(true);
    expect(skip).toHaveBeenCalledTimes(1);
    expect(skip.mock.calls[0]?.[0]).toMatch(
      /uncached kit download unavailable:.*(?:timed out|timeout|aborted)/i,
    );

    // When network tests are required, do not attach the skip timeout or swallow failures.
    let requiredSignalAbortedAfterDelay: boolean | undefined;
    let markFailingStarted!: () => void;
    const failingStarted = new Promise<void>((resolve) => {
      markFailingStarted = resolve;
    });
    const failingFetcher = vi.fn<typeof fetch>(async (_input, init) => {
      markFailingStarted();
      await new Promise((resolve) => setTimeout(resolve, 80));
      requiredSignalAbortedAfterDelay = init?.signal?.aborted ?? false;
      return new Response("not found", { status: 404 });
    });
    const requiredSkip = vi.fn<(note: string) => void>();
    const pendingRequiredResult = ensurePinnedKitOrSkip({
      kitHome,
      source,
      alreadyCached: false,
      requireNetwork: true,
      skip: requiredSkip,
      timeoutMs: 50,
      fetcher: failingFetcher,
    });
    const requiredFailure = expect(pendingRequiredResult).rejects.toThrow();
    await Promise.race([failingStarted, pendingRequiredResult]);
    await vi.advanceTimersByTimeAsync(80);
    await requiredFailure;
    expect(failingFetcher).toHaveBeenCalledTimes(1);
    expect(requiredSignalAbortedAfterDelay).toBe(false);
    expect(requiredSkip).not.toHaveBeenCalled();

    // When already cached, failures are never skipped or bounded by the uncached timeout.
    const cachedSkip = vi.fn<(note: string) => void>();
    await expect(
      ensurePinnedKitOrSkip({
        kitHome,
        source,
        alreadyCached: true,
        requireNetwork: false,
        skip: cachedSkip,
        timeoutMs: 50,
        fetcher: async () => new Response("not found", { status: 404 }),
      }),
    ).rejects.toThrow();
    expect(cachedSkip).not.toHaveBeenCalled();
  } finally {
    vi.useRealTimers();
  }
});

test("stopLocalmodels records active models before unloading, preserves pending list across chained stops, and marks explicit empty stops", async () => {
  const f = await fixture();
  await mkdir(localmodelsStateDirectory(f.home), { recursive: true });
  vi.stubEnv("LINGER_LOCALMODELS_TOOL_JSON", JSON.stringify(f.source));
  let statusCalls = 0;
  const runProc = vi.fn<typeof import("./process.js").runProcess>(
    async (_file, args) => {
      if (args.includes("status")) {
        statusCalls += 1;
        return {
          code: 0,
          stdout: JSON.stringify({
            schema: "localmodels.library-status/v1",
            models:
              statusCalls === 1
                ? [
                    { id: "spark-x2.6-4b:Q4_K_M", state: "loaded" },
                    { id: "qwen3.8-27b:UD-Q4_K_M", state: "loading" },
                    {
                      id: "crashed-model:Q4_K_M",
                      state: "failed",
                      error: { code: "HEALTH_CHECK_FAILED" },
                    },
                    {
                      id: "stopped-dl:Q4_K_M",
                      state: "failed",
                      error: { code: "NETWORK_UNAVAILABLE" },
                    },
                    { id: "idle-model:Q4_K_M", state: "idle" },
                  ]
                : [
                    { id: "spark-x2.6-4b:Q4_K_M", state: "idle" },
                    { id: "qwen3.8-27b:UD-Q4_K_M", state: "idle" },
                    { id: "crashed-model:Q4_K_M", state: "idle" },
                    { id: "idle-model:Q4_K_M", state: "idle" },
                  ],
          }),
          stderr: "",
        };
      }
      return { code: 0, stdout: "{}", stderr: "" };
    },
  );
  await stopLocalmodels(
    f.home,
    { signal: AbortSignal.timeout(5000), keepController: true },
    { runProcess: runProc, cancelPollMs: 1, cancelWaitMs: 50 },
  );
  expect(await readResumeLocalModels(f.home)).toEqual([
    "spark-x2.6-4b:Q4_K_M",
    "qwen3.8-27b:UD-Q4_K_M",
    "crashed-model:Q4_K_M",
  ]);
  if (process.platform !== "win32") {
    expect((await stat(localmodelsResumeModelsFile(f.home))).mode & 0o777).toBe(
      0o600,
    );
  }

  // A follow-up stop (e.g. Windows setup `--stop` after the app already quit)
  // sees all models idle and preserves the pending list rather than wiping it.
  await stopLocalmodels(
    f.home,
    { signal: AbortSignal.timeout(5000) },
    { runProcess: runProc },
  );
  expect(await readResumeLocalModels(f.home)).toEqual([
    "spark-x2.6-4b:Q4_K_M",
    "qwen3.8-27b:UD-Q4_K_M",
    "crashed-model:Q4_K_M",
  ]);

  // If a previous restore finished one model and left another pending before a
  // second quit, newly loaded models merge with the remaining pending list.
  await writeResumeLocalModels(f.home, ["still-pending:Q4_K_M"]);
  statusCalls = 0;
  await stopLocalmodels(
    f.home,
    { signal: AbortSignal.timeout(5000), keepController: true },
    { runProcess: runProc, cancelPollMs: 1, cancelWaitMs: 50 },
  );
  expect(await readResumeLocalModels(f.home)).toEqual([
    "spark-x2.6-4b:Q4_K_M",
    "qwen3.8-27b:UD-Q4_K_M",
    "crashed-model:Q4_K_M",
    "still-pending:Q4_K_M",
  ]);

  // After resume clears the record, a quit with downloaded models all idle
  // records an explicit empty list so intentional unloads stay unloaded.
  await clearResumeLocalModels(f.home);
  statusCalls = 2;
  await stopLocalmodels(
    f.home,
    { signal: AbortSignal.timeout(5000), keepController: true },
    { runProcess: runProc },
  );
  expect(await readResumeLocalModels(f.home)).toEqual([]);
});

test("readOnDiskLoadedLibraryModels returns regular owned loaded model records and ignores idle or invalid files", async () => {
  const f = await fixture();
  const modelsDir = path.join(
    localmodelsStateDirectory(f.home),
    "library",
    "models",
  );
  await mkdir(modelsDir, { recursive: true, mode: 0o700 });
  // localmodels writes model records under default umask (0644), not 0600.
  await writeFile(
    path.join(modelsDir, "a.json"),
    JSON.stringify({ id: "alpha:Q4_K_M", state: "loaded" }),
    { mode: 0o644 },
  );
  await writeFile(
    path.join(modelsDir, "b.json"),
    JSON.stringify({ id: "beta:Q8_0", state: "idle" }),
    { mode: 0o644 },
  );
  await writeFile(
    path.join(modelsDir, "c.json"),
    JSON.stringify({ id: "gamma:UD-Q4_K_XL", state: "loaded" }),
    { mode: 0o644 },
  );
  await writeFile(
    path.join(modelsDir, "bad.json"),
    JSON.stringify({ id: "../evil", state: "loaded" }),
    { mode: 0o644 },
  );
  await writeFile(path.join(modelsDir, "corrupt.json"), "{not json", {
    mode: 0o644,
  });
  expect(await readOnDiskLoadedLibraryModels(f.home)).toEqual([
    "alpha:Q4_K_M",
    "gamma:UD-Q4_K_XL",
  ]);
});

test("installs from a verified bundled kit archive offline without calling fetcher or deleting the archive", async () => {
  const f = await fixture();
  const bytes = await packed(f);
  const source = { ...f.source, sha256: hash(bytes), bytes: bytes.length };
  const distDir = path.join(f.home, "app-installer");
  await mkdir(distDir, { recursive: true });
  const distFile = path.join(distDir, "distribution.json");
  const bundledPath = bundledToolArchivePath(distFile)!;
  expect(bundledPath).toBe(
    path.join(distDir, BUNDLED_LOCALMODELS_KIT_FILENAME),
  );
  await writeFile(bundledPath, bytes);

  const fetcher = vi.fn(async () => {
    throw new Error("network should not be called");
  });
  const events: Array<{ kind: string; stage?: string; message: string }> = [];
  const tool = await ensureLocalmodelsTool(
    f.home,
    { onEvent: (event) => events.push(event) },
    { source, bundledArchivePath: bundledPath, fetcher },
  );

  expect(fetcher).not.toHaveBeenCalled();
  const directory = path.join(f.home, "tools", "localmodels", source.sha256);
  expect(tool.python).toBe(path.join(directory, "python", "python"));
  expect(tool.moduleDir).toBe(path.join(directory, "modules"));
  expect(tool.sourceCommit).toBe(source.sourceCommit);
  // The app's bundled archive must remain intact after unpacking.
  expect(existsSync(bundledPath)).toBe(true);
  expect(await readFile(bundledPath)).toEqual(bytes);
  expect(
    events.some(
      (event) =>
        event.kind === "log" &&
        event.stage === "preflight" &&
        event.message.includes("bundled localmodels kit archive"),
    ),
  ).toBe(true);
  if (process.platform !== "win32") {
    expect((await stat(directory)).mode & 0o777).toBe(
      process.platform === "linux" ? 0o700 : 0o500,
    );
  }
});

test("resolves the bundled kit archive via LINGER_LOCALMODELS_TOOL_ARCHIVE when source comes from env", async () => {
  const f = await fixture();
  const bytes = await packed(f);
  const source = { ...f.source, sha256: hash(bytes), bytes: bytes.length };
  const distDir = path.join(f.home, "env-installer");
  await mkdir(distDir, { recursive: true });
  const bundledPath = path.join(distDir, BUNDLED_LOCALMODELS_KIT_FILENAME);
  await writeFile(bundledPath, bytes);
  vi.stubEnv("LINGER_LOCALMODELS_TOOL_JSON", JSON.stringify(source));
  vi.stubEnv("LINGER_LOCALMODELS_TOOL_ARCHIVE", bundledPath);

  const fetcher = vi.fn(async () => {
    throw new Error("network should not be called");
  });
  const tool = await ensureLocalmodelsTool(f.home, {}, { fetcher });
  expect(fetcher).not.toHaveBeenCalled();
  expect(tool.moduleDir).toBe(
    path.join(f.home, "tools", "localmodels", source.sha256, "modules"),
  );
  expect(existsSync(bundledPath)).toBe(true);
});

test("fails closed when a bundled kit archive has a sha256 or byte size mismatch and never calls fetcher", async () => {
  const f = await fixture();
  const bytes = await packed(f);
  const source = { ...f.source, sha256: hash(bytes), bytes: bytes.length };
  const directory = path.join(f.home, "tools", "localmodels", source.sha256);
  const fetcher = vi.fn(async () => new Response(bytes));

  // Same byte length, corrupted content -> checksum mismatch.
  const wrongHashPath = path.join(f.home, "wrong-hash.tgz");
  const corrupted = Buffer.from(bytes);
  corrupted[corrupted.length - 1] = (corrupted.at(-1) ?? 0) ^ 0xff;
  await writeFile(wrongHashPath, corrupted);
  await expect(
    ensureLocalmodelsTool(
      f.home,
      {},
      { source, bundledArchivePath: wrongHashPath, fetcher },
    ),
  ).rejects.toThrow(/checksum mismatch/i);
  expect(fetcher).not.toHaveBeenCalled();
  expect(existsSync(directory)).toBe(false);
  expect(existsSync(wrongHashPath)).toBe(true);

  // Wrong byte length -> size mismatch.
  const wrongSizePath = path.join(f.home, "wrong-size.tgz");
  await writeFile(wrongSizePath, Buffer.concat([bytes, Buffer.from([0])]));
  await expect(
    ensureLocalmodelsTool(
      f.home,
      {},
      { source, bundledArchivePath: wrongSizePath, fetcher },
    ),
  ).rejects.toThrow(/size mismatch/i);
  expect(fetcher).not.toHaveBeenCalled();
  expect(existsSync(directory)).toBe(false);
});

test.skipIf(process.platform === "win32")(
  "fails closed when a bundled kit archive is a symlink or directory",
  async () => {
    const f = await fixture();
    const bytes = await packed(f);
    const source = { ...f.source, sha256: hash(bytes), bytes: bytes.length };
    const directory = path.join(f.home, "tools", "localmodels", source.sha256);
    const fetcher = vi.fn(async () => new Response(bytes));

    const realArchive = path.join(f.home, "real.tgz");
    await writeFile(realArchive, bytes);
    const linkedArchive = path.join(f.home, BUNDLED_LOCALMODELS_KIT_FILENAME);
    await symlink(realArchive, linkedArchive);
    await expect(
      ensureLocalmodelsTool(
        f.home,
        {},
        { source, bundledArchivePath: linkedArchive, fetcher },
      ),
    ).rejects.toThrow(/regular non-symlink/i);
    expect(fetcher).not.toHaveBeenCalled();
    expect(existsSync(directory)).toBe(false);

    const dirArchive = path.join(f.home, "dir-archive.tgz");
    await mkdir(dirArchive);
    await expect(
      ensureLocalmodelsTool(
        f.home,
        {},
        { source, bundledArchivePath: dirArchive, fetcher },
      ),
    ).rejects.toThrow(/regular non-symlink/i);
    expect(fetcher).not.toHaveBeenCalled();
    expect(existsSync(directory)).toBe(false);
  },
);

test("falls through to the normal download path when the bundled kit archive is absent", async () => {
  const f = await fixture();
  const bytes = await packed(f);
  const source = { ...f.source, sha256: hash(bytes), bytes: bytes.length };
  const missingBundledPath = path.join(
    f.home,
    "missing-installer",
    BUNDLED_LOCALMODELS_KIT_FILENAME,
  );
  const fetcher = vi.fn(async () => new Response(bytes));

  const tool = await ensureLocalmodelsTool(
    f.home,
    {},
    { source, bundledArchivePath: missingBundledPath, fetcher },
  );
  expect(fetcher).toHaveBeenCalledTimes(1);
  expect(tool.moduleDir).toBe(
    path.join(f.home, "tools", "localmodels", source.sha256, "modules"),
  );
});

test("validateToolSource preserves optional runtimeBaselines and omits them when absent", () => {
  const base = {
    url: "https://example.com/kit.tgz",
    sha256: "a".repeat(64),
    bytes: 1234,
    sourceCommit: "b".repeat(40),
    manifestSha256: "c".repeat(64),
  };
  expect(validateToolSource(base)).not.toHaveProperty("runtimeBaselines");
  expect(
    validateToolSource({
      ...base,
      runtimeBaselines: {
        codex: "0.166.0",
        claude: "2.1.282",
        pi: "1.2.0",
      },
    }),
  ).toMatchObject({
    runtimeBaselines: {
      codex: "0.166.0",
      claude: "2.1.282",
      pi: "1.2.0",
    },
  });
});

test("cold single-pass unpack verification rejects mismatched asset checksums without promoting the kit", async () => {
  const f = await fixture();
  // Tamper with one file inside the kit archive while keeping tool.json's original manifest hash.
  await writeFile(
    path.join(f.directory, "modules", "localmodels", "__init__.py"),
    "corrupted-payload",
  );
  const bytes = await packed(f);
  const source = { ...f.source, sha256: hash(bytes), bytes: bytes.length };
  const targetDir = path.join(f.home, "tools", "localmodels", source.sha256);

  await expect(
    ensureLocalmodelsTool(
      f.home,
      {},
      {
        source,
        fetcher: async () => new Response(bytes),
      },
    ),
  ).rejects.toThrow("Upstream tool payload checksum mismatch.");
  expect(existsSync(targetDir)).toBe(false);
});

test("stopLocalmodels retires legacy foundations controller even when pinned tool is not installed", async () => {
  const f = await fixture();
  const msDir = path.join(f.home, "runtime", "model-services");
  await mkdir(msDir, { recursive: true });
  await writeFile(
    path.join(msDir, "control.json"),
    JSON.stringify({
      schema: "localmodels.service-controller/v1",
      port: 19450,
    }),
  );
  await atomicPrivate(
    path.join(msDir, "control.key"),
    JSON.stringify("controller-token"),
  );
  const requests: string[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string | URL | Request) => {
      requests.push(
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.href
            : input.url,
      );
      return new Response("{}", { status: 202 });
    }),
  );
  try {
    await stopLocalmodels(
      f.home,
      { signal: new AbortController().signal },
      { installed: async () => false },
    );
  } finally {
    vi.unstubAllGlobals();
  }
  expect(requests).toEqual(["http://127.0.0.1:19450/v1/controller/stop"]);
});

test("stopLocalmodels runs stack down when legacy state/stacks/*.run.json exists", async () => {
  const f = await fixture();
  const stacksDir = path.join(localmodelsStateDirectory(f.home), "stacks");
  await mkdir(stacksDir, { recursive: true });
  await writeFile(path.join(stacksDir, "main.run.json"), "{}");
  const calls: string[][] = [];
  await stopLocalmodels(
    f.home,
    { signal: new AbortController().signal, keepController: true },
    {
      installed: async () => true,
      run: async (_home, args) => {
        calls.push(args);
        if (args[0] === "library" && args[1] === "status") {
          return {
            code: 0,
            stdout: JSON.stringify({ models: [] }),
            stderr: "",
          };
        }
        return { code: 0, stdout: "{}", stderr: "" };
      },
    },
  );
  expect(calls).toContainEqual(["stack", "down", "--json"]);
});

test("stopLocalmodels records library status timeout failure and still executes stack down within tight deadlineAt", async () => {
  const f = await fixture();
  const stacksDir = path.join(localmodelsStateDirectory(f.home), "stacks");
  await mkdir(stacksDir, { recursive: true });
  await writeFile(path.join(stacksDir, "main.run.json"), "{}");
  const calls: { args: string[]; timeoutMs?: number }[] = [];
  const now = 1_000_000;
  const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => now);
  try {
    await expect(
      stopLocalmodels(
        f.home,
        {
          signal: new AbortController().signal,
          keepController: true,
          deadlineAt: now + 35_000,
        },
        {
          installed: async () => true,
          run: async (_home, args, runOptions) => {
            calls.push({ args, timeoutMs: runOptions?.timeoutMs });
            if (args[0] === "library" && args[1] === "status") {
              throw new Error(`timed out after ${runOptions?.timeoutMs}ms`);
            }
            return { code: 0, stdout: "{}", stderr: "" };
          },
        },
      ),
    ).rejects.toThrow("localmodels library status: timed out after 5000ms");
  } finally {
    nowSpy.mockRestore();
  }
  expect(calls.map((c) => [c.args[0], c.args[1]])).toEqual([
    ["library", "status"],
    ["stack", "down"],
  ]);
  expect(calls[0]?.timeoutMs).toBe(5_000);
  expect(calls[1]?.timeoutMs).toBeGreaterThanOrEqual(25_000);
  expect(calls[1]?.timeoutMs).toBeLessThanOrEqual(35_000);
});

test("stopLocalmodels gives status 30s, unload 60s, and stack down up to 120s when deadlineAt is ample", async () => {
  const f = await fixture();
  const stacksDir = path.join(localmodelsStateDirectory(f.home), "stacks");
  await mkdir(stacksDir, { recursive: true });
  await writeFile(path.join(stacksDir, "main.run.json"), "{}");
  const calls: { args: string[]; timeoutMs?: number }[] = [];
  await stopLocalmodels(
    f.home,
    {
      signal: new AbortController().signal,
      keepController: true,
      deadlineAt: Date.now() + 200_000,
    },
    {
      installed: async () => true,
      run: async (_home, args, runOptions) => {
        calls.push({ args, timeoutMs: runOptions?.timeoutMs });
        if (args[0] === "library" && args[1] === "status") {
          return {
            code: 0,
            stdout: JSON.stringify({
              models: [{ id: "qwen3-8b:Q4_K_M", state: "loaded" }],
            }),
            stderr: "",
          };
        }
        return { code: 0, stdout: "{}", stderr: "" };
      },
    },
  );
  expect(calls.map((c) => [c.args[0], c.args[1], c.timeoutMs])).toEqual([
    ["library", "status", 30_000],
    ["library", "unload", 60_000],
    ["stack", "down", 120_000],
  ]);
});

test("stopLocalmodels skips pre-steps when deadlineAt is within stack down reserve, rejects with skipped failure, and still runs stack down", async () => {
  const f = await fixture();
  const stacksDir = path.join(localmodelsStateDirectory(f.home), "stacks");
  await mkdir(stacksDir, { recursive: true });
  await writeFile(path.join(stacksDir, "main.run.json"), "{}");
  const calls: { args: string[]; timeoutMs?: number }[] = [];
  await expect(
    stopLocalmodels(
      f.home,
      {
        signal: new AbortController().signal,
        keepController: true,
        deadlineAt: Date.now() + 20_000,
      },
      {
        installed: async () => true,
        run: async (_home, args, runOptions) => {
          calls.push({ args, timeoutMs: runOptions?.timeoutMs });
          return { code: 0, stdout: "{}", stderr: "" };
        },
      },
    ),
  ).rejects.toThrow(
    "localmodels library status: skipped to reserve budget for stack down",
  );
  expect(calls.map((c) => c.args)).toEqual([["stack", "down", "--json"]]);
  expect(calls[0]?.timeoutMs).toBeGreaterThanOrEqual(5_000);
  expect(calls[0]?.timeoutMs).toBeLessThanOrEqual(20_000);
});

test("stopLocalmodels never dips into 30s stack down reserve when deadlineAt is 32s away", async () => {
  const f = await fixture();
  const stacksDir = path.join(localmodelsStateDirectory(f.home), "stacks");
  await mkdir(stacksDir, { recursive: true });
  await writeFile(path.join(stacksDir, "main.run.json"), "{}");
  const calls: { args: string[]; timeoutMs?: number }[] = [];
  const nowSpy = vi.spyOn(Date, "now").mockReturnValue(1_000_000);
  try {
    await expect(
      stopLocalmodels(
        f.home,
        {
          signal: new AbortController().signal,
          keepController: true,
          deadlineAt: 1_000_000 + 32_000,
        },
        {
          installed: async () => true,
          run: async (_home, args, runOptions) => {
            calls.push({ args, timeoutMs: runOptions?.timeoutMs });
            return { code: 0, stdout: "{}", stderr: "" };
          },
        },
      ),
    ).rejects.toThrow(
      "localmodels library status: skipped to reserve budget for stack down",
    );
  } finally {
    nowSpy.mockRestore();
  }
  expect(calls.map((c) => c.args)).toEqual([["stack", "down", "--json"]]);
  expect(calls[0]?.timeoutMs).toBe(32_000);
});

test("stopLocalmodels records every remaining model when unloadAll skips to reserve budget for stack down", async () => {
  const f = await fixture();
  const stacksDir = path.join(localmodelsStateDirectory(f.home), "stacks");
  await mkdir(stacksDir, { recursive: true });
  await writeFile(path.join(stacksDir, "main.run.json"), "{}");
  const calls: string[][] = [];
  let now = 1_000_000;
  const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => now);
  try {
    await expect(
      stopLocalmodels(
        f.home,
        {
          signal: new AbortController().signal,
          keepController: true,
          deadlineAt: now + 40_000,
        },
        {
          installed: async () => true,
          run: async (_home, args) => {
            calls.push(args);
            if (args[0] === "library" && args[1] === "status") {
              // Advance clock so less than 35s remains before unloadAll runs.
              now += 6_000;
              return {
                code: 0,
                stdout: JSON.stringify({
                  models: [
                    { id: "qwen3-8b:Q4_K_M", state: "loaded" },
                    { id: "llama3-8b:Q4_K_M", state: "loaded" },
                  ],
                }),
                stderr: "",
              };
            }
            return { code: 0, stdout: "{}", stderr: "" };
          },
        },
      ),
    ).rejects.toThrow(
      "localmodels library unload qwen3-8b:Q4_K_M: skipped to reserve budget for stack down; localmodels library unload llama3-8b:Q4_K_M: skipped to reserve budget for stack down",
    );
  } finally {
    nowSpy.mockRestore();
  }
  expect(calls).toEqual([
    ["library", "status", "--base-dir", expect.any(String), "--json"],
    ["stack", "down", "--json"],
  ]);
});

test("stopLocalmodels does not reserve stack down budget on direct-Pi installs without legacy .run.json", async () => {
  const f = await fixture();
  const calls: { args: string[]; timeoutMs?: number }[] = [];
  await stopLocalmodels(
    f.home,
    {
      signal: new AbortController().signal,
      keepController: true,
      deadlineAt: Date.now() + 25_000,
    },
    {
      installed: async () => true,
      run: async (_home, args, runOptions) => {
        calls.push({ args, timeoutMs: runOptions?.timeoutMs });
        if (args[0] === "library" && args[1] === "status") {
          return {
            code: 0,
            stdout: JSON.stringify({
              models: [{ id: "qwen3-8b:Q4_K_M", state: "loaded" }],
            }),
            stderr: "",
          };
        }
        return { code: 0, stdout: "{}", stderr: "" };
      },
    },
  );
  expect(calls.map((c) => [c.args[0], c.args[1]])).toEqual([
    ["library", "status"],
    ["library", "unload"],
  ]);
  expect(calls[0]?.timeoutMs).toBeGreaterThan(20_000);
  expect(calls[0]?.timeoutMs).toBeLessThanOrEqual(25_000);
  expect(calls[1]?.timeoutMs).toBeGreaterThan(20_000);
  expect(calls[1]?.timeoutMs).toBeLessThanOrEqual(25_000);
});

test("stopLocalmodels records failure when speech status skips to reserve budget for stack down", async () => {
  const f = await fixture();
  const stateDir = localmodelsStateDirectory(f.home);
  const stacksDir = path.join(stateDir, "stacks");
  await mkdir(stacksDir, { recursive: true });
  await writeFile(path.join(stacksDir, "main.run.json"), "{}");
  await mkdir(path.join(stateDir, "speech"), { recursive: true });
  const calls: string[][] = [];
  let now = 1_000_000;
  const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => now);
  try {
    await expect(
      stopLocalmodels(
        f.home,
        {
          signal: new AbortController().signal,
          keepController: true,
          deadlineAt: now + 40_000,
        },
        {
          installed: async () => true,
          run: async (_home, args) => {
            calls.push(args);
            if (args[0] === "library" && args[1] === "status") {
              // Advance clock so less than 35s remains before speech status runs.
              now += 6_000;
              return {
                code: 0,
                stdout: JSON.stringify({ models: [] }),
                stderr: "",
              };
            }
            return { code: 0, stdout: "{}", stderr: "" };
          },
        },
      ),
    ).rejects.toThrow(
      "localmodels speech status: skipped to reserve budget for stack down",
    );
  } finally {
    nowSpy.mockRestore();
  }
  expect(calls).toEqual([
    ["library", "status", "--base-dir", expect.any(String), "--json"],
    ["stack", "down", "--json"],
  ]);
});

test("stopLocalmodels records failure when tts status skips to reserve budget for stack down", async () => {
  const f = await fixture();
  const stateDir = localmodelsStateDirectory(f.home);
  const stacksDir = path.join(stateDir, "stacks");
  await mkdir(stacksDir, { recursive: true });
  await writeFile(path.join(stacksDir, "main.run.json"), "{}");
  const ttsStateDir = path.join(stateDir, "tts");
  await mkdir(ttsStateDir, { recursive: true });
  await writeFile(path.join(ttsStateDir, "runtime.json"), '{"running":true}\n');
  const calls: string[][] = [];
  let now = 1_000_000;
  const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => now);
  try {
    await expect(
      stopLocalmodels(
        f.home,
        {
          signal: new AbortController().signal,
          keepController: true,
          deadlineAt: now + 40_000,
        },
        {
          installed: async () => true,
          run: async (_home, args) => {
            calls.push(args);
            if (args[0] === "library" && args[1] === "status") {
              // Advance clock so less than 35s remains before tts status runs.
              now += 6_000;
              return {
                code: 0,
                stdout: JSON.stringify({ models: [] }),
                stderr: "",
              };
            }
            return { code: 0, stdout: "{}", stderr: "" };
          },
        },
      ),
    ).rejects.toThrow(
      "localmodels tts status: skipped to reserve budget for stack down",
    );
  } finally {
    nowSpy.mockRestore();
  }
  expect(calls).toEqual([
    ["library", "status", "--base-dir", expect.any(String), "--json"],
    ["stack", "down", "--json"],
  ]);
});

test("stopLocalmodels skips retired INVALID_STATE failed models when recording resume list and unloading", async () => {
  const f = await fixture();
  const calls: string[][] = [];
  await stopLocalmodels(
    f.home,
    { signal: new AbortController().signal, keepController: true },
    {
      installed: async () => true,
      run: async (_home, args) => {
        calls.push(args);
        if (args[0] === "library" && args[1] === "status") {
          return {
            code: 0,
            stdout: JSON.stringify({
              models: [
                {
                  id: "retired-old:Q4_K_M",
                  state: "failed",
                  error: { code: "INVALID_STATE", detail: "Retired" },
                },
                {
                  id: "qwen3-8b:Q4_K_M",
                  state: "loaded",
                },
              ],
            }),
            stderr: "",
          };
        }
        return { code: 0, stdout: "{}", stderr: "" };
      },
    },
  );
  expect(calls).not.toContainEqual([
    "library",
    "unload",
    "retired-old:Q4_K_M",
    "--json",
  ]);
  expect(await readResumeLocalModels(f.home)).toEqual(["qwen3-8b:Q4_K_M"]);
});

test("stopLocalmodels skips untouched homes without creating runtime/localmodels", async () => {
  const f = await fixture();
  vi.stubEnv("LINGER_LOCALMODELS_TOOL_JSON", JSON.stringify(f.source));
  const runProc = vi.fn<typeof import("./process.js").runProcess>(async () => ({
    code: 0,
    stdout: "{}",
    stderr: "",
  }));

  await stopLocalmodels(
    f.home,
    { signal: AbortSignal.timeout(5000) },
    { runProcess: runProc },
  );

  expect(runProc).not.toHaveBeenCalled();
  expect(existsSync(path.join(f.home, "runtime", "localmodels"))).toBe(false);
});

test("stopLocalmodels runs stack down with LOCALMODELS_BIFROST_DIR and retires leftover home-scoped bifrost-http", async () => {
  const f = await fixture();
  const spacedHome = path.join(f.home, "John Doe");
  const bifrostDir = path.join(spacedHome, "runtime", "localmodels", "bifrost");
  const addrFile = path.join(
    spacedHome,
    "runtime",
    "localmodels",
    "bifrost-addr",
  );
  await mkdir(bifrostDir, { recursive: true });
  await writeFile(addrFile, "127.0.0.1:18480\n");

  const seenCalls: Array<{ args: string[]; bifrostEnv?: string }> = [];
  const killed: number[] = [];
  await stopLocalmodels(
    spacedHome,
    { signal: AbortSignal.timeout(5000), keepController: true },
    {
      installed: async () => true,
      run: async (_home, args, options) => {
        seenCalls.push({
          args,
          bifrostEnv: options?.legacyBifrostDir,
        });
        if (args[0] === "library" && args[1] === "status") {
          return {
            code: 0,
            stdout: JSON.stringify({ models: [] }),
            stderr: "",
          };
        }
        return { code: 0, stdout: "{}", stderr: "" };
      },
      listWindowsProcesses: async () => [
        {
          pid: 4100,
          parent: 1,
          created: 100,
          command: `"${path.join(bifrostDir, "bifrost-http.exe")}" --port 18480`,
        },
        {
          pid: 4101,
          parent: 1,
          created: 100,
          command: `${path.join(bifrostDir, "bifrost-http.exe")} --port 18480`,
        },
        {
          pid: 4150,
          parent: 1,
          created: 101,
          command: `powershell.exe -Command "${path.join(bifrostDir, "bifrost-http.exe")}"`,
        },
        {
          pid: 4151,
          parent: 1,
          created: 101,
          command: `powershell -Command ${path.join(bifrostDir, "bifrost-http.exe")}`,
        },
        {
          pid: 4152,
          parent: 1,
          created: 101,
          command: `cmd /c "${path.join(bifrostDir, "bifrost-http.exe")} --port 18480"`,
        },
        {
          pid: 4153,
          parent: 1,
          created: 101,
          command: `node script.js ${path.join(bifrostDir, "bifrost-http.exe")}`,
        },
        {
          pid: 4154,
          parent: 1,
          created: 101,
          command: `C:\\Program Files\\nodejs\\node script.js ${path.join(bifrostDir, "bifrost-http.exe")}`,
        },
        {
          pid: 4155,
          parent: 1,
          created: 101,
          command: `"${path.join(spacedHome, "runtime", "localmodels-other", "bifrost", "bifrost-http.exe")}" --port 18480`,
        },
        {
          pid: 4200,
          parent: 1,
          created: 101,
          command: '"C:\\other\\bifrost-http.exe" --port 18480',
        },
      ],
      killProcess: (pid) => {
        killed.push(pid);
      },
    },
  );

  expect(seenCalls).toContainEqual({
    args: ["stack", "down", "--json"],
    bifrostEnv: bifrostDir,
  });
  expect(killed).toEqual([4100, 4101]);
  expect(existsSync(addrFile)).toBe(false);
});

test("logs command attribution under stage runtime when runLocalmodels throws a timeout", async () => {
  const f = await fixture();
  vi.stubEnv("LINGER_LOCALMODELS_TOOL_JSON", JSON.stringify(f.source));
  const events: { kind: string; stage?: string; message: string }[] = [];
  const timeout = Object.assign(
    new Error("Command produced no output for 240 s"),
    { code: "COMMAND_TIMEOUT" },
  );
  const run = vi.fn<typeof import("./process.js").runProcess>(async () => {
    throw timeout;
  });

  await expect(
    runLocalmodels(
      f.home,
      ["harness", "apply", "plan", "--jsonl"],
      { onEvent: (event) => events.push(event) },
      { run },
    ),
  ).rejects.toBe(timeout);

  expect(events).toContainEqual({
    kind: "log",
    stage: "runtime",
    message: expect.stringMatching(
      /^localmodels harness apply failed after \d+\.\ds \(tool checked in \d+\.\ds\): Command produced no output for 240 s\n$/,
    ),
  });
});

async function packNpmArchive(
  tempRoot: string,
  name: string,
  files: Record<string, { body: string | Buffer; mode?: number }>,
): Promise<Buffer> {
  const stage = path.join(tempRoot, `stage-${name}`);
  const pkgDir = path.join(stage, "package");
  await mkdir(pkgDir, { recursive: true });
  for (const [rel, spec] of Object.entries(files)) {
    const dest = path.join(pkgDir, ...rel.split("/"));
    await mkdir(path.dirname(dest), { recursive: true });
    await writeFile(dest, spec.body, { mode: spec.mode ?? 0o644 });
  }
  const archive = path.join(tempRoot, `${name}.tgz`);
  execFileSync(tarCommand(), ["-czf", archive, "-C", stage, "package"], {
    env: { ...process.env, COPYFILE_DISABLE: "1" },
  });
  return readFile(archive);
}

async function buildV2RuntimeAndKitArchives(
  tempRoot: string,
  opts: {
    version: string;
    sourceCommit: string;
    runtime?: {
      archiveBytes: Buffer;
      source: LocalmodelsPythonRuntimeSource;
    };
  },
): Promise<{
  runtimeBytes: Buffer;
  runtimeSource: LocalmodelsPythonRuntimeSource;
  kitBytes: Buffer;
  toolSource: LocalmodelsToolSource;
}> {
  let runtimeBytes: Buffer;
  let runtimeSource: LocalmodelsPythonRuntimeSource;
  if (opts.runtime) {
    runtimeBytes = opts.runtime.archiveBytes;
    runtimeSource = opts.runtime.source;
  } else {
    const pythonRel =
      process.platform === "win32" ? "python/python.exe" : "python/bin/python3";
    const pyBody = "#!/bin/sh\necho shared-python\n";
    const runtimePkg = `@simplexai/localmodels-python-${process.platform}-${process.arch}`;
    const runtimeVersion = "3.12.16-r20260325.1a2b3c4d";
    const runtimeJson = JSON.stringify({
      schemaVersion: 1,
      kind: "python-runtime",
      platform: process.platform,
      arch: process.arch,
      pythonVersion: "3.12.16",
      pythonRelease: "20260325",
      sourceSha256: "9".repeat(64),
      python: pythonRel,
      assets: { [pythonRel]: hash(pyBody) },
    });
    runtimeBytes = await packNpmArchive(tempRoot, "runtime", {
      "runtime.json": { body: runtimeJson, mode: 0o600 },
      [pythonRel]: { body: pyBody, mode: 0o755 },
    });
    const rtSha = hash(runtimeBytes);
    runtimeSource = {
      package: runtimePkg,
      version: runtimeVersion,
      url: `https://example.com/runtimes/${rtSha}.tgz`,
      sha256: rtSha,
      bytes: runtimeBytes.length,
      manifestSha256: hash(runtimeJson),
      python: pythonRel,
    };
  }
  const initBody = `# thin kit ${opts.version}\n`;
  const toolJson = JSON.stringify({
    schemaVersion: 2,
    archiveLayout: "npm-package-v2",
    platform: process.platform,
    arch: process.arch,
    sourceCommit: opts.sourceCommit,
    python: runtimeSource.python,
    moduleDir: "modules",
    pythonRuntime: {
      package: runtimeSource.package,
      version: runtimeSource.version,
      sha256: runtimeSource.sha256,
      bytes: runtimeSource.bytes,
      manifestSha256: runtimeSource.manifestSha256,
      python: runtimeSource.python,
    },
    assets: { "modules/localmodels/__init__.py": hash(initBody) },
  });
  const kitBytes = await packNpmArchive(
    tempRoot,
    `kit-${opts.version.replace(/[^a-z0-9]/gi, "_")}`,
    {
      "tool.json": { body: toolJson, mode: 0o600 },
      "modules/localmodels/__init__.py": { body: initBody },
    },
  );
  const kitSha = hash(kitBytes);
  return {
    runtimeBytes,
    runtimeSource,
    kitBytes,
    toolSource: {
      version: opts.version,
      url: `https://example.com/kits/${opts.version}.tgz`,
      sha256: kitSha,
      bytes: kitBytes.length,
      sourceCommit: opts.sourceCommit,
      manifestSha256: hash(toolJson),
      pythonRuntime: runtimeSource,
    },
  };
}

test("npm-package-v2 downloads shared Python runtime once and reuses it across thin-kit upgrades", async () => {
  const home = await mkdtemp(path.join(os.tmpdir(), "linger-v2-reuse-"));
  roots.push(home);
  await mkdir(path.dirname(regionFile(home)), { recursive: true });
  await writeFile(
    regionFile(home),
    JSON.stringify({
      schema: REGION_SCHEMA,
      region: "global",
      resolved_at: new Date().toISOString(),
      method: "probe",
    }),
  );

  const stage = await mkdtemp(path.join(os.tmpdir(), "linger-v2-stage-"));
  roots.push(stage);
  const v1Build = await buildV2RuntimeAndKitArchives(stage, {
    version: "0.2.0rc1",
    sourceCommit: "a".repeat(40),
  });
  const v2Build = await buildV2RuntimeAndKitArchives(stage, {
    version: "0.2.0",
    sourceCommit: "b".repeat(40),
    runtime: {
      archiveBytes: v1Build.runtimeBytes,
      source: v1Build.runtimeSource,
    },
  });

  const fetchedUrls: string[] = [];
  const fetcher = vi.fn(async (input: string | URL | Request) => {
    const url =
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.href
          : input.url;
    fetchedUrls.push(url);
    if (url === v1Build.runtimeSource.url)
      return new Response(new Uint8Array(v1Build.runtimeBytes));
    if (url === v1Build.toolSource.url)
      return new Response(new Uint8Array(v1Build.kitBytes));
    if (url === v2Build.toolSource.url)
      return new Response(new Uint8Array(v2Build.kitBytes));
    return new Response("not found", { status: 404 });
  });

  const first = await ensureLocalmodelsTool(
    home,
    {},
    { source: v1Build.toolSource, origin: "active", fetcher },
  );
  const expectedRuntimeDir = path.join(
    home,
    "tools",
    "localmodels",
    "python",
    v1Build.runtimeSource.sha256,
  );
  expect(first.python.startsWith(expectedRuntimeDir)).toBe(true);
  expect(first.moduleDir).toBe(
    path.join(
      home,
      "tools",
      "localmodels",
      v1Build.toolSource.sha256,
      "modules",
    ),
  );
  expect(fetchedUrls).toEqual([
    v1Build.runtimeSource.url,
    v1Build.toolSource.url,
  ]);

  // Second thin-kit version shares the exact runtime: only the thin kit downloads.
  fetchedUrls.length = 0;
  const second = await ensureLocalmodelsTool(
    home,
    {},
    { source: v2Build.toolSource, origin: "active", fetcher },
  );
  expect(second.python).toBe(first.python);
  expect(second.moduleDir).toBe(
    path.join(
      home,
      "tools",
      "localmodels",
      v2Build.toolSource.sha256,
      "modules",
    ),
  );
  expect(fetchedUrls).toEqual([v2Build.toolSource.url]);

  // installedPinnedTool verifies the v2 thin kit + shared runtime offline.
  const pinned = await installedPinnedTool(home, v2Build.toolSource);
  expect(pinned).toBeDefined();
  expect(second).toMatchObject(pinned!);
  expect(second.changed).toBe(true);

  // Tampering the shared runtime causes installedPinnedTool to fail closed.
  if (process.platform !== "win32") await chmod(expectedRuntimeDir, 0o700);
  const runtimeJsonPath = path.join(expectedRuntimeDir, "runtime.json");
  if (process.platform !== "win32") await chmod(runtimeJsonPath, 0o600);
  await writeFile(runtimeJsonPath, '{"tampered":true}');
  await expect(installedPinnedTool(home, v2Build.toolSource)).rejects.toThrow(
    /could not be verified/i,
  );
});

test("npm-package-v2 installs offline from bundled kit and runtime archives with zero network fetches", async () => {
  const home = await mkdtemp(path.join(os.tmpdir(), "linger-v2-bundled-"));
  roots.push(home);
  await mkdir(path.dirname(regionFile(home)), { recursive: true });
  await writeFile(
    regionFile(home),
    JSON.stringify({
      schema: REGION_SCHEMA,
      region: "global",
      resolved_at: new Date().toISOString(),
      method: "probe",
    }),
  );

  const stage = await mkdtemp(path.join(os.tmpdir(), "linger-v2-bstage-"));
  roots.push(stage);
  const build = await buildV2RuntimeAndKitArchives(stage, {
    version: "0.2.0",
    sourceCommit: "c".repeat(40),
  });
  const distDir = path.join(stage, "installer");
  await mkdir(distDir, { recursive: true });
  const bundledKit = path.join(distDir, BUNDLED_LOCALMODELS_KIT_FILENAME);
  const bundledRt = path.join(distDir, BUNDLED_LOCALMODELS_RUNTIME_FILENAME);
  await writeFile(bundledKit, build.kitBytes);
  await writeFile(bundledRt, build.runtimeBytes);
  expect(bundledRuntimeArchivePath(bundledKit)).toBe(bundledRt);

  const fetcher = vi.fn(
    async () => new Response("unexpected", { status: 500 }),
  );
  const tool = await ensureLocalmodelsTool(
    home,
    {},
    {
      source: build.toolSource,
      origin: "bundled",
      bundledArchivePath: bundledKit,
      fetcher,
    },
  );
  expect(fetcher).not.toHaveBeenCalled();
  expect(tool.moduleDir).toBe(
    path.join(home, "tools", "localmodels", build.toolSource.sha256, "modules"),
  );
  expect(tool.python).toContain(
    path.join("tools", "localmodels", "python", build.runtimeSource.sha256),
  );
});

test("npm-package-v2 honors bundledArchivePath: null without falling back to LINGER_LOCALMODELS_TOOL_ARCHIVE", async () => {
  const home = await mkdtemp(path.join(os.tmpdir(), "linger-v2-null-bundled-"));
  roots.push(home);
  await mkdir(path.dirname(regionFile(home)), { recursive: true });
  await writeFile(
    regionFile(home),
    JSON.stringify({
      schema: REGION_SCHEMA,
      region: "global",
      resolved_at: new Date().toISOString(),
      method: "probe",
    }),
  );

  const stage = await mkdtemp(path.join(os.tmpdir(), "linger-v2-nbstage-"));
  roots.push(stage);
  const build = await buildV2RuntimeAndKitArchives(stage, {
    version: "0.2.0",
    sourceCommit: "d".repeat(40),
  });
  const distDir = path.join(stage, "installer");
  await mkdir(distDir, { recursive: true });
  const envKit = path.join(distDir, BUNDLED_LOCALMODELS_KIT_FILENAME);
  const envRt = path.join(distDir, BUNDLED_LOCALMODELS_RUNTIME_FILENAME);
  // Deliberately write corrupt bytes at the env-var location; bundledArchivePath: null must ignore it.
  await writeFile(envKit, Buffer.from("corrupt-env-kit"));
  await writeFile(envRt, Buffer.from("corrupt-env-runtime"));
  vi.stubEnv("LINGER_LOCALMODELS_TOOL_ARCHIVE", envKit);

  const fetchedUrls: string[] = [];
  const fetcher = vi.fn(async (input: string | URL | Request) => {
    const url =
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.href
          : input.url;
    fetchedUrls.push(url);
    if (url === build.runtimeSource.url)
      return new Response(new Uint8Array(build.runtimeBytes));
    if (url === build.toolSource.url)
      return new Response(new Uint8Array(build.kitBytes));
    return new Response("not found", { status: 404 });
  });

  try {
    const tool = await ensureLocalmodelsTool(
      home,
      {},
      {
        source: build.toolSource,
        origin: "bundled",
        bundledArchivePath: null,
        fetcher,
      },
    );
    expect(fetchedUrls).toEqual([
      build.runtimeSource.url,
      build.toolSource.url,
    ]);
    expect(tool.python).toContain(build.runtimeSource.sha256);
  } finally {
    vi.unstubAllEnvs();
  }
});

test.skipIf(process.platform === "win32")(
  "npm-package-v2 rejects symlinked <toolsRoot>/python parent and emits stage+log events on runtime lock wait",
  async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), "linger-v2-sym-"));
    roots.push(home);
    await mkdir(path.dirname(regionFile(home)), { recursive: true });
    await writeFile(
      regionFile(home),
      JSON.stringify({
        schema: REGION_SCHEMA,
        region: "global",
        resolved_at: new Date().toISOString(),
        method: "probe",
      }),
    );

    const stage = await mkdtemp(path.join(os.tmpdir(), "linger-v2-symstage-"));
    roots.push(stage);
    const build = await buildV2RuntimeAndKitArchives(stage, {
      version: "0.2.0",
      sourceCommit: "e".repeat(40),
    });

    const fetcher = vi.fn(async (input: string | URL | Request) => {
      const url =
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.href
            : input.url;
      if (url === build.runtimeSource.url)
        return new Response(new Uint8Array(build.runtimeBytes));
      if (url === build.toolSource.url)
        return new Response(new Uint8Array(build.kitBytes));
      return new Response("not found", { status: 404 });
    });

    // 1. Runtime lock contention emits both a stage event and a log event.
    const rtBase = path.join(home, "tools", "localmodels", "python");
    const rtLock = path.join(rtBase, "lock");
    await mkdir(rtLock, { recursive: true, mode: 0o700 });
    let releaseLock!: () => void;
    let lockHeld!: () => void;
    const holding = new Promise<void>((resolve) => {
      lockHeld = resolve;
    });
    const holder = withInstanceLock({ root: rtLock } as Instance, async () => {
      lockHeld();
      await new Promise<void>((resolve) => {
        releaseLock = resolve;
      });
    });
    const events: { kind: string; message?: string }[] = [];
    try {
      await holding;
      const waiting = ensureLocalmodelsTool(
        home,
        {
          onEvent: (event) =>
            events.push({ kind: event.kind, message: event.message }),
        },
        {
          source: build.toolSource,
          origin: "active",
          fetcher,
          lockPollMs: 10,
          lockWaitMs: 5_000,
        },
      );
      await vi.waitFor(() =>
        expect(
          events.some(
            (e) =>
              e.kind === "stage" &&
              e.message?.includes(
                "Python runtime download already in progress",
              ),
          ),
        ).toBe(true),
      );
      expect(
        events.some(
          (e) =>
            e.kind === "log" &&
            e.message?.includes(
              "Waiting for another process preparing the localmodels Python runtime",
            ),
        ),
      ).toBe(true);
      releaseLock();
      await holder;
      const tool = await waiting;
      expect(tool.python).toContain(build.runtimeSource.sha256);
    } finally {
      releaseLock?.();
      await holder.catch(() => {});
    }

    // 2. Replacing <toolsRoot>/python with a symlink outside toolsRoot must fail closed.
    const outside = await mkdtemp(path.join(os.tmpdir(), "linger-v2-outside-"));
    roots.push(outside);
    await reopenDirectories(rtBase);
    await rename(
      path.join(rtBase, build.runtimeSource.sha256),
      path.join(outside, build.runtimeSource.sha256),
    );
    await rm(rtBase, { recursive: true, force: true });
    await symlink(outside, rtBase);

    await expect(installedPinnedTool(home, build.toolSource)).rejects.toThrow(
      /could not be verified/i,
    );
    await expect(
      ensureLocalmodelsTool(
        home,
        {},
        { source: build.toolSource, origin: "active", fetcher },
      ),
    ).rejects.toThrow(/owned directory/i);
  },
);

test("ensureLocalmodelsTool reports changed=true on install and repair and changed=false on warm reuse", async () => {
  const f = await fixture();
  const bytes = await packed(f);
  const source: LocalmodelsToolSource = {
    ...f.source,
    sha256: hash(bytes),
    bytes: bytes.length,
  };
  let fetches = 0;
  const fetcher: typeof fetch = async () => {
    fetches += 1;
    return new Response(new Uint8Array(bytes), { status: 200 });
  };

  const installed = await ensureLocalmodelsTool(
    f.home,
    {},
    { source, origin: "bundled", fetcher },
  );
  expect(installed.changed).toBe(true);
  expect(fetches).toBe(1);

  // Warm reuse on an already-valid on-disk kit makes zero fetches and sets changed=false.
  const reused = await ensureLocalmodelsTool(
    f.home,
    {},
    { source, origin: "bundled", fetcher },
  );
  expect(reused.changed).toBe(false);
  expect(reused.python).toBe(installed.python);
  expect(fetches).toBe(1);

  // Tampering a kit file forces in-place repair and reports changed=true.
  const kitDir = path.dirname(installed.moduleDir);
  await reopenDirectories(kitDir);
  await writeFile(
    path.join(installed.moduleDir, "localmodels/__init__.py"),
    "corrupt",
  );
  const repaired = await ensureLocalmodelsTool(
    f.home,
    {},
    { source, origin: "bundled", fetcher },
  );
  expect(repaired.changed).toBe(true);
  expect(fetches).toBe(2);

  // Within withLocalmodelsToolCache, a session cache hit after a fresh install returns changed=false.
  await reopenDirectories(kitDir);
  await rm(kitDir, { recursive: true, force: true });
  await rm(`${kitDir}.verified.json`, { force: true });
  await withLocalmodelsToolCache(async () => {
    const first = await ensureLocalmodelsTool(
      f.home,
      {},
      { source, origin: "bundled", fetcher },
    );
    const second = await ensureLocalmodelsTool(
      f.home,
      {},
      { source, origin: "bundled", fetcher },
    );
    expect(first.changed).toBe(true);
    expect(second.changed).toBe(false);
    expect(second.python).toBe(first.python);
    expect(second.moduleDir).toBe(first.moduleDir);
  });
});

test("stopLocalmodels unloads loaded custom model IDs without persisting them as resumable", async () => {
  const f = await fixture();
  const curatedLoaded = "qwen3.5-9b";
  const customLoaded = "custom.hf.bartowski--qwen2.5-7b-instruct-gguf:Q4_K_M";
  const customLoading = "custom.hf.org--loading-model:Q4_K_M";
  const customFailed = "custom.hf.org--failed-model:Q4_K_M";
  const customStopped = "custom.ms.org--gated-model:Q4_K_M";
  const seen: string[][] = [];
  let loadingCancelled = false;
  const run = vi.fn<typeof runLocalmodels>(async (_home, args) => {
    seen.push(args);
    if (
      args[0] === "library" &&
      args[1] === "cancel" &&
      args[2] === customLoading
    ) {
      loadingCancelled = true;
      return { code: 0, stdout: JSON.stringify({ ok: true }), stderr: "" };
    }
    if (args[0] === "library" && args[1] === "status") {
      return {
        code: 0,
        stdout: JSON.stringify({
          schema: "localmodels.library-status/v1",
          models: [
            { id: curatedLoaded, state: "loaded", origin: "curated" },
            { id: customLoaded, state: "loaded", origin: "custom" },
            {
              id: customLoading,
              state: loadingCancelled ? "idle" : "loading",
              origin: "custom",
            },
            {
              id: customFailed,
              state: "failed",
              origin: "custom",
              error: { code: "SERVER_CRASHED" },
            },
            {
              id: customStopped,
              state: "failed",
              origin: "custom",
              error: { code: "HUB_AUTH_REQUIRED" },
            },
          ],
        }),
        stderr: "",
      };
    }
    return { code: 0, stdout: JSON.stringify({ ok: true }), stderr: "" };
  });
  await stopLocalmodels(
    f.home,
    { signal: AbortSignal.timeout(5000) },
    { run, installed: async () => true },
  );
  const cancelled = seen
    .filter((args) => args[0] === "library" && args[1] === "cancel")
    .map((args) => args[2]);
  const unloaded = seen
    .filter((args) => args[0] === "library" && args[1] === "unload")
    .map((args) => args[2]);
  expect(cancelled).toEqual([customLoading]);
  expect(unloaded).toEqual([curatedLoaded, customLoaded, customFailed]);
  expect(await readResumeLocalModels(f.home)).toEqual([curatedLoaded]);
  expect(isStoppedDownloadErrorCode("HUB_AUTH_REQUIRED")).toBe(true);
  expect(isStoppedDownloadErrorCode("HUB_FORBIDDEN")).toBe(true);
  expect(isStoppedDownloadErrorCode("HUB_UNREACHABLE")).toBe(true);
});

test("stopLocalmodels writes empty resume list when only custom models are active and on-disk scan skips custom models", async () => {
  const f = await fixture();
  const customLoaded = "custom.hf.bartowski--smollm2-135m-instruct-gguf:Q4_K_M";
  const run = vi.fn<typeof runLocalmodels>(async (_home, args) => {
    if (args[0] === "library" && args[1] === "status") {
      return {
        code: 0,
        stdout: JSON.stringify({
          schema: "localmodels.library-status/v1",
          models: [{ id: customLoaded, state: "loaded", origin: "custom" }],
        }),
        stderr: "",
      };
    }
    return { code: 0, stdout: JSON.stringify({ ok: true }), stderr: "" };
  });
  await stopLocalmodels(
    f.home,
    { signal: AbortSignal.timeout(5000) },
    { run, installed: async () => true },
  );
  expect(await readResumeLocalModels(f.home)).toEqual([]);

  const modelsDir = path.join(
    localmodelsStateDirectory(f.home),
    "library",
    "models",
  );
  await mkdir(modelsDir, { recursive: true });
  await writeFile(
    path.join(modelsDir, "curated.json"),
    JSON.stringify({ id: "qwen3.5-9b", state: "loaded", origin: "curated" }),
  );
  await writeFile(
    path.join(modelsDir, "custom-by-origin.json"),
    JSON.stringify({
      id: "by-origin-model",
      state: "loaded",
      origin: "custom",
    }),
  );
  await writeFile(
    path.join(modelsDir, "custom-by-prefix.json"),
    JSON.stringify({ id: customLoaded, state: "loaded" }),
  );
  expect(await readOnDiskLoadedLibraryModels(f.home)).toEqual(["qwen3.5-9b"]);

  await writeResumeLocalModels(f.home, [customLoaded, "qwen3.5-9b"]);
  expect(await readResumeLocalModels(f.home)).toEqual(["qwen3.5-9b"]);
});
