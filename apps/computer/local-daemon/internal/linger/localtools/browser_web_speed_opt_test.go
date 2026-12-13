package localtools

import (
	"encoding/json"
	"strings"
	"testing"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/computerconfig"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/mcpproxy"
)

func TestPlaybookForCallSurfaceScopedLazyInjection(t *testing.T) {
	u := &uiExecution{
		endpoints: map[string]mcpproxy.ToolEndpoint{
			"browser":  {},
			"computer": {},
		},
		features: computerconfig.UIFeatures{GuideV2: true, AppHints: true},
	}

	// Browser-only first call injects Core + Browser and omits desktop prose.
	first := u.playbookForCall([]uiDispatchReceipt{{Server: "browser", Method: "browser_navigate"}})
	if !strings.Contains(first, "Browser surface") || !strings.Contains(first, "{observe: false}") {
		t.Fatalf("expected browser surface + observe:false guidance, got:\n%s", first)
	}
	if strings.Contains(first, "desktop surface") {
		t.Fatalf("browser-only first call should omit desktop surface prose, got:\n%s", first)
	}

	// Repeated browser call injects nothing.
	second := u.playbookForCall([]uiDispatchReceipt{{Server: "browser", Method: "browser_click"}})
	if second != "" {
		t.Fatalf("expected empty guide on second browser call, got:\n%s", second)
	}

	// First call crossing into desktop lazily injects only the desktop surface section.
	third := u.playbookForCall([]uiDispatchReceipt{{Server: "computer", Method: "get_window_state"}})
	if !strings.Contains(third, "desktop surface") {
		t.Fatalf("expected lazy desktop surface section when crossing surfaces, got:\n%s", third)
	}
	if strings.Contains(third, "Browser surface") {
		t.Fatalf("lazy desktop section should not repeat Browser surface, got:\n%s", third)
	}

	// Subsequent calls inject nothing further.
	if fourth := u.playbookForCall([]uiDispatchReceipt{{Server: "computer", Method: "click"}}); fourth != "" {
		t.Fatalf("expected empty guide once both surfaces injected, got:\n%s", fourth)
	}
}

func TestInlineSnapshotStripsConsoleEventsFooter(t *testing.T) {
	raw, _ := json.Marshal(map[string]any{
		"content": []map[string]string{{
			"type": "text",
			"text": "### Page\n- Page URL: http://127.0.0.1:48173/lookup\n### Snapshot\n```yaml\n- paragraph [ref=e3]: Delivery reference 7BC936\n```\n### Events\n- New console entries: ../../../../../var/folders/tmp/console-2026-12-12.log#L1",
		}},
	})
	cleaned := string(inlineSnapshot(raw, "/tmp", "/tmp"))
	if strings.Contains(cleaned, "New console entries:") || strings.Contains(cleaned, "### Events") {
		t.Fatalf("expected verbose console events footer stripped, got: %s", cleaned)
	}
	if !strings.Contains(cleaned, "Delivery reference 7BC936") {
		t.Fatalf("expected snapshot body preserved, got: %s", cleaned)
	}
}

func TestEnrichFileUploadPathHint(t *testing.T) {
	raw, _ := json.Marshal(map[string]any{
		"isError": true,
		"content": []map[string]string{{
			"type": "text",
			"text": "Error: File access denied: /Users/test/Downloads/resume.pdf is outside allowed roots",
		}},
	})
	enriched := string(enrichFileUploadPathHint(raw, "/tmp/ws-123"))
	if !strings.Contains(enriched, "/tmp/ws-123") || !strings.Contains(enriched, "only accepts files inside the current workspace") {
		t.Fatalf("expected actionable workspace hint appended, got: %s", enriched)
	}
}
