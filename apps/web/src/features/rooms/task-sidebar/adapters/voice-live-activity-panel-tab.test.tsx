import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import type {
  TeamHubMessage,
  TeamHubVoiceLiveTurnActivity,
} from "@/features/teamhub/teamhub-types";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";
import {
  teamHubErrorResponse,
  type TestRouteHandler,
} from "@/test/teamhub-test-server";

import type { VoiceModeLivePresentation } from "../../chat/voice-mode/voice-mode-session";
import { VoiceLiveActivityPanelTab } from "./voice-live-activity-panel-tab";

let live: VoiceModeLivePresentation | undefined;
vi.mock("../../chat/voice-mode/voice-mode-session", () => ({
  useOptionalVoiceModeSession: () => ({
    session: live && { live, target: { roomId: "room-1" } },
  }),
}));

afterEach(() => {
  live = undefined;
});

const turn = { voice_session_id: "vs-1", turn_id: "lt_1" };
const activity: TeamHubVoiceLiveTurnActivity = {
  ...turn,
  room_id: "room-1",
  operations: [],
};
const tool = {
  call_id: "call_read",
  turn_id: turn.turn_id,
  tool_name: "read_page",
  state: "completed" as const,
  summary: "read_page · ok",
  created_at: "2026-12-10T10:00:00Z",
};

function reply(
  id: string,
  text: string,
  meta: Partial<TeamHubMessage["voice_live"]> = {},
): TeamHubMessage {
  return {
    attachments: [],
    author: {
      display_name: "Linger",
      id: "agent-1",
      kind: "agent",
      tenant_id: "tenant-1",
    },
    created_at: "2026-12-10T10:00:01Z",
    id,
    message_kind: "conversation",
    raw_message: text,
    room_id: "room-1",
    segments: [{ content: text, type: "text" }],
    tenant_id: "tenant-1",
    voice_live: { ...turn, role: "reply", ...meta },
  };
}

function setup(read: TestRouteHandler, messages: TeamHubMessage[] = []) {
  const runtime = createTestTeamHubRuntime();
  runtime.server.on("GET", "/v0/rooms/{roomId}/voice-live-activity", read);
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const panel = (items: TeamHubMessage[]) => (
    <QueryClientProvider client={client}>
      <TeamHubRuntimeProvider runtime={runtime}>
        <VoiceLiveActivityPanelTab
          actorId="agent-1"
          actorName="Linger"
          hidden={false}
          messages={items}
          roomId="room-1"
          tenantId="tenant-1"
          turnId={turn.turn_id}
          voiceSessionId={turn.voice_session_id}
        />
      </TeamHubRuntimeProvider>
    </QueryClientProvider>
  );
  const view = render(panel(messages));
  return {
    server: runtime.server,
    rerender: (items: TeamHubMessage[] = []) => view.rerender(panel(items)),
  };
}

