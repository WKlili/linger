import { startsMentionToken } from "@/features/teamhub/mention-boundary";
import {
  findTeamHubMessageTokenMatches,
  teamHubMentionTokenAliases,
  type TeamHubMessageDocumentReference,
  type TeamHubMessageSkillReference,
} from "@/features/teamhub/teamhub-message-content";
import type { TeamHubActorRef } from "@/features/teamhub/teamhub-types";
import { parseInternalRoomDocumentLink } from "@/features/rooms/files/document-detail-routes";

import type { MessageMentionQuery } from "./message-mentions";

export interface MessageDocumentOption {
  documentId: string;
  requiresRoomBinding?: boolean;
  name: string;
  tenantId?: string;
  updatedAt: string;
}

export function parseInternalDocumentLink(value: string, origin: string) {
  return parseInternalRoomDocumentLink(value, origin);
}

export interface MessageSkillOption {
  agent: TeamHubActorRef;
  description?: string;
  manifestVersion: string;
  name: string;
  skillId: string;
}

export type MessageSkillQuery = MessageMentionQuery & {
  agent: TeamHubActorRef;
};

export interface DocumentSearchEntry {
  document: MessageDocumentOption;
  searchText: string;
}

export interface SkillSearchEntry {
  searchText: string;
  skill: MessageSkillOption;
}

export function buildDocumentTokenMap(
  options: readonly MessageDocumentOption[],
): ReadonlyMap<string, string> {
  const labels = buildUniqueTokenLabels({
    fallback: "document",
    itemKey: (item) => item.documentId,
    itemName: (item) => item.name,
    items: options,
    separator: "_",
  });
  const tokens = new Map<string, string>();
  for (const [key, label] of labels) {
    tokens.set(key, `@${label}`);
  }
  return tokens;
}

export function buildSkillTokenMap(
  options: readonly MessageSkillOption[],
): ReadonlyMap<string, string> {
  const byAgent = new Map<string, MessageSkillOption[]>();
  for (const skill of options) {
    const group = byAgent.get(skill.agent.id);
    if (group) group.push(skill);
    else byAgent.set(skill.agent.id, [skill]);
  }
  const tokens = new Map<string, string>();
  for (const [agentId, agentSkills] of byAgent) {
    const labels = buildUniqueTokenLabels({
      fallback: "skill",
      itemKey: skillOptionKey,
      itemName: (item) => item.name.toLocaleLowerCase(),
      items: agentSkills,
      separator: "-",
    });
    for (const [key, label] of labels) {
      tokens.set(`${agentId}\u0000${key}`, `/${label}`);
    }
  }
  return tokens;
}

export function lookupSkillToken(
  tokenMap: ReadonlyMap<string, string>,
  skill: MessageSkillOption,
) {
  return tokenMap.get(skillTokenMapKey(skill)) ?? "/skill";
}

export function buildDocumentSearchIndex(
  options: readonly MessageDocumentOption[],
): DocumentSearchEntry[] {
  if (options.length === 0) return [];
  const tokenMap = buildDocumentTokenMap(options);
  return options.map((document) => ({
    document,
    searchText:
      `${document.name} ${tokenMap.get(document.documentId) ?? "@document"}`.toLocaleLowerCase(),
  }));
}

export function buildSkillSearchIndex(
  options: readonly MessageSkillOption[],
  tokenMap: ReadonlyMap<string, string> = buildSkillTokenMap(options),
): SkillSearchEntry[] {
  if (options.length === 0) return [];
  return options.map((skill) => ({
    searchText:
      `${skill.name} ${skill.skillId} ${lookupSkillToken(tokenMap, skill)}`.toLocaleLowerCase(),
    skill,
  }));
}

export function formatDocumentToken(
  document: MessageDocumentOption,
  options: readonly MessageDocumentOption[] = [document],
) {
  if (options.length === 1 && options[0]?.documentId === document.documentId) {
    return `@${normalizeTokenLabel(document.name, "document", "_")}`;
  }
  return buildDocumentTokenMap(options).get(document.documentId) ?? "@document";
}

