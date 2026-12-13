package localtools

import (
	"context"
	"encoding/json"
	"fmt"
	"math"
	"os/exec"
	"path/filepath"
	"runtime"
	"slices"
	"strconv"
	"strings"
	"time"
)

// macLookupTimeout bounds the short system lookups below, which only add
// detail to a result and must never hold a call.
const macLookupTimeout = 3 * time.Second

// floatingPanelLayer is NSFloatingWindowLevel. A floating utility panel stays
// above ordinary windows without holding modal focus over the app's main window.
const floatingPanelLayer = 3

// modalPanelLayer is NSModalPanelWindowLevel. A window at this level is a
// modal dialog: it stays above the app's ordinary windows and takes the
// app's input until it closes.
const modalPanelLayer = 8

// minVisiblePanelSide excludes tiny tooltips, badges, and degenerate helper
// windows at elevated window levels, matching includeAppWindow.
const minVisiblePanelSide = 40.0

// minVisibleWindowAlpha excludes transparent helper/overlay windows that still
// appear in CGWindowListCopyWindowInfo with kCGWindowListOptionOnScreenOnly.
const minVisibleWindowAlpha = 0.01

// modalPanel is one visible floating or modal panel of an app.
type modalPanel struct {
	WindowID float64  `json:"window_id"`
	PID      int      `json:"pid,omitempty"`
	AppName  string   `json:"app_name,omitempty"`
	Title    string   `json:"title"`
	Layer    int      `json:"layer,omitempty"`
	Width    float64  `json:"width,omitempty"`
	Height   float64  `json:"height,omitempty"`
	Alpha    *float64 `json:"alpha,omitempty"`
}

const allFloatingPanelScript = `ObjC.import('CoreGraphics');
function run(argv) {
	const layer = Number(argv[0]);
	const raw = $.CGWindowListCopyWindowInfo($.kCGWindowListOptionOnScreenOnly, 0);
	const list = raw ? (ObjC.deepUnwrap(ObjC.castRefToObject(raw)) || []) : [];
	const out = [];
	for (const w of list) {
		if (w.kCGWindowLayer !== layer) continue;
		if (w.kCGWindowIsOnscreen === false) continue;
		const pid = Number(w.kCGWindowOwnerPID || 0);
		if (pid <= 0) continue;
		const title = String(w.kCGWindowName || '');
		if (!title.trim()) continue;
		const alpha = typeof w.kCGWindowAlpha === 'number' ? w.kCGWindowAlpha : 1;
		if (alpha <= 0.01) continue;
		const b = w.kCGWindowBounds || {};
		const width = Number(b.Width || 0), height = Number(b.Height || 0);
		if (width <= 40 || height <= 40) continue;
		out.push({window_id: w.kCGWindowNumber, pid: pid, app_name: String(w.kCGWindowOwnerName || ''), title: title, layer: w.kCGWindowLayer, width: width, height: height, alpha: alpha});
	}
	return JSON.stringify(out);
}`

const modalPanelScript = `ObjC.import('CoreGraphics');
function run(argv) {
	const pid = Number(argv[0]);
	const layers = new Set(argv.slice(1).map(Number));
	const raw = $.CGWindowListCopyWindowInfo($.kCGWindowListOptionOnScreenOnly, 0);
	const list = raw ? (ObjC.deepUnwrap(ObjC.castRefToObject(raw)) || []) : [];
	const out = [];
	for (const w of list) {
		if (w.kCGWindowOwnerPID !== pid || !layers.has(w.kCGWindowLayer)) continue;
		if (w.kCGWindowIsOnscreen === false) continue;
		const alpha = typeof w.kCGWindowAlpha === 'number' ? w.kCGWindowAlpha : 1;
		if (alpha <= 0.01) continue;
		const b = w.kCGWindowBounds || {};
		const width = Number(b.Width || 0), height = Number(b.Height || 0);
		if (width <= 40 || height <= 40) continue;
		out.push({window_id: w.kCGWindowNumber, title: w.kCGWindowName || '', layer: w.kCGWindowLayer, width: width, height: height, alpha: alpha});
	}
	return JSON.stringify(out);
}`

const windowDisplayScript = `ObjC.import('CoreGraphics');
function run(argv) {
	const pid = Number(argv[0]), wid = Number(argv[1]);
	const raw = $.CGWindowListCopyWindowInfo($.kCGWindowListOptionIncludingWindow, wid);
	const list = raw ? (ObjC.deepUnwrap(ObjC.castRefToObject(raw)) || []) : [];
	if (!list.length) return JSON.stringify({found: false});
	const w = list[0];
	if (w.kCGWindowOwnerPID !== pid) return JSON.stringify({found: false});
	const b = w.kCGWindowBounds || {};
	const alpha = typeof w.kCGWindowAlpha === 'number' ? w.kCGWindowAlpha : 1;
	return JSON.stringify({
		found: true,
		on_screen: w.kCGWindowIsOnscreen === true,
		layer: Number(w.kCGWindowLayer || 0),
		alpha: alpha,
		width: Number(b.Width || 0),
		height: Number(b.Height || 0)
	});
}`

