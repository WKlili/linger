package localtools

import (
	"runtime"
	"strings"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/computerconfig"
)

// uiExecDescription returns the concise, always-on ui_exec tool description
// tailored to targetOS. Detailed OS-specific mechanics are injected lazily on
// the first ui_exec call (and reloaded on demand via ui.help('guide')) to keep
// non-UI turns lean and eliminate cross-OS prompt leakage.
func uiExecDescription(targetOS string) string {
	var desktopLine string
	switch targetOS {
	case "linux":
		desktopLine = "Linux desktop: call await ui.computer.get_window_state({}) for numbered controls, then act with click_element(n), set_value(n,value), or run_actions; ui.emit(await ui.computer.screenshot({})) for pixels."
	case "windows":
		desktopLine = "Windows desktop: open/attach with const app=await ui.app(name); let v=await app.observe(); return v; act via v.click/clickMany/type. All input stays in the background."
	default:
		desktopLine = "macOS desktop: open/attach with const app=await ui.app(nameOrBundle); let v=await app.observe(); return v; ({screenshot:true} for pixels); act via v.click/clickMany/type or app.openSheet/saveSheet(path)."
	}
	return "Execute one async JavaScript body ONLY for live browser or desktop GUI automation (including signed-in or bot-watched sites)—NEVER for chat replies, math/coding/writing tasks, ask-user cards, web search, shell/teamhub commands, or generating local files. " +
		"Open/inspect browser URLs (including localhost) via ui.page/ui.humanPage, not curl/wget; inspect/verify open desktop UI via ui_exec, not shell file reads. " +
		"Write top-level await directly (no IIFE); v is NOT a Playwright Page—v.text holds the snapshot/AX tree, and `return v;` or `return await v.screenshot();` delivers text/pixels. " +
		"Only plain data on global state persists across calls (never view objects) and survives settled script errors (call ui_reset only to clear state). " +
		"Browser: let v=await ui.page(url) (or ui.page() for current page; use ui.humanPage(homeURL) per humanlike-browse on signed-in/watched sites); act via v.click/type/select/hover/press/scroll/fill using ref 'e4' or (role,name), or return await v.capture() then await ui.clickAt(x,y,{visual:'always'}). " +
		desktopLine + " " +
		"First call returns the full OS playbook in ui_guide (ui.help('guide') reloads it; ui.help('computer'), ui.help('browser'), or ui.help() lists schemas). Never replay an unknown write."
}

