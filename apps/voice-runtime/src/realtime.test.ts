import { describe, expect, it } from "vitest";

import {
  cascadedInstructions,
  historyPairs,
  localTimeRule,
  pageChainRule,
  realtimeInstructions,
} from "./realtime.js";

describe("realtime history", () => {
  it("keeps history as bounded user/assistant pairs", () => {
    expect(
      historyPairs([
        { role: "user", text: "a" },
        { role: "user", text: "b" },
        { role: "assistant", text: " " },
        { role: "assistant", text: "c" },
      ]),
    ).toEqual([
      { role: "user", text: "a\nb" },
      { role: "assistant", text: "c" },
    ]);
    const long = Array.from({ length: 60 }, (_, index) => ({
      role: index % 2 ? ("assistant" as const) : ("user" as const),
      text: String(index),
    }));
    const pairs = historyPairs(long);
    expect(pairs).toHaveLength(40);
    expect(pairs[0]).toEqual({ role: "user", text: "20" });
  });
});

describe("realtime page chain rule", () => {
  it("chains page_action steps only when the model has the tool", () => {
    const own = pageChainRule([{ name: "read_page" }, { name: "page_action" }]);
    expect(own).toContain("one page_action per step");
    expect(own).toContain("confirmed=true");
    expect(pageChainRule([{ name: "read_page" }])).toBe("");
  });
});

describe("realtime session rules", () => {
  it("keeps session guardrails but drops the opening preamble after a tool", () => {
    const rules = realtimeInstructions(
      "Room policy",
      [],
      new Date(),
      "after_tool",
    );
    expect(rules).toContain("Room policy");
    expect(rules).toContain(
      "NEVER set confirmed to true before the user clearly agrees",
    );
    expect(rules).toContain("only its native function call now");
    expect(rules).not.toContain("Before the first tool the user waits on");
  });

  it("follows the persona with one place per kind of request and the absolute rules", () => {
    const rules = realtimeInstructions("## Role & Persona\nbase", [
      { name: "page_action" },
    ]);
    // The persona leads; the language and length rules are absolute rules.
    expect(rules.startsWith("## Role & Persona")).toBe(true);
    expect(rules).toContain(
      "\n- LANGUAGE: Speak only the language of the user's latest words.",
    );
    expect(rules).toContain(
      "changes only that text, never the language you speak",
    );
    expect(rules).toContain("\n- LENGTH: ");
    // Warmth sits beside the length it must fit in, so brevity never wins alone.
    expect(rules.indexOf("\n- TONE: ")).toBeGreaterThan(
      rules.indexOf("\n- LENGTH: "),
    );
    expect(rules).toContain("Short is never bare");
    // The words before a tool react and say the plan, never a progress label.
    expect(rules).toContain("Never open with a progress label");
    expect(rules.indexOf("## Conversation Flow")).toBeLessThan(
      rules.indexOf("## CRITICAL INSTRUCTIONS"),
    );
    for (const want of [
      "For earlier chat in this room from before this call, use search_messages",
      "for a gap about their past or Wiki, use recall_memory",
      "It reaches nothing outside this app",
      "surface web for websites",
      "desktop for apps and files on their computer",
      "reply_to_task",
      "cancel_task",
      "list_tasks",
      "never ask whether they are sure",
    ])
      expect(rules).toContain(want);
    expect(rules).not.toContain("delegate_to_agent");
    expect(rules).not.toContain(
      "NEVER summarize, recap, or proactively bring up earlier Room history",
    );
  });

  it("routes new documents, routines, Agents and Slack sends to their own tools only when offered", () => {
    const rules = realtimeInstructions("base", [
      { name: "create_document" },
      { name: "edit_document" },
      { name: "create_routine" },
      { name: "list_routines" },
      { name: "change_routine" },
      { name: "create_agent" },
      { name: "add_room_members" },
      { name: "search_slack" },
      { name: "slack_inbox" },
      { name: "send_slack" },
    ]);
    for (const want of [
      "create_document, written from what they said",
      "create_routine right away; which ones exist is list_routines",
      "with no phone notification",
      "create_agent right away, with complete instructions",
      "use add_room_members with that room ID",
      "creating rooms, Agents or routines, adding Agents to a room, handing off to a room, and appending Pocket Notes run at once when the user asks",
      "slack_inbox for what came to them",
      "Sending a Slack message is send_slack",
      "Slack is send_slack, and replying or posting in Feishu",
    ])
      expect(rules).toContain(want);
    const without = realtimeInstructions("base", [{ name: "search_slack" }]);
    for (const tool of [
      "create_document",
      "create_routine",
      "create_agent",
      "add_room_members",
      "send_slack",
    ])
      expect(without).not.toContain(tool);
    expect(without).toContain("replying or posting in Slack, Feishu");
  });

  it("routes a request to send new mail through an editable canvas", () => {
    const tools = [
      { name: "start_task" },
      { name: "search_mail" },
      { name: "open_email_canvas" },
      { name: "edit_email_canvas" },
      { name: "attach_email_file" },
    ];
    const rules = realtimeInstructions("base", [
      ...tools,
      { name: "save_email_draft" },
      { name: "send_email_canvas" },
    ]);
    expect(cascadedInstructions("base", tools)).toContain(
      "including a direct send request: open_email_canvas for review",
    );
    expect(rules).toContain("a task to send one, use open_email_canvas");
    expect(rules).toContain("edit_email_canvas for changes");
    expect(rules).toContain("Attach requested files with attach_email_file");
    expect(rules).toContain("call send_email_canvas on the finished canvas");
    expect(rules).toContain("Replies to existing mail go to start_task");
    expect(rules).not.toContain("or email is start_task");
    const withoutDelivery = realtimeInstructions("base", tools);
    expect(withoutDelivery).toContain("existing canvas with its document_id");
    expect(withoutDelivery).not.toContain("send_email_canvas");
    expect(realtimeInstructions("base", [])).not.toContain("open_email_canvas");
  });

  it("answers live facts with web_search only when it is offered", () => {
    expect(realtimeInstructions("base", [{ name: "web_search" }])).toContain(
      "web_search on the spot",
    );
    expect(realtimeInstructions("base", [])).not.toContain("web_search");
  });

  it("describes the app window only when page tools are offered", () => {
    expect(realtimeInstructions("base", [{ name: "page_action" }])).toContain(
      "This app's window",
    );
    expect(
      realtimeInstructions("base", [{ name: "end_voice_mode" }]),
    ).not.toContain("This app's window");
  });
});

