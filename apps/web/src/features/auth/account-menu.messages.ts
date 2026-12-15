import { defineMessages } from "@/i18n/messages";

export const accountMenuMessages = defineMessages("accountMenu", {
  label: "Account menu",
  localWorkspace: "Local workspace",
  settings: "Settings",
  saveDiagnostics: "Save diagnostics",
  saveDiagnosticsFailed: "Diagnostics could not be saved. Try again.",
  updates: "Check for Updates",
  logOut: "Log out",
  loggingOut: "Logging out...",
  checking: "Checking for updates…",
  downloading: "Downloading update…",
  ready: "Ready to update",
  waiting: "Will update when tasks finish",
  installing: "Updating…",
  available: "New version available",
  failed: "Update failed: {error}",
});
