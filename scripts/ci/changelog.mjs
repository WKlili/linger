// Validates docs/changelog/releases.json, emits the static client-consumable
// changelog.json feed, and renders GitHub Release Markdown notes from the same
// bilingual source of truth.
//
// Usage:
//   node scripts/ci/changelog.mjs validate [--file docs/changelog/releases.json] [--require-version 0.2.1] [--allow-base-version]
//   node scripts/ci/changelog.mjs build [--file docs/changelog/releases.json] --out <path> [--version 0.2.1] [--max-entries 20]
//   node scripts/ci/changelog.mjs render-notes [--file docs/changelog/releases.json] --version 0.2.1 [--out <path>] [--prerelease] [--beta]
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const scriptsCiDir = path.dirname(fileURLToPath(import.meta.url));
const defaultRepoRoot = path.resolve(scriptsCiDir, "../..");
export const DEFAULT_CHANGELOG_SOURCE = path.join(
  defaultRepoRoot,
  "docs/changelog/releases.json",
);

export const CHANGELOG_SCHEMA = 1;
export const CHANGELOG_ICONS = Object.freeze([
  "sparkles",
  "zap",
  "message",
  "cpu",
  "shield",
  "wrench",
  "layout",
  "plug",
]);

const ICON_SET = new Set(CHANGELOG_ICONS);
const VERSION_RE = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z][0-9A-Za-z.-]*))?$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function isValidIsoDate(value) {
  if (typeof value !== "string" || !DATE_RE.test(value)) return false;
  const parsed = new Date(`${value}T00:00:00Z`);
  return (
    !Number.isNaN(parsed.getTime()) && parsed.toISOString().startsWith(value)
  );
}

function isHttpsUrl(value) {
  if (typeof value !== "string") return false;
  try {
    return new URL(value).protocol === "https:";
  } catch {
    return false;
  }
}

export function compareSemver(a, b) {
  const ma = VERSION_RE.exec(a);
  const mb = VERSION_RE.exec(b);
  if (!ma || !mb) return a.localeCompare(b);
  for (let i = 1; i <= 3; i += 1) {
    const diff = Number(ma[i]) - Number(mb[i]);
    if (diff !== 0) return diff;
  }
  const pa = ma[4];
  const pb = mb[4];
  if (pa === pb) return 0;
  if (pa === undefined) return 1;
  if (pb === undefined) return -1;
  const aParts = pa.split(".");
  const bParts = pb.split(".");
  const len = Math.max(aParts.length, bParts.length);
  for (let i = 0; i < len; i += 1) {
    const x = aParts[i];
    const y = bParts[i];
    if (x === undefined) return -1;
    if (y === undefined) return 1;
    const xNum = /^\d+$/.test(x);
    const yNum = /^\d+$/.test(y);
    if (xNum && yNum) {
      const diff = Number(x) - Number(y);
      if (diff !== 0) return diff;
    } else if (xNum !== yNum) {
      return xNum ? -1 : 1;
    } else {
      const diff = x.localeCompare(y);
      if (diff !== 0) return diff;
    }
  }
  return 0;
}

export function baseSemverOf(version) {
  const match = VERSION_RE.exec(version);
  return match ? `${match[1]}.${match[2]}.${match[3]}` : version;
}

function validateLocaleBlock(block, label, errors) {
  if (!block || typeof block !== "object" || Array.isArray(block)) {
    errors.push(`${label} must be an object`);
    return;
  }
  if (
    typeof block.headline !== "string" ||
    block.headline.trim().length === 0
  ) {
    errors.push(`${label}.headline must be a non-empty string`);
  }
  if (
    !Array.isArray(block.highlights) ||
    block.highlights.length < 1 ||
    block.highlights.length > 3
  ) {
    errors.push(`${label}.highlights must contain 1 to 3 items`);
  } else {
    block.highlights.forEach((item, index) => {
      const prefix = `${label}.highlights[${index}]`;
      if (!item || typeof item !== "object" || Array.isArray(item)) {
        errors.push(`${prefix} must be an object`);
        return;
      }
      if (typeof item.icon !== "string" || !ICON_SET.has(item.icon)) {
        errors.push(
          `${prefix}.icon must be one of: ${CHANGELOG_ICONS.join(", ")}`,
        );
      }
      if (typeof item.title !== "string" || item.title.trim().length === 0) {
        errors.push(`${prefix}.title must be a non-empty string`);
      }
      if (
        typeof item.summary !== "string" ||
        item.summary.trim().length === 0
      ) {
        errors.push(`${prefix}.summary must be a non-empty string`);
      }
      if (item.image !== undefined && !isHttpsUrl(item.image)) {
        errors.push(`${prefix}.image must be a valid https:// URL`);
      }
    });
  }
  if (block.fixes !== undefined) {
    if (!Array.isArray(block.fixes) || block.fixes.length > 8) {
      errors.push(`${label}.fixes must be an array of at most 8 items`);
    } else {
      block.fixes.forEach((fix, index) => {
        if (typeof fix !== "string" || fix.trim().length === 0) {
          errors.push(`${label}.fixes[${index}] must be a non-empty string`);
        }
      });
    }
  }
}

