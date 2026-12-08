// Resolves LINGER_FLAVOR against apps/desktop/flavors.json at build time.
// Stable is the implicit default with empty overrides so code defaults remain
// the single source of truth for official releases.
import { createPublicKey } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";

const DEFAULT_FLAVOR = "stable";
const PUBLIC_KEY_PEM_RE =
  /-----BEGIN PUBLIC KEY-----[\s\S]+?-----END PUBLIC KEY-----/;

export function normalizeHttpsFeedUrl(raw, label = "DESKTOP_UPDATE_FEED_URL") {
  const trimmed = typeof raw === "string" ? raw.trim() : "";
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch (error) {
    throw new Error(`${label} must be a valid https URL (got "${trimmed}")`, {
      cause: error,
    });
  }
  if (parsed.protocol !== "https:") {
    throw new Error(`${label} must use https:// (got "${trimmed}")`);
  }
  if (parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw new Error(
      `${label} must not contain credentials, query parameters, or fragments`,
    );
  }
  return parsed.toString().replace(/\/+$/, "");
}

function normalizeEd25519PublicKey(pem, label) {
  let key;
  try {
    key = createPublicKey(pem);
  } catch (error) {
    throw new Error(
      `${label} is not a valid PEM public key: ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    );
  }
  if (key.asymmetricKeyType !== "ed25519") {
    throw new Error(
      `${label} must be an Ed25519 public key (got ${key.asymmetricKeyType ?? "unknown"})`,
    );
  }
  return key.export({ type: "spki", format: "pem" }).toString().trim();
}

export function readStableUpdatePublicKey(desktopDir) {
  const source = readFileSync(
    path.join(desktopDir, "src/main/update-manifest.ts"),
    "utf8",
  );
  const match = PUBLIC_KEY_PEM_RE.exec(source);
  if (!match) {
    throw new Error(
      "Could not locate stable UPDATE_PUBLIC_KEY in src/main/update-manifest.ts",
    );
  }
  return normalizeEd25519PublicKey(
    match[0],
    "src/main/update-manifest.ts UPDATE_PUBLIC_KEY",
  );
}

export function resolveBuildUpdatePublicKey(
  desktopDir,
  flavor,
  env = process.env,
) {
  if (!flavor || flavor.id === DEFAULT_FLAVOR) {
    return null;
  }
  const configured =
    env.DESKTOP_UPDATE_PUBLIC_KEY_PEM?.trim() ||
    (typeof flavor.overrides?.release?.updatePublicKey === "string"
      ? flavor.overrides.release.updatePublicKey.trim()
      : "");
  if (!configured) {
    if (env.DESKTOP_REQUIRE_UPDATE_PUBLIC_KEY === "true") {
      throw new Error(
        `DESKTOP_UPDATE_PUBLIC_KEY_PEM is required for ${flavor.id} release builds`,
      );
    }
    return null;
  }
  const normalized = normalizeEd25519PublicKey(
    configured,
    `${flavor.id} update public key`,
  );
  const stableKey = readStableUpdatePublicKey(desktopDir);
  if (normalized === stableKey) {
    throw new Error(
      `Flavor "${flavor.id}" cannot reuse the stable release update public key`,
    );
  }
  return normalized;
}

export function readFlavorsTable(desktopDir) {
  const file = path.join(desktopDir, "flavors.json");
  const parsed = JSON.parse(readFileSync(file, "utf8"));
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`${file} must be a JSON object keyed by flavor name`);
  }
  return parsed;
}

export function resolveBuildFlavor(
  desktopDir,
  rawFlavor = process.env.LINGER_FLAVOR,
  env = process.env,
) {
  const name = rawFlavor?.trim() || DEFAULT_FLAVOR;
  const feedOverride = env?.DESKTOP_UPDATE_FEED_URL?.trim() || "";
  if (name === DEFAULT_FLAVOR) {
    if (feedOverride) {
      throw new Error(
        "DESKTOP_UPDATE_FEED_URL is only supported for non-stable flavors",
      );
    }
    return { id: DEFAULT_FLAVOR, overrides: null };
  }
  const table = readFlavorsTable(desktopDir);
  if (!Object.prototype.hasOwnProperty.call(table, name)) {
    const known = [DEFAULT_FLAVOR, ...Object.keys(table).sort()].join(", ");
    throw new Error(
      `Unknown LINGER_FLAVOR "${name}"; expected one of: ${known}`,
    );
  }
  const overrides = table[name];
  if (!overrides || typeof overrides !== "object" || Array.isArray(overrides)) {
    throw new Error(`Invalid flavor entry "${name}" in flavors.json`);
  }
  if (!feedOverride) {
    return { id: name, overrides };
  }
  const normalizedFeed = normalizeHttpsFeedUrl(
    feedOverride,
    "DESKTOP_UPDATE_FEED_URL",
  );
  return {
    id: name,
    overrides: {
      ...overrides,
      release: {
        ...(overrides.release && typeof overrides.release === "object"
          ? overrides.release
          : {}),
        feedUrl: normalizedFeed,
        downloadPageUrl: `${normalizedFeed}/`,
      },
    },
  };
}

export function localInstallationFlavorDefines(flavor) {
  const overrides = flavor?.overrides ?? null;
  return {
    __LINGER_DEFAULT_HOME_DIR__: JSON.stringify(
      overrides?.defaultHomeDirName ?? null,
    ),
    __LINGER_PREFERRED_WEB_PORT__: JSON.stringify(
      overrides?.preferredWebPort ?? null,
    ),
    __LINGER_TEAMHUB_MOBILE_LAN_ADDRESS__: JSON.stringify(
      overrides?.mobileLanAddress ?? null,
    ),
    __LINGER_TEAMHUB_SESSION_COOKIE_NAME__: JSON.stringify(
      overrides?.sessionCookieName ?? null,
    ),
    __LINGER_ALLOW_LEGACY_MIGRATION__: JSON.stringify(
      overrides?.allowLegacyMigration ?? null,
    ),
  };
}

export function desktopFlavorDefines(flavor) {
  return {
    __DESKTOP_FLAVOR_ID__: JSON.stringify(flavor.id),
    __DESKTOP_FLAVOR_OVERRIDES__: JSON.stringify(flavor.overrides),
    ...localInstallationFlavorDefines(flavor),
  };
}
