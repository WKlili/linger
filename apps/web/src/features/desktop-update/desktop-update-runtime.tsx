import "./desktop-update.css";

import { Cancel01Icon } from "@hugeicons/core-free-icons";
import {
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";

import { Icon } from "@/components/ui/icon";
import {
  type DesktopChangelogEntry,
  type DesktopChangelogFeed,
  type DesktopShellUpdateHost,
  type DesktopUpdateState,
  type DesktopVersionInfo,
  normalizeVersion,
} from "@/features/auth/desktop-update";
import { useT } from "@/i18n/use-translation";

import {
  DesktopUpdateOrb,
  type DesktopUpdateOrbKind,
} from "./desktop-update-orb";
import { registerDesktopUpdatePanelOpener } from "./desktop-update-panel-trigger";
import { desktopUpdateMessages as m } from "./desktop-update.messages";
import { useManualUpdateCheck } from "./use-manual-update-check";

const LazyDesktopUpdateSheet = lazy(() =>
  import("./desktop-update-sheet").then((mod) => ({
    default: mod.DesktopUpdateSheet,
  })),
);

const COMPLETED_TOAST_AUTO_DISMISS_MS = 8_000;
const UP_TO_DATE_TOAST_AUTO_DISMISS_MS = 4_000;

function readDesktopHost(): DesktopShellUpdateHost | undefined {
  return typeof window === "undefined"
    ? undefined
    : (window as { lingerDesktop?: DesktopShellUpdateHost }).lingerDesktop;
}

function findReleaseEntry(
  feed: DesktopChangelogFeed | null | undefined,
  version: string,
): DesktopChangelogEntry | null {
  if (!feed?.releases?.length || !version) return null;
  const target = normalizeVersion(version);
  return (
    feed.releases.find((entry) => normalizeVersion(entry.version) === target) ??
    null
  );
}

/**
 * Portaled top-center porcelain status capsule with independent hover/focus
 * pause flags. Unmounting the component resets both flags cleanly.
 */
function UpdateStatusToast({
  actionLabel,
  autoDismissMs,
  closeLabel,
  label,
  onAction,
  onDismiss,
  testId,
}: {
  readonly actionLabel?: string;
  readonly autoDismissMs: number;
  readonly closeLabel: string;
  readonly label: string;
  readonly onAction?: () => void;
  readonly onDismiss: () => void;
  readonly testId: string;
}) {
  const [hovered, setHovered] = useState(false);
  const [focused, setFocused] = useState(false);
  const [pageVisible, setPageVisible] = useState(
    () =>
      typeof document === "undefined" || document.visibilityState === "visible",
  );

  useEffect(() => {
    if (typeof document === "undefined") return;
    const syncVisibility = () => {
      setPageVisible(document.visibilityState === "visible");
    };
    syncVisibility();
    document.addEventListener("visibilitychange", syncVisibility);
    return () => {
      document.removeEventListener("visibilitychange", syncVisibility);
    };
  }, []);

  useEffect(() => {
    if (hovered || focused || !pageVisible) return;
    const timer = window.setTimeout(onDismiss, autoDismissMs);
    return () => {
      window.clearTimeout(timer);
    };
  }, [autoDismissMs, focused, hovered, onDismiss, pageVisible]);

  const toastNode = (
    <div
      className="linger-upd-toast"
      data-testid={testId}
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget)) {
          setFocused(false);
        }
      }}
      onFocus={() => setFocused(true)}
      onMouseEnter={() => setHovered(true)}
      onMouseLeave={() => setHovered(false)}
      role="status"
    >
      <span aria-hidden="true" className="linger-upd-toast-dot" />
      <span className="linger-upd-toast-label">{label}</span>
      {actionLabel && onAction ? (
        <button
          className="linger-upd-toast-action"
          onClick={onAction}
          type="button"
        >
          {actionLabel}
        </button>
      ) : null}
      <button
        aria-label={closeLabel}
        className="linger-upd-toast-close"
        data-voice-close
        onClick={onDismiss}
        type="button"
      >
        <Icon icon={Cancel01Icon} size={11} />
      </button>
    </div>
  );

  return typeof document !== "undefined"
    ? createPortal(toastNode, document.body)
    : toastNode;
}

/**
 * Lazy-loaded v12 desktop update controller. Renders the 28×28 porcelain orb
 * above the bottom-left avatar only when an update is downloading, ready,
 * available, waiting, installing, failed, or rolled back, and hosts the
 * lazy-loaded centered macOS Software Update sheet on demand.
 */
