import type { ASRProvider, ASRStream } from "./asr.js";
import {
  LiveSessionError,
  type LiveAudioFrameMeta,
  type LiveEvent,
} from "./live-session.js";
import {
  AcousticTurnController,
  type EndOfTurnDetector,
  type TurnControllerEvent,
  type TurnControllerOptions,
} from "./turn-controller.js";
import {
  createDetectorResampler,
  SileroSpeechActivityDetector,
  type SpeechActivity,
  type SpeechActivityDetector,
} from "./voice-activity.js";

const EXTERNAL_VAD_WINDOW_SAMPLES = 512; // 32 ms at 16 kHz (matches Silero)

export interface CascadedInputCommit {
  readonly itemId: string;
  readonly text: string;
  readonly eouWaitMs: number;
  readonly eotInferenceMs: number;
}

export interface CascadedInputCallbacks {
  readonly isClosed: () => boolean;
  readonly isEventChannelClosed: () => boolean;
  readonly nextItemId: () => string;
  readonly emitEvent: (event: LiveEvent) => void;
  readonly onCommit: (commit: CascadedInputCommit) => void;
  readonly onFatalError: (
    error: LiveSessionError,
    failedAsrStream?: ASRStream,
  ) => void;
}

export interface CascadedInputPipelineOptions {
  readonly asr: ASRProvider;
  readonly vad?: SpeechActivityDetector;
  readonly eotDetector?: EndOfTurnDetector;
  readonly turnControllerOptions?: Omit<TurnControllerOptions, "eotDetector">;
  readonly callbacks: CascadedInputCallbacks;
}

/**
 * Owns microphone input adaptation for Cascaded Live: 24->16 kHz resampling,
 * external VAD 512-sample bucketing and internal Silero VAD fallback, streaming
 * ASR consumption with `#committedAudioEndMs` watermark filtering,
 * `AcousticTurnController` turn boundaries, and mute/discard coordination.
 */
export class CascadedInputPipeline {
  readonly #asr: ASRProvider;
  readonly #turnController: AcousticTurnController;
  readonly #callbacks: CascadedInputCallbacks;
  readonly #micResampler = createDetectorResampler();
  readonly #asrAbort = new AbortController();
  readonly #pendingExternalVad: SpeechActivity[] = [];

  #vad: SpeechActivityDetector | undefined;
  #vadOpening: Promise<SpeechActivityDetector> | undefined;
  #vadClosed = false;
  #asrStream: ASRStream | undefined;
  #asrClosePromise: Promise<void> | undefined;
  #asrReaderTask: Promise<void> | undefined;

  #muted = false;
  #muteEpoch = 0;
  #vadSkippedSamples = 0;
  #externalVadThroughSample = 0;
  #externalVadBucketSamples = 0;
  #lastExternalVad: SpeechActivity | undefined;

  #asrAudioEndMs = 0;
  #lastTurnTranscriptEndMs = 0;
  #committedAudioEndMs = 0;
  #activeItemId: string | undefined;
  #uncommittedSpeechPending = false;
  #committedSegments: string[] = [];
  #currentPartial = "";
  #carriedUserText: string | undefined;

