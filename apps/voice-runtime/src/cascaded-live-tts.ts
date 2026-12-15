import { randomUUID } from "node:crypto";
import { log } from "@livekit/agents";
import {
  bufferOpening,
  mergeAdjacentClauses,
  stageClause,
} from "./cascaded-live-buffer.js";
import {
  ClauseFrameEmitter,
  type ClausePlaybackState,
  REPLY_FRAME_SAMPLES,
  maxClauseAudioCaps,
  consumeRawPcmSlices,
  emitClauseAudioChunk,
  emitInterClausePause,
} from "./cascaded-live-pcm.js";
import {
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
  isWholeChunkSentenceTts,
  softenAutoregressiveTtsPunctuation,
} from "./tts-text.js";
import { LongSilenceCapper } from "./tts-silence.js";
import { VoiceFailure } from "./voice-failure.js";

const REPLY_SAMPLE_RATE = DICTATION_TTS_TARGET_SAMPLE_RATE; // 24 kHz
const MOSS_FIRST_CLAUSE_MIN_WEIGHT = 80;
const MOSS_SHORT_OPENING_MIN_WEIGHT = 28;
const MOSS_FIRST_CLAUSE_FORCE_WEIGHT = 210;
const MOSS_LATER_CLAUSE_MIN_WEIGHT = 120;
const MOSS_LATER_CLAUSE_MAX_WEIGHT = 220;
const sentenceBoundaries = new Intl.Segmenter("und", {
  granularity: "sentence",
});
// A cold model load can take longer than a gap within an active stream.
const MOSS_FIRST_CHUNK_MS = 20_000;
const MOSS_STREAM_IDLE_MS = 4_000;
const MOSS_RELEASE_LEAD_MS = 750;
// Kokoro returns no audio until it has synthesized the entire request.
// Split long lists at natural pauses so the next request can finish while
// the previous one plays. Keep short sentences and phrases together.
const WHOLE_CHUNK_FIRST_CLAUSE_MIN_WEIGHT = 28;
const WHOLE_CHUNK_COMMA_MIN_WEIGHT = 45;
const WHOLE_CHUNK_FIRST_CLAUSE_FORCE_WEIGHT = 90;
const WHOLE_CHUNK_CONTINUATION_TARGET_WEIGHT = 60;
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

export interface PendingInterClausePause {
  readonly pauseAfterMs: number;
  readonly emittedTrailingQuietSamples: number;
}

