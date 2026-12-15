import { isInkling2MiniModelId } from "@linger/service-kit/featured-models";

import type { Translate } from "@/i18n/language";

import { isAcceleratedEngine, stripEngineSuffix } from "./local-model-engine";
import { localModelsMessages as m } from "./local-models.messages";
import type {
  LocalModel,
  LocalModelPool,
  LocalModelsView,
  LocalModelView,
} from "./local-models-queries";

/**
 * Presentation rules of the Local models page. The Computer decides fit,
 * availability, placement, the recommendation and every memory figure; these
 * rules only order, label and add up what it reported.
 */

/**
 * Every status a model has on one Computer, in list order. The first five
 * are on the Computer (or downloading to it); the last three are not.
 */
export const modelStatuses = [
  "loaded",
  "loading",
  "failed",
  "idle",
  "downloading",
  "available",
  "unavailable",
] as const;

export type ModelStatus = (typeof modelStatuses)[number];

export interface ModelEntry extends LocalModelView {
  status: ModelStatus;
}

/** Whether the Computer reports a memory/VRAM fit shortfall on this model. */
export function hasMemoryFitShortfall(model: LocalModel): boolean {
  return (
    model.fit === "none" ||
    model.availability.reason?.code === "MEMORY_INSUFFICIENT"
  );
}

/**
 * Whether an installed `idle` model is waiting in standby because memory/VRAM
 * is currently insufficient to load it.
 */
export function isStandbyNoRoomModel(model: LocalModel): boolean {
  return (
    model.state === "idle" &&
    (model.note?.code === "NO_ROOM_TO_LOAD" || hasMemoryFitShortfall(model))
  );
}

/**
 * An absent model can be downloaded unless the Computer refuses it or it is
 * larger than this computer could ever hold (`fit` is judged on total
 * capacity). Memory that is merely in use right now does not block a download.
 */
export function modelStatus(model: LocalModel): ModelStatus {
  if (model.state !== "absent") return model.state;
  if (!model.availability.downloadable || model.fit === "none")
    return "unavailable";
  return "available";
}

export type BlockedReason = "disk" | "too_large" | "unsupported";

// The Computer cannot run these whatever their size, and says why.
const unsupportedReasons: ReadonlySet<string> = new Set([
  "PLATFORM_UNSUPPORTED",
  "GPU_UNSUPPORTED",
  "DRIVER_UPDATE_REQUIRED",
  "RUNTIME_DEPENDENCY_MISSING",
  "UNAVAILABLE",
]);

/**
 * Why an unavailable model cannot be downloaded. A reason the person cannot
 * fix comes first: freeing disk space for a model this computer can never run
 * would only mislead, so short of disk is reported only for a model that fits.
 * A stated hardware or software reason wins over size, since such a model has
 * no fit either.
 */
export function blockedReason(model: LocalModel): BlockedReason {
  const code = model.availability.reason?.code;
  if (code && unsupportedReasons.has(code)) return "unsupported";
  if (model.fit === "none" || code === "MEMORY_INSUFFICIENT")
    return "too_large";
  if (code === "DISK_INSUFFICIENT") return "disk";
  return "unsupported";
}

/**
 * Whether a failed model is a download that stopped rather than a load that
 * failed. The library reports a failed model without a record only for a
 * download job that ended and kept its partial, and gives it one of these
 * download codes; such a model resumes with download and is discarded with
 * cancel, while load and remove are refused. Decided by the structured code,
 * never by the error detail.
 */
export function downloadStopped(model: LocalModel): boolean {
  return (
    model.state === "failed" &&
    (model.error?.code === "DOWNLOAD_FAILED" ||
      model.error?.code === "NETWORK_UNAVAILABLE" ||
      model.error?.code === "DISK_INSUFFICIENT")
  );
}

/**
 * Whether the Computer currently holds a model record (loaded, loading, idle,
 * or a failed load, excluding absent rows and stopped partial downloads).
 */
export function isModelOnComputer(
  model: LocalModel,
  status: ModelStatus,
): boolean {
  // A download in progress holds only part of the files.
  return (
    status !== "available" &&
    status !== "unavailable" &&
    status !== "downloading" &&
    !downloadStopped(model)
  );
}

const fitOrder: Record<LocalModel["fit"], number> = {
  gpu: 0,
  none: 2,
  system: 1,
  unified: 0,
};

const PREFERRED_POLY_GSQ_IQ3S_INKLING_ID =
  "inkling-2-mini-gsq-iq3s-poly:gsq-rco-iq3_s";
const PREFERRED_GSQ_IQ3S_INKLING_ID = "inkling-2-mini-gsq-iq3s:gsq-rco-iq3_s";
const PREFERRED_GSQ_IQ3S_QUANT = "GSQ-RCO-IQ3_S";
const PREFERRED_POLY_Q4_INKLING_ID = "inkling-2-mini-q4-poly:ud-q4_k_xl";
const PREFERRED_POLY_Q4_INKLING_QUANT = "UD-Q4_K_XL";
const PREFERRED_INKLING_Q4_ID = "inkling-2-mini:ud-q4_k_m";
const PREFERRED_INKLING_Q4_QUANT = "UD-Q4_K_M";
const PREFERRED_POLY_Q3_INKLING_ID = "inkling-2-mini-q3-poly:ud-q3_k_xl";
const PREFERRED_POLY_Q3_INKLING_QUANT = "UD-Q3_K_XL";
const PREFERRED_INKLING_IQ3_ID = "inkling-2-mini-iq3xxs:ud-iq3_xxs";
const PREFERRED_INKLING_IQ3_QUANT = "UD-IQ3_XXS";
const PREFERRED_POLY_Q2_INKLING_ID = "inkling-2-mini-q2-poly:ud-q2_k_xl";
const PREFERRED_POLY_Q2_INKLING_QUANT = "UD-Q2_K_XL";

