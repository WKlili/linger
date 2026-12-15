package app

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"reflect"
	"strings"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/collaboration"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/realtime"
)

func TestParseRoomCursors(t *testing.T) {
	cursors, ok := parseRoomCursors([]string{"room_a:7", "room_b:0", "room_a:3"})
	if !ok || !reflect.DeepEqual(cursors, map[string]int64{"room_a": 3, "room_b": 0}) {
		t.Fatalf("cursors=%v ok=%t", cursors, ok)
	}
	tooMany := make([]string, maxEventStreamRoomCursors+1)
	for index := range tooMany {
		tooMany[index] = "room_a:1"
	}
	for _, values := range [][]string{
		{"room_a"}, {"room_a:-1"}, {":4"}, {"room:a:4"}, {"room_a:99999999999999999999"},
		{strings.Repeat("r", 65) + ":1"}, tooMany,
	} {
		if _, ok := parseRoomCursors(values); ok {
			t.Fatalf("accepted %v", values[0])
		}
	}
}

func TestClassifyHumanWakes(t *testing.T) {
	cursors := map[string]int64{"room_active": 5}
	burst := classifyHumanWakes([]realtime.Event{
		{Topic: "room:room_active", Kind: "room.event", ResourceID: "e1", Sequence: 5},
		{Topic: "room:room_other", Kind: "room.event", ResourceID: "e2", Sequence: 2},
		{Topic: "room:room_active", Kind: "room.event", ResourceID: "e3", Sequence: 6},
		{Topic: "room:room_active", Kind: "room.event", ResourceID: "e4", Sequence: 7},
		{Topic: "room:room_other", Kind: "room.event", ResourceID: "e5", Sequence: 4},
		{Topic: "tenant:tenant_1", Kind: "invalidate.room", ResourceID: "room_x", Sequence: 2},
		{Topic: "tenant:tenant_1", Kind: "invalidate.room", ResourceID: "room_x", Sequence: 3},
		{Topic: "tenant:tenant_1", Kind: "invalidate.document", ResourceID: "document_1"},
		{Topic: "tenant:tenant_1", Kind: "invalidate.document", ResourceID: "document_1"},
	}, cursors)
	if burst.reconcile || !reflect.DeepEqual(burst.cursorRooms, []string{"room_active"}) ||
		!reflect.DeepEqual(burst.otherRooms, map[string]int64{"room_other": 4}) {
		t.Fatalf("burst=%+v", burst)
	}
	wantHints := []realtime.Invalidation{
		{TenantID: "tenant_1", Resource: realtime.InvalidateRoom, ID: "room_x", RoomSeq: 3},
		{TenantID: "tenant_1", Resource: realtime.InvalidateDocument, ID: "document_1"},
	}
	if !reflect.DeepEqual(burst.hints, wantHints) {
		t.Fatalf("hints=%+v", burst.hints)
	}
	if stale := classifyHumanWakes([]realtime.Event{{Topic: "room:room_active", Kind: "room.event", Sequence: 4}}, cursors); len(stale.cursorRooms) != 0 {
		t.Fatalf("an applied room_seq reread the Room: %+v", stale)
	}
	if reconcile := classifyHumanWakes([]realtime.Event{{Topic: realtime.HumanEventsTopic, Kind: realtime.ReconcileKind}}, cursors); !reconcile.reconcile {
		t.Fatal("reconcile was not reported")
	}
}

type recordingSSEWriter struct {
	buf     bytes.Buffer
	writes  [][]byte
	flushes int
}

func (w *recordingSSEWriter) Write(p []byte) (int, error) {
	chunk := append([]byte(nil), p...)
	w.writes = append(w.writes, chunk)
	return w.buf.Write(p)
}

func (w *recordingSSEWriter) Flush() {
	w.flushes++
}

type parsedSSEFrame struct {
	event string
	data  string
}

func parseSSEFrames(raw string) []parsedSSEFrame {
	var frames []parsedSSEFrame
	for block := range strings.SplitSeq(raw, "\n\n") {
		if strings.TrimSpace(block) == "" {
			continue
		}
		var frame parsedSSEFrame
		for line := range strings.SplitSeq(block, "\n") {
			if value, ok := strings.CutPrefix(line, "event: "); ok {
				frame.event = value
			} else if value, ok := strings.CutPrefix(line, "data: "); ok {
				frame.data = value
			}
		}
		frames = append(frames, frame)
	}
	return frames
}

