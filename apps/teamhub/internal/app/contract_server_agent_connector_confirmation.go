package app

import (
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"log/slog"
	"net/http"
	"strings"
	"time"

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

// connectorOperationReservation holds an active idempotency reservation for an
// X-TeamHub-Operation-Id across policy evaluation, external dispatch, and
// confirmation-card creation.
type connectorOperationReservation struct {
	app          *App
	roomID       string
	agentActorID string
	operationID  string
	reserved     bool
}

const reservationFinalizeTimeout = 5 * time.Second

func (r *connectorOperationReservation) release(ctx context.Context) {
	if r == nil || !r.reserved {
		return
	}
	r.reserved = false
	finalizeCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), reservationFinalizeTimeout)
	defer cancel()
	if err := r.app.typedCards.ReleaseConnectorOperation(finalizeCtx, r.roomID, r.agentActorID, r.operationID); err != nil {
		slog.WarnContext(finalizeCtx, "connector operation reservation release failed",
			"room_id", r.roomID, "agent_actor_id", r.agentActorID, "operation_id", r.operationID, "error", err)
	}
}

func (r *connectorOperationReservation) completeData(ctx context.Context, body []byte) {
	if r == nil || !r.reserved {
		return
	}
	r.reserved = false
	finalizeCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), reservationFinalizeTimeout)
	defer cancel()
	if err := r.app.typedCards.CompleteConnectorOperation(finalizeCtx, r.roomID, r.agentActorID, r.operationID, http.StatusOK, body); err != nil {
		slog.WarnContext(finalizeCtx, "connector operation reservation complete failed",
			"room_id", r.roomID, "agent_actor_id", r.agentActorID, "operation_id", r.operationID, "error", err)
	}
}

func (r *connectorOperationReservation) completeUncertain(ctx context.Context) {
	if r == nil || !r.reserved {
		return
	}
	r.reserved = false
	finalizeCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), reservationFinalizeTimeout)
	defer cancel()
	if err := r.app.typedCards.CompleteConnectorOperation(finalizeCtx, r.roomID, r.agentActorID, r.operationID, http.StatusConflict, nil); err != nil {
		slog.WarnContext(finalizeCtx, "connector operation reservation uncertain mark failed",
			"room_id", r.roomID, "agent_actor_id", r.agentActorID, "operation_id", r.operationID, "error", err)
	}
}

// reserveConnectorOperation atomically claims an X-TeamHub-Operation-Id before
// policy checks and external execution. Concurrent duplicates receive 409,
// replays return their recorded confirmation card or direct-execution body, and
// pre-upgrade legacy confirmation cards match by stored call parameters.
func (a *App) reserveConnectorOperation(c *gin.Context, token string, input agentconnectedapps.ExecuteInput) (*connectorOperationReservation, bool) {
	operationID := strings.TrimSpace(c.GetHeader("X-TeamHub-Operation-Id"))
	if operationID == "" {
		return nil, false
	}
	ctx := c.Request.Context()
	auth, err := a.agentAuth.Authorize(ctx, token, "execute_app_tool")
	if err != nil || auth.Principal == nil || auth.SponsorActorID == "" {
		return nil, false
	}
	roomID, err := a.sponsorConfirmationRoom(ctx, auth)
	if err != nil {
		a.writeAgentAPIError(c, http.StatusServiceUnavailable, api.AgentApiErrorCodeDependencyUnavailable, "Connected app execution is temporarily unavailable")
		return nil, true
	}
	if roomID == "" {
		roomID = "direct"
	}
	hash := connectorOperationHash(roomID, input)
	spec := typedcard.ConnectorOperationSpec{
		ConnectionID: input.ConnectionID,
		ToolSlug:     input.ToolSlug,
		ToolVersion:  input.ToolVersion,
		Arguments:    input.Arguments,
	}
	replay, found, err := a.typedCards.ReserveConnectorOperation(ctx, roomID, auth.AgentActorID, operationID, hash, spec)
	if err != nil {
		return nil, a.writeDecisionRequestError(c, err)
	}
	if found {
		c.Header("Cache-Control", "no-store")
		if replay.Decision != nil {
			c.JSON(http.StatusOK, gin.H{"status": "confirmation_pending", "room_id": roomID, "message_id": replay.Decision.MessageID, "interaction_id": replay.Decision.DecisionID})
			return nil, true
		}
		if replay.ResponseStatus == http.StatusOK && len(replay.ResponseBody) > 0 {
			if accessErr := a.agentConnectedApps.VerifyConnectionAccess(ctx, token, input.ConnectionID); a.writeAgentConnectedAppsError(c, "execute_app_tool", accessErr) {
				return nil, true
			}
			c.Data(http.StatusOK, "application/json; charset=utf-8", replay.ResponseBody)
			return nil, true
		}
		a.writeAgentAPIError(c, http.StatusConflict, api.AgentApiErrorCodeToolExecutionFailed, "The connected app tool result is uncertain and must not be retried automatically")
		return nil, true
	}
	return &connectorOperationReservation{
		app:          a,
		roomID:       roomID,
		agentActorID: auth.AgentActorID,
		operationID:  operationID,
		reserved:     true,
	}, false
}

