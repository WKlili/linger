/** Generated from contracts/runner-gateway/envelope.schema.json. Do not edit. */

export type RunnerGatewayEnvelope =
  | AgentToDaemonEnvelope
  | DaemonToAgentEnvelope;
export type AgentToDaemonEnvelope =
  | RunnerWelcome
  | RunnerReconciled
  | RuntimeRegistrationSnapshot
  | AgentRunnerEnsure
  | AgentRunnerRemove
  | AgentCliCredentialPut
  | DebugInspect
  | CapabilitySkillsScan
  | CapabilityBrowserConnect
  | CapabilityComputerPermission
  | CapabilityLocalModelsExecute
  | CapabilityLocalModelsKitExecute
  | CapabilityLocalSpeechActionExecute
  | CapabilityLocalAsrTranscribeExecute
  | CapabilityLocalTtsActionExecute
  | CapabilityLocalTtsSynthesizeExecute
  | CapabilityLocalTtsStreamExecute
  | CapabilityLocalModelsCustom
  | CapabilityModelSource
  | CapabilityDownloadSource
  | CapabilityRuntimeSetup
  | OperationPrepare
  | ProviderPrepare
  | SessionCompact
  | ModelInvoke
  | OperationStart
  | OperationInput
  | OperationCancel
  | ModelInvokeCancel
  | LocalTtsStreamCancel
  | OperationAck
  | ComputerToolCall;
export type ProtocolVersion = "2";
export type Id = string;
export type PositiveInteger = number;
/**
 * An optional Runner behavior the Agent Service accepts. An older service rejects its frames as a protocol violation.
 */
export type ServiceFeature =
  | "local_models"
  | "byok_endpoint"
  | "local_models_diagnostics"
  | "model_invoke_outcomes"
  | "local_models_engine"
  | "local_models_concurrency_probe"
  | "local_models_custom"
  | "local_model_unavailable"
  | "model_gateway_unavailable"
  | "byok_authentication_failed"
  | "local_models_external_holders"
  | "runtime_failure_detail"
  | "operation_background_wait"
  | "dynamic_reasoning_efforts"
  | "runtime_available_version"
  | "antigravity_history"
  | "antigravity_usage_provider"
  | "pi_usage_provider"
  | "model_invoke_usage_details"
  | "session_compact_usage"
  | "local_voice_asr"
  | "local_voice_tts"
  | "local_models_storage"
  | "local_models_admission_v2"
  | "local_model_loading_status"
  | "prestart_runtime_stages"
  | "browser_pairing"
  | "direct_pi_model_source"
  | "local_models_catalog_v2"
  | "local_models_best_for_tier"
  | "local_models_download_source"
  | "local_models_forward_compat"
  | "local_speech_forward_compat"
  | "windows_git_bash"
  | "local_models_kit_update"
  | "local_models_kit_current_engines"
  | "local_models_engine_upgrade"
  | "byok_concurrency"
  | "model_invoke_delta"
  | "antigravity_model_source"
  | "activity_progress";
export type JsonValue =
  | null
  | boolean
  | number
  | string
  | JsonValue[]
  | {
      [k: string]: JsonValue;
    };
export type AgentRunnerEnsure = AgentRunnerWireIdentity & {
  type: "agent_runner.ensure";
  runtime: RuntimeConfig;
  workspace_grant_id: Id;
  registration_id: Id;
  assignment_revision: PositiveInteger;
};
export type ReasoningEffort = string;
export type AgentRunnerRemove = AgentRunnerWireIdentity & {
  type: "agent_runner.remove";
};
export type AgentCliCredentialPut = AgentRunnerWireIdentity & {
  type: "execute";
  profile: AgentCliProfile;
  access_token: string;
  registration_id: Id;
  assignment_revision: PositiveInteger;
  kind: "cli_credential";
};
export type ExecutionContextKey = string;
export type Sha256 = string;
export type CapabilitySkillsScan = LocalSkillCommandIdentity & {
  type: "execute";
  scan_id: Id;
  runtime_type: "codex" | "claude" | "pi";
  kind: "skills_scan";
};
export type Timestamp = string;
export type CapabilityBrowserConnect = LocalSkillCommandIdentity & {
  type: "execute";
  action:
    | "status"
    | "configure"
    | "disconnect"
    | "skip"
    | "start_pairing"
    | "cancel_pairing";
  profile?: BrowserProfile;
  /**
   * Playwright Extension token, only with configure. The daemon stores it privately and never returns it.
   */
  extension_token?: string;
  kind: "browser_connect";
};
/**
 * A Chrome profile directory name inside the user's Chrome data directory.
 */
export type BrowserProfile = string;
export type CapabilityComputerPermission = LocalSkillCommandIdentity & {
  type: "execute";
  action: "status" | "prompt" | "open_settings" | "relaunch";
  /**
   * Required for every action except status.
   */
  subject?: "linger" | "computer_use";
  /**
   * Required for prompt and open_settings.
   */
  permission?: "screen_recording" | "accessibility";
  kind: "computer_permission";
};
/**
 * Ask the Computer to act on its model library. The Computer answers at once with accepted or refused and supervises the localmodels job itself; progress and the outcome arrive as runner.local_models snapshots. refresh rereads the library and needs no model_id; custom_download carries custom_download without model_id; every other action names model_id. unload_first and force are only for load; upgrade_engine, defer_until_idle, and force_terminate are sent only to Computer 0.76.0 and later; custom_download, smoke_test, and context_tokens are sent only to Computer 0.80.0 and later.
 */
export type CapabilityLocalModelsExecute = LocalSkillCommandIdentity & {
  type: "execute";
  kind: "local_models";
  action:
    | "download"
    | "cancel"
    | "load"
    | "unload"
    | "remove"
    | "refresh"
    | "upgrade_engine"
    | "smoke_test"
    | "custom_download";
  model_id?: LocalModelId;
  /**
   * @maxItems 64
   */
  unload_first?: LocalModelId[];
  /**
   * Only for load. Override the memory safety guard when the Computer allows forced loading.
   */
  force?: boolean;
  /**
   * Only for upgrade_engine. Defer the engine swap until active inference leases release on a loaded model.
   */
  defer_until_idle?: boolean;
  /**
   * Only for upgrade_engine. Start the engine swap immediately after TeamHub stops active Agent Runs.
   */
  force_terminate?: boolean;
  context_tokens?: PositiveInteger;
  custom_download?: LocalModelCustomDownloadInput;
} & {
  [k: string]: unknown;
};
/**
 * Stable localmodels library id: catalog id and variant, such as qwen3-4b:Q4_K_M.
 */
export type LocalModelId = string;
export type LocalModelCustomHub = "huggingface" | "modelscope";
/**
 * Ask the Computer to check for, apply, roll back, or dismiss a localmodels kit update. The Computer answers at once with accepted or refused; progress and outcomes arrive as runner.local_models_kit status frames.
 */
export type CapabilityLocalModelsKitExecute = LocalSkillCommandIdentity & {
  type: "execute";
  kind: "local_models_kit";
  action: LocalModelsKitUpdateActionKind;
  force_retry?: boolean;
  channel?: LocalModelsKitChannel;
};
export type LocalModelsKitUpdateActionKind =
  | "check"
  | "apply"
  | "rollback"
  | "dismiss";
export type LocalModelsKitChannel = "stable" | "next";
/**
 * Ask the Computer to act on its localmodels speech library or runtime configuration.
 */
export type CapabilityLocalSpeechActionExecute = LocalSkillCommandIdentity & {
  type: "execute";
  kind: "local_speech_action";
  action:
    | "download"
    | "cancel"
    | "remove"
    | "load"
    | "unload"
    | "configure"
    | "refresh";
  model_id?: LocalSpeechModelId;
  use_gpu?: boolean;
  keep_loaded_seconds?: number;
  language?: LocalSpeechLanguage;
  include_gpu_engine?: boolean;
};
export type LocalSpeechModelId = string;
export type LocalSpeechLanguage = string;
/**
 * Relay one 16 kHz mono PCM WAV segment to the Computer's localmodels speech sidecar for transcription.
 */
export type CapabilityLocalAsrTranscribeExecute = LocalSkillCommandIdentity & {
  type: "execute";
  kind: "local_asr_transcribe";
  model_id?: LocalSpeechModelId;
  language?: LocalSpeechLanguage;
  use_gpu?: boolean;
  keep_loaded_seconds?: number;
  audio_wav_base64: string;
};
/**
 * Ask the Computer to act on its localmodels tts library or runtime configuration.
 */
export type CapabilityLocalTtsActionExecute = LocalSkillCommandIdentity & {
  type: "execute";
  kind: "local_tts_action";
  action:
    | "download"
    | "cancel"
    | "remove"
    | "load"
    | "unload"
    | "configure"
    | "refresh";
  model_id?: LocalTtsModelId;
  voice?: LocalTtsVoiceId;
  speed?: number;
  response_format?: LocalTtsResponseFormat;
  use_gpu?: boolean;
  keep_loaded_seconds?: number;
  language?: LocalSpeechLanguage;
  include_gpu_engine?: boolean;
};
export type LocalTtsModelId = string;
export type LocalTtsVoiceId = string;
export type LocalTtsResponseFormat = "wav" | "pcm";
/**
 * Relay one text synthesis request to the Computer's localmodels tts sidecar.
 */
export type CapabilityLocalTtsSynthesizeExecute = LocalSkillCommandIdentity & {
  type: "execute";
  kind: "local_tts_synthesize";
  input: string;
  model_id?: LocalTtsModelId;
  voice?: LocalTtsVoiceId;
  speed?: number;
  response_format?: LocalTtsResponseFormat;
  use_gpu?: boolean;
  keep_loaded_seconds?: number;
  instructions?: string;
  context_id?: string;
};
/**
 * Relay one streaming PCM synthesis request to the Computer's localmodels tts sidecar.
 */
export type CapabilityLocalTtsStreamExecute = LocalSkillCommandIdentity & {
  type: "execute";
  kind: "local_tts_stream";
  input: string;
  model_id?: LocalTtsModelId;
  voice?: LocalTtsVoiceId;
  speed?: number;
  use_gpu?: boolean;
  keep_loaded_seconds?: number;
  instructions?: string;
  context_id?: string;
};
/**
 * Synchronous custom hub search or zero-download probe on the Computer. Sent only to Computer 0.80.0 and later.
 */
export type CapabilityLocalModelsCustom = LocalSkillCommandIdentity & {
  type: "execute";
  kind: "local_models_custom";
  action: "search" | "probe";
  search?: LocalModelCustomSearchInput;
  probe?: LocalModelCustomProbeInput;
};
export type CapabilityModelSource = LocalSkillCommandIdentity & {
  type: "execute";
  kind: "model_source";
  action: "status" | "test" | "models" | "apply";
  mode?: "local" | "subscription" | "byok";
  runtime?: "claude" | "codex" | "pi" | "antigravity";
  local_model_id?: LocalModelId;
  byok?: ByokConfigInput;
};
/**
 * A path appended to a BYOK base URL: empty, or whole segments each led by one slash.
 */
export type ByokUrlPath = string;
export type ByokProtocol = "openai-chat" | "openai-responses" | "anthropic";
/**
 * Read or change the Computer's model download source. Sent only to Computer 0.75.0 and later.
 */
export type CapabilityDownloadSource = LocalSkillCommandIdentity & {
  type: "execute";
  kind: "download_source";
  action: "status" | "set" | "redetect";
  preference?: "auto" | "cn" | "global";
};
export type CapabilityRuntimeSetup = LocalSkillCommandIdentity & {
  type: "execute";
  kind: "runtime_setup";
  runtime: "codex" | "claude" | "antigravity";
  action: "status" | "install" | "update" | "login" | "submit_code" | "cancel";
  method?: "browser" | "device";
  code?: string;
};
export type OperationPrepare = OperationIdentity & {
  type: "prepare";
  command_id: Id;
  host_access?: "trusted";
  runtime: RuntimeConfig;
  session_options: SessionOptions;
  session: OpaqueObject;
  permission_review?: true;
  stop_hook?: true;
  /**
   * @maxItems 64
   */
  mcp_relays: LocalMcpRelayDescriptor[];
  target: "operation";
};
export type OperationIdentity = OperationScope & {
  protocol_version: ProtocolVersion;
  tenant_id: Id;
  registration_id: Id;
  assignment_revision: PositiveInteger;
  runner_id: Id;
  execution_context_key?: ExecutionContextKey;
  runtime_instance_id?: ExecutionContextKey;
  context_view_ref?: ContextViewRef;
  agent_id: Id;
  operation_id: Id;
  connection_epoch: PositiveInteger;
  runner_revision: PositiveInteger;
  generation: PositiveInteger;
  execution_lease_id: Id;
  workspace_grant_id: Id;
  runtime_type: "codex" | "claude" | "pi" | "antigravity";
};
export type OperationStart = OperationScope & {
  type: "operation.start";
  protocol_version: ProtocolVersion;
  command_id: Id;
  tenant_id: Id;
  registration_id: Id;
  assignment_revision: PositiveInteger;
  runner_id: Id;
  execution_context_key?: ExecutionContextKey;
  runtime_instance_id?: ExecutionContextKey;
  context_view_ref?: ContextViewRef;
  agent_id: Id;
  operation_id: Id;
  connection_epoch: PositiveInteger;
  runner_revision: PositiveInteger;
  generation: PositiveInteger;
  execution_lease_id: Id;
  workspace_grant_id: Id;
  runtime_type: "codex" | "claude" | "pi" | "antigravity";
  host_access?: "trusted";
  request: RuntimeOperationRequest;
};
export type RuntimeOperationRequest = ContextRunStartRequest;
export type OperationInput = OperationIdentity & {
  type: "operation.input";
  command_id: Id;
  expected_turn_id: Id;
  input_context_view_ref: ContextViewRef;
  input: AgentInput;
};
export type OperationCancel = OperationIdentity & {
  type: "cancel";
  command_id: Id;
  reason: string;
  target: "operation";
};
export type OperationAck = OperationIdentity & {
  type: "operation.ack";
  command_id: Id;
  through_seq: PositiveInteger;
};
export type DaemonToAgentEnvelope =
  | RunnerHello
  | RunnerHeartbeat
  | RunnerRuntimeDiagnostics
  | RunnerLocalModels
  | RunnerLocalModelsKit
  | RunnerLocalSpeech
  | RunnerLocalTts
  | RuntimeRegistrationObserved
  | AgentRunnerReady
  | AgentRunnerRemoved
  | AgentRunnerFailed
  | AgentCliCredentialStored
  | AgentCliCredentialFailed
  | DebugInspected
  | CapabilitySkillsScanned
  | CapabilitySkillsFailed
  | CapabilityBrowserConnected
  | CapabilityBrowserFailed
  | CapabilityComputerPermissionSucceeded
  | CapabilityComputerPermissionFailed
  | CapabilityLocalModelsAccepted
  | CapabilityLocalModelsRefused
  | CapabilityLocalModelsKitAccepted
  | CapabilityLocalModelsKitRefused
  | CapabilityLocalSpeechActionAccepted
  | CapabilityLocalSpeechActionRefused
  | CapabilityLocalAsrTranscribeSucceeded
  | CapabilityLocalAsrTranscribeFailed
  | CapabilityLocalTtsActionAccepted
  | CapabilityLocalTtsActionRefused
  | CapabilityLocalTtsSynthesizeSucceeded
  | CapabilityLocalTtsSynthesizeFailed
  | CapabilityLocalTtsStreamChunk
  | CapabilityLocalTtsStreamSucceeded
  | CapabilityLocalTtsStreamFailed
  | CapabilityLocalModelsCustomSucceeded
  | CapabilityLocalModelsCustomFailed
  | CapabilityModelSourceSucceeded
  | CapabilityModelSourceFailed
  | CapabilityDownloadSourceSucceeded
  | CapabilityDownloadSourceFailed
  | CapabilityRuntimeSetupSucceeded
  | CapabilityRuntimeSetupFailed
  | OperationPrepared
  | ProviderPrepared
  | SessionCompacted
  | ModelInvokeDelta
  | ModelInvoked
  | OperationAccepted
  | OperationEvent
  | OperationInputAck
  | OperationInputRejected
  | OperationInputClosed
  | OperationCompleted
  | OperationFailed
  | OperationCancelled
  | ComputerToolResult;
/**
 * @minItems 1
 * @maxItems 4
 */
export type RuntimeDiagnostics =
  | [RuntimeDiagnostic]
  | [RuntimeDiagnostic, RuntimeDiagnostic]
  | [RuntimeDiagnostic, RuntimeDiagnostic, RuntimeDiagnostic]
  | [
      RuntimeDiagnostic,
      RuntimeDiagnostic,
      RuntimeDiagnostic,
      RuntimeDiagnostic,
    ];
/**
 * @maxItems 100
 */
export type ManagedServices = ManagedService[];
/**
 * A host feature the Computer has. Every other v2 behavior is part of protocol 2 itself.
 */
