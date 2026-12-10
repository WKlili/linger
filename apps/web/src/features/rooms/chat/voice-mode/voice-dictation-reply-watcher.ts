import type { InfiniteData, QueryClient } from "@tanstack/react-query";

import { roomMessagesQueryKey } from "@/features/rooms/room-queries";
import type { TeamHubClient } from "@/features/teamhub/teamhub-client";
import type {
  TeamHubMessage,
  TeamHubMessagePage,
  TeamHubVoiceSettings,
} from "@/features/teamhub/teamhub-types";
import {
  DEFAULT_VOICE_SETTINGS,
  voiceSettingsQueryKey,
  voiceSettingsQueryOptions,
} from "@/features/voice-settings/voice-settings-queries";

import type { VoiceModeReplyResult } from "./voice-mode-controller";

export interface DictationReplySpeechRequest {
  readonly engine: "local" | "system";
  readonly messageId: string;
  readonly text: string;
  readonly modelId?: string;
  readonly voice?: string;
  readonly speed?: number;
  readonly volume?: number;
}

/**
 * Multi-Agent Room dictation playback policy:
 * - `correlated_queue` (default): in multi-Agent Rooms, correlates replies to
 *   the active dictated turn (respecting explicit `@mention` targets and
 *   `reply_to_message_id` when present) and queues all qualifying replies in
 *   chronological FIFO order so batched arrivals never drop earlier replies.
 * - `room_queue`: plays every qualifying Agent reply in the Room in FIFO order.
 */
export type DictationPlaybackPolicy = "correlated_queue" | "room_queue";

export interface DictationTurnContext {
  readonly messageId: string;
  readonly mentionedActorIds?: readonly string[];
}

export interface DictationReplyWatcherHandle {
  /** Stop watching and clear any pending speech queue. */
  readonly stop: () => void;
  /** Record the latest dictated Human turn for reply correlation and queue reset. */
  readonly noteUserTurn: (turn: DictationTurnContext) => void;
  /** Clear pending queued replies (e.g. when the user starts speaking again). */
  readonly clearQueue: () => void;
}

function flattenMessages(
  data: InfiniteData<TeamHubMessagePage> | undefined,
): TeamHubMessage[] {
  if (!data?.pages?.length) return [];
  // Room infinite queries store the newest page at index 0 and older history
  // pages at higher indices, while items within each page are chronological.
  // Flatten oldest-page-first so newly appended replies always sit at the tail.
  const items: TeamHubMessage[] = [];
  for (let i = data.pages.length - 1; i >= 0; i -= 1) {
    const page = data.pages[i];
    if (page?.items?.length) items.push(...page.items);
  }
  return items;
}

function maxTimestampMs(
  messages: readonly TeamHubMessage[],
  floor: number,
): number {
  let maxMs = floor;
  for (const item of messages) {
    const parsed = Date.parse(item.created_at);
    if (Number.isFinite(parsed) && parsed > maxMs) {
      maxMs = parsed;
    }
  }
  return maxMs;
}

function keysEqual(
  left: readonly unknown[],
  right: readonly unknown[],
): boolean {
  if (left.length !== right.length) return false;
  for (let i = 0; i < left.length; i += 1) {
    if (left[i] !== right[i]) return false;
  }
  return true;
}

function extractMentionedAgentIds(message: TeamHubMessage): Set<string> {
  const ids = new Set<string>();
  for (const segment of message.segments) {
    if (
      segment.type === "reference" &&
      segment.target_type === "agent" &&
      segment.target
    ) {
      ids.add(segment.target);
    }
  }
  return ids;
}

function replyMatchesDictationPolicy(
  message: TeamHubMessage,
  policy: DictationPlaybackPolicy,
  activeTurn: {
    messageId: string;
    mentionedActorIds: ReadonlySet<string>;
  } | null,
  defaultRecipientId?: string,
): boolean {
  if (policy === "room_queue") return true;
  if (activeTurn) {
    if (message.reply_to_message_id) {
      return message.reply_to_message_id === activeTurn.messageId;
    }
    if (activeTurn.mentionedActorIds.size > 0) {
      return activeTurn.mentionedActorIds.has(message.author.id);
    }
    return true;
  }
  // Before a specific dictated turn is registered, only filter when the Room
  // has a single known direct recipient.
  if (defaultRecipientId) {
    return message.author.id === defaultRecipientId;
  }
  return true;
}

/**
 * Watches the active Room's TanStack Query message cache during non-Live Voice
 * Mode and triggers sequential TTS playback for newly arriving qualifying Agent
 * replies, ignoring history pagination and messages older than session start.
 */