type windowDisplayInfo struct {
	Found    bool    `json:"found"`
	OnScreen bool    `json:"on_screen"`
	Layer    int     `json:"layer"`
	Alpha    float64 `json:"alpha"`
	Width    float64 `json:"width"`
	Height   float64 `json:"height"`
}

func lookupWindowDisplayInfoOSAScript(ctx context.Context, pid int, windowID float64) (windowDisplayInfo, bool) {
	if runtime.GOOS != "darwin" || pid <= 0 || !(windowID > 0) || math.IsInf(windowID, 0) {
		return windowDisplayInfo{}, false
	}
	ctx, cancel := context.WithTimeout(ctx, macLookupTimeout)
	defer cancel()
	out, err := exec.CommandContext(ctx, "/usr/bin/osascript", "-l", "JavaScript", "-e", windowDisplayScript, strconv.Itoa(pid), strconv.FormatInt(int64(windowID), 10)).Output()
	if err != nil {
		return windowDisplayInfo{}, false
	}
	var info windowDisplayInfo
	if json.Unmarshal(out, &info) != nil || !info.Found {
		return windowDisplayInfo{}, false
	}
	return info, true
}

// lookupWindowDisplayInfo queries CoreGraphics metadata for a single window of
// pid to distinguish invisible, tiny, or floating overlays from blocking windows.
var lookupWindowDisplayInfo = func(ctx context.Context, pid int, windowID float64) (windowDisplayInfo, bool) {
	if runtime.GOOS != "darwin" || pid <= 0 || !(windowID > 0) || math.IsInf(windowID, 0) {
		return windowDisplayInfo{}, false
	}
	if info, ok, err := queryMacWindowDisplayInfo(ctx, pid, windowID); err == nil {
		return info, ok
	}
	if ctx.Err() != nil {
		return windowDisplayInfo{}, false
	}
	return lookupWindowDisplayInfoOSAScript(ctx, pid, windowID)
}

// nonBlockingOverlayWindow reports whether CoreGraphics proves windowID cannot
// be a visible blocking window (off-screen, transparent, tiny, or floating).
func nonBlockingOverlayWindow(ctx context.Context, pid int, windowID float64) bool {
	info, ok := lookupWindowDisplayInfo(ctx, pid, windowID)
	if !ok {
		return false
	}
	if !info.OnScreen || info.Alpha <= minVisibleWindowAlpha {
		return true
	}
	if info.Width <= minVisiblePanelSide || info.Height <= minVisiblePanelSide {
		return true
	}
	return info.Layer == floatingPanelLayer
}

func panelVisible(panel modalPanel) bool {
	if panel.Alpha != nil && *panel.Alpha <= minVisibleWindowAlpha {
		return false
	}
	if (panel.Width > 0 || panel.Height > 0) && (panel.Width <= minVisiblePanelSide || panel.Height <= minVisiblePanelSide) {
		return false
	}
	return true
}

func panelIsModal(panel modalPanel) bool {
	return panel.Layer == 0 || panel.Layer == modalPanelLayer
}

func panelIsOverlay(panel modalPanel) bool {
	return panel.Layer == 0 || panel.Layer == modalPanelLayer || panel.Layer == floatingPanelLayer
}

type authorizedMacAXPIDKey struct{}

func withAuthorizedMacAXPID(ctx context.Context, pid int) context.Context {
	if pid <= 0 {
		return ctx
	}
	return context.WithValue(ctx, authorizedMacAXPIDKey{}, pid)
}

func macAXFallbackAllowed(ctx context.Context, pid int) bool {
	if pid <= 0 || ctx == nil {
		return false
	}
	allowedPID, ok := ctx.Value(authorizedMacAXPIDKey{}).(int)
	return ok && allowedPID == pid
}

func modalPanelsOSAScript(ctx context.Context, pid int) ([]modalPanel, error) {
	if runtime.GOOS != "darwin" {
		return nil, nil
	}
	if pid <= 0 {
		return nil, fmt.Errorf("invalid pid %d", pid)
	}
	ctx, cancel := context.WithTimeout(ctx, macLookupTimeout)
	defer cancel()
	out, err := exec.CommandContext(ctx, "/usr/bin/osascript", "-l", "JavaScript", "-e", modalPanelScript, strconv.Itoa(pid), strconv.Itoa(modalPanelLayer), strconv.Itoa(floatingPanelLayer)).Output()
	if err != nil {
		return nil, err
	}
	var panels []modalPanel
	if err := json.Unmarshal(out, &panels); err != nil {
		return nil, err
	}
	return panels, nil
}

// modalPanels lists an app's visible floating and modal panels and distinguishes
// a lookup failure (non-nil error) from a confirmed empty panel list. Cua
// list_windows lists only layer-0 windows and a window's screenshot shows only
// that window, so a dialog an input opened is in neither: Bambu Studio's Send
// print job dialog was open while the Agent, seeing the main window unchanged,
// clicked the button that opens it again.
var modalPanels = func(ctx context.Context, pid int) ([]modalPanel, error) {
	if runtime.GOOS != "darwin" {
		return nil, nil
	}
	if pid <= 0 {
		return nil, fmt.Errorf("invalid pid %d", pid)
	}
	if panels, err := queryMacModalPanels(ctx, pid); err == nil {
		return panels, nil
	}
	if ctx.Err() != nil {
		return nil, ctx.Err()
	}
	return modalPanelsOSAScript(ctx, pid)
}

