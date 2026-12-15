package app

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/gin-gonic/gin"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentruntimestate"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/roomagent"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
	"github.com/simplexai-labs/linger/contracts-go/nodeservicesinternal"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

type fakeSystemTelemetryManager struct {
	snapshot    *nodeservicesinternal.LocalModelTelemetryEnvelope
	snapshotErr error
	streamFn    func(ctx context.Context, target roomagent.SystemTelemetryTarget) (*http.Response, error)
	calls       int
}

func (f *fakeSystemTelemetryManager) GetLocalComputerLocalModelTelemetry(
	_ context.Context,
	_ roomagent.SystemTelemetryTarget,
) (*nodeservicesinternal.LocalModelTelemetryEnvelope, error) {
	f.calls++
	if f.snapshotErr != nil {
		return nil, f.snapshotErr
	}
	return f.snapshot, nil
}

func (f *fakeSystemTelemetryManager) StreamLocalComputerLocalModelTelemetry(
	ctx context.Context,
	target roomagent.SystemTelemetryTarget,
) (*http.Response, error) {
	f.calls++
	if f.streamFn != nil {
		return f.streamFn(ctx, target)
	}
	return nil, roomagent.ErrLocalModelTelemetryUnavailable
}

type fakeTelemetryNameLookup struct {
	agents     map[string]string
	rooms      map[string]string
	agentErr   error
	roomErr    error
	agentCalls atomic.Int32
	roomCalls  atomic.Int32
}

func (f *fakeTelemetryNameLookup) LookupAgentName(_ context.Context, tenantID, agentID string) (string, error) {
	f.agentCalls.Add(1)
	if f.agentErr != nil {
		return "", f.agentErr
	}
	return f.agents[tenantID+":"+agentID], nil
}

func (f *fakeTelemetryNameLookup) LookupRoomName(_ context.Context, tenantID, viewerID, roomID string) (string, error) {
	f.roomCalls.Add(1)
	if f.roomErr != nil {
		return "", f.roomErr
	}
	return f.rooms[tenantID+":"+viewerID+":"+roomID], nil
}

