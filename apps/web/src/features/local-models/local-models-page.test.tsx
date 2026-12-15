import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act as reactAct,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { StrictMode, Suspense } from "react";
import { createMemoryRouter, RouterProvider, useLocation } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";

import { TeamHubEventSync } from "@/features/rooms/event-sync";
import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import type { TeamHubLocalComputerPage } from "@/features/teamhub/teamhub-types";
import { resetLanguageForTest, setLanguage } from "@/i18n/language";
import zhCN from "@/i18n/locales/zh-CN.json";
import {
  acceptTenantAgentUpdates,
  createTestTeamHubRuntime,
  type TestTeamHubRuntime,
} from "@/test/teamhub-test-runtime";
import { teamHubErrorResponse } from "@/test/teamhub-test-server";

import { localComputersQueryOptions } from "@/features/local-computer/local-computer-queries";

import { ModelsPage } from "./local-models-page";
import type { LocalModelsView } from "./local-models-queries";
import {
  gb,
  gpuPool,
  labView,
  localModel,
  macView,
  memoryPool,
  modelView,
} from "./local-models-test-support";

const tenantId = "tenant-northstar";
const viewPath =
  "/v0/tenants/{tenantId}/local-computers/{computerId}/local-models";
const actionPath =
  "/v0/tenants/{tenantId}/local-computers/{computerId}/local-models/{modelId}/actions";
const modelSourcePath =
  "/v0/tenants/{tenantId}/local-computers/{computerId}/model-source";

type InventoryComputer = TeamHubLocalComputerPage["items"][number];

interface Fixture {
  actions: { body: unknown; computerId: string; modelId: string }[];
  refreshes: string[];
  runtime: TestTeamHubRuntime;
  views: Record<string, LocalModelsView>;
}

function setup(
  views: LocalModelsView[] = [labView(), macView()],
  inventory?: InventoryComputer[],
): Fixture {
  const runtime = createTestTeamHubRuntime();
  const template = runtime.seed.localComputers[0]!;
  runtime.seed.localComputers =
    inventory ??
    views.map((view) => ({
      ...template,
      computer_id: view.computer.computer_id,
      display_name: view.computer.display_name,
      status: view.computer.status,
    }));
  const fixture: Fixture = {
    actions: [],
    refreshes: [],
    runtime,
    views: Object.fromEntries(
      views.map((view) => [view.computer.computer_id, view]),
    ),
  };
  runtime.server
    // A Computer that cannot switch sources reports none: the library alone.
    .on("GET", modelSourcePath, ({ params }) =>
      Response.json({
        computer_id: params.computerId,
        online: true,
        viewer_is_owner: true,
      }),
    )
    .on("GET", viewPath, ({ params }) => {
      const view = fixture.views[params.computerId!];
      return view ?? teamHubErrorResponse(404, "LOCAL_COMPUTER_NOT_FOUND");
    })
    .on("POST", viewPath, ({ params }) => {
      fixture.refreshes.push(params.computerId!);
      return Response.json(
        { action: "refresh", computer_id: params.computerId },
        { status: 202 },
      );
    })
    .on("POST", actionPath, ({ body, params }) => {
      fixture.actions.push({
        body,
        computerId: params.computerId!,
        modelId: params.modelId!,
      });
      return Response.json(
        {
          action: (body as { action: string }).action,
          computer_id: params.computerId,
          model_id: params.modelId,
        },
        { status: 202 },
      );
    });
  return fixture;
}

function inventoryComputer(view: LocalModelsView): InventoryComputer {
  const template = createTestTeamHubRuntime().seed.localComputers[0]!;
  return {
    ...template,
    computer_id: view.computer.computer_id,
    display_name: view.computer.display_name,
    status: view.computer.status,
  };
}

function CurrentSearch() {
  return <p>Address search: {useLocation().search}</p>;
}

// The page suspends until the Computer inventory loads, and React holds a
// revealed Suspense boundary for 300 ms; loading the inventory first renders
// the page at once.
async function renderPage(
  fixture: Fixture,
  search = "",
  options: { strictMode?: boolean } = {},
) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  await queryClient.ensureQueryData(
    localComputersQueryOptions(fixture.runtime.client, tenantId),
  );
  const router = createMemoryRouter(
    [
      {
        element: (
          <Suspense fallback={<p>Loading page</p>}>
            <ModelsPage />
            <CurrentSearch />
          </Suspense>
        ),
        path: "/t/:tenantId/settings/models",
      },
      {
        element: <p>Computers page</p>,
        path: "/t/:tenantId/settings/computers",
      },
      {
        element: <p>Another Me room</p>,
        path: "/t/:tenantId/rooms/:roomId/chat",
      },
    ],
    { initialEntries: [`/t/${tenantId}/settings/models${search}`] },
  );
  const tree = (
    <QueryClientProvider client={queryClient}>
      <TeamHubRuntimeProvider runtime={fixture.runtime}>
        <TeamHubEventSync />
        <RouterProvider router={router} />
      </TeamHubRuntimeProvider>
    </QueryClientProvider>
  );
  render(options.strictMode ? <StrictMode>{tree}</StrictMode> : tree);
  return router;
}

function cards() {
  return within(screen.getByRole("region", { name: "Models" })).getAllByRole(
    "article",
  );
}

function card(name: string) {
  return cards().find(
    (item) => within(item).queryByRole("button", { name }) !== null,
  )!;
}

/** Each card as "name: status line", or the name alone without one, in page order. */
function statuses() {
  return cards().map((item) => {
    const toggle = within(item).getAllByRole("button")[0]!;
    const name = toggle.getAttribute("aria-label")!;
    const statusText = item.querySelector("[data-status-line]")?.textContent;
    return statusText ? `${name}: ${statusText}` : name;
  });
}

/** The text on a card's info icon, and the issue tone that colors it. */
function infoOf(name: string) {
  const item = card(name);
  return {
    text: item.querySelector('[role="tooltip"]')?.textContent ?? "",
    tone: item.querySelector("[data-issue]")?.getAttribute("data-issue"),
  };
}

/** Opens the disclosure of models this computer cannot download. */
function openBlocked() {
  fireEvent.click(
    screen.getByRole("button", { name: /^Not available on this computer/ }),
  );
}

async function findModels() {
  return screen.findByRole("region", { name: "Models" });
}

function publishSnapshot(fixture: Fixture, view: LocalModelsView) {
  fixture.views[view.computer.computer_id] = view;
  fixture.runtime.events.emitSignal({
    hint: {
      id: view.computer.computer_id,
      resource: "local-models",
      tenant_id: tenantId,
    },
    type: "resource.invalidated",
  });
}

/** One card's status line, without its model name. */
function statusOf(name: string) {
  return statuses()
    .find((line) => line === name || line.startsWith(`${name}: `))!
    .slice(name.length + 2);
}

/**
 * Holds every action request until the returned function answers it with
 * respond(), as a Computer that takes a while to decide.
 */
function holdActions(fixture: Fixture, respond: () => Response) {
  const held: (() => void)[] = [];
  fixture.runtime.server.on(
    "POST",
    actionPath,
    () => new Promise((resolve) => held.push(() => resolve(respond()))),
  );
  return () => {
    for (const release of held.splice(0)) release();
  };
}

function accepted(action: string) {
  return Response.json(
    { action, computer_id: "computer-lab", model_id: "held" },
    { status: 202 },
  );
}

function enableReadyPi(fixture: Fixture) {
  for (const computer of fixture.runtime.seed.localComputers) {
    computer.runtimes = [
      ...computer.runtimes.filter((runtime) => runtime.type !== "pi"),
      {
        models: [],
        status: "ready",
        type: "pi",
        version: "1.3.0",
      },
    ];
  }
}

function withModel(
  view: LocalModelsView,
  modelId: string,
  fields: Partial<LocalModelsView["models"][number]["model"]>,
): LocalModelsView {
  return {
    ...view,
    models: view.models.map((item) =>
      item.model.id === modelId
        ? { ...item, model: { ...item.model, ...fields } }
        : item,
    ),
  };
}

afterEach(() => {
  delete (window as { lingerDesktop?: unknown }).lingerDesktop;
});