func allFloatingPanelsOSAScript(ctx context.Context) ([]modalPanel, error) {
	if runtime.GOOS != "darwin" {
		return nil, nil
	}
	ctx, cancel := context.WithTimeout(ctx, macLookupTimeout)
	defer cancel()
	out, err := exec.CommandContext(ctx, "/usr/bin/osascript", "-l", "JavaScript", "-e", allFloatingPanelScript, strconv.Itoa(floatingPanelLayer)).Output()
	if err != nil {
		return nil, err
	}
	var panels []modalPanel
	if err := json.Unmarshal(out, &panels); err != nil {
		return nil, err
	}
	return panels, nil
}

// allFloatingPanels lists every visible, named layer-3 floating utility panel
// across running macOS apps in a single CoreGraphics pass for unfiltered
// list_windows({}) discovery.
var allFloatingPanels = func(ctx context.Context) ([]modalPanel, error) {
	if runtime.GOOS != "darwin" {
		return nil, nil
	}
	if panels, err := queryMacAllFloatingPanels(ctx); err == nil {
		return panels, nil
	}
	if ctx.Err() != nil {
		return nil, ctx.Err()
	}
	return allFloatingPanelsOSAScript(ctx)
}

// isMacModalWindowState confirms from a shallow cua-driver get_window_state
// probe whether a newly opened layer-0 macOS window exposes top-level modal,
// sheet, or open/save panel semantics (AXSheet/AXDialog, subrole=AXDialog /
// AXSystemDialog / AXModal, or id=open-panel / id=save-panel / id=GoToWindow on
// AXWindow). Ordinary windows without modal/dialog semantics, errors, and
// degraded reads fail closed (false) so ui.app() never diverts input to a
// sibling document.
func isMacModalWindowState(data json.RawMessage) bool {
	var state struct {
		IsError bool `json:"isError"`
		Content []struct {
			Type string `json:"type"`
			Text string `json:"text"`
		} `json:"content"`
		Structured struct {
			Degraded string             `json:"degraded_reason"`
			Tree     string             `json:"tree_markdown"`
			Elements []cuaElementRecord `json:"elements"`
		} `json:"structuredContent"`
	}
	if json.Unmarshal(data, &state) != nil || state.IsError || state.Structured.Degraded != "" {
		return false
	}
	for _, el := range state.Structured.Elements {
		if el.Depth != nil && *el.Depth > 1 {
			continue
		}
		if el.Role == "AXSheet" || el.Role == "AXDialog" {
			return true
		}
		switch el.Subrole {
		case "AXDialog", "AXSystemDialog", "AXModal":
			return true
		}
	}
	// Check tree_markdown as well: cua-driver 0.35.4 serializes AXIdentifier
	// and subroles (id=open-panel / id=save-panel / subrole=AXDialog) in
	// tree_markdown rather than elements[].
	tree := state.Structured.Tree
	if tree == "" {
		for _, part := range state.Content {
			if part.Type == "text" && strings.HasPrefix(part.Text, "window_id=") {
				tree = part.Text
				break
			}
		}
	}
	if tree == "" {
		return false
	}
	for _, line := range strings.Split(tree, "\n") {
		if isTopLevelMacModalTreeLine(line) {
			return true
		}
	}
	return false
}

