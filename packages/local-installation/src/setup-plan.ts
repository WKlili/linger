import { arch, homedir } from "node:os";
import path from "node:path";
import {
  compareComputeCapability,
  normalizeComputeCapability,
} from "@linger/service-kit/nvidia-driver";
import type { InstallerEvent } from "./events.js";
import {
  parseSetupInspect,
  runDaemonSetup,
  type DaemonSetupRun,
} from "./daemon-setup.js";

import {
  probeRuntimesWithDaemon,
  recommendRuntimeFromDaemon,
  type DaemonRuntimeObservation,
  type DaemonRuntimeStatus,
} from "./daemon-runtime-probe.js";
import { DEFAULT_GPU_SHARING } from "./setup-selection.js";
import {
  isLibraryModel,
  pickBestFittingSetupModel,
  setupModelsFromDocuments,
  splitLibraryModel,
  type SetupModelOption,
  type SetupModels,
} from "./setup-models.js";
import { windowsPrivateRefusal } from "./windows-private.js";

export type SetupChoice =
  | "local-models"
  | "codex"
  | "claude"
  | "antigravity"
  | "pi";
export type RuntimeChoice = Exclude<SetupChoice, "local-models">;
/**
 * Runtime and model source are separate: local models also run behind a
 * runtime, and only they need the local stack's gateway. The stored choice
 * names one combination per runtime; "local-models" is the local source served
 * by Pi, the only runtime the local stack binds today.
 */
export type ModelSource = "local" | "runtime" | "byok";
export interface SetupSelection {
  runtime: RuntimeChoice;
  modelSource: ModelSource;
}
export function setupSelection(
  choice: SetupChoice | SetupSelection,
): SetupSelection {
  if (typeof choice !== "string") return choice;
  return choice === "local-models"
    ? { runtime: "pi", modelSource: "local" }
    : { runtime: choice, modelSource: "runtime" };
}
export type SetupGpuVendor = "amd" | "intel" | "none" | "unknown";
/**
 * One upstream stack reason. Clients pick their copy by `code` and its counts;
 * `message` is upstream diagnostic text for logs, never shown or matched on.
 */
export interface SetupReason {
  code: string;
  message: string;
  /** On gpu-memory-required: the card other programs hold memory on. */
  gpuIndex?: number;
  /** Memory free now: that card's VRAM, or RAM on free-memory-required. */
  freeBytes?: number;
  /** The memory the install needs free, for the same resource. */
  requiredBytes?: number;
  /** On cuda-driver-update-required: the CUDA version the installed driver supports. */
  detectedCudaVersion?: string;
  /** On CUDA driver reasons: the minimum CUDA version the pinned engine needs. */
  requiredCudaVersion?: string;
  /** On CUDA driver reasons: the installed NVIDIA driver version when known. */
  driverVersion?: string;
  /** On gpu-unsupported: the detected non-supported GPU vendor class. */
  gpuVendor?: SetupGpuVendor;
  /** On gpu-architecture-unsupported: the detected NVIDIA compute capability (e.g. "3.5"). */
  detectedComputeCapability?: string;
  /** On gpu-architecture-unsupported: the minimum NVIDIA compute capability required (e.g. "5.0"). */
  requiredComputeCapability?: string;
}
/** Whether local models can install now, as the localmodels tool says. */
export type LocalModelsState = "ready" | "blocked-now" | "unavailable";
/** Memory free now against what the plan needs, from the localmodels tool. */
export interface SetupMemory {
  ramAvailableBytes: number;
  ramRequiredBytes: number;
  vramFreeBytes?: number;
  vramRequiredBytes?: number;
}
export interface SetupGpu {
  index: number;
  name: string;
  totalMemoryBytes: number;
  freeMemoryBytes: number;
  busy: boolean;
  computeCapability?: string;
}
export interface SetupEstimate {
  downloadBytes: number | null;
  diskBytes: number | null;
  memoryBytes: number | null;
  durationSeconds: { min: number; max: number } | null;
  assumption: string;
}
/** One closeable GPU process reported on an upstream `stack.upgrade` hint. */
export interface SetupUpgradeGpuApp {
  name: string;
  pids: number[];
  bytes: number;
}
/**
 * Upstream `stack.upgrade`: a stronger local model unlocked when other
 * programs release memory, with the quantitative reasons blocking it now.
 */