export function formatSkillToken(
  skill: MessageSkillOption,
  options: readonly MessageSkillOption[] = [skill],
) {
  if (
    options.length === 1 &&
    skillTokenMapKey(options[0]!) === skillTokenMapKey(skill)
  ) {
    return `/${normalizeTokenLabel(skill.name.toLocaleLowerCase(), "skill", "-")}`;
  }
  const agentSkills = options.filter(
    (item) => item.agent.id === skill.agent.id,
  );
  const labels = buildUniqueTokenLabels({
    fallback: "skill",
    itemKey: skillOptionKey,
    itemName: (item) => item.name.toLocaleLowerCase(),
    items: agentSkills,
    separator: "-",
  });
  return `/${labels.get(skillOptionKey(skill)) ?? "skill"}`;
}

export function findMessageSkillQuery(
  body: string,
  cursor: number,
  mentions: TeamHubActorRef[],
): MessageSkillQuery | null {
  const boundedCursor = Math.max(0, Math.min(cursor, body.length));
  const beforeCursor = body.slice(0, boundedCursor);
  // The Skill token follows the same boundary as a Mention: a token starts at
  // the beginning, after punctuation, or after an unspaced script.
  const match = beforeCursor.match(/\/([\p{L}\p{N}_-]*)$/u);
  if (!match || !startsMentionToken(beforeCursor, match.index!)) return null;
  const query = match[1] ?? "";
  const start = match.index!;
  const agent = findNearestMentionedAgent(body.slice(0, start), mentions);
  if (!agent) return null;
  return {
    agent,
    end: boundedCursor,
    query,
    start,
  };
}

export function findDocumentCandidates(
  query: MessageMentionQuery | null,
  options: readonly MessageDocumentOption[],
  searchIndex?: readonly DocumentSearchEntry[],
) {
  if (!query || options.length === 0) return [];
  const normalized = query.query.toLocaleLowerCase();
  if (!normalized) return [...options];
  if (searchIndex) {
    const matched: MessageDocumentOption[] = [];
    for (const entry of searchIndex) {
      if (entry.searchText.includes(normalized)) {
        matched.push(entry.document);
      }
    }
    return matched;
  }
  const tokenMap = buildDocumentTokenMap(options);
  return options.filter((document) =>
    `${document.name} ${tokenMap.get(document.documentId) ?? "@document"}`
      .toLocaleLowerCase()
      .includes(normalized),
  );
}

export function findSkillCandidates(
  query: MessageSkillQuery | null,
  options: readonly MessageSkillOption[],
  searchIndex?: readonly SkillSearchEntry[],
) {
  if (!query || options.length === 0) return [];
  const normalized = query.query.toLocaleLowerCase();
  if (searchIndex) {
    const matched: MessageSkillOption[] = [];
    for (const entry of searchIndex) {
      if (
        entry.skill.agent.id === query.agent.id &&
        (!normalized || entry.searchText.includes(normalized))
      ) {
        matched.push(entry.skill);
      }
    }
    return matched;
  }
  const agentSkills = options.filter(
    (skill) => skill.agent.id === query.agent.id,
  );
  if (agentSkills.length === 0) return [];
  if (!normalized) return agentSkills;
  const tokenMap = buildSkillTokenMap(agentSkills);
  return agentSkills.filter((skill) =>
    `${skill.name} ${skill.skillId} ${lookupSkillToken(tokenMap, skill)}`
      .toLocaleLowerCase()
      .includes(normalized),
  );
}

export function replaceComposerToken(
  body: string,
  query: MessageMentionQuery,
  token: string,
) {
  const suffix = body.slice(query.end);
  const separator = !suffix || !/^[\s.,!?;:()[\]{}]/.test(suffix) ? " " : "";
  const replacement = `${token}${separator}`;
  return {
    body: `${body.slice(0, query.start)}${replacement}${suffix}`,
    cursor: query.start + replacement.length,
  };
}

export function activeDocumentReferences<
  T extends TeamHubMessageDocumentReference,
>(body: string, references: T[]) {
  return activeTokenReferences(body, references);
}

