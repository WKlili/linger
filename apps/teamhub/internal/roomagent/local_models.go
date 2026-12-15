package roomagent

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"time"

	"github.com/simplexai-labs/linger/contracts-go/nodeservicesinternal"
)

// localModelsActionRequestTimeout covers the Gateway's 30-second budget for a
// local-models action acknowledgement, with transport headroom.
const localModelsActionRequestTimeout = 35 * time.Second

// Errors of a local-models action besides the Computer's own refusals.
var (
	// ErrLocalModelsUnsupported: the connected Computer has not reported a
	// model library on this connection, so it cannot take the action.
	ErrLocalModelsUnsupported = errors.New("Local Computer does not report a model library")
	// ErrLocalModelsTimeout: the Computer did not answer the action in time.
	ErrLocalModelsTimeout = errors.New("Local Computer did not answer the local-models action")
)

// LocalModelActionCommand asks the owner's connected Computer to act on its
// model library. ModelID is empty only for refresh; UnloadFirst and Force are
// only for load; DeferUntilIdle and ForceTerminate are only for upgrade_engine.
type LocalModelActionCommand struct {
	TenantID, OwnerActorID, ComputerID string
	RequestID                          string
	Action                             string
	ModelID                            string
	UnloadFirst                        []string
	Force                              bool
	DeferUntilIdle                     bool
	ForceTerminate                     bool
	ExpiresAt                          time.Time
}

// LocalModelActionRefusal is the Computer's reason for not starting an
// action. Pool, NeedBytes, FreeBytes, ShortfallBytes, and CanForce come with
// a refusal for room.
type LocalModelActionRefusal struct {
	Code, Detail, Pool                   string
	NeedBytes, FreeBytes, ShortfallBytes *int64
	CanForce                             *bool
}

// ActOnLocalModels forwards one local-models action and returns the
// Computer's immediate answer: nil when it started the action, else its
// refusal. Progress arrives later as stored snapshots.
func (g *HTTPGateway) ActOnLocalModels(ctx context.Context, command LocalModelActionCommand) (*LocalModelActionRefusal, error) {
	if !opaqueIDPattern.MatchString(command.TenantID) || !opaqueIDPattern.MatchString(command.OwnerActorID) || !opaqueIDPattern.MatchString(command.ComputerID) {
		return nil, ErrLocalComputerNotFound
	}
	request := nodeservicesinternal.LocalModelActionCommand{
		RequestId: command.RequestID, Action: nodeservicesinternal.LocalModelActionKind(command.Action),
		ExpiresAt: command.ExpiresAt.UTC(),
	}
	if command.ModelID != "" {
		request.ModelId = &command.ModelID
	}
	if len(command.UnloadFirst) > 0 {
		unloadFirst := append([]string(nil), command.UnloadFirst...)
		request.UnloadFirst = &unloadFirst
	}
	if command.Force {
		force := true
		request.Force = &force
	}
	if command.DeferUntilIdle {
		deferUntilIdle := true
		request.DeferUntilIdle = &deferUntilIdle
	}
	if command.ForceTerminate {
		forceTerminate := true
		request.ForceTerminate = &forceTerminate
	}
	response, err := g.localModelsClient.ActOnLocalComputerModelsWithResponse(ctx, command.TenantID, command.OwnerActorID, command.ComputerID, request)
	if err != nil {
		return nil, fmt.Errorf("local-models %s: %w", command.Action, err)
	}
	switch code := response.StatusCode(); {
	case code == http.StatusOK && response.JSON200 != nil && response.JSON200.RequestId == command.RequestID:
		ack := response.JSON200
		if ack.Outcome == nodeservicesinternal.LocalModelActionAccepted && ack.Refusal == nil {
			return nil, nil
		}
		if ack.Outcome == nodeservicesinternal.LocalModelActionRefused && ack.Refusal != nil {
			return localModelActionRefusal(*ack.Refusal), nil
		}
	case code == http.StatusNotFound:
		return nil, ErrLocalComputerNotFound
	case code == http.StatusConflict:
		return nil, ErrLocalModelsUnsupported
	case code == http.StatusServiceUnavailable && response.JSON503 != nil:
		switch response.JSON503.Error.Code {
		case "LOCAL_COMPUTER_OFFLINE":
			return nil, ErrLocalComputerOffline
		case "LOCAL_MODELS_ACTION_TIMEOUT":
			return nil, ErrLocalModelsTimeout
		}
	}
	return nil, fmt.Errorf("AgentManagement returned status %d for local-models %s", response.StatusCode(), command.Action)
}

