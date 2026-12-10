import {
  Cancel01Icon,
  Clock01Icon,
  Loading03Icon,
  SparklesIcon,
} from "@hugeicons/core-free-icons";
import {
  formatMessageTime,
  isRoomNotice,
  messageStartsConversation,
  timeStartsConversation,
} from "./message-grouping";
import { Icon } from "@/components/ui/icon";
import { canViewVoiceLiveActivity } from "../voice-live-activity";
import { useRoomRenderTiming } from "../room-render-timing";
import {
  activityStatusLine,
  activityPhaseLabel,
  toolAppearance,
  toolPresentation,
  toolInputFromEntries,
} from "../runtime-status/runtime-tool-presentation";
import {
  isRunWaitingOnDecision,
  runtimeBackgroundLabel,
  runtimeFollowUpWarning,
  runtimeQueueLabel,
} from "../runtime-status/runtime-live-status";
import { runtimeStatusMessages as m } from "../runtime-status/runtime-status.messages";
import {
  AgentAvatarStatusContext,
  type AgentAvatarStatus,
} from "../members/agent-avatar-status-context";
import {
  isRunInterruption,
  runtimeFailureLineReason,
  runtimeFailureMessage,
} from "../runtime-status/runtime-failure-message";
import type { RuntimeExecutionFailure } from "../runtime-status/runtime-presentation-events";
import { Fragment, type ReactNode, useMemo, useRef, useState } from "react";
import { cn } from "@/lib/cn";
import { commonMessages } from "@/i18n/common.messages";
import type { Translate } from "@/i18n/language";
import type { Message } from "@/i18n/messages";
import { useT, useTranslation } from "@/i18n/use-translation";

import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import type {
  TeamHubDocumentPreviewTarget,
  TeamHubMessagePresentation,
} from "@/features/teamhub/teamhub-runtime";
import type {
  TeamHubActorRef,
  TeamHubMessage,
  TeamHubMessageDocumentSegment,
  TeamHubRunStatus,
  TeamHubMessageFileSegment,
  TeamHubMessageReactionId,
  TeamHubRoomRunCancelResult,
  TeamHubRoomRunRedeliverResult,
  TeamHubRuntimePresentationEventRecord,
} from "@/features/teamhub/teamhub-types";
import {
  isRuntimePhaseNotice,
  livePhasePriority,
  projectRuntimeChatPresentation,
  type RuntimeActivityPresentation,
  type RuntimeChatPresentation,
  type RuntimeOutputPresentation,
  type RuntimePlanPresentation,
  type RuntimeStatusMark,
} from "@/features/rooms/runtime-status/runtime-presentation-events";

import { AgentRunResendButton, AgentRunStopButton } from "./room-run-controls";
import { ChatTimelineNotice } from "./chat-notice-bar";
import {
  useAgentStatusLine,
  type AgentStatusLineContent,
  type AgentStatusLineItem,
  type AgentStatusLineShown,
} from "./agent-status-line";
import {
  voiceLiveLineSource,
  voiceLiveSourceLinks,
} from "./voice-mode/live/voice-live-source";
import {
  buildVoiceLiveTimelineEntries,
  VoiceLiveDraftRow,
  VoiceLiveReplyRow,
  VoiceLiveSourceLinks,
  type VoiceLiveDraft,
  type VoiceLiveReply,
} from "./voice-mode/voice-live-draft";
import { collectPendingVoiceTurnIds } from "./voice-mode/voice-turn-key";
import type { RoomCardDecision } from "../cards/room-message-card-contract";
import { displayAgentOpeningGreeting } from "../cards/agent-opening";
import type { DocumentCardMetadata } from "../files/document-card-metadata";
import { ActorAvatar } from "../members/actor-avatar";
import { formatVoiceLiveToolName } from "./voice-mode/live/voice-live-tool-name";
import { isRunWorking } from "@/features/teamhub/run-status";
import {
  MessageRow,
  PendingMessageRow,
  type PendingRoomMessage,
} from "./message-row";
import {
  LoadingOlderMessages,
  MessageTimelineEmptyState,
} from "./message-timeline-placeholders";
import { useMessageFilePreview } from "./use-message-file-preview";
import { useTimelineMessageGroups } from "./use-timeline-message-groups";

const EMPTY_LABELS: Readonly<Record<string, string>> = {};
const EMPTY_ACTOR_KINDS: Readonly<Record<string, "human" | "agent">> = {};
const EMPTY_DOCUMENT_IDS: ReadonlySet<string> = new Set();
const EMPTY_DOCUMENT_METADATA: Readonly<Record<string, DocumentCardMetadata>> =
  {};
const EMPTY_RUN_STATUSES: TeamHubRunStatus[] = [];
const EMPTY_RUNTIME_EVENTS: Readonly<
  Record<string, readonly TeamHubRuntimePresentationEventRecord[]>
> = {};

const EMPTY_STATIC_AGENT_ACTOR_IDS: ReadonlySet<string> = new Set();
const EMPTY_VOICE_LIVE_REPLIES: readonly VoiceLiveReply[] = [];

type LinkedSourceMessage =
  | { kind: "error"; retry: () => void }
  | { kind: "loading" }
  | { kind: "ready"; message: TeamHubMessage };

export type MessageTimelineBottomClearance =
  | "default"
  | "pill"
  | "dock_with_pill";

interface MessageTimelineProps {
  actorDisplayNames?: Readonly<Record<string, string>>;
  agentRuntimeUpdatedAtByActorId?: Readonly<Record<string, string>>;
  bottomClearance?: MessageTimelineBottomClearance;
  canLoadOlder: boolean;
  currentActorId?: string;
  directPeerId?: string;
  documentTitles?: Readonly<Record<string, string>>;
  documentMetadata?: Readonly<Record<string, DocumentCardMetadata>>;
  loadingDocumentIds?: ReadonlySet<string>;
  loadingOlder: boolean;
  linkedSource?: LinkedSourceMessage;
  messageFilePreview?: "enabled" | "disabled";
  messages: TeamHubMessage[];
  /** Messages are about to appear, so an empty Room is not a fresh start. */
  messagesArriving?: boolean;
  redeliverRoomRun?: (runId: string) => Promise<TeamHubRoomRunRedeliverResult>;
  runStatuses?: readonly TeamHubRunStatus[];
  scopeKey?: readonly string[];
  /** Committed live reply IDs that already streamed in place via VoiceLiveReplyRow. */
  settledLiveReplyMessageIds?: ReadonlySet<string>;
  terminalNotice?: string;
  voiceLiveDraft?: VoiceLiveDraft;
  voiceLiveReplies?: readonly VoiceLiveReply[];
  waitingDecisionSince?: ReadonlyMap<string, string>;
  memberActorIds?: ReadonlySet<string>;
  mentionableActorIds?: ReadonlySet<string>;
  onCancel: (clientId: string) => Promise<void> | void;
  onCardDecision: (decision: RoomCardDecision) => Promise<void> | void;
  onCloseLinkedSource: () => void;
  onOpenMessageFile: (
    segment: TeamHubMessageFileSegment | TeamHubMessageDocumentSegment,
  ) => Promise<void>;
  onOpenArtifact: (document: TeamHubDocumentPreviewTarget) => void;
  onOpenThread?: (
    message: TeamHubMessage,
    options?: { focusComposer?: boolean },
  ) => void;
  onOpenProfile: (actorId: string) => void;
  onOpenAgentActivity?: (
    actorId: string,
    runStatusId?: string,
    runId?: string,
  ) => void;
  onOpenMessageActivity?: (actorId: string, messageId: string) => void;
  onOpenVoiceActivity?: (
    actorId: string,
    voiceSessionId: string,
    voiceTurnId: string,
  ) => void;
  onOpenLinkedMessage?: (messageId: string) => void;
  onOpenLinkedTask?: (taskId: string) => void;
  onOpenDirectChat?: (actorId: string) => void;
  onOpenUrl?: (url: string) => void;
  onMentionAuthor?: (actor: TeamHubActorRef) => void;
  onForwardMessage?: (message: TeamHubMessage) => void;
  onReply?: (message: TeamHubMessage) => void;
  onToggleReaction?: (
    message: TeamHubMessage,
    reactionId: TeamHubMessageReactionId,
  ) => Promise<void>;
  actorKinds?: Readonly<Record<string, "human" | "agent">>;
  onRetry: (clientId: string) => void;
  pendingMessages: PendingRoomMessage[];
  presentations: Record<string, TeamHubMessagePresentation>;
  runtimePresentationEventsByRunStatusId?: Readonly<
    Record<string, readonly TeamHubRuntimePresentationEventRecord[]>
  >;
  selectedContextMessageIds?: ReadonlySet<string>;
  tenantId: string;
  focusedMessageId?: string | null;
  focusedMessageHighlight?: string | null;
  workspaceAgentIds?: ReadonlySet<string>;
}

