import { type ComponentProps } from "react";

import { isRunWorking } from "@/features/teamhub/run-status";
import { useT } from "@/i18n/use-translation";

import { chatMessages } from "./chat.messages";
import { composerMessages } from "./composer.messages";

import { JumpToLatestButton } from "./jump-to-latest-button";
import { MessageTimeline } from "./message-timeline";
import type { RoomChatData } from "./use-room-chat-data";
import type { RoomChatConversationState } from "./use-room-chat-conversation-state";
import type { RoomChatTimelineActions } from "./use-room-chat-timeline-actions";

interface RoomChatTimelineSectionProps {
  actions: RoomChatTimelineActions;
  data: RoomChatData;
  state: RoomChatConversationState;
}

/** The scrolling Room timeline, including a linked Message outside it. */
export function RoomChatTimelineSection({
  actions,
  data,
  state,
}: RoomChatTimelineSectionProps) {
  const t = useT();
  const {
    actorItems,
    linkedInTimeline,
    linkedMessage,
    linkedMessageId,
    members,
    messages,
    navigation,
    room,
    setForwardMessage,
    tenantId,
  } = data;
  const {
    agentStreaming,
    conversation,
    currentActorId,
    delivery,
    dock,
    documentMetadata,
    documentTitles,
    interactions,
    loadingDocumentIds,
    linkedPresentedMessage,
    mentionOptions,
    onboarding,
    presentedMessages,
    settledLiveReplyMessageIds,
    timeline,
    voiceLiveDraft,
    voiceLiveReplies,
  } = state;
  const isChannelRoom = Boolean(room.channel);
  const terminalNotice =
    room.participation === "left"
      ? t(chatMessages.leftRoom)
      : actions.directPeerState.deleted
        ? t(composerMessages.agentDeleted)
        : undefined;
  return (
    <RoomTimelineViewport
      agentRuntimeUpdatedAtByActorId={dock.agentRuntimeUpdatedAtByActorId}
      agentWorking={conversation.streamingRunStatuses.some(isRunWorking)}
      awayFromLatest={timeline.awayFromLatest}
      onJumpToLatest={timeline.scrollToLatest}
      actorDisplayNames={actions.actorDisplayNames}
      bottomClearance={state.timelineBottomClearance}
      canLoadOlder={messages.hasNextPage}
      currentActorId={currentActorId}
      directPeerId={room.kind === "direct" ? room.direct_peer?.id : undefined}
      documentTitles={documentTitles}
      documentMetadata={documentMetadata}
      loadingDocumentIds={loadingDocumentIds}
      initialScrollReady={timeline.initialScrollReady}
      loadingOlder={messages.isFetchingNextPage}
      linkedSource={
        linkedMessageId && !linkedInTimeline
          ? linkedMessage.isError
            ? {
                kind: "error",
                retry: () => void linkedMessage.refetch(),
              }
            : linkedMessage.data
              ? {
                  kind: "ready",
                  message: linkedPresentedMessage!,
                }
              : { kind: "loading" }
          : undefined
      }
      messages={presentedMessages}
      messagesArriving={onboarding.messagesHeld}
      settledLiveReplyMessageIds={settledLiveReplyMessageIds}
      voiceLiveDraft={voiceLiveDraft ?? undefined}
      voiceLiveReplies={voiceLiveReplies}
      redeliverRoomRun={dock.redeliverRoomRun}
      runStatuses={conversation.streamingRunStatuses}
      runtimePresentationEventsByRunStatusId={
        agentStreaming.runtimePresentationEventsByRunStatusId
      }
      scopeKey={dock.scopeKey}
      terminalNotice={terminalNotice}
      waitingDecisionSince={dock.waitingDecisionSince}
      mentionableActorIds={
        isChannelRoom
          ? undefined
          : new Set(mentionOptions.map((actor) => actor.id))
      }
      memberActorIds={new Set(members.items.map((member) => member.actor.id))}
      onCancel={delivery.cancelMessage}
      onCardDecision={actions.timelineActions.onCardDecision}
      onCloseLinkedSource={navigation.closeLinkedMessage}
      onToggleReaction={isChannelRoom ? undefined : conversation.toggleReaction}
      actorKinds={actions.actorKinds}
      onForwardMessage={setForwardMessage}
      onMentionAuthor={isChannelRoom ? undefined : interactions.mentionAuthor}
      onOpenMessageFile={navigation.openMessageFile}
      onOpenArtifact={navigation.previewArtifact}
      onOpenProfile={actions.openActorProfile}
      onOpenAgentActivity={(actorId, runStatusId, runId) => {
        const actor = actorItems.find((candidate) => candidate.id === actorId);
        if (actor) {
          if (runStatusId)
            navigation.openLiveActivity(actor, runStatusId, runId);
          else navigation.openAgentActivity(actor);
        }
      }}
      onOpenMessageActivity={(actorId, messageId) => {
        const actor = actorItems.find((candidate) => candidate.id === actorId);
        if (actor) {
          navigation.openMessageActivity(actor, messageId);
        }
      }}
      onOpenVoiceActivity={(actorId, voiceSessionId, voiceTurnId) => {
        const actor = actorItems.find((candidate) => candidate.id === actorId);
        if (actor) {
          navigation.openVoiceActivity(actor, voiceSessionId, voiceTurnId);
        }
      }}
      onOpenLinkedMessage={(messageId) => {
        navigation.openLinkedMessage(messageId);
      }}
      onOpenLinkedTask={(taskId) => {
        const task = state.backgroundTasks.find((item) => item.id === taskId);
        navigation.openTaskActivity(taskId, task?.title);
      }}
      onOpenDirectChat={actions.openDirectChat}
      onOpenUrl={actions.timelineActions.onOpenUrl}
      onOpenThread={isChannelRoom ? undefined : navigation.openThread}
      onReply={isChannelRoom ? undefined : interactions.replyToMessage}
      onRetry={delivery.retryMessage}
      pendingMessages={conversation.pendingMessages}
      presentations={actions.resolvedPresentations}
      selectedContextMessageIds={
        new Set(
          interactions.selectedContextMessages.map((message) => message.id),
        )
      }
      tenantId={tenantId}
      workspaceAgentIds={actions.workspaceAgentIds}
      focusedMessageId={linkedInTimeline ? linkedMessageId : undefined}
      focusedMessageHighlight={
        linkedInTimeline ? navigation.linkedMessageHighlight : undefined
      }
      viewportOnScroll={(event) => {
        timeline.recordTimelineScroll(event.currentTarget);
        actions.loadOlderNearTop(event.currentTarget);
      }}
      viewportRef={timeline.timelineRef}
    />
  );
}