/**
 * Fallback Inkling 2 Mini tier order used only when an older Computer does not
 * report structured `suitability_rank` / `best_for_host`. Keeps GSQ-RCO IQ3_S
 * on PolyStrata ahead of legacy tiers rather than falling to rank 0.
 */
function fallbackInklingRank(model: LocalModel): number {
  const id = model.id.toLowerCase();
  const isPoly = isAcceleratedEngine(model);
  const isGsqIq3s =
    id === PREFERRED_POLY_GSQ_IQ3S_INKLING_ID ||
    id === PREFERRED_GSQ_IQ3S_INKLING_ID ||
    model.quant === PREFERRED_GSQ_IQ3S_QUANT ||
    (model.quant_method === "gsq_rco" &&
      model.quant_fidelity === "high_fidelity_compact");
  if (isPoly && isGsqIq3s) return 7;
  if (
    id === PREFERRED_POLY_Q4_INKLING_ID ||
    (isPoly && model.quant === PREFERRED_POLY_Q4_INKLING_QUANT)
  ) {
    return 6;
  }
  if (
    id === PREFERRED_INKLING_Q4_ID ||
    model.quant === PREFERRED_INKLING_Q4_QUANT
  ) {
    return 5;
  }
  if (isGsqIq3s) return 4;
  if (
    id === PREFERRED_POLY_Q3_INKLING_ID ||
    (isPoly && model.quant === PREFERRED_POLY_Q3_INKLING_QUANT)
  ) {
    return 3;
  }
  if (
    id === PREFERRED_INKLING_IQ3_ID ||
    model.quant === PREFERRED_INKLING_IQ3_QUANT
  ) {
    return 2;
  }
  if (
    id === PREFERRED_POLY_Q2_INKLING_ID ||
    (isPoly && model.quant === PREFERRED_POLY_Q2_INKLING_QUANT)
  ) {
    return 1;
  }
  return 0;
}

/** Compares structured `suitability_rank` values (1-based; lower wins). */
function compareSuitabilityRank(left: LocalModel, right: LocalModel): number {
  const aRank = left.suitability_rank;
  const bRank = right.suitability_rank;
  if (aRank !== undefined && bRank !== undefined) return aRank - bRank;
  if (aRank !== undefined) return -1;
  if (bRank !== undefined) return 1;
  return 0;
}

function groupVariantTier(entry: ModelEntry): number {
  switch (entry.status) {
    case "loaded":
      return 0;
    case "loading":
      return 1;
    case "failed":
      return 2;
    case "idle":
      return 3;
    case "downloading":
      return 4;
    case "available":
      return 5;
    case "unavailable":
      // Short of disk only: freeing space makes it downloadable, so it leads
      // the versions this computer can never run.
      if (blockedReason(entry.model) === "disk") return 6;
      return isActionableUnavailableReason(entry.model) ? 7 : 8;
  }
}

function compareGroupVariants(
  a: ModelEntry,
  b: ModelEntry,
  isInklingGroup: boolean,
): number {
  const tierDiffByStatus = groupVariantTier(a) - groupVariantTier(b);
  if (tierDiffByStatus !== 0) return tierDiffByStatus;
  if (a.status === "unavailable" && b.status === "unavailable") {
    if (
      isActionableUnavailableReason(a.model) &&
      isActionableUnavailableReason(b.model)
    ) {
      return compareSuitabilityRank(a.model, b.model);
    }
    const shortfallDiff =
      memoryShortfallBytes(a.model) - memoryShortfallBytes(b.model);
    if (shortfallDiff !== 0) return shortfallDiff;
    const aNeed =
      a.model.availability.reason?.need_bytes ?? a.model.memory_bytes;
    const bNeed =
      b.model.availability.reason?.need_bytes ?? b.model.memory_bytes;
    if (aNeed !== bNeed) return aNeed - bNeed;
  }
  const fitDiff = fitOrder[a.model.fit] - fitOrder[b.model.fit];
  if (fitDiff !== 0) return fitDiff;
  // The catalog's per-tier presentation pick (an 8-16 GiB card's compact
  // build) outranks the one-click default, which stays `recommended`; older
  // Computers omit the field, so the order below is theirs unchanged.
  const tierDiff =
    Number(Boolean(b.model.best_for_tier)) -
    Number(Boolean(a.model.best_for_tier));
  if (tierDiff !== 0) return tierDiff;
  const bestDiff =
    Number(Boolean(b.model.best_for_host)) -
    Number(Boolean(a.model.best_for_host));
  if (bestDiff !== 0) return bestDiff;
  const recDiff = Number(b.model.recommended) - Number(a.model.recommended);
  if (recDiff !== 0) return recDiff;
  const rankDiff = compareSuitabilityRank(a.model, b.model);
  if (rankDiff !== 0) return rankDiff;
  if (isInklingGroup) {
    return fallbackInklingRank(b.model) - fallbackInklingRank(a.model);
  }
  return 0;
}

