import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type {
  DesktopChangelogFeed,
  DesktopUpdateState,
  DesktopVersionInfo,
} from "@/features/auth/desktop-update";
import { setLanguage } from "@/i18n/language";
import zhCN from "@/i18n/locales/zh-CN.json";

import { DesktopUpdateEntry } from "./desktop-update-entry";
import {
  DESKTOP_UPDATE_PANEL_OPEN_EVENT,
  openDesktopUpdatePanel,
} from "./desktop-update-panel-trigger";

const desktopWindow = window as { lingerDesktop?: Record<string, unknown> };

const SAMPLE_FEED: DesktopChangelogFeed = {
  schema: 1,
  generatedAt: "2026-12-04T10:00:00Z",
  releases: [
    {
      version: "0.1.17",
      publishedAt: "2026-12-04",
      zh: {
        headline: "ZH lead improvements and fixes",
        highlights: [
          {
            title: "ZH incremental hot updates",
            summary: "ZH small releases apply in seconds.",
          },
        ],
        fixes: ["ZH fixed local voice memory fallback notice."],
      },
      en: {
        headline: "This update includes the following improvements and fixes:",
        highlights: [
          {
            title: "Incremental hot updates",
            summary:
              "Small releases apply in seconds without restarting background services.",
          },
        ],
        fixes: ["Fixed local voice memory fallback notice under load."],
      },
    },
    {
      version: "0.1.15",
      publishedAt: "2026-11-28",
      zh: {
        headline: "ZH older archive heading must stay hidden",
        highlights: [
          { title: "ZH old feature", summary: "ZH history must not render." },
        ],
        fixes: [],
      },
      en: {
        headline: "Older archive heading must stay hidden",
        highlights: [
          { title: "Old feature", summary: "History must not render." },
        ],
        fixes: [],
      },
    },
  ],
};

function installMockUpdater(options: {
  initialState: DesktopUpdateState;
  info?: Partial<DesktopVersionInfo>;
  changelog?: DesktopChangelogFeed | null;
  getChangelog?: () => Promise<DesktopChangelogFeed | null>;
}) {
  let listener: ((next: DesktopUpdateState) => void) | undefined;
  let currentInfo: DesktopVersionInfo = {
    appVersion: "0.1.16",
    shellVersion: "0.1.16",
    channel: "stable",
    ...options.info,
  };
  const install = vi.fn(async () => {});
  const check = vi.fn(async () => {});
  const dismissRollbackNotice = vi.fn(async () => {
    currentInfo = { ...currentInfo, rollbackNotice: undefined };
  });
  const getChangelog = vi.fn(
    options.getChangelog ?? (async () => options.changelog ?? null),
  );
  const markChangelogSeen = vi.fn(async (version: string) => {
    currentInfo = {
      ...currentInfo,
      lastSeenChangelogVersion: version,
      completedUpdate:
        currentInfo.completedUpdate?.version === version
          ? undefined
          : currentInfo.completedUpdate,
    };
    return currentInfo;
  });
  const getState = vi.fn(async () => options.initialState);
  const getInfo = vi.fn(async () => currentInfo);
  const onState = vi.fn((cb: (next: DesktopUpdateState) => void) => {
    listener = cb;
    return () => {
      if (listener === cb) listener = undefined;
    };
  });

  desktopWindow.lingerDesktop = {
    version: currentInfo.appVersion ?? "0.1.16",
    platform: "darwin",
    update: {
      getState,
      getInfo,
      onState,
      install,
      check,
      dismissRollbackNotice,
      getChangelog,
      markChangelogSeen,
    },
  };

  return {
    install,
    check,
    dismissRollbackNotice,
    getChangelog,
    markChangelogSeen,
    setInfo: (next: DesktopVersionInfo) => {
      currentInfo = next;
    },
    push: (next: DesktopUpdateState) => act(() => listener?.(next)),
  };
}

// jsdom does not implement showModal() focus movement; mimic Chromium so focus
// capture and restoration tests cover real top-layer <dialog> behavior.
let restoreShowModal: (() => void) | undefined;

beforeEach(() => {
  const originalShowModal = HTMLDialogElement.prototype.showModal;
  HTMLDialogElement.prototype.showModal = function showModal(
    this: HTMLDialogElement,
  ) {
    this.open = true;
    this.querySelector<HTMLElement>("button:not(:disabled), input")?.focus();
  };
  restoreShowModal = () => {
    HTMLDialogElement.prototype.showModal = originalShowModal;
  };
});