type fakeHumanEventReader struct {
	watermarks        map[string]int64
	tenants           map[string]string
	eventsByRoom      map[string][]collaboration.RoomEventEnvelope
	throughCallCounts map[string]int
	tenantLookupCalls int
}

func (f *fakeHumanEventReader) RoomEventWatermarks(_ context.Context, _ string, roomIDs []string) (map[string]int64, error) {
	result := make(map[string]int64, len(roomIDs))
	for _, roomID := range roomIDs {
		if wm, ok := f.watermarks[roomID]; ok {
			result[roomID] = wm
		}
	}
	return result, nil
}

func (f *fakeHumanEventReader) RoomEventsThrough(_ context.Context, _, roomID string, after, through int64, limit int32) ([]collaboration.RoomEventEnvelope, error) {
	if f.throughCallCounts == nil {
		f.throughCallCounts = make(map[string]int)
	}
	f.throughCallCounts[roomID]++
	var out []collaboration.RoomEventEnvelope
	for _, ev := range f.eventsByRoom[roomID] {
		if ev.RoomSeq <= after || ev.RoomSeq > through {
			continue
		}
		out = append(out, ev)
		if int32(len(out)) >= limit {
			break
		}
	}
	return out, nil
}

func (f *fakeHumanEventReader) RoomTenants(_ context.Context, roomIDs []string) (map[string]string, error) {
	f.tenantLookupCalls++
	result := make(map[string]string, len(roomIDs))
	for _, roomID := range roomIDs {
		if tenantID, ok := f.tenants[roomID]; ok {
			result[roomID] = tenantID
		}
	}
	return result, nil
}

func makeFakeRoomEvents(tenantID, roomID string, fromSeq, toSeq int64, payloadBody string) []collaboration.RoomEventEnvelope {
	out := make([]collaboration.RoomEventEnvelope, 0, toSeq-fromSeq+1)
	if payloadBody == "" {
		payloadBody = `{"kind":"message.hidden"}`
	}
	ts := time.Date(2026, 12, 14, 12, 0, 0, 0, time.UTC)
	for seq := fromSeq; seq <= toSeq; seq++ {
		out = append(out, collaboration.RoomEventEnvelope{
			EventID:    fmt.Sprintf("ev_%s_%d", roomID, seq),
			TenantID:   tenantID,
			RoomID:     roomID,
			RoomSeq:    seq,
			OccurredAt: ts,
			EventType:  "message.hidden",
			Payload:    json.RawMessage(payloadBody),
		})
	}
	return out
}