export function validateChangelogData(data, options = {}) {
  const errors = [];
  if (!data || typeof data !== "object" || Array.isArray(data)) {
    return { valid: false, errors: ["changelog root must be a JSON object"] };
  }
  if (data.schema !== CHANGELOG_SCHEMA) {
    errors.push(`schema must be ${CHANGELOG_SCHEMA}`);
  }
  if (!Array.isArray(data.releases) || data.releases.length === 0) {
    errors.push("releases must be a non-empty array");
    return { valid: false, errors };
  }

  const seenVersions = new Set();
  data.releases.forEach((entry, index) => {
    const prefix = `releases[${index}]`;
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      errors.push(`${prefix} must be an object`);
      return;
    }
    if (typeof entry.version !== "string" || !VERSION_RE.test(entry.version)) {
      errors.push(`${prefix}.version must be a valid SemVer string`);
    } else if (seenVersions.has(entry.version)) {
      errors.push(`duplicate version entry: ${entry.version}`);
    } else {
      seenVersions.add(entry.version);
    }
    if (!isValidIsoDate(entry.publishedAt)) {
      errors.push(`${prefix}.publishedAt must be a valid YYYY-MM-DD date`);
    }
    validateLocaleBlock(entry.zh, `${prefix}.zh`, errors);
    validateLocaleBlock(entry.en, `${prefix}.en`, errors);
  });

  if (options.requireVersion) {
    const found = findReleaseEntry(data, options.requireVersion, {
      allowBaseVersion: options.allowBaseVersion === true,
    });
    if (!found) {
      errors.push(
        `missing changelog entry for version ${options.requireVersion} in docs/changelog/releases.json`,
      );
    }
  }

  return { valid: errors.length === 0, errors };
}

export function findReleaseEntry(
  data,
  version,
  { allowBaseVersion = false } = {},
) {
  if (!data || !Array.isArray(data.releases)) return null;
  const exact = data.releases.find((entry) => entry.version === version);
  if (exact) return exact;
  if (allowBaseVersion) {
    const base = baseSemverOf(version);
    if (base !== version) {
      return data.releases.find((entry) => entry.version === base) ?? null;
    }
  }
  return null;
}

export function buildChangelogFeed(
  data,
  {
    version = null,
    maxEntries = 20,
    generatedAt = new Date().toISOString(),
  } = {},
) {
  const check = validateChangelogData(data);
  if (!check.valid) {
    throw new Error(
      `Invalid changelog source:\n- ${check.errors.join("\n- ")}`,
    );
  }
  const sorted = [...data.releases].sort((a, b) =>
    compareSemver(b.version, a.version),
  );
  const filtered = version
    ? sorted.filter((entry) => {
        if (entry.version === version) return true;
        if (compareSemver(entry.version, version) <= 0) return true;
        // Include matching base entry for prerelease versions like 0.2.1-rc.1.
        return entry.version === baseSemverOf(version);
      })
    : sorted;
  const limit =
    Number.isInteger(maxEntries) && maxEntries > 0 ? maxEntries : 20;
  return {
    schema: CHANGELOG_SCHEMA,
    generatedAt,
    releases: filtered.slice(0, limit).map((entry) => ({
      version: entry.version,
      publishedAt: entry.publishedAt,
      zh: {
        headline: entry.zh.headline,
        highlights: entry.zh.highlights.map((h) => ({
          icon: h.icon,
          title: h.title,
          summary: h.summary,
          ...(h.image ? { image: h.image } : {}),
        })),
        fixes: entry.zh.fixes ?? [],
      },
      en: {
        headline: entry.en.headline,
        highlights: entry.en.highlights.map((h) => ({
          icon: h.icon,
          title: h.title,
          summary: h.summary,
          ...(h.image ? { image: h.image } : {}),
        })),
        fixes: entry.en.fixes ?? [],
      },
    })),
  };
}

