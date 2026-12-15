import { useMemo } from "react";

import { cn } from "@/lib/cn";

import { buildSparklineGeometry } from "./monitor-math";

export type SparklineTone = "amber" | "crimson" | "emerald" | "sky" | "teal";

const TONE_COLOR: Record<SparklineTone, string> = {
  amber: "var(--monitor-amber)",
  crimson: "var(--monitor-crimson)",
  emerald: "var(--monitor-emerald)",
  sky: "var(--monitor-sky)",
  teal: "var(--monitor-teal)",
};

export interface SparklineSvgProps {
  readonly ariaLabel: string;
  readonly className?: string;
  readonly maxVal?: number;
  readonly minVal?: number;
  readonly series: readonly (number | null)[];
  readonly tone?: SparklineTone;
}

/**
 * Pure inline SVG sparkline with straight segments, non-scaling stroke width,
 * and subtle area wash. Zero charting library overhead.
 */
export function SparklineSvg({
  ariaLabel,
  className,
  maxVal,
  minVal = 0,
  series,
  tone = "emerald",
}: SparklineSvgProps) {
  const height = 32;
  const width = 100;
  const geometry = useMemo(
    () =>
      buildSparklineGeometry(series, {
        height,
        maxVal,
        minVal,
        padBottom: 2,
        padTop: 3,
        width,
      }),
    [maxVal, minVal, series],
  );
  const strokeColor = TONE_COLOR[tone];

  return (
    <div className={cn("relative h-9 w-full overflow-hidden", className)}>
      <svg
        aria-label={ariaLabel}
        className="block h-full w-full"
        preserveAspectRatio="none"
        role="img"
        viewBox={`0 0 ${width} ${height}`}
      >
        <line
          stroke="var(--monitor-gridline)"
          strokeWidth="1"
          vectorEffect="non-scaling-stroke"
          x1="0"
          x2={width}
          y1={height - 1.5}
          y2={height - 1.5}
        />
        {geometry.hasData ? (
          <>
            <path d={geometry.areaPath} fill={strokeColor} fillOpacity="0.12" />
            <path
              d={geometry.linePath}
              fill="none"
              stroke={strokeColor}
              strokeLinejoin="round"
              strokeWidth="1.6"
              vectorEffect="non-scaling-stroke"
            />
          </>
        ) : null}
      </svg>
    </div>
  );
}

export interface DualSparklineSvgProps {
  readonly active?: boolean;
  readonly ariaLabel: string;
  readonly className?: string;
  readonly primarySeries: readonly (number | null)[];
  readonly secondarySeries: readonly (number | null)[];
}

/**
 * Dual-layer speed sparkline overlaying Decode (bright emerald) and Prefill
 * (deep teal), plus a crisp non-distorted glowing live indicator dot at the
 * right edge while inference is actively streaming.
 */
export function DualSparklineSvg({
  active = false,
  ariaLabel,
  className,
  primarySeries,
  secondarySeries,
}: DualSparklineSvgProps) {
  const width = 100;
  const height = 36;

  const { primary, secondary } = useMemo(() => {
    const primaryMax = maxFinite(primarySeries);
    const secondaryMax = maxFinite(secondarySeries);
    // Keep both waves visually expressive when prefill is an order of magnitude
    // higher than decode (e.g. 1,000 t/s prefill vs 78 t/s decode).
    const useSharedScale =
      primaryMax > 0 &&
      secondaryMax > 0 &&
      Math.max(primaryMax, secondaryMax) / Math.min(primaryMax, secondaryMax) <=
        2.5;
    const sharedPeak = useSharedScale
      ? Math.max(primaryMax, secondaryMax) * 1.12
      : undefined;

    return {
      primary: buildSparklineGeometry(primarySeries, {
        height,
        maxVal: sharedPeak ?? (primaryMax > 0 ? primaryMax * 1.15 : undefined),
        minVal: 0,
        padBottom: 2,
        padTop: 3,
        width,
      }),
      secondary: buildSparklineGeometry(secondarySeries, {
        height,
        maxVal:
          sharedPeak ?? (secondaryMax > 0 ? secondaryMax * 1.1 : undefined),
        minVal: 0,
        padBottom: 2,
        padTop: 3,
        width,
      }),
    };
  }, [primarySeries, secondarySeries]);

  const activePoint = primary.lastPoint ?? secondary.lastPoint;
  const activeColor = primary.lastPoint
    ? "var(--monitor-emerald)"
    : "var(--monitor-teal)";

  return (
    <div className={cn("relative h-[78px] w-full", className)}>
      <svg
        aria-label={ariaLabel}
        className="block h-full w-full"
        preserveAspectRatio="none"
        role="img"
        viewBox={`0 0 ${width} ${height}`}
      >
        <line
          stroke="var(--monitor-gridline)"
          strokeDasharray="2 3"
          strokeWidth="1"
          vectorEffect="non-scaling-stroke"
          x1="0"
          x2={width}
          y1={height * 0.5}
          y2={height * 0.5}
        />
        <line
          stroke="var(--monitor-gridline)"
          strokeWidth="1"
          vectorEffect="non-scaling-stroke"
          x1="0"
          x2={width}
          y1={height - 1.5}
          y2={height - 1.5}
        />
        {secondary.hasData ? (
          <>
            <path
              d={secondary.areaPath}
              fill="var(--monitor-teal)"
              fillOpacity="0.11"
            />
            <path
              d={secondary.linePath}
              fill="none"
              stroke="var(--monitor-teal)"
              strokeLinejoin="round"
              strokeWidth="1.5"
              vectorEffect="non-scaling-stroke"
            />
          </>
        ) : null}
        {primary.hasData ? (
          <>
            <path
              d={primary.areaPath}
              fill="var(--monitor-emerald)"
              fillOpacity="0.13"
            />
            <path
              d={primary.linePath}
              fill="none"
              stroke="var(--monitor-emerald)"
              strokeLinejoin="round"
              strokeWidth="1.8"
              vectorEffect="non-scaling-stroke"
            />
          </>
        ) : null}
      </svg>

      {active && activePoint ? (
        <span
          aria-hidden="true"
          className="pointer-events-none absolute -translate-x-1/2 -translate-y-1/2"
          style={{
            left: `${Math.min(98.8, (activePoint.x / width) * 100)}%`,
            top: `${(activePoint.y / height) * 100}%`,
          }}
        >
          <span
            className="absolute -inset-1.5 rounded-full opacity-35 animate-ping motion-reduce:animate-none"
            style={{ backgroundColor: activeColor }}
          />
          <span
            className="relative block size-2 rounded-full ring-2 ring-card"
            style={{ backgroundColor: activeColor }}
          />
        </span>
      ) : null}
    </div>
  );
}

function maxFinite(series: readonly (number | null)[]): number {
  let peak = 0;
  for (const item of series) {
    if (typeof item === "number" && Number.isFinite(item) && item > peak) {
      peak = item;
    }
  }
  return peak;
}