type RoomTimelineViewportProps = ComponentProps<typeof MessageTimeline> & {
  agentWorking: boolean;
  awayFromLatest: boolean;
  initialScrollReady: boolean;
  onJumpToLatest: () => void;
  viewportOnScroll: NonNullable<ComponentProps<"div">["onScroll"]>;
  viewportRef: ComponentProps<"div">["ref"];
};

function RoomTimelineViewport({
  agentWorking,
  awayFromLatest,
  initialScrollReady,
  onJumpToLatest,
  viewportOnScroll,
  viewportRef,
  ...timelineProps
}: RoomTimelineViewportProps) {
  const t = useT();
  return (
    <div className="relative flex min-h-0 flex-1 flex-col">
      <div
        aria-label={t(chatMessages.roomTimeline)}
        data-voice-scroll="main"
        className={`room-timeline workspace-scrollbar flex flex-1 flex-col overflow-y-scroll [overflow-anchor:none] ${
          initialScrollReady ? "" : "invisible"
        }`}
        data-initial-scroll-ready={initialScrollReady}
        onScroll={viewportOnScroll}
        ref={viewportRef}
      >
        <MessageTimeline {...timelineProps} />
      </div>
      {awayFromLatest ? (
        <JumpToLatestButton
          agentWorking={agentWorking}
          onClick={onJumpToLatest}
        />
      ) : null}
    </div>
  );
}
