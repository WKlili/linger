import {
  codePointSpeechWeight,
  interSegmentPauseMs,
  isUnspacedScriptCodePoint,
  joinSpeechSegments,
  sanitizeTextForSpeech,
  weightedSpeechLength,
} from "./tts-text.js";

const wordSegmenter = new Intl.Segmenter("und", { granularity: "word" });
const HAS_SPEAKABLE_CHAR_RE = /[\p{L}\p{N}]/u;

// Delimiters inside a silent span are not speech boundaries. Leave each
// span intact so sanitizeTextForSpeech can remove it, even if the previous
// sentence was cut early and the next clause still needs more words.
const SILENT_SPANS =
  /<tool_call>[\s\S]*?(?:<\/tool_call>|$)|<think>[\s\S]*?(?:<\/think>|$)|<function\s*=\s*[^\s>]+\s*>[\s\S]*?(?:<\/function>|$)|```[\s\S]*?(?:```|$)|~~~[\s\S]*?(?:~~~|$)|\bhttps?:\/\/[^\s<>()]*/giu;

const FIRST_CLAUSE_MIN_WEIGHT = 14;
const FIRST_CLAUSE_FORCE_WEIGHT = 42;
const LATER_CLAUSE_MIN_WEIGHT = 28;
const LATER_CLAUSE_MAX_WEIGHT = 140;
const TERMINAL_PUNCT = new Set([
  ".",
  "!",
  "?",
  "\u3002",
  "\uff01",
  "\uff1f",
  "\u2026",
  "\n",
]);
const CLAUSE_PUNCT = new Set([
  ",",
  ";",
  ":",
  "\u3001",
  "\uff0c",
  "\uff1b",
  "\uff1a",
  "\u2014",
  "\u2013",
]);
const DEFAULT_CROSSFADE_SAMPLES_24K = 120; // 5 ms at 24 kHz

export interface EmittedSpeechClause {
  readonly index: number;
  readonly text: string;
  readonly pauseAfterMs: number;
}

export interface IncrementalTtsChunkerOptions {
  readonly speed?: number;
  readonly firstClauseMinWeight?: number;
  /** Release a shorter complete opening once the next sentence alone
   * reaches firstClauseMinWeight. Keep consecutive short sentences together. */
  readonly shortOpeningMinWeight?: number;
  /** Permit a full-size opening at an ideographic list separator. */
  readonly splitOpeningList?: boolean;
  readonly firstClauseForceWeight?: number;
  readonly laterClauseMinWeight?: number;
  readonly laterClauseMaxWeight?: number;
  /**
   * When false, the opening clause waits for a terminal sentence boundary
   * rather than splitting on commas/semicolons unless `firstClauseForceWeight`
   * is reached. Preferred for frame-streaming autoregressive TTS (MOSS), which
   * starts audio in ~160 ms regardless of length and can miss EOS on dangling
   * comma fragments.
   */
  readonly splitFirstClauseOnComma?: boolean;
  /**
   * Optional minimum speech weight before splitting the opening clause on a
   * comma/clause boundary when `splitFirstClauseOnComma` is true. Defaults to
   * `firstClauseMinWeight`. Lets whole-chunk CPU TTS (Kokoro) emit complete
   * short sentences immediately while skipping tiny opening comma fragments.
   */
  readonly firstClauseCommaMinWeight?: number;
  /** Allow whole-clause engines to start work at subsequent clause boundaries. */
  readonly laterClauseCommaMinWeight?: number;
  /** Allow long unpunctuated continuations to start at a word boundary. */
  readonly laterUnspacedTargetWeight?: number;
}

/**
 * Incrementally converts a streaming LLM token sequence into TTS-ready clauses.
 *
 * Strips `<think>...</think>` reasoning blocks and Markdown formatting on the
 * fly, emits the very first clause aggressively at the earliest natural clause
 * boundary (or soft word boundary) to minimize time-to-first-audio, and groups
 * subsequent clauses into fuller sentences while the first clause plays.
 */
export class IncrementalTtsChunker {
  readonly #speed: number;
  readonly #firstMinWeight: number;
  readonly #shortOpeningMinWeight: number;
  readonly #splitOpeningList: boolean;
  readonly #firstForceWeight: number;
  readonly #laterMinWeight: number;
  readonly #laterMaxWeight: number;
  readonly #firstCommaMinWeight: number;
  readonly #laterCommaMinWeight: number;
  readonly #laterUnspacedTargetWeight: number;
  #rawCarry = "";
  #insideThink = false;
  #pending = "";
  #emittedCount = 0;

