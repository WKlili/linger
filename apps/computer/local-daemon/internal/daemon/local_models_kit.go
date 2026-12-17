package daemon

import (
	"context"
	"encoding/json"
	"errors"
	"log/slog"
	"sort"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/transport"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/localmodels"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/protocol"
	wire "github.com/simplexai-labs/linger/contracts-go/runnergateway"
)

// serviceFeatureLocalModelsKitUpdate in runner.welcome's service_features says
// the Agent Service accepts runner.local_models_kit status frames and sends
// local_models_kit commands. Older Agent Services close the connection on
// unknown frames with 1002.
const serviceFeatureLocalModelsKitUpdate = "local_models_kit_update"

// serviceFeatureLocalModelsKitCurrentEngines in runner.welcome's
// service_features says the Agent Service accepts current_engines on
// LocalModelsKitUpdateStatus. Older Agent Services enforce
// additionalProperties: false and close the connection with 1002 on unknown
// fields.
const serviceFeatureLocalModelsKitCurrentEngines = "local_models_kit_current_engines"

// serviceFeatureLocalModelsKitAutoUpdate in runner.welcome's service_features
// says the Agent Service accepts silent auto-update preference and audit fields
// on LocalModelsKitUpdateStatus and sends set_auto_update commands.
const serviceFeatureLocalModelsKitAutoUpdate = "local_models_kit_auto_update"

const localModelsKitDownloadThrottle = 1500 * time.Millisecond

const (
	kitRefusalDisabled         = "KIT_UPDATE_DISABLED"
	kitRefusalInProgress       = "KIT_UPDATE_IN_PROGRESS"
	kitRefusalNoRollbackTarget = "KIT_NO_ROLLBACK_TARGET"
	kitRefusalInvalidAction    = "INVALID_ACTION"
)

// LocalModelsKitUpdater manages decoupled localmodels kit updates on this Computer.
type LocalModelsKitUpdater interface {
	Status() localmodels.KitUpdateStatus
	OnStatus(fn func(localmodels.KitUpdateStatus))
	Check(ctx context.Context, opts localmodels.KitCheckOptions) (localmodels.KitUpdateStatus, error)
	Apply(ctx context.Context, opts localmodels.KitApplyOptions) (localmodels.KitUpdateStatus, error)
	Rollback(ctx context.Context) (localmodels.KitUpdateStatus, error)
	Dismiss() localmodels.KitUpdateStatus
	SetAutoUpdateEnabled(enabled bool) (localmodels.KitUpdateStatus, error)
}

// SetLocalModelsKitUpdater attaches the localmodels kit updater and subscribes
// to its status transitions. Call before Run.
func (d *Daemon) SetLocalModelsKitUpdater(updater LocalModelsKitUpdater) {
	d.localModelsKitMu.Lock()
	d.localModelsKit = updater
	d.localModelsKitMu.Unlock()
	if updater != nil {
		updater.OnStatus(func(status localmodels.KitUpdateStatus) {
			d.PublishLocalModelsKit(status)
		})
	}
}

func (d *Daemon) localModelsKitUpdater() LocalModelsKitUpdater {
	d.localModelsKitMu.Lock()
	defer d.localModelsKitMu.Unlock()
	return d.localModelsKit
}

func (d *Daemon) currentKitTime() time.Time {
	if d.now != nil {
		return d.now().UTC()
	}
	return time.Now().UTC()
}

// setLocalModelsKitStream updates the live stream used to publish
// runner.local_models_kit status frames and resets download throttle state for
// the new connection.
func (d *Daemon) setLocalModelsKitStream(stream transport.Stream, enabled bool) {
	d.localModelsKitUpdate.Store(enabled)
	if !enabled {
		d.localModelsKitCurrentEngines.Store(false)
		d.localModelsKitAutoUpdate.Store(false)
	}
	d.connectionMu.Lock()
	if enabled {
		d.localModelsKitStream = stream
	} else {
		d.localModelsKitStream = nil
	}
	d.connectionMu.Unlock()

	d.localModelsKitMu.Lock()
	d.localModelsKitLastState = ""
	d.localModelsKitLastSent = time.Time{}
	d.localModelsKitMu.Unlock()
}

