import { ArrowLeft01Icon } from "@hugeicons/core-free-icons";
import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { Fragment, useCallback, useMemo, useState } from "react";

import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { teamHubData } from "@/features/teamhub/teamhub-api";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import type {
  TeamHubMessage,
  TeamHubVoiceLiveToolOperation,
} from "@/features/teamhub/teamhub-types";
import { commonMessages } from "@/i18n/common.messages";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import type { VoiceLiveToolActivity } from "../../chat/voice-mode/live/voice-live-arbiter";
import { formatVoiceLiveToolName } from "../../chat/voice-mode/live/voice-live-tool-name";
import { useOptionalVoiceModeSession } from "../../chat/voice-mode/voice-mode-session";
import { ActorAvatar } from "../../members/actor-avatar";
import { roomMessageQueryOptions } from "../../room-queries";
import { ActivityMessageOutput } from "../../runtime-status/activity-message-output";
import { PanelLoading } from "../panel-loading";
import { sidePanelMessages } from "../side-panel.messages";
import { activityPanelMessages as m } from "./activity-panel.messages";

// TeamHub records a finished call as completed even when its output
// reports a tool failure. Use the same status codes as the Live worker.
const failedToolStatuses = new Set([
  "failed",
  "tool_failed",
  "timeout",
  "invalid_tool_call",
]);

