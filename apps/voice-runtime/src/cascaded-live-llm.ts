import {
  buildCompactionSummaryInput,
  compactToolResultForHistory,
  CONTEXT_SUMMARY_INSTRUCTIONS,
  CONTEXT_SUMMARY_MAX_CHARS,
  CONTEXT_SUMMARY_TIMEOUT_MS,
  countUnsummarizedMessages,
  estimateHistoryTokens,
  estimateTextTokens,
  estimateToolsCatalogTokens,
  formatConversationSummaryMessage,
  isSummaryMessage,
  isToolResultMessage,
  resolveContextCompactionConfig,
  selectCompactionSplitIndex,
  trimHistoryToHardTokenCeiling,
  type CascadedContextCompactionConfig,
  type ResolvedContextCompactionConfig,
} from "./cascaded-context-summarizer.js";
import type {
  CascadedLlmStreamEvent,
  CascadedLlmStreamFn,
} from "./cascaded-llm.js";
import { safeLogInfo } from "./cascaded-live-tts.js";
import {
  truncateSpokenLedger,
  type SpokenClauseLedgerEntry,
} from "./incremental-tts-chunker.js";
import type { LiveFunctionCall, LiveSetup } from "./live-session.js";

const MAX_HISTORY_MESSAGES = 40;
const MAX_PENDING_NOTES = 32;
const DEFAULT_LLM_WARMUP_JOIN_TIMEOUT_MS = 15_000;
const COMPACTION_FAILURE_COOLDOWN_TURNS = 3;
const COMPACTION_SUCCESS_COOLDOWN_TURNS = 3;

export type { CascadedContextCompactionConfig } from "./cascaded-context-summarizer.js";

/**
 * Closes every turn that answers tool results. Without it a small local model
 * narrates each step ("let me look further") and ends the round on "I have
 * seen enough" without ever telling the result the user is waiting for.
 */
const AFTER_TOOL_RULE =
  "The user is waiting for the outcome. If another tool can advance the remaining work, return only its tool_calls now, with no spoken words. This includes switching sources and completing the next requested action. Do not repeat a successful action to recover from a later failure. Otherwise tell the user, in their language, the final result itself: the facts these results hold (for news, the two or three items that matter), never only that you found, read or looked at them. If you need the user to choose or confirm, ask that one question. For partial completion, include what is already done.";

export interface ConversationMessage {
  readonly role: "user" | "assistant" | "system";
  text: string;
}

interface PendingNote {
  readonly id: number;
  readonly text: string;
}

interface PendingSeededDelta {
  readonly id: number;
  readonly line: string;
}

export interface CommittedReplyRound {
  readonly historyEntry?: ConversationMessage;
  readonly ledger: readonly SpokenClauseLedgerEntry[];
  readonly startMs: number;
  readonly endMs: number;
}

export interface FormattedTurnInput {
  readonly input: string;
  readonly maxConsumedNoteId: number;
  readonly maxConsumedSeededDeltaId: number;
}

export interface FormatTurnInputParams {
  readonly deltaLines?: readonly string[];
  readonly updateCue?: string;
  readonly disallowTools?: boolean;
  /** The turn answers tool results the user is waiting on. */
  readonly afterTool?: boolean;
}

interface LlmWarmupState {
  readonly epoch: number;
  readonly startedAtMs: number;
  readonly abort: AbortController;
  promise: Promise<void>;
}

interface ContextCompactionState {
  readonly seq: number;
  readonly abort: AbortController;
  readonly splitBoundaryId: number;
  promise: Promise<void>;
}

export interface OpenedLlmTurnStream {
  readonly streamSource: AsyncIterable<CascadedLlmStreamEvent>;
  readonly sentDeltaTurn: boolean;
  readonly sentInputTokens: number;
  readonly consumedNoteUpToId: number;
  readonly consumedSeededDeltaUpToId: number;
}

export interface ConsumeTurnLlmParams {
  readonly prepared: OpenedLlmTurnStream;
  readonly turnId: string;
  readonly buildInput: () => FormattedTurnInput;
  readonly allowTools: boolean;
  readonly afterTool: boolean;
  readonly signal: AbortSignal;
  readonly isActive: () => boolean;
  readonly canStartCompaction?: () => boolean;
  readonly onFirstToken: (atMs: number) => void;
  readonly onSpeechDelta: (text: string) => void;
  readonly onToolCalls: (
    calls: readonly LiveFunctionCall[],
    plannedSpeech: string,
  ) => void;
  readonly onProviderError: (code: string, detail: string) => void;
  readonly onLlmCompleted: () => void;
  readonly onFlushSpeech: () => void;
  readonly onFinally: () => void;
}

export interface ConsumeTurnLlmResult {
  readonly llmErrored: boolean;
  readonly emittedToolCalls: boolean;
  readonly suppressedAfterToolChars: number;
  readonly statefulSession: boolean;
}

export interface CascadedLlmControllerOptions {
  readonly sessionId: string;
  readonly connectionId: string;
  readonly llmStream: CascadedLlmStreamFn;
  readonly setup: LiveSetup;
  readonly instructions: string;
  readonly localTimeRule?: () => string;
  readonly warmUpLlm: boolean;
  readonly llmWarmupJoinTimeoutMs?: number;
  readonly contextCompaction?: CascadedContextCompactionConfig;
}

