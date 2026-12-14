import { createRequire } from "node:module";
import { log } from "@livekit/agents";
import { weightedSpeechLength } from "./tts-text.js";
import type { SpeechActivity } from "./voice-activity.js";

function safeLogWarn(fields: Record<string, unknown>, message: string): void {
  try {
    log().warn(fields, message);
  } catch {
    // @livekit/agents logger is uninitialized in standalone unit harnesses.
  }
}

const requireNative = createRequire(import.meta.url);
const SAMPLE_RATE_16K = 16_000;
const SAMPLES_PER_MS_16K = SAMPLE_RATE_16K / 1_000;
const LOCAL_INFERENCE_MAX_SAMPLES = 19_200; // 1.2 s @ 16 kHz (38.4 KB)
const ROLLING_WINDOW_SAMPLES = LOCAL_INFERENCE_MAX_SAMPLES;

/**
 * Predicts the probability in [0, 1] that the user has finished their turn
 * given a trailing mono 16 kHz int16 PCM window.
 *
 * Compatible with `@livekit/local-inference` native EOT (~10 ms) as well as
 * Pipecat's Smart Turn v3 ONNX model.
 */
export interface EndOfTurnDetector {
  predict(pcm16k: Int16Array): Promise<number>;
}

/**
 * Default acoustic end-of-turn detector backed by `@livekit/local-inference`
 * running on libuv's worker thread pool (~10 ms inference, non-blocking).
 */
export class LocalInferenceEotDetector implements EndOfTurnDetector {
  static prewarm(): void {
    try {
      const native = requireNative(
        "@livekit/local-inference",
      ) as typeof import("@livekit/local-inference");
      native.initEot();
    } catch {
      // Fall back gracefully if native binding is unavailable in a test env.
    }
  }

  static open(): LocalInferenceEotDetector {
    const native = requireNative(
      "@livekit/local-inference",
    ) as typeof import("@livekit/local-inference");
    return new LocalInferenceEotDetector(native.predict);
  }

  readonly #predict: (pcm: Int16Array) => Promise<number>;

  constructor(predictFn: (pcm: Int16Array) => Promise<number>) {
    this.#predict = predictFn;
  }

  async predict(pcm16k: Int16Array): Promise<number> {
    // @livekit/local-inference accepts at most 1.2 s (19,200 samples) and
    // evaluates the trailing acoustic contour of the utterance.
    const window =
      pcm16k.length > LOCAL_INFERENCE_MAX_SAMPLES
        ? pcm16k.subarray(pcm16k.length - LOCAL_INFERENCE_MAX_SAMPLES)
        : pcm16k;
    const score = await this.#predict(window);
    if (!Number.isFinite(score)) return 0.5;
    return Math.max(0, Math.min(1, score));
  }
}

export type TurnControllerEvent =
  | { readonly type: "speech_started" }
  | {
      readonly type: "request_final";
    }
  | {
      readonly type: "asr_timeout";
      readonly transcript: string;
    }
  | {
      readonly type: "commit";
      readonly transcript: string;
      readonly eotProbability: number;
      readonly eouWaitMs: number;
      readonly eotInferenceMs: number;
    };

export interface TurnControllerOptions {
  readonly eotDetector?: EndOfTurnDetector;
  /** Silence duration before running acoustic EOT evaluation. */
  readonly preemptSilenceMs?: number;
  /** Commit threshold when EOT predicts confident turn completion (>= 0.72). */
  readonly fastCommitSilenceMs?: number;
  /** Commit threshold when EOT is uncertain (0.40..0.72). */
  readonly mediumCommitSilenceMs?: number;
  /** Commit threshold when EOT predicts mid-thought pause (< 0.40). */
  readonly patientCommitSilenceMs?: number;
  /** Cap wait for very short confirmations ("yes", "ok", etc.) to avoid stalls. */
  readonly shortUtteranceSilenceMs?: number;
  /** Minimum silence after speech resumes before the previous answer was audible. */
  readonly resumedCommitSilenceMs?: number;
  /** High-confidence threshold for fast commit. */
  readonly fastCommitProbability?: number;
  /** Medium-confidence threshold. */
  readonly mediumCommitProbability?: number;
  /** Maximum additional silence to hold a turn open waiting for delayed/batch local ASR. */
  readonly maxAsrWaitMs?: number;
  /**
   * When true (for segment-based local ASR such as SenseVoice/Qwen3-ASR),
   * partials only drive live captions while commit waits for a fresh `final`
   * covering the audio up to the current pause so trailing words are never
   * truncated.
   */
  readonly requireFinalForCommit?: boolean;
}

