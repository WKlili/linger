import { ArrowDown02Icon, ArrowUp02Icon } from "@hugeicons/core-free-icons";

import { Icon } from "@/components/ui/icon";
import {
  type DesktopUpdateState,
  normalizeVersion,
} from "@/features/auth/desktop-update";
import { useT } from "@/i18n/use-translation";

import { desktopUpdateMessages as m } from "./desktop-update.messages";

export type DesktopUpdateOrbKind =
  | "available"
  | "downloading"
  | "ready"
  | "waiting"
  | "installing"
  | "failed"
  | "rollback";

const ORB_RADIUS = 13.2;
const ORB_CIRCUMFERENCE = 2 * Math.PI * ORB_RADIUS;

export function DesktopUpdateOrb({
  kind,
  open,
  state,
  targetVersion,
  onToggle,
}: {
  readonly kind: DesktopUpdateOrbKind;
  readonly open: boolean;
  readonly state: DesktopUpdateState | undefined;
  readonly targetVersion: string;
  readonly onToggle: () => void;
}) {
  const t = useT();
  const dlProgress = state?.kind === "downloading" ? state.progress : undefined;
  const pct =
    dlProgress && dlProgress.bytesTotal > 0
      ? Math.max(
          0,
          Math.min(
            100,
            Math.round(
              (dlProgress.bytesDownloaded / dlProgress.bytesTotal) * 100,
            ),
          ),
        )
      : null;

  const isDownloading = kind === "downloading";
  const isInstalling = kind === "installing";
  const showRing = isDownloading || isInstalling;
  const ringIndeterminate = isInstalling || pct === null;
  const dashOffset =
    !ringIndeterminate && pct !== null
      ? ORB_CIRCUMFERENCE * (1 - pct / 100)
      : ORB_CIRCUMFERENCE * 0.72;
  const isErrorTone = kind === "rollback" || kind === "failed";
  const normalizedTargetVersion = normalizeVersion(targetVersion);

  const tooltip = (() => {
    switch (kind) {
      case "ready":
        return t(m.tooltipReady, { version: normalizedTargetVersion });
      case "downloading":
        return pct !== null
          ? t(m.tooltipDownloadingPercent, {
              version: normalizedTargetVersion,
              percent: pct,
            })
          : t(m.tooltipDownloading, { version: normalizedTargetVersion });
      case "waiting":
        return t(m.tooltipWaiting, { version: normalizedTargetVersion });
      case "installing":
        return t(m.tooltipInstalling, { version: normalizedTargetVersion });
      case "rollback":
        return t(m.tooltipRollback);
      case "failed":
        return t(m.tooltipFailed);
      default:
        return t(m.tooltipAvailable, { version: normalizedTargetVersion });
    }
  })();

  return (
    <button
      aria-expanded={open}
      aria-haspopup="dialog"
      aria-label={tooltip}
      className="linger-upd-orb"
      data-state={kind}
      data-testid="desktop-update-orb"
      onClick={onToggle}
      type="button"
    >
      {showRing ? (
        <svg
          aria-hidden="true"
          className="linger-upd-orb-ring"
          data-indeterminate={ringIndeterminate ? "true" : undefined}
          viewBox="0 0 30 30"
        >
          <circle
            className="linger-upd-orb-ring-track"
            cx="15"
            cy="15"
            fill="none"
            r={ORB_RADIUS}
            strokeWidth="1.75"
          />
          <circle
            className="linger-upd-orb-ring-arc"
            cx="15"
            cy="15"
            fill="none"
            r={ORB_RADIUS}
            stroke="currentColor"
            strokeDasharray={ORB_CIRCUMFERENCE}
            strokeDashoffset={dashOffset}
            strokeLinecap="round"
            strokeWidth="1.75"
          />
        </svg>
      ) : (
        <span
          aria-hidden="true"
          className="linger-upd-orb-signal"
          data-testid="desktop-update-orb-signal"
          data-tone={isErrorTone ? "error" : "amber"}
        />
      )}
      <Icon icon={isDownloading ? ArrowDown02Icon : ArrowUp02Icon} size={13} />
      <span aria-hidden="true" className="linger-upd-orb-tooltip">
        {tooltip}
      </span>
    </button>
  );
}