export interface SetupUpgrade {
  modelName?: string;
  selectedGpuIndex: number | null;
  estimate: SetupEstimate & { model: string };
  reasons: SetupReason[];
  gpuApps?: SetupUpgradeGpuApp[];
}
export interface SetupReport {
  hardware: {
    platform: string;
    arch: string;
    totalMemoryBytes: number;
    diskFreeBytes: number | null;
    gpus: SetupGpu[];
  };
  choices: SetupChoice[];
  localModels: {
    eligible: boolean;
    /**
     * Upstream `stack.state`. "blocked-now": the hardware can run the plan,
     * but installing now would stop until other programs free memory (or quit
     * another inference app). A tool without the field reports the same case
     * with basis "capacity" or reason free-memory-required.
     */
    state: LocalModelsState;
    /** Upstream `stack.hardwareCapable`, when the tool reports it. */
    hardwareCapable?: boolean | null;
    /** Upstream `stack.memory`, when the tool reports it. */
    memory?: SetupMemory;
    reasons: SetupReason[];
    /**
     * "capacity": the plan fits this computer's hardware only once other
     * programs release memory (upstream basis "capacity" or reason
     * free-memory-required); the install plans again against the memory free
     * then.
     */
    basis?: "capacity";
    selectedGpuIndex: number | null;
    estimate: SetupEstimate & { model: string };
    /**
     * The planned model as a model library id (`<catalog id>:<quant>`), when
     * the plan names its quantization. Setup downloads it in the background
     * with `library download` while another model source runs.
     */
    libraryModel?: string;
    /**
     * Upstream `stack.upgrade`, when freeing memory unlocks a stronger local
     * model than the currently selected plan.
     */
    upgrade?: SetupUpgrade;
    /**
     * Every model the kit's catalog offers here, fitting or not, with its
     * estimates (`setup-models.ts`), for the setup page's model picker.
     */
    models?: SetupModelOption[];
    /** This computer's memory, from the same library report. */
    totalMemoryBytes?: number;
    /** The memory free now, from the same library report. */
    availableMemoryBytes?: number;
  };
  runtimes: {
    choice: RuntimeChoice;
    installed: boolean;
    auth: "unknown" | "authenticated" | "unauthenticated";
    status?: DaemonRuntimeStatus;
    version?: string | null;
    requiredVersion?: string;
    estimate: SetupEstimate;
  }[];
  recommendation: SetupChoice;
}
export interface SetupOptions {
  shareGpu?: boolean;
  home?: string;
  targetHome?: string;
  userHome?: string;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  daemonExecutable?: string;
  daemonStateDirectory?: string;
  signal?: AbortSignal;
  runDaemon?: DaemonSetupRun;
  probeRuntimes?: typeof probeRuntimesWithDaemon;
  onEvent?: (event: InstallerEvent) => void;
}
interface UpstreamPlan {
  llm: {
    model: { id: string; quant?: unknown };
    placement: { gpus: { index: number }[] };
  };
  budget: {
    download_bytes: number;
    disk_needed_bytes: number;
    ram_needed_bytes: number;
  };
}
interface UpstreamUpgrade {
  plan?: {
    llm?: {
      model?: { id?: unknown };
      placement?: { gpus?: { index?: unknown }[] };
    };
    budget?: {
      download_bytes?: unknown;
      disk_needed_bytes?: unknown;
      ram_needed_bytes?: unknown;
    };
  } | null;
  summary?: {
    llm?: unknown;
    llmName?: unknown;
    downloadBytes?: unknown;
    diskBytes?: unknown;
    memoryBytes?: unknown;
  } | null;
  reasons?: unknown;
  gpuApps?: unknown;
}
interface UpstreamReport {
  schema: string;
  facts: {
    platform: string;
    arch: string;
    gpu_vendor_class?: unknown;
    ram: { total_bytes: number };
    disk: { free_bytes: number | null };
    gpus: {
      index: number;
      uuid?: string;
      name: string;
      total_bytes: number;
      free_bytes: number;
      compute_capability?: unknown;
    }[];
    services?: { compute_processes?: { gpu_uuid: string }[] | null };
  };
  stack: {
    available: boolean;
    state?: LocalModelsState;
    hardwareCapable?: boolean | null;
    basis?: "capacity" | null;
    memory?: SetupMemory | null;
    summary?: { llmName?: unknown } | null;
    reasons: SetupReason[];
    plan: UpstreamPlan | null;
    upgrade?: UpstreamUpgrade | null;
  };
}
export { LIBRARY_MODEL_ID } from "./setup-models.js";

const SETUP_GPU_VENDORS = new Set<SetupGpuVendor>([
  "amd",
  "intel",
  "none",
  "unknown",
]);
const MEMORY_OR_PLAN_BLOCKER_CODES = new Set([
  "free-memory-required",
  "gpu-memory-required",
  "plan-unavailable",
]);

/**
 * Whether every stack blocker is a memory or plan-selection refusal rather
 * than a driver, port, harness, or GPU-policy blocker, so a fitting library
 * model can satisfy onboarding directly. Returns false for an empty reason list
 * so uncategorized holds are not treated as memory blockers.
 */
export function isBlockedOnlyByMemoryOrPlan(
  reasons: readonly { code: string }[],
): boolean {
  return (
    reasons.length > 0 &&
    reasons.every((reason) => MEMORY_OR_PLAN_BLOCKER_CODES.has(reason.code))
  );
}

/**
 * Returns library ids whose raw `library-status/v1` row explicitly confirms
 * live fit (`fits_now === true`) or already-running state (`state === "loaded"`),
 * preventing pre-`fits_now` kits from bypassing a real `stack` memory hold.
 */