export type RunnerCapability = "browser_connection" | "computer_permissions";
export type AgentRunnerSnapshot =
  | {
      runner_id: Id;
      tenant_id: Id;
      registration_id: Id;
      assignment_revision: PositiveInteger;
      agent_id: Id;
      runner_revision: PositiveInteger;
      state: "ready";
      runtime: RuntimeConfig;
      workspace_grant_id: Id;
      runner_pid: PositiveInteger;
    }
  | {
      runner_id: Id;
      tenant_id: Id;
      registration_id?: Id;
      assignment_revision?: PositiveInteger;
      agent_id: Id;
      runner_revision: PositiveInteger;
      state: "removed";
    }
  | {
      runner_id: Id;
      tenant_id: Id;
      registration_id?: Id;
      assignment_revision?: PositiveInteger;
      agent_id: Id;
      runner_revision: PositiveInteger;
      state: "failed";
      runtime?: RuntimeConfig;
      workspace_grant_id?: Id;
      error: AgentRunnerError;
    };
export type ActiveOperation = OperationScope & {
  protocol_version?: ProtocolVersion;
  host_access?: "trusted";
  tenant_id: Id;
  registration_id: Id;
  assignment_revision: PositiveInteger;
  runner_id: Id;
  execution_context_key?: ExecutionContextKey;
  runtime_instance_id?: ExecutionContextKey;
  context_view_ref?: ContextViewRef;
  agent_id: Id;
  operation_id: Id;
  connection_epoch: PositiveInteger;
  runner_revision: PositiveInteger;
  generation: PositiveInteger;
  execution_lease_id: Id;
  workspace_grant_id: Id;
  runtime_type: "codex" | "claude" | "pi" | "antigravity";
  kind: "run.start";
  last_emitted_seq: NonNegativeInteger;
  last_acked_seq: NonNegativeInteger;
};
export type NonNegativeInteger = number;
/**
 * Why a Computer reports no model library: TOOL_NOT_INSTALLED when the Computer config names no localmodels tool, TOOL_FAILED when the tool did not answer library status.
 */
export type LocalModelsUnavailableCode = "TOOL_NOT_INSTALLED" | "TOOL_FAILED";
export type LocalModelFormat = "gguf" | "mlx";
/**
 * A place a model can live: gpu:<index>, system (RAM beside GPUs) or unified (RAM of a GPU-less or Apple silicon host).
 */
export type LocalModelPoolId = string;
/**
 * Closed localmodels library error set. Extend it only together with the localmodels library contract; UNKNOWN_ERROR preserves forward compatibility with newer localmodels releases.
 */
export type LocalModelErrorCode =
  | "MODEL_UNKNOWN"
  | "INVALID_STATE"
  | "JOB_RUNNING"
  | "MEMORY_INSUFFICIENT"
  | "DISK_INSUFFICIENT"
  | "PLATFORM_UNSUPPORTED"
  | "GPU_UNSUPPORTED"
  | "DRIVER_UPDATE_REQUIRED"
  | "RUNTIME_DEPENDENCY_MISSING"
  | "LOAD_NO_ROOM"
  | "DOWNLOAD_FAILED"
  | "CHECKSUM_MISMATCH"
  | "NETWORK_UNAVAILABLE"
  | "ENGINE_START_FAILED"
  | "HEALTH_CHECK_FAILED"
  | "OUT_OF_MEMORY"
  | "MODEL_FILES_MISSING"
  | "GATEWAY_REGISTRATION_FAILED"
  | "CANCELLED"
  | "HUB_AUTH_REQUIRED"
  | "HUB_FORBIDDEN"
  | "HUB_REPO_NOT_FOUND"
  | "HUB_FORMAT_UNSUPPORTED"
  | "HUB_UNREACHABLE"
  | "UNSUPPORTED_ARCHITECTURE"
  | "CORRUPT_WEIGHTS"
  | "UNKNOWN_ERROR";
/**
 * Model family for brand presentation; never inferred from name.
 */
export type LocalModelFamily =
  | "qwen"
  | "gemma"
  | "llama"
  | "openai"
  | "deepseek"
  | "mistral"
  | "phi"
  | "glm"
  | "kimi"
  | "claude"
  | "grok"
  | "other";
/**
 * Weight activation topology: dense activates all parameters per token; moe activates a subset.
 */
export type LocalModelArchitecture = "dense" | "moe";
/**
 * Model capability verified by localmodels on this platform.
 */
export type LocalModelCapability =
  | "vision"
  | "tool_use"
  | "reasoning"
  | "coding"
  | "multilingual";
/**
 * Symmetric KV-cache quantization of a model posture; omitted when asymmetric or unknown.
 */
export type LocalModelKvQuant = "f16" | "q8_0" | "q4_0";
/**
 * One structured reason explaining a row's fit and strengths on this host.
 */
export type LocalModelRecommendationReason =
  | "polystrata_engine"
  | "high_fidelity_compact_quant"
  | "near_lossless_quant"
  | "hybrid_gpu_ram_offload"
  | "fits_low_vram"
  | "smaller_footprint"
  | "long_context"
  | "best_quality_for_hardware"
  | "prefix_cache";
/**
 * Live in-place inference engine upgrade overlay managed by the Daemon while model.state preserves the model's underlying serving state.
 */
export type LocalModelEngineUpgradeState =
  | "staging"
  | "waiting_for_idle"
  | "restarting"
  | "rolled_back"
  | "failed";
export type LocalModelsKitUpdateState =
  | "idle"
  | "checking"
  | "up_to_date"
  | "available"
  | "incompatible"
  | "downloading"
  | "verifying"
  | "waiting_for_jobs"
  | "activating"
  | "rolled_back"
  | "failed"
  | "disabled";
export type LocalModelsKitOrigin = "active" | "bundled" | "dev";
export type LocalSpeechRuntimeState =
  | "stopped"
  | "standby"
  | "loading"
  | "loaded"
  | "error";
/**
 * Speech inference engine identifier (such as sherpa-onnx, whisper.cpp, or a newer localmodels speech engine). Engines outside sherpa-onnx and whisper.cpp travel only when runner.welcome service_features names local_speech_forward_compat.
 */
export type LocalSpeechEngine = string;
export type LocalSpeechRequestedDevice = "gpu" | "cpu";
export type LocalSpeechEffectiveDevice =
  | "cuda"
  | "metal"
  | "vulkan"
  | "directml"
  | "cpu";
export type LocalSpeechFallbackReason =
  | "insufficient_vram"
  | "insufficient_unified_memory"
  | "memory_pressure_warn"
  | "memory_pressure_critical"
  | "driver_update_required"
  | "vulkan_unavailable"
  | "gpu_engine_unavailable"
  | "gpu_unsupported_platform"
  | "cpu_optimal_for_int8"
  | "gpu_init_failed"
  | "runtime_oom_fallback"
  | "yielded_to_llm"
  | "no_supported_gpu";
/**
 * Known speech quality tier, or empty string when a newer kit reports an unrecognized tier (empty string travels only when runner.welcome service_features names local_speech_forward_compat).
 */
export type LocalSpeechQualityRating = "fast-cjk" | "high-multilingual" | "";
export type LocalSpeechModelState =
  | "absent"
  | "downloading"
  | "idle"
  | "loading"
  | "loaded"
  | "failed";
export type LocalTtsFallbackReason =
  | "insufficient_vram"
  | "insufficient_unified_memory"
  | "memory_pressure_warn"
  | "memory_pressure_critical"
  | "driver_update_required"
  | "vulkan_unavailable"
  | "gpu_engine_unavailable"
  | "gpu_unsupported_platform"
  | "cpu_optimal_for_int8"
  | "gpu_init_failed"
  | "runtime_oom_fallback"
  | "yielded_to_llm"
  | "yielded_to_stt"
  | "no_supported_gpu";
export type AgentRunnerReady = AgentRunnerWireIdentity & {
  type: "agent_runner.state";
  runner_pid: PositiveInteger;
  cli_credential?: AgentCliCredentialReport;
  registration_id: Id;
  assignment_revision: PositiveInteger;
  state: "ready";
};
export type AgentRunnerRemoved = AgentRunnerWireIdentity & {
  type: "agent_runner.state";
  state: "removed";
};
export type AgentRunnerFailed = AgentRunnerWireIdentity & {
  type: "agent_runner.state";
  error: AgentRunnerError;
  state: "failed";
};
export type AgentCliCredentialStored = AgentRunnerWireIdentity & {
  type: "executed";
  /**
   * SHA-256 of the stored token itself.
   */
  sha256: string;
  registration_id: Id;
  assignment_revision: PositiveInteger;
  kind: "cli_credential";
  outcome: "succeeded";
};
export type AgentCliCredentialFailed = AgentRunnerWireIdentity & {
  type: "executed";
  error: AgentRunnerError;
  registration_id: Id;
  assignment_revision: PositiveInteger;
  kind: "cli_credential";
  outcome: "failed";
};
export type DebugInspectionStatus = "available" | "unsupported" | "unavailable";
export type CapabilitySkillsScanned = LocalSkillCommandIdentity & {
  type: "executed";
  scan_id: Id;
  runtime_type: "codex" | "claude" | "pi";
  /**
   * @maxItems 256
   */
  items: LocalSkillCandidate[];
  kind: "skills_scan";
  outcome: "succeeded";
};
export type CapabilitySkillsFailed = LocalSkillCommandIdentity & {
  type: "executed";
  stage: "scan";
  scan_id?: Id;
  error: AgentRunnerError;
  kind: "skills_scan";
  outcome: "failed";
};
export type CapabilityBrowserConnected = LocalSkillCommandIdentity & {
  type: "executed";
  action:
    | "status"
    | "configure"
    | "disconnect"
    | "skip"
    | "start_pairing"
    | "cancel_pairing";
  status: BrowserConnectionStatus;
  kind: "browser_connect";
  outcome: "succeeded";
};
export type CapabilityBrowserFailed = LocalSkillCommandIdentity & {
  type: "executed";
  action:
    | "status"
    | "configure"
    | "disconnect"
    | "skip"
    | "start_pairing"
    | "cancel_pairing";
  error: AgentRunnerError;
  kind: "browser_connect";
  outcome: "failed";
};
export type CapabilityComputerPermissionSucceeded =
  LocalSkillCommandIdentity & {
    type: "executed";
    action: "status" | "prompt" | "open_settings" | "relaunch";
    status: ComputerPermissionStatus;
    kind: "computer_permission";
    outcome: "succeeded";
  };
export type CapabilityComputerPermissionFailed = LocalSkillCommandIdentity & {
  type: "executed";
  action: "status" | "prompt" | "open_settings" | "relaunch";
  error: AgentRunnerError;
  kind: "computer_permission";
  outcome: "failed";
};
/**
 * The Computer started the action, or for refresh queued a fresh snapshot.
 */
export type CapabilityLocalModelsAccepted = LocalSkillCommandIdentity & {
  type: "executed";
  kind: "local_models";
  action:
    | "download"
    | "cancel"
    | "load"
    | "unload"
    | "remove"
    | "refresh"
    | "upgrade_engine"
    | "smoke_test"
    | "custom_download";
  model_id?: LocalModelId;
  outcome: "accepted";
};
/**
 * The Computer did not start the action; nothing changed on it.
 */
export type CapabilityLocalModelsRefused = LocalSkillCommandIdentity & {
  type: "executed";
  kind: "local_models";
  action:
    | "download"
    | "cancel"
    | "load"
    | "unload"
    | "remove"
    | "refresh"
    | "upgrade_engine"
    | "smoke_test"
    | "custom_download";
  model_id?: LocalModelId;
  refusal: LocalModelActionRefusal;
  outcome: "refused";
};
/**
 * Why the Computer refused an action before it started: a localmodels library error or a reason the library is unavailable.
 */
export type LocalModelActionRefusalCode =
  | "MODEL_UNKNOWN"
  | "INVALID_STATE"
  | "JOB_RUNNING"
  | "MEMORY_INSUFFICIENT"
  | "DISK_INSUFFICIENT"
  | "PLATFORM_UNSUPPORTED"
  | "GPU_UNSUPPORTED"
  | "DRIVER_UPDATE_REQUIRED"
  | "RUNTIME_DEPENDENCY_MISSING"
  | "LOAD_NO_ROOM"
  | "DOWNLOAD_FAILED"
  | "CHECKSUM_MISMATCH"
  | "NETWORK_UNAVAILABLE"
  | "ENGINE_START_FAILED"
  | "HEALTH_CHECK_FAILED"
  | "OUT_OF_MEMORY"
  | "MODEL_FILES_MISSING"
  | "GATEWAY_REGISTRATION_FAILED"
  | "CANCELLED"
  | "HUB_AUTH_REQUIRED"
  | "HUB_FORBIDDEN"
  | "HUB_REPO_NOT_FOUND"
  | "HUB_FORMAT_UNSUPPORTED"
  | "HUB_UNREACHABLE"
  | "UNSUPPORTED_ARCHITECTURE"
  | "CORRUPT_WEIGHTS"
  | "UNKNOWN_ERROR"
  | "TOOL_NOT_INSTALLED"
  | "TOOL_FAILED"
  | "ENGINE_UPGRADE_UNSUPPORTED"
  | "MODEL_BUSY";
/**
 * The Computer accepted the localmodels kit update action.
 */
export type CapabilityLocalModelsKitAccepted = LocalSkillCommandIdentity & {
  type: "executed";
  kind: "local_models_kit";
  action: LocalModelsKitUpdateActionKind;
  outcome: "accepted";
  status?: LocalModelsKitUpdateStatus;
};
/**
 * The Computer refused the localmodels kit update action; nothing changed on it.
 */
export type CapabilityLocalModelsKitRefused = LocalSkillCommandIdentity & {
  type: "executed";
  kind: "local_models_kit";
  action: LocalModelsKitUpdateActionKind;
  outcome: "refused";
  refusal: LocalModelsKitActionRefusal;
};
export type LocalModelsKitActionRefusalCode =
  | "KIT_UPDATE_DISABLED"
  | "KIT_UPDATE_IN_PROGRESS"
  | "KIT_NO_ROLLBACK_TARGET"
  | "INVALID_ACTION"
  | "UNKNOWN_ERROR";
/**
 * The Computer started the local speech action or queued a refresh.
 */
export type CapabilityLocalSpeechActionAccepted = LocalSkillCommandIdentity & {
  type: "executed";
  kind: "local_speech_action";
  action:
    | "download"
    | "cancel"
    | "remove"
    | "load"
    | "unload"
    | "configure"
    | "refresh";
  model_id?: LocalSpeechModelId;
  outcome: "accepted";
};
/**
 * The Computer refused the local speech action.
 */
export type CapabilityLocalSpeechActionRefused = LocalSkillCommandIdentity & {
  type: "executed";
  kind: "local_speech_action";
  action:
    | "download"
    | "cancel"
    | "remove"
    | "load"
    | "unload"
    | "configure"
    | "refresh";
  model_id?: LocalSpeechModelId;
  refusal: LocalSpeechActionRefusal;
  outcome: "refused";
};
export type LocalSpeechActionRefusalCode =
  | "MODEL_UNKNOWN"
  | "INVALID_STATE"
  | "JOB_RUNNING"
  | "DISK_INSUFFICIENT"
  | "MEMORY_INSUFFICIENT"
  | "PLATFORM_UNSUPPORTED"
  | "DOWNLOAD_FAILED"
  | "CHECKSUM_MISMATCH"
  | "NETWORK_UNAVAILABLE"
  | "ENGINE_START_FAILED"
  | "MODEL_FILES_MISSING"
  | "CANCELLED"
  | "SPEECH_UNSUPPORTED"
  | "TOOL_NOT_INSTALLED"
  | "TOOL_FAILED"
  | "UNKNOWN_ERROR";
/**
 * Transcription result returned from the Computer's local speech sidecar.
 */
export type CapabilityLocalAsrTranscribeSucceeded =
  LocalSkillCommandIdentity & {
    type: "executed";
    kind: "local_asr_transcribe";
    outcome: "succeeded";
    text: string;
    language?: string;
    duration?: number;
    model: string;
    requested_device: LocalSpeechRequestedDevice;
    effective_device?: LocalSpeechEffectiveDevice;
    fallback_reason?: LocalSpeechFallbackReason;
    /**
     * @maxItems 1000
     */
    segments?: LocalAsrTranscribeSegment[];
  };
/**
 * Local ASR transcription failed on the Computer.
 */
export type CapabilityLocalAsrTranscribeFailed = LocalSkillCommandIdentity & {
  type: "executed";
  kind: "local_asr_transcribe";
  outcome: "failed";
  error_code: string;
  error_message?: string;
  retryable?: boolean;
};
/**
 * The Computer started the local TTS action or queued a refresh.
 */
export type CapabilityLocalTtsActionAccepted = LocalSkillCommandIdentity & {
  type: "executed";
  kind: "local_tts_action";
  action:
    | "download"
    | "cancel"
    | "remove"
    | "load"
    | "unload"
    | "configure"
    | "refresh";
  model_id?: LocalTtsModelId;
  outcome: "accepted";
};
/**
 * The Computer refused the local TTS action.
 */
