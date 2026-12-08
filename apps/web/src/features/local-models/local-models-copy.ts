import {
  minNvidiaDriverForCuda,
  nvidiaGpuFamilyKeyForComputeCapability,
  type NvidiaGpuFamilyKey,
} from "@linger/service-kit/nvidia-driver";
import type { components } from "@linger/wire-contracts/teamhub-public/types";

import type { Translate } from "@/i18n/language";
import type { Message } from "@/i18n/messages";

import { engineBadgeCopy } from "./local-model-engine";
import { localModelsMessages as m } from "./local-models.messages";
import {
  formatGigabytes,
  joinList,
  loadNoRoomShortfallBytes,
  postureSummary,
  type HostBlockerReason,
  type LocalModelRefusalDetails,
} from "./local-models-rules";

type Schemas = components["schemas"];

/**
 * Every code the Local models page shows, as the message that words it. The
 * page branches on codes only; diagnostic `detail` text from the Computer is
 * shown only where the contract explicitly exposes it for the owner (BYOK
 * endpoint refusals and local BYOK gateway failures). Typing each map by its
 * generated code set makes a new code a type error here until it has copy.
 */

const actionRefusals: Record<
  Schemas["LocalModelsErrorCode"],
  Message<string>
> = {
  AGENT_HAS_ACTIVE_RUNS: m.refusalAgentHasActiveRuns,
  ENGINE_UPGRADE_UNSUPPORTED: m.refusalEngineUpgradeUnsupported,
  LOCAL_COMPUTER_OFFLINE: m.refusalOffline,
  LOCAL_MODEL_ACTION_FAILED: m.refusalActionFailed,
  LOCAL_MODEL_ACTION_UNCONFIRMED: m.refusalUnconfirmed,
  LOCAL_MODEL_ACTION_FORBIDDEN: m.refusalForbidden,
  LOCAL_MODEL_DISK_INSUFFICIENT: m.refusalDiskInsufficient,
  LOCAL_MODEL_DRIVER_UPDATE_REQUIRED: m.refusalDriverUpdateRequired,
  LOCAL_MODEL_GPU_ARCH_UNSUPPORTED: m.refusalGpuArchUnsupported,
  LOCAL_MODEL_GPU_UNSUPPORTED: m.refusalGpuUnsupported,
  LOCAL_MODEL_INVALID_STATE: m.refusalInvalidState,
  LOCAL_MODEL_JOB_RUNNING: m.refusalJobRunning,
  LOCAL_MODEL_MEMORY_INSUFFICIENT: m.refusalMemoryInsufficient,
  LOCAL_MODEL_NO_ROOM: m.refusalNoRoom,
  LOCAL_MODEL_PLATFORM_UNSUPPORTED: m.refusalPlatformUnsupported,
  LOCAL_MODEL_RUNTIME_DEPENDENCY_MISSING: m.refusalRuntimeDependencyMissing,
  LOCAL_MODEL_UNKNOWN: m.refusalModelUnknown,
  LOCAL_MODELS_SERVICE_UNAVAILABLE: m.refusalServiceUnavailable,
  LOCAL_MODELS_UNAVAILABLE: m.refusalToolsUnavailable,
  MODEL_BUSY: m.refusalModelBusy,
};

/** Why an action or a read failed: a TeamHub error code, or anything else. */
export function actionErrorCopy(
  code: string | undefined,
  t: Translate,
  detail?: string,
) {
  if (code === "LOCAL_COMPUTER_NOT_FOUND") {
    return t(m.refusalComputerNotFound);
  }
  const trimmedDetail = detail?.trim();
  if (code === "LOCAL_MODEL_INVALID_STATE" && trimmedDetail) {
    return trimmedDetail;
  }
  return t(
    code && Object.hasOwn(actionRefusals, code)
      ? actionRefusals[code as keyof typeof actionRefusals]
      : m.somethingWentWrong,
  );
}

