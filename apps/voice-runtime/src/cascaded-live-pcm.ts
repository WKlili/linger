import type {
  ConsumeTurnTtsParams,
  TtsTurnPlaybackState,
} from "./cascaded-live-tts.js";
import {
  applyBoundaryCrossfade,
  type EmittedSpeechClause,
} from "./incremental-tts-chunker.js";
import { DICTATION_TTS_TARGET_SAMPLE_RATE } from "./local-tts.js";
import {
  isUnspacedScriptCodePoint,
  lastCodePoint,
  weightedSpeechLength,
} from "./tts-text.js";
import {
  ensureLeadingReplySilence,
  type LongSilenceCapper,
  MIN_LEADING_REPLY_SILENCE_MS,
  remainingInterSegmentPauseMs,
} from "./tts-silence.js";

const REPLY_SAMPLE_RATE = DICTATION_TTS_TARGET_SAMPLE_RATE; // 24 kHz
export const REPLY_FRAME_SAMPLES = 480; // 20 ms at 24 kHz
const CROSSFADE_TAIL_SAMPLES = 120; // 5 ms at 24 kHz
const CAP_FADEOUT_SAMPLES = 240; // 10 ms at 24 kHz
// Check MOSS at the same resolution as LongSilenceCapper so the transport
// cannot change whether speech after a quiet interval crosses the stop limit.
const MOSS_WINDOW_SAMPLES = REPLY_SAMPLE_RATE / 100;
const MOSS_ONSET_SAMPLES =
  (REPLY_SAMPLE_RATE * MIN_LEADING_REPLY_SILENCE_MS) / 1000;
const SILENCE_INSPECT_SLICE_SAMPLES = 1_920;
const MOSS_POST_SPEECH_SILENCE_ABORT_SECONDS = 2.5;
// A short opening sound must not disable silence recovery for a long prompt.
const MOSS_MAX_QUIET_SAMPLES = REPLY_SAMPLE_RATE * 3.5;
// A sentence boundary can produce several seconds of PCM in much less wall
// time. The stream deadline still bounds the wait for the next spoken frame.
const MOSS_PACKED_QUIET_SAMPLES = REPLY_SAMPLE_RATE * 6;
const MOSS_MAX_RAW_SAMPLES = REPLY_SAMPLE_RATE * 30;
const MOSS_CONTINUATION_INTER_CLAUSE_PAUSE_MS = 240;
// Includes the track timeout when a stalled stream has less than one
// playback buffer ready at release.
export const MAX_STREAM_START_MS = 1_500;

