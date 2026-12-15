package roomagent

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"
)

func TestHTTPGatewayForwardsLocalModelActionAndReadsTheAnswer(t *testing.T) {
	answer := `{"request_id":"request_1","outcome":"accepted"}`
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost || r.URL.Path != "/v1/tenants/tenant_1/owners/actor_owner/local-computers/computer_1/local-model-actions" {
			t.Fatalf("%s %s", r.Method, r.URL.Path)
		}
		var body map[string]any
		if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
			t.Fatal(err)
		}
		unloadFirst, _ := body["unload_first"].([]any)
		if len(body) != 5 || body["request_id"] != "request_1" || body["action"] != "load" || body["model_id"] != "qwen3-4b:Q4_K_M" ||
			len(unloadFirst) != 1 || unloadFirst[0] != "gemma-3:Q4" || body["expires_at"] != "2026-11-13T10:00:00Z" {
			t.Fatalf("body=%v", body)
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(answer))
	}))
	t.Cleanup(server.Close)
	gateway, err := NewHTTPGateway(server.URL, "service-secret", server.Client())
	if err != nil {
		t.Fatal(err)
	}
	command := LocalModelActionCommand{
		TenantID: "tenant_1", OwnerActorID: "actor_owner", ComputerID: "computer_1", RequestID: "request_1",
		Action: "load", ModelID: "qwen3-4b:Q4_K_M", UnloadFirst: []string{"gemma-3:Q4"},
		ExpiresAt: time.Date(2026, 11, 13, 18, 0, 0, 0, time.FixedZone("CST", 8*3600)),
	}
	refusal, err := gateway.ActOnLocalModels(context.Background(), command)
	if err != nil || refusal != nil {
		t.Fatalf("accepted answer read as refusal=%+v err=%v", refusal, err)
	}
	answer = `{"request_id":"request_1","outcome":"refused","refusal":{"code":"LOAD_NO_ROOM","pool":"gpu:1","need_bytes":10,"free_bytes":4}}`
	refusal, err = gateway.ActOnLocalModels(context.Background(), command)
	if err != nil || refusal == nil || refusal.Code != "LOAD_NO_ROOM" || refusal.Pool != "gpu:1" ||
		refusal.NeedBytes == nil || *refusal.NeedBytes != 10 || refusal.FreeBytes == nil || *refusal.FreeBytes != 4 {
		t.Fatalf("refusal=%+v err=%v", refusal, err)
	}
	answer = `{"request_id":"request_other","outcome":"accepted"}`
	if refusal, err = gateway.ActOnLocalModels(context.Background(), command); err == nil {
		t.Fatalf("an answer to another request was accepted: %+v", refusal)
	}
}

func TestHTTPGatewayMapsLocalModelActionFailures(t *testing.T) {
	for _, test := range []struct {
		status int
		body   string
		want   error
	}{
		{http.StatusNotFound, `{"error":{"code":"LOCAL_COMPUTER_NOT_FOUND","message":"x","request_id":"r"}}`, ErrLocalComputerNotFound},
		{http.StatusConflict, `{"error":{"code":"LOCAL_MODELS_UNSUPPORTED","message":"x","request_id":"r"}}`, ErrLocalModelsUnsupported},
		{http.StatusServiceUnavailable, `{"error":{"code":"LOCAL_COMPUTER_OFFLINE","message":"x","request_id":"r"}}`, ErrLocalComputerOffline},
		{http.StatusServiceUnavailable, `{"error":{"code":"LOCAL_MODELS_ACTION_TIMEOUT","message":"x","request_id":"r"}}`, ErrLocalModelsTimeout},
	} {
		server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(test.status)
			_, _ = w.Write([]byte(test.body))
		}))
		gateway, err := NewHTTPGateway(server.URL, "service-secret", server.Client())
		if err != nil {
			t.Fatal(err)
		}
		_, err = gateway.ActOnLocalModels(context.Background(), LocalModelActionCommand{
			TenantID: "tenant_1", OwnerActorID: "actor_owner", ComputerID: "computer_1", RequestID: "request_1",
			Action: "unload", ModelID: "qwen3-4b:Q4_K_M", ExpiresAt: time.Now(),
		})
		server.Close()
		if !errors.Is(err, test.want) {
			t.Fatalf("status %d: err=%v want %v", test.status, err, test.want)
		}
	}
}

