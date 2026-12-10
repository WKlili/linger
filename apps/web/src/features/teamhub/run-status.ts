import type { TeamHubRoomRunStatus, TeamHubRunStatus } from "./teamhub-types";

/** Keys a published Run status the way the Room UI tracks it. */
export function runStatusView(run: TeamHubRoomRunStatus): TeamHubRunStatus {
  return {
    id: run.run_id,
    run_id: run.run_id,
    room_id: run.room_id,
    agent: run.agent,
    status: run.status,
    replied: run.replied,
    revision: run.event_ordinal,
    ...(run.queued === undefined ? {} : { queued: run.queued }),
    ...(run.stop_reason === undefined ? {} : { stop_reason: run.stop_reason }),
    ...(run.visibility_kind === undefined
      ? {}
      : { visibility_kind: run.visibility_kind }),
    ...(run.queue_ahead === undefined ? {} : { queue_ahead: run.queue_ahead }),
    ...(run.visibility_title === undefined
      ? {}
      : { visibility_title: run.visibility_title }),
    ...(run.source_message_ids === undefined
      ? {}
      : { source_message_ids: run.source_message_ids }),
    created_at: run.created_at,
    updated_at: run.updated_at,
  };
}

/**
 * Whether the Agent of this Run is still working for the user. TeamHub owns
 * the answer: an active Run whose Agent has replied is no longer working even
 * while its native turn ends.
 */
export function isRunWorking(
  run: Pick<TeamHubRunStatus, "replied" | "status">,
): boolean {
  return run.status === "active" && !run.replied;
}

export function compareActiveRunStatusPriority(
  left: TeamHubRunStatus,
  right: TeamHubRunStatus,
) {
  if (Boolean(left.replied) !== Boolean(right.replied))
    return left.replied ? -1 : 1;
  if (Boolean(left.queued) !== Boolean(right.queued))
    return left.queued ? -1 : 1;
  return (
    Date.parse(left.created_at) - Date.parse(right.created_at) ||
    left.revision - right.revision ||
    left.updated_at.localeCompare(right.updated_at) ||
    left.id.localeCompare(right.id)
  );
}

export function compareRunStatusSnapshotRecency(
  left: TeamHubRunStatus,
  right: TeamHubRunStatus,
) {
  if (left.revision !== right.revision) return left.revision - right.revision;
  const updatedAtComparison = left.updated_at.localeCompare(right.updated_at);
  if (updatedAtComparison !== 0) return updatedAtComparison;
  return runStatusPhaseRank(left) - runStatusPhaseRank(right);
}

function runStatusPhaseRank(runStatus: TeamHubRunStatus) {
  if (runStatus.status !== "active") return 2;
  return !runStatus.queued ? 1 : 0;
}
