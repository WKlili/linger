package localtools

import (
	"context"
	"encoding/json"
	"strings"
	"testing"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/computerconfig"
)

func TestAppHintsSizeBudgetAndCanonicalMatching(t *testing.T) {
	t.Parallel()
	for osName, table := range map[string]map[string]appHintEntry{
		"darwin":  darwinAppHints,
		"windows": windowsAppHints,
		"linux":   linuxAppHints,
	} {
		for id, entry := range table {
			if len(entry.hint) == 0 || len(entry.hint) > maxAppHintBytes {
				t.Fatalf("%s hint %q length = %d, want 1..%d", osName, id, len(entry.hint), maxAppHintBytes)
			}
			if entry.canonicalKey == "" {
				t.Fatalf("%s hint %q has empty canonicalKey", osName, id)
			}
		}
	}

	// Canonical IDs match regardless of case or path prefix.
	for _, tc := range []struct {
		os   string
		id   string
		want string
	}{
		{"darwin", "com.apple.Finder", "com.apple.finder"},
		{"darwin", "com.apple.Preview", "com.apple.preview"},
		{"windows", `C:\Windows\explorer.exe`, "explorer.exe"},
		{"windows", "Microsoft.WindowsCalculator_8wekyb3d8bbwe!App", "calculatorapp.exe"},
		{"linux", "/usr/bin/gedit", "gtk-editor"},
		{"linux", "org.gnome.TextEditor", "gtk-editor"},
	} {
		key, hint, ok := lookupAppHint(tc.os, tc.id)
		if !ok || key != tc.want || hint == "" {
			t.Fatalf("lookupAppHint(%q, %q) = (%q, %q, %v), want key %q", tc.os, tc.id, key, hint, ok, tc.want)
		}
	}

	// Natural-language window titles must NEVER trigger app hints.
	for _, tc := range []struct {
		os    string
		title string
	}{
		{"darwin", "Finder"},
		{"darwin", "Preview - report.pdf"},
		{"darwin", "Untitled - TextEdit"},
		{"windows", "File Explorer"},
		{"windows", "Calculator"},
		{"linux", "Text Editor"},
	} {
		if key, _, ok := lookupAppHint(tc.os, tc.title); ok {
			t.Fatalf("lookupAppHint(%q, %q) unexpectedly matched title as %q", tc.os, tc.title, key)
		}
	}
}

func TestUIExecutionAppHintsInjectOnceAndReEmitOnGuideReload(t *testing.T) {
	t.Parallel()
	f := computerconfig.DefaultUIFeatures()
	u := &uiExecution{
		features: f,
		goos:     "darwin",
		appHintPIDLookup: func(_ context.Context, pid int) (string, string, bool) {
			if pid == 4242 {
				return "com.apple.finder", "Finder", true
			}
			return "", "", false
		},
	}

	// First touch emits Finder hint once.
	u.observeAppHint(context.Background(), json.RawMessage(`{"pid":4242,"window_id":10}`), nil)
	if len(u.pendingAppHints) != 1 || !strings.Contains(u.pendingAppHints[0], "com.apple.finder") {
		t.Fatalf("first pendingAppHints = %v, want 1 Finder hint", u.pendingAppHints)
	}

	// Second touch of same canonical app does not duplicate.
	u.pendingAppHints = nil
	u.observeAppHint(context.Background(), json.RawMessage(`{"pid":4242,"window_id":11}`), nil)
	if len(u.pendingAppHints) != 0 {
		t.Fatalf("second pendingAppHints = %v, want empty", u.pendingAppHints)
	}

	// Calling ui.help('guide') clears injected map and re-emits active app hint.
	rawGuide, err := u.helpWithArgs(context.Background(), "guide", nil)
	if err != nil {
		t.Fatalf("help('guide') error: %v", err)
	}
	var guide map[string]any
	if err := json.Unmarshal(rawGuide, &guide); err != nil {
		t.Fatalf("unmarshal guide: %v", err)
	}
	hint, _ := guide["app_hint"].(string)
	if !strings.Contains(hint, "com.apple.finder") {
		t.Fatalf("guide app_hint = %q, want Finder hint re-emitted", hint)
	}

	// Playbook V2 trims app-specific Finder/Preview prose when app_hints=true.
	withHints := buildUIPlaybookV2("darwin", true, true, computerconfig.DefaultUIFeatures())
	withoutHints := buildUIPlaybookV2("darwin", true, true, computerconfig.ParseUIFeatures("-app_hints"))
	if strings.Contains(withHints, "AXSlider") {
		t.Fatalf("macOS playbook with app_hints=true should migrate Preview AXSlider rule out, got: %s", withHints)
	}
	if !strings.Contains(withoutHints, "AXSlider") {
		t.Fatalf("macOS playbook with app_hints=false should keep Preview AXSlider rule, got: %s", withoutHints)
	}

	// Feature flag rollback (-app_hints) disables lazy injection completely.
	fOff := computerconfig.DefaultUIFeatures()
	fOff.AppHints = false
	uOff := &uiExecution{
		features: fOff,
		goos:     "darwin",
		appHintPIDLookup: func(_ context.Context, _ int) (string, string, bool) {
			return "com.apple.finder", "Finder", true
		},
	}
	uOff.observeAppHint(context.Background(), json.RawMessage(`{"pid":4242}`), nil)
	if len(uOff.pendingAppHints) != 0 {
		t.Fatalf("disabled app_hints should not emit hints, got %v", uOff.pendingAppHints)
	}
}
