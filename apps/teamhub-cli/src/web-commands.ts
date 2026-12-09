import type {
  CommandDefinition,
  CommandExecutionContext,
  CommandOption,
} from "./command-definition.js";
import { assertPositionals, option, values } from "./command-input.js";
import { displayText } from "./display-text.js";
import { CliError } from "./errors.js";
import { teamHubData } from "./http-client.js";
import {
  loadDaemonWebBridge,
  type DaemonWebBridge,
} from "./web-daemon-client.js";
import { isIntranetURL } from "./web-signals.js";

type Json = Record<string, unknown>;
const keyBackends = ["tavily", "brave", "firecrawl", "exa"] as const;
const searchBackends = keyBackends;
const openBackends = ["direct", "tavily", "firecrawl", "exa"] as const;
const providerOpenOrder = ["firecrawl", "tavily", "exa"] as const;
const recencies = ["day", "week", "month", "year"] as const;
const localSearchEngines = [
  "google",
  "bing",
  "baidu",
  "brave_web",
  "sogou",
  "yahoo",
  "yandex",
] as const;
const localFreeSearchSources = ["duckduckgo", "you"] as const;
const defaultLocalSearchSources = ["google", "bing", "baidu"] as const;
const defaultLocalFreeSources = ["duckduckgo", "you"] as const;
const localMultiSearchDeadlineMs = 15_000;
const names: Record<string, string> = {
  tavily: "Tavily",
  brave: "Brave Search",
  firecrawl: "Firecrawl",
  exa: "Exa",
  you: "You.com",
  duckduckgo: "DuckDuckGo",
  direct: "Direct",
};
const nameOf = (backend: unknown) =>
  names[String(backend)] ?? "The web search backend";
const line = (value: unknown) =>
  displayText(value ?? "")
    .replace(/\s+/gu, " ")
    .trim();
const flag = (description: string, repeatable = false): CommandOption => ({
  description,
  ...(repeatable ? { repeatable: true } : {}),
});
function usage(message: string): never {
  throw new CliError("usage", message);
}
function choice<T extends string>(
  value: string | undefined,
  allowed: readonly T[],
  name: string,
): T | undefined {
  if (value === undefined) return undefined;
  if (!(allowed as readonly string[]).includes(value))
    usage(`${name} must be one of ${allowed.join(", ")}.`);
  return value as T;
}
const wait =
  "a card asking for it is in the chat. End your turn: the card's result wakes you with the results or what to run next. If the user declines, don't retry.";
const readyHint = (details: Json) => {
  const ready = Array.isArray(details.ready_backends)
    ? details.ready_backends.filter((item) => typeof item === "string")
    : [];
  return ready.length
    ? `Run again with --backend set to a ready backend (${ready.join(", ")}), or tell the user.`
    : "No other backend is ready; tell the user.";
};

function hasNextAction(details: Json, action: string): boolean {
  return (
    Array.isArray(details.next) && details.next.some((item) => item === action)
  );
}

/**
 * Rewrites a TeamHub web search failure into authored text from its code and
 * structured details; TeamHub's own prose is never shown.
 */
function webFailure(error: unknown): never {
  if (!(error instanceof CliError) || error.origin === "local") throw error;
  const details = error.details;
  const name = nameOf(details.backend);
  const authored = (message: string) =>
    new CliError(error.code, message, details);
  switch (error.code.toLowerCase()) {
    case "search_key_requested":
      throw authored(
        details.reason === "free_limit"
          ? `${name}'s free searches without a key are used up. Waiting for the user to add a ${name} API key; ${wait}`
          : details.reason === "rejected"
            ? `Waiting for the user to replace the ${name} API key, which ${name} no longer accepts; ${wait}`
            : `Waiting for the user to add a ${name} API key; ${wait}`,
      );
    case "search_quota_exhausted":
      throw authored(
        `The ${name} account has no credit or quota left. ${readyHint(details)}`,
      );
    case "local_search_disabled":
      throw authored(
        "Local browser and free-source web search is turned off for your account. Re-enable it with teamhub web config --enabled true or connect a search provider with teamhub web connect <tavily|brave|firecrawl|exa>.",
      );
    case "provider_rate_limited":
      throw authored(
        `${name} is rate limiting web search. ${
          typeof details.retry_after_seconds === "number"
            ? `Wait ${details.retry_after_seconds} seconds and retry, or use another backend.`
            : readyHint(details)
        }`,
      );
    case "tool_execution_failed":
      throw authored(
        `${name} could not read this page. Run again without --backend to open it from this computer, or try another backend.`,
      );
    case "dependency_unavailable":
      if (details.backend !== undefined)
        throw authored(
          `${name} could not be reached. Try again later or use another backend; teamhub web list shows the ready ones.`,
        );
      throw error;
    case "invalid_input":
      if (
        (details.backend === "you" || details.backend === "duckduckgo") &&
        Array.isArray(details.next) &&
        (details.next.includes("browser_search") ||
          details.next.includes("browser_open"))
      )
        throw authored(
          `${name} web search backend has been removed. Omit --backend to use a connected provider or run teamhub web list.`,
        );
      if (details.backend !== undefined)
        throw authored(
          `${name} cannot run this command with these filters. Run teamhub web list to see what each backend supports.`,
        );
      throw error;
    default:
      throw error;
  }
}
async function call<T extends Json>(request: Promise<{ data?: T }>) {
  try {
    return (await teamHubData(request)) as Json;
  } catch (error) {
    webFailure(error);
  }
}

function normalizeFallbackSearchResults(raw: unknown): Json[] {
  if (!Array.isArray(raw)) return [];
  const results: Json[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const rec = item as Record<string, unknown>;
    if (typeof rec.url !== "string" || !rec.url) continue;
    results.push({
      title: typeof rec.title === "string" ? rec.title : rec.url,
      url: rec.url,
      snippet: typeof rec.snippet === "string" ? rec.snippet : "",
    });
  }
  return results;
}

interface LocalSearchConfig {
  readonly enabled: boolean;
  readonly sources: readonly string[];
  readonly free_sources: readonly string[];
  readonly limit: number;
}

