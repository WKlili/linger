import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { AccountMenu } from "@/features/auth/account-menu";
import {
  type DesktopUpdateState,
  useDesktopUpdate,
} from "@/features/auth/desktop-update";
import { DESKTOP_UPDATE_PANEL_OPEN_EVENT } from "@/features/desktop-update/desktop-update-panel-trigger";
import type { TeamHubCurrentIdentity } from "@/features/teamhub/teamhub-types";

const identity = {
  account: { id: "account-1", email: "owner@linger.local" },
  actors: [{ id: "actor-1", tenant_id: "tenant-1", display_name: "owner" }],
} as unknown as TeamHubCurrentIdentity;

const desktop = window as { lingerDesktop?: Record<string, unknown> };

function installDesktop(
  state: DesktopUpdateState,
  extras: Record<string, unknown> = {},
) {
  let listener: ((next: DesktopUpdateState) => void) | undefined;
  const off = vi.fn(() => {
    listener = undefined;
  });
  const update = {
    getState: vi.fn(async () => state),
    onState: vi.fn((callback: (next: DesktopUpdateState) => void) => {
      listener = callback;
      return off;
    }),
    install: vi.fn(async () => {}),
    check: vi.fn(async () => {}),
  };
  desktop.lingerDesktop = { version: "0.1.3", update, ...extras };
  return {
    update,
    off,
    push: (next: DesktopUpdateState) => act(() => listener?.(next)),
  };
}

function renderMenu(options?: {
  onNavigate?: () => void;
  onOpenSettings?: () => void;
}) {
  return render(
    <AccountMenu
      identity={identity}
      tenantId="tenant-1"
      isPending={false}
      onLogout={vi.fn()}
      onNavigate={options?.onNavigate ?? vi.fn()}
      onOpenSettings={options?.onOpenSettings ?? vi.fn()}
    />,
  );
}

async function openMenu() {
  fireEvent.click(screen.getByRole("button", { name: "Account menu" }));
  return screen.getByRole("menu", { name: "Account menu" });
}

afterEach(() => {
  delete desktop.lingerDesktop;
});

