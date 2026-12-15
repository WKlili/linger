import { formatLocale } from "@/i18n/language";

import type {
  LocalModelTelemetryContextFill,
  LocalModelTelemetryEngineKind,
  LocalModelTelemetryGpu,
  LocalModelTelemetryHistory,
  LocalModelTelemetryRecentRequest,
  LocalModelTelemetrySnapshot,
  LocalModelTelemetrySpeed,
} from "./monitor-types";

export const TELEMETRY_HISTORY_CAPACITY = 60;
export const HUMAN_READING_TOK_S = 5.2;

export const DONUT_RADIUS = 50;
export const DONUT_CIRCUMFERENCE = 2 * Math.PI * DONUT_RADIUS;
export const DONUT_ARC_LENGTH = DONUT_CIRCUMFERENCE * 0.75;

export interface EffectiveMonitorHistory {
  readonly bandwidth_gb_s: readonly (number | null)[];
  readonly cpu_util_pct: readonly (number | null)[];
  readonly decode_tok_s: readonly (number | null)[];
  readonly disk_read_mb_s: readonly (number | null)[];
  readonly gpu_power_w: readonly (number | null)[];
  readonly gpu_temp_c: readonly (number | null)[];
  readonly gpu_util_pct: readonly (number | null)[];
  readonly pcie_rx_mb_s: readonly (number | null)[];
  readonly prefill_tok_s: readonly (number | null)[];
  readonly ram_used_bytes: readonly (number | null)[];
  readonly vram_used_bytes: readonly (number | null)[];
}

export interface ClientMonitorBuffers {
  readonly history: EffectiveMonitorHistory;
  readonly lastModelId: string | null;
  readonly workingTempSum: number;
  readonly workingTempCount: number;
  readonly workingPowerSum: number;
  readonly workingPowerCount: number;
}

export interface SparklinePoint {
  readonly x: number;
  readonly y: number;
}

export interface SparklineGeometry {
  readonly areaPath: string;
  readonly hasData: boolean;
  readonly lastPoint: SparklinePoint | null;
  readonly linePath: string;
  readonly maxUsed: number;
}

export interface SpeedBounds {
  readonly decodeMax: number | null;
  readonly decodeMin: number | null;
  readonly prefillMax: number | null;
  readonly prefillMin: number | null;
}

export interface ContextFillDonutMath {
  readonly answerArc: number;
  readonly cachedArc: number;
  readonly clampedPct: number;
  readonly freeTokens: number;
  readonly isHigh: boolean;
  readonly isOverflow: boolean;
  readonly rawPct: number;
  readonly readingArc: number;
  readonly totalTokens: number;
  readonly usedTokens: number;
}

export type AdaptiveHardwareCardId =
  | "gpu-load"
  | "vram"
  | "pcie"
  | "memory-bandwidth"
  | "cpu"
  | "disk"
  | "gpu-temp"
  | "gpu-power";

const EMPTY_SERIES: readonly (number | null)[] = [];

export function createEmptyMonitorBuffers(): ClientMonitorBuffers {
  return {
    history: {
      bandwidth_gb_s: EMPTY_SERIES,
      cpu_util_pct: EMPTY_SERIES,
      decode_tok_s: EMPTY_SERIES,
      disk_read_mb_s: EMPTY_SERIES,
      gpu_power_w: EMPTY_SERIES,
      gpu_temp_c: EMPTY_SERIES,
      gpu_util_pct: EMPTY_SERIES,
      pcie_rx_mb_s: EMPTY_SERIES,
      prefill_tok_s: EMPTY_SERIES,
      ram_used_bytes: EMPTY_SERIES,
      vram_used_bytes: EMPTY_SERIES,
    },
    lastModelId: null,
    workingPowerCount: 0,
    workingPowerSum: 0,
    workingTempCount: 0,
    workingTempSum: 0,
  };
}

