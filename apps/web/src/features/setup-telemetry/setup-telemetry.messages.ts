import { defineMessages } from "@/i18n/messages";

/** Messages for the one-time post-update anonymous setup telemetry opt-in modal. */
export const setupTelemetryMessages = defineMessages("setupTelemetry", {
  title: "Help make Linger faster on your device",
  body: "We're a small open-source team. May we record your anonymous setup (OS, RAM, and app version) to optimize performance across devices?",
  privacyNote:
    "<strong>Never collected:</strong> audio, transcripts, chats, or personal info.",
  dismiss: "No thanks",
  share: "Share",
  sharedToast: "Thanks — anonymous setup shared",
});
