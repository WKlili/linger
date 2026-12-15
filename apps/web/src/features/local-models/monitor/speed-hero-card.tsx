import { DashboardSpeed01Icon } from "@hugeicons/core-free-icons";

import { Icon } from "@/components/ui/icon";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import {
  computeSpeedBounds,
  formatTokPerSec,
  readingSpeedMultiplier,
  type EffectiveMonitorHistory,
} from "./monitor-math";
import { localModelMonitorMessages as m } from "./monitor.messages";
import type { LocalModelTelemetrySnapshot } from "./monitor-types";
import { DualSparklineSvg } from "./sparkline-svg";

export interface SpeedHeroCardProps {
  readonly className?: string;
  readonly history: EffectiveMonitorHistory;
  readonly snapshot: LocalModelTelemetrySnapshot;
}

export function SpeedHeroCard({
  className,
  history,
  snapshot,
}: SpeedHeroCardProps) {
  const t = useT();
  const {
    engine_state: engineState,
    recent_requests: recentRequests,
    session_totals: totals,
    speed,
  } = snapshot;

  const isActive = engineState === "generating" || engineState === "reading";
  const lastCompletedDecode =
    recentRequests.find((req) => (req.decode_tok_s ?? 0) > 0)?.decode_tok_s ??
    null;
  const sessionDecodeAvg =
    speed.decode_avg_tok_s ??
    (totals.decode_ms > 0
      ? totals.output_tokens / (totals.decode_ms / 1_000)
      : null);
  const sessionPrefillAvg =
    speed.prefill_avg_tok_s ??
    (totals.prompt_ms > 0
      ? Math.max(0, totals.prompt_tokens - totals.reused_tokens) /
        (totals.prompt_ms / 1_000)
      : null);

  const showingLiveDecode =
    engineState === "generating" &&
    speed.decode_now_tok_s != null &&
    speed.decode_now_tok_s > 0;
  const decodeHero = showingLiveDecode
    ? speed.decode_now_tok_s
    : (sessionDecodeAvg ?? speed.decode_now_tok_s ?? lastCompletedDecode);

  const showingLivePrefill =
    isActive && speed.prefill_now_tok_s != null && speed.prefill_now_tok_s > 0;
  const prefillHero = showingLivePrefill
    ? speed.prefill_now_tok_s
    : (sessionPrefillAvg ?? speed.prefill_now_tok_s ?? null);

  const bounds = computeSpeedBounds(
    speed,
    recentRequests,
    history.decode_tok_s,
    history.prefill_tok_s,
  );
  const multiplier = readingSpeedMultiplier(decodeHero);
  const bwUtilPct = speed.bandwidth_utilization_pct;

  return (
    <section
      aria-label={t(m.cardSpeed)}
      className={cn(
        "flex min-w-0 flex-col justify-between gap-4 rounded-2xl bg-card p-4 shadow-outline sm:p-5",
        className,
      )}
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-1.5 text-xs font-medium text-muted-foreground">
          <Icon icon={DashboardSpeed01Icon} size={14} />
          <span>{t(m.cardSpeed)}</span>
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          {multiplier != null ? (
            <span className="inline-flex h-5 items-center rounded-full bg-[var(--monitor-emerald-soft)] px-2 text-[11px] font-semibold tabular-nums text-[var(--monitor-emerald)]">
              {t(m.readingSpeedMultiplier, { multiplier: String(multiplier) })}
            </span>
          ) : null}
          {bwUtilPct != null && bwUtilPct > 0 ? (
            <span className="inline-flex h-5 items-center rounded-full bg-[var(--monitor-sky-soft)] px-2 text-[11px] font-semibold tabular-nums text-[var(--monitor-sky)]">
              {t(m.chipBandwidthPill, {
                percent: String(Math.round(bwUtilPct)),
              })}
            </span>
          ) : null}
        </div>
      </div>

      <div className="grid grid-cols-1 gap-4 min-[380px]:grid-cols-2 sm:gap-6">
        <div className="min-w-0">
          <div className="flex items-baseline gap-1.5">
            <span className="text-[30px] font-bold leading-none tracking-[-0.035em] tabular-nums text-foreground sm:text-[38px]">
              {formatTokPerSec(decodeHero)}
            </span>
            <span className="text-sm font-medium text-muted-foreground">
              {t(m.unitTokPerSec)}
            </span>
          </div>
          <p className="mt-2 text-xs font-medium text-foreground/85">
            {t(showingLiveDecode ? m.decodeNow : m.decodeAvg)}
          </p>
          <p className="mt-0.5 min-h-[1.25em] text-xs tabular-nums text-muted-foreground">
            {bounds.decodeMin != null && bounds.decodeMax != null
              ? t(m.minMaxBounds, {
                  max: formatTokPerSec(bounds.decodeMax, { trimZero: true }),
                  min: formatTokPerSec(bounds.decodeMin, { trimZero: true }),
                })
              : null}
          </p>
        </div>

        <div className="min-w-0">
          <div className="flex items-baseline gap-1.5">
            <span className="text-[30px] font-bold leading-none tracking-[-0.035em] tabular-nums text-foreground sm:text-[38px]">
              {formatTokPerSec(prefillHero)}
            </span>
            <span className="text-sm font-medium text-muted-foreground">
              {t(m.unitTokPerSec)}
            </span>
          </div>
          <p className="mt-2 text-xs font-medium text-foreground/85">
            {t(showingLivePrefill ? m.prefillThisRequest : m.prefillAvg)}
          </p>
          <p className="mt-0.5 min-h-[1.25em] text-xs tabular-nums text-muted-foreground">
            {bounds.prefillMin != null && bounds.prefillMax != null
              ? t(m.minMaxBounds, {
                  max: formatTokPerSec(bounds.prefillMax, { trimZero: true }),
                  min: formatTokPerSec(bounds.prefillMin, { trimZero: true }),
                })
              : null}
          </p>
        </div>
      </div>

      <div className="flex flex-col gap-1.5">
        <DualSparklineSvg
          active={isActive}
          ariaLabel={t(m.speedChartLabel)}
          primarySeries={history.decode_tok_s}
          secondarySeries={history.prefill_tok_s}
        />
        <div className="flex items-center justify-between gap-2 text-[11px] text-muted-foreground">
          <div className="flex items-center gap-3">
            <span className="inline-flex items-center gap-1.5">
              <span
                aria-hidden="true"
                className="size-1.5 rounded-full bg-[var(--monitor-emerald)]"
              />
              {t(m.legendDecode)}
            </span>
            <span className="inline-flex items-center gap-1.5">
              <span
                aria-hidden="true"
                className="size-1.5 rounded-full bg-[var(--monitor-teal)]"
              />
              {t(m.legendPrefill)}
            </span>
          </div>
          <span className="tabular-nums">{t(m.sparklineWindow)}</span>
        </div>
      </div>
    </section>
  );
}
