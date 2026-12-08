import { isInkling2MiniModelId } from "@linger/service-kit/featured-models";
import {
  LOCAL_MODEL_ID_PATTERN,
  MAX_LOCAL_MODEL_ID_LENGTH,
  isLocalModelId,
} from "@linger/service-kit/local-model-id";
import { normalizeComputeCapability } from "@linger/service-kit/nvidia-driver";
import {
  parseSetupInspect,
  runDaemonSetup,
  SETUP_CHECK_SCHEMA,
  type DaemonSetupRun,
} from "./daemon-setup.js";
import { DEFAULT_GPU_SHARING } from "./setup-selection.js";

/** The id `localmodels` uses for a model (aligned with Go `ValidModelID`). */
export const LIBRARY_MODEL_ID = LOCAL_MODEL_ID_PATTERN;
export const LIBRARY_MODEL_ID_MAX = MAX_LOCAL_MODEL_ID_LENGTH;

export function isLibraryModel(value: unknown): value is string {
  return isLocalModelId(value);
}

/** `inkling-2-mini:UD-Q4_K_M` -> the catalog id and quant `stack plan` takes. */
export function splitLibraryModel(value: string): {
  id: string;
  quant: string;
} {
  if (!isLibraryModel(value)) throw new Error("Invalid local model id.");
  const at = value.indexOf(":");
  if (at < 0) return { id: value, quant: "" };
  return { id: value.slice(0, at), quant: value.slice(at + 1) };
}

export type SetupModelEngine = "llama.cpp" | "polystrata" | "strata" | "mlx";
export type SetupModelEngineDisplayName =
  | "llama.cpp"
  | "PolyStrata"
  | "Strata"
  | "MLX";
export type SetupModelFit = "gpu" | "unified" | "system" | "none";
export type SetupModelQuantMethod =
  | "gsq_rco"
  | "unsloth_dynamic"
  | "qat"
  | "mlx"
  | "standard";
export type SetupModelQuantFidelity =
  | "near_lossless"
  | "high_fidelity_compact"
  | "balanced"
  | "compact"
  | "ultra_compact";
export type SetupModelOffloadMode =
  | "gpu_resident"
  | "hybrid_gpu_ram"
  | "unified"
  | "cpu";
export type SetupModelRecommendationReason =
  | "polystrata_engine"
  | "high_fidelity_compact_quant"
  | "near_lossless_quant"
  | "hybrid_gpu_ram_offload"
  | "fits_low_vram"
  | "smaller_footprint"
  | "long_context"
  | "best_quality_for_hardware"
  | "prefix_cache";

export type SetupModelUnavailableCode =
  | "MEMORY_INSUFFICIENT"
  | "DISK_INSUFFICIENT"
  | "PLATFORM_UNSUPPORTED"
  | "GPU_UNSUPPORTED"
  | "GPU_ARCH_UNSUPPORTED"
  | "DRIVER_UPDATE_REQUIRED"
  | "RUNTIME_DEPENDENCY_MISSING"
  | "UNAVAILABLE";

export interface SetupModelUnavailableReason {
  readonly code: SetupModelUnavailableCode;
  readonly detectedComputeCapability?: string;
  readonly requiredComputeCapability?: string;
  readonly requiredCuda?: string;
}

export interface SetupModelBaselineComparison {
  readonly referenceQuant: string;
  readonly downloadSavedBytes: number;
  readonly memorySavedBytes: number;
  readonly contextDeltaTokens: number;
}

/**
 * One model the setup page can offer, from the kit's own data: the library
 * (`library status`: name, publisher, sizes, engine, quant metadata, whether it
 * fits) joined with the hardware report's estimates (`stack hardware`: quality
 * score and decode speed, both estimates the kit derives for this computer).
 */