export function VoiceLiveActivityPanelTab({
  actorId,
  actorName,
  backLabel,
  hidden,
  messages,
  onBack,
  roomId,
  tenantId,
  turnId,
  voiceSessionId,
}: {
  actorId: string;
  actorName: string;
  backLabel?: string;
  hidden: boolean;
  messages: readonly TeamHubMessage[];
  onBack?: () => void;
  roomId: string;
  tenantId: string;
  turnId: string;
  voiceSessionId: string;
}) {
  const t = useT();
  const { client } = useTeamHubRuntime();
  const voiceSession = useOptionalVoiceModeSession()?.session;
  const back = backLabel ?? t(m.backToAgentInfo);

  const live =
    voiceSession?.target.roomId === roomId &&
    voiceSession.live?.voiceSessionId === voiceSessionId
      ? voiceSession.live
      : undefined;
  const line = live?.transcript.find(
    (item) =>
      item.speaker === "live" && item.id === `${turnId}:reply` && !item.source,
  );
  // The session can close before the final Room message and tool snapshot
  // arrive. Hold only finished content until that handoff.
  const finalLine = line?.pending ? undefined : line;
  const tools = live?.toolActivities;
  const connected = Boolean(live);
  const [last, setLast] = useState({ line: finalLine, tools });
  if (live && (finalLine !== last.line || tools !== last.tools)) {
    setLast({ line: finalLine, tools });
  }
  const liveReply = live ? line : last.line;
  const liveTools = useMemo(
    () =>
      (connected ? tools : last.tools)?.filter(
        (tool) =>
          tool.turnId === turnId && (connected || tool.state !== "running"),
      ) ?? [],
    [connected, tools, last.tools, turnId],
  );
  const matchesTurn = useCallback(
    (message: TeamHubMessage, linkedId?: string) => {
      if (
        message.room_id !== roomId ||
        message.author.kind !== "agent" ||
        message.author.id !== actorId
      )
        return false;
      const meta = message.voice_live;
      if (!meta) return message.id === linkedId;
      return (
        meta.role === "reply" &&
        !meta.update &&
        meta.voice_session_id === voiceSessionId &&
        meta.turn_id === turnId
      );
    },
    [actorId, roomId, turnId, voiceSessionId],
  );
  const roomReplies = useMemo(() => {
    const byId = new Map<string, TeamHubMessage>();
    for (const message of messages) {
      if (matchesTurn(message)) byId.set(message.id, message);
    }
    return [...byId.values()].sort(
      (a, b) =>
        a.created_at.localeCompare(b.created_at) || a.id.localeCompare(b.id),
    );
  }, [matchesTurn, messages]);

  const finished = liveTools.filter((item) => item.state !== "running").length;
  const query = useQuery({
    enabled: !hidden && Boolean(voiceSessionId && turnId),
    queryFn: () =>
      teamHubData(
        client.api.GET("/v0/rooms/{roomId}/voice-live-activity", {
          params: {
            path: { roomId },
            query: {
              voice_session_id: voiceSessionId,
              turn_id: turnId,
            },
          },
        }),
      ),
    queryKey: [
      "teamhub",
      tenantId,
      "room",
      roomId,
      "voice-live-activity",
      voiceSessionId,
      turnId,
      roomReplies.at(-1)?.id,
      live ? finished : null,
    ],
    // The tab is keyed by session and turn. Keep its current snapshot while
    // a completed tool, newly delivered reply or call close refreshes it.
    placeholderData: keepPreviousData,
    staleTime: 2_000,
  });

  // The turn endpoint links the latest direct reply. Room pages carry all
  // replies and can also arrive before the endpoint has observed settlement.
  const replyId = query.data?.reply_message_id;
  const loadedReply = replyId
    ? messages.find((item) => item.id === replyId)
    : undefined;
  const missingReply = useQuery({
    ...roomMessageQueryOptions(client, tenantId, roomId, replyId ?? ""),
    enabled: !hidden && Boolean(replyId) && !loadedReply,
  });
  const linkedReply = loadedReply ?? missingReply.data;
  const replies =
    linkedReply &&
    linkedReply.id === replyId &&
    matchesTurn(linkedReply, replyId) &&
    !roomReplies.some((item) => item.id === replyId)
      ? [...roomReplies, linkedReply]
      : roomReplies;
  const lastReply = replies.at(-1);

  const operations = useMemo(
    () => mergeVoiceOperations(query.data?.operations ?? [], liveTools),
    [query.data?.operations, liveTools],
  );

  const outputs = replies.map((message) => {
    const linked = replyId ? message.id === replyId : message === lastReply;
    return {
      // Keep the output mounted as the transcript hands off to the Room.
      id: message === replies[0] ? turnId : message.id,
      text: message.raw_message.trim(),
      interrupted:
        message.voice_live?.interrupted ?? (linked && query.data?.interrupted),
      playedMs:
        message.voice_live?.played_ms ??
        (linked ? query.data?.played_ms : undefined),
    };
  });
  if (!outputs.length && (liveReply || query.data?.interrupted)) {
    outputs.push({
      id: turnId,
      text: liveReply?.text.trim() ?? "",
      interrupted: liveReply?.interrupted ?? query.data?.interrupted,
      playedMs: liveReply?.playedMs ?? query.data?.played_ms,
    });
  }
  const hasOperations = operations.length > 0;
  const hasContent = hasOperations || outputs.length > 0;
  const pending = !hasContent && (query.isPending || missingReply.isFetching);
  const error = query.isError || missingReply.isError;
  const thinking = live?.activeTurnId === turnId;

  return (
    <div
      className={hidden ? "hidden" : "flex h-full min-h-0 flex-col bg-card"}
      data-testid="voice-live-activity-panel"
      data-voice-session-id={voiceSessionId}
      data-voice-turn-id={turnId}
      hidden={hidden || undefined}
      inert={hidden || undefined}
    >
      <header className="flex min-h-14 shrink-0 items-center gap-2.5 bg-card px-4 py-2">
        {onBack ? (
          <button
            aria-label={back}
            className="flex size-8 shrink-0 items-center justify-center rounded-lg text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-app-focus"
            onClick={onBack}
            title={back}
            type="button"
          >
            <Icon icon={ArrowLeft01Icon} size={16} />
          </button>
        ) : null}
        <ActorAvatar
          actorId={actorId}
          kind="agent"
          name={actorName}
          size="xs"
        />
        <div className="min-w-0 flex-1">
          <h2 className="truncate text-sm font-semibold text-foreground">
            {t(m.agentActivity, { name: actorName })}
          </h2>
          <p className="truncate text-xs font-normal leading-4 text-app-muted">
            {t(
              pending || hasContent || thinking
                ? m.voiceLiveActivity
                : m.waitingForVoiceActivity,
            )}
          </p>
        </div>
      </header>
      {error ? (
        <div role="alert" className="px-6 py-4 text-center">
          <h3 className="text-sm font-semibold text-app-ink">
            {t(m.voiceActivityLoadFailedTitle)}
          </h3>
          <p className="mt-1.5 text-xs leading-5 text-app-muted">
            {t(m.voiceActivityLoadFailedDetail)}
          </p>
          <Button
            className="mt-3"
            onClick={() =>
              void (query.isError ? query : missingReply).refetch()
            }
            size="compact"
            tone="secondary"
          >
            {t(commonMessages.retry)}
          </Button>
        </div>
      ) : null}
      {hasContent ? (
        <div className="workspace-scrollbar min-h-0 flex-1 overflow-y-auto px-4 pb-4">
          {hasOperations ? (
            <VoiceLiveOperations operations={operations} />
          ) : null}
          {outputs.length ? (
            <ol
              className={cn("space-y-3", hasOperations && "mt-4")}
              data-testid="voice-live-reply-output"
            >
              {outputs.map(({ id, text, interrupted, playedMs }) => (
                <Fragment key={id}>
                  {interrupted ? (
                    <li
                      className="rounded-lg bg-muted/60 px-3 py-2 text-xs text-app-muted"
                      data-testid="voice-live-interrupted-notice"
                    >
                      {playedMs !== undefined && playedMs > 0
                        ? t(m.voiceReplyInterruptedAt, {
                            seconds: Math.max(1, Math.round(playedMs / 1000)),
                          })
                        : t(m.voiceReplyInterrupted)}
                    </li>
                  ) : null}
                  {text ? <ActivityMessageOutput text={text} /> : null}
                </Fragment>
              ))}
            </ol>
          ) : null}
        </div>
      ) : error ? null : thinking ? (
        <p className="px-4 text-xs text-app-muted" role="status">
          {t(m.voiceToolWorking)}
        </p>
      ) : pending ? (
        <PanelLoading label={t(sidePanelMessages.loadingActivity)} />
      ) : (
        <div className="flex min-h-0 flex-1 flex-col items-center justify-center px-6 text-center">
          <h3 className="text-sm font-semibold text-app-ink">
            {t(m.noVoiceActivityTitle)}
          </h3>
          <p className="mt-1.5 max-w-64 text-xs leading-5 text-app-muted">
            {t(m.noVoiceActivityDetail)}
          </p>
        </div>
      )}
    </div>
  );
}

