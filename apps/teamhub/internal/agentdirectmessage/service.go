package agentdirectmessage

import (
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"net/http"
	"regexp"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentauth"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/idempotency"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/messagecreation"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/roomcreation"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/tenantmembership"
)

const (
	sendDirectMessageToolName = "send_direct_message"
	idempotencyOperation      = "send_direct_message"
	maxMessages               = 100
)

var (
	ErrIdentityInvalid     = errors.New("Agent identity is invalid")
	ErrInvalid             = errors.New("Agent Direct Message input is invalid")
	ErrForbidden           = errors.New("Agent Direct Message is forbidden")
	ErrIdempotencyConflict = errors.New("Agent Direct Message invocation was reused with different input")
	ErrSponsorUnavailable  = errors.New("Agent Direct Message Human sponsor is unavailable")
	ErrUnavailable         = errors.New("Agent Direct Message service is unavailable")
	invocationPattern      = regexp.MustCompile(`^agent-invocation-sha256:[a-f0-9]{64}$`)
)

type Input struct {
	InvocationID string
	Messages     []string
	HandoffID    string
	HandoffState string
}

type Result struct {
	Accepted    bool
	InboxID     string
	MessageIDs  []string
	RoomCreated bool
	Replay      bool
}

type persistedResult struct {
	Accepted    bool     `json:"accepted"`
	InboxID     string   `json:"inbox_id"`
	MessageIDs  []string `json:"message_ids"`
	RoomCreated bool     `json:"room_created"`
}

type Service struct {
	pool          *pgxpool.Pool
	authorizer    *agentauth.Service
	createMessage func(context.Context, *store.Queries, messagecreation.Draft) (messagecreation.Result, error)
}

func New(pool *pgxpool.Pool, authorizer *agentauth.Service) *Service {
	return &Service{pool: pool, authorizer: authorizer, createMessage: messagecreation.Create}
}

func (s *Service) Send(
	ctx context.Context,
	contextToken string,
	input Input,
) (Result, error) {
	contents, normalizedMessages, err := normalizeInput(input)
	if err != nil {
		return Result{}, err
	}
	if s == nil || s.pool == nil || s.authorizer == nil || s.createMessage == nil {
		return Result{}, ErrUnavailable
	}
	// Creating the first Direct Room admits the Agent into a new Room (which
	// takes the Agent lock before any row lock), and same-Run duplicate
	// detection requires the per-(run, inbox) advisory lock before any row
	// lock. Both identities are known only after authorization, so a send that
	// needs either lock rolls back and retries holding them from the start.
	var locks sendLocks
	for range 3 {
		result, err := s.send(ctx, contextToken, input, contents, normalizedMessages, locks)
		var needAgent agentLockRequired
		if errors.As(err, &needAgent) {
			locks.agentID = needAgent.agentID
			continue
		}
		var needDedup dedupLockRequired
		if errors.As(err, &needDedup) {
			locks.dedupRunID = needDedup.runID
			locks.dedupRoomID = needDedup.roomID
			continue
		}
		return result, err
	}
	return Result{}, ErrUnavailable
}

type sendLocks struct {
	agentID     string
	dedupRunID  string
	dedupRoomID string
}

type agentLockRequired struct{ agentID string }

func (agentLockRequired) Error() string {
	return "creating the Direct Room requires the Agent lock first"
}

type dedupLockRequired struct {
	runID  string
	roomID string
}

func (dedupLockRequired) Error() string {
	return "same-Run duplicate check requires the Run dedup lock first"
}

