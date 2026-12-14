import { defineAgent } from "@livekit/agents";
import type { ASRProvider } from "./asr.js";
import { CascadedLiveSession } from "./cascaded-live.js";
import { createNodeServicesLiveLlmStreamer } from "./cascaded-llm.js";
import {
  loadConfig,
  sonioxLanguageHints,
  sonioxRealtimeModel,
} from "./config.js";
import { TeamHubVoiceRuntimeClient } from "./live-client.js";
import { LiveVoiceWorker } from "./live-worker.js";
import {
  voicePurposeFromMetadata,
  voiceSessionFromRoom,
  voiceSpeechFromMetadata,
} from "./livekit-worker.js";
import {
  LocalASRProvider,
  type LocalASRProviderOptions,
  type LocalASRRelayTarget,
} from "./local-asr.js";
import {
  createLocalTtsStreamer,
  createLocalTtsSynthesizer,
} from "./local-tts.js";
import { SonioxASRProvider } from "./soniox.js";
import { LocalInferenceEotDetector } from "./turn-controller.js";
import { SileroSpeechActivityDetector } from "./voice-activity.js";
import { XaiLiveSession } from "./xai-live.js";

// Local batch-segment ASR timing for Live mode: close segments after a 280 ms
// pause so local ASR begins decoding early, start partials with adaptive
// latency pacing (450 ms first partial / 700 ms cadence on fast backends such
// as SenseVoice, scaling up automatically on slower CPU autoregressive models
// so short utterances do not stall finals on a single-worker sidecar), and
// require a fresh final before committing so trailing words are never truncated.
const CASCADED_LOCAL_ASR_SEGMENT_CLOSE_MS = 280;
// Hold short opening fragments open across brief breath pauses so multilingual
// local ASR decodes them together with the following clause instead of
// misclassifying an isolated opening syllable's language.
const CASCADED_LOCAL_ASR_SHORT_SEGMENT_MAX_SPEECH_MS = 1_200;
const CASCADED_LOCAL_ASR_SHORT_SEGMENT_CLOSE_MS = 650;
const CASCADED_LOCAL_ASR_TURN_END_MS = 900;
const CASCADED_LOCAL_ASR_FIRST_PARTIAL_MS = 450;
const CASCADED_LOCAL_ASR_PARTIAL_INTERVAL_MS = 700;
// Autoregressive local ASR models (Qwen3-ASR, Cohere Transcribe) scale decode
// latency with audio length and can hit occasional long-clip decode spikes.
// Bound segments and adaptive pacing with short-clip outlier tracking, and
// reuse a fresh partial when pause closes the segment with no additional speech.
const CASCADED_QWEN3_ASR_FIRST_PARTIAL_MS = 500;
const CASCADED_QWEN3_ASR_FIRST_PARTIAL_CAP_MS = 750;
const CASCADED_QWEN3_ASR_PARTIAL_INTERVAL_MS = 700;
const CASCADED_QWEN3_ASR_PARTIAL_INTERVAL_CAP_MS = 1_100;
const CASCADED_QWEN3_ASR_POST_PARTIAL_COOLDOWN_CAP_MS = 350;
const CASCADED_QWEN3_ASR_SOFT_CUT_MIN_MS = 2_800;
const CASCADED_QWEN3_ASR_SOFT_CUT_PAUSE_MS = 140;
const CASCADED_QWEN3_ASR_MAX_SEGMENT_MS = 5_500;
const CASCADED_QWEN3_ASR_REUSE_PARTIAL_MAX_NEW_SPEECH_MS = 64;
// Cohere Transcribe 2 Nano is ~2.5-3x faster than Qwen3-ASR on CPU (~130-350 ms
// per utterance), so it keeps a tighter partial cap and wider context window
// while still preventing long utterances from stalling subsequent turns.
const CASCADED_COHERE_ASR_FIRST_PARTIAL_CAP_MS = 650;
const CASCADED_COHERE_ASR_PARTIAL_INTERVAL_CAP_MS = 950;
const CASCADED_COHERE_ASR_POST_PARTIAL_COOLDOWN_CAP_MS = 250;
const CASCADED_COHERE_ASR_SOFT_CUT_MIN_MS = 4_000;
const CASCADED_COHERE_ASR_SOFT_CUT_PAUSE_MS = 160;
const CASCADED_COHERE_ASR_MAX_SEGMENT_MS = 8_000;
const CASCADED_COHERE_ASR_REUSE_PARTIAL_MAX_NEW_SPEECH_MS = 64;
// Keep local turn-controller thresholds aligned with LocalASR segment closing:
// EOT evaluates at segmentCloseMs (280 ms); confident turn ends (>= 0.72)
// commit at 450 ms via request_final/finalize() so standalone short utterances
// do not wait the full 650 ms short-segment hold, while uncertain pauses
// (0.40..0.72) wait shortSegmentCloseMs (650 ms) so brief breath pauses after
// short openings decode with the next clause.
const CASCADED_LOCAL_TURN_CONTROLLER_OPTIONS = {
  requireFinalForCommit: true,
  preemptSilenceMs: CASCADED_LOCAL_ASR_SEGMENT_CLOSE_MS,
  fastCommitSilenceMs: 450,
  mediumCommitSilenceMs: CASCADED_LOCAL_ASR_SHORT_SEGMENT_CLOSE_MS,
  patientCommitSilenceMs: 950,
  // A continuation already crossed an endpoint once. Give the speaker room
  // for another breath without adding latency to the first endpoint.
  resumedCommitSilenceMs: 1_500,
  shortUtteranceSilenceMs: 450,
} as const;

