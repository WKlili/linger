import {
  BoltIcon,
  CpuIcon,
  FlashIcon,
  GpuIcon,
  HardDriveIcon,
  Layers01Icon,
  Link01Icon,
  ThermometerIcon,
} from "@hugeicons/core-free-icons";

import { useT } from "@/i18n/use-translation";

import {
  formatGiBNumber,
  formatInteger,
  formatThroughputInline,
  formatThroughputMbS,
  hardwareCardSpanClass,
  selectAdaptiveHardwareCards,
  type AdaptiveHardwareCardId,
  type EffectiveMonitorHistory,
} from "./monitor-math";
import { localModelMonitorMessages as m } from "./monitor.messages";
import { MetricSparklineCard } from "./metric-sparkline-card";
import type { LocalModelTelemetrySnapshot } from "./monitor-types";

export interface HardwareGridProps {
  readonly history: EffectiveMonitorHistory;
  readonly powerWorkingAvgW: number | null;
  readonly snapshot: LocalModelTelemetrySnapshot;
  readonly tempWorkingAvgC: number | null;
}

export function HardwareGrid({
  history,
  powerWorkingAvgW,
  snapshot,
  tempWorkingAvgC,
}: HardwareGridProps) {
  const t = useT();
  const cardIds = selectAdaptiveHardwareCards(snapshot, history);

  if (cardIds.length === 0) return null;

  return (
    <section
      aria-label={t(m.hardwareSectionLabel)}
      className="grid grid-cols-1 gap-3.5 sm:grid-cols-2 lg:grid-cols-12"
    >
      {cardIds.map((id, index) => (
        <HardwareCardItem
          cardId={id}
          className={hardwareCardSpanClass(index, cardIds.length)}
          history={history}
          key={id}
          powerWorkingAvgW={powerWorkingAvgW}
          snapshot={snapshot}
          tempWorkingAvgC={tempWorkingAvgC}
        />
      ))}
    </section>
  );
}