function appendBounded(
  series: readonly (number | null)[],
  value: number | null | undefined,
): readonly (number | null)[] {
  const normalized =
    typeof value === "number" && Number.isFinite(value) ? value : null;
  const next = [...series, normalized];
  return next.length > TELEMETRY_HISTORY_CAPACITY
    ? next.slice(next.length - TELEMETRY_HISTORY_CAPACITY)
    : next;
}

function countFinite(series: readonly (number | null)[] | undefined): number {
  if (!series) return 0;
  let count = 0;
  for (const item of series) {
    if (typeof item === "number" && Number.isFinite(item)) count += 1;
  }
  return count;
}

function selectSeries(
  backend: readonly (number | null)[] | undefined,
  fallback: readonly (number | null)[],
): readonly (number | null)[] {
  if (backend && countFinite(backend) >= 2) {
    return backend.length > TELEMETRY_HISTORY_CAPACITY
      ? backend.slice(backend.length - TELEMETRY_HISTORY_CAPACITY)
      : backend;
  }
  if (countFinite(fallback) >= countFinite(backend)) {
    return fallback;
  }
  return backend ?? fallback;
}

/**
 * Updates the client-side 60-tick fallback ring buffers and working-time
 * averages when a new 1 Hz snapshot arrives.
 */
export function advanceClientMonitorBuffers(
  previous: ClientMonitorBuffers,
  snapshot: LocalModelTelemetrySnapshot,
): ClientMonitorBuffers {
  const isGenerating = snapshot.engine_state === "generating";
  const isReading = snapshot.engine_state === "reading";
  const isWorking = isReading || isGenerating;
  const currentModelId = snapshot.active_model?.id ?? null;
  const modelChanged = previous.lastModelId !== currentModelId;
  const baseTempSum = modelChanged ? 0 : previous.workingTempSum;
  const baseTempCount = modelChanged ? 0 : previous.workingTempCount;
  const basePowerSum = modelChanged ? 0 : previous.workingPowerSum;
  const basePowerCount = modelChanged ? 0 : previous.workingPowerCount;
  const gpuTemp = snapshot.hardware.gpu.temp_c;
  const gpuPower = snapshot.hardware.gpu.power_w;
  const addTemp =
    isWorking && typeof gpuTemp === "number" && Number.isFinite(gpuTemp);
  const addPower =
    isWorking && typeof gpuPower === "number" && Number.isFinite(gpuPower);

  return {
    history: {
      bandwidth_gb_s: appendBounded(
        previous.history.bandwidth_gb_s,
        isGenerating ? snapshot.speed.effective_bandwidth_gb_s : null,
      ),
      cpu_util_pct: appendBounded(
        previous.history.cpu_util_pct,
        snapshot.hardware.cpu.util_pct,
      ),
      decode_tok_s: appendBounded(
        previous.history.decode_tok_s,
        isGenerating ? snapshot.speed.decode_now_tok_s : null,
      ),
      disk_read_mb_s: appendBounded(
        previous.history.disk_read_mb_s,
        snapshot.hardware.disk.read_mb_s,
      ),
      gpu_power_w: appendBounded(previous.history.gpu_power_w, gpuPower),
      gpu_temp_c: appendBounded(previous.history.gpu_temp_c, gpuTemp),
      gpu_util_pct: appendBounded(
        previous.history.gpu_util_pct,
        snapshot.hardware.gpu.util_pct,
      ),
      pcie_rx_mb_s: appendBounded(
        previous.history.pcie_rx_mb_s,
        snapshot.hardware.pcie?.rx_mb_s,
      ),
      prefill_tok_s: appendBounded(
        previous.history.prefill_tok_s,
        isReading ? snapshot.speed.prefill_now_tok_s : null,
      ),
      ram_used_bytes: appendBounded(
        previous.history.ram_used_bytes,
        snapshot.hardware.memory.ram_used_bytes,
      ),
      vram_used_bytes: appendBounded(
        previous.history.vram_used_bytes,
        snapshot.hardware.gpu.mem_used_bytes,
      ),
    },
    lastModelId: currentModelId,
    workingPowerCount: basePowerCount + (addPower ? 1 : 0),
    workingPowerSum: basePowerSum + (addPower ? gpuPower : 0),
    workingTempCount: baseTempCount + (addTemp ? 1 : 0),
    workingTempSum: baseTempSum + (addTemp ? gpuTemp : 0),
  };
}

