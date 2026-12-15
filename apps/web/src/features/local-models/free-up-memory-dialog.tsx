import {
  useIsMutating,
  useMutation,
  useQueryClient,
} from "@tanstack/react-query";
import { useEffect, useState } from "react";

import { Button } from "@/components/ui/button";
import { FormFeedback } from "@/components/ui/form-feedback";
import { ModalDialog } from "@/components/ui/modal-dialog";
import { TeamHubError } from "@/features/teamhub/teamhub-error";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import { commonMessages } from "@/i18n/common.messages";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import { PoolBar } from "./local-model-details";
import {
  actionErrorCopy,
  externalHolderBlockReasonCopy,
} from "./local-models-copy";
import { localModelsMessages as m } from "./local-models.messages";
import {
  closeLocalComputerApps,
  invalidateOfflineComputer,
  localModelsCloseAppsMutationKey,
  localModelsQueryKey,
  type LocalModelsCloseAppResult,
  type LocalModelsCloseAppsRequest,
  type LocalModelsView,
} from "./local-models-queries";
import {
  collectExternalMemoryApps,
  formatGigabytes,
  joinList,
  poolFreeBytes,
  poolOf,
  type ExternalMemoryApp,
  type MemoryTarget,
} from "./local-models-rules";

const statusMessages = {
  access_denied: m.freeUpMemoryStatusAccessDenied,
  closed: m.freeUpMemoryStatusClosed,
  still_running: m.freeUpMemoryStatusStillRunning,
};

interface AppOutcome {
  app: ExternalMemoryApp;
  status: LocalModelsCloseAppResult["status"];
  gracefulSnapshotId: string;
}

interface CloseBatch {
  apps: ExternalMemoryApp[];
  mode: LocalModelsCloseAppsRequest["mode"];
  snapshotId: string;
}

function MemoryProgress({
  have,
  need,
  selected,
}: {
  have: number;
  need: number;
  selected: number;
}) {
  const t = useT();
  const projected = have + selected;
  const enough = projected >= need;
  const freePercent = Math.min(100, (have / need) * 100);
  const selectedPercent = Math.min(100 - freePercent, (selected / need) * 100);
  return (
    <div
      className="space-y-2 rounded-2xl bg-muted/35 px-3.5 py-3 text-xs tabular-nums"
      aria-live="polite"
    >
      <div className="flex flex-wrap items-baseline justify-between gap-1">
        <span className="text-sm font-medium">
          {t(m.freeUpMemoryProgressSummary, {
            projected: formatGigabytes(projected, t),
            need: formatGigabytes(need, t),
          })}
        </span>
        <span
          className={
            enough ? "font-medium text-app-success" : "text-app-warning"
          }
        >
          {enough
            ? t(m.freeUpMemoryEnough)
            : t(m.freeUpMemoryNeedMore, {
                remaining: formatGigabytes(need - projected, t),
              })}
        </span>
      </div>
      <div
        aria-hidden
        className="relative h-2 overflow-hidden rounded-full bg-muted"
      >
        <div
          className="absolute inset-0 origin-left bg-foreground/55 transition-transform duration-300 motion-reduce:transition-none"
          style={{ transform: `scaleX(${freePercent / 100})` }}
        />
        <div
          className="absolute inset-0 origin-left bg-app-success transition-transform duration-300 motion-reduce:transition-none"
          style={{
            transform: `translateX(${freePercent}%) scaleX(${selectedPercent / 100})`,
          }}
        />
      </div>
      <p className="text-muted-foreground">
        {t(m.freeUpMemoryCaption, {
          have: formatGigabytes(have, t),
          selected: formatGigabytes(selected, t),
        })}
      </p>
    </div>
  );
}

