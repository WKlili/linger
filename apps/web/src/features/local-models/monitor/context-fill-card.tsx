import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import {
  computeContextFillMath,
  DONUT_ARC_LENGTH,
  DONUT_CIRCUMFERENCE,
  DONUT_RADIUS,
  formatBytesCompact,
  formatCompactTokens,
  formatContextWindow,
  formatGiBNumber,
} from "./monitor-math";
import { localModelMonitorMessages as m } from "./monitor.messages";
import type { LocalModelTelemetrySnapshot } from "./monitor-types";

export interface ContextFillCardProps {
  readonly className?: string;
  readonly snapshot: LocalModelTelemetrySnapshot;
}

export function ContextFillCard({ className, snapshot }: ContextFillCardProps) {
  const t = useT();
  const {
    context_fill: fill,
    engine_state: engineState,
    hardware: { gpu, memory },
  } = snapshot;
  const donut = computeContextFillMath(fill);

  const usedFormatted = formatCompactTokens(donut.usedTokens);
  const totalFormatted = formatContextWindow(donut.totalTokens);
  const displayPct = Math.round(donut.rawPct);

  const pctColorClass = donut.isOverflow
    ? "text-[var(--monitor-crimson)]"
    : donut.isHigh
      ? "text-[var(--monitor-amber)]"
      : "text-foreground";

  const showExpertsBar =
    (gpu.expert_cache_bytes ?? 0) > 0 && (gpu.mem_total_bytes ?? 0) > 0;
  const showRamBar =
    memory.ram_used_bytes != null &&
    memory.ram_total_bytes != null &&
    memory.ram_total_bytes > 0;
  const showSwapBar =
    memory.swap_total_bytes != null && memory.swap_total_bytes > 0;
  const showWddmSpill = (gpu.wddm_shared_spill_bytes ?? 0) > 0;
  const hasResourceBars =
    showExpertsBar || showRamBar || showSwapBar || showWddmSpill;

  const ramPct =
    showRamBar && memory.ram_total_bytes
      ? Math.min(
          100,
          ((memory.ram_used_bytes ?? 0) / memory.ram_total_bytes) * 100,
        )
      : 0;
  const swapPct =
    showSwapBar && memory.swap_total_bytes
      ? Math.min(
          100,
          ((memory.swap_used_bytes ?? 0) / memory.swap_total_bytes) * 100,
        )
      : 0;
  const expertsPct =
    showExpertsBar && gpu.mem_total_bytes
      ? Math.min(
          100,
          ((gpu.expert_cache_bytes ?? 0) / gpu.mem_total_bytes) * 100,
        )
      : 0;
  const wddmSpillDenom =
    memory.ram_total_bytes && memory.ram_total_bytes > 0
      ? memory.ram_total_bytes
      : (gpu.mem_total_bytes ?? 1);
  const wddmSpillPct = showWddmSpill
    ? Math.min(
        100,
        Math.max(
          8,
          ((gpu.wddm_shared_spill_bytes ?? 0) / wddmSpillDenom) * 100,
        ),
      )
    : 0;

  return (
    <section
      aria-label={t(m.cardContextFill)}
      className={cn(
        "flex min-w-0 flex-col justify-between gap-4 rounded-2xl bg-card p-4 shadow-outline sm:p-5",
        className,
      )}
    >
      <div className="flex flex-col gap-4">
        <h2 className="text-sm font-semibold tracking-[-0.01em] text-foreground">
          {t(m.cardContextFill)}
        </h2>

        <div className="flex justify-center py-1">
          <div className="relative size-[156px]">
            <svg
              aria-label={t(m.contextFillDonutLabel, {
                percent: String(displayPct),
                total: totalFormatted,
                used: usedFormatted,
              })}
              className="size-full"
              role="img"
              viewBox="0 0 120 120"
            >
              <g transform="rotate(135 60 60)">
                <circle
                  cx="60"
                  cy="60"
                  fill="none"
                  r={DONUT_RADIUS}
                  stroke="var(--monitor-track)"
                  strokeDasharray={`${DONUT_ARC_LENGTH} ${DONUT_CIRCUMFERENCE}`}
                  strokeLinecap="round"
                  strokeWidth="10"
                />
                {donut.cachedArc > 0.2 ? (
                  <circle
                    className="transition-[stroke-dasharray,stroke-dashoffset] duration-400 motion-reduce:transition-none"
                    cx="60"
                    cy="60"
                    data-segment="cached"
                    fill="none"
                    r={DONUT_RADIUS}
                    stroke="var(--monitor-emerald)"
                    strokeDasharray={`${donut.cachedArc} ${DONUT_CIRCUMFERENCE}`}
                    strokeDashoffset={0}
                    strokeLinecap="butt"
                    strokeWidth="10"
                  />
                ) : null}
                {donut.readingArc > 0.2 ? (
                  <circle
                    className="transition-[stroke-dasharray,stroke-dashoffset] duration-400 motion-reduce:transition-none"
                    cx="60"
                    cy="60"
                    data-segment="reading"
                    fill="none"
                    r={DONUT_RADIUS}
                    stroke="var(--monitor-teal)"
                    strokeDasharray={`${donut.readingArc} ${DONUT_CIRCUMFERENCE}`}
                    strokeDashoffset={-donut.cachedArc}
                    strokeLinecap="butt"
                    strokeWidth="10"
                  />
                ) : null}
                {donut.answerArc > 0.2 ? (
                  <circle
                    className="transition-[stroke-dasharray,stroke-dashoffset] duration-400 motion-reduce:transition-none"
                    cx="60"
                    cy="60"
                    data-segment="answer"
                    fill="none"
                    r={DONUT_RADIUS}
                    stroke="var(--monitor-sky)"
                    strokeDasharray={`${donut.answerArc} ${DONUT_CIRCUMFERENCE}`}
                    strokeDashoffset={-(donut.cachedArc + donut.readingArc)}
                    strokeLinecap="butt"
                    strokeWidth="10"
                  />
                ) : null}
              </g>
            </svg>

            <div className="pointer-events-none absolute inset-0 flex flex-col items-center justify-center text-center">
              <span
                className={cn(
                  "text-2xl font-bold leading-none tracking-[-0.03em] tabular-nums",
                  pctColorClass,
                )}
              >
                {displayPct}%
              </span>
              <span className="mt-1 text-[11px] font-medium tabular-nums text-muted-foreground">
                {donut.totalTokens > 0
                  ? t(m.contextOfTotal, {
                      total: totalFormatted,
                      used: usedFormatted,
                    })
                  : "—"}
              </span>
            </div>
          </div>
        </div>

        <dl className="space-y-1.5 text-xs">
          <LegendRow
            active={false}
            color="var(--monitor-emerald)"
            label={t(m.contextCached)}
            value={formatCompactTokens(fill.cached_tokens)}
          />
          <LegendRow
            active={engineState === "reading"}
            color="var(--monitor-teal)"
            label={t(m.contextReading)}
            value={formatCompactTokens(fill.reading_tokens)}
          />
          <LegendRow
            active={engineState === "generating"}
            color="var(--monitor-sky)"
            label={t(m.contextAnswer)}
            value={formatCompactTokens(fill.answer_tokens)}
          />
          <LegendRow
            active={false}
            color="var(--monitor-track)"
            label={t(m.contextFree)}
            value={formatCompactTokens(donut.freeTokens)}
          />
        </dl>
      </div>

      {hasResourceBars ? (
        <div className="space-y-2.5 border-t border-border/70 pt-3.5">
          {showExpertsBar ? (
            <ResourceBar
              barColor="var(--monitor-emerald)"
              label={t(m.resourceExpertsInVram)}
              percent={expertsPct}
              value={`${formatGiBNumber(gpu.expert_cache_bytes)} / ${formatGiBNumber(gpu.mem_total_bytes, { trimZero: true })} GB`}
            />
          ) : null}

          {showRamBar ? (
            <ResourceBar
              barColor={
                ramPct > 92 || memory.pressure === "critical"
                  ? "var(--monitor-crimson)"
                  : memory.pressure === "warn"
                    ? "var(--monitor-amber)"
                    : "var(--monitor-sky)"
              }
              label={t(m.resourceSystemRam)}
              percent={ramPct}
              value={`${formatGiBNumber(memory.ram_used_bytes)} / ${formatGiBNumber(memory.ram_total_bytes, { trimZero: true })} GB`}
            />
          ) : null}

          {showSwapBar ? (
            <ResourceBar
              badge={
                memory.pressure === "critical" ? (
                  <span className="rounded bg-[var(--monitor-crimson-soft)] px-1.5 py-px text-[10px] font-semibold text-[var(--monitor-crimson)]">
                    {t(m.pressureCritical)}
                  </span>
                ) : memory.pressure === "warn" ? (
                  <span className="rounded bg-[var(--monitor-amber-soft)] px-1.5 py-px text-[10px] font-semibold text-[var(--monitor-amber)]">
                    {t(m.pressureWarn)}
                  </span>
                ) : null
              }
              barColor={
                memory.pressure === "critical"
                  ? "var(--monitor-crimson)"
                  : memory.pressure === "warn"
                    ? "var(--monitor-amber)"
                    : "var(--monitor-teal)"
              }
              label={t(m.resourceSystemSwap)}
              percent={swapPct}
              value={`${formatGiBNumber(memory.swap_used_bytes ?? 0)} / ${formatGiBNumber(memory.swap_total_bytes, { trimZero: true })} GB`}
            />
          ) : null}

          {showWddmSpill ? (
            <ResourceBar
              badge={
                <span className="rounded bg-[var(--monitor-amber-soft)] px-1.5 py-px text-[10px] font-semibold text-[var(--monitor-amber)]">
                  {t(m.wddmSpillHint)}
                </span>
              }
              barColor="var(--monitor-amber)"
              label={t(m.resourceWddmSpill)}
              percent={wddmSpillPct}
              value={formatBytesCompact(gpu.wddm_shared_spill_bytes)}
            />
          ) : null}
        </div>
      ) : null}
    </section>
  );
}

