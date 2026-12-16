import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";
import { teamHubErrorResponse } from "@/test/teamhub-test-server";

import type { PairedPhone, PhonePairingCode, RelayNode } from "./phone-queries";
import { PhonesSettingsPage } from "./phones-settings-page";

const pixel: PairedPhone = {
  connected: true,
  id: "phone-pixel",
  last_seen_at: "2026-11-22T09:00:00Z",
  name: "Ana's Pixel",
  paired_at: "2026-11-20T09:00:00Z",
  platform: "android",
  push_enabled: false,
  status: "approved",
};

const iphone: PairedPhone = {
  connected: false,
  id: "phone-iphone",
  last_seen_at: new Date(Date.now() - 3 * 3_600_000).toISOString(),
  name: "Ana's iPhone",
  paired_at: "2026-11-21T09:00:00Z",
  platform: "ios",
  push_enabled: true,
  status: "approved",
};

function pairingCode(overrides: Partial<PhonePairingCode> = {}) {
  return {
    computer_name: "Studio Mac",
    expires_at: new Date(Date.now() + 10 * 60_000).toISOString(),
    host_id: "ab12",
    lan_urls: ["ws://192.168.1.20:7300"],
    pairing_uri: "linger://pair?d=eyJ2IjoxfQ",
    relay_url: "wss://relay.example.test",
    ...overrides,
  } satisfies PhonePairingCode;
}

const officialNodes: RelayNode[] = [
  {
    id: "relay_official_global",
    url: "wss://relay.heylinger.com",
    label: "Linger Global",
    kind: "official",
    enabled: true,
    connected: true,
  },
  {
    id: "relay_official_mainland",
    url: "ws://120.26.232.218:7787",
    label: "Linger Mainland China",
    kind: "official",
    enabled: true,
    connected: false,
  },
];

function renderPage(
  phones: () => PairedPhone[],
  relays: () => RelayNode[] = () => officialNodes,
  direct: { lan?: string[]; tailscale?: string[] } = {},
) {
  let masterEnabled = true;
  const runtime = createTestTeamHubRuntime();
  runtime.server.on("GET", "/v0/me/phones", () => ({ items: phones() }));
  runtime.server.on("GET", "/v0/mobile/relays", () => ({
    enabled: masterEnabled,
    items: relays().map((node) => ({
      ...node,
      connected: masterEnabled && node.connected,
    })),
    links_off: false,
    ...(direct.lan ? { lan_addresses: direct.lan } : {}),
    ...(direct.tailscale ? { tailscale_addresses: direct.tailscale } : {}),
  }));
  runtime.server.on("PATCH", "/v0/mobile/relays", ({ body }) => {
    masterEnabled = (body as { enabled: boolean }).enabled;
    return {
      enabled: masterEnabled,
      items: relays().map((node) => ({
        ...node,
        connected: masterEnabled && node.connected,
      })),
      links_off: false,
      ...(direct.lan ? { lan_addresses: direct.lan } : {}),
      ...(direct.tailscale ? { tailscale_addresses: direct.tailscale } : {}),
    };
  });
  const view = render(
    <QueryClientProvider
      client={
        new QueryClient({ defaultOptions: { queries: { retry: false } } })
      }
    >
      <TeamHubRuntimeProvider runtime={runtime}>
        <PhonesSettingsPage />
      </TeamHubRuntimeProvider>
    </QueryClientProvider>,
  );
  return Object.assign(runtime, { unmount: view.unmount });
}

