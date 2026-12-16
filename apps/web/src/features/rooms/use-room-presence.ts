import { useCallback, useEffect, useRef } from "react";

import { teamHubDone } from "@/features/teamhub/teamhub-api";
import type { TeamHubClient } from "@/features/teamhub/teamhub-client";

/** TeamHub drops repeats inside the same window. */
const PRESENCE_RESEND_MS = 15_000;
/** Shorter than the 30-second unused preparation window, so it never lapses. */
export const PRESENCE_HEARTBEAT_MS = 20_000;
/** A visible Room with no input for this long stops sending presence hints. */
export const PRESENCE_ACTIVITY_WINDOW_MS = 5 * 60_000;
/** The first hint waits this long so quick pass-through visits send nothing. */
export const PRESENCE_FIRST_HINT_DWELL_MS = 1_200;

/** Minimum non-whitespace Unicode code points before scheduling a compose hint. */
export const COMPOSE_WARMUP_MIN_CODE_POINTS = 2;
/** Dwell after crossing the typing threshold before sending intent=compose. */
export const COMPOSE_WARMUP_DWELL_MS = 500;
/** Single-edit jump treated as paste or voice dictation for a shorter dwell. */
export const COMPOSE_WARMUP_PASTE_MIN_DELTA = 4;
/** Shorter dwell used when a paste or dictation jump crosses the threshold. */
export const COMPOSE_WARMUP_PASTE_DWELL_MS = 300;

const ACTIVITY_EVENTS = ["pointerdown", "keydown", "wheel", "focusin"] as const;

const isEditable = (target: EventTarget | null) =>
  target instanceof HTMLElement &&
  (target.isContentEditable ||
    target instanceof HTMLTextAreaElement ||
    target instanceof HTMLInputElement);

/**
 * Tells TeamHub that a person is in the Room, so the Room's Agents start
 * pre-activation on their Local Computers before the message is sent. The
 * first hint goes out once the Room has been visible for about 1.2 seconds, or
 * immediately when typing starts. Later hints repeat every 20 seconds while the
 * page is visible and the person was active in the last five minutes. The
 * heartbeat also prepares again after a Run or an Agent Service restart. The
 * hint is best effort and never blocks the Room.
 */
export function useRoomPresence(
  client: Pick<TeamHubClient, "api">,
  roomId: string,
) {
  useEffect(() => {
    let sentAt = Number.NEGATIVE_INFINITY;
    let activeAt = Date.now();
    let dwellTimer: number | undefined;
    const notify = () => {
      sentAt = Date.now();
      teamHubDone(
        client.api.POST("/v0/rooms/{roomId}/presence", {
          params: { path: { roomId } },
        }),
      ).catch(() => {
        // A lost hint only means the next message starts the Runtime itself.
      });
    };
    const onActivity = (event: Event) => {
      activeAt = Date.now();
      if (event.type !== "focusin" || !isEditable(event.target)) return;
      window.clearTimeout(dwellTimer);
      dwellTimer = undefined;
      if (Date.now() - sentAt < PRESENCE_RESEND_MS) return;
      notify();
    };
    const heartbeat = window.setInterval(() => {
      if (document.visibilityState !== "visible") return;
      if (Date.now() - activeAt > PRESENCE_ACTIVITY_WINDOW_MS) return;
      notify();
    }, PRESENCE_HEARTBEAT_MS);
    const onVisible = () => {
      if (document.visibilityState !== "visible") return;
      activeAt = Date.now();
      // The pending dwell timer owns the first hint.
      if (dwellTimer !== undefined) return;
      if (Date.now() - sentAt >= PRESENCE_RESEND_MS) notify();
    };
    dwellTimer = window.setTimeout(() => {
      dwellTimer = undefined;
      if (document.visibilityState === "visible") notify();
    }, PRESENCE_FIRST_HINT_DWELL_MS);
    for (const type of ACTIVITY_EVENTS)
      document.addEventListener(type, onActivity, { passive: true });
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      window.clearTimeout(dwellTimer);
      window.clearInterval(heartbeat);
      for (const type of ACTIVITY_EVENTS)
        document.removeEventListener(type, onActivity);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [client, roomId]);
}

export interface RoomComposeWarmupOptions {
  readonly client: Pick<TeamHubClient, "api">;
  readonly roomId: string;
  readonly enabled: boolean;
}

export interface RoomComposeWarmupHandle {
  readonly onUserDraftChange: (body: string) => void;
}

interface ComposeWarmupState {
  enabled: boolean;
  roomId: string;
  sent: boolean;
  lastCodePoints: number;
  timer: number | undefined;
}

function countNonWhitespaceCodePoints(text: string): number {
  return Array.from(text.replace(/\s+/g, "")).length;
}

/**
 * Sends at most one best-effort `intent: "compose"` presence hint per cold Room
 * visit once the user actively enters enough draft content, giving supporting
 * Local Computers a head start on ephemeral first-turn prefix warm-up before
 * Enter is pressed. Restored drafts never trigger on mount; only user edits
 * routed through `onUserDraftChange` count.
 */
export function useRoomComposeWarmup({
  client,
  roomId,
  enabled,
}: RoomComposeWarmupOptions): RoomComposeWarmupHandle {
  const stateRef = useRef<ComposeWarmupState>({
    enabled,
    roomId,
    sent: false,
    lastCodePoints: 0,
    timer: undefined,
  });

  useEffect(() => {
    const state = stateRef.current;
    state.roomId = roomId;
    state.sent = false;
    state.lastCodePoints = 0;
    window.clearTimeout(state.timer);
    state.timer = undefined;
    return () => {
      window.clearTimeout(state.timer);
      state.timer = undefined;
    };
  }, [roomId]);

  useEffect(() => {
    const state = stateRef.current;
    state.enabled = enabled;
    if (!enabled && state.timer !== undefined) {
      window.clearTimeout(state.timer);
      state.timer = undefined;
    }
  }, [enabled]);

  const onUserDraftChange = useCallback(
    (body: string) => {
      const state = stateRef.current;
      if (!enabled || !state.enabled || state.sent || state.roomId !== roomId) {
        if (state.timer !== undefined) {
          window.clearTimeout(state.timer);
          state.timer = undefined;
        }
        return;
      }
      const codePoints = countNonWhitespaceCodePoints(body);
      const delta = codePoints - state.lastCodePoints;
      state.lastCodePoints = codePoints;
      if (codePoints < COMPOSE_WARMUP_MIN_CODE_POINTS) {
        if (state.timer !== undefined) {
          window.clearTimeout(state.timer);
          state.timer = undefined;
        }
        return;
      }
      // Keep the running dwell timer ticking during continuous typing so
      // warm-up fires while the user finishes composing instead of after pause.
      if (state.timer !== undefined) {
        return;
      }
      const delayMs =
        delta >= COMPOSE_WARMUP_PASTE_MIN_DELTA
          ? COMPOSE_WARMUP_PASTE_DWELL_MS
          : COMPOSE_WARMUP_DWELL_MS;
      state.timer = window.setTimeout(() => {
        state.timer = undefined;
        if (
          !state.enabled ||
          state.sent ||
          state.roomId !== roomId ||
          document.visibilityState === "hidden"
        ) {
          return;
        }
        state.sent = true;
        teamHubDone(
          client.api.POST("/v0/rooms/{roomId}/presence", {
            params: { path: { roomId } },
            body: { intent: "compose" },
          }),
        ).catch(() => {
          // Best-effort hint; never surface errors to the composer.
        });
      }, delayMs);
    },
    [client, enabled, roomId],
  );

  return { onUserDraftChange };
}