func TestHTTPGatewayLocalModelsClientOverridesShortBaseTimeout(t *testing.T) {
	if localModelsActionRequestTimeout <= 30*time.Second {
		t.Fatalf("localModelsActionRequestTimeout = %v, want headroom above 30s action lifetime", localModelsActionRequestTimeout)
	}
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		time.Sleep(40 * time.Millisecond)
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"request_id":"request_1","outcome":"accepted"}`))
	}))
	t.Cleanup(server.Close)
	shortClient := server.Client()
	shortClient.Timeout = 10 * time.Millisecond
	gateway, err := NewHTTPGateway(server.URL, "service-secret", shortClient)
	if err != nil {
		t.Fatal(err)
	}
	refusal, err := gateway.ActOnLocalModels(context.Background(), LocalModelActionCommand{
		TenantID: "tenant_1", OwnerActorID: "actor_owner", ComputerID: "computer_1", RequestID: "request_1",
		Action: "load", ModelID: "qwen3-4b:Q4_K_M", ExpiresAt: time.Now().Add(30 * time.Second),
	})
	if err != nil || refusal != nil {
		t.Fatalf("ActOnLocalModels with dedicated timeout failed: refusal=%+v err=%v", refusal, err)
	}
}

func TestHTTPGatewayCloseApps(t *testing.T) {
	const snapshot = "0123456789abcdef0123456789abcdef"
	const app = "app_0123456789abcdef"
	command := LocalModelsCloseAppsCommand{
		TenantID: "tenant_1", OwnerActorID: "actor_owner", ComputerID: "computer_1",
		SnapshotID: snapshot, AppIDs: []string{app}, Mode: "graceful",
	}
	for _, tc := range []struct {
		name     string
		status   int
		body     string
		wantCode string
	}{
		{"success", http.StatusOK, `{"computer_id":"computer_1","snapshot_id":"0123456789abcdef0123456789abcdef","mode":"graceful","all_closed":false,"results":[{"app_id":"app_0123456789abcdef","status":"still_running"}]}`, ""},
		{"wrong_computer", http.StatusOK, `{"computer_id":"computer_2","snapshot_id":"0123456789abcdef0123456789abcdef","mode":"graceful","all_closed":true,"results":[]}`, "LOCAL_MODEL_ACTION_FAILED"},
		{"stale", http.StatusConflict, `{"error":{"code":"CLOSE_APPS_SNAPSHOT_STALE","message":"expired","request_id":"r"}}`, "CLOSE_APPS_SNAPSHOT_STALE"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if r.Method != http.MethodPost || r.URL.Path != "/v1/tenants/tenant_1/owners/actor_owner/local-computers/computer_1/local-models/close-apps" {
					t.Errorf("unexpected request: %s %s", r.Method, r.URL.Path)
				}
				var body map[string]any
				if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
					t.Error(err)
				}
				ids, _ := body["app_ids"].([]any)
				if len(body) != 3 || body["snapshot_id"] != snapshot || body["mode"] != "graceful" || len(ids) != 1 || ids[0] != app {
					t.Errorf("unexpected request body: %v", body)
				}
				w.Header().Set("Content-Type", "application/json")
				w.WriteHeader(tc.status)
				_, _ = w.Write([]byte(tc.body))
			}))
			t.Cleanup(server.Close)
			gateway, err := NewHTTPGateway(server.URL, "test", server.Client())
			if err != nil {
				t.Fatal(err)
			}
			result, err := gateway.CloseLocalModelsApps(t.Context(), command)
			if tc.wantCode != "" {
				var refused *LocalModelsCloseAppsError
				if !errors.As(err, &refused) || refused.Code != tc.wantCode {
					t.Fatalf("err=%v, want %s", err, tc.wantCode)
				}
				return
			}
			if err != nil || len(result.Results) != 1 || result.Results[0].AppId != app || result.Results[0].Status != "still_running" {
				t.Fatalf("result=%+v, err=%v", result, err)
			}
		})
	}
}