function libraryConfirmedFittingIds(
  library: Record<string, unknown> | undefined,
): ReadonlySet<string> {
  const confirmed = new Set<string>();
  if (
    library?.schema !== "localmodels.library-status/v1" ||
    !Array.isArray(library.models)
  ) {
    return confirmed;
  }
  for (const raw of library.models) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
    const row = raw as Record<string, unknown>;
    if (typeof row.id !== "string" || !isLibraryModel(row.id)) continue;
    if (row.fits_now === true || row.state === "loaded") {
      confirmed.add(row.id);
    }
  }
  return confirmed;
}

function libraryPoolGpuIndex(
  library: Record<string, unknown> | undefined,
  modelId: string,
): number | null {
  if (!Array.isArray(library?.models)) return null;
  for (const raw of library.models) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
    const row = raw as Record<string, unknown>;
    if (row.id !== modelId || typeof row.pool !== "string") continue;
    const match = /^gpu:(\d+)$/.exec(row.pool);
    if (match) return Number(match[1]);
  }
  return null;
}

function findMatchingLibraryModel(
  models: readonly SetupModelOption[],
  libraryId: string | undefined,
  planModelId: string | undefined,
): SetupModelOption | undefined {
  if (libraryId) {
    const exact = models.find((option) => option.library === libraryId);
    if (exact) return exact;
  }
  if (planModelId) {
    return models.find(
      (option) => splitLibraryModel(option.library).id === planModelId,
    );
  }
  return undefined;
}

export function parseGpuVendor(value: unknown): SetupGpuVendor | undefined {
  return typeof value === "string" &&
    SETUP_GPU_VENDORS.has(value as SetupGpuVendor)
    ? (value as SetupGpuVendor)
    : undefined;
}

function hasSupportedGpuHardware(facts: UpstreamReport["facts"]): boolean {
  return (
    facts.gpus.length > 0 ||
    (facts.platform === "darwin" && facts.arch === "arm64")
  );
}

function unsupportedGpuVendorFromLibrary(
  library: Record<string, unknown> | undefined,
): SetupGpuVendor | undefined {
  if (
    library?.schema !== "localmodels.library-status/v1" ||
    !Array.isArray(library.models) ||
    library.models.length === 0
  ) {
    return undefined;
  }
  let gpuVendor: SetupGpuVendor | undefined;
  for (const raw of library.models) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
    const model = raw as Record<string, unknown>;
    const modelState = typeof model.state === "string" ? model.state : "";
    const availability =
      model.availability &&
      typeof model.availability === "object" &&
      !Array.isArray(model.availability)
        ? (model.availability as Record<string, unknown>)
        : undefined;
    if (
      availability?.downloadable === true ||
      modelState === "loaded" ||
      modelState === "loading" ||
      modelState === "downloading"
    ) {
      return undefined;
    }
    const reason =
      availability?.reason &&
      typeof availability.reason === "object" &&
      !Array.isArray(availability.reason)
        ? (availability.reason as Record<string, unknown>)
        : undefined;
    const code = typeof reason?.code === "string" ? reason.code : "";
    if (code === "PLATFORM_UNSUPPORTED") continue;
    if (code !== "GPU_UNSUPPORTED") return undefined;
    const rowVendor = parseGpuVendor(reason?.gpu_vendor) ?? "unknown";
    if (
      gpuVendor === undefined ||
      (gpuVendor === "unknown" && rowVendor !== "unknown")
    ) {
      gpuVendor = rowVendor;
    }
  }
  return gpuVendor;
}

function unsupportedGpuVendorFromFacts(
  facts: UpstreamReport["facts"],
): SetupGpuVendor | undefined {
  if (hasSupportedGpuHardware(facts)) return undefined;
  const vendor = parseGpuVendor(facts.gpu_vendor_class);
  return vendor && vendor !== "unknown" ? vendor : undefined;
}

function unsupportedGpuArchFromLibrary(
  library: Record<string, unknown> | undefined,
):
  | {
      detectedComputeCapability?: string;
      requiredComputeCapability?: string;
    }
  | undefined {
  if (
    library?.schema !== "localmodels.library-status/v1" ||
    !Array.isArray(library.models) ||
    library.models.length === 0
  ) {
    return undefined;
  }
  let sawGpuArch = false;
  let detected: string | undefined;
  let minRequired: string | undefined;
  for (const raw of library.models) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
    const model = raw as Record<string, unknown>;
    const modelState = typeof model.state === "string" ? model.state : "";
    const availability =
      model.availability &&
      typeof model.availability === "object" &&
      !Array.isArray(model.availability)
        ? (model.availability as Record<string, unknown>)
        : undefined;
    if (
      availability?.downloadable === true ||
      modelState === "loaded" ||
      modelState === "loading" ||
      modelState === "downloading"
    ) {
      return undefined;
    }
    const reason =
      availability?.reason &&
      typeof availability.reason === "object" &&
      !Array.isArray(availability.reason)
        ? (availability.reason as Record<string, unknown>)
        : undefined;
    const code = typeof reason?.code === "string" ? reason.code : "";
    if (code === "PLATFORM_UNSUPPORTED") continue;
    if (code !== "GPU_ARCH_UNSUPPORTED") return undefined;
    sawGpuArch = true;
    const rowDetected = normalizeComputeCapability(
      reason?.detected_compute_capability,
    );
    const rowRequired = normalizeComputeCapability(
      reason?.required_compute_capability,
    );
    if (!detected && rowDetected) detected = rowDetected;
    if (
      rowRequired &&
      (!minRequired || compareComputeCapability(rowRequired, minRequired) < 0)
    ) {
      minRequired = rowRequired;
    }
  }
  return sawGpuArch
    ? {
        ...(detected ? { detectedComputeCapability: detected } : {}),
        ...(minRequired ? { requiredComputeCapability: minRequired } : {}),
      }
    : undefined;
}

