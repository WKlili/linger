import { type Context, Hono } from "hono";
import * as AgentManagementRoutes from "@linger/wire-contracts/node-services-internal/server";
import type {
  ByokConfigInput,
  LocalModelCustomDownloadInput,
  LocalModelCustomProbeInput,
  LocalModelCustomSearchInput,
} from "@linger/wire-contracts/runner-gateway/types";
import {
  isManagedSetupRuntime,
  LocalComputerBusyError,
  LocalComputerHasAgentsError,
  LocalComputerCapabilityError,
  LocalComputerNotFoundError,
  LocalComputerOfflineError,
  LocalBrowserConnectionError,
  LocalComputerPermissionError,
  LocalDownloadSourceError,
  LocalModelSourceError,
  LocalRuntimeSetupError,
  LocalSkillOperationError,
  type LocalBrowserConnectionCommand,
  type LocalComputerPermissionCommand,
  type LocalComputerManagement,
  type LocalModelSourceCommand,
  type LocalRuntimeSetupCommand,
  type ManagedSetupRuntime,
} from "../../runner-gateway/local-computer-management.js";
import {
  LocalModelsActionTimeoutError,
  LocalModelsCustomError,
  LocalModelsCustomUnsupportedError,
  type LocalModelActionCommand,
} from "../../runner-gateway/runner-local-models.js";
import {
  LocalModelsKitActionTimeoutError,
  type LocalModelsKitActionCommand,
} from "../../runner-gateway/runner-local-models-kit.js";
import {
  LocalAsrTranscribeFailedError,
  LocalAsrTranscribeTimeoutError,
  LocalSpeechActionTimeoutError,
  type LocalSpeechActionCommand,
} from "../../runner-gateway/runner-local-speech.js";
import {
  LocalTtsActionTimeoutError,
  LocalTtsSynthesizeFailedError,
  LocalTtsSynthesizeTimeoutError,
  type LocalTtsActionCommand,
  type LocalTtsStreamStart,
} from "../../runner-gateway/runner-local-tts.js";
import { isRecord } from "@linger/service-kit";
import {
  isByokProtocol,
  validByokPath,
} from "@linger/service-kit/byok-endpoint";
import { isLocalModelId } from "@linger/service-kit/local-model-id";

type LocalComputerHttpStatus =
  | 400
  | 404
  | 405
  | 409
  | 410
  | 501
  | 502
  | 503
  | 504;
const LOCAL_ASR_MAX_BODY_BYTES = 4 * 1024 * 1024;

export class LocalComputerHttpError extends Error {
  constructor(
    readonly status: LocalComputerHttpStatus,
    readonly errorCode: string,
    message: string,
  ) {
    super(message);
    this.name = "LocalComputerHttpError";
  }
}

export interface LocalComputerRouteHandlers {
  removeLocalComputer(context: Context): Promise<Response> | Response;
  scanLocalComputerSkills(context: Context): Promise<Response> | Response;
  getLocalComputerBrowserConnection(
    context: Context,
  ): Promise<Response> | Response;
  configureLocalComputerBrowserConnection(
    context: Context,
  ): Promise<Response> | Response;
  disconnectLocalComputerBrowserConnection(
    context: Context,
  ): Promise<Response> | Response;
  skipLocalComputerBrowserConnection(
    context: Context,
  ): Promise<Response> | Response;
  startLocalComputerBrowserPairing(
    context: Context,
  ): Promise<Response> | Response;
  cancelLocalComputerBrowserPairing(
    context: Context,
  ): Promise<Response> | Response;
  getLocalComputerPermissions(context: Context): Promise<Response> | Response;
  actOnLocalComputerPermission(context: Context): Promise<Response> | Response;
  getLocalComputerRuntimeSetup(context: Context): Promise<Response> | Response;
  actOnLocalComputerRuntimeSetup(
    context: Context,
  ): Promise<Response> | Response;
  actOnLocalComputerModels(context: Context): Promise<Response> | Response;
  actOnLocalComputerModelsKit(context: Context): Promise<Response> | Response;
  actOnLocalComputerSpeech(context: Context): Promise<Response> | Response;
  transcribeLocalAsr(context: Context): Promise<Response> | Response;
  synthesizeLocalTts(context: Context): Promise<Response> | Response;
  streamLocalTts(context: Context): Promise<Response> | Response;
  actOnLocalComputerTts(context: Context): Promise<Response> | Response;
  synthesizeLocalComputerTts(context: Context): Promise<Response> | Response;
  searchLocalComputerCustomModels(
    context: Context,
  ): Promise<Response> | Response;
  probeLocalComputerCustomModel(context: Context): Promise<Response> | Response;
  downloadLocalComputerCustomModel(
    context: Context,
  ): Promise<Response> | Response;
  getLocalComputerModelSource(context: Context): Promise<Response> | Response;
  applyLocalComputerModelSource(context: Context): Promise<Response> | Response;
  testLocalComputerByok(context: Context): Promise<Response> | Response;
  listLocalComputerByokModels(context: Context): Promise<Response> | Response;
  getLocalComputerDownloadSource(
    context: Context,
  ): Promise<Response> | Response;
  setLocalComputerDownloadSource(
    context: Context,
  ): Promise<Response> | Response;
  redetectLocalComputerDownloadSource(
    context: Context,
  ): Promise<Response> | Response;
}

