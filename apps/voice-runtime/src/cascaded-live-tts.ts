import { randomUUID } from "node:crypto";
import { log } from "@livekit/agents";
import {
  applyBoundaryCrossfade,
  IncrementalTtsChunker,
  type EmittedSpeechClause,
  type SpokenClauseLedgerEntry,
} from "./incremental-tts-chunker.js";
import {
  DICTATION_TTS_TARGET_SAMPLE_RATE,
  isLocalTtsStreamUnsupportedError,
  resamplePcm16,
  StreamingPcm16Resampler,
  type LocalTTSSynthesizeFn,
  type LocalTTSSynthesizeOutput,
  type LocalTTSSynthesizeStreamFn,
} from "./local-tts.js";
import {
  isFrameStreamingAutoregressiveTts,
  isUnspacedScriptCodePoint,
  isWholeChunkSentenceTts,
  joinSpeechSegments,
  lastCodePoint,
  softenAutoregressiveTtsPunctuation,
  weightedSpeechLength,
} from "./tts-text.js";
import {
  ensureLeadingReplySilence,
  LongSilenceCapper,
  remainingInterSegmentPauseMs,
} from "./tts-silence.js";
import { VoiceFailure } from "./voice-failure.js";

const REPLY_SAMPLE_RATE = DICTATION_TTS_TARGET_SAMPLE_RATE; // 24 kHz
const REPLY_FRAME_SAMPLES = 480; // 20 ms at 24 kHz
const CROSSFADE_TAIL_SAMPLES = 120; // 5 ms at 24 kHz
const CAP_FADEOUT_SAMPLES = 240; // 10 ms at 24 kHz
const SILENCE_INSPECT_SLICE_SAMPLES = 1_920; // 80 ms at 24 kHz (1 MOSS frame)
const MOSS_POST_SPEECH_SILENCE_ABORT_SECONDS = 2.5;
const MOSS_FIRST_CLAUSE_MIN_WEIGHT = 80;
const MOSS_FIRST_CLAUSE_FORCE_WEIGHT = 210;
const MOSS_LATER_CLAUSE_MIN_WEIGHT = 120;
// Keep merged text within a single 30 s synthesis window even at normal speed.
const MOSS_LATER_CLAUSE_MAX_WEIGHT = 220;
// A short opening sound must not disable silence recovery for a long prompt.
const MOSS_MAX_QUIET_SAMPLES = REPLY_SAMPLE_RATE * 3.5;
// A sentence boundary can produce several seconds of PCM in much less wall
// time. The stream deadline still bounds the wait for the next spoken frame.
const MOSS_PACKED_QUIET_SAMPLES = REPLY_SAMPLE_RATE * 6;
const MOSS_MAX_RAW_SAMPLES = REPLY_SAMPLE_RATE * 30;
const sentenceBoundaries = new Intl.Segmenter("und", {
  granularity: "sentence",
});
const MOSS_FIRST_CHUNK_MS = 12_000;
const MOSS_STREAM_IDLE_MS = 4_000;
const MOSS_CONTINUATION_INTER_CLAUSE_PAUSE_MS = 240;
// Whole-chunk CPU TTS (Kokoro) pays ~600-700 ms fixed ONNX overhead per call
// and runs best on full sentences (like Kokoro-FastAPI / LiveKit sentence
// chunking). Emit complete short opening sentences immediately, only fall back
// to an opening comma split once enough audio runway (~2.4 s+) is built, and
// keep later clauses on sentence boundaries up to ~40-45 CJK / ~150 Latin chars.
const WHOLE_CHUNK_FIRST_CLAUSE_MIN_WEIGHT = 28;
const WHOLE_CHUNK_FIRST_CLAUSE_COMMA_MIN_WEIGHT = 45;
const WHOLE_CHUNK_FIRST_CLAUSE_FORCE_WEIGHT = 90;
const WHOLE_CHUNK_LATER_CLAUSE_MIN_WEIGHT = 60;
const WHOLE_CHUNK_LATER_CLAUSE_MAX_WEIGHT = 150;
const TRAILING_WEAK_CLAUSE_PUNCT_RE =
  /[,;:\u3001\uff0c\uff1b\uff1a\u2014\u2013]+$/u;
const TRAILING_FULLWIDTH_WEAK_PUNCT_RE = /[\u3001\uff0c\uff1b\uff1a]+$/u;

export interface CascadedTtsConfig {
  readonly synthesize: LocalTTSSynthesizeFn;
  readonly synthesizeStream?: LocalTTSSynthesizeStreamFn;
  readonly modelId?: string;
  readonly voice?: string;
  readonly speed?: number;
  readonly useGpu?: boolean;
  readonly keepLoadedSeconds?: number;
  /** Pre-warm the local TTS worker in the background when the session opens. */
  readonly warmUp?: boolean;
}