export function watchDictationRoomReplies(options: {
  readonly client: TeamHubClient;
  readonly queryClient: QueryClient | undefined;
  readonly tenantId: string;
  readonly roomId: string;
  readonly startedAt: string;
  readonly isActive: () => boolean;
  readonly onReply: (
    request: DictationReplySpeechRequest,
  ) => void | Promise<void | VoiceModeReplyResult>;
  readonly policy?: DictationPlaybackPolicy;
  readonly defaultRecipientId?: string;
}): (() => void) & DictationReplyWatcherHandle {
  const {
    client,
    queryClient,
    tenantId,
    roomId,
    startedAt,
    isActive,
    onReply,
    policy = "correlated_queue",
    defaultRecipientId,
  } = options;
  if (!queryClient) {
    const noop = () => undefined;
    return Object.assign(noop, {
      stop: noop,
      noteUserTurn: () => undefined,
      clearQueue: noop,
    });
  }

  const targetKey = roomMessagesQueryKey(tenantId, roomId);
  const settingsKey = voiceSettingsQueryKey(tenantId);
  const startedAtMs = Date.parse(startedAt);
  const floorMs = Number.isFinite(startedAtMs) ? startedAtMs : 0;

  const initialMessages = flattenMessages(
    queryClient.getQueryData<InfiniteData<TeamHubMessagePage>>(targetKey),
  );
  const seen = new Set<string>(initialMessages.map((item) => item.id));
  let tailWatermarkMs = maxTimestampMs(initialMessages, floorMs);
  let disposed = false;
  let activeTurn: {
    messageId: string;
    mentionedActorIds: ReadonlySet<string>;
  } | null = null;
  let queueEpoch = 0;
  const pendingQueue: TeamHubMessage[] = [];
  let draining = false;

  // Prime voice settings once in the background so the first reply has the
  // user's selected model, voice, speed, and volume ready without waiting.
  let settingsPromise: Promise<TeamHubVoiceSettings> | undefined;
  const resolveSettings = (): Promise<TeamHubVoiceSettings> => {
    const cached = queryClient.getQueryData<TeamHubVoiceSettings>(settingsKey);
    if (cached) return Promise.resolve(cached);
    settingsPromise ??= queryClient
      .ensureQueryData(voiceSettingsQueryOptions(client, tenantId))
      .catch(() => DEFAULT_VOICE_SETTINGS)
      .finally(() => {
        settingsPromise = undefined;
      });
    return settingsPromise;
  };
  void resolveSettings();

  const clearQueue = () => {
    queueEpoch += 1;
    pendingQueue.length = 0;
  };

  const drainQueue = () => {
    if (draining || disposed || !isActive() || pendingQueue.length === 0) {
      return;
    }
    draining = true;
    const epoch = queueEpoch;
    void (async () => {
      try {
        while (pendingQueue.length > 0) {
          if (disposed || !isActive() || epoch !== queueEpoch) return;
          const reply = pendingQueue.shift()!;
          const settings = await resolveSettings();
          if (disposed || !isActive() || epoch !== queueEpoch) return;
          const engine =
            settings.tts_engine ?? DEFAULT_VOICE_SETTINGS.tts_engine ?? "local";
          if (engine !== "local" && engine !== "system") continue;
          const rawVolume =
            settings.tts_volume ?? DEFAULT_VOICE_SETTINGS.tts_volume;
          const volume =
            typeof rawVolume === "number" && Number.isFinite(rawVolume)
              ? Math.max(0, Math.min(1, rawVolume / 100))
              : 1;
          const result = await onReply({
            engine,
            messageId: reply.id,
            text: reply.raw_message,
            modelId: settings.tts_model_id ?? undefined,
            voice: settings.tts_voice ?? undefined,
            speed: settings.tts_speed ?? DEFAULT_VOICE_SETTINGS.tts_speed,
            volume,
          });
          // A late interruption must not discard replies to a newer turn.
          if (result === "interrupted" && epoch === queueEpoch) clearQueue();
        }
      } finally {
        draining = false;
        if (!disposed && isActive() && pendingQueue.length > 0) {
          drainQueue();
        }
      }
    })();
  };

  const noteUserTurn = (turn: DictationTurnContext) => {
    if (disposed) return;
    let mentioned = new Set(turn.mentionedActorIds ?? []);
    if (mentioned.size === 0) {
      const cached = flattenMessages(
        queryClient.getQueryData<InfiniteData<TeamHubMessagePage>>(targetKey),
      ).find((item) => item.id === turn.messageId);
      if (cached) mentioned = extractMentionedAgentIds(cached);
    }
    activeTurn = {
      messageId: turn.messageId,
      mentionedActorIds: mentioned,
    };
    clearQueue();
  };

  const inspect = () => {
    if (disposed || !isActive()) return;
    const messages = flattenMessages(
      queryClient.getQueryData<InfiniteData<TeamHubMessagePage>>(targetKey),
    );
    if (messages.length === 0) return;

    let lastSeenIndex = -1;
    for (let i = messages.length - 1; i >= 0; i -= 1) {
      if (seen.has(messages[i]!.id)) {
        lastSeenIndex = i;
        break;
      }
    }

    const qualifyingReplies: TeamHubMessage[] = [];
    for (let i = 0; i < messages.length; i += 1) {
      const message = messages[i]!;
      if (seen.has(message.id)) continue;
      seen.add(message.id);
      const messageMs = Date.parse(message.created_at);
      const olderThanWatermark =
        tailWatermarkMs > 0 &&
        Number.isFinite(messageMs) &&
        messageMs < tailWatermarkMs;
      if (Number.isFinite(messageMs) && messageMs > tailWatermarkMs) {
        tailWatermarkMs = messageMs;
      }
      if (i <= lastSeenIndex || olderThanWatermark) continue;
      if (
        message.author.kind === "agent" &&
        message.message_kind !== "room_notice" &&
        !message.voice_live &&
        message.raw_message.trim().length > 0 &&
        replyMatchesDictationPolicy(
          message,
          policy,
          activeTurn,
          defaultRecipientId,
        )
      ) {
        qualifyingReplies.push(message);
      }
    }

    if (qualifyingReplies.length === 0) return;
    pendingQueue.push(...qualifyingReplies);
    drainQueue();
  };

  const unsubscribe = queryClient.getQueryCache().subscribe((event) => {
    if (disposed) return;
    if (event.type !== "updated") return;
    if (!keysEqual(event.query.queryKey, targetKey)) return;
    inspect();
  });

  const stop = () => {
    disposed = true;
    clearQueue();
    unsubscribe();
  };

  return Object.assign(stop, {
    stop,
    noteUserTurn,
    clearQueue,
  });
}