const modelErrors: Record<Schemas["LocalModelErrorCode"], Message<string>> = {
  CANCELLED: m.errorCancelled,
  CHECKSUM_MISMATCH: m.errorChecksumMismatch,
  DISK_INSUFFICIENT: m.errorDiskInsufficient,
  DOWNLOAD_FAILED: m.errorDownloadFailed,
  DRIVER_UPDATE_REQUIRED: m.errorDriverUpdateRequired,
  ENGINE_START_FAILED: m.errorEngineStartFailed,
  GATEWAY_REGISTRATION_FAILED: m.errorGatewayRegistrationFailed,
  GPU_ARCH_UNSUPPORTED: m.errorGpuArchUnsupported,
  GPU_UNSUPPORTED: m.errorGpuUnsupported,
  HEALTH_CHECK_FAILED: m.errorHealthCheckFailed,
  INVALID_STATE: m.errorInvalidState,
  JOB_RUNNING: m.errorJobRunning,
  LOAD_NO_ROOM: m.errorLoadNoRoom,
  MEMORY_INSUFFICIENT: m.errorMemoryInsufficient,
  MODEL_FILES_MISSING: m.errorModelFilesMissing,
  MODEL_UNKNOWN: m.errorModelUnknown,
  NETWORK_UNAVAILABLE: m.errorNetworkUnavailable,
  OUT_OF_MEMORY: m.errorOutOfMemory,
  PLATFORM_UNSUPPORTED: m.refusalPlatformUnsupported,
  RUNTIME_DEPENDENCY_MISSING: m.errorRuntimeDependencyMissing,
  UNKNOWN_ERROR: m.errorUnknownError,
};

const modelErrorCauses = {
  GATEWAY_HOME_NOT_PRIVATE: {
    withPath: m.errorGatewayHomeNotPrivatePath,
    withoutPath: m.errorGatewayHomeNotPrivate,
  },
} satisfies Record<
  NonNullable<Schemas["LocalModelError"]["cause"]>,
  { withPath: Message; withoutPath: Message }
>;

/** Whether an async model error code represents a memory headroom load failure. */
export function isMemoryLoadErrorCode(
  code: Schemas["LocalModelError"]["code"] | undefined,
): boolean {
  return code === "LOAD_NO_ROOM" || code === "MEMORY_INSUFFICIENT";
}

function formatLoadShortfallCopy(
  input: LocalModelRefusalDetails | undefined,
  t: Translate,
): string | undefined {
  const shortfall = loadNoRoomShortfallBytes(input);
  if (shortfall === undefined) return undefined;
  if (input?.freeBytes !== undefined && input.needBytes !== undefined) {
    return t(m.errorLoadNoRoomShortfall, {
      free: formatGigabytes(input.freeBytes, t),
      need: formatGigabytes(input.needBytes, t),
      shortfall: formatGigabytes(shortfall, t),
    });
  }
  return t(m.errorLoadNoRoomShortfallOnly, {
    shortfall: formatGigabytes(shortfall, t),
  });
}

/**
 * Why the last load or download of a model failed. A cause names the fix;
 * its path reaches only the Computer's owner.
 */
export function modelErrorCopy(
  error: Schemas["LocalModelError"],
  t: Translate,
) {
  if (error.cause && Object.hasOwn(modelErrorCauses, error.cause)) {
    const cause = modelErrorCauses[error.cause];
    return error.path
      ? t(cause.withPath, { path: error.path })
      : t(cause.withoutPath);
  }
  if (error.code === "INVALID_STATE" && error.detail?.trim()) {
    return error.detail.trim();
  }
  if (isMemoryLoadErrorCode(error.code)) {
    const shortfallCopy = formatLoadShortfallCopy(
      {
        freeBytes: error.free_bytes,
        needBytes: error.need_bytes,
        shortfallBytes: error.shortfall_bytes,
      },
      t,
    );
    if (shortfallCopy) return shortfallCopy;
  }
  return t(
    Object.hasOwn(modelErrors, error.code)
      ? modelErrors[error.code]
      : m.errorUnknownError,
  );
}

