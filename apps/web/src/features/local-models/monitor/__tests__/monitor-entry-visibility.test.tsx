import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, render, screen } from "@testing-library/react";
import { Suspense } from "react";
import { createMemoryRouter, RouterProvider } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { PageActivity } from "@/features/teamhub/event-stream";
import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";

import { ModelsPage } from "../../local-models-page";
import type { LocalModelsView } from "../../local-models-queries";
import { labView } from "../../local-models-test-support";
import { LocalModelMonitorPage } from "../local-model-monitor-page";
import { makeDiscreteRtxSnapshot, makeTelemetryView } from "./monitor-fixtures";

afterEach(() => {
  cleanup();
});

async function renderModelsPage(view: LocalModelsView) {
  const runtime = createTestTeamHubRuntime();
  runtime.seed.localComputers = [
    {
      active_operations: 0,
      computer_id: view.computer.computer_id,
      display_name: view.computer.display_name,
      last_seen_at: view.computer.last_seen_at ?? undefined,
      runtimes: [{ models: [], status: "ready", type: "pi" }],
      status: view.computer.status,
      upgrade_required: false,
      workspace_grants: [],
    },
  ];
  runtime.server.on(
    "GET",
    "/v0/tenants/{tenantId}/local-computers/{computerId}/local-models",
    () => view,
  );
  runtime.server.on(
    "GET",
    "/v0/tenants/{tenantId}/local-computers/{computerId}/model-source",
    () => ({
      online: true,
      status: {
        direct_pi: true,
        mode: "local",
        runtime: "pi",
      },
    }),
  );
  runtime.server.on(
    "POST",
    "/v0/tenants/{tenantId}/local-computers/{computerId}/local-models",
    () => ({ accepted: true }),
  );
  runtime.server.on(
    "GET",
    "/v0/tenants/{tenantId}/local-computers/{computerId}/local-models/download-source",
    () => ({ env_forced: false, source: "auto" }),
  );
  runtime.server.on(
    "GET",
    "/v0/tenants/{tenantId}/local-computers/{computerId}/local-models/kit-update",
    () => ({
      available: false,
      state: "idle",
      supported: false,
    }),
  );

  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const router = createMemoryRouter(
    [
      {
        element: (
          <Suspense fallback={null}>
            <ModelsPage />
          </Suspense>
        ),
        path: "/t/:tenantId/settings/models",
      },
    ],
    {
      initialEntries: [
        `/t/tenant-northstar/settings/models?computer=${view.computer.computer_id}`,
      ],
    },
  );

  render(
    <QueryClientProvider client={queryClient}>
      <TeamHubRuntimeProvider runtime={runtime}>
        <RouterProvider router={router} />
      </TeamHubRuntimeProvider>
    </QueryClientProvider>,
  );
}

describe("Settings -> Models Monitor header entry", () => {
  it("shows the Monitor link with a green live dot for the computer owner when a model is loaded", async () => {
    const view = labView({ viewer_is_owner: true });

    await renderModelsPage(view);
    const link = await screen.findByRole("link", { name: "Monitor" });
    expect(link).toHaveAttribute(
      "href",
      "/t/tenant-northstar/settings/models/monitor?computer=computer-lab",
    );
    expect(link.querySelector(".bg-app-success")).not.toBeNull();
  });

  it("hides the Monitor link when viewer_is_owner is false", async () => {
    const view = labView({ viewer_is_owner: false });

    await renderModelsPage(view);
    await screen.findByText("Qwen3 Coder 30B");
    expect(screen.queryByRole("link", { name: "Monitor" })).toBeNull();
  });
});

class MockGlobalEventSource {
  static instances: MockGlobalEventSource[] = [];
  closed = false;
  readonly listeners = new Map<string, ((event: MessageEvent) => void)[]>();
  readonly url: string;

  constructor(url: string | URL) {
    this.url = String(url);
    MockGlobalEventSource.instances.push(this);
  }

  addEventListener(type: string, listener: (event: MessageEvent) => void) {
    const existing = this.listeners.get(type) ?? [];
    existing.push(listener);
    this.listeners.set(type, existing);
  }

  close() {
    this.closed = true;
  }

  emit(type: string, payload: unknown) {
    const data =
      typeof payload === "string" ? payload : JSON.stringify(payload);
    for (const listener of this.listeners.get(type) ?? []) {
      listener(new MessageEvent(type, { data }));
    }
  }
}

describe("LocalModelMonitorPage side-by-side window activity", () => {
  it("does not subscribe to runtime.pageActivity and stays live when another window takes focus while visible", async () => {
    MockGlobalEventSource.instances = [];
    const originalEventSource = globalThis.EventSource;
    const visibilityDescriptor = Object.getOwnPropertyDescriptor(
      document,
      "visibilityState",
    );
    let visibilityState: DocumentVisibilityState = "visible";
    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      get: () => visibilityState,
    });
    globalThis.EventSource =
      MockGlobalEventSource as unknown as typeof EventSource;

    try {
      const runtime = createTestTeamHubRuntime();
      const subscribeSpy = vi.fn<PageActivity["subscribe"]>(
        () => () => undefined,
      );
      const isActiveSpy = vi.fn<PageActivity["isActive"]>(() => false);
      runtime.pageActivity = {
        isActive: isActiveSpy,
        subscribe: subscribeSpy,
      };
      runtime.seed.localComputers = [
        {
          active_operations: 0,
          computer_id: "comp-rtx-3050",
          display_name: "Studio RTX",
          last_seen_at: "2026-12-14T15:10:00Z",
          runtimes: [{ models: [], status: "ready", type: "pi" }],
          status: "online",
          upgrade_required: false,
          workspace_grants: [],
        },
      ];

      const queryClient = new QueryClient({
        defaultOptions: { queries: { retry: false } },
      });
      const router = createMemoryRouter(
        [
          {
            element: <LocalModelMonitorPage />,
            path: "/t/:tenantId/settings/models/monitor",
          },
        ],
        {
          initialEntries: [
            "/t/tenant-northstar/settings/models/monitor?computer=comp-rtx-3050",
          ],
        },
      );

      render(
        <QueryClientProvider client={queryClient}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <RouterProvider router={router} />
          </TeamHubRuntimeProvider>
        </QueryClientProvider>,
      );

      await vi.waitFor(() => {
        expect(MockGlobalEventSource.instances).toHaveLength(1);
      });
      // Monitor must ignore the single-tab exclusive runtime.pageActivity lock.
      expect(subscribeSpy).not.toHaveBeenCalled();
      expect(isActiveSpy).not.toHaveBeenCalled();

      const stream = MockGlobalEventSource.instances[0]!;
      expect(stream.closed).toBe(false);
      act(() => {
        stream.emit(
          "telemetry.snapshot",
          makeTelemetryView(makeDiscreteRtxSnapshot(), 1),
        );
      });

      expect(await screen.findByText("Generating · 77.6 t/s")).toBeVisible();
      expect(screen.queryByText("Paused (tab hidden)")).toBeNull();

      // Only hiding the document itself pauses the stream to 0 Hz.
      act(() => {
        visibilityState = "hidden";
        document.dispatchEvent(new Event("visibilitychange"));
      });
      expect(stream.closed).toBe(true);
      expect(await screen.findByText("Paused (tab hidden)")).toBeVisible();
    } finally {
      globalThis.EventSource = originalEventSource;
      if (visibilityDescriptor) {
        Object.defineProperty(
          document,
          "visibilityState",
          visibilityDescriptor,
        );
      } else {
        delete (document as { visibilityState?: DocumentVisibilityState })
          .visibilityState;
      }
    }
  });
});
