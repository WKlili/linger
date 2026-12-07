import { revokeFoundationGpuSharing } from "./foundation-services.js";
import { createHash } from "node:crypto";
import path from "node:path";
import { sleep } from "@linger/service-kit";
import { isLocalModelId } from "@linger/service-kit/local-model-id";
import { sameLocalPiModel } from "@linger/service-kit/local-pi-model";
import { isLibraryModel, pickBestFittingSetupModel } from "./setup-models.js";
import { selectFallbackGpu } from "./setup-plan.js";

import {
  atomicPrivate,
  INSTANCE_BUSY,
  privateDirectory,
  readPrivate,
  type Instance,
} from "./instance.js";
import {
  LOCAL_MODELS_LOCK_WAIT_MS,
  localModelsLockFile,
  localModelsLockRoot,
  withLocalModelsLock,
} from "./local-models-lock.js";
export { LOCAL_MODELS_LOCK_WAIT_MS, localModelsLockFile, withLocalModelsLock };
import type { InstallOutcome, InstallerEvent } from "./events.js";
import {
  isDirectPiByokSource,
  mountSavedByokSource,
  readByokEnvironment,
  type ByokGatewayFailure,
} from "./byok-source.js";
import type { runDaemonModelSource } from "./daemon-model-source.js";
import {
  parseSetupInspect,
  PREPARE_EVENT_SCHEMA,
  runDaemonSetup,
  type DaemonSetupRun,
} from "./daemon-setup.js";
import {
  type GpuMemoryShortfall,
  gpuMemoryShortfall,
} from "./localmodels-failure.js";
import {
  isLibraryModelId,
  isNonRecoverableFailedErrorCode,
  localmodelsBaseDirectory,
  localmodelsPlanFile,
  readOnDiskLoadedLibraryModels,
  readResumeLocalModels,
  runLocalmodels,
  uniqueLibraryModelIds,
  writeResumeLocalModels,
} from "./localmodels-tool.js";
import {
  DEFAULT_GPU_SHARING,
  readGpuSharing,
  writeGpuSharing,
} from "./setup-selection.js";

export interface LocalModelsPlanSummary {
  planId: string;
  gpuIndex: number;
  gpuName: string;
  llm: string;
  contextWindow: number;
  downloadBytes: number;
  diskBytes: number;
  memoryBytes: number;
  components: string[];
  warnings: string[];
}

const PLAN_SCHEMA = "linger.local-model-plan/v1";
const LEGACY_STACK_PLAN_SCHEMA = "localmodels.stack-plan/v1";
const REASON_CODE = /^[a-z][a-z0-9-]{0,63}$/;
const LIBRARY_LOAD_IDLE_TIMEOUT_MS = 240_000;
const LOCK_WAIT_MS = LOCAL_MODELS_LOCK_WAIT_MS;

interface SavedLocalModelPlan {
  schema: typeof PLAN_SCHEMA;
  plan_id: string;
  model_id: string;
  pi_model: string;
  share_gpu: boolean;
  approved: boolean;
  summary: LocalModelsPlanSummary;
}

interface Options {
  shareGpu?: boolean;
  /**
   * The model the person picked in setup, as a library id
   * (`<catalog id>:<quant>`); the plan installs exactly that model.
   */
  localModel?: string;
  localModelsApproval?: string;
  localModelsReplan?: boolean;
  signal: AbortSignal;
  onEvent: (e: InstallerEvent) => void;
}

interface Dependencies {
  localmodels?: typeof runLocalmodels;
  runDaemon?: typeof runDaemonModelSource;
  runLocalModelsDaemon?: DaemonSetupRun;
  daemonExecutable?: string;
  daemonStateDirectory?: string;
  platform?: NodeJS.Platform;
}

interface RestoreDependencies extends Dependencies {
  // How long a restore waits for another holder of the lock, and how often it
  // tries again.
  lockWaitMs?: number;
  lockRetryMs?: number;
  withLock?: typeof withLocalModelsLock;
}

interface ObservedLibraryModel {
  id: string;
  piModel: string;
  name: string;
  contextTokens: number;
  downloadBytes: number;
  memoryBytes: number;
  pool: string;
  state: string;
  fitNone: boolean;
  recommended: boolean;
  downloadable: boolean;
  /** `undefined` when an older library-status/v1 kit omits `fits_now`. */
  fitsNow?: boolean;
  bestForHost?: boolean;
  bestForTier?: boolean;
  quality?: number;
  suitabilityRank?: number;
  license?: string;
}

