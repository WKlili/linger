import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeAll, expect, it, vi } from "vitest";

import {
  createDocumentTestRuntime,
  seedUploadedDocument,
} from "@/test/document-scenarios";
import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import { DocumentVersionPreview } from "../documents/document-version-preview";
import { ArtifactPreviewSurface } from "./artifact-preview-surface";
import { PreviewSessionExpiryNotice } from "./preview-session-expiry-notice";

const MAX_SET_TIMEOUT_MS = 2_147_483_647;
const ONE_DAY_MS = 24 * 60 * 60 * 1000;
const HUNDRED_YEARS_MS = 100 * 365 * ONE_DAY_MS;

// These cases exercise session expiry and refresh, not the renderer's cold
// module load. Prepare the real renderer before starting the expiry clock.
beforeAll(async () => {
  await import("@/components/read-only-blocknote-document");
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

for (const surface of ["details", "attachment"] as const) {
  for (const kind of ["html", "markdown"] as const) {
    it(`${surface} ${kind} restores expired resources only on explicit refresh`, async () => {
      const runtime = createDocumentTestRuntime();

      const filename = kind === "html" ? "index.html" : "readme.md";
      const document = await seedUploadedDocument(
        runtime,
        `recovery-${surface}-${kind}`,
        {
          file: new File(
            [kind === "html" ? "<h1>Preview</h1>" : "![Logo](./logo.png)"],
            filename,
            { type: `text/${kind}` },
          ),
          representationFormat: "binary",
        },
      );
      let sessionNumber = 0;
      const create = vi.fn(() => ({
        expires_at: new Date(Date.now() + 600000).toISOString(),
        preview_url: `https://preview.example.test/v0/document-previews/token-${++sessionNumber}/${filename}`,
      }));
      runtime.server.on(
        "POST",
        "/v0/document-versions/{documentVersionId}/preview-sessions",
        create,
      );
      const element = (title: string) => (
        <TeamHubRuntimeProvider runtime={runtime}>
          {surface === "details" ? (
            <DocumentVersionPreview
              client={runtime.client}
              document={{ ...document, title }}
            />
          ) : (
            <ArtifactPreviewSurface node={{ ...document, title }} />
          )}
        </TeamHubRuntimeProvider>
      );
      // Keep promise scheduling live while driving the session expiry clock.
      vi.useFakeTimers({ shouldAdvanceTime: true });
      const view = render(element(document.title));
      if (kind === "html") {
        expect(
          await vi.waitFor(() => screen.getByTitle(`Preview ${filename}`), {
            timeout: 5_000,
          }),
        ).toHaveAttribute("src", expect.stringContaining("/token-1/"));
      } else {
        expect(
          await vi.waitFor(() => screen.getByRole("img", { name: "Logo" }), {
            timeout: 5_000,
          }),
        ).toHaveAttribute(
          "src",
          "https://preview.example.test/v0/document-previews/token-1/logo.png",
        );
      }
      await act(async () => {
        await vi.advanceTimersByTimeAsync(300000);
      });
      view.rerender(element("Unrelated title change"));
      expect(
        screen.queryByRole("button", { name: "Refresh preview" }),
      ).toBeNull();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(301000);
      });
      expect(create).toHaveBeenCalledTimes(1);
      fireEvent.click(screen.getByRole("button", { name: "Refresh preview" }));
      await vi.waitFor(() => {
        expect(create).toHaveBeenCalledTimes(2);
        expect(create).toHaveBeenLastCalledWith(
          expect.objectContaining({
            params: { documentVersionId: document.current_version!.id },
          }),
        );
        expect(
          screen.queryByRole("button", { name: "Refresh preview" }),
        ).toBeNull();
        const resource =
          kind === "html"
            ? screen.getByTitle(`Preview ${filename}`)
            : screen.getByRole("img", { name: "Logo" });
        expect(resource).toHaveAttribute(
          "src",
          expect.stringContaining("/token-2/"),
        );
      });
      view.unmount();
    });
  }
}