export function MessageTimeline({
  actorDisplayNames = EMPTY_LABELS,
  agentRuntimeUpdatedAtByActorId = EMPTY_AGENT_RUNTIME_UPDATED_AT,
  bottomClearance = "default",
  canLoadOlder,
  currentActorId,
  directPeerId,
  documentTitles = EMPTY_LABELS,
  documentMetadata = EMPTY_DOCUMENT_METADATA,
  loadingDocumentIds = EMPTY_DOCUMENT_IDS,
  loadingOlder,
  linkedSource,
  messageFilePreview = "enabled",
  messages,
  messagesArriving = false,
  redeliverRoomRun,
  runStatuses = EMPTY_RUN_STATUSES,
  scopeKey = EMPTY_SCOPE_KEY,
  settledLiveReplyMessageIds = EMPTY_STATIC_AGENT_ACTOR_IDS,
  terminalNotice,
  voiceLiveDraft,
  voiceLiveReplies = EMPTY_VOICE_LIVE_REPLIES,
  waitingDecisionSince,
  memberActorIds = EMPTY_STATIC_AGENT_ACTOR_IDS,
  mentionableActorIds = EMPTY_STATIC_AGENT_ACTOR_IDS,
  onCancel,
  onCardDecision,
  onCloseLinkedSource,
  onOpenMessageFile,
  onOpenArtifact,
  onOpenThread,
  onOpenProfile,
  onOpenAgentActivity,
  onOpenMessageActivity,
  onOpenVoiceActivity,
  onOpenLinkedMessage,
  onOpenLinkedTask,
  onOpenDirectChat,
  onOpenUrl,
  onMentionAuthor,
  onForwardMessage,
  onReply,
  onToggleReaction,
  actorKinds = EMPTY_ACTOR_KINDS,
  onRetry,
  pendingMessages,
  presentations,
  runtimePresentationEventsByRunStatusId = EMPTY_RUNTIME_EVENTS,
  selectedContextMessageIds = EMPTY_STATIC_AGENT_ACTOR_IDS,
  tenantId,
  focusedMessageId,
  focusedMessageHighlight,
  workspaceAgentIds = EMPTY_STATIC_AGENT_ACTOR_IDS,
}: MessageTimelineProps) {
  const translation = useTranslation();
  const { t } = translation;
  const { filePreviewError, previewMessageFile } =
    useMessageFilePreview(onOpenMessageFile);
  const referenceTitles = useMemo(
    () => ({
      ...documentTitles,
      ...Object.fromEntries(
        Object.entries(documentMetadata).map(([id, document]) => [
          id,
          document.title,
        ]),
      ),
    }),
    [documentMetadata, documentTitles],
  );
  const { candidateMessages, openedAtNewest, startsOwnGroup } =
    useTimelineMessageGroups(messages, currentActorId);
  const runtimeViewCache = useRef<RuntimeTimelineViewCache>(new Map());
  const runtimeStatusViews = useMemo(
    () =>
      buildRuntimeTimelineViews({
        cache: runtimeViewCache.current,
        runStatuses,
        runtimePresentationEventsByRunStatusId,
        t,
      }),
    [runStatuses, runtimePresentationEventsByRunStatusId, t],
  );
  const bottomPaddingClass =
    bottomClearance === "dock_with_pill"
      ? "pb-20"
      : bottomClearance === "pill"
        ? "pb-12"
        : "pb-8";
  const terminalRunNotices = useMemo(
    () =>
      timelineTerminalRunStatuses(
        runStatuses,
        runtimePresentationEventsByRunStatusId,
        runtimeViewCache.current,
        t,
        agentRuntimeUpdatedAtByActorId,
        waitingDecisionSince,
      ),
    [
      agentRuntimeUpdatedAtByActorId,
      runStatuses,
      runtimePresentationEventsByRunStatusId,
      t,
      waitingDecisionSince,
    ],
  );
  const hasTimelineContent = Boolean(
    candidateMessages.length ||
    pendingMessages.length ||
    voiceLiveDraft ||
    voiceLiveReplies.length ||
    terminalRunNotices.length ||
    terminalNotice,
  );
  const pendingTurnIds = useMemo(
    () => collectPendingVoiceTurnIds(pendingMessages),
    [pendingMessages],
  );
  const {
    entries: voiceLiveEntries,
    hasLeadingReplies: hasLeadingLiveReplies,
  } = useMemo(
    () =>
      buildVoiceLiveTimelineEntries({
        draft: voiceLiveDraft,
        pendingTurnIds,
        replies: voiceLiveReplies,
      }),
    [pendingTurnIds, voiceLiveDraft, voiceLiveReplies],
  );
  const draftStartsConversation = Boolean(
    voiceLiveDraft &&
    pendingMessages.length === 0 &&
    !hasLeadingLiveReplies &&
    voiceLiveDraft.startedAt !== undefined &&
    timeStartsConversation(
      voiceLiveDraft.startedAt,
      candidateMessages.at(-1)?.created_at,
    ),
  );
  const hasReplyAction = Boolean(onReply);
  const avatarContext = useMemo(
    () => ({
      currentActorId,
      statuses: new Map(
        runtimeStatusViews.flatMap((row) =>
          isLiveAgentRunStatus(row)
            ? [[row.runStatus.agent.id, avatarStatus(row, t)] as const]
            : [],
        ),
      ),
      onOpenProfile,
      onOpenActivityLog: (actorId: string, message?: TeamHubMessage) => {
        if (message?.voice_live) {
          if (canViewVoiceLiveActivity(message.voice_live, currentActorId)) {
            onOpenVoiceActivity?.(
              actorId,
              message.voice_live.voice_session_id,
              message.voice_live.turn_id,
            );
          }
          return;
        }
        if (message?.local_run_id) {
          const matchedRun = runStatuses.find(
            (item) => item.run_id === message.local_run_id,
          );
          if (matchedRun) {
            onOpenAgentActivity?.(actorId, matchedRun.id, matchedRun.run_id);
          } else if (onOpenMessageActivity) {
            onOpenMessageActivity(actorId, message.id);
          } else {
            onOpenAgentActivity?.(
              actorId,
              message.local_run_id,
              message.local_run_id,
            );
          }
          return;
        }
        if (message && onOpenMessageActivity) {
          onOpenMessageActivity(actorId, message.id);
          return;
        }
        const active = runtimeStatusViews.find(
          (row) =>
            row.runStatus.agent.id === actorId && isLiveAgentRunStatus(row),
        );
        onOpenAgentActivity?.(
          actorId,
          active?.runStatus.id,
          active?.runStatus.run_id,
        );
      },
    }),
    [
      currentActorId,
      onOpenProfile,
      onOpenAgentActivity,
      onOpenMessageActivity,
      onOpenVoiceActivity,
      runStatuses,
      runtimeStatusViews,
      t,
    ],
  );
  const messageIds = useMemo(
    () => new Set(candidateMessages.map((message) => message.id)),
    [candidateMessages],
  );
  const renderMessage = (message: TeamHubMessage, index: number) => {
    const previous = candidateMessages[index - 1];
    const startsConversation = messageStartsConversation(message, previous);
    return (
      <Fragment key={message.id}>
        {startsConversation ? (
          <div className="room-conversation-time text-center text-xs text-app-subtle">
            <time dateTime={message.created_at}>
              {formatMessageTime(message.created_at, translation)}
            </time>
          </div>
        ) : null}
        <MessageRow
          entering={
            message.created_at > openedAtNewest &&
            !settledLiveReplyMessageIds.has(message.id)
          }
          showAuthor={
            startsConversation ||
            previous?.author.id !== message.author.id ||
            message.voice_live?.role === "reply" ||
            previous?.voice_live?.role === "reply" ||
            isRoomNotice(previous)
          }
          actorDisplayNames={actorDisplayNames}
          currentActorId={currentActorId}
          documentTitles={referenceTitles}
          documentMetadata={documentMetadata}
          loadingDocumentIds={loadingDocumentIds}
          message={message}
          voiceSourceLinks={
            message.voice_live?.update ? (
              <VoiceLiveSourceLinks
                links={voiceLiveSourceLinks(
                  message.voice_live.update.sources.map(voiceLiveLineSource),
                  messageIds,
                )}
                onOpenLinkedMessage={onOpenLinkedMessage}
                onOpenLinkedTask={onOpenLinkedTask}
              />
            ) : undefined
          }
          openingGreeting={displayAgentOpeningGreeting(
            message,
            candidateMessages[index + 1],
            directPeerId,
            t,
          )}
          messageFilePreview={messageFilePreview}
          canMentionAuthor={mentionableActorIds.has(message.author.id)}
          isAuthorMember={memberActorIds.has(message.author.id)}
          onCardDecision={onCardDecision}
          onOpenArtifact={onOpenArtifact}
          onOpenMessageFile={previewMessageFile}
          presentation={presentations[message.id]}
          onOpenProfile={onOpenProfile}
          onOpenDirectChat={onOpenDirectChat}
          onOpenUrl={onOpenUrl}
          onOpenThread={onOpenThread}
          onMentionAuthor={onMentionAuthor}
          onForwardMessage={onForwardMessage}
          onReply={onReply}
          onToggleReaction={onToggleReaction}
          actorKinds={actorKinds}
          selectedAsContext={selectedContextMessageIds.has(message.id)}
          tenantId={tenantId}
          focused={message.id === focusedMessageId}
          focusHighlight={
            message.id === focusedMessageId
              ? focusedMessageHighlight
              : undefined
          }
          workspaceAgentIds={workspaceAgentIds}
        />
      </Fragment>
    );
  };

  return (
    <AgentAvatarStatusContext.Provider value={avatarContext}>
      {linkedSource ? (
        <LinkedSourceMessagePanel
          actorDisplayNames={actorDisplayNames}
          currentActorId={currentActorId}
          documentTitles={referenceTitles}
          documentMetadata={documentMetadata}
          loadingDocumentIds={loadingDocumentIds}
          linkedSource={linkedSource}
          messageFilePreview={messageFilePreview}
          memberActorIds={memberActorIds}
          mentionableActorIds={mentionableActorIds}
          onClose={onCloseLinkedSource}
          onCardDecision={onCardDecision}
          onOpenArtifact={onOpenArtifact}
          onOpenMessageFile={previewMessageFile}
          onOpenProfile={onOpenProfile}
          onOpenUrl={onOpenUrl}
          onOpenThread={onOpenThread}
          onMentionAuthor={onMentionAuthor}
          onReply={onReply}
          presentations={presentations}
          selectedContextMessageIds={selectedContextMessageIds}
          tenantId={tenantId}
          workspaceAgentIds={workspaceAgentIds}
        />
      ) : null}
      <div
        className={cn(
          "room-readable px-0",
          hasTimelineContent || canLoadOlder
            ? `pt-3 ${bottomPaddingClass}`
            : "my-auto py-5",
        )}
      >
        {/* Earlier Messages load as the reader scrolls near the top. */}
        {loadingOlder ? <LoadingOlderMessages /> : null}

        {hasTimelineContent ? (
          <div className="room-message-list flex flex-col gap-1">
            {candidateMessages.map((message, index) =>
              renderMessage(message, index),
            )}
            {pendingMessages.map((message, index) => {
              // A sending Message shows the time line its committed row
              // will show, so the commit does not insert one above it.
              const startsConversation = timeStartsConversation(
                message.createdAt,
                index > 0
                  ? pendingMessages[index - 1]!.createdAt
                  : candidateMessages.at(-1)?.created_at,
              );
              return (
                <Fragment key={message.clientId}>
                  {startsConversation ? (
                    <div className="room-conversation-time text-center text-xs text-app-subtle">
                      <time
                        dateTime={new Date(message.createdAt).toISOString()}
                      >
                        {formatMessageTime(
                          new Date(message.createdAt).toISOString(),
                          translation,
                        )}
                      </time>
                    </div>
                  ) : null}
                  <PendingMessageRow
                    actorId={currentActorId}
                    actorName={
                      actorDisplayNames[currentActorId ?? ""] ??
                      t(commonMessages.you)
                    }
                    hasReply={hasReplyAction}
                    startsGroup={
                      startsConversation || (index === 0 && startsOwnGroup)
                    }
                    message={message}
                    onCancel={onCancel}
                    onOpenProfile={onOpenProfile}
                    onRetry={onRetry}
                  />
                </Fragment>
              );
            })}
            {(() => {
              const lastCommitted = candidateMessages.at(-1);
              let previousAuthorId =
                pendingMessages.length > 0
                  ? currentActorId
                  : lastCommitted?.author.id;
              let previousIsNotice = Boolean(
                pendingMessages.length === 0 &&
                lastCommitted &&
                isRoomNotice(lastCommitted),
              );
              return voiceLiveEntries.map((entry) => {
                if (entry.kind === "reply") {
                  const startsGroup =
                    Boolean(entry.reply.voiceSessionId) ||
                    previousAuthorId !== entry.reply.actor.id ||
                    previousIsNotice;
                  previousAuthorId = entry.reply.actor.id;
                  previousIsNotice = false;
                  return (
                    <VoiceLiveReplyRow
                      hasReply={hasReplyAction}
                      key={entry.key}
                      onOpenLinkedMessage={onOpenLinkedMessage}
                      onOpenLinkedTask={onOpenLinkedTask}
                      onOpenVoiceActivity={onOpenVoiceActivity}
                      reply={entry.reply}
                      startsGroup={startsGroup}
                    />
                  );
                }
                const showDivider =
                  entry.isFirstDraft &&
                  draftStartsConversation &&
                  entry.draft.startedAt !== undefined;
                const startsGroup =
                  showDivider ||
                  previousAuthorId !== entry.draft.actor.id ||
                  previousIsNotice;
                previousAuthorId = entry.draft.actor.id;
                previousIsNotice = false;
                return (
                  <Fragment key={entry.key}>
                    {showDivider && entry.draft.startedAt !== undefined ? (
                      <div className="room-conversation-time text-center text-xs text-app-subtle">
                        <time
                          dateTime={new Date(
                            entry.draft.startedAt,
                          ).toISOString()}
                        >
                          {formatMessageTime(
                            new Date(entry.draft.startedAt).toISOString(),
                            translation,
                          )}
                        </time>
                      </div>
                    ) : null}
                    <VoiceLiveDraftRow
                      animateEnter={entry.animateEnter}
                      draft={entry.draft}
                      hasReply={hasReplyAction}
                      startsGroup={startsGroup}
                      tenantId={tenantId}
                    />
                  </Fragment>
                );
              });
            })()}
            <TerminalRunNoticeRows
              onOpenAgentActivity={onOpenAgentActivity}
              redeliverRoomRun={redeliverRoomRun}
              rows={terminalRunNotices}
              scopeKey={scopeKey}
              t={t}
            />
            {terminalNotice ? (
              <ChatTimelineNotice role="status">
                {terminalNotice}
              </ChatTimelineNotice>
            ) : null}
          </div>
        ) : messagesArriving ? null : (
          <MessageTimelineEmptyState />
        )}
      </div>
      {filePreviewError ? (
        <p className="room-readable mb-2 text-xs text-app-danger" role="alert">
          {filePreviewError}
        </p>
      ) : null}
    </AgentAvatarStatusContext.Provider>
  );
}

