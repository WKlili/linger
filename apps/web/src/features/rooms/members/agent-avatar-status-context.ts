import { createContext } from "react";
import type { TeamHubMessage } from "@/features/teamhub/teamhub-types";
import type { AgentLiveActivity } from "./agent-live-activities";

export interface AgentAvatarStatus {
  status: string;
  activities: readonly AgentLiveActivity[];
}
export const AgentAvatarStatusContext = createContext<{
  currentActorId?: string;
  onOpenProfile: (actorId: string) => void;
  onOpenActivityLog?: (actorId: string, message?: TeamHubMessage) => void;
  statuses: ReadonlyMap<string, AgentAvatarStatus>;
}>({
  onOpenProfile: () => undefined,
  statuses: new Map(),
});