// buildUIPlaybook builds the lazy, OS-scoped and surface-scoped playbook
// attached once to the first ui_exec reply and returned by ui.help('guide').
func buildUIPlaybook(targetOS string, hasBrowser, hasComputer bool) string {
	if targetOS == "" {
		targetOS = runtime.GOOS
	}
	var sections []string
	sections = append(sections, strings.TrimSpace(`
Core ui_exec workflow:
- Batch deterministic multi-step actions and bounded stage loops into one ui_exec script; return to the model only on completion, ambiguity, or visual judgment.
- When the user explicitly asks to complete a local desktop workflow (such as slicing, exporting, or starting a print job), carry it through to completion using the app's existing defaults instead of pausing to re-confirm intermediate or final steps; stop and ask only for a genuine blocker, an unexpected error/warning, or a missing choice that cannot be inferred.
- Observation helpers include built-in settle waits; do not insert redundant sleeps between actions. For genuine async transitions (slicing, exports, modals, or delayed badges), use bounded await v.waitFor(textOrRoleTupleOrObjOrFn, {timeoutMs?}) (or app.waitFor(...)) in the same ui_exec turn instead of multi-turn polling.
- After state-changing writes (save, submit, toggle, select, or edit), verify the post-write UI with read-only await v.expect(target, {timeout?, soft?}) (string/RegExp or {text, notText, url, title, role, name, value, checked, selected, disabled, gone, exists}); it never replays writes and throws COMPUTER_EXPECTATION_FAILED (escalation: "retry") with expected/actual diff and visible alerts on timeout. After completing a GUI edit, save, or export, verify the UI outcome through ui_exec (await v.expect(...) or observing the app window) instead of running shell commands (ls, cat, find, shasum) to inspect files on disk unless the task explicitly asks to verify file existence, contents, or checksums.
- Only plain values on global state persist across ui_exec calls (e.g. state.pid, state.window_id, state.viewport). Never store view handles in state; local variables do not persist across calls. State and window caches survive ordinary script errors (call ui_reset only to clear them; unawaited calls, timeouts, or memory/output limits still reset the sandbox).
- Returning an observation (return v;) or calling ui.emit(result) delivers retained images and a compact interactive view (<= 250 items on dense pages/windows) to the model while v.text inside ui_exec retains the full uncompacted text for JS search/filtering (call await v.full() or pass {compact: false} when uncompacted model output is required). Inspect existing field values before retrying after an error, and never replay an action whose receipt status is unknown.
- Failed ui_exec replies include escalation ("retry" to adjust and retry safely, "use_different_tool" to switch tool/channel, "ask_user" for permissions/locks/browser connection, or "stop" to halt without replaying a write) and optional UPPER_SNAKE error_code.
- Call await ui.help('guide') to reload this playbook after context compaction, or await ui.help('browser') / await ui.help('computer') for raw method schemas.
`))
	if hasBrowser {
		sections = append(sections, strings.TrimSpace(`
Browser surface (ui.page / ui.browser):
- Use ui.page(url) whenever the user explicitly asks to browse or search in a browser or their local browser (instead of bypassing the browser with web search). Open a URL with let v = await ui.page(url), or read the already-open page without navigating using let v = await ui.page(). Calling ui.page(url) when already at url reuses the live page instead of reloading (pass {reload: true} only when a hard reload is intentionally required). Read v.text and chain v = await v.click(refOrRole, name?), v.type(refOrRole, nameOrText, text?), v.select(refOrRole, nameOrValues, values?), v.hover(refOrRole, name?), v.press(key), v.scroll(deltaY?), v.drag(fromRef, toRef), v.fill([{type, name, value}, ...]), or v.screenshot().
- Returned browser page views show only the elements inside the viewport by default, followed by a - Viewport: line counting off-viewport elements, while v.text inside the script keeps the whole page. On very long pages, pass {scope: 'viewport'} to ui.page(url, {scope: 'viewport'}) / v.observe({scope: 'viewport'}) / v.snapshot({scope: 'viewport'}) for fast in-page viewport pruning; call await v.full() for the whole page, and off-viewport locator misses automatically escalate once to a full-page snapshot.
- Watched/signed-in sites (humanlike-browse): use let v = await ui.humanPage(homeURL) from step 1 (zero-CDP; start at the site home URL or an explicit user-supplied direct non-search URL, reuse via await ui.humanPage(), navigate in-page via v.fillAndSubmit/v.type/v.click/v.observe/v.scroll rather than constructing search/filter URLs which fail with COMPUTER_DEEPLINK_BLOCKED, and never probe social/marketplace accounts with ui.page first).
- Pace naturally (at most 1-2 items per turn, no tight loops); draft only and never auto-submit posts, payments, or irreversible actions unless explicitly authorized.
- On any CAPTCHA, anti-bot challenge, 2FA, sign-in wall, or rate-limit page (or COMPUTER_BOT_WALL), never attempt to solve or bypass it; stop immediately, call await v.reportBlocker(kind, url) (or await ui.computer.report_blocker({kind, url})), ask the user to take over and complete the verification, include any visible challenge or reference ID shown on the page in your final reply, and end the task.
- Controls can be addressed directly by their ref from v.text (e.g. v.click('e4'), v.type('e5', 'hello')) or by exact (role, name) (including empty name '' for unnamed controls like - textbox [ref=e5] and inline-text controls of any role).
- Workspace HTML files open directly via ui.page('file:///...'); never start an ad-hoc HTTP server just to preview local workspace HTML.
- For pixel-targeted grids, canvases, or dense visual regions, use return await v.capture({som: true}) (or {grid: N}) to overlay non-destructive coordinate rulers and labeled grid cells (A1, B1, ...) with exact logical CSS (x, y) centers, or return await v.zoom({x, y, width, height}, {som: true}) for a crisp zoomed crop without mutating the page. Only a CSS viewport image or zoomed viewport crop delivered in a successful reply authorizes one coordinate click via return await ui.clickAt(x, y, {visual: 'always', som: true}) (or chain const next = await ui.clickAt(x, y, {visual: 'always'}); return await next.zoom(rect, {som: true})). If the viewport changed, capture again; if post-click readback fails, keep the confirmed click receipt and observe without replaying the click.
`))
	}
	if hasComputer {
		switch targetOS {
		case "windows":
			sections = append(sections, strings.TrimSpace(`
Windows desktop surface (ui.app / ui.window / ui.computer, background-only):
- Preferred: const app = await ui.app(name) reuses a running window or launches the app in the background (e.g. 'Calculator', 'Notepad', 'File Explorer', 'Settings', 'Paint'); never launch GUI apps via PowerShell/cmd. Run let v = await app.observe() to read the UIA tree and follow owned modal dialogs automatically. When matching a custom window title (such as WinForms, Electron, or PowerShell), call ui.computer.list_windows({}) without an app filter, match w.title, and run let v = await ui.window(match.pid, match.window_id).observe().
- Copy the exact UIA role and name shown in v.text (e.g. Button, Edit, Document), address a control by its numeric [N] index (v.click(n), v.type(n, text), v.setValue(n, value)), click logical coordinates (v.click({x, y}) or v.click([x, y])), or paste multi-line/accented text via v.paste(text). For multi-click sequences on one window (such as calculator keys or repeated taps), batch them in one call with v = await v.clickMany([['Button', '1'], ['Button', '2'], ...]) (or numeric indices / {x, y} targets) instead of a slow per-click loop. Delta readbacks merge into the window view automatically.
- Background-only invariant: every input targets one window by pid and window_id in the background without stealing focus or moving the user's pointer. Never retry refused calls with foreground delivery or desktop scope.
- Owned modals and dialogs on Windows often open as a separate top-level HWND; if an expected dialog or popup does not appear inside the owner window's tree, call ui.computer.list_windows({}) to locate the new window_id. For Save As dialogs, prefer await app.saveSheet(targetPath).
- If a minimized window is restored behind the user's foreground app, or if transient occlusion (such as StartMenuExperienceHost) interrupts a read, re-read the target window once before sending the next input.
- Visual click readback (visual: 'always' | 'if_changed') returns visual_status: 'unavailable' on Windows because the driver cannot verify unoccluded pixels; keep the click receipt and observe without replaying. Use get_window_state({pid, window_id, include_screenshot: true}) when a visual check is explicitly needed.
- For dense visual regions or small controls, use v.screenshot({som: true}) or v.zoom(rectOrControl, {som: true}) for crisp logical coordinate rulers and labeled grid cells without mutating the window.
- Scrolling: on classic panes pass the scrollable pane's element_token to ui.computer.scroll; in background Chrome/Edge/Electron windows prefer get_window_state({pid, window_id, query}), scrollable container tokens, PageDown when accepted, or page pagination links.
- User-visible URLs: use ui.computer.open_url({url}) to open a page in the user's default browser. For watched or signed-in sites (humanlike-browse), use await ui.humanPage(homeURL) + v.reportBlocker(kind, url).
`))
		case "linux":
			sections = append(sections, strings.TrimSpace(`
Linux desktop surface (ui.computer, X11/AT-SPI):
- Read the active window first with await ui.computer.get_window_state({}). Prefer numbered controls via click_element({element: n}) and set_value({element: n, value}) over raw coordinates; read-only display fields also report = "value" directly in the window text.
- Batch deterministic sequences in one ui.computer.run_actions({actions: [{tool: 'click_element', element: n}, ...]}) call (each step sets tool); it waits for launches and stops early if the active window changes unexpectedly.
- In GTK/X11 Open or Save file dialogs, batch [{tool: 'set_value', element: pathEl, value: fullPath}, {tool: 'click_element', element: confirmEl}] in one run_actions call (or click confirm immediately after set_value); X11 Location omits = "value" (readback_verified: false) while large folders load, so never re-enter the path with type_text or ctrl+a after a completed set_value.
- Use ui.emit(await ui.computer.screenshot({})) when the accessibility tree omits visual state; click/move/drag coordinates are screenshot pixels.
- Verify GUI edit outcomes via get_window_state({}) or the app's own UI instead of shell cat/ls on disk (unless the task explicitly asks to verify file existence or contents on disk), and reply once directly instead of sending duplicate summaries via shell teamhub message send.
- Open apps with open_application and user-visible URLs with open_url. For watched or signed-in sites (humanlike-browse, best suited for unattended/Xvfb displays), use await ui.humanPage(homeURL) + v.reportBlocker(kind, url).
`))
		default:
			sections = append(sections, strings.TrimSpace(`
macOS desktop surface (ui.app / ui.window / ui.computer):
- Preferred: const app = await ui.app(nameOrBundle) reuses a running PID or launches the app in the background; let v = await app.observe() (or app.observe({screenshot: true}) for AX + image in one call) automatically follows open modal dialogs and returns to the main window when they close. For explicit window IDs, call ui.computer.list_windows({}) then ui.window(pid, window_id).observe() or .screenshot(); ignore untitled, off-screen, or unreadable auxiliary/overlay windows unless your target window is actually blocked.
- Copy the exact AX role and name shown in v.text (e.g. AXButton, AXTextField), address a control by its numeric [N] index (v.click(n), v.type(n, text), v.setValue(n, value)), click 1:1 logical screenshot coordinates (v.click({x, y}), v.click([x, y]), or v.clickAt(x, y) — never ui.clickAt, which is browser-only), or paste multi-line/accented text via v.paste(text). For multi-click sequences on one window (such as calculator buttons or repeated clicks), batch them in one call with v = await v.clickMany([['AXButton', '1'], ['AXButton', '2'], ...]) (accepts numeric indices, [role, name], {role, name}, {x, y}, or [x, y]; pass {screenshot: true} for a final image) instead of a slow per-click for loop. Never click buttons annotated as [window close button (AXCloseButton)] unless closing the window; screenshot pixels and click({x, y}) share 1:1 logical window coordinates. Each action returns the next observation (delta readbacks merge automatically).
- For same-window pixel verification after a named click, use v.click(role, name, {visual: 'always'}) or {visual: 'if_changed'} (which omits unchanged frames compared to the last frame delivered to the model). If visual_status is unavailable, keep the click receipt and observe without replaying.
- For Open/Save modal sheets, always prefer 1-call await app.openSheet(filePath, {openShortcut: ['cmd', 'o']}) / await app.saveSheet(targetPath, {openShortcut: ['cmd', 's']}) which deterministically drive NSSavePanel / Cmd+Shift+G (PathTextField + saveAsNameTextField + OKButton) and confirm Replace if prompted. Manual fallback: observe the document window hosting the AXSheet with max_depth: 3, send v.hotkey(['cmd', 'shift', 'g']), type into PathTextField + Return, set saveAsNameTextField, and click OKButton.
- Custom-drawn toolbars & background focus: if a toolbar button is absent from the AX tree, click its 1:1 window screenshot coordinates via v.click({x, y}) (or v.invokeMenu([...]) when foregrounding is allowed). When asked to keep an app strictly in the background without activating or stealing focus, use only plain background window-control clicks or scrolls (v.click(idxOrRole, ...), v.rightClick(...), v.scroll(...)) on ordinary in-window elements; avoid v.hotkey, v.press, v.paste, v.type, v.setValue, v.doubleClick, v.invokeMenu, menu-bar clicks, or bringToFront, which can foreground the app.
- Finder & sibling windows: in Finder, use await v.openItem(nameOrIdx) to select and open a folder or file (Return starts or commits inline rename, NOT open), await v.moveItem(nameOrIdx, destFolderOrPath) to copy and move items with Cmd+C then Cmd+Option+V (never Drag), and Cmd+I to open a separate Get Info window reported in NEW_OWNED_WINDOW (inspect it via ui.window(pid, newWid).observe()).
- For dense visual toolbars, canvases, or small sliders, use v.screenshot({som: true}) or v.zoom(rectOrControl, {som: true}) for crisp full-window logical coordinate rulers and labeled grid cells without mutating the app.
- Floating panels & AXSlider controls (such as Preview's Adjust Color floating panel surfaced in NEW_FLOATING_PANEL or list_windows): observe the panel via ui.window(pid, panelWid).observe(), read each AXSlider's current value and [range=min..max], and set a numeric string within that range via await panelView.setValue(idx, '1.5') (or ui.computer.click({pid, window_id, element_token, action: 'increment'}) / 'decrement'), then save on the document window.
- For watched or signed-in sites (humanlike-browse), use await ui.humanPage(homeURL) (auto-reuses the zero-CDP window and drives macOS everyday Chrome text input via direct setValue) + v.reportBlocker(kind, url).
`))
		}
	}
	return strings.Join(sections, "\n\n")
}