export interface ClauseAudioCaps {
  readonly maxRawSamples: number;
  readonly minVoicedBeforeSilenceAbortSamples: number;
  readonly postSpeechSilenceAbortSamples: number;
}

export interface PendingInterClausePause {
  readonly pauseAfterMs: number;
  readonly emittedTrailingQuietSamples: number;
}

export interface TtsTurnPlaybackState {
  readonly autoregressiveTts: boolean;
  readonly mergeLaterMaxWeight: number;
  ttsContextId: string | undefined;
  incomplete: boolean;
  readonly update: boolean;
  lastCaption?: string;
  readonly spokenLedger: SpokenClauseLedgerEntry[];
  readonly basePlaybackOffsetMs: number;
  playedCursorMs: number;
  previousTail: Int16Array;
  pendingPause: PendingInterClausePause | undefined;
  audioStarted: boolean;
  firstAudioAtMs: number | undefined;
  firstClauseSynthStartedAtMs: number | undefined;
}

export interface ConsumeTurnTtsParams {
  readonly turnState: TtsTurnPlaybackState;
  readonly pendingClauses: EmittedSpeechClause[];
  readonly isLlmFinished: () => boolean;
  readonly waitForClause: () => Promise<void>;
  readonly isActive: () => boolean;
  readonly signal: AbortSignal;
  readonly onAudioStarted: () => void;
  readonly onTextDelta: (text: string) => void;
  readonly onAudioDelta: (pcm: Int16Array) => void;
  readonly onProviderError: (detail: string) => void;
}

export function safeLogInfo(
  fields: Record<string, unknown>,
  message: string,
): void {
  try {
    log().info(fields, message);
  } catch {
    // @livekit/agents logger is uninitialized in standalone unit/benchmark harnesses.
  }
}

export function prepareTtsClauseText(
  text: string,
  autoregressiveTts: boolean,
): string {
  if (!autoregressiveTts) return text;
  // Soften exclamation marks and drawl tildes before MOSS synthesis so
  // high-arousal punctuation does not cause exaggerated pitch swings without
  // altering the transcript text shown to the user.
  const softened = softenAutoregressiveTtsPunctuation(text.trim());
  if (!TRAILING_WEAK_CLAUSE_PUNCT_RE.test(softened)) return softened;
  // Autoregressive TTS (MOSS) treats a dangling trailing comma as an unfinished
  // thought and is prone to missing EOS; close the synthesis prompt cleanly
  // using matching punctuation width without altering the transcript text.
  const terminal = TRAILING_FULLWIDTH_WEAK_PUNCT_RE.test(softened)
    ? "\u3002"
    : ".";
  return softened
    .replace(TRAILING_WEAK_CLAUSE_PUNCT_RE, terminal)
    .replace(/\u3002{2,}/gu, "\u3002");
}

function prepareSpeechPrompt(text: string, moss: boolean) {
  if (!moss) return { prompt: text, packed: false };
  const sentences = Array.from(
    sentenceBoundaries.segment(text),
    ({ segment }) => segment,
  );
  // A full stop inside a MOSS request can start a long silence or a new
  // delivery. Preserve questions, decimals, ellipses and the final stop.
  for (let i = 0; i < sentences.length - 1; i++) {
    sentences[i] = sentences[i]!.replace(
      /(?<=[\p{L}\p{N}])[.\u3002\uff0e](?=\s*$)/u,
      (stop) => (stop === "." ? "," : "\u3001"),
    );
  }
  return { prompt: sentences.join(""), packed: sentences.length > 1 };
}

export function maxClauseAudioCaps(
  text: string,
  speed: number,
): ClauseAudioCaps {
  const effectiveSpeed = Math.max(0.5, Math.min(2.0, speed || 1.0));
  const weight = Math.max(1, weightedSpeechLength(text));
  // Generous ~2x ceiling keeps slow prose intact while stopping missed-EOS
  // silence loops and phantom trailing speech from autoregressive TTS.
  const maxRawSeconds = Math.min(30, (2.2 + weight * 0.12) / effectiveSpeed);
  const minVoicedBeforeSilenceAbortSeconds = Math.max(
    0.35,
    (weight * 0.024) / effectiveSpeed,
  );
  const postSpeechSilenceSeconds =
    MOSS_POST_SPEECH_SILENCE_ABORT_SECONDS / effectiveSpeed;
  return {
    maxRawSamples: Math.max(
      REPLY_FRAME_SAMPLES,
      Math.round(maxRawSeconds * REPLY_SAMPLE_RATE),
    ),
    minVoicedBeforeSilenceAbortSamples: Math.max(
      REPLY_FRAME_SAMPLES,
      Math.round(minVoicedBeforeSilenceAbortSeconds * REPLY_SAMPLE_RATE),
    ),
    postSpeechSilenceAbortSamples: Math.max(
      REPLY_FRAME_SAMPLES,
      Math.round(postSpeechSilenceSeconds * REPLY_SAMPLE_RATE),
    ),
  };
}

