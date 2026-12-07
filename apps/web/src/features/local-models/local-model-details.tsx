import { useEffect, useRef, useState, type ReactNode } from "react";
import {
  BookOpenTextIcon,
  BrainCircuitIcon,
  Copy01Icon,
  Download04Icon,
  RamMemoryIcon,
  Tick02Icon,
} from "@hugeicons/core-free-icons";
import { sameLocalPiModel } from "@linger/service-kit/local-pi-model";

import { Button } from "@/components/ui/button";
import { Icon, type IconSvgElement } from "@/components/ui/icon";
import { ModalDialog } from "@/components/ui/modal-dialog";
import type { TeamHubLocalComputerPage } from "@/features/teamhub/teamhub-types";
import { commonMessages } from "@/i18n/common.messages";
import type { Translate } from "@/i18n/language";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import { engineNameCopy } from "./local-model-engine";
import { LocalModelEngineUpgradeSection } from "./local-model-engine-upgrade";
import {
  degradedDetailCopy,
  modelErrorCopy,
  modelNoteCopy,
  pressureWarningCopy,
  standbyMemoryShortfallCopy,
  unavailableCopy,
} from "./local-models-copy";
import { localModelsMessages as m } from "./local-models.messages";
import { LocalModelsKitDetailsSection } from "./local-models-kit-update";
import type { LocalModelPool, LocalModelsView } from "./local-models-queries";
import {
  blockedReason,
  requiredLoadBytes,
  contextLabel,
  contextThousands,
  formatGigabytes,
  groupHostGpus,
  hasMemoryFitShortfall,
  isModelOnComputer,
  isStandbyNoRoomModel,
  memoryReclaimable,
  placeName,
  poolFreeBytes,
  poolLabel,
  poolOtherBytes,
  poolUnaccountedBytes,
  type ModelEntry,
} from "./local-models-rules";

/** Category colors from the Nature palette, one per model holding memory. */
const segmentColors = ["bg-rain-500", "bg-lichen-500", "bg-sun-500"] as const;
/** Foundation components hold memory too, but are not models of the list. */
const componentColor = "bg-muted-foreground/40";

function Fact({
  bordered = true,
  children,
  className,
  label,
}: {
  bordered?: boolean;
  children: ReactNode;
  className?: string;
  label: string;
}) {
  return (
    <div
      className={cn(
        "flex min-h-9 items-center gap-3 py-1.5 text-sm",
        bordered && "border-t border-border/70",
        className,
      )}
    >
      <span className="w-28 shrink-0 text-xs font-medium text-muted-foreground">
        {label}
      </span>
      <span className="min-w-0 flex-1 tabular-nums text-foreground">
        {children}
      </span>
    </div>
  );
}

/** Selects an element's text so it can be copied by hand when the clipboard is unavailable. */
function selectCodeText(element: HTMLElement | null) {
  if (!element) return;
  const selection = window.getSelection();
  if (!selection) return;
  const range = document.createRange();
  range.selectNodeContents(element);
  selection.removeAllRanges();
  selection.addRange(range);
}

// The model's local API address, for connecting other apps to it; hidden
// until asked for.
export function ApiAddress({
  endpoint,
  name,
}: {
  endpoint: string;
  name: string;
}) {
  const t = useT();
  const [shown, setShown] = useState(false);
  const [copied, setCopied] = useState(false);
  const timerRef = useRef<number | undefined>(undefined);
  const codeRef = useRef<HTMLSpanElement>(null);

  useEffect(
    () => () => {
      window.clearTimeout(timerRef.current);
    },
    [],
  );

  function markCopied() {
    window.clearTimeout(timerRef.current);
    setCopied(true);
    timerRef.current = window.setTimeout(() => setCopied(false), 1_500);
  }

  function copy() {
    const clipboard = navigator.clipboard;
    if (clipboard?.writeText) {
      void clipboard.writeText(endpoint).then(
        () => markCopied(),
        () => selectCodeText(codeRef.current),
      );
      return;
    }
    selectCodeText(codeRef.current);
  }

  if (!shown) {
    return (
      <Button
        className="-ml-2.5"
        onClick={() => setShown(true)}
        size="compact"
        tone="ghost"
      >
        {t(m.showApiAddress)}
      </Button>
    );
  }
  return (
    <span className="flex min-w-0 items-center gap-1.5 text-xs">
      <span className="min-w-0 truncate text-foreground" ref={codeRef}>
        {endpoint}
      </span>
      <Button
        aria-label={t(copied ? m.copiedEndpointOf : m.copyEndpointOf, { name })}
        className={copied ? "text-app-success" : undefined}
        onClick={copy}
        size="compactIcon"
        title={t(copied ? commonMessages.copied : m.copyEndpoint)}
        tone="ghost"
      >
        <Icon icon={copied ? Tick02Icon : Copy01Icon} size={14} />
      </Button>
    </span>
  );
}

