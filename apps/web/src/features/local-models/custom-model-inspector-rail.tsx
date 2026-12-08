import { useEffect, useMemo, useRef } from "react";

import { Spinner } from "@/components/ui/spinner";
import {
  SettingsCard,
  settingsSurfaceClassName,
} from "@/features/settings/settings-ui";
import { RichMessage, useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import { GatedTokenCard, IncompatibleRepoCard } from "./custom-model-access";
import {
  ActiveDownloadCard,
  InstalledCustomModelCard,
} from "./custom-model-installed";
import { PreflightPanel } from "./custom-model-preflight";
import {
  type CustomHostHeadroom,
  customModelBadge,
  deriveCustomHostHeadroom,
} from "./custom-model-rules";
import { customModelsMessages as cm } from "./custom-models.messages";
import type { LocalModelsView, LocalModelView } from "./local-models-queries";
import { formatGigabytes } from "./local-models-rules";
import type { ModelSourceStatus } from "./model-source-queries";
import type { CustomModelDiscovery } from "./use-custom-model-discovery";
import type { CustomModelLifecycle } from "./use-custom-model-lifecycle";

interface CustomModelInspectorRailProps {
  actions: CustomModelLifecycle["actions"];
  baseHost: CustomHostHeadroom;
  canManage: boolean;
  downloadError: string | null;
  inspector: CustomModelDiscovery["inspector"];
  installed: LocalModelView[];
  status: ModelSourceStatus | undefined;
  view: LocalModelsView;
}

export function CustomModelInspectorRail({
  actions,
  baseHost,
  canManage,
  downloadError,
  inspector,
  installed,
  status,
  view,
}: CustomModelInspectorRailProps) {
  const t = useT();
  const { activeDownload, cancelDownload, pendingByModel, startingDownload } =
    actions;
  const {
    activeProbe,
    onSearchGguf,
    onSelectQuant,
    onStartDownload,
    onUnlockRepo,
    probing,
  } = inspector;
  const probeHost = useMemo(
    () => deriveCustomHostHeadroom(view, activeProbe?.response.host),
    [activeProbe?.response.host, view],
  );

  // The probe's already_installed is as old as the probe; the live snapshot
  // decides, so a download or delete after probing shows at once.
  const shownProbe = useMemo(() => {
    if (!activeProbe) return undefined;
    const installedIds = new Set(installed.map((entry) => entry.model.id));
    return {
      ...activeProbe.response,
      quant_variants: activeProbe.response.quant_variants?.map((variant) => ({
        ...variant,
        already_installed: installedIds.has(variant.custom_model_id),
      })),
    };
  }, [activeProbe, installed]);

  // In the one-column layout the inspector sits below every search result, so
  // a new probe would land out of sight; beside the list it is already visible
  // and "nearest" leaves the page where it is.
  const inspectorRef = useRef<HTMLElement>(null);
  const probedResponse = activeProbe?.response;
  useEffect(() => {
    if (probedResponse) {
      inspectorRef.current?.scrollIntoView?.({ block: "nearest" });
    }
  }, [probedResponse]);

  const latestAttentionModel = installed.find((entry) => {
    const badge = customModelBadge(entry.model);
    return (
      badge === "untested" ||
      badge === "failed" ||
      entry.model.verification?.status === "running"
    );
  });

  return (
    /* Capped to the viewport so the download button at its end stays reachable
       while the rail is sticky. */
    <aside
      aria-label={t(cm.inspectorRegion)}
      className={cn(
        settingsSurfaceClassName,
        "min-w-0 space-y-4 p-4 lg:sticky lg:top-3 lg:max-h-[calc(100dvh-1.5rem)] lg:overflow-y-auto",
      )}
      ref={inspectorRef}
    >
      <div className="flex items-center justify-between gap-2 border-b border-border/50 pb-3">
        <div className="min-w-0">
          <h2 className="text-sm font-medium text-foreground">
            {t(cm.inspectorTitle)}
          </h2>
          <p className="mt-0.5 truncate text-xs text-muted-foreground tabular-nums">
            {probeHost.maxUsableMemoryBytes > 0
              ? t(cm.inspectorHostCap, {
                  memory: formatGigabytes(probeHost.maxUsableMemoryBytes, t),
                  platform: probeHost.platformLabel,
                })
              : t(cm.inspectorHostOnly, {
                  platform: probeHost.platformLabel,
                })}
          </p>
        </div>
      </div>

      {activeDownload ? (
        <ActiveDownloadCard
          cancelling={pendingByModel[activeDownload.model.id] === "cancel"}
          disabled={!canManage}
          entry={activeDownload}
          onCancel={() => cancelDownload(activeDownload.model.id)}
        />
      ) : null}

      {probing ? (
        <div
          aria-busy="true"
          className="flex items-center justify-center gap-2 rounded-xl bg-muted/35 p-6 text-xs text-muted-foreground"
          role="status"
        >
          <Spinner size={15} />
          <span>{t(cm.loadingProbe)}</span>
        </div>
      ) : activeProbe?.response.outcome === "gated" &&
        activeProbe.response.repo ? (
        <GatedTokenCard
          accessReason={activeProbe.response.access_reason}
          disabled={!canManage}
          errorMessage={activeProbe.tokenError}
          httpStatus={activeProbe.response.hub_http_status ?? 401}
          key={activeProbe.response.repo.repo_id}
          loading={probing}
          onUnlock={(token) =>
            onUnlockRepo({
              fileName: activeProbe.matchedFileName,
              hub: activeProbe.response.repo!.hub,
              target: activeProbe.response.repo!.repo_id,
              token,
            })
          }
          repo={activeProbe.response.repo}
        />
      ) : activeProbe?.response.outcome === "incompatible" &&
        activeProbe.response.repo ? (
        <IncompatibleRepoCard
          host={probeHost}
          onSearchGguf={onSearchGguf}
          reason={activeProbe.response.reason ?? "raw_safetensors"}
          repo={activeProbe.response.repo}
          suggestedQuery={activeProbe.response.suggested_search_query}
        />
      ) : activeProbe?.response.outcome === "ready" ? (
        <PreflightPanel
          activeDownloadPresent={Boolean(activeDownload)}
          disabled={!canManage}
          downloadError={downloadError ?? undefined}
          host={probeHost}
          matchedFileName={activeProbe.matchedFileName}
          onSelectQuant={onSelectQuant}
          onStartDownload={onStartDownload}
          probe={shownProbe ?? activeProbe.response}
          selectedQuantId={activeProbe.selectedQuantId}
          startingDownload={startingDownload}
        />
      ) : activeProbe?.response.outcome === "not_found" ? (
        <div className="rounded-xl bg-muted/35 p-4 text-xs text-muted-foreground">
          <RichMessage
            message={cm.repoNotFound}
            tags={{
              repo: (text) => (
                <span className="font-medium text-foreground">{text}</span>
              ),
            }}
            values={{
              target: activeProbe.response.repo_id ?? activeProbe.target,
            }}
          />
        </div>
      ) : (
        <div className="rounded-xl bg-muted/35 p-5 text-center text-xs text-muted-foreground">
          {t(cm.emptyInspector)}
        </div>
      )}

      {latestAttentionModel ? (
        <div className="space-y-2 border-t border-border/50 pt-3">
          <p className="px-1 text-xs font-medium text-muted-foreground">
            {t(cm.smokeAttentionHeading)}
          </p>
          <SettingsCard className="overflow-hidden" divided={false}>
            <InstalledCustomModelCard
              actions={actions}
              canManage={canManage}
              entry={latestAttentionModel}
              host={baseHost}
              status={status}
            />
          </SettingsCard>
        </div>
      ) : null}
    </aside>
  );
}