export function formatToolResultSummary(
  results: ReadonlyArray<{ callId: string; output: string }>,
): string {
  return results
    .map((item) => `[tool_result call_id=${item.callId}]\n${item.output}`)
    .join("\n\n");
}

export function formatInterruptionNote(heardText: string): string {
  return heardText
    ? `SYSTEM: Your previous spoken reply was interrupted by the user; they only heard: "${heardText}" [interrupted]`
    : "SYSTEM: Your previous spoken reply was interrupted by the user before any audio was heard [interrupted].";
}

export function truncateSpokenRounds(
  rounds: readonly CommittedReplyRound[],
  history: ConversationMessage[],
  playedMs: number,
): void {
  for (const round of rounds) {
    if (!round.historyEntry || playedMs >= round.endMs) {
      continue;
    }
    const heard = truncateSpokenLedger(round.ledger, playedMs);
    const entryIdx = history.indexOf(round.historyEntry);
    if (entryIdx < 0) continue;
    if (heard) {
      round.historyEntry.text = `${heard} [interrupted]`;
    } else {
      history.splice(entryIdx, 1);
    }
  }
}

/**
 * Manages conversation history, bounded truncation on barge-in, pending notes,
 * seeded-thread delta queue, LLM prompt formatting, and session warm-up for
 * Cascaded Live turns.
 */
export class CascadedLlmController {
  readonly #sessionId: string;
  readonly #connectionId: string;
  readonly #llmStream: CascadedLlmStreamFn;
  readonly #setup: LiveSetup;
  readonly #instructions: string;
  readonly #resolveLocalTimeRule: (() => string) | undefined;
  readonly #warmUpLlm: boolean;
  readonly #llmWarmupJoinTimeoutMs: number;
  readonly #explicitCompactionConfig:
    | CascadedContextCompactionConfig
    | undefined;
  #observedContextWindow: number | undefined;
  #compactionConfig: ResolvedContextCompactionConfig;
  readonly #basePromptTokens: number;

  readonly #history: ConversationMessage[];
  readonly #messageIds = new WeakMap<ConversationMessage, number>();
  #nextMessageId = 0;
  #pendingNoteSeq = 0;
  readonly #pendingNotes: PendingNote[] = [];
  #seededDeltaSeq = 0;
  #pendingSeededDeltas: PendingSeededDelta[] = [];

  #localTimeRule: string | undefined;
  #sessionEpoch = 0;
  #sessionSeeded = false;
  #sessionHistoryDelivered = false;
  #sessionInstanceId: string | undefined;
  #sessionConversationTokens = 0;
  #completedTurnCount = 0;
  #warmup: LlmWarmupState | undefined;
  #compactionSeq = 0;
  #compaction: ContextCompactionState | undefined;
  #compactionCooldownUntilTurn = 0;

