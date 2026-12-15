import type { ReactNode } from "react";

import { Icon, type IconSvgElement } from "@/components/ui/icon";
import { cn } from "@/lib/cn";

import { SparklineSvg, type SparklineTone } from "./sparkline-svg";

export interface MetricSparklineCardProps {
  readonly badge?: ReactNode;
  readonly className?: string;
  readonly icon: IconSvgElement;
  readonly label: string;
  readonly maxVal?: number;
  readonly series: readonly (number | null)[];
  readonly sparklineLabel: string;
  readonly subtitle?: string;
  readonly tone?: SparklineTone;
  readonly unit?: string;
  readonly value: string;
}

export function MetricSparklineCard({
  badge,
  className,
  icon,
  label,
  maxVal,
  series,
  sparklineLabel,
  subtitle,
  tone = "emerald",
  unit,
  value,
}: MetricSparklineCardProps) {
  return (
    <article
      aria-label={label}
      className={cn(
        "flex min-w-0 flex-col justify-between gap-2.5 rounded-2xl bg-card p-4 shadow-outline",
        className,
      )}
    >
      <div className="flex min-w-0 flex-col gap-2">
        <div className="flex items-center justify-between gap-2">
          <div className="flex min-w-0 items-center gap-1.5 text-xs font-medium text-muted-foreground">
            <Icon className="shrink-0" icon={icon} size={14} />
            <span className="truncate">{label}</span>
          </div>
          {badge}
        </div>

        <div className="flex min-w-0 items-baseline gap-1">
          <span className="truncate text-[26px] font-bold leading-none tracking-[-0.03em] tabular-nums text-foreground sm:text-[28px]">
            {value}
          </span>
          {unit ? (
            <span className="shrink-0 text-xs font-medium tabular-nums text-muted-foreground sm:text-[13px]">
              {unit}
            </span>
          ) : null}
        </div>

        <p
          className="min-h-[1.25em] truncate text-[11px] tabular-nums text-muted-foreground"
          title={subtitle}
        >
          {subtitle ?? ""}
        </p>
      </div>

      <SparklineSvg
        ariaLabel={sparklineLabel}
        maxVal={maxVal}
        series={series}
        tone={tone}
      />
    </article>
  );
}