type TurnControllerState =
  | "idle"
  | "speaking"
  | "awaiting_any"
  | "awaiting_final";

/**
 * Acoustic turn controller combining Silero VAD activity with neural
 * End-of-Turn (EOT) probability.
 *
 * Advances strictly on the 16 kHz audio sample clock so deterministic unit
 * tests and real-time benchmarks agree to the millisecond.
 */
export class AcousticTurnController {
  readonly #eotDetector?: EndOfTurnDetector;
  readonly #preemptSilenceMs: number;
  readonly #fastCommitSilenceMs: number;
  readonly #mediumCommitSilenceMs: number;
  readonly #patientCommitSilenceMs: number;
  readonly #shortUtteranceSilenceMs: number;
  readonly #resumedCommitSilenceMs: number;
  readonly #fastCommitProbability: number;
  readonly #mediumCommitProbability: number;
  readonly #maxAsrWaitMs: number;
  readonly #requireFinalForCommit: boolean;

  readonly #ring = new Int16Array(ROLLING_WINDOW_SAMPLES);
  #ringLength = 0;
  #ringWritePos = 0;

  #state: TurnControllerState = "idle";
  #turnGeneration = 0;
  #eotPendingGeneration: number | undefined;
  #lastSpeechSample = 0;
  #latestTranscript = "";
  #hasFreshFinal = false;
  #eotEvaluatedForPause = false;
  #eotProbability = 0.5;
  #eotInferenceMs = 0;
  #awaitingEouWaitMs = 0;
  #awaitingEotProbability = 0.5;
  #awaitingEotInferenceMs = 0;

  constructor(options: TurnControllerOptions = {}) {
    this.#eotDetector = options.eotDetector;
    this.#preemptSilenceMs = options.preemptSilenceMs ?? 160;
    this.#fastCommitSilenceMs = options.fastCommitSilenceMs ?? 180;
    this.#mediumCommitSilenceMs = options.mediumCommitSilenceMs ?? 450;
    this.#patientCommitSilenceMs = options.patientCommitSilenceMs ?? 900;
    this.#shortUtteranceSilenceMs = options.shortUtteranceSilenceMs ?? 240;
    this.#resumedCommitSilenceMs = options.resumedCommitSilenceMs ?? 0;
    this.#fastCommitProbability = options.fastCommitProbability ?? 0.72;
    this.#mediumCommitProbability = options.mediumCommitProbability ?? 0.4;
    this.#maxAsrWaitMs = options.maxAsrWaitMs ?? 5_000;
    this.#requireFinalForCommit = options.requireFinalForCommit ?? false;
  }

  get inTurn(): boolean {
    return this.#state !== "idle";
  }

  /** Appends 16 kHz mono PCM into the rolling 1.2 s acoustic buffer for EOT. */
  pushAudio16k(frame: Int16Array): void {
    if (frame.length === 0) return;
    if (frame.length >= ROLLING_WINDOW_SAMPLES) {
      this.#ring.set(frame.subarray(frame.length - ROLLING_WINDOW_SAMPLES), 0);
      this.#ringWritePos = 0;
      this.#ringLength = ROLLING_WINDOW_SAMPLES;
      return;
    }
    const firstPart = Math.min(
      frame.length,
      ROLLING_WINDOW_SAMPLES - this.#ringWritePos,
    );
    this.#ring.set(frame.subarray(0, firstPart), this.#ringWritePos);
    const remaining = frame.length - firstPart;
    if (remaining > 0) {
      this.#ring.set(frame.subarray(firstPart), 0);
    }
    this.#ringWritePos =
      (this.#ringWritePos + frame.length) % ROLLING_WINDOW_SAMPLES;
    this.#ringLength = Math.min(
      ROLLING_WINDOW_SAMPLES,
      this.#ringLength + frame.length,
    );
  }

  /** Updates the latest ASR transcript (partial or final) for the active turn. */
  updateTranscript(text: string): void {
    const trimmed = text.trim();
    if (trimmed) {
      this.#latestTranscript = trimmed;
    }
  }