/** Exact shortfall copy for a 409 LOCAL_MODEL_NO_ROOM action refusal. */
export function loadNoRoomRefusalCopy(
  refusal: LocalModelRefusalDetails | undefined,
  t: Translate,
): string {
  return formatLoadShortfallCopy(refusal, t) ?? t(m.refusalNoRoom);
}

/** Exact shortfall copy for a 409 LOCAL_MODEL_MEMORY_INSUFFICIENT action refusal. */
export function memoryInsufficientRefusalCopy(
  refusal: LocalModelRefusalDetails | undefined,
  t: Translate,
): string {
  return formatLoadShortfallCopy(refusal, t) ?? t(m.refusalMemoryInsufficient);
}

/** Expanded details explanation for a loaded model running in low-memory mode. */
export function degradedDetailCopy(
  model: Schemas["LocalModel"],
  t: Translate,
): string | undefined {
  if (model.state !== "loaded" || !model.degraded) return undefined;
  if (model.effective_posture && model.requested_posture) {
    return t(m.degradedPostureDetail, {
      effective: postureSummary(model.effective_posture, t),
      requested: postureSummary(model.requested_posture, t),
    });
  }
  return t(m.degradedPostureDetailSimple);
}

/** Subtle status-line indicator and details explanation for tight memory pressure. */
export function pressureWarningCopy(
  warning: Schemas["LocalModelPressureWarning"] | undefined,
  t: Translate,
): { detail: string; label: string } | undefined {
  if (!warning) return undefined;
  return {
    detail: t(
      warning.level === "high" ? m.tightMemoryHighDetail : m.tightMemoryDetail,
    ),
    label: t(m.tightMemoryIndicator),
  };
}

const notes = {
  NO_ROOM_TO_LOAD: m.noteNoRoomToLoad,
} satisfies Record<Schemas["LocalModelNote"]["code"], Message>;

/** Why a finished download did not load by itself; `place` names its memory. */
export function modelNoteCopy(
  code: Schemas["LocalModelNote"]["code"],
  place: string | undefined,
  t: Translate,
) {
  if (!Object.hasOwn(notes, code)) return t(m.somethingWentWrong);
  return t(notes[code], { place: place ?? t(m.placeMemory) });
}

type MemoryShortfallSource = Pick<
  Schemas["LocalModel"],
  "availability" | "memory_bytes"
>;

function memoryShortfallNeedBytes(
  model: MemoryShortfallSource,
): number | undefined {
  const reason = model.availability.reason;
  if (
    reason?.code === "MEMORY_INSUFFICIENT" &&
    reason.need_bytes !== undefined
  ) {
    return reason.need_bytes;
  }
  return model.memory_bytes > 0 ? model.memory_bytes : undefined;
}

type MemoryNeedMessage = Message<`${string}{need}${string}`>;
type MemorySizesMessage = Message<`${string}{need}${string}{have}${string}`>;

interface MemoryShortfallDetailMessages {
  memory: Message<string>;
  memoryNeedOnly: MemoryNeedMessage;
  memorySizes: MemorySizesMessage;
  ram: Message<string>;
  ramSizes: MemorySizesMessage;
  vram: Message<string>;
  vramSizes: MemorySizesMessage;
}

const standbyShortfallDetailMessages: MemoryShortfallDetailMessages = {
  memory: m.standbyShortfallMemory,
  memoryNeedOnly: m.standbyShortfallMemoryNeedOnly,
  memorySizes: m.standbyShortfallMemorySizes,
  ram: m.standbyShortfallRam,
  ramSizes: m.standbyShortfallRamSizes,
  vram: m.standbyShortfallVram,
  vramSizes: m.standbyShortfallVramSizes,
};

