/* oxlint-disable react-doctor/no-giant-component -- ConversationMessageRow still owns card, attachment, Thread, and runtime presentation; splitting that ownership is a separate refactor. */
import {
  AlarmClockIcon,
  AtIcon,
  Copy01Icon,
  Message01Icon,
  MoreHorizontalIcon,
  SentIcon,
  SmilePlusIcon,
  Tick02Icon,
  Undo03Icon,
} from "@hugeicons/core-free-icons";
import { AnimatePresence, motion } from "motion/react";
import { Fragment, memo, useEffect, useMemo, useRef, useState } from "react";

import { ActionMenu, type ActionMenuItem } from "@/components/ui/action-menu";
import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { FileTypeIcon } from "@/features/library/workspace-file-icon";
import { documentFileName } from "@/features/library/document-display-name";
import { isDocumentCardSegment } from "@/features/teamhub/teamhub-message-content";
import type {
  TeamHubDocumentPreviewTarget,
  TeamHubMessagePresentation,
  TeamHubPresentedAttachment,
} from "@/features/teamhub/teamhub-runtime";
import type {
  TeamHubActorRef,
  TeamHubMessage,
  TeamHubMessageDocumentSegment,
  TeamHubMessageFileSegment,
  TeamHubMessageReactionId,
  TeamHubVoiceLiveTurnMarker,
} from "@/features/teamhub/teamhub-types";

import { agentDisplayName } from "@/features/teamhub/starter-agent-text";
import { commonMessages } from "@/i18n/common.messages";
import { formatLocale } from "@/i18n/language";
import { useT } from "@/i18n/use-translation";

import type { RoomCardDecision } from "../cards/room-message-card-contract";
import {
  knownRoomMessageCard,
  RoomMessageCard,
} from "../cards/room-message-card";
import {
  documentCardPresentation,
  type DocumentCardMetadata,
} from "../files/document-card-metadata";
import { cn } from "@/lib/cn";
import { formatDateTime, formatShortTime } from "@/lib/date-format";
import { artifactFileTypeLabel } from "../files/artifact-file-kind";
import { MessageFileAttachment } from "../files/message-file-attachment";
import { MessageMailCanvas } from "./message-mail-canvas";
import { selectArtifactRenderer } from "../files/artifact-renderer-policy";
import { chatImageSize, useDecodedImage } from "../files/local-message-images";
import { FolderFanCard } from "../files/folder-fan-card";
import {
  MessageFileItemSkeleton,
  fileItemDetail,
  MessageFileItem,
} from "../files/message-file-item";
import { ActorAvatar } from "../members/actor-avatar";
import { AgentStatusAvatar } from "../members/agent-status-avatar";
import { useRoomRenderTiming } from "../room-render-timing";
import {
  messageBodyBlocks,
  messageBodyRuns,
  type MessageTextBlock,
} from "./message-body-blocks";
import { ChatNoticeRetryButton } from "./chat-notice-bar";
import { chatMessages } from "./chat.messages";
import { MessageBubble } from "./message-bubble";
import { MessageCard } from "./message-card";
import { MessageHtmlFragment } from "./message-html-fragment";
import { MessageMeetingNotes } from "./message-meeting-notes";
import { MessageMarkdown } from "./message-markdown";
import { MessageReactionBar } from "./message-reactions/message-reaction-bar";
import { MessageReactionPicker } from "./message-reactions/message-reaction-picker";
import {
  ReactionCheerBurst,
  useReactionCheer,
  type ReactionCheer,
} from "./message-reactions/reaction-cheer";
import {
  hasOwnReaction,
  messageSupportsReactions,
} from "./message-reactions/reaction-state";
import { applySearchTermHighlight } from "./search-term-highlight";
import { settledCardNotice } from "../cards/card-notice";
import { CardNoticeRows } from "./card-notice-rows";
import type { PendingMessageFailure } from "./pending-message-failure";
import { ReplyContext } from "./reply-context";
import { RoomNoticeRow } from "./room-notice-row";
import { ThreadReplyPreview } from "./thread-reply-preview";
import { OWN_ENTRANCE_MS, ownSendStartedAt } from "./recent-own-sends";
import { voiceChatMessages } from "./voice-mode/voice-chat.messages";
import { isVoiceTurnIdempotencyKey } from "./voice-mode/voice-turn-key";

const SENDING_NOTICE_DELAY_MS = 1000;
const EMPTY_ACTOR_KINDS: Readonly<Record<string, "human" | "agent">> = {};
const EMPTY_DOCUMENT_IDS: ReadonlySet<string> = new Set();

export interface PendingRoomMessage {
  attachments: Array<{
    clientId: string;
    error?: string;
    file: File;
    filename: string;
    progress: number;
    sizeBytes: number;
    status: "failed" | "ready" | "staging";
  }>;
  body: string;
  contextMessages: TeamHubMessage[];
  clientId: string;
  // Epoch milliseconds of the first send; retries keep it.
  createdAt: number;
  // TeamHub's own words for a refusal, or the sentence an older client stored.
  error?: string;
  // Why this client could not finish the send; worded when it is shown.
  failure?: PendingMessageFailure;
  mentions: TeamHubActorRef[];
  status: "failed" | "sending" | "unknown";
  voiceLiveTurn?: TeamHubVoiceLiveTurnMarker;
}