function isQwen3AsrModel(modelId: string | undefined): boolean {
  return Boolean(modelId?.toLowerCase().startsWith("qwen3-asr"));
}

function isCohereAsrModel(modelId: string | undefined): boolean {
  return Boolean(modelId?.toLowerCase().startsWith("cohere-transcribe"));
}

/** Builds LocalASRProvider options for Cascaded Live without affecting other models. */
export function buildCascadedLocalAsrOptions(input: {
  readonly modelId?: string;
  readonly language?: string;
  readonly useGpu?: boolean;
  readonly keepLoadedSeconds?: number;
  readonly relay?: LocalASRRelayTarget;
  readonly directUrl?: string;
}): LocalASRProviderOptions {
  const base: LocalASRProviderOptions = {
    mode: "chat_dictation",
    modelId: input.modelId,
    language: input.language,
    useGpu: input.useGpu,
    keepLoadedSeconds: input.keepLoadedSeconds,
    segmentCloseMs: CASCADED_LOCAL_ASR_SEGMENT_CLOSE_MS,
    shortSegmentCloseMs: CASCADED_LOCAL_ASR_SHORT_SEGMENT_CLOSE_MS,
    shortSegmentMaxSpeechMs: CASCADED_LOCAL_ASR_SHORT_SEGMENT_MAX_SPEECH_MS,
    turnEndMs: CASCADED_LOCAL_ASR_TURN_END_MS,
    firstPartialMs: CASCADED_LOCAL_ASR_FIRST_PARTIAL_MS,
    partialIntervalMs: CASCADED_LOCAL_ASR_PARTIAL_INTERVAL_MS,
    externalVad: true,
    relay: input.relay,
    directUrl: input.directUrl,
    warmUp: true,
  };
  if (isQwen3AsrModel(input.modelId)) {
    return {
      ...base,
      firstPartialMs: CASCADED_QWEN3_ASR_FIRST_PARTIAL_MS,
      firstPartialCapMs: CASCADED_QWEN3_ASR_FIRST_PARTIAL_CAP_MS,
      partialIntervalMs: CASCADED_QWEN3_ASR_PARTIAL_INTERVAL_MS,
      partialIntervalCapMs: CASCADED_QWEN3_ASR_PARTIAL_INTERVAL_CAP_MS,
      postPartialCooldownCapMs: CASCADED_QWEN3_ASR_POST_PARTIAL_COOLDOWN_CAP_MS,
      durationAwarePacing: true,
      softCutMinMs: CASCADED_QWEN3_ASR_SOFT_CUT_MIN_MS,
      softCutPauseMs: CASCADED_QWEN3_ASR_SOFT_CUT_PAUSE_MS,
      maxSegmentMs: CASCADED_QWEN3_ASR_MAX_SEGMENT_MS,
      reusePartialMaxNewSpeechMs:
        CASCADED_QWEN3_ASR_REUSE_PARTIAL_MAX_NEW_SPEECH_MS,
    };
  }
  if (isCohereAsrModel(input.modelId)) {
    return {
      ...base,
      firstPartialCapMs: CASCADED_COHERE_ASR_FIRST_PARTIAL_CAP_MS,
      partialIntervalCapMs: CASCADED_COHERE_ASR_PARTIAL_INTERVAL_CAP_MS,
      postPartialCooldownCapMs:
        CASCADED_COHERE_ASR_POST_PARTIAL_COOLDOWN_CAP_MS,
      durationAwarePacing: true,
      softCutMinMs: CASCADED_COHERE_ASR_SOFT_CUT_MIN_MS,
      softCutPauseMs: CASCADED_COHERE_ASR_SOFT_CUT_PAUSE_MS,
      maxSegmentMs: CASCADED_COHERE_ASR_MAX_SEGMENT_MS,
      reusePartialMaxNewSpeechMs:
        CASCADED_COHERE_ASR_REUSE_PARTIAL_MAX_NEW_SPEECH_MS,
    };
  }
  return base;
}

