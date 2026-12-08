import { existsSync, readFileSync, renameSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import {
  BrowserWindow,
  Notification,
  app,
  desktopCapturer,
  dialog,
  net,
  powerMonitor,
  powerSaveBlocker,
  session,
  shell,
  systemPreferences,
} from "electron";

import { lingerHome } from "@linger/local-installation/home";
import { isValidSemver } from "@linger/local-installation/localmodels-active";

import { matchLanguage, translator } from "../i18n/language.js";
import { syncAboutPanelVersion } from "./about-panel.js";
import { AppLifecycle, quitRequested } from "./app-window.js";
import { ArtifactFiles } from "./artifact-files.js";
import { ArtifactFolders } from "./artifact-folders.js";
import { BundleStoreModule } from "./bundle-store.js";
import { BundleUpdaterModule } from "./bundle-updater.js";
import { BundledPiPrewarmer } from "./bundled-pi-prewarm.js";
import { ChangelogClient } from "./changelog.js";
import { CredentialStore } from "./computer-credential.js";
import {
  ComputerDaemonModule,
  RUNTIME_PATHS,
  protectWithDaemon,
  spawnDaemon,
} from "./computer-daemon.js";
import {
  configuredUpdateFeedUrl,
  openConfig,
  type UnreadableConfig,
} from "./config.js";
import { DesktopIpcModule } from "./desktop-ipc.js";
import { readDevLocalmodelsOverride } from "./dev-localmodels.js";
import { dialogMessages } from "./dialogs.messages.js";
import { DiagnosticsModule } from "./diagnostics.js";
import { DriverUpdater } from "./driver-updater.js";
import {
  detectWindowsNvidiaGpuName,
  runWindowsDriverInstaller,
  verifyWindowsAuthenticode,
} from "./windows-driver-platform.js";
import { EmbeddedComputerUse } from "./embedded-computer-use.js";
import { EnrollmentModule } from "./enrollment.js";
import {
  DESKTOP_FLAVOR,
  defaultComputerDisplayName,
  forbiddenFlavorHomeDirNames,
} from "./flavor.js";
import { HealthWatchdogModule } from "./health-watchdog.js";
import { IMessageModule } from "./imessage.js";
import { IMessageChannel } from "./imessage-channel.js";
import { IMessageStateStore } from "./imessage-state.js";
import { IMessageTeamHubClient } from "./imessage-teamhub.js";
import { IMsgRpc } from "./imsg-rpc.js";
import { IMessagePermissions } from "./imessage-permissions.js";
import { IMsgRuntime } from "./imsg-runtime.js";
import { LanguageModule } from "./language.js";
import { offlineMessages } from "../shell/offline.messages.js";
import {
  buildV2HealthProbes,
  resolveColdStartDaemonLaunch,
  resolveToolsNodePath,
} from "./v2-runtime-helpers.js";
import { createV2DatabaseBackupHooks } from "./v2-db-backup.js";
import { createFailedServiceLogReader } from "./v2-service-logs.js";
import { LocalModelsStorage } from "./local-models-storage.js";
import {
  LocalServerModule,
  checkLocationFlavorOwnership,
  signInWithLocalIdentity,
  signInWithPassword,
  writeFlavorMarker,
  type SourceArchive,
  type SourceDependencies,
} from "./local-server.js";
import { defaultBridgeStateDirectory } from "./legacy-bridge.js";
import {
  migrateLegacyComputer,
  retireLegacyBridge,
} from "./legacy-migration.js";
import {
  ensureLinuxDesktopEntry,
  LINUX_DESKTOP_ENTRY_NAME,
} from "./linux-desktop-entry.js";
import { fileLogger, type Logger } from "./log.js";
import { macRelaunchEnv, scheduleMacAppRelaunch } from "./macos-relaunch.js";
import { MacPermissions } from "./mac-permissions.js";
import { EventBus, ModuleHost, type Module } from "./modules.js";
import { parseServerUrl } from "./navigation.js";
import { retainNotification } from "./notification-lifecycle.js";
import { openWithXdg } from "./open-url.js";
import { PowerGuardModule, type PowerApi } from "./power-guard.js";
import { ReleaseOrchestratorModule } from "./release-orchestrator.js";
import { SetupWindowModule } from "./setup-window.js";
import { loginShellEnvironment, withLoginShell } from "./shell-env.js";
import { markStartMenuShortcut } from "./start-menu-shortcut.js";
import { StatusModule } from "./status.js";
import {
  screenCaptureRegistrationOptions,
  SystemPermissions,
} from "./system-permissions.js";
import { createProxiedFetch } from "./system-proxy.js";
import { TrayModule } from "./tray.js";
import { updateNotice } from "./tray-menu.js";
import { compareVersions } from "./update-manifest.js";
import { UpdaterModule, updateInstallFor } from "./updater.js";
import { WindowManagerModule, registerAppScheme } from "./window-manager.js";
import { WorkspaceGrantsModule } from "./workspace-grants.js";
import { leaveInstallDir } from "./working-directory.js";

declare const __DESKTOP_VERSION__: string;
declare const __SOURCE_ARCHIVE__: SourceArchive | null;
declare const __SOURCE_DEPENDENCIES__: SourceDependencies | null;
declare const __BUNDLED_CHANGELOG__: unknown;
const VERSION = __DESKTOP_VERSION__;
const here = path.dirname(fileURLToPath(import.meta.url));

let userDataMove: UserDataMove | undefined;
// Development overrides; installed builds use the platform defaults.
if (process.env.LINGER_DESKTOP_USER_DATA)
  app.setPath("userData", path.resolve(process.env.LINGER_DESKTOP_USER_DATA));
// The installed app's data folder holds the Computer's credential, identity
// and enrollment. Installs from before the rename move theirs here once on
// stable builds; non-stable flavors never touch legacy Simplex data.
else if (app.isPackaged) {
  const userData = path.join(
    app.getPath("appData"),
    DESKTOP_FLAVOR.userDataDirName,
  );
  if (DESKTOP_FLAVOR.allowLegacyMigration) {
    try {
      userDataMove = moveLegacyUserData(
        path.join(app.getPath("appData"), "Simplex"),
        userData,
      );
    } catch (error) {
      dialog.showErrorBox(
        `${DESKTOP_FLAVOR.displayName} could not start`,
        `Could not move the app data folder to ${userData}: ${error instanceof Error ? error.message : String(error)}`,
      );
      app.exit(1);
    }
  }
  app.setPath("userData", userData);
}

// Windows shows notifications only for an app id that a Start menu shortcut
// carries. The installer makes the shortcut; the app writes the id into it.
const APP_USER_MODEL_ID = DESKTOP_FLAVOR.windows.appUserModelId;
if (process.platform === "win32") app.setAppUserModelId(APP_USER_MODEL_ID);
if (process.platform === "linux") app.setDesktopName(LINUX_DESKTOP_ENTRY_NAME);

// `--quit` asks a running Linger to perform an explicit quit (or skip local
// service teardown when paired with `--keep-services` by setup/uninstaller),
// and starts nothing when none runs.
if (!app.requestSingleInstanceLock() || quitRequested(process.argv)) {
  app.quit();
} else {
  const lifecycle = new AppLifecycle({ quit: () => app.quit() });
  app.on("second-instance", (_event, argv) => {
    lifecycle.handleSecondInstance(argv);
  });
  app.on("activate", () => {
    lifecycle.handleActivate();
  });
  registerAppScheme();
  void app.whenReady().then(() => main(lifecycle));
}

async function main(lifecycle: AppLifecycle): Promise<void> {
  if (lifecycle.shouldAbortStart()) return;
  if (process.platform === "darwin" && process.env.LINGER_NO_FOCUS === "1") {
    app.dock?.hide();
  }
  const readyAt = Math.round(process.uptime() * 1000);
  const userData = app.getPath("userData");
  const log = fileLogger(path.join(userData, "logs"), {
    stderr: !app.isPackaged,
  });
  // Before any module spawns a child that would inherit installDir as cwd;
  // Chromium's helpers already started there but exit with this process.
  const chdirError = leaveInstallDir({
    platform: process.platform,
    directory: userData,
  });
  if (chdirError)
    log.warn("app.chdir_failed", {
      directory: userData,
      error: String(chdirError),
    });
  if (userDataMove?.outcome === "kept")
    log.warn("desktop.legacy_user_data_kept", {
      legacy: userDataMove.legacy,
      user_data: userDataMove.userData,
    });
  else if (userDataMove)
    log.info("desktop.legacy_user_data_moved", {
      legacy: userDataMove.legacy,
      user_data: userDataMove.userData,
      ...(userDataMove.setAside ? { set_aside: userDataMove.setAside } : {}),
    });
  if (process.platform === "win32" && app.isPackaged)
    markStartMenuShortcut({
      appData: app.getPath("appData"),
      execPath: process.execPath,
      appUserModelId: APP_USER_MODEL_ID,
      shortcutName: DESKTOP_FLAVOR.windows.shortcutName,
      env: process.env,
      readShortcutLink: (shortcut) => shell.readShortcutLink(shortcut),
      writeShortcutLink: (shortcut, operation, options) =>
        shell.writeShortcutLink(shortcut, operation, options),
      onWriteError: (error) =>
        log.warn("desktop.start_menu_shortcut_failed", {
          error: error instanceof Error ? error.message : String(error),
        }),
    });
  if (
    process.platform === "linux" &&
    app.isPackaged &&
    ensureLinuxDesktopEntry({
      home: app.getPath("home"),
      execPath: process.execPath,
      resourcesPath: process.resourcesPath,
      env: process.env,
      onWriteError: (error) =>
        log.warn("desktop.linux_desktop_entry_failed", {
          error: error instanceof Error ? error.message : String(error),
        }),
    })
  ) {
    log.info("desktop.linux_desktop_entry_updated", {
      exec_path: process.execPath,
    });
  }
  const background = process.argv.includes("--background");
  const envServer = parseServerUrl(process.env.LINGER_SERVER_URL ?? "");
  // A config.json that exists but cannot be read stops the start here,
  // before any module could take this computer for a new one.
  const config = await openConfig(
    path.join(userData, "config.json"),
    envServer ? { serverUrl: envServer } : {},
    log,
    askAboutUnreadableConfig,
  );
  if (!config) {
    app.exit(0);
    return;
  }
  config.ensureInstallId();
  const defaultDisplayName = defaultComputerDisplayName(os.hostname());
  const daemonDirectory = path.join(userData, "computer");
  const credentials = new CredentialStore(
    path.join(daemonDirectory, "credential.json"),
  );
  // Earlier versions ran agents through the bridge and runtime-host.
  if (DESKTOP_FLAVOR.allowLegacyMigration) {
    await retireLegacyBridge(defaultBridgeStateDirectory(), VERSION, log);
    migrateLegacyComputer(
      {
        bridgeStateDirectory: defaultBridgeStateDirectory(),
        runtimeDirectory: path.join(userData, "runtime"),
        daemonStateDirectory: path.join(daemonDirectory, "state"),
      },
      config,
      credentials,
      log,
    );
  }

  // The default LINGER_HOME of the installer.
  const home = lingerHome();
  const forbiddenHomes = forbiddenFlavorHomeDirNames(DESKTOP_FLAVOR).map(
    (dir) => path.resolve(app.getPath("home"), dir),
  );
  const homeOwnershipError = await checkLocationFlavorOwnership(home, {
    flavorId: DESKTOP_FLAVOR.id,
    displayName: DESKTOP_FLAVOR.displayName,
    forbiddenHomes,
    knownOwnHome: path.resolve(
      app.getPath("home"),
      DESKTOP_FLAVOR.defaultHomeDirName,
    ),
  });
  if (homeOwnershipError) {
    const failure = `${home}: ${homeOwnershipError}`;
    log.error("desktop.start_failed", { error: failure });
    dialog.showErrorBox(
      `${DESKTOP_FLAVOR.displayName} could not start`,
      failure,
    );
    app.exit(1);
    return;
  }
  let devLocalmodels: ReturnType<typeof readDevLocalmodelsOverride>;
  try {
    await writeFlavorMarker(home, DESKTOP_FLAVOR.id);
    devLocalmodels = readDevLocalmodelsOverride(process.env, home);
  } catch (error) {
    log.error("desktop.start_failed", { error: String(error) });
    dialog.showErrorBox(
      `${DESKTOP_FLAVOR.displayName} could not start`,
      error instanceof Error ? error.message : String(error),
    );
    app.exit(1);
    return;
  }
  if (devLocalmodels)
    log.info("desktop.dev_localmodels_enabled", {
      python: devLocalmodels.python,
      module_dir: devLocalmodels.moduleDirectory,
      home,
    });
  // The cookie header of the window's session for a server.
  const webSessionCookie = async (
    serverUrl: string,
  ): Promise<string | undefined> => {
    const cookies = await session.defaultSession.cookies.get({
      url: serverUrl,
    });
    return cookies.length > 0
      ? cookies.map((c) => `${c.name}=${c.value}`).join("; ")
      : undefined;
  };
  const loginShell = resolveLoginShell(log);
  const outboundFetch = createProxiedFetch({
    env: process.env,
    loginShellEnv: loginShell,
    defaultFetch: (input, init) => net.fetch(input, init),
    createProxySession: () =>
      session.fromPartition("linger-outbound-proxy", { cache: false }),
    onResolved: ({ source, ms }) =>
      log.info("desktop.outbound_proxy", { source, ms }),
    onError: (error) =>
      log.warn("desktop.outbound_proxy_failed", { error: String(error) }),
  });
  const shellDaemonPath = daemonExecutable();
  const nodeBinaryName = process.platform === "win32" ? "node.exe" : "node";
  const bundleStoreRef: { current?: BundleStoreModule } = {};
  const bundleUpdaterRef: { current?: BundleUpdaterModule } = {};
  const releaseOrchestratorRef: { current?: ReleaseOrchestratorModule } = {};
  const shellVersion =
    (!app.isPackaged && process.env.LINGER_SHELL_VERSION) || VERSION;
  const activeDaemonExecutable = async (): Promise<string> => {
    if (process.env.LINGER_COMPUTER_DAEMON) {
      return path.resolve(process.env.LINGER_COMPUTER_DAEMON);
    }
    const bundled = await bundleStoreRef.current?.currentDaemonExecutable();
    return bundled ?? shellDaemonPath;
  };
  const activeAppVersion = async (): Promise<string> => {
    const release = await bundleStoreRef.current
      ?.currentRelease()
      .catch(() => undefined);
    return release?.appVersion ?? shellVersion;
  };
  const localServer = new LocalServerModule({
    home,
    allowLegacyMigration: DESKTOP_FLAVOR.allowLegacyMigration,
    flavorId: DESKTOP_FLAVOR.id,
    flavorDisplayName: DESKTOP_FLAVOR.displayName,
    forbiddenHomes,
    daemonDirectory,
    daemonExecutable: activeDaemonExecutable,
    effectiveAppVersion: activeAppVersion,
    beforeResume: async () => {
      await releaseOrchestratorRef.current?.recoverInterruptedPending();
    },
    version: VERSION,
    inspectEnv: inspectEnv(loginShell),
    macosVersion: () => process.getSystemVersion(),
    installerDirectory: path.join(here, "../installer"),
    bundledNodePath: app.isPackaged
      ? path.join(process.resourcesPath, "runtime", "bin", nodeBinaryName)
      : path.join(here, "../computer/runtime/bin", nodeBinaryName),
    ...(__SOURCE_ARCHIVE__ ? { sourceArchive: __SOURCE_ARCHIVE__ } : {}),
    ...(__SOURCE_DEPENDENCIES__
      ? { sourceDependencies: __SOURCE_DEPENDENCIES__ }
      : {}),
    // Developers install their own linger checkout instead.
    ...(process.env.LINGER_CHECKOUT
      ? { checkout: process.env.LINGER_CHECKOUT }
      : {}),
    // The window's session is the default one, which enrollment reads too.
    signIn: (server, email, password) =>
      signInWithPassword(server, email, password, (cookie) =>
        session.defaultSession.cookies.set({ url: server.origin, ...cookie }),
      ),
    signInLocal: (server) =>
      signInWithLocalIdentity(server, (cookie) =>
        session.defaultSession.cookies.set({ url: server.origin, ...cookie }),
      ),
    sessionCookie: webSessionCookie,
    // On Linux the sign-in needs to know when no browser opened.
    openExternal: (url) =>
      process.platform === "linux" ? openWithXdg(url) : shell.openExternal(url),
    // The system proxy (fixed or PAC) the voice services reach Soniox with.
    resolveProxy: (url) => session.defaultSession.resolveProxy(url),
    loginShellEnv: loginShell,
  });
  // Until this computer is connected, the setup window comes first.
  const needsSetup = !config.get().computerId;
  const tray = new TrayModule({ quit: () => void quit() });
  const windows = new WindowManagerModule({
    preload: path.join(here, "../preload/index.cjs"),
    shellPreload: path.join(here, "../preload/shell.cjs"),
    background: background || needsSetup,
    localServerResumable: (url) => localServer.isStarting(url),
    hideOnClose: () =>
      process.platform !== "linux" || setup.visible()
        ? true
        : tray.checkAvailable(),
    requestQuit: () => quit(),
    ...(process.platform === "darwin"
      ? {
          microphoneAccess: {
            getStatus: () =>
              systemPreferences.getMediaAccessStatus("microphone"),
            ask: () => systemPreferences.askForMediaAccess("microphone"),
          },
        }
      : {}),
  });
  const openExternal = (url: string): Promise<void> =>
    process.platform === "linux" ? openWithXdg(url) : shell.openExternal(url);
  const bus = new EventBus();
  const driverUpdater = new DriverUpdater({
    platform: process.platform as "darwin" | "win32" | "linux",
    arch: process.arch,
    existsSync,
    env: process.env,
    launchExecutable: async (executablePath) => {
      const error = await shell.openPath(executablePath);
      if (error) throw new Error(error);
    },
    openExternal,
    onStateChange: () => bus.emit("driver-update.changed"),
    onBusyChange: (busy) => bus.emit("driver-update.busy", busy),
    ...(process.platform === "win32" && process.arch === "x64"
      ? {
          directInstall: {
            downloadDirectory: path.join(userData, "driver-updates"),
            detectGpuName: detectWindowsNvidiaGpuName,
            verifyAuthenticode: verifyWindowsAuthenticode,
            runInstaller: runWindowsDriverInstaller,
            readPendingUpdate: () => config.get().pendingDriverUpdate,
            writePendingUpdate: (record) => {
              config.update({ pendingDriverUpdate: record });
            },
            systemUptimeSeconds: () => os.uptime(),
          },
        }
      : {}),
  });
  const piPrewarmer = new BundledPiPrewarmer({
    computerToolsDir: computerToolsDirectory(),
    log,
  });
  const setup = new SetupWindowModule({
    preload: path.join(here, "../preload/setup.cjs"),
    version: VERSION,
    defaultDisplayName,
    show: () => !background && !config.get().computerId,
    loginItem: {
      get: () => app.getLoginItemSettings().openAtLogin,
      set: (on) =>
        app.setLoginItemSettings({ openAtLogin: on, args: ["--background"] }),
    },
    driverUpdater,
    piPrewarmer,
    onClosedWithoutApp: () => app.quit(),
    ...(process.platform === "darwin"
      ? {
          permissions: new MacPermissions({
            home: app.getPath("home"),
            asked: () => config.get().permissionsAsked,
            markAsked: (id) => {
              const asked = config.get().permissionsAsked;
              if (!asked.includes(id))
                config.update({ permissionsAsked: [...asked, id] });
            },
          }),
        }
      : {}),
  });
  const language = new LanguageModule({
    systemLanguages: () => app.getPreferredSystemLanguages(),
  });
  const status = new StatusModule();
  const updateInstall = app.isPackaged
    ? updateInstallFor(process.platform, process.execPath, existsSync)
    : undefined;
  const macAppBundle =
    updateInstall?.kind === "app-bundle" ? updateInstall.appBundle : undefined;
  const updater = new UpdaterModule({
    version: VERSION,
    platform: process.platform,
    arch: process.arch,
    install: updateInstall,
    stagedPrefix: DESKTOP_FLAVOR.updateStagedPrefix,
    oldPrefix: DESKTOP_FLAVOR.updateOldPrefix,
    uninstallRegistryKey: DESKTOP_FLAVOR.windows.uninstallRegistryKey,
    downloadDirectory: path.join(userData, "updates"),
    logDirectory: path.join(userData, "logs"),
    fetch: outboundFetch,
    prepareUpdate: (stagedPath, signal) =>
      localServer.prepareUpdateTool(stagedPath, signal),
    announce: (state) => {
      if (!Notification.isSupported()) return;
      const notice = new Notification(updateNotice(state, language.t));
      // Retain the wrapper and defer the update action past the native
      // click/activate_action stack; see notification-lifecycle.ts.
      retainNotification(notice, () => {
        void updater.install().catch((error) => {
          log.warn("desktop.update_install_failed", { error: String(error) });
        });
      });
      notice.show();
    },
    restart: async () => {
      lifecycle.requestRestart();
    },
    quit: async () => {
      lifecycle.requestUpdateQuit();
    },
    openExternal: (url) => shell.openExternal(url),
    isManagedByBundleUpdater: () =>
      bundleUpdaterRef.current?.shouldManageUpdates() ?? false,
  });
  // The app's own macOS permissions, which the daemon asks about over stdio
  // and the page acts on over IPC.
  const desktopPermissions =
    process.platform === "darwin"
      ? {
          permissions: new SystemPermissions({
            screenAccessStatus: () =>
              systemPreferences.getMediaAccessStatus("screen"),
            microphoneAccessStatus: () =>
              systemPreferences.getMediaAccessStatus("microphone"),
            askForMicrophoneAccess: () =>
              systemPreferences.askForMediaAccess("microphone"),
            isTrustedAccessibilityClient: (prompt) =>
              systemPreferences.isTrustedAccessibilityClient(prompt),
            captureScreens: () =>
              desktopCapturer.getSources(screenCaptureRegistrationOptions()),
            openExternal: (url) => shell.openExternal(url),
          }),
          openExternal: (url: string) => shell.openExternal(url),
          // The same quit and relaunch path an installed update takes.
          relaunch: () => {
            lifecycle.requestRestart();
          },
        }
      : undefined;
  const activeLocalHome = await localServer.activeHome();
  const initialDaemon = await resolveColdStartDaemonLaunch({
    home: activeLocalHome,
    shellDaemonPath,
    shellTeamhubCliDirectory: path.join(here, "../teamhub-cli"),
    shellVersion,
    resourcesPath: app.isPackaged ? process.resourcesPath : undefined,
    isPackaged: app.isPackaged,
  });
  syncAboutPanelVersion(
    app,
    initialDaemon.appVersion || shellVersion,
    shellVersion,
  );
  if (initialDaemon.source === "store") {
    log.info("computer_daemon.cold_start_store", {
      appVersion: initialDaemon.appVersion,
      daemonPath: initialDaemon.daemonPath,
      teamhubCliDirectory: initialDaemon.teamhubCliDirectory,
      hasToolsNodePath: Boolean(initialDaemon.toolsNodePath),
    });
  }
  const computerDaemon = new ComputerDaemonModule({
    createEmbeddedDriver:
      process.platform === "darwin" && app.isPackaged
        ? (selected) => new EmbeddedComputerUse(process.resourcesPath, selected)
        : undefined,
    spawn: spawnDaemon(
      initialDaemon.daemonPath,
      path.join(userData, "logs", "computer-daemon.log"),
    ),
    credentials,
    directory: daemonDirectory,
    // The bundled teamhub CLI (or committed V2 store copy), run by the app's
    // own Node, so runtimes reply with a matching version and the computer needs no Node.
    teamhubCliDirectory: initialDaemon.teamhubCliDirectory,
    defaultDisplayName,
    env: daemonEnv(
      loginShell,
      initialDaemon.toolsNodePath,
      initialDaemon.appVersion || shellVersion,
    ),
    resolveProxy: (url) => session.defaultSession.resolveProxy(url),
    ...(devLocalmodels ? { devLocalmodels } : {}),
    ...(process.platform === "win32"
      ? { protect: protectWithDaemon(initialDaemon.daemonPath) }
      : {}),
    ...desktopPermissions,
  });
  const bundleTarget =
    (!app.isPackaged && process.env.LINGER_BUNDLE_TARGET) ||
    `${process.platform}-${process.arch}`;
  const seedDirectory =
    !app.isPackaged && process.env.LINGER_SEED_DIR
      ? path.resolve(process.env.LINGER_SEED_DIR)
      : path.join(here, "../seed");
  const bundlePublicKey =
    !app.isPackaged && process.env.LINGER_UPDATE_PUBLIC_KEY_FILE
      ? readFileSync(process.env.LINGER_UPDATE_PUBLIC_KEY_FILE, "utf8")
      : undefined;
  const hasCustomUpdateFeed = Boolean(configuredUpdateFeedUrl(config.get()));
  const rawCheckDelay = process.env.LINGER_BUNDLE_CHECK_DELAY_MS
    ? Number(process.env.LINGER_BUNDLE_CHECK_DELAY_MS)
    : undefined;
  const bundleCheckDelayMs =
    rawCheckDelay !== undefined &&
    Number.isFinite(rawCheckDelay) &&
    (!app.isPackaged || (hasCustomUpdateFeed && rawCheckDelay >= 1_000))
      ? rawCheckDelay
      : undefined;
  const rawCheckInterval = process.env.LINGER_BUNDLE_CHECK_INTERVAL_MS
    ? Number(process.env.LINGER_BUNDLE_CHECK_INTERVAL_MS)
    : undefined;
  const bundleCheckIntervalMs =
    rawCheckInterval !== undefined &&
    Number.isFinite(rawCheckInterval) &&
    (!app.isPackaged || (hasCustomUpdateFeed && rawCheckInterval >= 5_000))
      ? rawCheckInterval
      : undefined;

  const isLocalServerMode = async (): Promise<boolean> =>
    (await localServer.hasLocalInstance()) ||
    (!app.isPackaged && process.env.LINGER_ENABLE_BUNDLE_UPDATER === "1");

  const bundleStore = new BundleStoreModule({
    home: () => localServer.home,
    seedDirectory,
    target: bundleTarget,
    shouldImportSeed: isLocalServerMode,
  });
  bundleStoreRef.current = bundleStore;
  const bundleUpdater = new BundleUpdaterModule({
    shellVersion,
    target: bundleTarget,
    enabled:
      DESKTOP_FLAVOR.release.enableBundleUpdater &&
      (app.isPackaged || process.env.LINGER_ENABLE_BUNDLE_UPDATER === "1"),
    isLocalMode: isLocalServerMode,
    fetch: outboundFetch,
    onShellUpgradeRequired: async ({ manifest, background }) => {
      if (
        manifest.shell &&
        compareVersions(manifest.shell.version, shellVersion) > 0
      ) {
        await updater.applyVerifiedShell(manifest.shell, {
          releaseNotesUrl:
            compareVersions(manifest.shell.version, manifest.appVersion) === 0
              ? manifest.releaseNotesUrl
              : undefined,
          background,
        });
        return { failed: updater.state().kind === "failed" };
      }
      await updater.check();
      return { failed: updater.state().kind === "failed" };
    },
    onManifestMissing: async ({ channel }) => {
      if (channel === "stable") {
        await updater.check();
        return { failed: updater.state().kind === "failed" };
      }
      return { failed: false };
    },
    onCompatibleManifest: () => {
      updater.clearFailure();
    },
    ...(bundlePublicKey ? { publicKey: bundlePublicKey } : {}),
    ...(bundleCheckDelayMs !== undefined
      ? { checkDelayMs: bundleCheckDelayMs }
      : {}),
    ...(bundleCheckIntervalMs !== undefined
      ? { checkIntervalMs: bundleCheckIntervalMs }
      : {}),
  });
  bundleUpdaterRef.current = bundleUpdater;
  const dbBackupHooks = createV2DatabaseBackupHooks({
    getHome: () => bundleStore.home,
    installerDirectory: path.join(here, "../installer"),
    resourcesPath: app.isPackaged ? process.resourcesPath : undefined,
    log,
  });

  const healthWatchdog = new HealthWatchdogModule();
  const healthGateTimeoutMs =
    !app.isPackaged && process.env.LINGER_HEALTH_GATE_TIMEOUT_MS
      ? Number(process.env.LINGER_HEALTH_GATE_TIMEOUT_MS)
      : undefined;
  const healthGateIntervalMs =
    !app.isPackaged && process.env.LINGER_HEALTH_GATE_INTERVAL_MS
      ? Number(process.env.LINGER_HEALTH_GATE_INTERVAL_MS)
      : undefined;
  const releaseOrchestrator = new ReleaseOrchestratorModule({
    deferStartupRecovery: true,
    activeOperations: () =>
      computerDaemon.running() +
      (!app.isPackaged &&
      process.env.LINGER_TEST_BUSY_FILE &&
      existsSync(process.env.LINGER_TEST_BUSY_FILE)
        ? 1
        : 0),
    ...(healthGateTimeoutMs !== undefined &&
    Number.isFinite(healthGateTimeoutMs)
      ? { healthGateTimeoutMs }
      : {}),
    ...(healthGateIntervalMs !== undefined &&
    Number.isFinite(healthGateIntervalMs)
      ? { healthGateIntervalMs }
      : {}),
    stopServicesBeforeBackup: async (services) => {
      if (await localServer.hasLocalInstance()) {
        await localServer.stopServices(services);
      }
    },
    ensureDatabaseRunning: async () => {
      if (await localServer.hasLocalInstance()) {
        await localServer.startDatabase();
      }
    },
    backupDatabase: dbBackupHooks.backupDatabase,
    restoreDatabase: dbBackupHooks.restoreDatabase,
    readFailedServiceLogs: createFailedServiceLogReader({
      getHome: () => bundleStore.home,
    }),
    onProgress: (progress) => {
      const detailByStage = {
        preparing: offlineMessages.updatingPrepare,
        stopping: offlineMessages.updatingStopping,
        switching: offlineMessages.updatingSwitching,
        verifying: offlineMessages.updatingVerifying,
        complete: offlineMessages.updatingComplete,
        rolling_back: offlineMessages.updatingRollback,
        rolled_back: offlineMessages.updatingRolledBack,
      } as const;
      windows.showUpdatingProgress({
        title: language.t(offlineMessages.updatingServicesTitle),
        detail: language.t(detailByStage[progress.stage]),
        percent: progress.percent,
        tone: progress.tone,
      });
    },
    onComplete: () => {
      windows.loadServer("retry");
    },
    onRollbackComplete: () => {
      windows.loadServer("retry");
    },
    onManualRecoveryBlocked: (reason) => {
      localServer.blockForManualRecovery(reason);
    },
    onAbort: () => {
      windows.loadServer("retry");
    },
    restartServices: async (release, changed) => {
      const services: ("teamhub" | "node-services" | "web")[] = [];
      if (changed.includes("backend")) {
        services.push("teamhub", "node-services");
      }
      if (changed.includes("web")) {
        services.push("web");
      }
      if (services.length > 0 && (await localServer.hasLocalInstance())) {
        // Delegate service release switching (`teamhub`, `node-services`,
        // and/or `web`) directly through installer.js with `release.appVersion`
        // (including `source: "shell"` baseline modules) so process leases
        // record `release.appVersion` while PostgreSQL and LiveKit stay up.
        await localServer.switchRelease(release.appVersion, { services });
      }
      if (changed.includes("backend")) {
        const currentStoreHome = bundleStore.home;
        const toolsDir = computerToolsDirectory();
        if (release.modules.backend.source === "shell") {
          const toolsNode = resolveToolsNodePath({
            home: currentStoreHome,
            resourcesPath: app.isPackaged ? process.resourcesPath : undefined,
            isPackaged: app.isPackaged,
          });
          computerDaemon.reloadBinary({
            spawn: spawnDaemon(
              shellDaemonPath,
              path.join(userData, "logs", "computer-daemon.log"),
            ),
            teamhubCliDirectory: path.join(here, "../teamhub-cli"),
            extraEnv: {
              ...(toolsNode ? { LINGER_TOOLS_NODE_PATH: toolsNode } : {}),
              LINGER_CLI_NODE_PATH: process.execPath,
              ...(isValidSemver(release.appVersion)
                ? { LINGER_APP_VERSION: release.appVersion }
                : {}),
              ...(existsSync(toolsDir)
                ? { LINGER_COMPUTER_TOOLS_DIR: toolsDir }
                : {}),
            },
            whenIdle: false,
          });
        } else {
          const daemonDir = path.join(
            currentStoreHome,
            release.modules.backend.path,
            "computer-daemon",
          );
          const daemonExe = path.join(
            daemonDir,
            process.platform === "win32"
              ? "linger-computer-daemon.exe"
              : "linger-computer-daemon",
          );
          if (existsSync(daemonExe)) {
            const toolsNode = resolveToolsNodePath({
              home: currentStoreHome,
              releaseInfraNode: release.infra.node,
              resourcesPath: app.isPackaged ? process.resourcesPath : undefined,
              isPackaged: app.isPackaged,
            });
            computerDaemon.reloadBinary({
              spawn: spawnDaemon(
                daemonExe,
                path.join(userData, "logs", "computer-daemon.log"),
              ),
              teamhubCliDirectory: path.join(daemonDir, "teamhub-cli"),
              extraEnv: {
                ...(toolsNode ? { LINGER_TOOLS_NODE_PATH: toolsNode } : {}),
                // Allow externalized teamhub-cli wrappers to locate the Electron shell binary.
                LINGER_CLI_NODE_PATH: process.execPath,
                ...(isValidSemver(release.appVersion)
                  ? { LINGER_APP_VERSION: release.appVersion }
                  : {}),
                // Keep Shell-bundled computer-tools (Playwright, CuaDriver.app, QuickJS)
                // reachable after daemon binary moves into `<home>/store/backend/<id>/`.
                ...(existsSync(toolsDir)
                  ? { LINGER_COMPUTER_TOOLS_DIR: toolsDir }
                  : {}),
              },
              whenIdle: false,
            });
          }
        }
      }
      log.info("release_orchestrator.services_restarted", {
        appVersion: release.appVersion,
        changed,
      });
    },
    restoreBaselineServices: async (changed) => {
      const servicesToRestore: ("teamhub" | "node-services" | "web")[] = [];
      if (changed.includes("backend")) {
        servicesToRestore.push("teamhub", "node-services");
      }
      if (changed.includes("web")) {
        servicesToRestore.push("web");
      }
      if (
        servicesToRestore.length > 0 &&
        (await localServer.hasLocalInstance())
      ) {
        await localServer.restoreBaselineRelease({
          services: servicesToRestore,
        });
      }
      if (changed.includes("backend")) {
        const toolsNode = resolveToolsNodePath({
          home: bundleStore.home,
          resourcesPath: app.isPackaged ? process.resourcesPath : undefined,
          isPackaged: app.isPackaged,
        });
        const toolsDir = computerToolsDirectory();
        computerDaemon.reloadBinary({
          spawn: spawnDaemon(
            shellDaemonPath,
            path.join(userData, "logs", "computer-daemon.log"),
          ),
          teamhubCliDirectory: path.join(here, "../teamhub-cli"),
          extraEnv: {
            ...(toolsNode ? { LINGER_TOOLS_NODE_PATH: toolsNode } : {}),
            LINGER_CLI_NODE_PATH: process.execPath,
            ...(isValidSemver(shellVersion)
              ? { LINGER_APP_VERSION: shellVersion }
              : {}),
            ...(existsSync(toolsDir)
              ? { LINGER_COMPUTER_TOOLS_DIR: toolsDir }
              : {}),
          },
          whenIdle: false,
        });
      }
      log.info("release_orchestrator.baseline_services_restored", {
        changed,
      });
    },
    buildHealthProbes: (release, changed) => {
      const origin = config.get().serverUrl;
      const localOrigin =
        origin && isLoopbackOrigin(origin) ? origin : undefined;
      return buildV2HealthProbes({
        release,
        changed,
        localOrigin,
        isPackaged: app.isPackaged,
        loadLocalPorts: () => localServer.localPorts(),
        verifyServiceProcess: (service, expectedReleaseVersion) =>
          localServer.verifyServiceProcess(service, expectedReleaseVersion),
        verifyLocalIdentity: () => localServer.verifyLocalIdentity(),
      });
    },
    suspendAutoRecovery: (reason) => localServer.suspendRecovery(reason),
  });
  releaseOrchestratorRef.current = releaseOrchestrator;
  bus.on("release.committed", (appVersion) => {
    syncAboutPanelVersion(app, appVersion, shellVersion);
  });
  bus.on("release.rolled_back", () => {
    void activeAppVersion().then((effectiveVersion) => {
      syncAboutPanelVersion(app, effectiveVersion, shellVersion);
    });
  });
  bus.on("computer.failed", (reason) => {
    if (reason && healthWatchdog.isObserving()) {
      void healthWatchdog.recordCrash("computer-daemon", reason);
    }
  });
  bus.on("local-server.unreachable", () => {
    if (healthWatchdog.isObserving()) {
      void healthWatchdog.recordCrash(
        "local-server",
        "Local server became unreachable during post-commit observation",
      );
    }
  });
  const imessageStateFile = path.join(userData, "imessage", "state.json");
  const imessage =
    process.platform === "darwin"
      ? new IMessageModule({
          runtime: new IMsgRuntime({
            root: path.join(userData, "imessage", "imsg"),
            fetch: outboundFetch,
          }),
          permissions: new IMessagePermissions({
            home: app.getPath("home"),
            asked: () => config.get().imessage.automationAsked,
            enabled: () => config.get().imessage.enabled,
            markAsked: () => {
              const imessage = config.get().imessage;
              if (!imessage.automationAsked)
                config.update({
                  imessage: { ...imessage, automationAsked: true },
                });
            },
          }),
          openExternal: (url) => shell.openExternal(url),
          // Fresh stores: each reads the file the stopped bridge left.
          channelState: {
            clear: () => new IMessageStateStore(imessageStateFile).clear(),
            resetTarget: () =>
              new IMessageStateStore(imessageStateFile).resetTarget(),
          },
          createBridge: ({
            handles,
            selfHandles,
            executable,
            onState,
            pairing,
          }) =>
            new IMessageChannel({
              transport: new IMsgRpc({ executable, log }),
              teamhub: new IMessageTeamHubClient({
                serverUrl: () => config.get().serverUrl,
                tenantId: () => config.get().tenantId,
                cookie: webSessionCookie,
                fetch: outboundFetch,
              }),
              store: new IMessageStateStore(imessageStateFile),
              handles,
              selfHandles,
              pairing,
              chatUrl: (roomId, tenantId) => {
                const { serverUrl, tenantId: configuredTenantId } =
                  config.get();
                const effectiveTenantId = tenantId ?? configuredTenantId;
                return serverUrl && effectiveTenantId
                  ? new URL(
                      `/t/${encodeURIComponent(effectiveTenantId)}/rooms/${encodeURIComponent(roomId)}/chat`,
                      serverUrl,
                    ).toString()
                  : undefined;
              },
              documentUrl: (documentId, tenantId) => {
                const { serverUrl, tenantId: configuredTenantId } =
                  config.get();
                const effectiveTenantId = tenantId ?? configuredTenantId;
                return serverUrl && effectiveTenantId
                  ? new URL(
                      `/t/${encodeURIComponent(effectiveTenantId)}/documents/${encodeURIComponent(documentId)}`,
                      serverUrl,
                    ).toString()
                  : undefined;
              },
              renderHtmlToPdf,
              log,
              // Follow Web Settings (English until explicitly changed) instead
              // of the macOS shell's OS-locale fallback so iMessage replies
              // match the language shown in Settings.
              t: (message, ...values) =>
                translator(config.get().language ?? "en")(message, ...values),
              onState,
              serverUrl: () => config.get().serverUrl,
            }),
        })
      : undefined;
  const modules: Module[] = [
    {
      name: "Config",
      dependsOn: [],
      start: async () => {},
      stop: async () => {},
    },
    {
      name: "BundledPiPrewarm",
      dependsOn: [],
      start: async () => {},
      stop: async () => {
        await piPrewarmer.stop();
      },
    },
    bundleStore,
    healthWatchdog,
    language,
    new EnrollmentModule({
      defaultDisplayName,
      credentials,
      daemonIdentityFile: path.join(
        daemonDirectory,
        "state",
        "daemon-identity.json",
      ),
      sessionCookie: webSessionCookie,
    }),
    new WorkspaceGrantsModule({
      pickDirectory: async () => {
        const result = await dialog.showOpenDialog({
          properties: ["openDirectory", "createDirectory"],
        });
        return result.canceled ? undefined : result.filePaths[0];
      },
      defaultDirectory: path.join(
        app.getPath("home"),
        DESKTOP_FLAVOR.defaultWorkspaceDirName,
      ),
    }),
    computerDaemon,
    status,
    new PowerGuardModule(electronPower()),
    windows,
    localServer,
    bundleUpdater,
    releaseOrchestrator,
    new DiagnosticsModule({
      userData,
      logs: path.join(userData, "logs"),
      home,
      version: VERSION,
      output: () => app.getPath("downloads"),
      openFolder: (folder) => shell.openPath(folder),
      showFile: (file) => shell.showItemInFolder(file),
      outbox: path.join(userData, "diagnostics-outbox"),
    }),
    setup,
    updater,
    tray,
    ...(imessage ? [imessage] : []),
    new DesktopIpcModule({
      defaultDisplayName,
      shellVersion,
      ...(desktopPermissions ? { permissions: desktopPermissions } : {}),
      driverUpdater,
      piPrewarmer,
      localModelsStorage: new LocalModelsStorage({
        resolveBaseDir: () => computerDaemon.localmodelsBaseDirectory(),
        openPath: (directoryPath) => shell.openPath(directoryPath),
        openWithXdg,
        showItemInFolder: (filePath) => shell.showItemInFolder(filePath),
      }),
      artifactFiles: new ArtifactFiles({
        cacheRoot: path.join(userData, "artifact-files"),
        downloadsDir: app.getPath("downloads"),
        resolveServerUrl: () => config.get().serverUrl,
        fetchFile: (url, signal) =>
          (windows.webContents()?.session ?? session.defaultSession).fetch(
            url,
            { credentials: "include", signal },
          ),
        openPath: (filePath) => shell.openPath(filePath),
        openWithXdg,
        showItemInFolder: (targetPath) => shell.showItemInFolder(targetPath),
      }),
      artifactFolders: new ArtifactFolders({
        cacheRoot: path.join(userData, "artifact-folders"),
        downloadsDir: app.getPath("downloads"),
        resolveServerUrl: () => config.get().serverUrl,
        fetchArchive: (url, signal) =>
          (windows.webContents()?.session ?? session.defaultSession).fetch(
            url,
            { credentials: "include", signal },
          ),
        openPath: (directoryPath) => shell.openPath(directoryPath),
        openWithXdg,
        showItemInFolder: (targetPath) => shell.showItemInFolder(targetPath),
      }),
      changelog: new ChangelogClient({
        cacheFile: path.join(userData, "changelog-cache.json"),
        bundled:
          typeof __BUNDLED_CHANGELOG__ !== "undefined"
            ? __BUNDLED_CHANGELOG__
            : null,
        fetch: outboundFetch,
        log,
      }),
      imessage: imessage !== undefined,
    }),
  ];
  const host = new ModuleHost(modules, { config, log, bus });

  // Closing the main window hides to the tray when available; quitting is
  // triggered explicitly from Setup/main close handlers or the tray menu.
  app.on("window-all-closed", () => {});
  const relaunchArgs = (): string[] =>
    process.argv.slice(1).filter((arg) => arg !== "--background");
  const relaunchApp = async (): Promise<void> => {
    if (!macAppBundle) {
      app.relaunch({ args: relaunchArgs() });
      return;
    }
    try {
      await scheduleMacAppRelaunch({
        appBundle: macAppBundle,
        env: macRelaunchEnv(process.env),
      });
      log.info("desktop.relaunch_scheduled", {
        method: "launch_services",
        app_bundle: macAppBundle,
      });
    } catch (error) {
      log.warn("desktop.relaunch_fallback", {
        app_bundle: macAppBundle,
        error: String(error),
      });
      app.relaunch({ args: relaunchArgs() });
    }
  };
  if (lifecycle.shouldAbortStart()) return;
  app.on("before-quit", (event) => {
    event.preventDefault();
    const stopReason = lifecycle.beginQuit();
    if (!stopReason) return;
    host.abortStart();
    windows.prepareQuit();
    void releaseOrchestrator
      .prepareShutdown()
      .catch((error) => {
        log.warn("release_orchestrator.prepare_shutdown_failed", {
          error: String(error),
        });
      })
      .then(async () => {
        // Stop local models through the live Go Computer Daemon before
        // ModuleHost.stop("quit") terminates the Daemon, falling back to
        // stateless `linger-computer-daemon localmodels stop` when unreachable.
        if (stopReason === "quit") {
          const requestedAt = lifecycle.quitStartedAt();
          await localServer.stopLocalModelsOnQuit(
            computerDaemon.stateDirectory(),
            requestedAt !== undefined ? { requestedAt } : undefined,
          );
        }
      })
      .then(() => host.stop(stopReason))
      .then(async () => {
        // Run the bounded local-service teardown (`--stop --skip-localmodels`)
        // after ModuleHost.stop() so ComputerDaemon and WindowManager are
        // already stopped and the 20 s wait is not cut off by ModuleHost's 5 s
        // per-module timeout.
        if (stopReason === "quit") {
          const requestedAt = lifecycle.quitStartedAt();
          await localServer.stopLocalServicesOnQuit(
            requestedAt !== undefined ? { requestedAt } : undefined,
          );
        }
      })
      .finally(async () => {
        if (lifecycle.shouldRelaunch()) await relaunchApp();
        app.exit(0);
      });
  });

  // Tasks run in the app, so quitting takes the computer offline; ask first
  // only when that cancels running tasks or interrupts an active V2 update.
  const quit = async (): Promise<void> => {
    if (
      status.current().tone === "busy" ||
      releaseOrchestrator.isTransitioning()
    ) {
      const { response } = await dialog.showMessageBox({
        type: "warning",
        buttons: [
          language.t(dialogMessages.quitAndStop),
          language.t(dialogMessages.cancel),
        ],
        defaultId: 1,
        cancelId: 1,
        message: language.t(dialogMessages.quitConfirm),
        detail: language.t(dialogMessages.quitConfirmDetail),
      });
      if (response !== 0) return;
    }
    app.quit();
  };

  try {
    await host.start();
    if (lifecycle.shouldAbortStart()) return;
    const effectiveAppVersion = await activeAppVersion();
    syncAboutPanelVersion(app, effectiveAppVersion, shellVersion);
    // Uptime since process start, to see where launch time goes.
    log.info("desktop.started", {
      version: VERSION,
      appVersion: effectiveAppVersion,
      background,
      readyMs: readyAt,
      startedMs: Math.round(process.uptime() * 1000),
    });
    lifecycle.markStarted(() => setup.showApp());
  } catch (error) {
    lifecycle.markStartFailed();
    if (lifecycle.shouldAbortStart()) {
      log.info("desktop.start_aborted_on_quit", { error: String(error) });
      return;
    }
    log.error("desktop.start_failed", { error: String(error) });
    dialog.showErrorBox(
      DESKTOP_FLAVOR.displayName,
      language.t(dialogMessages.startFailed, { error: String(error) }),
    );
    app.exit(1);
  }
}

// Asks what to do about a config.json that exists but cannot be read: true
// to read it again (Try Again), false to quit. Show File points at it. The
// settings are what is unreadable, so the dialog speaks the system's
// language.
async function askAboutUnreadableConfig({
  file,
  reason,
}: UnreadableConfig): Promise<boolean> {
  const t = translator(matchLanguage(app.getPreferredSystemLanguages()));
  for (;;) {
    const { response } = await dialog.showMessageBox({
      type: "error",
      title: DESKTOP_FLAVOR.displayName,
      message: t(dialogMessages.configUnreadable),
      detail: t(dialogMessages.configUnreadableDetail, { file, reason }),
      buttons: [
        t(dialogMessages.tryAgain),
        t(dialogMessages.showFile),
        t(dialogMessages.quit),
      ],
      defaultId: 0,
      cancelId: 2,
      noLink: true,
    });
    if (response !== 1) return response === 0;
    shell.showItemInFolder(file);
  }
}

// LINGER_COMPUTER_DAEMON overrides the daemon for development. Packaged
// builds ship it under resources/computer; development builds it into
// dist/computer/<platform>-<arch>.
function daemonExecutable(): string {
  const name =
    process.platform === "win32"
      ? "linger-computer-daemon.exe"
      : "linger-computer-daemon";
  if (process.env.LINGER_COMPUTER_DAEMON)
    return path.resolve(process.env.LINGER_COMPUTER_DAEMON);
  return app.isPackaged
    ? path.join(process.resourcesPath, "computer", name)
    : path.join(
        here,
        "../computer",
        `${process.platform}-${process.arch}`,
        name,
      );
}

// Shell-bundled computer tools (CuaDriver.app, Playwright, QuickJS). Kept in
// the signed Shell bundle and passed explicitly via LINGER_COMPUTER_TOOLS_DIR
// when the daemon binary is hot-reloaded from `<LINGER_HOME>/store/backend/`.
function computerToolsDirectory(): string {
  return app.isPackaged
    ? path.join(process.resourcesPath, "cli", "computer-tools")
    : path.join(
        here,
        "../computer-tools",
        `${process.platform}-${process.arch}`,
        "cli",
        "computer-tools",
      );
}

function isLoopbackOrigin(origin: string): boolean {
  try {
    const { hostname } = new URL(origin);
    return (
      hostname === "127.0.0.1" ||
      hostname === "localhost" ||
      hostname === "::1" ||
      hostname === "[::1]"
    );
  } catch {
    return false;
  }
}

function electronPower(): PowerApi {
  return {
    block: () => powerSaveBlocker.start("prevent-app-suspension"),
    unblock: (id) => powerSaveBlocker.stop(id),
    onPowerEvent: (listener) => {
      const suspend = (): void => listener("suspend");
      const resume = (): void => listener("resume");
      powerMonitor.on("suspend", suspend);
      powerMonitor.on("resume", resume);
      return () => {
        powerMonitor.off("suspend", suspend);
        powerMonitor.off("resume", resume);
      };
    },
  };
}

async function resolveLoginShell(
  log: Logger,
): Promise<Record<string, string> | undefined> {
  const started = Date.now();
  const login = await loginShellEnvironment();
  log.info("computer_daemon.login_shell", {
    resolved: login !== undefined,
    duration_ms: Date.now() - started,
  });
  return login;
}

// The user's terminal environment for read-only setup inspection (--inspect),
// keeping LINGER_* controls while adding the login shell's PATH and profile.
// Never forwarded to --resume, BYOK checks, or the serving installer that
// starts local services.
async function inspectEnv(
  loginShell: Promise<Record<string, string> | undefined>,
): Promise<Record<string, string>> {
  const login = await loginShell;
  const env: Record<string, string> = {};
  for (const [name, value] of Object.entries(
    withLoginShell(process.env as Record<string, string>, login),
  )) {
    if (value === undefined) continue;
    env[name] = value;
  }
  return env;
}

// The user's terminal environment, which runtimes inherit, without the app's
// own control variables. The runtime paths stay for the daemon config; the
// daemon keeps LINGER_* from runtimes.
async function daemonEnv(
  loginShell: Promise<Record<string, string> | undefined>,
  toolsNodePath?: string,
  appVersion?: string,
): Promise<Record<string, string>> {
  const login = await loginShell;
  const env: Record<string, string> = {};
  for (const [name, value] of Object.entries(
    withLoginShell(process.env as Record<string, string>, login),
  )) {
    if (value === undefined || /^(ELECTRON_|LINGER_)/i.test(name)) continue;
    env[name] = value;
  }
  for (const name of Object.values(RUNTIME_PATHS)) {
    const value = process.env[name];
    if (value) env[name] = value;
  }
  env.LINGER_CLI_NODE_PATH = process.execPath;
  if (appVersion && isValidSemver(appVersion)) {
    env.LINGER_APP_VERSION = appVersion;
  }
  const kitFeedUrl = process.env.LINGER_LOCALMODELS_KIT_FEED_URL?.trim();
  if (kitFeedUrl) {
    env.LINGER_LOCALMODELS_KIT_FEED_URL = kitFeedUrl;
  }
  if (toolsNodePath) env.LINGER_TOOLS_NODE_PATH = toolsNodePath;
  const toolsDir = computerToolsDirectory();
  if (existsSync(toolsDir)) env.LINGER_COMPUTER_TOOLS_DIR = toolsDir;
  return env;
}

interface UserDataMove {
  readonly outcome: "moved" | "kept";
  readonly legacy: string;
  readonly userData: string;
  /** Where a Linger folder without a Computer credential was set aside. */
  readonly setAside?: string;
}

// The data folder of the app as it was named before the rename moves once to
// its Linger name. A Linger folder that already holds a Computer credential
// wins and the old one stays; one without a credential is set aside, so the
// Computer keeps its identity instead of enrolling again under a new id.
function moveLegacyUserData(
  legacy: string,
  userData: string,
): UserDataMove | undefined {
  if (!existsSync(legacy)) return undefined;
  if (existsSync(path.join(userData, "computer", "credential.json")))
    return { outcome: "kept", legacy, userData };
  let setAside: string | undefined;
  if (existsSync(userData)) {
    setAside = `${userData}.before-move-${Date.now()}`;
    renameSync(userData, setAside);
  }
  renameSync(legacy, userData);
  return {
    outcome: "moved",
    legacy,
    userData,
    ...(setAside ? { setAside } : {}),
  };
}

const PDF_RENDER_TIMEOUT_MS = 15_000;
const IMESSAGE_PDF_PARTITION = "imessage-pdf";
let imessagePdfQueue: Promise<void> = Promise.resolve();

// Renders self-contained printable HTML to A4 PDF using a single reused
// non-persistent, network-blocked sandboxed Chromium partition with serialized
// execution and a bounded timeout so iMessage attachments open natively on iOS
// without leaking partitions, cookies, or unhandled rejections.
async function renderHtmlToPdf(html: string): Promise<Uint8Array> {
  const prev = imessagePdfQueue;
  let release!: () => void;
  imessagePdfQueue = new Promise<void>((resolve) => {
    release = resolve;
  });
  await prev;
  try {
    return await renderHtmlToPdfExclusive(html);
  } finally {
    release();
  }
}

async function renderHtmlToPdfExclusive(html: string): Promise<Uint8Array> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "linger-imsg-pdf-"));
  const htmlPath = path.join(dir, "document.html");
  const expectedUrl = pathToFileURL(htmlPath).href;
  const pdfSession = session.fromPartition(IMESSAGE_PDF_PARTITION, {
    cache: false,
  });
  pdfSession.webRequest.onBeforeRequest((details, callback) => {
    callback({ cancel: details.url !== expectedUrl });
  });
  let win: BrowserWindow | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await writeFile(htmlPath, html, { encoding: "utf8", mode: 0o600 });
    win = new BrowserWindow({
      show: false,
      width: 794,
      height: 1123,
      webPreferences: {
        partition: IMESSAGE_PDF_PARTITION,
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        javascript: false,
      },
    });
    const renderPromise = (async (): Promise<Uint8Array> => {
      await win!.loadFile(htmlPath);
      const pdf = await win!.webContents.printToPDF({
        pageSize: "A4",
        printBackground: true,
      });
      return new Uint8Array(pdf);
    })();
    // Suppress late rejections if the timeout wins and finally destroys win.
    renderPromise.catch(() => undefined);
    const timeout = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(
        () => reject(new Error("PDF render timed out")),
        PDF_RENDER_TIMEOUT_MS,
      );
    });
    return await Promise.race([renderPromise, timeout]);
  } finally {
    if (timer) clearTimeout(timer);
    pdfSession.webRequest.onBeforeRequest(null);
    if (win && !win.isDestroyed()) win.destroy();
    await pdfSession.clearStorageData().catch(() => undefined);
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
}
