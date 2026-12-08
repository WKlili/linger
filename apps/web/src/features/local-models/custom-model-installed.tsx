import {
  AlertCircleIcon,
  Delete02Icon,
  Download01Icon,
  PlayIcon,
  RefreshIcon,
} from "@hugeicons/core-free-icons";
import { normalizeLocalPiModel } from "@linger/service-kit/local-pi-model";
import { type ReactNode, useState } from "react";

import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { Spinner } from "@/components/ui/spinner";
import { SettingsStatusBadge } from "@/features/settings/settings-ui";
import { commonMessages } from "@/i18n/common.messages";
import { RichMessage, useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";
import { formatBytes } from "@/lib/format-bytes";

import {
  type CustomHostHeadroom,
  type CustomModelBadge,
  customModelBadge,
  downloadEngineBytes,
} from "./custom-model-rules";
import { customModelsMessages as cm } from "./custom-models.messages";
import { ModelBrandIcon } from "./local-model-brand-icon";
import { modelErrorCopy } from "./local-models-copy";
import { localModelsMessages as m } from "./local-models.messages";
import type {
  LocalModel,
  LocalModelAction,
  LocalModelView,
} from "./local-models-queries";
import { downloadPercent, formatGigabytes } from "./local-models-rules";
import type { ModelSourceStatus } from "./model-source-queries";
import type { CustomModelLifecycle } from "./use-custom-model-lifecycle";

/** A size such as "1 GB" never breaks between the number and the unit. */
function keepTogether(text: ReactNode) {
  return <span className="whitespace-nowrap">{text}</span>;
}

interface StoppedDownloadCardProps {
  disabled?: boolean;
  entry: LocalModelView;
  onDiscard: () => void;
  onResume: () => void;
  pendingAction?: LocalModelAction;
  resuming?: boolean;
}

/**
 * A custom download that stopped and kept its partial: resume it with the
 * same repository and quant, or discard the partial.
 */
export function StoppedDownloadCard({
  disabled = false,
  entry,
  onDiscard,
  onResume,
  pendingAction,
  resuming = false,
}: StoppedDownloadCardProps) {
  const t = useT();
  const { model } = entry;
  const doneBytes = model.download?.done_bytes;
  const totalBytes = model.download?.total_bytes ?? model.download_bytes;
  return (
    <div className="bg-[var(--app-status-danger-surface)]/30 px-4 py-3">
      <div className="flex min-h-8 flex-wrap items-center justify-between gap-3">
        <div className="flex min-w-0 flex-[1_1_15rem] items-start gap-3">
          <ModelBrandIcon className="mt-0.5" model={model} />
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="truncate text-sm font-medium text-foreground">
                {model.custom?.repo_id ?? model.name}
              </span>
              <span className="inline-flex h-5 items-center rounded-full bg-muted px-2 text-[11px] font-medium text-muted-foreground">
                {model.quant}
              </span>
              <SettingsStatusBadge
                className="h-5 px-2 text-[11px]"
                tone="danger"
              >
                {t(m.statusDownloadFailed)}
              </SettingsStatusBadge>
            </div>
            <p className="mt-0.5 text-xs text-muted-foreground tabular-nums">
              {model.error ? modelErrorCopy(model.error, t) : null}
              {doneBytes !== undefined && totalBytes ? (
                <>
                  {" "}
                  {formatGigabytes(doneBytes, t)} /{" "}
                  {formatGigabytes(totalBytes, t)}
                </>
              ) : null}
            </p>
          </div>
        </div>
        <div className="flex shrink-0 flex-wrap items-center gap-1.5">
          <Button
            aria-label={t(m.resumeDownloadModel, {
              name: model.custom?.repo_id ?? model.name,
            })}
            disabled={disabled || Boolean(pendingAction)}
            loading={resuming}
            onClick={onResume}
            size="compact"
            tone="primary"
          >
            {t(commonMessages.retry)}
          </Button>
          <Button
            className="text-app-danger! hover:bg-[var(--app-status-danger-surface)]!"
            data-voice-risk="never"
            disabled={disabled || resuming}
            loading={pendingAction === "cancel"}
            onClick={onDiscard}
            size="compact"
            tone="ghost"
          >
            {t(m.discardDownload)}
          </Button>
        </div>
      </div>
    </div>
  );
}

interface ActiveDownloadCardProps {
  cancelling?: boolean;
  disabled?: boolean;
  entry: LocalModelView;
  onCancel: () => void;
}

export function ActiveDownloadCard({
  cancelling = false,
  disabled = false,
  entry,
  onCancel,
}: ActiveDownloadCardProps) {
  const t = useT();
  const { model } = entry;
  const progress = model.download;
  const percent = downloadPercent(model);
  const doneBytes = progress?.done_bytes ?? 0;
  const totalBytes = progress?.total_bytes ?? model.download_bytes;
  const shardCount = progress?.shard_count ?? model.custom?.shard_count ?? 1;
  const shardIndex = progress?.shard_index ?? 1;
  const engineBytes = downloadEngineBytes(model);
  // Older tools send no engine_done_bytes; the plain note covers them. In
  // the verify step done counts checked bytes, so it is not engine progress.
  const engineDone = progress?.engine_done_bytes;
  const engineDownloading =
    progress?.step === "download" &&
    engineBytes !== undefined &&
    engineDone !== undefined &&
    engineDone < engineBytes;
  const speed =
    progress?.bytes_per_second && progress.bytes_per_second > 0
      ? `${formatBytes(progress.bytes_per_second)}/s`
      : undefined;

  return (
    <div className="rounded-xl bg-muted/40 p-3.5">
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-1.5">
            <Spinner size={14} />
            <span className="truncate text-sm font-medium text-foreground">
              {progress?.step === "verify"
                ? t(cm.verifyingTitle)
                : t(cm.downloadingTitle, {
                    name: model.custom?.repo_id ?? model.name,
                  })}
            </span>
          </div>
          <p className="mt-0.5 text-xs tabular-nums text-muted-foreground">
            {model.quant}
            {shardCount > 1
              ? ` · ${t(cm.shardProgress, { current: shardIndex, total: shardCount })}`
              : ""}{" "}
            · {formatGigabytes(doneBytes, t)} / {formatGigabytes(totalBytes, t)}
            {speed ? ` · ${speed}` : ""}
          </p>
        </div>
        <Button
          data-voice-close
          disabled={disabled}
          loading={cancelling}
          onClick={onCancel}
          size="compact"
          tone="ghost"
        >
          {t(cancelling ? cm.cancellingDownload : cm.cancelDownload)}
        </Button>
      </div>

      <div className="mt-2.5 h-1.5 w-full overflow-hidden rounded-full bg-muted">
        <div
          className="h-full rounded-full bg-app-info transition-[width] duration-200"
          style={{ width: `${percent}%` }}
        />
      </div>
      {engineBytes ? (
        <p className="mt-1.5 text-xs text-muted-foreground tabular-nums">
          {engineDownloading ? (
            <RichMessage
              message={cm.engineDownloadingNote}
              tags={{ size: keepTogether }}
              values={{
                done: formatGigabytes(engineDone, t),
                total: formatGigabytes(engineBytes, t),
              }}
            />
          ) : (
            <RichMessage
              message={cm.engineIncludedNote}
              tags={{ size: keepTogether }}
              values={{ size: formatGigabytes(engineBytes, t) }}
            />
          )}
        </p>
      ) : null}
      <div className="mt-1.5 flex items-center justify-between text-xs text-muted-foreground">
        <span>{t(cm.resumableHint)}</span>
        <span className="font-medium tabular-nums text-foreground">
          {percent}%
        </span>
      </div>
    </div>
  );
}

interface SmokeTestFailureRecoveryProps {
  canManage: boolean;
  entry: LocalModelView;
  failure: NonNullable<NonNullable<LocalModel["verification"]>["failure"]>;
  host: CustomHostHeadroom;
  onDelete: (entry: LocalModelView) => void;
  onRedownload: (entry: LocalModelView) => void;
  onRunSmokeTest: (modelId: string, contextTokens: number) => void;
  rowBusy: boolean;
}

export function SmokeTestFailureRecovery({
  canManage,
  entry,
  failure,
  host,
  onDelete,
  onRedownload,
  onRunSmokeTest,
  rowBusy,
}: SmokeTestFailureRecoveryProps) {
  const t = useT();
  const [logOpen, setLogOpen] = useState(false);
  const { model } = entry;

  const failureCopy =
    failure.kind === "oom"
      ? {
          detail: t(cm.smokeOomDetail),
          headline: t(cm.smokeOomHeadline, { ctx: failure.context_tokens }),
          kindLabel: t(cm.failureKindOom),
        }
      : failure.kind === "unsupported_arch"
        ? {
            detail: t(cm.smokeUnsupportedArchDetail),
            headline: t(cm.smokeUnsupportedArchHeadline),
            kindLabel: t(cm.failureKindUnsupportedArch),
          }
        : failure.kind === "corrupt"
          ? {
              detail: t(cm.smokeCorruptDetail),
              headline: t(cm.smokeCorruptHeadline),
              kindLabel: t(cm.failureKindCorrupt),
            }
          : {
              detail: t(cm.smokeUnknownDetail),
              headline: t(cm.smokeUnknownHeadline),
              kindLabel: t(cm.failureKindUnknown),
            };

  return (
    <div className="mt-3 rounded-xl bg-[var(--app-status-danger-surface)]/75 p-3 text-xs">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="inline-flex items-center gap-1.5 font-medium text-app-danger">
          <Icon icon={AlertCircleIcon} size={14} />
          {failureCopy.headline}
        </span>
        <SettingsStatusBadge className="h-5 px-2 text-[10px]" tone="danger">
          {failureCopy.kindLabel}
        </SettingsStatusBadge>
      </div>
      <p className="mt-1 text-muted-foreground">{failureCopy.detail}</p>
      <p className="mt-1 text-xs font-medium text-foreground">
        {host.activeCuratedModel
          ? t(cm.safetyNetIntactWithActive, {
              activeModel: host.activeCuratedModel.name,
            })
          : t(cm.safetyNetIntactStandalone)}
      </p>

      <div className="mt-2.5 flex flex-wrap items-center gap-2">
        {canManage && failure.can_retry_lower_ctx ? (
          <Button
            disabled={rowBusy}
            onClick={() => onRunSmokeTest(model.id, 2048)}
            size="compact"
            tone="primary"
          >
            <Icon icon={RefreshIcon} size={13} />
            {t(cm.retryLowerCtxCta)}
          </Button>
        ) : null}
        {canManage && failure.can_redownload && model.custom ? (
          <Button
            disabled={rowBusy}
            onClick={() => onRedownload(entry)}
            size="compact"
            tone="primary"
          >
            <Icon icon={Download01Icon} size={13} />
            {t(cm.redownloadCta)}
          </Button>
        ) : null}
        {canManage ? (
          <Button
            data-voice-risk="never"
            disabled={rowBusy}
            onClick={() => onDelete(entry)}
            size="compact"
            tone="danger"
          >
            <Icon icon={Delete02Icon} size={13} />
            {t(cm.deleteAndFree, {
              size: formatGigabytes(model.download_bytes, t),
            })}
          </Button>
        ) : null}
        {failure.diagnostic_log ? (
          <button
            aria-expanded={logOpen}
            className="ml-auto text-xs font-medium text-muted-foreground underline-offset-2 hover:text-foreground hover:underline"
            onClick={() => setLogOpen((open) => !open)}
            type="button"
          >
            {t(logOpen ? cm.collapseDiagnosticLog : cm.showDiagnosticLog)}
          </button>
        ) : null}
      </div>

      {logOpen && failure.diagnostic_log ? (
        <pre className="mt-2 overflow-x-auto rounded-lg bg-card p-2.5 font-mono text-[11px] leading-relaxed text-foreground shadow-outline">
          {failure.diagnostic_log}
        </pre>
      ) : null}
    </div>
  );
}

interface InstalledCustomModelActionsProps {
  badge: CustomModelBadge;
  canSwitchForAgents: boolean;
  entry: LocalModelView;
  isLoaded: boolean;
  isLoading: boolean;
  isRemoving: boolean;
  isUnloading: boolean;
  onDelete: (entry: LocalModelView) => void;
  onLoad: (entry: LocalModelView) => void;
  onRunSmokeTest: (modelId: string, contextTokens: number) => void;
  onUnload: (entry: LocalModelView) => void;
  onUseForAgents?: (modelId: string) => void;
  repoTitle: string;
  rowBusy: boolean;
  smokeContext: number;
  smokeRunning: boolean;
  switchingForAgents: boolean;
}

function InstalledCustomModelActions({
  badge,
  canSwitchForAgents,
  entry,
  isLoaded,
  isLoading,
  isRemoving,
  isUnloading,
  onDelete,
  onLoad,
  onRunSmokeTest,
  onUnload,
  onUseForAgents,
  repoTitle,
  rowBusy,
  smokeContext,
  smokeRunning,
  switchingForAgents,
}: InstalledCustomModelActionsProps) {
  const t = useT();
  const { model } = entry;

  return (
    <div className="flex shrink-0 flex-wrap items-center gap-1.5">
      {smokeRunning ? (
        <Button disabled size="compact" tone="subtle">
          <Spinner size={13} />
          {t(cm.smokeRunning, { ctx: smokeContext })}
        </Button>
      ) : isLoading ? (
        <Button disabled size="compact" tone="subtle">
          <Spinner size={13} />
          {t(cm.loadingModel)}
        </Button>
      ) : isUnloading ? (
        <Button disabled size="compact" tone="subtle">
          <Spinner size={13} />
          {t(cm.unloadingModel)}
        </Button>
      ) : isRemoving ? (
        <Button disabled size="compact" tone="subtle">
          <Spinner size={13} />
          {t(cm.removingModel)}
        </Button>
      ) : badge === "untested" ? (
        <Button
          onClick={() => onRunSmokeTest(model.id, 4096)}
          size="compact"
          tone="primary"
        >
          <Icon icon={PlayIcon} size={13} />
          {t(cm.smokeTestCta)}
        </Button>
      ) : badge === "verified" ? (
        isLoaded ? (
          <>
            {canSwitchForAgents && onUseForAgents ? (
              <Button
                loading={switchingForAgents}
                onClick={() => onUseForAgents(model.id)}
                size="compact"
                tone="primary"
              >
                {t(cm.useForAgents)}
              </Button>
            ) : null}
            <Button
              onClick={() => onUnload(entry)}
              size="compact"
              tone="subtle"
            >
              {t(cm.returnToStandby)}
            </Button>
          </>
        ) : (
          <Button onClick={() => onLoad(entry)} size="compact" tone="primary">
            {t(cm.useForAgents)}
          </Button>
        )
      ) : null}

      <Button
        aria-label={t(cm.deleteModelLabel, { name: repoTitle })}
        className="text-app-danger! hover:bg-[var(--app-status-danger-surface)]!"
        data-voice-risk="never"
        disabled={rowBusy}
        onClick={() => onDelete(entry)}
        size="compact"
        tone="ghost"
      >
        <Icon icon={Delete02Icon} size={14} />
        <span className="hidden sm:inline">{t(cm.deleteButton)}</span>
      </Button>
    </div>
  );
}

function isModelSelectedForAgents(
  entry: LocalModelView,
  status: ModelSourceStatus | undefined,
): boolean {
  if (status?.mode !== "local" || entry.model.state !== "loaded") {
    return false;
  }
  const runtimeModel = normalizeLocalPiModel(status.runtime_model);
  if (!runtimeModel) {
    return false;
  }
  const entryPiModel = normalizeLocalPiModel(entry.model.pi_model);
  return (
    (entryPiModel !== undefined && entryPiModel === runtimeModel) ||
    entry.model.id === status.runtime_model
  );
}

interface InstalledCustomModelCardProps {
  actions: CustomModelLifecycle["actions"];
  canManage: boolean;
  entry: LocalModelView;
  host: CustomHostHeadroom;
  onUseForAgents?: (modelId: string) => void;
  status: ModelSourceStatus | undefined;
  switching?: boolean;
  switchingForAgents?: boolean;
}

export function InstalledCustomModelCard({
  actions,
  canManage,
  entry,
  host,
  onUseForAgents,
  status,
  switching = false,
  switchingForAgents = false,
}: InstalledCustomModelCardProps) {
  const { onDelete, onLoad, onRedownload, onRunSmokeTest, onUnload } = actions;
  const pendingAction = actions.pendingByModel[entry.model.id];
  const isSelectedForAgents = isModelSelectedForAgents(entry, status);
  const canSwitchForAgents =
    Boolean(onUseForAgents) &&
    canManage &&
    !switching &&
    Boolean(status) &&
    entry.model.state === "loaded" &&
    !isSelectedForAgents;
  const t = useT();
  const { model } = entry;
  const badge = customModelBadge(model);
  const verification = model.verification;
  const failure = verification?.failure;
  const smokeRunning =
    verification?.status === "running" || pendingAction === "smoke_test";
  const smokeContext = verification?.context_tokens ?? 4096;
  const repoTitle = model.custom?.repo_id ?? model.name;
  const shardCount = model.custom?.shard_count ?? 1;
  const isLoaded = model.state === "loaded";
  const isLoading = model.state === "loading" || pendingAction === "load";
  const isUnloading = pendingAction === "unload";
  const isRemoving = pendingAction === "remove";
  const rowBusy = smokeRunning || isLoading || isUnloading || isRemoving;

  const badgeConfig: {
    label: string;
    tone: "danger" | "neutral" | "warning";
  } =
    badge === "verified"
      ? { label: t(cm.badgeVerified), tone: "neutral" }
      : badge === "failed"
        ? { label: t(cm.badgeFailed), tone: "danger" }
        : { label: t(cm.badgeUntested), tone: "warning" };

  return (
    <div
      className={cn(
        "px-4 py-3 transition-colors duration-150 motion-reduce:transition-none",
        badge === "failed"
          ? "bg-[var(--app-status-danger-surface)]/30"
          : "bg-card",
      )}
    >
      <div className="flex min-h-8 flex-wrap items-center justify-between gap-3">
        {/* A real basis lets the actions wrap below in the narrow rail instead
            of squeezing the title to nothing. */}
        <div className="flex min-w-0 flex-[1_1_15rem] items-start gap-3">
          <ModelBrandIcon className="mt-0.5" model={model} />
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="truncate text-sm font-medium text-foreground">
                {repoTitle}
              </span>
              <span className="inline-flex h-5 items-center rounded-full bg-muted px-2 text-[11px] font-medium text-muted-foreground">
                {model.quant}
              </span>
              <SettingsStatusBadge
                className="h-5 px-2 text-[11px]"
                tone={badgeConfig.tone}
              >
                {badgeConfig.label}
              </SettingsStatusBadge>
            </div>
            <div className="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-muted-foreground tabular-nums">
              <span>
                {t(cm.onDiskSize, {
                  size: formatGigabytes(model.download_bytes, t),
                })}
              </span>
              {shardCount > 1 ? (
                <span>· {t(cm.shardsCount, { count: shardCount })}</span>
              ) : null}
              <span>· {t(cm.standbyRestartSafe)}</span>
              {isSelectedForAgents ? (
                <span className="font-medium text-foreground">
                  · {t(cm.activeForAgents)}
                </span>
              ) : null}
            </div>
            {model.custom?.mmproj_file ? (
              <p className="mt-0.5 text-xs text-muted-foreground">
                {t(cm.mmprojCompanionNote, {
                  file: model.custom.mmproj_file,
                  size: formatGigabytes(model.custom.mmproj_bytes ?? 0, t),
                })}
              </p>
            ) : null}
          </div>
        </div>

        {canManage ? (
          <InstalledCustomModelActions
            badge={badge}
            canSwitchForAgents={canSwitchForAgents}
            entry={entry}
            isLoaded={isLoaded}
            isLoading={isLoading}
            isRemoving={isRemoving}
            isUnloading={isUnloading}
            onDelete={onDelete}
            onLoad={onLoad}
            onRunSmokeTest={onRunSmokeTest}
            onUnload={onUnload}
            onUseForAgents={onUseForAgents}
            repoTitle={repoTitle}
            rowBusy={rowBusy}
            smokeContext={smokeContext}
            smokeRunning={smokeRunning}
            switchingForAgents={switchingForAgents}
          />
        ) : null}
      </div>

      {/* A failed load or download keeps the verified badge, so its error is
          shown here or the card would look ready. */}
      {model.state === "failed" && model.error && !failure ? (
        <p
          className="mt-3 flex items-start gap-1.5 rounded-xl bg-[var(--app-status-danger-surface)]/75 p-2.5 text-xs text-app-danger"
          role="alert"
        >
          <Icon className="mt-px shrink-0" icon={AlertCircleIcon} size={14} />
          {modelErrorCopy(model.error, t)}
        </p>
      ) : null}

      {badge === "failed" && failure ? (
        <SmokeTestFailureRecovery
          canManage={canManage}
          entry={entry}
          failure={failure}
          host={host}
          onDelete={onDelete}
          onRedownload={onRedownload}
          onRunSmokeTest={onRunSmokeTest}
          rowBusy={rowBusy}
        />
      ) : null}
    </div>
  );
}