export const createLocalComputerRouteHandlers = (options: {
  readonly localComputerManagement: LocalComputerManagement | undefined;
  readonly pathId: (context: Context, name: string) => string;
  readonly readJsonBody: (
    context: Context,
    maxBodyBytes?: number,
  ) => Promise<unknown>;
}): LocalComputerRouteHandlers => ({
  removeLocalComputer: async (context) => {
    if (!options.localComputerManagement) {
      throw new LocalComputerHttpError(
        503,
        "local_computer_unavailable",
        "Local Computer management is unavailable",
      );
    }
    try {
      const computerId = options.pathId(context, "computerId");
      await options.localComputerManagement.runLocalComputerMutation(
        computerId,
        async () =>
          options.localComputerManagement?.removeLocalComputer({
            tenantId: options.pathId(context, "tenantId"),
            ownerActorId: options.pathId(context, "ownerActorId"),
            computerId,
          }),
      );
    } catch (error) {
      if (
        error instanceof LocalComputerHasAgentsError ||
        (isRecord(error) && error.code === "local_computer_has_agents")
      ) {
        throw new LocalComputerHttpError(
          409,
          "local_computer_has_agents",
          error instanceof Error
            ? error.message
            : "Local Computer still has assigned Agents",
        );
      }
      if (
        error instanceof LocalComputerBusyError ||
        (isRecord(error) && error.code === "local_computer_busy")
      ) {
        throw new LocalComputerHttpError(
          409,
          "local_computer_busy",
          error instanceof Error
            ? error.message
            : "Local Computer still has active Operations",
        );
      }
      if (error instanceof LocalComputerNotFoundError) {
        throw new LocalComputerHttpError(
          404,
          "local_computer_not_found",
          error.message,
        );
      }
      throw error;
    }
    context.header("cache-control", "no-store");
    return context.body(null, 204);
  },
  scanLocalComputerSkills: async (context) => {
    const management = requireLocalSkillManagement(
      options.localComputerManagement,
    );
    const body = parseLocalSkillScanRequest(
      await options.readJsonBody(context),
    );
    try {
      const result = await management.scanLocalSkills({
        tenantId: options.pathId(context, "tenantId"),
        ownerActorId: options.pathId(context, "ownerActorId"),
        computerId: options.pathId(context, "computerId"),
        commandId: body.request_id,
        scanId: body.scan_id,
        runtimeType: body.runtime_type,
        expiresAt: body.expires_at,
        signal: context.req.raw.signal,
      });
      return writeJson(context, 200, {
        scan_id: result.scanId,
        computer_id: result.computerId,
        runtime_type: result.runtimeType,
        expires_at: result.expiresAt,
        items: result.items.map((item) => ({
          candidate_ref: item.candidateRef,
          ...(item.nativeSource
            ? {
                native_source: item.nativeSource,
                native_enabled: item.nativeEnabled,
              }
            : {}),
          name: item.name,
          description: item.description,
          package_sha256: item.packageSha256,
          file_count: item.fileCount,
          size_bytes: item.sizeBytes,
          normalizations: [...item.normalizations],
          risk_flags: [...item.riskFlags],
          importability: item.importability,
          ...(item.errorCode ? { error_code: item.errorCode } : {}),
          ...(item.errorDetail ? { error_detail: item.errorDetail } : {}),
          ...(item.manifestExcerpt
            ? { manifest_excerpt: item.manifestExcerpt }
            : {}),
        })),
      });
    } catch (error) {
      throw localSkillRequestError(error);
    }
  },
  getLocalComputerBrowserConnection: (context) =>
    browserConnection(options, context, "status"),
  configureLocalComputerBrowserConnection: async (context) =>
    browserConnection(
      options,
      context,
      "configure",
      parseBrowserConnectionConfigureRequest(
        await options.readJsonBody(context),
      ),
    ),
  disconnectLocalComputerBrowserConnection: (context) =>
    browserConnection(options, context, "disconnect"),
  skipLocalComputerBrowserConnection: (context) =>
    browserConnection(options, context, "skip"),
  startLocalComputerBrowserPairing: async (context) => {
    const raw = await context.req.text();
    const body = raw.trim()
      ? parseBrowserPairingStartRequest(parseOptionalJson(raw))
      : undefined;
    return browserConnection(options, context, "start_pairing", body);
  },
  cancelLocalComputerBrowserPairing: (context) =>
    browserConnection(options, context, "cancel_pairing"),
  getLocalComputerPermissions: (context) =>
    computerPermissions(options, context, { action: "status" }),
  actOnLocalComputerPermission: async (context) =>
    computerPermissions(
      options,
      context,
      parseComputerPermissionAction(await options.readJsonBody(context)),
    ),
  getLocalComputerRuntimeSetup: (context) =>
    runtimeSetup(options, context, {
      runtime: parseManagedSetupRuntime(context.req.param("runtimeType")),
      action: "status",
    }),
  actOnLocalComputerRuntimeSetup: async (context) =>
    runtimeSetup(
      options,
      context,
      parseRuntimeSetupRequest(await options.readJsonBody(context)),
    ),
  actOnLocalComputerModels: async (context) => {
    const management = requireLocalComputerManagement(
      options.localComputerManagement,
    );
    if (!management.actOnLocalModels) {
      throw new LocalComputerHttpError(
        503,
        "LOCAL_MODELS_UNAVAILABLE",
        "Local models are unavailable",
      );
    }
    const body = parseLocalModelActionCommand(
      await options.readJsonBody(context),
    );
    try {
      const ack = await management.actOnLocalModels({
        tenantId: options.pathId(context, "tenantId"),
        ownerActorId: options.pathId(context, "ownerActorId"),
        computerId: options.pathId(context, "computerId"),
        action: body.action,
        ...(body.model_id === undefined ? {} : { modelId: body.model_id }),
        ...(body.unload_first === undefined
          ? {}
          : { unloadFirst: body.unload_first }),
        ...(body.force ? { force: true } : {}),
        ...(body.defer_until_idle ? { deferUntilIdle: true } : {}),
        ...(body.force_terminate ? { forceTerminate: true } : {}),
        ...(body.context_tokens === undefined
          ? {}
          : { contextTokens: body.context_tokens }),
        ...(body.custom_download === undefined
          ? {}
          : { customDownload: body.custom_download }),
        expiresAt: body.expires_at,
        signal: context.req.raw.signal,
      });
      return writeJson(context, 200, {
        request_id: body.request_id,
        outcome: ack.outcome,
        ...(ack.outcome === "accepted" && ack.modelId !== undefined
          ? { model_id: ack.modelId }
          : {}),
        ...(ack.outcome === "refused" ? { refusal: ack.refusal } : {}),
      });
    } catch (error) {
      throw localModelsRequestError(error);
    }
  },
  searchLocalComputerCustomModels: async (context) => {
    const management = requireLocalComputerManagement(
      options.localComputerManagement,
    );
    if (!management.searchCustomLocalModels) {
      throw new LocalComputerHttpError(
        503,
        "LOCAL_MODELS_UNAVAILABLE",
        "Custom local models are unavailable",
      );
    }
    const input = parseCustomSearchRequest(await options.readJsonBody(context));
    try {
      const result = await management.searchCustomLocalModels({
        tenantId: options.pathId(context, "tenantId"),
        ownerActorId: options.pathId(context, "ownerActorId"),
        computerId: options.pathId(context, "computerId"),
        input,
        signal: context.req.raw.signal,
      });
      return writeJson(context, 200, result);
    } catch (error) {
      throw localModelsRequestError(error);
    }
  },
  probeLocalComputerCustomModel: async (context) => {
    const management = requireLocalComputerManagement(
      options.localComputerManagement,
    );
    if (!management.probeCustomLocalModel) {
      throw new LocalComputerHttpError(
        503,
        "LOCAL_MODELS_UNAVAILABLE",
        "Custom local models are unavailable",
      );
    }
    const input = parseCustomProbeRequest(await options.readJsonBody(context));
    try {
      const result = await management.probeCustomLocalModel({
        tenantId: options.pathId(context, "tenantId"),
        ownerActorId: options.pathId(context, "ownerActorId"),
        computerId: options.pathId(context, "computerId"),
        input,
        signal: context.req.raw.signal,
      });
      return writeJson(context, 200, result);
    } catch (error) {
      throw localModelsRequestError(error);
    }
  },
  downloadLocalComputerCustomModel: async (context) => {
    const management = requireLocalComputerManagement(
      options.localComputerManagement,
    );
    if (!management.downloadCustomLocalModel) {
      throw new LocalComputerHttpError(
        503,
        "LOCAL_MODELS_UNAVAILABLE",
        "Custom local models are unavailable",
      );
    }
    const body = parseCustomDownloadCommand(
      await options.readJsonBody(context),
    );
    try {
      const ack = await management.downloadCustomLocalModel({
        tenantId: options.pathId(context, "tenantId"),
        ownerActorId: options.pathId(context, "ownerActorId"),
        computerId: options.pathId(context, "computerId"),
        customDownload: body.custom_download,
        expiresAt: body.expires_at,
        signal: context.req.raw.signal,
      });
      return writeJson(context, 200, {
        request_id: body.request_id,
        outcome: ack.outcome,
        ...(ack.outcome === "accepted" && ack.modelId !== undefined
          ? { model_id: ack.modelId }
          : {}),
        ...(ack.outcome === "refused" ? { refusal: ack.refusal } : {}),
      });
    } catch (error) {
      throw localModelsRequestError(error);
    }
  },
  actOnLocalComputerModelsKit: async (context) => {
    const management = requireLocalComputerManagement(
      options.localComputerManagement,
    );
    if (!management.actOnLocalModelsKit) {
      throw new LocalComputerHttpError(
        503,
        "LOCAL_MODELS_KIT_UNAVAILABLE",
        "Local models kit updates are unavailable",
      );
    }
    const body = parseLocalModelsKitActionCommand(
      await options.readJsonBody(context),
    );
    try {
      const ack = await management.actOnLocalModelsKit({
        tenantId: options.pathId(context, "tenantId"),
        ownerActorId: options.pathId(context, "ownerActorId"),
        computerId: options.pathId(context, "computerId"),
        action: body.action,
        ...(body.force_retry === undefined
          ? {}
          : { forceRetry: body.force_retry }),
        ...(body.channel === undefined ? {} : { channel: body.channel }),
        expiresAt: body.expires_at,
        signal: context.req.raw.signal,
      });
      return writeJson(context, 200, {
        request_id: body.request_id,
        ...ack,
      });
    } catch (error) {
      throw localModelsKitRequestError(error);
    }
  },
  actOnLocalComputerSpeech: async (context) => {
    const management = requireLocalComputerManagement(
      options.localComputerManagement,
    );
    if (!management.actOnLocalSpeech) {
      throw new LocalComputerHttpError(
        503,
        "LOCAL_SPEECH_UNAVAILABLE",
        "Local speech is unavailable",
      );
    }
    const body = parseLocalSpeechActionCommand(
      await options.readJsonBody(context),
    );
    try {
      const ack = await management.actOnLocalSpeech({
        tenantId: options.pathId(context, "tenantId"),
        ownerActorId: options.pathId(context, "ownerActorId"),
        computerId: options.pathId(context, "computerId"),
        action: body.action,
        ...(body.model_id === undefined ? {} : { modelId: body.model_id }),
        ...(body.use_gpu === undefined ? {} : { useGpu: body.use_gpu }),
        ...(body.keep_loaded_seconds === undefined
          ? {}
          : { keepLoadedSeconds: body.keep_loaded_seconds }),
        ...(body.language === undefined ? {} : { language: body.language }),
        ...(body.include_gpu_engine === undefined
          ? {}
          : { includeGpuEngine: body.include_gpu_engine }),
        expiresAt: body.expires_at,
        signal: context.req.raw.signal,
      });
      return writeJson(context, 200, {
        request_id: body.request_id,
        ...ack,
      });
    } catch (error) {
      throw localSpeechRequestError(error);
    }
  },
  transcribeLocalAsr: async (context) => {
    const management = requireLocalComputerManagement(
      options.localComputerManagement,
    );
    if (!management.transcribeLocalAsr) {
      throw new LocalComputerHttpError(
        503,
        "LOCAL_SPEECH_UNAVAILABLE",
        "Local ASR transcription is unavailable",
      );
    }
    const body = parseLocalAsrTranscribeRequest(
      await options.readJsonBody(context, LOCAL_ASR_MAX_BODY_BYTES),
    );
    try {
      const result = await management.transcribeLocalAsr({
        tenantId: body.tenant_id,
        ownerActorId: body.owner_actor_id,
        computerId: body.computer_id,
        ...(body.model_id === undefined ? {} : { modelId: body.model_id }),
        ...(body.language === undefined ? {} : { language: body.language }),
        ...(body.use_gpu === undefined ? {} : { useGpu: body.use_gpu }),
        ...(body.keep_loaded_seconds === undefined
          ? {}
          : { keepLoadedSeconds: body.keep_loaded_seconds }),
        audioWavBase64: body.audio_wav_base64,
        signal: context.req.raw.signal,
      });
      return writeJson(context, 200, {
        text: result.text,
        ...(result.language === undefined ? {} : { language: result.language }),
        ...(result.duration === undefined ? {} : { duration: result.duration }),
        model: result.model,
        requested_device: result.requestedDevice,
        ...(result.effectiveDevice === undefined
          ? {}
          : { effective_device: result.effectiveDevice }),
        ...(result.fallbackReason === undefined
          ? {}
          : { fallback_reason: result.fallbackReason }),
        ...(result.segments === undefined ? {} : { segments: result.segments }),
      });
    } catch (error) {
      throw localAsrTranscribeRequestError(error);
    }
  },
  synthesizeLocalTts: async (context) => {
    const management = requireLocalComputerManagement(
      options.localComputerManagement,
    );
    if (!management.synthesizeLocalTts) {
      throw new LocalComputerHttpError(
        503,
        "LOCAL_TTS_UNAVAILABLE",
        "Local TTS synthesis is unavailable",
      );
    }
    const body = parseInternalLocalTtsSynthesizeRequest(
      await options.readJsonBody(context),
    );
    try {
      const result = await management.synthesizeLocalTts({
        tenantId: body.tenant_id,
        ownerActorId: body.owner_actor_id,
        computerId: body.computer_id,
        input: body.input,
        ...(body.model_id === undefined ? {} : { modelId: body.model_id }),
        ...(body.voice === undefined ? {} : { voice: body.voice }),
        ...(body.speed === undefined ? {} : { speed: body.speed }),
        ...(body.response_format === undefined
          ? {}
          : { responseFormat: body.response_format }),
        ...(body.use_gpu === undefined ? {} : { useGpu: body.use_gpu }),
        ...(body.keep_loaded_seconds === undefined
          ? {}
          : { keepLoadedSeconds: body.keep_loaded_seconds }),
        ...(body.instructions === undefined
          ? {}
          : { instructions: body.instructions }),
        ...(body.context_id === undefined
          ? {}
          : { contextId: body.context_id }),
        signal: context.req.raw.signal,
      });
      return writeJson(context, 200, {
        audio_wav_base64: result.audioWavBase64,
        content_type: result.contentType,
        sample_rate: result.sampleRate,
        duration_seconds: result.durationSeconds,
        model: result.model,
        voice: result.voice,
        requested_device: result.requestedDevice,
        ...(result.effectiveDevice === undefined
          ? {}
          : { effective_device: result.effectiveDevice }),
        ...(result.fallbackReason === undefined
          ? {}
          : { fallback_reason: result.fallbackReason }),
      });
    } catch (error) {
      throw localTtsSynthesizeRequestError(error);
    }
  },
  streamLocalTts: async (context) => {
    const management = requireLocalComputerManagement(
      options.localComputerManagement,
    );
    if (!management.streamLocalTts) {
      throw new LocalComputerHttpError(
        501,
        "LOCAL_TTS_STREAM_UNSUPPORTED",
        "Local TTS streaming is unavailable",
      );
    }
    const body = parseInternalLocalTtsSynthesizeRequest(
      await options.readJsonBody(context),
    );
    let started: LocalTtsStreamStart | undefined;
    try {
      started = await management.streamLocalTts({
        tenantId: body.tenant_id,
        ownerActorId: body.owner_actor_id,
        computerId: body.computer_id,
        input: body.input,
        ...(body.model_id === undefined ? {} : { modelId: body.model_id }),
        ...(body.voice === undefined ? {} : { voice: body.voice }),
        ...(body.speed === undefined ? {} : { speed: body.speed }),
        ...(body.use_gpu === undefined ? {} : { useGpu: body.use_gpu }),
        ...(body.keep_loaded_seconds === undefined
          ? {}
          : { keepLoadedSeconds: body.keep_loaded_seconds }),
        ...(body.instructions === undefined
          ? {}
          : { instructions: body.instructions }),
        ...(body.context_id === undefined
          ? {}
          : { contextId: body.context_id }),
        signal: context.req.raw.signal,
      });
      const headers = new Headers({
        "content-type": "audio/pcm",
        "cache-control": "no-store",
        "x-audio-sample-rate": String(started.sampleRate),
        "x-audio-channels": "1",
        "x-audio-bit-depth": "16",
      });
      if (started.model) {
        headers.set("x-tts-model", encodeAsciiHeaderValue(started.model));
      }
      if (started.voice) {
        headers.set("x-tts-voice", encodeAsciiHeaderValue(started.voice));
      }
      if (started.requestedDevice) {
        headers.set(
          "x-tts-requested-device",
          encodeAsciiHeaderValue(started.requestedDevice),
        );
      }
      if (started.effectiveDevice) {
        headers.set(
          "x-tts-effective-device",
          encodeAsciiHeaderValue(started.effectiveDevice),
        );
      }
      if (started.fallbackReason) {
        headers.set(
          "x-tts-fallback-reason",
          encodeAsciiHeaderValue(started.fallbackReason),
        );
      }
      return new Response(started.stream, { status: 200, headers });
    } catch (error) {
      try {
        started?.cancel();
      } catch {
        // Ignore stream cleanup failures while propagating the original error.
      }
      throw localTtsSynthesizeRequestError(error);
    }
  },
  actOnLocalComputerTts: async (context) => {
    const management = requireLocalComputerManagement(
      options.localComputerManagement,
    );
    if (!management.actOnLocalTts) {
      throw new LocalComputerHttpError(
        503,
        "LOCAL_TTS_UNAVAILABLE",
        "Local TTS is unavailable",
      );
    }
    const body = parseLocalTtsActionCommand(
      await options.readJsonBody(context),
    );
    try {
      const ack = await management.actOnLocalTts({
        tenantId: options.pathId(context, "tenantId"),
        ownerActorId: options.pathId(context, "ownerActorId"),
        computerId: options.pathId(context, "computerId"),
        action: body.action,
        ...(body.model_id === undefined ? {} : { modelId: body.model_id }),
        ...(body.voice === undefined ? {} : { voice: body.voice }),
        ...(body.speed === undefined ? {} : { speed: body.speed }),
        ...(body.response_format === undefined
          ? {}
          : { responseFormat: body.response_format }),
        ...(body.use_gpu === undefined ? {} : { useGpu: body.use_gpu }),
        ...(body.keep_loaded_seconds === undefined
          ? {}
          : { keepLoadedSeconds: body.keep_loaded_seconds }),
        ...(body.language === undefined ? {} : { language: body.language }),
        ...(body.include_gpu_engine === undefined
          ? {}
          : { includeGpuEngine: body.include_gpu_engine }),
        expiresAt: body.expires_at,
        signal: context.req.raw.signal,
      });
      return writeJson(context, 200, {
        request_id: body.request_id,
        ...ack,
      });
    } catch (error) {
      throw localTtsRequestError(error);
    }
  },
  synthesizeLocalComputerTts: async (context) => {
    const management = requireLocalComputerManagement(
      options.localComputerManagement,
    );
    if (!management.synthesizeLocalTts) {
      throw new LocalComputerHttpError(
        503,
        "LOCAL_TTS_UNAVAILABLE",
        "Local TTS synthesis is unavailable",
      );
    }
    const body = parseLocalTtsSynthesizeCommand(
      await options.readJsonBody(context),
    );
    try {
      const result = await management.synthesizeLocalTts({
        tenantId: options.pathId(context, "tenantId"),
        ownerActorId: options.pathId(context, "ownerActorId"),
        computerId: options.pathId(context, "computerId"),
        input: body.input,
        ...(body.model_id === undefined ? {} : { modelId: body.model_id }),
        ...(body.voice === undefined ? {} : { voice: body.voice }),
        ...(body.speed === undefined ? {} : { speed: body.speed }),
        ...(body.response_format === undefined
          ? {}
          : { responseFormat: body.response_format }),
        ...(body.use_gpu === undefined ? {} : { useGpu: body.use_gpu }),
        ...(body.keep_loaded_seconds === undefined
          ? {}
          : { keepLoadedSeconds: body.keep_loaded_seconds }),
        ...(body.instructions === undefined
          ? {}
          : { instructions: body.instructions }),
        signal: context.req.raw.signal,
      });
      return writeJson(context, 200, {
        audio_wav_base64: result.audioWavBase64,
        content_type: result.contentType,
        sample_rate: result.sampleRate,
        duration_seconds: result.durationSeconds,
        model: result.model,
        voice: result.voice,
        requested_device: result.requestedDevice,
        ...(result.effectiveDevice === undefined
          ? {}
          : { effective_device: result.effectiveDevice }),
        ...(result.fallbackReason === undefined
          ? {}
          : { fallback_reason: result.fallbackReason }),
      });
    } catch (error) {
      throw localTtsSynthesizeRequestError(error);
    }
  },
  getLocalComputerModelSource: async (context) => {
    const management = requireModelSourceManagement(
      options.localComputerManagement,
    );
    try {
      const { status } = await management.modelSource({
        tenantId: options.pathId(context, "tenantId"),
        ownerActorId: options.pathId(context, "ownerActorId"),
        computerId: options.pathId(context, "computerId"),
        action: "status",
        signal: context.req.raw.signal,
      });
      if (!status) {
        throw new LocalComputerHttpError(
          502,
          "MODEL_SOURCE_EMPTY",
          "Local Computer returned no model source status",
        );
      }
      return writeJson(context, 200, status);
    } catch (error) {
      throw modelSourceRequestError(error);
    }
  },
  applyLocalComputerModelSource: async (context) => {
    const management = requireModelSourceManagement(
      options.localComputerManagement,
    );
    const body = parseModelSourceApplyCommand(
      await options.readJsonBody(context),
    );
    try {
      const { status } = await management.modelSource({
        tenantId: options.pathId(context, "tenantId"),
        ownerActorId: options.pathId(context, "ownerActorId"),
        computerId: options.pathId(context, "computerId"),
        action: "apply",
        mode: body.mode,
        ...(body.runtime ? { runtime: body.runtime } : {}),
        ...(body.local_model_id ? { localModelId: body.local_model_id } : {}),
        ...(body.byok ? { byok: body.byok } : {}),
        signal: context.req.raw.signal,
      });
      if (!status) {
        throw new LocalComputerHttpError(
          502,
          "MODEL_SOURCE_EMPTY",
          "Local Computer returned no model source status",
        );
      }
      return writeJson(context, 200, status);
    } catch (error) {
      throw modelSourceRequestError(error);
    }
  },
  testLocalComputerByok: async (context) => {
    const management = requireModelSourceManagement(
      options.localComputerManagement,
    );
    const byok = parseByokTestRequest(await options.readJsonBody(context));
    try {
      const { testResult } = await management.modelSource({
        tenantId: options.pathId(context, "tenantId"),
        ownerActorId: options.pathId(context, "ownerActorId"),
        computerId: options.pathId(context, "computerId"),
        action: "test",
        byok,
        signal: context.req.raw.signal,
      });
      if (!testResult) {
        throw new LocalComputerHttpError(
          502,
          "BYOK_CHECK_EMPTY",
          "Local Computer returned no BYOK check result",
        );
      }
      return writeJson(context, 200, testResult);
    } catch (error) {
      throw modelSourceRequestError(error);
    }
  },
  listLocalComputerByokModels: async (context) => {
    const management = requireModelSourceManagement(
      options.localComputerManagement,
    );
    const byok = parseByokEndpointInput(await options.readJsonBody(context));
    try {
      const { modelList } = await management.modelSource({
        tenantId: options.pathId(context, "tenantId"),
        ownerActorId: options.pathId(context, "ownerActorId"),
        computerId: options.pathId(context, "computerId"),
        action: "models",
        byok,
        signal: context.req.raw.signal,
      });
      if (!modelList) {
        throw new LocalComputerHttpError(
          502,
          "BYOK_MODELS_EMPTY",
          "Local Computer returned no BYOK model list",
        );
      }
      return writeJson(context, 200, modelList);
    } catch (error) {
      throw modelSourceRequestError(error);
    }
  },
  getLocalComputerDownloadSource: (context) =>
    readDownloadSource(options, context, "status"),
  setLocalComputerDownloadSource: async (context) => {
    const body = await options.readJsonBody(context);
    const preference =
      body &&
      typeof body === "object" &&
      "preference" in body &&
      (body.preference === "auto" ||
        body.preference === "cn" ||
        body.preference === "global")
        ? body.preference
        : undefined;
    if (!preference) {
      throw new LocalComputerHttpError(
        400,
        "invalid_download_source",
        "preference must be auto, cn, or global",
      );
    }
    return readDownloadSource(options, context, "set", preference);
  },
  redetectLocalComputerDownloadSource: (context) =>
    readDownloadSource(options, context, "redetect"),
});