// isTopLevelMacModalTreeLine parses one depth-0/1 accessibility tree row
// without matching quoted labels, unquoted AXDescription parentheses, or
// document text.
func isTopLevelMacModalTreeLine(line string) bool {
	trimmed := strings.TrimLeft(line, " ")
	indent := len(line) - len(trimmed)
	if indent > 2 || !strings.HasPrefix(trimmed, "- ") {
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
	if rest == "" {
		return false
	}
	roleEnd := strings.IndexAny(rest, " \t")
	role := rest
	tail := ""
	if roleEnd >= 0 {
		role = rest[:roleEnd]
		tail = rest[roleEnd:]
	}
	if role == "AXSheet" || role == "AXDialog" {
		return true
	}
	if role != "AXWindow" {
		return false
	}
	for _, tok := range extractAllTrailingBracketTokens(tail) {
		switch tok {
		case "id=open-panel", "id=save-panel", "id=GoToWindow", "subrole=AXDialog", "subrole=AXSystemDialog", "subrole=AXModal", "modal", "modal=true":
			return true
		}
	}
	return false
}

// isMacSheetHostState reports whether a get_window_state response describes an
// ordinary window currently hosting an attached macOS sheet (such as
// NSSavePanel, NSOpenPanel, or GoToWindow).
func isMacSheetHostState(data json.RawMessage) bool {
	var state struct {
		IsError bool `json:"isError"`
		Content []struct {
			Type string `json:"type"`
			Text string `json:"text"`
		} `json:"content"`
		Structured struct {
			Degraded string `json:"degraded_reason"`
			Tree     string `json:"tree_markdown"`
			Elements []struct {
				Role string `json:"role"`
			} `json:"elements"`
		} `json:"structuredContent"`
	}
	if json.Unmarshal(data, &state) != nil || state.IsError || state.Structured.Degraded != "" {
		return false
	}
	for _, el := range state.Structured.Elements {
		if el.Role == "AXSheet" {
			return true
		}
	}
	if treeHasMacFilePanel(state.Structured.Tree) || strings.Contains(state.Structured.Tree, "AXSheet") {
		return true
	}
	for _, part := range state.Content {
		if part.Type == "text" && (treeHasMacFilePanel(part.Text) || strings.Contains(part.Text, "AXSheet")) {
			return true
		}
	}
	return false
}

// extractTrailingBracketAttrs returns the inner text of the final balanced
// `[...]` attribute block anchored at the end of tail, skipping quoted strings
// and unquoted `(...)` AXDescription annotations.
func extractTrailingBracketAttrs(tail string) string {
	trimmed := strings.TrimSpace(tail)
	if len(trimmed) < 2 || trimmed[len(trimmed)-1] != ']' {
		return ""
	}
	inQuotes := false
	escaped := false
	parenDepth := 0
	bracketDepth := 0
	lastStart := -1
	lastEnd := -1
	for i := 0; i < len(trimmed); i++ {
		ch := trimmed[i]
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
			inQuotes = true
			continue
		}
		if bracketDepth == 0 {
			if ch == '(' {
				parenDepth++
				continue
			}
			if ch == ')' {
				if parenDepth > 0 {
					parenDepth--
				}
				continue
			}
			if parenDepth > 0 {
				continue
			}
		}
		switch ch {
		case '[':
			if bracketDepth == 0 {
				lastStart = i
				lastEnd = -1
			}
			bracketDepth++
		case ']':
			if bracketDepth > 0 {
				bracketDepth--
				if bracketDepth == 0 {
					lastEnd = i
				}
			}
		}
	}
	if lastStart < 0 || lastEnd != len(trimmed)-1 {
		return ""
	}
	return trimmed[lastStart+1 : lastEnd]
}

// extractAllTrailingBracketTokens collects quote-aware attribute tokens across
// contiguous trailing [...] metadata blocks at the end of a tree row while
// ignoring quoted prose in titles, values, or help strings.
func extractAllTrailingBracketTokens(tail string) []string {
	var tokens []string
	rem := strings.TrimSpace(tail)
	for len(rem) >= 2 && rem[len(rem)-1] == ']' {
		inner := extractTrailingBracketAttrs(rem)
		if inner == "" {
			if strings.HasSuffix(rem, "[]") {
				rem = strings.TrimSpace(rem[:len(rem)-2])
				continue
			}
			break
		}
		tokens = append(tokens, splitAttrsOutsideQuotes(inner)...)
		blockLen := len(inner) + 2
		if blockLen > len(rem) {
			break
		}
		rem = strings.TrimSpace(rem[:len(rem)-blockLen])
	}
	return tokens
}

func hasVisibleFloatingPanel(panels []modalPanel) bool {
	for _, panel := range panels {
		if panel.Layer == floatingPanelLayer && panelVisible(panel) {
			return true
		}
	}
	return false
}

func isListableMacFloatingPanel(panel modalPanel, pid int, appName string) bool {
	if panel.Layer != floatingPanelLayer || !panelVisible(panel) || strings.TrimSpace(panel.Title) == "" || panel.WindowID <= 0 {
		return false
	}
	candidate := listedWindow{
		WindowID:   panel.WindowID,
		PID:        float64(pid),
		AppName:    appName,
		Title:      panel.Title,
		Layer:      floatingPanelLayer,
		IsOnScreen: true,
	}
	candidate.Bounds.Width = panel.Width
	candidate.Bounds.Height = panel.Height
	return !isHelperMacWindow(candidate)
}

func windowDisplayInfoIsOverlay(info windowDisplayInfo, requireOnScreen bool) bool {
	if requireOnScreen && !info.OnScreen {
		return false
	}
	return info.Alpha > minVisibleWindowAlpha &&
		info.Width > minVisiblePanelSide &&
		info.Height > minVisiblePanelSide &&
		(info.Layer == modalPanelLayer || info.Layer == floatingPanelLayer)
}

