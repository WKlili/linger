package typedcard

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"strings"

	"github.com/jackc/pgx/v5"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/idempotency"
)

// ErrOperationInFlight is returned when a second request arrives with an
// X-TeamHub-Operation-Id whose first request is still executing or creating
// its confirmation card.
var ErrOperationInFlight = errors.New("connected app operation is already in progress")

// ConnectorOperationSpec identifies a connected-app tool call for idempotency
// comparison, including legacy confirmation cards whose stored request hash
// pre-dated the current hash format.
type ConnectorOperationSpec struct {
	ConnectionID string
	ToolSlug     string
	ToolVersion  string
	Arguments    map[string]any
}

// ConnectorOperationReplay describes an already-recorded operation returned by
// ReserveConnectorOperation when the key was previously used with the same call.
type ConnectorOperationReplay struct {
	// Decision is non-nil when the operation already created a confirmation card.
	Decision *CreateResult
	// ResponseStatus and ResponseBody hold a direct-execution outcome (200 OK
	// with JSON data, or 409 for a previous uncertain dispatch).
	ResponseStatus int
	ResponseBody   []byte
}

// ReserveConnectorOperation atomically claims an X-TeamHub-Operation-Id before
// policy evaluation and external execution. Concurrent duplicates receive
// ErrOperationInFlight, mismatched calls receive ErrIdempotencyConflict, and
// completed operations (whether direct execution or a confirmation card,
// including pre-upgrade legacy hashes) return their replay record.
func (s *Service) ReserveConnectorOperation(
	ctx context.Context,
	roomID, agentActorID, operationID string,
	requestHash []byte,
	spec ConnectorOperationSpec,
) (ConnectorOperationReplay, bool, error) {
	if s == nil || s.pool == nil || roomID == "" || agentActorID == "" || operationID == "" {
		return ConnectorOperationReplay{}, false, nil
	}
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return ConnectorOperationReplay{}, false, err
	}
	defer tx.Rollback(ctx)

	key := idempotency.AgentKey(agentActorID, "createAgentMessage:"+roomID, operationID)
	if err := idempotency.Lock(ctx, tx, key); err != nil {
		return ConnectorOperationReplay{}, false, err
	}
	record, storedHash, found, err := idempotency.Stored(ctx, tx, key)
	if err != nil {
		return ConnectorOperationReplay{}, false, err
	}
	if !found {
		if err := idempotency.Reserve(ctx, tx, key, requestHash, idempotency.Record{Status: http.StatusAccepted}); err != nil {
			return ConnectorOperationReplay{}, false, err
		}
		if err := tx.Commit(ctx); err != nil {
			return ConnectorOperationReplay{}, false, err
		}
		return ConnectorOperationReplay{}, false, nil
	}
	if !bytes.Equal(storedHash, requestHash) {
		matched, legacyErr := matchesStoredConnectorDecision(ctx, tx, record.ResourceID, spec)
		if legacyErr != nil {
			return ConnectorOperationReplay{}, false, legacyErr
		}
		if !matched {
			return ConnectorOperationReplay{}, false, ErrIdempotencyConflict
		}
	}
	if record.Reserved {
		return ConnectorOperationReplay{}, false, ErrOperationInFlight
	}
	if record.ResourceID != "" {
		decisionID, err := decisionOfMessage(ctx, tx, record.ResourceID)
		if err != nil {
			return ConnectorOperationReplay{}, false, err
		}
		return ConnectorOperationReplay{
			Decision: &CreateResult{
				Status:     record.Status,
				Body:       record.Body,
				MessageID:  record.ResourceID,
				DecisionID: decisionID,
				Replay:     true,
			},
		}, true, nil
	}
	return ConnectorOperationReplay{
		ResponseStatus: record.Status,
		ResponseBody:   record.Body,
	}, true, nil
}

