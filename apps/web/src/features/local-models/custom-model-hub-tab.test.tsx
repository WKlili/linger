import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { Suspense } from "react";
import { createMemoryRouter, RouterProvider, useLocation } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";

import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import { resetLanguageForTest, setLanguage } from "@/i18n/language";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";
import { teamHubErrorResponse } from "@/test/teamhub-test-server";

import type {
  CustomModelProbeResponse,
  CustomModelSearchResponse,
} from "./custom-models-queries";
import { ModelsPage } from "./local-models-page";
import type { LocalModelsView } from "./local-models-queries";
import {
  gb,
  localModel,
  macView,
  modelView,
} from "./local-models-test-support";

const tenantId = "tenant-northstar";
const viewPath =
  "/v0/tenants/{tenantId}/local-computers/{computerId}/local-models";
const actionPath =
  "/v0/tenants/{tenantId}/local-computers/{computerId}/local-models/{modelId}/actions";
const modelSourcePath =
  "/v0/tenants/{tenantId}/local-computers/{computerId}/model-source";
const customSearchPath =
  "/v0/tenants/{tenantId}/local-computers/{computerId}/local-models/custom/search";
const customProbePath =
  "/v0/tenants/{tenantId}/local-computers/{computerId}/local-models/custom/probe";
const customDownloadPath =
  "/v0/tenants/{tenantId}/local-computers/{computerId}/local-models/custom/download";

function LocationProbe() {
  const location = useLocation();
  return <output data-testid="location-search">{location.search}</output>;
}

function searchFixture(): CustomModelSearchResponse {
  return {
    arch: "arm64",
    format: "compatible",
    hub: "all",
    platform: "darwin",
    query: "",
    results: [
      {
        architecture: "qwen2",
        compatible: true,
        context_tokens: 32768,
        default_quant: {
          id: "Q4_K_M",
          label: "Q4_K_M",
          size_bytes: gb(4.7),
        },
        description: "Community GGUF quantizations of Qwen2.5-7B-Instruct.",
        downloads: 184210,
        family: "qwen",
        format: "gguf",
        gated: false,
        hub: "huggingface",
        likes: 312,
        owner: "bartowski",
        parameter_billions: 7.6,
        quant_count: 2,
        repo_id: "bartowski/Qwen2.5-7B-Instruct-GGUF",
        title: "Qwen2.5-7B-Instruct-GGUF",
        url: "https://huggingface.co/bartowski/Qwen2.5-7B-Instruct-GGUF",
      },
    ],
    supported_formats: ["gguf"],
    warnings: [],
  };
}

function readyProbeFixture(
  overrides?: Partial<CustomModelProbeResponse>,
): CustomModelProbeResponse {
  return {
    gguf_meta: {
      architecture: "qwen2",
      has_chat_template: true,
      moe: false,
      n_ctx_train: 32768,
      n_layer: 28,
    },
    host: {
      arch: "arm64",
      disk_free_bytes: gb(120),
      platform: "darwin",
      pool_hard_ceiling_bytes: gb(16),
      pool_soft_budget_bytes: gb(12),
      pool_total_bytes: gb(16),
      supported_formats: ["gguf"],
      target_pool: "unified",
    },
    metadata_complete: true,
    outcome: "ready",
    quant_variants: [
      {
        already_installed: false,
        bits_per_weight: 4.89,
        custom_model_id: "custom.hf.bartowski--qwen2.5-7b-instruct-gguf:Q4_K_M",
        disk_ok: true,
        disk_required_bytes: gb(5.2),
        estimated_memory_bytes: gb(6.4),
        files: [
          { path: "Qwen2.5-7B-Instruct-Q4_K_M.gguf", size_bytes: gb(4.7) },
        ],
        id: "Q4_K_M",
        label: "Q4_K_M",
        memory_estimate_basis: "gguf_header",
        memory_status: "comfortable",
        mmproj_bytes: 0,
        quant: "Q4_K_M",
        shard_count: 1,
        sharded: false,
        total_download_bytes: gb(4.7),
        weights_bytes: gb(4.7),
      },
      {
        already_installed: false,
        bits_per_weight: 4.5,
        custom_model_id: "custom.hf.bartowski--qwen2.5-7b-instruct-gguf:Q8_0",
        disk_ok: true,
        disk_required_bytes: gb(22),
        estimated_memory_bytes: gb(24),
        files: [
          {
            path: "Qwen2.5-7B-Instruct-Q8_0-00001-of-00002.gguf",
            size_bytes: gb(10),
          },
          {
            path: "Qwen2.5-7B-Instruct-Q8_0-00002-of-00002.gguf",
            size_bytes: gb(10),
          },
        ],
        id: "Q8_0",
        label: "Q8_0",
        memory_estimate_basis: "rough_1.2x_plus_0.8gb",
        memory_status: "exceeds",
        mmproj_bytes: 0,
        quant: "Q8_0",
        shard_count: 2,
        sharded: true,
        total_download_bytes: gb(20),
        weights_bytes: gb(20),
      },
    ],
    recommended_variant_id: "Q4_K_M",
    repo: {
      family: "qwen",
      format: "gguf",
      gated: false,
      hub: "huggingface",
      license: "apache-2.0",
      owner: "bartowski",
      repo_id: "bartowski/Qwen2.5-7B-Instruct-GGUF",
      title: "Qwen2.5-7B-Instruct-GGUF",
      url: "https://huggingface.co/bartowski/Qwen2.5-7B-Instruct-GGUF",
    },
    selected_quant_id: "Q4_K_M",
    ...overrides,
  };
}