/**
 * Each Run's last view, kept while the Run stays listed. A Run is projected
 * again only when its status or its event list is a new object, so one Run's
 * runtime event does not re-project every other Run. A view holds the words
 * of the language it was projected in, so a language switch projects again.
 */
type RuntimeTimelineViewCache = Map<
  string,
  {
    records: readonly TeamHubRuntimePresentationEventRecord[] | undefined;
    runStatus: TeamHubRunStatus;
    t: Translate;
    view: AgentRunStatusView | undefined;
  }
>;

export function buildRuntimeTimelineViews({
  cache,
  runStatuses,
  runtimePresentationEventsByRunStatusId,
  t,
}: {
  /** Reused and pruned to the given Runs on every pass. */
  cache?: RuntimeTimelineViewCache;
  runStatuses: readonly TeamHubRunStatus[];
  runtimePresentationEventsByRunStatusId: Readonly<
    Record<string, readonly TeamHubRuntimePresentationEventRecord[]>
  >;
  t: Translate;
}) {
  const runtimeStatusViews: AgentRunStatusView[] = [];
  const listed = new Set<string>();
  for (const runStatus of runStatuses) {
    const records = runtimePresentationEventsByRunStatusId[runStatus.id];
    const cached = cache?.get(runStatus.id);
    const view =
      cached?.runStatus === runStatus &&
      cached.records === records &&
      cached.t === t
        ? cached.view
        : runtimeTimelineView(runStatus, records, t);
    listed.add(runStatus.id);
    cache?.set(runStatus.id, { records, runStatus, t, view });
    if (view) runtimeStatusViews.push(view);
  }
  for (const runStatusId of cache?.keys() ?? []) {
    if (!listed.has(runStatusId)) cache?.delete(runStatusId);
  }
  return runtimeStatusViews;
}

function runtimeTimelineView(
  runStatus: TeamHubRunStatus,
  records: readonly TeamHubRuntimePresentationEventRecord[] | undefined,
  t: Translate,
) {
  const presentation = records
    ? projectRuntimeChatPresentation(records)
    : undefined;
  const history = resolveAgentRunStatusHistory({ runStatus, presentation, t });
  if (history.length === 0) return undefined;
  return createAgentRunStatusView(runStatus, history, history.at(-1)!.key);
}

function TypingDots({ className = "" }: { className?: string }) {
  return (
    <span aria-hidden="true" className={`town-dots shrink-0 ${className}`}>
      <span />
      <span />
      <span />
    </span>
  );
}

// Compared in code; `stateLabels` holds the words shown for each.
type AgentRuntimeState =
  | "Canceled"
  | "Completed"
  | "Failed"
  | "Needs attention"
  | "Recovering"
  | "Responding"
  | "Stopped"
  | "Thinking"
  | "Waiting for background task"
  | "Waiting for your input"
  | "Working";

const stateLabels: Record<AgentRuntimeState, Message<string>> = {
  Canceled: m.stateCanceled,
  Completed: m.stateCompleted,
  Failed: m.stateFailed,
  "Needs attention": m.stateNeedsAttention,
  Recovering: m.stateRecovering,
  // An Agent writing its reply reads as typing, like a person.
  Responding: m.stateTyping,
  Stopped: m.stateStopped,
  Thinking: m.stateThinking,
  "Waiting for background task": m.stateWaitingBackground,
  "Waiting for your input": m.stateWaitingForInput,
  Working: m.stateWorking,
};

interface AgentRuntimeStatusSegment {
  activities: readonly RuntimeActivityPresentation[];
  key: string;
  /** What the Dock's status line shows for this Agent. */
  line: AgentStatusLineContent;
  /** The entries of the line's current group, ending with `line`. */
  lineQueue?: readonly AgentStatusLineItem[];
  outputs: readonly RuntimeOutputPresentation[];
  plan?: RuntimePlanPresentation;
  state: AgentRuntimeState;
  /** The Run ended with follow-ups whose delivery is unconfirmed. */
  unconfirmedFollowUps?: true;
}

type AgentRunStatusView = AgentRuntimeStatusSegment & {
  runStatus: TeamHubRunStatus;
  highlightedSegmentKey: string;
  history: readonly AgentRuntimeStatusSegment[];
};

function isLiveAgentRunStatus(runtimeStatus: AgentRunStatusView) {
  return (
    isRunWorking(runtimeStatus.runStatus) &&
    runtimeStatus.state !== "Canceled" &&
    runtimeStatus.state !== "Completed" &&
    runtimeStatus.state !== "Failed" &&
    runtimeStatus.state !== "Stopped" &&
    runtimeStatus.state !== "Needs attention"
  );
}