function isActionableUnavailableReason(model: LocalModel): boolean {
  const code = model.availability.reason?.code;
  return (
    code === "DRIVER_UPDATE_REQUIRED" || code === "RUNTIME_DEPENDENCY_MISSING"
  );
}

function memoryShortfallBytes(model: LocalModel): number {
  const reason = model.availability.reason;
  if (
    reason?.code === "MEMORY_INSUFFICIENT" &&
    reason.need_bytes !== undefined &&
    reason.have_bytes !== undefined
  ) {
    return Math.max(0, reason.need_bytes - reason.have_bytes);
  }
  return reason?.need_bytes ?? model.memory_bytes;
}

/**
 * Picks the best Inkling 2 Mini entry from a Computer's library for the
 * featured spotlight: highest status first, then better hardware fit, then the
 * catalog's per-tier pick (`best_for_tier`), then Computer `best_for_host` /
 * `recommended` / `suitability_rank`, falling back to `fallbackInklingRank`
 * only for older Computers that omit structured ranks. When all variants are
 * unavailable, actionable driver/runtime upgrades come first, followed by the
 * smallest memory shortfall.
 */
export function featuredInklingEntry(
  entries: readonly ModelEntry[],
): ModelEntry | undefined {
  const matching = entries.filter(
    (entry) =>
      isInkling2MiniModelId(entry.model.id) ||
      entry.model.group_id === "inkling-2-mini",
  );
  if (matching.length <= 1) return matching[0];
  return [...matching].sort((a, b) => compareGroupVariants(a, b, true))[0];
}

/**
 * Whether a model is active on the Computer (installed, loading, downloading,
 * or failed), as opposed to absent from disk (`available` or `unavailable`).
 */
export function isActiveOnComputer(status: ModelStatus): boolean {
  return status !== "available" && status !== "unavailable";
}

/**
 * My Models holds what is installed: loaded, loading, standby, or a failed
 * load. Downloads, including stopped ones, belong to the Model Market.
 */
function isInstalled(entry: ModelEntry): boolean {
  return (
    entry.status === "loaded" ||
    entry.status === "loading" ||
    entry.status === "idle" ||
    (entry.status === "failed" && !downloadStopped(entry.model))
  );
}

const FEATURED_INKLING_GROUP_KEY = "featured:inkling-2-mini";

/**
 * Stable grouping key uniting sibling quantizations or engines of the same
 * logical model. Prefers `localmodels`'s structured `group_id`, uniting the
 * featured Inkling 2 Mini family under its spotlight key, and falls back to
 * validated `source_url` or full `id` for older Computers.
 */
export function modelGroupKey(model: LocalModel): string {
  if (isInkling2MiniModelId(model.id) || model.group_id === "inkling-2-mini") {
    return FEATURED_INKLING_GROUP_KEY;
  }
  if (model.group_id) return `group:${model.group_id.toLowerCase()}`;
  const sourceUrl = safeModelSourceUrl(model.source_url);
  if (sourceUrl) return `source:${sourceUrl.toLowerCase()}`;
  return `id:${model.id.toLowerCase()}`;
}

/**
 * Clean model title for a grouped multi-version card: prefers `display_name`
 * from localmodels when present, else removes the trailing `(<quant>)` suffix
 * (tolerating hyphen/space differences such as `GSQ-RCO-IQ3_S` vs
 * `GSQ-RCO IQ3_S`) and any ` · <engine>` suffix.
 */
export function modelBaseName(
  model: Pick<
    LocalModel,
    "display_name" | "engine" | "engine_display_name" | "id" | "name" | "quant"
  >,
): string {
  const explicit = model.display_name?.trim();
  if (explicit) return explicit;
  const name = stripEngineSuffix(model.name.trim(), model);
  if (model.quant) {
    const suffix = ` (${model.quant})`;
    if (
      name.length > suffix.length &&
      name.toLowerCase().endsWith(suffix.toLowerCase())
    ) {
      return name.slice(0, -suffix.length).trimEnd();
    }
    const open = name.lastIndexOf(" (");
    if (open > 0 && name.endsWith(")")) {
      const trailing = name.slice(open + 2, -1);
      const normalize = (value: string) =>
        value.toLowerCase().replace(/[\s_-]+/g, "");
      if (normalize(trailing) === normalize(model.quant)) {
        return name.slice(0, open).trimEnd();
      }
    }
  }
  if (
    isInkling2MiniModelId(model.id) &&
    name.startsWith("Inkling 2 Mini (") &&
    name.endsWith(")")
  ) {
    return "Inkling 2 Mini";
  }
  return name;
}

export interface ModelCardGroup {
  /** Stable key for React rendering, expand state, and variant selection. */
  key: string;
  /** Best-fit variant for this Computer, shown by default. */
  defaultEntry: ModelEntry;
  /** All selectable variants in descending suitability order. */
  variants: ModelEntry[];
}

