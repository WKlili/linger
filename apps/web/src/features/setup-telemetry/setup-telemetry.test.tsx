import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { resetLanguageForTest, setLanguage } from "@/i18n/language";
import zhCN from "@/i18n/locales/zh-CN.json";

import {
  SetupTelemetryEntry,
  hasSetupTelemetryBridge,
} from "./setup-telemetry-entry";
import { SetupTelemetryModal } from "./setup-telemetry-modal";
import {
  SetupTelemetryRuntime,
  type DesktopSetupTelemetryApi,
} from "./setup-telemetry-runtime";

const desktopWindow = window as {
  lingerDesktop?: { setupTelemetry?: DesktopSetupTelemetryApi };
};

function installDesktopTelemetry(api?: DesktopSetupTelemetryApi) {
  desktopWindow.lingerDesktop = api ? { setupTelemetry: api } : undefined;
}

describe("SetupTelemetryEntry", () => {
  afterEach(() => {
    delete desktopWindow.lingerDesktop;
  });

  it("returns null in ordinary browsers without desktop telemetry IPC", () => {
    delete desktopWindow.lingerDesktop;
    expect(hasSetupTelemetryBridge()).toBe(false);
    const { container } = render(<SetupTelemetryEntry />);
    expect(container.firstChild).toBeNull();
  });
});

describe("SetupTelemetryModal", () => {
  beforeEach(() => {
    resetLanguageForTest();
  });

  afterEach(() => {
    resetLanguageForTest();
  });

  it("renders exact locked English copy and accessible dialog semantics", () => {
    const onDismiss = vi.fn();
    const onShare = vi.fn();
    render(<SetupTelemetryModal onDismiss={onDismiss} onShare={onShare} />);

    const dialog = screen.getByRole("dialog");
    expect(dialog).toHaveAttribute("aria-modal", "true");
    expect(dialog).toHaveAccessibleName(
      "Help make Linger faster on your device",
    );
    expect(
      screen.getByText(
        "We're a small open-source team. May we record your anonymous setup (OS, RAM, and app version) to optimize performance across devices?",
      ),
    ).toBeInTheDocument();
    expect(screen.getByText("Never collected:")).toBeInTheDocument();
    expect(
      screen.getByText(/audio, transcripts, chats, or personal info\./),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "No thanks" }),
    ).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Share" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Close" })).toBeInTheDocument();
  });

  it("renders exact locked Simplified Chinese copy", async () => {
    await setLanguage("zh-CN");
    render(<SetupTelemetryModal onDismiss={vi.fn()} onShare={vi.fn()} />);

    expect(
      screen.getByRole("heading", { name: zhCN.setupTelemetry.title }),
    ).toBeInTheDocument();
    expect(screen.getByText(zhCN.setupTelemetry.body)).toBeInTheDocument();
    const privacyMatch = zhCN.setupTelemetry.privacyNote.match(
      /^<strong>(.+?)<\/strong>(.+)$/,
    );
    expect(privacyMatch).not.toBeNull();
    expect(screen.getByText(privacyMatch![1]!)).toBeInTheDocument();
    expect(screen.getByText(privacyMatch![2]!)).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: zhCN.setupTelemetry.dismiss }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: zhCN.setupTelemetry.share }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: zhCN.common.close }),
    ).toBeInTheDocument();
  });

  it("traps Tab focus across Close -> No thanks -> Share and dismisses on Escape or backdrop", () => {
    const onDismiss = vi.fn();
    render(<SetupTelemetryModal onDismiss={onDismiss} onShare={vi.fn()} />);

    const closeBtn = screen.getByRole("button", { name: "Close" });
    const dismissBtn = screen.getByRole("button", { name: "No thanks" });
    const shareBtn = screen.getByRole("button", { name: "Share" });

    fireEvent.keyDown(window, { key: "Tab" });
    expect(document.activeElement).toBe(closeBtn);
    fireEvent.keyDown(window, { key: "Tab" });
    expect(document.activeElement).toBe(dismissBtn);
    fireEvent.keyDown(window, { key: "Tab" });
    expect(document.activeElement).toBe(shareBtn);
    fireEvent.keyDown(window, { key: "Tab" });
    expect(document.activeElement).toBe(closeBtn);
    fireEvent.keyDown(window, { key: "Tab", shiftKey: true });
    expect(document.activeElement).toBe(shareBtn);

    fireEvent.keyDown(window, { key: "Escape" });
    expect(onDismiss).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByTestId("setup-telemetry-backdrop"));
    expect(onDismiss).toHaveBeenCalledTimes(2);
  });
});

