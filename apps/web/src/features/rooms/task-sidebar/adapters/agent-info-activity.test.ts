import { describe, expect, it } from "vitest";

import type {
  TeamHubMessage,
  TeamHubRunStatus,
} from "@/features/teamhub/teamhub-types";

import { agentInfoActivityEntries } from "./agent-info-activity";

describe("agentInfoActivityEntries", () => {
  it("labels each turn with the Human question and keeps previous peer turns out", () => {
    const humanBuild = humanMessage(
      "msg-build",
      "Help me make a social card expert Agent",
      "2026-09-17T09:05:00Z",
    );
    const previousReply = agentMessage(
      "msg-previous-agent",
      "previous-agent",
      "Got it, I will build a Social Card expert Agent.",
      "2026-09-17T09:05:10Z",
      humanBuild.id,
    );
    const humanAsk = humanMessage(
      "msg-ask",
      "What can you do",
      "2026-09-17T09:31:00Z",
    );
    const agentReply = agentMessage(
      "msg-agent",
      "agent-1",
      "I am a social media card design expert.",
      "2026-09-17T09:32:00Z",
      humanAsk.id,
    );

    const entries = agentInfoActivityEntries(
      [humanBuild, previousReply, humanAsk, agentReply],
      {
        actorId: "agent-1",
        runStatuses: [
          testRunStatus(
            "run-status-previous-agent",
            "previous-agent",
            "2026-09-17T09:05:05Z",
          ),
          testRunStatus("run-status-agent", "agent-1", "2026-09-17T09:31:05Z"),
        ],
      },
    );

    expect(entries).toEqual([
      {
        createdAt: "2026-09-17T09:31:05Z",
        runStatusId: "run-status-agent",
        id: "run-status-agent",
        promptText: "What can you do",
      },
    ]);
  });

  it("keeps one activity when this Agent's reply answers the Run Status's question", () => {
    const humanBuild = humanMessage(
      "msg-build",
      "help me make a social card expert agent",
      "2026-09-17T09:03:00Z",
    );
    const previousReply = agentMessage(
      "msg-previous-agent",
      "previous-agent",
      "Got it, I will build a Social Card expert Agent.",
      "2026-09-17T09:04:00Z",
      humanBuild.id,
    );
    const humanAsk = humanMessage(
      "msg-ask",
      "What can you do",
      "2026-09-17T09:31:44Z",
    );
    const agentReply = agentMessage(
      "msg-agent",
      "agent-1",
      "I am a social media card design expert.",
      "2026-09-17T09:32:09Z",
    );

    const entries = agentInfoActivityEntries(
      [humanBuild, previousReply, humanAsk, agentReply],
      {
        actorId: "agent-1",
        runStatuses: [
          testRunStatus("run-status-agent", "agent-1", "2026-09-17T09:31:46Z"),
        ],
      },
    );

    expect(entries).toEqual([
      {
        createdAt: "2026-09-17T09:31:46Z",
        runStatusId: "run-status-agent",
        id: "run-status-agent",
        promptText: "What can you do",
      },
    ]);
  });

  it("uses this Agent's completed reply as an activity even when no Run Status is loaded", () => {
    const humanBuild = humanMessage(
      "msg-build",
      "help me make a social card expert agent",
      "2026-09-17T09:03:00Z",
    );
    const previousReply = agentMessage(
      "msg-previous-agent",
      "previous-agent",
      "Got it, I will build a Social Card expert Agent.",
      "2026-09-17T09:04:00Z",
      humanBuild.id,
    );
    const humanAsk = humanMessage(
      "msg-ask",
      "What can you do",
      "2026-09-17T09:31:44Z",
    );
    const agentReply = agentMessage(
      "msg-agent",
      "agent-1",
      "I am a social media card design expert.",
      "2026-09-17T09:32:09Z",
    );

    const entries = agentInfoActivityEntries(
      [humanBuild, previousReply, humanAsk, agentReply],
      { actorId: "agent-1", runStatuses: [] },
    );

    expect(entries).toEqual([
      {
        createdAt: "2026-09-17T09:32:09Z",
        id: "msg-agent",
        promptText: "What can you do",
      },
    ]);
  });

  it("attributes Runs via source_message_ids instead of misattributing to an intervening spoken Voice Live turn", () => {
    const typedPrompt = humanMessage(
      "msg-typed",
      "Build the Q4 deck",
      "2026-09-17T09:00:00Z",
    );
    const spokenTurn: TeamHubMessage = {
      ...humanMessage(
        "msg-spoken",
        "What time is lunch?",
        "2026-09-17T09:00:30Z",
      ),
      voice_live: {
        owner_actor_id: "human-1",
        voice_session_id: "vs-1",
        turn_id: "lt_1",
        role: "human",
      },
    };
    const spokenPureReply: TeamHubMessage = {
      ...agentMessage(
        "msg-spoken-reply",
        "agent-1",
        "Lunch is at noon.",
        "2026-09-17T09:00:32Z",
      ),
      voice_live: {
        owner_actor_id: "human-1",
        voice_session_id: "vs-1",
        turn_id: "lt_1",
        role: "reply",
        human_message_id: "msg-spoken",
        tool_call_count: 0,
      },
    };
    const deckRun: TeamHubRunStatus = {
      ...testRunStatus("run-deck", "agent-1", "2026-09-17T09:01:00Z"),
      source_message_ids: ["msg-typed"],
    };
    const deckReply: TeamHubMessage = {
      ...agentMessage(
        "msg-deck-reply",
        "agent-1",
        "Here is the Q4 deck.",
        "2026-09-17T09:02:00Z",
      ),
      local_run_id: "run-deck",
    };

    const entries = agentInfoActivityEntries(
      [typedPrompt, spokenTurn, spokenPureReply, deckReply],
      { actorId: "agent-1", currentActorId: "human-1", runStatuses: [deckRun] },
    );

    expect(entries).toEqual([
      {
        createdAt: "2026-09-17T09:01:00Z",
        runStatusId: "run-deck",
        id: "run-deck",
        promptText: "Build the Q4 deck",
      },
      {
        createdAt: "2026-09-17T09:00:32Z",
        id: "voice:vs-1:lt_1",
        promptText: "What time is lunch?",
        voiceSessionId: "vs-1",
        voiceTurnId: "lt_1",
      },
    ]);
  });

  it("keeps one entry per spoken input through tools, speech, interruption and a follow-up", () => {
    const turns = [
      ["lt_tools", "Check my running tasks", "One task is running."],
      ["lt_hello", "Just say hello", "Hello there, friend."],
      ["lt_barge", "Count to thirty", "One, two"],
      ["lt_stop", "Stop right there", "Understood."],
    ] as const;
    const messages = turns.flatMap(
      ([turnId, prompt, answer], index): TeamHubMessage[] => {
        const identity = {
          owner_actor_id: "human-1",
          voice_session_id: "vs-2",
          turn_id: turnId,
        };
        const human = humanMessage(
          `question-${index}`,
          `  ${prompt}  `,
          `2026-09-17T10:00:${index}0Z`,
        );
        return [
          { ...human, voice_live: { ...identity, role: "human" } },
          {
            ...agentMessage(
              `reply-${index}`,
              "agent-1",
              answer,
              `2026-09-17T10:00:${index}5Z`,
            ),
            voice_live: {
              ...identity,
              role: "reply",
              ...(index === 1 ? {} : { human_message_id: human.id }),
              ...(index === 2 ? { interrupted: true, played_ms: 3657 } : {}),
              ...(index === 3 ? {} : { tool_call_count: index === 0 ? 2 : 0 }),
            },
          },
        ];
      },
    );
    for (const currentActorId of ["human-2", undefined]) {
      expect(
        agentInfoActivityEntries(messages, {
          actorId: "agent-1",
          currentActorId,
          runStatuses: [],
        }),
      ).toEqual([]);
    }
    const first = messages[1]!;
    expect(
      agentInfoActivityEntries(
        [
          {
            ...first,
            voice_live: { ...first.voice_live!, owner_actor_id: undefined },
          },
        ],
        { actorId: "agent-1", currentActorId: "human-1", runStatuses: [] },
      ),
    ).toEqual([]);
    const update: TeamHubMessage = {
      ...agentMessage(
        "update",
        "agent-1",
        "Background task finished.",
        "2026-09-17T10:00:40Z",
      ),
      voice_live: {
        ...first.voice_live!,
        update: {
          speech_id: "speech-1",
          sources: [
            { source_kind: "task", task_id: "task-1", source_label: "Build" },
          ],
        },
      },
    };
    const entries = agentInfoActivityEntries(
      [
        update,
        { ...first, id: "second-reply", created_at: "2026-09-17T10:00:08Z" },
        ...messages.reverse(),
      ],
      {
        actorId: "agent-1",
        currentActorId: "human-1",
        runStatuses: [
          testRunStatus("run-independent", "agent-1", "2026-09-17T10:01:00Z"),
        ],
      },
    );
    expect(entries).toEqual(
      turns
        .map(([turnId, promptText], index) => ({
          createdAt: `2026-09-17T10:00:${index}5Z`,
          id: `voice:vs-2:${turnId}`,
          promptText,
          voiceSessionId: "vs-2",
          voiceTurnId: turnId,
        }))
        .reverse(),
    );
  });
});

