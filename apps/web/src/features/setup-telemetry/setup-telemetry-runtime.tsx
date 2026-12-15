import "./setup-telemetry.css";

import { useCallback, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";

import { useT } from "@/i18n/use-translation";

import { SetupTelemetryModal } from "./setup-telemetry-modal";
import { setupTelemetryMessages as m } from "./setup-telemetry.messages";

export interface DesktopSetupTelemetryApi {
  getState(): Promise<{ readonly eligible: boolean }>;
  respond(decision: "share" | "dismiss"): Promise<void>;
}

const SETTLE_DELAY_MS = 800;
const CLOSE_ANIMATION_MS = 100;
const SHARED_TOAST_MS = 2500;

const BLOCKING_OVERLAY_SELECTOR = [
  "dialog[open]",
  '[role="dialog"]',
  '[role="alertdialog"]',
  '[aria-modal="true"]',
  ".linger-upd-toast",
].join(", ");

function readSetupTelemetryApi(): DesktopSetupTelemetryApi | undefined {
  if (typeof window === "undefined") return undefined;
  const api = (
    window as { lingerDesktop?: { setupTelemetry?: DesktopSetupTelemetryApi } }
  ).lingerDesktop?.setupTelemetry;
  return typeof api?.getState === "function" &&
    typeof api?.respond === "function"
    ? api
    : undefined;
}

/** True when any modal dialog or update completion capsule is currently visible. */
export function hasBlockingOverlay(): boolean {
  if (typeof document === "undefined") return false;
  const matches = document.querySelectorAll(BLOCKING_OVERLAY_SELECTOR);
  for (const el of matches) {
    if (el.closest("[data-setup-telemetry-modal]")) continue;
    return true;
  }
  return false;
}

/**
 * Lazy-loaded desktop controller for the one-time post-update setup telemetry
 * prompt. Waits until any update completion toast or modal dialog clears
 * (~800ms settle delay) before showing the dialog so two overlays never stack.
 */
export function SetupTelemetryRuntime() {
  const t = useT();
  const [api] = useState(readSetupTelemetryApi);
  const [eligible, setEligible] = useState(false);
  const [open, setOpen] = useState(false);
  const [closing, setClosing] = useState(false);
  const [showSharedToast, setShowSharedToast] = useState(false);
  const respondedRef = useRef(false);
  const closeTimerRef = useRef<number | undefined>(undefined);
  const toastTimerRef = useRef<number | undefined>(undefined);

  useEffect(() => {
    if (!api) return;
    let active = true;
    void api
      .getState()
      .then((state) => {
        if (active && state?.eligible) setEligible(true);
      })
      .catch(() => undefined);
    return () => {
      active = false;
    };
  }, [api]);

  useEffect(() => {
    if (!eligible || open || respondedRef.current) return;
    let settleTimer: number | undefined;

    const clearTimer = () => {
      if (settleTimer !== undefined) {
        window.clearTimeout(settleTimer);
        settleTimer = undefined;
      }
    };

    const evaluate = () => {
      if (respondedRef.current) {
        clearTimer();
        return;
      }
      if (hasBlockingOverlay()) {
        clearTimer();
        return;
      }
      if (settleTimer === undefined) {
        settleTimer = window.setTimeout(() => {
          settleTimer = undefined;
          if (!respondedRef.current && !hasBlockingOverlay()) {
            setOpen(true);
          }
        }, SETTLE_DELAY_MS);
      }
    };

    evaluate();
    const observer = new MutationObserver(evaluate);
    observer.observe(document.body, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ["open", "aria-modal", "role", "class"],
    });

    return () => {
      observer.disconnect();
      clearTimer();
    };
  }, [eligible, open]);

  useEffect(
    () => () => {
      if (closeTimerRef.current !== undefined) {
        window.clearTimeout(closeTimerRef.current);
      }
      if (toastTimerRef.current !== undefined) {
        window.clearTimeout(toastTimerRef.current);
      }
    },
    [],
  );

  const finish = useCallback(
    (decision: "share" | "dismiss") => {
      if (respondedRef.current) return;
      respondedRef.current = true;
      setEligible(false);
      setClosing(true);
      if (api) {
        void api.respond(decision).catch(() => undefined);
      }
      closeTimerRef.current = window.setTimeout(() => {
        setOpen(false);
        setClosing(false);
      }, CLOSE_ANIMATION_MS);

      if (decision === "share") {
        setShowSharedToast(true);
        toastTimerRef.current = window.setTimeout(() => {
          setShowSharedToast(false);
        }, SHARED_TOAST_MS);
      }
    },
    [api],
  );

  const handleDismiss = useCallback(() => finish("dismiss"), [finish]);
  const handleShare = useCallback(() => finish("share"), [finish]);

  if (typeof document === "undefined") return null;

  return (
    <>
      {open
        ? createPortal(
            <SetupTelemetryModal
              closing={closing}
              onDismiss={handleDismiss}
              onShare={handleShare}
            />,
            document.body,
          )
        : null}
      {showSharedToast
        ? createPortal(
            <div
              aria-live="polite"
              className="linger-telemetry-toast"
              data-testid="setup-telemetry-toast"
              role="status"
            >
              <span aria-hidden="true" className="linger-telemetry-toast-dot" />
              <span>{t(m.sharedToast)}</span>
            </div>,
            document.body,
          )
        : null}
    </>
  );
}

export default SetupTelemetryRuntime;
