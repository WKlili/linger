import { lazy, Suspense, useMemo, useState, type ComponentProps } from "react";

import { isRunWorking } from "@/features/teamhub/run-status";
import { actorDisplayName } from "@/features/teamhub/starter-agent-text";
import { teamHubData } from "@/features/teamhub/teamhub-api";
import { translate } from "@/i18n/language";
import { useT } from "@/i18n/use-translation";

import { ChannelBrandIcon } from "../channel-icon";
import { readRoomComposerDraft, writeRoomComposerDraft } from "../room-drafts";
import { roomDocumentsQueryKey } from "../room-queries";
import { useRoomComposeWarmup } from "../use-room-presence";
import { ChatComposerNotice, ChatNoticeRetryButton } from "./chat-notice-bar";
import { MessageComposer } from "./message-composer";
import type { MessageDocumentOption } from "./message-composer-references";
import { RoomChatComposerNotices } from "./room-chat-composer-notices";
import { BackgroundTasksIndicator } from "./background-tasks-indicator";
import { AgentStreamingStatusDock } from "./message-timeline";
import { roomOffersVoiceMaterials } from "./voice-mode/voice-materials-context";
import { RoomComposerDock } from "./room-composer-dock";
import { composerMessages } from "./composer.messages";
import type { RoomChatData } from "./use-room-chat-data";
import type { RoomChatConversationState } from "./use-room-chat-conversation-state";
import type { RoomChatTimelineActions } from "./use-room-chat-timeline-actions";

const DirectAgentModelSwitch = lazy(async () => ({
  default: (await import("./direct-agent-model-switch")).DirectAgentModelSwitch,
}));

const EMPTY_DOCUMENT_OPTIONS: MessageDocumentOption[] = [];

/**
 * Whether a collaboration Room has at least one Agent a mention can wake.
 * Another Me wakes on every unmentioned message, and an Agent missing from
 * the directory or offline is not offered by `@`, so neither warns.
 */
export function shouldWarnNoAgentMention(input: {
  agentDirectoryReady: boolean;
  direct: boolean;
  memberAgentTypes: readonly (string | undefined)[];
  mentionOptionKinds: readonly string[];
}): boolean {
  return (
    !input.direct &&
    input.agentDirectoryReady &&
    !input.memberAgentTypes.includes("anotherme") &&
    input.mentionOptionKinds.includes("agent")
  );
}

/**
 * A collaboration Thread also skips even Another Me and the root author unless
 * they are mentioned, so a mentionable Agent is enough to warn there.
 */
export function shouldWarnNoAgentMentionInThread(input: {
  direct: boolean;
  mentionOptionKinds: readonly string[];
}): boolean {
  return !input.direct && input.mentionOptionKinds.includes("agent");
}

interface RoomChatComposerSectionProps {
  actions: RoomChatTimelineActions;
  data: RoomChatData;
  state: RoomChatConversationState;
}

