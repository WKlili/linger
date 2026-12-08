import { readFile, readdir } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";

// Folder names the installer accepts as instances; legacy-migration.ts skips
// the rest, so they never make a migration pending.
export const INSTANCE_NAME = /^[a-z][a-z0-9-]{0,39}$/;

// The project name prefix of instances installed while the product was named
// Simplex; it marks an instance legacy-migration.ts has not converted yet.
export const LEGACY_PROJECT_PREFIX = "simplex-";

const DEFAULT_HOME_DIR_NAME = ".simplexai";
const DEFAULT_PREFERRED_WEB_PORT = 3000;

// Build-time flavor defines injected when bundling non-stable desktop builds.
// Unset in stable builds and tests so official defaults stay unchanged.
declare const __LINGER_DEFAULT_HOME_DIR__: string | null | undefined;
declare const __LINGER_PREFERRED_WEB_PORT__: number | null | undefined;
declare const __LINGER_TEAMHUB_MOBILE_LAN_ADDRESS__: string | null | undefined;
declare const __LINGER_TEAMHUB_SESSION_COOKIE_NAME__: string | null | undefined;
declare const __LINGER_ALLOW_LEGACY_MIGRATION__: boolean | null | undefined;

/** Default installation folder name under the user home (`.simplexai` for stable). */
export function defaultHomeDirName(): string {
  const configured =
    typeof __LINGER_DEFAULT_HOME_DIR__ === "undefined"
      ? undefined
      : __LINGER_DEFAULT_HOME_DIR__;
  return configured?.trim() || DEFAULT_HOME_DIR_NAME;
}

/** Preferred loopback Web port for a new installation (`3000` for stable). */
export function defaultPreferredWebPort(): number {
  const configured =
    typeof __LINGER_PREFERRED_WEB_PORT__ === "undefined"
      ? undefined
      : __LINGER_PREFERRED_WEB_PORT__;
  return typeof configured === "number" &&
    Number.isSafeInteger(configured) &&
    configured >= 1024 &&
    configured <= 65535
    ? configured
    : DEFAULT_PREFERRED_WEB_PORT;
}

/** Flavor override for TeamHub's Mobile LAN listener (`undefined` for stable). */
export function defaultTeamHubMobileLanAddress(): string | undefined {
  const configured =
    typeof __LINGER_TEAMHUB_MOBILE_LAN_ADDRESS__ === "undefined"
      ? undefined
      : __LINGER_TEAMHUB_MOBILE_LAN_ADDRESS__;
  const trimmed = configured?.trim();
  return trimmed ? trimmed : undefined;
}

/** Flavor override for TeamHub's session cookie name (`undefined` for stable). */
export function defaultTeamHubSessionCookieName(): string | undefined {
  const configured =
    typeof __LINGER_TEAMHUB_SESSION_COOKIE_NAME__ === "undefined"
      ? undefined
      : __LINGER_TEAMHUB_SESSION_COOKIE_NAME__;
  const trimmed = configured?.trim();
  return trimmed ? trimmed : undefined;
}

/** Whether legacy Simplex migration runs for this build (`true` for stable). */
export function legacyMigrationEnabled(): boolean {
  const configured =
    typeof __LINGER_ALLOW_LEGACY_MIGRATION__ === "undefined"
      ? undefined
      : __LINGER_ALLOW_LEGACY_MIGRATION__;
  return configured ?? true;
}

/** The installation home: LINGER_HOME, else ~/.simplexai (or flavor default). */
export function lingerHome(
  environment: NodeJS.ProcessEnv = process.env,
  userHome: string = homedir(),
): string {
  return path.resolve(
    environment.LINGER_HOME || path.join(userHome, defaultHomeDirName()),
  );
}

/**
 * An instance record from before the rename that Linger converts. One from a
 * Docker-mode install (mode "source" or "release") is left as it is: Linger
 * no longer runs it, says so when it is opened, and its compose project
 * name is what removes its containers.
 */
export function convertibleLegacyRecord(value: unknown): boolean {
  const { project, mode } = (value ?? {}) as {
    project?: unknown;
    mode?: unknown;
  };
  return (
    typeof project === "string" &&
    project.startsWith(LEGACY_PROJECT_PREFIX) &&
    mode !== "source" &&
    mode !== "release"
  );
}
/**
 * Whether an instance under `home` still carries the project name of an
 * install from before the rename, so legacy-migration.ts has work to do.
 * Reads only each instance's record, so the desktop can ask before it starts
 * the installer to migrate.
 */
export async function legacyMigrationPending(home: string): Promise<boolean> {
  const directory = path.join(home, "instances");
  const names = await readdir(directory).catch(
    (error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT" || error.code === "ENOTDIR") return [];
      throw error;
    },
  );
  for (const name of names) {
    if (!INSTANCE_NAME.test(name)) continue;
    const record = await readFile(
      path.join(directory, name, "instance.json"),
      "utf8",
    ).catch(() => undefined);
    if (record === undefined) continue;
    let value: unknown;
    try {
      value = JSON.parse(record);
    } catch {
      // A damaged record is not the migration's to judge; the installer
      // reports it when it reads the instance.
      continue;
    }
    if (convertibleLegacyRecord(value)) return true;
  }
  return false;
}