const requireModelSourceManagement = (
  management: LocalComputerManagement | undefined,
): LocalComputerManagement &
  Required<Pick<LocalComputerManagement, "modelSource">> => {
  const available = requireLocalComputerManagement(management);
  if (!available.modelSource) {
    throw new LocalComputerHttpError(
      503,
      "MODEL_SOURCE_UNAVAILABLE",
      "Model source management is unavailable",
    );
  }
  return available as LocalComputerManagement &
    Required<Pick<LocalComputerManagement, "modelSource">>;
};

const BYOK_MODEL_ID_PATTERN = /^[-a-zA-Z0-9_./:@]{1,256}$/u;

const isByokUrlPath = (value: unknown): value is string =>
  typeof value === "string" && validByokPath(value);

interface ByokAddress {
  readonly base_url: string;
  readonly path: string;
  readonly endpoint: string;
  readonly protocol: ByokConfigInput["protocol"];
}

const byokAddress = (value: Record<string, unknown>): ByokAddress | null =>
  typeof value.base_url === "string" &&
  value.base_url.trim().length > 0 &&
  value.base_url.length <= 2048 &&
  isByokUrlPath(value.path) &&
  isByokUrlPath(value.endpoint) &&
  isByokProtocol(value.protocol)
    ? {
        base_url: value.base_url.trim(),
        path: value.path,
        endpoint: value.endpoint,
        protocol: value.protocol,
      }
    : null;

const BYOK_ADDRESS_KEYS = ["base_url", "path", "endpoint", "protocol"];

// Never include the request body in the error; it carries the API key.
const parseByokInput = (value: unknown): ByokConfigInput => {
  const address = isRecord(value) ? byokAddress(value) : null;
  if (
    !isRecord(value) ||
    !address ||
    Object.keys(value).some(
      (key) =>
        ![
          ...BYOK_ADDRESS_KEYS,
          "api_key",
          "model_id",
          "context_window",
          "reuse_saved_key",
        ].includes(key),
    ) ||
    typeof value.model_id !== "string" ||
    !BYOK_MODEL_ID_PATTERN.test(value.model_id.trim()) ||
    (value.api_key !== undefined &&
      (typeof value.api_key !== "string" || value.api_key.length > 4096)) ||
    (value.context_window !== undefined &&
      (!Number.isSafeInteger(value.context_window) ||
        Number(value.context_window) < 1 ||
        Number(value.context_window) > 2_147_483_647)) ||
    (value.reuse_saved_key !== undefined &&
      typeof value.reuse_saved_key !== "boolean")
  ) {
    throw new LocalComputerHttpError(
      400,
      "BYOK_INVALID_CONFIG",
      "BYOK configuration is invalid",
    );
  }
  return {
    ...address,
    ...(value.api_key !== undefined ? { api_key: value.api_key } : {}),
    model_id: value.model_id.trim(),
    ...(value.context_window !== undefined
      ? { context_window: Number(value.context_window) }
      : {}),
    ...(value.reuse_saved_key !== undefined
      ? { reuse_saved_key: value.reuse_saved_key }
      : {}),
  };
};

// Never include the request body in the error; it carries the API key.
const parseByokEndpointInput = (value: unknown): ByokConfigInput => {
  const address = isRecord(value) ? byokAddress(value) : null;
  if (
    !isRecord(value) ||
    !address ||
    Object.keys(value).some(
      (key) =>
        ![...BYOK_ADDRESS_KEYS, "api_key", "reuse_saved_key"].includes(key),
    ) ||
    (value.api_key !== undefined &&
      (typeof value.api_key !== "string" || value.api_key.length > 4096)) ||
    (value.reuse_saved_key !== undefined &&
      typeof value.reuse_saved_key !== "boolean")
  ) {
    throw new LocalComputerHttpError(
      400,
      "BYOK_INVALID_CONFIG",
      "BYOK endpoint is invalid",
    );
  }
  return {
    ...address,
    ...(value.api_key !== undefined ? { api_key: value.api_key } : {}),
    ...(value.reuse_saved_key !== undefined
      ? { reuse_saved_key: value.reuse_saved_key }
      : {}),
  };
};

const isModelSourceRuntime = (
  value: unknown,
): value is NonNullable<LocalModelSourceCommand["runtime"]> =>
  value === "claude" ||
  value === "codex" ||
  value === "pi" ||
  value === "antigravity";

const parseByokTestRequest = (value: unknown): ByokConfigInput => {
  if (!isRecord(value) || Object.keys(value).some((key) => key !== "byok")) {
    throw new LocalComputerHttpError(
      400,
      "BYOK_INVALID_CONFIG",
      "BYOK configuration is invalid",
    );
  }
  return parseByokInput(value.byok);
};