/**
 * Hydrates sparklines immediately from the backend's pre-warmed 60-tick history
 * on tick 1, while seamlessly falling back to the client ring buffer whenever a
 * backend series is shorter or empty.
 */
export function resolveEffectiveHistory(
  backendHistory: LocalModelTelemetryHistory,
  buffers: ClientMonitorBuffers,
): EffectiveMonitorHistory {
  return {
    bandwidth_gb_s: buffers.history.bandwidth_gb_s,
    cpu_util_pct: selectSeries(
      backendHistory.cpu_util_pct,
      buffers.history.cpu_util_pct,
    ),
    decode_tok_s: selectSeries(
      backendHistory.decode_tok_s,
      buffers.history.decode_tok_s,
    ),
    disk_read_mb_s: selectSeries(
      backendHistory.disk_read_mb_s,
      buffers.history.disk_read_mb_s,
    ),
    gpu_power_w: selectSeries(
      backendHistory.gpu_power_w,
      buffers.history.gpu_power_w,
    ),
    gpu_temp_c: selectSeries(
      backendHistory.gpu_temp_c,
      buffers.history.gpu_temp_c,
    ),
    gpu_util_pct: selectSeries(
      backendHistory.gpu_util_pct,
      buffers.history.gpu_util_pct,
    ),
    pcie_rx_mb_s: selectSeries(
      backendHistory.pcie_rx_mb_s,
      buffers.history.pcie_rx_mb_s,
    ),
    prefill_tok_s: selectSeries(
      backendHistory.prefill_tok_s,
      buffers.history.prefill_tok_s,
    ),
    ram_used_bytes: selectSeries(
      backendHistory.ram_used_bytes,
      buffers.history.ram_used_bytes,
    ),
    vram_used_bytes: selectSeries(
      backendHistory.vram_used_bytes,
      buffers.history.vram_used_bytes,
    ),
  };
}

export function resolveWorkingAverages(
  gpu: LocalModelTelemetryGpu,
  buffers: ClientMonitorBuffers,
): { powerAvgW: number | null; tempAvgC: number | null } {
  const tempAvgC =
    gpu.temp_working_avg_c ??
    (buffers.workingTempCount > 0
      ? buffers.workingTempSum / buffers.workingTempCount
      : null);
  const powerAvgW =
    gpu.power_working_avg_w ??
    (buffers.workingPowerCount > 0
      ? buffers.workingPowerSum / buffers.workingPowerCount
      : null);
  return { powerAvgW, tempAvgC };
}

function minMaxPositive(values: readonly number[]): {
  max: number | null;
  min: number | null;
} {
  let min = Infinity;
  let max = -Infinity;
  for (const value of values) {
    if (Number.isFinite(value) && value > 0) {
      if (value < min) min = value;
      if (value > max) max = value;
    }
  }
  if (!Number.isFinite(min) || !Number.isFinite(max)) {
    return { max: null, min: null };
  }
  return { max, min };
}

export function computeSpeedBounds(
  speed: LocalModelTelemetrySpeed,
  recentRequests: readonly LocalModelTelemetryRecentRequest[],
  decodeSeries: readonly (number | null)[],
  prefillSeries: readonly (number | null)[],
): SpeedBounds {
  const requestDecodes = recentRequests
    .map((req) => req.decode_tok_s)
    .filter((v): v is number => typeof v === "number" && v > 0);
  const requestPrefills = recentRequests
    .map((req) => req.prefill_tok_s)
    .filter((v): v is number => typeof v === "number" && v > 0);

  const seriesDecodes = decodeSeries.filter(
    (v): v is number => typeof v === "number" && v > 0,
  );
  const seriesPrefills = prefillSeries.filter(
    (v): v is number => typeof v === "number" && v > 0,
  );

  const fallbackDecode = minMaxPositive(
    requestDecodes.length ? requestDecodes : seriesDecodes,
  );
  const fallbackPrefill = minMaxPositive(
    requestPrefills.length ? requestPrefills : seriesPrefills,
  );

  return {
    decodeMax: speed.decode_max_tok_s ?? fallbackDecode.max,
    decodeMin: speed.decode_min_tok_s ?? fallbackDecode.min,
    prefillMax: speed.prefill_max_tok_s ?? fallbackPrefill.max,
    prefillMin: speed.prefill_min_tok_s ?? fallbackPrefill.min,
  };
}