export function activeSkillReferences(
  body: string,
  references: TeamHubMessageSkillReference[],
  mentions: TeamHubActorRef[],
) {
  if (references.length === 0 || mentions.length === 0) return [];
  const actorsByToken = new Map(
    mentions.flatMap((actor) =>
      teamHubMentionTokenAliases(actor).map((token) => [token, actor] as const),
    ),
  );
  const referencesByTargetAndToken = new Map(
    references.map((reference) => [
      skillReferenceKey(reference.target, reference.token),
      reference,
    ]),
  );
  const activeReferences: TeamHubMessageSkillReference[] = [];
  const seen = new Set<string>();
  let activeAgentId: string | null = null;
  const tokens = new Set([
    ...actorsByToken.keys(),
    ...references.map((reference) => reference.token),
  ]);

  for (const match of findTeamHubMessageTokenMatches(body, tokens)) {
    const actor = actorsByToken.get(match.token);
    if (actor) {
      activeAgentId = actor.kind === "agent" ? actor.id : null;
      continue;
    }
    if (!activeAgentId) continue;
    const key = skillReferenceKey(activeAgentId, match.token);
    const reference = referencesByTargetAndToken.get(key);
    if (!reference || seen.has(key)) continue;
    activeReferences.push(reference);
    seen.add(key);
  }
  return activeReferences;
}

function activeTokenReferences<T extends { token: string }>(
  body: string,
  references: T[],
) {
  if (references.length === 0) return [];
  const byToken = new Map(
    references.map((reference) => [reference.token, reference]),
  );
  const ordered: T[] = [];
  for (const match of body.matchAll(/\S+/gu)) {
    const token = trimTokenPunctuation(match[0]);
    const reference = byToken.get(token);
    if (!reference) continue;
    ordered.push(reference);
    byToken.delete(token);
  }
  return ordered;
}

function findNearestMentionedAgent(body: string, mentions: TeamHubActorRef[]) {
  const actorsByToken = new Map(
    mentions.flatMap((actor) =>
      teamHubMentionTokenAliases(actor).map((token) => [token, actor] as const),
    ),
  );
  let nearestActor: TeamHubActorRef | null = null;
  for (const match of findTeamHubMessageTokenMatches(
    body,
    actorsByToken.keys(),
  )) {
    const actor = actorsByToken.get(match.token);
    if (actor) nearestActor = actor;
  }
  return nearestActor?.kind === "agent" ? nearestActor : null;
}

function skillReferenceKey(target: string, token: string) {
  return `${target}\u0000${token}`;
}

function trimTokenPunctuation(token: string) {
  return token.replace(/[.,!?;:()[\]{}]+$/, "");
}

function normalizeTokenLabel(
  value: string,
  fallback: string,
  separator: "-" | "_",
) {
  const normalized = value
    .trim()
    .replace(/^[@/]+/, "")
    .replace(/\s+/g, separator)
    .replace(/[^\p{L}\p{N}_-]+/gu, separator)
    // Strip either separator from the edges: names can carry '-' or '_'.
    .replace(/^[_-]+|[_-]+$/g, "");
  return normalized || fallback;
}

function buildUniqueTokenLabels<T>({
  fallback,
  itemKey,
  itemName,
  items,
  separator,
}: {
  fallback: string;
  itemKey: (item: T) => string;
  itemName: (item: T) => string;
  items: readonly T[];
  separator: "-" | "_";
}) {
  const used = new Set<string>();
  const nextSuffixByBase = new Map<string, number>();
  const labelsByKey = new Map<string, string>();
  // The catalog and a freshly resolved link can describe the same Document.
  // Only distinct identities compete for a label; the latest metadata wins.
  const uniqueItems = new Map<string, T>();
  for (const item of items) {
    uniqueItems.set(itemKey(item), item);
  }
  const ordered = [...uniqueItems.values()].sort((left, right) =>
    compareTokenKeys(itemKey(left), itemKey(right)),
  );
  for (const item of ordered) {
    const base = normalizeTokenLabel(itemName(item), fallback, separator);
    let label = base;
    if (used.has(label)) {
      let suffix = nextSuffixByBase.get(base) ?? 2;
      label = `${base}${separator}${suffix}`;
      while (used.has(label)) {
        suffix += 1;
        label = `${base}${separator}${suffix}`;
      }
      nextSuffixByBase.set(base, suffix + 1);
    }
    used.add(label);
    labelsByKey.set(itemKey(item), label);
  }
  return labelsByKey;
}

function skillOptionKey(skill: MessageSkillOption) {
  return `${skill.skillId}\u0000${skill.manifestVersion}`;
}

function skillTokenMapKey(skill: MessageSkillOption) {
  return `${skill.agent.id}\u0000${skillOptionKey(skill)}`;
}

function compareTokenKeys(left: string, right: string) {
  return left < right ? -1 : left > right ? 1 : 0;
}
