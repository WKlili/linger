import {
  ArrowLeft01Icon,
  InformationCircleIcon,
  PauseIcon,
  PlayIcon,
  SecurityLockIcon,
} from "@hugeicons/core-free-icons";
import { useEffect, useId, useRef, useState } from "react";
import { Link } from "react-router";

import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { Hint } from "@/features/local-computer/computer-hint";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import { ComputerPicker, type ComputerPickerOption } from "../computer-picker";
import { formatTokPerSec } from "./monitor-math";
import { localModelMonitorMessages as m } from "./monitor.messages";
import type {
  LocalModelTelemetryProvenance,
  LocalModelTelemetryProvenanceBasis,
  LocalModelTelemetrySnapshot,
  MonitorStreamPhase,
} from "./monitor-types";

export interface MonitorHeaderProps {
  readonly computerId?: string;
  readonly computerOptions: readonly ComputerPickerOption[];
  readonly hiddenPaused: boolean;
  readonly modelsHref: string;
  readonly onSelectComputer: (computerId: string) => void;
  readonly onTogglePaused: () => void;
  readonly paused: boolean;
  readonly phase: MonitorStreamPhase;
  readonly showComputerPicker: boolean;
  readonly snapshot: LocalModelTelemetrySnapshot | null;
}

export function MonitorHeader({
  computerId,
  computerOptions,
  hiddenPaused,
  modelsHref,
  onSelectComputer,
  onTogglePaused,
  paused,
  phase,
  showComputerPicker,
  snapshot,
}: MonitorHeaderProps) {
  const t = useT();
  const [sourcesOpen, setSourcesOpen] = useState(false);
  const sourcesRef = useRef<HTMLDivElement>(null);
  const sourcesPanelId = useId();

  useEffect(() => {
    if (!sourcesOpen) return;
    function onPointerDown(event: PointerEvent) {
      if (
        sourcesRef.current &&
        !sourcesRef.current.contains(event.target as Node)
      ) {
        setSourcesOpen(false);
      }
    }
    function onKeyDown(event: KeyboardEvent) {
      if (event.key === "Escape") setSourcesOpen(false);
    }
    document.addEventListener("pointerdown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [sourcesOpen]);

  const statusPill = resolveHeaderStatusPill({
    hiddenPaused,
    paused,
    phase,
    snapshot,
    t,
  });

  const canPause =
    phase === "live" ||
    phase === "paused" ||
    phase === "connecting" ||
    Boolean(snapshot);

  return (
    <header className="flex flex-col gap-2">
      <div>
        <Link
          className="inline-flex items-center gap-1 rounded-md py-0.5 text-xs font-medium text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          to={modelsHref}
        >
          <Icon icon={ArrowLeft01Icon} size={13} />
          {t(m.backToModels)}
        </Link>
      </div>

      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex min-w-0 flex-wrap items-center gap-2.5">
          <h1 className="min-w-0 text-2xl tracking-[-0.025em] text-foreground">
            {t(m.pageTitle)}
          </h1>
          <span
            className={cn(
              "inline-flex h-6 shrink-0 items-center gap-1.5 rounded-full px-2.5 text-xs font-medium tabular-nums",
              statusPill.surfaceClass,
            )}
            role="status"
          >
            <span className="relative flex size-1.5 shrink-0">
              {statusPill.pulse ? (
                <span
                  aria-hidden="true"
                  className={cn(
                    "absolute -inset-0.5 rounded-full opacity-50 animate-ping motion-reduce:animate-none",
                    statusPill.dotClass,
                  )}
                />
              ) : null}
              <span
                aria-hidden="true"
                className={cn(
                  "relative block size-1.5 rounded-full",
                  statusPill.dotClass,
                )}
              />
            </span>
            <span>{statusPill.label}</span>
          </span>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {showComputerPicker && computerId ? (
            <ComputerPicker
              onSelect={onSelectComputer}
              options={computerOptions}
              value={computerId}
            />
          ) : null}

          <Hint
            align="end"
            className="rounded-full"
            focusable
            placement="bottom"
            text={t(m.onDeviceTooltip)}
          >
            <span className="inline-flex h-7 items-center gap-1.5 rounded-full bg-muted/65 px-2.5 text-[11px] font-medium text-muted-foreground ring-1 ring-border/70">
              <Icon
                className="text-[var(--monitor-emerald)]"
                icon={SecurityLockIcon}
                size={12}
              />
              <span className="whitespace-nowrap">{t(m.onDeviceBadge)}</span>
            </span>
          </Hint>

          {canPause ? (
            <Button
              aria-pressed={paused}
              onClick={onTogglePaused}
              size="compact"
              tone="subtle"
            >
              <Icon icon={paused ? PlayIcon : PauseIcon} size={13} />
              <span>{t(paused ? m.resumeStream : m.pauseStream)}</span>
            </Button>
          ) : null}

          {snapshot ? (
            <div className="relative" ref={sourcesRef}>
              <Button
                aria-controls={sourcesPanelId}
                aria-expanded={sourcesOpen}
                onClick={() => setSourcesOpen((open) => !open)}
                size="compact"
                tone="subtle"
              >
                <Icon icon={InformationCircleIcon} size={13} />
                <span>{t(m.sourcesButton)}</span>
              </Button>
              {sourcesOpen ? (
                <ProvenancePopover
                  id={sourcesPanelId}
                  provenance={snapshot.provenance}
                />
              ) : null}
            </div>
          ) : null}
        </div>
      </div>
    </header>
  );
}

interface StatusPillPresentation {
  readonly dotClass: string;
  readonly label: string;
  readonly pulse: boolean;
  readonly surfaceClass: string;
}

function resolveHeaderStatusPill({
  hiddenPaused,
  paused,
  phase,
  snapshot,
  t,
}: {
  readonly hiddenPaused: boolean;
  readonly paused: boolean;
  readonly phase: MonitorStreamPhase;
  readonly snapshot: LocalModelTelemetrySnapshot | null;
  readonly t: ReturnType<typeof useT>;
}): StatusPillPresentation {
  if (phase === "offline") {
    return {
      dotClass: "bg-muted-foreground/50",
      label: t(m.statusOffline),
      pulse: false,
      surfaceClass: "bg-muted text-muted-foreground",
    };
  }
  if (phase === "unsupported") {
    return {
      dotClass: "bg-[var(--monitor-amber)]",
      label: t(m.statusUnsupported),
      pulse: false,
      surfaceClass:
        "bg-[var(--monitor-amber-soft)] text-[var(--monitor-amber)]",
    };
  }
  if (phase === "forbidden") {
    return {
      dotClass: "bg-[var(--monitor-amber)]",
      label: t(m.statusForbidden),
      pulse: false,
      surfaceClass:
        "bg-[var(--monitor-amber-soft)] text-[var(--monitor-amber)]",
    };
  }
  if (phase === "not_found") {
    return {
      dotClass: "bg-muted-foreground/50",
      label: t(m.statusNotFound),
      pulse: false,
      surfaceClass: "bg-muted text-muted-foreground",
    };
  }
  if (paused || hiddenPaused || phase === "paused") {
    return {
      dotClass: "bg-[var(--monitor-amber)]",
      label: t(hiddenPaused ? m.hiddenPausedBadge : m.statusPaused),
      pulse: false,
      surfaceClass: "bg-muted text-muted-foreground",
    };
  }
  if (phase === "error") {
    return {
      dotClass: "bg-[var(--monitor-crimson)]",
      label: t(m.statusError),
      pulse: false,
      surfaceClass:
        "bg-[var(--monitor-crimson-soft)] text-[var(--monitor-crimson)]",
    };
  }
  if (!snapshot || phase === "connecting") {
    return {
      dotClass: "bg-muted-foreground/60",
      label: t(m.statusConnecting),
      pulse: true,
      surfaceClass: "bg-muted text-muted-foreground",
    };
  }

  const engineState = snapshot.engine_state;
  const queued = snapshot.active_model?.queued_requests ?? 0;

  if (engineState === "generating") {
    const decodeNow = snapshot.speed.decode_now_tok_s;
    return {
      dotClass: "bg-[var(--monitor-emerald)]",
      label:
        decodeNow != null && decodeNow > 0
          ? t(m.statusGenerating, { speed: formatTokPerSec(decodeNow) })
          : t(m.statusGeneratingActive),
      pulse: true,
      surfaceClass:
        "bg-[var(--monitor-emerald-soft)] text-[var(--monitor-emerald)]",
    };
  }

  if (engineState === "reading") {
    const read = snapshot.active_model?.prompt_read ?? 0;
    const total = snapshot.active_model?.prompt_total ?? 0;
    const pct = total > 0 ? Math.min(100, Math.round((read / total) * 100)) : 0;
    return {
      dotClass: "bg-[var(--monitor-teal)]",
      label:
        total > 0
          ? t(m.statusReading, { percent: String(pct) })
          : t(m.statusReadingActive),
      pulse: true,
      surfaceClass: "bg-[var(--monitor-teal-soft)] text-[var(--monitor-teal)]",
    };
  }

  if (queued > 0) {
    return {
      dotClass: "bg-[var(--monitor-amber)]",
      label: t(m.statusQueued, { count: String(queued) }),
      pulse: true,
      surfaceClass:
        "bg-[var(--monitor-amber-soft)] text-[var(--monitor-amber)]",
    };
  }

  if (engineState === "unloaded") {
    return {
      dotClass: "bg-muted-foreground/50",
      label: t(m.statusUnloaded),
      pulse: false,
      surfaceClass: "bg-muted text-muted-foreground",
    };
  }

  return {
    dotClass: "bg-[var(--monitor-emerald)]",
    label: t(m.statusIdle),
    pulse: false,
    surfaceClass: "bg-muted text-foreground/85",
  };
}

function ProvenancePopover({
  id,
  provenance,
}: {
  readonly id: string;
  readonly provenance: LocalModelTelemetryProvenance;
}) {
  const t = useT();
  const rows: readonly {
    readonly basis: LocalModelTelemetryProvenanceBasis;
    readonly key: string;
    readonly label: string;
  }[] = [
    { basis: provenance.engine, key: "engine", label: t(m.provenanceEngine) },
    { basis: provenance.speed, key: "speed", label: t(m.provenanceSpeed) },
    {
      basis: provenance.context_fill,
      key: "context_fill",
      label: t(m.provenanceContextFill),
    },
    { basis: provenance.gpu, key: "gpu", label: t(m.provenanceGpu) },
    { basis: provenance.pcie, key: "pcie", label: t(m.provenancePcie) },
    { basis: provenance.cpu, key: "cpu", label: t(m.provenanceCpu) },
    { basis: provenance.memory, key: "memory", label: t(m.provenanceMemory) },
    { basis: provenance.disk, key: "disk", label: t(m.provenanceDisk) },
    {
      basis: provenance.requests,
      key: "requests",
      label: t(m.provenanceRequests),
    },
  ];

  return (
    <div
      aria-label={t(m.sourcesTitle)}
      className="absolute right-0 z-30 mt-2 w-64 rounded-2xl bg-popover p-3.5 shadow-lg ring-1 ring-border/75"
      id={id}
      role="region"
    >
      <p className="text-xs font-semibold text-foreground">
        {t(m.sourcesTitle)}
      </p>
      <p className="mt-0.5 text-[11px] leading-snug text-muted-foreground">
        {t(m.sourcesDescription)}
      </p>
      <dl className="mt-3 space-y-1.5">
        {rows.map((row) => (
          <div
            className="flex items-center justify-between gap-2 text-xs"
            key={row.key}
          >
            <dt className="text-muted-foreground">{row.label}</dt>
            <dd>
              <ProvenanceBadge basis={row.basis} />
            </dd>
          </div>
        ))}
      </dl>
    </div>
  );
}

function ProvenanceBadge({
  basis,
}: {
  readonly basis: LocalModelTelemetryProvenanceBasis;
}) {
  const t = useT();
  const label =
    basis === "live"
      ? t(m.basisLive)
      : basis === "measured"
        ? t(m.basisMeasured)
        : basis === "estimate"
          ? t(m.basisEstimate)
          : t(m.basisUnavailable);
  const toneClass =
    basis === "live"
      ? "bg-[var(--monitor-emerald-soft)] text-[var(--monitor-emerald)]"
      : basis === "measured"
        ? "bg-[var(--monitor-sky-soft)] text-[var(--monitor-sky)]"
        : basis === "estimate"
          ? "bg-[var(--monitor-amber-soft)] text-[var(--monitor-amber)]"
          : "bg-muted text-muted-foreground";
  return (
    <span
      className={cn(
        "inline-flex rounded-full px-2 py-0.5 text-[10px] font-medium",
        toneClass,
      )}
    >
      {label}
    </span>
  );
}
