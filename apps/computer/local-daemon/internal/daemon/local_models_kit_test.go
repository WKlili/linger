package daemon

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"log/slog"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/localmodels"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/protocol"
	wire "github.com/simplexai-labs/linger/contracts-go/runnergateway"
)

type kitRecordingStream struct {
	mu     sync.Mutex
	events []protocol.Event
}

func (s *kitRecordingStream) Receive(context.Context) (protocol.Command, error) {
	return protocol.Command{}, io.EOF
}

func (s *kitRecordingStream) Send(_ context.Context, event protocol.Event) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.events = append(s.events, event)
	return nil
}

func (s *kitRecordingStream) Close() error { return nil }

func (s *kitRecordingStream) eventsSnapshot() []protocol.Event {
	s.mu.Lock()
	defer s.mu.Unlock()
	return append([]protocol.Event(nil), s.events...)
}

type fakeLocalModelsKitUpdater struct {
	mu                sync.Mutex
	status            localmodels.KitUpdateStatus
	listeners         []func(localmodels.KitUpdateStatus)
	checkCalls        []localmodels.KitCheckOptions
	applyCalls        []localmodels.KitApplyOptions
	rollbackCalls     int
	dismissCalls      int
	setAutoUpdateVals []bool
	setAutoUpdateErr  error
	blockCh           chan struct{}
	doneCh            chan struct{}
}

func (f *fakeLocalModelsKitUpdater) Status() localmodels.KitUpdateStatus {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.status
}

func (f *fakeLocalModelsKitUpdater) OnStatus(fn func(localmodels.KitUpdateStatus)) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.listeners = append(f.listeners, fn)
}

func (f *fakeLocalModelsKitUpdater) emit(status localmodels.KitUpdateStatus) {
	f.mu.Lock()
	f.status = status
	listeners := append([]func(localmodels.KitUpdateStatus){}, f.listeners...)
	f.mu.Unlock()
	for _, fn := range listeners {
		fn(status)
	}
}

func (f *fakeLocalModelsKitUpdater) Check(_ context.Context, opts localmodels.KitCheckOptions) (localmodels.KitUpdateStatus, error) {
	f.mu.Lock()
	f.checkCalls = append(f.checkCalls, opts)
	block := f.blockCh
	done := f.doneCh
	f.mu.Unlock()
	if block != nil {
		<-block
	}
	next := localmodels.KitUpdateStatus{
		State:            localmodels.KitUpdateStateUpToDate,
		CurrentVersion:   "0.2.0",
		CurrentOrigin:    localmodels.KitOriginBundled,
		AutoCheckEnabled: true,
	}
	f.emit(next)
	if done != nil {
		close(done)
	}
	return next, nil
}

func (f *fakeLocalModelsKitUpdater) Apply(_ context.Context, opts localmodels.KitApplyOptions) (localmodels.KitUpdateStatus, error) {
	f.mu.Lock()
	f.applyCalls = append(f.applyCalls, opts)
	block := f.blockCh
	done := f.doneCh
	f.mu.Unlock()
	if block != nil {
		<-block
	}
	next := localmodels.KitUpdateStatus{
		State:            localmodels.KitUpdateStateUpToDate,
		CurrentVersion:   "0.3.0",
		CurrentOrigin:    localmodels.KitOriginActive,
		AutoCheckEnabled: true,
	}
	f.emit(next)
	if done != nil {
		close(done)
	}
	return next, nil
}

func (f *fakeLocalModelsKitUpdater) Rollback(_ context.Context) (localmodels.KitUpdateStatus, error) {
	f.mu.Lock()
	f.rollbackCalls++
	done := f.doneCh
	f.mu.Unlock()
	next := localmodels.KitUpdateStatus{
		State:            localmodels.KitUpdateStateRolledBack,
		CurrentVersion:   "0.2.0",
		CurrentOrigin:    localmodels.KitOriginBundled,
		RolledBackFrom:   "0.3.0",
		RolledBackTo:     "0.2.0",
		AutoCheckEnabled: true,
	}
	f.emit(next)
	if done != nil {
		close(done)
	}
	return next, nil
}

