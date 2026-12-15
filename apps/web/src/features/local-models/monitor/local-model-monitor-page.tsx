import {
  Alert02Icon,
  RefreshIcon,
  WifiDisconnected01Icon,
} from "@hugeicons/core-free-icons";
import { useQuery } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { Link, useParams, useSearchParams } from "react-router";

import { Button, buttonClassName } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { Skeleton } from "@/components/ui/skeleton";
import { useDesktopComputer } from "@/features/local-computer/desktop-computer";
import { localComputersQueryOptions } from "@/features/local-computer/local-computer-queries";
import { requireRoomRouteParam } from "@/features/rooms/room-route-params";
import { SettingsPage } from "@/features/settings/settings-ui";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import { useT } from "@/i18n/use-translation";

import type { ComputerPickerOption } from "../computer-picker";
import {
  readLastModelsComputer,
  writeLastModelsComputer,
} from "../last-models-computer";
import { ContextFillCard } from "./context-fill-card";
import { ConversationCacheStrip } from "./conversation-cache-strip";
import { HardwareGrid } from "./hardware-grid";
import { LiveStatusStrip } from "./live-status-strip";
import { ModelValueCard } from "./model-value-card";
import { MonitorHeader } from "./monitor-header";
import { localModelMonitorMessages as m } from "./monitor.messages";
import { RecentRequestsCard } from "./recent-requests-card";
import { SpeedHeroCard } from "./speed-hero-card";
import { useLocalModelTelemetry } from "./use-local-model-telemetry";

/**
 * Lazy-loaded live local model inference and hardware cockpit mounted at
 * `/t/:tenantId/settings/models/monitor`.
 */
export function LocalModelMonitorPage() {
  const t = useT();
  const { client } = useTeamHubRuntime();
  const tenantId = requireRoomRouteParam(useParams().tenantId, "Tenant");
  const inventoryQuery = useQuery(localComputersQueryOptions(client, tenantId));
  const desktop = useDesktopComputer();
  const [searchParams, setSearchParams] = useSearchParams();
  const [paused, setPaused] = useState(false);

  const computers = inventoryQuery.data?.items ?? [];
  const inventoryPending = inventoryQuery.isPending;
  const linkedId = searchParams.get("computer");
  const linkedOwned = linkedId
    ? computers.find((item) => item.computer_id === linkedId)
    : undefined;
  const savedId = readLastModelsComputer(tenantId);
  const savedOwned = savedId
    ? computers.find((item) => item.computer_id === savedId)
    : undefined;
  const desktopOwned = desktop?.status?.computerId
    ? computers.find((item) => item.computer_id === desktop.status?.computerId)
    : undefined;
  const defaultComputer =
    computers.find((item) => item.status === "online") ?? computers[0];

  const selectedComputer =
    linkedOwned ?? savedOwned ?? desktopOwned ?? defaultComputer;
  const computerId = selectedComputer?.computer_id ?? linkedId ?? undefined;
  const computerName =
    selectedComputer?.display_name ?? computerId ?? t(m.backToModels);
  const computerOnline = selectedComputer
    ? selectedComputer.status === "online"
    : Boolean(linkedId);

  useEffect(() => {
    if (linkedOwned) {
      writeLastModelsComputer(tenantId, linkedOwned.computer_id);
    }
  }, [linkedOwned, tenantId]);

  const telemetry = useLocalModelTelemetry({
    client,
    computerId,
    computerOnline,
    paused,
    tenantId,
  });

  function selectComputer(nextId: string) {
    if (computers.some((item) => item.computer_id === nextId)) {
      writeLastModelsComputer(tenantId, nextId);
    }
    setPaused(false);
    setSearchParams(
      (current) => {
        const next = new URLSearchParams(current);
        next.set("computer", nextId);
        return next;
      },
      { replace: true },
    );
  }

  const modelsHref = computerId
    ? `/t/${tenantId}/settings/models?computer=${encodeURIComponent(computerId)}`
    : `/t/${tenantId}/settings/models`;
  const computersHref = `/t/${tenantId}/settings/computers`;

  const computerOptions: ComputerPickerOption[] = computers.map((item) => ({
    computerId: item.computer_id,
    displayName: item.display_name,
    online: item.status === "online",
  }));

  const snapshot = telemetry.view?.snapshot ?? null;
  const history = telemetry.history;

  return (
    <SettingsPage className="max-w-[1080px]">
      <MonitorHeader
        computerId={computerId}
        computerOptions={computerOptions}
        hiddenPaused={telemetry.hiddenPaused}
        modelsHref={modelsHref}
        onSelectComputer={selectComputer}
        onTogglePaused={() => setPaused((value) => !value)}
        paused={paused}
        phase={telemetry.phase}
        showComputerPicker={computers.length > 1}
        snapshot={snapshot}
      />

      <div className="mt-4 flex min-w-0 flex-col gap-3.5">
        {inventoryPending ? (
          <MonitorConnectingSkeleton computerName={computerName} />
        ) : !computerId ? (
          <MonitorStateCard
            action={
              <Link
                className={buttonClassName({
                  size: "compact",
                  tone: "primary",
                })}
                to={computersHref}
              >
                {t(m.openComputersAction)}
              </Link>
            }
            body={t(m.noComputersBody)}
            icon={WifiDisconnected01Icon}
            title={t(m.noComputersTitle)}
          />
        ) : telemetry.phase === "offline" && !snapshot ? (
          <MonitorStateCard
            action={
              <Link
                className={buttonClassName({ size: "compact", tone: "subtle" })}
                to={computersHref}
              >
                {t(m.openComputersAction)}
              </Link>
            }
            body={t(m.offlineBody)}
            icon={WifiDisconnected01Icon}
            title={t(m.offlineTitle, { computer: computerName })}
          />
        ) : telemetry.phase === "unsupported" ? (
          <MonitorStateCard
            action={
              <Link
                className={buttonClassName({ size: "compact", tone: "subtle" })}
                to={computersHref}
              >
                {t(m.openComputersAction)}
              </Link>
            }
            body={t(m.unsupportedBody, { computer: computerName })}
            icon={Alert02Icon}
            title={t(m.unsupportedTitle)}
          />
        ) : telemetry.phase === "forbidden" ? (
          <MonitorStateCard
            action={
              <Link
                className={buttonClassName({ size: "compact", tone: "subtle" })}
                to={modelsHref}
              >
                {t(m.backToModels)}
              </Link>
            }
            body={t(m.forbiddenBody, { computer: computerName })}
            icon={Alert02Icon}
            title={t(m.forbiddenTitle)}
          />
        ) : telemetry.phase === "not_found" ? (
          <MonitorStateCard
            action={
              <Link
                className={buttonClassName({ size: "compact", tone: "subtle" })}
                to={computersHref}
              >
                {t(m.openComputersAction)}
              </Link>
            }
            body={t(m.notFoundBody, { computer: computerName })}
            icon={Alert02Icon}
            title={t(m.notFoundTitle)}
          />
        ) : telemetry.phase === "error" && !snapshot ? (
          <MonitorStateCard
            action={
              <Button onClick={telemetry.retry} size="compact" tone="primary">
                <Icon icon={RefreshIcon} size={13} />
                {t(m.retryAction)}
              </Button>
            }
            body={telemetry.errorMessage ?? t(m.errorBody)}
            icon={Alert02Icon}
            title={t(m.errorTitle, { computer: computerName })}
          />
        ) : !snapshot || !history ? (
          <MonitorConnectingSkeleton computerName={computerName} />
        ) : (
          <>
            <LiveStatusStrip modelsHref={modelsHref} snapshot={snapshot} />

            <div className="grid grid-cols-1 gap-3.5 lg:grid-cols-12">
              <ModelValueCard
                className="lg:col-span-5"
                modelsHref={modelsHref}
                snapshot={snapshot}
              />
              <SpeedHeroCard
                className="lg:col-span-7"
                history={history}
                snapshot={snapshot}
              />
            </div>

            <HardwareGrid
              history={history}
              powerWorkingAvgW={telemetry.powerWorkingAvgW}
              snapshot={snapshot}
              tempWorkingAvgC={telemetry.tempWorkingAvgC}
            />

            <div className="grid grid-cols-1 gap-3.5 lg:grid-cols-[300px_minmax(0,1fr)]">
              <ContextFillCard snapshot={snapshot} />
              <RecentRequestsCard snapshot={snapshot} />
            </div>

            <ConversationCacheStrip cache={snapshot.conversation_cache} />
          </>
        )}
      </div>
    </SettingsPage>
  );
}

