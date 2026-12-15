import { execFileSync, spawnSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

import {
  checkKitArchive,
  checkPackagedJsonBytes,
  nonPublicUrlReason,
} from "./check-localmodels-kit-downloads.mjs";

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "linger-kit-check-"));
  tempDirs.push(dir);
  return dir;
}

function buildKitArchive(
  files: Record<string, string | { symlink: string }>,
  prefix = "package/modules/localmodels",
): string {
  const root = makeTempDir();
  const staging = join(root, "staging");
  for (const [rel, spec] of Object.entries(files)) {
    const dest = join(staging, prefix, rel);
    mkdirSync(dirname(dest), { recursive: true });
    if (typeof spec === "string") {
      writeFileSync(dest, spec);
    } else {
      symlinkSync(spec.symlink, dest);
    }
  }
  const topDir = prefix.split("/")[0];
  const archivePath = join(root, "kit.tgz");
  execFileSync("tar", ["-czf", archivePath, "-C", staging, topDir], {
    env: { ...process.env, COPYFILE_DISABLE: "1" },
  });
  return archivePath;
}

describe("nonPublicUrlReason", () => {
  it("accepts public HTTPS URLs", () => {
    expect(
      nonPublicUrlReason(
        "https://github.com/ggml-org/llama.cpp/releases/download/b1/a.tgz",
      ),
    ).toBeUndefined();
    expect(
      nonPublicUrlReason(
        "https://releases.heylinger.com/cli/localmodels/a.tgz",
      ),
    ).toBeUndefined();
    expect(
      nonPublicUrlReason(
        "https://huggingface.co/Qwen/model/resolve/main/m.gguf",
      ),
    ).toBeUndefined();
  });

  it.each([
    [
      "http://192.168.10.117:6001/a.tgz",
      "non-public download host 192.168.10.117",
    ],
    [
      "HTTP://192.168.10.117:6001/a.tgz",
      "non-public download host 192.168.10.117",
    ],
    ["https://10.0.0.5/engine.tgz", "non-public download host 10.0.0.5"],
    ["https://172.16.0.10/model.gguf", "non-public download host 172.16.0.10"],
    ["https://100.64.0.1/model.gguf", "non-public download host 100.64.0.1"],
    ["https://127.0.0.1:8080/a.tgz", "non-public download host 127.0.0.1"],
    ["https://224.0.0.1/a.tgz", "non-public download host 224.0.0.1"],
    ["https://[::1]/a.tgz", "non-public download host ::1"],
    [
      "https://[::ffff:192.168.10.117]/a.tgz",
      "non-public download host ::ffff:c0a8:a75",
    ],
    [
      "https://[64:ff9b::192.168.10.117]/a.tgz",
      "non-public download host 64:ff9b::c0a8:a75",
    ],
    ["https://[fc00::1]/a.tgz", "non-public download host fc00::1"],
    ["https://[fe80::1]/a.tgz", "non-public download host fe80::1"],
    ["https://[ff02::1]/a.tgz", "non-public download host ff02::1"],
    ["https://localhost/a.tgz", "non-public download host localhost"],
    [
      "https://gitlab.internal/a.tgz",
      "non-public download host gitlab.internal",
    ],
    ["https://registry.lan/a.tgz", "non-public download host registry.lan"],
    ["https://intranet/a.tgz", "non-public download host intranet"],
    ["http://github.com/org/repo/a.tgz", "non-HTTPS download scheme http"],
    ["https://user:pass@github.com/org/repo/a.tgz", "credentials in URL"],
  ])("rejects %s", (url, expected) => {
    expect(nonPublicUrlReason(url)).toBe(expected);
  });

  it("allows loopback endpoints only when allowLoopback is set", () => {
    expect(
      nonPublicUrlReason("http://127.0.0.1:18352/v1", { allowLoopback: true }),
    ).toBeUndefined();
    expect(
      nonPublicUrlReason("http://localhost:18352/v1", { allowLoopback: true }),
    ).toBeUndefined();
    expect(
      nonPublicUrlReason("http://192.168.10.117:6001/v1", {
        allowLoopback: true,
      }),
    ).toBe("non-public download host 192.168.10.117");
  });
});

