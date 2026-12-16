import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { DesktopPreventSleep } from "./desktop-prevent-sleep";
import type { DesktopSettingsSnapshot } from "./use-desktop-prevent-sleep";

function setDesktop(lingerDesktop: unknown) {
  Object.assign(window, { lingerDesktop });
}

afterEach(() => {
  cleanup();
  delete (window as { lingerDesktop?: unknown }).lingerDesktop;
});

describe("DesktopPreventSleep", () => {
  it("is absent in a browser", () => {
    const { container } = render(<DesktopPreventSleep />);
    expect(container).toBeEmptyDOMElement();
  });

  it("is absent in an older desktop app without preventSleep in settings", async () => {
    const get = vi.fn(async () => ({
      serverUrl: "http://127.0.0.1:3000",
      displayName: "Desk",
    }));
    const set = vi.fn();
    setDesktop({ settings: { get, set } });
    const { container } = render(<DesktopPreventSleep />);
    await waitFor(() => expect(get).toHaveBeenCalledOnce());
    expect(container).toBeEmptyDOMElement();
  });

  it("reads, toggles, and reports failures without resubscribing on rerenders", async () => {
    let listener: ((settings: { preventSleep?: boolean }) => void) | undefined;
    const unsubscribe = vi.fn();
    const get = vi.fn(async () => ({ preventSleep: false }));
    const set = vi
      .fn<
        (patch: { preventSleep: boolean }) => Promise<{ preventSleep: boolean }>
      >()
      .mockRejectedValueOnce(new Error("failed"))
      .mockResolvedValueOnce({ preventSleep: true });
    const onChange = vi.fn(
      (callback: (settings: { preventSleep?: boolean }) => void) => {
        listener = callback;
        return unsubscribe;
      },
    );
    setDesktop({ settings: { get, set, onChange } });

    const { rerender, unmount } = render(<DesktopPreventSleep />);
    const toggle = await screen.findByRole("switch", { name: "Keep online" });
    expect(screen.queryByText(/lid closed/)).toBeNull();
    expect(toggle).not.toBeChecked();
    expect(onChange).toHaveBeenCalledOnce();

    // Unrelated rerenders must not resubscribe or re-fetch.
    rerender(<DesktopPreventSleep className="settings" />);
    expect(get).toHaveBeenCalledOnce();
    expect(onChange).toHaveBeenCalledOnce();

    // A rejected update shows an error and leaves the switch unchanged.
    fireEvent.click(toggle);
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Could not update sleep setting. Try again.",
    );
    expect(toggle).not.toBeChecked();

    // Retrying succeeds and clears the error.
    fireEvent.click(toggle);
    await waitFor(() => expect(toggle).toBeChecked());
    expect(set).toHaveBeenLastCalledWith({ preventSleep: true });
    expect(screen.queryByRole("alert")).toBeNull();

    // Changes from the tray sync live into the Settings toggle.
    act(() => listener?.({ preventSleep: false }));
    expect(toggle).not.toBeChecked();

    unmount();
    expect(unsubscribe).toHaveBeenCalledOnce();
  });

  it("keeps a lid failure visible when the starting response arrives late", async () => {
    let push!: (value: DesktopSettingsSnapshot) => void;
    let finish!: (value: DesktopSettingsSnapshot) => void;
    setDesktop({
      settings: {
        get: async () => ({ preventSleep: false, closedLid: "off" }),
        set: () =>
          new Promise((resolve) => {
            finish = resolve;
          }),
        onChange: (listener: typeof push) => {
          push = listener;
        },
      },
    });
    render(<DesktopPreventSleep />);
    const toggle = await screen.findByRole("switch", { name: "Keep online" });
    expect(screen.getByText(/lid closed/)).toBeVisible();
    fireEvent.click(toggle);
    await act(async () => {
      push({ preventSleep: true, closedLid: "failed" });
      finish({ preventSleep: true, closedLid: "starting" });
    });
    expect(toggle).toBeChecked();
    expect(screen.getByRole("alert")).toHaveTextContent(/Leave it open/);
    act(() => push({ preventSleep: true, closedLid: "active" }));
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.getByText(/lid closed/)).toBeVisible();
    act(() => push({ preventSleep: false, closedLid: "failed" }));
    expect(toggle).not.toBeChecked();
    expect(screen.getByRole("alert")).toHaveTextContent(
      /restore power settings/,
    );
  });

  it("ignores a stale initial get response after a newer onChange update", async () => {
    let resolveGet!: (value: { preventSleep: boolean }) => void;
    let listener: ((settings: { preventSleep?: boolean }) => void) | undefined;
    const get = vi.fn(
      () =>
        new Promise<{ preventSleep: boolean }>((resolve) => {
          resolveGet = resolve;
        }),
    );
    const set = vi.fn();
    const onChange = vi.fn(
      (callback: (settings: { preventSleep?: boolean }) => void) => {
        listener = callback;
        return () => {};
      },
    );
    setDesktop({ settings: { get, set, onChange } });

    render(<DesktopPreventSleep />);
    act(() => listener?.({ preventSleep: true }));
    const toggle = await screen.findByRole("switch", { name: "Keep online" });
    expect(toggle).toBeChecked();

    await act(async () => {
      resolveGet({ preventSleep: false });
    });
    expect(toggle).toBeChecked();
  });
});
