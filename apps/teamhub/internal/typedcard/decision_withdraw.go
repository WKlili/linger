package typedcard

import (
	"context"
	"encoding/json"
	"errors"
	"strings"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentcredential"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/messagecreation"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

// WithdrawDecisionCommand withdraws a pending connected-app confirmation or
// authorization card that the requesting Agent context no longer needs.
type WithdrawDecisionCommand struct {
	Principal      *agentcredential.Principal
	AgentActorID   string
	TenantID       string
	SourceRoomID   string
	AlterEgoTaskID string
	DecisionID     string
}

type decisionSourceRequest struct {
	SourceRoomID string `json:"source_room_id,omitempty"`
}

// WithdrawDecision transitions one pending connector_write or connection_auth
// card to expired with outcome_code="withdrawn_by_agent" and advances its card
// version without waking the Agent. Only the originating Agent, Tenant, Room,
// and Task context may withdraw it.
func (s *Service) WithdrawDecision(ctx context.Context, command WithdrawDecisionCommand) error {
	command.DecisionID = strings.TrimSpace(command.DecisionID)
	command.SourceRoomID = strings.TrimSpace(command.SourceRoomID)
	command.AlterEgoTaskID = strings.TrimSpace(command.AlterEgoTaskID)
	if s == nil || s.pool == nil || command.DecisionID == "" || command.AgentActorID == "" || command.TenantID == "" {
		return ErrInvalid
	}
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return err
	}
	defer tx.Rollback(ctx)
	queries := store.New(tx)
	location, err := queries.LocateDecision(ctx, command.DecisionID)
	if errors.Is(err, pgx.ErrNoRows) {
		return ErrNotFound
	}
	if err != nil {
		return err
	}
	if location.TenantID != command.TenantID {
		return ErrNotFound
	}
	if err := queries.AcquireAdvisoryTransactionLock(ctx, "room-membership|"+location.RoomID); err != nil {
		return err
	}
	if command.Principal != nil {
		if err := agentcredential.RevalidateInTx(ctx, tx, *command.Principal); err != nil {
			if errors.Is(err, agentcredential.ErrInvalid) {
				return ErrForbidden
			}
			return err
		}
	}
	var kind, roomID, messageID, requestedByActorID, status string
	var alterEgoTaskID pgtype.Text
	var requestJSON, resultJSON []byte
	err = tx.QueryRow(ctx, `SELECT kind, room_id, message_id, requested_by_actor_id, alter_ego_task_id, status, request, result
 FROM decisions WHERE id=$1 AND tenant_id=$2 FOR UPDATE`, command.DecisionID, command.TenantID).Scan(
		&kind, &roomID, &messageID, &requestedByActorID, &alterEgoTaskID, &status, &requestJSON, &resultJSON,
	)
	if errors.Is(err, pgx.ErrNoRows) {
		return ErrNotFound
	}
	if err != nil {
		return err
	}
	if requestedByActorID != command.AgentActorID {
		return ErrForbidden
	}
	if kind != DecisionKindConnectorWrite && kind != DecisionKindConnectionAuth {
		return ErrForbidden
	}
	if alterEgoTaskID.String != command.AlterEgoTaskID {
		return ErrForbidden
	}
	if command.AlterEgoTaskID == "" {
		var source decisionSourceRequest
		if len(requestJSON) > 0 {
			_ = json.Unmarshal(requestJSON, &source)
		}
		if source.SourceRoomID != "" {
			if command.SourceRoomID != source.SourceRoomID {
				return ErrForbidden
			}
		} else if command.SourceRoomID == "" || command.SourceRoomID != roomID {
			// Legacy cards without trusted source_room_id reject cross-context withdrawal.
			return ErrForbidden
		}
	}
	if status == "expired" && len(resultJSON) > 0 {
		var stored decisionStoredResult
		if json.Unmarshal(resultJSON, &stored) == nil && stored.OutcomeCode == OutcomeCodeWithdrawnByAgent {
			return tx.Commit(ctx)
		}
	}
	if status != "pending" {
		return ErrConflict
	}
	if err := queries.LockTenantDeliveryRooms(ctx, store.LockTenantDeliveryRoomsParams{
		TenantID: command.TenantID, RoomIds: []string{roomID},
	}); err != nil {
		return err
	}
	if err := expireDecisionWithOutcomeCode(ctx, tx, queries, command.TenantID, command.AgentActorID, command.DecisionID, messageID, OutcomeCodeWithdrawnByAgent); err != nil {
		return err
	}
	return tx.Commit(ctx)
}

// ExpireStoppedRunApprovals expires remaining pending connector_write cards
// created by a Room Run that received an explicit user Stop, refreshing each
// card in its Room without waking the stopped Run.
func (s *Service) ExpireStoppedRunApprovals(ctx context.Context, runID string) error {
	runID = strings.TrimSpace(runID)
	if s == nil || s.pool == nil || runID == "" {
		return nil
	}
	rows, err := s.pool.Query(ctx, `SELECT decision.id
 FROM decisions decision
 JOIN messages msg ON msg.id=decision.message_id AND msg.tenant_id=decision.tenant_id
 WHERE msg.local_run_id=$1 AND decision.kind='connector_write' AND decision.status='pending'
 ORDER BY decision.id`, runID)
	if err != nil {
		return err
	}
	ids, err := pgx.CollectRows(rows, pgx.RowTo[string])
	if err != nil {
		return err
	}
	var failures error
	for _, id := range ids {
		failures = errors.Join(failures, s.expireStoppedRunApproval(ctx, id, runID))
	}
	return failures
}

