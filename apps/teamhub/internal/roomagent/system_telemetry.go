package roomagent

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"time"

	"github.com/simplexai-labs/linger/contracts-go/nodeservicesinternal"
)

// localModelTelemetrySnapshotTimeout covers Node Services' 10-second live
// snapshot wait budget plus transport headroom.
const localModelTelemetrySnapshotTimeout = 15 * time.Second

// Errors returned by local model telemetry gateway requests.
var (
	// ErrLocalModelTelemetryUnsupported indicates the connected Computer Daemon
	// does not support live local model telemetry.
	ErrLocalModelTelemetryUnsupported = errors.New("Local Computer does not support live local model telemetry")
	// ErrLocalModelTelemetryUnavailable indicates Agent Service or the Computer's
	// telemetry collector is temporarily unavailable.
	ErrLocalModelTelemetryUnavailable = errors.New("local model telemetry is temporarily unavailable")
	// ErrLocalModelTelemetryTimeout indicates the Computer did not emit a live
	// snapshot before the request deadline.
	ErrLocalModelTelemetryTimeout = errors.New("Local Computer did not emit a local model telemetry snapshot in time")
)

// SystemTelemetryTarget identifies an owner-scoped Local Computer for live
// local model telemetry requests.
type SystemTelemetryTarget struct {
	TenantID     string
	OwnerActorID string
	ComputerID   string
}

// SystemTelemetryManagement is TeamHub's outbound seam for live local model
// telemetry snapshots and SSE streams via Node Services.
type SystemTelemetryManagement interface {
	GetLocalComputerLocalModelTelemetry(ctx context.Context, target SystemTelemetryTarget) (*nodeservicesinternal.LocalModelTelemetryEnvelope, error)
	StreamLocalComputerLocalModelTelemetry(ctx context.Context, target SystemTelemetryTarget) (*http.Response, error)
}

// GetLocalComputerLocalModelTelemetry fetches a one-shot live local model
// telemetry snapshot envelope from Agent Service.
func (g *HTTPGateway) GetLocalComputerLocalModelTelemetry(
	ctx context.Context,
	target SystemTelemetryTarget,
) (*nodeservicesinternal.LocalModelTelemetryEnvelope, error) {
	if !opaqueIDPattern.MatchString(target.TenantID) ||
		!opaqueIDPattern.MatchString(target.OwnerActorID) ||
		!opaqueIDPattern.MatchString(target.ComputerID) {
		return nil, ErrLocalComputerNotFound
	}
	response, err := g.telemetrySnapshotClient.GetLocalComputerLocalModelTelemetryWithResponse(
		ctx, target.TenantID, target.OwnerActorID, target.ComputerID,
	)
	if err != nil {
		return nil, fmt.Errorf("fetch local model telemetry: %w", err)
	}
	if response.StatusCode() == http.StatusOK && response.JSON200 != nil {
		return response.JSON200, nil
	}
	return nil, localModelTelemetryGatewayError(response.StatusCode(), response.Body)
}

// StreamLocalComputerLocalModelTelemetry opens a long-lived SSE stream of
// local model telemetry frames from Agent Service. The caller must close the
// returned response body when finished.
func (g *HTTPGateway) StreamLocalComputerLocalModelTelemetry(
	ctx context.Context,
	target SystemTelemetryTarget,
) (*http.Response, error) {
	if !opaqueIDPattern.MatchString(target.TenantID) ||
		!opaqueIDPattern.MatchString(target.OwnerActorID) ||
		!opaqueIDPattern.MatchString(target.ComputerID) {
		return nil, ErrLocalComputerNotFound
	}
	response, err := g.telemetryStreamClient.StreamLocalComputerLocalModelTelemetry(
		ctx,
		target.TenantID,
		target.OwnerActorID,
		target.ComputerID,
		func(_ context.Context, req *http.Request) error {
			req.Header.Set("Accept", "text/event-stream")
			return nil
		},
	)
	if err != nil {
		return nil, fmt.Errorf("stream local model telemetry: %w", err)
	}
	if response.StatusCode == http.StatusOK {
		return response, nil
	}
	body, _ := io.ReadAll(io.LimitReader(response.Body, 4096))
	_ = response.Body.Close()
	return nil, localModelTelemetryGatewayError(response.StatusCode, body)
}

type telemetryErrorEnvelope struct {
	Error struct {
		Code string `json:"code"`
	} `json:"error"`
}

func localModelTelemetryGatewayError(status int, body []byte) error {
	var envelope telemetryErrorEnvelope
	_ = json.Unmarshal(body, &envelope)
	code := envelope.Error.Code

	switch status {
	case http.StatusNotFound:
		return ErrLocalComputerNotFound
	case http.StatusConflict:
		return ErrLocalModelTelemetryUnsupported
	case http.StatusGatewayTimeout:
		return ErrLocalModelTelemetryTimeout
	case http.StatusServiceUnavailable:
		if code == "LOCAL_COMPUTER_OFFLINE" {
			return ErrLocalComputerOffline
		}
		return ErrLocalModelTelemetryUnavailable
	default:
		return fmt.Errorf("%w: AgentManagement returned status %d", ErrLocalModelTelemetryUnavailable, status)
	}
}
