package daemon

import (
	"context"
	"encoding/json"
	"errors"
	"log/slog"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/transport"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/localmodels"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/protocol"
	wire "github.com/simplexai-labs/linger/contracts-go/runnergateway"
)

func (d *Daemon) handleDownloadSourceCommand(ctx context.Context, stream transport.Stream, command protocol.Command) error {
	var request wire.CapabilityDownloadSource
	if err := json.Unmarshal(command.Payload, &request); err != nil {
		return errors.New("invalid download source command")
	}
	expiresAt, err := time.Parse(time.RFC3339Nano, request.ExpiresAt)
	if err != nil {
		return errors.New("invalid download source command expiry")
	}
	if !expiresAt.After(time.Now()) {
		slog.Info("download_source.command_expired", "action", request.Action)
		return nil
	}
	sendFailed := func(code, message string) error {
		frame := wire.CapabilityDownloadSourceFailed{
			ProtocolVersion: request.ProtocolVersion,
			CommandID:       request.CommandID,
			RunnerID:        request.RunnerID,
			TenantID:        request.TenantID,
			OwnerActorID:    request.OwnerActorID,
			ConnectionEpoch: request.ConnectionEpoch,
			ExpiresAt:       request.ExpiresAt,
			Type:            wire.TypeExecuted,
			Kind:            wire.KindDownloadSource,
			Action:          request.Action,
			Outcome:         wire.OutcomeFailed,
			Error: wire.AgentRunnerError{
				Code: code, Message: message, Retryable: false,
			},
		}
		payload, err := json.Marshal(frame)
		if err != nil {
			return err
		}
		return stream.Send(ctx, protocol.Event{
			Type:            protocol.EventCapabilityDownloadSourceFailed,
			ProtocolVersion: command.ProtocolVersion,
			CommandID:       command.CommandID,
			RunnerID:        command.RunnerID,
			TenantID:        request.TenantID,
			OwnerActorID:    request.OwnerActorID,
			ConnectionEpoch: command.ConnectionEpoch,
			SentAt:          time.Now().UTC(),
			Payload:         payload,
		})
	}
	if request.RunnerID != d.computerID || !d.ownedBy(request.TenantID, request.OwnerActorID) {
		return sendFailed("DOWNLOAD_SOURCE_FORBIDDEN", "This Computer does not belong to the owner.")
	}
	if d.downloadSourceFile == "" {
		return sendFailed("DOWNLOAD_SOURCE_UNAVAILABLE", "Download source is not configured on this Computer.")
	}
	var state localmodels.DownloadSourceState
	switch request.Action {
	case "status":
		state = localmodels.ReadDownloadSourceState(d.downloadSourceEnv, d.downloadSourceFile, d.legacyDownloadSourceFile, time.Now().UTC())
	case "set", "redetect":
		state, err = d.mutateDownloadSource(request.Action, request.Preference)
	default:
		return sendFailed("DOWNLOAD_SOURCE_UNAVAILABLE", "Download source action is not supported.")
	}
	if errors.Is(err, localmodels.ErrDownloadSourceEnvForced) {
		return sendFailed("ENV_FORCED", "SIMPLEX_REGION overrides the download source.")
	}
	if err != nil {
		slog.Warn("download_source.command_failed", "action", request.Action, "error", err)
		return sendFailed("DOWNLOAD_SOURCE_FAILED", "The Computer could not change its download source.")
	}
	frame := wire.CapabilityDownloadSourceSucceeded{
		ProtocolVersion: request.ProtocolVersion,
		CommandID:       request.CommandID,
		RunnerID:        request.RunnerID,
		TenantID:        request.TenantID,
		OwnerActorID:    request.OwnerActorID,
		ConnectionEpoch: request.ConnectionEpoch,
		ExpiresAt:       request.ExpiresAt,
		Type:            wire.TypeExecuted,
		Kind:            wire.KindDownloadSource,
		Action:          request.Action,
		Outcome:         wire.OutcomeSucceeded,
		DownloadSource:  wireDownloadSource(state),
	}
	payload, err := json.Marshal(frame)
	if err != nil {
		return err
	}
	return stream.Send(ctx, protocol.Event{
		Type:            protocol.EventCapabilityDownloadSourceSucceeded,
		ProtocolVersion: command.ProtocolVersion,
		CommandID:       command.CommandID,
		RunnerID:        command.RunnerID,
		TenantID:        request.TenantID,
		OwnerActorID:    request.OwnerActorID,
		ConnectionEpoch: command.ConnectionEpoch,
		SentAt:          time.Now().UTC(),
		Payload:         payload,
	})
}

func wireDownloadSource(state localmodels.DownloadSourceState) wire.DownloadSourceState {
	return wire.DownloadSourceState{
		Preference:      state.Preference,
		EffectiveRegion: state.EffectiveRegion,
		Method:          state.Method,
		ResolvedAt:      state.ResolvedAt,
		EnvForced:       state.EnvForced,
	}
}

func (d *Daemon) mutateDownloadSource(action, preference string) (localmodels.DownloadSourceState, error) {
	d.downloadSourceMu.Lock()
	defer d.downloadSourceMu.Unlock()
	if action == "set" {
		return localmodels.SetDownloadSourcePreference(d.downloadSourceEnv, d.downloadSourceFile, d.legacyDownloadSourceFile, preference)
	}
	return localmodels.RedetectDownloadSource(d.downloadSourceEnv, d.downloadSourceFile, d.legacyDownloadSourceFile)
}
