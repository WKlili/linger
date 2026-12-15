import { describe, expect, it } from "vitest";

import type { TeamHubActorRef } from "@/features/teamhub/teamhub-types";

import {
  buildDocumentSearchIndex,
  buildDocumentTokenMap,
  buildSkillSearchIndex,
  buildSkillTokenMap,
  findDocumentCandidates,
  findSkillCandidates,
  formatDocumentToken,
  formatSkillToken,
  lookupSkillToken,
  type MessageDocumentOption,
  type MessageSkillOption,
} from "./message-composer-references";
import {
  activeMessageMentions,
  findMessageMentionQuery,
} from "./message-mentions";

const codex: TeamHubActorRef = {
  display_name: "Codex",
  id: "actor-codex",
  kind: "agent",
  tenant_id: "tenant-1",
};
const claude: TeamHubActorRef = {
  display_name: "Claude Code",
  id: "actor-claude",
  kind: "agent",
  tenant_id: "tenant-1",
};

describe("activeMessageMentions", () => {
  it("matches exact structured tokens while preserving trailing punctuation", () => {
    expect(
      activeMessageMentions("Ask @Codex, then confirm with @Claude Code.", [
        codex,
        claude,
      ]),
    ).toEqual([codex, claude]);
  });

  it("does not infer one Actor from a longer plain-text token", () => {
    expect(activeMessageMentions("Ask @CodexExtra", [codex])).toEqual([]);
    expect(activeMessageMentions("Ask @Claude Codebase", [claude])).toEqual([]);
  });

  it("orders active Actors by their first occurrence in the final body", () => {
    expect(
      activeMessageMentions("Ask @Claude Code before @Codex", [codex, claude]),
    ).toEqual([claude, codex]);
  });
});

describe("findMessageMentionQuery", () => {
  it("starts a mention straight after an unspaced-script character", () => {
    const japanese = "\u8cc7\u6599\u3092\u78ba\u8a8d@\u5c71\u7530";
    expect(findMessageMentionQuery(japanese, japanese.length)).toEqual({
      end: japanese.length,
      query: "\u5c71\u7530",
      start: japanese.length - 3,
    });
    const chinese = "\u4f60\u597d@\u5f20\u4e09";
    expect(findMessageMentionQuery(chinese, chinese.length)).toEqual({
      end: chinese.length,
      query: "\u5f20\u4e09",
      start: 2,
    });
  });

  it("stays closed where the token matcher would refuse the mention", () => {
    // The message builder refuses a token after a slash or a second at-sign,
    // so the picker must not offer a person for those bodies either.
    for (const body of ["a/@", "x@@", "\u4f60\u597d/@"])
      expect(findMessageMentionQuery(body, body.length)).toBeNull();
  });

  it("keeps a Latin word's at-sign literal", () => {
    for (const body of ["alice@example", "user_1@", "2026@"])
      expect(findMessageMentionQuery(body, body.length)).toBeNull();
  });

  it("keeps spaced scripts and pasted combining marks literal", () => {
    // These scripts separate words with spaces, so `word@` is an address or a
    // handle there; an NFD vowel sign is part of the word before the at-sign.
    for (const body of [
      "\u0438\u0432\u0430\u043d@",
      "\u03b1\u03b2@",
      "\u0627\u0644\u064a@",
      "\u05e9\u05dc\u05d5\u05dd@",
      "cafe\u0301@",
    ])
      expect(findMessageMentionQuery(body, body.length)).toBeNull();
  });

  it("reads a CJK query after @ so unspaced Document titles are searchable", () => {
    const body = "みて @あい";
    const query = findMessageMentionQuery(body, body.length);
    expect(query).toEqual({ end: body.length, query: "あい", start: 3 });
    const candidates = findDocumentCandidates(query, [
      { documentId: "doc-cn", name: "あいうえお.md", updatedAt: "" },
      { documentId: "doc-en", name: "project-brief.md", updatedAt: "" },
    ]);
    expect(candidates.map((document) => document.documentId)).toEqual([
      "doc-cn",
    ]);
  });
});

describe("the Skill picker shares the mention boundary", () => {
  it("opens after an unspaced script and stays closed after a word", async () => {
    const { findMessageSkillQuery } =
      await import("./message-composer-references");
    const mentions = [{ kind: "agent", display_name: "Linger" }] as never;
    // The picker needs a Mentioned Agent before the slash, as it always has.
    const unspaced = "@Linger \u8cc7\u6599/";
    expect(
      findMessageSkillQuery(unspaced, unspaced.length, mentions),
    ).toMatchObject({ query: "" });
    for (const body of ["@Linger a/", "@Linger x//", "@Linger alice/"])
      expect(findMessageSkillQuery(body, body.length, mentions)).toBeNull();
  });
});