// publishCurrentLocalModelsKit pushes the updater's current status once after
// runner.welcome enables local_models_kit_update.
func (d *Daemon) publishCurrentLocalModelsKit() {
	if !d.localModelsKitUpdate.Load() {
		return
	}
	updater := d.localModelsKitUpdater()
	if updater == nil {
		return
	}
	d.PublishLocalModelsKit(updater.Status())
}

// PublishLocalModelsKit sends one runner.local_models_kit status frame on the
// live connection when its Agent Service announced local_models_kit_update.
// State changes publish immediately; consecutive downloading ticks are throttled.
func (d *Daemon) PublishLocalModelsKit(status localmodels.KitUpdateStatus) {
	d.localModelsKitMu.Lock()
	defer d.localModelsKitMu.Unlock()
	if !d.localModelsKitUpdate.Load() {
		return
	}
	d.connectionMu.Lock()
	stream := d.localModelsKitStream
	d.connectionMu.Unlock()
	if stream == nil {
		return
	}

	now := d.currentKitTime()
	if status.State == localmodels.KitUpdateStateDownloading &&
		d.localModelsKitLastState == localmodels.KitUpdateStateDownloading &&
		!d.localModelsKitLastSent.IsZero() &&
		now.Sub(d.localModelsKitLastSent) < localModelsKitDownloadThrottle {
		return
	}

	d.localModelsKitRevision++
	d.localModelsKitLastState = status.State
	d.localModelsKitLastSent = now

	wireStatus := kitUpdateStatusToWire(status, d.localModelsKitCurrentEngines.Load(), d.localModelsKitAutoUpdate.Load())
	ts := now.Format(time.RFC3339Nano)
	frame := wire.RunnerLocalModelsKit{
		Type:            wire.TypeRunnerLocalModelsKit,
		ProtocolVersion: d.protocolVersion,
		RunnerID:        d.computerID,
		SentAt:          ts,
		Revision:        d.localModelsKitRevision,
		ObservedAt:      ts,
		Status:          wireStatus,
	}
	payload, err := json.Marshal(frame)
	if err == nil {
		err = stream.Send(context.Background(), protocol.Event{
			Type:            protocol.EventLocalModelsKit,
			ProtocolVersion: d.protocolVersion,
			RunnerID:        d.computerID,
			Revision:        d.localModelsKitRevision,
			SentAt:          now,
			Payload:         payload,
		})
	}
	if err != nil {
		slog.Warn("local_models_kit.status_not_sent", "revision", d.localModelsKitRevision, "error", err)
	}
}

func (d *Daemon) acceptsLocalModelsKit(stream transport.Stream) bool {
	if !d.localModelsKitUpdate.Load() {
		return false
	}
	d.connectionMu.Lock()
	defer d.connectionMu.Unlock()
	return d.localModelsKitStream != nil && d.localModelsKitStream == stream
}

