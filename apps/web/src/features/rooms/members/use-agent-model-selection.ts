import {
  findRuntimeModelMatch,
  normalizeLocalPiModel,
  sameLocalPiModel,
} from "@linger/service-kit/local-pi-model";
import { useQuery } from "@tanstack/react-query";

import { localComputersQueryOptions } from "@/features/local-computer/local-computer-queries";
import {
  engineNameCopy,
  localModelEngineBadges,
  type LocalModelEngineBadge,
  stripEngineSuffix,
} from "@/features/local-models/local-model-engine";
import {
  type LocalModel,
  localModelsQueryOptions,
} from "@/features/local-models/local-models-queries";
import type { TeamHubClient } from "@/features/teamhub/teamhub-client";
import type {
  TeamHubAgentReasoningEffort,
  TeamHubTenantAgent,
} from "@/features/teamhub/teamhub-types";
import { translate, type Translate } from "@/i18n/language";
import type { Message } from "@/i18n/messages";
import { useT } from "@/i18n/use-translation";

import { composerMessages } from "../chat/composer.messages";
import { agentRuntimeMessages } from "./agent-runtime.messages";
import { runtimeModelLabel } from "./runtime-model-label";

export const reasoningEffortMessages: Readonly<Record<string, Message>> = {
  off: composerMessages.effortOff,
  none: composerMessages.effortNone,
  minimal: composerMessages.effortMinimal,
  low: composerMessages.effortLow,
  medium: composerMessages.effortMedium,
  high: composerMessages.effortHigh,
  xhigh: composerMessages.effortExtraHigh,
  max: composerMessages.effortMaximum,
  ultra: composerMessages.effortUltra,
};

const fidelityMessages: Readonly<
  Record<NonNullable<LocalModel["quant_fidelity"]>, Message<string>>
> = {
  balanced: agentRuntimeMessages.quantFidelityBalanced,
  compact: agentRuntimeMessages.quantFidelityCompact,
  high_fidelity_compact: agentRuntimeMessages.quantFidelityHighFidelityCompact,
  near_lossless: agentRuntimeMessages.quantFidelityNearLossless,
  ultra_compact: agentRuntimeMessages.quantFidelityUltraCompact,
};

/** The effort's name; a component passes its own `t` to follow the language. */
export function reasoningEffortLabel(
  value: TeamHubAgentReasoningEffort,
  t: Translate = translate,
) {
  const message = Object.hasOwn(reasoningEffortMessages, value)
    ? reasoningEffortMessages[value]
    : undefined;
  if (message) return t(message);
  const words = value.replace(/[_-]+/g, " ").trim();
  return words ? words.charAt(0).toUpperCase() + words.slice(1) : value;
}

export { normalizeLocalPiModel };

/** Clean base title for a local Pi model so narrow triggers do not clip mid-quant. */
export function localPiBaseName(
  model: Pick<
    LocalModel,
    "display_name" | "engine" | "engine_display_name" | "name" | "quant"
  >,
): string {
  const explicit = model.display_name?.trim();
  if (explicit) return explicit;
  const name = stripEngineSuffix(model.name.trim(), model);
  if (model.quant) {
    const open = name.lastIndexOf(" (");
    if (open > 0 && name.endsWith(")")) {
      const trailing = name.slice(open + 2, -1);
      const normalize = (value: string) =>
        value.toLowerCase().replace(/[\s_-]+/g, "");
      if (normalize(trailing) === normalize(model.quant)) {
        return name.slice(0, open).trimEnd();
      }
    }
  }
  return name;
}

/** Full runtime summary tooltip for a local Pi model: name, quant, engine, context, and load status. */
export function localPiModelTooltip(model: LocalModel, t: Translate): string {
  const parts: string[] = [localPiBaseName(model)];
  const fidelity =
    model.quant_fidelity &&
    Object.hasOwn(fidelityMessages, model.quant_fidelity)
      ? t(fidelityMessages[model.quant_fidelity])
      : undefined;
  if (fidelity && model.quant) {
    parts.push(`${fidelity} · ${model.quant}`);
  } else if (model.quant) {
    parts.push(model.quant);
  }
  const engine = engineNameCopy(model);
  if (engine) parts.push(engine);
  const contextTokens =
    model.effective_posture?.context_tokens ?? model.context_tokens;
  if (contextTokens >= 1024) {
    parts.push(
      t(agentRuntimeMessages.modelContextKiloTokens, {
        thousands: Math.round(contextTokens / 1024),
      }),
    );
  }
  return parts.join(" · ");
}

