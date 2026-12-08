import { SettingsCard, SettingsSection } from "@/features/settings/settings-ui";
import { useT } from "@/i18n/use-translation";

import {
  InstalledCustomModelCard,
  StoppedDownloadCard,
} from "./custom-model-installed";
import type { CustomHostHeadroom } from "./custom-model-rules";
import { customModelsMessages as cm } from "./custom-models.messages";
import type { LocalModelView } from "./local-models-queries";
import type { ModelSourceStatus } from "./model-source-queries";
import type { CustomModelLifecycle } from "./use-custom-model-lifecycle";

interface InstalledCustomModelsProps {
  actions: CustomModelLifecycle["actions"];
  baseHost: CustomHostHeadroom;
  canManage: boolean;
  installed: LocalModelView[];
  onUseForAgents: (modelId: string) => void;
  status: ModelSourceStatus | undefined;
  stopped: LocalModelView[];
  switching: boolean;
  switchingModelId: string | undefined;
}

export function InstalledCustomModels({
  actions,
  baseHost,
  canManage,
  installed,
  onUseForAgents,
  status,
  stopped,
  switching,
  switchingModelId,
}: InstalledCustomModelsProps) {
  const t = useT();

  return (
    <SettingsSection
      actions={
        <span className="text-xs text-muted-foreground">
          {baseHost.activeCuratedModel
            ? t(cm.activeCuratedProtected, {
                name: baseHost.activeCuratedModel.name,
              })
            : t(cm.standbyProtectedGeneric)}
        </span>
      }
      title={t(cm.installedHeading, { count: installed.length })}
    >
      {installed.length === 0 && stopped.length === 0 ? (
        <SettingsCard
          className="px-4 py-4 text-xs text-muted-foreground"
          divided={false}
        >
          {t(cm.noInstalledCustom)}
        </SettingsCard>
      ) : (
        <SettingsCard className="overflow-hidden">
          {stopped.map((entry) => (
            <StoppedDownloadCard
              disabled={!canManage || Boolean(actions.activeDownload)}
              entry={entry}
              key={entry.model.id}
              onDiscard={() => actions.cancelDownload(entry.model.id)}
              onResume={() => actions.resumeDownload(entry)}
              pendingAction={actions.pendingByModel[entry.model.id]}
              resuming={actions.startingDownload}
            />
          ))}
          {installed.map((entry) => (
            <InstalledCustomModelCard
              actions={actions}
              canManage={canManage}
              entry={entry}
              host={baseHost}
              key={entry.model.id}
              onUseForAgents={onUseForAgents}
              status={status}
              switching={switching}
              switchingForAgents={switchingModelId === entry.model.id}
            />
          ))}
        </SettingsCard>
      )}
    </SettingsSection>
  );
}