func (d *Daemon) handleLocalModelsKitCommand(ctx context.Context, stream transport.Stream, command protocol.Command) error {
	var request wire.CapabilityLocalModelsKitExecute
	if err := json.Unmarshal(command.Payload, &request); err != nil {
		return errors.New("invalid localmodels kit command")
	}
	expiresAt, err := time.Parse(time.RFC3339Nano, request.ExpiresAt)
	if err != nil {
		return errors.New("invalid localmodels kit command expiry")
	}
	if !expiresAt.After(d.currentKitTime()) {
		slog.Info("local_models_kit.command_expired", "action", request.Action)
		return nil
	}

	if request.RunnerID != d.computerID || !d.ownedBy(request.TenantID, request.OwnerActorID) {
		slog.Warn("local_models_kit.command_rejected", "reason", "owner", "action", request.Action)
		return d.sendLocalModelsKitRefused(ctx, stream, request, wire.LocalModelsKitActionRefusal{
			Code:   kitRefusalInvalidAction,
			Detail: "the command does not name this Computer's owner",
		})
	}
	if !d.acceptsLocalModelsKit(stream) {
		slog.Warn("local_models_kit.command_rejected", "reason", "service_features", "action", request.Action)
		return d.sendLocalModelsKitRefused(ctx, stream, request, wire.LocalModelsKitActionRefusal{
			Code:   kitRefusalDisabled,
			Detail: "the Agent Service did not announce local_models_kit_update on this connection",
		})
	}
	if refusal := validateLocalModelsKitRequest(request); refusal != nil {
		slog.Warn("local_models_kit.command_rejected", "reason", "shape", "action", request.Action)
		return d.sendLocalModelsKitRefused(ctx, stream, request, *refusal)
	}

	updater := d.localModelsKitUpdater()
	if updater == nil {
		return d.sendLocalModelsKitRefused(ctx, stream, request, wire.LocalModelsKitActionRefusal{
			Code:   kitRefusalDisabled,
			Detail: "localmodels kit updates are not configured on this Computer",
		})
	}

	forceRetry := request.ForceRetry != nil && *request.ForceRetry
	slog.Info("local_models_kit.action_received",
		"action", request.Action,
		"channel", request.Channel,
		"force_retry", forceRetry,
	)

	if request.Action == "dismiss" {
		current := updater.Status()
		if current.State == localmodels.KitUpdateStateDisabled {
			return d.sendLocalModelsKitRefused(ctx, stream, request, wire.LocalModelsKitActionRefusal{
				Code:   kitRefusalDisabled,
				Detail: "localmodels kit updates are disabled on this Computer",
			})
		}
		updated := updater.Dismiss()
		wireStatus := kitUpdateStatusToWire(updated, d.localModelsKitCurrentEngines.Load(), d.localModelsKitAutoUpdate.Load())
		return d.sendLocalModelsKitAccepted(ctx, stream, request, &wireStatus)
	}

	if request.Action == "set_auto_update" {
		updated, err := updater.SetAutoUpdateEnabled(*request.AutoUpdateEnabled)
		if err != nil {
			code := kitRefusalInvalidAction
			if errors.Is(err, localmodels.ErrKitUpdateDisabled) || errors.Is(err, localmodels.ErrKitAutoUpdateEnvForced) {
				code = kitRefusalDisabled
			}
			return d.sendLocalModelsKitRefused(ctx, stream, request, wire.LocalModelsKitActionRefusal{
				Code:   code,
				Detail: err.Error(),
			})
		}
		wireStatus := kitUpdateStatusToWire(updated, d.localModelsKitCurrentEngines.Load(), d.localModelsKitAutoUpdate.Load())
		return d.sendLocalModelsKitAccepted(ctx, stream, request, &wireStatus)
	}

	d.localModelsKitActionMu.Lock()
	current := updater.Status()
	if current.State == localmodels.KitUpdateStateDisabled {
		d.localModelsKitActionMu.Unlock()
		return d.sendLocalModelsKitRefused(ctx, stream, request, wire.LocalModelsKitActionRefusal{
			Code:   kitRefusalDisabled,
			Detail: "localmodels kit updates are disabled on this Computer",
		})
	}
	if d.localModelsKitActionInFlight || isKitUpdateBusyState(current.State) {
		d.localModelsKitActionMu.Unlock()
		return d.sendLocalModelsKitRefused(ctx, stream, request, wire.LocalModelsKitActionRefusal{
			Code:   kitRefusalInProgress,
			Detail: "another localmodels kit update operation is already in progress",
		})
	}
	if request.Action == "rollback" && current.CurrentOrigin != localmodels.KitOriginActive {
		d.localModelsKitActionMu.Unlock()
		return d.sendLocalModelsKitRefused(ctx, stream, request, wire.LocalModelsKitActionRefusal{
			Code:   kitRefusalNoRollbackTarget,
			Detail: "no previous localmodels kit is available for rollback",
		})
	}
	d.localModelsKitActionInFlight = true
	d.localModelsKitActionMu.Unlock()

	channel := request.Channel
	action := request.Action

	// Run against context.Background so a brief WebSocket reconnect does not
	// abort an in-progress download or swap; KitUpdater binds operations to its
	// own daemon-lifecycle context for clean shutdown cancellation.
	go func() {
		defer func() {
			d.localModelsKitActionMu.Lock()
			d.localModelsKitActionInFlight = false
			d.localModelsKitActionMu.Unlock()
		}()
		var runErr error
		switch action {
		case "check":
			_, runErr = updater.Check(context.Background(), localmodels.KitCheckOptions{
				Channel:    channel,
				ForceRetry: forceRetry,
			})
		case "apply":
			_, runErr = updater.Apply(context.Background(), localmodels.KitApplyOptions{
				Channel:    channel,
				ForceRetry: forceRetry,
			})
		case "rollback":
			_, runErr = updater.Rollback(context.Background())
		}
		if runErr != nil && !errors.Is(runErr, context.Canceled) {
			slog.Warn("local_models_kit.action_failed", "action", action, "error", runErr)
		}
	}()

	// Omit pre-action status on async acks; KitUpdater.OnStatus streams
	// monotonic-revision runner.local_models_kit frames as the operation runs.
	return d.sendLocalModelsKitAccepted(ctx, stream, request, nil)
}