function HardwareCardItem({
  cardId,
  className,
  history,
  powerWorkingAvgW,
  snapshot,
  tempWorkingAvgC,
}: {
  readonly cardId: AdaptiveHardwareCardId;
  readonly className: string;
  readonly history: EffectiveMonitorHistory;
  readonly powerWorkingAvgW: number | null;
  readonly snapshot: LocalModelTelemetrySnapshot;
  readonly tempWorkingAvgC: number | null;
}) {
  const t = useT();
  const { hardware, speed } = snapshot;
  const { cpu, disk, gpu, pcie, unified_memory: unifiedMemory } = hardware;

  switch (cardId) {
    case "gpu-load": {
      const label = t(m.cardGpuLoad);
      return (
        <MetricSparklineCard
          className={className}
          icon={GpuIcon}
          label={label}
          maxVal={100}
          series={history.gpu_util_pct}
          sparklineLabel={t(m.sparklineForMetric, { metric: label })}
          subtitle={gpu.name ?? gpu.note ?? undefined}
          tone="emerald"
          unit="%"
          value={gpu.util_pct != null ? String(Math.round(gpu.util_pct)) : "—"}
        />
      );
    }

    case "vram": {
      const label = t(unifiedMemory ? m.cardUnifiedGpuBudget : m.cardVram);
      const usedText = formatGiBNumber(gpu.mem_used_bytes);
      const totalText =
        gpu.mem_total_bytes != null && gpu.mem_total_bytes > 0
          ? t(m.vramTotalUnit, {
              total: formatGiBNumber(gpu.mem_total_bytes, { trimZero: true }),
            })
          : "GB";
      let subtitle: string | undefined;
      if (gpu.experts_cached != null && gpu.experts_cached > 0) {
        subtitle =
          gpu.expert_cache_hit_pct != null
            ? t(m.expertsCachedWithHit, {
                count: formatInteger(gpu.experts_cached),
                hit: String(Math.round(gpu.expert_cache_hit_pct)),
              })
            : t(m.expertsCached, {
                count: formatInteger(gpu.experts_cached),
              });
      } else if (unifiedMemory) {
        subtitle = t(m.unifiedMemoryBudgetSubtitle);
      } else if (gpu.note) {
        subtitle = gpu.note;
      }

      return (
        <MetricSparklineCard
          className={className}
          icon={Layers01Icon}
          label={label}
          maxVal={gpu.mem_total_bytes ?? undefined}
          series={history.vram_used_bytes}
          sparklineLabel={t(m.sparklineForMetric, { metric: label })}
          subtitle={subtitle}
          tone="emerald"
          unit={totalText}
          value={usedText}
        />
      );
    }

    case "pcie": {
      const label = t(m.cardPcie);
      const genValue =
        pcie?.gen != null
          ? t(m.pcieGenValue, { gen: String(pcie.gen) })
          : pcie?.rx_mb_s != null
            ? formatThroughputMbS(pcie.rx_mb_s).value
            : "—";
      const lanesUnit =
        pcie?.gen != null
          ? pcie.width != null && pcie.width_max != null
            ? t(m.pcieLanesOfMax, {
                max: String(pcie.width_max),
                width: String(pcie.width),
              })
            : pcie.width != null
              ? t(m.pcieLanesOnly, { width: String(pcie.width) })
              : undefined
          : pcie?.rx_mb_s != null
            ? formatThroughputMbS(pcie.rx_mb_s).unit
            : undefined;
      const subtitle =
        pcie?.rx_mb_s != null
          ? t(m.pcieToGpu, {
              throughput: formatThroughputInline(pcie.rx_mb_s),
            })
          : t(m.pcieLinkIdle);

      return (
        <MetricSparklineCard
          className={className}
          icon={Link01Icon}
          label={label}
          series={history.pcie_rx_mb_s}
          sparklineLabel={t(m.sparklineForMetric, { metric: label })}
          subtitle={subtitle}
          tone="sky"
          unit={lanesUnit}
          value={genValue}
        />
      );
    }

    case "memory-bandwidth": {
      const label = t(m.cardMemoryBandwidth);
      const bw = speed.effective_bandwidth_gb_s;
      const ceiling = speed.memory_bandwidth_ceiling_gb_s;
      const pct =
        speed.bandwidth_utilization_pct ??
        (bw != null && ceiling != null && ceiling > 0
          ? Math.min(100, (bw / ceiling) * 100)
          : null);
      const subtitle =
        pct != null && ceiling != null && ceiling > 0
          ? t(m.bandwidthPeakSubtitle, {
              ceiling: String(Math.round(ceiling)),
              percent: String(Math.round(pct)),
            })
          : t(m.bandwidthFallbackSubtitle);

      return (
        <MetricSparklineCard
          className={className}
          icon={FlashIcon}
          label={label}
          maxVal={ceiling ?? undefined}
          series={history.bandwidth_gb_s}
          sparklineLabel={t(m.sparklineForMetric, { metric: label })}
          subtitle={subtitle}
          tone="sky"
          unit="GB/s"
          value={bw != null ? bw.toFixed(1) : "—"}
        />
      );
    }

    case "cpu": {
      const label = t(m.cardCpu);
      const subtitle =
        cpu.physical_cores != null && cpu.logical_threads != null
          ? t(m.cpuCoresThreads, {
              cores: String(cpu.physical_cores),
              threads: String(cpu.logical_threads),
            })
          : cpu.logical_threads != null
            ? t(m.cpuThreadsOnly, { threads: String(cpu.logical_threads) })
            : (cpu.name ?? undefined);

      return (
        <MetricSparklineCard
          className={className}
          icon={CpuIcon}
          label={label}
          maxVal={100}
          series={history.cpu_util_pct}
          sparklineLabel={t(m.sparklineForMetric, { metric: label })}
          subtitle={subtitle}
          tone="emerald"
          unit="%"
          value={cpu.util_pct != null ? String(Math.round(cpu.util_pct)) : "—"}
        />
      );
    }

    case "disk": {
      const label = t(m.cardDiskIo);
      const readFormatted = formatThroughputMbS(disk.read_mb_s);
      const writeText =
        disk.write_mb_s != null
          ? t(m.diskWriteSubtitle, {
              throughput: formatThroughputInline(disk.write_mb_s),
            })
          : undefined;

      return (
        <MetricSparklineCard
          className={className}
          icon={HardDriveIcon}
          label={label}
          series={history.disk_read_mb_s}
          sparklineLabel={t(m.sparklineForMetric, { metric: label })}
          subtitle={writeText}
          tone="sky"
          unit={readFormatted.unit}
          value={readFormatted.value}
        />
      );
    }

    case "gpu-temp": {
      const label = t(m.cardGpuTemp);
      const subtitle =
        tempWorkingAvgC != null
          ? t(m.tempWorkingAvg, { temp: String(Math.round(tempWorkingAvgC)) })
          : t(m.tempCurrentSubtitle);

      return (
        <MetricSparklineCard
          className={className}
          icon={ThermometerIcon}
          label={label}
          maxVal={90}
          series={history.gpu_temp_c}
          sparklineLabel={t(m.sparklineForMetric, { metric: label })}
          subtitle={subtitle}
          tone="amber"
          unit="°C"
          value={gpu.temp_c != null ? String(Math.round(gpu.temp_c)) : "—"}
        />
      );
    }

    case "gpu-power": {
      const label = t(m.cardPower);
      const limit = gpu.power_limit_w;
      let subtitle: string;
      if (limit != null && powerWorkingAvgW != null) {
        subtitle = t(m.powerLimitAndAvg, {
          avg: String(Math.round(powerWorkingAvgW)),
          limit: String(Math.round(limit)),
        });
      } else if (limit != null) {
        subtitle = t(m.powerLimitOnly, { limit: String(Math.round(limit)) });
      } else if (powerWorkingAvgW != null) {
        subtitle = t(m.powerAvgOnly, {
          avg: String(Math.round(powerWorkingAvgW)),
        });
      } else {
        subtitle = t(m.powerDrawSubtitle);
      }

      return (
        <MetricSparklineCard
          className={className}
          icon={BoltIcon}
          label={label}
          maxVal={limit ?? undefined}
          series={history.gpu_power_w}
          sparklineLabel={t(m.sparklineForMetric, { metric: label })}
          subtitle={subtitle}
          tone="emerald"
          unit="W"
          value={gpu.power_w != null ? String(Math.round(gpu.power_w)) : "—"}
        />
      );
    }
  }
}