function modelsFromInspectPayload(payload: {
  library?: Record<string, unknown>;
  hardware?: Record<string, unknown>;
}): SetupModels {
  return setupModelsFromDocuments(payload.library, payload.hardware);
}
function planLibraryModel(plan: UpstreamPlan): string | undefined {
  const { id, quant } = plan.llm.model;
  if (typeof id !== "string" || typeof quant !== "string") return undefined;
  const trimmedId = id.trim();
  const trimmedQuant = quant.trim();
  if (!trimmedId || !trimmedQuant) return undefined;
  const value = `${trimmedId}:${trimmedQuant}`;
  return isLibraryModel(value) ? value : undefined;
}
export const setupChoices: readonly SetupChoice[] = [
  "local-models",
  "codex",
  "claude",
  "antigravity",
];

function defaultEstimate(budget?: SetupEstimate): SetupEstimate {
  return {
    downloadBytes: budget?.downloadBytes ?? null,
    diskBytes: budget?.diskBytes ?? null,
    memoryBytes: budget?.memoryBytes ?? null,
    durationSeconds: budget?.durationSeconds ?? null,
    assumption:
      budget?.assumption ??
      "Resource estimates are unavailable from localmodels.",
  };
}

function buildReportedRuntimes(
  observations: readonly DaemonRuntimeObservation[] | null,
): SetupReport["runtimes"] {
  return (["codex", "claude", "pi", "antigravity"] as const).map((choice) => {
    const obs = observations?.find((item) => item.type === choice);
    const status: DaemonRuntimeStatus = obs?.status ?? "not_installed";
    return {
      choice,
      installed: obs?.installed ?? false,
      auth:
        status === "ready"
          ? ("authenticated" as const)
          : status === "error"
            ? ("unknown" as const)
            : ("unauthenticated" as const),
      status,
      ...(obs?.version ? { version: obs.version } : {}),
      ...(obs?.requiredVersion ? { requiredVersion: obs.requiredVersion } : {}),
      estimate: defaultEstimate(),
    };
  });
}

function setupReportWithoutDaemon(
  observations: readonly DaemonRuntimeObservation[] | null,
  host: NodeJS.Platform,
): SetupReport {
  const runtimes = buildReportedRuntimes(observations);
  return {
    hardware: {
      platform: host,
      arch: arch(),
      totalMemoryBytes: 0,
      diskFreeBytes: null,
      gpus: [],
    },
    choices: [...setupChoices],
    localModels: {
      eligible: false,
      state: "unavailable",
      reasons: [],
      selectedGpuIndex: null,
      estimate: {
        ...defaultEstimate(),
        model: "",
        assumption:
          "The Computer daemon cannot inspect local models yet, so inspection waits until a current daemon is installed.",
      },
    },
    runtimes,
    recommendation: observations
      ? recommendRuntimeFromDaemon(observations, "claude")
      : "claude",
  };
}
const isNonNegativeNumber = (bytes: unknown): bytes is number =>
  typeof bytes === "number" && Number.isFinite(bytes) && bytes >= 0;

const isVersionString = (text: unknown): text is string =>
  typeof text === "string" && /^\d+(?:\.\d+){0,2}$/.test(text);

function sanitizeMemoryCounts(memory: SetupMemory): SetupMemory | undefined {
  if (
    !isNonNegativeNumber(memory.ramAvailableBytes) ||
    !isNonNegativeNumber(memory.ramRequiredBytes)
  ) {
    return undefined;
  }
  return {
    ramAvailableBytes: memory.ramAvailableBytes,
    ramRequiredBytes: memory.ramRequiredBytes,
    ...(isNonNegativeNumber(memory.vramFreeBytes) &&
    isNonNegativeNumber(memory.vramRequiredBytes)
      ? {
          vramFreeBytes: memory.vramFreeBytes,
          vramRequiredBytes: memory.vramRequiredBytes,
        }
      : {}),
  };
}

