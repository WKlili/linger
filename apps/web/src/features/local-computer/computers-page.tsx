import {
  useMutation,
  useQuery,
  useQueryClient,
  useSuspenseQuery,
} from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { useParams } from "react-router";

import { Add01Icon } from "@hugeicons/core-free-icons";
import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { modelSourceQueryOptions } from "@/features/local-models/model-source-queries";
import { tenantAgentsQueryOptions } from "@/features/rooms/room-queries";
import { requireRoomRouteParam } from "@/features/rooms/room-route-params";
import { SettingsPage } from "@/features/settings/settings-ui";
import { teamHubDone } from "@/features/teamhub/teamhub-api";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import type { TeamHubLocalComputerPage } from "@/features/teamhub/teamhub-types";
import { useT } from "@/i18n/use-translation";

import { ComputerBrowserConnection } from "./browser-connection/computer-browser-connection";
import { ComputerAppGrants } from "./computer-app-grants";
import { ComputerDetail } from "./computer-detail";
import { ConnectComputerDialog, NoComputers } from "./computer-empty-states";
import { computerSetupMessages } from "./computer-setup.messages";
import { computersMessages } from "./computers.messages";
import { useCliInstallAvailable, useDesktopComputer } from "./desktop-computer";
import { subscribeLocalComputerEnrollment } from "./local-computer-enrollment-events";
import {
  localComputersQueryKey,
  localComputersQueryOptions,
} from "./local-computer-queries";
import { RemoveComputerDialog } from "./remove-computer-dialog";

type LocalComputer = TeamHubLocalComputerPage["items"][number];

