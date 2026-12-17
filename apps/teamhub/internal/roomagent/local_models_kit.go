package roomagent

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"time"

	"github.com/simplexai-labs/linger/contracts-go/nodeservicesinternal"
)

// Errors of a localmodels kit update action besides the Computer's own refusals.
var (
	// ErrLocalModelsKitUnsupported reports that the connected Computer has not
	// reported localmodels kit update support on this connection.
	ErrLocalModelsKitUnsupported = errors.New("Local Computer does not support localmodels kit updates")
	// ErrLocalModelsKitTimeout reports that the Computer did not answer the kit
	// update action before its deadline.
	ErrLocalModelsKitTimeout = errors.New("Local Computer did not answer the localmodels kit update action")
)

// LocalModelsKitActionCommand asks the owner's connected Computer to run one
// decoupled localmodels kit update action.
type LocalModelsKitActionCommand struct {
	TenantID, OwnerActorID, ComputerID string
	RequestID                          string
	Action                             string
	ForceRetry                         *bool
	Channel                            string
	AutoUpdateEnabled                  *bool
	ExpiresAt                          time.Time
}

// LocalModelsKitActionRefusal is the Computer's reason for refusing a kit
// update action before starting it.
type LocalModelsKitActionRefusal struct {
	Code   string
	Detail string
}

// LocalModelsKitActionResult is the Computer's immediate answer to a kit update
// action: either accepted (with optional current status) or refused.
type LocalModelsKitActionResult struct {
	Accepted bool
	Status   *nodeservicesinternal.LocalModelsKitUpdateStatus
	Refusal  *LocalModelsKitActionRefusal
}

// LocalModelsKitManagement forwards owner-triggered localmodels kit update
// actions to Agent Service.
type LocalModelsKitManagement interface {
	ActOnLocalModelsKit(ctx context.Context, command LocalModelsKitActionCommand) (LocalModelsKitActionResult, error)
}

// ActOnLocalModelsKit forwards one localmodels kit update action to Agent
// Service and returns the Computer's immediate accepted or refused answer.
func (g *HTTPGateway) ActOnLocalModelsKit(ctx context.Context, command LocalModelsKitActionCommand) (LocalModelsKitActionResult, error) {
	if !opaqueIDPattern.MatchString(command.TenantID) || !opaqueIDPattern.MatchString(command.OwnerActorID) || !opaqueIDPattern.MatchString(command.ComputerID) {
		return LocalModelsKitActionResult{}, ErrLocalComputerNotFound
	}
	request := nodeservicesinternal.LocalModelsKitActionCommand{
		RequestId:         command.RequestID,
		Action:            nodeservicesinternal.LocalModelsKitUpdateActionKind(command.Action),
		ForceRetry:        command.ForceRetry,
		AutoUpdateEnabled: command.AutoUpdateEnabled,
		ExpiresAt:         command.ExpiresAt.UTC(),
	}
	if command.Channel != "" {
		channel := nodeservicesinternal.LocalModelsKitChannel(command.Channel)
		request.Channel = &channel
	}
	response, err := g.localModelsClient.ActOnLocalComputerModelsKitWithResponse(
		ctx, command.TenantID, command.OwnerActorID, command.ComputerID, request,
	)
	if err != nil {
		return LocalModelsKitActionResult{}, fmt.Errorf("local-models-kit %s: %w", command.Action, err)
	}
	switch code := response.StatusCode(); {
	case code == http.StatusOK && response.JSON200 != nil && response.JSON200.RequestId == command.RequestID:
		ack := response.JSON200
		if ack.Outcome == nodeservicesinternal.LocalModelsKitActionOutcomeAccepted && ack.Refusal == nil {
			return LocalModelsKitActionResult{Accepted: true, Status: ack.Status}, nil
		}
		if ack.Outcome == nodeservicesinternal.LocalModelsKitActionOutcomeRefused && ack.Refusal != nil {
			refusal := &LocalModelsKitActionRefusal{Code: string(ack.Refusal.Code)}
			if ack.Refusal.Detail != nil {
				refusal.Detail = *ack.Refusal.Detail
			}
			return LocalModelsKitActionResult{Accepted: false, Refusal: refusal}, nil
		}
	case code == http.StatusNotFound:
		return LocalModelsKitActionResult{}, ErrLocalComputerNotFound
	case code == http.StatusConflict:
		return LocalModelsKitActionResult{}, ErrLocalModelsKitUnsupported
	case code == http.StatusServiceUnavailable && response.JSON503 != nil:
		switch response.JSON503.Error.Code {
		case "LOCAL_COMPUTER_OFFLINE":
			return LocalModelsKitActionResult{}, ErrLocalComputerOffline
		case "LOCAL_MODELS_KIT_ACTION_TIMEOUT":
			return LocalModelsKitActionResult{}, ErrLocalModelsKitTimeout
		}
	}
	return LocalModelsKitActionResult{}, fmt.Errorf("AgentManagement returned status %d for local-models-kit %s", response.StatusCode(), command.Action)
}