export interface LibrarySections {
  /** Pinned at the top of the Model Market until it is installed. */
  spotlight?: ModelCardGroup;
  /** The featured model is installed, so it is listed in My Models. */
  featuredInstalled: boolean;
  /** Installed: loaded, loading, standby, or a failed load. */
  myModels: ModelCardGroup[];
  /** Downloadable, downloading, a stopped download, or short of disk space. */
  market: ModelCardGroup[];
  /** Can never be downloaded on this computer: too large or not supported. */
  blocked: ModelCardGroup[];
}

/**
 * Groups ordered entries into logical model cards and page sections:
 * Spotlight (Inkling 2 Mini), My Models, Model Market, and the models this
 * computer cannot download. Extra active variants of the same model stay
 * visible as their own cards so nothing installed or downloading is hidden.
 */
export function buildModelGroups(
  entries: readonly ModelEntry[],
): LibrarySections {
  const grouped = new Map<string, ModelEntry[]>();
  for (const entry of entries) {
    const key = modelGroupKey(entry.model);
    const list = grouped.get(key);
    if (list) list.push(entry);
    else grouped.set(key, [entry]);
  }

  let spotlight: ModelCardGroup | undefined;
  let featuredInstalled = false;
  const myModels: ModelCardGroup[] = [];
  const market: ModelCardGroup[] = [];
  const blocked: ModelCardGroup[] = [];
  const place = (group: ModelCardGroup) => {
    const entry = group.defaultEntry;
    if (isInstalled(entry)) myModels.push(group);
    // Freeing disk space makes a model downloadable, so it stays in the Market.
    else if (
      entry.status === "unavailable" &&
      blockedReason(entry.model) !== "disk"
    )
      blocked.push(group);
    else market.push(group);
  };

  for (const [key, members] of grouped.entries()) {
    const isInklingGroup = key === FEATURED_INKLING_GROUP_KEY;
    const ordered =
      members.length > 1
        ? [...members].sort((a, b) =>
            compareGroupVariants(a, b, isInklingGroup),
          )
        : members;
    const best = ordered[0]!;
    const extraActive = ordered
      .slice(1)
      .filter((item) => isActiveOnComputer(item.status));
    const extraSet = new Set(extraActive);
    const primaryVariants = extraActive.length
      ? ordered.filter((item) => !extraSet.has(item))
      : ordered;
    const primaryGroup: ModelCardGroup = {
      defaultEntry: best,
      key,
      variants: primaryVariants,
    };

    if (key === FEATURED_INKLING_GROUP_KEY && !isInstalled(best)) {
      spotlight = primaryGroup;
    } else {
      if (key === FEATURED_INKLING_GROUP_KEY) featuredInstalled = true;
      place(primaryGroup);
    }

    for (const extra of extraActive) {
      place({
        defaultEntry: extra,
        key: `active:${extra.model.id}`,
        variants: [extra],
      });
    }
  }

  return {
    blocked,
    featuredInstalled,
    market,
    myModels,
    spotlight,
  };
}

/** The library as one list: by status, then recommended / best_for_host, then featured, then fit. */
export function modelEntries(view: LocalModelsView): ModelEntry[] {
  return view.models
    .map((item) => ({ ...item, status: modelStatus(item.model) }))
    .sort(
      (a, b) =>
        modelStatuses.indexOf(a.status) - modelStatuses.indexOf(b.status) ||
        Number(b.model.recommended) - Number(a.model.recommended) ||
        Number(Boolean(b.model.best_for_host)) -
          Number(Boolean(a.model.best_for_host)) ||
        Number(
          isInkling2MiniModelId(b.model.id) ||
            b.model.group_id === "inkling-2-mini",
        ) -
          Number(
            isInkling2MiniModelId(a.model.id) ||
              a.model.group_id === "inkling-2-mini",
          ) ||
        fitOrder[a.model.fit] - fitOrder[b.model.fit],
    );
}

/** The pool a model lives in; none when it fits nowhere or the pool is unreported. */
export function poolOf(view: LocalModelsView, poolId: string | undefined) {
  return poolId === undefined
    ? undefined
    : view.pools.find((pool) => pool.id === poolId);
}

function gpuName(view: LocalModelsView, pool: LocalModelPool) {
  return view.computer.host?.gpus.find((gpu) => gpu.index === pool.gpu_index)
    ?.name;
}

/** A pool's full name: "GPU 0 · RTX 4090", "System memory", "Unified memory". */
export function poolLabel(
  view: LocalModelsView,
  pool: LocalModelPool,
  t: Translate,
) {
  if (pool.kind === "system") return t(m.poolSystem);
  if (pool.kind === "unified") return t(m.poolUnified);
  const name = gpuName(view, pool);
  return name
    ? t(m.gpuIndexNamed, { index: gpuIndex(pool), name })
    : t(m.gpuIndex, { index: gpuIndex(pool) });
}

/** A GPU's number as the Computer reports it, never grouped like a count. */
function gpuIndex(pool: LocalModelPool) {
  return String(pool.gpu_index);
}

/**
 * A pool's short name for status lines: "GPU 0", "system memory", "memory".
 * Undefined without a pool, so no placement is shown.
 */
export function placeName(
  view: LocalModelsView,
  poolId: string | undefined,
  t: Translate,
) {
  const pool = poolOf(view, poolId);
  if (!pool) return undefined;
  if (pool.kind === "gpu") return t(m.gpuIndex, { index: gpuIndex(pool) });
  return t(pool.kind === "system" ? m.placeSystem : m.placeMemory);
}

