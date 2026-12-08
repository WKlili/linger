// Builds the Go Local Computer daemon that the app runs as its child, into
// dist/computer/<platform>-<arch>/ (Node's names). It reports the Computer
// release of apps/computer, which the Runner Gateway checks.
//
//   node scripts/build-daemon.mjs [--target darwin-arm64 ...] [--all]
//
// Without a target it builds for this machine.
import { spawn } from "node:child_process";
import {
  chmod,
  copyFile,
  mkdir,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { resolveBuildFlavor } from "./flavor.mjs";

const desktop = fileURLToPath(new URL("../", import.meta.url));
const localDaemon = path.join(desktop, "../computer/local-daemon");
const windowShareSource = path.join(
  desktop,
  "packaging/mac/linger-window-share.swift",
);
const windowSharePipSource = path.join(
  desktop,
  "packaging/mac/FloatingPIP.swift",
);
const WINDOW_SHARE_APP_NAME = "LingerWindowShare.app";
const DEFAULT_WINDOW_SHARE_BUNDLE_ID = "com.heylinger.window-share";
const DEFAULT_DISPLAY_NAME = "Linger";

// Node platform-arch -> Go GOOS/GOARCH.
export const DAEMON_TARGETS = {
  "darwin-arm64": {
    goos: "darwin",
    goarch: "arm64",
    swiftTarget: "arm64-apple-macos14.0",
  },
  "darwin-x64": {
    goos: "darwin",
    goarch: "amd64",
    swiftTarget: "x86_64-apple-macos14.0",
  },
  "linux-x64": { goos: "linux", goarch: "amd64" },
  "linux-arm64": { goos: "linux", goarch: "arm64" },
  "win32-x64": { goos: "windows", goarch: "amd64" },
};
// The targets CI compiles; packaging builds the one it ships.
const ALL_TARGETS = ["darwin-arm64", "darwin-x64", "linux-x64", "win32-x64"];

export const daemonFileName = (target) =>
  target.startsWith("win32-")
    ? "linger-computer-daemon.exe"
    : "linger-computer-daemon";

export function run(command, args, options = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { stdio: "inherit", ...options });
    child.once("error", reject);
    child.once("close", (code) =>
      code === 0
        ? resolve()
        : reject(new Error(`${command} ${args.join(" ")} failed (${code})`)),
    );
  });
}

export const buildDaemon = async (targets) => {
  const { version } = JSON.parse(
    await readFile(path.join(desktop, "../computer/package.json"), "utf8"),
  );
  await rm(path.join(desktop, "dist/computer"), {
    recursive: true,
    force: true,
  });
  await Promise.all(
    targets.map(async (target) => {
      const go = DAEMON_TARGETS[target];
      if (!go) throw new Error(`Unknown daemon target ${target}`);
      const output = path.join(
        desktop,
        "dist/computer",
        target,
        daemonFileName(target),
      );
      await run(
        "go",
        [
          "build",
          "-trimpath",
          "-ldflags",
          `-s -w -X github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/transport.ReleaseVersion=${version}`,
          "-o",
          output,
          "./cmd/linger-computer-daemon",
        ],
        {
          cwd: localDaemon,
          env: {
            ...process.env,
            CGO_ENABLED: "0",
            GOOS: go.goos,
            GOARCH: go.goarch,
          },
        },
      ).catch((error) => {
        if (error?.code === "ENOENT") throw error;
        throw new Error(`Go build of the daemon for ${target} failed`);
      });
      await stageWindowShareHelper(target, go, version);
    }),
  );
};