function resolveAgentRunStatusHistory({
  runStatus,
  presentation,
  t,
}: {
  runStatus: Pick<
    TeamHubRunStatus,
    | "queue_ahead"
    | "queued"
    | "replied"
    | "status"
    | "visibility_kind"
    | "visibility_title"
  >;
  presentation?: RuntimeChatPresentation;
  t: Translate;
}): readonly AgentRuntimeStatusSegment[] {
  if (presentation) {
    const statusItems = presentation.items.filter(
      (item) => item.type === "status",
    );
    const history = statusItems.map((item, index) =>
      resolveAgentRuntimeStatusSegment({
        activities: item.activities,
        first: index === 0,
        key: item.key,
        marks: item.marks,
        outputs: item.outputs,
        plan: item.plan,
        queueAhead: item.queueAhead,
        runStatus: index === statusItems.length - 1 ? runStatus : undefined,
        stage: item.stage,
        status: item.status,
        t,
        terminalOutcome: item.terminalOutcome,
        failure: item.failure,
        title: item.title,
        unconfirmedInputIds: item.unconfirmedInputIds,
      }),
    );
    if (history.length > 0) return history;
    if (!presentation.currentStatus) {
      return runStatus.status === "active"
        ? [fallbackAgentRuntimeStatusSegment(runStatus, t)]
        : runStatus.status === "aborted"
          ? [stoppedAgentRuntimeStatusSegment(t)]
          : [];
    }
    return [
      resolveAgentRuntimeStatusSegment({
        first: true,
        key: "snapshot",
        runStatus,
        queueAhead: presentation.currentQueueAhead,
        stage: presentation.currentStage,
        status: presentation.currentStatus,
        t,
        title: presentation.currentTitle,
      }),
    ];
  }

  return runStatus.status === "active"
    ? [fallbackAgentRuntimeStatusSegment(runStatus, t)]
    : runStatus.status === "aborted"
      ? [stoppedAgentRuntimeStatusSegment(t)]
      : [];
}

function fallbackAgentRuntimeStatusSegment(
  runStatus: Pick<
    TeamHubRunStatus,
    | "queue_ahead"
    | "queued"
    | "replied"
    | "status"
    | "visibility_kind"
    | "visibility_title"
  >,
  t: Translate,
): AgentRuntimeStatusSegment {
  return resolveAgentRuntimeStatusSegment({
    first: true,
    key: "snapshot",
    runStatus,
    status:
      runStatus.queued || (runStatus.queue_ahead ?? 0) > 0
        ? "queued"
        : "working",
    t,
  });
}

// An aborted Run status covers both failed and canceled Runs; until its
// presentation events arrive, the outcome and its cause are not known.
function stoppedAgentRuntimeStatusSegment(
  t: Translate,
): AgentRuntimeStatusSegment {
  return {
    activities: [],
    key: "stopped",
    line: { tone: "warn", text: t(m.runStopped) },
    outputs: [],
    state: "Stopped",
  };
}

function visibilityLineContent(
  runStatus: Pick<
    TeamHubRunStatus,
    "queue_ahead" | "visibility_kind" | "visibility_title"
  >,
  t: Translate,
): AgentStatusLineContent | undefined {
  const kind: string | undefined = runStatus.visibility_kind;
  if (!kind || kind === "foreground") return undefined;
  if (kind === "starting") {
    return {
      tone: "wait",
      ...(runStatus.queue_ahead && runStatus.queue_ahead > 0
        ? { queueAhead: runStatus.queue_ahead }
        : {}),
    };
  }
  return {
    tone: "muted",
    indicator:
      kind === "background_routine"
        ? "clock"
        : kind === "background_callback" || kind === "background_check"
          ? "dot"
          : "sparkle",
    text: runtimeBackgroundLabel(t, runStatus),
  };
}

function resolveAgentRuntimeStatusSegment({
  activities = [],
  first = false,
  key,
  marks = [],
  outputs = [],
  plan,
  queueAhead,
  runStatus,
  stage,
  status,
  t,
  terminalOutcome,
  title,
  unconfirmedInputIds,
  failure,
}: {
  activities?: readonly RuntimeActivityPresentation[];
  /** The Run's first Segment, before which the Agent has done nothing. */
  first?: boolean;
  key: string;
  /** Thinking and Activity starts in order, for the Dock's status line. */
  marks?: readonly RuntimeStatusMark[];
  outputs?: readonly RuntimeOutputPresentation[];
  plan?: RuntimePlanPresentation;
  queueAhead?: number;
  runStatus?: Pick<
    TeamHubRunStatus,
    | "queue_ahead"
    | "queued"
    | "replied"
    | "status"
    | "visibility_kind"
    | "visibility_title"
  >;
  stage?: "loading_local_model";
  status: "queued" | "working" | "thinking" | "waiting_background";
  t: Translate;
  terminalOutcome?: "canceled" | "completed" | "failed";
  failure?: RuntimeExecutionFailure;
  /** The thinking summary while the status is thinking. */
  title?: string;
  unconfirmedInputIds?: readonly string[];
}): AgentRuntimeStatusSegment {
  const activeActivities = activities
    .filter((activity) => activity.outcome === undefined)
    .reverse();
  let phase: RuntimeActivityPresentation | undefined;
  for (const activity of activeActivities) {
    const priority = livePhasePriority(activity);
    if (
      priority === 1 &&
      (status === "queued" || status === "waiting_background")
    )
      continue;
    if (priority > (phase ? livePhasePriority(phase) : 0)) phase = activity;
  }
  const unconfirmed = Boolean(terminalOutcome && unconfirmedInputIds?.length);
  const state: AgentRuntimeState =
    unconfirmed && terminalOutcome !== "failed"
      ? "Needs attention"
      : terminalOutcome === "completed"
        ? "Completed"
        : terminalOutcome === "canceled"
          ? "Canceled"
          : terminalOutcome === "failed"
            ? isRunInterruption(failure)
              ? "Stopped"
              : "Failed"
            : phase?.kind === "interaction"
              ? "Waiting for your input"
              : phase?.kind === "recovery"
                ? "Recovering"
                : phase?.kind === "response" && phase.title !== "awaiting_model"
                  ? "Responding"
                  : phase
                    ? "Working"
                    : status === "waiting_background"
                      ? "Waiting for background task"
                      : status === "thinking"
                        ? "Thinking"
                        : "Working";
  // Like grok-bot's, the status line names what the Agent did last and plays
  // the entries of its current group in order (see statusLineQueue). Dots
  // wait for the Agent's first Activity or thinking, and Working follows a
  // message once it has gone out (an output closes its Segment).
  const queue = statusLineQueue(marks, activities, t);
  const failureReason =
    state === "Failed" ? runtimeFailureLineReason(t, failure) : undefined;
  const failedText = failureReason
    ? t(m.runFailedWith, { reason: failureReason })
    : t(m.runFailed);
  const stoppedText = runtimeFailureMessage(t, failure);
  const countAhead = queueAhead ?? runStatus?.queue_ahead;
  const working: AgentStatusLineContent = {
    tone: "live",
    text: t(m.stateWorking),
    indicator: "clock",
    transient: "fallback",
  };
  const baseLine: AgentStatusLineContent =
    state === "Failed"
      ? {
          tone: "danger",
          text: unconfirmed
            ? runtimeFollowUpWarning(t, failedText)
            : failedText,
        }
      : state === "Stopped"
        ? {
            tone: "warn",
            text: unconfirmed
              ? runtimeFollowUpWarning(t, stoppedText)
              : stoppedText,
          }
        : state === "Needs attention"
          ? {
              tone: "warn",
              text:
                terminalOutcome === "canceled"
                  ? runtimeFollowUpWarning(t, t(m.runCanceled))
                  : t(m.followUpUnconfirmed),
            }
          : phase && !terminalOutcome
            ? {
                tone: "live",
                text: toolPresentation(
                  t,
                  phase.kind,
                  phase.title,
                  phase.entries,
                  { activityId: phase.activityId },
                ).summary,
                ...(isRuntimePhaseNotice(phase)
                  ? { indicator: "clock" as const }
                  : { iconKind: phase.kind }),
                activityId: phase.activityId,
                phase: true,
              }
            : status === "queued" && stage === "loading_local_model"
              ? {
                  tone: "live",
                  indicator: "clock",
                  text: t(m.loadingLocalModel),
                  phase: true,
                  transient: "fallback",
                }
              : status === "queued"
                ? {
                    tone: "wait",
                    ...(countAhead && countAhead > 0
                      ? { queueAhead: countAhead }
                      : {}),
                  }
                : status === "waiting_background"
                  ? {
                      tone: "live",
                      indicator: "clock",
                      text: t(m.stateWaitingBackground),
                      phase: true,
                      transient: "fallback",
                    }
                  : outputs.length > 0 &&
                      !activeActivities.some(
                        (activity) => activity.kind !== "message",
                      )
                    ? working
                    : queue.length > 0
                      ? queue.at(-1)!.content
                      : status === "thinking" &&
                          (!marks.length || marks.at(-1)?.type === "thinking")
                        ? {
                            tone: "live",
                            text: title?.trim() || t(m.stateThinking),
                          }
                        : first && activities.length === 0
                          ? { tone: "wait" }
                          : working;
  const visibilityLine =
    runStatus && runStatus.status === "active" && !runStatus.replied
      ? visibilityLineContent(runStatus, t)
      : undefined;
  const applyVisibilityOverride =
    visibilityLine !== undefined &&
    !terminalOutcome &&
    state !== "Failed" &&
    state !== "Stopped" &&
    state !== "Needs attention" &&
    !phase &&
    status !== "waiting_background" &&
    stage !== "loading_local_model" &&
    (runStatus?.visibility_kind !== "starting" ||
      (status !== "thinking" &&
        activities.length === 0 &&
        status !== "queued"));
  const line = applyVisibilityOverride ? visibilityLine : baseLine;
  const lineQueue =
    !applyVisibilityOverride &&
    queue.length > 0 &&
    line === queue.at(-1)!.content
      ? queue
      : undefined;
  return {
    activities,
    key,
    line,
    ...(lineQueue ? { lineQueue } : {}),
    outputs,
    plan,
    state,
    ...(unconfirmed ? { unconfirmedFollowUps: true as const } : {}),
  };
}