/** Opens the pairing dialog once the paired list it compares against loads. */
async function openPairing() {
  const button = await screen.findByRole("button", { name: "Pair a phone" });
  await waitFor(() => expect(button).toBeEnabled());
  fireEvent.click(button);
  return screen.getByRole("dialog", { name: "Pair a phone" });
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("Settings › Phones", () => {
  it.each([true, false])(
    "offers Keep online only on the paired host (local=%s)",
    async (local) => {
      const set = vi.fn(async () => ({
        preventSleep: true,
        closedLid: "active",
      }));
      vi.stubGlobal("lingerDesktop", {
        localServer: { owned: async () => local },
        settings: {
          get: async () => ({ preventSleep: false, closedLid: "off" }),
          set,
        },
      });
      renderPage(() => [pixel]);
      await screen.findByRole("list", { name: "Paired phones" });
      const selector = { name: "Keep online" };
      if (!local) {
        expect(screen.queryByRole("switch", selector)).toBeNull();
        return;
      }
      const toggle = await screen.findByRole("switch", selector);
      fireEvent.click(toggle);
      await waitFor(() => expect(toggle).toBeChecked());
      expect(set).toHaveBeenCalledWith({ preventSleep: true });
    },
  );

  it("lists paired phones with their connection state", async () => {
    renderPage(() => [pixel, iphone]);
    const list = await screen.findByRole("list", { name: "Paired phones" });
    const rows = within(list).getAllByRole("listitem");
    expect(rows).toHaveLength(2);
    expect(rows[0]).toHaveTextContent("Ana's Pixel");
    expect(rows[0]).toHaveTextContent("Connected now");
    expect(rows[1]).toHaveTextContent("iPhone");
    expect(rows[1]).toHaveTextContent("Last seen 3 hours ago");
  });

  it("says when no phone is paired", async () => {
    renderPage(() => []);
    expect(await screen.findByText("No phones yet.")).toBeVisible();
  });

  it("shows the pairing code as a QR code and notes a missing relay", async () => {
    const runtime = renderPage(() => []);
    runtime.server.on("POST", "/v0/me/phone-pairings", () =>
      pairingCode({ relay_url: undefined }),
    );
    const dialog = await openPairing();
    const qr = await within(dialog).findByRole("img", { name: "Pairing code" });
    expect(qr.tagName.toLowerCase()).toBe("svg");
    expect(qr.querySelector("path")?.getAttribute("d")).toMatch(/^M\d/u);
    expect(dialog).toHaveTextContent("Pairs with Studio Mac");
    expect(dialog).toHaveTextContent("The code works once and for 10 minutes.");
    expect(dialog).toHaveTextContent("only on the same Wi‑Fi");
  });

  it("explains a server without a secret seed", async () => {
    const runtime = renderPage(() => []);
    runtime.server.on("POST", "/v0/me/phone-pairings", () =>
      teamHubErrorResponse(503, "MOBILE_UNAVAILABLE", "Mobile is unavailable."),
    );
    const dialog = await openPairing();
    expect(await within(dialog).findByRole("alert")).toHaveTextContent(
      "Phones need a private secret seed on this server.",
    );
    expect(within(dialog).queryByRole("img")).toBeNull();
  });

  it("refuses to show a code no phone could reach", async () => {
    const runtime = renderPage(() => []);
    runtime.server.on("POST", "/v0/me/phone-pairings", () =>
      pairingCode({ lan_urls: [], relay_url: undefined }),
    );
    const dialog = await openPairing();
    expect(await within(dialog).findByRole("alert")).toHaveTextContent(
      "This computer cannot accept phones right now.",
    );
    expect(within(dialog).queryByRole("img")).toBeNull();
  });

  it("asks for a new code once the code expires", async () => {
    const runtime = renderPage(() => []);
    const create = vi
      .fn()
      .mockReturnValueOnce(
        pairingCode({ expires_at: new Date(Date.now() - 1_000).toISOString() }),
      )
      .mockReturnValueOnce(pairingCode());
    runtime.server.on("POST", "/v0/me/phone-pairings", create);
    const dialog = await openPairing();
    expect(
      await within(dialog).findByText("This code has expired."),
    ).toBeVisible();
    fireEvent.click(within(dialog).getByRole("button", { name: "New code" }));
    expect(
      await within(dialog).findByRole("img", { name: "Pairing code" }),
    ).toBeVisible();
    expect(create).toHaveBeenCalledTimes(2);
  });

  it("asks to compare the code of a new phone and approves it", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    let phones: PairedPhone[] = [pixel];
    const runtime = renderPage(() => phones);
    runtime.server.on("POST", "/v0/me/phone-pairings", () => pairingCode());
    const approve = vi.fn(() => {
      phones = [{ ...iphone, status: "approved" }, pixel];
      return undefined;
    });
    runtime.server.on("POST", "/v0/me/phones/{phoneId}/approve", approve);
    const dialog = await openPairing();
    await within(dialog).findByRole("img", { name: "Pairing code" });
    phones = [
      { ...iphone, status: "pending", confirmation_code: "042137" },
      pixel,
    ];
    await act(() => vi.advanceTimersByTimeAsync(2_000));
    const confirm = await screen.findByRole("dialog", {
      name: "Is this your phone?",
    });
    expect(
      within(confirm).getByLabelText("Confirmation code"),
    ).toHaveTextContent("042137");
    expect(confirm).toHaveTextContent("Ana's iPhone");
    fireEvent.click(within(confirm).getByRole("button", { name: "Approve" }));
    await waitFor(() => expect(approve).toHaveBeenCalledOnce());
    await act(() => vi.advanceTimersByTimeAsync(2_000));
    await waitFor(() =>
      expect(
        screen.queryByRole("dialog", { name: "Is this your phone?" }),
      ).toBeNull(),
    );
    expect(screen.getByRole("status")).toHaveTextContent(
      "Ana's iPhone is paired.",
    );
  });

  it("lists a pending phone with its code and an Approve button", async () => {
    renderPage(() => [
      { ...iphone, status: "pending", confirmation_code: "042137" },
    ]);
    const list = await screen.findByRole("list", { name: "Paired phones" });
    expect(list).toHaveTextContent("Waiting for approval");
    expect(list).toHaveTextContent("042137");
    expect(within(list).getByRole("button", { name: "Approve" })).toBeVisible();
  });

  it("removes a phone only after confirmation", async () => {
    let phones = [pixel, iphone];
    const runtime = renderPage(() => phones);
    const remove = vi.fn(({ params }: { params: Record<string, string> }) => {
      phones = phones.filter((phone) => phone.id !== params.phoneId);
      return undefined;
    });
    runtime.server.on("DELETE", "/v0/me/phones/{phoneId}", remove);
    fireEvent.click(
      await screen.findByRole("button", { name: "Actions for Ana's Pixel" }),
    );
    fireEvent.click(screen.getByRole("menuitem", { name: "Remove" }));
    const dialog = screen.getByRole("dialog", { name: "Remove Ana's Pixel?" });
    expect(dialog).toHaveTextContent(
      "It disconnects at once and must be paired again.",
    );
    expect(remove).not.toHaveBeenCalled();
    fireEvent.click(within(dialog).getByRole("button", { name: "Remove" }));
    await waitFor(() =>
      expect(
        screen.queryByRole("dialog", { name: "Remove Ana's Pixel?" }),
      ).toBeNull(),
    );
    expect(remove).toHaveBeenCalledOnce();
    expect(remove.mock.calls[0]?.[0].params.phoneId).toBe("phone-pixel");
    const list = screen.getByRole("list", { name: "Paired phones" });
    expect(within(list).getAllByRole("listitem")).toHaveLength(1);
    expect(list).not.toHaveTextContent("Ana's Pixel");
  });

  it("toggles the persisted Relay master switch atomically across unmounts without mutating per-node flags and surfaces errors", async () => {
    const activeCustom: RelayNode = {
      id: "relay_custom_active",
      url: "ws://192.168.1.50:7787",
      label: "192.168.1.50:7787",
      kind: "custom",
      enabled: true,
      connected: true,
    };
    const disabledCustom: RelayNode = {
      id: "relay_custom_disabled",
      url: "ws://203.0.113.7:7787",
      label: "203.0.113.7:7787",
      kind: "custom",
      enabled: false,
      connected: false,
    };
    const nodes = [...officialNodes, activeCustom, disabledCustom];
    let masterEnabled = true;
    let shouldFail = false;
    const runtime = createTestTeamHubRuntime();
    runtime.server.on("GET", "/v0/me/phones", () => ({ items: [iphone] }));
    runtime.server.on("GET", "/v0/mobile/relays", () => ({
      enabled: masterEnabled,
      items: nodes.map((node) => ({
        ...node,
        connected: masterEnabled && node.enabled && node.connected,
      })),
      links_off: false,
    }));
    const updateMaster = vi.fn(({ body }: { body: unknown }) => {
      if (shouldFail) {
        return teamHubErrorResponse(
          502,
          "UPSTREAM_ERROR",
          "Relay update failed",
        );
      }
      masterEnabled = (body as { enabled: boolean }).enabled;
      return {
        enabled: masterEnabled,
        items: nodes.map((node) => ({
          ...node,
          connected: masterEnabled && node.enabled && node.connected,
        })),
        links_off: false,
      };
    });
    const updateNode = vi.fn();
    runtime.server.on("PATCH", "/v0/mobile/relays", updateMaster);
    runtime.server.on("PATCH", "/v0/mobile/relays/{relayId}", updateNode);

    const mountPage = () =>
      render(
        <QueryClientProvider
          client={
            new QueryClient({ defaultOptions: { queries: { retry: false } } })
          }
        >
          <TeamHubRuntimeProvider runtime={runtime}>
            <PhonesSettingsPage />
          </TeamHubRuntimeProvider>
        </QueryClientProvider>,
      );

    const first = mountPage();
    let section = await screen.findByRole("region", {
      name: "Away from Wi-Fi",
    });
    let toggle = await within(section).findByRole("switch", {
      name: "Use Relay",
    });
    expect(toggle).toHaveAttribute("aria-checked", "true");
    expect(section).toHaveTextContent("Relay");
    expect(section).toHaveTextContent("Connected");
    expect(section).not.toHaveTextContent("Linger Global");
    expect(screen.queryByText("Add a node")).toBeNull();

    // Pause Relay, then unmount completely (simulating tab switch / reload).
    fireEvent.click(toggle);
    await waitFor(() => expect(updateMaster).toHaveBeenCalledOnce());
    expect(updateMaster.mock.calls[0]?.[0].body).toEqual({ enabled: false });
    expect(updateNode).not.toHaveBeenCalled();
    await waitFor(() =>
      expect(toggle).toHaveAttribute("aria-checked", "false"),
    );
    expect(section).toHaveTextContent("Off");
    first.unmount();

    // Remount with a fresh QueryClient; master switch stays Off, error surfaces cleanly, then resume restores exact per-node flags.
    mountPage();
    section = await screen.findByRole("region", { name: "Away from Wi-Fi" });
    toggle = await within(section).findByRole("switch", {
      name: "Use Relay",
    });
    expect(toggle).toHaveAttribute("aria-checked", "false");
    expect(section).toHaveTextContent("Off");

    shouldFail = true;
    fireEvent.click(toggle);
    expect(
      await within(section).findByText("Relay update failed"),
    ).toBeVisible();
    expect(toggle).toHaveAttribute("aria-checked", "false");

    shouldFail = false;
    fireEvent.click(toggle);
    await waitFor(() => expect(toggle).toHaveAttribute("aria-checked", "true"));
    expect(within(section).queryByText("Relay update failed")).toBeNull();
    expect(section).toHaveTextContent("Connected");
    expect(updateNode).not.toHaveBeenCalled();
    expect(
      nodes.find((node) => node.id === "relay_custom_active")?.enabled,
    ).toBe(true);
    expect(
      nodes.find((node) => node.id === "relay_custom_disabled")?.enabled,
    ).toBe(false);
  });

  it("shows Unavailable with a disabled switch when Relay links are off", async () => {
    const runtime = createTestTeamHubRuntime();
    runtime.server.on("GET", "/v0/me/phones", () => ({ items: [] }));
    runtime.server.on("GET", "/v0/mobile/relays", () => ({
      items: [],
      links_off: true,
    }));
    render(
      <QueryClientProvider
        client={
          new QueryClient({ defaultOptions: { queries: { retry: false } } })
        }
      >
        <TeamHubRuntimeProvider runtime={runtime}>
          <PhonesSettingsPage />
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );
    const section = await screen.findByRole("region", {
      name: "Away from Wi-Fi",
    });
    const toggle = await within(section).findByRole("switch", {
      name: "Use Relay",
    });
    expect(toggle).toBeDisabled();
    expect(toggle).toHaveAttribute("aria-checked", "false");
    expect(section).toHaveTextContent("Unavailable");
  });

  it("queries phones and relay nodes directly without waiting on /v0/session and retries after a list error", async () => {
    const runtime = createTestTeamHubRuntime();
    const getSession = vi.fn(() => ({
      account_id: runtime.seed.identity.account.id,
      created_at: "2026-10-15T00:00:00Z",
      expires_at: "2026-10-16T00:00:00Z",
      id: "session-test",
      identity: runtime.seed.identity,
    }));
    let attempts = 0;
    runtime.server.on("GET", "/v0/session", getSession);
    runtime.server.on("GET", "/v0/me/phones", () => {
      attempts += 1;
      if (attempts === 1) {
        return teamHubErrorResponse(502, "UPSTREAM_ERROR", "Temporary failure");
      }
      return { items: [pixel] };
    });
    runtime.server.on("GET", "/v0/mobile/relays", () => ({
      items: officialNodes,
      links_off: false,
    }));

    render(
      <QueryClientProvider
        client={
          new QueryClient({ defaultOptions: { queries: { retry: false } } })
        }
      >
        <TeamHubRuntimeProvider runtime={runtime}>
          <PhonesSettingsPage />
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    expect(await screen.findByText("Temporary failure")).toBeVisible();
    expect(getSession).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(await screen.findByText("Ana's Pixel")).toBeVisible();
    expect(
      await screen.findByRole("switch", { name: "Use Relay" }),
    ).toBeVisible();
  });

  it("groups Same Wi-Fi and Away from Wi-Fi (Relay + Tailscale) without exposing raw IPs or nodes", async () => {
    renderPage(
      () => [iphone],
      () => officialNodes,
      { lan: ["192.168.1.20"], tailscale: ["100.88.12.34"] },
    );
    const sameWifi = await screen.findByRole("list", { name: "Same Wi-Fi" });
    expect(sameWifi).toHaveTextContent("Local network");
    expect(sameWifi).toHaveTextContent("Ready");
    expect(sameWifi).not.toHaveTextContent("192.168.1.20");

    const away = await screen.findByRole("list", { name: "Away from Wi-Fi" });
    expect(away).toHaveTextContent("Relay");
    expect(away).toHaveTextContent("Connected");
    expect(away).not.toHaveTextContent("Linger Global");
    expect(away).toHaveTextContent("Tailscale");
    expect(away).toHaveTextContent("Detected");
    expect(away).not.toHaveTextContent("100.88.12.34");
    expect(
      within(away).queryByRole("button", { name: "Setup guide" }),
    ).toBeNull();
  });

  it("offers a collapsible Tailscale setup guide under Away from Wi-Fi when no 100.x address is detected", async () => {
    renderPage(
      () => [iphone],
      () => officialNodes,
      { lan: ["192.168.1.20"], tailscale: [] },
    );
    const away = await screen.findByRole("list", { name: "Away from Wi-Fi" });
    expect(away).toHaveTextContent("Not detected");
    const button = within(away).getByRole("button", { name: "Setup guide" });
    expect(button).toHaveAttribute("aria-expanded", "false");
    fireEvent.click(button);
    expect(button).toHaveAttribute("aria-expanded", "true");
    expect(away).toHaveTextContent("Install Tailscale on this computer");
    fireEvent.click(within(away).getByRole("button", { name: "Hide guide" }));
    expect(away).not.toHaveTextContent("Install Tailscale on this computer");
  });

  it("hides Same Wi-Fi and Tailscale rows when older TeamHub omits direct address fields", async () => {
    renderPage(
      () => [iphone],
      () => officialNodes,
    );
    const away = await screen.findByRole("list", { name: "Away from Wi-Fi" });
    expect(
      await within(away).findByRole("switch", { name: "Use Relay" }),
    ).toBeVisible();
    expect(screen.queryByRole("list", { name: "Same Wi-Fi" })).toBeNull();
    expect(away).not.toHaveTextContent("Tailscale");
  });
});
