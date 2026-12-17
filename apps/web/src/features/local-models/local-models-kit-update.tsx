import {
  Alert02Icon,
  AlertCircleIcon,
  ArrowUp02Icon,
  RefreshIcon,
  Tick02Icon,
} from "@hugeicons/core-free-icons";
import type { components } from "@linger/wire-contracts/teamhub-public/types";
import {
  queryOptions,
  useMutation,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import { type ReactNode, useState } from "react";

import { Button } from "@/components/ui/button";
import { FormFeedback } from "@/components/ui/form-feedback";
import { Icon } from "@/components/ui/icon";
import { Spinner } from "@/components/ui/spinner";
import { teamHubData } from "@/features/teamhub/teamhub-api";
import type { TeamHubClient } from "@/features/teamhub/teamhub-client";
import { TeamHubError } from "@/features/teamhub/teamhub-error";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import type { Translate } from "@/i18n/language";
import type { Message } from "@/i18n/messages";
import { useTranslation } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";
import { formatBytes } from "@/lib/format-bytes";

import { localModelsMessages as m } from "./local-models.messages";
import {
  invalidateOfflineComputer,
  localModelsQueryKey,
  type LocalModelsView,
} from "./local-models-queries";

type Schemas = components["schemas"];
export type LocalModelsKitUpdateView = Schemas["LocalModelsKitUpdateView"];
export type LocalModelsKitUpdateStatus = Schemas["LocalModelsKitUpdateStatus"];
export type LocalModelsKitUpdateActionRequest =
  Schemas["LocalModelsKitUpdateActionRequest"];
export type LocalModelsKitUpdateActionResponse =
  Schemas["LocalModelsKitUpdateActionResponse"];

const kitUpdatePath =
  "/v0/tenants/{tenantId}/local-computers/{computerId}/local-models/kit-update";
const kitUpdateActionsPath =
  "/v0/tenants/{tenantId}/local-computers/{computerId}/local-models/kit-update/actions";

const BUSY_STATES = new Set<LocalModelsKitUpdateStatus["state"]>([
  "checking",
  "downloading",
  "verifying",
  "waiting_for_jobs",
  "activating",
]);

const TRANSFER_STATES = new Set<LocalModelsKitUpdateStatus["state"]>([
  "downloading",
  "verifying",
  "waiting_for_jobs",
  "activating",
]);

const QUIET_STATES = new Set<LocalModelsKitUpdateStatus["state"]>([
  "idle",
  "checking",
  "up_to_date",
  "disabled",
]);

const kitActionRefusals: Record<
  Schemas["LocalModelsKitErrorCode"],
  Message<string>
> = {
  LOCAL_COMPUTER_OFFLINE: m.kitRefusalOffline,
  LOCAL_MODELS_KIT_ACTION_FAILED: m.kitRefusalFailed,
  LOCAL_MODELS_KIT_ACTION_FORBIDDEN: m.kitRefusalForbidden,
  LOCAL_MODELS_KIT_ACTION_UNCONFIRMED: m.kitRefusalUnconfirmed,
  LOCAL_MODELS_KIT_NO_ROLLBACK_TARGET: m.kitRefusalNoRollbackTarget,
  LOCAL_MODELS_KIT_SERVICE_UNAVAILABLE: m.kitRefusalServiceUnavailable,
  LOCAL_MODELS_KIT_UNSUPPORTED: m.kitRefusalUnsupported,
  LOCAL_MODELS_KIT_UPDATE_DISABLED: m.kitRefusalDisabled,
  LOCAL_MODELS_KIT_UPDATE_IN_PROGRESS: m.kitRefusalInProgress,
};

const INTERNAL_HOST_NAMES = new Set([
  "localhost",
  "metadata.google.internal",
  "metadata.goog",
  "instance-data.ec2.internal",
]);

const INTERNAL_HOST_SUFFIXES = [
  ".localhost",
  ".local",
  ".lan",
  ".internal",
  ".intranet",
  ".corp",
  ".home.arpa",
  ".localdomain",
  ".localnet",
  ".private",
] as const;

/**
 * Nested under `localModelsQueryKey(tenantId, computerId)` so existing
 * `local-models` and `computers` SSE invalidation hints refresh kit update
 * status without adding code to the initial app bundle.
 */
function localModelsKitUpdateQueryKey(tenantId: string, computerId: string) {
  return [...localModelsQueryKey(tenantId, computerId), "kit-update"] as const;
}

function localModelsKitUpdateQueryOptions(
  client: TeamHubClient,
  tenantId: string,
  computerId: string,
) {
  return queryOptions({
    queryFn: ({ signal }) =>
      teamHubData(
        client.api.GET(kitUpdatePath, {
          params: { path: { computerId, tenantId } },
          signal,
        }),
      ),
    queryKey: localModelsKitUpdateQueryKey(tenantId, computerId),
    refetchOnMount: "always",
    refetchOnWindowFocus: true,
    retry: false,
  });
}

function kitActionErrorCopy(code: string | undefined, t: Translate): string {
  if (code === "LOCAL_COMPUTER_NOT_FOUND") {
    return t(m.refusalComputerNotFound);
  }
  return t(
    code && Object.hasOwn(kitActionRefusals, code)
      ? kitActionRefusals[code as keyof typeof kitActionRefusals]
      : m.somethingWentWrong,
  );
}

function selectReleaseNotes(
  notes: Record<string, string[]> | undefined,
  language: string,
): readonly string[] {
  if (!notes) return [];
  const exact = notes[language];
  if (exact && exact.length > 0) return exact;
  const baseLang = language.split("-")[0];
  if (baseLang) {
    for (const [locale, bullets] of Object.entries(notes)) {
      if (
        (locale === baseLang || locale.startsWith(`${baseLang}-`)) &&
        bullets.length > 0
      ) {
        return bullets;
      }
    }
  }
  const english = notes.en ?? notes["en-US"];
  if (english && english.length > 0) return english;
  for (const bullets of Object.values(notes)) {
    if (bullets.length > 0) return bullets;
  }
  return [];
}

/**
 * Defense-in-depth UI link guard for external release notes links already
 * validated by Daemon and TeamHub: requires a public-looking HTTPS DNS host
 * with no credentials, query string, fragment, or raw IP literal.
 */
function safeHttpsUrl(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim();
  if (
    !trimmed ||
    trimmed.length > 512 ||
    trimmed.includes("?") ||
    trimmed.includes("#")
  ) {
    return undefined;
  }
  try {
    const parsed = new URL(trimmed);
    if (
      parsed.protocol !== "https:" ||
      parsed.username ||
      parsed.password ||
      parsed.search ||
      parsed.hash
    ) {
      return undefined;
    }
    const host = parsed.hostname.toLowerCase().replace(/\.+$/, "");
    const lastLabel = host.split(".").at(-1) ?? "";
    if (
      !host ||
      !host.includes(".") ||
      host.startsWith("[") ||
      INTERNAL_HOST_NAMES.has(host) ||
      INTERNAL_HOST_SUFFIXES.some((suffix) => host.endsWith(suffix)) ||
      /^\d+$/.test(lastLabel) ||
      /^0x[0-9a-f]+$/.test(lastLabel)
    ) {
      return undefined;
    }
    return parsed.toString();
  } catch {
    return undefined;
  }
}

function formatVersionNumber(raw: string): string {
  return raw.trim().replace(/^v/i, "");
}

function failedRetryRequiresForceApply(
  status: LocalModelsKitUpdateStatus,
): boolean {
  return (
    status.error_code === "smoke_test_failed" ||
    status.error_code === "unpack_verify_failed" ||
    status.error_code === "kit_migrate_failed" ||
    status.auto_update_skip_reason === "failure_suppressed"
  );
}

function isAutoUpdatedNotice(status: LocalModelsKitUpdateStatus): boolean {
  return (
    status.auto_updated === true &&
    (status.state === "up_to_date" || status.state === "idle")
  );
}

function firstReleaseNoteOrFallback(
  notes: readonly string[],
  fallback: string,
): string {
  const firstNote = notes[0]?.replace(/^[\s•*-]+/u, "").trim();
  return firstNote || fallback;
}

type TrackedKitAction = "apply" | "check" | "rollback";

function useLocalModelsKitDetails(tenantId: string, computerId: string) {
  const { client } = useTeamHubRuntime();
  const queryClient = useQueryClient();
  const query = useQuery(
    localModelsKitUpdateQueryOptions(client, tenantId, computerId),
  );
  const [checked, setChecked] = useState(false);
  // The Computer accepts check, apply, and rollback immediately and executes
  // asynchronously, so the UI keeps the action pending until a snapshot newer
  // than the one it was sent against arrives.
  const [sentFrom, setSentFrom] = useState<{
    action: TrackedKitAction;
    observedAt?: string;
  }>();

  const action = useMutation<
    LocalModelsKitUpdateActionResponse,
    Error,
    LocalModelsKitUpdateActionRequest
  >({
    mutationFn: (body) =>
      teamHubData(
        client.api.POST(kitUpdateActionsPath, {
          body,
          params: { path: { computerId, tenantId } },
        }),
      ),
    onError: (error) => {
      if (
        error instanceof TeamHubError &&
        error.code === "LOCAL_COMPUTER_OFFLINE"
      ) {
        return invalidateOfflineComputer(queryClient, tenantId, computerId);
      }
      return undefined;
    },
    onSuccess: (response) => {
      if (response.action === "set_auto_update" && response.status) {
        queryClient.setQueryData<LocalModelsKitUpdateView>(
          localModelsKitUpdateQueryKey(tenantId, computerId),
          (previous) =>
            previous
              ? { ...previous, status: response.status, supported: true }
              : previous,
        );
      }
      return queryClient.invalidateQueries({
        queryKey: localModelsKitUpdateQueryKey(tenantId, computerId),
      });
    },
  });

  const kitView = query.data;
  const status = kitView?.status;
  const pendingAction = action.isPending ? action.variables?.action : undefined;
  const awaitingSnapshot =
    sentFrom !== undefined && kitView?.observed_at === sentFrom.observedAt;
  const isTransferring = Boolean(status && TRANSFER_STATES.has(status.state));
  const isBusy = Boolean(status && BUSY_STATES.has(status.state));
  const checking =
    pendingAction === "check" ||
    status?.state === "checking" ||
    (sentFrom?.action === "check" && awaitingSnapshot);
  const updating =
    pendingAction === "apply" ||
    isTransferring ||
    (sentFrom?.action === "apply" && awaitingSnapshot);
  const rollingBack =
    pendingAction === "rollback" ||
    (sentFrom?.action === "rollback" && awaitingSnapshot);
  const isActionPending =
    action.isPending || isBusy || checking || updating || rollingBack;

  function triggerAction(
    body: LocalModelsKitUpdateActionRequest,
    tracked?: TrackedKitAction,
  ) {
    action.mutate(body, {
      onSuccess: () => {
        if (tracked === "check") setChecked(true);
        if (tracked) {
          setSentFrom({ action: tracked, observedAt: kitView?.observed_at });
        }
      },
    });
  }

  return {
    action,
    checked,
    checking,
    errorCode:
      action.isError && action.error instanceof TeamHubError
        ? action.error.code
        : undefined,
    isActionPending,
    isTransferring,
    kitView,
    rollingBack,
    status,
    triggerAction,
    updating,
  };
}

function StatusRow({
  body,
  icon,
  meta,
  role,
  title,
}: {
  body?: ReactNode;
  icon: ReactNode;
  meta?: ReactNode;
  role?: "status";
  title: ReactNode;
}) {
  return (
    <div className="flex items-start gap-2.5">
      {icon}
      <div className="min-w-0 flex-1 space-y-0.5">
        <div className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
          <p
            className="text-sm font-medium tracking-[-0.01em] text-foreground"
            role={role}
          >
            {title}
          </p>
          {meta}
        </div>
        {body ? (
          <p className="text-xs leading-relaxed text-muted-foreground">
            {body}
          </p>
        ) : null}
      </div>
    </div>
  );
}

function KitRuntimeStatusSummary({
  checked,
  checking,
  isAutoRollback,
  notes,
  showAutoUpdatedNotice,
  status,
  t,
}: {
  checked: boolean;
  checking: boolean;
  isAutoRollback: boolean;
  notes: readonly string[];
  showAutoUpdatedNotice: boolean;
  status: LocalModelsKitUpdateStatus;
  t: Translate;
}) {
  const currentVersion = status.current_version
    ? t(m.kitAutoUpdateVersion, {
        version: formatVersionNumber(status.current_version),
      })
    : undefined;

  if (showAutoUpdatedNotice) {
    const prevVersion =
      status.previous_version &&
      formatVersionNumber(status.previous_version) !==
        formatVersionNumber(status.current_version ?? "")
        ? formatVersionNumber(status.previous_version)
        : undefined;
    return (
      <StatusRow
        body={firstReleaseNoteOrFallback(
          notes,
          t(m.kitUpdateAutoUpdatedBodyFallback),
        )}
        icon={
          <Icon
            className="mt-0.5 shrink-0 text-app-success"
            icon={Tick02Icon}
            size={16}
          />
        }
        meta={
          prevVersion ? (
            <span className="text-xs tabular-nums text-muted-foreground">
              {t(m.kitUpdateAutoUpdatedFrom, { previousVersion: prevVersion })}
            </span>
          ) : null
        }
        title={
          status.current_version
            ? t(m.kitUpdateAutoUpdatedTitle, {
                version: formatVersionNumber(status.current_version),
              })
            : t(m.kitUpdateAutoUpdatedTitleGeneric)
        }
      />
    );
  }

  switch (status.state) {
    case "available": {
      const totalBytes = status.download_bytes ?? 0;
      return (
        <StatusRow
          body={firstReleaseNoteOrFallback(
            notes,
            t(m.kitUpdateAvailableSummaryFallback),
          )}
          icon={
            <Icon
              className="mt-0.5 shrink-0 text-foreground/70"
              icon={ArrowUp02Icon}
              size={16}
            />
          }
          meta={
            <>
              {totalBytes > 0 ? (
                <span className="text-xs tabular-nums text-muted-foreground">
                  {formatBytes(totalBytes)}
                </span>
              ) : null}
              {currentVersion ? (
                <span className="text-xs tabular-nums text-muted-foreground/80">
                  · {currentVersion}
                </span>
              ) : null}
            </>
          }
          title={
            status.available_version
              ? t(m.kitStateAvailable, {
                  version: formatVersionNumber(status.available_version),
                })
              : t(m.kitStateAvailableGeneric)
          }
        />
      );
    }
    case "incompatible":
      return (
        <StatusRow
          body={
            status.min_linger_version
              ? t(m.kitUpdateIncompatibleBody, {
                  minVersion: formatVersionNumber(status.min_linger_version),
                })
              : t(m.kitUpdateIncompatibleBodyGeneric)
          }
          icon={
            <Icon
              className="mt-0.5 shrink-0 text-app-warning"
              icon={Alert02Icon}
              size={16}
            />
          }
          meta={
            currentVersion ? (
              <span className="text-xs tabular-nums text-muted-foreground">
                {currentVersion}
              </span>
            ) : null
          }
          title={t(m.kitUpdateIncompatibleTitle)}
        />
      );
    case "downloading": {
      const totalBytes = status.download_bytes ?? 0;
      const downloadedBytes = status.downloaded_bytes ?? 0;
      const speedBps = status.speed_bps ?? 0;
      const progressPct =
        totalBytes > 0
          ? Math.min(
              100,
              Math.max(0, Math.round((downloadedBytes / totalBytes) * 100)),
            )
          : undefined;
      return (
        <div className="flex items-start gap-2.5">
          <span className="mt-0.5 flex size-4 shrink-0 items-center justify-center">
            <Spinner size={14} />
          </span>
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-baseline justify-between gap-x-2 gap-y-0.5">
              <p className="text-sm font-medium tracking-[-0.01em] text-foreground">
                {t(m.kitUpdateDownloadingTitle)}
              </p>
              <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs tabular-nums text-muted-foreground">
                {totalBytes > 0 ? (
                  <span>
                    {t(m.kitUpdateDownloadProgress, {
                      downloaded: formatBytes(downloadedBytes),
                      total: formatBytes(totalBytes),
                    })}
                  </span>
                ) : null}
                {progressPct !== undefined ? (
                  <span className="font-medium text-foreground/80">
                    {t(m.percent, { percent: String(progressPct) })}
                  </span>
                ) : null}
                {speedBps > 0 ? (
                  <span>{t(m.perSecond, { size: formatBytes(speedBps) })}</span>
                ) : null}
              </div>
            </div>
            {progressPct !== undefined ? (
              <div
                aria-valuemax={100}
                aria-valuemin={0}
                aria-valuenow={progressPct}
                className="mt-2 h-1 w-full overflow-hidden rounded-full bg-border/80"
                role="progressbar"
              >
                <div
                  className="h-full w-full origin-left rounded-full bg-primary transition-transform duration-300 motion-reduce:transition-none"
                  style={{ transform: `scaleX(${progressPct / 100})` }}
                />
              </div>
            ) : null}
          </div>
        </div>
      );
    }
    case "verifying":
    case "waiting_for_jobs":
    case "activating":
      return (
        <StatusRow
          body={t(
            status.state === "verifying"
              ? m.kitUpdateVerifyingBody
              : status.state === "waiting_for_jobs"
                ? m.kitUpdateWaitingForJobsBody
                : m.kitUpdateActivatingBody,
          )}
          icon={
            <span className="mt-0.5 flex size-4 shrink-0 items-center justify-center">
              <Spinner size={14} />
            </span>
          }
          role="status"
          title={t(
            status.state === "verifying"
              ? m.kitUpdateVerifyingTitle
              : status.state === "waiting_for_jobs"
                ? m.kitUpdateWaitingForJobsTitle
                : m.kitUpdateActivatingTitle,
          )}
        />
      );
    case "rolled_back":
      return (
        <StatusRow
          body={
            isAutoRollback
              ? status.error_message || t(m.kitUpdateRolledBackBody)
              : status.rolled_back_from
                ? t(m.kitUpdateManualRolledBackBody, {
                    from: formatVersionNumber(status.rolled_back_from),
                  })
                : t(m.kitUpdateManualRolledBackBodyGeneric)
          }
          icon={
            <Icon
              className={cn(
                "mt-0.5 shrink-0",
                isAutoRollback ? "text-app-warning" : "text-foreground/70",
              )}
              icon={isAutoRollback ? Alert02Icon : ArrowUp02Icon}
              size={16}
            />
          }
          title={
            status.rolled_back_from && status.rolled_back_to
              ? t(
                  isAutoRollback
                    ? m.kitUpdateRolledBackTitle
                    : m.kitUpdateManualRolledBackTitle,
                  {
                    from: formatVersionNumber(status.rolled_back_from),
                    to: formatVersionNumber(status.rolled_back_to),
                  },
                )
              : t(
                  isAutoRollback
                    ? m.kitUpdateRolledBackTitleGeneric
                    : m.kitUpdateManualRolledBackTitleGeneric,
                )
          }
        />
      );
    case "failed":
      return (
        <StatusRow
          body={status.error_message || t(m.kitUpdateFailedBody)}
          icon={
            <Icon
              className="mt-0.5 shrink-0 text-destructive"
              icon={AlertCircleIcon}
              size={16}
            />
          }
          meta={
            currentVersion ? (
              <span className="text-xs tabular-nums text-muted-foreground">
                {currentVersion}
              </span>
            ) : null
          }
          title={t(m.kitUpdateFailedTitle)}
        />
      );
    case "checking":
    case "disabled":
    case "idle":
    case "up_to_date": {
      const quietLabel = checking
        ? t(m.kitStateChecking)
        : status.state === "disabled"
          ? t(m.kitStateDisabled)
          : status.state === "up_to_date" || checked
            ? t(m.kitStateUpToDate)
            : t(m.kitStateIdle);
      return (
        <div className="flex min-h-6 items-center justify-between gap-3 text-sm">
          <div className="flex min-w-0 items-center gap-3">
            <span className="w-28 shrink-0 text-xs font-medium text-muted-foreground">
              {t(m.kitRuntimeVersionLabel)}
            </span>
            <span className="min-w-0 truncate tabular-nums text-foreground">
              {currentVersion ?? "—"}
            </span>
          </div>
          <span
            className="shrink-0 text-xs text-muted-foreground"
            role={checked && !checking ? "status" : undefined}
          >
            {quietLabel}
          </span>
        </div>
      );
    }
  }
}

/**
 * Consolidated local runtime version, recent sync status, automatic-update
 * preference, release notes, and manual update/rollback controls rendered
 * inside `AdvancedDialog` (Settings › Models › Details).
 *
 * Gracefully hides the auto-update switch when connected to an older Daemon
 * that does not report `auto_update_enabled`.
 */
export function LocalModelsKitDetailsSection({
  tenantId,
  view,
}: {
  tenantId: string;
  view: LocalModelsView;
}) {
  const translation = useTranslation();
  const t = translation.t;
  const {
    action,
    checked,
    checking,
    errorCode,
    isActionPending,
    isTransferring,
    kitView,
    rollingBack,
    status,
    triggerAction,
    updating,
  } = useLocalModelsKitDetails(tenantId, view.computer.computer_id);

  if (!kitView?.supported || !status) return null;
  const canAct =
    kitView.viewer_is_owner && kitView.online && status.state !== "disabled";
  if (!canAct && !status.current_version) return null;

  const showAutoUpdatedNotice = isAutoUpdatedNotice(status);
  const isAutoRollback =
    status.state === "rolled_back" && Boolean(status.error_code);
  const isWarning = status.state === "incompatible" || isAutoRollback;
  const isFailure = status.state === "failed";
  const showAutoUpdateToggle =
    canAct && status.auto_update_enabled !== undefined;
  const autoUpdateEnabled = status.auto_update_enabled === true;
  const envForced = status.auto_update_env_forced === true;
  const releaseNotesUrl = safeHttpsUrl(status.release_notes_url);
  const notes = selectReleaseNotes(status.release_notes, translation.language);
  const showSkipNotice =
    autoUpdateEnabled &&
    (status.auto_update_skip_reason === "retry_backoff" ||
      status.auto_update_skip_reason === "failure_suppressed");

  const footerHint = status.rollback_available
    ? status.previous_version
      ? t(m.kitAutoUpdateRollbackHint, {
          version: formatVersionNumber(status.previous_version),
        })
      : t(m.kitAutoUpdateRollbackHintGeneric)
    : canAct && status.auto_update_enabled === false
      ? t(m.kitAutoUpdateManualHint)
      : null;

  const showRetry = canAct && (isAutoRollback || status.state === "failed");
  const retryUsesForceApply =
    isAutoRollback || failedRetryRequiresForceApply(status);
  const retrying = showRetry && (retryUsesForceApply ? updating : checking);
  const showPrimaryUpdate =
    canAct &&
    !showRetry &&
    (status.state === "available" || (updating && !isTransferring));
  const showCheck =
    canAct && !showPrimaryUpdate && !showRetry && !isTransferring;
  const showRollback = canAct && status.rollback_available === true;
  const showFooter =
    Boolean(footerHint) ||
    Boolean(releaseNotesUrl) ||
    showPrimaryUpdate ||
    showRetry ||
    showCheck ||
    showRollback;

  return (
    <section
      data-kit-details-section=""
      data-kit-details-state={
        showAutoUpdatedNotice ? "auto_updated" : status.state
      }
    >
      <h3 className="mb-2 text-xs font-medium text-muted-foreground">
        {t(m.kitAutoUpdateSectionTitle)}
      </h3>
      <div className="divide-y divide-border/50 overflow-hidden rounded-2xl bg-muted/35">
        <div
          className={cn(
            "px-3.5 py-2.5",
            isFailure && "bg-[var(--app-status-danger-surface)]/70",
            isWarning && "bg-[var(--app-status-warning-surface)]/70",
          )}
        >
          <KitRuntimeStatusSummary
            checked={checked}
            checking={checking}
            isAutoRollback={isAutoRollback}
            notes={notes}
            showAutoUpdatedNotice={showAutoUpdatedNotice}
            status={status}
            t={t}
          />
          {showSkipNotice ? (
            <p
              className={cn(
                "mt-1.5 text-xs leading-relaxed text-app-warning",
                (showAutoUpdatedNotice || !QUIET_STATES.has(status.state)) &&
                  "pl-6.5",
              )}
            >
              {t(
                status.auto_update_skip_reason === "retry_backoff"
                  ? m.kitAutoUpdateSkipBackoff
                  : m.kitAutoUpdateSkipSuppressed,
              )}
            </p>
          ) : null}
        </div>

        {showAutoUpdateToggle ? (
          <label
            className={cn(
              "flex items-center gap-3.5 px-3.5 py-3 transition-colors duration-150 motion-reduce:transition-none",
              envForced || isActionPending
                ? "cursor-default"
                : "cursor-pointer hover:bg-muted/50",
            )}
          >
            <span className="min-w-0 flex-1 text-left">
              <span className="block text-sm font-medium text-foreground">
                {t(m.kitAutoUpdateTitle)}
              </span>
              <span className="mt-0.5 block text-xs leading-relaxed text-muted-foreground">
                {t(m.kitAutoUpdatePrivacyNote)}
              </span>
              {envForced ? (
                <span className="mt-1 block text-xs text-muted-foreground/80">
                  {t(m.kitAutoUpdateEnvForcedNote)}
                </span>
              ) : null}
            </span>
            <input
              aria-label={t(m.kitAutoUpdateTitle)}
              checked={autoUpdateEnabled}
              className="agent-connector-switch shrink-0"
              disabled={isActionPending || envForced}
              onChange={(event) =>
                triggerAction({
                  action: "set_auto_update",
                  auto_update_enabled: event.target.checked,
                })
              }
              role="switch"
              type="checkbox"
            />
          </label>
        ) : null}

        {showFooter ? (
          <div className="space-y-2 px-3.5 py-2.5">
            {footerHint ? (
              <p className="text-xs leading-relaxed text-muted-foreground">
                {footerHint}
              </p>
            ) : null}
            <div className="flex flex-wrap items-center justify-end gap-1.5">
              {releaseNotesUrl ? (
                <a
                  className="rounded-md px-2 py-1 text-xs font-medium text-muted-foreground transition-colors hover:text-foreground"
                  href={releaseNotesUrl}
                  rel="noopener noreferrer"
                  target="_blank"
                >
                  {t(m.kitUpdateActionReleaseNotes)}
                </a>
              ) : null}

              {showRollback ? (
                <Button
                  disabled={isActionPending}
                  loading={rollingBack}
                  onClick={() =>
                    triggerAction({ action: "rollback" }, "rollback")
                  }
                  size="compact"
                  tone="subtle"
                >
                  {rollingBack
                    ? t(m.kitUpdateActionRollingBack)
                    : t(m.kitUpdateActionRollback)}
                </Button>
              ) : null}

              {showPrimaryUpdate ? (
                <Button
                  disabled={isActionPending}
                  loading={updating}
                  onClick={() => triggerAction({ action: "apply" }, "apply")}
                  size="compact"
                  tone="primary"
                >
                  {updating
                    ? t(m.kitUpdateActionUpdating)
                    : t(m.kitUpdateActionUpdate)}
                </Button>
              ) : null}

              {showRetry ? (
                <Button
                  disabled={isActionPending}
                  loading={retrying}
                  onClick={() =>
                    triggerAction(
                      retryUsesForceApply
                        ? { action: "apply", force_retry: true }
                        : { action: "check" },
                      retryUsesForceApply ? "apply" : "check",
                    )
                  }
                  size="compact"
                  tone="subtle"
                >
                  {t(m.kitUpdateActionRetry)}
                </Button>
              ) : null}

              {showCheck ? (
                <Button
                  disabled={isActionPending}
                  loading={checking}
                  onClick={() => triggerAction({ action: "check" }, "check")}
                  size="compact"
                  tone="subtle"
                >
                  {checking ? null : <Icon icon={RefreshIcon} size={14} />}
                  {checking
                    ? t(m.kitUpdateActionChecking)
                    : t(m.kitUpdateActionCheck)}
                </Button>
              ) : null}
            </div>
          </div>
        ) : null}

        {action.isError ? (
          <div className="px-3.5 py-2.5">
            <FormFeedback tone="danger">
              {kitActionErrorCopy(errorCode, t)}
            </FormFeedback>
          </div>
        ) : null}
      </div>
    </section>
  );
}