  constructor(options: IncrementalTtsChunkerOptions = {}) {
    this.#speed = options.speed ?? 1.0;
    this.#firstMinWeight =
      options.firstClauseMinWeight ?? FIRST_CLAUSE_MIN_WEIGHT;
    this.#shortOpeningMinWeight = options.shortOpeningMinWeight ?? Infinity;
    this.#splitOpeningList = options.splitOpeningList ?? false;
    this.#firstForceWeight =
      options.firstClauseForceWeight ?? FIRST_CLAUSE_FORCE_WEIGHT;
    this.#laterMinWeight =
      options.laterClauseMinWeight ?? LATER_CLAUSE_MIN_WEIGHT;
    this.#laterMaxWeight =
      options.laterClauseMaxWeight ?? LATER_CLAUSE_MAX_WEIGHT;
    this.#laterCommaMinWeight = Math.max(
      this.#laterMinWeight,
      options.laterClauseCommaMinWeight ?? Infinity,
    );
    this.#laterUnspacedTargetWeight =
      options.laterUnspacedTargetWeight ?? Infinity;
    this.#firstCommaMinWeight =
      options.splitFirstClauseOnComma === false
        ? Infinity
        : Math.max(
            this.#firstMinWeight,
            options.firstClauseCommaMinWeight ?? this.#firstMinWeight,
          );
  }

  get emittedCount(): number {
    return this.#emittedCount;
  }

  push(delta: string): EmittedSpeechClause[] {
    if (!delta) return [];
    const visible = this.#stripThinkTags(delta);
    if (!visible) return [];
    this.#pending += visible;
    return this.#drain(false);
  }

  flush(): EmittedSpeechClause[] {
    // Discard any unclosed trailing think block; flush remaining visible text.
    if (!this.#insideThink && this.#rawCarry) {
      this.#pending += this.#rawCarry;
      this.#rawCarry = "";
    }
    return this.#drain(true);
  }

  reset(): void {
    this.#rawCarry = "";
    this.#insideThink = false;
    this.#pending = "";
    this.#emittedCount = 0;
  }

  #stripThinkTags(delta: string): string {
    let text = this.#rawCarry + delta;
    this.#rawCarry = "";
    let out = "";
    while (text.length > 0) {
      if (this.#insideThink) {
        const closeIdx = text.indexOf("</think>");
        if (closeIdx >= 0) {
          text = text.slice(closeIdx + "</think>".length);
          this.#insideThink = false;
          continue;
        }
        // Keep up to 7 trailing chars in case "</think>" is split across chunks.
        const keep = Math.min(text.length, "</think>".length - 1);
        this.#rawCarry = text.slice(text.length - keep);
        break;
      }
      const openIdx = text.indexOf("<think>");
      if (openIdx >= 0) {
        out += text.slice(0, openIdx);
        text = text.slice(openIdx + "<think>".length);
        this.#insideThink = true;
        continue;
      }
      // Keep a partial trailing "<think" prefix across chunks.
      const lastLt = text.lastIndexOf("<");
      if (
        lastLt >= 0 &&
        text.length - lastLt < "<think>".length &&
        "<think>".startsWith(text.slice(lastLt))
      ) {
        out += text.slice(0, lastLt);
        this.#rawCarry = text.slice(lastLt);
        break;
      }
      out += text;
      break;
    }
    return out;
  }

  #drain(final: boolean): EmittedSpeechClause[] {
    const clauses: EmittedSpeechClause[] = [];
    while (this.#pending.length > 0) {
      const isFirst = this.#emittedCount === 0;
      const cutIndex = this.#findCutIndex(this.#pending, isFirst, final);
      if (cutIndex <= 0) break;
      const rawSlice = this.#pending.slice(0, cutIndex);
      this.#pending = this.#pending.slice(cutIndex);
      const cleaned = sanitizeTextForSpeech(rawSlice);
      if (!cleaned || !HAS_SPEAKABLE_CHAR_RE.test(cleaned)) continue;
      const clause: EmittedSpeechClause = {
        index: this.#emittedCount,
        text: cleaned,
        pauseAfterMs: interSegmentPauseMs(cleaned, this.#speed),
      };
      this.#emittedCount += 1;
      clauses.push(clause);
    }
    return clauses;
  }

  #findCutIndex(buffer: string, isFirst: boolean, final: boolean): number {
    if (final) return buffer.length;
    if (!isFirst && Number.isFinite(this.#laterUnspacedTargetWeight)) {
      const end = unspacedWordEnd(buffer, this.#laterUnspacedTargetWeight);
      if (end > 0) return end;
    }

    let weight = 0;
    let openingEnd = -1;
    let openingWeight = 0;
    let listSeparators = 0;
    let lastClauseIdx = -1;
    let lastSpaceIdx = -1;
    let lastUnspacedIdx = -1;
    const minWeight = isFirst ? this.#firstMinWeight : this.#laterMinWeight;
    const forceWeight = isFirst ? this.#firstForceWeight : this.#laterMaxWeight;
    const commaMinWeight = isFirst
      ? this.#firstCommaMinWeight
      : this.#laterCommaMinWeight;

    const spans = buffer.matchAll(SILENT_SPANS);
    let silent = spans.next().value;
    let i = 0;
    while (i < buffer.length) {
      if (silent && i === silent.index) {
        i += silent[0].length;
        silent = spans.next().value;
        continue;
      }
      const code = buffer.codePointAt(i)!;
      const step = code > 0xffff ? 2 : 1;
      const nextIdx = i + step;
      const ch = step === 1 ? buffer[i]! : buffer.slice(i, nextIdx);
      weight += codePointSpeechWeight(code);

      if (TERMINAL_PUNCT.has(ch)) {
        // Wait for lookahead on continuations: a trailing dot may still
        // belong to a decimal, a file name or an initial in the next delta.
        if (ch === "." && i > 0) {
          const prev = buffer[i - 1]!;
          const next = buffer[nextIdx];
          if (
            (next === undefined && (!isFirst || /\d/u.test(prev))) ||
            (/[a-z0-9]/iu.test(prev) && /[a-z0-9]/iu.test(next ?? "")) ||
            /\b(?:[A-Z]|Dr|Mr|Mrs|Ms|Prof)$/u.test(
              buffer.slice(Math.max(0, i - 5), i),
            )
          ) {
            i = nextIdx;
            continue;
          }
        }
        // Keep consecutive terminal punctuation ("?!", "!?", "...", and fullwidth equivalents) together.
        let endIdx = nextIdx;
        if (ch !== "\n") {
          while (endIdx < buffer.length) {
            const peekCode = buffer.codePointAt(endIdx)!;
            const peekStep = peekCode > 0xffff ? 2 : 1;
            const peekCh =
              peekStep === 1
                ? buffer[endIdx]!
                : buffer.slice(endIdx, endIdx + peekStep);
            if (peekCh === "\n" || !TERMINAL_PUNCT.has(peekCh)) break;
            weight += codePointSpeechWeight(peekCode);
            endIdx += peekStep;
          }
        }
        if (weight >= minWeight) {
          return endIdx;
        }
        if (
          isFirst &&
          weight >= this.#shortOpeningMinWeight &&
          isPlainOpening(buffer, endIdx)
        ) {
          openingEnd = endIdx;
          openingWeight = weight;
        }
        i = endIdx;
        continue;
      } else if (CLAUSE_PUNCT.has(ch)) {
        if (ch === ":" && isHttpSchemeColon(buffer, i, nextIdx)) {
          i = nextIdx;
          continue;
        }
        // A long enumeration can occupy the entire answer. Start on a
        // complete item without opening up ordinary prose to comma cuts.
        if (isFirst && this.#splitOpeningList && ch === "\u3001") {
          listSeparators++;
          if (
            listSeparators >= 2 &&
            openingEnd < 0 &&
            weight >= minWeight &&
            isPlainOpening(buffer, nextIdx)
          )
            return nextIdx;
        }
        lastClauseIdx = nextIdx;
        if (weight >= commaMinWeight) {
          return nextIdx;
        }
      } else if (ch === " ") {
        lastSpaceIdx = nextIdx;
      } else if (isUnspacedScriptCodePoint(code)) {
        lastUnspacedIdx = nextIdx;
      }

      // A short sentence followed by a long passage can make MOSS generate
      // seconds of silence between them. Start the complete opening while
      // the rest of the passage is still arriving.
      if (openingEnd > 0 && weight - openingWeight >= minWeight) {
        return openingEnd;
      }
      if (weight >= forceWeight) {
        if (lastClauseIdx > 0) return lastClauseIdx;
        if (lastSpaceIdx > 0) return lastSpaceIdx;
        if (lastUnspacedIdx > 0) return lastUnspacedIdx;
        return nextIdx;
      }
      i = nextIdx;
    }
    return -1;
  }
}