interface ObservedFailedLibraryModel extends ObservedLibraryModel {
  errorCode?: string;
  errorDetail?: string;
  errorGpuMemory?: GpuMemoryShortfall;
}

interface ObservedLibraryGpu {
  index: number;
  name: string;
  totalMemoryBytes?: number;
  freeMemoryBytes?: number;
}

interface ObservedLibraryHost {
  gpus: ObservedLibraryGpu[];
}

interface ObservedLibraryState {
  host: ObservedLibraryHost;
  loadedModels: ObservedLibraryModel[];
  loadingIds: string[];
  idleModels: ObservedLibraryModel[];
  failedModels: ObservedFailedLibraryModel[];
  allModels: ObservedLibraryModel[];
}

// Library refusals that say a memory pool lacks room; on a `gpu:<index>` pool
// that memory is the graphics card's.
const NO_ROOM_CODES = new Set(["LOAD_NO_ROOM", "MEMORY_INSUFFICIENT"]);

// The free and needed GPU memory of a library error object (an error event or
// a failed status row's `error`), when it refused for room on a GPU pool.
function libraryGpuShortfall(
  record: Record<string, unknown>,
): GpuMemoryShortfall | undefined {
  return typeof record.code === "string" &&
    NO_ROOM_CODES.has(record.code.trim()) &&
    typeof record.pool === "string" &&
    /^gpu:\d+$/.test(record.pool)
    ? gpuMemoryShortfall(record.free_bytes, record.need_bytes)
    : undefined;
}

export function reasonCodeList(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter(
        (item): item is string =>
          typeof item === "string" && REASON_CODE.test(item),
      )
    : [];
}

/**
 * Maps a `localmodels.library-event/v1` progress event from `library download`
 * or `library load` into an installer runtime stage event.
 */
export function stackProgress(value: unknown): InstallerEvent | undefined {
  const event = value as Record<string, unknown> | null;
  if (event?.event !== "progress") return undefined;
  if (event.phase === "load" || event.phase === "warm") {
    return {
      kind: "stage",
      stage: "runtime",
      state: "running",
      message:
        event.phase === "warm"
          ? "Warming up the local model…"
          : "Loading the local model…",
    };
  }
  const count = (key: string) => {
    const n = event?.[key];
    return typeof n === "number" && Number.isSafeInteger(n) && n >= 0
      ? n
      : undefined;
  };
  const done = count("done");
  const total = count("total");
  if (done === undefined || total === undefined || done > total)
    return undefined;
  const rawRate = event.bytes_per_second;
  const rate =
    typeof rawRate === "number" && Number.isFinite(rawRate) && rawRate >= 0
      ? Math.round(rawRate)
      : undefined;
  if (event.phase === "download" || event.phase === "verify") {
    const engine = event.step === "engine";
    return {
      kind: "stage",
      stage: "runtime",
      state: "running",
      message: `${event.phase === "download" ? "Downloading" : "Checking"} ${engine ? "the inference engine" : "the local model"}…`,
      progress: {
        completed: done,
        total,
        unit: "bytes",
        subject: engine ? "engine" : "model",
        ...(rate !== undefined && event.phase === "download"
          ? { bytesPerSecond: rate }
          : {}),
      },
    };
  }
  return undefined;
}

/**
 * Returns the isolated Pi environment for an active local model source,
 * derived from Go Daemon's authoritative `model-source.json`. Bundled Pi
 * discovery stays with the daemon so volatile app-bundle paths are never pinned.
 */
export async function localModelsEnvironment(
  instance: Instance,
): Promise<NodeJS.ProcessEnv> {
  const home = path.resolve(instance.root, "../..");
  const source = await readByokEnvironment(home);
  if (source?.mode !== "local") return {};
  const revision = createHash("sha256")
    .update(
      JSON.stringify({
        runtimeModel: source.runtimeModel,
        environment: source.environment,
      }),
    )
    .digest("hex");
  return {
    ...source.environment,
    LINGER_LOCAL_MODELS_REVISION: revision,
  };
}

function isSafeString(value: unknown, maxLen: number): value is string {
  return (
    typeof value === "string" &&
    value.length < maxLen &&
    ![...value].some((c) => c.charCodeAt(0) < 32 && c !== "\t" && c !== "\n")
  );
}