func sampleInternalTelemetryEnvelope(revision int64) *nodeservicesinternal.LocalModelTelemetryEnvelope {
	decode := 78.5
	agentID := "agent_1"
	roomID := "room_9"
	sourceKind := nodeservicesinternal.LocalModelTelemetryRequestSourceAgent
	observed := time.Date(2026, 12, 13, 16, 15, 0, 0, time.UTC)
	return &nodeservicesinternal.LocalModelTelemetryEnvelope{
		ComputerId: "computer_1",
		Revision:   revision,
		ObservedAt: observed,
		Snapshot: nodeservicesinternal.LocalModelTelemetrySnapshot{
			SchemaVersion: nodeservicesinternal.N20,
			ObservedAt:    observed,
			Computer: nodeservicesinternal.LocalModelTelemetryComputer{
				Id:     "computer_1",
				Name:   "Daemon Local Name",
				Os:     "darwin",
				Arch:   "arm64",
				Status: nodeservicesinternal.LocalModelTelemetryComputerOnline,
			},
			EngineState:  nodeservicesinternal.LocalModelTelemetryEngineStateGenerating,
			LoadedModels: []nodeservicesinternal.LocalModelTelemetryLoadedModel{},
			Speed: nodeservicesinternal.LocalModelTelemetrySpeed{
				DecodeNowTokS: &decode,
			},
			SessionTotals: nodeservicesinternal.LocalModelTelemetrySessionTotals{
				Requests:     1,
				PromptTokens: 1000,
				ReusedTokens: 800,
				OutputTokens: 120,
				PromptMs:     250,
				DecodeMs:     1500,
			},
			ContextFill: nodeservicesinternal.LocalModelTelemetryContextFill{
				TotalTokens:    32768,
				CachedTokens:   800,
				ReadingTokens:  0,
				AnswerTokens:   120,
				FreeTokens:     31848,
				UtilizationPct: 2.8,
				Source:         nodeservicesinternal.LocalModelTelemetryContextFillSourceLive,
			},
			Hardware: nodeservicesinternal.LocalModelTelemetryHardware{
				UnifiedMemory: true,
				Gpu:           nodeservicesinternal.LocalModelTelemetryGpu{Count: 1},
				Cpu:           nodeservicesinternal.LocalModelTelemetryCpu{},
				Memory:        nodeservicesinternal.LocalModelTelemetryMemory{Pressure: nodeservicesinternal.LocalModelTelemetryMemoryPressureNormal},
				Disk:          nodeservicesinternal.LocalModelTelemetryDisk{},
			},
			Bottleneck: nodeservicesinternal.LocalModelTelemetryBottleneck{
				Code:     nodeservicesinternal.LocalModelTelemetryBottleneckHealthy,
				Severity: nodeservicesinternal.LocalModelTelemetryBottleneckSeverityOk,
				Summary:  "Healthy generation",
			},
			History: nodeservicesinternal.LocalModelTelemetryHistory{
				DecodeTokS:    []*float64{nil, &decode},
				PrefillTokS:   []*float64{},
				GpuUtilPct:    []*float64{},
				VramUsedBytes: []*float64{},
				GpuTempC:      []*float64{},
				GpuPowerW:     []*float64{},
				PcieRxMbS:     []*float64{},
				CpuUtilPct:    []*float64{},
				DiskReadMbS:   []*float64{},
				RamUsedBytes:  []*float64{},
			},
			RecentRequests: []nodeservicesinternal.LocalModelTelemetryRecentRequest{
				{
					Id:              "req-1",
					StartedAtUnixMs: 1700000000000,
					DurationS:       1.8,
					Status:          nodeservicesinternal.LocalModelTelemetryRequestStatusDone,
					PromptTokens:    1000,
					ReusedTokens:    800,
					OutputTokens:    120,
					AgentId:         &agentID,
					RoomId:          &roomID,
					SourceKind:      &sourceKind,
				},
			},
			Provenance: nodeservicesinternal.LocalModelTelemetryProvenance{
				Engine:      nodeservicesinternal.LocalModelTelemetryProvenanceLive,
				Speed:       nodeservicesinternal.LocalModelTelemetryProvenanceLive,
				ContextFill: nodeservicesinternal.LocalModelTelemetryProvenanceLive,
				Gpu:         nodeservicesinternal.LocalModelTelemetryProvenanceMeasured,
				Pcie:        nodeservicesinternal.LocalModelTelemetryProvenanceUnavailable,
				Cpu:         nodeservicesinternal.LocalModelTelemetryProvenanceMeasured,
				Memory:      nodeservicesinternal.LocalModelTelemetryProvenanceMeasured,
				Disk:        nodeservicesinternal.LocalModelTelemetryProvenanceMeasured,
				Requests:    nodeservicesinternal.LocalModelTelemetryProvenanceLive,
			},
		},
	}
}