// modalPanelInfoFrom returns both the human-readable open-dialog note and the
// structured list of open modal window IDs from preloaded panels so callers
// such as ui.app() never parse English prose from untrusted AX output.
func modalPanelInfoFrom(panels []modalPanel, window any) (string, []uint32) {
	// CGWindowListCopyWindowInfo returns windows in front-to-back z-order.
	// When addressing a modal panel (such as NSOpenPanel), keep any untitled
	// layer-8 child sheet in FRONT of it (index < addressedIdx, e.g. macOS
	// Go-to-Folder popup) while still skipping untitled overlays behind it.
	addressedIdx := -1
	for i, panel := range panels {
		if panel.WindowID == window && panelVisible(panel) && panelIsModal(panel) {
			addressedIdx = i
			break
		}
	}
	var open []string
	var ids []uint32
	for i, panel := range panels {
		if panel.WindowID == window || !panelVisible(panel) || !panelIsModal(panel) {
			continue
		}
		if addressedIdx >= 0 && i > addressedIdx && strings.TrimSpace(panel.Title) == "" {
			continue
		}
		if panel.WindowID > 0 {
			ids = append(ids, uint32(panel.WindowID))
		}
		entry := fmt.Sprintf("window_id %v %q", panel.WindowID, panel.Title)
		if panel.Width > 0 && panel.Height > 0 {
			entry += fmt.Sprintf(" (%.0fx%.0f)", panel.Width, panel.Height)
		}
		open = append(open, entry)
	}
	if len(open) == 0 {
		return "", nil
	}
	note := "This app has an open dialog: " + strings.Join(open, ", ") +
		". list_windows and a screenshot of another window do not show it. If your target did not respond or you expect a dialog, read it with get_window_state and that window_id; if it is an empty or non-interactive overlay, ignore it and continue with the target window."
	return note, ids
}

// singleListedPID returns the unique PID targeted by a filtered macOS
// list_windows call (explicit arguments["pid"], or the sole PID present in
// structuredContent.windows when filtered by arguments["app"]). Returns 0 for
// unfiltered or multi-PID responses.
func singleListedPID(result json.RawMessage, arguments map[string]any) int {
	if p, ok := asFloat64(arguments["pid"]); ok && p > 0 {
		return int(p)
	}
	appFilter, _ := arguments["app"].(string)
	if strings.TrimSpace(appFilter) == "" {
		return 0
	}
	var parsed struct {
		IsError    bool `json:"isError"`
		Structured struct {
			Windows []listedWindow `json:"windows"`
		} `json:"structuredContent"`
	}
	if json.Unmarshal(result, &parsed) != nil || parsed.IsError || len(parsed.Structured.Windows) == 0 {
		return 0
	}
	pid := 0
	for _, w := range parsed.Structured.Windows {
		if w.PID <= 0 || isHelperMacWindow(w) {
			continue
		}
		if pid == 0 {
			pid = int(w.PID)
		} else if int(w.PID) != pid {
			return 0
		}
	}
	return pid
}

// appendMacFloatingPanels merges visible, named non-helper layer-3 floating
// utility panels (such as Preview's Adjust Color or Inspector panels) into a
// macOS list_windows reply. When pid > 0, panels are attributed to that single
// filtered pid; when pid == 0 (unfiltered list_windows({})), each panel uses
// its own panel.PID and panel.AppName (falling back to the window list's app
// name for that pid).
func appendMacFloatingPanels(result json.RawMessage, pid int, panels []modalPanel) json.RawMessage {
	if len(panels) == 0 {
		return result
	}
	var reply map[string]json.RawMessage
	if json.Unmarshal(result, &reply) != nil {
		return result
	}
	var isErr bool
	if json.Unmarshal(reply["isError"], &isErr) == nil && isErr {
		return result
	}
	var sc map[string]json.RawMessage
	if json.Unmarshal(reply["structuredContent"], &sc) != nil {
		return result
	}
	var rawWindows []json.RawMessage
	if json.Unmarshal(sc["windows"], &rawWindows) != nil {
		return result
	}
	existing := map[float64]bool{}
	singleAppName := ""
	appByPID := map[int]string{}
	for _, raw := range rawWindows {
		var meta listedWindow
		if json.Unmarshal(raw, &meta) != nil {
			continue
		}
		if meta.WindowID > 0 {
			existing[meta.WindowID] = true
		}
		if !isHelperMacWindow(meta) && strings.TrimSpace(meta.AppName) != "" {
			if singleAppName == "" {
				singleAppName = meta.AppName
			}
			if meta.PID > 0 {
				if _, ok := appByPID[int(meta.PID)]; !ok {
					appByPID[int(meta.PID)] = meta.AppName
				}
			}
		}
	}
	added := 0
	for _, panel := range panels {
		if existing[panel.WindowID] {
			continue
		}
		targetPID := pid
		appName := singleAppName
		if targetPID <= 0 {
			targetPID = panel.PID
			if targetPID <= 0 {
				continue
			}
			appName = strings.TrimSpace(panel.AppName)
			if appName == "" {
				appName = appByPID[targetPID]
			}
		}
		if !isListableMacFloatingPanel(panel, targetPID, appName) {
			continue
		}
		entry := map[string]any{
			"window_id":    panel.WindowID,
			"pid":          targetPID,
			"app_name":     appName,
			"title":        panel.Title,
			"layer":        floatingPanelLayer,
			"is_on_screen": true,
			"bounds": map[string]any{
				"width":  panel.Width,
				"height": panel.Height,
			},
		}
		encoded, err := json.Marshal(entry)
		if err != nil {
			continue
		}
		rawWindows = append(rawWindows, encoded)
		existing[panel.WindowID] = true
		added++
	}
	if added == 0 {
		return result
	}
	sc["windows"], _ = json.Marshal(rawWindows)
	reply["structuredContent"], _ = json.Marshal(sc)
	var content []json.RawMessage
	if json.Unmarshal(reply["content"], &content) == nil && len(content) > 0 {
		summary := fmt.Sprintf("Listed %d visible window(s) (including %d floating panel(s)).", len(rawWindows), added)
		content[0], _ = json.Marshal(map[string]string{"type": "text", "text": summary})
		reply["content"], _ = json.Marshal(content)
	}
	if updated, err := json.Marshal(reply); err == nil {
		return updated
	}
	return result
}