  /**
   * Feeds a transcript update and immediately emits a commit when the turn
   * already passed its silence threshold while waiting for delayed/batch ASR.
   */
  onTranscript(
    text: string,
    options?: { readonly isFinal?: boolean; readonly endOffsetMs?: number },
  ): TurnControllerEvent[] {
    const trimmed = text.trim();
    if (!trimmed) return [];
    const isFinal = options?.isFinal ?? false;
    const coversLatestSpeech =
      options?.endOffsetMs === undefined ||
      options.endOffsetMs * SAMPLES_PER_MS_16K >= this.#lastSpeechSample;
    const isFreshFinal = isFinal && coversLatestSpeech;
    this.#latestTranscript = trimmed;
    if (isFreshFinal) {
      this.#hasFreshFinal = true;
    }

    if (this.#state === "awaiting_any" || this.#state === "awaiting_final") {
      if (this.#state === "awaiting_final" && !isFreshFinal) {
        return [];
      }
      const eotProbability = this.#awaitingEotProbability;
      const eouWaitMs = this.#awaitingEouWaitMs;
      const eotInferenceMs = this.#awaitingEotInferenceMs;
      this.#resetTurnState();
      return [
        {
          type: "commit",
          transcript: trimmed,
          eotProbability,
          eouWaitMs,
          eotInferenceMs,
        },
      ];
    }

    return [];
  }

  /**
   * Resolves a pending `request_final` flush when the ASR stream confirms
   * finalization with no additional `final` text (e.g. noise or empty decode).
   */
  onFinalizationAck(): TurnControllerEvent[] {
    if (this.#state !== "awaiting_any" && this.#state !== "awaiting_final") {
      return [];
    }
    const fallbackTranscript = this.#latestTranscript;
    const eotProbability = this.#awaitingEotProbability;
    const eouWaitMs = this.#awaitingEouWaitMs;
    const eotInferenceMs = this.#awaitingEotInferenceMs;
    this.#resetTurnState();
    if (!fallbackTranscript) return [];
    return [
      {
        type: "commit",
        transcript: fallbackTranscript,
        eotProbability,
        eouWaitMs,
        eotInferenceMs,
      },
    ];
  }