function memoryShortfallDetailCopy(
  model: MemoryShortfallSource,
  messages: MemoryShortfallDetailMessages,
  t: Translate,
): string {
  const reason =
    model.availability.reason?.code === "MEMORY_INSUFFICIENT"
      ? model.availability.reason
      : undefined;
  const needBytes = memoryShortfallNeedBytes(model);
  const sizes =
    needBytes !== undefined && reason?.have_bytes !== undefined
      ? {
          have: formatGigabytes(reason.have_bytes, t),
          need: formatGigabytes(needBytes, t),
        }
      : undefined;
  if (reason?.memory_kind === "vram") {
    return sizes ? t(messages.vramSizes, sizes) : t(messages.vram);
  }
  if (reason?.memory_kind === "ram") {
    return sizes ? t(messages.ramSizes, sizes) : t(messages.ram);
  }
  if (sizes) return t(messages.memorySizes, sizes);
  if (needBytes !== undefined) {
    return t(messages.memoryNeedOnly, {
      need: formatGigabytes(needBytes, t),
    });
  }
  return t(messages.memory);
}

/** Full amber standby callout for an on-disk `idle` model currently short on VRAM/RAM. */
export function standbyMemoryShortfallCopy(
  model: MemoryShortfallSource,
  t: Translate,
): string {
  return memoryShortfallDetailCopy(model, standbyShortfallDetailMessages, t);
}

const gpuFamilyMessages: Record<NvidiaGpuFamilyKey, Message<string>> = {
  ada: m.gpuFamilyAda,
  ampere: m.gpuFamilyAmpere,
  blackwell: m.gpuFamilyBlackwell,
  maxwell: m.gpuFamilyMaxwell,
  pascal: m.gpuFamilyPascal,
  turing: m.gpuFamilyTuring,
  volta: m.gpuFamilyVolta,
};

function gpuFamilyCopy(
  requiredComputeCapability: string | undefined,
  t: Translate,
): string | undefined {
  const key = nvidiaGpuFamilyKeyForComputeCapability(requiredComputeCapability);
  return key ? t(gpuFamilyMessages[key]) : undefined;
}

type AvailabilityReason = Schemas["LocalModelAvailabilityReason"];