// writeConnectedAppResult answers a connected app call: the tool's data, or,
// for a write that needs the sponsor's confirmation, the receipt of the card
// TeamHub posts instead of running it. The sponsor's approval runs the stored
// call later in the decision.run job.
func (a *App) writeConnectedAppResult(c *gin.Context, token string, input agentconnectedapps.ExecuteInput, result agentconnectedapps.Result, reservation *connectorOperationReservation) {
	c.Header("Cache-Control", "no-store")
	if result.Confirmation == nil {
		payload, err := json.Marshal(gin.H{"data": result.Data})
		if err == nil {
			reservation.completeData(c.Request.Context(), payload)
			c.Data(http.StatusOK, "application/json; charset=utf-8", payload)
			return
		}
		reservation.release(c.Request.Context())
		c.JSON(http.StatusOK, gin.H{"data": result.Data})
		return
	}
	prepared := *result.Confirmation
	ctx := c.Request.Context()
	auth, err := a.agentAuth.Authorize(ctx, token, "execute_app_tool")
	if a.writeAgentAuthError(c, "request connector confirmation", err) {
		reservation.release(ctx)
		return
	}
	if auth.Principal == nil || auth.SponsorActorID == "" {
		reservation.release(ctx)
		a.writeAgentAPIError(c, http.StatusForbidden, api.AgentApiErrorCodeForbidden, "Confirmation requires a Human decision owner")
		return
	}
	roomID, err := a.sponsorConfirmationRoom(ctx, auth)
	if err != nil || roomID == "" {
		reservation.release(ctx)
		a.writeAgentAPIError(c, http.StatusForbidden, api.AgentApiErrorCodeForbidden, "Run this command from a chat its sponsor can see to request confirmation")
		return
	}
	// Check provenance against the command's source Room before posting a card
	// in the sponsor's direct chat. The redirect does not change its writing Run.
	claimedRunID := messagecreation.RunClaim(ctx)
	runID, err := a.typedCards.RunClaim(ctx, auth.TenantID, auth.AgentActorID, auth.RoomID)
	if err != nil {
		reservation.release(ctx)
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
	operationReserved := reservation != nil && reservation.reserved && reservation.roomID == roomID && reservation.operationID == key
	card, err := a.typedCards.CreateDecision(cardCtx, roomID, auth.AgentID, key, hash, typedcard.DecisionCommand{
		Principal: auth.Principal, DeciderActorID: auth.SponsorActorID, RunID: runID.String,
		ClaimedRunID:      claimedRunID,
		OperationReserved: operationReserved,
		AlterEgoTaskID:    auth.ParticipantTaskID,
		ConnectorWrite: &typedcard.ConnectorWriteDecision{
			Request: typedcard.ConnectorWriteRequest{
				ConnectionID: prepared.Connection.ID, ActionDigest: prepared.Digest, Action: prepared.Action,
				SourceRoomID: auth.RoomID,
			},
			View: prepared.Card,
		},
	})
	if a.writeDecisionRequestError(c, err) {
		reservation.release(ctx)
		return
	}
	if operationReserved {
		reservation.reserved = false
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
	case errors.Is(err, typedcard.ErrOperationInFlight):
		a.writeAgentAPIError(c, http.StatusConflict, api.AgentApiErrorCodeConflict, "This operation is already in progress")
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