function MonitorStateCard({
  action,
  body,
  icon,
  title,
}: {
  readonly action?: React.ReactNode;
  readonly body: string;
  readonly icon: typeof Alert02Icon;
  readonly title: string;
}) {
  return (
    <section className="flex flex-col items-center justify-center gap-3 rounded-2xl bg-card px-6 py-14 text-center shadow-outline">
      <span className="flex size-10 items-center justify-center rounded-full bg-muted text-muted-foreground">
        <Icon icon={icon} size={19} />
      </span>
      <div className="max-w-md space-y-1">
        <h2 className="text-sm font-semibold text-foreground">{title}</h2>
        <p className="text-xs leading-relaxed text-muted-foreground">{body}</p>
      </div>
      {action ? <div className="mt-1">{action}</div> : null}
    </section>
  );
}

function MonitorConnectingSkeleton({
  computerName,
}: {
  readonly computerName: string;
}) {
  const t = useT();
  return (
    <div
      aria-busy="true"
      aria-label={t(m.connectingTitle, { computer: computerName })}
      className="flex flex-col gap-3.5"
      role="status"
    >
      <div className="grid grid-cols-1 gap-3.5 lg:grid-cols-12">
        <Skeleton className="h-[248px] rounded-2xl lg:col-span-5" />
        <Skeleton className="h-[248px] rounded-2xl lg:col-span-7" />
      </div>
      <div className="grid grid-cols-1 gap-3.5 sm:grid-cols-2 lg:grid-cols-3">
        <Skeleton className="h-[152px] rounded-2xl" />
        <Skeleton className="h-[152px] rounded-2xl" />
        <Skeleton className="h-[152px] rounded-2xl" />
      </div>
      <div className="grid grid-cols-1 gap-3.5 lg:grid-cols-12">
        <Skeleton className="h-[320px] rounded-2xl lg:col-span-4" />
        <Skeleton className="h-[320px] rounded-2xl lg:col-span-8" />
      </div>
    </div>
  );
}