func TestSendRoomEventsReplayCapOptInAndLegacyCompatibility(t *testing.T) {
	t.Run("legacy client without room_resync still replays past cap", func(t *testing.T) {
		reader := &fakeHumanEventReader{
			tenants:      map[string]string{"room_1": "tenant_1"},
			eventsByRoom: map[string][]collaboration.RoomEventEnvelope{"room_1": makeFakeRoomEvents("tenant_1", "room_1", 1, 5, "")},
		}
		writer := &recordingSSEWriter{}
		stream := &humanEventStream{
			ctx: context.Background(), reader: reader, writer: writer, flusher: writer,
			accountID: "acct_1", tenantID: "tenant_1",
			cursors: map[string]int64{"room_1": 0}, roomTenants: map[string]string{},
			roomResync: false, replayBatchSize: 2, replayMaxEvents: 3,
		}
		if !stream.sendRoomEvents("room_1", 5) {
			t.Fatal("sendRoomEvents returned false")
		}
		frames := parseSSEFrames(writer.buf.String())
		if len(frames) != 5 {
			t.Fatalf("frames=%d want 5", len(frames))
		}
		for i, frame := range frames {
			if frame.event != "room.event" {
				t.Fatalf("frame[%d].event=%q want room.event", i, frame.event)
			}
			var ev collaboration.RoomEventEnvelope
			if err := json.Unmarshal([]byte(frame.data), &ev); err != nil {
				t.Fatal(err)
			}
			if ev.RoomSeq != int64(i+1) {
				t.Fatalf("frame[%d].room_seq=%d want %d", i, ev.RoomSeq, i+1)
			}
		}
		if stream.cursors["room_1"] != 5 {
			t.Fatalf("cursor=%d want 5", stream.cursors["room_1"])
		}
	})

	t.Run("room_resync replays at exact cap and skips above cap then follows live", func(t *testing.T) {
		reader := &fakeHumanEventReader{
			tenants: map[string]string{"room_exact": "tenant_1", "room_over": "tenant_1"},
			eventsByRoom: map[string][]collaboration.RoomEventEnvelope{
				"room_exact": makeFakeRoomEvents("tenant_1", "room_exact", 1, 3, ""),
				"room_over":  makeFakeRoomEvents("tenant_1", "room_over", 1, 502, ""),
			},
		}
		writer := &recordingSSEWriter{}
		stream := &humanEventStream{
			ctx: context.Background(), reader: reader, writer: writer, flusher: writer,
			accountID: "acct_1", tenantID: "tenant_1",
			cursors:     map[string]int64{"room_exact": 0, "room_over": 10},
			roomTenants: map[string]string{},
			roomResync:  true, replayBatchSize: 200, replayMaxEvents: 3,
		}
		// Exact cap (3 - 0 == 3): replays normally.
		if !stream.sendRoomEvents("room_exact", 3) {
			t.Fatal("sendRoomEvents(room_exact) returned false")
		}
		if reader.throughCallCounts["room_exact"] != 1 {
			t.Fatalf("room_exact through calls=%d want 1", reader.throughCallCounts["room_exact"])
		}
		// Above cap (500 - 10 == 490 > 3): skips DB query, jumps cursor to 500, emits room.resync.
		writer.buf.Reset()
		if !stream.sendRoomEvents("room_over", 500) {
			t.Fatal("sendRoomEvents(room_over) returned false")
		}
		if reader.throughCallCounts["room_over"] != 0 {
			t.Fatalf("room_over through calls=%d want 0", reader.throughCallCounts["room_over"])
		}
		if stream.cursors["room_over"] != 500 {
			t.Fatalf("room_over cursor=%d want 500", stream.cursors["room_over"])
		}
		frames := parseSSEFrames(writer.buf.String())
		if len(frames) != 1 || frames[0].event != "room.resync" {
			t.Fatalf("unexpected frames=%+v", frames)
		}
		var resync roomResyncEvent
		if err := json.Unmarshal([]byte(frames[0].data), &resync); err != nil {
			t.Fatal(err)
		}
		if resync != (roomResyncEvent{TenantID: "tenant_1", RoomID: "room_over", RoomSeq: 500, Reason: "replay_limit"}) {
			t.Fatalf("resync=%+v", resync)
		}
		// Subsequent live commits 501..502 stream as room.event cleanly.
		writer.buf.Reset()
		if !stream.sendRoomEvents("room_over", 502) {
			t.Fatal("sendRoomEvents(room_over live) returned false")
		}
		liveFrames := parseSSEFrames(writer.buf.String())
		if len(liveFrames) != 2 || liveFrames[0].event != "room.event" || liveFrames[1].event != "room.event" {
			t.Fatalf("liveFrames=%+v", liveFrames)
		}
		if stream.cursors["room_over"] != 502 {
			t.Fatalf("room_over cursor=%d want 502", stream.cursors["room_over"])
		}
		// Mid-stream burst past cap triggers room.resync again.
		writer.buf.Reset()
		if !stream.sendRoomEvents("room_over", 800) {
			t.Fatal("sendRoomEvents(room_over burst) returned false")
		}
		burstFrames := parseSSEFrames(writer.buf.String())
		if len(burstFrames) != 1 || burstFrames[0].event != "room.resync" || stream.cursors["room_over"] != 800 {
			t.Fatalf("burstFrames=%+v cursor=%d", burstFrames, stream.cursors["room_over"])
		}
	})

	t.Run("syncCursorRooms mixes normal replay, replay cap resync, and lost access", func(t *testing.T) {
		reader := &fakeHumanEventReader{
			watermarks: map[string]int64{
				"room_small": 2,
				"room_large": 250,
				// room_lost omitted: account no longer has read access.
				"room_vanished": 250,
			},
			tenants: map[string]string{
				"room_small": "tenant_1",
				"room_large": "tenant_1",
				"room_lost":  "tenant_1",
				// room_vanished omitted: deleted between watermark and tenant lookup.
			},
			eventsByRoom: map[string][]collaboration.RoomEventEnvelope{
				"room_small": makeFakeRoomEvents("tenant_1", "room_small", 1, 2, ""),
			},
		}
		writer := &recordingSSEWriter{}
		stream := &humanEventStream{
			ctx: context.Background(), reader: reader, writer: writer, flusher: writer,
			accountID: "acct_1", tenantID: "tenant_1",
			cursors:     map[string]int64{"room_small": 0, "room_large": 0, "room_lost": 1, "room_vanished": 0},
			roomTenants: map[string]string{},
			roomResync:  true, replayBatchSize: 200, replayMaxEvents: 200,
		}
		if !stream.syncCursorRooms(stream.cursorRoomIDs()) {
			t.Fatal("syncCursorRooms returned false")
		}
		if reader.throughCallCounts["room_large"] != 0 {
			t.Fatalf("room_large queried DB despite cap: %d", reader.throughCallCounts["room_large"])
		}
		if _, exists := stream.cursors["room_lost"]; exists {
			t.Fatal("room_lost cursor was not dropped")
		}
		if _, exists := stream.cursors["room_vanished"]; exists {
			t.Fatal("room_vanished cursor was not dropped")
		}
		frames := parseSSEFrames(writer.buf.String())
		// Expect: room_large room.resync, room_small 2 room.events, room_lost resource.invalidated.
		var sawLargeResync, sawLostHint bool
		smallEvents := 0
		for _, f := range frames {
			switch f.event {
			case "room.resync":
				var ev roomResyncEvent
				_ = json.Unmarshal([]byte(f.data), &ev)
				if ev.RoomID == "room_large" && ev.RoomSeq == 250 && ev.Reason == "replay_limit" {
					sawLargeResync = true
				}
			case "room.event":
				var ev collaboration.RoomEventEnvelope
				_ = json.Unmarshal([]byte(f.data), &ev)
				if ev.RoomID == "room_small" {
					smallEvents++
				}
			case "resource.invalidated":
				var hint resourceInvalidatedEvent
				_ = json.Unmarshal([]byte(f.data), &hint)
				if hint.Resource == realtime.InvalidateRoom && hint.ID == "room_lost" {
					sawLostHint = true
				}
			}
		}
		if !sawLargeResync || smallEvents != 2 || !sawLostHint {
			t.Fatalf("sawLargeResync=%t smallEvents=%d sawLostHint=%t frames=%+v", sawLargeResync, smallEvents, sawLostHint, frames)
		}
		if reader.tenantLookupCalls != 1 {
			t.Fatalf("tenantLookupCalls=%d want 1 batched RoomTenants call", reader.tenantLookupCalls)
		}
	})

	t.Run("syncCursorRooms batches RoomTenants into one call for many over-cap rooms", func(t *testing.T) {
		watermarks := make(map[string]int64, 12)
		tenants := make(map[string]string, 12)
		cursors := make(map[string]int64, 12)
		for i := range 10 {
			id := fmt.Sprintf("room_%02d", i)
			watermarks[id] = 500
			tenants[id] = "tenant_1"
			cursors[id] = 0
		}
		tenants["room_lost_a"] = "tenant_1"
		cursors["room_lost_a"] = 5
		watermarks["room_vanished_b"] = 500
		cursors["room_vanished_b"] = 0

		reader := &fakeHumanEventReader{watermarks: watermarks, tenants: tenants}
		writer := &recordingSSEWriter{}
		stream := &humanEventStream{
			ctx: context.Background(), reader: reader, writer: writer, flusher: writer,
			accountID: "acct_1", tenantID: "tenant_1",
			cursors: cursors, roomTenants: map[string]string{},
			roomResync: true, replayBatchSize: 200, replayMaxEvents: 200,
		}
		if !stream.syncCursorRooms(stream.cursorRoomIDs()) {
			t.Fatal("syncCursorRooms returned false")
		}
		if reader.tenantLookupCalls != 1 {
			t.Fatalf("tenantLookupCalls=%d want 1", reader.tenantLookupCalls)
		}
		resyncCount := 0
		for _, frame := range parseSSEFrames(writer.buf.String()) {
			if frame.event == "room.resync" {
				resyncCount++
			}
		}
		if resyncCount != 10 {
			t.Fatalf("resyncCount=%d want 10", resyncCount)
		}
	})
}