export function renderReleaseNotes(
  data,
  {
    version,
    prerelease = false,
    beta = true,
    allowBaseVersion = true,
    fallbackSha = null,
  } = {},
) {
  if (!version || !VERSION_RE.test(version)) {
    throw new Error(`Invalid version: ${version}`);
  }
  const check = validateChangelogData(data);
  if (!check.valid) {
    throw new Error(
      `Invalid changelog source:\n- ${check.errors.join("\n- ")}`,
    );
  }
  const entry = findReleaseEntry(data, version, { allowBaseVersion });
  const lines = [];
  if (prerelease) {
    lines.push(`> **Prerelease** for testing, not for general use.`, "");
  } else if (beta) {
    lines.push(
      `> **Beta release**: Linger Desktop ${version} is in active Beta.`,
      "",
    );
  }

  if (!entry) {
    lines.push(
      `Linger ${version}${fallbackSha ? ` (built from \`${fallbackSha.slice(0, 12)}\`)` : ""}.`,
      "",
      "Verify downloads against `SHA256SUMS.txt`.",
      "",
    );
    return lines.join("\n");
  }

  lines.push(`## ${entry.en.headline}`, "");
  lines.push("### Highlights", "");
  for (const h of entry.en.highlights) {
    lines.push(`- **${h.title}**: ${h.summary}`);
  }
  if (entry.en.fixes?.length) {
    lines.push("", "### Fixes", "");
    for (const fix of entry.en.fixes) {
      lines.push(`- ${fix}`);
    }
  }

  lines.push("", "---", "", `## ${entry.zh.headline}`, "");
  for (const h of entry.zh.highlights) {
    lines.push(`- **${h.title}**：${h.summary}`);
  }
  if (entry.zh.fixes?.length) {
    lines.push("");
    for (const fix of entry.zh.fixes) {
      lines.push(`- ${fix}`);
    }
  }

  lines.push(
    "",
    "---",
    "",
    "### Mobile app (Beta)",
    "",
    "- **iOS (TestFlight)**: [Join TestFlight Beta](https://testflight.apple.com/join/vgz851MA)",
    "- **Android (APK)**: [Linger-android-latest.apk](https://github.com/simplexai-labs/linger/releases/download/mobile-latest/Linger-android-latest.apk) ([SHA256SUMS.txt](https://github.com/simplexai-labs/linger/releases/download/mobile-latest/SHA256SUMS.txt))",
    "",
    "Verify downloads against `SHA256SUMS.txt`.",
    "",
  );
  return lines.join("\n");
}

async function runCli(argv) {
  const [command, ...rest] = argv;
  const flag = (name) => {
    const idx = rest.indexOf(name);
    return idx >= 0 ? rest[idx + 1] : undefined;
  };
  const has = (name) => rest.includes(name);
  const filePath = path.resolve(flag("--file") ?? DEFAULT_CHANGELOG_SOURCE);

  const raw = await readFile(filePath, "utf8");
  const data = JSON.parse(raw);

  if (command === "validate") {
    const requireVersion = flag("--require-version");
    const allowBaseVersion = has("--allow-base-version");
    const result = validateChangelogData(data, {
      ...(requireVersion ? { requireVersion } : {}),
      allowBaseVersion,
    });
    if (!result.valid) {
      process.stderr.write(
        `changelog validation failed (${filePath}):\n- ${result.errors.join("\n- ")}\n`,
      );
      process.exit(1);
    }
    process.stdout.write(
      `changelog: valid (${data.releases.length} release(s)${requireVersion ? `, includes ${requireVersion}` : ""})\n`,
    );
    return;
  }

  if (command === "build") {
    const outPath = flag("--out");
    if (!outPath) throw new Error("build requires --out <path>");
    const version = flag("--version") ?? null;
    const maxEntries = flag("--max-entries")
      ? Number(flag("--max-entries"))
      : 20;
    const feed = buildChangelogFeed(data, { version, maxEntries });
    const absOut = path.resolve(outPath);
    await mkdir(path.dirname(absOut), { recursive: true });
    await writeFile(absOut, `${JSON.stringify(feed, null, 2)}\n`, "utf8");
    process.stdout.write(
      `changelog: wrote ${absOut} (${feed.releases.length} release(s))\n`,
    );
    return;
  }

  if (command === "render-notes") {
    const version = flag("--version");
    if (!version) throw new Error("render-notes requires --version <semver>");
    const markdown = renderReleaseNotes(data, {
      version,
      prerelease: has("--prerelease") || version.includes("-"),
      beta: !has("--no-beta"),
      allowBaseVersion: !has("--exact-version"),
      fallbackSha: flag("--sha") ?? null,
    });
    const outPath = flag("--out");
    if (outPath) {
      const absOut = path.resolve(outPath);
      await mkdir(path.dirname(absOut), { recursive: true });
      await writeFile(absOut, markdown, "utf8");
      process.stdout.write(`changelog: wrote notes to ${absOut}\n`);
    } else {
      process.stdout.write(markdown);
    }
    return;
  }

  throw new Error(
    `Unknown command: ${command ?? "(none)"}. Use validate, build, or render-notes.`,
  );
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  runCli(process.argv.slice(2)).catch((error) => {
    process.stderr.write(
      `changelog: ${error instanceof Error ? error.message : String(error)}\n`,
    );
    process.exit(1);
  });
}
