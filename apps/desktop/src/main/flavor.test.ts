import { generateKeyPairSync, sign } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { parseEnv } from "node:util";

import { build } from "esbuild";
import { describe, expect, it } from "vitest";

import {
  desktopFlavorDefines,
  localInstallationFlavorDefines,
  readFlavorsTable,
  readStableUpdatePublicKey,
  resolveBuildFlavor,
  resolveBuildUpdatePublicKey,
} from "../../scripts/flavor.mjs";
import {
  DESKTOP_FLAVOR,
  STABLE_FLAVOR,
  defaultComputerDisplayName,
  localizeTitlebarBrand,
  resolveDesktopFlavorConfig,
} from "./flavor.js";
import { ensureLinuxDesktopEntry } from "./linux-desktop-entry.js";
import { markStartMenuShortcut } from "./start-menu-shortcut.js";
import { tempDirectory } from "./test-support.js";
import { decodePng, encodePng, renderTrayIcon } from "./tray-icon.js";

const DESKTOP_DIR = path.resolve(import.meta.dirname, "../..");
const LOCAL_INSTALLATION_HOME = path.resolve(
  DESKTOP_DIR,
  "../../packages/local-installation/src/home.ts",
);
const LOCAL_INSTALLATION_NATIVE_SOURCE = path.resolve(
  DESKTOP_DIR,
  "../../packages/local-installation/src/native-source.ts",
);