export function applyTailFadeOut(pcm: Int16Array): Int16Array {
  const fade = Math.min(CAP_FADEOUT_SAMPLES, pcm.length);
  if (fade <= 1) return pcm;
  const out = new Int16Array(pcm);
  const start = out.length - fade;
  for (let i = 0; i < fade; i += 1) {
    const gain = (fade - 1 - i) / (fade - 1);
    out[start + i] = Math.round(out[start + i]! * gain);
  }
  return out;
}

export function createCascadedClauseChunker(
  speed: number,
  modelId?: string,
): IncrementalTtsChunker {
  if (isFrameStreamingAutoregressiveTts(modelId)) {
    return new IncrementalTtsChunker({
      speed,
      firstClauseMinWeight: MOSS_FIRST_CLAUSE_MIN_WEIGHT,
      firstClauseForceWeight: MOSS_FIRST_CLAUSE_FORCE_WEIGHT,
      laterClauseMinWeight: MOSS_LATER_CLAUSE_MIN_WEIGHT,
      laterClauseMaxWeight: MOSS_LATER_CLAUSE_MAX_WEIGHT,
      splitFirstClauseOnComma: false,
      packBufferedSentences: true,
    });
  }
  if (isWholeChunkSentenceTts(modelId)) {
    return new IncrementalTtsChunker({
      speed,
      firstClauseMinWeight: WHOLE_CHUNK_FIRST_CLAUSE_MIN_WEIGHT,
      firstClauseCommaMinWeight: WHOLE_CHUNK_FIRST_CLAUSE_COMMA_MIN_WEIGHT,
      firstClauseForceWeight: WHOLE_CHUNK_FIRST_CLAUSE_FORCE_WEIGHT,
      laterClauseMinWeight: WHOLE_CHUNK_LATER_CLAUSE_MIN_WEIGHT,
      laterClauseMaxWeight: WHOLE_CHUNK_LATER_CLAUSE_MAX_WEIGHT,
      splitFirstClauseOnComma: true,
    });
  }
  return new IncrementalTtsChunker({
    speed,
    firstClauseMinWeight: 10,
    firstClauseForceWeight: 26,
    laterClauseMinWeight: 24,
    laterClauseMaxWeight: 96,
    splitFirstClauseOnComma: true,
  });
}

export function mergeAdjacentClauses(
  first: EmittedSpeechClause,
  pendingClauses: EmittedSpeechClause[],
  maxWeight: number,
): EmittedSpeechClause {
  if (maxWeight <= 0 || first.index === 0) return first;
  // Merge adjacent already-buffered clauses up to the engine's sentence
  // budget so MOSS preserves continuous prosody and Kokoro avoids extra fixed
  // ONNX call overhead and choppy mid-reply underruns.
  let mergedText = first.text;
  let mergedPauseAfterMs = first.pauseAfterMs;
  while (pendingClauses.length > 0) {
    const peek = pendingClauses[0]!;
    const candidate = joinSpeechSegments(mergedText, peek.text);
    if (weightedSpeechLength(candidate) > maxWeight) {
      break;
    }
    pendingClauses.shift();
    mergedText = candidate;
    mergedPauseAfterMs = peek.pauseAfterMs;
  }
  if (mergedText === first.text) return first;
  return {
    index: first.index,
    text: mergedText,
    pauseAfterMs: mergedPauseAfterMs,
  };
}

/**
 * Stages variable-length PCM chunks into exact 20 ms (480-sample) frames so
 * LiveVoiceWorker playout never receives ragged partial frames mid-clause.
 */
class ClauseFrameEmitter {
  readonly #stage = new Int16Array(REPLY_FRAME_SAMPLES);
  #staged = 0;

  push(
    pcm: Int16Array,
    isActive: () => boolean,
    onFrame: (frame: Int16Array) => void,
  ): boolean {
    let offset = 0;
    while (offset < pcm.length) {
      if (!isActive()) return false;
      const take = Math.min(
        REPLY_FRAME_SAMPLES - this.#staged,
        pcm.length - offset,
      );
      this.#stage.set(pcm.subarray(offset, offset + take), this.#staged);
      this.#staged += take;
      offset += take;
      if (this.#staged === REPLY_FRAME_SAMPLES) {
        this.#staged = 0;
        onFrame(this.#stage.slice());
      }
    }
    return true;
  }

  flush(isActive: () => boolean, onFrame: (frame: Int16Array) => void): void {
    if (this.#staged <= 0 || !isActive()) {
      this.#staged = 0;
      return;
    }
    const tail = this.#stage.slice(0, this.#staged);
    this.#staged = 0;
    onFrame(tail);
  }
}

interface ClausePlaybackState {
  readonly clause: EmittedSpeechClause;
  readonly caps: ClauseAudioCaps;
  readonly packed: boolean;
  readonly clauseAbort: AbortController;
  readonly framer: ClauseFrameEmitter;
  samples: number;
  capReason:
    | "duration"
    | "post_speech_silence"
    | "no_progress"
    | "timeout"
    | undefined;
  firstChunk: boolean;
}

/**
 * Owns TTS warm-up, clause chunking, streaming synthesis with resampling and
 * silence/duration capping, boundary crossfade, and inter-clause pauses.
 */
export class CascadedTtsPlayer {
  readonly #sessionId: string;
  readonly #connectionId: string;
  readonly #config: CascadedTtsConfig;
  readonly #warmupAbort = new AbortController();
  #speed: number;
  #streamSupported: boolean;
  #voice: string | undefined;
  #contextId: string | undefined;

