import {
  Cancel01Icon,
  Layers01Icon,
  Link01Icon,
  Search01Icon,
} from "@hugeicons/core-free-icons";
import { type FormEvent } from "react";

import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import {
  segmentedItemClassName,
  segmentedTrackClassName,
} from "@/components/ui/segmented-tabs";
import { Skeleton } from "@/components/ui/skeleton";
import {
  SettingsCard,
  SettingsStatusBadge,
} from "@/features/settings/settings-ui";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import {
  type CustomHostHeadroom,
  formatCompactCount,
  parseOmniboxInput,
} from "./custom-model-rules";
import { customModelsMessages as cm } from "./custom-models.messages";
import type {
  CustomModelHub,
  CustomModelSearchHub,
  CustomModelSearchResultItem,
  CustomModelSearchWarning,
} from "./custom-models-queries";
import { ModelBrandIcon } from "./local-model-brand-icon";
import type { LocalModel } from "./local-models-queries";
import { formatGigabytes } from "./local-models-rules";

/** Brand lookup for a repository not yet downloaded; only Hugging Face URLs carry an org. */
export function repoBrandSubject(repo: {
  family?: LocalModel["family"];
  hub: string;
  repo_id: string;
}) {
  return {
    family: repo.family,
    id: repo.repo_id,
    source_url:
      repo.hub === "huggingface"
        ? `https://huggingface.co/${repo.repo_id}`
        : undefined,
  };
}

/** Where an `owner/repo` shorthand is probed: "All hubs" probes Hugging Face. */
export function shorthandProbeHub(hub: CustomModelSearchHub): CustomModelHub {
  return hub === "all" ? "huggingface" : hub;
}

interface OmniboxInputProps {
  disabled?: boolean;
  host: CustomHostHeadroom;
  hub: CustomModelSearchHub;
  inputValue: string;
  loading?: boolean;
  onChangeHub: (hub: CustomModelSearchHub) => void;
  onChangeInput: (value: string) => void;
  onSubmit: () => void;
}

/**
 * The one hub control: it filters search results and decides where an
 * `owner/repo` shorthand is probed. A pasted URL names its own hub, and the
 * hint under the input always says where a probe will go.
 */
export function OmniboxInput({
  disabled = false,
  host,
  hub,
  inputValue,
  loading = false,
  onChangeHub,
  onChangeInput,
  onSubmit,
}: OmniboxInputProps) {
  const t = useT();
  const parsed = parseOmniboxInput(inputValue, shorthandProbeHub(hub));
  const isDirectRepo = parsed.mode === "repo";
  const formatSummary = host.supportsMlx
    ? t(cm.formatGgufAndMlx)
    : t(cm.formatGgufOnly);
  const hubName = (value: CustomModelHub) =>
    value === "huggingface" ? t(cm.hubHuggingFace) : t(cm.hubModelScope);
  // A shorthand under "All hubs" is the one case where the probe target is a
  // choice the user did not make, so the hint says how to change it.
  const probeHint =
    isDirectRepo && parsed.repoId && parsed.hub
      ? t(
          hub === "all" && !parsed.fromUrl
            ? cm.probeTargetAllHubsHint
            : cm.probeTargetHint,
          { hub: hubName(parsed.hub), repo: parsed.repoId },
        )
      : undefined;

  function handleFormSubmit(event: FormEvent) {
    event.preventDefault();
    if (disabled || loading) return;
    onSubmit();
  }

  return (
    <form className="space-y-2" onSubmit={handleFormSubmit}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div
          aria-label={t(cm.hubSourceGroup)}
          className={segmentedTrackClassName}
          role="radiogroup"
        >
          {(
            [
              { id: "all", label: t(cm.hubAll) },
              { id: "huggingface", label: t(cm.hubHuggingFace) },
              { id: "modelscope", label: t(cm.hubModelScope) },
            ] as const
          ).map((item) => (
            <button
              aria-checked={hub === item.id}
              className={segmentedItemClassName(hub === item.id)}
              disabled={disabled}
              key={item.id}
              onClick={() => onChangeHub(item.id)}
              role="radio"
              type="button"
            >
              {item.label}
            </button>
          ))}
        </div>

        <SettingsStatusBadge>
          <Icon icon={Layers01Icon} size={12} />
          {formatSummary}
        </SettingsStatusBadge>
      </div>

      <div className="flex items-stretch gap-2">
        <div className="relative min-w-0 flex-1">
          <span className="pointer-events-none absolute top-1/2 left-2.5 -translate-y-1/2 text-muted-foreground">
            <Icon icon={isDirectRepo ? Link01Icon : Search01Icon} size={15} />
          </span>
          <input
            aria-label={t(cm.omniboxLabel)}
            className="ui-field-control h-9 w-full pr-8 pl-8 text-sm text-foreground"
            disabled={disabled}
            onChange={(event) => onChangeInput(event.target.value)}
            placeholder={t(cm.omniboxPlaceholder)}
            type="text"
            value={inputValue}
          />
          {inputValue && !disabled ? (
            <button
              aria-label={t(cm.clearInput)}
              className="absolute top-1/2 right-2 -translate-y-1/2 rounded p-0.5 text-muted-foreground hover:bg-muted hover:text-foreground"
              onClick={() => onChangeInput("")}
              type="button"
            >
              <Icon icon={Cancel01Icon} size={13} />
            </button>
          ) : null}
        </div>
        <Button
          disabled={disabled}
          loading={loading}
          size="compact"
          tone="primary"
          type="submit"
        >
          {t(isDirectRepo ? cm.probeAction : cm.searchAction)}
        </Button>
      </div>
      {probeHint ? (
        <p className="text-[11px] text-muted-foreground" role="status">
          {probeHint}
        </p>
      ) : null}
    </form>
  );
}