interface ModelSourceApplyBody {
  readonly mode: NonNullable<LocalModelSourceCommand["mode"]>;
  readonly runtime?: LocalModelSourceCommand["runtime"];
  readonly local_model_id?: string;
  readonly byok?: ByokConfigInput;
}

const parseModelSourceApplyCommand = (value: unknown): ModelSourceApplyBody => {
  if (
    !isRecord(value) ||
    Object.keys(value).some(
      (key) => !["mode", "runtime", "local_model_id", "byok"].includes(key),
    ) ||
    (value.mode !== "local" &&
      value.mode !== "subscription" &&
      value.mode !== "byok") ||
    (value.runtime !== undefined && !isModelSourceRuntime(value.runtime)) ||
    (value.local_model_id !== undefined &&
      !isLocalModelId(value.local_model_id))
  ) {
    throw new LocalComputerHttpError(
      400,
      "MODEL_SOURCE_INVALID",
      "Model source command is invalid",
    );
  }
  return {
    mode: value.mode,
    ...(value.runtime !== undefined ? { runtime: value.runtime } : {}),
    ...(value.local_model_id !== undefined
      ? { local_model_id: value.local_model_id }
      : {}),
    ...(value.byok !== undefined ? { byok: parseByokInput(value.byok) } : {}),
  };
};

const modelSourceRequestError = (error: unknown): Error => {
  if (error instanceof LocalComputerNotFoundError) {
    return new LocalComputerHttpError(
      404,
      "LOCAL_COMPUTER_NOT_FOUND",
      error.message,
    );
  }
  if (error instanceof LocalComputerOfflineError) {
    return new LocalComputerHttpError(
      503,
      "LOCAL_COMPUTER_OFFLINE",
      error.message,
    );
  }
  if (error instanceof LocalComputerCapabilityError) {
    return new LocalComputerHttpError(
      409,
      "MODEL_SOURCE_UNSUPPORTED",
      error.message,
    );
  }
  if (error instanceof LocalModelSourceError) {
    if (
      error.code === "MODEL_SOURCE_TIMEOUT" ||
      error.code === "BYOK_CHECK_TIMEOUT"
    ) {
      return new LocalComputerHttpError(503, error.code, error.message);
    }
    if (
      error.code === "BYOK_INVALID_CONFIG" ||
      error.code === "MODEL_SOURCE_INVALID" ||
      error.code === "MODEL_UNKNOWN"
    ) {
      return new LocalComputerHttpError(400, error.code, error.message);
    }
    if (
      error.code === "MODEL_SOURCE_UNSUPPORTED" ||
      error.code === "RUNTIME_NOT_ENABLED" ||
      error.code === "TOOL_NOT_INSTALLED"
    ) {
      return new LocalComputerHttpError(409, error.code, error.message);
    }
    return new LocalComputerHttpError(502, error.code, error.message);
  }
  return error instanceof Error
    ? error
    : new Error("Model source operation failed");
};

const downloadSourceRequestError = (error: unknown): Error => {
  if (error instanceof LocalComputerNotFoundError) {
    return new LocalComputerHttpError(
      404,
      "local_computer_not_found",
      error.message,
    );
  }
  if (error instanceof LocalComputerOfflineError) {
    return new LocalComputerHttpError(
      503,
      "local_computer_offline",
      error.message,
    );
  }
  if (error instanceof LocalComputerCapabilityError) {
    return new LocalComputerHttpError(
      503,
      "download_source_unavailable",
      error.message,
    );
  }
  if (error instanceof LocalDownloadSourceError) {
    const status = error.code === "ENV_FORCED" ? 409 : 502;
    return new LocalComputerHttpError(
      status,
      error.code.toLowerCase(),
      error.message,
    );
  }
  return error instanceof Error
    ? error
    : new Error("Download source operation failed");
};

const readDownloadSource = async (
  options: {
    readonly localComputerManagement: LocalComputerManagement | undefined;
    readonly pathId: (context: Context, name: string) => string;
  },
  context: Context,
  action: "status" | "set" | "redetect",
  preference?: "auto" | "cn" | "global",
) => {
  const management = options.localComputerManagement;
  if (!management?.downloadSource) {
    throw new LocalComputerHttpError(
      503,
      "download_source_unavailable",
      "Download source is unavailable",
    );
  }
  try {
    return writeJson(
      context,
      200,
      await management.downloadSource({
        tenantId: options.pathId(context, "tenantId"),
        ownerActorId: options.pathId(context, "ownerActorId"),
        computerId: options.pathId(context, "computerId"),
        action,
        ...(preference ? { preference } : {}),
        signal: context.req.raw.signal,
      }),
    );
  } catch (error) {
    throw downloadSourceRequestError(error);
  }
};

export function registerLocalComputerDownloadSourceRoutes(
  app: Hono,
  handlers: Pick<
    LocalComputerRouteHandlers,
    | "getLocalComputerDownloadSource"
    | "setLocalComputerDownloadSource"
    | "redetectLocalComputerDownloadSource"
  >,
): void {
  const basePath =
    "/v1/tenants/:tenantId/owners/:ownerActorId/local-computers/:computerId/download-source";
  app.get(basePath, handlers.getLocalComputerDownloadSource);
  app.put(basePath, handlers.setLocalComputerDownloadSource);
  app.all(basePath, (context) => methodNotAllowed(context, "GET, PUT"));
  const redetectPath = `${basePath}/redetect`;
  app.post(redetectPath, handlers.redetectLocalComputerDownloadSource);
  app.all(redetectPath, (context) => methodNotAllowed(context, "POST"));
}

export function registerLocalComputerModelSourceRoutes(
  app: Hono,
  handlers: Pick<
    LocalComputerRouteHandlers,
    | "getLocalComputerModelSource"
    | "applyLocalComputerModelSource"
    | "testLocalComputerByok"
    | "listLocalComputerByokModels"
  >,
): void {
  const basePath =
    "/v1/tenants/:tenantId/owners/:ownerActorId/local-computers/:computerId/model-source";
  const testPath = `${basePath}/test`;
  const modelsPath = `${basePath}/models`;
  app.get(basePath, handlers.getLocalComputerModelSource);
  app.post(basePath, handlers.applyLocalComputerModelSource);
  app.all(basePath, (context) => methodNotAllowed(context, "GET, POST"));
  app.post(testPath, handlers.testLocalComputerByok);
  app.all(testPath, (context) => methodNotAllowed(context, "POST"));
  app.post(modelsPath, handlers.listLocalComputerByokModels);
  app.all(modelsPath, (context) => methodNotAllowed(context, "POST"));
}

const computerPermissions = async (
  options: {
    readonly localComputerManagement: LocalComputerManagement | undefined;
    readonly pathId: (context: Context, name: string) => string;
  },
  context: Context,
  step: Pick<
    LocalComputerPermissionCommand,
    "action" | "subject" | "permission"
  >,
): Promise<Response> => {
  const management = requireLocalComputerManagement(
    options.localComputerManagement,
  );
  if (!management.computerPermissions) {
    throw new LocalComputerHttpError(
      503,
      "computer_permissions_unavailable",
      "Computer permissions are unavailable",
    );
  }
  try {
    const status = await management.computerPermissions({
      tenantId: options.pathId(context, "tenantId"),
      ownerActorId: options.pathId(context, "ownerActorId"),
      computerId: options.pathId(context, "computerId"),
      ...step,
      signal: context.req.raw.signal,
    });
    return writeJson(context, 200, status);
  } catch (error) {
    throw computerPermissionRequestError(error);
  }
};

/**
 * Mounts the browser connection skip route next to the generated Agent
 * management routes, which do not own this path yet.
 */
export const registerLocalComputerBrowserSkipRoute = (
  app: Hono,
  handlers: Pick<
    LocalComputerRouteHandlers,
    "skipLocalComputerBrowserConnection"
  >,
): void => {
  const path =
    "/v1/tenants/:tenantId/owners/:ownerActorId/local-computers/:computerId/browser-connection/skip";
  app.post(path, handlers.skipLocalComputerBrowserConnection);
  app.all(path, (context) => methodNotAllowed(context, "POST"));
};

/**
 * Mounts the permission routes next to the generated Agent management routes,
 * which do not own this path yet.
 */
export const registerLocalComputerPermissionRoutes = (
  app: Hono,
  handlers: Pick<
    LocalComputerRouteHandlers,
    "getLocalComputerPermissions" | "actOnLocalComputerPermission"
  >,
): void => {
  const path =
    "/v1/tenants/:tenantId/owners/:ownerActorId/local-computers/:computerId/permissions";
  app.get(path, handlers.getLocalComputerPermissions);
  app.post(path, handlers.actOnLocalComputerPermission);
  app.all(path, (context) => methodNotAllowed(context, "GET, POST"));
};

const runtimeSetup = async (
  options: {
    readonly localComputerManagement: LocalComputerManagement | undefined;
    readonly pathId: (context: Context, name: string) => string;
  },
  context: Context,
  step: Pick<
    LocalRuntimeSetupCommand,
    "runtime" | "action" | "method" | "code"
  >,
): Promise<Response> => {
  const management = requireLocalComputerManagement(
    options.localComputerManagement,
  );
  if (!management.runtimeSetup) {
    throw new LocalComputerHttpError(
      503,
      "runtime_setup_unavailable",
      "Runtime setup is unavailable",
    );
  }
  try {
    const status = await management.runtimeSetup({
      tenantId: options.pathId(context, "tenantId"),
      ownerActorId: options.pathId(context, "ownerActorId"),
      computerId: options.pathId(context, "computerId"),
      ...step,
      signal: context.req.raw.signal,
    });
    return writeJson(context, 200, status);
  } catch (error) {
    throw runtimeSetupRequestError(error);
  }
};

export function registerLocalComputerRuntimeSetupRoutes(
  app: Hono,
  handlers: Pick<
    LocalComputerRouteHandlers,
    "getLocalComputerRuntimeSetup" | "actOnLocalComputerRuntimeSetup"
  >,
): void {
  const postPath =
    "/v1/tenants/:tenantId/owners/:ownerActorId/local-computers/:computerId/runtime-setup";
  const getPath = `${postPath}/:runtimeType`;
  app.post(postPath, handlers.actOnLocalComputerRuntimeSetup);
  app.all(postPath, (context) => methodNotAllowed(context, "POST"));
  app.get(getPath, handlers.getLocalComputerRuntimeSetup);
  app.all(getPath, (context) => methodNotAllowed(context, "GET"));
}

const parseManagedSetupRuntime = (value: unknown): ManagedSetupRuntime => {
  if (isManagedSetupRuntime(value)) return value;
  throw new LocalComputerHttpError(
    400,
    "invalid_runtime_setup_request",
    "Runtime setup request specifies an unsupported runtime",
  );
};

const RUNTIME_SETUP_REQUEST_KEYS = ["runtime", "action", "method", "code"];

// Never include the request body in the error; submit_code carries an OAuth code.
const parseRuntimeSetupRequest = (
  value: unknown,
): Pick<LocalRuntimeSetupCommand, "runtime" | "action" | "method" | "code"> => {
  if (
    !isRecord(value) ||
    Object.keys(value).some(
      (key) => !RUNTIME_SETUP_REQUEST_KEYS.includes(key),
    ) ||
    !isManagedSetupRuntime(value.runtime) ||
    (value.action !== "install" &&
      value.action !== "update" &&
      value.action !== "login" &&
      value.action !== "submit_code" &&
      value.action !== "cancel") ||
    (value.method !== undefined &&
      value.method !== "browser" &&
      value.method !== "device") ||
    (value.code !== undefined &&
      (typeof value.code !== "string" || value.code.length > 4096))
  ) {
    throw new LocalComputerHttpError(
      400,
      "invalid_runtime_setup_request",
      "Runtime setup request is invalid",
    );
  }
  const code = typeof value.code === "string" ? value.code.trim() : undefined;
  if (value.action === "submit_code" && !code) {
    throw new LocalComputerHttpError(
      400,
      "invalid_runtime_setup_request",
      "Authorization code is required",
    );
  }
  if (value.action !== "submit_code" && value.code !== undefined) {
    throw new LocalComputerHttpError(
      400,
      "invalid_runtime_setup_request",
      "Authorization code is only allowed for submit_code",
    );
  }
  if (value.action !== "login" && value.method !== undefined) {
    throw new LocalComputerHttpError(
      400,
      "invalid_runtime_setup_request",
      "Runtime login method is only allowed for login",
    );
  }
  const method =
    value.method === "browser" || value.method === "device"
      ? value.method
      : undefined;
  return {
    runtime: value.runtime,
    action: value.action,
    ...(method ? { method } : {}),
    ...(code ? { code } : {}),
  };
};