export interface TtsTurnPlaybackState {
  readonly autoregressiveTts: boolean;
  readonly mergeLaterMaxWeight: number;
  ttsContextId: string | undefined;
  incomplete: boolean;
  coldStart: boolean;
  stopped?: boolean;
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

export function createCascadedClauseChunker(
  speed: number,
  modelId?: string,
): IncrementalTtsChunker {
  if (isFrameStreamingAutoregressiveTts(modelId)) {
    return new IncrementalTtsChunker({
      speed,
      firstClauseMinWeight: MOSS_FIRST_CLAUSE_MIN_WEIGHT,
      shortOpeningMinWeight: MOSS_SHORT_OPENING_MIN_WEIGHT,
      splitOpeningList: true,
      firstClauseForceWeight: MOSS_FIRST_CLAUSE_FORCE_WEIGHT,
      laterClauseMinWeight: MOSS_LATER_CLAUSE_MIN_WEIGHT,
      laterClauseMaxWeight: MOSS_LATER_CLAUSE_MAX_WEIGHT,
      splitFirstClauseOnComma: false,
    });
  }
  if (isWholeChunkSentenceTts(modelId)) {
    return new IncrementalTtsChunker({
      speed,
      firstClauseMinWeight: WHOLE_CHUNK_FIRST_CLAUSE_MIN_WEIGHT,
      firstClauseCommaMinWeight: WHOLE_CHUNK_COMMA_MIN_WEIGHT,
      laterClauseCommaMinWeight: WHOLE_CHUNK_COMMA_MIN_WEIGHT,
      laterUnspacedTargetWeight: WHOLE_CHUNK_CONTINUATION_TARGET_WEIGHT,
      firstClauseForceWeight: WHOLE_CHUNK_FIRST_CLAUSE_FORCE_WEIGHT,
      laterClauseMinWeight: WHOLE_CHUNK_COMMA_MIN_WEIGHT,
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

/** Coordinates ordered synthesis requests, cancellation and recovery. */
export class CascadedTtsPlayer {
  readonly #sessionId: string;
  readonly #connectionId: string;
  readonly #config: CascadedTtsConfig;
  readonly #warmupAbort = new AbortController();
  #speed: number;
  #streamSupported: boolean;
  #contextId: string | undefined;

  constructor(
    sessionId: string,
    connectionId: string,
    config: CascadedTtsConfig,
  ) {
    this.#sessionId = sessionId;
    this.#connectionId = connectionId;
    this.#config = config;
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
        ? // Recombine only a short tail, never two complete comma clauses.
          WHOLE_CHUNK_CONTINUATION_TARGET_WEIGHT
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
      coldStart: !params.afterTool,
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
      voice: this.#config.voice,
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
    const { turnState } = params;
    const streaming = turnState.autoregressiveTts;
    if (
      (!streaming && !isWholeChunkSentenceTts(this.#config.modelId)) ||
      turnState.update ||
      turnState.playedCursorMs > 0
    ) {
      return this.#consume(params);
    }

    return bufferOpening(params, (output, onOpening) =>
      this.#consume(output, onOpening),
    );
  }

  async #consume(
    params: ConsumeTurnTtsParams,
    onOpening?: () => void,
  ): Promise<void> {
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
      await this.#playClause(params, clause);
      if (params.turnState.stopped) return;
      if (onOpening && params.turnState.audioStarted) {
        onOpening();
        onOpening = undefined;
      }
    }
  }

  async #playClause(
    params: ConsumeTurnTtsParams,
    clause: EmittedSpeechClause,
    retry?: { replacementMs?: number },
  ): Promise<void> {
    const { turnState } = params;
    if (turnState.pendingPause) {
      const pause = turnState.pendingPause;
      turnState.pendingPause = undefined;
      emitInterClausePause(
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
    const ttsText = prepareTtsClauseText(
      clause.text,
      turnState.autoregressiveTts,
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
      packed:
        turnState.autoregressiveTts &&
        Array.from(sentenceBoundaries.segment(ttsText)).length > 1,
      clauseAbort,
      framer: new ClauseFrameEmitter(),
      samples: 0,
      generatedSamples: 0,
      capReason: undefined,
      firstChunk: true,
    };

    const moss = turnState.autoregressiveTts;
    const startedAt = performance.now();
    // While previous audio is still playing, a broken take can be replaced
    // without repeating words. Release early enough to keep playout fed.
    const holdMs =
      moss &&
      this.#streamSupported &&
      !retry &&
      turnState.firstAudioAtMs !== undefined
        ? turnState.firstAudioAtMs +
          clauseStartMs -
          turnState.basePlaybackOffsetMs -
          startedAt -
          MOSS_RELEASE_LEAD_MS
        : 0;
    const previousTail = turnState.previousTail;
    const previousCaption = turnState.lastCaption;
    const replacing = retry?.replacementMs !== undefined;
    const stage = stageClause(params, holdMs, replacing);
    try {
      await this.#synthesizeClause(
        stage.output,
        clauseState,
        capper,
        ttsText,
        startedAt,
        retry,
      );
    } finally {
      stage.stopTimer();
    }
    if (params.signal.aborted || !params.isActive()) return;
    // A caption or a partial frame is insufficient to replace playable audio.
    if (replacing && stage.pending() && clauseState.capReason) return;
    const remainingLeadMs = holdMs - (performance.now() - startedAt);
    if (
      stage.pending() &&
      remainingLeadMs > 0 &&
      clauseState.samples &&
      (clauseState.capReason === "no_progress" ||
        clauseState.capReason === "post_speech_silence")
    ) {
      // Only replace an unheard take. Keep it until the replacement actually
      // delivers audio, so an empty retry cannot erase the original words.
      const partialTail = turnState.previousTail;
      const partialCaption = turnState.lastCaption;
      turnState.previousTail = previousTail;
      turnState.lastCaption = previousCaption;
      this.#resetContext(turnState);
      await this.#playClause(params, clause, {
        replacementMs: Math.min(remainingLeadMs, MOSS_STREAM_IDLE_MS),
      });
      if (
        params.signal.aborted ||
        !params.isActive() ||
        turnState.playedCursorMs > clauseStartMs
      )
        return;
      turnState.previousTail = partialTail;
      turnState.lastCaption = partialCaption;
    }
    stage.release();
    // A final fraction of a silent frame can wake an already drained track
    // several seconds after the last word. Count only frames we delivered.
    const discardQuietTail =
      moss &&
      clauseState.capReason &&
      capper.currentQuietSamples >= REPLY_FRAME_SAMPLES;
    const droppedSamples = discardQuietTail
      ? clauseState.samples % REPLY_FRAME_SAMPLES
      : 0;
    clauseState.samples -= droppedSamples;
    if (!discardQuietTail && clauseState.samples) {
      clauseState.framer.flush(
        () => !params.signal.aborted && params.isActive(),
        params.onAudioDelta,
      );
    }
    if (clauseState.capReason) {
      // A stopped decoder cannot provide reliable continuation state.
      if (moss) this.#resetContext(turnState);
      if (
        moss &&
        !clauseState.samples &&
        !retry &&
        clauseState.capReason === "no_progress"
      ) {
        return this.#playClause(params, clause, {});
      }
      turnState.incomplete = true;
      if (!turnState.audioStarted && clauseState.capReason === "timeout")
        turnState.stopped = true;
    }
    if (clauseState.samples > 0) {
      const durationMs = (clauseState.samples * 1_000) / REPLY_SAMPLE_RATE;
      if (!clauseState.capReason) {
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

  async #synthesizeClause(
    params: ConsumeTurnTtsParams,
    clauseState: ClausePlaybackState,
    capper: LongSilenceCapper,
    ttsText: string,
    startedAt: number,
    retry?: { replacementMs?: number },
  ): Promise<void> {
    const { turnState } = params;
    const moss = turnState.autoregressiveTts;
    const { clauseAbort } = clauseState;

    const onTurnAbort = () => clauseAbort.abort();
    params.signal.addEventListener("abort", onTurnAbort, { once: true });
    const detachAbort = () =>
      params.signal.removeEventListener("abort", onTurnAbort);

    let firstVoicedMs: number | undefined;
    let firstChunkAt: number | undefined;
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
    const chunks = this.#streamClausePcm(
      ttsText,
      clauseAbort.signal,
      turnState.ttsContextId,
      () => {
        // A normal batch has its own timeout. A speculative replacement
        // must still yield to its playable backup before the track drains.
        if (retry?.replacementMs === undefined) clearTimeout(deadline);
      },
    );
    if (moss && this.#streamSupported) {
      armDeadline(
        retry?.replacementMs ??
          (turnState.coldStart ? MOSS_FIRST_CHUNK_MS : MOSS_STREAM_IDLE_MS),
      );
      turnState.coldStart = false;
    }
    try {
      for await (const rawPcm of chunks) {
        if (params.signal.aborted || !params.isActive()) return;
        if (clauseState.capReason) break;
        const now = performance.now();
        const first = firstChunkAt === undefined;
        firstChunkAt ??= now;
        if (lastChunkAt !== undefined)
          maxChunkGapMs = Math.max(maxChunkGapMs, now - lastChunkAt);
        lastChunkAt = now;
        const voicedBefore = capper.voicedSamples;
        consumeRawPcmSlices(
          params,
          clauseState,
          capper,
          rawPcm,
          now - firstChunkAt,
        );
        if (capper.voicedSamples > 0)
          firstVoicedMs ??= Math.round(now - startedAt);
        if (clauseState.capReason) break;
        // Slow trickles of silence must not keep a stalled decoder alive.
        if (moss && this.#streamSupported) {
          const replacing = retry?.replacementMs !== undefined;
          if (replacing && clauseState.samples < REPLY_FRAME_SAMPLES) continue;
          if (capper.voicedSamples > voicedBefore) {
            if (!voicedBefore || replacing) armDeadline(MOSS_STREAM_IDLE_MS);
            else deadline?.refresh();
          } else if (!retry && first) armDeadline(MOSS_STREAM_IDLE_MS);
        }
      }
    } catch (error) {
      if (
        moss &&
        error instanceof VoiceFailure &&
        (error.code === "local_tts_empty_audio" ||
          error.code === "local_tts_synthesize_empty_audio") &&
        !clauseState.samples
      ) {
        clauseState.capReason ??= "no_progress";
      } else if (!clauseAbort.signal.aborted && params.isActive()) {
        params.onProviderError(
          error instanceof Error
            ? error.message.slice(0, 200)
            : "TTS synthesis failed",
        );
        clauseState.capReason = "provider_error";
      }
    } finally {
      clearTimeout(deadline);
      detachAbort();
    }
    if (params.signal.aborted || !params.isActive()) return;
    if (!clauseState.capReason) {
      const tail = capper.flush();
      if (!moss || capper.voicedSamples > 0) {
        emitClauseAudioChunk(params, clauseState, tail, false, true);
      }
    }
    if (moss && !clauseState.samples) {
      clauseState.capReason ??= "no_progress";
    }
    if (moss || clauseState.capReason) {
      this.#logClause(clauseState, capper, {
        synthMs: Math.round(performance.now() - startedAt),
        firstVoicedMs,
        maxChunkGapMs: Math.round(maxChunkGapMs),
        retry: !!retry,
      });
    }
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

  async *#streamClausePcm(
    text: string,
    signal: AbortSignal,
    contextId: string | undefined,
    onBatchFallback: () => void,
  ): AsyncIterable<Int16Array> {
    const input = {
      text,
      modelId: this.#config.modelId,
      voice: this.#config.voice,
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
      let received = false;
      try {
        for await (const chunk of streamFn(input)) {
          if (signal.aborted) return;
          if (chunk.pcm.length === 0) continue;
          received = true;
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
        if (!received && isLocalTtsStreamUnsupportedError(error)) {
          this.#streamSupported = false;
          onBatchFallback();
        } else {
          throw error;
        }
      }
    }
    const result: LocalTTSSynthesizeOutput =
      await this.#config.synthesize(input);
    if (!signal.aborted && result.pcm.length > 0) {
      yield resamplePcm16(result.pcm, result.sampleRate, REPLY_SAMPLE_RATE);
    }
  }
}