function mergeVoiceOperations(
  operations: readonly TeamHubVoiceLiveToolOperation[],
  liveTools: readonly VoiceLiveToolActivity[],
) {
  const byCallId = new Map<string, VoiceLiveToolActivity>();
  for (const op of operations) {
    byCallId.set(op.call_id, {
      callId: op.call_id,
      turnId: op.turn_id,
      toolName: op.tool_name,
      state:
        op.state === "completed" &&
        op.status &&
        failedToolStatuses.has(op.status)
          ? "failed"
          : op.state,
      summary: op.summary,
    });
  }
  for (const tool of liveTools) {
    const persisted = byCallId.get(tool.callId);
    if (
      !persisted ||
      (persisted.state === "running" && tool.state !== "running")
    ) {
      byCallId.set(tool.callId, tool);
    }
  }
  return [...byCallId.values()];
}

function VoiceLiveOperations({
  operations,
}: {
  operations: readonly VoiceLiveToolActivity[];
}) {
  const t = useT();
  const stateLabel = (state: VoiceLiveToolActivity["state"]) => {
    switch (state) {
      case "running":
        return t(m.voiceToolWorking);
      case "completed":
        return t(m.voiceToolCompleted);
      case "failed":
        return t(m.voiceToolFailed);
      default:
        return t(m.voiceToolUnknown);
    }
  };

  return (
    <ul className="space-y-2" data-testid="voice-live-operations-list">
      {operations.map((op) => (
        <li
          className="rounded-xl border border-app-border px-3 py-2.5"
          data-tool-call-id={op.callId}
          data-tool-state={op.state}
          key={op.callId}
        >
          <div className="flex items-center justify-between gap-2">
            <span className="truncate text-xs font-medium text-app-ink">
              {formatVoiceLiveToolName(op.toolName, t)}
            </span>
            <span
              className={cn(
                "shrink-0 rounded-full px-2 py-0.5 text-[11px] font-medium",
                op.state === "running" && "bg-primary/10 text-primary",
                op.state === "completed" && "bg-muted text-app-muted",
                op.state === "failed" && "bg-destructive/10 text-app-danger",
                op.state === "unknown" &&
                  "bg-amber-500/10 text-amber-600 dark:text-amber-400",
              )}
            >
              {stateLabel(op.state)}
            </span>
          </div>
          {op.summary ? (
            <p className="mt-1 break-words text-xs leading-4 text-app-muted">
              {op.summary}
            </p>
          ) : null}
        </li>
      ))}
    </ul>
  );
}
