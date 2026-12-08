import {
  ArrowDown01Icon,
  Download01Icon,
  InformationCircleIcon,
} from "@hugeicons/core-free-icons";
import { isInkling2MiniModelId } from "@linger/service-kit/featured-models";
import { useId, type MouseEvent } from "react";

import { AutoHeight } from "@/components/ui/auto-height";
import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { Hint } from "@/features/local-computer/computer-hint";
import type { TeamHubLocalComputerPage } from "@/features/teamhub/teamhub-types";
import { commonMessages } from "@/i18n/common.messages";
import type { Message } from "@/i18n/messages";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import { customModelsMessages as cm } from "./custom-models.messages";
import {
  type AssignableLocalModelAgent,
  usedByAgentNames,
} from "./local-model-agents";
import { ModelBrandIcon } from "./local-model-brand-icon";
import {
  ApiAddress,
  ModelFacts,
  modelIssue,
  type ModelIssue,
} from "./local-model-details";
import { localModelsMessages as m } from "./local-models.messages";
import type {
  LocalModel,
  LocalModelAction,
  LocalModelsView,
} from "./local-models-queries";
import { useSteadyModelDownload } from "./steady-download";
import {
  blockedReason,
  downloadPercent,
  downloadStopped,
  isStandbyNoRoomModel,
  modelBaseName,
  type BlockedReason,
  type ModelEntry,
  type ModelStatus,
} from "./local-models-rules";

function rowTone(status: ModelStatus, expanded: boolean): string {
  if (status === "failed") {
    return cn(
      "bg-[var(--app-status-danger-surface)]/30",
      !expanded && "hover:bg-[var(--app-status-danger-surface)]/45",
    );
  }
  if (status === "unavailable") {
    return cn("bg-muted/20", !expanded && "hover:bg-muted/35");
  }
  return cn(expanded ? "bg-muted/[0.14]" : "bg-card hover:bg-muted/30");
}

/**
 * The status word every row shows under its name, with the dot that colors
 * it. Models not on the Computer carry no dot, like an unconnected Connector.
 */
const blockedLabels: Record<BlockedReason, Message<string>> = {
  disk: m.blockedDisk,
  too_large: m.blockedTooLarge,
  unsupported: m.blockedUnsupported,
};

const issueTone: Record<ModelIssue["tone"], string> = {
  danger: "text-app-danger",
  info: "text-app-info",
  warning: "text-app-warning",
};

const statusTags: Record<
  ModelStatus,
  { dot?: string; label: Message<string>; working?: boolean }
> = {
  available: { label: m.statusAvailable },
  downloading: {
    dot: "bg-app-info",
    label: m.statusDownloading,
    working: true,
  },
  failed: { dot: "bg-app-danger", label: m.statusFailed },
  idle: { dot: "bg-muted-foreground/60", label: m.statusIdle },
  loaded: { dot: "bg-app-success", label: m.statusLoaded },
  loading: { dot: "bg-app-info", label: m.statusLoading, working: true },
  unavailable: { label: m.statusUnavailable },
};

/**
 * The label a row shows while an action that ends its current status is
 * under way: until a snapshot moves the model on, the status alone would
 * read as if nothing had happened.
 */
const endingLabels: Partial<Record<LocalModelAction, Message<string>>> = {
  cancel: m.endingCancel,
  remove: m.endingRemove,
  unload: m.endingUnload,
};

interface Handlers {
  onCancel: () => void;
  onDownload: () => void;
  onLoad: () => void;
  onRemove: () => void;
  onToggle: () => void;
  onUnload: () => void;
  onUseForAgents?: () => void;
}

function stopRowClick(event: MouseEvent) {
  event.stopPropagation();
}