// CodexUIExecDirectGuide is appended to Codex developer instructions when
// guide_v2 is enabled so Codex calls tools.mcp__computer__ui_exec directly on
// turn 1 instead of spending a turn running ALL_TOOLS.filter(...) or spinning
// in short exec wait loops.
const CodexUIExecDirectGuide = "Codex Code Mode direct UI call: tools.mcp__computer__ui_exec({ code, timeout_ms? }) and tools.mcp__computer__ui_reset({}) are already bound—call tools.mcp__computer__ui_exec directly on turn 1 without running ALL_TOOLS.filter(...). Inside `code`, write top-level `await` and deliver results with `return v;` (never `text(v)` inside `code`; `v` is NOT a Playwright Page, and local variables do not persist across calls): browser `let v = await ui.page(url); return v;` (or `ui.page()`), desktop `const app = await ui.app(name); let v = await app.observe(); return v;` (Linux: `return await ui.computer.get_window_state({});`). Browser fast path: batch multi-field ref writes with `{observe:false}` on intermediate steps (`v=await v.type('e4','x',{observe:false}); return await v.click('e6');`), and chain `await v.waitFor(...)` right after clicking an async Save/Submit trigger in the same call instead of polling in a new turn. Core desktop methods on `v`: `v.click(idx|[role,name]|{x,y})`, `v.clickMany([...])`, `v.type(text)`, `v.paste(text)`, `v.setValue(idx, val)`, `v.press('cmd+s'|'return')`, `v.hotkey(['cmd','n'])`, `v.invokeMenu(['File','Save'])`, `ui.window(pid, wid).observe()`, and `app.saveSheet(path, {openShortcut:['cmd','s']})`. Batch consecutive deterministic steps in ONE ui_exec call instead of one action per turn. Outside `code`, print results with `for (const c of r.content) if (c.type === \"text\") text(c.text); else if (c.type === \"image\") image(c);`. Pass `yield_time_ms: 30000` on exec calls invoking ui_exec so 3-15s UI workflows return synchronously without wait polling."

