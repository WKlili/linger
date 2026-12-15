import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useEffectEvent, useMemo, useRef } from "react";

import type { TeamHubEventSignal } from "@/features/teamhub/event-transport";
import {
  compareActiveRunStatusPriority,
  compareRunStatusSnapshotRecency,
  isRunWorking,
} from "@/features/teamhub/run-status";
import {
  TeamHubError,
  TeamHubTransportError,
} from "@/features/teamhub/teamhub-error";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import type {
  TeamHubRunStatus,
  TeamHubRunStatusList,
} from "@/features/teamhub/teamhub-types";

import { roomRunStatusesQueryOptions } from "../room-queries";

import { roomRuntimePresentationEventsQueryOptions } from "./runtime-presentation-events-query";
import { createRuntimePresentationEventsSync } from "./runtime-presentation-events-sync";
import { runtimeStoppedEvent } from "./runtime-presentation-events";

export type FollowLiveRun = (run: {
  runId: string;
  runStatusId: string;
}) => void;

export function useRuntimePresentationEventRecords({
  runStatusId: inputRunStatusId,
  runId,
  actorId,
  enabled = true,
  onFollowLiveRun,
  roomId,
  tenantId,
}: {
  runStatusId: string;
  runId?: string;
  actorId?: string;
  enabled?: boolean;
  onFollowLiveRun?: FollowLiveRun;
  roomId: string;
  tenantId: string;
}) {
  const { client, events } = useTeamHubRuntime();
  const queryClient = useQueryClient();
  // The conversation owns the Run Status stream; observing its Query adds no SSE.
  const collection = useQuery({
    ...roomRunStatusesQueryOptions(client, tenantId, roomId),
    enabled: false,
  });
  const matchesRun = (item: TeamHubRunStatus) =>
    item.room_id === roomId &&
    (runId ? item.run_id === runId : item.id === inputRunStatusId) &&
    (!actorId || item.agent.id === actorId);
  const roomRuns = collection.data?.livePublishers
    ? collection.data.items
    : undefined;
  const liveRunStatus = roomRuns?.find(matchesRun);
  // A detached collection may resolve a status-only link, but cannot vouch for its lifecycle.
  const lookupRunId = runId ?? collection.data?.items.find(matchesRun)?.run_id;
  const runStatusQueryKey = useMemo(
    () => [
      "teamhub",
      tenantId,
      "room",
      roomId,
      "activity-run-status",
      runId ? ["run", runId] : ["status", inputRunStatusId],
      actorId,
    ],
    [tenantId, roomId, runId, inputRunStatusId, actorId],
  );
  const runStatusQuery = useQuery({
    queryKey: runStatusQueryKey,
    queryFn: async () => {
      const previous = queryClient
        .getQueryData<TeamHubRunStatusList>(runStatusQueryKey)
        ?.items.find(matchesRun);
      const exactRunId = lookupRunId ?? previous?.run_id;
      if (!exactRunId) return { items: [] };
      const snapshot = await client.listRoomRuntimePresentationRuns(
        roomId,
        [],
        exactRunId,
      );
      const next = snapshot.items.find(matchesRun);
      return previous &&
        (!next || compareRunStatusSnapshotRecency(next, previous) < 0)
        ? { items: [previous] }
        : snapshot;
    },
    enabled: (query) =>
      enabled &&
      !liveRunStatus &&
      Boolean(lookupRunId ?? query.state.data?.items.find(matchesRun)?.run_id),
    // Losing a live Run can mean the reconnect snapshot omitted a success.
    // Re-enable the exact lookup on that transition, even with cached active data.
    staleTime: (query) => {
      const cached = query.state.data?.items.find(matchesRun);
      return cached && cached.status !== "active" ? Infinity : 0;
    },
    refetchOnWindowFocus: false,
    refetchOnReconnect: true,
    retry: (count, error) =>
      count < 2 &&
      (error instanceof TeamHubTransportError ||
        (error instanceof TeamHubError && error.retryable)),
  });
  const cachedRunStatus = runStatusQuery.data?.items.find(matchesRun);
  const runStatus =
    liveRunStatus &&
    (!cachedRunStatus ||
      compareRunStatusSnapshotRecency(liveRunStatus, cachedRunStatus) >= 0)
      ? liveRunStatus
      : cachedRunStatus;
  useEffect(() => {
    if (liveRunStatus && runStatus === liveRunStatus) {
      // Keep the latest observed Run Status when a later snapshot drops a terminal
      // Run. Cancel a read that may have preceded its latest publication.
      void queryClient.cancelQueries({
        queryKey: runStatusQueryKey,
        exact: true,
      });
      queryClient.setQueryData(runStatusQueryKey, { items: [liveRunStatus] });
    }
  }, [queryClient, runStatusQueryKey, liveRunStatus, runStatus]);
  const runStatusId = runId ? (runStatus?.id ?? "") : inputRunStatusId;
  const syncRef =
    useRef<ReturnType<typeof createRuntimePresentationEventsSync>>(undefined);
  const query = useQuery({
    ...roomRuntimePresentationEventsQueryOptions(
      client,
      tenantId,
      roomId,
      runStatusId,
    ),
    // The revision coordinator owns the read, including the initial page.
    enabled: false,
    retry: false,
  });

  const currentRunId = runId ?? runStatus?.run_id;
  const viewedRunKey = `${roomId}:${actorId}:${runId ?? ""}:${inputRunStatusId}`;
  const selection = useRef<{
    key: string;
    ignoredActiveRunIds: Set<string>;
    lastFollowedRunId?: string;
  }>(undefined);
  const canFollow =
    (runStatus !== undefined && !isRunWorking(runStatus)) ||
    (!liveRunStatus && Boolean(runtimeStoppedEvent(query.data?.items)));
  useEffect(() => {
    if (!roomRuns) return;
    const otherActiveRuns = roomRuns.filter(
      (run) =>
        run.room_id === roomId &&
        run.agent.id === actorId &&
        run.status === "active" &&
        run.run_id !== currentRunId &&
        run.id !== inputRunStatusId,
    );
    if (selection.current?.key !== viewedRunKey) {
      // Opening history pins it against Runs already active at selection time.
      selection.current = {
        key: viewedRunKey,
        ignoredActiveRunIds: new Set(
          runStatus && isRunWorking(runStatus)
            ? []
            : otherActiveRuns.map((run) => run.run_id),
        ),
      };
    }
    if (!enabled || !actorId || !onFollowLiveRun || !canFollow) return;
    let candidate: TeamHubRunStatus | undefined;
    for (const run of otherActiveRuns) {
      if (
        run.replied ||
        selection.current.ignoredActiveRunIds.has(run.run_id) ||
        (runStatus &&
          Date.parse(run.created_at) < Date.parse(runStatus.created_at))
      )
        continue;
      if (!candidate || compareActiveRunStatusPriority(run, candidate) > 0)
        candidate = run;
    }
    if (!candidate || selection.current.lastFollowedRunId === candidate.run_id)
      return;
    selection.current.lastFollowedRunId = candidate.run_id;
    onFollowLiveRun({ runId: candidate.run_id, runStatusId: candidate.id });
  }, [
    actorId,
    canFollow,
    currentRunId,
    enabled,
    inputRunStatusId,
    onFollowLiveRun,
    roomId,
    roomRuns,
    runStatus,
    viewedRunKey,
  ]);

  const reconciliationQuery = useEffectEvent((signal: TeamHubEventSignal) => {
    if (liveRunStatus || (runStatus && runStatus.status !== "active")) return;
    if (signal.type !== "stream.resync") {
      // A Thread pin can outlive the conversation publishing its Room collection.
      if (roomRuns) return;
      if (signal.type === "room.resync") {
        if (signal.resync.room_id !== roomId) return;
      } else if (signal.type === "room.event") {
        const { room_id, payload } = signal.event;
        if (
          room_id !== roomId ||
          payload.kind !== "agent_run.status_changed" ||
          payload.run.run_id !==
            (lookupRunId ?? runStatus?.run_id ?? runStatusId)
        )
          return;
      } else {
        const { hint } = signal;
        if (
          hint.tenant_id !== tenantId ||
          hint.id !== roomId ||
          (hint.resource !== "room" && hint.resource !== "room-run-status")
        )
          return;
      }
    }
    if (runtimeStoppedEvent(query.data?.items)) return;
    return lookupRunId || runStatus?.run_id ? runStatusQuery : query;
  });
  useEffect(() => {
    if (!enabled || (!runId && !inputRunStatusId)) return;
    let pending: TeamHubEventSignal | undefined;
    let reading = false;
    let disposed = false;
    async function refresh(signal: TeamHubEventSignal) {
      let target = reconciliationQuery(signal);
      if (!target) return;
      pending = signal;
      if (reading) return;
      reading = true;
      // A hint arriving during the initial lookup needs a read that starts after it.
      if (target.isFetching) await target.refetch({ cancelRefetch: false });
      while (!disposed && pending) {
        target = reconciliationQuery(pending);
        pending = undefined;
        if (target) await target.refetch({ cancelRefetch: false });
      }
      reading = false;
    }
    const unsubscribe = events.subscribeSignals(
      (signal) => void refresh(signal),
    );
    return () => {
      disposed = true;
      unsubscribe();
    };
  }, [enabled, events, roomId, tenantId, actorId, runId, inputRunStatusId]);

  useEffect(() => {
    if (!enabled || !runStatusId) return;
    const sync = createRuntimePresentationEventsSync({
      client,
      queryClient,
      roomId,
      tenantId,
    });
    syncRef.current = sync;
    return () => {
      sync.dispose();
      syncRef.current = undefined;
    };
  }, [client, queryClient, roomId, tenantId, runStatusId, enabled]);
  useEffect(() => {
    if (enabled && runStatusId)
      syncRef.current?.request(runStatusId, runStatus?.revision ?? 0);
  }, [
    client,
    queryClient,
    roomId,
    tenantId,
    runStatusId,
    runStatus?.revision,
    enabled,
  ]);

  return {
    error:
      lookupRunId && !liveRunStatus
        ? (runStatusQuery.error ?? query.error)
        : query.error,
    items: query.data?.items ?? [],
    pending:
      (Boolean(lookupRunId) &&
        !liveRunStatus &&
        runStatusQuery.isLoading &&
        !query.data) ||
      (enabled && Boolean(runStatusId) && query.isPending),
    runStatus,
  };
}