// Keep enough lookahead for a complete word and a speakable tail. A
// sentence-batch engine would otherwise wait for the entire run before
// starting the next synthesis request.
function unspacedWordEnd(buffer: string, target: number): number {
  const text = buffer.trimStart();
  const run = /^[\p{L}\p{M}]+/u.exec(text)?.[0];
  if (!run) return -1;
  let total = 0;
  let end = 0;
  for (const ch of run) {
    const code = ch.codePointAt(0)!;
    if (!isUnspacedScriptCodePoint(code)) break;
    total += codePointSpeechWeight(code);
    end += ch.length;
  }
  if (total < target + FIRST_CLAUSE_MIN_WEIGHT) return -1;
  let weight = 0;
  for (const part of wordSegmenter.segment(run.slice(0, end))) {
    weight += weightedSpeechLength(part.segment);
    if (total - weight < FIRST_CLAUSE_MIN_WEIGHT) break;
    if (weight >= target) {
      return buffer.length - text.length + part.index + part.segment.length;
    }
  }
  return -1;
}

// Cutting raw text inside markup or a URL can expose fragments that would
// otherwise be stripped when the complete segment is sanitized.
function isPlainOpening(buffer: string, end: number): boolean {
  const next = buffer.codePointAt(end);
  if (next === undefined) return false;
  const char = String.fromCodePoint(next);
  if (
    !/\s/u.test(char) &&
    !(isUnspacedScriptCodePoint(next) && HAS_SPEAKABLE_CHAR_RE.test(char))
  )
    return false;
  return /^[\p{L}\p{M}\p{N}\s.,!?:;'\u2019\u3001\u3002\uff0c\uff01\uff1f\uff1a\uff1b]+$/u.test(
    buffer.slice(0, end),
  );
}

