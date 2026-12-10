// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";

import { QueryClient } from "@tanstack/react-query";
import { roomMessagesQueryKey } from "@/features/rooms/room-queries";
import { voiceSettingsQueryKey } from "@/features/voice-settings/voice-settings-queries";
import type { TeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import type { TeamHubVoiceLiveRuntimeEvent } from "@/features/teamhub/teamhub-types";
import type {
  VoiceModeConnection,
  VoiceModeEvent,
} from "./voice-mode-controller";
import type { VoiceModeSession } from "./voice-mode-session";
import {
  createVoiceModeSessionEngine,
  runVoiceModeSession,
} from "./voice-mode-session-engine";

interface Opened {
  receive: (event: VoiceModeEvent) => void;
  runtime?: (event: TeamHubVoiceLiveRuntimeEvent) => void;
  fail: (error: unknown) => void;
  onSilenceChange?: (silent: boolean) => void;
  microphone?: (microphone: {
    setMuted: (muted: boolean) => Promise<void>;
  }) => void;
  onConnection?: (connection: unknown) => void;
  channel?: (connection: unknown) => void;
  providerReady?: (ready: boolean) => void;
}

const live = vi.hoisted(() => ({
  failToOpen: false,
  providerReady: true,
  opened: undefined as undefined | Opened,
  connection: {
    voiceSessionId: "live-session",
    active: vi.fn(() => true),
    send: vi.fn(),
    setSoundOff: vi.fn(),
    setMuted: vi.fn(async () => undefined),
    commit: async () => undefined,
    close: vi.fn(async () => undefined),
  },
}));
vi.mock("./live/voice-live-transport", () => ({
  openVoiceLive: async (input: Opened) => {
    live.opened = input;
    if (live.failToOpen) throw new Error("LIVE_UNAVAILABLE");
    input.channel?.(live.connection);
    input.providerReady?.(live.providerReady);
    return live.connection;
  },
}));
const dictation = vi.hoisted(() => ({
  opened: undefined as undefined | Opened,
  open: vi.fn(),
  close: vi.fn(async () => undefined),
  setSoundOff: vi.fn(),
  speakReply: vi.fn(),
  cancelReplySpeech: vi.fn(),
}));
vi.mock("./voice-mode-transport", () => ({
  openVoiceMode: async (input: Opened) => {
    dictation.opened = input;
    dictation.open();
    const conn = {
      close: dictation.close,
      commit: async () => undefined,
      setMuted: async () => undefined,
      setSoundOff: dictation.setSoundOff,
      speakReply: dictation.speakReply,
      cancelReplySpeech: dictation.cancelReplySpeech,
    };
    input.onConnection?.(conn);
    return conn;
  },
}));
vi.mock("./commands/voice-turn-runner", () => ({
  handleVoiceTurn: async () => "chat",
  voiceTurnSends: (outcome: string) => outcome === "chat",
}));
const sender = vi.hoisted(() => ({
  keepUnsentVoiceText: vi.fn(),
  sendVoiceTurnToRoom: vi.fn<(input: unknown) => Promise<void>>(
    async () => undefined,
  ),
}));
vi.mock("./voice-mode-room-sender", () => sender);

const target = {
  accountId: "account-1",
  roomId: "room-voice",
  roomName: "Codex",
  tenantId: "tenant-northstar",
};
const prefix = { body: "", documentReferences: [], mentions: [] };

function start() {
  let session: VoiceModeSession | undefined;
  const engine = createVoiceModeSessionEngine({
    bindings: new Map(),
    deps: () => ({
      hardware: null,
      queryClient: undefined,
      runtime: {
        client: {},
        composition: { kind: "plain" },
      } as unknown as TeamHubRuntime,
    }),
    publish: (next) => {
      session = next;
    },
    publishLevel: vi.fn(),
  });
  engine.start(target, prefix, { dictation: true, live: true });
  return { engine, session: () => session };
}

afterEach(() => {
  vi.clearAllMocks();
  live.failToOpen = false;
  live.opened = undefined;
  live.providerReady = true;
  dictation.opened = undefined;
  live.connection.active.mockReturnValue(true);
});

describe("Voice Mode session engine live mode", () => {
  it("falls back to dictation when the live session cannot open", async () => {
    live.failToOpen = true;
    const { engine, session } = start();
    await vi.waitFor(() => expect(dictation.open).toHaveBeenCalledOnce());
    await vi.waitFor(() => expect(session()?.state.status).toBe("listening"));
    expect(session()?.live).toBeUndefined();
    engine.dispose();
  });

  it("falls back once the live session fails, keeping unsent words and sending them once", async () => {
    const { engine, session } = start();
    await vi.waitFor(() => expect(session()?.state.status).toBe("listening"));
    expect(session()?.live).toEqual({
      soundOff: false,
      thinking: false,
      transcript: [],
      voiceSessionId: "live-session",
      waking: false,
    });

    live.opened!.receive({
      kind: "partial",
      text: "Not done yet",
      endOffsetMs: 1,
    });
    // Heard, but the live session dies before its verdict reaches it.
    live.connection.active.mockReturnValue(false);
    live.opened!.receive({
      kind: "turn",
      id: "lt_1",
      text: "Summarize it for me",
      endOffsetMs: 2,
    });
    live.opened!.receive({ kind: "partial", text: "Going on", endOffsetMs: 3 });
    live.opened!.fail(new Error("session_failure"));

    await vi.waitFor(() => expect(dictation.open).toHaveBeenCalledOnce());
    expect(live.connection.close).toHaveBeenCalled();
    expect(session()?.live).toBeUndefined();
    await vi.waitFor(() =>
      expect(sender.sendVoiceTurnToRoom).toHaveBeenCalledOnce(),
    );
    // Fallback marks the turn with fallback: true so TeamHub resolves ownership
    // authoritatively (waking Room Agents if unanswered, fencing late tools).
    expect(sender.sendVoiceTurnToRoom).toHaveBeenCalledWith(
      expect.objectContaining({
        eventId: "lt_1",
        text: "Summarize it for me",
        voiceLiveTurn: {
          voice_session_id: "live-session",
          turn_id: "lt_1",
          fallback: true,
        },
      }),
    );
    // The words still being spoken carry over into dictation.
    await vi.waitFor(() => expect(session()?.state.text).toBe("Going on"));
    engine.dispose();
  });

  it("stays waking up while it listens until the live model is connected", async () => {
    live.providerReady = false;
    const { engine, session } = start();
    await vi.waitFor(() => expect(session()?.state.status).toBe("listening"));
    expect(session()?.live?.waking).toBe(true);
    live.opened!.providerReady!(true);
    expect(session()?.live?.waking).toBe(false);
    // A provider reconnect wakes it up again.
    live.opened!.providerReady!(false);
    expect(session()?.live?.waking).toBe(true);
    engine.dispose();
  });

  it("turns the reply sound off without muting the microphone", async () => {
    const { engine, session } = start();
    await vi.waitFor(() => expect(session()?.state.status).toBe("listening"));

    engine.setSoundOff(true);
    expect(live.connection.setSoundOff).toHaveBeenCalledWith(true);
    expect(session()).toEqual(
      expect.objectContaining({
        live: {
          soundOff: true,
          thinking: false,
          transcript: [],
          voiceSessionId: "live-session",
          waking: false,
        },
        muted: false,
      }),
    );
    expect(live.connection.setMuted).not.toHaveBeenCalled();

    await engine.setMuted(true);
    expect(live.connection.setMuted).toHaveBeenCalledWith(true);
    expect(session()?.live?.soundOff).toBe(true);
    expect(live.connection.setSoundOff).toHaveBeenCalledOnce();
    engine.dispose();
  });

  it("opens the current thinking turn even when an older tool finishes late", async () => {
    const { engine, session } = start();
    await vi.waitFor(() => expect(session()?.state.status).toBe("listening"));
    const tool = {
      turn_id: "lt_1",
      call_id: "call-1",
      tool_name: "list_tasks",
    };
    live.opened!.receive({
      kind: "turn",
      id: "lt_1",
      text: "Check tasks",
      endOffsetMs: 1,
    });
    live.opened!.runtime!({ type: "tool_started", ...tool });
    live.opened!.runtime!({
      type: "reply_done",
      turn_id: "lt_1",
      text: "Done",
    });
    live.opened!.receive({
      kind: "turn",
      id: "lt_2",
      text: "Say hello",
      endOffsetMs: 2,
    });
    live.opened!.runtime!({ type: "tool_finished", ...tool });
    expect(session()?.live?.activeTurnId).toBe("lt_2");
    live.opened!.runtime!({
      type: "reply_done",
      turn_id: "lt_2",
      text: "Hello",
    });
    expect(session()?.live?.activeTurnId).toBeUndefined();
    engine.dispose();
  });

  it("exposes live thinking while waiting for the first reply delta", async () => {
    const { engine, session } = start();
    await vi.waitFor(() => expect(session()?.state.status).toBe("listening"));
    expect(session()?.live?.thinking).toBe(false);

    live.opened!.receive({
      kind: "turn",
      id: "lt_1",
      text: "Check my schedule",
      endOffsetMs: 2,
    });
    expect(session()?.live?.thinking).toBe(true);

    live.opened!.runtime!({
      type: "reply_delta",
      turn_id: "lt_1",
      text: "Sure.",
    });
    expect(session()?.live?.thinking).toBe(false);
    engine.dispose();
  });

  it("tracks sustained microphone silence and clears it when muted or falling back", async () => {
    const { engine, session } = start();
    await vi.waitFor(() => expect(session()?.state.status).toBe("listening"));
    expect(session()?.microphoneSilent).toBe(false);

    live.opened!.onSilenceChange?.(true);
    expect(session()?.microphoneSilent).toBe(true);

    // Muting clears the warning immediately and ignores silent updates while muted.
    await engine.setMuted(true);
    expect(session()?.microphoneSilent).toBe(false);
    live.opened!.onSilenceChange?.(true);
    expect(session()?.microphoneSilent).toBe(false);

    await engine.setMuted(false);
    live.opened!.onSilenceChange?.(true);
    expect(session()?.microphoneSilent).toBe(true);

    // Falling back to dictation clears the live silence flag.
    live.opened!.fail(new Error("session_failure"));
    await vi.waitFor(() => expect(dictation.open).toHaveBeenCalledOnce());
    expect(session()?.microphoneSilent).toBe(false);

    // Dictation also forwards silence updates.
    dictation.opened!.onSilenceChange?.(true);
    expect(session()?.microphoneSilent).toBe(true);
    dictation.opened!.onSilenceChange?.(false);
    expect(session()?.microphoneSilent).toBe(false);
    engine.dispose();
  });

  it("keeps a dictation turn visible until queued and tracks its committed message ID", async () => {
    let session: VoiceModeSession | undefined;
    let queueTurn!: () => void;
    let commitTurn!: (messageId: string) => void;
    let finishTurn!: () => void;
    const bindings = new Map();
    bindings.set(target.roomId, {
      onChange: vi.fn(),
      prepareSend:
        () =>
        (
          _voiceLiveTurn?: unknown,
          onQueued?: () => void,
          onCommitted?: (messageId: string) => void,
        ) =>
          new Promise<void>((resolve) => {
            queueTurn = () => onQueued?.();
            commitTurn = (messageId) => onCommitted?.(messageId);
            finishTurn = resolve;
          }),
    });
    const engine = createVoiceModeSessionEngine({
      bindings,
      deps: () => ({
        hardware: null,
        queryClient: undefined,
        runtime: {
          client: {},
          composition: { kind: "plain" },
        } as unknown as TeamHubRuntime,
      }),
      publish: (next) => {
        session = next;
      },
      publishLevel: vi.fn(),
    });
    engine.start(target, prefix, { dictation: true, live: false });
    await vi.waitFor(() => expect(session?.state.status).toBe("listening"));

    dictation.opened!.receive({
      kind: "turn",
      id: "dt_1",
      text: "Check the schedule",
      endOffsetMs: 1_000,
    });
    await vi.waitFor(() => expect(queueTurn).toBeDefined());
    expect(session?.state.text).toBe("Check the schedule");
    expect(session?.state.sendingText).toBeUndefined();
    expect(session?.state.sendingMessageId).toBeUndefined();

    queueTurn();
    expect(session?.state.text).toBe("");
    expect(session?.state.sendingText).toBe("Check the schedule");
    expect(session?.state.sendingMessageId).toBeUndefined();

    commitTurn("msg-42");
    expect(session?.state.sendingText).toBe("Check the schedule");
    expect(session?.state.sendingMessageId).toBe("msg-42");

    finishTurn();
    await vi.waitFor(() => expect(session?.state.sendingText).toBeUndefined());
    expect(session?.state.sendingMessageId).toBeUndefined();
    expect(dictation.cancelReplySpeech).toHaveBeenCalledWith("user_turn");
    engine.dispose();
  });

  it.each(["soundOff", "cancelReplySpeech"])(
    "clears the pending dictation queue on %s",
    async (action) => {
      const queryClient = new QueryClient();
      queryClient.setQueryData(voiceSettingsQueryKey(target.tenantId), {
        tts_engine: "local",
      });
      let connection: VoiceModeConnection | undefined;
      let finishFirst!: () => void;
      const first = new Promise<"idle">((resolve) => {
        finishFirst = () => resolve("idle");
      });
      dictation.speakReply.mockReturnValueOnce(first);
      const stop = runVoiceModeSession({
        abortRef: { current: undefined },
        binding: () => undefined,
        entered: () => true,
        exitByVoice: vi.fn(),
        hardware: () => null,
        modes: { dictation: true, live: false },
        onDictationConnection: (opened) => {
          connection = opened;
        },
        onLevel: vi.fn(),
        onLive: vi.fn(),
        onState: vi.fn(),
        prefix,
        present: vi.fn(),
        queryClient,
        runtime: {
          client: {},
          composition: { kind: "plain" },
        } as unknown as TeamHubRuntime,
        setController: vi.fn(),
        soundOff: () => false,
        startedAt: "2026-12-02T10:00:00Z",
        target,
      });
      await vi.waitFor(() => expect(connection).toBeDefined());
      const append = (ids: string[]) =>
        queryClient.setQueryData(
          roomMessagesQueryKey(target.tenantId, target.roomId),
          {
            pageParams: [undefined],
            pages: [
              {
                items: ids.map((id, index) => ({
                  id,
                  author: { kind: "agent", id: "agent-" + id },
                  raw_message: id,
                  created_at: `2026-12-02T10:00:0${index + 1}Z`,
                })),
              },
            ],
          },
        );
      append(["first", "second"]);
      await vi.waitFor(() =>
        expect(dictation.speakReply).toHaveBeenCalledOnce(),
      );
      if (action === "soundOff") {
        connection?.setSoundOff?.(true);
        connection?.setSoundOff?.(false);
      } else connection?.cancelReplySpeech?.("user_turn");
      finishFirst();
      append(["first", "second", "next"]);
      await vi.waitFor(() =>
        expect(
          dictation.speakReply.mock.calls.map(([reply]) => reply.messageId),
        ).toEqual(["first", "next"]),
      );
      stop();
    },
  );

  it("exposes replySoundOff in non-Live Voice Mode and forwards setSoundOff without muting the microphone", async () => {
    let session: VoiceModeSession | undefined;
    const engine = createVoiceModeSessionEngine({
      bindings: new Map(),
      deps: () => ({
        hardware: null,
        queryClient: undefined,
        runtime: {
          client: {},
          composition: { kind: "plain" },
        } as unknown as TeamHubRuntime,
      }),
      publish: (next) => {
        session = next;
      },
      publishLevel: vi.fn(),
    });
    engine.start(target, prefix, { dictation: true, live: false });
    await vi.waitFor(() => expect(session?.state.status).toBe("listening"));
    expect(session?.live).toBeUndefined();
    expect(session?.replySoundOff).toBe(false);

    engine.setSoundOff(true);
    expect(dictation.setSoundOff).toHaveBeenCalledWith(true);
    expect(session?.replySoundOff).toBe(true);
    expect(session?.muted).toBe(false);
    engine.dispose();
  });
});