export function ComputersPage() {
  const t = useT();
  const { client } = useTeamHubRuntime();
  const queryClient = useQueryClient();
  const tenantId = requireRoomRouteParam(useParams().tenantId, "Tenant");

  const cliInstallAvailable = useCliInstallAvailable();
  const [setupOpen, setSetupOpen] = useState(false);
  const [expectedComputerId, setExpectedComputerId] = useState<string | null>(
    null,
  );
  const [knownComputerIds, setKnownComputerIds] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const [removeComputerId, setRemoveComputerId] = useState<string | null>(null);
  const { data: inventory } = useSuspenseQuery(
    localComputersQueryOptions(client, tenantId),
  );
  const { data: agents } = useSuspenseQuery(
    tenantAgentsQueryOptions(client, tenantId),
  );
  const desktop = useDesktopComputer();
  // On the desktop, wait to learn which Computer it runs on before picking one.
  const desktopPending = Boolean(desktop && !desktop.settled);
  const [shownComputerId, setShownComputerId] = useState<string | null>(null);
  const selectedComputer = desktopPending
    ? undefined
    : currentComputer(inventory.items, {
        desktopComputerId: desktop?.status?.computerId,
        enrolledComputerId: expectedComputerId,
        shownComputerId,
      });
  const selectedComputerId = selectedComputer?.computer_id ?? null;
  if (selectedComputerId && selectedComputerId !== shownComputerId) {
    setShownComputerId(selectedComputerId);
  }
  const removeComputer = inventory.items.find(
    (computer) => computer.computer_id === removeComputerId,
  );
  const selectedAgents = selectedComputer
    ? agents.items.filter(
        (agent) =>
          agent.runtime.placement?.type === "local" &&
          agent.runtime.placement.computer_id === selectedComputer.computer_id,
      )
    : [];
  const modelSource = useQuery({
    ...modelSourceQueryOptions(
      client,
      tenantId,
      selectedComputer?.computer_id ?? "",
    ),
    enabled: Boolean(selectedComputer && selectedComputer.status === "online"),
  });
  const removeAgents = removeComputer
    ? agents.items.filter(
        (agent) =>
          agent.runtime.placement?.type === "local" &&
          agent.runtime.placement.computer_id === removeComputer.computer_id,
      )
    : [];
  const removeMutation = useMutation({
    mutationFn: (computerId: string) =>
      teamHubDone(
        client.api.DELETE(
          "/v0/tenants/{tenantId}/local-computers/{computerId}",
          { params: { path: { tenantId, computerId } } },
        ),
      ),
    onSuccess: async () => {
      setRemoveComputerId(null);
      await queryClient.invalidateQueries({
        queryKey: localComputersQueryKey(tenantId),
      });
    },
  });
  const setupConnected =
    setupOpen &&
    inventory.items.some((computer) => {
      if (computer.status !== "online") return false;
      return expectedComputerId
        ? computer.computer_id === expectedComputerId
        : !knownComputerIds.has(computer.computer_id);
    });

  useEffect(
    () =>
      subscribeLocalComputerEnrollment((event) => {
        if (event.tenantId === tenantId)
          setExpectedComputerId(event.computerId);
      }),
    [tenantId],
  );

  function openSetup() {
    setExpectedComputerId(null);
    setKnownComputerIds(
      () => new Set(inventory.items.map(({ computer_id }) => computer_id)),
    );
    setSetupOpen(true);
  }

  function closeSetup() {
    setSetupOpen(false);
    setExpectedComputerId(null);
    setKnownComputerIds(() => new Set());
  }

  return (
    <>
      <SettingsPage
        actions={
          cliInstallAvailable && inventory.items.length ? (
            <Button
              aria-label={t(computerSetupMessages.label)}
              onClick={openSetup}
              size="compact"
              tone="subtle"
            >
              <Icon icon={Add01Icon} size={14} />
              {t(computersMessages.connect)}
            </Button>
          ) : null
        }
        aria-hidden={setupOpen ? true : undefined}
        title={t(computersMessages.pageTitle)}
      >
        <div className="min-w-0">
          {inventory.items.length === 0 ? (
            <NoComputers
              onConnect={cliInstallAvailable ? openSetup : undefined}
            />
          ) : selectedComputer ? (
            <ComputerDetail
              activeRuntime={modelSource.data?.status?.runtime}
              agents={selectedAgents}
              appGrants={
                <ComputerAppGrants
                  computerId={selectedComputer.computer_id}
                  tenantId={tenantId}
                />
              }
              browserConnection={
                <ComputerBrowserConnection
                  computerId={selectedComputer.computer_id}
                  online={selectedComputer.status === "online"}
                  tenantId={tenantId}
                />
              }
              cliInstallAvailable={cliInstallAvailable}
              computer={selectedComputer}
              key={selectedComputer.computer_id}
              localModelMonitorHref={`/t/${tenantId}/settings/models/monitor?computer=${encodeURIComponent(selectedComputer.computer_id)}`}
              localModelsHref={`/t/${tenantId}/settings/models?computer=${encodeURIComponent(selectedComputer.computer_id)}`}
              onConnect={cliInstallAvailable ? openSetup : undefined}
              onRemove={() => {
                removeMutation.reset();
                setRemoveComputerId(selectedComputer.computer_id);
              }}
              tenantId={tenantId}
            />
          ) : null}
        </div>
      </SettingsPage>

      {cliInstallAvailable && setupOpen ? (
        <ConnectComputerDialog
          tenantId={tenantId}
          connected={setupConnected}
          onClose={closeSetup}
          onDone={closeSetup}
        />
      ) : null}
      {removeComputer ? (
        <RemoveComputerDialog
          agents={removeAgents}
          computer={removeComputer}
          computers={inventory.items}
          error={removeMutation.error}
          onClose={() => setRemoveComputerId(null)}
          onConfirm={() => removeMutation.mutate(removeComputer.computer_id)}
          onConnect={
            cliInstallAvailable
              ? () => {
                  setRemoveComputerId(null);
                  openSetup();
                }
              : undefined
          }
          pending={removeMutation.isPending}
          tenantId={tenantId}
        />
      ) : null}
    </>
  );
}

/**
 * The page always shows one Computer: the one this desktop runs on, else one
 * just connected from this page, else the one already shown while it stays
 * online (or nothing else is), else the online one seen most recently, else
 * the one seen most recently. Heartbeats from other Computers never move it.
 * Other Computers stay enrolled; signing in on a new Computer makes it current.
 */
function currentComputer(
  computers: readonly LocalComputer[],
  {
    desktopComputerId,
    enrolledComputerId,
    shownComputerId,
  }: {
    desktopComputerId: string | undefined;
    enrolledComputerId: string | null;
    shownComputerId: string | null;
  },
): LocalComputer | undefined {
  const byId = (id: string | null | undefined) =>
    id ? computers.find((computer) => computer.computer_id === id) : undefined;
  const desktop = byId(desktopComputerId) ?? byId(enrolledComputerId);
  if (desktop) return desktop;
  const anyOnline = computers.some((computer) => computer.status === "online");
  const shown = byId(shownComputerId);
  if (shown && (shown.status === "online" || !anyOnline)) return shown;
  const byLastSeen = [...computers].sort((a, b) => lastSeen(b) - lastSeen(a));
  return (
    byLastSeen.find((computer) => computer.status === "online") ?? byLastSeen[0]
  );
}

// RFC 3339 times with and without fractional seconds do not sort as strings.
function lastSeen(computer: LocalComputer): number {
  const time = computer.last_seen_at ? Date.parse(computer.last_seen_at) : NaN;
  return Number.isNaN(time) ? 0 : time;
}
