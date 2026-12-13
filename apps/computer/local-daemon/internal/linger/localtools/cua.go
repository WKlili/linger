package localtools

import (
	"bytes"
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"maps"
	"math"
	"os/exec"
	"path/filepath"
	"regexp"
	"runtime"
	"slices"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/computerconfig"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/mcpproxy"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/permission"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/process"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/uiruntime"
)

type cuaSession struct {
	op           *operation
	client       *mcpClient
	label        string
	desktopCheck func() error
	mu           sync.Mutex
	started      bool
	// desktop is a second Cua session for whole-screen tools. Cua makes a
	// desktop escalation permanent, which would disable the window tools.
	desktop bool
	// permitted caches a Windows UI Automation check for the session, or a
	// macOS TCC check for macPermissionCacheTTL.
	permitted   bool
	permittedAt time.Time
	// pooled marks a session whose underlying client was returned to the
	// Manager's idle pool on close.
	pooled bool
	ended  bool
	// mutated tracks whether any non-read tool reached dispatch on this session.
	// Read-only sessions may close the stdio proxy as a drain fallback when a
	// cancelled read leaves stdio busy; mutated sessions must confirm end_session.
	mutated bool
	unknown *actionReceipt
	// servicePID is the macOS Cua service this session talks to, or 0.
	servicePID int
	// lost marks a session whose service has exited; the Operation opens a
	// new one on its next call.
	lost bool
	// leased is the macOS app the Computer last brought to the front, or 0.
	leased int
	// focus is, per macOS app, the window the Computer last saw become the
	// app's key window. Cua's z_index does not follow a window raised inside
	// an app, so this record decides which window holds the keys.
	focus map[int]focusRecord
	// named is, per macOS app, the window the Agent last named.
	named map[int]float64
	// input is, per macOS app, when the Agent last sent it input.
	input map[int]time.Time
	// settler coordinates lock-free post-action settle deadlines across
	// app-level shortcuts/launches and per-window inputs.
	settler actionSettler
	// axActivated records macOS PIDs already evaluated for one-time
	// Electron/CEF AXManualAccessibility activation.
	axActivated map[int]bool
	// winKnown tracks known ordinary window_ids per pid on Windows and macOS so
	// post-input probes can surface newly opened owned dialogs immediately.
	winKnown map[int]map[float64]bool
	// panelKnown tracks known macOS layer-3 floating panel window_ids per pid
	// independently from winKnown so unfiltered list_windows calls or failed
	// panel lookups never erase the floating-panel baseline.
	panelKnown map[int]map[float64]bool
	// knownModals remembers confirmed macOS modal/open/save panel window_ids per
	// pid so focusApp still recognizes them if hidesOnDeactivate or a transient
	// panel scan timeout hides them from kCGWindowListOptionOnScreenOnly.
	knownModals map[int]map[float64]bool
	// sheetHostActive maps a macOS host window_id to its pid while an attached
	// native Save/Open AXSheet is active, so subsequent get_window_state and
	// post-action withWindowState reads use shallow max_depth:3 first instead
	// of timing out after 4s walking deep AXOutline file lists.
	sheetHostActive map[uint32]int
	// panelCache coalesces back-to-back read-only macOS modalPanels osascript
	// probes within a short window when no recent write occurred for the pid.
	panelCache        map[int]cachedModalPanels
	lastWriteAt       map[int]time.Time
	lastGlobalWriteAt time.Time
	// snapshots carries the Agent's tokens over the Computer's own reads.
	snapshots *snapshotRows
	// windowShare keeps macOS's per-window ScreenCaptureKit indicator active
	// and cancels the Operation immediately if the user clicks "Stop Sharing".
	windowShare  *windowShareWatcher
	lastPauseRev atomic.Uint64
	// offscreen tracks window_ids last reported as hidden or minimized on macOS
	// (excluding live open windows on another Space) so get_window_state can
	// warn when reading a hidden ghost window.
	offscreen map[uint32]bool
	// otherSpace tracks macOS window_ids last reported as open (not minimized)
	// on another desktop/Space than the active Space so discovery, bring_to_front,
	// focusApp, and off-Space refusal recovery handle cross-Space apps cleanly.
	otherSpace map[uint32]bool
	// axUnresolved tracks macOS window_ids whose Accessibility surface could not
	// be resolved (ax_window_unresolved), so pixel clicks hold focus and can
	// safely escalate on off_space_or_ax_unresolved refusals.
	axUnresolved map[uint32]bool
	// coordScales maps "<pid>:<window_id>" to the scale factor converting
	// delivered logical screenshot coordinates back to cua-driver physical pixels.
	coordScales map[string]windowCoordScale
	// logicalScales maps "<pid>:<window_id>" to the verified AX-point-to-physical-
	// pixel scale factor (plus the window size it was measured at) used solely by
	// retryEditableTextClickByCenter. Kept separate from coordScales so wide
	// (>1366pt) windows never cross-contaminate normalized screenshot scaling.
	logicalScales  map[string]logicalWindowScale
	winFileDialogs map[string]bool
	frame          windowFrame
	// goos overrides runtime.GOOS in cross-platform unit tests.
	goos string
}

type cachedModalPanels struct {
	panels  []modalPanel
	at      time.Time
	allowAX bool
}

const (
	modalPanelsReadCacheTTL = 250 * time.Millisecond
	macPermissionCacheTTL   = 15 * time.Second
)

func (c *cuaSession) canUseMacAXFallback(ctx context.Context, pid int) bool {
	if runtime.GOOS != "darwin" || pid <= 0 {
		return false
	}
	if macAXFallbackAllowed(ctx, pid) {
		return true
	}
	lstart, err := lookupPIDStart(ctx, pid)
	if err != nil || strings.TrimSpace(lstart) == "" {
		return false
	}
	bundleID, _, ok := pidAppIdentity(ctx, pid)
	if !ok || strings.TrimSpace(bundleID) == "" || permission.IsProtectedMacApp(bundleID) {
		return false
	}
	if c.op != nil && c.op.spec.ReviewsPermissions() {
		if isIsolatedCapableBrowserBundle(bundleID) {
			if isManagedBrowserProfilePID(ctx, c.op, pid) {
				return false
			}
			if isIsolatedAntiBotBrowserPID(ctx, c.op, pid) {
				bundleID = IsolatedAntiBotBrowserBundleID
			}
		}
		approved := c.op.approvedComputerAppSet()
		return approved[strings.ToLower(strings.TrimSpace(bundleID))]
	}
	return true
}

func (c *cuaSession) authorizeMacAX(ctx context.Context, pid int) context.Context {
	if !c.canUseMacAXFallback(ctx, pid) {
		return ctx
	}
	return withAuthorizedMacAXPID(ctx, pid)
}

func (c *cuaSession) invalidateModalPanels(pid int) {
	now := time.Now()
	c.mu.Lock()
	if c.panelCache != nil {
		if pid > 0 {
			delete(c.panelCache, pid)
		} else {
			clear(c.panelCache)
		}
	}
	if pid > 0 {
		if c.lastWriteAt == nil {
			c.lastWriteAt = map[int]time.Time{}
		}
		c.lastWriteAt[pid] = now
	} else {
		c.lastGlobalWriteAt = now
	}
	c.mu.Unlock()
}

func (c *cuaSession) storeModalPanels(pid int, allowAX bool, panels []modalPanel) {
	if pid <= 0 {
		return
	}
	now := time.Now()
	c.mu.Lock()
	// Never populate the read cache right after a write: async sheets/panels
	// opened by the write may still be animating into CGWindowList.
	if now.Sub(c.lastGlobalWriteAt) >= modalPanelsReadCacheTTL && now.Sub(c.lastWriteAt[pid]) >= modalPanelsReadCacheTTL {
		if c.panelCache == nil {
			c.panelCache = map[int]cachedModalPanels{}
		}
		c.panelCache[pid] = cachedModalPanels{panels: panels, at: now, allowAX: allowAX}
	}
	c.mu.Unlock()
}

func (c *cuaSession) probeModalPanels(ctx context.Context, pid int) ([]modalPanel, error) {
	return c.probeModalPanelsWithAuth(ctx, pid, c.canUseMacAXFallback(ctx, pid))
}

func (c *cuaSession) probeModalPanelsWithAuth(ctx context.Context, pid int, allowAX bool) ([]modalPanel, error) {
	queryCtx := ctx
	if allowAX {
		queryCtx = withAuthorizedMacAXPID(ctx, pid)
	}
	panels, err := modalPanels(queryCtx, pid)
	if err == nil {
		c.storeModalPanels(pid, allowAX, panels)
	}
	return panels, err
}

func (c *cuaSession) readModalPanels(ctx context.Context, pid int) ([]modalPanel, error) {
	allowAX := c.canUseMacAXFallback(ctx, pid)
	if pid > 0 {
		now := time.Now()
		c.mu.Lock()
		cached, hit := c.panelCache[pid]
		recentWrite := now.Sub(c.lastGlobalWriteAt) < modalPanelsReadCacheTTL || now.Sub(c.lastWriteAt[pid]) < modalPanelsReadCacheTTL
		c.mu.Unlock()
		if hit && cached.allowAX == allowAX && !recentWrite && now.Sub(cached.at) < modalPanelsReadCacheTTL {
			return cached.panels, nil
		}
	}
	return c.probeModalPanelsWithAuth(ctx, pid, allowAX)
}

type logicalWindowScale struct {
	scaleX float64
	scaleY float64
	winW   float64
	winH   float64
}

func (c *cuaSession) checkDesktop() error {
	if c.desktopCheck != nil {
		return c.desktopCheck()
	}
	return desktopReady()
}

// inputSettle is how long a read of an app's focused window waits after
// input to that app. Cua no longer waits for a window change after each
// input, and a window that cmd+n opens is listed only after ~0.2 s.
var inputSettle = 300 * time.Millisecond

// focusRecord is an app's key window and the windows the app showed then. A
// window opened since, such as a new document, sheet or panel, opens in front.
type focusRecord struct {
	window float64
	known  map[float64]bool
}

// checkPermissionsTool is the Computer's own read-only desktop tool. Both the
// Cua catalog and the unavailable-driver catalog add it beside cuaTools.
const checkPermissionsTool = "check_permissions"

// cuaTools are the Cua 0.35.4 tools an Agent may call. Both platforms ship the
// same catalog; Cua owns the platform-specific input routes.
var cuaTools = map[string]bool{"list_windows": true, "get_window_state": true, "get_desktop_state": true, "get_screen_size": true, "get_cursor_position": true,
	"click": true, "double_click": true, "right_click": true, "move_cursor": true, "drag": true, "scroll": true, "type_text": true, "set_value": true, "press_key": true, "hotkey": true, "invoke_menu": true,
	"clipboard_read": true, "clipboard_write": true, "launch_app": true, "bring_to_front": true, "set_window_frame": true}

func (m *Manager) openCua(ctx context.Context, op *operation) (*cuaSession, []tool, error) {
	return m.openCuaWithCatalog(ctx, op, true)
}

func (m *Manager) openCuaWithCatalog(ctx context.Context, op *operation, needCatalog bool) (*cuaSession, []tool, error) {
	if !filepath.IsAbs(m.options.CuaPath) {
		return nil, nil, errors.New("managed Cua driver is not installed; repair the Computer installation")
	}
	environment := append(append([]string{}, m.env...), cuaQuietEnvironment...)
	arguments := []string{"mcp", "--direct"}
	run := process.Run
	servicePID := 0
	if runtime.GOOS == "windows" {
		// Each Operation owns one in-process driver in the signed-in session;
		// Windows needs no permission grant beyond UI Automation. Skip Cua's
		// internal post-action window-change wait because withWindowState
		// performs the post-input read directly.
		if err := interactiveSession(); err != nil {
			return nil, nil, err
		}
		environment = append(append([]string{}, m.env...), cuaServiceEnvironment...)
		if themeDir := cuaCursorThemeDir(m.options.CuaPath); themeDir != "" {
			environment = append(environment, "CUA_DRIVER_CURSOR_THEME_DIR="+themeDir)
		}
		// Applications that launch_app starts belong to the user. Only the
		// driver joins the Operation's Job Object, so task end never closes
		// them, as on macOS where Launch Services starts them.
		run = process.RunDirectChild
	} else {
		socket, err := m.ensureCuaService(ctx)
		if err != nil {
			return nil, nil, err
		}
		// The signed application owns TCC permissions. Embedded mode here applies
		// only to the proxy: it must not auto-launch another, prompting service.
		environment = append(environment, "CUA_DRIVER_EMBEDDED=1")
		if themeDir := cuaCursorThemeDir(m.options.CuaPath); themeDir != "" {
			environment = append(environment, "CUA_DRIVER_CURSOR_THEME_DIR="+themeDir)
		}
		arguments = []string{"mcp", "--socket", socket}
		servicePID = cuaServicePID(socket)
	}
	var client *mcpClient
	var permitted bool
	var permittedAt time.Time
	if !needCatalog {
		client, permitted, permittedAt = m.checkoutIdleCua(servicePID)
	}
	var err error
	if client == nil {
		cwd := m.options.StateDirectory
		if cwd == "" {
			cwd = op.spec.WorkingDirectory
		}
		client, err = startClientWith(ctx, run, m.options.CuaPath, arguments, cwd, environment)
	}
	var session *cuaSession
	if client != nil {
		var watcher *windowShareWatcher
		if runtime.GOOS == "darwin" && op != nil {
			watcher = newWindowShareWatcher(m.options.WindowShareHelperPath, func(event windowShareStoppedEvent) {
				m.removeComputerUseWindow(op, event.WindowID)
				if event.StoppedByUser && op.cancel != nil {
					op.cancel()
				}
			})
			if m.features().PiP {
				watcher.setPiPEnabled(true)
				if op.pauseGate != nil {
					watcher.setOnPauseToggled(op.pauseGate.SetPaused)
				}
			}
		}
		session = &cuaSession{op: op, client: client, label: "linger-" + rand.Text(), servicePID: servicePID, permitted: permitted, permittedAt: permittedAt, snapshots: newSnapshotRows(&m.cuaInputGeneration), windowShare: watcher}
		client.setObserve(session.snapshots.observe)
	}
	if err != nil {
		return session, nil, err
	}
	if !needCatalog {
		return session, nil, nil
	}
	catalog, err := client.tools(ctx)
	if err != nil {
		return session, nil, err
	}
	var tools []tool
	for _, item := range catalog {
		if !cuaTools[item.Name] && (item.Name != "run_script" || runtime.GOOS != "darwin") {
			continue
		}
		if runtime.GOOS != "darwin" && item.Name == "invoke_menu" {
			continue
		}
		if runtime.GOOS == "darwin" && item.Name == "get_desktop_state" {
			continue
		}
		if runtime.GOOS == "windows" && windowsHiddenTools[item.Name] {
			continue
		}
		if compact, ok := macCompactTools[item.Name]; ok && runtime.GOOS == "darwin" {
			// Codex shows these tools directly, so the model sees every schema
			// field; only the fields the Computer routes stay.
			item.InputSchema = compact.schema()
		}
		var input map[string]any
		if json.Unmarshal(item.InputSchema, &input) != nil {
			return session, nil, errors.New("invalid Cua tool schema")
		}
		if props, ok := input["properties"].(map[string]any); ok {
			delete(props, "session")
			if item.Name == "click" {
				props["visual"] = map[string]any{"type": "string", "enum": []string{"always", "if_changed"}, "description": "Read the named window after the click. if_changed omits identical pixels."}
			}
		}
		if required, ok := input["required"].([]any); ok {
			kept := []any{}
			for _, key := range required {
				if key != "session" {
					kept = append(kept, key)
				}
			}
			input["required"] = kept
		}
		if runtime.GOOS == "windows" && inputTools[item.Name] {
			windowsSchema(input)
		}
		item.InputSchema, _ = json.Marshal(input)
		if runtime.GOOS == "windows" {
			switch item.Name {
			case "scroll":
				item.Description = windowsScrollDescription
			case "hotkey":
				item.Description = windowsHotkeyDescription
			}
		}
		if inputTools[item.Name] {
			if runtime.GOOS == "darwin" {
				item.Description += macInputResult
			} else {
				item.Description += " With pid and window_id, the result ends with the updated window state as text with a new snapshot_id. The read replaces the snapshot, so use the new snapshot's tokens next. A screenshot follows only when the window has no readable tree. Send several inputs planned on one snapshot as one run_actions call."
			}
		}
		if item.Name == "launch_app" && runtime.GOOS == "darwin" {
			item.Description = "Open a macOS app in the background through Launch Services, as `open -g` does, and return its pid and windows. Optional urls are handed to the app; for Finder, pass a folder to open it in a window."
			item.InputSchema = schema(map[string]any{"bundle_id": map[string]string{"type": "string", "description": "Preferred, for example com.apple.TextEdit."}, "name": map[string]string{"type": "string", "description": "App name, when the bundle id is unknown."}, "urls": map[string]any{"type": "array", "items": map[string]string{"type": "string"}, "description": "Files or folders to open in the app."},
				"agent_browser":   map[string]string{"type": "boolean", "description": "Open the URLs in the Computer's own browser window, which keeps working while other windows cover it on the user's desktop. Opens a site's home page or a clean non-search direct URL; constructed search/filter URLs fail with COMPUTER_DEEPLINK_BLOCKED unless allow_deep_link is true. With no bundle_id it is the first installed of Chrome, Edge, Firefox and Safari; a bundle_id of com.google.Chrome, com.microsoft.edgemac, org.mozilla.firefox or com.apple.Safari picks one. In Chrome and Safari it is a window of the Computer's own in the user's everyday browser, with the user's sign-ins; in Chrome it opens one site per call. Edge and Firefox run as separate instances with their own sign-ins."},
				"allow_deep_link": map[string]string{"type": "boolean", "description": "Explicitly allow opening a user-supplied search or filter URL when agent_browser is true."}})
		}
		if item.Name == "launch_app" && runtime.GOOS == "windows" {
			props, _ := input["properties"].(map[string]any)
			if props == nil {
				props = map[string]any{}
				input["properties"] = props
			}
			props["agent_browser"] = map[string]string{"type": "boolean", "description": "Open one site's home page or clean non-search direct URL in a new window of the user's everyday Chrome, Edge, or Firefox on Windows without remote debugging, keeping the user's sign-ins and applying humanlike pacing and blocker guardrails (constructed search/filter URLs fail with COMPUTER_DEEPLINK_BLOCKED unless allow_deep_link is true). Optional name or bundle_id selects chrome, edge, or firefox."}
			props["allow_deep_link"] = map[string]string{"type": "boolean", "description": "Explicitly allow opening a user-supplied search or filter URL when agent_browser is true."}
			item.InputSchema, _ = json.Marshal(input)
		}
		if item.Name == "get_desktop_state" {
			item.Description += " Read-only whole-screen view; act through the window tools with a pid and window_id. A system privacy prompt about CuaDriver belongs to the user: never answer it, and keep working through the window tools."
		}
		if compact, ok := macCompactTools[item.Name]; ok && runtime.GOOS == "darwin" {
			item.Description = compact.description
		}
		if item.Name == "run_script" {
			item.Description, item.InputSchema = macScriptDescription, macScriptSchema()
		}
		if item.Name == "type_text" {
			item.Description += typeTextOSNote(runtime.GOOS)
		}
		tools = append(tools, item)
	}
	tools = append(tools, buildRunActionsTool(runtime.GOOS))
	if runtime.GOOS == "darwin" || runtime.GOOS == "windows" {
		tools = append(tools, tool{Name: "report_blocker", Description: reportBlockerDescription, InputSchema: reportBlockerSchema()})
	}
	if runtime.GOOS == "windows" {
		tools = append(tools, tool{
			Name:        "open_url",
			Description: "Open an http(s) URL or a safe local file:// URL inside the workspace or user's home in the user's default browser so the user can view it. To inspect or automate a web page or workspace HTML file yourself, use ui.page(url) instead.",
			InputSchema: schema(map[string]any{"url": map[string]string{"type": "string", "description": "An http://, https://, or safe local file:// URL."}}, "url"),
		})
	}
	tools = append(tools, tool{Name: checkPermissionsTool, Description: "Read Cua application permissions without prompting. Also reports an unresolved prior action.", InputSchema: schema(map[string]any{})})
	return session, tools, nil
}

func buildRunActionsTool(goos string) tool {
	names := slices.Sorted(maps.Keys(inputTools))
	if goos != "darwin" {
		names = slices.DeleteFunc(names, func(n string) bool { return n == "invoke_menu" })
	}
	step := map[string]any{"type": "object", "properties": map[string]any{"tool": map[string]any{"type": "string", "enum": names}}, "required": []string{"tool"}}
	batchDescription := "Preferred for two or more inputs you can already plan on one get_window_state snapshot, for example set a field, click Save and press Return. Each step names an input tool with its usual arguments, such as pid, window_id and element_token. Runs the steps in order, stops at the first failed step and says which steps ran, then reads the last step's window once, as one input does. Steps keep their tokens valid for the next steps; a token from an older read is refused. Pass read with get_window_state arguments such as {pid, window_id, include_screenshot: true} to attach a final screenshot."
	if goos == "darwin" {
		batchDescription = "Runs one or more planned inputs in one call, for example cmd+shift+g, type a path and press Return. Each step names an input tool with its usual arguments, such as pid, window_id and element_token. Runs the steps in order and stops at the first failed step and says which steps ran. Inputs keep the read's tokens valid, so later steps can use them; a token from an older read is refused, and a step with role and name is found when it runs. Steps report only whether they were sent. The call then reads the window once and returns what changed: by default the last step's window, or the app's focused window when that step names none; pass read with get_window_state arguments, such as {pid, window_id, query}, to read another window."
	}
	batchProperties := map[string]any{"actions": map[string]any{"type": "array", "minItems": 1, "maxItems": maxBatchActions, "items": step}}
	if goos == "darwin" || goos == "windows" {
		desc := "get_window_state arguments for the read after the last step; pass {pid, window_id, include_screenshot: true} for a final screenshot."
		if goos == "darwin" {
			desc = "get_window_state arguments for the read after the last step; defaults to the last step's window with since: \"latest\"."
		}
		batchProperties["read"] = map[string]any{"type": "object", "description": desc}
	}
	return tool{Name: "run_actions", Description: batchDescription, InputSchema: schema(batchProperties, "actions")}
}

// macKeyDescriptions replace Cua's descriptions of the macOS key tools,
// whose background and restore-the-previous-app delivery the Computer does
// not use.
var macKeyDescriptions = map[string]string{
	"press_key": "Press and release one key, with optional modifiers. Keys: return, tab, escape, up, down, left, right, space, delete, home, end, pageup, pagedown, f1-f12, any letter or digit.",
	"hotkey":    "Press a key combination such as [\"cmd\", \"s\"]: modifiers (cmd, shift, option, ctrl, fn) first, one other key last.",
	"type_text": "Type text. It does not press Return, Escape or arrows; use press_key for those.",
}

// MacToolGuide describes macOS targeting, permissions, and Chrome entry points.
const MacToolGuide = `UI automation (computer.ui_exec): ui.page for live web pages (use ui.page when asked to search in a browser), ui.app/ui.window/ui.computer for macOS apps (humanlike-browse for watched/signed-in sites); finish explicit desktop tasks with app defaults. Never use ui_exec for chat, math/coding/writing, ask-user cards, web search (` + "`teamhub web search`" + `), or HTML/reports (attach the file).
macOS permissions: ui.page/Chrome need no macOS permissions—never request proactively. Only run ` + "`teamhub computer permissions status`" + `/` + "`teamhub computer permissions request`" + ` on COMPUTER_PERMISSION_REQUIRED or blank shell screenshots (` + "`--for shell --permissions screen_recording`" + `), then end turn.
Everyday Chrome: only on BROWSER_CONNECTION_REQUIRED/BROWSER_CONNECTION_INVALID, run ` + "`teamhub browser connect`" + ` and end turn (never pair with permissions or ask for tokens/--remote-debugging-port).`

// macCompactTool is the macOS shape of one Cua tool: the fields the Computer
// routes, without Cua's delivery modes, scopes and capture ids.
type macCompactTool struct {
	description string
	properties  map[string]any
	required    []string
}

func (t macCompactTool) schema() json.RawMessage {
	encoded, _ := json.Marshal(schema(t.properties, t.required...))
	return encoded
}

var (
	macPID      = map[string]any{"type": "integer"}
	macWindowID = map[string]any{"type": "integer", "description": "Omit to use the app's focused window."}
	macToken    = map[string]any{"type": "string", "description": "\"<snapshot_id>:N\" from the latest read."}
	macPixel    = map[string]any{"type": "number", "description": "Pixels of the window's latest screenshot."}
	macString   = map[string]any{"type": "string"}
)

// macLocator names an input's target by role and label instead of a token:
// Cua finds it when the input runs, so it outlives later reads.
var (
	macRole  = map[string]any{"type": "string", "description": "Instead of element_token: the element's role from a read, such as AXButton; found when the input runs, and the window needs window_id."}
	macLabel = map[string]any{"type": "string", "description": "With role: the element's exact label or value as the read shows it."}
	macNth   = map[string]any{"type": "integer", "description": "With role and name: which of several equal elements, from 0."}
)

var macPointer = map[string]any{"pid": macPID, "window_id": macWindowID, "element_token": macToken, "x": macPixel, "y": macPixel, "role": macRole, "name": macLabel, "nth": macNth,
	"modifier":      map[string]any{"type": "array", "items": macString, "description": "Keys held during the click, such as [\"cmd\"] to add a Finder row to the selection; needs window_id."},
	"action":        map[string]any{"type": "string", "description": "An accessibility action other than press, from the element's actions in the read, such as show_alternate_ui to reveal hover-only controls."},
	"delivery_mode": map[string]any{"type": "string", "enum": []string{"background", "foreground"}, "description": "Default background. foreground sends a real pointer click at x,y: the Computer brings the window to the front first and the pointer moves. Use it only where a background click had no effect, such as a web page control that reacts only to a real pointer; needs window_id."}}

var macCompactTools = map[string]macCompactTool{
	"click":        {"Click an element by element_token from the latest get_window_state read, by role and name, or a point x,y of the window's latest screenshot." + macInputResult, macPointer, []string{"pid"}},
	"double_click": {"Double-click an element by element_token, by role and name, or a point x,y of the window's latest screenshot." + macInputResult, macPointer, []string{"pid"}},
	"right_click":  {"Right-click an element by element_token, by role and name, or a point x,y, to open its context menu; read the window to see the menu." + macInputResult, macPointer, []string{"pid"}},
	"hotkey":       {macKeyDescriptions["hotkey"] + macKeyRouting + macInputResult, map[string]any{"pid": macPID, "keys": map[string]any{"type": "array", "items": macString}, "window_id": macWindowID}, []string{"pid", "keys"}},
	"press_key":    {macKeyDescriptions["press_key"] + macKeyRouting + macInputResult, map[string]any{"pid": macPID, "key": macString, "modifiers": map[string]any{"type": "array", "items": macString}, "window_id": macWindowID, "element_token": macToken}, []string{"pid", "key"}},
	"type_text":    {macKeyDescriptions["type_text"] + macKeyRouting + macInputResult, map[string]any{"pid": macPID, "text": macString, "window_id": macWindowID, "element_token": macToken, "role": macRole, "name": macLabel, "nth": macNth}, []string{"pid", "text"}},
	"set_value":    {"Set an element's value directly by element_token from the latest get_window_state read, or by role and name (works on AXSlider, AXTextField, AXCheckBox, etc.)." + macInputResult, map[string]any{"pid": macPID, "window_id": macWindowID, "element_token": macToken, "value": map[string]any{"description": "Value to set (string, number, or boolean)."}, "role": macRole, "name": macLabel, "nth": macNth}, []string{"pid", "value"}},
	"scroll":       {"Scroll a window, or the element element_token, by amount lines in direction." + macInputResult, map[string]any{"pid": macPID, "window_id": macWindowID, "element_token": macToken, "role": macRole, "name": macLabel, "nth": macNth, "direction": map[string]any{"type": "string", "enum": []string{"up", "down", "left", "right"}}, "amount": map[string]any{"type": "integer"}}, []string{"pid", "direction"}},
	"invoke_menu":  {"Invoke a native application menu item by exact path, such as [\"File\", \"Save As...\"] or [\"Edit\", \"Find\", \"Find and Replace...\"]. Omit window_id to use the app's focused window." + macInputResult, map[string]any{"pid": macPID, "window_id": macWindowID, "path": map[string]any{"type": "array", "items": macString, "minItems": 1, "maxItems": 16, "description": "Menu labels from top-level menu to target item."}}, []string{"pid", "path"}},
	"get_window_state": {macWindowStateDescription, map[string]any{
		"pid": macPID, "window_id": macWindowID, "since": map[string]any{"type": "string", "description": "\"latest\" returns only what changed since your last read of this window."},
		"query": macString, "max_depth": map[string]any{"type": "integer"}, "max_elements": map[string]any{"type": "integer"},
		"timeout_ms": map[string]any{"type": "integer"}, "include_screenshot": map[string]any{"type": "boolean"},
	}, []string{"pid"}},
}

// macWindowStateDescription replaces Cua's, whose reads include a screenshot
// by default; on macOS the Computer reads text unless pixels are asked for.
const macWindowStateDescription = "Read a window as text: its accessibility tree as Markdown rows. Row [N] is addressed by element_token \"<snapshot_id>:N\", with snapshot_id from the response header. A read walks at most 500 nodes; narrow it with query (a case-insensitive substring) or raise max_elements. since:\"latest\" returns only what changed since your last read of this window, with a new snapshot_id. Without window_id, reads the app's focused window, including a sheet or panel that an input just opened. A Save or Open sheet shows its controls with max_depth:3; a deeper read also walks its file list and can run out of time. Each read replaces the window's snapshot and stales the old tokens. No screenshot is included; pass include_screenshot:true to see pixels, for example when the tree does not show what you need. A window without a readable tree is returned as a screenshot."

// macKeyRouting describes how the Computer delivers macOS keys.
const macKeyRouting = " The input goes to the focused field of the app with this pid, as a person's keys do: a sheet, panel or rename field that has focus receives it. Pass only pid to follow the app's focus; also pass window_id to require that this window holds the focus. The Computer first brings the app to the front and leaves it there; if the user has since brought another app forward, nothing is sent."

// macInputResult describes the readback for explicitly targeted input.
const macInputResult = " With pid and window_id, the result includes the changed window state and fresh element tokens. Without a window_id, read the focused window when you need the effect."

// cuaQuietEnvironment keeps the pinned driver offline: no telemetry and no
// update check. Computer upgrades replace it with a reviewed release.
var cuaQuietEnvironment = []string{"CUA_TELEMETRY_ENABLED=false", "CUA_DRIVER_RS_UPDATE_CHECK=0"}

// cuaServiceEnvironment also stops the macOS service from waiting up to a
// second after each action for a window to change. As in Codex, the Agent
// reads the window itself after its inputs, so that wait only delayed each
// click and key by 0.3–0.4 seconds.
var cuaServiceEnvironment = append([]string{"CUA_DRIVER_WINDOW_CHANGE_TIMEOUT_MS=0"}, cuaQuietEnvironment...)

type cuaStructuredError struct {
	Code string `json:"code"`
}

func (e *cuaStructuredError) UnmarshalJSON(data []byte) error {
	var obj struct {
		Code string `json:"code"`
	}
	if json.Unmarshal(data, &obj) == nil {
		e.Code = obj.Code
	}
	return nil
}

type cuaExactWindowEffect struct {
	Verified                bool `json:"verified"`
	Focused                 bool `json:"focused"`
	FrontInProcessOnDisplay bool `json:"front_in_process_on_display"`
	FrontmostOrdinary       bool `json:"frontmost_ordinary"`
	TargetVisibleOrdinary   bool `json:"target_visible_ordinary"`
}

type cuaBringToFrontObserved struct {
	FrontProcessMatches   *bool    `json:"front_process_matches_target"`
	FocusedWindowID       *float64 `json:"focused_window_id"`
	ProcessFrontOnDisplay *float64 `json:"process_front_window_on_display"`
}

type cuaResult struct {
	IsError    bool `json:"isError"`
	Structured struct {
		Session           string                   `json:"session"`
		Active            *bool                    `json:"active"`
		Code              string                   `json:"code"`
		Error             cuaStructuredError       `json:"error"`
		Effect            string                   `json:"effect"`
		Detail            string                   `json:"detail"`
		Degraded          string                   `json:"degraded_reason"`
		Tool              string                   `json:"tool"`
		Accessibility     bool                     `json:"accessibility"`
		ScreenRecording   bool                     `json:"screen_recording"`
		UIA               bool                     `json:"uia"`
		RequestAccepted   bool                     `json:"request_accepted"`
		ProcessActivated  bool                     `json:"process_activated"`
		ExactWindowEffect *cuaExactWindowEffect    `json:"exact_window_effect"`
		Observed          *cuaBringToFrontObserved `json:"observed"`
		Source            struct {
			Attribution string `json:"attribution"`
			Embedded    bool   `json:"embedded"`
		} `json:"source"`
	} `json:"structuredContent"`
}

func cuaPermissionsGranted(permission cuaResult, embedded bool) bool {
	if runtime.GOOS == "windows" {
		return !permission.IsError && permission.Structured.UIA
	}
	if permission.IsError || !permission.Structured.Accessibility || !permission.Structured.ScreenRecording {
		return false
	}
	if embedded {
		return permission.Structured.Source.Attribution == "host" && permission.Structured.Source.Embedded
	}
	return permission.Structured.Source.Attribution == "driver-daemon"
}

func (c *cuaSession) permissions(ctx context.Context) (json.RawMessage, error) {
	// Windows has no permission prompt, and Cua rejects the argument there.
	arguments := map[string]bool{"prompt": false}
	if runtime.GOOS == "windows" {
		arguments = map[string]bool{}
	}
	return c.client.request(ctx, "tools/call", map[string]any{"name": checkPermissionsTool, "arguments": arguments})
}

func (c *cuaSession) call(ctx context.Context, name string, args json.RawMessage) (output json.RawMessage, callErr error) {
	if c.op != nil && c.op.pauseGate != nil {
		if ctx.Value(cuaInternalInput{}) != nil {
			// Inside a run_actions batch already holding desktopLane and
			// batchReceipt: never block on pauseGate while locks/journal slots
			// are held. Abort remaining unsent steps with errNotSent so locks
			// release immediately and pre-pause tokens are never dispatched.
			if c.op.pauseGate.IsPaused() || c.op.pauseGate.Revision() != c.lastPauseRev.Load() {
				c.invalidateSnapshotsAfterPause()
				return nil, fmt.Errorf("COMPUTER_STALE_SNAPSHOT: paused by user during batch; observe again: %w", errNotSent)
			}
		} else {
			_, resumed, waitErr := c.op.pauseGate.Wait(ctx)
			if waitErr != nil {
				return nil, waitErr
			}
			rev := c.op.pauseGate.Revision()
			prevRev := c.lastPauseRev.Swap(rev)
			if resumed || rev != prevRev {
				c.invalidateSnapshotsAfterPause()
			}
		}
	}
	ctx, release, err := c.op.manager.holdLane(ctx, desktopLane)
	if err != nil {
		return nil, err
	}
	defer release()
	if c.needsFocus(ctx, name, args) {
		var releaseFocus func()
		if ctx, releaseFocus, err = c.op.manager.holdFocusedInput(ctx); err != nil {
			return nil, err
		}
		defer releaseFocus()
	}
	c.mu.Lock()
	pending := c.unknown != nil
	c.mu.Unlock()
	// Another call may have retired this session while this one waited for
	// the screen; a pending unknown action settles once the driver is gone.
	if c.retired() || pending && c.driverStopped() {
		return nil, errDriverGone
	}
	switch name {
	case checkPermissionsTool:
		return c.checkPermissionsCall(ctx)
	case "run_actions":
		return c.runActions(ctx, args)
	case "report_blocker":
		if runtime.GOOS == "darwin" || runtime.GOOS == "windows" {
			return c.reportBlocker(args)
		}
	case "open_url":
		if runtime.GOOS == "windows" {
			return c.callWindowsOpenURL(ctx, args)
		}
	case "get_desktop_state":
		if runtime.GOOS == "darwin" {
			return nil, fmt.Errorf("COMPUTER_POLICY_DENIED: whole-desktop capture is disabled on macOS; read one approved window with get_window_state instead: %w", errNotSent)
		}
	}
	arguments, err := cuaCallArguments(args)
	if err != nil {
		return nil, err
	}
	if name == "get_window_state" {
		if waitPoll, _ := arguments["wait_poll"].(bool); waitPoll {
			ctx = context.WithValue(ctx, cuaWaitPollKey{}, true)
		}
		delete(arguments, "wait_poll")
	}
	if name == "hotkey" || name == "press_key" || name == "type_text" {
		if attachedSheet, _ := arguments["attached_sheet"].(bool); attachedSheet {
			ctx = context.WithValue(ctx, cuaAttachedSheetKey{}, true)
		}
	}
	delete(arguments, "attached_sheet")
	if name == "type_text" {
		if pasteMode, _ := arguments["paste"].(bool); pasteMode {
			ctx = context.WithValue(ctx, cuaPasteModeKey{}, true)
		}
	}
	delete(arguments, "paste")
	if runtime.GOOS == "darwin" && arguments["scope"] == "desktop" && windowPointerTools[name] {
		return nil, fmt.Errorf("COMPUTER_POLICY_DENIED: whole-desktop pointer input is disabled on macOS; target one approved window with pid and window_id instead: %w", errNotSent)
	}
	visual := ""
	if value, ok := arguments["visual"]; ok {
		visual, _ = value.(string)
		if name != "click" || ctx.Value(cuaInternalInput{}) != nil || !validVisualWindow(arguments, visual) {
			return nil, fmt.Errorf("visual requires a single click with pid, window_id and mode always or if_changed: %w", errNotSent)
		}
		delete(arguments, "visual")
	}
	if runtime.GOOS == "windows" {
		if err := windowsInputRefusal(name, arguments, func() bool { return c.chromiumTarget(arguments) }); err != nil {
			return nil, err
		}
		normalizeWindowsKeyArgs(name, arguments)
	}
	if runtime.GOOS != "darwin" && name == "invoke_menu" {
		return nil, fmt.Errorf("COMPUTER_INPUT_NOT_SENT: invoke_menu is only supported on macOS: %w", errNotSent)
	}
	namedWindow := arguments["window_id"] != nil
	if inputTools[name] && ctx.Value(cuaInternalInput{}) == nil {
		if err := c.checkWindowToken(arguments); err != nil {
			return nil, err
		}
	}
	if name == "launch_app" {
		// Refused before the launch takes the browser, the pace or the journal.
		if err := checkAgentBrowserLaunchArgs(arguments); err != nil {
			return nil, err
		}
	}
	// A key or app-wide menu command to the user's Chrome reaches the window
	// that has the keyboard, whichever window it names, so it is refused before
	// anything is taken.
	if name == "hotkey" || name == "type_text" || name == "press_key" || name == "invoke_menu" {
		if err := c.userChromeKeys(ctx, arguments); err != nil {
			return nil, err
		}
	}
	agentChrome, err := c.claimAgentChromeInput(ctx, name, arguments)
	if err != nil {
		return nil, err
	}
	// A Skill script names its window in args, which the script takes in. A
	// script that names none is taken to drive the window this task opened in
	// the Computer's own browser, if any. Only a script that goes to that
	// browser is paced; any script takes its lease.
	scriptTarget, _ := arguments["args"].(map[string]any)
	var resolvedScriptTarget *permission.Desktop
	if name == "run_script" && c.op != nil {
		resolvedScriptTarget = c.op.resolveAppTarget(ctx, "run_script", args)
	}
	resolvedAntiBot := resolvedScriptTarget != nil && resolvedScriptTarget.DenyReason == "" && strings.EqualFold(resolvedScriptTarget.BundleID, IsolatedAntiBotBrowserBundleID)
	resolvedOtherApp := resolvedScriptTarget != nil && resolvedScriptTarget.BundleID != "" && !strings.EqualFold(resolvedScriptTarget.BundleID, IsolatedAntiBotBrowserBundleID)
	hasExplicitScriptTarget := resolvedOtherApp || (scriptTarget != nil &&
		(scriptTarget["pid"] != nil || scriptTarget["window_id"] != nil || scriptTarget["windowId"] != nil ||
			scriptTarget["bundle_id"] != nil || scriptTarget["bundleId"] != nil || scriptTarget["app"] != nil))
	if name == "run_script" && agentChrome && !hasExplicitScriptTarget {
		scriptTarget = c.agentChromeTarget()
	}
	ownScript := false
	if name == "run_script" {
		if agentChrome && scriptTarget != nil {
			scriptWid := scriptTarget["window_id"]
			if scriptWid == nil {
				scriptWid = scriptTarget["windowId"]
			}
			if ownScript, err = c.isAgentChrome(ctx, scriptTarget["pid"], scriptWid); err != nil {
				return nil, err
			}
		}
		if !ownScript && resolvedAntiBot {
			ownScript = true
		}
	}
	paced := agentChrome && (inputTools[name] || ownScript)
	scriptInputs := 0
	if paced {
		// A script reserves nothing: its own pause runs inside it, and its
		// inputs are counted from its call log once it ends.
		reserve := 1
		if name == "run_script" {
			reserve = 0
		}
		left, err := c.paceAgentChrome(ctx, reserve)
		if err != nil {
			return nil, err
		}
		if reserve > 0 {
			defer c.op.finishAgentChromeInput()
		}
		scriptInputs = min(agentChromeScriptInputs, left)
	}
	// target is the window an input goes to; a script names its own.
	target := arguments
	if name == "run_script" && scriptTarget != nil {
		target = scriptTarget
	}
	if paced && runtime.GOOS == "darwin" {
		if err := c.checkAgentChromeTabs(ctx, target["pid"], target["window_id"]); err != nil {
			return nil, err
		}
	}
	if name == "run_script" {
		// A script's body may reach any app, so its guard checks every key
		// against the user's Chrome, whatever window args names.
		chrome, err := userChromePID(ctx)
		if err != nil {
			return nil, err
		}
		if err := scriptArguments(ctx, arguments, c.reviewScope(), scriptInputs, chrome, c.op.buildScriptAppAllowlistWithOptions(ctx, args, ownScript)); err != nil {
			return nil, err
		}
	}
	batch, inBatch := ctx.Value(cuaInternalInput{}).(cuaBatchContext)
	if !inBatch || !batch.checked {
		if err := c.checkDesktop(); err != nil {
			return nil, err
		}
	}
	// Only a call that passed every refusal above may un-minimize a window.
	if runtime.GOOS == "windows" {
		pid, window := c.targetWindow(arguments)
		if err := windowsRestore(name, pid, window, restoreMinimizedWindow); err != nil {
			return nil, err
		}
	}
	// timing splits one call into its phases, so a slow input names its cause.
	started := time.Now()
	var focusMs, driverMs, rereadMs, finishMs int64
	defer func() {
		slog.Info("cua.call.timing",
			"tool", name,
			"pid", arguments["pid"],
			"window_id", arguments["window_id"],
			"since", arguments["since"] != nil,
			"focus_ms", focusMs,
			"driver_ms", driverMs,
			"reread_ms", rereadMs,
			"finish_ms", finishMs,
			"total_ms", time.Since(started).Milliseconds(),
			"failed", callErr != nil,
		)
	}()
	// Only the retained original transport can drain an older cancelled call.
	// This never constructs a new client to clear an unknown prior action.
	c.op.manager.retryCleanup()
	id := actionIdentity{AgentID: c.op.spec.AgentID, OperationID: c.op.identity.OperationID, Session: c.label, Background: !holdsFocus(ctx)}
	var receipt *actionReceipt
	if inBatch && batch.journaled {
		// Parent runActions already holds a durable batch actionReceipt.
	} else if cuaReadTools[name] {
		receipt, err = c.op.manager.journal.beginRead(ctx, id)
	} else {
		receipt, err = c.op.manager.journal.begin(ctx, id)
		if err == nil {
			if pidVal, ok := asFloat64(arguments["pid"]); ok && pidVal > 0 {
				c.invalidateModalPanels(int(pidVal))
			} else {
				c.invalidateModalPanels(0)
			}
		}
	}
	if err != nil {
		return nil, err
	}
	confirmed := true
	defer func() {
		if !cuaReadTools[name] && !(inBatch && batch.journaled) {
			// Re-stamp post-write cooldown on every exit path (including
			// launchApp and focusApp early returns) so async sheets animating
			// after a slow write cannot be masked by a cached modalPanels read.
			if pidVal, ok := asFloat64(arguments["pid"]); ok && pidVal > 0 {
				c.invalidateModalPanels(int(pidVal))
			} else {
				c.invalidateModalPanels(0)
			}
		}
		// Reset cached permission state if a driver reply or error reports
		// revoked OS permissions so the next call re-runs check_permissions.
		if isPermissionDeniedDriverReply(output) || (callErr != nil && strings.Contains(strings.ToLower(callErr.Error()), "permission")) {
			c.mu.Lock()
			c.permitted = false
			c.permittedAt = time.Time{}
			c.mu.Unlock()
		}
		// Cancelling or timing out a read-only call never mutates desktop state,
		// so it must not leave an unknown-action blocker or poison Operation
		// cleanup (while unexpected transport EOF still trips the safety fence).
		if cuaReadTools[name] && (errors.Is(callErr, context.Canceled) || errors.Is(callErr, context.DeadlineExceeded)) {
			confirmed = true
		}
		if callErr != nil && c.driverStopped() {
			// A stopped service runs no action, so the outcome is final.
			confirmed, callErr = true, errDriverStopped
		}
		if !confirmed {
			if inBatch && batch.journaled {
				if batch.unknown != nil {
					*batch.unknown = true
				}
			} else {
				c.mu.Lock()
				c.unknown = receipt
				c.mu.Unlock()
				c.op.markUnknown()
			}
		}
		if receipt != nil {
			if err := receipt.finish(confirmed); err != nil {
				c.mu.Lock()
				c.unknown = receipt
				c.mu.Unlock()
				c.op.markUnknown()
				callErr = errors.Join(callErr, mcpproxy.ErrCleanupUnconfirmed, err)
			}
		}
	}()
	if !inBatch || !batch.checked {
		if err := c.requirePermissions(ctx); err != nil {
			return nil, err
		}
	}
	// Only a script to the Computer's own browser wakes it first.
	wake := scriptTarget
	if !ownScript {
		wake = nil
	}
	appKeys, textRead, err := c.prepareInput(ctx, name, arguments, agentChrome, wake)
	if err != nil {
		return nil, err
	}
	if !appKeys && !agentChrome && arguments["window_id"] != nil {
		namedWindow = true
	}
	label, err := c.startInputSessions(ctx, name, arguments, appKeys)
	if err != nil {
		confirmed = !errors.Is(err, errOutcomeUnknown) && !errors.Is(err, errUnconfirmedSession)
		return nil, err
	}
	arguments["session"] = label
	if !cuaReadTools[name] {
		c.mu.Lock()
		c.mutated = true
		c.mu.Unlock()
	}
	if runtime.GOOS == "darwin" && (name == "invoke_menu" || name == "bring_to_front") && arguments["window_id"] == nil && arguments["pid"] != nil {
		if wid, ok := c.resolveWindowID(ctx, arguments["pid"], name == "bring_to_front"); ok {
			arguments["window_id"] = wid
			if name == "invoke_menu" {
				namedWindow = true
			}
		}
		ctx = context.WithValue(ctx, cuaWindowResolved{}, true)
	}
	if runtime.GOOS == "darwin" && name == "get_window_state" && arguments["pid"] != nil {
		c.maybeEnableElectronAX(ctx, arguments["pid"])
	}
	owner, picked, pickConfirmed, err := c.pickFocusedWindow(ctx, name, arguments)
	if err != nil {
		confirmed = pickConfirmed
		return nil, err
	}
	if runtime.GOOS == "darwin" {
		if inBatch && batch.checked && batch.trackedPID != nil && batch.trackedWID != nil {
			stepPID, stepWID := settlerWindowTarget(arguments)
			if stepPID == 0 || stepWID == 0 || stepPID != *batch.trackedPID || stepWID != *batch.trackedWID {
				c.trackActiveWindow(ctx, arguments)
				if stepPID > 0 && stepWID > 0 {
					*batch.trackedPID, *batch.trackedWID = stepPID, stepWID
				}
			}
		} else {
			c.trackActiveWindow(ctx, arguments)
		}
	}
	if name == "launch_app" && runtime.GOOS == "darwin" {
		if c.snapshots != nil {
			c.snapshots.sent(name)
		}
		result, err := c.launchApp(ctx, arguments)
		confirmed = !errors.Is(err, errOutcomeUnknown)
		return result, err
	}
	if name == "launch_app" && runtime.GOOS == "windows" {
		if own, _ := arguments["agent_browser"].(bool); own {
			selector, _ := arguments["bundle_id"].(string)
			if selector == "" {
				selector, _ = arguments["name"].(string)
			}
			rawURLs, _ := arguments["urls"].([]any)
			var addresses []string
			for _, item := range rawURLs {
				u, ok := item.(string)
				if !ok || strings.TrimSpace(u) == "" || strings.HasPrefix(u, "-") {
					return nil, fmt.Errorf("launch_app urls must be http:// or https:// URLs: %w", errNotSent)
				}
				addresses = append(addresses, strings.TrimSpace(u))
			}
			result, err := c.launchWindowsAgentBrowserOpts(ctx, selector, addresses, allowDeepLinkArg(arguments))
			confirmed = !errors.Is(err, errOutcomeUnknown)
			return result, err
		}
		rawURLs, _ := arguments["urls"].([]any)
		var addresses []string
		for _, item := range rawURLs {
			if u, ok := item.(string); ok {
				addresses = append(addresses, u)
			}
		}
		if err := c.op.refuseOtherBrowserOnChromeSite(addresses); err != nil {
			return nil, err
		}
	}
	var result json.RawMessage
	var activatedForeground bool
	var extraFocusMs int64
	bgAXHandled := false
	if runtime.GOOS == "darwin" && appKeys && name == "type_text" && !agentChrome && !foregroundInput(name, arguments) {
		bgResult, handled, bgErr := c.tryMacBackgroundAXType(ctx, arguments)
		if bgErr != nil {
			confirmed = !errors.Is(bgErr, errOutcomeUnknown)
			return nil, bgErr
		}
		if handled {
			result = bgResult
			bgAXHandled = true
		}
	}
	if !bgAXHandled && (appKeys || runtime.GOOS == "darwin" && foregroundInput(name, arguments)) {
		focusStarted := time.Now()
		targetPanel, err := c.focusAppWithPanel(ctx, name, arguments)
		focusMs = time.Since(focusStarted).Milliseconds()
		if err != nil {
			confirmed = !errors.Is(err, errOutcomeUnknown)
			return nil, err
		}
		ctx = context.WithValue(ctx, cuaTargetPanelKey{}, targetPanel)
	}
	prevFrontPID := 0
	if !bgAXHandled && runtime.GOOS == "darwin" && inputTools[name] && !appKeys && !foregroundInput(name, arguments) && (!inBatch || !batch.focusManaged) {
		if front, frontErr := frontmostPID(ctx); frontErr == nil && front > 0 {
			prevFrontPID = front
		}
	}
	if c.snapshots != nil {
		// The Computer's own reads since the Agent's read, such as the tab
		// check, replaced the snapshot the Agent's token names.
		c.snapshots.remap(arguments)
	}
	token, _ := arguments["element_token"].(string)
	pagePress := agentChrome && name == "click" && c.snapshots != nil && c.snapshots.unpressable(token)
	driverStarted := time.Now()
	if inBatch && batch.dispatched != nil {
		*batch.dispatched = true
	}
	if !bgAXHandled && runtime.GOOS == "darwin" && !appKeys && name == "click" && !agentChrome && !foregroundInput(name, arguments) {
		pressRes, pressHandled, pressErr := c.tryMacBackgroundAXPress(ctx, arguments)
		if pressErr != nil {
			confirmed = !errors.Is(pressErr, errOutcomeUnknown)
			return nil, pressErr
		}
		if pressHandled {
			result = pressRes
			bgAXHandled = true
		}
	}
	if !bgAXHandled {
		result, activatedForeground, extraFocusMs, err = c.sendInputDetailed(ctx, name, arguments, appKeys, agentChrome)
	}
	focusMs += extraFocusMs
	if inBatch && activatedForeground && batch.escalated != nil {
		*batch.escalated = true
	}
	if err == nil && prevFrontPID > 0 && !activatedForeground && !foregroundInput(name, arguments) {
		if targetPID, ok := asFloat64(arguments["pid"]); ok && targetPID > 0 {
			c.restoreFocusIfStolen(ctx, prevFrontPID, int(targetPID))
		}
	}
	if err == nil && pagePress && !failed(result) {
		// Chrome clicks a page element on a press even where the element
		// lists no press, as the sort menu of a review list did; the Agent
		// took Cua's warning as a miss and clicked by x,y, which missed.
		result = withNote(result, "In the Computer's own browser, a press goes to the element as a person's click would, even where its row lists no press. Check its effect in the next read; repeat it by x,y only if that read shows no effect.")
	}
	var scriptReads []windowRead
	if err == nil && name == "run_script" {
		result, scriptReads = scriptResultReads(result)
	}
	if c.snapshots != nil {
		if !(err == nil && name == "set_value" && isIdempotentSetValueResult(result)) {
			c.snapshots.sent(name)
		}
		// The script's reads after its last input come after the fence, so
		// their tokens carry over the Computer's reads before the next call.
		for _, read := range scriptReads {
			c.snapshots.record(read)
		}
	}
	driverMs = time.Since(driverStarted).Milliseconds()
	if err == nil && runtime.GOOS == "windows" && inputTools[name] {
		result = windowsRefusedResult(name, result)
	}
	if err == nil {
		result = c.annotateInputResult(name, result)
	}
	rereadStarted := time.Now()
	result, err = c.rereadWindow(ctx, name, arguments, result, err, owner, picked, textRead)
	rereadMs = time.Since(rereadStarted).Milliseconds()
	confirmed = !errors.Is(err, errOutcomeUnknown) && !errors.Is(err, errUnconfirmedSession)
	if paced && name == "run_script" && err == nil {
		c.countScriptInputs(result)
	}
	// A script that throws has still sent the inputs before the throw. One
	// that sent none changed no tab, and a read of the strip after it would
	// stale the tokens its queries returned, which the Daemon keeps no rows of.
	sentNone := false
	if name == "run_script" {
		sent, known := scriptInputsSent(result)
		sentNone = known && sent == 0
	}
	if paced && runtime.GOOS == "darwin" && (err == nil || name == "run_script") && !sentNone {
		note, bwSignal, bwHint := c.recordAgentChromeTabs(ctx, target["pid"], target["window_id"], len(scriptReads) > 0)
		if note != "" && result != nil {
			result = withNote(result, note)
		}
		if bwSignal != nil && result != nil {
			result = attachBotWallResult(result, bwSignal, bwHint)
		}
	}
	// A driver reply ends the journal entry even when it cannot confirm the
	// effect. The public unknown receipt blocks writes only in this Operation.
	if err == nil && runtime.GOOS == "darwin" {
		switch name {
		case "click":
			err = editorFocusError(result)
		case "run_script":
			err = scriptInputError(result)
		}
	}
	finishStarted := time.Now()
	result, err = c.finishInput(ctx, name, arguments, appKeys, namedWindow, visual, result, err)
	finishMs = time.Since(finishStarted).Milliseconds()
	if err == nil && prevFrontPID > 0 && !appKeys && !activatedForeground && !foregroundInput(name, arguments) && !inBatch {
		// Re-check after finishInput's post-action settle/readback window so
		// delayed self-activation (e.g. wxWidgets dialogs/dropdowns popping up
		// 150-300 ms after a background click) is silently pushed back too.
		if targetPID, ok := asFloat64(arguments["pid"]); ok && targetPID > 0 {
			c.restoreFocusIfStolen(ctx, prevFrontPID, int(targetPID))
		}
	}
	return result, err
}

func isPermissionDeniedDriverReply(result json.RawMessage) bool {
	if len(result) == 0 {
		return false
	}
	var reply cuaResult
	if json.Unmarshal(result, &reply) != nil {
		return false
	}
	for _, field := range []string{reply.Structured.Code, reply.Structured.Error.Code, reply.Structured.Degraded} {
		low := strings.ToLower(strings.TrimSpace(field))
		if low != "" && (strings.Contains(low, "permission") || strings.Contains(low, "accessibility") || strings.Contains(low, "screen_recording")) {
			return true
		}
	}
	return false
}

// cuaReadTools send no input.
var cuaReadTools = map[string]bool{"list_windows": true, "get_window_state": true, "get_desktop_state": true, "get_screen_size": true, "get_cursor_position": true, checkPermissionsTool: true, "report_blocker": true}

// backgroundTools are the macOS inputs Cua delivers to the target app in the
// background, without the front window or the clipboard. A double-click and
// invoke_menu are excluded: double_click may fall back to foreground on Finder
// rows, and invoke_menu may activate or retry in foreground when macOS disables
// a menu item in the background.
var backgroundTools = map[string]bool{"click": true, "right_click": true, "scroll": true}

// needsFocus reports a call that must not run beside browser calls; see
// focusGate. Only reads and a macOS background input to a known app other
// than a Chromium browser run beside them. Keys and text may go to the
// front app or through the clipboard, and a script or a batch may send
// anything. Chrome is left out because its window may be a Playwright
// browser's, whose page a background click would meet mid-action.
func (c *cuaSession) needsFocus(ctx context.Context, name string, args json.RawMessage) bool {
	switch {
	case cuaReadTools[name]:
		return false
	case runtime.GOOS != "darwin" || !backgroundTools[name]:
		return true
	}
	var arguments map[string]any
	if json.Unmarshal(args, &arguments) != nil {
		return true
	}
	if modifiers, _ := arguments["modifier"].([]any); len(modifiers) > 0 || foregroundInput(name, arguments) {
		return true
	}
	if c.isWindowOtherSpace(arguments["window_id"]) {
		// Windows open on another macOS Space refuse background input until
		// their Space is brought active via focusApp.
		return true
	}
	if name == "click" && arguments["x"] != nil && c.isWindowAXUnresolved(arguments["window_id"]) {
		// On-screen windows with unresolved AX surfaces refuse background pixel
		// clicks and may upgrade to foreground delivery in sendInputDetailed.
		return true
	}
	pid, _ := arguments["pid"].(float64)
	if token, ok := arguments["element_token"].(string); ok {
		if name == "click" && (c.isMenuBarToken(token) || c.isOverlayEditableToken(token)) {
			// Menu bar items and floating inline editors (such as Finder's
			// ShrinkToFit Text Field) sit outside the window bounds and may
			// upgrade to foreground delivery in sendInput.
			return true
		}
		if key, _, found := c.op.reads.row(token); found {
			if c.isWindowOtherSpace(float64(key.window)) {
				return true
			}
			if pid == 0 {
				pid = float64(key.pid)
			}
		}
	}
	return pid <= 0 || c.op.manager.chromiumProcess(ctx, int(pid))
}

// callWindowsOpenURL journals Windows open_url so it cannot run while an
// earlier desktop action has an unconfirmed cleanup receipt.
func (c *cuaSession) callWindowsOpenURL(ctx context.Context, args json.RawMessage) (output json.RawMessage, callErr error) {
	if c.op != nil && c.op.manager != nil {
		c.op.manager.retryCleanup()
		if c.op.manager.journal != nil {
			receipt, err := c.op.manager.journal.begin(ctx, actionIdentity{AgentID: c.op.spec.AgentID, OperationID: c.op.identity.OperationID, Session: c.label, Background: !holdsFocus(ctx)})
			if err != nil {
				return nil, err
			}
			confirmed := true
			defer func() {
				if !confirmed {
					c.mu.Lock()
					c.unknown = receipt
					c.mu.Unlock()
					c.op.markUnknown()
				}
				if err := receipt.finish(confirmed); err != nil {
					c.mu.Lock()
					c.unknown = receipt
					c.mu.Unlock()
					c.op.markUnknown()
					callErr = errors.Join(callErr, mcpproxy.ErrCleanupUnconfirmed, err)
				}
			}()
			output, callErr = c.openWindowsURL(args)
			confirmed = !errors.Is(callErr, errOutcomeUnknown)
			return output, callErr
		}
	}
	return c.openWindowsURL(args)
}

// checkPermissionsCall answers check_permissions, which sends no input.
func (c *cuaSession) checkPermissionsCall(ctx context.Context) (json.RawMessage, error) {
	result, err := c.permissions(ctx)
	if err != nil {
		if c.driverStopped() {
			return nil, errDriverStopped
		}
		return nil, err
	}
	var perm cuaResult
	granted := json.Unmarshal(result, &perm) == nil && cuaPermissionsGranted(perm, c.op.manager.options.CuaEmbedded)
	c.mu.Lock()
	if granted && (runtime.GOOS == "windows" || runtime.GOOS == "darwin") {
		c.permitted = true
		c.permittedAt = time.Now()
	} else {
		c.permitted = false
		c.permittedAt = time.Time{}
	}
	c.mu.Unlock()
	if c.op.manager.journal.blocked() {
		return nil, errors.New("COMPUTER_ACTION_UNKNOWN: an earlier action has no verified cleanup receipt; restart alone does not authorize new input")
	}
	return result, nil
}

// cuaCallArguments decodes an Agent's Cua arguments and refuses the fields the
// Computer owns.
func cuaCallArguments(args json.RawMessage) (map[string]any, error) {
	var arguments map[string]any
	if json.Unmarshal(args, &arguments) != nil || arguments == nil {
		return nil, errors.New("invalid Cua arguments")
	}
	if _, exists := arguments["session"]; exists {
		return nil, errors.New("Cua session is owned by the Operation")
	}
	for _, key := range []string{"window_id", "pid"} {
		if value, ok := arguments[key]; ok && value == nil {
			// A null id means none, as an absent one does.
			delete(arguments, key)
		}
	}
	for name := range arguments {
		if strings.HasPrefix(name, "_") {
			return nil, errors.New("Cua transport metadata is owned by the Computer")
		}
	}
	return arguments, nil
}

// claimAgentChromeInput reports whether the call reaches the Computer's own
// Chrome and, if so, claims it for this Operation.
func (c *cuaSession) claimAgentChromeInput(ctx context.Context, name string, arguments map[string]any) (bool, error) {
	// The Computer's own browser takes input and window changes from one
	// Operation at a time. A script may reach any app from its body, and an
	// input without a pid may reach it by its element_token alone, so both
	// take the lease while that Chrome runs.
	agentChrome := false
	leased := inputTools[name] || windowTools[name]
	if _, pid := arguments["pid"]; runtime.GOOS == "darwin" && (name == "run_script" || leased && !pid) {
		own, err := c.agentChromeRunning(ctx)
		if err != nil {
			return false, err
		}
		agentChrome = own > 0
	} else if leased {
		var err error
		if agentChrome, err = c.isAgentChrome(ctx, arguments["pid"], arguments["window_id"]); err != nil {
			return false, err
		}
	}
	if agentChrome {
		if err := c.claimAgentChrome(); err != nil {
			return false, err
		}
	}
	if modifiers, _ := arguments["modifier"].([]any); agentChrome && len(modifiers) > 0 && arguments["delivery_mode"] != "foreground" {
		return false, fmt.Errorf("COMPUTER_INPUT_NOT_SENT: a click with modifier keys needs the window in front, and the Computer's own browser is never brought forward for it; click the link without modifier keys instead: %w", errNotSent)
	}
	return agentChrome, nil
}

// prepareInput resolves the call's target and defaults before any session
// starts. appKeys reports macOS keys that go to the app's focused field, and
// textRead a macOS window read the Computer turned into text.
func (c *cuaSession) prepareInput(ctx context.Context, name string, arguments map[string]any, agentChrome bool, scriptTarget map[string]any) (appKeys, textRead bool, err error) {
	modifiedClick(name, arguments)
	if name == "set_value" {
		switch v := arguments["value"].(type) {
		case float64:
			if !math.IsNaN(v) && !math.IsInf(v, 0) {
				arguments["value"] = strconv.FormatFloat(v, 'f', -1, 64)
			}
		case json.Number:
			arguments["value"] = v.String()
		case bool:
			arguments["value"] = strconv.FormatBool(v)
		}
	}
	if name == "run_script" && agentChrome && scriptTarget != nil {
		if err := c.startSession(ctx, "auto"); err != nil {
			return false, false, err
		}
		if err := c.wakeAgentChrome(ctx, scriptTarget["pid"], scriptTarget["window_id"]); err != nil {
			return false, false, err
		}
	}
	if (runtime.GOOS == "darwin" || runtime.GOOS == "windows") && located(name, arguments) {
		arguments["session"] = c.label
		if err := c.startSession(ctx, "auto"); err != nil {
			return false, false, err
		}
		if err := c.locate(ctx, name, arguments); err != nil {
			return false, false, err
		}
		delete(arguments, "session")
	}
	// On macOS, keys without an element or point go to the front app's
	// focused field through Cua's desktop session, as a person's keys do.
	// The Computer's own browser is never brought forward: its keys go to its
	// window in the background, which works while it is hidden.
	appKeys = runtime.GOOS == "darwin" && keyboardInput(name, arguments)
	if appKeys && agentChrome {
		if err := c.agentChromeKeys(ctx, arguments); err != nil {
			return false, false, err
		}
		appKeys = false
	}
	if agentChrome && name == "type_text" && arguments["delay_ms"] == nil {
		arguments["delay_ms"] = agentChromeTypeDelay
	}
	if pid, ok := arguments["pid"].(float64); ok && (runtime.GOOS == "darwin" || runtime.GOOS == "windows") {
		if window, ok := arguments["window_id"].(float64); ok {
			c.mu.Lock()
			if c.named == nil {
				c.named = map[int]float64{}
			}
			c.named[int(pid)] = window
			c.mu.Unlock()
		}
	}
	// Like Codex's getAXState, macOS and Windows reads are text unless the
	// Agent asks for pixels. A window without a readable tree is read again
	// with them.
	if name == "get_window_state" {
		textRead = applyDefaultWindowStateArgs(runtime.GOOS, arguments)
		if runtime.GOOS == "darwin" && c.uiFeatures().SaveV2 &&
			arguments["include_accessibility_tree"] != false &&
			arguments["max_depth"] == nil && arguments["query"] == nil &&
			c.isSheetHost(arguments["pid"], arguments["window_id"]) {
			arguments["max_depth"] = float64(macSheetShallowDepth)
			arguments["timeout_ms"] = float64(macSheetShallowTimeoutMs)
			delete(arguments, "since")
		}
	}
	if runtime.GOOS == "darwin" && arguments["scope"] != "desktop" {
		c.notifyPiPActivity(name, arguments)
	}
	if (runtime.GOOS == "darwin" || runtime.GOOS == "windows") && arguments["scope"] != "desktop" {
		c.scalePointerArgs(name, arguments)
	}
	if appKeys {
		if _, ok := arguments["scope"]; ok {
			return false, false, fmt.Errorf("COMPUTER_TARGET_REQUIRED: on macOS, keys go to the app named by pid, not to the desktop: %w", errNotSent)
		}
		if _, ok := arguments["target"]; ok {
			return false, false, fmt.Errorf("COMPUTER_TARGET_REQUIRED: on macOS, name the app with pid and optionally window_id, not target: %w", errNotSent)
		}
	}
	return appKeys, textRead, nil
}

// startInputSessions starts the Cua sessions the call needs and returns the
// session label its driver call names.
func (c *cuaSession) startInputSessions(ctx context.Context, name string, arguments map[string]any, appKeys bool) (string, error) {
	label, scope := c.label, "auto"
	if desktopScoped(name, arguments) {
		label, scope = c.desktopLabel(), "desktop"
	}
	scopes := []string{scope}
	if appKeys {
		// Focusing the app reads and fronts windows in the window session;
		// keys to the app's focus go through the desktop session.
		scopes = []string{"auto", "desktop"}
		// The Computer chooses the delivery of keys without an element.
		delete(arguments, "delivery_mode")
	}
	for _, scope := range scopes {
		if err := c.startSession(ctx, scope); err != nil {
			return "", err
		}
	}
	return label, nil
}

// pickFocusedWindow names the app's focused window for a macOS read without
// window_id. owner is the app's recorded key window when the read picked
// another one, such as a Save panel, whose controls macOS lists under the
// window it belongs to; picked lists the app's windows when the Computer
// chose the window. confirmed reports whether a failure left no unknown
// outcome.
func (c *cuaSession) pickFocusedWindow(ctx context.Context, name string, arguments map[string]any) (owner any, picked []listedWindow, confirmed bool, err error) {
	if _, ok := arguments["window_id"]; ok || name != "get_window_state" || runtime.GOOS != "darwin" || arguments["pid"] == nil {
		return nil, nil, true, nil
	}
	// Like Codex's getAXState, a read without a window reads the app's
	// focused window, where its keys go.
	number, _ := arguments["pid"].(float64)
	c.mu.Lock()
	sent := c.input[int(number)]
	prevPanels := c.panelKnown[int(number)]
	c.mu.Unlock()
	if c.uiFeatures().SettleV2 {
		if !sent.IsZero() && c.settler.Remaining(int(number), 0) == 0 {
			if rem := time.Until(sent.Add(inputSettle)); rem > 0 {
				c.settler.DeferApp(int(number), rem)
			}
		}
		var earlyReady func(context.Context) bool
		if prevPanels != nil {
			earlyReady = func(pollCtx context.Context) bool {
				panels, panelErr := modalPanels(c.authorizeMacAX(pollCtx, int(number)), int(number))
				if panelErr != nil {
					return false
				}
				for _, panel := range panels {
					if !prevPanels[panel.WindowID] {
						return true
					}
				}
				return false
			}
		}
		if err := c.settler.Wait(ctx, int(number), 0, sleepContext, earlyReady); err != nil {
			return nil, nil, true, err
		}
	} else if wait := time.Until(sent.Add(inputSettle)); wait > 0 {
		if err := sleepContext(ctx, wait); err != nil {
			return nil, nil, true, err
		}
	}
	windows, top, err := c.focusedWindow(ctx, arguments["pid"])
	if err != nil {
		return nil, nil, !errors.Is(err, errOutcomeUnknown), err
	}
	if top == nil {
		return nil, nil, true, fmt.Errorf("COMPUTER_WINDOW_NOT_FOUND: the app with pid %v shows no window", arguments["pid"])
	}
	if runtime.GOOS == "darwin" && !sent.IsZero() && top.Layer == 0 {
		c.mu.Lock()
		prevPanels := c.panelKnown[int(number)]
		rec, hasRec := c.focus[int(number)]
		c.mu.Unlock()
		// Only surface a newly opened layer-3 floating panel when top is still
		// the recorded key window (not a newly opened layer-0 document/dialog).
		if prevPanels != nil && (!hasRec || rec.window == top.WindowID) {
			if panels, panelErr := modalPanels(c.authorizeMacAX(ctx, int(number)), int(number)); panelErr == nil {
				for _, panel := range panels {
					if !isListableMacFloatingPanel(panel, int(number), top.AppName) || prevPanels[panel.WindowID] {
						continue
					}
					c.recordPanelsKnown(int(number), panels)
					alreadyListed := slices.ContainsFunc(windows, func(w listedWindow) bool { return w.WindowID == panel.WindowID })
					synth := listedWindow{
						WindowID:   panel.WindowID,
						PID:        number,
						AppName:    top.AppName,
						Title:      panel.Title,
						Layer:      floatingPanelLayer,
						IsOnScreen: true,
					}
					synth.Bounds.Width = panel.Width
					synth.Bounds.Height = panel.Height
					if !alreadyListed {
						windows = append(windows, synth)
					}
					top = &synth
					break
				}
			}
		}
	}
	arguments["window_id"] = top.WindowID
	c.mu.Lock()
	record, recorded := c.focus[int(number)]
	c.mu.Unlock()
	if recorded && record.window != top.WindowID {
		owner = record.window
	}
	return owner, windows, true, nil
}

// resolveWindowID picks the best window_id for pid when a call omitted it.
// It prefers focusedWindow(pid)'s top window so newly opened dialogs and
// documents win over an older c.named[pid], except for bring_to_front before
// focus tracking has started (preferNamedIfUnfocused && !hasFocus), where
// c.named[pid] raises the window the Agent last worked on.
func (c *cuaSession) resolveWindowID(ctx context.Context, pid any, preferNamedIfUnfocused bool) (float64, bool) {
	number, ok := asFloat64(pid)
	if !ok || number <= 0 {
		return 0, false
	}
	windows, top, err := c.focusedWindow(ctx, pid)
	if err != nil || len(windows) == 0 {
		return 0, false
	}
	c.mu.Lock()
	named, hasNamed := c.named[int(number)]
	_, hasFocus := c.focus[int(number)]
	c.mu.Unlock()
	namedOnScreen := hasNamed && named > 0 && slices.ContainsFunc(windows, func(item listedWindow) bool { return item.WindowID == named && item.IsOnScreen })
	if preferNamedIfUnfocused && !hasFocus && namedOnScreen {
		return named, true
	}
	if top != nil && top.WindowID > 0 && top.IsOnScreen {
		return top.WindowID, true
	}
	if namedOnScreen {
		return named, true
	}
	namedOtherSpace := hasNamed && named > 0 && slices.ContainsFunc(windows, func(item listedWindow) bool { return item.WindowID == named && isOtherSpaceWindow(item) })
	if preferNamedIfUnfocused && !hasFocus && namedOtherSpace {
		return named, true
	}
	if top != nil && top.WindowID > 0 && isOtherSpaceWindow(*top) {
		return top.WindowID, true
	}
	if namedOtherSpace {
		return named, true
	}
	for _, item := range windows {
		if item.WindowID > 0 && isOtherSpaceWindow(item) {
			return item.WindowID, true
		}
	}
	return 0, false
}

type cuaWindowResolved struct{}
type cuaTargetPanelKey struct{}
type cuaWaitPollKey struct{}
type cuaAttachedSheetKey struct{}

// sendInput makes the driver call: keys to the app's focus, or the tool itself.
func (c *cuaSession) sendInput(ctx context.Context, name string, arguments map[string]any, appKeys, agentChrome bool) (json.RawMessage, error) {
	result, _, _, err := c.sendInputDetailed(ctx, name, arguments, appKeys, agentChrome)
	return result, err
}

func (c *cuaSession) sendInputDetailed(ctx context.Context, name string, arguments map[string]any, appKeys, agentChrome bool) (result json.RawMessage, activatedForeground bool, focusMs int64, err error) {
	if appKeys {
		result, err = c.sendKeys(ctx, name, arguments, int(arguments["pid"].(float64)))
		return result, false, 0, err
	}
	verifySelection, _ := arguments["verify_selection"].(bool)
	verifySelectionRole, _ := arguments["verify_selection_role"].(string)
	verifySelectionLabel, _ := arguments["verify_selection_label"].(string)
	delete(arguments, "strict_window")
	delete(arguments, "capture_pasteboard_change_count")
	delete(arguments, "expected_pasteboard_change_count")
	delete(arguments, "verify_selection")
	delete(arguments, "verify_selection_role")
	delete(arguments, "verify_selection_label")
	if runtime.GOOS == "darwin" && (name == "bring_to_front" || name == "invoke_menu") && arguments["window_id"] == nil && arguments["pid"] != nil {
		if ctx.Value(cuaWindowResolved{}) == nil {
			if wid, ok := c.resolveWindowID(ctx, arguments["pid"], name == "bring_to_front"); ok {
				arguments["window_id"] = wid
			}
		}
		if name == "invoke_menu" && arguments["window_id"] == nil {
			if pidVal, hasPID := asFloat64(arguments["pid"]); hasPID && pidVal > 0 {
				return nil, false, 0, fmt.Errorf("COMPUTER_INPUT_NOT_SENT: app pid %d has no visible open windows, so invoke_menu cannot target a window: %w. Send hotkey({pid: %d, keys: [\"cmd\",\"n\"]}) to open a new window first", int(pidVal), errNotSent, int(pidVal))
			}
		}
	}
	respectUserFocus := false
	if name == "bring_to_front" {
		respectUserFocus, _ = arguments["respect_user_focus"].(bool)
		delete(arguments, "respect_user_focus")
	}
	if runtime.GOOS == "darwin" && name == "bring_to_front" && respectUserFocus {
		if pidVal, hasPID := asFloat64(arguments["pid"]); hasPID && pidVal > 0 {
			if _, frontErr := c.checkFront(ctx, int(pidVal)); frontErr != nil {
				return nil, false, 0, frontErr
			}
		}
	}
	if name == "bring_to_front" && c.isTargetModalPanel(ctx, arguments["pid"], arguments["window_id"], false) {
		// Cua fronts only ordinary layer-0 windows. Floating and modal panels
		// stay above the app's ordinary windows, so bringing the app forward
		// puts them in front.
		window := arguments["window_id"]
		delete(arguments, "window_id")
		result, err = c.client.request(ctx, "tools/call", map[string]any{"name": name, "arguments": arguments})
		if err == nil && !failed(result) {
			result = withNote(result, fmt.Sprintf("Window %v is this app's open dialog, which stays above its other windows, so the app was brought forward with it in front.", window))
		}
		return result, false, 0, err
	}
	if runtime.GOOS == "darwin" && name == "bring_to_front" {
		pidVal, hasPID := asFloat64(arguments["pid"])
		widVal, hasWid := asFloat64(arguments["window_id"])
		if agentChrome && hasPID && pidVal > 0 {
			other := false
			if windows, winErr := c.appWindows(ctx, pidVal); winErr == nil {
				if hasWid && widVal > 0 {
					idx := slices.IndexFunc(windows, func(item listedWindow) bool { return item.WindowID == widVal })
					other = idx >= 0 && offSpace(windows[idx])
				} else {
					other = len(windows) > 0 && slices.ContainsFunc(windows, offSpace) && !slices.ContainsFunc(windows, func(item listedWindow) bool { return item.IsOnScreen })
				}
			} else if hasWid && widVal > 0 {
				other = c.isWindowOtherSpace(widVal)
			}
			if other {
				return nil, false, 0, errAgentChromeOffSpace
			}
		}
		if !agentChrome && hasPID && pidVal > 0 && hasWid && widVal > 0 && c.isWindowOtherSpace(widVal) {
			if switchErr := c.bringOtherSpaceWindowOnScreen(ctx, int(pidVal), widVal); switchErr != nil {
				return nil, false, 0, switchErr
			}
		}
	}
	if c.targetOS() == "windows" {
		result, err = c.dispatchWindowsDriverCall(ctx, name, arguments)
	} else {
		result, err = c.client.request(ctx, "tools/call", map[string]any{"name": name, "arguments": arguments})
	}
	if err == nil && runtime.GOOS == "darwin" && name == "bring_to_front" && !failed(result) && arguments["window_id"] != nil {
		c.clearWindowOtherSpace(arguments["window_id"])
		c.setWindowAXUnresolved(arguments["window_id"], false)
	}
	if err == nil && runtime.GOOS == "darwin" && name == "bring_to_front" && arguments["window_id"] != nil && failed(result) {
		if isBringToFrontNotOrdinaryError(result) {
			window := arguments["window_id"]
			retryArgs := maps.Clone(arguments)
			delete(retryArgs, "window_id")
			retryResult, retryErr := c.client.request(ctx, "tools/call", map[string]any{"name": name, "arguments": retryArgs})
			if retryErr == nil && !failed(retryResult) {
				delete(arguments, "window_id")
				return withNote(retryResult, fmt.Sprintf("Window %v is not an ordinary layer-0 window, so the app was brought forward instead.", window)), false, 0, nil
			}
		} else if isBringToFrontUnverifiedError(result) {
			if pid, ok := arguments["pid"].(float64); ok {
				if window, ok := arguments["window_id"].(float64); ok && !agentChrome {
					if windows, winErr := c.appWindows(ctx, pid); winErr == nil {
						idx := slices.IndexFunc(windows, func(item listedWindow) bool { return item.WindowID == window })
						if idx >= 0 && isOtherSpaceWindow(windows[idx]) {
							if switchErr := c.bringOtherSpaceWindowOnScreen(ctx, int(pid), window); switchErr != nil {
								return nil, false, 0, switchErr
							}
							retryResult, retryErr := c.client.request(ctx, "tools/call", map[string]any{"name": name, "arguments": arguments})
							if retryErr == nil && !failed(retryResult) {
								c.clearWindowOtherSpace(window)
								c.setWindowAXUnresolved(window, false)
								return retryResult, false, 0, nil
							}
							if retryErr != nil {
								return nil, false, 0, retryErr
							}
							result = retryResult
						}
					}
				}
				if front, frontErr := frontmostPID(ctx); frontErr == nil && front == int(pid) {
					if window, ok := arguments["window_id"].(float64); ok {
						panels, panelErr := modalPanels(c.authorizeMacAX(ctx, int(pid)), int(pid))
						if panelErr == nil {
							_, blockingModals := modalPanelInfoFrom(panels, window)
							if len(blockingModals) == 0 {
								if windows, winErr := c.appWindows(ctx, pid); winErr == nil {
									targetIdx := slices.IndexFunc(windows, func(item listedWindow) bool {
										return item.WindowID == window && item.IsOnScreen && item.Layer == 0
									})
									if targetIdx >= 0 && strings.TrimSpace(windows[targetIdx].Title) != "" {
										if hasHigherOnScreenWindow(windows, targetIdx) || hasVisibleFloatingPanel(panels) {
											if underOverlays, unresolved := c.nonBlockingAboveTarget(ctx, pid, windows, targetIdx, nil, true); underOverlays {
												if len(unresolved) > 0 {
													c.recordExcluding(front, window, windows, unresolved)
													delete(arguments, "window_id")
												}
												c.setWindowAXUnresolved(window, false)
												encoded, marshalErr := json.Marshal(map[string]any{
													"content": []map[string]string{{
														"type": "text",
														"text": fmt.Sprintf("App pid %d is now frontmost with window %v active (an attached non-blocking overlay remains above it in WindowServer order).", front, window),
													}},
												})
												return encoded, false, 0, marshalErr
											}
										}
										if focusedUnderOverlay, frontOnDisp := isBringToFrontFocusedUnderUnlistedOverlay(result, window); focusedUnderOverlay {
											if ok, unresolved := c.focusedWindowUnderNonBlockingDisplayOverlay(ctx, pid, windows, targetIdx, frontOnDisp); ok {
												if len(unresolved) > 0 {
													c.recordExcluding(front, window, windows, unresolved)
													delete(arguments, "window_id")
												}
												c.setWindowAXUnresolved(window, false)
												encoded, marshalErr := json.Marshal(map[string]any{
													"content": []map[string]string{{
														"type": "text",
														"text": fmt.Sprintf("App pid %d is now frontmost with window %v focused (an attached non-blocking overlay remains above it on its display).", front, window),
													}},
												})
												return encoded, false, 0, marshalErr
											}
										}
									}
								}
							}
						}
					}
				}
			}
		}
	}
	if err == nil && runtime.GOOS == "darwin" && name == "bring_to_front" && arguments["window_id"] == nil && !agentChrome && failed(result) && strings.Contains(string(result), "No eligible top-level windows found") {
		if pidVal, hasPID := asFloat64(arguments["pid"]); hasPID && pidVal > 0 {
			activated, actErr := c.activateWindowlessApp(ctx, int(pidVal))
			if actErr != nil {
				return nil, false, 0, actErr
			}
			if activated {
				front := int(pidVal)
				msg := fmt.Sprintf("Activated windowless app pid %d (0 open windows). Send hotkey({pid: %d, keys: [\"cmd\",\"n\"]}) to open a new window.", front, front)
				if windows, winErr := c.appWindows(ctx, pidVal); winErr == nil && len(windows) > 0 {
					msg = fmt.Sprintf("Activated app pid %d (%d window(s) now available; call list_windows({pid: %d}) to inspect them).", front, len(windows), front)
				}
				encoded, marshalErr := json.Marshal(map[string]any{
					"content": []map[string]string{{
						"type": "text",
						"text": msg,
					}},
				})
				return encoded, false, 0, marshalErr
			}
		}
	}
	if err == nil && runtime.GOOS == "darwin" && name == "invoke_menu" && !agentChrome && holdsFocus(ctx) && isInvokeMenuBackgroundRefusal(result) {
		// macOS disables certain menu items while the app is behind another
		// window. Activate the target app through focusApp (honoring
		// COMPUTER_USER_TOOK_OVER) and retry invoke_menu once.
		focusStarted := time.Now()
		focusErr := c.focusApp(ctx, name, arguments)
		focusMs += time.Since(focusStarted).Milliseconds()
		if focusErr != nil {
			return nil, false, focusMs, focusErr
		}
		activatedForeground = true
		result, err = c.client.request(ctx, "tools/call", map[string]any{"name": name, "arguments": arguments})
	}
	if err == nil && runtime.GOOS == "darwin" && name == "click" && arguments["delivery_mode"] != "foreground" && !agentChrome && holdsFocus(ctx) && isMenuBarOutsideWindowError(result) && (c.isMenuBarToken(arguments["element_token"]) || c.isOverlayEditableToken(arguments["element_token"])) {
		// macOS menu bar items (AXMenuBarItem / AXMenuItem) and floating inline
		// rename fields (e.g. Finder's ShrinkToFit Text Field) sit outside the
		// target AXWindow bounds, so cua-driver refuses background clicks before
		// sending anything. Bring the app forward and retry in foreground mode.
		arguments["delivery_mode"] = "foreground"
		focusStarted := time.Now()
		focusErr := c.focusApp(ctx, name, arguments)
		focusMs += time.Since(focusStarted).Milliseconds()
		if focusErr != nil {
			return nil, false, focusMs, focusErr
		}
		activatedForeground = true
		result, err = c.client.request(ctx, "tools/call", map[string]any{"name": name, "arguments": arguments})
	}
	if err == nil && runtime.GOOS == "darwin" && inputTools[name] && arguments["delivery_mode"] != "foreground" && !agentChrome && isAXUnresolvedBackgroundRefusal(result) {
		targetPID, targetWID := c.targetWindow(arguments)
		targetWIDFloat := float64(targetWID)
		if !c.isWindowOffscreen(targetWIDFloat) {
			isOther := targetWID > 0 && c.isWindowOtherSpace(targetWIDFloat)
			if !isOther && targetPID > 0 && targetWID > 0 {
				if _, winErr := c.appWindows(ctx, float64(targetPID)); winErr == nil {
					isOther = c.isWindowOtherSpace(targetWIDFloat)
				}
			}
			isPixelClick := (name == "click" || name == "double_click") && arguments["x"] != nil
			// Re-check offscreen after appWindows refresh so a window minimized
			// or hidden since the last read never escalates to focusApp.
			if holdsFocus(ctx) && !c.isWindowOffscreen(targetWIDFloat) && (isOther || isPixelClick) {
				focusArgs := maps.Clone(arguments)
				if targetPID > 0 && focusArgs["pid"] == nil {
					focusArgs["pid"] = float64(targetPID)
				}
				if targetWID > 0 && focusArgs["window_id"] == nil {
					focusArgs["window_id"] = targetWIDFloat
				}
				if isPixelClick {
					arguments["delivery_mode"] = "foreground"
					focusArgs["delivery_mode"] = "foreground"
				}
				// Switch Spaces (for other-Space windows) or front on-screen
				// AX-unresolved overlays through focusApp (honoring
				// COMPUTER_USER_TOOK_OVER) and retry the refused input once.
				focusStarted := time.Now()
				focusErr := c.focusApp(ctx, name, focusArgs)
				focusMs += time.Since(focusStarted).Milliseconds()
				if focusErr != nil {
					return nil, false, focusMs, focusErr
				}
				activatedForeground = true
				result, err = c.client.request(ctx, "tools/call", map[string]any{"name": name, "arguments": arguments})
			}
		}
	}
	if err == nil && runtime.GOOS == "darwin" && (name == "type_text" || name == "set_value") && (name == "set_value" || arguments["delivery_mode"] != "foreground") && !agentChrome && holdsFocus(ctx) && isMenuBarOutsideWindowError(result) && c.isOverlayEditableToken(arguments["element_token"]) {
		// Floating inline editors such as Finder's ShrinkToFit Text Field sit
		// outside the target AXWindow hierarchy, so background writes fail
		// before dispatch. Enforce everyday Chrome key refusal, user focus
		// lease, zero blocking modal panels, and target-window topness before
		// activating at process level (without raising another window).
		if keyErr := c.userChromeKeys(ctx, arguments); keyErr != nil {
			return nil, false, focusMs, keyErr
		}
		if pid, ok := asFloat64(arguments["pid"]); ok && pid > 0 {
			if targetWid, hasTargetWid := asFloat64(arguments["window_id"]); hasTargetWid && targetWid > 0 {
				front, frontErr := c.checkFront(ctx, int(pid))
				if frontErr != nil {
					return nil, false, focusMs, frontErr
				}
				panels, panelErr := modalPanels(c.authorizeMacAX(ctx, int(pid)), int(pid))
				_, blockingModals := modalPanelInfoFrom(panels, targetWid)
				if panelErr == nil && len(blockingModals) == 0 {
					windows, top, winErr := c.focusedWindow(ctx, arguments["pid"])
					targetIdx := slices.IndexFunc(windows, func(item listedWindow) bool {
						return item.WindowID == targetWid && item.IsOnScreen && item.Layer == 0
					})
					targetIsTop := winErr == nil && top != nil && targetIdx >= 0 && top.WindowID == targetWid
					if !targetIsTop && winErr == nil && top != nil && targetIdx >= 0 {
						targetIsTop, _ = c.nonBlockingAboveTarget(ctx, pid, windows, targetIdx, top, false)
					}
					if targetIsTop {
						ready := front == int(pid)
						if !ready {
							focusStarted := time.Now()
							btfRes, btfErr := c.client.request(ctx, "tools/call", map[string]any{
								"name":      "bring_to_front",
								"arguments": map[string]any{"pid": arguments["pid"], "session": c.label},
							})
							focusMs += time.Since(focusStarted).Milliseconds()
							if btfErr != nil {
								return nil, false, focusMs, btfErr
							}
							if !failed(btfRes) {
								if frontAfter, afterErr := frontmostPID(ctx); afterErr == nil && frontAfter == int(pid) {
									ready = true
								}
							}
						}
						if ready {
							c.mu.Lock()
							c.leased = int(pid)
							c.mu.Unlock()
							activatedForeground = true
							if sessErr := c.startSession(ctx, "desktop"); sessErr != nil {
								return nil, activatedForeground, focusMs, sessErr
							}
							if name == "type_text" {
								keyArgs := map[string]any{"pid": arguments["pid"], "text": arguments["text"]}
								if delay, ok := arguments["delay_ms"]; ok {
									keyArgs["delay_ms"] = delay
								}
								result, err = c.sendKeys(ctx, "type_text", keyArgs, int(pid))
							} else if value, isString := arguments["value"].(string); isString {
								selRes, selErr := c.sendKeys(ctx, "hotkey", map[string]any{"pid": arguments["pid"], "keys": []any{"cmd", "a"}}, int(pid))
								if selErr != nil || failed(selRes) {
									return selRes, activatedForeground, focusMs, selErr
								}
								if value == "" {
									result, err = c.sendKeys(ctx, "press_key", map[string]any{"pid": arguments["pid"], "key": "backspace"}, int(pid))
								} else {
									result, err = c.sendKeys(ctx, "type_text", map[string]any{"pid": arguments["pid"], "text": value}, int(pid))
								}
								if err != nil && errors.Is(err, errNotSent) {
									err = fmt.Errorf("COMPUTER_INPUT_PARTIAL: selected text in inline overlay before stopping: %v", err) //nolint:errorlint // a partial input must not inherit the cause's classification
								} else if err == nil && failed(result) {
									result = withNote(result, "COMPUTER_INPUT_PARTIAL: Cmd+A already selected text in the inline overlay before the replacement step returned an error.")
								}
							}
						}
					}
				}
			}
		}
	}
	if err == nil && runtime.GOOS == "darwin" && name == "click" && !agentChrome && failed(result) && strings.Contains(string(result), "AXPress) returned -25206") && c.isEditableClickFallbackToken(arguments["element_token"]) {
		// Editable macOS text and date controls (AXTextArea, AXTextField,
		// AXSearchField, AXComboBox, AXDateTimeArea) do not implement AXPress
		// (-25206), so click their validated in-bounds center to focus the
		// exact control instead of failing the script.
		if pxResult, pxErr := c.retryEditableTextClickByCenter(ctx, arguments); pxErr != nil {
			return nil, activatedForeground, focusMs, pxErr
		} else if pxResult != nil {
			result = pxResult
		}
	}
	if err == nil && runtime.GOOS == "darwin" && name == "double_click" && arguments["delivery_mode"] != "foreground" && !agentChrome && isDoubleClickFallbackError(result) {
		// Finder list/outline rows can refuse AXOpen or report an unresolvable
		// screen center in background mode, so nothing was sent. Open the row
		// as a person does: a double-click on the app in front.
		arguments["delivery_mode"] = "foreground"
		focusStarted := time.Now()
		focusErr := c.focusApp(ctx, name, arguments)
		focusMs += time.Since(focusStarted).Milliseconds()
		if focusErr != nil {
			return nil, false, focusMs, focusErr
		}
		activatedForeground = true
		result, err = c.client.request(ctx, "tools/call", map[string]any{"name": name, "arguments": arguments})
		if err == nil && isDoubleClickFallbackError(result) {
			result = withNote(result, strings.TrimSpace(doubleClickFallbackHint(runtime.GOOS)))
		}
	}
	if err == nil && !failed(result) && runtime.GOOS == "darwin" && name == "click" && verifySelection {
		result = c.attachMacClickSelectionMeta(ctx, arguments, verifySelectionRole, verifySelectionLabel, result)
	}
	return result, activatedForeground, focusMs, err
}

func (c *cuaSession) attachMacClickSelectionMeta(ctx context.Context, arguments map[string]any, role, label string, result json.RawMessage) json.RawMessage {
	var clickMeta struct {
		Structured struct {
			Selected *bool `json:"selected"`
		} `json:"structuredContent"`
	}
	if json.Unmarshal(result, &clickMeta) == nil && clickMeta.Structured.Selected != nil {
		return attachSelectionMeta(result, *clickMeta.Structured.Selected)
	}
	if c.client == nil || arguments["pid"] == nil || arguments["window_id"] == nil {
		return result
	}
	selector := map[string]any{}
	if r := strings.TrimSpace(role); r != "" {
		selector["role"] = r
	}
	if l := strings.TrimSpace(label); l != "" {
		selector["label_contains"] = l
	}
	if len(selector) == 0 {
		return result
	}
	vArgs := map[string]any{
		"pid":            arguments["pid"],
		"window_id":      arguments["window_id"],
		"timeout_ms":     0,
		"stable_samples": 1,
		"expect": []map[string]any{
			{
				"element": map[string]any{
					"selector": selector,
					"selected": true,
				},
			},
		},
	}
	if sess, ok := arguments["session"]; ok && sess != nil {
		vArgs["session"] = sess
	}
	vRes, vErr := c.client.request(ctx, "tools/call", map[string]any{"name": "verify_state", "arguments": vArgs})
	if vErr != nil || failed(vRes) {
		return result
	}
	var parsed struct {
		Structured struct {
			Status string `json:"status"`
		} `json:"structuredContent"`
	}
	if json.Unmarshal(vRes, &parsed) != nil {
		return result
	}
	switch parsed.Structured.Status {
	case "satisfied":
		return attachSelectionMeta(result, true)
	case "unsatisfied":
		return attachSelectionMeta(result, false)
	default:
		return result
	}
}

func attachSelectionMeta(result json.RawMessage, confirmed bool) json.RawMessage {
	var payload map[string]any
	if json.Unmarshal(result, &payload) != nil {
		return result
	}
	meta, _ := payload["_meta"].(map[string]any)
	if meta == nil {
		meta = map[string]any{}
	}
	meta["selection_confirmed"] = confirmed
	payload["_meta"] = meta
	encoded, err := json.Marshal(payload)
	if err != nil {
		return result
	}
	return encoded
}

func isNoScreenshotFrameError(result json.RawMessage) bool {
	if !failed(result) {
		return false
	}
	return strings.Contains(string(result), "No screenshot frame for window") ||
		strings.Contains(string(result), "No screenshot of window")
}

func (c *cuaSession) retryEditableTextClickByCenter(ctx context.Context, arguments map[string]any) (json.RawMessage, error) {
	token, _ := arguments["element_token"].(string)
	if token == "" || arguments["pid"] == nil || arguments["window_id"] == nil {
		return nil, nil
	}
	relX, relY, winW, winH, scaleX, scaleY, ok := c.snapshots.elementCenter(token)
	if !ok {
		return nil, nil
	}
	scaleKnown := scaleX > 0 && scaleY > 0
	if !scaleKnown {
		if sx, sy, hasScale := c.logicalScaleFor(arguments["pid"], arguments["window_id"], winW, winH); hasScale {
			scaleX, scaleY = sx, sy
			scaleKnown = true
		}
	}
	buildArgs := func(sx, sy float64) map[string]any {
		pxArgs := map[string]any{
			"pid":       arguments["pid"],
			"window_id": arguments["window_id"],
			"session":   arguments["session"],
			"x":         float64(int(math.Round(relX * sx))),
			"y":         float64(int(math.Round(relY * sy))),
		}
		if mode, ok := arguments["delivery_mode"]; ok && mode != nil {
			pxArgs["delivery_mode"] = mode
		}
		return pxArgs
	}
	registerFrame := func() (sx, sy float64, verified bool) {
		if ctx.Value(cuaInternalInput{}) != nil {
			return 0, 0, false
		}
		regArgs := map[string]any{
			"pid":                        arguments["pid"],
			"window_id":                  arguments["window_id"],
			"session":                    arguments["session"],
			"include_screenshot":         true,
			"include_accessibility_tree": false,
		}
		reg, regErr := c.client.request(ctx, "tools/call", map[string]any{"name": "get_window_state", "arguments": regArgs})
		if regErr != nil || failed(reg) {
			return 0, 0, false
		}
		var regMeta struct {
			Structured struct {
				WindowBounds         *cuaWindowBounds `json:"window_bounds"`
				ScreenshotScale      float64          `json:"screenshot_scale"`
				ScreenshotWidth      int              `json:"screenshot_width"`
				ScreenshotHeight     int              `json:"screenshot_height"`
				ScreenshotFrameValid *bool            `json:"screenshot_frame_valid"`
			} `json:"structuredContent"`
		}
		if json.Unmarshal(reg, &regMeta) != nil {
			return 0, 0, false
		}
		if regMeta.Structured.ScreenshotFrameValid != nil && !*regMeta.Structured.ScreenshotFrameValid {
			return 0, 0, false
		}
		bounds := regMeta.Structured.WindowBounds
		if bounds == nil || bounds.Width <= 0 || bounds.Height <= 0 {
			return 0, 0, false
		}
		if winW > 0 && winH > 0 && (math.Abs(bounds.Width-winW) > 2 || math.Abs(bounds.Height-winH) > 2) {
			return 0, 0, false
		}
		sx, sy, hasScale := computePixelScale(bounds, regMeta.Structured.ScreenshotWidth, regMeta.Structured.ScreenshotHeight, regMeta.Structured.ScreenshotScale)
		if !hasScale {
			return 0, 0, false
		}
		// Persist the verified logical-to-physical scale (bound to window bounds)
		// for subsequent -25206 editable-click retries without polluting coordScales.
		c.setLogicalScale(arguments["pid"], arguments["window_id"], logicalWindowScale{
			scaleX: sx,
			scaleY: sy,
			winW:   bounds.Width,
			winH:   bounds.Height,
		})
		return sx, sy, true
	}
	if !scaleKnown {
		var verified bool
		scaleX, scaleY, verified = registerFrame()
		if !verified {
			return nil, nil
		}
		retryResult, retryErr := c.client.request(ctx, "tools/call", map[string]any{"name": "click", "arguments": buildArgs(scaleX, scaleY)})
		if retryErr != nil {
			return nil, retryErr
		}
		if !failed(retryResult) {
			return retryResult, nil
		}
		return nil, nil
	}
	pxResult, pxErr := c.client.request(ctx, "tools/call", map[string]any{"name": "click", "arguments": buildArgs(scaleX, scaleY)})
	if pxErr != nil {
		return nil, pxErr
	}
	if !failed(pxResult) {
		return pxResult, nil
	}
	if !isNoScreenshotFrameError(pxResult) {
		return nil, nil
	}
	regSX, regSY, verified := registerFrame()
	if !verified {
		return nil, nil
	}
	retryResult, retryErr := c.client.request(ctx, "tools/call", map[string]any{"name": "click", "arguments": buildArgs(regSX, regSY)})
	if retryErr != nil {
		return nil, retryErr
	}
	if !failed(retryResult) {
		return retryResult, nil
	}
	return nil, nil
}

func isBringToFrontNotOrdinaryError(result json.RawMessage) bool {
	if !failed(result) {
		return false
	}
	var reply cuaResult
	return json.Unmarshal(result, &reply) == nil && reply.Structured.Code == "bring_to_front_window_not_ordinary"
}

func isBringToFrontUnverifiedError(result json.RawMessage) bool {
	if !failed(result) {
		return false
	}
	var reply cuaResult
	if json.Unmarshal(result, &reply) != nil {
		return false
	}
	return reply.Structured.Code == "bring_to_front_process_unverified" ||
		reply.Structured.Code == "bring_to_front_exact_window_unverified"
}

func isBringToFrontFocusedUnderUnlistedOverlay(result json.RawMessage, targetWindow float64) (bool, float64) {
	if !failed(result) {
		return false, 0
	}
	var reply cuaResult
	if json.Unmarshal(result, &reply) != nil {
		return false, 0
	}
	if reply.Structured.Code != "bring_to_front_exact_window_unverified" {
		return false, 0
	}
	eff := reply.Structured.ExactWindowEffect
	obs := reply.Structured.Observed
	if !reply.Structured.RequestAccepted || !reply.Structured.ProcessActivated ||
		eff == nil || !eff.Focused || !eff.TargetVisibleOrdinary || eff.FrontInProcessOnDisplay ||
		obs == nil {
		return false, 0
	}
	if obs.FrontProcessMatches != nil && !*obs.FrontProcessMatches {
		return false, 0
	}
	if obs.FocusedWindowID == nil || *obs.FocusedWindowID != targetWindow {
		return false, 0
	}
	if obs.ProcessFrontOnDisplay == nil || *obs.ProcessFrontOnDisplay <= 0 || *obs.ProcessFrontOnDisplay == targetWindow {
		return false, 0
	}
	return true, *obs.ProcessFrontOnDisplay
}

func windowsOverlap(a, b listedWindow) bool {
	if a.Bounds.X == nil || a.Bounds.Y == nil || b.Bounds.X == nil || b.Bounds.Y == nil ||
		a.Bounds.Width <= 0 || a.Bounds.Height <= 0 || b.Bounds.Width <= 0 || b.Bounds.Height <= 0 {
		return true
	}
	ax1, ay1 := *a.Bounds.X, *a.Bounds.Y
	ax2, ay2 := ax1+a.Bounds.Width, ay1+a.Bounds.Height
	bx1, by1 := *b.Bounds.X, *b.Bounds.Y
	bx2, by2 := bx1+b.Bounds.Width, by1+b.Bounds.Height
	return ax1 < bx2 && bx1 < ax2 && ay1 < by2 && by1 < ay2
}

// focusedWindowUnderNonBlockingDisplayOverlay verifies that when cua-driver
// confirms target is focused while front_in_process_on_display is false, every
// listed higher window on its display and frontOnDisp itself are non-blocking
// overlays rather than a Save sheet, modal dialog, or sibling document window.
func (c *cuaSession) focusedWindowUnderNonBlockingDisplayOverlay(ctx context.Context, pid float64, windows []listedWindow, targetIdx int, frontOnDisp float64) (bool, map[float64]bool) {
	if targetIdx < 0 || targetIdx >= len(windows) {
		return false, nil
	}
	target := windows[targetIdx]
	if target.Layer != 0 || !target.IsOnScreen || strings.TrimSpace(target.Title) == "" {
		return false, nil
	}
	if frontOnDisp <= 0 || frontOnDisp == target.WindowID {
		return false, nil
	}
	var unresolved map[float64]bool
	markUnresolved := func(wid float64) {
		if unresolved == nil {
			unresolved = map[float64]bool{}
		}
		unresolved[wid] = true
	}
	checkedFrontOnDisp := false
	for _, w := range windows {
		if w.WindowID == target.WindowID || !w.IsOnScreen || w.ZIndex <= target.ZIndex {
			continue
		}
		if w.Layer == floatingPanelLayer {
			if w.WindowID == frontOnDisp {
				checkedFrontOnDisp = true
			}
			continue
		}
		if w.Layer != 0 {
			return false, nil
		}
		if strings.TrimSpace(w.Title) != "" {
			if w.WindowID == frontOnDisp || windowsOverlap(w, target) {
				return false, nil
			}
			continue
		}
		if nonBlockingOverlayWindow(ctx, int(pid), w.WindowID) {
			if w.WindowID == frontOnDisp {
				checkedFrontOnDisp = true
			}
			continue
		}
		if c.windowHasUnresolvedAX(ctx, pid, w.WindowID) {
			markUnresolved(w.WindowID)
			if w.WindowID == frontOnDisp {
				checkedFrontOnDisp = true
			}
			continue
		}
		return false, nil
	}
	if !checkedFrontOnDisp {
		if idx := slices.IndexFunc(windows, func(item listedWindow) bool {
			return item.WindowID == frontOnDisp && item.IsOnScreen
		}); idx >= 0 {
			w := windows[idx]
			if w.Layer == floatingPanelLayer {
				return true, unresolved
			}
			if w.Layer != 0 || strings.TrimSpace(w.Title) != "" {
				return false, nil
			}
			if !nonBlockingOverlayWindow(ctx, int(pid), w.WindowID) {
				if !c.windowHasUnresolvedAX(ctx, pid, w.WindowID) {
					return false, nil
				}
				markUnresolved(w.WindowID)
			}
		} else if !nonBlockingOverlayWindow(ctx, int(pid), frontOnDisp) {
			if !c.windowHasUnresolvedAX(ctx, pid, frontOnDisp) {
				return false, nil
			}
			markUnresolved(frontOnDisp)
		}
	}
	return true, unresolved
}

func isMenuBarRow(row string) bool {
	fields := strings.Fields(row)
	return len(fields) > 0 && (fields[0] == "AXMenuBarItem" || fields[0] == "AXMenuItem")
}

func isEditableTextRow(row string) bool {
	fields := strings.Fields(row)
	if len(fields) == 0 {
		return false
	}
	switch fields[0] {
	case "AXTextField", "AXTextArea", "AXComboBox", "AXSearchField":
		return true
	default:
		return false
	}
}

func isOverlayEditableRow(row string) bool {
	if !isEditableTextRow(row) {
		return false
	}
	// Match only confirmed floating inline editors (such as Finder's inline
	// rename overlay) via their trailing attribute block so ordinary scrolled
	// text fields never drop element_token/window_id or grab focusGate.
	attrs := extractTrailingBracketAttrs(row)
	return strings.Contains(attrs, `id="ShrinkToFit Text Field"`) ||
		strings.Contains(attrs, "id=ShrinkToFit Text Field")
}

func isEditableClickFallbackRow(row string) bool {
	if isEditableTextRow(row) {
		return true
	}
	fields := strings.Fields(row)
	return len(fields) > 0 && fields[0] == "AXDateTimeArea"
}

func (c *cuaSession) lookupTokenRow(raw any) (string, bool) {
	token, ok := raw.(string)
	if !ok || token == "" {
		return "", false
	}
	if c.op != nil {
		if _, row, found := c.op.reads.row(token); found {
			return row, true
		}
	}
	if row, found := c.snapshots.rowByToken(token); found {
		return row, true
	}
	return "", false
}

func (c *cuaSession) isMenuBarToken(raw any) bool {
	row, found := c.lookupTokenRow(raw)
	return found && isMenuBarRow(row)
}

func (c *cuaSession) isOverlayEditableToken(raw any) bool {
	row, found := c.lookupTokenRow(raw)
	return found && isOverlayEditableRow(row)
}

func (c *cuaSession) isEditableClickFallbackToken(raw any) bool {
	row, found := c.lookupTokenRow(raw)
	return found && isEditableClickFallbackRow(row)
}

func isInvokeMenuBackgroundRefusal(result json.RawMessage) bool {
	if !failed(result) {
		return false
	}
	var reply cuaResult
	if json.Unmarshal(result, &reply) != nil {
		return false
	}
	if reply.Structured.Effect != "" && reply.Structured.Effect != "refused" {
		return false
	}
	if reply.Structured.Code == "background_unavailable" || reply.Structured.Error.Code == "background_unavailable" {
		return true
	}
	return strings.Contains(string(result), "invoke_menu does not activate a background app")
}

func isExactWindowFocusRefusal(result json.RawMessage) bool {
	if !failed(result) {
		return false
	}
	var reply cuaResult
	if json.Unmarshal(result, &reply) != nil {
		return false
	}
	if reply.Structured.Effect != "" && reply.Structured.Effect != "refused" {
		return false
	}
	return strings.Contains(string(result), "exact target window did not become focused")
}

func isIdempotentSetValueResult(result json.RawMessage) bool {
	if failed(result) {
		return false
	}
	var reply struct {
		IsError bool `json:"isError"`
		Content []struct {
			Type string `json:"type"`
			Text string `json:"text"`
		} `json:"content"`
		Structured struct {
			Effect string `json:"effect"`
		} `json:"structuredContent"`
	}
	if json.Unmarshal(result, &reply) != nil || reply.IsError {
		return false
	}
	if reply.Structured.Effect == "refused" || reply.Structured.Effect == "unverifiable" || reply.Structured.Effect == "unknown" || reply.Structured.Effect == "failed" {
		return false
	}
	for _, part := range reply.Content {
		if part.Type == "text" && strings.HasSuffix(strings.TrimSpace(part.Text), "Value already matched; write was idempotent.") {
			return true
		}
	}
	return false
}

func isMacFilePanelTreeLine(line string) bool {
	if isTopLevelMacModalTreeLine(line) {
		return true
	}
	trimmed := strings.TrimSpace(line)
	if !strings.HasPrefix(trimmed, "- ") {
		return false
	}
	rest := strings.TrimSpace(trimmed[2:])
	if strings.HasPrefix(rest, "[") {
		end := strings.IndexByte(rest, ']')
		if end < 0 {
			return false
		}
		rest = strings.TrimSpace(rest[end+1:])
	}
	fields := strings.Fields(rest)
	return len(fields) > 0 && fields[0] == "AXSheet"
}

func treeHasMacFilePanel(text string) bool {
	for _, line := range strings.Split(text, "\n") {
		if isMacFilePanelTreeLine(line) {
			return true
		}
	}
	return false
}

func isTruncatedMacSheetRead(result json.RawMessage) bool {
	var state struct {
		IsError bool `json:"isError"`
		Content []struct {
			Type string `json:"type"`
			Text string `json:"text"`
		} `json:"content"`
		Structured struct {
			Truncated bool   `json:"truncated"`
			Degraded  string `json:"degraded_reason"`
			Tree      string `json:"tree_markdown"`
			Elements  []struct {
				Role string `json:"role"`
			} `json:"elements"`
		} `json:"structuredContent"`
	}
	if json.Unmarshal(result, &state) != nil || state.IsError {
		return false
	}
	if !state.Structured.Truncated && state.Structured.Degraded == "" {
		return false
	}
	for _, el := range state.Structured.Elements {
		if el.Role == "AXSheet" {
			return true
		}
	}
	if treeHasMacFilePanel(state.Structured.Tree) {
		return true
	}
	for _, part := range state.Content {
		if part.Type == "text" && treeHasMacFilePanel(part.Text) {
			return true
		}
	}
	return false
}

func rawContentContains(parts []json.RawMessage, needle string) bool {
	for _, raw := range parts {
		var part struct {
			Type string `json:"type"`
			Text string `json:"text"`
		}
		if json.Unmarshal(raw, &part) == nil && part.Type == "text" && strings.Contains(part.Text, needle) {
			return true
		}
	}
	return false
}

func resultTextContains(result json.RawMessage, needle string) bool {
	var reply struct {
		Content []json.RawMessage `json:"content"`
	}
	return json.Unmarshal(result, &reply) == nil && rawContentContains(reply.Content, needle)
}

func isAXUnresolvedBackgroundRefusal(result json.RawMessage) bool {
	if !failed(result) {
		return false
	}
	var reply cuaResult
	if json.Unmarshal(result, &reply) != nil {
		return false
	}
	if reply.Structured.Effect != "" && reply.Structured.Effect != "refused" {
		return false
	}
	return reply.Structured.Code == "off_space_or_ax_unresolved" || reply.Structured.Error.Code == "off_space_or_ax_unresolved"
}

func isMenuBarOutsideWindowError(result json.RawMessage) bool {
	if !failed(result) {
		return false
	}
	var reply cuaResult
	if json.Unmarshal(result, &reply) != nil {
		return false
	}
	if reply.Structured.Code == "element_outside_target_window" && (reply.Structured.Effect == "" || reply.Structured.Effect == "refused") {
		return true
	}
	if reply.Structured.Code != "" || reply.Structured.Effect != "" {
		return false
	}
	return strings.Contains(string(result), "Background input refused (element_outside_target_window)")
}

func isDoubleClickFallbackError(result json.RawMessage) bool {
	if !failed(result) {
		return false
	}
	var reply cuaResult
	if json.Unmarshal(result, &reply) == nil && reply.Structured.Effect == "refused" {
		if reply.Structured.Code == "cannot_resolve_screen_center" || reply.Structured.Code == "element_frame_unavailable" {
			return true
		}
	}
	return strings.Contains(string(result), "AXOpen returned -25205")
}

// An unconfirmed focus write must keep its outcome when the driver receipt is compacted.
func editorFocusError(result json.RawMessage) error {
	var reply cuaResult
	if json.Unmarshal(result, &reply) == nil && reply.IsError {
		switch {
		case reply.Structured.Code == "editor_focus_refused" && reply.Structured.Effect == "refused":
			return errEditorFocusRefused
		case reply.Structured.Code == "focus_unconfirmed" && reply.Structured.Effect == "unverifiable":
			return errEditorFocusUnconfirmed
		}
	}
	return nil
}

var (
	errEditorFocusRefused     = fmt.Errorf("editor focus was refused before dispatch: %w", errNotSent)
	errEditorFocusUnconfirmed = fmt.Errorf("editor focus could not be verified after dispatch: %w", errOutcomeUnknown)
)

const windowsPostMessageHotkeyNote = "NOTE: Windows background PostMessage hotkeys do not update WinUI 3 keyboard modifier state and may be ignored or treated as a bare key (for example, Ctrl+S triggering plain S instead of Save). Verify from the updated window state that the expected shortcut took effect; if not, click the visible toolbar or menu control (such as the Save button or File menu)."

func nonEmptyStringCount(raw any) int {
	count := 0
	switch items := raw.(type) {
	case []any:
		for _, item := range items {
			if s, ok := item.(string); ok && strings.TrimSpace(s) != "" {
				count++
			}
		}
	case []string:
		for _, s := range items {
			if strings.TrimSpace(s) != "" {
				count++
			}
		}
	}
	return count
}

func isChordKeyString(raw any) bool {
	s, ok := raw.(string)
	if !ok {
		return false
	}
	trimmed := strings.TrimSpace(s)
	if trimmed == "" || trimmed == "+" || !strings.Contains(trimmed, "+") {
		return false
	}
	trailingPlus := strings.HasSuffix(trimmed, "++")
	body := trimmed
	if trailingPlus {
		body = strings.TrimSuffix(trimmed, "+")
	}
	rawParts := strings.Split(body, "+")
	if trailingPlus && len(rawParts) > 0 {
		rawParts[len(rawParts)-1] = "+"
	}
	parts := 0
	for _, seg := range rawParts {
		if strings.TrimSpace(seg) != "" {
			parts++
		}
	}
	return parts >= 2
}

func isWindowsPostMessageHotkey(goos, name string, arguments map[string]any, result json.RawMessage) bool {
	if goos != "windows" || failed(result) {
		return false
	}
	switch name {
	case "hotkey":
		if nonEmptyStringCount(arguments["keys"]) < 2 {
			return false
		}
	case "press_key":
		if nonEmptyStringCount(arguments["modifiers"]) == 0 && !isChordKeyString(arguments["key"]) {
			return false
		}
	default:
		return false
	}
	return resultTextContains(result, "via PostMessage")
}

// annotateInputResult adds the notes that tell the Agent why a sent call had
// no useful effect.
func (c *cuaSession) annotateInputResult(name string, result json.RawMessage) json.RawMessage {
	if (failed(result) || bytes.Contains(result, []byte(`"degraded_reason"`))) && c.checkDesktop() != nil {
		// The screen locked during the call, as during a long script.
		result = withNote(result, "COMPUTER_DESKTOP_LOCKED: the screen locked during this call, so the steps after that failed. Tell the user and stop until they unlock it; do not try other routes.")
	}
	if runtime.GOOS == "darwin" && (name == "click" || name == "invoke_menu") {
		// TextEdit's text view refuses AXPress, and a menu item whose title
		// changed since the read is not found; the Agent retried both.
		if name == "click" && strings.Contains(string(result), "AXPress) returned -25206") {
			result = withNote(result, "This element does not take a press. To type into the focused text area, call await v.type('text') or await ui.computer.type_text({pid, text: '...'}); to replace all text, call await v.hotkey(['cmd','a']) first.")
		} else if name == "click" && strings.Contains(string(result), "Element does not advertise AXPress") && strings.Contains(string(result), "AXOpen") {
			result = withNote(result, "This file-list item does not take AXPress. In an Open/Save dialog, prefer await app.openSheet(fullPath) / await app.saveSheet(fullPath) or press Cmd+Shift+G to jump directly to the path.")
		} else if strings.Contains(string(result), "invoke_menu: path segment") {
			result = withNote(result, "The menu item was not found by that exact title. Check the listed items first: if this is a toggle (for example, \"Make Rich Text\" appearing instead of \"Make Plain Text\"), the target mode may already be active—do not blindly send its toggle shortcut. Otherwise retry with the exact listed label or send the item's keyboard shortcut.")
		}
	}
	return result
}

// rereadWindow reads a window again when the first read cannot stand: a
// rejected delta, a picked window that closed, an empty sheet, or a tree that
// was not readable in time.
func (c *cuaSession) rereadWindow(ctx context.Context, name string, arguments map[string]any, result json.RawMessage, err error, owner any, picked []listedWindow, textRead bool) (json.RawMessage, error) {
	var reply cuaResult
	since, _ := arguments["since"].(string)
	if err == nil && name == "get_window_state" && since != "" &&
		json.Unmarshal(result, &reply) == nil && reply.IsError &&
		reply.Structured.Tool == name && reply.Structured.Code == "typed_output_mismatch" &&
		reply.Structured.Detail == "returned_element_count does not match elements" {
		// Cua 0.35.4 can reject its own delta-tree count. Read the same window
		// once without the delta baseline; never replay an input or a lost call.
		delete(arguments, "since")
		result, err = c.client.request(ctx, "tools/call", map[string]any{"name": name, "arguments": arguments})
	}
	if err == nil && picked != nil && cuaWindowNotFound(result) {
		// The picked window closed before the read, as a Go to Folder sheet
		// does after Return. Read the app's window again.
		if owner == nil {
			top, topErr := c.topWindow(ctx, arguments["pid"])
			if topErr == nil && top != nil && top.WindowID != arguments["window_id"] {
				owner = top.WindowID
			}
		}
		if owner != nil {
			arguments["window_id"] = owner
			result, err = c.client.request(ctx, "tools/call", map[string]any{"name": name, "arguments": arguments})
			owner = nil
		}
	}
	var read cuaResult
	if err == nil && picked != nil && json.Unmarshal(result, &read) == nil && !read.IsError && read.Structured.Degraded == "" {
		// A readable focused ordinary window becomes the app's key window, so a
		// later empty sheet falls back to the document it belongs to. Never
		// record a layer-3 floating panel as c.focus[pid].window because
		// list_windows omits layer-3 panels and would drop the baseline.
		chosenWid := arguments["window_id"].(float64)
		chosenIdx := slices.IndexFunc(picked, func(item listedWindow) bool { return item.WindowID == chosenWid })
		if chosenIdx < 0 || picked[chosenIdx].Layer != floatingPanelLayer {
			c.record(int(arguments["pid"].(float64)), chosenWid, picked)
		} else {
			// Record the surfaced layer-3 floating panel as known without replacing
			// c.focus[pid].window, so it surfaces once instead of hijacking every
			// subsequent read while preserving the primary key-window baseline.
			c.markFocusKnown(int(arguments["pid"].(float64)), chosenWid)
		}
	}
	read = cuaResult{}
	if err == nil && owner != nil && json.Unmarshal(result, &read) == nil && !read.IsError && read.Structured.Degraded != "" {
		unresolvedSheetOverlay := runtime.GOOS == "darwin" && read.Structured.Degraded == "ax_window_unresolved"
		arguments["window_id"] = owner
		result, err = c.client.request(ctx, "tools/call", map[string]any{"name": name, "arguments": arguments})
		if err == nil && unresolvedSheetOverlay && name == "get_window_state" && since == "" && len(picked) > 2 && !isMacSheetHostState(result) {
			if hostWid, hostRes := c.findMacSheetHostWindow(ctx, arguments, picked, owner); hostWid > 0 && hostRes != nil {
				arguments["window_id"] = hostWid
				result = hostRes
			}
		}
		read = cuaResult{}
	}
	if err == nil && runtime.GOOS == "darwin" && name == "get_window_state" && since == "" && arguments["max_depth"] == nil && arguments["query"] == nil && isTruncatedMacSheetRead(result) {
		c.markSheetHost(arguments["pid"], arguments["window_id"])
		// Full-depth Save/Open sheets walk deep AXOutline/AXBrowser file lists
		// and time out or truncate before reaching Save/Cancel. Retry once with
		// max_depth: 3 to surface the sheet controls cleanly.
		retry := maps.Clone(arguments)
		retry["max_depth"] = float64(macSheetShallowDepth)
		retry["timeout_ms"] = float64(macSheetShallowTimeoutMs)
		if again, againErr := c.client.request(ctx, "tools/call", map[string]any{"name": name, "arguments": retry}); againErr == nil && !failed(again) {
			var reread cuaResult
			if json.Unmarshal(again, &reread) == nil && reread.Structured.Degraded == "" {
				result = again
			}
		}
	} else if err == nil && runtime.GOOS == "darwin" && name == "get_window_state" && arguments["include_accessibility_tree"] != false {
		if isMacSheetHostState(result) {
			c.markSheetHost(arguments["pid"], arguments["window_id"])
		} else if c.isSheetHost(arguments["pid"], arguments["window_id"]) {
			var check cuaResult
			if json.Unmarshal(result, &check) == nil && !check.IsError && check.Structured.Degraded == "" {
				c.clearSheetHost(arguments["window_id"])
				if maxDepth, hasMD := asFloat64(arguments["max_depth"]); hasMD && maxDepth == float64(macSheetShallowDepth) && arguments["query"] == nil {
					// The attached sheet closed; re-read at full depth (~50ms)
					// so the caller sees the full post-sheet document window.
					fullArgs := maps.Clone(arguments)
					delete(fullArgs, "max_depth")
					fullArgs["timeout_ms"] = float64(windowReadTimeoutMs)
					if fullRes, fullErr := c.client.request(ctx, "tools/call", map[string]any{"name": name, "arguments": fullArgs}); fullErr == nil && !failed(fullRes) {
						var fullCheck cuaResult
						if json.Unmarshal(fullRes, &fullCheck) == nil && fullCheck.Structured.Degraded == "" {
							result = fullRes
						}
					}
				}
			}
		}
	}
	read = cuaResult{}
	if err == nil && textRead && json.Unmarshal(result, &read) == nil && !read.IsError && read.Structured.Degraded != "" {
		if runtime.GOOS == "darwin" && read.Structured.Degraded == "ax_window_unresolved" {
			c.setWindowAXUnresolved(arguments["window_id"], true)
			if arguments["pid"] != nil && arguments["window_id"] != nil && !c.isWindowOtherSpace(arguments["window_id"]) && !c.isWindowOffscreen(arguments["window_id"]) {
				// Refresh window Space/visibility state before sleeping or taking
				// a screenshot when a window moved to another Space or was hidden.
				_, _ = c.appWindows(ctx, arguments["pid"])
			}
			if c.isWindowOtherSpace(arguments["window_id"]) || c.isWindowOffscreen(arguments["window_id"]) {
				// Other-Space and off-screen windows have no AX surface until
				// surfaced; skip the 400 ms retry and screenshot-only capture so
				// finishInput immediately attaches _meta.window_other_space /
				// _meta.window_auto_surface or _meta.window_offscreen.
				return result, nil
			}
		}
		// A tree that was only slow to walk, or not yet rebuilt after an
		// input, is still text: read it once more with a longer budget. Only
		// a window that is still unreadable then is shown as pixels.
		if sleepContext(ctx, windowRetryDelay) == nil {
			retry := maps.Clone(arguments)
			retry["timeout_ms"] = float64(windowRetryTimeoutMs)
			if again, againErr := c.client.request(ctx, "tools/call", map[string]any{"name": name, "arguments": retry}); againErr == nil {
				var reread cuaResult
				if json.Unmarshal(again, &reread) == nil && !reread.IsError && reread.Structured.Degraded == "" {
					result, read = again, reread
				}
			}
		}
		if read.Structured.Degraded != "" {
			origDegraded := read.Structured.Degraded
			if runtime.GOOS == "darwin" && origDegraded == "ax_window_unresolved" {
				c.setWindowAXUnresolved(arguments["window_id"], true)
			}
			regArgs := maps.Clone(arguments)
			delete(regArgs, "include_screenshot")
			if runtime.GOOS == "darwin" {
				// Register the pixel frame via screenshot-only read so
				// cua-driver does not return another observation-only AX error.
				regArgs["include_accessibility_tree"] = false
				delete(regArgs, "tree_format")
				delete(regArgs, "since")
				delete(regArgs, "max_depth")
				delete(regArgs, "max_elements")
				delete(regArgs, "query")
			}
			if reg, regErr := c.client.request(ctx, "tools/call", map[string]any{"name": name, "arguments": regArgs}); regErr != nil {
				result, err = reg, regErr
			} else if !failed(reg) {
				result = withDegradedReason(reg, origDegraded)
				if runtime.GOOS == "darwin" {
					arguments["include_accessibility_tree"] = false
				}
			}
			if err == nil && runtime.GOOS == "darwin" && origDegraded == "ax_window_unresolved" && owner == nil && arguments["pid"] != nil && arguments["window_id"] != nil && c.hasWinKnown(arguments["pid"]) && !c.isWindowOtherSpace(arguments["window_id"]) && !c.isWindowOffscreen(arguments["window_id"]) {
				if hostWid := c.probeMacSheetHostForUnresolvedWindow(ctx, arguments["pid"], arguments["window_id"], arguments["session"]); hostWid > 0 {
					result = withNote(result, fmt.Sprintf("Sheet controls for this dialog are attached to host window_id=%v; observe or act on window_id=%v (or use await app.saveSheet(path) / await app.openSheet(path)).", hostWid, hostWid))
				}
			}
		}
	}
	if err == nil && runtime.GOOS == "darwin" && name == "get_window_state" && arguments["include_accessibility_tree"] != false {
		var check cuaResult
		if json.Unmarshal(result, &check) == nil && !check.IsError {
			if check.Structured.Degraded == "ax_window_unresolved" {
				c.setWindowAXUnresolved(arguments["window_id"], true)
				if !textRead && arguments["pid"] != nil && arguments["window_id"] != nil && !c.isWindowOtherSpace(arguments["window_id"]) && !c.isWindowOffscreen(arguments["window_id"]) && c.hasWinKnown(arguments["pid"]) {
					// Window already known to this session may have moved to
					// another Space since the last list_windows call.
					_, _ = c.appWindows(ctx, arguments["pid"])
				}
				if !textRead && arguments["include_screenshot"] != false && arguments["display_only"] != true && arguments["window_id"] != nil && !c.isWindowOffscreen(arguments["window_id"]) && !c.isWindowOtherSpace(arguments["window_id"]) {
					// cua-driver marks ax_window_unresolved responses
					// observation-only without registering a pixel frame, causing
					// immediate click(x,y) calls to fail with "No screenshot of
					// window X in this session". Register the pixel frame via a
					// screenshot-only read.
					regArgs := map[string]any{
						"pid":                        arguments["pid"],
						"window_id":                  arguments["window_id"],
						"session":                    arguments["session"],
						"include_accessibility_tree": false,
					}
					if reg, regErr := c.client.request(ctx, "tools/call", map[string]any{"name": name, "arguments": regArgs}); regErr == nil && !failed(reg) {
						result = withDegradedReason(reg, check.Structured.Degraded)
					}
				}
			} else if check.Structured.Degraded == "" {
				c.setWindowAXUnresolved(arguments["window_id"], false)
			}
		}
	}
	// Mixture-of-Grounding: when a default text-only full window read returns a
	// live snapshot with zero non-chrome content controls (such as a custom-drawn
	// canvas, OpenGL/Metal viewport, or image/PDF surface), attach a single
	// screenshot in the same call so the model does not burn an extra turn.
	if err == nil && textRead && name == "get_window_state" &&
		(runtime.GOOS == "darwin" || runtime.GOOS == "windows") &&
		arguments["window_id"] != nil && arguments["since"] == nil &&
		arguments["query"] == nil && arguments["max_depth"] == nil &&
		arguments["display_only"] != true &&
		!c.isWindowOtherSpace(arguments["window_id"]) &&
		!c.isWindowOffscreen(arguments["window_id"]) &&
		isSparseChromeOnlyWindowTree(result) {
		maxEl, hasMaxEl := asFloat64(arguments["max_elements"])
		if hasMaxEl && maxEl > 0 && maxEl < 500 {
			return result, err
		}
		shotArgs := map[string]any{
			"pid":                        arguments["pid"],
			"window_id":                  arguments["window_id"],
			"session":                    arguments["session"],
			"include_accessibility_tree": false,
			"include_screenshot":         true,
		}
		if shot, shotErr := c.client.request(ctx, "tools/call", map[string]any{"name": name, "arguments": shotArgs}); shotErr == nil && !failed(shot) {
			result = mergeScreenshotIntoWindowState(result, shot)
		}
	}
	return result, err
}

// finishInput records what the call changed and shapes its result for the
// Agent.
func (c *cuaSession) finishInput(ctx context.Context, name string, arguments map[string]any, appKeys, namedWindow bool, visual string, result json.RawMessage, err error) (json.RawMessage, error) {
	if (inputTools[name] || appKeys) && runtime.GOOS == "darwin" {
		c.stampInput(arguments["pid"])
	}
	if c.uiFeatures().SettleV2 && err == nil && (inputTools[name] || appKeys || name == "launch_app") {
		c.deferActionSettle(name, arguments, appKeys)
	}
	if name == "bring_to_front" && runtime.GOOS == "darwin" && err == nil && !failed(result) {
		// The Agent chose this app; later inputs may bring their apps
		// forward from it.
		if front, frontErr := frontmostPID(ctx); frontErr == nil && arguments["pid"] == float64(front) {
			c.mu.Lock()
			c.leased = front
			c.mu.Unlock()
			var targetWid float64
			if window, ok := arguments["window_id"].(float64); ok {
				targetWid = window
				c.remember(ctx, front, window)
			}
			// Bringing an app forward on macOS un-hides its NSPanel utility
			// panels (hidesOnDeactivate); surface any visible floating panel so
			// the Agent immediately sees its window_id without toggling it off.
			if panels, panelErr := modalPanels(c.authorizeMacAX(ctx, front), front); panelErr == nil {
				c.mu.Lock()
				var prevPanels map[float64]bool
				if c.panelKnown != nil {
					prevPanels = c.panelKnown[front]
				}
				currentPanels := map[float64]bool{}
				var notes []string
				for _, panel := range panels {
					if !isListableMacFloatingPanel(panel, front, "") {
						continue
					}
					currentPanels[panel.WindowID] = true
					if panel.WindowID == targetWid {
						continue
					}
					if prevPanels != nil && !prevPanels[panel.WindowID] {
						notes = append(notes, fmt.Sprintf("NEW_FLOATING_PANEL window_id=%v title=%q", panel.WindowID, panel.Title))
					} else {
						notes = append(notes, fmt.Sprintf("FLOATING_PANEL_VISIBLE window_id=%v title=%q", panel.WindowID, panel.Title))
					}
				}
				if c.panelKnown == nil {
					c.panelKnown = map[int]map[float64]bool{}
				}
				c.panelKnown[front] = currentPanels
				c.mu.Unlock()
				for _, note := range notes {
					result = withNote(result, note)
				}
			}
		}
	}
	if err == nil && c.targetOS() == "windows" && !failed(result) && (name == "list_windows" || name == "launch_app") {
		c.recordWindowsKnown(name, arguments, result)
	}
	var panelState panelProbeResult
	panelsAttemptedPID := 0
	if err == nil && runtime.GOOS == "darwin" && !failed(result) && name == "list_windows" {
		appFilter, _ := arguments["app"].(string)
		if arguments["pid"] == nil && strings.TrimSpace(appFilter) != "" && listWindowsCount(result) == 0 {
			// On localized macOS (where WindowServer owner names are localized
			// instead of English bundle names), fall back to Launch Services PID
			// lookup so list_windows({app}) finds the running app.
			resolvedPID := 0
			if pid, pidErr := lookupRunningAppPID(ctx, appFilter); pidErr == nil && pid > 0 {
				resolvedPID = pid
			} else if bundlePath := appPathByName(ctx, appFilter); bundlePath != "" {
				if pid, pidErr := lookupRunningAppPID(ctx, bundlePath); pidErr == nil && pid > 0 {
					resolvedPID = pid
				}
			}
			if resolvedPID > 0 {
				retryArgs := map[string]any{"pid": float64(resolvedPID), "session": c.label}
				if v, ok := arguments["on_screen_only"]; ok {
					retryArgs["on_screen_only"] = v
				}
				if retryRes, retryErr := c.client.request(ctx, "tools/call", map[string]any{"name": "list_windows", "arguments": retryArgs}); retryErr == nil && !failed(retryRes) && listWindowsCount(retryRes) > 0 {
					result = retryRes
				}
			}
		}
		targetPID := singleListedPID(result, arguments)
		if targetPID > 0 {
			panelsAttemptedPID = targetPID
			panelState.attempted = true
			if panels, panelErr := c.readModalPanels(ctx, targetPID); panelErr == nil {
				panelState.panels = panels
				panelState.ok = true
				result = appendMacFloatingPanels(result, targetPID, panels)
			}
		} else if arguments["pid"] == nil && strings.TrimSpace(appFilter) == "" {
			if panels, panelErr := allFloatingPanels(ctx); panelErr == nil && len(panels) > 0 {
				result = appendMacFloatingPanels(result, 0, panels)
			}
		}
		// Record ordinary windows before filterMacListWindows omits minimized
		// or hidden documents so restoring one later never false-positives
		// as NEW_OWNED_WINDOW.
		c.recordWindowsKnown(name, arguments, result)
		var vis macWindowVisibility
		result, vis = filterMacListWindowsWithHelperPID(ctx, result, arguments, c.windowShare.helperPID())
		c.recordMacVisibility(vis)
		if panelState.ok {
			c.recordPanelsKnown(targetPID, panelState.panels)
		}
	}
	if err == nil && name == "get_window_state" && !failed(result) && c.targetOS() == "windows" {
		result = c.normalizeWindowsWindowState(arguments["pid"], arguments["window_id"], result)
	}
	if err == nil && name == "get_window_state" && arguments["include_accessibility_tree"] != false {
		if c.op != nil {
			c.op.reads.observe(result)
		}
		c.readAgentChromeWindow(arguments["pid"], arguments["window_id"])
	}
	if name == "get_window_state" {
		if probe, ok := ctx.Value(batchReadProbeKey{}).(*batchReadProbe); ok && probe != nil {
			probe.observe(result, err)
		}
	}
	if err == nil && name == "get_window_state" && !failed(result) {
		result = cleanWindowStateResult(result, c.targetOS() == "darwin")
		result = compactDiffResult(result)
		if arguments["include_accessibility_tree"] != false {
			if _, _, _, held := c.agentChromeTabWindow(arguments["pid"], arguments["window_id"]); held {
				queryText, _ := arguments["query"].(string)
				result = c.annotateAgentBrowserBotWall(arguments["pid"], arguments["window_id"], result, strings.TrimSpace(queryText) != "")
			}
		}
		if runtime.GOOS == "darwin" || runtime.GOOS == "windows" {
			var scale windowCoordScale
			var sawImage bool
			result, scale, sawImage = normalizeWindowScreenshot(result)
			if sawImage && arguments["display_only"] != true {
				c.setCoordScale(arguments["pid"], arguments["window_id"], scale)
			}
		}
		if runtime.GOOS == "darwin" && c.isWindowOtherSpace(arguments["window_id"]) {
			own, ownErr := c.isAgentChrome(ctx, arguments["pid"], arguments["window_id"])
			if ownErr == nil && own {
				result = withNote(result, "NOTE: the Computer's own browser window is on another macOS desktop (Space); macOS does not expose its accessibility tree there until the user moves it to the active desktop.")
			} else {
				axUnresolved := c.isWindowAXUnresolved(arguments["window_id"])
				canAutoSurface := false
				if ownErr == nil && !own && axUnresolved {
					if pidVal, ok := asFloat64(arguments["pid"]); ok && pidVal > 0 {
						if _, frontErr := c.checkFront(ctx, int(pidVal)); frontErr == nil {
							canAutoSurface = true
						}
					}
				}
				result = withWindowOtherSpace(result, axUnresolved, canAutoSurface)
				result = withNote(result, fmt.Sprintf("NOTE: window %v is open on another macOS desktop (Space). macOS Accessibility does not expose UI trees across Spaces until its desktop is active; call bring_to_front({pid, window_id}) (or app.bring_to_front()) to switch to its desktop and inspect its full accessibility tree.", arguments["window_id"]))
			}
		} else if runtime.GOOS == "darwin" && c.isWindowOffscreen(arguments["window_id"]) {
			result = withWindowOffscreen(result)
			result = withNote(result, fmt.Sprintf("WARNING: window %v is currently off-screen (hidden or minimized). Its accessibility tree may be empty and screenshot blank; call list_windows({}) to check visible windows.", arguments["window_id"]))
		} else if runtime.GOOS == "darwin" && arguments["include_accessibility_tree"] != false && arguments["window_id"] != nil && isEmptyWindowStateResult(result) {
			if pidVal, okP := asFloat64(arguments["pid"]); okP && pidVal > 0 {
				if widVal, okW := asFloat64(arguments["window_id"]); okW && widVal > 0 {
					if windows, winErr := c.appWindows(ctx, pidVal); winErr == nil {
						stillListed := slices.ContainsFunc(windows, func(item listedWindow) bool { return item.WindowID == widVal })
						panelVerified := true
						if !stillListed {
							panels, panelErr := c.probeModalPanels(ctx, int(pidVal))
							panelState = panelProbeResult{attempted: true, ok: panelErr == nil, panels: panels}
							panelsAttemptedPID = int(pidVal)
							if panelErr != nil {
								// Fail closed: do not classify a layer-3/layer-8 panel
								// as closed when modalPanels could not be queried.
								panelVerified = false
							} else {
								stillListed = slices.ContainsFunc(panels, func(p modalPanel) bool { return p.WindowID == widVal })
							}
						}
						if panelVerified && !stillListed {
							result = withWindowClosed(result)
							result = withNote(result, fmt.Sprintf("WARNING: window %v is no longer open (app pid %d currently has %d open window(s)). Call list_windows({pid: %d}) or send hotkey({pid: %d, keys: [\"cmd\",\"n\"]}) to open a new window.", arguments["window_id"], int(pidVal), len(windows), int(pidVal), int(pidVal)))
						}
					}
				}
			}
		}
		var degraded struct {
			Structured struct {
				Degraded string `json:"degraded_reason"`
			} `json:"structuredContent"`
		}
		if json.Unmarshal(result, &degraded) == nil {
			if reason := strings.TrimSpace(degraded.Structured.Degraded); reason != "" {
				result = withDegradedReason(result, reason)
			}
		}
	}
	postMessageHotkey := err == nil && ctx.Value(cuaInternalInput{}) == nil && isWindowsPostMessageHotkey(runtime.GOOS, name, arguments, result)
	var confirmedDialogIDs []uint32
	didReadback := false
	if err == nil && inputTools[name] && ctx.Value(cuaInternalInput{}) == nil && (c.targetOS() != "darwin" || namedWindow) {
		var probed panelProbeResult
		result, confirmedDialogIDs, probed = c.withWindowState(ctx, name, arguments, result, visual)
		didReadback = true
		if probed.attempted {
			panelState = probed
			if p, ok := asFloat64(arguments["pid"]); ok && p > 0 {
				panelsAttemptedPID = int(p)
			}
		}
	}
	if postMessageHotkey {
		result = withNote(result, windowsPostMessageHotkeyNote)
	}
	if err == nil && !didReadback && runtime.GOOS == "darwin" && name == "click" && !failed(result) && resultTextContains(result, "AXMenuBarItem") {
		result = withNote(result, "This click opened a menu bar menu, and the app takes no other input until it closes: click a menu item from the latest read, or press_key escape with only pid.")
	}
	if err == nil && (name == "get_window_state" || name == "list_windows" || inputTools[name]) && ctx.Value(cuaInternalInput{}) == nil && !failed(result) {
		if name == "list_windows" {
			if appFilter, _ := arguments["app"].(string); strings.TrimSpace(appFilter) != "" {
				var listed struct {
					Structured struct {
						Windows []json.RawMessage `json:"windows"`
					} `json:"structuredContent"`
				}
				if json.Unmarshal(result, &listed) == nil && len(listed.Structured.Windows) == 0 {
					result = withNote(result, fmt.Sprintf("No windows matched app=%q. Process names can differ from window titles; call list_windows({}) without an app filter and match by window title instead.", appFilter))
				}
			}
		}
		var note string
		var modalIDs []uint32
		waitPoll := name == "get_window_state" && ctx.Value(cuaWaitPollKey{}) == true
		if panelState.ok {
			note, modalIDs = modalPanelInfoFrom(panelState.panels, arguments["window_id"])
		} else if !waitPoll {
			if p, ok := arguments["pid"].(float64); ok && p > 0 && int(p) != panelsAttemptedPID {
				panelState.attempted = true
				if panels, panelErr := c.readModalPanels(ctx, int(p)); panelErr == nil {
					panelState.panels = panels
					panelState.ok = true
					note, modalIDs = modalPanelInfoFrom(panels, arguments["window_id"])
				}
			}
		}
		if name == "get_window_state" && panelState.attempted {
			if probe, ok := ctx.Value(batchReadProbeKey{}).(*batchReadProbe); ok && probe != nil {
				probe.panelState = panelState
			}
		}
		if note != "" {
			result = withNote(result, note)
		}
		// Confirmed layer-8 modal panels always take precedence over confirmed
		// layer-0 AX modal dialogs/sheets in _meta.modal_window_ids.
		if len(modalIDs) > 0 || len(confirmedDialogIDs) > 0 {
			ordered := make([]uint32, 0, len(modalIDs)+len(confirmedDialogIDs))
			ordered = append(ordered, modalIDs...)
			ordered = append(ordered, confirmedDialogIDs...)
			if runtime.GOOS == "darwin" && len(modalIDs) > 0 {
				modalPID := panelsAttemptedPID
				if modalPID <= 0 {
					if p, ok := asFloat64(arguments["pid"]); ok && p > 0 {
						modalPID = int(p)
					}
				}
				if modalPID > 0 {
					c.recordKnownModals(modalPID, modalIDs)
				}
			}
			result = withModalWindowIDs(result, ordered)
		}
	}
	if err == nil && name == "run_script" {
		result = compactScriptResult(result)
	}
	if err == nil && textResultTools[name] {
		result = withWindowGeometry(result)
		result = withoutStructured(result)
	}
	if err == nil {
		// Window reads, desktop reads and the read after a batch all carry
		// screenshots; results without one pass through unchanged.
		result = compactScreenshots(result)
	}
	return result, err
}

// textResultTools are the Cua tools whose text content says all their
// structuredContent does. Claude Code shows a result's structuredContent as
// JSON in place of its text, so a window read reached the model as escaped
// Markdown wrapped in capture metadata, and a script's result as its full
// call log. list_windows keeps it: its text only counts the windows.
var textResultTools = map[string]bool{"get_window_state": true, "run_script": true, "click": true, "double_click": true, "right_click": true,
	"drag": true, "scroll": true, "type_text": true, "set_value": true, "press_key": true, "hotkey": true, "invoke_menu": true}

// applyDefaultWindowStateArgs configures full get_window_state arguments on
// macOS and Windows, including tree_format="both" on non-diff tree reads so
// structured element bounds are available for chrome button annotation and
// desktop control zoom before withoutStructured strips structuredContent.
func applyDefaultWindowStateArgs(goos string, arguments map[string]any) (textRead bool) {
	if goos != "darwin" && goos != "windows" {
		return false
	}
	if _, ok := arguments["include_screenshot"]; !ok && arguments["include_accessibility_tree"] != false {
		arguments["include_screenshot"], textRead = false, true
	}
	if arguments["include_accessibility_tree"] != false {
		if _, hasFormat := arguments["tree_format"]; !hasFormat {
			if since, _ := arguments["since"].(string); since == "" {
				arguments["tree_format"] = "both"
			}
		}
	}
	if _, ok := arguments["max_elements"]; !ok {
		arguments["max_elements"] = float64(500)
	}
	if _, ok := arguments["timeout_ms"]; !ok {
		arguments["timeout_ms"] = float64(windowReadTimeoutMs)
	}
	return textRead
}

type windowElementGeometry struct {
	Index int     `json:"i"`
	X     float64 `json:"x"`
	Y     float64 `json:"y"`
	W     float64 `json:"w"`
	H     float64 `json:"h"`
}

type windowGeometry struct {
	SnapshotID string                  `json:"snapshot_id"`
	Bounds     cuaWindowBounds         `json:"window_bounds"`
	Elements   []windowElementGeometry `json:"elements"`
}

// withWindowGeometry copies compact snapshot element bounding boxes from
// structuredContent into internal _window_geometry before withoutStructured
// strips structuredContent for text-first tool clients. uiExecution consumes
// and strips _window_geometry before guest code or the model sees the reply.
func withWindowGeometry(result json.RawMessage) json.RawMessage {
	var parsed struct {
		IsError    bool `json:"isError"`
		Structured struct {
			SnapshotID   string             `json:"snapshot_id"`
			WindowBounds *cuaWindowBounds   `json:"window_bounds"`
			Elements     []cuaElementRecord `json:"elements"`
		} `json:"structuredContent"`
	}
	if json.Unmarshal(result, &parsed) != nil || parsed.IsError || parsed.Structured.SnapshotID == "" || parsed.Structured.WindowBounds == nil {
		return result
	}
	if parsed.Structured.WindowBounds.Width <= 0 || parsed.Structured.WindowBounds.Height <= 0 {
		return result
	}
	elems := make([]windowElementGeometry, 0, len(parsed.Structured.Elements))
	for _, el := range parsed.Structured.Elements {
		if el.Frame == nil || el.Frame.W <= 0 || el.Frame.H <= 0 {
			continue
		}
		elems = append(elems, windowElementGeometry{
			Index: el.ElementIndex,
			X:     el.Frame.X,
			Y:     el.Frame.Y,
			W:     el.Frame.W,
			H:     el.Frame.H,
		})
	}
	var reply map[string]json.RawMessage
	if json.Unmarshal(result, &reply) != nil {
		return result
	}
	encodedGeom, err := json.Marshal(windowGeometry{
		SnapshotID: parsed.Structured.SnapshotID,
		Bounds:     *parsed.Structured.WindowBounds,
		Elements:   elems,
	})
	if err != nil {
		return result
	}
	reply["_window_geometry"] = encodedGeom
	out, err := json.Marshal(reply)
	if err != nil {
		return result
	}
	return out
}

// withoutStructured drops a result's structuredContent.
func withoutStructured(result json.RawMessage) json.RawMessage {
	var reply map[string]json.RawMessage
	if json.Unmarshal(result, &reply) != nil || reply["structuredContent"] == nil {
		return result
	}
	delete(reply, "structuredContent")
	if encoded, err := json.Marshal(reply); err == nil {
		return encoded
	}
	return result
}

// stampInput records that the Agent just sent input to the app pid.
func (c *cuaSession) stampInput(pid any) {
	number, ok := pid.(float64)
	if !ok {
		return
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.input == nil {
		c.input = map[int]time.Time{}
	}
	c.input[int(number)] = time.Now()
}

// errUnconfirmedSession reports a start_session reply that does not prove
// the owned session.
var errUnconfirmedSession = errors.New("Cua did not confirm the owned session")

// startSession starts the window ("auto") or desktop Cua session once.
func (c *cuaSession) startSession(ctx context.Context, scope string) error {
	label := c.label
	if scope == "desktop" {
		label = c.desktopLabel()
	}
	c.mu.Lock()
	started := c.started
	if scope == "desktop" {
		started = c.desktop
	}
	ended := c.ended
	if !ended && !started {
		// The same transport must retain cleanup authority even if the start
		// response is lost after the driver accepted it.
		if scope == "desktop" {
			c.desktop = true
		} else {
			c.started = true
		}
	}
	c.mu.Unlock()
	if ended {
		return errors.New("Cua Operation session has ended")
	}
	if started {
		return nil
	}
	if runtime.GOOS == "darwin" && scope != "desktop" && c.op != nil && c.op.manager != nil && strings.TrimSpace(c.op.manager.options.CuaPath) != "" {
		warmupMacCGQueryAsync()
	}
	captureScope := scope
	if runtime.GOOS == "darwin" && scope != "desktop" {
		captureScope = "window"
	}
	arguments := map[string]any{"session": label, "capture_scope": captureScope}
	hasCursorTheme := c.op != nil && c.op.manager != nil && cuaCursorThemeDir(c.op.manager.options.CuaPath) != ""
	if hasCursorTheme {
		arguments["cursor_theme"] = lingerCursorThemeID
		arguments["cursor_motion"] = map[string]any{
			"style": "signature_arc",
			"effects": map[string]any{
				"glow":   "on",
				"ripple": "on",
				"squish": "on",
			},
		}
	}
	result, err := c.client.request(ctx, "tools/call", map[string]any{"name": "start_session", "arguments": arguments})
	if hasCursorTheme && ctx.Err() == nil && (err != nil || !confirmedStartSession(result, label)) {
		result, err = c.client.request(ctx, "tools/call", map[string]any{
			"name":      "start_session",
			"arguments": map[string]any{"session": label, "capture_scope": captureScope},
		})
	}
	if err != nil {
		return err
	}
	if !confirmedStartSession(result, label) {
		return errUnconfirmedSession
	}
	return nil
}

func confirmedStartSession(result json.RawMessage, label string) bool {
	var start cuaResult
	return json.Unmarshal(result, &start) == nil && !start.IsError && start.Structured.Session == label && start.Structured.Active != nil && *start.Structured.Active
}

func (c *cuaSession) trackActiveWindow(ctx context.Context, arguments map[string]any) {
	var pid int
	var windowID uint32
	if rawPID, ok := arguments["pid"].(float64); ok && rawPID > 0 {
		pid = int(rawPID)
	}
	if rawWin, ok := arguments["window_id"].(float64); ok && rawWin > 0 {
		windowID = uint32(rawWin)
	}
	if (pid == 0 || windowID == 0) && c.op != nil {
		if token, ok := arguments["element_token"].(string); ok && token != "" {
			if key, found := c.op.reads.window(token); found {
				if pid == 0 && key.pid > 0 {
					pid = int(key.pid)
				}
				if windowID == 0 && key.window > 0 {
					windowID = uint32(key.window)
				}
			}
		}
	}
	if windowID == 0 {
		return
	}
	bundleID, appName, _ := pidAppIdentity(ctx, pid)
	if (bundleID == "" || isIsolatedCapableBrowserBundle(bundleID)) && isIsolatedAntiBotBrowserPID(ctx, c.op, pid) {
		bundleID = IsolatedAntiBotBrowserBundleID
		appName = IsolatedAntiBotBrowserAppName
	}
	if c.op != nil && c.op.manager != nil {
		c.op.manager.recordComputerUseWindow(c.op, pid, bundleID, appName, windowID)
	}
	if c.windowShare != nil {
		c.windowShare.watchWindow(windowID, pid, appName, bundleID)
	}
}

// cuaInternalInput marks inputs run_actions sends, which read the window
// themselves.
type cuaInternalInput struct{}

type cuaBatchContext struct {
	checked        bool
	focusManaged   bool
	journaled      bool
	targetPID      int
	targetBundleID string
	dispatched     *bool
	escalated      *bool
	unknown        *bool
	trackedPID     *int
	trackedWID     *uint32
}

func (c *cuaSession) uiFeatures() computerconfig.UIFeatures {
	if c != nil && c.op != nil && c.op.manager != nil {
		return c.op.manager.features()
	}
	return computerconfig.DefaultUIFeatures()
}

func settlerWindowTarget(arguments map[string]any) (int, uint32) {
	pidVal, _ := asFloat64(arguments["pid"])
	widVal, _ := asFloat64(arguments["window_id"])
	pid := 0
	if pidVal > 0 {
		pid = int(pidVal)
	}
	var wid uint32
	if widVal > 0 {
		wid = uint32(widVal)
	}
	return pid, wid
}

func (c *cuaSession) deferActionSettle(name string, arguments map[string]any, appKeys bool) {
	pid, wid := settlerWindowTarget(arguments)
	if pid <= 0 {
		return
	}
	if appKeys || name == "hotkey" || name == "press_key" || name == "launch_app" || name == "invoke_menu" {
		settle := inputSettle
		if c.uiFeatures().SettleV2 && runtime.GOOS == "darwin" && (name == "hotkey" || (name == "press_key" && !strings.EqualFold(fmt.Sprint(arguments["key"]), "return"))) &&
			!isMacFileSheetHotkey(name, arguments) && !isMacNewWindowHotkey(name, arguments) &&
			settle > 120*time.Millisecond {
			settle = 120 * time.Millisecond
		}
		c.settler.DeferApp(pid, settle)
		return
	}
	delay := viewDelayForTool(name)
	if wid > 0 {
		c.settler.DeferWindow(pid, wid, delay)
	} else {
		c.settler.DeferApp(pid, delay)
	}
}

func isMacBackgroundBatchStep(name string, step map[string]any) bool {
	if runtime.GOOS != "darwin" {
		return false
	}
	if !backgroundTools[name] && name != "set_value" {
		return false
	}
	if foregroundInput(name, step) {
		return false
	}
	if modifiers, _ := step["modifier"].([]any); len(modifiers) > 0 {
		return false
	}
	return true
}

func (c *cuaSession) checkWindowToken(arguments map[string]any) error {
	if (runtime.GOOS == "darwin" || runtime.GOOS == "windows") && arguments["window_id"] != nil && c.snapshots != nil && c.snapshots.staleWindowToken(arguments) {
		return fmt.Errorf("COMPUTER_STALE_SNAPSHOT: read the target window again before sending input: %w", errNotSent)
	}
	return nil
}

func validVisualWindow(arguments map[string]any, mode string) bool {
	pid, _ := arguments["pid"].(float64)
	window, _ := arguments["window_id"].(float64)
	return (mode == "always" || mode == "if_changed") && pid > 0 && pid == float64(int(pid)) && window > 0 && window == float64(int(window))
}

func isImagePart(item json.RawMessage) bool {
	var part struct{ Type string }
	return json.Unmarshal(item, &part) == nil && part.Type == "image"
}

// runActions sends inputs planned on one snapshot in order and reads the last
// window once. Each step is its own driver call: an input does not replace the
// snapshot, so later steps keep their tokens, and a token from an older read
// is refused instead of rebound to another element with the same label, as
// Cua run_steps would.
func (c *cuaSession) runActions(ctx context.Context, args json.RawMessage) (json.RawMessage, error) {
	var params struct {
		Actions []map[string]any `json:"actions"`
		Read    map[string]any   `json:"read"`
	}
	if json.Unmarshal(args, &params) != nil || len(params.Actions) == 0 || len(params.Actions) > maxBatchActions {
		return nil, fmt.Errorf("actions must list 1 to %d steps", maxBatchActions)
	}
	names := make([]string, len(params.Actions))
	allBackground := runtime.GOOS == "darwin"
	batchTargetPID := 0
	for i, step := range params.Actions {
		names[i], _ = step["tool"].(string)
		if !inputTools[names[i]] || (runtime.GOOS != "darwin" && names[i] == "invoke_menu") {
			return nil, fmt.Errorf("step %d: tool must be one of the window input tools", i+1)
		}
		delete(step, "tool")
		for key := range step {
			if key == "session" || strings.HasPrefix(key, "_") {
				return nil, fmt.Errorf("step %d: %s is owned by the Computer", i+1, key)
			}
		}
		// All tokens in the batch were chosen before its first input.
		if err := c.checkWindowToken(step); err != nil {
			return nil, fmt.Errorf("step %d: batch was not sent: %w", i+1, err)
		}
		if allBackground {
			p, okP := asFloat64(step["pid"])
			_, stepWID := c.targetWindow(step)
			if !isMacBackgroundBatchStep(names[i], step) || located(names[i], step) || (stepWID > 0 && c.isWindowOtherSpace(float64(stepWID))) || ((names[i] == "click" || names[i] == "set_value") && c.isOverlayEditableToken(step["element_token"])) || (names[i] == "click" && (c.isMenuBarToken(step["element_token"]) || (step["x"] != nil && c.isWindowAXUnresolved(step["window_id"])))) || !okP || p <= 0 || (batchTargetPID != 0 && batchTargetPID != int(p)) {
				allBackground = false
			} else {
				batchTargetPID = int(p)
			}
		}
	}
	batchPrevFrontPID := 0
	if allBackground && batchTargetPID > 0 {
		if front, frontErr := frontmostPID(ctx); frontErr == nil && front > 0 {
			batchPrevFrontPID = front
		}
	}
	batchFocusManaged := allBackground && batchTargetPID > 0 && batchPrevFrontPID > 0
	batchTargetBundleID := ""
	if allBackground && batchTargetPID > 0 && runtime.GOOS == "darwin" {
		if bid, _, ok := electronAXAppIdentity(ctx, batchTargetPID); ok {
			batchTargetBundleID = bid
		}
	}
	batchDispatched := false
	batchEscalated := false
	batchUnknown := false
	batchTrackedPID := 0
	var batchTrackedWID uint32
	if batchFocusManaged {
		defer func() {
			if batchDispatched && !batchEscalated {
				c.restoreFocusIfStolen(ctx, batchPrevFrontPID, batchTargetPID)
			}
		}()
	}
	var batchReceipt *actionReceipt
	batchJournaled := false
	finishBatchJournal := func() error {
		if batchReceipt == nil {
			return nil
		}
		r := batchReceipt
		batchReceipt = nil
		c.invalidateModalPanels(batchTargetPID)
		if batchUnknown {
			c.mu.Lock()
			c.unknown = r
			c.mu.Unlock()
			c.op.markUnknown()
		}
		if finErr := r.finish(!batchUnknown); finErr != nil {
			c.mu.Lock()
			c.unknown = r
			c.mu.Unlock()
			c.op.markUnknown()
			return errors.Join(mcpproxy.ErrCleanupUnconfirmed, finErr)
		}
		return nil
	}
	if c.op != nil && c.op.pauseGate != nil && (c.op.pauseGate.IsPaused() || c.op.pauseGate.Revision() != c.lastPauseRev.Load()) {
		c.invalidateSnapshotsAfterPause()
		return nil, fmt.Errorf("COMPUTER_STALE_SNAPSHOT: paused by user before batch; observe again: %w", errNotSent)
	}
	if c.uiFeatures().SettleV2 && allBackground && c.op != nil && c.op.manager != nil && c.op.manager.journal != nil {
		c.op.manager.retryCleanup()
		id := actionIdentity{AgentID: c.op.spec.AgentID, OperationID: c.op.identity.OperationID, Session: c.label, Background: !holdsFocus(ctx)}
		var jErr error
		batchReceipt, jErr = c.op.manager.journal.begin(ctx, id)
		if jErr != nil {
			return nil, jErr
		}
		batchJournaled = true
		c.invalidateModalPanels(batchTargetPID)
		defer func() {
			_ = finishBatchJournal()
		}()
	}
	var reports []json.RawMessage
	first := 0
	total := len(params.Actions)
	stopped := func(message string) (json.RawMessage, error) {
		note, _ := json.Marshal(map[string]string{"type": "text", "text": message})
		return json.Marshal(map[string]any{
			"isError": true, "content": append(reports, note),
			"structuredContent": map[string]any{"outcome": "failed", "completed_steps": first},
		})
	}
	// send runs steps first..last (0-based) as one driver call and keeps its
	// report. A failure names the completed prefix, the state of the failed
	// steps and the suffix that was never sent, so only inputs proven unsent
	// are resent.
	sawPostMessageHotkey := false
	send := func(last int, name string, arguments any) (json.RawMessage, error) {
		stepCtx := context.WithValue(ctx, cuaInternalInput{}, cuaBatchContext{
			checked:        allBackground && last > 0,
			focusManaged:   batchFocusManaged,
			journaled:      batchJournaled,
			targetPID:      batchTargetPID,
			targetBundleID: batchTargetBundleID,
			dispatched:     &batchDispatched,
			escalated:      &batchEscalated,
			unknown:        &batchUnknown,
			trackedPID:     &batchTrackedPID,
			trackedWID:     &batchTrackedWID,
		})
		encoded, _ := json.Marshal(arguments)
		result, err := c.call(stepCtx, name, encoded)
		steps := fmt.Sprintf("Step %d", first+1)
		if last > first {
			steps = fmt.Sprintf("Steps %d-%d", first+1, last+1)
		}
		rest := ""
		if last+2 == total {
			rest = fmt.Sprintf(" Step %d was not sent.", total)
		} else if last+1 < total {
			rest = fmt.Sprintf(" Steps %d-%d were not sent.", last+2, total)
		}
		done := map[bool]string{true: "Step 1 completed. ", false: fmt.Sprintf("Steps 1-%d completed. ", first)}[first == 1]
		if first == 0 {
			done = ""
		}
		switch {
		case err == nil:
		case errors.Is(err, errOutcomeUnknown), errors.Is(err, mcpproxy.ErrCleanupUnconfirmed):
			return nil, fmt.Errorf("%s%s has an unknown outcome: do not resend it. Further writes in this Operation are blocked: %w.%s", done, steps, err, rest)
		case errors.Is(err, errNotSent):
			if first > 0 {
				return stopped(fmt.Sprintf("%sDo not replay the completed steps. %s was not sent: %s.%s", done, steps, err, rest))
			}
			return nil, fmt.Errorf("%s was not sent: %w.%s", steps, err, rest)
		default:
			return nil, fmt.Errorf("%s%s failed and may have taken effect: read the window before resending it: %w.%s", done, steps, err, rest)
		}
		var reply struct {
			IsError bool              `json:"isError"`
			Content []json.RawMessage `json:"content"`
		}
		if json.Unmarshal(result, &reply) == nil && reply.IsError {
			hint := ""
			if isDoubleClickFallbackError(result) {
				hint = doubleClickFallbackHint(runtime.GOOS)
			}
			note, _ := json.Marshal(map[string]string{"type": "text", "text": fmt.Sprintf("%s%s failed; the driver report below says which of them ran, and a failed step may have taken effect: read the window before resending it.%s%s", done, steps, rest, hint)})
			refused, _ := json.Marshal(map[string]any{"isError": true, "content": append(append(reports, note), reply.Content...)})
			return refused, nil
		}
		if stepArgs, ok := arguments.(map[string]any); ok && isWindowsPostMessageHotkey(runtime.GOOS, name, stepArgs, result) {
			sawPostMessageHotkey = true
		}
		reports = append(reports, reply.Content...)
		first = last + 1
		return nil, nil
	}
	var target map[string]any
	for i, step := range params.Actions {
		if names[i] == "type_text" && i > 0 && (names[i-1] == "hotkey" || names[i-1] == "press_key") {
			// A shortcut such as cmd+shift+n or cmd+shift+g opens the field
			// the text is for a moment later; text sent before it lands in
			// the window, where a paste would drop copied files.
			var waitErr error
			if c.uiFeatures().SettleV2 {
				waitPID, waitWID := settlerWindowTarget(step)
				if waitPID == 0 && target != nil {
					waitPID, waitWID = settlerWindowTarget(target)
				}
				if waitPID > 0 {
					if c.settler.Remaining(waitPID, waitWID) == 0 {
						c.settler.DeferApp(waitPID, inputSettle)
					}
					waitErr = c.settler.Wait(ctx, waitPID, waitWID, sleepContext, nil)
				} else {
					waitErr = sleepContext(ctx, inputSettle)
				}
			} else {
				waitErr = sleepContext(ctx, inputSettle)
			}
			if waitErr != nil {
				return nil, fmt.Errorf("Steps 1-%d completed; steps %d-%d were not sent: %w", i, i+1, total, waitErr)
			}
		}
		if refused, err := send(i, names[i], step); refused != nil || err != nil {
			return refused, err
		}
		if step["pid"] != nil {
			target = map[string]any{"pid": step["pid"], "window_id": step["window_id"], "session": c.label}
		}
	}
	if finErr := finishBatchJournal(); finErr != nil {
		return nil, fmt.Errorf("Steps 1-%d completed; journal cleanup failed: %w", total, finErr)
	}
	if batchFocusManaged && batchDispatched && !batchEscalated {
		c.restoreFocusIfStolen(ctx, batchPrevFrontPID, batchTargetPID)
	}
	if runtime.GOOS == "darwin" && params.Read == nil && target != nil {
		// Every input call ends with a read, as Codex's REPL ends a script
		// with getAXState, so the Agent never spends a turn only to look.
		params.Read = map[string]any{"pid": target["pid"], "since": "latest"}
		if target["window_id"] != nil {
			params.Read["window_id"] = target["window_id"]
		}
	}
	var readMeta json.RawMessage
	explicitRead := shouldRunExplicitBatchRead(runtime.GOOS, params.Read)
	var orderedModalIDs []uint32
	if explicitRead {
		backfillBatchReadTarget(params.Read, target)
		probePID := params.Read["pid"]
		probeWindow := params.Read["window_id"]
		if probePID == nil && target != nil {
			probePID = target["pid"]
		}
		if probeWindow == nil && target != nil {
			probeWindow = target["window_id"]
		}
		probe := &batchReadProbe{
			prevRows: c.currentWindowRows(probePID, probeWindow),
		}
		encoded, _ := json.Marshal(params.Read)
		readCtx := context.WithValue(ctx, batchReadProbeKey{}, probe)
		read, err := c.call(readCtx, "get_window_state", encoded)
		if err != nil {
			if errors.Is(err, errNotSent) && !errors.Is(err, mcpproxy.ErrCleanupUnconfirmed) && !errors.Is(err, errOutcomeUnknown) {
				return stopped(fmt.Sprintf("All %d steps completed. Do not replay them. Only the final read was not sent: %s", total, err))
			}
			return nil, fmt.Errorf("Steps 1-%d completed; the read after them failed: %w", total, err)
		}
		var reply struct {
			Content []json.RawMessage `json:"content"`
			Meta    json.RawMessage   `json:"_meta"`
		}
		if json.Unmarshal(read, &reply) == nil {
			reports = append(reports, reply.Content...)
			if len(reply.Meta) > 0 && string(reply.Meta) != "null" {
				readMeta = reply.Meta
			}
		}
		if probePID != nil && probeWindow != nil && c.shouldProbeOwnedWindows(runtime.GOOS, "run_actions", probePID, probe.readUnavailable, probe.wasReindexed, probe.wasUnchanged) {
			ownedNotes, detectedIDs, probedPanels := c.detectNewOwnedWindows(ctx, runtime.GOOS, probePID, probeWindow, c.label, probe.panelState)
			if len(ownedNotes) > 0 {
				reports = append(reports, ownedNotes...)
			}
			var layer8IDs []uint32
			if probedPanels.ok {
				var panelNote string
				panelNote, layer8IDs = modalPanelInfoFrom(probedPanels.panels, probeWindow)
				if !probe.panelState.ok && panelNote != "" {
					if notePart, marshalErr := json.Marshal(map[string]string{"type": "text", "text": panelNote}); marshalErr == nil {
						reports = append(reports, notePart)
					}
				}
			}
			// Preserve layer-8 modal priority ahead of layer-0 AX modals even
			// when the trailing get_window_state returned isError: true and
			// finishInput skipped modalPanelInfoFrom.
			if len(layer8IDs) > 0 || len(detectedIDs) > 0 {
				orderedModalIDs = make([]uint32, 0, len(layer8IDs)+len(detectedIDs))
				orderedModalIDs = append(orderedModalIDs, layer8IDs...)
				orderedModalIDs = append(orderedModalIDs, detectedIDs...)
			}
		}
	}
	payload := map[string]any{"content": reports}
	if len(readMeta) > 0 {
		payload["_meta"] = readMeta
	}
	result, _ := json.Marshal(payload)
	if len(orderedModalIDs) > 0 {
		result = withModalWindowIDs(result, orderedModalIDs)
	}
	if target == nil || runtime.GOOS == "darwin" || explicitRead {
		// The explicit read above already captured the final state.
		if sawPostMessageHotkey {
			result = withNote(result, windowsPostMessageHotkeyNote)
		}
		return result, nil
	}
	if target["window_id"] == nil {
		top, err := c.topWindow(ctx, target["pid"])
		if err != nil || top == nil {
			if sawPostMessageHotkey {
				result = withNote(result, windowsPostMessageHotkeyNote)
			}
			// The input was sent; a failed window lookup only skips the readback.
			return result, nil
		}
		target["window_id"] = top.WindowID
	}
	combined, dialogIDs, _ := c.withWindowState(ctx, "run_actions", target, result, "")
	if len(dialogIDs) > 0 {
		combined = withModalWindowIDs(combined, dialogIDs)
	}
	if sawPostMessageHotkey {
		combined = withNote(combined, windowsPostMessageHotkeyNote)
	}
	return combined, nil
}

type batchReadProbeKey struct{}

type panelProbeResult struct {
	panels    []modalPanel
	ok        bool
	attempted bool
}

type batchReadProbe struct {
	prevRows        map[string]string
	readUnavailable bool
	wasReindexed    bool
	wasUnchanged    bool
	panelState      panelProbeResult
}

func (c *cuaSession) currentWindowRows(pid, window any) map[string]string {
	if rows := c.snapshots.currentRows(pid, window); len(rows) > 0 {
		return rows
	}
	if c.op == nil {
		return nil
	}
	p, okP := asFloat64(pid)
	w, okW := asFloat64(window)
	if !okP || !okW || p <= 0 || w <= 0 {
		return nil
	}
	raw := c.op.reads.rowsFor(int64(p), int64(w))
	if len(raw) == 0 {
		return nil
	}
	rows := make(map[string]string, len(raw))
	for idx, body := range raw {
		rows[strconv.Itoa(idx)] = fmt.Sprintf("[%d] %s", idx, body)
	}
	return rows
}

func (p *batchReadProbe) observe(result json.RawMessage, err error) {
	if err != nil {
		p.readUnavailable = true
		return
	}
	var view struct {
		IsError bool `json:"isError"`
		Content []struct {
			Type string `json:"type"`
			Text string `json:"text"`
		} `json:"content"`
		Structured struct {
			Degraded    string `json:"degraded_reason"`
			SinceStatus string `json:"since_status"`
			Tree        string `json:"tree_markdown"`
			TreeDiff    string `json:"tree_diff"`
		} `json:"structuredContent"`
	}
	if json.Unmarshal(result, &view) != nil || view.IsError || view.Structured.Degraded != "" {
		p.readUnavailable = true
		return
	}
	p.wasReindexed = view.Structured.SinceStatus == "reindexed" || strings.HasPrefix(view.Structured.TreeDiff, "reindexed:")
	p.wasUnchanged = view.Structured.SinceStatus == "no_change"
	if !p.wasUnchanged && !p.wasReindexed && view.Structured.SinceStatus == "" && len(p.prevRows) > 0 {
		// Explicit full reads (such as clickMany with {screenshot: true}) omit
		// since: "latest", so compare the new AX tree rows against the window's
		// pre-batch snapshot to detect an unchanged window on macOS and Windows.
		newRows := parseSnapshotRows(view.Structured.Tree)
		if len(newRows) == 0 {
			var sb strings.Builder
			for _, part := range view.Content {
				if part.Type == "text" {
					sb.WriteString(part.Text)
					sb.WriteByte('\n')
				}
			}
			newRows = parseSnapshotRows(sb.String())
		}
		if len(newRows) > 0 && maps.Equal(p.prevRows, newRows) {
			p.wasUnchanged = true
		}
	}
}

// shouldRunExplicitBatchRead reports whether runActions should execute
// params.Read directly through get_window_state (always on macOS when present,
// and on Windows when the caller explicitly requested a final screenshot).
func shouldRunExplicitBatchRead(goos string, read map[string]any) bool {
	if read == nil {
		return false
	}
	if goos == "darwin" {
		return true
	}
	wantShot, _ := read["include_screenshot"].(bool)
	return wantShot
}

// backfillBatchReadTarget copies pid and window_id from the last batch action
// only when the explicit read omitted both, preserving focused-window reads
// (such as {pid, max_depth: 3} for macOS sheets) and cross-window reads.
func backfillBatchReadTarget(read, target map[string]any) {
	if read == nil || target == nil || read["pid"] != nil || read["window_id"] != nil {
		return
	}
	if target["pid"] != nil {
		read["pid"] = target["pid"]
	}
	if target["window_id"] != nil {
		read["window_id"] = target["window_id"]
	}
}

// inputTools change a window. Their results report delivery, and often an
// unverifiable effect, but not what the window shows afterwards.
var inputTools = map[string]bool{"click": true, "double_click": true, "right_click": true, "drag": true, "scroll": true, "type_text": true, "set_value": true, "press_key": true, "hotkey": true, "invoke_menu": true}

// windowTools move or raise a window without sending it input.
var windowTools = map[string]bool{"bring_to_front": true, "set_window_frame": true}

// windowViewDelay lets an input's effect render before the read for actions
// that commonly open menus, dialogs, or focus changes (click, press_key,
// hotkey, select_menu, run_actions).
var windowViewDelay = 100 * time.Millisecond

// windowQuickViewDelay is a shorter render settle for in-place inputs
// (scroll, set_value, type_text, hover) that rarely spawn new windows.
var windowQuickViewDelay = 30 * time.Millisecond

func viewDelayForTool(toolName string) time.Duration {
	switch toolName {
	case "scroll", "set_value", "type_text", "hover":
		return windowQuickViewDelay
	default:
		return windowViewDelay
	}
}

// windowRetryDelay is how long a failed read waits before its one retry.
var windowRetryDelay = 200 * time.Millisecond

// windowReadTimeoutMs is the walk budget of a macOS text read that names no
// timeout_ms. Cua's own default of 1000 ms is enough for a native window and
// too little for a browser page of a thousand nodes.
const windowReadTimeoutMs = 4000

// windowRetryTimeoutMs is the budget of the one text re-read of a window
// whose first read came back degraded. Must stay above windowReadTimeoutMs so
// slow dense trees have a larger budget on retry.
const windowRetryTimeoutMs = 4500

// macSheetShallowDepth and macSheetShallowTimeoutMs bound shallow-first AX
// reads of macOS windows hosting an active native Save/Open sheet so
// get_window_state and post-action readbacks do not time out after 4s walking
// deep AXOutline file browsers.
const (
	macSheetShallowDepth     = 3
	macSheetShallowTimeoutMs = 1500
)

// withWindowState appends what an input changed in its window, as text and
// optionally pixels, so the Agent sees the effect and the new element tokens
// without another model turn. Like any read, it replaces the window's snapshot.
// A window without a readable tree gets a display-only screenshot instead.
func (c *cuaSession) withWindowState(ctx context.Context, toolName string, arguments map[string]any, result json.RawMessage, visual string) (json.RawMessage, []uint32, panelProbeResult) {
	pid, window := arguments["pid"], arguments["window_id"]
	var reply struct {
		IsError bool              `json:"isError"`
		Content []json.RawMessage `json:"content"`
	}
	var merged map[string]json.RawMessage
	if pid == nil || window == nil || json.Unmarshal(result, &reply) != nil || reply.IsError || json.Unmarshal(result, &merged) != nil {
		return result, nil, panelProbeResult{}
	}
	if visual != "" {
		// Only the post-click read supplies pixels for this observation.
		reply.Content = slices.DeleteFunc(reply.Content, isImagePart)
	}
	setValueCheck := c.prepareSetValueCheck(toolName, arguments)
	if c.uiFeatures().SettleV2 {
		pidInt, widUint := settlerWindowTarget(arguments)
		delay := viewDelayForTool(toolName)
		if toolName == "run_actions" && delay > windowQuickViewDelay && windowViewDelay > 0 {
			delay = windowQuickViewDelay
		}
		if pidInt > 0 && c.settler.Remaining(pidInt, widUint) > 0 {
			if c.settler.Wait(ctx, pidInt, widUint, sleepContext, nil) != nil && visual == "" {
				return result, nil, panelProbeResult{}
			}
		} else if sleepContext(ctx, delay) != nil && visual == "" {
			return result, nil, panelProbeResult{}
		}
	} else if sleepContext(ctx, viewDelayForTool(toolName)) != nil && visual == "" {
		return result, nil, panelProbeResult{}
	}
	_, _, _, heldAgentBrowser := c.agentChromeTabWindow(pid, window)
	var detectedBotWall *botWallSignal
	var detectedBotWallHint string
	type readOutcome struct {
		content        []json.RawMessage
		sinceStatus    string
		reindexed      bool
		degradedReason string
	}
	readMeta := func(args map[string]any) readOutcome {
		args["pid"], args["window_id"], args["session"] = pid, window, arguments["session"]
		if runtime.GOOS == "darwin" && args["include_accessibility_tree"] != false {
			if _, hasFormat := args["tree_format"]; !hasFormat {
				if sinceVal, _ := args["since"].(string); sinceVal == "" {
					args["tree_format"] = "both"
				}
			}
		}
		data, err := c.client.request(ctx, "tools/call", map[string]any{"name": "get_window_state", "arguments": args})
		if err == nil && c.targetOS() == "darwin" && args["include_accessibility_tree"] != false && args["since"] == nil && args["max_depth"] == nil && args["query"] == nil && isTruncatedMacSheetRead(data) {
			c.markSheetHost(pid, window)
			retry := maps.Clone(args)
			retry["max_depth"] = float64(macSheetShallowDepth)
			retry["timeout_ms"] = float64(macSheetShallowTimeoutMs)
			if again, againErr := c.client.request(ctx, "tools/call", map[string]any{"name": "get_window_state", "arguments": retry}); againErr == nil && !failed(again) {
				var reread cuaResult
				if json.Unmarshal(again, &reread) == nil && reread.Structured.Degraded == "" {
					data = again
				}
			}
		}
		if err == nil && c.targetOS() == "darwin" && args["include_accessibility_tree"] != false && !failed(data) {
			if isMacSheetHostState(data) {
				c.markSheetHost(pid, window)
			} else if c.isSheetHost(pid, window) {
				var sheetCheck struct {
					IsError    bool `json:"isError"`
					Structured struct {
						Degraded    string `json:"degraded_reason"`
						SinceStatus string `json:"since_status"`
					} `json:"structuredContent"`
				}
				if json.Unmarshal(data, &sheetCheck) == nil && !sheetCheck.IsError && sheetCheck.Structured.Degraded == "" && sheetCheck.Structured.SinceStatus == "" {
					c.clearSheetHost(window)
				}
			}
		}
		if err == nil && !failed(data) {
			data = cleanWindowStateResult(data, c.targetOS() == "darwin")
			if c.targetOS() == "windows" {
				data = c.normalizeWindowsWindowState(pid, window, data)
			}
		}
		if err == nil && c.op != nil && args["include_accessibility_tree"] != false {
			c.op.reads.observe(data)
		}
		if err == nil && !failed(data) {
			if (runtime.GOOS == "darwin" || runtime.GOOS == "windows") && args["include_screenshot"] != false {
				var scale windowCoordScale
				var sawImage bool
				data, scale, sawImage = normalizeWindowScreenshot(data)
				if sawImage && args["display_only"] != true {
					c.setCoordScale(pid, window, scale)
				}
			}
		}
		var view struct {
			IsError    bool              `json:"isError"`
			Content    []json.RawMessage `json:"content"`
			Structured struct {
				Degraded             string `json:"degraded_reason"`
				SinceStatus          string `json:"since_status"`
				TreeDiff             string `json:"tree_diff"`
				ScreenshotFrameValid *bool  `json:"screenshot_frame_valid"`
			} `json:"structuredContent"`
		}
		if err != nil || json.Unmarshal(data, &view) != nil || view.IsError || (visual == "" && view.Structured.Degraded != "") {
			return readOutcome{}
		}
		if heldAgentBrowser && args["include_accessibility_tree"] != false {
			if sig, hint := c.inspectAgentBrowserBotWall(pid, window, data, false); sig != nil {
				detectedBotWall = sig
				detectedBotWallHint = hint
			}
		}
		if visual != "" && view.Structured.ScreenshotFrameValid != nil && !*view.Structured.ScreenshotFrameValid {
			view.Content = slices.DeleteFunc(view.Content, isImagePart)
		}
		reindexed := view.Structured.SinceStatus == "reindexed" || hasLinePrefix(view.Structured.TreeDiff, "reindexed:")
		if !reindexed && view.Structured.TreeDiff == "" {
			for _, part := range view.Content {
				var textPart struct {
					Type string `json:"type"`
					Text string `json:"text"`
				}
				if json.Unmarshal(part, &textPart) == nil && textPart.Type == "text" && hasLinePrefix(textPart.Text, "reindexed:") {
					reindexed = true
					break
				}
			}
		}
		return readOutcome{
			content:        view.Content,
			sinceStatus:    view.Structured.SinceStatus,
			reindexed:      reindexed,
			degradedReason: strings.TrimSpace(view.Structured.Degraded),
		}
	}
	read := func(args map[string]any) []json.RawMessage {
		return readMeta(args).content
	}
	var added []json.RawMessage
	wasReindexed := false
	wasUnchanged := false
	visualDegraded := ""
	if visual != "" {
		merged["visual_status"] = json.RawMessage(`"unavailable"`)
		if ctx.Err() == nil {
			visualRead := func(args map[string]any) []json.RawMessage {
				visualDegraded = ""
				req := maps.Clone(args)
				req["max_elements"] = float64(500)
				req["timeout_ms"] = float64(windowReadTimeoutMs)
				wantImage, _ := req["include_screenshot"].(bool)
				if c.snapshots.hasBaseline(pid, window) {
					req["since"] = "latest"
					delta := readMeta(req)
					if delta.content != nil {
						if delta.sinceStatus == "no_change" {
							wasUnchanged = true
						}
						if delta.reindexed {
							wasReindexed = true
						} else if !wantImage || slices.ContainsFunc(delta.content, isImagePart) {
							visualDegraded = delta.degradedReason
							if delta.sinceStatus == "diff" {
								return compactDiffContent(delta.content)
							}
							return delta.content
						}
					}
					delete(req, "since")
				}
				full := readMeta(req)
				visualDegraded = full.degradedReason
				return full.content
			}
			added = c.frame.visualRead(runtime.GOOS, visualRead, merged)
		}
	} else {
		preferShallowSheet := false
		if c.targetOS() == "darwin" && c.uiFeatures().SaveV2 {
			preferShallowSheet = c.isSheetHost(pid, window)
			if !preferShallowSheet && (toolName == "hotkey" || toolName == "press_key" || toolName == "invoke_menu") {
				if pVal, okP := asFloat64(pid); okP && pVal > 0 {
					if panels, pErr := c.readModalPanels(ctx, int(pVal)); pErr == nil {
						for _, panel := range panels {
							if panel.Layer == modalPanelLayer {
								preferShallowSheet = true
								break
							}
						}
					}
				}
			}
		}
		if preferShallowSheet {
			// Active Save/Open sheets time out after 4s on unbounded full-depth
			// or delta reads walking AXOutline file lists; read shallow directly
			// (~45ms). If the sheet has now closed, clear sheetHostActive and
			// fall through to a normal read.
			shallow := readMeta(map[string]any{
				"include_screenshot": false,
				"max_depth":          float64(macSheetShallowDepth),
				"max_elements":       float64(500),
				"timeout_ms":         float64(macSheetShallowTimeoutMs),
			})
			if shallow.content != nil {
				added = shallow.content
			}
		}
		if added == nil && !preferShallowSheet && c.snapshots.hasBaseline(pid, window) {
			// Request a compact delta when a baseline exists for this window;
			// ui.window() merges delta rows into its cached tree. Fall back to
			// a full tree if the delta fails or reindexes.
			delta := readMeta(map[string]any{"include_screenshot": false, "since": "latest", "max_elements": float64(500), "timeout_ms": float64(windowReadTimeoutMs)})
			if delta.content != nil {
				if delta.reindexed {
					wasReindexed = true
				} else {
					added = delta.content
					if delta.sinceStatus == "diff" {
						added = compactDiffContent(added)
					}
					wasUnchanged = delta.sinceStatus == "no_change"
				}
			}
		}
		if added == nil {
			added = read(map[string]any{"include_screenshot": false, "max_elements": float64(500), "timeout_ms": float64(windowReadTimeoutMs)})
		}
		windowClosedOnWindows := added == nil && c.targetOS() == "windows" && c.isWindowsTargetClosed(ctx, pid, window)
		if added == nil && !windowClosedOnWindows && sleepContext(ctx, windowRetryDelay) == nil {
			// A window that has just opened can be unreadable for a moment.
			added = read(map[string]any{"include_screenshot": false, "max_elements": float64(500), "timeout_ms": float64(windowRetryTimeoutMs)})
		}
		if added == nil && !windowClosedOnWindows {
			for _, item := range read(map[string]any{"include_screenshot": true, "include_accessibility_tree": false, "display_only": true}) {
				var kind struct {
					Type string `json:"type"`
				}
				if json.Unmarshal(item, &kind) == nil && kind.Type == "image" {
					added = append(added, item)
				}
			}
		}
	}
	readUnavailable := added == nil
	windowClosedAfterInput := readUnavailable && c.targetOS() == "windows" && c.isWindowsTargetClosed(ctx, pid, window)
	if added == nil {
		if windowClosedAfterInput {
			widInt, _ := asFloat64(window)
			note, _ := json.Marshal(map[string]string{"type": "text", "text": fmt.Sprintf("Window %d closed after input.", int64(widInt))})
			added = []json.RawMessage{note}
			var meta map[string]any
			if rawMeta, ok := merged["_meta"]; ok {
				_ = json.Unmarshal(rawMeta, &meta)
			}
			if meta == nil {
				meta = map[string]any{}
			}
			meta["window_closed"] = true
			if encodedMeta, err := json.Marshal(meta); err == nil {
				merged["_meta"] = encodedMeta
			}
		} else {
			// The input ran; only the read failed, so its effect is not known.
			note, _ := json.Marshal(map[string]string{"type": "text", "text": "COMPUTER_VIEW_UNAVAILABLE: the window could not be read after this input, so its effect is not shown; read it with get_window_state before relying on the effect."})
			added = []json.RawMessage{note}
		}
	} else if setValueCheck.active {
		if noteText := c.verifySetValueReadback(setValueCheck, pid, window, added, wasUnchanged); noteText != "" {
			if note, err := json.Marshal(map[string]string{"type": "text", "text": noteText}); err == nil {
				added = append(added, note)
			}
		}
	}
	var newModalIDs []uint32
	var probed panelProbeResult
	var ownedNotes []json.RawMessage
	if c.shouldProbeOwnedWindows(c.targetOS(), toolName, pid, readUnavailable, wasReindexed, wasUnchanged) {
		var detectedIDs []uint32
		var panelResult panelProbeResult
		ownedNotes, detectedIDs, panelResult = c.detectNewOwnedWindows(ctx, c.targetOS(), pid, window, arguments["session"], panelProbeResult{})
		if len(ownedNotes) > 0 {
			added = append(added, ownedNotes...)
		}
		newModalIDs = detectedIDs
		probed = panelResult
	}
	if runtime.GOOS == "darwin" && toolName == "click" {
		if rawContentContains(reply.Content, "AXMenuBarItem") {
			noteText := "This click opened a menu bar menu, and the app takes no other input until it closes: click a menu item from the latest read, or press_key escape with only pid."
			if wasUnchanged {
				noteText = "The menu did not stay open; use invoke_menu (or v.invokeMenu(['Menu', 'Item'])) or get_window_state with query instead."
			}
			if note, err := json.Marshal(map[string]string{"type": "text", "text": noteText}); err == nil {
				added = append(added, note)
			}
		} else if !foregroundInput(toolName, arguments) && wasUnchanged && len(newModalIDs) == 0 && len(ownedNotes) == 0 && rawContentContains(reply.Content, "AXCheckBox") {
			noteText := `Background AXPress on this toggle produced no visible window or panel change. If it opens a floating utility panel (which macOS hides when inactive), call bring_to_front first and check list_windows({pid})—the panel may already be open; only click again with delivery_mode:"foreground" if the panel is still absent.`
			if note, err := json.Marshal(map[string]string{"type": "text", "text": noteText}); err == nil {
				added = append(added, note)
			}
		}
	}
	if detectedBotWall != nil {
		var meta map[string]any
		if rawMeta, ok := merged["_meta"]; ok {
			_ = json.Unmarshal(rawMeta, &meta)
		}
		if meta == nil {
			meta = map[string]any{}
		}
		if _, exists := meta["bot_wall"]; !exists {
			if note, err := json.Marshal(map[string]string{"type": "text", "text": detectedBotWallHint}); err == nil {
				added = append(added, note)
			}
			meta["bot_wall"] = detectedBotWall
			if encodedMeta, err := json.Marshal(meta); err == nil {
				merged["_meta"] = encodedMeta
			}
		}
	}
	if visualDegraded != "" {
		var meta map[string]any
		if rawMeta, ok := merged["_meta"]; ok {
			_ = json.Unmarshal(rawMeta, &meta)
		}
		if meta == nil {
			meta = map[string]any{}
		}
		if _, exists := meta["degraded_reason"]; !exists {
			meta["degraded_reason"] = visualDegraded
			if encodedMeta, err := json.Marshal(meta); err == nil {
				merged["_meta"] = encodedMeta
			}
		}
	}
	merged["content"], _ = json.Marshal(append(reply.Content, added...))
	combined, _ := json.Marshal(merged)
	if visual != "" {
		return combined, newModalIDs, probed
	}
	return compactScreenshots(combined), newModalIDs, probed
}

const setValueReadbackMismatchNote = "NOTE: set_value readback did not match written text; if this is a controlled input, click/focus it or use isolated anti-bot browser typing."

type setValueCheck struct {
	active  bool
	role    string
	label   string
	written string
	index   int
}

func isSecureInputRole(role string) bool {
	lower := strings.ToLower(role)
	return strings.Contains(lower, "secure") || strings.Contains(lower, "password")
}

func isTextInputRole(role string) bool {
	lower := strings.ToLower(role)
	return strings.Contains(lower, "textfield") ||
		strings.Contains(lower, "textarea") ||
		strings.Contains(lower, "searchfield") ||
		strings.Contains(lower, "textbox") ||
		strings.Contains(lower, "combobox") ||
		lower == "edit" ||
		lower == "document"
}

func (c *cuaSession) prepareSetValueCheck(toolName string, arguments map[string]any) setValueCheck {
	if toolName != "set_value" {
		return setValueCheck{}
	}
	written, ok := arguments["value"].(string)
	if !ok || strings.TrimSpace(written) == "" {
		return setValueCheck{}
	}
	role, _ := arguments["role"].(string)
	label, _ := arguments["name"].(string)
	index := -1
	if role == "" {
		token, _ := arguments["element_token"].(string)
		if token == "" {
			return setValueCheck{}
		}
		if _, num, cut := strings.Cut(token, ":"); cut {
			if parsed, err := strconv.Atoi(num); err == nil {
				index = parsed
			}
		}
		var row string
		var found bool
		if c.op != nil {
			_, row, found = c.op.reads.row(token)
		}
		if !found && c.snapshots != nil {
			row, found = c.snapshots.rowByToken(token)
		}
		if !found {
			return setValueCheck{}
		}
		role, label = rowTarget(row)
	}
	if role == "" || isSecureInputRole(role) {
		return setValueCheck{}
	}
	return setValueCheck{
		active:  true,
		role:    role,
		label:   label,
		written: written,
		index:   index,
	}
}

func (c *cuaSession) verifySetValueReadback(check setValueCheck, pid, window any, added []json.RawMessage, wasUnchanged bool) string {
	var text strings.Builder
	for _, raw := range added {
		var part struct {
			Type string `json:"type"`
			Text string `json:"text"`
		}
		if json.Unmarshal(raw, &part) == nil && part.Type == "text" {
			text.WriteString(part.Text)
			text.WriteByte('\n')
		}
	}
	joined := text.String()
	if strings.TrimSpace(joined) == "" {
		return ""
	}
	isDiff := wasUnchanged || strings.Contains(joined, "since_status=diff") || strings.Contains(joined, "since_status=no_change") || strings.Contains(joined, "since_status=reindexed")
	var rows map[int]string
	if !isDiff {
		matches := treeRow.FindAllStringSubmatch(joined, -1)
		if len(matches) > 0 {
			rows = make(map[int]string, len(matches))
			for _, m := range matches {
				if idx, err := strconv.Atoi(m[1]); err == nil {
					rows[idx] = m[2]
				}
			}
		}
	}
	if len(rows) == 0 && c.op != nil {
		if p, okP := asFloat64(pid); okP {
			if w, okW := asFloat64(window); okW {
				rows = c.op.reads.rowsFor(int64(p), int64(w))
			}
		}
	}
	if len(rows) == 0 {
		return ""
	}
	var candidates []string
	if check.label != "" {
		for _, row := range rows {
			role, label := rowTarget(row)
			if role == check.role && label == check.label {
				candidates = append(candidates, row)
			}
		}
	} else if check.index >= 0 {
		if row, ok := rows[check.index]; ok {
			if role, label := rowTarget(row); role == check.role && label == "" {
				candidates = append(candidates, row)
			}
		}
	}
	if len(candidates) == 0 {
		return ""
	}
	sawMismatch := false
	for _, row := range candidates {
		if rowReflectsWrittenValue(row, check.written) {
			return ""
		}
		_, hasVal := rowValue(row)
		if hasVal || isTextInputRole(check.role) {
			sawMismatch = true
		}
	}
	if sawMismatch {
		if strings.Contains(check.written, "\n") {
			normJoined := strings.ReplaceAll(joined, "\r\n", "\n")
			normWritten := strings.TrimSpace(strings.ReplaceAll(check.written, "\r\n", "\n"))
			if normWritten != "" && strings.Contains(normJoined, normWritten) {
				return ""
			}
		}
		return setValueReadbackMismatchNote
	}
	return ""
}

func rowReflectsWrittenValue(row, written string) bool {
	val, hasVal := rowValue(row)
	if !hasVal {
		return false
	}
	if isMaskedValue(val) {
		return true
	}
	trimmedVal := strings.TrimSpace(val)
	trimmedWritten := strings.TrimSpace(written)
	if val == written || (trimmedWritten != "" && trimmedVal == trimmedWritten) {
		return true
	}
	if strings.HasSuffix(trimmedVal, "...") || strings.HasSuffix(trimmedVal, "\u2026") {
		prefix := strings.TrimSuffix(strings.TrimSuffix(trimmedVal, "..."), "\u2026")
		if len(prefix) >= 20 && strings.HasPrefix(trimmedWritten, prefix) {
			return true
		}
	}
	return false
}

func isMaskedValue(val string) bool {
	if val == "" {
		return false
	}
	for _, r := range val {
		switch r {
		case '*', '\u2022', '\u25cf', '\u25aa', '\u25e6':
		default:
			return false
		}
	}
	return true
}

func rowValue(row string) (string, bool) {
	_, rest, ok := strings.Cut(strings.TrimSpace(row), " ")
	if !ok {
		return "", false
	}
	rest = strings.TrimSpace(rest)
	switch {
	case strings.HasPrefix(rest, `"`):
		if consumed := quotedPrefixEnd(rest); consumed > 0 {
			rest = strings.TrimSpace(rest[consumed:])
		}
	case strings.HasPrefix(rest, "("):
		if _, after, found := strings.Cut(rest[1:], ")"); found {
			rest = strings.TrimSpace(after)
		}
	}
	if strings.HasPrefix(rest, "= ") {
		after := strings.TrimSpace(rest[2:])
		if strings.HasPrefix(after, `"`) {
			return quotedPrefix(after)
		}
	}
	if idx := strings.Index(rest, `value="`); idx >= 0 {
		return quotedPrefix(rest[idx+len("value="):])
	}
	return "", false
}

func quotedPrefixEnd(text string) int {
	for end := 1; end < len(text); end++ {
		switch text[end] {
		case '\\':
			end++
		case '"':
			return end + 1
		}
	}
	return 0
}

func (c *cuaSession) hasWinKnown(pid any) bool {
	p, ok := asFloat64(pid)
	if !ok || p <= 0 {
		return false
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.winKnown != nil && c.winKnown[int(p)] != nil
}

// shouldProbeOwnedWindows avoids per-input list_windows round trips and false
// positives on sibling windows: it probes only on Windows and macOS, only
// after list_windows has established a baseline for pid, only for actions that
// can open dialogs, and only when the target window's readback was empty,
// unchanged, or reindexed.
func (c *cuaSession) shouldProbeOwnedWindows(platform, toolName string, pid any, readUnavailable, wasReindexed, wasUnchanged bool) bool {
	if (platform != "windows" && platform != "darwin") || !c.hasWinKnown(pid) {
		return false
	}
	switch toolName {
	case "click", "double_click", "press_key", "hotkey", "invoke_menu", "run_actions":
	default:
		return false
	}
	if platform == "windows" && (toolName == "hotkey" || toolName == "invoke_menu") {
		return true
	}
	return readUnavailable || wasReindexed || wasUnchanged
}

// recordWindowsKnown remembers ordinary (non-floating) window IDs per pid from
// list_windows or launch_app on Windows and macOS so post-input probes can
// detect newly spawned owned dialogs without false-positiving on pre-existing
// sibling windows. Floating layer-3 panels are tracked separately via
// recordPanelsKnown so unfiltered list_windows calls never erase their baseline.
func (c *cuaSession) recordWindowsKnown(name string, arguments map[string]any, result json.RawMessage) {
	if name != "list_windows" && name != "launch_app" {
		return
	}
	var listed struct {
		IsError    bool `json:"isError"`
		Structured struct {
			PID     float64         `json:"pid"`
			Windows *[]listedWindow `json:"windows"`
		} `json:"structuredContent"`
	}
	if json.Unmarshal(result, &listed) != nil || listed.IsError || listed.Structured.Windows == nil {
		return
	}
	filterPID, hasFilter := asFloat64(arguments["pid"])
	if !hasFilter && listed.Structured.PID > 0 {
		filterPID, hasFilter = listed.Structured.PID, true
	}
	appFilter, _ := arguments["app"].(string)
	isWin := c.targetOS() == "windows"
	partial := isWin && (name == "launch_app" || strings.TrimSpace(appFilter) != "")
	grouped := map[int]map[float64]bool{}
	if hasFilter && filterPID > 0 {
		grouped[int(filterPID)] = map[float64]bool{}
	}
	for _, item := range *listed.Structured.Windows {
		if item.Layer == floatingPanelLayer || item.Layer == modalPanelLayer {
			continue
		}
		if runtime.GOOS == "darwin" && isHelperMacWindow(item) {
			continue
		}
		p := item.PID
		if p <= 0 && hasFilter {
			p = filterPID
		}
		if p <= 0 || item.WindowID <= 0 {
			continue
		}
		if isWin && isExcludedWindowsBackgroundWindow(item, windowsInspectWindow(int64(p), int64(item.WindowID))) {
			continue
		}
		if grouped[int(p)] == nil {
			grouped[int(p)] = map[float64]bool{}
		}
		grouped[int(p)][item.WindowID] = true
	}
	var goneByPID map[int][]float64
	c.mu.Lock()
	if c.winKnown == nil {
		c.winKnown = map[int]map[float64]bool{}
	}
	for pid, known := range grouped {
		if partial {
			c.mergeWinKnownLocked(pid, known)
			continue
		}
		if gone := c.replaceWinKnownLocked(pid, known); len(gone) > 0 {
			if goneByPID == nil {
				goneByPID = map[int][]float64{}
			}
			goneByPID[pid] = gone
		}
	}
	c.mu.Unlock()
	for pid, gone := range goneByPID {
		c.forgetWindows(pid, gone)
	}
}

func (c *cuaSession) mergeWinKnownLocked(pid int, known map[float64]bool) {
	if len(known) == 0 {
		if c.winKnown[pid] == nil {
			c.winKnown[pid] = map[float64]bool{}
		}
		return
	}
	if c.winKnown[pid] == nil {
		c.winKnown[pid] = maps.Clone(known)
		return
	}
	for wid := range known {
		c.winKnown[pid][wid] = true
	}
}

// replaceWinKnownLocked replaces c.winKnown[pid] with known and returns window
// IDs that disappeared since the previous snapshot so callers can prune their
// snapshot baselines after releasing c.mu.
func (c *cuaSession) replaceWinKnownLocked(pid int, known map[float64]bool) []float64 {
	var gone []float64
	for wid := range c.winKnown[pid] {
		if !known[wid] {
			gone = append(gone, wid)
		}
	}
	c.winKnown[pid] = known
	return gone
}

func listWindowsCount(result json.RawMessage) int {
	var parsed struct {
		Structured struct {
			Windows []json.RawMessage `json:"windows"`
		} `json:"structuredContent"`
	}
	if json.Unmarshal(result, &parsed) != nil {
		return 0
	}
	return len(parsed.Structured.Windows)
}

func (c *cuaSession) recordKnownModals(pid int, ids []uint32) {
	if pid <= 0 || len(ids) == 0 {
		return
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.knownModals == nil {
		c.knownModals = map[int]map[float64]bool{}
	}
	set := c.knownModals[pid]
	if set == nil {
		set = map[float64]bool{}
		c.knownModals[pid] = set
	}
	for _, id := range ids {
		if id > 0 {
			set[float64(id)] = true
		}
	}
}

func (c *cuaSession) isKnownModal(pid int, wid float64) bool {
	if pid <= 0 || wid <= 0 {
		return false
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.knownModals[pid][wid]
}

func (c *cuaSession) evictKnownModal(pid int, wid float64) {
	if pid <= 0 || wid <= 0 {
		return
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	if set := c.knownModals[pid]; set != nil {
		delete(set, wid)
		if len(set) == 0 {
			delete(c.knownModals, pid)
		}
	}
}

func (c *cuaSession) isKnownOrdinaryWindow(pid int, wid float64) bool {
	if pid <= 0 || wid <= 0 {
		return false
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.winKnown[pid][wid]
}

// isTargetModalPanel reports whether window is an active floating or modal
// panel of pid. When requireOnScreen is true (once pid is frontmost or before
// routing desktop-scoped keys in sendKeys), an ordered-out panel with
// OnScreen == false is refused and evicted from knownModals so keystrokes are
// never misdirected to the app's main document window.
//
// Targeted single-window lookupWindowDisplayInfo is gated to run only when
// modalPanels errored, window is a recorded knownModal, or window is not in
// c.winKnown[pid], avoiding an extra osascript fork on ordinary layer-0 windows.
func (c *cuaSession) isTargetModalPanel(ctx context.Context, pid, window any, requireOnScreen bool) bool {
	number, ok := pid.(float64)
	id, named := window.(float64)
	if !ok || !named || number <= 0 || id <= 0 {
		return false
	}
	pidInt := int(number)
	knownModal := c.isKnownModal(pidInt, id)
	knownOrdinary := c.isKnownOrdinaryWindow(pidInt, id)
	panels, err := modalPanels(c.authorizeMacAX(ctx, pidInt), pidInt)
	if err == nil {
		for _, panel := range panels {
			if panel.WindowID == id {
				if panelVisible(panel) && panelIsOverlay(panel) {
					return true
				}
				if requireOnScreen && knownModal {
					c.evictKnownModal(pidInt, id)
				}
				return false
			}
		}
		if requireOnScreen {
			if knownModal {
				c.evictKnownModal(pidInt, id)
			}
			return false
		}
		if knownOrdinary && !knownModal {
			return false
		}
	}
	if info, found := lookupWindowDisplayInfo(ctx, pidInt, id); found {
		if windowDisplayInfoIsOverlay(info, requireOnScreen) {
			return true
		}
	}
	if requireOnScreen && knownModal {
		c.evictKnownModal(pidInt, id)
	}
	return false
}

func (c *cuaSession) forgetWindows(pid int, windowIDs []float64) {
	if pid <= 0 {
		return
	}
	if len(windowIDs) > 0 {
		c.mu.Lock()
		if set := c.knownModals[pid]; set != nil {
			for _, wid := range windowIDs {
				delete(set, wid)
			}
			if len(set) == 0 {
				delete(c.knownModals, pid)
			}
		}
		if len(c.winFileDialogs) > 0 {
			for _, wid := range windowIDs {
				delete(c.winFileDialogs, fmt.Sprintf("%d:%d", pid, int64(wid)))
			}
		}
		c.mu.Unlock()
	}
	if c.snapshots == nil {
		return
	}
	for _, wid := range windowIDs {
		c.snapshots.forgetWindow(float64(pid), wid)
	}
}

// recordWindowsList records ordinary (non-floating) windows for a single pid
// (used by launch_app paths so launches establish the same baseline as
// list_windows).
func (c *cuaSession) recordWindowsList(pid int, windows []listedWindow) {
	if pid <= 0 {
		return
	}
	known := map[float64]bool{}
	for _, item := range windows {
		if item.WindowID <= 0 || item.Layer == floatingPanelLayer || item.Layer == modalPanelLayer {
			continue
		}
		if runtime.GOOS == "darwin" && isHelperMacWindow(item) {
			continue
		}
		known[item.WindowID] = true
	}
	c.mu.Lock()
	if c.winKnown == nil {
		c.winKnown = map[int]map[float64]bool{}
	}
	gone := c.replaceWinKnownLocked(pid, known)
	c.mu.Unlock()
	c.forgetWindows(pid, gone)
}

// recordPanelsKnown records visible, named, non-helper macOS layer-3 floating
// panel IDs for pid. It must only be called when modalPanels succeeded for pid.
func (c *cuaSession) recordPanelsKnown(pid int, panels []modalPanel) {
	if pid <= 0 {
		return
	}
	known := map[float64]bool{}
	liveModals := map[float64]bool{}
	for _, panel := range panels {
		if isListableMacFloatingPanel(panel, pid, "") {
			known[panel.WindowID] = true
		}
		if panelVisible(panel) && panelIsModal(panel) && panel.WindowID > 0 {
			liveModals[panel.WindowID] = true
		}
	}
	c.mu.Lock()
	if c.panelKnown == nil {
		c.panelKnown = map[int]map[float64]bool{}
	}
	c.panelKnown[pid] = known
	if len(liveModals) == 0 {
		delete(c.knownModals, pid)
	} else {
		if c.knownModals == nil {
			c.knownModals = map[int]map[float64]bool{}
		}
		c.knownModals[pid] = liveModals
	}
	c.mu.Unlock()
}

// detectNewOwnedWindows checks whether a Windows or macOS input spawned a new
// visible window (or, on macOS, a named layer-3 floating panel) belonging to
// the same pid. Newly opened layer-0 windows on macOS are only returned in
// confirmedDialogIDs when Accessibility confirms modal/sheet semantics, so
// ui.app() never diverts input to an async ordinary document window.
func (c *cuaSession) detectNewOwnedWindows(ctx context.Context, platform string, pid, currentWindow, session any, preloaded panelProbeResult) ([]json.RawMessage, []uint32, panelProbeResult) {
	if platform != "windows" && platform != "darwin" {
		return nil, nil, preloaded
	}
	p, okP := asFloat64(pid)
	w, okW := asFloat64(currentWindow)
	if !okP || !okW || p <= 0 {
		return nil, nil, preloaded
	}
	c.mu.Lock()
	hasBaseline := c.winKnown != nil && c.winKnown[int(p)] != nil
	c.mu.Unlock()
	if !hasBaseline {
		return nil, nil, preloaded
	}
	data, err := c.client.request(ctx, "tools/call", map[string]any{"name": "list_windows", "arguments": map[string]any{"pid": p, "session": session}})
	if err != nil {
		return nil, nil, preloaded
	}
	var listed struct {
		IsError    bool `json:"isError"`
		Structured struct {
			Windows *[]listedWindow `json:"windows"`
		} `json:"structuredContent"`
	}
	if json.Unmarshal(data, &listed) != nil || listed.IsError || listed.Structured.Windows == nil {
		return nil, nil, preloaded
	}
	panelState := preloaded
	if platform == "darwin" && !panelState.attempted {
		panelState.attempted = true
		if panels, panelErr := modalPanels(c.authorizeMacAX(ctx, int(p)), int(p)); panelErr == nil {
			panelState.panels = panels
			panelState.ok = true
		}
	}
	var winTargetID windowsWindowIdentity
	var winCandIDs map[float64]windowsWindowIdentity
	if platform == "windows" {
		winTargetID = windowsInspectWindow(int64(p), int64(w))
		winCandIDs = make(map[float64]windowsWindowIdentity, len(*listed.Structured.Windows))
		for _, item := range *listed.Structured.Windows {
			if item.WindowID <= 0 || (item.PID > 0 && int(item.PID) != int(p)) {
				continue
			}
			winCandIDs[item.WindowID] = windowsInspectWindow(int64(p), int64(item.WindowID))
		}
	}
	c.mu.Lock()
	prev := c.winKnown[int(p)]
	var prevPanels map[float64]bool
	if c.panelKnown != nil {
		prevPanels = c.panelKnown[int(p)]
	}
	current := map[float64]bool{}
	var notes []json.RawMessage
	var newLayer0Candidates []listedWindow
	var windowsDialogIDs []uint32
	emitted := map[float64]bool{}
	driverFloating := map[float64]listedWindow{}
	for _, item := range *listed.Structured.Windows {
		if item.WindowID <= 0 {
			continue
		}
		if item.PID > 0 && int(item.PID) != int(p) {
			continue
		}
		if platform == "darwin" && isHelperMacWindow(item) {
			continue
		}
		var candID windowsWindowIdentity
		if platform == "windows" {
			candID = winCandIDs[item.WindowID]
			if isExcludedWindowsBackgroundWindow(item, candID) {
				continue
			}
		}
		if platform == "darwin" && item.Layer == floatingPanelLayer {
			if item.IsOnScreen && strings.TrimSpace(item.Title) != "" {
				driverFloating[item.WindowID] = item
			}
			continue
		}
		current[item.WindowID] = true
		if item.WindowID == w || !item.IsOnScreen {
			continue
		}
		if platform == "windows" && !isWindowsCandidateOwnedByTarget(candID, winTargetID, int64(w)) {
			continue
		}
		if prev != nil && !prev[item.WindowID] && !emitted[item.WindowID] {
			emitted[item.WindowID] = true
			note, _ := json.Marshal(map[string]string{
				"type": "text",
				"text": fmt.Sprintf("NEW_OWNED_WINDOW window_id=%d title=%q", int64(item.WindowID), item.Title),
			})
			notes = append(notes, note)
			if platform == "darwin" && item.Layer == 0 && strings.TrimSpace(item.Title) != "" {
				newLayer0Candidates = append(newLayer0Candidates, item)
			} else if platform == "windows" && isListableWindowsOwnedDialog(item, candID) {
				windowsDialogIDs = append(windowsDialogIDs, uint32(item.WindowID))
			}
		}
	}
	if platform == "darwin" && panelState.ok {
		currentPanels := map[float64]bool{}
		for _, panel := range panelState.panels {
			if !isListableMacFloatingPanel(panel, int(p), "") {
				continue
			}
			currentPanels[panel.WindowID] = true
			if panel.WindowID == w || emitted[panel.WindowID] {
				continue
			}
			if prevPanels != nil && !prevPanels[panel.WindowID] {
				emitted[panel.WindowID] = true
				note, _ := json.Marshal(map[string]string{
					"type": "text",
					"text": fmt.Sprintf("NEW_FLOATING_PANEL window_id=%v title=%q", panel.WindowID, panel.Title),
				})
				notes = append(notes, note)
			}
		}
		for wid, item := range driverFloating {
			if currentPanels[wid] {
				continue
			}
			currentPanels[wid] = true
			if wid == w || emitted[wid] {
				continue
			}
			if prevPanels != nil && !prevPanels[wid] {
				emitted[wid] = true
				note, _ := json.Marshal(map[string]string{
					"type": "text",
					"text": fmt.Sprintf("NEW_FLOATING_PANEL window_id=%v title=%q", wid, item.Title),
				})
				notes = append(notes, note)
			}
		}
		if c.panelKnown == nil {
			c.panelKnown = map[int]map[float64]bool{}
		}
		c.panelKnown[int(p)] = currentPanels
	}
	gone := c.replaceWinKnownLocked(int(p), current)
	c.mu.Unlock()
	c.forgetWindows(int(p), gone)

	confirmedDialogIDs := windowsDialogIDs
	for _, item := range newLayer0Candidates {
		if c.probeMacLayer0Modal(ctx, p, item.WindowID, session) {
			confirmedDialogIDs = append(confirmedDialogIDs, uint32(item.WindowID))
		}
	}
	return notes, confirmedDialogIDs, panelState
}

// probeMacLayer0Modal inspects a newly appeared layer-0 macOS window through
// cua-driver (which already holds Accessibility without macOS Automation) to
// confirm whether it is a modal dialog or sheet. Uses an unobserved shallow
// read so snapshot baselines are never overwritten.
func (c *cuaSession) probeMacLayer0Modal(ctx context.Context, pid, windowID float64, session any) bool {
	if c.client == nil || pid <= 0 || windowID <= 0 {
		return false
	}
	// Never probe an already-observed window: calling get_window_state in
	// cua-driver creates a new snapshot and invalidates the Agent's live tokens.
	if c.snapshots != nil && c.snapshots.hasBaseline(pid, windowID) {
		return false
	}
	probeCtx, cancel := context.WithTimeout(ctx, 800*time.Millisecond)
	defer cancel()
	data, err := c.client.requestUnobserved(probeCtx, "tools/call", map[string]any{
		"name": "get_window_state",
		"arguments": map[string]any{
			"pid":                        pid,
			"window_id":                  windowID,
			"session":                    session,
			"include_screenshot":         false,
			"include_accessibility_tree": true,
			"tree_format":                "both",
			"max_depth":                  float64(1),
			"max_elements":               float64(32),
			"timeout_ms":                 float64(800),
		},
	})
	if err != nil {
		return false
	}
	return isMacModalWindowState(data)
}

func (c *cuaSession) findMacSheetHostWindow(ctx context.Context, baseArgs map[string]any, picked []listedWindow, triedOwner any) (float64, json.RawMessage) {
	if c.client == nil {
		return 0, nil
	}
	pid := baseArgs["pid"]
	type sheetMatch struct {
		wid float64
		res json.RawMessage
	}
	var matches []sheetMatch
	scanCtx, scanCancel := context.WithTimeout(ctx, 2500*time.Millisecond)
	defer scanCancel()
	for _, item := range picked {
		if scanCtx.Err() != nil {
			break
		}
		if item.WindowID <= 0 || item.Layer != 0 || !item.IsOnScreen {
			continue
		}
		if item.WindowID == baseArgs["window_id"] || item.WindowID == triedOwner {
			continue
		}
		alreadyObserved := c.snapshots != nil && c.snapshots.hasBaseline(pid, item.WindowID)
		var (
			cand    json.RawMessage
			candErr error
		)
		if alreadyObserved {
			// Keep c.snapshots synchronized when inspecting an already-observed
			// sibling window so remap carries over any live element tokens on it.
			obsProbeArgs := map[string]any{
				"pid":                        pid,
				"window_id":                  item.WindowID,
				"session":                    baseArgs["session"],
				"include_screenshot":         false,
				"include_accessibility_tree": true,
				"tree_format":                "both",
				"timeout_ms":                 float64(windowRetryTimeoutMs),
			}
			probeCtx, cancel := context.WithTimeout(scanCtx, 1200*time.Millisecond)
			cand, candErr = c.client.request(probeCtx, "tools/call", map[string]any{"name": "get_window_state", "arguments": obsProbeArgs})
			cancel()
			if candErr != nil {
				c.snapshots.forgetWindow(pid, item.WindowID)
			}
		} else {
			probeArgs := maps.Clone(baseArgs)
			probeArgs["window_id"] = item.WindowID
			probeArgs["include_screenshot"] = false
			delete(probeArgs, "since")
			if probeArgs["max_depth"] == nil && probeArgs["query"] == nil {
				probeArgs["max_depth"] = float64(3)
				probeArgs["max_elements"] = float64(32)
				probeArgs["timeout_ms"] = float64(windowRetryTimeoutMs)
			}
			probeCtx, cancel := context.WithTimeout(scanCtx, 800*time.Millisecond)
			cand, candErr = c.client.requestUnobserved(probeCtx, "tools/call", map[string]any{"name": "get_window_state", "arguments": probeArgs})
			cancel()
		}
		if candErr != nil || failed(cand) || !isMacSheetHostState(cand) {
			continue
		}
		matches = append(matches, sheetMatch{wid: item.WindowID, res: cand})
		if len(matches) > 1 {
			return 0, nil
		}
	}
	if len(matches) != 1 {
		return 0, nil
	}
	winner := matches[0]
	obsArgs := maps.Clone(baseArgs)
	obsArgs["window_id"] = winner.wid
	obs, obsErr := c.client.request(ctx, "tools/call", map[string]any{"name": "get_window_state", "arguments": obsArgs})
	if obsErr == nil && !failed(obs) {
		return winner.wid, obs
	}
	if obsErr != nil && c.snapshots != nil {
		c.snapshots.forgetWindow(pid, winner.wid)
	}
	return winner.wid, winner.res
}

func (c *cuaSession) probeMacSheetHostForUnresolvedWindow(ctx context.Context, pid, unresolvedWid, session any) float64 {
	if c.client == nil {
		return 0
	}
	p, okP := asFloat64(pid)
	uWid, okW := asFloat64(unresolvedWid)
	if !okP || !okW || p <= 0 || uWid <= 0 {
		return 0
	}
	c.mu.Lock()
	var knownWids []float64
	if c.winKnown != nil {
		for wid := range c.winKnown[int(p)] {
			if wid > 0 && wid != uWid {
				knownWids = append(knownWids, wid)
			}
		}
	}
	c.mu.Unlock()
	if len(knownWids) == 0 {
		return 0
	}
	slices.Sort(knownWids)
	var matchedWid float64
	scanCtx, scanCancel := context.WithTimeout(ctx, 2000*time.Millisecond)
	defer scanCancel()
	for _, candWid := range knownWids {
		if scanCtx.Err() != nil {
			break
		}
		if c.isWindowOffscreen(candWid) || c.isWindowOtherSpace(candWid) {
			continue
		}
		alreadyObserved := c.snapshots != nil && c.snapshots.hasBaseline(p, candWid)
		var (
			data     json.RawMessage
			probeErr error
		)
		if alreadyObserved {
			probeCtx, cancel := context.WithTimeout(scanCtx, 1000*time.Millisecond)
			data, probeErr = c.client.request(probeCtx, "tools/call", map[string]any{
				"name": "get_window_state",
				"arguments": map[string]any{
					"pid":                        pid,
					"window_id":                  candWid,
					"session":                    session,
					"include_screenshot":         false,
					"include_accessibility_tree": true,
					"tree_format":                "both",
					"timeout_ms":                 float64(1000),
				},
			})
			cancel()
			if probeErr != nil {
				c.snapshots.forgetWindow(p, candWid)
			}
		} else {
			probeCtx, cancel := context.WithTimeout(scanCtx, 600*time.Millisecond)
			data, probeErr = c.client.requestUnobserved(probeCtx, "tools/call", map[string]any{
				"name": "get_window_state",
				"arguments": map[string]any{
					"pid":                        pid,
					"window_id":                  candWid,
					"session":                    session,
					"include_screenshot":         false,
					"include_accessibility_tree": true,
					"tree_format":                "both",
					"max_depth":                  float64(2),
					"max_elements":               float64(32),
					"timeout_ms":                 float64(600),
				},
			})
			cancel()
		}
		if probeErr == nil && isMacSheetHostState(data) {
			if matchedWid > 0 {
				return 0
			}
			matchedWid = candWid
		}
	}
	return matchedWid
}

func (c *cuaSession) windowHasUnresolvedAXUnobserved(ctx context.Context, pid any, windowID float64, session any) bool {
	if c.client == nil {
		return false
	}
	// An already-observed window with a recorded resolved AX snapshot is never
	// ax_window_unresolved; avoid re-snapshotting it and invalidating live tokens.
	if c.snapshots != nil && c.snapshots.hasBaseline(pid, windowID) && !c.isWindowAXUnresolved(windowID) {
		return false
	}
	probeBudget := 800 * time.Millisecond
	timeoutMS := 500
	if c.uiFeatures().SaveV2 {
		probeBudget = 1800 * time.Millisecond
		timeoutMS = 1500
	}
	probeCtx, cancel := context.WithTimeout(ctx, probeBudget)
	defer cancel()
	if c.uiFeatures().SaveV2 {
		if deadline, ok := probeCtx.Deadline(); ok {
			rem := int(time.Until(deadline).Milliseconds())
			if rem <= 0 {
				return false
			}
			if rem < timeoutMS {
				timeoutMS = rem
			}
		}
	}
	if session == nil {
		session = c.label
	}
	result, err := c.client.requestUnobserved(probeCtx, "tools/call", map[string]any{
		"name": "get_window_state",
		"arguments": map[string]any{
			"pid":                pid,
			"window_id":          windowID,
			"include_screenshot": false,
			"max_depth":          1,
			"max_elements":       5,
			"timeout_ms":         timeoutMS,
			"session":            session,
		},
	})
	if c.snapshots != nil {
		c.snapshots.forgetWindow(pid, windowID)
	}
	if err != nil {
		return false
	}
	var state struct {
		IsError    bool `json:"isError"`
		Structured struct {
			Degraded string            `json:"degraded_reason"`
			Tree     string            `json:"tree_markdown"`
			Elements []json.RawMessage `json:"elements"`
		} `json:"structuredContent"`
	}
	if json.Unmarshal(result, &state) != nil || state.IsError {
		return false
	}
	if state.Structured.Degraded == "ax_window_unresolved" {
		return true
	}
	// On macOS 26+, out-of-process ViewBridge NSSavePanel/NSOpenPanel sheets can
	// present an empty 0-element Layer-0 shell window above the host window
	// without setting degraded_reason="ax_window_unresolved". The caller still
	// verifies windowHostsAttachedSheet(target) before allowing input.
	return c.uiFeatures().SaveV2 && len(state.Structured.Elements) == 0 && strings.TrimSpace(state.Structured.Tree) == ""
}

func (c *cuaSession) windowHostsAttachedSheet(ctx context.Context, pid, windowID float64, session any) bool {
	if c.client == nil || pid <= 0 || windowID <= 0 {
		return false
	}
	if session == nil {
		session = c.label
	}
	if !c.uiFeatures().SaveV2 {
		probeCtx, cancel := context.WithTimeout(ctx, 800*time.Millisecond)
		defer cancel()
		data, err := c.client.requestUnobserved(probeCtx, "tools/call", map[string]any{
			"name": "get_window_state",
			"arguments": map[string]any{
				"pid":                        pid,
				"window_id":                  windowID,
				"session":                    session,
				"include_screenshot":         false,
				"include_accessibility_tree": true,
				"tree_format":                "both",
				"max_depth":                  float64(3),
				"timeout_ms":                 float64(800),
			},
		})
		if c.snapshots != nil {
			c.snapshots.forgetWindow(pid, windowID)
		}
		return err == nil && !failed(data) && isMacSheetHostState(data)
	}
	// AXSheet is a depth-1 child of AXWindow; keep the probe shallow and give
	// macOS XPC ViewBridge sheets enough time to respond.
	probeCtx, cancel := context.WithTimeout(ctx, 2800*time.Millisecond)
	defer cancel()
	probe := func(maxDepth, maxElements float64) (json.RawMessage, error) {
		timeoutMS := float64(2500)
		if deadline, ok := probeCtx.Deadline(); ok {
			rem := float64(time.Until(deadline).Milliseconds())
			if rem <= 0 {
				return nil, context.DeadlineExceeded
			}
			if rem < timeoutMS {
				timeoutMS = rem
			}
		}
		args := map[string]any{
			"pid":                        pid,
			"window_id":                  windowID,
			"session":                    session,
			"include_screenshot":         false,
			"include_accessibility_tree": true,
			"tree_format":                "both",
			"max_depth":                  maxDepth,
			"timeout_ms":                 timeoutMS,
		}
		if maxElements > 0 {
			args["max_elements"] = maxElements
		}
		return c.client.requestUnobserved(probeCtx, "tools/call", map[string]any{
			"name":      "get_window_state",
			"arguments": args,
		})
	}
	data, err := probe(2, 32)
	matched := err == nil && !failed(data) && isMacSheetHostState(data)
	if !matched && err == nil && !failed(data) && probeCtx.Err() == nil {
		// Wide document windows (e.g. TextEdit's AXRuler + toolbar) can fill 32
		// depth-2 nodes before reaching a direct-child AXSheet; re-probe depth-1
		// children without an element cap within the same budget.
		if shallow, shallowErr := probe(1, 0); shallowErr == nil && !failed(shallow) {
			matched = isMacSheetHostState(shallow)
		}
	}
	// The shallow unobserved probe replaces cua-driver's window snapshot without
	// recording full rows in c.snapshots; drop the baseline so the immediate
	// post-input withWindowState performs a clean full read instead of diffing
	// against an unrecorded snapshot_id.
	if c.snapshots != nil {
		c.snapshots.forgetWindow(pid, windowID)
	}
	return matched
}

func (c *cuaSession) verifiedAttachedSheetAboveTarget(ctx context.Context, pid float64, windows []listedWindow, targetIdx int, top *listedWindow, session any) (bool, map[float64]bool) {
	if c.client == nil || targetIdx < 0 || targetIdx >= len(windows) {
		return false, nil
	}
	target := windows[targetIdx]
	if target.Layer != 0 || !target.IsOnScreen {
		return false, nil
	}
	verifyCtx := ctx
	if c.uiFeatures().SaveV2 {
		var verifyCancel context.CancelFunc
		verifyCtx, verifyCancel = context.WithTimeout(ctx, 4500*time.Millisecond)
		defer verifyCancel()
	}
	checkedTop := top == nil || top.Layer == floatingPanelLayer
	var unresolved map[float64]bool
	for i, w := range windows {
		if w.WindowID == target.WindowID || !w.IsOnScreen {
			continue
		}
		isAbove := (top != nil && w.WindowID == top.WindowID) || w.ZIndex > target.ZIndex || (w.ZIndex == target.ZIndex && i < targetIdx)
		if !isAbove {
			continue
		}
		if top != nil && w.WindowID == top.WindowID {
			checkedTop = true
		}
		if w.Layer == floatingPanelLayer {
			continue
		}
		if verifyCtx.Err() != nil || w.Layer != 0 || !c.windowHasUnresolvedAXUnobserved(verifyCtx, pid, w.WindowID, session) {
			return false, nil
		}
		if unresolved == nil {
			unresolved = map[float64]bool{}
		}
		unresolved[w.WindowID] = true
	}
	if !checkedTop || len(unresolved) == 0 {
		return false, nil
	}
	if verifyCtx.Err() != nil || !c.windowHostsAttachedSheet(verifyCtx, pid, target.WindowID, session) {
		return false, nil
	}
	return true, unresolved
}

// foregroundInputTools send real HID events in foreground mode.
var foregroundInputTools = map[string]bool{"click": true, "double_click": true, "right_click": true, "drag": true, "scroll": true, "type_text": true, "press_key": true, "hotkey": true}

// modifiedClick sends a click with modifier keys, such as a cmd-click that
// adds a Finder row to the selection, as a foreground event: Cua holds a
// modifier only for those.
func modifiedClick(name string, arguments map[string]any) {
	modifiers, _ := arguments["modifier"].([]any)
	if runtime.GOOS == "darwin" && len(modifiers) > 0 && (name == "click" || name == "double_click" || name == "right_click") {
		arguments["delivery_mode"] = "foreground"
	}
}

// foregroundInput reports whether a call asks Cua for real HID events.
func foregroundInput(name string, arguments map[string]any) bool {
	return foregroundInputTools[name] && arguments["delivery_mode"] == "foreground"
}

// keyboardInput reports whether an input carries keys without an element or
// a screen point. On macOS such keys go to the focused field of the front
// app, as a person's keys do.
func keyboardInput(name string, arguments map[string]any) bool {
	_, token := arguments["element_token"]
	_, x := arguments["x"]
	return !token && !x && !located(name, arguments) && (name == "press_key" || name == "hotkey" || name == "type_text")
}

// located reports whether an input names its target by role and label
// instead of an element_token or a point. Only input tools take such a
// target; launch_app's name is an app name.
func located(name string, arguments map[string]any) bool {
	_, role := arguments["role"]
	_, label := arguments["name"]
	return inputTools[name] && (role || label)
}

// locatorTools take a role and label target on macOS.
var locatorTools = map[string]bool{"click": true, "double_click": true, "right_click": true, "scroll": true, "type_text": true, "set_value": true}

// locate replaces an input's role and label target with the token of the one
// element that has exactly that role and label, or value, in a fresh read of
// its window, so the target stays valid across the Agent's reads. A label
// that matches only part of another element's never counts: a vanished
// Delete must not become Delete all. Several matches need nth.
func (c *cuaSession) locate(ctx context.Context, name string, arguments map[string]any) error {
	if !locatorTools[name] {
		return fmt.Errorf("COMPUTER_TARGET_REQUIRED: %s takes no role and name target: %w", name, errNotSent)
	}
	if _, token := arguments["element_token"]; token {
		return fmt.Errorf("COMPUTER_TARGET_REQUIRED: name the target by element_token or by role and name, not both: %w", errNotSent)
	}
	role, _ := arguments["role"].(string)
	label, _ := arguments["name"].(string)
	// A name of only white space would match every element without a label.
	label = sameSpaces(label)
	if arguments["pid"] != nil && arguments["window_id"] == nil {
		if wid, ok := c.resolveWindowID(ctx, arguments["pid"], false); ok {
			arguments["window_id"] = wid
		}
	}
	if role == "" || label == "" || arguments["pid"] == nil || arguments["window_id"] == nil {
		return fmt.Errorf("COMPUTER_TARGET_REQUIRED: a role and name target needs pid, window_id, role and name: %w", errNotSent)
	}
	read, err := c.client.request(ctx, "tools/call", map[string]any{"name": "get_window_state", "arguments": map[string]any{
		"pid": arguments["pid"], "window_id": arguments["window_id"], "tree_format": "elements", "include_screenshot": false,
		"max_elements": 6000, "timeout_ms": float64(windowReadTimeoutMs), "session": arguments["session"]}})
	if err != nil {
		return err
	}
	var state struct {
		Structured struct {
			// elements_complete is false for every browser window, whose
			// toolbar Cua cannot prove whole, so only these two count.
			Truncated bool `json:"truncated"`
			Returned  *int `json:"returned_element_count"`
			Total     *int `json:"total_element_count"`
			Elements  []struct {
				Token string `json:"element_token"`
				Role  string `json:"role"`
				Label string `json:"label"`
				Value any    `json:"value"`
			} `json:"elements"`
		} `json:"structuredContent"`
	}
	_ = json.Unmarshal(read, &state)
	if state.Structured.Truncated || state.Structured.Returned != nil && state.Structured.Total != nil && *state.Structured.Returned < *state.Structured.Total {
		// An element left out of the read could be a second match.
		return fmt.Errorf("COMPUTER_TARGET_UNREADABLE: window %v was read only in part, so a %s labeled %q cannot be proven to be the only one; use an element_token from a read: %w", arguments["window_id"], role, label, errNotSent)
	}
	var matches []string
	for _, element := range state.Structured.Elements {
		value, _ := element.Value.(string)
		if element.Role == role && (sameSpaces(element.Label) == label || sameSpaces(value) == label) {
			matches = append(matches, element.Token)
		}
	}
	nth, hasNth := arguments["nth"].(float64)
	switch {
	case len(matches) == 0:
		return fmt.Errorf("COMPUTER_TARGET_NOT_FOUND: window %v shows no %s with exactly the label %q: %w", arguments["window_id"], role, label, errNotSent)
	case !hasNth && len(matches) > 1:
		return fmt.Errorf("COMPUTER_TARGET_AMBIGUOUS: window %v shows %d %s elements labeled %q; pass nth, from 0, or an element_token: %w", arguments["window_id"], len(matches), role, label, errNotSent)
	case hasNth && (nth < 0 || int(nth) >= len(matches)):
		return fmt.Errorf("COMPUTER_TARGET_NOT_FOUND: window %v shows %d %s elements labeled %q, so nth %v is out of range: %w", arguments["window_id"], len(matches), role, label, nth, errNotSent)
	}
	arguments["element_token"] = matches[int(nth)]
	delete(arguments, "role")
	delete(arguments, "name")
	delete(arguments, "nth")
	return nil
}

// sameSpaces writes every run of white space as one space: a page label may
// hold a no-break space, which reads the same as the space the Agent writes.
func sameSpaces(text string) string {
	return strings.Join(strings.Fields(text), " ")
}

// listedWindow is one window from Cua list_windows.
type listedWindow struct {
	WindowID   float64 `json:"window_id"`
	PID        float64 `json:"pid"`
	Title      string  `json:"title"`
	AppName    string  `json:"app_name"`
	Layer      int     `json:"layer"`
	ZIndex     int     `json:"z_index"`
	IsOnScreen bool    `json:"is_on_screen"`
	Minimized  bool    `json:"minimized,omitempty"`
	// OnCurrentSpace is false for a window on another Space than the one
	// the user is on; Cua leaves it out when it cannot tell.
	OnCurrentSpace *bool `json:"on_current_space"`
	Bounds         struct {
		X      *float64 `json:"x"`
		Y      *float64 `json:"y"`
		Width  float64  `json:"width"`
		Height float64  `json:"height"`
	} `json:"bounds"`
}

// frontmostPID returns the pid of the macOS front application.
var frontmostPID = func(ctx context.Context) (int, error) {
	front, err := exec.CommandContext(ctx, "/usr/bin/lsappinfo", "front").Output()
	if err != nil {
		return 0, err
	}
	return lsappPID(ctx, strings.TrimSpace(string(front)))
}

// lsappPID returns the pid of a running application, named by bundle id,
// name or Launch Services ASN.
// lookupRunningAppPID resolves a macOS application name or bundle path to its
// running PID; overridable in tests.
var lookupRunningAppPID = lsappPID

func lsappPID(ctx context.Context, app string) (int, error) {
	info, err := exec.CommandContext(ctx, "/usr/bin/lsappinfo", "info", "-only", "pid", app).Output()
	if err != nil {
		return 0, err
	}
	_, value, _ := strings.Cut(strings.TrimSpace(string(info)), "=")
	pid, err := strconv.Atoi(strings.TrimSpace(value))
	if err == nil && pid > 0 {
		return pid, nil
	}
	// lsappinfo resolves a bundle id or name only while one instance runs.
	// With a second instance, such as a test Chrome with its own profile,
	// the first registered one is the instance Launch Services opens URLs in.
	for _, key := range []string{"bundleid", "name"} {
		found, findErr := exec.CommandContext(ctx, "/usr/bin/lsappinfo", "find", key+"="+app).Output()
		asn, _, _ := strings.Cut(strings.TrimSpace(string(found)), " ")
		if findErr != nil || !strings.HasPrefix(asn, "ASN:") {
			continue
		}
		return lsappPID(ctx, strings.TrimSuffix(asn, ":"))
	}
	if list, listErr := exec.CommandContext(ctx, "/usr/bin/lsappinfo", "list").Output(); listErr == nil {
		if pid := lsappListPID(string(list), app); pid > 0 {
			return pid, nil
		}
	}
	return 0, fmt.Errorf("%s is not running", app)
}

// topWindow returns the app's key window: the recorded key window, or a
// window opened in front of it since; without a record, the front window by
// z_index. It returns nil when the app shows no window.
func (c *cuaSession) topWindow(ctx context.Context, pid any) (*listedWindow, error) {
	_, top, err := c.focusedWindow(ctx, pid)
	return top, err
}

// frontKeyWindow returns the highest-ranked window that can hold primary key
// focus, preferring current-Space on-screen ordinary/modal windows over
// floating utility panels (layer 3), and then open other-Space ordinary/modal
// windows over minimized ones.
func frontKeyWindow(windows []listedWindow) *listedWindow {
	for i := range windows {
		if windows[i].IsOnScreen && windows[i].Layer != floatingPanelLayer {
			return &windows[i]
		}
	}
	for i := range windows {
		if isOtherSpaceWindow(windows[i]) && windows[i].Layer != floatingPanelLayer {
			return &windows[i]
		}
	}
	return &windows[0]
}

// focusedWindow is topWindow that also returns the app's windows.
func (c *cuaSession) focusedWindow(ctx context.Context, pid any) ([]listedWindow, *listedWindow, error) {
	windows, err := c.appWindows(ctx, pid)
	if err != nil || len(windows) == 0 {
		return nil, nil, err
	}
	number, _ := pid.(float64)
	c.mu.Lock()
	record, ok := c.focus[int(number)]
	sentInput := !c.input[int(number)].IsZero()
	c.mu.Unlock()
	if !ok {
		return windows, frontKeyWindow(windows), nil
	}
	// A recorded window that closed or was minimized no longer holds the keys.
	index := slices.IndexFunc(windows, func(item listedWindow) bool { return item.WindowID == record.window && item.IsOnScreen })
	if index < 0 {
		return windows, frontKeyWindow(windows), nil
	}
	key, base, opened := &windows[index], windows[index].ZIndex, false
	for i := range windows {
		// An off-screen helper window, such as a Save panel's accessory
		// view, never holds the keys. Pre-existing or untitled floating utility
		// panels (layer 3) hover above ordinary windows without taking key
		// focus from them, whereas a newly opened named floating panel that
		// appeared after input (such as Preview's Inspector or Adjust Color) is
		// surfaced so focused reads discover it immediately. A titled window
		// opened since the record wins even below it: Cua ranks a new TextEdit
		// document under the documents TextEdit restored. An untitled one, such
		// as a sheet, must rank above it, since Finder shows short-lived
		// untitled windows.
		w := windows[i]
		if w.Layer == floatingPanelLayer && windows[index].Layer != floatingPanelLayer {
			if record.known[w.WindowID] || strings.TrimSpace(w.Title) == "" || !sentInput {
				continue
			}
		}
		if w.IsOnScreen && !record.known[w.WindowID] && (w.ZIndex > base || w.Title != "") {
			if !opened {
				key, opened = &windows[i], true
				continue
			}
			// Prefer unseen ordinary/sheet/modal windows (layers != 3) over unseen
			// layer-3 floating panels even though floating panels carry a higher z_index.
			if key.Layer == floatingPanelLayer && w.Layer != floatingPanelLayer {
				key = &windows[i]
				continue
			}
			if key.Layer != floatingPanelLayer && w.Layer == floatingPanelLayer {
				continue
			}
			if w.ZIndex > key.ZIndex {
				key = &windows[i]
			}
		}
	}
	return windows, key, nil
}

// windowHasUnresolvedAX probes whether windowID lacks an Accessibility window
// node (ax_window_unresolved), which distinguishes attached borderless/child
// overlays from interactive sheets and dialogs.
func (c *cuaSession) windowHasUnresolvedAX(ctx context.Context, pid any, windowID float64) bool {
	probeCtx, cancel := context.WithTimeout(ctx, 800*time.Millisecond)
	defer cancel()
	result, err := c.client.request(probeCtx, "tools/call", map[string]any{
		"name": "get_window_state",
		"arguments": map[string]any{
			"pid":                pid,
			"window_id":          windowID,
			"include_screenshot": false,
			"max_depth":          1,
			"max_elements":       5,
			"timeout_ms":         500,
			"session":            c.label,
		},
	})
	if err != nil {
		return false
	}
	var state cuaResult
	return json.Unmarshal(result, &state) == nil && !state.IsError && state.Structured.Degraded == "ax_window_unresolved"
}

// hasHigherOnScreenWindow reports whether at least one other on-screen window
// of the same app ranks strictly above windows[targetIdx] in WindowServer order.
func hasHigherOnScreenWindow(windows []listedWindow, targetIdx int) bool {
	if targetIdx < 0 || targetIdx >= len(windows) {
		return false
	}
	target := windows[targetIdx]
	for _, w := range windows {
		if w.WindowID != target.WindowID && w.IsOnScreen && w.ZIndex > target.ZIndex {
			return true
		}
	}
	return false
}

// nonBlockingAboveTarget reports whether every on-screen window ranked ahead
// of targetWindow (including top when non-nil) is a non-blocking overlay
// rather than a real sibling document, sheet, or modal dialog. Any higher
// window accepted solely via unresolved-AX probing is returned in unresolved so
// callers do not record it in c.focus[pid].known and bypass keyboard guards.
func (c *cuaSession) nonBlockingAboveTarget(ctx context.Context, pid float64, windows []listedWindow, targetIdx int, top *listedWindow, allowUnresolvedAX bool) (bool, map[float64]bool) {
	if targetIdx < 0 || targetIdx >= len(windows) {
		return false, nil
	}
	target := windows[targetIdx]
	if target.Layer != 0 || !target.IsOnScreen {
		return false, nil
	}
	checkedTop := top == nil
	var unresolved map[float64]bool
	for _, w := range windows {
		if w.WindowID == target.WindowID || !w.IsOnScreen {
			continue
		}
		if (top == nil || w.WindowID != top.WindowID) && w.ZIndex <= target.ZIndex {
			continue
		}
		if top != nil && w.WindowID == top.WindowID {
			checkedTop = true
		}
		if w.Layer == floatingPanelLayer {
			continue
		}
		if w.Layer != 0 || strings.TrimSpace(w.Title) != "" {
			return false, nil
		}
		if nonBlockingOverlayWindow(ctx, int(pid), w.WindowID) {
			continue
		}
		if allowUnresolvedAX && strings.TrimSpace(target.Title) != "" && c.windowHasUnresolvedAX(ctx, pid, w.WindowID) {
			if unresolved == nil {
				unresolved = map[float64]bool{}
			}
			unresolved[w.WindowID] = true
			continue
		}
		return false, nil
	}
	return checkedTop, unresolved
}

// remember records window as the key window of the front app pid.
func (c *cuaSession) remember(ctx context.Context, pid int, window float64) {
	windows, err := c.appWindows(ctx, float64(pid))
	if err != nil {
		return
	}
	c.record(pid, window, windows)
}

// record sets window as the key window of app pid, with windows as the
// windows the app showed then.
func (c *cuaSession) record(pid int, window float64, windows []listedWindow) {
	c.recordExcluding(pid, window, windows, nil)
}

// markFocusKnown adds windowID to c.focus[pid].known without altering the
// tracked layer-0 baseline window.
func (c *cuaSession) markFocusKnown(pid int, windowID float64) {
	c.mu.Lock()
	defer c.mu.Unlock()
	rec, ok := c.focus[pid]
	if !ok {
		return
	}
	known := maps.Clone(rec.known)
	if known == nil {
		known = map[float64]bool{}
	}
	known[windowID] = true
	rec.known = known
	c.focus[pid] = rec
}

// recordExcluding sets window as the key window of app pid while omitting any
// window IDs in exclude from known so unverified overlays such as Save sheets
// still trigger keyboard focus checks.
func (c *cuaSession) recordExcluding(pid int, window float64, windows []listedWindow, exclude map[float64]bool) {
	known := map[float64]bool{}
	for _, item := range windows {
		if exclude[item.WindowID] {
			continue
		}
		known[item.WindowID] = true
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.focus == nil {
		c.focus = map[int]focusRecord{}
	}
	c.focus[pid] = focusRecord{window: window, known: known}
}

// errNotSent marks an input the Computer refused before any of it reached
// the driver, so resending it after a fix cannot repeat an effect.
var errNotSent = errors.New("nothing was sent")

type frontWindowBlockedError struct{}

func (frontWindowBlockedError) Error() string { return errNotSent.Error() }
func (frontWindowBlockedError) Unwrap() []error {
	return []error{errNotSent, uiruntime.ErrFrontWindowBlocked}
}

var errNotSentFrontWindowBlocked error = frontWindowBlockedError{}

// focusApp puts the app of a macOS key or foreground input in front and
// leaves it there, so the input reaches the app's focused field.
//
// It brings an app forward only on the Operation's first input or from the
// Computer's own previous app: when the user has brought another app to the
// front since, the user has taken over and nothing is sent. It never fronts
// a window of an app that is already in front, which would end a rename
// field or close a menu, and never redirects input to another window.
// spaceSwitchWait bounds how long macOS gets to finish switching Spaces when
// bringing an off-Space app window into view.
var spaceSwitchWait = 1500 * time.Millisecond
var spaceSwitchPoll = 150 * time.Millisecond

// bringOtherSpaceWindowOnScreen switches macOS to the Space holding windowID
// of pid. Calling cua-driver bring_to_front with window_id while the window is
// off-Space can fail immediately because AXWindows excludes inactive Spaces;
// activating the app at process level first (and falling back to a Launch
// Services reopen if the app was already frontmost on another Space) lets
// macOS complete the Space transition before verifying visibility.
func (c *cuaSession) bringOtherSpaceWindowOnScreen(ctx context.Context, pid int, windowID float64) error {
	if runtime.GOOS != "darwin" || pid <= 0 {
		return nil
	}
	if own, err := c.isAgentChrome(ctx, float64(pid), windowID); err != nil {
		return err
	} else if own {
		return errAgentChromeOffSpace
	}
	syncLeasedIfFront := func() {
		if front, frontErr := frontmostPID(ctx); frontErr == nil && front == pid {
			c.mu.Lock()
			c.leased = pid
			c.mu.Unlock()
		}
	}
	if _, err := c.client.request(ctx, "tools/call", map[string]any{
		"name":      "bring_to_front",
		"arguments": map[string]any{"pid": float64(pid), "session": c.label},
	}); err != nil {
		return err
	}
	syncLeasedIfFront()

	checkVisible := func() (done bool, windows []listedWindow, err error) {
		windows, err = c.appWindows(ctx, float64(pid))
		if err != nil {
			return false, nil, err
		}
		if windowID > 0 {
			idx := slices.IndexFunc(windows, func(item listedWindow) bool { return item.WindowID == windowID })
			if idx < 0 {
				return false, nil, fmt.Errorf("COMPUTER_WINDOW_NOT_FOUND: window %v closed while switching to its desktop: %w", windowID, errNotSent)
			}
			if windows[idx].IsOnScreen {
				return true, windows, nil
			}
			if !isOtherSpaceWindow(windows[idx]) {
				return false, nil, fmt.Errorf("COMPUTER_INPUT_NOT_SENT: window %v is minimized or hidden rather than open on another Space: %w", windowID, errNotSent)
			}
			return false, windows, nil
		}
		if slices.ContainsFunc(windows, func(item listedWindow) bool { return item.IsOnScreen && item.Layer != floatingPanelLayer }) {
			return true, windows, nil
		}
		return false, windows, nil
	}

	finishOnScreen := func(windows []listedWindow) error {
		syncLeasedIfFront()
		if windowID <= 0 {
			return nil
		}
		c.clearWindowOtherSpace(windowID)
		c.setWindowAXUnresolved(windowID, false)
		top := frontKeyWindow(windows)
		if top != nil && top.WindowID != windowID {
			// On a multi-window app on Space 2, process-level activation can
			// bring a sibling window above windowID. Raise exact windowID now
			// that it is on the active Space.
			raiseRes, err := c.client.request(ctx, "tools/call", map[string]any{
				"name":      "bring_to_front",
				"arguments": map[string]any{"pid": float64(pid), "window_id": windowID, "session": c.label},
			})
			if err != nil {
				return err
			}
			syncLeasedIfFront()
			if !failed(raiseRes) {
				c.remember(ctx, pid, windowID)
			}
		} else if top != nil && top.WindowID == windowID {
			c.record(pid, windowID, windows)
		}
		return nil
	}

	// Phase 1: wait for process-level activation to complete macOS's Space swoosh.
	activateBudget := min(spaceSwitchWait/3, 450*time.Millisecond)
	activateDeadline := time.Now().Add(activateBudget)
	for poll := 0; ; poll++ {
		done, windows, err := checkVisible()
		if err != nil {
			return err
		}
		if done {
			return finishOnScreen(windows)
		}
		if poll >= 2 && time.Now().After(activateDeadline) {
			break
		}
		if err := sleepContext(ctx, spaceSwitchPoll); err != nil {
			return err
		}
	}

	// Phase 2: if pid was already frontmost (e.g. user swiped Spaces without
	// clicking another app), activate alone does not switch Spaces; send one
	// Launch Services reopen event and give it a fresh settle window.
	if reopenMacApp(ctx, pid) {
		syncLeasedIfFront()
		reopenDeadline := time.Now().Add(spaceSwitchWait)
		for {
			done, windows, err := checkVisible()
			if err != nil {
				return err
			}
			if done {
				return finishOnScreen(windows)
			}
			if time.Now().After(reopenDeadline) {
				break
			}
			if err := sleepContext(ctx, spaceSwitchPoll); err != nil {
				return err
			}
		}
	}
	syncLeasedIfFront()
	if windowID > 0 {
		return fmt.Errorf("COMPUTER_WINDOW_OFF_SPACE: window %v is open on another macOS desktop (Space) and macOS did not switch to it automatically; enable System Settings > Desktop & Dock > Mission Control > 'When switching to an application, switch to a Space with open windows for the application' or move the window to this desktop: %w", windowID, errNotSent)
	}
	return fmt.Errorf("COMPUTER_WINDOW_OFF_SPACE: the app with pid %d only has windows on another macOS desktop (Space) and macOS did not switch to it automatically; enable System Settings > Desktop & Dock > Mission Control > 'When switching to an application, switch to a Space with open windows for the application' or move the app to this desktop: %w", pid, errNotSent)
}

func (c *cuaSession) focusApp(ctx context.Context, name string, arguments map[string]any) error {
	_, err := c.focusAppWithPanel(ctx, name, arguments)
	return err
}

func (c *cuaSession) focusAppWithPanel(ctx context.Context, name string, arguments map[string]any) (bool, error) {
	pid, window := arguments["pid"], arguments["window_id"]
	number, ok := pid.(float64)
	if !ok {
		return false, fmt.Errorf("COMPUTER_TARGET_REQUIRED: keys and foreground input need the pid of the app: %w", errNotSent)
	}
	if _, ok := window.(float64); window != nil && !ok {
		return false, fmt.Errorf("COMPUTER_TARGET_REQUIRED: window_id must be a number: %w", errNotSent)
	}
	if window == nil && !keyboardInput(name, arguments) && name != "invoke_menu" {
		return false, fmt.Errorf("COMPUTER_TARGET_REQUIRED: foreground input at an element or point needs pid and window_id: %w", errNotSent)
	}
	// A floating or modal panel sits above the app's ordinary windows without
	// being one of them, so the front-window check and bring_to_front do not know it.
	panel := window != nil && c.isTargetModalPanel(ctx, pid, window, false)
	isPointer := foregroundInput(name, arguments) && !keyboardInput(name, arguments)
	var fronted any
	switchedSpace := false
	for attempt := range 4 {
		if attempt > 0 && window != nil && !panel {
			panel = c.isTargetModalPanel(ctx, pid, window, false)
		}
		front, err := c.checkFront(ctx, int(number))
		if err != nil {
			return false, err
		}
		if front == int(number) && fronted != nil {
			c.remember(ctx, front, fronted.(float64))
		}
		windows, top, err := c.focusedWindow(ctx, pid)
		if err != nil {
			return false, err
		}
		if panel && !switchedSpace && top != nil && isOtherSpaceWindow(*top) {
			switchedSpace = true
			if err := c.bringOtherSpaceWindowOnScreen(ctx, int(number), 0); err != nil {
				return false, err
			}
			continue
		}
		if front == int(number) && window != nil && panel && !c.isTargetModalPanel(ctx, pid, window, true) {
			// Once the app is frontmost, an ordered-out/dismissed panel is no
			// longer on screen; fall through to exact-window validation so input
			// is refused instead of leaking to the main document window.
			panel = false
		}
		targetIdx := -1
		if window != nil && !panel {
			windowIdx := slices.IndexFunc(windows, func(item listedWindow) bool {
				return item.WindowID == window.(float64)
			})
			if windowIdx >= 0 && windows[windowIdx].IsOnScreen {
				targetIdx = windowIdx
			} else if len(windows) > 0 {
				otherSpace := windowIdx >= 0 && isOtherSpaceWindow(windows[windowIdx])
				if otherSpace && !switchedSpace {
					switchedSpace = true
					if err := c.bringOtherSpaceWindowOnScreen(ctx, int(number), window.(float64)); err != nil {
						return false, err
					}
					continue
				}
				fallback := frontKeyWindow(windows)
				if (!otherSpace && fallback.IsOnScreen) || front == int(number) || attempt > 0 {
					if !fallback.IsOnScreen || fallback.WindowID == window {
						return false, fmt.Errorf("COMPUTER_INPUT_NOT_SENT: window %v is not an on-screen focusable window of this app: %w. Call list_windows or pass only pid to follow the app's current focus", window, errNotSent)
					}
					return false, fmt.Errorf("COMPUTER_INPUT_NOT_SENT: window %v is not an on-screen focusable window of this app; the app's front window is window %v %q: %w. Act on window %v or pass only pid to follow the app's current focus", window, fallback.WindowID, fallback.Title, errNotSent, fallback.WindowID)
				}
			}
		} else if window == nil && !panel && top != nil && isOtherSpaceWindow(*top) && !switchedSpace {
			switchedSpace = true
			if err := c.bringOtherSpaceWindowOnScreen(ctx, int(number), top.WindowID); err != nil {
				return false, err
			}
			continue
		}
		if front == int(number) {
			effectiveTop := top
			if window != nil && !panel && (effectiveTop == nil || effectiveTop.WindowID != window) {
				if targetIdx >= 0 {
					if underOverlays, unresolved := c.nonBlockingAboveTarget(ctx, number, windows, targetIdx, effectiveTop, isPointer); underOverlays {
						effectiveTop = &windows[targetIdx]
						c.recordExcluding(front, effectiveTop.WindowID, windows, unresolved)
					}
				}
			}
			explicitSheet, _ := ctx.Value(cuaAttachedSheetKey{}).(bool)
			proactiveSheet := !explicitSheet && c.uiFeatures().SaveV2 && runtime.GOOS == "darwin" && window != nil && !panel && !isPointer && c.isSheetHost(pid, window)
			if (explicitSheet || proactiveSheet) && runtime.GOOS == "darwin" && window != nil && !panel && !isPointer {
				liveTop := frontKeyWindow(windows)
				if liveTop == nil || targetIdx < 0 {
					return false, fmt.Errorf("COMPUTER_INPUT_NOT_SENT: window %v is not the app's front window: %w", window, errNotSentFrontWindowBlocked)
				}
				if liveTop.WindowID != window || hasHigherOnScreenWindow(windows, targetIdx) {
					okSheet, sheetUnresolved := c.verifiedAttachedSheetAboveTarget(ctx, number, windows, targetIdx, liveTop, arguments["session"])
					if !okSheet {
						if proactiveSheet {
							c.clearSheetHost(window)
						}
						return false, fmt.Errorf("COMPUTER_INPUT_NOT_SENT: window %v is not the app's front window; window %v %q of this app is in front of it and would receive the input: %w", window, liveTop.WindowID, liveTop.Title, errNotSentFrontWindowBlocked)
					}
					panel = true
					effectiveTop = &windows[targetIdx]
					c.recordExcluding(front, effectiveTop.WindowID, windows, sheetUnresolved)
				} else if c.windowHostsAttachedSheet(ctx, number, windows[targetIdx].WindowID, arguments["session"]) {
					panel = true
					effectiveTop = &windows[targetIdx]
				} else if explicitSheet {
					return false, fmt.Errorf("COMPUTER_INPUT_NOT_SENT: window %v no longer hosts an active sheet: %w", window, errNotSentFrontWindowBlocked)
				} else {
					c.clearSheetHost(window)
				}
			}
			if window != nil && !panel && (effectiveTop == nil || effectiveTop.WindowID != window) {
				above := "no window of this app is shown"
				if effectiveTop != nil {
					above = fmt.Sprintf("window %v %q of this app is in front of it and would receive the input", effectiveTop.WindowID, effectiveTop.Title)
				}
				if isPointer {
					return false, fmt.Errorf("COMPUTER_INPUT_NOT_SENT: window %v is not the app's front window; %s: %w. Use a background click (omit delivery_mode) or call bring_to_front with window %v first", window, above, errNotSent, window)
				}
				return false, fmt.Errorf("COMPUTER_INPUT_NOT_SENT: window %v is not the app's front window; %s: %w. To type into the app's focused field, pass only pid. To use window %v, call bring_to_front with it first", window, above, errNotSentFrontWindowBlocked, window)
			}
			if effectiveTop != nil {
				c.mu.Lock()
				_, recorded := c.focus[front]
				c.mu.Unlock()
				if !recorded {
					c.record(front, effectiveTop.WindowID, windows)
				}
			}
			c.mu.Lock()
			c.leased = front
			c.mu.Unlock()
			return panel, nil
		}
		if attempt == 3 {
			return false, fmt.Errorf("COMPUTER_INPUT_NOT_SENT: the app with pid %v did not come to the front; the front app has pid %d: %w", pid, front, errNotSent)
		}
		if attempt > 0 {
			// macOS can refuse the first activation of a window that has just opened.
			if err := sleepContext(ctx, 300*time.Millisecond); err != nil {
				return false, err
			}
		}
		// A window the Agent named, or else the app's key window, comes
		// forward with the app.
		fronted = window
		if panel {
			fronted = nil
		} else if fronted == nil {
			c.mu.Lock()
			named, ok := c.named[int(number)]
			c.mu.Unlock()
			if ok && c.shows(ctx, pid, named) {
				fronted = named
			} else if top != nil {
				fronted = top.WindowID
			}
		}
		arguments := map[string]any{"pid": pid, "session": c.label}
		if fronted != nil {
			arguments["window_id"] = fronted
		}
		// Cua reports an activation it could not fully verify as an error,
		// although the app may have come to the front; the next pass checks.
		frontRes, err := c.client.request(ctx, "tools/call", map[string]any{"name": "bring_to_front", "arguments": arguments})
		if err != nil {
			return false, err
		}
		// When an alive app has zero open windows (e.g. TextEdit after closing
		// its last document), cua-driver cannot raise a top-level window. Activate
		// the process directly so windowless hotkeys like Cmd+N succeed.
		if fronted == nil && (len(windows) == 0 || (failed(frontRes) && strings.Contains(string(frontRes), "No eligible top-level windows found"))) {
			if _, actErr := c.activateWindowlessApp(ctx, int(number)); actErr != nil {
				return false, actErr
			}
		}
	}
	return panel, nil
}

// activateWindowlessApp activates an alive macOS application with zero open
// windows and waits up to 900 ms for frontmostPID to confirm it came forward,
// falling back to a Launch Services reopen when cooperative AppKit activation
// from the background helper is ignored by WindowServer.
func (c *cuaSession) activateWindowlessApp(ctx context.Context, pid int) (bool, error) {
	if pid <= 0 {
		return false, nil
	}
	if _, _, alive := pidAppIdentity(ctx, pid); !alive {
		return false, nil
	}
	activateAppPID(ctx, pid)
	reopened := false
	started := time.Now()
	waitUntil := started.Add(900 * time.Millisecond)
	for {
		if front, frontErr := frontmostPID(ctx); frontErr == nil && front == pid {
			c.mu.Lock()
			c.leased = front
			c.mu.Unlock()
			return true, nil
		}
		if !reopened && time.Since(started) >= 150*time.Millisecond {
			reopened = true
			reopenMacApp(ctx, pid)
		}
		if time.Now().After(waitUntil) {
			return false, nil
		}
		if sleepErr := sleepContext(ctx, 100*time.Millisecond); sleepErr != nil {
			return false, sleepErr
		}
	}
}

// shows reports whether the app still shows window.
func (c *cuaSession) shows(ctx context.Context, pid any, window float64) bool {
	windows, err := c.appWindows(ctx, pid)
	return err == nil && slices.ContainsFunc(windows, func(item listedWindow) bool { return item.WindowID == window })
}

var lingerHostBundlePrefixes = []string{
	"com.simplexai.linger.desktop",
	"com.heylinger.desktop",
	"com.heylinger.window-share",
	"com.heylinger.linger",
}

// isLingerHostApp reports whether pid belongs to the Linger desktop client or
// its window-share helper so checking chat in Linger between desktop actions
// does not trigger COMPUTER_USER_TOOK_OVER.
var isLingerHostApp = func(ctx context.Context, pid int) bool {
	if runtime.GOOS != "darwin" || pid <= 0 {
		return false
	}
	bundleID, _, ok := pidAppIdentity(ctx, pid)
	if !ok {
		return false
	}
	lower := strings.ToLower(strings.TrimSpace(bundleID))
	for _, prefix := range lingerHostBundlePrefixes {
		if lower == prefix || strings.HasPrefix(lower, prefix+".") {
			return true
		}
	}
	return false
}

// isOwnedBrowserPID reports whether pid belongs to this Operation's own
// managed Playwright Chrome or isolated zero-CDP Agent Chrome process (never
// the user's everyday Chrome), so switching between browser and desktop in the
// same Operation does not trigger a false COMPUTER_USER_TOOK_OVER.
func (c *cuaSession) isOwnedBrowserPID(ctx context.Context, pid int) bool {
	if runtime.GOOS != "darwin" || pid <= 0 || c.op == nil || c.op.manager == nil {
		return false
	}
	m := c.op.manager
	if c.op.spec.AgentID != "" && strings.TrimSpace(m.options.StateDirectory) != "" {
		m.mu.Lock()
		nb := m.browsers[c.op.spec.AgentID]
		m.mu.Unlock()
		if nb != nil && nb.done != nil {
			select {
			case <-nb.done:
				nb = nil
			default:
			}
		}
		if nb != nil {
			sum := sha256.Sum256([]byte(c.op.spec.AgentID))
			profile := filepath.Join(m.options.StateDirectory, "computer-tools", "browser-profiles", hex.EncodeToString(sum[:]))
			if ownPID, _, err := agentChromePID(ctx, profile); err == nil && ownPID > 0 && ownPID == pid {
				return true
			}
		}
	}
	m.mu.Lock()
	ownsAgentChrome := m.agentChromeOwner == c.op
	m.mu.Unlock()
	return ownsAgentChrome && isIsolatedAntiBotBrowserPID(ctx, c.op, pid)
}

// checkFront returns the front app's pid, or refuses when the user has
// brought an app forward that is neither the target, the Computer's own
// last-fronted app, Linger itself, nor this Operation's own managed browser.
func (c *cuaSession) checkFront(ctx context.Context, target int) (int, error) {
	front, err := frontmostPID(ctx)
	if err != nil {
		return 0, err
	}
	c.mu.Lock()
	leased := c.leased
	c.mu.Unlock()
	if front != target && leased != 0 && front != leased && !isLingerHostApp(ctx, front) && !c.isOwnedBrowserPID(ctx, front) {
		return 0, fmt.Errorf("COMPUTER_USER_TOOK_OVER: the user brought the app with pid %d to the front, so the Computer does not take the screen back by itself: %w. Ask the user, or if continuing an approved task call await app.bring_to_front() (or ui.computer.bring_to_front({pid, window_id}))", front, errNotSent)
	}
	return front, nil
}

// pasteboardScript keeps the pasteboard's items while text passes through
// it: "save" archives every item before it touches the pasteboard, puts the
// text there, marked transient for clipboard managers, and prints the change
// count and the archive; "restore <count>" puts the archive back unless the
// pasteboard changed since, so a file the Agent copied in Finder survives.
const pasteboardScript = `ObjC.import('AppKit');
function run(argv) {
	const pb = $.NSPasteboard.generalPasteboard;
	const input = $.NSString.alloc.initWithDataEncoding($.NSFileHandle.fileHandleWithStandardInput.readDataToEndOfFile, $.NSUTF8StringEncoding);
	if (argv[0] === 'save') {
		const saved = $.NSMutableArray.array;
		const items = pb.pasteboardItems;
		for (let i = 0; i < items.count; i++) {
			const item = items.objectAtIndex(i);
			const kept = $.NSMutableDictionary.dictionary;
			for (let j = 0; j < item.types.count; j++) {
				const type = item.types.objectAtIndex(j);
				const data = item.dataForType(type);
				if (!data.isNil()) kept.setObjectForKey(data, type);
			}
			saved.addObject(kept);
		}
		const archived = $.NSPropertyListSerialization.dataWithPropertyListFormatOptionsError(saved, $.NSPropertyListBinaryFormat_v1_0, 0, null).base64EncodedStringWithOptions(0).js;
		pb.clearContents;
		pb.setStringForType(input, $.NSPasteboardTypeString);
		// Clipboard managers skip transient and concealed items.
		pb.setStringForType($(''), 'org.nspasteboard.TransientType');
		pb.setStringForType($(''), 'org.nspasteboard.ConcealedType');
		return pb.changeCount + '\n' + archived;
	}
	if (Number(pb.changeCount) !== Number(argv[1])) return 'changed';
	const data = $.NSData.alloc.initWithBase64EncodedStringOptions(input, 1);
	const saved = $.NSPropertyListSerialization.propertyListWithDataOptionsFormatError(data, 0, null, null);
	const items = $.NSMutableArray.array;
	for (let i = 0; i < saved.count; i++) {
		const kept = saved.objectAtIndex(i);
		const item = $.NSPasteboardItem.alloc.init;
		for (let j = 0; j < kept.allKeys.count; j++) {
			const type = kept.allKeys.objectAtIndex(j);
			item.setDataForType(kept.objectForKey(type), type);
		}
		items.addObject(item);
	}
	pb.clearContents;
	if (items.count > 0) pb.writeObjects(items);
	return 'restored';
}
`

// setClipboard puts text on the pasteboard and returns how to put the
// earlier items back. Saving and restoring run outside the call's context: a
// cancelled call must not leave the user's pasteboard half replaced.
var setClipboard = func(ctx context.Context, text string) (func(), error) {
	save, cancel := context.WithTimeout(context.WithoutCancel(ctx), pasteboardTimeout)
	defer cancel()
	if runtime.GOOS == "darwin" {
		if count, archive, swiftErr := queryMacPasteboardSaveSet(save, text); swiftErr == nil {
			return func() {
				rCtx, rCancel := context.WithTimeout(context.WithoutCancel(ctx), pasteboardTimeout)
				defer rCancel()
				if err := queryMacPasteboardRestore(rCtx, count, archive); err != nil {
					slog.Warn("cua.pasteboard.restore_failed", "error", err)
				}
			}, nil
		}
	}
	command := exec.CommandContext(save, "/usr/bin/osascript", "-l", "JavaScript", "-e", pasteboardScript, "save")
	command.Stdin = strings.NewReader(text)
	output, err := command.Output()
	if err != nil {
		return nil, err
	}
	count, archive, _ := strings.Cut(strings.TrimSpace(string(output)), "\n")
	return func() {
		ctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), pasteboardTimeout)
		defer cancel()
		restore := exec.CommandContext(ctx, "/usr/bin/osascript", "-l", "JavaScript", "-e", pasteboardScript, "restore", count)
		restore.Stdin = strings.NewReader(archive)
		if err := restore.Run(); err != nil {
			slog.Warn("cua.pasteboard.restore_failed", "error", err)
		}
	}, nil
}

// pasteboardChangeCountScript reads the monotonic macOS general pasteboard
// change count so Finder copy-then-move operations can confirm the copy took
// effect and abort before pasting if another process mutated the clipboard.
const pasteboardChangeCountScript = `ObjC.import('AppKit');
function run() {
	return String($.NSPasteboard.generalPasteboard.changeCount);
}
`

// readMacPasteboardChangeCount returns the current macOS general pasteboard
// changeCount. Overridden in unit tests.
var readMacPasteboardChangeCount = func(ctx context.Context) (int64, error) {
	readCtx, cancel := context.WithTimeout(ctx, pasteboardTimeout)
	defer cancel()
	if runtime.GOOS == "darwin" {
		if count, swiftErr := queryMacPasteboardChangeCount(readCtx); swiftErr == nil {
			return count, nil
		}
	}
	out, err := exec.CommandContext(readCtx, "/usr/bin/osascript", "-l", "JavaScript", "-e", pasteboardChangeCountScript).Output()
	if err != nil {
		return 0, err
	}
	return strconv.ParseInt(strings.TrimSpace(string(out)), 10, 64)
}

func attachPasteboardUnavailableMeta(result json.RawMessage) json.RawMessage {
	var payload map[string]any
	if json.Unmarshal(result, &payload) != nil {
		return result
	}
	meta, _ := payload["_meta"].(map[string]any)
	if meta == nil {
		meta = map[string]any{}
	}
	meta["pasteboard_change_count_unavailable"] = true
	payload["_meta"] = meta
	encoded, err := json.Marshal(payload)
	if err != nil {
		return result
	}
	return encoded
}

func attachPasteboardMeta(result json.RawMessage, count int64, changed bool) json.RawMessage {
	var top map[string]json.RawMessage
	if json.Unmarshal(result, &top) != nil {
		return result
	}
	var meta map[string]any
	if rawMeta, ok := top["_meta"]; ok {
		_ = json.Unmarshal(rawMeta, &meta)
	}
	if meta == nil {
		meta = map[string]any{}
	}
	meta["pasteboard_change_count"] = count
	meta["pasteboard_change_count_changed"] = changed
	if encodedMeta, err := json.Marshal(meta); err == nil {
		top["_meta"] = encodedMeta
	}
	if encoded, err := json.Marshal(top); err == nil {
		return encoded
	}
	return result
}

// pasteboardTimeout bounds one pasteboard save or restore.
const pasteboardTimeout = 5 * time.Second

// pasteSettle is how long an app gets to read the pasteboard after cmd+v
// before the earlier items go back.
var pasteSettle = 100 * time.Millisecond

// typedChunk is how many characters go to the front app between checks that
// the user has not brought another app forward.
const typedChunk = 16

// sendKeys sends macOS keys or text once the app is in front, checking the
// front app before each key and each chunk of text. Without a window the
// keys go to the front app's focused field through Cua's desktop session;
// with one, Cua delivers them to that exact window and refuses when it does
// not hold the focus.
func (c *cuaSession) sendKeys(ctx context.Context, name string, arguments map[string]any, pid int) (json.RawMessage, error) {
	keys := map[string]any{}
	for _, field := range []string{"key", "keys", "modifiers", "delay_ms"} {
		if value, ok := arguments[field]; ok {
			keys[field] = value
		}
	}
	strictWindow, _ := arguments["strict_window"].(bool)
	capturePasteboard, _ := arguments["capture_pasteboard_change_count"].(bool)
	expectedPasteboard, hasExpectedPasteboard := asFloat64(arguments["expected_pasteboard_change_count"])
	if runtime.GOOS == "darwin" && hasExpectedPasteboard {
		curCount, countErr := readMacPasteboardChangeCount(ctx)
		if countErr != nil || curCount != int64(expectedPasteboard) {
			return nil, fmt.Errorf("COMPUTER_INPUT_NOT_SENT: macOS pasteboard changed externally since copy; move aborted before pasting: %w", errNotSent)
		}
	}
	var beforePasteboardCount int64
	var beforePasteboardErr error
	if runtime.GOOS == "darwin" && capturePasteboard {
		beforePasteboardCount, beforePasteboardErr = readMacPasteboardChangeCount(ctx)
	}
	if strictWindow && arguments["window_id"] == nil {
		return nil, fmt.Errorf("COMPUTER_INPUT_NOT_SENT: strict_window input requires an explicit window_id: %w", errNotSent)
	}
	useDesktopScope := arguments["window_id"] == nil
	if !useDesktopScope && !strictWindow && runtime.GOOS == "darwin" {
		if panelKnown, hasPanel := ctx.Value(cuaTargetPanelKey{}).(bool); hasPanel {
			useDesktopScope = panelKnown
		} else if pidVal, ok := asFloat64(arguments["pid"]); ok && pidVal > 0 {
			if widVal, hasWid := asFloat64(arguments["window_id"]); hasWid && widVal > 0 {
				if !c.isKnownOrdinaryWindow(int(pidVal), widVal) || c.isKnownModal(int(pidVal), widVal) {
					useDesktopScope = c.isTargetModalPanel(ctx, arguments["pid"], arguments["window_id"], true)
				}
			}
		}
	}
	if useDesktopScope {
		// Layer-8 modal panels (e.g. XPC-backed NSOpenPanel/NSSavePanel) drop
		// CGEventPostToPid keystrokes; once focusApp verified front == pid,
		// desktop-scoped HID events reach the frontmost panel reliably.
		keys["scope"], keys["session"] = "desktop", c.desktopLabel()
	} else {
		keys["pid"], keys["window_id"], keys["delivery_mode"], keys["session"] = arguments["pid"], arguments["window_id"], "foreground", c.label
	}
	allowAttachedSheet, _ := ctx.Value(cuaAttachedSheetKey{}).(bool)
	pasteMode, _ := ctx.Value(cuaPasteModeKey{}).(bool)
	text, _ := arguments["text"].(string)
	useDirectPaste := false
	if name == "type_text" && !strictWindow && runtime.GOOS == "darwin" && text != "" {
		if pasteMode {
			useDirectPaste = true
		} else if arguments["window_id"] != nil && c.uiFeatures().AXBoost && (len([]rune(text)) >= 8 || strings.Contains(text, "\n")) && macQueryHelperActive() {
			if bid, _, hasBid := electronAXAppIdentity(ctx, pid); hasBid && !isMacBrowserBundle(bid) {
				useDirectPaste = true
			}
		}
	}
	if useDirectPaste {
		if front, err := c.checkFront(ctx, pid); err != nil || front != pid {
			if err == nil {
				err = fmt.Errorf("COMPUTER_INPUT_NOT_SENT: the app with pid %d is no longer in front: %w", pid, errNotSent)
			}
			return nil, err
		}
		if err := c.startSession(ctx, "desktop"); err != nil {
			return nil, err
		}
		restore, err := setClipboard(ctx, text)
		if err != nil {
			return nil, fmt.Errorf("COMPUTER_INPUT_NOT_SENT: could not place the text on the pasteboard: %v: %w", err, errNotSent) //nolint:errorlint // the cause is detail; the call classifies as not sent only
		}
		paste, cancel := context.WithTimeout(context.WithoutCancel(ctx), pasteboardTimeout)
		result, err := c.client.request(paste, "tools/call", map[string]any{"name": "hotkey", "arguments": map[string]any{"keys": []string{"cmd", "v"}, "scope": "desktop", "session": c.desktopLabel()}})
		cancel()
		time.Sleep(pasteSettle)
		restore()
		if err != nil || failed(result) {
			return result, err
		}
		pasted, _ := json.Marshal(map[string]any{"content": []map[string]string{{"type": "text", "text": fmt.Sprintf("Pasted %d characters into the focused field of the front app.", len([]rune(text)))}}})
		return pasted, nil
	}
	if name == "type_text" && (arguments["window_id"] == nil || (!strictWindow && allowAttachedSheet)) {
		// Cua inserts text into the app's focused element through
		// accessibility: bound to the pid, atomic, and free of autocorrect.
		// It refuses before sending when it cannot tell which window has the
		// focus, as in Finder with several windows or an Open or Save panel;
		// the text is then typed to the front app.
		if front, err := c.checkFront(ctx, pid); err != nil || front != pid {
			if err == nil {
				err = fmt.Errorf("COMPUTER_INPUT_NOT_SENT: the app with pid %d is no longer in front: %w", pid, errNotSent)
			}
			return nil, err
		}
		result, err := c.client.request(ctx, "tools/call", map[string]any{"name": name, "arguments": map[string]any{"pid": arguments["pid"], "text": text, "session": c.label}})
		if err != nil || !failed(result) || !axRefused(result) {
			return result, err
		}
		// Like Codex's paste, the text goes through the pasteboard in one
		// keystroke; typing it key by key takes seconds.
		if front, err := c.checkFront(ctx, pid); err != nil || front != pid {
			if err == nil {
				err = fmt.Errorf("COMPUTER_INPUT_NOT_SENT: the app with pid %d is no longer in front: %w", pid, errNotSent)
			}
			return nil, err
		}
		restore, err := setClipboard(ctx, text)
		if err != nil {
			return nil, fmt.Errorf("COMPUTER_INPUT_NOT_SENT: could not place the text on the pasteboard: %v: %w", err, errNotSent) //nolint:errorlint // the cause is detail; the call classifies as not sent only
		}
		// A cancelled request returns before the driver answers, and a cmd+v
		// it runs later would paste the restored pasteboard, so this one
		// request outlives a cancellation.
		paste, cancel := context.WithTimeout(context.WithoutCancel(ctx), pasteboardTimeout)
		result, err = c.client.request(paste, "tools/call", map[string]any{"name": "hotkey", "arguments": map[string]any{"keys": []string{"cmd", "v"}, "scope": "desktop", "session": c.desktopLabel()}})
		cancel()
		// Like Codex's paste, leave the pasteboard as it was, even when the
		// call is cancelled: the Agent or the user may paste it next.
		time.Sleep(pasteSettle)
		restore()
		if err != nil || failed(result) {
			return result, err
		}
		pasted, _ := json.Marshal(map[string]any{"content": []map[string]string{{"type": "text", "text": fmt.Sprintf("Pasted %d characters into the focused field of the front app.", len([]rune(text)))}}})
		return pasted, nil
	}
	runes := []rune(text)
	var result json.RawMessage
	retriedDesktop := false
	for sent := 0; sent == 0 || sent < len(runes); {
		front, err := c.checkFront(ctx, pid)
		if err == nil && front != pid {
			err = fmt.Errorf("COMPUTER_INPUT_NOT_SENT: the app with pid %d is no longer in front: %w", pid, errNotSent)
		}
		if err != nil {
			if sent > 0 {
				return nil, fmt.Errorf("COMPUTER_INPUT_PARTIAL: typed the first %d of %d characters, then stopped: %v; read the field before typing the rest", sent, len(runes), err) //nolint:errorlint // a partial input must not inherit the cause's classification
			}
			return nil, err
		}
		end := len(runes)
		if name == "type_text" {
			end = min(sent+typedChunk, len(runes))
			keys["text"] = string(runes[sent:end])
		}
		if result, err = c.client.request(ctx, "tools/call", map[string]any{"name": name, "arguments": keys}); err != nil {
			if sent > 0 {
				err = fmt.Errorf("typed the first %d of %d characters before this failure: %w", sent, len(runes), err)
			}
			return nil, err
		}
		if failed(result) {
			if !strictWindow && sent == 0 && !retriedDesktop && arguments["window_id"] != nil && isExactWindowFocusRefusal(result) {
				// Inline editors (such as Finder's ShrinkToFit Text Field) and
				// attached sheets can hold key focus inside the frontmost app
				// while the parent AXWindow does not match exact-window focus.
				// Verify the target app is still frontmost, then retry once via
				// desktop scope (checked again by checkFront before dispatch).
				retryFront, frontErr := c.checkFront(ctx, pid)
				if frontErr != nil {
					return nil, frontErr
				}
				if retryFront == pid {
					if sessErr := c.startSession(ctx, "desktop"); sessErr != nil {
						return nil, sessErr
					}
					delete(keys, "pid")
					delete(keys, "window_id")
					delete(keys, "delivery_mode")
					keys["scope"], keys["session"] = "desktop", c.desktopLabel()
					retriedDesktop = true
					continue
				}
			}
			if sent > 0 {
				return nil, fmt.Errorf("COMPUTER_INPUT_PARTIAL: typed the first %d of %d characters, then the driver refused the rest; read the field before typing the rest", sent, len(runes))
			}
			return result, nil
		}
		sent = max(end, 1)
	}
	if runtime.GOOS == "darwin" && capturePasteboard && !failed(result) {
		if beforePasteboardErr != nil {
			result = attachPasteboardUnavailableMeta(result)
		} else {
			afterCount := beforePasteboardCount
			var afterErr error
			for attempt := 0; attempt < 4; attempt++ {
				afterCount, afterErr = readMacPasteboardChangeCount(ctx)
				if afterErr == nil && afterCount != beforePasteboardCount {
					break
				}
				if attempt < 3 {
					if sleepContext(ctx, 80*time.Millisecond) != nil {
						break
					}
				}
			}
			if afterErr == nil {
				result = attachPasteboardMeta(result, afterCount, afterCount != beforePasteboardCount)
			} else {
				result = attachPasteboardUnavailableMeta(result)
			}
		}
	}
	return result, nil
}

// axRefused reports whether Cua refused accessibility text insertion before
// sending anything: Cua marks a result whose actuator never ran with effect
// "refused".
func axRefused(result json.RawMessage) bool {
	var reply cuaResult
	return json.Unmarshal(result, &reply) == nil && reply.IsError && reply.Structured.Effect == "refused"
}

// cuaWindowNotFound reports whether Cua rejected a window_id that no longer
// names a live window.
func cuaWindowNotFound(result json.RawMessage) bool {
	var reply cuaResult
	return json.Unmarshal(result, &reply) == nil && reply.IsError && reply.Structured.Code == "window_id_not_found"
}

// withNote appends a text note to a tool result's content.
func withNote(result json.RawMessage, note string) json.RawMessage {
	var reply map[string]any
	if json.Unmarshal(result, &reply) != nil {
		return result
	}
	content, _ := reply["content"].([]any)
	reply["content"] = append(content, map[string]any{"type": "text", "text": note})
	encoded, _ := json.Marshal(reply)
	return encoded
}

// withModalWindowIDs attaches structured modal_window_ids metadata under _meta
// so runtime helpers detect open dialogs without parsing prose.
func withModalWindowIDs(result json.RawMessage, modalIDs []uint32) json.RawMessage {
	if len(modalIDs) == 0 {
		return result
	}
	var reply map[string]any
	if json.Unmarshal(result, &reply) != nil {
		return result
	}
	meta, _ := reply["_meta"].(map[string]any)
	if meta == nil {
		meta = map[string]any{}
	}
	merged := make([]uint32, 0, len(modalIDs))
	seen := map[uint32]bool{}
	if existing, ok := meta["modal_window_ids"].([]any); ok {
		for _, raw := range existing {
			if n, ok := asFloat64(raw); ok && n > 0 {
				id := uint32(n)
				if !seen[id] {
					seen[id] = true
					merged = append(merged, id)
				}
			}
		}
	}
	for _, id := range modalIDs {
		if id > 0 && !seen[id] {
			seen[id] = true
			merged = append(merged, id)
		}
	}
	if len(merged) == 0 {
		return result
	}
	meta["modal_window_ids"] = merged
	reply["_meta"] = meta
	encoded, _ := json.Marshal(reply)
	return encoded
}

// isEmptyWindowStateResult reports whether a non-error get_window_state reply
// returned zero accessibility elements and no snapshot_id (as happens when
// reading a macOS dialog/panel that just closed).
func isEmptyWindowStateResult(result json.RawMessage) bool {
	var parsed struct {
		IsError    bool `json:"isError"`
		Structured struct {
			SnapshotID   string `json:"snapshot_id"`
			ElementCount *int   `json:"element_count"`
		} `json:"structuredContent"`
		Content []struct {
			Type string `json:"type"`
			Text string `json:"text"`
		} `json:"content"`
	}
	if json.Unmarshal(result, &parsed) != nil || parsed.IsError {
		return false
	}
	if parsed.Structured.SnapshotID != "" {
		return false
	}
	if parsed.Structured.ElementCount != nil {
		return *parsed.Structured.ElementCount == 0
	}
	for _, part := range parsed.Content {
		if part.Type == "text" && strings.Contains(part.Text, "elements=0") && !strings.Contains(part.Text, "snapshot_id=") {
			return true
		}
	}
	return false
}

var sparseWindowChromeRoles = map[string]bool{
	"AXWindow":           true,
	"Window":             true,
	"AXTitleBar":         true,
	"TitleBar":           true,
	"MenuBar":            true,
	"AXCloseButton":      true,
	"AXMinimizeButton":   true,
	"AXZoomButton":       true,
	"AXFullScreenButton": true,
	"AXToolbar":          true,
	"AXGroup":            true,
	"AXScrollArea":       true,
	"AXSplitGroup":       true,
	"Pane":               true,
	"Group":              true,
	"Custom":             true,
}

var sparseRowRe = regexp.MustCompile(`^\s*(?:-\s+)?\[(\d+)\]\*?\s+([^\s"=(\[\]]+)`)

// splitAttrsOutsideQuotes splits an attribute block on ASCII whitespace while
// keeping quoted strings and nested [...] groups intact so untrusted quoted
// prose (such as help="... subrole=AXCloseButton ...") never emits bare tokens.
func splitAttrsOutsideQuotes(attrBlock string) []string {
	var tokens []string
	inQuotes := false
	escaped := false
	bracketDepth := 0
	start := -1
	for i := 0; i < len(attrBlock); i++ {
		ch := attrBlock[i]
		if escaped {
			escaped = false
			continue
		}
		if inQuotes {
			if ch == '\\' {
				escaped = true
			} else if ch == '"' {
				inQuotes = false
			}
			continue
		}
		if ch == '"' {
			if start < 0 {
				start = i
			}
			inQuotes = true
			continue
		}
		if ch == '[' {
			if start < 0 {
				start = i
			}
			bracketDepth++
			continue
		}
		if ch == ']' && bracketDepth > 0 {
			bracketDepth--
			continue
		}
		if bracketDepth == 0 && (ch == ' ' || ch == '\t') {
			if start >= 0 {
				tokens = append(tokens, attrBlock[start:i])
				start = -1
			}
			continue
		}
		if start < 0 {
			start = i
		}
	}
	if start >= 0 {
		tokens = append(tokens, attrBlock[start:])
	}
	return tokens
}

// hasTrailingChromeAttr checks only the trailing [...] attribute block at the
// end of tail (never inside quoted accessible names or quoted attribute values)
// for known OS window-chrome subroles or Windows titlebar automation IDs.
func hasTrailingChromeAttr(role, tail string) bool {
	attrBlock := extractTrailingBracketAttrs(tail)
	if attrBlock == "" {
		return false
	}
	for _, tok := range splitAttrsOutsideQuotes(attrBlock) {
		switch role {
		case "AXButton":
			switch tok {
			case "subrole=AXCloseButton", "subrole=AXMinimizeButton", "subrole=AXZoomButton", "subrole=AXFullScreenButton":
				return true
			}
		case "Button", "MenuItem":
			switch tok {
			case "automation_id=Minimize", "automation_id=Maximize", "automation_id=Restore", "automation_id=Close", "automation_id=MenuBar", "automation_id=SystemMenuBar":
				return true
			}
		}
	}
	return false
}

// isSparseChromeOnlyWindowTree reports whether a non-degraded, text-only
// get_window_state response has a live snapshot_id and at least one parsed row
// but zero non-chrome content controls (typical of custom-drawn canvases, 3D
// viewports, and image viewers).
func isSparseChromeOnlyWindowTree(result json.RawMessage) bool {
	var parsed struct {
		IsError    bool `json:"isError"`
		Structured struct {
			Degraded     string             `json:"degraded_reason"`
			SnapshotID   string             `json:"snapshot_id"`
			WindowBounds *cuaWindowBounds   `json:"window_bounds"`
			Elements     []cuaElementRecord `json:"elements"`
		} `json:"structuredContent"`
		Content []struct {
			Type string `json:"type"`
			Text string `json:"text"`
		} `json:"content"`
	}
	if json.Unmarshal(result, &parsed) != nil || parsed.IsError || parsed.Structured.Degraded != "" {
		return false
	}
	hasSnapshot := parsed.Structured.SnapshotID != ""
	var textParts []string
	for _, part := range parsed.Content {
		if part.Type == "image" {
			return false
		}
		if part.Type == "text" {
			if strings.Contains(part.Text, "snapshot_id=") {
				hasSnapshot = true
			}
			textParts = append(textParts, part.Text)
		}
	}
	if !hasSnapshot {
		return false
	}
	chromeIDs := detectMacChromeButtons(parsed.Structured.WindowBounds, parsed.Structured.Elements)
	rowCount := 0
	for _, text := range textParts {
		for _, line := range strings.Split(text, "\n") {
			m := sparseRowRe.FindStringSubmatch(line)
			if len(m) < 3 {
				continue
			}
			rowCount++
			idx, err := strconv.Atoi(m[1])
			if err == nil && chromeIDs[idx] != "" {
				continue
			}
			role := m[2]
			if sparseWindowChromeRoles[role] {
				continue
			}
			if hasTrailingChromeAttr(role, line[len(m[0]):]) {
				continue
			}
			return false
		}
	}
	return rowCount > 0
}

// mergeScreenshotIntoWindowState appends valid image parts from shotResult into
// textResult while preserving textResult's AX tree and snapshot_id, skipping
// invalid frames or mismatched window bounds so normalizeWindowScreenshot and
// detectMacChromeButtons never receive corrupted geometry.
func mergeScreenshotIntoWindowState(textResult, shotResult json.RawMessage) json.RawMessage {
	var base map[string]json.RawMessage
	var shot map[string]json.RawMessage
	if json.Unmarshal(textResult, &base) != nil || json.Unmarshal(shotResult, &shot) != nil {
		return textResult
	}
	var shotMeta struct {
		WindowBounds         *cuaWindowBounds `json:"window_bounds"`
		ScreenshotFrameValid *bool            `json:"screenshot_frame_valid"`
	}
	if len(shot["structuredContent"]) == 0 || json.Unmarshal(shot["structuredContent"], &shotMeta) != nil {
		return textResult
	}
	if shotMeta.ScreenshotFrameValid != nil && !*shotMeta.ScreenshotFrameValid {
		return textResult
	}
	if shotMeta.WindowBounds == nil || shotMeta.WindowBounds.Width <= 0 || shotMeta.WindowBounds.Height <= 0 {
		return textResult
	}
	var baseSC map[string]json.RawMessage
	if len(base["structuredContent"]) > 0 {
		_ = json.Unmarshal(base["structuredContent"], &baseSC)
	}
	if baseSC == nil {
		baseSC = map[string]json.RawMessage{}
	}
	hasValidBaseWB := false
	if existingWB, ok := baseSC["window_bounds"]; ok && len(existingWB) > 0 {
		var baseWB cuaWindowBounds
		if json.Unmarshal(existingWB, &baseWB) == nil && baseWB.Width > 0 && baseWB.Height > 0 {
			hasValidBaseWB = true
			if math.Abs(baseWB.Width-shotMeta.WindowBounds.Width) > 1 ||
				math.Abs(baseWB.Height-shotMeta.WindowBounds.Height) > 1 ||
				math.Abs(baseWB.X-shotMeta.WindowBounds.X) > 1 ||
				math.Abs(baseWB.Y-shotMeta.WindowBounds.Y) > 1 {
				return textResult
			}
		}
	}
	var shotParts []json.RawMessage
	if json.Unmarshal(shot["content"], &shotParts) != nil {
		return textResult
	}
	var images []json.RawMessage
	for _, part := range shotParts {
		var kind struct {
			Type string `json:"type"`
			Data string `json:"data"`
		}
		if json.Unmarshal(part, &kind) == nil && kind.Type == "image" && kind.Data != "" {
			images = append(images, part)
		}
	}
	if len(images) == 0 {
		return textResult
	}
	var baseParts []json.RawMessage
	_ = json.Unmarshal(base["content"], &baseParts)
	baseParts = append(baseParts, images...)
	if encodedContent, err := json.Marshal(baseParts); err == nil {
		base["content"] = encodedContent
	} else {
		return textResult
	}
	var shotSC map[string]json.RawMessage
	if json.Unmarshal(shot["structuredContent"], &shotSC) == nil {
		if !hasValidBaseWB {
			if wb, ok := shotSC["window_bounds"]; ok && len(wb) > 0 {
				baseSC["window_bounds"] = wb
			}
		}
		if valid, ok := shotSC["screenshot_frame_valid"]; ok && len(valid) > 0 {
			baseSC["screenshot_frame_valid"] = valid
		}
		if encodedSC, err := json.Marshal(baseSC); err == nil {
			base["structuredContent"] = encodedSC
		}
	}
	if encoded, err := json.Marshal(base); err == nil {
		return encoded
	}
	return textResult
}

// withWindowClosed attaches structured _meta.window_closed=true metadata so
// runtime helpers evict closed window handles without parsing prose.
func withWindowClosed(result json.RawMessage) json.RawMessage {
	var reply map[string]any
	if json.Unmarshal(result, &reply) != nil {
		return result
	}
	meta, _ := reply["_meta"].(map[string]any)
	if meta == nil {
		meta = map[string]any{}
	}
	meta["window_closed"] = true
	reply["_meta"] = meta
	encoded, _ := json.Marshal(reply)
	return encoded
}

// withWindowOffscreen attaches structured _meta.window_offscreen=true metadata
// so runtime helpers evict stale off-screen window handles without parsing prose.
func withWindowOffscreen(result json.RawMessage) json.RawMessage {
	var reply map[string]any
	if json.Unmarshal(result, &reply) != nil {
		return result
	}
	meta, _ := reply["_meta"].(map[string]any)
	if meta == nil {
		meta = map[string]any{}
	}
	meta["window_offscreen"] = true
	reply["_meta"] = meta
	encoded, _ := json.Marshal(reply)
	return encoded
}

// withWindowOtherSpace attaches structured _meta.window_other_space=true (and
// _meta.window_ax_unresolved=true / _meta.window_auto_surface when applicable)
// so runtime helpers distinguish live windows on another macOS Space from
// hidden/minimized ghost windows and honor focus takeover & browser isolation.
func withWindowOtherSpace(result json.RawMessage, axUnresolved, autoSurface bool) json.RawMessage {
	var reply map[string]any
	if json.Unmarshal(result, &reply) != nil {
		return result
	}
	meta, _ := reply["_meta"].(map[string]any)
	if meta == nil {
		meta = map[string]any{}
	}
	meta["window_other_space"] = true
	if axUnresolved {
		meta["window_ax_unresolved"] = true
	}
	meta["window_auto_surface"] = autoSurface
	reply["_meta"] = meta
	encoded, _ := json.Marshal(reply)
	return encoded
}

// withDegradedReason attaches structured _meta.degraded_reason metadata so
// runtime helpers detect degraded window reads without parsing prose after
// structuredContent is stripped.
func withDegradedReason(result json.RawMessage, reason string) json.RawMessage {
	reason = strings.TrimSpace(reason)
	if reason == "" {
		return result
	}
	var reply map[string]any
	if json.Unmarshal(result, &reply) != nil {
		return result
	}
	meta, _ := reply["_meta"].(map[string]any)
	if meta == nil {
		meta = map[string]any{}
	}
	meta["degraded_reason"] = reason
	reply["_meta"] = meta
	encoded, _ := json.Marshal(reply)
	return encoded
}

// failed reports whether a driver result is an error.
func failed(result json.RawMessage) bool {
	var reply struct {
		IsError bool `json:"isError"`
	}
	return json.Unmarshal(result, &reply) != nil || reply.IsError
}

func (c *cuaSession) requirePermissions(ctx context.Context) error {
	c.mu.Lock()
	permitted := c.permitted && (runtime.GOOS == "windows" || c.permittedAt.IsZero() || time.Since(c.permittedAt) < macPermissionCacheTTL)
	c.mu.Unlock()
	if permitted {
		return nil
	}
	permissions, err := c.permissions(ctx)
	if err != nil {
		return err
	}
	var permission cuaResult
	if json.Unmarshal(permissions, &permission) == nil && cuaPermissionsGranted(permission, c.op.manager.options.CuaEmbedded) {
		if runtime.GOOS == "windows" || runtime.GOOS == "darwin" {
			c.mu.Lock()
			c.permitted = true
			c.permittedAt = time.Now()
			c.mu.Unlock()
		}
		return nil
	}
	if runtime.GOOS == "windows" {
		return errors.New("COMPUTER_PERMISSION_REQUIRED: Windows UI Automation is unavailable to the Computer; it never elevates itself")
	}
	owner := "the signed CuaDriver application"
	if c.op.manager.options.CuaEmbedded {
		owner = "Linger"
	}
	return errors.New("COMPUTER_PERMISSION_REQUIRED: " + owner + " lacks Accessibility or Screen Recording. Run `teamhub computer permissions request --for computer-use --permissions accessibility,screen_recording` to post a permission card for the user, then end your turn; the card wakes you once they grant them. Never operate System Settings or privacy prompts yourself")
}

// desktopScoped tools read or act across the whole screen. They run in the
// desktop session; everything else stays window-scoped.
func desktopScoped(name string, arguments map[string]any) bool {
	return desktopScopedForOS(runtime.GOOS, name, arguments)
}

func desktopScopedForOS(goos, name string, arguments map[string]any) bool {
	if name == "get_desktop_state" || name == "get_screen_size" || name == "get_cursor_position" {
		return true
	}
	if goos != "darwin" || arguments["scope"] != "desktop" {
		return false
	}
	return name == "move_cursor" || name == "drag"
}

func (c *cuaSession) drain() error {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.ended {
		return nil
	}
	ctx, cancel := cleanupContext()
	defer cancel()
	for _, session := range []struct {
		label   string
		started *bool
	}{{c.label, &c.started}, {c.desktopLabel(), &c.desktop}} {
		if *session.started {
			if err := c.endSessionLocked(ctx, session.label); err != nil {
				// Only allow proxy-close fallback on read-only sessions (for example
				// when a cancelled get_window_state left stdio busy during shutdown).
				// On macOS, c.client is only a stdio proxy to shared CuaDriver.app,
				// so mutated sessions must confirm end_session explicitly.
				if !c.mutated && c.unknown == nil && (c.op == nil || !c.op.cuaUnconfirmed) && c.client != nil {
					if closeErr := c.client.close(); closeErr != nil {
						return errors.Join(mcpproxy.ErrCleanupUnconfirmed, closeErr)
					}
					c.lost = true
					c.started = false
					c.desktop = false
					break
				}
				return err
			}
			*session.started = false
		}
	}
	if err := c.unknown.finish(true); err != nil {
		return errors.Join(mcpproxy.ErrCleanupUnconfirmed, err)
	}
	c.unknown = nil
	c.ended = true
	return nil
}

func (c *cuaSession) desktopLabel() string { return c.label + "-desktop" }

func (c *cuaSession) endSessionLocked(ctx context.Context, label string) error {
	for {
		if c.driverStoppedLocked() {
			return nil
		}
		result, err := c.client.request(ctx, "tools/call", map[string]any{"name": "end_session", "arguments": map[string]string{"session": label}})
		if err != nil {
			if c.driverStoppedLocked() {
				return nil
			}
			return errors.Join(mcpproxy.ErrCleanupUnconfirmed, err)
		}
		var reply cuaResult
		if json.Unmarshal(result, &reply) != nil {
			return mcpproxy.ErrCleanupUnconfirmed
		}
		if !reply.IsError && reply.Structured.Session == label && reply.Structured.Active != nil && !*reply.Structured.Active {
			return nil
		}
		if reply.Structured.Code != "session_cleanup_pending" && reply.Structured.Code != "session_cleanup_partial" {
			return mcpproxy.ErrCleanupUnconfirmed
		}
		select {
		case <-ctx.Done():
			return mcpproxy.ErrCleanupUnconfirmed
		case <-time.After(100 * time.Millisecond):
		}
	}
}

func (c *cuaSession) close() error {
	if c == nil {
		return nil
	}
	if c.op != nil && c.op.manager != nil {
		c.op.manager.clearComputerUseOperation(c.op)
	}
	if c.windowShare != nil {
		c.windowShare.close()
	}
	if c.isPooled() {
		return nil
	}
	err := c.drain()
	if err == nil {
		err = c.client.close()
	}
	return err
}

const maxBatchActions = 20

func schema(properties map[string]any, required ...string) json.RawMessage {
	if properties == nil {
		properties = map[string]any{}
	}
	value := map[string]any{"type": "object", "properties": properties, "additionalProperties": false}
	if len(required) > 0 {
		value["required"] = required
	}
	data, _ := json.Marshal(value)
	return data
}

func sleepContext(ctx context.Context, wait time.Duration) error {
	select {
	case <-ctx.Done():
		return context.Cause(ctx)
	case <-time.After(wait):
		return nil
	}
}

// launchAppWait bounds how long a launched app may take to show a window.
var launchAppWait = 5 * time.Second

// reviewScope is the scope a reviewed Run's Skill script reviews belong to,
// or empty when the Run's calls are not reviewed. It uses the executor's own
// test, so it names the Reviewer's ScriptScope exactly when one exists.
func (c *cuaSession) reviewScope() string {
	if !c.op.spec.ReviewsPermissions() {
		return ""
	}
	return permission.ScriptScope(c.op.spec.AgentID, c.op.spec.ScopeID)
}

// launchApp opens a macOS app through Launch Services in the background, as
// `open -g` does, and returns its pid and windows. Cua launch_app keeps the
// app it starts from coming to the front, so later keys could not reach it.

var runMacOpen = func(ctx context.Context, args ...string) ([]byte, error) {
	return exec.CommandContext(ctx, "/usr/bin/open", args...).CombinedOutput()
}

func (c *cuaSession) launchApp(ctx context.Context, arguments map[string]any) (json.RawMessage, error) {
	bundle, _ := arguments["bundle_id"].(string)
	name, _ := arguments["name"].(string)
	urls, _ := arguments["urls"].([]any)
	own, _ := arguments["agent_browser"].(bool)
	var addresses []string
	for _, item := range urls {
		url, ok := item.(string)
		if own {
			url = strings.TrimSpace(url)
		}
		if !ok || url == "" || strings.HasPrefix(url, "-") {
			return nil, errors.New("launch_app urls must be paths or URLs")
		}
		addresses = append(addresses, url)
	}
	if own {
		b, err := pickAgentBrowser(bundle)
		if err != nil {
			return nil, err
		}
		return c.launchAgentChrome(ctx, b, addresses)
	}
	app, flag := bundle, "-b"
	if app == "" {
		app, flag = name, "-a"
	}
	if app == "" {
		return nil, errors.New("launch_app needs bundle_id or name")
	}
	open := append([]string{"-g", flag, app}, addresses...)
	if err := c.op.refuseOtherBrowserOnChromeSite(addresses); err != nil {
		return nil, err
	}
	// Launch Services may hand a URL to the Computer's own browser when it is
	// the instance it knows, so opening that browser app takes its lease.
	if agentBrowserApp(bundle, name) {
		own, err := c.agentChromeRunning(ctx)
		if err != nil {
			return nil, err
		}
		if own > 0 {
			if err := c.claimAgentChrome(); err != nil {
				return nil, err
			}
		}
	}
	prevFrontPID := 0
	if runtime.GOOS == "darwin" {
		if front, frontErr := frontmostPID(ctx); frontErr == nil && front > 0 {
			prevFrontPID = front
		}
	}
	before := map[float64]bool{}
	running := false
	if pid, err := lookupRunningAppPID(ctx, app); err == nil {
		running = true
		windows, err := c.appWindows(ctx, pid)
		if err != nil {
			return nil, err
		}
		for _, item := range windows {
			before[item.WindowID] = true
		}
	}
	if output, err := runMacOpen(ctx, open...); err != nil {
		// open -a knows an app by its file name only. A name the bundle
		// declares, such as "Bambu Studio" for BambuStudio.app, opens by path.
		path := ""
		if flag == "-a" && ctx.Err() == nil {
			path = appPathByName(ctx, app)
		}
		if path == "" {
			return nil, fmt.Errorf("launch_app: %s: %w", strings.TrimSpace(string(output)), err)
		}
		if output, err := runMacOpen(ctx, append([]string{"-g", "-a", path}, addresses...)...); err != nil {
			return nil, fmt.Errorf("launch_app: %s: %w", strings.TrimSpace(string(output)), err)
		}
		// lsappinfo may not know the name as given, such as one in another
		// case, so the running app is found by the path that opened it.
		app = path
	}
	deadline := time.Now().Add(launchAppWait)
	if running && len(urls) > 0 {
		// A running app opens the URLs in a window it already shows, such as
		// a new tab in Chrome, so no new window will appear to wait for.
		if err := sleepContext(ctx, inputSettle); err != nil {
			return nil, err
		}
	}
	for {
		pid, pidErr := lookupRunningAppPID(ctx, app)
		var windows []listedWindow
		if pidErr == nil {
			var err error
			if windows, err = c.appWindows(ctx, pid); err != nil {
				return nil, err
			}
		}
		openedVisible := slices.ContainsFunc(windows, func(item listedWindow) bool {
			return !before[item.WindowID] && windowVisibilityRank(item) > 0
		})
		hasVisible := slices.ContainsFunc(windows, func(item listedWindow) bool {
			return windowVisibilityRank(item) > 0
		})
		var launchedModalPanels []modalPanel
		if runtime.GOOS == "darwin" && pidErr == nil && !hasVisible && len(urls) == 0 {
			if panels, pErr := c.readModalPanels(ctx, pid); pErr == nil {
				for _, p := range panels {
					if p.Layer == modalPanelLayer && p.WindowID > 0 {
						launchedModalPanels = append(launchedModalPanels, p)
					}
				}
			}
		}
		if pidErr == nil && (openedVisible || (len(urls) == 0 || running) && hasVisible || len(launchedModalPanels) > 0) || time.Now().After(deadline) {
			if pidErr != nil {
				return nil, fmt.Errorf("launch_app: %s did not start", app)
			}
			if runtime.GOOS == "darwin" && prevFrontPID > 0 {
				c.restoreFocusIfStolen(ctx, prevFrontPID, pid)
			}
			displayWindows := windows
			if hasVisible {
				displayWindows = make([]listedWindow, 0, len(windows))
				for _, item := range windows {
					if windowVisibilityRank(item) > 0 {
						displayWindows = append(displayWindows, item)
					}
				}
			}
			text := fmt.Sprintf("Opened %s (pid %d) in the background.", app, pid)
			listed := []map[string]any{}
			for _, item := range displayWindows {
				text += fmt.Sprintf("\n- %q [window_id: %v]", item.Title, item.WindowID)
				if !before[item.WindowID] {
					text += " new"
				}
				if isOtherSpaceWindow(item) {
					text += " on another desktop (Space)"
				} else if !item.IsOnScreen {
					text += " not on this screen"
				}
				entry := map[string]any{"window_id": item.WindowID, "title": item.Title, "new": !before[item.WindowID], "on_screen": item.IsOnScreen}
				if item.OnCurrentSpace != nil {
					entry["on_current_space"] = *item.OnCurrentSpace
				}
				if item.Minimized {
					entry["minimized"] = true
				}
				listed = append(listed, entry)
			}
			if len(listed) == 0 && len(launchedModalPanels) > 0 {
				var modalIDs []uint32
				for _, p := range launchedModalPanels {
					text += fmt.Sprintf("\n- %q [window_id: %v] modal panel", p.Title, p.WindowID)
					listed = append(listed, map[string]any{
						"window_id": p.WindowID,
						"title":     p.Title,
						"new":       true,
						"on_screen": true,
						"layer":     p.Layer,
					})
					modalIDs = append(modalIDs, uint32(p.WindowID))
				}
				c.recordKnownModals(pid, modalIDs)
			}
			if runtime.GOOS == "darwin" {
				c.recordWindowsList(pid, windows)
				if panels, panelErr := modalPanels(c.authorizeMacAX(ctx, pid), pid); panelErr == nil {
					c.recordPanelsKnown(pid, panels)
				}
			}
			if runtime.GOOS == "darwin" && len(displayWindows) > 0 {
				tracked := displayWindows[0]
				for _, item := range displayWindows {
					if !before[item.WindowID] {
						tracked = item
						break
					}
				}
				c.trackActiveWindow(ctx, map[string]any{"pid": float64(pid), "window_id": tracked.WindowID})
			}
			note := "Keys and text with only this pid go to the app's focused field; the Computer brings the app to the front first."
			if running && len(urls) > 0 {
				note = "The app was running, so it opened the URLs in its front window, the first one listed. " + note
			}
			text += "\n" + note
			return json.Marshal(map[string]any{"content": []any{map[string]string{"type": "text", "text": text}}, "structuredContent": map[string]any{"pid": pid, "windows": listed, "note": note}})
		}
		if runtime.GOOS == "darwin" && pidErr == nil && prevFrontPID > 0 {
			c.restoreFocusIfStolen(ctx, prevFrontPID, pid)
		}
		if err := sleepContext(ctx, 150*time.Millisecond); err != nil {
			return nil, err
		}
	}
}

// includeAppWindow keeps ordinary windows (Layer == 0, excluding tiny helper
// overlays when bounds are reported) plus on-screen floating utility and modal
// panels (NSFloatingWindowLevel = 3, NSModalPanelWindowLevel = 8) larger than
// 40x40, while excluding menu bars, status items (Layer >= 24), and internal
// helper windows.
func includeAppWindow(item listedWindow) bool {
	if isHelperMacWindow(item) {
		return false
	}
	if item.Layer == 0 {
		return true
	}
	return (item.Layer == floatingPanelLayer || item.Layer == modalPanelLayer) && item.IsOnScreen && item.Bounds.Width > minVisiblePanelSide && item.Bounds.Height > minVisiblePanelSide
}

func (c *cuaSession) recordMacVisibility(vis macWindowVisibility) {
	if len(vis.offscreen) == 0 && len(vis.otherSpace) == 0 {
		return
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.offscreen == nil {
		c.offscreen = map[uint32]bool{}
	}
	if c.otherSpace == nil {
		c.otherSpace = map[uint32]bool{}
	}
	for id, isOff := range vis.offscreen {
		if isOff {
			c.offscreen[id] = true
		} else {
			delete(c.offscreen, id)
		}
	}
	for id, isOther := range vis.otherSpace {
		if isOther {
			c.otherSpace[id] = true
			delete(c.offscreen, id)
		} else {
			delete(c.otherSpace, id)
		}
	}
}

func (c *cuaSession) recordWindowSpaceState(windows []listedWindow) {
	if runtime.GOOS != "darwin" || len(windows) == 0 {
		return
	}
	vis := macWindowVisibility{
		offscreen:  make(map[uint32]bool, len(windows)),
		otherSpace: make(map[uint32]bool, len(windows)),
	}
	for _, item := range windows {
		if item.WindowID <= 0 || isHelperMacWindow(item) {
			continue
		}
		wid := uint32(item.WindowID)
		other := isOtherSpaceWindow(item)
		vis.otherSpace[wid] = other
		vis.offscreen[wid] = !item.IsOnScreen && !other
	}
	c.recordMacVisibility(vis)
}

func (c *cuaSession) isWindowOffscreen(windowID any) bool {
	wid, ok := asFloat64(windowID)
	if !ok || wid <= 0 {
		return false
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.offscreen[uint32(wid)]
}

func (c *cuaSession) isWindowOtherSpace(windowID any) bool {
	wid, ok := asFloat64(windowID)
	if !ok || wid <= 0 {
		return false
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.otherSpace[uint32(wid)]
}

func (c *cuaSession) clearWindowOtherSpace(windowID any) {
	wid, ok := asFloat64(windowID)
	if !ok || wid <= 0 {
		return
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	delete(c.otherSpace, uint32(wid))
	delete(c.offscreen, uint32(wid))
}

func (c *cuaSession) setWindowAXUnresolved(windowID any, unresolved bool) {
	wid, ok := asFloat64(windowID)
	if !ok || wid <= 0 {
		return
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	if unresolved {
		if c.axUnresolved == nil {
			c.axUnresolved = map[uint32]bool{}
		}
		c.axUnresolved[uint32(wid)] = true
		return
	}
	delete(c.axUnresolved, uint32(wid))
}

func (c *cuaSession) isWindowAXUnresolved(windowID any) bool {
	wid, ok := asFloat64(windowID)
	if !ok || wid <= 0 {
		return false
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.axUnresolved[uint32(wid)]
}

func (c *cuaSession) setCoordScale(pid, windowID any, scale windowCoordScale) {
	key := windowSnapshotKey(pid, windowID)
	if key == "" {
		return
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.coordScales == nil {
		c.coordScales = map[string]windowCoordScale{}
	}
	if scale.scaleX <= 0 || scale.scaleY <= 0 {
		delete(c.coordScales, key)
		return
	}
	c.coordScales[key] = scale
}

func (c *cuaSession) coordScaleFor(pid, windowID any) (windowCoordScale, bool) {
	key := windowSnapshotKey(pid, windowID)
	if key == "" {
		return windowCoordScale{1, 1}, false
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	scale, ok := c.coordScales[key]
	return scale, ok
}

func (c *cuaSession) setLogicalScale(pid, windowID any, scale logicalWindowScale) {
	key := windowSnapshotKey(pid, windowID)
	if key == "" {
		return
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.logicalScales == nil {
		c.logicalScales = map[string]logicalWindowScale{}
	}
	if scale.scaleX <= 0 || scale.scaleY <= 0 || scale.winW <= 0 || scale.winH <= 0 {
		delete(c.logicalScales, key)
		return
	}
	c.logicalScales[key] = scale
}

func (c *cuaSession) logicalScaleFor(pid, windowID any, winW, winH float64) (float64, float64, bool) {
	key := windowSnapshotKey(pid, windowID)
	if key == "" {
		return 0, 0, false
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	scale, ok := c.logicalScales[key]
	if !ok || scale.scaleX <= 0 || scale.scaleY <= 0 {
		return 0, 0, false
	}
	if winW > 0 && winH > 0 {
		if scale.winW <= 0 || scale.winH <= 0 || math.Abs(scale.winW-winW) > 2 || math.Abs(scale.winH-winH) > 2 {
			return 0, 0, false
		}
	}
	return scale.scaleX, scale.scaleY, true
}

var windowPointerTools = map[string]bool{
	"click":        true,
	"double_click": true,
	"right_click":  true,
	"move_cursor":  true,
	"drag":         true,
	"scroll":       true,
}

func (c *cuaSession) invalidateSnapshotsAfterPause() {
	if c == nil {
		return
	}
	if c.snapshots != nil {
		c.snapshots.invalidateAll()
	}
	c.mu.Lock()
	clear(c.panelCache)
	clear(c.sheetHostActive)
	c.mu.Unlock()
}

type cuaPasteModeKey struct{}

func (c *cuaSession) markSheetHost(pid, window any) {
	if c == nil {
		return
	}
	pVal, okP := asFloat64(pid)
	wVal, okW := asFloat64(window)
	if !okP || !okW || pVal <= 0 || wVal <= 0 {
		return
	}
	c.mu.Lock()
	if c.sheetHostActive == nil {
		c.sheetHostActive = map[uint32]int{}
	}
	c.sheetHostActive[uint32(wVal)] = int(pVal)
	c.mu.Unlock()
}

func (c *cuaSession) clearSheetHost(window any) {
	if c == nil {
		return
	}
	wVal, okW := asFloat64(window)
	if !okW || wVal <= 0 {
		return
	}
	c.mu.Lock()
	delete(c.sheetHostActive, uint32(wVal))
	c.mu.Unlock()
}

func (c *cuaSession) isSheetHost(pid, window any) bool {
	if c == nil {
		return false
	}
	pVal, okP := asFloat64(pid)
	wVal, okW := asFloat64(window)
	if !okP || !okW || pVal <= 0 || wVal <= 0 {
		return false
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.sheetHostActive[uint32(wVal)] == int(pVal)
}

func isMacFileSheetHotkey(toolName string, arguments map[string]any) bool {
	if toolName != "hotkey" {
		return false
	}
	rawKeys, ok := arguments["keys"].([]any)
	if !ok || len(rawKeys) < 2 || len(rawKeys) > 3 {
		return false
	}
	hasCmd := false
	hasShift := false
	mainKey := ""
	for _, k := range rawKeys {
		s, ok := k.(string)
		if !ok {
			return false
		}
		low := strings.ToLower(strings.TrimSpace(s))
		switch low {
		case "cmd", "command", "super", "meta":
			hasCmd = true
		case "shift":
			hasShift = true
		default:
			if mainKey != "" {
				return false
			}
			mainKey = low
		}
	}
	if !hasCmd {
		return false
	}
	if !hasShift {
		return mainKey == "s" || mainKey == "o" || mainKey == "p"
	}
	return mainKey == "s" || mainKey == "g"
}

func isMacNewWindowHotkey(toolName string, arguments map[string]any) bool {
	if toolName != "hotkey" {
		return false
	}
	rawKeys, ok := arguments["keys"].([]any)
	if !ok || len(rawKeys) < 2 || len(rawKeys) > 3 {
		return false
	}
	hasCmd := false
	hasN := false
	for _, k := range rawKeys {
		s, ok := k.(string)
		if !ok {
			return false
		}
		low := strings.ToLower(strings.TrimSpace(s))
		if low == "cmd" || low == "command" || low == "super" || low == "meta" {
			hasCmd = true
		} else if low == "n" {
			hasN = true
		}
	}
	return hasCmd && hasN
}

func (c *cuaSession) notifyPiPActivity(name string, arguments map[string]any) {
	if c == nil || c.windowShare == nil || !windowPointerTools[name] || !c.uiFeatures().PiP {
		return
	}
	var windowID uint32
	if rawWin, ok := asFloat64(arguments["window_id"]); ok && rawWin > 0 {
		windowID = uint32(rawWin)
	}
	if windowID == 0 {
		return
	}
	if token, ok := arguments["element_token"].(string); ok && token != "" && c.snapshots != nil {
		if nx, ny, sx, sy, found := c.snapshots.elementScreenCenter(token); found {
			c.windowShare.sendActivity(windowID, name, nx, ny, sx, sy, true)
			return
		}
	}
	if x, okX := asFloat64(arguments["x"]); okX {
		if y, okY := asFloat64(arguments["y"]); okY && c.snapshots != nil {
			if winX, winY, winW, winH, found := c.snapshots.windowBounds(arguments["pid"], arguments["window_id"]); found && winW > 0 && winH > 0 {
				nx := math.Max(0, math.Min(1, x/winW))
				ny := math.Max(0, math.Min(1, y/winH))
				c.windowShare.sendActivity(windowID, name, nx, ny, winX+x, winY+y, true)
			}
		}
	}
}

func (c *cuaSession) scalePointerArgs(name string, arguments map[string]any) {
	if !windowPointerTools[name] {
		return
	}
	pid := arguments["pid"]
	windowID := arguments["window_id"]
	if pid == nil || windowID == nil {
		if target, ok := arguments["target"].(map[string]any); ok && target["kind"] == "window" {
			if pid == nil {
				pid = target["pid"]
			}
			if windowID == nil {
				windowID = target["window_id"]
			}
		}
	}
	scale, ok := c.coordScaleFor(pid, windowID)
	if !ok || (scale.scaleX == 1 && scale.scaleY == 1) {
		return
	}
	scalePair := func(kx, ky string) {
		x, okX := asFloat64(arguments[kx])
		y, okY := asFloat64(arguments[ky])
		if !okX || !okY {
			return
		}
		arguments[kx] = float64(int(x*scale.scaleX + 0.5))
		arguments[ky] = float64(int(y*scale.scaleY + 0.5))
	}
	scalePair("x", "y")
	scalePair("from_x", "from_y")
	scalePair("to_x", "to_y")
	scalePair("end_x", "end_y")
}

func (c *cuaSession) restoreFocusIfStolen(ctx context.Context, prevFrontPID, targetPID int) {
	c.restoreFocusIfStolenForOS(ctx, runtime.GOOS, prevFrontPID, targetPID)
}

func (c *cuaSession) restoreFocusIfStolenForOS(ctx context.Context, goos string, prevFrontPID, targetPID int) {
	if goos != "darwin" || prevFrontPID <= 0 || targetPID <= 0 || prevFrontPID == targetPID {
		return
	}
	c.mu.Lock()
	leased := c.leased
	c.mu.Unlock()
	if leased == targetPID && (isLingerHostApp(ctx, prevFrontPID) || c.isOwnedBrowserPID(ctx, prevFrontPID)) {
		// targetPID is already this session's actively leased foreground app
		// and prevFrontPID was Linger or our own managed browser, not a user
		// app takeover; do not push targetPID away and poison our own lease.
		return
	}
	currentFront, err := frontmostPID(ctx)
	if err != nil || currentFront != targetPID {
		return
	}
	activateAppPID(ctx, prevFrontPID)
}

// appWindows lists an app's ordinary windows and floating panels, front first.
func (c *cuaSession) appWindows(ctx context.Context, pid any) ([]listedWindow, error) {
	result, err := c.client.request(ctx, "tools/call", map[string]any{"name": "list_windows", "arguments": map[string]any{"pid": pid, "session": c.label}})
	if err != nil {
		return nil, err
	}
	var listed struct {
		IsError    bool `json:"isError"`
		Structured struct {
			Windows []listedWindow `json:"windows"`
		} `json:"structuredContent"`
	}
	if err := json.Unmarshal(result, &listed); err != nil {
		return nil, err
	}
	if listed.IsError {
		return nil, errors.New("list_windows returned an error")
	}
	windows := slices.DeleteFunc(listed.Structured.Windows, func(item listedWindow) bool { return !includeAppWindow(item) })
	c.recordWindowSpaceState(windows)
	// Prefer current-Space visible windows first, then open other-Space windows,
	// then minimized or hidden windows.
	slices.SortStableFunc(windows, func(a, b listedWindow) int {
		if ra, rb := windowVisibilityRank(a), windowVisibilityRank(b); ra != rb {
			return rb - ra
		}
		return b.ZIndex - a.ZIndex
	})
	return windows, nil
}