describe("desktop build flavors", () => {
  it("defaults to stable identity with unchanged values", () => {
    expect(DESKTOP_FLAVOR).toEqual(STABLE_FLAVOR);
    expect(resolveBuildFlavor(DESKTOP_DIR, undefined)).toEqual({
      id: "stable",
      overrides: null,
    });
    expect(resolveBuildFlavor(DESKTOP_DIR, "")).toEqual({
      id: "stable",
      overrides: null,
    });
    expect(resolveBuildFlavor(DESKTOP_DIR, "  stable  ")).toEqual({
      id: "stable",
      overrides: null,
    });
    expect(STABLE_FLAVOR).toMatchObject({
      id: "stable",
      displayName: "Linger",
      userDataDirName: "Linger",
      defaultHomeDirName: ".simplexai",
      defaultWorkspaceDirName: "Linger",
      preferredWebPort: 3000,
      allowLegacyMigration: true,
      updateStagedPrefix: ".Linger-update-",
      updateOldPrefix: ".Linger-old-",
    });
    expect(STABLE_FLAVOR.mobileLanAddress).toBeUndefined();
    expect(STABLE_FLAVOR.sessionCookieName).toBeUndefined();
  });

  it("loads canary overrides from flavors.json and resolves every isolated identity field", () => {
    const table = readFlavorsTable(DESKTOP_DIR);
    expect(Object.keys(table)).toEqual(["canary"]);

    const resolved = resolveBuildFlavor(DESKTOP_DIR, "canary");
    expect(resolved.id).toBe("canary");
    const flavor = resolveDesktopFlavorConfig(resolved.id, resolved.overrides);
    expect(flavor).toEqual({
      id: "canary",
      displayName: "Linger Canary",
      userDataDirName: "Linger Canary",
      defaultHomeDirName: ".linger-canary",
      defaultWorkspaceDirName: "Linger Canary",
      preferredWebPort: 3100,
      mobileLanAddress: "0.0.0.0:7797",
      sessionCookieName: "teamhub_session_canary",
      allowLegacyMigration: false,
      updateStagedPrefix: ".Linger-canary-update-",
      updateOldPrefix: ".Linger-canary-old-",
      macos: {
        appName: "Linger Canary.app",
        bundleId: "com.simplexai.linger.desktop.canary",
        windowShareBundleId: "com.heylinger.window-share.canary",
      },
      windows: {
        installDirName: "Linger Canary",
        uninstallRegistryKey:
          "Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\Linger Canary",
        shortcutName: "Linger Canary.lnk",
        appUserModelId: "com.simplexai.linger.desktop.canary",
      },
      linux: {
        desktopAppId: "linger-canary",
        archivePrefix: "Linger-Canary",
      },
      release: {
        feedUrl: "https://canary.heylinger.com",
        downloadPageUrl: "https://canary.heylinger.com/",
        artifactPrefix: "Linger-Canary",
        enableBundleUpdater: false,
      },
    });
    // Stable prefixes and canary prefixes must never prefix-match each other so
    // cleanup cannot delete a sibling flavor's update directories.
    expect(
      flavor.updateStagedPrefix
        .toLowerCase()
        .startsWith(STABLE_FLAVOR.updateStagedPrefix.toLowerCase()),
    ).toBe(false);
    expect(
      STABLE_FLAVOR.updateStagedPrefix
        .toLowerCase()
        .startsWith(flavor.updateStagedPrefix.toLowerCase()),
    ).toBe(false);
    expect(
      flavor.updateOldPrefix
        .toLowerCase()
        .startsWith(STABLE_FLAVOR.updateOldPrefix.toLowerCase()),
    ).toBe(false);
    expect(
      STABLE_FLAVOR.updateOldPrefix
        .toLowerCase()
        .startsWith(flavor.updateOldPrefix.toLowerCase()),
    ).toBe(false);
    expect(defaultComputerDisplayName("Studio-Mac", STABLE_FLAVOR)).toBe(
      "Studio-Mac",
    );
    expect(defaultComputerDisplayName("Studio-Mac", flavor)).toBe(
      "Studio-Mac (Canary)",
    );
    expect(defaultComputerDisplayName("   ", flavor)).toBe("Linger Canary");
  });

  it("fails closed on an unknown LINGER_FLAVOR", () => {
    expect(() => resolveBuildFlavor(DESKTOP_DIR, "nightly")).toThrow(
      /Unknown LINGER_FLAVOR "nightly"/,
    );
  });

  it.each([
    [
      "stable",
      {
        homeDir: ".simplexai",
        port: 3000,
        mobileLan: undefined,
        cookie: undefined,
        legacy: true,
      },
    ],
    [
      "canary",
      {
        homeDir: ".linger-canary",
        port: 3100,
        mobileLan: "0.0.0.0:7797",
        cookie: "teamhub_session_canary",
        legacy: false,
      },
    ],
  ])(
    "bakes %s defines cleanly into desktop flavor.ts and local-installation home.ts",
    async (flavorName, expected) => {
      const built = resolveBuildFlavor(DESKTOP_DIR, flavorName);
      const outDir = tempDirectory();
      const desktopOut = path.join(outDir, `flavor-${flavorName}.mjs`);
      const homeOut = path.join(outDir, `home-${flavorName}.mjs`);

      await build({
        entryPoints: [path.join(import.meta.dirname, "flavor.ts")],
        outfile: desktopOut,
        bundle: true,
        platform: "node",
        format: "esm",
        logLevel: "silent",
        define: desktopFlavorDefines(built),
      });
      await build({
        entryPoints: [LOCAL_INSTALLATION_HOME],
        outfile: homeOut,
        bundle: true,
        platform: "node",
        format: "esm",
        logLevel: "silent",
        define: localInstallationFlavorDefines(built),
      });

      const bundledFlavor = (await import(
        pathToFileURL(desktopOut).href
      )) as typeof import("./flavor.js");
      expect(bundledFlavor.DESKTOP_FLAVOR.id).toBe(flavorName);
      expect(bundledFlavor.DESKTOP_FLAVOR.defaultHomeDirName).toBe(
        expected.homeDir,
      );
      expect(bundledFlavor.DESKTOP_FLAVOR.preferredWebPort).toBe(expected.port);
      expect(bundledFlavor.DESKTOP_FLAVOR.allowLegacyMigration).toBe(
        expected.legacy,
      );

      const bundledHome = (await import(
        pathToFileURL(homeOut).href
      )) as typeof import("@linger/local-installation/home");
      expect(bundledHome.defaultHomeDirName()).toBe(expected.homeDir);
      expect(bundledHome.lingerHome({}, "/fake-user")).toBe(
        path.resolve("/fake-user", expected.homeDir),
      );
      expect(bundledHome.defaultPreferredWebPort()).toBe(expected.port);
      expect(bundledHome.defaultTeamHubMobileLanAddress()).toBe(
        expected.mobileLan,
      );
      expect(bundledHome.defaultTeamHubSessionCookieName()).toBe(
        expected.cookie,
      );
      expect(bundledHome.legacyMigrationEnabled()).toBe(expected.legacy);
    },
    30_000,
  );

  it("injects Canary TeamHub cookie and LAN address into native.env while letting supplied .env and process.env override flavor defaults", async () => {
    const built = resolveBuildFlavor(DESKTOP_DIR, "canary");
    const outDir = tempDirectory();
    const nativeOut = path.join(outDir, "native-source-canary.mjs");
    await build({
      entryPoints: [LOCAL_INSTALLATION_NATIVE_SOURCE],
      outfile: nativeOut,
      bundle: true,
      platform: "node",
      format: "esm",
      external: ["node:*"],
      logLevel: "silent",
      define: localInstallationFlavorDefines(built),
    });
    const bundledNative = (await import(
      pathToFileURL(nativeOut).href
    )) as typeof import("@linger/local-installation/native-source");

    const home = path.join(outDir, "canary-home");
    const repo = path.join(outDir, "repo");
    mkdirSync(path.join(repo, "scripts"), { recursive: true });
    writeFileSync(
      path.join(repo, "package.json"),
      JSON.stringify({ name: "linger" }),
    );
    writeFileSync(path.join(repo, "scripts/source-native.mjs"), "export {};\n");

    const first = await bundledNative.prepareNativeConfiguration(repo, {
      home,
      name: "desktop",
    });
    const nativeEnvFile = path.join(first.instance.root, "native.env");
    const initialEnv = parseEnv(readFileSync(nativeEnvFile, "utf8"));
    expect(initialEnv.TEAMHUB_MOBILE_LAN_ADDRESS).toBe("0.0.0.0:7797");
    expect(initialEnv.TEAMHUB_SESSION_COOKIE_NAME).toBe(
      "teamhub_session_canary",
    );

    writeFileSync(path.join(repo, ".env"), "TEAMHUB_MOBILE_LAN_ADDRESS=off\n", {
      mode: 0o600,
    });
    const second = await bundledNative.prepareNativeConfiguration(repo, {
      home,
      name: "desktop",
    });
    expect(second.env.TEAMHUB_MOBILE_LAN_ADDRESS).toBe("off");
    const afterSuppliedEnv = parseEnv(readFileSync(nativeEnvFile, "utf8"));
    expect(afterSuppliedEnv.TEAMHUB_MOBILE_LAN_ADDRESS).toBe("off");
    expect(afterSuppliedEnv.TEAMHUB_SESSION_COOKIE_NAME).toBe(
      "teamhub_session_canary",
    );
  }, 30_000);

  it("enforces distinct Ed25519 update public keys for non-stable flavors and bakes canary update feed", async () => {
    const stableKey = readStableUpdatePublicKey(DESKTOP_DIR);
    const stableFlavor = resolveBuildFlavor(DESKTOP_DIR, "stable");
    const canaryFlavor = resolveBuildFlavor(DESKTOP_DIR, "canary");
    const canaryPair = generateKeyPairSync("ed25519");
    const canaryPublicPem = canaryPair.publicKey
      .export({ type: "spki", format: "pem" })
      .toString();

    expect(
      resolveBuildUpdatePublicKey(DESKTOP_DIR, stableFlavor, {
        DESKTOP_UPDATE_PUBLIC_KEY_PEM: canaryPublicPem,
      }),
    ).toBeNull();
    expect(
      resolveBuildUpdatePublicKey(DESKTOP_DIR, canaryFlavor, {}),
    ).toBeNull();
    expect(() =>
      resolveBuildUpdatePublicKey(DESKTOP_DIR, canaryFlavor, {
        DESKTOP_REQUIRE_UPDATE_PUBLIC_KEY: "true",
      }),
    ).toThrow(/DESKTOP_UPDATE_PUBLIC_KEY_PEM is required/);
    expect(() =>
      resolveBuildUpdatePublicKey(DESKTOP_DIR, canaryFlavor, {
        DESKTOP_UPDATE_PUBLIC_KEY_PEM: stableKey,
      }),
    ).toThrow(/cannot reuse the stable release update public key/);
    expect(() =>
      resolveBuildUpdatePublicKey(DESKTOP_DIR, canaryFlavor, {
        DESKTOP_UPDATE_PUBLIC_KEY_PEM: "not-a-key",
      }),
    ).toThrow(/not a valid PEM public key/);

    const resolvedKey = resolveBuildUpdatePublicKey(DESKTOP_DIR, canaryFlavor, {
      DESKTOP_UPDATE_PUBLIC_KEY_PEM: canaryPublicPem,
    });
    expect(resolvedKey).toBe(canaryPublicPem.trim());

    const outDir = tempDirectory();
    const manifestOut = path.join(outDir, "update-manifest-canary.mjs");
    await build({
      entryPoints: [path.join(import.meta.dirname, "update-manifest.ts")],
      outfile: manifestOut,
      bundle: true,
      platform: "node",
      format: "esm",
      logLevel: "silent",
      define: {
        ...desktopFlavorDefines(canaryFlavor),
        __DESKTOP_UPDATE_PUBLIC_KEY__: JSON.stringify(resolvedKey),
      },
    });
    const canaryManifestMod = (await import(
      pathToFileURL(manifestOut).href
    )) as typeof import("./update-manifest.js");
    expect(canaryManifestMod.DEFAULT_FEED_URL).toBe(
      "https://canary.heylinger.com",
    );
    expect(canaryManifestMod.UPDATE_PUBLIC_KEY).toBe(canaryPublicPem.trim());
    expect(
      canaryManifestMod.releasePageUrl(
        canaryManifestMod.DEFAULT_FEED_URL,
        "0.2.4-canary.1",
      ),
    ).toBe("https://canary.heylinger.com/");
    expect(
      canaryManifestMod.releasePageUrl(
        "https://canary.heylinger.com/",
        "0.2.4-canary.1",
      ),
    ).toBe("https://canary.heylinger.com/");
    expect(
      canaryManifestMod
        .changelogFeedUrls(canaryManifestMod.DEFAULT_FEED_URL, "stable")[1]
        ?.toString(),
    ).toBe("https://canary.heylinger.com/changelog.json");

    const bytes = Buffer.from(
      JSON.stringify({
        schema: 2,
        version: "0.2.4-canary.1",
        packages: {
          "darwin-arm64": {
            file: "Linger-Canary-0.2.4-canary.1-macos-arm64.app.tar.gz",
            sha256: "a".repeat(64),
            size: 123,
          },
        },
      }),
    );
    const goodSig = sign(null, bytes, canaryPair.privateKey).toString("base64");
    expect(canaryManifestMod.verifyManifest(bytes, goodSig).version).toBe(
      "0.2.4-canary.1",
    );
    const otherSig = sign(
      null,
      bytes,
      generateKeyPairSync("ed25519").privateKey,
    ).toString("base64");
    expect(() => canaryManifestMod.verifyManifest(bytes, otherSig)).toThrow(
      canaryManifestMod.ManifestError,
    );
  }, 30_000);

  it("applies flavor identity across Linux desktop entry, Windows Start Menu shortcut, tray icon accent, and titlebar brand", () => {
    const dir = tempDirectory();
    const xdg = path.posix.join(dir, "xdg");
    expect(
      ensureLinuxDesktopEntry({
        home: dir,
        execPath: "/opt/Linger-Canary/linger",
        resourcesPath: "/opt/Linger-Canary/resources",
        env: { XDG_DATA_HOME: xdg },
        appId: "linger-canary",
        displayName: "Linger Canary",
        exists: () => true,
      }),
    ).toBe(true);
    const desktopEntry = readFileSync(
      path.posix.join(xdg, "applications", "linger-canary.desktop"),
      "utf8",
    );
    expect(desktopEntry).toContain("Name=Linger Canary\n");
    expect(desktopEntry).toContain("StartupWMClass=linger-canary\n");

    let updatedShortcut = "";
    expect(
      markStartMenuShortcut({
        appData: "C:\\Users\\Alice\\AppData\\Roaming",
        execPath:
          "C:\\Users\\Alice\\AppData\\Local\\Programs\\Linger Canary\\Linger.exe",
        appUserModelId: "com.simplexai.linger.desktop.canary",
        shortcutName: "Linger Canary.lnk",
        env: {},
        exists: (file) => file.endsWith("\\Linger Canary.lnk"),
        realpath: (file) => file,
        readShortcutLink: () => ({
          target:
            "C:\\Users\\Alice\\AppData\\Local\\Programs\\Linger Canary\\Linger.exe",
        }),
        writeShortcutLink: (shortcutPath) => {
          updatedShortcut = shortcutPath;
          return true;
        },
      }),
    ).toBe(true);
    expect(updatedShortcut).toContain("\\Linger Canary.lnk");

    const blank16 = encodePng(16, Buffer.alloc(16 * 16 * 4));
    const artwork = { mark: blank16, tile: blank16 };
    for (const template of [true, false]) {
      const stableRgba = decodePng(
        renderTrayIcon({ tone: "online", size: 16, template, artwork }),
        16,
      );
      const canaryRgba = decodePng(
        renderTrayIcon({
          tone: "online",
          size: 16,
          template,
          artwork,
          flavorAccent: "canary",
        }),
        16,
      );
      const topRightIdx = (3 * 16 + 13) * 4;
      expect(stableRgba[topRightIdx + 3]).toBe(0);
      expect(canaryRgba[topRightIdx]).toBeGreaterThan(200);
      expect(canaryRgba[topRightIdx + 3]).toBeGreaterThan(200);
    }

    expect(
      localizeTitlebarBrand(
        "<span><strong>Linger</strong></span>",
        "Linger Canary",
      ),
    ).toBe("<span><strong>Linger Canary</strong></span>");
    expect(localizeTitlebarBrand("<strong>Linger</strong>", "A&B<C>")).toBe(
      "<strong>A&amp;B&lt;C&gt;</strong>",
    );
  });

  it("propagates validated DESKTOP_UPDATE_FEED_URL into non-stable builds while ignoring runtime LINGER_UPDATE_FEED_URL", () => {
    // Runtime loopback test feeds via LINGER_UPDATE_FEED_URL must not break
    // stable or canary compilation (for example `pnpm --filter @linger/desktop start`).
    expect(
      resolveBuildFlavor(DESKTOP_DIR, "stable", {
        LINGER_UPDATE_FEED_URL: "http://127.0.0.1:8787",
      }).id,
    ).toBe("stable");
    expect(
      resolveBuildFlavor(DESKTOP_DIR, "canary", {
        LINGER_UPDATE_FEED_URL: "http://127.0.0.1:8787",
      }).id,
    ).toBe("canary");

    const customFeed = "https://CANARY-STAGING.heylinger.com:443/";
    const canary = resolveBuildFlavor(DESKTOP_DIR, "canary", {
      DESKTOP_UPDATE_FEED_URL: customFeed,
    });
    const runtime = resolveDesktopFlavorConfig(
      canary.id,
      canary.overrides as Parameters<typeof resolveDesktopFlavorConfig>[1],
    );
    expect(runtime.release.feedUrl).toBe(
      "https://canary-staging.heylinger.com",
    );
    expect(runtime.release.downloadPageUrl).toBe(
      "https://canary-staging.heylinger.com/",
    );

    expect(() =>
      resolveBuildFlavor(DESKTOP_DIR, "stable", {
        DESKTOP_UPDATE_FEED_URL: customFeed,
      }),
    ).toThrow(/only supported for non-stable/);
    expect(() =>
      resolveBuildFlavor(DESKTOP_DIR, "canary", {
        DESKTOP_UPDATE_FEED_URL: "http://insecure.example.com",
      }),
    ).toThrow(/https:\/\//);
    expect(() =>
      resolveBuildFlavor(DESKTOP_DIR, "canary", {
        DESKTOP_UPDATE_FEED_URL: "https://canary.example.com/?foo=1",
      }),
    ).toThrow(/query parameters/);
  });
});
