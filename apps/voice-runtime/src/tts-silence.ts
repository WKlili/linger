// Some local TTS models (MOSS-TTS-Nano among them) sample silent stretches of
// one to several seconds mid-utterance, and can run on for seconds of silence
// after a very short input. A reply keeps at most this much of any quiet
// stretch the model generated; pauses inserted between chunks are separate.
const MAX_QUIET_MS = 500;
const WINDOW_MS = 10;
// A window whose peak stays at or under this level (about -35 dBFS) is quiet.
const QUIET_PEAK = 600;
// Short raised-cosine ramp applied when speech resumes right after digital
// silence so a spliced voice onset never clicks.
const VOICED_RECOVERY_FADE_MS = 5;
const SILENT_PREVOICE_PEAK = 60;
export const MIN_LEADING_REPLY_SILENCE_MS = 100;

function writeFadeOut(
  out: Int16Array,
  offset: number,
  samples: Int16Array,
): number {
  const n = samples.length;
  for (let i = 0; i < n; i += 1) {
    const gain = 0.5 * (1 + Math.cos((Math.PI * (i + 1)) / n));
    out[offset + i] = Math.round(samples[i]! * gain);
  }
  return offset + n;
}

function writeFadeIn(
  out: Int16Array,
  offset: number,
  samples: Int16Array,
): number {
  const n = samples.length;
  for (let i = 0; i < n; i += 1) {
    const gain = 0.5 * (1 - Math.cos((Math.PI * i) / n));
    out[offset + i] = Math.round(samples[i]! * gain);
  }
  return offset + n;
}

/**
 * Drops the part of every quiet stretch beyond 500 ms from mono PCM16 as it
 * streams, so a model-generated gap never outlasts a natural pause. When a
 * quiet stretch is trimmed, the cut-entry window fades out to zero and the
 * final dropped quiet window immediately preceding resumed speech fades back
 * in so breath and consonant onsets stay intact without clicks. Output is the
 * same however the input is split across push() calls.
 */
export class LongSilenceCapper {
  readonly #windowSamples: number;
  readonly #maxQuietSamples: number;
  readonly #holdThresholdSamples: number;
  readonly #voicedRecoveryFadeSamples: number;
  readonly #pending: Int16Array;
  #pendingLength = 0;
  // Buffers up to the final two 10 ms windows before MAX_QUIET_MS so stretches
  // <= 500 ms pass through untouched, while stretches > 500 ms fade out at
  // 490 ms and reserve 10 ms for the pre-voice recovery window.
  readonly #held: Int16Array;
  #heldLength = 0;
  readonly #lastDropped: Int16Array;
  #lastDroppedLength = 0;
  #quietSamples = 0;
  #emittedQuietSamples = 0;
  #trimmedInStretch = 0;
  #trimmedSamples = 0;
  #rawSamples = 0;
  #voicedSamples = 0;