function AppRow({
  app,
  checked,
  disabled,
  onToggle,
  status,
}: {
  app: ExternalMemoryApp;
  checked: boolean;
  disabled: boolean;
  onToggle?: () => void;
  status?: AppOutcome["status"];
}) {
  const t = useT();
  const blocked = app.appId && !app.canClose;
  const details = [
    app.processCount > 1 &&
      t(m.freeUpMemoryProcessCount, { count: app.processCount }),
    app.ramBytes > 0 &&
      app.vramBytes > 0 &&
      t(m.freeUpMemoryRamVramSplit, {
        ram: formatGigabytes(app.ramBytes, t),
        vram: formatGigabytes(app.vramBytes, t),
      }),
  ]
    .filter(Boolean)
    .join(" · ");
  return (
    <label
      className={cn(
        "flex items-center gap-3 px-3.5 py-2.5 text-sm",
        onToggle &&
          app.canClose &&
          !disabled &&
          "cursor-pointer hover:bg-muted/45",
        blocked && "opacity-60",
      )}
    >
      {onToggle ? (
        <input
          aria-label={app.name}
          checked={checked}
          className="size-4 shrink-0 accent-foreground"
          disabled={disabled || !app.canClose}
          onChange={onToggle}
          type="checkbox"
        />
      ) : null}
      <span className="min-w-0 flex-1">
        <span className="block truncate" title={app.name}>
          {app.name}
        </span>
        {details ? (
          <span className="block text-xs tabular-nums text-muted-foreground">
            {details}
          </span>
        ) : null}
        {blocked ? (
          <span className="block text-xs">
            {externalHolderBlockReasonCopy(app.blockReason, t)}
          </span>
        ) : null}
      </span>
      {status ? (
        <span
          className={cn(
            "rounded-full bg-muted px-2 py-0.5 text-xs font-medium",
            status === "closed" ? "text-app-success" : "text-app-warning",
          )}
        >
          {t(statusMessages[status])}
        </span>
      ) : null}
      <span className="text-xs tabular-nums text-muted-foreground">
        {formatGigabytes(app.bytes, t)}
      </span>
    </label>
  );
}

function useSnapshotExpired(expiresAt: string | undefined) {
  const [now, setNow] = useState(Date.now);
  const deadline = expiresAt ? Date.parse(expiresAt) : undefined;
  useEffect(() => {
    if (deadline === undefined || !Number.isFinite(deadline)) return;
    const timer = window.setTimeout(
      () => setNow(Date.now()),
      Math.max(0, deadline - Date.now()),
    );
    return () => window.clearTimeout(timer);
  }, [deadline]);
  return deadline !== undefined && now >= deadline;
}

function forceCloseBatch(
  view: LocalModelsView,
  outcomes: AppOutcome[],
): CloseBatch | undefined {
  const protectedApps = new Set<string>();
  for (const pool of view.pools) {
    for (const holder of pool.external_holders ?? []) {
      if (holder.app_id && !holder.can_close) protectedApps.add(holder.app_id);
    }
  }
  const survivors = outcomes.filter(
    ({ app, status }) =>
      status === "still_running" && !protectedApps.has(app.key),
  );
  const first = survivors[0];
  if (!first) return undefined;

  // A newer snapshot can bind the same app ID to newly launched processes.
  const snapshotId = first.gracefulSnapshotId;
  const apps = survivors
    .filter((item) => item.gracefulSnapshotId === snapshotId)
    .slice(0, 32)
    .map((item) => item.app);
  return { apps, mode: "force", snapshotId };
}

function ForceCloseConfirmation({
  count,
  names,
  onCancel,
  onConfirm,
  pending,
}: {
  count: number;
  names: string;
  onCancel: () => void;
  onConfirm: () => void;
  pending: boolean;
}) {
  const t = useT();
  return (
    <ModalDialog
      size="sm"
      title={t(m.freeUpMemoryForceConfirmTitle)}
      description={t(m.freeUpMemoryForceConfirmBody, { names })}
      onClose={onCancel}
      footer={
        <>
          <Button disabled={pending} size="compact" onClick={onCancel}>
            {t(commonMessages.cancel)}
          </Button>
          <Button
            data-voice-risk="never"
            loading={pending}
            onClick={onConfirm}
            size="compact"
            tone="danger"
          >
            {pending
              ? t(m.freeUpMemoryForceClosing)
              : t(m.freeUpMemoryForceCloseCount, { count })}
          </Button>
        </>
      }
    >
      {null}
    </ModalDialog>
  );
}