function sanitizeSetupReason({
  code,
  message,
  gpuIndex,
  freeBytes,
  requiredBytes,
  detectedCudaVersion,
  requiredCudaVersion,
  driverVersion,
  gpuVendor,
  detectedComputeCapability,
  requiredComputeCapability,
}: SetupReason): SetupReason {
  const parsedGpuVendor = parseGpuVendor(gpuVendor);
  const detectedCC = normalizeComputeCapability(detectedComputeCapability);
  const requiredCC = normalizeComputeCapability(requiredComputeCapability);
  return {
    code,
    message,
    ...(isNonNegativeNumber(gpuIndex) ? { gpuIndex } : {}),
    ...(isNonNegativeNumber(freeBytes) ? { freeBytes } : {}),
    ...(isNonNegativeNumber(requiredBytes) ? { requiredBytes } : {}),
    ...(isVersionString(detectedCudaVersion) ? { detectedCudaVersion } : {}),
    ...(isVersionString(requiredCudaVersion) ? { requiredCudaVersion } : {}),
    ...(isVersionString(driverVersion) ? { driverVersion } : {}),
    ...(parsedGpuVendor ? { gpuVendor: parsedGpuVendor } : {}),
    ...(detectedCC ? { detectedComputeCapability: detectedCC } : {}),
    ...(requiredCC ? { requiredComputeCapability: requiredCC } : {}),
  };
}

function parseSetupUpgrade(
  raw: UpstreamUpgrade | null | undefined,
): SetupUpgrade | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const planModel =
    typeof raw.plan?.llm?.model?.id === "string"
      ? raw.plan.llm.model.id.trim()
      : "";
  const summaryModel =
    typeof raw.summary?.llm === "string" ? raw.summary.llm.trim() : "";
  const model = planModel || summaryModel;
  if (!model) return undefined;
  const reasons = Array.isArray(raw.reasons)
    ? raw.reasons
        .filter(
          (entry): entry is SetupReason =>
            Boolean(entry) &&
            typeof entry === "object" &&
            typeof (entry as { code?: unknown }).code === "string" &&
            (entry as { code: string }).code.length > 0 &&
            typeof (entry as { message?: unknown }).message === "string",
        )
        .map(sanitizeSetupReason)
    : [];
  if (reasons.length === 0) return undefined;
  const modelName =
    typeof raw.summary?.llmName === "string" && raw.summary.llmName.trim()
      ? raw.summary.llmName.trim()
      : undefined;
  const firstGpu = raw.plan?.llm?.placement?.gpus?.[0]?.index;
  const selectedGpuIndex = isNonNegativeNumber(firstGpu) ? firstGpu : null;
  const downloadBytes = isNonNegativeNumber(raw.plan?.budget?.download_bytes)
    ? raw.plan.budget.download_bytes
    : isNonNegativeNumber(raw.summary?.downloadBytes)
      ? raw.summary.downloadBytes
      : null;
  const diskBytes = isNonNegativeNumber(raw.plan?.budget?.disk_needed_bytes)
    ? raw.plan.budget.disk_needed_bytes
    : isNonNegativeNumber(raw.summary?.diskBytes)
      ? raw.summary.diskBytes
      : null;
  const memoryBytes = isNonNegativeNumber(raw.plan?.budget?.ram_needed_bytes)
    ? raw.plan.budget.ram_needed_bytes
    : isNonNegativeNumber(raw.summary?.memoryBytes)
      ? raw.summary.memoryBytes
      : null;
  const hasBudget =
    downloadBytes !== null || diskBytes !== null || memoryBytes !== null;
  const gpuApps = Array.isArray(raw.gpuApps)
    ? raw.gpuApps.flatMap((entry): SetupUpgradeGpuApp[] => {
        if (!entry || typeof entry !== "object") return [];
        const { name, pids, bytes } = entry as {
          name?: unknown;
          pids?: unknown;
          bytes?: unknown;
        };
        if (
          typeof name !== "string" ||
          !name.trim() ||
          !isNonNegativeNumber(bytes)
        )
          return [];
        const cleanPids = Array.isArray(pids)
          ? pids.filter(
              (pid): pid is number =>
                typeof pid === "number" &&
                Number.isSafeInteger(pid) &&
                pid >= 0,
            )
          : [];
        return [{ name: name.trim(), pids: cleanPids, bytes }];
      })
    : [];
  return {
    ...(modelName ? { modelName } : {}),
    selectedGpuIndex,
    estimate: {
      ...defaultEstimate(
        hasBudget
          ? {
              downloadBytes,
              diskBytes,
              memoryBytes,
              durationSeconds: null,
              assumption:
                "Resource plan supplied by localmodels; duration is unknown.",
            }
          : undefined,
      ),
      model,
    },
    reasons,
    ...(gpuApps.length ? { gpuApps } : {}),
  };
}

interface ResolveSetupLocalModelsInput {
  facts: UpstreamReport["facts"];
  stack: UpstreamReport["stack"];
  choices: SetupModels;
  library?: Record<string, unknown>;
}

/**
 * Resolves `SetupReport["localModels"]` from the upstream `stack` report and
 * optional `library` catalog: promotes a confirmed fitting library model over
 * a memory/plan-selection hold, surfaces model-named RAM requirements when
 * genuinely blocked, and preserves non-memory host blockers untouched.
 */