export interface ResolvedAgentModelDisplay {
  readonly engineBadge?: LocalModelEngineBadge;
  readonly isCustom?: boolean;
  readonly label?: string;
  readonly localModel?: LocalModel;
  readonly tooltip?: string;
}

/**
 * Resolves the human-readable model label, optional local engine badge,
 * custom-origin flag, and full runtime hover tooltip for an Agent's current
 * runtime. Prefers clean `display_name` when present so narrow triggers do not
 * clip mid-quant while keeping quantization, engine, and context window in the
 * tooltip.
 */
export function useResolvedAgentModelDisplay(
  client: TeamHubClient,
  tenantId: string,
  runtime: TeamHubTenantAgent["runtime"] | undefined,
): ResolvedAgentModelDisplay {
  const t = useT();
  const placement = runtime?.placement;
  const computerId =
    placement?.type === "local" ? placement.computer_id : undefined;
  const computers = useQuery({
    ...localComputersQueryOptions(client, tenantId),
    enabled: Boolean(computerId),
  });
  const runtimeModels = computers.data?.items
    .find((item) => item.computer_id === computerId)
    ?.runtimes.find((item) => item.type === placement?.runtime_type)?.models;
  const catalogModel =
    placement?.runtime_type && runtime?.model
      ? findRuntimeModelMatch(
          runtimeModels,
          placement.runtime_type,
          runtime.model,
        )
      : undefined;
  const catalogLabel = catalogModel && runtimeModelLabel(catalogModel, t);
  const resolvedPiModel =
    placement?.runtime_type === "pi"
      ? normalizeLocalPiModel(catalogModel?.id ?? runtime?.model)
      : undefined;
  const isLocalLibraryPiModel = Boolean(
    placement?.runtime_type === "pi" &&
    computerId &&
    resolvedPiModel &&
    (resolvedPiModel.startsWith("localmodels-lib-") ||
      resolvedPiModel.startsWith("localmodels-library/")),
  );
  const localModels = useQuery({
    ...localModelsQueryOptions(client, tenantId, computerId ?? ""),
    enabled: isLocalLibraryPiModel,
  });
  // `enabled: false` still surfaces cached data from the Models page; gate it
  // here so non-Pi and BYOK Agents never read cached local-library rows.
  const activeLocalModels = isLocalLibraryPiModel
    ? localModels.data
    : undefined;
  const localModel =
    activeLocalModels?.available && resolvedPiModel
      ? activeLocalModels.models.find((item) =>
          sameLocalPiModel(item.model.pi_model, resolvedPiModel),
        )?.model
      : undefined;
  const engineBadge =
    activeLocalModels && resolvedPiModel
      ? localModelEngineBadges(activeLocalModels).get(resolvedPiModel)
      : undefined;
  const rawLabel =
    catalogLabel ??
    localModel?.name ??
    (runtime?.model
      ? runtimeModelLabel({ id: runtime.model, label: runtime.model }, t)
      : undefined);
  const explicitDisplayName = localModel?.display_name?.trim();
  const label = explicitDisplayName
    ? explicitDisplayName
    : rawLabel && engineBadge
      ? stripEngineSuffix(rawLabel, localModel ?? engineBadge.engine)
      : rawLabel;
  const tooltip = localModel ? localPiModelTooltip(localModel, t) : undefined;
  return {
    engineBadge,
    isCustom: localModel?.origin === "custom",
    label,
    localModel,
    tooltip,
  };
}

/**
 * Resolves the human-readable model label for an Agent's current runtime,
 * falling back to the Computer's local-models catalog for local Pi models not
 * yet reflected in the Computer runtime catalog.
 */
export function useResolvedAgentModelLabel(
  client: TeamHubClient,
  tenantId: string,
  runtime: TeamHubTenantAgent["runtime"],
): string;
export function useResolvedAgentModelLabel(
  client: TeamHubClient,
  tenantId: string,
  runtime: TeamHubTenantAgent["runtime"] | undefined,
): string | undefined;
export function useResolvedAgentModelLabel(
  client: TeamHubClient,
  tenantId: string,
  runtime: TeamHubTenantAgent["runtime"] | undefined,
): string | undefined {
  const { engineBadge, label } = useResolvedAgentModelDisplay(
    client,
    tenantId,
    runtime,
  );
  return label && engineBadge ? `${label} · ${engineBadge.label}` : label;
}
