import { useQuery } from "@tanstack/react-query";
import { useEffect, useMemo, useRef, useState } from "react";

import type {
  TeamHubActorRef,
  TeamHubDocument,
  TeamHubMessage,
  TeamHubRoomMember,
  TeamHubSkillManifest,
  TeamHubTenantAgent,
} from "@/features/teamhub/teamhub-types";

import { useT } from "@/i18n/use-translation";
import { readRoomComposerDraft } from "../room-drafts";
import { anotherMeQueryOptions, roomDocumentsQueryKey } from "../room-queries";
import { useDocumentCardMetadata } from "../files/use-document-card-metadata";
import {
  hasAgentStreamingStatusDockEntries,
  type MessageTimelineBottomClearance,
} from "./message-timeline";
import type { MessageSkillOption } from "./message-composer-references";
import type { VoiceLiveLine } from "./voice-mode/live/voice-live-arbiter";
import type { VoiceModePresentation } from "./voice-mode/voice-mode-controls";
import {
  countVoiceLiveDraftEntries,
  resolveRoomLiveReplies,
  type VoiceLiveDraft,
  type VoiceLiveReply,
} from "./voice-mode/voice-live-draft";
import { collectPendingVoiceTurnIds } from "./voice-mode/voice-turn-key";
import { voiceModeStatusLabel } from "./voice-mode/voice-mode-presentation";
import { useOptionalVoiceModeSession } from "./voice-mode/voice-mode-session";
import { createDirectRoomMessagePresenter } from "./direct-room-message";
import { useRoomBackgroundTasks } from "./use-room-background-tasks";
import { useRoomMentionOptions } from "./use-room-mention-options";
import {
  orderRoomMessages,
  useRoomConversation,
} from "./use-room-conversation";
import { useRoomMessageInteractions } from "./use-room-message-interactions";
import { useAnotherMeOnboarding } from "./use-another-me-onboarding";
import { useRoomTimelineScroll } from "./use-room-timeline-scroll";
import type { RoomChatData } from "./use-room-chat-data";

const EMPTY_LIVE_REPLY_IDS: ReadonlySet<string> = new Set();
// Matches TeamHub's 60s post-close acceptance window for live-worker reply
// persistence retries so late-arriving spoken replies are still recognized.
const POST_CLOSE_LIVE_REPLY_WINDOW_MS = 60_000;

interface RetainedClosedLiveSession {
  readonly actor: TeamHubActorRef | undefined;
  readonly roomId: string;
  readonly startedAt: string;
  readonly transcript: readonly VoiceLiveLine[];
  readonly voiceSessionId?: string;
}

/**
 * Owns the Room conversation: presented messages, composer options, message
 * delivery, the voice live draft and timeline scrolling.
 */