const runtimeSetupRequestError = (error: unknown): Error => {
  if (error instanceof LocalComputerNotFoundError) {
    return new LocalComputerHttpError(
      404,
      "local_computer_not_found",
      error.message,
    );
  }
  if (error instanceof LocalComputerOfflineError) {
    return new LocalComputerHttpError(
      503,
      "local_computer_offline",
      error.message,
    );
  }
  if (error instanceof LocalComputerCapabilityError) {
    return new LocalComputerHttpError(
      409,
      "runtime_setup_capability_unavailable",
      error.message,
    );
  }
  if (error instanceof LocalRuntimeSetupError) {
    return error.code === "RUNTIME_SETUP_TIMEOUT"
      ? new LocalComputerHttpError(503, error.code, error.message)
      : new LocalComputerHttpError(502, error.code, error.message);
  }
  return error instanceof Error
    ? error
    : new Error("Runtime setup operation failed");
};

/**
 * Mounts the local-models action and custom hub routes next to the generated
 * Agent management routes, which do not own these paths yet.
 */
export const registerLocalComputerModelRoutes = (
  app: Hono,
  handlers: Pick<
    LocalComputerRouteHandlers,
    | "actOnLocalComputerModels"
    | "searchLocalComputerCustomModels"
    | "probeLocalComputerCustomModel"
    | "downloadLocalComputerCustomModel"
  >,
): void => {
  const basePath =
    "/v1/tenants/:tenantId/owners/:ownerActorId/local-computers/:computerId";
  const actionPath = `${basePath}/local-model-actions`;
  const searchPath = `${basePath}/local-models/custom/search`;
  const probePath = `${basePath}/local-models/custom/probe`;
  const downloadPath = `${basePath}/local-models/custom/download`;
  app.post(actionPath, handlers.actOnLocalComputerModels);
  app.all(actionPath, (context) => methodNotAllowed(context, "POST"));
  app.post(searchPath, handlers.searchLocalComputerCustomModels);
  app.all(searchPath, (context) => methodNotAllowed(context, "POST"));
  app.post(probePath, handlers.probeLocalComputerCustomModel);
  app.all(probePath, (context) => methodNotAllowed(context, "POST"));
  app.post(downloadPath, handlers.downloadLocalComputerCustomModel);
  app.all(downloadPath, (context) => methodNotAllowed(context, "POST"));
};

export function registerLocalComputerModelsKitRoutes(
  app: Hono,
  handlers: Pick<LocalComputerRouteHandlers, "actOnLocalComputerModelsKit">,
): void {
  const path =
    "/v1/tenants/:tenantId/owners/:ownerActorId/local-computers/:computerId/local-models-kit-actions";
  app.post(path, handlers.actOnLocalComputerModelsKit);
  app.all(path, (context) => methodNotAllowed(context, "POST"));
}

export const registerLocalComputerSpeechRoutes = (
  app: Hono,
  handlers: Pick<LocalComputerRouteHandlers, "actOnLocalComputerSpeech">,
): void => {
  const path =
    "/v1/tenants/:tenantId/owners/:ownerActorId/local-computers/:computerId/local-speech-actions";
  app.post(path, handlers.actOnLocalComputerSpeech);
  app.all(path, (context) => methodNotAllowed(context, "POST"));
};

export const registerLocalAsrTranscribeRoute = (
  app: Hono,
  handlers: Pick<LocalComputerRouteHandlers, "transcribeLocalAsr">,
): void => {
  const path = "/internal/v1/voice/local-asr/transcribe";
  app.post(path, handlers.transcribeLocalAsr);
  app.all(path, (context) => methodNotAllowed(context, "POST"));
};

export function registerLocalTtsSynthesizeRoute(
  app: Hono,
  handlers: Pick<LocalComputerRouteHandlers, "synthesizeLocalTts">,
): void {
  const path = "/internal/v1/voice/local-tts/synthesize";
  app.post(path, handlers.synthesizeLocalTts);
  app.all(path, (context) => methodNotAllowed(context, "POST"));
}

export function registerLocalTtsStreamRoute(
  app: Hono,
  handlers: Pick<LocalComputerRouteHandlers, "streamLocalTts">,
): void {
  const path = "/internal/v1/voice/local-tts/stream";
  app.post(path, handlers.streamLocalTts);
  app.all(path, (context) => methodNotAllowed(context, "POST"));
}

export function registerLocalComputerTtsRoutes(
  app: Hono,
  handlers: Pick<
    LocalComputerRouteHandlers,
    "actOnLocalComputerTts" | "synthesizeLocalComputerTts"
  >,
): void {
  const actionsPath =
    "/v1/tenants/:tenantId/owners/:ownerActorId/local-computers/:computerId/local-tts-actions";
  const synthesizePath =
    "/v1/tenants/:tenantId/owners/:ownerActorId/local-computers/:computerId/local-tts-synthesize";
  app.post(actionsPath, handlers.actOnLocalComputerTts);
  app.all(actionsPath, (context) => methodNotAllowed(context, "POST"));
  app.post(synthesizePath, handlers.synthesizeLocalComputerTts);
  app.all(synthesizePath, (context) => methodNotAllowed(context, "POST"));
}

const LOCAL_MODEL_ACTIONS: ReadonlySet<unknown> = new Set([
  "download",
  "cancel",
  "load",
  "unload",
  "remove",
  "refresh",
  "upgrade_engine",
  "smoke_test",
  "custom_download",
]);

const isCustomHub = (value: unknown): value is "huggingface" | "modelscope" =>
  value === "huggingface" || value === "modelscope";

const CUSTOM_REPO_SEGMENT_RE = /^[A-Za-z0-9._-]+$/;

const hasAsciiControl = (value: string): boolean => {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
};

const hasWindowsDrivePrefix = (value: string): boolean =>
  value.length >= 2 &&
  value[1] === ":" &&
  ((value[0]! >= "A" && value[0]! <= "Z") ||
    (value[0]! >= "a" && value[0]! <= "z"));

const isValidCustomFilePath = (value: string): boolean => {
  if (
    value.length === 0 ||
    value.length > 512 ||
    value.includes("\\") ||
    hasAsciiControl(value) ||
    hasWindowsDrivePrefix(value)
  ) {
    return false;
  }
  const segments = value.split("/");
  return segments.every(
    (seg) =>
      seg.length > 0 &&
      seg !== "." &&
      seg !== ".." &&
      !hasWindowsDrivePrefix(seg),
  );
};

const isValidCustomRepoId = (value: string): boolean => {
  if (value.length === 0 || value.length > 256 || hasAsciiControl(value)) {
    return false;
  }
  const parts = value.split("/");
  if (parts.length !== 2) return false;
  return parts.every(
    (seg) =>
      seg.length > 0 &&
      seg !== "." &&
      seg !== ".." &&
      CUSTOM_REPO_SEGMENT_RE.test(seg),
  );
};

const isValidCustomRevision = (value: string): boolean => {
  if (
    value.length === 0 ||
    value.length > 128 ||
    hasAsciiControl(value) ||
    value.includes("\\") ||
    /\s/.test(value) ||
    value.includes("..")
  ) {
    return false;
  }
  return value
    .split("/")
    .every((seg) => seg.length > 0 && seg !== "." && seg !== "..");
};

// Never include the request body in validation errors; custom payloads may carry a hub token.
const parseCustomDownloadInput = (
  value: unknown,
): LocalModelCustomDownloadInput => {
  if (
    !isRecord(value) ||
    Object.keys(value).some(
      (key) =>
        ![
          "hub",
          "repo_id",
          "revision",
          "variant_id",
          "files",
          "mmproj",
          "force_memory",
          "replace",
          "token",
        ].includes(key),
    ) ||
    !isCustomHub(value.hub) ||
    typeof value.repo_id !== "string" ||
    !isValidCustomRepoId(value.repo_id.trim()) ||
    typeof value.variant_id !== "string" ||
    value.variant_id.trim().length === 0 ||
    value.variant_id.length > 128 ||
    hasAsciiControl(value.variant_id) ||
    (value.revision !== undefined &&
      (typeof value.revision !== "string" ||
        !isValidCustomRevision(value.revision.trim()))) ||
    (value.files !== undefined &&
      (!Array.isArray(value.files) ||
        value.files.length > 256 ||
        !value.files.every(
          (item) => typeof item === "string" && isValidCustomFilePath(item),
        ))) ||
    (value.mmproj !== undefined &&
      (typeof value.mmproj !== "string" ||
        !isValidCustomFilePath(value.mmproj.trim()))) ||
    (value.force_memory !== undefined &&
      typeof value.force_memory !== "boolean") ||
    (value.replace !== undefined && typeof value.replace !== "boolean") ||
    (value.token !== undefined &&
      (typeof value.token !== "string" || value.token.length > 4096))
  ) {
    throw new LocalComputerHttpError(
      400,
      "INVALID_LOCAL_MODEL_ACTION",
      "Custom model download input is invalid",
    );
  }
  return {
    hub: value.hub,
    repo_id: value.repo_id.trim(),
    variant_id: value.variant_id.trim(),
    ...(value.revision !== undefined
      ? { revision: value.revision.trim() }
      : {}),
    ...(value.files !== undefined ? { files: value.files as string[] } : {}),
    ...(value.mmproj !== undefined ? { mmproj: value.mmproj.trim() } : {}),
    ...(value.force_memory !== undefined
      ? { force_memory: value.force_memory }
      : {}),
    ...(value.replace !== undefined ? { replace: value.replace } : {}),
    ...(value.token !== undefined ? { token: value.token } : {}),
  };
};

// Never include the request body in validation errors; it may carry a hub token.
const parseCustomSearchRequest = (
  value: unknown,
): LocalModelCustomSearchInput => {
  if (
    !isRecord(value) ||
    Object.keys(value).some(
      (key) => !["hub", "query", "format", "limit", "token"].includes(key),
    ) ||
    (value.hub !== undefined &&
      value.hub !== "all" &&
      value.hub !== "huggingface" &&
      value.hub !== "modelscope") ||
    (value.query !== undefined &&
      (typeof value.query !== "string" || value.query.length > 256)) ||
    (value.format !== undefined &&
      value.format !== "compatible" &&
      value.format !== "gguf" &&
      value.format !== "mlx" &&
      value.format !== "all") ||
    (value.limit !== undefined &&
      (!Number.isSafeInteger(value.limit) ||
        Number(value.limit) < 1 ||
        Number(value.limit) > 50)) ||
    (value.token !== undefined &&
      (typeof value.token !== "string" || value.token.length > 4096))
  ) {
    throw new LocalComputerHttpError(
      400,
      "INVALID_REPO_SPEC",
      "Custom model search request is invalid",
    );
  }
  return {
    ...(value.hub !== undefined ? { hub: value.hub } : {}),
    ...(value.query !== undefined ? { query: value.query } : {}),
    ...(value.format !== undefined ? { format: value.format } : {}),
    ...(value.limit !== undefined ? { limit: Number(value.limit) } : {}),
    ...(value.token !== undefined ? { token: value.token } : {}),
  };
};