export type CapabilityLocalTtsActionRefused = LocalSkillCommandIdentity & {
  type: "executed";
  kind: "local_tts_action";
  action:
    | "download"
    | "cancel"
    | "remove"
    | "load"
    | "unload"
    | "configure"
    | "refresh";
  model_id?: LocalTtsModelId;
  refusal: LocalTtsActionRefusal;
  outcome: "refused";
};
export type LocalTtsActionRefusalCode =
  | "MODEL_UNKNOWN"
  | "VOICE_UNKNOWN"
  | "INVALID_STATE"
  | "JOB_RUNNING"
  | "DISK_INSUFFICIENT"
  | "MEMORY_INSUFFICIENT"
  | "PLATFORM_UNSUPPORTED"
  | "DOWNLOAD_FAILED"
  | "CHECKSUM_MISMATCH"
  | "NETWORK_UNAVAILABLE"
  | "ENGINE_START_FAILED"
  | "MODEL_FILES_MISSING"
  | "CANCELLED"
  | "TTS_UNSUPPORTED"
  | "TOOL_NOT_INSTALLED"
  | "TOOL_FAILED"
  | "UNKNOWN_ERROR";
/**
 * Synthesized speech audio returned from the Computer's local TTS sidecar.
 */
export type CapabilityLocalTtsSynthesizeSucceeded =
  LocalSkillCommandIdentity & {
    type: "executed";
    kind: "local_tts_synthesize";
    outcome: "succeeded";
    audio_wav_base64: string;
    content_type: string;
    sample_rate: number;
    duration_seconds: number;
    model: string;
    voice: string;
    requested_device: LocalSpeechRequestedDevice;
    effective_device?: LocalSpeechEffectiveDevice;
    fallback_reason?: LocalTtsFallbackReason;
  };
/**
 * Local TTS synthesis failed on the Computer.
 */
export type CapabilityLocalTtsSynthesizeFailed = LocalSkillCommandIdentity & {
  type: "executed";
  kind: "local_tts_synthesize";
  outcome: "failed";
  error_code: string;
  error_message?: string;
  retryable?: boolean;
};
/**
 * One streamed mono 16-bit little-endian PCM audio chunk emitted during local_tts_stream execution.
 */
export type CapabilityLocalTtsStreamChunk = LocalSkillCommandIdentity & {
  type: "local_tts.stream_chunk";
  seq: number;
  sample_rate: number;
  pcm_base64: string;
  model?: string;
  voice?: string;
  requested_device?: LocalSpeechRequestedDevice;
  effective_device?: LocalSpeechEffectiveDevice;
  fallback_reason?: LocalTtsFallbackReason;
};
/**
 * Terminal success frame after all PCM chunks of a local_tts_stream command have been emitted.
 */
export type CapabilityLocalTtsStreamSucceeded = LocalSkillCommandIdentity & {
  type: "executed";
  kind: "local_tts_stream";
  outcome: "succeeded";
  sample_rate: number;
  total_bytes: number;
  chunk_count: number;
  duration_seconds: number;
  model: string;
  voice: string;
  requested_device: LocalSpeechRequestedDevice;
  effective_device?: LocalSpeechEffectiveDevice;
  fallback_reason?: LocalTtsFallbackReason;
};
/**
 * Terminal failure frame for a local_tts_stream command on the Computer.
 */
export type CapabilityLocalTtsStreamFailed = LocalSkillCommandIdentity & {
  type: "executed";
  kind: "local_tts_stream";
  outcome: "failed";
  error_code: string;
  error_message?: string;
  retryable?: boolean;
};
export type CapabilityLocalModelsCustomSucceeded = LocalSkillCommandIdentity & {
  type: "executed";
  kind: "local_models_custom";
  action: "search" | "probe";
  outcome: "succeeded";
  search_result?: LocalModelCustomSearchResult;
  probe_result?: LocalModelCustomProbeResult;
};
export type LocalModelCustomRepoFormat =
  | "gguf"
  | "mlx"
  | "safetensors"
  | "unknown";
export type CapabilityLocalModelsCustomFailed = LocalSkillCommandIdentity & {
  type: "executed";
  kind: "local_models_custom";
  action: "search" | "probe";
  error: AgentRunnerError;
  outcome: "failed";
};
export type CapabilityModelSourceSucceeded = LocalSkillCommandIdentity & {
  type: "executed";
  kind: "model_source";
  action: "status" | "test" | "models" | "apply";
  outcome: "succeeded";
  status?: ModelSourceStatus;
  test_result?: ByokTestResult;
  model_list?: ByokModelList;
};
export type CapabilityModelSourceFailed = LocalSkillCommandIdentity & {
  type: "executed";
  kind: "model_source";
  action: "status" | "test" | "models" | "apply";
  error: AgentRunnerError;
  outcome: "failed";
};
export type CapabilityDownloadSourceSucceeded = LocalSkillCommandIdentity & {
  type: "executed";
  kind: "download_source";
  action: "status" | "set" | "redetect";
  outcome: "succeeded";
  download_source: DownloadSourceState;
};
export type CapabilityDownloadSourceFailed = LocalSkillCommandIdentity & {
  type: "executed";
  kind: "download_source";
  action: "status" | "set" | "redetect";
  error: AgentRunnerError;
  outcome: "failed";
};
export type CapabilityRuntimeSetupSucceeded = LocalSkillCommandIdentity & {
  type: "executed";
  kind: "runtime_setup";
  runtime: "codex" | "claude" | "antigravity";
  action: "status" | "install" | "update" | "login" | "submit_code" | "cancel";
  status: RuntimeSetupStatus;
  outcome: "succeeded";
};
export type CapabilityRuntimeSetupFailed = LocalSkillCommandIdentity & {
  type: "executed";
  kind: "runtime_setup";
  runtime: "codex" | "claude" | "antigravity";
  action: "status" | "install" | "update" | "login" | "submit_code" | "cancel";
  error: AgentRunnerError;
  outcome: "failed";
};
export type OperationPrepared = OperationIdentity & {
  type: "prepared";
  command_id: Id;
  prepare_command_id: Id;
  prepared: boolean;
  prepare_native_resume?: NativeResumeMeasurement;
  outcome: "ready" | "fallback";
  duration_ms: NonNegativeInteger;
  error?: AgentRunnerError;
  reason?: string;
  target: "operation";
};
export type OperationAccepted = OperationIdentity & {
  type: "operation.accepted";
  seq: PositiveInteger;
  command_id: Id;
  runner_pid: PositiveInteger;
  runtime_pid?: PositiveInteger;
  session?: OpaqueObject;
};
export type OperationEvent = OperationIdentity & {
  type: "operation.event";
  seq: PositiveInteger;
  event: RunEvent;
};
export type RunEvent =
  | {
      type: "human_interaction.requested";
      request: OpaqueObject;
    }
  | {
      type: "run.started";
      turn_id: Id;
      session?: OpaqueObject;
      process_reused?: boolean;
      dispatched_at_unix_ms?: NonNegativeInteger;
    }
  | {
      type: "status.changed";
      status: "queued";
      stage: "loading_local_model" | "retrying_model" | "compacting_context";
    }
  | {
      type: "status.changed";
      status: "working";
    }
  | {
      type: "status.changed";
      status: "thinking";
      title?: string;
    }
  | {
      type: "plan.updated";
      explanation?: string;
      /**
       * @maxItems 1024
       */
      steps: RunPlanStep[];
    }
  | {
      type: "activity.started";
      activity_id: Id;
      kind:
        | "command"
        | "tool"
        | "file_change"
        | "search"
        | "read"
        | "browse"
        | "message"
        | "message_read"
        | "image"
        | "delegation"
        | "response"
        | "interaction"
        | "recovery"
        | "review";
      title: string;
      /**
       * @maxItems 6
       */
      content?:
        | []
        | [RunActivityContentBlock]
        | [RunActivityContentBlock, RunActivityContentBlock]
        | [
            RunActivityContentBlock,
            RunActivityContentBlock,
            RunActivityContentBlock,
          ]
        | [
            RunActivityContentBlock,
            RunActivityContentBlock,
            RunActivityContentBlock,
            RunActivityContentBlock,
          ]
        | [
            RunActivityContentBlock,
            RunActivityContentBlock,
            RunActivityContentBlock,
            RunActivityContentBlock,
            RunActivityContentBlock,
          ]
        | [
            RunActivityContentBlock,
            RunActivityContentBlock,
            RunActivityContentBlock,
            RunActivityContentBlock,
            RunActivityContentBlock,
            RunActivityContentBlock,
          ];
      progress?: RunActivityProgress;
    }
  | {
      type: "activity.updated";
      activity_id: Id;
      detail: string;
      progress?: RunActivityProgress;
    }
  | {
      type: "activity.finished";
      activity_id: Id;
      outcome: "succeeded" | "failed" | "canceled" | "declined";
      /**
       * @maxItems 6
       */
      content?:
        | []
        | [RunActivityContentBlock]
        | [RunActivityContentBlock, RunActivityContentBlock]
        | [
            RunActivityContentBlock,
            RunActivityContentBlock,
            RunActivityContentBlock,
          ]
        | [
            RunActivityContentBlock,
            RunActivityContentBlock,
            RunActivityContentBlock,
            RunActivityContentBlock,
          ]
        | [
            RunActivityContentBlock,
            RunActivityContentBlock,
            RunActivityContentBlock,
            RunActivityContentBlock,
            RunActivityContentBlock,
          ]
        | [
            RunActivityContentBlock,
            RunActivityContentBlock,
            RunActivityContentBlock,
            RunActivityContentBlock,
            RunActivityContentBlock,
            RunActivityContentBlock,
          ];
    }
  | {
      type: "message.delta";
      message_id: Id;
      delta: string;
      observed_at_unix_ms?: NonNegativeInteger;
    }
  | {
      type: "tool.called";
      call_id: Id;
      tool_name: string;
      input: JsonValue;
      observed_at_unix_ms?: NonNegativeInteger;
    }
  | {
      type: "tool.returned";
      call_id: Id;
      tool_name: string;
      output: string | JsonValue;
      is_error: boolean;
      observed_at_unix_ms?: NonNegativeInteger;
    }
  | {
      type: "model.responded";
      responded_at_unix_ms: NonNegativeInteger;
      started_at_unix_ms: NonNegativeInteger;
      first_item_at_unix_ms?: NonNegativeInteger;
      granularity: "item" | "block" | "delta";
      model?: string;
      message_id?: Id;
      usage: RunTokenCounts1;
      /**
       * Present for a sub-agent's request; absent for the Run's own agent.
       */
      agent?: {
        id: Id;
        parent_call_id?: Id;
      };
    }
  | {
      type: "file.created" | "file.updated" | "file.deleted";
      path: string;
    }
  | {
      type: "run.background_waiting";
      observed_at_unix_ms: NonNegativeInteger;
      tools: {
        call_id: Id;
        tool_name: string;
        started_at_unix_ms: NonNegativeInteger;
      }[];
    }
  | {
      type: "run.background_resumed";
      observed_at_unix_ms: NonNegativeInteger;
      trigger: "background_continuation" | "user_input";
    }
  | {
      type: "run.completed";
    }
  | {
      type: "run.failed";
      message: string;
    };
export type OperationInputAck = OperationIdentity & {
  type: "operation.input_result";
  seq: PositiveInteger;
  command_id: Id;
  turn_id: Id;
  outcome: "accepted";
};
export type OperationInputRejected = OperationIdentity & {
  type: "operation.input_result";
  seq: PositiveInteger;
  command_id: Id;
  expected_turn_id: Id;
  actual_turn_id?: Id;
  effect: "definitely_not_applied" | "uncertain";
  reason:
    | "target_mismatch"
    | "no_active_turn"
    | "rejected"
    | "ack_mismatch"
    | "transport";
  message: string;
  outcome: "rejected";
};
/**
 * Durable command receipt for an input targeting a terminal Operation. Does not belong to or advance the immutable Operation event sequence.
 */
export type OperationInputClosed = OperationIdentity & {
  type: "operation.input_result";
  command_id: Id;
  expected_turn_id: Id;
  effect: "definitely_not_applied" | "uncertain";
  outcome: "closed";
};
export type OperationCompleted = OperationIdentity & {
  type: "operation.completed";
  seq: PositiveInteger;
  result: OperationResult;
};
export type OperationResult = RunResult;
/**
 * @minItems 1
 * @maxItems 32
 */
export type RunUsage = [
  {
    input: NonNegativeInteger;
    cache_read: NonNegativeInteger;
    cache_write: NonNegativeInteger;
    output: NonNegativeInteger;
    reasoning?: NonNegativeInteger;
    model: string;
    provider: "openai" | "anthropic" | "antigravity" | "pi" | "unknown";
    last?: RunTokenCounts1;
    compaction_count?: NonNegativeInteger;
  },
  ...{
    input: NonNegativeInteger;
    cache_read: NonNegativeInteger;
    cache_write: NonNegativeInteger;
    output: NonNegativeInteger;
    reasoning?: NonNegativeInteger;
    model: string;
    provider: "openai" | "anthropic" | "antigravity" | "pi" | "unknown";
    last?: RunTokenCounts1;
    compaction_count?: NonNegativeInteger;
  }[],
];
export type OperationFailed = OperationIdentity & {
  native_resume?: NativeResumeMeasurement;
  prepare_native_resume?: NativeResumeMeasurement;
  usage?: RunUsage;
  type: "operation.failed";
  seq: PositiveInteger;
  stage?:
    | "operation_admission"
    | "workspace_preparation"
    | "runtime_execution"
    | "runtime_cleanup";
  error: {
    code: Id;
    message: string;
    retryable: boolean;
    failure?: RuntimeExecutionFailure;
    diagnostics?: RuntimeFailureDiagnostics;
  };
};
export type OperationCancelled = OperationIdentity & {
  native_resume?: NativeResumeMeasurement;
  prepare_native_resume?: NativeResumeMeasurement;
  usage?: RunUsage;
  type: "operation.cancelled";
  seq: PositiveInteger;
  reason: string;
};

export interface RunnerWelcome {
  type: "runner.welcome";
  protocol_version: ProtocolVersion;
  runner_id: Id;
  connection_id: Id;
  connection_epoch: PositiveInteger;
  heartbeat_interval_ms: number;
  reconcile_operation_ids: Id[];
  target_release?: ComputerTargetRelease;
  /**
   * Base URL the Computer fetches Context View manifests (views/<view_digest>) and files (files/<sha256>) from while this connection is current.
   */
  context_content_url?: string;
  /**
   * Runner behaviors this Agent Service accepts beyond the protocol 2 base. A Computer sends runner.local_models and runs execute with kind local_models only when the list names local_models. The service sends the field only to a Computer release that decodes it.
   */
  service_features?: ServiceFeature[];
}
export interface ComputerTargetRelease {
  targets: {
    [k: string]: {
      app: ComputerReleaseArchive;
      deps: ComputerReleaseArchive;
    };
  };
}
export interface ComputerReleaseArchive {
  sha256: string;
  size: number;
}
export interface RunnerReconciled {
  type: "runner.reconciled";
  protocol_version: ProtocolVersion;
  runner_id: Id;
  connection_epoch: PositiveInteger;
}
export interface RuntimeRegistrationSnapshot {
  type: "runtime.registration.snapshot";
  protocol_version: ProtocolVersion;
  command_id: Id;
  runner_id: Id;
  connection_epoch: PositiveInteger;
  /**
   * @maxItems 256
   */
  registrations: RuntimeRegistration[];
}
export interface RuntimeRegistration {
  registration_id: Id;
  observation: RuntimeRegistrationObservation;
}
export interface RuntimeRegistrationObservation {
  tenant_id: Id;
  owner_actor_id: Id;
  provider_type: "codex" | "claude" | "pi" | "antigravity";
  status: "online" | "offline" | "unavailable";
  revision: PositiveInteger;
  capabilities: Id[];
  runtime_diagnostics: {
    [k: string]: JsonValue;
  };
}
export interface AgentRunnerWireIdentity {
  protocol_version: ProtocolVersion;
  command_id: Id;
  runner_id: Id;
  tenant_id: Id;
  registration_id?: Id;
  assignment_revision?: PositiveInteger;
  agent_id: Id;
  connection_epoch: PositiveInteger;
  runner_revision: PositiveInteger;
}
export interface RuntimeConfig {
  type: "codex" | "claude" | "pi" | "antigravity";
  model?: string;
  reasoning_effort?: ReasoningEffort;
}
export interface AgentCliProfile {
  url: string;
  tenant_id: Id;
  agent_id: Id;
}
export interface DebugInspect {
  protocol_version: ProtocolVersion;
  command_id: Id;
  tenant_id: Id;
  registration_id?: Id;
  assignment_revision?: PositiveInteger;
  runner_id: Id;
  agent_id: Id;
  connection_epoch: PositiveInteger;
  runner_revision?: PositiveInteger;
  workspace_grant_id: Id;
  execution_context_key: ExecutionContextKey;
  runtime_instance_id: ExecutionContextKey;
  view_digest?: Sha256;
  type: "execute";
  request: DebugHistoryInspectionRequest;
  detached_history?: true;
  kind: "debug_history";
}
export interface DebugHistoryInspectionRequest {
  runtime: RuntimeConfig;
  session: OpaqueObject;
  cursor?: string;
  limit?: number;
}
export interface OpaqueObject {
  [k: string]: JsonValue;
}
export interface LocalSkillCommandIdentity {
  protocol_version: ProtocolVersion;
  command_id: Id;
  runner_id: Id;
  tenant_id: Id;
  owner_actor_id: Id;
  connection_epoch: PositiveInteger;
  expires_at: Timestamp;
}
export interface LocalModelCustomDownloadInput {
  hub: LocalModelCustomHub;
  repo_id: string;
  revision?: string;
  variant_id: string;
  /**
   * @maxItems 256
   */
  files?: string[];
  mmproj?: string;
  force_memory?: boolean;
  replace?: boolean;
  token?: string;
}
export interface LocalModelCustomSearchInput {
  hub?: "all" | "huggingface" | "modelscope";
  query?: string;
  format?: "compatible" | "gguf" | "mlx" | "all";
  limit?: number;
  token?: string;
}
export interface LocalModelCustomProbeInput {
  target: string;
  hub?: "auto" | "huggingface" | "modelscope";
  revision?: string;
  file_name?: string;
  token?: string;
}
/**
 * A BYOK endpoint: requests go to base_url + path + endpoint in protocol, and models are listed at base_url + path + /models. model_id is required except to list the endpoint's models.
 */