// CompleteConnectorOperation finalizes a reserved connected-app operation with
// its direct-execution outcome (200 OK JSON body or 409 uncertain marker).
func (s *Service) CompleteConnectorOperation(
	ctx context.Context,
	roomID, agentActorID, operationID string,
	status int,
	body []byte,
) error {
	if s == nil || s.pool == nil || roomID == "" || agentActorID == "" || operationID == "" {
		return nil
	}
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return err
	}
	defer tx.Rollback(ctx)
	key := idempotency.AgentKey(agentActorID, "createAgentMessage:"+roomID, operationID)
	if err := idempotency.Lock(ctx, tx, key); err != nil {
		return err
	}
	if err := idempotency.Complete(ctx, tx, key, idempotency.Record{Status: status, Body: body}); err != nil && !errors.Is(err, idempotency.ErrNotPending) {
		return err
	}
	return tx.Commit(ctx)
}

// ReleaseConnectorOperation deletes an unfinished reservation after a
// pre-dispatch rejection so the caller can cleanly retry the operation ID.
func (s *Service) ReleaseConnectorOperation(ctx context.Context, roomID, agentActorID, operationID string) error {
	if s == nil || s.pool == nil || roomID == "" || agentActorID == "" || operationID == "" {
		return nil
	}
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return err
	}
	defer tx.Rollback(ctx)
	key := idempotency.AgentKey(agentActorID, "createAgentMessage:"+roomID, operationID)
	if err := idempotency.Lock(ctx, tx, key); err != nil {
		return err
	}
	if err := idempotency.DeleteReserved(ctx, tx, key); err != nil {
		return err
	}
	return tx.Commit(ctx)
}

// matchesStoredConnectorDecision checks whether a previously stored
// connector_write confirmation card matches spec's exact call parameters,
// allowing legacy pre-upgrade request hashes to replay cleanly without false
// idempotency conflicts.
func matchesStoredConnectorDecision(ctx context.Context, tx pgx.Tx, messageID string, spec ConnectorOperationSpec) (bool, error) {
	if messageID == "" {
		return false, nil
	}
	var rawRequest []byte
	err := tx.QueryRow(ctx, `SELECT request FROM decisions WHERE message_id=$1 AND kind='connector_write'`, messageID).Scan(&rawRequest)
	if errors.Is(err, pgx.ErrNoRows) {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	return storedConnectorRequestMatches(rawRequest, spec), nil
}

func storedConnectorRequestMatches(rawRequest []byte, spec ConnectorOperationSpec) bool {
	var req ConnectorWriteRequest
	if json.Unmarshal(rawRequest, &req) != nil {
		return false
	}
	var storedAction struct {
		ToolSlug    string         `json:"tool_slug"`
		ToolVersion string         `json:"tool_version"`
		Arguments   map[string]any `json:"arguments"`
	}
	if json.Unmarshal(req.Action, &storedAction) != nil {
		return false
	}
	if strings.TrimSpace(req.ConnectionID) != strings.TrimSpace(spec.ConnectionID) ||
		strings.TrimSpace(storedAction.ToolSlug) != strings.TrimSpace(spec.ToolSlug) ||
		strings.TrimSpace(storedAction.ToolVersion) != strings.TrimSpace(spec.ToolVersion) {
		return false
	}
	left, leftOK := canonicalJSONBytes(storedAction.Arguments)
	right, rightOK := canonicalJSONBytes(spec.Arguments)
	return leftOK && rightOK && bytes.Equal(left, right)
}

func canonicalJSONBytes(value map[string]any) ([]byte, bool) {
	if value == nil {
		value = map[string]any{}
	}
	// Round-trip through JSON so json.Number and float64 compare identically.
	encoded, err := json.Marshal(value)
	if err != nil {
		return nil, false
	}
	var normalized any
	if json.Unmarshal(encoded, &normalized) != nil {
		return nil, false
	}
	canonical, err := json.Marshal(normalized)
	if err != nil {
		return nil, false
	}
	return canonical, true
}
