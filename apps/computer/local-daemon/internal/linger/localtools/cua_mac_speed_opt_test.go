package localtools

import (
	"context"
	"encoding/json"
	"runtime"
	"strings"
	"testing"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/mcpproxy"
)

func TestSheetHostStateTrackingAndPauseInvalidation(t *testing.T) {
	s := &cuaSession{}
	if s.isSheetHost(float64(100), float64(200)) {
		t.Fatal("expected inactive sheet host initially")
	}
	s.markSheetHost(float64(100), float64(200))
	if !s.isSheetHost(float64(100), float64(200)) {
		t.Fatal("expected sheet host active after markSheetHost")
	}
	if s.isSheetHost(float64(101), float64(200)) {
		t.Fatal("expected pid mismatch to not match sheet host")
	}
	s.clearSheetHost(float64(200))
	if s.isSheetHost(float64(100), float64(200)) {
		t.Fatal("expected sheet host cleared after clearSheetHost")
	}
	s.markSheetHost(float64(100), float64(200))
	s.invalidateSnapshotsAfterPause()
	if s.isSheetHost(float64(100), float64(200)) {
		t.Fatal("expected sheet host cleared on pause invalidation")
	}
}

func TestVerifySetValueReadbackAcceptsMultilineTextArea(t *testing.T) {
	s := &cuaSession{}
	written := "WINDOW_B_INITIAL\nWINDOW_B_UPDATED_OK\n"
	part, err := json.Marshal(map[string]string{
		"type": "text",
		"text": "window_id=16101 pid=68036 elements=5 snapshot_id=s01\n- [0] AXWindow \"WindowB.txt\"\n  - [1] AXTextArea = \"WINDOW_B_INITIAL\nWINDOW_B_UPDATED_OK\n\" [id=First Text View]",
	})
	if err != nil {
		t.Fatalf("marshal part: %v", err)
	}
	check := setValueCheck{
		active:  true,
		role:    "AXTextArea",
		index:   1,
		written: written,
	}
	if note := s.verifySetValueReadback(check, float64(68036), float64(16101), []json.RawMessage{part}, false); note != "" {
		t.Fatalf("expected multiline AXTextArea readback to match without warning, got %q", note)
	}
}

func TestHelpWithArgsSupportsAppTopic(t *testing.T) {
	u := &uiExecution{
		endpoints: map[string]mcpproxy.ToolEndpoint{
			"computer": {},
		},
	}
	raw, err := u.helpWithArgs(context.Background(), "app", nil)
	if err != nil {
		t.Fatalf("helpWithArgs(%q) returned unexpected error: %v", "app", err)
	}
	text := string(raw)
	if !strings.Contains(text, "app.saveSheet") || !strings.Contains(text, "v.clickMany") {
		t.Fatalf("helpWithArgs(%q) missing expected methods: %s", "app", text)
	}
	if _, err := u.helpWithArgs(context.Background(), "window", nil); err == nil {
		t.Fatalf("expected helpWithArgs(%q) to fail as invalid topic", "window")
	}
	noComputer := &uiExecution{}
	if _, err := noComputer.helpWithArgs(context.Background(), "app", nil); err == nil {
		t.Fatalf("expected helpWithArgs(%q) to fail when computer endpoint is absent", "app")
	}
}

func TestSwiftPasteboardRoundTripOnDarwin(t *testing.T) {
	if runtime.GOOS != "darwin" {
		t.Skip("darwin only")
	}
	count, err := queryMacPasteboardChangeCount(context.Background())
	if err != nil {
		t.Fatalf("queryMacPasteboardChangeCount: %v", err)
	}
	if count < 0 {
		t.Fatalf("unexpected negative pasteboard changeCount: %d", count)
	}
}
