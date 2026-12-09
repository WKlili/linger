import { describe, expect, it } from "vitest";
import { planDevRustXNG } from "./dev-rustxng.js";

describe("planDevRustXNG", () => {
  it("skips cleanly when RUSTXNG_URL is unset", () => {
    expect(planDevRustXNG({})).toEqual({
      action: "skip",
      reason: "RUSTXNG_URL is unset; skipping local RustXNG sidecar.",
    });
  });

  it("skips when RUSTXNG_URL targets a non-loopback host", () => {
    expect(
      planDevRustXNG({ RUSTXNG_URL: "http://rustxng.internal:29483" }),
    ).toEqual({
      action: "skip",
      reason:
        "Using the RustXNG server at http://rustxng.internal:29483 that RUSTXNG_URL names.",
    });
  });

  it("plans a local sidecar run for loopback RUSTXNG_URL", () => {
    expect(
      planDevRustXNG(
        { RUSTXNG_URL: "http://127.0.0.1:29483" },
        "/tmp/settings.toml",
      ),
    ).toEqual({
      action: "run",
      httpPort: 29483,
      settingsPath: "/tmp/settings.toml",
    });
  });

  it("rejects non-http protocols", () => {
    expect(() =>
      planDevRustXNG({ RUSTXNG_URL: "ws://127.0.0.1:29483" }),
    ).toThrow(/http or https/i);
  });
});