describe("VoiceLiveActivityPanelTab", () => {
  it("shows tools followed by all direct outputs once, scoped to the selected Agent and turn", async () => {
    const first = reply("a", "Checking now.", { tool_call_count: 2 });
    const last = reply("b", "Two tasks.", { tool_call_count: 2 });
    const { server } = setup(
      () => ({
        ...activity,
        reply_message_id: last.id,
        interrupted: true,
        played_ms: 2400,
        operations: [
          tool,
          {
            ...tool,
            call_id: "call_tasks",
            tool_name: "list_tasks",
            status: "tool_failed",
            summary: "list_tasks · tool_failed",
          },
        ],
      }),
      [
        last,
        first,
        first,
        reply("c", "Other session", { voice_session_id: "vs-2" }),
        reply("d", "Other turn", { turn_id: "lt_2" }),
        {
          ...reply("e", "Other Agent"),
          author: { ...first.author, id: "agent-2" },
        },
        reply("f", "Background announcement", {
          update: { speech_id: "news", sources: [] },
        }),
      ],
    );
    expect(screen.getByText("Two tasks.")).toBeVisible();
    expect(await screen.findByText("Read page")).toBeVisible();
    expect(screen.getByText("Check tasks")).toBeVisible();
    expect(screen.getByText("Failed")).toBeVisible();
    expect(screen.getByTestId("voice-live-reply-output").textContent).toBe(
      "Checking now.Playback interrupted after 2sTwo tasks.",
    );
    expect(server.requests).toHaveLength(1);
    const url = new URL(server.requests[0]!.url);
    expect(url.pathname).toBe("/v0/rooms/room-1/voice-live-activity");
    expect(Object.fromEntries(url.searchParams)).toEqual(turn);
  });

  it("shows the played portion immediately for zero-tool replies and keeps it on a partial failure", async () => {
    const read = vi
      .fn<TestRouteHandler>()
      .mockReturnValueOnce(teamHubErrorResponse(503, "UNAVAILABLE"))
      .mockReturnValue({ ...activity, reply_message_id: "a" });
    setup(read, [
      reply("a", "One, this is where we begin. Two, the count is", {
        interrupted: true,
        played_ms: 3657,
        tool_call_count: 0,
      }),
    ]);
    expect(screen.getByText("Playback interrupted after 4s")).toBeVisible();
    expect(await screen.findByRole("alert")).toBeVisible();
    expect(screen.getByText(/One, this is where we begin/)).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    await waitFor(() => expect(screen.queryByRole("alert")).toBeNull());
    expect(screen.getByText("Playback interrupted after 4s")).toBeVisible();
    expect(screen.queryByTestId("voice-live-operations-list")).toBeNull();
  });

  it("uses the exact linked Room message when the reply is outside the loaded page", async () => {
    const { server } = setup(() => ({ ...activity, reply_message_id: "a" }));
    server.on("GET", "/v0/rooms/{roomId}/messages/{messageId}", ({ params }) =>
      reply(params.messageId!, "Hello there, friend."),
    );
    expect(await screen.findByText("Hello there, friend.")).toBeVisible();
    expect(server.requests).toHaveLength(2);
    expect(new URL(server.requests[1]!.url).pathname).toBe(
      "/v0/rooms/room-1/messages/a",
    );
  });

  it("holds live tool results and the interrupted transcript until Room settlement without duplicating them", async () => {
    live = {
      soundOff: false,
      waking: false,
      voiceSessionId: turn.voice_session_id,
      activeTurnId: turn.turn_id,
      thinking: true,
      transcript: [{ id: "lt_2:reply", speaker: "live", text: "Another turn" }],
    };
    const read = vi.fn<TestRouteHandler>(() => activity);
    const { rerender } = setup(read);
    await waitFor(() => expect(read).toHaveBeenCalledOnce());
    expect(screen.getByRole("status")).toHaveTextContent("Working");
    expect(screen.queryByText("Another turn")).toBeNull();
    expect(screen.queryByText("No voice activity yet")).toBeNull();
    const running = {
      callId: tool.call_id,
      turnId: turn.turn_id,
      toolName: tool.tool_name,
      state: "running" as const,
    };
    live = { ...live, toolActivities: [running] };
    rerender();
    expect(screen.getByText("Read page")).toBeVisible();
    read.mockReturnValue({
      ...activity,
      operations: [{ ...tool, state: "running", summary: "Still running" }],
    });
    live = {
      ...live,
      thinking: false,
      activeTurnId: undefined,
      toolActivities: [
        { ...running, state: "completed", summary: "Page checked" },
      ],
      transcript: [
        {
          id: "lt_1:reply",
          speaker: "live",
          text: "One, two",
          interrupted: true,
          playedMs: 3657,
        },
      ],
    };
    rerender();
    expect(screen.getByText("One, two")).toBeVisible();
    await waitFor(() => expect(read).toHaveBeenCalledTimes(2));
    expect(screen.getByText("Page checked")).toBeVisible();
    expect(screen.getByText("Playback interrupted after 4s")).toBeVisible();
    read.mockReturnValue({
      ...activity,
      reply_message_id: "a",
      operations: [tool],
    });
    const output = screen.getByText("One, two").closest("li");
    live = undefined;
    rerender();
    expect(screen.getByText("Page checked")).toBeVisible();
    expect(screen.getByText("One, two")).toBeVisible();
    const settled = reply("a", "One, two.", {
      interrupted: true,
      played_ms: 3657,
    });
    rerender([settled]);
    expect(screen.getAllByText(/One, two/)).toHaveLength(1);
    expect(screen.getByText("One, two.").closest("li")).toBe(output);
    expect(await screen.findByText("read_page · ok")).toBeVisible();
    expect(screen.getAllByText("Playback interrupted after 4s")).toHaveLength(
      1,
    );
    expect(screen.getAllByText("Read page")).toHaveLength(1);
    expect(screen.getByText("One, two.")).toBeVisible();
  });
});