function parseLocalSearchConfig(raw: unknown): LocalSearchConfig | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const rec = raw as Record<string, unknown>;
  const enabled = typeof rec.enabled === "boolean" ? rec.enabled : true;
  const sources = Array.isArray(rec.sources)
    ? rec.sources.filter(
        (s): s is string =>
          typeof s === "string" &&
          (localSearchEngines as readonly string[]).includes(s),
      )
    : [...defaultLocalSearchSources];
  const freeSources = Array.isArray(rec.free_sources)
    ? rec.free_sources.filter(
        (s): s is string =>
          typeof s === "string" &&
          (localFreeSearchSources as readonly string[]).includes(s),
      )
    : [...defaultLocalFreeSources];
  const limit =
    typeof rec.limit === "number" &&
    Number.isInteger(rec.limit) &&
    rec.limit >= 1 &&
    rec.limit <= 20
      ? rec.limit
      : 10;
  return {
    enabled,
    sources: sources.length > 0 ? sources : [...defaultLocalSearchSources],
    free_sources: freeSources,
    limit,
  };
}

async function postSearchFallbackNotice(
  context: CommandExecutionContext,
  triggerError: CliError,
  enginesUsed: readonly string[],
): Promise<void> {
  // Older TeamHub servers already posted a tip card on the failed search call.
  if (triggerError.details.tip_posted !== undefined) return;
  const kind =
    triggerError.code.toLowerCase() === "search_quota_exhausted"
      ? "quota_tip"
      : "setup_tip";
  try {
    await teamHubData(
      context.client.api.POST("/api/agent/v1/web/search-notices", {
        body: {
          kind,
          ...(typeof triggerError.details.backend === "string" &&
          triggerError.details.backend
            ? { backend: triggerError.details.backend }
            : {}),
          ...(enginesUsed.length > 0 ? { engines_used: [...enginesUsed] } : {}),
        } as never,
      }),
    );
  } catch {
    // Notice posting is best-effort and must never lose returned search results.
  }
}

async function runLocalSearchFallback(
  input: Json,
  context: CommandExecutionContext,
  triggerError: CliError,
): Promise<Json> {
  const localConfig = parseLocalSearchConfig(triggerError.details.local_search);
  if (localConfig && !localConfig.enabled) {
    throw new CliError(
      "local_search_disabled",
      "Local browser and free-source web search is turned off for your account. Re-enable it with teamhub web config --enabled true or connect a search provider with teamhub web connect <tavily|brave|firecrawl|exa>.",
      { local_search: localConfig },
    );
  }

  const bridge = await loadDaemonWebBridge(
    context.webAccessConfigPath,
    context.fetch,
  );
  if (!bridge) {
    throw new CliError(
      "capability_unavailable",
      "No search API provider succeeded and local browser search fallback is unavailable on this Computer. Upgrade Local Computer or connect a search provider with teamhub web connect <tavily|brave|firecrawl|exa>.",
      {
        reason: "daemon_web_access_unavailable",
        ...(triggerError.details.tip_posted !== undefined
          ? { tip_posted: triggerError.details.tip_posted }
          : {}),
      },
    );
  }

  const effectiveLimit =
    typeof input.limit === "number" ? input.limit : (localConfig?.limit ?? 10);
  const supportsMultiEngine = bridge.capabilities.includes(
    "multi_engine_search",
  );
  const baseReq = {
    query: String(input.query),
    limit: effectiveLimit,
    ...(typeof input.recency === "string" ? { recency: input.recency } : {}),
    ...(Array.isArray(input.sites)
      ? { sites: input.sites.filter((s): s is string => typeof s === "string") }
      : {}),
  };

  // S6: Local anonymous Headless search (multi-engine + parallel local free
  // sources when supported by the Daemon, or legacy Google 5s -> Bing).
  const headless = await bridge.search({
    ...baseReq,
    channel: "anonymous_headless",
    ...(supportsMultiEngine
      ? {
          sources: localConfig?.sources ?? [...defaultLocalSearchSources],
          free_sources: localConfig?.free_sources ?? [
            ...defaultLocalFreeSources,
          ],
          deadline_ms: localMultiSearchDeadlineMs,
        }
      : {}),
  });
  if (!headless.ok) {
    if (headless.code === "browser_unavailable") {
      throw new CliError(
        "capability_unavailable",
        "Local browser search requires Google Chrome, Microsoft Edge, or Chromium installed on this Computer, or a search API key via teamhub web connect <tavily|brave|firecrawl|exa>.",
        { reason: "browser_unavailable" },
      );
    }
    throw new CliError(
      "capability_unavailable",
      "Local browser search failed and no search API provider succeeded. Retry later or connect a search provider with teamhub web connect <tavily|brave|firecrawl|exa>.",
      { reason: headless.code },
    );
  }

  // S7: Results or clean 0 results without captcha/error -> return immediately.
  if (headless.data.signal === "error") {
    throw new CliError(
      "capability_unavailable",
      "All local search sources failed to return a response. Retry later or connect a search provider with teamhub web connect <tavily|brave|firecrawl|exa>.",
      { reason: "local_search_failed" },
    );
  }
  if (headless.data.signal !== "captcha") {
    const results = normalizeFallbackSearchResults(headless.data.results);
    const multiEngines =
      Array.isArray(headless.data.engines_used) &&
      headless.data.engines_used.length > 0
        ? headless.data.engines_used
        : undefined;
    const noticeEngines =
      multiEngines ?? (headless.data.engine ? [headless.data.engine] : []);
    if (results.length > 0) {
      await postSearchFallbackNotice(context, triggerError, noticeEngines);
    }
    return {
      results,
      ...(multiEngines ? { engines_used: multiEngines } : {}),
    };
  }

  // S7 -> S8: Captcha encountered in headless mode -> retry in anonymous zero-CDP window.
  const win = await bridge.search({
    ...baseReq,
    channel: "anonymous_window",
  });
  if (!win.ok) {
    if (win.code === "desktop_unavailable") {
      throw new CliError(
        "capability_unavailable",
        "Local headless search hit a captcha challenge and this Computer has no interactive desktop session for a real-window retry. Tell the user or connect a search API key with teamhub web connect <tavily|brave|firecrawl|exa>.",
        { reason: "captcha_no_desktop" },
      );
    }
    throw new CliError(
      "capability_unavailable",
      "Local search hit a captcha challenge and the anonymous window retry could not run. Tell the user or connect a search API key.",
      { reason: win.code },
    );
  }

  // S9: Clean results return; error or persistent captcha fails explicitly.
  if (win.data.signal === "error") {
    throw new CliError(
      "capability_unavailable",
      "Local browser window search failed to return a response. Retry later or connect a search provider with teamhub web connect <tavily|brave|firecrawl|exa>.",
      { reason: "local_search_failed" },
    );
  }
  if (win.data.signal !== "captcha") {
    const results = normalizeFallbackSearchResults(win.data.results);
    const enginesUsed = win.data.engine ? [win.data.engine] : [];
    if (results.length > 0) {
      await postSearchFallbackNotice(context, triggerError, enginesUsed);
    }
    return {
      results,
      ...(enginesUsed.length > 0 ? { engines_used: enginesUsed } : {}),
      channel: win.data.channel || "anonymous_window",
    };
  }
  throw new CliError(
    "page_unreadable",
    "The search engine requested a human captcha check in the anonymous browser window. Do not try to bypass it; report the blocker to the user or ask them to add a search API key.",
    {
      reason: "captcha",
      next: ["report_blocker"],
    },
  );
}

