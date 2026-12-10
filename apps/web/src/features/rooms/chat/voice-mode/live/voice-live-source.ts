import type { TeamHubVoiceLiveRuntimeEvent } from "@/features/teamhub/teamhub-types";

/** Source linkage for a background Task, Handoff, or Alert spoken update. */
export interface VoiceLiveLineSource {
  kind: "task" | "handoff" | "alert";
  taskId?: string;
  roomId?: string;
  messageId?: string;
  label?: string;
}

export function voiceLiveLineSource(
  entry: NonNullable<TeamHubVoiceLiveRuntimeEvent["sources"]>[number],
): VoiceLiveLineSource {
  return {
    kind: entry.source_kind,
    ...(entry.task_id ? { taskId: entry.task_id } : {}),
    ...(entry.source_room_id ? { roomId: entry.source_room_id } : {}),
    ...(entry.source_message_id ? { messageId: entry.source_message_id } : {}),
    ...(entry.source_label ? { label: entry.source_label } : {}),
  };
}

export interface VoiceLiveReplyLink {
  readonly kind: "message" | "task";
  readonly id: string;
  readonly label?: string;
}

export function voiceLiveSourceLinks(
  lineSources: readonly VoiceLiveLineSource[],
  messagesById: { has(id: string): boolean },
): VoiceLiveReplyLink[] {
  const linkedSources: VoiceLiveReplyLink[] = [];
  const seenLinks = new Set<string>();
  for (const entry of lineSources) {
    if (entry.messageId && messagesById.has(entry.messageId)) {
      const key = `message:${entry.messageId}`;
      if (!seenLinks.has(key)) {
        seenLinks.add(key);
        linkedSources.push({
          kind: "message",
          id: entry.messageId,
          ...(entry.label ? { label: entry.label } : {}),
        });
      }
      continue;
    }
    if (entry.taskId) {
      const key = `task:${entry.taskId}`;
      if (!seenLinks.has(key)) {
        seenLinks.add(key);
        linkedSources.push({
          kind: "task",
          id: entry.taskId,
          ...(entry.label ? { label: entry.label } : {}),
        });
      }
    }
  }
  return linkedSources;
}