interface MessageRowProps {
  actorDisplayNames: Readonly<Record<string, string>>;
  currentActorId?: string;
  canMentionAuthor?: boolean;
  isAuthorMember?: boolean;
  documentTitles: Readonly<Record<string, string>>;
  documentMetadata: Readonly<Record<string, DocumentCardMetadata>>;
  /** Documents whose metadata is still loading; their cards hold a placeholder. */
  loadingDocumentIds?: ReadonlySet<string>;
  message: TeamHubMessage;
  voiceSourceLinks?: React.ReactNode;
  openingGreeting?: string;
  messageFilePreview?: "enabled" | "disabled";
  onCardDecision: (decision: RoomCardDecision) => Promise<void> | void;
  onOpenArtifact: (document: TeamHubDocumentPreviewTarget) => void;
  onOpenMessageFile: (
    segment: TeamHubMessageFileSegment | TeamHubMessageDocumentSegment,
  ) => void;
  onOpenProfile: (actorId: string) => void;
  /** Opens the Direct Room with an Agent a Room notice names. */
  onOpenDirectChat?: (actorId: string) => void;
  onOpenUrl?: (url: string) => void;
  onOpenThread?: (
    message: TeamHubMessage,
    options?: { focusComposer?: boolean },
  ) => void;
  onMentionAuthor?: (actor: TeamHubActorRef) => void;
  onForwardMessage?: (message: TeamHubMessage) => void;
  onReply?: (message: TeamHubMessage) => void;
  onToggleReaction?: (
    message: TeamHubMessage,
    reactionId: TeamHubMessageReactionId,
  ) => Promise<void>;
  actorKinds?: Readonly<Record<string, "human" | "agent">>;
  presentation?: TeamHubMessagePresentation;
  tenantId: string;
  selectedAsContext?: boolean;
  /** Arrived after the Room opened, so it lifts in on its own. */
  entering?: boolean;
  showAuthor?: boolean;
  focused?: boolean;
  /** Keyword the global search matched; shown as selected text while focused. */
  focusHighlight?: string | null;
  workspaceAgentIds: ReadonlySet<string>;
}

export const MessageRow = memo(function MessageRow(props: MessageRowProps) {
  const { message } = props;

  if (message.card_context_message_id) return null;
  if (message.message_kind === "room_notice") {
    return (
      <RoomNoticeRow
        currentActorId={props.currentActorId}
        entering={props.entering}
        message={message}
        onOpenDirectChat={props.onOpenDirectChat}
        onOpenProfile={props.onOpenProfile}
      />
    );
  }

  // A settled card reads as system lines: the card eases shut, then its line
  // fades in. A card that was settled when it loaded just shows the line.
  const card = knownRoomMessageCard(message.card);
  const notice = card ? settledCardNotice(card, props.currentActorId) : null;
  if (card) {
    return (
      <AnimatePresence initial={false} mode="wait">
        {notice ? (
          <motion.div
            animate={{ opacity: 1 }}
            initial={{ opacity: 0 }}
            key="notice"
            transition={{ duration: 0.18, ease: "easeOut" }}
          >
            <CardNotice notice={notice} props={props} />
          </motion.div>
        ) : (
          <motion.div
            exit={{ height: 0, opacity: 0, overflow: "hidden" }}
            key="card"
            transition={{ duration: 0.2, ease: [0.4, 0, 0.2, 1] }}
          >
            <ConversationMessageRow {...props} />
          </motion.div>
        )}
      </AnimatePresence>
    );
  }

  return <ConversationMessageRow {...props} />;
});

/** A settled card's system line. */
function CardNotice({
  notice,
  props,
}: {
  notice: NonNullable<ReturnType<typeof settledCardNotice>>;
  props: MessageRowProps;
}) {
  return <CardNoticeRows notice={notice} tenantId={props.tenantId} />;
}

const EMPTY_MESSAGE_MENTIONS: TeamHubActorRef[] = [];
const EMPTY_ATTACHMENTS: TeamHubPresentedAttachment[] = [];