/** The Room's main composer, or the rejoin banner once the user has left. */
export function RoomChatComposerSection({
  actions,
  data,
  state,
}: RoomChatComposerSectionProps) {
  const t = useT();
  const {
    client,
    documentsPending,
    navigation,
    onDocumentQueryChange,
    onLoadMoreDocuments,
    room,
    roomDocuments,
    roomId,
    shareableDocuments,
    tenantId,
  } = data;
  const {
    agentAvailability,
    agentDirectory,
    agentStreaming,
    backgroundTasks,
    currentActorId,
    delivery,
    dock,
    dockVisible,
    documentOptions,
    draftScope,
    initialDraft,
    interactions,
    mentionOptions,
    reserveDockSlot,
    skillOptions,
    updateVoiceLiveDraft,
  } = state;
  const {
    actorDisplayNames,
    directAgentRegistration,
    directPeerState,
    focusComposerOnEntry,
    openActorProfile,
    sendMessage,
  } = actions;
  // A Direct Room wakes its Agent without a mention, so only a collaboration
  // Room needs the "nobody will run" reminder. Another Me wakes on every
  // unmentioned message in a Room, and an Agent that is offline or missing
  // from the directory is not offered by @, so neither gets the warning.
  const agentRegistrations = new Map(
    (agentDirectory.data?.items ?? []).map((agent) => [agent.actor.id, agent]),
  );
  const hasAgentMembers = shouldWarnNoAgentMention({
    agentDirectoryReady: agentDirectory.isSuccess,
    direct: room.kind === "direct",
    memberAgentTypes: data.members.items
      .filter((member) => member.actor.kind === "agent")
      .map((member) => agentRegistrations.get(member.actor.id)?.agent_type),
    mentionOptionKinds: mentionOptions.map((actor) => actor.kind),
  });
  const [dismissedDocsErrorKey, setDismissedDocsErrorKey] = useState<
    number | undefined
  >();
  if (!shareableDocuments.isError && dismissedDocsErrorKey !== undefined) {
    setDismissedDocsErrorKey(undefined);
  }
  const showShareableDocumentsError =
    shareableDocuments.isError &&
    dismissedDocsErrorKey !== shareableDocuments.errorUpdatedAt;
  const directPeerName = room.direct_peer
    ? actorDisplayName(
        {
          display_name:
            actorDisplayNames[room.direct_peer.id] ??
            room.direct_peer.display_name,
          kind: room.direct_peer.kind,
        },
        t,
      )
    : undefined;

  const roomDocumentItems = roomDocuments.data?.items;
  const composerDocumentOptions = useMemo(() => {
    if (documentOptions.length === 0) return EMPTY_DOCUMENT_OPTIONS;
    const roomDocumentIds = new Set(
      (roomDocumentItems ?? []).map((document) => document.id),
    );
    return documentOptions.map((option) => ({
      ...option,
      requiresRoomBinding: !roomDocumentIds.has(option.documentId),
    }));
  }, [documentOptions, roomDocumentItems]);

  const hasSingleWakeableAgent =
    room.kind === "direct"
      ? room.direct_peer?.kind === "agent"
      : data.members.items.filter((member) => member.actor.kind === "agent")
          .length === 1;
  const composeWarmupEnabled =
    room.participation !== "left" &&
    !room.channel &&
    data.messages.data.pages.every((page) => page.items.length === 0) &&
    !data.linkedMessage.data &&
    !agentStreaming.runStatuses.some(isRunWorking) &&
    backgroundTasks.length === 0 &&
    hasSingleWakeableAgent;
  const { onUserDraftChange: onComposeWarmupDraftChange } =
    useRoomComposeWarmup({
      client,
      roomId,
      enabled: composeWarmupEnabled,
    });

  if (room.participation === "left") {
    return null;
  }
  if (room.channel) {
    return (
      <div className="shrink-0">
        <BackgroundTasksIndicator
          client={client}
          dockVisible={dockVisible}
          roomId={roomId}
          tasks={backgroundTasks}
          tenantId={tenantId}
        />
        <AgentStreamingStatusDock {...dock} />
        <ChannelViewOnlyBanner channel={room.channel} roomName={room.name} />
      </div>
    );
  }
  return (
    <RoomComposerDock
      onRetry={() => void agentDirectory.refetch()}
      outboxError={delivery.outboxError}
      state={directPeerState}
    >
      {showShareableDocumentsError ? (
        <ChatComposerNotice
          action={
            <ChatNoticeRetryButton
              onClick={() => void shareableDocuments.refetch()}
            />
          }
          onDismiss={() =>
            setDismissedDocsErrorKey(shareableDocuments.errorUpdatedAt)
          }
          role="alert"
          tone="danger"
        >
          {t(composerMessages.documentsOutsideRoomFailed)}
        </ChatComposerNotice>
      ) : null}
      <RoomChatComposerNotices
        agentDirectoryError={agentDirectory.isError}
        errorKey={agentDirectory.errorUpdatedAt}
        onRetryAgents={() =>
          void Promise.all([
            agentDirectory.refetch(),
            agentAvailability.refetch(),
          ])
        }
      />
      <BackgroundTasksIndicator
        client={client}
        dockVisible={dockVisible || reserveDockSlot}
        roomId={roomId}
        tasks={backgroundTasks}
        tenantId={tenantId}
      />
      {reserveDockSlot ? (
        // Keep the status-dock slot steady while dictation runs so starting and
        // finishing Agent Runs do not shift the timeline/composer boundary.
        <div className="min-h-8">
          <AgentStreamingStatusDock {...dock} />
        </div>
      ) : (
        <AgentStreamingStatusDock {...dock} />
      )}
      <MessageComposer
        agentPeek={{
          busyAgentIds: agentStreaming.runStatuses.flatMap((runStatus) =>
            isRunWorking(runStatus) ? [runStatus.agent.id] : [],
          ),
          directAgent:
            room.kind === "direct" && room.direct_peer?.kind === "agent"
              ? room.direct_peer
              : undefined,
        }}
        agentOptionsReady={agentDirectory.isSuccess}
        attachmentDraftKey={`${draftScope.accountId}:${tenantId}:${roomId}`}
        attachmentEnabled
        // eslint-disable-next-line jsx-a11y/no-autofocus -- the field is focused on purpose because the user just opened this dialog or inline editor
        autoFocus={focusComposerOnEntry}
        documentOptions={composerDocumentOptions}
        documentOptionsReady={roomDocuments.isSuccess && !documentsPending}
        hasAgentMembers={hasAgentMembers}
        historyScope={draftScope}
        initialDocumentContexts={initialDraft.documentContexts}
        initialDocumentReferences={initialDraft.documentReferences}
        initialMentions={initialDraft.mentions}
        initialSkillReferences={initialDraft.skillReferences}
        initialValue={initialDraft.body}
        mentionOptions={mentionOptions}
        onDocumentQueryChange={onDocumentQueryChange}
        onLoadMoreDocuments={onLoadMoreDocuments}
        onDraftStateChange={(draft) => {
          onComposeWarmupDraftChange(draft.body);
          writeRoomComposerDraft(draftScope, {
            ...draft,
            // Material selection owns this field. A late ASR drain must
            // not restore excerpts removed/replaced while it was pending.
            voiceMaterials: readRoomComposerDraft(draftScope).voiceMaterials,
          });
        }}
        onVoiceModePresentation={updateVoiceLiveDraft}
        onCancelAttachment={delivery.cancelAttachment}
        onOpenDocumentContext={navigation.openDocumentContext}
        onOpenDocument={navigation.openDocument}
        onOpenProfile={openActorProfile}
        onRemoveContextMessage={interactions.removeContext}
        modelSwitch={
          directAgentRegistration ? (
            <Suspense fallback={null}>
              <DirectAgentModelSwitch
                client={client}
                currentActorId={currentActorId}
                registration={directAgentRegistration}
                busy={
                  (agentAvailability.data?.items.find(
                    (item) =>
                      item.actor_id === directAgentRegistration.actor.id,
                  )?.availability.active_task_count ?? 0) > 0
                }
                tenantId={tenantId}
              />
            </Suspense>
          ) : undefined
        }
        onSend={sendMessage}
        isVoiceDraftCurrent={(expected) =>
          readRoomComposerDraft(draftScope).body === expected
        }
        // Every Room's main composer offers Voice Mode and sends turns as
        // ordinary Messages; only an Agent direct Room has a recipient.
        voiceModeTarget={
          roomOffersVoiceMaterials(room)
            ? {
                accountId: draftScope.accountId,
                roomId,
                roomName:
                  room.kind === "direct"
                    ? (directPeerName ?? room.name)
                    : room.name,
                tenantId,
                ...(room.kind === "direct" && room.direct_peer?.kind === "agent"
                  ? { recipient: room.direct_peer }
                  : {}),
              }
            : undefined
        }
        onStageAttachment={delivery.stageAttachment}
        placeholder={
          room.kind === "direct" && directPeerName
            ? t(composerMessages.messagePeer, { name: directPeerName })
            : t(composerMessages.messageThisRoom)
        }
        ref={interactions.composerRef}
        resolveDocumentLink={(link) => resolveRoomDocumentLink(data, link)}
        selectedContextMessages={interactions.selectedContextMessages}
        skillOptions={skillOptions}
      />
    </RoomComposerDock>
  );
}

