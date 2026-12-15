import { Cancel01Icon, ExclamationMarkIcon } from "@hugeicons/core-free-icons";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";

import { Icon } from "@/components/ui/icon";
import { ModalDialog } from "@/components/ui/modal-dialog";
import {
  type DesktopChangelogEntry,
  type DesktopChangelogLocaleBlock,
  type DesktopUpdateProgress,
  type DesktopUpdateState,
  type DesktopVersionInfo,
  normalizeVersion,
} from "@/features/auth/desktop-update";
import { useTranslation } from "@/i18n/use-translation";

import { desktopUpdateMessages as m } from "./desktop-update.messages";

export type ResolvedSheetKind =
  | "ready"
  | "available"
  | "downloading"
  | "waiting"
  | "installing"
  | "rollback"
  | "failed"
  | "checking"
  | "idle";

export interface DesktopUpdateSheetProps {
  readonly currentVersion: string;
  readonly targetVersion: string;
  readonly state: DesktopUpdateState | undefined;
  readonly justUpdated?: boolean;
  readonly rollbackNotice: DesktopVersionInfo["rollbackNotice"];
  readonly changelogEntry: DesktopChangelogEntry | null;
  readonly changelogLoading: boolean;
  readonly onClose: () => void;
  readonly onDismissRollback: () => void;
  readonly onInstall: () => void;
  readonly onCheck: () => void;
}

const MB = 1024 * 1024;
const KB = 1024;

function formatBytePair(
  downloaded: number,
  total: number,
): { readonly downloaded: string; readonly total: string } {
  const safeDl = Math.max(0, Number.isFinite(downloaded) ? downloaded : 0);
  const safeTotal = Math.max(0, Number.isFinite(total) ? total : 0);
  if (safeTotal >= MB) {
    const dlMb = safeDl / MB;
    const totalMb = safeTotal / MB;
    const fmt = (v: number) =>
      v >= 100 ? String(Math.round(v)) : v.toFixed(1);
    return { downloaded: fmt(dlMb), total: `${fmt(totalMb)} MB` };
  }
  return {
    downloaded: String(Math.round(safeDl / KB)),
    total: `${Math.max(1, Math.round(safeTotal / KB))} KB`,
  };
}

function formatHighlightLead(title: string, isZh: boolean): string {
  const trimmed = title.trim();
  if (!trimmed) return "";
  if (/[：:。.!?！？]$/.test(trimmed)) {
    return isZh ? trimmed : `${trimmed} `;
  }
  return isZh ? `${trimmed}：` : `${trimmed}: `;
}

function hasNotesContent(
  block: DesktopChangelogLocaleBlock | undefined,
): block is DesktopChangelogLocaleBlock {
  if (!block) return false;
  return Boolean(
    block.headline.trim() ||
    block.highlights.length > 0 ||
    block.fixes.length > 0,
  );
}

export function resolveSheetKind(
  state: DesktopUpdateState | undefined,
  rollbackNotice: DesktopVersionInfo["rollbackNotice"],
): ResolvedSheetKind {
  // Active updater states always supersede an older unacknowledged rollback notice.
  if (state) {
    if (
      state.kind === "failed" ||
      state.kind === "installing" ||
      state.kind === "ready" ||
      state.kind === "waiting" ||
      state.kind === "downloading" ||
      state.kind === "available" ||
      state.kind === "checking"
    ) {
      return state.kind;
    }
  }
  if (rollbackNotice) return "rollback";
  return "idle";
}

export function progressPercent(
  progress: DesktopUpdateProgress | undefined,
): number | null {
  if (!progress || progress.bytesTotal <= 0) return null;
  const raw = Math.round(
    (progress.bytesDownloaded / progress.bytesTotal) * 100,
  );
  return Math.max(0, Math.min(100, raw));
}

/**
 * Centered macOS-inspired single-version Software Update sheet (v12).
 * Displays only the target version's dynamic release notes with pure typography
 * and no version history or decorative icons.
 */