// Whether Agents can reach a loaded model through Pi; a problem shows on the
// info icon like any other.
function agentAccessIssue(
  entry: ModelEntry,
  view: LocalModelsView,
  computer: TeamHubLocalComputerPage["items"][number] | undefined,
  t: Translate,
): ModelIssue | undefined {
  if (entry.status !== "loaded" || !computer || !entry.model.pi_model)
    return undefined;
  const piRuntime = computer.runtimes.find((runtime) => runtime.type === "pi");
  if (piRuntime?.status === "ready") {
    return piRuntime.models.some((item) =>
      sameLocalPiModel(item.id, entry.model.pi_model),
    )
      ? undefined
      : { text: t(m.agentAccessPreparing), tone: "info" };
  }
  if (
    piRuntime?.status === "not_installed" &&
    view.computer.status === "online"
  )
    return { text: t(m.agentAccessPreparing), tone: "info" };
  return { text: t(m.agentAccessUnavailable), tone: "warning" };
}

// One of a model's key figures, read at a glance: what it is, its value,
// and its name.
function KeyFigure({
  icon,
  label,
  value,
}: {
  icon: IconSvgElement;
  label: string;
  value: ReactNode;
}) {
  return (
    <div className="flex min-w-0 flex-col items-center gap-1 px-3 text-center">
      <Icon className="text-muted-foreground" icon={icon} size={16} />
      <span className="max-w-full truncate text-sm font-semibold tabular-nums text-foreground">
        {value}
      </span>
      <span className="text-xs text-muted-foreground">{label}</span>
    </div>
  );
}

export function SpecTile({
  gauge,
  label,
  subline,
  value,
}: {
  gauge?: {
    readonly ratio: number;
    readonly tone: "danger" | "ok" | "warning";
  };
  label: string;
  subline?: ReactNode;
  value: ReactNode;
}) {
  return (
    <div className="min-w-0">
      <span className="block text-xs font-medium text-muted-foreground">
        {label}
      </span>
      <span className="mt-1 block text-sm font-semibold leading-snug tracking-[-0.015em] tabular-nums text-foreground">
        {value}
      </span>
      {gauge ? (
        <span
          aria-hidden
          className="mt-1.5 block h-1 max-w-28 overflow-hidden rounded-full bg-muted"
        >
          <span
            className={cn(
              "block h-full rounded-full transition-[width] duration-200",
              gauge.tone === "danger"
                ? "bg-app-danger/70"
                : gauge.tone === "warning"
                  ? "bg-app-warning/80"
                  : "bg-app-success/75",
            )}
            style={{
              width: `${Math.min(100, Math.max(6, gauge.ratio * 100))}%`,
            }}
          />
        </span>
      ) : null}
      {subline ? (
        <span className="mt-1 block text-xs leading-snug tabular-nums text-muted-foreground/80">
          {subline}
        </span>
      ) : null}
    </div>
  );
}

export function MetaItem({
  label,
  subline,
  value,
  wrapSubline = false,
}: {
  label: string;
  subline?: ReactNode;
  value: ReactNode;
  wrapSubline?: boolean;
}) {
  return (
    <div className="min-w-0">
      <span className="block text-xs text-muted-foreground/80">{label}</span>
      <span className="mt-0.5 block truncate text-xs font-medium text-foreground/90">
        {value}
      </span>
      {subline ? (
        <span
          className={cn(
            "mt-0.5 block text-xs text-muted-foreground/75",
            wrapSubline ? "leading-snug" : "truncate",
          )}
        >
          {subline}
        </span>
      ) : null}
    </div>
  );
}

/** Everything about one model on one Computer, shown when its row expands. */
export interface ModelIssue {
  readonly text: string;
  readonly tone: "danger" | "info" | "warning";
}