function parseSavedPlan(raw: string): SavedLocalModelPlan {
  const parsed = JSON.parse(raw) as Partial<SavedLocalModelPlan>;
  const summary = parsed?.summary;
  if (
    parsed?.schema !== PLAN_SCHEMA ||
    typeof parsed.plan_id !== "string" ||
    !/^[a-f0-9]{64}$/.test(parsed.plan_id) ||
    typeof parsed.model_id !== "string" ||
    !isLocalModelId(parsed.model_id) ||
    typeof parsed.share_gpu !== "boolean" ||
    typeof parsed.approved !== "boolean" ||
    !summary ||
    typeof summary !== "object" ||
    summary.planId !== parsed.plan_id ||
    !Number.isSafeInteger(summary.gpuIndex) ||
    summary.gpuIndex < 0 ||
    !isSafeString(summary.gpuName, 1024) ||
    !summary.gpuName ||
    !isSafeString(summary.llm, 1024) ||
    !summary.llm ||
    ![
      summary.contextWindow,
      summary.downloadBytes,
      summary.diskBytes,
      summary.memoryBytes,
    ].every((n) => Number.isSafeInteger(n) && n >= 0) ||
    !Array.isArray(summary.components) ||
    !summary.components.every((x) => isSafeString(x, 4000)) ||
    !Array.isArray(summary.warnings) ||
    !summary.warnings.every((x) => isSafeString(x, 4000))
  )
    throw new Error("Invalid saved local model plan.");
  return {
    schema: PLAN_SCHEMA,
    plan_id: parsed.plan_id,
    model_id: parsed.model_id,
    pi_model: typeof parsed.pi_model === "string" ? parsed.pi_model : "",
    share_gpu: parsed.share_gpu,
    approved: parsed.approved,
    summary,
  };
}

interface LegacyStackPlan {
  readonly modelId?: string;
}

function parseLegacyStackPlan(raw: string): LegacyStackPlan | undefined {
  try {
    const parsed = JSON.parse(raw) as {
      schema?: unknown;
      llm?: { model?: { id?: unknown; quant?: unknown } };
    };
    if (parsed?.schema !== LEGACY_STACK_PLAN_SCHEMA) return undefined;
    const id = parsed.llm?.model?.id;
    const quant = parsed.llm?.model?.quant;
    const candidate =
      typeof id === "string" &&
      typeof quant === "string" &&
      id.trim() !== "" &&
      quant.trim() !== ""
        ? `${id.trim()}:${quant.trim()}`
        : undefined;
    return {
      ...(candidate && isLocalModelId(candidate) ? { modelId: candidate } : {}),
    };
  } catch {
    return undefined;
  }
}

async function adoptLegacyStackPlan(
  home: string,
  legacyPlan: LegacyStackPlan,
  library: ObservedLibraryState,
  shareGpu: boolean,
): Promise<SavedLocalModelPlan | undefined> {
  const installed = new Map<string, ObservedLibraryModel>();
  for (const model of [
    ...library.loadedModels,
    ...library.allModels.filter((m) => library.loadingIds.includes(m.id)),
    ...library.idleModels,
    ...library.failedModels.filter(
      (m) => !isNonRecoverableFailedErrorCode(m.errorCode),
    ),
  ]) {
    if (!installed.has(model.id)) installed.set(model.id, model);
  }
  if (installed.size === 0) return undefined;

  let adoptedId: string | undefined;
  if (legacyPlan.modelId && installed.has(legacyPlan.modelId)) {
    adoptedId = legacyPlan.modelId;
  }
  if (!adoptedId) {
    const resumeIds = uniqueLibraryModelIds([
      ...((await readResumeLocalModels(home)) ?? []),
      ...(await readOnDiskLoadedLibraryModels(home)),
    ]);
    adoptedId = resumeIds.find((id) => installed.has(id));
  }
  if (!adoptedId) {
    const source = await readByokEnvironment(home);
    if (source?.mode === "local" && source.runtimeModel) {
      adoptedId = [...installed.values()].find((m) =>
        sameLocalPiModel(m.piModel, source.runtimeModel),
      )?.id;
    }
  }
  adoptedId ??=
    library.loadedModels[0]?.id ??
    library.loadingIds.find((id) => installed.has(id)) ??
    library.idleModels[0]?.id;
  if (!adoptedId) return undefined;

  const migrated = buildPlanFromLibrary(library, shareGpu, true, adoptedId);
  return migrated ? { ...migrated, approved: true } : undefined;
}

async function readSavedPlan(
  home: string,
): Promise<SavedLocalModelPlan | undefined> {
  const raw = await readPrivate(localmodelsPlanFile(home));
  if (!raw) return undefined;
  return parseSavedPlan(raw);
}

export async function hasSavedLocalModelsPlan(home: string): Promise<boolean> {
  try {
    return (await readSavedPlan(home)) !== undefined;
  } catch {
    return false;
  }
}

