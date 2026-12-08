import { Tick02Icon } from "@hugeicons/core-free-icons";
import type { ReactNode } from "react";
import { normalizeLocalPiModel } from "@linger/service-kit/local-pi-model";

import { Icon } from "@/components/ui/icon";
import { Select } from "@/components/ui/select";
import { customModelsMessages } from "@/features/local-models/custom-models.messages";
import {
  engineNameCopy,
  isAcceleratedEngine,
  stripEngineSuffix,
} from "@/features/local-models/local-model-engine";
import type {
  LocalModel,
  LocalModelsView,
} from "@/features/local-models/local-models-queries";
import { useT } from "@/i18n/use-translation";

import type { LocalComputer } from "./agent-move-target";
import { agentRuntimeMessages } from "./agent-runtime.messages";
import type { FormattedRuntimeModel } from "./runtime-model-label";
import {
  localPiBaseName,
  localPiModelTooltip,
} from "./use-agent-model-selection";

/* The pieces Runtime settings and Create local agent share: a row per
   setting with the product's Select, and the structured model/status choices
   shown inside them. */

export type StatusTone = "ok" | "off" | "warn";

const statusDotClass: Record<StatusTone, string> = {
  off: "bg-muted-foreground/50",
  ok: "bg-[var(--app-status-success-text)]",
  warn: "bg-[var(--app-status-warning-text)]",
};

export function StatusDot({ tone }: { tone: StatusTone }) {
  return (
    <span
      aria-hidden="true"
      className={`size-[7px] shrink-0 rounded-full ${statusDotClass[tone]}`}
    />
  );
}

/** A Computer's connection as a dot, with the words when it isn't simply
 * online or when `labelled` asks for them. */
export function ComputerStatus({
  computer,
  labelled = false,
}: {
  computer: LocalComputer;
  labelled?: boolean;
}) {
  const t = useT();
  const online = computer.status === "online";
  const tone: StatusTone = computer.upgrade_required
    ? "warn"
    : online
      ? "ok"
      : "off";
  const words = computer.upgrade_required
    ? t(
        online
          ? agentRuntimeMessages.onlineUpgrade
          : agentRuntimeMessages.offlineUpgrade,
      )
    : online
      ? t(agentRuntimeMessages.online)
      : t(agentRuntimeMessages.offline);
  return (
    <>
      <StatusDot tone={tone} />
      {labelled || tone !== "ok" ? (
        <span
          className={
            labelled
              ? undefined
              : "truncate text-xs font-normal text-muted-foreground"
          }
        >
          {words}
        </span>
      ) : (
        <span className="sr-only">{words}</span>
      )}
    </>
  );
}

/**
 * One setting as a row: its name on the left and the product's Select on
 * the right, whose choices open in the shared floating list.
 */
export function SettingSelect({
  "aria-label": ariaLabel,
  children,
  disabled = false,
  label,
  onValueChange,
  placeholder,
  popupClassName,
  value,
}: {
  "aria-label": string;
  children: ReactNode;
  disabled?: boolean;
  label: string;
  onValueChange: (value: string) => void;
  placeholder?: string;
  popupClassName?: string;
  value: string;
}) {
  return (
    <div className="flex items-center gap-3 py-0.5">
      <span className="w-28 shrink-0 whitespace-nowrap pl-2.5 text-sm text-muted-foreground">
        {label}
      </span>
      <Select
        aria-label={ariaLabel}
        className="w-full min-w-0 flex-1"
        disabled={disabled}
        onValueChange={onValueChange}
        placeholder={placeholder}
        popupClassName={popupClassName}
        value={value}
      >
        {children}
      </Select>
    </div>
  );
}

/** A choice's content: an optional mark, its name, and its status after it. */
export function ChoiceLabel({
  leading,
  name,
  status,
}: {
  leading?: ReactNode;
  name: string;
  status?: ReactNode;
}) {
  return (
    <span className="flex min-w-0 items-center gap-2">
      {leading}
      <span className="min-w-0 truncate">{name}</span>
      {status ? (
        <span className="flex shrink-0 items-center gap-1.5 pl-1 text-xs text-muted-foreground">
          {status}
        </span>
      ) : null}
    </span>
  );
}

/**
 * Index of installed/reported local models by normalized `pi_model`, used by
 * Pi model pickers to surface quantization, engine, and loaded/standby state.
 */
export function localPiModelMap(
  localModels: LocalModelsView | undefined,
): ReadonlyMap<string, LocalModel> {
  const byId = new Map<string, LocalModel>();
  if (!localModels?.available) return byId;
  for (const entry of localModels.models) {
    if (entry.model.pi_model) {
      byId.set(normalizeLocalPiModel(entry.model.pi_model), entry.model);
    }
  }
  return byId;
}

/** Whether a set of local Pi models spans multiple inference engines. */
export function hasMultipleLocalPiEngines(
  models: ReadonlyMap<string, LocalModel> | undefined,
): boolean {
  if (!models || models.size < 2) return false;
  const engines = new Set<string>();
  for (const model of models.values()) {
    const engine = engineNameCopy(model);
    if (engine) engines.add(engine);
  }
  return engines.size > 1;
}

interface RuntimeModelChoiceProps {
  readonly formatted: FormattedRuntimeModel;
  readonly localModel: LocalModel | undefined;
  readonly showStandardEngine?: boolean;
}