async function queryOptionalProviderOpenBackend(
  context: CommandExecutionContext,
): Promise<string | undefined> {
  try {
    const listed = (await teamHubData(
      context.client.api.POST("/api/agent/v1/web/backends/query", {
        body: { include_quota: false } as never,
      }),
    )) as Json;
    if (listed.allow_provider_open !== true) return undefined;
    const backends = Array.isArray(listed.backends)
      ? (listed.backends as Json[])
      : [];
    for (const candidate of providerOpenOrder) {
      const match = backends.find(
        (item) =>
          item.id === candidate &&
          item.status === "ready" &&
          Array.isArray(item.commands) &&
          item.commands.includes("open"),
      );
      if (match) return candidate;
    }
    return undefined;
  } catch {
    return undefined;
  }
}

async function openLoggedInPage(
  targetUrl: string,
  context: CommandExecutionContext,
  existingBridge?: DaemonWebBridge,
): Promise<Json> {
  // L1 -> L2: Check TeamHub site authorization; if missing, TeamHub posts a
  // blocking web_site_auth card and returns 409 login_site_requested.
  let checkResp: {
    site_domain?: string;
    tenant_id?: string;
    agent_id?: string;
  };
  try {
    checkResp = await teamHubData(
      context.client.api.POST("/api/agent/v1/web/site-authorizations/check", {
        body: { url: targetUrl, request_if_missing: true },
      }),
    );
  } catch (error) {
    if (error instanceof CliError && error.code === "login_site_requested") {
      const domain =
        typeof error.details.site_domain === "string" &&
        error.details.site_domain
          ? error.details.site_domain
          : "this site";
      throw new CliError(
        "login_site_requested",
        `This page requires sign-in on ${line(domain)}. A card asking the user to authorize signed-in local browser access for ${line(domain)} is in the chat. End your turn and wait for the decision; if approved, run teamhub web open again.`,
        error.details,
      );
    }
    throw new CliError(
      "authorization_required",
      `This page (${line(targetUrl)}) requires sign-in. Tell the user sign-in is required; never send a private or signed-in page to a third-party web extractor.`,
      {
        reason: "login_required",
        next: ["report_blocker"],
      },
    );
  }

  const siteDomain =
    typeof checkResp.site_domain === "string" ? checkResp.site_domain : "";
  const tenantId =
    context.agentIdentity?.tenantId ??
    (typeof checkResp.tenant_id === "string" ? checkResp.tenant_id : "");
  const agentId =
    context.agentIdentity?.agentId ??
    (typeof checkResp.agent_id === "string" ? checkResp.agent_id : "");
  const agentToken = context.agentToken ?? "";

  const bridge =
    existingBridge ??
    (await loadDaemonWebBridge(context.webAccessConfigPath, context.fetch));
  if (
    !bridge ||
    !bridge.capabilities.includes("logged_in_window") ||
    !tenantId ||
    !agentId ||
    !agentToken
  ) {
    throw new CliError(
      "capability_unavailable",
      `Signed-in access to ${line(siteDomain || targetUrl)} is authorized, but this Local Computer does not support the signed-in zero-CDP local browser reader yet. Upgrade Local Computer or ask the user to open the page in their browser.`,
      { reason: "logged_in_window_unavailable" },
    );
  }

  // L5 -> L6: Daemon re-verifies grant directly with TeamHub, reads in a
  // dedicated zero-CDP window of the user's everyday local browser, and
  // records the Room audit receipt from the Daemon enforcement boundary.
  // NEVER falls back to CDP.
  const opened = await bridge.loginOpen({
    url: targetUrl,
    tenant_id: tenantId,
    agent_id: agentId,
    agent_token: agentToken,
    ...(context.runId ? { run_id: context.runId } : {}),
    ...(context.taskId ? { task_id: context.taskId } : {}),
    ...(context.roomId ? { room_id: context.roomId } : {}),
  });
  if (!opened.ok) {
    if (opened.code === "site_not_authorized") {
      // Grant expired or was revoked between L1 and L5: request fresh card.
      try {
        await teamHubData(
          context.client.api.POST(
            "/api/agent/v1/web/site-authorizations/check",
            { body: { url: targetUrl, request_if_missing: true } },
          ),
        );
      } catch (retryErr) {
        if (
          retryErr instanceof CliError &&
          retryErr.code === "login_site_requested"
        ) {
          throw new CliError(
            "login_site_requested",
            `Your signed-in authorization for ${line(siteDomain || targetUrl)} expired or was revoked. A new authorization card was posted in the chat; end your turn and wait for the user's decision.`,
            retryErr.details,
          );
        }
      }
      throw new CliError(
        "authorization_required",
        `Signed-in access to ${line(siteDomain || targetUrl)} is no longer authorized. Tell the user.`,
        { reason: "site_not_authorized", site_domain: siteDomain },
      );
    }
    if (opened.code === "site_budget_exceeded") {
      throw new CliError(
        "capability_unavailable",
        `Reached the per-site signed-in reading limit for ${line(siteDomain || targetUrl)} (50 pages per task or 300 pages per day). Stop reading more pages on this site and report what you have to the user.`,
        { reason: "site_budget_exceeded", site_domain: siteDomain },
      );
    }
    if (opened.code === "desktop_unavailable") {
      throw new CliError(
        "capability_unavailable",
        `Reading signed-in pages on ${line(siteDomain || targetUrl)} requires an unlocked desktop session on this Computer. Tell the user.`,
        { reason: "desktop_unavailable", site_domain: siteDomain },
      );
    }
    if (opened.code === "intranet_not_allowed") {
      throw new CliError(
        "page_unreadable",
        "Intranet and local network addresses are never opened in a browser.",
        { reason: "intranet_not_allowed" },
      );
    }
    throw new CliError(
      "page_unreadable",
      `Could not read ${line(targetUrl)} in the signed-in local browser window. Never fall back to CDP with sign-in; report the blocker to the user.`,
      {
        reason: opened.code,
        site_domain: siteDomain,
        next: ["report_blocker"],
      },
    );
  }

  // L7: Handle outcome. NEVER fall back to CDP with login!
  if (opened.data.signal === "ok") {
    return {
      url: opened.data.final_url || targetUrl,
      ...(opened.data.title ? { title: opened.data.title } : {}),
      markdown: opened.data.text,
      truncated: opened.data.truncated,
    };
  }

  if (opened.data.signal === "captcha") {
    throw new CliError(
      "page_unreadable",
      `The signed-in browser window hit a captcha check on ${line(siteDomain || targetUrl)}. Do not try to bypass it and never fall back to CDP; report the blocker to the user so they can handle it in the browser window, then retry.`,
      {
        reason: "captcha",
        site_domain: siteDomain,
        next: ["report_blocker"],
      },
    );
  }

  // SignalLogin or unreadable short_body in logged-in window -> LB blocker.
  throw new CliError(
    "authorization_required",
    `Your local browser is not signed in or could not read ${line(siteDomain || targetUrl)}. Never fall back to CDP; report the blocker to the user so they can sign in to that site in their local browser, then retry.`,
    {
      reason: "login_required",
      site_domain: siteDomain,
      next: ["report_blocker"],
    },
  );
}

