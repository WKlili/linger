#!/usr/bin/env node
// Builds the archive of what Native search runs beside the services: the
// RustXNG binary and curated settings.toml for one target, with its AGPL-3.0
// license and provenance manifest (search-tools.json). Every input is pinned
// by sha256.
//
//   node scripts/prepare-native-search-tools.mjs --target T --output DIR
//
// Supports linux-x64 (via Docker rust:1.99.1-slim-bookworm or local cargo)
// and darwin-arm64 / win32-x64 (when compiled on the matching host or via
// cross-compilation toolchain).
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmod,
  cp,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

export const RUSTXNG = Object.freeze({
  version: "0.40.1",
  license: "AGPL-3.0-or-later",
  source: {
    url: "https://gitlab.com/sahenjp/rustxng-mirror/-/archive/v0.40.1/rustxng-mirror-v0.40.1.tar.gz",
    sha256: "b8220a2f718d4d1f52cbd986df4f5e390dee3b351017786646f67b506975c716",
    root: "rustxng-mirror-v0.40.1",
  },
  rustImage: "rust:1.99.1-slim-bookworm",
});

export const targets = ["darwin-arm64", "linux-x64", "win32-x64"];

export function assertTarget(target) {
  if (!targets.includes(target))
    throw new Error(`Unsupported target: ${target}`);
  return target;
}

export function verifySource(content, expected) {
  if (createHash("sha256").update(content).digest("hex") !== expected)
    throw new Error("Source checksum mismatch");
}

function run(command, args, options = {}) {
  const result = spawnSync(command, args, {
    encoding: "utf8",
    stdio: options.capture ? ["ignore", "pipe", "pipe"] : "inherit",
    cwd: options.cwd,
    env: options.env,
  });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    const detail = options.capture
      ? `\n${result.stderr || result.stdout || ""}`
      : "";
    throw new Error(
      `${command} ${args.join(" ")} exited with ${result.status}${detail}`,
    );
  }
  return result.stdout ?? "";
}

async function downloadSource(workDir) {
  const archive = path.join(workDir, "rustxng-src.tar.gz");
  run("curl", ["-fsSL", RUSTXNG.source.url, "-o", archive]);
  const bytes = await readFile(archive);
  verifySource(bytes, RUSTXNG.source.sha256);
  return archive;
}

async function buildRustXNG(target, workDir, binDir, licensesDir) {
  const archive = await downloadSource(workDir);
  const srcDir = path.join(workDir, "src");
  await mkdir(srcDir, { recursive: true });
  run("tar", ["-xzf", archive, "-C", srcDir, "--strip-components=1"]);

  const exe = target === "win32-x64" ? ".exe" : "";
  const hostTarget = `${process.platform}-${process.arch}`;

  if (target === "linux-x64" && process.platform === "linux") {
    const outDir = path.join(workDir, "docker-out");
    await mkdir(outDir, { recursive: true });
    run("docker", [
      "run",
      "--rm",
      "-e",
      "CARGO_TARGET_DIR=/tmp/cargo-target",
      "-v",
      `${srcDir}:/src:ro`,
      "-v",
      `${outDir}:/out`,
      "-w",
      "/src",
      RUSTXNG.rustImage,
      "sh",
      "-c",
      "cargo build --release --locked --bin rustxng && cp /tmp/cargo-target/release/rustxng /out/rustxng && chmod 0755 /out/rustxng",
    ]);
    await cp(path.join(outDir, "rustxng"), path.join(binDir, "rustxng"));
  } else if (target === "win32-x64" && process.platform === "linux") {
    const outDir = path.join(workDir, "docker-out");
    await mkdir(outDir, { recursive: true });
    run("docker", [
      "run",
      "--rm",
      "-e",
      "CARGO_TARGET_DIR=/tmp/cargo-target",
      "-e",
      "CARGO_TARGET_X86_64_PC_WINDOWS_GNU_LINKER=x86_64-w64-mingw32-gcc",
      "-e",
      "CC_x86_64_pc_windows_gnu=x86_64-w64-mingw32-gcc",
      "-e",
      "AR_x86_64_pc_windows_gnu=x86_64-w64-mingw32-ar",
      "-v",
      `${srcDir}:/src:ro`,
      "-v",
      `${outDir}:/out`,
      "-w",
      "/src",
      RUSTXNG.rustImage,
      "sh",
      "-c",
      [
        "apt-get update && apt-get install -y --no-install-recommends gcc-mingw-w64-x86-64",
        "rustup target add x86_64-pc-windows-gnu",
        "cargo build --release --locked --target x86_64-pc-windows-gnu --bin rustxng",
        "cp /tmp/cargo-target/x86_64-pc-windows-gnu/release/rustxng.exe /out/rustxng.exe",
        "chmod 0644 /out/rustxng.exe",
      ].join(" && "),
    ]);
    await cp(
      path.join(outDir, "rustxng.exe"),
      path.join(binDir, "rustxng.exe"),
    );
  } else if (target === hostTarget) {
    run("cargo", ["build", "--release", "--locked", "--bin", "rustxng"], {
      cwd: srcDir,
    });
    await cp(
      path.join(srcDir, "target", "release", `rustxng${exe}`),
      path.join(binDir, `rustxng${exe}`),
    );
  } else {
    throw new Error(
      `Building ${target} requires running on ${target} with cargo (or on Linux with Docker for linux-x64/win32-x64).`,
    );
  }

  if (target !== "win32-x64") {
    await chmod(path.join(binDir, `rustxng${exe}`), 0o755);
  }
  await cp(
    path.join(srcDir, "LICENSE"),
    path.join(licensesDir, "rustxng-LICENSE.txt"),
  );
  await cp(
    path.join(srcDir, "NOTICE"),
    path.join(licensesDir, "rustxng-NOTICE.txt"),
  );

  return {
    version: RUSTXNG.version,
    license: RUSTXNG.license,
    sourceUrl: RUSTXNG.source.url,
    sourceSha256: RUSTXNG.source.sha256,
  };
}

