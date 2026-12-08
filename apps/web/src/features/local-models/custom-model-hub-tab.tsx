import { Alert02Icon, InformationCircleIcon } from "@hugeicons/core-free-icons";
import { useMemo } from "react";

import { Icon } from "@/components/ui/icon";
import { SettingsStatusBadge } from "@/features/settings/settings-ui";
import { useT } from "@/i18n/use-translation";

import { CustomModelCatalog } from "./custom-model-catalog";
import { CustomModelFailure, CustomModelDialog } from "./custom-model-feedback";
import { CustomModelInspectorRail } from "./custom-model-inspector-rail";
import { InstalledCustomModels } from "./custom-model-installed-section";
import {
  deriveCustomHostHeadroom,
  installedCustomModels,
  stoppedCustomDownloads,
} from "./custom-model-rules";
import { customModelsMessages as cm } from "./custom-models.messages";
import type { LocalModelsView } from "./local-models-queries";
import { formatGigabytes } from "./local-models-rules";
import type { ModelSourceStatus } from "./model-source-queries";
import { useCustomModelDiscovery } from "./use-custom-model-discovery";
import { useCustomModelLifecycle } from "./use-custom-model-lifecycle";

export interface CustomModelHubTabProps {
  offline: boolean;
  onUseForAgents: (modelId: string) => void;
  status: ModelSourceStatus | undefined;
  switching: boolean;
  switchingModelId: string | undefined;
  tenantId: string;
  view: LocalModelsView;
}

export function CustomModelHubTab({
  offline,
  onUseForAgents,
  status,
  switching,
  switchingModelId,
  tenantId,
  view,
}: CustomModelHubTabProps) {
  const t = useT();
  const readOnly = !view.viewer_is_owner;
  const canManage = !offline && !readOnly;
  const baseHost = useMemo(() => deriveCustomHostHeadroom(view), [view]);
  const installed = useMemo(() => installedCustomModels(view), [view]);
  const stopped = useMemo(() => stoppedCustomDownloads(view), [view]);
  const lifecycle = useCustomModelLifecycle(tenantId, view);
  const discovery = useCustomModelDiscovery({
    enabled: canManage && !lifecycle.customUnsupported,
    preflight: lifecycle.preflight,
    supportsMlx: baseHost.supportsMlx,
    tenantId,
    view,
  });

  if (lifecycle.customUnsupported || discovery.searchUnsupported) {
    return (
      <aside className="rounded-2xl bg-[var(--app-status-warning-surface)]/75 px-4 py-3.5">
        <div className="flex items-start gap-3">
          <span className="flex size-8 shrink-0 items-center justify-center text-app-warning">
            <Icon icon={Alert02Icon} size={20} />
          </span>
          <div className="min-w-0 flex-1">
            <h2 className="text-sm font-medium text-foreground">
              {t(cm.customUnsupportedTitle)}
            </h2>
            <p className="mt-1 text-sm text-muted-foreground">
              {t(cm.customUnsupportedBody, {
                computer: view.computer.display_name,
              })}
            </p>
          </div>
        </div>
      </aside>
    );
  }

  return (
    <div className="flex min-w-0 flex-col gap-6">
      <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
        <p className="min-w-0 flex-1">{t(cm.customTabDescription)}</p>
        <SettingsStatusBadge className="tabular-nums">
          {t(cm.hostHeadroomChip, {
            free: formatGigabytes(baseHost.diskFreeBytes, t),
            host: baseHost.shortLabel,
          })}
        </SettingsStatusBadge>
      </div>

      {readOnly && !offline ? (
        <div
          className="flex items-start gap-2.5 rounded-2xl bg-muted/45 px-4 py-3 text-sm text-muted-foreground"
          role="status"
        >
          <Icon
            className="mt-0.5 shrink-0 text-muted-foreground"
            icon={InformationCircleIcon}
            size={15}
          />
          <p className="min-w-0 flex-1">
            {t(cm.readOnlyCustomNotice, { name: view.computer.display_name })}
          </p>
        </div>
      ) : null}

      <CustomModelFailure
        canManage={canManage}
        failure={lifecycle.failure}
        installed={installed}
        stopped={stopped}
      />

      <div className="grid grid-cols-1 items-start gap-6 lg:grid-cols-[minmax(0,1fr)_380px]">
        <div className="flex min-w-0 flex-col gap-8">
          <CustomModelCatalog
            baseHost={baseHost}
            canManage={canManage}
            cancelNotice={lifecycle.cancelNotice}
            catalog={discovery.catalog}
            dismissCancelNotice={lifecycle.dismissCancelNotice}
          />
          <InstalledCustomModels
            actions={lifecycle.actions}
            baseHost={baseHost}
            canManage={canManage}
            installed={installed}
            onUseForAgents={onUseForAgents}
            status={status}
            stopped={stopped}
            switching={switching}
            switchingModelId={switchingModelId}
          />
        </div>
        <CustomModelInspectorRail
          actions={lifecycle.actions}
          baseHost={baseHost}
          canManage={canManage}
          downloadError={lifecycle.downloadError}
          inspector={discovery.inspector}
          installed={installed}
          status={status}
          view={view}
        />
      </div>
      <CustomModelDialog
        canManage={canManage}
        dialog={lifecycle.dialog}
        installed={installed}
        view={view}
      />
    </div>
  );
}