export interface SetupModelOption {
  /** Library id, `<catalog id>:<quant>`; what Install passes back. */
  library: string;
  name: string;
  /** Clean base model title without trailing quantization label. */
  displayName?: string;
  /** Stable base-model group identifier uniting sibling quantizations/engines. */
  groupId?: string;
  publisher?: string;
  quant: string;
  /** The kit's model family (`qwen`, `llama`, …, `other`), for its icon. */
  family?: string;
  /** Whether it is the featured release (Inkling 2 Mini), drawn apart. */
  featured?: boolean;
  /**
   * The Hugging Face organization of its `source_url`, lowercased: the
   * publisher's logo when the family has none, as on the Local models page.
   */
  sourceOrg?: string;
  /** Inference engine family serving this build (`polystrata`, `llama.cpp`, …). */
  engine?: SetupModelEngine;
  /** Human-readable engine + version/backend label for tooltips/details. */
  engineLabel?: string;
  /** Display name of the inference engine (`PolyStrata`, `llama.cpp`, …). */
  engineDisplayName?: SetupModelEngineDisplayName;
  /** Additional host RAM used alongside GPU VRAM for hybrid offload engines. */
  hostRamBytes?: number;
  /** Context window in tokens. */
  contextTokens?: number;
  /** Hardware placement fit (`gpu`, `unified`, `system`, `none`). */
  fit?: SetupModelFit;
  /** Memory offload mode (`gpu_resident`, `hybrid_gpu_ram`, `unified`, `cpu`). */
  offloadMode?: SetupModelOffloadMode;
  /** 1-based monotonic per-group preference rank for this host. */
  suitabilityRank?: number;
  /** True on the host's top pick even after download/load. */
  bestForHost?: boolean;
  /** True on the row localmodels presents first for this card's tier. */
  bestForTier?: boolean;
  /** Quantization method family (`gsq_rco`, `unsloth_dynamic`, …). */
  quantMethod?: SetupModelQuantMethod;
  /** Average bits per weight of this quantization. */
  bitsPerWeight?: number;
  /** Plain-language fidelity tier from localmodels. */
  quantFidelity?: SetupModelQuantFidelity;
  /** Structured reason codes explaining this build's fit on this host. */
  recommendationReasons?: SetupModelRecommendationReason[];
  /** Savings compared with the larger Q4-class sibling in the same group. */
  baselineComparison?: SetupModelBaselineComparison;
  /** The kit's quality score for this model, when it has one (0 = unscored). */
  quality?: number;
  /** Estimated single-stream decode speed on this computer, tokens/s. */
  decodeTokS?: number;
  downloadBytes: number;
  memoryBytes: number;
  /** Whether it fits this computer now. */
  fits: boolean;
  /** For a model that does not fit: the memory it needs. */
  needsMemoryBytes?: number;
  /** Whether it can never fit this computer's memory, rather than not fitting now. */
  tooLarge?: boolean;
  /** Why a model cannot be downloaded/run here, when availability reports a structured reason. */
  unavailableReason?: SetupModelUnavailableReason;
  recommended?: boolean;
  role?: "smartest" | "fastest";
}

export interface SetupModels {
  totalMemoryBytes?: number;
  /** Memory free now: the rest is held by the system and other apps. */
  availableMemoryBytes?: number;
  models: SetupModelOption[];
}

interface ModelsOptions {
  shareGpu?: boolean;
  /** The model library of the installation; default the tool home's. */
  baseDir?: string;
  signal?: AbortSignal;
  env?: NodeJS.ProcessEnv;
  daemonExecutable?: string;
  daemonStateDirectory?: string;
  runDaemon?: DaemonSetupRun;
}

const byteCount = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value) && value >= 0;
const text = (value: unknown, max = 120): string | undefined =>
  typeof value === "string" && value.trim() && value.trim().length <= max
    ? value.trim()
    : undefined;
const record = (value: unknown): Record<string, unknown> | undefined =>
  value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
export const GROUP_ID_PATTERN = /^[a-z0-9][a-z0-9._-]*$/;
export const SETUP_ENGINES: ReadonlySet<SetupModelEngine> = new Set([
  "llama.cpp",
  "polystrata",
  "strata",
  "mlx",
]);
export const SETUP_ENGINE_DISPLAY_NAMES: ReadonlySet<SetupModelEngineDisplayName> =
  new Set(["llama.cpp", "PolyStrata", "Strata", "MLX"]);
