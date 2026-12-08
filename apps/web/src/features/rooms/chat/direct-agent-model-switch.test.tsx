import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { describe, expect, it, vi } from "vitest";

import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";
import { localModelsQueryKey } from "@/features/local-models/local-models-queries";
import {
  gb,
  labView,
  localModel,
  macView,
  modelView,
} from "@/features/local-models/local-models-test-support";
import type { TestRouteHandler } from "@/test/teamhub-test-server";
import type {
  TeamHubTenantAgent,
  TeamHubTenantAgentUpdateInput,
} from "@/features/teamhub/teamhub-types";

import { DirectAgentModelSwitch } from "./direct-agent-model-switch";

const runtimeModels = [
  {
    allowed_reasoning_effort: ["low", "medium", "high"],
    id: "gpt-5.4",
    label: "5.4 Sol",
  },
  {
    allowed_reasoning_effort: ["low", "high"],
    id: "gpt-5.4-luna",
    label: "5.4 Luna",
  },
];

describe("Direct Agent runtime settings", () => {
  it("hides the entry from another Agent sponsor", () => {
    renderSwitch({ currentActorId: "someone-else" });
    expect(screen.queryByRole("button")).toBeNull();
  });
  it("keeps one summary entry and saves only after confirming the full dialog", async () => {
    const updateTenantAgent = vi.fn(({ body }: { body: unknown }) => ({
      ...localAgent(),
      runtime: (body as TeamHubTenantAgentUpdateInput).runtime!,
      configuration_revision: 5,
    }));
    renderSwitch({ updateTenantAgent });
    fireEvent.click(
      await screen.findByRole("button", { name: "5.4 Sol · Thinking: Medium" }),
    );
    expect(screen.queryByRole("status")).toBeNull();
    expect(
      await screen.findByRole("dialog", { name: "Runtime settings" }),
    ).toBeVisible();
    await waitFor(() =>
      expect(
        screen.getByRole("combobox", { name: "Agent runtime" }),
      ).toHaveTextContent("Codex"),
    );
    fireEvent.click(screen.getByRole("combobox", { name: "Agent model" }));
    fireEvent.click(await screen.findByRole("option", { name: /5\.4 Luna/u }));
    fireEvent.click(
      screen.getByRole("combobox", { name: "Agent thinking depth" }),
    );
    fireEvent.click(await screen.findByRole("option", { name: "High" }));
    expect(updateTenantAgent).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Save Runtime" }));
    await waitFor(() =>
      expect(updateTenantAgent).toHaveBeenCalledWith(
        expect.objectContaining({
          params: { tenantId: "tenant-northstar", agentId: "actor-sol" },
          body: {
            expected_configuration_revision: 4,
            runtime: {
              model: "gpt-5.4-luna",
              reasoning_effort: "high",
              placement: {
                type: "local",
                computer_id: "computer-1",
                workspace_grant_id: "grant-1",
                runtime_type: "codex",
              },
            },
          },
        }),
      ),
    );
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });
  it("keeps the composer pill clean and moves thinking depth into the tooltip and aria-label", async () => {
    renderSwitch({});
    const trigger = await screen.findByRole("button", {
      name: "5.4 Sol · Thinking: Medium",
    });
    const label = within(trigger).getByText("5.4 Sol");
    expect(label).toHaveClass("agent-model-switch-trigger-label");
    expect(trigger).toHaveTextContent("5.4 Sol");
    expect(trigger).not.toHaveTextContent("Medium");
    expect(trigger).toHaveAttribute("title", "5.4 Sol · Thinking: Medium");
    expect(
      trigger.querySelector(".agent-model-switch-trigger-chevron"),
    ).not.toBeNull();
    // Hovering and focusing silently preloads without rendering inline loading text.
    fireEvent.pointerEnter(trigger);
    fireEvent.focus(trigger);
    expect(screen.queryByRole("status")).toBeNull();
  });
  it("allows inspecting while busy but disables saving", async () => {
    const updateTenantAgent = vi.fn();
    renderSwitch({ updateTenantAgent, busy: true });
    fireEvent.click(
      await screen.findByRole("button", { name: "5.4 Sol · Thinking: Medium" }),
    );
    // The settings dialog is a lazy chunk on its first open.
    expect(
      await screen.findByRole("button", { name: "Save Runtime" }),
    ).toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(updateTenantAgent).not.toHaveBeenCalled();
  });

  it("resolves Bifrost localmodels-library model names from local-models before Pi lists them", async () => {
    const base = localAgent();
    const piAgent: TeamHubTenantAgent = {
      ...base,
      runtime: {
        model: "localmodels-library/qwen3-coder-30b",
        placement: {
          computer_id: "computer-1",
          runtime_type: "pi",
          type: "local",
          workspace_grant_id: "grant-1",
        },
      },
    };
    const runtime = createTestTeamHubRuntime();
    runtime.server.on("GET", "/v0/tenants/{tenantId}/local-computers", () => ({
      items: [
        {
          computer_id: "computer-1",
          display_name: "Computer",
          runtimes: [{ models: [], status: "ready", type: "pi" }],
          status: "online",
          workspace_grants: [
            {
              grant_id: "grant-1",
              label: "Workspace",
              mode: "workspace-write",
            },
          ],
        },
      ],
    }));
    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/local-computers/{computerId}/local-models",
      () => labView(),
    );

    render(
      <MemoryRouter>
        <QueryClientProvider
          client={
            new QueryClient({
              defaultOptions: { queries: { retry: false } },
            })
          }
        >
          <DirectAgentModelSwitch
            client={runtime.client}
            currentActorId="actor-jenny"
            registration={piAgent}
            tenantId="tenant-northstar"
          />
        </QueryClientProvider>
      </MemoryRouter>,
    );

    expect(
      await screen.findByRole("button", { name: "Qwen3 Coder 30B" }),
    ).toBeVisible();
  });

  it("annotates dual-engine Mac local Pi models with engine labels on the trigger and in Runtime settings", async () => {
    const base = localAgent();
    const polyPiModel = "localmodels-lib-inkling-2-mini-q4-poly/Inkling-2-Mini";
    const llamaPiModel = "localmodels-lib-inkling-2-mini/Inkling-2-Mini";
    const piAgent: TeamHubTenantAgent = {
      ...base,
      runtime: {
        model: polyPiModel,
        placement: {
          computer_id: "computer-mac",
          runtime_type: "pi",
          type: "local",
          workspace_grant_id: "grant-1",
        },
      },
    };
    const runtime = createTestTeamHubRuntime();
    runtime.server.on("GET", "/v0/tenants/{tenantId}/local-computers", () => ({
      items: [
        {
          computer_id: "computer-mac",
          display_name: "Mac Studio",
          platform: "darwin",
          runtimes: [
            {
              models: [
                {
                  id: llamaPiModel,
                  label: "Inkling 2 Mini (UD-Q4_K_M)",
                },
                {
                  id: polyPiModel,
                  label: "Inkling 2 Mini (UD-Q4_K_XL) · PolyStrata",
                },
              ],
              status: "ready",
              type: "pi",
            },
          ],
          status: "online",
          workspace_grants: [
            {
              grant_id: "grant-1",
              label: "Workspace",
              mode: "workspace-write",
            },
          ],
        },
      ],
    }));
    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/local-computers/{computerId}/local-models",
      () =>
        macView({
          models: [
            modelView(
              localModel({
                engine: "llama.cpp",
                engine_label: "llama.cpp b12588 · Metal",
                fit: "unified",
                id: "inkling-2-mini:UD-Q4_K_M",
                memory_bytes: gb(26.2),
                name: "Inkling 2 Mini (UD-Q4_K_M)",
                pi_model: llamaPiModel,
                pool: "unified",
                quant: "UD-Q4_K_M",
                state: "idle",
              }),
            ),
            modelView(
              localModel({
                engine: "polystrata",
                engine_label: "PolyStrata 0.2.20-poly.9 · Metal",
                fit: "unified",
                id: "inkling-2-mini-q4-poly:UD-Q4_K_XL",
                memory_bytes: gb(26.2),
                name: "Inkling 2 Mini (UD-Q4_K_XL) · PolyStrata",
                pi_model: polyPiModel,
                pool: "unified",
                quant: "UD-Q4_K_XL",
                state: "loaded",
              }),
            ),
          ],
        }),
    );

    render(
      <MemoryRouter>
        <QueryClientProvider
          client={
            new QueryClient({
              defaultOptions: { queries: { retry: false } },
            })
          }
        >
          <DirectAgentModelSwitch
            client={runtime.client}
            currentActorId="actor-jenny"
            registration={piAgent}
            tenantId="tenant-northstar"
          />
        </QueryClientProvider>
      </MemoryRouter>,
    );

    const trigger = await screen.findByRole("button", {
      name: "Inkling 2 Mini (UD-Q4_K_XL) · PolyStrata",
    });
    expect(trigger).toBeVisible();
    const labelSpan = within(trigger).getByText("Inkling 2 Mini (UD-Q4_K_XL)");
    expect(labelSpan).toHaveClass("agent-model-switch-trigger-label");
    expect(labelSpan).not.toHaveTextContent("PolyStrata");
    const engineSpan = within(trigger).getByText("· PolyStrata");
    expect(engineSpan).toHaveClass("agent-model-switch-trigger-engine");
    expect(engineSpan).toHaveAttribute("data-engine", "polystrata");

    fireEvent.click(trigger);
    await screen.findByRole("dialog", { name: "Runtime settings" });
    const modelCombo = screen.getByRole("combobox", { name: "Agent model" });
    await waitFor(() => expect(modelCombo).toHaveTextContent("PolyStrata"));
    fireEvent.click(modelCombo);

    const llamaOption = await screen.findByRole("option", {
      name: /Inkling 2 Mini \(UD-Q4_K_M\).*llama\.cpp/u,
    });
    const polyOption = screen.getByRole("option", {
      name: /Inkling 2 Mini \(UD-Q4_K_XL\).*PolyStrata/u,
    });
    expect(llamaOption).toBeVisible();
    expect(polyOption).toBeVisible();
  });

  it("shows the localized Custom badge on the trigger and Runtime settings without quant or state pills", async () => {
    const base = localAgent();
    const customPiModel = "localmodels-library/custom-qwen-7b";
    const piAgent: TeamHubTenantAgent = {
      ...base,
      runtime: {
        model: customPiModel,
        placement: {
          computer_id: "computer-1",
          runtime_type: "pi",
          type: "local",
          workspace_grant_id: "grant-1",
        },
      },
    };
    const runtime = createTestTeamHubRuntime();
    runtime.server.on("GET", "/v0/tenants/{tenantId}/local-computers", () => ({
      items: [
        {
          computer_id: "computer-1",
          display_name: "Computer",
          runtimes: [
            {
              models: [
                {
                  id: customPiModel,
                  label: "Qwen2.5-7B-Instruct-GGUF",
                },
              ],
              status: "ready",
              type: "pi",
            },
          ],
          status: "online",
          workspace_grants: [
            {
              grant_id: "grant-1",
              label: "Workspace",
              mode: "workspace-write",
            },
          ],
        },
      ],
    }));
    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/local-computers/{computerId}/local-models",
      () =>
        labView({
          models: [
            ...labView().models,
            modelView(
              localModel({
                id: "custom.hf.bartowski--qwen2.5-7b-instruct-gguf:Q4_K_M",
                name: "Qwen2.5-7B-Instruct-GGUF",
                origin: "custom",
                pi_model: customPiModel,
                quant: "Q4_K_M",
                state: "loaded",
                verification: { status: "verified" },
              }),
            ),
          ],
        }),
    );

    render(
      <MemoryRouter>
        <QueryClientProvider
          client={
            new QueryClient({
              defaultOptions: { queries: { retry: false } },
            })
          }
        >
          <DirectAgentModelSwitch
            client={runtime.client}
            currentActorId="actor-jenny"
            registration={piAgent}
            tenantId="tenant-northstar"
          />
        </QueryClientProvider>
      </MemoryRouter>,
    );

    const trigger = await screen.findByRole("button", {
      name: /Qwen2\.5-7B-Instruct-GGUF/i,
    });
    expect(await within(trigger).findByText("Custom")).toBeVisible();

    fireEvent.click(trigger);
    await screen.findByRole("dialog", { name: "Runtime settings" });
    const modelCombo = screen.getByRole("combobox", { name: "Agent model" });
    await waitFor(() => expect(modelCombo).toHaveTextContent("Custom"));
    expect(modelCombo).not.toHaveTextContent("Q4_K_M");
    expect(modelCombo).not.toHaveTextContent(/Running|Standby/i);

    fireEvent.click(modelCombo);
    const customOption = await screen.findByRole("option", {
      name: /Qwen2\.5-7B-Instruct-GGUF/i,
    });
    expect(within(customOption).getByText("Custom")).toBeVisible();
    expect(customOption).not.toHaveTextContent("Q4_K_M");
    expect(customOption).not.toHaveTextContent(/Running|Standby/i);
  });

  it.each(["pi-default", "localmodels/localmodels-agent"])(
    "resolves engine suffix for %s selector via the matched Pi catalog model",
    async (selectorModel) => {
      const base = localAgent();
      const polyPiModel =
        "localmodels-lib-inkling-2-mini-q4-poly/Inkling-2-Mini";
      const llamaPiModel = "localmodels-lib-inkling-2-mini/Inkling-2-Mini";
      const piAgent: TeamHubTenantAgent = {
        ...base,
        runtime: {
          model: selectorModel,
          placement: {
            computer_id: "computer-mac",
            runtime_type: "pi",
            type: "local",
            workspace_grant_id: "grant-1",
          },
        },
      };
      const runtime = createTestTeamHubRuntime();
      runtime.server.on(
        "GET",
        "/v0/tenants/{tenantId}/local-computers",
        () => ({
          items: [
            {
              computer_id: "computer-mac",
              display_name: "Mac Studio",
              platform: "darwin",
              runtimes: [
                {
                  models: [
                    {
                      id: llamaPiModel,
                      is_default: false,
                      label: "Inkling 2 Mini (UD-Q4_K_M)",
                    },
                    {
                      id: polyPiModel,
                      is_default: true,
                      label: "Inkling 2 Mini (UD-Q4_K_XL) · PolyStrata",
                    },
                  ],
                  status: "ready",
                  type: "pi",
                },
              ],
              status: "online",
              workspace_grants: [
                {
                  grant_id: "grant-1",
                  label: "Workspace",
                  mode: "workspace-write",
                },
              ],
            },
          ],
        }),
      );
      runtime.server.on(
        "GET",
        "/v0/tenants/{tenantId}/local-computers/{computerId}/local-models",
        () =>
          macView({
            models: [
              modelView(
                localModel({
                  engine: "llama.cpp",
                  engine_label: "llama.cpp b12588 · Metal",
                  fit: "unified",
                  id: "inkling-2-mini:UD-Q4_K_M",
                  memory_bytes: gb(26.2),
                  name: "Inkling 2 Mini (UD-Q4_K_M)",
                  pi_model: llamaPiModel,
                  pool: "unified",
                  quant: "UD-Q4_K_M",
                  state: "idle",
                }),
              ),
              modelView(
                localModel({
                  engine: "polystrata",
                  engine_label: "PolyStrata 0.2.20-poly.9 · Metal",
                  fit: "unified",
                  id: "inkling-2-mini-q4-poly:UD-Q4_K_XL",
                  memory_bytes: gb(26.2),
                  name: "Inkling 2 Mini (UD-Q4_K_XL) · PolyStrata",
                  pi_model: polyPiModel,
                  pool: "unified",
                  quant: "UD-Q4_K_XL",
                  state: "loaded",
                }),
              ),
            ],
          }),
      );

      render(
        <MemoryRouter>
          <QueryClientProvider
            client={
              new QueryClient({
                defaultOptions: { queries: { retry: false } },
              })
            }
          >
            <DirectAgentModelSwitch
              client={runtime.client}
              currentActorId="actor-jenny"
              registration={piAgent}
              tenantId="tenant-northstar"
            />
          </QueryClientProvider>
        </MemoryRouter>,
      );

      expect(
        await screen.findByRole("button", {
          name: "Inkling 2 Mini (UD-Q4_K_XL) · PolyStrata",
        }),
      ).toBeVisible();
    },
  );

  it("displays clean display_name on narrow trigger with full runtime tooltip for local Pi models", async () => {
    const base = localAgent();
    const piAgent: TeamHubTenantAgent = {
      ...base,
      runtime: {
        model: "localmodels-lib-inkling-2-mini-gsq-iq3s-poly/Inkling-2-Mini",
        placement: {
          computer_id: "computer-1",
          runtime_type: "pi",
          type: "local",
          workspace_grant_id: "grant-1",
        },
        reasoning_effort: "medium",
      },
    };
    const runtime = createTestTeamHubRuntime();
    runtime.server.on("GET", "/v0/tenants/{tenantId}/local-computers", () => ({
      items: [
        {
          computer_id: "computer-1",
          display_name: "Desktop GPU",
          runtimes: [
            {
              models: [
                {
                  id: "localmodels-lib-inkling-2-mini-gsq-iq3s-poly/Inkling-2-Mini",
                  label: "Inkling 2 Mini (GSQ-RCO-IQ3_S) · PolyStrata",
                },
              ],
              status: "ready",
              type: "pi",
            },
          ],
          status: "online",
          workspace_grants: [
            {
              grant_id: "grant-1",
              label: "Workspace",
              mode: "workspace-write",
            },
          ],
        },
      ],
    }));
    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/local-computers/{computerId}/local-models",
      () => ({
        ...labView(),
        models: [
          {
            model: {
              ...labView().models[0]!.model,
              context_tokens: 131_072,
              display_name: "Inkling 2 Mini",
              engine: "polystrata",
              engine_display_name: "PolyStrata",
              id: "inkling-2-mini-gsq-iq3s-poly:GSQ-RCO-IQ3_S",
              name: "Inkling 2 Mini (GSQ-RCO-IQ3_S) · PolyStrata",
              pi_model:
                "localmodels-lib-inkling-2-mini-gsq-iq3s-poly/Inkling-2-Mini",
              quant: "GSQ-RCO-IQ3_S",
              quant_fidelity: "high_fidelity_compact",
              state: "loaded",
            },
            used_by: [],
          },
        ],
      }),
    );

    render(
      <MemoryRouter>
        <QueryClientProvider
          client={
            new QueryClient({
              defaultOptions: { queries: { retry: false } },
            })
          }
        >
          <DirectAgentModelSwitch
            client={runtime.client}
            currentActorId="actor-jenny"
            registration={piAgent}
            tenantId="tenant-northstar"
          />
        </QueryClientProvider>
      </MemoryRouter>,
    );

    const trigger = await screen.findByRole("button", {
      name: "Inkling 2 Mini · PolyStrata · Thinking: Medium",
    });
    expect(within(trigger).getByText("Inkling 2 Mini")).toHaveClass(
      "agent-model-switch-trigger-label",
    );
    expect(trigger).not.toHaveTextContent("Medium");
    expect(trigger).toHaveAttribute(
      "title",
      "Inkling 2 Mini · High-fidelity compact · GSQ-RCO-IQ3_S · PolyStrata · 128K · Thinking: Medium",
    );
  });
  it("lets Another Me save Runtime=Pi when its saved workspace grant is stale", async () => {
    const anotherMe: TeamHubTenantAgent = {
      ...localAgent(),
      actor: {
        ...localAgent().actor,
        display_name: "Linger",
        id: "actor-another-me",
      },
      agent_type: "anotherme",
      runtime: {
        model: "gpt-5.6-terra",
        placement: {
          computer_id: "computer-1",
          runtime_type: "codex",
          type: "local",
          workspace_grant_id: "grant-stale",
        },
        reasoning_effort: "medium",
      },
    };
    const updateTenantAgent = vi.fn(({ body }: { body: unknown }) => ({
      ...anotherMe,
      runtime: (body as TeamHubTenantAgentUpdateInput).runtime!,
      configuration_revision: 5,
    }));
    const runtime = createTestTeamHubRuntime();
    runtime.server.on(
      "PATCH",
      "/v0/tenants/{tenantId}/agents/{agentId}",
      updateTenantAgent,
    );
    runtime.server.on("GET", "/v0/tenants/{tenantId}/local-computers", () => ({
      items: [
        {
          computer_id: "computer-1",
          display_name: "Windows PC",
          status: "online",
          runtimes: [
            { type: "codex", status: "ready", models: runtimeModels },
            {
              type: "pi",
              status: "ready",
              models: [
                {
                  id: "qwen3.8-flash-next-nvfp4-nvfp4-qad",
                  label: "qwen3.8-flash-next-nvfp4-nvfp4-qad",
                  allowed_reasoning_effort: ["low", "medium"],
                  default_reasoning_effort: "medium",
                },
              ],
            },
          ],
          workspace_grants: [
            {
              grant_id: "grant-current",
              label: "Linger",
              mode: "workspace-write",
            },
          ],
        },
      ],
    }));
    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/local-computers/{computerId}/local-models",
      () => labView(),
    );

    render(
      <MemoryRouter>
        <QueryClientProvider
          client={
            new QueryClient({
              defaultOptions: { queries: { retry: false } },
            })
          }
        >
          <DirectAgentModelSwitch
            client={runtime.client}
            currentActorId="actor-jenny"
            registration={anotherMe}
            tenantId="tenant-northstar"
          />
        </QueryClientProvider>
      </MemoryRouter>,
    );

    fireEvent.click(
      await screen.findByRole("button", {
        name: "GPT-5.6 Terra · Thinking: Medium",
      }),
    );
    expect(
      await screen.findByRole("dialog", { name: "Runtime settings" }),
    ).toBeVisible();
    await waitFor(() =>
      expect(
        screen.getByRole("combobox", { name: "Agent model" }),
      ).toHaveTextContent("gpt-5.6-terra · Unavailable"),
    );
    expect(
      screen.queryByText("Runtime options are unavailable."),
    ).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("combobox", { name: "Agent runtime" }));
    fireEvent.click(await screen.findByRole("option", { name: /Pi/ }));
    await waitFor(() =>
      expect(
        screen.getByRole("combobox", { name: "Agent model" }),
      ).toHaveTextContent("Qwen 3.8 Flash Next NVFP4 NVFP4 Qad"),
    );

    const save = screen.getByRole("button", { name: "Save Runtime" });
    expect(save).toBeEnabled();
    fireEvent.click(save);
    await waitFor(() =>
      expect(updateTenantAgent).toHaveBeenCalledWith(
        expect.objectContaining({
          params: { tenantId: "tenant-northstar", agentId: "actor-another-me" },
          body: {
            expected_configuration_revision: 4,
            runtime: {
              model: "qwen3.8-flash-next-nvfp4-nvfp4-qad",
              reasoning_effort: "medium",
              placement: {
                type: "local",
                computer_id: "computer-1",
                workspace_grant_id: "grant-current",
                runtime_type: "pi",
              },
            },
          },
        }),
      ),
    );
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  it("keeps non-Pi and BYOK Agents on their real labels when local-models cache holds uninstalled absent models", async () => {
    const cachedModels = macView({
      models: [
        modelView(
          localModel({
            display_name: "Ornith 1.5 9B",
            id: "ornith-1.5-9b:Q4_K_M",
            name: "Ornith 1.5 9B (Q4_K_M)",
            state: "absent",
          }),
        ),
      ],
    });
    const runtime = createTestTeamHubRuntime();
    runtime.server.on("GET", "/v0/tenants/{tenantId}/local-computers", () => ({
      items: [
        {
          computer_id: "computer-1",
          display_name: "Computer",
          status: "online",
          runtimes: [
            {
              type: "codex",
              status: "ready",
              models: [
                {
                  allowed_reasoning_effort: ["medium", "xhigh"],
                  id: "gpt-5.4",
                  label: "5.4 Sol",
                },
              ],
            },
            {
              type: "pi",
              status: "ready",
              models: [
                {
                  allowed_reasoning_effort: ["medium"],
                  id: "localmodels-byok/qwen4-35b",
                  label: "Qwen4 35B",
                },
              ],
            },
          ],
          workspace_grants: [
            {
              grant_id: "grant-1",
              label: "Workspace",
              mode: "workspace-write",
            },
          ],
        },
      ],
    }));

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    queryClient.setQueryData(
      localModelsQueryKey("tenant-northstar", "computer-1"),
      cachedModels,
    );

    const nonPiAgent: TeamHubTenantAgent = {
      ...localAgent(),
      runtime: {
        ...localAgent().runtime,
        reasoning_effort: "xhigh",
      },
    };
    const { rerender } = render(
      <MemoryRouter>
        <QueryClientProvider client={queryClient}>
          <DirectAgentModelSwitch
            client={runtime.client}
            currentActorId="actor-jenny"
            registration={nonPiAgent}
            tenantId="tenant-northstar"
          />
        </QueryClientProvider>
      </MemoryRouter>,
    );

    const nonPiTrigger = await screen.findByRole("button", {
      name: "5.4 Sol · Thinking: Extra",
    });
    expect(nonPiTrigger).not.toHaveTextContent("Ornith 1.5 9B");
    expect(nonPiTrigger).toHaveAttribute("title", "5.4 Sol · Thinking: Extra");

    // Opening the runtime dialog for a non-Pi Agent with an empty model must
    // also ignore absent local-models cache rows.
    const emptyNonPiAgent: TeamHubTenantAgent = {
      ...nonPiAgent,
      runtime: {
        ...nonPiAgent.runtime,
        model: "",
      },
    };
    rerender(
      <MemoryRouter>
        <QueryClientProvider client={queryClient}>
          <DirectAgentModelSwitch
            client={runtime.client}
            currentActorId="actor-jenny"
            registration={emptyNonPiAgent}
            tenantId="tenant-northstar"
          />
        </QueryClientProvider>
      </MemoryRouter>,
    );
    fireEvent.click(screen.getByRole("button"));
    expect(
      await screen.findByRole("dialog", { name: "Runtime settings" }),
    ).toBeVisible();
    expect(screen.queryByText(/Ornith 1\.5 9B/)).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));

    // A BYOK Pi Agent must also ignore cached absent local-library entries.
    const byokPiAgent: TeamHubTenantAgent = {
      ...localAgent(),
      runtime: {
        model: "localmodels-byok/qwen4-35b",
        placement: {
          type: "local",
          computer_id: "computer-1",
          workspace_grant_id: "grant-1",
          runtime_type: "pi",
        },
        reasoning_effort: "medium",
      },
    };
    rerender(
      <MemoryRouter>
        <QueryClientProvider client={queryClient}>
          <DirectAgentModelSwitch
            client={runtime.client}
            currentActorId="actor-jenny"
            registration={byokPiAgent}
            tenantId="tenant-northstar"
          />
        </QueryClientProvider>
      </MemoryRouter>,
    );
    const byokTrigger = await screen.findByRole("button", {
      name: "Qwen4 35B · Thinking: Medium",
    });
    expect(byokTrigger).not.toHaveTextContent("Ornith 1.5 9B");
    expect(byokTrigger).toHaveAttribute(
      "title",
      "Qwen4 35B · Thinking: Medium",
    );
    // Repeated hover/focus on a BYOK Pi Agent must not spam local-models fetches.
    const localModelsFetch = vi.fn(() => macView());
    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/local-computers/{computerId}/local-models",
      localModelsFetch,
    );
    fireEvent.pointerEnter(byokTrigger);
    fireEvent.focus(byokTrigger);
    expect(localModelsFetch).not.toHaveBeenCalled();
  });
});