func (f *fakeLocalModelsKitUpdater) Dismiss() localmodels.KitUpdateStatus {
	f.mu.Lock()
	f.dismissCalls++
	f.mu.Unlock()
	next := localmodels.KitUpdateStatus{
		State:            localmodels.KitUpdateStateIdle,
		CurrentVersion:   "0.2.0",
		CurrentOrigin:    localmodels.KitOriginBundled,
		AutoCheckEnabled: true,
	}
	f.emit(next)
	return next
}

func (f *fakeLocalModelsKitUpdater) SetAutoUpdateEnabled(enabled bool) (localmodels.KitUpdateStatus, error) {
	f.mu.Lock()
	f.setAutoUpdateVals = append(f.setAutoUpdateVals, enabled)
	err := f.setAutoUpdateErr
	next := f.status
	if err == nil {
		next.AutoUpdateEnabled = enabled
		f.status = next
	}
	f.mu.Unlock()
	if err != nil {
		return next, err
	}
	f.emit(next)
	return next, nil
}

func TestPublishLocalModelsKitFeatureGateAndThrottling(t *testing.T) {
	now := time.Date(2026, 12, 6, 10, 0, 0, 0, time.UTC)
	stream := &kitRecordingStream{}
	updater := &fakeLocalModelsKitUpdater{
		status: localmodels.KitUpdateStatus{
			State:            localmodels.KitUpdateStateAvailable,
			CurrentVersion:   "0.1.0",
			CurrentOrigin:    localmodels.KitOriginBundled,
			AvailableVersion: "0.2.0",
			AutoCheckEnabled: true,
		},
	}
	d := &Daemon{
		computerID:      "computer-1",
		protocolVersion: protocol.Version,
		now:             func() time.Time { return now },
	}
	d.SetLocalModelsKitUpdater(updater)

	// Without the welcome feature, nothing is sent on the wire.
	d.setLocalModelsKitStream(stream, false)
	d.publishCurrentLocalModelsKit()
	updater.emit(localmodels.KitUpdateStatus{State: localmodels.KitUpdateStateDownloading, DownloadBytes: 100, DownloadedBytes: 10, AutoCheckEnabled: true})
	if got := len(stream.eventsSnapshot()); got != 0 {
		t.Fatalf("expected 0 events when feature is disabled, got %d", got)
	}

	// Enabling the feature pushes initial status on welcome.
	updater.emit(localmodels.KitUpdateStatus{
		State:            localmodels.KitUpdateStateAvailable,
		CurrentVersion:   "0.1.0",
		CurrentOrigin:    localmodels.KitOriginBundled,
		AvailableVersion: "0.2.0",
		AutoCheckEnabled: true,
	})
	d.setLocalModelsKitStream(stream, true)
	d.publishCurrentLocalModelsKit()
	if got := len(stream.eventsSnapshot()); got != 1 {
		t.Fatalf("expected 1 initial event, got %d", got)
	}

	// First downloading tick publishes immediately (state change).
	now = now.Add(100 * time.Millisecond)
	updater.emit(localmodels.KitUpdateStatus{State: localmodels.KitUpdateStateDownloading, DownloadBytes: 1000, DownloadedBytes: 100, SpeedBps: 500, AutoCheckEnabled: true})
	if got := len(stream.eventsSnapshot()); got != 2 {
		t.Fatalf("expected 2 events on transition to downloading, got %d", got)
	}

	// Second downloading tick within 1.5s throttle window is suppressed.
	now = now.Add(500 * time.Millisecond)
	updater.emit(localmodels.KitUpdateStatus{State: localmodels.KitUpdateStateDownloading, DownloadBytes: 1000, DownloadedBytes: 300, SpeedBps: 500, AutoCheckEnabled: true})
	if got := len(stream.eventsSnapshot()); got != 2 {
		t.Fatalf("expected downloading tick within throttle window to be suppressed, got %d", got)
	}

	// Third downloading tick after 1.5s publishes.
	now = now.Add(1100 * time.Millisecond)
	updater.emit(localmodels.KitUpdateStatus{State: localmodels.KitUpdateStateDownloading, DownloadBytes: 1000, DownloadedBytes: 700, SpeedBps: 500, AutoCheckEnabled: true})
	if got := len(stream.eventsSnapshot()); got != 3 {
		t.Fatalf("expected downloading tick after throttle window to publish, got %d", got)
	}

	// Transition to verifying flushes immediately even inside throttle window.
	now = now.Add(100 * time.Millisecond)
	updater.emit(localmodels.KitUpdateStatus{State: localmodels.KitUpdateStateVerifying, AutoCheckEnabled: true})
	events := stream.eventsSnapshot()
	if got := len(events); got != 4 {
		t.Fatalf("expected immediate flush on state change to verifying, got %d", got)
	}

	var frame wire.RunnerLocalModelsKit
	if err := json.Unmarshal(events[3].Payload, &frame); err != nil {
		t.Fatalf("unmarshal frame: %v", err)
	}
	if frame.Revision != 4 || frame.Status.State != "verifying" || frame.Type != wire.TypeRunnerLocalModelsKit {
		t.Fatalf("unexpected frame: %+v", frame)
	}
}

