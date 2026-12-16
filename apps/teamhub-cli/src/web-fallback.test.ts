import { mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { runCli } from "./cli.js";
import { displayText } from "./display-text.js";
import { requestUrlText } from "./test-support/fetch-text.js";
import { loadDaemonWebBridge } from "./web-daemon-client.js";
import {
  classifyStructuredPage,
  isIntranetURL,
  isNonPublicIP,
} from "./web-signals.js";

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(
    roots.splice(0).map((root) => rm(root, { recursive: true, force: true })),
  );
});

async function makeFixture(
  respond: (url: string, body: unknown, headers: Headers) => Response,
  options?: {
    withBridge?: boolean;
    capabilities?: readonly string[];
    lookupHost?: (hostname: string) => Promise<readonly string[]>;
  },
) {
  const cwd = await mkdtemp(path.join(tmpdir(), "teamhub-web-fb-"));
  roots.push(cwd);
  let bridgeConfigPath: string | undefined;
  if (options?.withBridge) {
    bridgeConfigPath = path.join(cwd, "web-access.json");
    await writeFile(
      bridgeConfigPath,
      JSON.stringify({
        version: 1,
        url: "http://127.0.0.1:43123",
        token: "secret-bridge-token",
        capabilities: options.capabilities ?? [
          "anonymous_headless",
          "anonymous_window",
          "logged_in_window",
        ],
      }),
      { mode: 0o600 },
    );
  }
  const calls: { url: string; body: unknown; auth: string | null }[] = [];
  const output: string[] = [];
  const errors: string[] = [];
  const fetcher = vi.fn<typeof fetch>(async (url, init) => {
    const body = init?.body ? JSON.parse(displayText(init.body)) : undefined;
    const headers = new Headers(init?.headers);
    calls.push({
      url: requestUrlText(url),
      body,
      auth: headers.get("authorization"),
    });
    return respond(requestUrlText(url), body, headers);
  });
  const run = (args: string[]) =>
    runCli(args, {
      cwd,
      env: {
        TEAMHUB_URL: "https://teamhub.example",
        TEAMHUB_TOKEN: "th_agent_fixture",
        TEAMHUB_TENANT_ID: "tenant_1",
        TEAMHUB_AGENT_ID: "agent_1",
        ...(bridgeConfigPath
          ? { LINGER_WEB_ACCESS_CONFIG: bridgeConfigPath }
          : {}),
      },
      fetch: fetcher,
      lookupHost: options?.lookupHost ?? (async () => ["93.184.216.34"]),
      stdout: (s) => void output.push(s),
      stderr: (s) => void errors.push(s),
    });
  return { cwd, calls, output, errors, run, bridgeConfigPath };
}

function teamHubError(
  status: number,
  code: string,
  details: Record<string, unknown>,
) {
  return Response.json(
    {
      error: {
        code,
        message: "server prose",
        request_id: "req_1",
        details,
      },
    },
    { status },
  );
}

describe("web-signals structured checks", () => {
  it("identifies private, loopback, CGNAT, link-local, ULA, and IMDS addresses", async () => {
    for (const ip of [
      "127.0.0.1",
      "10.0.0.5",
      "172.16.0.1",
      "192.168.1.1",
      "100.64.0.1",
      "100.100.100.200",
      "169.254.169.254",
      "::1",
      "::ffff:127.0.0.1",
      "fe80::1",
      "fd00:ec2::254",
      "fc00::1",
    ]) {
      expect(isNonPublicIP(ip), ip).toBe(true);
    }
    expect(isNonPublicIP("93.184.216.34")).toBe(false);
    expect(isNonPublicIP("2606:2800:220:1:248:1893:25c8:1946")).toBe(false);

    expect(await isIntranetURL("http://localhost:3000/")).toBe(true);
    expect(await isIntranetURL("http://app.localhost:3000/")).toBe(true);
    expect(await isIntranetURL("http://nas.local/")).toBe(true);
    expect(await isIntranetURL("http://intranet/")).toBe(true);
    expect(await isIntranetURL("http://metadata.google.internal/")).toBe(true);
    expect(
      await isIntranetURL("https://unresolvable.internal/", async () => {
        throw new Error("ENOTFOUND");
      }),
    ).toBe(true);
    expect(
      await isIntranetURL("https://empty-dns.internal/", async () => []),
    ).toBe(true);
    expect(
      await isIntranetURL("https://dual.example/", async () => [
        "93.184.216.34",
        "127.0.0.1",
      ]),
    ).toBe(true);
    expect(
      await isIntranetURL("https://public.example/", async () => [
        "93.184.216.34",
      ]),
    ).toBe(false);
  });

  it("classifies captcha, login, short_body, and ok strictly structurally", () => {
    expect(
      classifyStructuredPage({
        url: "https://example.com",
        httpStatus: 429,
        wwwAuthenticate: false,
        cfMitigatedChallenge: false,
        hasPasswordInput: false,
        iframeUrls: [],
        bodyLength: 500,
      }),
    ).toBe("captcha");
    expect(
      classifyStructuredPage({
        url: "https://accounts.google.com/v3/signin",
        httpStatus: 200,
        wwwAuthenticate: false,
        cfMitigatedChallenge: false,
        hasPasswordInput: false,
        iframeUrls: [],
        bodyLength: 500,
      }),
    ).toBe("login");
    expect(
      classifyStructuredPage({
        url: "https://example.com/signin",
        httpStatus: 200,
        wwwAuthenticate: false,
        cfMitigatedChallenge: false,
        hasPasswordInput: true,
        iframeUrls: [],
        bodyLength: 80,
      }),
    ).toBe("login");
    expect(
      classifyStructuredPage({
        url: "https://example.com/article",
        httpStatus: 200,
        wwwAuthenticate: false,
        cfMitigatedChallenge: false,
        hasPasswordInput: true,
        iframeUrls: [],
        bodyLength: 400,
      }),
    ).toBe("ok");
  });
});