export function useRoomChatConversationState({
  client,
  composerDocuments,
  composition,
  identity,
  linkedInTimeline,
  linkedMessage,
  linkedMessageId,
  members,
  messages,
  messagesQuery,
  navigation,
  recordMessagePresentation,
  room,
  roomDocuments,
  roomId,
  skillManifests,
  tenantId,
}: RoomChatData) {
  const onboarding = useAnotherMeOnboarding({
    accountId: identity.account.id,
    pages: messages.data.pages,
    room,
  });
  const {
    interactionMessages,
    linkedPresentedMessage,
    orderedMessages,
    presentedMessages,
  } = usePresentedRoomMessages({
    directPeer: room.direct_peer,
    linkedMessage: linkedMessage.data,
    pages: onboarding.pages,
  });
  const firstMessageId = orderedMessages[0]?.id;
  const draftScope = { accountId: identity.account.id, roomId, tenantId };
  const initialDraft = readRoomComposerDraft(draftScope);
  const currentActorId = identity.actors.find(
    (actor) => actor.tenant_id === tenantId,
  )?.id;
  const { agentAvailability, agentDirectory, mentionOptions } =
    useRoomMentionOptions({
      client,
      currentActorId,
      members,
      tenantId,
    });
  const { metadata: documentMetadata, loadingIds: loadingDocumentIds } =
    useDocumentCardMetadata(
      client,
      tenantId,
      roomDocuments.data?.items ?? [],
      interactionMessages,
      { documentsPending: roomDocuments.isPending },
    );
  const { documentOptions, documentTitles, skillOptions } =
    useRoomComposerOptions(
      composerDocuments,
      agentDirectory.data?.items ?? [],
      members.items,
      skillManifests.data ?? [],
      tenantId,
    );
  const interactions = useRoomMessageInteractions({
    currentActorId,
    mentionOptions,
    roomId,
    tenantId,
  });
  const conversation = useRoomConversation({
    client,
    composition,
    currentActorId,
    directPeerAgentId:
      room.kind === "direct" && room.direct_peer?.kind === "agent"
        ? room.direct_peer.id
        : undefined,
    documentsQueryKey: roomDocumentsQueryKey(tenantId, roomId),
    enabled: room.participation !== "left",
    messages: orderedMessages,
    messagesQueryKey: messagesQuery.queryKey,
    onMessagePresented: recordMessagePresentation,
    openLiveActivity: navigation.openLiveActivity,
    outboxScope: draftScope,
    roomId,
    tenantId,
  });
  const t = useT();
  const { agentStreaming, delivery } = conversation;
  const backgroundTasks = useRoomBackgroundTasks({
    client,
    enabled: room.participation !== "left",
    roomId,
    tenantId,
  });
  const currentActor = identity.actors.find(
    (actor) => actor.tenant_id === tenantId && actor.id === currentActorId,
  );
  const voiceSession = useOptionalVoiceModeSession()?.session;
  const roomVoiceSession =
    voiceSession?.entered &&
    !voiceSession.closing &&
    voiceSession.target.roomId === roomId
      ? voiceSession
      : undefined;
  const roomLiveSession = roomVoiceSession?.live ? roomVoiceSession : undefined;
  const activeRoomLiveSession =
    voiceSession?.live &&
    voiceSession.target.roomId === roomId &&
    (voiceSession.entered || voiceSession.closing)
      ? voiceSession
      : undefined;
  const groupAnotherMeQuery = useQuery({
    ...anotherMeQueryOptions(client, tenantId),
    enabled: Boolean(activeRoomLiveSession && room.kind !== "direct"),
  });
  const groupLiveReplyActor = groupAnotherMeQuery.data?.agent_actor_id
    ? members.items.find(
        (member) =>
          member.actor.kind === "agent" &&
          member.actor.id === groupAnotherMeQuery.data.agent_actor_id,
      )?.actor
    : undefined;
  const liveReplyActor =
    activeRoomLiveSession?.target.recipient ??
    (room.direct_peer?.kind === "agent"
      ? room.direct_peer
      : groupLiveReplyActor);
  const thinkingTurnId = roomLiveSession?.live?.activeTurnId;
  const liveActiveTool = roomLiveSession?.live?.toolActivities
    ? [...roomLiveSession.live.toolActivities]
        .reverse()
        .find(
          (item) =>
            item.state === "running" &&
            (!thinkingTurnId || item.turnId === thinkingTurnId),
        )
    : undefined;
  const liveVoiceSessionId = roomLiveSession?.live?.voiceSessionId;
  const liveVoiceTurnId = thinkingTurnId ?? liveActiveTool?.turnId;
  const voiceLiveActivity =
    roomLiveSession?.live &&
    liveReplyActor &&
    liveVoiceSessionId &&
    liveVoiceTurnId &&
    (liveActiveTool || roomLiveSession.live.thinking)
      ? {
          agent: {
            display_name: liveReplyActor.display_name,
            id: liveReplyActor.id,
            kind: "agent" as const,
          },
          voiceSessionId: liveVoiceSessionId,
          turnId: liveVoiceTurnId,
          active: true,
          ...(liveActiveTool
            ? {
                activeTool: {
                  callId: liveActiveTool.callId,
                  toolName: liveActiveTool.toolName,
                  summary: liveActiveTool.summary,
                },
              }
            : {}),
        }
      : undefined;
  const liveTypingAgent =
    !voiceLiveActivity && roomLiveSession?.live?.thinking && liveReplyActor
      ? {
          display_name: liveReplyActor.display_name,
          id: liveReplyActor.id,
        }
      : undefined;
  // Paced setup or an early live voice turn before session metadata opens
  // shows the Agent's thinking dots while no Room Run exists. Direct Voice Live
  // tool activity uses its own entry so it coexists cleanly with Room Runs.
  const typingAgent = onboarding.typingAgent ?? liveTypingAgent;
  const dock = {
    ...conversation.dock,
    ...(typingAgent ? { typingAgent } : {}),
    ...(voiceLiveActivity
      ? {
          voiceLiveActivity,
          onViewVoiceActivity: (
            voiceSessionId: string,
            voiceTurnId: string,
            agent: { display_name: string; id: string; kind: "agent" },
          ) => navigation.openVoiceActivity(agent, voiceSessionId, voiceTurnId),
        }
      : {}),
  };
  const dockVisible = hasAgentStreamingStatusDockEntries({
    ...dock,
    t,
  });
  const reserveDockSlot = Boolean(roomVoiceSession || activeRoomLiveSession);
  const timelineBottomClearance: MessageTimelineBottomClearance =
    (dockVisible || reserveDockSlot) && backgroundTasks.length > 0
      ? "dock_with_pill"
      : backgroundTasks.length > 0
        ? "pill"
        : "default";
  const activeLiveResolution = useMemo(() => {
    if (!activeRoomLiveSession?.live) return undefined;
    return resolveRoomLiveReplies({
      actor: liveReplyActor,
      messages: presentedMessages,
      startedAt: activeRoomLiveSession.startedAt,
      transcript: activeRoomLiveSession.live.transcript,
      voiceSessionId: activeRoomLiveSession.live.voiceSessionId,
    });
  }, [activeRoomLiveSession, liveReplyActor, presentedMessages]);
  const unsettledLiveLines = useMemo<readonly VoiceLiveLine[]>(() => {
    const lines: VoiceLiveLine[] = [];
    for (const reply of activeLiveResolution?.replies ?? []) {
      if (!reply.text.trim()) continue;
      if (reply.id.endsWith(":reply") || reply.source) {
        lines.push({
          id: reply.id,
          speaker: "live",
          text: reply.text,
          ...(reply.messageId ? { messageId: reply.messageId } : {}),
          ...(reply.saveState ? { saveState: reply.saveState } : {}),
          ...(reply.interrupted ? { interrupted: true } : {}),
          ...(reply.playedMs !== undefined ? { playedMs: reply.playedMs } : {}),
          ...(reply.source ? { source: reply.source } : {}),
          ...(reply.sources ? { sources: reply.sources } : {}),
        });
      }
    }
    return lines;
  }, [activeLiveResolution]);
  const latestPresentedMessageId = presentedMessages.at(-1)?.id ?? "";
  const activeSnapshotKey = activeRoomLiveSession
    ? `${activeRoomLiveSession.startedAt}|${activeRoomLiveSession.live?.voiceSessionId ?? ""}|${liveReplyActor?.id ?? ""}|${presentedMessages.length}:${latestPresentedMessageId}|${unsettledLiveLines.map((line) => `${line.id}:${line.messageId ?? ""}:${line.saveState ?? ""}:${line.interrupted ? 1 : 0}:${line.text}`).join("\0")}`
    : "";
  const [liveCarryover, setLiveCarryover] = useState<{
    active: {
      key: string;
      snapshot: RetainedClosedLiveSession;
    } | null;
    closed: RetainedClosedLiveSession | null;
    roomId: string;
  }>(() => ({ active: null, closed: null, roomId }));
  let effectiveCarryover = liveCarryover;
  if (liveCarryover.roomId !== roomId) {
    effectiveCarryover = { active: null, closed: null, roomId };
    setLiveCarryover(effectiveCarryover);
  } else if (activeRoomLiveSession) {
    if (
      liveCarryover.active?.key !== activeSnapshotKey ||
      liveCarryover.closed !== null
    ) {
      effectiveCarryover = {
        active: {
          key: activeSnapshotKey,
          snapshot: {
            actor: liveReplyActor,
            roomId,
            startedAt: activeRoomLiveSession.startedAt,
            transcript: unsettledLiveLines,
            voiceSessionId: activeRoomLiveSession.live?.voiceSessionId,
          },
        },
        closed: null,
        roomId,
      };
      setLiveCarryover(effectiveCarryover);
    }
  } else if (liveCarryover.active !== null) {
    effectiveCarryover = {
      active: null,
      closed:
        liveCarryover.active.snapshot.transcript.length > 0
          ? liveCarryover.active.snapshot
          : null,
      roomId,
    };
    setLiveCarryover(effectiveCarryover);
  }
  const closedLiveSession = activeRoomLiveSession
    ? null
    : effectiveCarryover.closed;
  const closedLiveResolution = useMemo(() => {
    if (!closedLiveSession) return undefined;
    return resolveRoomLiveReplies({
      actor: closedLiveSession.actor,
      messages: presentedMessages,
      startedAt: closedLiveSession.startedAt,
      transcript: closedLiveSession.transcript,
      voiceSessionId: closedLiveSession.voiceSessionId,
    });
  }, [closedLiveSession, presentedMessages]);
  const closedAllSettled =
    closedLiveSession !== null &&
    closedLiveResolution !== undefined &&
    closedLiveResolution.replies.length === 0;
  const closedHasFailed =
    closedLiveResolution?.replies.some(
      (reply) => reply.saveState === "failed",
    ) ?? false;
  useEffect(() => {
    if (!closedLiveSession) return;
    if (closedHasFailed) return;
    const delayMs = closedAllSettled ? 0 : POST_CLOSE_LIVE_REPLY_WINDOW_MS;
    const timer = setTimeout(() => {
      setLiveCarryover((current) =>
        current.closed === closedLiveSession
          ? { ...current, closed: null }
          : current,
      );
    }, delayMs);
    return () => clearTimeout(timer);
  }, [closedAllSettled, closedHasFailed, closedLiveSession]);
  const voiceLiveReplies: readonly VoiceLiveReply[] =
    activeRoomLiveSession?.live
      ? (activeLiveResolution?.replies ?? [])
      : (closedLiveResolution?.replies ?? []);
  const settledLiveReplyMessageIds: ReadonlySet<string> =
    activeRoomLiveSession?.live
      ? (activeLiveResolution?.settledMessageIds ?? EMPTY_LIVE_REPLY_IDS)
      : (closedLiveResolution?.settledMessageIds ?? EMPTY_LIVE_REPLY_IDS);
  const [voiceLiveDraft, setVoiceLiveDraft] = useState<VoiceLiveDraft | null>(
    null,
  );
  function updateVoiceLiveDraft(presentation: VoiceModePresentation) {
    if (
      !presentation.entered ||
      !currentActor ||
      (!presentation.text && !presentation.error)
    ) {
      setVoiceLiveDraft(null);
      return;
    }
    const statusLabel = voiceModeStatusLabel(presentation, t);
    setVoiceLiveDraft((previous) => ({
      actor: currentActor,
      error: presentation.error,
      errorCode: presentation.errorCode,
      turns: presentation.heardTurns,
      speakingText: presentation.speakingText,
      startedAt: previous?.startedAt ?? Date.now(),
      statusLabel,
      text: presentation.text,
    }));
  }
  const isLiveVoiceActive = Boolean(roomLiveSession?.live);
  const effectiveVoiceLiveDraft = useMemo(() => {
    if (!voiceLiveDraft) return null;
    const settledTurnIds = activeLiveResolution?.finalizedUserTurnIds.size
      ? activeLiveResolution.finalizedUserTurnIds
      : undefined;
    if (!isLiveVoiceActive && !settledTurnIds) return voiceLiveDraft;
    return {
      ...voiceLiveDraft,
      ...(isLiveVoiceActive ? { live: true } : {}),
      ...(settledTurnIds ? { settledTurnIds } : {}),
    };
  }, [
    activeLiveResolution?.finalizedUserTurnIds,
    isLiveVoiceActive,
    voiceLiveDraft,
  ]);
  const liveRepliesVersion = voiceLiveReplies
    .map((reply) => `${reply.id}:${reply.pending ? 1 : 0}:${reply.text}`)
    .join("|");
  const pendingVoiceTurnIds = useMemo(
    () => collectPendingVoiceTurnIds(delivery.outgoing),
    [delivery.outgoing],
  );
  const voiceLiveDraftCount = countVoiceLiveDraftEntries(
    effectiveVoiceLiveDraft,
    voiceLiveReplies,
    pendingVoiceTurnIds,
  );
  const timeline = useRoomTimelineScroll({
    scope: draftScope,
    firstMessageId,
    linkedMessageId,
    linkedMessageReady:
      linkedInTimeline || linkedMessage.data?.id === linkedMessageId,
    messageCount: orderedMessages.length,
    pendingMessageCount:
      delivery.outgoing.length + voiceLiveDraftCount + voiceLiveReplies.length,
    progressVersion: `${agentStreaming.progressVersion}:${voiceLiveDraft?.statusLabel ?? ""}:${voiceLiveDraft?.text ?? ""}:${liveRepliesVersion}:${timelineBottomClearance}`,
    smoothAutoFollow: Boolean(roomVoiceSession),
  });
  const pinnedVoiceSourceIdRef = useRef<string | undefined>(undefined);
  const activeVoiceSourceId = roomVoiceSession?.sourceId;
  useEffect(() => {
    if (!activeVoiceSourceId) {
      pinnedVoiceSourceIdRef.current = undefined;
      return;
    }
    if (pinnedVoiceSourceIdRef.current === activeVoiceSourceId) return;
    pinnedVoiceSourceIdRef.current = activeVoiceSourceId;
    timeline.scrollToLatest();
  }, [activeVoiceSourceId, timeline]);
  return {
    agentAvailability,
    agentDirectory,
    agentStreaming,
    backgroundTasks,
    conversation,
    currentActor,
    currentActorId,
    delivery,
    dock,
    dockVisible,
    documentMetadata,
    documentOptions,
    loadingDocumentIds,
    documentTitles,
    draftScope,
    initialDraft,
    interactionMessages,
    interactions,
    linkedPresentedMessage,
    mentionOptions,
    onboarding,
    orderedMessages,
    presentedMessages,
    reserveDockSlot,
    settledLiveReplyMessageIds,
    skillOptions,
    timeline,
    timelineBottomClearance,
    updateVoiceLiveDraft,
    voiceLiveDraft: effectiveVoiceLiveDraft,
    voiceLiveReplies,
  };
}