export function DesktopUpdateRuntime() {
  const t = useT();
  const [host] = useState(readDesktopHost);
  const api = host?.update;
  const [state, setState] = useState<DesktopUpdateState>();
  const [info, setInfo] = useState<Partial<DesktopVersionInfo>>();
  const [open, setOpen] = useState(false);
  const [openCount, setOpenCount] = useState(0);
  const [dismissedCompletedVersion, setDismissedCompletedVersion] = useState<
    string | null
  >(null);
  const [justUpdatedVersion, setJustUpdatedVersion] = useState<string | null>(
    null,
  );
  const [changelogResult, setChangelogResult] = useState<{
    readonly key: string;
    readonly attempt: number;
    readonly matched: boolean;
    readonly feed: DesktopChangelogFeed | null;
  } | null>(null);

  const stateRef = useRef<DesktopUpdateState | undefined>(undefined);
  const currentVersionRef = useRef(host?.version ?? "");
  const rollbackNoticeRef =
    useRef<DesktopVersionInfo["rollbackNotice"]>(undefined);

  const currentVersion = info?.appVersion ?? host?.version ?? "";
  const rollbackNotice = info?.rollbackNotice;
  const completedUpdate = info?.completedUpdate;

  useEffect(() => {
    currentVersionRef.current = currentVersion;
  }, [currentVersion]);

  useEffect(() => {
    rollbackNoticeRef.current = rollbackNotice;
  }, [rollbackNotice]);

  const activeCompletedUpdate =
    completedUpdate &&
    info?.lastSeenChangelogVersion !== completedUpdate.version &&
    dismissedCompletedVersion !== completedUpdate.version
      ? completedUpdate
      : undefined;

  const acknowledgeCompletedUpdate = useCallback(
    (version: string) => {
      setDismissedCompletedVersion(version);
      setInfo((prev) =>
        prev
          ? {
              ...prev,
              lastSeenChangelogVersion: version,
              completedUpdate:
                prev.completedUpdate?.version === version
                  ? undefined
                  : prev.completedUpdate,
            }
          : prev,
      );
      void api?.markChangelogSeen?.(version).catch(() => undefined);
    },
    [api],
  );

  const openPanel = useCallback(() => {
    setOpen(true);
    setOpenCount((count) => count + 1);
  }, []);

  const handleBeforeManualCheck = useCallback(() => {
    if (activeCompletedUpdate) {
      acknowledgeCompletedUpdate(activeCompletedUpdate.version);
    }
  }, [acknowledgeCompletedUpdate, activeCompletedUpdate]);

  const {
    upToDateToast,
    dismissUpToDateToast,
    handleStateChange,
    triggerMenuAction,
  } = useManualUpdateCheck({
    api,
    stateRef,
    currentVersionRef,
    rollbackNoticeRef,
    onBeforeManualCheck: handleBeforeManualCheck,
    onOpenPanel: openPanel,
  });

  const openPanelAndClearToast = useCallback(() => {
    dismissUpToDateToast();
    openPanel();
  }, [dismissUpToDateToast, openPanel]);

  useEffect(() => {
    if (!api) return;
    let active = true;
    const refreshInfo = () => {
      void api
        .getInfo?.()
        .then((next) => {
          if (!active || !next) return;
          setInfo(next);
          if (next.appVersion) currentVersionRef.current = next.appVersion;
          rollbackNoticeRef.current = next.rollbackNotice;
        })
        .catch(() => undefined);
    };
    void api
      .getState()
      .then((next) => {
        if (!active) return;
        stateRef.current = next;
        setState(next);
      })
      .catch(() => undefined);
    refreshInfo();
    const off = api.onState((next) => {
      stateRef.current = next;
      setState(next);
      if (next.kind === "idle" || next.kind === "failed") {
        refreshInfo();
      }
      handleStateChange(next);
    });
    return () => {
      active = false;
      off();
    };
  }, [api, handleStateChange]);

  useEffect(() => {
    if (!api) return;
    return registerDesktopUpdatePanelOpener(triggerMenuAction);
  }, [api, triggerMenuAction]);

  const orbKind = useMemo<DesktopUpdateOrbKind | null>(() => {
    if (state) {
      if (
        state.kind === "failed" ||
        state.kind === "installing" ||
        state.kind === "ready" ||
        state.kind === "waiting" ||
        state.kind === "downloading" ||
        state.kind === "available"
      ) {
        return state.kind;
      }
    }
    if (rollbackNotice) return "rollback";
    return null;
  }, [rollbackNotice, state]);

  const targetVersion = useMemo(() => {
    if (
      state &&
      (state.kind === "downloading" ||
        state.kind === "ready" ||
        state.kind === "waiting" ||
        state.kind === "installing" ||
        state.kind === "available")
    ) {
      return state.version;
    }
    if (rollbackNotice?.fromVersion) return rollbackNotice.fromVersion;
    return currentVersion;
  }, [currentVersion, rollbackNotice, state]);

  const cacheKey = normalizeVersion(targetVersion);
  const hasSettledChangelog =
    changelogResult !== null &&
    changelogResult.key === cacheKey &&
    (changelogResult.matched || changelogResult.attempt === openCount);

  useEffect(() => {
    if (!open || !api?.getChangelog || hasSettledChangelog) return;
    let active = true;
    void api
      .getChangelog()
      .then((feed) => {
        if (!active) return;
        const normalizedFeed = feed ?? null;
        setChangelogResult({
          key: cacheKey,
          attempt: openCount,
          matched: findReleaseEntry(normalizedFeed, cacheKey) !== null,
          feed: normalizedFeed,
        });
      })
      .catch(() => {
        if (!active) return;
        setChangelogResult({
          key: cacheKey,
          attempt: openCount,
          matched: false,
          feed: null,
        });
      });
    return () => {
      active = false;
    };
  }, [api, cacheKey, hasSettledChangelog, open, openCount]);

  const changelogLoading = Boolean(
    open && api?.getChangelog && !hasSettledChangelog,
  );
  const changelog = changelogResult?.feed ?? null;

  const handleClose = useCallback(() => {
    setOpen(false);
    setJustUpdatedVersion(null);
  }, []);
  const handleInstall = useCallback(() => {
    void api?.install().catch(() => undefined);
  }, [api]);
  const handleCheck = useCallback(() => {
    setJustUpdatedVersion(null);
    void api?.check().catch(() => undefined);
  }, [api]);
  const handleDismissRollback = useCallback(() => {
    setInfo((prev) => (prev ? { ...prev, rollbackNotice: undefined } : prev));
    void api?.dismissRollbackNotice?.().catch(() => undefined);
  }, [api]);
  const handleOpenCompletedNotes = useCallback(() => {
    if (!activeCompletedUpdate) return;
    setJustUpdatedVersion(activeCompletedUpdate.version);
    acknowledgeCompletedUpdate(activeCompletedUpdate.version);
    openPanelAndClearToast();
  }, [
    acknowledgeCompletedUpdate,
    activeCompletedUpdate,
    openPanelAndClearToast,
  ]);
  const handleDismissCompletedToast = useCallback(() => {
    if (!activeCompletedUpdate) return;
    acknowledgeCompletedUpdate(activeCompletedUpdate.version);
  }, [acknowledgeCompletedUpdate, activeCompletedUpdate]);

  const changelogEntry = useMemo(
    () => findReleaseEntry(changelog, targetVersion),
    [changelog, targetVersion],
  );

  const showCompletedToast = Boolean(
    activeCompletedUpdate && !orbKind && !open,
  );
  const showUpToDateToast = Boolean(
    upToDateToast && !showCompletedToast && !orbKind && !open,
  );

  if (
    !api ||
    (!orbKind && !open && !showCompletedToast && !showUpToDateToast)
  ) {
    return null;
  }

  const upToDateVersion = normalizeVersion(
    upToDateToast?.version || currentVersion,
  );

  return (
    <>
      {orbKind ? (
        <DesktopUpdateOrb
          kind={orbKind}
          onToggle={() => {
            if (open) setOpen(false);
            else openPanelAndClearToast();
          }}
          open={open}
          state={state}
          targetVersion={targetVersion}
        />
      ) : null}

      {showCompletedToast && activeCompletedUpdate ? (
        <UpdateStatusToast
          actionLabel={t(m.viewReleaseNotes)}
          autoDismissMs={COMPLETED_TOAST_AUTO_DISMISS_MS}
          closeLabel={t(m.dismissNotice)}
          key={`completed-${activeCompletedUpdate.version}`}
          label={t(m.completedToast, {
            version: normalizeVersion(activeCompletedUpdate.version),
          })}
          onAction={handleOpenCompletedNotes}
          onDismiss={handleDismissCompletedToast}
          testId="desktop-update-completed-toast"
        />
      ) : null}

      {showUpToDateToast && upToDateToast ? (
        <UpdateStatusToast
          autoDismissMs={UP_TO_DATE_TOAST_AUTO_DISMISS_MS}
          closeLabel={t(m.dismissNotice)}
          key={`uptodate-${upToDateToast.id}`}
          label={
            upToDateVersion
              ? t(m.upToDateToast, { version: upToDateVersion })
              : t(m.subUpToDate)
          }
          onDismiss={dismissUpToDateToast}
          testId="desktop-update-uptodate-toast"
        />
      ) : null}

      {open ? (
        <Suspense fallback={null}>
          <LazyDesktopUpdateSheet
            changelogEntry={changelogEntry}
            changelogLoading={changelogLoading}
            currentVersion={currentVersion}
            justUpdated={
              Boolean(justUpdatedVersion) &&
              normalizeVersion(justUpdatedVersion ?? "") ===
                normalizeVersion(currentVersion)
            }
            onCheck={handleCheck}
            onClose={handleClose}
            onDismissRollback={handleDismissRollback}
            onInstall={handleInstall}
            rollbackNotice={rollbackNotice}
            state={state}
            targetVersion={targetVersion}
          />
        </Suspense>
      ) : null}
    </>
  );
}

export default DesktopUpdateRuntime;