  constructor(
    sessionId: string,
    connectionId: string,
    config: CascadedTtsConfig,
  ) {
    this.#sessionId = sessionId;
    this.#connectionId = connectionId;
    this.#config = config;
    this.#voice = config.voice;
    this.#speed = config.speed ?? 1.0;
    this.#streamSupported = Boolean(config.synthesizeStream);
  }

  setSpeed(speed: number): boolean {
    if (!Number.isFinite(speed) || speed < 0.5 || speed > 2.0) return false;
    this.#speed = speed;
    return true;
  }

  createClauseChunker(): IncrementalTtsChunker {
    return createCascadedClauseChunker(this.#speed, this.#config.modelId);
  }

  createTurnState(params: {
    readonly turnId: string;
    readonly basePlaybackOffsetMs: number;
    readonly afterTool?: boolean;
    readonly update: boolean;
    readonly previousSpokenTail?: string;
    readonly spokenLedger: SpokenClauseLedgerEntry[];
  }): TtsTurnPlaybackState {
    const autoregressiveTts = isFrameStreamingAutoregressiveTts(
      this.#config.modelId,
    );
    const mergeLaterMaxWeight = autoregressiveTts
      ? MOSS_LATER_CLAUSE_MAX_WEIGHT
      : isWholeChunkSentenceTts(this.#config.modelId)
        ? WHOLE_CHUNK_LATER_CLAUSE_MAX_WEIGHT
        : 0;
    // A tool introduces a new generation round within the same audible reply.
    if (autoregressiveTts && (!params.afterTool || !this.#contextId)) {
      this.#contextId =
        `${this.#sessionId}:${this.#connectionId}:${params.turnId}`.slice(-128);
    }
    return {
      autoregressiveTts,
      mergeLaterMaxWeight,
      ttsContextId: this.#contextId,
      incomplete: false,
      update: params.update,
      lastCaption: params.previousSpokenTail || undefined,
      spokenLedger: params.spokenLedger,
      basePlaybackOffsetMs: params.basePlaybackOffsetMs,
      playedCursorMs: params.basePlaybackOffsetMs,
      previousTail: new Int16Array(0),
      pendingPause: undefined,
      audioStarted: false,
      firstAudioAtMs: undefined,
      firstClauseSynthStartedAtMs: undefined,
    };
  }

  #resetContext(state: TtsTurnPlaybackState): void {
    this.#contextId =
      `${this.#sessionId}:${this.#connectionId}:${randomUUID()}`.slice(-128);
    state.ttsContextId = this.#contextId;
  }

  startWarmup(isClosed: () => boolean): void {
    if (!this.#config.warmUp || isClosed()) return;
    const warmAbort = new AbortController();
    const onWarmupAbort = () => warmAbort.abort();
    this.#warmupAbort.signal.addEventListener("abort", onWarmupAbort, {
      once: true,
    });
    const input = {
      text: "ok",
      modelId: this.#config.modelId,
      voice: this.#voice,
      speed: this.#speed,
      useGpu: this.#config.useGpu,
      keepLoadedSeconds: this.#config.keepLoadedSeconds,
      signal: warmAbort.signal,
    };
    void (async () => {
      try {
        if (
          this.#streamSupported &&
          this.#config.synthesizeStream &&
          !isWholeChunkSentenceTts(this.#config.modelId)
        ) {
          try {
            // Stop immediately after the first frame so autoregressive TTS
            // warms its ONNX worker without ever risking a long tail holding
            // the worker lock when the user's first reply arrives.
            for await (const chunk of this.#config.synthesizeStream(input)) {
              if (chunk.pcm.length > 0) {
                warmAbort.abort();
                return;
              }
            }
            return;
          } catch (error) {
            if (warmAbort.signal.aborted) return;
            if (isLocalTtsStreamUnsupportedError(error)) {
              this.#streamSupported = false;
            } else {
              return;
            }
          }
        }
        await this.#config.synthesize(input);
      } catch {
        // Warm-up is best-effort; real turn synthesis reports errors if TTS is down.
      } finally {
        this.#warmupAbort.signal.removeEventListener("abort", onWarmupAbort);
      }
    })();
  }

  abortWarmup(): void {
    this.#warmupAbort.abort();
  }

  async consumeClauses(params: ConsumeTurnTtsParams): Promise<void> {
    // Streams synthesized PCM clauses serially in strict order with crossfade
    // and natural inter-clause pauses.
    while (!params.signal.aborted && params.isActive()) {
      const next = params.pendingClauses.shift();
      if (!next) {
        if (params.isLlmFinished()) break;
        await params.waitForClause();
        continue;
      }
      const clause = mergeAdjacentClauses(
        next,
        params.pendingClauses,
        params.turnState.mergeLaterMaxWeight,
      );
      await this.#playClause(params, clause, false);
    }
  }

  async #playClause(
    params: ConsumeTurnTtsParams,
    clause: EmittedSpeechClause,
    retry: boolean,
  ): Promise<void> {
    const { turnState } = params;
    if (turnState.pendingPause) {
      const pause = turnState.pendingPause;
      turnState.pendingPause = undefined;
      this.#emitInterClausePause(
        turnState,
        pause.pauseAfterMs,
        pause.emittedTrailingQuietSamples,
        params.signal,
        params.onAudioDelta,
      );
    }
    if (turnState.firstClauseSynthStartedAtMs === undefined) {
      turnState.firstClauseSynthStartedAtMs = performance.now();
    }

    const clauseAbort = new AbortController();
    const onTurnAbort = () => clauseAbort.abort();
    params.signal.addEventListener("abort", onTurnAbort, { once: true });
    const detachAbort = () =>
      params.signal.removeEventListener("abort", onTurnAbort);

    const ttsText = prepareTtsClauseText(
      clause.text,
      turnState.autoregressiveTts,
    );
    const { prompt, packed } = prepareSpeechPrompt(
      ttsText,
      turnState.autoregressiveTts,
    );
    const chunks = this.#streamClausePcm(
      prompt,
      clauseAbort.signal,
      turnState.ttsContextId,
    );