describe("checkKitArchive", () => {
  const validManifests = {
    "catalog.json": JSON.stringify({
      components: [
        { url: "https://huggingface.co/org/model/resolve/main/m.gguf" },
      ],
    }),
    "engines.json": JSON.stringify({
      builds: [
        {
          url: "https://github.com/ggml-org/llama.cpp/releases/download/b1/a.tgz",
        },
      ],
    }),
    "fixtures/stack-research-demo-plan.json": JSON.stringify({
      endpoint: { base_url: "http://127.0.0.1:18352/v1" },
      asset: {
        url: "https://github.com/ggml-org/llama.cpp/releases/download/b1/a.tgz",
      },
    }),
  };

  it("accepts a valid kit archive with public HTTPS manifests and loopback fixtures", async () => {
    const archive = buildKitArchive(validManifests);
    await expect(checkKitArchive(archive)).resolves.toBeUndefined();
  });

  it("rejects missing required manifests", async () => {
    const archive = buildKitArchive({
      "catalog.json": validManifests["catalog.json"],
    });
    await expect(checkKitArchive(archive)).rejects.toThrow(
      "missing localmodels manifest engines.json",
    );
  });

  it("rejects symlinked manifests and invalid JSON", async () => {
    const symlinkArchive = buildKitArchive({
      ...validManifests,
      "engines.json": { symlink: "catalog.json" },
    });
    await expect(checkKitArchive(symlinkArchive)).rejects.toThrow(
      "engines.json is not a regular manifest file",
    );

    const badJsonArchive = buildKitArchive({
      ...validManifests,
      "tools.json": "{not-json",
    });
    await expect(checkKitArchive(badJsonArchive)).rejects.toThrow(
      "tools.json is not valid JSON",
    );
  });

  it("checks any JSON manifest under modules/localmodels including nested and uppercase URLs", async () => {
    const archive = buildKitArchive(
      {
        ...validManifests,
        "download-mirrors.json": JSON.stringify({
          entries: [{ mirror: "HTTP://192.168.10.117:6001/file.gguf" }],
        }),
      },
      "modules/localmodels",
    );
    await expect(checkKitArchive(archive)).rejects.toThrow(
      "download-mirrors.json uses non-public download host 192.168.10.117",
    );
  });

  it("rejects LAN URLs even inside fixtures/", () => {
    const problems = checkPackagedJsonBytes(
      "fixtures/demo.json",
      Buffer.from(JSON.stringify({ url: "http://192.168.10.117:6001/a.gguf" })),
    );
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain("non-public download host 192.168.10.117");
  });

  it("preserves closing bracket on bare IPv6 URLs while trimming unbalanced trailing brackets", () => {
    expect(
      checkPackagedJsonBytes(
        "fixtures/demo.json",
        Buffer.from(JSON.stringify({ endpoint: "http://[::1]" })),
      ),
    ).toEqual([]);

    const badLoopback = checkPackagedJsonBytes(
      "engines.json",
      Buffer.from(JSON.stringify({ url: "http://[::1]" })),
    );
    expect(badLoopback).toHaveLength(1);
    expect(badLoopback[0]).toContain("non-public download host ::1");
    expect(badLoopback[0]).not.toContain("malformed URL");

    expect(
      checkPackagedJsonBytes(
        "engines.json",
        Buffer.from(
          JSON.stringify({ note: "see [https://github.com/org/repo/a.tgz]" }),
        ),
      ),
    ).toEqual([]);
  });

  it("rejects missing archives cleanly instead of crashing with an unhandled stream error", async () => {
    const missing = join(makeTempDir(), "does-not-exist.tgz");
    await expect(checkKitArchive(missing)).rejects.toThrow(/ENOENT/);
    const cliPath = resolve(
      dirname(fileURLToPath(import.meta.url)),
      "check-localmodels-kit-downloads.mjs",
    );
    const result = spawnSync(process.execPath, [cliPath, missing], {
      encoding: "utf8",
    });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(
      "desktop-release: invalid localmodels kit:",
    );
  });

  it("executes CLI validation when invoked through a symlinked directory path", () => {
    const badArchive = buildKitArchive({
      ...validManifests,
      "catalog.json": JSON.stringify({
        components: [{ url: "http://192.168.10.117:6001/model.gguf" }],
      }),
    });
    const symlinkRoot = makeTempDir();
    const linkedScriptsDir = join(symlinkRoot, "linked-ci");
    symlinkSync(dirname(fileURLToPath(import.meta.url)), linkedScriptsDir);
    const linkedCli = join(
      linkedScriptsDir,
      "check-localmodels-kit-downloads.mjs",
    );
    const result = spawnSync(process.execPath, [linkedCli, badArchive], {
      encoding: "utf8",
    });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(
      "catalog.json uses non-public download host 192.168.10.117",
    );
  });
});
