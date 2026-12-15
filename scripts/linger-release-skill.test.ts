import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import {
  classifyChangedFiles,
  computeNextPatchVersion,
  evaluateReleasePlan,
  formatReleasePlan,
  hasDestructiveSql,
  parseArgs,
  parseReleaseTag,
  validateProposedVersion,
} from "../.agents/skills/linger-release/scripts/check-release-plan.mjs";

const REPO_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
);
const SCRIPT_PATH = path.join(
  REPO_ROOT,
  ".agents/skills/linger-release/scripts/check-release-plan.mjs",
);

describe("linger-release skill: classifyChangedFiles", () => {
  it("requires full desktop shell when Electron src, packaging, distribution, resources, or .node-version change", () => {
    const res = classifyChangedFiles([
      "apps/desktop/src/main/updater.ts",
      "apps/desktop/packaging/win/installer.nsi",
      "apps/desktop/distribution/darwin-arm64.json",
      "apps/desktop/resources/icon.icns",
      "apps/desktop/package.json",
      ".node-version",
    ]);
    expect(res.shellRequired).toEqual([
      "apps/desktop/src/main/updater.ts",
      "apps/desktop/packaging/win/installer.nsi",
      "apps/desktop/distribution/darwin-arm64.json",
      "apps/desktop/resources/icon.icns",
      "apps/desktop/package.json",
      ".node-version",
    ]);
    expect(res.appBundles["node-native-deps"]).toEqual([".node-version"]);
  });

  it("requires full desktop shell for bundled Computer Tools, installer, @linger/local-installation, and source skeleton", () => {
    const shellFiles = [
      "apps/computer/scripts/bundle-computer-tools.mjs",
      "apps/computer/tools/pi-mcp.mjs",
      "apps/computer/assets/cursor-themes/default/cursor.png",
      "apps/computer/local-daemon/cmd/linger-pi-launcher/main.go",
      "patches/playwright-core@1.66.0-alpha-2026-11-18.patch",
      "scripts/computer-tool-bundle.mjs",
      "scripts/local-computer-node-distributions.mjs",
      "scripts/prepare-local-computer-release.mjs",
      "apps/linger-installer/src/main.ts",
      "apps/linger-installer/src/server/server.ts",
      "packages/local-installation/src/native-source.ts",
      "scripts/prepare-source-archive.mjs",
      "scripts/source-native.mjs",
    ];
    const res = classifyChangedFiles(shellFiles);
    expect(res.shellRequired).toEqual(shellFiles);
  });

  it("keeps packages/local-installation/src/v2-esm-resolve.mjs and apps/teamhub/go.mod under 2+1 backend", () => {
    const res = classifyChangedFiles([
      "packages/local-installation/src/v2-esm-resolve.mjs",
      "apps/teamhub/go.mod",
    ]);
    expect(res.shellRequired).toEqual([]);
    expect(res.appBundles.backend).toEqual([
      "packages/local-installation/src/v2-esm-resolve.mjs",
      "apps/teamhub/go.mod",
    ]);
  });

  it("ignores tests and docs across both desktop shell and 2+1 app-bundle paths", () => {
    const res = classifyChangedFiles([
      "apps/desktop/src/main/updater.test.ts",
      "apps/desktop/packaging/native_bundle_test.py",
      "apps/desktop/packaging/mac/test_sign.py",
      "apps/desktop/AGENTS.md",
      "apps/desktop/README.md",
      "apps/desktop/scripts/build-steps.d.mts",
      "apps/web/src/features/wiki/AGENTS.md",
      "apps/computer/local-daemon/README.md",
      "apps/computer/local-daemon/internal/linger/localtools/local_linux_guard_test.py",
      "docs/desktop-release.md",
    ]);
    expect(res.shellRequired).toEqual([]);
    expect(res.appBundles.web).toEqual([]);
    expect(res.appBundles.backend).toEqual([]);
    expect(res.appBundles["node-native-deps"]).toEqual([]);
  });

  it("classifies pure web changes into 2+1 web bundle only", () => {
    const res = classifyChangedFiles([
      "apps/web/src/features/settings/account-settings-page.tsx",
      "apps/web/src/features/settings/account-settings-page.test.tsx",
    ]);
    expect(res.shellRequired).toEqual([]);
    expect(res.appBundles.web).toEqual([
      "apps/web/src/features/settings/account-settings-page.tsx",
    ]);
    expect(res.appBundles.backend).toEqual([]);
    expect(res.appBundles["node-native-deps"]).toEqual([]);
  });

  it("classifies pure backend and migration changes into 2+1 backend bundle only", () => {
    const res = classifyChangedFiles([
      "apps/teamhub/internal/service/room.go",
      "apps/teamhub/internal/service/room_test.go",
      "apps/teamhub/migrations/00999_add_room_note.sql",
      "apps/node-services/src/index.ts",
    ]);
    expect(res.shellRequired).toEqual([]);
    expect(res.appBundles.web).toEqual([]);
    expect(res.appBundles.backend).toEqual([
      "apps/teamhub/internal/service/room.go",
      "apps/teamhub/migrations/00999_add_room_note.sql",
      "apps/node-services/src/index.ts",
    ]);
    expect(res.migrations).toEqual([
      "apps/teamhub/migrations/00999_add_room_note.sql",
    ]);
  });

  it("respects nativeDepsLockChanged when pnpm-lock.yaml changes", () => {
    const unchanged = classifyChangedFiles(["pnpm-lock.yaml"], {
      nativeDepsLockChanged: false,
    });
    expect(unchanged.appBundles["node-native-deps"]).toEqual([]);

    const changed = classifyChangedFiles(["pnpm-lock.yaml"], {
      nativeDepsLockChanged: true,
    });
    expect(changed.appBundles["node-native-deps"]).toEqual(["pnpm-lock.yaml"]);
  });

  it("treats workflow scripts as advisory rather than forcing desktop mode", () => {
    const res = classifyChangedFiles([
      ".github/workflows/desktop-release.yml",
      "scripts/ci/desktop-release.sh",
    ]);
    expect(res.shellRequired).toEqual([]);
    expect(res.shellAdvisory).toEqual([
      ".github/workflows/desktop-release.yml",
      "scripts/ci/desktop-release.sh",
    ]);
  });
});