export function FreeUpMemoryDialog({
  onClose,
  onRefresh,
  onStart,
  rechecking,
  target,
  tenantId,
  view,
}: {
  onClose: () => void;
  onRefresh: () => void;
  onStart?: () => void;
  rechecking: boolean;
  target?: MemoryTarget;
  tenantId: string;
  view: LocalModelsView;
}) {
  const t = useT();
  const { client } = useTeamHubRuntime();
  const queryClient = useQueryClient();
  const computerId = view.computer.computer_id;
  const mutationKey = localModelsCloseAppsMutationKey(tenantId, computerId);
  const pending = useIsMutating({ mutationKey }) > 0;
  const [selection, setSelection] = useState(() => new Set<string>());
  function toggle(id: string) {
    setSelection((current) => {
      const next = new Set(current);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }
  const [outcomes, setOutcomes] = useState<AppOutcome[]>([]);
  const [confirmForce, setConfirmForce] = useState(false);
  const close = useMutation({
    mutationKey,
    retry: false,
    mutationFn: async (batch: CloseBatch) => {
      const observedAt = view.observed_at;
      const snapshotId = view.snapshot_id;
      const result = await closeLocalComputerApps(
        client,
        tenantId,
        computerId,
        {
          mode: batch.mode,
          snapshot_id: batch.snapshotId,
          app_ids: batch.apps.map((app) => app.key),
        },
      );
      return { result, observedAt, snapshotId };
    },
    onSuccess: ({ result }, batch) => {
      // Retain the selected rows across refreshes, even after the Computer
      // removes a closed app or a survivor falls below the display threshold.
      const updates = new Map(
        result.results.map((item) => [item.app_id, item.status]),
      );
      setOutcomes((previous) => [
        ...previous.filter((item) => !updates.has(item.app.key)),
        ...batch.apps.flatMap((app) => {
          const status = updates.get(app.key);
          return status
            ? [{ app, status, gracefulSnapshotId: batch.snapshotId }]
            : [];
        }),
      ]);
      setSelection(new Set());
    },
    onError: (error) => {
      if (
        error instanceof TeamHubError &&
        error.code === "CLOSE_APPS_SNAPSHOT_STALE"
      ) {
        setSelection(new Set());
        setOutcomes([]);
        onRefresh();
      }
    },
    onSettled: (_data, error) => {
      setConfirmForce(false);
      if (
        error instanceof TeamHubError &&
        error.code === "LOCAL_COMPUTER_OFFLINE"
      ) {
        return invalidateOfflineComputer(queryClient, tenantId, computerId);
      }
      return queryClient.invalidateQueries({
        queryKey: localModelsQueryKey(tenantId, computerId),
      });
    },
  });

  const errorCode =
    close.error instanceof TeamHubError ? close.error.code : undefined;
  const stale =
    errorCode === "CLOSE_APPS_SNAPSHOT_STALE" &&
    view.snapshot_id === close.variables?.snapshotId;
  const completed = new Set(outcomes.map((item) => item.app.key));
  const apps = collectExternalMemoryApps(view, target?.poolId).filter(
    (app) => !completed.has(app.key),
  );
  const unsupported = errorCode === "CLOSE_APPS_UNSUPPORTED";
  const legacy =
    unsupported ||
    !view.snapshot_id ||
    (apps.length > 0 && !apps.some((app) => app.appId));
  const selected = apps.filter((app) => app.canClose && selection.has(app.key));
  const selectedBytes = legacy
    ? 0
    : selected.reduce((sum, app) => sum + app.bytes, 0);
  // Only a fresh planner snapshot accounts for reserved OS headroom.
  const awaitingPlanner =
    target &&
    close.data &&
    (close.data.observedAt
      ? !view.observed_at ||
        Date.parse(view.observed_at) <= Date.parse(close.data.observedAt)
      : view.snapshot_id === close.data.snapshotId);
  const pool = poolOf(view, target?.poolId);
  const have = pool ? poolFreeBytes(pool) : (target?.haveBytes ?? 0);
  const need = target?.needBytes ?? 0;
  const ready = Boolean(
    pool && !awaitingPlanner && need > 0 && have >= need && onStart,
  );
  const expired = useSnapshotExpired(view.snapshot_expires_at);
  const forceBatch = forceCloseBatch(view, outcomes);
  const forceApps = forceBatch?.apps ?? [];
  const count = forceApps.length;
  const canForce = !unsupported && count > 0;
  const names = joinList(
    forceApps.map((app) => app.name),
    t,
  );

  if (confirmForce && canForce && forceBatch) {
    return (
      <ForceCloseConfirmation
        count={count}
        names={names}
        onCancel={() => setConfirmForce(false)}
        onConfirm={() => close.mutate(forceBatch)}
        pending={pending}
      />
    );
  }

  return (
    <ModalDialog
      key="select"
      size="md"
      title={
        target
          ? t(m.freeUpMemoryTitleForModel, { name: target.modelName })
          : t(m.freeUpMemory)
      }
      onClose={onClose}
      footer={
        <>
          <Button
            loading={rechecking}
            disabled={pending}
            onClick={onRefresh}
            size="compact"
            tone="subtle"
          >
            {t(m.recheckMemory)}
          </Button>
          {ready && target ? (
            <Button
              disabled={pending || rechecking}
              size="compact"
              tone="primary"
              onClick={onStart}
            >
              {t(m.freeUpMemoryStartModel, { name: target.modelName })}
            </Button>
          ) : !legacy && apps.some((app) => app.canClose) ? (
            <Button
              data-voice-risk="never"
              disabled={
                !selected.length || rechecking || pending || stale || expired
              }
              loading={close.isPending}
              onClick={() => {
                if (
                  view.snapshot_expires_at &&
                  Date.parse(view.snapshot_expires_at) <= Date.now()
                ) {
                  onRefresh();
                  return;
                }
                if (view.snapshot_id && selected.length)
                  close.mutate({
                    mode: "graceful",
                    apps: selected,
                    snapshotId: view.snapshot_id,
                  });
              }}
              size="compact"
              tone={have + selectedBytes >= need ? "primary" : "secondary"}
            >
              {close.isPending
                ? t(m.freeUpMemoryClosing)
                : selected.length
                  ? t(m.freeUpMemoryCloseSelected, { count: selected.length })
                  : t(m.freeUpMemoryCloseSelection)}
            </Button>
          ) : null}
        </>
      }
    >
      <div className="space-y-4 px-5 py-4">
        {need > 0 ? (
          <MemoryProgress have={have} need={need} selected={selectedBytes} />
        ) : (
          <div className="divide-y divide-border/50 rounded-2xl bg-muted/35 px-3.5">
            {view.pools.map((pool) => (
              <PoolBar key={pool.id} pool={pool} view={view} />
            ))}
          </div>
        )}
        {legacy && !canForce ? (
          <p className="text-sm text-muted-foreground">
            {t(m.freeUpMemoryLegacyDescription, {
              computer: view.computer.display_name,
            })}
          </p>
        ) : null}
        {expired && !legacy && !pending && !canForce && !ready && !stale ? (
          <FormFeedback tone="info">{t(m.freeUpMemoryExpired)}</FormFeedback>
        ) : awaitingPlanner ? (
          <FormFeedback tone="info">{t(m.freeUpMemoryChecking)}</FormFeedback>
        ) : null}
        {close.error ? (
          <FormFeedback
            tone={errorCode === "CLOSE_APPS_SNAPSHOT_STALE" ? "info" : "danger"}
          >
            {actionErrorCopy(errorCode, t)}
          </FormFeedback>
        ) : null}
        {canForce ? (
          <div className="flex flex-wrap items-center justify-between gap-2 rounded-2xl bg-[var(--app-status-warning-surface)] px-3.5 py-3 text-xs text-app-warning">
            <span className="min-w-40 flex-1 wrap-anywhere">
              {t(m.freeUpMemoryStillRunningNotice, { names, count })}
            </span>
            <Button
              disabled={pending || rechecking}
              data-voice-risk="never"
              size="compact"
              onClick={() => setConfirmForce(true)}
            >
              {t(m.freeUpMemoryForceCloseEllipsis)}
            </Button>
          </div>
        ) : null}
        <section aria-label={t(m.freeUpMemoryAppsHeading)}>
          <div className="mb-2 flex flex-wrap items-center justify-between gap-1 text-xs text-muted-foreground">
            <h3 className="font-medium">{t(m.freeUpMemoryAppsHeading)}</h3>
            {!need && !legacy ? (
              <span className="tabular-nums" aria-live="polite">
                {t(m.freeUpMemorySelectedSummary, {
                  selected: formatGigabytes(selectedBytes, t),
                })}
              </span>
            ) : null}
          </div>
          <div className="divide-y divide-border/50 overflow-hidden rounded-2xl bg-muted/35">
            {outcomes.map(({ app, status }) => (
              <AppRow
                key={app.key}
                app={app}
                checked={false}
                disabled
                status={status}
              />
            ))}
            {apps.map((app) => (
              <AppRow
                key={app.key}
                app={app}
                checked={!legacy && app.canClose && selection.has(app.key)}
                disabled={pending || rechecking || stale}
                onToggle={legacy || ready ? undefined : () => toggle(app.key)}
              />
            ))}
            {!apps.length && !outcomes.length ? (
              <p className="px-3.5 py-3 text-sm text-muted-foreground">
                {t(m.freeUpMemoryEmpty)}
              </p>
            ) : null}
          </div>
        </section>
      </div>
    </ModalDialog>
  );
}