func (s *Service) expireStoppedRunApproval(ctx context.Context, decisionID, runID string) error {
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return err
	}
	defer tx.Rollback(ctx)
	stopped, err := isRunExplicitlyStopped(ctx, tx, runID)
	if err != nil || !stopped {
		return err
	}
	live, err := lockDecisionRoomScan(ctx, tx, decisionID)
	if err != nil || !live {
		return err
	}
	var tenantID, roomID, deciderActorID, messageID string
	err = tx.QueryRow(ctx, `SELECT decision.tenant_id, decision.room_id, decision.decider_actor_id, decision.message_id
 FROM decisions decision
 JOIN messages msg ON msg.id=decision.message_id AND msg.tenant_id=decision.tenant_id
 WHERE decision.id=$1 AND msg.local_run_id=$2 AND decision.kind='connector_write' AND decision.status='pending'
 FOR UPDATE OF decision SKIP LOCKED`, decisionID, runID).Scan(&tenantID, &roomID, &deciderActorID, &messageID)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil
	}
	if err != nil {
		return err
	}
	queries := store.New(tx)
	if err := queries.LockTenantDeliveryRooms(ctx, store.LockTenantDeliveryRoomsParams{
		TenantID: tenantID, RoomIds: []string{roomID},
	}); err != nil {
		return err
	}
	if err := expireDecisionWithOutcomeCode(ctx, tx, queries, tenantID, deciderActorID, decisionID, messageID, OutcomeCodeStoppedByUser); err != nil {
		return err
	}
	return tx.Commit(ctx)
}

func connectorWriteDecisionRunID(ctx context.Context, tx pgx.Tx, decisionID string) (string, error) {
	var runID pgtype.Text
	err := tx.QueryRow(ctx, `SELECT msg.local_run_id
 FROM decisions decision
 JOIN messages msg ON msg.id=decision.message_id AND msg.tenant_id=decision.tenant_id
 WHERE decision.id=$1 AND decision.kind='connector_write'`, decisionID).Scan(&runID)
	if errors.Is(err, pgx.ErrNoRows) {
		return "", nil
	}
	return runID.String, err
}

func isRunExplicitlyStopped(ctx context.Context, tx pgx.Tx, runID string) (bool, error) {
	var cancellationRequested bool
	err := tx.QueryRow(ctx, `SELECT cancellation_requested FROM agent_local_runs WHERE run_id=$1 FOR SHARE`, runID).Scan(&cancellationRequested)
	if errors.Is(err, pgx.ErrNoRows) {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	return cancellationRequested, nil
}

// isOwnedRunExplicitlyStopped checks explicit user Stop for a claimed Run
// (even if the Run already reached terminal "canceled" status) while verifying
// that the Run belongs to the requesting Agent.
func isOwnedRunExplicitlyStopped(ctx context.Context, tx pgx.Tx, runID, agentManagementID string, principal *agentcredential.Principal) (bool, error) {
	var cancellationRequested bool
	var err error
	if principal != nil {
		err = tx.QueryRow(ctx, `SELECT run.cancellation_requested
 FROM agent_local_runs run
 JOIN agent_execution_contexts context ON context.context_key=run.context_key
 WHERE run.run_id=$1 AND context.tenant_id=$2 AND context.agent_actor_id=$3
 FOR SHARE OF run`, runID, principal.TenantID, principal.AgentActorID).Scan(&cancellationRequested)
	} else {
		err = tx.QueryRow(ctx, `SELECT run.cancellation_requested
 FROM agent_local_runs run
 JOIN agent_execution_contexts context ON context.context_key=run.context_key
 JOIN agent_registrations reg ON reg.actor_id=context.agent_actor_id AND reg.tenant_id=context.tenant_id
 WHERE run.run_id=$1 AND reg.agent_management_id=$2
 FOR SHARE OF run`, runID, agentManagementID).Scan(&cancellationRequested)
	}
	if errors.Is(err, pgx.ErrNoRows) {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	return cancellationRequested, nil
}

func expireDecisionWithOutcomeCode(
	ctx context.Context,
	tx pgx.Tx,
	queries *store.Queries,
	tenantID, actorID, decisionID, messageID, outcomeCode string,
) error {
	resultJSON, err := json.Marshal(decisionStoredResult{OutcomeCode: outcomeCode})
	if err != nil {
		return err
	}
	tag, err := tx.Exec(ctx, `UPDATE decisions
 SET status='expired', finished_at=clock_timestamp(), result=$2::jsonb
 WHERE id=$1 AND status='pending'`, decisionID, resultJSON)
	if err != nil {
		return err
	}
	if tag.RowsAffected() == 0 {
		return nil
	}
	return messagecreation.AdvanceCards(ctx, queries, tenantID, actorID, []string{messageID})
}
