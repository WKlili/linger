---
name: humanlike-browse
description: Open and drive a visible browser via ui.humanPage in ui_exec ONLY when the user explicitly asks to open a browser or interactively operate a site (or after COMPUTER_ROUTE_HUMANLIKE / COMPUTER_BOT_WALL). Never load or use for ordinary web search or reading URLs (including signed-in pages handled by teamhub web open) unless the user explicitly asks to open a visible browser.
---

# Humanlike Browsing (`ui.humanPage`)

## 1. When to Use a Visible Browser
- **Default to built-in web tools or CLI for reading & search**: use your runtime's built-in web search and fetch tools first when available; otherwise (or as fallback when built-in search/fetch fails or hits a login page) use `teamhub web search <query>` (runs saved API keys first, or falls back automatically to parallel local browser engines + built-in local free sources) and `teamhub web open <url>` to read pages (including signed-in pages, which run automatically in a background zero-CDP window after user site authorization). Use `teamhub web config` to view or adjust local search engines and parallel free sources when the user asks. Never open a visible browser merely to search or fetch a URL.
- **Visible browser (`ui.humanPage`) ONLY when explicitly requested or interactive**: open a visible browser only when the user explicitly asks to open/search in a browser, or when the task requires interactive in-page actions (in-site search boxes, scrolling feeds, clicking filters, drafting posts/forms) that a plain URL read cannot perform, or after `COMPUTER_ROUTE_HUMANLIKE` / `COMPUTER_BOT_WALL`.
- **Channel choice inside `ui_exec`**: use `ui.humanPage(homeUrl)` for watched or signed-in sites (social networks, communities, marketplaces, signed-in accounts); it opens or reuses a dedicated zero-CDP window in the user's everyday browser (Chrome, Edge, Firefox, or Safari), keeping existing sign-ins without launching an isolated browser instance. NEVER probe signed-in accounts with CDP `ui.page` first. Use `ui.page(url)` only for local (`127.0.0.1`, `localhost`, `file://`), static, or anonymous public pages.

```js
let v = await ui.humanPage("https://www.reddit.com/");
v = await v.fillAndSubmit(["AXTextField", "Search"], "camping kettle", ["AXButton", "Search"]);
return v;
```

## 2. Organic Navigation
- Open the site home/entry URL (`https://site.com/`) or an explicit user-provided direct item/profile URL. Reuse the open window on later turns via `let v = await ui.humanPage();` (`v.observe({ query })`, `v.type`, `v.click`, `v.scroll("down", 5)`, `v.waitFor`, `v.screenshot`). When `v.keysRefused` is true, synthetic keys are refused with `COMPUTER_KEYS_REFUSED`; use `v.type` / `v.setValue` and the page's own buttons/links instead.
- Type queries into the live search box and click results in-page. Never type into the address bar or construct synthetic `/search?q=...`, `/explore`, or filter query URLs (`COMPUTER_DEEPLINK_BLOCKED`; pass `{ allowDeepLink: true }` only for an explicit user-supplied URL).

## 3. Pacing, Draft-Only & Blockers
- **Pace**: run in this turn (no background Task); inspect at most 1-2 items per `ui_exec` call (no tight loops) and respect `COMPUTER_INPUT_BUDGET` / `COMPUTER_SITE_COOLDOWN`.
- **Draft only**: never auto-submit posts, comments, messages, payments, or irreversible actions unless explicitly authorized; never replay an unknown write.
- **Blockers**: on any CAPTCHA, anti-bot challenge, 2FA, login wall, or rate limit, **never** solve, click through, bypass, or guess credentials. Immediately call `await ui.computer.report_blocker({ kind, url })` (or `await v.reportBlocker(kind, url)`), report the blocker, and stop.

## 4. Window Not Visible (`COMPUTER_WINDOW_OCCLUDED`)
- When `ui_exec` returns `COMPUTER_WINDOW_OCCLUDED` (`escalation: "ask_user"`), **stop UI calls immediately and end your turn**. Never retry in a loop, never call `bring_to_front` to steal focus, never call `launch_app` again, and never switch a watched/signed-in site to `ui.page`.
- In your reply (using the user's language), explain:
  1. **Current situation** based on `window_occlusion.state` (and `covering_apps` when present):
     - `fully_covered`: the dedicated window in the user's everyday browser is 100% covered by other windows, so the browser paused rendering and accessibility updates.
     - `minimized`: the window is minimized.
     - `app_hidden`: the browser application is hidden (for example via Cmd+H).
     - `other_space`: the window is on another desktop (Space), or the user is currently in a full-screen app.
  2. **Progress completed so far**.
  3. **How to resolve it**:
     - `fully_covered`: move or resize the covering window slightly so even a small corner or edge of that browser window is visible on screen (it does not need foreground focus).
     - `minimized`: restore the window from the Dock or taskbar (it can stay in the background).
     - `app_hidden`: unhide the browser (e.g., click its Dock icon) and leave a small corner visible before switching back.
     - `other_space`: exit full-screen mode or move that browser window to the current desktop in Mission Control, leaving at least a small edge visible.
  4. **Optional long-term tip** (only when `window_occlusion.occlusion_sensitive` is true): when convenient, quitting the browser once and letting Linger start it next time enables background updates even when fully covered.
- Ask the user to reply once adjusted. On the next turn, call `await ui.humanPage()` to resume in the same browser window without opening a new one.