export async function readSavedLocalModelId(
  home: string,
): Promise<string | undefined> {
  try {
    return (await readSavedPlan(home))?.model_id;
  } catch {
    return undefined;
  }
}

/**
 * Reports whether this home has local library models recorded for restoration
 * after a quit/upgrade stop or marked `loaded` on disk (e.g. after a reboot or
 * crash).
 */
export async function hasPendingLibraryModelsToRestore(
  home: string,
): Promise<boolean> {
  const resumeModels = await readResumeLocalModels(home);
  if (resumeModels && resumeModels.length > 0) return true;
  return (await readOnDiskLoadedLibraryModels(home)).length > 0;
}
function nonNegativeInt(value: unknown): number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0
    ? value
    : 0;
}

function observeLibraryStatus(
  parsed: Record<string, unknown> | undefined,
): ObservedLibraryState | undefined {
  if (!Array.isArray(parsed?.models)) return undefined;
  const rawHost =
    parsed.host && typeof parsed.host === "object"
      ? (parsed.host as { gpus?: unknown })
      : undefined;
  const gpus: ObservedLibraryGpu[] = Array.isArray(rawHost?.gpus)
    ? rawHost.gpus.flatMap((entry) => {
        if (!entry || typeof entry !== "object") return [];
        const gpu = entry as {
          index?: unknown;
          name?: unknown;
          total_bytes?: unknown;
          free_bytes?: unknown;
        };
        if (
          typeof gpu.index === "number" &&
          Number.isSafeInteger(gpu.index) &&
          gpu.index >= 0 &&
          typeof gpu.name === "string" &&
          gpu.name.trim()
        ) {
          const totalMemoryBytes = nonNegativeInt(gpu.total_bytes);
          const freeMemoryBytes = nonNegativeInt(gpu.free_bytes);
          return [
            {
              index: gpu.index,
              name: gpu.name.trim(),
              ...(totalMemoryBytes > 0 ? { totalMemoryBytes } : {}),
              ...(freeMemoryBytes > 0 ? { freeMemoryBytes } : {}),
            },
          ];
        }
        return [];
      })
    : [];
  const loadedModels: ObservedLibraryModel[] = [];
  const loadingIds: string[] = [];
  const idleModels: ObservedLibraryModel[] = [];
  const failedModels: ObservedFailedLibraryModel[] = [];
  const allModels: ObservedLibraryModel[] = [];
  for (const entry of parsed.models as Record<string, unknown>[]) {
    if (!isLibraryModelId(entry?.id)) continue;
    const availability =
      entry.availability && typeof entry.availability === "object"
        ? (entry.availability as { downloadable?: unknown })
        : undefined;
    const qualityScore =
      typeof entry.quality_score === "number" &&
      Number.isSafeInteger(entry.quality_score) &&
      entry.quality_score > 0 &&
      entry.quality_score <= 100
        ? entry.quality_score
        : undefined;
    const suitabilityRank =
      typeof entry.suitability_rank === "number" &&
      Number.isSafeInteger(entry.suitability_rank) &&
      entry.suitability_rank >= 1
        ? entry.suitability_rank
        : undefined;
    const model: ObservedLibraryModel = {
      id: entry.id,
      piModel: typeof entry.pi_model === "string" ? entry.pi_model : "",
      name:
        typeof entry.name === "string" && entry.name.trim()
          ? entry.name.trim()
          : entry.id,
      contextTokens: nonNegativeInt(entry.context_tokens),
      downloadBytes: nonNegativeInt(entry.download_bytes),
      memoryBytes: nonNegativeInt(entry.memory_bytes),
      pool: typeof entry.pool === "string" ? entry.pool : "",
      state: typeof entry.state === "string" ? entry.state : "",
      fitNone: entry.fit === "none",
      recommended: entry.recommended === true,
      downloadable: availability?.downloadable !== false,
      ...(typeof entry.fits_now === "boolean"
        ? { fitsNow: entry.fits_now }
        : {}),
      ...(entry.best_for_host === true ? { bestForHost: true } : {}),
      ...(entry.best_for_tier === true ? { bestForTier: true } : {}),
      ...(qualityScore !== undefined ? { quality: qualityScore } : {}),
      ...(suitabilityRank !== undefined ? { suitabilityRank } : {}),
      ...(typeof entry.license === "string" && entry.license.trim()
        ? { license: entry.license.trim() }
        : {}),
    };
    allModels.push(model);
    if (entry.state === "loaded") {
      loadedModels.push(model);
    } else if (entry.state === "loading") {
      loadingIds.push(entry.id);
    } else if (entry.state === "idle") {
      idleModels.push(model);
    } else if (entry.state === "failed") {
      const err =
        entry.error &&
        typeof entry.error === "object" &&
        !Array.isArray(entry.error)
          ? (entry.error as Record<string, unknown>)
          : undefined;
      const errorGpuMemory = err ? libraryGpuShortfall(err) : undefined;
      failedModels.push({
        ...model,
        ...(typeof err?.code === "string" && err.code.trim()
          ? { errorCode: err.code.trim() }
          : {}),
        ...(typeof err?.detail === "string" && err.detail.trim()
          ? { errorDetail: err.detail.trim() }
          : {}),
        ...(errorGpuMemory ? { errorGpuMemory } : {}),
      });
    }
  }
  return {
    host: { gpus },
    loadedModels,
    loadingIds,
    idleModels,
    failedModels,
    allModels,
  };
}

