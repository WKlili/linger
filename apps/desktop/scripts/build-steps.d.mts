import type { ChangelogFeedFile } from "../../../scripts/ci/changelog.mjs";

export declare function loadBundledChangelog(
  desktopDir: string,
  version: string,
): ChangelogFeedFile | null;

export declare function resolveDistributionFile(
  desktopDir: string,
  daemonTargets: readonly string[],
  env: Record<string, string | undefined>,
): string | undefined;