it("does not trigger immediate expiry or overflow setTimeout for 100-year preview links", async () => {
  const runtime = createDocumentTestRuntime();
  const document = await seedUploadedDocument(runtime, "long-lived-html", {
    file: new File(["<h1>Long-lived</h1>"], "index.html", {
      type: "text/html",
    }),
    representationFormat: "binary",
  });
  const baseNow = Date.parse("2026-12-14T00:00:00Z");
  vi.useFakeTimers({ shouldAdvanceTime: true, now: baseNow });
  const setTimeoutSpy = vi.spyOn(window, "setTimeout");

  const longExpiresAt = new Date(baseNow + HUNDRED_YEARS_MS).toISOString();
  runtime.server.on(
    "POST",
    "/v0/document-versions/{documentVersionId}/preview-sessions",
    () => ({
      expires_at: longExpiresAt,
      preview_url:
        "https://preview.example.test/v0/document-previews/token-long/index.html",
    }),
  );

  const view = render(
    <TeamHubRuntimeProvider runtime={runtime}>
      <ArtifactPreviewSurface node={document} />
    </TeamHubRuntimeProvider>,
  );

  expect(
    await vi.waitFor(() => screen.getByTitle("Preview index.html"), {
      timeout: 5_000,
    }),
  ).toHaveAttribute("src", expect.stringContaining("/token-long/"));

  // Every scheduled delay must stay within the 32-bit signed int ceiling so
  // browsers/Electron never wrap it to 0 ms.
  for (const [, delay] of setTimeoutSpy.mock.calls) {
    if (typeof delay === "number") {
      expect(delay).toBeLessThanOrEqual(MAX_SET_TIMEOUT_MS);
    }
  }

  // Still not expired immediately, after the old 10-minute TTL, or past the
  // first 24.85-day chunk boundary.
  for (const stepMs of [1_000, 10 * 60 * 1_000, MAX_SET_TIMEOUT_MS + 1_000]) {
    await act(async () => {
      await vi.advanceTimersByTimeAsync(stepMs);
    });
    expect(
      screen.queryByRole("button", { name: "Refresh preview" }),
    ).toBeNull();
  }

  view.unmount();
});

it("chains safe setTimeout chunks across the 32-bit boundary and fires at exact deadline", async () => {
  const baseNow = Date.parse("2026-12-14T00:00:00Z");
  vi.useFakeTimers({ now: baseNow });
  const setTimeoutSpy = vi.spyOn(window, "setTimeout");
  const onRefresh = vi.fn();
  const thirtyDaysMs = 30 * ONE_DAY_MS;
  const expiresAt = new Date(baseNow + thirtyDaysMs).toISOString();

  const view = render(
    <PreviewSessionExpiryNotice expiresAt={expiresAt} onRefresh={onRefresh} />,
  );

  // First timer is clamped to MAX_SET_TIMEOUT_MS instead of overflowing.
  expect(setTimeoutSpy).toHaveBeenCalledWith(
    expect.any(Function),
    MAX_SET_TIMEOUT_MS,
  );
  expect(screen.queryByRole("status")).toBeNull();

  // Crossing the first 24.85-day chunk reschedules the remaining ~5.14 days
  // without prematurely displaying the expiry banner.
  await act(async () => {
    await vi.advanceTimersByTimeAsync(MAX_SET_TIMEOUT_MS);
  });
  expect(screen.queryByRole("status")).toBeNull();
  expect(setTimeoutSpy).toHaveBeenLastCalledWith(
    expect.any(Function),
    thirtyDaysMs - MAX_SET_TIMEOUT_MS,
  );

  // One millisecond before the real deadline: still active.
  const remaining = thirtyDaysMs - MAX_SET_TIMEOUT_MS;
  await act(async () => {
    await vi.advanceTimersByTimeAsync(remaining - 1);
  });
  expect(screen.queryByRole("status")).toBeNull();

  // At the exact deadline: shows notice and calls onRefresh when clicked.
  await act(async () => {
    await vi.advanceTimersByTimeAsync(1);
  });
  expect(screen.getByRole("status")).toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "Refresh preview" }));
  expect(onRefresh).toHaveBeenCalledTimes(1);

  view.unmount();
});

it("shows expiry notice promptly when expiresAt is already in the past", async () => {
  const baseNow = Date.parse("2026-12-14T00:00:00Z");
  vi.useFakeTimers({ now: baseNow });
  const onRefresh = vi.fn();

  const view = render(
    <PreviewSessionExpiryNotice
      expiresAt={new Date(baseNow - 5_000).toISOString()}
      onRefresh={onRefresh}
    />,
  );

  await act(async () => {
    await vi.advanceTimersByTimeAsync(0);
  });
  expect(screen.getByRole("status")).toBeInTheDocument();
  view.unmount();
});