func TestGetLocalComputerLocalModelTelemetryAuthProjectionAndEnrichment(t *testing.T) {
	gin.SetMode(gin.TestMode)
	now := time.Now().UTC()
	seen := now.Add(-5 * time.Second)
	stale := now.Add(-10 * time.Minute)

	onlineComputer := agentruntimestate.LocalComputer{
		ComputerID:  "computer_1",
		DisplayName: "TeamHub Studio",
		Platform:    "darwin",
		Status:      "online",
		LastSeenAt:  &seen,
		Owner:       agentruntimestate.LocalComputerOwner{TenantID: "tenant_1", OwnerActorID: "actor_owner"},
	}

	callSnapshot := func(app *App, viewerTenantID, viewerActorID, pathTenantID string) *httptest.ResponseRecorder {
		t.Helper()
		rec := httptest.NewRecorder()
		c, _ := gin.CreateTestContext(rec)
		c.Request = httptest.NewRequest(http.MethodGet, "/v0/tenants/"+pathTenantID+"/local-computers/computer_1/local-model-telemetry", nil)
		c.Params = gin.Params{
			{Key: "tenantId", Value: pathTenantID},
			{Key: "computerId", Value: "computer_1"},
		}
		c.Set("request_id", "req-telemetry")
		c.Set(principalKey, principal{
			Session: store.GetActiveSessionRow{HumanTenantID: viewerTenantID, HumanActorID: viewerActorID},
		})
		app.getLocalComputerLocalModelTelemetry(c)
		return rec
	}

	t.Run("non_owner_receives_403_forbidden", func(t *testing.T) {
		mgr := &fakeSystemTelemetryManager{snapshot: sampleInternalTelemetryEnvelope(1)}
		app := &App{
			logger:                  slog.Default(),
			localModelRuntimeReader: &fakeLocalModelRuntimeReader{computer: onlineComputer},
			localModelTelemetry:     mgr,
		}
		rec := callSnapshot(app, "tenant_1", "actor_other", "tenant_1")
		if rec.Code != http.StatusForbidden {
			t.Fatalf("status = %d, want 403 body=%s", rec.Code, rec.Body.String())
		}
		if !strings.Contains(rec.Body.String(), "LOCAL_MODEL_TELEMETRY_FORBIDDEN") {
			t.Fatalf("body = %s, want LOCAL_MODEL_TELEMETRY_FORBIDDEN", rec.Body.String())
		}
		if mgr.calls != 0 {
			t.Fatal("non-owner should not invoke telemetry gateway")
		}
	})

	t.Run("cross_tenant_computer_returns_404", func(t *testing.T) {
		otherTenantComputer := onlineComputer
		otherTenantComputer.Owner.TenantID = "tenant_2"
		mgr := &fakeSystemTelemetryManager{snapshot: sampleInternalTelemetryEnvelope(1)}
		app := &App{
			logger:                  slog.Default(),
			localModelRuntimeReader: &fakeLocalModelRuntimeReader{computer: otherTenantComputer},
			localModelTelemetry:     mgr,
		}
		rec := callSnapshot(app, "tenant_1", "actor_owner", "tenant_1")
		if rec.Code != http.StatusNotFound {
			t.Fatalf("status = %d, want 404 body=%s", rec.Code, rec.Body.String())
		}
		if mgr.calls != 0 {
			t.Fatal("cross-tenant request should not invoke telemetry gateway")
		}
	})

	t.Run("stale_offline_computer_returns_503", func(t *testing.T) {
		offlineComputer := onlineComputer
		offlineComputer.LastSeenAt = &stale
		mgr := &fakeSystemTelemetryManager{snapshot: sampleInternalTelemetryEnvelope(1)}
		app := &App{
			logger:                  slog.Default(),
			localModelRuntimeReader: &fakeLocalModelRuntimeReader{computer: offlineComputer},
			localModelTelemetry:     mgr,
		}
		rec := callSnapshot(app, "tenant_1", "actor_owner", "tenant_1")
		if rec.Code != http.StatusServiceUnavailable {
			t.Fatalf("status = %d, want 503 body=%s", rec.Code, rec.Body.String())
		}
		if !strings.Contains(rec.Body.String(), "LOCAL_COMPUTER_OFFLINE") {
			t.Fatalf("body = %s, want LOCAL_COMPUTER_OFFLINE", rec.Body.String())
		}
	})

	t.Run("gateway_error_mappings", func(t *testing.T) {
		for _, tc := range []struct {
			err  error
			want int
			code string
		}{
			{roomagent.ErrLocalModelTelemetryUnsupported, http.StatusConflict, "LOCAL_MODEL_TELEMETRY_UNSUPPORTED"},
			{roomagent.ErrLocalModelTelemetryTimeout, http.StatusGatewayTimeout, "LOCAL_MODEL_TELEMETRY_TIMEOUT"},
			{roomagent.ErrLocalModelTelemetryUnavailable, http.StatusServiceUnavailable, "LOCAL_MODEL_TELEMETRY_UNAVAILABLE"},
			{roomagent.ErrLocalComputerOffline, http.StatusServiceUnavailable, "LOCAL_COMPUTER_OFFLINE"},
		} {
			app := &App{
				logger:                  slog.Default(),
				localModelRuntimeReader: &fakeLocalModelRuntimeReader{computer: onlineComputer},
				localModelTelemetry:     &fakeSystemTelemetryManager{snapshotErr: tc.err},
			}
			rec := callSnapshot(app, "tenant_1", "actor_owner", "tenant_1")
			if rec.Code != tc.want || !strings.Contains(rec.Body.String(), tc.code) {
				t.Fatalf("err=%v: got %d %s, want %d %s", tc.err, rec.Code, rec.Body.String(), tc.want, tc.code)
			}
		}
	})

	t.Run("owner_receives_server_stamped_view_with_cached_name_enrichment_and_null_history_gaps", func(t *testing.T) {
		lookup := &fakeTelemetryNameLookup{
			agents: map[string]string{"tenant_1:agent_1": "Code Reviewer"},
			rooms:  map[string]string{"tenant_1:actor_owner:room_9": "Engineering"},
		}
		app := &App{
			logger:                  slog.Default(),
			localModelRuntimeReader: &fakeLocalModelRuntimeReader{computer: onlineComputer},
			localModelTelemetry:     &fakeSystemTelemetryManager{snapshot: sampleInternalTelemetryEnvelope(5)},
			telemetryNameLookup:     lookup,
		}

		rec1 := callSnapshot(app, "tenant_1", "actor_owner", "tenant_1")
		if rec1.Code != http.StatusOK {
			t.Fatalf("status = %d, want 200 body=%s", rec1.Code, rec1.Body.String())
		}
		var view httpapi.LocalModelTelemetryView
		if err := json.Unmarshal(rec1.Body.Bytes(), &view); err != nil {
			t.Fatal(err)
		}
		if !view.ViewerIsOwner || view.Revision != 5 {
			t.Fatalf("unexpected header fields: %+v", view)
		}
		if view.Computer.Name != "TeamHub Studio" || view.Computer.Status != httpapi.LocalModelTelemetryComputerOnline ||
			view.Snapshot.Computer.Name != "TeamHub Studio" || view.Snapshot.Computer.Arch != "arm64" {
			t.Fatalf("authoritative computer stamping failed: view=%+v snap=%+v", view.Computer, view.Snapshot.Computer)
		}
		if len(view.Snapshot.History.DecodeTokS) != 2 || view.Snapshot.History.DecodeTokS[0] != nil || view.Snapshot.History.DecodeTokS[1] == nil {
			t.Fatalf("history null gap lost: %+v", view.Snapshot.History.DecodeTokS)
		}
		if len(view.Snapshot.RecentRequests) != 1 ||
			view.Snapshot.RecentRequests[0].AgentName == nil || *view.Snapshot.RecentRequests[0].AgentName != "Code Reviewer" ||
			view.Snapshot.RecentRequests[0].RoomName == nil || *view.Snapshot.RecentRequests[0].RoomName != "Engineering" {
			t.Fatalf("request name enrichment failed: %+v", view.Snapshot.RecentRequests)
		}

		// Second call within cache TTL reuses cached names without repeating lookups.
		rec2 := callSnapshot(app, "tenant_1", "actor_owner", "tenant_1")
		if rec2.Code != http.StatusOK {
			t.Fatalf("second status = %d", rec2.Code)
		}
		if lookup.agentCalls.Load() != 1 || lookup.roomCalls.Load() != 1 {
			t.Fatalf("expected 1 agent & 1 room lookup, got agent=%d room=%d", lookup.agentCalls.Load(), lookup.roomCalls.Load())
		}
	})

	t.Run("name_lookup_errors_fail_open_without_failing_snapshot", func(t *testing.T) {
		lookup := &fakeTelemetryNameLookup{
			agentErr: errors.New("db unavailable"),
			roomErr:  errors.New("db unavailable"),
		}
		app := &App{
			logger:                  slog.Default(),
			localModelRuntimeReader: &fakeLocalModelRuntimeReader{computer: onlineComputer},
			localModelTelemetry:     &fakeSystemTelemetryManager{snapshot: sampleInternalTelemetryEnvelope(6)},
			telemetryNameLookup:     lookup,
		}
		rec := callSnapshot(app, "tenant_1", "actor_owner", "tenant_1")
		if rec.Code != http.StatusOK {
			t.Fatalf("status = %d, want 200 body=%s", rec.Code, rec.Body.String())
		}
		var view httpapi.LocalModelTelemetryView
		if err := json.Unmarshal(rec.Body.Bytes(), &view); err != nil {
			t.Fatal(err)
		}
		if view.Snapshot.RecentRequests[0].AgentName != nil ||
			view.Snapshot.RecentRequests[0].RoomName != nil ||
			view.Snapshot.RecentRequests[0].RoomId != nil {
			t.Fatalf("expected omitted agent name and redacted room_id/room_name on error, got %+v", view.Snapshot.RecentRequests[0])
		}
	})

	t.Run("non_member_owner_redacts_private_room_name_and_id", func(t *testing.T) {
		lookup := &fakeTelemetryNameLookup{
			agents: map[string]string{"tenant_1:agent_1": "Workspace Agent"},
			rooms:  map[string]string{"tenant_1:actor_member:room_9": "Private Room"},
		}
		app := &App{
			logger:                  slog.Default(),
			localModelRuntimeReader: &fakeLocalModelRuntimeReader{computer: onlineComputer},
			localModelTelemetry:     &fakeSystemTelemetryManager{snapshot: sampleInternalTelemetryEnvelope(7)},
			telemetryNameLookup:     lookup,
		}
		rec := callSnapshot(app, "tenant_1", "actor_owner", "tenant_1")
		if rec.Code != http.StatusOK {
			t.Fatalf("status = %d, want 200 body=%s", rec.Code, rec.Body.String())
		}
		var view httpapi.LocalModelTelemetryView
		if err := json.Unmarshal(rec.Body.Bytes(), &view); err != nil {
			t.Fatal(err)
		}
		row := view.Snapshot.RecentRequests[0]
		if row.AgentName == nil || *row.AgentName != "Workspace Agent" {
			t.Fatalf("expected agent name to still resolve, got %+v", row)
		}
		if row.RoomName != nil || row.RoomId != nil {
			t.Fatalf("expected unauthorized private room_id and room_name to be redacted, got room_id=%v room_name=%v", row.RoomId, row.RoomName)
		}
	})

	t.Run("room_name_cache_is_scoped_per_viewer_within_same_tenant", func(t *testing.T) {
		ownerAComputer := onlineComputer
		ownerAComputer.ComputerID = "computer_a"
		ownerAComputer.Owner = agentruntimestate.LocalComputerOwner{TenantID: "tenant_1", OwnerActorID: "actor_a"}

		ownerBComputer := onlineComputer
		ownerBComputer.ComputerID = "computer_b"
		ownerBComputer.Owner = agentruntimestate.LocalComputerOwner{TenantID: "tenant_1", OwnerActorID: "actor_b"}

		lookup := &fakeTelemetryNameLookup{
			agents: map[string]string{"tenant_1:agent_1": "Workspace Agent"},
			rooms:  map[string]string{"tenant_1:actor_a:room_9": "Executive Private"},
		}
		app := &App{
			logger:              slog.Default(),
			telemetryNameLookup: lookup,
		}

		// Owner A (an active member of room_9) populates the room cache first.
		viewA, err := app.projectLocalModelTelemetryView(context.Background(), ownerAComputer, *sampleInternalTelemetryEnvelope(8), now)
		if err != nil {
			t.Fatalf("owner A projection failed: %v", err)
		}
		rowA := viewA.Snapshot.RecentRequests[0]
		if rowA.RoomId == nil || *rowA.RoomId != "room_9" || rowA.RoomName == nil || *rowA.RoomName != "Executive Private" {
			t.Fatalf("expected owner A member to see room_9 name, got %+v", rowA)
		}

		// Owner B in the same tenant (NOT a member of room_9) queries on the same App instance.
		viewB, err := app.projectLocalModelTelemetryView(context.Background(), ownerBComputer, *sampleInternalTelemetryEnvelope(9), now)
		if err != nil {
			t.Fatalf("owner B projection failed: %v", err)
		}
		rowB := viewB.Snapshot.RecentRequests[0]
		if rowB.RoomId != nil || rowB.RoomName != nil {
			t.Fatalf("cached room name leaked across viewers in same tenant: room_id=%v room_name=%v", rowB.RoomId, rowB.RoomName)
		}
		if lookup.roomCalls.Load() != 2 {
			t.Fatalf("expected separate viewer-scoped room lookups (2), got %d", lookup.roomCalls.Load())
		}
	})
}

