import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import {
  buildChangelogFeed,
  type ChangelogSourceFile,
} from "../../../../scripts/ci/changelog.mjs";
import { loadBundledChangelog } from "../../scripts/build-steps.mjs";
import type { DesktopChangelogFeed } from "../shared/api.js";
import { ChangelogClient, parseChangelogFeed } from "./changelog.js";
import { changelogFeedUrls, DEFAULT_FEED_URL } from "./update-manifest.js";

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    await rm(tempDirs.pop()!, { recursive: true, force: true });
  }
});

const SAMPLE_FEED: DesktopChangelogFeed = {
  schema: 1,
  generatedAt: "2026-12-01T10:00:00Z",
  releases: [
    {
      version: "0.1.17",
      publishedAt: "2026-12-01",
      zh: {
        headline: "Web UI & Service Refresh",
        highlights: [
          {
            icon: "sparkles",
            title: "Faster startup",
            summary: "Reduced cold start latency.",
          },
        ],
        fixes: ["Fixed reconnect flicker"],
      },
      en: {
        headline: "Web UI & Service Refresh",
        highlights: [
          {
            icon: "sparkles",
            title: "Faster startup",
            summary: "Reduced cold start latency.",
          },
        ],
        fixes: ["Fixed reconnect flicker"],
      },
    },
  ],
};