func validateLocalModelsKitRequest(request wire.CapabilityLocalModelsKitExecute) *wire.LocalModelsKitActionRefusal {
	switch request.Action {
	case "check", "apply":
		if request.AutoUpdateEnabled != nil {
			return &wire.LocalModelsKitActionRefusal{
				Code:   kitRefusalInvalidAction,
				Detail: "auto_update_enabled is only valid for set_auto_update",
			}
		}
		if request.Channel != "" && request.Channel != localmodels.KitChannelStable && request.Channel != localmodels.KitChannelNext {
			return &wire.LocalModelsKitActionRefusal{
				Code:   kitRefusalInvalidAction,
				Detail: "channel must be stable or next",
			}
		}
		return nil
	case "rollback", "dismiss":
		if request.Channel != "" || request.ForceRetry != nil || request.AutoUpdateEnabled != nil {
			return &wire.LocalModelsKitActionRefusal{
				Code:   kitRefusalInvalidAction,
				Detail: "channel, force_retry, and auto_update_enabled are not valid for rollback or dismiss",
			}
		}
		return nil
	case "set_auto_update":
		if request.Channel != "" || request.ForceRetry != nil || request.AutoUpdateEnabled == nil {
			return &wire.LocalModelsKitActionRefusal{
				Code:   kitRefusalInvalidAction,
				Detail: "set_auto_update requires auto_update_enabled and forbids channel or force_retry",
			}
		}
		return nil
	default:
		return &wire.LocalModelsKitActionRefusal{
			Code:   kitRefusalInvalidAction,
			Detail: "unsupported localmodels kit action",
		}
	}
}

func isKitUpdateBusyState(state localmodels.KitUpdateState) bool {
	switch state {
	case localmodels.KitUpdateStateChecking,
		localmodels.KitUpdateStateDownloading,
		localmodels.KitUpdateStateVerifying,
		localmodels.KitUpdateStateWaitingForJobs,
		localmodels.KitUpdateStateActivating:
		return true
	default:
		return false
	}
}

func (d *Daemon) sendLocalModelsKitAccepted(
	ctx context.Context,
	stream transport.Stream,
	request wire.CapabilityLocalModelsKitExecute,
	status *wire.LocalModelsKitUpdateStatus,
) error {
	frame := wire.CapabilityLocalModelsKitAccepted{
		ProtocolVersion: d.protocolVersion,
		CommandID:       request.CommandID,
		RunnerID:        request.RunnerID,
		TenantID:        request.TenantID,
		OwnerActorID:    request.OwnerActorID,
		ConnectionEpoch: request.ConnectionEpoch,
		ExpiresAt:       request.ExpiresAt,
		Type:            wire.TypeExecuted,
		Kind:            wire.KindLocalModelsKit,
		Action:          request.Action,
		Outcome:         wire.OutcomeAccepted,
		Status:          status,
	}
	payload, err := json.Marshal(frame)
	if err != nil {
		return err
	}
	return stream.Send(ctx, protocol.Event{
		Type:            protocol.EventCapabilityLocalModelsKitAccepted,
		CommandID:       request.CommandID,
		ProtocolVersion: d.protocolVersion,
		TenantID:        request.TenantID,
		RunnerID:        request.RunnerID,
		OwnerActorID:    request.OwnerActorID,
		ConnectionEpoch: request.ConnectionEpoch,
		SentAt:          d.currentKitTime(),
		Payload:         payload,
	})
}