export function resolveSetupLocalModels({
  facts,
  stack,
  choices,
  library,
}: ResolveSetupLocalModelsInput): SetupReport["localModels"] {
  const plan = stack.plan;
  // Either structured mark means the plan needs memory other programs
  // hold now, which the install-time plan refuses.
  const capacity =
    stack.basis === "capacity" ||
    stack.reasons.some((reason) => reason.code === "free-memory-required");
  // The tool's own state when it reports one; an older tool marks the
  // blocked case only by the capacity basis or reason.
  const states: readonly string[] = ["ready", "blocked-now", "unavailable"];
  const rawState: LocalModelsState =
    stack.state && states.includes(stack.state)
      ? stack.state
      : capacity
        ? "blocked-now"
        : stack.available
          ? "ready"
          : "unavailable";
  const upgrade = parseSetupUpgrade(stack.upgrade);
  const rawLibraryModel = plan ? planLibraryModel(plan) : undefined;
  const rawMemory = stack.memory
    ? sanitizeMemoryCounts(stack.memory)
    : undefined;
  const rawReasons = stack.reasons.map(sanitizeSetupReason);
  const blockedOnlyByMemory =
    isBlockedOnlyByMemoryOrPlan(rawReasons) ||
    (rawReasons.length === 0 && capacity);
  const confirmedFittingIds = libraryConfirmedFittingIds(library);
  // Align onboarding eligibility with `library` (`prepareLocalModels` installs
  // via `library download/load`): when legacy `stack` reports a memory or
  // plan-selection block while `library` explicitly confirms a fitting model
  // (`fits_now === true` or `state === "loaded"`), promote it directly.
  const promotedModel =
    (!stack.available || rawState !== "ready") && blockedOnlyByMemory
      ? pickBestFittingSetupModel(
          choices.models.filter((option) =>
            confirmedFittingIds.has(option.library),
          ),
        )
      : undefined;
  const capableUnfitting =
    !promotedModel &&
    (!stack.available || rawState !== "ready") &&
    blockedOnlyByMemory
      ? choices.models.filter(
          (option) =>
            !option.tooLarge && !option.fits && !option.unavailableReason,
        )
      : [];
  const state: LocalModelsState = promotedModel
    ? "ready"
    : rawState === "unavailable" &&
        stack.hardwareCapable !== false &&
        capableUnfitting.length > 0
      ? "blocked-now"
      : rawState;
  const eligible = promotedModel ? true : state === "ready" && stack.available;
  const hardwareCapable =
    typeof stack.hardwareCapable === "boolean" || stack.hardwareCapable === null
      ? stack.hardwareCapable
      : capableUnfitting.length > 0
        ? true
        : undefined;
  let basis: "capacity" | undefined = promotedModel
    ? undefined
    : capacity || (state === "blocked-now" && capableUnfitting.length > 0)
      ? "capacity"
      : undefined;
  let memory = promotedModel ? undefined : rawMemory;
  let libraryModel = promotedModel ? promotedModel.library : rawLibraryModel;
  const selectedGpuIndex = promotedModel
    ? (libraryPoolGpuIndex(library, promotedModel.library) ??
      (promotedModel.fit === "gpu" ? (facts.gpus[0]?.index ?? null) : null))
    : (plan?.llm.placement.gpus[0]?.index ?? null);
  let estimateResult: SetupEstimate & { model: string } = promotedModel
    ? {
        ...defaultEstimate({
          downloadBytes: promotedModel.downloadBytes,
          diskBytes: promotedModel.downloadBytes,
          memoryBytes: promotedModel.memoryBytes,
          durationSeconds: null,
          assumption:
            "Resource estimates supplied by localmodels library; duration is unknown.",
        }),
        model: promotedModel.displayName ?? promotedModel.name,
      }
    : {
        ...defaultEstimate(
          plan
            ? {
                downloadBytes: plan.budget.download_bytes,
                diskBytes: plan.budget.disk_needed_bytes,
                memoryBytes: plan.budget.ram_needed_bytes,
                durationSeconds: null,
                assumption:
                  "Resource plan supplied by localmodels; duration is unknown.",
              }
            : undefined,
        ),
        model: plan?.llm.model.id ?? "",
      };
  let reasons: SetupReason[] = promotedModel ? [] : rawReasons;

  if (!promotedModel && state === "blocked-now" && blockedOnlyByMemory) {
    const hasGpuMemoryBlocker = rawReasons.some(
      (reason) => reason.code === "gpu-memory-required",
    );
    const smallestCapableRamModel = !hasGpuMemoryBlocker
      ? [...capableUnfitting]
          .filter(
            (option) =>
              option.fit !== "gpu" &&
              option.needsMemoryBytes !== undefined &&
              option.needsMemoryBytes > 0,
          )
          .sort(
            (a, b) =>
              (a.needsMemoryBytes ?? Number.POSITIVE_INFINITY) -
              (b.needsMemoryBytes ?? Number.POSITIVE_INFINITY),
          )[0]
      : undefined;
    const freeReason = rawReasons.find(
      (reason) => reason.code === "free-memory-required",
    );
    const stackRamRequired =
      freeReason?.requiredBytes ??
      rawMemory?.ramRequiredBytes ??
      plan?.budget.ram_needed_bytes;
    const availableRam =
      choices.availableMemoryBytes ??
      freeReason?.freeBytes ??
      rawMemory?.ramAvailableBytes;
    const needed = smallestCapableRamModel?.needsMemoryBytes;
    if (
      smallestCapableRamModel &&
      needed !== undefined &&
      (availableRam === undefined || needed > availableRam) &&
      (stackRamRequired === undefined || needed < stackRamRequired)
    ) {
      const blockedName =
        smallestCapableRamModel.displayName ?? smallestCapableRamModel.name;
      libraryModel = smallestCapableRamModel.library;
      estimateResult = {
        ...defaultEstimate({
          downloadBytes: smallestCapableRamModel.downloadBytes,
          diskBytes: smallestCapableRamModel.downloadBytes,
          memoryBytes: needed,
          durationSeconds: null,
          assumption:
            "Resource estimates supplied by localmodels library; duration is unknown.",
        }),
        model: blockedName,
      };
      if (availableRam !== undefined) {
        memory = {
          ...(rawMemory ?? {}),
          ramAvailableBytes: availableRam,
          ramRequiredBytes: needed,
        };
      }
      if (rawReasons.some((r) => r.code === "free-memory-required")) {
        reasons = rawReasons.map((reason) =>
          reason.code === "free-memory-required"
            ? {
                ...reason,
                ...(availableRam !== undefined
                  ? { freeBytes: availableRam }
                  : {}),
                requiredBytes: needed,
              }
            : reason,
        );
      } else {
        reasons = [
          {
            code: "free-memory-required",
            message: "Not enough free memory for local models right now.",
            ...(availableRam !== undefined ? { freeBytes: availableRam } : {}),
            requiredBytes: needed,
          },
        ];
      }
      basis = "capacity";
    } else if (plan) {
      const matched = findMatchingLibraryModel(
        choices.models,
        rawLibraryModel,
        plan.llm.model.id,
      );
      const summaryName =
        typeof stack.summary?.llmName === "string" &&
        stack.summary.llmName.trim()
          ? stack.summary.llmName.trim()
          : undefined;
      const resolvedName = matched?.displayName ?? matched?.name ?? summaryName;
      if (resolvedName) {
        estimateResult = { ...estimateResult, model: resolvedName };
      }
    }
  } else if (!promotedModel) {
    const onlyPlanUnavailable =
      rawReasons.length > 0 &&
      rawReasons.every((reason) => reason.code === "plan-unavailable");
    const hasLibraryDocument =
      library?.schema === "localmodels.library-status/v1";
    const unsupportedGpuVendor =
      state === "unavailable" &&
      onlyPlanUnavailable &&
      !hasSupportedGpuHardware(facts)
        ? (unsupportedGpuVendorFromLibrary(library) ??
          (hasLibraryDocument
            ? undefined
            : unsupportedGpuVendorFromFacts(facts)))
        : undefined;
    const unsupportedGpuArch =
      state === "unavailable" &&
      onlyPlanUnavailable &&
      !unsupportedGpuVendor &&
      hasSupportedGpuHardware(facts)
        ? unsupportedGpuArchFromLibrary(library)
        : undefined;
    reasons = unsupportedGpuVendor
      ? rawReasons.map((reason) =>
          reason.code === "plan-unavailable"
            ? {
                code: "gpu-unsupported",
                message: reason.message,
                gpuVendor: unsupportedGpuVendor,
              }
            : reason,
        )
      : unsupportedGpuArch
        ? rawReasons.map((reason) =>
            reason.code === "plan-unavailable"
              ? {
                  code: "gpu-architecture-unsupported",
                  message: reason.message,
                  ...unsupportedGpuArch,
                }
              : reason,
          )
        : rawReasons;
  }

  return {
    eligible,
    state,
    ...(hardwareCapable !== undefined ? { hardwareCapable } : {}),
    ...(memory ? { memory } : {}),
    reasons,
    ...(basis ? { basis } : {}),
    selectedGpuIndex,
    estimate: estimateResult,
    ...(libraryModel ? { libraryModel } : {}),
    ...(upgrade ? { upgrade } : {}),
    ...(choices.models.length ? { models: choices.models } : {}),
    ...(choices.totalMemoryBytes !== undefined
      ? { totalMemoryBytes: choices.totalMemoryBytes }
      : {}),
    ...(choices.availableMemoryBytes !== undefined
      ? { availableMemoryBytes: choices.availableMemoryBytes }
      : {}),
  };
}