    const clauseStartMs = turnState.playedCursorMs;
    const capper = new LongSilenceCapper(REPLY_SAMPLE_RATE);
    const clauseState: ClausePlaybackState = {
      clause,
      // MOSS may ignore the speed setting and still emit normal-rate audio.
      caps: maxClauseAudioCaps(
        clause.text,
        turnState.autoregressiveTts ? Math.min(1, this.#speed) : this.#speed,
      ),
      packed,
      clauseAbort,
      framer: new ClauseFrameEmitter(),
      samples: 0,
      capReason: undefined,
      firstChunk: true,
    };

    const moss = turnState.autoregressiveTts;
    const startedAt = performance.now();
    // While previous audio is still playing, a broken take can be replaced
    // without repeating words. Release early enough to keep playout fed.
    const holdMs =
      moss && !retry && turnState.firstAudioAtMs !== undefined
        ? turnState.firstAudioAtMs +
          clauseStartMs -
          turnState.basePlaybackOffsetMs -
          startedAt -
          750
        : 0;
    const previousTail = turnState.previousTail;
    const previousCaption = turnState.lastCaption;
    let staged: (string | Int16Array)[] | undefined =
      holdMs > 0 ? [] : undefined;
    const discard = () => {
      if (!staged) return;
      staged = undefined;
      turnState.previousTail = previousTail;
      turnState.lastCaption = previousCaption;
    };
    const release = () => {
      const pending = staged;
      staged = undefined;
      if (!pending) return;
      for (const part of pending) {
        if (params.signal.aborted || !params.isActive()) return;
        if (typeof part === "string") params.onTextDelta(part);
        else params.onAudioDelta(part);
      }
    };
    const output: ConsumeTurnTtsParams = staged
      ? {
          ...params,
          onTextDelta: (text) => {
            if (staged) staged.push(text);
            else params.onTextDelta(text);
          },
          onAudioDelta: (pcm) => {
            if (staged) staged.push(pcm);
            else params.onAudioDelta(pcm);
          },
        }
      : params;
    const releaseTimer = staged ? setTimeout(release, holdMs) : undefined;
    releaseTimer?.unref();
    let firstVoicedMs: number | undefined;
    let lastChunkAt: number | undefined;
    let maxChunkGapMs = 0;
    let deadline: ReturnType<typeof setTimeout> | undefined;
    const armDeadline = (ms: number) => {
      clearTimeout(deadline);
      deadline = setTimeout(() => {
        clauseState.capReason = "timeout";
        clauseAbort.abort();
      }, ms);
      deadline.unref();
    };
    if (moss) {
      const warmStream =
        this.#streamSupported && (turnState.audioStarted || retry);
      armDeadline(warmStream ? MOSS_STREAM_IDLE_MS : MOSS_FIRST_CHUNK_MS);
    }
    try {
      for await (const rawPcm of chunks) {
        if (params.signal.aborted || !params.isActive()) return;
        if (clauseState.capReason) break;
        const now = performance.now();
        const first = lastChunkAt === undefined;
        if (lastChunkAt !== undefined)
          maxChunkGapMs = Math.max(maxChunkGapMs, now - lastChunkAt);
        lastChunkAt = now;
        const voicedBefore = capper.voicedSamples;
        this.#consumeRawPcmSlices(output, clauseState, capper, rawPcm);
        if (capper.voicedSamples > 0)
          firstVoicedMs ??= Math.round(now - startedAt);
        if (clauseState.capReason) break;
        // Slow trickles of silence must not keep a stalled decoder alive.
        if (moss && first) armDeadline(MOSS_STREAM_IDLE_MS);
        else if (capper.voicedSamples > voicedBefore) deadline?.refresh();
      }
    } catch (error) {
      if (
        moss &&
        error instanceof VoiceFailure &&
        error.code === "local_tts_empty_audio" &&
        !clauseState.samples
      ) {
        clauseState.capReason ??= "no_progress";
      } else if (!clauseAbort.signal.aborted && params.isActive()) {
        discard();
        params.onProviderError(
          error instanceof Error
            ? error.message.slice(0, 200)
            : "TTS synthesis failed",
        );
        if (moss) {
          turnState.incomplete = true;
          this.#resetContext(turnState);
        }
        return;
      }
    } finally {
      clearTimeout(deadline);
      clearTimeout(releaseTimer);
      detachAbort();
    }
    if (params.signal.aborted || !params.isActive()) return;
    if (!clauseState.capReason && (!moss || capper.voicedSamples > 0)) {
      this.#emitClauseAudioChunk(output, clauseState, capper.flush(), false);
    }
    if (
      staged &&
      clauseState.capReason &&
      clauseState.capReason !== "timeout"
    ) {
      discard();
      clauseState.samples = 0;
    } else {
      release();
    }
    // A final fraction of a silent frame can wake an already drained track
    // several seconds after the last word. Count only frames we delivered.
    const discardQuietTail =
      moss &&
      clauseState.capReason &&
      capper.currentQuietSamples >= REPLY_FRAME_SAMPLES;
    const droppedSamples = discardQuietTail
      ? clauseState.samples % REPLY_FRAME_SAMPLES
      : 0;
    if (discardQuietTail || !clauseState.samples) {
      clauseState.samples -= droppedSamples;
    } else {
      clauseState.framer.flush(
        () => !params.signal.aborted && params.isActive(),
        params.onAudioDelta,
      );
    }
    if (moss && !clauseState.samples) {
      clauseState.capReason ??= "no_progress";
    }
    if (moss || clauseState.capReason) {
      this.#logClause(clauseState, capper, {
        synthMs: Math.round(performance.now() - startedAt),
        firstVoicedMs,
        maxChunkGapMs: Math.round(maxChunkGapMs),
        retry,
      });
    }
    if (moss && clauseState.capReason) {
      // A stopped decoder cannot provide reliable continuation state.
      this.#resetContext(turnState);
      if (
        !clauseState.samples &&
        !retry &&
        clauseState.capReason !== "timeout"
      ) {
        return this.#playClause(params, clause, true);
      }
      turnState.incomplete = true;
    }
    if (clauseState.samples > 0) {
      const durationMs = (clauseState.samples * 1_000) / REPLY_SAMPLE_RATE;
      if (!moss || !clauseState.capReason) {
        turnState.spokenLedger.push({
          text: clause.text,
          startMs: clauseStartMs,
          durationMs,
        });
      }
      turnState.playedCursorMs += durationMs;
      turnState.pendingPause = {
        pauseAfterMs: clause.pauseAfterMs,
        emittedTrailingQuietSamples: Math.max(
          0,
          capper.emittedTrailingQuietSamples - droppedSamples,
        ),
      };
    }
  }

  #consumeRawPcmSlices(
    params: ConsumeTurnTtsParams,
    clauseState: ClausePlaybackState,
    capper: LongSilenceCapper,
    rawPcm: Int16Array,
  ): void {
    // Inspect in 80 ms slices so a post-speech silence runaway inside a
    // batched chunk trips BEFORE any trailing phantom syllables play.
    for (
      let offset = 0;
      offset < rawPcm.length;
      offset += SILENCE_INSPECT_SLICE_SAMPLES
    ) {
      const slice = rawPcm.subarray(
        offset,
        Math.min(rawPcm.length, offset + SILENCE_INSPECT_SLICE_SAMPLES),
      );
      const capped = capper.push(slice);
      const inPackedSpeech = clauseState.packed && capper.voicedSamples > 0;
      const hitSilenceAbort =
        params.turnState.autoregressiveTts &&
        !inPackedSpeech &&
        capper.voicedSamples >=
          clauseState.caps.minVoicedBeforeSilenceAbortSamples &&
        capper.currentQuietSamples >=
          clauseState.caps.postSpeechSilenceAbortSamples;
      // Trimmed pauses do not consume the remaining speech budget. Still bound
      // the total input even if the decoder alternates quiet and short noises.
      const hitDurationCap = inPackedSpeech
        ? capper.rawSamples >= MOSS_MAX_RAW_SAMPLES ||
          capper.rawSamples - capper.trimmedSamples >=
            clauseState.caps.maxRawSamples
        : capper.rawSamples >= clauseState.caps.maxRawSamples;
      if (params.turnState.autoregressiveTts) {
        if (
          (!hitSilenceAbort &&
            capper.currentQuietSamples >=
              (inPackedSpeech
                ? MOSS_PACKED_QUIET_SAMPLES
                : MOSS_MAX_QUIET_SAMPLES)) ||
          (!capper.voicedSamples && hitDurationCap)
        ) {
          clauseState.capReason = "no_progress";
          clauseState.clauseAbort.abort();
          break;
        }
        // A silent prefix is not a first word. Only release captions and
        // playout once the stream actually crosses the quiet floor.
        if (!capper.voicedSamples) continue;
      }
      if (
        this.#emitClauseAudioChunk(
          params,
          clauseState,
          capped,
          !hitSilenceAbort && hitDurationCap,
        )
      ) {
        break;
      }
      if (hitSilenceAbort) {
        clauseState.capReason = "post_speech_silence";
        clauseState.clauseAbort.abort();
        break;
      }
      if (hitDurationCap) {
        clauseState.capReason = "duration";
        clauseState.clauseAbort.abort();
        break;
      }
    }
  }

  #emitClauseAudioChunk(
    params: ConsumeTurnTtsParams,
    clauseState: ClausePlaybackState,
    capped: Int16Array,
    forceFadeAndCut: boolean,
  ): boolean {
    if (
      capped.length === 0 ||
      clauseState.capReason ||
      params.signal.aborted ||
      !params.isActive()
    ) {
      return clauseState.capReason !== undefined;
    }
    const { turnState } = params;
    const remaining = clauseState.caps.maxRawSamples - clauseState.samples;
    if (remaining <= 0) {
      clauseState.capReason ??= "duration";
      clauseState.clauseAbort.abort();
      return true;
    }
    let bounded = capped;
    if (capped.length >= remaining || forceFadeAndCut) {
      const take = Math.min(capped.length, remaining);
      bounded = applyTailFadeOut(capped.subarray(0, take));
      clauseState.capReason ??= "duration";
      clauseState.clauseAbort.abort();
    }
    const smoothed =
      clauseState.firstChunk && turnState.previousTail.length > 0
        ? applyBoundaryCrossfade(
            turnState.previousTail,
            bounded,
            CROSSFADE_TAIL_SAMPLES,
          )
        : !turnState.audioStarted && turnState.autoregressiveTts
          ? ensureLeadingReplySilence(bounded, REPLY_SAMPLE_RATE)
          : bounded;
    clauseState.firstChunk = false;

    if (!turnState.audioStarted) {
      turnState.audioStarted = true;
      turnState.firstAudioAtMs = performance.now();
      params.onAudioStarted();
    }

    if (clauseState.samples === 0) {
      this.#emitClauseTextDelta(params, clauseState.clause.text);
    }

    const ok = clauseState.framer.push(
      smoothed,
      () => !params.signal.aborted && params.isActive(),
      params.onAudioDelta,
    );
    if (!ok) return true;

    clauseState.samples += smoothed.length;
    const tailLen = Math.min(CROSSFADE_TAIL_SAMPLES, smoothed.length);
    turnState.previousTail = smoothed.slice(smoothed.length - tailLen);
    return clauseState.capReason !== undefined;
  }

  #emitClauseTextDelta(params: ConsumeTurnTtsParams, clauseText: string): void {
    const { turnState } = params;
    const prevSpoken = turnState.lastCaption;
    turnState.lastCaption = clauseText;
    const needsSpace =
      prevSpoken !== undefined &&
      !isUnspacedScriptCodePoint(lastCodePoint(prevSpoken)) &&
      !/^\s/u.test(clauseText);
    params.onTextDelta(needsSpace ? ` ${clauseText}` : clauseText);
  }

  #logClause(
    clauseState: ClausePlaybackState,
    capper: LongSilenceCapper,
    timing: {
      synthMs: number;
      firstVoicedMs?: number;
      maxChunkGapMs: number;
      retry: boolean;
    },
  ): void {
    safeLogInfo(
      {
        voiceSessionId: this.#sessionId,
        modelId: this.#config.modelId,
        clauseIndex: clauseState.clause.index,
        capReason: clauseState.capReason,
        ...timing,
        rawDurationMs: Math.round(
          (capper.rawSamples * 1_000) / REPLY_SAMPLE_RATE,
        ),
        silenceTrimmedMs: Math.round(
          (capper.trimmedSamples * 1_000) / REPLY_SAMPLE_RATE,
        ),
        voicedDurationMs: Math.round(
          (capper.voicedSamples * 1_000) / REPLY_SAMPLE_RATE,
        ),
        cappedDurationMs: Math.round(
          (clauseState.samples * 1_000) / REPLY_SAMPLE_RATE,
        ),
      },
      clauseState.capReason
        ? "Voice cascaded live TTS clause capped"
        : "Voice cascaded live TTS clause metrics",
    );
  }

  #emitInterClausePause(
    turnState: TtsTurnPlaybackState,
    clausePauseAfterMs: number,
    emittedTrailingQuietSamples: number,
    signal: AbortSignal,
    onAudioDelta: (pcm: Int16Array) => void,
  ): void {
    // Add natural inter-clause pause right before the next clause plays,
    // deducting trailing quiet audio already emitted by the prior clause.
    // Autoregressive continuation (MOSS with contextId) synthesizes its own
    // natural sentence breath, so keep the artificial floor compact.
    const targetPauseMs = turnState.ttsContextId
      ? Math.min(clausePauseAfterMs, MOSS_CONTINUATION_INTER_CLAUSE_PAUSE_MS)
      : clausePauseAfterMs;
    const remainingPauseMs = remainingInterSegmentPauseMs(
      targetPauseMs,
      emittedTrailingQuietSamples,
      REPLY_SAMPLE_RATE,
    );
    const pauseSamples = Math.round(
      (remainingPauseMs * REPLY_SAMPLE_RATE) / 1_000,
    );
    if (pauseSamples <= 0 || signal.aborted) return;
    const pausePcm = new Int16Array(pauseSamples);
    const lastSample =
      turnState.previousTail[turnState.previousTail.length - 1] ?? 0;
    if (lastSample !== 0) {
      const fadeLen = Math.min(CROSSFADE_TAIL_SAMPLES, pauseSamples);
      for (let i = 0; i < fadeLen; i += 1) {
        const gain = 0.5 * (1 + Math.cos((Math.PI * (i + 1)) / fadeLen));
        pausePcm[i] = Math.round(lastSample * gain);
      }
    }
    for (
      let pauseOffset = 0;
      pauseOffset < pausePcm.length;
      pauseOffset += REPLY_FRAME_SAMPLES
    ) {
      onAudioDelta(
        pausePcm.slice(
          pauseOffset,
          Math.min(pausePcm.length, pauseOffset + REPLY_FRAME_SAMPLES),
        ),
      );
    }
    turnState.playedCursorMs += remainingPauseMs;
    turnState.previousTail = new Int16Array(CROSSFADE_TAIL_SAMPLES);
  }

  #checkVoice(voice?: string): void {
    if (!voice || !isFrameStreamingAutoregressiveTts(this.#config.modelId))
      return;
    this.#voice ??= voice;
    if (this.#voice !== voice)
      throw new Error("MOSS returned a different voice");
  }

  async *#streamClausePcm(
    text: string,
    signal: AbortSignal,
    contextId?: string,
  ): AsyncIterable<Int16Array> {
    const input = {
      text,
      modelId: this.#config.modelId,
      voice: this.#voice,
      speed: this.#speed,
      useGpu: this.#config.useGpu,
      keepLoadedSeconds: this.#config.keepLoadedSeconds,
      ...(contextId ? { contextId } : {}),
      signal,
    };
    const streamFn = this.#config.synthesizeStream;
    if (
      this.#streamSupported &&
      streamFn &&
      !isWholeChunkSentenceTts(this.#config.modelId)
    ) {
      let resampler: StreamingPcm16Resampler | undefined;
      let resamplerRate: number | undefined;
      try {
        for await (const chunk of streamFn(input)) {
          if (signal.aborted) return;
          if (chunk.pcm.length === 0) continue;
          this.#checkVoice(chunk.voice);
          if (chunk.sampleRate === REPLY_SAMPLE_RATE) {
            yield chunk.pcm;
          } else {
            if (!resampler || resamplerRate !== chunk.sampleRate) {
              resampler = new StreamingPcm16Resampler(
                chunk.sampleRate,
                REPLY_SAMPLE_RATE,
              );
              resamplerRate = chunk.sampleRate;
            }
            const resampled = resampler.pushSamples(chunk.pcm);
            if (resampled.length > 0) yield resampled;
          }
        }
        if (resampler && !signal.aborted) {
          const tail = resampler.flush();
          if (tail.length > 0) yield tail;
        }
        return;
      } catch (error) {
        if (signal.aborted) return;
        if (isLocalTtsStreamUnsupportedError(error)) {
          this.#streamSupported = false;
        } else {
          throw error;
        }
      }
    }
    const result: LocalTTSSynthesizeOutput =
      await this.#config.synthesize(input);
    if (!signal.aborted && result.pcm.length > 0) {
      this.#checkVoice(result.voice);
      yield resamplePcm16(result.pcm, result.sampleRate, REPLY_SAMPLE_RATE);
    }
  }
}
