import { describe, expect, it } from "vitest";

import {
  advanceClientMonitorBuffers,
  buildSparklineGeometry,
  computeContextFillMath,
  createEmptyMonitorBuffers,
  DONUT_ARC_LENGTH,
  formatClockTime,
  formatCompactTokens,
  formatContextWindow,
  formatThroughputMbS,
  formatTokPerSec,
  hardwareCardSpanClass,
  readingSpeedMultiplier,
  resolveEffectiveHistory,
  resolveWorkingAverages,
  selectAdaptiveHardwareCards,
} from "../monitor-math";
import {
  makeAppleUmaSnapshot,
  makeDiscreteRtxSnapshot,
} from "./monitor-fixtures";

describe("monitor-math", () => {
  describe("buildSparklineGeometry", () => {
    it("handles empty and all-null series cleanly", () => {
      expect(buildSparklineGeometry([]).hasData).toBe(false);
      expect(buildSparklineGeometry([null, null, null]).hasData).toBe(false);
    });

    it("renders a short crisp segment for a single finite point", () => {
      const result = buildSparklineGeometry([null, 42, null]);
      expect(result.hasData).toBe(true);
      expect(result.linePath).toMatch(/^M[\d.]+ [\d.]+L[\d.]+ [\d.]+$/);
      expect(result.lastPoint).not.toBeNull();
    });

    it("preserves null gaps as separate subpaths without NaN coordinates", () => {
      const result = buildSparklineGeometry([10, 20, null, 30, 40], {
        maxVal: 100,
      });
      expect(result.hasData).toBe(true);
      expect(result.linePath.split("M")).toHaveLength(3);
      expect(result.linePath).not.toContain("NaN");
      expect(result.areaPath).not.toContain("NaN");
    });

    it("handles constant zero and full-scale flatlines without divide-by-zero", () => {
      const zeros = buildSparklineGeometry([0, 0, 0]);
      expect(zeros.hasData).toBe(true);
      expect(zeros.linePath).not.toContain("NaN");

      const full = buildSparklineGeometry([100, 100, 100], { maxVal: 100 });
      expect(full.hasData).toBe(true);
      expect(full.lastPoint?.y).toBe(3);
    });
  });

  describe("computeContextFillMath", () => {
    it("handles zero total context safely", () => {
      const math = computeContextFillMath({
        answer_tokens: 0,
        cached_tokens: 0,
        free_tokens: 0,
        reading_tokens: 0,
        source: "none",
        total_tokens: 0,
        utilization_pct: 0,
      });
      expect(math.rawPct).toBe(0);
      expect(math.cachedArc).toBe(0);
      expect(math.isOverflow).toBe(false);
    });

    it("computes normal proportional 270-degree arcs", () => {
      const math = computeContextFillMath({
        answer_tokens: 2_500,
        cached_tokens: 28_000,
        free_tokens: 96_572,
        reading_tokens: 4_000,
        source: "live",
        total_tokens: 131_072,
        utilization_pct: 26.3,
      });
      expect(Math.round(math.rawPct)).toBe(26);
      expect(math.isHigh).toBe(false);
      expect(math.isOverflow).toBe(false);
      expect(math.cachedArc + math.readingArc + math.answerArc).toBeCloseTo(
        (34_500 / 131_072) * DONUT_ARC_LENGTH,
        2,
      );
    });

    it("caps arcs cleanly within 270 degrees when used tokens exceed context", () => {
      const math = computeContextFillMath({
        answer_tokens: 10_000,
        cached_tokens: 120_000,
        free_tokens: 0,
        reading_tokens: 20_000,
        source: "live",
        total_tokens: 131_072,
        utilization_pct: 100,
      });
      expect(math.isOverflow).toBe(true);
      expect(math.isHigh).toBe(true);
      expect(math.rawPct).toBeGreaterThan(100);
      expect(math.cachedArc + math.readingArc + math.answerArc).toBeCloseTo(
        DONUT_ARC_LENGTH,
        2,
      );
    });
  });

  describe("selectAdaptiveHardwareCards & grid balance", () => {
    it("selects all 7 discrete NVIDIA cards and balances them into 4 + 3 flush rows", () => {
      const snapshot = makeDiscreteRtxSnapshot();
      const history = resolveEffectiveHistory(
        snapshot.history,
        createEmptyMonitorBuffers(),
      );
      const cards = selectAdaptiveHardwareCards(snapshot, history);
      expect(cards).toEqual([
        "gpu-load",
        "vram",
        "pcie",
        "cpu",
        "disk",
        "gpu-temp",
        "gpu-power",
      ]);
      expect(hardwareCardSpanClass(0, 7)).toBe("lg:col-span-3");
      expect(hardwareCardSpanClass(3, 7)).toBe("lg:col-span-3");
      expect(hardwareCardSpanClass(4, 7)).toBe("lg:col-span-4");
      expect(hardwareCardSpanClass(6, 7)).toBe("lg:col-span-4");
    });

    it("replaces dead PCIe with Memory Bandwidth on Apple Silicon UMA and omits missing temp/power", () => {
      const snapshot = makeAppleUmaSnapshot();
      const buffers = advanceClientMonitorBuffers(
        createEmptyMonitorBuffers(),
        snapshot,
      );
      const history = resolveEffectiveHistory(snapshot.history, buffers);
      const cards = selectAdaptiveHardwareCards(snapshot, history);
      expect(cards).toEqual([
        "gpu-load",
        "vram",
        "memory-bandwidth",
        "cpu",
        "disk",
      ]);
      expect(cards).not.toContain("pcie");
      expect(cards).not.toContain("gpu-temp");
      expect(cards).not.toContain("gpu-power");
      // 3 on top + 2 wide below = flush 12-col grid.
      expect(hardwareCardSpanClass(0, 5)).toBe("lg:col-span-4");
      expect(hardwareCardSpanClass(3, 5)).toBe("lg:col-span-6");
    });
  });

  describe("history hydration & formatting", () => {
    it("hydrates from pre-warmed backend history on tick 1 and falls back to client ring when backend is empty", () => {
      const prewarmed = makeDiscreteRtxSnapshot();
      const emptyBuffers = createEmptyMonitorBuffers();
      const hydrated = resolveEffectiveHistory(prewarmed.history, emptyBuffers);
      expect(hydrated.decode_tok_s).toEqual(prewarmed.history.decode_tok_s);

      const cold = makeDiscreteRtxSnapshot({
        history: {
          cpu_util_pct: [],
          decode_tok_s: [],
          disk_read_mb_s: [],
          gpu_power_w: [],
          gpu_temp_c: [],
          gpu_util_pct: [],
          pcie_rx_mb_s: [],
          prefill_tok_s: [],
          ram_used_bytes: [],
          vram_used_bytes: [],
        },
      });
      let buffers = createEmptyMonitorBuffers();
      buffers = advanceClientMonitorBuffers(buffers, cold);
      buffers = advanceClientMonitorBuffers(buffers, cold);
      const resolved = resolveEffectiveHistory(cold.history, buffers);
      expect(resolved.decode_tok_s).toEqual([77.6, 77.6]);
    });

    it("records null in client decode/prefill/bandwidth buffers on idle ticks and gates by engine state", () => {
      const emptyHistory = {
        cpu_util_pct: [],
        decode_tok_s: [],
        disk_read_mb_s: [],
        gpu_power_w: [],
        gpu_temp_c: [],
        gpu_util_pct: [],
        pcie_rx_mb_s: [],
        prefill_tok_s: [],
        ram_used_bytes: [],
        vram_used_bytes: [],
      };
      // Idle snapshots still carry session averages in speed.decode_now_tok_s /
      // prefill_now_tok_s / effective_bandwidth_gb_s; client sparkline buffers
      // must record null rather than painting flat lines of fake activity.
      const idleSnap = makeDiscreteRtxSnapshot({
        engine_state: "idle",
        history: emptyHistory,
        speed: {
          decode_avg_tok_s: 74.2,
          decode_now_tok_s: 74.2,
          effective_bandwidth_gb_s: 148.0,
          prefill_avg_tok_s: 910.0,
          prefill_now_tok_s: 910.0,
        },
      });
      const readingSnap = makeDiscreteRtxSnapshot({
        engine_state: "reading",
        history: emptyHistory,
        speed: {
          decode_now_tok_s: 74.2,
          effective_bandwidth_gb_s: 148.0,
          prefill_now_tok_s: 1_050.0,
        },
      });
      const generatingSnap = makeDiscreteRtxSnapshot({
        engine_state: "generating",
        history: emptyHistory,
        speed: {
          decode_now_tok_s: 81.4,
          effective_bandwidth_gb_s: 162.5,
          prefill_now_tok_s: 1_050.0,
        },
      });

      let buffers = createEmptyMonitorBuffers();
      buffers = advanceClientMonitorBuffers(buffers, idleSnap);
      buffers = advanceClientMonitorBuffers(buffers, idleSnap);
      expect(buffers.history.decode_tok_s).toEqual([null, null]);
      expect(buffers.history.prefill_tok_s).toEqual([null, null]);
      expect(buffers.history.bandwidth_gb_s).toEqual([null, null]);

      const idleResolved = resolveEffectiveHistory(emptyHistory, buffers);
      expect(idleResolved.decode_tok_s).toEqual([null, null]);
      expect(idleResolved.prefill_tok_s).toEqual([null, null]);
      expect(idleResolved.bandwidth_gb_s).toEqual([null, null]);

      buffers = advanceClientMonitorBuffers(buffers, readingSnap);
      buffers = advanceClientMonitorBuffers(buffers, generatingSnap);
      expect(buffers.history.prefill_tok_s).toEqual([
        null,
        null,
        1_050.0,
        null,
      ]);
      expect(buffers.history.decode_tok_s).toEqual([null, null, null, 81.4]);
      expect(buffers.history.bandwidth_gb_s).toEqual([null, null, null, 162.5]);
    });

    it("resets working temperature and power averages when active_model changes or unloads", () => {
      const base = makeDiscreteRtxSnapshot();
      const modelATick = makeDiscreteRtxSnapshot({
        active_model: {
          ...base.active_model!,
          id: "model-a",
        },
        engine_state: "generating",
        hardware: {
          ...base.hardware,
          gpu: {
            ...base.hardware.gpu,
            power_w: 220,
            power_working_avg_w: null,
            temp_c: 78,
            temp_working_avg_c: null,
          },
        },
      });
      const modelBIdle = makeDiscreteRtxSnapshot({
        active_model: {
          ...base.active_model!,
          id: "model-b",
        },
        engine_state: "idle",
        hardware: {
          ...base.hardware,
          gpu: {
            ...base.hardware.gpu,
            power_w: 18,
            power_working_avg_w: null,
            temp_c: 39,
            temp_working_avg_c: null,
          },
        },
      });
      const modelBWorking = makeDiscreteRtxSnapshot({
        active_model: {
          ...base.active_model!,
          id: "model-b",
        },
        engine_state: "generating",
        hardware: {
          ...base.hardware,
          gpu: {
            ...base.hardware.gpu,
            power_w: 110,
            power_working_avg_w: null,
            temp_c: 56,
            temp_working_avg_c: null,
          },
        },
      });
      const unloadedSnap = makeDiscreteRtxSnapshot({
        active_model: undefined,
        engine_state: "unloaded",
        hardware: {
          ...base.hardware,
          gpu: {
            ...base.hardware.gpu,
            power_w: 12,
            power_working_avg_w: null,
            temp_c: 35,
            temp_working_avg_c: null,
          },
        },
      });

      let buffers = createEmptyMonitorBuffers();
      buffers = advanceClientMonitorBuffers(buffers, modelATick);
      expect(resolveWorkingAverages(modelATick.hardware.gpu, buffers)).toEqual({
        powerAvgW: 220,
        tempAvgC: 78,
      });

      // Switching to model B while idle clears prior model A's accumulators.
      buffers = advanceClientMonitorBuffers(buffers, modelBIdle);
      expect(resolveWorkingAverages(modelBIdle.hardware.gpu, buffers)).toEqual({
        powerAvgW: null,
        tempAvgC: null,
      });

      // Model B working samples start clean without contamination from model A.
      buffers = advanceClientMonitorBuffers(buffers, modelBWorking);
      expect(
        resolveWorkingAverages(modelBWorking.hardware.gpu, buffers),
      ).toEqual({ powerAvgW: 110, tempAvgC: 56 });

      // Unloading resets accumulators again.
      buffers = advanceClientMonitorBuffers(buffers, unloadedSnap);
      expect(
        resolveWorkingAverages(unloadedSnap.hardware.gpu, buffers),
      ).toEqual({ powerAvgW: null, tempAvgC: null });
    });

    it("formats tokens, throughput, disk rates, and reading multiplier cleanly", () => {
      expect(formatCompactTokens(412)).toBe("412");
      expect(formatCompactTokens(4_000)).toBe("4.0k");
      expect(formatCompactTokens(35_000)).toBe("35k");
      expect(formatCompactTokens(1_400_000)).toBe("1.4M");
      expect(formatContextWindow(131_072)).toBe("128K");
      expect(formatTokPerSec(77.6)).toBe("77.6");
      expect(formatTokPerSec(1_037.4)).toBe("1,037");
      expect(formatThroughputMbS(2.5)).toEqual({ unit: "MB/s", value: "2.5" });
      expect(formatThroughputMbS(1_840)).toEqual({
        unit: "GB/s",
        value: "1.8",
      });
      expect(readingSpeedMultiplier(77.6)).toBe(15);
      expect(readingSpeedMultiplier(3)).toBeNull();

      const ts = Date.parse("2026-12-14T15:09:05Z");
      const enClock = formatClockTime(ts, {
        includeSeconds: true,
        locale: "en-US",
      });
      expect(enClock).toMatch(/(?:am|pm)$/i);

      const zhClock = formatClockTime(ts, {
        includeSeconds: true,
        locale: "zh-CN",
      });
      expect(zhClock).not.toMatch(/(?:am|pm)/i);
      expect(zhClock).toMatch(/\d{2}:\d{2}:\d{2}/);
    });
  });
});