export const SETUP_FITS: ReadonlySet<SetupModelFit> = new Set([
  "gpu",
  "unified",
  "system",
  "none",
]);
export const SETUP_QUANT_METHODS: ReadonlySet<SetupModelQuantMethod> = new Set([
  "gsq_rco",
  "unsloth_dynamic",
  "qat",
  "mlx",
  "standard",
]);
export const SETUP_QUANT_FIDELITIES: ReadonlySet<SetupModelQuantFidelity> =
  new Set([
    "near_lossless",
    "high_fidelity_compact",
    "balanced",
    "compact",
    "ultra_compact",
  ]);
export const SETUP_OFFLOAD_MODES: ReadonlySet<SetupModelOffloadMode> = new Set([
  "gpu_resident",
  "hybrid_gpu_ram",
  "unified",
  "cpu",
]);
export const SETUP_RECOMMENDATION_REASONS: ReadonlySet<SetupModelRecommendationReason> =
  new Set([
    "polystrata_engine",
    "high_fidelity_compact_quant",
    "near_lossless_quant",
    "hybrid_gpu_ram_offload",
    "fits_low_vram",
    "smaller_footprint",
    "long_context",
    "best_quality_for_hardware",
    "prefix_cache",
  ]);
export const SETUP_MODEL_UNAVAILABLE_CODES: ReadonlySet<SetupModelUnavailableCode> =
  new Set([
    "MEMORY_INSUFFICIENT",
    "DISK_INSUFFICIENT",
    "PLATFORM_UNSUPPORTED",
    "GPU_UNSUPPORTED",
    "GPU_ARCH_UNSUPPORTED",
    "DRIVER_UPDATE_REQUIRED",
    "RUNTIME_DEPENDENCY_MISSING",
    "UNAVAILABLE",
  ]);

const CUDA_VERSION_PATTERN = /^\d+(?:\.\d+){0,2}$/;

function buildUnavailableReason(
  rawCode: unknown,
  detectedCC: unknown,
  requiredCC: unknown,
  requiredCuda: unknown,
): SetupModelUnavailableReason | undefined {
  const codeText = text(rawCode, 64);
  if (!codeText) return undefined;
  const code = SETUP_MODEL_UNAVAILABLE_CODES.has(
    codeText as SetupModelUnavailableCode,
  )
    ? (codeText as SetupModelUnavailableCode)
    : "UNAVAILABLE";
  const detected = normalizeComputeCapability(detectedCC);
  const required = normalizeComputeCapability(requiredCC);
  const cuda = text(requiredCuda, 32);
  return {
    code,
    ...(detected ? { detectedComputeCapability: detected } : {}),
    ...(required ? { requiredComputeCapability: required } : {}),
    ...(cuda && CUDA_VERSION_PATTERN.test(cuda) ? { requiredCuda: cuda } : {}),
  };
}

/** Validates a camelCase `SetupModelUnavailableReason` across desktop IPC. */
export function sanitizeSetupModelUnavailableReason(
  value: unknown,
): SetupModelUnavailableReason | undefined {
  const row = record(value);
  if (!row) return undefined;
  return buildUnavailableReason(
    row.code,
    row.detectedComputeCapability,
    row.requiredComputeCapability,
    row.requiredCuda,
  );
}

export function parseSetupModelEnum<T extends string>(
  value: unknown,
  allowed: ReadonlySet<T>,
): T | undefined {
  const str = text(value, 64);
  return str && allowed.has(str as T) ? (str as T) : undefined;
}

function validateBaselineComparison(
  referenceQuant: unknown,
  downloadSavedBytes: unknown,
  memorySavedBytes: unknown,
  contextDeltaTokens: unknown,
): SetupModelBaselineComparison | undefined {
  const ref = text(referenceQuant, 64);
  if (
    !ref ||
    !byteCount(downloadSavedBytes) ||
    !byteCount(memorySavedBytes) ||
    typeof contextDeltaTokens !== "number" ||
    !Number.isSafeInteger(contextDeltaTokens)
  ) {
    return undefined;
  }
  return {
    referenceQuant: ref,
    downloadSavedBytes,
    memorySavedBytes,
    contextDeltaTokens,
  };
}