function isHttpSchemeColon(
  buffer: string,
  colonIdx: number,
  nextIdx: number,
): boolean {
  let tokenStart = colonIdx;
  while (tokenStart > 0 && !/\s/u.test(buffer[tokenStart - 1]!)) {
    tokenStart -= 1;
  }
  const scheme = buffer.slice(tokenStart, colonIdx).toLowerCase();
  if (scheme !== "http" && scheme !== "https") return false;
  const after = buffer.slice(nextIdx, nextIdx + 2);
  return after === "//" || after === "/" || after === "";
}

/**
 * Applies a short linear crossfade across the boundary between two PCM16
 * segments to prevent clicks when stitching independently synthesized clauses.
 */
export function applyBoundaryCrossfade(
  previousTail: Int16Array,
  nextChunk: Int16Array,
  crossfadeSamples = DEFAULT_CROSSFADE_SAMPLES_24K,
): Int16Array {
  const n = Math.min(crossfadeSamples, previousTail.length, nextChunk.length);
  if (n <= 0) return nextChunk;
  const output = new Int16Array(nextChunk);
  const tailOffset = previousTail.length - n;
  for (let i = 0; i < n; i += 1) {
    const alpha = (i + 1) / (n + 1);
    const prevSample = previousTail[tailOffset + i]!;
    const nextSample = nextChunk[i]!;
    output[i] = Math.round(prevSample * (1 - alpha) + nextSample * alpha);
  }
  return output;
}

export interface SpokenClauseLedgerEntry {
  readonly text: string;
  readonly startMs: number;
  readonly durationMs: number;
}

/**
 * Truncates an interrupted assistant reply to only the portion physically
 * heard by the user up to `playedMs`, preventing context drift across turns.
 */
export function truncateSpokenLedger(
  entries: readonly SpokenClauseLedgerEntry[],
  playedMs: number,
): string {
  if (entries.length === 0 || !Number.isFinite(playedMs) || playedMs <= 0) {
    return "";
  }
  const parts: string[] = [];
  for (const entry of entries) {
    if (playedMs <= entry.startMs) break;
    const endMs = entry.startMs + Math.max(0, entry.durationMs);
    if (playedMs >= endMs || entry.durationMs <= 0) {
      parts.push(entry.text);
      continue;
    }
    const fraction = Math.max(
      0,
      Math.min(1, (playedMs - entry.startMs) / entry.durationMs),
    );
    const totalWeight = weightedSpeechLength(entry.text);
    const targetWeight = totalWeight * fraction;
    let accumulated = 0;
    let cut = 0;
    let lastSpace = 0;
    let i = 0;
    while (i < entry.text.length) {
      const code = entry.text.codePointAt(i)!;
      const step = code > 0xffff ? 2 : 1;
      const nextIdx = i + step;
      accumulated += codePointSpeechWeight(code);
      if (code === 0x20) lastSpace = i;
      cut = nextIdx;
      i = nextIdx;
      if (accumulated >= targetWeight) break;
    }
    // Snap spaced-script cuts back to a word boundary when partial mid-word.
    const prevChar = entry.text[cut - 1] ?? "";
    const nextChar = entry.text[cut] ?? "";
    const prevCode = prevChar.codePointAt(0) ?? 0;
    const nextCode = nextChar.codePointAt(0) ?? 0;
    const midSpacedWord =
      /[\p{L}\p{N}]/u.test(prevChar) &&
      /[\p{L}\p{N}]/u.test(nextChar) &&
      !isUnspacedScriptCodePoint(prevCode) &&
      !isUnspacedScriptCodePoint(nextCode);
    const rawPrefix =
      cut < entry.text.length && lastSpace > 0 && midSpacedWord
        ? entry.text.slice(0, lastSpace)
        : entry.text.slice(0, cut);
    const trimmed = rawPrefix.trim();
    if (trimmed) parts.push(trimmed);
    break;
  }
  return parts.reduce((acc, part) => joinSpeechSegments(acc, part), "").trim();
}
