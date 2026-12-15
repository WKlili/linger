import { Alert02Icon } from "@hugeicons/core-free-icons";
import type { ReactNode } from "react";

import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { ModalDialog } from "@/components/ui/modal-dialog";
import { commonMessages } from "@/i18n/common.messages";
import type { Translate } from "@/i18n/language";
import { useT } from "@/i18n/use-translation";

import {
  type AssignableLocalModelAgent,
  isAgentUsingModel,
  usedByAgentNames,
} from "./local-model-agents";
import { localModelsMessages as m } from "./local-models.messages";
import type { LocalModelsView } from "./local-models-queries";
import {
  formatGigabytes,
  freedBytes,
  joinList,
  makeRoomSelection,
  makesRoom,
  modelBaseName,
  type LoadCheck,
  type ModelEntry,
} from "./local-models-rules";

// Dialogs follow the app's plain style: a title and one short description.
// Who uses the model is the description's last sentence, and the title then
// carries a warning icon, since the action reaches those Agents.
function agentsTitle(title: string, names: readonly string[]): ReactNode {
  if (!names.length) return title;
  return (
    <span className="flex items-center gap-2">
      <Icon
        className="shrink-0 text-app-warning"
        icon={Alert02Icon}
        size={18}
      />
      {title}
    </span>
  );
}

function withAgents(text: string, names: readonly string[], t: Translate) {
  return names.length ? `${text} ${t(m.usedByAgents)}` : text;
}

/**
 * Loading would overfill the pool. When unloading some loaded models makes
 * room, the dialog names the ones it picks (fewest, unused first) and loads
 * after unloading them; otherwise it says how short memory is.
 */
export function MakeRoomDialog({
  assignableAgents = [],
  check,
  disabled,
  entry,
  onClose,
  onConfirm,
  onForceLoad,
  onFreeMemory,
  switchSource = false,
  view,
}: {
  assignableAgents?: readonly AssignableLocalModelAgent[];
  check: LoadCheck;
  /** The model can no longer be loaded, or its Computer took no actions. */
  disabled: boolean;
  entry: ModelEntry;
  onClose: () => void;
  onConfirm: (unloadIds: string[], switchAgentIds: string[]) => void;
  onFreeMemory?: () => void;
  onForceLoad?: (unloadIds: string[], switchAgentIds: string[]) => void;
  /** Opened from Use on an idle model: confirming switches the model source once loaded. */
  switchSource?: boolean;
  view: LocalModelsView;
}) {
  const t = useT();
  const name = modelBaseName(entry.model);
  const roomFreeNow = check.freeBytes >= check.needBytes;
  const unloadIds = roomFreeNow ? [] : makeRoomSelection(check);
  const enough = roomFreeNow || makesRoom(check, new Set(unloadIds));
  const unloading = check.loaded.filter((item) =>
    unloadIds.includes(item.model.id),
  );
  const computerId = view.computer.computer_id;
  // Agents on an unloaded model move to the new one once it loads.
  const switchAgents = assignableAgents.filter(
    (agent) =>
      !agent.busy &&
      unloading.some((item) => isAgentUsingModel(item, agent, computerId)),
  );
  const switchAgentIds = entry.model.pi_model
    ? switchAgents.map((agent) => agent.actorId)
    : [];
  // Older Computers (< 0.66.0) reject `force` and never report
  // `minimum_memory_bytes` or `can_force`, so pre-load unified fallback
  // applies only when the snapshot carries admission-v2 metadata.
  const unifiedFitsHardware =
    check.pool.kind === "unified" &&
    (view.computer.host?.ram_total_bytes ?? 0) >= check.needBytes;
  const allowForceLoad =
    !enough &&
    Boolean(onForceLoad) &&
    (check.canForce === true ||
      entry.model.error?.can_force === true ||
      (check.canForce !== false &&
        entry.model.error?.can_force !== false &&
        entry.model.minimum_memory_bytes !== undefined &&
        unifiedFitsHardware));

  const description = roomFreeNow
    ? t(m.roomFreeNow, { free: formatGigabytes(check.freeBytes, t) })
    : enough
      ? [
          t(m.makeRoomUnloads, {
            names: joinList(
              unloading.map((item) => modelBaseName(item.model)),
              t,
            ),
            size: formatGigabytes(freedBytes(unloading), t),
          }),
          switchAgentIds.length || switchSource
            ? t(m.makeRoomSwitchAgents, { model: name })
            : undefined,
        ]
          .filter(Boolean)
          .join(" ")
      : [
          t(m.notEnoughMemoryBody, {
            free: formatGigabytes(check.freeBytes, t),
            name,
            need: formatGigabytes(check.needBytes, t),
          }),
          allowForceLoad ? t(m.loadAnywayWarning) : undefined,
        ]
          .filter(Boolean)
          .join(" ");

  return (
    <ModalDialog
      description={description}
      footer={
        <>
          <Button onClick={onClose} size="compact">
            {t(commonMessages.cancel)}
          </Button>
          {enough ? (
            <Button
              disabled={disabled}
              onClick={() => onConfirm(unloadIds, switchAgentIds)}
              size="compact"
              tone="primary"
            >
              {t(unloadIds.length ? m.unloadAndLoad : m.actionLoad)}
            </Button>
          ) : allowForceLoad && onForceLoad ? (
            <Button
              disabled={disabled}
              onClick={() => onForceLoad([], switchAgentIds)}
              size="compact"
              // A risky way out, so it is not the dialog's main action.
              tone="secondary"
            >
              {t(m.actionLoadAnyway)}
            </Button>
          ) : null}
          {!enough && onFreeMemory ? (
            <Button
              disabled={disabled}
              onClick={onFreeMemory}
              size="compact"
              tone="primary"
            >
              {t(m.freeUpMemoryEllipsis)}
            </Button>
          ) : null}
        </>
      }
      onClose={onClose}
      size="sm"
      title={
        enough ? t(m.makeRoomTitleNamed, { name }) : t(m.notEnoughMemoryTitle)
      }
    >
      {null}
    </ModalDialog>
  );
}