// Never include the request body in validation errors; it may carry a hub token.
const parseCustomProbeRequest = (
  value: unknown,
): LocalModelCustomProbeInput => {
  if (
    !isRecord(value) ||
    Object.keys(value).some(
      (key) =>
        !["target", "hub", "revision", "file_name", "token"].includes(key),
    ) ||
    typeof value.target !== "string" ||
    value.target.trim().length === 0 ||
    value.target.length > 2048 ||
    hasAsciiControl(value.target) ||
    (value.hub !== undefined &&
      value.hub !== "auto" &&
      value.hub !== "huggingface" &&
      value.hub !== "modelscope") ||
    (value.revision !== undefined &&
      (typeof value.revision !== "string" ||
        !isValidCustomRevision(value.revision.trim()))) ||
    (value.file_name !== undefined &&
      (typeof value.file_name !== "string" ||
        !isValidCustomFilePath(value.file_name.trim()))) ||
    (value.token !== undefined &&
      (typeof value.token !== "string" || value.token.length > 4096))
  ) {
    throw new LocalComputerHttpError(
      400,
      "INVALID_REPO_SPEC",
      "Custom model probe request is invalid",
    );
  }
  return {
    target: value.target.trim(),
    ...(value.hub !== undefined ? { hub: value.hub } : {}),
    ...(value.revision !== undefined
      ? { revision: value.revision.trim() }
      : {}),
    ...(value.file_name !== undefined
      ? { file_name: value.file_name.trim() }
      : {}),
    ...(value.token !== undefined ? { token: value.token } : {}),
  };
};

const parseCustomDownloadCommand = (value: unknown) => {
  if (
    !isRecord(value) ||
    Object.keys(value).some(
      (key) => !["request_id", "expires_at", "custom_download"].includes(key),
    ) ||
    !isProtocolId(value.request_id) ||
    !isTimestamp(value.expires_at)
  ) {
    throw new LocalComputerHttpError(
      400,
      "INVALID_LOCAL_MODEL_ACTION",
      "Custom model download command is invalid",
    );
  }
  return {
    request_id: value.request_id,
    expires_at: value.expires_at,
    custom_download: parseCustomDownloadInput(value.custom_download),
  };
};

const parseLocalModelActionCommand = (value: unknown) => {
  const unloadFirst = isRecord(value) ? value.unload_first : undefined;
  const deferUntilIdle = isRecord(value) ? value.defer_until_idle : undefined;
  const forceTerminate = isRecord(value) ? value.force_terminate : undefined;
  if (
    !isRecord(value) ||
    Object.keys(value).some(
      (key) =>
        ![
          "request_id",
          "action",
          "model_id",
          "unload_first",
          "force",
          "defer_until_idle",
          "force_terminate",
          "context_tokens",
          "custom_download",
          "expires_at",
        ].includes(key),
    ) ||
    !isProtocolId(value.request_id) ||
    !LOCAL_MODEL_ACTIONS.has(value.action) ||
    !isTimestamp(value.expires_at)
  ) {
    throw new LocalComputerHttpError(
      400,
      "INVALID_LOCAL_MODEL_ACTION",
      "Local model action is invalid",
    );
  }
  const action = value.action as LocalModelActionCommand["action"];
  const needsNoModelId = action === "refresh" || action === "custom_download";
  if (
    needsNoModelId !== (value.model_id === undefined) ||
    (value.model_id !== undefined && !isLocalModelId(value.model_id)) ||
    (unloadFirst !== undefined &&
      (action !== "load" ||
        !Array.isArray(unloadFirst) ||
        unloadFirst.length > 64 ||
        !unloadFirst.every(isLocalModelId) ||
        new Set(unloadFirst).size !== unloadFirst.length)) ||
    (value.force !== undefined &&
      (action !== "load" || typeof value.force !== "boolean")) ||
    (deferUntilIdle !== undefined &&
      (action !== "upgrade_engine" || typeof deferUntilIdle !== "boolean")) ||
    (forceTerminate !== undefined &&
      (action !== "upgrade_engine" || typeof forceTerminate !== "boolean")) ||
    (deferUntilIdle === true && forceTerminate === true) ||
    (value.context_tokens !== undefined &&
      ((action !== "load" && action !== "smoke_test") ||
        !Number.isSafeInteger(value.context_tokens) ||
        (action === "smoke_test"
          ? value.context_tokens !== 2048 && value.context_tokens !== 4096
          : Number(value.context_tokens) < 512 ||
            Number(value.context_tokens) > 1_048_576))) ||
    (action === "custom_download") !== (value.custom_download !== undefined)
  ) {
    throw new LocalComputerHttpError(
      400,
      "INVALID_LOCAL_MODEL_ACTION",
      "Local model action is invalid",
    );
  }
  return {
    request_id: value.request_id,
    action,
    ...(value.model_id !== undefined ? { model_id: value.model_id } : {}),
    ...(unloadFirst !== undefined
      ? { unload_first: unloadFirst as readonly string[] }
      : {}),
    ...(value.force !== undefined ? { force: value.force } : {}),
    ...(deferUntilIdle !== undefined
      ? { defer_until_idle: deferUntilIdle }
      : {}),
    ...(forceTerminate !== undefined
      ? { force_terminate: forceTerminate }
      : {}),
    ...(value.context_tokens !== undefined
      ? { context_tokens: Number(value.context_tokens) }
      : {}),
    ...(value.custom_download !== undefined
      ? { custom_download: parseCustomDownloadInput(value.custom_download) }
      : {}),
    expires_at: value.expires_at,
  };
};

const localModelsRequestError = (error: unknown): Error => {
  if (error instanceof LocalComputerNotFoundError) {
    return new LocalComputerHttpError(
      404,
      "LOCAL_COMPUTER_NOT_FOUND",
      error.message,
    );
  }
  if (error instanceof LocalComputerOfflineError) {
    return new LocalComputerHttpError(
      503,
      "LOCAL_COMPUTER_OFFLINE",
      error.message,
    );
  }
  if (error instanceof LocalModelsCustomUnsupportedError) {
    return new LocalComputerHttpError(
      409,
      "LOCAL_MODELS_CUSTOM_UNSUPPORTED",
      error.message,
    );
  }
  if (error instanceof LocalComputerCapabilityError) {
    return new LocalComputerHttpError(
      409,
      "LOCAL_MODELS_UNSUPPORTED",
      error.message,
    );
  }
  if (error instanceof LocalModelsActionTimeoutError) {
    return new LocalComputerHttpError(
      503,
      "LOCAL_MODELS_ACTION_TIMEOUT",
      error.message,
    );
  }
  if (error instanceof LocalModelsCustomError) {
    if (error.code === "INVALID_REPO_SPEC") {
      return new LocalComputerHttpError(400, error.code, error.message);
    }
    if (
      error.code === "TOOL_NOT_INSTALLED" ||
      error.code === "LOCAL_MODELS_CUSTOM_UNSUPPORTED"
    ) {
      return new LocalComputerHttpError(409, error.code, error.message);
    }
    if (error.code === "LOCAL_MODELS_CUSTOM_EXPIRED") {
      return new LocalComputerHttpError(503, error.code, error.message);
    }
    return new LocalComputerHttpError(502, error.code, error.message);
  }
  return error instanceof Error
    ? error
    : new Error("Local models action failed");
};

const LOCAL_MODELS_KIT_ACTIONS: ReadonlySet<unknown> = new Set([
  "check",
  "apply",
  "rollback",
  "dismiss",
]);
const LOCAL_MODELS_KIT_CHANNELS: ReadonlySet<unknown> = new Set([
  "stable",
  "next",
]);

function parseLocalModelsKitActionCommand(value: unknown) {
  const forceRetry = isRecord(value) ? value.force_retry : undefined;
  const channel = isRecord(value) ? value.channel : undefined;
  const allowsCheckApplyOptions =
    isRecord(value) && (value.action === "check" || value.action === "apply");
  if (
    !isRecord(value) ||
    Object.keys(value).some(
      (key) =>
        ![
          "request_id",
          "action",
          "force_retry",
          "channel",
          "expires_at",
        ].includes(key),
    ) ||
    !isProtocolId(value.request_id) ||
    !LOCAL_MODELS_KIT_ACTIONS.has(value.action) ||
    !isTimestamp(value.expires_at) ||
    (forceRetry !== undefined &&
      (!allowsCheckApplyOptions || typeof forceRetry !== "boolean")) ||
    (channel !== undefined &&
      (!allowsCheckApplyOptions || !LOCAL_MODELS_KIT_CHANNELS.has(channel)))
  ) {
    throw new LocalComputerHttpError(
      400,
      "INVALID_LOCAL_MODELS_KIT_ACTION",
      "Local models kit action is invalid",
    );
  }
  return value as {
    readonly request_id: string;
    readonly action: LocalModelsKitActionCommand["action"];
    readonly force_retry?: boolean;
    readonly channel?: LocalModelsKitActionCommand["channel"];
    readonly expires_at: string;
  };
}

function localModelsKitRequestError(error: unknown): Error {
  if (error instanceof LocalComputerNotFoundError) {
    return new LocalComputerHttpError(
      404,
      "LOCAL_COMPUTER_NOT_FOUND",
      error.message,
    );
  }
  if (error instanceof LocalComputerOfflineError) {
    return new LocalComputerHttpError(
      503,
      "LOCAL_COMPUTER_OFFLINE",
      error.message,
    );
  }
  if (error instanceof LocalComputerCapabilityError) {
    return new LocalComputerHttpError(
      409,
      "LOCAL_MODELS_KIT_UNSUPPORTED",
      error.message,
    );
  }
  if (error instanceof LocalModelsKitActionTimeoutError) {
    return new LocalComputerHttpError(
      503,
      "LOCAL_MODELS_KIT_ACTION_TIMEOUT",
      error.message,
    );
  }
  return error instanceof Error
    ? error
    : new Error("Local models kit action failed");
}

const LOCAL_SPEECH_MODEL_ID_PATTERN = /^[a-z0-9][a-z0-9._-]{0,127}$/u;
const LOCAL_SPEECH_LANGUAGE_PATTERN = /^[a-zA-Z0-9_-]{1,32}$/u;
const LOCAL_SPEECH_ACTIONS: ReadonlySet<unknown> = new Set([
  "download",
  "cancel",
  "remove",
  "load",
  "unload",
  "configure",
  "refresh",
]);
const LOCAL_SPEECH_MODEL_REQUIRED_ACTIONS: ReadonlySet<unknown> = new Set([
  "download",
  "cancel",
  "remove",
  "load",
]);

const isLocalSpeechModelId = (value: unknown): value is string =>
  typeof value === "string" && LOCAL_SPEECH_MODEL_ID_PATTERN.test(value);

const isLocalSpeechLanguage = (value: unknown): value is string =>
  typeof value === "string" && LOCAL_SPEECH_LANGUAGE_PATTERN.test(value);

const isKeepLoadedSeconds = (value: unknown): value is number =>
  typeof value === "number" &&
  Number.isSafeInteger(value) &&
  value >= -1 &&
  value <= 86_400;

const parseLocalSpeechActionCommand = (value: unknown) => {
  if (
    !isRecord(value) ||
    Object.keys(value).some(
      (key) =>
        ![
          "request_id",
          "action",
          "model_id",
          "use_gpu",
          "keep_loaded_seconds",
          "language",
          "include_gpu_engine",
          "expires_at",
        ].includes(key),
    ) ||
    !isProtocolId(value.request_id) ||
    !LOCAL_SPEECH_ACTIONS.has(value.action) ||
    !isTimestamp(value.expires_at) ||
    (LOCAL_SPEECH_MODEL_REQUIRED_ACTIONS.has(value.action) &&
      !isLocalSpeechModelId(value.model_id)) ||
    (value.model_id !== undefined && !isLocalSpeechModelId(value.model_id)) ||
    (value.use_gpu !== undefined && typeof value.use_gpu !== "boolean") ||
    (value.keep_loaded_seconds !== undefined &&
      !isKeepLoadedSeconds(value.keep_loaded_seconds)) ||
    (value.language !== undefined && !isLocalSpeechLanguage(value.language)) ||
    (value.include_gpu_engine !== undefined &&
      typeof value.include_gpu_engine !== "boolean")
  ) {
    throw new LocalComputerHttpError(
      400,
      "INVALID_LOCAL_SPEECH_ACTION",
      "Local speech action is invalid",
    );
  }
  return value as {
    readonly request_id: string;
    readonly action: LocalSpeechActionCommand["action"];
    readonly model_id?: string;
    readonly use_gpu?: boolean;
    readonly keep_loaded_seconds?: number;
    readonly language?: string;
    readonly include_gpu_engine?: boolean;
    readonly expires_at: string;
  };
};

