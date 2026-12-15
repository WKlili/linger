import { useCallback, useEffect, useState } from "react";

import {
  openEventStream,
  type EventSourceFactory,
  type PageActivity,
} from "@/features/teamhub/event-stream";
import { teamHubData, teamHubUrl } from "@/features/teamhub/teamhub-api";
import { resolveTeamHubBaseUrl } from "@/features/teamhub/teamhub-base-url";
import type { TeamHubClient } from "@/features/teamhub/teamhub-client";
import { TeamHubError } from "@/features/teamhub/teamhub-error";

import {
  advanceClientMonitorBuffers,
  createEmptyMonitorBuffers,
  resolveEffectiveHistory,
  resolveWorkingAverages,
  type ClientMonitorBuffers,
  type EffectiveMonitorHistory,
} from "./monitor-math";
import type {
  LocalModelTelemetryErrorCode,
  LocalModelTelemetryStreamStatus,
  LocalModelTelemetryView,
  MonitorStreamPhase,
} from "./monitor-types";

const BASE_RECONNECT_DELAY_MS = 1_500;
const MAX_RECONNECT_DELAY_MS = 15_000;

export interface UseLocalModelTelemetryOptions {
  readonly baseUrl?: string;
  readonly client: Pick<TeamHubClient, "api" | "reportAuthenticationRequired">;
  readonly computerId?: string;
  readonly computerOnline: boolean;
  readonly eventSourceFactory?: EventSourceFactory;
  readonly pageActivity?: PageActivity;
  readonly paused: boolean;
  readonly tenantId: string;
}

export interface LocalModelTelemetryState {
  readonly errorCode: LocalModelTelemetryErrorCode | null;
  readonly errorMessage: string | null;
  readonly hiddenPaused: boolean;
  readonly history: EffectiveMonitorHistory | null;
  readonly phase: MonitorStreamPhase;
  readonly powerWorkingAvgW: number | null;
  readonly retry: () => void;
  readonly tempWorkingAvgC: number | null;
  readonly view: LocalModelTelemetryView | null;
}

interface InternalTelemetryState {
  readonly buffers: ClientMonitorBuffers;
  readonly computerKey: string | null;
  readonly errorCode: LocalModelTelemetryErrorCode | null;
  readonly errorMessage: string | null;
  readonly streamPhase: MonitorStreamPhase;
  readonly view: LocalModelTelemetryView | null;
}

class TelemetryStatusInterruptedError extends Error {}

function classifyErrorCode(code: string | undefined): {
  errorCode: LocalModelTelemetryErrorCode | null;
  phase: MonitorStreamPhase;
  terminal: boolean;
} {
  switch (code) {
    case "LOCAL_COMPUTER_OFFLINE":
      return {
        errorCode: "LOCAL_COMPUTER_OFFLINE",
        phase: "offline",
        terminal: false,
      };
    case "LOCAL_MODEL_TELEMETRY_UNSUPPORTED":
    case "SYSTEM_TELEMETRY_UNSUPPORTED":
      return {
        errorCode: "LOCAL_MODEL_TELEMETRY_UNSUPPORTED",
        phase: "unsupported",
        terminal: true,
      };
    case "LOCAL_MODEL_TELEMETRY_FORBIDDEN":
      return {
        errorCode: "LOCAL_MODEL_TELEMETRY_FORBIDDEN",
        phase: "forbidden",
        terminal: true,
      };
    case "LOCAL_COMPUTER_NOT_FOUND":
      return {
        errorCode: null,
        phase: "not_found",
        terminal: true,
      };
    case "LOCAL_MODEL_TELEMETRY_TIMEOUT":
      return {
        errorCode: "LOCAL_MODEL_TELEMETRY_TIMEOUT",
        phase: "error",
        terminal: false,
      };
    case "LOCAL_MODEL_TELEMETRY_UNAVAILABLE":
      return {
        errorCode: "LOCAL_MODEL_TELEMETRY_UNAVAILABLE",
        phase: "error",
        terminal: false,
      };
    default:
      return { errorCode: null, phase: "error", terminal: false };
  }
}

function isDocumentHidden(): boolean {
  return (
    typeof document !== "undefined" && document.visibilityState === "hidden"
  );
}

function createDocumentVisibilityActivity(): PageActivity {
  return {
    isActive: () => !isDocumentHidden(),
    subscribe(listener) {
      if (typeof document === "undefined") return () => undefined;
      const onVisibilityChange = () => {
        listener(!isDocumentHidden());
      };
      document.addEventListener("visibilitychange", onVisibilityChange);
      return () => {
        document.removeEventListener("visibilitychange", onVisibilityChange);
      };
    },
  };
}