func localModelActionRefusal(value nodeservicesinternal.LocalModelActionRefusal) *LocalModelActionRefusal {
	refusal := &LocalModelActionRefusal{
		Code:           string(value.Code),
		NeedBytes:      value.NeedBytes,
		FreeBytes:      value.FreeBytes,
		ShortfallBytes: value.ShortfallBytes,
		CanForce:       value.CanForce,
	}
	if value.Detail != nil {
		refusal.Detail = *value.Detail
	}
	if value.Pool != nil {
		refusal.Pool = *value.Pool
	}
	return refusal
}

// LocalModelsCloseAppsCommand asks the owner's connected Computer to close
// selected external apps from a local-models snapshot.
type LocalModelsCloseAppsCommand struct {
	TenantID, OwnerActorID, ComputerID string
	SnapshotID                         string
	AppIDs                             []string
	Mode                               string
}

// LocalModelsCloseAppsError carries the stable refusal code from Agent Management.
type LocalModelsCloseAppsError struct {
	Code string
}

// Error returns the close-apps refusal code.
func (e *LocalModelsCloseAppsError) Error() string { return e.Code }

// LocalModelsCloseAppsManagement closes owner-selected external apps on a
// connected Computer to free memory for local models.
type LocalModelsCloseAppsManagement interface {
	CloseLocalModelsApps(ctx context.Context, command LocalModelsCloseAppsCommand) (*nodeservicesinternal.LocalModelsCloseAppsResponse, error)
}

// CloseLocalModelsApps forwards one owner-authorized close-apps request to
// Agent Management and returns the Computer's synchronous close result.
func (g *HTTPGateway) CloseLocalModelsApps(ctx context.Context, command LocalModelsCloseAppsCommand) (*nodeservicesinternal.LocalModelsCloseAppsResponse, error) {
	if !opaqueIDPattern.MatchString(command.TenantID) || !opaqueIDPattern.MatchString(command.OwnerActorID) || !opaqueIDPattern.MatchString(command.ComputerID) {
		return nil, ErrLocalComputerNotFound
	}
	request := nodeservicesinternal.LocalModelsCloseAppsRequest{
		SnapshotId: command.SnapshotID,
		AppIds:     append([]string(nil), command.AppIDs...),
		Mode:       nodeservicesinternal.LocalModelsCloseAppsMode(command.Mode),
	}
	response, err := g.localModelsClient.CloseLocalComputerAppsWithResponse(ctx, command.TenantID, command.OwnerActorID, command.ComputerID, request)
	if err != nil {
		return nil, fmt.Errorf("local-models close-apps: %w", err)
	}
	switch response.StatusCode() {
	case http.StatusOK:
		if result := response.JSON200; result != nil && result.ComputerId == command.ComputerID && result.SnapshotId == command.SnapshotID && result.Mode == request.Mode {
			return result, nil
		}
		return nil, &LocalModelsCloseAppsError{Code: "LOCAL_MODEL_ACTION_FAILED"}
	case http.StatusBadRequest:
		return nil, &LocalModelsCloseAppsError{Code: "INVALID_REQUEST"}
	case http.StatusForbidden:
		return nil, &LocalModelsCloseAppsError{Code: "LOCAL_MODEL_ACTION_FORBIDDEN"}
	case http.StatusNotFound:
		return nil, ErrLocalComputerNotFound
	case http.StatusConflict:
		if response.JSON409 != nil {
			return nil, &LocalModelsCloseAppsError{Code: response.JSON409.Error.Code}
		}
	case http.StatusBadGateway:
		return nil, &LocalModelsCloseAppsError{Code: "LOCAL_MODEL_ACTION_FAILED"}
	case http.StatusServiceUnavailable:
		if response.JSON503 != nil && response.JSON503.Error.Code == "LOCAL_COMPUTER_OFFLINE" {
			return nil, ErrLocalComputerOffline
		}
	case http.StatusGatewayTimeout:
		return nil, ErrLocalModelsTimeout
	}
	return nil, fmt.Errorf("AgentManagement returned status %d for local-models close-apps", response.StatusCode())
}