  /**
   * Flushes an active utterance when the user mutes the microphone so the turn
   * commits cleanly instead of waiting indefinitely for silence frames.
   */
  flushOnMute(options?: {
    readonly supportsFinalize?: boolean;
  }): TurnControllerEvent[] {
    if (this.#state === "idle") return [];
    this.#turnGeneration += 1;
    const waitForFinal =
      (this.#requireFinalForCommit || options?.supportsFinalize === true) &&
      !this.#hasFreshFinal;
    if (waitForFinal) {
      if (this.#state === "awaiting_final") return [];
      this.#state = "awaiting_final";
      this.#awaitingEouWaitMs = 0;
      this.#awaitingEotProbability = 1;
      this.#awaitingEotInferenceMs = 0;
      return [{ type: "request_final" }];
    }
    const committed = this.#latestTranscript;
    this.#resetTurnState();
    if (!committed) return [];
    return [
      {
        type: "commit",
        transcript: committed,
        eotProbability: 1,
        eouWaitMs: 0,
        eotInferenceMs: 0,
      },
    ];
  }

  /** Resets active turn state (e.g. after barge-in or session reset). */
  reset(): void {
    this.#resetTurnState();
    this.#eotProbability = 0.5;
    this.#eotInferenceMs = 0;
  }

  /**
   * Advances the turn state machine with one Silero VAD observation.
   */
  async onVadActivity(
    activity: SpeechActivity,
    resumed = false,
  ): Promise<TurnControllerEvent[]> {
    const events: TurnControllerEvent[] = [];

    if (activity.speech) {
      this.#turnGeneration += 1;
      if (this.#state === "idle") {
        this.#state = "speaking";
        this.#latestTranscript = "";
        this.#hasFreshFinal = false;
        events.push({ type: "speech_started" });
      } else {
        this.#state = "speaking";
      }
      this.#hasFreshFinal = false;
      this.#lastSpeechSample = activity.throughSample;
      this.#eotEvaluatedForPause = false;
      return events;
    }

    if (this.#state === "idle") return events;

    const silenceMs = Math.max(
      0,
      (activity.throughSample - this.#lastSpeechSample) / SAMPLES_PER_MS_16K,
    );

    if (
      !this.#eotEvaluatedForPause &&
      this.#eotPendingGeneration !== this.#turnGeneration &&
      silenceMs >= this.#preemptSilenceMs
    ) {
      if (this.#eotDetector && this.#ringLength > 0) {
        const generation = this.#turnGeneration;
        this.#eotPendingGeneration = generation;
        const started = performance.now();
        let predicted: number;
        try {
          predicted = await this.#eotDetector.predict(
            this.#snapshotAudioWindow(),
          );
        } catch (error) {
          safeLogWarn(
            {
              error:
                error instanceof Error
                  ? error.message.slice(0, 200)
                  : "EOT prediction failed",
            },
            "Voice cascaded live EOT prediction failed; falling back to default score",
          );
          predicted = 0.6;
        } finally {
          if (this.#eotPendingGeneration === generation) {
            this.#eotPendingGeneration = undefined;
          }
        }
        // Discard stale EOT results when speech resumed, the turn committed,
        // or the controller was flushed/reset while predict() was awaiting.
        if (generation !== this.#turnGeneration || !this.inTurn) {
          return events;
        }
        this.#eotProbability = Number.isFinite(predicted)
          ? Math.max(0, Math.min(1, predicted))
          : 0.6;
        this.#eotInferenceMs = performance.now() - started;
        this.#eotEvaluatedForPause = true;
      } else {
        this.#eotProbability = 0.6;
        this.#eotInferenceMs = 0;
        this.#eotEvaluatedForPause = true;
      }
    }

    if (!this.#eotEvaluatedForPause) {
      return events;
    }

    const commitTargetMs = Math.max(
      resumed ? this.#resumedCommitSilenceMs : 0,
      this.#resolveCommitSilenceMs(
        this.#eotProbability,
        this.#latestTranscript,
      ),
    );

    const transcriptReady =
      this.#latestTranscript.length > 0 &&
      (!this.#requireFinalForCommit || this.#hasFreshFinal);

    if (silenceMs >= commitTargetMs) {
      const committed = this.#latestTranscript;
      const eotProbability = this.#eotProbability;
      const eotInferenceMs = this.#eotInferenceMs;
      if (transcriptReady) {
        this.#resetTurnState();
        events.push({
          type: "commit",
          transcript: committed,
          eotProbability,
          eouWaitMs: Math.round(silenceMs),
          eotInferenceMs,
        });
      } else if (silenceMs < commitTargetMs + this.#maxAsrWaitMs) {
        // Hold the turn open for delayed ASR so the utterance finishes decoding
        // before commit; local segment ASR explicitly requests finalization.
        if (this.#state === "speaking") {
          this.#state = this.#requireFinalForCommit
            ? "awaiting_final"
            : "awaiting_any";
          this.#awaitingEouWaitMs = Math.round(silenceMs);
          this.#awaitingEotProbability = eotProbability;
          this.#awaitingEotInferenceMs = eotInferenceMs;
          if (this.#requireFinalForCommit) {
            events.push({ type: "request_final" });
          }
        }
      } else {
        // Sustained silence with no fresh final transcript from ASR.
        const fallbackTranscript = this.#latestTranscript;
        this.#resetTurnState();
        events.push({
          type: "asr_timeout",
          transcript: fallbackTranscript,
        });
      }
    }

    return events;
  }

  #resetTurnState(): void {
    this.#turnGeneration += 1;
    this.#state = "idle";
    this.#latestTranscript = "";
    this.#hasFreshFinal = false;
    this.#eotEvaluatedForPause = false;
  }

  #resolveCommitSilenceMs(probability: number, transcript: string): number {
    if (probability >= this.#fastCommitProbability) {
      return this.#fastCommitSilenceMs;
    }
    const isShortUtterance =
      (!this.#requireFinalForCommit || this.#hasFreshFinal) &&
      transcript.length > 0 &&
      weightedSpeechLength(transcript) <= 14;
    if (isShortUtterance && probability >= 0.35) {
      return this.#shortUtteranceSilenceMs;
    }
    if (probability >= this.#mediumCommitProbability) {
      return this.#mediumCommitSilenceMs;
    }
    return this.#patientCommitSilenceMs;
  }

  #snapshotAudioWindow(): Int16Array {
    if (this.#ringLength < ROLLING_WINDOW_SAMPLES) {
      return this.#ring.slice(0, this.#ringLength);
    }
    const out = new Int16Array(ROLLING_WINDOW_SAMPLES);
    const tail = ROLLING_WINDOW_SAMPLES - this.#ringWritePos;
    out.set(this.#ring.subarray(this.#ringWritePos), 0);
    out.set(this.#ring.subarray(0, this.#ringWritePos), tail);
    return out;
  }
}