describe("web-daemon-client security checks", () => {
  it("rejects non-loopback bridge URLs and symlink configs", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "teamhub-bridge-sec-"));
    roots.push(dir);
    const badUrlFile = path.join(dir, "bad-url.json");
    await writeFile(
      badUrlFile,
      JSON.stringify({
        version: 1,
        url: "https://evil.example",
        token: "tok",
        capabilities: ["anonymous_headless"],
      }),
    );
    expect(await loadDaemonWebBridge(badUrlFile)).toBeUndefined();

    const credUrlFile = path.join(dir, "cred-url.json");
    await writeFile(
      credUrlFile,
      JSON.stringify({
        version: 1,
        url: "http://user:pass@127.0.0.1:41234",
        token: "tok",
      }),
    );
    expect(await loadDaemonWebBridge(credUrlFile)).toBeUndefined();

    const goodFile = path.join(dir, "good.json");
    await writeFile(
      goodFile,
      JSON.stringify({
        version: 1,
        url: "http://127.0.0.1:41234",
        token: "tok",
      }),
    );
    const linkFile = path.join(dir, "link.json");
    await symlink(goodFile, linkFile);
    expect(await loadDaemonWebBridge(linkFile)).toBeUndefined();
    expect(await loadDaemonWebBridge(goodFile)).toBeDefined();
  });
});

describe("web search S0-S9 auto-fallback chain", () => {
  it("S4/S5 -> S6 -> SR: falls back to local anonymous headless search when TeamHub returns browser_search next", async () => {
    const f = await makeFixture(
      (url, body) => {
        if (url.endsWith("/api/agent/v1/web/search")) {
          return teamHubError(503, "DEPENDENCY_UNAVAILABLE", {
            tip_posted: true,
            next: ["browser_search"],
          });
        }
        if (url === "http://127.0.0.1:43123/v1/web/search") {
          expect(body).toMatchObject({
            query: "go 1.24",
            channel: "anonymous_headless",
          });
          return Response.json({
            channel: "anonymous_headless",
            engine: "bing",
            query: "go 1.24",
            final_url: "https://www.bing.com/search?q=go+1.24",
            signal: "ok",
            results: [
              {
                title: "Go 1.24 Release Notes",
                url: "https://go.dev/doc/go1.24",
                snippet: "Release notes",
              },
            ],
          });
        }
        return Response.json({}, { status: 500 });
      },
      { withBridge: true },
    );

    expect(await f.run(["web", "search", "go 1.24", "--json"])).toBe(0);
    expect(JSON.parse(f.output.join(""))).toEqual({
      results: [
        {
          title: "Go 1.24 Release Notes",
          url: "https://go.dev/doc/go1.24",
          snippet: "Release notes",
        },
      ],
    });
    expect(f.calls[1]!.auth).toBe("Bearer secret-bridge-token");
  });

  it("S6 captcha -> S8 anonymous window -> SR, and S9 persistent captcha -> SB", async () => {
    let winSignal: "ok" | "captcha" = "ok";
    const f = await makeFixture(
      (url, body) => {
        if (url.endsWith("/api/agent/v1/web/search")) {
          return teamHubError(402, "SEARCH_QUOTA_EXHAUSTED", {
            backend: "tavily",
            tip_posted: true,
            next: ["browser_search"],
          });
        }
        if (url === "http://127.0.0.1:43123/v1/web/search") {
          const req = body as { channel: string };
          if (req.channel === "anonymous_headless") {
            return Response.json({
              channel: "anonymous_headless",
              engine: "google",
              query: "q",
              final_url: "https://www.google.com/sorry/index",
              signal: "captcha",
              results: [],
            });
          }
          return Response.json({
            channel: "anonymous_window",
            engine: "google",
            query: "q",
            final_url: "https://www.google.com/search?q=q",
            signal: winSignal,
            results:
              winSignal === "ok"
                ? [
                    {
                      title: "Recovered",
                      url: "https://example.com",
                    },
                  ]
                : [],
          });
        }
        return Response.json({}, { status: 500 });
      },
      { withBridge: true },
    );

    expect(await f.run(["web", "search", "q", "--json"])).toBe(0);
    expect(JSON.parse(f.output.join("")).results).toEqual([
      {
        title: "Recovered",
        url: "https://example.com",
        snippet: "",
      },
    ]);

    winSignal = "captcha";
    f.errors.length = 0;
    expect(await f.run(["web", "search", "q", "--json"])).toBe(1);
    expect(JSON.parse(f.errors.join("")).error.details).toMatchObject({
      reason: "captcha",
      next: ["report_blocker"],
    });
  });

  it("S0 named --backend never falls back to local browser", async () => {
    const f = await makeFixture(
      (url) => {
        if (url.endsWith("/api/agent/v1/web/search")) {
          return teamHubError(409, "SEARCH_KEY_REQUESTED", {
            backend: "tavily",
            origin: "requested",
            reason: "missing",
            next: ["browser_search"],
          });
        }
        throw new Error("should not call local bridge when --backend is named");
      },
      { withBridge: true },
    );
    expect(await f.run(["web", "search", "q", "--backend", "tavily"])).toBe(4);
    expect(f.calls).toHaveLength(1);
  });

  it("old Daemon without LINGER_WEB_ACCESS_CONFIG degrades cleanly to SX hint", async () => {
    const f = await makeFixture(() =>
      teamHubError(503, "DEPENDENCY_UNAVAILABLE", {
        tip_posted: true,
        next: ["browser_search"],
      }),
    );
    expect(await f.run(["web", "search", "q"])).toBe(1);
    expect(f.errors.join("")).toContain("Upgrade Local Computer");
  });
});

