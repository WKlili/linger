import {
  InformationCircleIcon,
  SecurityCheckIcon,
} from "@hugeicons/core-free-icons";
import { Link } from "react-router";

import { Icon } from "@/components/ui/icon";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import {
  formatClockTime,
  formatCompactTokens,
  formatContextWindow,
  formatEngineLabel,
  formatRequestAverage,
  formatSavedDuration,
  formatTokPerSec,
} from "./monitor-math";
import { localModelMonitorMessages as m } from "./monitor.messages";
import type {
  LocalModelTelemetryLoadedModel,
  LocalModelTelemetryLoadedModelRole,
  LocalModelTelemetrySnapshot,
} from "./monitor-types";

export interface ModelValueCardProps {
  readonly className?: string;
  readonly modelsHref: string;
  readonly snapshot: LocalModelTelemetrySnapshot;
}

export function ModelValueCard({
  className,
  modelsHref,
  snapshot,
}: ModelValueCardProps) {
  const t = useT();
  const {
    active_model: activeModel,
    loaded_models: loadedModels,
    session_totals: totals,
    speed,
  } = snapshot;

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
  const avgPrompt =
    totals.avg_prompt_tokens ??
    (totals.requests > 0 ? totals.prompt_tokens / totals.requests : null);
  const avgOutput =
    totals.avg_output_tokens ??
    (totals.requests > 0 ? totals.output_tokens / totals.requests : null);
  const reusedPct =
    totals.prompt_reused_pct ??
    (totals.prompt_tokens > 0
      ? Math.min(100, (totals.reused_tokens / totals.prompt_tokens) * 100)
      : null);
  const savedSeconds = totals.estimated_time_saved_s ?? null;
  const totalSessionTokens = totals.prompt_tokens + totals.output_tokens;

  const displayName = activeModel
    ? activeModel.display_name?.trim() || activeModel.name
    : null;
  const showQuantPill =
    activeModel?.quant &&
    displayName &&
    !displayName.toLowerCase().includes(activeModel.quant.toLowerCase());

  return (
    <section
      aria-label={t(m.cardModel)}
      className={cn(
        "flex min-w-0 flex-col justify-between gap-4 rounded-2xl bg-card p-4 shadow-outline sm:p-5",
        className,
      )}
    >
      <div className="flex flex-col gap-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-1.5 text-xs font-medium text-muted-foreground">
            <Icon icon={InformationCircleIcon} size={14} />
            <span>{t(m.cardModel)}</span>
          </div>
          {activeModel ? (
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="inline-flex h-5 items-center rounded-md bg-muted/80 px-1.5 font-mono text-[11px] font-medium text-muted-foreground">
                {formatEngineLabel(
                  activeModel.engine,
                  activeModel.engine_version,
                )}
              </span>
              {activeModel.context_tokens > 0 ? (
                <span className="inline-flex h-5 items-center rounded-md bg-muted/80 px-1.5 font-mono text-[11px] font-medium tabular-nums text-muted-foreground">
                  {t(m.contextBadge, {
                    context: formatContextWindow(activeModel.context_tokens),
                  })}
                </span>
              ) : null}
            </div>
          ) : null}
        </div>

        {activeModel && displayName ? (
          <>
            <div className="flex flex-wrap items-baseline gap-2">
              <h2 className="break-all text-[15px] font-semibold leading-snug tracking-[-0.015em] text-foreground">
                {displayName}
              </h2>
              {showQuantPill ? (
                <span className="inline-flex rounded bg-muted px-1.5 py-0.5 font-mono text-[10px] font-medium uppercase text-muted-foreground">
                  {activeModel.quant}
                </span>
              ) : null}
            </div>

            <dl className="space-y-1.5 text-[12.5px]">
              <LedgerRow
                label={t(m.rowDecodeAvg)}
                value={
                  decodeAvg != null
                    ? `${formatTokPerSec(decodeAvg)} ${t(m.unitTokPerSec)}`
                    : "—"
                }
              />
              <LedgerRow
                label={t(m.rowPrefillAvg)}
                value={
                  prefillAvg != null
                    ? `${formatTokPerSec(prefillAvg)} ${t(m.unitTokPerSec)}`
                    : "—"
                }
              />
              <LedgerRow
                label={t(m.rowPerRequest)}
                value={
                  totals.requests > 0 && avgPrompt != null && avgOutput != null
                    ? t(m.perRequestValue, {
                        output: formatRequestAverage(avgOutput),
                        prompt: formatRequestAverage(avgPrompt),
                      })
                    : "—"
                }
              />
              <LedgerRow
                label={t(m.rowPromptReused)}
                value={
                  reusedPct != null && totals.requests > 0 ? (
                    <span className="inline-flex items-center justify-end gap-1.5">
                      <span>{Math.round(reusedPct)}%</span>
                      {savedSeconds != null && savedSeconds >= 1 ? (
                        <span className="inline-flex rounded-full bg-[var(--monitor-emerald-soft)] px-1.5 py-px text-[10.5px] font-semibold text-[var(--monitor-emerald)]">
                          {t(m.savedTimePill, {
                            time: formatSavedDuration(savedSeconds),
                          })}
                        </span>
                      ) : null}
                    </span>
                  ) : (
                    "—"
                  )
                }
              />
              <LedgerRow
                label={t(m.rowSession)}
                value={
                  totals.requests > 0 ? (
                    totals.since_unix_ms ? (
                      t(m.sessionWithTime, {
                        requests: t(m.sessionRequestCount, {
                          count: totals.requests,
                        }),
                        since: formatClockTime(totals.since_unix_ms),
                      })
                    ) : (
                      t(m.sessionRequestCount, { count: totals.requests })
                    )
                  ) : (
                    <span className="font-normal text-muted-foreground">
                      {t(m.averagesStartOnFirst)}
                    </span>
                  )
                }
              />
            </dl>
          </>
        ) : (
          <div className="flex flex-col gap-2 py-2">
            <p className="text-sm font-semibold text-foreground">
              {t(m.noActiveModelTitle)}
            </p>
            <p className="text-xs leading-relaxed text-muted-foreground">
              {t(m.noActiveModelBody)}
            </p>
            <Link
              className="mt-1 inline-flex w-fit items-center text-xs font-medium text-app-link hover:underline"
              to={modelsHref}
            >
              {t(m.manageModelsAction)}
            </Link>
          </div>
        )}
      </div>

      <div className="flex flex-col gap-2 border-t border-border/70 pt-3">
        <div className="flex items-center justify-between gap-2 text-xs">
          <span className="inline-flex items-center gap-1.5 font-medium text-muted-foreground tabular-nums">
            <Icon
              className="shrink-0 text-[var(--monitor-emerald)]"
              icon={SecurityCheckIcon}
              size={13}
            />
            <span>
              {t(m.privateSessionVolume, {
                tokens: formatCompactTokens(totalSessionTokens),
              })}
            </span>
          </span>
        </div>

        {loadedModels.length > 0 ? (
          <div
            aria-label={t(m.coResidingLabel)}
            className="flex flex-wrap items-center gap-1.5"
          >
            {loadedModels.map((model) => (
              <LoadedModelPill key={model.id} model={model} />
            ))}
          </div>
        ) : null}
      </div>
    </section>
  );
}