/**
 * What is wrong with a model right now, if anything, for the row's info
 * icon: an error, why it cannot be downloaded, or memory it lacks or strains.
 */
export function modelIssue(
  entry: ModelEntry,
  view: LocalModelsView,
  t: Translate,
  computer?: TeamHubLocalComputerPage["items"][number],
): ModelIssue | undefined {
  const { model, status } = entry;
  if (model.error)
    return { text: modelErrorCopy(model.error, t), tone: "danger" };
  // Too large wins over whatever else the Computer reported, as on the row;
  // a memory reason already words the sizes.
  if (
    status === "unavailable" &&
    blockedReason(model) === "too_large" &&
    model.availability.reason?.code !== "MEMORY_INSUFFICIENT"
  )
    return { text: t(m.blockedTooLarge), tone: "danger" };
  if (status === "unavailable")
    return {
      text: unavailableCopy(
        model.availability.reason,
        memoryReclaimable(view, model),
        t,
        engineNameCopy(model),
      ),
      tone:
        model.availability.reason?.code === "DRIVER_UPDATE_REQUIRED"
          ? "warning"
          : "danger",
    };
  if (
    status === "idle" &&
    isStandbyNoRoomModel(model) &&
    hasMemoryFitShortfall(model)
  )
    return { text: standbyMemoryShortfallCopy(model, t), tone: "warning" };
  if (model.note)
    return {
      text: modelNoteCopy(model.note.code, placeName(view, model.pool, t), t),
      tone: "warning",
    };
  if (status !== "loaded") return undefined;
  const pressure = pressureWarningCopy(model.memory_pressure_warning, t);
  if (pressure) return { text: pressure.detail, tone: "warning" };
  const access = agentAccessIssue(entry, view, computer, t);
  if (access) return access;
  const degraded = degradedDetailCopy(model, t);
  return degraded ? { text: degraded, tone: "info" } : undefined;
}