describe("AccountMenu v4 popover", () => {
  it("hides desktop-only rows in a browser and lets the identity row open General settings", async () => {
    const onNavigate = vi.fn();
    const onOpenSettings = vi.fn();
    renderMenu({ onNavigate, onOpenSettings });
    const menu = await openMenu();

    expect(
      within(menu).queryByRole("menuitem", { name: "Save diagnostics" }),
    ).toBeNull();
    expect(
      within(menu).queryByRole("menuitem", { name: /Check for Updates/ }),
    ).toBeNull();
    expect(within(menu).queryByText("Language")).toBeNull();
    expect(
      screen.getAllByRole("menuitem").map((item) => item.getAttribute("role")),
    ).toHaveLength(2);
    expect(
      within(menu).getByRole("menuitem", { name: "Settings" }),
    ).toBeVisible();
    expect(
      within(menu).getByRole("menuitem", { name: "Log out" }),
    ).toBeVisible();

    fireEvent.click(within(menu).getByRole("button", { name: /owner/ }));
    expect(onNavigate).toHaveBeenCalledOnce();
    expect(onOpenSettings).toHaveBeenCalledOnce();
    expect(screen.queryByRole("menu")).toBeNull();
  });

  it("shows a clean single-line Check for Updates row without a trailing version when idle and checks on click", async () => {
    const { update } = installDesktop({ kind: "idle" });
    renderMenu();
    await vi.waitFor(() => expect(update.getState).toHaveBeenCalled());
    const menu = await openMenu();
    const updatesItem = within(menu).getByRole("menuitem", {
      name: "Check for Updates",
    });
    expect(updatesItem).not.toHaveTextContent("0.1.3");
    expect(updatesItem).not.toHaveTextContent(/Current/i);
    expect(updatesItem).toBeEnabled();
    expect(screen.queryByTestId("account-update-dot")).toBeNull();
    expect(screen.queryByTestId("account-menu-update-dot")).toBeNull();

    fireEvent.click(updatesItem);
    expect(update.check).toHaveBeenCalledOnce();
    // Stays open so checking feedback remains visible in place.
    expect(screen.getByRole("menu", { name: "Account menu" })).toBeVisible();
  });

  it("follows download to ready, shows amber dot with target version, and installs on click", async () => {
    const { update, push } = installDesktop({
      kind: "downloading",
      version: "0.1.4",
    });
    renderMenu();
    const menu = await openMenu();
    await vi.waitFor(() =>
      expect(menu).toHaveTextContent("Downloading update…"),
    );
    const updatesItem = within(menu).getByRole("menuitem", {
      name: /Check for Updates/,
    });
    expect(updatesItem).toHaveTextContent("v0.1.4");
    expect(updatesItem).toBeEnabled();
    expect(screen.queryByTestId("account-update-dot")).toBeNull();

    push({ kind: "ready", version: "0.1.4" });
    expect(updatesItem).toHaveTextContent("v0.1.4");
    expect(updatesItem).toHaveTextContent("Ready to update");
    expect(screen.getByTestId("account-update-dot")).toBeInTheDocument();
    expect(screen.getByTestId("account-menu-update-dot")).toBeInTheDocument();
    fireEvent.click(updatesItem);
    expect(update.install).toHaveBeenCalledOnce();
    expect(update.check).not.toHaveBeenCalled();
  });

  it("offers download via install() with target version badge when an update is available", async () => {
    const { update } = installDesktop({ kind: "available", version: "0.1.4" });
    renderMenu();
    const menu = await openMenu();
    await vi.waitFor(() =>
      expect(menu).toHaveTextContent("New version available"),
    );
    const updatesItem = within(menu).getByRole("menuitem", {
      name: /Check for Updates/,
    });
    expect(updatesItem).toHaveTextContent("v0.1.4");
    expect(screen.getByTestId("account-update-dot")).toBeInTheDocument();
    expect(screen.getByTestId("account-menu-update-dot")).toBeInTheDocument();
    fireEvent.click(updatesItem);
    expect(update.install).toHaveBeenCalledOnce();
  });

  it("shows failure details and retries check when clicking Check for Updates", async () => {
    const { update } = installDesktop({
      kind: "failed",
      error: "Update package does not match its checksum",
    });
    renderMenu();
    const menu = await openMenu();
    await vi.waitFor(() =>
      expect(menu).toHaveTextContent(
        "Update failed: Update package does not match its checksum",
      ),
    );
    expect(screen.queryByTestId("account-update-dot")).toBeNull();
    fireEvent.click(
      within(menu).getByRole("menuitem", { name: /Check for Updates/ }),
    );
    expect(update.check).toHaveBeenCalledOnce();
    expect(update.install).not.toHaveBeenCalled();
  });

  it("shows disabled Check for Updates row without a version badge when the update bridge is absent", async () => {
    desktop.lingerDesktop = { version: "0.1.2" };
    renderMenu();
    const menu = await openMenu();
    const updatesItem = within(menu).getByRole("menuitem", {
      name: "Check for Updates",
    });
    expect(updatesItem).not.toHaveTextContent("0.1.2");
    expect(updatesItem).toBeDisabled();
    expect(screen.queryByTestId("account-update-dot")).toBeNull();
  });

  it("subscribes once across rerenders and unsubscribes on unmount", async () => {
    const { update, off } = installDesktop({ kind: "idle" });
    const view = renderMenu();
    view.rerender(
      <AccountMenu
        identity={identity}
        tenantId="tenant-1"
        isPending
        onLogout={vi.fn()}
        onNavigate={vi.fn()}
        onOpenSettings={vi.fn()}
      />,
    );
    expect(update.onState).toHaveBeenCalledOnce();
    expect(off).not.toHaveBeenCalled();
    view.unmount();
    expect(off).toHaveBeenCalledOnce();
  });

  it("refreshes appVersion in useDesktopUpdate from update.getInfo after an update settles to idle", async () => {
    let appVersion = "0.1.10-v2test.0";
    const { update, push } = installDesktop({
      kind: "ready",
      version: "0.1.10-v2test.1",
    });
    (update as Record<string, unknown>).getInfo = vi.fn(async () => ({
      shellVersion: "0.1.10-v2test.0",
      appVersion,
      channel: "stable",
    }));

    function VersionProbe() {
      const info = useDesktopUpdate();
      return <span data-testid="desktop-version-probe">{info?.version}</span>;
    }
    render(<VersionProbe />);
    await vi.waitFor(() =>
      expect(screen.getByTestId("desktop-version-probe")).toHaveTextContent(
        "0.1.10-v2test.0",
      ),
    );

    appVersion = "0.1.10-v2test.1";
    push({ kind: "idle" });
    await vi.waitFor(() =>
      expect(screen.getByTestId("desktop-version-probe")).toHaveTextContent(
        "0.1.10-v2test.1",
      ),
    );
  });

  it("presents unified update statuses and target version across web, backend, and shell scopes", async () => {
    const { update, push } = installDesktop({
      kind: "downloading",
      version: "0.1.10-v2test.1",
      scope: "web",
    });
    renderMenu();
    const menu = await openMenu();

    await vi.waitFor(() =>
      expect(menu).toHaveTextContent("Downloading update…"),
    );
    expect(menu).toHaveTextContent("v0.1.10-v2test.1");

    push({ kind: "ready", version: "0.1.10-v2test.1", scope: "web" });
    expect(menu).toHaveTextContent("Ready to update");
    expect(menu).toHaveTextContent("v0.1.10-v2test.1");
    expect(screen.getByTestId("account-update-dot")).toBeInTheDocument();
    fireEvent.click(
      within(menu).getByRole("menuitem", { name: /Check for Updates/ }),
    );
    expect(update.install).toHaveBeenCalledOnce();

    const reopened = await openMenu();
    push({ kind: "waiting", version: "0.1.10-v2test.2", scope: "backend" });
    expect(reopened).toHaveTextContent("Will update when tasks finish");
    expect(reopened).toHaveTextContent("v0.1.10-v2test.2");

    push({ kind: "installing", version: "0.1.10-v2test.2", scope: "backend" });
    expect(reopened).toHaveTextContent("Updating…");
    expect(reopened).toHaveTextContent("v0.1.10-v2test.2");

    push({ kind: "ready", version: "0.2.0", scope: "shell" });
    expect(reopened).toHaveTextContent("Ready to update");
    expect(reopened).toHaveTextContent("v0.2.0");
  });

  it("runs Save diagnostics from the popover and surfaces failures inline", async () => {
    const save = vi
      .fn<() => Promise<void>>()
      .mockRejectedValueOnce(new Error("disk full"))
      .mockResolvedValueOnce(undefined);
    installDesktop({ kind: "idle" }, { diagnostics: { save } });

    renderMenu();
    const menu = await openMenu();
    const diagItem = within(menu).getByRole("menuitem", {
      name: "Save diagnostics",
    });

    fireEvent.click(diagItem);
    expect(await within(menu).findByRole("alert")).toHaveTextContent(
      "Diagnostics could not be saved. Try again.",
    );

    fireEvent.click(
      within(menu).getByRole("menuitem", { name: /Save diagnostics/ }),
    );
    await vi.waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
    expect(save).toHaveBeenCalledTimes(2);
  });

  it("traverses the profile row and menu items with keyboard arrows", async () => {
    renderMenu();
    const menu = await openMenu();
    const profileButton = within(menu).getByRole("button", { name: /owner/ });
    const settingsItem = within(menu).getByRole("menuitem", {
      name: "Settings",
    });
    const logOutItem = within(menu).getByRole("menuitem", { name: "Log out" });

    settingsItem.focus();
    fireEvent.keyDown(settingsItem, { key: "ArrowUp" });
    expect(profileButton).toHaveFocus();

    fireEvent.keyDown(profileButton, { key: "ArrowUp" });
    expect(logOutItem).toHaveFocus();

    fireEvent.keyDown(logOutItem, { key: "ArrowDown" });
    expect(profileButton).toHaveFocus();

    // When focus is outside the enabled control list, ArrowUp wraps to the last item.
    menu.focus();
    fireEvent.keyDown(menu, { key: "ArrowUp" });
    expect(logOutItem).toHaveFocus();
  });

  it("dispatches the desktop update sheet open event when Updates is clicked and closes the popover", async () => {
    const { update } = installDesktop({
      kind: "downloading",
      version: "0.2.3",
    });
    const onOpenPanel = vi.fn((event: Event) => event.preventDefault());
    window.addEventListener(DESKTOP_UPDATE_PANEL_OPEN_EVENT, onOpenPanel);
    try {
      renderMenu();
      const menu = await openMenu();
      fireEvent.click(
        within(menu).getByRole("menuitem", { name: /Check for Updates/ }),
      );
      expect(onOpenPanel).toHaveBeenCalledOnce();
      expect(update.install).not.toHaveBeenCalled();
      expect(update.check).not.toHaveBeenCalled();
      expect(screen.queryByRole("menu")).toBeNull();
    } finally {
      window.removeEventListener(DESKTOP_UPDATE_PANEL_OPEN_EVENT, onOpenPanel);
    }
  });

  it("hides email, Log out, duplicate Local workspace label, and avatar dot in pure local desktop mode", async () => {
    installDesktop(
      { kind: "ready", version: "0.2.3" },
      {
        localServer: { owned: vi.fn(async () => true) },
      },
    );
    const blankNameIdentity = {
      account: { id: "account-1", email: "admin@gmail.com" },
      actors: [{ id: "actor-1", tenant_id: "tenant-1", display_name: "" }],
    } as unknown as TeamHubCurrentIdentity;
    render(
      <AccountMenu
        hideUpdateDot
        identity={blankNameIdentity}
        tenantId="tenant-1"
        isPending={false}
        onLogout={vi.fn()}
        onNavigate={vi.fn()}
        onOpenSettings={vi.fn()}
      />,
    );
    const menu = await openMenu();
    await vi.waitFor(() => {
      expect(within(menu).getAllByText("Local workspace")).toHaveLength(1);
      expect(within(menu).getByTestId("account-menu-update-dot")).toBeVisible();
    });
    expect(screen.queryByTestId("account-update-dot")).toBeNull();
    expect(menu).not.toHaveTextContent("admin@gmail.com");
    expect(
      within(menu).queryByRole("menuitem", { name: "Log out" }),
    ).toBeNull();
  });
});