/**
 * Subscribes to TeamHub's on-demand 1 Hz local model telemetry SSE stream for
 * one Local Computer. Uses the shared `openEventStream` lifecycle for
 * connection generations, jittered reconnect backoff, automatic 0 Hz tab-hidden
 * pausing, and `session.expired` sign-out handling.
 */
export function useLocalModelTelemetry({
  baseUrl,
  client,
  computerId,
  computerOnline,
  eventSourceFactory,
  pageActivity,
  paused,
  tenantId,
}: UseLocalModelTelemetryOptions): LocalModelTelemetryState {
  const computerKey = computerId ? `${tenantId}:${computerId}` : null;
  const [hidden, setHidden] = useState<boolean>(() =>
    pageActivity ? !pageActivity.isActive() : isDocumentHidden(),
  );
  const [retryNonce, setRetryNonce] = useState(0);
  const [state, setState] = useState<InternalTelemetryState>(() => ({
    buffers: createEmptyMonitorBuffers(),
    computerKey,
    errorCode: null,
    errorMessage: null,
    streamPhase: "connecting",
    view: null,
  }));

  if (state.computerKey !== computerKey) {
    setState({
      buffers: createEmptyMonitorBuffers(),
      computerKey,
      errorCode: null,
      errorMessage: null,
      streamPhase: "connecting",
      view: null,
    });
  }

  useEffect(() => {
    if (pageActivity) {
      return pageActivity.subscribe((active) => {
        setHidden(!active);
      });
    }
    if (typeof document === "undefined") return;
    const onVisibilityChange = () => {
      setHidden(document.visibilityState === "hidden");
    };
    document.addEventListener("visibilitychange", onVisibilityChange);
    return () => {
      document.removeEventListener("visibilitychange", onVisibilityChange);
    };
  }, [pageActivity]);

  const retry = useCallback(() => {
    setState((previous) => ({
      ...previous,
      errorCode: null,
      errorMessage: null,
      streamPhase: "connecting",
    }));
    setRetryNonce((value) => value + 1);
  }, []);

  useEffect(() => {
    if (!computerId || !computerOnline || paused) return;
    return openLocalModelTelemetryStream({
      baseUrl,
      client,
      computerId,
      eventSourceFactory,
      onSnapshot: (view) => {
        setState((previous) => ({
          buffers: advanceClientMonitorBuffers(previous.buffers, view.snapshot),
          computerKey: `${tenantId}:${computerId}`,
          errorCode: null,
          errorMessage: null,
          streamPhase: "live",
          view,
        }));
      },
      onStatus: (nextPhase, errorCode, errorMessage) => {
        setState((previous) => ({
          ...previous,
          errorCode,
          errorMessage,
          streamPhase: nextPhase,
        }));
      },
      pageActivity,
      tenantId,
    });
  }, [
    baseUrl,
    client,
    computerId,
    computerOnline,
    eventSourceFactory,
    pageActivity,
    paused,
    retryNonce,
    tenantId,
  ]);

  let phase: MonitorStreamPhase;
  if (!computerOnline) {
    phase = "offline";
  } else if (paused || hidden) {
    phase = state.view ? "paused" : state.streamPhase;
  } else {
    phase = state.streamPhase;
  }

  const history = state.view
    ? resolveEffectiveHistory(state.view.snapshot.history, state.buffers)
    : null;
  const workingAverages = state.view
    ? resolveWorkingAverages(state.view.snapshot.hardware.gpu, state.buffers)
    : { powerAvgW: null, tempAvgC: null };

  return {
    errorCode: !computerOnline ? "LOCAL_COMPUTER_OFFLINE" : state.errorCode,
    errorMessage: state.errorMessage,
    hiddenPaused: hidden && !paused,
    history,
    phase,
    powerWorkingAvgW: workingAverages.powerAvgW,
    retry,
    tempWorkingAvgC: workingAverages.tempAvgC,
    view: state.view,
  };
}

interface OpenLocalModelTelemetryStreamOptions {
  readonly baseUrl?: string;
  readonly client: Pick<TeamHubClient, "api" | "reportAuthenticationRequired">;
  readonly computerId: string;
  readonly eventSourceFactory?: EventSourceFactory;
  readonly onSnapshot: (view: LocalModelTelemetryView) => void;
  readonly onStatus: (
    phase: MonitorStreamPhase,
    errorCode: LocalModelTelemetryErrorCode | null,
    errorMessage: string | null,
  ) => void;
  readonly pageActivity?: PageActivity;
  readonly tenantId: string;
}