export function ModelFacts({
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
  // A stopped download holds only a partial file, so it reads like a model
  // not yet on the Computer.
  const onComputer = isModelOnComputer(model, status);
  // Avoid repeating "Unified memory" under Engine when the Memory column already names it.
  // Until it runs, the figure is what loading needs, as the load check and
  // the info icon count it; once loaded, what it holds.
  const memorySize = formatGigabytes(
    status === "loaded" ? model.memory_bytes : requiredLoadBytes(model),
    t,
  );
  const contextK = contextThousands(model.context_tokens);

  return (
    <div className="space-y-4">
      <div
        // Two per line on a narrow card; one line with dividers once it fits.
        className={cn(
          "grid grid-cols-2 gap-y-4 @lg:gap-y-0 @lg:divide-x @lg:divide-border/60",
          model.parameters ? "@lg:grid-cols-4" : "@lg:grid-cols-3",
        )}
      >
        {model.parameters ? (
          <KeyFigure
            icon={BrainCircuitIcon}
            label={t(m.factParameters)}
            value={model.parameters}
          />
        ) : null}
        <KeyFigure
          icon={RamMemoryIcon}
          label={t(m.factMemory)}
          value={memorySize}
        />
        <KeyFigure
          icon={Download04Icon}
          label={t(onComputer ? m.factOnDisk : m.factDownload)}
          value={formatGigabytes(
            onComputer && model.storage && model.storage.disk_bytes > 0
              ? model.storage.disk_bytes
              : model.download_bytes,
            t,
          )}
        />
        <KeyFigure
          icon={BookOpenTextIcon}
          label={t(m.factContext)}
          value={
            contextK === undefined
              ? contextLabel(model.context_tokens, t)
              : t(m.postureContext, { thousands: contextK })
          }
        />
      </div>

      <LocalModelEngineUpgradeSection
        disabled={disabled}
        entry={entry}
        onCancelEngineUpgrade={onCancelEngineUpgrade}
        onUpdateDriver={onUpdateDriver}
        onUpgradeEngine={onUpgradeEngine}
        view={view}
      />
    </div>
  );
}

function PoolBar({
  colorOf,
  compact = false,
  pool,
  view,
}: {
  colorOf: (holderId: string) => string;
  compact?: boolean;
  pool: LocalModelPool;
  view: LocalModelsView;
}) {
  const t = useT();
  const label = poolLabel(view, pool, t);
  // used_bytes is the device's real use; on a shared card other processes
  // hold memory that no holder accounts for.
  const otherBytes = poolOtherBytes(pool);
  const unaccountedBytes = poolUnaccountedBytes(pool);
  const width = (bytes: number) =>
    `${pool.total_bytes ? Math.min(100, (bytes / pool.total_bytes) * 100) : 0}%`;
  return (
    <div
      className={cn(
        "flex min-w-0 items-center gap-3 text-sm",
        compact ? "min-h-8 py-1.5" : "min-h-10 py-2",
      )}
    >
      <span className="w-28 shrink-0 truncate text-xs font-medium text-muted-foreground">
        {pool.kind === "gpu"
          ? t(m.gpuIndex, { index: String(pool.gpu_index) })
          : label}
      </span>
      <span
        aria-label={t(m.poolInUse, {
          pool: label,
          total: formatGigabytes(pool.total_bytes, t),
          used: formatGigabytes(pool.used_bytes, t),
        })}
        className="flex h-2 min-w-0 flex-1 overflow-hidden rounded-full bg-muted"
        role="img"
      >
        {pool.holders
          .filter((holder) => holder.bytes > 0)
          .map((holder) => (
            <span
              className={cn(
                "h-full border-r-2 border-card last:border-r-0",
                colorOf(holder.id),
              )}
              key={holder.id}
              style={{ width: width(holder.bytes) }}
              title={`${holder.name} · ${formatGigabytes(holder.bytes, t)}`}
            />
          ))}
        {otherBytes ? (
          <span
            className="h-full bg-muted-foreground/30"
            style={{ width: width(otherBytes) }}
            title={t(m.otherAppsSize, {
              size: formatGigabytes(otherBytes, t),
            })}
          />
        ) : null}
        {unaccountedBytes ? (
          <span
            className="h-full bg-muted-foreground/15"
            style={{ width: width(unaccountedBytes) }}
            title={t(m.systemAndEngineSize, {
              size: formatGigabytes(unaccountedBytes, t),
            })}
          />
        ) : null}
      </span>
      <span className="w-24 shrink-0 text-right text-xs whitespace-nowrap tabular-nums text-muted-foreground">
        {t(m.memoryFree, { free: formatGigabytes(poolFreeBytes(pool), t) })}
      </span>
    </div>
  );
}

/** Memory and hardware of one Computer, for people who want the numbers. */
export function AdvancedDialog({
  onClose,
  tenantId,
  view,
}: {
  onClose: () => void;
  tenantId?: string;
  view: LocalModelsView;
}) {
  const t = useT();
  const host = view.computer.host;
  type PoolHolder = LocalModelPool["holders"][number];
  const seenHolderIds = new Set<string>();
  const models: PoolHolder[] = [];
  const components: PoolHolder[] = [];
  let hasOtherApps = false;
  let hasUnaccounted = false;
  for (const pool of view.pools) {
    if (poolOtherBytes(pool) > 0) hasOtherApps = true;
    if (poolUnaccountedBytes(pool) > 0) hasUnaccounted = true;
    for (const holder of pool.holders) {
      if (seenHolderIds.has(holder.id)) continue;
      seenHolderIds.add(holder.id);
      if (holder.kind === "model") models.push(holder);
      else components.push(holder);
    }
  }
  const colorOf = (holderId: string) => {
    const index = models.findIndex((holder) => holder.id === holderId);
    return index < 0
      ? componentColor
      : segmentColors[index % segmentColors.length]!;
  };
  const compactPools = view.pools.length > 4;
  const gpuGroups =
    host && host.gpus.length > 1 ? groupHostGpus(host.gpus) : [];
  const totalGpuBytes = gpuGroups.reduce(
    (sum, group) => sum + group.totalBytes,
    0,
  );

  return (
    <ModalDialog
      closeOnBackdrop
      onClose={onClose}
      size="md"
      title={t(m.detailsOf, { name: view.computer.display_name })}
    >
      <div className="space-y-5 px-5 py-4">
        {view.pools.length ? (
          <section>
            <h3 className="mb-2 text-xs font-medium text-muted-foreground">
              {t(m.factMemory)}
            </h3>
            <div
              className={cn(
                "divide-y divide-border/50 rounded-2xl bg-muted/35 px-3.5",
                compactPools && "max-h-60 overflow-y-auto",
              )}
            >
              {view.pools.map((pool) => (
                <PoolBar
                  colorOf={colorOf}
                  compact={compactPools}
                  key={pool.id}
                  pool={pool}
                  view={view}
                />
              ))}
            </div>
            {seenHolderIds.size > 0 || hasOtherApps || hasUnaccounted ? (
              <p className="mt-2.5 flex flex-wrap gap-x-3.5 gap-y-1 px-0.5 text-xs text-muted-foreground">
                {[...models, ...components].map((holder) => (
                  <span className="flex items-center gap-1.5" key={holder.id}>
                    <span
                      aria-hidden
                      className={cn(
                        "size-1.5 rounded-full",
                        colorOf(holder.id),
                      )}
                    />
                    {holder.name}
                  </span>
                ))}
                {hasOtherApps ? (
                  <span className="flex items-center gap-1.5">
                    <span
                      aria-hidden
                      className="size-1.5 rounded-full bg-muted-foreground/30"
                    />
                    {t(m.otherApps)}
                  </span>
                ) : null}
                {hasUnaccounted ? (
                  <span className="flex items-center gap-1.5">
                    <span
                      aria-hidden
                      className="size-1.5 rounded-full bg-muted-foreground/15"
                    />
                    {t(m.systemAndEngine)}
                  </span>
                ) : null}
              </p>
            ) : null}
          </section>
        ) : null}
        {host ? (
          <section>
            <h3 className="mb-2 text-xs font-medium text-muted-foreground">
              {t(m.hardware)}
            </h3>
            <div className="rounded-2xl bg-muted/35 px-3.5">
              {host.os_label ? (
                <Fact bordered={false} label={t(m.factSystem)}>
                  {host.os_label}
                </Fact>
              ) : null}
              <Fact bordered={Boolean(host.os_label)} label={t(m.factMemory)}>
                {formatGigabytes(host.ram_total_bytes, t)}
              </Fact>
              {host.gpus.length > 1 ? (
                <Fact className="items-start" label={t(m.factGpus)}>
                  {gpuGroups.length === 1 ? (
                    <>
                      <span className="block">
                        {t(m.gpuCountNamed, {
                          count: gpuGroups[0]!.count,
                          name: gpuGroups[0]!.name,
                        })}
                      </span>
                      {gpuGroups[0]!.eachBytes > 0 ? (
                        <span className="mt-0.5 block text-xs text-muted-foreground">
                          {t(m.gpuMemoryEachTotal, {
                            each: formatGigabytes(gpuGroups[0]!.eachBytes, t),
                            total: formatGigabytes(gpuGroups[0]!.totalBytes, t),
                          })}
                        </span>
                      ) : null}
                    </>
                  ) : (
                    <>
                      <span className="block space-y-1">
                        {gpuGroups.map((group) => (
                          <span
                            className="block"
                            key={`${group.name}:${group.eachBytes}`}
                          >
                            {group.count > 1
                              ? group.eachBytes > 0
                                ? t(m.gpuGroupEach, {
                                    count: group.count,
                                    each: formatGigabytes(group.eachBytes, t),
                                    name: group.name,
                                  })
                                : t(m.gpuCountNamed, {
                                    count: group.count,
                                    name: group.name,
                                  })
                              : group.eachBytes > 0
                                ? `${group.name} · ${formatGigabytes(group.eachBytes, t)}`
                                : group.name}
                          </span>
                        ))}
                      </span>
                      {totalGpuBytes > 0 ? (
                        <span className="mt-1 block text-xs text-muted-foreground">
                          {t(m.gpuGroupTotalSummary, {
                            count: host.gpus.length,
                            total: formatGigabytes(totalGpuBytes, t),
                          })}
                        </span>
                      ) : null}
                    </>
                  )}
                </Fact>
              ) : (
                host.gpus.map((gpu) => (
                  <Fact
                    key={gpu.index}
                    label={t(m.gpuIndex, { index: String(gpu.index) })}
                  >
                    {gpu.name} · {formatGigabytes(gpu.total_bytes, t)}
                  </Fact>
                ))
              )}
              <Fact label={t(m.factFreeDisk)}>
                {formatGigabytes(host.disk_free_bytes, t)}
              </Fact>
            </div>
          </section>
        ) : null}
        {tenantId ? (
          <LocalModelsKitDetailsSection tenantId={tenantId} view={view} />
        ) : null}
      </div>
    </ModalDialog>
  );
}
