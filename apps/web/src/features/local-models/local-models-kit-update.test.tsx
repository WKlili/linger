import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { type ReactElement, Suspense } from "react";
import { createMemoryRouter, RouterProvider } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";

import { localComputersQueryOptions } from "@/features/local-computer/local-computer-queries";
import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import { resetLanguageForTest, setLanguage } from "@/i18n/language";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";

import {
  LocalModelsKitDetailsSection,
  type LocalModelsKitUpdateStatus,
  type LocalModelsKitUpdateView,
} from "./local-models-kit-update";
import { ModelsPage } from "./local-models-page";
import type { LocalModelsView } from "./local-models-queries";

const tenantId = "tenant-northstar";
const computerId = "computer-mac-studio";
const kitUpdatePath =
  "/v0/tenants/{tenantId}/local-computers/{computerId}/local-models/kit-update" as const;
const kitActionsPath =
  "/v0/tenants/{tenantId}/local-computers/{computerId}/local-models/kit-update/actions" as const;

const sampleModelsView: LocalModelsView = {
  available: true,
  computer: {
    computer_id: computerId,
    display_name: "Mac Studio",
    status: "online",
  },
  models: [],
  pools: [],
  viewer_is_owner: true,
};

function renderWithRuntime(
  element: ReactElement,
  runtime = createTestTeamHubRuntime(),
) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return {
    ...render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          {element}
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    ),
    queryClient,
    runtime,
  };
}

function teamHubErrorResponse(status: number, code: string, message: string) {
  return Response.json(
    {
      error: {
        code,
        message,
        request_id: "req-test-kit",
      },
    },
    { status },
  );
}