export interface ByokConfigInput {
  base_url: string;
  path: ByokUrlPath;
  endpoint: ByokUrlPath;
  protocol: ByokProtocol;
  api_key?: string;
  model_id?: string;
  context_window?: number;
  /**
   * Explicit maximum concurrent model requests; omitted uses automatic concurrency.
   */
  concurrency?: number;
  reuse_saved_key?: boolean;
}
export interface OperationScope {
  protocol_version: ProtocolVersion;
  host_access: "trusted";
  execution_context_key: ExecutionContextKey;
  runtime_instance_id: ExecutionContextKey;
  context_view_ref: ContextViewRef;
}
/**
 * Names a Context View by the SHA-256 digest of its content manifest. A receiver that lacks this View fetches the manifest and the files it does not hold from the context_content_url of the current connection's runner.welcome.
 */
export interface ContextViewRef {
  view_digest: Sha256;
}
export interface SessionOptions {
  thread_name: string;
  base_instructions?: string;
  developer_instructions?: string;
}
export interface LocalMcpRelayDescriptor {
  name: Id;
  relay_url: string;
  relay_token: string;
  /**
   * @maxItems 1024
   */
  tool_names: string[];
  expires_at: Timestamp;
}
export interface ProviderPrepare {
  type: "prepare";
  command_id: Id;
  prepare_id: Id;
  protocol_version: ProtocolVersion;
  host_access: "trusted";
  tenant_id: Id;
  registration_id: Id;
  assignment_revision: PositiveInteger;
  runner_id: Id;
  runner_revision: PositiveInteger;
  connection_epoch: PositiveInteger;
  agent_id: Id;
  workspace_grant_id: Id;
  runtime_type: "codex" | "claude" | "pi" | "antigravity";
  execution_context_key: ExecutionContextKey;
  runtime_instance_id: ExecutionContextKey;
  context_view_ref: ContextViewRef;
  runtime: RuntimeConfig;
  session_options: SessionOptions;
  session: OpaqueObject;
  run_context?: ProviderPrepareRunContext;
  target: "provider";
}
export interface ProviderPrepareRunContext {
  human_interactions?: boolean;
  permission_review?: boolean;
  stop_hook?: boolean;
}
/**
 * Compacts the native session of the process parked for this Context with the Runtime's own compaction. It never starts a process; without a parked process the answer is no_process. Pi and Antigravity compaction are sent only to Computer releases that decode them.
 */
export interface SessionCompact {
  type: "execute";
  command_id: Id;
  compact_id: Id;
  protocol_version: ProtocolVersion;
  runner_id: Id;
  connection_epoch: PositiveInteger;
  agent_id: Id;
  runtime_type: "codex" | "claude" | "pi" | "antigravity";
  execution_context_key: ExecutionContextKey;
  instructions?: string;
  kind: "session_compact";
}
/**
 * Runs one model call on the Computer's signed-in Codex, Claude, Pi, or Antigravity CLI in a fresh temporary directory, outside the Operation ledger and without a Context. Only structured carries output_schema, which it requires; only workspace carries workspace_files, the input files of the temporary directory, and gets its tree back. A workspace file may not be AGENTS.md, AGENTS.override.md or CLAUDE.md at the root or lie under a .codex or .claude directory. Codex cannot read files in workspace mode, so the Daemon also inlines the workspace files into the prompt and Codex writes only through apply_patch. Pi and Antigravity do not support workspace mode. The Daemon answers failed for a request that breaks these rules, and for a reply whose encoded model.invoked would exceed the frame limit.
 */
export interface ModelInvoke {
  type: "execute";
  command_id: Id;
  invoke_id: Id;
  protocol_version: ProtocolVersion;
  runner_id: Id;
  connection_epoch: PositiveInteger;
  tenant_id: Id;
  owner_actor_id: Id;
  agent_id: Id;
  runtime_type: "codex" | "claude" | "pi" | "antigravity";
  /**
   * Explicit provider model to run on this Runtime. Omitted leaves selection to the Runtime's own default; sent only to a Computer release that decodes it.
   */
  model?: string;
  mode: "structured" | "text" | "workspace";
  reasoning_effort: "none" | "low" | "medium" | "high";
  instructions?: string;
  input: string;
  output_schema?: OpaqueObject;
  /**
   * @maxItems 256
   */
  workspace_files?: ModelInvokeFile[];
  timeout_ms: number;
  kind: "model_invoke";
  /**
   * Caps the characters the model may stream in its reply. A Daemon interrupts a session call that streams more and answers output_limited with what it streamed. Calls that run on their own are bounded by timeout_ms only.
   */
  max_output_chars?: number;
  /**
   * Names the session a structured call belongs to. A Daemon answers the Codex calls of one session in one resident thread whose base instructions are the call's instructions, so only the input is new to the provider; while that thread answers another call, and for Claude, the call runs on its own. Either way the result is the same.
   */
  session_key?: string;
  /**
   * Whether the Computer may load an unloaded local model to answer this call. Omitted defaults to true for backward compatibility; sent only to a Computer release that decodes it.
   */
  wake_local_model?: boolean;
  /**
   * Whether the Computer should emit incremental model_invoke.delta frames as reply tokens arrive. Omitted defaults to false; sent only to a Computer release that decodes it (0.78.0 and later).
   */
  stream_deltas?: boolean;
  /**
   * Optional resident session instance identifier previously returned in ModelInvoked.session_instance_id. When set, the Daemon executes only if the live retained resident session for session_key matches this instance and otherwise fails fast with session_mismatch=true without spawning an empty process. Sent only to Computer 0.78.0 and later.
   */
  expected_session_instance_id?: string;
}
export interface ModelInvokeFile {
  path: string;
  content_base64: string;
}
export interface ContextRunStartRequest {
  kind: "run.start";
  runtime: RuntimeConfig;
  session_options: SessionOptions;
  session: OpaqueObject;
  previous_session?: PreviousRuntimeSession;
  input: AgentInput;
  run_context: ContextRunContext;
  cli_run_context?: CliRunContext;
  run_resources: LocalRunResources;
}
/**
 * Identifies the superseded native session of this Context so a fresh run.start can export its local transcript (current Daemon builds write ./playground/.previous-context/<idx>.md) and inject the exported path into the turn's <system-reminder>.
 */
export interface PreviousRuntimeSession {
  provider_type: "codex" | "claude" | "pi" | "antigravity";
  session_id: string;
}
export interface AgentInput {
  type: "text";
  text: string;
  runtime_response?: {
    request_id: Id;
    payload: OpaqueObject;
  };
}
export interface ContextRunContext {
  human_interactions?: boolean;
  /**
   * The Daemon sends Runtime permission prompts as human_interaction.requested with kind permission_review; Agent Service answers each with an operation.input runtime_response.
   */
  permission_review?: boolean;
  /**
   * The Daemon sends Runtime stop-hook checks as human_interaction.requested with kind runtime_hook (hook: stop); Agent Service answers each with an operation.input runtime_response.
   */
  stop_hook?: boolean;
  /**
   * Continue the exact native session of this Run after a confirmed scheduler cancellation.
   */
  resume_after_yield?: boolean;
  execution_run_ref: Id;
  /**
   * @maxItems 1024
   */
  source_inbox_ids: Id[];
}
export interface CliRunContext {
  run_id?: Id;
  scope?: {
    kind: "room" | "task" | "document";
    id: Id;
  };
}
export interface LocalRunResources {
  /**
   * @maxItems 128
   */
  mcp_servers: LocalMcpRelayDescriptor[];
}
/**
 * Stops one model_invoke the Daemon is running. Its executed model_invoke follows as usual, canceled unless the call finished first; a cancel for a call that is not running does nothing. The Agent Service sends it only to a Computer release that decodes it.
 */
export interface ModelInvokeCancel {
  type: "cancel";
  target: "model_invoke";
  command_id: Id;
  invoke_id: Id;
  protocol_version: ProtocolVersion;
  runner_id: Id;
  connection_epoch: PositiveInteger;
  reason: "scheduler_yield";
}
/**
 * Stops one local_tts_stream execution on the Daemon immediately so local synthesis releases CPU/GPU resources. Canceling an already-ended stream does nothing.
 */
export interface LocalTtsStreamCancel {
  type: "cancel";
  target: "local_tts_stream";
  command_id: Id;
  stream_command_id: Id;
  protocol_version: ProtocolVersion;
  runner_id: Id;
  connection_epoch: PositiveInteger;
}
export interface ComputerToolCall {
  type: "execute";
  protocol_version: ProtocolVersion;
  command_id: Id;
  runner_id: Id;
  connection_epoch: PositiveInteger;
  tenant_id: Id;
  owner_actor_id: Id;
  agent_id: Id;
  tool_session_id: Id;
  server: "browser" | "playground" | "feishu_mail";
  tool_name: string;
  arguments: OpaqueObject;
  deadline_ms: number;
  kind: "computer_tool";
}
export interface RunnerHello {
  type: "runner.hello";
  protocol_version: ProtocolVersion;
  daemon_version: string;
  platform: "darwin" | "linux" | "win32";
  runner_id: Id;
  display_name?: string;
  connection_nonce: Id;
  daemon_identity: {
    daemon_id: string;
    public_key: string;
    identity_version: number;
    proof: string;
  };
  /**
   * @maxItems 256
   */
  runtime_registrations: RuntimeRegistrationObservation[];
  sent_at: Timestamp;
  /**
   * Deprecated. Older Computers can report a locally enforced Operation limit. The gateway schedules by model endpoint.
   */
  capacity?: number;
  /**
   * @minItems 0
   */
  runtimes: ("codex" | "claude" | "pi" | "antigravity")[];
  runtime_diagnostics: RuntimeDiagnostics;
  capabilities: RunnerCapability[];
  workspace_grants: WorkspaceGrant[];
  agent_runners: AgentRunnerSnapshot[];
  active_operations: ActiveOperation[];
}
export interface RuntimeDiagnostic {
  type: "codex" | "claude" | "pi" | "antigravity";
  status:
    | "not_installed"
    | "authentication_required"
    | "ready"
    | "incompatible"
    | "error";
  protocol: "app-server" | "stream-json" | "rpc" | "acp";
  checked_at: Timestamp;
  version?: string;
  available_version?: string;
  /**
   * @maxItems 100
   */
  models: RuntimeModel[];
  model_catalog_error?: string;
  /**
   * Marks the Runtime the person chose when this Computer was installed; at most one diagnostic carries it. TeamHub places new template Agents on it while it is ready.
   */
  preferred?: boolean;
  error?: {
    code:
      | "RUNTIME_NOT_INSTALLED"
      | "RUNTIME_AUTHENTICATION_REQUIRED"
      | "RUNTIME_INCOMPATIBLE"
      | "RUNTIME_DIAGNOSTIC_FAILED";
    message: string;
  };
  managed_services?: ManagedServices;
}
export interface RuntimeModel {
  id: string;
  label: string;
  /**
   * @maxItems 32
   */
  allowed_reasoning_effort: ReasoningEffort[];
  default_reasoning_effort?: ReasoningEffort;
  /**
   * Context length in tokens, from the gateway on the Runtime's API link, the window declared to Claude on its API link, or the Runtime's own catalog; absent when unknown.
   */
  context_window?: number;
  /**
   * How the Runtime reaches the model: api through a gateway and key configured in the Runtime, subscription through the vendor account it signed in to; absent when the Computer does not report it.
   */
  link?: "api" | "subscription";
  /**
   * True for the model the Runtime runs when none is selected.
   */
  is_default?: boolean;
  /**
   * Explicitly configured or statically probed maximum concurrent model requests (for example from BYOK settings or private llama.cpp /props); sent only after the Agent Service declares byok_concurrency.
   */
  concurrency?: number;
}
export interface ManagedService {
  name: string;
  command: string;
  cwd: string;
  log_path: string;
  pid: number;
  state: "running" | "lost" | "stopped";
  observed_at: Timestamp;
  lost_at?: Timestamp;
  stopped_at?: Timestamp;
  url?: string;
  port?: number;
  health?: {
    status: "healthy" | "unhealthy" | "unreachable";
    http_status?: number;
    checked_at: Timestamp;
  };
}
export interface WorkspaceGrant {
  grant_id: Id;
  tenant_id: Id;
  label?: string;
  mode: "read-only" | "workspace-write";
  scope?: "owner" | "bindings";
}
export interface AgentRunnerError {
  code: Id;
  message: string;
  retryable: boolean;
}
export interface RunnerHeartbeat {
  type: "runner.heartbeat";
  protocol_version: ProtocolVersion;
  runner_id: Id;
  sent_at: Timestamp;
  active_operation_ids: Id[];
  managed_services?: ManagedServices;
}
export interface RunnerRuntimeDiagnostics {
  type: "runner.runtime_diagnostics";
  protocol_version: ProtocolVersion;
  runner_id: Id;
  sent_at: Timestamp;
  revision: PositiveInteger;
  runtime_diagnostics: RuntimeDiagnostics;
  /**
   * Whether this Windows Computer has a usable non-WSL Git Bash runtime for dual-shell Pi runs. Sent only when runner.welcome service_features advertises windows_git_bash.
   */
  windows_git_bash?: boolean;
}
/**
 * The Computer's model library. Sent after a runner.welcome whose service_features names local_models, after every library change, and at most every 2 seconds while a download or load runs. revision grows within one connection.
 */
export interface RunnerLocalModels {
  type: "runner.local_models";
  protocol_version: ProtocolVersion;
  runner_id: Id;
  sent_at: Timestamp;
  revision: PositiveInteger;
  local_models: LocalModelsSnapshot;
}
/**
 * The Computer's model library, mapped from localmodels.library-status/v1. When available is false only reason and observed_at are meaningful and the lists are empty.
 */
export interface LocalModelsSnapshot {
  available: boolean;
  reason?: LocalModelsUnavailableReason;
  observed_at: Timestamp;
  tool_version?: string;
  host?: LocalModelHost;
  /**
   * @maxItems 65
   */
  pools: LocalModelPool[];
  /**
   * @maxItems 1024
   */
  models: LocalModel[];
  debug?: LocalModelsDebugInfo;
}
/**
 * Present only when available is false.
 */
export interface LocalModelsUnavailableReason {
  code: LocalModelsUnavailableCode;
  /**
   * Diagnostic text for display; never matched on.
   */
  detail?: string;
}
/**
 * Present when available.
 */
export interface LocalModelHost {
  platform: "linux" | "darwin" | "windows";
  arch: "x86_64" | "arm64";
  /**
   * Display only.
   */
  os_label: string;
  /**
   * Display only.
   */
  engine_label: string;
  ram_total_bytes: NonNegativeInteger;
  disk_free_bytes: NonNegativeInteger;
  /**
   * Absolute directory on the Computer where model weight files are stored (<base_dir>/models). Sent only when service_features declares local_models_storage.
   */
  models_dir?: string;
  /**
   * Whether models_dir currently exists on disk on the Computer. Sent only when service_features declares local_models_storage.
   */
  models_dir_exists?: boolean;
  /**
   * @maxItems 64
   */
  gpus: LocalModelGpu[];
  /**
   * Weight formats this Computer can run natively. Sent only when runner.welcome service_features names local_models_custom.
   *
   * @maxItems 8
   */
  supported_formats?:
    | []
    | [LocalModelFormat]
    | [LocalModelFormat, LocalModelFormat]
    | [LocalModelFormat, LocalModelFormat, LocalModelFormat]
    | [LocalModelFormat, LocalModelFormat, LocalModelFormat, LocalModelFormat]
    | [
        LocalModelFormat,
        LocalModelFormat,
        LocalModelFormat,
        LocalModelFormat,
        LocalModelFormat,
      ]
    | [
        LocalModelFormat,
        LocalModelFormat,
        LocalModelFormat,
        LocalModelFormat,
        LocalModelFormat,
        LocalModelFormat,
      ]
    | [
        LocalModelFormat,
        LocalModelFormat,
        LocalModelFormat,
        LocalModelFormat,
        LocalModelFormat,
        LocalModelFormat,
        LocalModelFormat,
      ]
    | [
        LocalModelFormat,
        LocalModelFormat,
        LocalModelFormat,
        LocalModelFormat,
        LocalModelFormat,
        LocalModelFormat,
        LocalModelFormat,
        LocalModelFormat,
      ];
}
export interface LocalModelGpu {
  index: NonNegativeInteger;
  uuid?: string;
  name: string;
  total_bytes: NonNegativeInteger;
  free_bytes: NonNegativeInteger;
}
/**
 * One place models load into. The system and unified budgets are 80% of RAM, as localmodels computes them.
 */