const parseLocalAsrTranscribeRequest = (value: unknown) => {
  if (
    !isRecord(value) ||
    Object.keys(value).some(
      (key) =>
        ![
          "tenant_id",
          "owner_actor_id",
          "computer_id",
          "model_id",
          "language",
          "use_gpu",
          "keep_loaded_seconds",
          "audio_wav_base64",
        ].includes(key),
    ) ||
    !isProtocolId(value.tenant_id) ||
    !isProtocolId(value.owner_actor_id) ||
    !isProtocolId(value.computer_id) ||
    typeof value.audio_wav_base64 !== "string" ||
    value.audio_wav_base64.length === 0 ||
    value.audio_wav_base64.length > LOCAL_ASR_MAX_BODY_BYTES ||
    (value.model_id !== undefined && !isLocalSpeechModelId(value.model_id)) ||
    (value.language !== undefined && !isLocalSpeechLanguage(value.language)) ||
    (value.use_gpu !== undefined && typeof value.use_gpu !== "boolean") ||
    (value.keep_loaded_seconds !== undefined &&
      !isKeepLoadedSeconds(value.keep_loaded_seconds))
  ) {
    throw new LocalComputerHttpError(
      400,
      "INVALID_LOCAL_ASR_REQUEST",
      "Local ASR transcription request is invalid",
    );
  }
  return value as {
    readonly tenant_id: string;
    readonly owner_actor_id: string;
    readonly computer_id: string;
    readonly model_id?: string;
    readonly language?: string;
    readonly use_gpu?: boolean;
    readonly keep_loaded_seconds?: number;
    readonly audio_wav_base64: string;
  };
};

const localSpeechRequestError = (error: unknown): Error => {
  if (error instanceof LocalComputerNotFoundError) {
    return new LocalComputerHttpError(
      404,
      "LOCAL_COMPUTER_NOT_FOUND",
      error.message,
    );
  }
  if (error instanceof LocalComputerOfflineError) {
    return new LocalComputerHttpError(
      503,
      "LOCAL_COMPUTER_OFFLINE",
      error.message,
    );
  }
  if (error instanceof LocalComputerCapabilityError) {
    return new LocalComputerHttpError(
      409,
      "LOCAL_SPEECH_UNSUPPORTED",
      error.message,
    );
  }
  if (error instanceof LocalSpeechActionTimeoutError) {
    return new LocalComputerHttpError(
      503,
      "LOCAL_SPEECH_ACTION_TIMEOUT",
      error.message,
    );
  }
  return error instanceof Error
    ? error
    : new Error("Local speech action failed");
};

const localAsrTranscribeRequestError = (error: unknown): Error => {
  if (error instanceof LocalComputerNotFoundError) {
    return new LocalComputerHttpError(
      404,
      "LOCAL_COMPUTER_NOT_FOUND",
      error.message,
    );
  }
  if (error instanceof LocalComputerOfflineError) {
    return new LocalComputerHttpError(
      503,
      "LOCAL_COMPUTER_OFFLINE",
      error.message,
    );
  }
  if (error instanceof LocalComputerCapabilityError) {
    return new LocalComputerHttpError(
      409,
      "LOCAL_SPEECH_UNSUPPORTED",
      error.message,
    );
  }
  if (error instanceof LocalAsrTranscribeTimeoutError) {
    return new LocalComputerHttpError(504, "LOCAL_ASR_TIMEOUT", error.message);
  }
  if (error instanceof LocalAsrTranscribeFailedError) {
    return new LocalComputerHttpError(
      error.retryable ? 503 : 502,
      error.code,
      error.message,
    );
  }
  return error instanceof Error
    ? error
    : new Error("Local ASR transcription failed");
};

const LOCAL_TTS_VOICE_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/u;
const LOCAL_TTS_MAX_INPUT_CHARS = 4096;
const LOCAL_TTS_MAX_INSTRUCTIONS_CHARS = 1000;

const isLocalTtsVoiceId = (value: unknown): value is string =>
  typeof value === "string" && LOCAL_TTS_VOICE_ID_PATTERN.test(value);

const isLocalTtsSpeed = (value: unknown): value is number =>
  typeof value === "number" &&
  Number.isFinite(value) &&
  value >= 0.5 &&
  value <= 2.0;

const isLocalTtsResponseFormat = (value: unknown): value is "wav" | "pcm" =>
  value === "wav" || value === "pcm";

const parseLocalTtsActionCommand = (value: unknown) => {
  if (
    !isRecord(value) ||
    Object.keys(value).some(
      (key) =>
        ![
          "request_id",
          "action",
          "model_id",
          "voice",
          "speed",
          "response_format",
          "use_gpu",
          "keep_loaded_seconds",
          "language",
          "include_gpu_engine",
          "expires_at",
        ].includes(key),
    ) ||
    !isProtocolId(value.request_id) ||
    !LOCAL_SPEECH_ACTIONS.has(value.action) ||
    !isTimestamp(value.expires_at) ||
    (LOCAL_SPEECH_MODEL_REQUIRED_ACTIONS.has(value.action) &&
      !isLocalSpeechModelId(value.model_id)) ||
    (value.model_id !== undefined && !isLocalSpeechModelId(value.model_id)) ||
    (value.voice !== undefined && !isLocalTtsVoiceId(value.voice)) ||
    (value.speed !== undefined && !isLocalTtsSpeed(value.speed)) ||
    (value.response_format !== undefined &&
      !isLocalTtsResponseFormat(value.response_format)) ||
    (value.use_gpu !== undefined && typeof value.use_gpu !== "boolean") ||
    (value.keep_loaded_seconds !== undefined &&
      !isKeepLoadedSeconds(value.keep_loaded_seconds)) ||
    (value.language !== undefined && !isLocalSpeechLanguage(value.language)) ||
    (value.include_gpu_engine !== undefined &&
      typeof value.include_gpu_engine !== "boolean")
  ) {
    throw new LocalComputerHttpError(
      400,
      "INVALID_LOCAL_TTS_ACTION",
      "Local TTS action is invalid",
    );
  }
  return value as {
    readonly request_id: string;
    readonly action: LocalTtsActionCommand["action"];
    readonly model_id?: string;
    readonly voice?: string;
    readonly speed?: number;
    readonly response_format?: "wav" | "pcm";
    readonly use_gpu?: boolean;
    readonly keep_loaded_seconds?: number;
    readonly language?: string;
    readonly include_gpu_engine?: boolean;
    readonly expires_at: string;
  };
};

// Never include input or instructions in the error; they carry user speech text.
const parseLocalTtsSynthesizeCommand = (value: unknown) => {
  if (
    !isRecord(value) ||
    Object.keys(value).some(
      (key) =>
        ![
          "input",
          "model_id",
          "voice",
          "speed",
          "response_format",
          "use_gpu",
          "keep_loaded_seconds",
          "instructions",
        ].includes(key),
    ) ||
    typeof value.input !== "string" ||
    value.input.trim().length === 0 ||
    Array.from(value.input).length > LOCAL_TTS_MAX_INPUT_CHARS ||
    (value.model_id !== undefined && !isLocalSpeechModelId(value.model_id)) ||
    (value.voice !== undefined && !isLocalTtsVoiceId(value.voice)) ||
    (value.speed !== undefined && !isLocalTtsSpeed(value.speed)) ||
    (value.response_format !== undefined &&
      !isLocalTtsResponseFormat(value.response_format)) ||
    (value.use_gpu !== undefined && typeof value.use_gpu !== "boolean") ||
    (value.keep_loaded_seconds !== undefined &&
      !isKeepLoadedSeconds(value.keep_loaded_seconds)) ||
    (value.instructions !== undefined &&
      (typeof value.instructions !== "string" ||
        Array.from(value.instructions).length >
          LOCAL_TTS_MAX_INSTRUCTIONS_CHARS))
  ) {
    throw new LocalComputerHttpError(
      400,
      "INVALID_LOCAL_TTS_REQUEST",
      "Local TTS synthesis request is invalid",
    );
  }
  return value as {
    readonly input: string;
    readonly model_id?: string;
    readonly voice?: string;
    readonly speed?: number;
    readonly response_format?: "wav" | "pcm";
    readonly use_gpu?: boolean;
    readonly keep_loaded_seconds?: number;
    readonly instructions?: string;
  };
};

// Never include input or instructions in the error; they carry user speech text.
const parseInternalLocalTtsSynthesizeRequest = (value: unknown) => {
  if (
    !isRecord(value) ||
    Object.keys(value).some(
      (key) =>
        ![
          "tenant_id",
          "owner_actor_id",
          "computer_id",
          "input",
          "model_id",
          "voice",
          "speed",
          "response_format",
          "use_gpu",
          "keep_loaded_seconds",
          "instructions",
          "context_id",
        ].includes(key),
    ) ||
    !isProtocolId(value.tenant_id) ||
    !isProtocolId(value.owner_actor_id) ||
    !isProtocolId(value.computer_id) ||
    (value.context_id !== undefined &&
      (typeof value.context_id !== "string" ||
        value.context_id.trim().length === 0 ||
        value.context_id.length > 128))
  ) {
    throw new LocalComputerHttpError(
      400,
      "INVALID_LOCAL_TTS_REQUEST",
      "Local TTS synthesis request is invalid",
    );
  }
  const { tenant_id, owner_actor_id, computer_id, context_id, ...command } =
    value;
  const parsedCommand = parseLocalTtsSynthesizeCommand(command);
  const trimmedContextId =
    typeof context_id === "string" ? context_id.trim() : undefined;
  return {
    tenant_id,
    owner_actor_id,
    computer_id,
    ...(trimmedContextId ? { context_id: trimmedContextId } : {}),
    ...parsedCommand,
  };
};

const localTtsRequestError = (error: unknown): Error => {
  if (error instanceof LocalComputerNotFoundError) {
    return new LocalComputerHttpError(
      404,
      "LOCAL_COMPUTER_NOT_FOUND",
      error.message,
    );
  }
  if (error instanceof LocalComputerOfflineError) {
    return new LocalComputerHttpError(
      503,
      "LOCAL_COMPUTER_OFFLINE",
      error.message,
    );
  }
  if (error instanceof LocalComputerCapabilityError) {
    return new LocalComputerHttpError(
      409,
      "LOCAL_TTS_UNSUPPORTED",
      error.message,
    );
  }
  if (error instanceof LocalTtsActionTimeoutError) {
    return new LocalComputerHttpError(
      503,
      "LOCAL_TTS_ACTION_TIMEOUT",
      error.message,
    );
  }
  return error instanceof Error ? error : new Error("Local TTS action failed");
};

const localTtsSynthesizeRequestError = (error: unknown): Error => {
  if (error instanceof LocalComputerNotFoundError) {
    return new LocalComputerHttpError(
      404,
      "LOCAL_COMPUTER_NOT_FOUND",
      error.message,
    );
  }
  if (error instanceof LocalComputerOfflineError) {
    return new LocalComputerHttpError(
      503,
      "LOCAL_COMPUTER_OFFLINE",
      error.message,
    );
  }
  if (error instanceof LocalComputerCapabilityError) {
    return new LocalComputerHttpError(
      409,
      "LOCAL_TTS_UNSUPPORTED",
      error.message,
    );
  }
  if (error instanceof LocalTtsSynthesizeTimeoutError) {
    return new LocalComputerHttpError(
      504,
      "LOCAL_TTS_SYNTHESIZE_TIMEOUT",
      error.message,
    );
  }
  if (error instanceof LocalTtsSynthesizeFailedError) {
    if (error.code === "LOCAL_TTS_STREAM_UNSUPPORTED") {
      return new LocalComputerHttpError(501, error.code, error.message);
    }
    return new LocalComputerHttpError(502, error.code, error.message);
  }
  return error instanceof Error
    ? error
    : new Error("Local TTS synthesis failed");
};