function openLocalModelTelemetryStream({
  baseUrl,
  client,
  computerId,
  eventSourceFactory,
  onSnapshot,
  onStatus,
  pageActivity: injectedActivity,
  tenantId,
}: OpenLocalModelTelemetryStreamOptions): () => void {
  let disposed = false;
  let terminalStopped = false;
  let stopStream: (() => void) | undefined;
  let probeController: AbortController | undefined;
  const pageActivity = injectedActivity ?? createDocumentVisibilityActivity();
  const resolvedBaseUrl = resolveTeamHubBaseUrl(baseUrl);
  const streamUrl = teamHubUrl(
    resolvedBaseUrl,
    "/v0/tenants/{tenantId}/local-computers/{computerId}/local-model-telemetry/stream",
    { path: { computerId, tenantId } },
  );

  const stopPermanently = () => {
    terminalStopped = true;
    probeController?.abort();
    probeController = undefined;
    stopStream?.();
    stopStream = undefined;
  };

  const probeAfterError = async () => {
    if (disposed || terminalStopped || !pageActivity.isActive()) return;
    probeController?.abort();
    const controller = new AbortController();
    probeController = controller;
    try {
      const snapshotView = await teamHubData(
        client.api.GET(
          "/v0/tenants/{tenantId}/local-computers/{computerId}/local-model-telemetry",
          {
            params: { path: { computerId, tenantId } },
            signal: controller.signal,
          },
        ),
      );
      if (
        disposed ||
        terminalStopped ||
        probeController !== controller ||
        !pageActivity.isActive()
      ) {
        return;
      }
      onSnapshot(snapshotView);
    } catch (error: unknown) {
      if (disposed || terminalStopped || probeController !== controller) return;
      if (error instanceof Error && error.name === "AbortError") return;
      if (error instanceof TeamHubError) {
        if (error.status === 401) {
          stopPermanently();
          return;
        }
        const classified = classifyErrorCode(error.code);
        const isTerminalStatus =
          classified.terminal ||
          error.status === 403 ||
          error.status === 404 ||
          error.status === 409;
        const resolvedPhase: MonitorStreamPhase =
          error.status === 403
            ? "forbidden"
            : error.status === 404
              ? "not_found"
              : error.status === 409
                ? "unsupported"
                : classified.phase;
        onStatus(resolvedPhase, classified.errorCode, error.message);
        if (isTerminalStatus) {
          stopPermanently();
        }
        return;
      }
      onStatus(
        "error",
        "LOCAL_MODEL_TELEMETRY_UNAVAILABLE",
        error instanceof Error ? error.message : null,
      );
    }
  };

  const dispose = openEventStream(
    {
      eventSourceFactory,
      maximumReconnectDelayMs: MAX_RECONNECT_DELAY_MS,
      pageActivity,
      reconnectDelayMs: BASE_RECONNECT_DELAY_MS,
    },
    {
      closedMessage: "Local model telemetry stream closed",
      events: {
        "telemetry.snapshot": (data, connection) => {
          try {
            const payload = JSON.parse(data) as LocalModelTelemetryView;
            connection.resetBackoff();
            onSnapshot(payload);
          } catch {
            // Ignore malformed frames rather than tearing down a healthy stream.
          }
        },
        "telemetry.status": (data, connection) => {
          try {
            const status = JSON.parse(data) as LocalModelTelemetryStreamStatus;
            const classified = classifyErrorCode(status.code);
            const nextPhase: MonitorStreamPhase =
              status.status === "unsupported"
                ? "unsupported"
                : status.status === "offline"
                  ? "offline"
                  : classified.phase;
            onStatus(nextPhase, status.code, status.message);
            if (classified.terminal || nextPhase === "unsupported") {
              connection.stop();
              terminalStopped = true;
              return;
            }
            connection.fail(
              new TelemetryStatusInterruptedError(
                status.message || "Local model telemetry stream interrupted",
              ),
            );
          } catch {
            // Ignore malformed status frame.
          }
        },
      },
      onError: (error) => {
        if (error instanceof TelemetryStatusInterruptedError) return;
        void probeAfterError();
      },
      onSessionExpired: (reason) => {
        terminalStopped = true;
        probeController?.abort();
        probeController = undefined;
        client.reportAuthenticationRequired?.(reason);
      },
      prepare: () => streamUrl,
    },
  );

  if (terminalStopped) {
    dispose();
  } else {
    stopStream = dispose;
  }

  return () => {
    disposed = true;
    probeController?.abort();
    probeController = undefined;
    stopStream?.();
    stopStream = undefined;
  };
}