export function DesktopUpdateSheet({
  currentVersion,
  targetVersion,
  state,
  justUpdated = false,
  rollbackNotice,
  changelogEntry,
  changelogLoading,
  onClose,
  onDismissRollback,
  onInstall,
  onCheck,
}: DesktopUpdateSheetProps) {
  const { language, t } = useTranslation();
  const isZh = language === "zh-CN";
  const innerRef = useRef<HTMLDivElement>(null);
  const notesBodyRef = useRef<HTMLDivElement>(null);
  const previousFocusRef = useRef<HTMLElement | null>(null);
  const [notesOverflowBottom, setNotesOverflowBottom] = useState(false);
  const kind = resolveSheetKind(state, rollbackNotice);

  const updateNotesOverflow = useCallback(() => {
    const el = notesBodyRef.current;
    if (!el) {
      setNotesOverflowBottom(false);
      return;
    }
    setNotesOverflowBottom(
      el.scrollHeight - el.scrollTop - el.clientHeight > 2,
    );
  }, []);

  // Capture the opener before ModalDialog's passive useEffect calls showModal(),
  // which moves document.activeElement onto the dialog's own close button.
  useLayoutEffect(() => {
    const active =
      document.activeElement instanceof HTMLElement
        ? document.activeElement
        : null;
    const inner = innerRef.current;
    if (active && (!inner || !inner.contains(active))) {
      previousFocusRef.current = active;
    }
  }, []);

  useEffect(() => {
    const inner = innerRef.current;
    if (inner) {
      const target =
        inner.querySelector<HTMLElement>(
          "[data-autofocus-target]:not(:disabled)",
        ) ??
        inner.querySelector<HTMLElement>("button:not(:disabled)") ??
        inner;
      if (
        document.activeElement instanceof HTMLElement &&
        inner.contains(document.activeElement) &&
        document.activeElement !== target
      ) {
        document.activeElement.blur();
      }
      target.focus({ focusVisible: false, preventScroll: true });
    }
    return () => {
      const previousFocus = previousFocusRef.current;
      previousFocusRef.current = null;
      if (previousFocus && previousFocus.isConnected) {
        previousFocus.focus({ preventScroll: true });
      }
    };
  }, []);

  const normalizedCurrentVersion = normalizeVersion(currentVersion);
  const normalizedTargetVersion = normalizeVersion(targetVersion);
  const showCurrentVersionMeta = Boolean(
    normalizedCurrentVersion &&
    normalizedTargetVersion &&
    normalizedCurrentVersion !== normalizedTargetVersion,
  );

  const subtitle = (() => {
    switch (kind) {
      case "ready": {
        const action = state?.kind === "ready" ? state.action : undefined;
        const scope = state?.kind === "ready" ? state.scope : undefined;
        if (action === "reload-page" || scope === "web") {
          return t(m.subReadyReload);
        }
        if (action === "restart-services" || scope === "backend") {
          return t(m.subReadyServices);
        }
        return t(m.subReadyApp);
      }
      case "available":
        return t(m.subAvailableShell);
      case "downloading":
        return t(m.subDownloading);
      case "waiting":
        return t(m.subWaiting);
      case "installing":
        return t(m.subInstalling);
      case "rollback": {
        const rollbackTarget = normalizeVersion(
          rollbackNotice?.toVersion ?? "",
        );
        const fallbackVersion = /^\d/.test(rollbackTarget)
          ? rollbackTarget
          : normalizedCurrentVersion;
        return t(m.subRollback, { version: fallbackVersion });
      }
      case "failed":
        return t(m.subFailed, { version: normalizedCurrentVersion });
      case "checking":
        return t(m.subChecking);
      case "idle":
        return justUpdated ? t(m.subUpdated) : t(m.subUpToDate);
    }
  })();

  const dlProgress = state?.kind === "downloading" ? state.progress : undefined;
  const pct = progressPercent(dlProgress);
  const dlMetaText =
    pct !== null && dlProgress
      ? t(m.downloadingProgress, {
          percent: pct,
          ...formatBytePair(dlProgress.bytesDownloaded, dlProgress.bytesTotal),
        })
      : dlProgress && dlProgress.bytesDownloaded > 0
        ? dlProgress.bytesDownloaded >= MB
          ? `${(dlProgress.bytesDownloaded / MB).toFixed(1)} MB`
          : `${Math.max(1, Math.round(dlProgress.bytesDownloaded / KB))} KB`
        : t(m.downloadingPreparing);

  const preferredBlock = changelogEntry
    ? isZh
      ? changelogEntry.zh
      : changelogEntry.en
    : undefined;
  const fallbackBlock = changelogEntry
    ? isZh
      ? changelogEntry.en
      : changelogEntry.zh
    : undefined;
  const notesBlock = hasNotesContent(preferredBlock)
    ? preferredBlock
    : hasNotesContent(fallbackBlock)
      ? fallbackBlock
      : undefined;
  const hasBullets = Boolean(
    notesBlock &&
    (notesBlock.highlights.length > 0 || notesBlock.fixes.length > 0),
  );
  const leadText = notesBlock
    ? notesBlock.headline.trim() ||
      (hasBullets
        ? t(kind === "idle" ? m.notesLeadInstalled : m.notesLeadDefault)
        : "")
    : "";

  const displayTitle = t(m.titleVersion, { version: normalizedTargetVersion });
  const isErrorState = kind === "rollback" || kind === "failed";

  useLayoutEffect(() => {
    updateNotesOverflow();
    const el = notesBodyRef.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(updateNotesOverflow);
    observer.observe(el);
    return () => observer.disconnect();
  }, [changelogLoading, kind, notesBlock, updateNotesOverflow]);

  return (
    <ModalDialog
      ariaLabel={displayTitle}
      className="linger-upd-sheet"
      closeOnBackdrop
      onClose={onClose}
    >
      <div
        className="linger-upd-sheet-inner"
        data-state={kind}
        data-testid="desktop-update-sheet-inner"
        ref={innerRef}
        tabIndex={-1}
      >
        <button
          aria-label={t(m.close)}
          className="linger-upd-close"
          data-voice-close
          onClick={onClose}
          type="button"
        >
          <Icon icon={Cancel01Icon} size={12} />
        </button>

        <div className="linger-upd-header">
          <div className="linger-upd-icon-wrap">
            <div className="linger-upd-icon-inner">
              <img
                alt=""
                aria-hidden="true"
                className="linger-upd-icon-img"
                src="/favicon.svg"
              />
            </div>
            {isErrorState ? (
              <span
                aria-hidden="true"
                className="linger-upd-icon-badge"
                data-testid="desktop-update-icon-badge"
              >
                <Icon icon={ExclamationMarkIcon} size={11} />
              </span>
            ) : null}
          </div>
          <div className="linger-upd-head-copy">
            <h2 className="linger-upd-title">{displayTitle}</h2>
            <p className="linger-upd-sub">{subtitle}</p>
          </div>
        </div>

        <div className="linger-upd-group">
          {kind === "downloading" ? (
            <div className="linger-upd-dl-row">
              <div className="linger-upd-dl-meta">
                <span className="linger-upd-dl-label">
                  {t(m.downloadingLabel, { version: normalizedTargetVersion })}
                </span>
                <span className="linger-upd-dl-pct">{dlMetaText}</span>
              </div>
              <div
                aria-label={t(m.downloadingLabel, {
                  version: normalizedTargetVersion,
                })}
                aria-valuemax={100}
                aria-valuemin={0}
                aria-valuenow={pct ?? undefined}
                className="linger-upd-track"
                role="progressbar"
              >
                <div
                  className="linger-upd-fill"
                  data-indeterminate={pct === null ? "true" : undefined}
                  style={pct !== null ? { width: `${pct}%` } : undefined}
                />
              </div>
            </div>
          ) : null}

          <div
            className="linger-upd-notes-wrap"
            data-overflow-bottom={notesOverflowBottom ? "true" : undefined}
          >
            <div
              className="linger-upd-notes-body workspace-scrollbar"
              onScroll={updateNotesOverflow}
              ref={notesBodyRef}
            >
              {changelogLoading && !notesBlock ? (
                <p className="linger-upd-notes-lead">{t(m.notesLoading)}</p>
              ) : notesBlock ? (
                <>
                  {kind === "idle" && normalizedCurrentVersion ? (
                    <p
                      className="linger-upd-notes-eyebrow"
                      data-testid="desktop-update-installed-eyebrow"
                    >
                      {t(m.notesInstalledEyebrow, {
                        version: normalizedCurrentVersion,
                      })}
                    </p>
                  ) : null}
                  {leadText ? (
                    <p className="linger-upd-notes-lead">{leadText}</p>
                  ) : null}
                  {hasBullets ? (
                    <ul className="linger-upd-notes-list">
                      {notesBlock.highlights.map((item, idx) => (
                        <li key={`h-${idx}-${item.title}`}>
                          {item.title.trim() ? (
                            <strong>
                              {formatHighlightLead(item.title, isZh)}
                            </strong>
                          ) : null}
                          {item.summary}
                        </li>
                      ))}
                      {notesBlock.fixes.map((fix, idx) => (
                        <li key={`f-${idx}`}>{fix}</li>
                      ))}
                    </ul>
                  ) : null}
                </>
              ) : (
                <p className="linger-upd-notes-lead">
                  {kind === "idle"
                    ? t(m.notesUpToDate)
                    : t(m.notesEmptyFallback)}
                </p>
              )}
            </div>
          </div>
        </div>

        {kind === "rollback" && rollbackNotice ? (
          <div
            className="linger-upd-err-footnote"
            role="alert"
            title={rollbackNotice.reason || undefined}
          >
            <span aria-hidden="true" className="linger-upd-err-dot" />
            <span>{t(m.rollbackBanner)}</span>
          </div>
        ) : null}

        {kind === "failed" && state?.kind === "failed" ? (
          <div
            className="linger-upd-err-footnote"
            role="alert"
            title={state.error}
          >
            <span aria-hidden="true" className="linger-upd-err-dot" />
            <span>{t(m.failedBanner, { error: state.error })}</span>
          </div>
        ) : null}

        <div className="linger-upd-footer">
          {showCurrentVersionMeta ? (
            <span className="linger-upd-meta">
              {t(m.currentVersion, { version: normalizedCurrentVersion })}
            </span>
          ) : null}
          <div className="linger-upd-actions">
            {kind === "downloading" ? (
              <button
                className="linger-upd-btn linger-upd-btn-white"
                data-autofocus-target
                data-voice-close
                onClick={onClose}
                type="button"
              >
                {t(m.hide)}
              </button>
            ) : kind === "installing" ? (
              <button
                className="linger-upd-btn linger-upd-btn-primary"
                disabled
                type="button"
              >
                {t(m.updatingCta)}
              </button>
            ) : kind === "waiting" ? (
              <>
                <button
                  className="linger-upd-btn linger-upd-btn-white"
                  data-autofocus-target
                  data-voice-close
                  onClick={onClose}
                  type="button"
                >
                  {t(m.notNow)}
                </button>
                <button
                  className="linger-upd-btn linger-upd-btn-primary"
                  disabled
                  type="button"
                >
                  {t(m.waitingCta)}
                </button>
              </>
            ) : kind === "rollback" ? (
              <>
                <button
                  className="linger-upd-btn linger-upd-btn-white"
                  data-voice-close
                  onClick={() => {
                    onDismissRollback();
                    onClose();
                  }}
                  type="button"
                >
                  {t(m.notNow)}
                </button>
                <button
                  className="linger-upd-btn linger-upd-btn-primary"
                  data-autofocus-target
                  onClick={() => {
                    onDismissRollback();
                    onCheck();
                  }}
                  type="button"
                >
                  {t(m.tryAgain)}
                </button>
              </>
            ) : kind === "failed" ? (
              <>
                <button
                  className="linger-upd-btn linger-upd-btn-white"
                  data-voice-close
                  onClick={onClose}
                  type="button"
                >
                  {t(m.notNow)}
                </button>
                <button
                  className="linger-upd-btn linger-upd-btn-primary"
                  data-autofocus-target
                  onClick={onCheck}
                  type="button"
                >
                  {t(m.tryAgain)}
                </button>
              </>
            ) : kind === "available" ? (
              <>
                <button
                  className="linger-upd-btn linger-upd-btn-white"
                  data-voice-close
                  onClick={onClose}
                  type="button"
                >
                  {t(m.notNow)}
                </button>
                <button
                  className="linger-upd-btn linger-upd-btn-primary"
                  data-autofocus-target
                  data-voice-risk="confirm"
                  onClick={() => {
                    onInstall();
                    onClose();
                  }}
                  type="button"
                >
                  {t(m.download)}
                </button>
              </>
            ) : kind === "ready" ? (
              <>
                <button
                  className="linger-upd-btn linger-upd-btn-white"
                  data-voice-close
                  onClick={onClose}
                  type="button"
                >
                  {t(m.notNow)}
                </button>
                <button
                  className="linger-upd-btn linger-upd-btn-primary"
                  data-autofocus-target
                  data-voice-risk="confirm"
                  onClick={onInstall}
                  type="button"
                >
                  {t(m.updateNow)}
                </button>
              </>
            ) : kind === "checking" ? (
              <>
                <button
                  className="linger-upd-btn linger-upd-btn-white"
                  data-autofocus-target
                  data-voice-close
                  onClick={onClose}
                  type="button"
                >
                  {t(m.close)}
                </button>
                <button
                  className="linger-upd-btn linger-upd-btn-primary"
                  disabled
                  type="button"
                >
                  {t(m.checkingCta)}
                </button>
              </>
            ) : (
              <button
                className="linger-upd-btn linger-upd-btn-white"
                data-autofocus-target
                data-voice-close
                onClick={onClose}
                type="button"
              >
                {t(m.close)}
              </button>
            )}
          </div>
        </div>
      </div>
    </ModalDialog>
  );
}
