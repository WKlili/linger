import { describe, expect, it } from "vitest";
import {
  buildCompactionSummaryInput,
  compactToolResultForHistory,
  CONVERSATION_SUMMARY_PREFIX,
  countUnsummarizedMessages,
  DEFAULT_CONTEXT_COMPACTION_CONFIG,
  estimateTextTokens,
  formatConversationSummaryMessage,
  resolveContextCompactionConfig,
  selectCompactionSplitIndex,
  trimHistoryToHardTokenCeiling,
  type CompactionMessage,
} from "./cascaded-context-summarizer.js";
import {
  CascadedLlmController,
  type ConversationMessage,
} from "./cascaded-live-llm.js";
import type {
  CascadedLlmStreamEvent,
  CascadedLlmTurnInput,
} from "./cascaded-llm.js";

function createDeferred<T = void>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

async function flushMicrotasks(turns = 8): Promise<void> {
  for (let i = 0; i < turns; i += 1) {
    await Promise.resolve();
  }
}

describe("cascaded-context-summarizer helpers", () => {
  it("estimates non-ASCII scripts more densely than ASCII text", () => {
    const ascii = "hello world test ".repeat(10); // 170 chars
    const cjk = "\u4f60\u597d\u4e16\u754c\u6d4b\u8bd5".repeat(20); // 120 chars
    expect(estimateTextTokens(ascii)).toBeGreaterThanOrEqual(40);
    expect(estimateTextTokens(ascii)).toBeLessThanOrEqual(50);
    expect(estimateTextTokens(cjk)).toBeGreaterThan(estimateTextTokens(ascii));
  });

  it("bounds oversized tool results while leaving normal results untouched", () => {
    const small = '[tool_result call_id=c1]\n{"ok":true}';
    expect(compactToolResultForHistory(small, 2_400)).toBe(small);

    const huge = `[tool_result call_id=c2]\n${"x".repeat(5_000)}`;
    const compacted = compactToolResultForHistory(huge, 400);
    expect(compacted.length).toBeLessThanOrEqual(400);
    expect(compacted.startsWith("[tool_result call_id=c2]")).toBe(true);
    expect(compacted).toContain("[tool output truncated for history]");
  });

  it("protects trailing tool-result exchanges including opening speech when selecting a split boundary", () => {
    const history: CompactionMessage[] = [
      { role: "user", text: "turn 1" },
      { role: "assistant", text: "reply 1" },
      { role: "user", text: "turn 2" },
      { role: "assistant", text: "reply 2" },
      { role: "user", text: "check mail" },
      { role: "assistant", text: "Let me check your inbox." },
      { role: "system", text: '[tool_result call_id=c1]\n{"emails":[]}' },
      { role: "assistant", text: "No new mail." },
      { role: "user", text: "thanks" },
    ];
    // Landing on final assistant (keep 2) or directly on [tool_result] (keep 3)
    // must walk back past the tool result, opening assistant, and triggering user turn.
    expect(selectCompactionSplitIndex(history, 2)).toBe(4);
    expect(selectCompactionSplitIndex(history, 3)).toBe(4);
    expect(countUnsummarizedMessages(history)).toBe(9);
  });

  it("does not re-summarize a lone existing summary message", () => {
    const history: CompactionMessage[] = [
      {
        role: "system",
        text: `${CONVERSATION_SUMMARY_PREFIX}Prior summary.`,
      },
      { role: "user", text: "u1" },
      { role: "assistant", text: "a1" },
    ];
    expect(selectCompactionSplitIndex(history, 2)).toBe(0);
    expect(countUnsummarizedMessages(history)).toBe(2);
  });

  it("formats and caps summary text cleanly", () => {
    const formatted = formatConversationSummaryMessage(
      `Line one.\n\n\n\n${"a".repeat(500)}`,
      120,
    );
    expect(formatted.startsWith(CONVERSATION_SUMMARY_PREFIX)).toBe(true);
    expect(formatted.length).toBeLessThanOrEqual(
      CONVERSATION_SUMMARY_PREFIX.length + 120,
    );
    expect(formatted.endsWith("...")).toBe(true);
  });

  it("trims oldest non-summary entries when hitting hard token ceiling", () => {
    const history: CompactionMessage[] = [
      {
        role: "system",
        text: `${CONVERSATION_SUMMARY_PREFIX}Key facts kept.`,
      },
      { role: "user", text: "x".repeat(4_000) },
      { role: "assistant", text: "y".repeat(4_000) },
      { role: "user", text: "recent question" },
      { role: "assistant", text: "recent answer" },
    ];
    const trimmed = trimHistoryToHardTokenCeiling(history, 500, 2);
    expect(trimmed).toBe(true);
    expect(history[0]?.text).toContain("Key facts kept.");
    expect(history.at(-1)?.text).toBe("recent answer");
    expect(history.length).toBe(3);
  });

  it("builds bounded compaction input text", () => {
    const text = buildCompactionSummaryInput([
      { role: "user", text: "a".repeat(5_000) },
      { role: "assistant", text: "done" },
    ]);
    expect(text).toContain("USER: ");
    expect(text).toContain("ASSISTANT: done");
    expect(text.length).toBeLessThan(4_300);
  });

  it("scales compaction thresholds dynamically from contextWindow while honoring explicit overrides", () => {
    expect(resolveContextCompactionConfig()).toEqual(
      DEFAULT_CONTEXT_COMPACTION_CONFIG,
    );
    expect(resolveContextCompactionConfig({ contextWindow: 0 })).toMatchObject({
      maxContextTokens: 12_000,
      hardMaxHistoryTokens: 24_000,
    });
    expect(
      resolveContextCompactionConfig({ contextWindow: 16_384 }),
    ).toMatchObject({
      maxContextTokens: 12_000,
      hardMaxHistoryTokens: 24_000,
    });
    expect(
      resolveContextCompactionConfig({ contextWindow: 65_536 }),
    ).toMatchObject({
      maxContextTokens: 32_768,
      hardMaxHistoryTokens: 49_152,
    });
    expect(
      resolveContextCompactionConfig({ contextWindow: 256_000 }),
    ).toMatchObject({
      maxContextTokens: 64_000,
      hardMaxHistoryTokens: 96_000,
    });
    expect(
      resolveContextCompactionConfig({
        contextWindow: 128_000,
        maxContextTokens: 18_000,
        hardMaxHistoryTokens: 36_000,
      }),
    ).toMatchObject({
      maxContextTokens: 18_000,
      hardMaxHistoryTokens: 36_000,
    });
  });
});