func (s *Service) send(
	ctx context.Context,
	contextToken string,
	input Input,
	contents []messagecreation.Content,
	normalizedMessages []string,
	locks sendLocks,
) (Result, error) {
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return Result{}, err
	}
	defer func() { _ = tx.Rollback(ctx) }()
	queries := store.New(tx)
	if locks.dedupRunID != "" && locks.dedupRoomID != "" {
		if err := messagecreation.LockRunMessageDedup(ctx, queries, locks.dedupRunID, locks.dedupRoomID); err != nil {
			return Result{}, err
		}
	}
	if locks.agentID != "" {
		if err := tenantmembership.LockAgent(ctx, queries, locks.agentID); err != nil {
			return Result{}, err
		}
	}

	authorization, err := s.authorizer.AuthorizeInTx(
		ctx,
		tx,
		contextToken,
		sendDirectMessageToolName,
	)
	if err != nil {
		return Result{}, err
	}

	authority, err := resolveAuthorityForShare(ctx, tx, authorization)
	if err != nil {
		switch {
		case errors.Is(err, ErrSponsorUnavailable):
			return Result{}, ErrSponsorUnavailable
		case errors.Is(err, ErrIdentityInvalid):
			return Result{}, ErrIdentityInvalid
		default:
			return Result{}, err
		}
	}
	tenantID := authorization.TenantID
	if authority.Agent.ID != authorization.AgentActorID ||
		authority.Agent.TenantID != tenantID ||
		authority.Sponsor.TenantID != tenantID ||
		locks.agentID != "" && locks.agentID != authority.Agent.ID {
		return Result{}, ErrUnavailable
	}

	requestHash := hashNormalizedMessages(normalizedMessages)
	if input.HandoffID != "" {
		encoded, err := json.Marshal(struct {
			HandoffID string   `json:"handoff_id"`
			State     string   `json:"state"`
			Messages  []string `json:"messages"`
		}{input.HandoffID, input.HandoffState, normalizedMessages})
		if err != nil {
			return Result{}, err
		}
		requestHash = sha256.Sum256(encoded)
	}
	idempotencyKey := agentauth.IdempotencyKey(idempotencyOperation, input.InvocationID)
	if err := idempotency.Lock(ctx, tx, idempotency.AgentKey(authority.Agent.ID, idempotencyOperation, idempotencyKey)); err != nil {
		return Result{}, err
	}
	if replay, found, err := lookupReplay(
		ctx,
		tx,
		authority.Agent.ID,
		authority.Sponsor.ID,
		tenantID,
		idempotencyKey,
		requestHash[:],
	); err != nil {
		return Result{}, err
	} else if found {
		if err := tx.Commit(ctx); err != nil {
			return Result{}, err
		}
		return replay, nil
	}

	room, err := queries.GetDirectRoomByPair(ctx, store.GetDirectRoomByPairParams{
		TenantID: tenantID, HumanActorID: authority.Sponsor.ID, AgentActorID: authority.Agent.ID,
	})
	if err != nil && !errors.Is(err, pgx.ErrNoRows) {
		return Result{}, err
	}
	roomID := room.ID
	roomCreated := false
	if err != nil || room.DeletionStartedAt.Valid {
		if locks.agentID == "" {
			return Result{}, agentLockRequired{agentID: authority.Agent.ID}
		}
		direct, err := roomcreation.OpenOrCreateDirectRoom(ctx, queries, roomcreation.DirectSpec{
			TenantID: tenantID, Human: authority.Sponsor, Agent: authority.Agent,
			ByAgent: true, Name: authority.Agent.DisplayName,
		})
		if err != nil {
			return Result{}, translateCreationError(err)
		}
		roomID, roomCreated = direct.Room.ID, direct.Created
	}

	if input.HandoffID != "" {
		if authorization.RoomID == "" || authorization.ParticipantTaskID != "" {
			return Result{}, ErrForbidden
		}
		// A leave must not commit between the authorization read and the report.
		if err := roomcreation.LockMemberships(ctx, queries, roomID, authorization.RoomID); err != nil {
			return Result{}, err
		}
		handoff, err := queries.GetRoomHandoff(ctx, input.HandoffID)
		if errors.Is(err, pgx.ErrNoRows) || err == nil && (handoff.TenantID != tenantID || handoff.AgentActorID != authority.Agent.ID || handoff.HumanActorID != authority.Sponsor.ID || handoff.RoomID != authorization.RoomID || handoff.OriginRoomID != roomID || authorization.ParticipantTaskID != "") {
			return Result{}, ErrForbidden
		}
		if err != nil {
			return Result{}, err
		}
		for _, actorID := range []string{authority.Agent.ID, authority.Sponsor.ID} {
			if _, err := queries.GetRoomHandoffMember(ctx, store.GetRoomHandoffMemberParams{RoomID: handoff.RoomID, ActorID: actorID}); errors.Is(err, pgx.ErrNoRows) {
				return Result{}, ErrForbidden
			} else if err != nil {
				return Result{}, err
			}
		}
	}
	localRunID, err := messagecreation.ResolveRunClaim(ctx, queries, tenantID, authority.Agent.ID, roomID)
	if err != nil {
		return Result{}, err
	}
	if localRunID.Valid {
		if locks.dedupRunID != localRunID.String || locks.dedupRoomID != roomID {
			return Result{}, dedupLockRequired{runID: localRunID.String, roomID: roomID}
		}
		candidates := make([]messagecreation.VisibleMessageFingerprint, 0, len(contents))
		for _, content := range contents {
			candidates = append(candidates, messagecreation.PlainTextFingerprint(content.RawMessage, ""))
		}
		if err := messagecreation.CheckRunDuplicateVisibleMessages(
			ctx,
			queries,
			messagecreation.RunDedupScope{
				RunID:         localRunID.String,
				TenantID:      tenantID,
				RoomID:        roomID,
				AuthorActorID: authority.Agent.ID,
			},
			candidates...,
		); err != nil {
			return Result{}, err
		}
	}
	handoffState := input.HandoffState
	if input.HandoffID != "" && handoffState == "" {
		handoffState = "working"
	}
	messageIDs := make([]string, 0, len(contents))
	for _, content := range contents {
		created, err := s.createMessage(ctx, queries, messagecreation.Draft{
			TenantID: tenantID, RoomID: roomID, Author: authority.Agent, Content: content,
			TrustedRunID: localRunID.String,
		})
		if err != nil {
			return Result{}, err
		}
		if input.HandoffID != "" {
			if err := queries.CreateRoomHandoffReport(ctx, store.CreateRoomHandoffReportParams{
				MessageID: created.Message.ID, HandoffID: input.HandoffID, HandoffState: handoffState,
			}); err != nil {
				return Result{}, err
			}
		}
		messageIDs = append(messageIDs, created.Message.ID)
	}
	if input.HandoffID != "" {
		if err := queries.SetRoomHandoffState(ctx, store.SetRoomHandoffStateParams{ID: input.HandoffID, State: handoffState}); err != nil {
			return Result{}, err
		}
		if err := queries.NotifyVoiceLiveRoomAlert(ctx, store.NotifyVoiceLiveRoomAlertParams{RoomID: roomID, WakeID: input.HandoffID}); err != nil {
			return Result{}, err
		}
	}
	stored := persistedResult{
		Accepted: true, InboxID: "room:" + roomID, MessageIDs: messageIDs,
		RoomCreated: roomCreated}
	body, err := json.Marshal(stored)
	if err != nil {
		return Result{}, err
	}
	if err := idempotency.Save(ctx, tx, idempotency.AgentKey(authority.Agent.ID, idempotencyOperation, idempotencyKey), requestHash[:], idempotency.Record{
		ResourceID: roomID, Status: http.StatusOK, Body: body,
	}); err != nil {
		return Result{}, err
	}
	if err := tx.Commit(ctx); err != nil {
		return Result{}, err
	}
	return resultFromPersisted(stored, false), nil
}

