import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { TeamHubMessage } from "@/features/teamhub/teamhub-types";
import { AgentStatusAvatar } from "./agent-status-avatar";
import { AgentAvatarStatusContext } from "./agent-avatar-status-context";

describe("Agent status avatar", () => {
  it("opens the Agent profile on an idle avatar click and activity from its hover card", () => {
    const onOpenProfile = vi.fn();
    const onOpenActivityLog = vi.fn();
    render(
      <AgentAvatarStatusContext.Provider
        value={{ statuses: new Map(), onOpenProfile, onOpenActivityLog }}
      >
        <AgentStatusAvatar actorId="codex" name="Codex" />
      </AgentAvatarStatusContext.Provider>,
    );
    const avatar = screen.getByRole("button", { name: "Open Codex profile" });
    fireEvent.click(avatar);
    expect(onOpenProfile).toHaveBeenCalledWith("codex");
    fireEvent.pointerEnter(avatar, { pointerType: "mouse" });
    expect(
      screen.queryByRole("menuitem", { name: "Open Agent info" }),
    ).toBeNull();
    fireEvent.click(screen.getByRole("menuitem", { name: "View activity" }));
    expect(onOpenActivityLog).toHaveBeenCalledWith("codex");
  });

  it("shows the live status and opens Activity without opening the profile", () => {
    const onOpenProfile = vi.fn();
    const onOpenActivityLog = vi.fn();
    render(
      <AgentAvatarStatusContext.Provider
        value={{ statuses: new Map(), onOpenProfile, onOpenActivityLog }}
      >
        <AgentStatusAvatar
          actorId="codex"
          name="Codex"
          status={{
            status: "Working",
            activities: [{ id: "a", label: "Read document" }],
          }}
        />
      </AgentAvatarStatusContext.Provider>,
    );
    fireEvent.click(screen.getByRole("button", { name: "Open Codex status" }));
    expect(screen.getByText("Read document")).toBeVisible();
    fireEvent.click(screen.getByRole("menuitem", { name: "View activity" }));
    expect(onOpenActivityLog).toHaveBeenCalledWith("codex");
    expect(onOpenProfile).not.toHaveBeenCalled();
  });

  it.each([
    { turnId: "lt_pure", tools: 0, update: false },
    { turnId: "lt_tools", tools: 1, update: false },
    { turnId: "lt_realtime", tools: undefined, update: false },
    { turnId: "lt_update", tools: 0, update: true },
    { turnId: "lt_group", tools: 1, update: false, owner: "human-2" },
    {
      turnId: "lt_broadcast",
      tools: undefined,
      update: false,
      owner: "human-2",
    },
    { turnId: "lt_legacy", tools: 1, update: false, owner: null },
  ])(
    "offers View activity only on direct replies ($turnId)",
    ({ turnId, tools, update, owner = "human-1" }) => {
      const onOpenActivityLog = vi.fn();
      const message: TeamHubMessage = {
        attachments: [],
        author: {
          display_name: "Codex",
          id: "codex",
          kind: "agent",
          tenant_id: "tenant-1",
        },
        created_at: "2026-12-10T10:00:00Z",
        id: "msg-voice-1",
        message_kind: "conversation",
        raw_message: "Hello!",
        room_id: "room-1",
        segments: [{ content: "Hello!", type: "text" }],
        tenant_id: "tenant-1",
        voice_live: {
          voice_session_id: "vs-1",
          turn_id: turnId,
          owner_actor_id: owner ?? undefined,
          role: "reply",
          tool_call_count: tools,
          update: update
            ? {
                speech_id: "speech-1",
                sources: [
                  {
                    source_kind: "task",
                    task_id: "task-1",
                    source_label: "Build",
                  },
                ],
              }
            : undefined,
        },
      };
      render(
        <AgentAvatarStatusContext.Provider
          value={{
            currentActorId: "human-1",
            statuses: new Map(),
            onOpenProfile: vi.fn(),
            onOpenActivityLog,
          }}
        >
          <AgentStatusAvatar actorId="codex" message={message} name="Codex" />
        </AgentAvatarStatusContext.Provider>,
      );
      fireEvent.pointerEnter(
        screen.getByRole("button", { name: "Open Codex profile" }),
        { pointerType: "mouse" },
      );
      expect(screen.getByText("Codex")).toBeVisible();
      if (update || owner !== "human-1") {
        expect(
          screen.queryByRole("menuitem", { name: "View activity" }),
        ).toBeNull();
      } else {
        fireEvent.click(
          screen.getByRole("menuitem", { name: "View activity" }),
        );
        expect(onOpenActivityLog).toHaveBeenCalledWith("codex", message);
      }
    },
  );
});