function buildPlanFromLibrary(
  library: ObservedLibraryState,
  shareGpu: boolean,
  preferExisting: boolean,
  localModel?: string,
): SavedLocalModelPlan | undefined {
  const usable = (m: ObservedLibraryModel): boolean =>
    m.state === "loaded" ||
    (!m.fitNone && (m.state === "idle" || m.downloadable));
  const confirmedFitting = library.allModels
    .filter((m) => usable(m) && (m.fitsNow === true || m.state === "loaded"))
    .map((m) => ({ ...m, fits: true }));
  // Pre-fits_now kits omit `fits_now`; accept usable recommended rows while
  // skipping rows that explicitly report `fits_now: false`.
  const legacyRecommended = library.allModels
    .filter((m) => usable(m) && m.fitsNow === undefined && m.recommended)
    .map((m) => ({ ...m, fits: true }));
  const picked = localModel
    ? isLibraryModel(localModel)
      ? library.allModels.find((m) => m.id === localModel)
      : undefined
    : ((preferExisting ? library.loadedModels[0] : undefined) ??
      pickBestFittingSetupModel(confirmedFitting) ??
      pickBestFittingSetupModel(legacyRecommended) ??
      library.loadedModels[0]);
  if (!picked) return undefined;

  let gpuIndex = 0;
  let gpuName = "Unified Memory";
  const gpuMatch = /^gpu:(\d+)$/.exec(picked.pool);
  if (gpuMatch) {
    gpuIndex = Number(gpuMatch[1]);
    gpuName =
      library.host.gpus.find((g) => g.index === gpuIndex)?.name ??
      `GPU ${gpuIndex}`;
  } else if (picked.pool === "system") {
    gpuName = "CPU";
  } else if (library.host.gpus.length > 0 && picked.pool !== "unified") {
    const fallbackGpu = selectFallbackGpu(library.host.gpus);
    if (fallbackGpu) {
      gpuIndex = fallbackGpu.index;
      gpuName = fallbackGpu.name;
    }
  }

  const warnings = picked.license ? [`${picked.id}: ${picked.license}`] : [];
  const digestPayload = {
    modelId: picked.id,
    gpuIndex,
    gpuName,
    contextWindow: picked.contextTokens,
    downloadBytes: picked.downloadBytes,
    diskBytes: picked.downloadBytes,
    memoryBytes: picked.memoryBytes,
    shareGpu,
  };
  const planId = createHash("sha256")
    .update(JSON.stringify(digestPayload))
    .digest("hex");
  const summary: LocalModelsPlanSummary = {
    planId,
    gpuIndex,
    gpuName,
    llm: picked.id,
    contextWindow: picked.contextTokens,
    downloadBytes: picked.downloadBytes,
    diskBytes: picked.downloadBytes,
    memoryBytes: picked.memoryBytes,
    components: [picked.id, "Pi"],
    warnings,
  };
  return {
    schema: PLAN_SCHEMA,
    plan_id: planId,
    model_id: picked.id,
    pi_model: picked.piModel,
    share_gpu: shareGpu,
    approved: false,
    summary,
  };
}

/**
 * Plans and installs the recommended local model directly through
 * `localmodels library` without a Bifrost gateway or stack binding.
 * Unapproved plans return `LOCAL_MODELS_APPROVAL_REQUIRED` with the review
 * summary; approved plans download/load the model so the Computer Daemon can
 * expose it directly to Pi.
 */
