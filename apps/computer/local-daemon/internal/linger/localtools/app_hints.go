package localtools

import (
	"context"
	"encoding/json"
	"path"
	"strings"
)

const maxAppHintBytes = 450

type appHintEntry struct {
	canonicalKey string
	hint         string
}

var darwinAppHints = map[string]appHintEntry{
	"com.apple.finder": {
		canonicalKey: "com.apple.finder",
		hint:         "Finder (com.apple.finder): batch folder creation in one script (v.hotkey(['cmd','shift','n']), v.type(name), v.press('return'), then v.openItem(name)); Return starts/commits inline rename (use v.openItem to open folders/files) and v.moveItem(nameOrIdx, destPath) for moves; Cmd+I opens Get Info in NEW_OWNED_WINDOW.",
	},
	"com.apple.preview": {
		canonicalKey: "com.apple.preview",
		hint:         "Preview (com.apple.preview): floating panels such as Adjust Color appear in NEW_FLOATING_PANEL or list_windows; observe via ui.window(pid, panelWid).observe(), read each AXSlider [range=min..max], and set a numeric string in range via panelView.setValue(idx, value) or click action 'increment'/'decrement', then save on the document window.",
	},
	"com.apple.calculator": {
		canonicalKey: "com.apple.calculator",
		hint:         "Calculator (com.apple.calculator): batch multi-key clicks in one call via await v.clickMany([['AXButton', '1'], ...]) instead of a per-click loop; read the final display value from the trailing observation.",
	},
	"com.apple.textedit": {
		canonicalKey: "com.apple.textedit",
		hint:         "TextEdit (com.apple.textedit): batch new-doc/edit/save in one script using v.press('cmd+n'), v.press('cmd+shift+t'), v.paste(text) (fast multi-line paste), and 1-call await app.saveSheet(path, {openShortcut:['cmd','s']}); use v.press('cmd+option+f') to open Find & Replace directly, and ui.window(pid, wid).observe() to target a specific open window.",
	},
}

var windowsAppHints = map[string]appHintEntry{
	"explorer.exe": {
		canonicalKey: "explorer.exe",
		hint:         "File Explorer (explorer.exe): drive controls inside the main HWND via UIA roles/indices; for Save As or Open (#32770) dialogs prefer await app.saveSheet(targetPath) or locate separate top-level HWNDs with ui.computer.list_windows({}).",
	},
	"calculatorapp.exe": {
		canonicalKey: "calculatorapp.exe",
		hint:         "Calculator (calculatorapp.exe): batch multi-key clicks in one call via await v.clickMany([['Button', '1'], ...]) rather than looping one click per call; read the final display from the returned view.",
	},
	"calc.exe": {
		canonicalKey: "calculatorapp.exe",
		hint:         "Calculator (calculatorapp.exe): batch multi-key clicks in one call via await v.clickMany([['Button', '1'], ...]) rather than looping one click per call; read the final display from the returned view.",
	},
	"microsoft.windowscalculator_8wekyb3d8bbwe!app": {
		canonicalKey: "calculatorapp.exe",
		hint:         "Calculator (calculatorapp.exe): batch multi-key clicks in one call via await v.clickMany([['Button', '1'], ...]) rather than looping one click per call; read the final display from the returned view.",
	},
	"notepad.exe": {
		canonicalKey: "notepad.exe",
		hint:         "Notepad (notepad.exe): address the Document/Edit control by index or paste multi-line text via v.paste(text); for Save As dialogs prefer 1-call await app.saveSheet(targetPath).",
	},
	"microsoft.windowsnotepad_8wekyb3d8bbwe!app": {
		canonicalKey: "notepad.exe",
		hint:         "Notepad (notepad.exe): address the Document/Edit control by index or paste multi-line text via v.paste(text); for Save As dialogs prefer 1-call await app.saveSheet(targetPath).",
	},
}

var linuxAppHints = map[string]appHintEntry{
	"gedit": {
		canonicalKey: "gtk-editor",
		hint:         "GTK Editor (gedit): in Open/Save dialogs batch [{tool:'set_value', element:pathEl, value:fullPath}, {tool:'click_element', element:confirmEl}] in one run_actions call; never re-enter the path with type_text/ctrl+a after a completed set_value.",
	},
	"org.gnome.texteditor": {
		canonicalKey: "gtk-editor",
		hint:         "GTK Editor (org.gnome.texteditor): in Open/Save dialogs batch [{tool:'set_value', element:pathEl, value:fullPath}, {tool:'click_element', element:confirmEl}] in one run_actions call; never re-enter the path with type_text/ctrl+a after a completed set_value.",
	},
	"mousepad": {
		canonicalKey: "gtk-editor",
		hint:         "GTK Editor (mousepad): in Open/Save dialogs batch [{tool:'set_value', element:pathEl, value:fullPath}, {tool:'click_element', element:confirmEl}] in one run_actions call; never re-enter the path with type_text/ctrl+a after a completed set_value.",
	},
	"xed": {
		canonicalKey: "gtk-editor",
		hint:         "GTK Editor (xed): in Open/Save dialogs batch [{tool:'set_value', element:pathEl, value:fullPath}, {tool:'click_element', element:confirmEl}] in one run_actions call; never re-enter the path with type_text/ctrl+a after a completed set_value.",
	},
	"pluma": {
		canonicalKey: "gtk-editor",
		hint:         "GTK Editor (pluma): in Open/Save dialogs batch [{tool:'set_value', element:pathEl, value:fullPath}, {tool:'click_element', element:confirmEl}] in one run_actions call; never re-enter the path with type_text/ctrl+a after a completed set_value.",
	},
	"gnome-calculator": {
		canonicalKey: "linux-calculator",
		hint:         "Calculator (gnome-calculator): batch key presses in one ui.computer.run_actions({actions:[{tool:'click_element', element:n}, ...]}) call and read the display = \"value\" from the trailing window state.",
	},
	"galculator": {
		canonicalKey: "linux-calculator",
		hint:         "Calculator (galculator): batch key presses in one ui.computer.run_actions({actions:[{tool:'click_element', element:n}, ...]}) call and read the display = \"value\" from the trailing window state.",
	},
	"kcalc": {
		canonicalKey: "linux-calculator",
		hint:         "Calculator (kcalc): batch key presses in one ui.computer.run_actions({actions:[{tool:'click_element', element:n}, ...]}) call and read the display = \"value\" from the trailing window state.",
	},
}