describe("linger-release skill: versioning policy", () => {
  it("parses desktop-v* and app-v* tags and ignores unrelated tags", () => {
    expect(parseReleaseTag("desktop-v0.2.2")).toEqual({
      kind: "desktop",
      tag: "desktop-v0.2.2",
      version: "0.2.2",
      prerelease: false,
    });
    expect(parseReleaseTag("app-v0.2.3-rc.1")).toEqual({
      kind: "app",
      tag: "app-v0.2.3-rc.1",
      version: "0.2.3-rc.1",
      prerelease: true,
    });
    expect(parseReleaseTag("cli-v0.2.2")).toBeNull();
    expect(parseReleaseTag("desktop-vbad")).toBeNull();
  });

  it("computes the next globally monotonic patch and ignores prereleases", () => {
    expect(computeNextPatchVersion(["0.2.2"])).toBe("0.2.3");
    expect(computeNextPatchVersion(["0.2.2", "0.2.3", "0.2.4-rc.1"])).toBe(
      "0.2.4",
    );
    expect(computeNextPatchVersion(["0.2.9", "0.2.10"])).toBe("0.2.11");
    expect(computeNextPatchVersion([])).toBe("0.1.0");
  });

  it("rejects reusing the same X.Y.Z or downgrading across desktop-v* and app-v*", () => {
    const occupied = ["0.2.1", "0.2.2", "0.2.3"];
    expect(() => validateProposedVersion("0.2.3", occupied)).toThrow(
      /already used/i,
    );
    expect(() => validateProposedVersion("0.2.2", occupied)).toThrow(
      /already used/i,
    );
    expect(() => validateProposedVersion("0.2.0", occupied)).toThrow(
      /not strictly greater/i,
    );
    expect(() => validateProposedVersion("0.2.3-rc.1", occupied)).toThrow(
      /not strictly greater/i,
    );
    expect(() => validateProposedVersion("invalid", occupied)).toThrow(
      /Invalid/,
    );
    expect(validateProposedVersion("0.2.4", occupied)).toBe("0.2.4");
    expect(validateProposedVersion("0.2.4-rc.1", occupied)).toBe("0.2.4-rc.1");
  });
});

