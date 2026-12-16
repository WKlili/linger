package app

import (
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"net/http"
	"strings"

	"github.com/gin-gonic/gin"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentauth"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentconnectedapps"
	idgen "github.com/simplexai-labs/linger/apps/teamhub/internal/ids"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/messagecreation"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/typedcard"
	api "github.com/simplexai-labs/linger/contracts-go/teamhubagentapi"
)

// connectorOperationHash computes a deterministic digest of a connected-app
// call scoped to its confirmation Room so cross-policy operation replay and
// confirmation-card idempotency compare the exact same request hash.
func connectorOperationHash(roomID string, input agentconnectedapps.ExecuteInput) []byte {
	encoded, _ := json.Marshal(struct {
		RoomID       string         `json:"room_id"`
		ConnectionID string         `json:"connection_id"`
		ToolSlug     string         `json:"tool_slug"`
		ToolVersion  string         `json:"tool_version"`
		Arguments    map[string]any `json:"arguments"`
	}{
		RoomID:       roomID,
		ConnectionID: strings.TrimSpace(input.ConnectionID),
		ToolSlug:     strings.TrimSpace(input.ToolSlug),
		ToolVersion:  strings.TrimSpace(input.ToolVersion),
		Arguments:    input.Arguments,
	})
	sum := sha256.Sum256(encoded)
	return sum[:]
}

// replayConnectorOperation checks whether an operation ID already created a
// confirmation card before Execute decides between direct execution and a new
// card, preventing double execution when write_policy flipped to always_allow.
func (a *App) replayConnectorOperation(c *gin.Context, token, operationID string, input agentconnectedapps.ExecuteInput) bool {
	ctx := c.Request.Context()
	auth, err := a.agentAuth.Authorize(ctx, token, "execute_app_tool")
	if err != nil || auth.Principal == nil || auth.SponsorActorID == "" {
		return false
	}
	roomID, err := a.sponsorConfirmationRoom(ctx, auth)
	if err != nil || roomID == "" {
		return false
	}
	hash := connectorOperationHash(roomID, input)
	replay, found, err := a.typedCards.LookupConnectorOperation(ctx, roomID, auth.AgentActorID, operationID, hash)
	if err != nil {
		if a.writeDecisionRequestError(c, err) {
			return true
		}
		return false
	}
	if !found {
		return false
	}
	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusOK, gin.H{"status": "confirmation_pending", "room_id": roomID, "message_id": replay.MessageID, "interaction_id": replay.DecisionID})
	return true
}

// writeConnectedAppResult answers a connected app call: the tool's data, or,
// for a write that needs the sponsor's confirmation, the receipt of the card
// TeamHub posts instead of running it. The sponsor's approval runs the stored
// call later in the decision.run job.
func (a *App) writeConnectedAppResult(c *gin.Context, token string, input agentconnectedapps.ExecuteInput, result agentconnectedapps.Result) {
	c.Header("Cache-Control", "no-store")
	if result.Confirmation == nil {
		c.JSON(http.StatusOK, gin.H{"data": result.Data})
		return
	}
	prepared := *result.Confirmation
	ctx := c.Request.Context()
	auth, err := a.agentAuth.Authorize(ctx, token, "execute_app_tool")
	if a.writeAgentAuthError(c, "request connector confirmation", err) {
		return
	}
	if auth.Principal == nil || auth.SponsorActorID == "" {
		a.writeAgentAPIError(c, http.StatusForbidden, api.AgentApiErrorCodeForbidden, "Confirmation requires a Human decision owner")
		return
	}
	roomID, err := a.sponsorConfirmationRoom(ctx, auth)
	if err != nil || roomID == "" {
		a.writeAgentAPIError(c, http.StatusForbidden, api.AgentApiErrorCodeForbidden, "Run this command from a chat its sponsor can see to request confirmation")
		return
	}
	// Check provenance against the command's source Room before posting a card
	// in the sponsor's direct chat. The redirect does not change its writing Run.
	runID, err := a.typedCards.RunClaim(ctx, auth.TenantID, auth.AgentActorID, auth.RoomID)
	if err != nil {
		a.writeAgentAPIError(c, http.StatusServiceUnavailable, api.AgentApiErrorCodeDependencyUnavailable, "Confirmation is temporarily unavailable")
		return
	}
	// A retried operation replays its card; a new operation of an identical
	// call reuses a pending card in the same Room.
	key := strings.TrimSpace(c.GetHeader("X-TeamHub-Operation-Id"))
	if key == "" {
		key = "connector-confirmation-" + idgen.New("request")
	}
	hash := connectorOperationHash(roomID, input)
	// An ineligible source claim must not be checked again against the card's
	// redirected Room and accidentally acquire another Run there.
	cardCtx := messagecreation.WithRunClaim(ctx, "")
	card, err := a.typedCards.CreateDecision(cardCtx, roomID, auth.AgentID, key, hash, typedcard.DecisionCommand{
		Principal: auth.Principal, DeciderActorID: auth.SponsorActorID, RunID: runID.String,
		AlterEgoTaskID: auth.ParticipantTaskID,
		ConnectorWrite: &typedcard.ConnectorWriteDecision{
			Request: typedcard.ConnectorWriteRequest{
				ConnectionID: prepared.Connection.ID, ActionDigest: prepared.Digest, Action: prepared.Action,
				SourceRoomID: auth.RoomID,
			},
			View: prepared.Card,
		},
	})
	if a.writeDecisionRequestError(c, err) {
		return
	}
	c.JSON(http.StatusOK, gin.H{"status": "confirmation_pending", "room_id": roomID, "message_id": card.MessageID, "interaction_id": card.DecisionID})
}