/** The full reason a model can't be downloaded, shown in its details. */
export function unavailableCopy(
  reason: AvailabilityReason | undefined,
  reclaimable: boolean,
  t: Translate,
  engine?: string,
) {
  const sizes =
    reason?.need_bytes === undefined || reason.have_bytes === undefined
      ? undefined
      : {
          have: formatGigabytes(reason.have_bytes, t),
          need: formatGigabytes(reason.need_bytes, t),
        };
  switch (reason?.code) {
    case "MEMORY_INSUFFICIENT":
      if (reason.memory_kind === "ram") {
        if (sizes)
          return t(
            reclaimable
              ? m.unavailableSystemMemorySizesReclaimable
              : m.unavailableSystemMemorySizes,
            sizes,
          );
        return t(
          reclaimable
            ? m.unavailableSystemMemoryReclaimable
            : m.unavailableSystemMemory,
        );
      }
      if (reason.memory_kind === "vram") {
        if (sizes)
          return t(
            reclaimable
              ? m.unavailableVramSizesReclaimable
              : m.unavailableVramSizes,
            sizes,
          );
        return t(
          reclaimable ? m.unavailableVramReclaimable : m.unavailableVram,
        );
      }
      if (sizes)
        return t(
          reclaimable
            ? m.unavailableMemorySizesReclaimable
            : m.unavailableMemorySizes,
          sizes,
        );
      return t(
        reclaimable ? m.unavailableMemoryReclaimable : m.unavailableMemory,
      );
    case "DISK_INSUFFICIENT":
      return sizes ? t(m.unavailableDiskSizes, sizes) : t(m.unavailableDisk);
    case "GPU_UNSUPPORTED":
      if (reason.gpu_vendor === "amd") return t(m.unavailableGpuAmd);
      if (reason.gpu_vendor === "intel") return t(m.unavailableGpuIntel);
      return t(m.unavailableGpuNone);
    case "GPU_ARCH_UNSUPPORTED": {
      const detected = reason.detected_compute_capability;
      const required = reason.required_compute_capability;
      const family = gpuFamilyCopy(required, t);
      if (engine) {
        if (required && family && detected) {
          return t(m.unavailableGpuArchEngineDetectedRequiredFamily, {
            detected,
            engine,
            family,
            required,
          });
        }
        if (required && detected) {
          return t(m.unavailableGpuArchEngineDetectedRequired, {
            detected,
            engine,
            required,
          });
        }
        if (required && family) {
          return t(m.unavailableGpuArchEngineRequiredFamily, {
            engine,
            family,
            required,
          });
        }
        if (required) {
          return t(m.unavailableGpuArchEngineRequired, { engine, required });
        }
        return t(m.unavailableGpuArchEngineGeneric, { engine });
      }
      if (required && family && detected) {
        return t(m.unavailableGpuArchDetectedRequiredFamily, {
          detected,
          family,
          required,
        });
      }
      if (required && detected) {
        return t(m.unavailableGpuArchDetectedRequired, { detected, required });
      }
      if (required && family) {
        return t(m.unavailableGpuArchRequiredFamily, { family, required });
      }
      if (required) {
        return t(m.unavailableGpuArchRequired, { required });
      }
      return t(m.unavailableGpuArchGeneric);
    }
    case "DRIVER_UPDATE_REQUIRED": {
      const driver = minNvidiaDriverForCuda(reason.required_cuda);
      if (engine) {
        if (reason.detected_cuda && reason.required_cuda) {
          if (driver) {
            return t(m.unavailableDriverEngineVersionsDriver, {
              detected: reason.detected_cuda,
              driver,
              engine,
              required: reason.required_cuda,
            });
          }
          return t(m.unavailableDriverEngineVersions, {
            detected: reason.detected_cuda,
            engine,
            required: reason.required_cuda,
          });
        }
        if (reason.required_cuda) {
          if (driver) {
            return t(m.unavailableDriverEngineRequiredDriver, {
              driver,
              engine,
              required: reason.required_cuda,
            });
          }
          return t(m.unavailableDriverEngineRequiredOnly, {
            engine,
            required: reason.required_cuda,
          });
        }
      }
      if (reason.detected_cuda && reason.required_cuda) {
        if (driver) {
          return t(m.unavailableDriverUpdateVersionsDriver, {
            detected: reason.detected_cuda,
            driver,
            required: reason.required_cuda,
          });
        }
        return t(m.unavailableDriverUpdateVersions, {
          detected: reason.detected_cuda,
          required: reason.required_cuda,
        });
      }
      if (reason.required_cuda) {
        return t(m.unavailableDriverUpdateRequiredOnly, {
          required: reason.required_cuda,
        });
      }
      return t(m.unavailableDriverUpdateUnknown);
    }
    case "RUNTIME_DEPENDENCY_MISSING":
      if (reason.missing_libraries?.length) {
        return t(m.unavailableMissingLibraries, {
          libraries: joinList(reason.missing_libraries, t),
        });
      }
      if (reason.detected_glibc && reason.required_glibc) {
        return t(m.unavailableGlibcVersions, {
          detected: reason.detected_glibc,
          required: reason.required_glibc,
        });
      }
      return t(m.unavailableRuntimeDependency);
    case "UNAVAILABLE":
      return t(m.unavailableGeneric);
    case "PLATFORM_UNSUPPORTED":
    case undefined:
      return t(m.refusalPlatformUnsupported);
    default:
      return t(m.unavailableGeneric);
  }
}