// lsappListPID finds a running app in `lsappinfo list` output by its bundle
// path, or by the bundle's file name with or without ".app". open -a takes
// that file name while lsappinfo resolves only the display name, so an app
// whose two names differ, as BambuStudio.app "Bambu Studio" does, started
// and was then reported as not started.
func lsappListPID(list, app string) int {
	path := ""
	for line := range strings.SplitSeq(list, "\n") {
		line = strings.TrimSpace(line)
		if value, ok := strings.CutPrefix(line, `bundle path="`); ok {
			path = strings.TrimSuffix(value, `"`)
			continue
		}
		value, ok := strings.CutPrefix(line, "pid = ")
		if !ok || path == "" {
			continue
		}
		base := filepath.Base(path)
		matches := path == app || strings.EqualFold(base, app) || strings.EqualFold(strings.TrimSuffix(base, ".app"), app)
		field, _, _ := strings.Cut(value, " ")
		path = ""
		if pid, err := strconv.Atoi(field); matches && err == nil && pid > 0 {
			return pid
		}
	}
	return 0
}

const appPathScript = `ObjC.import('Foundation');
function run(argv) {
	const want = argv[0].toLowerCase();
	const fm = $.NSFileManager.defaultManager;
	const home = ObjC.unwrap($.NSHomeDirectory());
	for (const dir of ['/Applications', home + '/Applications', '/System/Applications', '/Applications/Utilities', '/System/Applications/Utilities']) {
		const items = ObjC.deepUnwrap(fm.contentsOfDirectoryAtPathError(dir, null)) || [];
		for (const item of items) {
			if (!item.endsWith('.app')) continue;
			const bundle = $.NSBundle.bundleWithPath(dir + '/' + item);
			if (bundle.isNil()) continue;
			for (const key of ['CFBundleDisplayName', 'CFBundleName']) {
				const value = bundle.objectForInfoDictionaryKey(key);
				if (!value.isNil() && ObjC.unwrap(value).toLowerCase() === want) return dir + '/' + item;
			}
		}
	}
	return '';
}`

func appPathByNameOSAScript(ctx context.Context, name string) string {
	if runtime.GOOS != "darwin" {
		return ""
	}
	ctx, cancel := context.WithTimeout(ctx, macLookupTimeout)
	defer cancel()
	out, err := exec.CommandContext(ctx, "/usr/bin/osascript", "-l", "JavaScript", "-e", appPathScript, name).Output()
	if err != nil {
		return ""
	}
	return strings.TrimSpace(string(out))
}

// appPathByName finds an installed app by the name its bundle declares, for a
// name open -a does not know. It is empty when no app declares the name.
var appPathByName = func(ctx context.Context, name string) string {
	if runtime.GOOS != "darwin" {
		return ""
	}
	if path, err := queryMacAppPathByName(ctx, name); err == nil {
		return path
	}
	if ctx.Err() != nil {
		return ""
	}
	return appPathByNameOSAScript(ctx, name)
}

const activatePIDScript = `ObjC.import('AppKit');
function run(argv) {
	const pid = Number(argv[0]);
	if (!Number.isFinite(pid) || pid <= 0) return '';
	const app = $.NSRunningApplication.runningApplicationWithProcessIdentifier(pid);
	if (app.isNil()) return '';
	app.activateWithOptions($.NSApplicationActivateIgnoringOtherApps);
	return 'ok';
}`

func activateAppPIDOSAScript(ctx context.Context, pid int) {
	if runtime.GOOS != "darwin" || pid <= 0 {
		return
	}
	lookupCtx, cancel := context.WithTimeout(ctx, macLookupTimeout)
	defer cancel()
	_ = exec.CommandContext(lookupCtx, "/usr/bin/osascript", "-l", "JavaScript", "-e", activatePIDScript, strconv.Itoa(pid)).Run()
}

// activateAppPID silently restores focus to a previously frontmost macOS app
// when a background launch or background click caused the target app to
// self-activate (as wxWidgets/AppKit dialogs often do).
var activateAppPID = func(ctx context.Context, pid int) {
	if runtime.GOOS != "darwin" || pid <= 0 {
		return
	}
	if err := queryMacActivateAppPID(ctx, pid); err == nil {
		return
	}
	if ctx.Err() != nil {
		return
	}
	activateAppPIDOSAScript(ctx, pid)
}