export async function prepareSearchTools({ target, outputDir }) {
  assertTarget(target);
  const repoRoot = path.resolve(
    path.dirname(fileURLToPath(import.meta.url)),
    "..",
  );
  const settingsSource = path.join(
    repoRoot,
    "deploy",
    "rustxng",
    "settings.toml",
  );
  const workDir = await mkdtemp(path.join(os.tmpdir(), "linger-search-tools-"));
  try {
    const stageDir = path.join(workDir, "stage");
    const binDir = path.join(stageDir, "bin");
    const licensesDir = path.join(stageDir, "licenses");
    await mkdir(binDir, { recursive: true });
    await mkdir(licensesDir, { recursive: true });

    const origin = await buildRustXNG(target, workDir, binDir, licensesDir);
    await cp(settingsSource, path.join(stageDir, "settings.toml"));

    await writeFile(
      path.join(stageDir, "search-tools.json"),
      JSON.stringify(
        {
          target,
          rustxng: origin,
        },
        null,
        2,
      ) + "\n",
    );

    const tempArchive = path.join(workDir, "search-tools.tar.gz");
    run("tar", ["-czf", tempArchive, "-C", stageDir, "."], {
      env: { ...process.env, COPYFILE_DISABLE: "1" },
    });
    const archiveBytes = await readFile(tempArchive);
    const sha256 = createHash("sha256").update(archiveBytes).digest("hex");
    const fileName = `search-tools-rustxng-${RUSTXNG.version}-${target}-${sha256}.tar.gz`;
    await mkdir(outputDir, { recursive: true });
    const destination = path.join(outputDir, fileName);
    await writeFile(destination, archiveBytes);

    const distributionEntry = {
      target,
      file: `native/${fileName}`,
      sha256,
      bytes: archiveBytes.length,
      rustxngVersion: RUSTXNG.version,
    };
    await writeFile(
      path.join(outputDir, `search-tools-${target}.json`),
      JSON.stringify(distributionEntry, null, 2) + "\n",
    );

    return {
      ...distributionEntry,
      path: destination,
    };
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }
}

function parseCliArgs(argv) {
  let target = `${process.platform}-${process.arch}`;
  let outputDir = path.join(os.homedir(), ".cache", "linger-desktop");
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--target" && argv[i + 1]) {
      target = argv[++i];
    } else if (argv[i] === "--output" && argv[i + 1]) {
      outputDir = path.resolve(argv[++i]);
    }
  }
  return { target, outputDir };
}

if (
  process.argv[1] &&
  pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url
) {
  const args = parseCliArgs(process.argv.slice(2));
  const manifest = await prepareSearchTools(args);
  console.log(JSON.stringify(manifest, null, 2));
}
