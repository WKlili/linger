import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import {
  CHANGELOG_ICONS,
  DEFAULT_CHANGELOG_SOURCE,
  buildChangelogFeed,
  compareSemver,
  renderReleaseNotes,
  validateChangelogData,
  type ChangelogSourceFile,
} from "./changelog.mjs";

const tempDirs: string[] = [];
const scriptPath = path.join(process.cwd(), "scripts/ci/changelog.mjs");

function makeTempDir() {
  const dir = mkdtempSync(path.join(tmpdir(), "linger-changelog-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

const sampleData: ChangelogSourceFile = {
  schema: 1,
  releases: [
    {
      version: "0.2.2",
      publishedAt: "2026-12-05",
      zh: {
        headline: "v0.2.2 headline",
        highlights: [
          {
            icon: "sparkles",
            title: "Highlight A",
            summary: "Summary A",
          },
        ],
        fixes: ["Fix A"],
      },
      en: {
        headline: "Faster page refresh",
        highlights: [
          {
            icon: "sparkles",
            title: "Instant web refresh",
            summary: "Web updates apply without restarting local services.",
          },
        ],
        fixes: ["Fixed copy button feedback"],
      },
    },
    {
      version: "0.2.1",
      publishedAt: "2026-12-03",
      zh: {
        headline: "v0.2.1 headline",
        highlights: [
          {
            icon: "zap",
            title: "Highlight B",
            summary: "Summary B",
            image: "https://cdn.example.com/linger/0.2.1.png",
          },
        ],
        fixes: [],
      },
      en: {
        headline: "Incremental service updates",
        highlights: [
          {
            icon: "zap",
            title: "Modular backend updates",
            summary: "Only changed service modules are downloaded.",
            image: "https://cdn.example.com/linger/0.2.1.png",
          },
        ],
        fixes: [],
      },
    },
  ],
};

describe("scripts/ci/changelog.mjs", () => {
  it("validates the repository docs/changelog/releases.json", () => {
    const raw = JSON.parse(readFileSync(DEFAULT_CHANGELOG_SOURCE, "utf8"));
    const result = validateChangelogData(raw);
    expect(result).toEqual({ valid: true, errors: [] });
  });

  it("rejects unknown icons, duplicate versions, non-https images, and missing required versions", () => {
    expect(CHANGELOG_ICONS).toContain("sparkles");
    const broken = structuredClone(sampleData) as unknown as {
      schema: number;
      releases: Array<Record<string, unknown>>;
    };
    broken.releases[0]!.version = "0.2.1";
    broken.releases[0]!.publishedAt = "2026-02-30";
    (
      broken.releases[0]!.en as { highlights: Array<Record<string, unknown>> }
    ).highlights[0]!.icon = "unknown-icon";
    (
      broken.releases[0]!.en as { highlights: Array<Record<string, unknown>> }
    ).highlights[0]!.image = "http://insecure.example.com/x.png";

    const result = validateChangelogData(broken, { requireVersion: "0.9.0" });
    expect(result.valid).toBe(false);
    expect(result.errors.join("\n")).toContain("duplicate version");
    expect(result.errors.join("\n")).toContain("YYYY-MM-DD");
    expect(result.errors.join("\n")).toContain("icon must be one of");
    expect(result.errors.join("\n")).toContain("https://");
    expect(result.errors.join("\n")).toContain("missing changelog entry");
  });

  it("supports prerelease base-version matching when allowBaseVersion is enabled", () => {
    expect(
      validateChangelogData(sampleData, {
        requireVersion: "0.2.2-beta.1",
        allowBaseVersion: false,
      }).valid,
    ).toBe(false);
    expect(
      validateChangelogData(sampleData, {
        requireVersion: "0.2.2-beta.1",
        allowBaseVersion: true,
      }).valid,
    ).toBe(true);
  });

  it("orders SemVer cleanly and filters future entries during feed build", () => {
    expect(compareSemver("0.2.2", "0.2.1")).toBeGreaterThan(0);
    expect(compareSemver("0.2.2", "0.2.2-rc.1")).toBeGreaterThan(0);
    expect(compareSemver("0.2.2-rc.2", "0.2.2-rc.1")).toBeGreaterThan(0);

    const feed = buildChangelogFeed(sampleData, {
      version: "0.2.1",
      maxEntries: 10,
      generatedAt: "2026-12-03T00:00:00.000Z",
    });
    expect(feed.schema).toBe(1);
    expect(feed.releases.map((r) => r.version)).toEqual(["0.2.1"]);
  });

  it("renders markdown release notes and runs CLI subcommands cleanly", () => {
    const dir = makeTempDir();
    const src = path.join(dir, "releases.json");
    const outFeed = path.join(dir, "changelog.json");
    const outNotes = path.join(dir, "notes.md");
    writeFileSync(src, JSON.stringify(sampleData, null, 2));

    const validateRun = spawnSync(
      process.execPath,
      [scriptPath, "validate", "--file", src, "--require-version", "0.2.2"],
      { encoding: "utf8" },
    );
    expect(validateRun.status).toBe(0);

    const buildRun = spawnSync(
      process.execPath,
      [
        scriptPath,
        "build",
        "--file",
        src,
        "--version",
        "0.2.2",
        "--out",
        outFeed,
      ],
      { encoding: "utf8" },
    );
    expect(buildRun.status).toBe(0);
    const built = JSON.parse(readFileSync(outFeed, "utf8")) as {
      releases: Array<{ version: string }>;
    };
    expect(built.releases.map((r) => r.version)).toEqual(["0.2.2", "0.2.1"]);

    const notesRun = spawnSync(
      process.execPath,
      [
        scriptPath,
        "render-notes",
        "--file",
        src,
        "--version",
        "0.2.2",
        "--out",
        outNotes,
      ],
      { encoding: "utf8" },
    );
    expect(notesRun.status).toBe(0);
    const notes = readFileSync(outNotes, "utf8");
    expect(notes).toContain("Faster page refresh");
    expect(notes).toContain("Instant web refresh");
    expect(notes).toContain("Fixed copy button feedback");
    expect(notes).toContain("https://testflight.apple.com/join/vgz851MA");
    expect(notes).toContain(
      "https://github.com/simplexai-labs/linger/releases/download/mobile-latest/Linger-android-latest.apk",
    );
    expect(notes).toContain("SHA256SUMS.txt");

    const preNotes = renderReleaseNotes(sampleData, {
      version: "0.2.2-beta.1",
      prerelease: true,
    });
    expect(preNotes).toContain("Prerelease");
    expect(preNotes).toContain("Faster page refresh");
  });
});