interface SearchResultsListProps {
  disabled?: boolean;
  loading?: boolean;
  onSelectRepo: (item: CustomModelSearchResultItem) => void;
  query: string;
  results: readonly CustomModelSearchResultItem[];
  searchedHub?: CustomModelSearchHub;
  selectedRepoKey?: string;
  warnings?: readonly CustomModelSearchWarning[];
}

export function SearchResultsList({
  disabled = false,
  loading = false,
  onSelectRepo,
  query,
  results,
  searchedHub = "all",
  selectedRepoKey,
  warnings = [],
}: SearchResultsListProps) {
  const t = useT();
  // One line per hub; a mirror fallback still returned results, so it is not
  // worth a notice. Unknown codes from a newer tool read as unavailable. When
  // only one hub was searched there are no other results to point to.
  const searchedBoth = searchedHub === "all";
  const warningLines = [
    ...new Map(
      warnings
        .filter((warning) => warning.code !== "HUB_FALLBACK")
        .map((warning) => [warning.hub, warning] as const),
    ).values(),
  ].map((warning) => {
    const hub =
      warning.hub === "huggingface"
        ? t(cm.hubHuggingFace)
        : t(cm.hubModelScope);
    return {
      hub: warning.hub,
      text:
        warning.code === "RATE_LIMITED"
          ? t(cm.searchWarningRateLimited, { hub })
          : warning.code === "HUB_SCHEMA_DRIFT"
            ? t(
                searchedBoth
                  ? cm.searchWarningSchemaDrift
                  : cm.searchWarningSchemaDriftOnly,
                { hub },
              )
            : t(
                searchedBoth
                  ? cm.searchWarningUnavailable
                  : cm.searchWarningUnavailableOnly,
                { hub },
              ),
    };
  });

  if (loading) {
    return (
      <SettingsCard aria-busy="true" className="overflow-hidden" role="status">
        <span className="sr-only">{t(cm.loadingCatalog)}</span>
        {[0, 1, 2].map((index) => (
          <div className="flex items-start gap-3 px-4 py-3" key={index}>
            <Skeleton className="mt-0.5 size-8 shrink-0 rounded-lg" />
            <div className="min-w-0 flex-1 space-y-2">
              <Skeleton className="h-4 w-48" />
              <Skeleton className="h-3 w-full max-w-md" />
              <Skeleton className="h-3 w-36" />
            </div>
          </div>
        ))}
      </SettingsCard>
    );
  }

  return (
    <div className="flex flex-col gap-3">
      {warningLines.length > 0 ? (
        <div
          className="space-y-0.5 rounded-2xl bg-[var(--app-status-warning-surface)]/75 px-4 py-3 text-xs text-app-warning"
          role="status"
        >
          {warningLines.map((line) => (
            <p key={line.hub}>{line.text}</p>
          ))}
        </div>
      ) : null}

      {results.length === 0 ? (
        <SettingsCard className="px-4 py-6 text-center" divided={false}>
          <p className="text-sm font-medium text-foreground">
            {query
              ? t(cm.noSearchResultsTitle, { query })
              : t(cm.noSearchResultsEmptyTitle)}
          </p>
          <p className="mt-1 text-xs text-muted-foreground">
            {t(cm.noSearchResultsBody)}
          </p>
        </SettingsCard>
      ) : (
        <>
          <div className="flex items-center justify-between px-1 text-xs text-muted-foreground">
            <span>
              {query
                ? t(cm.catalogResultsSummaryQuery, {
                    count: results.length,
                    query,
                  })
                : t(cm.catalogResultsSummary, { count: results.length })}
            </span>
            <span>{t(cm.zeroDownloadProbe)}</span>
          </div>

          <SettingsCard className="overflow-hidden">
            {results.map((repo) => {
              const repoKey = `${repo.hub}:${repo.repo_id}`;
              const isSelected = repoKey === selectedRepoKey;
              return (
                <button
                  className={cn(
                    "flex w-full items-start gap-3 px-4 py-3 text-left transition-colors duration-150 focus-visible:outline-none focus-visible:bg-muted/40 disabled:opacity-60 motion-reduce:transition-none",
                    isSelected ? "bg-muted/45" : "bg-card hover:bg-muted/30",
                  )}
                  disabled={disabled}
                  key={repoKey}
                  onClick={() => onSelectRepo(repo)}
                  type="button"
                >
                  <ModelBrandIcon
                    className="mt-0.5"
                    model={repoBrandSubject(repo)}
                  />
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="truncate text-sm font-medium text-foreground">
                        {repo.repo_id}
                      </span>
                      <span className="inline-flex h-5 items-center rounded-full bg-muted px-2 text-[10px] font-medium uppercase text-muted-foreground">
                        {repo.format}
                      </span>
                      <span className="inline-flex h-5 items-center rounded-full bg-muted/70 px-2 text-[10px] font-medium text-muted-foreground">
                        {repo.hub === "huggingface"
                          ? t(cm.hubHuggingFaceShort)
                          : t(cm.hubModelScope)}
                      </span>
                      {repo.gated ? (
                        <span className="inline-flex h-5 items-center rounded-full bg-[var(--app-status-warning-surface)] px-2 text-[10px] font-medium text-app-warning">
                          {t(cm.gatedPill)}
                        </span>
                      ) : null}
                      {!repo.compatible ? (
                        <span className="inline-flex h-5 items-center rounded-full bg-[var(--app-status-danger-surface)] px-2 text-[10px] font-medium text-app-danger">
                          {t(cm.incompatiblePill)}
                        </span>
                      ) : null}
                    </div>
                    {repo.description ? (
                      <p className="mt-1 line-clamp-2 text-xs text-muted-foreground">
                        {repo.description}
                      </p>
                    ) : null}
                    <div className="mt-1.5 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-muted-foreground tabular-nums">
                      {repo.parameter_billions !== undefined ? (
                        <span>
                          {t(cm.paramsBillions, {
                            value: Number(repo.parameter_billions.toFixed(1)),
                          })}
                        </span>
                      ) : null}
                      {repo.quant_count !== undefined &&
                      repo.quant_count > 0 ? (
                        <span>
                          {t(cm.quantsCount, { count: repo.quant_count })}
                        </span>
                      ) : null}
                      {repo.default_quant ? (
                        <span>
                          {repo.default_quant.label} (
                          {formatGigabytes(repo.default_quant.size_bytes, t)})
                        </span>
                      ) : null}
                      <span>
                        {t(cm.pullsCount, {
                          count: formatCompactCount(repo.downloads),
                        })}
                      </span>
                    </div>
                  </div>
                </button>
              );
            })}
          </SettingsCard>
        </>
      )}
    </div>
  );
}
