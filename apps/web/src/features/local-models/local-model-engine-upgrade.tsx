import { Alert02Icon, AlertCircleIcon } from "@hugeicons/core-free-icons";

import { Button } from "@/components/ui/button";
import { FormFeedback } from "@/components/ui/form-feedback";
import { Icon } from "@/components/ui/icon";
import { ModalDialog } from "@/components/ui/modal-dialog";
import { commonMessages } from "@/i18n/common.messages";
import type { Translate } from "@/i18n/language";
import { useT } from "@/i18n/use-translation";
import { formatBytes } from "@/lib/format-bytes";

import {
  type AssignableLocalModelAgent,
  usedByAgentNames,
} from "./local-model-agents";
import { modelErrorCopy } from "./local-models-copy";
import { localModelsMessages as m } from "./local-models.messages";
import type {
  LocalModelEngineUpdate,
  LocalModelsView,
} from "./local-models-queries";
import { joinList, type ModelEntry } from "./local-models-rules";
import { useSteadyModelDownload } from "./steady-download";

/** Extracts busy Agent names from a 409 AGENT_HAS_ACTIVE_RUNS error detail list. */
export function parseBusyAgentNames(
  details: ReadonlyArray<{ field: string; reason: string }> | undefined,
): string[] {
  if (!details?.length) return [];
  const names: string[] = [];
  for (const item of details) {
    if (item.field !== "agent") continue;
    const trimmed = item.reason.trim();
    if (trimmed && !names.includes(trimmed)) {
      names.push(trimmed);
    }
  }
  return names;
}

function blockedReasonCopy(
  update: LocalModelEngineUpdate,
  t: Translate,
): string {
  switch (update.blocked_reason) {
    case "cuda_driver_update_required":
      return update.target_version
        ? t(m.engineUpgradeBlockedDriver, { version: update.target_version })
        : t(m.engineUpgradeBlockedDriverGeneric);
    case "unsupported_platform":
      return t(m.engineUpgradeBlockedPlatform);
    case "gpu_arch_unsupported":
      return update.target_version
        ? t(m.engineUpgradeBlockedGpuArch, { version: update.target_version })
        : t(m.engineUpgradeBlockedGpuArchGeneric);
    case "glibc_too_old":
      return t(m.engineUpgradeBlockedGlibc);
    case "missing_host_library":
      return t(m.engineUpgradeBlockedHostLibrary);
    case "insufficient_disk":
      return t(m.engineUpgradeBlockedDisk);
    case "model_retired":
      return t(m.engineUpgradeBlockedRetired);
    case "weights_changed":
      return t(m.engineUpgradeBlockedWeightsChanged);
    default:
      return t(m.engineUpgradeBlockedGeneric);
  }
}

function upgradeActionLabel(
  update: LocalModelEngineUpdate,
  t: Translate,
): string {
  if (update.download_bytes === 0) {
    return t(m.engineUpgradeActionRestart);
  }
  return update.target_version
    ? t(m.engineUpgradeActionTo, { version: update.target_version })
    : t(m.engineUpgradeActionGeneric);
}

