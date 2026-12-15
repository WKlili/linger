import {
  Alert02Icon,
  ArrowRight01Icon,
  CheckmarkCircle02Icon,
} from "@hugeicons/core-free-icons";
import { Link } from "react-router";

import { Icon } from "@/components/ui/icon";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import { formatInteger, formatTokPerSec } from "./monitor-math";
import { localModelMonitorMessages as m } from "./monitor.messages";
import type {
  LocalModelTelemetryBottleneckCode,
  LocalModelTelemetrySnapshot,
} from "./monitor-types";

export interface LiveStatusStripProps {
  readonly modelsHref: string;
  readonly snapshot: LocalModelTelemetrySnapshot;
}

const ACTIONABLE_BOTTLENECK_CODES = new Set<LocalModelTelemetryBottleneckCode>([
  "swap_pressure",
  "unloaded",
  "ssd_cold_experts",
]);

export function LiveStatusStrip({
  modelsHref,
  snapshot,
}: LiveStatusStripProps) {
  const t = useT();
  const {
    active_model: activeModel,
    bottleneck,
    engine_state: engineState,
  } = snapshot;
  const queued = activeModel?.queued_requests ?? 0;
  const showPhaseProgress =
    engineState === "reading" || engineState === "generating" || queued > 0;
  const showBottleneckBanner =
    bottleneck.severity !== "ok" ||
    bottleneck.code === "unloaded" ||
    (bottleneck.code === "healthy" &&
      (engineState === "reading" || engineState === "generating"));

  if (!showPhaseProgress && !showBottleneckBanner) return null;

  return (
    <div className="flex flex-col gap-2">
      {showPhaseProgress ? <LivePhaseProgressBar snapshot={snapshot} /> : null}

      {showBottleneckBanner ? (
        <BottleneckBanner
          modelsHref={modelsHref}
          showManageAction={ACTIONABLE_BOTTLENECK_CODES.has(bottleneck.code)}
          snapshot={snapshot}
          t={t}
        />
      ) : null}
    </div>
  );
}

function LivePhaseProgressBar({
  snapshot,
}: {
  readonly snapshot: LocalModelTelemetrySnapshot;
}) {
  const t = useT();
  const {
    active_model: activeModel,
    engine_state: engineState,
    speed,
  } = snapshot;
  const queued = activeModel?.queued_requests ?? 0;
  const rawPhase = activeModel?.phase?.trim().toLowerCase() ?? "";

  let phaseLabel: string;
  if (engineState === "reading" || rawPhase === "reading") {
    phaseLabel = t(m.phaseReadingPrompt);
  } else if (rawPhase === "thinking" || rawPhase === "reasoning") {
    phaseLabel = t(m.phaseThinking);
  } else if (rawPhase === "tool" || rawPhase === "tool_call") {
    phaseLabel = t(m.phaseToolCall);
  } else if (engineState === "generating") {
    phaseLabel = t(m.phaseAnswering);
  } else {
    phaseLabel = t(m.phaseQueued);
  }

  let progressPct: number;
  let counterText: string;
  let fillColor: string;

  if (engineState === "reading") {
    fillColor = "var(--monitor-teal)";
    const read = activeModel?.prompt_read ?? 0;
    const total = activeModel?.prompt_total ?? activeModel?.prompt_tokens ?? 0;
    progressPct =
      total > 0 ? Math.min(100, Math.max(4, (read / total) * 100)) : 28;
    counterText =
      total > 0
        ? t(m.phaseTokensProgress, {
            done: formatInteger(read),
            total: formatInteger(total),
          })
        : formatInteger(read);
  } else if (engineState === "generating") {
    fillColor = "var(--monitor-emerald)";
    const generated = activeModel?.generated_tokens ?? 0;
    const maxTokens = activeModel?.max_tokens ?? 0;
    progressPct =
      maxTokens > 0
        ? Math.min(100, Math.max(6, (generated / maxTokens) * 100))
        : Math.min(92, Math.max(18, Math.log10(generated + 10) * 32));
    const decodeSpeed = speed.decode_now_tok_s;
    counterText =
      decodeSpeed != null && decodeSpeed > 0
        ? t(m.phaseTokensSpeed, {
            speed: formatTokPerSec(decodeSpeed),
            tokens: formatInteger(generated),
          })
        : t(m.phaseTokensCount, { tokens: formatInteger(generated) });
  } else {
    fillColor = "var(--monitor-amber)";
    progressPct = 100;
    counterText = t(m.phaseQueuedCount, { count: queued });
  }

  return (
    <div className="rounded-xl bg-card px-3.5 py-2.5 shadow-outline">
      <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
        <div className="flex items-center gap-2 font-medium text-foreground">
          <span
            aria-hidden="true"
            className="size-2 shrink-0 rounded-full"
            style={{ backgroundColor: fillColor }}
          />
          <span>{phaseLabel}</span>
          {queued > 0 && engineState !== "idle" ? (
            <span className="rounded-full bg-[var(--monitor-amber-soft)] px-2 py-0.5 text-[11px] font-medium tabular-nums text-[var(--monitor-amber)]">
              {t(m.phaseQueuedCount, { count: queued })}
            </span>
          ) : null}
        </div>
        <span className="font-mono text-xs tabular-nums text-muted-foreground">
          {counterText}
        </span>
      </div>
      <div className="mt-2 h-1.5 w-full overflow-hidden rounded-full bg-[var(--monitor-track)]">
        <div
          className="h-full rounded-full transition-[width] duration-300 ease-out motion-reduce:transition-none"
          style={{
            backgroundColor: fillColor,
            width: `${progressPct}%`,
          }}
        />
      </div>
    </div>
  );
}

