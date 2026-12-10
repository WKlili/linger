package integration_test

import (
	"encoding/json"
	"slices"
	"testing"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentruntimestate"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

func TestSQLVisibilityClassificationAndOpenPromotion(t *testing.T) {
	allowParallelIntegrationTest(t)
	env := newRuntimeStateTestEnv(t)
	ctx := t.Context()
	queries := store.New(env.pool)

	cases := []struct {
		name       string
		payload    string
		inbox      string
		sourceKind string
		wantKind   string
	}{
		{
			name:       "taskmeta callback",
			payload:    `{"sourceInboxIds":["taskmeta:task_42"]}`,
			inbox:      "taskmeta:task_42",
			sourceKind: "inbox",
			wantKind:   "background_callback",
		},
		{
			name:       "mixed proactive and fired routine prefers proactive",
			payload:    `{"acceptedNotification":{"inboxId":"room:r1","messages":[{"messageKind":"agent_runtime","firedRoutine":true,"humanWaiting":false},{"messageKind":"agent_runtime","humanWaiting":false}]}}`,
			inbox:      "room:r1",
			sourceKind: "inbox",
			wantKind:   "background_proactive",
		},
		{
			name:       "routine only",
			payload:    `{"acceptedNotification":{"inboxId":"room:r1","messages":[{"messageKind":"agent_runtime","firedRoutine":true,"humanWaiting":false}]}}`,
			inbox:      "room:r1",
			sourceKind: "inbox",
			wantKind:   "background_routine",
		},
		{
			name:       "conversation in notification",
			payload:    `{"acceptedNotification":{"inboxId":"room:r1","messages":[{"messageKind":"agent_runtime","firedRoutine":true},{"messageKind":"conversation"}]}}`,
			inbox:      "room:r1",
			sourceKind: "inbox",
			wantKind:   "starting",
		},
		{
			name:       "empty-source trusted turn without key classifies as background_check",
			payload:    `{"messageId":"check-1","body":"Check tasks"}`,
			inbox:      "",
			sourceKind: "trusted_turn",
			wantKind:   "background_check",
		},
		{
			name:       "explicit visibilityKind override",
			payload:    `{"visibilityKind":"background_check"}`,
			inbox:      "",
			sourceKind: "trusted_turn",
			wantKind:   "background_check",
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			var got string
			if err := env.pool.QueryRow(ctx,
				`SELECT public.agent_runtime_input_visibility_kind($1::jsonb, $2::text, $3::text)`,
				tc.payload, tc.inbox, tc.sourceKind,
			).Scan(&got); err != nil {
				t.Fatalf("classify %s: %v", tc.name, err)
			}
			if got != tc.wantKind {
				t.Fatalf("got %q, want %q", got, tc.wantKind)
			}
		})
	}

	var accountID string
	if err := env.pool.QueryRow(ctx, `SELECT account_id FROM actors WHERE id='actor_acme_alice'`).Scan(&accountID); err != nil {
		t.Fatal(err)
	}

	const msgID = "message_visibility_starting"
	insertRuntimeStatusMessageFixture(t, env.pool, testRuntimeInboxRoom, msgID, "hello")
	payload, err := json.Marshal(map[string]any{
		"messageId":      "input-visibility-starting",
		"body":           "hello",
		"sourceInboxIds": []string{"room:" + testRuntimeInboxRoom},
	})
	if err != nil {
		t.Fatal(err)
	}
	submitted, err := env.service.SubmitTrustedTurn(ctx, agentruntimestate.SubmitTrustedTurnInput{
		ContextKey: env.contextKey,
		Epoch:      env.epoch,
		Inputs: []agentruntimestate.RuntimeInput{{
			InputID:         "input-visibility-starting",
			Payload:         payload,
			SourceKind:      "trusted_turn",
			SourceInboxID:   "room:" + testRuntimeInboxRoom,
			SourceMessageID: msgID,
		}},
	})
	if err != nil {
		t.Fatal(err)
	}
	resolved, err := queries.ResolveAgentRuntimeInputsVisibility(ctx, store.ResolveAgentRuntimeInputsVisibilityParams{
		ContextKey: env.contextKey,
		InputIds:   []string{"input-visibility-starting"},
	})
	if err != nil {
		t.Fatal(err)
	}
	if resolved.VisibilityKind != "starting" || resolved.VisibilityTitle != "" {
		t.Fatalf("resolved queued visibility = %+v, want starting", resolved)
	}

	resolvedRoom, err := queries.ResolveAgentRuntimeMetaStatusRoom(ctx, store.ResolveAgentRuntimeMetaStatusRoomParams{
		ContextKey: env.contextKey,
		InboxID:    "room:" + testRuntimeInboxRoom,
	})
	if err != nil || resolvedRoom != testRuntimeInboxRoom {
		t.Fatalf("ResolveAgentRuntimeMetaStatusRoom = (%q, %v), want %q", resolvedRoom, err, testRuntimeInboxRoom)
	}

	if _, err := env.service.ClaimLocalRun(ctx, agentruntimestate.ClaimLocalRunInput{
		ClaimID: "claim-visibility-starting", ContextKey: env.contextKey, Epoch: env.epoch,
	}); err != nil {
		t.Fatal(err)
	}
	opened, err := env.service.OpenRuntimeStatus(ctx, agentruntimestate.OpenStatusInput{
		ContextKey: env.contextKey, Epoch: env.epoch,
		LocalRunID: submitted.RunID, InitialSourceIDs: []string{"room:" + testRuntimeInboxRoom},
	})
	if err != nil || !opened.Opened {
		t.Fatalf("OpenRuntimeStatus = (%+v, %v), want opened", opened, err)
	}
	statuses, err := queries.ListVisibleRoomRunStatusesForAccount(ctx, store.ListVisibleRoomRunStatusesForAccountParams{
		AccountID: accountID, RoomID: testRuntimeInboxRoom,
	})
	if err != nil || len(statuses) != 1 || statuses[0].VisibilityKind != "starting" {
		t.Fatalf("after open: statuses=%+v err=%v, want starting", statuses, err)
	}

	workingEvent := json.RawMessage(`{"type":"status.changed","status":"working"}`)
	if _, err := env.service.OfferRuntimePresentationEvents(ctx, agentruntimestate.OfferPresentationEventsInput{
		LocalRunID: submitted.RunID,
		Events:     []agentruntimestate.OfferedPresentationEvent{{CommandID: "cmd-visibility-working", Event: workingEvent}},
	}); err != nil {
		t.Fatal(err)
	}
	statuses, err = queries.ListVisibleRoomRunStatusesForAccount(ctx, store.ListVisibleRoomRunStatusesForAccountParams{
		AccountID: accountID, RoomID: testRuntimeInboxRoom,
	})
	if err != nil || len(statuses) != 1 || statuses[0].VisibilityKind != "foreground" {
		t.Fatalf("after working: statuses=%+v err=%v, want foreground", statuses, err)
	}
}