// One short label for the row's state; a model that can simply be
// downloaded, or sits in standby, needs none.
function RowStatusLine({
  progress,
  status,
  tag,
}: {
  progress?: number;
  status: ModelStatus;
  tag?: { dot?: string; label: Message<string>; working?: boolean };
}) {
  const t = useT();
  if (!tag) return null;
  return (
    <span
      className="mt-0.5 flex min-w-0 items-start gap-1.5 text-xs text-muted-foreground"
      data-status-line=""
    >
      {tag.dot ? (
        <span
          aria-hidden
          className={cn("mt-[5px] size-1.5 shrink-0 rounded-full", tag.dot)}
        />
      ) : null}
      <span
        className={cn(
          "min-w-0 leading-snug",
          tag.working && "town-shimmer-text",
          status === "loaded"
            ? "font-medium text-app-success"
            : status === "failed"
              ? "text-app-danger"
              : tag.dot && "text-foreground",
        )}
      >
        {t(tag.label)}
        {progress === undefined ? null : ` · ${progress}%`}
      </span>
    </span>
  );
}

function RowMetadataPills({
  inlineMeta,
  status,
}: {
  inlineMeta: boolean;
  status: ModelStatus;
}) {
  const t = useT();
  return (
    <div
      className={cn(
        "col-span-2 row-start-2 flex flex-wrap items-center gap-1.5 pl-11",
        inlineMeta &&
          "@2xl:col-span-1 @2xl:col-start-2 @2xl:row-start-1 @2xl:justify-end @2xl:pl-0",
        status === "unavailable" && "opacity-60",
      )}
    >
      <span className="inline-flex h-5 items-center rounded-full bg-muted/80 px-2 text-xs font-medium text-foreground/80">
        {t(m.featured)}
      </span>
    </div>
  );
}

function DownloadProgress({
  model,
  progress,
}: {
  model: LocalModel;
  progress: number;
}) {
  const t = useT();
  const shownProgress =
    model.download?.step === "verify" && !model.download.total_bytes
      ? 100
      : progress;
  return (
    <div className="px-4 pb-3">
      <span
        aria-label={t(m.downloadProgress, { name: model.name })}
        aria-valuemax={100}
        aria-valuemin={0}
        aria-valuenow={shownProgress}
        className="block h-1.5 overflow-hidden rounded-full bg-muted"
        role="progressbar"
      >
        <span
          className={cn(
            "block h-full origin-left rounded-full bg-app-info transition-transform duration-200 motion-reduce:transition-none",
            model.download?.step === "verify" &&
              "animate-pulse motion-reduce:animate-none",
          )}
          style={{ transform: `scaleX(${shownProgress / 100})` }}
        />
      </span>
    </div>
  );
}

/**
 * One catalog model on one Computer: a full-width Connectors-style card whose
 * header carries the status and one action, and which expands to the details.
 */