describe("the boundary covers the scripts that write without spaces", () => {
  it("opens after a prolonged sound mark and a decomposed voiced mark", () => {
    for (const body of [
      "\u30e1\u30f3\u30d0\u30fc@", // member + U+30FC
      "\u30ab\u3099@", // ka + combining voiced mark
      "\u3005@", // iteration mark, Script=Han but not Ideographic
    ])
      expect(findMessageMentionQuery(body, body.length)).not.toBeNull();
  });

  it("opens after punctuation, as the token matcher does", () => {
    for (const body of ["(@", "\u3001@"])
      expect(findMessageMentionQuery(body, body.length)).not.toBeNull();
  });
});

describe("a token after an astral character", () => {
  it("reads the whole character, not half of it", () => {
    // U+20BB7 is Ideographic, so a mention starts after it.
    const ideograph = "\u{20BB7}@";
    expect(findMessageMentionQuery(ideograph, ideograph.length)).not.toBeNull();
    // U+1D400 is a Latin mathematical letter, so the at-sign stays literal.
    const mathBold = "\u{1D400}@";
    expect(findMessageMentionQuery(mathBold, mathBold.length)).toBeNull();
  });
});

describe("precomputed document and skill token maps", () => {
  it("preserves exact suffix disambiguation when natural suffixes collide with duplicates", () => {
    const documents: MessageDocumentOption[] = [
      { documentId: "doc-01", name: "image_png_2", updatedAt: "" },
      { documentId: "doc-02", name: "image.png", updatedAt: "" },
      { documentId: "doc-03", name: "image.png", updatedAt: "" },
      { documentId: "doc-04", name: "image.png", updatedAt: "" },
      { documentId: "doc-05", name: "image_png_2", updatedAt: "" },
    ];
    const tokenMap = buildDocumentTokenMap(documents);
    expect(documents.map((doc) => tokenMap.get(doc.documentId))).toEqual([
      "@image_png_2",
      "@image_png",
      "@image_png_3",
      "@image_png_4",
      "@image_png_2_2",
    ]);
    expect(documents.map((doc) => formatDocumentToken(doc, documents))).toEqual(
      [
        "@image_png_2",
        "@image_png",
        "@image_png_3",
        "@image_png_4",
        "@image_png_2_2",
      ],
    );
  });

  it("strips the document separator from token edges and falls back on punctuation-only names", () => {
    const documents = [
      { documentId: "doc-a", name: "Launch plan!", updatedAt: "" },
      { documentId: "doc-b", name: "!!!", updatedAt: "" },
      { documentId: "doc-c", name: "review (draft)", updatedAt: "" },
      { documentId: "doc-d", name: "---", updatedAt: "" },
      { documentId: "doc-e", name: "- Launch plan!", updatedAt: "" },
    ];
    // The trailing punctuation becomes a trailing separator, which must not
    // survive into the token; a name with no letters at all falls back.
    expect(documents.map((doc) => formatDocumentToken(doc, documents))).toEqual(
      [
        "@Launch_plan",
        "@document",
        "@review__draft",
        "@document_2",
        "@Launch_plan_2",
      ],
    );
  });

  it("disambiguates skill tokens per Agent without cross-Agent collisions", () => {
    const skills: MessageSkillOption[] = [
      {
        agent: codex,
        manifestVersion: "1.0.0",
        name: "Review",
        skillId: "s-1",
      },
      {
        agent: codex,
        manifestVersion: "1.0.0",
        name: "Review",
        skillId: "s-2",
      },
      {
        agent: claude,
        manifestVersion: "1.0.0",
        name: "Review",
        skillId: "s-3",
      },
    ];
    const tokenMap = buildSkillTokenMap(skills);
    expect(skills.map((skill) => lookupSkillToken(tokenMap, skill))).toEqual([
      "/review",
      "/review-2",
      "/review",
    ]);
    expect(skills.map((skill) => formatSkillToken(skill, skills))).toEqual([
      "/review",
      "/review-2",
      "/review",
    ]);

    const skillIndex = buildSkillSearchIndex(skills, tokenMap);
    expect(
      findSkillCandidates(
        { agent: codex, end: 9, query: "review-2", start: 0 },
        skills,
        skillIndex,
      ).map((skill) => skill.skillId),
    ).toEqual(["s-2"]);
  });

  it("filters 500 duplicate-name documents in sub-linear-per-query time", () => {
    const documents: MessageDocumentOption[] = Array.from(
      { length: 500 },
      (_, index) => ({
        documentId: `doc-${String(index).padStart(4, "0")}`,
        name: "image.png",
        updatedAt: "2026-08-09T00:00:00Z",
      }),
    );

    const index = buildDocumentSearchIndex(documents);

    const emptyMatches = findDocumentCandidates(
      { end: 8, query: "nomatch", start: 0 },
      documents,
      index,
    );
    const exactSuffixMatches = findDocumentCandidates(
      { end: 14, query: "image_png_499", start: 0 },
      documents,
      index,
    );
    const allMatches = findDocumentCandidates(
      { end: 1, query: "", start: 0 },
      documents,
      index,
    );

    expect(emptyMatches).toEqual([]);
    expect(exactSuffixMatches.map((doc) => doc.documentId)).toEqual([
      "doc-0498",
    ]);
    expect(allMatches).toHaveLength(500);
  });
});
