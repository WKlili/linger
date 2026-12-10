import type {
  TeamHubMessage,
  TeamHubRunStatus,
} from "@/features/teamhub/teamhub-types";

import { canViewVoiceLiveActivity } from "../../voice-live-activity";

export interface AgentInfoActivityEntry {
  createdAt: string;
  runStatusId?: string;
  voiceSessionId?: string;
  missingPromptId?: string;
  voiceTurnId?: string;
  id: string;
  promptText: string;
}

export function agentInfoActivityEntries(
  messages: readonly TeamHubMessage[],
  options: {
    actorId: string;
    currentActorId?: string;
    runStatuses: readonly TeamHubRunStatus[];
  },
): AgentInfoActivityEntry[] {
  const messagesById = new Map(
    messages.map((message) => [message.id, message]),
  );
  const entries = new Map<string, AgentInfoActivityEntry>();
  const coveredRunIds = new Set<string>();

  for (const runStatus of options.runStatuses) {
    if (runStatus.agent.id !== options.actorId) continue;
    coveredRunIds.add(runStatus.run_id);

    const attributed = resolveRunPrompt(messages, messagesById, runStatus);
    if (!attributed) continue;
    const current = entries.get(attributed.key);
    if (
      current &&
      compareRecency(current.createdAt, current.id, runStatus) >= 0
    ) {
      continue;
    }
    entries.set(attributed.key, {
      createdAt: runStatus.created_at,
      runStatusId: runStatus.id,
      id: runStatus.id,
      promptText: attributed.promptText,
    });
  }

  for (const message of chronological(messages)) {
    if (message.author.kind !== "agent") continue;
    if (message.author.id !== options.actorId) continue;
    // Runtime handoffs and Room notices are not replies to anyone.
    if (message.message_kind !== "conversation") continue;

    const voiceLive = message.voice_live;
    if (voiceLive) {
      if (!canViewVoiceLiveActivity(voiceLive, options.currentActorId))
        continue;
      // TeamHub pairs one Human Message with one (session, turn). Keep the
      // key stable across pages and separate from Run and Message activity.
      const voiceKey = `voice:${voiceLive.voice_session_id}:${voiceLive.turn_id}`;
      if (entries.has(voiceKey)) continue;
      const promptId =
        voiceLive.human_message_id ?? message.reply_to_message_id;
      const prompt = promptId
        ? messagesById.get(promptId)
        : messages.find(
            (item) =>
              item.voice_live?.role === "human" &&
              item.voice_live.voice_session_id === voiceLive.voice_session_id &&
              item.voice_live.turn_id === voiceLive.turn_id,
          );
      entries.set(voiceKey, {
        ...(promptId && !prompt ? { missingPromptId: promptId } : {}),
        createdAt: message.created_at,
        id: voiceKey,
        promptText: prompt?.author.kind === "human" ? messageText(prompt) : "",
        voiceSessionId: voiceLive.voice_session_id,
        voiceTurnId: voiceLive.turn_id,
      });
      continue;
    }

    if (message.local_run_id && coveredRunIds.has(message.local_run_id)) {
      continue;
    }

    const prompt = promptForMessage(messages, messagesById, message);
    const promptText = messageText(prompt);
    if (!prompt || !promptText) continue;
    if (entries.has(prompt.id)) continue;
    entries.set(prompt.id, {
      createdAt: message.created_at,
      id: message.id,
      promptText,
    });
  }

  return [...entries.values()].sort(
    (left, right) =>
      right.createdAt.localeCompare(left.createdAt) ||
      right.id.localeCompare(left.id),
  );
}

function resolveRunPrompt(
  messages: readonly TeamHubMessage[],
  messagesById: Map<string, TeamHubMessage>,
  runStatus: TeamHubRunStatus,
): { key: string; promptText: string } | undefined {
  const sourceIds = runStatus.source_message_ids ?? [];
  if (sourceIds.length > 0) {
    let matchedHuman: TeamHubMessage | undefined;
    let matchedAny: TeamHubMessage | undefined;
    for (const sourceId of sourceIds) {
      const candidate = messagesById.get(sourceId);
      if (!candidate || !messageText(candidate)) continue;
      matchedAny = candidate;
      if (candidate.author.kind === "human") {
        matchedHuman = candidate;
      }
    }
    const chosen = matchedHuman ?? matchedAny;
    if (chosen) {
      return { key: chosen.id, promptText: messageText(chosen) };
    }
    const title = runStatus.visibility_title?.trim();
    if (title) {
      return { key: `run:${runStatus.id}`, promptText: title };
    }
    return undefined;
  }

  const title = runStatus.visibility_title?.trim();
  if (title) {
    return { key: `run:${runStatus.id}`, promptText: title };
  }

  // Legacy fallback when a Run has no explicit source_message_ids or title:
  // never misattribute it to a Voice Live spoken turn.
  const prompt = previousNonVoiceHumanMessage(messages, runStatus.created_at);
  const promptText = messageText(prompt);
  if (!prompt || !promptText) return undefined;
  return { key: prompt.id, promptText };
}

function promptForMessage(
  messages: readonly TeamHubMessage[],
  messagesById: Map<string, TeamHubMessage>,
  message: TeamHubMessage,
) {
  if (message.reply_to_message_id) {
    const replied = messagesById.get(message.reply_to_message_id);
    if (replied?.author.kind === "human") return replied;
  }
  return previousNonVoiceHumanMessage(messages, message.created_at);
}

function previousNonVoiceHumanMessage(
  messages: readonly TeamHubMessage[],
  before: string,
) {
  return chronological(messages)
    .filter(
      (message) =>
        message.author.kind === "human" &&
        message.message_kind === "conversation" &&
        !message.voice_live &&
        message.created_at.localeCompare(before) <= 0,
    )
    .at(-1);
}

function chronological(messages: readonly TeamHubMessage[]) {
  return [...messages].sort(
    (left, right) =>
      left.created_at.localeCompare(right.created_at) ||
      left.id.localeCompare(right.id),
  );
}

function messageText(message?: TeamHubMessage) {
  if (!message) return "";
  return message.raw_message.trim();
}

function compareRecency(
  createdAt: string,
  id: string,
  runStatus: TeamHubRunStatus,
) {
  const created = createdAt.localeCompare(runStatus.created_at);
  if (created !== 0) return created;
  return id.localeCompare(runStatus.id);
}