afterEach(async () => {
  restoreShowModal?.();
  restoreShowModal = undefined;
  delete desktopWindow.lingerDesktop;
  await setLanguage("en");
});

describe("DesktopUpdate v12 orb and macOS sheet", () => {
  it("renders nothing in browsers and reports false from openDesktopUpdatePanel()", () => {
    const { container } = render(<DesktopUpdateEntry />);
    expect(container).toBeEmptyDOMElement();
    expect(openDesktopUpdatePanel()).toBe(false);
    expect(
      window.dispatchEvent(
        new CustomEvent(DESKTOP_UPDATE_PANEL_OPEN_EVENT, { cancelable: true }),
      ),
    ).toBe(true);
  });

  it("silently checks when idle via openDesktopUpdatePanel(), shows an auto-dismissing up-to-date capsule instead of a dialog, and opens the dialog only if an update or error arrives", async () => {
    let resolveCheck!: () => void;
    const mock = installMockUpdater({
      initialState: { kind: "idle" },
      changelog: SAMPLE_FEED,
    });
    mock.check.mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          resolveCheck = resolve;
        }),
    );
    const { unmount } = render(<DesktopUpdateEntry />);

    // Wait for runtime to subscribe, then trigger manual check while idle.
    await waitFor(() => expect(openDesktopUpdatePanel()).toBe(true));
    expect(screen.queryByTestId("desktop-update-orb")).toBeNull();
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(mock.check).toHaveBeenCalledOnce();

    // Settling back to idle shows the lightweight top capsule without opening the sheet.
    mock.push({ kind: "checking" });
    expect(screen.queryByRole("dialog")).toBeNull();
    mock.push({ kind: "idle" });
    await act(async () => {
      resolveCheck();
    });

    const toast = await screen.findByTestId("desktop-update-uptodate-toast");
    expect(toast).toHaveTextContent("You're up to date (v0.1.16)");
    expect(toast.parentElement).toBe(document.body);
    expect(screen.queryByRole("dialog")).toBeNull();

    // A second manual check that finds an update opens the sheet automatically.
    mock.check.mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          resolveCheck = resolve;
        }),
    );
    act(() => {
      expect(openDesktopUpdatePanel()).toBe(true);
    });
    expect(screen.queryByTestId("desktop-update-uptodate-toast")).toBeNull();
    mock.push({ kind: "checking" });
    mock.push({
      kind: "ready",
      version: "0.1.17",
      scope: "web",
      action: "reload-page",
    });
    await act(async () => {
      resolveCheck();
    });

    const dialog = await screen.findByRole("dialog", { name: "Linger 0.1.17" });
    expect(within(dialog).getByText("Current v0.1.16")).toBeVisible();
    expect(
      within(dialog).getByRole("button", { name: "Update Now" }),
    ).toBeVisible();
    unmount();

    // When a check fails on an already-current version, opening the sheet hides
    // duplicate current-version footer metadata and offers Try Again.
    const failedMock = installMockUpdater({
      initialState: { kind: "failed", error: "Network timeout" },
      changelog: SAMPLE_FEED,
    });
    render(<DesktopUpdateEntry />);
    const failedOrb = await screen.findByTestId("desktop-update-orb");
    expect(failedOrb).toHaveAccessibleName("Update failed · Click to retry");
    act(() => {
      expect(openDesktopUpdatePanel()).toBe(true);
    });
    const failedDialog = await screen.findByRole("dialog", {
      name: "Linger 0.1.16",
    });
    expect(within(failedDialog).queryByText("Current v0.1.16")).toBeNull();
    fireEvent.click(
      within(failedDialog).getByRole("button", { name: "Try Again" }),
    );
    expect(failedMock.check).toHaveBeenCalledOnce();
    failedMock.push({ kind: "checking" });
    expect(
      within(failedDialog).getByRole("button", { name: "Checking…" }),
    ).toBeDisabled();
    // If retry settles back to idle, the open sheet switches to read-only Close.
    failedMock.push({ kind: "idle" });
    expect(
      within(failedDialog).queryByRole("button", { name: "Check for Updates" }),
    ).toBeNull();
    expect(
      within(failedDialog).getAllByRole("button", { name: "Close" }),
    ).toHaveLength(2);
  });

  it("renders the ready orb, single-version notes (no history), and installs on Update Now", async () => {
    const mock = installMockUpdater({
      initialState: {
        kind: "ready",
        version: "0.1.17",
        scope: "web",
        action: "reload-page",
      },
      changelog: SAMPLE_FEED,
    });
    render(<DesktopUpdateEntry />);

    const orb = await screen.findByTestId("desktop-update-orb");
    expect(orb).toHaveAttribute("data-state", "ready");
    expect(orb).toHaveAccessibleName("Update v0.1.17 ready · Click to update");
    expect(screen.getByTestId("desktop-update-orb-signal")).toHaveAttribute(
      "data-tone",
      "amber",
    );

    orb.focus();
    fireEvent.click(orb);
    const dialog = await screen.findByRole("dialog", { name: "Linger 0.1.17" });
    expect(
      within(dialog).queryByTestId("desktop-update-icon-badge"),
    ).toBeNull();
    expect(
      within(dialog).getByRole("button", { name: "Update Now" }),
    ).toHaveFocus();
    expect(
      within(dialog).getByText("Ready to install with a quick page reload"),
    ).toBeVisible();
    expect(
      await within(dialog).findByText(/Incremental hot updates:/),
    ).toBeVisible();
    expect(
      within(dialog).getByText(
        "Fixed local voice memory fallback notice under load.",
      ),
    ).toBeVisible();
    // Never renders historical releases from the feed.
    expect(
      within(dialog).queryByText(/Older archive heading/),
    ).not.toBeInTheDocument();

    fireEvent.click(within(dialog).getByRole("button", { name: "Update Now" }));
    expect(mock.install).toHaveBeenCalledOnce();

    // Native dialog cancel (Esc) closes the sheet and restores focus to the orb.
    fireEvent(dialog, new Event("cancel", { cancelable: true }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(orb).toHaveFocus();
  });

  it("shows localized Chinese notes and falls back to a single sentence when a release lacks notes", async () => {
    await setLanguage("zh-CN");
    installMockUpdater({
      initialState: {
        kind: "ready",
        version: "0.1.17",
        scope: "backend",
        action: "restart-services",
      },
      changelog: SAMPLE_FEED,
    });
    const { unmount } = render(<DesktopUpdateEntry />);

    const readyOrb = await screen.findByTestId("desktop-update-orb");
    expect(readyOrb).toHaveAccessibleName(
      zhCN.desktopUpdate.tooltipReady.replace("{version}", "0.1.17"),
    );
    fireEvent.click(readyOrb);
    const dialog = await screen.findByRole("dialog", { name: "Linger 0.1.17" });
    expect(
      within(dialog).getByText(zhCN.desktopUpdate.subReadyServices),
    ).toBeVisible();
    expect(
      await within(dialog).findByText("ZH incremental hot updates\uff1a"),
    ).toBeVisible();
    expect(
      within(dialog).getByText(
        zhCN.desktopUpdate.currentVersion.replace("{version}", "0.1.16"),
      ),
    ).toBeVisible();
    expect(
      within(dialog).queryByText(/ZH older archive heading/),
    ).not.toBeInTheDocument();
    unmount();

    // Missing release entry (e.g. shell update 0.2.0) shows single fallback line + Download CTA.
    const shellMock = installMockUpdater({
      initialState: {
        kind: "available",
        version: "0.2.0",
        scope: "shell",
        action: "download-shell",
      },
      changelog: SAMPLE_FEED,
    });
    render(<DesktopUpdateEntry />);
    const shellOrb = await screen.findByTestId("desktop-update-orb");
    expect(shellOrb).toHaveAccessibleName(
      zhCN.desktopUpdate.tooltipAvailable.replace("{version}", "0.2.0"),
    );
    fireEvent.click(shellOrb);
    const shellDialog = await screen.findByRole("dialog", {
      name: "Linger 0.2.0",
    });
    expect(
      await within(shellDialog).findByText(
        zhCN.desktopUpdate.notesEmptyFallback,
      ),
    ).toBeVisible();
    fireEvent.click(
      within(shellDialog).getByRole("button", {
        name: zhCN.desktopUpdate.download,
      }),
    );
    expect(shellMock.install).toHaveBeenCalledOnce();
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  it("shows circular progress ring in downloading state, Hide-only footer, and disabled CTA in waiting state", async () => {
    const mock = installMockUpdater({
      initialState: {
        kind: "downloading",
        version: "0.1.17",
        scope: "web",
        progress: {
          bytesDownloaded: Math.round(5.2 * 1024 * 1024),
          bytesTotal: Math.round(9.6 * 1024 * 1024),
          changedModules: ["web"],
        },
      },
      changelog: SAMPLE_FEED,
    });
    render(<DesktopUpdateEntry />);

    const orb = await screen.findByTestId("desktop-update-orb");
    expect(orb).toHaveAccessibleName("Downloading update v0.1.17 · 54%");
    expect(screen.queryByTestId("desktop-update-orb-signal")).toBeNull();

    fireEvent.click(orb);
    const dialog = await screen.findByRole("dialog", { name: "Linger 0.1.17" });
    const bar = within(dialog).getByRole("progressbar");
    expect(bar).toHaveAttribute("aria-valuenow", "54");
    expect(within(dialog).getByText("54% — 5.2 of 9.6 MB")).toBeVisible();
    expect(within(dialog).getByRole("button", { name: "Hide" })).toBeVisible();
    expect(
      within(dialog).queryByRole("button", { name: "Update Now" }),
    ).toBeNull();

    // Transition to task-waiting state.
    mock.push({ kind: "waiting", version: "0.1.17", scope: "backend" });
    expect(
      within(dialog).getByText("Ready once your active task finishes"),
    ).toBeVisible();
    expect(
      within(dialog).getByRole("button", { name: "Waiting…" }),
    ).toBeDisabled();
    expect(
      within(dialog).getByRole("button", { name: "Not Now" }),
    ).toBeEnabled();

    // Clicking inside sheet padding keeps it open; clicking dialog backdrop closes it.
    fireEvent.click(screen.getByTestId("desktop-update-sheet-inner"));
    expect(screen.getByRole("dialog")).toBeVisible();
    fireEvent.click(dialog);
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  it("shows error-toned orb and banner for rollback, preserves notice on Esc/close, dismisses on Not Now/Try Again, and supersedes rollback on active update", async () => {
    const mock = installMockUpdater({
      initialState: { kind: "idle" },
      info: {
        appVersion: "0.1.16",
        rollbackNotice: {
          fromVersion: "0.1.17",
          toVersion: "0.1.16",
          reason: "healthcheck failed",
        },
      },
      changelog: SAMPLE_FEED,
    });
    render(<DesktopUpdateEntry />);

    const orb = await screen.findByTestId("desktop-update-orb");
    expect(orb).toHaveAttribute("data-state", "rollback");
    expect(orb).toHaveAccessibleName(
      "Last update didn't finish · Click for details",
    );
    expect(screen.getByTestId("desktop-update-orb-signal")).toHaveAttribute(
      "data-tone",
      "error",
    );

    // Active state supersedes stale rollback notice.
    mock.push({ kind: "ready", version: "0.1.18", scope: "web" });
    expect(orb).toHaveAttribute("data-state", "ready");
    expect(screen.getByTestId("desktop-update-orb-signal")).toHaveAttribute(
      "data-tone",
      "amber",
    );

    // Back to idle brings rollback notice back until acknowledged.
    mock.push({ kind: "idle" });
    await waitFor(() => expect(orb).toHaveAttribute("data-state", "rollback"));

    fireEvent.click(orb);
    const dialog = await screen.findByRole("dialog", { name: "Linger 0.1.17" });
    expect(
      within(dialog).getByTestId("desktop-update-icon-badge"),
    ).toBeVisible();
    const alert = within(dialog).getByRole("alert");
    expect(alert).toHaveTextContent(/Update verification did not finish/);
    expect(within(dialog).getByText("Current v0.1.16")).toBeVisible();
    // v12 renders the understated error footnote below the white notes plate,
    // never inside a tinted box inside the plate.
    expect(alert.closest(".linger-upd-group")).toBeNull();

    // Closing with × preserves the rollback notice so user can return.
    fireEvent.click(within(dialog).getByRole("button", { name: "Close" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(mock.dismissRollbackNotice).not.toHaveBeenCalled();
    expect(screen.getByTestId("desktop-update-orb")).toBeVisible();

    // Reopen and click Try Again -> dismisses notice & calls check().
    fireEvent.click(screen.getByTestId("desktop-update-orb"));
    const reopened = await screen.findByRole("dialog", {
      name: "Linger 0.1.17",
    });
    fireEvent.click(
      within(reopened).getByRole("button", { name: "Try Again" }),
    );
    expect(mock.dismissRollbackNotice).toHaveBeenCalledOnce();
    expect(mock.check).toHaveBeenCalledOnce();
  });

  it("retries changelog loading on reopen after null, stale feed, or rejected fetch, and caches once matched", async () => {
    const staleFeed: DesktopChangelogFeed = {
      schema: 1,
      generatedAt: "2026-11-28T10:00:00Z",
      releases: [SAMPLE_FEED.releases[1]!],
    };
    const getChangelog = vi
      .fn<() => Promise<DesktopChangelogFeed | null>>()
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(staleFeed)
      .mockRejectedValueOnce(new Error("offline"))
      .mockResolvedValueOnce(SAMPLE_FEED);
    installMockUpdater({
      initialState: { kind: "ready", version: "0.1.17", scope: "web" },
      getChangelog,
    });
    render(<DesktopUpdateEntry />);

    const orb = await screen.findByTestId("desktop-update-orb");

    // 1. Offline null response shows fallback without looping, then retries on reopen.
    for (const attempt of [1, 2, 3]) {
      fireEvent.click(orb);
      const dialog = await screen.findByRole("dialog", {
        name: "Linger 0.1.17",
      });
      expect(
        await within(dialog).findByText(
          /Detailed release notes aren't available/,
        ),
      ).toBeVisible();
      expect(getChangelog).toHaveBeenCalledTimes(attempt);
      fireEvent.click(within(dialog).getByRole("button", { name: "Not Now" }));
      await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    }

    // 4. Matching feed renders notes for 0.1.17 and settles the cache.
    fireEvent.click(orb);
    const matchedDialog = await screen.findByRole("dialog", {
      name: "Linger 0.1.17",
    });
    expect(
      await within(matchedDialog).findByText(/Incremental hot updates:/),
    ).toBeVisible();
    expect(getChangelog).toHaveBeenCalledTimes(4);

    // 5. Reopening once matched reuses cached notes without re-fetching.
    fireEvent.click(
      within(matchedDialog).getByRole("button", { name: "Not Now" }),
    );
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    fireEvent.click(orb);
    const cachedDialog = await screen.findByRole("dialog", {
      name: "Linger 0.1.17",
    });
    expect(
      await within(cachedDialog).findByText(/Incremental hot updates:/),
    ).toBeVisible();
    expect(getChangelog).toHaveBeenCalledTimes(4);
  });

  it("shows a one-time completion toast after a 2+1 hot-update, opens release notes with installed clarity, and acknowledges via markChangelogSeen", async () => {
    const mock = installMockUpdater({
      initialState: { kind: "idle" },
      info: {
        appVersion: "0.1.17",
        shellVersion: "0.1.16",
        completedUpdate: { version: "0.1.17", fromVersion: "0.1.16" },
      },
      changelog: SAMPLE_FEED,
    });
    const { unmount } = render(<DesktopUpdateEntry />);

    const toast = await screen.findByTestId("desktop-update-completed-toast");
    expect(toast).toHaveTextContent("Updated to Linger 0.1.17");
    expect(toast.parentElement).toBe(document.body);

    fireEvent.click(
      within(toast).getByRole("button", { name: "Release notes" }),
    );
    expect(mock.markChangelogSeen).toHaveBeenCalledWith("0.1.17");
    await waitFor(() =>
      expect(screen.queryByTestId("desktop-update-completed-toast")).toBeNull(),
    );

    const dialog = await screen.findByRole("dialog", { name: "Linger 0.1.17" });
    expect(within(dialog).getByText("Just updated — up to date")).toBeVisible();
    expect(
      await within(dialog).findByTestId("desktop-update-installed-eyebrow"),
    ).toHaveTextContent("Installed version 0.1.17 · Release notes");
    expect(within(dialog).getByText(/Incremental hot updates:/)).toBeVisible();
    // Read-only release notes card hides duplicate current-version footer and Check for Updates CTA.
    expect(within(dialog).queryByText("Current v0.1.17")).toBeNull();
    expect(
      within(dialog).queryByRole("button", { name: "Check for Updates" }),
    ).toBeNull();
    // Only the top-right X close icon and the single bottom-right Close button exist.
    expect(within(dialog).getAllByRole("button")).toHaveLength(2);
    expect(
      within(dialog).getAllByRole("button", { name: "Close" }),
    ).toHaveLength(2);

    // Closing and triggering openDesktopUpdatePanel() while idle runs a silent check
    // rather than reopening an empty up-to-date dialog.
    fireEvent.click(
      within(dialog).getAllByRole("button", { name: "Close" })[1]!,
    );
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    act(() => {
      expect(openDesktopUpdatePanel()).toBe(true);
    });
    expect(mock.check).toHaveBeenCalledOnce();
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(
      await screen.findByTestId("desktop-update-uptodate-toast"),
    ).toHaveTextContent("You're up to date (v0.1.17)");
    unmount();

    // Dismissing the completion toast directly marks the version seen without opening the dialog.
    await setLanguage("zh-CN");
    const zhMock = installMockUpdater({
      initialState: { kind: "idle" },
      info: {
        appVersion: "0.1.17",
        shellVersion: "0.1.16",
        completedUpdate: { version: "0.1.17", fromVersion: "0.1.16" },
      },
      changelog: SAMPLE_FEED,
    });
    render(<DesktopUpdateEntry />);
    const zhToast = await screen.findByTestId("desktop-update-completed-toast");
    expect(zhToast).toHaveTextContent(
      zhCN.desktopUpdate.completedToast.replace("{version}", "0.1.17"),
    );
    fireEvent.click(
      within(zhToast).getByRole("button", {
        name: zhCN.desktopUpdate.dismissNotice,
      }),
    );
    expect(zhMock.markChangelogSeen).toHaveBeenCalledWith("0.1.17");
    await waitFor(() =>
      expect(screen.queryByTestId("desktop-update-completed-toast")).toBeNull(),
    );
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("auto-dismisses the completion toast after 8s while pausing on hover", async () => {
    vi.useFakeTimers();
    try {
      const mock = installMockUpdater({
        initialState: { kind: "idle" },
        info: {
          appVersion: "0.1.17",
          shellVersion: "0.1.16",
          completedUpdate: { version: "0.1.17", fromVersion: "0.1.16" },
        },
        changelog: SAMPLE_FEED,
      });
      render(<DesktopUpdateEntry />);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });

      const toast = screen.getByTestId("desktop-update-completed-toast");
      expect(toast).toBeVisible();

      // Hover pauses auto-dismiss so users can click Release notes comfortably.
      fireEvent.mouseEnter(toast);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(12_000);
      });
      expect(
        screen.getByTestId("desktop-update-completed-toast"),
      ).toBeVisible();
      expect(mock.markChangelogSeen).not.toHaveBeenCalled();

      // Focusing a button keeps pause active even if the pointer crosses and leaves.
      const notesBtn = within(toast).getByRole("button", {
        name: "Release notes",
      });
      fireEvent.focus(notesBtn);
      fireEvent.mouseLeave(toast);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(12_000);
      });
      expect(
        screen.getByTestId("desktop-update-completed-toast"),
      ).toBeVisible();
      expect(mock.markChangelogSeen).not.toHaveBeenCalled();

      // Transient non-idle state unmounts the toast while focused; returning to
      // idle remounts it with fresh hover/focus flags so auto-dismiss runs cleanly.
      mock.push({ kind: "failed", error: "transient" });
      expect(screen.queryByTestId("desktop-update-completed-toast")).toBeNull();
      mock.push({ kind: "idle" });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(
        screen.getByTestId("desktop-update-completed-toast"),
      ).toBeVisible();

      await act(async () => {
        await vi.advanceTimersByTimeAsync(8_000);
      });
      expect(screen.queryByTestId("desktop-update-completed-toast")).toBeNull();
      expect(mock.markChangelogSeen).toHaveBeenCalledWith("0.1.17");
    } finally {
      vi.useRealTimers();
    }
  });

  it("auto-dismisses the manual up-to-date capsule after 4s", async () => {
    vi.useFakeTimers();
    try {
      installMockUpdater({
        initialState: { kind: "idle" },
        changelog: SAMPLE_FEED,
      });
      render(<DesktopUpdateEntry />);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });

      act(() => {
        expect(openDesktopUpdatePanel()).toBe(true);
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });

      expect(
        screen.getByTestId("desktop-update-uptodate-toast"),
      ).toHaveTextContent("You're up to date (v0.1.16)");

      await act(async () => {
        await vi.advanceTimersByTimeAsync(4_000);
      });
      expect(screen.queryByTestId("desktop-update-uptodate-toast")).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it("ignores intermediate idle while api.check() is in flight and opens the sheet when ready arrives", async () => {
    let resolveCheck!: () => void;
    const mock = installMockUpdater({
      initialState: { kind: "idle" },
      changelog: SAMPLE_FEED,
    });
    mock.check.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          resolveCheck = resolve;
        }),
    );
    render(<DesktopUpdateEntry />);
    await vi.waitFor(() => {
      let opened = false;
      act(() => {
        opened = openDesktopUpdatePanel();
      });
      expect(opened).toBe(true);
    });
    expect(mock.check).toHaveBeenCalledOnce();

    // Intermediate checking -> idle while api.check() is still pending (e.g.
    // concurrent updater finishing first or async staging) must NOT flash
    // "You're up to date" or drop manualCheckRef — even if the user re-clicks
    // Check for Updates while checking is in progress.
    mock.push({ kind: "checking" });
    act(() => {
      expect(openDesktopUpdatePanel()).toBe(true);
    });
    expect(mock.check).toHaveBeenCalledOnce();
    mock.push({ kind: "idle" });
    expect(screen.queryByTestId("desktop-update-uptodate-toast")).toBeNull();
    expect(screen.queryByRole("dialog")).toBeNull();

    // Once the real update arrives before check() resolves, open the sheet.
    mock.push({
      kind: "ready",
      version: "0.1.17",
      scope: "web",
      action: "reload-page",
    });
    await act(async () => {
      resolveCheck();
    });

    const dialog = await screen.findByRole("dialog", { name: "Linger 0.1.17" });
    expect(
      within(dialog).getByRole("button", { name: "Update Now" }),
    ).toBeVisible();
    expect(screen.queryByTestId("desktop-update-uptodate-toast")).toBeNull();
  });

  it("still calls api.check() when manually triggered during an existing background check", async () => {
    let resolveCheck!: () => void;
    const mock = installMockUpdater({
      initialState: { kind: "checking" },
      changelog: SAMPLE_FEED,
    });
    mock.check.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          resolveCheck = resolve;
        }),
    );
    render(<DesktopUpdateEntry />);
    await vi.waitFor(() => {
      let opened = false;
      act(() => {
        opened = openDesktopUpdatePanel();
      });
      expect(opened).toBe(true);
    });
    expect(mock.check).toHaveBeenCalledOnce();

    // Intermediate idle while api.check() is pending is ignored; settling in
    // idle once api.check() resolves shows the up-to-date capsule.
    mock.push({ kind: "idle" });
    expect(screen.queryByTestId("desktop-update-uptodate-toast")).toBeNull();
    await act(async () => {
      resolveCheck();
    });
    expect(
      await screen.findByTestId("desktop-update-uptodate-toast"),
    ).toHaveTextContent("You're up to date (v0.1.16)");
  });

  it("falls back to currentVersion for non-numeric rollback sentinel toVersion and normalizes v-prefixed downloading labels", async () => {
    const mock = installMockUpdater({
      initialState: { kind: "idle" },
      info: {
        appVersion: "v0.1.16",
        rollbackNotice: {
          fromVersion: "0.1.17",
          toVersion: "baseline",
          reason: "Health check failed",
        },
      },
      changelog: SAMPLE_FEED,
    });
    render(<DesktopUpdateEntry />);
    const orb = await screen.findByTestId("desktop-update-orb");
    fireEvent.click(orb);

    const dialog = await screen.findByRole("dialog", { name: "Linger 0.1.17" });
    expect(dialog).toHaveTextContent(
      "Last update didn't finish; still on v0.1.16",
    );
    expect(dialog).not.toHaveTextContent("vbaseline");

    mock.push({
      kind: "downloading",
      version: "v0.1.17",
      scope: "shell",
      progress: {
        bytesDownloaded: 5 * 1024 * 1024,
        bytesTotal: 10 * 1024 * 1024,
        changedModules: ["shell"],
      },
    });
    expect(dialog).toHaveTextContent("Downloading Linger 0.1.17");
    expect(dialog).not.toHaveTextContent("Downloading Linger v0.1.17");
  });
});