export function hasAnyFinite(
  series: readonly (number | null)[] | undefined,
): boolean {
  return countFinite(series) > 0;
}

/**
 * Computes crisp straight-segment polyline & closed area paths for an inline
 * SVG sparkline. Gracefully handles empty, all-null, single-point, constant,
 * and gap-containing series without dividing by zero.
 */
export function buildSparklineGeometry(
  series: readonly (number | null)[],
  options: {
    readonly height?: number;
    readonly maxVal?: number;
    readonly minVal?: number;
    readonly padBottom?: number;
    readonly padTop?: number;
    readonly width?: number;
  } = {},
): SparklineGeometry {
  const width = options.width ?? 100;
  const height = options.height ?? 32;
  const padTop = options.padTop ?? 3;
  const padBottom = options.padBottom ?? 2;
  const baselineY = height - padBottom;
  const usableHeight = Math.max(1, baselineY - padTop);

  let observedMax = -Infinity;
  let finiteCount = 0;
  for (const item of series) {
    if (typeof item === "number" && Number.isFinite(item)) {
      finiteCount += 1;
      if (item > observedMax) observedMax = item;
    }
  }
  if (finiteCount === 0) {
    return {
      areaPath: "",
      hasData: false,
      lastPoint: null,
      linePath: "",
      maxUsed: options.maxVal ?? 0,
    };
  }

  const minVal = options.minVal ?? 0;
  const maxUsed =
    options.maxVal !== undefined && options.maxVal > minVal
      ? Math.max(options.maxVal, observedMax)
      : observedMax > minVal
        ? observedMax * 1.08
        : minVal + 1;
  const span = Math.max(1e-6, maxUsed - minVal);

  const count = series.length;
  const xFor = (index: number) =>
    count <= 1 ? width : (index / (count - 1)) * width;
  const yFor = (value: number) => {
    const ratio = Math.min(1, Math.max(0, (value - minVal) / span));
    return baselineY - ratio * usableHeight;
  };

  const segments: SparklinePoint[][] = [];
  let current: SparklinePoint[] = [];

  for (let i = 0; i < count; i += 1) {
    const raw = series[i];
    if (typeof raw === "number" && Number.isFinite(raw)) {
      current.push({ x: roundCoord(xFor(i)), y: roundCoord(yFor(raw)) });
    } else if (current.length > 0) {
      segments.push(current);
      current = [];
    }
  }
  if (current.length > 0) segments.push(current);

  const lineParts: string[] = [];
  const areaParts: string[] = [];
  let lastPoint: SparklinePoint | null = null;

  for (const segment of segments) {
    const first = segment[0]!;
    const last = segment[segment.length - 1]!;
    lastPoint = last;

    if (segment.length === 1) {
      // A single sample renders a short crisp anchor tick rather than vanishing.
      const x0 = roundCoord(Math.max(0, first.x - 2));
      const x1 = roundCoord(Math.min(width, first.x + 2));
      lineParts.push(`M${x0} ${first.y}L${x1} ${first.y}`);
      areaParts.push(
        `M${x0} ${baselineY}L${x0} ${first.y}L${x1} ${first.y}L${x1} ${baselineY}Z`,
      );
      continue;
    }

    const move = `M${first.x} ${first.y}`;
    const rest = segment
      .slice(1)
      .map((pt) => `L${pt.x} ${pt.y}`)
      .join("");
    lineParts.push(`${move}${rest}`);
    areaParts.push(
      `M${first.x} ${baselineY}L${first.x} ${first.y}${rest}L${last.x} ${baselineY}Z`,
    );
  }

  return {
    areaPath: areaParts.join(" "),
    hasData: true,
    lastPoint,
    linePath: lineParts.join(" "),
    maxUsed,
  };
}