/** Banner explaining a host-wide requirement blocking local model downloads. */
export function hostBlockerCopy(blocker: HostBlockerReason, t: Translate) {
  switch (blocker.code) {
    case "GPU_UNSUPPORTED":
      return {
        body: t(
          blocker.gpu_vendor === "amd"
            ? m.hostBlockerGpuAmdBody
            : blocker.gpu_vendor === "intel"
              ? m.hostBlockerGpuIntelBody
              : m.hostBlockerGpuNoneBody,
        ),
        title: t(m.hostBlockerGpuTitle),
      };
    case "GPU_ARCH_UNSUPPORTED": {
      const detected = blocker.detected_compute_capability;
      const required = blocker.required_compute_capability;
      const family = gpuFamilyCopy(required, t);
      const body =
        detected && required && family
          ? t(m.hostBlockerGpuArchDetectedRequiredFamilyBody, {
              detected,
              family,
              required,
            })
          : detected && required
            ? t(m.hostBlockerGpuArchDetectedRequiredBody, {
                detected,
                required,
              })
            : required && family
              ? t(m.hostBlockerGpuArchRequiredFamilyBody, { family, required })
              : required
                ? t(m.hostBlockerGpuArchRequiredBody, { required })
                : t(m.hostBlockerGpuArchGenericBody);
      return { body, title: t(m.hostBlockerGpuArchTitle) };
    }
    case "DRIVER_UPDATE_REQUIRED":
      return {
        body:
          blocker.detected_cuda && blocker.required_cuda
            ? t(m.hostBlockerDriverBody, {
                detected: blocker.detected_cuda,
                required: blocker.required_cuda,
              })
            : blocker.required_cuda
              ? t(m.hostBlockerDriverRequiredOnlyBody, {
                  required: blocker.required_cuda,
                })
              : t(m.hostBlockerDriverUnknownBody),
        title: t(m.hostBlockerDriverTitle),
      };
    case "RUNTIME_DEPENDENCY_MISSING":
      return {
        body: blocker.missing_libraries?.length
          ? t(m.hostBlockerRuntimeLibrariesBody, {
              libraries: joinList(blocker.missing_libraries, t),
            })
          : blocker.detected_glibc && blocker.required_glibc
            ? t(m.hostBlockerRuntimeGlibcBody, {
                detected: blocker.detected_glibc,
                required: blocker.required_glibc,
              })
            : t(m.hostBlockerRuntimeGenericBody),
        title: t(m.hostBlockerRuntimeTitle),
      };
  }
}

/** Warning banner explaining that localmodels debug mode is overriding the catalog. */
export function debugBannerCopy(
  debug: Schemas["LocalModelsDebugInfo"],
  t: Translate,
) {
  const title = t(
    debug.mode === "simulate"
      ? m.debugBannerSimulateTitle
      : m.debugBannerTinyTitle,
  );
  if (debug.source === "env") {
    return { body: t(m.debugBannerEnvBody), title };
  }
  return {
    body: debug.config_path
      ? t(m.debugBannerConfigBody, { path: debug.config_path })
      : t(m.debugBannerConfigBodyHidden),
    title,
  };
}

const libraryUnavailable = {
  NOT_REPORTED: {
    body: m.libraryNotReportedBody,
    title: m.libraryNotReportedTitle,
  },
  TOOL_FAILED: {
    body: m.libraryToolFailedBody,
    title: m.libraryToolFailedTitle,
  },
  TOOL_NOT_INSTALLED: {
    body: m.libraryToolNotInstalledBody,
    title: m.libraryToolNotInstalledTitle,
  },
} satisfies Record<
  Schemas["LocalModelsViewUnavailableReason"]["code"],
  { body: Message<string>; title: Message }
>;

/** Why a Computer reports no model library. */
export function libraryUnavailableCopy(
  code: Schemas["LocalModelsViewUnavailableReason"]["code"] | undefined,
  computer: string,
  t: Translate,
) {
  const copy =
    code && Object.hasOwn(libraryUnavailable, code)
      ? libraryUnavailable[code]
      : libraryUnavailable.NOT_REPORTED;
  return { body: t(copy.body), title: t(copy.title, { computer }) };
}

export { engineBadgeCopy };

const modelSourceRefusals: Record<
  Schemas["ModelSourceErrorCode"],
  Message<string>