function captchaBlockerError(): CliError {
  return new CliError(
    "page_unreadable",
    "The site requested a human captcha verification. Do not try to bypass it; report the blocker to the user so they can handle it.",
    {
      reason: "captcha",
      next: ["report_blocker"],
    },
  );
}

function isBrowserHttpError(httpStatus: unknown): boolean {
  return typeof httpStatus === "number" && httpStatus >= 400;
}

function canCaptureRenderedShortBody(
  browserStatus: unknown,
  directStatus: number,
): boolean {
  return (
    (typeof browserStatus === "number" &&
      browserStatus >= 200 &&
      browserStatus < 400) ||
    (browserStatus === 0 && directStatus < 400)
  );
}

async function openAutoPage(
  url: string,
  context: CommandExecutionContext,
): Promise<Json> {
  const { openDirectStructured } = await import("./web-page.js");
  // O1 -> O2: Direct cookie-free HTTP fetch (max 5 redirects, 20s).
  const direct = await openDirectStructured(url, context);
  if (direct.kind === "ok") {
    return { ...direct.page };
  }
  if (direct.kind === "stop") {
    if (direct.reason === "binary_content") {
      throw new CliError(
        "page_unreadable",
        `The page is ${direct.mediaType}, not HTML or text. Try a provider backend with --backend; some read documents such as PDFs.`,
        { reason: "binary_content", media_type: direct.mediaType },
      );
    }
    if (direct.reason === "too_many_redirects") {
      throw new CliError(
        "page_unreadable",
        "The page redirected too many times. Check the URL before retrying.",
        { reason: "too_many_redirects" },
      );
    }
    if (direct.reason === "server_error" && direct.httpStatus !== undefined) {
      throw new CliError(
        "page_unreadable",
        `The site answered HTTP ${direct.httpStatus}. Try again later.`,
        { reason: "server_error", http_status: direct.httpStatus },
      );
    }
    if (direct.httpStatus !== undefined) {
      throw new CliError(
        "page_unreadable",
        `The site answered HTTP ${direct.httpStatus}. Try a provider backend with --backend (teamhub web list shows the ready ones).`,
        { http_status: direct.httpStatus },
      );
    }
    throw new CliError(
      "page_unreadable",
      "The page could not be reached from this computer. Check the URL, or try a provider backend with --backend (teamhub web list shows the ready ones).",
      { reason: "network_error" },
    );
  }

  // O3: Intranet / loopback / link-local / ULA addresses NEVER enter browsers or providers.
  if (
    (await isIntranetURL(url, context.lookupHost)) ||
    (direct.finalUrl !== url &&
      (await isIntranetURL(direct.finalUrl, context.lookupHost)))
  ) {
    if (direct.shortPage) return { ...direct.shortPage };
    throw new CliError(
      "page_unreadable",
      "Intranet and local network addresses are only fetched directly over HTTP and never opened in a browser or sent to third-party web extractors.",
      { reason: "intranet_not_allowed" },
    );
  }

  // O4: Login signal -> enter login flow (OL -> L1-L7) using the original
  // requested URL so cross-domain SSO redirects authorize and open the
  // target app domain rather than the IdP login page.
  if (direct.signal === "login") {
    return openLoggedInPage(url, context);
  }

  let sawCaptcha = direct.signal === "captcha";
  let bestRenderedShortPage: Json | undefined;
  let skipWindowFallback = false;
  const bridge = await loadDaemonWebBridge(
    context.webAccessConfigPath,
    context.fetch,
  );

  // O5 -> O6: Local anonymous Headless render (CH2, public only, 15s).
  if (bridge) {
    const headless = await bridge.open({
      url: direct.finalUrl,
      channel: "anonymous_headless",
    });
    if (headless.ok) {
      const headlessHttpError = isBrowserHttpError(headless.data.http_status);
      if (headless.data.signal === "ok" && !headlessHttpError) {
        return {
          url: headless.data.final_url || direct.finalUrl,
          ...(headless.data.title ? { title: headless.data.title } : {}),
          markdown: headless.data.text,
          truncated: headless.data.truncated,
        };
      }
      if (headless.data.signal === "login") {
        return openLoggedInPage(url, context, bridge);
      }
      if (headless.data.signal === "captcha") sawCaptcha = true;
      if (
        headless.data.signal === "short_body" &&
        canCaptureRenderedShortBody(
          headless.data.http_status,
          direct.httpStatus,
        ) &&
        typeof headless.data.text === "string" &&
        headless.data.text.trim().length > 0
      ) {
        bestRenderedShortPage = {
          url: headless.data.final_url || direct.finalUrl,
          ...(headless.data.title ? { title: headless.data.title } : {}),
          markdown: headless.data.text,
          truncated: headless.data.truncated,
        };
      }
    } else if (headless.code === "intranet_not_allowed") {
      throw new CliError(
        "page_unreadable",
        "Intranet and local network addresses are not allowed in browser channels.",
        { reason: "intranet_not_allowed" },
      );
    } else if (
      headless.code === "browser_unavailable" ||
      headless.code === "daemon_unavailable"
    ) {
      skipWindowFallback = true;
    }
  }

  // O7 -> O8: Optional third-party provider extract ONLY when user opted in (allow_provider_open === true).
  const providerBackend = await queryOptionalProviderOpenBackend(context);
  if (providerBackend) {
    try {
      const providerPage = (await teamHubData(
        context.client.api.POST("/api/agent/v1/web/open", {
          body: { url: direct.finalUrl, backend: providerBackend } as never,
        }),
      )) as Json;
      if (
        typeof providerPage.markdown === "string" &&
        providerPage.markdown.trim().length > 0
      ) {
        return providerPage;
      }
    } catch {
      // Fall through to O9 anonymous zero-CDP window retry.
    }
  }

  // O9 -> O10: Local anonymous zero-CDP real window retry (CH3, requires desktop).
  if (bridge && !skipWindowFallback) {
    const win = await bridge.open({
      url: direct.finalUrl,
      channel: "anonymous_window",
    });
    if (win.ok) {
      const winHttpError = isBrowserHttpError(win.data.http_status);
      if (win.data.signal === "ok" && !winHttpError) {
        return {
          url: win.data.final_url || direct.finalUrl,
          ...(win.data.title ? { title: win.data.title } : {}),
          markdown: win.data.text,
          truncated: win.data.truncated,
        };
      }
      if (win.data.signal === "login") {
        return openLoggedInPage(url, context, bridge);
      }
      if (win.data.signal === "captcha") {
        throw captchaBlockerError();
      }
      if (
        win.data.signal === "short_body" &&
        canCaptureRenderedShortBody(win.data.http_status, direct.httpStatus) &&
        typeof win.data.text === "string" &&
        win.data.text.trim().length > 0 &&
        !bestRenderedShortPage
      ) {
        bestRenderedShortPage = {
          url: win.data.final_url || direct.finalUrl,
          ...(win.data.title ? { title: win.data.title } : {}),
          markdown: win.data.text,
          truncated: win.data.truncated,
        };
      }
    } else if (win.code === "intranet_not_allowed") {
      throw new CliError(
        "page_unreadable",
        "Intranet and local network addresses are not allowed in browser channels.",
        { reason: "intranet_not_allowed" },
      );
    } else if (win.code === "desktop_unavailable" && sawCaptcha) {
      throw new CliError(
        "page_unreadable",
        "The site presented a captcha challenge and this Computer has no interactive desktop session for a real-window retry.",
        { reason: "captcha_no_desktop" },
      );
    }
  }

  // Return a genuinely short page rendered by CH2/CH3 or CH1 if no login/captcha blocked it.
  if (bestRenderedShortPage && !sawCaptcha) {
    return bestRenderedShortPage;
  }
  if (direct.shortPage && !sawCaptcha) {
    return { ...direct.shortPage };
  }
  if (sawCaptcha) {
    throw captchaBlockerError();
  }
  if (direct.httpStatus >= 400) {
    throw new CliError(
      "page_unreadable",
      `The site answered HTTP ${direct.httpStatus}. Try a provider backend with --backend (teamhub web list shows the ready ones).`,
      { reason: "http_error", http_status: direct.httpStatus },
    );
  }
  throw new CliError(
    "page_unreadable",
    "The page has no readable text; it may need JavaScript or a newer Local Computer with browser rendering.",
    { reason: "short_body" },
  );
}

