package voicemedia

import (
	"context"
	"encoding/json"
	"errors"
	"time"
)

var (
	// ErrLiveUnavailable reports that the Room has no Agent that can join Live.
	ErrLiveUnavailable = errors.New("Live requires an eligible Room Agent")
	// ErrLiveSessionActive reports that another Live session is already active in the Room.
	ErrLiveSessionActive       = errors.New("Live is already active in this Room")
	ErrProviderUnavailable     = errors.New("voice media provider is unavailable")
	ErrSessionClosed           = errors.New("voice session is closed")
	ErrCaptureConflict         = errors.New("voice capture state conflicts with the requested operation")
	ErrTranscriptIncomplete    = errors.New("voice capture transcript is incomplete")
	ErrTranscriptIntegrityLost = errors.New("voice capture has an unconfirmed input interval")
	ErrNoSalvageMedia          = errors.New("voice media salvage prefix has no segments")
	errPublisherAbsent         = errors.New("voice publisher is absent")
)

const (
	PurposeHardwareControl = "hardware_control"
	PurposeChatDictation   = "chat_dictation"
	PurposeChatLive        = "chat_live"
)

// Live voice backend engines selected for a chat_live session.
const (
	LiveEngineXAI      = "xai"
	LiveEngineCascaded = "cascaded"
)

// The client that publishes a VoiceSession's microphone. A mobile Live
// session has no page to read or operate.
const (
	ClientWeb    = "web"
	ClientMobile = "mobile"
)

type VoiceSession struct {
	ID                     string
	TenantID               string
	RoomID                 string
	CreatedByActorID       string
	LiveAgentActorID       string
	Status                 string
	Purpose                string
	CredentialGeneration   int64
	InputReadyGeneration   *int64
	RuntimeFailureCode     string
	RuntimeFailureTerminal *bool
	InputStartedOffsetMs   *int64
	InputEndedOffsetMs     *int64
	LastFailureCode        string
	PartialTranscript      string
	PartialStartOffsetMs   *int64
	PartialEndOffsetMs     *int64
	CreatedAt              time.Time
	UpdatedAt              time.Time
	ClosedAt               *time.Time
}

// TtsDispatchConfig is embedded inside dictation SpeechDispatchConfig so
// voice-runtime can synthesize spoken replies on the owner's Local Computer.
type TtsDispatchConfig struct {
	Engine            string   `json:"engine"`
	ComputerID        string   `json:"computer_id,omitempty"`
	ModelID           string   `json:"model_id,omitempty"`
	Voice             string   `json:"voice,omitempty"`
	Speed             *float64 `json:"speed,omitempty"`
	UseGPU            *bool    `json:"use_gpu,omitempty"`
	KeepLoadedSeconds *int     `json:"keep_loaded_seconds,omitempty"`
	TenantID          string   `json:"tenant_id,omitempty"`
	OwnerActorID      string   `json:"owner_actor_id,omitempty"`
}

// SpeechDispatchConfig is embedded in LiveKit job dispatch metadata so
// voice-runtime selects the resolved transcription provider and parameters.
type SpeechDispatchConfig struct {
	Provider          string             `json:"provider"`
	LiveEngine        string             `json:"live_engine,omitempty"`
	ComputerID        string             `json:"computer_id,omitempty"`
	ModelID           string             `json:"model_id,omitempty"`
	Language          string             `json:"language,omitempty"`
	UseGPU            *bool              `json:"use_gpu,omitempty"`
	KeepLoadedSeconds *int               `json:"keep_loaded_seconds,omitempty"`
	TenantID          string             `json:"tenant_id,omitempty"`
	OwnerActorID      string             `json:"owner_actor_id,omitempty"`
	Tts               *TtsDispatchConfig `json:"tts,omitempty"`
}

type CreateVoiceSessionRequest struct {
	AccountID string
	// AuthSessionID is the login session the VoiceSession belongs to.
	AuthSessionID string
	RoomID        string
	Purpose       string
	// Client is ClientWeb or ClientMobile; empty means ClientWeb.
	Client string
	// SpeechConfig is optional serialized SpeechDispatchConfig persisted with
	// the session so reconnects and reconciles emit identical dispatch metadata.
	SpeechConfig json.RawMessage
}

type PublisherGrant struct {
	Endpoint   string
	Credential string
	ExpiresAt  time.Time
	Generation int64
}