/**
 * Model and memory sizes always read in GB with at most one decimal, so a
 * small model and an empty pool compare at a glance with the rest: 0.6 GB and
 * 0 GB, not 614.4 MB and 0 B.
 */
export function formatGigabytes(bytes: number, t: Translate) {
  return t(m.gigabytes, { value: Math.round((bytes / 1024 ** 3) * 10) / 10 });
}

export function poolFreeBytes(pool: LocalModelPool) {
  return Math.max(0, pool.total_bytes - pool.used_bytes);
}

/** Memory held by known models and foundation components in one pool. */
export function poolHolderBytes(pool: LocalModelPool) {
  return pool.holders.reduce((sum, holder) => sum + holder.bytes, 0);
}

function poolResidualBytes(pool: LocalModelPool) {
  return Math.max(0, pool.used_bytes - poolHolderBytes(pool));
}

/**
 * Memory in the pool held by other apps (games, browsers, video players)
 * that the user could close. When localmodels lists those apps, only they
 * count; an older localmodels lists none, so the whole residual counts.
 */
export function poolOtherBytes(pool: LocalModelPool) {
  const residual = poolResidualBytes(pool);
  if (pool.external_holders === undefined) return residual;
  const listed = pool.external_holders.reduce(
    (sum, holder) => sum + holder.bytes,
    0,
  );
  return Math.min(residual, listed);
}

/**
 * Used memory that no holder or listed app accounts for, such as an engine
 * holding more than its catalog estimate or the driver and desktop. Closing
 * other apps does not free it.
 */
export function poolUnaccountedBytes(pool: LocalModelPool) {
  return poolResidualBytes(pool) - poolOtherBytes(pool);
}

/** Free memory plus memory currently held by external apps in one pool. */
export function poolReclaimableBytes(pool: LocalModelPool) {
  return poolFreeBytes(pool) + poolOtherBytes(pool);
}

function maxHardwareCapacity(view: LocalModelsView) {
  const gpus = view.pools.filter((pool) => pool.kind === "gpu");
  if (gpus.length) {
    return Math.max(
      ...gpus.map((pool) => pool.total_bytes),
      ...(view.computer.host?.gpus.map((gpu) => gpu.total_bytes) ?? [0]),
    );
  }
  const unifiedOrSystem = view.pools.map((pool) => pool.total_bytes);
  return Math.max(
    view.computer.host?.ram_total_bytes ?? 0,
    ...unifiedOrSystem,
    0,
  );
}

/**
 * Whether an unavailable model failed only because external apps currently
 * hold memory on hardware that could otherwise fit it.
 */
export function memoryReclaimable(
  view: LocalModelsView,
  model: LocalModel,
): boolean {
  const reason = model.availability.reason;
  if (
    reason?.code !== "MEMORY_INSUFFICIENT" ||
    reason.need_bytes === undefined
  ) {
    return false;
  }
  if (reason.memory_kind === "ram") {
    const systemPools = view.pools.filter((pool) => pool.kind === "system");
    const ramCapacity = Math.max(
      view.computer.host?.ram_total_bytes ?? 0,
      ...systemPools.map((pool) => pool.total_bytes),
      0,
    );
    return (
      systemPools.some((pool) => poolOtherBytes(pool) > 0) &&
      reason.need_bytes <= ramCapacity
    );
  }
  const gpus = view.pools.filter((pool) => pool.kind === "gpu");
  const pools = gpus.length ? gpus : view.pools;
  return (
    pools.some((pool) => poolOtherBytes(pool) > 0) &&
    reason.need_bytes <= maxHardwareCapacity(view)
  );
}

export type HostBlockerReason = NonNullable<
  LocalModel["availability"]["reason"]
> & {
  code:
    | "DRIVER_UPDATE_REQUIRED"
    | "RUNTIME_DEPENDENCY_MISSING"
    | "GPU_UNSUPPORTED";
};

const hostBlockerPriority = [
  "DRIVER_UPDATE_REQUIRED",
  "RUNTIME_DEPENDENCY_MISSING",
  "GPU_UNSUPPORTED",
] as const;

/**
 * Host-wide blocker explaining why no local model can be downloaded on this
 * Computer right now (outdated NVIDIA driver, missing runtime library, or
 * unsupported GPU). Null once any model is downloadable or active.
 */
export function hostBlocker(view: LocalModelsView): HostBlockerReason | null {
  if (!view.available || !view.models.length) return null;
  const hasDownloadableOrActive = view.models.some(({ model }) => {
    const status = modelStatus(model);
    return (
      status === "available" ||
      status === "loaded" ||
      status === "loading" ||
      status === "downloading"
    );
  });
  if (hasDownloadableOrActive) return null;
  for (const code of hostBlockerPriority) {
    const match = view.models.find(
      ({ model }) => model.availability.reason?.code === code,
    )?.model.availability.reason;
    if (match && match.code === code) {
      return match as HostBlockerReason;
    }
  }
  return null;
}

type PlannerSnapshot = Pick<LocalModelsView, "snapshot_id" | "observed_at">;

export function plannerSnapshot(view: LocalModelsView): PlannerSnapshot {
  return { snapshot_id: view.snapshot_id, observed_at: view.observed_at };
}