func TestRunStatusSourceMessageIDs(t *testing.T) {
	allowParallelIntegrationTest(t)
	env := newRuntimeStateTestEnv(t)
	ctx := t.Context()
	const roomID = "room_status_sources"
	insertRuntimeRoomMembership(t, env.pool, roomID)
	env = useRuntimeRoomContext(t, env, roomID)
	primary := createAgentMentionRequest(t, env.pool, roomID, "actor_acme_alice")
	submitted := acceptPresentationInboxMessage(t, env, roomID, primary)
	var accountID string
	if err := env.pool.QueryRow(ctx, `SELECT account_id FROM actors WHERE id='actor_acme_alice'`).Scan(&accountID); err != nil {
		t.Fatal(err)
	}
	queries := store.New(env.pool)
	check := func(want ...string) {
		t.Helper()
		slices.Sort(want)
		statuses, err := queries.ListVisibleRoomRunStatusesForAccount(ctx, store.ListVisibleRoomRunStatusesForAccountParams{AccountID: accountID, RoomID: roomID})
		if err != nil || len(statuses) != 1 || !slices.Equal(statuses[0].SourceMessageIds, want) {
			t.Fatalf("visible sources: %+v err=%v want=%v", statuses, err, want)
		}
		runs, err := queries.ListRuntimePresentationRunsForAccountByRoom(ctx, store.ListRuntimePresentationRunsForAccountByRoomParams{AccountID: accountID, RoomID: roomID, RunID: submitted.RunID})
		if err != nil || len(runs) != 1 || !slices.Equal(runs[0].SourceMessageIds, want) {
			t.Fatalf("presentation sources: %+v err=%v want=%v", runs, err, want)
		}
	}
	check(primary)
	if _, err := env.pool.Exec(ctx, `UPDATE agent_runtime_inputs SET source_message_id=NULL,
        payload=jsonb_set(payload,'{invocationMessageIds}',jsonb_build_array($3::text,$3::text,'missing'))
        WHERE context_key=$1 AND input_id=$2`, env.contextKey, submitted.InputID, primary); err != nil {
		t.Fatal(err)
	}
	check(primary)
	if _, err := env.pool.Exec(ctx, `UPDATE agent_runtime_inputs SET source_message_id=$3,
        payload=jsonb_set(payload,'{invocationMessageIds}','{}'::jsonb)
        WHERE context_key=$1 AND input_id=$2`, env.contextKey, submitted.InputID, primary); err != nil {
		t.Fatal(err)
	}
	check(primary)
}
