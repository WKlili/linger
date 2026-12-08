// Build-time desktop flavor identity. Stable defaults live here so official
// releases never depend on flavors.json; non-stable builds inject overrides
// through esbuild defines at compile time and cannot switch flavors at runtime.

export interface DesktopMacOSFlavor {
  readonly appName: string;
  readonly bundleId: string;
  readonly windowShareBundleId: string;
}

export interface DesktopWindowsFlavor {
  readonly installDirName: string;
  readonly uninstallRegistryKey: string;
  readonly shortcutName: string;
  readonly appUserModelId: string;
}

export interface DesktopLinuxFlavor {
  readonly desktopAppId: string;
  readonly archivePrefix: string;
}

export interface DesktopReleaseFlavor {
  readonly feedUrl: string;
  readonly downloadPageUrl?: string;
  readonly artifactPrefix: string;
  readonly enableBundleUpdater: boolean;
}

export interface DesktopFlavor {
  readonly id: string;
  readonly displayName: string;
  readonly userDataDirName: string;
  readonly defaultHomeDirName: string;
  readonly defaultWorkspaceDirName: string;
  readonly preferredWebPort: number;
  readonly mobileLanAddress?: string;
  readonly sessionCookieName?: string;
  readonly allowLegacyMigration: boolean;
  readonly updateStagedPrefix: string;
  readonly updateOldPrefix: string;
  readonly macos: DesktopMacOSFlavor;
  readonly windows: DesktopWindowsFlavor;
  readonly linux: DesktopLinuxFlavor;
  readonly release: DesktopReleaseFlavor;
}

export interface DesktopFlavorOverrides {
  readonly displayName?: string;
  readonly userDataDirName?: string;
  readonly defaultHomeDirName?: string;
  readonly defaultWorkspaceDirName?: string;
  readonly preferredWebPort?: number;
  readonly mobileLanAddress?: string;
  readonly sessionCookieName?: string;
  readonly allowLegacyMigration?: boolean;
  readonly updateStagedPrefix?: string;
  readonly updateOldPrefix?: string;
  readonly macos?: Partial<DesktopMacOSFlavor>;
  readonly windows?: Partial<DesktopWindowsFlavor>;
  readonly linux?: Partial<DesktopLinuxFlavor>;
  readonly release?: Partial<DesktopReleaseFlavor>;
}

export const STABLE_FLAVOR: DesktopFlavor = {
  id: "stable",
  displayName: "Linger",
  userDataDirName: "Linger",
  defaultHomeDirName: ".simplexai",
  defaultWorkspaceDirName: "Linger",
  preferredWebPort: 3000,
  allowLegacyMigration: true,
  updateStagedPrefix: ".Linger-update-",
  updateOldPrefix: ".Linger-old-",
  macos: {
    appName: "Linger.app",
    bundleId: "com.simplexai.linger.desktop.preview",
    windowShareBundleId: "com.heylinger.window-share",
  },
  windows: {
    installDirName: "Linger",
    uninstallRegistryKey:
      "Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\Linger",
    shortcutName: "Linger.lnk",
    appUserModelId: "com.simplexai.linger.desktop.preview",
  },
  linux: {
    desktopAppId: "linger",
    archivePrefix: "Linger",
  },
  release: {
    feedUrl: "https://github.com/simplexai-labs/linger/releases",
    artifactPrefix: "Linger",
    enableBundleUpdater: true,
  },
};

export function resolveDesktopFlavorConfig(
  id?: string,
  overrides?: DesktopFlavorOverrides | null,
): DesktopFlavor {
  const resolvedId = id?.trim() || STABLE_FLAVOR.id;
  if (!overrides) {
    return resolvedId === STABLE_FLAVOR.id
      ? STABLE_FLAVOR
      : { ...STABLE_FLAVOR, id: resolvedId };
  }
  return {
    id: resolvedId,
    displayName: overrides.displayName ?? STABLE_FLAVOR.displayName,
    userDataDirName: overrides.userDataDirName ?? STABLE_FLAVOR.userDataDirName,
    defaultHomeDirName:
      overrides.defaultHomeDirName ?? STABLE_FLAVOR.defaultHomeDirName,
    defaultWorkspaceDirName:
      overrides.defaultWorkspaceDirName ??
      STABLE_FLAVOR.defaultWorkspaceDirName,
    preferredWebPort:
      overrides.preferredWebPort ?? STABLE_FLAVOR.preferredWebPort,
    ...(overrides.mobileLanAddress !== undefined
      ? { mobileLanAddress: overrides.mobileLanAddress }
      : {}),
    ...(overrides.sessionCookieName !== undefined
      ? { sessionCookieName: overrides.sessionCookieName }
      : {}),
    allowLegacyMigration:
      overrides.allowLegacyMigration ?? STABLE_FLAVOR.allowLegacyMigration,
    updateStagedPrefix:
      overrides.updateStagedPrefix ?? STABLE_FLAVOR.updateStagedPrefix,
    updateOldPrefix: overrides.updateOldPrefix ?? STABLE_FLAVOR.updateOldPrefix,
    macos: {
      ...STABLE_FLAVOR.macos,
      ...overrides.macos,
    },
    windows: {
      ...STABLE_FLAVOR.windows,
      ...overrides.windows,
    },
    linux: {
      ...STABLE_FLAVOR.linux,
      ...overrides.linux,
    },
    release: {
      ...STABLE_FLAVOR.release,
      ...overrides.release,
    },
  };
}

declare const __DESKTOP_FLAVOR_ID__: string | undefined;
declare const __DESKTOP_FLAVOR_OVERRIDES__:
  | DesktopFlavorOverrides
  | null
  | undefined;

export function localizeTitlebarBrand(
  source: string,
  displayName: string,
): string {
  const escaped = displayName
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
  return source.replace(
    "<strong>Linger</strong>",
    `<strong>${escaped}</strong>`,
  );
}

export function defaultComputerDisplayName(
  hostname: string,
  flavor: DesktopFlavor = DESKTOP_FLAVOR,
): string {
  const trimmed = hostname.trim();
  if (flavor.id === STABLE_FLAVOR.id) {
    return trimmed;
  }
  const suffix = flavor.displayName.startsWith("Linger ")
    ? flavor.displayName.slice("Linger ".length)
    : flavor.id;
  return trimmed ? `${trimmed} (${suffix})` : flavor.displayName;
}

// Default home directory names owned by each desktop flavor so every channel
// refuses to take over a sibling channel's default installation directory.
const ALL_FLAVOR_DEFAULT_HOME_DIRS = [
  STABLE_FLAVOR.defaultHomeDirName,
  ".linger-canary",
] as const;

export function forbiddenFlavorHomeDirNames(
  flavor: DesktopFlavor = DESKTOP_FLAVOR,
): readonly string[] {
  return ALL_FLAVOR_DEFAULT_HOME_DIRS.filter(
    (name) => name !== flavor.defaultHomeDirName,
  );
}

export const DESKTOP_FLAVOR: DesktopFlavor = resolveDesktopFlavorConfig(
  typeof __DESKTOP_FLAVOR_ID__ === "undefined"
    ? undefined
    : __DESKTOP_FLAVOR_ID__,
  typeof __DESKTOP_FLAVOR_OVERRIDES__ === "undefined"
    ? null
    : __DESKTOP_FLAVOR_OVERRIDES__,
);