  constructor(options: CascadedLlmControllerOptions) {
    this.#sessionId = options.sessionId;
    this.#connectionId = options.connectionId;
    this.#llmStream = options.llmStream;
    this.#setup = options.setup;
    this.#instructions = options.instructions;
    this.#resolveLocalTimeRule = options.localTimeRule;
    this.#localTimeRule = options.localTimeRule?.();
    this.#warmUpLlm = options.warmUpLlm;
    this.#llmWarmupJoinTimeoutMs =
      options.llmWarmupJoinTimeoutMs ?? DEFAULT_LLM_WARMUP_JOIN_TIMEOUT_MS;
    this.#explicitCompactionConfig = options.contextCompaction;
    this.#compactionConfig = resolveContextCompactionConfig(
      options.contextCompaction,
    );
    this.#basePromptTokens =
      estimateTextTokens(options.instructions) +
      estimateToolsCatalogTokens(options.setup.tools);
    this.#history = options.setup.history
      .slice(-MAX_HISTORY_MESSAGES)
      .map((msg) => {
        const entry: ConversationMessage = {
          role: msg.role,
          text: msg.text,
        };
        this.#messageIds.set(entry, ++this.#nextMessageId);
        return entry;
      });
  }

  get isSeeded(): boolean {
    return this.#sessionSeeded;
  }

  get estimatedContextTokens(): number {
    return (
      this.#basePromptTokens +
      Math.max(
        this.#sessionConversationTokens,
        estimateHistoryTokens(this.#history),
      )
    );
  }

  pushHistory(message: ConversationMessage): void {
    this.#messageIds.set(message, ++this.#nextMessageId);
    this.#history.push(message);
    while (this.#history.length > MAX_HISTORY_MESSAGES) {
      const dropIdx =
        this.#history.length > 1 && isSummaryMessage(this.#history[0]!) ? 1 : 0;
      this.#history.splice(dropIdx, 1);
    }
    const trimmed = trimHistoryToHardTokenCeiling(
      this.#history,
      this.#compactionConfig.hardMaxHistoryTokens,
      this.#compactionConfig.minRecentMessagesToKeep,
    );
    if (trimmed && this.#sessionSeeded) {
      this.resetSession();
    }
  }

  pushToolResultHistory(
    summary: string,
    options?: { readonly compactImmediately?: boolean },
  ): void {
    const stored = options?.compactImmediately
      ? compactToolResultForHistory(
          summary,
          this.#compactionConfig.maxHistoryToolResultChars,
        )
      : summary;
    this.pushHistory({ role: "system", text: stored });
  }

  compactToolResultsInHistory(): void {
    const maxChars = this.#compactionConfig.maxHistoryToolResultChars;
    for (const entry of this.#history) {
      if (isToolResultMessage(entry) && entry.text.length > maxChars) {
        entry.text = compactToolResultForHistory(entry.text, maxChars);
      }
    }
  }

  removeUserHistoryEntry(
    entry: ConversationMessage | undefined,
    fallbackText: string,
  ): void {
    const entryIdx = entry ? this.#history.indexOf(entry) : -1;
    if (entryIdx >= 0) {
      this.#history.splice(entryIdx, 1);
      return;
    }
    const last = this.#history.at(-1);
    if (last?.role === "user" && last.text === fallbackText) {
      this.#history.pop();
    }
  }

  applyInterruptionToCommittedRounds(
    rounds: readonly CommittedReplyRound[],
    playedMs: number,
  ): void {
    truncateSpokenRounds(rounds, this.#history, playedMs);
  }

  addNote(text: string): void {
    const trimmed = text.trim();
    if (!trimmed) return;
    this.#pendingNotes.push({ id: ++this.#pendingNoteSeq, text: trimmed });
    if (this.#pendingNotes.length > MAX_PENDING_NOTES) {
      this.#pendingNotes.shift();
    }
  }

  queueSeededDeltaLine(line: string): void {
    const trimmed = line.trim();
    if (!trimmed || !this.#sessionSeeded || !this.#sessionHistoryDelivered) {
      return;
    }
    this.#pendingSeededDeltas.push({
      id: ++this.#seededDeltaSeq,
      line: trimmed,
    });
    if (this.#pendingSeededDeltas.length > MAX_HISTORY_MESSAGES) {
      this.#pendingSeededDeltas.splice(
        0,
        this.#pendingSeededDeltas.length - MAX_HISTORY_MESSAGES,
      );
    }
  }

  #consumePendingUpTo(noteUpToId: number, seededDeltaUpToId: number): void {
    // Clear consumed external notes as soon as the LLM ingests them (not after
    // TTS finishes) so mid-TTS barge-ins never duplicate them while mid-turn
    // notes stay queued, and persist them in #history so stateless runtimes
    // and future reseeds retain them.
    if (noteUpToId > 0) {
      let consumedCount = 0;
      while (
        consumedCount < this.#pendingNotes.length &&
        this.#pendingNotes[consumedCount]!.id <= noteUpToId
      ) {
        consumedCount += 1;
      }
      if (consumedCount > 0) {
        const consumedNotes = this.#pendingNotes.splice(0, consumedCount);
        for (const note of consumedNotes) {
          this.pushHistory({ role: "system", text: note.text });
        }
      }
    }
    if (seededDeltaUpToId > 0) {
      let consumedCount = 0;
      while (
        consumedCount < this.#pendingSeededDeltas.length &&
        this.#pendingSeededDeltas[consumedCount]!.id <= seededDeltaUpToId
      ) {
        consumedCount += 1;
      }
      if (consumedCount > 0) {
        this.#pendingSeededDeltas.splice(0, consumedCount);
      }
    }
  }

  #applyObservedContextWindow(contextWindow: number | undefined): void {
    if (
      contextWindow === undefined ||
      !Number.isSafeInteger(contextWindow) ||
      contextWindow <= 0 ||
      contextWindow === this.#observedContextWindow
    ) {
      return;
    }
    this.#observedContextWindow = contextWindow;
    this.#compactionConfig = resolveContextCompactionConfig({
      contextWindow,
      ...this.#explicitCompactionConfig,
    });
  }

  startWarmup(isClosed: () => boolean): void {
    if (!this.#warmUpLlm || isClosed() || this.#warmup) return;
    const warmupEpoch = this.#sessionEpoch;
    const sessionKey = this.#currentSessionKey();
    const startedAtMs = performance.now();
    const abort = new AbortController();
    const readinessCue =
      this.#setup.tools.length > 0
        ? 'Silent internal readiness probe (never played to the user). Acknowledge with {"speech":"ready","tool_calls":[]} only. On every following USER turn, answer the user directly in spoken language inside speech.'
        : "Silent internal readiness probe (never played to the user). Reply with OK.";
    // Warm only the stable instructions and tool prefix; defer any replayed
    // session history (such as on mid-call reconnect) to the first real turn so
    // an interrupted user message can never trigger tool calls during warm-up.
    const input = `## Session Readiness\n${readinessCue}`;

    const warmup: LlmWarmupState = {
      epoch: warmupEpoch,
      startedAtMs,
      abort,
      promise: Promise.resolve(),
    };
    const promise = (async () => {
      let failed = false;
      let skipped = false;
      let sawToolCalls = false;
      let statefulSession = false;
      let explicitUnstateful = false;
      let sessionInstanceId: string | undefined;
      try {
        for await (const ev of this.#llmStream({
          tenantId: this.#setup.tenantId ?? "default",
          ownerActorId: this.#setup.ownerActorId,
          agentActorId: this.#setup.agentActorId,
          sessionKey,
          turnKey: `${this.#sessionId}:${this.#connectionId}:warmup`,
          instructions: this.#instructions,
          input,
          tools: this.#setup.tools,
          warmup: true,
          purpose: "warmup",
          ...(this.#llmWarmupJoinTimeoutMs >= 1_000
            ? {
                timeoutMs: Math.min(60_000, this.#llmWarmupJoinTimeoutMs),
              }
            : {}),
          signal: abort.signal,
        })) {
          if (abort.signal.aborted || isClosed()) return;
          if (ev.type === "error") {
            failed = true;
            if (ev.statefulSession === true) {
              statefulSession = true;
              sessionInstanceId = ev.sessionInstanceId;
            }
          } else if (ev.type === "tool_calls" && ev.calls.length > 0) {
            sawToolCalls = true;
          } else if (ev.type === "done") {
            this.#applyObservedContextWindow(ev.contextWindow);
            skipped = ev.skipped === true;
            statefulSession = ev.statefulSession === true;
            explicitUnstateful = ev.statefulSession === false;
            sessionInstanceId = statefulSession
              ? ev.sessionInstanceId
              : undefined;
          }
        }
        if (
          !abort.signal.aborted &&
          !isClosed() &&
          warmupEpoch === this.#sessionEpoch
        ) {
          if (skipped) {
            this.#sessionSeeded = false;
            this.#sessionHistoryDelivered = false;
            this.#sessionInstanceId = undefined;
            safeLogInfo(
              {
                voiceSessionId: this.#sessionId,
                durationMs: Math.round(performance.now() - startedAtMs),
                skipped: true,
              },
              "Voice cascaded live LLM warm-up skipped on busy single-slot endpoint",
            );
          } else if (!failed && !sawToolCalls && !explicitUnstateful) {
            // Only mark the thread seeded when the underlying Runtime actually
            // persisted state for sessionKey (Codex / Antigravity / Claude / Pi).
            // Stateless Runtimes still benefit from prefix and KV cache warm-up
            // while continuing to send full history.
            this.#sessionSeeded = statefulSession;
            this.#sessionHistoryDelivered = false;
            this.#sessionInstanceId = statefulSession
              ? sessionInstanceId
              : undefined;
            safeLogInfo(
              {
                voiceSessionId: this.#sessionId,
                durationMs: Math.round(performance.now() - startedAtMs),
                statefulSession,
              },
              "Voice cascaded live LLM warm-up completed",
            );
          } else if (failed && !sawToolCalls && statefulSession) {
            this.#sessionSeeded = true;
            this.#sessionHistoryDelivered = false;
            this.#sessionInstanceId = sessionInstanceId;
            safeLogInfo(
              {
                voiceSessionId: this.#sessionId,
                durationMs: Math.round(performance.now() - startedAtMs),
                statefulSession: true,
                retainedAfterWarmupFailure: true,
              },
              "Voice cascaded live LLM warm-up retained resident session after recoverable failure",
            );
          } else {
            this.resetSession();
          }
        }
      } catch {
        if (
          !abort.signal.aborted &&
          !isClosed() &&
          warmupEpoch === this.#sessionEpoch
        ) {
          this.resetSession();
        }
      } finally {
        if (this.#warmup === warmup) {
          this.#warmup = undefined;
        }
      }
    })();
    warmup.promise = promise;
    this.#warmup = warmup;
  }

  abortWarmup(): void {
    this.#warmup?.abort.abort();
    this.#warmup = undefined;
  }

  abortCompaction(): void {
    this.#compaction?.abort.abort();
    this.#compaction = undefined;
  }

  resetSession(): void {
    this.abortWarmup();
    this.#sessionEpoch += 1;
    this.#localTimeRule = this.#resolveLocalTimeRule?.();
    this.#sessionSeeded = false;
    this.#sessionHistoryDelivered = false;
    this.#sessionInstanceId = undefined;
    this.#sessionConversationTokens = 0;
    this.#pendingSeededDeltas = [];
  }

  #enforceHardSessionCeiling(): void {
    if (
      this.estimatedContextTokens < this.#compactionConfig.hardMaxHistoryTokens
    ) {
      return;
    }
    const trimmed = trimHistoryToHardTokenCeiling(
      this.#history,
      this.#compactionConfig.hardMaxHistoryTokens,
      this.#compactionConfig.minRecentMessagesToKeep,
    );
    if (!this.#sessionSeeded) {
      return;
    }
    const historyTokens = estimateHistoryTokens(this.#history);
    const historyUnderCeiling =
      this.#basePromptTokens + historyTokens <
      this.#compactionConfig.hardMaxHistoryTokens;
    const significantStatefulBloat =
      this.#sessionConversationTokens >
      historyTokens +
        this.#compactionConfig.minConversationTokensBeforeCompaction;
    // Reset only when trimming shrank history or stateful deltas drifted
    // significantly past compacted history, avoiding per-turn resets when the
    // kept tail itself exceeds the hard ceiling.
    if (trimmed || historyUnderCeiling || significantStatefulBloat) {
      this.resetSession();
    }
  }

  #maybeStartAsyncCompaction(canContinue?: () => boolean): void {
    if (this.#compaction || (canContinue && !canContinue())) {
      return;
    }
    if (this.#completedTurnCount < this.#compactionCooldownUntilTurn) {
      this.#enforceHardSessionCeiling();
      return;
    }

    const estimatedTokensBefore = this.estimatedContextTokens;
    const effectiveMaxTokens = Math.max(
      this.#compactionConfig.maxContextTokens,
      this.#basePromptTokens +
        this.#compactionConfig.minConversationTokensBeforeCompaction,
    );
    const unsummarizedMessages = countUnsummarizedMessages(this.#history);
    const overTokenWatermark = estimatedTokensBefore >= effectiveMaxTokens;
    const overMessageWatermark =
      unsummarizedMessages >= this.#compactionConfig.maxUnsummarizedMessages;
    if (!overTokenWatermark && !overMessageWatermark) {
      return;
    }

    // The current turn's assistant message is pushed to #history after TTS
    // completes, so preserve (minRecentMessagesToKeep - 1) existing entries
    // now to keep the latest minRecentMessagesToKeep messages verbatim once
    // finalized.
    const keepExisting = Math.max(
      1,
      this.#compactionConfig.minRecentMessagesToKeep - 1,
    );
    const splitIndex = selectCompactionSplitIndex(this.#history, keepExisting);
    if (splitIndex <= 0) {
      this.#enforceHardSessionCeiling();
      return;
    }
    const boundaryMessage = this.#history[splitIndex - 1]!;
    const splitBoundaryId = this.#messageIds.get(boundaryMessage);
    if (splitBoundaryId === undefined) {
      this.#enforceHardSessionCeiling();
      return;
    }

    const prefixSnapshot = this.#history.slice(0, splitIndex).map((msg) => ({
      role: msg.role,
      text: msg.text,
    }));
    const newlyCompactable =
      prefixSnapshot.length > 0 && isSummaryMessage(prefixSnapshot[0]!)
        ? prefixSnapshot.slice(1)
        : prefixSnapshot;
    if (newlyCompactable.length === 0) {
      this.#enforceHardSessionCeiling();
      return;
    }
    const minCompactableTokens = Math.max(
      250,
      Math.floor(
        this.#compactionConfig.minConversationTokensBeforeCompaction / 2,
      ),
    );
    // Avoid futile compaction loops when the untouchable kept tail pushes
    // total tokens over the watermark while very little older prefix exists.
    if (
      !overMessageWatermark &&
      estimateHistoryTokens(newlyCompactable) < minCompactableTokens
    ) {
      this.#enforceHardSessionCeiling();
      return;
    }
    const summaryInput = buildCompactionSummaryInput(prefixSnapshot);
    const seq = ++this.#compactionSeq;
    const startedAtMs = performance.now();
    const abort = new AbortController();
    const compaction: ContextCompactionState = {
      seq,
      abort,
      splitBoundaryId,
      promise: Promise.resolve(),
    };

    const promise = (async () => {
      const parts: string[] = [];
      let failed = false;
      try {
        for await (const ev of this.#llmStream({
          tenantId: this.#setup.tenantId ?? "default",
          ownerActorId: this.#setup.ownerActorId,
          agentActorId: this.#setup.agentActorId,
          sessionKey: `voice-live-summary:${this.#sessionId}:${this.#connectionId}:${seq}`,
          turnKey: `${this.#sessionId}:${this.#connectionId}:summary:${seq}`,
          instructions: CONTEXT_SUMMARY_INSTRUCTIONS,
          input: summaryInput,
          tools: [],
          purpose: "summary",
          timeoutMs: CONTEXT_SUMMARY_TIMEOUT_MS,
          signal: abort.signal,
        })) {
          if (abort.signal.aborted || (canContinue && !canContinue())) {
            return;
          }
          if (ev.type === "delta" && ev.text) {
            parts.push(ev.text);
          } else if (ev.type === "error") {
            failed = true;
            break;
          }
        }
        if (
          abort.signal.aborted ||
          (canContinue && !canContinue()) ||
          this.#compaction !== compaction
        ) {
          return;
        }
        const formatted = failed
          ? ""
          : formatConversationSummaryMessage(
              parts.join(""),
              CONTEXT_SUMMARY_MAX_CHARS,
            );
        if (!formatted) {
          this.#compactionCooldownUntilTurn =
            this.#completedTurnCount + COMPACTION_FAILURE_COOLDOWN_TURNS;
          this.#enforceHardSessionCeiling();
          safeLogInfo(
            {
              voiceSessionId: this.#sessionId,
              compactionSeq: seq,
              estimatedTokensBefore,
              durationMs: Math.round(performance.now() - startedAtMs),
            },
            "Voice cascaded live async context compaction skipped after empty or failed summary",
          );
          return;
        }

        let applyEndIndex = this.#history.length;
        for (let i = 0; i < this.#history.length; i += 1) {
          const id = this.#messageIds.get(this.#history[i]!);
          if (id === undefined || id > splitBoundaryId) {
            applyEndIndex = i;
            break;
          }
        }
        if (applyEndIndex === 0) {
          this.#enforceHardSessionCeiling();
          return;
        }

        const replacedTokens = estimateHistoryTokens(
          this.#history.slice(0, applyEndIndex),
        );
        const summaryTokens = estimateTextTokens(formatted) + 4;
        if (!overMessageWatermark && summaryTokens >= replacedTokens) {
          this.#compactionCooldownUntilTurn =
            this.#completedTurnCount + COMPACTION_SUCCESS_COOLDOWN_TURNS;
          this.#enforceHardSessionCeiling();
          safeLogInfo(
            {
              voiceSessionId: this.#sessionId,
              compactionSeq: seq,
              replacedTokens,
              summaryTokens,
              durationMs: Math.round(performance.now() - startedAtMs),
            },
            "Voice cascaded live async context compaction skipped without net token savings",
          );
          return;
        }

        const summaryEntry: ConversationMessage = {
          role: "system",
          text: formatted,
        };
        this.#messageIds.set(summaryEntry, splitBoundaryId);
        this.#history.splice(0, applyEndIndex, summaryEntry);
        this.resetSession();
        this.#compactionCooldownUntilTurn =
          this.#completedTurnCount + COMPACTION_SUCCESS_COOLDOWN_TURNS;

        const estimatedTokensAfter =
          this.#basePromptTokens + estimateHistoryTokens(this.#history);
        safeLogInfo(
          {
            voiceSessionId: this.#sessionId,
            compactionSeq: seq,
            compactedMessages: applyEndIndex,
            keptMessages: this.#history.length - 1,
            estimatedTokensBefore,
            estimatedTokensAfter,
            summaryChars: formatted.length,
            durationMs: Math.round(performance.now() - startedAtMs),
          },
          "Voice cascaded live async context compaction applied",
        );
      } catch {
        if (!abort.signal.aborted && this.#compaction === compaction) {
          this.#compactionCooldownUntilTurn =
            this.#completedTurnCount + COMPACTION_FAILURE_COOLDOWN_TURNS;
          this.#enforceHardSessionCeiling();
        }
      } finally {
        if (this.#compaction === compaction) {
          this.#compaction = undefined;
        }
      }
    })();

    compaction.promise = promise;
    this.#compaction = compaction;
  }

  #recordTurnCompletion(params: {
    readonly sentDeltaTurn: boolean;
    readonly statefulSession: boolean;
    readonly explicitUnstateful: boolean;
    readonly sessionInstanceId: string | undefined;
    readonly llmErrored: boolean;
  }): void {
    if (params.llmErrored) {
      this.resetSession();
      return;
    }
    if (
      (params.sentDeltaTurn || params.explicitUnstateful) &&
      !params.statefulSession
    ) {
      // Rotate the session epoch whenever a seeded turn loses its resident
      // thread or the server explicitly marks the thread unstateful (for
      // example after non-JSON format drift) so the next full-history turn
      // starts on a fresh sessionKey instead of reusing a lingering process
      // from the old epoch.
      this.resetSession();
      return;
    }
    this.#sessionSeeded = params.statefulSession;
    this.#sessionHistoryDelivered = params.statefulSession;
    this.#sessionInstanceId = params.statefulSession
      ? params.sessionInstanceId
      : undefined;
  }

  #openTurnStream(params: {
    readonly buildInput: () => FormattedTurnInput;
    readonly turnId: string;
    readonly turnKeySuffix: string;
    readonly signal: AbortSignal;
  }): OpenedLlmTurnStream {
    const sentDeltaTurn = this.#sessionSeeded;
    const expectedSessionInstanceId = sentDeltaTurn
      ? this.#sessionInstanceId
      : undefined;
    const built = params.buildInput();
    // Keep the declared tool schema constant across every turn in the session
    // so tool-disabled update turns never change the daemon's resident session
    // signature and force a cold reset. Tool calls are forbidden via an inline
    // turn constraint and suppressed in the stream handler when !allowTools.
    const streamSource = this.#llmStream({
      tenantId: this.#setup.tenantId ?? "default",
      ownerActorId: this.#setup.ownerActorId,
      agentActorId: this.#setup.agentActorId,
      sessionKey: this.#currentSessionKey(),
      ...(expectedSessionInstanceId ? { expectedSessionInstanceId } : {}),
      turnKey: `${this.#sessionId}:${this.#connectionId}:${params.turnId}${params.turnKeySuffix}`,
      instructions: this.#instructions,
      input: built.input,
      tools: this.#setup.tools,
      signal: params.signal,
    });
    return {
      streamSource,
      sentDeltaTurn,
      sentInputTokens: estimateTextTokens(built.input),
      consumedNoteUpToId: built.maxConsumedNoteId,
      consumedSeededDeltaUpToId: built.maxConsumedSeededDeltaId,
    };
  }

  async prepareTurnStream(params: {
    readonly buildInput: () => FormattedTurnInput;
    readonly turnId: string;
    readonly signal: AbortSignal;
    readonly isStillCurrent: () => boolean;
    readonly onLlmStarted: () => void;
  }): Promise<OpenedLlmTurnStream | undefined> {
    // Preempt any in-flight background summarization immediately so live user
    // turns never queue behind compaction on single-slot local model endpoints.
    this.abortCompaction();
    await this.#awaitWarmup(params.signal);
    if (params.signal.aborted || !params.isStillCurrent()) {
      return undefined;
    }
    params.onLlmStarted();
    return this.#openTurnStream({
      buildInput: params.buildInput,
      turnId: params.turnId,
      turnKeySuffix: "",
      signal: params.signal,
    });
  }

  async consumeTurnStream(
    params: ConsumeTurnLlmParams,
  ): Promise<ConsumeTurnLlmResult> {
    const deferSpeechUntilToolCheck = Boolean(
      params.afterTool && params.allowTools,
    );
    let sentDeltaTurn = params.prepared.sentDeltaTurn;
    let sentInputTokens = params.prepared.sentInputTokens;
    let consumedNoteUpToId = params.prepared.consumedNoteUpToId;
    let consumedSeededDeltaUpToId = params.prepared.consumedSeededDeltaUpToId;
    let firstTokenSeen = false;
    let statefulSession = false;
    let explicitUnstateful = false;
    let sessionInstanceId: string | undefined;
    let retriedAfterStale = false;
    let emittedAnyOutput = false;
    let emittedToolCalls = false;
    let llmErrored = false;
    let suppressedAfterToolChars = 0;
    let emittedOutputTokens = 0;
    const deferredAfterToolDeltas: string[] = [];
    const plannedSpeechParts: string[] = [];

    try {
      // Drain the LLM stream without blocking on TTS playout so onLlmCompleted
      // fires as soon as the model finishes, preserving the stateful prompt
      // cache when the user barges in during TTS playout.
      let currentSource = params.prepared.streamSource;
      while (true) {
        let retryStaleSession = false;
        for await (const ev of currentSource) {
          if (params.signal.aborted || !params.isActive()) {
            return {
              llmErrored,
              emittedToolCalls,
              suppressedAfterToolChars,
              statefulSession,
            };
          }
          if (ev.type === "delta" && ev.text) {
            emittedOutputTokens += estimateTextTokens(ev.text);
            if (!firstTokenSeen) {
              firstTokenSeen = true;
              params.onFirstToken(performance.now());
            }
            if (deferSpeechUntilToolCheck) {
              // On post-tool turns, hold speech until we know whether the
              // model is chaining another tool call so intermediate chatter
              // is never spoken and repeated in the final answer.
              if (!emittedToolCalls) {
                deferredAfterToolDeltas.push(ev.text);
              }
            } else {
              emittedAnyOutput = true;
              plannedSpeechParts.push(ev.text);
              params.onSpeechDelta(ev.text);
            }
          } else if (ev.type === "tool_calls" && ev.calls.length > 0) {
            if (!params.allowTools) continue;
            for (const call of ev.calls) {
              emittedOutputTokens +=
                estimateTextTokens(call.name) +
                estimateTextTokens(call.arguments) +
                8;
            }
            if (
              deferSpeechUntilToolCheck &&
              deferredAfterToolDeltas.length > 0
            ) {
              suppressedAfterToolChars += deferredAfterToolDeltas
                .join("")
                .trim().length;
              deferredAfterToolDeltas.length = 0;
            }
            emittedAnyOutput = true;
            // Dispatch tool calls the moment the LLM emits them so tool
            // execution overlaps with opening-speech TTS instead of waiting
            // for all intro audio to finish synthesizing.
            emittedToolCalls = true;
            const plannedSpeech = deferSpeechUntilToolCheck
              ? ""
              : plannedSpeechParts.join("").trim();
            params.onToolCalls(ev.calls, plannedSpeech);
          } else if (ev.type === "done") {
            this.#applyObservedContextWindow(ev.contextWindow);
            statefulSession = ev.statefulSession === true;
            explicitUnstateful = ev.statefulSession === false;
            sessionInstanceId = statefulSession
              ? ev.sessionInstanceId
              : undefined;
          } else if (ev.type === "error") {
            if (
              ev.code === "session_stale" &&
              sentDeltaTurn &&
              !retriedAfterStale &&
              !emittedAnyOutput
            ) {
              retriedAfterStale = true;
              retryStaleSession = true;
              safeLogInfo(
                {
                  voiceSessionId: this.#sessionId,
                  turnId: params.turnId,
                },
                "Voice cascaded live LLM session stale; re-seeding with full history",
              );
              this.resetSession();
              break;
            }
            llmErrored = true;
            params.onProviderError(ev.code, ev.message.slice(0, 200));
          }
        }
        if (retryStaleSession && !params.signal.aborted && params.isActive()) {
          statefulSession = false;
          explicitUnstateful = false;
          sessionInstanceId = undefined;
          deferredAfterToolDeltas.length = 0;
          plannedSpeechParts.length = 0;
          suppressedAfterToolChars = 0;
          emittedOutputTokens = 0;
          const reopened = this.#openTurnStream({
            buildInput: params.buildInput,
            turnId: params.turnId,
            turnKeySuffix: ":reseed",
            signal: params.signal,
          });
          sentDeltaTurn = reopened.sentDeltaTurn;
          sentInputTokens = reopened.sentInputTokens;
          consumedNoteUpToId = reopened.consumedNoteUpToId;
          consumedSeededDeltaUpToId = reopened.consumedSeededDeltaUpToId;
          currentSource = reopened.streamSource;
          continue;
        }
        break;
      }
      if (!params.signal.aborted && params.isActive()) {
        if (!llmErrored) {
          this.#completedTurnCount += 1;
          if (sentDeltaTurn) {
            this.#sessionConversationTokens +=
              sentInputTokens + emittedOutputTokens;
          } else {
            this.#sessionConversationTokens =
              sentInputTokens + emittedOutputTokens;
          }
          params.onLlmCompleted();
          this.#consumePendingUpTo(
            consumedNoteUpToId,
            consumedSeededDeltaUpToId,
          );
          if (
            deferSpeechUntilToolCheck &&
            !emittedToolCalls &&
            deferredAfterToolDeltas.length > 0
          ) {
            for (const text of deferredAfterToolDeltas) {
              params.onSpeechDelta(text);
            }
            deferredAfterToolDeltas.length = 0;
          }
        }
        this.#recordTurnCompletion({
          sentDeltaTurn,
          statefulSession,
          explicitUnstateful,
          sessionInstanceId,
          llmErrored,
        });
        params.onFlushSpeech();
        if (params.afterTool) {
          this.compactToolResultsInHistory();
        }
        if (!llmErrored && !emittedToolCalls) {
          this.#maybeStartAsyncCompaction(params.canStartCompaction);
        }
      }
    } catch (error) {
      llmErrored = true;
      if (!params.signal.aborted && params.isActive()) {
        this.resetSession();
        params.onProviderError(
          "cascaded_llm_error",
          error instanceof Error
            ? error.message.slice(0, 200)
            : "LLM stream failed",
        );
      }
    } finally {
      if (params.afterTool) {
        this.compactToolResultsInHistory();
      }
      params.onFinally();
    }
    return {
      llmErrored,
      emittedToolCalls,
      suppressedAfterToolChars,
      statefulSession,
    };
  }

  formatTurnInput(params: FormatTurnInputParams): FormattedTurnInput {
    if (!this.#sessionSeeded || !this.#sessionHistoryDelivered) {
      return this.formatConversationInput(
        params.updateCue,
        params.disallowTools,
        params.afterTool,
      );
    }
    // Thread is already seeded via sessionKey: send only incremental notes and
    // this turn's new input to avoid O(N^2) prompt bloat across turns.
    const lines: string[] = [];
    const maxConsumedNoteId = this.#pendingNotes.at(-1)?.id ?? 0;
    const maxConsumedSeededDeltaId = this.#pendingSeededDeltas.at(-1)?.id ?? 0;
    if (this.#pendingNotes.length > 0) {
      lines.push("## Latest Context Notes");
      for (const note of this.#pendingNotes) {
        lines.push(note.text);
      }
      lines.push("");
    }
    if (this.#pendingSeededDeltas.length > 0) {
      for (const entry of this.#pendingSeededDeltas) {
        lines.push(entry.line);
      }
      if (params.deltaLines && params.deltaLines.length > 0) {
        lines.push("");
      }
    }
    if (params.deltaLines && params.deltaLines.length > 0) {
      for (const line of params.deltaLines) {
        lines.push(line);
      }
    }
    if (params.updateCue) {
      if (lines.length > 0) lines.push("");
      lines.push("## Coordinator Update Cue");
      lines.push(params.updateCue);
    }
    if (params.disallowTools) {
      if (lines.length > 0) lines.push("");
      lines.push("## Turn Constraint");
      lines.push(
        "Do not call any tools on this turn. Return tool_calls: [] and speak directly.",
      );
    }
    if (params.afterTool) {
      if (lines.length > 0) lines.push("");
      lines.push("## Current Response");
      lines.push(AFTER_TOOL_RULE);
    }
    const text = lines.join("\n").trim();
    if (!text) {
      return this.formatConversationInput(
        params.updateCue,
        params.disallowTools,
        params.afterTool,
      );
    }
    return {
      input: text,
      maxConsumedNoteId,
      maxConsumedSeededDeltaId,
    };
  }

  formatConversationInput(
    updateCue?: string,
    disallowTools?: boolean,
    afterTool?: boolean,
  ): FormattedTurnInput {
    const lines: string[] = [];
    lines.push("## Conversation");
    for (const msg of this.#history) {
      lines.push(`${msg.role.toUpperCase()}: ${msg.text}`);
    }
    const maxConsumedNoteId = this.#pendingNotes.at(-1)?.id ?? 0;
    const maxConsumedSeededDeltaId = this.#pendingSeededDeltas.at(-1)?.id ?? 0;
    // Place local time and transient notes after the conversation history so
    // stateless runtimes keep a stable conversation prefix for KV/prompt cache
    // reuse while keeping the system prompt + tool catalog immutable across calls.
    if (this.#localTimeRule) {
      lines.push("");
      lines.push("## Local Time");
      lines.push(`- ${this.#localTimeRule}`);
    }
    if (this.#pendingNotes.length > 0) {
      lines.push("");
      lines.push("## Latest Context Notes");
      for (const note of this.#pendingNotes) {
        lines.push(note.text);
      }
    }
    if (updateCue) {
      lines.push("");
      lines.push("## Coordinator Update Cue");
      lines.push(updateCue);
    }
    if (disallowTools) {
      lines.push("");
      lines.push("## Turn Constraint");
      lines.push(
        "Do not call any tools on this turn. Return tool_calls: [] and speak directly.",
      );
    }
    if (afterTool) {
      lines.push("");
      lines.push("## Current Response");
      lines.push(AFTER_TOOL_RULE);
    }
    return {
      input: lines.join("\n"),
      maxConsumedNoteId,
      maxConsumedSeededDeltaId,
    };
  }

  #currentSessionKey(): string {
    return `voice-live:${this.#sessionId}:${this.#connectionId}:${this.#sessionEpoch}`;
  }

  async #awaitWarmup(signal: AbortSignal): Promise<void> {
    const warmup = this.#warmup;
    if (!warmup || warmup.epoch !== this.#sessionEpoch) return;
    const remainingMs = Math.max(
      0,
      this.#llmWarmupJoinTimeoutMs - (performance.now() - warmup.startedAtMs),
    );
    if (remainingMs === 0) {
      warmup.abort.abort();
      this.#warmup = undefined;
      this.resetSession();
      return;
    }
    let timedOut = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      warmup.promise,
      new Promise<void>((resolve) => {
        const onAbort = () => {
          if (timer !== undefined) clearTimeout(timer);
          resolve();
        };
        signal.addEventListener("abort", onAbort, { once: true });
        timer = setTimeout(() => {
          signal.removeEventListener("abort", onAbort);
          timedOut = true;
          resolve();
        }, remainingMs);
      }),
    ]);
    if (timer !== undefined) clearTimeout(timer);
    if (signal.aborted) return;
    if (timedOut && this.#warmup === warmup) {
      warmup.abort.abort();
      this.#warmup = undefined;
      this.resetSession();
    }
  }
}