/**
 * Combines local-model hardware evaluation from `localmodels setup inspect`
 * with authoritative CLI Runtime discovery, minimum-version checks, and
 * authentication probing from `linger-computer-daemon probe-runtimes --json`.
 *
 * Ownership boundary:
 * - `localmodels` owns hardware facts, resource budgets, upgrade hints, and
 *   local-model eligibility (`ready` | `blocked-now` | `unavailable`).
 * - `local-daemon` owns CLI Runtime discovery, version compatibility, auth
 *   status, and non-local Runtime recommendation (matching
 *   `apps/web/src/features/local-computer/computer-readiness.ts`:
 *   `ready` -> `authentication_required` -> `incompatible` -> `installed`,
 *   ordered `claude` -> `codex` -> `pi`, falling back to `claude` when none is
 *   installed).
 * - Recommendation picks `"local-models"` when local models are `ready` and
 *   `available`; otherwise it delegates to `local-daemon` observations (or
 *   defaults to `"claude"` when no daemon binary is available).
 */
export async function inspectSetup(
  options: SetupOptions = {},
): Promise<SetupReport> {
  options.signal?.throwIfAborted();
  const home = path.resolve(
    options.home ?? path.join(options.userHome ?? homedir(), ".simplexai"),
  );
  const targetHome = path.resolve(options.targetHome ?? home);
  let failure: string | undefined;
  try {
    const probeEnv = options.env ?? process.env;
    const probeRuntimes = options.probeRuntimes ?? probeRuntimesWithDaemon;
    const host = options.platform ?? process.platform;
    const [inspected, daemonObservations] = await Promise.all([
      runDaemonSetup(["setup-inspect", "--json"], {
        home,
        baseDir: path.join(targetHome, "runtime", "localmodels", "models"),
        signal: options.signal,
        ...(options.env ? { env: options.env } : {}),
        ...(options.daemonExecutable
          ? { daemonExecutable: options.daemonExecutable }
          : {}),
        ...(options.platform ? { platform: options.platform } : {}),
        shareGpu: options.shareGpu ?? DEFAULT_GPU_SHARING,
        ...(options.runDaemon ? { run: options.runDaemon } : {}),
        ...(options.onEvent ? { onEvent: options.onEvent } : {}),
        ...(options.daemonStateDirectory
          ? { daemonStateDirectory: options.daemonStateDirectory }
          : {}),
        timeoutMs: 120000,
      }),
      // Probe only subscription runtimes during setup inspection; Pi is
      // strictly Linger-managed for Local Models and BYOK.
      probeRuntimes({
        runtimes: ["codex", "claude", "antigravity"],
        harnessRoot: path.join(targetHome, "runtime", "harness"),
        env: probeEnv,
        daemonExecutable: options.daemonExecutable,
        platform: options.platform,
        signal: options.signal,
      }),
    ]);
    options.signal?.throwIfAborted();
    if (!inspected) {
      return setupReportWithoutDaemon(daemonObservations, host);
    }
    const payload = parseSetupInspect(inspected.stdout ?? "");
    if (inspected.code !== 0 || !payload?.ok || !payload.report) {
      const cause = payload?.error?.message;
      if (cause)
        options.onEvent?.({
          kind: "log",
          message: `localmodels setup inspect failed: ${cause}`,
        });
      failure = cause;
      throw new Error("Upstream setup failed");
    }
    const choices = modelsFromInspectPayload(payload);
    const value = payload.report as unknown as UpstreamReport;
    if (
      value.schema !== "localmodels.setup-report/v1" ||
      typeof value.stack?.available !== "boolean"
    )
      throw new Error("Invalid upstream report");
    const plan = value.stack.plan;
    if (value.stack.available && !plan)
      throw new Error("Missing upstream plan");
    // Single source of truth: local-daemon owns AI Runtime discovery, version
    // checks and authentication status; localmodels owns hardware and local
    // model eligibility.
    const reportedRuntimes = buildReportedRuntimes(daemonObservations);
    const localModels = resolveSetupLocalModels({
      facts: value.facts,
      stack: value.stack,
      choices,
      library: payload.library,
    });
    const recommendation: SetupChoice = localModels.eligible
      ? "local-models"
      : daemonObservations
        ? recommendRuntimeFromDaemon(daemonObservations, "claude")
        : "claude";
    return {
      hardware: {
        platform: value.facts.platform,
        arch: value.facts.arch,
        totalMemoryBytes: value.facts.ram.total_bytes,
        diskFreeBytes: value.facts.disk.free_bytes,
        gpus: value.facts.gpus.map((g) => {
          const computeCapability = normalizeComputeCapability(
            g.compute_capability,
          );
          return {
            index: g.index,
            name: g.name,
            totalMemoryBytes: g.total_bytes,
            freeMemoryBytes: g.free_bytes,
            busy:
              value.facts.services?.compute_processes?.some(
                (process) => process.gpu_uuid === g.uuid,
              ) ?? false,
            ...(computeCapability ? { computeCapability } : {}),
          };
        }),
      },
      choices: [...setupChoices],
      localModels,
      runtimes: reportedRuntimes,
      recommendation,
    };
  } catch (error) {
    options.signal?.throwIfAborted();
    if (windowsPrivateRefusal(error)) throw error;
    throw Object.assign(
      new Error(
        failure
          ? `The localmodels setup check failed: ${failure}`
          : "The localmodels setup report is unavailable. Check the verified tool installation and retry.",
      ),
      { code: "LOCALMODELS_SETUP_UNAVAILABLE" },
    );
  }
}