function parseBaselineComparison(
  value: unknown,
): SetupModelBaselineComparison | undefined {
  const row = record(value);
  if (!row) return undefined;
  return validateBaselineComparison(
    row.reference_quant,
    row.download_saved_bytes,
    row.memory_saved_bytes,
    row.context_delta_tokens,
  );
}

/** Validates a camelCase `SetupModelBaselineComparison` across desktop IPC. */
export function sanitizeBaselineComparison(
  value: unknown,
): SetupModelBaselineComparison | undefined {
  const row = record(value);
  if (!row) return undefined;
  return validateBaselineComparison(
    row.referenceQuant,
    row.downloadSavedBytes,
    row.memorySavedBytes,
    row.contextDeltaTokens,
  );
}

/** Filters and deduplicates structured recommendation reason codes (max 16). */
export function parseRecommendationReasons(
  value: unknown,
): SetupModelRecommendationReason[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const reasons: SetupModelRecommendationReason[] = [];
  for (const item of value) {
    const parsed = parseSetupModelEnum(item, SETUP_RECOMMENDATION_REASONS);
    if (parsed && !reasons.includes(parsed)) {
      reasons.push(parsed);
      if (reasons.length === 16) break;
    }
  }
  return reasons.length ? reasons : undefined;
}
// `https://huggingface.co/<org>/<repo>` -> `<org>`, lowercased.
const HUGGING_FACE_HOSTS = new Set([
  "huggingface.co",
  "www.huggingface.co",
  "hf.co",
]);
const huggingFaceOrg = (value: unknown): string | undefined => {
  const url = text(value, 500);
  if (!url) return undefined;
  try {
    const parsed = new URL(url);
    if (!HUGGING_FACE_HOSTS.has(parsed.hostname.toLowerCase()))
      return undefined;
    const org = parsed.pathname.split("/").find(Boolean)?.toLowerCase();
    return org && /^[a-z0-9][a-z0-9._-]{0,95}$/.test(org) ? org : undefined;
  } catch {
    return undefined;
  }
};

/**
 * Every model in the kit's catalog for this computer, fitting or not. Reads
 * only; a missing or failing report leaves the list empty, and the page then
 * keeps the planned model alone.
 */
export async function listSetupModels(
  home: string,
  options: Omit<ModelsOptions, "shareGpu"> = {},
): Promise<SetupModels> {
  const inspected = await readDaemonSetupPayload(home, options);
  options.signal?.throwIfAborted();
  return setupModelsFromDocuments(inspected?.library, inspected?.hardware);
}