function LegendRow({
  active,
  color,
  label,
  value,
}: {
  readonly active: boolean;
  readonly color: string;
  readonly label: string;
  readonly value: string;
}) {
  return (
    <div className="flex items-center justify-between gap-2">
      <dt
        className={cn(
          "flex items-center gap-2",
          active ? "font-semibold text-foreground" : "text-muted-foreground",
        )}
      >
        <span
          aria-hidden="true"
          className="size-2 shrink-0 rounded-[2px]"
          style={{ backgroundColor: color }}
        />
        <span>{label}</span>
      </dt>
      <dd
        className={cn(
          "tabular-nums",
          active
            ? "font-semibold text-foreground"
            : "font-medium text-foreground/85",
        )}
      >
        {value}
      </dd>
    </div>
  );
}

function ResourceBar({
  badge,
  barColor,
  label,
  percent,
  value,
}: {
  readonly badge?: React.ReactNode;
  readonly barColor: string;
  readonly label: string;
  readonly percent: number;
  readonly value: string;
}) {
  return (
    <div className="space-y-1">
      <div className="flex items-center justify-between gap-2 text-[11.5px]">
        <span className="flex min-w-0 items-center gap-1.5 text-muted-foreground">
          <span className="truncate">{label}</span>
          {badge}
        </span>
        <span className="shrink-0 font-medium tabular-nums text-foreground/85">
          {value}
        </span>
      </div>
      <div className="h-1.5 w-full overflow-hidden rounded-full bg-[var(--monitor-track)]">
        <div
          className="h-full rounded-full transition-[width] duration-300 motion-reduce:transition-none"
          style={{
            backgroundColor: barColor,
            width: `${Math.min(100, Math.max(percent > 0 ? 3 : 0, percent))}%`,
          }}
        />
      </div>
    </div>
  );
}
