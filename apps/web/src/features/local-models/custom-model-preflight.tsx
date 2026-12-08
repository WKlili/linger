import {
  ArrowDown01Icon,
  ArrowUp01Icon,
  InformationCircleIcon,
  SparklesIcon,
} from "@hugeicons/core-free-icons";
import { type ReactNode, useState } from "react";

import { Icon } from "@/components/ui/icon";
import { SettingsStatusBadge } from "@/features/settings/settings-ui";
import { RichMessage, useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";
import { formatBytes } from "@/lib/format-bytes";

import {
  PreflightDiskCheckCard,
  PreflightDownloadAction,
  PreflightMemoryCheckCard,
} from "./custom-model-preflight-checks";
import {
  type CustomHostHeadroom,
  evaluatePreflight,
  sortQuantVariantsBySize,
} from "./custom-model-rules";
import { repoBrandSubject } from "./custom-model-search";
import { customModelsMessages as cm } from "./custom-models.messages";
import type {
  CustomModelProbeRepo,
  CustomModelProbeResponse,
  CustomModelQuantVariant,
} from "./custom-models-queries";
import { ModelBrandIcon } from "./local-model-brand-icon";
import { formatGigabytes } from "./local-models-rules";

/** A size such as "1 GB" never breaks between the number and the unit. */
function keepTogether(text: ReactNode) {
  return <span className="whitespace-nowrap">{text}</span>;
}

interface PreflightRepoSummaryProps {
  host: CustomHostHeadroom;
  isSweetSpot: boolean;
  matchedFileName?: string;
  probe: CustomModelProbeResponse;
  repo: CustomModelProbeRepo;
  selectedQuant: CustomModelQuantVariant;
}

function PreflightRepoSummary({
  host,
  isSweetSpot,
  matchedFileName,
  probe,
  repo,
  selectedQuant,
}: PreflightRepoSummaryProps) {
  const t = useT();
  const [shardsExpanded, setShardsExpanded] = useState(false);

  return (
    <>
      <div className="flex items-start gap-3">
        <ModelBrandIcon model={repoBrandSubject(repo)} />
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-1.5">
            <h4 className="truncate text-sm font-medium text-foreground">
              {repo.repo_id}
            </h4>
            {repo.format ? (
              <span className="inline-flex h-5 items-center rounded-full bg-muted px-2 text-[10px] font-medium uppercase text-muted-foreground">
                {repo.format}
              </span>
            ) : null}
            <span className="inline-flex h-5 items-center rounded-full bg-card px-2 text-[10px] font-medium text-muted-foreground shadow-outline">
              {repo.hub === "huggingface"
                ? t(cm.hubHuggingFace)
                : t(cm.hubModelScope)}
            </span>
            {probe.token_provided ? (
              <SettingsStatusBadge className="h-5 px-2 text-[10px]">
                {t(cm.tokenUnlockedBadge)}
              </SettingsStatusBadge>
            ) : null}
          </div>
          {probe.gguf_meta ? (
            <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-muted-foreground">
              {probe.gguf_meta.architecture ? (
                <span>
                  {t(cm.archMeta, { arch: probe.gguf_meta.architecture })}
                </span>
              ) : null}
              {probe.gguf_meta.n_ctx_train ? (
                <span>
                  {t(cm.contextKilo, {
                    value: Math.round(probe.gguf_meta.n_ctx_train / 1024),
                  })}
                </span>
              ) : null}
              {probe.gguf_meta.moe ? <span>{t(cm.moeMeta)}</span> : null}
              {repo.license ? <span>{repo.license}</span> : null}
            </div>
          ) : repo.license ? (
            <p className="mt-1 text-xs text-muted-foreground">{repo.license}</p>
          ) : null}
          {matchedFileName ? (
            <p className="mt-1 text-xs text-app-info">
              {t(cm.matchedFileNote, { file: matchedFileName })}
            </p>
          ) : null}
        </div>
      </div>

      {/* Selected sweet-spot quant summary */}
      <div className="mt-3 rounded-xl bg-card p-3 shadow-outline">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="text-xs font-medium text-foreground">
              {selectedQuant.label}
            </span>
            {isSweetSpot ? (
              <span className="inline-flex h-5 items-center gap-1 rounded-full bg-[var(--app-mention-surface)] px-2 text-[11px] font-medium text-app-info">
                <Icon icon={SparklesIcon} size={11} />
                {t(cm.sweetSpotBadge)}
              </span>
            ) : null}
            {selectedQuant.already_installed ? (
              <SettingsStatusBadge className="h-5 px-2 text-[11px]">
                {t(cm.alreadyInstalledBadge)}
              </SettingsStatusBadge>
            ) : null}
            {selectedQuant.shard_count > 1 ? (
              <button
                aria-expanded={shardsExpanded}
                className="inline-flex h-5 items-center gap-1 rounded-full bg-muted px-2 text-[11px] font-medium text-muted-foreground transition-colors hover:text-foreground"
                onClick={() => setShardsExpanded((open) => !open)}
                type="button"
              >
                {t(cm.shardsMerged, { count: selectedQuant.shard_count })}
                <Icon
                  icon={shardsExpanded ? ArrowUp01Icon : ArrowDown01Icon}
                  size={11}
                />
              </button>
            ) : null}
          </div>
          <span className="text-xs font-medium tabular-nums text-foreground">
            {t(cm.downloadSizeLabel, {
              size: formatGigabytes(selectedQuant.total_download_bytes, t),
            })}
          </span>
        </div>
        {selectedQuant.bits_per_weight !== undefined ? (
          <p className="mt-1 text-xs text-muted-foreground tabular-nums">
            {t(cm.bitsPerWeight, {
              bits: Number(selectedQuant.bits_per_weight.toFixed(2)),
            })}
          </p>
        ) : null}
        {host.engineDownloadBytes > 0 ? (
          <p className="mt-2 flex items-center gap-1.5 rounded-lg bg-muted/55 px-2.5 py-1.5 text-xs text-muted-foreground tabular-nums">
            <Icon className="shrink-0" icon={InformationCircleIcon} size={13} />
            <span>
              <RichMessage
                message={cm.engineIncludedNote}
                tags={{ size: keepTogether }}
                values={{
                  size: formatGigabytes(host.engineDownloadBytes, t),
                }}
              />
            </span>
          </p>
        ) : null}
        {selectedQuant.mmproj_file ? (
          <p className="mt-2 flex items-center gap-1.5 rounded-lg bg-muted/55 px-2.5 py-1.5 text-xs text-muted-foreground">
            <Icon className="shrink-0" icon={InformationCircleIcon} size={13} />
            <span className="truncate">
              {t(cm.mmprojCompanionNote, {
                file: selectedQuant.mmproj_file,
                size: formatGigabytes(selectedQuant.mmproj_bytes, t),
              })}
            </span>
          </p>
        ) : null}
        {shardsExpanded && selectedQuant.files.length > 1 ? (
          <ul className="mt-2 space-y-0.5 border-t border-border/50 pt-2 font-mono text-[11px] text-muted-foreground">
            {selectedQuant.files.map((file) => (
              <li className="truncate" key={file.path}>
                • {file.path}
              </li>
            ))}
          </ul>
        ) : null}
      </div>
    </>
  );
}

interface PreflightQuantGridProps {
  host: CustomHostHeadroom;
  metadataComplete: boolean;
  onSelectQuant: (quantId: string) => void;
  selectedQuantId: string;
  variants: readonly CustomModelQuantVariant[];
}

function PreflightQuantGrid({
  host,
  metadataComplete,
  onSelectQuant,
  selectedQuantId,
  variants,
}: PreflightQuantGridProps) {
  const t = useT();
  if (variants.length <= 1) {
    return null;
  }

  return (
    <div className="mt-3">
      <p className="mb-1.5 text-xs font-medium text-muted-foreground">
        {t(cm.selectQuantHeading, { count: variants.length })}
      </p>
      <div className="grid grid-cols-1 gap-1.5 sm:grid-cols-2">
        {variants.map((variant) => {
          const chosen = variant.id === selectedQuantId;
          const varCheck = evaluatePreflight({
            host,
            metadataComplete,
            quantVariants: variants,
            selectedQuant: variant,
          });
          return (
            <button
              className={cn(
                "flex items-center justify-between gap-2 rounded-xl px-2.5 py-2 text-left text-xs transition-colors duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring motion-reduce:transition-none",
                chosen
                  ? "bg-card text-foreground shadow-sm ring-1 ring-inset ring-foreground/25"
                  : "bg-card/70 text-muted-foreground shadow-outline hover:bg-card hover:text-foreground",
              )}
              key={variant.id}
              onClick={() => onSelectQuant(variant.id)}
              type="button"
            >
              <div className="min-w-0">
                <div className="flex items-center gap-1.5 font-medium text-foreground">
                  <span className="truncate">{variant.label}</span>
                  {variant.shard_count > 1 ? (
                    <span className="rounded-full bg-muted px-1.5 text-[10px] text-muted-foreground">
                      {variant.shard_count}x
                    </span>
                  ) : null}
                </div>
                {/* Size and memory each stay on one line; a narrow chip wraps
                    between them, never inside a unit. */}
                <span className="flex flex-wrap gap-x-1 text-[11px] tabular-nums text-muted-foreground">
                  {/* MB below 1 GB, so neighbouring small quants read as
                      different sizes. */}
                  <span className="whitespace-nowrap">
                    {formatBytes(variant.total_download_bytes)} ·
                  </span>
                  <span className="whitespace-nowrap">
                    {t(cm.quantOptionMemory, {
                      memory: formatGigabytes(varCheck.estimatedMemoryBytes, t),
                    })}
                  </span>
                </span>
              </div>
              <span
                className={cn(
                  "size-2 shrink-0 rounded-full",
                  !varCheck.diskOk
                    ? "bg-app-danger"
                    : varCheck.memoryTier === "comfortable"
                      ? "bg-muted-foreground/45"
                      : varCheck.memoryTier === "tight"
                        ? "bg-app-warning"
                        : "bg-app-danger",
                )}
              />
            </button>
          );
        })}
      </div>
    </div>
  );
}

interface PreflightPanelProps {
  activeDownloadPresent: boolean;
  disabled?: boolean;
  /** Why the last download did not start, shown beside the button that tried. */
  downloadError?: string;
  host: CustomHostHeadroom;
  matchedFileName?: string;
  onSelectQuant: (quantId: string) => void;
  onStartDownload: (
    variant: CustomModelQuantVariant,
    acceptedRisk: boolean,
  ) => void;
  probe: CustomModelProbeResponse;
  selectedQuantId: string;
  startingDownload?: boolean;
}

export function PreflightPanel({
  activeDownloadPresent,
  disabled = false,
  downloadError,
  host,
  matchedFileName,
  onSelectQuant,
  onStartDownload,
  probe,
  selectedQuantId,
  startingDownload = false,
}: PreflightPanelProps) {
  const t = useT();
  const repo = probe.repo;
  const variants = sortQuantVariantsBySize(probe.quant_variants ?? []);
  const selectedQuant =
    variants.find((q) => q.id === selectedQuantId) ?? variants[0];

  if (!repo || !selectedQuant) {
    return null;
  }

  const assessment = evaluatePreflight({
    host,
    metadataComplete: probe.metadata_complete ?? true,
    metadataNote: probe.metadata_note,
    quantVariants: variants,
    selectedQuant,
  });
  const isSweetSpot = probe.recommended_variant_id === selectedQuant.id;
  const downloadBlocked =
    disabled ||
    activeDownloadPresent ||
    startingDownload ||
    selectedQuant.already_installed;

  return (
    <div className="space-y-4">
      <div className="rounded-xl bg-muted/35 p-3.5">
        <PreflightRepoSummary
          host={host}
          isSweetSpot={isSweetSpot}
          matchedFileName={matchedFileName}
          probe={probe}
          repo={repo}
          selectedQuant={selectedQuant}
        />
        <PreflightQuantGrid
          host={host}
          metadataComplete={probe.metadata_complete ?? true}
          onSelectQuant={onSelectQuant}
          selectedQuantId={selectedQuant.id}
          variants={variants}
        />
      </div>

      {/* Honest Tiered Preflight Card */}
      <div className="rounded-xl bg-muted/35 p-3.5">
        <div className="flex items-center justify-between gap-2">
          <h4 className="text-xs font-medium text-muted-foreground">
            {t(cm.preflightHeading, { host: host.shortLabel })}
          </h4>
          <span className="text-xs text-muted-foreground">
            {t(cm.standbyIsolatedBadge)}
          </span>
        </div>

        <PreflightDiskCheckCard
          assessment={assessment}
          host={host}
          onSelectQuant={onSelectQuant}
        />
        <PreflightMemoryCheckCard
          assessment={assessment}
          onSelectQuant={onSelectQuant}
        />
        <PreflightDownloadAction
          assessment={assessment}
          downloadBlocked={downloadBlocked}
          downloadError={downloadError}
          host={host}
          onStartDownload={onStartDownload}
          selectedQuant={selectedQuant}
          startingDownload={startingDownload}
        />
      </div>
    </div>
  );
}