export interface LocalModelPool {
  id: LocalModelPoolId;
  kind: "gpu" | "system" | "unified";
  /**
   * Present only for kind gpu; matches LocalModelGpu.index.
   */
  gpu_index?: number;
  total_bytes: NonNegativeInteger;
  used_bytes: NonNegativeInteger;
  /**
   * @maxItems 256
   */
  holders: LocalModelPoolHolder[];
  /**
   * Closeable desktop applications holding this pool's memory, as localmodels reports them. [] means localmodels looked and found none; an absent field means not reported. Sent only when service_features declares local_models_external_holders.
   *
   * @minItems 0
   * @maxItems 256
   */
  external_holders?: LocalModelPoolExternalHolder[];
}
/**
 * Something holding pool memory. A component is a foundation service (embedding, reranker, speech) that is never a model row.
 */
export interface LocalModelPoolHolder {
  kind: "model" | "component";
  id: string;
  name: string;
  bytes: NonNegativeInteger;
}
/**
 * A desktop application outside localmodels holding pool memory, such as a browser, video player, or game, that the user could close.
 */
export interface LocalModelPoolExternalHolder {
  name: string;
  bytes: NonNegativeInteger;
}
/**
 * One validated chat model of the catalog on this platform, with its state on this Computer. Bytes everywhere; the reader formats them.
 */
export interface LocalModel {
  id: LocalModelId;
  name: string;
  description: string;
  quant: string;
  context_tokens: NonNegativeInteger;
  vision: boolean;
  download_bytes: NonNegativeInteger;
  /**
   * Footprint when loaded at its context policy, from the localmodels estimator.
   */
  memory_bytes: number;
  /**
   * Where the model can live judged on total capacity; stable across loads. system means localmodels can run it from RAM, slower.
   */
  fit: "gpu" | "unified" | "system" | "none";
  /**
   * At most one model, only an absent downloadable one.
   */
  recommended: boolean;
  availability: LocalModelAvailability;
  /**
   * A place a model can live: gpu:<index>, system (RAM beside GPUs) or unified (RAM of a GPU-less or Apple silicon host).
   */
  pool?: string;
  state: "absent" | "downloading" | "idle" | "loading" | "loaded" | "failed";
  download?: LocalModelDownloadProgress;
  endpoint?: LocalModelEndpoint;
  /**
   * The runtime_model an Agent on runtime pi stores for this model, <pi provider>/<pi model id>; present while the model is on the Computer.
   */
  pi_model?: string;
  /**
   * Warm speed measured at the last load; absent when unknown.
   */
  tokens_per_second?: number;
  error?: LocalModelError;
  note?: LocalModelNote;
  family?: LocalModelFamily;
  /**
   * Organization or author that published the weights.
   */
  publisher?: string;
  architecture?: LocalModelArchitecture;
  /**
   * Total parameter scale for display, such as 30B or 4B.
   */
  parameters?: string;
  /**
   * Parameters active per token on an moe model, such as 3B.
   */
  active_parameters?: string;
  /**
   * Capabilities verified by localmodels on this platform.
   */
  capabilities?: LocalModelCapability[];
  /**
   * SPDX identifier or license name, such as Apache-2.0 or Gemma Terms of Use.
   */
  license?: string;
  /**
   * HTTPS model card or repository URL.
   */
  source_url?: string;
  /**
   * Warm prompt-processing speed in tokens/s measured at the last load; absent when unknown.
   */
  prompt_tokens_per_second?: number;
  /**
   * Inference engine family for this model. Sent only when runner.welcome service_features names local_models_engine.
   */
  engine?: "llama.cpp" | "polystrata" | "strata" | "mlx";
  /**
   * Display-only engine version and backend for this model. Sent only when runner.welcome service_features names local_models_engine.
   */
  engine_label?: string;
  /**
   * Maximum concurrent request slots configured or probed for this model when loaded. Sent only when runner.welcome service_features names local_models_engine.
   */
  concurrency?: number;
  /**
   * True while a model is running its post-load max-concurrency probe before reporting loaded. Sent only when runner.welcome service_features names local_models_concurrency_probe.
   */
  concurrency_probing?: boolean;
  /**
   * Additional host system RAM used alongside GPU VRAM for hybrid offload engines. Sent only when runner.welcome service_features names local_models_engine.
   */
  host_ram_bytes?: number;
  storage?: LocalModelStorage;
  /**
   * Estimated footprint at the lowest elastic posture rung (floor context and 1 slot). Sent only when runner.welcome service_features names local_models_admission_v2.
   */
  minimum_memory_bytes?: number;
  /**
   * True when loaded on a lower-memory posture rung than requested or after an OOM retry. Sent only when runner.welcome service_features names local_models_admission_v2.
   */
  degraded?: boolean;
  requested_posture?: LocalModelPosture;
  effective_posture?: LocalModelPosture1;
  /**
   * Why the loaded model stepped down or overrode normal memory headroom. Sent only when runner.welcome service_features names local_models_admission_v2.
   */
  degradation_reason?:
    | "reduced_slots"
    | "reduced_context"
    | "above_soft_budget"
    | "oom_retry"
    | "forced_overcommit";
  memory_pressure_warning?: LocalModelPressureWarning;
  /**
   * Number of automatic OOM step-down retries taken before this load succeeded; omitted when 0. Sent only when runner.welcome service_features names local_models_admission_v2.
   */
  oom_retries?: number;
  /**
   * True when loaded via --force overriding normal memory headroom checks; omitted when false. Sent only when runner.welcome service_features names local_models_admission_v2.
   */
  forced?: boolean;
  /**
   * Whether the model fits the memory free right now, counting hybrid host RAM. Sent only when runner.welcome service_features names local_models_catalog_v2.
   */
  fits_now?: boolean;
  /**
   * Stable base-model group identifier shared by sibling quantizations and engines. Sent only when runner.welcome service_features names local_models_catalog_v2.
   */
  group_id?: string;
  /**
   * Clean base model title without a trailing quantization label. Sent only when runner.welcome service_features names local_models_catalog_v2.
   */
  display_name?: string;
  /**
   * 1-based preference rank of this row within its group_id for this host. Sent only when runner.welcome service_features names local_models_catalog_v2.
   */
  suitability_rank?: number;
  /**
   * True on the top pick for this host, also after it is downloaded or loaded. Sent only when runner.welcome service_features names local_models_catalog_v2.
   */
  best_for_host?: boolean;
  /**
   * True on the row the catalog presents first for this host's hardware tier, even though recommended still names the one-click default. Sent only when runner.welcome service_features names local_models_best_for_tier.
   */
  best_for_tier?: boolean;
  /**
   * Sent only when runner.welcome service_features names local_models_catalog_v2.
   */
  quant_method?: "gsq_rco" | "unsloth_dynamic" | "qat" | "mlx" | "standard";
  /**
   * Average bits per weight of the quantization. Sent only when runner.welcome service_features names local_models_catalog_v2.
   */
  bits_per_weight?: number;
  /**
   * Sent only when runner.welcome service_features names local_models_catalog_v2.
   */
  quant_fidelity?:
    | "near_lossless"
    | "high_fidelity_compact"
    | "balanced"
    | "compact"
    | "ultra_compact";
  /**
   * Sent only when runner.welcome service_features names local_models_catalog_v2.
   */
  engine_display_name?: "llama.cpp" | "PolyStrata" | "Strata" | "MLX";
  /**
   * Sent only when runner.welcome service_features names local_models_catalog_v2.
   */
  offload_mode?: "gpu_resident" | "hybrid_gpu_ram" | "unified" | "cpu";
  /**
   * Structured reasons for this row's fit and strengths on this host. Sent only when runner.welcome service_features names local_models_catalog_v2.
   *
   * @minItems 1
   * @maxItems 16
   */
  recommendation_reasons?:
    | [LocalModelRecommendationReason]
    | [LocalModelRecommendationReason, LocalModelRecommendationReason]
    | [
        LocalModelRecommendationReason,
        LocalModelRecommendationReason,
        LocalModelRecommendationReason,
      ]
    | [
        LocalModelRecommendationReason,
        LocalModelRecommendationReason,
        LocalModelRecommendationReason,
        LocalModelRecommendationReason,
      ]
    | [
        LocalModelRecommendationReason,
        LocalModelRecommendationReason,
        LocalModelRecommendationReason,
        LocalModelRecommendationReason,
        LocalModelRecommendationReason,
      ]
    | [
        LocalModelRecommendationReason,
        LocalModelRecommendationReason,
        LocalModelRecommendationReason,
        LocalModelRecommendationReason,
        LocalModelRecommendationReason,
        LocalModelRecommendationReason,
      ]
    | [
        LocalModelRecommendationReason,
        LocalModelRecommendationReason,
        LocalModelRecommendationReason,
        LocalModelRecommendationReason,
        LocalModelRecommendationReason,
        LocalModelRecommendationReason,
        LocalModelRecommendationReason,
      ]
    | [
        LocalModelRecommendationReason,
        LocalModelRecommendationReason,
        LocalModelRecommendationReason,
        LocalModelRecommendationReason,
        LocalModelRecommendationReason,
        LocalModelRecommendationReason,
        LocalModelRecommendationReason,
        LocalModelRecommendationReason,
      ]
    | [
        LocalModelRecommendationReason,
        LocalModelRecommendationReason,
        LocalModelRecommendationReason,
        LocalModelRecommendationReason,
        LocalModelRecommendationReason,
        LocalModelRecommendationReason,
        LocalModelRecommendationReason,
        LocalModelRecommendationReason,
        LocalModelRecommendationReason,
      ]
    | [
        LocalModelRecommendationReason,
        LocalModelRecommendationReason,
        LocalModelRecommendationReason,
        LocalModelRecommendationReason,
        LocalModelRecommendationReason,
        LocalModelRecommendationReason,
        LocalModelRecommendationReason,
        LocalModelRecommendationReason,
        LocalModelRecommendationReason,
        LocalModelRecommendationReason,
      ]
    | [
        LocalModelRecommendationReason,
        LocalModelRecommendationReason,
        LocalModelRecommendationReason,
        LocalModelRecommendationReason,
        LocalModelRecommendationReason,
        LocalModelRecommendationReason,
        LocalModelRecommendationReason,
        LocalModelRecommendationReason,
        LocalModelRecommendationReason,
        LocalModelRecommendationReason,
        LocalModelRecommendationReason,
      ]
    | [
        LocalModelRecommendationReason,
        LocalModelRecommendationReason,
        LocalModelRecommendationReason,
        LocalModelRecommendationReason,
        LocalModelRecommendationReason,
        LocalModelRecommendationReason,
        LocalModelRecommendationReason,
        LocalModelRecommendationReason,
        LocalModelRecommendationReason,
        LocalModelRecommendationReason,
        LocalModelRecommendationReason,
        LocalModelRecommendationReason,
      ]
    | [
        LocalModelRecommendationReason,
        LocalModelRecommendationReason,
        LocalModelRecommendationReason,
        LocalModelRecommendationReason,
        LocalModelRecommendationReason,
        LocalModelRecommendationReason,
        LocalModelRecommendationReason,
        LocalModelRecommendationReason,
        LocalModelRecommendationReason,
        LocalModelRecommendationReason,
        LocalModelRecommendationReason,
        LocalModelRecommendationReason,
        LocalModelRecommendationReason,
      ]
    | [
        LocalModelRecommendationReason,
        LocalModelRecommendationReason,
        LocalModelRecommendationReason,
        LocalModelRecommendationReason,
        LocalModelRecommendationReason,
        LocalModelRecommendationReason,
        LocalModelRecommendationReason,
        LocalModelRecommendationReason,
        LocalModelRecommendationReason,
        LocalModelRecommendationReason,
        LocalModelRecommendationReason,
        LocalModelRecommendationReason,
        LocalModelRecommendationReason,
        LocalModelRecommendationReason,
      ]
    | [
        LocalModelRecommendationReason,
        LocalModelRecommendationReason,
        LocalModelRecommendationReason,
        LocalModelRecommendationReason,
        LocalModelRecommendationReason,
        LocalModelRecommendationReason,
        LocalModelRecommendationReason,
        LocalModelRecommendationReason,
        LocalModelRecommendationReason,
        LocalModelRecommendationReason,
        LocalModelRecommendationReason,
        LocalModelRecommendationReason,
        LocalModelRecommendationReason,
        LocalModelRecommendationReason,
        LocalModelRecommendationReason,
      ]
    | [
        LocalModelRecommendationReason,
        LocalModelRecommendationReason,
        LocalModelRecommendationReason,
        LocalModelRecommendationReason,
        LocalModelRecommendationReason,
        LocalModelRecommendationReason,
        LocalModelRecommendationReason,
        LocalModelRecommendationReason,
        LocalModelRecommendationReason,
        LocalModelRecommendationReason,
        LocalModelRecommendationReason,
        LocalModelRecommendationReason,
        LocalModelRecommendationReason,
        LocalModelRecommendationReason,
        LocalModelRecommendationReason,
        LocalModelRecommendationReason,
      ];
  baseline_comparison?: LocalModelBaselineComparison;
  /**
   * Intelligence score from 0 to 100; absent when unscored. Sent only when runner.welcome service_features names local_models_catalog_v2.
   */
  quality_score?: number;
  /**
   * Estimated single-stream decode speed on this host; absent when unknown. Sent only when runner.welcome service_features names local_models_catalog_v2.
   */
  estimated_tokens_per_second?: number;
  engine_update?: LocalModelEngineUpdate;
  /**
   * Whether this entry is curated or custom. Sent only when runner.welcome service_features names local_models_custom.
   */
  origin?: "curated" | "custom";
  custom?: LocalModelCustomInfo;
  verification?: LocalModelVerification;
}
export interface LocalModelAvailability {
  downloadable: boolean;
  reason?: LocalModelAvailabilityReason;
}
/**
 * Why the model cannot be downloaded, or why a downloadable model cannot currently fit in memory (MEMORY_INSUFFICIENT).
 */
export interface LocalModelAvailabilityReason {
  code:
    | "MEMORY_INSUFFICIENT"
    | "DISK_INSUFFICIENT"
    | "PLATFORM_UNSUPPORTED"
    | "GPU_UNSUPPORTED"
    | "DRIVER_UPDATE_REQUIRED"
    | "RUNTIME_DEPENDENCY_MISSING"
    | "UNAVAILABLE";
  need_bytes?: NonNegativeInteger;
  have_bytes?: NonNegativeInteger;
  /**
   * With MEMORY_INSUFFICIENT: which memory space was short.
   */
  memory_kind?: "vram" | "ram" | "unified";
  /**
   * With GPU_UNSUPPORTED: detected GPU vendor class on this Computer.
   */
  gpu_vendor?: "amd" | "intel" | "none" | "unknown";
  /**
   * With DRIVER_UPDATE_REQUIRED: minimum CUDA version required by the pinned engine.
   */
  required_cuda?: string;
  /**
   * With DRIVER_UPDATE_REQUIRED: CUDA version reported by the installed driver.
   */
  detected_cuda?: string;
  /**
   * With DRIVER_UPDATE_REQUIRED: installed NVIDIA driver version.
   */
  driver_version?: string;
  /**
   * With RUNTIME_DEPENDENCY_MISSING: missing shared libraries such as libgomp.so.1.
   *
   * @minItems 1
   * @maxItems 16
   */
  missing_libraries?:
    | [string]
    | [string, string]
    | [string, string, string]
    | [string, string, string, string]
    | [string, string, string, string, string]
    | [string, string, string, string, string, string]
    | [string, string, string, string, string, string, string]
    | [string, string, string, string, string, string, string, string]
    | [string, string, string, string, string, string, string, string, string]
    | [
        string,
        string,
        string,
        string,
        string,
        string,
        string,
        string,
        string,
        string,
      ]
    | [
        string,
        string,
        string,
        string,
        string,
        string,
        string,
        string,
        string,
        string,
        string,
      ]
    | [
        string,
        string,
        string,
        string,
        string,
        string,
        string,
        string,
        string,
        string,
        string,
        string,
      ]
    | [
        string,
        string,
        string,
        string,
        string,
        string,
        string,
        string,
        string,
        string,
        string,
        string,
        string,
      ]
    | [
        string,
        string,
        string,
        string,
        string,
        string,
        string,
        string,
        string,
        string,
        string,
        string,
        string,
        string,
      ]
    | [
        string,
        string,
        string,
        string,
        string,
        string,
        string,
        string,
        string,
        string,
        string,
        string,
        string,
        string,
        string,
      ]
    | [
        string,
        string,
        string,
        string,
        string,
        string,
        string,
        string,
        string,
        string,
        string,
        string,
        string,
        string,
        string,
        string,
      ];
  /**
   * With RUNTIME_DEPENDENCY_MISSING: minimum glibc version required by the engine.
   */
  required_glibc?: string;
  /**
   * With RUNTIME_DEPENDENCY_MISSING: glibc version detected on this Computer.
   */
  detected_glibc?: string;
}
/**
 * Present only while downloading.
 */