export default defineAgent({
  prewarm: () => {
    SileroSpeechActivityDetector.prewarm();
    LocalInferenceEotDetector.prewarm();
  },
  entry: async (ctx) => {
    const config = loadConfig();
    if (voicePurposeFromMetadata(ctx.job.metadata) !== "chat_live") {
      throw new Error("Live worker only accepts live sessions");
    }
    const speech = voiceSpeechFromMetadata(ctx.job.metadata);
    const useCascaded = speech?.liveEngine === "cascaded";
    const client = new TeamHubVoiceRuntimeClient(
      config.teamhubBaseUrl,
      config.teamhubToken,
    );

    if (useCascaded) {
      if (
        !config.nodeServicesInternalUrl ||
        !config.nodeServicesInternalToken
      ) {
        throw new Error(
          "Cascaded Live voice requires NODE_SERVICES_INTERNAL_URL and token",
        );
      }
      const ttsMeta = speech.tts;
      if (
        !ttsMeta ||
        ttsMeta.engine !== "local" ||
        !ttsMeta.computerId ||
        !ttsMeta.tenantId ||
        !ttsMeta.ownerActorId
      ) {
        throw new Error(
          "Cascaded Live voice requires a ready Local TTS target",
        );
      }
      let asr: ASRProvider;
      if (speech.provider === "local") {
        const asrRelay =
          speech.computerId && speech.tenantId && speech.ownerActorId
            ? {
                url: config.nodeServicesInternalUrl,
                token: config.nodeServicesInternalToken,
                tenantId: speech.tenantId,
                ownerActorId: speech.ownerActorId,
                computerId: speech.computerId,
              }
            : undefined;
        if (!asrRelay && !config.localAsrUrl) {
          throw new Error(
            "Local Cascaded Live ASR requires a target Computer or VOICE_LOCAL_ASR_URL",
          );
        }
        asr = new LocalASRProvider(
          buildCascadedLocalAsrOptions({
            modelId: speech.modelId,
            language: speech.language,
            useGpu: speech.useGpu,
            keepLoadedSeconds: speech.keepLoadedSeconds,
            relay: asrRelay,
            directUrl: config.localAsrUrl,
          }),
        );
      } else {
        if (!config.sonioxApiKey) {
          throw new Error("Cloud Cascaded Live ASR requires SONIOX_API_KEY");
        }
        const languageHints =
          speech.language && speech.language !== "auto"
            ? [speech.language]
            : sonioxLanguageHints;
        asr = new SonioxASRProvider({
          apiKey: config.sonioxApiKey,
          model: sonioxRealtimeModel,
          languageHints,
          diarization: false,
          dictation: true,
          proxy: config.providerProxy,
        });
      }

      const ttsRelay = {
        url: config.nodeServicesInternalUrl,
        token: config.nodeServicesInternalToken,
        tenantId: ttsMeta.tenantId,
        ownerActorId: ttsMeta.ownerActorId,
        computerId: ttsMeta.computerId,
      };
      const voiceSessionId = ctx.job.room?.name
        ? voiceSessionFromRoom(ctx.job.room.name)
        : undefined;

      await new LiveVoiceWorker(
        client,
        (setup) =>
          CascadedLiveSession.open({
            voiceSessionId,
            asr,
            externalVad: true,
            ...(speech.provider === "local"
              ? {
                  turnControllerOptions: CASCADED_LOCAL_TURN_CONTROLLER_OPTIONS,
                }
              : {}),
            llmStream: createNodeServicesLiveLlmStreamer({
              url: config.nodeServicesInternalUrl,
              token: config.nodeServicesInternalToken,
            }),
            tts: {
              synthesize: createLocalTtsSynthesizer(ttsRelay),
              synthesizeStream: createLocalTtsStreamer(ttsRelay),
              modelId: ttsMeta.modelId,
              voice: ttsMeta.voice,
              speed: ttsMeta.speed,
              useGpu: ttsMeta.useGpu ?? speech.useGpu,
              keepLoadedSeconds:
                ttsMeta.keepLoadedSeconds ?? speech.keepLoadedSeconds,
              warmUp: true,
            },
            setup,
            warmUpLlm: true,
          }),
        { startedAt: Date.now() },
      ).run(ctx);
      return;
    }

    if (!config.xaiApiKey) throw new Error("Live voice requires XAI_API_KEY");
    await new LiveVoiceWorker(
      client,
      (setup) =>
        XaiLiveSession.open({
          apiKey: config.xaiApiKey,
          webSocketUrl: config.xaiLiveWebSocketUrl,
          proxy: config.providerProxy,
          audioTransport: config.xaiLiveAudioTransport,
          model: "grok-voice-3.0",
          voice: "carina",
          reasoningEffort: "high",
          setup,
        }),
      { startedAt: Date.now() },
    ).run(ctx);
  },
});