describe("CascadedLlmController async watermark compaction", () => {
  it("runs async summarization after watermark, rotates session epoch, and preserves messages added while summarizing", async () => {
    const calls: CascadedLlmTurnInput[] = [];
    const summaryGate = createDeferred<void>();
    let summaryCallCount = 0;

    const controller = new CascadedLlmController({
      sessionId: "vs_compact_1",
      connectionId: "conn_1",
      instructions: "Base prompt.",
      warmUpLlm: false,
      setup: {
        instructions: "Base prompt.",
        tenantId: "tenant_1",
        ownerActorId: "actor_1",
        history: [],
        tools: [
          {
            name: "search_mail",
            description: "Search mail.",
            parameters: { type: "object", properties: {} },
          },
        ],
      },
      contextCompaction: {
        maxContextTokens: 1_000,
        minConversationTokensBeforeCompaction: 250,
        maxUnsummarizedMessages: 6,
        minRecentMessagesToKeep: 3,
      },
      llmStream: async function* (
        input: CascadedLlmTurnInput,
      ): AsyncIterable<CascadedLlmStreamEvent> {
        calls.push(input);
        if (input.turnKey.includes(":summary:")) {
          summaryCallCount += 1;
          expect(input.tools).toEqual([]);
          expect(input.purpose).toBe("summary");
          expect(input.sessionKey).toBe(
            "voice-live-summary:vs_compact_1:conn_1:1",
          );
          await summaryGate.promise;
          yield {
            type: "delta",
            text: "User asked about Q4 launch and Lisa's budget email.",
          };
          yield { type: "done", statefulSession: false };
          return;
        }
        yield { type: "delta", text: "Short reply." };
        yield {
          type: "done",
          statefulSession: true,
          sessionInstanceId: `inst_${input.sessionKey}`,
        };
      },
    });

    async function runTurn(userText: string, turnId: string) {
      const entry: ConversationMessage = { role: "user", text: userText };
      controller.pushHistory(entry);
      const abort = new AbortController();
      const prepared = await controller.prepareTurnStream({
        buildInput: () =>
          controller.formatTurnInput({ deltaLines: [`USER: ${userText}`] }),
        turnId,
        signal: abort.signal,
        isStillCurrent: () => true,
        onLlmStarted: () => undefined,
      });
      expect(prepared).toBeDefined();
      await controller.consumeTurnStream({
        prepared: prepared!,
        turnId,
        buildInput: () =>
          controller.formatTurnInput({ deltaLines: [`USER: ${userText}`] }),
        allowTools: true,
        afterTool: false,
        signal: abort.signal,
        isActive: () => true,
        canStartCompaction: () => true,
        onFirstToken: () => undefined,
        onSpeechDelta: () => undefined,
        onToolCalls: () => undefined,
        onProviderError: () => undefined,
        onLlmCompleted: () => undefined,
        onFlushSpeech: () => undefined,
        onFinally: () => undefined,
      });
      controller.pushHistory({ role: "assistant", text: "Short reply." });
    }

    // Turns 1-3 stay append-only on epoch 0.
    await runTurn("First message about Q4 launch", "turn_1");
    await runTurn("Second message about Lisa budget", "turn_2");
    await runTurn("Third message checking progress", "turn_3");
    expect(summaryCallCount).toBe(0);
    expect(calls.every((c) => c.sessionKey?.endsWith(":0"))).toBe(true);

    // Turn 4 reaches 7 messages (>= maxUnsummarizedMessages=6), triggering
    // background summarization while TTS would still be playing.
    await runTurn("Fourth message asking next steps", "turn_4");
    await flushMicrotasks();
    expect(summaryCallCount).toBe(1);

    // Push an extra message (simulating TTS finalizing Turn 4's assistant reply
    // or a note arriving) BEFORE the background summary resolves.
    controller.pushHistory({
      role: "system",
      text: "Post-summary-start context note.",
    });

    // Release the background summary: it should atomically compact only the
    // snapshotted older prefix and rotate session epoch 0 -> 1.
    summaryGate.resolve();
    await flushMicrotasks();
    expect(controller.isSeeded).toBe(false);

    // Turn 5 re-seeds once on epoch 1 with [Conversation summary] + recent
    // messages + the message pushed while summarization was running.
    await runTurn("Fifth message after compaction", "turn_5");
    const turn5Call = calls.at(-1)!;
    expect(turn5Call.sessionKey).toContain(":1");
    expect(turn5Call.input).toContain("[Conversation summary]");
    expect(turn5Call.input).toContain(
      "User asked about Q4 launch and Lisa's budget email.",
    );
    expect(turn5Call.input).toContain("Fourth message asking next steps");
    expect(turn5Call.input).toContain("Post-summary-start context note.");
    expect(turn5Call.input).toContain("Fifth message after compaction");
    expect(turn5Call.input).not.toContain("First message about Q4 launch");
  });

  it("aborts in-flight background compaction immediately when a new user turn starts", async () => {
    let summarySignal: AbortSignal | undefined;
    let summaryCalls = 0;

    const controller = new CascadedLlmController({
      sessionId: "vs_compact_abort",
      connectionId: "conn_1",
      instructions: "Base prompt.",
      warmUpLlm: false,
      setup: {
        instructions: "Base prompt.",
        tenantId: "tenant_1",
        ownerActorId: "actor_1",
        history: [
          { role: "user", text: "u1" },
          { role: "assistant", text: "a1" },
          { role: "user", text: "u2" },
          { role: "assistant", text: "a2" },
          { role: "user", text: "u3" },
          { role: "assistant", text: "a3" },
        ],
        tools: [],
      },
      contextCompaction: {
        maxContextTokens: 1_000,
        minConversationTokensBeforeCompaction: 250,
        maxUnsummarizedMessages: 6,
        minRecentMessagesToKeep: 3,
      },
      llmStream: async function* (
        input: CascadedLlmTurnInput,
      ): AsyncIterable<CascadedLlmStreamEvent> {
        if (input.turnKey.includes(":summary:")) {
          summaryCalls += 1;
          summarySignal = input.signal;
          await new Promise<void>((resolve) => {
            if (input.signal.aborted) {
              resolve();
              return;
            }
            input.signal.addEventListener("abort", () => resolve(), {
              once: true,
            });
          });
          return;
        }
        yield { type: "delta", text: "Ok." };
        yield {
          type: "done",
          statefulSession: true,
          sessionInstanceId: "inst_0",
        };
      },
    });

    // Turn 1 triggers background compaction.
    controller.pushHistory({ role: "user", text: "u4" });
    const abort1 = new AbortController();
    const prep1 = await controller.prepareTurnStream({
      buildInput: () =>
        controller.formatTurnInput({ deltaLines: ["USER: u4"] }),
      turnId: "turn_1",
      signal: abort1.signal,
      isStillCurrent: () => true,
      onLlmStarted: () => undefined,
    });
    await controller.consumeTurnStream({
      prepared: prep1!,
      turnId: "turn_1",
      buildInput: () =>
        controller.formatTurnInput({ deltaLines: ["USER: u4"] }),
      allowTools: false,
      afterTool: false,
      signal: abort1.signal,
      isActive: () => true,
      onFirstToken: () => undefined,
      onSpeechDelta: () => undefined,
      onToolCalls: () => undefined,
      onProviderError: () => undefined,
      onLlmCompleted: () => undefined,
      onFlushSpeech: () => undefined,
      onFinally: () => undefined,
    });
    await flushMicrotasks();
    expect(summaryCalls).toBe(1);
    expect(summarySignal?.aborted).toBe(false);

    // User immediately speaks Turn 2: prepareTurnStream aborts in-flight
    // compaction synchronously so Turn 2 never queues behind it.
    controller.pushHistory({ role: "user", text: "u5" });
    const abort2 = new AbortController();
    const prep2 = await controller.prepareTurnStream({
      buildInput: () =>
        controller.formatTurnInput({ deltaLines: ["USER: u5"] }),
      turnId: "turn_2",
      signal: abort2.signal,
      isStillCurrent: () => true,
      onLlmStarted: () => undefined,
    });
    expect(prep2).toBeDefined();
    expect(summarySignal?.aborted).toBe(true);
    // Session remained seeded because compaction was preempted before commit.
    expect(controller.isSeeded).toBe(true);
  });

  it("backs off for cooldown turns after a failed summary without breaking live turns", async () => {
    let summaryAttempts = 0;

    const controller = new CascadedLlmController({
      sessionId: "vs_compact_err",
      connectionId: "conn_1",
      instructions: "Base prompt.",
      warmUpLlm: false,
      setup: {
        instructions: "Base prompt.",
        tenantId: "tenant_1",
        ownerActorId: "actor_1",
        history: [
          { role: "user", text: "u1" },
          { role: "assistant", text: "a1" },
          { role: "user", text: "u2" },
          { role: "assistant", text: "a2" },
          { role: "user", text: "u3" },
          { role: "assistant", text: "a3" },
        ],
        tools: [],
      },
      contextCompaction: {
        maxContextTokens: 1_000,
        minConversationTokensBeforeCompaction: 250,
        maxUnsummarizedMessages: 6,
        minRecentMessagesToKeep: 3,
      },
      llmStream: async function* (
        input: CascadedLlmTurnInput,
      ): AsyncIterable<CascadedLlmStreamEvent> {
        if (input.turnKey.includes(":summary:")) {
          summaryAttempts += 1;
          yield {
            type: "error",
            code: "model_unavailable",
            message: "temporary failure",
          };
          return;
        }
        yield { type: "delta", text: "Reply." };
        yield { type: "done", statefulSession: true, sessionInstanceId: "i1" };
      },
    });

    async function completeTurn(label: string) {
      controller.pushHistory({ role: "user", text: label });
      const abort = new AbortController();
      const prep = await controller.prepareTurnStream({
        buildInput: () =>
          controller.formatTurnInput({ deltaLines: [`USER: ${label}`] }),
        turnId: label,
        signal: abort.signal,
        isStillCurrent: () => true,
        onLlmStarted: () => undefined,
      });
      await controller.consumeTurnStream({
        prepared: prep!,
        turnId: label,
        buildInput: () =>
          controller.formatTurnInput({ deltaLines: [`USER: ${label}`] }),
        allowTools: false,
        afterTool: false,
        signal: abort.signal,
        isActive: () => true,
        onFirstToken: () => undefined,
        onSpeechDelta: () => undefined,
        onToolCalls: () => undefined,
        onProviderError: () => undefined,
        onLlmCompleted: () => undefined,
        onFlushSpeech: () => undefined,
        onFinally: () => undefined,
      });
      await flushMicrotasks();
    }

    await completeTurn("t1");
    expect(summaryAttempts).toBe(1);
    // Next 2 turns stay in failure cooldown.
    await completeTurn("t2");
    await completeTurn("t3");
    expect(summaryAttempts).toBe(1);
    // 3rd turn after failure retries cleanly.
    await completeTurn("t4");
    expect(summaryAttempts).toBe(2);
  });

  it("delivers full raw tool output on non-seeded and session_stale-retried afterTool turns, then compacts history afterward", async () => {
    const hugeMarker = "TRAILING_DOC_MARKER_XYZ";
    const hugeToolSummary = `[tool_result call_id=c_doc]\n${"A".repeat(3_000)}${hugeMarker}`;
    const observedInputs: string[] = [];

    // 1) Non-seeded (stateless) afterTool turn sees full output, then history compacts.
    const statelessController = new CascadedLlmController({
      sessionId: "vs_aftertool_stateless",
      connectionId: "conn_1",
      instructions: "Base prompt.",
      warmUpLlm: false,
      setup: {
        instructions: "Base prompt.",
        tenantId: "tenant_1",
        ownerActorId: "actor_1",
        history: [{ role: "user", text: "Read the document." }],
        tools: [],
      },
      contextCompaction: { maxHistoryToolResultChars: 400 },
      llmStream: async function* (input) {
        observedInputs.push(input.input);
        yield { type: "delta", text: "Read it." };
        yield { type: "done", statefulSession: false };
      },
    });

    statelessController.pushToolResultHistory(hugeToolSummary);
    const abort1 = new AbortController();
    const prep1 = await statelessController.prepareTurnStream({
      buildInput: () =>
        statelessController.formatTurnInput({
          deltaLines: [`SYSTEM: ${hugeToolSummary}`],
          afterTool: true,
        }),
      turnId: "turn_after_1",
      signal: abort1.signal,
      isStillCurrent: () => true,
      onLlmStarted: () => undefined,
    });
    await statelessController.consumeTurnStream({
      prepared: prep1!,
      turnId: "turn_after_1",
      buildInput: () =>
        statelessController.formatTurnInput({
          deltaLines: [`SYSTEM: ${hugeToolSummary}`],
          afterTool: true,
        }),
      allowTools: true,
      afterTool: true,
      signal: abort1.signal,
      isActive: () => true,
      onFirstToken: () => undefined,
      onSpeechDelta: () => undefined,
      onToolCalls: () => undefined,
      onProviderError: () => undefined,
      onLlmCompleted: () => undefined,
      onFlushSpeech: () => undefined,
      onFinally: () => undefined,
    });
    expect(observedInputs[0]).toContain(hugeMarker);
    // Subsequent history formatting sees the compacted tool result.
    const nextPrompt = statelessController.formatConversationInput().input;
    expect(nextPrompt).not.toContain(hugeMarker);
    expect(nextPrompt).toContain("[tool output truncated for history]");

    // 2) Stateful afterTool turn hitting session_stale reseed still sees full output.
    const staleInputs: string[] = [];
    let staleAttempt = 0;
    const statefulController = new CascadedLlmController({
      sessionId: "vs_aftertool_stale",
      connectionId: "conn_1",
      instructions: "Base prompt.",
      warmUpLlm: false,
      setup: {
        instructions: "Base prompt.",
        tenantId: "tenant_1",
        ownerActorId: "actor_1",
        history: [],
        tools: [],
      },
      contextCompaction: { maxHistoryToolResultChars: 400 },
      llmStream: async function* (input) {
        staleInputs.push(input.input);
        staleAttempt += 1;
        if (staleAttempt === 1) {
          yield { type: "delta", text: "Checking." };
          yield {
            type: "done",
            statefulSession: true,
            sessionInstanceId: "inst_1",
          };
          return;
        }
        if (staleAttempt === 2) {
          yield {
            type: "error",
            code: "session_stale",
            message: "session reset",
          };
          return;
        }
        yield { type: "delta", text: "Found marker." };
        yield {
          type: "done",
          statefulSession: true,
          sessionInstanceId: "inst_2",
        };
      },
    });
    // Seed session first.
    statefulController.pushHistory({ role: "user", text: "Open doc." });
    const seedAbort = new AbortController();
    const seedPrep = await statefulController.prepareTurnStream({
      buildInput: () =>
        statefulController.formatTurnInput({ deltaLines: ["USER: Open doc."] }),
      turnId: "turn_seed",
      signal: seedAbort.signal,
      isStillCurrent: () => true,
      onLlmStarted: () => undefined,
    });
    await statefulController.consumeTurnStream({
      prepared: seedPrep!,
      turnId: "turn_seed",
      buildInput: () =>
        statefulController.formatTurnInput({ deltaLines: ["USER: Open doc."] }),
      allowTools: true,
      afterTool: false,
      signal: seedAbort.signal,
      isActive: () => true,
      onFirstToken: () => undefined,
      onSpeechDelta: () => undefined,
      onToolCalls: () => undefined,
      onProviderError: () => undefined,
      onLlmCompleted: () => undefined,
      onFlushSpeech: () => undefined,
      onFinally: () => undefined,
    });
    expect(statefulController.isSeeded).toBe(true);

    // Push full tool result, hit session_stale on delta turn -> :reseed must see hugeMarker!
    statefulController.pushToolResultHistory(hugeToolSummary);
    const staleAbort = new AbortController();
    const stalePrep = await statefulController.prepareTurnStream({
      buildInput: () =>
        statefulController.formatTurnInput({
          deltaLines: [`SYSTEM: ${hugeToolSummary}`],
          afterTool: true,
        }),
      turnId: "turn_after_stale",
      signal: staleAbort.signal,
      isStillCurrent: () => true,
      onLlmStarted: () => undefined,
    });
    await statefulController.consumeTurnStream({
      prepared: stalePrep!,
      turnId: "turn_after_stale",
      buildInput: () =>
        statefulController.formatTurnInput({
          deltaLines: [`SYSTEM: ${hugeToolSummary}`],
          afterTool: true,
        }),
      allowTools: true,
      afterTool: true,
      signal: staleAbort.signal,
      isActive: () => true,
      onFirstToken: () => undefined,
      onSpeechDelta: () => undefined,
      onToolCalls: () => undefined,
      onProviderError: () => undefined,
      onLlmCompleted: () => undefined,
      onFlushSpeech: () => undefined,
      onFinally: () => undefined,
    });
    expect(staleInputs[2]).toContain(hugeMarker);
    expect(statefulController.formatConversationInput().input).not.toContain(
      hugeMarker,
    );
  });

  it("rotates stateful resident session when hard token ceiling fallback triggers", async () => {
    const controller = new CascadedLlmController({
      sessionId: "vs_hard_ceiling",
      connectionId: "conn_1",
      instructions: "Base.",
      warmUpLlm: false,
      setup: {
        instructions: "Base.",
        tenantId: "tenant_1",
        ownerActorId: "actor_1",
        history: [],
        tools: [],
      },
      contextCompaction: {
        maxContextTokens: 1_000,
        minConversationTokensBeforeCompaction: 250,
        maxUnsummarizedMessages: 4,
        minRecentMessagesToKeep: 2,
        hardMaxHistoryTokens: 2_000,
      },
      llmStream: async function* (input) {
        if (input.turnKey.includes(":summary:")) {
          yield { type: "error", code: "failed", message: "down" };
          return;
        }
        yield { type: "delta", text: "Ok." };
        yield {
          type: "done",
          statefulSession: true,
          sessionInstanceId: "inst_1",
        };
      },
    });

    // Seed session.
    controller.pushHistory({ role: "user", text: "hi" });
    const a1 = new AbortController();
    const p1 = await controller.prepareTurnStream({
      buildInput: () =>
        controller.formatTurnInput({ deltaLines: ["USER: hi"] }),
      turnId: "t1",
      signal: a1.signal,
      isStillCurrent: () => true,
      onLlmStarted: () => undefined,
    });
    await controller.consumeTurnStream({
      prepared: p1!,
      turnId: "t1",
      buildInput: () =>
        controller.formatTurnInput({ deltaLines: ["USER: hi"] }),
      allowTools: false,
      afterTool: false,
      signal: a1.signal,
      isActive: () => true,
      onFirstToken: () => undefined,
      onSpeechDelta: () => undefined,
      onToolCalls: () => undefined,
      onProviderError: () => undefined,
      onLlmCompleted: () => undefined,
      onFlushSpeech: () => undefined,
      onFinally: () => undefined,
    });
    expect(controller.isSeeded).toBe(true);

    // Pushing huge messages past hardMaxHistoryTokens=2_000 must trim AND rotate session.
    controller.pushHistory({ role: "user", text: "x".repeat(4_000) });
    controller.pushHistory({ role: "assistant", text: "y".repeat(4_000) });
    controller.pushHistory({ role: "user", text: "z".repeat(4_000) });
    expect(controller.isSeeded).toBe(false);
  });

  it("avoids every-turn compaction thrashing when kept recent messages alone exceed token watermark", async () => {
    const calls: CascadedLlmTurnInput[] = [];
    let summaryCallCount = 0;

    const controller = new CascadedLlmController({
      sessionId: "vs_compact_no_thrash",
      connectionId: "conn_1",
      instructions: "Base prompt.",
      warmUpLlm: false,
      setup: {
        instructions: "Base prompt.",
        tenantId: "tenant_1",
        ownerActorId: "actor_1",
        history: [
          { role: "user", text: "old context ".repeat(300) },
          { role: "assistant", text: "old answer ".repeat(300) },
          { role: "user", text: "short bridge 1" },
          { role: "assistant", text: "short bridge 2" },
          { role: "user", text: "short bridge 3" },
        ],
        tools: [],
      },
      contextCompaction: {
        maxContextTokens: 1_500,
        minConversationTokensBeforeCompaction: 800,
        maxUnsummarizedMessages: 16,
        minRecentMessagesToKeep: 4,
        hardMaxHistoryTokens: 24_000,
      },
      llmStream: async function* (input) {
        calls.push(input);
        if (input.turnKey.includes(":summary:")) {
          summaryCallCount += 1;
          yield { type: "delta", text: "Compact summary of older turns." };
          yield { type: "done", statefulSession: false };
          return;
        }
        yield { type: "delta", text: "Short reply." };
        yield {
          type: "done",
          statefulSession: true,
          sessionInstanceId: `inst_${input.sessionKey}`,
        };
      },
    });

    async function completeTurn(text: string, turnId: string) {
      controller.pushHistory({ role: "user", text });
      const abort = new AbortController();
      const prep = await controller.prepareTurnStream({
        buildInput: () =>
          controller.formatTurnInput({ deltaLines: [`USER: ${text}`] }),
        turnId,
        signal: abort.signal,
        isStillCurrent: () => true,
        onLlmStarted: () => undefined,
      });
      await controller.consumeTurnStream({
        prepared: prep!,
        turnId,
        buildInput: () =>
          controller.formatTurnInput({ deltaLines: [`USER: ${text}`] }),
        allowTools: false,
        afterTool: false,
        signal: abort.signal,
        isActive: () => true,
        canStartCompaction: () => true,
        onFirstToken: () => undefined,
        onSpeechDelta: () => undefined,
        onToolCalls: () => undefined,
        onProviderError: () => undefined,
        onLlmCompleted: () => undefined,
        onFlushSpeech: () => undefined,
        onFinally: () => undefined,
      });
      controller.pushHistory({ role: "assistant", text: "Short reply." });
      await flushMicrotasks();
    }

    // Turn 1 compacts the genuinely large older prefix once (epoch 0 -> 1).
    await completeTurn("Turn 1 question", "turn_1");
    expect(summaryCallCount).toBe(1);
    expect(controller.isSeeded).toBe(false);

    // Turns 2-3 are inside post-success cooldown; Turn 3 adds a heavy message
    // that stays inside the kept recent tail on Turn 4 (after cooldown expires),
    // while the newly compactable non-summary prefix stays tiny.
    await completeTurn("Turn 2 short follow-up", "turn_2");
    await completeTurn("heavy recent detail ".repeat(400), "turn_3");
    await completeTurn("Turn 4 short follow-up", "turn_4");
    expect(summaryCallCount).toBe(1);
    const liveCalls = calls.filter((c) => !c.turnKey.includes(":summary:"));
    expect(liveCalls.slice(1).every((c) => c.sessionKey?.endsWith(":1"))).toBe(
      true,
    );
  });

  it("skips rotating a warm stateful session when token-watermark summary yields no net savings", async () => {
    let summaryCallCount = 0;
    const controller = new CascadedLlmController({
      sessionId: "vs_compact_no_savings",
      connectionId: "conn_1",
      instructions: "Base prompt.",
      warmUpLlm: false,
      setup: {
        instructions: "Base prompt.",
        tenantId: "tenant_1",
        ownerActorId: "actor_1",
        history: [
          { role: "user", text: "a ".repeat(400) },
          { role: "assistant", text: "b ".repeat(400) },
          { role: "user", text: "recent 1" },
          { role: "assistant", text: "recent tail ".repeat(300) },
          { role: "user", text: "recent 3" },
        ],
        tools: [],
      },
      contextCompaction: {
        maxContextTokens: 1_000,
        minConversationTokensBeforeCompaction: 500,
        maxUnsummarizedMessages: 16,
        minRecentMessagesToKeep: 4,
        hardMaxHistoryTokens: 24_000,
      },
      llmStream: async function* (input) {
        if (input.turnKey.includes(":summary:")) {
          summaryCallCount += 1;
          // Emit a verbose summary larger than the replaced prefix.
          yield { type: "delta", text: "verbose summary ".repeat(400) };
          yield { type: "done", statefulSession: false };
          return;
        }
        yield { type: "delta", text: "Ok." };
        yield {
          type: "done",
          statefulSession: true,
          sessionInstanceId: `inst_${input.sessionKey}`,
        };
      },
    });

    controller.pushHistory({ role: "user", text: "hello" });
    const abort = new AbortController();
    const prep = await controller.prepareTurnStream({
      buildInput: () =>
        controller.formatTurnInput({ deltaLines: ["USER: hello"] }),
      turnId: "t1",
      signal: abort.signal,
      isStillCurrent: () => true,
      onLlmStarted: () => undefined,
    });
    await controller.consumeTurnStream({
      prepared: prep!,
      turnId: "t1",
      buildInput: () =>
        controller.formatTurnInput({ deltaLines: ["USER: hello"] }),
      allowTools: false,
      afterTool: false,
      signal: abort.signal,
      isActive: () => true,
      canStartCompaction: () => true,
      onFirstToken: () => undefined,
      onSpeechDelta: () => undefined,
      onToolCalls: () => undefined,
      onProviderError: () => undefined,
      onLlmCompleted: () => undefined,
      onFlushSpeech: () => undefined,
      onFinally: () => undefined,
    });
    await flushMicrotasks();

    expect(summaryCallCount).toBe(1);
    // Warm stateful session must stay intact when summary did not shrink the prefix.
    expect(controller.isSeeded).toBe(true);
  });

  it("delivers frozen local time in conversation input while keeping warmup and instructions static", async () => {
    const calls: CascadedLlmTurnInput[] = [];
    let tick = 0;
    const controller = new CascadedLlmController({
      sessionId: "vs_local_time",
      connectionId: "conn_1",
      instructions: "Static base instructions.",
      localTimeRule: () => `Current local time: 2026-12-11 11:0${tick++}`,
      warmUpLlm: true,
      setup: {
        instructions: "Static base instructions.",
        tenantId: "tenant_1",
        ownerActorId: "actor_1",
        history: [],
        tools: [
          {
            name: "recall_memory",
            description: "Recall memory.",
            parameters: { type: "object", properties: {} },
          },
        ],
      },
      llmStream: async function* (input) {
        calls.push(input);
        yield { type: "delta", text: "ok" };
        yield {
          type: "done",
          statefulSession: true,
          sessionInstanceId: "inst_0",
        };
      },
    });

    controller.startWarmup(() => false);
    await flushMicrotasks();

    // Warmup sends static instructions and static readiness input (no timestamp).
    expect(calls).toHaveLength(1);
    expect(calls[0]!.instructions).toBe("Static base instructions.");
    expect(calls[0]!.input).not.toContain("Current local time:");

    // Turns within the same epoch receive frozen local time after ## Conversation
    // so the conversation prefix stays cacheable across stateless turns too.
    const formatted1 = controller.formatConversationInput().input;
    const formatted2 = controller.formatConversationInput().input;
    expect(formatted1.startsWith("## Conversation")).toBe(true);
    expect(formatted1).toContain(
      "## Local Time\n- Current local time: 2026-12-11 11:00",
    );
    expect(formatted2).toBe(formatted1);

    // Resetting the session refreshes the epoch's local time cleanly.
    controller.resetSession();
    const formatted3 = controller.formatConversationInput().input;
    expect(formatted3).toContain("Current local time: 2026-12-11 11:01");
  });

  it("enforces hard session ceiling to reclaim stateful raw tool bloat even when compaction skips", async () => {
    let summaryCallCount = 0;
    const controller = new CascadedLlmController({
      sessionId: "vs_stateful_tool_ceiling",
      connectionId: "conn_1",
      instructions: "Base prompt.",
      warmUpLlm: false,
      setup: {
        instructions: "Base prompt.",
        tenantId: "tenant_1",
        ownerActorId: "actor_1",
        history: [],
        tools: [],
      },
      contextCompaction: {
        maxContextTokens: 1_000,
        minConversationTokensBeforeCompaction: 500,
        maxUnsummarizedMessages: 16,
        minRecentMessagesToKeep: 4,
        hardMaxHistoryTokens: 2_000,
        maxHistoryToolResultChars: 200,
      },
      llmStream: async function* (input) {
        if (input.turnKey.includes(":summary:")) {
          summaryCallCount += 1;
          yield { type: "delta", text: "Summary." };
          yield { type: "done", statefulSession: false };
          return;
        }
        yield { type: "delta", text: "Done." };
        yield {
          type: "done",
          statefulSession: true,
          sessionInstanceId: `inst_${input.sessionKey}`,
        };
      },
    });

    // Turn 1 seeds the stateful session.
    controller.pushHistory({ role: "user", text: "Read the long doc" });
    const a1 = new AbortController();
    const p1 = await controller.prepareTurnStream({
      buildInput: () =>
        controller.formatTurnInput({ deltaLines: ["USER: Read the long doc"] }),
      turnId: "t1",
      signal: a1.signal,
      isStillCurrent: () => true,
      onLlmStarted: () => undefined,
    });
    await controller.consumeTurnStream({
      prepared: p1!,
      turnId: "t1",
      buildInput: () =>
        controller.formatTurnInput({ deltaLines: ["USER: Read the long doc"] }),
      allowTools: true,
      afterTool: false,
      signal: a1.signal,
      isActive: () => true,
      canStartCompaction: () => true,
      onFirstToken: () => undefined,
      onSpeechDelta: () => undefined,
      onToolCalls: () => undefined,
      onProviderError: () => undefined,
      onLlmCompleted: () => undefined,
      onFlushSpeech: () => undefined,
      onFinally: () => undefined,
    });
    expect(controller.isSeeded).toBe(true);

    // Turn 2 sends a huge raw tool output on the stateful session (blowing past
    // hardMaxHistoryTokens=2_000), while compactToolResultsInHistory() shrinks
    // the stored history entry before compaction checks (causing compaction to
    // skip because there is no older prefix to summarize).
    const rawToolOutput = `[tool_result] read_document: ${"huge document body ".repeat(600)}`;
    controller.pushToolResultHistory(rawToolOutput);
    const a2 = new AbortController();
    const p2 = await controller.prepareTurnStream({
      buildInput: () =>
        controller.formatTurnInput({ deltaLines: [rawToolOutput] }),
      turnId: "t2",
      signal: a2.signal,
      isStillCurrent: () => true,
      onLlmStarted: () => undefined,
    });
    await controller.consumeTurnStream({
      prepared: p2!,
      turnId: "t2",
      buildInput: () =>
        controller.formatTurnInput({ deltaLines: [rawToolOutput] }),
      allowTools: false,
      afterTool: true,
      signal: a2.signal,
      isActive: () => true,
      canStartCompaction: () => true,
      onFirstToken: () => undefined,
      onSpeechDelta: () => undefined,
      onToolCalls: () => undefined,
      onProviderError: () => undefined,
      onLlmCompleted: () => undefined,
      onFlushSpeech: () => undefined,
      onFinally: () => undefined,
    });

    expect(summaryCallCount).toBe(0);
    // Hard session ceiling must still rotate the bloated stateful session.
    expect(controller.isSeeded).toBe(false);
  });

  it("does not thrash resetSession when the kept recent tail alone exceeds hardMaxHistoryTokens", async () => {
    const calls: CascadedLlmTurnInput[] = [];
    const controller = new CascadedLlmController({
      sessionId: "vs_tail_over_hard_ceiling",
      connectionId: "conn_1",
      instructions: "Base prompt.",
      warmUpLlm: false,
      setup: {
        instructions: "Base prompt.",
        tenantId: "tenant_1",
        ownerActorId: "actor_1",
        history: [
          { role: "user", text: "heavy tail 1 ".repeat(450) },
          { role: "assistant", text: "heavy tail 2 ".repeat(450) },
        ],
        tools: [],
      },
      contextCompaction: {
        maxContextTokens: 800,
        minConversationTokensBeforeCompaction: 500,
        maxUnsummarizedMessages: 16,
        minRecentMessagesToKeep: 6,
        hardMaxHistoryTokens: 1_200,
      },
      llmStream: async function* (input) {
        calls.push(input);
        yield { type: "delta", text: "Short reply." };
        yield {
          type: "done",
          statefulSession: true,
          sessionInstanceId: `inst_${input.sessionKey}`,
        };
      },
    });

    async function runTurn(text: string, turnId: string) {
      controller.pushHistory({ role: "user", text });
      const abort = new AbortController();
      const prep = await controller.prepareTurnStream({
        buildInput: () =>
          controller.formatTurnInput({ deltaLines: [`USER: ${text}`] }),
        turnId,
        signal: abort.signal,
        isStillCurrent: () => true,
        onLlmStarted: () => undefined,
      });
      await controller.consumeTurnStream({
        prepared: prep!,
        turnId,
        buildInput: () =>
          controller.formatTurnInput({ deltaLines: [`USER: ${text}`] }),
        allowTools: false,
        afterTool: false,
        signal: abort.signal,
        isActive: () => true,
        canStartCompaction: () => true,
        onFirstToken: () => undefined,
        onSpeechDelta: () => undefined,
        onToolCalls: () => undefined,
        onProviderError: () => undefined,
        onLlmCompleted: () => undefined,
        onFlushSpeech: () => undefined,
        onFinally: () => undefined,
      });
      controller.pushHistory({ role: "assistant", text: "Short reply." });
    }

    await runTurn("Follow-up 1", "t1");
    expect(controller.isSeeded).toBe(true);
    await runTurn("Follow-up 2", "t2");
    expect(controller.isSeeded).toBe(true);
    expect(calls.every((call) => call.sessionKey?.endsWith(":0"))).toBe(true);
  });

  it("raises compaction token thresholds dynamically after observing contextWindow on done", async () => {
    let summaryCallCount = 0;
    const controller = new CascadedLlmController({
      sessionId: "vs_dynamic_cw",
      connectionId: "conn_1",
      instructions: "Base prompt.",
      warmUpLlm: false,
      setup: {
        instructions: "Base prompt.",
        tenantId: "tenant_1",
        ownerActorId: "actor_1",
        history: [
          { role: "user", text: "context block ".repeat(2_000) },
          { role: "assistant", text: "answer block ".repeat(2_000) },
          { role: "user", text: "recent 1" },
          { role: "assistant", text: "recent 2" },
          { role: "user", text: "recent 3" },
          { role: "assistant", text: "recent 4" },
          { role: "user", text: "recent 5" },
        ],
        tools: [],
      },
      llmStream: async function* (input) {
        if (input.turnKey.includes(":summary:")) {
          summaryCallCount += 1;
          yield { type: "delta", text: "Summary." };
          yield { type: "done", statefulSession: false };
          return;
        }
        yield { type: "delta", text: "Ok." };
        yield {
          type: "done",
          statefulSession: true,
          sessionInstanceId: "inst_cw_1",
          contextWindow: 131_072,
        };
      },
    });

    // ~15k estimated tokens exceeds default 12k, but observing contextWindow=131_072
    // raises maxContextTokens to 64k before #maybeStartAsyncCompaction runs.
    expect(controller.estimatedContextTokens).toBeGreaterThan(12_000);
    controller.pushHistory({ role: "user", text: "Check status" });
    const abort = new AbortController();
    const prep = await controller.prepareTurnStream({
      buildInput: () =>
        controller.formatTurnInput({ deltaLines: ["USER: Check status"] }),
      turnId: "t1",
      signal: abort.signal,
      isStillCurrent: () => true,
      onLlmStarted: () => undefined,
    });
    await controller.consumeTurnStream({
      prepared: prep!,
      turnId: "t1",
      buildInput: () =>
        controller.formatTurnInput({ deltaLines: ["USER: Check status"] }),
      allowTools: false,
      afterTool: false,
      signal: abort.signal,
      isActive: () => true,
      canStartCompaction: () => true,
      onFirstToken: () => undefined,
      onSpeechDelta: () => undefined,
      onToolCalls: () => undefined,
      onProviderError: () => undefined,
      onLlmCompleted: () => undefined,
      onFlushSpeech: () => undefined,
      onFinally: () => undefined,
    });
    await flushMicrotasks();

    expect(summaryCallCount).toBe(0);
    expect(controller.isSeeded).toBe(true);
  });

  it("assigns a distinct per-compaction sessionKey sequence across successive compactions", async () => {
    const summarySessionKeys: string[] = [];
    const controller = new CascadedLlmController({
      sessionId: "vs_multi_compact",
      connectionId: "conn_7",
      instructions: "Base prompt.",
      warmUpLlm: false,
      setup: {
        instructions: "Base prompt.",
        tenantId: "tenant_1",
        ownerActorId: "actor_1",
        history: [],
        tools: [],
      },
      contextCompaction: {
        maxContextTokens: 1_000,
        minConversationTokensBeforeCompaction: 250,
        maxUnsummarizedMessages: 4,
        minRecentMessagesToKeep: 2,
      },
      llmStream: async function* (input) {
        if (input.purpose === "summary") {
          summarySessionKeys.push(input.sessionKey ?? "");
          yield {
            type: "delta",
            text: `Summary #${summarySessionKeys.length}.`,
          };
          yield { type: "done", statefulSession: false };
          return;
        }
        yield { type: "delta", text: "Ok." };
        yield { type: "done", statefulSession: true, sessionInstanceId: "i1" };
      },
    });

    async function runTurn(userText: string, turnId: string) {
      controller.pushHistory({ role: "user", text: userText });
      const abort = new AbortController();
      const prep = await controller.prepareTurnStream({
        buildInput: () =>
          controller.formatTurnInput({ deltaLines: [`USER: ${userText}`] }),
        turnId,
        signal: abort.signal,
        isStillCurrent: () => true,
        onLlmStarted: () => undefined,
      });
      await controller.consumeTurnStream({
        prepared: prep!,
        turnId,
        buildInput: () =>
          controller.formatTurnInput({ deltaLines: [`USER: ${userText}`] }),
        allowTools: false,
        afterTool: false,
        signal: abort.signal,
        isActive: () => true,
        canStartCompaction: () => true,
        onFirstToken: () => undefined,
        onSpeechDelta: () => undefined,
        onToolCalls: () => undefined,
        onProviderError: () => undefined,
        onLlmCompleted: () => undefined,
        onFlushSpeech: () => undefined,
        onFinally: () => undefined,
      });
      controller.pushHistory({ role: "assistant", text: "Ok." });
      await flushMicrotasks();
    }

    // Trigger compaction #1 (after 3 turns => 6 messages > 4 watermark and > 250 tokens).
    const longTopic = "project timeline milestone details ".repeat(20);
    for (let i = 1; i <= 3; i += 1) {
      await runTurn(`Turn ${i}: ${longTopic}`, `t${i}`);
    }
    expect(summarySessionKeys).toEqual([
      "voice-live-summary:vs_multi_compact:conn_7:1",
    ]);

    // Advance past 3-turn compaction cooldown and trigger compaction #2.
    for (let i = 4; i <= 7; i += 1) {
      await runTurn(`Turn ${i}: ${longTopic}`, `t${i}`);
    }
    expect(summarySessionKeys).toEqual([
      "voice-live-summary:vs_multi_compact:conn_7:1",
      "voice-live-summary:vs_multi_compact:conn_7:2",
    ]);
  });
});