/**
 * The status line's entries since the latest group began. Thinking, with its
 * title, and a Runtime's own description of an Activity start a group; the
 * steps of each Activity follow. An unnamed command keeps the preceding
 * description. Delivery closes finished steps when the message reaches the Room.
 */
function statusLineQueue(
  marks: readonly RuntimeStatusMark[],
  activities: readonly RuntimeActivityPresentation[],
  t: Translate,
): AgentStatusLineItem[] {
  const byId = new Map(
    activities.map((activity) => [activity.activityId, activity]),
  );
  const marked = new Set(
    marks.flatMap((mark) =>
      mark.type === "activity" ? [mark.activityId] : [],
    ),
  );
  const carried: RuntimeStatusMark[] = [];
  for (const activity of activities) {
    if (activity.outcome === undefined && !marked.has(activity.activityId))
      carried.push({ type: "activity", activityId: activity.activityId });
  }
  const lastActivity = [...marks]
    .reverse()
    .find((mark) => mark.type === "activity");
  let items: {
    key: string;
    text: string;
    iconKind?: string;
    activityId?: string;
    startsGroup?: boolean;
    transient?: "compose";
  }[] = [];
  const isRunning = (item: (typeof items)[number]) =>
    item.activityId !== undefined &&
    byId.get(item.activityId)?.outcome === undefined;
  for (const mark of [...carried, ...marks]) {
    if (mark.type === "thinking") {
      items.push({
        key: mark.key,
        text: mark.title?.trim() || t(m.stateThinking),
        startsGroup: true,
      });
      continue;
    }
    const activity = byId.get(mark.activityId);
    if (!activity) continue;
    if (
      activity.kind === "message" ||
      activity.kind === "response" ||
      activity.kind === "review" ||
      activity.kind === "recovery" ||
      activity.kind === "interaction"
    ) {
      items = items.filter(isRunning);
      continue;
    }
    const compose =
      activity.kind === "tool" && activity.activityId.startsWith("phase-");
    if (compose && activity.outcome === "succeeded" && mark !== lastActivity)
      continue;
    const phaseLabel = activityPhaseLabel(t, activity);
    const named = phaseLabel
      ? { steps: [phaseLabel] }
      : activityStatusLine(
          t,
          activity.kind,
          toolInputFromEntries(activity.entries),
          activity.title,
        );
    const appearance = {
      activityId: activity.activityId,
      iconKind: named.iconKind ?? activity.kind,
      ...(compose ? { transient: "compose" as const } : {}),
    };
    if (named.title) {
      items.push({
        key: `${activity.activityId}:title`,
        text: named.title,
        startsGroup: true,
        ...appearance,
      });
      continue;
    }
    // A quiet command keeps an existing description. Without one, its kind
    // is more informative than the inter-turn Working placeholder.
    const steps =
      !named.steps.length && !items.length && activity.kind === "command"
        ? [t(m.summaryCommand)]
        : named.steps;
    steps.forEach((text, index) => {
      items.push({
        key: `${activity.activityId}:${index}`,
        text,
        ...appearance,
      });
    });
  }
  // A finished sibling must not hide an older tool that is still running,
  // even when the finished tool's title started a new group.
  if (items.some(isRunning))
    items = items.filter((item) => !item.activityId || isRunning(item));
  const queue: AgentStatusLineItem[] = [];
  for (const { key, startsGroup, ...content } of items) {
    if (startsGroup) queue.length = 0;
    const previous = queue.at(-1);
    if (
      !startsGroup &&
      previous?.content.tone === "live" &&
      previous.content.text === content.text
    ) {
      previous.content = { tone: "live", ...content };
    } else {
      queue.push({ key, content: { tone: "live", ...content } });
    }
  }
  return queue;
}

function activitySummary(activity: RuntimeActivityPresentation, t: Translate) {
  const phaseLabel = activityPhaseLabel(t, activity);
  if (phaseLabel) return phaseLabel;
  if (activity.kind === "interaction") return t(m.stateWaitingForInput);
  if (activity.kind === "response") return t(m.preparingReply);
  return toolPresentation(t, activity.kind, undefined, activity.entries)
    .summary;
}

function createAgentRunStatusView(
  runStatus: TeamHubRunStatus,
  history: readonly AgentRuntimeStatusSegment[],
  highlightedSegmentKey: string,
): AgentRunStatusView {
  const highlighted =
    history.find((segment) => segment.key === highlightedSegmentKey) ??
    history[history.length - 1]!;
  return {
    ...highlighted,
    runStatus,
    highlightedSegmentKey: highlighted.key,
    history,
  };
}

function avatarStatus(
  row: AgentRunStatusView,
  t: Translate,
): AgentAvatarStatus {
  return {
    status: t(stateLabels[row.state]),
    activities: row.activities.flatMap((activity) =>
      activity.outcome
        ? []
        : [{ id: activity.activityId, label: activitySummary(activity, t) }],
    ),
  };
}

interface AgentStreamingDockEntry {
  agent: {
    display_name: string;
    id: string;
    kind: "agent";
  };
  key: string;
  /** The Run the entry shows; a local typing or Voice Live entry has none. */
  runKey?: string;
  runId?: string;
  runtimeStatus?: AgentRunStatusView;
  waitingForDecision?: boolean;
  voiceLiveActivity?: AgentStreamingVoiceLiveActivity;
}

/** An Agent's direct Voice Live turn progress shown independently of Room Runs. */
export interface AgentStreamingVoiceLiveActivity {
  agent: {
    display_name: string;
    id: string;
    kind: "agent";
  };
  voiceSessionId: string;
  turnId: string;
  active: boolean;
  activeTool?: {
    callId: string;
    toolName: string;
    summary?: string;
  };
}

/** An Agent the Dock shows as starting without a Run, such as paced setup. */
export interface AgentStreamingTypingAgent {
  display_name: string;
  id: string;
}

const EMPTY_SCOPE_KEY: readonly string[] = [];
const EMPTY_AGENT_RUNTIME_UPDATED_AT: Readonly<Record<string, string>> = {};

export function hasAgentStreamingStatusDockEntries({
  agentRuntimeUpdatedAtByActorId = EMPTY_AGENT_RUNTIME_UPDATED_AT,
  runStatuses = EMPTY_RUN_STATUSES,
  runtimePresentationEventsByRunStatusId = EMPTY_RUNTIME_EVENTS,
  t,
  typingAgent,
  voiceLiveActivity,
  waitingDecisionSince,
}: {
  agentRuntimeUpdatedAtByActorId?: Readonly<Record<string, string>>;
  runStatuses?: readonly TeamHubRunStatus[];
  runtimePresentationEventsByRunStatusId?: Readonly<
    Record<string, readonly TeamHubRuntimePresentationEventRecord[]>
  >;
  t: Translate;
  typingAgent?: AgentStreamingTypingAgent;
  voiceLiveActivity?: AgentStreamingVoiceLiveActivity;
  waitingDecisionSince?: ReadonlyMap<string, string>;
}): boolean {
  if (typingAgent || voiceLiveActivity?.active) return true;
  return (
    dockRuntimeStatuses(
      runStatuses,
      runtimePresentationEventsByRunStatusId,
      undefined,
      t,
      agentRuntimeUpdatedAtByActorId,
      waitingDecisionSince,
    ).length > 0
  );
}

export function AgentTerminalRunNotices({
  agentRuntimeUpdatedAtByActorId = EMPTY_AGENT_RUNTIME_UPDATED_AT,
  onOpenAgentActivity,
  redeliverRoomRun,
  runStatuses = EMPTY_RUN_STATUSES,
  runtimePresentationEventsByRunStatusId = EMPTY_RUNTIME_EVENTS,
  scopeKey = EMPTY_SCOPE_KEY,
  waitingDecisionSince,
}: {
  agentRuntimeUpdatedAtByActorId?: Readonly<Record<string, string>>;
  onOpenAgentActivity?: (
    actorId: string,
    runStatusId?: string,
    runId?: string,
  ) => void;
  redeliverRoomRun?: (runId: string) => Promise<TeamHubRoomRunRedeliverResult>;
  runStatuses?: readonly TeamHubRunStatus[];
  runtimePresentationEventsByRunStatusId?: Readonly<
    Record<string, readonly TeamHubRuntimePresentationEventRecord[]>
  >;
  scopeKey?: readonly string[];
  waitingDecisionSince?: ReadonlyMap<string, string>;
}) {
  const t = useT();
  const runtimeViewCache = useRef<RuntimeTimelineViewCache>(new Map());
  const rows = useMemo(
    () =>
      timelineTerminalRunStatuses(
        runStatuses,
        runtimePresentationEventsByRunStatusId,
        runtimeViewCache.current,
        t,
        agentRuntimeUpdatedAtByActorId,
        waitingDecisionSince,
      ),
    [
      agentRuntimeUpdatedAtByActorId,
      runStatuses,
      runtimePresentationEventsByRunStatusId,
      t,
      waitingDecisionSince,
    ],
  );
  return (
    <TerminalRunNoticeRows
      onOpenAgentActivity={onOpenAgentActivity}
      redeliverRoomRun={redeliverRoomRun}
      rows={rows}
      scopeKey={scopeKey}
      t={t}
    />
  );
}