/** Download progress can advance observed_at without running the planner. */
export function hasNewerPlannerSnapshot(
  view: LocalModelsView,
  previous: PlannerSnapshot,
): boolean {
  const before = previous.observed_at
    ? Date.parse(previous.observed_at)
    : undefined;
  const current = view.observed_at ? Date.parse(view.observed_at) : undefined;
  if (before !== undefined && current !== undefined && current < before)
    return false;
  if (previous.snapshot_id || view.snapshot_id) {
    return Boolean(
      view.snapshot_id && view.snapshot_id !== previous.snapshot_id,
    );
  }
  return current !== undefined && (before === undefined || current > before);
}

export interface LocalModelRefusalDetails {
  snapshot?: PlannerSnapshot;
  canForce?: boolean;
  detail?: string;
  freeBytes?: number;
  needBytes?: number;
  pool?: string;
  shortfallBytes?: number;
}

/** Extracts structured refusal fields from TeamHub error details. */
export function parseLocalModelRefusalDetails(
  details: readonly { field: string; reason: string }[] | undefined,
): LocalModelRefusalDetails | undefined {
  if (!details?.length) return undefined;
  const parsed: LocalModelRefusalDetails = {};
  let hasAny = false;
  for (const entry of details) {
    if (entry.field === "pool" && entry.reason.trim()) {
      parsed.pool = entry.reason.trim();
      hasAny = true;
    } else if (entry.field === "detail" && entry.reason.trim()) {
      parsed.detail = entry.reason.trim();
      hasAny = true;
    } else if (
      entry.field === "need_bytes" ||
      entry.field === "free_bytes" ||
      entry.field === "have_bytes" ||
      entry.field === "shortfall_bytes"
    ) {
      const value = Number(entry.reason);
      if (Number.isSafeInteger(value) && value >= 0) {
        if (entry.field === "need_bytes") parsed.needBytes = value;
        else if (entry.field === "free_bytes" || entry.field === "have_bytes")
          parsed.freeBytes = value;
        else parsed.shortfallBytes = value;
        hasAny = true;
      }
    } else if (entry.field === "can_force") {
      if (entry.reason === "true") {
        parsed.canForce = true;
        hasAny = true;
      } else if (entry.reason === "false") {
        parsed.canForce = false;
        hasAny = true;
      }
    }
  }
  return hasAny ? parsed : undefined;
}

/** Additional free memory required to load a model, from structured error or refusal fields. */
export function loadNoRoomShortfallBytes(input?: {
  freeBytes?: number;
  needBytes?: number;
  shortfallBytes?: number;
}): number | undefined {
  if (!input) return undefined;
  if (input.shortfallBytes !== undefined && input.shortfallBytes > 0) {
    return input.shortfallBytes;
  }
  if (
    input.needBytes !== undefined &&
    input.freeBytes !== undefined &&
    input.needBytes > input.freeBytes
  ) {
    return input.needBytes - input.freeBytes;
  }
  return undefined;
}

/** Minimum memory needed for the elastic posture ladder to load a model. */
export function requiredLoadBytes(
  model: Pick<LocalModel, "memory_bytes" | "minimum_memory_bytes">,
): number {
  if (
    model.minimum_memory_bytes !== undefined &&
    model.minimum_memory_bytes > 0
  ) {
    return model.minimum_memory_bytes;
  }
  return model.memory_bytes;
}

export interface LoadCheck {
  canForce?: boolean;
  pool: LocalModelPool;
  needBytes: number;
  freeBytes: number;
  /** Loaded models in the same pool, the ones the user could unload. */
  loaded: ModelEntry[];
  /**
   * What else holds the pool that Make room cannot unload: components and
   * models in another state, by holder.
   */
  kept: LocalModelPool["holders"];
  shortfallBytes?: number;
}

/**
 * Why a model cannot load now, or `null` when its pool reports room for at
 * least its lowest elastic posture rung (`minimum_memory_bytes ?? memory_bytes`).
 */
export function loadCheck(
  view: LocalModelsView,
  model: LocalModel,
): LoadCheck | null {
  const pool = poolOf(view, model.pool);
  const needBytes = requiredLoadBytes(model);
  if (!pool || poolFreeBytes(pool) >= needBytes) return null;
  const loaded = modelEntries(view).filter(
    (entry) =>
      entry.status === "loaded" &&
      entry.model.pool === pool.id &&
      entry.model.id !== model.id,
  );
  return {
    ...(model.error?.can_force !== undefined
      ? { canForce: model.error.can_force }
      : {}),
    freeBytes: poolFreeBytes(pool),
    kept: pool.holders.filter(
      (holder) => !loaded.some((entry) => entry.model.id === holder.id),
    ),
    loaded,
    needBytes,
    pool,
    ...(model.error?.shortfall_bytes !== undefined
      ? { shortfallBytes: model.error.shortfall_bytes }
      : {}),
  };
}

/** Memory freed by unloading these models. */
export function freedBytes(entries: ModelEntry[]) {
  return entries.reduce((sum, entry) => sum + entry.model.memory_bytes, 0);
}

/**
 * The models Make room preselects: the fewest that free enough memory, and
 * among those the fewest an Agent uses. Empty when unloading all of them is
 * still not enough.
 */