func TestStreamLocalComputerLocalModelTelemetryRelaysEventsAndCancelsUpstream(t *testing.T) {
	gin.SetMode(gin.TestMode)
	now := time.Now().UTC()
	seen := now.Add(-5 * time.Second)
	computer := agentruntimestate.LocalComputer{
		ComputerID:  "computer_1",
		DisplayName: "TeamHub Studio",
		Platform:    "darwin",
		Status:      "online",
		LastSeenAt:  &seen,
		Owner:       agentruntimestate.LocalComputerOwner{TenantID: "tenant_1", OwnerActorID: "actor_owner"},
	}

	envJSON, err := json.Marshal(sampleInternalTelemetryEnvelope(11))
	if err != nil {
		t.Fatal(err)
	}
	upstreamClosed := make(chan struct{}, 1)
	pr, pw := io.Pipe()

	go func() {
		defer func() {
			_ = pw.Close()
			select {
			case upstreamClosed <- struct{}{}:
			default:
			}
		}()
		_, _ = io.WriteString(pw, "event: telemetry.snapshot\ndata: "+string(envJSON)+"\n\n")
		_, _ = io.WriteString(pw, "event: telemetry.status\ndata: {\"computer_id\":\"computer_1\",\"status\":\"offline\",\"code\":\"LOCAL_COMPUTER_OFFLINE\",\"message\":\"disconnected\"}\n\n")
	}()

	app := &App{
		logger:                  slog.Default(),
		localModelRuntimeReader: &fakeLocalModelRuntimeReader{computer: computer},
		localModelTelemetry: &fakeSystemTelemetryManager{
			streamFn: func(_ context.Context, _ roomagent.SystemTelemetryTarget) (*http.Response, error) {
				return &http.Response{
					StatusCode: http.StatusOK,
					Header:     http.Header{"Content-Type": []string{"text/event-stream"}},
					Body:       pr,
				}, nil
			},
		},
		telemetryNameLookup: &fakeTelemetryNameLookup{
			agents: map[string]string{"tenant_1:agent_1": "Code Reviewer"},
			rooms:  map[string]string{"tenant_1:actor_owner:room_9": "Engineering"},
		},
	}

	rec := httptest.NewRecorder()
	c, _ := gin.CreateTestContext(rec)
	c.Request = httptest.NewRequest(http.MethodGet, "/v0/tenants/tenant_1/local-computers/computer_1/local-model-telemetry/stream", nil)
	c.Params = gin.Params{
		{Key: "tenantId", Value: "tenant_1"},
		{Key: "computerId", Value: "computer_1"},
	}
	c.Set(principalKey, principal{
		Session: store.GetActiveSessionRow{HumanTenantID: "tenant_1", HumanActorID: "actor_owner"},
	})

	app.streamLocalComputerLocalModelTelemetry(c)

	if rec.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200", rec.Code)
	}
	if ct := rec.Header().Get("Content-Type"); ct != "text/event-stream" {
		t.Fatalf("Content-Type = %q, want text/event-stream", ct)
	}
	if xab := rec.Header().Get("X-Accel-Buffering"); xab != "no" {
		t.Fatalf("X-Accel-Buffering = %q, want no", xab)
	}
	body := rec.Body.String()
	if !strings.Contains(body, "event: telemetry.snapshot\ndata: ") {
		t.Fatalf("missing snapshot event in SSE body: %s", body)
	}
	if !strings.Contains(body, `"name":"TeamHub Studio"`) || !strings.Contains(body, `"agent_name":"Code Reviewer"`) || !strings.Contains(body, `"room_name":"Engineering"`) {
		t.Fatalf("missing server-stamped metadata or enriched names in SSE snapshot: %s", body)
	}
	if !strings.Contains(body, "event: telemetry.status\ndata: ") || !strings.Contains(body, `"LOCAL_COMPUTER_OFFLINE"`) {
		t.Fatalf("missing status event in SSE body: %s", body)
	}
	select {
	case <-upstreamClosed:
	case <-time.After(time.Second):
		t.Fatal("upstream body did not close")
	}
}