func normalizeCanonicalAppID(raw string) string {
	trimmed := strings.ToLower(strings.TrimSpace(raw))
	if trimmed == "" {
		return ""
	}
	if strings.ContainsAny(trimmed, `/\`) {
		slashNorm := strings.ReplaceAll(trimmed, `\`, "/")
		trimmed = path.Base(slashNorm)
	}
	return trimmed
}

func appHintTable(targetOS string) map[string]appHintEntry {
	switch targetOS {
	case "windows":
		return windowsAppHints
	case "linux":
		return linuxAppHints
	default:
		return darwinAppHints
	}
}

// lookupAppHint resolves a language-agnostic canonical app identifier
// (bundle_id on macOS, AppUserModelID or exe basename on Windows, WM_CLASS or
// binary basename on Linux) to its concise lazy hint. It never matches window
// titles or free-form prose.
func lookupAppHint(targetOS, canonicalID string) (canonicalKey string, hint string, ok bool) {
	norm := normalizeCanonicalAppID(canonicalID)
	if norm == "" {
		return "", "", false
	}
	entry, found := appHintTable(targetOS)[norm]
	if !found {
		return "", "", false
	}
	return entry.canonicalKey, entry.hint, true
}

func lookupAppHintByKey(targetOS, canonicalKey string) (string, bool) {
	if canonicalKey == "" {
		return "", false
	}
	for _, entry := range appHintTable(targetOS) {
		if entry.canonicalKey == canonicalKey {
			return entry.hint, true
		}
	}
	return "", false
}

func firstNonEmptyString(values ...string) string {
	for _, v := range values {
		if s := strings.TrimSpace(v); s != "" {
			return s
		}
	}
	return ""
}

// extractCanonicalAppID extracts a structured, language-agnostic application
// identifier from computer tool arguments, structured response metadata, or
// (on macOS) PID identity lookup. Window titles are never inspected.
func extractCanonicalAppID(
	ctx context.Context,
	targetOS string,
	callArgs json.RawMessage,
	result json.RawMessage,
	pidResolver func(context.Context, int) (string, string, bool),
) string {
	var args struct {
		BundleID   string  `json:"bundle_id"`
		AppID      string  `json:"app_id"`
		AUMID      string  `json:"aumid"`
		WMClass    string  `json:"wm_class"`
		Exe        string  `json:"exe"`
		Executable string  `json:"executable"`
		App        string  `json:"app"`
		PID        float64 `json:"pid"`
	}
	_ = json.Unmarshal(callArgs, &args)
	if id := firstNonEmptyString(args.BundleID, args.AppID, args.AUMID, args.WMClass, args.Exe, args.Executable); id != "" {
		return id
	}

	var resp struct {
		Structured struct {
			BundleID   string  `json:"bundle_id"`
			AppID      string  `json:"app_id"`
			AUMID      string  `json:"aumid"`
			WMClass    string  `json:"wm_class"`
			Exe        string  `json:"exe"`
			Executable string  `json:"executable"`
			PID        float64 `json:"pid"`
		} `json:"structuredContent"`
	}
	_ = json.Unmarshal(result, &resp)
	if id := firstNonEmptyString(
		resp.Structured.BundleID,
		resp.Structured.AppID,
		resp.Structured.AUMID,
		resp.Structured.WMClass,
		resp.Structured.Exe,
		resp.Structured.Executable,
	); id != "" {
		return id
	}

	// Only accept args.App if it is an exact canonical ID key (e.g.
	// com.apple.finder, explorer.exe, gedit), never a display title.
	if _, _, ok := lookupAppHint(targetOS, args.App); ok {
		return args.App
	}

	pid := int(args.PID)
	if pid <= 0 {
		pid = int(resp.Structured.PID)
	}
	if targetOS == "darwin" && pid > 0 && pidResolver != nil {
		if bundleID, _, ok := pidResolver(ctx, pid); ok && strings.TrimSpace(bundleID) != "" {
			return bundleID
		}
	}
	return ""
}