function ConversationMessageRow({
  actorDisplayNames,
  currentActorId,
  canMentionAuthor = false,
  isAuthorMember = false,
  entering = false,
  showAuthor = true,
  documentTitles,
  documentMetadata,
  loadingDocumentIds = EMPTY_DOCUMENT_IDS,
  message,
  openingGreeting,
  voiceSourceLinks,
  messageFilePreview = "enabled",
  onCardDecision,
  onOpenArtifact,
  onOpenMessageFile,
  onOpenProfile,
  onOpenUrl,
  onOpenThread,
  onMentionAuthor,
  onForwardMessage,
  onReply,
  onToggleReaction,
  actorKinds = EMPTY_ACTOR_KINDS,
  presentation,
  tenantId,
  selectedAsContext = false,
  focused = false,
  focusHighlight,
  workspaceAgentIds,
}: MessageRowProps) {
  const t = useT();
  const rowRef = useRef<HTMLElement>(null);
  useEffect(() => {
    if (!focused || !focusHighlight) return;
    const body = rowRef.current?.querySelector(".message-row-body");
    if (!body) return;
    return applySearchTermHighlight(body, focusHighlight);
  }, [focused, focusHighlight, message.raw_message, message.segments]);
  const isAgent = message.author.kind === "agent";
  const isOwn = message.author.id === currentActorId;
  // The entrance this browser's own send already began, measured once.
  const [ownEntranceElapsed] = useState(() => {
    const sentAt = isOwn ? ownSendStartedAt(message.id) : undefined;
    const elapsed = sentAt === undefined ? Infinity : Date.now() - sentAt;
    return elapsed < OWN_ENTRANCE_MS ? elapsed : undefined;
  });
  const storedAuthorName =
    actorDisplayNames[message.author.id] ?? message.author.display_name;
  const authorName = isAgent
    ? agentDisplayName(storedAuthorName, t)
    : storedAuthorName;
  const card = knownRoomMessageCard(message.card);
  // Only a card sent as the Personal Profile delivery (card_kind) links to
  // Wiki Profile; the body's wording never decides it.
  const profileDelivery =
    isAgent && currentActorId && message.card_kind === "profile"
      ? {
          actorId: currentActorId,
          wikiPath: `/t/${encodeURIComponent(tenantId)}/library/wiki`,
          tenantId,
          roomId: message.room_id,
          authorId: message.author.id,
        }
      : undefined;
  const hasCardPayload = message.card !== undefined;
  const [reactionError, setReactionError] = useState(false);
  const { cheer, cheerOnAdd } = useReactionCheer();
  const toggleReaction =
    onToggleReaction && currentActorId && messageSupportsReactions(message)
      ? (reactionId: TeamHubMessageReactionId) => {
          setReactionError(false);
          if (isAgent && !hasOwnReaction(message, reactionId, currentActorId)) {
            cheerOnAdd(reactionId);
          }
          void onToggleReaction(message, reactionId).catch(() =>
            setReactionError(true),
          );
        }
      : undefined;
  const bodyBlocks = useMemo(
    () =>
      openingGreeting === undefined
        ? messageBodyBlocks(message.segments)
        : [{ kind: "text" as const, body: openingGreeting }],
    [message.segments, openingGreeting],
  );
  const firstProfileBlock = profileDelivery && bodyBlocks[0];
  const profileParts =
    firstProfileBlock &&
    firstProfileBlock.kind === "text" &&
    !firstProfileBlock.segments
      ? /^([^\n]{1,120})\n\s*\n([\s\S]+)$/.exec(firstProfileBlock.body)
      : null;
  useRoomRenderTiming(
    "message",
    isAgent && !card && bodyBlocks.some((block) => block.kind === "text")
      ? { roomId: message.room_id, messageId: message.id, result: "rendered" }
      : null,
    JSON.stringify(
      bodyBlocks.flatMap((block) =>
        block.kind === "text" ? [block.body] : [],
      ),
    ),
  );
  const hasHtmlFragment = bodyBlocks.some(
    (block) => block.kind === "html_fragment" || block.kind === "meeting_notes",
  );
  // Cards and inline HTML take the full lane on narrow screens.
  const wideCard = Boolean(card || message.card_title || hasHtmlFragment);
  const reactionBar = messageSupportsReactions(message) ? (
    <MessageReactionBar
      actorDisplayNames={actorDisplayNames}
      actorKinds={actorKinds}
      currentActorId={currentActorId}
      error={reactionError}
      message={message}
      onToggle={toggleReaction}
    />
  ) : null;
  const reactionsUnderBubble = Boolean(
    reactionBar && message.reactions?.length,
  );
  const isVoiceInterrupted = Boolean(
    message.voice_live?.role === "reply" && message.voice_live.interrupted,
  );
  const messageActions = (
    <ConversationMessageActions
      currentActorId={currentActorId}
      hasCardPayload={hasCardPayload}
      message={message}
      onToggleReaction={toggleReaction}
      onOpenThread={onOpenThread}
      onForwardMessage={onForwardMessage}
      onReply={onReply}
    />
  );
  const sentAtMs = message.created_at ? Date.parse(message.created_at) : NaN;
  const sentAtLocale = formatLocale();
  const sentAt = Number.isFinite(sentAtMs) ? (
    <time
      className="message-row-sent-at"
      dateTime={message.created_at}
      title={formatDateTime(sentAtMs, undefined, sentAtLocale)}
    >
      {formatShortTime(sentAtMs, sentAtLocale)}
    </time>
  ) : null;
  const messageSideMeta = (
    <div className="message-row-meta">
      {messageActions}
      {sentAt}
    </div>
  );
  const presentationAttachments = Array.isArray(presentation?.attachments)
    ? presentation.attachments
    : EMPTY_ATTACHMENTS;
  const attachmentByDocument = new Map(
    presentationAttachments.map((attachment) => [
      attachment.document.id,
      attachment,
    ]),
  );
  const presentationMentions = Array.isArray(presentation?.mentions)
    ? presentation.mentions
    : EMPTY_MESSAGE_MENTIONS;
  const documentSegments = useMemo(
    () =>
      message.segments.filter(
        (segment): segment is TeamHubMessageDocumentSegment =>
          segment.type === "document" && !isDocumentCardSegment(segment),
      ),
    [message.segments],
  );
  // A typed card shows its own content, and a delivery card only its title,
  // so neither shows the Message text; their files still show once each.
  const bodyRuns = messageBodyRuns(
    card || message.card_title
      ? bodyBlocks.filter((block) => block.kind !== "text")
      : bodyBlocks,
    presentationAttachments,
  );
  const firstBubbleIndex = bodyRuns.findIndex((run) => run.kind === "bubble");
  // Text sits in a bubble, a Human's and an Agent's alike; its actions center
  // on that bubble alone.
  const bubbled = firstBubbleIndex >= 0;
  // As before: Reactions straddle the text bubble, and anything shown
  // outside it follows below.
  const reactionsOnBubble = bubbled;

  // Keyed by position: an edited or streamed body updates in place instead
  // of remounting its Markdown, and equal bodies never collide.
  const renderText = (block: MessageTextBlock, index: number) => (
    <div
      className={cn(
        "message-row-body text-app-ink",
        // A new Agent reply's words sweep in once its bubble has popped; a
        // card and a person's own words only pop.
        entering && isAgent && !card && "message-text-sweep",
      )}
      key={`text:${index}`}
    >
      <MessageMarkdown
        authorKind={message.author.kind}
        body={block.body}
        segments={block.segments}
        documentReferences={documentSegments}
        documentTitles={documentTitles}
        mentions={presentationMentions}
        onOpenActor={onOpenProfile}
        onOpenUrl={onOpenUrl}
        onOpenDocument={(document) =>
          onOpenMessageFile({
            ...document,
            content:
              documentTitles[document.document_id] ?? document.content.slice(1),
          })
        }
      />
    </div>
  );
  // What a Document-backed file shows: its current Document metadata when
  // known, otherwise the name it was attached under.
  const documentFile = (documentId: string, attachedName: string) => {
    const metadata = documentMetadata[documentId];
    const attachment = attachmentByDocument.get(documentId);
    return {
      ...(metadata
        ? documentCardPresentation(metadata, t)
        : { filename: attachedName }),
      disabled: attachment ? !attachment.available : false,
      documentId,
      // A live Document saves as its exported file; a stored file keeps the
      // name it was uploaded under.
      downloadFilename: !metadata
        ? attachedName
        : metadata.format === "blocknote"
          ? documentFileName(metadata)
          : (metadata.version?.filename ?? attachedName),
      previewEnabled: messageFilePreview === "enabled",
      sizeBytes: attachment?.sizeBytes ?? metadata?.version?.size_bytes,
    };
  };
  const renderBlock = (
    block: Exclude<(typeof bodyBlocks)[number], MessageTextBlock>,
  ) => {
    if (block.kind === "artifact_tree") {
      return (
        <FolderFanCard
          key={block.segment.publication_group_id}
          onOpenArtifact={onOpenArtifact}
          roomId={message.room_id}
          segment={block.segment}
        />
      );
    }
    if (block.kind === "html_fragment") {
      return (
        <MessageHtmlFragment
          html={block.segment.html}
          key={`html-fragment:${block.segment.content}:${block.segment.html.length}:${block.segment.html.slice(0, 32)}`}
          title={block.segment.content}
        />
      );
    }
    if (block.kind === "meeting_notes") {
      return (
        <MessageMeetingNotes
          key={`meeting-notes:${block.segment.capture_id}`}
          segment={block.segment}
          tenantId={tenantId}
        />
      );
    }
    if (block.kind === "document_card") {
      const metadata = documentMetadata[block.segment.document_id];
      // An attached file already knows its type and version, so it shows as
      // what it is before the Document metadata arrives.
      const attachment = attachmentByDocument.get(block.segment.document_id);
      // Until its metadata arrives the card cannot tell a Markdown file from
      // an Online Document, so it shows no guessed type to change later.
      const file =
        !metadata && loadingDocumentIds.has(block.segment.document_id) ? (
          <MessageFileItemSkeleton
            key={block.segment.document_id}
            name={block.segment.content}
          />
        ) : (
          <MessageFileAttachment
            {...documentFile(block.segment.document_id, block.segment.content)}
            // A live Document opens in its editor rather than previewing.
            actionLabel={metadata?.format === "blocknote" ? "Open" : undefined}
            key={block.segment.document_id}
            mediaType={metadata?.version?.media_type ?? attachment?.mediaType}
            onOpen={() => onOpenMessageFile(block.segment)}
            sourceFilename={
              metadata?.version?.filename ??
              attachment?.filename ??
              `document.${metadata?.representation_format}`
            }
            versionId={
              metadata?.current_version?.id ??
              attachment?.document.current_version?.id
            }
          />
        );
      // A gmail canvas shows as the email itself; other canvases as files.
      return block.segment.presentation === "canvas" ? (
        <MessageMailCanvas
          documentId={block.segment.document_id}
          fallback={file}
          key={block.segment.document_id}
          onOpen={() => onOpenMessageFile(block.segment)}
          tenantId={tenantId}
        />
      ) : (
        file
      );
    }
    const attachedName = block.segment.filename ?? block.segment.content;
    return (
      <MessageFileAttachment
        {...documentFile(block.segment.document_id, attachedName)}
        key={block.segment.document_version_id}
        mediaType={
          block.segment.media_type ??
          attachmentByDocument.get(block.segment.document_id)?.mediaType
        }
        onOpen={() => onOpenMessageFile(block.segment)}
        sourceFilename={attachedName}
        versionId={block.segment.document_version_id}
      />
    );
  };
  const renderAttachment = (attachment: TeamHubPresentedAttachment) => (
    <MessageFileAttachment
      {...documentFile(attachment.document.id, attachment.filename)}
      key={attachment.id}
      mediaType={attachment.mediaType}
      onOpen={() => onOpenArtifact(attachment.document)}
      sourceFilename={attachment.filename}
      versionId={
        documentMetadata[attachment.document.id]?.current_version?.id ??
        attachment.document.current_version?.id
      }
    />
  );
  const renderOutsideRun = (
    run: Exclude<(typeof bodyRuns)[number], { kind: "bubble" }>,
  ) =>
    run.kind === "block"
      ? renderBlock(run.block)
      : renderAttachment(run.attachment);
  const isFileRun = (run: (typeof bodyRuns)[number]) =>
    run.kind === "attachment" ||
    (run.kind === "block" &&
      (run.block.kind === "file" || run.block.kind === "document_card"));
  // A delivery card lists every file and folder; a Profile delivery keeps
  // its folders and fragments with its text, so it lists only files.
  const cardFileRuns = bodyRuns.filter(
    (run): run is Exclude<(typeof bodyRuns)[number], { kind: "bubble" }> =>
      run.kind !== "bubble" && (!profileDelivery || isFileRun(run)),
  );
  // A Profile delivery's text, folders, and fragments read inside its card.
  const profileBlocks = bodyBlocks.filter(
    (block) => block.kind !== "document_card" && block.kind !== "file",
  );
  const renderProfileBlock = (
    block: (typeof bodyBlocks)[number],
    index: number,
  ) => (block.kind === "text" ? renderText(block, index) : renderBlock(block));

  return (
    <article
      ref={rowRef}
      className={`room-message-card message-row group ${card ? "has-typed-card" : ""} ${wideCard ? "has-wide-card" : ""} ${focused ? "message-row-focused" : ""}`}
      data-entering={
        (entering && !isOwn) || ownEntranceElapsed !== undefined || undefined
      }
      style={
        ownEntranceElapsed === undefined
          ? undefined
          : { animationDelay: `-${ownEntranceElapsed}ms` }
      }
      data-author-kind={message.author.kind}
      data-current-actor={isOwn}
      data-group-start={showAuthor}
      data-has-reply={onReply ? "true" : undefined}
      data-focused-message={focused || undefined}
      data-message-author={authorName}
      data-message-id={message.id}
      data-message-kind={message.message_kind}
      data-selected-context={selectedAsContext}
    >
      <div className="room-message-avatar">
        {showAuthor ? (
          <MessageAuthorAvatar
            cheer={cheer}
            message={message}
            name={authorName}
            onOpenProfile={onOpenProfile}
          />
        ) : null}
      </div>
      <div className="room-message-content min-w-0 flex-1">
        {!isOwn && (showAuthor || isVoiceInterrupted) ? (
          <div className="room-message-header flex min-w-0 items-center gap-2">
            <div className="flex min-w-0 flex-1 flex-wrap items-center gap-x-2">
              {showAuthor ? (
                <button
                  className="room-message-author actor-profile-inline-trigger inline-flex max-w-full items-center truncate rounded text-sm leading-5 text-app-ink focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-app-focus"
                  onClick={() => onMentionAuthor?.(message.author)}
                  disabled={!onMentionAuthor || !canMentionAuthor}
                  title={
                    !onMentionAuthor
                      ? undefined
                      : canMentionAuthor
                        ? t(chatMessages.mentionAuthor, { name: authorName })
                        : isAuthorMember
                          ? t(chatMessages.authorUnavailable, {
                              name: authorName,
                            })
                          : t(chatMessages.authorNotInRoom, {
                              name: authorName,
                            })
                  }
                  type="button"
                >
                  {onMentionAuthor && canMentionAuthor ? (
                    <Icon
                      icon={AtIcon}
                      className="room-message-mention-icon shrink-0"
                      size={14}
                    />
                  ) : null}
                  <span className="truncate">{authorName}</span>
                </button>
              ) : null}
              {isVoiceInterrupted ? (
                <span
                  className="text-xs text-app-muted"
                  data-testid="message-voice-interrupted"
                >
                  {t(voiceChatMessages.liveReplyInterrupted)}
                </span>
              ) : null}
            </div>
          </div>
        ) : null}
        {isAgent && message.routine_name ? (
          <div
            aria-label={t(chatMessages.scheduledTask, {
              name: message.routine_name,
            })}
            className="mt-2 flex min-w-0 items-center gap-1 text-xs font-normal leading-[18px] text-app-muted"
            data-testid="message-routine-label"
          >
            <Icon icon={AlarmClockIcon} className="shrink-0" size={14} />
            <span aria-hidden="true">:</span>
            <span className="truncate">{message.routine_name}</span>
          </div>
        ) : null}
        {message.context_messages?.length ? (
          <ReplyContext
            label={t(chatMessages.replyContext)}
            messages={message.context_messages.map((contextMessage) => ({
              author: contextMessage.author,
              key: contextMessage.message_id,
              rawMessage: contextMessage.raw_message,
            }))}
            own={isOwn}
          />
        ) : null}
        <div className="room-message-body-line flex min-w-0 items-end">
          <div className={cn("room-message-body-main min-w-0")}>
            {message.card_title ? (
              <MessageCard
                files={
                  cardFileRuns.length
                    ? cardFileRuns.map(renderOutsideRun)
                    : undefined
                }
                profile={
                  profileDelivery && {
                    ...profileDelivery,
                    subtitle: profileParts?.[1],
                  }
                }
                profileChildren={
                  profileParts
                    ? profileBlocks.map((block, index) =>
                        index === 0 && block.kind === "text"
                          ? renderText(
                              { ...block, body: profileParts[2]! },
                              index,
                            )
                          : renderProfileBlock(block, index),
                      )
                    : undefined
                }
                title={message.card_title}
              >
                {profileDelivery ? profileBlocks.map(renderProfileBlock) : null}
              </MessageCard>
            ) : (
              bodyRuns.map((run, index) => {
                const spaced = index > 0 && "mt-1.5";
                if (run.kind !== "bubble") {
                  return (
                    <div
                      className={cn(
                        "flex min-w-0",
                        spaced,
                        // Own files line up with the bubble and avatar.
                        isOwn && "justify-end",
                      )}
                      key={`run:${index}`}
                    >
                      {renderOutsideRun(run)}
                    </div>
                  );
                }
                if (!bubbled) {
                  return (
                    <div className={cn("min-w-0", spaced)} key={`run:${index}`}>
                      {run.blocks.map(renderText)}
                    </div>
                  );
                }
                const first = index === firstBubbleIndex;
                const mentionKey =
                  presentationMentions.length > 0
                    ? presentationMentions
                        .map(
                          (mention) =>
                            `${mention.id}:${mention.kind}:${mention.display_name}`,
                        )
                        .join("\u0001")
                    : "";
                const bubbleContentKey = `${run.blocks
                  .map((block) => block.body)
                  .join("\n")}\u0000${
                  documentSegments.length > 0
                    ? documentSegments
                        .map(
                          (segment) =>
                            documentTitles[segment.document_id] ?? "",
                        )
                        .join("\u0001")
                    : ""
                }\u0000${mentionKey}`;
                return (
                  <Fragment key={`run:${index}`}>
                    <MessageBubble
                      className={cn("room-message-bubble min-w-0", spaced)}
                      contentKey={bubbleContentKey}
                      data-has-reactions={
                        first && reactionsUnderBubble ? "true" : undefined
                      }
                    >
                      {run.blocks.map(renderText)}
                      {index === firstBubbleIndex ? messageSideMeta : null}
                    </MessageBubble>
                    {first ? reactionBar : null}
                  </Fragment>
                );
              })
            )}

            {voiceSourceLinks}
            {card ? (
              <RoomMessageCard
                actorDisplayNames={actorDisplayNames}
                card={card}
                currentActorId={currentActorId}
                messageId={message.id}
                onDecision={onCardDecision}
                roomId={message.room_id}
                roomMemberDecisionAllowed={
                  message.author.kind === "agent" &&
                  workspaceAgentIds.has(message.author.id)
                }
                tenantId={tenantId}
              />
            ) : null}
          </div>
          {bubbled ? null : messageSideMeta}
        </div>
        {onOpenThread && message.thread && message.thread.reply_count > 0 ? (
          <ThreadReplyPreview
            message={message}
            onOpen={() => onOpenThread(message)}
          />
        ) : null}

        {reactionsOnBubble ? null : reactionBar}
      </div>
    </article>
  );
}

