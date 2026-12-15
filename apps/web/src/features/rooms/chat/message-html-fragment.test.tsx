import { act, fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import { setTheme } from "@/app/theme";
import { defineGlobalProperty } from "@/test/global-properties";

import {
  fragmentDownloadFileName,
  htmlFragmentSizeMessageType,
  htmlFragmentThemeMessageType,
} from "./html-fragment-host";
import { MessageHtmlFragment } from "./message-html-fragment";

describe("MessageHtmlFragment", () => {
  it("updates mounted frames in place and stops sending the palette on unmount", () => {
    const { unmount } = render(
      <MessageHtmlFragment html="<input>" title="Calculator" />,
    );
    const frame = screen.getByTitle<HTMLIFrameElement>("Calculator");
    const source = frame.srcdoc;
    const post = vi.spyOn(frame.contentWindow!, "postMessage");
    const root = document.documentElement;
    root.style.colorScheme = "dark";
    root.style.setProperty("--app-ink", "#eeeeee");
    act(() => setTheme("dark"));
    expect(post).toHaveBeenCalledWith(
      {
        type: htmlFragmentThemeMessageType,
        theme: expect.objectContaining({
          "color-scheme": "dark",
          "--color-text-primary": "#eeeeee",
        }),
      },
      "*",
    );
    expect(screen.getByTitle("Calculator")).toBe(frame);
    expect(frame.srcdoc).toBe(source);
    post.mockClear();
    fireEvent.load(frame);
    expect(post).toHaveBeenCalledTimes(1);
    unmount();
    act(() => setTheme("light"));
    expect(post).toHaveBeenCalledTimes(1);
  });

  it("inlines hosted HTML in a script-only sandbox iframe", () => {
    render(
      <MessageHtmlFragment
        html={"<div class='option'>Pine Green Strategy</div>"}
        title="Visual fragment"
      />,
    );

    const frame = screen.getByTitle("Visual fragment");
    expect(frame).toHaveAttribute("sandbox", "allow-scripts");
    expect(frame).not.toHaveAttribute(
      "sandbox",
      "allow-scripts allow-same-origin",
    );
    expect(frame).toHaveAttribute(
      "srcdoc",
      expect.stringContaining("Pine Green Strategy"),
    );
    expect(frame.getAttribute("srcdoc")).toContain('id="vis-container"');
    expect(frame.getAttribute("srcdoc")).toContain("#vis-container > svg");
    expect(frame.getAttribute("srcdoc")).toContain(htmlFragmentSizeMessageType);
  });

  it("wraps a fixed-size SVG fragment so it can scale inside vis-container", () => {
    render(
      <MessageHtmlFragment
        html={
          '<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="760"></svg>'
        }
        title="Architecture diagram"
      />,
    );

    const srcdoc =
      screen.getByTitle("Architecture diagram").getAttribute("srcdoc") ?? "";
    expect(srcdoc).toContain('id="vis-container"');
    expect(srcdoc).toContain('width="1200" height="760"');
    expect(srcdoc).toContain("max-width: 100%");
    expect(srcdoc).toContain("height: auto");
  });

  it("exposes copy and download actions without save-as-artifact", async () => {
    const html = '<svg xmlns="http://www.w3.org/2000/svg"></svg>';
    const writeText = vi.fn(async (_text: string) => undefined);
    defineGlobalProperty(navigator, "clipboard", { value: { writeText } });
    render(<MessageHtmlFragment html={html} title="Architecture diagram" />);

    fireEvent.click(screen.getByRole("button", { name: "Widget actions" }));
    const copyItem = screen.getByRole("menuitem", {
      name: "Copy to clipboard",
    });
    expect(copyItem).toBeVisible();
    expect(copyItem).toHaveClass("whitespace-nowrap");
    expect(screen.getByRole("menuitem", { name: "Download file" })).toHaveClass(
      "whitespace-nowrap",
    );
    expect(screen.queryByText("Save as artifact")).not.toBeInTheDocument();

    fireEvent.click(
      screen.getByRole("menuitem", { name: "Copy to clipboard" }),
    );
    await vi.waitFor(() => {
      expect(writeText).toHaveBeenCalledWith(html);
    });
  });

  it("creates the iframe only once the fragment nears the viewport", () => {
    let enter: () => void = () => {};
    const observe = vi.fn();
    const disconnect = vi.fn();
    const init = vi.fn();
    vi.stubGlobal(
      "IntersectionObserver",
      class {
        constructor(
          callback: IntersectionObserverCallback,
          options: IntersectionObserverInit,
        ) {
          init(options);
          enter = () =>
            callback(
              [{ isIntersecting: true } as IntersectionObserverEntry],
              this as unknown as IntersectionObserver,
            );
        }
        observe = observe;
        disconnect = disconnect;
      },
    );
    try {
      const { container } = render(
        <div style={{ overflowY: "auto" }} data-testid="scroller">
          <MessageHtmlFragment html="<p>Widget</p>" title="Deferred widget" />
        </div>,
      );
      // The margin applies to the timeline scroller, not the page viewport.
      expect(init).toHaveBeenCalledWith({
        root: screen.getByTestId("scroller"),
        rootMargin: "600px 0px",
      });

      expect(container.querySelector("iframe")).toBeNull();
      expect(screen.getByRole("img", { name: "Deferred widget" })).toHaveStyle({
        height: "50px",
      });
      expect(observe).toHaveBeenCalledOnce();

      act(() => enter());

      expect(screen.getByTitle("Deferred widget").tagName).toBe("IFRAME");
      expect(
        screen.queryByRole("img", { name: "Deferred widget" }),
      ).not.toBeInTheDocument();
      expect(disconnect).toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("names downloaded SVG fragments from the message title", () => {
    expect(
      fragmentDownloadFileName(
        "Architecture diagram",
        '<svg xmlns="http://www.w3.org/2000/svg"></svg>',
      ),
    ).toBe("Architecture-diagram.svg");
  });
});