function renderCustomPage(options?: {
  getView?: () => LocalModelsView;
  initialPath?: string;
  modelSourceStatus?: Record<string, unknown>;
  onAction?: (body: unknown, modelId: string) => Response | undefined;
  onDownload?: (body: unknown) => Response;
  onProbe?: (body: unknown) => Response;
  onSearch?: (body: unknown) => Response;
  view?: LocalModelsView;
}) {
  const runtime = createTestTeamHubRuntime();
  const baseView = options?.getView?.() ?? options?.view ?? macView();
  const template = runtime.seed.localComputers[0]!;
  runtime.seed.localComputers = [
    {
      ...template,
      computer_id: baseView.computer.computer_id,
      display_name: baseView.computer.display_name,
      status: baseView.computer.status,
    },
  ];

  const actions: { body: unknown; modelId: string }[] = [];
  const downloads: unknown[] = [];
  const probes: unknown[] = [];
  const switches: unknown[] = [];
  let currentSourceStatus: Record<string, unknown> =
    options?.modelSourceStatus ?? { mode: "local", runtime: "pi" };

  runtime.server
    .on("GET", modelSourcePath, ({ params }) =>
      Response.json({
        computer_id: params.computerId,
        online: true,
        status: currentSourceStatus,
        viewer_is_owner: true,
      }),
    )
    .on("POST", modelSourcePath, ({ body, params }) => {
      switches.push(body);
      const next = body as { local_model_id?: string; mode?: string };
      currentSourceStatus = {
        ...currentSourceStatus,
        ...(next.mode ? { mode: next.mode } : {}),
        ...(next.local_model_id ? { runtime_model: next.local_model_id } : {}),
      };
      return Response.json({
        computer_id: params.computerId,
        online: true,
        status: currentSourceStatus,
        terminated_run_count: 0,
        updated_agent_count: 1,
        viewer_is_owner: true,
      });
    })
    .on("GET", viewPath, () => options?.getView?.() ?? baseView)
    .on("POST", viewPath, ({ params }) =>
      Response.json(
        { action: "refresh", computer_id: params.computerId },
        { status: 202 },
      ),
    )
    .on("POST", actionPath, ({ body, params }) => {
      actions.push({ body, modelId: params.modelId! });
      const customResponse = options?.onAction?.(body, params.modelId!);
      if (customResponse) return customResponse;
      return Response.json(
        {
          action: (body as { action: string }).action,
          computer_id: params.computerId,
          model_id: params.modelId,
        },
        { status: 202 },
      );
    })
    .on("POST", customSearchPath, ({ body }) =>
      options?.onSearch
        ? options.onSearch(body)
        : Response.json(searchFixture()),
    )
    .on("POST", customProbePath, ({ body }) => {
      probes.push(body);
      return options?.onProbe
        ? options.onProbe(body)
        : Response.json(readyProbeFixture());
    })
    .on("POST", customDownloadPath, ({ body }) => {
      downloads.push(body);
      return options?.onDownload
        ? options.onDownload(body)
        : Response.json(
            {
              action: "custom_download",
              computer_id: baseView.computer.computer_id,
              model_id: "custom.hf.bartowski--qwen2.5-7b-instruct-gguf:Q4_K_M",
            },
            { status: 202 },
          );
    });

  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });

  const router = createMemoryRouter(
    [
      {
        element: (
          <>
            <ModelsPage />
            <LocationProbe />
          </>
        ),
        path: "/t/:tenantId/settings/models",
      },
    ],
    {
      initialEntries: [
        options?.initialPath ??
          `/t/${tenantId}/settings/models?computer=${baseView.computer.computer_id}`,
      ],
    },
  );

  render(
    <QueryClientProvider client={queryClient}>
      <TeamHubRuntimeProvider runtime={runtime}>
        <Suspense fallback={<div>Loading…</div>}>
          <RouterProvider router={router} />
        </Suspense>
      </TeamHubRuntimeProvider>
    </QueryClientProvider>,
  );

  return { actions, downloads, probes, queryClient, switches };
}

afterEach(() => {
  cleanup();
  resetLanguageForTest();
  localStorage.clear();
});

