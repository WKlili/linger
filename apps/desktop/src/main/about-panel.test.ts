import { describe, expect, it, vi } from "vitest";

import { syncAboutPanelVersion } from "./about-panel.js";

describe("syncAboutPanelVersion", () => {
  it("updates applicationVersion to the active 2+1 effective app version and keeps shellVersion in version", () => {
    const setAboutPanelOptions = vi.fn();
    expect(
      syncAboutPanelVersion({ setAboutPanelOptions }, "0.2.6", "0.2.5"),
    ).toBe(true);
    expect(setAboutPanelOptions).toHaveBeenCalledExactlyOnceWith({
      applicationVersion: "0.2.6",
      version: "0.2.5",
    });
  });

  it("falls back to shellVersion when effectiveAppVersion is blank", () => {
    const setAboutPanelOptions = vi.fn();
    expect(syncAboutPanelVersion({ setAboutPanelOptions }, "  ", "0.2.5")).toBe(
      true,
    );
    expect(setAboutPanelOptions).toHaveBeenCalledExactlyOnceWith({
      applicationVersion: "0.2.5",
      version: "0.2.5",
    });
  });

  it("returns false safely when setAboutPanelOptions is unavailable or versions are empty", () => {
    expect(syncAboutPanelVersion({}, "0.2.6", "0.2.5")).toBe(false);
    const setAboutPanelOptions = vi.fn();
    expect(syncAboutPanelVersion({ setAboutPanelOptions }, "", "")).toBe(false);
    expect(setAboutPanelOptions).not.toHaveBeenCalled();
  });
});