describe("ChangelogClient", () => {
  it("resolves GitHub Releases and CDN changelog candidate URLs in priority order", () => {
    const ghStable = changelogFeedUrls(DEFAULT_FEED_URL, "stable");
    expect(ghStable.map((u) => u.toString())).toEqual([
      "https://github.com/simplexai-labs/linger/releases/latest/download/changelog.json",
    ]);

    const gh = changelogFeedUrls(DEFAULT_FEED_URL, "beta");
    expect(gh.map((u) => u.toString())).toEqual([
      "https://github.com/simplexai-labs/linger/releases/download/channel-beta/changelog.json",
      "https://github.com/simplexai-labs/linger/releases/latest/download/changelog.json",
    ]);

    const cdn = changelogFeedUrls("https://cdn.example.com/linger", "stable");
    expect(cdn.map((u) => u.toString())).toEqual([
      "https://cdn.example.com/linger/channels/stable/changelog.json",
      "https://cdn.example.com/linger/changelog.json",
    ]);
  });

  it("parses the real repository docs/changelog/releases.json via buildChangelogFeed and loadBundledChangelog", async () => {
    const desktopDir = path.resolve(import.meta.dirname, "../..");
    const sourcePath = path.resolve(
      desktopDir,
      "../../docs/changelog/releases.json",
    );
    const raw = JSON.parse(
      await readFile(sourcePath, "utf8"),
    ) as ChangelogSourceFile;
    const built = buildChangelogFeed(raw);
    expect(built.releases.length).toBeGreaterThan(0);
    const latestVersion = built.releases[0]!.version;
    const parsed = parseChangelogFeed(built);
    expect(parsed).not.toBeNull();
    expect(parsed?.releases.some((r) => r.version === latestVersion)).toBe(
      true,
    );

    const bundled = loadBundledChangelog(desktopDir, latestVersion);
    expect(parseChangelogFeed(bundled)).not.toBeNull();
  });

  it("rejects feeds with unknown icons or non-https highlight image URLs", () => {
    expect(parseChangelogFeed(SAMPLE_FEED)).toEqual(SAMPLE_FEED);
    const badIcon = structuredClone(SAMPLE_FEED);
    (badIcon.releases[0]!.en.highlights[0] as { icon: string }).icon =
      "invalid-icon";
    expect(parseChangelogFeed(badIcon)).toBeNull();

    const badImage = structuredClone(SAMPLE_FEED);
    (badImage.releases[0]!.en.highlights[0] as { image?: string }).image =
      "javascript:alert(1)";
    expect(parseChangelogFeed(badImage)).toBeNull();
  });

  it("fetches from primary channel URL, falls back to latest, and caches to disk", async () => {
    const dir = await makeTempDir("linger-changelog-");
    const cacheFile = path.join(dir, "changelog-cache.json");
    const calls: string[] = [];
    const mockFetch = vi.fn(async (input: string | URL | Request) => {
      const url = input.toString();
      calls.push(url);
      if (url.includes("channel-beta")) {
        return new Response("not found", { status: 404 });
      }
      return new Response(JSON.stringify(SAMPLE_FEED), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as unknown as typeof fetch;

    const client = new ChangelogClient({
      cacheFile,
      fetch: mockFetch,
    });
    const feed = await client.getChangelog({
      feedUrl: DEFAULT_FEED_URL,
      channel: "beta",
    });
    expect(feed).toEqual(SAMPLE_FEED);
    expect(calls).toEqual([
      "https://github.com/simplexai-labs/linger/releases/download/channel-beta/changelog.json",
      "https://github.com/simplexai-labs/linger/releases/latest/download/changelog.json",
    ]);

    const cached = JSON.parse(
      await readFile(cacheFile, "utf8"),
    ) as DesktopChangelogFeed;
    expect(cached.releases[0]?.version).toBe("0.1.17");
  });

  it("falls back to whichever offline source (disk cache vs bundled) has the newer release", async () => {
    const dir = await makeTempDir("linger-changelog-offline-");
    const cacheFile = path.join(dir, "changelog-cache.json");
    const failingFetch = vi.fn(async () => {
      throw new Error("network offline");
    }) as unknown as typeof fetch;

    const bundledClient = new ChangelogClient({
      cacheFile,
      bundled: SAMPLE_FEED,
      fetch: failingFetch,
    });
    expect(
      await bundledClient.getChangelog({
        feedUrl: DEFAULT_FEED_URL,
        channel: "stable",
      }),
    ).toEqual(SAMPLE_FEED);

    // When disk cache is newer than bundled snapshot, prefers disk cache.
    const newerCachedFeed: DesktopChangelogFeed = {
      ...SAMPLE_FEED,
      releases: [{ ...SAMPLE_FEED.releases[0]!, version: "0.1.18" }],
    };
    await writeFile(cacheFile, JSON.stringify(newerCachedFeed), "utf8");
    expect(
      await bundledClient.getChangelog({
        feedUrl: DEFAULT_FEED_URL,
        channel: "stable",
      }),
    ).toEqual(newerCachedFeed);

    // After upgrading Desktop, a newer bundled snapshot wins over a stale disk cache.
    const staleCachedFeed: DesktopChangelogFeed = {
      ...SAMPLE_FEED,
      releases: [{ ...SAMPLE_FEED.releases[0]!, version: "0.1.16" }],
    };
    await writeFile(cacheFile, JSON.stringify(staleCachedFeed), "utf8");
    expect(
      await bundledClient.getChangelog({
        feedUrl: DEFAULT_FEED_URL,
        channel: "stable",
      }),
    ).toEqual(SAMPLE_FEED);
  });

  it("rejects oversized remote responses and post-redirect HTTP downgrades", async () => {
    const dir = await makeTempDir("linger-changelog-guards-");
    const cacheFile = path.join(dir, "changelog-cache.json");

    // 1. Oversized payload exceeding maxBytes is rejected and falls back cleanly.
    const hugeFetch = vi.fn(async () => {
      return new Response(JSON.stringify(SAMPLE_FEED), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as unknown as typeof fetch;
    const cappedClient = new ChangelogClient({
      cacheFile,
      bundled: SAMPLE_FEED,
      fetch: hugeFetch,
      maxBytes: 64,
      allowLoopback: () => false,
    });
    expect(
      await cappedClient.getChangelog({
        feedUrl: DEFAULT_FEED_URL,
        channel: "stable",
      }),
    ).toEqual(SAMPLE_FEED);

    // 2. Redirect to plain HTTP is rejected even if body is valid JSON.
    const downgradedFetch = vi.fn(async () => {
      const res = new Response(JSON.stringify(SAMPLE_FEED), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
      Object.defineProperty(res, "url", {
        value: "http://evil.example.com/changelog.json",
      });
      return res;
    }) as unknown as typeof fetch;
    const strictClient = new ChangelogClient({
      cacheFile,
      fetch: downgradedFetch,
      allowLoopback: () => false,
    });
    expect(
      await strictClient.getChangelog({
        feedUrl: DEFAULT_FEED_URL,
        channel: "stable",
      }),
    ).toBeNull();
  });

  it("does not let a stale remote channel feed override a newer bundled snapshot", async () => {
    const dir = await makeTempDir("linger-changelog-stale-remote-");
    const cacheFile = path.join(dir, "changelog-cache.json");
    const staleChannelFeed: DesktopChangelogFeed = {
      ...SAMPLE_FEED,
      releases: [{ ...SAMPLE_FEED.releases[0]!, version: "0.1.16" }],
    };
    const latestDesktopFeed: DesktopChangelogFeed = {
      ...SAMPLE_FEED,
      releases: [{ ...SAMPLE_FEED.releases[0]!, version: "0.1.18" }],
    };

    // 1. Primary prerelease channel returns older 0.1.16 while bundled is 0.1.17 -> falls
    //    through to latest/download/changelog.json and caches the newer 0.1.18.
    const calls: string[] = [];
    const fallbackFetch = vi.fn(async (input: string | URL | Request) => {
      const url = input.toString();
      calls.push(url);
      const body = url.includes("channel-beta")
        ? staleChannelFeed
        : latestDesktopFeed;
      return new Response(JSON.stringify(body), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as unknown as typeof fetch;

    const clientWithFallback = new ChangelogClient({
      cacheFile,
      bundled: SAMPLE_FEED,
      fetch: fallbackFetch,
    });
    expect(
      await clientWithFallback.getChangelog({
        feedUrl: DEFAULT_FEED_URL,
        channel: "beta",
      }),
    ).toEqual(latestDesktopFeed);
    expect(calls).toHaveLength(2);
    expect(
      (JSON.parse(await readFile(cacheFile, "utf8")) as DesktopChangelogFeed)
        .releases[0]?.version,
    ).toBe("0.1.18");

    // 2. If fallback also fails (404), keeps newer bundled snapshot without
    //    overwriting disk cache with the stale 0.1.16 channel feed.
    const cacheFile2 = path.join(dir, "changelog-cache-2.json");
    const staleOnlyFetch = vi.fn(async (input: string | URL | Request) => {
      if (input.toString().includes("channel-beta")) {
        return new Response(JSON.stringify(staleChannelFeed), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response("not found", { status: 404 });
    }) as unknown as typeof fetch;

    const clientBundledWins = new ChangelogClient({
      cacheFile: cacheFile2,
      bundled: SAMPLE_FEED,
      fetch: staleOnlyFetch,
    });
    expect(
      await clientBundledWins.getChangelog({
        feedUrl: DEFAULT_FEED_URL,
        channel: "beta",
      }),
    ).toEqual(SAMPLE_FEED);
    await expect(readFile(cacheFile2, "utf8")).rejects.toThrow();
  });
});