const backendSchema = (allowed: readonly string[]) => ({
  enum: [...allowed],
});
const searchResultSchema = {
  type: "object",
  properties: {
    title: { type: "string" },
    url: { type: "string" },
    snippet: { type: "string" },
    published_at: { type: "string" },
  },
  required: ["title", "url", "snippet"],
};
const pageSchema = {
  type: "object",
  properties: {
    url: { type: "string" },
    title: { type: "string" },
    markdown: {
      type: "string",
      description: "The page as Markdown; absent when saved with --output.",
    },
    path: {
      type: "string",
      description: "The file written with --output.",
    },
    truncated: {
      type: "boolean",
      description: "True when the page was longer than 20,000 characters.",
    },
  },
  required: ["url", "truncated"],
};

const webSearch: CommandDefinition = {
  command: ["web", "search"],
  toolName: "web_search",
  operationId: false,
  description:
    "Search the web through saved provider API keys, falling back automatically to local anonymous browser search when no API provider succeeds.",
  readOnly: true,
  usage: [
    "teamhub web search <query> [--backend tavily|brave|firecrawl|exa] [--limit 1-20] [--recency day|week|month|year] [--site <domain>]...",
  ],
  arguments: ["<query>  What to search for; 1-400 characters."],
  options: {
    "--backend": flag(
      "tavily, brave, firecrawl, or exa. When omitted, tries usable saved API keys first and automatically falls back to local anonymous browser search.",
    ),
    "--limit": flag(
      "Results to return; 1-20 up to the backend's max_limit, default 10.",
    ),
    "--recency": flag("Only results from the past day, week, month or year."),
    "--site": flag(
      "Only results from this domain; repeat up to the backend's max_sites (teamhub web list).",
      true,
    ),
  },
  notes: [
    "When --backend is named, only that provider runs; if it needs an API key, TeamHub posts a card asking the user for it and you should end your turn.",
    "When --backend is omitted, TeamHub tries usable saved keys in order and the CLI automatically falls back to local anonymous browser search when keys are missing, exhausted, or unavailable.",
  ],
  examples: [
    'teamhub web search "rust 2026 edition release date"',
    'teamhub web search "postgres 19 features" --recency month --site postgresql.org',
  ],
  inputSchema: {
    type: "object",
    properties: {
      query: { type: "string", minLength: 1, maxLength: 400 },
      backend: backendSchema(searchBackends),
      limit: { type: "integer", minimum: 1, maximum: 20 },
      recency: { enum: [...recencies] },
      sites: {
        type: "array",
        maxItems: 10,
        items: { type: "string", minLength: 3, maxLength: 253 },
      },
    },
    required: ["query"],
    additionalProperties: false,
  },
  outputSchema: {
    type: "object",
    properties: {
      results: { type: "array", items: searchResultSchema },
      backend: { type: "string" },
      engines_used: { type: "array", items: { type: "string" } },
      channel: { type: "string" },
    },
    required: ["results"],
  },
  normalize: async (args) => {
    const query = args.positionals.join(" ").trim();
    if (!query || [...query].length > 400)
      usage("Provide a search query of 1-400 characters.");
    const backend = choice(
      option(args, "--backend"),
      searchBackends,
      "--backend",
    );
    const recency = choice(option(args, "--recency"), recencies, "--recency");
    const limitText = option(args, "--limit");
    const limit = limitText === undefined ? undefined : Number(limitText);
    if (
      limit !== undefined &&
      (!/^\d+$/u.test(limitText!) || limit < 1 || limit > 20)
    )
      usage("--limit must be an integer from 1 to 20.");
    const sites = values(args, "--site").map((site) => site.trim());
    if (
      sites.length > 10 ||
      new Set(sites).size !== sites.length ||
      sites.some(
        (site) => site.length < 3 || site.length > 253 || /\s/u.test(site),
      )
    )
      usage("--site takes up to 10 distinct domains of 3-253 characters.");
    return {
      input: {
        query,
        ...(backend ? { backend } : {}),
        ...(limit !== undefined ? { limit } : {}),
        ...(recency ? { recency } : {}),
        ...(sites.length ? { sites } : {}),
      },
    };
  },
  execute: async (input, context) => {
    const namedBackend =
      typeof input.backend === "string" && input.backend.length > 0;
    const callSearch = async (body: Json) => {
      const result = (await teamHubData(
        context.client.api.POST("/api/agent/v1/web/search", {
          body: body as never,
        }),
      )) as Json;
      const enginesUsed = Array.isArray(result.engines_used)
        ? result.engines_used.filter((s): s is string => typeof s === "string")
        : [];
      return {
        results: Array.isArray(result.results) ? result.results : [],
        ...(typeof result.backend === "string" && result.backend
          ? { backend: result.backend }
          : {}),
        ...(enginesUsed.length > 0 ? { engines_used: enginesUsed } : {}),
      };
    };
    try {
      return await callSearch(
        namedBackend ? input : { ...input, client_fallback_receipt: true },
      );
    } catch (error) {
      // Older TeamHub servers decode /web/search with DisallowUnknownFields
      // and reject client_fallback_receipt with 400 invalid_input. Retry once
      // without the flag so a newer CLI stays compatible with older servers.
      let finalError: unknown = error;
      if (
        !namedBackend &&
        error instanceof CliError &&
        error.code.toLowerCase() === "invalid_input" &&
        error.details.http_status === 400 &&
        error.details.backend === undefined
      ) {
        try {
          return await callSearch(input);
        } catch (retryError) {
          finalError = retryError;
        }
      }
      if (
        !namedBackend &&
        finalError instanceof CliError &&
        finalError.code.toLowerCase() !== "local_search_disabled" &&
        hasNextAction(finalError.details, "browser_search")
      ) {
        return runLocalSearchFallback(input, context, finalError);
      }
      webFailure(finalError);
    }
  },
  render: (result) => {
    const results = result.results as Json[];
    if (!results.length)
      return "No results. Try a shorter query, drop --recency or --site, or another ready backend from teamhub web list.";
    const formatted = results
      .map((item, index) =>
        [
          `${index + 1}. ${line(item.title) || line(item.url)}`,
          `   ${line(item.url)}`,
          ...(item.published_at
            ? [`   Published: ${line(item.published_at)}`]
            : []),
          ...(line(item.snippet) ? [`   ${line(item.snippet)}`] : []),
        ].join("\n"),
      )
      .join("\n\n");
    const backend =
      typeof result.backend === "string" ? result.backend : undefined;
    const used = Array.isArray(result.engines_used)
      ? result.engines_used.filter((s): s is string => typeof s === "string")
      : [];
    if (backend === "rustxng") {
      return used.length > 0
        ? `${formatted}\n\nSources: rustxng (${used.join(", ")})`
        : `${formatted}\n\nSources: rustxng`;
    }
    if (used.length === 0) return formatted;
    const browserUsed = used.filter((s) =>
      (localSearchEngines as readonly string[]).includes(s),
    );
    const freeUsed = used.filter((s) =>
      (localFreeSearchSources as readonly string[]).includes(s),
    );
    const sourceParts: string[] = [];
    const browserChannelLabel =
      result.channel === "anonymous_window"
        ? "browser window"
        : "headless browser";
    if (browserUsed.length > 0)
      sourceParts.push(`${browserChannelLabel}: ${browserUsed.join(", ")}`);
    if (freeUsed.length > 0)
      sourceParts.push(`local HTTP free: ${freeUsed.join(", ")}`);
    return sourceParts.length > 0
      ? `${formatted}\n\nSources: local (${sourceParts.join("; ")})`
      : formatted;
  },
};

