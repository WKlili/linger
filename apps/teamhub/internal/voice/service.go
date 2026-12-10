// Package voice owns the voice features' business: the Live voice's tool
// calls, Captures and their transcript Documents, recording tasks, Capture
// questions, voice events and Pocket notes.
package voice

import (
	"context"
	"log/slog"
	"sync"
	"sync/atomic"
	"time"

	"github.com/jackc/pgx/v5/pgtype"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentconnectedapps"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentregistry"
	artifactstore "github.com/simplexai-labs/linger/apps/teamhub/internal/artifact"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/collaboration"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/composio"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/document"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/memoryclient"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/reminder"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/roomagent"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/typedcard"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/voicecaptureqa"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/voicemedia"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/voicequicknotes"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/workitem"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

// Deps are the services the voice features call.
type Deps struct {
	Pool               *pgxpool.Pool
	Artifacts          artifactstore.ObjectStore
	Documents          *document.Service
	DocumentComments   *document.CommentService
	Collaboration      *collaboration.Service
	Canvas             *agentconnectedapps.Canvas
	AgentConnectedApps *agentconnectedapps.Service
	Agents             *agentregistry.Service
	Reminders          *reminder.Service
	WorkItems          *workitem.Service
	// TypedCards answers the approval cards the user decides by voice.
	TypedCards     *typedcard.Service
	Memory         *memoryclient.Client
	LocalComputers roomagent.LocalComputerManagement
	// AgentRuns cancels active foreground Meta Runs on Live takeover.
	AgentRuns roomagent.RunManagement
	// Answerer answers recording questions; nil when no model is configured.
	Answerer voicecaptureqa.Answerer
	// QuickNotes writes a finished recording's quick notes; nil when no model
	// is configured.
	QuickNotes voicequicknotes.Writer
	// VoiceMedia is nil when no voice media provider is configured.
	VoiceMedia voicemedia.Plane
	Logger     *slog.Logger
}

// Service runs the voice features' commands and reads.
type Service struct {
	pool               *pgxpool.Pool
	queries            *store.Queries
	artifacts          artifactstore.ObjectStore
	documents          *document.Service
	documentComments   *document.CommentService
	collaboration      *collaboration.Service
	canvas             *agentconnectedapps.Canvas
	agentConnectedApps *agentconnectedapps.Service
	agents             *agentregistry.Service
	reminders          *reminder.Service
	workItems          *workitem.Service
	typedCards         *typedcard.Service
	memory             *memoryclient.Client
	localComputers     roomagent.LocalComputerManagement
	agentRuns          roomagent.RunManagement
	answerer           voicecaptureqa.Answerer
	quickNotes         voicequicknotes.Writer
	voiceMedia         voicemedia.Plane
	logger             *slog.Logger
	// slackSelfDMs keeps each Slack connection's DM with its own user;
	// Slack never changes a DM's channel.
	slackSelfDMs sync.Map
	// savedCanvasDrafts retains, per canvas and mail connection, the last
	// saved draft (draftID and metadata) so a subsequent save (including
	// after a failed job) updates the existing draft in place.
	savedCanvasDrafts sync.Map
	// canvasDraftJobsMu guards canvasDraftJobs so concurrent synchronous
	// and background saves share one claimed slot per canvas and connection.
	canvasDraftJobsMu sync.Mutex
	// canvasDraftJobs holds, per canvas and mail connection, the latest
	// claimed draft save.
	canvasDraftJobs map[string]*canvasDraftJob
	// canvasDraftSyncs holds, per Document, the timer that saves its draft
	// ahead once it stops changing.
	canvasDraftSyncs sync.Map
	// saveMailCanvasDraft overrides s.agentConnectedApps.SaveMailCanvasDraft in unit tests.
	saveMailCanvasDraft func(ctx context.Context, token, connectionID, target, draftID string, built agentconnectedapps.CanvasDraft) (composio.GmailDraft, error)
	// memoryRejectsOutputBudgetUntil holds the UnixNano deadline until which
	// live recall omits output_budget_chars after an older Memory service
	// rejected it with HTTP 400. Expiring after a TTL lets rolling upgrades
	// resume sending the budget automatically once Memory is upgraded.
	memoryRejectsOutputBudgetUntil atomic.Int64
}

// canvasDraftJob is one claimed draft save for a canvas and mail connection.
// Its results are read only after done closes.
type canvasDraftJob struct {
	digest       string
	namedDraftID string
	done         chan struct{}
	saved        savedCanvasDraft
	output       string
	err          error
}

// canvasDraftSync is a pending save ahead of one canvas's draft.
type canvasDraftSync struct {
	timer *time.Timer
}

// savedCanvasDraft is one mail draft saved from a canvas.
type savedCanvasDraft struct {
	draftID string
	// attachments names the files the draft carries.
	attachments []string
}

// New builds the Service.
func New(deps Deps) *Service {
	return &Service{
		pool: deps.Pool, queries: store.New(deps.Pool), artifacts: deps.Artifacts,
		documents: deps.Documents, documentComments: deps.DocumentComments, collaboration: deps.Collaboration, canvas: deps.Canvas,
		agentConnectedApps: deps.AgentConnectedApps, agents: deps.Agents, reminders: deps.Reminders, workItems: deps.WorkItems, typedCards: deps.TypedCards,
		memory: deps.Memory, localComputers: deps.LocalComputers, agentRuns: deps.AgentRuns, answerer: deps.Answerer, quickNotes: deps.QuickNotes, voiceMedia: deps.VoiceMedia, logger: deps.Logger,
	}
}

var internal = collaboration.Internal

func textValue(value string) pgtype.Text {
	return pgtype.Text{String: value, Valid: value != ""}
}

func documentVersionModel(value document.Version) httpapi.DocumentVersion {
	model := httpapi.DocumentVersion{
		Id: value.ID, DocumentId: value.DocumentID, VersionNumber: value.VersionNumber,
		Filename: value.Filename, RepresentationFormat: value.RepresentationFormat,
		MediaType: value.MediaType, SizeBytes: value.SizeBytes, Sha256: value.SHA256,
		CreatedBy: httpapi.ActorRef{
			Id: value.CreatedBy.ID, TenantId: value.CreatedBy.TenantID,
			Kind: httpapi.ActorKind(value.CreatedBy.Kind), DisplayName: value.CreatedBy.DisplayName,
		},
		Source:    httpapi.DocumentVersionSource(value.Source),
		CreatedAt: value.CreatedAt,
	}
	model.SourceRevisionId = value.SourceRevisionID
	model.BaseVersionId = value.BaseVersionID
	model.SourceInvocationId = value.SourceInvocationID
	if value.ExporterSchemaVersion > 0 {
		model.ExporterSchemaVersion = &value.ExporterSchemaVersion
	}
	return model
}