export interface LocalModelDownloadProgress {
  step: "download" | "verify";
  done_bytes: NonNegativeInteger;
  total_bytes: NonNegativeInteger;
  bytes_per_second?: NonNegativeInteger;
  /**
   * Download source the kit is using. Sent only when runner.welcome service_features names local_models_download_source.
   */
  source?: string;
  /**
   * 1-based shard index for sharded custom downloads. Sent only when runner.welcome service_features names local_models_custom.
   */
  shard_index?: number;
  /**
   * Total shard count for sharded custom downloads. Sent only when runner.welcome service_features names local_models_custom.
   */
  shard_count?: number;
  /**
   * Engine bytes counted inside total_bytes while a first custom download also fetches the local engine. Sent only when runner.welcome service_features names local_models_custom.
   */
  engine_total_bytes?: number;
  /**
   * Engine bytes counted inside done_bytes; at most engine_total_bytes and sent only with it.
   */
  engine_done_bytes?: number;
}
/**
 * Present only while loaded.
 */
export interface LocalModelEndpoint {
  base_url: string;
}
/**
 * Present only when failed.
 */
export interface LocalModelError {
  code: LocalModelErrorCode;
  /**
   * Diagnostic text for display; never matched on.
   */
  detail?: string;
  /**
   * Why a GATEWAY_REGISTRATION_FAILED happened, from the failed job's error line. GATEWAY_HOME_NOT_PRIVATE: the local gateway's private folder at path has another owner.
   */
  cause?: "GATEWAY_HOME_NOT_PRIVATE";
  /**
   * The folder the cause names.
   */
  path?: string;
  /**
   * A place a model can live: gpu:<index>, system (RAM beside GPUs) or unified (RAM of a GPU-less or Apple silicon host).
   */
  pool?: string;
  /**
   * With LOAD_NO_ROOM.
   */
  need_bytes?: number;
  /**
   * With LOAD_NO_ROOM.
   */
  free_bytes?: number;
  /**
   * Minimum additional free memory needed to load even at the lowest posture rung.
   */
  shortfall_bytes?: number;
  /**
   * True when the owner may override admission with Load Anyway (--force).
   */
  can_force?: boolean;
}
/**
 * Present only when idle and the automatic load after download was skipped.
 */
export interface LocalModelNote {
  code: "NO_ROOM_TO_LOAD";
}
/**
 * On-disk storage location and files for this model. Sent only when runner.welcome service_features names local_models_storage.
 */
export interface LocalModelStorage {
  /**
   * Absolute native OS directory containing primary_path.
   */
  dir: string;
  /**
   * Absolute native OS path to the primary weight file for this model.
   */
  primary_path: string;
  dedicated_dir: boolean;
  disk_bytes: NonNegativeInteger;
  files_present: boolean;
  /**
   * @minItems 1
   * @maxItems 256
   */
  files: [LocalModelStorageFile, ...LocalModelStorageFile[]];
}
/**
 * One local weight or companion file belonging to a model on disk.
 */
export interface LocalModelStorageFile {
  /**
   * Absolute native OS path to the file on the Computer.
   */
  path: string;
  role: "weights" | "mmproj" | "other";
  size_bytes: NonNegativeInteger;
  present: boolean;
  shared: boolean;
}
/**
 * Requested posture before elastic step-down. Sent only when runner.welcome service_features names local_models_admission_v2.
 */
export interface LocalModelPosture {
  context_tokens: PositiveInteger;
  slots: number;
  kv_cache_quant?: LocalModelKvQuant;
}
/**
 * Effective loaded posture. Sent only when runner.welcome service_features names local_models_admission_v2.
 */
export interface LocalModelPosture1 {
  context_tokens: PositiveInteger;
  slots: number;
  kv_cache_quant?: LocalModelKvQuant;
}
/**
 * Present when loaded under tight memory without failing. Sent only when runner.welcome service_features names local_models_admission_v2.
 */
export interface LocalModelPressureWarning {
  level: "soft" | "high";
  pool?: LocalModelPoolId;
  free_bytes?: NonNegativeInteger;
  budget_bytes?: NonNegativeInteger;
}
/**
 * Sent only when runner.welcome service_features names local_models_catalog_v2.
 */
export interface LocalModelBaselineComparison {
  reference_quant: string;
  download_saved_bytes: NonNegativeInteger;
  memory_saved_bytes: NonNegativeInteger;
  context_delta_tokens: number;
}
/**
 * Per-model inference engine drift and in-place upgrade state. Sent only when runner.welcome service_features names local_models_engine_upgrade.
 */
export interface LocalModelEngineUpdate {
  available: boolean;
  upgradeable: boolean;
  installed_version?: string;
  target_version?: string;
  installed_label?: string;
  target_label?: string;
  /**
   * Structured blocker code such as cuda_driver_update_required, unsupported_platform, glibc_too_old, missing_host_library, insufficient_disk, model_retired, or weights_changed.
   */
  blocked_reason?: string;
  download_bytes?: NonNegativeInteger;
  disk_delta_bytes?: number;
  reuses_weights?: boolean;
  requires_restart?: boolean;
  release_notes?: string;
  upgrade_state?: LocalModelEngineUpgradeState;
  progress?: LocalModelDownloadProgress1;
  error?: LocalModelError1;
  deferred?: boolean;
}
export interface LocalModelDownloadProgress1 {
  step: "download" | "verify";
  done_bytes: NonNegativeInteger;
  total_bytes: NonNegativeInteger;
  bytes_per_second?: NonNegativeInteger;
  /**
   * Download source the kit is using. Sent only when runner.welcome service_features names local_models_download_source.
   */
  source?: string;
  /**
   * 1-based shard index for sharded custom downloads. Sent only when runner.welcome service_features names local_models_custom.
   */
  shard_index?: number;
  /**
   * Total shard count for sharded custom downloads. Sent only when runner.welcome service_features names local_models_custom.
   */
  shard_count?: number;
  /**
   * Engine bytes counted inside total_bytes while a first custom download also fetches the local engine. Sent only when runner.welcome service_features names local_models_custom.
   */
  engine_total_bytes?: number;
  /**
   * Engine bytes counted inside done_bytes; at most engine_total_bytes and sent only with it.
   */
  engine_done_bytes?: number;
}
export interface LocalModelError1 {
  code: LocalModelErrorCode;
  /**
   * Diagnostic text for display; never matched on.
   */
  detail?: string;
  /**
   * Why a GATEWAY_REGISTRATION_FAILED happened, from the failed job's error line. GATEWAY_HOME_NOT_PRIVATE: the local gateway's private folder at path has another owner.
   */
  cause?: "GATEWAY_HOME_NOT_PRIVATE";
  /**
   * The folder the cause names.
   */
  path?: string;
  /**
   * A place a model can live: gpu:<index>, system (RAM beside GPUs) or unified (RAM of a GPU-less or Apple silicon host).
   */
  pool?: string;
  /**
   * With LOAD_NO_ROOM.
   */
  need_bytes?: number;
  /**
   * With LOAD_NO_ROOM.
   */
  free_bytes?: number;
  /**
   * Minimum additional free memory needed to load even at the lowest posture rung.
   */
  shortfall_bytes?: number;
  /**
   * True when the owner may override admission with Load Anyway (--force).
   */
  can_force?: boolean;
}
/**
 * Custom hub metadata. Sent only when runner.welcome service_features names local_models_custom.
 */
export interface LocalModelCustomInfo {
  hub: LocalModelCustomHub;
  repo_id: string;
  revision?: string;
  url?: string;
  format: LocalModelFormat;
  variant_id: string;
  shard_count: number;
  mmproj_file?: string;
  mmproj_bytes?: NonNegativeInteger;
  accepted_risk?: boolean;
  standby_on_restart: boolean;
}
/**
 * Standby-First smoke-test verification state. Sent only when runner.welcome service_features names local_models_custom.
 */
export interface LocalModelVerification {
  status: "untested" | "running" | "verified" | "failed";
  context_tokens?: PositiveInteger;
  tested_at?: Timestamp;
  failure?: LocalModelVerificationFailure;
}
export interface LocalModelVerificationFailure {
  kind: "oom" | "unsupported_arch" | "corrupt" | "unknown";
  code: LocalModelErrorCode;
  context_tokens: PositiveInteger;
  can_retry_lower_ctx: boolean;
  can_redownload: boolean;
  diagnostic_log?: string;
}
/**
 * Present only when localmodels debug mode is active and the Agent Service declared local_models_diagnostics.
 */
export interface LocalModelsDebugInfo {
  mode: "tiny" | "simulate";
  source: "env" | "state_config" | "user_config";
  /**
   * Local config file path when source is state_config or user_config; stripped for non-owners in the public view.
   */
  config_path?: string;
}
/**
 * The Computer's localmodels kit update status. Sent after a runner.welcome whose service_features names local_models_kit_update, immediately on state changes, and throttled while downloading. revision grows within one connection.
 */
export interface RunnerLocalModelsKit {
  type: "runner.local_models_kit";
  protocol_version: ProtocolVersion;
  runner_id: Id;
  sent_at: Timestamp;
  revision: PositiveInteger;
  observed_at: Timestamp;
  status: LocalModelsKitUpdateStatus;
}
export interface LocalModelsKitUpdateStatus {
  state: LocalModelsKitUpdateState;
  channel?: string;
  current_version?: string;
  current_origin?: LocalModelsKitOrigin;
  /**
   * Installed inference and voice runtime engine versions in the active localmodels kit. Sent only when runner.welcome service_features names local_models_kit_current_engines.
   */
  current_engines?: {
    [k: string]: string;
  };
  available_version?: string;
  available_engines?: {
    [k: string]: string;
  };
  release_notes?: {
    /**
     * @maxItems 32
     */
    [k: string]: string[];
  };
  download_bytes?: NonNegativeInteger;
  downloaded_bytes?: NonNegativeInteger;
  speed_bps?: NonNegativeInteger;
  checked_at?: Timestamp;
  incompatible_reason?: string;
  min_linger_version?: string;
  error_code?: string;
  error_message?: string;
  rolled_back_from?: string;
  rolled_back_to?: string;
  last_applied_at?: Timestamp;
  auto_check_enabled: boolean;
}
/**
 * The Computer's local speech status. Sent after a runner.welcome whose service_features names local_voice_asr, after every speech change, and at most every 2 seconds while a download or load runs.
 */
export interface RunnerLocalSpeech {
  type: "runner.local_speech";
  protocol_version: ProtocolVersion;
  runner_id: Id;
  sent_at: Timestamp;
  revision: PositiveInteger;
  local_speech: LocalSpeechSnapshot;
}
export interface LocalSpeechSnapshot {
  available: boolean;
  reason?: LocalSpeechUnavailableReason;
  observed_at: Timestamp;
  tool_version?: string;
  config?: LocalSpeechConfig;
  runtime?: LocalSpeechRuntime;
  /**
   * @maxItems 64
   */
  models: LocalSpeechModel[];
}
export interface LocalSpeechUnavailableReason {
  code: "TOOL_NOT_INSTALLED" | "SPEECH_UNSUPPORTED" | "TOOL_FAILED";
  detail?: string;
}
export interface LocalSpeechConfig {
  model_id?: LocalSpeechModelId;
  use_gpu: boolean;
  keep_loaded_seconds: number;
  language: LocalSpeechLanguage;
}
export interface LocalSpeechRuntime {
  running: boolean;
  state: LocalSpeechRuntimeState;
  active_model?: LocalSpeechModelId;
  engine?: LocalSpeechEngine;
  requested_device: LocalSpeechRequestedDevice;
  effective_device?: LocalSpeechEffectiveDevice;
  fallback_reason?: LocalSpeechFallbackReason;
  fallback_detail?: string;
  vram_used_bytes: NonNegativeInteger;
  ram_used_bytes: NonNegativeInteger;
  keep_loaded_seconds: number;
  idle_remaining_seconds?: number;
  active_sessions: NonNegativeInteger;
}
export interface LocalSpeechModel {
  id: LocalSpeechModelId;
  name: string;
  engine: LocalSpeechEngine;
  /**
   * @maxItems 256
   */
  languages: string[];
  language_count: number;
  quality_rating: LocalSpeechQualityRating;
  license: string;
  license_url: string;
  commercial_notice?: string;
  disk_size_bytes: NonNegativeInteger;
  vram_estimate_bytes: NonNegativeInteger;
  ram_estimate_bytes: NonNegativeInteger;
  gpu_supported: boolean;
  state: LocalSpeechModelState;
  active: boolean;
  download?: LocalSpeechDownloadProgress;
  error?: LocalSpeechError;
}
export interface LocalSpeechDownloadProgress {
  step: "download" | "verify";
  done_bytes: NonNegativeInteger;
  total_bytes: NonNegativeInteger;
  bytes_per_second: NonNegativeInteger;
  source?: string;
  connections?: number;
}
export interface LocalSpeechError {
  code: string;
  message: string;
}
/**
 * The Computer's local TTS status. Sent after a runner.welcome whose service_features names local_voice_tts, after every TTS change, and at most every 2 seconds while a download or load runs.
 */
export interface RunnerLocalTts {
  type: "runner.local_tts";
  protocol_version: ProtocolVersion;
  runner_id: Id;
  sent_at: Timestamp;
  revision: PositiveInteger;
  local_tts: LocalTtsSnapshot;
}
export interface LocalTtsSnapshot {
  available: boolean;
  reason?: LocalTtsUnavailableReason;
  observed_at: Timestamp;
  tool_version?: string;
  config?: LocalTtsConfig;
  runtime?: LocalTtsRuntime;
  /**
   * @maxItems 64
   */
  models: LocalTtsModel[];
}
export interface LocalTtsUnavailableReason {
  code: "TOOL_NOT_INSTALLED" | "TTS_UNSUPPORTED" | "TOOL_FAILED";
  detail?: string;
}
export interface LocalTtsConfig {
  model_id?: LocalTtsModelId;
  voice?: LocalTtsVoiceId;
  speed: number;
  response_format: LocalTtsResponseFormat;
  use_gpu: boolean;
  keep_loaded_seconds: number;
  language: LocalSpeechLanguage;
}
export interface LocalTtsRuntime {
  running: boolean;
  state: LocalSpeechRuntimeState;
  active_model?: LocalTtsModelId;
  default_voice?: LocalTtsVoiceId;
  engine?: string;
  requested_device: LocalSpeechRequestedDevice;
  effective_device?: LocalSpeechEffectiveDevice;
  fallback_reason?: LocalTtsFallbackReason;
  fallback_detail?: string;
  vram_used_bytes: NonNegativeInteger;
  ram_used_bytes: NonNegativeInteger;
  keep_loaded_seconds: number;
  idle_remaining_seconds?: number;
  active_sessions: NonNegativeInteger;
}
export interface LocalTtsModel {
  id: LocalTtsModelId;
  name: string;
  engine: string;
  /**
   * @maxItems 256
   */
  languages: string[];
  language_count: number;
  license: string;
  license_url: string;
  commercial_notice?: string;
  opt_in_only?: boolean;
  disk_size_bytes: NonNegativeInteger;
  vram_estimate_bytes: NonNegativeInteger;
  ram_estimate_bytes: NonNegativeInteger;
  gpu_supported: boolean;
  streaming?: boolean;
  sample_rate?: number;
  supports_clone?: boolean;
  default_voice?: LocalTtsVoiceId;
  voice_count?: number;
  /**
   * @maxItems 256
   */
  voices?: LocalTtsVoice[];
  state: LocalSpeechModelState;
  active: boolean;
  download?: LocalSpeechDownloadProgress;
  error?: LocalSpeechError;
}
export interface LocalTtsVoice {
  id: LocalTtsVoiceId;
  name: string;
  language?: string;
  gender?: string;
  is_clone?: boolean;
}
export interface RuntimeRegistrationObserved {
  type: "runtime.registration.observed";
  protocol_version: ProtocolVersion;
  command_id: Id;
  runner_id: Id;
  connection_epoch: PositiveInteger;
  observed_count: number;
}
/**
 * The CLI credential the Daemon stores for the Agent, without its token, and the Runtime Assignment it was installed for.
 */
