import { Button } from "@/components/ui/button";
import { FormFeedback } from "@/components/ui/form-feedback";
import { commonMessages } from "@/i18n/common.messages";
import { useT } from "@/i18n/use-translation";

import {
  MakeRoomDialog,
  RemoveModelDialog,
  UnloadModelDialog,
} from "./local-model-dialogs";
import { localModelsMessages as m } from "./local-models.messages";
import type { LocalModelsView, LocalModelView } from "./local-models-queries";
import {
  loadCheck,
  modelStatus,
  poolFreeBytes,
  poolOf,
  requiredLoadBytes,
} from "./local-models-rules";
import type { CustomModelLifecycle } from "./use-custom-model-lifecycle";

interface CustomModelFailureProps {
  canManage: boolean;
  failure: CustomModelLifecycle["failure"];
  installed: LocalModelView[];
  stopped: LocalModelView[];
}

export function CustomModelFailure({
  canManage,
  failure,
  installed,
  stopped,
}: CustomModelFailureProps) {
  const t = useT();
  const { actionFailure, forceLoad, pendingByModel, retryLoad } = failure;
  if (!actionFailure) return null;
  const failedEntry = actionFailure.modelId
    ? (installed.find((entry) => entry.model.id === actionFailure.modelId) ??
      stopped.find((entry) => entry.model.id === actionFailure.modelId))
    : undefined;

  return (
    <FormFeedback tone="danger">
      <span className="flex flex-wrap items-center justify-between gap-2">
        <span>
          {failedEntry
            ? t(m.modelFailure, {
                name: failedEntry.model.name,
                reason: actionFailure.message,
              })
            : actionFailure.message}
        </span>
        {(actionFailure.code === "LOCAL_MODEL_NO_ROOM" ||
          (actionFailure.code === "LOCAL_MODEL_MEMORY_INSUFFICIENT" &&
            (failedEntry?.model.state === "idle" ||
              failedEntry?.model.state === "failed"))) &&
        failedEntry &&
        canManage ? (
          <span className="flex flex-wrap items-center gap-1.5">
            <Button
              disabled={Boolean(pendingByModel[failedEntry.model.id])}
              onClick={() => retryLoad(failedEntry)}
              size="compact"
              tone="subtle"
            >
              {t(commonMessages.retry)}
            </Button>
            {actionFailure.refusal?.canForce === true ? (
              <Button
                disabled={Boolean(pendingByModel[failedEntry.model.id])}
                onClick={() => forceLoad(failedEntry.model.id)}
                size="compact"
                title={t(m.loadAnywayWarning)}
                tone="ghost"
              >
                {t(m.actionLoadAnyway)}
              </Button>
            ) : null}
          </span>
        ) : null}
      </span>
    </FormFeedback>
  );
}

interface CustomModelDialogProps {
  canManage: boolean;
  dialog: CustomModelLifecycle["dialog"];
  installed: LocalModelView[];
  view: LocalModelsView;
}

export function CustomModelDialog({
  canManage,
  dialog,
  installed,
  view,
}: CustomModelDialogProps) {
  if (!dialog.target) return null;
  const { kind, modelId } = dialog.target;
  const target = installed.find((entry) => entry.model.id === modelId);
  if (!target) return null;
  const entry = { ...target, status: modelStatus(target.model) };

  if (kind === "makeRoom") {
    const pool = poolOf(view, entry.model.pool);
    const check =
      loadCheck(view, entry.model) ??
      (pool
        ? {
            freeBytes: poolFreeBytes(pool),
            kept: [],
            loaded: [],
            needBytes: requiredLoadBytes(entry.model),
            pool,
          }
        : null);
    if (!check) return null;
    return (
      <MakeRoomDialog
        check={check}
        disabled={!canManage}
        entry={entry}
        onClose={dialog.close}
        onConfirm={(unloadFirst) =>
          dialog.confirm({
            action: "load",
            force: Boolean(entry.model.custom?.accepted_risk),
            modelId,
            unloadFirst,
          })
        }
        onForceLoad={(unloadFirst) =>
          dialog.confirm({
            action: "load",
            force: true,
            modelId,
            unloadFirst,
          })
        }
        view={view}
      />
    );
  }

  const Dialog = kind === "unload" ? UnloadModelDialog : RemoveModelDialog;
  return (
    <Dialog
      disabled={!canManage}
      entry={entry}
      onClose={dialog.close}
      onConfirm={() => dialog.confirm({ action: kind, modelId })}
      view={view}
    />
  );
}