export type RoomChatConversationState = ReturnType<
  typeof useRoomChatConversationState
>;

function usePresentedRoomMessages({
  directPeer,
  linkedMessage,
  pages,
}: {
  directPeer: Parameters<typeof createDirectRoomMessagePresenter>[0];
  linkedMessage?: TeamHubMessage;
  pages: readonly { items: TeamHubMessage[] }[];
}) {
  const orderedMessages = useMemo(() => orderRoomMessages(pages), [pages]);
  const present = useMemo(
    () => createDirectRoomMessagePresenter(directPeer),
    [directPeer],
  );
  const presentedMessages = useMemo(
    () => orderedMessages.map(present),
    [orderedMessages, present],
  );
  const linkedPresentedMessage = useMemo(
    () => (linkedMessage ? present(linkedMessage) : undefined),
    [linkedMessage, present],
  );
  const interactionMessages = useMemo(() => {
    if (
      !linkedPresentedMessage ||
      presentedMessages.some(
        (message) => message.id === linkedPresentedMessage.id,
      )
    ) {
      return presentedMessages;
    }
    return [...presentedMessages, linkedPresentedMessage].sort(
      (first, second) =>
        Date.parse(first.created_at) - Date.parse(second.created_at) ||
        first.id.localeCompare(second.id),
    );
  }, [linkedPresentedMessage, presentedMessages]);

  return {
    interactionMessages,
    linkedPresentedMessage,
    orderedMessages,
    presentedMessages,
  };
}

