import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import type {
  EventSourceLike,
  PageActivity,
} from "@/features/teamhub/event-stream";
import type { TeamHubClient } from "@/features/teamhub/teamhub-client";
import { TeamHubError } from "@/features/teamhub/teamhub-error";

import { useLocalModelTelemetry } from "../use-local-model-telemetry";
import { makeDiscreteRtxSnapshot, makeTelemetryView } from "./monitor-fixtures";

class FakeEventSource implements EventSourceLike {
  closed = false;
  readonly listeners = new Map<string, ((event: MessageEvent) => void)[]>();
  readonly url: string;

  constructor(url: string) {
    this.url = url;
  }

  addEventListener(
    type: string,
    listener: (event: MessageEvent) => void,
  ): void {
    const existing = this.listeners.get(type) ?? [];
    existing.push(listener);
    this.listeners.set(type, existing);
  }

  close(): void {
    this.closed = true;
  }

  emit(type: string, payload: unknown): void {
    const data =
      typeof payload === "string" ? payload : JSON.stringify(payload);
    for (const listener of this.listeners.get(type) ?? []) {
      listener(new MessageEvent(type, { data }));
    }
  }
}

function createFakePageActivity(initiallyActive = true) {
  let active = initiallyActive;
  const listeners = new Set<(next: boolean) => void>();
  const activity: PageActivity = {
    isActive: () => active,
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
  return {
    activity,
    setActive(next: boolean) {
      active = next;
      for (const listener of listeners) listener(next);
    },
  };
}

function createFakeClient(
  getResult: () => Promise<{ data?: unknown }>,
  reportAuthenticationRequired?: (reason?: string) => void,
): Pick<TeamHubClient, "api" | "reportAuthenticationRequired"> {
  return {
    api: {
      GET: vi.fn(getResult),
    } as unknown as TeamHubClient["api"],
    ...(reportAuthenticationRequired ? { reportAuthenticationRequired } : {}),
  };
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("useLocalModelTelemetry", () => {
  it("streams 1 Hz snapshots, pauses to 0 Hz when page hides or user pauses, and resumes cleanly", () => {
    const sources: FakeEventSource[] = [];
    const eventSourceFactory = (url: string) => {
      const next = new FakeEventSource(url);
      sources.push(next);
      return next;
    };
    const page = createFakePageActivity(true);
    const client = createFakeClient(async () => ({
      data: makeTelemetryView(),
    }));

    const { rerender, result } = renderHook(
      ({ paused }: { paused: boolean }) =>
        useLocalModelTelemetry({
          baseUrl: "http://localhost:8080",
          client,
          computerId: "comp-1",
          computerOnline: true,
          eventSourceFactory,
          pageActivity: page.activity,
          paused,
          tenantId: "tenant-1",
        }),
      { initialProps: { paused: false } },
    );

    expect(sources).toHaveLength(1);
    expect(sources[0]!.url).toContain(
      "/v0/tenants/tenant-1/local-computers/comp-1/local-model-telemetry/stream",
    );
    expect(result.current.phase).toBe("connecting");

    const view1 = makeTelemetryView(makeDiscreteRtxSnapshot(), 1);
    act(() => {
      sources[0]!.emit("telemetry.snapshot", view1);
    });
    expect(result.current.phase).toBe("live");
    expect(result.current.view?.revision).toBe(1);
    expect(result.current.history?.decode_tok_s).toEqual(
      view1.snapshot.history.decode_tok_s,
    );

    // Tab becomes hidden -> closes EventSource to 0 Hz and marks hiddenPaused.
    act(() => {
      page.setActive(false);
    });
    expect(sources[0]!.closed).toBe(true);
    expect(result.current.phase).toBe("paused");
    expect(result.current.hiddenPaused).toBe(true);

    // Tab becomes visible again -> opens a fresh EventSource.
    act(() => {
      page.setActive(true);
    });
    expect(sources).toHaveLength(2);
    expect(sources[1]!.closed).toBe(false);
    expect(result.current.hiddenPaused).toBe(false);

    // User manually toggles Pause -> closes active stream while preserving snapshot.
    rerender({ paused: true });
    expect(sources[1]!.closed).toBe(true);
    expect(result.current.phase).toBe("paused");
    expect(result.current.view?.revision).toBe(1);

    // User resumes -> reopens stream.
    rerender({ paused: false });
    expect(sources).toHaveLength(3);
  });

  it("classifies terminal unsupported (409) and forbidden (403) errors and stops retrying", async () => {
    const sources: FakeEventSource[] = [];
    const unsupportedClient = createFakeClient(async () => {
      throw new TeamHubError({
        code: "LOCAL_MODEL_TELEMETRY_UNSUPPORTED",
        message: "Upgrade daemon",
        status: 409,
      });
    });

    const { result, unmount } = renderHook(() =>
      useLocalModelTelemetry({
        baseUrl: "http://localhost:8080",
        client: unsupportedClient,
        computerId: "comp-old",
        computerOnline: true,
        eventSourceFactory: (url) => {
          const next = new FakeEventSource(url);
          sources.push(next);
          return next;
        },
        pageActivity: createFakePageActivity(true).activity,
        paused: false,
        tenantId: "tenant-1",
      }),
    );

    await act(async () => {
      sources[0]!.emit("error", "");
      await Promise.resolve();
    });

    expect(result.current.phase).toBe("unsupported");
    expect(result.current.errorCode).toBe("LOCAL_MODEL_TELEMETRY_UNSUPPORTED");
    unmount();

    const forbiddenSources: FakeEventSource[] = [];
    const forbiddenClient = createFakeClient(async () => {
      throw new TeamHubError({
        code: "LOCAL_MODEL_TELEMETRY_FORBIDDEN",
        message: "Owner only",
        status: 403,
      });
    });
    const forbiddenHook = renderHook(() =>
      useLocalModelTelemetry({
        baseUrl: "http://localhost:8080",
        client: forbiddenClient,
        computerId: "comp-other",
        computerOnline: true,
        eventSourceFactory: (url) => {
          const next = new FakeEventSource(url);
          forbiddenSources.push(next);
          return next;
        },
        pageActivity: createFakePageActivity(true).activity,
        paused: false,
        tenantId: "tenant-1",
      }),
    );

    await act(async () => {
      forbiddenSources[0]!.emit("error", "");
      await Promise.resolve();
    });

    expect(forbiddenHook.result.current.phase).toBe("forbidden");
    expect(forbiddenHook.result.current.errorCode).toBe(
      "LOCAL_MODEL_TELEMETRY_FORBIDDEN",
    );
  });

  it("reports offline immediately without opening SSE when computer is offline", () => {
    const factory = vi.fn();
    const client = createFakeClient(async () => ({ data: null }));
    const { result } = renderHook(() =>
      useLocalModelTelemetry({
        baseUrl: "http://localhost:8080",
        client,
        computerId: "comp-offline",
        computerOnline: false,
        eventSourceFactory: factory,
        pageActivity: createFakePageActivity(true).activity,
        paused: false,
        tenantId: "tenant-1",
      }),
    );

    expect(factory).not.toHaveBeenCalled();
    expect(result.current.phase).toBe("offline");
    expect(result.current.errorCode).toBe("LOCAL_COMPUTER_OFFLINE");
  });

  it("handles in-stream telemetry.status unsupported frame without probing REST", () => {
    const sources: FakeEventSource[] = [];
    const client = createFakeClient(async () => ({ data: null }));
    const { result } = renderHook(() =>
      useLocalModelTelemetry({
        baseUrl: "http://localhost:8080",
        client,
        computerId: "comp-1",
        computerOnline: true,
        eventSourceFactory: (url) => {
          const next = new FakeEventSource(url);
          sources.push(next);
          return next;
        },
        pageActivity: createFakePageActivity(true).activity,
        paused: false,
        tenantId: "tenant-1",
      }),
    );

    act(() => {
      sources[0]!.emit("telemetry.status", {
        code: "LOCAL_MODEL_TELEMETRY_UNSUPPORTED",
        computer_id: "comp-1",
        message: "Daemon below 0.80.0",
        status: "unsupported",
      });
    });

    expect(result.current.phase).toBe("unsupported");
    expect(sources[0]!.closed).toBe(true);
    expect(client.api.GET).not.toHaveBeenCalled();
  });

  it("clears snapshot, history, and working buffers immediately with zero cross-bleed when switching computerId A -> B", () => {
    const sources: FakeEventSource[] = [];
    const eventSourceFactory = (url: string) => {
      const next = new FakeEventSource(url);
      sources.push(next);
      return next;
    };
    const page = createFakePageActivity(true);
    const client = createFakeClient(async () => ({ data: null }));

    const { rerender, result } = renderHook(
      ({ computerId }: { computerId: string }) =>
        useLocalModelTelemetry({
          baseUrl: "http://localhost:8080",
          client,
          computerId,
          computerOnline: true,
          eventSourceFactory,
          pageActivity: page.activity,
          paused: false,
          tenantId: "tenant-1",
        }),
      { initialProps: { computerId: "comp-a" } },
    );

    const snapA = makeDiscreteRtxSnapshot({
      computer: {
        arch: "x64",
        id: "comp-a",
        last_seen_at: "2026-12-14T12:29:32Z",
        name: "Computer A",
        os: "linux",
        status: "online",
      },
      history: {
        cpu_util_pct: [],
        decode_tok_s: [],
        disk_read_mb_s: [],
        gpu_power_w: [],
        gpu_temp_c: [],
        gpu_util_pct: [],
        pcie_rx_mb_s: [],
        prefill_tok_s: [],
        ram_used_bytes: [],
        vram_used_bytes: [],
      },
    });
    act(() => {
      sources[0]!.emit("telemetry.snapshot", makeTelemetryView(snapA, 7));
    });
    expect(result.current.phase).toBe("live");
    expect(result.current.view?.computer.id).toBe("comp-a");
    expect(result.current.history?.decode_tok_s).toEqual([77.6]);
    expect(result.current.tempWorkingAvgC).toBe(65);

    // Switch to Computer B -> Computer A's stream closes and every field resets immediately.
    rerender({ computerId: "comp-b" });
    expect(sources[0]!.closed).toBe(true);
    expect(sources).toHaveLength(2);
    expect(sources[1]!.url).toContain(
      "/v0/tenants/tenant-1/local-computers/comp-b/local-model-telemetry/stream",
    );
    expect(result.current.phase).toBe("connecting");
    expect(result.current.view).toBeNull();
    expect(result.current.history).toBeNull();
    expect(result.current.tempWorkingAvgC).toBeNull();
    expect(result.current.powerWorkingAvgW).toBeNull();

    // First snapshot for Computer B starts clean with only Computer B's own buffer sample.
    const snapB = makeDiscreteRtxSnapshot({
      computer: {
        arch: "arm64",
        id: "comp-b",
        last_seen_at: "2026-12-14T12:30:00Z",
        name: "Computer B",
        os: "darwin",
        status: "online",
      },
      hardware: {
        ...snapA.hardware,
        gpu: {
          ...snapA.hardware.gpu,
          power_w: 22,
          power_working_avg_w: null,
          temp_c: 48,
          temp_working_avg_c: null,
        },
      },
      history: {
        cpu_util_pct: [],
        decode_tok_s: [],
        disk_read_mb_s: [],
        gpu_power_w: [],
        gpu_temp_c: [],
        gpu_util_pct: [],
        pcie_rx_mb_s: [],
        prefill_tok_s: [],
        ram_used_bytes: [],
        vram_used_bytes: [],
      },
      speed: {
        ...snapA.speed,
        decode_now_tok_s: 41.2,
      },
    });
    act(() => {
      sources[1]!.emit("telemetry.snapshot", makeTelemetryView(snapB, 1));
    });
    expect(result.current.view?.computer.id).toBe("comp-b");
    expect(result.current.history?.decode_tok_s).toEqual([41.2]);
    expect(result.current.tempWorkingAvgC).toBe(48);
    expect(result.current.powerWorkingAvgW).toBe(22);
  });

  it("halts retries immediately on HTTP 401 and HTTP 404 (not_found) and delegates session.expired to client", async () => {
    vi.useFakeTimers();
    try {
      const authSources: FakeEventSource[] = [];
      const authEventSourceFactory = (url: string) => {
        const next = new FakeEventSource(url);
        authSources.push(next);
        return next;
      };
      const authPage = createFakePageActivity(true);
      const reportAuth = vi.fn();
      const unauthorizedClient = createFakeClient(async () => {
        throw new TeamHubError({
          code: "UNAUTHORIZED",
          message: "Session expired",
          status: 401,
        });
      }, reportAuth);

      const authHook = renderHook(() =>
        useLocalModelTelemetry({
          baseUrl: "http://localhost:8080",
          client: unauthorizedClient,
          computerId: "comp-auth",
          computerOnline: true,
          eventSourceFactory: authEventSourceFactory,
          pageActivity: authPage.activity,
          paused: false,
          tenantId: "tenant-1",
        }),
      );

      await act(async () => {
        authSources[0]!.emit("error", "");
        await Promise.resolve();
      });
      expect(authSources[0]!.closed).toBe(true);
      await act(async () => {
        vi.advanceTimersByTime(30_000);
        await Promise.resolve();
      });
      expect(authSources).toHaveLength(1);
      authHook.unmount();

      // Verify HTTP 404 transitions to terminal not_found without reconnecting.
      const notFoundSources: FakeEventSource[] = [];
      const notFoundEventSourceFactory = (url: string) => {
        const next = new FakeEventSource(url);
        notFoundSources.push(next);
        return next;
      };
      const notFoundPage = createFakePageActivity(true);
      const notFoundClient = createFakeClient(async () => {
        throw new TeamHubError({
          code: "LOCAL_COMPUTER_NOT_FOUND",
          message: "Local Computer was not found",
          status: 404,
        });
      });

      const notFoundHook = renderHook(() =>
        useLocalModelTelemetry({
          baseUrl: "http://localhost:8080",
          client: notFoundClient,
          computerId: "comp-deleted",
          computerOnline: true,
          eventSourceFactory: notFoundEventSourceFactory,
          pageActivity: notFoundPage.activity,
          paused: false,
          tenantId: "tenant-1",
        }),
      );

      await act(async () => {
        notFoundSources[0]!.emit("error", "");
        await Promise.resolve();
      });
      expect(notFoundHook.result.current.phase).toBe("not_found");
      expect(notFoundSources[0]!.closed).toBe(true);
      await act(async () => {
        vi.advanceTimersByTime(30_000);
        await Promise.resolve();
      });
      expect(notFoundSources).toHaveLength(1);
      notFoundHook.unmount();

      // Verify session.expired SSE event delegates to client.reportAuthenticationRequired.
      const expiredSources: FakeEventSource[] = [];
      const expiredEventSourceFactory = (url: string) => {
        const next = new FakeEventSource(url);
        expiredSources.push(next);
        return next;
      };
      const expiredPage = createFakePageActivity(true);
      const expiredHook = renderHook(() =>
        useLocalModelTelemetry({
          baseUrl: "http://localhost:8080",
          client: unauthorizedClient,
          computerId: "comp-expired",
          computerOnline: true,
          eventSourceFactory: expiredEventSourceFactory,
          pageActivity: expiredPage.activity,
          paused: false,
          tenantId: "tenant-1",
        }),
      );
      act(() => {
        expiredSources[0]!.emit("session.expired", { reason: "expired" });
      });
      expect(expiredSources[0]!.closed).toBe(true);
      expect(reportAuth).toHaveBeenCalledTimes(1);
      expiredHook.unmount();
    } finally {
      vi.useRealTimers();
    }
  });
});