function TerminalRunNoticeRows({
  onOpenAgentActivity,
  redeliverRoomRun,
  rows,
  scopeKey,
  t,
}: {
  onOpenAgentActivity?: (
    actorId: string,
    runStatusId?: string,
    runId?: string,
  ) => void;
  redeliverRoomRun?: (runId: string) => Promise<TeamHubRoomRunRedeliverResult>;
  rows: readonly AgentRunStatusView[];
  scopeKey: readonly string[];
  t: Translate;
}) {
  if (rows.length === 0) return null;
  return (
    <>
      {rows.map((row) => {
        const line = row.line;
        const isDanger = line.tone === "danger";
        const text = statusLineText(line, t);
        const runId = row.runStatus.run_id;
        return (
          <ChatTimelineNotice
            action={
              row.unconfirmedFollowUps && runId && redeliverRoomRun ? (
                <AgentRunResendButton
                  controlKey={row.runStatus.agent.id}
                  name={row.runStatus.agent.display_name}
                  redeliver={() => redeliverRoomRun(runId)}
                  runId={runId}
                  scopeKey={scopeKey}
                />
              ) : undefined
            }
            key={row.runStatus.id}
            onClick={
              onOpenAgentActivity
                ? () =>
                    onOpenAgentActivity(
                      row.runStatus.agent.id,
                      row.runStatus.id,
                      row.runStatus.run_id,
                    )
                : undefined
            }
            role={isDanger ? "alert" : "status"}
            title={t(m.labeled, {
              label: row.runStatus.agent.display_name,
              value: text,
            })}
            tone={isDanger ? "danger" : "warning"}
          >
            {t(m.labeled, {
              label: row.runStatus.agent.display_name,
              value: text,
            })}
            {isDanger ? (
              <span className="ml-1.5 underline decoration-app-border-strong underline-offset-2">
                {t(m.details)}
              </span>
            ) : null}
          </ChatTimelineNotice>
        );
      })}
    </>
  );
}

export function AgentStreamingStatusDock({
  agentRuntimeUpdatedAtByActorId = EMPTY_AGENT_RUNTIME_UPDATED_AT,
  cancelRoomRun,
  runStatuses = EMPTY_RUN_STATUSES,
  onViewActivity,
  onViewVoiceActivity,
  runtimePresentationEventsByRunStatusId = EMPTY_RUNTIME_EVENTS,
  scopeKey = EMPTY_SCOPE_KEY,
  typingAgent,
  voiceLiveActivity,
  waitingDecisionSince,
}: {
  /** Timestamp when each Agent's runtime config changed; stale Failed/Stopped dock entries older than this are omitted. */
  agentRuntimeUpdatedAtByActorId?: Readonly<Record<string, string>>;
  cancelRoomRun?: (
    runId: string,
    requestId: string,
  ) => Promise<TeamHubRoomRunCancelResult>;
  /** Resends a finished Run's unconfirmed follow-ups to its Agent. */
  redeliverRoomRun?: (runId: string) => Promise<TeamHubRoomRunRedeliverResult>;
  runStatuses?: readonly TeamHubRunStatus[];
  onViewActivity?: (
    runStatusId: string,
    agent: {
      display_name: string;
      id: string;
      kind: "agent";
    },
    runId?: string,
  ) => void;
  onViewVoiceActivity?: (
    voiceSessionId: string,
    voiceTurnId: string,
    agent: {
      display_name: string;
      id: string;
      kind: "agent";
    },
  ) => void;
  runtimePresentationEventsByRunStatusId?: Readonly<
    Record<string, readonly TeamHubRuntimePresentationEventRecord[]>
  >;
  /** Scopes the Stop state to the Room or Thread that shows the Dock. */
  scopeKey?: readonly string[];
  /** Shown only while that Agent has no Run status; it offers no Stop. */
  typingAgent?: AgentStreamingTypingAgent;
  /** Shown alongside any same-Agent Room Run without offering Stop. */
  voiceLiveActivity?: AgentStreamingVoiceLiveActivity;
  /**
   * For each Agent with a decision card still waiting on the current Human,
   * when its newest one was posted.
   */
  waitingDecisionSince?: ReadonlyMap<string, string>;
}) {
  const t = useT();
  const runtimeViewCache = useRef<RuntimeTimelineViewCache>(new Map());
  const runtimeStatuses = useMemo(
    () =>
      dockRuntimeStatuses(
        runStatuses,
        runtimePresentationEventsByRunStatusId,
        runtimeViewCache.current,
        t,
        agentRuntimeUpdatedAtByActorId,
        waitingDecisionSince,
      ),
    [
      agentRuntimeUpdatedAtByActorId,
      runStatuses,
      runtimePresentationEventsByRunStatusId,
      t,
      waitingDecisionSince,
    ],
  );
  const entries = useMemo<AgentStreamingDockEntry[]>(() => {
    const next: AgentStreamingDockEntry[] = runtimeStatuses.map(
      ({ runtimeStatus, waitingForDecision }) => ({
        agent: runtimeStatus.runStatus.agent,
        key: runtimeStatus.runStatus.agent.id,
        runKey: JSON.stringify([
          runtimeStatus.runStatus.id,
          runtimeStatus.runStatus.run_id,
        ]),
        runId: runtimeStatus.runStatus.run_id,
        runtimeStatus,
        waitingForDecision,
      }),
    );
    if (voiceLiveActivity?.active) {
      // Direct Voice Live activity uses its own key so it cleanly coexists
      // with any active Room Run for the same Agent and never mounts Stop.
      next.push({
        agent: voiceLiveActivity.agent,
        key: `voice:${voiceLiveActivity.voiceSessionId}:${voiceLiveActivity.turnId}`,
        voiceLiveActivity,
      });
    }
    if (!typingAgent) return next;
    // A new request replaces the Agent's old failure, but never a live Run.
    const existing = next.findIndex((entry) => entry.key === typingAgent.id);
    const typing = {
      agent: { ...typingAgent, kind: "agent" as const },
      key: typingAgent.id,
    };
    if (existing < 0) next.push(typing);
    else if (
      !next[existing]!.waitingForDecision &&
      next[existing]!.runtimeStatus &&
      !isLiveAgentRunStatus(next[existing]!.runtimeStatus)
    )
      next[existing] = typing;
    return next;
  }, [runtimeStatuses, typingAgent, voiceLiveActivity]);
  const workingEntries = entries.filter(
    (entry) =>
      !entry.waitingForDecision &&
      (!entry.runtimeStatus || !isTerminalDockStatus(entry.runtimeStatus)),
  );
  useRoomRenderTiming("dock", {
    result: workingEntries.length ? "working" : "stopped",
    runStatusIds: workingEntries.flatMap((entry) =>
      entry.runtimeStatus ? [entry.runtimeStatus.runStatus.id] : [],
    ),
    runIds: workingEntries.flatMap((entry) =>
      entry.runId ? [entry.runId] : [],
    ),
  });

  if (entries.length === 0) return null;

  return (
    <AgentStreamingStatusDockBody
      cancelRoomRun={cancelRoomRun}
      entries={entries}
      onViewActivity={onViewActivity}
      onViewVoiceActivity={onViewVoiceActivity}
      scopeKey={scopeKey}
      t={t}
    />
  );
}

function AgentStreamingStatusDockBody({
  cancelRoomRun,
  entries,
  onViewActivity,
  onViewVoiceActivity,
  scopeKey,
  t,
}: {
  cancelRoomRun?: (
    runId: string,
    requestId: string,
  ) => Promise<TeamHubRoomRunCancelResult>;
  entries: readonly AgentStreamingDockEntry[];
  onViewActivity?: (
    runStatusId: string,
    agent: {
      display_name: string;
      id: string;
      kind: "agent";
    },
    runId?: string,
  ) => void;
  onViewVoiceActivity?: (
    voiceSessionId: string,
    voiceTurnId: string,
    agent: {
      display_name: string;
      id: string;
      kind: "agent";
    },
  ) => void;
  scopeKey: readonly string[];
  t: Translate;
}) {
  // Mounted only while entries exist, so dismissing the last entry resets
  // hover/focus state automatically without leaving rotation paused.
  const [hovered, setHovered] = useState(false);
  const lineTargets = useMemo(
    () =>
      entries.map((entry) => ({
        id: entry.key,
        runKey: entry.runKey,
        content: dockEntryLine(entry, t),
        activeActivityIds: entry.runtimeStatus?.activities
          .filter((activity) => activity.outcome === undefined)
          .map((activity) => activity.activityId),
        ...(!entry.waitingForDecision && entry.runtimeStatus?.lineQueue
          ? { queue: entry.runtimeStatus.lineQueue }
          : {}),
      })),
    [entries, t],
  );
  const line = useAgentStatusLine(lineTargets, hovered);

  const openActivityLabel = t(
    entries.some((entry) => entry.waitingForDecision)
      ? m.openAgentStatusActivity
      : m.openAgentsWorkingActivity,
  );
  const shownEntry = entries.find(
    (entry) =>
      entry.key === line.current?.id && entry.runKey === line.current.runKey,
  );
  const shownActivity = shownEntry?.runtimeStatus
    ? {
        kind: "run" as const,
        runStatusId: shownEntry.runtimeStatus.runStatus.id,
        runId: shownEntry.runtimeStatus.runStatus.run_id,
      }
    : shownEntry?.voiceLiveActivity && onViewVoiceActivity
      ? {
          kind: "voice" as const,
          voiceSessionId: shownEntry.voiceLiveActivity.voiceSessionId,
          turnId: shownEntry.voiceLiveActivity.turnId,
        }
      : undefined;

  return (
    // Sits directly above the composer in document flow so it never paints a
    // solid box over the latest Message.
    <div
      className="room-notice-enter room-readable pb-1"
      data-testid="agent-streaming-status-dock"
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget))
          setHovered(false);
      }}
      onFocus={() => setHovered(true)}
      onPointerEnter={() => setHovered(true)}
      onPointerLeave={() => setHovered(false)}
    >
      <div className="flex min-h-7 max-w-full items-center gap-1">
        <button
          aria-label={openActivityLabel}
          className="flex min-h-7 min-w-0 flex-1 items-center gap-2 rounded-md px-1 text-left text-xs text-app-muted transition-colors hover:bg-app-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:hover:bg-transparent"
          disabled={!shownActivity}
          onClick={() => {
            // The status line opens the shown Agent's Activity panel.
            if (!shownActivity || !shownEntry) return;
            if (shownActivity.kind === "voice") {
              onViewVoiceActivity?.(
                shownActivity.voiceSessionId,
                shownActivity.turnId,
                shownEntry.agent,
              );
              return;
            }
            if (shownActivity.runId)
              onViewActivity?.(
                shownActivity.runStatusId,
                shownEntry.agent,
                shownActivity.runId,
              );
            else onViewActivity?.(shownActivity.runStatusId, shownEntry.agent);
          }}
          title={
            shownEntry && line.current
              ? t(m.labeled, {
                  label: shownEntry.agent.display_name,
                  value: statusLineText(line.current.content, t),
                })
              : undefined
          }
          type="button"
        >
          <StatusLineRoll
            className="size-5 shrink-0"
            current={line.current}
            previous={line.previous}
            itemKey={(shown) => shown.id}
            render={(shown) => {
              const entry = entries.find((item) => item.key === shown.id);
              return (
                <ActorAvatar
                  actorId={entry?.agent.id ?? shown.id}
                  kind="agent"
                  name={entry?.agent.display_name ?? ""}
                  size="xxs"
                />
              );
            }}
          />
          <StatusLineTextRoll
            className="h-[21px] min-w-0 flex-1"
            current={line.current}
            previous={line.previous}
          />
        </button>
        {shownEntry ? (
          <DockEntryStop
            cancelRoomRun={cancelRoomRun}
            entry={shownEntry}
            scopeKey={scopeKey}
          />
        ) : null}
      </div>
    </div>
  );
}