/** Maps a library-status document and an optional stack-hardware document. */
export function setupModelsFromDocuments(
  library: Record<string, unknown> | undefined,
  hardware: Record<string, unknown> | undefined,
): SetupModels {
  if (library?.schema !== "localmodels.library-status/v1" || !library)
    return { models: [] };
  // Estimates per `<catalog id>:<quant>`: the best card's, which on a Mac is
  // the one unified pool.
  const estimates = new Map<string, { quality?: number; tokS?: number }>();
  const roles = new Map<string, "smartest" | "fastest">();
  const cards = Array.isArray(hardware?.cards) ? hardware.cards : [];
  for (const card of cards) {
    const rows = record(card)?.llm;
    if (!Array.isArray(rows)) continue;
    for (const raw of rows) {
      const row = record(raw);
      const id = text(row?.id, 160);
      const quant = text(row?.quant, 60);
      if (!row || !id || !quant) continue;
      const key = `${id}:${quant}`;
      // The kit scores an unbenchmarked model 0.
      const quality =
        byteCount(row.quality) && row.quality > 0 ? row.quality : undefined;
      const tokS = byteCount(row.decode_tok_s) ? row.decode_tok_s : undefined;
      const known = estimates.get(key);
      if (!known || (tokS ?? 0) > (known.tokS ?? 0))
        estimates.set(key, { quality, tokS });
    }
  }
  for (const raw of Array.isArray(hardware?.picks) ? hardware.picks : []) {
    const pick = record(raw);
    const id = text(pick?.id, 160);
    const quant = text(pick?.quant, 60);
    if (
      id &&
      quant &&
      (pick?.role === "smartest" || pick?.role === "fastest") &&
      !roles.has(`${id}:${quant}`)
    )
      roles.set(`${id}:${quant}`, pick.role);
  }
  const host = record(library.host);
  const models: SetupModelOption[] = [];
  for (const raw of Array.isArray(library.models) ? library.models : []) {
    const model = record(raw);
    if (!model || !isLibraryModel(model.id)) continue;
    const library = model.id;
    const quant = text(model.quant, 60) ?? splitLibraryModel(library).quant;
    if (!byteCount(model.download_bytes)) continue;
    const availability = record(model.availability);
    const reason = record(availability?.reason);
    const loaded = model.state === "loaded";
    const unavailableReason =
      !loaded && availability?.downloadable === false
        ? buildUnavailableReason(
            reason?.code,
            reason?.detected_compute_capability,
            reason?.required_compute_capability,
            reason?.required_cuda,
          )
        : undefined;
    const nonMemoryUnavailable =
      unavailableReason !== undefined &&
      unavailableReason.code !== "MEMORY_INSUFFICIENT";
    const tooLarge =
      !loaded &&
      !nonMemoryUnavailable &&
      (model.fit === "none" ||
        unavailableReason?.code === "MEMORY_INSUFFICIENT" ||
        (availability?.downloadable === false &&
          unavailableReason === undefined));
    const fits =
      loaded ||
      (!tooLarge &&
        availability?.downloadable !== false &&
        model.fits_now !== false);
    const needs = !nonMemoryUnavailable
      ? byteCount(reason?.need_bytes)
        ? reason.need_bytes
        : byteCount(model.minimum_memory_bytes)
          ? model.minimum_memory_bytes
          : undefined
      : undefined;
    const memoryBytes = byteCount(model.memory_bytes)
      ? model.memory_bytes
      : (needs ?? 0);
    const name = text(model.name) ?? library;
    const displayName = text(model.display_name, 120);
    const rawGroupId = text(model.group_id, 120);
    const groupId =
      rawGroupId && GROUP_ID_PATTERN.test(rawGroupId) ? rawGroupId : undefined;
    const estimate = estimates.get(library);
    const role = roles.get(library);
    const publisher = text(model.publisher, 80);
    const family = text(model.family, 20);
    const sourceOrg = huggingFaceOrg(model.source_url);
    const engine = parseSetupModelEnum(model.engine, SETUP_ENGINES);
    const engineLabel = text(model.engine_label, 120);
    const engineDisplayName = parseSetupModelEnum(
      model.engine_display_name,
      SETUP_ENGINE_DISPLAY_NAMES,
    );
    const hostRamBytes =
      byteCount(model.host_ram_bytes) && model.host_ram_bytes > 0
        ? model.host_ram_bytes
        : undefined;
    const contextTokens =
      byteCount(model.context_tokens) && model.context_tokens > 0
        ? model.context_tokens
        : undefined;
    const fit = parseSetupModelEnum(model.fit, SETUP_FITS);
    const offloadMode = parseSetupModelEnum(
      model.offload_mode,
      SETUP_OFFLOAD_MODES,
    );
    const suitabilityRank =
      typeof model.suitability_rank === "number" &&
      Number.isSafeInteger(model.suitability_rank) &&
      model.suitability_rank >= 1
        ? model.suitability_rank
        : undefined;
    const quantMethod = parseSetupModelEnum(
      model.quant_method,
      SETUP_QUANT_METHODS,
    );
    const bitsPerWeight =
      typeof model.bits_per_weight === "number" &&
      Number.isFinite(model.bits_per_weight) &&
      model.bits_per_weight > 0 &&
      model.bits_per_weight <= 32
        ? model.bits_per_weight
        : undefined;
    const quantFidelity = parseSetupModelEnum(
      model.quant_fidelity,
      SETUP_QUANT_FIDELITIES,
    );
    const recommendationReasons = parseRecommendationReasons(
      model.recommendation_reasons,
    );
    const baselineComparison = parseBaselineComparison(
      model.baseline_comparison,
    );
    const qualityScore =
      typeof model.quality_score === "number" &&
      Number.isSafeInteger(model.quality_score) &&
      model.quality_score > 0 &&
      model.quality_score <= 100
        ? model.quality_score
        : undefined;
    const estimatedTokS =
      typeof model.estimated_tokens_per_second === "number" &&
      Number.isFinite(model.estimated_tokens_per_second) &&
      model.estimated_tokens_per_second > 0
        ? model.estimated_tokens_per_second
        : undefined;
    const quality = estimate?.quality ?? qualityScore;
    const decodeTokS = estimate?.tokS ?? estimatedTokS;
    models.push({
      library,
      name,
      ...(displayName ? { displayName } : {}),
      ...(groupId ? { groupId } : {}),
      ...(publisher ? { publisher } : {}),
      quant,
      ...(family ? { family } : {}),
      ...(isInkling2MiniModelId(splitLibraryModel(library).id) ||
      groupId === "inkling-2-mini"
        ? { featured: true }
        : {}),
      ...(sourceOrg ? { sourceOrg } : {}),
      ...(engine ? { engine } : {}),
      ...(engineLabel ? { engineLabel } : {}),
      ...(engineDisplayName ? { engineDisplayName } : {}),
      ...(hostRamBytes !== undefined ? { hostRamBytes } : {}),
      ...(contextTokens !== undefined ? { contextTokens } : {}),
      ...(fit ? { fit } : {}),
      ...(offloadMode ? { offloadMode } : {}),
      ...(suitabilityRank !== undefined ? { suitabilityRank } : {}),
      ...(model.best_for_host === true ? { bestForHost: true } : {}),
      ...(model.best_for_tier === true ? { bestForTier: true } : {}),
      ...(quantMethod ? { quantMethod } : {}),
      ...(bitsPerWeight !== undefined ? { bitsPerWeight } : {}),
      ...(quantFidelity ? { quantFidelity } : {}),
      ...(recommendationReasons ? { recommendationReasons } : {}),
      ...(baselineComparison ? { baselineComparison } : {}),
      ...(quality !== undefined ? { quality } : {}),
      ...(decodeTokS !== undefined ? { decodeTokS } : {}),
      downloadBytes: model.download_bytes,
      memoryBytes,
      fits,
      ...(!fits && needs !== undefined ? { needsMemoryBytes: needs } : {}),
      ...(tooLarge ? { tooLarge: true } : {}),
      ...(unavailableReason ? { unavailableReason } : {}),
      ...(model.recommended === true ? { recommended: true } : {}),
      ...(role ? { role } : {}),
    });
  }
  return {
    ...(byteCount(host?.ram_total_bytes)
      ? { totalMemoryBytes: host.ram_total_bytes }
      : {}),
    ...(byteCount(host?.ram_available_bytes)
      ? { availableMemoryBytes: host.ram_available_bytes }
      : {}),
    models,
  };
}