function roundCoord(value: number): number {
  return Math.round(value * 100) / 100;
}

/**
 * Computes the 270-degree open-bottom donut gauge arc lengths for Cached,
 * Reading, and Answer context segments.
 */
export function computeContextFillMath(
  fill: LocalModelTelemetryContextFill,
): ContextFillDonutMath {
  const totalTokens = Math.max(0, fill.total_tokens);
  const cached = Math.max(0, fill.cached_tokens);
  const reading = Math.max(0, fill.reading_tokens);
  const answer = Math.max(0, fill.answer_tokens);
  const usedTokens = cached + reading + answer;
  const freeTokens = Math.max(0, totalTokens - usedTokens);

  if (totalTokens <= 0) {
    return {
      answerArc: 0,
      cachedArc: 0,
      clampedPct: 0,
      freeTokens: 0,
      isHigh: false,
      isOverflow: false,
      rawPct: 0,
      readingArc: 0,
      totalTokens: 0,
      usedTokens,
    };
  }

  const rawPct = (usedTokens / totalTokens) * 100;
  const isOverflow = usedTokens > totalTokens;
  const clampedPct = Math.min(100, Math.max(0, rawPct));
  const isHigh = rawPct >= 85;

  // When used exceeds context capacity, normalize segments proportionally to
  // fill the full 270-degree arc without spilling past the open bottom gap.
  const denom = isOverflow ? usedTokens : totalTokens;
  const cachedArc = (cached / denom) * DONUT_ARC_LENGTH;
  const readingArc = (reading / denom) * DONUT_ARC_LENGTH;
  const answerArc = (answer / denom) * DONUT_ARC_LENGTH;

  return {
    answerArc,
    cachedArc,
    clampedPct,
    freeTokens,
    isHigh,
    isOverflow,
    rawPct,
    readingArc,
    totalTokens,
    usedTokens,
  };
}

/**
 * Selects only hardware cards with real telemetry on this host so Apple
 * Silicon UMA never displays a dead PCIe or missing temperature card, while
 * discrete NVIDIA/AMD/Linux/Windows hosts surface full GPU, PCIe, temp, and
 * power telemetry.
 */
export function selectAdaptiveHardwareCards(
  snapshot: LocalModelTelemetrySnapshot,
  history: EffectiveMonitorHistory,
): readonly AdaptiveHardwareCardId[] {
  const { hardware, speed } = snapshot;
  const { cpu, disk, gpu, pcie, unified_memory: unifiedMemory } = hardware;
  const cards: AdaptiveHardwareCardId[] = [];

  if (
    gpu.util_pct != null ||
    gpu.count > 0 ||
    Boolean(gpu.name) ||
    hasAnyFinite(history.gpu_util_pct)
  ) {
    cards.push("gpu-load");
  }

  if (
    (gpu.mem_total_bytes != null && gpu.mem_total_bytes > 0) ||
    gpu.mem_used_bytes != null ||
    hasAnyFinite(history.vram_used_bytes)
  ) {
    cards.push("vram");
  }

  if (unifiedMemory) {
    if (
      speed.effective_bandwidth_gb_s != null ||
      speed.memory_bandwidth_ceiling_gb_s != null ||
      hasAnyFinite(history.bandwidth_gb_s)
    ) {
      cards.push("memory-bandwidth");
    }
  } else if (
    pcie != null &&
    (pcie.gen != null ||
      pcie.width != null ||
      pcie.rx_mb_s != null ||
      pcie.tx_mb_s != null ||
      hasAnyFinite(history.pcie_rx_mb_s))
  ) {
    cards.push("pcie");
  }

  if (
    cpu.util_pct != null ||
    cpu.physical_cores != null ||
    cpu.logical_threads != null ||
    hasAnyFinite(history.cpu_util_pct)
  ) {
    cards.push("cpu");
  }

  if (
    disk.read_mb_s != null ||
    disk.write_mb_s != null ||
    hasAnyFinite(history.disk_read_mb_s)
  ) {
    cards.push("disk");
  }

  if (gpu.temp_c != null || hasAnyFinite(history.gpu_temp_c)) {
    cards.push("gpu-temp");
  }

  if (gpu.power_w != null || hasAnyFinite(history.gpu_power_w)) {
    cards.push("gpu-power");
  }

  return cards;
}

