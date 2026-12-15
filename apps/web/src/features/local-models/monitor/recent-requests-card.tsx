import { Activity01Icon } from "@hugeicons/core-free-icons";
import { useState } from "react";

import { Icon } from "@/components/ui/icon";
import { Hint } from "@/features/local-computer/computer-hint";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import {
  formatClockTime,
  formatCompactTokens,
  formatDurationSeconds,
  formatInteger,
  formatTokPerSec,
} from "./monitor-math";
import { localModelMonitorMessages as m } from "./monitor.messages";
import type {
  LocalModelTelemetryRecentRequest,
  LocalModelTelemetryRequestStatus,
  LocalModelTelemetrySnapshot,
} from "./monitor-types";

const DEFAULT_VISIBLE_ROWS = 12;

export interface RecentRequestsCardProps {
  readonly className?: string;
  readonly snapshot: LocalModelTelemetrySnapshot;
}

export function RecentRequestsCard({
  className,
  snapshot,
}: RecentRequestsCardProps) {
  const t = useT();
  const [showAll, setShowAll] = useState(false);
  const { recent_requests: requests, session_totals: totals, speed } = snapshot;

  const visibleRequests = showAll
    ? requests
    : requests.slice(0, DEFAULT_VISIBLE_ROWS);
  const hasMore = requests.length > DEFAULT_VISIBLE_ROWS;

  const showSourceColumn = requests.some(
    (req) =>
      Boolean(req.agent_name?.trim()) ||
      Boolean(req.room_name?.trim()) ||
      Boolean(req.source_kind),
  );
  const showVramHitColumn = requests.some(
    (req) => req.vram_hit_rate_pct != null,
  );

  const decodeAvg =
    speed.decode_avg_tok_s ??
    (totals.decode_ms > 0
      ? totals.output_tokens / (totals.decode_ms / 1_000)
      : null);
  const prefillAvg =
    speed.prefill_avg_tok_s ??
    (totals.prompt_ms > 0
      ? Math.max(0, totals.prompt_tokens - totals.reused_tokens) /
        (totals.prompt_ms / 1_000)
      : null);
  const reusedPct =
    totals.prompt_reused_pct ??
    (totals.prompt_tokens > 0
      ? Math.min(100, (totals.reused_tokens / totals.prompt_tokens) * 100)
      : 0);

  return (
    <section
      aria-label={t(m.cardRecentRequests)}
      className={cn(
        "flex min-w-0 flex-col justify-between gap-3 rounded-2xl bg-card p-4 shadow-outline sm:p-5",
        className,
      )}
    >
      <div className="flex min-w-0 flex-col gap-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-2">
            <h2 className="text-sm font-semibold tracking-[-0.01em] text-foreground">
              {t(m.cardRecentRequests)}
            </h2>
            {decodeAvg != null && decodeAvg > 0 ? (
              <Hint
                align="start"
                floating
                focusable
                placement="top"
                text={t(m.avgDecodeTooltip, {
                  prefill: formatTokPerSec(prefillAvg),
                  tokens: formatCompactTokens(
                    totals.prompt_tokens + totals.output_tokens,
                  ),
                })}
              >
                <span className="inline-flex h-5 items-center rounded-full bg-muted px-2 text-[11px] font-medium tabular-nums text-muted-foreground">
                  {t(m.avgDecodePill, { speed: formatTokPerSec(decodeAvg) })}
                </span>
              </Hint>
            ) : null}
          </div>

          {hasMore ? (
            <button
              className="rounded-md px-2 py-0.5 text-xs font-medium text-muted-foreground transition-colors hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              onClick={() => setShowAll((current) => !current)}
              type="button"
            >
              {showAll
                ? t(m.showFewerRequests)
                : t(m.showAllRequests, { count: String(requests.length) })}
            </button>
          ) : null}
        </div>

        {visibleRequests.length === 0 ? (
          <div className="flex flex-col items-center justify-center gap-2 rounded-xl bg-muted/35 px-4 py-10 text-center">
            <span className="flex size-9 items-center justify-center rounded-full bg-muted text-muted-foreground">
              <Icon icon={Activity01Icon} size={18} />
            </span>
            <p className="text-sm font-medium text-foreground">
              {t(m.requestsEmptyTitle)}
            </p>
            <p className="max-w-sm text-xs leading-relaxed text-muted-foreground">
              {t(m.requestsEmptyBody)}
            </p>
          </div>
        ) : (
          <div className="w-full max-w-full overflow-x-auto">
            <table className="w-full border-collapse text-left text-[11.5px] tabular-nums">
              <thead>
                <tr className="border-b border-border/70 text-[10px] font-medium uppercase tracking-[0.04em] text-muted-foreground/85">
                  <th className="py-2 pr-2 font-medium whitespace-nowrap">
                    {t(m.colTime)}
                  </th>
                  <th className="px-1.5 py-2 font-medium whitespace-nowrap">
                    {t(m.colStatus)}
                  </th>
                  {showSourceColumn ? (
                    <th className="px-1.5 py-2 font-medium whitespace-nowrap">
                      {t(m.colSource)}
                    </th>
                  ) : null}
                  <th className="px-1.5 py-2 text-right font-medium whitespace-nowrap">
                    {t(m.colPrompt)}
                  </th>
                  <th className="px-1.5 py-2 text-right font-medium whitespace-nowrap">
                    {t(m.colReused)}
                  </th>
                  <th className="px-1.5 py-2 text-right font-medium whitespace-nowrap">
                    {t(m.colOutput)}
                  </th>
                  <th className="px-1.5 py-2 text-right font-medium whitespace-nowrap">
                    {t(m.colPrefill)}
                  </th>
                  <th className="px-1.5 py-2 text-right font-medium whitespace-nowrap">
                    {t(m.colDecode)}
                  </th>
                  {showVramHitColumn ? (
                    <th className="px-1.5 py-2 text-right font-medium whitespace-nowrap">
                      {t(m.colVramHit)}
                    </th>
                  ) : null}
                  <th className="py-2 pl-1.5 text-right font-medium whitespace-nowrap">
                    {t(m.colDuration)}
                  </th>
                </tr>
              </thead>
              <tbody className="divide-y divide-border/50">
                {visibleRequests.map((req) => (
                  <RequestRow
                    key={req.id}
                    request={req}
                    showSourceColumn={showSourceColumn}
                    showVramHitColumn={showVramHitColumn}
                  />
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {totals.requests > 0 ? (
        <p className="border-t border-border/70 pt-3 text-xs tabular-nums text-muted-foreground">
          {totals.since_unix_ms
            ? t(m.requestsSummarySince, {
                output: formatCompactTokens(totals.output_tokens),
                prompt: formatCompactTokens(totals.prompt_tokens),
                requests: t(m.sessionRequestCount, { count: totals.requests }),
                reusedPct: String(Math.round(reusedPct)),
                since: formatClockTime(totals.since_unix_ms),
                speed: formatTokPerSec(decodeAvg),
              })
            : t(m.requestsSummaryNoSince, {
                output: formatCompactTokens(totals.output_tokens),
                prompt: formatCompactTokens(totals.prompt_tokens),
                requests: t(m.sessionRequestCount, { count: totals.requests }),
                reusedPct: String(Math.round(reusedPct)),
                speed: formatTokPerSec(decodeAvg),
              })}
        </p>
      ) : null}
    </section>
  );
}

function RequestRow({
  request,
  showSourceColumn,
  showVramHitColumn,
}: {
  readonly request: LocalModelTelemetryRecentRequest;
  readonly showSourceColumn: boolean;
  readonly showVramHitColumn: boolean;
}) {
  const t = useT();
  const reusedPct =
    request.prompt_tokens > 0
      ? Math.min(
          100,
          Math.round((request.reused_tokens / request.prompt_tokens) * 100),
        )
      : null;
  const sourceLabel = formatRequestSource(request, t);

  return (
    <tr className="transition-colors hover:bg-muted/35">
      <td className="py-2 pr-2 whitespace-nowrap text-muted-foreground">
        {formatClockTime(request.started_at_unix_ms, { includeSeconds: true })}
      </td>
      <td className="px-1.5 py-2 whitespace-nowrap">
        <RequestStatusPill status={request.status} />
      </td>
      {showSourceColumn ? (
        <td
          className="max-w-[116px] truncate px-1.5 py-2 text-foreground/85"
          title={sourceLabel ?? undefined}
        >
          {sourceLabel ?? "—"}
        </td>
      ) : null}
      <td className="px-1.5 py-2 text-right whitespace-nowrap text-foreground/90">
        {formatInteger(request.prompt_tokens)}
      </td>
      <td className="px-1.5 py-2 text-right whitespace-nowrap text-foreground/90">
        <span>{formatInteger(request.reused_tokens)}</span>
        {reusedPct != null && request.reused_tokens > 0 ? (
          <span className="ml-1 text-[10px] text-muted-foreground">
            {reusedPct}%
          </span>
        ) : null}
      </td>
      <td className="px-1.5 py-2 text-right whitespace-nowrap text-foreground/90">
        {formatInteger(request.output_tokens)}
      </td>
      <td className="px-1.5 py-2 text-right whitespace-nowrap text-muted-foreground">
        {request.prefill_tok_s != null && request.prefill_tok_s > 0
          ? formatTokPerSec(request.prefill_tok_s)
          : "—"}
      </td>
      <td className="px-1.5 py-2 text-right font-semibold whitespace-nowrap text-foreground">
        {request.decode_tok_s != null && request.decode_tok_s > 0
          ? formatTokPerSec(request.decode_tok_s)
          : "—"}
      </td>
      {showVramHitColumn ? (
        <td className="px-1.5 py-2 text-right whitespace-nowrap text-muted-foreground">
          {request.vram_hit_rate_pct != null
            ? `${Math.round(request.vram_hit_rate_pct)}%`
            : "—"}
        </td>
      ) : null}
      <td className="py-2 pl-1.5 text-right whitespace-nowrap text-muted-foreground">
        {formatDurationSeconds(request.duration_s)}
      </td>
    </tr>
  );
}

function formatRequestSource(
  request: LocalModelTelemetryRecentRequest,
  t: ReturnType<typeof useT>,
): string | null {
  const agent = request.agent_name?.trim();
  const room = request.room_name?.trim();
  if (agent && room) return `${agent} · ${room}`;
  if (agent) return agent;
  if (room) return room;
  switch (request.source_kind) {
    case "agent":
      return t(m.sourceKindAgent);
    case "voice":
      return t(m.sourceKindVoice);
    case "model_invoke":
      return t(m.sourceKindModelInvoke);
    case "engine":
      return t(m.sourceKindEngine);
    default:
      return null;
  }
}

function RequestStatusPill({
  status,
}: {
  readonly status: LocalModelTelemetryRequestStatus;
}) {
  const t = useT();
  let label: string;
  let pillClass: string;
  let dotClass: string;
  let pulse = false;

  switch (status) {
    case "streaming":
      label = t(m.reqStatusStreaming);
      pillClass =
        "bg-[var(--monitor-emerald-soft)] text-[var(--monitor-emerald)]";
      dotClass = "bg-[var(--monitor-emerald)]";
      pulse = true;
      break;
    case "reading":
      label = t(m.reqStatusReading);
      pillClass = "bg-[var(--monitor-teal-soft)] text-[var(--monitor-teal)]";
      dotClass = "bg-[var(--monitor-teal)]";
      pulse = true;
      break;
    case "done":
      label = t(m.reqStatusDone);
      pillClass = "bg-muted text-foreground/85";
      dotClass = "bg-muted-foreground/75";
      break;
    case "max_tokens":
      label = t(m.reqStatusMaxTokens);
      pillClass = "bg-[var(--monitor-amber-soft)] text-[var(--monitor-amber)]";
      dotClass = "bg-[var(--monitor-amber)]";
      break;
    case "stopped":
      label = t(m.reqStatusStopped);
      pillClass = "bg-[var(--monitor-amber-soft)] text-[var(--monitor-amber)]";
      dotClass = "bg-[var(--monitor-amber)]";
      break;
    case "closed":
      label = t(m.reqStatusClosed);
      pillClass = "bg-[var(--monitor-amber-soft)] text-[var(--monitor-amber)]";
      dotClass = "bg-[var(--monitor-amber)]";
      break;
    case "error":
      label = t(m.reqStatusError);
      pillClass =
        "bg-[var(--monitor-crimson-soft)] text-[var(--monitor-crimson)]";
      dotClass = "bg-[var(--monitor-crimson)]";
      break;
    case "timeout":
      label = t(m.reqStatusTimeout);
      pillClass =
        "bg-[var(--monitor-crimson-soft)] text-[var(--monitor-crimson)]";
      dotClass = "bg-[var(--monitor-crimson)]";
      break;
  }

  return (
    <span
      className={cn(
        "inline-flex items-center gap-1.5 rounded-full px-2 py-0.5 text-[11px] font-medium",
        pillClass,
      )}
    >
      <span className="relative flex size-1.5 shrink-0">
        {pulse ? (
          <span
            aria-hidden="true"
            className={cn(
              "absolute -inset-0.5 rounded-full opacity-55 animate-ping motion-reduce:animate-none",
              dotClass,
            )}
          />
        ) : null}
        <span
          aria-hidden="true"
          className={cn("relative block size-1.5 rounded-full", dotClass)}
        />
      </span>
      <span>{label}</span>
    </span>
  );
}