type Capture struct {
	SourceAudioDocumentVersionID  string
	TranscriptRecoveryStatus      string
	TranscriptRecoveryProgressMS  int64
	TranscriptRecoveryTotalMS     int64
	TranscriptRecoveryAttempt     int64
	TranscriptRecoveryMaxAttempts int64
	AudioDocumentVersionID        string
	TranscriptDocumentVersionID   string
	ID                            string
	VoiceSessionID                string
	RoomID                        string
	Status                        string
	RequestedStartOffsetMS        int64
	ArchivedThroughMS             *int64
	GapCount                      int64
	GapDurationMS                 int64
	LastFailureCode               string
	// QuickNotesState is pending, ready or failed once the completion
	// Message promised quick notes; QuickNotes holds them when ready.
	QuickNotesState string
	QuickNotes      []byte
	CreatedAt       time.Time
	UpdatedAt       time.Time
}

type BeginCaptureRequest struct {
	AccountID      string
	VoiceSessionID string
	RoomID         string
	StartOffsetMS  int64
}

type EndCaptureRequest struct {
	AccountID        string
	CaptureSessionID string
	EndOffsetMS      int64
}

type MaterializeRequest struct {
	AccountID        string
	CaptureSessionID string
	FromMS           int64
	ThroughMS        int64
	Purpose          string
}

type MaterializedAudio struct {
	ObjectKey  string
	Filename   string
	MediaType  string
	DurationMS int64
	SizeBytes  int64
	SHA256     string
}

type Plane interface {
	CreateVoiceSession(context.Context, CreateVoiceSessionRequest) (VoiceSession, error)
	GetVoiceSession(context.Context, string, string) (VoiceSession, error)
	GetActiveVoiceSession(context.Context, string, string, string) (VoiceSession, error)
	IssuePublisherGrant(context.Context, string, string) (PublisherGrant, error)
	CloseVoiceSession(context.Context, string, string) (VoiceSession, error)
	BeginCapture(context.Context, BeginCaptureRequest) (Capture, error)
	GetCapture(context.Context, string, string) (Capture, error)
	GetActiveCapture(context.Context, string, string) (Capture, error)
	EndCapture(context.Context, EndCaptureRequest) (Capture, error)
	RecordPublisherAbsence(context.Context, string, string, int64, int64) error
	RetryTranscriptRecovery(context.Context, string, string) error
	WakeMaterialization(context.Context, string) error
}

type providerSession struct {
	Purpose             string
	RequirePublisher    bool
	VoiceSessionID      string
	RoomName            string
	ParticipantIdentity string
	CreatedAt           time.Time
	LastInputStartedAt  time.Time
	SpeechConfig        json.RawMessage
}

type providerCapture struct {
	VoiceSessionID   string
	CaptureSessionID string
	EpochID          string
	EpochIndex       int32
	RoomName         string
	StagingPrefix    string
	EgressID         string
}

type providerObservation struct {
	State             string
	StartedAt         time.Time
	Missing           bool
	EgressID          string
	PlaylistObjectKey string
	ArchivedThroughMS int64
}

type provider interface {
	EnsureSession(context.Context, providerSession) error
	IssuePublisherGrant(context.Context, providerSession, int64) (PublisherGrant, error)
	RevokePublisher(context.Context, providerSession) error
	StartCapture(context.Context, providerCapture) (providerObservation, error)
	ObserveCapture(context.Context, providerCapture) (providerObservation, error)
	StopCapture(context.Context, providerCapture) (providerObservation, error)
}

// RuntimeInputStatus reports the live readiness and ASR failure state observed
// from the Voice Runtime agent participant for one publisher generation.
type RuntimeInputStatus struct {
	InputReadyGeneration   int64
	RuntimeFailureCode     string
	RuntimeFailureTerminal bool
}

type runtimeInputStatusProvider interface {
	RuntimeInputStatus(context.Context, providerSession, int64) (RuntimeInputStatus, error)
}

type dictationCommitProvider interface {
	CommitDictationTurn(context.Context, providerSession, string) error
}

type publisherDisconnector interface {
	DisconnectPublisher(context.Context, providerSession) error
}

type materializer interface {
	Materialize(context.Context, MaterializeRequest) (MaterializedAudio, error)
}

type stagingCleaner interface {
	DeleteCaptureStaging(context.Context, string) error
}

type salvageInspector interface {
	InspectSalvagePrefix(context.Context, string) (int64, error)
	SegmentCount(context.Context, string, int64) (int64, error)
}