describe("linger-release skill: SQL migration safety", () => {
  it("flags destructive DDL statements while ignoring additive DDL and SQL comments", () => {
    expect(
      hasDestructiveSql("ALTER TABLE rooms DROP COLUMN legacy_title;"),
    ).toBe(true);
    expect(hasDestructiveSql("DROP TABLE old_sessions;")).toBe(true);
    expect(
      hasDestructiveSql("ALTER TABLE users ALTER COLUMN role TYPE int;"),
    ).toBe(true);
    expect(hasDestructiveSql("TRUNCATE TABLE audit_logs;")).toBe(true);
    expect(
      hasDestructiveSql(
        "-- Never DROP TABLE here\n/* avoid DROP COLUMN */\nALTER TABLE rooms ADD COLUMN pinned_at TIMESTAMPTZ;",
      ),
    ).toBe(false);
  });
});

describe("linger-release skill: evaluateReleasePlan", () => {
  const makeStubGit = ({
    tags = ["desktop-v0.2.2"],
    diffFiles = [],
    shows = {},
  }: {
    tags?: string[];
    diffFiles?: string[];
    shows?: Record<string, string>;
  }) => {
    return (args: string[]) => {
      if (args[0] === "tag") return tags.join("\n");
      if (args[0] === "rev-parse") return "deadbeef";
      if (args[0] === "diff") return diffFiles.join("\n");
      if (args[0] === "show") return shows[args[1]] ?? "";
      return "";
    };
  };

  it("supports the post-Step-1 state where releases.json already holds the upcoming version", () => {
    const baseOpts = {
      ref: "HEAD",
      channel: "stable",
      gitExec: makeStubGit({
        tags: ["desktop-v0.2.2"],
        diffFiles: [
          "apps/web/src/features/rooms/room-shell.tsx",
          "docs/changelog/releases.json",
        ],
      }),
      // Step 1 already merged 0.2.3 into docs/changelog/releases.json before tagging!
      changelogVersions: ["0.2.3", "0.2.2"],
      ghState: {
        checked: true,
        latestDesktopTag: "desktop-v0.2.2",
        channelStatus: "ready",
        channelError: null,
        channelManifest: {
          appVersion: "0.2.2",
          compat: { minShellVersion: "0.2.2" },
        },
        remoteTags: [],
        draftTags: [],
      },
      bundlePlan: { toBuild: ["web"], reused: ["backend", "node-native-deps"] },
    };

    const plan = evaluateReleasePlan(baseOpts);
    expect(plan.mode).toBe("app");
    expect(plan.delivery).toBe("unified-desktop-release");
    expect(plan.shellUpgradeRequired).toBe(false);
    expect(plan.recommendedMinShellVersion).toBe("0.2.2");
    expect(plan.recommendedVersion).toBe("0.2.3");
    expect(plan.recommendedTag).toBe("desktop-v0.2.3");
    expect(plan.hasChangelogEntry).toBe(true);
    expect(
      plan.warnings.some((w: string) =>
        w.includes("docs/changelog/releases.json"),
      ),
    ).toBe(false);

    // Passing --version 0.2.3 or 0.2.3-rc.1 must succeed before tagging.
    expect(
      evaluateReleasePlan({ ...baseOpts, version: "0.2.3" }).recommendedVersion,
    ).toBe("0.2.3");
    expect(
      evaluateReleasePlan({ ...baseOpts, version: "0.2.3-rc.1" })
        .recommendedVersion,
    ).toBe("0.2.3-rc.1");
  });

  it("recommends unified desktop-v* on stable and warns when minShellVersion trails latestDesktop", () => {
    const plan = evaluateReleasePlan({
      ref: "HEAD",
      channel: "stable",
      gitExec: makeStubGit({
        tags: ["desktop-v0.2.0", "app-v0.2.1", "desktop-v0.2.2"],
        diffFiles: ["apps/web/src/features/rooms/room-shell.tsx"],
      }),
      changelogVersions: ["0.2.0", "0.2.1", "0.2.2"],
      ghState: {
        checked: true,
        latestDesktopTag: "desktop-v0.2.2",
        channelStatus: "ready",
        channelError: null,
        channelManifest: {
          appVersion: "0.2.1",
          compat: { minShellVersion: "0.2.0" },
        },
        remoteTags: [],
        draftTags: [],
      },
      bundlePlan: { toBuild: ["web"], reused: ["backend", "node-native-deps"] },
    });

    expect(plan.mode).toBe("app");
    expect(plan.delivery).toBe("unified-desktop-release");
    expect(plan.shellUpgradeRequired).toBe(false);
    expect(plan.recommendedVersion).toBe("0.2.3");
    expect(plan.recommendedTag).toBe("desktop-v0.2.3");
    expect(plan.recommendedMinShellVersion).toBe("0.2.0");
    expect(
      plan.warnings.some(
        (w: string) =>
          w.includes("desktop-release.yml") &&
          w.includes("min_shell_version=0.2.2"),
      ),
    ).toBe(true);
    expect(
      plan.warnings.some((w: string) =>
        w.includes("docs/changelog/releases.json"),
      ),
    ).toBe(true);
    expect(formatReleasePlan(plan)).toContain(
      "UNIFIED RELEASE - 2+1 INCREMENTAL FOR EXISTING CLIENTS (desktop-v*)",
    );
    expect(formatReleasePlan(plan)).toContain("--sync-channel-stable");

    const betaPlan = evaluateReleasePlan({
      ref: "HEAD",
      channel: "beta",
      gitExec: makeStubGit({
        tags: ["desktop-v0.2.2"],
        diffFiles: ["apps/web/src/features/rooms/room-shell.tsx"],
      }),
      changelogVersions: ["0.2.2"],
      ghState: {
        checked: true,
        latestDesktopTag: "desktop-v0.2.2",
        channelStatus: "ready",
        channelError: null,
        channelManifest: {
          appVersion: "0.2.2",
          compat: { minShellVersion: "0.2.2" },
        },
        remoteTags: [],
        draftTags: [],
      },
      bundlePlan: { toBuild: ["web"], reused: ["backend", "node-native-deps"] },
    });
    expect(betaPlan.delivery).toBe("prerelease-app-bundle");
    expect(betaPlan.recommendedVersion).toBe("0.2.3-beta.1");
    expect(betaPlan.recommendedTag).toBe("app-v0.2.3-beta.1");
    expect(formatReleasePlan(betaPlan)).toContain(
      "gh workflow run app-release.yml",
    );
    expect(formatReleasePlan(betaPlan)).toContain("-f version=0.2.3-beta.1");

    // Passing an explicit prerelease --version must never double the suffix.
    const explicitBeta = evaluateReleasePlan({
      ref: "HEAD",
      channel: "beta",
      version: "0.2.3-beta.2",
      gitExec: makeStubGit({
        tags: ["desktop-v0.2.2"],
        diffFiles: ["apps/web/src/features/rooms/room-shell.tsx"],
      }),
      changelogVersions: ["0.2.2"],
      ghState: {
        checked: true,
        latestDesktopTag: "desktop-v0.2.2",
        channelStatus: "ready",
        channelError: null,
        channelManifest: {
          appVersion: "0.2.2",
          compat: { minShellVersion: "0.2.2" },
        },
        remoteTags: [],
        draftTags: [],
      },
      bundlePlan: { toBuild: ["web"], reused: ["backend", "node-native-deps"] },
    });
    expect(explicitBeta.recommendedVersion).toBe("0.2.3-beta.2");
    expect(explicitBeta.recommendedTag).toBe("app-v0.2.3-beta.2");
    expect(formatReleasePlan(explicitBeta)).not.toContain("-beta.2-beta.1");
  });

  it("matches CI auto minShellVersion when shell changed between prevMinShell and sinceTag, and marks initial unified cutover as shell upgrade required", () => {
    const plan = evaluateReleasePlan({
      ref: "HEAD",
      channel: "stable",
      gitExec: (args: string[]) => {
        if (args[0] === "tag") return "desktop-v0.2.0\ndesktop-v0.2.2";
        if (args[0] === "rev-parse") return "deadbeef";
        if (args[0] === "diff") {
          const range = args[args.length - 1];
          if (range === "desktop-v0.2.0..HEAD") {
            return "apps/desktop/src/main/updater.ts\napps/web/src/features/rooms/room-shell.tsx";
          }
          return "apps/web/src/features/rooms/room-shell.tsx";
        }
        return "";
      },
      changelogVersions: ["0.2.0", "0.2.2"],
      ghState: {
        checked: true,
        latestDesktopTag: "desktop-v0.2.2",
        channelStatus: "ready",
        channelError: null,
        channelManifest: {
          appVersion: "0.2.2",
          compat: { minShellVersion: "0.2.0" },
        },
        remoteTags: [],
        draftTags: [],
      },
      bundlePlan: { toBuild: ["web"], reused: ["backend", "node-native-deps"] },
    });

    expect(plan.mode).toBe("app");
    expect(plan.delivery).toBe("unified-desktop-release");
    expect(plan.recommendedMinShellVersion).toBe("0.2.3");
    expect(plan.shellUpgradeRequired).toBe(true);
    expect(formatReleasePlan(plan)).toContain("(shell upgrade required)");
  });

  it("warns on destructive SQL migrations and distinguishes missing (404) vs errored channel probes", () => {
    const missingPlan = evaluateReleasePlan({
      ref: "HEAD",
      channel: "stable",
      gitExec: makeStubGit({
        tags: ["desktop-v0.2.2"],
        diffFiles: ["apps/teamhub/migrations/00950_drop_old.sql"],
        shows: {
          "HEAD:apps/teamhub/migrations/00950_drop_old.sql":
            "DROP TABLE obsolete_cache;",
        },
      }),
      changelogVersions: ["0.2.2"],
      ghState: {
        checked: true,
        latestDesktopTag: "desktop-v0.2.2",
        channelStatus: "missing",
        channelError: null,
        channelManifest: null,
        remoteTags: [],
        draftTags: [],
      },
      bundlePlan: {
        toBuild: ["web", "backend", "node-native-deps"],
        reused: [],
      },
    });

    expect(missingPlan.mode).toBe("app");
    expect(missingPlan.recommendedMinShellVersion).toBe("0.2.3");
    expect(missingPlan.shellUpgradeRequired).toBe(true);
    expect(formatReleasePlan(missingPlan)).toContain(
      "Min Shell Version:   0.2.3 (shell upgrade required)",
    );
    expect(missingPlan.riskyMigrations).toEqual([
      "apps/teamhub/migrations/00950_drop_old.sql",
    ]);
    expect(
      missingPlan.warnings.some((w: string) =>
        w.includes("rollback_safe=false"),
      ),
    ).toBe(true);
    expect(
      missingPlan.warnings.some((w: string) =>
        w.includes("does not carry app-manifest.json yet"),
      ),
    ).toBe(true);
    expect(formatReleasePlan(missingPlan)).toContain(
      "not initialized yet (no app-manifest.json)",
    );

    const erroredPlan = evaluateReleasePlan({
      ref: "HEAD",
      channel: "stable",
      gitExec: makeStubGit({
        tags: ["desktop-v0.2.2"],
        diffFiles: ["apps/web/src/features/rooms/room-shell.tsx"],
      }),
      changelogVersions: ["0.2.2"],
      ghState: {
        checked: true,
        latestDesktopTag: "desktop-v0.2.2",
        channelStatus: "error",
        channelError: "HTTP 502 Bad Gateway",
        channelManifest: null,
        remoteTags: [],
        draftTags: [],
      },
      bundlePlan: {
        toBuild: ["web", "backend", "node-native-deps"],
        reused: [],
      },
    });

    expect(erroredPlan.channelStatus).toBe("error");
    expect(
      erroredPlan.warnings.some((w: string) =>
        w.includes("does not carry app-manifest.json yet"),
      ),
    ).toBe(false);
    expect(
      erroredPlan.warnings.some((w: string) =>
        w.includes("HTTP 502 Bad Gateway"),
      ),
    ).toBe(true);
    expect(formatReleasePlan(erroredPlan)).toContain(
      "unavailable (HTTP 502 Bad Gateway)",
    );
  });

  it("selects desktop mode when Electron main files change and rejects reused --version", () => {
    const baseOpts = {
      ref: "HEAD",
      gitExec: makeStubGit({
        tags: ["desktop-v0.2.2", "app-v0.2.3"],
        diffFiles: [
          "apps/desktop/src/main/updater.ts",
          "apps/web/src/app/router.tsx",
        ],
      }),
      changelogVersions: ["0.2.2", "0.2.3"],
      ghState: {
        checked: false,
        latestDesktopTag: null,
        channelStatus: "skipped",
        channelError: null,
        channelManifest: null,
        remoteTags: [],
        draftTags: [],
      },
      bundlePlan: {
        toBuild: ["web", "backend", "node-native-deps"],
        reused: [],
      },
    };

    const plan = evaluateReleasePlan(baseOpts);
    expect(plan.mode).toBe("desktop");
    expect(plan.delivery).toBe("unified-desktop-release");
    expect(plan.shellUpgradeRequired).toBe(true);
    expect(plan.recommendedMinShellVersion).toBe("0.2.4");
    expect(plan.recommendedVersion).toBe("0.2.4");
    expect(plan.recommendedTag).toBe("desktop-v0.2.4");
    expect(formatReleasePlan(plan)).toContain(
      "UNIFIED RELEASE - FULL DESKTOP SHELL UPGRADE (desktop-v*)",
    );

    expect(() =>
      evaluateReleasePlan({ ...baseOpts, version: "0.2.3" }),
    ).toThrow(/already used/i);
  });

  it("reports mode=none when only docs or tests changed", () => {
    const plan = evaluateReleasePlan({
      ref: "HEAD",
      gitExec: makeStubGit({
        tags: ["desktop-v0.2.2"],
        diffFiles: [
          "docs/desktop-release.md",
          "apps/web/src/features/wiki/AGENTS.md",
          "apps/web/src/app/router.test.tsx",
        ],
      }),
      changelogVersions: ["0.2.2"],
      ghState: {
        checked: false,
        latestDesktopTag: null,
        channelStatus: "skipped",
        channelError: null,
        channelManifest: null,
        remoteTags: [],
        draftTags: [],
      },
      bundlePlan: {
        toBuild: [],
        reused: ["web", "backend", "node-native-deps"],
      },
    });

    expect(plan.mode).toBe("none");
    expect(plan.recommendedTag).toBeNull();
  });

  it("validates CLI arguments cleanly", () => {
    expect(
      parseArgs(["--since", "desktop-v0.2.2", "--offline", "--json"]).since,
    ).toBe("desktop-v0.2.2");
    expect(() => parseArgs(["--since"])).toThrow(/requires a value/);
    expect(() => parseArgs(["--channel", "nightly"])).toThrow(
      /Invalid --channel/,
    );
    expect(() => parseArgs(["--bogus"])).toThrow(/Unknown argument/);
  });

  it("detects moving a Shell file into docs/ via --no-renames in a real git repo and runs CLI --help", () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "linger-release-vitest-"));
    try {
      const git = (args: string[]) =>
        execFileSync("git", args, {
          cwd: dir,
          env: {
            ...process.env,
            GIT_AUTHOR_NAME: "Test",
            GIT_AUTHOR_EMAIL: "test@example.com",
            GIT_COMMITTER_NAME: "Test",
            GIT_COMMITTER_EMAIL: "test@example.com",
          },
          stdio: ["ignore", "pipe", "pipe"],
        });
      git(["init"]);
      mkdirSync(path.join(dir, "apps/desktop/src/main"), { recursive: true });
      mkdirSync(path.join(dir, "docs/changelog"), { recursive: true });
      writeFileSync(
        path.join(dir, "apps/desktop/src/main/helper.ts"),
        "export const desktopOnly = 1;\n",
      );
      writeFileSync(
        path.join(dir, "docs/changelog/releases.json"),
        JSON.stringify({ schema: 1, releases: [{ version: "0.2.2" }] }),
      );
      git(["add", "."]);
      git(["commit", "-m", "base"]);
      git(["tag", "desktop-v0.2.2"]);

      // Move a Shell file to docs/ — without --no-renames git diff would hide
      // the deleted apps/desktop/src/main/helper.ts path.
      git(["mv", "apps/desktop/src/main/helper.ts", "docs/helper-notes.md"]);
      git(["commit", "-m", "move shell file to docs"]);

      const plan = evaluateReleasePlan({ repoRoot: dir, offline: true });
      expect(plan.mode).toBe("desktop");
      expect(plan.shellRequiredFiles).toContain(
        "apps/desktop/src/main/helper.ts",
      );
      expect(plan.recommendedTag).toBe("desktop-v0.2.3");

      const helpOut = execFileSync(process.execPath, [SCRIPT_PATH, "--help"], {
        cwd: REPO_ROOT,
        encoding: "utf8",
      });
      expect(helpOut).toContain("check-release-plan.mjs");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