export async function prepareLocalModels(
  instance: Instance,
  options: Options,
  dependencies: Dependencies = {},
): Promise<InstallOutcome | undefined> {
  options.signal.throwIfAborted();
  const action = (
    code: string,
    message: string,
    extra: {
      summary?: LocalModelsPlanSummary;
      causeCode?: string;
      gpuMemory?: GpuMemoryShortfall;
      reasons?: string[];
    } = {},
  ): InstallOutcome => ({
    code: 4,
    state: "action_required",
    message,
    details: {
      code,
      ...(extra.causeCode ? { causeCode: extra.causeCode } : {}),
      ...(extra.gpuMemory ? { gpuMemory: extra.gpuMemory } : {}),
      ...(extra.summary ? { localModelsPlan: extra.summary } : {}),
      ...(extra.reasons?.length ? { reasons: extra.reasons } : {}),
    },
  });
  if (options.localModelsReplan && options.localModelsApproval)
    return action(
      "LOCAL_MODELS_RECOVERY_REQUIRED",
      "Reviewing a new plan and approving it must be separate requests.",
    );

  const home = path.resolve(instance.root, "../..");
  const root = localModelsLockRoot(home);
  const planFile = localmodelsPlanFile(home);
  await privateDirectory(root);
  await privateDirectory(localmodelsBaseDirectory(home));

  return (async () => {
    let saved: SavedLocalModelPlan | undefined;
    let legacyPlan: LegacyStackPlan | undefined;
    let corruptSavedPlan = false;
    const rawSaved = await readPrivate(planFile);
    if (rawSaved !== undefined) {
      try {
        saved = parseSavedPlan(rawSaved);
      } catch {
        legacyPlan = parseLegacyStackPlan(rawSaved);
        if (!legacyPlan) corruptSavedPlan = true;
      }
    }

    if (options.shareGpu === false) {
      try {
        await revokeFoundationGpuSharing(
          instance,
          { home, mainPlan: saved !== undefined, signal: options.signal },
          { run: dependencies.localmodels },
        );
      } catch {
        options.signal.throwIfAborted();
        return action(
          "GPU_SHARING_REVOCATION_FAILED",
          "GPU sharing revocation could not be confirmed. Existing models were not stopped; retry before approving a plan.",
        );
      }
    }
    if (options.shareGpu !== undefined)
      await writeGpuSharing(instance, options.shareGpu);
    const shareGpu =
      options.shareGpu ??
      (await readGpuSharing(instance)) ??
      DEFAULT_GPU_SHARING;

    if (corruptSavedPlan && !options.localModelsReplan) {
      return action(
        "LOCAL_MODELS_RECOVERY_REQUIRED",
        "The saved local model plan could not be read with the current release. Review a new plan; existing resources were preserved.",
        { causeCode: "STACK_PLAN_INVALID" },
      );
    }
    if (!saved && options.localModelsApproval) {
      return action(
        "LOCAL_MODELS_APPROVAL_REQUIRED",
        "The approved local model plan does not exist. Generate and review a plan first.",
      );
    }

    const libraryDocument = await readPrepareLibrary(
      home,
      options,
      dependencies,
    );
    if (libraryDocument === "daemon_unavailable") {
      return action(
        "LOCAL_MODELS_UNAVAILABLE",
        "The Computer daemon cannot prepare local models yet. Existing resources were preserved.",
        { causeCode: "DAEMON_UNAVAILABLE" },
      );
    }
    const library = observeLibraryStatus(libraryDocument);
    if (!library) {
      return action(
        "LOCAL_MODELS_UNAVAILABLE",
        "Could not inspect the local model library. Existing resources were preserved.",
      );
    }

    if (
      !saved &&
      legacyPlan &&
      !options.localModelsReplan &&
      !options.localModel &&
      !options.localModelsApproval
    ) {
      const migrated = await adoptLegacyStackPlan(
        home,
        legacyPlan,
        library,
        shareGpu,
      );
      if (migrated) {
        await atomicPrivate(planFile, JSON.stringify(migrated, null, 2));
        saved = migrated;
      }
    }

    const otherModel =
      !!options.localModel &&
      !options.localModelsApproval &&
      saved?.model_id !== options.localModel;
    if (!saved || options.localModelsReplan || otherModel) {
      const nextPlan = buildPlanFromLibrary(
        library,
        shareGpu,
        !options.localModelsReplan && !options.localModel,
        options.localModel,
      );
      if (!nextPlan) {
        return action(
          "LOCAL_MODELS_UNAVAILABLE",
          options.localModel
            ? "The chosen local model is not available in the local model library. Existing resources were preserved."
            : "No verified local model fits this computer right now. Existing resources were preserved.",
        );
      }
      await atomicPrivate(planFile, JSON.stringify(nextPlan, null, 2));
      return action(
        "LOCAL_MODELS_APPROVAL_REQUIRED",
        "Review the local model plan before installing.",
        { summary: nextPlan.summary },
      );
    }

    if (saved.share_gpu !== shareGpu) {
      return action(
        "LOCAL_MODELS_RECOVERY_REQUIRED",
        "Local model resource choices changed since the plan was approved. Review a new plan; existing resources were preserved.",
      );
    }

    if (!saved.approved && options.localModelsApproval !== saved.plan_id) {
      return action(
        "LOCAL_MODELS_APPROVAL_REQUIRED",
        "Review the local model plan before installing.",
        { summary: saved.summary },
      );
    }

    const modelId = saved.model_id;
    const alreadyLoaded = library.loadedModels.find((m) => m.id === modelId);
    if (alreadyLoaded) {
      if (!saved.approved || saved.pi_model !== alreadyLoaded.piModel) {
        await atomicPrivate(
          planFile,
          JSON.stringify(
            { ...saved, approved: true, pi_model: alreadyLoaded.piModel },
            null,
            2,
          ),
        );
      }
      return undefined;
    }

    const prepared = await executePreparedModel(
      home,
      modelId,
      options,
      dependencies,
    );
    if (prepared.downloaded || prepared.ok) {
      await atomicPrivate(
        planFile,
        JSON.stringify(
          {
            ...saved,
            approved: true,
            ...(prepared.piModel ? { pi_model: prepared.piModel } : {}),
          },
          null,
          2,
        ),
      );
    }
    if (prepared.ok) {
      options.onEvent({
        kind: "stage",
        stage: "runtime",
        state: "succeeded",
        message: "The local model and Pi connection are ready.",
      });
      return undefined;
    }
    return action("LOCAL_MODELS_RECOVERY_REQUIRED", prepared.message, {
      ...(prepared.causeCode ? { causeCode: prepared.causeCode } : {}),
      ...(prepared.gpuMemory ? { gpuMemory: prepared.gpuMemory } : {}),
    });
  })();
}