// agentAuthority is the Agent writing and the Human sponsor it writes to.
type agentAuthority struct {
	Agent   store.Actor
	Sponsor store.Actor
}

func resolveAuthorityForShare(ctx context.Context, tx pgx.Tx, identity agentauth.Authorization) (agentAuthority, error) {
	row := tx.QueryRow(ctx, `
		SELECT agent.id,agent.tenant_id,agent.kind,agent.display_name,
		       agent.account_id,agent.handle,agent.created_at,
		       sponsor.id,sponsor.tenant_id,sponsor.kind,sponsor.display_name,
		       sponsor.account_id,sponsor.handle,sponsor.created_at
		FROM agent_registrations registration
		JOIN actors agent
		  ON agent.id=registration.actor_id AND agent.tenant_id=registration.tenant_id
		JOIN actors sponsor
		  ON sponsor.id=registration.created_by_actor_id
		 AND sponsor.tenant_id=registration.tenant_id
		WHERE registration.agent_management_id=$1
		  AND registration.actor_id=$2
		  AND registration.tenant_id=$3
		  AND registration.status='active'
		FOR SHARE OF registration,agent,sponsor
	`, identity.AgentID, identity.AgentActorID, identity.TenantID)
	var authority agentAuthority
	err := row.Scan(
		&authority.Agent.ID,
		&authority.Agent.TenantID,
		&authority.Agent.Kind,
		&authority.Agent.DisplayName,
		&authority.Agent.AccountID,
		&authority.Agent.Handle,
		&authority.Agent.CreatedAt,
		&authority.Sponsor.ID,
		&authority.Sponsor.TenantID,
		&authority.Sponsor.Kind,
		&authority.Sponsor.DisplayName,
		&authority.Sponsor.AccountID,
		&authority.Sponsor.Handle,
		&authority.Sponsor.CreatedAt,
	)
	if errors.Is(err, pgx.ErrNoRows) {
		return agentAuthority{}, ErrIdentityInvalid
	}
	if err != nil {
		return agentAuthority{}, err
	}
	if authority.Agent.Kind != "agent" {
		return agentAuthority{}, ErrIdentityInvalid
	}
	if authority.Sponsor.Kind != "human" || !authority.Sponsor.AccountID.Valid || authority.Sponsor.AccountID.String == "" {
		return agentAuthority{}, ErrSponsorUnavailable
	}
	return authority, nil
}