  constructor(options: CascadedInputPipelineOptions) {
    this.#asr = options.asr;
    this.#vad = options.vad;
    this.#callbacks = options.callbacks;
    this.#turnController = new AcousticTurnController({
      ...options.turnControllerOptions,
      eotDetector: options.eotDetector,
    });
  }

  get inTurn(): boolean {
    return this.#turnController.inTurn;
  }

  setCarriedUserText(text: string): void {
    this.#carriedUserText = text;
  }

  async start(): Promise<void> {
    const stream = await this.#asr.open(this.#asrAbort.signal);
    this.#asrStream = stream;
    this.#asrReaderTask = this.#consumeAsr(stream);
  }

  async appendAudio(
    frame: Int16Array,
    meta?: LiveAudioFrameMeta,
  ): Promise<void> {
    if (
      this.#callbacks.isClosed() ||
      this.#callbacks.isEventChannelClosed() ||
      this.#muted ||
      frame.length === 0
    ) {
      return;
    }
    const muteEpoch = this.#muteEpoch;
    // LiveVoiceWorker already gates echo to digital silence while reply audio
    // plays and forwards real user audio whenever no audio is playing or after
    // admitting barge-in. Keep feeding VAD/ASR continuously so continued speech
    // during LLM thinking and barge-in onsets are never dropped.
    const pcm16k = meta?.pcm16k ?? this.#micResampler(frame);
    if (pcm16k.length === 0) return;

    this.#turnController.pushAudio16k(pcm16k);
    const vadObservations = await this.#resolveVadObservations(
      pcm16k,
      meta,
      muteEpoch,
    );
    if (!vadObservations) return;

    if (this.#asrStream) {
      const stream = this.#asrStream;
      try {
        await stream.sendPCM(pcm16k, vadObservations);
        this.#asrAudioEndMs += pcm16k.length / 16;
      } catch (error) {
        if (!this.#callbacks.isClosed()) {
          const detail =
            error instanceof Error
              ? error.message.slice(0, 200)
              : "ASR write failed";
          this.#callbacks.onFatalError(
            new LiveSessionError("cascaded_asr_error", true, detail),
            stream,
          );
        }
        return;
      }
      if (
        this.#callbacks.isClosed() ||
        this.#muted ||
        muteEpoch !== this.#muteEpoch
      ) {
        return;
      }
    }

    for (const activity of vadObservations) {
      const turnEvents = await this.#turnController.onVadActivity(
        activity,
        this.#carriedUserText !== undefined,
      );
      if (
        this.#callbacks.isClosed() ||
        this.#muted ||
        muteEpoch !== this.#muteEpoch
      ) {
        return;
      }
      this.#handleTurnEvents(turnEvents);
    }
  }

  mute(): void {
    if (this.#muted) return;
    this.#muted = true;
    this.#muteEpoch += 1;
    if (this.#callbacks.isClosed()) return;
    const turnEvents = this.#turnController.flushOnMute({
      supportsFinalize: Boolean(this.#asrStream?.finalize),
    });
    if (turnEvents.length > 0) {
      this.#handleTurnEvents(turnEvents);
      if (
        turnEvents.some((ev) => ev.type === "request_final") &&
        !this.#asrStream?.finalize
      ) {
        this.#handleFinalizationAck();
      }
    } else if (!this.#turnController.inTurn && this.#uncommittedSpeechPending) {
      const text = this.#composeUserTranscript();
      if (text || this.#carriedUserText) {
        this.#handleTurnEvents([
          {
            type: "commit",
            transcript: text,
            eotProbability: 1,
            eouWaitMs: 0,
            eotInferenceMs: 0,
          },
        ]);
      } else {
        this.#committedAudioEndMs = Math.max(
          this.#committedAudioEndMs,
          this.#asrAudioEndMs,
        );
        this.#clearActiveItemWithoutCommit();
        this.#asrStream?.discardPending?.();
      }
    }
  }

  unmute(): void {
    if (!this.#muted) return;
    this.#muted = false;
    if (!this.#turnController.inTurn && !this.#uncommittedSpeechPending) {
      this.#asrStream?.discardPending?.();
    }
  }

  resetInputState(): void {
    this.#clearActiveItemWithoutCommit();
    this.#carriedUserText = undefined;
    this.#turnController.reset();
    this.#asrStream?.discardPending?.();
  }

  stop(failedAsrStream?: ASRStream): void {
    this.#asrAbort.abort();
    this.resetInputState();
    this.#closeVad();
    const streamToClose = this.#asrStream ?? failedAsrStream;
    this.#asrStream = undefined;
    if (streamToClose) {
      this.#asrClosePromise = streamToClose.close().catch(() => undefined);
    }
  }

  async waitClosed(): Promise<void> {
    await this.#asrClosePromise;
    await this.#asrReaderTask?.catch(() => undefined);
  }

  async close(): Promise<void> {
    this.stop();
    await this.waitClosed();
  }

  async #resolveVadObservations(
    pcm16k: Int16Array,
    meta: LiveAudioFrameMeta | undefined,
    muteEpoch: number,
  ): Promise<SpeechActivity[] | undefined> {
    if (meta && (meta.gatedSilence || meta.vadActivities !== undefined)) {
      return this.#pushExternalVad(pcm16k, meta);
    }
    let rawVadObservations: SpeechActivity[];
    try {
      const vad = this.#vad ?? (await this.#ensureFallbackVad());
      if (this.#callbacks.isClosed()) return undefined;
      rawVadObservations = await vad.pushPCM(pcm16k);
    } catch (error) {
      if (!this.#callbacks.isClosed()) {
        const detail =
          error instanceof Error ? error.message.slice(0, 200) : "VAD failed";
        this.#callbacks.onFatalError(
          new LiveSessionError("cascaded_vad_error", true, detail),
        );
      }
      return undefined;
    }
    if (this.#callbacks.isClosed()) return undefined;
    if (this.#muted || muteEpoch !== this.#muteEpoch) {
      // VAD already consumed pcm16k; shift later throughSample clocks by this
      // delta so LocalASRStream and AcousticTurnController remain sample-aligned.
      this.#vadSkippedSamples += pcm16k.length;
      return undefined;
    }
    return this.#vadSkippedSamples > 0
      ? rawVadObservations.map((activity) => ({
          ...activity,
          throughSample: activity.throughSample - this.#vadSkippedSamples,
        }))
      : rawVadObservations;
  }

  #closeVad(): void {
    if (this.#vadClosed) return;
    this.#vadClosed = true;
    this.#vad?.close();
    if (this.#vadOpening) {
      const opening = this.#vadOpening;
      this.#vadOpening = undefined;
      void opening.then((vad) => vad.close()).catch(() => undefined);
    }
  }

  async #ensureFallbackVad(): Promise<SpeechActivityDetector> {
    if (this.#vad) return this.#vad;
    this.#vadOpening ??= SileroSpeechActivityDetector.openPrewarmed();
    const vad = await this.#vadOpening;
    this.#vadOpening = undefined;
    if (this.#vadClosed || this.#callbacks.isClosed()) {
      vad.close();
      throw new Error("VAD closed while opening");
    }
    this.#vad = vad;
    return vad;
  }

  #pushExternalVad(
    pcm16k: Int16Array,
    meta: LiveAudioFrameMeta,
  ): SpeechActivity[] {
    const observations: SpeechActivity[] = [];
    if (meta.gatedSilence) {
      this.#pendingExternalVad.length = 0;
      this.#lastExternalVad = undefined;
      this.#externalVadBucketSamples += pcm16k.length;
      while (this.#externalVadBucketSamples >= EXTERNAL_VAD_WINDOW_SAMPLES) {
        this.#externalVadBucketSamples -= EXTERNAL_VAD_WINDOW_SAMPLES;
        this.#externalVadThroughSample += EXTERNAL_VAD_WINDOW_SAMPLES;
        observations.push({
          throughSample: this.#externalVadThroughSample,
          speech: false,
          levelDb: -Infinity,
          probability: 0,
        });
      }
      return observations;
    }
    if (meta.vadActivities && meta.vadActivities.length > 0) {
      for (const activity of meta.vadActivities) {
        this.#pendingExternalVad.push(activity);
      }
      if (this.#pendingExternalVad.length > 8) {
        this.#pendingExternalVad.splice(0, this.#pendingExternalVad.length - 8);
      }
    }
    this.#externalVadBucketSamples += pcm16k.length;
    while (this.#externalVadBucketSamples >= EXTERNAL_VAD_WINDOW_SAMPLES) {
      this.#externalVadBucketSamples -= EXTERNAL_VAD_WINDOW_SAMPLES;
      this.#externalVadThroughSample += EXTERNAL_VAD_WINDOW_SAMPLES;
      const next = this.#pendingExternalVad.shift();
      if (next) {
        this.#lastExternalVad = next;
      }
      const src = next ?? this.#lastExternalVad;
      observations.push({
        throughSample: this.#externalVadThroughSample,
        speech: src?.speech ?? false,
        levelDb: src?.levelDb ?? -Infinity,
        ...(src?.probability !== undefined
          ? { probability: src.probability }
          : {}),
      });
    }
    return observations;
  }

  async #consumeAsr(stream: ASRStream): Promise<void> {
    try {
      for await (const event of stream.events()) {
        if (this.#callbacks.isClosed()) return;
        if (event.kind === "partial" || event.kind === "final") {
          const text = (event.text ?? "").trim();
          if (!text) continue;
          if (
            Number.isFinite(event.endOffsetMs) &&
            event.endOffsetMs <= this.#committedAudioEndMs
          ) {
            continue;
          }
          if (!this.#turnController.inTurn && !this.#uncommittedSpeechPending) {
            continue;
          }
          if (Number.isFinite(event.endOffsetMs)) {
            this.#lastTurnTranscriptEndMs = Math.max(
              this.#lastTurnTranscriptEndMs,
              event.endOffsetMs,
            );
          }
          const isFinal = event.kind === "final";
          if (isFinal) {
            this.#committedSegments.push(text);
            this.#currentPartial = "";
          } else {
            this.#currentPartial = text;
          }
          const combined = this.#composeUserTranscript();
          if (this.#activeItemId) {
            this.#callbacks.emitEvent({
              type: "transcript_delta",
              itemId: this.#activeItemId,
              text: combined,
            });
          }
          const turnEvents = this.#turnController.onTranscript(combined, {
            isFinal,
            endOffsetMs: event.endOffsetMs,
          });
          if (turnEvents.length > 0) {
            this.#handleTurnEvents(turnEvents);
          } else if (
            isFinal &&
            !this.#turnController.inTurn &&
            this.#uncommittedSpeechPending
          ) {
            // Delayed local ASR final arrived after VAD silence window closed
            // without committing (for example on cold model load): commit once.
            this.#handleTurnEvents([
              {
                type: "commit",
                transcript: combined,
                eotProbability: 1,
                eouWaitMs: 0,
                eotInferenceMs: 0,
              },
            ]);
          }
        } else if (event.kind === "finalization_ack") {
          this.#handleFinalizationAck();
        }
      }
      if (!this.#callbacks.isClosed()) {
        this.#callbacks.onFatalError(
          new LiveSessionError(
            "cascaded_asr_error",
            true,
            "ASR stream ended unexpectedly",
          ),
          stream,
        );
      }
    } catch (error) {
      if (!this.#callbacks.isClosed()) {
        const detail =
          error instanceof Error ? error.message.slice(0, 200) : "ASR failed";
        this.#callbacks.onFatalError(
          new LiveSessionError("cascaded_asr_error", true, detail),
          stream,
        );
      }
    }
  }

  #clearActiveItemWithoutCommit(): void {
    const itemId = this.#activeItemId;
    this.#activeItemId = undefined;
    this.#uncommittedSpeechPending = false;
    this.#committedSegments = [];
    this.#currentPartial = "";
    this.#lastTurnTranscriptEndMs = 0;
    if (itemId && !this.#callbacks.isClosed()) {
      this.#callbacks.emitEvent({
        type: "transcript_completed",
        itemId,
        text: "",
      });
    }
  }

  #handleFinalizationAck(): void {
    const turnEvents = this.#turnController.onFinalizationAck();
    if (turnEvents.length > 0) {
      this.#handleTurnEvents(turnEvents);
    } else if (!this.#turnController.inTurn && this.#carriedUserText) {
      this.#handleTurnEvents([
        {
          type: "commit",
          transcript: "",
          eotProbability: 1,
          eouWaitMs: 0,
          eotInferenceMs: 0,
        },
      ]);
    } else if (!this.#turnController.inTurn && this.#uncommittedSpeechPending) {
      this.#committedAudioEndMs = Math.max(
        this.#committedAudioEndMs,
        this.#asrAudioEndMs,
      );
      this.#clearActiveItemWithoutCommit();
      this.#asrStream?.discardPending?.();
    }
  }

  #handleTurnEvents(turnEvents: readonly TurnControllerEvent[]): void {
    for (const event of turnEvents) {
      if (this.#callbacks.isClosed()) return;
      if (event.type === "speech_started") {
        this.#activeItemId = this.#callbacks.nextItemId();
        this.#uncommittedSpeechPending = true;
        this.#committedSegments = [];
        this.#currentPartial = "";
        this.#lastTurnTranscriptEndMs = 0;
        this.#callbacks.emitEvent({
          type: "speech_started",
          itemId: this.#activeItemId,
        });
      } else if (event.type === "request_final") {
        void this.#asrStream?.finalize?.().catch(() => undefined);
      } else if (event.type === "asr_timeout") {
        const spoken = this.#composeUserTranscript() || event.transcript;
        if (spoken || this.#carriedUserText) {
          this.#handleTurnEvents([
            {
              type: "commit",
              transcript: spoken,
              eotProbability: 1,
              eouWaitMs: 0,
              eotInferenceMs: 0,
            },
          ]);
        } else {
          this.#committedAudioEndMs = Math.max(
            this.#committedAudioEndMs,
            this.#asrAudioEndMs,
          );
          this.#clearActiveItemWithoutCommit();
          this.#asrStream?.discardPending?.();
        }
      } else if (event.type === "commit") {
        const itemId = this.#activeItemId ?? this.#callbacks.nextItemId();
        const spoken = this.#composeUserTranscript() || event.transcript;
        const carried = this.#carriedUserText;
        this.#carriedUserText = undefined;
        const finalTranscript = carried
          ? spoken
            ? `${carried} ${spoken}`
            : carried
          : spoken;
        this.#committedAudioEndMs = Math.max(
          this.#committedAudioEndMs,
          this.#asrAudioEndMs,
          this.#lastTurnTranscriptEndMs,
        );
        this.#lastTurnTranscriptEndMs = 0;
        this.#activeItemId = undefined;
        this.#uncommittedSpeechPending = false;
        this.#committedSegments = [];
        this.#currentPartial = "";
        // Discard any buffered local ASR audio for the utterance we just
        // committed so silence frames after the reply finishes cannot flush
        // the same speech segment a second time as a duplicate final.
        this.#asrStream?.discardPending?.();
        this.#callbacks.emitEvent({
          type: "transcript_completed",
          itemId,
          text: finalTranscript,
        });
        this.#callbacks.onCommit({
          itemId,
          text: finalTranscript,
          eouWaitMs: event.eouWaitMs,
          eotInferenceMs: event.eotInferenceMs,
        });
      }
    }
  }

  #composeUserTranscript(): string {
    const parts = [
      ...this.#committedSegments,
      ...(this.#currentPartial ? [this.#currentPartial] : []),
    ];
    return parts.join(" ").trim();
  }
}