func (d *Daemon) sendLocalModelsKitRefused(
	ctx context.Context,
	stream transport.Stream,
	request wire.CapabilityLocalModelsKitExecute,
	refusal wire.LocalModelsKitActionRefusal,
) error {
	refusal.Detail = clampUTF8String(refusal.Detail, 1000)
	frame := wire.CapabilityLocalModelsKitRefused{
		ProtocolVersion: d.protocolVersion,
		CommandID:       request.CommandID,
		RunnerID:        request.RunnerID,
		TenantID:        request.TenantID,
		OwnerActorID:    request.OwnerActorID,
		ConnectionEpoch: request.ConnectionEpoch,
		ExpiresAt:       request.ExpiresAt,
		Type:            wire.TypeExecuted,
		Kind:            wire.KindLocalModelsKit,
		Action:          request.Action,
		Outcome:         wire.OutcomeRefused,
		Refusal:         refusal,
	}
	payload, err := json.Marshal(frame)
	if err != nil {
		return err
	}
	return stream.Send(ctx, protocol.Event{
		Type:            protocol.EventCapabilityLocalModelsKitRefused,
		CommandID:       request.CommandID,
		ProtocolVersion: d.protocolVersion,
		TenantID:        request.TenantID,
		RunnerID:        request.RunnerID,
		OwnerActorID:    request.OwnerActorID,
		ConnectionEpoch: request.ConnectionEpoch,
		SentAt:          d.currentKitTime(),
		Payload:         payload,
	})
}

func kitUpdateStatusToWire(status localmodels.KitUpdateStatus, includeCurrentEngines, includeAutoUpdate bool) wire.LocalModelsKitUpdateStatus {
	out := wire.LocalModelsKitUpdateStatus{
		State:              validKitWireState(status.State),
		Channel:            clampUTF8String(strings.TrimSpace(status.Channel), 32),
		CurrentVersion:     clampUTF8String(strings.TrimSpace(status.CurrentVersion), 64),
		CurrentOrigin:      validKitWireOrigin(status.CurrentOrigin),
		AvailableVersion:   clampUTF8String(strings.TrimSpace(status.AvailableVersion), 64),
		CheckedAt:          validKitWireTimestamp(status.CheckedAt),
		IncompatibleReason: clampUTF8String(strings.TrimSpace(status.IncompatibleReason), 128),
		MinLingerVersion:   clampUTF8String(strings.TrimSpace(status.MinLingerVersion), 64),
		ErrorCode:          clampUTF8String(strings.TrimSpace(status.ErrorCode), 128),
		ErrorMessage:       clampUTF8String(strings.TrimSpace(status.ErrorMessage), 1000),
		RolledBackFrom:     clampUTF8String(strings.TrimSpace(status.RolledBackFrom), 64),
		RolledBackTo:       clampUTF8String(strings.TrimSpace(status.RolledBackTo), 64),
		LastAppliedAt:      validKitWireTimestamp(status.LastAppliedAt),
		AutoCheckEnabled:   status.AutoCheckEnabled,
	}
	if includeAutoUpdate {
		autoEnabled := status.AutoUpdateEnabled
		out.AutoUpdateEnabled = &autoEnabled
		if status.AutoUpdateEnvForced {
			envForced := true
			out.AutoUpdateEnvForced = &envForced
		}
		if status.AutoUpdated {
			autoUpdated := true
			out.AutoUpdated = &autoUpdated
			out.AutoUpdatedAt = validKitWireTimestamp(status.AutoUpdatedAt)
		}
		out.PreviousVersion = clampUTF8String(strings.TrimSpace(status.PreviousVersion), 64)
		if status.RollbackAvailable {
			rollbackAvail := true
			out.RollbackAvailable = &rollbackAvail
		}
		out.ReleaseNotesURL = clampUTF8String(strings.TrimSpace(status.ReleaseNotesURL), 512)
		out.AutoUpdateSkipReason = clampUTF8String(strings.TrimSpace(status.AutoUpdateSkipReason), 64)
		out.AutoUpdateLastError = clampUTF8String(strings.TrimSpace(status.AutoUpdateLastError), 500)
	}
	if status.DownloadBytes > 0 {
		v := uint64(status.DownloadBytes)
		out.DownloadBytes = &v
	}
	if status.DownloadedBytes > 0 {
		v := uint64(status.DownloadedBytes)
		out.DownloadedBytes = &v
	}
	if status.SpeedBps > 0 {
		v := uint64(status.SpeedBps)
		out.SpeedBps = &v
	}
	if includeCurrentEngines && len(status.CurrentEngines) > 0 {
		engines := sanitizeKitEngines(status.CurrentEngines)
		if len(engines) > 0 {
			if encoded, err := json.Marshal(engines); err == nil {
				out.CurrentEngines = encoded
			}
		}
	}
	if len(status.AvailableEngines) > 0 {
		engines := sanitizeKitEngines(status.AvailableEngines)
		if len(engines) > 0 {
			if encoded, err := json.Marshal(engines); err == nil {
				out.AvailableEngines = encoded
			}
		}
	}
	if len(status.ReleaseNotes) > 0 {
		notes := sanitizeKitReleaseNotes(status.ReleaseNotes)
		if len(notes) > 0 {
			if encoded, err := json.Marshal(notes); err == nil {
				out.ReleaseNotes = encoded
			}
		}
	}
	return out
}

