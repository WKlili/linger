import { use, useState } from "react";

import { useOptionalTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import type {
  TeamHubActorRef,
  TeamHubMessage,
} from "@/features/teamhub/teamhub-types";
import { LazyVoiceKeyDialog } from "@/features/rooms/voice-control/lazy-voice-key-dialog";
import { VoiceCapabilitiesContext } from "@/features/rooms/voice-control/voice-control-context";
import { VoiceLocalSpeechCtaButton } from "@/features/rooms/voice-control/voice-local-speech-cta";
import { canOfferSwitchToLocalSpeech } from "@/features/rooms/voice-control/voice-speech-switch";
import { ActorAvatar } from "../../members/actor-avatar";
import { AgentStatusAvatar } from "../../members/agent-status-avatar";
import { useT } from "@/i18n/use-translation";
import { MessageBubble } from "../message-bubble";
import type { VoiceLiveLine } from "./live/voice-live-arbiter";
import {
  voiceLiveSourceLinks,
  type VoiceLiveLineSource,
  type VoiceLiveReplyLink,
} from "./live/voice-live-source";
import { voiceChatMessages as m } from "./voice-chat.messages";
import { FadingText } from "./fading-text";
import { spokenSeparator } from "./spoken-text";
import { useOptionalVoiceModeSession } from "./voice-mode-session";

export interface VoiceLiveDraftTurn {
  readonly id: string;
  readonly text: string;
}

export interface VoiceLiveDraft {
  actor: TeamHubActorRef;
  error?: string;
  errorCode?: string;
  /** True when backed by a Live voice session where unanswered turns merge on continuation. */
  live?: boolean;
  /** Finalized user turns from the live transcript that may already be persisted. */
  settledTurnIds?: ReadonlySet<string>;
  /** Finalized turns waiting to enter the outbox, each kept as its own bubble. */
  turns?: readonly VoiceLiveDraftTurn[];
  /** Currently spoken partial words after any finalized turns. */
  speakingText?: string;
  /** True while this draft row is actively receiving streaming speech deltas. */
  streaming?: boolean;
  /** Epoch ms when this draft first appeared, for conversation-time grouping. */
  startedAt?: number;
  statusLabel: string;
  text: string;
}

export interface VoiceLiveReply {
  actor: TeamHubActorRef;
  id: string;
  /** True while the live model is still generating this reply. */
  pending: boolean;
  text: string;
  /** Only direct replies can open a voice turn before Room delivery. */
  voiceSessionId?: string;
  /** Authoritative persisted Message ID when known. */
  messageId?: string;
  /** Persistence status reported by Voice Runtime. */
  saveState?: "pending" | "saved" | "failed";
  /** True when barge-in cut playback short. */
  interrupted?: boolean;
  /** Audio played before interruption, in milliseconds. */
  playedMs?: number;
  /** Source linkage for a background Task, Handoff, or Alert announcement. */
  source?: VoiceLiveLineSource;
  /** All distinct sources announced together in this background update bubble. */
  sources?: readonly VoiceLiveLineSource[];
  /** Linked persisted Message ID already visible in this Room, if any. */
  linkedMessageId?: string;
  /** All resolved clickable links for sources announced in this bubble. */
  linkedSources?: readonly VoiceLiveReplyLink[];
}

export type VoiceLiveTimelineEntry =
  | {
      readonly animateEnter: boolean;
      readonly draft: VoiceLiveDraft;
      readonly isFirstDraft: boolean;
      readonly key: string;
      readonly kind: "draft";
    }
  | {
      readonly key: string;
      readonly kind: "reply";
      readonly reply: VoiceLiveReply;
    };

function liveReplyTurnId(replyId: string): string | undefined {
  return replyId.endsWith(":reply")
    ? replyId.slice(0, -":reply".length)
    : undefined;
}

function joinContinuationText(previousText: string, speakingText: string) {
  const prev = previousText.trim();
  const next = speakingText.trim();
  if (!prev) return next;
  if (!next) return prev;
  if (next.startsWith(prev)) return next;
  return `${prev}${spokenSeparator(prev, next)}${next}`;
}

function canMergeSpeakingIntoLastTurn({
  draft,
  lastTurn,
  pendingTurnIds,
  replies,
  speakingText,
  turnIds,
}: {
  readonly draft: VoiceLiveDraft;
  readonly lastTurn: VoiceLiveDraftTurn | undefined;
  readonly pendingTurnIds?: ReadonlySet<string>;
  readonly replies: readonly VoiceLiveReply[];
  readonly speakingText: string;
  readonly turnIds: ReadonlySet<string>;
}): boolean {
  if (!draft.live || !lastTurn || !speakingText) return false;
  // In Live mode, speaking again before the Agent has emitted any reply for
  // the last unpersisted turn continues and merges into that turn on commit.
  return !replies.some((reply) => {
    const turnId = liveReplyTurnId(reply.id);
    if (turnId === lastTurn.id) return true;
    if (!reply.pending) return false;
    return (
      !turnId ||
      (!turnIds.has(turnId) &&
        !pendingTurnIds?.has(turnId) &&
        !draft.settledTurnIds?.has(turnId))
    );
  });
}

/** Counts how many draft rows `buildVoiceLiveTimelineEntries` will emit. */
export function countVoiceLiveDraftEntries(
  draft: VoiceLiveDraft | null | undefined,
  replies: readonly VoiceLiveReply[] = [],
  pendingTurnIds?: ReadonlySet<string>,
): number {
  if (!draft) return 0;
  if (draft.turns === undefined) {
    return draft.text || draft.error ? 1 : 0;
  }
  const turns = draft.turns.filter((turn) => turn.text.trim() !== "");
  const turnIds = new Set(turns.map((turn) => turn.id));
  const rawSpeaking = (draft.speakingText ?? "").trim();
  const speakingText =
    rawSpeaking ||
    (turns.length === 0 && !draft.error ? draft.text.trim() : "");
  const mergesIntoLastTurn = canMergeSpeakingIntoLastTurn({
    draft,
    lastTurn: turns[turns.length - 1],
    pendingTurnIds,
    replies,
    speakingText,
    turnIds,
  });
  return (
    turns.length +
    ((!mergesIntoLastTurn && speakingText) ||
    (draft.error && turns.length === 0)
      ? 1
      : 0)
  );
}

/**
 * Orders unsettled live user turns, active partial speech, and live Agent
 * replies into one stable timeline sequence so each user turn keeps its own
 * bubble and each reply stays paired beneath its turn across `reply_done` and
 * outbox handoff.
 */
export function buildVoiceLiveTimelineEntries({
  draft,
  pendingTurnIds,
  replies,
}: {
  draft?: VoiceLiveDraft;
  pendingTurnIds?: ReadonlySet<string>;
  replies: readonly VoiceLiveReply[];
}): {
  readonly entries: readonly VoiceLiveTimelineEntry[];
  readonly hasLeadingReplies: boolean;
} {
  if (!draft) {
    return {
      entries: replies.map((reply) => ({
        key: reply.id,
        kind: "reply" as const,
        reply,
      })),
      hasLeadingReplies: replies.length > 0,
    };
  }

  // Legacy callers that supply a single flat draft keep the two-slot ordering.
  if (draft.turns === undefined) {
    const leading = replies.filter((reply) => !reply.pending);
    const trailing = replies.filter((reply) => reply.pending);
    const entries: VoiceLiveTimelineEntry[] = leading.map((reply) => ({
      key: reply.id,
      kind: "reply",
      reply,
    }));
    if (draft.text || draft.error) {
      entries.push({
        animateEnter: true,
        draft,
        isFirstDraft: true,
        key: "voice-live-draft",
        kind: "draft",
      });
    }
    for (const reply of trailing) {
      entries.push({ key: reply.id, kind: "reply", reply });
    }
    return { entries, hasLeadingReplies: leading.length > 0 };
  }

  const turns = draft.turns.filter((turn) => turn.text.trim() !== "");
  const turnIds = new Set(turns.map((turn) => turn.id));
  const repliesByTurnId = new Map<string, VoiceLiveReply[]>();
  const leadingReplies: VoiceLiveReply[] = [];
  const trailingReplies: VoiceLiveReply[] = [];

  for (const reply of replies) {
    const turnId = liveReplyTurnId(reply.id);
    if (turnId && turnIds.has(turnId)) {
      const list = repliesByTurnId.get(turnId);
      if (list) list.push(reply);
      else repliesByTurnId.set(turnId, [reply]);
    } else if (
      !reply.pending ||
      (turnId &&
        (pendingTurnIds?.has(turnId) || draft.settledTurnIds?.has(turnId)))
    ) {
      leadingReplies.push(reply);
    } else {
      trailingReplies.push(reply);
    }
  }

  const rawSpeaking = (draft.speakingText ?? "").trim();
  const speakingText =
    rawSpeaking ||
    (turns.length === 0 && !draft.error ? draft.text.trim() : "");
  const mergesIntoLastTurn = canMergeSpeakingIntoLastTurn({
    draft,
    lastTurn: turns[turns.length - 1],
    pendingTurnIds,
    replies,
    speakingText,
    turnIds,
  });

  const entries: VoiceLiveTimelineEntry[] = leadingReplies.map((reply) => ({
    key: reply.id,
    kind: "reply",
    reply,
  }));
  let emittedFirstDraft = false;

  for (let index = 0; index < turns.length; index += 1) {
    const turn = turns[index]!;
    const isLastTurn = index === turns.length - 1;
    const mergedText =
      isLastTurn && mergesIntoLastTurn
        ? joinContinuationText(turn.text, speakingText)
        : turn.text;
    const attachErrorHere =
      Boolean(draft.error) &&
      isLastTurn &&
      (!speakingText || mergesIntoLastTurn);
    entries.push({
      animateEnter: false,
      draft: {
        actor: draft.actor,
        ...(attachErrorHere
          ? { error: draft.error, errorCode: draft.errorCode }
          : {}),
        startedAt: draft.startedAt,
        statusLabel: draft.statusLabel,
        streaming: isLastTurn && mergesIntoLastTurn,
        text: mergedText,
      },
      isFirstDraft: !emittedFirstDraft,
      key: `voice-live-turn:${turn.id}`,
      kind: "draft",
    });
    emittedFirstDraft = true;
    for (const reply of repliesByTurnId.get(turn.id) ?? []) {
      entries.push({ key: reply.id, kind: "reply", reply });
    }
  }

  if (
    (!mergesIntoLastTurn && speakingText) ||
    (draft.error && turns.length === 0)
  ) {
    entries.push({
      animateEnter: true,
      draft: {
        actor: draft.actor,
        error: draft.error,
        errorCode: draft.errorCode,
        startedAt: draft.startedAt,
        statusLabel: draft.statusLabel,
        streaming: Boolean(speakingText),
        text: speakingText,
      },
      isFirstDraft: !emittedFirstDraft,
      key: "voice-live-speaking",
      kind: "draft",
    });
  }

  for (const reply of trailingReplies) {
    entries.push({ key: reply.id, kind: "reply", reply });
  }

  return { entries, hasLeadingReplies: leadingReplies.length > 0 };
}

/**
 * Resolves live Agent reply lines that have not yet landed in TeamHub's
 * persisted timeline, and identifies persisted reply IDs that already streamed
 * live so their handoff does not replay entrance animations.
 *
 * Settlement matches strictly by authoritative identity (`line.messageId` or
 * `message.voice_live.{voice_session_id, turn_id}`), never by text equality,
 * so an unrelated ordinary Agent message with identical text can never falsely
 * retire a Live row or lose its entrance animation.
 */
export function resolveRoomLiveReplies({
  actor,
  messages,
  transcript,
  voiceSessionId,
}: {
  actor: TeamHubActorRef | undefined;
  messages: readonly TeamHubMessage[];
  startedAt: string;
  transcript: readonly VoiceLiveLine[];
  voiceSessionId?: string;
}): {
  finalizedUserTurnIds: ReadonlySet<string>;
  replies: VoiceLiveReply[];
  settledMessageIds: ReadonlySet<string>;
} {
  const messagesById = new Map(
    messages.map((message) => [message.id, message]),
  );
  const persistedByLineId = new Map<string, TeamHubMessage>();
  for (const message of messages) {
    const meta = message.voice_live;
    if (!meta || meta.role !== "reply") continue;
    if (meta.voice_session_id !== voiceSessionId) continue;
    persistedByLineId.set(
      meta.update?.speech_id ?? `${meta.turn_id}:reply`,
      message,
    );
  }
  const finalizedUserTurnIds = new Set<string>();
  const settledMessageIds = new Set<string>();
  const replies: VoiceLiveReply[] = [];
  for (const line of transcript) {
    if (line.speaker === "you" && !line.pending && line.id) {
      finalizedUserTurnIds.add(line.id);
      continue;
    }
    if (line.speaker !== "live" || !line.text.trim()) continue;
    const turnId = liveReplyTurnId(line.id);
    // The persisted row can arrive before either reply_done or the receipt.
    const matched =
      (line.messageId ? messagesById.get(line.messageId) : undefined) ??
      persistedByLineId.get(line.id);
    if (matched) {
      settledMessageIds.add(matched.id);
      continue;
    }
    if (turnId !== undefined) {
      if (actor) {
        replies.push({
          actor,
          id: line.id,
          voiceSessionId,
          pending: Boolean(line.pending),
          text: line.text,
          ...(line.messageId ? { messageId: line.messageId } : {}),
          ...(line.saveState ? { saveState: line.saveState } : {}),
          ...(line.interrupted ? { interrupted: true } : {}),
          ...(line.playedMs !== undefined ? { playedMs: line.playedMs } : {}),
        });
      }
      continue;
    }
    // Background spoken announcements (Task/Handoff/Alert) have a distinct
    // speech_id rather than `:reply`. Keep them visible as traceable room
    // entries linked to their existing Task card or Handoff report.
    const lineSources =
      line.sources && line.sources.length > 0
        ? line.sources
        : line.source
          ? [line.source]
          : [];
    if (actor && (line.pending || lineSources.length > 0)) {
      const linkedSources = voiceLiveSourceLinks(lineSources, messagesById);
      const linkedMessageId = linkedSources.find(
        (link) => link.kind === "message",
      )?.id;
      replies.push({
        actor,
        id: line.id,
        pending: Boolean(line.pending),
        text: line.text,
        ...(line.interrupted ? { interrupted: true } : {}),
        ...(line.messageId ? { messageId: line.messageId } : {}),
        ...(line.saveState ? { saveState: line.saveState } : {}),
        ...(line.source ? { source: line.source } : {}),
        ...(lineSources.length > 0 ? { sources: lineSources } : {}),
        ...(linkedMessageId ? { linkedMessageId } : {}),
        ...(linkedSources.length > 0 ? { linkedSources } : {}),
      });
    }
  }
  return { finalizedUserTurnIds, replies, settledMessageIds };
}

function VoiceLiveParagraphs({ text }: { text: string }) {
  // Split blank-line paragraph breaks into separate <p> elements so spacing
  // matches MessageMarkdown's 8px paragraph margin instead of a full empty line.
  const paragraphs = text.split(/\n[ \t]*\n+/u).filter((part) => part !== "");
  const items = paragraphs.length > 0 ? paragraphs : [text];
  return items.map((paragraph, index) => (
    <p
      className={
        index > 0
          ? "whitespace-pre-line voice-live-fade-in"
          : "whitespace-pre-line"
      }
      key={index}
    >
      <FadingText text={paragraph} />
    </p>
  ));
}

export function VoiceLiveSourceLinks({
  links,
  onOpenLinkedMessage,
  onOpenLinkedTask,
}: {
  links: readonly VoiceLiveReplyLink[];
  onOpenLinkedMessage?: (id: string) => void;
  onOpenLinkedTask?: (id: string) => void;
}) {
  const t = useT();
  const actionLinks = links.filter((link) =>
    link.kind === "message"
      ? Boolean(onOpenLinkedMessage)
      : Boolean(onOpenLinkedTask),
  );
  if (actionLinks.length === 0) return null;
  const showLabels = actionLinks.length > 1;
  return (
    <div className="mt-1 flex flex-wrap gap-2">
      {actionLinks.map((link) => {
        const baseLabel =
          link.kind === "message" ? t(m.viewLinkedReport) : t(m.viewLinkedTask);
        const buttonLabel =
          showLabels && link.label ? `${baseLabel} · ${link.label}` : baseLabel;
        return (
          <button
            className="text-xs font-medium text-app-accent hover:underline"
            key={`${link.kind}:${link.id}`}
            onClick={() =>
              link.kind === "message"
                ? onOpenLinkedMessage?.(link.id)
                : onOpenLinkedTask?.(link.id)
            }
            type="button"
          >
            {buttonLabel}
          </button>
        );
      })}
    </div>
  );
}

export function VoiceLiveReplyRow({
  hasReply = false,
  onOpenLinkedMessage,
  onOpenLinkedTask,
  onOpenVoiceActivity,
  reply,
  startsGroup = true,
}: {
  /** Reserves the same action-button lane width as committed MessageRow. */
  hasReply?: boolean;
  onOpenLinkedMessage?: (messageId: string) => void;
  onOpenLinkedTask?: (taskId: string) => void;
  onOpenVoiceActivity?: (
    actorId: string,
    voiceSessionId: string,
    turnId: string,
  ) => void;
  reply: VoiceLiveReply;
  startsGroup?: boolean;
}) {
  const t = useT();
  if (!reply.text.trim()) return null;
  const { voiceSessionId } = reply;
  const turnId = liveReplyTurnId(reply.id);
  const rawLinks: readonly VoiceLiveReplyLink[] =
    reply.linkedSources && reply.linkedSources.length > 0
      ? reply.linkedSources
      : reply.linkedMessageId
        ? [{ kind: "message", id: reply.linkedMessageId }]
        : reply.source?.taskId
          ? [{ kind: "task", id: reply.source.taskId }]
          : [];
  const sourceCaption =
    reply.source?.kind === "handoff"
      ? t(m.spokenUpdateHandoff, {
          label: reply.source.label || t(m.spokenUpdateAlert),
        })
      : reply.source?.kind === "task"
        ? t(m.spokenUpdateTask, {
            label: reply.source.label || t(m.spokenUpdateAlert),
          })
        : reply.source?.kind === "alert"
          ? t(m.spokenUpdateAlert)
          : undefined;
  return (
    <article
      aria-label={t(m.liveReply)}
      className="room-message-card message-row"
      data-author-kind="agent"
      data-current-actor="false"
      data-group-start={startsGroup}
      data-has-reply={hasReply ? "true" : undefined}
      data-voice-live-reply="true"
      data-voice-live-save-state={reply.saveState}
      data-voice-live-source-kind={reply.source?.kind}
    >
      <div className="room-message-avatar">
        {startsGroup && voiceSessionId && turnId && onOpenVoiceActivity ? (
          <AgentStatusAvatar
            actorId={reply.actor.id}
            name={reply.actor.display_name}
            onViewActivity={() =>
              onOpenVoiceActivity(reply.actor.id, voiceSessionId, turnId)
            }
          />
        ) : startsGroup ? (
          <ActorAvatar
            actorId={reply.actor.id}
            kind={reply.actor.kind}
            name={reply.actor.display_name}
            size="sm"
          />
        ) : null}
      </div>
      <div className="room-message-content min-w-0 flex-1">
        {startsGroup ? (
          <div className="room-message-header flex min-w-0 items-center gap-2">
            <div className="flex min-w-0 flex-1 flex-wrap items-center gap-x-2">
              <span className="room-message-author inline-flex max-w-full items-center truncate rounded text-sm leading-5 text-app-ink">
                <span className="truncate">{reply.actor.display_name}</span>
              </span>
              {reply.interrupted ? (
                <span className="text-xs text-app-muted">
                  {t(m.liveReplyInterrupted)}
                </span>
              ) : null}
              {sourceCaption ? (
                <span className="text-xs text-app-muted">{sourceCaption}</span>
              ) : null}
            </div>
          </div>
        ) : null}
        <div className="room-message-body-line flex min-w-0 items-end">
          <div className="room-message-body-main min-w-0">
            <MessageBubble
              className="room-message-bubble voice-live-fade-in min-w-0"
              contentKey={reply.text}
              streaming={reply.pending}
            >
              <div className="message-row-body text-app-ink">
                <div className="message-markdown min-w-0 max-w-full [overflow-wrap:anywhere]">
                  <VoiceLiveParagraphs text={reply.text} />
                </div>
              </div>
            </MessageBubble>
            {reply.saveState === "pending" && !reply.pending ? (
              <p className="mt-1 text-xs text-app-muted">
                {t(m.liveReplySaving)}
              </p>
            ) : null}
            {reply.saveState === "failed" ? (
              <p className="mt-1 text-xs text-app-danger" role="alert">
                {t(m.liveReplySaveFailed)}
              </p>
            ) : null}
            <VoiceLiveSourceLinks
              links={rawLinks}
              onOpenLinkedMessage={onOpenLinkedMessage}
              onOpenLinkedTask={onOpenLinkedTask}
            />
          </div>
        </div>
      </div>
    </article>
  );
}

export function VoiceLiveDraftRow({
  animateEnter = true,
  draft,
  hasReply = false,
  startsGroup = true,
  tenantId,
}: {
  animateEnter?: boolean;
  draft: VoiceLiveDraft;
  /** Reserves the same action-button lane width as committed MessageRow. */
  hasReply?: boolean;
  startsGroup?: boolean;
  tenantId?: string;
}) {
  const t = useT();
  const runtime = useOptionalTeamHubRuntime();
  const voiceSession = useOptionalVoiceModeSession();
  const policy = use(VoiceCapabilitiesContext)?.policy;
  const [localDialogTenantId, setLocalDialogTenantId] = useState<string>();
  const resolvedTenantId = tenantId ?? draft.actor.tenant_id;
  const canSwitchToLocal = Boolean(
    draft.error &&
    resolvedTenantId &&
    canOfferSwitchToLocalSpeech(policy, draft.errorCode),
  );
  if (!draft.text && !draft.error) return null;
  return (
    <article
      aria-label={t(m.liveDraft)}
      className="room-message-card message-row"
      data-author-kind="human"
      data-current-actor="true"
      data-group-start={startsGroup}
      data-has-reply={hasReply ? "true" : undefined}
      data-voice-live-draft="true"
    >
      <div className="room-message-avatar">
        {startsGroup ? (
          <ActorAvatar
            actorId={draft.actor.id}
            kind={draft.actor.kind}
            name={draft.actor.display_name}
            size="sm"
          />
        ) : null}
      </div>
      <div className="room-message-content min-w-0 flex-1">
        {draft.text ? (
          // Mirror the committed MessageRow bubble hierarchy (.room-message-body-line
          // -> .room-message-body-main -> .room-message-bubble -> .message-row-body
          // -> .message-markdown) so live draft, PendingMessageRow, and committed
          // rows share the exact same max-width and line wrapping without jumping.
          <div className="room-message-body-line flex min-w-0 items-end">
            <div className="room-message-body-main min-w-0">
              <MessageBubble
                className={
                  animateEnter
                    ? "room-message-bubble voice-live-fade-in min-w-0"
                    : "room-message-bubble min-w-0"
                }
                contentKey={draft.text}
                streaming={draft.streaming ?? animateEnter}
              >
                <div className="message-row-body text-app-ink">
                  <div className="message-markdown min-w-0 max-w-full [overflow-wrap:anywhere]">
                    <VoiceLiveParagraphs text={draft.text} />
                  </div>
                </div>
              </MessageBubble>
            </div>
          </div>
        ) : null}
        {draft.error ? (
          <div className="mt-1 flex flex-col items-start gap-1">
            <p className="text-xs text-app-danger" role="alert">
              {draft.error}
            </p>
            {canSwitchToLocal ? (
              <VoiceLocalSpeechCtaButton
                onOpenDialog={
                  runtime ? (id) => setLocalDialogTenantId(id) : undefined
                }
                policy={policy}
                tenantId={resolvedTenantId}
                variant="link"
              />
            ) : null}
          </div>
        ) : null}
        {localDialogTenantId ? (
          <LazyVoiceKeyDialog
            onClose={() => setLocalDialogTenantId(undefined)}
            onReady={() => {
              setLocalDialogTenantId(undefined);
              voiceSession?.exit();
            }}
            policy={policy}
            preferLocal
            providers={["soniox"]}
            tenantId={localDialogTenantId}
          />
        ) : null}
      </div>
    </article>
  );
}