/** Unloading frees memory immediately and puts the model on standby. */
export function UnloadModelDialog({
  assignableAgents = [],
  disabled,
  entry,
  onClose,
  onConfirm,
  view,
}: {
  assignableAgents?: readonly AssignableLocalModelAgent[];
  /** The action no longer applies, or its Computer takes no actions. */
  disabled: boolean;
  entry: ModelEntry;
  onClose: () => void;
  onConfirm: () => void;
  view: LocalModelsView;
}) {
  const t = useT();
  const names = usedByAgentNames(
    entry,
    assignableAgents,
    view.computer.computer_id,
  );
  return (
    <ModalDialog
      // The dialog opens only when Agents use the model: stopping frees
      // memory, and they start it again when they next need it.
      description={
        names.length
          ? `${t(m.unloadDescription, {
              size: formatGigabytes(entry.model.memory_bytes, t),
            })} ${t(m.unloadRestartsFor)}`
          : t(m.unloadDescription, {
              size: formatGigabytes(entry.model.memory_bytes, t),
            })
      }
      footer={
        <>
          <Button onClick={onClose} size="compact">
            {t(commonMessages.cancel)}
          </Button>
          <Button
            disabled={disabled}
            onClick={onConfirm}
            size="compact"
            tone="primary"
          >
            {t(m.actionUnload)}
          </Button>
        </>
      }
      onClose={onClose}
      size="sm"
      title={agentsTitle(
        t(m.unloadTitle, { name: modelBaseName(entry.model) }),
        names,
      )}
    >
      {null}
    </ModalDialog>
  );
}

export function RemoveModelDialog({
  assignableAgents = [],
  disabled,
  entry,
  onClose,
  onConfirm,
  view,
}: {
  assignableAgents?: readonly AssignableLocalModelAgent[];
  /** The action no longer applies, or its Computer takes no actions. */
  disabled: boolean;
  entry: ModelEntry;
  onClose: () => void;
  onConfirm: () => void;
  view: LocalModelsView;
}) {
  const t = useT();
  const names = usedByAgentNames(
    entry,
    assignableAgents,
    view.computer.computer_id,
  );
  return (
    <ModalDialog
      description={withAgents(
        t(m.removeDescription, {
          size: formatGigabytes(entry.model.download_bytes, t),
        }),
        names,
        t,
      )}
      footer={
        <>
          <Button onClick={onClose} size="compact">
            {t(commonMessages.cancel)}
          </Button>
          <Button
            data-voice-risk="never"
            disabled={disabled}
            onClick={onConfirm}
            size="compact"
            tone="danger"
          >
            {t(commonMessages.remove)}
          </Button>
        </>
      }
      onClose={onClose}
      size="sm"
      title={agentsTitle(
        t(m.removeTitle, { name: modelBaseName(entry.model) }),
        names,
      )}
    >
      {null}
    </ModalDialog>
  );
}