describe("LocalModelsKitDetailsSection", () => {
  afterEach(() => {
    cleanup();
    resetLanguageForTest();
    vi.restoreAllMocks();
  });

  // Like the Computer: an action is accepted at once and its result arrives
  // later, as a newer snapshot.
  function kitServer(
    initial: LocalModelsKitUpdateView["status"],
    viewOverrides?: Partial<LocalModelsKitUpdateView>,
  ) {
    const runtime = createTestTeamHubRuntime();
    const actions: unknown[] = [];
    let status = initial;
    let observed = 1;
    runtime.server.on(
      "GET",
      kitUpdatePath,
      (): LocalModelsKitUpdateView => ({
        computer_id: computerId,
        observed_at: new Date(
          Date.UTC(2026, 11, 7, 0, 0, observed),
        ).toISOString(),
        online: true,
        status,
        supported: true,
        viewer_is_owner: true,
        ...viewOverrides,
      }),
    );
    runtime.server.on("POST", kitActionsPath, ({ body }) => {
      const payload = body as {
        action: "apply" | "check" | "dismiss" | "rollback" | "set_auto_update";
        auto_update_enabled?: boolean;
      };
      actions.push(body);
      if (payload.action === "set_auto_update" && status) {
        status = {
          ...status,
          auto_update_enabled: payload.auto_update_enabled,
        };
        observed += 1;
        return {
          accepted: true,
          action: payload.action,
          computer_id: computerId,
          status,
        };
      }
      return {
        accepted: true,
        action: payload.action,
        computer_id: computerId,
      };
    });
    return {
      actions,
      report(next: LocalModelsKitUpdateView["status"]) {
        status = next;
        observed += 1;
      },
      runtime,
    };
  }

  const renderSection = (
    runtime: ReturnType<typeof createTestTeamHubRuntime>,
  ) =>
    renderWithRuntime(
      <LocalModelsKitDetailsSection
        tenantId={tenantId}
        view={sampleModelsView}
      />,
      runtime,
    );

  it("renders current version, auto-update toggle ON with privacy note, and persists toggle changes", async () => {
    const { actions, runtime } = kitServer({
      auto_check_enabled: true,
      auto_update_enabled: true,
      current_origin: "bundled",
      current_version: "0.2.0",
      rollback_available: false,
      state: "up_to_date",
    });

    renderSection(runtime);

    expect(await screen.findByText("Local runtime")).toBeVisible();
    expect(screen.getByText("v0.2.0")).toBeVisible();
    expect(screen.getByText("Up to date")).toBeVisible();
    expect(
      screen.getByText(
        "Installs signed open-source runtime updates in the background without restarting Linger. Only fetches public release files — never uploads local data.",
      ),
    ).toBeVisible();

    const toggle = screen.getByRole("switch", {
      name: "Automatic runtime updates",
    });
    expect(toggle).toBeChecked();
    expect(toggle).toBeEnabled();

    fireEvent.click(toggle);
    await waitFor(() =>
      expect(actions).toEqual([
        { action: "set_auto_update", auto_update_enabled: false },
      ]),
    );
    await waitFor(() => expect(toggle).not.toBeChecked());
    expect(
      screen.getByText(
        "Manual updates only — Linger checks for updates and lets you install them.",
      ),
    ).toBeVisible();
    expect(
      screen.getByRole("button", { name: "Check for updates" }),
    ).toBeVisible();
  });

  it("renders manual Update and safe Release notes when auto-update is OFF and an update is available", async () => {
    const { actions, runtime } = kitServer({
      auto_check_enabled: true,
      auto_update_enabled: false,
      auto_update_skip_reason: "disabled",
      available_version: "0.2.1",
      channel: "stable",
      current_origin: "bundled",
      current_version: "0.2.0",
      download_bytes: 2_250_000,
      release_notes: {
        en: ["Improved Metal KV-cache stability."],
      },
      release_notes_url:
        "https://github.com/simplexai-labs/localmodels/releases/tag/v0.2.1",
      rollback_available: false,
      state: "available",
    });

    renderSection(runtime);

    expect(await screen.findByText("Update v0.2.1 available")).toBeVisible();
    expect(screen.getByText("2.1 MB")).toBeVisible();
    expect(
      screen.getByText("Improved Metal KV-cache stability."),
    ).toBeVisible();
    expect(
      screen.getByText(
        "Manual updates only — Linger checks for updates and lets you install them.",
      ),
    ).toBeVisible();

    const notesLink = screen.getByRole("link", { name: "Release notes" });
    expect(notesLink).toHaveAttribute(
      "href",
      "https://github.com/simplexai-labs/localmodels/releases/tag/v0.2.1",
    );
    expect(notesLink).toHaveAttribute("target", "_blank");
    expect(notesLink).toHaveAttribute("rel", "noopener noreferrer");

    fireEvent.click(screen.getByRole("button", { name: "Update" }));
    await waitFor(() => expect(actions).toEqual([{ action: "apply" }]));
  });

  it("selects localized zh-CN release notes when language is zh-CN", async () => {
    await setLanguage("zh-CN");
    const { runtime } = kitServer({
      auto_check_enabled: true,
      auto_update_enabled: false,
      available_version: "0.2.1",
      current_origin: "bundled",
      current_version: "0.2.0",
      release_notes: {
        en: ["English summary"],
        "zh-CN": ["\u4f18\u5316 Metal \u63a8\u7406\u6027\u80fd"],
      },
      state: "available",
    });

    renderSection(runtime);
    expect(
      await screen.findByText("\u4f18\u5316 Metal \u63a8\u7406\u6027\u80fd"),
    ).toBeVisible();
  });

  it("shows transparent post-auto-update notice with Release notes and Roll back", async () => {
    const { actions, runtime } = kitServer({
      auto_check_enabled: true,
      auto_update_enabled: true,
      auto_updated: true,
      auto_updated_at: "2026-12-12T10:00:00Z",
      channel: "stable",
      current_origin: "active",
      current_version: "0.2.1",
      last_applied_at: "2026-12-12T10:00:00Z",
      previous_version: "0.2.0",
      release_notes: {
        en: ["Improved Metal KV-cache stability."],
      },
      release_notes_url:
        "https://github.com/simplexai-labs/localmodels/releases/tag/v0.2.1",
      rollback_available: true,
      state: "up_to_date",
    });

    renderSection(runtime);

    expect(
      await screen.findByText("Automatically updated to v0.2.1"),
    ).toBeVisible();
    expect(screen.getByText("from v0.2.0")).toBeVisible();
    expect(
      screen.getByText("Improved Metal KV-cache stability."),
    ).toBeVisible();
    expect(
      screen.getByText(
        "Previous version v0.2.0 is ready if you need to roll back.",
      ),
    ).toBeVisible();
    expect(screen.getByRole("link", { name: "Release notes" })).toHaveAttribute(
      "href",
      "https://github.com/simplexai-labs/localmodels/releases/tag/v0.2.1",
    );

    fireEvent.click(screen.getByRole("button", { name: "Roll back" }));
    await waitFor(() => expect(actions).toEqual([{ action: "rollback" }]));
  });

  it("never shows Manual updates only when toggle is ON with release_notes_url and rollback_available=false", async () => {
    const { runtime } = kitServer({
      auto_check_enabled: true,
      auto_update_enabled: true,
      auto_updated: true,
      auto_updated_at: "2026-12-12T10:00:00Z",
      current_origin: "active",
      current_version: "0.2.1",
      release_notes_url:
        "https://github.com/simplexai-labs/localmodels/releases/tag/v0.2.1",
      rollback_available: false,
      state: "up_to_date",
    });

    renderSection(runtime);

    expect(
      await screen.findByText("Automatically updated to v0.2.1"),
    ).toBeVisible();
    expect(screen.getByRole("link", { name: "Release notes" })).toHaveAttribute(
      "href",
      "https://github.com/simplexai-labs/localmodels/releases/tag/v0.2.1",
    );
    expect(screen.queryByText(/Manual updates only/i)).toBeNull();
    expect(screen.queryByRole("button", { name: "Roll back" })).toBeNull();
  });

  it("normalizes v-prefixed versions so vv0.2.1 is never rendered", async () => {
    const { runtime } = kitServer({
      auto_check_enabled: true,
      auto_update_enabled: true,
      auto_updated: true,
      auto_updated_at: "2026-12-12T10:00:00Z",
      current_origin: "active",
      current_version: "v0.2.1",
      previous_version: "V0.2.0",
      rollback_available: true,
      state: "up_to_date",
    });

    renderSection(runtime);

    expect(
      await screen.findByText("Automatically updated to v0.2.1"),
    ).toBeVisible();
    expect(screen.getByText("from v0.2.0")).toBeVisible();
    expect(
      screen.getByText(
        "Previous version v0.2.0 is ready if you need to roll back.",
      ),
    ).toBeVisible();
    expect(screen.queryByText(/vv\d/i)).toBeNull();
  });

  it("ignores unsafe, private, local, query-bearing, and non-HTTPS release_notes_url links", async () => {
    const rejectedUrls = [
      "javascript:alert(1)",
      "http://example.com/releases",
      "https://127.0.0.1/notes",
      "https://127.1/notes",
      "https://0177.0.0.1/notes",
      "https://0x7f.0.0.1/notes",
      "https://192.168.1.1/notes",
      "https://[::1]/notes",
      "https://localhost/notes",
      "https://metadata.goog/notes",
      "https://service.internal/notes",
      "https://intranet/notes",
      "https://example.com/notes?track=1",
      "https://example.com/notes#frag",
      "https://user:pass@example.com/notes",
    ];
    for (const url of rejectedUrls) {
      cleanup();
      const { runtime } = kitServer({
        auto_check_enabled: true,
        auto_update_enabled: true,
        auto_updated: true,
        current_origin: "active",
        current_version: "0.2.1",
        release_notes_url: url,
        state: "up_to_date",
      });
      renderSection(runtime);
      expect(
        await screen.findByText("Automatically updated to v0.2.1"),
      ).toBeVisible();
      expect(screen.queryByRole("link", { name: "Release notes" })).toBeNull();
    }
  });

  it("renders download progress bar and disables auto-update switch while transferring", async () => {
    const { runtime } = kitServer({
      auto_check_enabled: true,
      auto_update_enabled: true,
      available_version: "0.2.1",
      current_origin: "bundled",
      current_version: "0.2.0",
      download_bytes: 2_250_000,
      downloaded_bytes: 1_575_000,
      speed_bps: 3_100_000,
      state: "downloading",
    });

    renderSection(runtime);

    expect(await screen.findByText("Downloading engine update…")).toBeVisible();
    const bar = screen.getByRole("progressbar");
    expect(bar).toHaveAttribute("aria-valuenow", "70");
    expect(
      screen.getByRole("switch", { name: "Automatic runtime updates" }),
    ).toBeDisabled();
    expect(
      screen.queryByRole("button", { name: "Check for updates" }),
    ).toBeNull();
  });

  it("renders verifying, waiting_for_jobs, activating, and incompatible states", async () => {
    const cases: Array<{
      state: LocalModelsKitUpdateStatus["state"];
      text: string;
      extra?: Partial<LocalModelsKitUpdateStatus>;
    }> = [
      { state: "verifying", text: "Verifying engine update…" },
      {
        state: "waiting_for_jobs",
        text: "Waiting for active tasks to finish…",
      },
      { state: "activating", text: "Activating updated engine…" },
      {
        state: "incompatible",
        text: "Update Linger to v0.3.0 or newer to install this update.",
        extra: { min_linger_version: "0.3.0" },
      },
    ];
    for (const item of cases) {
      cleanup();
      const { runtime } = kitServer({
        auto_check_enabled: true,
        auto_update_enabled: true,
        current_origin: "bundled",
        current_version: "0.2.0",
        state: item.state,
        ...item.extra,
      });
      renderSection(runtime);
      expect(await screen.findByText(item.text)).toBeVisible();
    }
  });

  it("locks switch when env-forced while still showing retry_backoff and failure_suppressed warnings", async () => {
    const { runtime } = kitServer({
      auto_check_enabled: true,
      auto_update_enabled: true,
      auto_update_env_forced: true,
      auto_update_skip_reason: "failure_suppressed",
      current_origin: "bundled",
      current_version: "0.2.0",
      error_code: "live_verify_failed",
      rolled_back_from: "0.2.1",
      rolled_back_to: "0.2.0",
      state: "rolled_back",
    });

    renderSection(runtime);

    expect(
      await screen.findByText(
        "Rolled back local models engine from v0.2.1 to v0.2.0",
      ),
    ).toBeVisible();
    expect(
      screen.getByText(
        "Automatic update skipped this version after a failed check. You can still update manually.",
      ),
    ).toBeVisible();
    expect(
      screen.getByText(
        "Managed by LINGER_LOCALMODELS_KIT_AUTO_UPDATE on this computer.",
      ),
    ).toBeVisible();
    expect(
      screen.getByRole("switch", { name: "Automatic runtime updates" }),
    ).toBeDisabled();
  });

  it("sends force_retry=true for auto-rollback and deterministic failures, and check for transient failures", async () => {
    for (const status of [
      {
        auto_check_enabled: true,
        auto_update_enabled: true,
        current_origin: "bundled" as const,
        current_version: "0.2.0",
        error_code: "live_verify_failed",
        rolled_back_from: "0.2.1",
        rolled_back_to: "0.2.0",
        state: "rolled_back" as const,
      },
      {
        auto_check_enabled: true,
        auto_update_enabled: true,
        current_origin: "bundled" as const,
        current_version: "0.2.0",
        error_code: "smoke_test_failed",
        state: "failed" as const,
      },
      {
        auto_check_enabled: true,
        auto_update_enabled: true,
        current_origin: "bundled" as const,
        current_version: "0.2.0",
        error_code: "unpack_verify_failed",
        state: "failed" as const,
      },
      {
        auto_check_enabled: true,
        auto_update_enabled: true,
        current_origin: "bundled" as const,
        current_version: "0.2.0",
        error_code: "kit_migrate_failed",
        state: "failed" as const,
      },
      {
        auto_check_enabled: true,
        auto_update_enabled: true,
        auto_update_skip_reason: "failure_suppressed" as const,
        current_origin: "bundled" as const,
        current_version: "0.2.0",
        error_code: "download_failed",
        state: "failed" as const,
      },
    ]) {
      cleanup();
      const { actions, runtime } = kitServer(status);
      renderSection(runtime);
      const retryButton = await screen.findByRole("button", { name: "Retry" });
      fireEvent.click(retryButton);
      await waitFor(() =>
        expect(actions).toEqual([{ action: "apply", force_retry: true }]),
      );
      // While awaiting a newer observed_at snapshot, Retry stays disabled and
      // never renders a simultaneous Updating… primary button.
      expect(screen.getByRole("button", { name: "Retry" })).toBeDisabled();
      expect(screen.queryByRole("button", { name: /Updating/i })).toBeNull();
    }

    cleanup();
    const { actions, report, runtime } = kitServer({
      auto_check_enabled: true,
      auto_update_enabled: true,
      current_origin: "bundled",
      current_version: "0.2.0",
      error_code: "download_failed",
      state: "failed",
    });
    const { queryClient } = renderSection(runtime);
    fireEvent.click(await screen.findByRole("button", { name: "Retry" }));
    await waitFor(() => expect(actions).toEqual([{ action: "check" }]));
    // Transient Retry stays disabled until a newer snapshot arrives.
    expect(screen.getByRole("button", { name: "Retry" })).toBeDisabled();
    report({
      auto_check_enabled: true,
      auto_update_enabled: true,
      current_origin: "bundled",
      current_version: "0.2.0",
      state: "up_to_date",
    });
    await queryClient.invalidateQueries();
    expect(await screen.findByText("Up to date")).toBeVisible();
  });

  it("keeps Roll back loading until a newer snapshot arrives", async () => {
    const { actions, report, runtime } = kitServer({
      auto_check_enabled: true,
      auto_update_enabled: true,
      auto_updated: true,
      current_origin: "active",
      current_version: "0.2.1",
      previous_version: "0.2.0",
      rollback_available: true,
      state: "up_to_date",
    });
    const { queryClient } = renderSection(runtime);

    fireEvent.click(await screen.findByRole("button", { name: "Roll back" }));
    await waitFor(() => expect(actions).toEqual([{ action: "rollback" }]));
    expect(
      screen.getByRole("button", { name: "Rolling back…" }),
    ).toBeDisabled();
    expect(
      screen.getByRole("switch", { name: "Automatic runtime updates" }),
    ).toBeDisabled();

    report({
      auto_check_enabled: true,
      auto_update_enabled: true,
      current_origin: "bundled",
      current_version: "0.2.0",
      rolled_back_from: "0.2.1",
      rolled_back_to: "0.2.0",
      rollback_available: false,
      state: "rolled_back",
    });
    await queryClient.invalidateQueries();
    expect(
      await screen.findByText(
        "Reverted local models engine from v0.2.1 to v0.2.0",
      ),
    ).toBeVisible();
  });

  it("handles Check for updates snapshot settlement and surfaces refused actions", async () => {
    const { actions, report, runtime } = kitServer({
      auto_check_enabled: true,
      auto_update_enabled: true,
      current_origin: "bundled",
      current_version: "0.2.0",
      state: "idle",
    });
    const { queryClient } = renderSection(runtime);

    fireEvent.click(
      await screen.findByRole("button", { name: "Check for updates" }),
    );
    await waitFor(() => expect(actions).toEqual([{ action: "check" }]));
    expect(screen.getByRole("button", { name: "Checking…" })).toBeVisible();

    report({
      auto_check_enabled: true,
      auto_update_enabled: true,
      current_origin: "bundled",
      current_version: "0.2.0",
      state: "up_to_date",
    });
    await queryClient.invalidateQueries();
    expect(await screen.findByRole("status")).toHaveTextContent("Up to date");

    cleanup();
    const errRuntime = createTestTeamHubRuntime();
    errRuntime.server.on(
      "GET",
      kitUpdatePath,
      (): LocalModelsKitUpdateView => ({
        computer_id: computerId,
        online: true,
        status: {
          auto_check_enabled: true,
          auto_update_enabled: true,
          current_origin: "bundled",
          current_version: "0.2.0",
          state: "idle",
        },
        supported: true,
        viewer_is_owner: true,
      }),
    );
    errRuntime.server.on("POST", kitActionsPath, () =>
      teamHubErrorResponse(
        409,
        "LOCAL_MODELS_KIT_UPDATE_IN_PROGRESS",
        "Another update is running",
      ),
    );
    renderSection(errRuntime);

    fireEvent.click(
      await screen.findByRole("button", { name: "Check for updates" }),
    );
    expect(
      await screen.findByText(
        "Another local models engine update is already in progress.",
      ),
    ).toBeInTheDocument();
  });

  it("degrades gracefully on older daemons omitting auto_update_enabled and hides controls for non-owners", async () => {
    const { runtime } = kitServer({
      auto_check_enabled: true,
      current_origin: "bundled",
      current_version: "0.1.0",
      state: "up_to_date",
    });
    renderSection(runtime);

    expect(await screen.findByText("v0.1.0")).toBeVisible();
    expect(
      screen.getByRole("button", { name: "Check for updates" }),
    ).toBeVisible();
    expect(
      screen.queryByRole("switch", { name: "Automatic runtime updates" }),
    ).toBeNull();

    cleanup();
    const nonOwner = kitServer(
      {
        auto_check_enabled: true,
        auto_update_enabled: true,
        current_origin: "active",
        current_version: "0.2.1",
        rollback_available: true,
        state: "up_to_date",
      },
      { viewer_is_owner: false },
    );
    renderSection(nonOwner.runtime);
    expect(await screen.findByText("v0.2.1")).toBeVisible();
    expect(
      screen.queryByRole("switch", { name: "Automatic runtime updates" }),
    ).toBeNull();
    expect(
      screen.queryByRole("button", { name: "Check for updates" }),
    ).toBeNull();
    expect(screen.queryByRole("button", { name: "Roll back" })).toBeNull();
  });

  it("keeps Settings > Models free of standalone update banners/cards and exposes runtime controls inside Details", async () => {
    const runtime = createTestTeamHubRuntime();
    const template = runtime.seed.localComputers[0]!;
    runtime.seed.localComputers = [
      {
        ...template,
        computer_id: computerId,
        display_name: "Mac Studio",
        status: "online",
      },
    ];
    runtime.server
      .on(
        "GET",
        "/v0/tenants/{tenantId}/local-computers/{computerId}/model-source",
        ({ params }) =>
          Response.json({
            computer_id: params.computerId,
            online: true,
            viewer_is_owner: true,
          }),
      )
      .on(
        "GET",
        "/v0/tenants/{tenantId}/local-computers/{computerId}/local-models",
        () => Response.json(sampleModelsView),
      )
      .on(
        "POST",
        "/v0/tenants/{tenantId}/local-computers/{computerId}/local-models",
        ({ params }) =>
          Response.json(
            { action: "refresh", computer_id: params.computerId },
            { status: 202 },
          ),
      )
      .on(
        "GET",
        kitUpdatePath,
        (): LocalModelsKitUpdateView => ({
          computer_id: computerId,
          observed_at: "2026-12-16T10:00:00Z",
          online: true,
          status: {
            auto_check_enabled: true,
            auto_update_enabled: true,
            auto_updated: true,
            current_origin: "active",
            current_version: "0.2.1",
            previous_version: "0.2.0",
            rollback_available: true,
            state: "up_to_date",
          },
          supported: true,
          viewer_is_owner: true,
        }),
      );

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    await queryClient.ensureQueryData(
      localComputersQueryOptions(runtime.client, tenantId),
    );
    const router = createMemoryRouter(
      [
        {
          element: (
            <Suspense fallback={<p>Loading</p>}>
              <ModelsPage />
            </Suspense>
          ),
          path: "/t/:tenantId/settings/models",
        },
      ],
      { initialEntries: [`/t/${tenantId}/settings/models`] },
    );

    render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <RouterProvider router={router} />
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    const detailsButton = await screen.findByRole("button", {
      name: "Details",
    });
    // Zero standalone banner or auto-update card on the main Models page.
    expect(document.querySelector("[data-kit-update-banner]")).toBeNull();
    expect(document.querySelector("[data-kit-auto-update-card]")).toBeNull();
    expect(screen.queryByText("Automatic runtime updates")).toBeNull();
    expect(screen.queryByText("Automatically updated to v0.2.1")).toBeNull();

    // Opening Details reveals the consolidated Local runtime section.
    fireEvent.click(detailsButton);
    expect(
      await screen.findByText("Automatically updated to v0.2.1"),
    ).toBeVisible();
    expect(
      screen.getByRole("switch", { name: "Automatic runtime updates" }),
    ).toBeChecked();
    expect(screen.getByRole("button", { name: "Roll back" })).toBeVisible();
  });
});