func TestHandleLocalModelsKitCommandDispatchAndValidation(t *testing.T) {
	now := time.Date(2026, 12, 6, 10, 0, 0, 0, time.UTC)
	makeCmd := func(t *testing.T, req wire.CapabilityLocalModelsKitExecute) protocol.Command {
		t.Helper()
		payload, err := json.Marshal(req)
		if err != nil {
			t.Fatal(err)
		}
		return protocol.Command{
			Type:            protocol.CommandCapabilityLocalModelsKit,
			CommandID:       req.CommandID,
			RunnerID:        req.RunnerID,
			TenantID:        req.TenantID,
			OwnerActorID:    req.OwnerActorID,
			ConnectionEpoch: req.ConnectionEpoch,
			Payload:         payload,
		}
	}
	baseReq := func(action string) wire.CapabilityLocalModelsKitExecute {
		return wire.CapabilityLocalModelsKitExecute{
			ProtocolVersion: protocol.Version,
			CommandID:       "cmd-1",
			RunnerID:        "computer-1",
			TenantID:        "tenant-1",
			OwnerActorID:    "owner-1",
			ConnectionEpoch: 1,
			ExpiresAt:       now.Add(time.Minute).Format(time.RFC3339Nano),
			Type:            wire.TypeExecute,
			Kind:            wire.KindLocalModelsKit,
			Action:          action,
		}
	}

	t.Run("dismiss settles synchronously and returns updated status", func(t *testing.T) {
		stream := &kitRecordingStream{}
		updater := &fakeLocalModelsKitUpdater{
			status: localmodels.KitUpdateStatus{State: localmodels.KitUpdateStateFailed, ErrorCode: "download_failed", AutoCheckEnabled: true},
		}
		d := &Daemon{
			computerID:      "computer-1",
			protocolVersion: protocol.Version,
			owners:          []ComputerOwner{{TenantID: "tenant-1", OwnerActorID: "owner-1"}},
			now:             func() time.Time { return now },
		}
		d.SetLocalModelsKitUpdater(updater)
		d.setLocalModelsKitStream(stream, true)

		if err := d.handleLocalModelsKitCommand(t.Context(), stream, makeCmd(t, baseReq("dismiss"))); err != nil {
			t.Fatalf("handle dismiss: %v", err)
		}
		events := stream.eventsSnapshot()
		var accepted *wire.CapabilityLocalModelsKitAccepted
		for _, ev := range events {
			if ev.Type == protocol.EventCapabilityLocalModelsKitAccepted {
				var frame wire.CapabilityLocalModelsKitAccepted
				if err := json.Unmarshal(ev.Payload, &frame); err != nil {
					t.Fatal(err)
				}
				accepted = &frame
			}
		}
		if accepted == nil || accepted.Status == nil || accepted.Status.State != "idle" {
			t.Fatalf("expected accepted dismiss with idle status, got %+v", accepted)
		}
	})

	t.Run("apply fast-acks and rejects concurrent action as in-progress", func(t *testing.T) {
		stream := &kitRecordingStream{}
		blockCh := make(chan struct{})
		doneCh := make(chan struct{})
		updater := &fakeLocalModelsKitUpdater{
			status:  localmodels.KitUpdateStatus{State: localmodels.KitUpdateStateAvailable, CurrentVersion: "0.1.0", CurrentOrigin: localmodels.KitOriginBundled, AvailableVersion: "0.2.0", AutoCheckEnabled: true},
			blockCh: blockCh,
			doneCh:  doneCh,
		}
		d := &Daemon{
			computerID:      "computer-1",
			protocolVersion: protocol.Version,
			owners:          []ComputerOwner{{TenantID: "tenant-1", OwnerActorID: "owner-1"}},
			now:             func() time.Time { return now },
		}
		d.SetLocalModelsKitUpdater(updater)
		d.setLocalModelsKitStream(stream, true)

		force := true
		req := baseReq("apply")
		req.ForceRetry = &force
		req.Channel = "stable"
		if err := d.handleLocalModelsKitCommand(t.Context(), stream, makeCmd(t, req)); err != nil {
			t.Fatalf("handle apply: %v", err)
		}

		// Second request while first is still running must be refused.
		req2 := baseReq("check")
		req2.CommandID = "cmd-2"
		if err := d.handleLocalModelsKitCommand(t.Context(), stream, makeCmd(t, req2)); err != nil {
			t.Fatalf("handle concurrent check: %v", err)
		}

		close(blockCh)
		<-doneCh

		events := stream.eventsSnapshot()
		var sawAccepted, sawRefused bool
		for _, ev := range events {
			if ev.Type == protocol.EventCapabilityLocalModelsKitAccepted && ev.CommandID == "cmd-1" {
				var accepted wire.CapabilityLocalModelsKitAccepted
				if err := json.Unmarshal(ev.Payload, &accepted); err != nil {
					t.Fatal(err)
				}
				if accepted.Status != nil {
					t.Fatalf("expected async apply ack to omit pre-action status, got %+v", accepted.Status)
				}
				sawAccepted = true
			}
			if ev.Type == protocol.EventCapabilityLocalModelsKitRefused && ev.CommandID == "cmd-2" {
				var refused wire.CapabilityLocalModelsKitRefused
				if err := json.Unmarshal(ev.Payload, &refused); err != nil {
					t.Fatal(err)
				}
				if refused.Refusal.Code != kitRefusalInProgress {
					t.Fatalf("expected KIT_UPDATE_IN_PROGRESS, got %s", refused.Refusal.Code)
				}
				sawRefused = true
			}
		}
		if !sawAccepted || !sawRefused {
			t.Fatalf("expected accepted=%v and refused=%v", sawAccepted, sawRefused)
		}
		updater.mu.Lock()
		defer updater.mu.Unlock()
		if len(updater.applyCalls) != 1 || !updater.applyCalls[0].ForceRetry || updater.applyCalls[0].Channel != "stable" {
			t.Fatalf("unexpected applyCalls: %+v", updater.applyCalls)
		}
	})

	t.Run("rollback refused when current origin is not active", func(t *testing.T) {
		stream := &kitRecordingStream{}
		updater := &fakeLocalModelsKitUpdater{
			status: localmodels.KitUpdateStatus{State: localmodels.KitUpdateStateUpToDate, CurrentVersion: "0.1.0", CurrentOrigin: localmodels.KitOriginBundled, AutoCheckEnabled: true},
		}
		d := &Daemon{
			computerID:      "computer-1",
			protocolVersion: protocol.Version,
			owners:          []ComputerOwner{{TenantID: "tenant-1", OwnerActorID: "owner-1"}},
			now:             func() time.Time { return now },
		}
		d.SetLocalModelsKitUpdater(updater)
		d.setLocalModelsKitStream(stream, true)

		if err := d.handleLocalModelsKitCommand(t.Context(), stream, makeCmd(t, baseReq("rollback"))); err != nil {
			t.Fatalf("handle rollback: %v", err)
		}
		events := stream.eventsSnapshot()
		if len(events) != 1 || events[0].Type != protocol.EventCapabilityLocalModelsKitRefused {
			t.Fatalf("expected 1 refused event, got %+v", events)
		}
		var refused wire.CapabilityLocalModelsKitRefused
		if err := json.Unmarshal(events[0].Payload, &refused); err != nil {
			t.Fatal(err)
		}
		if refused.Refusal.Code != kitRefusalNoRollbackTarget {
			t.Fatalf("expected KIT_NO_ROLLBACK_TARGET, got %s", refused.Refusal.Code)
		}
	})

	t.Run("non-owner command refused", func(t *testing.T) {
		stream := &kitRecordingStream{}
		updater := &fakeLocalModelsKitUpdater{
			status: localmodels.KitUpdateStatus{State: localmodels.KitUpdateStateIdle, AutoCheckEnabled: true},
		}
		d := &Daemon{
			computerID:      "computer-1",
			protocolVersion: protocol.Version,
			owners:          []ComputerOwner{{TenantID: "tenant-1", OwnerActorID: "owner-1"}},
			now:             func() time.Time { return now },
		}
		d.SetLocalModelsKitUpdater(updater)
		d.setLocalModelsKitStream(stream, true)

		req := baseReq("check")
		req.OwnerActorID = "other-actor"
		if err := d.handleLocalModelsKitCommand(t.Context(), stream, makeCmd(t, req)); err != nil {
			t.Fatalf("handle non-owner: %v", err)
		}
		events := stream.eventsSnapshot()
		if len(events) != 1 || events[0].Type != protocol.EventCapabilityLocalModelsKitRefused {
			t.Fatalf("expected 1 refused event, got %+v", events)
		}
	})

	t.Run("logs local_models_kit.action_received on accepted kit commands", func(t *testing.T) {
		var logBuf bytes.Buffer
		prev := slog.Default()
		slog.SetDefault(slog.New(slog.NewJSONHandler(&logBuf, nil)))
		defer slog.SetDefault(prev)

		stream := &kitRecordingStream{}
		updater := &fakeLocalModelsKitUpdater{
			status: localmodels.KitUpdateStatus{State: localmodels.KitUpdateStateIdle, CurrentVersion: "0.2.0", CurrentOrigin: localmodels.KitOriginBundled, AutoCheckEnabled: true},
			doneCh: make(chan struct{}),
		}
		d := &Daemon{
			computerID:      "computer-1",
			protocolVersion: protocol.Version,
			owners:          []ComputerOwner{{TenantID: "tenant-1", OwnerActorID: "owner-1"}},
			now:             func() time.Time { return now },
		}
		d.SetLocalModelsKitUpdater(updater)
		d.setLocalModelsKitStream(stream, true)

		req := baseReq("check")
		req.Channel = localmodels.KitChannelStable
		if err := d.handleLocalModelsKitCommand(t.Context(), stream, makeCmd(t, req)); err != nil {
			t.Fatalf("handleLocalModelsKitCommand: %v", err)
		}
		select {
		case <-updater.doneCh:
		case <-time.After(2 * time.Second):
			t.Fatal("timed out waiting for check")
		}
		logged := logBuf.String()
		for _, want := range []string{`"msg":"local_models_kit.action_received"`, `"action":"check"`, `"channel":"stable"`} {
			if !strings.Contains(logged, want) {
				t.Fatalf("expected log %s, got: %s", want, logged)
			}
		}
	})

	t.Run("set_auto_update settles synchronously and enforces validation and env lock", func(t *testing.T) {
		stream := &kitRecordingStream{}
		updater := &fakeLocalModelsKitUpdater{
			status: localmodels.KitUpdateStatus{
				State:             localmodels.KitUpdateStateUpToDate,
				CurrentVersion:    "0.2.0",
				CurrentOrigin:     localmodels.KitOriginActive,
				AutoCheckEnabled:  true,
				AutoUpdateEnabled: true,
			},
		}
		d := &Daemon{
			computerID:      "computer-1",
			protocolVersion: protocol.Version,
			owners:          []ComputerOwner{{TenantID: "tenant-1", OwnerActorID: "owner-1"}},
			now:             func() time.Time { return now },
		}
		d.SetLocalModelsKitUpdater(updater)
		d.setLocalModelsKitStream(stream, true)
		d.localModelsKitAutoUpdate.Store(true)

		// Missing auto_update_enabled -> INVALID_ACTION.
		missingReq := baseReq("set_auto_update")
		missingReq.CommandID = "cmd-auto-missing"
		if err := d.handleLocalModelsKitCommand(t.Context(), stream, makeCmd(t, missingReq)); err != nil {
			t.Fatalf("handle missing auto_update_enabled: %v", err)
		}

		// Valid disable -> accepted with updated status.
		disabled := false
		disableReq := baseReq("set_auto_update")
		disableReq.CommandID = "cmd-auto-disable"
		disableReq.AutoUpdateEnabled = &disabled
		if err := d.handleLocalModelsKitCommand(t.Context(), stream, makeCmd(t, disableReq)); err != nil {
			t.Fatalf("handle disable auto_update: %v", err)
		}

		// Env-forced refusal -> KIT_UPDATE_DISABLED.
		updater.mu.Lock()
		updater.setAutoUpdateErr = localmodels.ErrKitAutoUpdateEnvForced
		updater.mu.Unlock()
		enabled := true
		lockedReq := baseReq("set_auto_update")
		lockedReq.CommandID = "cmd-auto-locked"
		lockedReq.AutoUpdateEnabled = &enabled
		if err := d.handleLocalModelsKitCommand(t.Context(), stream, makeCmd(t, lockedReq)); err != nil {
			t.Fatalf("handle env-forced auto_update: %v", err)
		}

		var sawInvalid, sawAccepted, sawLocked bool
		for _, ev := range stream.eventsSnapshot() {
			switch {
			case ev.Type == protocol.EventCapabilityLocalModelsKitRefused && ev.CommandID == "cmd-auto-missing":
				var refused wire.CapabilityLocalModelsKitRefused
				if err := json.Unmarshal(ev.Payload, &refused); err != nil {
					t.Fatal(err)
				}
				if refused.Refusal.Code != kitRefusalInvalidAction {
					t.Fatalf("expected INVALID_ACTION, got %s", refused.Refusal.Code)
				}
				sawInvalid = true
			case ev.Type == protocol.EventCapabilityLocalModelsKitAccepted && ev.CommandID == "cmd-auto-disable":
				var accepted wire.CapabilityLocalModelsKitAccepted
				if err := json.Unmarshal(ev.Payload, &accepted); err != nil {
					t.Fatal(err)
				}
				if accepted.Status == nil || accepted.Status.AutoUpdateEnabled == nil || *accepted.Status.AutoUpdateEnabled {
					t.Fatalf("expected accepted status with auto_update_enabled=false, got %+v", accepted.Status)
				}
				sawAccepted = true
			case ev.Type == protocol.EventCapabilityLocalModelsKitRefused && ev.CommandID == "cmd-auto-locked":
				var refused wire.CapabilityLocalModelsKitRefused
				if err := json.Unmarshal(ev.Payload, &refused); err != nil {
					t.Fatal(err)
				}
				if refused.Refusal.Code != kitRefusalDisabled {
					t.Fatalf("expected KIT_UPDATE_DISABLED, got %s", refused.Refusal.Code)
				}
				sawLocked = true
			}
		}
		if !sawInvalid || !sawAccepted || !sawLocked {
			t.Fatalf("expected sawInvalid=%v sawAccepted=%v sawLocked=%v", sawInvalid, sawAccepted, sawLocked)
		}
	})

	t.Run("sanitizes oversize maps, gates auto-update fields for legacy peers, and preserves valid UTF-8", func(t *testing.T) {
		in := localmodels.KitUpdateStatus{
			State:            localmodels.KitUpdateStateAvailable,
			CurrentVersion:   "0.1.0",
			CurrentOrigin:    localmodels.KitOriginBundled,
			CurrentEngines:   map[string]string{"polystrata": "0.2.20-poly.9", "": "ignored"},
			AvailableEngines: map[string]string{"llama.cpp": "b5000", "": "ignored"},
			ReleaseNotes: map[string][]string{
				"zh-CN": {"\u4f18\u5316\u63a8\u7406\u901f\u5ea6"},
				"en":    {"Improved inference speed"},
			},
			CheckedAt:            "not-a-timestamp",
			AutoCheckEnabled:     true,
			AutoUpdateEnabled:    true,
			AutoUpdateEnvForced:  true,
			AutoUpdated:          true,
			AutoUpdatedAt:        "2026-12-12T08:00:00Z",
			PreviousVersion:      "0.0.9",
			RollbackAvailable:    true,
			ReleaseNotesURL:      "https://github.com/simplexai-labs/localmodels/releases/tag/v0.2.0",
			AutoUpdateSkipReason: localmodels.KitAutoUpdateSkipRetryBackoff,
			AutoUpdateLastError:  "temporary 503",
		}
		legacyOut := kitUpdateStatusToWire(in, false, false)
		if len(legacyOut.CurrentEngines) != 0 {
			t.Fatalf("expected current_engines stripped for legacy Agent Service, got %s", legacyOut.CurrentEngines)
		}
		if legacyOut.AutoUpdateEnabled != nil ||
			legacyOut.AutoUpdateEnvForced != nil ||
			legacyOut.AutoUpdated != nil ||
			legacyOut.AutoUpdatedAt != "" ||
			legacyOut.PreviousVersion != "" ||
			legacyOut.RollbackAvailable != nil ||
			legacyOut.ReleaseNotesURL != "" ||
			legacyOut.AutoUpdateSkipReason != "" ||
			legacyOut.AutoUpdateLastError != "" {
			t.Fatalf("expected auto-update fields stripped for legacy Agent Service, got %+v", legacyOut)
		}

		out := kitUpdateStatusToWire(in, true, true)
		if out.CheckedAt != "" {
			t.Fatalf("expected invalid timestamp omitted, got %q", out.CheckedAt)
		}
		if out.AutoUpdateEnabled == nil || !*out.AutoUpdateEnabled ||
			out.AutoUpdateEnvForced == nil || !*out.AutoUpdateEnvForced ||
			out.AutoUpdated == nil || !*out.AutoUpdated ||
			out.AutoUpdatedAt != "2026-12-12T08:00:00Z" ||
			out.PreviousVersion != "0.0.9" ||
			out.RollbackAvailable == nil || !*out.RollbackAvailable ||
			out.ReleaseNotesURL != "https://github.com/simplexai-labs/localmodels/releases/tag/v0.2.0" ||
			out.AutoUpdateSkipReason != localmodels.KitAutoUpdateSkipRetryBackoff ||
			out.AutoUpdateLastError != "temporary 503" {
			t.Fatalf("unexpected auto-update wire fields: %+v", out)
		}
		var currentEngines map[string]string
		if err := json.Unmarshal(out.CurrentEngines, &currentEngines); err != nil {
			t.Fatalf("unmarshal current_engines: %v", err)
		}
		if len(currentEngines) != 1 || currentEngines["polystrata"] != "0.2.20-poly.9" {
			t.Fatalf("unexpected current_engines: %+v", currentEngines)
		}
		var engines map[string]string
		if err := json.Unmarshal(out.AvailableEngines, &engines); err != nil {
			t.Fatalf("unmarshal engines: %v", err)
		}
		if len(engines) != 1 || engines["llama.cpp"] != "b5000" {
			t.Fatalf("unexpected engines: %+v", engines)
		}
		var notes map[string][]string
		if err := json.Unmarshal(out.ReleaseNotes, &notes); err != nil {
			t.Fatalf("unmarshal notes: %v", err)
		}
		if len(notes["zh-CN"]) != 1 || notes["zh-CN"][0] != "\u4f18\u5316\u63a8\u7406\u901f\u5ea6" {
			t.Fatalf("unexpected zh-CN notes: %+v", notes)
		}
	})
}