async function readPrepareLibrary(
  home: string,
  options: { signal: AbortSignal; onEvent: (event: InstallerEvent) => void },
  dependencies: Dependencies,
): Promise<Record<string, unknown> | "daemon_unavailable" | undefined> {
  let result: Awaited<ReturnType<typeof runDaemonSetup>>;
  try {
    result = await runDaemonSetup(["setup-inspect", "--json"], {
      home,
      signal: options.signal,
      ...(dependencies.daemonExecutable
        ? { daemonExecutable: dependencies.daemonExecutable }
        : {}),
      ...(dependencies.runLocalModelsDaemon
        ? { run: dependencies.runLocalModelsDaemon }
        : {}),
      ...(dependencies.daemonStateDirectory
        ? { daemonStateDirectory: dependencies.daemonStateDirectory }
        : {}),
      onEvent: options.onEvent,
      timeoutMs: 120_000,
    });
  } catch (error: unknown) {
    options.signal.throwIfAborted();
    if (error instanceof Error && error.name === "AbortError") throw error;
    return undefined;
  }
  if (!result) return "daemon_unavailable";
  return parseSetupInspect(result.stdout ?? "")?.library;
}

async function executePreparedModel(
  home: string,
  modelId: string,
  options: { signal: AbortSignal; onEvent: (event: InstallerEvent) => void },
  dependencies: Dependencies,
): Promise<{
  ok: boolean;
  downloaded: boolean;
  message: string;
  causeCode?: string;
  gpuMemory?: GpuMemoryShortfall;
  piModel?: string;
}> {
  let buffer = "";
  let failure:
    | {
        code?: string;
        detail?: string;
        gpuMemory?: GpuMemoryShortfall;
        downloaded?: boolean;
      }
    | undefined;
  let piModel: string | undefined;
  let downloaded = false;
  options.onEvent({
    kind: "stage",
    stage: "runtime",
    state: "running",
    message: `Preparing local model ${modelId}…`,
  });
  const handleLine = (line: string) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(trimmed) as Record<string, unknown>;
    } catch {
      return;
    }
    if (parsed.schema !== PREPARE_EVENT_SCHEMA && parsed.event !== "progress")
      return;
    const progress = stackProgress(parsed);
    if (progress) options.onEvent(progress);
    if (parsed.event === "error") {
      const code = typeof parsed.code === "string" ? parsed.code : undefined;
      const detail =
        typeof parsed.detail === "string" ? parsed.detail : undefined;
      const gpuMemory =
        parsed.gpuMemory && typeof parsed.gpuMemory === "object"
          ? gpuMemoryShortfall(
              (parsed.gpuMemory as { freeBytes?: unknown }).freeBytes,
              (parsed.gpuMemory as { requiredBytes?: unknown }).requiredBytes,
            )
          : libraryGpuShortfall(parsed);
      failure = {
        code,
        detail,
        ...(gpuMemory ? { gpuMemory } : {}),
        downloaded: parsed.downloaded === true,
      };
    }
    if (parsed.event === "result" && parsed.ok === true) {
      if (typeof parsed.pi_model === "string") piModel = parsed.pi_model;
      if (parsed.downloaded === true) downloaded = true;
    }
  };
  const result = await runDaemonSetup(["prepare", modelId, "--jsonl"], {
    home,
    signal: options.signal,
    ...(dependencies.daemonExecutable
      ? { daemonExecutable: dependencies.daemonExecutable }
      : {}),
    ...(dependencies.runLocalModelsDaemon
      ? { run: dependencies.runLocalModelsDaemon }
      : {}),
    ...(dependencies.daemonStateDirectory
      ? { daemonStateDirectory: dependencies.daemonStateDirectory }
      : {}),
    onEvent: options.onEvent,
    capture: false,
    idleTimeoutMs: LIBRARY_LOAD_IDLE_TIMEOUT_MS,
    onOutput: (chunk) => {
      buffer += chunk;
      for (;;) {
        const newline = buffer.indexOf("\n");
        if (newline < 0) break;
        handleLine(buffer.slice(0, newline));
        buffer = buffer.slice(newline + 1);
      }
    },
  });
  if (buffer.trim()) handleLine(buffer);
  if (result && result.code === 0 && !failure) {
    return { ok: true, downloaded, message: "", piModel };
  }
  return {
    ok: false,
    downloaded: downloaded || failure?.downloaded === true,
    message: failure?.detail || `Could not prepare local model ${modelId}.`,
    ...(failure?.code ? { causeCode: failure.code } : {}),
    ...(failure?.gpuMemory ? { gpuMemory: failure.gpuMemory } : {}),
    ...(piModel ? { piModel } : {}),
  };
}