export interface AgentCliCredentialReport {
  /**
   * SHA-256 of the token itself, the hash TeamHub records for it.
   */
  sha256: string;
  assignment_revision: PositiveInteger;
  profile: AgentCliProfile;
}
export interface DebugInspected {
  protocol_version: ProtocolVersion;
  command_id: Id;
  tenant_id: Id;
  registration_id?: Id;
  assignment_revision?: PositiveInteger;
  runner_id: Id;
  agent_id: Id;
  connection_epoch: PositiveInteger;
  runner_revision?: PositiveInteger;
  workspace_grant_id: Id;
  execution_context_key: ExecutionContextKey;
  runtime_instance_id: ExecutionContextKey;
  view_digest?: Sha256;
  type: "executed";
  result: DebugHistoryInspectionResult;
  detached_history?: true;
  kind: "debug_history";
}
export interface DebugHistoryInspectionResult {
  status: DebugInspectionStatus;
  provider_kind: string;
  reason?: string;
  source?:
    | "codex_rollout"
    | "claude_transcript"
    | "pi_session"
    | "antigravity_transcript";
  snapshot?: DebugHistorySnapshot;
  instructions: DebugHistoryInstructions;
  /**
   * @maxItems 500
   */
  records: DebugHistoryRecord[];
  previous_cursor?: string;
}
export interface DebugHistorySnapshot {
  id: string;
  thread_id: string;
  captured_at: Timestamp;
  record_count: number;
  tail_state: "clean" | "incomplete" | "corrupt";
}
export interface DebugHistoryInstructions {
  status: "available" | "unavailable";
  source:
    | "codex_rollout"
    | "claude_transcript"
    | "pi_session"
    | "antigravity_transcript";
  reason?: string;
  /**
   * @maxItems 512
   */
  blocks: DebugHistoryInstructionBlock[];
}
export interface DebugHistoryInstructionBlock {
  record_ordinal: number;
  record_type: string;
  field: string;
  content_ordinal?: number;
  timestamp?: Timestamp;
  text: string;
}
export interface DebugHistoryRecord {
  ordinal: number;
  timestamp?: Timestamp;
  turn_id?: string;
  category:
    | "message"
    | "tool_call"
    | "tool_result"
    | "lifecycle"
    | "reasoning"
    | "usage"
    | "provider_event"
    | "compaction";
  native_type: string;
  tool_call_id?: string;
  tool_name?: string;
  role?: string;
  phase?: string;
  native_record: OpaqueObject;
  /**
   * @maxItems 1024
   */
  redacted_fields: DebugHistoryRedactedField[];
}
export interface DebugHistoryRedactedField {
  path: string;
  reason:
    | "secret"
    | "encrypted_content"
    | "reasoning_content"
    | "physical_path"
    | "omitted_too_large";
  byte_count?: number;
}
export interface LocalSkillCandidate {
  native_source?: string;
  native_enabled?: boolean;
  candidate_ref: Id;
  name: string;
  description: string;
  package_sha256: Sha256;
  file_count: number;
  size_bytes: number;
  /**
   * @maxItems 8
   */
  normalizations:
    | []
    | [string]
    | [string, string]
    | [string, string, string]
    | [string, string, string, string]
    | [string, string, string, string, string]
    | [string, string, string, string, string, string]
    | [string, string, string, string, string, string, string]
    | [string, string, string, string, string, string, string, string];
  /**
   * @maxItems 16
   */
  risk_flags:
    | []
    | [string]
    | [string, string]
    | [string, string, string]
    | [string, string, string, string]
    | [string, string, string, string, string]
    | [string, string, string, string, string, string]
    | [string, string, string, string, string, string, string]
    | [string, string, string, string, string, string, string, string]
    | [string, string, string, string, string, string, string, string, string]
    | [
        string,
        string,
        string,
        string,
        string,
        string,
        string,
        string,
        string,
        string,
      ]
    | [
        string,
        string,
        string,
        string,
        string,
        string,
        string,
        string,
        string,
        string,
        string,
      ]
    | [
        string,
        string,
        string,
        string,
        string,
        string,
        string,
        string,
        string,
        string,
        string,
        string,
      ]
    | [
        string,
        string,
        string,
        string,
        string,
        string,
        string,
        string,
        string,
        string,
        string,
        string,
        string,
      ]
    | [
        string,
        string,
        string,
        string,
        string,
        string,
        string,
        string,
        string,
        string,
        string,
        string,
        string,
        string,
      ]
    | [
        string,
        string,
        string,
        string,
        string,
        string,
        string,
        string,
        string,
        string,
        string,
        string,
        string,
        string,
        string,
      ]
    | [
        string,
        string,
        string,
        string,
        string,
        string,
        string,
        string,
        string,
        string,
        string,
        string,
        string,
        string,
        string,
        string,
      ];
  importability: "ready" | "unsupported";
  error_code?: string;
  error_detail?: string;
  manifest_excerpt?: string;
}
/**
 * The browser that browser tools of this owner's Agents drive on this Computer. It never contains any extension credential.
 */
export interface BrowserConnectionStatus {
  mode: "isolated" | "user_chrome";
  state:
    | "isolated"
    | "not_connected"
    | "connected"
    | "token_invalid"
    | "browser_unavailable"
    | "extension_unavailable"
    | "unsupported";
  platform: "darwin" | "windows" | "linux";
  browser?: "chrome";
  extension?: "playwright" | "linger";
  profile?: BrowserProfile;
  configured_at?: Timestamp;
  verified_at?: Timestamp;
  message?: string;
  pairing_supported?: boolean;
  extension_installed?: boolean;
  file_access_allowed?: boolean;
  pairing?: BrowserPairingState;
}
/**
 * Status of an in-flight asynchronous Chrome extension pairing request.
 */
export interface BrowserPairingState {
  state: "pending" | "verifying" | "failed" | "expired" | "cancelled";
  request_id?: string;
  code?: string;
  expires_at?: Timestamp;
  error_code?: string;
  message?: string;
}
/**
 * The macOS privacy permissions of this Computer. Other platforms report no subjects.
 */
export interface ComputerPermissionStatus {
  platform: "darwin" | "windows" | "linux";
  host: "desktop" | "standalone";
  /**
   * @maxItems 2
   */
  subjects:
    | []
    | [
        {
          subject: "linger" | "computer_use";
          /**
           * @maxItems 2
           */
          permissions:
            | []
            | [
                {
                  id: "screen_recording" | "accessibility";
                  state: "granted" | "denied" | "not_determined" | "unknown";
                  prompt: "available" | "settings_only";
                  relaunch_required: boolean;
                },
              ]
            | [
                {
                  id: "screen_recording" | "accessibility";
                  state: "granted" | "denied" | "not_determined" | "unknown";
                  prompt: "available" | "settings_only";
                  relaunch_required: boolean;
                },
                {
                  id: "screen_recording" | "accessibility";
                  state: "granted" | "denied" | "not_determined" | "unknown";
                  prompt: "available" | "settings_only";
                  relaunch_required: boolean;
                },
              ];
        },
      ]
    | [
        {
          subject: "linger" | "computer_use";
          /**
           * @maxItems 2
           */
          permissions:
            | []
            | [
                {
                  id: "screen_recording" | "accessibility";
                  state: "granted" | "denied" | "not_determined" | "unknown";
                  prompt: "available" | "settings_only";
                  relaunch_required: boolean;
                },
              ]
            | [
                {
                  id: "screen_recording" | "accessibility";
                  state: "granted" | "denied" | "not_determined" | "unknown";
                  prompt: "available" | "settings_only";
                  relaunch_required: boolean;
                },
                {
                  id: "screen_recording" | "accessibility";
                  state: "granted" | "denied" | "not_determined" | "unknown";
                  prompt: "available" | "settings_only";
                  relaunch_required: boolean;
                },
              ];
        },
        {
          subject: "linger" | "computer_use";
          /**
           * @maxItems 2
           */
          permissions:
            | []
            | [
                {
                  id: "screen_recording" | "accessibility";
                  state: "granted" | "denied" | "not_determined" | "unknown";
                  prompt: "available" | "settings_only";
                  relaunch_required: boolean;
                },
              ]
            | [
                {
                  id: "screen_recording" | "accessibility";
                  state: "granted" | "denied" | "not_determined" | "unknown";
                  prompt: "available" | "settings_only";
                  relaunch_required: boolean;
                },
                {
                  id: "screen_recording" | "accessibility";
                  state: "granted" | "denied" | "not_determined" | "unknown";
                  prompt: "available" | "settings_only";
                  relaunch_required: boolean;
                },
              ];
        },
      ];
}
export interface LocalModelActionRefusal {
  code: LocalModelActionRefusalCode;
  /**
   * Diagnostic text for display; never matched on.
   */
  detail?: string;
  /**
   * A place a model can live: gpu:<index>, system (RAM beside GPUs) or unified (RAM of a GPU-less or Apple silicon host).
   */
  pool?: string;
  /**
   * With LOAD_NO_ROOM, MEMORY_INSUFFICIENT or DISK_INSUFFICIENT.
   */
  need_bytes?: number;
  /**
   * With LOAD_NO_ROOM, MEMORY_INSUFFICIENT or DISK_INSUFFICIENT.
   */
  free_bytes?: number;
  /**
   * With LOAD_NO_ROOM. Sent only when runner.welcome service_features names local_models_admission_v2.
   */
  shortfall_bytes?: number;
  /**
   * With LOAD_NO_ROOM. Sent only when runner.welcome service_features names local_models_admission_v2.
   */
  can_force?: boolean;
}
export interface LocalModelsKitActionRefusal {
  code: LocalModelsKitActionRefusalCode;
  /**
   * Diagnostic text for display; never matched on.
   */
  detail?: string;
}
export interface LocalSpeechActionRefusal {
  code: LocalSpeechActionRefusalCode;
  detail?: string;
}
export interface LocalAsrTranscribeSegment {
  start: number;
  end: number;
  text: string;
}
export interface LocalTtsActionRefusal {
  code: LocalTtsActionRefusalCode;
  detail?: string;
}
export interface LocalModelCustomSearchResult {
  query: string;
  hub: "all" | "huggingface" | "modelscope";
  format: "compatible" | "gguf" | "mlx" | "all";
  platform: "linux" | "darwin" | "windows";
  arch: "x86_64" | "arm64";
  /**
   * @maxItems 8
   */
  supported_formats:
    | []
    | [LocalModelFormat]
    | [LocalModelFormat, LocalModelFormat]
    | [LocalModelFormat, LocalModelFormat, LocalModelFormat]
    | [LocalModelFormat, LocalModelFormat, LocalModelFormat, LocalModelFormat]
    | [
        LocalModelFormat,
        LocalModelFormat,
        LocalModelFormat,
        LocalModelFormat,
        LocalModelFormat,
      ]
    | [
        LocalModelFormat,
        LocalModelFormat,
        LocalModelFormat,
        LocalModelFormat,
        LocalModelFormat,
        LocalModelFormat,
      ]
    | [
        LocalModelFormat,
        LocalModelFormat,
        LocalModelFormat,
        LocalModelFormat,
        LocalModelFormat,
        LocalModelFormat,
        LocalModelFormat,
      ]
    | [
        LocalModelFormat,
        LocalModelFormat,
        LocalModelFormat,
        LocalModelFormat,
        LocalModelFormat,
        LocalModelFormat,
        LocalModelFormat,
        LocalModelFormat,
      ];
  /**
   * @maxItems 100
   */
  results: LocalModelCustomSearchResultItem[];
  /**
   * @maxItems 20
   */
  warnings:
    | []
    | [LocalModelCustomSearchWarning]
    | [LocalModelCustomSearchWarning, LocalModelCustomSearchWarning]
    | [
        LocalModelCustomSearchWarning,
        LocalModelCustomSearchWarning,
        LocalModelCustomSearchWarning,
      ]
    | [
        LocalModelCustomSearchWarning,
        LocalModelCustomSearchWarning,
        LocalModelCustomSearchWarning,
        LocalModelCustomSearchWarning,
      ]
    | [
        LocalModelCustomSearchWarning,
        LocalModelCustomSearchWarning,
        LocalModelCustomSearchWarning,
        LocalModelCustomSearchWarning,
        LocalModelCustomSearchWarning,
      ]
    | [
        LocalModelCustomSearchWarning,
        LocalModelCustomSearchWarning,
        LocalModelCustomSearchWarning,
        LocalModelCustomSearchWarning,
        LocalModelCustomSearchWarning,
        LocalModelCustomSearchWarning,
      ]
    | [
        LocalModelCustomSearchWarning,
        LocalModelCustomSearchWarning,
        LocalModelCustomSearchWarning,
        LocalModelCustomSearchWarning,
        LocalModelCustomSearchWarning,
        LocalModelCustomSearchWarning,
        LocalModelCustomSearchWarning,
      ]
    | [
        LocalModelCustomSearchWarning,
        LocalModelCustomSearchWarning,
        LocalModelCustomSearchWarning,
        LocalModelCustomSearchWarning,
        LocalModelCustomSearchWarning,
        LocalModelCustomSearchWarning,
        LocalModelCustomSearchWarning,
        LocalModelCustomSearchWarning,
      ]
    | [
        LocalModelCustomSearchWarning,
        LocalModelCustomSearchWarning,
        LocalModelCustomSearchWarning,
        LocalModelCustomSearchWarning,
        LocalModelCustomSearchWarning,
        LocalModelCustomSearchWarning,
        LocalModelCustomSearchWarning,
        LocalModelCustomSearchWarning,
        LocalModelCustomSearchWarning,
      ]
    | [
        LocalModelCustomSearchWarning,
        LocalModelCustomSearchWarning,
        LocalModelCustomSearchWarning,
        LocalModelCustomSearchWarning,
        LocalModelCustomSearchWarning,
        LocalModelCustomSearchWarning,
        LocalModelCustomSearchWarning,
        LocalModelCustomSearchWarning,
        LocalModelCustomSearchWarning,
        LocalModelCustomSearchWarning,
      ]
    | [
        LocalModelCustomSearchWarning,
        LocalModelCustomSearchWarning,
        LocalModelCustomSearchWarning,
        LocalModelCustomSearchWarning,
        LocalModelCustomSearchWarning,
        LocalModelCustomSearchWarning,
        LocalModelCustomSearchWarning,
        LocalModelCustomSearchWarning,
        LocalModelCustomSearchWarning,
        LocalModelCustomSearchWarning,
        LocalModelCustomSearchWarning,
      ]
    | [
        LocalModelCustomSearchWarning,
        LocalModelCustomSearchWarning,
        LocalModelCustomSearchWarning,
        LocalModelCustomSearchWarning,
        LocalModelCustomSearchWarning,
        LocalModelCustomSearchWarning,
        LocalModelCustomSearchWarning,
        LocalModelCustomSearchWarning,
        LocalModelCustomSearchWarning,
        LocalModelCustomSearchWarning,
        LocalModelCustomSearchWarning,
        LocalModelCustomSearchWarning,
      ]
    | [
        LocalModelCustomSearchWarning,
        LocalModelCustomSearchWarning,
        LocalModelCustomSearchWarning,
        LocalModelCustomSearchWarning,
        LocalModelCustomSearchWarning,
        LocalModelCustomSearchWarning,
        LocalModelCustomSearchWarning,
        LocalModelCustomSearchWarning,
        LocalModelCustomSearchWarning,
        LocalModelCustomSearchWarning,
        LocalModelCustomSearchWarning,
        LocalModelCustomSearchWarning,
        LocalModelCustomSearchWarning,
      ]
    | [
        LocalModelCustomSearchWarning,
        LocalModelCustomSearchWarning,
        LocalModelCustomSearchWarning,
        LocalModelCustomSearchWarning,
        LocalModelCustomSearchWarning,
        LocalModelCustomSearchWarning,
        LocalModelCustomSearchWarning,
        LocalModelCustomSearchWarning,
        LocalModelCustomSearchWarning,
        LocalModelCustomSearchWarning,
        LocalModelCustomSearchWarning,
        LocalModelCustomSearchWarning,
        LocalModelCustomSearchWarning,
        LocalModelCustomSearchWarning,
      ]
    | [
        LocalModelCustomSearchWarning,
        LocalModelCustomSearchWarning,
        LocalModelCustomSearchWarning,
        LocalModelCustomSearchWarning,
        LocalModelCustomSearchWarning,
        LocalModelCustomSearchWarning,
        LocalModelCustomSearchWarning,
        LocalModelCustomSearchWarning,
        LocalModelCustomSearchWarning,
        LocalModelCustomSearchWarning,
        LocalModelCustomSearchWarning,
        LocalModelCustomSearchWarning,
        LocalModelCustomSearchWarning,
        LocalModelCustomSearchWarning,
        LocalModelCustomSearchWarning,
      ]
    | [
        LocalModelCustomSearchWarning,
        LocalModelCustomSearchWarning,
        LocalModelCustomSearchWarning,
        LocalModelCustomSearchWarning,
        LocalModelCustomSearchWarning,
        LocalModelCustomSearchWarning,
        LocalModelCustomSearchWarning,
        LocalModelCustomSearchWarning,
        LocalModelCustomSearchWarning,
        LocalModelCustomSearchWarning,
        LocalModelCustomSearchWarning,
        LocalModelCustomSearchWarning,
        LocalModelCustomSearchWarning,
        LocalModelCustomSearchWarning,
        LocalModelCustomSearchWarning,
        LocalModelCustomSearchWarning,
      ]
    | [
        LocalModelCustomSearchWarning,
        LocalModelCustomSearchWarning,
        LocalModelCustomSearchWarning,
        LocalModelCustomSearchWarning,
        LocalModelCustomSearchWarning,
        LocalModelCustomSearchWarning,
        LocalModelCustomSearchWarning,
        LocalModelCustomSearchWarning,
        LocalModelCustomSearchWarning,
        LocalModelCustomSearchWarning,
        LocalModelCustomSearchWarning,
        LocalModelCustomSearchWarning,
        LocalModelCustomSearchWarning,
        LocalModelCustomSearchWarning,
        LocalModelCustomSearchWarning,
        LocalModelCustomSearchWarning,
        LocalModelCustomSearchWarning,
      ]
    | [
        LocalModelCustomSearchWarning,
        LocalModelCustomSearchWarning,
        LocalModelCustomSearchWarning,
        LocalModelCustomSearchWarning,
        LocalModelCustomSearchWarning,
        LocalModelCustomSearchWarning,
        LocalModelCustomSearchWarning,
        LocalModelCustomSearchWarning,
        LocalModelCustomSearchWarning,
        LocalModelCustomSearchWarning,
        LocalModelCustomSearchWarning,
        LocalModelCustomSearchWarning,
        LocalModelCustomSearchWarning,
        LocalModelCustomSearchWarning,
        LocalModelCustomSearchWarning,
        LocalModelCustomSearchWarning,
        LocalModelCustomSearchWarning,
        LocalModelCustomSearchWarning,
      ]
    | [
        LocalModelCustomSearchWarning,
        LocalModelCustomSearchWarning,
        LocalModelCustomSearchWarning,
        LocalModelCustomSearchWarning,
        LocalModelCustomSearchWarning,
        LocalModelCustomSearchWarning,
        LocalModelCustomSearchWarning,
        LocalModelCustomSearchWarning,
        LocalModelCustomSearchWarning,
        LocalModelCustomSearchWarning,
        LocalModelCustomSearchWarning,
        LocalModelCustomSearchWarning,
        LocalModelCustomSearchWarning,
        LocalModelCustomSearchWarning,
        LocalModelCustomSearchWarning,
        LocalModelCustomSearchWarning,
        LocalModelCustomSearchWarning,
        LocalModelCustomSearchWarning,
        LocalModelCustomSearchWarning,
      ]
    | [
        LocalModelCustomSearchWarning,
        LocalModelCustomSearchWarning,
        LocalModelCustomSearchWarning,
        LocalModelCustomSearchWarning,
        LocalModelCustomSearchWarning,
        LocalModelCustomSearchWarning,
        LocalModelCustomSearchWarning,
        LocalModelCustomSearchWarning,
        LocalModelCustomSearchWarning,
        LocalModelCustomSearchWarning,
        LocalModelCustomSearchWarning,
        LocalModelCustomSearchWarning,
        LocalModelCustomSearchWarning,
        LocalModelCustomSearchWarning,
        LocalModelCustomSearchWarning,
        LocalModelCustomSearchWarning,
        LocalModelCustomSearchWarning,
        LocalModelCustomSearchWarning,
        LocalModelCustomSearchWarning,
        LocalModelCustomSearchWarning,
      ];
}
export interface LocalModelCustomSearchResultItem {
  hub: LocalModelCustomHub;
  repo_id: string;
  url: string;
  title: string;
  owner: string;
  format: LocalModelCustomRepoFormat;
  family?: LocalModelFamily;
  architecture?: string;
  parameter_billions?: number;
  context_tokens?: NonNegativeInteger;
  downloads: NonNegativeInteger;
  likes: NonNegativeInteger;
  updated_at?: string;
  description?: string;
  license?: string;
  gated: boolean;
  compatible: boolean;
  incompatibility_code?: string;
  quant_count?: NonNegativeInteger;
  default_quant?: LocalModelCustomDefaultQuant;
}
export interface LocalModelCustomDefaultQuant {
  id: string;
  label: string;
  size_bytes: NonNegativeInteger;
}
export interface LocalModelCustomSearchWarning {
  hub: LocalModelCustomHub;
  code: string;
  detail?: string;
}
export interface LocalModelCustomProbeResult {
  outcome: "ready" | "gated" | "incompatible" | "not_found";
  repo?: LocalModelCustomProbeRepo;
  metadata_complete?: boolean;
  metadata_note?: string;
  gguf_meta?: LocalModelCustomGgufMeta;
  host?: LocalModelCustomProbeHost;
  /**
   * @maxItems 32
   */
  mmproj_candidates?: LocalModelCustomMmprojCandidate[];
  recommended_variant_id?: string;
  selected_quant_id?: string;
  /**
   * @maxItems 128
   */
  quant_variants?: LocalModelCustomQuantVariant[];
  hub_http_status?: number;
  token_provided?: boolean;
  access_reason?: "gated" | "not_found_or_private";
  reason?: "raw_safetensors" | "mlx_unsupported" | "no_runnable_files";
  suggested_search_query?: string;
  hub?: LocalModelCustomHub;
  repo_id?: string;
}
export interface LocalModelCustomProbeRepo {
  hub: LocalModelCustomHub;
  repo_id: string;
  revision?: string;
  url: string;
  title?: string;
  owner?: string;
  format?: LocalModelCustomRepoFormat;
  family?: LocalModelFamily;
  license?: string;
  gated?: boolean;
}
export interface LocalModelCustomGgufMeta {
  architecture?: string;
  n_ctx_train?: NonNegativeInteger;
  n_layer?: NonNegativeInteger;
  moe?: boolean;
  has_chat_template?: boolean;
}
export interface LocalModelCustomProbeHost {
  platform: "linux" | "darwin" | "windows";
  arch: "x86_64" | "arm64";
  /**
   * @maxItems 8
   */
  supported_formats:
    | []
    | [LocalModelFormat]
    | [LocalModelFormat, LocalModelFormat]
    | [LocalModelFormat, LocalModelFormat, LocalModelFormat]
    | [LocalModelFormat, LocalModelFormat, LocalModelFormat, LocalModelFormat]
    | [
        LocalModelFormat,
        LocalModelFormat,
        LocalModelFormat,
        LocalModelFormat,
        LocalModelFormat,
      ]
    | [
        LocalModelFormat,
        LocalModelFormat,
        LocalModelFormat,
        LocalModelFormat,
        LocalModelFormat,
        LocalModelFormat,
      ]
    | [
        LocalModelFormat,
        LocalModelFormat,
        LocalModelFormat,
        LocalModelFormat,
        LocalModelFormat,
        LocalModelFormat,
        LocalModelFormat,
      ]
    | [
        LocalModelFormat,
        LocalModelFormat,
        LocalModelFormat,
        LocalModelFormat,
        LocalModelFormat,
        LocalModelFormat,
        LocalModelFormat,
        LocalModelFormat,
      ];
  disk_free_bytes: NonNegativeInteger;
  target_pool?: LocalModelPoolId;
  pool_total_bytes?: NonNegativeInteger;
  pool_soft_budget_bytes?: NonNegativeInteger;
  pool_hard_ceiling_bytes?: NonNegativeInteger;
  engine_download_bytes?: NonNegativeInteger;
}
export interface LocalModelCustomMmprojCandidate {
  path: string;
  size_bytes: NonNegativeInteger;
  sha256?: string;
  recommended: boolean;
}
export interface LocalModelCustomQuantVariant {
  id: string;
  custom_model_id: LocalModelId;
  label: string;
  quant: string;
  bits_per_weight?: number;
  sharded: boolean;
  shard_count: PositiveInteger;
  /**
   * @maxItems 256
   */
  files: LocalModelCustomQuantFile[];
  weights_bytes: NonNegativeInteger;
  mmproj_file?: string;
  mmproj_bytes: NonNegativeInteger;
  total_download_bytes: NonNegativeInteger;
  disk_required_bytes: NonNegativeInteger;
  disk_ok: boolean;
  estimated_memory_bytes: NonNegativeInteger;
  memory_estimate_basis: "gguf_header" | "rough_1.2x_plus_0.8gb";
  memory_status: "comfortable" | "tight" | "exceeds";
  already_installed: boolean;
}
export interface LocalModelCustomQuantFile {
  path: string;
  size_bytes: NonNegativeInteger;
  sha256?: string;
  revision?: string;
}
export interface ModelSourceStatus {
  mode: "local" | "subscription" | "byok";
  /**
   * Active runtime for the model source; "antigravity" is sent only after a runner.welcome whose service_features names antigravity_model_source.
   */
  runtime: "claude" | "codex" | "pi" | "antigravity";
  /**
   * After apply, the model the Computer's Agents run: the target model when the active Runtime offers it, else that Runtime's default.
   */
  runtime_model: string;
  /**
   * After apply, the reasoning effort runtime_model needs; absent when it offers none.
   */
  reasoning_effort?: string;
  gateway_url?: string;
  /**
   * True when the Computer connects BYOK and local models directly to built-in Pi without a separate gateway, keeping external subscription Runtimes isolated.
   */
  direct_pi?: boolean;
  byok: ByokSummary;
}
/**
 * path and endpoint are sent only to an Agent Service that declares byok_endpoint, and are omitted when empty: a configured summary without them appends nothing there. concurrency is sent only to an Agent Service that declares byok_concurrency.
 */
