import { defineMessages } from "@/i18n/messages";

/** Messages for the lazy-loaded v12 desktop update orb and macOS update sheet. */
export const desktopUpdateMessages = defineMessages("desktopUpdate", {
  close: "Close",
  titleVersion: "Linger {version}",
  currentVersion: "Current v{version}",

  // Bottom-left porcelain orb tooltip & accessible labels
  tooltipAvailable: "New update v{version} · Click to download",
  tooltipReady: "Update v{version} ready · Click to update",
  tooltipDownloading: "Downloading update v{version}…",
  tooltipDownloadingPercent: "Downloading update v{version} · {percent}%",
  tooltipWaiting: "Update v{version} ready · Waiting for tasks",
  tooltipInstalling: "Updating to v{version}…",
  tooltipRollback: "Last update didn't finish · Click for details",
  tooltipFailed: "Update failed · Click to retry",

  // Sheet header single-line status subtitle
  subReadyReload: "Ready to install with a quick page reload",
  subReadyServices: "Ready to install with a quick service restart",
  subReadyApp: "Ready to install after restarting Linger",
  subAvailableShell: "A new installer is available to download",
  subDownloading: "Downloading in the background",
  subWaiting: "Ready once your active task finishes",
  subInstalling: "Applying update…",
  subRollback: "Last update didn't finish; still on v{version}",
  subFailed: "Could not complete update; staying on v{version}",
  subChecking: "Checking for updates…",
  subUpToDate: "Linger is up to date",
  subUpdated: "Just updated — up to date",

  // Lightweight top porcelain capsules (post-hot-update & manual up-to-date check)
  completedToast: "Updated to Linger {version}",
  upToDateToast: "You're up to date (v{version})",
  viewReleaseNotes: "Release notes",
  dismissNotice: "Dismiss update notice",

  // Inline progress band (downloading)
  downloadingLabel: "Downloading Linger {version}",
  downloadingPreparing: "Preparing…",
  downloadingProgress: "{percent}% — {downloaded} of {total}",

  // Understated rollback / error footnote below the release notes plate
  rollbackBanner:
    "Update verification did not finish. You can retry whenever you're ready.",
  failedBanner: "Update failed: {error}",

  // Single-version dynamic release notes
  notesInstalledEyebrow: "Installed version {version} · Release notes",
  notesLeadDefault:
    "This update includes the following improvements and fixes:",
  notesLeadInstalled: "This installed version includes:",
  notesLoading: "Loading release notes…",
  notesEmptyFallback:
    "Detailed release notes aren't available for this version. It includes general improvements and stability fixes.",
  notesUpToDate: "You are running the latest available version of Linger.",

  // Footer action buttons
  notNow: "Not Now",
  hide: "Hide",
  updateNow: "Update Now",
  download: "Download",
  waitingCta: "Waiting…",
  updatingCta: "Updating…",
  tryAgain: "Try Again",
  checkingCta: "Checking…",
});