function DockEntryStop({
  cancelRoomRun,
  entry,
  scopeKey,
}: {
  cancelRoomRun?: (
    runId: string,
    requestId: string,
  ) => Promise<TeamHubRoomRunCancelResult>;
  entry: AgentStreamingDockEntry;
  scopeKey: readonly string[];
}) {
  const { runId, runtimeStatus } = entry;
  if (
    !runId ||
    !cancelRoomRun ||
    !runtimeStatus ||
    !isLiveAgentRunStatus(runtimeStatus)
  )
    return null;
  // The status line keeps Stop mounted, so a new Run gets a new button and
  // request ID; a stop in flight is still found through its Run.
  return (
    <AgentRunStopButton
      cancel={(requestId) => cancelRoomRun(runId, requestId)}
      controlKey={entry.agent.id}
      key={runId}
      runId={runId}
      name={entry.agent.display_name}
      scopeKey={scopeKey}
    />
  );
}

function isTerminalDockStatus(row: AgentRunStatusView): boolean {
  return (
    row.state === "Failed" ||
    row.state === "Stopped" ||
    row.state === "Needs attention"
  );
}

function isTimestampAfter(later: string, earlier: string): boolean {
  const laterMs = Date.parse(later);
  const earlierMs = Date.parse(earlier);
  if (!Number.isNaN(laterMs) && !Number.isNaN(earlierMs)) {
    return laterMs > earlierMs;
  }
  return later > earlier;
}

function latestRunStatusesByAgent(
  runStatuses: readonly TeamHubRunStatus[],
  runtimePresentationEventsByRunStatusId: Readonly<
    Record<string, readonly TeamHubRuntimePresentationEventRecord[]>
  >,
  cache: RuntimeTimelineViewCache | undefined,
  t: Translate,
): AgentRunStatusView[] {
  const latestByAgent = new Map<string, TeamHubRunStatus>();
  for (const runStatus of runStatuses) {
    const current = latestByAgent.get(runStatus.agent.id);
    // A working Run wins over ended ones so its Stop stays reachable; among
    // equals, Run order follows creation, not a delayed update to an older
    // failure.
    const working = isRunWorking(runStatus);
    if (
      !current ||
      (working && !isRunWorking(current)) ||
      (working === isRunWorking(current) &&
        (current.created_at < runStatus.created_at ||
          (current.created_at === runStatus.created_at &&
            current.id < runStatus.id)))
    ) {
      latestByAgent.set(runStatus.agent.id, runStatus);
    }
  }
  // Select before projection: a completed Run may have no displayable history.
  return buildRuntimeTimelineViews({
    cache,
    runStatuses: [...latestByAgent.values()],
    runtimePresentationEventsByRunStatusId,
    t,
  });
}

function isHiddenByRuntimeUpdate(
  row: AgentRunStatusView,
  agentRuntimeUpdatedAtByActorId: Readonly<Record<string, string>>,
): boolean {
  if (
    (row.state !== "Failed" && row.state !== "Stopped") ||
    row.unconfirmedFollowUps
  ) {
    return false;
  }
  const agentRuntimeUpdatedAt =
    agentRuntimeUpdatedAtByActorId[row.runStatus.agent.id];
  return Boolean(
    agentRuntimeUpdatedAt &&
    isTimestampAfter(agentRuntimeUpdatedAt, row.runStatus.updated_at),
  );
}

/** Live Runs and Runs awaiting a decision card stay in the status dock above the composer. */
function dockRuntimeStatuses(
  runStatuses: readonly TeamHubRunStatus[],
  runtimePresentationEventsByRunStatusId: Readonly<
    Record<string, readonly TeamHubRuntimePresentationEventRecord[]>
  >,
  cache: RuntimeTimelineViewCache | undefined,
  t: Translate,
  agentRuntimeUpdatedAtByActorId: Readonly<Record<string, string>>,
  waitingDecisionSince: ReadonlyMap<string, string> | undefined,
) {
  return latestRunStatusesByAgent(
    runStatuses,
    runtimePresentationEventsByRunStatusId,
    cache,
    t,
  ).flatMap((runtimeStatus) => {
    const waitingForDecision = isRunWaitingOnDecision(
      runtimeStatus.runStatus,
      runtimePresentationEventsByRunStatusId[runtimeStatus.runStatus.id],
      waitingDecisionSince,
    );
    return isLiveAgentRunStatus(runtimeStatus) ||
      (waitingForDecision &&
        !isHiddenByRuntimeUpdate(runtimeStatus, agentRuntimeUpdatedAtByActorId))
      ? [{ runtimeStatus, waitingForDecision }]
      : [];
  });
}

/** Ended Failed/Stopped/Needs-attention Runs render as centered system pills inside the timeline. */
function timelineTerminalRunStatuses(
  runStatuses: readonly TeamHubRunStatus[],
  runtimePresentationEventsByRunStatusId: Readonly<
    Record<string, readonly TeamHubRuntimePresentationEventRecord[]>
  >,
  cache: RuntimeTimelineViewCache,
  t: Translate,
  agentRuntimeUpdatedAtByActorId: Readonly<Record<string, string>>,
  waitingDecisionSince: ReadonlyMap<string, string> | undefined,
) {
  return latestRunStatusesByAgent(
    runStatuses,
    runtimePresentationEventsByRunStatusId,
    cache,
    t,
  ).filter((row) => {
    if (isLiveAgentRunStatus(row)) return false;
    if (!isTerminalDockStatus(row)) return false;
    if (
      isRunWaitingOnDecision(
        row.runStatus,
        runtimePresentationEventsByRunStatusId[row.runStatus.id],
        waitingDecisionSince,
      )
    )
      return false;
    return !isHiddenByRuntimeUpdate(row, agentRuntimeUpdatedAtByActorId);
  });
}

function dockEntryLine(
  entry: AgentStreamingDockEntry,
  t: Translate,
): AgentStatusLineContent {
  if (entry.voiceLiveActivity) {
    const activeTool = entry.voiceLiveActivity.activeTool;
    if (activeTool) {
      return {
        tone: "live",
        text:
          activeTool.summary && activeTool.summary !== activeTool.toolName
            ? activeTool.summary
            : formatVoiceLiveToolName(activeTool.toolName, t),
      };
    }
    return { tone: "wait" };
  }
  if (entry.waitingForDecision) {
    return { tone: "waiting", text: t(m.waitingForDecision) };
  }
  return entry.runtimeStatus?.line ?? { tone: "wait" };
}

function statusLineText(content: AgentStatusLineContent, t: Translate) {
  return content.tone === "wait"
    ? runtimeQueueLabel(t, content.queueAhead)
    : content.text;
}

