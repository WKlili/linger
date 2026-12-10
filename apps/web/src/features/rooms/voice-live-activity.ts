import type { TeamHubMessageVoiceLiveMeta } from "@/features/teamhub/teamhub-types";

/** Room broadcasts are shared. Only the session owner can read a direct turn. */
export function canViewVoiceLiveActivity(
  meta: TeamHubMessageVoiceLiveMeta,
  currentActorId: string | undefined,
): boolean {
  return Boolean(
    currentActorId &&
    meta.owner_actor_id === currentActorId &&
    meta.role === "reply" &&
    !meta.update,
  );
}