/**
 * Returns balanced Tailwind 12-column span classes for a card at `index` out of
 * `total` cards so desktop rows are always 100% flush with zero orphan gaps.
 */
export function hardwareCardSpanClass(index: number, total: number): string {
  switch (total) {
    case 1:
      return "lg:col-span-12";
    case 2:
      return "lg:col-span-6";
    case 3:
      return "lg:col-span-4";
    case 4:
      return "lg:col-span-3";
    case 5:
      // 3 on top (GPU, Unified Budget, Bandwidth) + 2 wide below (CPU, Disk).
      return index < 3 ? "lg:col-span-4" : "lg:col-span-6";
    case 6:
      return "lg:col-span-4";
    case 7:
      // 4 on top (GPU, VRAM, PCIe, CPU) + 3 below (Disk, Temp, Power).
      return index < 4 ? "lg:col-span-3" : "lg:col-span-4";
    default:
      return "lg:col-span-4";
  }
}

/** Formats token counts concisely like Strata (`28k`, `4.0k`, `35k`, `1.2M`). */
export function formatCompactTokens(tokens: number): string {
  const safe = Math.max(0, Math.round(tokens));
  if (safe < 1_000) return safe.toLocaleString("en-US");
  if (safe < 10_000) return `${(safe / 1_000).toFixed(1)}k`;
  if (safe < 1_000_000) return `${Math.round(safe / 1_000)}k`;
  return `${(safe / 1_000_000).toFixed(1)}M`;
}

/** Formats context windows cleanly (`131072 -> 128K`, `32768 -> 32K`). */
export function formatContextWindow(tokens: number): string {
  if (tokens <= 0) return "0";
  if (tokens >= 1_024 && tokens % 1_024 === 0) {
    return `${tokens / 1_024}K`;
  }
  if (tokens >= 1_000) {
    return `${Math.round(tokens / 1_000)}K`;
  }
  return tokens.toLocaleString("en-US");
}

/** Formats throughput in tok/s: 1 decimal under 100 (trimming .0 on integers when compact), integer with commas >= 100. */
export function formatTokPerSec(
  value: number | null | undefined,
  options: { readonly trimZero?: boolean } = {},
): string {
  if (value == null || !Number.isFinite(value)) return "—";
  if (value >= 100) return Math.round(value).toLocaleString("en-US");
  if (options.trimZero && Math.abs(value - Math.round(value)) < 0.05) {
    return String(Math.round(value));
  }
  if (value >= 10) return value.toFixed(1);
  if (value === 0) return "0.0";
  return value.toFixed(1);
}

/** Formats integer counts with grouping separators. */
export function formatInteger(value: number | null | undefined): string {
  if (value == null || !Number.isFinite(value)) return "—";
  return Math.round(value).toLocaleString("en-US");
}

/** Formats per-request average token figures (`14,604` or `2,395.3`). */
export function formatRequestAverage(value: number | null | undefined): string {
  if (value == null || !Number.isFinite(value)) return "—";
  if (Number.isInteger(value)) return value.toLocaleString("en-US");
  const rounded = Math.round(value * 10) / 10;
  return rounded.toLocaleString("en-US", {
    maximumFractionDigits: 1,
    minimumFractionDigits: Number.isInteger(rounded) ? 0 : 1,
  });
}

const BYTES_PER_GIB = 1_024 ** 3;
const BYTES_PER_MIB = 1_024 ** 2;