type RoomDocumentLink = Parameters<
  NonNullable<ComponentProps<typeof MessageComposer>["resolveDocumentLink"]>
>[0];

// A pasted Document link becomes a reference only when it is an active,
// context-usable Document of this Tenant, bound to this Room when requested.
async function resolveRoomDocumentLink(
  { client, queryClient, roomId, tenantId }: RoomChatData,
  link: RoomDocumentLink,
) {
  if (link.tenantId !== tenantId) {
    throw new Error(translate(composerMessages.documentCannotBeShared));
  }
  try {
    const document = await teamHubData(
      client.api.GET("/v0/documents/{documentId}", {
        params: { path: { documentId: link.documentId } },
      }),
    );
    if (
      document.id !== link.documentId ||
      document.tenant_id !== tenantId ||
      document.status !== "active" ||
      !document.capabilities.use_as_context
    ) {
      throw new Error("Document is not eligible for this Room.");
    }
    if (link.bindToRoom) {
      const bound = await teamHubData(
        client.api.PUT("/v0/rooms/{roomId}/documents/{documentId}", {
          params: {
            path: { roomId, documentId: document.id },
          },
        }),
      );
      if (
        bound.id !== document.id ||
        bound.tenant_id !== tenantId ||
        !bound.from.some(
          (source) =>
            source.binding_kind === "room" && source.context_id === roomId,
        )
      ) {
        throw new Error("Document binding was not established.");
      }
      await queryClient.invalidateQueries({
        queryKey: roomDocumentsQueryKey(tenantId, roomId),
      });
    }
    return {
      documentId: document.id,
      name: document.title,
      tenantId,
      updatedAt: document.updated_at,
    };
  } catch {
    throw new Error(translate(composerMessages.documentCannotBeShared));
  }
}
interface ChannelViewOnlyBannerProps {
  channel: string;
  roomName: string;
}

/** View-only footer shown in external channel Rooms instead of a composer. */
export function ChannelViewOnlyBanner({
  channel,
  roomName,
}: ChannelViewOnlyBannerProps) {
  const t = useT();
  const channelLabel =
    channel === "imessage"
      ? t(composerMessages.channelIMessage)
      : channel === "wechat"
        ? t(composerMessages.channelWeChat)
        : roomName;
  return (
    <div className="px-4 pb-4 pt-2">
      <div
        className="mx-auto flex max-w-3xl items-center gap-3 rounded-2xl border border-border bg-card px-4 py-3 text-sm shadow-xs"
        data-testid="channel-view-only-banner"
      >
        <ChannelBrandIcon channel={channel} size={28} />
        <div className="min-w-0">
          <p className="font-medium text-foreground">
            {t(composerMessages.channelViewOnlyTitle)}
          </p>
          <p className="text-xs text-muted-foreground">
            {t(composerMessages.channelViewOnlyDescription, {
              channel: channelLabel,
            })}
          </p>
        </div>
      </div>
    </div>
  );
}