const browserConnection = async (
  options: {
    readonly localComputerManagement: LocalComputerManagement | undefined;
    readonly pathId: (context: Context, name: string) => string;
  },
  context: Context,
  action: LocalBrowserConnectionCommand["action"],
  body?: { readonly extension_token?: string; readonly profile?: string },
): Promise<Response> => {
  const management = requireLocalComputerManagement(
    options.localComputerManagement,
  );
  if (!management.connectLocalBrowser) {
    throw new LocalComputerHttpError(
      503,
      "browser_connection_unavailable",
      "Browser connection is unavailable",
    );
  }
  try {
    const status = await management.connectLocalBrowser({
      tenantId: options.pathId(context, "tenantId"),
      ownerActorId: options.pathId(context, "ownerActorId"),
      computerId: options.pathId(context, "computerId"),
      action,
      ...(body?.profile ? { profile: body.profile } : {}),
      ...(body?.extension_token !== undefined
        ? { extensionToken: body.extension_token }
        : {}),
      signal: context.req.raw.signal,
    });
    return writeJson(context, 200, status);
  } catch (error) {
    throw browserConnectionRequestError(error);
  }
};

export function registerLocalComputerBrowserPairingRoutes(
  app: Hono,
  handlers: Pick<
    LocalComputerRouteHandlers,
    "startLocalComputerBrowserPairing" | "cancelLocalComputerBrowserPairing"
  >,
): void {
  const path =
    "/v1/tenants/:tenantId/owners/:ownerActorId/local-computers/:computerId/browser-connection/pairing";
  app.post(path, handlers.startLocalComputerBrowserPairing);
  app.delete(path, handlers.cancelLocalComputerBrowserPairing);
  app.all(path, (context) => methodNotAllowed(context, "POST, DELETE"));
}

export const registerLocalComputerCompatibilityRoutes = (
  app: Hono,
  handlers: LocalComputerRouteHandlers,
): void => {
  const generatedCapabilities =
    AgentManagementRoutes as typeof AgentManagementRoutes & {
      readonly AGENT_MANAGEMENT_ROUTE_CAPABILITIES?: {
        readonly localComputers?: boolean;
      };
    };
  if (
    generatedCapabilities.AGENT_MANAGEMENT_ROUTE_CAPABILITIES?.localComputers
  ) {
    return;
  }
  const inventoryPath =
    "/v1/tenants/:tenantId/owners/:ownerActorId/local-computers";
  app.delete(`${inventoryPath}/:computerId`, handlers.removeLocalComputer);
  app.post(
    `${inventoryPath}/:computerId/skill-scans`,
    handlers.scanLocalComputerSkills,
  );
  app.all(`${inventoryPath}/:computerId`, (context) =>
    methodNotAllowed(context, "DELETE"),
  );
  app.all(`${inventoryPath}/:computerId/skill-scans`, (context) =>
    methodNotAllowed(context, "POST"),
  );
};

const requireLocalComputerManagement = (
  management: LocalComputerManagement | undefined,
): LocalComputerManagement => {
  if (!management) {
    throw new LocalComputerHttpError(
      503,
      "local_computer_unavailable",
      "Local Computer management is unavailable",
    );
  }
  return management;
};

const requireLocalSkillManagement = (
  management: LocalComputerManagement | undefined,
): LocalComputerManagement &
  Required<Pick<LocalComputerManagement, "scanLocalSkills">> => {
  const available = requireLocalComputerManagement(management);
  if (!available.scanLocalSkills) {
    throw new LocalComputerHttpError(
      503,
      "local_skill_catalog_unavailable",
      "Local Skill catalog is unavailable",
    );
  }
  return available as LocalComputerManagement &
    Required<Pick<LocalComputerManagement, "scanLocalSkills">>;
};

const parseLocalSkillScanRequest = (value: unknown) => {
  if (
    !isRecord(value) ||
    !hasExactKeys(value, [
      "expires_at",
      "request_id",
      "runtime_type",
      "scan_id",
    ]) ||
    !isProtocolId(value.request_id) ||
    !isProtocolId(value.scan_id) ||
    (value.runtime_type !== "codex" &&
      value.runtime_type !== "claude" &&
      value.runtime_type !== "pi") ||
    !isTimestamp(value.expires_at)
  ) {
    throw new LocalComputerHttpError(
      400,
      "invalid_local_skill_scan",
      "Local Skill scan request is invalid",
    );
  }
  return value as {
    readonly request_id: string;
    readonly scan_id: string;
    readonly runtime_type: "codex" | "claude" | "pi";
    readonly expires_at: string;
  };
};

const BROWSER_PROFILE_PATTERN =
  /^(?:Default|Profile [1-9][0-9]{0,3}|Guest Profile)$/u;
const BROWSER_EXTENSION_TOKEN_PATTERN = /^[A-Za-z0-9_-]{20,256}$/u;

const parseOptionalJson = (raw: string): unknown => {
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    throw new LocalComputerHttpError(
      400,
      "invalid_browser_connection",
      "Browser pairing request is invalid",
    );
  }
};

const parseBrowserPairingStartRequest = (value: unknown) => {
  if (
    !isRecord(value) ||
    Object.keys(value).some((key) => key !== "profile") ||
    (value.profile !== undefined &&
      (typeof value.profile !== "string" ||
        !BROWSER_PROFILE_PATTERN.test(value.profile)))
  ) {
    throw new LocalComputerHttpError(
      400,
      "invalid_browser_connection",
      "Browser pairing request is invalid",
    );
  }
  return value as { readonly profile?: string };
};

// Never include the request body in the error; it carries the token.
const parseBrowserConnectionConfigureRequest = (value: unknown) => {
  if (
    !isRecord(value) ||
    Object.keys(value).some(
      (key) => key !== "extension_token" && key !== "profile",
    ) ||
    typeof value.extension_token !== "string" ||
    !BROWSER_EXTENSION_TOKEN_PATTERN.test(value.extension_token) ||
    (value.profile !== undefined &&
      (typeof value.profile !== "string" ||
        !BROWSER_PROFILE_PATTERN.test(value.profile)))
  ) {
    throw new LocalComputerHttpError(
      400,
      "invalid_browser_connection",
      "Browser connection request is invalid",
    );
  }
  return value as {
    readonly extension_token: string;
    readonly profile?: string;
  };
};

const parseComputerPermissionAction = (
  value: unknown,
): Pick<
  LocalComputerPermissionCommand,
  "action" | "subject" | "permission"
> => {
  if (
    !isRecord(value) ||
    Object.keys(value).some(
      (key) => key !== "action" && key !== "subject" && key !== "permission",
    ) ||
    (value.action !== "prompt" &&
      value.action !== "open_settings" &&
      value.action !== "relaunch") ||
    (value.subject !== "linger" && value.subject !== "computer_use") ||
    (value.permission !== undefined &&
      value.permission !== "screen_recording" &&
      value.permission !== "accessibility") ||
    (value.action === "relaunch") !== (value.permission === undefined)
  ) {
    throw new LocalComputerHttpError(
      400,
      "invalid_computer_permission_action",
      "Computer permission action is invalid",
    );
  }
  return {
    action: value.action,
    subject: value.subject,
    ...(value.permission === undefined ? {} : { permission: value.permission }),
  };
};

const computerPermissionRequestError = (error: unknown): Error => {
  if (error instanceof LocalComputerNotFoundError) {
    return new LocalComputerHttpError(
      404,
      "local_computer_not_found",
      error.message,
    );
  }
  if (error instanceof LocalComputerOfflineError) {
    return new LocalComputerHttpError(
      503,
      "local_computer_offline",
      error.message,
    );
  }
  if (error instanceof LocalComputerCapabilityError) {
    return new LocalComputerHttpError(
      409,
      "computer_permission_capability_unavailable",
      error.message,
    );
  }
  if (error instanceof LocalComputerPermissionError) {
    return error.code === "COMPUTER_PERMISSION_TIMEOUT"
      ? new LocalComputerHttpError(503, error.code, error.message)
      : new LocalComputerHttpError(502, error.code, error.message);
  }
  return error instanceof Error
    ? error
    : new Error("Computer permission operation failed");
};

const browserConnectionRequestError = (error: unknown): Error => {
  if (error instanceof LocalComputerNotFoundError) {
    return new LocalComputerHttpError(
      404,
      "local_computer_not_found",
      error.message,
    );
  }
  if (error instanceof LocalComputerOfflineError) {
    return new LocalComputerHttpError(
      503,
      "local_computer_offline",
      error.message,
    );
  }
  if (error instanceof LocalComputerCapabilityError) {
    return new LocalComputerHttpError(
      409,
      "browser_connection_capability_unavailable",
      error.message,
    );
  }
  if (error instanceof LocalBrowserConnectionError) {
    return error.code === "BROWSER_CONNECTION_TIMEOUT"
      ? new LocalComputerHttpError(503, error.code, error.message)
      : new LocalComputerHttpError(502, error.code, error.message);
  }
  return error instanceof Error
    ? error
    : new Error("Browser connection operation failed");
};

const localSkillRequestError = (error: unknown): Error => {
  if (error instanceof LocalComputerNotFoundError) {
    return new LocalComputerHttpError(
      404,
      "local_computer_not_found",
      error.message,
    );
  }
  if (error instanceof LocalComputerOfflineError) {
    return new LocalComputerHttpError(
      503,
      "local_computer_offline",
      error.message,
    );
  }
  if (error instanceof LocalComputerCapabilityError) {
    return new LocalComputerHttpError(
      409,
      "local_skill_capability_unavailable",
      error.message,
    );
  }
  if (error instanceof LocalSkillOperationError) {
    const status: LocalComputerHttpStatus = error.code.includes("UPLOAD")
      ? 502
      : 409;
    return new LocalComputerHttpError(status, error.code, error.message);
  }
  return error instanceof Error
    ? error
    : new Error("Local Skill operation failed");
};

const methodNotAllowed = (context: Context, allow: string): never => {
  context.header("allow", allow);
  throw new LocalComputerHttpError(
    405,
    "method_not_allowed",
    "Method not allowed",
  );
};

const hasExactKeys = (
  value: Record<string, unknown>,
  keys: readonly string[],
): boolean =>
  Object.keys(value).length === keys.length &&
  keys.every((key) => Object.hasOwn(value, key));

const isProtocolId = (value: unknown): value is string =>
  typeof value === "string" &&
  value.length >= 1 &&
  value.length <= 64 &&
  /^[A-Za-z0-9][A-Za-z0-9_-]*$/u.test(value);

const isTimestamp = (value: unknown): value is string =>
  typeof value === "string" && Number.isFinite(Date.parse(value));

/** Percent-encodes non-printable-ASCII bytes so Fetch Headers never throws ByteString TypeError. */
function encodeAsciiHeaderValue(value: string): string {
  return value.replace(/[^\x20-\x7e]+/gu, (segment) => {
    try {
      return encodeURIComponent(segment);
    } catch {
      return Array.from(
        segment,
        (ch) =>
          `%u${ch.codePointAt(0)!.toString(16).toUpperCase().padStart(4, "0")}`,
      ).join("");
    }
  });
}

const writeJson = (
  context: Context,
  status: 200 | 201,
  value: unknown,
): Response => {
  context.header("cache-control", "no-store");
  context.status(status);
  return context.json(value);
};