/**
 * Formats localized bottleneck diagnosis copy from the closed `bottleneck.code`
 * and structured numeric `bottleneck.details`, falling back to `bottleneck.summary`
 * only for unknown future codes.
 */
export function formatBottleneckSummary(
  snapshot: LocalModelTelemetrySnapshot,
  t: ReturnType<typeof useT>,
): string {
  const {
    active_model: activeModel,
    bottleneck,
    engine_state: engineState,
    hardware,
    speed,
  } = snapshot;
  const details = bottleneck.details;

  switch (bottleneck.code) {
    case "unloaded":
      return t(m.bottleneckUnloaded);
    case "idle":
      return t(m.bottleneckIdle);
    case "swap_pressure": {
      const parts: string[] = [];
      if (details?.swap_gib != null && Number.isFinite(details.swap_gib)) {
        parts.push(
          t(m.bottleneckDetailSwap, {
            swap: details.swap_gib.toFixed(1),
          }),
        );
      }
      if (details?.ram_pct != null && Number.isFinite(details.ram_pct)) {
        parts.push(
          t(m.bottleneckDetailRam, {
            pct: String(Math.round(details.ram_pct)),
          }),
        );
      }
      if (details?.memory_pressure === "critical") {
        parts.push(t(m.bottleneckDetailCriticalOs));
      } else if (details?.memory_pressure === "warn") {
        parts.push(t(m.bottleneckDetailWarnOs));
      }
      const isCritical = bottleneck.severity === "critical";
      if (parts.length > 0) {
        const cause = parts.join(t(m.bottleneckDetailSep));
        return isCritical
          ? t(m.bottleneckSwapPressureCritical, { cause })
          : t(m.bottleneckSwapPressureWarn, { cause });
      }
      return isCritical
        ? t(m.bottleneckSwapPressureCriticalGeneric)
        : t(m.bottleneckSwapPressureWarnGeneric);
    }
    case "queue_wait": {
      const queued = details?.queued_requests ?? activeModel?.queued_requests;
      if (queued != null && queued > 0) {
        return t(m.bottleneckQueueWait, { count: queued });
      }
      return t(m.bottleneckQueueWaitGeneric);
    }
    case "ssd_cold_experts": {
      const disk = details?.disk_read_mb_s;
      const gpu = details?.gpu_util_pct;
      if (disk != null && Number.isFinite(disk)) {
        const diskStr = formatInteger(Math.round(disk));
        if (gpu != null && Number.isFinite(gpu)) {
          return t(m.bottleneckSsdColdExpertsWithGpu, {
            disk: diskStr,
            gpu: String(Math.round(gpu)),
          });
        }
        return t(m.bottleneckSsdColdExperts, { disk: diskStr });
      }
      return t(m.bottleneckSsdColdExpertsGeneric);
    }
    case "cold_prefill": {
      const total = details?.prompt_total;
      if (total != null && total > 0) {
        const read = details?.prompt_read ?? 0;
        const reused = details?.reused_tokens ?? 0;
        const cachedPct = Math.round(
          Math.min(100, Math.max(0, (reused / total) * 100)),
        );
        return t(m.bottleneckColdPrefill, {
          cachedPct: String(cachedPct),
          read: formatInteger(read),
          total: formatInteger(total),
        });
      }
      return t(m.bottleneckColdPrefillGeneric);
    }
    case "healthy": {
      const isReading = engineState === "reading";
      const tokS = details?.tok_s ?? speed.decode_now_tok_s;
      const prefillTokS = details?.prefill_tok_s ?? speed.prefill_now_tok_s;
      const gpu = details?.gpu_util_pct ?? hardware.gpu.util_pct;
      let status: string;
      if (!isReading && tokS != null && tokS > 0) {
        status = t(m.bottleneckHealthyGeneratingSpeed, {
          speed: formatTokPerSec(tokS),
        });
      } else if (isReading && prefillTokS != null && prefillTokS > 0) {
        status = t(m.bottleneckHealthyReadingSpeed, {
          speed: formatTokPerSec(prefillTokS),
        });
      } else if (isReading) {
        status = t(m.bottleneckHealthyReading);
      } else {
        status = t(m.bottleneckHealthyGenerating);
      }
      if (gpu != null && Number.isFinite(gpu)) {
        return t(m.bottleneckHealthyWithGpu, {
          gpu: String(Math.round(gpu)),
          status,
        });
      }
      return status;
    }
    default:
      return bottleneck.summary;
  }
}