describe("localTimeRule", () => {
  it("gives the process-zone date and flags the hours after midnight", () => {
    const rule = localTimeRule(new Date("2026-10-14T16:34:00Z"));
    expect(rule).toContain("2026-10-15 00:34");
    expect(rule).toContain("Asia/Shanghai, UTC+8");
    expect(rule).toContain("Thursday");
    expect(rule).toContain("past midnight");
    expect(localTimeRule(new Date("2026-10-15T02:00:00Z"))).not.toContain(
      "past midnight",
    );
  });
  it("routes named websites to the local browser only when it is offered", () => {
    const withBrowser = realtimeInstructions("base", [
      { name: "web_search" },
      { name: "computer_browser" },
    ]);
    expect(withBrowser).toContain("a site they name");
    expect(withBrowser).toContain("that is computer_browser");
    expect(withBrowser).not.toContain("Xiaohongshu");
    expect(withBrowser).not.toContain("social and marketplace");
    const without = realtimeInstructions("base", [{ name: "web_search" }]);
    expect(without).not.toContain("computer_browser");
  });
});

describe("cascadedInstructions", () => {
  it("injects holistic recall routing and strict start_task boundaries without volatile local time", () => {
    const rules = cascadedInstructions("Base cascaded prompt.", [
      { name: "recall_memory" },
      { name: "search_messages" },
      { name: "check_reminders" },
      { name: "search_meetings" },
      { name: "search_mail" },
      { name: "list_calendar" },
      { name: "start_task" },
      { name: "end_voice_mode" },
    ]);
    expect(rules.startsWith("Base cascaded prompt.")).toBe(true);
    for (const want of [
      "## Conversation Flow & Tool Routing",
      "Holistic recall and personal lookups (answer on the spot, NEVER via start_task)",
      "earlier chat in this room from before this call",
      "recall_memory",
      "search_messages (earlier messages in this room from before this call with an empty query",
      "check_reminders",
      "search_meetings",
      "search_mail",
      "list_calendar",
      "Multi-source recall",
      "Never use start_task for personal memory recall, Wiki lookups, checking reminders or follow-ups, reading meetings, or checking mail/calendar.",
      "end_voice_mode",
      "never narrate intermediate steps",
    ]) {
      expect(rules).toContain(want);
    }
    expect(rules).not.toContain("Current local time:");
    expect(rules).not.toContain("computer_browser");
    expect(rules).not.toContain("page_action");
    expect(rules).not.toContain("send_slack");

    const bare = cascadedInstructions("Base.", []);
    expect(bare).not.toContain("Current local time:");
    expect(bare).not.toContain("recall_memory");
    expect(bare).not.toContain("start_task");
  });
});