// reopenMacApp sends a foreground Launch Services reopen event for a running
// macOS app identified by its OS-resolved bundle ID. Unlike app activation
// alone (which is a no-op when the app is already frontmost while the user is
// on another Space), `open -b <bundleID>` prompts WindowServer to switch to
// the Space holding the app's open windows.
var reopenMacApp = func(ctx context.Context, pid int) bool {
	if runtime.GOOS != "darwin" || pid <= 0 {
		return false
	}
	bundleID, _, ok := pidAppIdentity(ctx, pid)
	bundleID = strings.TrimSpace(bundleID)
	if !ok || bundleID == "" || strings.HasPrefix(bundleID, "-") {
		return false
	}
	reopenCtx, cancel := context.WithTimeout(ctx, macLookupTimeout)
	defer cancel()
	return exec.CommandContext(reopenCtx, "/usr/bin/open", "-b", bundleID).Run() == nil
}

// isOtherSpaceWindow reports whether a macOS window is open (not minimized) on
// a different desktop/Space than the user's currently active Space.
func isOtherSpaceWindow(item listedWindow) bool {
	return !item.IsOnScreen && item.OnCurrentSpace != nil && !*item.OnCurrentSpace && !item.Minimized
}

// windowVisibilityRank orders macOS windows from most immediately operable to
// least: on-screen on the current Space (2), open on another Space (1), then
// hidden or minimized (0).
func windowVisibilityRank(item listedWindow) int {
	if item.IsOnScreen {
		return 2
	}
	if isOtherSpaceWindow(item) {
		return 1
	}
	return 0
}

// macWindowVisibility separates genuinely hidden/minimized windows from live
// open windows sitting on another macOS desktop/Space.
type macWindowVisibility struct {
	offscreen  map[uint32]bool
	otherSpace map[uint32]bool
}

const windowShareHelperBundleID = "com.heylinger.window-share"

var helperMacWindowIdentity = pidAppIdentity

// isHelperMacWindow identifies internal driver, window-share, tiny helper
// badge, and macOS ScreenCaptureKit/WindowServer helper windows that should
// never be exposed to the model as controllable app windows.
func isHelperMacWindow(item listedWindow) bool {
	return isHelperMacWindowForHelperPID(context.Background(), item, 0)
}

func isHelperMacWindowForHelperPID(ctx context.Context, item listedWindow, helperPID int) bool {
	if helperPID > 0 && int(item.PID) == helperPID {
		return true
	}
	app := strings.ToLower(strings.TrimSpace(item.AppName))
	switch app {
	case "cua-driver", "linger-window-share", "lingerwindowshare", "linger window share", "window server", "windowserver", "screencapturekit":
		return true
	case "linger":
		// Packaged LingerWindowShare.app sets CFBundleName = "Linger" for native
		// ScreenCaptureKit attribution while keeping a distinct bundle ID from
		// the main Linger Desktop app.
		if int(item.PID) > 0 {
			if ctx == nil {
				ctx = context.Background()
			}
			if bundleID, _, ok := helperMacWindowIdentity(ctx, int(item.PID)); ok &&
				strings.EqualFold(strings.TrimSpace(bundleID), windowShareHelperBundleID) {
				return true
			}
		}
	}
	if strings.TrimSpace(item.Title) == "Window" && (item.Layer != 0 || app == "" || app == "control center" || app == "systemuiserver") {
		return true
	}
	if (item.Bounds.Width > 0 || item.Bounds.Height > 0) && (item.Bounds.Width <= minVisiblePanelSide || item.Bounds.Height <= minVisiblePanelSide) {
		return true
	}
	return false
}

// filterMacListWindows strips internal driver/ScreenCaptureKit helper windows,
// sorts current-Space visible windows ahead of open other-Space windows and
// hidden/minimized windows by z_index, and keeps live other-Space windows
// discoverable by default while hiding same-Space ghost/hidden windows unless
// on_screen_only is explicitly false or every matching window for an explicit
// app/pid filter is hidden/minimized.
func filterMacListWindows(result json.RawMessage, arguments map[string]any) (json.RawMessage, macWindowVisibility) {
	return filterMacListWindowsWithHelperPID(context.Background(), result, arguments, 0)
}