interface ClauseAudioCaps {
  readonly maxRawSamples: number;
  readonly minVoicedBeforeSilenceAbortSamples: number;
  readonly postSpeechSilenceAbortSamples: number;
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

function applyTailFadeOut(pcm: Int16Array): Int16Array {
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

/**
 * Stages variable-length PCM chunks into exact 20 ms (480-sample) frames so
 * LiveVoiceWorker playout never receives ragged partial frames mid-clause.
 */
export class ClauseFrameEmitter {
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

export interface ClausePlaybackState {
  readonly clause: EmittedSpeechClause;
  readonly caps: ClauseAudioCaps;
  readonly packed: boolean;
  readonly clauseAbort: AbortController;
  readonly framer: ClauseFrameEmitter;
  samples: number;
  generatedSamples: number;
  onset?: Int16Array;
  boundaryTail?: Int16Array;
  capReason:
    | "duration"
    | "post_speech_silence"
    | "no_progress"
    | "timeout"
    | "provider_error"
    | undefined;
  firstChunk: boolean;
}

export function consumeRawPcmSlices(
  params: ConsumeTurnTtsParams,
  clauseState: ClausePlaybackState,
  capper: LongSilenceCapper,
  rawPcm: Int16Array,
  streamElapsedMs: number,
): void {
  const moss = params.turnState.autoregressiveTts;
  const stride = moss ? MOSS_WINDOW_SAMPLES : SILENCE_INSPECT_SLICE_SAMPLES;
  for (let offset = 0; offset < rawPcm.length; offset += stride) {
    const slice = rawPcm.subarray(offset, offset + stride);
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
    const hitDurationCap = params.turnState.autoregressiveTts
      ? capper.rawSamples > MOSS_MAX_RAW_SAMPLES
      : capper.rawSamples >= clauseState.caps.maxRawSamples;
    if (params.turnState.autoregressiveTts) {
      // A fast decoder can emit seconds of quiet while the listener waits
      // less than one second. Allow that only during a fast start.
      const fastPrefix =
        !capper.voicedSamples && streamElapsedMs < MAX_STREAM_START_MS;
      const quietLimit =
        inPackedSpeech || fastPrefix
          ? MOSS_PACKED_QUIET_SAMPLES
          : MOSS_MAX_QUIET_SAMPLES;
      if (
        (!hitSilenceAbort && capper.currentQuietSamples >= quietLimit) ||
        (!capper.voicedSamples && hitDurationCap)
      ) {
        clauseState.capReason = "no_progress";
        clauseState.clauseAbort.abort();
        break;
      }
      // A silent prefix is not a first word. Only release captions and
      // playout once the stream actually crosses the quiet floor.
      if (!capper.voicedSamples) {
        // Preserve quiet consonants across packet boundaries. Older quiet
        // samples can be replaced by the normal wake-up padding.
        if (capped.length) {
          const onset = clauseState.onset ?? new Int16Array(0);
          const joined = new Int16Array(onset.length + capped.length);
          joined.set(onset);
          joined.set(capped, onset.length);
          clauseState.onset = joined.subarray(
            Math.max(0, joined.length - MOSS_ONSET_SAMPLES),
          );
        }
        continue;
      }
    }
    if (
      emitClauseAudioChunk(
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

export function emitClauseAudioChunk(
  params: ConsumeTurnTtsParams,
  clauseState: ClausePlaybackState,
  capped: Int16Array,
  forceFadeAndCut: boolean,
  final = false,
): boolean {
  // At an exact boundary, distinguish a natural end from overflow before
  // fading and declaring a cutoff. Hold only the final inspection window.
  if (clauseState.boundaryTail && (final || capped.length || forceFadeAndCut)) {
    forceFadeAndCut ||= capped.length > 0;
    capped = clauseState.boundaryTail;
    clauseState.boundaryTail = undefined;
  }
  if (
    capped.length === 0 ||
    clauseState.capReason ||
    params.signal.aborted ||
    !params.isActive()
  ) {
    return clauseState.capReason !== undefined;
  }
  const { turnState } = params;
  const remaining =
    clauseState.caps.maxRawSamples - clauseState.generatedSamples;
  if (remaining <= 0) {
    clauseState.capReason ??= "duration";
    clauseState.clauseAbort.abort();
    return true;
  }
  if (
    !forceFadeAndCut &&
    !final &&
    turnState.autoregressiveTts &&
    capped.length === remaining
  ) {
    clauseState.boundaryTail = capped;
    return false;
  }
  let bounded = capped;
  if (capped.length > remaining || forceFadeAndCut) {
    const take = Math.min(capped.length, remaining);
    bounded = applyTailFadeOut(capped.subarray(0, take));
    clauseState.capReason ??= "duration";
    clauseState.clauseAbort.abort();
  }
  const generated = bounded.length;
  if (clauseState.onset) {
    const onset = clauseState.onset;
    clauseState.onset = undefined;
    const joined = new Int16Array(onset.length + bounded.length);
    joined.set(onset);
    joined.set(bounded, onset.length);
    bounded = joined;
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
    emitClauseTextDelta(params, clauseState.clause.text);
  }

  const ok = clauseState.framer.push(
    smoothed,
    () => !params.signal.aborted && params.isActive(),
    params.onAudioDelta,
  );
  if (!ok) return true;

  // Startup padding advances playback, never the model's speech budget.
  clauseState.generatedSamples += generated;
  clauseState.samples += smoothed.length;
  const tailLen = Math.min(CROSSFADE_TAIL_SAMPLES, smoothed.length);
  turnState.previousTail = smoothed.slice(smoothed.length - tailLen);
  return clauseState.capReason !== undefined;
}

function emitClauseTextDelta(
  params: ConsumeTurnTtsParams,
  clauseText: string,
): void {
  const { turnState } = params;
  const prevSpoken = turnState.lastCaption;
  turnState.lastCaption = clauseText;
  const needsSpace =
    prevSpoken !== undefined &&
    !isUnspacedScriptCodePoint(lastCodePoint(prevSpoken)) &&
    !/^\s/u.test(clauseText);
  params.onTextDelta(needsSpace ? ` ${clauseText}` : clauseText);
}

export function emitInterClausePause(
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