function humanMessage(
  id: string,
  body: string,
  createdAt: string,
): TeamHubMessage {
  return {
    attachments: [],
    author: {
      display_name: "Alex Doe",
      id: "human-1",
      kind: "human",
      tenant_id: "tenant-1",
    },
    created_at: createdAt,
    id,
    message_kind: "conversation",
    raw_message: body,
    room_id: "room-1",
    segments: [{ content: body, type: "text" }],
    tenant_id: "tenant-1",
  };
}

function agentMessage(
  id: string,
  actorId: string,
  body: string,
  createdAt: string,
  replyTo?: string,
): TeamHubMessage {
  return {
    attachments: [],
    author: {
      display_name: actorId === "agent-1" ? "Social Card" : "Previous Agent",
      id: actorId,
      kind: "agent",
      tenant_id: "tenant-1",
    },
    created_at: createdAt,
    id,
    message_kind: "conversation",
    raw_message: body,
    ...(replyTo ? { reply_to_message_id: replyTo } : {}),
    room_id: "room-1",
    segments: [{ content: body, type: "text" }],
    tenant_id: "tenant-1",
  };
}

function testRunStatus(
  id: string,
  agentId: string,
  createdAt: string,
): TeamHubRunStatus {
  return {
    agent: {
      display_name: agentId,
      id: agentId,
      kind: "agent",
    },
    created_at: createdAt,
    id,
    run_id: id,
    replied: false,
    revision: 1,
    room_id: "room-1",
    status: "completed",
    updated_at: createdAt,
  };
}
