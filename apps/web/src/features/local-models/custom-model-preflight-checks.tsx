import {
  Alert02Icon,
  CheckmarkCircle02Icon,
  Download01Icon,
  HardDriveIcon,
  Shield01Icon,
} from "@hugeicons/core-free-icons";

import { Button } from "@/components/ui/button";
import { FormFeedback } from "@/components/ui/form-feedback";
import { Icon } from "@/components/ui/icon";
import { SettingsStatusBadge } from "@/features/settings/settings-ui";
import { RichMessage, useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import {
  type CustomHostHeadroom,
  type PreflightAssessment,
  variantDiskRequiredBytes,
} from "./custom-model-rules";
import { customModelsMessages as cm } from "./custom-models.messages";
import type { CustomModelQuantVariant } from "./custom-models-queries";
import { formatGigabytes } from "./local-models-rules";

interface PreflightDiskCheckCardProps {
  assessment: PreflightAssessment;
  host: CustomHostHeadroom;
  onSelectQuant: (quantId: string) => void;
}

export function PreflightDiskCheckCard({
  assessment,
  host,
  onSelectQuant,
}: PreflightDiskCheckCardProps) {
  const t = useT();
  const diskPctOfFree =
    assessment.diskFreeBytes > 0
      ? Math.min(
          100,
          (assessment.diskRequiredBytes / assessment.diskFreeBytes) * 100,
        )
      : assessment.diskOk
        ? 0
        : 100;

  return (
    <div className="mt-3 rounded-xl bg-card p-3 shadow-outline">
      <div className="flex flex-wrap items-center justify-between gap-1.5 text-xs">
        <span className="inline-flex items-center gap-1.5 font-medium text-foreground">
          <Icon icon={HardDriveIcon} size={14} />
          {t(cm.diskHeadroomLabel)}
        </span>
        <span
          className={cn(
            "font-medium tabular-nums",
            assessment.diskOk ? "text-foreground" : "text-app-danger",
          )}
        >
          {t(cm.diskFreeRatio, {
            free: formatGigabytes(assessment.diskFreeBytes, t),
            required: formatGigabytes(assessment.diskRequiredBytes, t),
          })}
        </span>
      </div>
      <div className="mt-2 h-1.5 w-full overflow-hidden rounded-full bg-muted">
        <div
          className={cn(
            "h-full rounded-full transition-[width] duration-200",
            assessment.diskOk ? "bg-foreground/65" : "bg-app-danger",
          )}
          style={{ width: `${diskPctOfFree}%` }}
        />
      </div>
      {!assessment.diskOk ? (
        <div className="mt-2.5 space-y-2 rounded-xl bg-[var(--app-status-danger-surface)]/75 p-2.5 text-xs">
          <p className="font-medium text-app-danger">
            <RichMessage
              message={cm.diskHardStop}
              tags={{
                code: (text) => <code className="text-[11px]">{text}</code>,
              }}
            />
          </p>
          {assessment.smallerDiskFitQuant ? (
            // The sizes sit beside the button, not in it: a compact button is
            // one line and would overflow with them.
            <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
              <Button
                onClick={() =>
                  onSelectQuant(assessment.smallerDiskFitQuant!.id)
                }
                size="compact"
                tone="primary"
              >
                {t(cm.switchSmallerQuant, {
                  label: assessment.smallerDiskFitQuant.label,
                })}
              </Button>
              <span className="text-muted-foreground tabular-nums">
                {t(cm.switchSmallerQuantDetail, {
                  required: formatGigabytes(
                    variantDiskRequiredBytes(
                      assessment.smallerDiskFitQuant,
                      host,
                    ),
                    t,
                  ),
                  size: formatGigabytes(
                    assessment.smallerDiskFitQuant.total_download_bytes,
                    t,
                  ),
                })}
              </span>
            </div>
          ) : (
            <p className="text-muted-foreground">
              {t(cm.freeDiskNeeded, {
                shortfall: formatGigabytes(assessment.diskShortfallBytes, t),
              })}
            </p>
          )}
        </div>
      ) : null}
    </div>
  );
}

interface PreflightMemoryCheckCardProps {
  assessment: PreflightAssessment;
  onSelectQuant: (quantId: string) => void;
}

export function PreflightMemoryCheckCard({
  assessment,
  onSelectQuant,
}: PreflightMemoryCheckCardProps) {
  const t = useT();
  const memPctOfMax =
    assessment.hostMaxMemoryBytes > 0
      ? Math.min(
          100,
          (assessment.estimatedMemoryBytes / assessment.hostMaxMemoryBytes) *
            100,
        )
      : 100;

  const memoryBadgeTone: "danger" | "neutral" | "warning" =
    assessment.memoryTier === "comfortable"
      ? "neutral"
      : assessment.memoryTier === "tight"
        ? "warning"
        : "danger";

  const memoryTierLabel =
    assessment.memoryTier === "comfortable"
      ? t(cm.tierComfortable)
      : assessment.memoryTier === "tight"
        ? t(cm.tierTight)
        : assessment.memoryTier === "unknown"
          ? t(cm.tierUnknownMeta)
          : t(cm.tierExceedsCeiling);

  const memoryReason =
    assessment.memoryTier === "unknown"
      ? (assessment.metadataNote ?? t(cm.reasonUnknownMeta))
      : assessment.memoryTier === "exceeds"
        ? t(cm.reasonExceeds, {
            estimated: formatGigabytes(assessment.estimatedMemoryBytes, t),
            max: formatGigabytes(assessment.hostMaxMemoryBytes, t),
          })
        : assessment.memoryTier === "tight"
          ? t(cm.reasonTight, {
              estimated: formatGigabytes(assessment.estimatedMemoryBytes, t),
              max: formatGigabytes(assessment.hostMaxMemoryBytes, t),
            })
          : t(cm.reasonComfortable, {
              estimated: formatGigabytes(assessment.estimatedMemoryBytes, t),
              max: formatGigabytes(assessment.hostMaxMemoryBytes, t),
            });

  return (
    <div className="mt-2.5 rounded-xl bg-card p-3 shadow-outline">
      <div className="flex flex-wrap items-center justify-between gap-1.5 text-xs">
        <span className="font-medium text-foreground">
          {t(cm.memoryEstimateLabel)}
        </span>
        <SettingsStatusBadge tone={memoryBadgeTone}>
          {memoryTierLabel}
        </SettingsStatusBadge>
      </div>

      <div className="mt-1.5 flex items-baseline justify-between gap-2 text-xs tabular-nums">
        <span className="text-muted-foreground">
          {assessment.memoryEstimateBasis === "gguf_header"
            ? t(cm.memoryBasisGguf)
            : t(cm.memoryBasisRough)}
        </span>
        <span className="shrink-0 font-medium text-foreground">
          {t(cm.memoryRatio, {
            estimated: formatGigabytes(assessment.estimatedMemoryBytes, t),
            max: formatGigabytes(assessment.hostMaxMemoryBytes, t),
          })}
        </span>
      </div>

      <div className="mt-2 space-y-1">
        <div className="relative h-1.5 w-full overflow-hidden rounded-full bg-muted">
          <div
            className={cn(
              "h-full rounded-full transition-[width] duration-200",
              assessment.memoryTier === "comfortable"
                ? "bg-foreground/65"
                : assessment.memoryTier === "tight"
                  ? "bg-app-warning"
                  : "bg-app-danger",
            )}
            style={{ width: `${memPctOfMax}%` }}
          />
        </div>
        <div className="flex justify-between text-[11px] text-muted-foreground">
          <span>{t(cm.gaugeSafe)}</span>
          <span>{t(cm.gaugeTight)}</span>
          <span>
            {t(cm.gaugeMax, {
              max: formatGigabytes(assessment.hostMaxMemoryBytes, t),
            })}
          </span>
        </div>
      </div>

      <p className="mt-2 text-xs text-muted-foreground">{memoryReason}</p>

      {assessment.smallerMemoryQuant &&
      assessment.memoryTier !== "comfortable" ? (
        <div className="mt-2">
          <button
            className="text-xs font-medium text-app-link underline-offset-2 hover:underline"
            onClick={() => onSelectQuant(assessment.smallerMemoryQuant!.id)}
            type="button"
          >
            {t(cm.tipSmallerMemory, {
              label: assessment.smallerMemoryQuant.label,
              memory: formatGigabytes(
                assessment.smallerMemoryQuant.estimated_memory_bytes,
                t,
              ),
            })}
          </button>
        </div>
      ) : null}
    </div>
  );
}

interface PreflightDownloadActionProps {
  assessment: PreflightAssessment;
  downloadBlocked: boolean;
  downloadError?: string;
  host: CustomHostHeadroom;
  onStartDownload: (
    variant: CustomModelQuantVariant,
    acceptedRisk: boolean,
  ) => void;
  selectedQuant: CustomModelQuantVariant;
  startingDownload: boolean;
}

export function PreflightDownloadAction({
  assessment,
  downloadBlocked,
  downloadError,
  host,
  onStartDownload,
  selectedQuant,
  startingDownload,
}: PreflightDownloadActionProps) {
  const t = useT();

  return (
    <div className="mt-3 flex flex-col gap-2">
      {!assessment.diskOk ? (
        <Button className="w-full" disabled tone="primary">
          {t(cm.insufficientDiskCta, {
            required: formatGigabytes(assessment.diskRequiredBytes, t),
          })}
        </Button>
      ) : selectedQuant.already_installed ? (
        <Button className="w-full" disabled tone="subtle">
          <Icon icon={CheckmarkCircle02Icon} size={15} />
          {t(cm.alreadyInstalledCta, { label: selectedQuant.label })}
        </Button>
      ) : assessment.requiresEscapeHatch ? (
        <div className="space-y-2.5 rounded-xl bg-[var(--app-status-warning-surface)]/75 p-3">
          <div className="flex items-start gap-2 text-xs text-app-warning">
            <Icon className="mt-0.5 shrink-0" icon={Alert02Icon} size={15} />
            <span>
              {host.activeCuratedModel ? (
                <RichMessage
                  message={cm.escapeHatchNoticeWithActive}
                  tags={{
                    strong: (text) => (
                      <strong className="font-medium text-foreground">
                        {text}
                      </strong>
                    ),
                  }}
                  values={{ activeModel: host.activeCuratedModel.name }}
                />
              ) : (
                <RichMessage
                  message={cm.escapeHatchNoticeStandalone}
                  tags={{
                    strong: (text) => (
                      <strong className="font-medium text-foreground">
                        {text}
                      </strong>
                    ),
                  }}
                />
              )}
            </span>
          </div>
          <Button
            className="w-full"
            data-voice-risk="confirm"
            disabled={downloadBlocked}
            loading={startingDownload}
            onClick={() => onStartDownload(selectedQuant, true)}
            tone="subtle"
          >
            {startingDownload ? null : <Icon icon={Download01Icon} size={14} />}
            {t(startingDownload ? cm.startingDownloadCta : cm.installAnywayCta)}
          </Button>
        </div>
      ) : (
        <Button
          className="w-full"
          disabled={downloadBlocked}
          loading={startingDownload}
          onClick={() => onStartDownload(selectedQuant, false)}
          tone="primary"
        >
          {startingDownload ? null : <Icon icon={Download01Icon} size={14} />}
          {startingDownload
            ? t(cm.startingDownloadCta)
            : t(cm.downloadInstallCta, {
                label: selectedQuant.label,
                size: formatGigabytes(
                  selectedQuant.total_download_bytes + host.engineDownloadBytes,
                  t,
                ),
              })}
        </Button>
      )}

      {downloadError ? (
        <FormFeedback tone="danger">{downloadError}</FormFeedback>
      ) : null}

      <p className="flex items-center gap-1.5 text-xs text-muted-foreground">
        <Icon className="shrink-0" icon={Shield01Icon} size={13} />
        {t(cm.standbyFooterNote)}
      </p>
    </div>
  );
}