func filterMacListWindowsWithHelperPID(ctx context.Context, result json.RawMessage, arguments map[string]any, helperPID int) (json.RawMessage, macWindowVisibility) {
	var reply map[string]json.RawMessage
	if json.Unmarshal(result, &reply) != nil {
		return result, macWindowVisibility{}
	}
	var isErr bool
	if json.Unmarshal(reply["isError"], &isErr) == nil && isErr {
		return result, macWindowVisibility{}
	}
	var sc map[string]json.RawMessage
	if json.Unmarshal(reply["structuredContent"], &sc) != nil {
		return result, macWindowVisibility{}
	}
	var rawWindows []json.RawMessage
	if json.Unmarshal(sc["windows"], &rawWindows) != nil {
		return result, macWindowVisibility{}
	}
	type windowEntry struct {
		meta       listedWindow
		raw        json.RawMessage
		otherSpace bool
	}
	vis := macWindowVisibility{
		offscreen:  make(map[uint32]bool),
		otherSpace: make(map[uint32]bool),
	}
	entries := make([]windowEntry, 0, len(rawWindows))
	visibleCount := 0
	otherSpaceCount := 0
	for _, raw := range rawWindows {
		var meta listedWindow
		if json.Unmarshal(raw, &meta) != nil {
			continue
		}
		if isHelperMacWindowForHelperPID(ctx, meta, helperPID) {
			continue
		}
		other := isOtherSpaceWindow(meta)
		if meta.WindowID > 0 {
			wid := uint32(meta.WindowID)
			vis.otherSpace[wid] = other
			vis.offscreen[wid] = !meta.IsOnScreen && !other
		}
		if meta.IsOnScreen {
			visibleCount++
		} else if other {
			otherSpaceCount++
		}
		entries = append(entries, windowEntry{meta: meta, raw: raw, otherSpace: other})
	}
	slices.SortStableFunc(entries, func(a, b windowEntry) int {
		if ra, rb := windowVisibilityRank(a.meta), windowVisibilityRank(b.meta); ra != rb {
			return rb - ra
		}
		return b.meta.ZIndex - a.meta.ZIndex
	})
	explicitOnScreenOnly := false
	explicitIncludeOffscreen := false
	if v, ok := arguments["on_screen_only"].(bool); ok {
		if v {
			explicitOnScreenOnly = true
		} else {
			explicitIncludeOffscreen = true
		}
	}
	hasFilter := arguments["pid"] != nil
	if app, _ := arguments["app"].(string); strings.TrimSpace(app) != "" {
		hasFilter = true
	}
	kept := entries
	droppedOffscreen := 0
	if explicitOnScreenOnly {
		filtered := make([]windowEntry, 0, visibleCount)
		for _, entry := range entries {
			if entry.meta.IsOnScreen {
				filtered = append(filtered, entry)
			} else {
				droppedOffscreen++
			}
		}
		kept = filtered
	} else if !explicitIncludeOffscreen && (visibleCount > 0 || otherSpaceCount > 0 || !hasFilter) {
		filtered := make([]windowEntry, 0, visibleCount+otherSpaceCount)
		for _, entry := range entries {
			if entry.meta.IsOnScreen || entry.otherSpace {
				filtered = append(filtered, entry)
			} else {
				droppedOffscreen++
			}
		}
		kept = filtered
	}
	outWindows := make([]json.RawMessage, len(kept))
	floatingCount := 0
	keptVisible := 0
	keptOtherSpace := 0
	for i, entry := range kept {
		outWindows[i] = entry.raw
		if entry.meta.IsOnScreen {
			keptVisible++
			if entry.meta.Layer == floatingPanelLayer {
				floatingCount++
			}
		} else if entry.otherSpace {
			keptOtherSpace++
		}
	}
	sc["windows"], _ = json.Marshal(outWindows)
	reply["structuredContent"], _ = json.Marshal(sc)
	var content []json.RawMessage
	if json.Unmarshal(reply["content"], &content) == nil && len(content) > 0 {
		var summary string
		switch {
		case len(kept) == 0 && droppedOffscreen > 0:
			summary = fmt.Sprintf("Listed 0 visible windows (%d off-screen window(s) omitted; pass on_screen_only: false to inspect hidden windows).", droppedOffscreen)
		case len(kept) > 0 && keptVisible == 0 && keptOtherSpace == 0:
			summary = fmt.Sprintf("Listed %d window(s), all currently off-screen (hidden or minimized).", len(kept))
		case keptVisible == 0 && keptOtherSpace > 0:
			keptOffscreen := len(kept) - keptOtherSpace
			switch {
			case keptOffscreen > 0:
				summary = fmt.Sprintf("Listed %d window(s) (%d on another desktop (Space), %d off-screen).", len(kept), keptOtherSpace, keptOffscreen)
			case droppedOffscreen > 0:
				summary = fmt.Sprintf("Listed %d window(s) on another desktop (Space) (%d off-screen ghost/hidden window(s) omitted).", keptOtherSpace, droppedOffscreen)
			default:
				summary = fmt.Sprintf("Listed %d window(s) on another desktop (Space).", keptOtherSpace)
			}
		default:
			base := fmt.Sprintf("Listed %d visible window(s)", keptVisible)
			if keptOtherSpace > 0 {
				base += fmt.Sprintf(" and %d window(s) on another desktop (Space)", keptOtherSpace)
			}
			var details []string
			if floatingCount > 0 {
				details = append(details, fmt.Sprintf("including %d floating panel(s)", floatingCount))
			}
			if droppedOffscreen > 0 {
				details = append(details, fmt.Sprintf("%d off-screen ghost/hidden window(s) omitted", droppedOffscreen))
			}
			if len(details) > 0 {
				summary = base + " (" + strings.Join(details, "; ") + ")."
			} else {
				summary = base + "."
			}
		}
		if textPart, err := json.Marshal(map[string]string{"type": "text", "text": summary}); err == nil {
			content[0] = textPart
			reply["content"], _ = json.Marshal(content)
		}
	}
	if encoded, err := json.Marshal(reply); err == nil {
		return encoded, vis
	}
	return result, vis
}