function BottleneckBanner({
  modelsHref,
  showManageAction,
  snapshot,
  t,
}: {
  readonly modelsHref: string;
  readonly showManageAction: boolean;
  readonly snapshot: LocalModelTelemetrySnapshot;
  readonly t: ReturnType<typeof useT>;
}) {
  const { bottleneck } = snapshot;
  const isCritical = bottleneck.severity === "critical";
  const isWarn = bottleneck.severity === "warn";

  const surfaceClass = isCritical
    ? "bg-[var(--monitor-crimson-soft)] ring-1 ring-[var(--monitor-crimson)]/25"
    : isWarn
      ? "bg-[var(--monitor-amber-soft)] ring-1 ring-[var(--monitor-amber)]/25"
      : "bg-[var(--monitor-emerald-soft)] ring-1 ring-[var(--monitor-emerald)]/20";

  const accentClass = isCritical
    ? "text-[var(--monitor-crimson)]"
    : isWarn
      ? "text-[var(--monitor-amber)]"
      : "text-[var(--monitor-emerald)]";

  const localizedSummary = formatBottleneckSummary(snapshot, t);

  return (
    <aside
      aria-live="polite"
      className={cn(
        "flex flex-wrap items-center justify-between gap-2 rounded-xl px-3.5 py-2 text-xs",
        surfaceClass,
      )}
      data-bottleneck-code={bottleneck.code}
      data-bottleneck-severity={bottleneck.severity}
      role={isCritical ? "alert" : "status"}
    >
      <div className="flex min-w-0 flex-1 items-center gap-2">
        <Icon
          className={cn("shrink-0", accentClass)}
          icon={isCritical || isWarn ? Alert02Icon : CheckmarkCircle02Icon}
          size={15}
        />
        <span className="min-w-0 text-foreground/95">{localizedSummary}</span>
      </div>

      {showManageAction ? (
        <Link
          className={cn(
            "inline-flex shrink-0 items-center gap-1 font-medium transition-opacity hover:opacity-80 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
            accentClass,
          )}
          to={modelsHref}
        >
          <span>{t(m.manageModelsAction)}</span>
          <Icon icon={ArrowRight01Icon} size={13} />
        </Link>
      ) : null}
    </aside>
  );
}