export function formatGiBNumber(
  bytes: number | null | undefined,
  options: { readonly trimZero?: boolean } = {},
): string {
  if (bytes == null || !Number.isFinite(bytes)) return "—";
  const gib = bytes / BYTES_PER_GIB;
  if (options.trimZero && Math.abs(gib - Math.round(gib)) < 0.05) {
    return String(Math.round(gib));
  }
  return gib >= 100 ? String(Math.round(gib)) : gib.toFixed(1);
}

export function formatBytesCompact(bytes: number | null | undefined): string {
  if (bytes == null || !Number.isFinite(bytes) || bytes < 0) return "—";
  if (bytes >= BYTES_PER_GIB) {
    return `${formatGiBNumber(bytes, { trimZero: true })} GB`;
  }
  const mib = bytes / BYTES_PER_MIB;
  return `${Math.round(mib)} MB`;
}

export function formatThroughputMbS(mbS: number | null | undefined): {
  readonly unit: "GB/s" | "MB/s";
  readonly value: string;
} {
  if (mbS == null || !Number.isFinite(mbS)) {
    return { unit: "MB/s", value: "—" };
  }
  if (mbS >= 1_000) {
    return { unit: "GB/s", value: (mbS / 1_000).toFixed(1) };
  }
  if (mbS >= 100) {
    return { unit: "MB/s", value: Math.round(mbS).toLocaleString("en-US") };
  }
  return { unit: "MB/s", value: mbS.toFixed(1) };
}

export function formatThroughputInline(mbS: number | null | undefined): string {
  if (mbS == null || !Number.isFinite(mbS)) return "0.0 MB/s";
  if (mbS >= 1_000) {
    return `${Math.round(mbS).toLocaleString("en-US")} MB/s`;
  }
  return `${mbS.toFixed(1)} MB/s`;
}

export function formatDurationSeconds(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) return "—";
  if (seconds < 1) return `${Math.round(seconds * 1_000)}ms`;
  if (seconds < 60) return `${seconds.toFixed(1)}s`;
  const mins = Math.floor(seconds / 60);
  const rem = Math.round(seconds % 60);
  return rem > 0 ? `${mins}m ${rem}s` : `${mins}m`;
}

export function formatSavedDuration(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 1) return "0s";
  if (seconds < 60) return `${Math.round(seconds)}s`;
  const mins = Math.floor(seconds / 60);
  const rem = Math.round(seconds % 60);
  return rem > 0 ? `${mins}m ${rem}s` : `${mins}m`;
}

export function formatClockTime(
  unixMs: number | null | undefined,
  options: {
    readonly includeSeconds?: boolean;
    readonly locale?: string;
  } = {},
): string {
  if (unixMs == null || !Number.isFinite(unixMs) || unixMs <= 0) return "—";
  const locale = options.locale ?? formatLocale();
  const isEnglish = locale.toLowerCase().startsWith("en");
  const date = new Date(unixMs);
  const formatted = new Intl.DateTimeFormat(locale, {
    hour: "2-digit",
    hour12: isEnglish,
    minute: "2-digit",
    ...(options.includeSeconds ? { second: "2-digit" } : {}),
  }).format(date);
  return isEnglish ? formatted.toLowerCase() : formatted;
}

export function readingSpeedMultiplier(
  decodeTokS: number | null | undefined,
): number | null {
  if (decodeTokS == null || !Number.isFinite(decodeTokS) || decodeTokS < 5) {
    return null;
  }
  const ratio = Math.round(decodeTokS / HUMAN_READING_TOK_S);
  return ratio >= 2 ? ratio : null;
}

export function formatEngineLabel(
  engine: LocalModelTelemetryEngineKind,
  version?: string | null,
): string {
  const name =
    engine === "polystrata"
      ? "PolyStrata"
      : engine === "llama.cpp"
        ? "llama.cpp"
        : engine === "strata"
          ? "Strata"
          : engine === "splash"
            ? "Splash"
            : engine === "mlx"
              ? "MLX"
              : "Local engine";
  const cleanVersion = version?.trim();
  if (!cleanVersion) return name;
  const prefixed = /^(?:v|b)\d/iu.test(cleanVersion)
    ? cleanVersion
    : `v${cleanVersion}`;
  return `${name} ${prefixed}`;
}