function renderSwitch({
  busy = false,
  currentActorId = "actor-jenny",
  registration = localAgent(),
  updateTenantAgent = vi.fn(),
}: {
  busy?: boolean;
  currentActorId?: string;
  registration?: TeamHubTenantAgent;
  updateTenantAgent?: TestRouteHandler;
}) {
  const runtime = createTestTeamHubRuntime();
  runtime.server.on(
    "PATCH",
    "/v0/tenants/{tenantId}/agents/{agentId}",
    updateTenantAgent,
  );
  runtime.server.on("GET", "/v0/tenants/{tenantId}/local-computers", () => ({
    items: [
      {
        computer_id: "computer-1",
        display_name: "Computer",
        status: "online",
        runtimes: [{ type: "codex", status: "ready", models: runtimeModels }],
        workspace_grants: [
          {
            grant_id: "grant-1",
            label: "Workspace",
            mode: "workspace-write",
          },
        ],
      },
    ],
  }));
  render(
    <MemoryRouter>
      <QueryClientProvider
        client={
          new QueryClient({
            defaultOptions: { queries: { retry: false } },
          })
        }
      >
        <DirectAgentModelSwitch
          busy={busy}
          client={runtime.client}
          currentActorId={currentActorId}
          registration={registration}
          tenantId="tenant-northstar"
        />
      </QueryClientProvider>
    </MemoryRouter>,
  );
}

function localAgent(): TeamHubTenantAgent {
  const timestamp = "2026-09-22T08:00:00Z";
  return {
    actor: {
      created_at: timestamp,
      display_name: "Sol",
      handle: "@sol",
      id: "actor-sol",
      kind: "agent",
      tenant_id: "tenant-northstar",
    },
    agent_management_id: "agent-sol",
    agent_type: "general",
    configuration_revision: 4,
    created_at: timestamp,
    created_by: {
      display_name: "Jenny",
      id: "actor-jenny",
      kind: "human",
      tenant_id: "tenant-northstar",
    },
    description: "",
    instructions: "",
    runtime: {
      model: "gpt-5.4",
      placement: {
        type: "local",
        computer_id: "computer-1",
        workspace_grant_id: "grant-1",
        runtime_type: "codex",
      },
      reasoning_effort: "medium",
    },
    skill_bindings: [],
    updated_at: timestamp,
    visibility_scope: "sponsor",
  };
}