// withdrawConnectorConfirmation withdraws a pending connector_write or
// connection_auth card that this Agent context no longer needs.
func (a *App) withdrawConnectorConfirmation(c *gin.Context) {
	token, ok := a.agentCommandBearer(c)
	if !ok {
		return
	}
	var input struct {
		InteractionID string `json:"interaction_id"`
	}
	if err := decodeStrictJSON(http.MaxBytesReader(c.Writer, c.Request.Body, 4096), &input, "invalid withdrawal request"); err != nil {
		a.writeAgentAPIError(c, http.StatusBadRequest, api.AgentApiErrorCodeInvalidInput, "Invalid withdrawal request")
		return
	}
	interactionID := strings.TrimSpace(input.InteractionID)
	if interactionID == "" || len(interactionID) > 128 || strings.ContainsAny(interactionID, "\r\n\x00") {
		a.writeAgentAPIError(c, http.StatusBadRequest, api.AgentApiErrorCodeInvalidInput, "Invalid interaction ID")
		return
	}
	ctx := c.Request.Context()
	auth, err := a.agentAuth.Authorize(ctx, token, "execute_app_tool")
	if a.writeAgentAuthError(c, "withdraw connector confirmation", err) {
		return
	}
	if auth.Principal == nil {
		a.writeAgentAPIError(c, http.StatusForbidden, api.AgentApiErrorCodeForbidden, "Confirmation withdrawal requires an Agent credential")
		return
	}
	err = a.typedCards.WithdrawDecision(ctx, typedcard.WithdrawDecisionCommand{
		Principal:      auth.Principal,
		AgentActorID:   auth.AgentActorID,
		TenantID:       auth.TenantID,
		SourceRoomID:   auth.RoomID,
		AlterEgoTaskID: auth.ParticipantTaskID,
		DecisionID:     interactionID,
	})
	c.Header("Cache-Control", "no-store")
	switch {
	case err == nil:
		c.JSON(http.StatusOK, gin.H{"status": "withdrawn", "interaction_id": interactionID})
	case errors.Is(err, typedcard.ErrInvalid):
		a.writeAgentAPIError(c, http.StatusBadRequest, api.AgentApiErrorCodeInvalidInput, "Invalid withdrawal request")
	case errors.Is(err, typedcard.ErrNotFound):
		a.writeAgentAPIError(c, http.StatusNotFound, api.AgentApiErrorCodeNotFound, "Confirmation interaction was not found")
	case errors.Is(err, typedcard.ErrForbidden):
		a.writeAgentAPIError(c, http.StatusForbidden, api.AgentApiErrorCodeForbidden, "Confirmation interaction cannot be withdrawn from this context")
	case errors.Is(err, typedcard.ErrConflict):
		a.writeAgentAPIError(c, http.StatusConflict, api.AgentApiErrorCodeConflict, "Confirmation interaction is no longer pending")
	default:
		a.writeAgentAPIError(c, http.StatusServiceUnavailable, api.AgentApiErrorCodeDependencyUnavailable, "Confirmation withdrawal is temporarily unavailable")
	}
}

// writeDecisionRequestError answers a decision card that could not be posted.
func (a *App) writeDecisionRequestError(c *gin.Context, err error) bool {
	switch {
	case err == nil:
		return false
	case errors.Is(err, typedcard.ErrIdempotencyConflict):
		a.writeAgentAPIError(c, http.StatusConflict, api.AgentApiErrorCodeIdempotencyConflict, "This operation already requested a different confirmation")
	case errors.Is(err, typedcard.ErrRunStopped):
		a.writeAgentAPIError(c, http.StatusConflict, api.AgentApiErrorCodeConflict, "This Run was stopped before the confirmation card was created")
	case errors.Is(err, typedcard.ErrForbidden), errors.Is(err, typedcard.ErrNotFound), errors.Is(err, typedcard.ErrInvalid):
		a.writeAgentAPIError(c, http.StatusForbidden, api.AgentApiErrorCodeForbidden, "Confirmation is unavailable in this chat")
	default:
		a.writeAgentAPIError(c, http.StatusServiceUnavailable, api.AgentApiErrorCodeDependencyUnavailable, "Confirmation is temporarily unavailable")
	}
	return true
}

// sponsorConfirmationRoom picks the chat for a confirmation or approval card
// the Agent's sponsor decides.
func (a *App) sponsorConfirmationRoom(ctx context.Context, auth agentauth.Authorization) (string, error) {
	return a.humanConfirmationRoom(ctx, auth, auth.SponsorActorID)
}

// humanConfirmationRoom picks the chat for a card one Human decides.
func (a *App) humanConfirmationRoom(ctx context.Context, auth agentauth.Authorization, humanActorID string) (string, error) {
	return a.typedCards.ConfirmationRoom(ctx, typedcard.ConfirmationScope{
		TenantID: auth.TenantID, AgentActorID: auth.AgentActorID, RoomID: auth.RoomID, ParticipantTaskID: auth.ParticipantTaskID,
	}, humanActorID)
}