function LedgerRow({
  label,
  value,
}: {
  readonly label: string;
  readonly value: React.ReactNode;
}) {
  return (
    <div className="flex items-baseline justify-between gap-3">
      <dt className="shrink-0 text-muted-foreground">{label}</dt>
      <dd className="min-w-0 text-right font-medium tabular-nums text-foreground">
        {value}
      </dd>
    </div>
  );
}

function roleLabel(
  role: LocalModelTelemetryLoadedModelRole,
  t: ReturnType<typeof useT>,
): string {
  switch (role) {
    case "llm":
      return t(m.roleLlm);
    case "asr":
      return t(m.roleAsr);
    case "tts":
      return t(m.roleTts);
    case "embedding":
      return t(m.roleEmbedding);
    default:
      return t(m.roleOther);
  }
}

function escapeRoleToken(value: string): string {
  return value.replaceAll(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function modelNameContainsRole(
  name: string,
  role: LocalModelTelemetryLoadedModelRole,
  label: string,
): boolean {
  const tokens = new Set<string>();
  const trimmedLabel = label.trim();
  if (trimmedLabel) tokens.add(trimmedLabel);
  if (role === "llm" || role === "asr" || role === "tts") {
    tokens.add(role);
  } else if (role === "embedding") {
    tokens.add("embedding");
    tokens.add("embed");
  }
  for (const token of tokens) {
    const pattern = new RegExp(
      `(?:^|[^\\p{L}\\p{N}])${escapeRoleToken(token)}(?:$|[^\\p{L}\\p{N}])`,
      "iu",
    );
    if (pattern.test(name)) return true;
  }
  return false;
}

function LoadedModelPill({
  model,
}: {
  readonly model: LocalModelTelemetryLoadedModel;
}) {
  const t = useT();
  const label = roleLabel(model.role, t);
  const showRoleSuffix = !modelNameContainsRole(model.name, model.role, label);
  const dotClass =
    model.state === "loaded"
      ? "bg-[var(--monitor-emerald)]"
      : model.state === "loading"
        ? "bg-[var(--monitor-amber)]"
        : "bg-muted-foreground/50";
  return (
    <span className="inline-flex max-w-full items-center gap-1.5 rounded-full bg-muted/65 px-2 py-0.5 text-[11px] font-medium text-foreground/90 ring-1 ring-border/60">
      <span
        aria-hidden="true"
        className={cn("size-1.5 shrink-0 rounded-full", dotClass)}
      />
      <span className="max-w-[150px] truncate">{model.name}</span>
      {showRoleSuffix ? (
        <span className="shrink-0 font-mono text-[10px] uppercase text-muted-foreground">
          {label}
        </span>
      ) : null}
    </span>
  );
}