export function makeRoomSelection(check: LoadCheck): string[] {
  const deficit = check.needBytes - check.freeBytes;
  const largestFirst = (a: ModelEntry, b: ModelEntry) =>
    b.model.memory_bytes - a.model.memory_bytes;
  const unused = check.loaded
    .filter((entry) => entry.used_by.length === 0)
    .sort(largestFirst);
  const used = check.loaded
    .filter((entry) => entry.used_by.length > 0)
    .sort(largestFirst);
  // For a count and a number of used models, the largest of each group free
  // the most, so checking those picks is exhaustive.
  for (let count = 1; count <= check.loaded.length; count += 1) {
    for (let usedCount = 0; usedCount <= count; usedCount += 1) {
      const pick = [
        ...unused.slice(0, count - usedCount),
        ...used.slice(0, usedCount),
      ];
      if (pick.length === count && freedBytes(pick) >= deficit)
        return pick.map((entry) => entry.model.id);
    }
  }
  return [];
}

/** Whether unloading the selected models makes room. */
export function makesRoom(check: LoadCheck, selectedIds: ReadonlySet<string>) {
  const freed = freedBytes(
    check.loaded.filter((entry) => selectedIds.has(entry.model.id)),
  );
  return check.freeBytes + freed >= check.needBytes;
}

/** Whole-percent download progress. */
export interface DownloadProgressInfo {
  readonly bytes_per_second?: number;
  readonly done_bytes: number;
  readonly source?: string;
  readonly step?: string;
  readonly total_bytes: number;
}

export function downloadProgressPercent(
  download:
    | Pick<DownloadProgressInfo, "done_bytes" | "step" | "total_bytes">
    | undefined,
): number {
  if (!download) return 0;
  if (download.step === "verify" && !download.total_bytes) return 100;
  if (!download.total_bytes) return 0;
  return Math.min(
    100,
    Math.max(0, Math.floor((download.done_bytes / download.total_bytes) * 100)),
  );
}

export function downloadPercent(model: LocalModel) {
  return downloadProgressPercent(model.download);
}

/** Context length in thousands of tokens, or undefined below 1K, so every context label rounds alike. */
export function contextThousands(tokens: number) {
  return tokens < 1024 ? undefined : Math.round(tokens / 1024);
}

/** Context length in thousands of tokens, as model cards write it: 128K. */
export function contextLabel(tokens: number, t: Translate) {
  const thousands = contextThousands(tokens);
  return thousands === undefined
    ? t(m.contextTokens, { tokens })
    : t(m.contextKiloTokens, { thousands });
}

/** Compact slot and context summary for an elastic posture: "1 slot · 32K". */
export function postureSummary(
  posture: NonNullable<LocalModel["effective_posture"]>,
  t: Translate,
) {
  const thousands = contextThousands(posture.context_tokens);
  return t(m.postureSummary, {
    context:
      thousands === undefined
        ? String(posture.context_tokens)
        : t(m.postureContext, { thousands }),
    slots: t(m.postureSlotCount, { count: posture.slots }),
  });
}

/** Names in one line, separated the way the language lists them. */
export function joinList(items: readonly string[], t: Translate) {
  return items.join(t(m.listSeparator));
}

/** Time left as the Models page words it: "45s left", "5m left", "1h 5m left". */
export function formatRemainingTime(seconds: number, t: Translate) {
  if (seconds < 60) return t(m.secondsLeft, { seconds });
  const totalMinutes = Math.ceil(seconds / 60);
  if (totalMinutes < 60) return t(m.minutesLeft, { minutes: totalMinutes });
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  return minutes > 0
    ? t(m.hoursMinutesLeft, { hours, minutes })
    : t(m.hoursLeft, { hours });
}