function EngineUpgradeStagingView({
  modelId,
  modelName,
  update,
}: {
  modelId: string;
  modelName: string;
  update: LocalModelEngineUpdate;
}) {
  const t = useT();
  const { download: steadyProgress, steady } = useSteadyModelDownload(
    modelId,
    "downloading",
    update.progress,
  );
  const progress = steadyProgress ?? update.progress;
  const percent = steady?.percent ?? 0;
  const totalBytes = progress?.total_bytes ?? update.download_bytes ?? 0;
  const doneBytes = progress?.done_bytes ?? 0;
  const speedBps = progress?.bytes_per_second;
  const progressCopy =
    totalBytes > 0
      ? speedBps && speedBps > 0
        ? t(m.engineUpgradeStagingProgressSpeed, {
            downloaded: formatBytes(doneBytes),
            speed: formatBytes(speedBps),
            total: formatBytes(totalBytes),
          })
        : t(m.engineUpgradeStagingProgress, {
            downloaded: formatBytes(doneBytes),
            total: formatBytes(totalBytes),
          })
      : undefined;

  return (
    <div
      className="space-y-2 rounded-xl border border-[var(--app-card-info-border)] bg-[var(--app-mention-surface)]/55 px-3.5 py-2.5 text-xs"
      data-engine-upgrade-state="staging"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="font-medium text-foreground">
          {t(m.engineUpgradeStagingTitle)}
        </span>
        {progressCopy ? (
          <span className="tabular-nums text-muted-foreground">
            {progressCopy}
          </span>
        ) : null}
      </div>
      <span
        aria-label={t(m.engineUpgradeStagingTitle)}
        aria-valuemax={100}
        aria-valuemin={0}
        aria-valuenow={percent}
        className="block h-1.5 overflow-hidden rounded-full bg-muted"
        role="progressbar"
      >
        <span
          className="block h-full origin-left rounded-full bg-app-info transition-transform duration-200 motion-reduce:transition-none"
          style={{ transform: `scaleX(${percent / 100})` }}
        />
      </span>
      {update.reuses_weights !== false ? (
        <p className="text-muted-foreground" data-model-name={modelName}>
          {t(m.engineUpgradeWeightsPreserved)}
        </p>
      ) : null}
    </div>
  );
}

/**
 * Inline engine-upgrade strip shown inside expanded model details right under
 * the metadata grid when an installed model has engine drift or an active/recent
 * in-place engine upgrade.
 */