func TestProjectLocalModelTelemetryViewStaysOnlinePast60sWithFreshEnvelope(t *testing.T) {
	now := time.Date(2026, 12, 14, 12, 5, 0, 0, time.UTC)
	staleDBLastSeen := now.Add(-90 * time.Second)
	freshObservedAt := now.Add(-1 * time.Second)

	computer := agentruntimestate.LocalComputer{
		ComputerID:  "computer_1",
		DisplayName: "TeamHub Studio",
		Platform:    "darwin",
		Status:      "online",
		LastSeenAt:  &staleDBLastSeen,
		Owner:       agentruntimestate.LocalComputerOwner{TenantID: "tenant_1", OwnerActorID: "actor_owner"},
	}
	env := sampleInternalTelemetryEnvelope(42)
	env.ObservedAt = freshObservedAt
	env.Snapshot.ObservedAt = freshObservedAt
	env.Snapshot.Computer.LastSeenAt = &freshObservedAt

	app := &App{logger: slog.Default()}
	view, err := app.projectLocalModelTelemetryView(context.Background(), computer, *env, now)
	if err != nil {
		t.Fatalf("projectLocalModelTelemetryView failed: %v", err)
	}
	if view.Computer.Status != httpapi.LocalModelTelemetryComputerOnline {
		t.Fatalf("view.Computer.Status = %q, want online", view.Computer.Status)
	}
	if view.Snapshot.Computer.Status != httpapi.LocalModelTelemetryComputerOnline {
		t.Fatalf("view.Snapshot.Computer.Status = %q, want online", view.Snapshot.Computer.Status)
	}
	if view.Computer.LastSeenAt == nil || !view.Computer.LastSeenAt.Equal(freshObservedAt) {
		t.Fatalf("view.Computer.LastSeenAt = %v, want %v", view.Computer.LastSeenAt, freshObservedAt)
	}
	if view.Snapshot.Computer.LastSeenAt == nil || !view.Snapshot.Computer.LastSeenAt.Equal(freshObservedAt) {
		t.Fatalf("view.Snapshot.Computer.LastSeenAt = %v, want %v", view.Snapshot.Computer.LastSeenAt, freshObservedAt)
	}

	// Verify small forward clock skew on envelope.ObservedAt clamps to now and still stays online.
	skewedEnv := sampleInternalTelemetryEnvelope(43)
	skewed := now.Add(250 * time.Millisecond)
	skewedEnv.ObservedAt = skewed
	skewedEnv.Snapshot.ObservedAt = skewed
	skewedEnv.Snapshot.Computer.LastSeenAt = &skewed
	skewedView, err := app.projectLocalModelTelemetryView(context.Background(), computer, *skewedEnv, now)
	if err != nil {
		t.Fatalf("projectLocalModelTelemetryView (skewed) failed: %v", err)
	}
	if skewedView.Computer.Status != httpapi.LocalModelTelemetryComputerOnline {
		t.Fatalf("skewedView.Computer.Status = %q, want online", skewedView.Computer.Status)
	}
	if skewedView.Computer.LastSeenAt == nil || !skewedView.Computer.LastSeenAt.Equal(now) {
		t.Fatalf("skewedView.Computer.LastSeenAt = %v, want clamped %v", skewedView.Computer.LastSeenAt, now)
	}

	// Verify genuinely stale frame (>60s old on both DB and envelope) flips offline.
	staleEnv := sampleInternalTelemetryEnvelope(44)
	veryOld := now.Add(-120 * time.Second)
	staleEnv.ObservedAt = veryOld
	staleEnv.Snapshot.ObservedAt = veryOld
	staleEnv.Snapshot.Computer.LastSeenAt = &veryOld
	staleView, err := app.projectLocalModelTelemetryView(context.Background(), computer, *staleEnv, now)
	if err != nil {
		t.Fatalf("projectLocalModelTelemetryView (stale) failed: %v", err)
	}
	if staleView.Computer.Status != httpapi.LocalModelTelemetryComputerOffline {
		t.Fatalf("staleView.Computer.Status = %q, want offline", staleView.Computer.Status)
	}
}
