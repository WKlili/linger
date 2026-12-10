import type { Message } from "@/i18n/messages";
import type { Translate } from "@/i18n/language";

import { voiceLiveToolMessages } from "./voice-live-tool.messages";

const toolNames = new Map<string, Message<string>>(
  Object.entries(voiceLiveToolMessages),
);

export function formatVoiceLiveToolName(
  toolName: string,
  t: Translate,
): string {
  const label = toolNames.get(toolName);
  if (label) return t(label);
  const cleaned = toolName.replaceAll("_", " ").trim();
  return cleaned
    ? cleaned.charAt(0).toUpperCase() + cleaned.slice(1)
    : toolName;
}