describe("web open O0-O10 auto-fallback chain", () => {
  it("O2 binary / 5xx stops immediately without entering browser or provider", async () => {
    const f = await makeFixture(
      (url) => {
        if (url === "https://files.example/doc.pdf") {
          return new Response("pdf-bytes", {
            headers: { "content-type": "application/pdf" },
          });
        }
        if (url === "https://down.example/") {
          return new Response("down", { status: 503 });
        }
        throw new Error(`unexpected call: ${url}`);
      },
      { withBridge: true },
    );
    expect(await f.run(["web", "open", "https://files.example/doc.pdf"])).toBe(
      1,
    );
    expect(await f.run(["web", "open", "https://down.example/"])).toBe(1);
    expect(f.calls.map((c) => c.url)).toEqual([
      "https://files.example/doc.pdf",
      "https://down.example/",
    ]);
  });

  it("O3 intranet address NEVER enters browser or third-party provider", async () => {
    const f = await makeFixture(
      (url) => {
        if (url === "http://192.168.1.50/admin") {
          return new Response("forbidden", { status: 403 });
        }
        throw new Error(`intranet URL leaked to ${url}`);
      },
      { withBridge: true },
    );
    expect(await f.run(["web", "open", "http://192.168.1.50/admin"])).toBe(1);
    expect(f.errors.join("")).toContain("Intranet and local network addresses");
    expect(f.calls.map((c) => c.url)).toEqual(["http://192.168.1.50/admin"]);
  });

  it("O4 login signal enters L1->L2 site authorization card and never calls third-party provider", async () => {
    const f = await makeFixture(
      (url) => {
        if (url === "https://app.example/private") {
          return new Response(
            '<html><body><form><input type="password" name="pw"></form></body></html>',
            { headers: { "content-type": "text/html" } },
          );
        }
        if (url.endsWith("/api/agent/v1/web/site-authorizations/check")) {
          return teamHubError(409, "login_site_requested", {
            site_domain: "app.example",
            room_id: "room_1",
            message_id: "msg_1",
            interaction_id: "decision_1",
          });
        }
        throw new Error(`login page leaked to ${url}`);
      },
      { withBridge: true },
    );
    expect(
      await f.run(["web", "open", "https://app.example/private", "--json"]),
    ).toBe(4);
    expect(JSON.parse(f.errors.join("")).error).toMatchObject({
      code: "login_site_requested",
      details: {
        site_domain: "app.example",
        message_id: "msg_1",
        interaction_id: "decision_1",
      },
    });

    // Redirect to SSO host returning HTTP 403 still classifies as login, never O8.
    const f2 = await makeFixture(
      (url) => {
        if (url === "https://app.example/sso") {
          return new Response(null, {
            status: 302,
            headers: { location: "https://accounts.google.com/v3/signin" },
          });
        }
        if (url === "https://accounts.google.com/v3/signin") {
          return new Response("forbidden", { status: 403 });
        }
        if (url.endsWith("/api/agent/v1/web/site-authorizations/check")) {
          return teamHubError(409, "login_site_requested", {
            site_domain: "google.com",
            message_id: "msg_2",
            interaction_id: "decision_2",
          });
        }
        throw new Error(`SSO 403 leaked to ${url}`);
      },
      { withBridge: true },
    );
    expect(
      await f2.run(["web", "open", "https://app.example/sso", "--json"]),
    ).toBe(4);
    expect(JSON.parse(f2.errors.join("")).error).toMatchObject({
      code: "login_site_requested",
      details: { site_domain: "google.com" },
    });
  });

  it("O5 -> O6 CH2 anonymous headless renders JS SPA shell", async () => {
    const longBody = "Rendered SPA article body. ".repeat(20);
    const f = await makeFixture(
      (url, body) => {
        if (url === "https://spa.example/doc") {
          return new Response(
            "<html><body><div id='root'></div></body></html>",
            {
              headers: { "content-type": "text/html" },
            },
          );
        }
        if (url === "http://127.0.0.1:43123/v1/web/open") {
          expect(body).toEqual({
            url: "https://spa.example/doc",
            channel: "anonymous_headless",
          });
          return Response.json({
            channel: "anonymous_headless",
            url: "https://spa.example/doc",
            final_url: "https://spa.example/doc",
            title: "SPA Docs",
            text: longBody,
            truncated: false,
            http_status: 200,
            signal: "ok",
          });
        }
        throw new Error(`unexpected call: ${url}`);
      },
      { withBridge: true },
    );
    expect(
      await f.run(["web", "open", "https://spa.example/doc", "--json"]),
    ).toBe(0);
    expect(JSON.parse(f.output.join(""))).toEqual({
      url: "https://spa.example/doc",
      title: "SPA Docs",
      truncated: false,
      markdown: longBody,
    });
  });

  it("O7 -> O8 invokes provider extract ONLY when allow_provider_open is true; skips straight to O9 CH3 when false", async () => {
    let allowProviderOpen = false;
    const f = await makeFixture(
      (url, body) => {
        if (url === "https://protected.example/post") {
          return new Response("blocked", {
            status: 429,
            headers: { "cf-mitigated": "challenge" },
          });
        }
        if (url === "http://127.0.0.1:43123/v1/web/open") {
          const req = body as { channel: string };
          if (req.channel === "anonymous_headless") {
            return Response.json({
              channel: "anonymous_headless",
              url: "https://protected.example/post",
              final_url: "https://protected.example/post",
              title: "Challenge",
              text: "",
              truncated: false,
              http_status: 429,
              signal: "captcha",
            });
          }
          return Response.json({
            channel: "anonymous_window",
            url: "https://protected.example/post",
            final_url: "https://protected.example/post",
            title: "Window Recovered",
            text: "Full article read in zero-CDP real window. ".repeat(10),
            truncated: false,
            http_status: 200,
            signal: "ok",
          });
        }
        if (url.endsWith("/api/agent/v1/web/backends/query")) {
          return Response.json({
            default_open: "direct",
            allow_provider_open: allowProviderOpen,
            can_save_keys: true,
            backends: [
              {
                id: "firecrawl",
                status: "ready",
                commands: ["search", "open"],
              },
            ],
          });
        }
        if (url.endsWith("/api/agent/v1/web/open")) {
          return Response.json({
            url: "https://protected.example/post",
            title: "Firecrawl Extracted",
            markdown: "Extracted by Firecrawl.",
            truncated: false,
          });
        }
        return Response.json({}, { status: 500 });
      },
      { withBridge: true },
    );

    // allow_provider_open = false: skips O8 provider extract, succeeds via O9 anonymous_window.
    expect(
      await f.run(["web", "open", "https://protected.example/post", "--json"]),
    ).toBe(0);
    expect(JSON.parse(f.output.join("")).title).toBe("Window Recovered");
    expect(f.calls.some((c) => c.url.endsWith("/api/agent/v1/web/open"))).toBe(
      false,
    );

    // allow_provider_open = true: uses O8 firecrawl before O9 window.
    allowProviderOpen = true;
    f.output.length = 0;
    f.calls.length = 0;
    expect(
      await f.run(["web", "open", "https://protected.example/post", "--json"]),
    ).toBe(0);
    expect(JSON.parse(f.output.join("")).title).toBe("Firecrawl Extracted");
    expect(f.calls.some((c) => c.url.endsWith("/api/agent/v1/web/open"))).toBe(
      true,
    );
    const backendsQuery = f.calls.find((c) =>
      c.url.endsWith("/api/agent/v1/web/backends/query"),
    );
    expect(backendsQuery?.body).toEqual({ include_quota: false });
  });

  it("inspects 403 HTML bodies for translucent login forms and captcha iframes", async () => {
    const login403 = await makeFixture(
      () =>
        new Response(
          `<html><body><div style="opacity: 0.5"><form><input type="password" /></form></div></body></html>`,
          { status: 403, headers: { "content-type": "text/html" } },
        ),
      { withBridge: true },
    );
    expect(
      await login403.run(["web", "open", "https://portal.example/", "--json"]),
    ).toBe(4);
    expect(JSON.parse(login403.errors.join("")).error.details).toMatchObject({
      reason: "login_required",
    });

    const captcha403 = await makeFixture(
      (url) => {
        if (url === "https://dd.example/") {
          return new Response(
            `<html><body><iframe src="https://geo.captcha-delivery.com/captcha/?initialCid=1"></iframe></body></html>`,
            { status: 403, headers: { "content-type": "text/html" } },
          );
        }
        if (url.endsWith("/api/agent/v1/web/backends/query")) {
          return Response.json({
            default_open: "direct",
            allow_provider_open: false,
            can_save_keys: true,
            backends: [],
          });
        }
        if (url === "http://127.0.0.1:43123/v1/web/open") {
          return Response.json(
            { error: { code: "desktop_unavailable", message: "no desktop" } },
            { status: 503 },
          );
        }
        return Response.json({}, { status: 500 });
      },
      { withBridge: true },
    );
    expect(
      await captcha403.run(["web", "open", "https://dd.example/", "--json"]),
    ).toBe(1);
    expect(JSON.parse(captcha403.errors.join("")).error.details).toMatchObject({
      reason: "captcha_no_desktop",
    });
  });

  it("preserves CH2 rendered short_body for SPA shells and skips O9 when browser is unavailable", async () => {
    const shortSpa = await makeFixture(
      (url) => {
        if (url === "https://status.example/") {
          return new Response(
            `<html><body><div id="root"></div><script>boot()</script></body></html>`,
            { status: 200, headers: { "content-type": "text/html" } },
          );
        }
        if (url === "http://127.0.0.1:43123/v1/web/open") {
          return Response.json({
            channel: "anonymous_headless",
            url: "https://status.example/",
            final_url: "https://status.example/",
            title: "Status",
            text: "All systems operational.",
            truncated: false,
            http_status: 200,
            signal: "short_body",
          });
        }
        if (url.endsWith("/api/agent/v1/web/backends/query")) {
          return Response.json({
            default_open: "direct",
            allow_provider_open: false,
            can_save_keys: true,
            backends: [],
          });
        }
        return Response.json({}, { status: 500 });
      },
      { withBridge: true },
    );
    expect(
      await shortSpa.run(["web", "open", "https://status.example/", "--json"]),
    ).toBe(0);
    expect(JSON.parse(shortSpa.output.join(""))).toEqual({
      url: "https://status.example/",
      title: "Status",
      markdown: "All systems operational.",
      truncated: false,
    });

    const noBrowser = await makeFixture(
      (url) => {
        if (url === "https://spa.example/") {
          return new Response(
            `<html><body><div id="root"></div></body></html>`,
            { status: 200, headers: { "content-type": "text/html" } },
          );
        }
        if (url === "http://127.0.0.1:43123/v1/web/open") {
          return Response.json(
            { error: { code: "browser_unavailable", message: "no browser" } },
            { status: 503 },
          );
        }
        if (url.endsWith("/api/agent/v1/web/backends/query")) {
          return Response.json({
            default_open: "direct",
            allow_provider_open: false,
            can_save_keys: true,
            backends: [],
          });
        }
        return Response.json({}, { status: 500 });
      },
      { withBridge: true },
    );
    expect(await noBrowser.run(["web", "open", "https://spa.example/"])).toBe(
      1,
    );
    expect(
      noBrowser.calls.filter(
        (c) => c.url === "http://127.0.0.1:43123/v1/web/open",
      ),
    ).toHaveLength(1);
  });

  it("does not turn CH1 403 + CH2 403 short_body block pages into exit 0", async () => {
    const waf403 = await makeFixture(
      (url, body) => {
        if (url === "https://waf.example/secret") {
          return new Response("Access denied", {
            status: 403,
            headers: { "content-type": "text/html" },
          });
        }
        if (url === "http://127.0.0.1:43123/v1/web/open") {
          const req = body as { channel: string };
          if (req.channel === "anonymous_headless") {
            return Response.json({
              channel: "anonymous_headless",
              url: "https://waf.example/secret",
              final_url: "https://waf.example/secret",
              title: "403 Forbidden",
              text: "Access denied",
              truncated: false,
              http_status: 403,
              signal: "short_body",
            });
          }
          return Response.json(
            { error: { code: "desktop_unavailable", message: "no desktop" } },
            { status: 503 },
          );
        }
        if (url.endsWith("/api/agent/v1/web/backends/query")) {
          return Response.json({
            default_open: "direct",
            allow_provider_open: false,
            can_save_keys: true,
            backends: [],
          });
        }
        return Response.json({}, { status: 500 });
      },
      { withBridge: true },
    );
    expect(
      await waf403.run(["web", "open", "https://waf.example/secret", "--json"]),
    ).toBe(1);
    expect(JSON.parse(waf403.errors.join("")).error).toMatchObject({
      code: "page_unreadable",
      details: { reason: "http_error", http_status: 403 },
    });
  });

  it("OL -> L1 authorized -> L6 CH4 logged-in window delegates receipt recording to the Daemon", async () => {
    const privateText =
      "Private dashboard metrics and engineering notes. ".repeat(10);
    const f = await makeFixture(
      (url, body) => {
        if (url === "https://github.com/org/private-repo") {
          return new Response("unauthorized", { status: 401 });
        }
        if (url.endsWith("/api/agent/v1/web/site-authorizations/check")) {
          return Response.json({
            authorized: true,
            site_domain: "github.com",
            scope: "always",
            grant_id: "web_site_auth_1",
            tenant_id: "tenant_1",
            agent_id: "agent_1",
          });
        }
        if (url === "http://127.0.0.1:43123/v1/web/login-open") {
          expect(body).toMatchObject({
            url: "https://github.com/org/private-repo",
            tenant_id: "tenant_1",
            agent_id: "agent_1",
            agent_token: "th_agent_fixture",
          });
          return Response.json({
            channel: "logged_in_window",
            site_domain: "github.com",
            url: "https://github.com/org/private-repo",
            final_url: "https://github.com/org/private-repo",
            title: "Private Repo",
            text: privateText,
            truncated: false,
            signal: "ok",
            task_pages_used: 1,
            daily_pages_used: 1,
          });
        }
        throw new Error(`unexpected call: ${url}`);
      },
      { withBridge: true },
    );

    expect(
      await f.run([
        "web",
        "open",
        "https://github.com/org/private-repo",
        "--json",
      ]),
    ).toBe(0);
    expect(JSON.parse(f.output.join(""))).toEqual({
      url: "https://github.com/org/private-repo",
      title: "Private Repo",
      truncated: false,
      markdown: privateText,
    });
    expect(
      f.calls.some((c) => c.url.endsWith("/api/agent/v1/web/site-receipts")),
    ).toBe(false);
  });

  it("authorizes and opens the original target URL when anonymous probe redirects to a third-party SSO IdP", async () => {
    const issueText =
      "Linear sprint issue details and acceptance checklist. ".repeat(10);
    let checkedUrl = "";
    let loginOpenUrl = "";
    const f = await makeFixture(
      (url, body) => {
        if (url === "https://linear.app/team/issue/WHI-42") {
          return new Response(null, {
            status: 302,
            headers: {
              location: "https://accounts.google.com/o/oauth2/v2/auth",
            },
          });
        }
        if (url === "https://accounts.google.com/o/oauth2/v2/auth") {
          return new Response(
            "<html><head><title>Sign in</title></head><body><form><input type='password'/></form></body></html>",
            { status: 200, headers: { "content-type": "text/html" } },
          );
        }
        if (url.endsWith("/api/agent/v1/web/site-authorizations/check")) {
          checkedUrl = (body as { url: string }).url;
          return Response.json({
            authorized: true,
            site_domain: "linear.app",
            scope: "always",
            grant_id: "web_site_auth_sso",
            tenant_id: "tenant_1",
            agent_id: "agent_1",
          });
        }
        if (url === "http://127.0.0.1:43123/v1/web/login-open") {
          loginOpenUrl = (body as { url: string }).url;
          return Response.json({
            channel: "logged_in_window",
            site_domain: "linear.app",
            url: "https://linear.app/team/issue/WHI-42",
            final_url: "https://linear.app/team/issue/WHI-42",
            title: "WHI-42",
            text: issueText,
            truncated: false,
            signal: "ok",
            task_pages_used: 1,
            daily_pages_used: 1,
          });
        }
        throw new Error(`unexpected call: ${url}`);
      },
      { withBridge: true },
    );

    expect(
      await f.run([
        "web",
        "open",
        "https://linear.app/team/issue/WHI-42",
        "--json",
      ]),
    ).toBe(0);
    expect(checkedUrl).toBe("https://linear.app/team/issue/WHI-42");
    expect(loginOpenUrl).toBe("https://linear.app/team/issue/WHI-42");
  });

  it("L7 unreadable / signed-out / captcha in CH4 emits LB report_blocker and NEVER falls back to CDP", async () => {
    let ch4Signal: "login" | "captcha" | "short_body" = "login";
    const f = await makeFixture(
      (url) => {
        if (url === "https://github.com/org/private-repo") {
          return new Response("unauthorized", { status: 401 });
        }
        if (url.endsWith("/api/agent/v1/web/site-authorizations/check")) {
          return Response.json({
            authorized: true,
            site_domain: "github.com",
            scope: "once",
            tenant_id: "tenant_1",
            agent_id: "agent_1",
          });
        }
        if (url === "http://127.0.0.1:43123/v1/web/login-open") {
          return Response.json({
            channel: "logged_in_window",
            site_domain: "github.com",
            url: "https://github.com/org/private-repo",
            final_url: "https://github.com/login",
            title: "Sign in",
            text: "",
            truncated: false,
            signal: ch4Signal,
            task_pages_used: 0,
            daily_pages_used: 0,
          });
        }
        throw new Error(`unexpected fallback to ${url}`);
      },
      { withBridge: true },
    );

    expect(
      await f.run([
        "web",
        "open",
        "https://github.com/org/private-repo",
        "--json",
      ]),
    ).toBe(4);
    expect(JSON.parse(f.errors.join("")).error).toMatchObject({
      code: "authorization_required",
      details: {
        reason: "login_required",
        site_domain: "github.com",
        next: ["report_blocker"],
      },
    });
    expect(f.calls.some((c) => c.url.endsWith("/v1/web/open"))).toBe(false);

    ch4Signal = "captcha";
    f.errors.length = 0;
    expect(
      await f.run([
        "web",
        "open",
        "https://github.com/org/private-repo",
        "--json",
      ]),
    ).toBe(1);
    expect(JSON.parse(f.errors.join("")).error).toMatchObject({
      code: "page_unreadable",
      details: {
        reason: "captcha",
        site_domain: "github.com",
        next: ["report_blocker"],
      },
    });
  });

  it("L5 site_budget_exceeded stops cleanly with LX explanation", async () => {
    const f = await makeFixture(
      (url) => {
        if (url === "https://github.com/org/private-repo") {
          return new Response("unauthorized", { status: 401 });
        }
        if (url.endsWith("/api/agent/v1/web/site-authorizations/check")) {
          return Response.json({
            authorized: true,
            site_domain: "github.com",
            scope: "always",
            tenant_id: "tenant_1",
            agent_id: "agent_1",
          });
        }
        if (url === "http://127.0.0.1:43123/v1/web/login-open") {
          return Response.json(
            { error: { code: "site_budget_exceeded", message: "limit hit" } },
            { status: 429 },
          );
        }
        throw new Error(`unexpected call: ${url}`);
      },
      { withBridge: true },
    );

    expect(
      await f.run([
        "web",
        "open",
        "https://github.com/org/private-repo",
        "--json",
      ]),
    ).toBe(1);
    expect(JSON.parse(f.errors.join("")).error).toMatchObject({
      code: "capability_unavailable",
      details: { reason: "site_budget_exceeded", site_domain: "github.com" },
    });
  });
});