/** Returns `url` only when it parses as an `https:` URL. */
export function safeModelSourceUrl(url: string | undefined) {
  if (!url) return undefined;
  try {
    const parsed = new URL(url);
    return parsed.protocol === "https:" ? parsed.href : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Candidate local models on disk ordered loaded-first, then host pick
 * (`best_for_host` / `recommended`), then `suitability_rank`, then accelerated
 * engine (`PolyStrata` / `Strata`), falling back to largest memory footprint
 * only for legacy snapshots without structured ranks.
 */
export function localSwitchTargets(view: LocalModelsView): LocalModel[] {
  return view.models
    .map((item) => item.model)
    .filter((model) => model.state === "loaded" || model.state === "idle")
    .sort((left, right) => {
      if (left.state !== right.state) {
        return left.state === "loaded" ? -1 : 1;
      }
      const leftFits = left.fit !== "none";
      const rightFits = right.fit !== "none";
      if (leftFits !== rightFits) {
        return leftFits ? -1 : 1;
      }
      const leftPick = Boolean(left.best_for_host || left.recommended);
      const rightPick = Boolean(right.best_for_host || right.recommended);
      if (leftPick !== rightPick) {
        return leftPick ? -1 : 1;
      }
      const rankDiff = compareSuitabilityRank(left, right);
      if (rankDiff !== 0) return rankDiff;
      const leftAccel = isAcceleratedEngine(left);
      const rightAccel = isAcceleratedEngine(right);
      if (leftAccel !== rightAccel) {
        return leftAccel ? -1 : 1;
      }
      return right.memory_bytes - left.memory_bytes;
    });
}

/**
 * The model a switch to Local model runs by default: a loaded one, else one
 * on disk. None when the Computer has no model downloaded yet.
 */
export function localSwitchTarget(view: LocalModelsView) {
  return localSwitchTargets(view)[0];
}

export interface MemoryTarget {
  refusalSnapshot?: PlannerSnapshot;
  modelId: string;
  modelName: string;
  needBytes: number;
  haveBytes: number;
  poolId?: string;
  switchSource?: boolean;
}

/** A refusal can name a different pool and minimum than the catalog estimate. */
export function memoryTarget(
  view: LocalModelsView,
  model: LocalModel,
  refusal?: LocalModelRefusalDetails,
  switchSource?: boolean,
): MemoryTarget {
  const reason =
    model.availability.reason?.code === "MEMORY_INSUFFICIENT"
      ? model.availability.reason
      : undefined;
  const error =
    model.error?.code === "LOAD_NO_ROOM" ||
    model.error?.code === "MEMORY_INSUFFICIENT"
      ? model.error
      : undefined;
  const have = refusal?.freeBytes ?? error?.free_bytes ?? reason?.have_bytes;
  const kind =
    reason?.memory_kind === "vram"
      ? "gpu"
      : reason?.memory_kind === "ram"
        ? "system"
        : reason?.memory_kind;
  const candidates = view.pools.filter((pool) => !kind || pool.kind === kind);
  if (kind && !candidates.length) {
    candidates.push(...view.pools.filter((pool) => pool.kind === "unified"));
  }
  const requestedPool = refusal?.pool ?? error?.pool;
  const pool = requestedPool
    ? poolOf(view, requestedPool)
    : (candidates.find((pool) => pool.id === model.pool) ??
      candidates.find((pool) => poolFreeBytes(pool) === have) ??
      candidates.sort((a, b) => poolFreeBytes(b) - poolFreeBytes(a))[0]);
  const refusalSnapshot =
    refusal?.freeBytes !== undefined ? refusal.snapshot : undefined;
  const target = {
    refusalSnapshot,
    modelId: model.id,
    modelName: modelBaseName(model),
    needBytes:
      refusal?.needBytes ??
      error?.need_bytes ??
      reason?.need_bytes ??
      requiredLoadBytes(model),
    haveBytes: have ?? 0,
    poolId: requestedPool ?? pool?.id,
    switchSource,
  };
  return { ...target, haveBytes: memoryTargetFreeBytes(view, target) };
}

/** The refusal is newer than the cached pool until another planner run arrives. */
export function memoryTargetFreeBytes(
  view: LocalModelsView,
  target: MemoryTarget,
) {
  if (
    target.refusalSnapshot &&
    !hasNewerPlannerSnapshot(view, target.refusalSnapshot)
  ) {
    return target.haveBytes;
  }
  const pool = poolOf(view, target.poolId);
  return pool ? poolFreeBytes(pool) : target.haveBytes;
}

export interface ExternalMemoryApp {
  appId?: string;
  blockReason?: string;
  bytes: number;
  canClose: boolean;
  key: string;
  name: string;
  processCount: number;
  ramBytes: number;
  vramBytes: number;
}

export function hasExternalHolders(view: LocalModelsView): boolean {
  return (
    view.available && view.pools.some((pool) => pool.external_holders?.length)
  );
}

/** A dual-pool app reports the same RAM/VRAM totals in both rows. Only
 * its bytes in the target pool count toward a particular model's deficit. */
export function collectExternalMemoryApps(
  view: LocalModelsView,
  poolId?: string,
): ExternalMemoryApp[] {
  const apps = new Map<string, ExternalMemoryApp>();
  const visible = new Set<string>();
  for (const pool of view.pools) {
    if (poolId && pool.id !== poolId) continue;
    const gpu = pool.kind === "gpu";
    const threshold = (gpu ? 64 : 256) * 1024 ** 2;
    for (const holder of pool.external_holders ?? []) {
      const key = holder.app_id ?? `legacy:${pool.id}:${holder.name}`;
      if (holder.bytes >= threshold) visible.add(key);
      const prior = apps.get(key);
      const ramBytes = Math.max(
        prior?.ramBytes ?? 0,
        holder.ram_bytes ?? (gpu ? 0 : holder.bytes),
      );
      const vramBytes = Math.max(
        prior?.vramBytes ?? 0,
        holder.vram_bytes ?? (gpu ? holder.bytes : 0),
      );
      apps.set(key, {
        key,
        appId: holder.app_id,
        name: holder.name,
        bytes:
          poolId || pool.kind === "unified"
            ? holder.bytes
            : Math.max(holder.bytes, ramBytes + vramBytes),
        ramBytes,
        vramBytes,
        canClose:
          Boolean(holder.app_id) &&
          holder.can_close === true &&
          prior?.canClose !== false,
        blockReason: holder.block_reason ?? prior?.blockReason,
        processCount: Math.max(
          prior?.processCount ?? 1,
          holder.process_count ?? 1,
        ),
      });
    }
  }
  return [...apps.values()]
    .filter((app) => visible.has(app.key))
    .sort((a, b) => b.bytes - a.bytes || a.name.localeCompare(b.name))
    .slice(0, 10);
}