describe("Custom Model Hub Tab (Variant C)", () => {
  it("shows installed custom models in My Models on Library and widens main to 1200px on ?tab=custom", async () => {
    const customEntry = modelView(
      localModel({
        custom: {
          format: "gguf",
          hub: "huggingface",
          repo_id: "bartowski/Qwen2.5-7B-Instruct-GGUF",
          shard_count: 1,
          standby_on_restart: true,
          variant_id: "Q4_K_M",
        },
        download_bytes: gb(4.7),
        id: "custom.hf.bartowski--qwen2.5-7b-instruct-gguf:Q4_K_M",
        name: "Qwen2.5-7B-Instruct-GGUF",
        origin: "custom",
        quant: "Q4_K_M",
        state: "idle",
        verification: { status: "untested" },
      }),
    );
    const view = macView({
      models: [...macView().models, customEntry],
    });

    renderCustomPage({ view });

    // Library tab is default: installed custom model appears in My Models with a quiet Custom pill.
    expect(await screen.findByText("GPT-OSS 20B")).toBeVisible();
    const myModels = screen
      .getByRole("heading", {
        level: 2,
        name: "My Models",
      })
      .closest("section")!;
    expect(
      within(myModels).getByText("Qwen2.5-7B-Instruct-GGUF"),
    ).toBeVisible();
    expect(within(myModels).getByText("Custom")).toBeVisible();
    expect(screen.getByRole("main")).toHaveClass(
      "max-w-(--app-settings-width)",
    );

    // Switch to Custom Hub tab via segmented sub-tab.
    const customTab = screen.getByRole("tab", {
      name: /Custom · HF \/ ModelScope/i,
    });
    expect(customTab).toHaveTextContent("1");
    fireEvent.click(customTab);

    expect(
      await screen.findByText("Preflight & Quant Inspector"),
    ).toBeVisible();
    expect(screen.getByRole("main")).toHaveClass("max-w-[1200px]");
    expect(screen.getByTestId("location-search")).toHaveTextContent(
      "tab=custom",
    );
  });

  it("shows one localized notice per hub that a search could not reach", async () => {
    renderCustomPage({
      initialPath: `/t/${tenantId}/settings/models?computer=computer-mac&tab=custom`,
      onSearch: () =>
        Response.json({
          ...searchFixture(),
          warnings: [
            {
              code: "HUB_FALLBACK",
              detail: "fell back to hf-mirror.com",
              hub: "huggingface",
            },
            {
              code: "HUB_UNREACHABLE",
              detail: "ModelScope HTTP 400: Bad Request",
              hub: "modelscope",
            },
          ],
        }),
    });

    expect(
      await screen.findByText(
        "Couldn't search ModelScope right now. Showing results from the other hub.",
      ),
    ).toBeVisible();
    expect(
      screen.getByText("bartowski/Qwen2.5-7B-Instruct-GGUF"),
    ).toBeVisible();
    expect(screen.queryByText(/hf-mirror|HTTP 400/)).toBeNull();
    expect(screen.queryByText(/Hugging Face right now/)).toBeNull();
  });

  it("supports probing a repository, selecting escape-hatch quant, and starting custom download", async () => {
    const { downloads, probes } = renderCustomPage({
      initialPath: `/t/${tenantId}/settings/models?computer=computer-mac&tab=custom`,
    });

    // Click repo from community catalog to trigger zero-download probe.
    const repoButton = await screen.findByRole("button", {
      name: /bartowski\/Qwen2\.5-7B-Instruct-GGUF/i,
    });
    fireEvent.click(repoButton);

    await waitFor(() => expect(probes).toHaveLength(1));
    expect(await screen.findByText("Sweet-spot")).toBeVisible();

    // Select exceeding quant -> shows Install Anyway escape hatch.
    fireEvent.click(screen.getByRole("button", { name: /Q8_0/i }));
    const installAnyway = await screen.findByRole("button", {
      name: /Install Anyway/i,
    });
    fireEvent.click(installAnyway);

    await waitFor(() => expect(downloads).toHaveLength(1));
    expect(downloads[0]).toMatchObject({
      force_memory: true,
      hub: "huggingface",
      repo_id: "bartowski/Qwen2.5-7B-Instruct-GGUF",
      variant_id: "Q8_0",
    });
  });

  it("offers one hub control that filters search and picks the shorthand probe hub", async () => {
    const searchBodies: unknown[] = [];
    const { probes } = renderCustomPage({
      initialPath: `/t/${tenantId}/settings/models?computer=computer-mac&tab=custom`,
      onSearch: (body) => {
        searchBodies.push(body);
        return Response.json(searchFixture());
      },
    });

    const hubControl = await screen.findByRole("radiogroup", {
      name: "Model hub source",
    });
    expect(
      within(hubControl)
        .getAllByRole("radio")
        .map((radio) => radio.textContent),
    ).toEqual(["All hubs", "Hugging Face", "ModelScope"]);
    // No second hub picker elsewhere on the tab.
    expect(screen.queryByRole("button", { name: "ModelScope" })).toBeNull();

    // Under All hubs, a shorthand goes to Hugging Face and says how to change it.
    const input = screen.getByRole("textbox", {
      name: "Custom model URL or search query",
    });
    fireEvent.change(input, {
      target: { value: "Qwen/Qwen2.5-7B-Instruct-GGUF" },
    });
    expect(
      screen.getByText(
        "Probes Qwen/Qwen2.5-7B-Instruct-GGUF on Hugging Face. Choose ModelScope above to look there instead.",
      ),
    ).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Probe" }));
    await waitFor(() => expect(probes).toHaveLength(1));
    expect(probes[0]).toMatchObject({ hub: "huggingface" });

    // Choosing ModelScope filters search and moves the shorthand probe there.
    fireEvent.click(
      within(hubControl).getByRole("radio", { name: "ModelScope" }),
    );
    await waitFor(() =>
      expect(searchBodies.at(-1)).toMatchObject({ hub: "modelscope" }),
    );
    expect(
      screen.getByText("Probes Qwen/Qwen2.5-7B-Instruct-GGUF on ModelScope."),
    ).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Probe" }));
    await waitFor(() => expect(probes).toHaveLength(2));
    expect(probes[1]).toMatchObject({ hub: "modelscope" });

    // A pasted URL names its own hub whatever the control says.
    fireEvent.change(input, {
      target: {
        value: "https://huggingface.co/bartowski/Qwen2.5-7B-Instruct-GGUF",
      },
    });
    expect(
      screen.getByText(
        "Probes bartowski/Qwen2.5-7B-Instruct-GGUF on Hugging Face.",
      ),
    ).toBeVisible();
  });

  it("names private, gated, and misspelled repositories alike for HTTP 401, and restricted access for 403", async () => {
    let status = 401;
    let accessReason: "gated" | "not_found_or_private" | undefined;
    renderCustomPage({
      initialPath: `/t/${tenantId}/settings/models?computer=computer-mac&tab=custom`,
      onProbe: () =>
        Response.json({
          ...(accessReason ? { access_reason: accessReason } : {}),
          hub_http_status: status,
          outcome: "gated",
          repo: {
            hub: "huggingface",
            repo_id: "someone/misspelled-repo",
            url: "https://huggingface.co/someone/misspelled-repo",
          },
          token_provided: false,
        }),
    });
    const input = await screen.findByRole("textbox", {
      name: "Custom model URL or search query",
    });
    fireEvent.change(input, { target: { value: "someone/misspelled-repo" } });
    fireEvent.click(screen.getByRole("button", { name: "Probe" }));

    expect(
      await screen.findByRole("heading", {
        name: "Private, gated, or not found",
      }),
    ).toBeVisible();
    expect(screen.getByText(/the name may be misspelled/)).toBeVisible();

    status = 403;
    fireEvent.click(screen.getByRole("button", { name: "Probe" }));
    expect(
      await screen.findByRole("heading", { name: "Access restricted" }),
    ).toBeVisible();

    // Newer tools say which a 401 was.
    status = 401;
    accessReason = "not_found_or_private";
    fireEvent.click(screen.getByRole("button", { name: "Probe" }));
    expect(
      await screen.findByRole("heading", { name: "Private or not found" }),
    ).toBeVisible();
    accessReason = "gated";
    fireEvent.click(screen.getByRole("button", { name: "Probe" }));
    expect(
      await screen.findByRole("heading", { name: "Gated repository" }),
    ).toBeVisible();
  });

  it("lists quants smallest first and keeps a smaller-quant switch readable", async () => {
    const big = (id: string, gbSize: number) => ({
      ...readyProbeFixture().quant_variants![0]!,
      custom_model_id: `custom.hf.bartowski--qwen2.5-7b-instruct-gguf:${id}`,
      disk_ok: gbSize < 100,
      disk_required_bytes: gb(gbSize * 1.1),
      id,
      label: id,
      quant: id,
      total_download_bytes: gb(gbSize),
      weights_bytes: gb(gbSize),
    });
    renderCustomPage({
      initialPath: `/t/${tenantId}/settings/models?computer=computer-mac&tab=custom`,
      onProbe: () =>
        Response.json(
          readyProbeFixture({
            quant_variants: [
              big("Q8_0", 150),
              big("Q2_K", 3),
              big("Q4_K_M", 5),
              big("IQ1_S", 0.42),
            ],
            recommended_variant_id: "Q8_0",
            selected_quant_id: "Q8_0",
          }),
        ),
    });
    fireEvent.click(
      await screen.findByRole("button", {
        name: /^bartowski\/Qwen2\.5-7B-Instruct-GGUF/i,
      }),
    );
    const grid = (await screen.findByText(/Select quantization/i))
      .parentElement!;
    const labels = within(grid)
      .getAllByRole("button")
      .map((button) => button.querySelector(".truncate")?.textContent);
    expect(labels).toEqual(["IQ1_S", "Q2_K", "Q4_K_M", "Q8_0"]);
    // Below 1 GB the size reads in MB, so small quants don't all say "0.4 GB".
    expect(within(grid).getByText(/^430\.1 MB/)).toBeVisible();
    // Memory sits in its own unbreakable span instead of one wrapped string.
    expect(within(grid).getAllByText(/^~.* RAM$/)).toHaveLength(4);

    fireEvent.click(within(grid).getByRole("button", { name: /^Q8_0/ }));
    const switchButton = await screen.findByRole("button", {
      name: "Switch to Q4_K_M",
    });
    expect(switchButton.parentElement).toHaveTextContent(
      /download · needs .* free/,
    );
  });

  it("points the zh-CN catalog heading at the repositories on the left", async () => {
    await setLanguage("zh-CN");
    renderCustomPage({
      initialPath: `/t/${tenantId}/settings/models?computer=computer-mac&tab=custom`,
    });
    // "\u793e\u533a\u4ed3\u5e93" is the heading's start, "\u5de6\u4fa7" left, "\u53f3\u4fa7" right.
    const heading = await screen.findByRole("heading", {
      name: /\u793e\u533a\u4ed3\u5e93/,
    });
    expect(heading).toHaveTextContent("\u5de6\u4fa7");
    expect(heading).not.toHaveTextContent("\u53f3\u4fa7");
  });

  it("shows the first-install engine in the preflight and while downloading", async () => {
    const downloading = modelView(
      localModel({
        custom: {
          format: "gguf",
          hub: "huggingface",
          repo_id: "Qwen/Qwen2.5-0.5B-Instruct-GGUF",
          shard_count: 1,
          standby_on_restart: true,
          variant_id: "q4_k_m",
        },
        download: {
          done_bytes: gb(0.2),
          engine_total_bytes: gb(1),
          step: "download",
          total_bytes: gb(1.5),
        },
        download_bytes: gb(0.5),
        id: "custom.hf.qwen--qwen2.5-0.5b-instruct-gguf:q4_k_m",
        name: "Qwen2.5-0.5B-Instruct-GGUF",
        origin: "custom",
        quant: "q4_k_m",
        state: "downloading",
      }),
    );
    const probe = readyProbeFixture();
    renderCustomPage({
      initialPath: `/t/${tenantId}/settings/models?computer=computer-mac&tab=custom`,
      onProbe: () =>
        Response.json({
          ...probe,
          host: { ...probe.host!, engine_download_bytes: gb(1) },
        }),
      view: macView({ models: [...macView().models, downloading] }),
    });

    const cardNote = await screen.findByText(/Includes the local engine/);
    expect(cardNote).toHaveTextContent(
      "Includes the local engine (first install only): 1 GB",
    );
    // The size never breaks between number and unit.
    expect(within(cardNote).getByText("1 GB")).toHaveClass("whitespace-nowrap");

    fireEvent.click(
      await screen.findByRole("button", {
        name: /^bartowski\/Qwen2\.5-7B-Instruct-GGUF/i,
      }),
    );
    await waitFor(() =>
      expect(screen.getAllByText(/Includes the local engine/)).toHaveLength(2),
    );
    // The button names what the click will download, engine included.
    expect(
      screen.getByRole("button", {
        name: /Download & Install Q4_K_M \(5\.7 GB\)/,
      }),
    ).toBeInTheDocument();
  });

  it("explains a hub whose search changed, for one hub and for all hubs", async () => {
    let hub: "all" | "modelscope" = "all";
    renderCustomPage({
      initialPath: `/t/${tenantId}/settings/models?computer=computer-mac&tab=custom`,
      onSearch: () =>
        Response.json({
          ...searchFixture(),
          hub,
          results: hub === "all" ? searchFixture().results : [],
          warnings: [
            {
              code: "HUB_SCHEMA_DRIFT",
              detail: "ModelScope HTTP 400: Bad Request",
              hub: "modelscope",
            },
          ],
        }),
    });
    expect(
      await screen.findByText(
        "ModelScope changed its search in a way this version of Linger can't read. Showing results from the other hub.",
      ),
    ).toBeVisible();

    // Searching ModelScope alone leaves no other results to point to.
    hub = "modelscope";
    fireEvent.click(
      within(
        screen.getByRole("radiogroup", { name: "Model hub source" }),
      ).getByRole("radio", { name: "ModelScope" }),
    );
    expect(
      await screen.findByText(
        "ModelScope changed its search in a way this version of Linger can't read. Pasting a ModelScope repository link still works.",
      ),
    ).toBeVisible();
    expect(screen.queryByText(/HTTP 400/)).toBeNull();
  });

  it("shows the engine's own progress while the first download fetches it", async () => {
    const downloading = modelView(
      localModel({
        custom: {
          format: "gguf",
          hub: "huggingface",
          repo_id: "Qwen/Qwen2.5-0.5B-Instruct-GGUF",
          shard_count: 1,
          standby_on_restart: true,
          variant_id: "q4_k_m",
        },
        download: {
          done_bytes: gb(0.4),
          engine_done_bytes: gb(0.4),
          engine_total_bytes: gb(1),
          step: "download",
          total_bytes: gb(1.5),
        },
        download_bytes: gb(0.5),
        id: "custom.hf.qwen--qwen2.5-0.5b-instruct-gguf:q4_k_m",
        name: "Qwen2.5-0.5B-Instruct-GGUF",
        origin: "custom",
        quant: "q4_k_m",
        state: "downloading",
      }),
    );
    renderCustomPage({
      initialPath: `/t/${tenantId}/settings/models?computer=computer-mac&tab=custom`,
      view: macView({ models: [...macView().models, downloading] }),
    });
    expect(
      await screen.findByText(/Downloading the local engine first/),
    ).toHaveTextContent(
      "Downloading the local engine first (first install only): 0.4 GB / 1 GB",
    );
  });

  it("does not call checksum verification engine download progress", async () => {
    const verifying = modelView(
      localModel({
        custom: {
          format: "gguf",
          hub: "huggingface",
          repo_id: "Qwen/Qwen2.5-0.5B-Instruct-GGUF",
          shard_count: 1,
          standby_on_restart: true,
          variant_id: "q4_k_m",
        },
        download: {
          done_bytes: 0,
          engine_done_bytes: 0,
          engine_total_bytes: gb(1),
          step: "verify",
          total_bytes: gb(1.5),
        },
        download_bytes: gb(0.5),
        id: "custom.hf.qwen--qwen2.5-0.5b-instruct-gguf:q4_k_m",
        name: "Qwen2.5-0.5B-Instruct-GGUF",
        origin: "custom",
        quant: "q4_k_m",
        state: "downloading",
      }),
    );
    renderCustomPage({
      initialPath: `/t/${tenantId}/settings/models?computer=computer-mac&tab=custom`,
      view: macView({ models: [...macView().models, verifying] }),
    });
    expect(await screen.findByText(/Includes the local engine/)).toBeVisible();
    expect(screen.queryByText(/Downloading the local engine first/)).toBeNull();
  });

  it("brings the inspector into view when a probe returns", async () => {
    const scrolled: Element[] = [];
    const scrollIntoView = vi
      .spyOn(HTMLElement.prototype, "scrollIntoView")
      .mockImplementation(function (this: HTMLElement) {
        scrolled.push(this);
      });
    try {
      renderCustomPage({
        initialPath: `/t/${tenantId}/settings/models?computer=computer-mac&tab=custom`,
      });
      fireEvent.click(
        await screen.findByRole("button", {
          name: /^bartowski\/Qwen2\.5-7B-Instruct-GGUF/i,
        }),
      );
      expect(await screen.findByText("Sweet-spot")).toBeVisible();

      const inspector = screen.getByRole("complementary", {
        name: "Preflight and Quantization Inspector",
      });
      await waitFor(() => expect(scrolled).toContain(inspector));
      expect(scrollIntoView).toHaveBeenCalledWith({ block: "nearest" });
    } finally {
      scrollIntoView.mockRestore();
    }
  });

  it("marks a quant installed from the live snapshot, not the probe", async () => {
    const view = macView({
      models: [
        ...macView().models,
        modelView(
          localModel({
            custom: {
              format: "gguf",
              hub: "huggingface",
              repo_id: "bartowski/Qwen2.5-7B-Instruct-GGUF",
              shard_count: 1,
              standby_on_restart: true,
              variant_id: "Q4_K_M",
            },
            id: "custom.hf.bartowski--qwen2.5-7b-instruct-gguf:Q4_K_M",
            name: "Qwen2.5-7B-Instruct-GGUF",
            origin: "custom",
            quant: "Q4_K_M",
            state: "idle",
            verification: { status: "untested" },
          }),
        ),
      ],
    });
    // The probe fixture says Q4_K_M is not installed.
    renderCustomPage({
      initialPath: `/t/${tenantId}/settings/models?computer=computer-mac&tab=custom`,
      view,
    });

    fireEvent.click(
      await screen.findByRole("button", {
        name: /^bartowski\/Qwen2\.5-7B-Instruct-GGUF/i,
      }),
    );

    expect(
      await screen.findByRole("button", {
        name: "Q4_K_M is already installed",
      }),
    ).toBeDisabled();
  });

  it("lets a stopped download resume from a new probe", async () => {
    const view = macView({
      models: [
        ...macView().models,
        modelView(
          localModel({
            custom: {
              format: "gguf",
              hub: "huggingface",
              repo_id: "bartowski/Qwen2.5-7B-Instruct-GGUF",
              shard_count: 1,
              standby_on_restart: true,
              variant_id: "Q4_K_M",
            },
            error: { code: "NETWORK_UNAVAILABLE" },
            id: "custom.hf.bartowski--qwen2.5-7b-instruct-gguf:Q4_K_M",
            name: "Qwen2.5-7B-Instruct-GGUF",
            origin: "custom",
            quant: "Q4_K_M",
            state: "failed",
          }),
        ),
      ],
    });
    const { downloads } = renderCustomPage({
      initialPath: `/t/${tenantId}/settings/models?computer=computer-mac&tab=custom`,
      view,
    });

    fireEvent.click(
      await screen.findByRole("button", {
        name: /^bartowski\/Qwen2\.5-7B-Instruct-GGUF/i,
      }),
    );
    const download = await screen.findByRole("button", {
      name: /Download & Install Q4_K_M/i,
    });
    expect(download).toBeEnabled();
    fireEvent.click(download);
    await waitFor(() => expect(downloads).toHaveLength(1));
  });

  it("offers Resume and Discard for a stopped custom download", async () => {
    const stoppedEntry = modelView(
      localModel({
        custom: {
          format: "gguf",
          hub: "modelscope",
          repo_id: "Qwen/Qwen2.5-7B-Instruct-GGUF",
          shard_count: 2,
          standby_on_restart: true,
          variant_id: "q4_k_m",
        },
        download: {
          done_bytes: gb(1.4),
          step: "download",
          total_bytes: gb(4.4),
        },
        error: { code: "NETWORK_UNAVAILABLE" },
        id: "custom.ms.qwen--qwen2.5-7b-instruct-gguf:q4_k_m",
        name: "Qwen2.5-7B-Instruct-GGUF",
        origin: "custom",
        quant: "q4_k_m",
        state: "failed",
      }),
    );
    const { actions, downloads } = renderCustomPage({
      initialPath: `/t/${tenantId}/settings/models?computer=computer-mac&tab=custom`,
      view: macView({ models: [...macView().models, stoppedEntry] }),
    });

    expect(await screen.findByText("Download failed")).toBeVisible();
    fireEvent.click(
      screen.getByRole("button", {
        name: "Resume download Qwen/Qwen2.5-7B-Instruct-GGUF",
      }),
    );
    await waitFor(() => expect(downloads).toHaveLength(1));
    // No replace: the tool keeps the partial and continues it.
    expect(downloads[0]).toEqual({
      force_memory: false,
      hub: "modelscope",
      repo_id: "Qwen/Qwen2.5-7B-Instruct-GGUF",
      variant_id: "q4_k_m",
    });

    fireEvent.click(screen.getByRole("button", { name: "Discard download" }));
    await waitFor(() =>
      expect(actions).toContainEqual({
        body: { action: "cancel" },
        modelId: stoppedEntry.model.id,
      }),
    );
  });

  it("re-downloads a corrupt custom model as a clean copy", async () => {
    const corrupt = modelView(
      localModel({
        custom: {
          format: "gguf",
          hub: "huggingface",
          repo_id: "Qwen/Qwen2.5-0.5B-Instruct-GGUF",
          shard_count: 1,
          standby_on_restart: true,
          variant_id: "q4_k_m",
        },
        id: "custom.hf.qwen--qwen2.5-0.5b-instruct-gguf:q4_k_m",
        name: "Qwen2.5-0.5B-Instruct-GGUF",
        origin: "custom",
        quant: "q4_k_m",
        state: "idle",
        verification: {
          context_tokens: 4096,
          failure: {
            can_redownload: true,
            can_retry_lower_ctx: false,
            code: "CORRUPT_WEIGHTS",
            context_tokens: 4096,
            kind: "corrupt",
          },
          status: "failed",
        },
      }),
    );
    const { downloads } = renderCustomPage({
      initialPath: `/t/${tenantId}/settings/models?computer=computer-mac&tab=custom`,
      view: macView({ models: [...macView().models, corrupt] }),
    });

    fireEvent.click(
      (
        await screen.findAllByRole("button", {
          name: /Re-download Clean Copy/i,
        })
      )[0]!,
    );
    await waitFor(() => expect(downloads).toHaveLength(1));
    expect(downloads[0]).toEqual({
      force_memory: false,
      hub: "huggingface",
      replace: true,
      repo_id: "Qwen/Qwen2.5-0.5B-Instruct-GGUF",
      variant_id: "q4_k_m",
    });
  });

  it("shows a refused download beside the download button", async () => {
    renderCustomPage({
      initialPath: `/t/${tenantId}/settings/models?computer=computer-mac&tab=custom`,
      onDownload: () => teamHubErrorResponse(502, "LOCAL_MODEL_ACTION_FAILED"),
    });

    fireEvent.click(
      await screen.findByRole("button", {
        name: /bartowski\/Qwen2\.5-7B-Instruct-GGUF/i,
      }),
    );
    const download = await screen.findByRole("button", {
      name: /Download & Install Q4_K_M/i,
    });
    fireEvent.click(download);

    const error = await screen.findByRole("alert");
    expect(error).toHaveTextContent("The computer couldn't start this.");
    // The notice lives in the preflight panel with the button, not only at
    // the top of the page.
    expect(download.parentElement).toContainElement(error);
  });

  it("handles gated 401 unlock with transient token only (no demo button, no localStorage)", async () => {
    const { probes } = renderCustomPage({
      initialPath: `/t/${tenantId}/settings/models?computer=computer-mac&tab=custom`,
      onProbe: (body) => {
        const req = body as { token?: string };
        if (!req.token) {
          return Response.json({
            hub_http_status: 401,
            outcome: "gated",
            repo: {
              hub: "huggingface",
              repo_id: "meta-llama/Llama-3.1-8B-Instruct-GGUF",
              url: "https://huggingface.co/meta-llama/Llama-3.1-8B-Instruct-GGUF",
            },
            token_provided: false,
          } satisfies CustomModelProbeResponse);
        }
        return Response.json(
          readyProbeFixture({
            repo: {
              family: "llama",
              format: "gguf",
              gated: true,
              hub: "huggingface",
              repo_id: "meta-llama/Llama-3.1-8B-Instruct-GGUF",
              url: "https://huggingface.co/meta-llama/Llama-3.1-8B-Instruct-GGUF",
            },
            token_provided: true,
          }),
        );
      },
    });

    const input = await screen.findByLabelText(
      "Custom model URL or search query",
    );
    fireEvent.change(input, {
      target: {
        value: "https://huggingface.co/meta-llama/Llama-3.1-8B-Instruct-GGUF",
      },
    });
    fireEvent.click(screen.getByRole("button", { name: "Probe" }));

    expect(
      await screen.findByText("Private, gated, or not found"),
    ).toBeVisible();
    // Production UI must never include a demo token button.
    expect(screen.queryByRole("button", { name: /demo token/i })).toBeNull();

    const tokenInput = screen.getByLabelText("Read-only access token");
    fireEvent.change(tokenInput, {
      target: { value: "hf_transient_test_token_1234567890" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Unlock Repo" }));

    expect(await screen.findByText("Token unlocked")).toBeVisible();
    expect(probes).toHaveLength(2);
    expect(JSON.stringify(localStorage)).not.toContain(
      "hf_transient_test_token_1234567890",
    );
  });

  it("handles incompatible Safetensors repos with 1-click GGUF search escape", async () => {
    const searchBodies: unknown[] = [];
    renderCustomPage({
      initialPath: `/t/${tenantId}/settings/models?computer=computer-mac&tab=custom`,
      onProbe: () =>
        Response.json({
          outcome: "incompatible",
          reason: "raw_safetensors",
          repo: {
            format: "safetensors",
            hub: "huggingface",
            repo_id: "Qwen/Qwen2.5-7B-Instruct",
            url: "https://huggingface.co/Qwen/Qwen2.5-7B-Instruct",
          },
          suggested_search_query: "Qwen2.5-7B-Instruct GGUF",
        } satisfies CustomModelProbeResponse),
      onSearch: (body) => {
        searchBodies.push(body);
        return Response.json(searchFixture());
      },
    });

    const input = await screen.findByLabelText(
      "Custom model URL or search query",
    );
    fireEvent.change(input, {
      target: { value: "https://huggingface.co/Qwen/Qwen2.5-7B-Instruct" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Probe" }));

    expect(
      await screen.findByText("Incompatible raw Safetensors / PyTorch weights"),
    ).toBeVisible();
    fireEvent.click(
      screen.getByRole("button", {
        name: /Search community GGUF equivalents/i,
      }),
    );

    await waitFor(() =>
      expect(
        searchBodies.some(
          (entry) =>
            (entry as { query?: string; format?: string }).query ===
              "Qwen2.5-7B-Instruct GGUF" &&
            (entry as { format?: string }).format === "gguf",
        ),
      ).toBe(true),
    );
  });

  it("runs smoke test, retry ctx=2048 on OOM, and 1-click delete on unused custom models", async () => {
    const failedOomCustom = modelView(
      localModel({
        custom: {
          format: "gguf",
          hub: "modelscope",
          repo_id: "Qwen/Qwen2.5-32B-Instruct-GGUF",
          shard_count: 3,
          standby_on_restart: true,
          variant_id: "Q4_K_M",
        },
        download_bytes: gb(19.8),
        id: "custom.ms.qwen--qwen2.5-32b-instruct-gguf:Q4_K_M",
        name: "Qwen2.5-32B-Instruct-GGUF",
        origin: "custom",
        quant: "Q4_K_M",
        state: "idle",
        verification: {
          context_tokens: 4096,
          failure: {
            can_redownload: false,
            can_retry_lower_ctx: true,
            code: "OUT_OF_MEMORY",
            context_tokens: 4096,
            diagnostic_log: "[llama-server] failed to allocate KV buffer",
            kind: "oom",
          },
          status: "failed",
        },
      }),
    );

    const view = macView({
      models: [...macView().models, failedOomCustom],
    });

    const { actions } = renderCustomPage({
      initialPath: `/t/${tenantId}/settings/models?computer=computer-mac&tab=custom`,
      view,
    });

    const retryButtons = await screen.findAllByRole("button", {
      name: /Retry at ctx=2048/i,
    });
    fireEvent.click(retryButtons[0]!);

    await waitFor(() =>
      expect(actions).toContainEqual({
        body: { action: "smoke_test", context_tokens: 2048 },
        modelId: failedOomCustom.model.id,
      }),
    );

    const deleteButtons = screen.getAllByRole("button", {
      name: /Delete & Free/i,
    });
    fireEvent.click(deleteButtons[0]!);
    await waitFor(() =>
      expect(actions).toContainEqual({
        body: { action: "remove" },
        modelId: failedOomCustom.model.id,
      }),
    );
  });

  it("loads a verified custom model at the tool's context, not the smoke test's", async () => {
    const verifiedCustom = modelView(
      localModel({
        custom: {
          format: "gguf",
          hub: "huggingface",
          repo_id: "Qwen/Qwen2.5-0.5B-Instruct-GGUF",
          shard_count: 1,
          standby_on_restart: true,
          variant_id: "q4_k_m",
        },
        download_bytes: gb(0.5),
        id: "custom.hf.qwen--qwen2.5-0.5b-instruct-gguf:q4_k_m",
        name: "Qwen2.5-0.5B-Instruct-GGUF",
        origin: "custom",
        quant: "q4_k_m",
        state: "idle",
        verification: { context_tokens: 4096, status: "verified" },
      }),
    );
    const { actions } = renderCustomPage({
      initialPath: `/t/${tenantId}/settings/models?computer=computer-mac&tab=custom`,
      view: macView({ models: [...macView().models, verifiedCustom] }),
    });

    fireEvent.click(
      await screen.findByRole("button", { name: "Use for Agents" }),
    );

    // A 4096-token context cannot hold an Agent's prompt.
    await waitFor(() =>
      expect(actions).toContainEqual({
        body: { action: "load" },
        modelId: verifiedCustom.model.id,
      }),
    );
  });

  it("shows why a verified custom model failed to load", async () => {
    const failedLoad = modelView(
      localModel({
        custom: {
          format: "gguf",
          hub: "modelscope",
          repo_id: "Qwen/Qwen2.5-7B-Instruct-GGUF",
          shard_count: 2,
          standby_on_restart: true,
          variant_id: "q4_k_m",
        },
        error: { code: "HEALTH_CHECK_FAILED" },
        id: "custom.ms.qwen--qwen2.5-7b-instruct-gguf:q4_k_m",
        name: "Qwen2.5-7B-Instruct-GGUF",
        origin: "custom",
        quant: "q4_k_m",
        state: "failed",
        verification: { context_tokens: 4096, status: "verified" },
      }),
    );
    renderCustomPage({
      initialPath: `/t/${tenantId}/settings/models?computer=computer-mac&tab=custom`,
      view: macView({ models: [...macView().models, failedLoad] }),
    });

    expect(await screen.findByRole("alert")).toHaveTextContent(
      "The model started but didn't answer.",
    );
  });

  it("shows a helpful upgrade notice when the Computer returns LOCAL_MODELS_CUSTOM_UNSUPPORTED", async () => {
    renderCustomPage({
      initialPath: `/t/${tenantId}/settings/models?computer=computer-mac&tab=custom`,
      onSearch: () =>
        teamHubErrorResponse(409, "LOCAL_MODELS_CUSTOM_UNSUPPORTED"),
    });

    expect(
      await screen.findByText("Update Linger to install custom models"),
    ).toBeVisible();
  });

  it("lets an accepted_risk custom model force-load through MakeRoomDialog", async () => {
    const base = macView();
    const loadedCurated = modelView(
      localModel({
        id: "qwen3-4b:Q4_K_M",
        memory_bytes: gb(4),
        name: "Qwen3 4B",
        pool: "unified",
        state: "loaded",
      }),
    );
    const riskyCustom = modelView(
      localModel({
        custom: {
          accepted_risk: true,
          format: "gguf",
          hub: "huggingface",
          repo_id: "bartowski/Llama-3.3-70B-GGUF",
          shard_count: 3,
          standby_on_restart: true,
          variant_id: "Q4_K_M",
        },
        download_bytes: gb(18),
        id: "custom.hf.bartowski--llama-3.3-70b-gguf:Q4_K_M",
        memory_bytes: gb(20),
        name: "Llama 3.3 70B",
        origin: "custom",
        pool: "unified",
        quant: "Q4_K_M",
        state: "idle",
        verification: { context_tokens: 4096, status: "verified" },
      }),
    );
    const view: LocalModelsView = {
      ...base,
      models: [loadedCurated, riskyCustom],
      pools: [
        {
          holders: [
            {
              bytes: gb(4),
              id: loadedCurated.model.id,
              kind: "model",
              name: "Qwen3 4B",
            },
          ],
          id: "unified",
          kind: "unified",
          total_bytes: gb(16),
          used_bytes: gb(10),
        },
      ],
    };
    const { actions } = renderCustomPage({
      initialPath: `/t/${tenantId}/settings/models?computer=computer-mac&tab=custom`,
      view,
    });

    fireEvent.click(
      await screen.findByRole("button", { name: "Use for Agents" }),
    );
    const dialog = await screen.findByRole("dialog", {
      name: "Not enough memory",
    });
    fireEvent.click(
      within(dialog).getByRole("button", { name: "Start anyway" }),
    );

    await waitFor(() =>
      expect(actions).toContainEqual({
        body: {
          action: "load",
          force: true,
        },
        modelId: riskyCustom.model.id,
      }),
    );
  });

  it("offers Start anyway for a tight-headroom verified custom model on unified memory and uses requiredLoadBytes after refresh", async () => {
    const base = macView();
    const tightCustom = modelView(
      localModel({
        custom: {
          format: "gguf",
          hub: "huggingface",
          repo_id: "bartowski/Qwen2.5-14B-GGUF",
          shard_count: 1,
          standby_on_restart: true,
          variant_id: "Q4_K_M",
        },
        download_bytes: gb(9),
        id: "custom.hf.bartowski--qwen2.5-14b-gguf:Q4_K_M",
        memory_bytes: gb(12),
        minimum_memory_bytes: gb(8),
        name: "Qwen2.5 14B",
        origin: "custom",
        pool: "unified",
        quant: "Q4_K_M",
        state: "idle",
        verification: { context_tokens: 4096, status: "verified" },
      }),
    );
    let freeBytes = gb(5);
    const buildView = (): LocalModelsView => ({
      ...base,
      models: [tightCustom],
      pools: [
        {
          holders: [],
          id: "unified",
          kind: "unified",
          total_bytes: gb(16),
          used_bytes: gb(16) - freeBytes,
        },
      ],
    });
    const { actions, queryClient } = renderCustomPage({
      getView: buildView,
      initialPath: `/t/${tenantId}/settings/models?computer=computer-mac&tab=custom`,
    });

    fireEvent.click(
      await screen.findByRole("button", { name: "Use for Agents" }),
    );
    const dialog = await screen.findByRole("dialog", {
      name: "Not enough memory",
    });
    expect(
      within(dialog).queryByRole("button", { name: "Start" }),
    ).not.toBeInTheDocument();
    expect(
      within(dialog).getByRole("button", { name: "Start anyway" }),
    ).toBeEnabled();

    // Free memory rises above minimum_memory_bytes (8 GB) while staying below full memory_bytes (12 GB).
    freeBytes = gb(9);
    await queryClient.invalidateQueries({
      queryKey: ["teamhub", tenantId, "local-models", "computer-mac"],
    });
    await waitFor(() =>
      expect(
        within(dialog).getByRole("button", { name: "Start" }),
      ).toBeEnabled(),
    );
    fireEvent.click(within(dialog).getByRole("button", { name: "Start" }));
    await waitFor(() =>
      expect(actions).toContainEqual({
        body: { action: "load" },
        modelId: tightCustom.model.id,
      }),
    );
  });

  it("handles 409 LOCAL_MODEL_NO_ROOM with can_force in CustomModelHubTab", async () => {
    const base = macView();
    const verifiedCustom = modelView(
      localModel({
        custom: {
          format: "gguf",
          hub: "huggingface",
          repo_id: "bartowski/Qwen2.5-7B-Instruct-GGUF",
          shard_count: 1,
          standby_on_restart: true,
          variant_id: "Q4_K_M",
        },
        download_bytes: gb(4.7),
        id: "custom.hf.bartowski--qwen2.5-7b-instruct-gguf:Q4_K_M",
        memory_bytes: gb(6),
        name: "Qwen2.5 7B",
        origin: "custom",
        pool: "unified",
        quant: "Q4_K_M",
        state: "idle",
        verification: { context_tokens: 4096, status: "verified" },
      }),
    );
    let refusedOnce = false;
    const { actions } = renderCustomPage({
      initialPath: `/t/${tenantId}/settings/models?computer=computer-mac&tab=custom`,
      onAction: (body) => {
        if (!refusedOnce && !(body as { force?: boolean }).force) {
          refusedOnce = true;
          return Response.json(
            {
              error: {
                code: "LOCAL_MODEL_NO_ROOM",
                details: [
                  { field: "can_force", reason: "true" },
                  { field: "need_bytes", reason: String(gb(6)) },
                  { field: "free_bytes", reason: String(gb(4)) },
                ],
                message: "No room to load model",
                request_id: "test-local-model-no-room",
              },
            },
            { status: 409 },
          );
        }
        return undefined;
      },
      view: {
        ...base,
        models: [verifiedCustom],
        pools: [
          {
            holders: [],
            id: "unified",
            kind: "unified",
            total_bytes: gb(16),
            used_bytes: gb(4),
          },
        ],
      },
    });

    fireEvent.click(
      await screen.findByRole("button", { name: "Use for Agents" }),
    );
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent(/2 GB/);
    fireEvent.click(
      within(alert).getByRole("button", { name: "Start anyway" }),
    );

    await waitFor(() =>
      expect(actions).toContainEqual({
        body: { action: "load", force: true },
        modelId: verifiedCustom.model.id,
      }),
    );
  });

  it.each([
    {
      label: "byok",
      modelSourceStatus: {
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
        runtime: "pi",
        runtime_model: "localmodels-byok/vendor/model",
      },
    },
    {
      label: "subscription",
      modelSourceStatus: {
        byok: { configured: false, key_saved: false },
        mode: "subscription",
        runtime: "claude",
        runtime_model: "",
      },
    },
  ])(
    "switches a loaded custom model to local Agents when Computer mode is $label",
    async ({ modelSourceStatus }) => {
      const loadedCustom = modelView(
        localModel({
          custom: {
            format: "gguf",
            hub: "huggingface",
            repo_id: "bartowski/Qwen2.5-7B-Instruct-GGUF",
            shard_count: 1,
            standby_on_restart: true,
            variant_id: "Q4_K_M",
          },
          download_bytes: gb(4.7),
          id: "custom.hf.bartowski--qwen2.5-7b-instruct-gguf:Q4_K_M",
          name: "Qwen2.5 7B",
          origin: "custom",
          pi_model: "localmodels-lib-custom-qwen2.5-7b/Qwen2.5-7B-Q4_K_M.gguf",
          quant: "Q4_K_M",
          state: "loaded",
          verification: { context_tokens: 4096, status: "verified" },
        }),
      );
      const { actions, switches } = renderCustomPage({
        initialPath: `/t/${tenantId}/settings/models?computer=computer-mac&tab=custom`,
        modelSourceStatus,
        view: macView({ models: [loadedCustom] }),
      });

      const switchButton = await screen.findByRole("button", {
        name: "Use for Agents",
      });
      expect(screen.queryByText(/Active for Agents/u)).not.toBeInTheDocument();

      fireEvent.click(switchButton);

      await waitFor(() =>
        expect(switches).toContainEqual({
          local_model_id: loadedCustom.model.id,
          mode: "local",
        }),
      );
      expect(actions).toEqual([]);
      expect(await screen.findByText(/Active for Agents/u)).toBeVisible();
      expect(
        screen.queryByRole("button", { name: "Use for Agents" }),
      ).not.toBeInTheDocument();
    },
  );

  it("gates Active for Agents and Use for Agents on status.runtime_model in local mode", async () => {
    const loadedCustom = modelView(
      localModel({
        custom: {
          format: "gguf",
          hub: "huggingface",
          repo_id: "bartowski/Qwen2.5-7B-Instruct-GGUF",
          shard_count: 1,
          standby_on_restart: true,
          variant_id: "Q4_K_M",
        },
        download_bytes: gb(4.7),
        id: "custom.hf.bartowski--qwen2.5-7b-instruct-gguf:Q4_K_M",
        name: "Qwen2.5 7B",
        origin: "custom",
        pi_model: "localmodels-lib-custom-qwen2.5-7b/Qwen2.5-7B-Q4_K_M.gguf",
        quant: "Q4_K_M",
        state: "loaded",
        verification: { context_tokens: 4096, status: "verified" },
      }),
    );

    // Local mode with no runtime_model set yet must still allow switching.
    const { switches } = renderCustomPage({
      initialPath: `/t/${tenantId}/settings/models?computer=computer-mac&tab=custom`,
      modelSourceStatus: { mode: "local", runtime: "pi" },
      view: macView({ models: [loadedCustom] }),
    });

    const switchButton = await screen.findByRole("button", {
      name: "Use for Agents",
    });
    expect(screen.queryByText(/Active for Agents/u)).not.toBeInTheDocument();

    fireEvent.click(switchButton);
    await waitFor(() =>
      expect(switches).toContainEqual({
        local_model_id: loadedCustom.model.id,
        mode: "local",
      }),
    );
    expect(await screen.findByText(/Active for Agents/u)).toBeVisible();
    expect(
      screen.queryByRole("button", { name: "Use for Agents" }),
    ).not.toBeInTheDocument();

    cleanup();

    // Local mode already pointing at this custom model (even with legacy prefix)
    // shows Active for Agents and hides the switch button.
    renderCustomPage({
      initialPath: `/t/${tenantId}/settings/models?computer=computer-mac&tab=custom`,
      modelSourceStatus: {
        mode: "local",
        runtime: "pi",
        runtime_model:
          "localmodels-library/localmodels-lib-custom-qwen2.5-7b/Qwen2.5-7B-Q4_K_M.gguf",
      },
      view: macView({ models: [loadedCustom] }),
    });

    expect(await screen.findByText(/Active for Agents/u)).toBeVisible();
    expect(
      screen.queryByRole("button", { name: "Use for Agents" }),
    ).not.toBeInTheDocument();
  });

  it("surfaces a refused Resume download error when no preflight panel is mounted", async () => {
    const stoppedCustom = modelView(
      localModel({
        custom: {
          format: "gguf",
          hub: "huggingface",
          repo_id: "meta-llama/Llama-3.2-3B-Instruct-GGUF",
          shard_count: 1,
          standby_on_restart: true,
          variant_id: "Q4_K_M",
        },
        download: {
          done_bytes: gb(1.1),
          step: "download",
          total_bytes: gb(2.2),
        },
        download_bytes: gb(2.2),
        error: { code: "HUB_AUTH_REQUIRED" },
        id: "custom.hf.meta-llama--llama-3.2-3b-instruct-gguf:Q4_K_M",
        name: "Llama 3.2 3B",
        origin: "custom",
        quant: "Q4_K_M",
        state: "failed",
      }),
    );

    renderCustomPage({
      initialPath: `/t/${tenantId}/settings/models?computer=computer-mac&tab=custom`,
      onDownload: () =>
        teamHubErrorResponse(409, "LOCAL_MODEL_HUB_AUTH_REQUIRED"),
      view: macView({ models: [stoppedCustom] }),
    });

    fireEvent.click(
      await screen.findByRole("button", {
        name: "Resume download meta-llama/Llama-3.2-3B-Instruct-GGUF",
      }),
    );

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent(/Llama 3\.2 3B/u);
    expect(alert).toHaveTextContent(/access token|token|sign in|gated/iu);
  });

  it("routes a refused Re-download Clean Copy error to the top banner rather than an unrelated probed repo", async () => {
    const corruptCustom = modelView(
      localModel({
        custom: {
          format: "gguf",
          hub: "modelscope",
          repo_id: "Qwen/Qwen2.5-3B-Instruct-GGUF",
          shard_count: 1,
          standby_on_restart: true,
          variant_id: "Q4_K_M",
        },
        download_bytes: gb(2.1),
        id: "custom.ms.qwen--qwen2.5-3b-instruct-gguf:Q4_K_M",
        name: "Qwen2.5 3B Corrupt",
        origin: "custom",
        quant: "Q4_K_M",
        state: "idle",
        verification: {
          context_tokens: 4096,
          failure: {
            can_redownload: true,
            can_retry_lower_ctx: false,
            code: "CORRUPT_WEIGHTS",
            context_tokens: 4096,
            kind: "corrupt",
          },
          status: "failed",
        },
      }),
    );

    renderCustomPage({
      initialPath: `/t/${tenantId}/settings/models?computer=computer-mac&tab=custom`,
      onDownload: () =>
        teamHubErrorResponse(409, "LOCAL_MODEL_DISK_INSUFFICIENT"),
      view: macView({ models: [corruptCustom] }),
    });

    // Probe a different repository in the right-hand inspector first.
    fireEvent.click(
      await screen.findByRole("button", { name: /Qwen2\.5-7B-Instruct-GGUF/u }),
    );
    const inspector = screen.getByRole("complementary");
    await within(inspector).findByRole("button", {
      name: /Download & Install Q4_K_M/i,
    });

    // Click Re-download Clean Copy on the installed corrupt card (outside preflight).
    const redownloadButtons = screen.getAllByRole("button", {
      name: "Re-download Clean Copy",
    });
    fireEvent.click(redownloadButtons[0]!);

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent(/Qwen2\.5 3B Corrupt/u);
    expect(alert).toHaveTextContent(/disk|space/iu);
    expect(within(inspector).queryByRole("alert")).not.toBeInTheDocument();
  });
});