function useRuntimeModelChoiceParts({
  formatted,
  localModel,
  showStandardEngine = false,
}: RuntimeModelChoiceProps) {
  const t = useT();
  if (localModel) {
    const accelerated = isAcceleratedEngine(localModel);
    const engine = engineNameCopy(localModel);
    const showEngine = Boolean(engine && (accelerated || showStandardEngine));
    const displayName = localModel.display_name
      ? localPiBaseName(localModel)
      : showEngine
        ? stripEngineSuffix(formatted.name, localModel)
        : formatted.name;
    // A local model shows no quantization and no running state: choosing it
    // is enough, since it starts when the Agent first needs it.
    return {
      accelerated,
      displayName,
      engine,
      isCustom: localModel.origin === "custom",
      isDefault: formatted.isDefault,
      localModel,
      quantAttr: undefined,
      quantLabel: undefined,
      showEngine,
      subtitle: t(agentRuntimeMessages.localModelSource),
      tooltip: localPiModelTooltip(localModel, t),
    };
  }

  return {
    accelerated: false,
    displayName: formatted.name,
    engine: undefined,
    isCustom: false,
    isDefault: formatted.isDefault,
    localModel: undefined,
    quantAttr: formatted.quant,
    quantLabel: formatted.quantBadge,
    showEngine: false,
    subtitle: formatted.subtitle,
    tooltip: formatted.rawId || undefined,
  };
}

function RuntimeModelBadges({
  accelerated,
  engine,
  isCustom,
  isDefault,
  localModel,
  quantAttr,
  quantLabel,
  showEngine,
}: ReturnType<typeof useRuntimeModelChoiceParts>) {
  const t = useT();
  const hasAny = isDefault || isCustom || quantLabel || (showEngine && engine);
  if (!hasAny) return null;
  return (
    <span className="flex shrink-0 items-center gap-1.5">
      {isDefault ? (
        <span
          className="inline-flex h-[19px] shrink-0 items-center rounded-full bg-muted px-[7px] text-[11px] font-[470] leading-none text-muted-foreground"
          data-model-default=""
          data-model-pill=""
        >
          {t(agentRuntimeMessages.defaultModelBadge)}
        </span>
      ) : null}
      {isCustom ? (
        <span
          className="inline-flex h-[19px] shrink-0 items-center rounded-full bg-muted px-[7px] text-[11px] font-[470] leading-none text-muted-foreground"
          data-model-custom=""
          data-model-pill=""
        >
          {t(customModelsMessages.customModelBadge)}
        </span>
      ) : null}
      {quantLabel ? (
        <span
          className="inline-flex h-[19px] shrink-0 items-center rounded-full bg-muted px-[7px] font-mono text-[10px] font-[470] leading-none text-muted-foreground"
          data-model-pill=""
          data-model-quant={quantAttr ?? quantLabel}
        >
          {quantLabel}
        </span>
      ) : null}
      {showEngine && engine ? (
        <span
          className={
            accelerated
              ? "inline-flex h-5 shrink-0 items-center rounded-full border border-[var(--app-card-info-border)] bg-[var(--app-mention-surface)] px-2 text-[11px] font-medium text-app-info"
              : "inline-flex h-5 shrink-0 items-center rounded-full bg-muted/70 px-2 text-[11px] font-medium text-muted-foreground"
          }
          data-engine={localModel?.engine}
          data-model-engine={localModel?.engine ?? engine}
          title={localModel?.engine_label ?? engine}
        >
          {engine}
        </span>
      ) : null}
    </span>
  );
}

/**
 * Single-line collapsed trigger content for Model pickers: clean human name
 * (ellipsis on overflow) plus optional quiet Default/quant/engine pills.
 */
export function RuntimeModelTriggerLabel(props: RuntimeModelChoiceProps) {
  const parts = useRuntimeModelChoiceParts(props);
  return (
    <span className="flex min-w-0 items-center gap-2" title={parts.tooltip}>
      <span className="min-w-0 truncate">{parts.displayName}</span>
      <RuntimeModelBadges {...parts} />
    </span>
  );
}

/**
 * Structured two-line Model option row: clean 13px primary name + quiet
 * Default/quant pills on line 1, subtle 11px monospace identifier or local
 * summary on line 2, and a right-aligned checkmark when selected.
 */
export function RuntimeModelOption({
  selected = false,
  ...props
}: RuntimeModelChoiceProps & { readonly selected?: boolean }) {
  const parts = useRuntimeModelChoiceParts(props);
  return (
    <span
      className="flex w-full min-w-0 items-center justify-between gap-2.5"
      title={parts.tooltip}
    >
      <span className="flex min-w-0 flex-1 flex-col">
        <span className="flex min-w-0 items-center gap-[7px]">
          <span className="min-w-0 truncate text-[13px] font-[580] leading-[1.35] text-foreground">
            {parts.displayName}
          </span>
          <RuntimeModelBadges {...parts} />
        </span>
        {parts.subtitle ? (
          <span className="mt-px min-w-0 truncate font-mono text-[11px] leading-[1.3] text-muted-foreground opacity-85">
            {parts.subtitle}
          </span>
        ) : null}
      </span>
      {selected ? (
        <span
          aria-hidden="true"
          className="flex shrink-0 items-center text-foreground"
        >
          <Icon icon={Tick02Icon} size={14} />
        </span>
      ) : null}
    </span>
  );
}