function MessageAuthorAvatar({
  cheer,
  message,
  name,
  onOpenProfile,
}: {
  cheer: ReactionCheer;
  message: TeamHubMessage;
  name: string;
  onOpenProfile: (actorId: string) => void;
}) {
  return (
    <div className="relative size-(--chat-avatar-size) shrink-0">
      {message.author.kind === "agent" ? (
        <>
          <AgentStatusAvatar
            actorId={message.author.id}
            cheer={cheer.count}
            message={message}
            name={name}
            onOpenProfile={onOpenProfile}
          />
          <ReactionCheerBurst cheer={cheer} />
        </>
      ) : (
        <ActorAvatar
          actorId={message.author.id}
          kind="human"
          name={name}
          size="sm"
        />
      )}
    </div>
  );
}

function ConversationMessageActions({
  currentActorId,
  hasCardPayload,
  message,
  onOpenThread,
  onForwardMessage,
  onReply,
  onToggleReaction,
}: Pick<
  MessageRowProps,
  "message" | "currentActorId" | "onOpenThread" | "onForwardMessage" | "onReply"
> & {
  hasCardPayload: boolean;
  onToggleReaction?: (reactionId: TeamHubMessageReactionId) => void;
}) {
  const t = useT();
  const [copied, setCopied] = useState(false);
  const [reactionPickerOpen, setReactionPickerOpen] = useState(false);
  const actionsRef = useRef<HTMLDivElement>(null);
  const overflowItems: ActionMenuItem[] = [];

  if (onForwardMessage) {
    overflowItems.push({
      icon: <Icon icon={SentIcon} size={14} />,
      label: t(chatMessages.forwardMessage),
      onSelect: () => onForwardMessage(message),
    });
  }
  if (onOpenThread && !hasCardPayload) {
    overflowItems.push({
      icon: <Icon icon={Message01Icon} size={14} />,
      label: t(chatMessages.replyToThread),
      onSelect: () => {
        // The sidebar must restore focus to the persistent trigger, not the removed menu item.
        actionsRef.current
          ?.querySelector<HTMLButtonElement>('button[aria-haspopup="menu"]')
          ?.focus({ preventScroll: true });
        onOpenThread(message, { focusComposer: true });
      },
    });
  }

  return (
    <div
      ref={actionsRef}
      className="message-row-actions message-row-actions-beside z-10 flex shrink-0 items-center gap-0.5"
      data-reaction-picker-open={reactionPickerOpen || undefined}
    >
      {onToggleReaction ? (
        <MessageActionButton
          aria-label={t(chatMessages.addReaction)}
          aria-pressed={reactionPickerOpen}
          onClick={() => setReactionPickerOpen((open) => !open)}
          tooltip={t(chatMessages.addReaction)}
        >
          <Icon icon={SmilePlusIcon} size={16} />
        </MessageActionButton>
      ) : null}
      {onToggleReaction && reactionPickerOpen && actionsRef.current ? (
        <MessageReactionPicker
          anchor={actionsRef.current}
          isSelected={(reactionId) =>
            hasOwnReaction(message, reactionId, currentActorId)
          }
          onClose={() => setReactionPickerOpen(false)}
          reacted={
            new Set(
              (message.reactions ?? []).map((reaction) => reaction.reaction_id),
            )
          }
          onSelect={onToggleReaction}
        />
      ) : null}
      {onReply ? (
        <MessageActionButton
          aria-label={t(chatMessages.replyToMessage)}
          onClick={() => onReply(message)}
          tooltip={t(chatMessages.replyToMessage)}
        >
          <Icon icon={Undo03Icon} size={16} />
        </MessageActionButton>
      ) : null}
      <MessageActionButton
        aria-label={t(chatMessages.copyMessage)}
        onClick={() => {
          void import("@/lib/clipboard")
            .then(({ writeClipboardText }) =>
              writeClipboardText(message.raw_message),
            )
            .then(() => {
              setCopied(true);
              window.setTimeout(() => setCopied(false), 1200);
            })
            .catch(() => setCopied(false));
        }}
        tooltip={
          copied ? t(commonMessages.copied) : t(chatMessages.copyMessage)
        }
      >
        {copied ? (
          <Icon icon={Tick02Icon} size={16} />
        ) : (
          <Icon icon={Copy01Icon} size={16} />
        )}
      </MessageActionButton>
      {overflowItems.length ? (
        <ActionMenu
          buttonClassName="message-inline-action-button flex items-center justify-center rounded-lg p-0.5 text-muted-foreground hover:text-accent-foreground focus-visible:outline-2 focus-visible:outline-app-focus"
          iconClassName="flex size-3.5 shrink-0 items-center justify-center"
          itemClassName="flex min-h-8 w-full items-center gap-2 rounded-sm px-2 py-1.5 text-left font-(family-name:--app-room-font) text-sm text-foreground outline-none hover:bg-accent hover:text-accent-foreground focus-visible:bg-accent focus-visible:text-accent-foreground disabled:pointer-events-none disabled:opacity-50"
          items={overflowItems}
          label={t(chatMessages.moreMessageActions)}
          menuClassName="fixed z-[100] w-48 rounded-md bg-popover p-1 font-(family-name:--app-room-font) text-sm shadow-md"
          trigger={<Icon icon={MoreHorizontalIcon} size={16} />}
        />
      ) : null}
    </div>
  );
}