export function LocalModelEngineUpgradeSection({
  disabled = false,
  entry,
  onCancelEngineUpgrade,
  onUpdateDriver,
  onUpgradeEngine,
  view,
}: {
  disabled?: boolean;
  entry: ModelEntry;
  onCancelEngineUpgrade?: () => void;
  onUpdateDriver?: () => void;
  onUpgradeEngine?: () => void;
  view: LocalModelsView;
}) {
  const t = useT();
  const { model, status } = entry;
  const update = model.engine_update;
  if (!update) return null;
  if (status !== "loaded" && status !== "idle") return null;

  const state = update.upgrade_state;
  if (!update.available && !state) return null;

  const offline = view.computer.status === "offline";
  const canAct = view.viewer_is_owner && !offline && !disabled;

  if (state === "staging") {
    return (
      <EngineUpgradeStagingView
        modelId={model.id}
        modelName={model.name}
        update={update}
      />
    );
  }

  if (state === "waiting_for_idle") {
    return (
      <div
        className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-border/70 bg-muted/45 px-3.5 py-2.5 text-xs"
        data-engine-upgrade-state="waiting_for_idle"
      >
        <span className="flex items-center gap-2 font-medium text-foreground">
          <span
            aria-hidden
            className="size-1.5 shrink-0 rounded-full bg-app-info"
          />
          {t(m.engineUpgradeWaitingTitle)}
        </span>
        {canAct && onCancelEngineUpgrade ? (
          <Button onClick={onCancelEngineUpgrade} size="compact" tone="ghost">
            {t(commonMessages.cancel)}
          </Button>
        ) : null}
      </div>
    );
  }

  if (state === "restarting") {
    return (
      <div
        className="flex items-center gap-2 rounded-xl border border-[var(--app-card-info-border)] bg-[var(--app-mention-surface)]/55 px-3.5 py-2.5 text-xs"
        data-engine-upgrade-state="restarting"
      >
        <span
          aria-hidden
          className="size-1.5 shrink-0 rounded-full bg-app-info"
        />
        <span className="town-shimmer-text font-medium text-foreground">
          {t(m.engineUpgradeRestartingTitle)}
        </span>
      </div>
    );
  }

  if (state === "rolled_back") {
    const headline =
      update.target_version && update.installed_version
        ? t(m.engineUpgradeRolledBackTitle, {
            installed: update.installed_version,
            target: update.target_version,
          })
        : t(m.engineUpgradeRolledBackTitleGeneric);
    return (
      <div
        className="flex flex-wrap items-start justify-between gap-2.5 rounded-xl bg-[var(--app-status-warning-surface)]/75 px-3.5 py-2.5 text-xs leading-relaxed text-foreground"
        data-engine-upgrade-state="rolled_back"
        role="status"
      >
        <div className="flex min-w-0 flex-1 items-start gap-2">
          <Icon
            className="mt-0.5 shrink-0 text-app-warning"
            icon={Alert02Icon}
            size={14}
          />
          <div className="min-w-0 space-y-1">
            <p className="font-medium text-foreground">{headline}</p>
            {update.error ? (
              <p className="text-muted-foreground">
                {modelErrorCopy(update.error, t)}
              </p>
            ) : null}
          </div>
        </div>
        {canAct && update.upgradeable && onUpgradeEngine ? (
          <Button onClick={onUpgradeEngine} size="compact" tone="secondary">
            {t(commonMessages.retry)}
          </Button>
        ) : null}
      </div>
    );
  }

  if (state === "failed") {
    return (
      <div
        className="flex flex-wrap items-start justify-between gap-2.5 rounded-xl bg-[var(--app-status-danger-surface)]/70 px-3.5 py-2.5 text-xs leading-relaxed text-app-danger"
        data-engine-upgrade-state="failed"
        role="status"
      >
        <div className="flex min-w-0 flex-1 items-start gap-2">
          <Icon className="mt-0.5 shrink-0" icon={AlertCircleIcon} size={14} />
          <div className="min-w-0 space-y-1">
            <p className="font-medium">{t(m.engineUpgradeFailedTitle)}</p>
            {update.error ? <p>{modelErrorCopy(update.error, t)}</p> : null}
          </div>
        </div>
        {canAct && update.upgradeable && onUpgradeEngine ? (
          <Button onClick={onUpgradeEngine} size="compact" tone="secondary">
            {t(commonMessages.retry)}
          </Button>
        ) : null}
      </div>
    );
  }

  if (!update.upgradeable) {
    const isDriverBlocked =
      update.blocked_reason === "cuda_driver_update_required";
    return (
      <div
        className="flex flex-wrap items-start justify-between gap-2.5 rounded-xl bg-[var(--app-status-warning-surface)]/70 px-3.5 py-2.5 text-xs leading-relaxed text-foreground"
        data-engine-upgrade-blocked={update.blocked_reason ?? "blocked"}
      >
        <div className="flex min-w-0 flex-1 items-start gap-2">
          <Icon
            className="mt-0.5 shrink-0 text-app-warning"
            icon={Alert02Icon}
            size={14}
          />
          <p className="min-w-0 flex-1">{blockedReasonCopy(update, t)}</p>
        </div>
        {isDriverBlocked && view.viewer_is_owner && onUpdateDriver ? (
          <Button onClick={onUpdateDriver} size="compact" tone="primary">
            {t(m.updateDriverAction)}
          </Button>
        ) : null}
      </div>
    );
  }

  const transition =
    update.installed_version && update.target_version
      ? t(m.engineUpgradeVersionTransition, {
          installed: update.installed_version,
          target: update.target_version,
        })
      : (update.target_label ?? update.target_version);
  const downloadSize =
    update.download_bytes !== undefined && update.download_bytes > 0
      ? t(m.engineUpgradeDownloadSize, {
          size: formatBytes(update.download_bytes),
        })
      : undefined;

  return (
    <div
      className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-border/60 bg-background/60 px-3.5 py-2.5 text-xs"
      data-engine-upgrade-available="true"
    >
      <div className="min-w-0 space-y-0.5">
        <div className="flex flex-wrap items-center gap-2">
          <span className="font-medium text-foreground">
            {t(m.engineUpgradeHeading)}
          </span>
          {transition ? (
            <span className="tabular-nums text-muted-foreground">
              {transition}
            </span>
          ) : null}
          {downloadSize ? (
            <span className="tabular-nums text-muted-foreground">
              · {downloadSize}
            </span>
          ) : null}
        </div>
        {update.reuses_weights !== false ? (
          <p className="text-muted-foreground">
            {t(m.engineUpgradeWeightsPreserved)}
          </p>
        ) : null}
      </div>
      {view.viewer_is_owner && onUpgradeEngine ? (
        <Button
          disabled={!canAct}
          onClick={onUpgradeEngine}
          size="compact"
          tone="secondary"
        >
          {upgradeActionLabel(update, t)}
        </Button>
      ) : null}
    </div>
  );
}