/**
 * Picks the highest-ranked model that fits this host now from the library
 * catalog, preferring a fitting recommended build, then host/tier picks, then
 * quality and per-group suitability rank (with fixed total-order positions for
 * missing fields) while preserving catalog order on ties.
 */
export function pickBestFittingSetupModel<
  T extends Pick<
    SetupModelOption,
    | "fits"
    | "recommended"
    | "bestForHost"
    | "bestForTier"
    | "quality"
    | "suitabilityRank"
  >,
>(models: readonly T[]): T | undefined {
  const fitting = models.filter((model) => model.fits);
  if (fitting.length === 0) return undefined;
  return [...fitting].sort((a, b) => {
    if (Boolean(a.recommended) !== Boolean(b.recommended)) {
      return a.recommended ? -1 : 1;
    }
    if (Boolean(a.bestForHost) !== Boolean(b.bestForHost)) {
      return a.bestForHost ? -1 : 1;
    }
    if (Boolean(a.bestForTier) !== Boolean(b.bestForTier)) {
      return a.bestForTier ? -1 : 1;
    }
    const qualityDiff = (b.quality ?? -1) - (a.quality ?? -1);
    if (qualityDiff !== 0) return qualityDiff;
    const rankA = a.suitabilityRank ?? Number.POSITIVE_INFINITY;
    const rankB = b.suitabilityRank ?? Number.POSITIVE_INFINITY;
    if (rankA !== rankB) return rankA < rankB ? -1 : 1;
    return 0;
  })[0];
}