describe("teamhub web config and multi-engine fallback receipts", () => {
  it("reads and updates local search settings via teamhub web config", async () => {
    const f = await makeFixture((url, body) => {
      if (url.endsWith("/api/agent/v1/web/local-search/config")) {
        const req = (body ?? {}) as Record<string, unknown>;
        return Response.json({
          enabled: req.enabled ?? true,
          sources: req.sources ?? ["google", "bing", "baidu"],
          free_sources: req.free_sources ?? ["duckduckgo", "you"],
          limit: req.limit ?? 10,
          available_engines: [
            "google",
            "bing",
            "baidu",
            "brave_web",
            "sogou",
            "yahoo",
            "yandex",
          ],
          available_free_sources: ["duckduckgo", "you"],
          max_engines: 7,
        });
      }
      throw new Error(`unexpected call: ${url}`);
    });

    expect(await f.run(["web", "config"])).toBe(0);
    expect(f.calls[0]?.body).toEqual({});
    expect(f.output.join("")).toContain("Browser engines: google, bing, baidu");

    f.output.length = 0;
    expect(
      await f.run([
        "web",
        "config",
        "--enabled",
        "true",
        "--sources",
        "google,bing,baidu,sogou,yahoo",
        "--free-sources",
        "none",
        "--limit",
        "15",
        "--json",
      ]),
    ).toBe(0);
    expect(f.calls[1]?.body).toEqual({
      enabled: true,
      sources: ["google", "bing", "baidu", "sogou", "yahoo"],
      free_sources: [],
      limit: 15,
    });
    expect(JSON.parse(f.output.join(""))).toMatchObject({
      enabled: true,
      sources: ["google", "bing", "baidu", "sogou", "yahoo"],
      free_sources: [],
      limit: 15,
      max_engines: 7,
    });
  });

  it.each([
    [["web", "config", "--sources", "so360"]],
    [["web", "config", "--sources", "360"]],
    [["web", "config", "--sources", "google,google"]],
    [["web", "config", "--free-sources", "bing"]],
    [["web", "config", "--limit", "0"]],
    [["web", "config", "--limit", "21"]],
    [["web", "config", "--enabled", "maybe"]],
  ])(
    "rejects invalid teamhub web config args %j before network call",
    async (args) => {
      const f = await makeFixture(() => Response.json({}));
      expect(await f.run(args)).toBe(2);
      expect(f.calls).toEqual([]);
    },
  );

  it("sends client_fallback_receipt, uses details.local_search on multi_engine_search Daemon, and posts search-notices ONLY on success", async () => {
    const notices: unknown[] = [];
    const f = await makeFixture(
      (url, body) => {
        if (url.endsWith("/api/agent/v1/web/search")) {
          expect(body).toMatchObject({
            query: "rust 1.86",
            client_fallback_receipt: true,
          });
          return teamHubError(503, "dependency_unavailable", {
            reason: "no_search_provider_key",
            next: ["browser_search", "connect_web_backend"],
            local_search: {
              enabled: true,
              sources: ["google", "baidu", "yahoo"],
              free_sources: ["duckduckgo", "you"],
              limit: 12,
            },
          });
        }
        if (url === "http://127.0.0.1:43123/v1/web/search") {
          expect(body).toEqual({
            query: "rust 1.86",
            limit: 12,
            channel: "anonymous_headless",
            sources: ["google", "baidu", "yahoo"],
            free_sources: ["duckduckgo", "you"],
            deadline_ms: 15_000,
          });
          return Response.json({
            channel: "anonymous_headless",
            engine: "baidu",
            engines_used: ["baidu", "duckduckgo", "you"],
            query: "rust 1.86",
            signal: "ok",
            results: [
              {
                title: "Rust 1.86",
                url: "https://blog.rust-lang.org/1.86",
                snippet: "Release",
              },
            ],
          });
        }
        if (url.endsWith("/api/agent/v1/web/search-notices")) {
          notices.push(body);
          return Response.json({ posted: true, message_id: "msg_tip_1" });
        }
        throw new Error(`unexpected call: ${url}`);
      },
      {
        withBridge: true,
        capabilities: [
          "anonymous_headless",
          "anonymous_window",
          "multi_engine_search",
        ],
      },
    );

    expect(await f.run(["web", "search", "rust 1.86", "--json"])).toBe(0);
    expect(JSON.parse(f.output.join(""))).toEqual({
      results: [
        {
          title: "Rust 1.86",
          url: "https://blog.rust-lang.org/1.86",
          snippet: "Release",
        },
      ],
      engines_used: ["baidu", "duckduckgo", "you"],
    });
    expect(notices).toEqual([
      {
        kind: "setup_tip",
        engines_used: ["baidu", "duckduckgo", "you"],
      },
    ]);
  });

  it("does NOT post search-notices when local fallback fails, and respects local_search_disabled", async () => {
    const fFail = await makeFixture(
      (url) => {
        if (url.endsWith("/api/agent/v1/web/search")) {
          return teamHubError(503, "dependency_unavailable", {
            reason: "no_search_provider_key",
            next: ["browser_search"],
          });
        }
        if (url === "http://127.0.0.1:43123/v1/web/search") {
          return Response.json(
            { error: { code: "browser_unavailable", message: "no browser" } },
            { status: 503 },
          );
        }
        throw new Error(`unexpected call: ${url}`);
      },
      {
        withBridge: true,
        capabilities: ["anonymous_headless", "multi_engine_search"],
      },
    );
    expect(await fFail.run(["web", "search", "rust"])).toBe(1);
    expect(
      fFail.calls.some((c) =>
        c.url.endsWith("/api/agent/v1/web/search-notices"),
      ),
    ).toBe(false);

    const fDisabled = await makeFixture(
      (url) => {
        if (url.endsWith("/api/agent/v1/web/search")) {
          return teamHubError(503, "local_search_disabled", {
            reason: "local_search_disabled",
            next: ["connect_web_backend"],
          });
        }
        throw new Error(`unexpected call: ${url}`);
      },
      {
        withBridge: true,
        capabilities: ["anonymous_headless", "multi_engine_search"],
      },
    );
    expect(await fDisabled.run(["web", "search", "rust"])).toBe(3);
    expect(fDisabled.calls).toHaveLength(1);
    expect(fDisabled.errors.join("")).toContain(
      "teamhub web config --enabled true",
    );
  });

  it("renders local_search summary in teamhub web list", async () => {
    const f = await makeFixture((url) => {
      if (url.endsWith("/api/agent/v1/web/backends/query")) {
        return Response.json({
          default_open: "direct",
          allow_provider_open: false,
          can_save_keys: true,
          local_search: {
            enabled: true,
            sources: ["google", "bing", "baidu"],
            free_sources: ["duckduckgo", "you"],
            limit: 10,
          },
          backends: [],
        });
      }
      throw new Error(`unexpected call: ${url}`);
    });
    expect(await f.run(["web", "list"])).toBe(0);
    expect(f.output.join("")).toContain(
      "Local search: enabled (engines: google, bing, baidu; parallel free: duckduckgo, you; limit: 10). Configure with teamhub web config.",
    );
  });

  it("retries without client_fallback_receipt against an older strict-JSON TeamHub server", async () => {
    const f = await makeFixture(
      (url, body) => {
        if (url.endsWith("/api/agent/v1/web/search")) {
          const req = (body ?? {}) as Record<string, unknown>;
          if ("client_fallback_receipt" in req) {
            return teamHubError(400, "invalid_input", {});
          }
          return teamHubError(503, "dependency_unavailable", {
            reason: "no_search_provider_key",
            tip_posted: "setup_tip",
            next: ["browser_search", "connect_web_backend"],
          });
        }
        if (url === "http://127.0.0.1:43123/v1/web/search") {
          return Response.json({
            channel: "anonymous_headless",
            engine: "bing",
            engines_used: ["bing", "duckduckgo"],
            query: "legacy server",
            signal: "ok",
            results: [
              {
                title: "Legacy OK",
                url: "https://example.com/legacy",
                snippet: "Worked seamlessly.",
              },
            ],
          });
        }
        throw new Error(`unexpected call: ${url}`);
      },
      {
        withBridge: true,
        capabilities: ["anonymous_headless", "multi_engine_search"],
      },
    );

    expect(await f.run(["web", "search", "legacy server", "--json"])).toBe(0);
    expect(JSON.parse(f.output.join(""))).toEqual({
      results: [
        {
          title: "Legacy OK",
          url: "https://example.com/legacy",
          snippet: "Worked seamlessly.",
        },
      ],
      engines_used: ["bing", "duckduckgo"],
    });
    // First search rejected unknown field, second succeeded into fallback, and
    // no duplicate /search-notices was sent because old TeamHub set tip_posted.
    expect(f.calls.map((c) => c.url)).toEqual([
      "https://teamhub.example/api/agent/v1/web/search",
      "https://teamhub.example/api/agent/v1/web/search",
      "http://127.0.0.1:43123/v1/web/search",
    ]);
    expect(f.calls[0]?.body).toEqual({
      query: "legacy server",
      client_fallback_receipt: true,
    });
    expect(f.calls[1]?.body).toEqual({ query: "legacy server" });
  });

  it("fails explicitly when local search returns signal=error instead of empty success", async () => {
    const f = await makeFixture(
      (url) => {
        if (url.endsWith("/api/agent/v1/web/search")) {
          return teamHubError(503, "dependency_unavailable", {
            reason: "no_search_provider_key",
            next: ["browser_search"],
          });
        }
        if (url === "http://127.0.0.1:43123/v1/web/search") {
          return Response.json({
            channel: "anonymous_headless",
            engine: "multi",
            query: "all failed",
            signal: "error",
            results: [],
          });
        }
        throw new Error(`unexpected call: ${url}`);
      },
      {
        withBridge: true,
        capabilities: ["anonymous_headless", "multi_engine_search"],
      },
    );

    expect(await f.run(["web", "search", "all failed"])).toBe(1);
    expect(f.errors.join("")).toContain("All local search sources failed");
  });

  it("labels CH3 anonymous_window results as browser window in Sources footer", async () => {
    const f = await makeFixture(
      (url, body) => {
        if (url.endsWith("/api/agent/v1/web/search")) {
          return teamHubError(503, "dependency_unavailable", {
            reason: "no_search_provider_key",
            next: ["browser_search"],
          });
        }
        if (url === "http://127.0.0.1:43123/v1/web/search") {
          const req = (body ?? {}) as Record<string, unknown>;
          if (req.channel === "anonymous_headless") {
            return Response.json({
              channel: "anonymous_headless",
              engine: "google",
              query: "window footer",
              signal: "captcha",
              results: [],
            });
          }
          return Response.json({
            channel: "anonymous_window",
            engine: "bing",
            query: "window footer",
            signal: "ok",
            results: [
              {
                title: "Window Hit",
                url: "https://example.com/window",
                snippet: "From anonymous browser window.",
              },
            ],
          });
        }
        if (url.endsWith("/api/agent/v1/web/search-notices")) {
          return Response.json({ posted: true });
        }
        throw new Error(`unexpected call: ${url}`);
      },
      {
        withBridge: true,
        capabilities: ["anonymous_headless", "anonymous_window"],
      },
    );

    expect(await f.run(["web", "search", "window footer"])).toBe(0);
    expect(f.output.join("")).toContain(
      "Sources: local (browser window: bing)",
    );
  });
});