const webOpen: CommandDefinition = {
  command: ["web", "open"],
  toolName: "web_open",
  operationId: false,
  description:
    "Read one web page as Markdown, starting with direct local HTTP and automatically escalating on this computer when needed.",
  readOnly: true,
  usage: [
    "teamhub web open <url> [--backend direct|tavily|firecrawl|exa] [--output <file>]",
  ],
  arguments: ["<url>  An absolute http or https URL."],
  options: {
    "--backend": flag(
      "direct (default) reads locally with automatic anonymous browser fallback for public pages; tavily, firecrawl, or exa reads directly through that provider.",
    ),
    "--output": flag(
      "Save the Markdown to this new file instead of printing it; never overwrites.",
    ),
  },
  notes: [
    "The Markdown is cut at 20,000 characters; truncated says when it was.",
    "Intranet and private network addresses are fetched directly over HTTP only and never enter browsers or third-party extractors.",
  ],
  examples: [
    "teamhub web open https://www.postgresql.org/about/news/",
    "teamhub web open https://example.com/report --backend firecrawl --output report.md",
  ],
  inputSchema: {
    type: "object",
    properties: {
      url: { type: "string", minLength: 1, maxLength: 2048 },
      backend: backendSchema(openBackends),
      output: { type: "string" },
    },
    required: ["url"],
    additionalProperties: false,
  },
  outputSchema: pageSchema,
  normalize: async (args, reader) => {
    assertPositionals(args, 1);
    const { webURL } = await import("./web-page.js");
    const url = args.positionals[0]!.trim();
    if (!webURL(url))
      usage("Provide an absolute http or https URL of at most 2048 bytes.");
    const backend = choice(
      option(args, "--backend"),
      openBackends,
      "--backend",
    );
    const output = option(args, "--output");
    if (output !== undefined && (!output.trim() || output === "-"))
      usage("--output requires a local file path.");
    return {
      input: {
        url,
        ...(backend && backend !== "direct" ? { backend } : {}),
        ...(output !== undefined ? { output: reader.localPath(output) } : {}),
      },
    };
  },
  execute: async (input, context) => {
    const output = input.output as string | undefined;
    const { assertNewOutput, saveConnectorBytes } =
      await import("./connector-files.js");
    if (output !== undefined) await assertNewOutput(output, context.cwd);
    const page = input.backend
      ? await call(
          context.client.api.POST("/api/agent/v1/web/open", {
            body: { url: input.url, backend: input.backend } as never,
          }),
        )
      : await openAutoPage(String(input.url), context);
    const result: Json = {
      url: page.url,
      ...(page.title ? { title: page.title } : {}),
      truncated: page.truncated === true,
    };
    if (output === undefined) return { ...result, markdown: page.markdown };
    const saved = await saveConnectorBytes(
      Buffer.from(displayText(page.markdown ?? ""), "utf8"),
      output,
      context,
    );
    return { ...result, path: saved.path };
  },
  render: (result) =>
    [
      `URL: ${line(result.url)}`,
      ...(result.title ? [`Title: ${line(result.title)}`] : []),
      ...(result.truncated
        ? ["Truncated: the page is longer than the 20,000 characters shown."]
        : []),
      ...(typeof result.path === "string"
        ? [`Saved: ${line(result.path)}`]
        : ["", displayText(result.markdown ?? "")]),
    ].join("\n"),
};