func normalizeInput(input Input) ([]messagecreation.Content, []string, error) {
	if input.HandoffID == "" && input.HandoffState != "" || input.HandoffState != "" && input.HandoffState != "working" && input.HandoffState != "waiting_for_user" && input.HandoffState != "completed" {
		return nil, nil, ErrInvalid
	}

	if !invocationPattern.MatchString(input.InvocationID) || len(input.Messages) < 1 || len(input.Messages) > maxMessages {
		return nil, nil, ErrInvalid
	}
	contents := make([]messagecreation.Content, 0, len(input.Messages))
	normalizedMessages := make([]string, 0, len(input.Messages))
	for _, message := range input.Messages {
		content, err := messagecreation.Normalize([]messagecreation.Segment{{Type: "text", Content: message}})
		if err != nil {
			return nil, nil, ErrInvalid
		}
		contents = append(contents, content)
		normalizedMessages = append(normalizedMessages, content.RawMessage)
	}
	return contents, normalizedMessages, nil
}

func hashNormalizedMessages(messages []string) [sha256.Size]byte {
	encoded, err := json.Marshal(messages)
	if err != nil {
		panic(err)
	}
	return sha256.Sum256(encoded)
}

func lookupReplay(
	ctx context.Context,
	tx pgx.Tx,
	agentActorID string,
	sponsorActorID string,
	tenantID string,
	idempotencyKey string,
	requestHash []byte,
) (Result, bool, error) {
	record, found, err := idempotency.Lookup(ctx, tx, idempotency.AgentKey(agentActorID, idempotencyOperation, idempotencyKey), requestHash)
	if errors.Is(err, idempotency.ErrConflict) {
		return Result{}, false, ErrIdempotencyConflict
	}
	if err != nil || !found {
		return Result{}, false, err
	}
	queries := store.New(tx)
	currentRoom, err := queries.GetDirectRoomByPair(ctx, store.GetDirectRoomByPairParams{
		TenantID: tenantID, HumanActorID: sponsorActorID, AgentActorID: agentActorID,
	})
	if err != nil || currentRoom.ID != record.ResourceID {
		return Result{}, false, ErrUnavailable
	}
	var stored persistedResult
	if err := json.Unmarshal(record.Body, &stored); err != nil ||
		!stored.Accepted || stored.InboxID != "room:"+record.ResourceID ||
		len(stored.MessageIDs) < 1 || len(stored.MessageIDs) > maxMessages {
		return Result{}, false, ErrUnavailable
	}
	for _, messageID := range stored.MessageIDs {
		if messageID == "" {
			return Result{}, false, ErrUnavailable
		}
	}
	return resultFromPersisted(stored, true), true, nil
}

func resultFromPersisted(stored persistedResult, replay bool) Result {
	return Result{
		Accepted:    stored.Accepted,
		InboxID:     stored.InboxID,
		MessageIDs:  append([]string(nil), stored.MessageIDs...),
		RoomCreated: stored.RoomCreated,
		Replay:      replay,
	}
}

func translateCreationError(err error) error {
	switch {
	case errors.Is(err, roomcreation.ErrNotFound), errors.Is(err, roomcreation.ErrAgentUnavailable):
		return ErrIdentityInvalid
	case errors.Is(err, roomcreation.ErrInvalid), errors.Is(err, roomcreation.ErrAgentSponsorRequired),
		errors.Is(err, roomcreation.ErrDirectRoomDeleting):
		return ErrUnavailable
	default:
		return err
	}
}