  constructor(sampleRate: number) {
    this.#windowSamples = Math.max(
      1,
      Math.round((sampleRate * WINDOW_MS) / 1_000),
    );
    this.#maxQuietSamples = Math.round((sampleRate * MAX_QUIET_MS) / 1_000);
    this.#holdThresholdSamples = Math.max(
      0,
      this.#maxQuietSamples - 2 * this.#windowSamples,
    );
    this.#voicedRecoveryFadeSamples = Math.max(
      1,
      Math.round((sampleRate * VOICED_RECOVERY_FADE_MS) / 1_000),
    );
    this.#pending = new Int16Array(this.#windowSamples);
    this.#held = new Int16Array(
      Math.max(0, this.#maxQuietSamples - this.#holdThresholdSamples),
    );
    this.#lastDropped = new Int16Array(this.#windowSamples);
  }

  /** Samples removed so far. */
  get trimmedSamples(): number {
    return this.#trimmedSamples;
  }

  /** Total samples inspected across completed windows before silence trimming. */
  get rawSamples(): number {
    return this.#rawSamples;
  }

  /** Total samples in windows exceeding the quiet amplitude floor. */
  get voicedSamples(): number {
    return this.#voicedSamples;
  }

  /** Length of the current trailing consecutive quiet stretch in raw input samples. */
  get currentQuietSamples(): number {
    return this.#quietSamples;
  }

  /** Length of the current trailing consecutive quiet stretch actually emitted. */
  get emittedTrailingQuietSamples(): number {
    return this.#emittedQuietSamples;
  }

  /** Returns the samples to play now; a partial window waits for more input. */
  push(pcm: Int16Array): Int16Array {
    const out = new Int16Array(
      this.#heldLength +
        this.#lastDroppedLength +
        this.#pendingLength +
        pcm.length,
    );
    let written = 0;
    let offset = 0;
    while (offset < pcm.length) {
      const take = Math.min(
        this.#windowSamples - this.#pendingLength,
        pcm.length - offset,
      );
      this.#pending.set(
        pcm.subarray(offset, offset + take),
        this.#pendingLength,
      );
      this.#pendingLength += take;
      offset += take;
      if (this.#pendingLength === this.#windowSamples) {
        written = this.#emitWindow(out, written);
      }
    }
    return out.subarray(0, written);
  }

  /** Returns the held partial window at the end of an utterance. */
  flush(): Int16Array {
    const out = new Int16Array(
      this.#heldLength + this.#lastDroppedLength + this.#pendingLength,
    );
    let written = 0;
    if (this.#pendingLength > 0) {
      written = this.#emitWindow(out, written);
    }
    if (this.#heldLength > 0) {
      out.set(this.#held.subarray(0, this.#heldLength), written);
      written += this.#heldLength;
      this.#emittedQuietSamples += this.#heldLength;
      this.#heldLength = 0;
    }
    return out.subarray(0, written);
  }

  #emitWindow(out: Int16Array, written: number): number {
    const window = this.#pending.subarray(0, this.#pendingLength);
    this.#pendingLength = 0;
    this.#rawSamples += window.length;
    let peak = 0;
    for (const sample of window) peak = Math.max(peak, Math.abs(sample));
    if (peak > QUIET_PEAK) {
      if (this.#heldLength > 0) {
        out.set(this.#held.subarray(0, this.#heldLength), written);
        written += this.#heldLength;
        this.#heldLength = 0;
      }
      let fadeVoicedOnset = false;
      if (this.#trimmedInStretch > 0 && this.#lastDroppedLength > 0) {
        let preVoicePeak = 0;
        for (let i = 0; i < this.#lastDroppedLength; i += 1) {
          preVoicePeak = Math.max(
            preVoicePeak,
            Math.abs(this.#lastDropped[i]!),
          );
        }
        written = writeFadeIn(
          out,
          written,
          this.#lastDropped.subarray(0, this.#lastDroppedLength),
        );
        this.#trimmedSamples -= this.#lastDroppedLength;
        this.#lastDroppedLength = 0;
        fadeVoicedOnset = preVoicePeak <= SILENT_PREVOICE_PEAK;
      }
      this.#quietSamples = 0;
      this.#emittedQuietSamples = 0;
      this.#trimmedInStretch = 0;
      this.#voicedSamples += window.length;
      if (fadeVoicedOnset) {
        const fadeLen = Math.min(
          this.#voicedRecoveryFadeSamples,
          window.length,
        );
        written = writeFadeIn(out, written, window.subarray(0, fadeLen));
        if (fadeLen < window.length) {
          out.set(window.subarray(fadeLen), written);
          written += window.length - fadeLen;
        }
      } else {
        out.set(window, written);
        written += window.length;
      }
      return written;
    }

    if (this.#trimmedInStretch > 0) {
      this.#quietSamples += window.length;
      this.#trimmedSamples += window.length;
      this.#trimmedInStretch += window.length;
      this.#lastDropped.set(window);
      this.#lastDroppedLength = window.length;
      return written;
    }

    const remainingBeforeHold = Math.max(
      0,
      this.#holdThresholdSamples - this.#quietSamples,
    );
    const directKeep = Math.min(window.length, remainingBeforeHold);
    if (directKeep > 0) {
      out.set(window.subarray(0, directKeep), written);
      written += directKeep;
      this.#emittedQuietSamples += directKeep;
    }

    const afterDirect = window.subarray(directKeep);
    const remainingHoldCap = this.#held.length - this.#heldLength;
    if (afterDirect.length <= remainingHoldCap) {
      this.#held.set(afterDirect, this.#heldLength);
      this.#heldLength += afterDirect.length;
      this.#quietSamples += window.length;
      return written;
    }

    const fadeLen = Math.min(this.#windowSamples, this.#heldLength);
    if (fadeLen > 0) {
      written = writeFadeOut(out, written, this.#held.subarray(0, fadeLen));
      this.#emittedQuietSamples += fadeLen;
    }
    const droppedHeld = this.#heldLength - fadeLen;
    this.#heldLength = 0;
    const droppedNow = droppedHeld + afterDirect.length;
    this.#quietSamples += window.length;
    this.#trimmedSamples += droppedNow;
    this.#trimmedInStretch += droppedNow;
    this.#lastDropped.set(afterDirect);
    this.#lastDroppedLength = afterDirect.length;
    return written;
  }
}

/**
 * Ensures a cold-start autoregressive reply begins with at least
 * `minLeadingMs` of quiet audio so WebRTC DTX wake-up, browser jitter buffers,
 * and speaker/headphone output gates do not swallow the opening syllable when
 * speech starts right at sample 0.
 */
export function ensureLeadingReplySilence(
  pcm: Int16Array,
  sampleRate: number,
  minLeadingMs = MIN_LEADING_REPLY_SILENCE_MS,
): Int16Array {
  if (pcm.length === 0 || sampleRate <= 0 || minLeadingMs <= 0) {
    return pcm;
  }
  const minLeadingSamples = Math.round((sampleRate * minLeadingMs) / 1_000);
  const scanLimit = Math.min(pcm.length, minLeadingSamples);
  let existingQuiet = 0;
  while (
    existingQuiet < scanLimit &&
    Math.abs(pcm[existingQuiet]!) <= QUIET_PEAK
  ) {
    existingQuiet += 1;
  }
  const padSamples = minLeadingSamples - existingQuiet;
  if (padSamples <= 0) return pcm;
  const out = new Int16Array(padSamples + pcm.length);
  out.set(pcm, padSamples);
  if (Math.abs(pcm[0]!) > SILENT_PREVOICE_PEAK) {
    const fadeSamples = Math.min(
      pcm.length,
      Math.max(1, Math.round((sampleRate * VOICED_RECOVERY_FADE_MS) / 1_000)),
    );
    writeFadeIn(out, padSamples, pcm.subarray(0, fadeSamples));
  }
  return out;
}

/**
 * Computes how many milliseconds of silence remain to be inserted between
 * synthesized segments after accounting for quiet audio already emitted at
 * the tail of the previous segment.
 */
export function remainingInterSegmentPauseMs(
  targetPauseMs: number,
  trailingQuietSamples: number,
  sampleRate: number,
): number {
  if (targetPauseMs <= 0) return 0;
  const trailingQuietMs =
    sampleRate > 0 ? (trailingQuietSamples * 1_000) / sampleRate : 0;
  const remaining = targetPauseMs - trailingQuietMs;
  if (remaining <= 0) return 0;
  return Math.round(remaining / 20) * 20;
}

/** Caps long quiet stretches in one complete utterance. */
export function capLongSilences(
  pcm: Int16Array,
  sampleRate: number,
): {
  readonly pcm: Int16Array;
  readonly trimmedSamples: number;
  readonly trailingQuietSamples: number;
} {
  const capper = new LongSilenceCapper(sampleRate);
  const head = capper.push(pcm);
  const tail = capper.flush();
  const capped = new Int16Array(head.length + tail.length);
  capped.set(head);
  capped.set(tail, head.length);
  return {
    pcm: capped,
    trimmedSamples: capper.trimmedSamples,
    trailingQuietSamples: capper.emittedTrailingQuietSamples,
  };
}