func TestSendRoomEventsCoalescesBatchWrites(t *testing.T) {
	t.Run("packs 200 small events into bounded writes", func(t *testing.T) {
		reader := &fakeHumanEventReader{
			tenants:      map[string]string{"room_1": "tenant_1"},
			eventsByRoom: map[string][]collaboration.RoomEventEnvelope{"room_1": makeFakeRoomEvents("tenant_1", "room_1", 1, 200, "")},
		}
		writer := &recordingSSEWriter{}
		stream := &humanEventStream{
			ctx: context.Background(), reader: reader, writer: writer, flusher: writer,
			accountID: "acct_1", tenantID: "tenant_1",
			cursors: map[string]int64{"room_1": 0}, roomTenants: map[string]string{},
			roomResync: false, replayBatchSize: 200, replayMaxEvents: 200,
		}
		if !stream.sendRoomEvents("room_1", 200) {
			t.Fatal("sendRoomEvents returned false")
		}
		if len(writer.writes) == 0 || len(writer.writes) > 3 {
			t.Fatalf("expected 200 small events coalesced into <=3 writes, got %d", len(writer.writes))
		}
		if writer.flushes != 1 {
			t.Fatalf("flushes=%d want 1", writer.flushes)
		}
		for idx, chunk := range writer.writes {
			if len(chunk) > sseCoalesceWriteBytes {
				t.Fatalf("write[%d] len=%d exceeds coalesce limit %d", idx, len(chunk), sseCoalesceWriteBytes)
			}
			if !strings.HasSuffix(string(chunk), "\n\n") {
				t.Fatalf("write[%d] split an SSE frame across writes", idx)
			}
		}
		frames := parseSSEFrames(writer.buf.String())
		if len(frames) != 200 {
			t.Fatalf("frames=%d want 200", len(frames))
		}
	})

	t.Run("handles single event larger than coalesce limit cleanly", func(t *testing.T) {
		largePayload := fmt.Sprintf(`{"kind":"message.created","pad":%q}`, strings.Repeat("a", sseCoalesceWriteBytes+1024))
		events := []collaboration.RoomEventEnvelope{
			makeFakeRoomEvents("tenant_1", "room_1", 1, 1, "")[0],
			makeFakeRoomEvents("tenant_1", "room_1", 2, 2, largePayload)[0],
			makeFakeRoomEvents("tenant_1", "room_1", 3, 3, "")[0],
		}
		reader := &fakeHumanEventReader{
			tenants:      map[string]string{"room_1": "tenant_1"},
			eventsByRoom: map[string][]collaboration.RoomEventEnvelope{"room_1": events},
		}
		writer := &recordingSSEWriter{}
		stream := &humanEventStream{
			ctx: context.Background(), reader: reader, writer: writer, flusher: writer,
			accountID: "acct_1", tenantID: "tenant_1",
			cursors: map[string]int64{"room_1": 0}, roomTenants: map[string]string{},
			roomResync: false, replayBatchSize: 200, replayMaxEvents: 200,
		}
		if !stream.sendRoomEvents("room_1", 3) {
			t.Fatal("sendRoomEvents returned false")
		}
		if len(writer.writes) != 3 {
			t.Fatalf("writes=%d want 3 (small, oversized, trailing small)", len(writer.writes))
		}
		frames := parseSSEFrames(writer.buf.String())
		if len(frames) != 3 || stream.cursors["room_1"] != 3 {
			t.Fatalf("frames=%d cursor=%d", len(frames), stream.cursors["room_1"])
		}
	})
}