const quotaText = (quota: Json | undefined): string => {
  if (!quota || quota.from === "unavailable") return "";
  const unit = quota.unit ? ` ${line(quota.unit)}` : "";
  const amount =
    typeof quota.remaining === "number"
      ? typeof quota.limit === "number"
        ? `${quota.remaining} of ${quota.limit}${unit} left`
        : `${quota.remaining}${unit} left`
      : "";
  return [
    amount,
    quota.plan ? `plan ${line(quota.plan)}` : "",
    quota.resets_at ? `resets ${line(quota.resets_at)}` : "",
  ]
    .filter(Boolean)
    .join(", ");
};
const webList: CommandDefinition = {
  command: ["web", "list"],
  toolName: "list_web_backends",
  operationId: false,
  description:
    "List the web search backends with what each supports, whether it is ready, and its quota.",
  readOnly: true,
  usage: ["teamhub web list [--backend <backend>]"],
  options: {
    "--backend": flag(
      "Show only this backend: tavily, brave, firecrawl, exa or direct.",
    ),
  },
  inputSchema: {
    type: "object",
    properties: {
      backend: backendSchema([...searchBackends, "direct"]),
    },
    additionalProperties: false,
  },
  outputSchema: {
    type: "object",
    properties: {
      default_search: { type: "string" },
      chosen_default_search: { type: "string" },
      default_open: { type: "string" },
      allow_provider_open: { type: "boolean" },
      can_save_keys: { type: "boolean" },
      local_search: { type: "object" },
      backends: { type: "array", items: { type: "object" } },
    },
    required: ["default_open", "backends"],
  },
  normalize: async (args) => {
    assertPositionals(args, 0);
    const backend = choice(
      option(args, "--backend"),
      [...searchBackends, "direct"],
      "--backend",
    );
    return { input: backend ? { backend } : {} };
  },
  execute: async (input, context) =>
    call(
      context.client.api.POST("/api/agent/v1/web/backends/query", {
        body: input as never,
      }),
    ),
  render: (result) => {
    const backends = Array.isArray(result.backends)
      ? (result.backends as Json[])
      : [];
    const rows = backends.map((item) => {
      const status = line(item.status);
      const parts = [
        `${line(item.id).padEnd(10)} ${status.padEnd(13)} ${(item.commands as unknown[]).map(line).join(", ")}`,
        Array.isArray(item.filters) && item.filters.length
          ? `filters: ${item.filters.map(line).join(", ")}${typeof item.max_sites === "number" && item.max_sites ? ` (up to ${item.max_sites} sites)` : ""}`
          : "",
        item.tier === "free" ? `free: ${line(item.tier_text)}` : "",
        quotaText(item.quota as Json | undefined),
        status !== "ready" && item.free_tier
          ? `free tier: ${line(item.free_tier)}`
          : "",
      ];
      return parts.filter(Boolean).join("  |  ");
    });
    const chosen =
      result.chosen_default_search &&
      result.chosen_default_search === result.default_search
        ? " (chosen by the user)"
        : "";
    const defaultSearch = result.default_search
      ? `${line(result.default_search)}${chosen}`
      : "local browser fallback";
    const providerOpen =
      typeof result.allow_provider_open === "boolean"
        ? ` Provider open fallback: ${result.allow_provider_open ? "enabled" : "disabled"}.`
        : "";
    const localCfg = parseLocalSearchConfig(result.local_search);
    const localLine = localCfg
      ? `Local search: ${localCfg.enabled ? "enabled" : "disabled"} (engines: ${localCfg.sources.join(", ")}; parallel free: ${localCfg.free_sources.length ? localCfg.free_sources.join(", ") : "none"}; limit: ${localCfg.limit}). Configure with teamhub web config.`
      : "";
    return [
      `Default search: ${defaultSearch}. Default open: ${line(result.default_open)}.${providerOpen}`,
      ...(localLine ? [localLine] : []),
      ...rows,
      ...(backends.some((item) => item.status !== "ready")
        ? [
            "A backend that is not ready needs an API key: run teamhub web connect <backend> to ask the user for it.",
          ]
        : []),
    ].join("\n");
  },
};

const webConnect: CommandDefinition = {
  command: ["web", "connect"],
  toolName: "connect_web_backend",
  operationId: false,
  description:
    "Ask the user for a web search backend's API key: posts a key card in this chat unless the backend is already ready.",
  // Like apps connect it only requests a card; TeamHub reuses a pending one,
  // so a repeated call needs no receipt.
  readOnly: true,
  usage: ["teamhub web connect <tavily|brave|firecrawl|exa>"],
  arguments: ["<backend>  tavily, brave, firecrawl or exa."],
  options: {},
  notes: [
    "When it posts the card, end your turn. The card's result wakes you when the user adds a key or declines. Never ask for an API key in a message.",
  ],
  inputSchema: {
    type: "object",
    properties: { backend: backendSchema(keyBackends) },
    required: ["backend"],
    additionalProperties: false,
  },
  outputSchema: {
    type: "object",
    properties: {
      status: { enum: ["ready", "connection_requested"] },
      backend: { type: "object" },
      message_id: { type: "string" },
      interaction_id: { type: "string" },
    },
    required: ["status"],
  },
  normalize: async (args) => {
    assertPositionals(args, 1);
    return {
      input: { backend: choice(args.positionals[0], keyBackends, "<backend>") },
    };
  },
  execute: async (input, context) => {
    const result = await call(
      context.client.api.POST("/api/agent/v1/web/connect", {
        body: input as never,
      }),
    );
    if (result.status !== "ready" && result.status !== "connection_requested")
      throw new CliError(
        "invalid_response",
        "TeamHub did not answer the web search key request.",
      );
    return result;
  },
  render: (result) => {
    const backend = result.backend as Json | undefined;
    return result.status === "ready"
      ? `${nameOf(backend?.id)} is ready. Run your web command again.`
      : `Key card posted (${line(result.message_id)}). End your turn now; the card's result wakes you when the user adds a key or declines.`;
  },
};