/** Whether one model fits now, priced by an offline install plan. */
export interface SetupModelCheck {
  library: string;
  fits: boolean;
  /** The kit's refusal code when it does not fit, e.g. MEMORY_INSUFFICIENT. */
  code?: string;
  memoryBytes?: number;
  ramAvailableBytes?: number;
  downloadBytes?: number;
  diskBytes?: number;
  diskFreeBytes?: number;
}

/**
 * Plans the install for one picked model through
 * `linger-computer-daemon localmodels setup-check`. A model the kit would
 * swap for another, or a plan short of disk, does not fit.
 */
export async function checkSetupModel(
  home: string,
  library: string,
  options: ModelsOptions = {},
): Promise<SetupModelCheck> {
  if (!isLibraryModel(library)) {
    return { library, fits: false, code: "MODEL_UNKNOWN" };
  }
  const result = await runDaemonSetup(["setup-check", library, "--json"], {
    home,
    ...(options.baseDir ? { baseDir: options.baseDir } : {}),
    signal: options.signal,
    ...(options.env ? { env: options.env } : {}),
    ...(options.daemonExecutable
      ? { daemonExecutable: options.daemonExecutable }
      : {}),
    shareGpu: options.shareGpu ?? DEFAULT_GPU_SHARING,
    ...(options.runDaemon ? { run: options.runDaemon } : {}),
    ...(options.daemonStateDirectory
      ? { daemonStateDirectory: options.daemonStateDirectory }
      : {}),
    timeoutMs: 60000,
  });
  options.signal?.throwIfAborted();
  const parsed = record(parseDaemonJson(result?.stdout));
  if (!parsed || parsed.schema !== SETUP_CHECK_SCHEMA) {
    return { library, fits: false, code: "PLAN_FAILED" };
  }
  const code =
    text(parsed.code, 60) ??
    text(record(parsed.error)?.code, 60) ??
    (parsed.fits === true ? undefined : "PLAN_FAILED");
  return {
    library,
    fits: parsed.fits === true,
    ...(code ? { code } : {}),
    ...(byteCount(parsed.memoryBytes)
      ? { memoryBytes: parsed.memoryBytes }
      : {}),
    ...(byteCount(parsed.ramAvailableBytes)
      ? { ramAvailableBytes: parsed.ramAvailableBytes }
      : {}),
    ...(byteCount(parsed.downloadBytes)
      ? { downloadBytes: parsed.downloadBytes }
      : {}),
    ...(byteCount(parsed.diskBytes) ? { diskBytes: parsed.diskBytes } : {}),
    ...(byteCount(parsed.diskFreeBytes)
      ? { diskFreeBytes: parsed.diskFreeBytes }
      : {}),
  };
}

async function readDaemonSetupPayload(
  home: string,
  options: ModelsOptions,
): Promise<
  | {
      library?: Record<string, unknown>;
      hardware?: Record<string, unknown>;
    }
  | undefined
> {
  const result = await runDaemonSetup(["setup-inspect", "--json"], {
    home,
    ...(options.baseDir ? { baseDir: options.baseDir } : {}),
    signal: options.signal,
    ...(options.env ? { env: options.env } : {}),
    ...(options.daemonExecutable
      ? { daemonExecutable: options.daemonExecutable }
      : {}),
    ...(options.runDaemon ? { run: options.runDaemon } : {}),
    ...(options.daemonStateDirectory
      ? { daemonStateDirectory: options.daemonStateDirectory }
      : {}),
    timeoutMs: 120000,
  }).catch((error: unknown) => {
    options.signal?.throwIfAborted();
    if (error instanceof Error && error.name === "AbortError") throw error;
    return undefined;
  });
  options.signal?.throwIfAborted();
  return parseSetupInspect(result?.stdout ?? "");
}

function parseDaemonJson(stdout: string | undefined): unknown {
  if (!stdout?.trim()) return undefined;
  try {
    return JSON.parse(stdout.trim());
  } catch {
    return undefined;
  }
}