function useRoomComposerOptions(
  documents: TeamHubDocument[],
  agents: TeamHubTenantAgent[],
  members: TeamHubRoomMember[],
  skillManifests: TeamHubSkillManifest[],
  tenantId: string,
) {
  return useMemo(() => {
    const documentOptions = documents
      .map((document) => ({
        documentId: document.id,
        name: document.title,
        tenantId,
        updatedAt: document.updated_at,
      }))
      .sort(
        (left, right) =>
          Date.parse(right.updatedAt) - Date.parse(left.updatedAt) ||
          left.name.localeCompare(right.name),
      );
    const documentTitles = Object.fromEntries(
      documentOptions.map((document) => [document.documentId, document.name]),
    );

    const roomAgentIds = new Set<string>();
    for (const member of members) {
      if (member.actor.kind === "agent") roomAgentIds.add(member.actor.id);
    }
    const skillOptions: MessageSkillOption[] = [];
    const manifestsByIdentity = new Map(
      skillManifests.map((manifest) => [
        `${manifest.skill_id}\u0000${manifest.manifest_version}`,
        manifest,
      ]),
    );
    for (const agent of agents) {
      if (!roomAgentIds.has(agent.actor.id)) {
        continue;
      }
      for (const skill of agent.skill_bindings) {
        const manifest = manifestsByIdentity.get(
          `${skill.skill_id}\u0000${skill.manifest_version}`,
        );
        skillOptions.push({
          agent: agent.actor,
          description: skill.description ?? manifest?.description,
          manifestVersion: skill.manifest_version,
          name: skill.name,
          skillId: skill.skill_id,
        });
      }
    }
    skillOptions.sort(
      (left, right) =>
        left.name.localeCompare(right.name) ||
        left.agent.display_name.localeCompare(right.agent.display_name),
    );
    return { documentOptions, documentTitles, skillOptions };
  }, [agents, documents, members, skillManifests, tenantId]);
}