function parseCommaList<T extends string>(
  raw: string,
  allowed: readonly T[],
  flagName: string,
  opts: { allowNone?: boolean; minItems?: number; maxItems?: number } = {},
): T[] {
  const trimmed = raw.trim().toLowerCase();
  if (opts.allowNone && (trimmed === "none" || trimmed === "")) {
    return [];
  }
  const parts = trimmed
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
  if (opts.minItems !== undefined && parts.length < opts.minItems) {
    usage(
      `${flagName} requires at least ${opts.minItems} value from ${allowed.join(", ")}.`,
    );
  }
  if (opts.maxItems !== undefined && parts.length > opts.maxItems) {
    usage(`${flagName} accepts at most ${opts.maxItems} values.`);
  }
  const seen = new Set<string>();
  const out: T[] = [];
  for (const part of parts) {
    if (!(allowed as readonly string[]).includes(part)) {
      usage(
        `${flagName} contains unsupported value "${part}"; allowed: ${allowed.join(", ")}.`,
      );
    }
    if (seen.has(part)) {
      usage(`${flagName} contains duplicate value "${part}".`);
    }
    seen.add(part);
    out.push(part as T);
  }
  return out;
}

const webConfig: CommandDefinition = {
  command: ["web", "config"],
  toolName: "configure_web_local_search",
  operationId: false,
  description:
    "View or update the Human's local web search settings (enabled, local browser engines, parallel free sources, and default result count).",
  readOnly: false,
  usage: [
    "teamhub web config [--enabled true|false] [--sources google,bing,baidu] [--free-sources duckduckgo,you|none] [--limit 1-20]",
  ],
  options: {
    "--enabled": flag("Enable or disable local search fallback (true|false)."),
    "--sources": flag(
      "Comma-separated local browser search engines (at least 1): google, bing, baidu, brave_web, sogou, yahoo, yandex.",
    ),
    "--free-sources": flag(
      "Comma-separated parallel keyless free sources run locally (duckduckgo, you), or none to disable.",
    ),
    "--limit": flag("Default results per local search (1-20)."),
  },
  notes: [
    "Run with no flags to view the current local search settings.",
    "Writes require a direct Human-initiated chat turn and post a lightweight confirmation notice in the Room.",
  ],
  examples: [
    "teamhub web config",
    "teamhub web config --sources google,bing,baidu,sogou --limit 15",
    "teamhub web config --free-sources none --enabled true",
  ],
  inputSchema: {
    type: "object",
    properties: {
      enabled: { type: "boolean" },
      sources: {
        type: "array",
        minItems: 1,
        maxItems: 7,
        items: { enum: [...localSearchEngines] },
      },
      free_sources: {
        type: "array",
        maxItems: 2,
        items: { enum: [...localFreeSearchSources] },
      },
      limit: { type: "integer", minimum: 1, maximum: 20 },
    },
    additionalProperties: false,
  },
  outputSchema: {
    type: "object",
    properties: {
      enabled: { type: "boolean" },
      sources: { type: "array", items: { type: "string" } },
      free_sources: { type: "array", items: { type: "string" } },
      limit: { type: "integer" },
      available_engines: { type: "array", items: { type: "string" } },
      available_free_sources: { type: "array", items: { type: "string" } },
      max_engines: { type: "integer" },
    },
    required: [
      "enabled",
      "sources",
      "free_sources",
      "limit",
      "available_engines",
      "available_free_sources",
      "max_engines",
    ],
  },
  normalize: async (args) => {
    assertPositionals(args, 0);
    const input: Json = {};
    const enabledText = option(args, "--enabled");
    if (enabledText !== undefined) {
      const lower = enabledText.trim().toLowerCase();
      if (lower === "true") input.enabled = true;
      else if (lower === "false") input.enabled = false;
      else usage("--enabled must be true or false.");
    }
    const sourcesText = option(args, "--sources");
    if (sourcesText !== undefined) {
      input.sources = parseCommaList(
        sourcesText,
        localSearchEngines,
        "--sources",
        { minItems: 1, maxItems: localSearchEngines.length },
      );
    }
    const freeSourcesText = option(args, "--free-sources");
    if (freeSourcesText !== undefined) {
      input.free_sources = parseCommaList(
        freeSourcesText,
        localFreeSearchSources,
        "--free-sources",
        { allowNone: true, maxItems: 2 },
      );
    }
    const limitText = option(args, "--limit");
    if (limitText !== undefined) {
      const limit = Number(limitText);
      if (!/^\d+$/u.test(limitText) || limit < 1 || limit > 20) {
        usage("--limit must be an integer from 1 to 20.");
      }
      input.limit = limit;
    }
    return { input };
  },
  execute: async (input, context) =>
    call(
      context.client.api.POST("/api/agent/v1/web/local-search/config", {
        body: input as never,
      }),
    ),
  render: (result) => {
    const sources = Array.isArray(result.sources)
      ? result.sources.map(line)
      : [];
    const freeSources = Array.isArray(result.free_sources)
      ? result.free_sources.map(line)
      : [];
    const available = Array.isArray(result.available_engines)
      ? result.available_engines.map(line)
      : [];
    return [
      "Local search settings:",
      `Enabled: ${result.enabled === false ? "false" : "true"}`,
      `Browser engines: ${sources.length ? sources.join(", ") : "none"}`,
      `Parallel free sources: ${freeSources.length ? freeSources.join(", ") : "none"}`,
      `Results per search: ${line(result.limit)}`,
      ...(available.length
        ? [`Available engines: ${available.join(", ")}`]
        : []),
    ].join("\n");
  },
};

export const webCommandDefinitions: readonly CommandDefinition[] = [
  webSearch,
  webOpen,
  webList,
  webConfig,
  webConnect,
];
