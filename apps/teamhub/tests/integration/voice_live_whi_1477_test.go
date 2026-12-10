package integration_test

import (
	"bytes"
	"encoding/json"
	"net/http"
	"strconv"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentcredential"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentruntimestate"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
	teamhubinternal "github.com/simplexai-labs/linger/contracts-go/teamhubinternal"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

func TestVoiceLiveWHI1478FallbackFenceAndTaskWorkRoomIsolation(t *testing.T) {
	allowParallelIntegrationTest(t)
	env, alice, roomID, sessionID := newVoiceLiveRoom(t)
	call := liveToolCaller(t, env, sessionID)

	// 1. A turn whose backend tool was already admitted BEFORE Human speech
	// commits MUST stay live-owned even if the browser sends fallback=true.
	_ = call("lt_tool_first", "call_tool_first", "list_tasks", map[string]any{"scope": "my_requests"})
	status, _, body := env.request(alice, http.MethodPost, "/v0/rooms/"+roomID+"/messages", map[string]any{
		"raw_message": "@official check tasks",
		"segments": []map[string]any{
			{"type": "reference", "content": "@official", "target": "actor_acme_official", "target_type": "agent"},
			{"type": "text", "content": " check tasks"},
		},
		"voice_live_turn": map[string]any{
			"voice_session_id": sessionID,
			"turn_id":          "lt_tool_first",
			"fallback":         true,
		},
	}, "whi1478-tool-first")
	if status != http.StatusCreated {
		t.Fatalf("post tool-first fallback=%d %s", status, body)
	}
	var toolFirstMsg httpapi.Message
	decode(t, body, &toolFirstMsg)
	if countRows(t, env, `SELECT count(*) FROM voice_live_turns WHERE voice_session_id=$1 AND turn_id='lt_tool_first' AND ownership='live'`, sessionID) != 1 {
		t.Fatal("turn with prior live tool call must remain ownership='live'")
	}
	if countRows(t, env, `SELECT count(*) FROM room_agent_message_cancellations WHERE message_id=$1 AND agent_actor_id='actor_acme_official'`, toolFirstMsg.Id) != 1 {
		t.Fatal("live-owned fallback turn must suppress Room Agent wake to prevent double execution")
	}

	// 2. A genuinely unanswered turn posted with fallback=true claims
	// room_fallback ownership (waking Room Agents) and fences any late tool call.
	status, _, body = env.request(alice, http.MethodPost, "/v0/rooms/"+roomID+"/messages", map[string]any{
		"raw_message": "@official handle fallback",
		"segments": []map[string]any{
			{"type": "reference", "content": "@official", "target": "actor_acme_official", "target_type": "agent"},
			{"type": "text", "content": " handle fallback"},
		},
		"voice_live_turn": map[string]any{
			"voice_session_id": sessionID,
			"turn_id":          "lt_true_fallback",
			"fallback":         true,
		},
	}, "whi1478-true-fallback")
	if status != http.StatusCreated {
		t.Fatalf("post unanswered fallback=%d %s", status, body)
	}
	var fallbackMsg httpapi.Message
	decode(t, body, &fallbackMsg)
	if countRows(t, env, `SELECT count(*) FROM voice_live_turns WHERE voice_session_id=$1 AND turn_id='lt_true_fallback' AND ownership='room_fallback'`, sessionID) != 1 {
		t.Fatal("unanswered fallback turn must record ownership='room_fallback'")
	}
	if countRows(t, env, `SELECT count(*) FROM room_agent_message_cancellations WHERE message_id=$1 AND agent_actor_id='actor_acme_official'`, fallbackMsg.Id) != 0 {
		t.Fatal("room_fallback turn must wake Room Agents")
	}
	lateTool := call("lt_true_fallback", "call_late_after_fallback", "list_tasks", map[string]any{"scope": "my_requests"})
	if lateTool["status"] != "turn_handed_off" {
		t.Fatalf("late tool after room_fallback=%v, want status=turn_handed_off", lateTool)
	}
	if countRows(t, env, `SELECT count(*) FROM voice_live_tool_calls WHERE voice_session_id=$1 AND call_id='call_late_after_fallback'`, sessionID) != 0 {
		t.Fatal("late tool call after room_fallback must not be admitted")
	}

	// 3. A Live-owned turn posted inside a running Task Work Room must NOT
	// promote into Task steer (input_revision remains unchanged).
	suffix := "whi1478-" + strconv.FormatInt(time.Now().UnixNano(), 36)
	createdTask := createManagedTaskFixture(t, env, roomID, suffix)
	createTaskWorkRoomLink(t, env, createdTask.ID, roomID)
	claimed := claimTaskWorker(t, env, "worker-"+suffix)
	initialEffect := taskEffectByOperation(t, claimed, "submit_agent_turn", "pending")
	_ = transitionTaskWorker(
		t, env, claimed, claimed.Lease.WorkerID, claimed.Lease.LeaseToken,
		claimed.Lease.LeaseGeneration, "begin_effect_dispatch",
		map[string]any{"effect_id": initialEffect.ID},
	)
	beforeRevision := countRows(t, env, `SELECT count(*) FROM task_input_revisions WHERE task_id=$1`, createdTask.ID)
	status, _, body = env.request(alice, http.MethodPost, "/v0/rooms/"+roomID+"/messages", map[string]any{
		"raw_message": "Quick spoken side question",
		"segments":    []map[string]any{{"type": "text", "content": "Quick spoken side question"}},
		"voice_live_turn": map[string]any{
			"voice_session_id": sessionID,
			"turn_id":          "lt_task_work_room_live",
		},
	}, "whi1478-task-room-live")
	if status != http.StatusCreated {
		t.Fatalf("post live turn in task room=%d %s", status, body)
	}
	afterRevision := countRows(t, env, `SELECT count(*) FROM task_input_revisions WHERE task_id=$1`, createdTask.ID)
	if afterRevision != beforeRevision {
		t.Fatalf("Live-owned turn promoted Task steer: input_revisions %d -> %d", beforeRevision, afterRevision)
	}
}

func TestVoiceLiveWHI1479TakeoverCancelsMetaRunAndVoiceRepliesNeverAckUnrelatedRun(t *testing.T) {
	allowParallelIntegrationTest(t)
	stopping := &runStoppingAgentManagement{recordingAgentManagement: &recordingAgentManagement{}}
	env, alice, roomID, initialSessionID := newVoiceLiveRoomWith(t, []appOption{withAgentManagement(stopping)})
	// Close the initial Live session so we can start and claim a Meta Run before opening a new Live session.
	if status, _, body := env.request(alice, http.MethodDelete, "/v0/voice-sessions/"+initialSessionID, nil, "close-initial-1479"); status != http.StatusOK {
		t.Fatalf("close initial session=%d %s", status, body)
	}

	runtimeService := agentruntimestate.New(env.pool)
	epoch := "epoch-whi-1479"
	if _, err := runtimeService.StartEpoch(t.Context(), epoch); err != nil {
		t.Fatal(err)
	}
	contextKey := `["meta","` + acmeOfficialAgentManagementID + `","room","` + roomID + `"]`
	if _, err := env.pool.Exec(t.Context(), `
INSERT INTO agent_execution_contexts(
	context_key, tenant_id, agent_actor_id, agent_management_id, context_kind,
	room_id, room_kind, membership_epoch_id, target_residency
)
SELECT $1, $2, membership.actor_id, $3, 'meta',
	membership.room_id, 'collaboration', membership.membership_epoch_id, 'active'
FROM active_room_members membership
WHERE membership.room_id = $4 AND membership.actor_id = 'actor_acme_official'
ON CONFLICT (context_key) DO NOTHING`, contextKey, acmeTenant, acmeOfficialAgentManagementID, roomID); err != nil {
		t.Fatalf("ensure meta context: %v", err)
	}
	if err := env.pool.QueryRow(t.Context(), `SELECT context_key FROM agent_execution_contexts WHERE room_id=$1 AND agent_actor_id='actor_acme_official' AND context_kind='meta' LIMIT 1`, roomID).Scan(&contextKey); err != nil {
		t.Fatalf("load meta context: %v", err)
	}
	submitted, err := runtimeService.SubmitTrustedTurn(t.Context(), agentruntimestate.SubmitTrustedTurnInput{
		ContextKey: contextKey,
		Epoch:      epoch,
		Inputs:     []agentruntimestate.RuntimeInput{runtimeInput("input-1479", "trusted_turn", "room:"+roomID, "work on task")},
	})
	if err != nil {
		t.Fatal(err)
	}
	claimed, err := runtimeService.ClaimLocalRun(t.Context(), agentruntimestate.ClaimLocalRunInput{
		ClaimID:    "claim-1479",
		ContextKey: contextKey,
		Epoch:      epoch,
	})
	if err != nil || claimed.Run == nil {
		t.Fatalf("claim Meta Run=%+v err=%v", claimed, err)
	}
	runningRunID := submitted.RunID

	// Opening chat_live must actively dispatch CancelRun to the execution owner.
	status, _, body := env.request(alice, http.MethodPost, "/v0/rooms/"+roomID+"/voice-sessions", map[string]any{"purpose": "chat_live"}, "whi1479-takeover")
	if status != http.StatusCreated {
		t.Fatalf("open chat_live=%d %s", status, body)
	}
	var session httpapi.VoiceSession
	decode(t, body, &session)

	stopping.mu.Lock()
	var canceledTarget bool
	for _, cmd := range stopping.stopped {
		if cmd.RunID == runningRunID {
			canceledTarget = true
			break
		}
	}
	stopping.mu.Unlock()
	if !canceledTarget {
		t.Fatalf("expected active CancelRun for running Meta Run %s, got %+v", runningRunID, stopping.stopped)
	}

	// Part B: A Voice Live reply persisted while a Meta Run exists must NOT
	// satisfy GetAgentLocalRunReplyDelivered or ListAgentLocalRunReplyInboxes.
	status, _, body = env.request(alice, http.MethodPost, "/v0/rooms/"+roomID+"/messages", map[string]any{
		"raw_message": "Quick spoken check",
		"segments":    []map[string]any{{"type": "text", "content": "Quick spoken check"}},
		"voice_live_turn": map[string]any{
			"voice_session_id": session.Id,
			"turn_id":          "lt_1479_voice",
		},
	}, "whi1479-voice-human")
	if status != http.StatusCreated {
		t.Fatalf("post voice human=%d %s", status, body)
	}
	voiceRuntimeCall(t, env, http.MethodPost, "/internal/v1/voice/live-replies", map[string]any{
		"voice_session_id": session.Id,
		"turn_id":          "lt_1479_voice",
		"event_id":         "voice-live:" + session.Id + ":lt_1479_voice:reply",
		"text":             "Spoken live answer.",
	}, http.StatusAccepted)

	queries := store.New(env.pool)
	delivered, err := queries.GetAgentLocalRunReplyDelivered(t.Context(), store.GetAgentLocalRunReplyDeliveredParams{
		ContextKey: contextKey,
		RunID:      runningRunID,
	})
	if err != nil {
		t.Fatal(err)
	}
	if delivered {
		t.Fatal("Voice Live spoken reply falsely marked unrelated Meta Run as delivered")
	}
	inboxes, err := queries.ListAgentLocalRunReplyInboxes(t.Context(), store.ListAgentLocalRunReplyInboxesParams{
		ContextKey: contextKey,
		RunID:      runningRunID,
	})
	if err != nil {
		t.Fatal(err)
	}
	if len(inboxes) != 0 {
		t.Fatalf("Voice Live spoken reply falsely satisfied reply inboxes=%v", inboxes)
	}

	// Legacy fallback: an ordinary unattributed Agent message (NOT in voice_live_replies)
	// still satisfies GetAgentLocalRunReplyDelivered.
	if _, err := env.pool.Exec(t.Context(), `
INSERT INTO messages(id, tenant_id, room_id, author_actor_id, message_kind, body, segments, created_at)
VALUES('msg_legacy_unattributed_1479', $1, $2, 'actor_acme_official', 'conversation', 'Ordinary reply', '[{"type":"text","content":"Ordinary reply"}]'::jsonb, clock_timestamp() + interval '1 second')`,
		acmeTenant, roomID); err != nil {
		t.Fatal(err)
	}
	delivered, err = queries.GetAgentLocalRunReplyDelivered(t.Context(), store.GetAgentLocalRunReplyDeliveredParams{
		ContextKey: contextKey,
		RunID:      runningRunID,
	})
	if err != nil || !delivered {
		t.Fatalf("legacy unattributed Agent message should still satisfy delivered, got delivered=%v err=%v", delivered, err)
	}

	// Part C: Live takeover in roomID must ALSO mark and dispatch CancelRun to a
	// running Meta Run in an associated Task home Room owned by voice_live_owns_context.
	if status, _, body = env.request(alice, http.MethodDelete, "/v0/voice-sessions/"+session.Id, nil, "whi1479-close-first"); status != http.StatusOK {
		t.Fatalf("close first live=%d %s", status, body)
	}
	homeRoomID := env.createRoom(alice, acmeTenant, "WHI-1479 Home Room", "whi1479-home-room")
	if code, memberBody := putRoomMember(t, env, alice, homeRoomID, "actor_acme_official", "member"); code != http.StatusOK {
		t.Fatalf("add AnotherMe to home room=%d %s", code, memberBody)
	}
	homeTask := createManagedTaskFixture(t, env, homeRoomID, "whi1479-home-task")
	if _, err := env.pool.Exec(t.Context(), `
INSERT INTO voice_live_tasks(work_item_id, room_id, owner_actor_id, ordinal, home_room_id, voice_session_id, goal, surface)
VALUES($1, $2, 'actor_acme_alice', 1, $3, $4, 'Prior task in home room', 'workspace')`,
		homeTask.ID, roomID, homeRoomID, session.Id); err != nil {
		t.Fatal(err)
	}
	homeContextKey := `["meta","` + acmeOfficialAgentManagementID + `","room","` + homeRoomID + `"]`
	if _, err := env.pool.Exec(t.Context(), `
INSERT INTO agent_execution_contexts(
	context_key, tenant_id, agent_actor_id, agent_management_id, context_kind,
	room_id, room_kind, membership_epoch_id, target_residency
)
SELECT $1, $2, membership.actor_id, $3, 'meta',
	membership.room_id, 'collaboration', membership.membership_epoch_id, 'active'
FROM active_room_members membership
WHERE membership.room_id = $4 AND membership.actor_id = 'actor_acme_official'
ON CONFLICT (context_key) DO NOTHING`, homeContextKey, acmeTenant, acmeOfficialAgentManagementID, homeRoomID); err != nil {
		t.Fatalf("ensure home meta context: %v", err)
	}
	homeSubmitted, err := runtimeService.SubmitTrustedTurn(t.Context(), agentruntimestate.SubmitTrustedTurnInput{
		ContextKey: homeContextKey,
		Epoch:      epoch,
		Inputs:     []agentruntimestate.RuntimeInput{runtimeInput("input-1479-home", "trusted_turn", "room:"+homeRoomID, "work in home room")},
	})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := runtimeService.ClaimLocalRun(t.Context(), agentruntimestate.ClaimLocalRunInput{
		ClaimID:    "claim-1479-home",
		ContextKey: homeContextKey,
		Epoch:      epoch,
	}); err != nil {
		t.Fatal(err)
	}
	if status, _, body = env.request(alice, http.MethodPost, "/v0/rooms/"+roomID+"/voice-sessions", map[string]any{"purpose": "chat_live"}, "whi1479-takeover-home"); status != http.StatusCreated {
		t.Fatalf("reopen chat_live=%d %s", status, body)
	}
	if countRows(t, env, `SELECT count(*) FROM agent_local_runs WHERE run_id=$1 AND cancellation_requested = TRUE`, homeSubmitted.RunID) != 1 {
		t.Fatalf("voice_live_transition did not mark associated home room Meta Run %s for cancellation", homeSubmitted.RunID)
	}
	stopping.mu.Lock()
	var canceledHome bool
	for _, cmd := range stopping.stopped {
		if cmd.RunID == homeSubmitted.RunID && cmd.RoomID == homeRoomID {
			canceledHome = true
			break
		}
	}
	stopping.mu.Unlock()
	if !canceledHome {
		t.Fatalf("expected active CancelRun for associated home room Meta Run %s, got %+v", homeSubmitted.RunID, stopping.stopped)
	}
}

func TestVoiceLiveWHI1480ActivityEndpointAndProvenanceHydration(t *testing.T) {
	allowParallelIntegrationTest(t)
	env, alice, roomID, sessionID := newVoiceLiveRoom(t)
	bob := seedPeerHuman(t, env)
	if code, body := putRoomMember(t, env, alice, roomID, "actor_acme_bob", "member"); code != http.StatusOK {
		t.Fatalf("add Bob=%d %s", code, body)
	}
	call := liveToolCaller(t, env, sessionID)

	status, _, body := env.request(alice, http.MethodPost, "/v0/rooms/"+roomID+"/messages", map[string]any{
		"raw_message": "Read this page and check tasks",
		"segments":    []map[string]any{{"type": "text", "content": "Read this page and check tasks"}},
		"voice_live_turn": map[string]any{
			"voice_session_id": sessionID,
			"turn_id":          "lt_act_1",
		},
	}, "whi1480-human")
	if status != http.StatusCreated {
		t.Fatalf("post human=%d %s", status, body)
	}
	var human httpapi.Message
	decode(t, body, &human)

	_ = call("lt_act_1", "call_tasks", "list_tasks", map[string]any{"scope": "room"})
	_ = call("lt_act_1", "call_page_read", "record_page_read", map[string]any{"target": "main", "page": "secret DOM content"})

	var receipt teamhubinternal.VoiceLiveReplyReceipt
	decode(t, voiceRuntimeCall(t, env, http.MethodPost, "/internal/v1/voice/live-replies", map[string]any{
		"voice_session_id": sessionID,
		"turn_id":          "lt_act_1",
		"event_id":         "voice-live:" + sessionID + ":lt_act_1:reply",
		"text":             "I checked your page and tasks.",
		"interrupted":      true,
		"played_ms":        900,
	}, http.StatusAccepted), &receipt)

	// Non-owner cannot inspect Alice's Voice Live turn activity.
	if status, _, _ := env.request(bob, http.MethodGet, "/v0/rooms/"+roomID+"/voice-live-activity?voice_session_id="+sessionID+"&turn_id=lt_act_1", nil, ""); status != http.StatusNotFound {
		t.Fatalf("non-owner voice-live-activity status=%d, want 404", status)
	}

	// Owner receives sanitized operations (including read_page normalized from record_page_read) and interruption metadata.
	status, _, body = env.request(alice, http.MethodGet, "/v0/rooms/"+roomID+"/voice-live-activity?voice_session_id="+sessionID+"&turn_id=lt_act_1", nil, "")
	if status != http.StatusOK {
		t.Fatalf("owner voice-live-activity=%d %s", status, body)
	}
	var activity httpapi.VoiceLiveTurnActivity
	decode(t, body, &activity)
	if activity.HumanMessageId == nil || *activity.HumanMessageId != human.Id {
		t.Fatalf("HumanMessageId=%v want %s", activity.HumanMessageId, human.Id)
	}
	if receipt.MessageId == nil || *receipt.MessageId == "" {
		t.Fatalf("expected persisted reply message_id in receipt=%+v", receipt)
	}
	replyMessageID := *receipt.MessageId
	if activity.ReplyMessageId == nil || *activity.ReplyMessageId != replyMessageID {
		t.Fatalf("ReplyMessageId=%v want %s", activity.ReplyMessageId, replyMessageID)
	}
	if activity.Interrupted == nil || !*activity.Interrupted || activity.PlayedMs == nil || *activity.PlayedMs != 900 {
		t.Fatalf("interruption metadata=%+v", activity)
	}
	if len(activity.Operations) != 2 {
		t.Fatalf("operations len=%d %+v", len(activity.Operations), activity.Operations)
	}
	var sawReadPage bool
	for _, op := range activity.Operations {
		if op.ToolName == "read_page" {
			sawReadPage = true
		}
	}
	if !sawReadPage {
		t.Fatalf("expected normalized read_page operation, got %+v", activity.Operations)
	}

	for _, forbidden := range []string{"secret DOM content", "sanitized_arguments", "sanitized_output"} {
		if bytes.Contains(body, []byte(forbidden)) {
			t.Fatalf("unexpected %q in public activity", forbidden)
		}
	}
	status, _, body = env.request(alice, http.MethodGet, "/v0/rooms/"+roomID+"/voice-live-activity?voice_session_id="+sessionID+"&turn_id=lt_act_1&call_id=call_tasks", nil, "")
	var filtered httpapi.VoiceLiveTurnActivity
	decode(t, body, &filtered)
	if status != http.StatusOK || len(filtered.Operations) != 1 || filtered.Operations[0].CallId != "call_tasks" {
		t.Fatalf("filtered activity=%d %s", status, body)
	}
	if countRows(t, env, `SELECT count(*) FROM room_events
        WHERE event_type='message.created' AND room_id=$1 AND resource_id IN ($2,$3)
          AND payload#>>'{message,voice_live,owner_actor_id}'='actor_acme_alice'`, roomID, human.Id, replyMessageID) != 2 {
		t.Fatal("both shared realtime messages must identify the session owner")
	}
	// The shared Room page must identify the same owner for both members.
	for _, member := range []*http.Client{alice, bob} {
		status, _, body = env.request(member, http.MethodGet, "/v0/rooms/"+roomID+"/messages", nil, "")
		if status != http.StatusOK {
			t.Fatalf("list messages=%d %s", status, body)
		}
		var page httpapi.MessagePage
		decode(t, body, &page)
		var foundHuman, foundReply bool
		for _, msg := range page.Items {
			if msg.Id != human.Id && msg.Id != replyMessageID {
				continue
			}
			if msg.VoiceLive == nil || msg.VoiceLive.OwnerActorId == nil || *msg.VoiceLive.OwnerActorId != "actor_acme_alice" {
				t.Fatalf("missing Voice Live owner for %s: %+v", msg.Id, msg.VoiceLive)
			}
			if msg.Id == human.Id {
				if msg.VoiceLive.Role != httpapi.MessageVoiceLiveRoleHuman || msg.VoiceLive.TurnId != "lt_act_1" {
					t.Fatalf("human voice_live=%+v", msg.VoiceLive)
				}
				foundHuman = true
			}
			if msg.Id == replyMessageID {
				if msg.VoiceLive.Role != httpapi.MessageVoiceLiveRoleReply ||
					msg.VoiceLive.ToolCallCount == nil || *msg.VoiceLive.ToolCallCount != 2 ||
					msg.VoiceLive.Interrupted == nil || !*msg.VoiceLive.Interrupted ||
					msg.VoiceLive.PlayedMs == nil || *msg.VoiceLive.PlayedMs != 900 ||
					msg.VoiceLive.HumanMessageId == nil || *msg.VoiceLive.HumanMessageId != human.Id {
					t.Fatalf("reply voice_live=%+v", msg.VoiceLive)
				}
				foundReply = true
			}
		}
		if !foundHuman || !foundReply {
			t.Fatalf("expected hydrated human and reply messages: foundHuman=%v foundReply=%v", foundHuman, foundReply)
		}
	}
}

func TestVoiceLiveRetentionExpiresOrphanedReplies(t *testing.T) {
	allowParallelIntegrationTest(t)
	env, alice, _, sessionID := newVoiceLiveRoom(t)
	voiceRuntimeCall(t, env, http.MethodPost, "/internal/v1/voice/live-replies", map[string]any{
		"voice_session_id": sessionID, "turn_id": "lt_orphan", "event_id": "orphan", "text": "A pending reply.",
	}, http.StatusAccepted)
	if status, _, body := env.request(alice, http.MethodDelete, "/v0/voice-sessions/"+sessionID, nil, "close-orphan"); status != http.StatusOK {
		t.Fatalf("close session=%d %s", status, body)
	}
	if _, err := env.pool.Exec(t.Context(), `UPDATE voice_sessions SET closed_at=now()-interval '8 days' WHERE id=$1`, sessionID); err != nil {
		t.Fatal(err)
	}
	if result, err := env.pool.Exec(t.Context(), `UPDATE voice_live_pending_replies SET created_at=now()-interval '8 days' WHERE voice_session_id=$1`, sessionID); err != nil || result.RowsAffected() != 1 {
		t.Fatalf("age orphan: %v %v", result, err)
	}
	if deleted, err := store.New(env.pool).DeleteExpiredVoiceSessions(t.Context(), 100); err != nil || deleted != 1 {
		t.Fatalf("delete expired session: %d %v", deleted, err)
	}
	if countRows(t, env, `SELECT count(*) FROM voice_live_pending_replies WHERE voice_session_id=$1`, sessionID) != 0 {
		t.Fatal("orphan survived session deletion")
	}
}

func TestVoiceLiveRemovedReplyAgentDiscardsPendingTurn(t *testing.T) {
	allowParallelIntegrationTest(t)
	env, alice, roomID, sessionID := newVoiceLiveRoom(t)
	for _, turnID := range []string{"lt_removed", "lt_other"} {
		voiceRuntimeCall(t, env, http.MethodPost, "/internal/v1/voice/live-replies", map[string]any{
			"voice_session_id": sessionID, "turn_id": turnID, "event_id": turnID, "text": "A pending reply.",
		}, http.StatusAccepted)
	}
	if status, _, body := env.request(alice, http.MethodDelete, "/v0/rooms/"+roomID+"/members/actor_acme_official", nil, ""); status != http.StatusOK && status != http.StatusNoContent {
		t.Fatalf("remove reply agent=%d %s", status, body)
	}
	status, _, body := env.request(alice, http.MethodPost, "/v0/rooms/"+roomID+"/messages", map[string]any{
		"raw_message": "Question", "segments": []map[string]any{{"type": "text", "content": "Question"}},
		"voice_live_turn": map[string]any{"voice_session_id": sessionID, "turn_id": "lt_removed"},
	}, "removed-agent-turn")
	if status != http.StatusCreated {
		t.Fatalf("commit delayed question=%d %s", status, body)
	}
	if countRows(t, env, `SELECT count(*) FROM voice_live_pending_replies WHERE voice_session_id=$1 AND turn_id='lt_removed'`, sessionID) != 0 ||
		countRows(t, env, `SELECT count(*) FROM voice_live_replies WHERE voice_session_id=$1`, sessionID) != 0 ||
		countRows(t, env, `SELECT count(*) FROM voice_live_pending_replies WHERE voice_session_id=$1 AND turn_id='lt_other'`, sessionID) != 1 {
		t.Fatal("only the unreconcilable turn should be discarded without sending a reply")
	}
}

func TestVoiceLiveWHI1481SlowHumanCommitPendingReplyReconciliationAfterClose(t *testing.T) {
	allowParallelIntegrationTest(t)
	env, alice, roomID, sessionID := newVoiceLiveRoom(t)

	// Reply arrives BEFORE Human turn commits -> staged durably as pending (202 Accepted, not dropped).
	var receipt teamhubinternal.VoiceLiveReplyReceipt
	decode(t, voiceRuntimeCall(t, env, http.MethodPost, "/internal/v1/voice/live-replies", map[string]any{
		"voice_session_id": sessionID,
		"turn_id":          "lt_slow_human",
		"event_id":         "voice-live:" + sessionID + ":lt_slow_human:reply",
		"text":             "Spoken before slow human commit.",
		"interrupted":      true,
		"played_ms":        1200,
	}, http.StatusAccepted), &receipt)
	if receipt.Status != teamhubinternal.VoiceLiveReplyReceiptStatusPending {
		t.Fatalf("pending reply receipt=%+v, want status=pending", receipt)
	}
	if countRows(t, env, `SELECT count(*) FROM voice_live_pending_replies WHERE voice_session_id=$1 AND turn_id='lt_slow_human'`, sessionID) != 1 {
		t.Fatal("pending live reply was not staged durably")
	}

	started := liveToolCaller(t, env, sessionID)("lt_task", "call_task", "start_task", map[string]any{"goal": "Compare hotels", "surface": "workspace"})
	var tasks teamhubinternal.VoiceLiveTaskList
	decode(t, voiceRuntimeCall(t, env, http.MethodGet, "/internal/v1/voice/sessions/"+sessionID+"/live-tasks", nil, http.StatusOK), &tasks)
	if started["task_id"] != "t1" || len(tasks.Tasks) != 1 || tasks.Tasks[0].TaskId != "t1" || tasks.Tasks[0].WorkItemId == nil {
		t.Fatalf("missing task handle or work item: %+v", tasks)
	}
	workItemID := *tasks.Tasks[0].WorkItemId
	if workItemID == "t1" || countRows(t, env, `SELECT count(*) FROM voice_live_tasks WHERE voice_session_id=$1 AND work_item_id=$2 AND ordinal=1`, sessionID, workItemID) != 1 {
		t.Fatalf("wrong task link: %q", workItemID)
	}
	update := map[string]any{
		"voice_session_id": sessionID, "turn_id": "lt_slow_human", "event_id": "update_event",
		"text": "Spoken before slow human commit.",
		"update": map[string]any{"speech_id": "update_1", "sources": []map[string]any{
			{"source_kind": "task", "task_id": workItemID},
			{"source_kind": "handoff", "source_message_id": "msg_report"},
		}},
	}
	for range 2 {
		voiceRuntimeCall(t, env, http.MethodPost, "/internal/v1/voice/live-replies", update, http.StatusAccepted)
	}

	// Close the Voice Session before the delayed Human turn arrives.
	if status, _, body := env.request(alice, http.MethodDelete, "/v0/voice-sessions/"+sessionID, nil, "close-before-slow-commit"); status != http.StatusOK {
		t.Fatalf("close session=%d %s", status, body)
	}

	// Retention must NOT delete a closed session while staged pending replies await reconciliation.
	if _, err := env.pool.Exec(t.Context(), `UPDATE voice_sessions SET closed_at = now() - interval '10 days' WHERE id = $1`, sessionID); err != nil {
		t.Fatal(err)
	}
	if deleted, err := store.New(env.pool).DeleteExpiredVoiceSessions(t.Context(), 100); err != nil {
		t.Fatal(err)
	} else if deleted != 0 {
		t.Fatalf("expected 0 deleted sessions while pending reply exists, got %d", deleted)
	}
	if countRows(t, env, `SELECT count(*) FROM voice_live_pending_replies WHERE voice_session_id=$1 AND turn_id='lt_slow_human'`, sessionID) != 2 {
		t.Fatal("retention cascade-deleted staged pending reply")
	}

	// Delayed Human turn commits after close -> atomically reconciles pending reply.
	status, _, body := env.request(alice, http.MethodPost, "/v0/rooms/"+roomID+"/messages", map[string]any{
		"raw_message": "Slow human turn",
		"segments":    []map[string]any{{"type": "text", "content": "Slow human turn"}},
		"voice_live_turn": map[string]any{
			"voice_session_id": sessionID,
			"turn_id":          "lt_slow_human",
		},
	}, "whi1481-slow-human")
	if status != http.StatusCreated {
		t.Fatalf("delayed human commit=%d %s", status, body)
	}

	if countRows(t, env, `SELECT count(*) FROM voice_live_pending_replies WHERE voice_session_id=$1 AND turn_id='lt_slow_human'`, sessionID) != 0 {
		t.Fatal("pending live reply was not drained upon Human commit")
	}
	if countRows(t, env, `SELECT count(*) FROM voice_live_replies WHERE voice_session_id=$1 AND turn_id='lt_slow_human' AND interrupted = TRUE AND played_ms = 1200`, sessionID) != 1 {
		t.Fatal("reconciled live reply missing interrupted/played_ms metadata")
	}
	status, _, body = env.request(alice, http.MethodGet, "/v0/rooms/"+roomID+"/messages", nil, "")
	if status != http.StatusOK {
		t.Fatalf("list messages=%d %s", status, body)
	}
	var page httpapi.MessagePage
	decode(t, body, &page)
	var direct, updates int
	for _, msg := range page.Items {
		if msg.VoiceLive == nil || msg.VoiceLive.Role != httpapi.MessageVoiceLiveRoleReply || msg.VoiceLive.TurnId != "lt_slow_human" {
			continue
		}
		if msg.RawMessage != "Spoken before slow human commit." {
			t.Fatalf("unexpected reconciled text %q", msg.RawMessage)
		}
		if spoken := msg.VoiceLive.Update; spoken != nil {
			updates++
			if spoken.SpeechId != "update_1" || len(spoken.Sources) != 2 || spoken.Sources[0].TaskId == nil || *spoken.Sources[0].TaskId != workItemID {
				t.Fatalf("unexpected spoken update: %+v", spoken)
			}
		} else {
			direct++
		}
	}
	if direct != 1 || updates != 1 {
		t.Fatalf("reconciled %d direct replies and %d updates, want one each", direct, updates)
	}
}

func TestVoiceLiveWHI1482HandoffReportSnapshotsStatePerReport(t *testing.T) {
	allowParallelIntegrationTest(t)
	env, alice, targetRoom, previousSession := newVoiceLiveRoom(t)
	if status, _, body := env.request(alice, http.MethodDelete, "/v0/voice-sessions/"+previousSession, nil, "close-1482-group"); status != http.StatusOK {
		t.Fatalf("close group=%d %s", status, body)
	}
	status, _, body := env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/direct-rooms", map[string]any{"peer_actor_id": "actor_acme_official"}, "")
	if status != http.StatusOK && status != http.StatusCreated {
		t.Fatalf("open direct=%d %s", status, body)
	}
	var direct httpapi.Room
	decode(t, body, &direct)
	status, _, body = env.request(alice, http.MethodPost, "/v0/rooms/"+direct.Id+"/voice-sessions", map[string]any{"purpose": "chat_live"}, "whi1482-session")
	if status != http.StatusCreated {
		t.Fatalf("open private live=%d %s", status, body)
	}
	var session httpapi.VoiceSession
	decode(t, body, &session)
	call := liveToolCaller(t, env, session.Id)
	started := call("lt_handoff", "call_handoff", "hand_off_to_room", map[string]any{
		"room_id":     targetRoom,
		"instruction": "Coordinate offsite hotel booking.",
	})
	handoffID, _ := started["handoff_id"].(string)
	if handoffID == "" {
		t.Fatalf("handoff=%v", started)
	}
	issued, err := agentcredential.New(env.pool).IssueManaged(t.Context(), acmeOfficialAgentManagementID, "WHI-1482 snapshot test")
	if err != nil {
		t.Fatal(err)
	}
	postReport := func(key, state, text string) {
		t.Helper()
		payload, _ := json.Marshal(map[string]any{
			"invocation_id": "agent-invocation-sha256:" + semanticDigest([]byte(key)),
			"handoff_id":    handoffID,
			"handoff_state": state,
			"messages":      []string{text},
		})
		req, err := http.NewRequestWithContext(t.Context(), http.MethodPost, env.server.URL+"/api/agent/v1/direct-messages", bytes.NewReader(payload))
		if err != nil {
			t.Fatal(err)
		}
		req.Header.Set("Authorization", "Bearer "+issued.AccessToken)
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set("X-TeamHub-Context-Kind", "room")
		req.Header.Set("X-TeamHub-Context-Id", targetRoom)
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		defer func() { _ = resp.Body.Close() }()
		if resp.StatusCode != http.StatusOK {
			t.Fatalf("postReport %s status=%d", key, resp.StatusCode)
		}
	}
	postReport("whi1482-r1", "waiting_for_user", "Need budget confirmation.")
	postReport("whi1482-r2", "completed", "Booked hotel after follow-up.")

	var taskList teamhubinternal.VoiceLiveTaskList
	decode(t, voiceRuntimeCall(t, env, http.MethodGet, "/internal/v1/voice/sessions/"+session.Id+"/live-tasks", nil, http.StatusOK), &taskList)
	if taskList.RoomReports == nil || len(*taskList.RoomReports) != 2 {
		t.Fatalf("room_reports=%+v", taskList.RoomReports)
	}
	reports := *taskList.RoomReports
	if reports[0].State != teamhubinternal.VoiceLiveRoomReportStateWaitingForUser || reports[1].State != teamhubinternal.VoiceLiveRoomReportStateCompleted {
		t.Fatalf("expected snapshotted per-report states [waiting_for_user, completed], got [%s, %s]", reports[0].State, reports[1].State)
	}
}

func TestVoiceLiveWHI1483RoomProgressParityAndRefusedPageActionFinalized(t *testing.T) {
	allowParallelIntegrationTest(t)
	env, alice, roomID, sessionID := newVoiceLiveRoom(t)
	call := liveToolCaller(t, env, sessionID)

	// Seed a visible running Live Task (via start_task, linked by voice_live_tasks.home_room_id)
	// and a quiet origin-linked running task to verify parity with UI capsule.
	started := call("lt_start_live_task", "call_start_live_task", "start_task", map[string]any{
		"goal":    "Compare hotel options",
		"surface": "workspace",
	})
	if started["status"] != "started" {
		t.Fatalf("start_task=%v", started)
	}
	var visibleWorkRoom string
	if err := env.pool.QueryRow(t.Context(), `
SELECT link.room_id
FROM voice_live_tasks live
JOIN work_item_room_links link ON link.work_item_id = live.work_item_id AND link.link_type = 'work'
WHERE live.voice_session_id = $1
LIMIT 1`, sessionID).Scan(&visibleWorkRoom); err != nil {
		t.Fatalf("load live task work room: %v", err)
	}
	quietTask := createManagedTaskFixture(t, env, roomID, "whi1483-quiet")
	if _, err := env.pool.Exec(t.Context(), `
INSERT INTO work_item_room_links(work_item_id, tenant_id, room_id, link_type, linked_by_actor_id)
VALUES($1, $2, $3, 'origin', 'actor_acme_alice')
ON CONFLICT DO NOTHING`, quietTask.ID, acmeTenant, roomID); err != nil {
		t.Fatal(err)
	}
	if _, err := env.pool.Exec(t.Context(), `UPDATE work_items SET task_execution_status='running', quiet=TRUE WHERE id=$1`, quietTask.ID); err != nil {
		t.Fatal(err)
	}

	// Compare UI capsule API vs list_tasks(scope=room).
	status, _, body := env.request(alice, http.MethodGet, "/v0/rooms/"+roomID+"/background-tasks", nil, "")
	if status != http.StatusOK {
		t.Fatalf("background-tasks=%d %s", status, body)
	}
	var uiTasks struct {
		Items []httpapi.RoomBackgroundTask `json:"items"`
	}
	decode(t, body, &uiTasks)
	voiceProgress := call("lt_room_progress", "call_room_progress", "list_tasks", map[string]any{"scope": "room"})
	bgTasks, _ := voiceProgress["background_tasks"].([]any)
	if len(uiTasks.Items) != 1 || len(bgTasks) != 1 {
		t.Fatalf("parity mismatch: ui=%d (%+v) voice=%d (%+v)", len(uiTasks.Items), uiTasks.Items, len(bgTasks), bgTasks)
	}

	// Refused page_action targeting a Task Work Room must be finalized as
	// completed so it never lingers in ListVoiceLiveUncertainOperations.
	refused := call("lt_refuse_room", "call_refuse_open_room", "page_action", map[string]any{
		"action": "open_room",
		"target": visibleWorkRoom,
	})
	if refused["status"] != "task_room" {
		t.Fatalf("expected deterministic task_room refusal, got %v", refused)
	}
	if countRows(t, env, `SELECT count(*) FROM voice_live_tool_calls WHERE voice_session_id=$1 AND call_id='call_refuse_open_room' AND state='completed'`, sessionID) != 1 {
		t.Fatal("refused page_action was not finalized to state='completed'")
	}
	uncertain, err := store.New(env.pool).ListVoiceLiveUncertainOperations(t.Context(), sessionID)
	if err != nil {
		t.Fatal(err)
	}
	for _, op := range uncertain {
		if op.CallID == "call_refuse_open_room" {
			t.Fatalf("refused page_action leaked into uncertain operations: %+v", op)
		}
	}
}