function MessageActionButton({
  "aria-label": ariaLabel,
  "aria-pressed": ariaPressed,
  children,
  onClick,
  tooltip,
}: {
  "aria-label": string;
  "aria-pressed"?: boolean;
  children: React.ReactNode;
  onClick: () => void;
  tooltip: string;
}) {
  return (
    <span className="message-action-tooltip-trigger relative inline-flex items-center leading-none">
      <Button
        aria-label={ariaLabel}
        aria-pressed={ariaPressed}
        className="message-inline-action-button !border-0 rounded-lg p-0.5 text-muted-foreground shadow-none hover:text-accent-foreground [&_svg]:!size-4 [&_svg]:shrink-0"
        onClick={onClick}
        size="compactIcon"
        tone="ghost"
      >
        {children}
      </Button>
      <span className="message-action-tooltip" role="tooltip">
        {tooltip}
      </span>
    </span>
  );
}

export function PendingMessageRow({
  actorId,
  actorName,
  hasReply = false,
  startsGroup,
  message,
  onCancel,
  onOpenProfile,
  onOpenUrl,
  onRetry,
}: {
  actorId?: string;
  actorName: string;
  /** Reserves the same action-button lane width as committed MessageRow. */
  hasReply?: boolean;
  startsGroup: boolean;
  message: PendingRoomMessage;
  onCancel: (clientId: string) => Promise<void> | void;
  onOpenProfile: (actorId: string) => void;
  onOpenUrl?: (url: string) => void;
  onRetry: (clientId: string) => void;
}) {
  const t = useT();
  // A send that commits quickly never shows a status line, so the committed
  // row replaces it at the same height.
  const [slow, setSlow] = useState(false);
  useEffect(() => {
    if (message.status !== "sending") return;
    const timer = setTimeout(() => setSlow(true), SENDING_NOTICE_DELAY_MS);
    return () => clearTimeout(timer);
  }, [message.status]);
  return (
    <article
      className="room-message-card"
      data-author-kind="human"
      data-current-actor="true"
      data-entering={
        message.voiceLiveTurn || isVoiceTurnIdempotencyKey(message.clientId)
          ? undefined
          : "true"
      }
      data-group-start={startsGroup}
      data-has-reply={hasReply ? "true" : undefined}
    >
      <div className="room-message-avatar">
        {startsGroup ? (
          <ActorAvatar
            actorId={actorId}
            kind="human"
            name={actorName}
            size="sm"
          />
        ) : null}
      </div>
      <div className="room-message-content min-w-0 flex-1">
        {message.contextMessages.length ? (
          <ReplyContext
            label={t(chatMessages.pendingReplyContext)}
            messages={message.contextMessages.map((contextMessage) => ({
              author: contextMessage.author,
              key: contextMessage.id,
              rawMessage: contextMessage.raw_message,
            }))}
            own
          />
        ) : null}
        {message.body ? (
          <div className="room-message-body-line flex min-w-0 items-end">
            <div className="room-message-body-main min-w-0">
              <MessageBubble
                className="room-message-bubble ml-auto w-fit min-w-0 text-app-ink"
                contentKey={message.body}
              >
                <div className="message-row-body text-app-ink">
                  <MessageMarkdown
                    authorKind="human"
                    body={message.body}
                    mentions={message.mentions}
                    onOpenActor={onOpenProfile}
                    onOpenUrl={onOpenUrl}
                  />
                </div>
              </MessageBubble>
            </div>
          </div>
        ) : null}
        {message.attachments.map((attachment, index) => (
          // Spaced like the committed row, whose first block has no margin.
          <div
            className={cn(
              "flex justify-end",
              (index > 0 || message.body) && "mt-1.5",
            )}
            key={attachment.clientId}
          >
            {selectArtifactRenderer({
              filename: attachment.file.name,
              mediaType: attachment.file.type,
              sizeBytes: attachment.file.size,
            }).kind === "image" ? (
              <PendingImage file={attachment.file} />
            ) : (
              <MessageFileItem
                detail={fileItemDetail(
                  artifactFileTypeLabel(attachment.filename, undefined, t),
                  attachment.sizeBytes,
                )}
                name={attachment.filename}
                visual={<FileTypeIcon filename={attachment.filename} />}
              />
            )}
          </div>
        ))}
        {message.status === "sending" && slow ? (
          <div className="mt-1 flex items-center justify-end gap-1.5 leading-[18px]">
            <span className="text-xs text-app-muted">
              {t(chatMessages.sending)}
            </span>
          </div>
        ) : null}
        {message.status === "failed" || message.status === "unknown" ? (
          <div
            className="mt-1 flex items-center justify-end gap-1 text-xs"
            role="alert"
            title={message.error}
          >
            <span
              aria-hidden="true"
              className="size-1.5 shrink-0 rounded-full bg-app-danger"
            />
            <span className="text-app-muted">{t(chatMessages.notSent)}</span>
            <ChatNoticeRetryButton onClick={() => onRetry(message.clientId)} />
            <Button
              aria-label={t(commonMessages.cancel)}
              className="size-7 shrink-0 text-app-subtle hover:text-app-ink"
              onClick={() => void onCancel(message.clientId)}
              size="compactIcon"
              title={t(commonMessages.cancel)}
              tone="ghost"
              type="button"
            >
              <Icon icon={Undo03Icon} size={14} />
            </Button>
          </div>
        ) : null}
      </div>
    </article>
  );
}

/** A sending image shows from the local file at the size it will have once sent. */
function PendingImage({ file }: { file: File }) {
  const image = useDecodedImage(file);
  if (!image) return null;
  return (
    <img
      alt={file.name}
      {...chatImageSize(image)}
      className="block h-auto max-h-[360px] w-fit max-w-[min(28rem,100%)] rounded-xl object-contain"
      decoding="async"
      src={image.url}
    />
  );
}