function windowShareInfoPlist(version, displayName, bundleId) {
  const safeVersion = String(version || "1.0.0").replace(/[<>&]/g, "");
  const safeName = String(displayName || DEFAULT_DISPLAY_NAME).replace(
    /[<>&]/g,
    "",
  );
  const safeBundleId = String(
    bundleId || DEFAULT_WINDOW_SHARE_BUNDLE_ID,
  ).replace(/[<>&]/g, "");
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleDevelopmentRegion</key>
  <string>en</string>
  <key>CFBundleDisplayName</key>
  <string>${safeName}</string>
  <key>CFBundleExecutable</key>
  <string>linger-window-share</string>
  <key>CFBundleIconFile</key>
  <string>linger</string>
  <key>CFBundleIdentifier</key>
  <string>${safeBundleId}</string>
  <key>CFBundleInfoDictionaryVersion</key>
  <string>6.0</string>
  <key>CFBundleName</key>
  <string>${safeName}</string>
  <key>CFBundlePackageType</key>
  <string>APPL</string>
  <key>CFBundleShortVersionString</key>
  <string>${safeVersion}</string>
  <key>CFBundleVersion</key>
  <string>${safeVersion}</string>
  <key>LSMinimumSystemVersion</key>
  <string>14.0</string>
  <key>LSUIElement</key>
  <true/>
</dict>
</plist>
`;
}

async function stageWindowShareHelper(target, go, version) {
  if (go.goos !== "darwin") return;
  const flavor = resolveBuildFlavor(desktop);
  const displayName = flavor.overrides?.displayName ?? DEFAULT_DISPLAY_NAME;
  const bundleId =
    flavor.overrides?.macos?.windowShareBundleId ??
    DEFAULT_WINDOW_SHARE_BUNDLE_ID;
  const windowShareIcon =
    flavor.id === "stable"
      ? path.join(desktop, "resources/linger.icns")
      : path.join(desktop, "resources/flavors", flavor.id, "linger.icns");
  const outputDir = path.join(desktop, "dist/computer", target);
  const bundleContents = path.join(
    outputDir,
    WINDOW_SHARE_APP_NAME,
    "Contents",
  );
  const macosDir = path.join(bundleContents, "MacOS");
  const resourcesDir = path.join(bundleContents, "Resources");
  const output = path.join(macosDir, "linger-window-share");
  const prebuilt = process.env.LINGER_MACOS_WINDOW_SHARE_BIN?.trim();
  if (prebuilt) {
    await mkdir(macosDir, { recursive: true });
    await mkdir(resourcesDir, { recursive: true });
    await copyFile(prebuilt, output);
    await chmod(output, 0o755);
  } else {
    if (process.platform !== "darwin" || !go.swiftTarget) return;
    await mkdir(macosDir, { recursive: true });
    await mkdir(resourcesDir, { recursive: true });
    await run("swiftc", [
      "-O",
      "-target",
      go.swiftTarget,
      windowShareSource,
      windowSharePipSource,
      "-o",
      output,
    ]);
    await chmod(output, 0o755);
  }
  await writeFile(
    path.join(bundleContents, "Info.plist"),
    windowShareInfoPlist(version, displayName, bundleId),
    "utf8",
  );
  await copyFile(windowShareIcon, path.join(resourcesDir, "linger.icns"));
}

export async function buildTeamhubLauncher(target, outputPath) {
  const go = DAEMON_TARGETS[target];
  if (!go) throw new Error(`Unknown daemon target ${target}`);
  const resolvedOutput = path.resolve(outputPath);
  await run(
    "go",
    [
      "build",
      "-trimpath",
      "-buildvcs=false",
      "-ldflags",
      "-s -w",
      "-o",
      resolvedOutput,
      "./cmd/linger-teamhub-launcher",
    ],
    {
      cwd: localDaemon,
      env: {
        ...process.env,
        CGO_ENABLED: "0",
        GOOS: go.goos,
        GOARCH: go.goarch,
      },
    },
  ).catch((error) => {
    if (error?.code === "ENOENT") throw error;
    throw new Error(`Go build of the teamhub launcher for ${target} failed`);
  });
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const targets = args.includes("--all")
    ? ALL_TARGETS
    : args.flatMap((arg, index) =>
        args[index - 1] === "--target" ? [arg] : [],
      );
  await buildDaemon(
    targets.length > 0 ? targets : [`${process.platform}-${process.arch}`],
  );
}