describe("Free up memory", () => {
  const snapshot = "a".repeat(32);
  const refreshed = "b".repeat(32);
  const path = `${viewPath}/close-apps`;
  const browser = {
    app_id: "app_0000000000000001",
    name: "Browser",
    bytes: gb(4),
    ram_bytes: gb(2),
    vram_bytes: gb(4),
    process_count: 3,
    can_close: true,
  };
  const editor = {
    app_id: "app_0000000000000002",
    name: "Editor",
    bytes: gb(2),
    can_close: true,
  };
  const blocked = {
    app_id: "app_0000000000000003",
    name: "System",
    bytes: gb(1),
    can_close: false,
    block_reason: "system_protected",
  };
  const model = localModel({
    id: "test-model",
    name: "Test model",
    state: "idle",
    memory_bytes: gb(12),
    availability: {
      downloadable: true,
      reason: {
        code: "MEMORY_INSUFFICIENT",
        have_bytes: gb(4),
        need_bytes: gb(10),
        memory_kind: "vram",
      },
    },
  });
  const pool = {
    ...gpuPool(0, 16),
    used_bytes: gb(12),
    external_holders: [browser, editor, blocked],
  };
  const view = labView({
    models: [modelView(model)],
    pools: [pool],
    snapshot_id: snapshot,
  });

  const admitted = withModel(view, model.id, {
    fits_now: true,
    minimum_memory_bytes: gb(10),
    availability: { downloadable: true },
  });

  it.each([
    { listed: true, expired: false },
    { listed: false, expired: false },
    { listed: true, expired: true },
  ])(
    "pins force to the graceful snapshot (still listed: $listed, original snapshot expired: $expired)",
    async ({ listed, expired }) => {
      const fixture = setup([view]);
      const calls: unknown[] = [];
      fixture.runtime.server.on("POST", path, ({ body }) => {
        calls.push(body);
        const first = calls.length === 1;
        if (!first && expired) {
          fixture.views["computer-lab"] = {
            ...view,
            snapshot_id: "c".repeat(32),
          };
          return teamHubErrorResponse(409, "CLOSE_APPS_SNAPSHOT_STALE");
        }
        fixture.views["computer-lab"] = {
          ...(first ? view : admitted),
          snapshot_id: first ? refreshed : "c".repeat(32),
          observed_at: first
            ? "2026-11-13T10:00:05.000Z"
            : "2026-11-13T10:00:10.000Z",
          pools: [
            {
              ...pool,
              used_bytes: gb(first ? 8 : 5),
              external_holders:
                first && listed ? [{ ...editor, bytes: 1 }] : [],
            },
          ],
        };
        return Response.json({
          computer_id: "computer-lab",
          snapshot_id: snapshot,
          mode: first ? "graceful" : "force",
          all_closed: !first,
          results: first
            ? [
                { app_id: browser.app_id, status: "closed" },
                { app_id: editor.app_id, status: "still_running" },
              ]
            : [{ app_id: editor.app_id, status: "closed" }],
        });
      });
      await renderPage(fixture);
      await findModels();
      fireEvent.click(
        within(card("Test model")).getByRole("button", {
          name: "Free up memory",
        }),
      );
      const dialog = within(
        screen.getByRole("dialog", { name: "Free up memory for Test model" }),
      );
      expect(dialog.getByText("4 GB / 10 GB available")).toBeVisible();
      expect(
        dialog.getByText("3 processes · 2 GB RAM · 4 GB VRAM"),
      ).toBeVisible();
      expect(dialog.getByRole("checkbox", { name: "System" })).toBeDisabled();
      expect(dialog.getByText("Protected system process")).toBeVisible();
      fireEvent.click(dialog.getByRole("checkbox", { name: "Browser" }));
      expect(dialog.getByText("Need 2 GB more")).toBeVisible();
      fireEvent.click(dialog.getByRole("checkbox", { name: "Editor" }));
      expect(dialog.getByText("Enough memory")).toBeVisible();
      expect(
        dialog.queryByRole("button", { name: "Start Test model" }),
      ).toBeNull();
      fireEvent.click(
        dialog.getByRole("button", { name: "Ask 2 apps to close" }),
      );
      expect(await dialog.findByText("Still running")).toBeVisible();
      expect(dialog.getByText("Closed")).toBeVisible();
      expect(await dialog.findByText("8 GB / 10 GB available")).toBeVisible();
      expect(calls).toEqual([
        {
          app_ids: [browser.app_id, editor.app_id],
          mode: "graceful",
          snapshot_id: snapshot,
        },
      ]);
      fireEvent.click(dialog.getByRole("button", { name: "Force close…" }));
      expect(
        screen.getByText(
          "Force closing quits Editor immediately and unsaved changes may be lost.",
        ),
      ).toBeVisible();
      fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
      expect(calls).toHaveLength(1);
      const refreshes = fixture.refreshes.length;
      fireEvent.click(screen.getByRole("button", { name: "Force close…" }));
      fireEvent.click(
        screen.getByRole("button", { name: "Force close 1 app" }),
      );
      await waitFor(() =>
        expect(calls[1]).toEqual({
          app_ids: [editor.app_id],
          mode: "force",
          snapshot_id: snapshot,
        }),
      );
      const updated = within(
        await screen.findByRole("dialog", {
          name: "Free up memory for Test model",
        }),
      );
      if (expired) {
        expect(await updated.findByText(/App list refreshed/)).toBeVisible();
        expect(updated.queryByText("Force close…")).toBeNull();
        expect(
          await updated.findByRole("checkbox", { name: "Editor" }),
        ).not.toBeChecked();
        expect(fixture.refreshes.length).toBeGreaterThan(refreshes);
        expect(calls).toHaveLength(2);
        return;
      }
      const start = await updated.findByRole("button", {
        name: "Start Test model",
      });
      expect(updated.queryByText("Force close…")).toBeNull();
      fireEvent.click(start);
      await waitFor(() =>
        expect(fixture.actions).toEqual([
          {
            body: { action: "load" },
            computerId: "computer-lab",
            modelId: model.id,
          },
        ]),
      );
      expect(screen.queryByRole("dialog")).toBeNull();
    },
  );

  it.each(["protected", "expired", "stale"])(
    "preserves the Browser batch when the Editor confirmation becomes %s",
    async (reason) => {
      const second = {
        ...view,
        snapshot_id: refreshed,
        snapshot_expires_at: new Date(Date.now() + 120_000).toISOString(),
      };
      const fixture = setup([
        {
          ...view,
          snapshot_expires_at: new Date(Date.now() + 60_000).toISOString(),
        },
      ]);
      const calls: unknown[] = [];
      fixture.runtime.server.on("POST", path, ({ body }) => {
        calls.push(body);
        if (calls.length === 3 && reason === "stale") {
          return teamHubErrorResponse(409, "CLOSE_APPS_SNAPSHOT_STALE");
        }
        const first = calls.length === 1;
        const graceful = calls.length <= 2;
        if (first) fixture.views["computer-lab"] = second;
        return Response.json({
          computer_id: "computer-lab",
          snapshot_id: first ? snapshot : refreshed,
          mode: graceful ? "graceful" : "force",
          all_closed: !graceful,
          results: [
            {
              app_id: first ? editor.app_id : browser.app_id,
              status: graceful ? "still_running" : "closed",
            },
          ],
        });
      });
      await renderPage(fixture);
      await findModels();
      vi.useFakeTimers();
      try {
        const advance = (ms = 100) =>
          reactAct(async () => {
            await vi.advanceTimersByTimeAsync(ms);
          });
        fireEvent.click(
          within(card(model.name)).getByRole("button", {
            name: "Free up memory",
          }),
        );
        const dialog = within(screen.getByRole("dialog"));
        for (const name of ["Editor", "Browser"]) {
          fireEvent.click(dialog.getByRole("checkbox", { name }));
          fireEvent.click(
            dialog.getByRole("button", { name: "Ask 1 app to close" }),
          );
          await advance();
        }
        expect(calls).toEqual([
          { mode: "graceful", snapshot_id: snapshot, app_ids: [editor.app_id] },
          {
            mode: "graceful",
            snapshot_id: refreshed,
            app_ids: [browser.app_id],
          },
        ]);
        fireEvent.click(dialog.getByRole("button", { name: "Force close…" }));
        expect(screen.getByText(/Force closing quits Editor/)).toBeVisible();
        if (reason === "protected") {
          publishSnapshot(fixture, {
            ...second,
            snapshot_id: "c".repeat(32),
            pools: [
              {
                ...pool,
                external_holders: [{ ...editor, can_close: false }, browser],
              },
            ],
          });
          await advance();
        } else if (reason === "expired") {
          await advance(60_001);
        } else {
          fireEvent.click(
            screen.getByRole("button", { name: "Force close 1 app" }),
          );
          await advance();
          expect(calls[2]).toEqual({
            mode: "force",
            snapshot_id: snapshot,
            app_ids: [editor.app_id],
          });
          expect(screen.getByText(/App list refreshed/)).toBeVisible();
        }
        expect(
          screen.queryByRole("dialog", { name: "Force close apps?" }),
        ).toBeNull();
        if (reason !== "stale") {
          expect(screen.getByText(/Review the app list/)).toBeVisible();
          expect(calls).toHaveLength(2);
        }
        fireEvent.click(screen.getByRole("button", { name: "Force close…" }));
        expect(screen.getByText(/Force closing quits Browser/)).toBeVisible();
        if (reason === "protected") {
          publishSnapshot(fixture, { ...second, snapshot_id: "d".repeat(32) });
          await advance();
          expect(screen.getByText(/Force closing quits Browser/)).toBeVisible();
        }
        fireEvent.click(
          screen.getByRole("button", { name: "Force close 1 app" }),
        );
        await advance();
        expect(calls.at(-1)).toEqual({
          mode: "force",
          snapshot_id: refreshed,
          app_ids: [browser.app_id],
        });
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it.each([true, false])(
    "clears an expired force warning when capacity recovers (another graceful close: %s)",
    async (closeAgain) => {
      const fixture = setup([
        {
          ...view,
          snapshot_expires_at: new Date(Date.now() + 60_000).toISOString(),
        },
      ]);
      fixture.runtime.server.on("POST", path, ({ body }) => {
        const { snapshot_id: snapshotId } = body as { snapshot_id: string };
        const first = snapshotId === snapshot;
        if (first) {
          fixture.views["computer-lab"] = {
            ...view,
            snapshot_id: refreshed,
            snapshot_expires_at: new Date(Date.now() + 120_000).toISOString(),
          };
        }
        return Response.json({
          computer_id: "computer-lab",
          snapshot_id: snapshotId,
          mode: "graceful",
          all_closed: !first,
          results: [
            {
              app_id: first ? editor.app_id : browser.app_id,
              status: first ? "still_running" : "closed",
            },
          ],
        });
      });
      await renderPage(fixture);
      await findModels();
      vi.useFakeTimers();
      try {
        fireEvent.click(
          within(card(model.name)).getByRole("button", {
            name: "Free up memory",
          }),
        );
        const dialog = within(screen.getByRole("dialog"));
        fireEvent.click(dialog.getByRole("checkbox", { name: "Editor" }));
        fireEvent.click(
          dialog.getByRole("button", { name: "Ask 1 app to close" }),
        );
        await reactAct(() => vi.advanceTimersByTimeAsync(100));
        fireEvent.click(dialog.getByRole("button", { name: "Force close…" }));
        expect(screen.getByText(/Force closing quits Editor/)).toBeVisible();
        await reactAct(() => vi.advanceTimersByTimeAsync(60_001));
        expect(screen.getByText(/Review the app list/)).toBeVisible();
      } finally {
        vi.useRealTimers();
      }
      const dialog = within(screen.getByRole("dialog"));
      if (closeAgain) {
        fireEvent.click(dialog.getByRole("checkbox", { name: "Browser" }));
        fireEvent.click(
          dialog.getByRole("button", { name: "Ask 1 app to close" }),
        );
        await dialog.findByText("Closed");
        expect(dialog.queryByText(/Review the app list/)).toBeNull();
        expect(
          dialog.getByText("Checking updated model capacity…"),
        ).toBeVisible();
      }
      publishSnapshot(fixture, {
        ...admitted,
        snapshot_id: "c".repeat(32),
        pools: [{ ...pool, used_bytes: gb(5) }],
      });
      expect(
        await dialog.findByRole("button", { name: "Start Test model" }),
      ).toBeEnabled();
      expect(dialog.queryByText(/Review the app list/)).toBeNull();
      expect(dialog.queryByText("Checking updated model capacity…")).toBeNull();
    },
  );

  it("keeps the 4 GB refusal over a cached 11 GB until a new planner snapshot arrives", async () => {
    const refused = withModel(
      {
        ...admitted,
        pools: [{ ...pool, used_bytes: gb(5) }],
      },
      model.id,
      {
        fit: "none",
        pool: undefined,
        note: { code: "NO_ROOM_TO_LOAD" },
      },
    );
    const fixture = setup([refused]);
    fixture.runtime.server.on("POST", actionPath, () =>
      Response.json(
        {
          error: {
            code: "LOCAL_MODEL_MEMORY_INSUFFICIENT",
            details: [
              { field: "pool", reason: pool.id },
              { field: "need_bytes", reason: String(gb(10)) },
              { field: "free_bytes", reason: String(gb(4)) },
            ],
            message: "Insufficient memory",
            request_id: "memory-refusal",
          },
        },
        { status: 409 },
      ),
    );
    await renderPage(fixture);
    await findModels();
    fireEvent.click(
      within(card(model.name)).getByRole("button", {
        name: "Start Test model",
      }),
    );
    const banner = within(await screen.findByRole("alert"));
    fireEvent.click(banner.getByRole("button", { name: "Free up memory" }));
    const dialog = within(screen.getByRole("dialog"));
    expect(dialog.getByText("4 GB / 10 GB available")).toBeVisible();
    expect(
      dialog.queryByRole("button", { name: "Start Test model" }),
    ).toBeNull();
    fireEvent.click(dialog.getByRole("button", { name: "Close" }));

    publishSnapshot(fixture, {
      ...withModel(admitted, model.id, { name: "Updated model" }),
      observed_at: "2026-11-13T10:00:05.000Z",
      snapshot_id: refreshed,
      pools: [{ ...pool, used_bytes: gb(5) }],
    });
    await screen.findByRole("button", { name: "Start Updated model" });
    fireEvent.click(banner.getByRole("button", { name: "Free up memory" }));
    const reopened = within(screen.getByRole("dialog"));
    expect(reopened.getByText("11 GB / 10 GB available")).toBeVisible();
    expect(
      reopened.getByRole("button", { name: "Start Updated model" }),
    ).toBeEnabled();
  });

  it("waits for planner capacity even when close-apps reports plenty of OS memory", async () => {
    const initial = {
      ...withModel(view, model.id, {
        memory_bytes: gb(9),
        availability: {
          downloadable: true,
          reason: {
            code: "MEMORY_INSUFFICIENT",
            need_bytes: gb(9),
            have_bytes: gb(6.8),
            memory_kind: "vram",
          },
        },
      }),
      pools: [{ ...pool, used_bytes: gb(9.2) }],
    };
    const fixture = setup([initial]);
    fixture.runtime.server.on("POST", path, () =>
      Response.json({
        computer_id: "computer-lab",
        snapshot_id: snapshot,
        mode: "graceful",
        all_closed: true,
        available_bytes: gb(10),
        pools: [{ id: pool.id, available_bytes: gb(10) }],
        results: [{ app_id: browser.app_id, status: "closed" }],
      }),
    );
    await renderPage(fixture);
    await findModels();
    fireEvent.click(
      within(card(model.name)).getByRole("button", { name: "Free up memory" }),
    );
    const dialog = within(screen.getByRole("dialog"));
    fireEvent.click(dialog.getByRole("checkbox", { name: "Browser" }));
    fireEvent.click(dialog.getByRole("button", { name: "Ask 1 app to close" }));
    await dialog.findByText("Closed");
    expect(
      dialog.queryByRole("button", { name: "Start Test model" }),
    ).toBeNull();
    expect(dialog.getByText("6.8 GB / 9 GB available")).toBeVisible();
    expect(dialog.getByText("Checking updated model capacity…")).toBeVisible();
    const tick = {
      ...withModel(initial, model.id, { availability: { downloadable: true } }),
      observed_at: "2026-11-13T10:00:05.000Z",
      pools: [{ ...pool, used_bytes: gb(7) }],
    };
    publishSnapshot(fixture, tick);
    await dialog.findByText("9 GB / 9 GB available");
    expect(dialog.getByText("Checking updated model capacity…")).toBeVisible();
    expect(
      dialog.queryByRole("button", { name: "Start Test model" }),
    ).toBeNull();
    publishSnapshot(fixture, { ...tick, snapshot_id: refreshed });
    expect(
      await dialog.findByRole("button", { name: "Start Test model" }),
    ).toBeEnabled();
    expect(dialog.queryByText("Checking updated model capacity…")).toBeNull();
  });

  it("recognizes a new planner snapshot rounded down to the same second as a progress tick", async () => {
    const fixture = setup([
      { ...view, observed_at: "2026-11-13T10:00:01.123Z" },
    ]);
    fixture.runtime.server.on("POST", path, () => {
      fixture.views["computer-lab"] = {
        ...admitted,
        observed_at: "2026-11-13T10:00:01Z",
        snapshot_id: refreshed,
        pools: [{ ...pool, used_bytes: gb(5) }],
      };
      return Response.json({
        computer_id: "computer-lab",
        snapshot_id: snapshot,
        mode: "graceful",
        all_closed: true,
        results: [{ app_id: editor.app_id, status: "closed" }],
      });
    });
    await renderPage(fixture);
    await findModels();
    fireEvent.click(
      within(card(model.name)).getByRole("button", { name: "Free up memory" }),
    );
    const dialog = within(screen.getByRole("dialog"));
    fireEvent.click(dialog.getByRole("checkbox", { name: "Editor" }));
    fireEvent.click(dialog.getByRole("button", { name: "Ask 1 app to close" }));
    await dialog.findByText("Closed");
    await dialog.findByText("11 GB / 10 GB available");
    expect(dialog.queryByText("Checking updated model capacity…")).toBeNull();
    expect(
      dialog.getByRole("button", { name: "Start Test model" }),
    ).toBeEnabled();
  });

  it.each([
    {
      block: "CUDA admission",
      updated: withModel(admitted, model.id, { fit: "gpu", fits_now: false }),
    },
    {
      block: "memory availability",
      updated: withModel(view, model.id, {
        minimum_memory_bytes: gb(10),
        availability: {
          downloadable: true,
          reason: {
            code: "MEMORY_INSUFFICIENT",
            need_bytes: gb(10),
            have_bytes: gb(9.5),
            memory_kind: "vram",
          },
        },
      }),
    },
    {
      block: "load check",
      updated: withModel(view, model.id, {
        availability: { downloadable: true },
      }),
    },
  ])(
    "waits for $block when free bytes exceed the original target",
    async ({ updated }) => {
      const fixture = setup([view]);
      await renderPage(fixture);
      await findModels();
      fireEvent.click(
        within(card(model.name)).getByRole("button", {
          name: "Free up memory",
        }),
      );
      const dialog = within(screen.getByRole("dialog"));
      publishSnapshot(fixture, {
        ...updated,
        pools: [{ ...pool, used_bytes: gb(5.5) }],
        snapshot_id: refreshed,
      });
      await dialog.findByText("10.5 GB / 10 GB available");
      expect(
        dialog.queryByRole("button", { name: "Start Test model" }),
      ).toBeNull();
      publishSnapshot(fixture, {
        ...admitted,
        pools: [{ ...pool, used_bytes: gb(5) }],
        snapshot_id: "c".repeat(32),
      });
      expect(
        await dialog.findByRole("button", { name: "Start Test model" }),
      ).toBeEnabled();
    },
  );

  it("pauses graceful close on expiry and keeps the surviving selection on recheck", async () => {
    const fixture = setup([
      {
        ...view,
        snapshot_expires_at: new Date(Date.now() + 60_000).toISOString(),
      },
    ]);
    const calls: unknown[] = [];
    fixture.runtime.server.on("POST", path, ({ body }) => {
      calls.push(body);
      return Response.json({
        computer_id: "computer-lab",
        snapshot_id: refreshed,
        mode: "graceful",
        all_closed: true,
        results: [{ app_id: browser.app_id, status: "closed" }],
      });
    });
    await renderPage(fixture);
    await findModels();
    vi.useFakeTimers();
    try {
      fireEvent.click(
        within(card(model.name)).getByRole("button", {
          name: "Free up memory",
        }),
      );
      const dialog = within(screen.getByRole("dialog"));
      fireEvent.click(dialog.getByRole("checkbox", { name: "Browser" }));
      fireEvent.click(dialog.getByRole("checkbox", { name: "Editor" }));
      const submit = dialog.getByRole("button", {
        name: "Ask 2 apps to close",
      });
      expect(submit).toBeEnabled();
      await reactAct(() => vi.advanceTimersByTimeAsync(60_001));
      expect(submit).toBeDisabled();
      expect(dialog.getByText(/App list expired/)).toBeVisible();
      expect(calls).toHaveLength(0);
    } finally {
      vi.useRealTimers();
    }
    fixture.views["computer-lab"] = {
      ...view,
      snapshot_id: refreshed,
      snapshot_expires_at: new Date(Date.now() + 120_000).toISOString(),
      observed_at: "2026-11-13T10:01:05.000Z",
      pools: [{ ...pool, external_holders: [browser] }],
    };
    const dialog = within(screen.getByRole("dialog"));
    fireEvent.click(dialog.getByRole("button", { name: "Recheck memory" }));
    const submit = await dialog.findByRole("button", {
      name: "Ask 1 app to close",
    });
    expect(dialog.queryByText(/App list expired/)).toBeNull();
    expect(dialog.getByRole("checkbox", { name: "Browser" })).toBeChecked();
    fireEvent.click(submit);
    await dialog.findByText("Closed");
    expect(calls).toEqual([
      { mode: "graceful", app_ids: [browser.app_id], snapshot_id: refreshed },
    ]);
  });

  it("clears stale selection and requests a new snapshot from Make room", async () => {
    const fixture = setup([view]);
    fixture.runtime.server.on("POST", path, () =>
      teamHubErrorResponse(409, "CLOSE_APPS_SNAPSHOT_STALE"),
    );
    await renderPage(fixture);
    await findModels();
    fireEvent.click(
      within(card("Test model")).getByRole("button", {
        name: "Start Test model",
      }),
    );
    fireEvent.click(screen.getByRole("button", { name: "Free up memory…" }));
    const before = fixture.refreshes.length;
    const dialog = within(screen.getByRole("dialog"));
    const checkbox = dialog.getByRole("checkbox", { name: "Browser" });
    fireEvent.click(checkbox);
    fireEvent.click(dialog.getByRole("button", { name: "Ask 1 app to close" }));
    expect(
      await dialog.findByText(
        "App list refreshed — select apps again to close them.",
      ),
    ).toBeVisible();
    expect(checkbox).not.toBeChecked();
    await waitFor(() =>
      expect(fixture.refreshes.length).toBeGreaterThan(before),
    );
    expect(dialog.queryByText("Force close…")).toBeNull();
  });

  it("shows access denied without a force action and rechecks standalone memory", async () => {
    const fixture = setup([labView({ pools: [pool], snapshot_id: snapshot })]);
    fixture.runtime.server.on("POST", path, () =>
      Response.json({
        computer_id: "computer-lab",
        snapshot_id: snapshot,
        mode: "graceful",
        all_closed: false,
        results: [{ app_id: browser.app_id, status: "access_denied" }],
      }),
    );
    await renderPage(fixture);
    await findModels();
    fireEvent.click(screen.getByRole("button", { name: "Free up memory" }));
    const dialog = within(screen.getByRole("dialog"));
    fireEvent.click(dialog.getByRole("checkbox", { name: "Browser" }));
    expect(dialog.getByText("Selected to close: 6 GB")).toBeVisible();
    fireEvent.click(dialog.getByRole("button", { name: "Ask 1 app to close" }));
    expect(await dialog.findByText("Access denied")).toBeVisible();
    expect(dialog.queryByText("Force close…")).toBeNull();
  });

  it("keeps legacy holders read-only in Details and lets owners recheck", async () => {
    const fixture = setup([
      labView({
        pools: [
          { ...pool, external_holders: [{ name: "Browser", bytes: gb(1) }] },
        ],
      }),
    ]);
    await renderPage(fixture);
    await findModels();
    fireEvent.click(screen.getByRole("button", { name: "Details" }));
    fireEvent.click(
      within(screen.getByRole("dialog")).getByRole("button", {
        name: "Free up memory",
      }),
    );
    const dialog = within(screen.getByRole("dialog"));
    expect(dialog.getByText("Browser")).toBeVisible();
    expect(dialog.queryByRole("checkbox")).toBeNull();
    expect(dialog.getByText(/Quit apps on lab-118/)).toBeVisible();
    const before = fixture.refreshes.length;
    fireEvent.click(dialog.getByRole("button", { name: "Recheck memory" }));
    await waitFor(() =>
      expect(fixture.refreshes.length).toBeGreaterThan(before),
    );
  });

  it.each(["offline", "read-only"])(
    "hides reclaim actions when %s",
    async (state) => {
      await renderPage(
        setup([
          {
            ...view,
            viewer_is_owner: state !== "read-only",
            computer: {
              ...view.computer,
              status: state === "offline" ? "offline" : "online",
            },
          },
        ]),
      );
      await findModels();
      expect(
        screen.queryByRole("button", { name: "Free up memory" }),
      ).toBeNull();
      fireEvent.click(screen.getByRole("button", { name: "Details" }));
      expect(
        screen.queryByRole("button", { name: "Free up memory" }),
      ).toBeNull();
    },
  );
});

describe("LocalModelsPage", () => {
  it("lists every model once with its status, as the Computer reported it", async () => {
    await renderPage(setup());
    await findModels();

    expect(
      screen.getByRole("heading", { level: 2, name: "My Models" }),
    ).toBeVisible();
    expect(
      screen.getByRole("heading", { level: 2, name: "Model Market" }),
    ).toBeVisible();
    // Installed models first; what can be downloaded needs no status line.
    expect(statuses()).toEqual([
      "Qwen3 Coder 30B: Running",
      "Gemma 3 27B: Stopped",
      "GPT-OSS 20B",
      "Gemma 3 4B",
      "Llama 3.3 70B",
    ]);
    expect(within(card("GPT-OSS 20B")).getByText("Recommended")).toBeVisible();
    expect(screen.queryByText("Sample data")).not.toBeInTheDocument();

    // A model this computer can never hold waits, dimmed and without an
    // action, behind a collapsed disclosure.
    const disclosure = screen.getByRole("button", {
      name: "Not available on this computer (1)",
    });
    expect(disclosure).toHaveAttribute("aria-expanded", "false");
    openBlocked();
    expect(disclosure).toHaveAttribute("aria-expanded", "true");
    expect(statuses()).toContain("Llama 3.1 405B");
    // Only its name, which opens the details; no action.
    expect(within(card("Llama 3.1 405B")).getAllByRole("button")).toHaveLength(
      1,
    );
    expect(infoOf("Llama 3.1 405B").text).toBe(
      "Needs 230 GB of memory; this computer has 102.4 GB for models.",
    );
    openBlocked();
    expect(disclosure).toHaveAttribute("aria-expanded", "false");
    expect(statuses()).not.toContain("Llama 3.1 405B");
  });

  it("marks the model the Computer recommends, whatever its fit", async () => {
    // localmodels recommends what its stack would install: on a small Mac a
    // ladder model, on a small card a fallback that runs from system memory.
    const absent = (
      id: string,
      name: string,
      fit: "system" | "unified",
      recommended: boolean,
    ) =>
      modelView(
        localModel({
          download_bytes: gb(2.6),
          family: "other",
          fit,
          id,
          memory_bytes: gb(4.9),
          name,
          pool: fit === "system" ? "system" : "unified",
          recommended,
        }),
      );
    const fixture = setup([
      macView({
        models: [
          absent("qwen3.8-27b-iq3s:UD-IQ3_S", "Qwen3.8 27B", "unified", false),
          absent("spark-x2.6-4b:Q4_K_M", "Spark-X2.6 4B", "unified", true),
        ],
      }),
      labView({
        computer: { ...labView().computer, computer_id: "computer-win" },
        models: [absent("qwen3.5-9b:Q4_K_M", "Qwen3.5 9B", "system", true)],
      }),
    ]);
    await renderPage(fixture, "?computer=computer-mac");
    await findModels();
    expect(statuses()).toEqual(["Spark-X2.6 4B", "Qwen3.8 27B"]);
    expect(
      within(card("Spark-X2.6 4B")).getByText("Recommended"),
    ).toBeVisible();
    expect(card("Spark-X2.6 4B")).toHaveAttribute("data-recommended", "true");

    cleanup();
    await renderPage(fixture, "?computer=computer-win");
    await waitFor(() => expect(statuses()).toEqual(["Qwen3.5 9B"]));
    expect(within(card("Qwen3.5 9B")).getByText("Recommended")).toBeVisible();
  });

  it("expands each row on its own to show a model's key figures", async () => {
    await renderPage(setup());
    await findModels();

    const coder = screen.getByRole("button", { name: "Qwen3 Coder 30B" });
    fireEvent.click(coder);
    expect(coder).toHaveAttribute("aria-expanded", "true");
    const details = screen.getByRole("region", {
      name: "Qwen3 Coder 30B details",
    });
    for (const [label, value] of [
      ["Memory", "21.4 GB"],
      ["On disk", "18.6 GB"],
      ["Context", "128K"],
    ]) {
      expect(details).toHaveTextContent(`${value}${label}`);
    }
    // The API address stays hidden until asked for.
    expect(details).not.toHaveTextContent("http://127.0.0.1:18100/v1");
    fireEvent.click(
      within(details).getByRole("button", { name: "Show API address" }),
    );
    expect(details).toHaveTextContent("http://127.0.0.1:18100/v1");
    expect(details).not.toHaveTextContent("Qwen3 Coder 30B for tests.");

    // The chevron opens a row too, and opening one leaves the others open.
    fireEvent.click(card("Gemma 3 4B").querySelector("button[aria-hidden]")!);
    const small = screen.getByRole("region", { name: "Gemma 3 4B details" });
    expect(small).toHaveTextContent("3.3 GBDownload");
    expect(
      screen.getByRole("region", { name: "Qwen3 Coder 30B details" }),
    ).toBeVisible();

    fireEvent.click(coder);
    expect(coder).toHaveAttribute("aria-expanded", "false");
    expect(
      screen.queryByRole("region", { name: "Qwen3 Coder 30B details" }),
    ).not.toBeInTheDocument();
    expect(
      screen.getByRole("region", { name: "Gemma 3 4B details" }),
    ).toBeVisible();
  });

  it("shows the Computer's pools and hardware in Details", async () => {
    await renderPage(setup());
    await findModels();

    fireEvent.click(screen.getByRole("button", { name: "Details" }));
    const dialog = screen.getByRole("dialog", { name: "lab-118 details" });
    expect(
      within(dialog).getByRole("img", {
        name: "GPU 0 · RTX 4090: 21.4 GB of 24 GB in use",
      }),
    ).toBeVisible();
    // A foundation component holds memory but is not a model row.
    expect(dialog).toHaveTextContent("Qwen3 Embedding");
    expect(dialog).toHaveTextContent("412 GB");
  });

  it("shows memory other apps use in a pool's bar", async () => {
    const shared = gpuPool(0, 24, [{ gb: 4, id: "small", name: "Small" }]);
    // Another process holds 15 GB of the card next to the model.
    await renderPage(
      setup([labView({ pools: [{ ...shared, used_bytes: gb(19) }] })]),
    );
    await findModels();

    fireEvent.click(screen.getByRole("button", { name: "Details" }));
    const dialog = screen.getByRole("dialog", { name: "lab-118 details" });
    expect(within(dialog).getByTitle("Other apps · 15 GB")).toHaveStyle({
      width: "62.5%",
    });
    expect(within(dialog).getByTitle("Small · 4 GB")).toHaveStyle({
      width: `${(4 / 24) * 100}%`,
    });
  });

  it("downloads on click and follows the snapshots the Computer sends", async () => {
    const fixture = setup();
    await renderPage(fixture);
    await findModels();

    fireEvent.click(
      screen.getByRole("button", { name: "Download GPT-OSS 20B" }),
    );
    await waitFor(() =>
      expect(fixture.actions).toEqual([
        {
          body: { action: "download" },
          computerId: "computer-lab",
          modelId: "gpt-oss-20b:Q4_K_M",
        },
      ]),
    );

    publishSnapshot(
      fixture,
      withModel(labView(), "gpt-oss-20b:Q4_K_M", {
        download: { done_bytes: 32, step: "download", total_bytes: 100 },
        state: "downloading",
      }),
    );
    await waitFor(() =>
      expect(
        screen.getByRole("progressbar", {
          name: "GPT-OSS 20B download progress",
        }),
      ).toHaveAttribute("aria-valuenow", "32"),
    );
    expect(statusOf("GPT-OSS 20B")).toBe("Downloading · 32%");

    publishSnapshot(
      fixture,
      withModel(labView(), "gpt-oss-20b:Q4_K_M", {
        download: { done_bytes: 100, step: "verify", total_bytes: 100 },
        state: "downloading",
      }),
    );
    await waitFor(() =>
      expect(
        screen.getByRole("progressbar", {
          name: "GPT-OSS 20B download progress",
        }),
      ).toHaveAttribute("aria-valuenow", "100"),
    );
    expect(statusOf("GPT-OSS 20B")).toBe("Downloading");

    fireEvent.click(screen.getByRole("button", { name: "Cancel GPT-OSS 20B" }));
    await waitFor(() =>
      expect(fixture.actions.at(-1)?.body).toEqual({ action: "cancel" }),
    );

    publishSnapshot(
      fixture,
      withModel(labView(), "gpt-oss-20b:Q4_K_M", {
        note: { code: "NO_ROOM_TO_LOAD" },
        state: "idle",
      }),
    );
    await waitFor(() =>
      expect(statuses()).toContain("GPT-OSS 20B: Not enough memory"),
    );
    expect(infoOf("GPT-OSS 20B")).toEqual({
      text: "It downloaded, but there wasn't enough free GPU 1 to start it. Start it when there is room.",
      tone: "warning",
    });
  });

  it.each([
    "DOWNLOAD_FAILED",
    "NETWORK_UNAVAILABLE",
    "DISK_INSUFFICIENT",
  ] as const)(
    "resumes a download that stopped with %s instead of loading it",
    async (code) => {
      const fixture = setup([
        withModel(macView(), "llama3.3-70b:Q4_K_M", {
          error: { code, detail: "retries exhausted" },
        }),
      ]);
      await renderPage(fixture);
      await findModels();

      expect(statusOf("Llama 3.3 70B")).toBe("Download failed");
      expect(infoOf("Llama 3.3 70B").tone).toBe("danger");
      expect(
        screen.queryByRole("button", { name: "Retry Llama 3.3 70B" }),
      ).toBeNull();
      expect(
        screen.getByRole("button", { name: "Resume download Llama 3.3 70B" }),
      ).toHaveTextContent("Retry");
      fireEvent.click(
        screen.getByRole("button", { name: "Resume download Llama 3.3 70B" }),
      );
      await waitFor(() =>
        expect(fixture.actions).toEqual([
          {
            body: { action: "download" },
            computerId: "computer-mac",
            modelId: "llama3.3-70b:Q4_K_M",
          },
        ]),
      );
    },
  );

  it("shows a resumed download as under way from the click", async () => {
    const fixture = setup([
      withModel(macView(), "llama3.3-70b:Q4_K_M", {
        error: { code: "DOWNLOAD_FAILED" },
      }),
    ]);
    const answer = holdActions(fixture, () => accepted("download"));
    await renderPage(fixture);
    await findModels();

    fireEvent.click(
      screen.getByRole("button", { name: "Resume download Llama 3.3 70B" }),
    );
    await waitFor(() =>
      expect(statusOf("Llama 3.3 70B")).toMatch(/^Downloading/),
    );
    answer();
  });

  it("lets an accepted download be cancelled before its first progress", async () => {
    const fixture = setup();
    await renderPage(fixture);
    await findModels();

    fireEvent.click(
      screen.getByRole("button", { name: "Download GPT-OSS 20B" }),
    );
    const cancel = await screen.findByRole("button", {
      name: "Cancel GPT-OSS 20B",
    });
    await waitFor(() => expect(cancel).toBeEnabled());
    expect(statusOf("GPT-OSS 20B")).toBe("Downloading");

    const answer = holdActions(fixture, () => accepted("cancel"));
    fireEvent.click(cancel);
    await waitFor(() => expect(statusOf("GPT-OSS 20B")).toBe("Cancelling"));
    expect(
      screen.queryByRole("button", { name: "Download GPT-OSS 20B" }),
    ).toBeNull();
    answer();
  });

  it("shows a download as cancelling from the click until the Computer stops it", async () => {
    const fixture = setup([
      withModel(labView(), "gpt-oss-20b:Q4_K_M", {
        download: { done_bytes: 32, step: "download", total_bytes: 100 },
        state: "downloading",
      }),
    ]);
    const answer = holdActions(fixture, () => accepted("cancel"));
    await renderPage(fixture);
    await findModels();

    fireEvent.click(screen.getByRole("button", { name: "Cancel GPT-OSS 20B" }));
    await waitFor(() => expect(statusOf("GPT-OSS 20B")).toBe("Cancelling"));
    expect(
      screen.queryByRole("button", { name: "Cancel GPT-OSS 20B" }),
    ).toBeNull();
    expect(
      card("GPT-OSS 20B").querySelector(".town-shimmer-text"),
    ).not.toBeNull();

    // Progress keeps arriving while the tool stops the download.
    publishSnapshot(
      fixture,
      withModel(labView(), "gpt-oss-20b:Q4_K_M", {
        download: { done_bytes: 40, step: "download", total_bytes: 100 },
        state: "downloading",
      }),
    );
    await waitFor(() =>
      expect(
        screen.getByRole("progressbar", {
          name: "GPT-OSS 20B download progress",
        }),
      ).toHaveAttribute("aria-valuenow", "40"),
    );
    expect(statusOf("GPT-OSS 20B")).toBe("Cancelling");

    publishSnapshot(fixture, labView());
    answer();
    await waitFor(() => expect(statuses()).toContain("GPT-OSS 20B"));
  });

  it("discards a stopped download instead of removing it", async () => {
    const fixture = setup([
      withModel(macView(), "llama3.3-70b:Q4_K_M", {
        error: { code: "DOWNLOAD_FAILED" },
      }),
    ]);
    await renderPage(fixture);
    await findModels();

    fireEvent.click(screen.getByRole("button", { name: "Llama 3.3 70B" }));
    const details = screen.getByRole("region", {
      name: "Llama 3.3 70B details",
    });
    // A partial file is not on the computer yet.
    expect(details).toHaveTextContent("42.5 GBDownload");
    expect(
      within(details).queryByRole("button", { name: "Remove from computer" }),
    ).toBeNull();
    fireEvent.click(
      within(details).getByRole("button", { name: "Discard download" }),
    );
    await waitFor(() =>
      expect(fixture.actions).toEqual([
        {
          body: { action: "cancel" },
          computerId: "computer-mac",
          modelId: "llama3.3-70b:Q4_K_M",
        },
      ]),
    );
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  it.each([
    [
      "/home/ana/.local/share/localmodels/tools/gateway-home",
      "It started, but Agents couldn't be given access to it: the folder /home/ana/.local/share/localmodels/tools/gateway-home belongs to another account. Quit Linger, rename that folder, then open Linger and start the model again.",
    ],
    [
      undefined,
      "It started, but Agents couldn't be given access to it: a Linger folder on the computer belongs to another account.",
    ],
  ])(
    "explains a gateway folder another account owns (path %s)",
    async (path, copy) => {
      await renderPage(
        setup([
          withModel(macView(), "llama3.3-70b:Q4_K_M", {
            error: {
              cause: "GATEWAY_HOME_NOT_PRIVATE",
              code: "GATEWAY_REGISTRATION_FAILED",
              detail: "raw gateway detail",
              ...(path ? { path } : {}),
            },
          }),
        ]),
      );
      await findModels();

      expect(infoOf("Llama 3.3 70B")).toEqual({ text: copy, tone: "danger" });
      expect(card("Llama 3.3 70B")).not.toHaveTextContent("raw gateway detail");
    },
  );

  it("retries a model that failed to start with a load and still offers Remove", async () => {
    const fixture = setup([
      withModel(macView(), "llama3.3-70b:Q4_K_M", {
        error: { code: "ENGINE_START_FAILED" },
        memory_bytes: gb(10),
      }),
    ]);
    await renderPage(fixture);
    await findModels();

    expect(statusOf("Llama 3.3 70B")).toBe("Failed to start");
    expect(infoOf("Llama 3.3 70B")).toEqual({
      text: "The model engine didn't start.",
      tone: "danger",
    });
    fireEvent.click(screen.getByRole("button", { name: "Llama 3.3 70B" }));
    const details = screen.getByRole("region", {
      name: "Llama 3.3 70B details",
    });
    expect(
      within(details).getByRole("button", { name: "Remove from computer" }),
    ).toBeEnabled();
    expect(
      within(details).queryByRole("button", { name: "Discard download" }),
    ).toBeNull();

    fireEvent.click(
      screen.getByRole("button", { name: "Retry Llama 3.3 70B" }),
    );
    await waitFor(() =>
      expect(fixture.actions).toEqual([
        {
          body: { action: "load" },
          computerId: "computer-mac",
          modelId: "llama3.3-70b:Q4_K_M",
        },
      ]),
    );
  });

  it("loads at once when the pool has room", async () => {
    const fixture = setup();
    await renderPage(fixture);
    await findModels();

    fireEvent.click(screen.getByRole("button", { name: "Start Gemma 3 27B" }));
    await waitFor(() =>
      expect(fixture.actions).toEqual([
        {
          body: { action: "load" },
          computerId: "computer-lab",
          modelId: "gemma3-27b:Q4_K_M",
        },
      ]),
    );
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  it("offers to unload the model holding the memory before loading another", async () => {
    const fixture = setup();
    await renderPage(fixture, "?computer=computer-mac");
    await findModels();

    expect(statuses()).toContain("Llama 3.3 70B: Failed to start");
    expect(infoOf("Llama 3.3 70B").text).toBe(
      "There wasn't enough free memory to start it.",
    );
    // Diagnostic text from the Computer is never shown.
    expect(card("Llama 3.3 70B")).not.toHaveTextContent("need 46 GiB");

    fireEvent.click(
      screen.getByRole("button", { name: "Retry Llama 3.3 70B" }),
    );
    const dialog = screen.getByRole("dialog", {
      name: "Free up memory for Llama 3.3 70B?",
    });
    expect(dialog).toHaveTextContent("This stops GPT-OSS 20B (14.3 GB).");
    fireEvent.click(
      within(dialog).getByRole("button", { name: "Stop and start" }),
    );

    await waitFor(() =>
      expect(fixture.actions).toEqual([
        {
          body: { action: "load", unload_first: ["gpt-oss-20b:Q4_K_M"] },
          computerId: "computer-mac",
          modelId: "llama3.3-70b:Q4_K_M",
        },
      ]),
    );
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  it("says so when nothing else in the pool can be unloaded", async () => {
    const mac = macView();
    await renderPage(
      setup([
        {
          ...mac,
          models: mac.models.slice(1),
          pools: [
            {
              ...mac.pools[0]!,
              holders: [],
              total_bytes: gb(40),
              used_bytes: 0,
            },
          ],
        },
      ]),
    );
    await findModels();

    fireEvent.click(
      screen.getByRole("button", { name: "Retry Llama 3.3 70B" }),
    );
    const dialog = screen.getByRole("dialog", { name: "Not enough memory" });
    expect(dialog).toHaveTextContent(
      "Llama 3.3 70B needs 46 GB; 40 GB is free. Close some apps and try again.",
    );
    expect(
      within(dialog).queryByRole("button", { name: "Start" }),
    ).not.toBeInTheDocument();
  });

  it("asks to close apps when a model fits the empty pool but not its free memory", async () => {
    const lab = labView();
    const qwen = localModel({
      id: "qwen3-14b:Q4_K_M",
      memory_bytes: gb(8.9),
      name: "Qwen3 14B",
      pool: "gpu:0",
      state: "idle",
    });
    // A 16 GB card where Linger's embedding holds 1 GB and other apps 8 GB:
    // the model fits the empty card but not what is free now.
    const pool = gpuPool(0, 16, [
      { component: true, gb: 1, id: "embedding", name: "Qwen3 Embedding" },
    ]);
    await renderPage(
      setup([
        {
          ...lab,
          models: [modelView(qwen)],
          pools: [{ ...pool, used_bytes: gb(9) }],
        },
      ]),
    );
    await findModels();

    fireEvent.click(screen.getByRole("button", { name: "Start Qwen3 14B" }));
    const dialog = screen.getByRole("dialog", { name: "Not enough memory" });
    expect(dialog).toHaveTextContent(
      "Qwen3 14B needs 8.9 GB; 7 GB is free. Close some apps and try again.",
    );
    expect(
      within(dialog).queryByRole("button", { name: "Start" }),
    ).not.toBeInTheDocument();
  });

  it("offers no unload when unloading every model still isn't enough", async () => {
    const lab = labView();
    const pool = gpuPool(0, 24, [
      { gb: 10, id: "qwen3-coder-30b:Q4_K_M", name: "Qwen3 Coder 30B" },
    ]);
    await renderPage(
      setup([
        withModel(
          withModel(
            { ...lab, pools: [{ ...pool, used_bytes: gb(22) }, lab.pools[1]!] },
            "qwen3-coder-30b:Q4_K_M",
            { memory_bytes: gb(10) },
          ),
          "gemma3-27b:Q4_K_M",
          { pool: "gpu:0", memory_bytes: gb(13) },
        ),
      ]),
    );
    await findModels();

    fireEvent.click(screen.getByRole("button", { name: "Start Gemma 3 27B" }));
    const dialog = screen.getByRole("dialog", { name: "Not enough memory" });
    expect(dialog).toHaveTextContent(
      "Gemma 3 27B needs 13 GB; 2 GB is free. Close some apps and try again.",
    );
    expect(dialog).not.toHaveTextContent("Qwen3 Coder 30B");
    expect(
      within(dialog).queryByRole("button", { name: "Stop and start" }),
    ).not.toBeInTheDocument();
  });

  it("asks before unloading a model an Agent uses, and not otherwise", async () => {
    const fixture = setup();
    await renderPage(fixture);
    await findModels();

    // Who uses a model shows where it matters: before unloading it.
    expect(within(card("Qwen3 Coder 30B")).queryByText("2 Agents")).toBeNull();

    fireEvent.click(
      await screen.findByRole("button", { name: "Stop Qwen3 Coder 30B" }),
    );
    const dialog = screen.getByRole("dialog", {
      name: "Stop Qwen3 Coder 30B?",
    });
    expect(dialog).toHaveTextContent(
      "Frees up 21.4 GB of memory immediately. It automatically starts again when an Agent uses it.",
    );
    // The title warns, since unloading reaches those Agents.
    expect(dialog.querySelector(".text-app-warning")).not.toBeNull();
    expect(fixture.actions).toEqual([]);
    fireEvent.click(within(dialog).getByRole("button", { name: "Stop" }));
    await waitFor(() =>
      expect(fixture.actions).toEqual([
        {
          body: { action: "unload" },
          computerId: "computer-lab",
          modelId: "qwen3-coder-30b:Q4_K_M",
        },
      ]),
    );

    publishSnapshot(fixture, {
      ...labView(),
      models: labView().models.map((item) => ({ ...item, used_by: [] })),
      observed_at: "2026-11-13T10:00:05.000Z",
    });
    // The Stop button returns once the new snapshot settles the request.
    fireEvent.click(
      await screen.findByRole("button", { name: "Stop Qwen3 Coder 30B" }),
    );
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    await waitFor(() => expect(fixture.actions).toHaveLength(2));
  });

  it("warns which Agents lose their model before removing it", async () => {
    const fixture = setup();
    await renderPage(fixture);
    await findModels();

    fireEvent.click(screen.getByRole("button", { name: "Qwen3 Coder 30B" }));
    fireEvent.click(
      within(
        screen.getByRole("region", { name: "Qwen3 Coder 30B details" }),
      ).getByRole("button", { name: "Remove from computer" }),
    );
    const dialog = screen.getByRole("dialog", {
      name: "Remove Qwen3 Coder 30B?",
    });
    expect(dialog).toHaveTextContent(
      "Deletes its files and frees 18.6 GB of disk.",
    );
    expect(dialog).toHaveTextContent(
      "Agents that use it will need another model.",
    );
    fireEvent.click(within(dialog).getByRole("button", { name: "Remove" }));
    await waitFor(() =>
      expect(fixture.actions).toEqual([
        {
          body: { action: "remove" },
          computerId: "computer-lab",
          modelId: "qwen3-coder-30b:Q4_K_M",
        },
      ]),
    );
  });

  it("lists the Agents of a downloaded model and warns before removing it", async () => {
    const view = labView();
    // TeamHub matches Agents by pi_model, which a model keeps while idle.
    view.models[1] = {
      ...view.models[1]!,
      used_by: [{ agent_id: "agent-writer", name: "Writer" }],
    };
    const fixture = setup([view]);
    await renderPage(fixture);
    await findModels();

    fireEvent.click(screen.getByRole("button", { name: "Gemma 3 27B" }));
    const details = screen.getByRole("region", { name: "Gemma 3 27B details" });
    // The row says it starts again on its own; the details repeat nothing.
    expect(statusOf("Gemma 3 27B")).toBe("Stopped · starts when needed");
    expect(details).not.toHaveTextContent("Writer");
    fireEvent.click(
      within(details).getByRole("button", { name: "Remove from computer" }),
    );
    const dialog = screen.getByRole("dialog", { name: "Remove Gemma 3 27B?" });
    expect(dialog).toHaveTextContent("Deletes its files");
    expect(dialog).toHaveTextContent(
      "Agents that use it will need another model.",
    );
  });

  it("opens a Computer the viewer may read but does not own", async () => {
    // The owned-Computer inventory is empty; the library API allows the read.
    const fixture = setup([labView({ viewer_is_owner: false })], []);
    await renderPage(fixture, "?computer=computer-lab");
    await findModels();

    expect(screen.getByRole("heading", { level: 1 })).toHaveTextContent(
      "Models",
    );
    expect(
      screen.getByText(
        "Only the person who connected lab-118 can download, start or remove its models.",
      ),
    ).toBeVisible();
    expect(
      screen.getByRole("button", { name: "Stop Qwen3 Coder 30B" }),
    ).toBeDisabled();
    expect(screen.getByText(/Address search:/)).toHaveTextContent(
      "?computer=computer-lab",
    );
  });

  it("keeps a shared Computer selected next to the viewer's own", async () => {
    const fixture = setup(
      [labView({ viewer_is_owner: false }), macView()],
      [inventoryComputer(macView())],
    );
    await renderPage(fixture, "?computer=computer-lab");
    await findModels();

    // Not the viewer's own Mac: lab-118, read-only.
    expect(card("Qwen3 Coder 30B")).toBeVisible();
    expect(
      screen.getByText(
        "Only the person who connected lab-118 can download, start or remove its models.",
      ),
    ).toBeVisible();
  });

  it.each([
    ["Stop Qwen3 Coder 30B", "Stop Qwen3 Coder 30B?", "Stop"],
    ["Remove from computer", "Remove Qwen3 Coder 30B?", "Remove"],
  ])(
    "disables an open %s confirmation once the Computer goes offline",
    async (opener, title, confirm) => {
      const fixture = setup([labView()]);
      await renderPage(fixture);
      await findModels();
      if (opener === "Remove from computer")
        fireEvent.click(
          screen.getByRole("button", { name: "Qwen3 Coder 30B" }),
        );
      fireEvent.click(screen.getByRole("button", { name: opener }));
      const dialog = await screen.findByRole("dialog", { name: title });

      publishSnapshot(
        fixture,
        labView({ computer: { ...labView().computer, status: "offline" } }),
      );
      await waitFor(() =>
        expect(
          within(dialog).getByRole("button", { name: confirm }),
        ).toBeDisabled(),
      );
      fireEvent.click(within(dialog).getByRole("button", { name: confirm }));
      expect(fixture.actions).toEqual([]);
    },
  );

  it("disables an open Stop confirmation once the model stops running", async () => {
    const fixture = setup([labView()]);
    await renderPage(fixture);
    await findModels();
    fireEvent.click(
      screen.getByRole("button", { name: "Stop Qwen3 Coder 30B" }),
    );
    const dialog = await screen.findByRole("dialog", {
      name: "Stop Qwen3 Coder 30B?",
    });

    publishSnapshot(
      fixture,
      withModel(labView(), "qwen3-coder-30b:Q4_K_M", {
        endpoint: undefined,
        state: "idle",
      }),
    );
    await waitFor(() =>
      expect(
        within(dialog).getByRole("button", { name: "Stop" }),
      ).toBeDisabled(),
    );
  });

  it("shows a load as under way from the click until a snapshot reflects it", async () => {
    const fixture = setup();
    const answer = holdActions(fixture, () => accepted("load"));
    let reads = 0;
    fixture.runtime.server.on("GET", viewPath, ({ params }) => {
      reads += 1;
      return fixture.views[params.computerId!];
    });
    await renderPage(fixture);
    await findModels();

    fireEvent.click(screen.getByRole("button", { name: "Start Gemma 3 27B" }));
    await waitFor(() => expect(statusOf("Gemma 3 27B")).toMatch(/^Starting/));
    const row = card("Gemma 3 27B");
    expect(
      within(row).queryByRole("button", { name: "Start Gemma 3 27B" }),
    ).toBeNull();
    expect(row.querySelector(".town-shimmer-text")).not.toBeNull();

    // Accepted, and the fresh read still carries the snapshot from before.
    const readsBefore = reads;
    answer();
    await waitFor(() => expect(reads).toBeGreaterThan(readsBefore));
    expect(statusOf("Gemma 3 27B")).toMatch(/^Starting/);

    publishSnapshot(
      fixture,
      withModel(labView(), "gemma3-27b:Q4_K_M", { state: "loaded" }),
    );
    await waitFor(() => expect(statusOf("Gemma 3 27B")).toMatch(/^Running/));
  });

  it("says Stopping instead of the row's button while an unload is sent", async () => {
    const fixture = setup();
    const answer = holdActions(fixture, () => accepted("unload"));
    await renderPage(fixture);
    await findModels();

    fireEvent.click(
      screen.getByRole("button", { name: "Stop Qwen3 Coder 30B" }),
    );
    fireEvent.click(
      within(
        screen.getByRole("dialog", { name: "Stop Qwen3 Coder 30B?" }),
      ).getByRole("button", { name: "Stop" }),
    );
    await waitFor(() => expect(statusOf("Qwen3 Coder 30B")).toBe("Stopping"));
    // The status says what is under way; the button would only repeat it.
    expect(
      screen.queryByRole("button", { name: "Stop Qwen3 Coder 30B" }),
    ).toBeNull();

    answer();
    publishSnapshot(
      fixture,
      withModel(labView(), "qwen3-coder-30b:Q4_K_M", { state: "idle" }),
    );
    await waitFor(() =>
      expect(statusOf("Qwen3 Coder 30B")).toBe("Stopped · starts when needed"),
    );
    // Its Agents still use it, so it resumes rather than starts.
    expect(
      screen.getByRole("button", { name: "Resume Qwen3 Coder 30B" }),
    ).toBeEnabled();
  });

  it("offers Start, not Resume, for a stopped model its Agents use that lacks memory", async () => {
    await renderPage(
      setup([
        withModel(labView(), "qwen3-coder-30b:Q4_K_M", {
          availability: {
            downloadable: true,
            reason: { code: "MEMORY_INSUFFICIENT", need_bytes: gb(40) },
          },
          state: "idle",
        }),
      ]),
    );
    await findModels();

    // Its info icon says to free memory and click Start, so the button agrees.
    expect(statusOf("Qwen3 Coder 30B")).toBe("Not enough memory");
    expect(
      await screen.findByRole("button", { name: "Start Qwen3 Coder 30B" }),
    ).toBeVisible();
    expect(
      screen.queryByRole("button", { name: "Resume Qwen3 Coder 30B" }),
    ).toBeNull();
  });

  it("puts the row back and explains when the Computer refuses", async () => {
    const fixture = setup();
    const answer = holdActions(fixture, () =>
      teamHubErrorResponse(409, "LOCAL_MODEL_NO_ROOM", "raw refusal detail"),
    );
    await renderPage(fixture);
    await findModels();

    fireEvent.click(screen.getByRole("button", { name: "Start Gemma 3 27B" }));
    await waitFor(() => expect(statusOf("Gemma 3 27B")).toMatch(/^Starting/));

    answer();
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Gemma 3 27B: There isn't enough free memory to start it. Close memory-heavy apps or stop another model, then recheck memory.",
    );
    expect(statusOf("Gemma 3 27B")).toBe("Stopped");
    expect(
      screen.getByRole("button", { name: "Start Gemma 3 27B" }),
    ).toBeEnabled();
  });

  it("shows a refusal from the Computer as copy for its code", async () => {
    const fixture = setup();
    fixture.runtime.server.on("POST", actionPath, () =>
      teamHubErrorResponse(409, "LOCAL_MODEL_NO_ROOM", "raw refusal detail"),
    );
    await renderPage(fixture);
    await findModels();

    fireEvent.click(screen.getByRole("button", { name: "Start Gemma 3 27B" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Gemma 3 27B: There isn't enough free memory to start it. Close memory-heavy apps or stop another model, then recheck memory.",
    );
    expect(screen.queryByText(/raw refusal detail/)).not.toBeInTheDocument();
  });

  it("shows what an offline Computer last reported with every action off", async () => {
    await renderPage(
      setup([
        labView({
          computer: {
            ...labView().computer,
            last_seen_at: new Date(Date.now() - 3 * 3_600_000).toISOString(),
            status: "offline",
          },
        }),
      ]),
    );
    await findModels();

    expect(screen.getByRole("status")).toHaveTextContent(
      "lab-118 is offline (last seen 3 hours ago). This is what it last reported. Reconnect it in Computers to manage its models.",
    );
    expect(
      screen.getByRole("button", { name: "Start Gemma 3 27B" }),
    ).toBeDisabled();
    expect(
      screen.getByRole("button", { name: "Download GPT-OSS 20B" }),
    ).toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: "Gemma 3 27B" }));
    expect(
      screen.getByRole("button", { name: "Remove from computer" }),
    ).toBeDisabled();
    fireEvent.click(screen.getByRole("link", { name: "Computers" }));
    expect(await screen.findByText("Computers page")).toBeVisible();
  });

  it("lets only the owner act and tells everyone else why", async () => {
    await renderPage(setup([labView({ viewer_is_owner: false })]));
    await findModels();

    expect(screen.getByRole("status")).toHaveTextContent(
      "Only the person who connected lab-118 can download, start or remove its models.",
    );
    expect(
      screen.getByRole("button", { name: "Stop Qwen3 Coder 30B" }),
    ).toBeDisabled();
    expect(
      screen.getByRole("button", { name: "Download GPT-OSS 20B" }),
    ).toBeDisabled();
  });

  it.each([
    [
      "TOOL_NOT_INSTALLED",
      "Local models aren't set up on lab-118",
      "Run Quick Install",
    ],
    [
      "TOOL_FAILED",
      "Couldn't read the local models on lab-118",
      "didn't answer",
    ],
    [
      "NOT_REPORTED",
      "lab-118 hasn't reported local models yet",
      "up-to-date Linger app",
    ],
  ] as const)(
    "explains a Computer without a model library (%s)",
    async (code, title, body) => {
      await renderPage(
        setup([
          labView({
            available: false,
            models: [],
            pools: [],
            reason: { code, detail: "raw tool output" },
          }),
        ]),
      );

      const empty = await screen.findByRole("region", { name: title });
      expect(empty).toHaveTextContent(body);
      expect(empty).not.toHaveTextContent("raw tool output");
      expect(
        screen.queryByRole("region", { name: "Models" }),
      ).not.toBeInTheDocument();
      expect(
        screen.queryByRole("button", { name: "Details" }),
      ).not.toBeInTheDocument();
      expect(
        screen.queryByRole("button", { name: "Recheck memory" }),
      ).not.toBeInTheDocument();
    },
  );

  it("sends a Tenant without Computers to Computers", async () => {
    await renderPage(setup([], []));

    const empty = await screen.findByRole("region", {
      name: "No computers yet",
    });
    fireEvent.click(within(empty).getByRole("link", { name: "Computers" }));
    expect(await screen.findByText("Computers page")).toBeVisible();
  });

  it("renders a model that fits nowhere without a placement", async () => {
    await renderPage(setup());
    await findModels();

    openBlocked();
    expect(statuses()).toContain("Llama 3.1 405B");
    fireEvent.click(screen.getByRole("button", { name: "Llama 3.1 405B" }));
    expect(
      screen.getByRole("region", { name: "Llama 3.1 405B details" }),
    ).toHaveTextContent("230 GBMemory220 GBDownload128KContext");
  });

  it("shows a loaded model's endpoint without a gateway model id", async () => {
    const lab = labView();
    await renderPage(
      setup([
        withModel(lab, "qwen3-coder-30b:Q4_K_M", {
          endpoint: { base_url: "http://127.0.0.1:18100/v1" },
        }),
      ]),
    );
    await findModels();

    expect(statuses()[0]).toBe("Qwen3 Coder 30B: Running");
    fireEvent.click(screen.getByRole("button", { name: "Qwen3 Coder 30B" }));
    const details = screen.getByRole("region", {
      name: "Qwen3 Coder 30B details",
    });
    fireEvent.click(
      within(details).getByRole("button", { name: "Show API address" }),
    );
    expect(details).toHaveTextContent("http://127.0.0.1:18100/v1");
  });

  it("keeps the chosen Computer in the address", async () => {
    await renderPage(setup(), "?computer=computer-mac");
    await findModels();
    expect(statuses()[0]).toBe("GPT-OSS 20B: Running");

    fireEvent.click(screen.getByRole("combobox", { name: "Computer" }));
    fireEvent.click(await screen.findByRole("option", { name: "lab-118" }));

    await waitFor(() =>
      expect(
        screen.getByText("Address search: ?computer=computer-lab"),
      ).toBeVisible(),
    );
    await waitFor(() => expect(statuses()[0]).toBe("Qwen3 Coder 30B: Running"));
  });

  it("opens the desktop app's own Computer when the address names none", async () => {
    (window as { lingerDesktop?: unknown }).lingerDesktop = {
      computer: {
        enroll: () => Promise.reject(new Error("not used")),
        getStatus: () =>
          Promise.resolve({
            activeOperations: 0,
            bridge: "connected",
            computerId: "computer-mac",
            runtime: "ready",
          }),
        onStatus: () => () => undefined,
      },
    };
    await renderPage(setup());

    await waitFor(() =>
      expect(
        screen.getByRole("combobox", { name: "Computer" }),
      ).toHaveTextContent("Mac Studio"),
    );
    await waitFor(() => expect(statuses()[0]).toBe("GPT-OSS 20B: Running"));
  });

  it("prefers the saved browser choice over the desktop app's own Computer when both are present", async () => {
    window.localStorage.setItem(
      `linger.models.lastComputer:${tenantId}`,
      "computer-mac",
    );
    (window as { lingerDesktop?: unknown }).lingerDesktop = {
      computer: {
        enroll: () => Promise.reject(new Error("not used")),
        getStatus: () =>
          Promise.resolve({
            activeOperations: 0,
            bridge: "connected",
            computerId: "computer-lab",
            runtime: "ready",
          }),
        onStatus: () => () => undefined,
      },
    };
    await renderPage(setup());

    await waitFor(() =>
      expect(
        screen.getByRole("combobox", { name: "Computer" }),
      ).toHaveTextContent("Mac Studio"),
    );
    await waitFor(() => expect(statuses()[0]).toBe("GPT-OSS 20B: Running"));
  });

  it("remembers the last selected Computer in browser storage and reopens it when returning without a query param", async () => {
    const fixture = setup();
    await renderPage(fixture);
    await findModels();

    // First visit defaults to the first online Computer (lab-118).
    expect(
      screen.getByRole("combobox", { name: "Computer" }),
    ).toHaveTextContent("lab-118");

    // Switching to Mac Studio persists the choice for this tenant.
    fireEvent.click(screen.getByRole("combobox", { name: "Computer" }));
    fireEvent.click(await screen.findByRole("option", { name: "Mac Studio" }));
    await waitFor(() => expect(statuses()[0]).toBe("GPT-OSS 20B: Running"));
    expect(
      window.localStorage.getItem(`linger.models.lastComputer:${tenantId}`),
    ).toBe("computer-mac");

    // Re-entering Settings > Models with no ?computer= reopens Mac Studio.
    cleanup();
    await renderPage(fixture);
    await findModels();
    expect(
      screen.getByRole("combobox", { name: "Computer" }),
    ).toHaveTextContent("Mac Studio");
    expect(statuses()[0]).toBe("GPT-OSS 20B: Running");

    // A stale stored ID that is no longer owned falls back to the first online Computer.
    cleanup();
    window.localStorage.setItem(
      `linger.models.lastComputer:${tenantId}`,
      "computer-removed",
    );
    await renderPage(fixture);
    await findModels();
    expect(
      screen.getByRole("combobox", { name: "Computer" }),
    ).toHaveTextContent("lab-118");
  });

  it("does not overwrite the remembered owned Computer when viewing a shared Computer link", async () => {
    const shared = labView({
      computer: {
        ...labView().computer,
        computer_id: "computer-teammate",
        display_name: "Teammate Rig",
      },
      viewer_is_owner: false,
    });
    const fixture = setup(
      [labView(), macView(), shared],
      [inventoryComputer(labView()), inventoryComputer(macView())],
    );
    window.localStorage.setItem(
      `linger.models.lastComputer:${tenantId}`,
      "computer-mac",
    );

    await renderPage(fixture, "?computer=computer-teammate");
    await findModels();
    expect(
      screen.getByRole("combobox", { name: "Computer" }),
    ).toHaveTextContent("Teammate Rig");
    expect(
      window.localStorage.getItem(`linger.models.lastComputer:${tenantId}`),
    ).toBe("computer-mac");
  });

  it("shows rich model card icons and only key figures in expanded details", async () => {
    const richLab = withModel(labView(), "qwen3-coder-30b:Q4_K_M", {
      active_parameters: "3B",
      architecture: "moe",
      capabilities: ["coding", "tool_use", "reasoning"],
      family: "qwen",
      license: "Apache-2.0",
      parameters: "30B",
      prompt_tokens_per_second: 612.5,
      publisher: "Alibaba Cloud",
      source_url: "https://huggingface.co/Qwen/Qwen3-Coder-30B-A3B-Instruct",
    });
    const visionLab = withModel(richLab, "gemma3-4b:Q4_K_M", {
      family: "gemma",
      vision: true,
    });
    await renderPage(setup([visionLab]));
    await findModels();

    const coderCard = card("Qwen3 Coder 30B");
    expect(coderCard).toHaveAttribute("data-status", "loaded");
    const qwenTile = coderCard.querySelector('[data-family="qwen"]');
    expect(qwenTile).toBeInTheDocument();
    expect(qwenTile).toHaveAttribute("data-brand", "qwen");
    expect(qwenTile?.querySelector("img")).toBeInTheDocument();
    expect(within(coderCard).queryByText("2 Agents")).toBeNull();
    expect(within(coderCard).queryByText("3B active")).not.toBeInTheDocument();

    const gemmaCard = card("Gemma 3 4B");
    expect(gemmaCard).toHaveAttribute("data-status", "available");
    const gemmaTile = gemmaCard.querySelector('[data-family="gemma"]');
    expect(gemmaTile).toBeInTheDocument();
    expect(gemmaTile).toHaveAttribute("data-brand", "gemma");
    expect(gemmaTile?.querySelector("img")).toBeInTheDocument();
    expect(gemmaCard.firstElementChild).not.toHaveTextContent("128K");

    fireEvent.click(screen.getByRole("button", { name: "Qwen3 Coder 30B" }));
    const details = screen.getByRole("region", {
      name: "Qwen3 Coder 30B details",
    });
    // Details carry the key figures only; the catalog metadata stays out.
    expect(details).toHaveTextContent("30BParameters21.4 GBMemory");
    expect(details).not.toHaveTextContent("Alibaba Cloud");
    expect(details).not.toHaveTextContent("Apache-2.0");
    expect(within(details).queryByRole("link")).not.toBeInTheDocument();
  });

  it("distinguishes card states and keeps a single-node responsive header without competing utilities", async () => {
    const view = withModel(
      withModel(labView(), "gpt-oss-20b:Q4_K_M", {
        capabilities: ["tool_use"],
        parameters: "20B",
      }),
      "gemma3-27b:Q4_K_M",
      {
        error: { code: "ENGINE_START_FAILED" },
        state: "failed",
      },
    );
    await renderPage(setup([view]));
    await findModels();

    const loadedCard = card("Qwen3 Coder 30B");
    expect(loadedCard).toHaveAttribute("data-status", "loaded");
    expect(loadedCard).not.toHaveAttribute("data-recommended");

    const recommendedCard = card("GPT-OSS 20B");
    expect(recommendedCard).toHaveAttribute("data-status", "available");
    expect(recommendedCard).toHaveAttribute("data-recommended", "true");
    expect(
      within(recommendedCard).getByRole("button", {
        name: "Download GPT-OSS 20B",
      }),
    ).toHaveClass("bg-primary");
    expect(
      within(recommendedCard).queryByText("Tool use"),
    ).not.toBeInTheDocument();
    expect(recommendedCard.firstElementChild).toHaveClass("grid");
    expect(recommendedCard.firstElementChild).not.toHaveClass("flex", "hidden");

    const failedCard = card("Gemma 3 27B");
    expect(failedCard).toHaveAttribute("data-status", "failed");

    openBlocked();
    const unavailableCard = card("Llama 3.1 405B");
    expect(unavailableCard).toHaveAttribute("data-status", "unavailable");
  });

  it("keeps a ready loaded model quiet about Pi and shows its API address on request", async () => {
    const view = labView();
    const computer = {
      ...inventoryComputer(view),
      runtimes: [
        ...inventoryComputer(view).runtimes,
        {
          models: [
            {
              id: "localmodels-library/qwen3-coder-30b",
              label: "Qwen3 Coder 30B",
            },
          ],
          status: "ready" as const,
          type: "pi" as const,
          version: "1.3.0",
        },
      ],
    };
    await renderPage(setup([view], [computer]));
    await findModels();

    fireEvent.click(screen.getByRole("button", { name: "Qwen3 Coder 30B" }));
    const details = screen.getByRole("region", {
      name: "Qwen3 Coder 30B details",
    });
    // Agents can use it, so nothing about Pi shows.
    expect(
      screen.getByRole("button", { name: "Qwen3 Coder 30B" }),
    ).not.toHaveAccessibleDescription();
    expect(details).not.toHaveTextContent("Pi");
    fireEvent.click(
      within(details).getByRole("button", { name: "Show API address" }),
    );
    expect(details).toHaveTextContent("http://127.0.0.1:18100/v1");
  });

  it("says on the info icon when Agents cannot use a loaded model yet", async () => {
    const fixture = setup([labView()]);
    await renderPage(fixture);
    await findModels();

    fireEvent.click(screen.getByRole("button", { name: "Qwen3 Coder 30B" }));
    const row = screen.getByRole("button", { name: "Qwen3 Coder 30B" });
    expect(row).toHaveAccessibleDescription(
      "Agents can't use this model right now.",
    );

    const computer = fixture.runtime.seed.localComputers[0]!;
    computer.runtimes = [
      ...computer.runtimes,
      {
        models: [],
        status: "not_installed",
        type: "pi",
      },
    ];
    fixture.runtime.events.emitSignal({
      hint: {
        id: "computer-lab",
        resource: "computers",
        tenant_id: tenantId,
      },
      type: "resource.invalidated",
    });
    await waitFor(() =>
      expect(row).toHaveAccessibleDescription(
        "Getting this model ready for Agents…",
      ),
    );

    computer.runtimes = computer.runtimes.map((runtime) =>
      runtime.type === "pi"
        ? { ...runtime, status: "ready", version: "1.3.0" }
        : runtime,
    );
    fixture.runtime.events.emitSignal({
      hint: {
        id: "computer-lab",
        resource: "computers",
        tenant_id: tenantId,
      },
      type: "resource.invalidated",
    });
    await waitFor(() =>
      expect(row).toHaveAccessibleDescription(
        "Getting this model ready for Agents…",
      ),
    );

    computer.runtimes = computer.runtimes.map((runtime) =>
      runtime.type === "pi" ? { ...runtime, status: "error" } : runtime,
    );
    fixture.runtime.events.emitSignal({
      hint: {
        id: "computer-lab",
        resource: "computers",
        tenant_id: tenantId,
      },
      type: "resource.invalidated",
    });
    await waitFor(() =>
      expect(row).toHaveAccessibleDescription(
        "Agents can't use this model right now.",
      ),
    );
  });

  it("hands affected Agents over automatically once a Make room replacement model loads", async () => {
    const mac = withModel(macView(), "llama3.3-70b:Q4_K_M", {
      pi_model: "localmodels-library/llama3.3-70b",
    });
    const fixture = setup([mac]);
    enableReadyPi(fixture);
    acceptTenantAgentUpdates(fixture.runtime);
    fixture.runtime.seed.tenantAgents = fixture.runtime.seed.tenantAgents.map(
      (agent) =>
        agent.actor.id === "actor-delegate"
          ? {
              ...agent,
              runtime: {
                model: "localmodels-library/gpt-oss-20b",
                placement: {
                  computer_id: "computer-mac",
                  runtime_type: "pi",
                  type: "local",
                  workspace_grant_id: "grant-linger-workspace",
                },
              },
            }
          : agent,
    );
    await renderPage(fixture, "?computer=computer-mac");
    await findModels();

    fireEvent.click(
      screen.getByRole("button", { name: "Retry Llama 3.3 70B" }),
    );
    const dialog = screen.getByRole("dialog", {
      name: "Free up memory for Llama 3.3 70B?",
    });
    expect(dialog).toHaveTextContent(
      "This stops GPT-OSS 20B (14.3 GB). Agents will use Llama 3.3 70B once it starts.",
    );

    fireEvent.click(
      within(dialog).getByRole("button", { name: "Stop and start" }),
    );
    await waitFor(() => expect(fixture.actions).toHaveLength(1));
    expect(
      fixture.runtime.server.requestsTo(
        "PATCH",
        "/v0/tenants/{tenantId}/agents/{agentId}",
      ),
    ).toHaveLength(0);

    publishSnapshot(
      fixture,
      withModel(mac, "llama3.3-70b:Q4_K_M", {
        endpoint: { base_url: "http://127.0.0.1:18100/v1" },
        state: "loaded",
      }),
    );

    await waitFor(() =>
      expect(
        fixture.runtime.server.requestsTo(
          "PATCH",
          "/v0/tenants/{tenantId}/agents/{agentId}",
        ),
      ).toHaveLength(1),
    );
  });

  it("awaits Another Me before switching other Agents during Make room handoff", async () => {
    const mac = withModel(macView(), "llama3.3-70b:Q4_K_M", {
      pi_model: "localmodels-library/llama3.3-70b",
    });
    const fixture = setup([mac]);
    enableReadyPi(fixture);
    fixture.runtime.seed.tenantAgents = fixture.runtime.seed.tenantAgents.map(
      (agent) =>
        agent.actor.id === "actor-delegate" || agent.actor.id === "actor-codex"
          ? {
              ...agent,
              runtime: {
                model: "localmodels-library/gpt-oss-20b",
                placement: {
                  computer_id: "computer-mac",
                  runtime_type: "pi",
                  type: "local",
                  workspace_grant_id: "grant-linger-workspace",
                },
              },
            }
          : agent,
    );
    const patchedOrder: string[] = [];
    let releaseDelegate!: () => void;
    fixture.runtime.server.on(
      "PATCH",
      "/v0/tenants/{tenantId}/agents/{agentId}",
      ({ body, params }) => {
        const agentId = params.agentId!;
        patchedOrder.push(agentId);
        const existing = fixture.runtime.seed.tenantAgents.find(
          (item) => item.actor.id === agentId,
        )!;
        const updated = {
          ...existing,
          configuration_revision: existing.configuration_revision + 1,
          runtime:
            (body as { runtime?: typeof existing.runtime })?.runtime ??
            existing.runtime,
        };
        if (agentId === "actor-delegate") {
          return new Promise((resolve) => {
            releaseDelegate = () => resolve(updated);
          });
        }
        return updated;
      },
    );

    await renderPage(fixture, "?computer=computer-mac");
    await findModels();

    fireEvent.click(
      screen.getByRole("button", { name: "Retry Llama 3.3 70B" }),
    );
    const dialog = screen.getByRole("dialog", {
      name: "Free up memory for Llama 3.3 70B?",
    });
    fireEvent.click(
      within(dialog).getByRole("button", { name: "Stop and start" }),
    );
    await waitFor(() => expect(fixture.actions).toHaveLength(1));

    publishSnapshot(
      fixture,
      withModel(mac, "llama3.3-70b:Q4_K_M", {
        endpoint: { base_url: "http://127.0.0.1:18100/v1" },
        state: "loaded",
      }),
    );

    // Only Another Me is dispatched first; other Agents wait until it settles.
    await waitFor(() => expect(patchedOrder).toEqual(["actor-delegate"]));
    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(patchedOrder).toEqual(["actor-delegate"]);

    releaseDelegate();
    await waitFor(() =>
      expect(patchedOrder).toEqual(["actor-delegate", "actor-codex"]),
    );
  });

  it("explains when an Agent becomes busy before a Make room replacement model finishes loading", async () => {
    const baseMac = withModel(macView(), "llama3.3-70b:Q4_K_M", {
      pi_model: "localmodels-library/llama3.3-70b",
    });
    const mac = {
      ...baseMac,
      models: [
        ...baseMac.models,
        modelView(
          localModel({
            endpoint: { base_url: "http://127.0.0.1:18100/v1" },
            fit: "unified",
            id: "qwen3-coder-30b:Q4_K_M",
            memory_bytes: gb(4),
            name: "Qwen3 Coder 30B",
            pi_model: "localmodels-library/qwen3-coder-30b",
            pool: "unified",
            state: "loaded",
          }),
        ),
      ],
    };
    const fixture = setup([mac]);
    enableReadyPi(fixture);
    acceptTenantAgentUpdates(fixture.runtime);
    fixture.runtime.seed.tenantAgents = fixture.runtime.seed.tenantAgents.map(
      (agent) =>
        agent.actor.id === "actor-delegate"
          ? {
              ...agent,
              runtime: {
                model: "localmodels-library/gpt-oss-20b",
                placement: {
                  computer_id: "computer-mac",
                  runtime_type: "pi",
                  type: "local",
                  workspace_grant_id: "grant-linger-workspace",
                },
              },
            }
          : agent,
    );
    await renderPage(fixture, "?computer=computer-mac");
    await findModels();

    fireEvent.click(
      screen.getByRole("button", { name: "Retry Llama 3.3 70B" }),
    );
    const dialog = screen.getByRole("dialog", {
      name: "Free up memory for Llama 3.3 70B?",
    });
    fireEvent.click(
      within(dialog).getByRole("button", { name: "Stop and start" }),
    );
    await waitFor(() => expect(fixture.actions).toHaveLength(1));

    // Jenny's Delegate starts a turn before the replacement model finishes loading.
    fixture.runtime.seed.tenantAgents = fixture.runtime.seed.tenantAgents.map(
      (agent) =>
        agent.actor.id === "actor-delegate"
          ? {
              ...agent,
              availability: {
                active_task_count: 1,
                label: "Working",
                status: "online",
              },
            }
          : agent,
    );
    const agentReads = fixture.runtime.server.requestsTo(
      "GET",
      "/v0/tenants/{tenantId}/agent-availability",
    ).length;
    fixture.runtime.events.emitSignal({
      hint: { id: "actor-delegate", resource: "agents", tenant_id: tenantId },
      type: "resource.invalidated",
    });
    await waitFor(() =>
      expect(
        fixture.runtime.server.requestsTo(
          "GET",
          "/v0/tenants/{tenantId}/agent-availability",
        ).length,
      ).toBeGreaterThan(agentReads),
    );

    publishSnapshot(
      fixture,
      withModel(mac, "llama3.3-70b:Q4_K_M", {
        endpoint: { base_url: "http://127.0.0.1:18100/v1" },
        state: "loaded",
      }),
    );

    expect(
      await screen.findByText(
        "Couldn't switch Jenny's Delegate to Llama 3.3 70B while working. Switch once the current turn finishes.",
      ),
    ).toBeVisible();
    expect(
      fixture.runtime.server.requestsTo(
        "PATCH",
        "/v0/tenants/{tenantId}/agents/{agentId}",
      ),
    ).toHaveLength(0);
  });

  it("leaves Agents on their model after Make room when Pi is not ready for Agent switching", async () => {
    const mac = withModel(macView(), "llama3.3-70b:Q4_K_M", {
      pi_model: "localmodels-library/llama3.3-70b",
    });
    const fixture = setup([mac]);
    fixture.runtime.seed.tenantAgents = fixture.runtime.seed.tenantAgents.map(
      (agent) =>
        agent.actor.id === "actor-delegate"
          ? {
              ...agent,
              runtime: {
                model: "localmodels-library/gpt-oss-20b",
                placement: {
                  computer_id: "computer-mac",
                  runtime_type: "pi",
                  type: "local",
                  workspace_grant_id: "grant-linger-workspace",
                },
              },
            }
          : agent,
    );
    await renderPage(fixture, "?computer=computer-mac");
    await findModels();

    fireEvent.click(
      screen.getByRole("button", { name: "Retry Llama 3.3 70B" }),
    );
    const dialog = screen.getByRole("dialog", {
      name: "Free up memory for Llama 3.3 70B?",
    });
    expect(dialog).not.toHaveTextContent("Jenny's Delegate");
    fireEvent.click(
      within(dialog).getByRole("button", { name: "Stop and start" }),
    );
    await waitFor(() => expect(fixture.actions).toHaveLength(1));

    publishSnapshot(
      fixture,
      withModel(mac, "llama3.3-70b:Q4_K_M", {
        endpoint: { base_url: "http://127.0.0.1:18100/v1" },
        state: "loaded",
      }),
    );
    await waitFor(() => expect(statusOf("Llama 3.3 70B")).toBe("Running"));
    expect(
      fixture.runtime.server.requestsTo(
        "PATCH",
        "/v0/tenants/{tenantId}/agents/{agentId}",
      ),
    ).toHaveLength(0);
  });
});

describe("Model source", () => {
  const switchPath =
    "/v0/tenants/{tenantId}/local-computers/{computerId}/model-source";
  const testPath =
    "/v0/tenants/{tenantId}/local-computers/{computerId}/model-source/test";
  const modelsPath =
    "/v0/tenants/{tenantId}/local-computers/{computerId}/model-source/models";
  const byokStatus = {
    byok: {
      base_url: "https://api.example.com",
      configured: true,
      endpoint: "/chat/completions",
      key_saved: true,
      model_id: "vendor/model",
      path: "/v1",
      protocol: "openai-chat",
    },
    mode: "byok",
    runtime: "codex",
    runtime_model: "localmodels-byok",
  };
  const unconfigured = {
    byok: { configured: false, key_saved: false },
    mode: "subscription",
    runtime: "claude",
    runtime_model: "",
  };

  function withSource(fixture: Fixture, status: object) {
    const switches: unknown[] = [];
    const tests: unknown[] = [];
    const listings: unknown[] = [];
    fixture.runtime.server
      .on("POST", modelsPath, ({ body }) => {
        listings.push(body);
        return Response.json({
          models: [
            { context_window: 131_072, id: "vendor/model", name: "Vendor" },
            { id: "vendor/other" },
          ],
          url: "https://api.example.com/v1/models",
        });
      })
      .on("GET", switchPath, ({ params }) =>
        Response.json({
          computer_id: params.computerId,
          online: true,
          status,
          viewer_is_owner: true,
        }),
      )
      .on("POST", testPath, ({ body }) => {
        tests.push(body);
        const { byok } = body as {
          byok: { base_url: string; endpoint: string; path: string };
        };
        return Response.json({
          context_window: 131_072,
          model_id: "vendor/model",
          ok: true,
          protocol: "openai-chat",
          url: byok.base_url + byok.path + byok.endpoint,
        });
      });
    return { listings, switches, tests };
  }

  it("opens on the source in use, shows a clean saved BYOK card, and explains BYOK on hover", async () => {
    const fixture = setup([labView()]);
    withSource(fixture, byokStatus);
    await renderPage(fixture);

    const tabs = await screen.findByRole("tablist", { name: "Model source" });
    expect(
      within(tabs).getByRole("tab", { name: /BYOK/u, selected: true }),
    ).toBeInTheDocument();
    expect(screen.getByRole("tooltip")).toHaveTextContent(
      "Use your own OpenAI- or Anthropic-compatible endpoint with Pi.",
    );
    // Configured BYOK opens on its saved settings, editable in place.
    const byokForm = screen.getByRole("form", { name: "BYOK" });
    expect(within(byokForm).getByLabelText("Model")).toHaveValue(
      "vendor/model",
    );
    expect(within(byokForm).getByLabelText("API URL")).toHaveValue(
      "https://api.example.com/v1/chat/completions",
    );
    const apiKey = within(byokForm).getByLabelText("API key");
    expect(apiKey).toHaveValue("");
    expect(apiKey).toHaveAttribute("placeholder", "Saved");
    expect(screen.queryByText(/Stored privately/u)).not.toBeInTheDocument();
    expect(screen.queryByLabelText("API format")).not.toBeInTheDocument();
    expect(
      screen.queryByRole("group", { name: "Provider" }),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByRole("combobox", { name: "Path" }),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByRole("combobox", { name: "Endpoint" }),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByRole("combobox", { name: "AI runtime" }),
    ).not.toBeInTheDocument();
    // In use and unchanged: nothing to switch, save or cancel.
    for (const name of ["Switch", "Save", "Cancel"])
      expect(
        within(byokForm).queryByRole("button", { name }),
      ).not.toBeInTheDocument();

    // A change offers Save and Cancel; Cancel restores the saved settings.
    fireEvent.change(within(byokForm).getByLabelText("Model"), {
      target: { value: "vendor/other" },
    });
    expect(
      within(byokForm).getByRole("button", { name: "Save" }),
    ).toBeInTheDocument();
    fireEvent.click(within(byokForm).getByRole("button", { name: "Cancel" }));
    await waitFor(() =>
      expect(within(byokForm).getByLabelText("Model")).toHaveValue(
        "vendor/model",
      ),
    );
    expect(
      within(byokForm).queryByRole("button", { name: "Cancel" }),
    ).not.toBeInTheDocument();
  });

  it("reserves the model source tabs slot and defers mount memory refresh while model-source is pending", async () => {
    const fixture = setup([labView()]);
    let releaseSource!: (response: Response) => void;
    fixture.runtime.server.on(
      "GET",
      switchPath,
      () =>
        new Promise<Response>((resolve) => {
          releaseSource = resolve;
        }),
    );

    await renderPage(fixture);
    await findModels();

    // Library renders immediately while model-source is still in flight; the
    // tabs slot holds a skeleton without exposing a premature tablist, and
    // mount auto-refresh waits so it does not compete with model-source.
    expect(
      document.querySelector("[data-model-source-tabs-loading]"),
    ).toBeInTheDocument();
    expect(
      screen.queryByRole("tablist", { name: "Model source" }),
    ).not.toBeInTheDocument();
    expect(fixture.refreshes).toEqual([]);

    await reactAct(async () => {
      releaseSource(
        Response.json({
          computer_id: "computer-lab",
          online: true,
          status: { ...byokStatus, mode: "local", runtime: "pi" },
          viewer_is_owner: true,
        }),
      );
    });

    expect(
      await screen.findByRole("tablist", { name: "Model source" }),
    ).toBeInTheDocument();
    expect(
      document.querySelector("[data-model-source-tabs-loading]"),
    ).not.toBeInTheDocument();
    await waitFor(() => expect(fixture.refreshes).toEqual(["computer-lab"]));
  });

  it("asks before ending running tasks and switches only once confirmed", async () => {
    const fixture = setup([labView()]);
    const { switches } = withSource(fixture, {
      ...byokStatus,
      direct_pi: true,
      mode: "local",
      runtime: "pi",
    });
    fixture.runtime.server.on("POST", switchPath, ({ body }) => {
      switches.push(body);
      if (!(body as { force_terminate?: boolean }).force_terminate)
        return Response.json(
          {
            error: {
              code: "AGENT_HAS_ACTIVE_RUNS",
              details: [
                {
                  code: "AGENT_HAS_ACTIVE_RUNS",
                  field: "agent",
                  reason: "Research agent",
                },
              ],
              message: "busy",
              request_id: "test-busy",
            },
          },
          { status: 409 },
        );
      return Response.json({
        computer_id: "computer-lab",
        online: true,
        status: { ...byokStatus, direct_pi: true },
        terminated_run_count: 1,
        updated_agent_count: 2,
        viewer_is_owner: true,
      });
    });
    await renderPage(fixture);

    fireEvent.click(await screen.findByRole("tab", { name: /BYOK/u }));
    fireEvent.click(await screen.findByRole("button", { name: "Switch" }));
    const dialog = await screen.findByRole("dialog", {
      name: "End running tasks?",
    });
    expect(dialog).toHaveTextContent(
      "Research agent is working on tasks on lab-118. Switching Pi's model source ends them for good",
    );
    fireEvent.click(
      within(dialog).getByRole("button", { name: "Terminate tasks & Switch" }),
    );

    expect(
      await screen.findByText(
        "Pi Agents now use BYOK · vendor/model. 2 Agents were moved. 1 task was ended.",
      ),
    ).toBeInTheDocument();
    expect(switches).toHaveLength(2);
    expect(switches[0]).toMatchObject({ mode: "byok", runtime: "pi" });
    expect(switches[1]).toEqual({
      ...(switches[0] as object),
      force_terminate: true,
    });
  });

  it("uses computer-wide confirmation and notice copy when direct_pi is omitted", async () => {
    const fixture = setup([labView()]);
    withSource(fixture, {
      ...byokStatus,
      mode: "local",
      runtime: "pi",
    });
    fixture.runtime.server.on("POST", switchPath, ({ body }) => {
      if (!(body as { force_terminate?: boolean }).force_terminate)
        return Response.json(
          {
            error: {
              code: "AGENT_HAS_ACTIVE_RUNS",
              details: [
                {
                  code: "AGENT_HAS_ACTIVE_RUNS",
                  field: "agent",
                  reason: "Research agent",
                },
              ],
              message: "busy",
              request_id: "test-busy-legacy",
            },
          },
          { status: 409 },
        );
      return Response.json({
        computer_id: "computer-lab",
        online: true,
        status: byokStatus,
        terminated_run_count: 1,
        updated_agent_count: 2,
        viewer_is_owner: true,
      });
    });
    await renderPage(fixture);

    fireEvent.click(await screen.findByRole("tab", { name: /BYOK/u }));
    fireEvent.click(await screen.findByRole("button", { name: "Switch" }));
    const dialog = await screen.findByRole("dialog", {
      name: "End running tasks?",
    });
    expect(dialog).toHaveTextContent(
      "Research agent is working on tasks on lab-118. Switching the model source ends them for good",
    );
    fireEvent.click(
      within(dialog).getByRole("button", { name: "Terminate tasks & Switch" }),
    );

    expect(
      await screen.findByText(
        "Agents now use BYOK · vendor/model. 2 Agents were moved. 1 task was ended.",
      ),
    ).toBeInTheDocument();
  });

  it("shows what the Computer serves after a switch fails", async () => {
    const fixture = setup([labView()]);
    withSource(fixture, { ...byokStatus, mode: "local", runtime: "pi" });
    let reads = 0;
    fixture.runtime.server
      .on("GET", switchPath, ({ params }) => {
        reads += 1;
        return Response.json({
          computer_id: params.computerId,
          online: true,
          status:
            reads === 1
              ? { ...byokStatus, mode: "local", runtime: "pi" }
              : byokStatus,
          viewer_is_owner: true,
        });
      })
      .on("POST", switchPath, () =>
        Response.json(
          {
            error: {
              code: "MODEL_SOURCE_UNCONFIRMED",
              message: "late",
              request_id: "test-late",
            },
          },
          { status: 504 },
        ),
      );
    await renderPage(fixture);

    fireEvent.click(await screen.findByRole("tab", { name: /BYOK/u }));
    fireEvent.click(await screen.findByRole("button", { name: "Switch" }));

    await waitFor(() =>
      expect(
        screen.queryByRole("button", { name: "Switch" }),
      ).not.toBeInTheDocument(),
    );
    expect(reads).toBe(2);
  });

  it("tests and saves an endpoint, keeping the saved key when left blank", async () => {
    const fixture = setup([labView()]);
    const { switches, tests } = withSource(fixture, {
      ...byokStatus,
      mode: "local",
      runtime: "pi",
    });
    fixture.runtime.server.on("POST", switchPath, ({ body }) => {
      switches.push(body);
      const { byok } = body as { byok: { model_id: string } };
      return Response.json({
        computer_id: "computer-lab",
        online: true,
        status: {
          ...byokStatus,
          byok: { ...byokStatus.byok, model_id: byok.model_id },
        },
        viewer_is_owner: true,
      });
    });
    await renderPage(fixture);

    fireEvent.click(await screen.findByRole("tab", { name: /BYOK/u }));
    expect(await screen.findByLabelText("Model")).toHaveValue("vendor/model");
    expect(screen.getByRole("button", { name: "Switch" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Test" }));
    expect(await screen.findByRole("status")).toHaveTextContent("Connected");

    fireEvent.click(screen.getByRole("button", { name: "List models" }));
    fireEvent.click(
      await screen.findByRole("option", { name: "vendor/other" }),
    );
    expect(screen.getByLabelText("Model")).toHaveValue("vendor/other");
    fireEvent.change(screen.getByLabelText("API key"), {
      target: { value: "sk-new" },
    });
    fireEvent.click(
      screen.getByRole("button", { name: "Save & Switch to BYOK" }),
    );

    await waitFor(() => expect(switches).toHaveLength(1));
    await waitFor(() =>
      expect(screen.getByLabelText("Model")).toHaveValue("vendor/other"),
    );
    expect(screen.getByLabelText("API key")).toHaveValue("");
    fireEvent.click(await screen.findByRole("tab", { name: "Local model" }));
    fireEvent.click(screen.getByRole("tab", { name: /BYOK/u }));
    expect(await screen.findByLabelText("Model")).toHaveValue("vendor/other");
    const address = {
      base_url: "https://api.example.com",
      endpoint: "/chat/completions",
      path: "/v1",
      protocol: "openai-chat",
    };
    expect(tests).toEqual([
      {
        byok: { ...address, model_id: "vendor/model", reuse_saved_key: true },
      },
    ]);
    expect(switches).toEqual([
      {
        byok: { ...address, api_key: "sk-new", model_id: "vendor/other" },
        mode: "byok",
        runtime: "pi",
      },
    ]);
  });

  it("parses full BYOK URLs directly and rejects malformed addresses", async () => {
    const fixture = setup([labView()]);
    const { listings, switches, tests } = withSource(fixture, {
      ...unconfigured,
      direct_pi: true,
    });
    fixture.runtime.server.on("POST", switchPath, ({ body }) => {
      switches.push(body);
      return Response.json({
        computer_id: "computer-lab",
        online: true,
        status: {
          byok: {
            base_url: "https://api.anthropic.com",
            configured: true,
            endpoint: "/messages",
            key_saved: true,
            model_id: "claude-sonnet-4-6",
            path: "/v1",
            protocol: "anthropic",
          },
          direct_pi: true,
          mode: "byok",
          runtime: "pi",
        },
        viewer_is_owner: true,
      });
    });
    await renderPage(fixture);

    fireEvent.click(await screen.findByRole("tab", { name: /BYOK/u }));
    const urlInput = screen.getByLabelText("API URL");
    fireEvent.change(urlInput, {
      target: {
        value: " https://open.bigmodel.cn/api/paas/v4/chat/completions/ ",
      },
    });
    fireEvent.blur(urlInput);
    expect(urlInput).toHaveValue(
      "https://open.bigmodel.cn/api/paas/v4/chat/completions",
    );

    fireEvent.click(screen.getByRole("button", { name: "List models" }));
    await waitFor(() => expect(listings).toHaveLength(1));
    expect(listings[0]).toEqual({
      base_url: "https://open.bigmodel.cn",
      endpoint: "/chat/completions",
      path: "/api/paas/v4",
      protocol: "openai-chat",
    });

    fireEvent.change(screen.getByLabelText("Model"), {
      target: { value: " glm-5 " },
    });
    fireEvent.click(screen.getByRole("button", { name: "Test" }));
    await waitFor(() => expect(tests).toHaveLength(1));
    expect(tests[0]).toEqual({
      byok: {
        base_url: "https://open.bigmodel.cn",
        endpoint: "/chat/completions",
        model_id: "glm-5",
        path: "/api/paas/v4",
        protocol: "openai-chat",
      },
    });

    // Anthropic full URLs infer the anthropic wire protocol and Claude runtime.
    fireEvent.change(urlInput, {
      target: { value: "https://api.anthropic.com/v1/messages" },
    });
    fireEvent.change(screen.getByLabelText("API key"), {
      target: { value: "sk-ant-test" },
    });
    fireEvent.change(screen.getByLabelText("Model"), {
      target: { value: "claude-sonnet-4-6" },
    });
    fireEvent.click(
      screen.getByRole("button", { name: "Save & Switch to BYOK" }),
    );
    await waitFor(() => expect(switches).toHaveLength(1));
    expect(switches[0]).toEqual({
      byok: {
        api_key: "sk-ant-test",
        base_url: "https://api.anthropic.com",
        endpoint: "/messages",
        model_id: "claude-sonnet-4-6",
        path: "/v1",
        protocol: "anthropic",
      },
      mode: "byok",
      runtime: "pi",
    });

    // Query parameters are rejected cleanly when editing the saved endpoint.
    await waitFor(() =>
      expect(screen.getByLabelText("API key")).toHaveValue(""),
    );
    expect(screen.getByLabelText("Model")).toHaveValue("claude-sonnet-4-6");
    expect(screen.getByLabelText("API URL")).toHaveValue(
      "https://api.anthropic.com/v1/messages",
    );
    fireEvent.change(screen.getByLabelText("API URL"), {
      target: { value: "https://open.bigmodel.cn/api/paas/v4?beta=1" },
    });
    expect(
      screen.getByText(/Enter a full http\(s\) URL without query parameters/u),
    ).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Test" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "List models" })).toBeDisabled();
  });

  it("lists the models only on request, with the key as typed", async () => {
    const fixture = setup([labView()]);
    const { listings } = withSource(fixture, byokStatus);
    await renderPage(fixture);

    const listButton = await screen.findByRole("button", {
      name: "List models",
    });
    expect(listings).toEqual([]);
    fireEvent.click(listButton);
    expect(
      await screen.findByRole("option", {
        name: "vendor/model Vendor · 128K context",
      }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("option", { name: "vendor/other" }),
    ).toBeInTheDocument();

    // Typing filters the portaled model list live so long catalogs stay easy to pick from.
    fireEvent.change(screen.getByLabelText("Model"), {
      target: { value: "other" },
    });
    expect(
      screen.queryByRole("option", {
        name: "vendor/model Vendor · 128K context",
      }),
    ).not.toBeInTheDocument();
    expect(
      screen.getByRole("option", { name: "vendor/other" }),
    ).toBeInTheDocument();
    expect(listings).toEqual([
      {
        base_url: "https://api.example.com",
        endpoint: "/chat/completions",
        path: "/v1",
        protocol: "openai-chat",
        reuse_saved_key: true,
      },
    ]);

    fireEvent.change(screen.getByLabelText("API key"), {
      target: { value: "sk-typed" },
    });
    expect(
      screen.queryByRole("option", { name: /^vendor\/model/u }),
    ).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "List models" }));
    await waitFor(() => expect(listings).toHaveLength(2));
    expect(listings[1]).toMatchObject({ api_key: "sk-typed" });
    expect(listings[1]).not.toHaveProperty("reuse_saved_key");
  });

  it("falls back to typing the model ID when the endpoint lists none", async () => {
    const fixture = setup([labView()]);
    withSource(fixture, byokStatus);
    fixture.runtime.server.on("POST", modelsPath, () =>
      teamHubErrorResponse(
        409,
        "BYOK_NOT_FOUND",
        "https://api.example.com/v1/models returned HTTP 404: the address or the model was not found.",
      ),
    );
    await renderPage(fixture);

    fireEvent.click(await screen.findByRole("button", { name: "List models" }));
    expect(
      await screen.findByText(
        "https://api.example.com/v1/models returned HTTP 404: the address or the model was not found.",
      ),
    ).toBeInTheDocument();
    expect(screen.getByLabelText("Model")).toHaveValue("vendor/model");
  });

  it("shows the test result in place until the input changes", async () => {
    const fixture = setup([labView()]);
    const { tests } = withSource(fixture, byokStatus);
    fixture.runtime.server.on("POST", testPath, ({ body }) => {
      tests.push(body);
      return tests.length === 1
        ? teamHubErrorResponse(
            409,
            "BYOK_NOT_FOUND",
            "https://api.example.com/v1/chat/completions returned HTTP 404: the address or the model was not found.",
          )
        : teamHubErrorResponse(
            409,
            "BYOK_AUTH_FAILED",
            "https://api.example.com/v1/chat/completions rejected the API key (HTTP 401).",
          );
    });
    await renderPage(fixture);
    fireEvent.click(await screen.findByRole("button", { name: "Test" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Couldn't connect: https://api.example.com/v1/chat/completions returned HTTP 404: the address or the model was not found.",
    );

    fireEvent.click(screen.getByRole("button", { name: "Test" }));
    await waitFor(() =>
      expect(screen.getByRole("alert")).toHaveTextContent(
        "https://api.example.com/v1/chat/completions rejected the API key (HTTP 401).",
      ),
    );

    // Editing the address withdraws the result it no longer describes.
    fireEvent.change(screen.getByLabelText("API URL"), {
      target: { value: "https://api.example.com/v2/chat/completions" },
    });
    expect(screen.queryByText(/Couldn't connect/u)).not.toBeInTheDocument();

    fixture.runtime.server.on("POST", testPath, () =>
      Response.json({
        context_window: 2048,
        model_id: "vendor/model",
        ok: true,
        protocol: "openai-chat",
        url: "https://api.example.com/v2/chat/completions",
      }),
    );
    fireEvent.click(screen.getByRole("button", { name: "Test" }));
    expect(await screen.findByRole("status")).toHaveTextContent("Connected");
  });

  it("offers Switch on installed local models to return from BYOK mode", async () => {
    const fixture = setup([labView()]);
    const { switches } = withSource(fixture, byokStatus);
    fixture.runtime.server.on("POST", switchPath, ({ body }) => {
      switches.push(body);
      return Response.json({
        computer_id: "computer-lab",
        online: true,
        status: {
          ...byokStatus,
          mode: "local",
          runtime: "pi",
          runtime_model: "localmodels-library/qwen3-coder-30b",
        },
        viewer_is_owner: true,
      });
    });
    await renderPage(fixture);

    fireEvent.click(await screen.findByRole("tab", { name: "Local model" }));
    await findModels();

    const switchButton = within(card("Qwen3 Coder 30B")).getByRole("button", {
      name: "Use Qwen3 Coder 30B",
    });
    expect(switchButton).toBeVisible();
    expect(
      within(card("Gemma 3 27B")).getByRole("button", {
        name: "Use Gemma 3 27B",
      }),
    ).toBeVisible();
    fireEvent.click(switchButton);
    await waitFor(() =>
      expect(switches).toEqual([
        { local_model_id: "qwen3-coder-30b:Q4_K_M", mode: "local" },
      ]),
    );
  });

  it("refreshes memory when Make room opens, loads once a snapshot shows room, and surfaces refresh failures", async () => {
    const busyMac = macView({
      models: [
        modelView(
          localModel({
            download_bytes: gb(42.5),
            error: { code: "LOAD_NO_ROOM", detail: "need 46 GiB" },
            fit: "unified",
            id: "llama3.3-70b:Q4_K_M",
            memory_bytes: gb(46),
            name: "Llama 3.3 70B",
            pool: "unified",
            state: "failed",
          }),
        ),
      ],
      pools: [
        {
          holders: [],
          id: "unified",
          kind: "unified",
          total_bytes: gb(51.2),
          used_bytes: gb(20),
        },
      ],
    });
    const fixture = setup([busyMac]);
    await renderPage(fixture);
    await findModels();

    fireEvent.click(
      screen.getByRole("button", { name: "Retry Llama 3.3 70B" }),
    );
    const dialog = screen.getByRole("dialog", { name: "Not enough memory" });
    expect(dialog).toHaveTextContent(
      "Llama 3.3 70B needs 46 GB; 31.2 GB is free. Close some apps and try again.",
    );
    await waitFor(() => expect(fixture.refreshes).toEqual(["computer-mac"]));

    publishSnapshot(fixture, {
      ...busyMac,
      observed_at: "2026-11-13T10:06:00.000Z",
      pools: [
        {
          holders: [],
          id: "unified",
          kind: "unified",
          total_bytes: gb(51.2),
          used_bytes: 0,
        },
      ],
    });

    await waitFor(() =>
      expect(dialog).toHaveTextContent(
        "Enough memory is free now (51.2 GB available).",
      ),
    );
    expect(dialog).toHaveAccessibleName("Free up memory for Llama 3.3 70B?");
    fireEvent.click(within(dialog).getByRole("button", { name: "Start" }));
    await waitFor(() =>
      expect(fixture.actions).toEqual([
        {
          body: { action: "load" },
          computerId: "computer-mac",
          modelId: "llama3.3-70b:Q4_K_M",
        },
      ]),
    );

    // Failed rechecks show a retryable action error without crashing the library.
    fixture.runtime.server.on("POST", viewPath, () =>
      teamHubErrorResponse(503, "LOCAL_COMPUTER_OFFLINE"),
    );
    fireEvent.click(screen.getByRole("button", { name: "Recheck memory" }));
    expect(
      await screen.findByText(
        "The computer is offline. Reconnect it in Computers, then try again.",
      ),
    ).toBeInTheDocument();
  });

  it("drops the automatic unload once a refreshed snapshot shows enough room", async () => {
    const busyMac = macView({
      models: [
        macView().models[0]!,
        modelView(
          localModel({
            download_bytes: gb(20),
            fit: "unified",
            id: "gemma3-27b:Q4_K_M",
            memory_bytes: gb(30),
            name: "Gemma 3 27B",
            pool: "unified",
            state: "idle",
          }),
        ),
      ],
      pools: [
        {
          holders: [
            {
              bytes: gb(14.3),
              id: "gpt-oss-20b:Q4_K_M",
              kind: "model",
              name: "GPT-OSS 20B",
            },
          ],
          id: "unified",
          kind: "unified",
          total_bytes: gb(51.2),
          used_bytes: gb(34.3),
        },
      ],
    });
    const fixture = setup([busyMac]);
    await renderPage(fixture);
    await findModels();

    fireEvent.click(screen.getByRole("button", { name: "Start Gemma 3 27B" }));
    const dialog = screen.getByRole("dialog", {
      name: "Free up memory for Gemma 3 27B?",
    });
    expect(dialog).toHaveTextContent("This stops GPT-OSS 20B (14.3 GB).");
    expect(
      within(dialog).getByRole("button", { name: "Stop and start" }),
    ).toBeEnabled();
    await waitFor(() => expect(fixture.refreshes).toEqual(["computer-mac"]));

    // Closing the external app frees 20 GB so 36.9 GB is free without unloading GPT-OSS 20B.
    publishSnapshot(fixture, {
      ...busyMac,
      observed_at: "2026-11-13T10:07:00.000Z",
      pools: [
        {
          holders: [
            {
              bytes: gb(14.3),
              id: "gpt-oss-20b:Q4_K_M",
              kind: "model",
              name: "GPT-OSS 20B",
            },
          ],
          id: "unified",
          kind: "unified",
          total_bytes: gb(51.2),
          used_bytes: gb(14.3),
        },
      ],
    });

    await waitFor(() =>
      expect(dialog).toHaveTextContent(
        "Enough memory is free now (36.9 GB available).",
      ),
    );
    expect(dialog).not.toHaveTextContent("This stops");
    fireEvent.click(within(dialog).getByRole("button", { name: "Start" }));
    await waitFor(() =>
      expect(fixture.actions).toEqual([
        {
          body: { action: "load" },
          computerId: "computer-mac",
          modelId: "gemma3-27b:Q4_K_M",
        },
      ]),
    );
  });

  it("shows Switch on loaded and idle local models when BYOK is active and keeps Start/Stop controls", async () => {
    const small = localModel({
      id: "spark-4b:Q4_K_M",
      memory_bytes: gb(4),
      name: "Spark 4B",
      pi_model: "localmodels-lib-spark-4b/Spark-4B",
      pool: "gpu:0",
      state: "loaded",
    });
    const standby = localModel({
      id: "qwen3.8-27b:IQ3_S",
      memory_bytes: gb(16),
      name: "Qwen3.8 27B",
      pi_model: "localmodels-lib-qwen3-8-27b/Qwen3.8-27B",
      pool: "gpu:0",
      state: "idle",
    });
    const view = labView({
      models: [modelView(small), modelView(standby)],
    });
    const fixture = setup([view]);
    enableReadyPi(fixture);
    withSource(fixture, {
      ...byokStatus,
      direct_pi: true,
      mode: "byok",
      runtime: "pi",
      runtime_model: "localmodels-byok/vendor/model",
    });
    await renderPage(fixture);

    fireEvent.click(await screen.findByRole("tab", { name: "Local model" }));
    await findModels();

    expect(
      within(card("Spark 4B")).getByRole("button", {
        name: "Use Spark 4B",
      }),
    ).toBeVisible();
    expect(within(card("Spark 4B")).queryByText("Selected")).toBeNull();
    expect(
      within(card("Spark 4B")).getByRole("button", { name: "Stop Spark 4B" }),
    ).toBeVisible();
    expect(
      within(card("Qwen3.8 27B")).getByRole("button", {
        name: "Use Qwen3.8 27B",
      }),
    ).toBeVisible();
    expect(
      within(card("Qwen3.8 27B")).getByRole("button", {
        name: "Start Qwen3.8 27B",
      }),
    ).toBeVisible();
  });

  it("hides Recheck memory and Switch when read-only or offline while keeping one status notice", async () => {
    const busyView = labView({
      models: [
        modelView(
          localModel({
            availability: {
              downloadable: false,
              reason: {
                code: "MEMORY_INSUFFICIENT",
                have_bytes: gb(8),
                need_bytes: gb(16),
              },
            },
            fit: "none",
            id: "qwen3.8-27b:IQ3_S",
            memory_bytes: gb(16),
            name: "Qwen3.8 27B",
            pool: undefined,
          }),
        ),
        modelView(
          localModel({
            id: "loaded:Q4",
            memory_bytes: gb(4),
            name: "Loaded Model",
            pi_model: "localmodels-library/loaded",
            pool: "gpu:0",
            state: "loaded",
          }),
        ),
      ],
      pools: [{ ...gpuPool(0, 24), used_bytes: gb(16) }],
      viewer_is_owner: false,
    });
    const readOnlyFixture = setup([busyView]);
    await renderPage(readOnlyFixture);
    await findModels();

    expect(screen.getAllByRole("status")).toHaveLength(1);
    expect(
      screen.queryByRole("button", { name: "Recheck memory" }),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: /^Switch to /u }),
    ).not.toBeInTheDocument();

    cleanup();
    const offlineView = labView({
      ...busyView,
      computer: { ...busyView.computer, status: "offline" },
      viewer_is_owner: true,
    });
    await renderPage(setup([offlineView]));
    await findModels();

    expect(screen.getAllByRole("status")).toHaveLength(1);
    expect(
      screen.queryByRole("button", { name: "Recheck memory" }),
    ).not.toBeInTheDocument();
  });

  it("shows a readable error while keeping the library when reading model source fails", async () => {
    const fixture = setup();
    fixture.runtime.server.on("GET", modelSourcePath, () =>
      teamHubErrorResponse(502, "MODEL_SOURCE_FAILED"),
    );

    await renderPage(fixture);
    await findModels();

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent(
      "Couldn't read how Agents on this computer get their model. Try again.",
    );
    const retry = within(alert).getByRole("button", { name: "Retry" });
    fixture.runtime.server.on("GET", modelSourcePath, ({ params }) =>
      Response.json({
        computer_id: params.computerId,
        online: true,
        status: {
          ...byokStatus,
          mode: "local",
          runtime: "pi",
          runtime_model: "localmodels-library/qwen3-coder-30b",
        },
        viewer_is_owner: true,
      }),
    );
    fireEvent.click(retry);
    await waitFor(() =>
      expect(screen.queryByRole("alert")).not.toBeInTheDocument(),
    );
  });

  it("refetches model source when a Computer comes back online and disables BYOK when offline", async () => {
    const offlineLab = labView({
      computer: { ...labView().computer, status: "offline" },
    });
    const fixture = setup([offlineLab]);
    let online = false;
    fixture.runtime.server.on("GET", switchPath, ({ params }) =>
      Response.json({
        computer_id: params.computerId,
        online,
        ...(online ? { status: byokStatus } : {}),
        viewer_is_owner: true,
      }),
    );
    await renderPage(fixture);
    await findModels();

    // Model-source switching (BYOK) waits until status loads online.
    expect(
      screen.queryByRole("tablist", { name: "Model source" }),
    ).not.toBeInTheDocument();

    online = true;
    publishSnapshot(fixture, labView());

    expect(
      await screen.findByRole("tab", { name: /BYOK/u, selected: true }),
    ).toBeInTheDocument();
    expect(screen.getByLabelText("Model")).toBeEnabled();
    expect(screen.getByRole("button", { name: "Test" })).toBeEnabled();

    // Going offline while viewing BYOK shows the offline notice and disables actions.
    publishSnapshot(fixture, offlineLab);
    expect(await screen.findByText(/Reconnect it in/u)).toBeInTheDocument();
    expect(screen.getByLabelText("Model")).toBeDisabled();
    expect(screen.getByRole("button", { name: "Test" })).toBeDisabled();
  });

  it("auto-refreshes GPU memory on mount and reconnect, and disables BYOK on 503 LOCAL_COMPUTER_OFFLINE", async () => {
    const fixture = setup([labView()]);
    let sourceMode: "offline-503" | "online" = "online";
    fixture.runtime.server.on("GET", switchPath, ({ params }) => {
      if (sourceMode === "offline-503") {
        return teamHubErrorResponse(503, "LOCAL_COMPUTER_OFFLINE");
      }
      return Response.json({
        computer_id: params.computerId,
        online: true,
        status: byokStatus,
        viewer_is_owner: true,
      });
    });

    await renderPage(fixture);

    // Mount auto-refreshes GPU memory once for an online owned Computer.
    expect(await screen.findByLabelText("Model")).toBeEnabled();
    await waitFor(() => expect(fixture.refreshes).toEqual(["computer-lab"]));

    // A computers invalidation while the Computer is offline (503 LOCAL_COMPUTER_OFFLINE)
    // immediately disables BYOK and shows the offline notice.
    sourceMode = "offline-503";
    fixture.runtime.events.emitSignal({
      hint: { id: tenantId, resource: "computers", tenant_id: tenantId },
      type: "resource.invalidated",
    });

    await waitFor(() => expect(screen.getByLabelText("Model")).toBeDisabled());
    expect(screen.getByText(/Reconnect it in/u)).toBeVisible();

    // When the Computer comes back online, a computers invalidation re-enables BYOK
    // and triggers a fresh GPU memory refresh.
    fixture.refreshes.length = 0;
    sourceMode = "online";
    fixture.runtime.events.emitSignal({
      hint: { id: tenantId, resource: "computers", tenant_id: tenantId },
      type: "resource.invalidated",
    });

    await waitFor(() => expect(screen.getByLabelText("Model")).toBeEnabled());
    await waitFor(() => expect(fixture.refreshes).toEqual(["computer-lab"]));
  });

  it("resets stale BYOK test feedback, protects saved keys across origins, clears models on a new address, and takes typed model IDs", async () => {
    const fixture = setup([labView()]);
    const { listings, switches, tests } = withSource(fixture, byokStatus);
    fixture.runtime.server.on("POST", switchPath, ({ body }) => {
      switches.push(body);
      return Response.json({
        computer_id: "computer-lab",
        online: true,
        status: byokStatus,
        viewer_is_owner: true,
      });
    });
    await renderPage(fixture);

    const tabs = await screen.findByRole("tablist", { name: "Model source" });
    expect(tabs).toHaveClass("self-start");
    fireEvent.click(screen.getByRole("button", { name: "List models" }));
    expect(
      await screen.findByRole("option", { name: /^vendor\/model/u }),
    ).toBeInTheDocument();

    // Any model ID can be typed even when the endpoint listed models.
    const model = screen.getByLabelText("Model");
    fireEvent.change(model, { target: { value: "custom/alias" } });
    fireEvent.click(screen.getByRole("button", { name: "Test" }));
    expect(await screen.findByText("Connected")).toBeInTheDocument();

    // Another origin withdraws the result, the listed models and the saved key.
    const urlInput = screen.getByLabelText("API URL");
    fireEvent.change(urlInput, {
      target: { value: "https://other.example.net" },
    });
    expect(screen.queryByText("Connected")).not.toBeInTheDocument();
    expect(
      screen.queryByRole("option", { name: /^vendor\/model/u }),
    ).not.toBeInTheDocument();
    expect(screen.getByLabelText("API key")).not.toHaveAttribute("placeholder");

    fireEvent.click(screen.getByRole("button", { name: "Test" }));
    await waitFor(() => expect(tests).toHaveLength(2));
    expect(tests[1]).toEqual({
      byok: {
        base_url: "https://other.example.net",
        endpoint: "/chat/completions",
        model_id: "custom/alias",
        path: "/v1",
        protocol: "openai-chat",
      },
    });

    // Saving while already on BYOK returns the form to the saved settings.
    fireEvent.change(urlInput, {
      target: { value: "https://api.example.com/v1/chat/completions" },
    });
    expect(screen.getByLabelText("API key")).toHaveAttribute(
      "placeholder",
      "Saved",
    );
    fireEvent.change(screen.getByLabelText("API key"), {
      target: { value: "sk-rotate" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(switches).toHaveLength(1));
    await waitFor(() =>
      expect(screen.getByLabelText("API key")).toHaveValue(""),
    );
    expect(screen.getByLabelText("Model")).toHaveValue("vendor/model");
    expect(listings).toHaveLength(1);
  });

  it("offers Remove for damaged files, warns for unloaded models with Agents, and recovers from missing Computers or TOOL_FAILED", async () => {
    const damaged = localModel({
      error: { code: "CHECKSUM_MISMATCH" },
      id: "broken:Q4",
      memory_bytes: gb(6),
      name: "Broken 6B",
      pool: "gpu:0",
      state: "failed",
    });
    const idleUsed = localModel({
      id: "idle-used:Q4",
      memory_bytes: gb(8),
      name: "Idle Used 8B",
      pi_model: "localmodels-library/idle-used",
      pool: "gpu:1",
      state: "idle",
    });
    const offlineFirst = labView({
      computer: {
        ...labView().computer,
        computer_id: "computer-offline",
        display_name: "Old Laptop",
        status: "offline",
      },
    });
    const onlineSecond = labView({
      computer: {
        ...labView().computer,
        computer_id: "computer-online",
        display_name: "Workstation",
        status: "online",
      },
      models: [modelView(damaged), modelView(idleUsed, ["Research agent"])],
      pools: [gpuPool(0, 24), { ...gpuPool(1, 24), used_bytes: gb(5) }],
    });
    const fixture = setup(
      [offlineFirst, onlineSecond],
      [inventoryComputer(offlineFirst), inventoryComputer(onlineSecond)],
    );
    await renderPage(fixture);
    await findModels();

    // Prefers the online Computer over an earlier offline one when no ?computer= is given.
    expect(
      screen.getByRole("combobox", { name: "Computer" }),
    ).toHaveTextContent("Workstation");

    expect(statusOf("Broken 6B")).toBe("Failed to start");
    expect(infoOf("Broken 6B")).toEqual({
      text: "The downloaded files were damaged. Remove the model and download it again.",
      tone: "danger",
    });
    expect(
      screen.getByRole("button", { name: "Remove Broken 6B" }),
    ).toBeEnabled();
    expect(
      screen.queryByRole("button", { name: "Retry Broken 6B" }),
    ).toBeNull();

    expect(statusOf("Idle Used 8B")).toBe("Stopped · starts when needed");
    fireEvent.click(screen.getByRole("button", { name: "Idle Used 8B" }));
    expect(
      screen.getByRole("region", { name: "Idle Used 8B details" }),
    ).not.toHaveTextContent("Research agent");

    // Details modal includes Other apps in the legend when external apps hold memory.
    fireEvent.click(screen.getByRole("button", { name: "Details" }));
    const detailsDialog = screen.getByRole("dialog", {
      name: "Workstation details",
    });
    expect(detailsDialog).toHaveTextContent("Other apps");
    fireEvent.click(
      within(detailsDialog).getByRole("button", { name: "Close" }),
    );

    // A missing ?computer= shows clear copy and a button back to the owner's online Computer.
    cleanup();
    await renderPage(fixture, "?computer=computer-removed");
    expect(
      await screen.findByText(
        "This computer wasn't found. It may have been removed.",
      ),
    ).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Open Workstation" }));
    await findModels();
    expect(card("Broken 6B")).toBeVisible();

    // TOOL_FAILED offers Try again refresh when the Computer is online.
    publishSnapshot(fixture, {
      ...onlineSecond,
      available: false,
      models: [],
      observed_at: "2026-11-13T10:12:00.000Z",
      pools: [],
      reason: { code: "TOOL_FAILED" },
    });
    const retryTool = await screen.findByRole("button", { name: "Try again" });
    fixture.refreshes.length = 0;
    fireEvent.click(retryTool);
    await waitFor(() => expect(fixture.refreshes).toEqual(["computer-online"]));
  });

  it("clears optimistic action state when a snapshot lands before 202 and picks Make room unloads from the latest snapshot", async () => {
    const baseMac = macView();
    const fixture = setup([baseMac]);
    let releaseAction!: () => void;
    fixture.runtime.server.on(
      "POST",
      actionPath,
      ({ body, params }) =>
        new Promise((resolve) => {
          fixture.actions.push({
            body,
            computerId: params.computerId!,
            modelId: params.modelId!,
          });
          releaseAction = () =>
            resolve(accepted((body as { action: string }).action));
        }),
    );
    await renderPage(fixture);
    await findModels();

    fireEvent.click(
      screen.getByRole("button", { name: "Retry Llama 3.3 70B" }),
    );
    const dialog = screen.getByRole("dialog", {
      name: "Free up memory for Llama 3.3 70B?",
    });
    expect(dialog).toHaveTextContent("This stops GPT-OSS 20B (14.3 GB).");

    // Another model is unloaded externally, leaving another loaded model on the pool.
    const extraLoaded = localModel({
      fit: "unified",
      id: "extra:Q4",
      memory_bytes: gb(12),
      name: "Extra 12B",
      pool: "unified",
      state: "loaded",
    });
    publishSnapshot(fixture, {
      ...baseMac,
      models: [modelView(extraLoaded), baseMac.models[1]!],
      observed_at: "2026-11-13T10:09:00.000Z",
      pools: [
        {
          holders: [
            { bytes: gb(12), id: "extra:Q4", kind: "model", name: "Extra 12B" },
          ],
          id: "unified",
          kind: "unified",
          total_bytes: gb(51.2),
          used_bytes: gb(12),
        },
      ],
    });
    await waitFor(() =>
      expect(dialog).toHaveTextContent("This stops Extra 12B (12 GB)."),
    );
    fireEvent.click(
      within(dialog).getByRole("button", { name: "Stop and start" }),
    );
    await waitFor(() => expect(fixture.actions).toHaveLength(1));
    expect(fixture.actions[0]).toEqual({
      body: { action: "load", unload_first: ["extra:Q4"] },
      computerId: "computer-mac",
      modelId: "llama3.3-70b:Q4_K_M",
    });

    // A newer snapshot arrives with the same failed status BEFORE the 202 resolves.
    publishSnapshot(fixture, {
      ...baseMac,
      models: [modelView(extraLoaded), baseMac.models[1]!],
      observed_at: "2026-11-13T10:10:00.000Z",
    });
    releaseAction();

    // Row does not stay stuck on "Starting" because observedAt was captured at click time.
    await waitFor(() =>
      expect(statusOf("Llama 3.3 70B")).toBe("Failed to start"),
    );
    expect(
      screen.getByRole("button", { name: "Retry Llama 3.3 70B" }),
    ).toBeEnabled();
  });

  it("preserves busy Agent warnings during mixed Make room handoff and shows queued handoff status", async () => {
    const mac = withModel(macView(), "llama3.3-70b:Q4_K_M", {
      pi_model: "localmodels-library/llama3.3-70b",
    });
    const fixture = setup([mac]);
    enableReadyPi(fixture);
    acceptTenantAgentUpdates(fixture.runtime);
    fixture.runtime.seed.tenantAgents = fixture.runtime.seed.tenantAgents.map(
      (agent) =>
        agent.actor.id === "actor-delegate" || agent.actor.id === "actor-codex"
          ? {
              ...agent,
              runtime: {
                model: "localmodels-library/gpt-oss-20b",
                placement: {
                  computer_id: "computer-mac",
                  runtime_type: "pi",
                  type: "local",
                  workspace_grant_id: "grant-linger-workspace",
                },
              },
            }
          : agent,
    );
    await renderPage(fixture, "?computer=computer-mac");
    await findModels();

    fireEvent.click(
      screen.getByRole("button", { name: "Retry Llama 3.3 70B" }),
    );
    const dialog = screen.getByRole("dialog", {
      name: "Free up memory for Llama 3.3 70B?",
    });
    fireEvent.click(
      within(dialog).getByRole("button", { name: "Stop and start" }),
    );
    expect(
      await screen.findByText(
        "Will switch Jenny's Delegate, Codex to Llama 3.3 70B once it starts.",
      ),
    ).toBeVisible();

    // Codex starts working while Jenny's Delegate stays idle.
    fixture.runtime.seed.tenantAgents = fixture.runtime.seed.tenantAgents.map(
      (agent) =>
        agent.actor.id === "actor-codex"
          ? {
              ...agent,
              availability: {
                active_task_count: 1,
                label: "Working",
                status: "online",
              },
            }
          : agent,
    );
    fixture.runtime.events.emitSignal({
      hint: { id: "actor-codex", resource: "agents", tenant_id: tenantId },
      type: "resource.invalidated",
    });
    await waitFor(() =>
      expect(
        fixture.runtime.server.requestsTo(
          "GET",
          "/v0/tenants/{tenantId}/agent-availability",
        ).length,
      ).toBeGreaterThanOrEqual(2),
    );

    publishSnapshot(
      fixture,
      withModel(mac, "llama3.3-70b:Q4_K_M", {
        endpoint: { base_url: "http://127.0.0.1:18100/v1" },
        state: "loaded",
      }),
    );

    // Idle Agent switches AND busy Agent warning survives instead of being wiped.
    await waitFor(() =>
      expect(
        fixture.runtime.server.requestsTo(
          "PATCH",
          "/v0/tenants/{tenantId}/agents/{agentId}",
        ),
      ).toHaveLength(1),
    );
    expect(
      await screen.findByText(
        "Couldn't switch Codex to Llama 3.3 70B while working. Switch once the current turn finishes.",
      ),
    ).toBeVisible();
  });

  it("surfaces BYOK gateway and endpoint failure details when switching fails", async () => {
    const fixture = setup([labView()]);
    withSource(fixture, { ...byokStatus, mode: "local", runtime: "pi" });
    const gatewayDetail =
      "cannot record Bifrost process identity ([Errno 1] Operation not permitted: '/bin/ps'); stopped it";
    const responses = [
      Response.json(
        {
          error: {
            code: "BYOK_GATEWAY_FAILED",
            details: [{ field: "gateway", reason: gatewayDetail }],
            message: gatewayDetail,
            request_id: "test-byok-gateway-detail",
          },
        },
        { status: 502 },
      ),
      Response.json(
        {
          error: {
            code: "BYOK_GATEWAY_FAILED",
            message: "The Computer could not configure its local BYOK gateway",
            request_id: "test-byok-gateway-plain",
          },
        },
        { status: 502 },
      ),
      teamHubErrorResponse(
        409,
        "BYOK_AUTH_FAILED",
        "https://api.kimi.com/coding/v1/chat/completions rejected the API key (HTTP 401).",
      ),
    ];
    let attempt = 0;
    fixture.runtime.server.on(
      "POST",
      switchPath,
      () => responses[attempt++] ?? responses[responses.length - 1]!,
    );
    await renderPage(fixture);

    fireEvent.click(await screen.findByRole("tab", { name: /BYOK/u }));
    const submit = await screen.findByRole("button", {
      name: "Switch",
    });

    fireEvent.click(submit);
    const gatewayAlert = await screen.findByRole("alert");
    expect(gatewayAlert).toHaveTextContent(
      `The computer couldn't configure its BYOK profile: ${gatewayDetail}`,
    );
    expect(gatewayAlert).not.toHaveTextContent(
      "The computer couldn't switch. Try again.",
    );

    fireEvent.click(submit);
    await waitFor(() =>
      expect(screen.getByRole("alert")).toHaveTextContent(
        /^The computer couldn't configure its BYOK profile\.$/u,
      ),
    );

    fireEvent.click(submit);
    await waitFor(() =>
      expect(screen.getByRole("alert")).toHaveTextContent(
        "https://api.kimi.com/coding/v1/chat/completions rejected the API key (HTTP 401).",
      ),
    );
  });

  it("localizes BYOK gateway failure copy in Simplified Chinese while keeping Computer detail", async () => {
    try {
      await setLanguage("zh-CN");
      const fixture = setup([labView()]);
      withSource(fixture, { ...byokStatus, mode: "local", runtime: "pi" });
      const gatewayDetail =
        "cannot record Bifrost process identity ([Errno 1] Operation not permitted: '/bin/ps'); stopped it";
      const responses = [
        Response.json(
          {
            error: {
              code: "BYOK_GATEWAY_FAILED",
              details: [{ field: "gateway", reason: gatewayDetail }],
              message: gatewayDetail,
              request_id: "test-byok-gateway-zh-detail",
            },
          },
          { status: 502 },
        ),
        Response.json(
          {
            error: {
              code: "BYOK_GATEWAY_FAILED",
              message:
                "The Computer could not configure its local BYOK gateway",
              request_id: "test-byok-gateway-zh-plain",
            },
          },
          { status: 502 },
        ),
      ];
      let attempt = 0;
      fixture.runtime.server.on(
        "POST",
        switchPath,
        () => responses[attempt++] ?? responses[responses.length - 1]!,
      );
      await renderPage(fixture);

      fireEvent.click(await screen.findByRole("tab", { name: /BYOK/u }));
      const submit = await screen.findByRole("button", {
        name: zhCN.localModels.switchModel,
      });

      fireEvent.click(submit);
      const alert = await screen.findByRole("alert");
      expect(alert).toHaveTextContent(
        zhCN.localModels.sourceByokGatewayFailedDetail.replace(
          "{detail}",
          gatewayDetail,
        ),
      );
      expect(alert).not.toHaveTextContent(zhCN.localModels.sourceSwitchFailed);

      fireEvent.click(submit);
      await waitFor(() =>
        expect(screen.getByRole("alert")).toHaveTextContent(
          zhCN.localModels.sourceByokGatewayFailed,
        ),
      );
    } finally {
      resetLanguageForTest();
    }
  });

  it("shows a host blocker banner with Switch to BYOK when the Computer has an unsupported GPU", async () => {
    const amdView = labView({
      models: [
        modelView(
          localModel({
            availability: {
              downloadable: false,
              reason: { code: "GPU_UNSUPPORTED", gpu_vendor: "amd" },
            },
            fit: "none",
            id: "qwen3.8-27b:UD-IQ3_S",
            name: "Qwen3.8 27B",
            pool: undefined,
          }),
        ),
      ],
      pools: [],
    });
    const fixture = setup([amdView]);
    withSource(fixture, { ...byokStatus, mode: "local", runtime: "pi" });
    await renderPage(fixture);

    const banner = await screen.findByRole("complementary", {
      name: "Local model requirements",
    });
    expect(banner).toHaveTextContent(
      "Local models need an NVIDIA GPU or Apple Silicon Mac",
    );
    expect(banner).toHaveTextContent("AMD GPU");
    // The banner explains it; the model waits dimmed in the collapsed list.
    openBlocked();
    expect(statuses()).toEqual(["Qwen3.8 27B"]);
    expect(infoOf("Qwen3.8 27B").text).toContain("AMD GPUs");

    fireEvent.click(
      within(banner).getByRole("button", { name: "Switch to BYOK" }),
    );
    expect(await screen.findByRole("button", { name: "Switch" })).toBeVisible();
  });

  it("shows driver update and missing runtime banners with Recheck memory and RAM detail copy", async () => {
    const driverView = labView({
      models: [
        modelView(
          localModel({
            availability: {
              downloadable: false,
              reason: {
                code: "DRIVER_UPDATE_REQUIRED",
                detected_cuda: "11.8",
                driver_version: "525.60",
                required_cuda: "12.4",
              },
            },
            fit: "none",
            id: "qwen3.8-27b:UD-IQ3_S",
            name: "Qwen3.8 27B",
            pool: undefined,
          }),
        ),
      ],
      pools: [],
    });
    const fixture = setup([driverView]);
    await renderPage(fixture);

    const banner = await screen.findByRole("complementary", {
      name: "Local model requirements",
    });
    expect(banner).toHaveTextContent(
      "Update the NVIDIA driver to use local models",
    );
    expect(banner).toHaveTextContent("CUDA 11.8");
    expect(banner).toHaveTextContent("CUDA 12.4");
    fireEvent.click(
      within(banner).getByRole("button", { name: "Update driver…" }),
    );
    const driverDialog = await screen.findByRole("dialog", {
      name: "Update NVIDIA driver",
    });
    expect(driverDialog).toHaveTextContent("Driver 525.60 · CUDA 11.8");
    expect(driverDialog).toHaveTextContent("Driver 550+ · CUDA 12.4");
    fireEvent.click(within(driverDialog).getByRole("button", { name: "Done" }));
    await waitFor(() =>
      expect(
        screen.queryByRole("dialog", { name: "Update NVIDIA driver" }),
      ).toBeNull(),
    );
    await waitFor(() => expect(fixture.refreshes).toEqual(["computer-lab"]));
    fixture.refreshes.length = 0;
    fireEvent.click(
      within(banner).getByRole("button", { name: "Recheck memory" }),
    );
    await waitFor(() => expect(fixture.refreshes).toEqual(["computer-lab"]));

    cleanup();
    const runtimeView = labView({
      models: [
        modelView(
          localModel({
            availability: {
              downloadable: false,
              reason: {
                code: "RUNTIME_DEPENDENCY_MISSING",
                missing_libraries: ["libgomp.so.1"],
              },
            },
            fit: "none",
            id: "qwen3.8-27b:UD-IQ3_S",
            name: "Qwen3.8 27B",
            pool: undefined,
          }),
        ),
      ],
      pools: [],
    });
    await renderPage(setup([runtimeView]));
    const runtimeBanner = await screen.findByRole("complementary", {
      name: "Local model requirements",
    });
    expect(runtimeBanner).toHaveTextContent("libgomp.so.1");
    openBlocked();
    expect(infoOf("Qwen3.8 27B").text).toContain("libgomp.so.1");

    cleanup();
    const ramShortView = labView({
      models: [
        modelView(
          localModel({
            availability: {
              downloadable: false,
              reason: {
                code: "MEMORY_INSUFFICIENT",
                have_bytes: gb(8),
                memory_kind: "ram",
                need_bytes: gb(16),
              },
            },
            fit: "none",
            id: "qwen3.8-27b:UD-IQ3_S",
            name: "Qwen3.8 27B",
            pool: undefined,
          }),
        ),
      ],
    });
    await renderPage(setup([ramShortView]));
    await findModels();
    openBlocked();
    expect(statuses()).toEqual(["Qwen3.8 27B"]);
    // A dimmed row keeps its info icon neutral.
    expect(infoOf("Qwen3.8 27B")).toEqual({
      text: "Needs 16 GB of system memory (RAM); this computer has 8 GB available.",
      tone: "danger",
    });
    expect(card("Qwen3.8 27B").querySelector("[data-issue]")).not.toHaveClass(
      "text-app-danger",
    );
  });

  it("shows a prominent warning banner when localmodels debug mode is active, in English and Chinese", async () => {
    const debugView = labView({
      debug: {
        config_path: "/home/ana/.config/localmodels/debug.json",
        mode: "tiny",
        source: "user_config",
      },
    });
    await renderPage(setup([debugView]));
    const banner = await screen.findByRole("complementary", {
      name: "Debug mode active",
    });
    expect(banner).toHaveTextContent("Debug mode active (tiny)");
    expect(banner).toHaveTextContent(
      "/home/ana/.config/localmodels/debug.json",
    );
    expect(banner).toHaveTextContent("localmodels debug off");

    cleanup();
    try {
      await setLanguage("zh-CN");
      const zhDebugView = labView({
        debug: { mode: "simulate", source: "env" },
      });
      await renderPage(setup([zhDebugView]));
      const zhBanner = await screen.findByRole("complementary", {
        name: zhCN.localModels.debugBannerRegion,
      });
      expect(zhBanner).toHaveTextContent(
        zhCN.localModels.debugBannerSimulateTitle,
      );
      expect(zhBanner).toHaveTextContent(zhCN.localModels.debugBannerEnvBody);
    } finally {
      resetLanguageForTest();
    }
  });

  it("recovers cleanly after manual Recheck returns LOCAL_COMPUTER_OFFLINE and the Computer reconnects", async () => {
    const onlineView = labView();
    const offlineView = labView({
      computer: { ...onlineView.computer, status: "offline" },
    });
    const fixture = setup([onlineView]);
    let computerOnline = true;
    fixture.runtime.server
      .on("GET", viewPath, () => (computerOnline ? onlineView : offlineView))
      .on("GET", modelSourcePath, ({ params }) =>
        computerOnline
          ? Response.json({
              computer_id: params.computerId,
              online: true,
              viewer_is_owner: true,
            })
          : teamHubErrorResponse(503, "LOCAL_COMPUTER_OFFLINE"),
      )
      .on("POST", viewPath, ({ params }) => {
        if (!computerOnline) {
          return teamHubErrorResponse(503, "LOCAL_COMPUTER_OFFLINE");
        }
        fixture.refreshes.push(params.computerId!);
        return Response.json(
          { action: "refresh", computer_id: params.computerId },
          { status: 202 },
        );
      });

    await renderPage(fixture);
    await findModels();
    await waitFor(() => expect(fixture.refreshes).toEqual(["computer-lab"]));
    fixture.refreshes.length = 0;

    // The Computer disconnects just before the owner clicks Recheck memory.
    computerOnline = false;
    fireEvent.click(screen.getByRole("button", { name: "Recheck memory" }));
    expect(
      await screen.findByText(
        "The computer is offline. Reconnect it in Computers, then try again.",
      ),
    ).toBeVisible();
    await waitFor(() =>
      expect(
        screen.queryByRole("button", { name: "Recheck memory" }),
      ).not.toBeInTheDocument(),
    );
    expect(screen.getByText(/This is what it last reported\./u)).toBeVisible();

    // Once the Computer reconnects, offline state clears, Recheck memory returns,
    // the stale offline error banner clears, and reconnect auto-refresh runs.
    computerOnline = true;
    fixture.runtime.events.emitSignal({
      hint: { id: tenantId, resource: "computers", tenant_id: tenantId },
      type: "resource.invalidated",
    });

    const recheck = await screen.findByRole("button", {
      name: "Recheck memory",
    });
    expect(
      screen.queryByText(
        "The computer is offline. Reconnect it in Computers, then try again.",
      ),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByText(/This is what it last reported\./u),
    ).not.toBeInTheDocument();
    await waitFor(() => expect(fixture.refreshes).toEqual(["computer-lab"]));
    await waitFor(() => expect(recheck).toBeEnabled());

    // Subsequent manual Recheck continues working with no deadlock.
    fixture.refreshes.length = 0;
    fireEvent.click(recheck);
    await waitFor(() => expect(fixture.refreshes).toEqual(["computer-lab"]));
  });

  it("still invalidates local-models after mount auto-refresh settles under StrictMode", async () => {
    const initial = labView();
    const refreshed = labView({
      observed_at: "2026-11-13T10:15:00.000Z",
      pools: [gpuPool(0, 24)],
    });
    const fixture = setup([initial]);
    let releaseRefresh!: () => void;
    let getCount = 0;
    fixture.runtime.server
      .on("GET", viewPath, () => {
        getCount += 1;
        return fixture.views["computer-lab"]!;
      })
      .on(
        "POST",
        viewPath,
        ({ params }) =>
          new Promise((resolve) => {
            fixture.refreshes.push(params.computerId!);
            releaseRefresh = () =>
              resolve(
                Response.json(
                  { action: "refresh", computer_id: params.computerId },
                  { status: 202 },
                ),
              );
          }),
      );

    await renderPage(fixture, "", { strictMode: true });
    await findModels();
    await waitFor(() => expect(fixture.refreshes).toEqual(["computer-lab"]));
    const recheck = screen.getByRole("button", { name: "Recheck memory" });
    expect(recheck).toBeDisabled();
    expect(recheck).toHaveAttribute("aria-busy", "true");
    fireEvent.click(recheck);
    expect(fixture.refreshes).toEqual(["computer-lab"]);
    const readsBeforeSettle = getCount;

    fixture.views["computer-lab"] = refreshed;
    await reactAct(async () => {
      releaseRefresh();
    });

    await waitFor(() => expect(getCount).toBeGreaterThan(readsBeforeSettle));
    await waitFor(() => expect(recheck).toBeEnabled());
    expect(fixture.refreshes).toEqual(["computer-lab"]);
  });

  it("polls while model-source is offline even if local-models still says online, then stops polling once online", async () => {
    vi.useFakeTimers();
    try {
      const fixture = setup([labView()]);
      let sourceOnline = false;
      let sourceReads = 0;
      let modelReads = 0;
      fixture.runtime.server
        .on("GET", viewPath, () => {
          modelReads += 1;
          return fixture.views["computer-lab"]!;
        })
        .on("GET", modelSourcePath, ({ params }) => {
          sourceReads += 1;
          if (!sourceOnline) {
            return teamHubErrorResponse(503, "LOCAL_COMPUTER_OFFLINE");
          }
          return Response.json({
            computer_id: params.computerId,
            online: true,
            viewer_is_owner: true,
          });
        });

      await renderPage(fixture);
      await reactAct(async () => {
        await vi.advanceTimersByTimeAsync(100);
      });

      expect(screen.getByText(/Reconnect it in/u)).toBeVisible();
      expect(
        screen.queryByRole("button", { name: "Recheck memory" }),
      ).not.toBeInTheDocument();

      // Computer reconnects without an SSE event; 5s polling recovers both queries.
      sourceOnline = true;
      const sourceReadsBeforePoll = sourceReads;
      const modelReadsBeforePoll = modelReads;
      await reactAct(async () => {
        await vi.advanceTimersByTimeAsync(5_000);
      });

      expect(sourceReads).toBeGreaterThan(sourceReadsBeforePoll);
      expect(modelReads).toBeGreaterThan(modelReadsBeforePoll);
      expect(
        screen.getByRole("button", { name: "Recheck memory" }),
      ).toBeEnabled();
      expect(screen.queryByText(/Reconnect it in/u)).not.toBeInTheDocument();

      // Once back online, polling stops cleanly with no refetch loop.
      await reactAct(async () => {
        await vi.advanceTimersByTimeAsync(100);
      });
      const settledSourceReads = sourceReads;
      const settledModelReads = modelReads;
      await reactAct(async () => {
        await vi.advanceTimersByTimeAsync(15_000);
      });
      expect(sourceReads).toBe(settledSourceReads);
      expect(modelReads).toBe(settledModelReads);
    } finally {
      vi.useRealTimers();
    }
  });

  it("shows probe timeout copy instead of switch timeout copy on BYOK probes", async () => {
    const fixture = setup([labView()]);
    withSource(fixture, byokStatus);
    fixture.runtime.server
      .on("POST", modelsPath, () =>
        teamHubErrorResponse(
          504,
          "MODEL_SOURCE_UNCONFIRMED",
          "The Computer did not answer in time",
        ),
      )
      .on("POST", testPath, () =>
        teamHubErrorResponse(
          504,
          "MODEL_SOURCE_UNCONFIRMED",
          "The Computer did not answer in time",
        ),
      );
    await renderPage(fixture);

    fireEvent.click(await screen.findByRole("button", { name: "List models" }));
    expect(
      await screen.findByText(
        "The computer didn't answer in time while checking the endpoint. Try again.",
      ),
    ).toBeVisible();
    expect(
      screen.queryByText(/It may still be switching/u),
    ).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Test" }));
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent(
      "The computer didn't answer in time while checking the endpoint. Try again.",
    );
    expect(alert).not.toHaveTextContent("It may still be switching");
  });

  it("aborts and ignores stale BYOK models and test probes across rapid edits and tab switches", async () => {
    const fixture = setup([labView()]);
    withSource(fixture, byokStatus);
    const heldModels: {
      release: (response: Response) => void;
      signal: AbortSignal;
    }[] = [];
    const heldTests: {
      release: (response: Response) => void;
      signal: AbortSignal;
    }[] = [];
    fixture.runtime.server
      .on(
        "POST",
        modelsPath,
        ({ request }) =>
          new Promise<Response>((resolve) => {
            heldModels.push({ release: resolve, signal: request.signal });
          }),
      )
      .on(
        "POST",
        testPath,
        ({ request }) =>
          new Promise<Response>((resolve) => {
            heldTests.push({ release: resolve, signal: request.signal });
          }),
      );
    await renderPage(fixture);

    const listButton = await screen.findByRole("button", {
      name: "List models",
    });
    const urlInput = screen.getByLabelText("API URL");
    const modelInput = screen.getByLabelText("Model");

    // First models probe is aborted and cleared as soon as the address changes.
    fireEvent.click(listButton);
    await waitFor(() => expect(heldModels).toHaveLength(1));

    fireEvent.change(urlInput, {
      target: { value: "https://other.example.net" },
    });
    expect(heldModels[0]!.signal.aborted).toBe(true);

    // A newer models probe succeeds; settling the stale first probe does not overwrite it or flash an error.
    fireEvent.click(listButton);
    await waitFor(() => expect(heldModels).toHaveLength(2));
    await reactAct(async () => {
      heldModels[1]!.release(
        Response.json({
          models: [{ id: "other/model", name: "Other" }],
          url: "https://other.example.net/v1/models",
        }),
      );
    });
    expect(
      await screen.findByRole("option", { name: /^other\/model/u }),
    ).toBeVisible();

    await reactAct(async () => {
      heldModels[0]!.release(
        teamHubErrorResponse(502, "MODEL_SOURCE_FAILED", "stale models error"),
      );
    });
    expect(
      screen.getByRole("option", { name: /^other\/model/u }),
    ).toBeVisible();
    expect(screen.queryByText("stale models error")).not.toBeInTheDocument();
    expect(
      screen.queryByText("Something went wrong. Try again."),
    ).not.toBeInTheDocument();

    // First test probe is aborted when the model changes; settling it after a newer test never overwrites Connected.
    const testButton = screen.getByRole("button", { name: "Test" });
    fireEvent.click(testButton);
    await waitFor(() => expect(heldTests).toHaveLength(1));

    fireEvent.change(modelInput, { target: { value: "other/model" } });
    expect(heldTests[0]!.signal.aborted).toBe(true);
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();

    fireEvent.click(testButton);
    await waitFor(() => expect(heldTests).toHaveLength(2));
    await reactAct(async () => {
      heldTests[1]!.release(
        Response.json({
          context_window: 65_536,
          model_id: "other/model",
          ok: true,
          protocol: "openai-chat",
          url: "https://other.example.net/v1/chat/completions",
        }),
      );
    });
    expect(
      await within(screen.getByRole("form", { name: "BYOK" })).findByRole(
        "status",
      ),
    ).toHaveTextContent("Connected");

    await reactAct(async () => {
      heldTests[0]!.release(
        teamHubErrorResponse(502, "MODEL_SOURCE_FAILED", "stale test error"),
      );
    });
    expect(screen.getByText("Connected")).toBeVisible();
    expect(screen.queryByText("Couldn't connect")).not.toBeInTheDocument();
    expect(screen.queryByText("stale test error")).not.toBeInTheDocument();

    // Switching tabs aborts in-flight probes cleanly on unmount without flashing errors.
    fireEvent.click(listButton);
    fireEvent.click(testButton);
    await waitFor(() => {
      expect(heldModels).toHaveLength(3);
      expect(heldTests).toHaveLength(3);
    });
    fireEvent.click(screen.getByRole("tab", { name: "Local model" }));
    expect(heldModels[2]!.signal.aborted).toBe(true);
    expect(heldTests[2]!.signal.aborted).toBe(true);

    await reactAct(async () => {
      heldModels[2]!.release(
        teamHubErrorResponse(503, "LOCAL_COMPUTER_OFFLINE"),
      );
      heldTests[2]!.release(
        teamHubErrorResponse(503, "LOCAL_COMPUTER_OFFLINE"),
      );
    });
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });
});

describe("Featured Inkling 2 Mini spotlight", () => {
  const switchPath =
    "/v0/tenants/{tenantId}/local-computers/{computerId}/model-source";

  function inklingModel(
    fields: Partial<Parameters<typeof localModel>[0]> = {},
  ) {
    return localModel({
      active_parameters: "3.4B",
      architecture: "moe",
      capabilities: ["coding", "vision", "tool_use"],
      context_tokens: 1_048_576,
      download_bytes: gb(16.5),
      family: "other",
      fit: "gpu",
      id: "inkling-2-mini:UD-Q4_K_M",
      license: "Apache-2.0",
      memory_bytes: gb(19.2),
      name: "Inkling 2 Mini",
      parameters: "26.4B",
      pi_model: "localmodels-library/inkling-2-mini",
      pool: "gpu:1",
      publisher: "Thinking Machines",
      quant: "UD-Q4_K_M",
      source_url: "https://huggingface.co/thinkingmachines/Inkling-2-Mini",
      vision: true,
      ...fields,
    });
  }

  function spotlightRegion() {
    return screen.getByRole("region", {
      name: "Featured model: Inkling 2 Mini",
    });
  }

  it("wraps the single Inkling 2 Mini ModelRow with partner links, real download/cancel, live progress, and no duplicate controls", async () => {
    const view = labView({
      models: [...labView().models, modelView(inklingModel())],
    });
    const fixture = setup([view]);
    await renderPage(fixture);
    await findModels();

    const spotlight = spotlightRegion();
    expect(spotlight).toHaveAttribute("data-in-catalog", "true");
    expect(spotlight).toHaveTextContent("Featured");
    expect(spotlight).not.toHaveTextContent("Thinking Machines");
    expect(spotlight).toHaveTextContent("Inkling 2 Mini");

    const announcement = within(spotlight).getByRole("link", {
      name: "Read announcement",
    });
    expect(announcement).toHaveAttribute(
      "href",
      "https://thinkingmachines.ai/news/inkling-2-mini/",
    );
    expect(announcement).toHaveAttribute("target", "_blank");
    expect(announcement).toHaveAttribute("rel", "noopener noreferrer");

    // Inkling 2 Mini renders once inside the spotlight, its own section
    // right above the Model Market, without duplicating controls or a second
    // row below.
    expect(statuses()).toEqual([
      "Qwen3 Coder 30B: Running",
      "Gemma 3 27B: Stopped",
      "Inkling 2 Mini",
      "GPT-OSS 20B",
      "Gemma 3 4B",
      "Llama 3.3 70B",
    ]);
    const market = screen
      .getByRole("heading", { name: "Model Market" })
      .closest("section")!;
    expect(market.previousElementSibling).toBe(spotlight);
    expect(
      screen.getAllByRole("button", { name: "Download Inkling 2 Mini" }),
    ).toHaveLength(1);
    const inklingCard = within(spotlight).getByRole("article");
    expect(inklingCard).toBe(card("Inkling 2 Mini"));
    expect(inklingCard).toHaveAttribute("data-status", "available");
    expect(inklingCard).toHaveAttribute("data-featured", "true");
    expect(within(inklingCard).queryByText("Featured")).toBeNull();
    const inklingTile = inklingCard.querySelector('[data-family="other"]');
    expect(inklingTile).toHaveAttribute("data-brand", "thinkingmachines");
    expect(inklingTile?.querySelector("img")).toBeInTheDocument();

    // Clicking Download in the spotlight runs the real download action.
    fireEvent.click(
      within(spotlight).getByRole("button", {
        name: "Download Inkling 2 Mini",
      }),
    );
    await waitFor(() =>
      expect(fixture.actions).toEqual([
        {
          body: { action: "download" },
          computerId: "computer-lab",
          modelId: "inkling-2-mini:UD-Q4_K_M",
        },
      ]),
    );

    const mb = 1024 * 1024;
    publishSnapshot(
      fixture,
      withModel(view, "inkling-2-mini:UD-Q4_K_M", {
        download: {
          bytes_per_second: 50 * mb,
          done_bytes: 5_000 * mb,
          step: "download",
          total_bytes: 20_000 * mb,
        },
        state: "downloading",
      }),
    );
    await waitFor(() =>
      expect(
        within(spotlight).getByRole("progressbar", {
          name: "Inkling 2 Mini download progress",
        }),
      ).toHaveAttribute("aria-valuenow", "25"),
    );
    expect(statusOf("Inkling 2 Mini")).toBe("Downloading · 25%");
    expect(within(spotlight).getByRole("article")).toHaveAttribute(
      "data-status",
      "downloading",
    );

    fireEvent.click(
      within(spotlight).getByRole("button", { name: "Cancel Inkling 2 Mini" }),
    );
    await waitFor(() =>
      expect(fixture.actions.at(-1)?.body).toEqual({ action: "cancel" }),
    );

    // When Inkling 2 Mini is also recommended, the spotlight row keeps one Recommended label.
    publishSnapshot(
      fixture,
      labView({
        models: [
          modelView(inklingModel({ recommended: true })),
          modelView(
            localModel({
              id: "gemma3-4b:Q4_K_M",
              name: "Gemma 3 4B",
            }),
          ),
        ],
        observed_at: "2026-11-13T10:02:00.000Z",
      }),
    );
    await waitFor(() =>
      expect(within(spotlight).getByRole("article")).toHaveAttribute(
        "data-status",
        "available",
      ),
    );
    expect(statusOf("Inkling 2 Mini")).toBe("");
    const recommendedRow = within(spotlight).getByRole("article");
    expect(recommendedRow).toHaveAttribute("data-featured", "true");
    expect(recommendedRow).toHaveAttribute("data-recommended", "true");
    expect(within(recommendedRow).getAllByText("Recommended")).toHaveLength(1);
  });

  it("loads directly when room exists and retries with Make room when the pool is full", async () => {
    const idleRoomView = labView({
      models: [
        ...labView().models,
        modelView(inklingModel({ pool: "gpu:1", state: "idle" })),
      ],
    });
    const fixture = setup([idleRoomView]);
    await renderPage(fixture);
    await findModels();

    // Once installed, Inkling 2 Mini is an ordinary row in My Models.
    expect(
      screen.queryByRole("region", { name: "Featured model: Inkling 2 Mini" }),
    ).toBeNull();
    expect(statuses().slice(0, 3)).toEqual([
      "Qwen3 Coder 30B: Running",
      "Inkling 2 Mini: Stopped",
      "Gemma 3 27B: Stopped",
    ]);
    const inkling = card("Inkling 2 Mini");
    expect(inkling).toHaveAttribute("data-status", "idle");
    expect(within(inkling).getByText("Featured")).toBeVisible();
    fireEvent.click(
      within(inkling).getByRole("button", { name: "Start Inkling 2 Mini" }),
    );
    await waitFor(() =>
      expect(card("Inkling 2 Mini")).toHaveAttribute("data-status", "loading"),
    );
    expect(statusOf("Inkling 2 Mini")).toBe("Starting");
    await waitFor(() =>
      expect(fixture.actions).toEqual([
        {
          body: { action: "load" },
          computerId: "computer-lab",
          modelId: "inkling-2-mini:UD-Q4_K_M",
        },
      ]),
    );
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();

    // When the target pool is full (failed with LOAD_NO_ROOM), the wrapped row
    // offers Retry (matching ModelRow) and opens Make room.
    cleanup();
    const tightMac = macView({
      models: [
        macView().models[0]!,
        modelView(
          inklingModel({
            error: { code: "LOAD_NO_ROOM" },
            fit: "unified",
            memory_bytes: gb(40),
            pool: "unified",
            state: "failed",
          }),
        ),
      ],
    });
    const macFixture = setup([tightMac]);
    await renderPage(macFixture);
    await findModels();

    const macInkling = card("Inkling 2 Mini");
    expect(macInkling).toHaveAttribute("data-status", "failed");
    expect(statusOf("Inkling 2 Mini")).toBe("Failed to start");
    fireEvent.click(
      within(macInkling).getByRole("button", {
        name: "Retry Inkling 2 Mini",
      }),
    );
    const dialog = screen.getByRole("dialog", {
      name: "Free up memory for Inkling 2 Mini?",
    });
    fireEvent.click(
      within(dialog).getByRole("button", { name: "Stop and start" }),
    );
    await waitFor(() =>
      expect(macFixture.actions).toEqual([
        {
          body: { action: "load", unload_first: ["gpt-oss-20b:Q4_K_M"] },
          computerId: "computer-mac",
          modelId: "inkling-2-mini:UD-Q4_K_M",
        },
      ]),
    );
  });

  it("offers no per-Agent Use with or Open chat on a loaded Inkling 2 Mini", async () => {
    const loadedView = labView({
      models: [
        ...labView().models,
        modelView(
          inklingModel({
            endpoint: { base_url: "http://127.0.0.1:18101/v1" },
            pool: "gpu:1",
            state: "loaded",
          }),
        ),
      ],
    });
    const fixture = setup([loadedView]);
    enableReadyPi(fixture);
    await renderPage(fixture);
    await findModels();

    const inkling = card("Inkling 2 Mini");
    expect(inkling).toHaveAttribute("data-status", "loaded");
    expect(statusOf("Inkling 2 Mini")).toBe("Running");
    expect(
      within(inkling).queryByRole("button", { name: /with/u }),
    ).not.toBeInTheDocument();
    expect(
      within(inkling).queryByRole("link", { name: "Open chat" }),
    ).not.toBeInTheDocument();
  });

  it("handles unavailable, offline, read-only, grouped, org-prefixed, and absent-from-catalog states cleanly", async () => {
    // 1. Absent from catalog.
    await renderPage(setup([labView()]));
    await findModels();

    const absentSpotlight = spotlightRegion();
    expect(absentSpotlight).toHaveAttribute("data-in-catalog", "false");
    expect(absentSpotlight).toHaveTextContent(
      "Not in this computer's catalog yet. Update Linger to get it.",
    );
    expect(within(absentSpotlight).queryByRole("article")).toBeNull();
    expect(
      within(absentSpotlight).getByRole("link", { name: "Read announcement" }),
    ).toHaveAttribute(
      "href",
      "https://thinkingmachines.ai/news/inkling-2-mini/",
    );

    // 2. Unavailable (memory insufficient) when it is the only model in catalog.
    cleanup();
    await renderPage(
      setup([
        labView({
          models: [
            modelView(
              inklingModel({
                availability: {
                  downloadable: false,
                  reason: {
                    code: "MEMORY_INSUFFICIENT",
                    have_bytes: gb(12),
                    need_bytes: gb(20),
                  },
                },
                fit: "none",
                memory_bytes: gb(20),
                pool: undefined,
              }),
            ),
          ],
        }),
      ]),
    );
    await findModels();

    const unavailableSpotlight = spotlightRegion();
    expect(within(unavailableSpotlight).getByRole("article")).toHaveAttribute(
      "data-status",
      "unavailable",
    );
    // Unlike a dimmed row in the list, the featured card says why.
    expect(statusOf("Inkling 2 Mini")).toBe("Too large for this computer");
    expect(infoOf("Inkling 2 Mini").text).toBe(
      "Needs 20 GB of memory; this computer has 12 GB for models.",
    );
    expect(
      within(unavailableSpotlight).queryByRole("button", {
        name: "Download Inkling 2 Mini",
      }),
    ).toBeNull();
    expect(
      within(unavailableSpotlight).getByRole("link", {
        name: "Read announcement",
      }),
    ).toBeVisible();

    // 3. Offline computer disables spotlight actions while preserving one page status notice.
    cleanup();
    await renderPage(
      setup([
        labView({
          computer: { ...labView().computer, status: "offline" },
          models: [modelView(inklingModel())],
        }),
      ]),
    );
    await findModels();

    expect(screen.getAllByRole("status")).toHaveLength(1);
    expect(
      within(spotlightRegion()).getByRole("button", {
        name: "Download Inkling 2 Mini",
      }),
    ).toBeDisabled();

    // 4. Read-only viewer disables spotlight actions while keeping partner links clickable.
    cleanup();
    await renderPage(
      setup([
        labView({
          models: [modelView(inklingModel())],
          viewer_is_owner: false,
        }),
      ]),
    );
    await findModels();

    expect(screen.getAllByRole("status")).toHaveLength(1);
    expect(
      within(spotlightRegion()).getByRole("button", {
        name: "Download Inkling 2 Mini",
      }),
    ).toBeDisabled();
    expect(
      within(spotlightRegion()).getByRole("link", {
        name: "Read announcement",
      }),
    ).toBeVisible();

    // 5. Multiple sibling quant entries group into one spotlight card.
    cleanup();
    const multiFixture = setup([
      labView({
        models: [
          modelView(
            inklingModel({
              download_bytes: gb(11.4),
              id: "inkling-2-mini-iq3xxs:UD-IQ3_XXS",
              memory_bytes: gb(13.5),
              name: "Inkling 2 Mini (IQ3_XXS)",
              quant: "UD-IQ3_XXS",
            }),
          ),
          modelView(inklingModel()),
        ],
      }),
    ]);
    await renderPage(multiFixture);
    await findModels();

    expect(statuses()).toEqual(["Inkling 2 Mini"]);
    // The spotlight says Featured once, in its header, not again on the row.
    expect(
      within(card("Inkling 2 Mini")).queryByText("Featured"),
    ).not.toBeInTheDocument();
    expect(
      within(spotlightRegion()).queryByRole("combobox"),
    ).not.toBeInTheDocument();
    fireEvent.click(
      within(spotlightRegion()).getByRole("button", {
        name: "Download Inkling 2 Mini",
      }),
    );
    await waitFor(() =>
      expect(multiFixture.actions).toEqual([
        {
          body: { action: "download" },
          computerId: "computer-lab",
          modelId: "inkling-2-mini:UD-Q4_K_M",
        },
      ]),
    );

    // 6. On a 16 GB GPU where Q4 is unavailable, spotlight defaults to sibling IQ3_XXS.
    cleanup();
    const gpu16Fixture = setup([
      labView({
        models: [
          modelView(
            inklingModel({
              availability: {
                downloadable: false,
                reason: {
                  code: "MEMORY_INSUFFICIENT",
                  have_bytes: gb(16),
                  need_bytes: gb(19.2),
                },
              },
              fit: "none",
              pool: undefined,
            }),
          ),
          modelView(
            inklingModel({
              download_bytes: gb(11.4),
              id: "inkling-2-mini-iq3xxs:UD-IQ3_XXS",
              memory_bytes: gb(13.5),
              name: "Inkling 2 Mini (IQ3_XXS)",
              pool: "gpu:0",
              quant: "UD-IQ3_XXS",
            }),
          ),
        ],
        pools: [gpuPool(0, 16)],
      }),
    ]);
    await renderPage(gpu16Fixture);
    await findModels();

    const gpu16Spotlight = spotlightRegion();
    expect(within(gpu16Spotlight).getByRole("article")).toHaveAttribute(
      "data-status",
      "available",
    );
    expect(gpu16Spotlight).toHaveTextContent("Inkling 2 Mini");
    expect(gpu16Spotlight).toHaveTextContent("11.4 GBDownload");
    fireEvent.click(
      within(gpu16Spotlight).getByRole("button", {
        name: "Download Inkling 2 Mini (IQ3_XXS)",
      }),
    );
    await waitFor(() =>
      expect(gpu16Fixture.actions).toEqual([
        {
          body: { action: "download" },
          computerId: "computer-lab",
          modelId: "inkling-2-mini-iq3xxs:UD-IQ3_XXS",
        },
      ]),
    );

    // 7. Org-prefixed / mixed-case IDs match consistently with Desktop and the installer.
    cleanup();
    await renderPage(
      setup([
        labView({
          models: [
            modelView(
              inklingModel({
                id: "thinkingmachines/Inkling-2-Mini",
              }),
            ),
          ],
        }),
      ]),
    );
    await findModels();
    expect(spotlightRegion()).toHaveAttribute("data-in-catalog", "true");
    expect(
      within(spotlightRegion()).getByRole("button", {
        name: "Download Inkling 2 Mini",
      }),
    ).toBeEnabled();
  });

  it("presents a 16 GB Mac with the featured card first in the Market, Ornith Recommended, and the model too large for it collapsed", async () => {
    const mac16 = macView({
      models: [
        modelView(
          localModel({
            capabilities: ["vision"],
            context_tokens: 131_072,
            download_bytes: gb(6.2),
            engine: "llama.cpp",
            family: "other",
            fit: "unified",
            id: "ornith-1.5-9b:Q4_K_M",
            memory_bytes: gb(10.4),
            name: "Ornith 1.5 9B (Q4_K_M)",
            parameters: "9B",
            pool: "unified",
            quant: "Q4_K_M",
            recommended: true,
            source_url: "https://huggingface.co/unsloth/Ornith-1.5-9B-GGUF",
            vision: true,
          }),
        ),
        modelView(
          localModel({
            context_tokens: 65_536,
            download_bytes: gb(3.3),
            engine: "llama.cpp",
            family: "other",
            fit: "unified",
            id: "spark-x2.6-4b-q4km:Q4_K_M",
            memory_bytes: gb(4.9),
            name: "Spark-X2.6 4B (Q4_K_M)",
            parameters: "4B",
            pool: "unified",
            quant: "Q4_K_M",
            source_url: "https://huggingface.co/unsloth/Spark-X2.6-4B-GGUF",
          }),
        ),
        modelView(
          localModel({
            availability: {
              downloadable: false,
              reason: {
                code: "MEMORY_INSUFFICIENT",
                have_bytes: gb(13),
                need_bytes: gb(16.2),
              },
            },
            capabilities: ["vision"],
            context_tokens: 204_800,
            download_bytes: gb(11.5),
            engine: "llama.cpp",
            fit: "none",
            id: "inkling-2-mini-iq3xxs:UD-IQ3_XXS",
            memory_bytes: gb(16.2),
            name: "Inkling 2 Mini (UD-IQ3_XXS)",
            pool: undefined,
            quant: "UD-IQ3_XXS",
            source_url: "https://huggingface.co/unsloth/Inkling-2-Mini-GGUF",
            vision: true,
          }),
        ),
        modelView(
          localModel({
            availability: {
              downloadable: false,
              reason: {
                code: "MEMORY_INSUFFICIENT",
                have_bytes: gb(13),
                need_bytes: gb(21.8),
              },
            },
            capabilities: ["vision"],
            context_tokens: 131_072,
            download_bytes: gb(16.2),
            engine: "llama.cpp",
            family: "qwen",
            fit: "none",
            id: "qwen3.8-27b:UD-Q4_K_M",
            memory_bytes: gb(21.8),
            name: "Qwen3.8 27B (UD-Q4_K_M)",
            parameters: "27B",
            pool: undefined,
            quant: "UD-Q4_K_M",
            source_url: "https://huggingface.co/unsloth/Qwen3.8-27B-GGUF",
            vision: true,
          }),
        ),
      ],
    });
    await renderPage(setup([mac16]));
    await findModels();

    // The featured card leads the Market even when it cannot be downloaded;
    // Ornith, the recommended model, leads the list under it.
    expect(statuses()).toEqual([
      "Inkling 2 Mini: Too large for this computer",
      "Ornith 1.5 9B",
      "Spark-X2.6 4B",
    ]);
    const ornithCard = card("Ornith 1.5 9B");
    expect(within(ornithCard).getByText("Recommended")).toBeVisible();
    expect(ornithCard.firstElementChild).not.toHaveTextContent("128K");
    expect(within(ornithCard).queryByRole("combobox")).not.toBeInTheDocument();
    expect(screen.queryByText("llama.cpp")).not.toBeInTheDocument();

    openBlocked();
    expect(statuses()).toEqual([
      "Inkling 2 Mini: Too large for this computer",
      "Ornith 1.5 9B",
      "Spark-X2.6 4B",
      "Qwen3.8 27B",
    ]);
    expect(card("Qwen3.8 27B")).toHaveAttribute("data-status", "unavailable");
  });

  it("groups multi-quant models on a 128 GB Mac into single cards that download their default version", async () => {
    const qwen27Repo = "https://huggingface.co/unsloth/Qwen3.8-27B-GGUF";
    const fixture = setup([
      macView({
        models: [
          modelView(
            localModel({
              active_parameters: "3.4B",
              capabilities: ["vision"],
              context_tokens: 204_800,
              download_bytes: gb(16.5),
              engine: "llama.cpp",
              fit: "unified",
              id: "inkling-2-mini:UD-Q4_K_M",
              memory_bytes: gb(27),
              name: "Inkling 2 Mini (UD-Q4_K_M)",
              pool: "unified",
              quant: "UD-Q4_K_M",
              source_url: "https://huggingface.co/unsloth/Inkling-2-Mini-GGUF",
              state: "loaded",
              vision: true,
            }),
            ["Another Me"],
          ),
          modelView(
            localModel({
              active_parameters: "3.4B",
              capabilities: ["vision"],
              context_tokens: 204_800,
              download_bytes: gb(11.5),
              engine: "llama.cpp",
              fit: "unified",
              id: "inkling-2-mini-iq3xxs:UD-IQ3_XXS",
              memory_bytes: gb(16.2),
              name: "Inkling 2 Mini (UD-IQ3_XXS)",
              pool: "unified",
              quant: "UD-IQ3_XXS",
              source_url: "https://huggingface.co/unsloth/Inkling-2-Mini-GGUF",
              vision: true,
            }),
          ),
          modelView(
            localModel({
              capabilities: ["vision"],
              context_tokens: 204_800,
              download_bytes: gb(16.2),
              engine: "llama.cpp",
              family: "qwen",
              fit: "unified",
              id: "qwen3.8-27b:UD-Q4_K_M",
              memory_bytes: gb(21.8),
              name: "Qwen3.8 27B (UD-Q4_K_M)",
              parameters: "27B",
              pool: "unified",
              quant: "UD-Q4_K_M",
              recommended: true,
              source_url: qwen27Repo,
              vision: true,
            }),
          ),
          modelView(
            localModel({
              capabilities: ["vision"],
              context_tokens: 204_800,
              download_bytes: gb(12.1),
              engine: "llama.cpp",
              family: "qwen",
              fit: "unified",
              id: "qwen3.8-27b-iq3s:UD-IQ3_S",
              memory_bytes: gb(17.5),
              name: "Qwen3.8 27B (UD-IQ3_S)",
              parameters: "27B",
              pool: "unified",
              quant: "UD-IQ3_S",
              source_url: qwen27Repo,
              vision: true,
            }),
          ),
        ],
      }),
    ]);
    await renderPage(fixture);
    await findModels();

    // Only 2 grouped cards (installed Inkling + Qwen3.8 27B), zero duplicate
    // Featured rows, no version picker, zero llama.cpp noise.
    expect(statuses()).toEqual(["Inkling 2 Mini: Running", "Qwen3.8 27B"]);
    expect(screen.queryByText("llama.cpp")).not.toBeInTheDocument();
    expect(
      screen.queryByRole("combobox", { name: /^Choose version/u }),
    ).toBeNull();

    // Expanding Qwen3.8 27B shows its default version, which Download targets.
    const qwenCard = card("Qwen3.8 27B");
    fireEvent.click(
      within(qwenCard).getByRole("button", { name: "Qwen3.8 27B" }),
    );
    expect(
      screen.getByRole("region", { name: "Qwen3.8 27B (UD-Q4_K_M) details" }),
    ).toHaveTextContent("21.8 GBMemory");
    fireEvent.click(
      within(qwenCard).getByRole("button", {
        name: "Download Qwen3.8 27B (UD-Q4_K_M)",
      }),
    );
    await waitFor(() =>
      expect(fixture.actions).toEqual([
        {
          body: { action: "download" },
          computerId: "computer-mac",
          modelId: "qwen3.8-27b:UD-Q4_K_M",
        },
      ]),
    );
  });

  it("supports keyboard arrow switching on ModelSourceTabs and hides manual download source controls across Local model and BYOK tabs", async () => {
    const fixture = setup([labView()]);
    fixture.runtime.server.on("GET", switchPath, ({ params }) =>
      Response.json({
        computer_id: params.computerId,
        online: true,
        status: {
          byok: { configured: false, key_saved: false },
          mode: "local",
          runtime: "pi",
          runtime_model: "localmodels-library/qwen3-coder-30b",
        },
        viewer_is_owner: true,
      }),
    );
    await renderPage(fixture);

    function expectNoManualDownloadSourceControls() {
      expect(
        screen.queryByRole("combobox", { name: "Download source" }),
      ).not.toBeInTheDocument();
      expect(
        screen.queryByRole("button", { name: "Re-detect" }),
      ).not.toBeInTheDocument();
      expect(document.querySelector("[data-download-source-split]")).toBeNull();
      expect(screen.queryByText("ModelScope")).not.toBeInTheDocument();
      expect(screen.queryByText("Source:")).not.toBeInTheDocument();
      const toolbar = document.querySelector("[data-models-toolbar]");
      expect(toolbar).not.toBeNull();
      expect(toolbar?.textContent).not.toMatch(
        /ModelScope|Hugging Face|Re-detect|Source:/u,
      );
    }

    const localTab = await screen.findByRole("tab", {
      name: /Local model/u,
      selected: true,
    });
    // Voice models live on Settings › Voice, and service API keys live on Settings › Services.
    expect(screen.getAllByRole("tab")).toHaveLength(2);
    expect(screen.queryByRole("tab", { name: /Voice/u })).toBeNull();
    expect(screen.queryByRole("tab", { name: /API keys/u })).toBeNull();
    expect(
      screen.getByRole("button", { name: "Recheck memory" }),
    ).toBeVisible();
    expectNoManualDownloadSourceControls();

    localTab.focus();
    fireEvent.keyDown(localTab, { key: "ArrowRight" });
    const byokTab = await screen.findByRole("tab", {
      name: /BYOK/u,
      selected: true,
    });
    expect(byokTab).toHaveFocus();
    expect(screen.getByRole("form", { name: "BYOK" })).toBeVisible();
    expect(
      screen.queryByRole("button", { name: "Recheck memory" }),
    ).not.toBeInTheDocument();
    expectNoManualDownloadSourceControls();

    fireEvent.keyDown(byokTab, { key: "ArrowLeft" });
    expect(
      await screen.findByRole("tab", { name: /Local model/u, selected: true }),
    ).toHaveFocus();
    expect(
      screen.getByRole("button", { name: "Recheck memory" }),
    ).toBeVisible();
    expectNoManualDownloadSourceControls();
  });

  it("silently resets a legacy non-auto download source preference to auto on load without rendering source controls", async () => {
    const downloadSourcePath =
      "/v0/tenants/{tenantId}/local-computers/{computerId}/local-models/download-source" as const;
    const sentBodies: unknown[] = [];
    const fixture = setup([labView()]);
    fixture.runtime.server
      .on("GET", downloadSourcePath, ({ params }) => ({
        computer_id: params.computerId!,
        effective_region: "cn" as const,
        env_forced: false,
        method: "user" as const,
        online: true,
        preference: "cn" as const,
        viewer_is_owner: true,
      }))
      .on("PUT", downloadSourcePath, ({ body, params }) => {
        sentBodies.push(body);
        return {
          computer_id: params.computerId!,
          env_forced: false,
          online: true,
          preference: "auto" as const,
          viewer_is_owner: true,
        };
      });

    await renderPage(fixture);
    await findModels();

    await waitFor(() => {
      expect(sentBodies).toHaveLength(1);
    });
    expect(sentBodies).toEqual([{ preference: "auto" }]);
    expect(
      screen.queryByRole("combobox", { name: "Download source" }),
    ).not.toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("reads Starting while a loading model runs its one-time concurrency probe", async () => {
    const probingModel = localModel({
      concurrency_probing: true,
      engine: "llama.cpp",
      engine_label: "llama.cpp b12588-mix-c0c3de8 · CUDA",
      id: "qwen3-coder-30b:Q4_K_M",
      memory_bytes: gb(21.4),
      name: "Qwen3 Coder 30B",
      quant: "Q4_K_M",
      state: "loading",
    });
    const plainLoadingModel = localModel({
      engine: "polystrata",
      id: "qwen3-4b:Q4_K_M",
      memory_bytes: gb(4),
      name: "Qwen3 4B",
      quant: "Q4_K_M",
      state: "loading",
    });

    await renderPage(
      setup([
        labView({
          models: [modelView(probingModel), modelView(plainLoadingModel)],
        }),
      ]),
    );
    await findModels();

    const probingCard = card("Qwen3 Coder 30B");
    const plainCard = card("Qwen3 4B");

    // The one-time concurrency probe is part of loading to the user.
    expect(probingCard).toHaveTextContent("Starting");
    expect(probingCard).not.toHaveTextContent("Probing");
    expect(plainCard).toHaveTextContent("Starting");
  });

  it("features the hardware-fitting Inkling driver-blocked variant and explains the driver update on its info icon", async () => {
    const q4TooBig = localModel({
      availability: {
        downloadable: false,
        reason: {
          code: "MEMORY_INSUFFICIENT",
          have_bytes: gb(8),
          need_bytes: gb(24),
        },
      },
      engine: "polystrata",
      engine_label: "PolyStrata 0.2.19-poly.1",
      fit: "none",
      id: "inkling-2-mini-q4-poly:UD-Q4_K_XL",
      memory_bytes: gb(19),
      name: "Inkling 2 Mini (UD-Q4_K_XL)",
      pool: undefined,
      quant: "UD-Q4_K_XL",
      recommended: false,
      state: "absent",
    });
    const q3DriverBlocked = localModel({
      availability: {
        downloadable: false,
        reason: {
          code: "DRIVER_UPDATE_REQUIRED",
          detected_cuda: "12.8",
          driver_version: "572.83",
          required_cuda: "13.0",
        },
      },
      engine: "polystrata",
      engine_label: "PolyStrata 0.2.19-poly.1",
      fit: "none",
      id: "inkling-2-mini-q3-poly:UD-Q3_K_XL",
      memory_bytes: gb(8),
      name: "Inkling 2 Mini (UD-Q3_K_XL)",
      pool: undefined,
      quant: "UD-Q3_K_XL",
      recommended: false,
      state: "absent",
    });
    const loadedSpark = localModel({
      engine: "llama.cpp",
      engine_label: "llama.cpp b12588",
      id: "spark-x2.6-4b:Q8_0",
      memory_bytes: gb(6.4),
      name: "Spark-X2.6 4B (Q8_0)",
      pi_model: "localmodels-library/spark-x2.6-4b",
      pool: "gpu:0",
      quant: "Q8_0",
      state: "loaded",
    });
    const win5060 = labView({
      computer: {
        ...labView().computer,
        host: {
          arch: "x86_64",
          disk_free_bytes: gb(250),
          engine_label: "llama.cpp + PolyStrata",
          gpus: [
            {
              free_bytes: gb(7.2),
              index: 0,
              name: "NVIDIA GeForce RTX 5060",
              total_bytes: gb(8),
              uuid: "GPU-5060",
            },
          ],
          os_label: "Windows 11",
          platform: "windows",
          ram_total_bytes: gb(32),
        },
      },
      models: [
        modelView(q4TooBig),
        modelView(q3DriverBlocked),
        modelView(loadedSpark, ["Another Me"]),
      ],
      pools: [gpuPool(0, 8)],
    });

    const fixture = setup([win5060]);
    await renderPage(fixture);
    await findModels();

    const spotlight = spotlightRegion();
    expect(spotlight).toHaveTextContent("Inkling 2 Mini");
    // The variant this GPU could hold is featured, not the larger Q4.
    expect(within(spotlight).getByRole("article")).toHaveTextContent(
      "8 GBMemory",
    );
    expect(
      within(spotlight).queryByRole("button", { name: /^Download/u }),
    ).toBeNull();

    // The info icon carries the engine-scoped driver guidance.
    expect(infoOf("Inkling 2 Mini")).toEqual({
      text: "PolyStrata requires NVIDIA driver 580+ (CUDA 13.0). Your driver supports CUDA 12.8 — only the graphics driver needs an update, not CUDA Toolkit.",
      tone: "warning",
    });
    fireEvent.click(
      within(spotlight).getByRole("button", {
        name: "Inkling 2 Mini",
      }),
    );
    expect(
      within(spotlight).queryByRole("button", { name: /Update.*driver/u }),
    ).toBeNull();
  });

  it("shows post-reboot driver completion banner with direct model download and dismisses cleanly", async () => {
    const clearInstallState = vi.fn(async () => {});
    const previousDesktop = (window as { lingerDesktop?: unknown })
      .lingerDesktop;
    (window as { lingerDesktop?: unknown }).lingerDesktop = {
      computer: {
        enroll: vi.fn(),
        getStatus: vi.fn(async () => ({
          activeOperations: 0,
          bridge: "connected",
          computerId: "computer-lab",
          preventSleep: false,
          runtime: "ready",
        })),
        onStatus: vi.fn(() => () => {}),
        unenroll: vi.fn(),
      },
      driverUpdate: {
        clearInstallState,
        getCapabilities: vi.fn(async () => ({
          directInstallSupported: true,
          nvidiaApp: "nvidia_app",
          platform: "win32",
        })),
        getInstallState: vi.fn(async () => ({
          phase: "completed",
          resumeModelId: "inkling-2-mini-q3-poly:UD-Q3_K_XL",
          version: "621.24",
        })),
        onInstallState: vi.fn(() => () => {}),
        openGuide: vi.fn(),
        openNvidiaApp: vi.fn(),
        openOfficialDownload: vi.fn(),
        startInstall: vi.fn(),
      },
      platform: "win32",
      version: "0.16.20",
    };

    try {
      const unlockedInkling = localModel({
        availability: { downloadable: true },
        engine: "polystrata",
        engine_label: "PolyStrata 0.2.19-poly.1",
        fit: "gpu",
        id: "inkling-2-mini-q3-poly:UD-Q3_K_XL",
        memory_bytes: gb(8),
        name: "Inkling 2 Mini (UD-Q3_K_XL)",
        pool: "gpu:0",
        quant: "UD-Q3_K_XL",
        recommended: true,
        state: "absent",
      });
      const fixture = setup([
        labView({
          models: [modelView(unlockedInkling)],
          pools: [gpuPool(0, 8)],
        }),
      ]);
      await renderPage(fixture);
      await findModels();

      const banner = await screen.findByRole("complementary", {
        name: "NVIDIA driver update status",
      });
      expect(banner).toHaveTextContent("NVIDIA driver 621.24 is ready");
      expect(banner).toHaveTextContent(
        "Your local models have been rechecked — Inkling 2 Mini (UD-Q3_K_XL) is ready to download.",
      );

      fireEvent.click(
        within(banner).getByRole("button", {
          name: "Download Inkling 2 Mini (UD-Q3_K_XL)",
        }),
      );
      await waitFor(() => expect(clearInstallState).toHaveBeenCalledOnce());
      await waitFor(() =>
        expect(fixture.actions).toContainEqual({
          body: { action: "download" },
          computerId: "computer-lab",
          modelId: "inkling-2-mini-q3-poly:UD-Q3_K_XL",
        }),
      );
    } finally {
      if (previousDesktop === undefined) {
        delete (window as { lingerDesktop?: unknown }).lingerDesktop;
      } else {
        (window as { lingerDesktop?: unknown }).lingerDesktop = previousDesktop;
      }
    }
  });

  it("keeps downloadable and disk-short models in full color in the Market and dims only models this computer cannot hold", async () => {
    const constrainedPool = {
      ...memoryPool("unified", 14.5),
      used_bytes: gb(11.9),
    };
    const bigModel = localModel({
      download_bytes: gb(6.2),
      fit: "unified",
      id: "ornith-9b:Q4_K_M",
      memory_bytes: gb(10.4),
      name: "Ornith 1.5 9B",
      pool: "unified",
    });
    const smallModel = localModel({
      download_bytes: gb(1.4),
      fit: "unified",
      id: "ling-tiny:Q4_K_M",
      memory_bytes: gb(2.0),
      name: "Ling 3.0 tiny",
      pool: "unified",
    });
    const unavailableModel = localModel({
      availability: {
        downloadable: false,
        reason: {
          code: "MEMORY_INSUFFICIENT",
          have_bytes: gb(14.5),
          need_bytes: gb(21.8),
        },
      },
      download_bytes: gb(16.2),
      family: "qwen",
      fit: "none",
      id: "qwen3.8-27b:UD-IQ3_S",
      memory_bytes: gb(21.8),
      name: "Qwen3.8 27B",
      pool: undefined,
    });
    // Freeing disk space would let this one download, so it stays in the Market.
    const diskShortModel = localModel({
      availability: {
        downloadable: false,
        reason: {
          code: "DISK_INSUFFICIENT",
          have_bytes: gb(3),
          need_bytes: gb(6.2),
        },
      },
      download_bytes: gb(6.2),
      fit: "unified",
      id: "spark-x2.6-4b:Q4_K_M",
      memory_bytes: gb(4),
      name: "Spark-X2.6 4B",
      pool: "unified",
    });
    await renderPage(
      setup([
        macView({
          models: [
            modelView(bigModel),
            modelView(smallModel),
            modelView(unavailableModel),
            modelView(diskShortModel),
          ],
          pools: [constrainedPool],
        }),
      ]),
    );
    await findModels();

    expect(statuses()).toEqual([
      "Ornith 1.5 9B",
      "Ling 3.0 tiny",
      "Spark-X2.6 4B: Not enough disk space",
    ]);
    const bigCard = card("Ornith 1.5 9B");
    // Memory that other apps hold right now does not stop a download.
    expect(
      within(bigCard).getByRole("button", { name: "Download Ornith 1.5 9B" }),
    ).toBeEnabled();
    expect(
      within(bigCard).getByRole("button", { name: "Ornith 1.5 9B" }),
    ).not.toHaveClass("opacity-55");
    expect(bigCard.querySelector("img")).not.toHaveClass("grayscale");

    const smallCard = card("Ling 3.0 tiny");
    expect(
      within(smallCard).queryByText(/Needs .* free/u),
    ).not.toBeInTheDocument();
    expect(
      within(smallCard).getByRole("button", { name: "Ling 3.0 tiny" }),
    ).not.toHaveClass("opacity-55");
    expect(smallCard.querySelector("img")).not.toHaveClass("grayscale");

    const diskCard = card("Spark-X2.6 4B");
    expect(diskCard).toHaveAttribute("data-status", "unavailable");
    expect(
      within(diskCard).getByRole("button", { name: "Spark-X2.6 4B" }),
    ).not.toHaveClass("opacity-55");
    expect(
      within(diskCard).queryByRole("button", { name: /^Download/u }),
    ).toBeNull();
    expect(infoOf("Spark-X2.6 4B").tone).toBe("danger");
    expect(diskCard.querySelector("[data-issue]")).toHaveClass(
      "text-app-danger",
    );

    openBlocked();
    const blockedCard = card("Qwen3.8 27B");
    expect(
      within(blockedCard).getByRole("button", { name: "Qwen3.8 27B" }),
    ).toHaveClass("opacity-55");
    expect(blockedCard.querySelector("img")).toHaveClass("grayscale");

    fireEvent.click(
      within(bigCard).getByRole("button", { name: "Ornith 1.5 9B" }),
    );
    const details = screen.getByRole("region", {
      name: "Ornith 1.5 9B details",
    });
    expect(details).not.toHaveTextContent("Close memory-heavy apps");
    expect(details).toHaveTextContent("10.4 GBMemory");
  });

  it("shows no model folder or file path, even to the owner on the local Desktop", async () => {
    const modelsDir =
      "C:\\Users\\Alice\\.simplexai\\runtime\\localmodels\\models\\models";
    const primaryPath = `${modelsDir}\\Qwen3-Coder-30B-Q4_K_M.gguf`;
    const mmprojPath = `${modelsDir}\\assets\\mmproj-Qwen3-Coder.gguf`;
    const openFolder = vi.fn(async () => ({ ok: true as const }));
    const revealPath = vi.fn(async () => ({ ok: true as const }));
    (window as { lingerDesktop?: unknown }).lingerDesktop = {
      computer: {
        getStatus: vi.fn(async () => ({
          activeOperations: 0,
          bridge: "online",
          computerId: "computer-lab",
          preventSleep: false,
          runtime: "ready",
        })),
        onStatus: vi.fn(() => () => {}),
      },
      localModelsStorage: { openFolder, revealPath },
      platform: "win32",
    };

    const base = labView();
    const withStorage = labView({
      computer: {
        ...base.computer,
        host: {
          ...base.computer.host!,
          models_dir: modelsDir,
          models_dir_exists: true,
        },
      },
      models: base.models.map((item) =>
        item.model.id === "qwen3-coder-30b:Q4_K_M"
          ? {
              ...item,
              model: {
                ...item.model,
                storage: {
                  dedicated_dir: false,
                  dir: modelsDir,
                  disk_bytes: gb(19.2),
                  files: [
                    {
                      path: primaryPath,
                      present: true,
                      role: "weights",
                      shared: false,
                      size_bytes: gb(18.6),
                    },
                    {
                      path: mmprojPath,
                      present: true,
                      role: "mmproj",
                      shared: true,
                      size_bytes: gb(0.6),
                    },
                  ],
                  files_present: true,
                  primary_path: primaryPath,
                },
              },
            }
          : item,
      ),
    });

    await renderPage(setup([withStorage]));
    await findModels();

    expect(screen.queryByText("Model storage")).toBeNull();
    expect(
      screen.queryByRole("button", { name: "Open in File Explorer" }),
    ).toBeNull();
    expect(screen.queryByText(modelsDir)).toBeNull();

    // Expanded model facts count On disk from storage and show no file path.
    fireEvent.click(screen.getByRole("button", { name: "Qwen3 Coder 30B" }));
    const details = screen.getByRole("region", {
      name: "Qwen3 Coder 30B details",
    });
    expect(details).toHaveTextContent("19.2 GB");
    expect(within(details).queryByText(primaryPath)).toBeNull();
    expect(openFolder).not.toHaveBeenCalled();
  });

  it("explains memory pressure, then degradation, on the info icon without a pill", async () => {
    const model = localModel({
      degraded: true,
      degradation_reason: "reduced_context",
      effective_posture: { context_tokens: 32_768, slots: 1 },
      fit: "unified",
      id: "qwen3-8b:Q4_K_M",
      memory_bytes: gb(8),
      memory_pressure_warning: {
        budget_bytes: gb(12),
        free_bytes: gb(1.5),
        level: "soft",
        pool: "unified",
      },
      minimum_memory_bytes: gb(5),
      name: "Qwen3 8B",
      pool: "unified",
      requested_posture: { context_tokens: 65_536, slots: 2 },
      state: "loaded",
    });
    const fixture = setup([
      macView({
        models: [modelView(model)],
        pools: [
          memoryPool("unified", 16, [
            { gb: 8, id: model.id, name: model.name },
          ]),
        ],
      }),
    ]);
    await renderPage(fixture);
    await findModels();

    const row = card("Qwen3 8B");
    // The info icon explains it; the row carries no posture pill.
    expect(within(row).queryByText(/Low-memory mode/u)).toBeNull();
    expect(infoOf("Qwen3 8B")).toEqual({
      text: "Running under tight memory — closing unused apps improves responsiveness.",
      tone: "warning",
    });

    cleanup();
    const { memory_pressure_warning: _pressure, ...relaxed } = model;
    await renderPage(
      setup([
        macView({
          models: [modelView(relaxed)],
          pools: [
            memoryPool("unified", 16, [
              { gb: 8, id: model.id, name: model.name },
            ]),
          ],
        }),
      ]),
    );
    await findModels();
    expect(infoOf("Qwen3 8B")).toEqual({
      text: "Running in low-memory mode (1 slot · 32K instead of 2 slots · 64K) to fit current memory.",
      tone: "info",
    });
  });

  it("explains a LOAD_NO_ROOM shortfall on the info icon and leaves Start anyway off the row", async () => {
    const forceable = localModel({
      error: {
        can_force: true,
        code: "LOAD_NO_ROOM",
        free_bytes: gb(6),
        need_bytes: gb(10),
        pool: "unified",
        shortfall_bytes: gb(4),
      },
      fit: "unified",
      id: "forceable:Q4",
      memory_bytes: gb(10),
      minimum_memory_bytes: gb(10),
      name: "Forceable 14B",
      pool: "unified",
      state: "failed",
    });
    const unforceable = localModel({
      error: {
        can_force: false,
        code: "LOAD_NO_ROOM",
        free_bytes: gb(2),
        need_bytes: gb(10),
        pool: "gpu:0",
        shortfall_bytes: gb(8),
      },
      fit: "gpu",
      id: "unforceable:Q4",
      memory_bytes: gb(10),
      minimum_memory_bytes: gb(10),
      name: "Unforceable 14B",
      pool: "gpu:0",
      state: "failed",
    });
    const fixture = setup([
      macView({
        models: [modelView(forceable), modelView(unforceable)],
        pools: [{ ...memoryPool("unified", 16), used_bytes: gb(10) }],
      }),
    ]);
    await renderPage(fixture);
    await findModels();

    expect(statusOf("Forceable 14B")).toBe("Failed to start");
    expect(infoOf("Forceable 14B")).toEqual({
      text: "Needs 4 GB more free memory (6 GB free, 10 GB minimum required).",
      tone: "danger",
    });
    for (const name of ["Forceable 14B", "Unforceable 14B"]) {
      expect(
        within(card(name)).queryByRole("button", { name: /anyway/u }),
      ).toBeNull();
      expect(
        within(card(name)).getByRole("button", { name: `Retry ${name}` }),
      ).toBeEnabled();
    }
    expect(fixture.actions).toEqual([]);
  });

  it("lets elastic models load when minimum_memory_bytes fits and offers Start anyway in Make Room", async () => {
    const elastic = localModel({
      fit: "unified",
      id: "elastic:Q4",
      memory_bytes: gb(14),
      minimum_memory_bytes: gb(6),
      name: "Elastic 14B",
      pool: "unified",
      state: "idle",
    });
    const tight = localModel({
      fit: "unified",
      id: "tight:Q4",
      memory_bytes: gb(14),
      minimum_memory_bytes: gb(10),
      name: "Tight 14B",
      pool: "unified",
      state: "idle",
    });
    const fixture = setup([
      macView({
        models: [modelView(elastic), modelView(tight)],
        // 8 GB free out of 16 GB unified memory: fits elastic (6 GB min), short for tight (10 GB min).
        pools: [{ ...memoryPool("unified", 16), used_bytes: gb(8) }],
      }),
    ]);
    await renderPage(fixture);
    await findModels();

    // Elastic model loads directly without Make Room modal.
    fireEvent.click(screen.getByRole("button", { name: "Start Elastic 14B" }));
    await waitFor(() =>
      expect(fixture.actions).toContainEqual({
        body: { action: "load" },
        computerId: "computer-mac",
        modelId: "elastic:Q4",
      }),
    );
    expect(screen.queryByRole("dialog")).toBeNull();

    // Tight model opens Make Room with the exact shortfall and a Start anyway escape hatch.
    fireEvent.click(screen.getByRole("button", { name: "Start Tight 14B" }));
    const dialog = screen.getByRole("dialog", { name: "Not enough memory" });
    expect(dialog).toHaveTextContent(
      "Tight 14B needs 10 GB; 8 GB is free. Close some apps and try again. Starting anyway may slow the computer down.",
    );
    fireEvent.click(
      within(dialog).getByRole("button", { name: "Start anyway" }),
    );
    await waitFor(() =>
      expect(fixture.actions).toContainEqual({
        body: { action: "load", force: true },
        computerId: "computer-mac",
        modelId: "tight:Q4",
      }),
    );
  });

  it("hides Start anyway in Make Room for legacy Computers without admission-v2 metadata", async () => {
    const legacy = localModel({
      fit: "unified",
      id: "legacy:Q4",
      memory_bytes: gb(10),
      name: "Legacy 14B",
      pool: "unified",
      state: "idle",
    });
    const fixture = setup([
      macView({
        models: [modelView(legacy)],
        pools: [{ ...memoryPool("unified", 16), used_bytes: gb(8) }],
      }),
    ]);
    await renderPage(fixture);
    await findModels();

    fireEvent.click(screen.getByRole("button", { name: "Start Legacy 14B" }));
    const dialog = screen.getByRole("dialog", { name: "Not enough memory" });
    expect(dialog).not.toHaveTextContent("Starting anyway");
    expect(
      within(dialog).queryByRole("button", { name: "Start anyway" }),
    ).toBeNull();
  });

  it("prewarms bundled Pi only for active local/BYOK sources or explicit Pi actions on the local Desktop computer, never for Subscription or remote computers", async () => {
    const installDesktopBridge = (options: {
      computerId: string;
      prewarm?: ReturnType<typeof vi.fn>;
    }) => {
      (window as { lingerDesktop?: unknown }).lingerDesktop = {
        computer: {
          enroll: vi.fn(),
          getStatus: vi.fn(async () => ({
            activeOperations: 0,
            bridge: "connected",
            computerId: options.computerId,
            preventSleep: false,
            runtime: "ready",
          })),
          onStatus: vi.fn(() => () => {}),
          unenroll: vi.fn(),
        },
        ...(options.prewarm ? { piRuntime: { prewarm: options.prewarm } } : {}),
        platform: "win32",
        version: "0.17.0",
      };
    };

    const withSourceMode = (
      fixture: Fixture,
      mode: "local" | "byok" | "subscription",
    ) => {
      fixture.runtime.server
        .on("GET", modelSourcePath, ({ params }) =>
          Response.json({
            computer_id: params.computerId,
            online: true,
            status: {
              byok:
                mode === "byok"
                  ? {
                      base_url: "https://api.example.com",
                      configured: true,
                      endpoint: "/chat/completions",
                      has_api_key: true,
                      key_saved: true,
                      model_id: "gpt-4.1",
                      path: "/v1",
                      protocol: "openai-chat",
                    }
                  : { configured: false, key_saved: false },
              mode,
              runtime: mode === "subscription" ? "codex" : "pi",
            },
            viewer_is_owner: true,
          }),
        )
        .on("POST", modelSourcePath, ({ params }) =>
          Response.json({
            computer_id: params.computerId,
            online: true,
            status: {
              byok: { configured: false, key_saved: false },
              mode: "local",
              runtime: "pi",
            },
            viewer_is_owner: true,
          }),
        );
    };

    // 1. Subscription (Codex/Claude) opening Settings › Models or running
    //    non-adoptive actions (Recheck memory) never prewarms Pi.
    const subscriptionPrewarm = vi.fn(async () => {});
    installDesktopBridge({
      computerId: "computer-lab",
      prewarm: subscriptionPrewarm,
    });
    const subFixture = setup([labView()]);
    withSourceMode(subFixture, "subscription");
    await renderPage(subFixture);
    await findModels();
    expect(subscriptionPrewarm).not.toHaveBeenCalled();

    // Returning to Local model, unloading a model, or rechecking memory still
    // never prewarms Pi.
    fireEvent.click(screen.getByRole("tab", { name: "Local model" }));
    fireEvent.click(
      within(card("Qwen3 Coder 30B")).getByRole("button", {
        name: "Stop Qwen3 Coder 30B",
      }),
    );
    fireEvent.click(screen.getByRole("button", { name: "Recheck memory" }));
    await waitFor(() => expect(subFixture.refreshes.length).toBeGreaterThan(0));
    expect(subscriptionPrewarm).not.toHaveBeenCalled();

    // Explicitly clicking the BYOK tab prewarms Pi once with "byok".
    fireEvent.click(screen.getByRole("tab", { name: "BYOK" }));
    await waitFor(() =>
      expect(subscriptionPrewarm).toHaveBeenCalledExactlyOnceWith("byok"),
    );
    cleanup();

    // 2. Subscription user explicitly downloading a local model prewarms Pi once with "local".
    const downloadPrewarm = vi.fn(async () => {});
    installDesktopBridge({
      computerId: "computer-lab",
      prewarm: downloadPrewarm,
    });
    const downloadFixture = setup([labView()]);
    withSourceMode(downloadFixture, "subscription");
    await renderPage(downloadFixture);
    await findModels();
    expect(downloadPrewarm).not.toHaveBeenCalled();
    fireEvent.click(
      screen.getByRole("button", { name: "Download GPT-OSS 20B" }),
    );
    await waitFor(() =>
      expect(downloadPrewarm).toHaveBeenCalledExactlyOnceWith("local"),
    );
    cleanup();

    // 3. Subscription user explicitly loading an idle local model prewarms Pi once with "local".
    const loadPrewarm = vi.fn(async () => {});
    installDesktopBridge({
      computerId: "computer-mac",
      prewarm: loadPrewarm,
    });
    const idleModel = localModel({
      fit: "unified",
      id: "ready-local:Q4",
      memory_bytes: gb(6),
      name: "Ready Local 8B",
      pool: "unified",
      state: "idle",
    });
    const loadFixture = setup([
      macView({
        models: [modelView(idleModel)],
        pools: [memoryPool("unified", 16)],
      }),
    ]);
    withSourceMode(loadFixture, "subscription");
    await renderPage(loadFixture);
    await findModels();
    expect(loadPrewarm).not.toHaveBeenCalled();
    fireEvent.click(
      screen.getByRole("button", { name: "Start Ready Local 8B" }),
    );
    await waitFor(() =>
      expect(loadPrewarm).toHaveBeenCalledExactlyOnceWith("local"),
    );
    cleanup();

    // 4. Subscription user explicitly switching to an installed local model prewarms Pi once with "local".
    const switchPrewarm = vi.fn(async () => {});
    installDesktopBridge({
      computerId: "computer-lab",
      prewarm: switchPrewarm,
    });
    const switchFixture = setup([labView()]);
    withSourceMode(switchFixture, "subscription");
    await renderPage(switchFixture);
    await findModels();
    expect(switchPrewarm).not.toHaveBeenCalled();
    fireEvent.click(
      within(card("Qwen3 Coder 30B")).getByRole("button", {
        name: "Use Qwen3 Coder 30B",
      }),
    );
    await waitFor(() =>
      expect(switchPrewarm).toHaveBeenCalledExactlyOnceWith("local"),
    );
    cleanup();

    // 4. Local Desktop computer already in "local" mode prewarms once with "local".
    const localPrewarm = vi.fn(async () => {});
    installDesktopBridge({
      computerId: "computer-lab",
      prewarm: localPrewarm,
    });
    const localFixture = setup([labView()]);
    withSourceMode(localFixture, "local");
    await renderPage(localFixture);
    await waitFor(() =>
      expect(localPrewarm).toHaveBeenCalledExactlyOnceWith("local"),
    );
    fireEvent.click(screen.getByRole("tab", { name: "BYOK" }));
    expect(localPrewarm).toHaveBeenCalledTimes(1);
    cleanup();

    // 5. Local Desktop computer already in "byok" mode prewarms once with "byok".
    const byokPrewarm = vi.fn(async () => {});
    installDesktopBridge({
      computerId: "computer-lab",
      prewarm: byokPrewarm,
    });
    const byokFixture = setup([labView()]);
    withSourceMode(byokFixture, "byok");
    await renderPage(byokFixture);
    await waitFor(() =>
      expect(byokPrewarm).toHaveBeenCalledExactlyOnceWith("byok"),
    );
    cleanup();

    // 6. Remote computer (isLocalDesktop === false) never triggers prewarm even on BYOK or Download.
    const remotePrewarm = vi.fn(async () => {});
    installDesktopBridge({
      computerId: "computer-other",
      prewarm: remotePrewarm,
    });
    const remoteFixture = setup([labView()]);
    withSourceMode(remoteFixture, "local");
    await renderPage(remoteFixture);
    await findModels();
    fireEvent.click(
      screen.getByRole("button", { name: "Download GPT-OSS 20B" }),
    );
    fireEvent.click(screen.getByRole("tab", { name: "BYOK" }));
    expect(remotePrewarm).not.toHaveBeenCalled();
    cleanup();

    // 7. Older desktop shell without piRuntime renders safely without error.
    installDesktopBridge({ computerId: "computer-lab" });
    const legacyFixture = setup([labView()]);
    withSourceMode(legacyFixture, "local");
    await renderPage(legacyFixture);
    await screen.findByRole("tab", { name: "BYOK" });
  });

  it("shows Remove with detail for retired INVALID_STATE models", async () => {
    const view = labView({
      models: [
        modelView(
          localModel({
            id: "inkling-2-mini:Q4_K_M",
            name: "Inkling 2 Mini",
            quant: "Q4_K_M",
            state: "loaded",
          }),
        ),
        modelView(
          localModel({
            id: "inkling-2-mini:Q8_0",
            name: "Inkling 2 Mini",
            quant: "Q8_0",
            state: "idle",
          }),
        ),
        modelView(
          localModel({
            error: {
              code: "INVALID_STATE",
              detail: "Model is retired; remove it to free disk space.",
            },
            id: "retired-old:Q4_K_M",
            name: "Retired Old",
            quant: "Q4_K_M",
            state: "failed",
          }),
        ),
      ],
    });
    const fixture = setup([view]);
    await renderPage(fixture);
    await findModels();

    const retiredCard = card("Retired Old");
    expect(infoOf("Retired Old")).toEqual({
      text: "Model is retired; remove it to free disk space.",
      tone: "danger",
    });
    expect(
      within(retiredCard).getByRole("button", { name: "Remove Retired Old" }),
    ).toBeInTheDocument();
    expect(
      within(retiredCard).queryByRole("button", { name: "Retry Retired Old" }),
    ).toBeNull();
    // No quant tag on collapsed installed rows.
    expect(document.querySelector("[data-row-quant]")).toBeNull();
  });

  it("supports simultaneous llama.cpp and PolyStrata on Apple Silicon unified memory with plain dialogs and Use via MakeRoom", async () => {
    const inklingRepo =
      "https://huggingface.co/ThinkingMachines/Inkling-2-Mini-GGUF";
    const llamaModel = localModel({
      active_parameters: "3.4B",
      capabilities: ["vision"],
      concurrency: 2,
      context_tokens: 204_800,
      download_bytes: gb(17.2),
      engine: "llama.cpp",
      engine_label: "llama.cpp b12588 · Metal",
      fit: "unified",
      id: "inkling-2-mini:UD-Q4_K_M",
      memory_bytes: gb(26.2),
      minimum_memory_bytes: gb(20),
      name: "Inkling 2 Mini (UD-Q4_K_M)",
      parameters: "26.4B",
      pi_model: "localmodels-lib-inkling-2-mini/Inkling-2-Mini",
      pool: "unified",
      quant: "UD-Q4_K_M",
      source_url: inklingRepo,
      state: "loaded",
      vision: true,
    });
    const polyModel = localModel({
      active_parameters: "3.4B",
      capabilities: ["vision"],
      concurrency: 1,
      context_tokens: 204_800,
      download_bytes: gb(18.1),
      engine: "polystrata",
      engine_label: "PolyStrata 0.2.20-poly.9 · Metal",
      fit: "unified",
      // Defensive check: unified models must never render hybrid VRAM + RAM or System memory.
      host_ram_bytes: gb(12),
      id: "inkling-2-mini-q4-poly:UD-Q4_K_XL",
      memory_bytes: gb(26.2),
      minimum_memory_bytes: gb(20),
      name: "Inkling 2 Mini (UD-Q4_K_XL) · PolyStrata",
      parameters: "26.4B",
      pi_model: "localmodels-lib-inkling-2-mini-q4-poly/Inkling-2-Mini",
      pool: "unified",
      quant: "UD-Q4_K_XL",
      source_url: inklingRepo,
      state: "idle",
      vision: true,
    });
    const initialMac = macView({
      models: [modelView(llamaModel, ["Another Me"]), modelView(polyModel)],
      pools: [
        {
          holders: [
            {
              bytes: gb(26.2),
              id: llamaModel.id,
              kind: "model",
              name: llamaModel.name,
            },
          ],
          id: "unified",
          kind: "unified",
          total_bytes: gb(36),
          used_bytes: gb(26.2),
        },
      ],
    });
    const fixture = setup([initialMac]);
    const switches: unknown[] = [];
    fixture.runtime.server.on("GET", modelSourcePath, () => ({
      computer_id: "computer-mac",
      online: true,
      status: {
        direct_pi: true,
        mode: "local",
        runtime: "pi",
        runtime_model: llamaModel.pi_model,
      },
      viewer_is_owner: true,
    }));
    fixture.runtime.server.on("POST", modelSourcePath, ({ body }) => {
      switches.push(body);
      return Response.json({
        computer_id: "computer-mac",
        online: true,
        status: {
          direct_pi: true,
          mode: "local",
          runtime: "pi",
          runtime_model: polyModel.pi_model,
        },
        viewer_is_owner: true,
      });
    });

    await renderPage(fixture);
    await findModels();

    // Both installed variants stay visible as their own cards, without row
    // engine or quant pills.
    const allCards = cards();
    expect(allCards).toHaveLength(2);
    const [llamaCard, polyCard] = allCards as [HTMLElement, HTMLElement];
    expect(llamaCard).toHaveAttribute("data-status", "loaded");
    expect(polyCard).toHaveAttribute("data-status", "idle");
    expect(document.querySelector("[data-row-quant]")).toBeNull();
    expect(within(llamaCard).queryByText("llama.cpp")).toBeNull();
    expect(within(polyCard).queryByText("PolyStrata")).toBeNull();

    // Unified-memory PolyStrata details never show VRAM + RAM.
    fireEvent.click(
      within(polyCard).getByRole("button", { name: "Inkling 2 Mini" }),
    );
    expect(polyCard).not.toHaveTextContent("VRAM + RAM");

    // Dialogs name the model without an engine badge or suffix.
    fireEvent.click(
      within(polyCard).getByRole("button", { name: "Remove from computer" }),
    );
    const removeDialog = screen.getByRole("dialog", {
      name: "Remove Inkling 2 Mini?",
    });
    expect(removeDialog).not.toHaveTextContent("PolyStrata");
    fireEvent.click(
      within(removeDialog).getByRole("button", { name: "Cancel" }),
    );

    fireEvent.click(
      within(llamaCard).getByRole("button", {
        name: "Stop Inkling 2 Mini (UD-Q4_K_M)",
      }),
    );
    const unloadDialog = screen.getByRole("dialog", {
      name: "Stop Inkling 2 Mini?",
    });
    expect(unloadDialog).not.toHaveTextContent("llama.cpp");
    fireEvent.click(
      within(unloadDialog).getByRole("button", { name: "Cancel" }),
    );

    // Clicking Use on idle PolyStrata when llama.cpp fills unified memory opens MakeRoomDialog instead of failing.
    fireEvent.click(
      within(polyCard).getByRole("button", {
        name: "Use Inkling 2 Mini (UD-Q4_K_XL) · PolyStrata",
      }),
    );
    const makeRoomDialog = screen.getByRole("dialog", {
      name: "Free up memory for Inkling 2 Mini?",
    });
    expect(makeRoomDialog).toHaveTextContent(
      "This stops Inkling 2 Mini (26.2 GB). Agents will use Inkling 2 Mini once it starts.",
    );
    expect(makeRoomDialog).not.toHaveTextContent("PolyStrata");
    expect(makeRoomDialog).not.toHaveTextContent("llama.cpp");
    expect(switches).toEqual([]);

    fireEvent.click(
      within(makeRoomDialog).getByRole("button", { name: "Stop and start" }),
    );
    await waitFor(() =>
      expect(fixture.actions).toEqual([
        {
          body: {
            action: "load",
            unload_first: [llamaModel.id],
          },
          computerId: "computer-mac",
          modelId: polyModel.id,
        },
      ]),
    );

    // Once PolyStrata finishes loading, the model source switches automatically.
    publishSnapshot(
      fixture,
      macView({
        models: [
          modelView({ ...llamaModel, state: "idle" }),
          modelView({ ...polyModel, state: "loaded" }),
        ],
        observed_at: "2026-11-13T10:10:00.000Z",
        pools: [
          {
            holders: [
              {
                bytes: gb(26.2),
                id: polyModel.id,
                kind: "model",
                name: polyModel.name,
              },
            ],
            id: "unified",
            kind: "unified",
            total_bytes: gb(36),
            used_bytes: gb(26.2),
          },
        ],
      }),
    );

    await waitFor(() =>
      expect(switches).toEqual([
        { local_model_id: polyModel.id, mode: "local" },
      ]),
    );

    // Loaded unified PolyStrata never renders VRAM + RAM even with host_ram_bytes.
    const reloadedPolyCard = cards().find(
      (item) =>
        within(item).queryByRole("button", {
          name: "Stop Inkling 2 Mini (UD-Q4_K_XL) · PolyStrata",
        }) !== null,
    )!;
    // The row says only the model's own state; the Agents' model offers no Use.
    expect(
      reloadedPolyCard.querySelector("[data-status-line]"),
    ).toHaveTextContent("Running");
    expect(
      within(reloadedPolyCard).queryByRole("button", { name: /^Use /u }),
    ).toBeNull();
    expect(reloadedPolyCard).not.toHaveTextContent("VRAM");
  });

  it("keeps failed split-out cards visible and clears stale pendingSwitch on a later manual Switch", async () => {
    const inklingRepo =
      "https://huggingface.co/ThinkingMachines/Inkling-2-Mini-GGUF";
    const llamaModel = localModel({
      download_bytes: gb(17.2),
      engine: "llama.cpp",
      engine_label: "llama.cpp b12588 · Metal",
      fit: "unified",
      id: "inkling-2-mini:UD-Q4_K_M",
      memory_bytes: gb(20),
      name: "Inkling 2 Mini (UD-Q4_K_M)",
      pi_model: "localmodels-lib-inkling-2-mini/Inkling-2-Mini",
      pool: "unified",
      quant: "UD-Q4_K_M",
      source_url: inklingRepo,
      state: "loaded",
    });
    const polyFailedModel = localModel({
      download_bytes: gb(18.1),
      engine: "polystrata",
      engine_label: "PolyStrata 0.2.20-poly.9 · Metal",
      error: { code: "LOAD_NO_ROOM", detail: "need 26.2 GB" },
      fit: "unified",
      id: "inkling-2-mini-q4-poly:UD-Q4_K_XL",
      memory_bytes: gb(26.2),
      name: "Inkling 2 Mini (UD-Q4_K_XL)",
      pi_model: "localmodels-lib-inkling-2-mini-q4-poly/Inkling-2-Mini",
      pool: "unified",
      quant: "UD-Q4_K_XL",
      source_url: inklingRepo,
      state: "failed",
    });
    const polyIdleModel = localModel({
      download_bytes: gb(13.5),
      engine: "polystrata",
      engine_label: "PolyStrata 0.2.20-poly.9 · Metal",
      fit: "unified",
      id: "inkling-2-mini-q3-poly:UD-Q3_K_XL",
      memory_bytes: gb(20),
      name: "Inkling 2 Mini (UD-Q3_K_XL)",
      pi_model: "localmodels-lib-inkling-2-mini-q3-poly/Inkling-2-Mini",
      pool: "unified",
      quant: "UD-Q3_K_XL",
      source_url: inklingRepo,
      state: "idle",
    });
    const otherLoaded = localModel({
      download_bytes: gb(4),
      engine: "llama.cpp",
      engine_label: "llama.cpp b12588 · Metal",
      fit: "unified",
      id: "spark-4b:Q4_K_M",
      memory_bytes: gb(5),
      name: "Spark 4B (Q4_K_M)",
      pi_model: "localmodels-lib-spark-4b/Spark-4B",
      pool: "unified",
      quant: "Q4_K_M",
      state: "loaded",
    });
    const initialMac = macView({
      models: [
        modelView(llamaModel),
        modelView(polyFailedModel),
        modelView(polyIdleModel),
        modelView(otherLoaded),
      ],
      pools: [
        {
          holders: [
            {
              bytes: gb(20),
              id: llamaModel.id,
              kind: "model",
              name: llamaModel.name,
            },
            {
              bytes: gb(5),
              id: otherLoaded.id,
              kind: "model",
              name: otherLoaded.name,
            },
          ],
          id: "unified",
          kind: "unified",
          total_bytes: gb(36),
          used_bytes: gb(25),
        },
      ],
    });
    const fixture = setup([initialMac]);
    const switches: unknown[] = [];
    fixture.runtime.server.on("GET", modelSourcePath, () => ({
      computer_id: "computer-mac",
      online: true,
      status: {
        direct_pi: true,
        mode: "local",
        runtime: "pi",
        runtime_model: llamaModel.pi_model,
      },
      viewer_is_owner: true,
    }));
    fixture.runtime.server.on("POST", modelSourcePath, ({ body }) => {
      switches.push(body);
      return Response.json({
        computer_id: "computer-mac",
        online: true,
        status: {
          direct_pi: true,
          mode: "local",
          runtime: "pi",
          runtime_model: otherLoaded.pi_model,
        },
        viewer_is_owner: true,
      });
    });

    await renderPage(fixture);
    await findModels();

    const variantCard = (buttonName: string) =>
      cards().find(
        (item) =>
          within(item).queryByRole("button", { name: buttonName }) !== null,
      );
    // The split-out failed variant keeps its own card in My Models.
    const failedPolyCard = variantCard("Retry Inkling 2 Mini (UD-Q4_K_XL)");
    expect(failedPolyCard).toHaveAttribute("data-status", "failed");

    // Start Switch via MakeRoom on idle PolyStrata Q3.
    const idlePolyCard = variantCard("Use Inkling 2 Mini (UD-Q3_K_XL)")!;
    fireEvent.click(
      within(idlePolyCard).getByRole("button", {
        name: "Use Inkling 2 Mini (UD-Q3_K_XL)",
      }),
    );
    const makeRoomDialog = screen.getByRole("dialog", {
      name: "Free up memory for Inkling 2 Mini?",
    });
    fireEvent.click(
      within(makeRoomDialog).getByRole("button", { name: "Stop and start" }),
    );
    await waitFor(() => expect(fixture.actions).toHaveLength(1));

    // Before PolyStrata finishes loading, manually switch to already-loaded Spark 4B.
    fireEvent.click(
      within(card("Spark 4B")).getByRole("button", {
        name: "Use Spark 4B (Q4_K_M)",
      }),
    );
    await waitFor(() =>
      expect(switches).toEqual([
        { local_model_id: otherLoaded.id, mode: "local" },
      ]),
    );

    // When PolyStrata Q3 finishes loading later, the stale pendingSwitch must NOT overwrite Spark 4B.
    publishSnapshot(
      fixture,
      macView({
        models: [
          modelView({ ...llamaModel, state: "idle" }),
          modelView(polyFailedModel),
          modelView({ ...polyIdleModel, state: "loaded" }),
          modelView(otherLoaded),
        ],
        observed_at: "2026-11-13T10:15:00.000Z",
        pools: [
          {
            holders: [
              {
                bytes: gb(20),
                id: polyIdleModel.id,
                kind: "model",
                name: polyIdleModel.name,
              },
              {
                bytes: gb(5),
                id: otherLoaded.id,
                kind: "model",
                name: otherLoaded.name,
              },
            ],
            id: "unified",
            kind: "unified",
            total_bytes: gb(36),
            used_bytes: gb(25),
          },
        ],
      }),
    );

    await waitFor(() =>
      expect(
        variantCard("Stop Inkling 2 Mini (UD-Q3_K_XL)")?.querySelector(
          "[data-status-line]",
        ),
      ).toHaveTextContent("Running"),
    );
    expect(switches).toEqual([
      { local_model_id: otherLoaded.id, mode: "local" },
    ]);
  });

  function setupCrowdedDualEngineFixture(withModelSourceStatus: boolean) {
    const polyLoaded = localModel({
      engine: "polystrata",
      engine_label: "PolyStrata 0.2.20-poly.9 · Metal",
      fit: "unified",
      id: "inkling-2-mini-q3-poly:UD-Q3_K_XL",
      memory_bytes: gb(16.4),
      name: "Inkling 2 Mini (UD-Q3_K_XL)",
      pi_model: "localmodels-lib-inkling-2-mini-q3-poly/Inkling-2-Mini",
      pool: "unified",
      quant: "UD-Q3_K_XL",
      state: "loaded",
    });
    const llamaLoaded = localModel({
      engine: "llama.cpp",
      engine_label: "llama.cpp b12757 · Metal",
      fit: "unified",
      id: "inkling-2-mini-iq3xxs:UD-IQ3_XXS",
      memory_bytes: gb(26.5),
      name: "Inkling 2 Mini (UD-IQ3_XXS)",
      pi_model: "localmodels-lib-inkling-2-mini-iq3xxs/Inkling-2-Mini",
      pool: "unified",
      quant: "UD-IQ3_XXS",
      state: "loaded",
    });
    const availableModel = localModel({
      engine: "llama.cpp",
      engine_label: "llama.cpp b12757 · Metal",
      fit: "unified",
      id: "qwen3.8-27b:UD-Q4_K_M",
      memory_bytes: gb(16.2),
      name: "Qwen3.8 27B (UD-Q4_K_M)",
      pool: "unified",
      quant: "UD-Q4_K_M",
      state: "absent",
    });
    const fixture = setup([
      macView({
        models: [
          modelView(polyLoaded),
          modelView(llamaLoaded),
          modelView(availableModel),
        ],
      }),
    ]);
    const macComputer = fixture.runtime.seed.localComputers[0]!;
    macComputer.runtimes = [
      {
        models: [
          {
            allowed_reasoning_effort: [],
            id: polyLoaded.pi_model!,
            label: polyLoaded.name,
          },
          {
            allowed_reasoning_effort: [],
            id: llamaLoaded.pi_model!,
            label: llamaLoaded.name,
          },
        ],
        status: "ready",
        type: "pi",
      },
    ];
    const delegate = fixture.runtime.seed.tenantAgents.find(
      (agent) => agent.agent_type === "anotherme",
    )!;
    delegate.runtime = {
      model: llamaLoaded.pi_model!,
      placement: {
        computer_id: macComputer.computer_id,
        runtime_type: "pi",
        type: "local",
        workspace_grant_id: macComputer.workspace_grants[0]!.grant_id,
      },
    };
    if (withModelSourceStatus) {
      fixture.runtime.server.on("GET", modelSourcePath, ({ params }) => ({
        computer_id: params.computerId,
        online: true,
        status: {
          direct_pi: true,
          mode: "local",
          runtime: "pi",
          runtime_model: llamaLoaded.pi_model,
        },
        viewer_is_owner: true,
      }));
    }
    return fixture;
  }

  it("stacks metadata pills under a row that also offers Use", async () => {
    // With an active local model-source status on llama.cpp, PolyStrata offers
    // Use and the llama.cpp model in use says so on its status line.
    await renderPage(setupCrowdedDualEngineFixture(true));
    await findModels();

    const byButton = (name: string) =>
      cards().find(
        (card) => within(card).queryByRole("button", { name }) !== null,
      )!;
    const featuredPills = (card: HTMLElement) =>
      within(card).getByText("Featured").parentElement;
    const polySwitchCard = byButton("Use Inkling 2 Mini (UD-Q3_K_XL)");
    expect(featuredPills(polySwitchCard)).not.toHaveClass("@2xl:row-start-1");
    // The available model has no pills at all: no engine pill on rows.
    expect(card("Qwen3.8 27B").querySelector(".pl-11")).toBeNull();
  });

  it("keeps catalog v2 presentation off the row, shows the description on the info icon, and keeps the Recommended pill once loaded", async () => {
    const view = labView({
      models: [
        modelView(
          localModel({
            baseline_comparison: {
              context_delta_tokens: 0,
              download_saved_bytes: gb(5.8),
              memory_saved_bytes: gb(5.1),
              reference_quant: "UD-Q4_K_XL",
            },
            best_for_host: true,
            bits_per_weight: 3.5,
            concurrency: 2,
            context_tokens: 131_072,
            description:
              "Fast local coding and reasoning model tuned for desktop GPUs.",
            display_name: "Inkling 2 Mini",
            download_bytes: gb(10.6),
            engine: "polystrata",
            engine_display_name: "PolyStrata",
            engine_label: "PolyStrata 0.2.20-poly.9 · CUDA",
            estimated_tokens_per_second: 96,
            fit: "gpu",
            fits_now: true,
            group_id: "inkling-2-mini",
            id: "inkling-2-mini-gsq-iq3s-poly:GSQ-RCO-IQ3_S",
            memory_bytes: gb(8.9),
            name: "Inkling 2 Mini (GSQ-RCO-IQ3_S) · PolyStrata",
            offload_mode: "gpu_resident",
            pool: "gpu:0",
            publisher: "Thinking Machines",
            quant: "GSQ-RCO-IQ3_S",
            quant_fidelity: "high_fidelity_compact",
            quant_method: "gsq_rco",
            recommendation_reasons: [
              "best_quality_for_hardware",
              "polystrata_engine",
              "high_fidelity_compact_quant",
              "smaller_footprint",
            ],
            recommended: true,
            state: "absent",
            suitability_rank: 1,
          }),
        ),
        modelView(
          localModel({
            concurrency: 2,
            context_tokens: 131_072,
            display_name: "Inkling 2 Mini",
            download_bytes: gb(16.4),
            engine: "llama.cpp",
            engine_display_name: "llama.cpp",
            engine_label: "llama.cpp b12757 · CUDA",
            fit: "gpu",
            fits_now: true,
            group_id: "inkling-2-mini",
            id: "inkling-2-mini:UD-Q4_K_M",
            memory_bytes: gb(14),
            name: "Inkling 2 Mini (UD-Q4_K_M)",
            offload_mode: "gpu_resident",
            pool: "gpu:0",
            publisher: "Thinking Machines",
            quant: "UD-Q4_K_M",
            quant_fidelity: "near_lossless",
            state: "absent",
            suitability_rank: 2,
          }),
        ),
      ],
      pools: [gpuPool(0, 16), memoryPool("system", 32)],
    });

    await renderPage(setup([view]));
    await findModels();

    // The spotlight carries no recommendation strip, and the row neither
    // quant fidelity, engine pills, savings, nor a version picker.
    const spotlight = spotlightRegion();
    expect(spotlight.querySelector("[data-recommendation-strip]")).toBeNull();
    expect(spotlight).not.toHaveTextContent("Best for this computer");
    const inklingCard = card("Inkling 2 Mini");
    expect(inklingCard.querySelector("[data-quant-fidelity]")).toBeNull();
    expect(inklingCard.querySelector("[data-engine]")).toBeNull();
    expect(inklingCard).not.toHaveTextContent("Saves 5.8 GB");
    expect(within(inklingCard).queryByRole("combobox")).toBeNull();
    expect(statusOf("Inkling 2 Mini")).toBe("");

    // With nothing wrong, the info icon shows the description, which the
    // details no longer repeat.
    expect(infoOf("Inkling 2 Mini")).toEqual({
      text: "Fast local coding and reasoning model tuned for desktop GPUs.",
      tone: undefined,
    });
    fireEvent.click(
      within(inklingCard).getByRole("button", { name: "Inkling 2 Mini" }),
    );
    const details = within(inklingCard).getByRole("region");
    expect(details).not.toHaveTextContent(
      "Fast local coding and reasoning model tuned for desktop GPUs.",
    );
    expect(details).not.toHaveTextContent("GSQ-RCO-IQ3_S");
    expect(details).not.toHaveTextContent("tokens/s");

    // Once loaded, best_for_host keeps the same Recommended pill.
    cleanup();
    const loadedView = labView({
      models: [
        modelView({
          ...view.models[0]!.model,
          recommended: false,
          state: "loaded",
        }),
      ],
      pools: [gpuPool(0, 16), memoryPool("system", 32)],
    });
    await renderPage(setup([loadedView]));
    await findModels();
    const loadedCard = card("Inkling 2 Mini");
    expect(
      loadedCard.querySelector('[data-best-for-host="true"]'),
    ).toHaveTextContent(/^Recommended$/u);
  });

  it("renders the availability states: ready, memory busy, standby without room, short of disk, and too large or legacy blocked", async () => {
    const readyModel = localModel({
      availability: { downloadable: true },
      download_bytes: gb(3.3),
      fit: "gpu",
      id: "gemma3-4b:Q4_K_M",
      memory_bytes: gb(4.1),
      name: "Gemma 3 4B",
      pool: "gpu:0",
      recommended: true,
      state: "absent",
    });
    // Memory in use right now: still a plain download.
    const memoryBusyModel = localModel({
      availability: {
        downloadable: true,
        reason: {
          code: "MEMORY_INSUFFICIENT",
          have_bytes: gb(3),
          memory_kind: "vram",
          need_bytes: gb(6),
        },
      },
      download_bytes: gb(4.6),
      fit: "gpu",
      id: "qwen3-8b:Q4_K_M",
      memory_bytes: gb(6),
      name: "Qwen3 8B",
      pool: "gpu:0",
      state: "absent",
    });
    // Larger than this computer could ever hold, though the Computer would download it.
    const tooLargeModel = localModel({
      availability: {
        downloadable: true,
        reason: {
          code: "MEMORY_INSUFFICIENT",
          have_bytes: gb(8),
          memory_kind: "vram",
          need_bytes: gb(21.4),
        },
      },
      download_bytes: gb(18.6),
      fit: "none",
      id: "qwen3-coder-30b:Q4_K_M",
      memory_bytes: gb(21.4),
      name: "Qwen3 Coder 30B",
      pool: undefined,
      state: "absent",
    });
    const standbyNoRoomModel = localModel({
      availability: {
        downloadable: true,
        reason: {
          code: "MEMORY_INSUFFICIENT",
          have_bytes: gb(8),
          memory_kind: "vram",
          need_bytes: gb(18.6),
        },
      },
      download_bytes: gb(14.2),
      fit: "none",
      id: "qwen3.8-27b:UD-IQ3_S",
      memory_bytes: gb(18.6),
      name: "Qwen3.8 27B",
      note: { code: "NO_ROOM_TO_LOAD" },
      pi_model: "localmodels-library/qwen3.8-27b",
      pool: undefined,
      state: "idle",
    });
    const diskBlockedModel = localModel({
      availability: {
        downloadable: false,
        reason: {
          code: "DISK_INSUFFICIENT",
          have_bytes: gb(22),
          need_bytes: gb(48),
        },
      },
      download_bytes: gb(42.5),
      fit: "system",
      id: "llama3.3-70b:Q4_K_M",
      memory_bytes: gb(20),
      name: "Llama 3.3 70B",
      pool: "system",
      state: "absent",
    });
    // Legacy <= dev111 backend returning downloadable: false for MEMORY_INSUFFICIENT.
    const legacyMemoryBlocked = localModel({
      availability: {
        downloadable: false,
        reason: {
          code: "MEMORY_INSUFFICIENT",
          have_bytes: gb(8),
          memory_kind: "vram",
          need_bytes: gb(72),
        },
      },
      download_bytes: gb(68),
      fit: "none",
      id: "mistral-large-123b:Q4_K_M",
      memory_bytes: gb(72),
      name: "Mistral Large 123B",
      pool: undefined,
      state: "absent",
    });

    const fixture = setup([
      labView({
        models: [
          modelView(standbyNoRoomModel),
          modelView(readyModel),
          modelView(memoryBusyModel),
          modelView(tooLargeModel),
          modelView(diskBlockedModel),
          modelView(legacyMemoryBlocked),
        ],
        pools: [gpuPool(0, 8), memoryPool("system", 25.6)],
      }),
    ]);
    fixture.runtime.server.on("GET", modelSourcePath, ({ params }) =>
      Response.json({
        computer_id: params.computerId,
        online: true,
        status: { direct_pi: true, mode: "local", runtime: "pi" },
        viewer_is_owner: true,
      }),
    );

    await renderPage(fixture);
    await findModels();

    expect(statuses()).toEqual([
      "Qwen3.8 27B: Not enough memory",
      "Gemma 3 4B",
      "Qwen3 8B",
      "Llama 3.3 70B: Not enough disk space",
    ]);

    // 1. Ready model: the recommended one gets the primary Download.
    const readyCard = card("Gemma 3 4B");
    expect(readyCard).toHaveAttribute("data-availability", "ready");
    expect(readyCard).toHaveAttribute("data-status", "available");
    expect(
      within(readyCard).getByRole("button", { name: "Download Gemma 3 4B" }),
    ).toHaveClass("bg-primary");

    // 2. Memory busy right now: an ordinary, subtle Download.
    const busyCard = card("Qwen3 8B");
    expect(busyCard).toHaveAttribute("data-availability", "ready");
    const busyDownload = within(busyCard).getByRole("button", {
      name: "Download Qwen3 8B",
    });
    expect(busyDownload).toHaveTextContent("Download");
    expect(busyDownload).not.toHaveClass("bg-primary");
    fireEvent.click(busyDownload);
    await waitFor(() =>
      expect(fixture.actions).toContainEqual({
        body: { action: "download" },
        computerId: "computer-lab",
        modelId: "qwen3-8b:Q4_K_M",
      }),
    );
    await waitFor(() =>
      expect(card("Qwen3 8B")).toHaveAttribute("data-status", "downloading"),
    );

    // 3. Installed standby without room: one short label, the shortfall on
    // the info icon, a Start action, no Switch, and Remove in details.
    const standbyCard = card("Qwen3.8 27B");
    expect(standbyCard).toHaveAttribute("data-availability", "standby_no_room");
    expect(standbyCard).toHaveAttribute("data-status", "idle");
    expect(infoOf("Qwen3.8 27B")).toEqual({
      text: "Downloaded and not running — needs 18.6 GB of GPU memory (VRAM), 8 GB available. Free VRAM, then click Start.",
      tone: "warning",
    });
    expect(
      within(standbyCard).queryByRole("button", {
        name: "Use Qwen3.8 27B",
      }),
    ).toBeNull();
    expect(
      within(standbyCard).getByRole("button", { name: "Start Qwen3.8 27B" }),
    ).toBeEnabled();
    fireEvent.click(
      within(standbyCard).getByRole("button", { name: "Qwen3.8 27B" }),
    );
    expect(
      within(
        screen.getByRole("region", { name: "Qwen3.8 27B details" }),
      ).getByRole("button", { name: "Remove from computer" }),
    ).toBeEnabled();

    // 4. Short of disk: stays in the Market at full color, without Download.
    const diskCard = card("Llama 3.3 70B");
    expect(diskCard).toHaveAttribute("data-availability", "blocked");
    expect(
      within(diskCard).getByRole("button", { name: "Llama 3.3 70B" }),
    ).not.toHaveClass("opacity-55");
    expect(
      within(diskCard).queryByRole("button", { name: /^Download/u }),
    ).toBeNull();

    // 5. Too large, even if the Computer would download it, and the legacy
    // dev111 memory block: dimmed in the collapsed list, no status, no action.
    expect(
      screen.getByRole("button", {
        name: "Not available on this computer (2)",
      }),
    ).toHaveAttribute("aria-expanded", "false");
    openBlocked();
    for (const blockedName of ["Qwen3 Coder 30B", "Mistral Large 123B"]) {
      const blockedCard = card(blockedName);
      expect(blockedCard).toHaveAttribute("data-availability", "blocked");
      expect(blockedCard).toHaveAttribute("data-status", "unavailable");
      expect(blockedCard.querySelector("[data-status-line]")).toBeNull();
      expect(
        within(blockedCard).getByRole("button", { name: blockedName }),
      ).toHaveClass("opacity-55");
      expect(
        within(blockedCard).queryByRole("button", { name: /Download/i }),
      ).toBeNull();
    }
  });

  it("shows exact shortfall error and Retry when loading a standby model that still lacks VRAM, then loads once memory frees", async () => {
    const standbyModel = localModel({
      availability: {
        downloadable: true,
        reason: {
          code: "MEMORY_INSUFFICIENT",
          have_bytes: gb(8),
          memory_kind: "vram",
          need_bytes: gb(18.6),
        },
      },
      download_bytes: gb(14.2),
      fit: "none",
      id: "qwen3.8-27b:UD-IQ3_S",
      memory_bytes: gb(18.6),
      name: "Qwen3.8 27B",
      note: { code: "NO_ROOM_TO_LOAD" },
      pi_model: "localmodels-library/qwen3.8-27b",
      pool: undefined,
      state: "idle",
    });
    const baseView = labView({
      models: [modelView(standbyModel)],
      pools: [gpuPool(0, 8)],
    });
    const fixture = setup([baseView]);
    let loadAttempts = 0;
    fixture.runtime.server.on("POST", actionPath, ({ body, params }) => {
      fixture.actions.push({
        body,
        computerId: params.computerId!,
        modelId: params.modelId!,
      });
      loadAttempts += 1;
      if (loadAttempts === 1) {
        return Response.json(
          {
            error: {
              code: "LOCAL_MODEL_MEMORY_INSUFFICIENT",
              details: [
                { field: "need_bytes", reason: String(gb(18.6)) },
                { field: "free_bytes", reason: String(gb(8)) },
                { field: "shortfall_bytes", reason: String(gb(10.6)) },
              ],
              message:
                "The Computer does not have enough memory for this model",
              request_id: "test-memory-insufficient",
            },
          },
          { status: 409 },
        );
      }
      return Response.json(
        {
          action: "load",
          computer_id: params.computerId,
          model_id: params.modelId,
        },
        { status: 202 },
      );
    });

    await renderPage(fixture);
    await findModels();

    fireEvent.click(
      within(card("Qwen3.8 27B")).getByRole("button", {
        name: "Start Qwen3.8 27B",
      }),
    );

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent(
      "Qwen3.8 27B: Needs 10.6 GB more free memory (8 GB free, 18.6 GB minimum required).",
    );

    fireEvent.click(
      within(alert).getByRole("button", { name: "Free up memory" }),
    );
    const reclaim = within(screen.getByRole("dialog"));
    expect(reclaim.getByText("8 GB / 18.6 GB available")).toBeVisible();
    fireEvent.click(reclaim.getByRole("button", { name: "Close" }));

    // Retrying from the inline banner sends another live load attempt.
    fireEvent.click(within(alert).getByRole("button", { name: "Retry" }));
    await waitFor(() => expect(loadAttempts).toBe(2));

    publishSnapshot(
      fixture,
      withModel(baseView, "qwen3.8-27b:UD-IQ3_S", {
        availability: { downloadable: true },
        endpoint: { base_url: "http://127.0.0.1:18100/v1" },
        fit: "gpu",
        note: undefined,
        pool: "gpu:0",
        state: "loaded",
      }),
    );
    await waitFor(() =>
      expect(card("Qwen3.8 27B")).toHaveAttribute("data-status", "loaded"),
    );
  });

  it("renders the sections and short status labels in Simplified Chinese", async () => {
    await setLanguage("zh-CN");
    const standbyNoRoom = localModel({
      id: "qwen3.8-27b:UD-IQ3_S",
      memory_bytes: gb(18.6),
      name: "Qwen3.8 27B",
      note: { code: "NO_ROOM_TO_LOAD" },
      pool: "gpu:0",
      state: "idle",
    });
    const diskShort = localModel({
      availability: {
        downloadable: false,
        reason: { code: "DISK_INSUFFICIENT", need_bytes: gb(20) },
      },
      id: "qwen3-coder-30b:Q4_K_M",
      name: "Qwen3 Coder 30B",
      pool: "gpu:0",
    });
    const tooLarge = localModel({
      fit: "none",
      id: "mistral-large-123b:Q4_K_M",
      memory_bytes: gb(72),
      name: "Mistral Large 123B",
      pool: undefined,
    });
    await renderPage(
      setup([
        labView({
          models: [
            modelView(standbyNoRoom),
            modelView(diskShort),
            modelView(tooLarge),
          ],
          pools: [gpuPool(0, 8)],
        }),
      ]),
    );
    const region = await screen.findByRole("region", {
      name: zhCN.localModels.title,
    });

    expect(
      within(region).getByRole("heading", {
        name: zhCN.localModels.sectionMyModels,
      }),
    ).toBeVisible();
    expect(
      within(region).getByRole("heading", {
        name: zhCN.localModels.sectionModelMarket,
      }),
    ).toBeVisible();
    const rows = within(region).getAllByRole("article");
    expect(
      rows.map((row) => row.querySelector("[data-status-line]")?.textContent),
    ).toEqual([
      zhCN.localModels.statusNotEnoughMemory,
      zhCN.localModels.blockedDisk,
    ]);
    expect(
      within(region).getByRole("button", {
        name: zhCN.localModels.sectionBlocked.replace("{count}", "1"),
      }),
    ).toHaveAttribute("aria-expanded", "false");
  });

  it("explains an async MEMORY_INSUFFICIENT load error on the info icon without a row Start anyway action", async () => {
    const failedMemoryModel = localModel({
      availability: { downloadable: true },
      error: {
        can_force: true,
        code: "MEMORY_INSUFFICIENT",
        free_bytes: gb(8),
        need_bytes: gb(18.6),
        shortfall_bytes: gb(10.6),
      },
      fit: "none",
      id: "standby-27b:Q4",
      memory_bytes: gb(18.6),
      name: "Standby 27B",
      pool: undefined,
      state: "failed",
    });
    const fixture = setup([
      labView({
        models: [modelView(failedMemoryModel)],
        pools: [gpuPool(0, 8)],
      }),
    ]);

    await renderPage(fixture);
    await findModels();
    expect(statusOf("Standby 27B")).toBe("Failed to start");
    expect(infoOf("Standby 27B")).toEqual({
      text: "Needs 10.6 GB more free memory (8 GB free, 18.6 GB minimum required).",
      tone: "danger",
    });
    expect(
      within(card("Standby 27B")).queryByRole("button", { name: /anyway/u }),
    ).toBeNull();
    expect(
      within(card("Standby 27B")).getByRole("button", {
        name: "Retry Standby 27B",
      }),
    ).toBeEnabled();
    expect(fixture.actions).toEqual([]);
  });

  it("does not show a ready-to-download driver resume CTA when the target model is too large for this computer", async () => {
    const previousDesktop = (window as { lingerDesktop?: unknown })
      .lingerDesktop;
    const clearInstallState = vi.fn(async () => ({ phase: "idle" }));
    (window as { lingerDesktop?: unknown }).lingerDesktop = {
      computer: {
        enroll: vi.fn(),
        getStatus: vi.fn(async () => ({
          computerId: "computer-lab",
          daemonRunning: true,
          enrolled: true,
        })),
        onStatus: vi.fn(() => () => {}),
        unenroll: vi.fn(),
      },
      driverUpdate: {
        clearInstallState,
        getCapabilities: vi.fn(async () => ({
          directInstallSupported: true,
          nvidiaApp: "nvidia_app",
          platform: "win32",
        })),
        getInstallState: vi.fn(async () => ({
          phase: "completed",
          resumeModelId: "inkling-2-mini-q3-poly:UD-Q3_K_XL",
          version: "621.24",
        })),
        onInstallState: vi.fn(() => () => {}),
        openGuide: vi.fn(),
        openNvidiaApp: vi.fn(),
        openOfficialDownload: vi.fn(),
        startInstall: vi.fn(),
      },
      platform: "win32",
      version: "0.16.20",
    };

    try {
      const tooLargeInkling = localModel({
        availability: {
          downloadable: true,
          reason: {
            code: "MEMORY_INSUFFICIENT",
            have_bytes: gb(8),
            memory_kind: "vram",
            need_bytes: gb(24),
          },
        },
        engine: "polystrata",
        engine_label: "PolyStrata 0.2.19-poly.1",
        fit: "none",
        id: "inkling-2-mini-q3-poly:UD-Q3_K_XL",
        memory_bytes: gb(24),
        name: "Inkling 2 Mini (UD-Q3_K_XL)",
        pool: undefined,
        quant: "UD-Q3_K_XL",
        state: "absent",
      });
      const fixture = setup([
        labView({
          models: [modelView(tooLargeInkling)],
          pools: [gpuPool(0, 8)],
        }),
      ]);
      await renderPage(fixture);
      await findModels();

      const banner = await screen.findByRole("complementary", {
        name: "NVIDIA driver update status",
      });
      expect(banner).toHaveTextContent("NVIDIA driver 621.24 is ready");
      expect(banner).not.toHaveTextContent("is ready to download");
      expect(
        within(banner).queryByRole("button", {
          name: "Download Inkling 2 Mini (UD-Q3_K_XL)",
        }),
      ).toBeNull();
    } finally {
      if (previousDesktop === undefined) {
        delete (window as { lingerDesktop?: unknown }).lingerDesktop;
      } else {
        (window as { lingerDesktop?: unknown }).lingerDesktop = previousDesktop;
      }
    }
  });

  it("offers no API keys tab on the Models page with or without a Computer", async () => {
    await renderPage(setup([labView()]));
    await findModels();
    // Without a model source to switch, the page shows no tabs at all.
    expect(
      screen.queryByRole("tablist", { name: "Model source" }),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByRole("tab", { name: "API keys" }),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByRole("region", { name: "API keys" }),
    ).not.toBeInTheDocument();

    cleanup();
    await renderPage(setup([], []));
    expect(
      await screen.findByRole("heading", { level: 1, name: "Models" }),
    ).toBeVisible();
    expect(
      screen.getByRole("region", { name: "No computers yet" }),
    ).toBeVisible();
    expect(screen.queryByRole("tablist")).not.toBeInTheDocument();
    expect(screen.queryByRole("tab")).not.toBeInTheDocument();
  });
});
