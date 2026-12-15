package daemon

import (
	"context"
	"encoding/json"
	"sync"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/localmodels"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/protocol"
	wire "github.com/simplexai-labs/linger/contracts-go/runnergateway"
)

type telemetryStubStream struct {
	mu   sync.Mutex
	sent []protocol.Event
}

func (s *telemetryStubStream) Receive(ctx context.Context) (protocol.Command, error) {
	<-ctx.Done()
	return protocol.Command{}, ctx.Err()
}

func (s *telemetryStubStream) Send(_ context.Context, event protocol.Event) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.sent = append(s.sent, event)
	return nil
}

func (s *telemetryStubStream) Close() error { return nil }

func (s *telemetryStubStream) sentEvents() []protocol.Event {
	s.mu.Lock()
	defer s.mu.Unlock()
	out := make([]protocol.Event, len(s.sent))
	copy(out, s.sent)
	return out
}

type spySystemTelemetryProvider struct {
	mu           sync.Mutex
	subscribes   []struct{ ttl, interval time.Duration }
	unsubscribes int
}

func (s *spySystemTelemetryProvider) Subscribe(leaseTTL time.Duration, interval time.Duration) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.subscribes = append(s.subscribes, struct{ ttl, interval time.Duration }{ttl: leaseTTL, interval: interval})
}

func (s *spySystemTelemetryProvider) Unsubscribe() {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.unsubscribes++
}

func TestDaemonSystemTelemetryLeaseFeatureGateAndPublish(t *testing.T) {
	spy := &spySystemTelemetryProvider{}
	stream := &telemetryStubStream{}
	d := &Daemon{
		protocolVersion: protocol.Version,
		computerID:      "comp-1",
		welcomeSeen:     true,
		connectionEpoch: 7,
		systemTelemetry: spy,
	}

	// Subscribe before welcome negotiated system_telemetry must be ignored.
	subPayload, err := json.Marshal(wire.CapabilitySystemTelemetrySubscribe{
		Type:            wire.TypeCapabilitySystemTelemetrySubscribe,
		ProtocolVersion: protocol.Version,
		CommandID:       "cmd-1",
		RunnerID:        "comp-1",
		ConnectionEpoch: 7,
		LeaseTtlMs:      30000,
	})
	if err != nil {
		t.Fatal(err)
	}
	if err := d.handleSystemTelemetrySubscribe(stream, protocol.Command{
		Type:            protocol.CommandCapabilitySystemTelemetrySubscribe,
		ConnectionEpoch: 7,
		Payload:         subPayload,
	}); err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if len(spy.subscribes) != 0 {
		t.Fatalf("expected subscribe ignored without service feature, got %d", len(spy.subscribes))
	}

	// Activate stream with system_telemetry service feature.
	d.connectionMu.Lock()
	d.systemTelemetryStream = stream
	d.systemTelemetryEpoch = 7
	d.connectionMu.Unlock()

	interval := uint64(1000)
	subPayload, _ = json.Marshal(wire.CapabilitySystemTelemetrySubscribe{
		Type:            wire.TypeCapabilitySystemTelemetrySubscribe,
		ProtocolVersion: protocol.Version,
		CommandID:       "cmd-2",
		RunnerID:        "comp-1",
		ConnectionEpoch: 7,
		LeaseTtlMs:      30000,
		IntervalMs:      &interval,
	})
	if err := d.handleSystemTelemetrySubscribe(stream, protocol.Command{
		Type:            protocol.CommandCapabilitySystemTelemetrySubscribe,
		ConnectionEpoch: 7,
		Payload:         subPayload,
	}); err != nil {
		t.Fatalf("subscribe failed: %v", err)
	}
	if len(spy.subscribes) != 1 || spy.subscribes[0].ttl != 30*time.Second || spy.subscribes[0].interval != time.Second {
		t.Fatalf("unexpected subscribes: %+v", spy.subscribes)
	}

	// Publish two frames and check monotonic revision.
	d.PublishSystemTelemetry(localmodels.TelemetryUpdate{
		Status: localmodels.TelemetryStatusOk,
		Snapshot: &wire.LocalModelTelemetrySnapshot{
			SchemaVersion: "2.0",
			ObservedAt:    "2026-12-13T00:00:00Z",
			EngineState:   "idle",
		},
	})
	d.PublishSystemTelemetry(localmodels.TelemetryUpdate{
		Status: localmodels.TelemetryStatusOk,
		Snapshot: &wire.LocalModelTelemetrySnapshot{
			SchemaVersion: "2.0",
			ObservedAt:    "2026-12-13T00:00:01Z",
			EngineState:   "idle",
		},
	})
	sent := stream.sentEvents()
	if len(sent) != 2 || sent[0].Type != protocol.EventSystemTelemetry || sent[0].Revision != 1 || sent[1].Revision != 2 {
		t.Fatalf("unexpected published telemetry frames: %+v", sent)
	}

	// Unsubscribe stops collection.
	unsubPayload, _ := json.Marshal(wire.CapabilitySystemTelemetryUnsubscribe{
		Type:            wire.TypeCapabilitySystemTelemetryUnsubscribe,
		ProtocolVersion: protocol.Version,
		CommandID:       "cmd-3",
		RunnerID:        "comp-1",
		ConnectionEpoch: 7,
	})
	if err := d.handleSystemTelemetryUnsubscribe(stream, protocol.Command{
		Type:            protocol.CommandCapabilitySystemTelemetryUnsubscribe,
		ConnectionEpoch: 7,
		Payload:         unsubPayload,
	}); err != nil {
		t.Fatalf("unsubscribe failed: %v", err)
	}
	if spy.unsubscribes != 1 {
		t.Fatalf("expected 1 unsubscribe, got %d", spy.unsubscribes)
	}

	// Clearing diagnostics stream on disconnect must also call Unsubscribe.
	d.clearDiagnosticsStream(stream)
	if spy.unsubscribes != 2 {
		t.Fatalf("expected disconnect to trigger unsubscribe, got %d", spy.unsubscribes)
	}
}
