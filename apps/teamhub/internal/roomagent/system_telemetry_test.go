package roomagent

import (
	"context"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

func TestHTTPGatewayGetsLocalModelTelemetrySnapshot(t *testing.T) {
	payload := `{
		"computer_id": "computer_1",
		"revision": 4,
		"observed_at": "2026-12-13T16:10:00Z",
		"snapshot": {
			"schema_version": "2.0",
			"observed_at": "2026-12-13T16:10:00Z",
			"computer": {
				"id": "computer_1",
				"name": "Mac Studio",
				"os": "darwin",
				"arch": "arm64",
				"status": "online"
			},
			"engine_state": "generating",
			"loaded_models": [],
			"speed": {"decode_now_tok_s": 82.4},
			"session_totals": {
				"requests": 2,
				"prompt_tokens": 1200,
				"reused_tokens": 900,
				"output_tokens": 300,
				"prompt_ms": 400,
				"decode_ms": 3600
			},
			"context_fill": {
				"total_tokens": 32768,
				"cached_tokens": 900,
				"reading_tokens": 0,
				"answer_tokens": 150,
				"free_tokens": 31718,
				"utilization_pct": 3.2,
				"source": "live"
			},
			"hardware": {
				"unified_memory": true,
				"gpu": {"count": 1},
				"cpu": {},
				"memory": {"pressure": "normal"},
				"disk": {}
			},
			"bottleneck": {"code": "healthy", "severity": "ok", "summary": "Healthy"},
			"history": {
				"decode_tok_s": [null, 82.4],
				"prefill_tok_s": [],
				"gpu_util_pct": [],
				"vram_used_bytes": [],
				"gpu_temp_c": [],
				"gpu_power_w": [],
				"pcie_rx_mb_s": [],
				"cpu_util_pct": [],
				"disk_read_mb_s": [],
				"ram_used_bytes": []
			},
			"recent_requests": [],
			"provenance": {
				"engine": "live",
				"speed": "live",
				"context_fill": "live",
				"gpu": "measured",
				"pcie": "unavailable",
				"cpu": "measured",
				"memory": "measured",
				"disk": "measured",
				"requests": "live"
			}
		}
	}`
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodGet || r.URL.Path != "/v1/tenants/tenant_1/owners/actor_1/local-computers/computer_1/local-model-telemetry" {
			t.Fatalf("unexpected request: %s %s", r.Method, r.URL.Path)
		}
		if r.Header.Get("Authorization") != "Bearer service-secret" {
			t.Fatalf("missing auth header: %q", r.Header.Get("Authorization"))
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(payload))
	}))
	t.Cleanup(server.Close)

	gateway, err := NewHTTPGateway(server.URL, "service-secret", server.Client())
	if err != nil {
		t.Fatal(err)
	}
	env, err := gateway.GetLocalComputerLocalModelTelemetry(context.Background(), SystemTelemetryTarget{
		TenantID:     "tenant_1",
		OwnerActorID: "actor_1",
		ComputerID:   "computer_1",
	})
	if err != nil {
		t.Fatalf("GetLocalComputerLocalModelTelemetry failed: %v", err)
	}
	if env.Revision != 4 || env.ComputerId != "computer_1" {
		t.Fatalf("unexpected envelope identity: %+v", env)
	}
	if env.Snapshot.Speed.DecodeNowTokS == nil || *env.Snapshot.Speed.DecodeNowTokS != 82.4 {
		t.Fatalf("unexpected decode speed: %+v", env.Snapshot.Speed)
	}
	if len(env.Snapshot.History.DecodeTokS) != 2 || env.Snapshot.History.DecodeTokS[0] != nil || env.Snapshot.History.DecodeTokS[1] == nil {
		t.Fatalf("expected null gap preservation in history series: %+v", env.Snapshot.History.DecodeTokS)
	}
}

func TestHTTPGatewayMapsLocalModelTelemetryErrors(t *testing.T) {
	cases := []struct {
		status int
		body   string
		want   error
	}{
		{http.StatusNotFound, `{"error":{"code":"LOCAL_COMPUTER_NOT_FOUND","message":"x","request_id":"r"}}`, ErrLocalComputerNotFound},
		{http.StatusConflict, `{"error":{"code":"LOCAL_MODEL_TELEMETRY_UNSUPPORTED","message":"x","request_id":"r"}}`, ErrLocalModelTelemetryUnsupported},
		{http.StatusGatewayTimeout, `{"error":{"code":"LOCAL_MODEL_TELEMETRY_TIMEOUT","message":"x","request_id":"r"}}`, ErrLocalModelTelemetryTimeout},
		{http.StatusServiceUnavailable, `{"error":{"code":"LOCAL_COMPUTER_OFFLINE","message":"x","request_id":"r"}}`, ErrLocalComputerOffline},
		{http.StatusServiceUnavailable, `{"error":{"code":"LOCAL_MODEL_TELEMETRY_UNAVAILABLE","message":"x","request_id":"r"}}`, ErrLocalModelTelemetryUnavailable},
	}

	for _, tc := range cases {
		server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(tc.status)
			_, _ = w.Write([]byte(tc.body))
		}))
		gateway, err := NewHTTPGateway(server.URL, "service-secret", server.Client())
		if err != nil {
			server.Close()
			t.Fatal(err)
		}
		target := SystemTelemetryTarget{TenantID: "tenant_1", OwnerActorID: "actor_1", ComputerID: "computer_1"}
		_, err = gateway.GetLocalComputerLocalModelTelemetry(context.Background(), target)
		if !errors.Is(err, tc.want) {
			server.Close()
			t.Fatalf("snapshot status %d: err=%v want %v", tc.status, err, tc.want)
		}
		_, err = gateway.StreamLocalComputerLocalModelTelemetry(context.Background(), target)
		server.Close()
		if !errors.Is(err, tc.want) {
			t.Fatalf("stream status %d: err=%v want %v", tc.status, err, tc.want)
		}
	}
}

func TestHTTPGatewayStreamsLocalModelTelemetryWithoutClientTimeout(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/v1/tenants/tenant_1/owners/actor_1/local-computers/computer_1/local-model-telemetry/stream" {
			t.Fatalf("unexpected path: %s", r.URL.Path)
		}
		if r.Header.Get("Accept") != "text/event-stream" {
			t.Fatalf("missing SSE accept header: %q", r.Header.Get("Accept"))
		}
		w.Header().Set("Content-Type", "text/event-stream")
		w.WriteHeader(http.StatusOK)
		flusher, _ := w.(http.Flusher)
		time.Sleep(30 * time.Millisecond)
		_, _ = io.WriteString(w, "event: telemetry.status\ndata: {\"status\":\"offline\"}\n\n")
		if flusher != nil {
			flusher.Flush()
		}
	}))
	t.Cleanup(server.Close)

	shortClient := server.Client()
	shortClient.Timeout = 10 * time.Millisecond
	gateway, err := NewHTTPGateway(server.URL, "service-secret", shortClient)
	if err != nil {
		t.Fatal(err)
	}
	resp, err := gateway.StreamLocalComputerLocalModelTelemetry(context.Background(), SystemTelemetryTarget{
		TenantID:     "tenant_1",
		OwnerActorID: "actor_1",
		ComputerID:   "computer_1",
	})
	if err != nil {
		t.Fatalf("StreamLocalComputerLocalModelTelemetry failed: %v", err)
	}
	defer func() { _ = resp.Body.Close() }()
	body, err := io.ReadAll(resp.Body)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(body), "event: telemetry.status") {
		t.Fatalf("unexpected stream body: %s", string(body))
	}
}
