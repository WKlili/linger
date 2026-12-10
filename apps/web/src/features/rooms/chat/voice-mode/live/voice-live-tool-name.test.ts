import { afterEach, describe, expect, it } from "vitest";

import {
  getTranslation,
  resetLanguageForTest,
  setLanguage,
  translate,
} from "@/i18n/language";
import { formatVoiceLiveToolName } from "./voice-live-tool-name";

describe("Voice Live tool labels", () => {
  afterEach(resetLanguageForTest);

  it.each([
    ["start_task", "Start task"],
    ["check_task", "Check task progress"],
    ["send_message", "Send message"],
    ["search_messages", "Search messages"],
    ["find_rooms", "Find Rooms"],
    ["hand_off_to_room", "Hand off to Room"],
    ["computer_browser", "Use browser"],
    ["cat", "Read file"],
  ])("translates the %s wire name", async (name, english) => {
    expect(formatVoiceLiveToolName(name, translate)).toBe(english);
    await setLanguage("zh-CN");
    expect(formatVoiceLiveToolName(name, translate)).toBe(
      getTranslation().catalog?.voiceLiveTool?.[name],
    );
  });

  it("keeps an unknown tool readable", () => {
    expect(formatVoiceLiveToolName("future_tool", translate)).toBe(
      "Future tool",
    );
  });
});