> = {
  AGENT_HAS_ACTIVE_RUNS: m.sourceAgentsWorking,
  BYOK_AUTH_FAILED: m.sourceByokAuthFailed,
  BYOK_GATEWAY_FAILED: m.sourceByokGatewayFailed,
  BYOK_INVALID_CONFIG: m.sourceByokInvalidConfig,
  BYOK_NOT_FOUND: m.sourceByokNotFound,
  BYOK_UNREACHABLE: m.sourceByokUnreachable,
  BYOK_UPSTREAM_REJECTED: m.sourceByokUpstreamRejected,
  LOCAL_COMPUTER_OFFLINE: m.refusalOffline,
  LOCAL_MODEL_NO_ROOM: m.sourceNoRoom,
  LOCAL_MODEL_UNKNOWN: m.refusalModelUnknown,
  MODEL_SOURCE_FAILED: m.sourceSwitchFailed,
  MODEL_SOURCE_FORBIDDEN: m.sourceForbidden,
  MODEL_SOURCE_SERVICE_UNAVAILABLE: m.refusalServiceUnavailable,
  MODEL_SOURCE_UNAVAILABLE: m.sourceUnavailable,
  MODEL_SOURCE_UNCONFIRMED: m.sourceUnconfirmed,
  RUNTIME_NOT_ENABLED: m.sourceRuntimeNotEnabled,
};

/** Why a model-source switch or endpoint test failed. */
export function modelSourceErrorCopy(code: string | undefined, t: Translate) {
  return t(
    code && Object.hasOwn(modelSourceRefusals, code)
      ? modelSourceRefusals[code as keyof typeof modelSourceRefusals]
      : m.somethingWentWrong,
  );
}

// For these the Computer's own message names the address it sent to and the
// endpoint's HTTP status, so it is shown as it is.
const byokEndpointRefusals = new Set([
  "BYOK_AUTH_FAILED",
  "BYOK_NOT_FOUND",
  "BYOK_UNREACHABLE",
  "BYOK_UPSTREAM_REJECTED",
]);

/** Structured failure returned by TeamHub's model-source endpoints. */
export interface ModelSourceFailure {
  code?: string;
  details?: readonly { field: string; reason: string }[];
  message?: string;
}

/**
 * Why a model-source switch failed, preserving owner-visible Computer detail
 * when the contract provides it.
 */
export function modelSourceFailureCopy(
  error: ModelSourceFailure | undefined,
  t: Translate,
) {
  if (error?.code === "BYOK_GATEWAY_FAILED") {
    const detail = error.details
      ?.find((entry) => entry.field === "gateway")
      ?.reason.trim();
    return detail
      ? t(m.sourceByokGatewayFailedDetail, { detail })
      : t(m.sourceByokGatewayFailed);
  }
  if (error?.code === "MODEL_SOURCE_UNCONFIRMED") {
    return modelSourceErrorCopy(error.code, t);
  }
  return byokFailureCopy(error?.code, error?.message ?? "", t);
}

/** Why a request to a BYOK endpoint (a test or a model listing) failed. */
export function byokFailureCopy(
  code: string | undefined,
  message: string,
  t: Translate,
) {
  if (code === "MODEL_SOURCE_UNCONFIRMED") {
    return t(m.sourceByokProbeUnconfirmed);
  }
  return code && byokEndpointRefusals.has(code) && message
    ? message
    : modelSourceErrorCopy(code, t);
}

/** Why reading a Computer's model source failed. */
export function modelSourceReadErrorCopy(
  code: string | undefined,
  t: Translate,
) {
  if (code === "MODEL_SOURCE_SERVICE_UNAVAILABLE") {
    return t(modelSourceRefusals.MODEL_SOURCE_SERVICE_UNAVAILABLE);
  }
  if (code === "MODEL_SOURCE_UNCONFIRMED") {
    return t(m.sourceReadUnconfirmed);
  }
  return t(m.sourceReadFailed);
}

export const modelSourceModeLabels: Record<
  Schemas["ModelSourceMode"],
  Message<string>
> = {
  byok: m.modeByok,
  local: m.modeLocal,
  subscription: m.modeSubscription,
};

/** Product and protocol names read the same in every language. */
export const modelSourceRuntimeLabels: Record<
  Schemas["ModelSourceRuntime"],
  string
> = {
  antigravity: "Antigravity",
  claude: "Claude Code",
  codex: "Codex",
  pi: "Pi",
};

export const byokProtocolLabels: Record<Schemas["ByokProtocol"], string> = {
  anthropic: "Anthropic Messages",
  "openai-chat": "OpenAI Chat Completions",
  "openai-responses": "OpenAI Responses",
};
