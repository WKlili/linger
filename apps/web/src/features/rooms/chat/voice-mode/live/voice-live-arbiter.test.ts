import { afterEach, describe, expect, it, vi } from "vitest";

import type { TeamHubVoiceLiveClientEvent } from "@/features/teamhub/teamhub-types";
import type { VoiceCommandContext } from "../commands/voice-command";
import {
  continuesTurn,
  createVoiceLiveArbiter,
  endVoiceModeTailMs,
  voiceLiveTurnSettleMs,
  type VoiceLiveLine,
  type VoiceLiveToolActivity,
  type VoicePageSource,
} from "./voice-live-arbiter";

let pageActions: unknown[] = [];
const pageTools = {
  pageReady: async () => undefined,
  readPageTargets: () => "e1 Pocket Note",
  runPageAction: async (request: unknown) => {
    pageActions.push(request);
    return { status: "done" as const };
  },
};

afterEach(() => {
  vi.useRealTimers();
  pageActions = [];
});

function fixture(page?: VoicePageSource, isActive: () => boolean = () => true) {
  const sent: TeamHubVoiceLiveClientEvent[] = [];
  const posts: Array<{ text: string; eventId: string; marker?: unknown }> = [];
  const exits: number[] = [];
  const thinkingHistory: boolean[] = [];
  let transcript: readonly VoiceLiveLine[] = [];
  let toolActivities: readonly VoiceLiveToolActivity[] = [];
  let activeTurnId: string | undefined;
  const arbiter = createVoiceLiveArbiter({
    voiceSessionId: () => "live-session",
    active: isActive,
    send: (event) => sent.push(event),
    context: {
      roomId: "agent-room",
      exitVoiceMode: () => exits.push(1),
    } as unknown as VoiceCommandContext,
    prepare: (text, eventId) => async (marker) => {
      posts.push({ text, eventId, ...(marker ? { marker } : {}) });
    },
    onTranscript: (lines) => {
      transcript = lines;
    },
    onThinking: (thinking, turnId) => {
      thinkingHistory.push(thinking);
      activeTurnId = thinking ? turnId : undefined;
    },
    onToolActivity: (activities) => {
      toolActivities = activities;
    },
    pageTools,
    ...(page ? { page } : {}),
  });
  return {
    arbiter,
    posts,
    sent,
    exits,
    thinkingHistory,
    thinking: () => thinkingHistory.at(-1) ?? false,
    transcript: () => transcript,
    toolActivities: () => toolActivities,
    activeTurnId: () => activeTurnId,
    liveTexts: () =>
      transcript
        .filter((line) => line.speaker === "live")
        .map((line) => line.text),
  };
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

describe("voice live arbiter", () => {
  it("saves a turn as the Human's own words once its whole reply ended", async () => {
    const f = fixture();
    const save = f.arbiter.prepareTurn("lt_1", "Research the pricing for me");
    expect(save.keepsText).toBe(true);
    void save();
    f.arbiter.receive({
      type: "reply_delta",
      turn_id: "lt_1",
      text: "OK, let me check.",
    });
    await settle();
    // The reply's tool rounds, such as a hand-off, are not over yet.
    expect(f.posts).toEqual([]);
    f.arbiter.receive({
      type: "reply_done",
      turn_id: "lt_1",
      text: "OK, let me check.",
    });
    await vi.waitFor(() =>
      expect(f.posts).toEqual([
        {
          text: "Research the pricing for me",
          eventId: "lt_1",
          marker: { voice_session_id: "live-session", turn_id: "lt_1" },
        },
      ]),
    );
    expect(f.transcript()).toEqual([
      { id: "lt_1", speaker: "you", text: "Research the pricing for me" },
      { id: "lt_1:reply", speaker: "live", text: "OK, let me check." },
    ]);
  });

  it("never saves the live model's words as the Human's", async () => {
    const f = fixture();
    void f.arbiter.prepareTurn("lt_1", "Look at this")();
    f.arbiter.receive({
      type: "tool_request",
      turn_id: "lt_1",
      call_id: "c1",
      tool: "page_action",
      text: '{"action":"click","target":"e1"}',
    });
    f.arbiter.receive({
      type: "reply_done",
      turn_id: "lt_1",
      text: "Opened it for you",
    });
    await vi.waitFor(() => expect(f.posts).toHaveLength(1));
    expect(f.posts.map((post) => post.text)).toEqual(["Look at this"]);
  });

  it("keeps the live marker when the bounded wait expires during an active call", async () => {
    vi.useFakeTimers();
    const f = fixture();
    void f.arbiter.prepareTurn("lt_1", "You there?")();
    await vi.advanceTimersByTimeAsync(voiceLiveTurnSettleMs - 1);
    expect(f.posts).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(f.posts).toEqual([
      {
        text: "You there?",
        eventId: "lt_1",
        marker: { voice_session_id: "live-session", turn_id: "lt_1" },
      },
    ]);
  });

  it("sends a fallback live marker when an unanswered turn settles on fallback or exit", async () => {
    let active = true;
    const f = fixture(undefined, () => active);
    void f.arbiter.prepareTurn("lt_1", "Check my calendar")();
    active = false;
    await f.arbiter.settle();
    expect(f.posts).toEqual([
      {
        text: "Check my calendar",
        eventId: "lt_1",
        marker: {
          voice_session_id: "live-session",
          turn_id: "lt_1",
          fallback: true,
        },
      },
    ]);

    active = true;
    const f2 = fixture(undefined, () => active);
    void f2.arbiter.prepareTurn("lt_2", "Check my email")();
    f2.arbiter.dispose();
    await vi.waitFor(() =>
      expect(f2.posts).toEqual([
        {
          text: "Check my email",
          eventId: "lt_2",
          marker: {
            voice_session_id: "live-session",
            turn_id: "lt_2",
            fallback: true,
          },
        },
      ]),
    );
  });

  it("keeps live ownership when a backend tool started before exit", async () => {
    let active = true;
    const f = fixture(undefined, () => active);
    void f.arbiter.prepareTurn("lt_1", "Remind me tomorrow")();
    f.arbiter.receive({
      type: "tool_started",
      turn_id: "lt_1",
      call_id: "call_backend_1",
      tool_name: "create_routine",
      summary: "Creating routine",
    });
    active = false;
    await f.arbiter.settle();
    expect(f.posts).toEqual([
      {
        text: "Remind me tomorrow",
        eventId: "lt_1",
        marker: { voice_session_id: "live-session", turn_id: "lt_1" },
      },
    ]);
  });

  it("keeps the live marker when exiting after a turn already triggered a live tool request", async () => {
    let active = true;
    const f = fixture(undefined, () => active);
    void f.arbiter.prepareTurn("lt_1", "Open Pocket Note")();
    f.arbiter.receive({
      type: "tool_request",
      turn_id: "lt_1",
      call_id: "c1",
      tool: "page_action",
      text: '{"action":"click","target":"e1"}',
    });
    active = false;
    await f.arbiter.settle();
    expect(f.posts).toEqual([
      {
        text: "Open Pocket Note",
        eventId: "lt_1",
        marker: { voice_session_id: "live-session", turn_id: "lt_1" },
      },
    ]);
  });

  it("saves an interrupted turn at once", async () => {
    const f = fixture();
    void f.arbiter.prepareTurn("lt_1", "Tell me")();
    f.arbiter.receive({ type: "reply_delta", turn_id: "lt_1", text: "First" });
    f.arbiter.receive({ type: "reply_interrupted", turn_id: "lt_1" });
    await vi.waitFor(() => expect(f.posts).toHaveLength(1));
    expect(f.liveTexts()).toEqual(["First"]);
  });

  it("keeps an interrupted answer and a follow-up repeating the prompt as distinct turns", async () => {
    const f = fixture();
    const first = f.arbiter.prepareTurn("lt_1", "Count to thirty")();
    f.arbiter.receive({
      type: "reply_delta",
      turn_id: "lt_1",
      text: "One, two",
    });
    f.arbiter.receive({
      type: "reply_interrupted",
      turn_id: "lt_1",
      played_ms: 3657,
    });
    const second = f.arbiter.prepareTurn("lt_2", "Count to thirty faster")();
    expect(f.activeTurnId()).toBe("lt_2");
    f.arbiter.receive({ type: "reply_done", turn_id: "lt_2", text: "Okay" });
    await Promise.all([first, second]);
    expect(f.posts.map((post) => post.eventId)).toEqual(["lt_1", "lt_2"]);
    expect(f.liveTexts()).toEqual(["One, two", "Okay"]);
  });

  it("keeps a turn the Human went on from with the call, away from Room Agents", async () => {
    vi.useFakeTimers();
    const f = fixture();
    void f.arbiter.prepareTurn("lt_1", "Look at the group made earlier")();
    void f.arbiter.prepareTurn("lt_2", "then jump to the chat window")();
    f.arbiter.receive({ type: "reply_done", turn_id: "lt_2", text: "Done" });
    await vi.advanceTimersByTimeAsync(0);
    expect(f.posts).toEqual([
      {
        text: "Look at the group made earlier",
        eventId: "lt_1",
        marker: { voice_session_id: "live-session", turn_id: "lt_1" },
      },
      {
        text: "then jump to the chat window",
        eventId: "lt_2",
        marker: { voice_session_id: "live-session", turn_id: "lt_2" },
      },
    ]);
  });

  it("saves only the longer turn when the Human goes on with the same sentence", async () => {
    const f = fixture();
    void f.arbiter.prepareTurn("lt_1", "Note for me")();
    void f.arbiter.prepareTurn(
      "lt_2",
      "Note for me a meeting at three tomorrow",
    )();
    f.arbiter.receive({ type: "reply_done", turn_id: "lt_2", text: "Noted" });
    await vi.waitFor(() => expect(f.posts).toHaveLength(1));
    expect(f.posts[0]!.text).toBe("Note for me a meeting at three tomorrow");
    expect(f.transcript()).toEqual([
      {
        id: "lt_2",
        speaker: "you",
        text: "Note for me a meeting at three tomorrow",
      },
      { id: "lt_2:reply", speaker: "live", text: "Noted" },
    ]);
    expect(continuesTurn("Note for me.", "Note for me, tomorrow")).toBe(true);
    expect(continuesTurn("O", "OK")).toBe(false);
  });

  it("deduplicates an identical unanswered turn re-committed after an empty barge-in", async () => {
    const f = fixture();
    void f.arbiter.prepareTurn("lt_1", "Can you speak in English.")();
    void f.arbiter.prepareTurn("lt_2", "Can you speak in English.")();
    f.arbiter.receive({
      type: "reply_done",
      turn_id: "lt_2",
      text: "Sure thing, switching to English.",
    });
    await vi.waitFor(() => expect(f.posts).toHaveLength(1));
    expect(f.posts).toEqual([
      {
        text: "Can you speak in English.",
        eventId: "lt_2",
        marker: { voice_session_id: "live-session", turn_id: "lt_2" },
      },
    ]);
    expect(f.transcript()).toEqual([
      { id: "lt_2", speaker: "you", text: "Can you speak in English." },
      {
        id: "lt_2:reply",
        speaker: "live",
        text: "Sure thing, switching to English.",
      },
    ]);
  });

  it("reads and operates the page for the live model", async () => {
    const f = fixture({
      state: () => ({ key: "a", text: "Page: Pocket Note" }),
      read: () => "Page body",
    });
    f.arbiter.receive({
      type: "tool_request",
      turn_id: "lt_1",
      call_id: "r1",
      tool: "read_page",
      text: "Wang",
    });
    f.arbiter.receive({
      type: "tool_request",
      turn_id: "lt_1",
      call_id: "p1",
      tool: "page_action",
      text: '{"action":"scroll","target":"down"}',
    });
    await vi.waitFor(() =>
      expect(
        f.sent.filter((event) => event.type === "tool_result"),
      ).toHaveLength(2),
    );
    const results = Object.fromEntries(
      f.sent
        .filter((event) => event.type === "tool_result")
        .map((event) => [event.call_id, JSON.parse(event.text!)]),
    );
    expect(results.r1).toEqual({
      status: "ok",
      page: "Page body",
      clickable: "e1 Pocket Note",
    });
    expect(results.p1).toEqual({ status: "done" });
    expect(pageActions).toEqual([{ action: "scroll", target: "down" }]);
    f.arbiter.dispose();
  });

  it("ends Voice Mode once the goodbye was heard", async () => {
    vi.useFakeTimers();
    const f = fixture();
    f.arbiter.receive({
      type: "tool_request",
      turn_id: "lt_9",
      call_id: "e1",
      tool: "end_voice_mode",
      text: "end",
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(f.exits).toEqual([]);
    f.arbiter.receive({ type: "playout_done", turn_id: "lt_9" });
    await vi.advanceTimersByTimeAsync(endVoiceModeTailMs);
    expect(f.exits).toEqual([1]);
  });

  it("shows a background update in its own bubble with the words actually said", () => {
    const f = fixture();
    void f.arbiter.prepareTurn("lt_1", "What day is it")();
    f.arbiter.receive({
      type: "reply_delta",
      turn_id: "lt_1",
      text: "Monday.",
    });
    f.arbiter.receive({
      type: "speech_started",
      turn_id: "lt_1",
      speech_id: "update_1",
      text: "",
    });
    f.arbiter.receive({
      type: "reply_delta",
      turn_id: "lt_1",
      speech_id: "update_1",
      text: "By the way, ",
    });
    f.arbiter.receive({
      type: "reply_delta",
      turn_id: "lt_1",
      speech_id: "update_1",
      text: "the pricing is ready.",
    });
    f.arbiter.receive({
      type: "reply_done",
      turn_id: "lt_1",
      speech_id: "update_1",
      text: "By the way, the pricing is ready.",
    });
    expect(f.liveTexts()).toEqual([
      "Monday.",
      "By the way, the pricing is ready.",
    ]);
    // An update's words never become the turn's reply.
    f.arbiter.receive({ type: "reply_done", turn_id: "lt_1", text: "Monday." });
    expect(f.liveTexts()).toEqual([
      "Monday.",
      "By the way, the pricing is ready.",
    ]);
  });

  it("tells the live model only where the Human is, once the page holds still", async () => {
    vi.useFakeTimers();
    let state = {
      key: "wiki",
      text: "Page: Wiki · Lev8 product plan (/wiki/lev8)",
    };
    const f = fixture({ state: () => state, read: () => "" });
    await vi.advanceTimersByTimeAsync(1_400);
    const contexts = f.sent.filter((event) => event.type === "context");
    expect(contexts).toHaveLength(1);
    expect(contexts[0]!.text).toContain("not material to answer from");
    expect(contexts[0]!.text).toContain("Lev8 product plan");
    state = { key: "wiki", text: state.text };
    await vi.advanceTimersByTimeAsync(1_400);
    expect(f.sent.filter((event) => event.type === "context")).toHaveLength(1);
    f.arbiter.dispose();
  });

  it("reports thinking while a live turn awaits its first reply words", async () => {
    const f = fixture();
    expect(f.thinking()).toBe(false);

    // Speaking partial does not show thinking dots yet.
    f.arbiter.receive({
      type: "user_partial",
      turn_id: "lt_1",
      text: "Check",
    });
    expect(f.thinking()).toBe(false);

    // Finalized user turn starts thinking; silent tool execution keeps thinking true.
    void f.arbiter.prepareTurn("lt_1", "Check the latest plan")();
    expect(f.thinking()).toBe(true);
    f.arbiter.receive({
      type: "tool_request",
      turn_id: "lt_1",
      call_id: "r1",
      tool: "read_page",
      text: "",
    });
    await vi.waitFor(() =>
      expect(
        f.sent.filter((event) => event.type === "tool_result"),
      ).toHaveLength(1),
    );
    expect(f.thinking()).toBe(true);

    // First spoken reply text clears thinking.
    f.arbiter.receive({
      type: "reply_delta",
      turn_id: "lt_1",
      text: "Sure, ",
    });
    expect(f.thinking()).toBe(false);
    f.arbiter.receive({
      type: "reply_done",
      turn_id: "lt_1",
      text: "Sure, here it is.",
    });
    expect(f.thinking()).toBe(false);

    // A newer non-empty user partial pauses thinking until the continued turn settles.
    void f.arbiter.prepareTurn("lt_2", "One more thing")();
    expect(f.thinking()).toBe(true);
    f.arbiter.receive({
      type: "user_partial",
      turn_id: "lt_3",
      text: "actually",
    });
    expect(f.thinking()).toBe(false);
    // Clearing that partial restores thinking for the pending turn.
    f.arbiter.receive({
      type: "user_partial",
      turn_id: "lt_3",
      text: "",
    });
    expect(f.thinking()).toBe(true);

    // Interruption or disposal always clears thinking.
    f.arbiter.receive({
      type: "reply_interrupted",
      turn_id: "lt_2",
    });
    expect(f.thinking()).toBe(false);

    void f.arbiter.prepareTurn("lt_4", "Another question")();
    expect(f.thinking()).toBe(true);
    f.arbiter.dispose();
    expect(f.thinking()).toBe(false);
  });

  it("clears activePartialTurnId on empty or discarded barge-in so thinking never sticks", () => {
    const f = fixture();
    void f.arbiter.prepareTurn("lt_1", "Check the release notes")();
    expect(f.thinking()).toBe(true);

    // 1. Empty partial without turn_id clears an active barge-in partial.
    f.arbiter.receive({
      type: "user_partial",
      turn_id: "lt_2",
      text: "um",
    });
    expect(f.thinking()).toBe(false);
    f.arbiter.receive({
      type: "user_partial",
      text: "",
    });
    expect(f.thinking()).toBe(true);

    // 2. Empty partial with a rotated turn_id still clears the previous partial.
    f.arbiter.receive({
      type: "user_partial",
      turn_id: "lt_3",
      text: "wait",
    });
    expect(f.thinking()).toBe(false);
    f.arbiter.receive({
      type: "user_partial",
      turn_id: "lt_4",
      text: "   ",
    });
    expect(f.thinking()).toBe(true);

    // 3. Empty finalized user_turn clears the barge-in partial cleanly.
    f.arbiter.receive({
      type: "user_partial",
      turn_id: "lt_5",
      text: "uh",
    });
    expect(f.thinking()).toBe(false);
    f.arbiter.receive({
      type: "user_turn",
      turn_id: "lt_5",
      text: "",
    });
    expect(f.thinking()).toBe(true);

    // 4. Reply finishing for lt_1 clears any un-cleared barge-in partial cleanly.
    f.arbiter.receive({
      type: "user_partial",
      turn_id: "lt_6",
      text: "cough",
    });
    expect(f.thinking()).toBe(false);
    f.arbiter.receive({
      type: "reply_done",
      turn_id: "lt_1",
      text: "Here are the release notes.",
    });
    expect(f.thinking()).toBe(false);
  });

  it("tracks direct Voice Live tool activities, reply save states, interruption cutoffs, and background sources", () => {
    const f = fixture();
    void f.arbiter.prepareTurn("lt_1", "Check my schedule")();
    f.arbiter.receive({
      type: "tool_started",
      turn_id: "lt_1",
      call_id: "call_1",
      tool_name: "list_tasks",
      summary: "Checking tasks",
    });
    expect(f.toolActivities()).toEqual([
      {
        callId: "call_1",
        turnId: "lt_1",
        toolName: "list_tasks",
        state: "running",
        summary: "Checking tasks",
      },
    ]);
    expect(f.activeTurnId()).toBe("lt_1");

    f.arbiter.receive({
      type: "tool_finished",
      turn_id: "lt_1",
      call_id: "call_1",
      tool_name: "list_tasks",
      tool_status: "completed",
      summary: "Checked tasks",
    });
    expect(f.toolActivities()).toEqual([
      {
        callId: "call_1",
        turnId: "lt_1",
        toolName: "list_tasks",
        state: "completed",
        summary: "Checked tasks",
      },
    ]);

    f.arbiter.receive({
      type: "reply_delta",
      turn_id: "lt_1",
      text: "You have two tasks in flight and one waiting.",
    });
    f.arbiter.receive({
      type: "reply_interrupted",
      turn_id: "lt_1",
      text: "You have two tasks",
      interrupted: true,
      played_ms: 850,
    });
    expect(
      f.transcript().find((line) => line.id === "lt_1:reply"),
    ).toMatchObject({
      text: "You have two tasks",
      interrupted: true,
      playedMs: 850,
    });

    f.arbiter.receive({
      type: "reply_saved",
      turn_id: "lt_1",
      message_id: "msg-live-1",
      save_status: "accepted",
    });
    expect(
      f.transcript().find((line) => line.id === "lt_1:reply"),
    ).toMatchObject({
      messageId: "msg-live-1",
      saveState: "saved",
    });

    // Unheard pre-buffer interruption removes the empty reply line.
    void f.arbiter.prepareTurn("lt_2", "Second turn")();
    f.arbiter.receive({
      type: "reply_delta",
      turn_id: "lt_2",
      text: "Unheard words",
    });
    f.arbiter.receive({
      type: "reply_interrupted",
      turn_id: "lt_2",
      text: "",
      interrupted: true,
      played_ms: 0,
    });
    expect(
      f.transcript().find((line) => line.id === "lt_2:reply"),
    ).toBeUndefined();

    // Failed persistence marks saveState as failed so the row remains visible.
    void f.arbiter.prepareTurn("lt_3", "Third turn")();
    f.arbiter.receive({
      type: "reply_done",
      turn_id: "lt_3",
      text: "Saved later.",
    });
    f.arbiter.receive({
      type: "reply_save_failed",
      turn_id: "lt_3",
    });
    expect(
      f.transcript().find((line) => line.id === "lt_3:reply"),
    ).toMatchObject({
      saveState: "failed",
    });

    // Background speech attaches traceable source linkage.
    f.arbiter.receive({
      type: "speech_started",
      speech_id: "speech_handoff_1",
      source_kind: "handoff",
      source_room_id: "room-ops",
      source_message_id: "msg-handoff-1",
      source_label: "Ops",
    });
    f.arbiter.receive({
      type: "reply_delta",
      speech_id: "speech_handoff_1",
      text: "Ops asked for confirmation.",
    });
    f.arbiter.receive({
      type: "reply_done",
      speech_id: "speech_handoff_1",
      text: "Ops asked for confirmation.",
    });
    expect(
      f.transcript().find((line) => line.id === "speech_handoff_1"),
    ).toMatchObject({
      text: "Ops asked for confirmation.",
      source: {
        kind: "handoff",
        roomId: "room-ops",
        messageId: "msg-handoff-1",
        label: "Ops",
      },
    });
    f.arbiter.receive({
      type: "reply_saved",
      turn_id: "lt_3",
      speech_id: "speech_handoff_1",
      save_status: "accepted",
      message_id: "msg-update",
    });
    expect(
      f.transcript().find((line) => line.id === "speech_handoff_1"),
    ).toMatchObject({ messageId: "msg-update", saveState: "saved" });
    expect(
      f.transcript().find((line) => line.id === "lt_3:reply"),
    ).toMatchObject({
      saveState: "failed",
    });
  });
});
