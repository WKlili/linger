package voice

import (
	"encoding/json"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgtype"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

func TestSanitizeVoiceLiveToolOperationOnlyPublishesSummaryFields(t *testing.T) {
	now := time.Date(2026, 12, 10, 12, 0, 0, 0, time.UTC)
	op := sanitizeVoiceLiveToolOperation(store.ListVoiceLiveTurnToolCallsRow{
		CallID:    "call_1",
		TurnID:    "lt_1",
		Name:      "record_page_read",
		State:     "completed",
		Arguments: `{"target":"main","authorization":"Bearer secret-token","page":"private full DOM body","api_key":"sk-123"}`,
		Output:    `{"status":"ok","body":"sensitive email contents","nested":{"access_token":"tok-999","count":2}}`,
		CreatedAt: pgtype.Timestamptz{Time: now, Valid: true},
	})
	data, err := json.Marshal(op)
	if err != nil {
		t.Fatal(err)
	}
	var fields map[string]any
	if err := json.Unmarshal(data, &fields); err != nil {
		t.Fatal(err)
	}
	if len(fields) != 7 || fields["call_id"] != "call_1" || fields["turn_id"] != "lt_1" ||
		fields["tool_name"] != "read_page" || fields["state"] != "completed" ||
		fields["summary"] != "read_page · ok" || fields["status"] != "ok" || fields["created_at"] != now.Format(time.RFC3339) {
		t.Fatalf("unexpected public operation: %s", data)
	}
}