export function ModelRow({
  assignableAgents = [],
  computer,
  disabled,
  entry,
  expanded,
  inSpotlight = false,
  onCancelEngineUpgrade,
  onUpdateDriver,
  onUpgradeEngine,
  requested,
  selectedForAgents = false,
  switchingForAgents = false,
  view,
  ...handlers
}: Handlers & {
  assignableAgents?: readonly AssignableLocalModelAgent[];
  computer?: TeamHubLocalComputerPage["items"][number];
  /** Actions are off: the Computer is offline, the viewer only reads, or one is pending. */
  disabled: boolean;
  entry: ModelEntry;
  expanded: boolean;
  /** Rendered inside `FeaturedModelSpotlight`, which already carries the partner header. */
  inSpotlight?: boolean;
  onCancelEngineUpgrade?: () => void;
  onUpdateDriver?: () => void;
  onUpgradeEngine?: () => void;
  /** An action asked for and not yet in a snapshot. */
  requested?: LocalModelAction;
  /** Whether this model is currently selected as the Computer's active local model. */
  selectedForAgents?: boolean;
  switchingForAgents?: boolean;
  view: LocalModelsView;
}) {
  const t = useT();
  const panelId = useId();
  // What is wrong, if anything, shows on the info icon in its color.
  const issue = modelIssue(entry, view, t, computer);
  // The info icon shows the issue on hover; assistive technology reads it as
  // the row button's description.
  const issueId = useId();
  const { model } = entry;
  const { download: steadyDownload } = useSteadyModelDownload(
    model.id,
    model.state,
    model.download,
  );
  const steadyModel =
    steadyDownload && steadyDownload !== model.download
      ? { ...model, download: steadyDownload }
      : model;
  // A requested load or download reads as started at once; the snapshot that
  // follows says how it went. A cancel can follow a download no snapshot
  // shows yet.
  const status: ModelStatus =
    requested === "load"
      ? "loading"
      : requested === "download" ||
          (requested === "cancel" && entry.status === "available")
        ? "downloading"
        : entry.status;
  const stopped = status === "failed" && downloadStopped(model);
  const customTesting =
    model.origin === "custom" && model.verification?.status === "running";
  const customVerificationFailed =
    status === "idle" &&
    model.origin === "custom" &&
    model.verification?.status === "failed";
  const standbyNoRoom = status === "idle" && isStandbyNoRoomModel(model);
  const availabilityKind =
    status === "available"
      ? "ready"
      : status === "unavailable"
        ? "blocked"
        : standbyNoRoom
          ? "standby_no_room"
          : "active";
  const ending = requested && endingLabels[requested];
  const agentsUse =
    selectedForAgents ||
    usedByAgentNames(entry, assignableAgents, view.computer.computer_id)
      .length > 0;
  // A stopped model the Agents use resumes; one no Agent uses, or one short
  // of memory (which may never have run), starts, as its info icon says.
  const resumable =
    status === "idle" &&
    agentsUse &&
    !standbyNoRoom &&
    !customVerificationFailed;
  const tag = ending
    ? {
        dot: statusTags[status].dot,
        label: stopped && requested === "cancel" ? m.endingDiscard : ending,
        working: true,
      }
    : customTesting
      ? { dot: "bg-app-info", label: cm.statusTesting, working: true }
      : stopped
        ? { ...statusTags.failed, label: m.statusDownloadFailed }
        : customVerificationFailed
          ? { dot: "bg-app-danger", label: cm.statusTestFailed }
          : standbyNoRoom
            ? { dot: "bg-app-warning", label: m.statusNotEnoughMemory }
            : status === "unavailable"
              ? { label: blockedLabels[blockedReason(model)] }
              : status === "idle"
                ? {
                    dot: "bg-muted-foreground/60",
                    // Only a model the Agents use starts again on its own.
                    label: agentsUse
                      ? m.statusStoppedAutoStart
                      : m.statusStopped,
                  }
                : status === "available"
                  ? undefined
                  : statusTags[status];
  const progress = downloadPercent(steadyModel);
  // One Recommended pill: the catalog's pick before download, and the best
  // fit for this computer once it is installed. The status line says the rest.
  const bestForHost =
    (status === "loaded" || status === "idle") && Boolean(model.best_for_host);
  const recommended =
    (status === "available" && model.recommended) || bestForHost;
  const featured =
    isInkling2MiniModelId(model.id) || model.group_id === "inkling-2-mini";
  const showFeaturedPill = featured && !inSpotlight;
  const showCustomPill = model.origin === "custom";
  const displayName = modelBaseName(model);
  // Short of disk space is temporary, so only models this computer can never
  // run are dimmed.
  const mutedRow = status === "unavailable" && blockedReason(model) !== "disk";
  // How a loaded model runs shows on the info icon; rows carry no other pills.
  const hasMeta = showFeaturedPill;
  const damagedFiles =
    status === "failed" &&
    (model.error?.code === "CHECKSUM_MISMATCH" ||
      model.error?.code === "CORRUPT_WEIGHTS" ||
      model.error?.code === "MODEL_FILES_MISSING" ||
      model.error?.code === "INVALID_STATE");

  // The button's word, what it does, the action it asks for, and its name
  // with the model for assistive technology.
  const action = customTesting
    ? null
    : (
        {
          available: [
            m.actionDownload,
            handlers.onDownload,
            "download",
            m.downloadModel,
          ],
          downloading: [
            commonMessages.cancel,
            handlers.onCancel,
            "cancel",
            m.cancelModel,
          ],
          failed: stopped
            ? ([
                commonMessages.retry,
                handlers.onDownload,
                "download",
                m.resumeDownloadModel,
              ] as const)
            : damagedFiles
              ? ([
                  commonMessages.remove,
                  handlers.onRemove,
                  "remove",
                  m.removeModel,
                ] as const)
              : ([
                  commonMessages.retry,
                  handlers.onLoad,
                  "load",
                  m.retryModel,
                ] as const),
          idle: resumable
            ? ([
                m.actionResume,
                handlers.onLoad,
                "load",
                m.resumeModel,
              ] as const)
            : ([m.actionLoad, handlers.onLoad, "load", m.loadModel] as const),
          loaded: [m.actionUnload, handlers.onUnload, "unload", m.unloadModel],
          loading: null,
          unavailable: null,
        } as const
      )[status];
  const showsSwitchButton =
    !customTesting &&
    !selectedForAgents &&
    (status === "loaded" || status === "idle") &&
    Boolean(handlers.onUseForAgents);
  // Keep metadata pills on the second header row when a secondary CTA shares
  // the action bar, so the model title keeps room on dual-engine hosts.
  const inlineMeta = hasMeta && !showsSwitchButton;
  // A stopped download has no record to remove; discarding it deletes the
  // kept partial instead.
  const removable =
    !customTesting &&
    (status === "loaded" ||
      status === "idle" ||
      (status === "failed" && !stopped));

  return (
    <article
      className={cn(
        "@container relative overflow-hidden transition-colors duration-150 has-[button:focus-visible]:bg-muted/35 motion-reduce:transition-none",
        rowTone(
          status === "unavailable" && !mutedRow ? "available" : status,
          expanded,
        ),
      )}
      data-availability={availabilityKind}
      data-featured={featured || undefined}
      data-recommended={recommended || undefined}
      data-status={status}
    >
      <div
        className={cn(
          "grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3 gap-y-2 px-4 py-3",
          inlineMeta && "@2xl:grid-cols-[minmax(0,1fr)_auto_auto]",
        )}
      >
        <button
          aria-controls={panelId}
          aria-describedby={issue ? issueId : undefined}
          aria-expanded={expanded}
          aria-label={displayName}
          className={cn(
            "col-span-2 col-start-1 row-start-1 flex min-w-0 items-center gap-3 rounded-md text-left transition-opacity duration-150 focus-visible:outline-none @md:col-span-1",
            mutedRow && "opacity-55 hover:opacity-85",
          )}
          onClick={handlers.onToggle}
          type="button"
        >
          <ModelBrandIcon model={model} muted={mutedRow} />
          <span className="min-w-0 flex-1">
            <span className="flex min-w-0 items-center gap-1.5">
              <span className="truncate text-sm font-medium text-foreground">
                {displayName}
              </span>
              {issue || model.description ? (
                <Hint
                  align="start"
                  floating
                  placement="top"
                  text={issue?.text ?? model.description}
                >
                  <span
                    aria-hidden
                    className={cn(
                      "inline-flex size-4 shrink-0 items-center justify-center transition-colors",
                      issue && !mutedRow
                        ? issueTone[issue.tone]
                        : "text-muted-foreground/50 hover:text-muted-foreground",
                    )}
                    data-issue={issue?.tone}
                  >
                    <Icon icon={InformationCircleIcon} size={13} />
                  </span>
                </Hint>
              ) : null}
              {showCustomPill ? (
                <span
                  className="inline-flex h-5 shrink-0 items-center rounded-full bg-muted/80 px-2 text-xs font-medium text-foreground/80"
                  data-custom-model-pill=""
                >
                  {t(cm.customModelBadge)}
                </span>
              ) : null}
              {recommended ? (
                <span
                  className="inline-flex h-5 shrink-0 items-center rounded-full bg-[var(--app-mention-surface)] px-2 text-xs font-medium text-app-info"
                  data-best-for-host={bestForHost ? "true" : undefined}
                >
                  {t(m.recommended)}
                </span>
              ) : null}
            </span>
            {/* The unavailable group already says why; the featured card does not. */}
            {mutedRow && !inSpotlight ? null : (
              <RowStatusLine
                progress={
                  tag?.label === m.statusDownloading &&
                  steadyModel.download?.step !== "verify" &&
                  steadyModel.download?.total_bytes
                    ? progress
                    : undefined
                }
                status={status}
                tag={tag}
              />
            )}
          </span>
        </button>
        {issue ? (
          <span className="sr-only" id={issueId}>
            {issue.text}
          </span>
        ) : null}
        {hasMeta ? (
          <RowMetadataPills inlineMeta={inlineMeta} status={status} />
        ) : null}
        <div
          className={cn(
            "col-span-2 mt-0.5 flex flex-wrap items-center justify-end gap-1.5 border-t border-border/60 pt-2.5 @md:col-span-1 @md:col-start-2 @md:row-start-1 @md:mt-0 @md:flex-nowrap @md:border-t-0 @md:pt-0",
            hasMeta ? "row-start-3" : "row-start-2",
            inlineMeta && "@2xl:col-start-3",
          )}
        >
          {showsSwitchButton ? (
            <Button
              aria-label={t(m.useModelNamed, { name: model.name })}
              className="px-2.5"
              disabled={disabled}
              loading={switchingForAgents}
              onClick={(event) => {
                stopRowClick(event);
                handlers.onUseForAgents?.();
              }}
              size="compact"
              tone="primary"
            >
              {t(m.useModel)}
            </Button>
          ) : null}
          {/* While a cancel, unload or remove is under way the status line says
              so; the button would only repeat it. */}
          {action && !(ending && requested === action[2]) ? (
            <Button
              aria-label={t(action[3], { name: model.name })}
              className="px-2.5"
              disabled={disabled}
              onClick={(event) => {
                stopRowClick(event);
                action[1]();
              }}
              size="compact"
              tone={
                status === "downloading"
                  ? "ghost"
                  : damagedFiles
                    ? "danger"
                    : recommended
                      ? "primary"
                      : "subtle"
              }
            >
              {status === "available" ? (
                <Icon icon={Download01Icon} size={13} />
              ) : null}
              {t(action[0])}
            </Button>
          ) : null}
          <button
            aria-hidden
            className="grid size-7 shrink-0 place-items-center rounded-lg text-muted-foreground/45 outline-none transition-colors duration-150 hover:bg-muted/70 hover:text-muted-foreground focus:outline-none focus-visible:outline-none motion-reduce:transition-none"
            onClick={handlers.onToggle}
            tabIndex={-1}
            type="button"
          >
            <Icon
              className={cn(
                "transition-transform duration-200 motion-reduce:transition-none",
                !expanded && "-rotate-90",
              )}
              icon={ArrowDown01Icon}
              size={14}
            />
          </button>
        </div>
      </div>
      {entry.status === "downloading" ? (
        <DownloadProgress model={steadyModel} progress={progress} />
      ) : null}
      <AutoHeight open={expanded}>
        <div
          aria-label={t(m.detailsOf, { name: model.name })}
          // Same inset as the header, so the footer's ends line up with the
          // icon and the chevron, and the figures sit centered in the card.
          className="border-t border-border/40 bg-muted/20 px-4 py-4"
          id={panelId}
          role="region"
        >
          <ModelFacts
            disabled={disabled}
            entry={entry}
            onCancelEngineUpgrade={onCancelEngineUpgrade}
            onUpdateDriver={onUpdateDriver}
            onUpgradeEngine={onUpgradeEngine}
            view={view}
          />
          {/* One quiet line: the API address on request, then Remove. */}
          {model.endpoint || removable || stopped ? (
            <div className="mt-4 flex flex-wrap items-center justify-between gap-2 border-t border-border/40 pt-3">
              {model.endpoint ? (
                <ApiAddress
                  endpoint={model.endpoint.base_url}
                  name={model.name}
                />
              ) : (
                <span />
              )}
              {removable || stopped ? (
                <Button
                  className="-mr-2.5 text-app-danger! hover:bg-[var(--app-status-danger-surface)]!"
                  data-voice-risk="never"
                  disabled={disabled}
                  loading={requested === (removable ? "remove" : "cancel")}
                  onClick={removable ? handlers.onRemove : handlers.onCancel}
                  size="compact"
                  tone="ghost"
                >
                  {t(removable ? m.removeFromComputer : m.discardDownload)}
                </Button>
              ) : null}
            </div>
          ) : null}
        </div>
      </AutoHeight>
    </article>
  );
}