func validKitWireState(state localmodels.KitUpdateState) string {
	switch state {
	case localmodels.KitUpdateStateIdle,
		localmodels.KitUpdateStateChecking,
		localmodels.KitUpdateStateUpToDate,
		localmodels.KitUpdateStateAvailable,
		localmodels.KitUpdateStateIncompatible,
		localmodels.KitUpdateStateDownloading,
		localmodels.KitUpdateStateVerifying,
		localmodels.KitUpdateStateWaitingForJobs,
		localmodels.KitUpdateStateActivating,
		localmodels.KitUpdateStateRolledBack,
		localmodels.KitUpdateStateFailed,
		localmodels.KitUpdateStateDisabled:
		return string(state)
	default:
		return string(localmodels.KitUpdateStateIdle)
	}
}

func validKitWireOrigin(origin localmodels.KitOrigin) string {
	trimmed := localmodels.KitOrigin(strings.TrimSpace(string(origin)))
	switch trimmed {
	case localmodels.KitOriginActive, localmodels.KitOriginBundled, localmodels.KitOriginDev:
		return string(trimmed)
	default:
		return ""
	}
}

func validKitWireTimestamp(raw string) string {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return ""
	}
	parsed, err := time.Parse(time.RFC3339Nano, trimmed)
	if err != nil {
		return ""
	}
	return parsed.UTC().Format(time.RFC3339Nano)
}

func sanitizeKitEngines(in map[string]string) map[string]string {
	keys := make([]string, 0, len(in))
	for k := range in {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	out := make(map[string]string, min(len(keys), 32))
	for _, k := range keys {
		if len(out) >= 32 {
			break
		}
		cleanKey := clampUTF8String(strings.TrimSpace(k), 64)
		cleanVal := clampUTF8String(strings.TrimSpace(in[k]), 64)
		if cleanKey == "" || cleanVal == "" {
			continue
		}
		out[cleanKey] = cleanVal
	}
	return out
}

func sanitizeKitReleaseNotes(in map[string][]string) map[string][]string {
	keys := make([]string, 0, len(in))
	for k := range in {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	out := make(map[string][]string, min(len(keys), 16))
	for _, k := range keys {
		if len(out) >= 16 {
			break
		}
		cleanKey := clampUTF8String(strings.TrimSpace(k), 32)
		if cleanKey == "" {
			continue
		}
		items := make([]string, 0, min(len(in[k]), 32))
		for _, line := range in[k] {
			if len(items) >= 32 {
				break
			}
			cleanLine := clampUTF8String(strings.TrimSpace(line), 500)
			if cleanLine == "" {
				continue
			}
			items = append(items, cleanLine)
		}
		if len(items) > 0 {
			out[cleanKey] = items
		}
	}
	return out
}

func clampUTF8String(value string, maxRunes int) string {
	if value == "" || maxRunes <= 0 {
		return ""
	}
	value = strings.ToValidUTF8(value, "\uFFFD")
	if utf8.RuneCountInString(value) <= maxRunes {
		return value
	}
	runes := 0
	for i := range value {
		if runes == maxRunes {
			return value[:i]
		}
		runes++
	}
	return value
}
