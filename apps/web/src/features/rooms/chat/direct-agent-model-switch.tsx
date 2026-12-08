import { ArrowDown01Icon } from "@hugeicons/core-free-icons";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { lazy, Suspense, useState } from "react";
import { Icon } from "@/components/ui/icon";
import { localComputersQueryOptions } from "@/features/local-computer/local-computer-queries";
import { customModelsMessages } from "@/features/local-models/custom-models.messages";
import {
  localModelsQueryOptions,
  tenantLocalModelsQueryKey,
} from "@/features/local-models/local-models-queries";
import { teamHubData } from "@/features/teamhub/teamhub-api";
import { type TeamHubClient } from "@/features/teamhub/teamhub-client";
import type { TeamHubTenantAgent } from "@/features/teamhub/teamhub-types";
import { useT } from "@/i18n/use-translation";
import { agentRuntimeMessages } from "../members/agent-runtime.messages";
import type { AgentRuntimeUpdateInput } from "../members/edit-agent-runtime-dialog";
import {
  reasoningEffortLabel,
  useResolvedAgentModelDisplay,
} from "../members/use-agent-model-selection";
import {
  anotherMeQueryKey,
  tenantAgentAvailabilityQueryKey,
  tenantAgentsQueryKey,
} from "../room-queries";
import "./direct-agent-model-switch.css";

const loadEditAgentRuntimeDialog = () =>
  import("../members/edit-agent-runtime-dialog");

const EditAgentRuntimeDialog = lazy(async () => ({
  default: (await loadEditAgentRuntimeDialog()).EditAgentRuntimeDialog,
}));

interface Props {
  client: TeamHubClient;
  currentActorId?: string;
  registration: TeamHubTenantAgent;
  tenantId: string;
  busy?: boolean;
}

export function DirectAgentModelSwitch(props: Props) {
  const { currentActorId, registration } = props;
  if (!currentActorId || registration.created_by.id !== currentActorId)
    return null;
  return <RuntimeSettingsEntry {...props} />;
}

function RuntimeSettingsEntry({ client, registration, tenantId, busy }: Props) {
  const t = useT();
  const queryClient = useQueryClient();
  const [open, setOpen] = useState(false);
  const effort = registration.runtime.reasoning_effort;
  const { engineBadge, isCustom, label, tooltip } =
    useResolvedAgentModelDisplay(client, tenantId, registration.runtime);
  const effortLabel = effort ? reasoningEffortLabel(effort, t) : undefined;
  const visibleSummary =
    label && engineBadge ? `${label} · ${engineBadge.label}` : label;
  const thinkingSuffix = effortLabel
    ? t(agentRuntimeMessages.thinkingTooltip, { effort: effortLabel })
    : undefined;
  const triggerTooltip =
    thinkingSuffix && (tooltip || visibleSummary)
      ? `${tooltip ?? visibleSummary} · ${thinkingSuffix}`
      : tooltip;
  const triggerAriaLabel =
    thinkingSuffix && visibleSummary
      ? `${visibleSummary} · ${thinkingSuffix}`
      : undefined;

  function preloadDialog() {
    void loadEditAgentRuntimeDialog().catch(() => {});
    void queryClient.prefetchQuery({
      ...localComputersQueryOptions(client, tenantId),
      staleTime: 30_000,
    });
    const placement = registration.runtime.placement;
    const modelId = registration.runtime.model;
    const isLocalLibraryPi =
      placement?.type === "local" &&
      placement.runtime_type === "pi" &&
      Boolean(placement.computer_id) &&
      (modelId.startsWith("localmodels-lib-") ||
        modelId.startsWith("localmodels-library/") ||
        modelId === "pi-default" ||
        modelId === "localmodels/localmodels-agent");
    if (isLocalLibraryPi && placement.computer_id) {
      void queryClient.prefetchQuery({
        ...localModelsQueryOptions(client, tenantId, placement.computer_id),
        staleTime: 30_000,
      });
    }
  }

  const update = useMutation({
    mutationFn: (input: AgentRuntimeUpdateInput) =>
      teamHubData(
        client.api.PATCH("/v0/tenants/{tenantId}/agents/{agentId}", {
          params: { path: { tenantId, agentId: registration.actor.id } },
          body: {
            ...input,
            expected_configuration_revision:
              registration.configuration_revision,
          },
        }),
      ),
    onSuccess: (updated) => {
      queryClient.setQueryData(
        tenantAgentsQueryKey(tenantId),
        (current: { items: TeamHubTenantAgent[] } | undefined) =>
          current
            ? {
                ...current,
                items: current.items.map((item) =>
                  item.actor.id === updated.actor.id
                    ? { ...item, ...updated }
                    : item,
                ),
              }
            : current,
      );
      void Promise.all([
        queryClient.invalidateQueries({
          queryKey: tenantAgentsQueryKey(tenantId),
        }),
        queryClient.invalidateQueries({
          queryKey: tenantAgentAvailabilityQueryKey(tenantId),
        }),
        queryClient.invalidateQueries({
          queryKey: anotherMeQueryKey(tenantId),
        }),
        queryClient.invalidateQueries({
          queryKey: tenantLocalModelsQueryKey(tenantId),
        }),
      ]);
      setOpen(false);
    },
  });
  return (
    <div className="agent-model-switch">
      <button
        aria-expanded={open}
        aria-haspopup="dialog"
        aria-label={triggerAriaLabel}
        className="agent-model-switch-trigger"
        onClick={() => {
          update.reset();
          setOpen(true);
        }}
        onFocus={preloadDialog}
        onPointerEnter={preloadDialog}
        title={triggerTooltip}
        type="button"
      >
        <span className="agent-model-switch-trigger-label">{label}</span>
        {isCustom ? (
          <span
            className="ml-1 inline-flex h-[18px] shrink-0 items-center rounded-full bg-muted px-1.5 text-[10px] font-medium leading-none text-muted-foreground"
            data-model-custom=""
          >
            {t(customModelsMessages.customModelBadge)}
          </span>
        ) : null}
        {/* A long model label shortens with an ellipsis while engine badge and chevron stay pinned. */}
        {engineBadge ? (
          <>
            {" "}
            <span
              className="agent-model-switch-trigger-engine"
              data-engine={engineBadge.engine}
              title={triggerTooltip ? undefined : engineBadge.title}
            >
              · {engineBadge.label}
            </span>
          </>
        ) : null}
        <Icon
          aria-hidden="true"
          className="agent-model-switch-trigger-chevron"
          icon={ArrowDown01Icon}
          size={13}
        />
      </button>
      {open ? (
        <Suspense fallback={null}>
          <EditAgentRuntimeDialog
            client={client}
            registration={registration}
            tenantId={tenantId}
            busy={busy}
            isPending={update.isPending}
            error={update.error?.message}
            onClose={() => {
              if (!update.isPending) setOpen(false);
            }}
            onSave={(input) => update.mutate(input)}
          />
        </Suspense>
      ) : null}
    </div>
  );
}