/** The line's text; a long-running Activity's minutes follow it directly. */
function StatusLineText({
  content,
  minutes,
  settled,
}: {
  content: AgentStatusLineContent;
  minutes?: number;
  settled?: boolean;
}) {
  const t = useT();
  if (content.tone === "wait") {
    return (
      <span className="flex min-w-0 items-center gap-1.5">
        <TypingDots className="text-app-subtle" />
        {content.queueAhead && content.queueAhead > 0 ? (
          <span className="min-w-0 truncate leading-4 text-app-subtle tabular-nums">
            {runtimeQueueLabel(t, content.queueAhead)}
          </span>
        ) : null}
      </span>
    );
  }
  const ended =
    content.tone === "danger" ||
    content.tone === "warn" ||
    content.tone === "waiting";
  const text = (
    <span
      className={cn(
        "block min-w-0 truncate leading-4",
        content.tone === "live" && !settled && "town-status-shimmer",
        content.tone === "muted" && "text-app-subtle",
        content.tone === "danger" && "text-app-ink",
        (content.tone === "warn" || content.tone === "waiting") &&
          "text-app-muted",
      )}
    >
      {content.text}
    </span>
  );
  // Ended Runs distinguish failure (danger dot) from interruption or waiting
  // (warning dot) without flooding the line in error color.
  if (ended)
    return (
      <span className="flex min-w-0 items-center gap-1.5">
        <span
          aria-hidden="true"
          className={cn(
            "size-1.5 shrink-0 rounded-full",
            content.tone === "danger" ? "bg-app-danger" : "bg-app-warning",
            content.tone === "waiting" && "motion-safe:animate-pulse",
          )}
        />
        {text}
        {content.tone === "danger" ? (
          <span className="shrink-0 leading-4 text-app-muted underline decoration-app-border-strong underline-offset-2">
            {t(m.details)}
          </span>
        ) : null}
      </span>
    );
  if (content.tone === "muted" && content.indicator) {
    return (
      <span className="flex min-w-0 items-center gap-1.5">
        {content.indicator === "sparkle" ? (
          <Icon
            className="shrink-0 text-app-subtle"
            icon={SparklesIcon}
            size={13}
          />
        ) : content.indicator === "clock" ? (
          <Icon
            className="shrink-0 text-app-subtle"
            icon={Clock01Icon}
            size={13}
          />
        ) : (
          <span
            aria-hidden="true"
            className="size-1.5 shrink-0 rounded-full bg-app-subtle/70"
          />
        )}
        {text}
      </span>
    );
  }
  if (!minutes) return text;
  return (
    <span className="flex min-w-0 items-center gap-1">
      {text}
      <span className="shrink-0 leading-4 text-app-subtle tabular-nums">
        · {t(m.elapsedMinutes, { minutes })}
      </span>
    </span>
  );
}

/** Rolls a new item up from below while the previous one leaves the top. */
function StatusLineRoll({
  className,
  current,
  itemKey,
  previous,
  render,
}: {
  className: string;
  current?: AgentStatusLineShown;
  itemKey: (shown: AgentStatusLineShown) => string;
  previous?: AgentStatusLineShown;
  render: (shown: AgentStatusLineShown) => ReactNode;
}) {
  const currentKey = current ? itemKey(current) : undefined;
  return (
    <span className={cn("grid grid-cols-1 overflow-hidden", className)}>
      {previous && itemKey(previous) !== currentKey ? (
        <span
          aria-hidden="true"
          className="town-status-roll-out col-start-1 row-start-1 flex min-w-0 items-center"
          key={`out:${itemKey(previous)}`}
        >
          {render(previous)}
        </span>
      ) : null}
      {current ? (
        <span
          className="town-status-roll-in col-start-1 row-start-1 flex min-w-0 items-center"
          key={`in:${currentKey}`}
        >
          {render(current)}
        </span>
      ) : null}
    </span>
  );
}

/** The current glyph and both text layers share one layout during a roll. */
function StatusLineTextRoll({
  className,
  current,
  previous,
}: {
  className: string;
  current?: AgentStatusLineShown;
  previous?: AgentStatusLineShown;
}) {
  const currentKey = current ? `${current.id}:${current.key}` : undefined;
  const previousKey = previous ? `${previous.id}:${previous.key}` : undefined;
  const currentLiveIcon =
    current?.content.tone === "live"
      ? current.content.iconKind
        ? toolAppearance(current.content.iconKind).glyph
        : current.content.indicator === "clock"
          ? Clock01Icon
          : Loading03Icon
      : undefined;

  return (
    <span className={cn("flex min-w-0 items-center gap-[7px]", className)}>
      {currentLiveIcon ? (
        <span
          aria-hidden="true"
          className="inline-flex size-[15px] shrink-0 items-center justify-center text-app-activity-muted"
        >
          <Icon icon={currentLiveIcon} size={14} />
        </span>
      ) : null}
      <span className="grid min-w-0 flex-1 grid-cols-1 self-stretch overflow-hidden">
        {previous && previousKey !== currentKey ? (
          <span
            aria-hidden="true"
            className="town-status-roll-out pointer-events-none col-start-1 row-start-1 flex min-w-0 items-center"
            key={`out:${previousKey}`}
          >
            <StatusLineText
              content={previous.content}
              minutes={previous.minutes}
              settled={previous.settled}
            />
          </span>
        ) : null}
        {current ? (
          <span
            className="town-status-roll-in col-start-1 row-start-1 flex min-w-0 items-center"
            key={`in:${currentKey}`}
          >
            <StatusLineText
              content={current.content}
              minutes={current.minutes}
              settled={current.settled}
            />
          </span>
        ) : null}
      </span>
    </span>
  );
}

function LinkedSourceMessagePanel({
  actorDisplayNames,
  currentActorId,
  documentTitles,
  documentMetadata,
  loadingDocumentIds,
  linkedSource,
  messageFilePreview,
  memberActorIds,
  mentionableActorIds,
  onClose,
  onCardDecision,
  onOpenArtifact,
  onOpenMessageFile,
  onOpenProfile,
  onOpenUrl,
  onOpenThread,
  onMentionAuthor,
  onReply,
  presentations,
  selectedContextMessageIds,
  tenantId,
  workspaceAgentIds,
}: {
  actorDisplayNames: Readonly<Record<string, string>>;
  currentActorId?: string;
  documentTitles: Readonly<Record<string, string>>;
  documentMetadata: Readonly<Record<string, DocumentCardMetadata>>;
  loadingDocumentIds: ReadonlySet<string>;
  linkedSource: LinkedSourceMessage;
  messageFilePreview: "enabled" | "disabled";
  memberActorIds: ReadonlySet<string>;
  mentionableActorIds: ReadonlySet<string>;
  onClose: () => void;
  onCardDecision: (decision: RoomCardDecision) => Promise<void> | void;
  onOpenArtifact: (document: TeamHubDocumentPreviewTarget) => void;
  onOpenMessageFile: (
    segment: TeamHubMessageFileSegment | TeamHubMessageDocumentSegment,
  ) => void;
  onOpenProfile: (actorId: string) => void;
  onOpenUrl?: (url: string) => void;
  onOpenThread?: (
    message: TeamHubMessage,
    options?: { focusComposer?: boolean },
  ) => void;
  onMentionAuthor?: (actor: TeamHubActorRef) => void;
  onForwardMessage?: (message: TeamHubMessage) => void;
  onReply?: (message: TeamHubMessage) => void;
  presentations: Record<string, TeamHubMessagePresentation>;
  selectedContextMessageIds: ReadonlySet<string>;
  tenantId: string;
  workspaceAgentIds: ReadonlySet<string>;
}) {
  const t = useT();
  return (
    <section
      aria-label={t(m.linkedSourceMessage)}
      className="bg-app-surface-soft"
    >
      <div className="room-readable px-4 py-3 md:px-0">
        <div className="mb-2 flex min-h-8 items-center justify-between gap-3">
          <p className="text-xs font-semibold text-app-muted">
            {t(m.linkedSourceMessage)}
          </p>
          <Button
            data-voice-close
            aria-label={t(m.closeLinkedSourceMessage)}
            onClick={onClose}
            size="compactIcon"
            title={t(m.closeLinkedSourceMessage)}
            tone="ghost"
          >
            <Icon icon={Cancel01Icon} size={14} />
          </Button>
        </div>
        {linkedSource.kind === "loading" ? (
          <div className="flex gap-2.5 py-3" role="status">
            <span className="sr-only">{t(m.loadingSourceMessage)}</span>
            <Skeleton className="size-9 shrink-0 rounded-full" />
            <div className="min-w-0 flex-1 pt-1">
              <div className="flex items-center gap-2">
                <Skeleton className="h-3 w-20" />
                <Skeleton className="h-2 w-10" />
              </div>
              <Skeleton className="mt-2.5 h-3 w-4/5" />
              <Skeleton className="mt-1.5 h-3 w-2/5" />
            </div>
          </div>
        ) : linkedSource.kind === "error" ? (
          <div
            className="flex min-h-12 items-center justify-between gap-3"
            role="alert"
          >
            <p className="text-sm text-app-muted">
              {t(m.sourceMessageUnavailable)}
            </p>
            <Button onClick={linkedSource.retry} size="compact">
              {t(commonMessages.retry)}
            </Button>
          </div>
        ) : (
          <MessageRow
            actorDisplayNames={actorDisplayNames}
            currentActorId={currentActorId}
            documentTitles={documentTitles}
            documentMetadata={documentMetadata}
            loadingDocumentIds={loadingDocumentIds}
            messageFilePreview={messageFilePreview}
            message={linkedSource.message}
            onOpenUrl={onOpenUrl}
            canMentionAuthor={mentionableActorIds.has(
              linkedSource.message.author.id,
            )}
            isAuthorMember={memberActorIds.has(linkedSource.message.author.id)}
            onCardDecision={onCardDecision}
            onOpenArtifact={onOpenArtifact}
            onOpenMessageFile={onOpenMessageFile}
            onOpenProfile={onOpenProfile}
            onOpenThread={onOpenThread}
            onMentionAuthor={onMentionAuthor}
            onReply={onReply}
            presentation={presentations[linkedSource.message.id]}
            selectedAsContext={selectedContextMessageIds.has(
              linkedSource.message.id,
            )}
            tenantId={tenantId}
            workspaceAgentIds={workspaceAgentIds}
          />
        )}
      </div>
    </section>
  );
}