// buildUIPlaybookV2 returns the deduplicated OS-scoped playbook used when
// guide_v2 is enabled, omitting prose already present in uiExecDescription
// while preserving strict verification, routing, and blocker handoff rules.
func buildUIPlaybookV2(targetOS string, hasBrowser, hasComputer bool, features computerconfig.UIFeatures) string {
	if targetOS == "" {
		targetOS = runtime.GOOS
	}
	var sections []string
	sections = append(sections, strings.TrimSpace(`
Core ui_exec workflow:
- Batch deterministic multi-step actions and bounded stage loops into one ui_exec script; return to the model only on completion, ambiguity, or visual judgment.
- Finish explicit local desktop workflows (slicing, exporting, saving) with app defaults instead of pausing to re-confirm intermediate steps; stop and ask only for a genuine blocker, unexpected error/warning, or missing choice.
- Use bounded await v.waitFor(target, {timeoutMs?}) for async transitions instead of multi-turn polling.
- After state-changing writes (save, submit, toggle, select, edit), verify post-write state with read-only await v.expect(target, {timeout?, soft?})—never replay writes on mismatch and never assume an edit succeeded without observing updated UI state or a verified file receipt. Verify GUI edit outcomes through ui_exec instead of shell file reads unless the task explicitly asks to verify file existence, contents, or checksums.
- Only plain values on global state persist across ui_exec calls (never store view handles); local variables (v, app) do not persist across calls.
- Compact interactive view is delivered to the model while v.text inside the script retains full text for JS filtering (call await v.full() when uncompacted output is needed). Call ui.help('<namespace>', '<method>') for one method schema, or ui.help('guide') to reload this playbook.
`))
	if hasBrowser {
		sections = append(sections, buildUIPlaybookSurfaceSection(targetOS, "browser", features))
	}
	if hasComputer {
		sections = append(sections, buildUIPlaybookSurfaceSection(targetOS, "computer", features))
	}
	return strings.Join(sections, "\n\n")
}

