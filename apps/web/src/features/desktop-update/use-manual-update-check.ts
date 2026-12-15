import { useCallback, useEffect, useRef, useState } from "react";

import type {
  DesktopUpdateApi,
  DesktopUpdateState,
  DesktopVersionInfo,
} from "@/features/auth/desktop-update";

export interface UpToDateToastNotice {
  readonly id: number;
  readonly version: string;
}

export interface UseManualUpdateCheckOptions {
  readonly api: DesktopUpdateApi | undefined;
  readonly stateRef: React.RefObject<DesktopUpdateState | undefined>;
  readonly currentVersionRef: React.RefObject<string>;
  readonly rollbackNoticeRef: React.RefObject<
    DesktopVersionInfo["rollbackNotice"]
  >;
  readonly onBeforeManualCheck?: () => void;
  readonly onOpenPanel: () => void;
}

/**
 * Coordinates silent manual "Check for Updates" actions from AccountMenu:
 * - Immediately opens the Software Update sheet for actionable/failed/rollback
 *   states.
 * - While an idle check owns an in-flight `api.check()` promise, ignores
 *   intermediate `idle` events pushed by `onState` (for example while a second
 *   updater in `Promise.all` or async staging is still finishing), while still
 *   opening the sheet immediately when an update or failure arrives.
 * - Shows a transient up-to-date capsule only after the check settles cleanly
 *   in `idle`.
 */
export function useManualUpdateCheck({
  api,
  stateRef,
  currentVersionRef,
  rollbackNoticeRef,
  onBeforeManualCheck,
  onOpenPanel,
}: UseManualUpdateCheckOptions) {
  const [upToDateToast, setUpToDateToast] =
    useState<UpToDateToastNotice | null>(null);

  const mountedRef = useRef(true);
  const manualCheckRef = useRef(false);
  const checkInFlightRef = useRef(false);
  const sawCheckingRef = useRef(false);
  const checkTokenRef = useRef(0);
  const toastIdRef = useRef(0);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const dismissUpToDateToast = useCallback(() => {
    setUpToDateToast(null);
  }, []);

  const handleStateChange = useCallback(
    (next: DesktopUpdateState) => {
      if (next.kind !== "idle" && next.kind !== "checking") {
        setUpToDateToast(null);
      }
      if (!manualCheckRef.current) return;
      if (next.kind === "checking") {
        sawCheckingRef.current = true;
        return;
      }
      if (next.kind === "idle") {
        // Wait for our own in-flight `api.check()` promise to settle before
        // declaring "up to date", so intermediate `idle` transitions from
        // concurrent updaters or async staging cannot dismiss manualCheckRef.
        if (checkInFlightRef.current) return;
        if (sawCheckingRef.current) {
          manualCheckRef.current = false;
          sawCheckingRef.current = false;
          setUpToDateToast({
            id: ++toastIdRef.current,
            version: currentVersionRef.current,
          });
        }
        return;
      }
      manualCheckRef.current = false;
      checkInFlightRef.current = false;
      sawCheckingRef.current = false;
      onOpenPanel();
    },
    [currentVersionRef, onOpenPanel],
  );

  const triggerMenuAction = useCallback(() => {
    if (!api) return;
    const currentState = stateRef.current;
    const hasActionableState = Boolean(
      (currentState &&
        currentState.kind !== "idle" &&
        currentState.kind !== "checking") ||
      rollbackNoticeRef.current,
    );
    if (hasActionableState) {
      manualCheckRef.current = false;
      checkInFlightRef.current = false;
      sawCheckingRef.current = false;
      onOpenPanel();
      return;
    }

    onBeforeManualCheck?.();
    if (checkInFlightRef.current) return;
    setUpToDateToast(null);
    manualCheckRef.current = true;
    sawCheckingRef.current = currentState?.kind === "checking";
    const checkToken = ++checkTokenRef.current;

    checkInFlightRef.current = true;
    void api
      .check()
      .then(() => {
        if (checkTokenRef.current === checkToken) {
          checkInFlightRef.current = false;
        }
        if (
          !mountedRef.current ||
          !manualCheckRef.current ||
          checkTokenRef.current !== checkToken
        ) {
          return;
        }
        const latest = stateRef.current;
        if (latest?.kind === "checking") {
          sawCheckingRef.current = true;
          return;
        }
        manualCheckRef.current = false;
        sawCheckingRef.current = false;
        if ((latest && latest.kind !== "idle") || rollbackNoticeRef.current) {
          onOpenPanel();
          return;
        }
        setUpToDateToast({
          id: ++toastIdRef.current,
          version: currentVersionRef.current,
        });
      })
      .catch(() => {
        if (checkTokenRef.current === checkToken) {
          manualCheckRef.current = false;
          checkInFlightRef.current = false;
          sawCheckingRef.current = false;
        }
      });
  }, [
    api,
    currentVersionRef,
    onBeforeManualCheck,
    onOpenPanel,
    rollbackNoticeRef,
    stateRef,
  ]);

  return {
    upToDateToast,
    dismissUpToDateToast,
    handleStateChange,
    triggerMenuAction,
  };
}