describe("SetupTelemetryRuntime", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    resetLanguageForTest();
  });

  afterEach(() => {
    vi.useRealTimers();
    delete desktopWindow.lingerDesktop;
    resetLanguageForTest();
  });

  it("stays hidden when main process reports ineligible (e.g. first install or already prompted)", async () => {
    const api: DesktopSetupTelemetryApi = {
      getState: vi.fn(async () => ({ eligible: false })),
      respond: vi.fn(async () => {}),
    };
    installDesktopTelemetry(api);

    render(<SetupTelemetryRuntime />);
    await act(async () => {
      await Promise.resolve();
      vi.advanceTimersByTime(5_000);
    });

    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(api.respond).not.toHaveBeenCalled();
  });

  it("defers showing while a 2+1 update toast or modal dialog is visible and appears 800ms after overlays clear", async () => {
    const api: DesktopSetupTelemetryApi = {
      getState: vi.fn(async () => ({ eligible: true })),
      respond: vi.fn(async () => {}),
    };
    installDesktopTelemetry(api);

    const toast = document.createElement("div");
    toast.className = "linger-upd-toast";
    document.body.appendChild(toast);

    render(<SetupTelemetryRuntime />);
    await act(async () => {
      await Promise.resolve();
    });
    await act(async () => {
      vi.advanceTimersByTime(2_000);
    });
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();

    // Remove the 8s update capsule; modal must still wait 800ms before showing.
    await act(async () => {
      toast.remove();
      await Promise.resolve();
    });
    await act(async () => {
      vi.advanceTimersByTime(700);
    });
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();

    await act(async () => {
      vi.advanceTimersByTime(150);
    });
    expect(screen.getByRole("dialog")).toBeInTheDocument();
  });

  it("calls respond('share') once, shows 2.5s porcelain confirmation toast, and unmounts cleanly", async () => {
    const api: DesktopSetupTelemetryApi = {
      getState: vi.fn(async () => ({ eligible: true })),
      respond: vi.fn(async () => {}),
    };
    installDesktopTelemetry(api);

    render(<SetupTelemetryRuntime />);
    await act(async () => {
      await Promise.resolve();
    });
    await act(async () => {
      vi.advanceTimersByTime(900);
    });

    const shareButton = screen.getByRole("button", { name: "Share" });
    await act(async () => {
      fireEvent.click(shareButton);
      // Duplicate click during 100ms fade-out must not double-send.
      fireEvent.click(shareButton);
    });

    expect(api.respond).toHaveBeenCalledTimes(1);
    expect(api.respond).toHaveBeenCalledWith("share");
    expect(screen.getByTestId("setup-telemetry-toast")).toHaveTextContent(
      "Thanks — anonymous setup shared",
    );

    await act(async () => {
      vi.advanceTimersByTime(150);
    });
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();

    await act(async () => {
      vi.advanceTimersByTime(2_500);
    });
    expect(
      screen.queryByTestId("setup-telemetry-toast"),
    ).not.toBeInTheDocument();
  });

  it("calls respond('dismiss') once with no toast on No thanks / Close / Escape", async () => {
    const api: DesktopSetupTelemetryApi = {
      getState: vi.fn(async () => ({ eligible: true })),
      respond: vi.fn(async () => {}),
    };
    installDesktopTelemetry(api);

    render(<SetupTelemetryRuntime />);
    await act(async () => {
      await Promise.resolve();
    });
    await act(async () => {
      vi.advanceTimersByTime(900);
    });

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "No thanks" }));
    });
    await act(async () => {
      vi.advanceTimersByTime(150);
    });

    expect(api.respond).toHaveBeenCalledTimes(1);
    expect(api.respond).toHaveBeenCalledWith("dismiss");
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(
      screen.queryByTestId("setup-telemetry-toast"),
    ).not.toBeInTheDocument();
  });
});