// buildUIPlaybookSurfaceSection returns a single surface section ("browser" or
// "computer") for guide_v2 so ui_exec can inject only the active surface on
// turn 1 and lazily append the other surface if a session crosses surfaces.
func buildUIPlaybookSurfaceSection(targetOS, surface string, features computerconfig.UIFeatures) string {
	if targetOS == "" {
		targetOS = runtime.GOOS
	}
	if surface == "browser" {
		return strings.TrimSpace(`
Browser surface (ui.page / ui.humanPage):
- Open a live page with let v = await ui.page(url) (reuses the page if already at url; {reload: true} forces reload) or read current page with let v = await ui.page(). Chain v = await v.click(refOrRole, name?), v.type(refOrRole, nameOrText, text?), v.select(refOrRole, nameOrValues, values?), v.hover(refOrRole, name?), v.press(key), v.scroll(deltaY?), v.drag(fromRef, toRef), v.fill([{type, name, value}, ...]), or v.screenshot() using ref 'e4' or exact (role, name).
- Fast batching: on chained same-page ref writes (type/select/click/fill), pass {observe: false} on intermediate steps to skip redundant snapshots (e.g. v = await v.type('e4', 'val', {observe: false}); v = await v.select('e5', 'opt', {observe: false}); return await v.click('e6');). After clicking an async Save/Submit/delayed trigger, chain await v.waitFor(textOrRegex, {timeoutMs: 10000}) in the same ui_exec call instead of returning to poll in a new turn.
- On long pages pass {scope: 'viewport'} for fast in-page pruning; call await v.full() for full text. Open workspace HTML directly via ui.page('file:///...').
- Watched/signed-in sites (humanlike-browse): start directly at the site home URL with await ui.humanPage(homeURL) and navigate in-page (never probe watched/signed-in sites with ui.page first or construct search/filter URLs which fail with COMPUTER_DEEPLINK_BLOCKED).
- On any CAPTCHA, anti-bot challenge, 2FA, sign-in wall, or COMPUTER_BOT_WALL, stop immediately, call await v.reportBlocker(kind, url) (or ui.computer.report_blocker), ask the user to take over and complete the verification, include any visible challenge or reference ID shown on the page in your final reply, and end the task—never try to solve or bypass it.
- For pixel grids or canvases, use return await v.capture({som: true}) or v.zoom(rect, {som: true}), then ui.clickAt(x, y, {visual: 'always'}).
`)
	}
	switch targetOS {
	case "windows":
		attach := "Use const app = await ui.app(name); let v = await app.observe() (or ui.computer.list_windows({}) for custom titles)."
		if features.WindowBinding {
			attach = "For an existing window or document, match its title in await ui.computer.list_windows({}). Use let v = await ui.window(pid, window_id).observe() with the exact numeric pair from that row. Keep using that pair for the same window. A process name can select a different window. To open an app, use const app = await ui.app(name); let v = await app.observe()."
		}
		return strings.TrimSpace(`
Windows desktop surface (background-only):
- ` + attach + ` Address controls by numeric [N] index, exact UIA (role, name), or logical {x, y}; batch repeated taps with v.clickMany([...]).
- Keep all input strictly background; never retry with foreground/desktop scope. For Save As dialogs prefer await app.saveSheet(targetPath). Use ui.computer.open_url({url}) for user-visible URLs.
- Visual click readback returns visual_status: 'unavailable' on Windows; keep confirmed click receipts and observe without replaying.
`)
	case "linux":
		linuxSection := strings.TrimSpace(`
Linux desktop surface (X11/AT-SPI):
- Read active window with await ui.computer.get_window_state({}) or const app = await ui.app(name); let v = await app.observe(). Prefer numbered click_element({element: n}) / set_value({element: n, value}) and batch sequences via ui.computer.run_actions({actions: [{tool: 'click_element', element: n}, {tool: 'set_value', element: n, value}, ...]}) (each step sets tool).
- Use ui.emit(await ui.computer.screenshot({})) for visual-only state; open apps with open_application and user-visible URLs with open_url.
`)
		if !features.AppHints {
			linuxSection += "\n- In GTK Open/Save dialogs batch set_value(pathEl, fullPath) and click_element(confirmEl) in one run_actions call (never re-enter path via type_text/ctrl+a after a completed set_value)."
		}
		return linuxSection
	default:
		macSection := strings.TrimSpace(`
macOS desktop surface:
- Use const app = await ui.app(nameOrBundle); let v = await app.observe() ({screenshot: true} for pixels). When multiple windows exist, sibling window_ids are listed in observe() output—target one directly via ui.window(pid, window_id).observe(). Address controls by numeric [N] index, exact AX (role, name), or 1:1 logical window {x, y} (never ui.clickAt, which is browser-only); batch multi-clicks via v.clickMany([...]) and chain consecutive deterministic steps (v.press, v.paste, v.setValue, v.click, app.saveSheet) in one ui_exec call.
- For Open/Save sheets always use 1-call await app.openSheet(path, {openShortcut: ['cmd', 'o']}) / await app.saveSheet(path, {openShortcut: ['cmd', 's']}) rather than manual Save dialog turns. Never click [window close button (AXCloseButton)] unless closing.
- For background-only tasks avoid hotkey/press/paste/type/setValue/doubleClick/invokeMenu/bringToFront unless safe background AX write applies.
`)
		if !features.AppHints {
			macSection += "\n- Finder: use v.openItem(nameOrIdx) (Return renames) and v.moveItem(nameOrIdx, dest). Floating panels (NEW_FLOATING_PANEL): observe via ui.window(pid, panelWid).observe() and set AXSlider values via setValue(idx, numericString)."
		}
		return macSection
	}
}
