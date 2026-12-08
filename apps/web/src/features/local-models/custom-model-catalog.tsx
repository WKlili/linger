import {
  InformationCircleIcon,
  Layers01Icon,
} from "@hugeicons/core-free-icons";

import { Button } from "@/components/ui/button";
import { FormFeedback } from "@/components/ui/form-feedback";
import { Icon } from "@/components/ui/icon";
import {
  segmentedItemClassName,
  segmentedTrackClassName,
} from "@/components/ui/segmented-tabs";
import { SettingsCard, SettingsSection } from "@/features/settings/settings-ui";
import { TeamHubError } from "@/features/teamhub/teamhub-error";
import { useT } from "@/i18n/use-translation";

import {
  type CustomHostHeadroom,
  parseOmniboxInput,
} from "./custom-model-rules";
import {
  OmniboxInput,
  SearchResultsList,
  shorthandProbeHub,
} from "./custom-model-search";
import { customModelsMessages as cm } from "./custom-models.messages";
import type { CustomModelSearchResultItem } from "./custom-models-queries";
import { actionErrorCopy } from "./local-models-copy";
import { formatGigabytes } from "./local-models-rules";
import type { CustomModelDiscovery } from "./use-custom-model-discovery";
import type { CustomModelLifecycle } from "./use-custom-model-lifecycle";

interface CustomModelCatalogProps {
  baseHost: CustomHostHeadroom;
  canManage: boolean;
  cancelNotice: CustomModelLifecycle["cancelNotice"];
  catalog: CustomModelDiscovery["catalog"];
  dismissCancelNotice: () => void;
}

export function CustomModelCatalog({
  baseHost,
  canManage,
  cancelNotice,
  catalog,
  dismissCancelNotice,
}: CustomModelCatalogProps) {
  const t = useT();
  const {
    effectiveFormatFilter,
    hub,
    omniboxInput,
    probing,
    runProbe,
    search,
    searchQuery,
    selectedRepo,
    setFormatFilter,
    setHub,
    setOmniboxInput,
    setSearchQuery,
  } = catalog;
  const selectedRepoKey = selectedRepo
    ? `${selectedRepo.hub}:${selectedRepo.repo_id}`
    : undefined;
  const formatSummary = baseHost.supportsMlx
    ? t(cm.formatGgufAndMlx)
    : t(cm.formatGgufOnly);

  const searchErrorCopy = search.isError
    ? actionErrorCopy(
        search.error instanceof TeamHubError ? search.error.code : undefined,
        t,
      )
    : null;

  function handleOmniboxSubmit() {
    const parsed = parseOmniboxInput(omniboxInput, shorthandProbeHub(hub));
    dismissCancelNotice();
    if (parsed.mode === "empty") {
      setSearchQuery("");
      return;
    }
    if (parsed.mode === "repo" && parsed.repoId) {
      runProbe({
        fileName: parsed.fileName,
        hub: parsed.hub ?? shorthandProbeHub(hub),
        revision: parsed.revision,
        target: parsed.repoId,
      });
      return;
    }
    setSearchQuery(parsed.query);
  }

  function handleSelectRepo(item: CustomModelSearchResultItem) {
    setOmniboxInput(item.url || item.repo_id);
    dismissCancelNotice();
    runProbe({
      hub: item.hub,
      target: item.repo_id,
    });
  }

  return (
    <>
      <SettingsCard className="p-4 lg:sticky lg:top-3 lg:z-10" divided={false}>
        <OmniboxInput
          disabled={!canManage}
          host={baseHost}
          hub={hub}
          inputValue={omniboxInput}
          loading={probing}
          onChangeHub={setHub}
          onChangeInput={setOmniboxInput}
          onSubmit={handleOmniboxSubmit}
        />

        <div className="mt-3 flex flex-wrap items-center justify-end gap-2 border-t border-border/50 pt-3">
          <Icon
            className="text-muted-foreground"
            icon={Layers01Icon}
            size={13}
          />
          <div className={segmentedTrackClassName}>
            {(
              [
                {
                  id: "compatible",
                  label: t(cm.formatAuto, { formats: formatSummary }),
                },
                { id: "gguf", label: t(cm.formatGguf) },
                ...(baseHost.supportsMlx
                  ? ([{ id: "mlx", label: t(cm.formatMlx) }] as const)
                  : []),
              ] as const
            ).map((fmt) => (
              <button
                aria-pressed={effectiveFormatFilter === fmt.id}
                className={segmentedItemClassName(
                  effectiveFormatFilter === fmt.id,
                )}
                disabled={!canManage}
                key={fmt.id}
                onClick={() => setFormatFilter(fmt.id)}
                type="button"
              >
                {fmt.label}
              </button>
            ))}
          </div>
        </div>
      </SettingsCard>

      {cancelNotice ? (
        <div
          className="flex items-center justify-between gap-2 rounded-2xl bg-muted/45 px-4 py-3 text-xs text-muted-foreground"
          role="status"
        >
          <span className="flex items-center gap-2 text-foreground">
            <Icon
              className="shrink-0 text-muted-foreground"
              icon={InformationCircleIcon}
              size={15}
            />
            {cancelNotice.cleanedBytes
              ? t(cm.cancelCleanedNoticeWithSize, {
                  size: formatGigabytes(cancelNotice.cleanedBytes, t),
                })
              : t(cm.cancelCleanedNotice)}
          </span>
          <Button
            data-voice-close
            onClick={dismissCancelNotice}
            size="compact"
            tone="ghost"
          >
            {t(cm.dismissNotice)}
          </Button>
        </div>
      ) : null}

      {canManage ? (
        <SettingsSection
          actions={
            search.data ? (
              <span className="text-xs text-muted-foreground tabular-nums">
                {t(cm.catalogCount, { count: search.data.results.length })}
              </span>
            ) : undefined
          }
          title={t(cm.catalogHeading)}
        >
          {searchErrorCopy ? (
            <FormFeedback tone="danger">{searchErrorCopy}</FormFeedback>
          ) : (
            <SearchResultsList
              disabled={probing}
              loading={search.isPending}
              onSelectRepo={handleSelectRepo}
              query={searchQuery}
              results={search.data?.results ?? []}
              searchedHub={search.data?.hub}
              selectedRepoKey={selectedRepoKey}
              warnings={search.data?.warnings}
            />
          )}
        </SettingsSection>
      ) : null}
    </>
  );
}
