import { Cancel01Icon, SecurityCheckIcon } from "@hugeicons/core-free-icons";
import { useEffect, useEffectEvent, useId, useRef } from "react";

import { Icon } from "@/components/ui/icon";
import { commonMessages } from "@/i18n/common.messages";
import { RichMessage, useT } from "@/i18n/use-translation";

import { setupTelemetryMessages as m } from "./setup-telemetry.messages";

export interface SetupTelemetryModalProps {
  readonly closing?: boolean;
  readonly onDismiss: () => void;
  readonly onShare: () => void;
}

/**
 * Craft Porcelain v3 one-time anonymous setup telemetry opt-in dialog.
 * Keeps copy, proportions, warm frosted backdrop, and pill controls strictly
 * aligned to the v3 design specification.
 */
export function SetupTelemetryModal({
  closing = false,
  onDismiss,
  onShare,
}: SetupTelemetryModalProps) {
  const t = useT();
  const titleId = useId();
  const backdropRef = useRef<HTMLDivElement>(null);
  const dialogRef = useRef<HTMLDivElement>(null);
  const closeButtonRef = useRef<HTMLButtonElement>(null);
  const dismissButtonRef = useRef<HTMLButtonElement>(null);
  const shareButtonRef = useRef<HTMLButtonElement>(null);
  const handleDismiss = useEffectEvent(() => onDismiss());

  useEffect(() => {
    const previousFocus =
      document.activeElement instanceof HTMLElement
        ? document.activeElement
        : null;
    dialogRef.current?.focus({ preventScroll: true });

    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        handleDismiss();
        return;
      }
      if (event.key !== "Tab") return;
      const focusable = [
        closeButtonRef.current,
        dismissButtonRef.current,
        shareButtonRef.current,
      ].filter((el): el is HTMLButtonElement => el !== null && !el.disabled);
      if (focusable.length === 0) return;

      const active = document.activeElement;
      const index = focusable.indexOf(active as HTMLButtonElement);
      event.preventDefault();
      if (index === -1) {
        (event.shiftKey
          ? focusable[focusable.length - 1]
          : focusable[0])!.focus();
        return;
      }
      const nextIndex = event.shiftKey
        ? (index - 1 + focusable.length) % focusable.length
        : (index + 1) % focusable.length;
      focusable[nextIndex]!.focus();
    };

    window.addEventListener("keydown", onKeyDown, true);
    const backdrop = backdropRef.current;
    const onBackdropClick = (event: MouseEvent) => {
      if (event.target === backdrop) handleDismiss();
    };
    backdrop?.addEventListener("click", onBackdropClick);
    return () => {
      window.removeEventListener("keydown", onKeyDown, true);
      backdrop?.removeEventListener("click", onBackdropClick);
      if (previousFocus?.isConnected) {
        previousFocus.focus({ preventScroll: true });
      }
    };
  }, []);

  return (
    <div
      className="linger-telemetry-backdrop"
      data-closing={closing ? "true" : undefined}
      data-setup-telemetry-modal=""
      data-testid="setup-telemetry-backdrop"
      ref={backdropRef}
    >
      <div
        aria-labelledby={titleId}
        aria-modal="true"
        className="linger-telemetry-dialog"
        data-testid="setup-telemetry-dialog"
        ref={dialogRef}
        role="dialog"
        tabIndex={-1}
      >
        <button
          aria-label={t(commonMessages.close)}
          className="linger-telemetry-close"
          data-voice-close=""
          onClick={onDismiss}
          ref={closeButtonRef}
          type="button"
        >
          <Icon icon={Cancel01Icon} size={12} />
        </button>

        <div className="linger-telemetry-main">
          <div className="linger-telemetry-head">
            <div className="linger-telemetry-mark">
              <img
                alt=""
                aria-hidden="true"
                className="linger-telemetry-mark-img"
                draggable={false}
                src="/favicon.svg"
              />
            </div>
            <h2 className="linger-telemetry-title" id={titleId}>
              {t(m.title)}
            </h2>
          </div>

          <p className="linger-telemetry-body">{t(m.body)}</p>

          <p className="linger-telemetry-privacy">
            <span aria-hidden="true" className="linger-telemetry-shield">
              <Icon icon={SecurityCheckIcon} size={14} />
            </span>
            <span>
              <RichMessage
                message={m.privacyNote}
                tags={{
                  strong: (text) => <strong>{text}</strong>,
                }}
              />
            </span>
          </p>
        </div>

        <div className="linger-telemetry-footer">
          <button
            className="linger-telemetry-btn linger-telemetry-btn-secondary"
            data-voice-close=""
            onClick={onDismiss}
            ref={dismissButtonRef}
            type="button"
          >
            {t(m.dismiss)}
          </button>
          <button
            className="linger-telemetry-btn linger-telemetry-btn-primary"
            data-voice-risk="confirm"
            onClick={onShare}
            ref={shareButtonRef}
            type="button"
          >
            {t(m.share)}
          </button>
        </div>
      </div>
    </div>
  );
}