/**
 * Confirmation and busy-deferral dialog for upgrading a loaded model's
 * inference engine in place. Idle (unloaded) models bypass this dialog.
 */
export function UpgradeEngineDialog({
  assignableAgents = [],
  busyAgents = [],
  busyCode,
  disabled = false,
  entry,
  onClose,
  onConfirm,
  onDeferUntilIdle,
  onForceTerminate,
  view,
}: {
  assignableAgents?: readonly AssignableLocalModelAgent[];
  busyAgents?: readonly string[];
  busyCode?: "AGENT_HAS_ACTIVE_RUNS" | "MODEL_BUSY";
  disabled?: boolean;
  entry: ModelEntry;
  onClose: () => void;
  onConfirm: () => void;
  onDeferUntilIdle: () => void;
  onForceTerminate: () => void;
  view: LocalModelsView;
}) {
  const t = useT();
  const { model } = entry;
  const update = model.engine_update;
  const isBusy = busyCode !== undefined;
  const affectedNames = usedByAgentNames(
    entry,
    assignableAgents,
    view.computer.computer_id,
  );
  const shownBusyNames = busyAgents.length > 0 ? busyAgents : affectedNames;

  const transition =
    update?.installed_version && update?.target_version
      ? t(m.engineUpgradeVersionTransition, {
          installed: update.installed_version,
          target: update.target_version,
        })
      : (update?.target_label ?? update?.target_version);

  const downloadSummary =
    update?.download_bytes === 0
      ? t(m.upgradeEngineDialogNoDownload)
      : update?.download_bytes !== undefined && update.download_bytes > 0
        ? t(m.engineUpgradeDownloadSize, {
            size: formatBytes(update.download_bytes),
          })
        : undefined;

  return (
    <ModalDialog
      description={
        isBusy
          ? shownBusyNames.length > 0
            ? t(m.upgradeEngineDialogBusyAgents, {
                count: shownBusyNames.length,
                names: joinList(shownBusyNames, t),
              })
            : t(m.upgradeEngineDialogBusyGeneric)
          : t(m.upgradeEngineDialogRestartNote)
      }
      footer={
        isBusy ? (
          <>
            <Button onClick={onClose} size="compact" tone="ghost">
              {t(commonMessages.cancel)}
            </Button>
            <Button
              disabled={disabled}
              onClick={onForceTerminate}
              size="compact"
              tone="danger"
            >
              {t(m.upgradeEngineConfirmForceNow)}
            </Button>
            <Button
              disabled={disabled}
              onClick={onDeferUntilIdle}
              size="compact"
              tone="primary"
            >
              {t(m.upgradeEngineConfirmAfterReply)}
            </Button>
          </>
        ) : (
          <>
            <Button onClick={onClose} size="compact" tone="ghost">
              {t(commonMessages.cancel)}
            </Button>
            <Button
              disabled={disabled}
              onClick={onConfirm}
              size="compact"
              tone="primary"
            >
              {update
                ? upgradeActionLabel(update, t)
                : t(m.engineUpgradeActionGeneric)}
            </Button>
          </>
        )
      }
      onClose={onClose}
      size="md"
      title={t(
        isBusy ? m.upgradeEngineDialogBusyTitle : m.upgradeEngineDialogTitle,
        { name: model.name },
      )}
    >
      <div className="space-y-3 px-5 py-4 text-sm">
        {transition || downloadSummary ? (
          <div className="rounded-xl bg-muted/50 px-3.5 py-2.5 text-xs text-muted-foreground">
            {transition ? (
              <p className="font-medium tabular-nums text-foreground">
                {transition}
              </p>
            ) : null}
            {downloadSummary ? (
              <p
                className={transition ? "mt-0.5 tabular-nums" : "tabular-nums"}
              >
                {downloadSummary}
              </p>
            ) : null}
          </div>
        ) : null}
        {!isBusy && affectedNames.length > 0 ? (
          <FormFeedback tone="info">
            {t(m.upgradeEngineDialogAffected, {
              count: affectedNames.length,
              names: joinList(affectedNames, t),
            })}
          </FormFeedback>
        ) : null}
      </div>
    </ModalDialog>
  );
}