export interface ByokSummary {
  configured: boolean;
  protocol?: ByokProtocol;
  base_url?: string;
  path?: ByokUrlPath;
  endpoint?: ByokUrlPath;
  model_id?: string;
  context_window?: number;
  /**
   * Explicit maximum concurrent model requests; sent only to an Agent Service that declares byok_concurrency.
   */
  concurrency?: number;
  key_saved: boolean;
}
export interface ByokTestResult {
  ok: boolean;
  protocol: ByokProtocol;
  url: string;
  model_id: string;
  context_window: number;
}
export interface ByokModelList {
  url: string;
  /**
   * @maxItems 1000
   */
  models: {
    id: string;
    name?: string;
    context_window?: number;
  }[];
}
export interface DownloadSourceState {
  preference: "auto" | "cn" | "global";
  effective_region?: "cn" | "global";
  method?: "env" | "user" | "probe" | "fallback";
  resolved_at?: Timestamp;
  env_forced: boolean;
}
export interface RuntimeSetupStatus {
  runtime: "codex" | "claude" | "antigravity";
  phase:
    | "idle"
    | "installing"
    | "installed"
    | "awaiting_oauth"
    | "completing"
    | "ready"
    | "failed";
  auth_url?: string;
  user_code?: string;
  accepts_code?: boolean;
  progress?: RuntimeSetupProgress;
  error?: AgentRunnerError;
}
export interface RuntimeSetupProgress {
  completed: number;
  total?: number;
}
export interface NativeResumeMeasurement {
  duration_ms: NonNegativeInteger;
  result: "success" | "error" | "canceled";
}
export interface ProviderPrepared {
  type: "prepared";
  command_id: Id;
  runner_id: Id;
  prepare_id: Id;
  execution_context_key: ExecutionContextKey;
  outcome: "ready" | "already_ready" | "not_eligible" | "failed" | "canceled";
  reason?: string;
  duration_ms: NonNegativeInteger;
  target: "provider";
}
export interface SessionCompacted {
  type: "executed";
  command_id: Id;
  runner_id: Id;
  compact_id: Id;
  execution_context_key: ExecutionContextKey;
  outcome:
    | "compacted"
    | "nothing_to_compact"
    | "no_process"
    | "canceled"
    | "failed";
  pre_tokens?: NonNegativeInteger;
  /**
   * Primary session model identifier reported during compaction. Sent only after a runner.welcome whose service_features names session_compact_usage.
   */
  model?: string;
  usage?: RunTokenCounts;
  /**
   * Per-model token counts consumed during compaction, where input excludes cache_read and cache_write. Sent only after a runner.welcome whose service_features names session_compact_usage.
   *
   * @minItems 1
   * @maxItems 32
   */
  usage_entries?: [SessionCompactedUsageEntry, ...SessionCompactedUsageEntry[]];
  reason?: string;
  duration_ms: NonNegativeInteger;
  kind: "session_compact";
}
/**
 * Token counts consumed during compaction, where input excludes cache_read and cache_write. Sent only after a runner.welcome whose service_features names session_compact_usage.
 */
export interface RunTokenCounts {
  input: NonNegativeInteger;
  cache_read: NonNegativeInteger;
  cache_write: NonNegativeInteger;
  output: NonNegativeInteger;
  reasoning?: NonNegativeInteger;
}
export interface SessionCompactedUsageEntry {
  model: string;
  input: NonNegativeInteger;
  cache_read: NonNegativeInteger;
  cache_write: NonNegativeInteger;
  output: NonNegativeInteger;
  reasoning?: NonNegativeInteger;
}
/**
 * Advisory streamed text chunk emitted during one model_invoke with stream_deltas=true. Sent only after a runner.welcome whose service_features names model_invoke_delta; a chunk nobody waits for is ignored.
 */
export interface ModelInvokeDelta {
  type: "model_invoke.delta";
  command_id: Id;
  runner_id: Id;
  invoke_id: Id;
  seq: NonNegativeInteger;
  delta: string;
}
/**
 * Advisory outcome of one model.invoke. An outcome nobody waits for is ignored.
 */
export interface ModelInvoked {
  type: "executed";
  command_id: Id;
  runner_id: Id;
  invoke_id: Id;
  /**
   * context_too_long and unsupported are sent only after a runner.welcome whose service_features names model_invoke_outcomes (otherwise downgraded to failed and runtime_unavailable); rate_limited is sent only after a runner.welcome whose service_features names byok_concurrency (otherwise downgraded to failed).
   */
  outcome:
    | "completed"
    | "timed_out"
    | "output_limited"
    | "canceled"
    | "unavailable"
    | "runtime_unavailable"
    | "auth_required"
    | "runtime_incompatible"
    | "context_too_long"
    | "unsupported"
    | "rate_limited"
    | "failed";
  /**
   * The reply of a completed call. For a session call that timed_out, was output_limited or canceled, what the model had streamed so far, when anything.
   */
  text?: string;
  /**
   * @maxItems 256
   */
  workspace_files?: ModelInvokeFile[];
  model?: string;
  runtime_version?: string;
  /**
   * True when the Runtime executed this call inside a resident stateful session for the requested session_key and retained that session for follow-up turns. Sent only after a runner.welcome whose service_features names model_invoke_delta.
   */
  stateful_session?: boolean;
  /**
   * Opaque identifier of the live retained resident session instance when stateful_session is true. Sent only after a runner.welcome whose service_features names model_invoke_delta.
   */
  session_instance_id?: string;
  /**
   * True on a failed outcome when expected_session_instance_id did not match a live retained resident session on the Computer, instructing the caller to re-seed with full history. Sent only after a runner.welcome whose service_features names model_invoke_delta.
   */
  session_mismatch?: boolean;
  /**
   * Token counts reported for the call across any outcome that produced usage. When input_includes_cached is true (or on codex/antigravity), input_tokens includes cached_input_tokens and cache_write_input_tokens; when input_includes_cached is absent on claude/pi, input_tokens comes from an older Daemon where cached tokens were excluded. output_tokens includes reasoning_tokens when present. Optional fields input_includes_cached, cache_write_input_tokens, and reasoning_tokens are sent only after a runner.welcome whose service_features names model_invoke_usage_details.
   */
  usage?: {
    input_tokens: NonNegativeInteger;
    cached_input_tokens: NonNegativeInteger;
    cache_write_input_tokens?: NonNegativeInteger;
    input_includes_cached?: boolean;
    output_tokens: NonNegativeInteger;
    reasoning_tokens?: NonNegativeInteger;
  };
  reason?: string;
  duration_ms: NonNegativeInteger;
  kind: "model_invoke";
}
export interface RunPlanStep {
  content: string;
  status: "pending" | "in_progress" | "completed" | "canceled";
}
export interface RunActivityContentBlock {
  format: "text" | "code" | "json";
  label?: string;
  content: string;
}
export interface RunActivityProgress {
  done?: NonNegativeInteger;
  total?: NonNegativeInteger;
  cached?: NonNegativeInteger;
  percent?: number;
}
export interface RunTokenCounts1 {
  input: NonNegativeInteger;
  cache_read: NonNegativeInteger;
  cache_write: NonNegativeInteger;
  output: NonNegativeInteger;
  reasoning?: NonNegativeInteger;
}
export interface RunResult {
  type: "run";
  final_response: string;
  session: OpaqueObject;
  native_resume?: NativeResumeMeasurement;
  prepare_native_resume?: NativeResumeMeasurement;
  usage?: RunUsage;
}
export interface RuntimeExecutionFailure {
  code:
    | "session_not_found"
    | "protocol_incompatible"
    | "authentication_required"
    | "byok_authentication_failed"
    | "network_error"
    | "rate_limited"
    | "model_unavailable"
    | "model_not_offered"
    | "local_model_unavailable"
    | "model_gateway_unavailable"
    | "context_too_long"
    | "model_service_error"
    | "timeout"
    | "execution_failed";
  runtime_type: "codex" | "claude" | "pi" | "antigravity";
  runtime_version?: string;
  detail?: string;
}
export interface RuntimeFailureDiagnostics {
  exitCode?: number;
  signal?: string;
  code?: string;
  statusCode?: number;
}
export interface ComputerToolResult {
  type: "executed";
  protocol_version: ProtocolVersion;
  command_id: Id;
  runner_id: Id;
  connection_epoch: PositiveInteger;
  tenant_id: Id;
  owner_actor_id: Id;
  agent_id: Id;
  result: OpaqueObject;
  kind: "computer_tool";
}