// Runs `callback` under the local model lock, waiting for another holder.
// Returns undefined when the wait runs out.
async function waitForLocalModelsLock<T>(
  home: string,
  callback: () => Promise<T>,
  signal: AbortSignal,
  dependencies: RestoreDependencies,
): Promise<{ value: T } | undefined> {
  const lock = dependencies.withLock ?? withLocalModelsLock;
  const deadline = Date.now() + (dependencies.lockWaitMs ?? LOCK_WAIT_MS);
  for (;;) {
    try {
      // This loop is the wait; the lock's own short retry adds nothing.
      return { value: await lock(home, callback, { busyWindowMs: 0 }) };
    } catch (error) {
      if ((error as { code?: unknown }).code !== INSTANCE_BUSY) throw error;
      if (Date.now() >= deadline) return undefined;
      await sleep(dependencies.lockRetryMs ?? 1000, signal);
    }
  }
}

/**
 * Reconciles a saved BYOK source on resume. Direct-Pi BYOK needs no separate
 * gateway process, so a state already targeting direct Pi returns immediately
 * without acquiring the local models lock. Legacy Bifrost or non-Pi BYOK state
 * is migrated once under the lock.
 */
export async function restoreByokSource(
  home: string,
  options: { signal: AbortSignal; onEvent: (e: InstallerEvent) => void },
  dependencies: RestoreDependencies = {},
): Promise<ByokGatewayFailure | undefined> {
  const source = await readByokEnvironment(home);
  if (source?.mode !== "byok") return undefined;
  if (isDirectPiByokSource(home, source, dependencies.platform))
    return undefined;
  const held = await waitForLocalModelsLock(
    home,
    async () => {
      const onDiskLoaded = await readOnDiskLoadedLibraryModels(home);
      if (onDiskLoaded.length > 0) {
        const existing = await readResumeLocalModels(home);
        await writeResumeLocalModels(home, [
          ...(existing ?? []),
          ...onDiskLoaded,
        ]).catch(() => undefined);
      }
      return mountSavedByokSource(home, source, options, dependencies);
    },
    options.signal,
    dependencies,
  );
  const failure: ByokGatewayFailure | undefined = held
    ? held.value
    : {
        code: "LOCAL_MODELS_BUSY",
        message: "Another local model operation is still running.",
      };
  if (failure)
    options.onEvent({
      kind: "log",
      message: `${failure.message} (${failure.code}) The Computer reconciles the BYOK profile before the next Run once the endpoint is reachable.`,
    });
  return failure;
}
