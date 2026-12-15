// Code generated from contracts/runner-gateway/envelope.schema.json. DO NOT EDIT.

// Package runnergateway holds the Runner Gateway message shapes the Daemon
// exchanges with the Agent Service.
package runnergateway

import (
	"bytes"
	"encoding/json"
	"fmt"
)

// ProtocolVersion is the only Runner Gateway protocol this release speaks.
const ProtocolVersion = "2"

// Runner capabilities name host features; everything else is part of the protocol.
const (
	CapabilityBrowserConnection   = "browser_connection"
	CapabilityComputerPermissions = "computer_permissions"
)

// Message types.
const (
	TypeRunnerWelcome                        = "runner.welcome"
	TypeRunnerReconciled                     = "runner.reconciled"
	TypeRuntimeRegistrationSnapshot          = "runtime.registration.snapshot"
	TypeAgentRunnerEnsure                    = "agent_runner.ensure"
	TypeAgentRunnerRemove                    = "agent_runner.remove"
	TypeExecute                              = "execute"
	TypePrepare                              = "prepare"
	TypeOperationStart                       = "operation.start"
	TypeOperationInput                       = "operation.input"
	TypeCancel                               = "cancel"
	TypeOperationAck                         = "operation.ack"
	TypeCapabilitySystemTelemetrySubscribe   = "capability.system_telemetry.subscribe"
	TypeCapabilitySystemTelemetryUnsubscribe = "capability.system_telemetry.unsubscribe"
	TypeRunnerHello                          = "runner.hello"
	TypeRunnerHeartbeat                      = "runner.heartbeat"
	TypeRunnerRuntimeDiagnostics             = "runner.runtime_diagnostics"
	TypeRunnerLocalModels                    = "runner.local_models"
	TypeRunnerLocalModelsKit                 = "runner.local_models_kit"
	TypeRunnerLocalSpeech                    = "runner.local_speech"
	TypeRunnerLocalTts                       = "runner.local_tts"
	TypeRunnerSystemTelemetry                = "runner.system_telemetry"
	TypeRuntimeRegistrationObserved          = "runtime.registration.observed"
	TypeAgentRunnerState                     = "agent_runner.state"
	TypeExecuted                             = "executed"
	TypeLocalTtsStreamChunk                  = "local_tts.stream_chunk"
	TypePrepared                             = "prepared"
	TypeModelInvokeDelta                     = "model_invoke.delta"
	TypeOperationAccepted                    = "operation.accepted"
	TypeOperationEvent                       = "operation.event"
	TypeOperationInputResult                 = "operation.input_result"
	TypeOperationCompleted                   = "operation.completed"
	TypeOperationFailed                      = "operation.failed"
	TypeOperationCancelled                   = "operation.cancelled"
)

// Message discriminators within one type.
const (
	KindCLICredential      = "cli_credential"
	KindDebugHistory       = "debug_history"
	KindSkillsScan         = "skills_scan"
	KindBrowserConnect     = "browser_connect"
	KindComputerPermission = "computer_permission"
	KindLocalModels        = "local_models"
	KindLocalModelsKit     = "local_models_kit"
	KindLocalSpeechAction  = "local_speech_action"
	KindLocalAsrTranscribe = "local_asr_transcribe"
	KindLocalTtsAction     = "local_tts_action"
	KindLocalTtsSynthesize = "local_tts_synthesize"
	KindLocalTtsStream     = "local_tts_stream"
	KindModelSource        = "model_source"
	KindDownloadSource     = "download_source"
	KindRuntimeSetup       = "runtime_setup"
	TargetOperation        = "operation"
	TargetProvider         = "provider"
	KindSessionCompact     = "session_compact"
	KindModelInvoke        = "model_invoke"
	TargetModelInvoke      = "model_invoke"
	TargetLocalTtsStream   = "local_tts_stream"
	KindComputerTool       = "computer_tool"
	StateReady             = "ready"
	StateRemoved           = "removed"
	StateFailed            = "failed"
	OutcomeSucceeded       = "succeeded"
	OutcomeFailed          = "failed"
	OutcomeAccepted        = "accepted"
	OutcomeRefused         = "refused"
	OutcomeRejected        = "rejected"
	OutcomeClosed          = "closed"
)

// Message names one frame shape by its type and the constant fields that
// tell it apart from the other shapes of that type.
type Message struct {
	Name  string
	Type  string
	Match map[string]string
}

// AgentToDaemonMessages lists every frame the Agent Service sends.
var AgentToDaemonMessages = []Message{
	{Name: "RunnerWelcome", Type: "runner.welcome", Match: nil},
	{Name: "RunnerReconciled", Type: "runner.reconciled", Match: nil},
	{Name: "RuntimeRegistrationSnapshot", Type: "runtime.registration.snapshot", Match: nil},
	{Name: "AgentRunnerEnsure", Type: "agent_runner.ensure", Match: nil},
	{Name: "AgentRunnerRemove", Type: "agent_runner.remove", Match: nil},
	{Name: "AgentCliCredentialPut", Type: "execute", Match: map[string]string{"kind": "cli_credential"}},
	{Name: "DebugInspect", Type: "execute", Match: map[string]string{"kind": "debug_history"}},
	{Name: "CapabilitySkillsScan", Type: "execute", Match: map[string]string{"kind": "skills_scan"}},
	{Name: "CapabilityBrowserConnect", Type: "execute", Match: map[string]string{"kind": "browser_connect"}},
	{Name: "CapabilityComputerPermission", Type: "execute", Match: map[string]string{"kind": "computer_permission"}},
	{Name: "CapabilityLocalModelsExecute", Type: "execute", Match: map[string]string{"kind": "local_models"}},
	{Name: "CapabilityLocalModelsKitExecute", Type: "execute", Match: map[string]string{"kind": "local_models_kit"}},
	{Name: "CapabilityLocalSpeechActionExecute", Type: "execute", Match: map[string]string{"kind": "local_speech_action"}},
	{Name: "CapabilityLocalAsrTranscribeExecute", Type: "execute", Match: map[string]string{"kind": "local_asr_transcribe"}},
	{Name: "CapabilityLocalTtsActionExecute", Type: "execute", Match: map[string]string{"kind": "local_tts_action"}},
	{Name: "CapabilityLocalTtsSynthesizeExecute", Type: "execute", Match: map[string]string{"kind": "local_tts_synthesize"}},
	{Name: "CapabilityLocalTtsStreamExecute", Type: "execute", Match: map[string]string{"kind": "local_tts_stream"}},
	{Name: "CapabilityModelSource", Type: "execute", Match: map[string]string{"kind": "model_source"}},
	{Name: "CapabilityDownloadSource", Type: "execute", Match: map[string]string{"kind": "download_source"}},
	{Name: "CapabilityRuntimeSetup", Type: "execute", Match: map[string]string{"kind": "runtime_setup"}},
	{Name: "OperationPrepare", Type: "prepare", Match: map[string]string{"target": "operation"}},
	{Name: "ProviderPrepare", Type: "prepare", Match: map[string]string{"target": "provider"}},
	{Name: "SessionCompact", Type: "execute", Match: map[string]string{"kind": "session_compact"}},
	{Name: "ModelInvoke", Type: "execute", Match: map[string]string{"kind": "model_invoke"}},
	{Name: "OperationStart", Type: "operation.start", Match: nil},
	{Name: "OperationInput", Type: "operation.input", Match: nil},
	{Name: "OperationCancel", Type: "cancel", Match: map[string]string{"target": "operation"}},
	{Name: "ModelInvokeCancel", Type: "cancel", Match: map[string]string{"target": "model_invoke"}},
	{Name: "LocalTtsStreamCancel", Type: "cancel", Match: map[string]string{"target": "local_tts_stream"}},
	{Name: "OperationAck", Type: "operation.ack", Match: nil},
	{Name: "ComputerToolCall", Type: "execute", Match: map[string]string{"kind": "computer_tool"}},
	{Name: "CapabilitySystemTelemetrySubscribe", Type: "capability.system_telemetry.subscribe", Match: nil},
	{Name: "CapabilitySystemTelemetryUnsubscribe", Type: "capability.system_telemetry.unsubscribe", Match: nil},
}

// DaemonToAgentMessages lists every frame the Daemon sends.
var DaemonToAgentMessages = []Message{
	{Name: "RunnerHello", Type: "runner.hello", Match: nil},
	{Name: "RunnerHeartbeat", Type: "runner.heartbeat", Match: nil},
	{Name: "RunnerRuntimeDiagnostics", Type: "runner.runtime_diagnostics", Match: nil},
	{Name: "RunnerLocalModels", Type: "runner.local_models", Match: nil},
	{Name: "RunnerLocalModelsKit", Type: "runner.local_models_kit", Match: nil},
	{Name: "RunnerLocalSpeech", Type: "runner.local_speech", Match: nil},
	{Name: "RunnerLocalTts", Type: "runner.local_tts", Match: nil},
	{Name: "RunnerSystemTelemetry", Type: "runner.system_telemetry", Match: nil},
	{Name: "RuntimeRegistrationObserved", Type: "runtime.registration.observed", Match: nil},
	{Name: "AgentRunnerReady", Type: "agent_runner.state", Match: map[string]string{"state": "ready"}},
	{Name: "AgentRunnerRemoved", Type: "agent_runner.state", Match: map[string]string{"state": "removed"}},
	{Name: "AgentRunnerFailed", Type: "agent_runner.state", Match: map[string]string{"state": "failed"}},
	{Name: "AgentCliCredentialStored", Type: "executed", Match: map[string]string{"kind": "cli_credential", "outcome": "succeeded"}},
	{Name: "AgentCliCredentialFailed", Type: "executed", Match: map[string]string{"kind": "cli_credential", "outcome": "failed"}},
	{Name: "DebugInspected", Type: "executed", Match: map[string]string{"kind": "debug_history"}},
	{Name: "CapabilitySkillsScanned", Type: "executed", Match: map[string]string{"kind": "skills_scan", "outcome": "succeeded"}},
	{Name: "CapabilitySkillsFailed", Type: "executed", Match: map[string]string{"kind": "skills_scan", "outcome": "failed"}},
	{Name: "CapabilityBrowserConnected", Type: "executed", Match: map[string]string{"kind": "browser_connect", "outcome": "succeeded"}},
	{Name: "CapabilityBrowserFailed", Type: "executed", Match: map[string]string{"kind": "browser_connect", "outcome": "failed"}},
	{Name: "CapabilityComputerPermissionSucceeded", Type: "executed", Match: map[string]string{"kind": "computer_permission", "outcome": "succeeded"}},
	{Name: "CapabilityComputerPermissionFailed", Type: "executed", Match: map[string]string{"kind": "computer_permission", "outcome": "failed"}},
	{Name: "CapabilityLocalModelsAccepted", Type: "executed", Match: map[string]string{"kind": "local_models", "outcome": "accepted"}},
	{Name: "CapabilityLocalModelsRefused", Type: "executed", Match: map[string]string{"kind": "local_models", "outcome": "refused"}},
	{Name: "CapabilityLocalModelsKitAccepted", Type: "executed", Match: map[string]string{"kind": "local_models_kit", "outcome": "accepted"}},
	{Name: "CapabilityLocalModelsKitRefused", Type: "executed", Match: map[string]string{"kind": "local_models_kit", "outcome": "refused"}},
	{Name: "CapabilityLocalSpeechActionAccepted", Type: "executed", Match: map[string]string{"kind": "local_speech_action", "outcome": "accepted"}},
	{Name: "CapabilityLocalSpeechActionRefused", Type: "executed", Match: map[string]string{"kind": "local_speech_action", "outcome": "refused"}},
	{Name: "CapabilityLocalAsrTranscribeSucceeded", Type: "executed", Match: map[string]string{"kind": "local_asr_transcribe", "outcome": "succeeded"}},
	{Name: "CapabilityLocalAsrTranscribeFailed", Type: "executed", Match: map[string]string{"kind": "local_asr_transcribe", "outcome": "failed"}},
	{Name: "CapabilityLocalTtsActionAccepted", Type: "executed", Match: map[string]string{"kind": "local_tts_action", "outcome": "accepted"}},
	{Name: "CapabilityLocalTtsActionRefused", Type: "executed", Match: map[string]string{"kind": "local_tts_action", "outcome": "refused"}},
	{Name: "CapabilityLocalTtsSynthesizeSucceeded", Type: "executed", Match: map[string]string{"kind": "local_tts_synthesize", "outcome": "succeeded"}},
	{Name: "CapabilityLocalTtsSynthesizeFailed", Type: "executed", Match: map[string]string{"kind": "local_tts_synthesize", "outcome": "failed"}},
	{Name: "CapabilityLocalTtsStreamChunk", Type: "local_tts.stream_chunk", Match: nil},
	{Name: "CapabilityLocalTtsStreamSucceeded", Type: "executed", Match: map[string]string{"kind": "local_tts_stream", "outcome": "succeeded"}},
	{Name: "CapabilityLocalTtsStreamFailed", Type: "executed", Match: map[string]string{"kind": "local_tts_stream", "outcome": "failed"}},
	{Name: "CapabilityModelSourceSucceeded", Type: "executed", Match: map[string]string{"kind": "model_source", "outcome": "succeeded"}},
	{Name: "CapabilityModelSourceFailed", Type: "executed", Match: map[string]string{"kind": "model_source", "outcome": "failed"}},
	{Name: "CapabilityDownloadSourceSucceeded", Type: "executed", Match: map[string]string{"kind": "download_source", "outcome": "succeeded"}},
	{Name: "CapabilityDownloadSourceFailed", Type: "executed", Match: map[string]string{"kind": "download_source", "outcome": "failed"}},
	{Name: "CapabilityRuntimeSetupSucceeded", Type: "executed", Match: map[string]string{"kind": "runtime_setup", "outcome": "succeeded"}},
	{Name: "CapabilityRuntimeSetupFailed", Type: "executed", Match: map[string]string{"kind": "runtime_setup", "outcome": "failed"}},
	{Name: "OperationPrepared", Type: "prepared", Match: map[string]string{"target": "operation"}},
	{Name: "ProviderPrepared", Type: "prepared", Match: map[string]string{"target": "provider"}},
	{Name: "SessionCompacted", Type: "executed", Match: map[string]string{"kind": "session_compact"}},
	{Name: "ModelInvokeDelta", Type: "model_invoke.delta", Match: nil},
	{Name: "ModelInvoked", Type: "executed", Match: map[string]string{"kind": "model_invoke"}},
	{Name: "OperationAccepted", Type: "operation.accepted", Match: nil},
	{Name: "OperationEvent", Type: "operation.event", Match: nil},
	{Name: "OperationInputAck", Type: "operation.input_result", Match: map[string]string{"outcome": "accepted"}},
	{Name: "OperationInputRejected", Type: "operation.input_result", Match: map[string]string{"outcome": "rejected"}},
	{Name: "OperationInputClosed", Type: "operation.input_result", Match: map[string]string{"outcome": "closed"}},
	{Name: "OperationCompleted", Type: "operation.completed", Match: nil},
	{Name: "OperationFailed", Type: "operation.failed", Match: nil},
	{Name: "OperationCancelled", Type: "operation.cancelled", Match: nil},
	{Name: "ComputerToolResult", Type: "executed", Match: map[string]string{"kind": "computer_tool"}},
}

// RuntimeModel mirrors the RuntimeModel schema shape.
type RuntimeModel struct {
	ID                     string   `json:"id"`
	Label                  string   `json:"label"`
	AllowedReasoningEffort []string `json:"allowed_reasoning_effort"`
	DefaultReasoningEffort string   `json:"default_reasoning_effort,omitempty"`
	ContextWindow          *uint64  `json:"context_window,omitempty"`
	Link                   string   `json:"link,omitempty"`
	IsDefault              *bool    `json:"is_default,omitempty"`
	Concurrency            *uint64  `json:"concurrency,omitempty"`
}

// FixedFields lists the keys whose value the schema fixes for a RuntimeModel.
func (RuntimeModel) FixedFields() map[string]string { return nil }

// RequiredFields lists the keys a RuntimeModel must carry.
func (RuntimeModel) RequiredFields() []string {
	return []string{"id", "label", "allowed_reasoning_effort"}
}

// RuntimeDiagnosticError mirrors the RuntimeDiagnosticError schema shape.
type RuntimeDiagnosticError struct {
	Code    string `json:"code"`
	Message string `json:"message"`
}

// FixedFields lists the keys whose value the schema fixes for a RuntimeDiagnosticError.
func (RuntimeDiagnosticError) FixedFields() map[string]string { return nil }

// RequiredFields lists the keys a RuntimeDiagnosticError must carry.
func (RuntimeDiagnosticError) RequiredFields() []string { return []string{"code", "message"} }

// ManagedServiceHealth mirrors the ManagedServiceHealth schema shape.
type ManagedServiceHealth struct {
	Status     string  `json:"status"`
	HTTPStatus *uint64 `json:"http_status,omitempty"`
	CheckedAt  string  `json:"checked_at"`
}

// FixedFields lists the keys whose value the schema fixes for a ManagedServiceHealth.
func (ManagedServiceHealth) FixedFields() map[string]string { return nil }

// RequiredFields lists the keys a ManagedServiceHealth must carry.
func (ManagedServiceHealth) RequiredFields() []string { return []string{"status", "checked_at"} }

// ManagedService mirrors the ManagedService schema shape.
type ManagedService struct {
	Name       string                `json:"name"`
	Command    string                `json:"command"`
	Cwd        string                `json:"cwd"`
	LogPath    string                `json:"log_path"`
	PID        uint64                `json:"pid"`
	State      string                `json:"state"`
	ObservedAt string                `json:"observed_at"`
	LostAt     string                `json:"lost_at,omitempty"`
	StoppedAt  string                `json:"stopped_at,omitempty"`
	URL        string                `json:"url,omitempty"`
	Port       *uint64               `json:"port,omitempty"`
	Health     *ManagedServiceHealth `json:"health,omitempty"`
}

// FixedFields lists the keys whose value the schema fixes for a ManagedService.
func (ManagedService) FixedFields() map[string]string { return nil }

// RequiredFields lists the keys a ManagedService must carry.
func (ManagedService) RequiredFields() []string {
	return []string{"name", "command", "cwd", "log_path", "pid", "state", "observed_at"}
}

// RuntimeDiagnostic mirrors the RuntimeDiagnostic schema shape.
type RuntimeDiagnostic struct {
	Type              string                  `json:"type"`
	Status            string                  `json:"status"`
	Protocol          string                  `json:"protocol"`
	CheckedAt         string                  `json:"checked_at"`
	Version           string                  `json:"version,omitempty"`
	AvailableVersion  string                  `json:"available_version,omitempty"`
	Models            []RuntimeModel          `json:"models"`
	ModelCatalogError string                  `json:"model_catalog_error,omitempty"`
	Preferred         *bool                   `json:"preferred,omitempty"`
	Error             *RuntimeDiagnosticError `json:"error,omitempty"`
	ManagedServices   []ManagedService        `json:"managed_services,omitempty"`
}

// FixedFields lists the keys whose value the schema fixes for a RuntimeDiagnostic.
func (RuntimeDiagnostic) FixedFields() map[string]string { return nil }

// RequiredFields lists the keys a RuntimeDiagnostic must carry.
func (RuntimeDiagnostic) RequiredFields() []string {
	return []string{"type", "status", "protocol", "checked_at", "models"}
}

// RuntimeRegistrationObservation mirrors the RuntimeRegistrationObservation schema shape.
type RuntimeRegistrationObservation struct {
	TenantID           string          `json:"tenant_id"`
	OwnerActorID       string          `json:"owner_actor_id"`
	ProviderType       string          `json:"provider_type"`
	Status             string          `json:"status"`
	Revision           uint64          `json:"revision"`
	Capabilities       []string        `json:"capabilities"`
	RuntimeDiagnostics json.RawMessage `json:"runtime_diagnostics"`
}

// FixedFields lists the keys whose value the schema fixes for a RuntimeRegistrationObservation.
func (RuntimeRegistrationObservation) FixedFields() map[string]string { return nil }

// RequiredFields lists the keys a RuntimeRegistrationObservation must carry.
func (RuntimeRegistrationObservation) RequiredFields() []string {
	return []string{"tenant_id", "owner_actor_id", "provider_type", "status", "revision", "capabilities", "runtime_diagnostics"}
}

// RuntimeRegistration mirrors the RuntimeRegistration schema shape.
type RuntimeRegistration struct {
	RegistrationID string                         `json:"registration_id"`
	Observation    RuntimeRegistrationObservation `json:"observation"`
}

// FixedFields lists the keys whose value the schema fixes for a RuntimeRegistration.
func (RuntimeRegistration) FixedFields() map[string]string { return nil }

// RequiredFields lists the keys a RuntimeRegistration must carry.
func (RuntimeRegistration) RequiredFields() []string {
	return []string{"registration_id", "observation"}
}

// ContextViewFileInput mirrors the ContextViewFileInput schema shape.
type ContextViewFileInput struct {
	RelativePath string `json:"relative_path"`
	MediaType    string `json:"media_type"`
	SizeBytes    uint64 `json:"size_bytes"`
	SHA256       string `json:"sha256"`
	Executable   *bool  `json:"executable,omitempty"`
}

// FixedFields lists the keys whose value the schema fixes for a ContextViewFileInput.
func (ContextViewFileInput) FixedFields() map[string]string { return nil }

// RequiredFields lists the keys a ContextViewFileInput must carry.
func (ContextViewFileInput) RequiredFields() []string {
	return []string{"relative_path", "media_type", "size_bytes", "sha256"}
}

// ContextViewMapping mirrors the ContextViewMapping schema shape.
type ContextViewMapping struct {
	Kind       string                 `json:"kind"`
	TargetPath string                 `json:"target_path"`
	Access     string                 `json:"access"`
	Files      []ContextViewFileInput `json:"files"`
}

// FixedFields lists the keys whose value the schema fixes for a ContextViewMapping.
func (ContextViewMapping) FixedFields() map[string]string { return nil }

// RequiredFields lists the keys a ContextViewMapping must carry.
func (ContextViewMapping) RequiredFields() []string {
	return []string{"kind", "target_path", "access", "files"}
}

// ContextViewSkill mirrors the ContextViewSkill schema shape.
type ContextViewSkill struct {
	PackageName   string `json:"package_name"`
	ManifestID    string `json:"manifest_id"`
	PackageSHA256 string `json:"package_sha256"`
}

// FixedFields lists the keys whose value the schema fixes for a ContextViewSkill.
func (ContextViewSkill) FixedFields() map[string]string { return nil }

// RequiredFields lists the keys a ContextViewSkill must carry.
func (ContextViewSkill) RequiredFields() []string {
	return []string{"package_name", "manifest_id", "package_sha256"}
}

// SharedTaskScope mirrors the SharedTaskScope schema shape.
type SharedTaskScope struct {
	Version      json.RawMessage `json:"version"`
	TenantID     string          `json:"tenant_id"`
	AgentID      string          `json:"agent_id"`
	OriginRoomID string          `json:"origin_room_id"`
	Role         string          `json:"role"`
	TaskID       string          `json:"task_id,omitempty"`
}

// FixedFields lists the keys whose value the schema fixes for a SharedTaskScope.
func (SharedTaskScope) FixedFields() map[string]string { return nil }

// RequiredFields lists the keys a SharedTaskScope must carry.
func (SharedTaskScope) RequiredFields() []string {
	return []string{"version", "tenant_id", "agent_id", "origin_room_id", "role"}
}

// ContextViewManifest mirrors the ContextViewManifest schema shape.
type ContextViewManifest struct {
	Version             json.RawMessage      `json:"version"`
	ExecutionContextKey string               `json:"execution_context_key"`
	RuntimeInstanceID   string               `json:"runtime_instance_id"`
	SharedTaskScope     *SharedTaskScope     `json:"shared_task_scope,omitempty"`
	Mappings            []ContextViewMapping `json:"mappings"`
	Skills              []ContextViewSkill   `json:"skills"`
}

// FixedFields lists the keys whose value the schema fixes for a ContextViewManifest.
func (ContextViewManifest) FixedFields() map[string]string { return nil }

// RequiredFields lists the keys a ContextViewManifest must carry.
func (ContextViewManifest) RequiredFields() []string {
	return []string{"version", "execution_context_key", "runtime_instance_id", "mappings", "skills"}
}

// LocalMcpRelayDescriptor mirrors the LocalMcpRelayDescriptor schema shape.
type LocalMcpRelayDescriptor struct {
	Name       string   `json:"name"`
	RelayURL   string   `json:"relay_url"`
	RelayToken string   `json:"relay_token"`
	ToolNames  []string `json:"tool_names"`
	ExpiresAt  string   `json:"expires_at"`
}

// FixedFields lists the keys whose value the schema fixes for a LocalMcpRelayDescriptor.
func (LocalMcpRelayDescriptor) FixedFields() map[string]string { return nil }

// RequiredFields lists the keys a LocalMcpRelayDescriptor must carry.
func (LocalMcpRelayDescriptor) RequiredFields() []string {
	return []string{"name", "relay_url", "relay_token", "tool_names", "expires_at"}
}

// LocalRunResources mirrors the LocalRunResources schema shape.
type LocalRunResources struct {
	MCPServers []LocalMcpRelayDescriptor `json:"mcp_servers"`
}

// FixedFields lists the keys whose value the schema fixes for a LocalRunResources.
func (LocalRunResources) FixedFields() map[string]string { return nil }

// RequiredFields lists the keys a LocalRunResources must carry.
func (LocalRunResources) RequiredFields() []string { return []string{"mcp_servers"} }

// WorkspaceGrant mirrors the WorkspaceGrant schema shape.
type WorkspaceGrant struct {
	GrantID  string `json:"grant_id"`
	TenantID string `json:"tenant_id"`
	Label    string `json:"label,omitempty"`
	Mode     string `json:"mode"`
	Scope    string `json:"scope,omitempty"`
}

// FixedFields lists the keys whose value the schema fixes for a WorkspaceGrant.
func (WorkspaceGrant) FixedFields() map[string]string { return nil }

// RequiredFields lists the keys a WorkspaceGrant must carry.
func (WorkspaceGrant) RequiredFields() []string { return []string{"grant_id", "tenant_id", "mode"} }

// ContextViewRef mirrors the ContextViewRef schema shape.
type ContextViewRef struct {
	ViewDigest string `json:"view_digest"`
}

// FixedFields lists the keys whose value the schema fixes for a ContextViewRef.
func (ContextViewRef) FixedFields() map[string]string { return nil }

// RequiredFields lists the keys a ContextViewRef must carry.
func (ContextViewRef) RequiredFields() []string { return []string{"view_digest"} }

// OperationScope mirrors the OperationScope schema shape.
type OperationScope struct {
	ProtocolVersion     string         `json:"protocol_version"`
	HostAccess          string         `json:"host_access"`
	ExecutionContextKey string         `json:"execution_context_key"`
	RuntimeInstanceID   string         `json:"runtime_instance_id"`
	ContextViewRef      ContextViewRef `json:"context_view_ref"`
}

// FixedFields lists the keys whose value the schema fixes for a OperationScope.
func (OperationScope) FixedFields() map[string]string {
	return map[string]string{"protocol_version": "2", "host_access": "trusted"}
}

// RequiredFields lists the keys a OperationScope must carry.
func (OperationScope) RequiredFields() []string {
	return []string{"protocol_version", "host_access", "execution_context_key", "runtime_instance_id", "context_view_ref"}
}

// ActiveOperation mirrors the ActiveOperation schema shape.
type ActiveOperation struct {
	ProtocolVersion     string         `json:"protocol_version"`
	HostAccess          string         `json:"host_access"`
	ExecutionContextKey string         `json:"execution_context_key"`
	RuntimeInstanceID   string         `json:"runtime_instance_id"`
	ContextViewRef      ContextViewRef `json:"context_view_ref"`
	TenantID            string         `json:"tenant_id"`
	RegistrationID      string         `json:"registration_id"`
	AssignmentRevision  uint64         `json:"assignment_revision"`
	RunnerID            string         `json:"runner_id"`
	AgentID             string         `json:"agent_id"`
	OperationID         string         `json:"operation_id"`
	ConnectionEpoch     uint64         `json:"connection_epoch"`
	RunnerRevision      uint64         `json:"runner_revision"`
	Generation          uint64         `json:"generation"`
	ExecutionLeaseID    string         `json:"execution_lease_id"`
	WorkspaceGrantID    string         `json:"workspace_grant_id"`
	RuntimeType         string         `json:"runtime_type"`
	Kind                string         `json:"kind"`
	LastEmittedSeq      uint64         `json:"last_emitted_seq"`
	LastAckedSeq        uint64         `json:"last_acked_seq"`
}

// FixedFields lists the keys whose value the schema fixes for a ActiveOperation.
func (ActiveOperation) FixedFields() map[string]string {
	return map[string]string{"protocol_version": "2", "host_access": "trusted", "kind": "run.start"}
}

// RequiredFields lists the keys a ActiveOperation must carry.
func (ActiveOperation) RequiredFields() []string {
	return []string{"protocol_version", "host_access", "execution_context_key", "runtime_instance_id", "context_view_ref", "tenant_id", "registration_id", "assignment_revision", "runner_id", "agent_id", "operation_id", "connection_epoch", "runner_revision", "generation", "execution_lease_id", "workspace_grant_id", "runtime_type", "kind", "last_emitted_seq", "last_acked_seq"}
}

// RuntimeConfig mirrors the RuntimeConfig schema shape.
type RuntimeConfig struct {
	Type            string `json:"type"`
	Model           string `json:"model,omitempty"`
	ReasoningEffort string `json:"reasoning_effort,omitempty"`
}

// FixedFields lists the keys whose value the schema fixes for a RuntimeConfig.
func (RuntimeConfig) FixedFields() map[string]string { return nil }

// RequiredFields lists the keys a RuntimeConfig must carry.
func (RuntimeConfig) RequiredFields() []string { return []string{"type"} }

// DebugHistoryInspectionRequest mirrors the DebugHistoryInspectionRequest schema shape.
type DebugHistoryInspectionRequest struct {
	Runtime RuntimeConfig   `json:"runtime"`
	Session json.RawMessage `json:"session"`
	Cursor  string          `json:"cursor,omitempty"`
	Limit   *uint64         `json:"limit,omitempty"`
}

// FixedFields lists the keys whose value the schema fixes for a DebugHistoryInspectionRequest.
func (DebugHistoryInspectionRequest) FixedFields() map[string]string { return nil }

// RequiredFields lists the keys a DebugHistoryInspectionRequest must carry.
func (DebugHistoryInspectionRequest) RequiredFields() []string { return []string{"runtime", "session"} }

// DebugInspect mirrors the DebugInspect schema shape.
type DebugInspect struct {
	ProtocolVersion     string                        `json:"protocol_version"`
	CommandID           string                        `json:"command_id"`
	TenantID            string                        `json:"tenant_id"`
	RegistrationID      string                        `json:"registration_id,omitempty"`
	AssignmentRevision  *uint64                       `json:"assignment_revision,omitempty"`
	RunnerID            string                        `json:"runner_id"`
	AgentID             string                        `json:"agent_id"`
	ConnectionEpoch     uint64                        `json:"connection_epoch"`
	RunnerRevision      *uint64                       `json:"runner_revision,omitempty"`
	WorkspaceGrantID    string                        `json:"workspace_grant_id"`
	ExecutionContextKey string                        `json:"execution_context_key"`
	RuntimeInstanceID   string                        `json:"runtime_instance_id"`
	ViewDigest          string                        `json:"view_digest,omitempty"`
	Type                string                        `json:"type"`
	Request             DebugHistoryInspectionRequest `json:"request"`
	DetachedHistory     *bool                         `json:"detached_history,omitempty"`
	Kind                string                        `json:"kind"`
}

// FixedFields lists the keys whose value the schema fixes for a DebugInspect.
func (DebugInspect) FixedFields() map[string]string {
	return map[string]string{"protocol_version": "2", "type": "execute", "kind": "debug_history"}
}

// RequiredFields lists the keys a DebugInspect must carry.
func (DebugInspect) RequiredFields() []string {
	return []string{"protocol_version", "command_id", "tenant_id", "runner_id", "agent_id", "connection_epoch", "workspace_grant_id", "execution_context_key", "runtime_instance_id", "type", "request", "kind"}
}

// DebugHistorySnapshot mirrors the DebugHistorySnapshot schema shape.
type DebugHistorySnapshot struct {
	ID          string `json:"id"`
	ThreadID    string `json:"thread_id"`
	CapturedAt  string `json:"captured_at"`
	RecordCount uint64 `json:"record_count"`
	TailState   string `json:"tail_state"`
}

// FixedFields lists the keys whose value the schema fixes for a DebugHistorySnapshot.
func (DebugHistorySnapshot) FixedFields() map[string]string { return nil }

// RequiredFields lists the keys a DebugHistorySnapshot must carry.
func (DebugHistorySnapshot) RequiredFields() []string {
	return []string{"id", "thread_id", "captured_at", "record_count", "tail_state"}
}

// DebugHistoryInstructionBlock mirrors the DebugHistoryInstructionBlock schema shape.
type DebugHistoryInstructionBlock struct {
	RecordOrdinal  uint64  `json:"record_ordinal"`
	RecordType     string  `json:"record_type"`
	Field          string  `json:"field"`
	ContentOrdinal *uint64 `json:"content_ordinal,omitempty"`
	Timestamp      string  `json:"timestamp,omitempty"`
	Text           string  `json:"text"`
}

// FixedFields lists the keys whose value the schema fixes for a DebugHistoryInstructionBlock.
func (DebugHistoryInstructionBlock) FixedFields() map[string]string { return nil }

// RequiredFields lists the keys a DebugHistoryInstructionBlock must carry.
func (DebugHistoryInstructionBlock) RequiredFields() []string {
	return []string{"record_ordinal", "record_type", "field", "text"}
}

// DebugHistoryInstructions mirrors the DebugHistoryInstructions schema shape.
type DebugHistoryInstructions struct {
	Status string                         `json:"status"`
	Source string                         `json:"source"`
	Reason string                         `json:"reason,omitempty"`
	Blocks []DebugHistoryInstructionBlock `json:"blocks"`
}

// FixedFields lists the keys whose value the schema fixes for a DebugHistoryInstructions.
func (DebugHistoryInstructions) FixedFields() map[string]string { return nil }

// RequiredFields lists the keys a DebugHistoryInstructions must carry.
func (DebugHistoryInstructions) RequiredFields() []string {
	return []string{"status", "source", "blocks"}
}

// DebugHistoryRedactedField mirrors the DebugHistoryRedactedField schema shape.
type DebugHistoryRedactedField struct {
	Path      string  `json:"path"`
	Reason    string  `json:"reason"`
	ByteCount *uint64 `json:"byte_count,omitempty"`
}

// FixedFields lists the keys whose value the schema fixes for a DebugHistoryRedactedField.
func (DebugHistoryRedactedField) FixedFields() map[string]string { return nil }

// RequiredFields lists the keys a DebugHistoryRedactedField must carry.
func (DebugHistoryRedactedField) RequiredFields() []string { return []string{"path", "reason"} }

// DebugHistoryRecord mirrors the DebugHistoryRecord schema shape.
type DebugHistoryRecord struct {
	Ordinal        uint64                      `json:"ordinal"`
	Timestamp      string                      `json:"timestamp,omitempty"`
	TurnID         string                      `json:"turn_id,omitempty"`
	Category       string                      `json:"category"`
	NativeType     string                      `json:"native_type"`
	ToolCallID     string                      `json:"tool_call_id,omitempty"`
	ToolName       string                      `json:"tool_name,omitempty"`
	Role           string                      `json:"role,omitempty"`
	Phase          string                      `json:"phase,omitempty"`
	NativeRecord   json.RawMessage             `json:"native_record"`
	RedactedFields []DebugHistoryRedactedField `json:"redacted_fields"`
}

// FixedFields lists the keys whose value the schema fixes for a DebugHistoryRecord.
func (DebugHistoryRecord) FixedFields() map[string]string { return nil }

// RequiredFields lists the keys a DebugHistoryRecord must carry.
func (DebugHistoryRecord) RequiredFields() []string {
	return []string{"ordinal", "category", "native_type", "native_record", "redacted_fields"}
}

// DebugHistoryInspectionResult mirrors the DebugHistoryInspectionResult schema shape.
type DebugHistoryInspectionResult struct {
	Status         string                   `json:"status"`
	ProviderKind   string                   `json:"provider_kind"`
	Reason         string                   `json:"reason,omitempty"`
	Source         string                   `json:"source,omitempty"`
	Snapshot       *DebugHistorySnapshot    `json:"snapshot,omitempty"`
	Instructions   DebugHistoryInstructions `json:"instructions"`
	Records        []DebugHistoryRecord     `json:"records"`
	PreviousCursor string                   `json:"previous_cursor,omitempty"`
}

// FixedFields lists the keys whose value the schema fixes for a DebugHistoryInspectionResult.
func (DebugHistoryInspectionResult) FixedFields() map[string]string { return nil }

// RequiredFields lists the keys a DebugHistoryInspectionResult must carry.
func (DebugHistoryInspectionResult) RequiredFields() []string {
	return []string{"status", "provider_kind", "instructions", "records"}
}

// DebugInspected mirrors the DebugInspected schema shape.
type DebugInspected struct {
	ProtocolVersion     string                       `json:"protocol_version"`
	CommandID           string                       `json:"command_id"`
	TenantID            string                       `json:"tenant_id"`
	RegistrationID      string                       `json:"registration_id,omitempty"`
	AssignmentRevision  *uint64                      `json:"assignment_revision,omitempty"`
	RunnerID            string                       `json:"runner_id"`
	AgentID             string                       `json:"agent_id"`
	ConnectionEpoch     uint64                       `json:"connection_epoch"`
	RunnerRevision      *uint64                      `json:"runner_revision,omitempty"`
	WorkspaceGrantID    string                       `json:"workspace_grant_id"`
	ExecutionContextKey string                       `json:"execution_context_key"`
	RuntimeInstanceID   string                       `json:"runtime_instance_id"`
	ViewDigest          string                       `json:"view_digest,omitempty"`
	Type                string                       `json:"type"`
	Result              DebugHistoryInspectionResult `json:"result"`
	DetachedHistory     *bool                        `json:"detached_history,omitempty"`
	Kind                string                       `json:"kind"`
}

// FixedFields lists the keys whose value the schema fixes for a DebugInspected.
func (DebugInspected) FixedFields() map[string]string {
	return map[string]string{"protocol_version": "2", "type": "executed", "kind": "debug_history"}
}

// RequiredFields lists the keys a DebugInspected must carry.
func (DebugInspected) RequiredFields() []string {
	return []string{"protocol_version", "command_id", "tenant_id", "runner_id", "agent_id", "connection_epoch", "workspace_grant_id", "execution_context_key", "runtime_instance_id", "type", "result", "kind"}
}

// LocalSkillCandidate mirrors the LocalSkillCandidate schema shape.
type LocalSkillCandidate struct {
	NativeSource    string   `json:"native_source,omitempty"`
	NativeEnabled   *bool    `json:"native_enabled,omitempty"`
	CandidateRef    string   `json:"candidate_ref"`
	Name            string   `json:"name"`
	Description     string   `json:"description"`
	PackageSHA256   string   `json:"package_sha256"`
	FileCount       uint64   `json:"file_count"`
	SizeBytes       uint64   `json:"size_bytes"`
	Normalizations  []string `json:"normalizations"`
	RiskFlags       []string `json:"risk_flags"`
	Importability   string   `json:"importability"`
	ErrorCode       string   `json:"error_code,omitempty"`
	ErrorDetail     string   `json:"error_detail,omitempty"`
	ManifestExcerpt string   `json:"manifest_excerpt,omitempty"`
}

// FixedFields lists the keys whose value the schema fixes for a LocalSkillCandidate.
func (LocalSkillCandidate) FixedFields() map[string]string { return nil }

// RequiredFields lists the keys a LocalSkillCandidate must carry.
func (LocalSkillCandidate) RequiredFields() []string {
	return []string{"candidate_ref", "name", "description", "package_sha256", "file_count", "size_bytes", "normalizations", "risk_flags", "importability"}
}

// LocalSkillCommandIdentity mirrors the LocalSkillCommandIdentity schema shape.
type LocalSkillCommandIdentity struct {
	ProtocolVersion string `json:"protocol_version"`
	CommandID       string `json:"command_id"`
	RunnerID        string `json:"runner_id"`
	TenantID        string `json:"tenant_id"`
	OwnerActorID    string `json:"owner_actor_id"`
	ConnectionEpoch uint64 `json:"connection_epoch"`
	ExpiresAt       string `json:"expires_at"`
}

// FixedFields lists the keys whose value the schema fixes for a LocalSkillCommandIdentity.
func (LocalSkillCommandIdentity) FixedFields() map[string]string {
	return map[string]string{"protocol_version": "2"}
}

// RequiredFields lists the keys a LocalSkillCommandIdentity must carry.
func (LocalSkillCommandIdentity) RequiredFields() []string {
	return []string{"protocol_version", "command_id", "runner_id", "tenant_id", "owner_actor_id", "connection_epoch", "expires_at"}
}

// CapabilitySkillsScan mirrors the CapabilitySkillsScan schema shape.
type CapabilitySkillsScan struct {
	ProtocolVersion string `json:"protocol_version"`
	CommandID       string `json:"command_id"`
	RunnerID        string `json:"runner_id"`
	TenantID        string `json:"tenant_id"`
	OwnerActorID    string `json:"owner_actor_id"`
	ConnectionEpoch uint64 `json:"connection_epoch"`
	ExpiresAt       string `json:"expires_at"`
	Type            string `json:"type"`
	ScanID          string `json:"scan_id"`
	RuntimeType     string `json:"runtime_type"`
	Kind            string `json:"kind"`
}

// FixedFields lists the keys whose value the schema fixes for a CapabilitySkillsScan.
func (CapabilitySkillsScan) FixedFields() map[string]string {
	return map[string]string{"protocol_version": "2", "type": "execute", "kind": "skills_scan"}
}

// RequiredFields lists the keys a CapabilitySkillsScan must carry.
func (CapabilitySkillsScan) RequiredFields() []string {
	return []string{"protocol_version", "command_id", "runner_id", "tenant_id", "owner_actor_id", "connection_epoch", "expires_at", "type", "scan_id", "runtime_type", "kind"}
}

// CapabilitySkillsScanned mirrors the CapabilitySkillsScanned schema shape.
type CapabilitySkillsScanned struct {
	ProtocolVersion string                `json:"protocol_version"`
	CommandID       string                `json:"command_id"`
	RunnerID        string                `json:"runner_id"`
	TenantID        string                `json:"tenant_id"`
	OwnerActorID    string                `json:"owner_actor_id"`
	ConnectionEpoch uint64                `json:"connection_epoch"`
	ExpiresAt       string                `json:"expires_at"`
	Type            string                `json:"type"`
	ScanID          string                `json:"scan_id"`
	RuntimeType     string                `json:"runtime_type"`
	Items           []LocalSkillCandidate `json:"items"`
	Kind            string                `json:"kind"`
	Outcome         string                `json:"outcome"`
}

// FixedFields lists the keys whose value the schema fixes for a CapabilitySkillsScanned.
func (CapabilitySkillsScanned) FixedFields() map[string]string {
	return map[string]string{"protocol_version": "2", "type": "executed", "kind": "skills_scan", "outcome": "succeeded"}
}

// RequiredFields lists the keys a CapabilitySkillsScanned must carry.
func (CapabilitySkillsScanned) RequiredFields() []string {
	return []string{"protocol_version", "command_id", "runner_id", "tenant_id", "owner_actor_id", "connection_epoch", "expires_at", "type", "scan_id", "runtime_type", "items", "kind", "outcome"}
}

// BrowserPairingState mirrors the BrowserPairingState schema shape.
type BrowserPairingState struct {
	State     string `json:"state"`
	RequestID string `json:"request_id,omitempty"`
	Code      string `json:"code,omitempty"`
	ExpiresAt string `json:"expires_at,omitempty"`
	ErrorCode string `json:"error_code,omitempty"`
	Message   string `json:"message,omitempty"`
}

// FixedFields lists the keys whose value the schema fixes for a BrowserPairingState.
func (BrowserPairingState) FixedFields() map[string]string { return nil }

// RequiredFields lists the keys a BrowserPairingState must carry.
func (BrowserPairingState) RequiredFields() []string { return []string{"state"} }

// BrowserConnectionStatus mirrors the BrowserConnectionStatus schema shape.
type BrowserConnectionStatus struct {
	Mode               string               `json:"mode"`
	State              string               `json:"state"`
	Platform           string               `json:"platform"`
	Browser            string               `json:"browser,omitempty"`
	Extension          string               `json:"extension,omitempty"`
	Profile            string               `json:"profile,omitempty"`
	ConfiguredAt       string               `json:"configured_at,omitempty"`
	VerifiedAt         string               `json:"verified_at,omitempty"`
	Message            string               `json:"message,omitempty"`
	PairingSupported   *bool                `json:"pairing_supported,omitempty"`
	ExtensionInstalled *bool                `json:"extension_installed,omitempty"`
	FileAccessAllowed  *bool                `json:"file_access_allowed,omitempty"`
	Pairing            *BrowserPairingState `json:"pairing,omitempty"`
}

// FixedFields lists the keys whose value the schema fixes for a BrowserConnectionStatus.
func (BrowserConnectionStatus) FixedFields() map[string]string { return nil }

// RequiredFields lists the keys a BrowserConnectionStatus must carry.
func (BrowserConnectionStatus) RequiredFields() []string {
	return []string{"mode", "state", "platform"}
}

// CapabilityBrowserConnect mirrors the CapabilityBrowserConnect schema shape.
type CapabilityBrowserConnect struct {
	ProtocolVersion string `json:"protocol_version"`
	CommandID       string `json:"command_id"`
	RunnerID        string `json:"runner_id"`
	TenantID        string `json:"tenant_id"`
	OwnerActorID    string `json:"owner_actor_id"`
	ConnectionEpoch uint64 `json:"connection_epoch"`
	ExpiresAt       string `json:"expires_at"`
	Type            string `json:"type"`
	Action          string `json:"action"`
	Profile         string `json:"profile,omitempty"`
	ExtensionToken  string `json:"extension_token,omitempty"`
	Kind            string `json:"kind"`
}

// FixedFields lists the keys whose value the schema fixes for a CapabilityBrowserConnect.
func (CapabilityBrowserConnect) FixedFields() map[string]string {
	return map[string]string{"protocol_version": "2", "type": "execute", "kind": "browser_connect"}
}

// RequiredFields lists the keys a CapabilityBrowserConnect must carry.
func (CapabilityBrowserConnect) RequiredFields() []string {
	return []string{"protocol_version", "command_id", "runner_id", "tenant_id", "owner_actor_id", "connection_epoch", "expires_at", "type", "action", "kind"}
}

// CapabilityBrowserConnected mirrors the CapabilityBrowserConnected schema shape.
type CapabilityBrowserConnected struct {
	ProtocolVersion string                  `json:"protocol_version"`
	CommandID       string                  `json:"command_id"`
	RunnerID        string                  `json:"runner_id"`
	TenantID        string                  `json:"tenant_id"`
	OwnerActorID    string                  `json:"owner_actor_id"`
	ConnectionEpoch uint64                  `json:"connection_epoch"`
	ExpiresAt       string                  `json:"expires_at"`
	Type            string                  `json:"type"`
	Action          string                  `json:"action"`
	Status          BrowserConnectionStatus `json:"status"`
	Kind            string                  `json:"kind"`
	Outcome         string                  `json:"outcome"`
}

// FixedFields lists the keys whose value the schema fixes for a CapabilityBrowserConnected.
func (CapabilityBrowserConnected) FixedFields() map[string]string {
	return map[string]string{"protocol_version": "2", "type": "executed", "kind": "browser_connect", "outcome": "succeeded"}
}

// RequiredFields lists the keys a CapabilityBrowserConnected must carry.
func (CapabilityBrowserConnected) RequiredFields() []string {
	return []string{"protocol_version", "command_id", "runner_id", "tenant_id", "owner_actor_id", "connection_epoch", "expires_at", "type", "action", "status", "kind", "outcome"}
}

// AgentRunnerError mirrors the AgentRunnerError schema shape.
type AgentRunnerError struct {
	Code      string `json:"code"`
	Message   string `json:"message"`
	Retryable bool   `json:"retryable"`
}

// FixedFields lists the keys whose value the schema fixes for a AgentRunnerError.
func (AgentRunnerError) FixedFields() map[string]string { return nil }

// RequiredFields lists the keys a AgentRunnerError must carry.
func (AgentRunnerError) RequiredFields() []string { return []string{"code", "message", "retryable"} }

// CapabilityBrowserFailed mirrors the CapabilityBrowserFailed schema shape.
type CapabilityBrowserFailed struct {
	ProtocolVersion string           `json:"protocol_version"`
	CommandID       string           `json:"command_id"`
	RunnerID        string           `json:"runner_id"`
	TenantID        string           `json:"tenant_id"`
	OwnerActorID    string           `json:"owner_actor_id"`
	ConnectionEpoch uint64           `json:"connection_epoch"`
	ExpiresAt       string           `json:"expires_at"`
	Type            string           `json:"type"`
	Action          string           `json:"action"`
	Error           AgentRunnerError `json:"error"`
	Kind            string           `json:"kind"`
	Outcome         string           `json:"outcome"`
}

// FixedFields lists the keys whose value the schema fixes for a CapabilityBrowserFailed.
func (CapabilityBrowserFailed) FixedFields() map[string]string {
	return map[string]string{"protocol_version": "2", "type": "executed", "kind": "browser_connect", "outcome": "failed"}
}

// RequiredFields lists the keys a CapabilityBrowserFailed must carry.
func (CapabilityBrowserFailed) RequiredFields() []string {
	return []string{"protocol_version", "command_id", "runner_id", "tenant_id", "owner_actor_id", "connection_epoch", "expires_at", "type", "action", "error", "kind", "outcome"}
}

// ByokConfigInput mirrors the ByokConfigInput schema shape.
type ByokConfigInput struct {
	BaseURL       string  `json:"base_url"`
	Path          string  `json:"path"`
	Endpoint      string  `json:"endpoint"`
	Protocol      string  `json:"protocol"`
	APIKey        string  `json:"api_key,omitempty"`
	ModelID       string  `json:"model_id,omitempty"`
	ContextWindow *uint64 `json:"context_window,omitempty"`
	Concurrency   *uint64 `json:"concurrency,omitempty"`
	ReuseSavedKey *bool   `json:"reuse_saved_key,omitempty"`
}

// FixedFields lists the keys whose value the schema fixes for a ByokConfigInput.
func (ByokConfigInput) FixedFields() map[string]string { return nil }

// RequiredFields lists the keys a ByokConfigInput must carry.
func (ByokConfigInput) RequiredFields() []string {
	return []string{"base_url", "path", "endpoint", "protocol"}
}

// ByokSummary mirrors the ByokSummary schema shape.
type ByokSummary struct {
	Configured    bool    `json:"configured"`
	Protocol      string  `json:"protocol,omitempty"`
	BaseURL       string  `json:"base_url,omitempty"`
	Path          string  `json:"path,omitempty"`
	Endpoint      string  `json:"endpoint,omitempty"`
	ModelID       string  `json:"model_id,omitempty"`
	ContextWindow *uint64 `json:"context_window,omitempty"`
	Concurrency   *uint64 `json:"concurrency,omitempty"`
	KeySaved      bool    `json:"key_saved"`
}

// FixedFields lists the keys whose value the schema fixes for a ByokSummary.
func (ByokSummary) FixedFields() map[string]string { return nil }

// RequiredFields lists the keys a ByokSummary must carry.
func (ByokSummary) RequiredFields() []string { return []string{"configured", "key_saved"} }

// ModelSourceStatus mirrors the ModelSourceStatus schema shape.
type ModelSourceStatus struct {
	Mode            string      `json:"mode"`
	Runtime         string      `json:"runtime"`
	RuntimeModel    string      `json:"runtime_model"`
	ReasoningEffort string      `json:"reasoning_effort,omitempty"`
	GatewayURL      string      `json:"gateway_url,omitempty"`
	DirectPi        *bool       `json:"direct_pi,omitempty"`
	Byok            ByokSummary `json:"byok"`
}

// FixedFields lists the keys whose value the schema fixes for a ModelSourceStatus.
func (ModelSourceStatus) FixedFields() map[string]string { return nil }

// RequiredFields lists the keys a ModelSourceStatus must carry.
func (ModelSourceStatus) RequiredFields() []string {
	return []string{"mode", "runtime", "runtime_model", "byok"}
}

// ByokModelListModelsItem mirrors the ByokModelListModelsItem schema shape.
type ByokModelListModelsItem struct {
	ID            string  `json:"id"`
	Name          string  `json:"name,omitempty"`
	ContextWindow *uint64 `json:"context_window,omitempty"`
}

// FixedFields lists the keys whose value the schema fixes for a ByokModelListModelsItem.
func (ByokModelListModelsItem) FixedFields() map[string]string { return nil }

// RequiredFields lists the keys a ByokModelListModelsItem must carry.
func (ByokModelListModelsItem) RequiredFields() []string { return []string{"id"} }

// ByokModelList mirrors the ByokModelList schema shape.
type ByokModelList struct {
	URL    string                    `json:"url"`
	Models []ByokModelListModelsItem `json:"models"`
}

// FixedFields lists the keys whose value the schema fixes for a ByokModelList.
func (ByokModelList) FixedFields() map[string]string { return nil }

// RequiredFields lists the keys a ByokModelList must carry.
func (ByokModelList) RequiredFields() []string { return []string{"url", "models"} }

// ByokTestResult mirrors the ByokTestResult schema shape.
type ByokTestResult struct {
	Ok            bool   `json:"ok"`
	Protocol      string `json:"protocol"`
	URL           string `json:"url"`
	ModelID       string `json:"model_id"`
	ContextWindow uint64 `json:"context_window"`
}

// FixedFields lists the keys whose value the schema fixes for a ByokTestResult.
func (ByokTestResult) FixedFields() map[string]string { return nil }

// RequiredFields lists the keys a ByokTestResult must carry.
func (ByokTestResult) RequiredFields() []string {
	return []string{"ok", "protocol", "url", "model_id", "context_window"}
}

// CapabilityModelSource mirrors the CapabilityModelSource schema shape.
type CapabilityModelSource struct {
	ProtocolVersion string           `json:"protocol_version"`
	CommandID       string           `json:"command_id"`
	RunnerID        string           `json:"runner_id"`
	TenantID        string           `json:"tenant_id"`
	OwnerActorID    string           `json:"owner_actor_id"`
	ConnectionEpoch uint64           `json:"connection_epoch"`
	ExpiresAt       string           `json:"expires_at"`
	Type            string           `json:"type"`
	Kind            string           `json:"kind"`
	Action          string           `json:"action"`
	Mode            string           `json:"mode,omitempty"`
	Runtime         string           `json:"runtime,omitempty"`
	LocalModelID    string           `json:"local_model_id,omitempty"`
	Byok            *ByokConfigInput `json:"byok,omitempty"`
}

// FixedFields lists the keys whose value the schema fixes for a CapabilityModelSource.
func (CapabilityModelSource) FixedFields() map[string]string {
	return map[string]string{"protocol_version": "2", "type": "execute", "kind": "model_source"}
}

// RequiredFields lists the keys a CapabilityModelSource must carry.
func (CapabilityModelSource) RequiredFields() []string {
	return []string{"protocol_version", "command_id", "runner_id", "tenant_id", "owner_actor_id", "connection_epoch", "expires_at", "type", "kind", "action"}
}

// CapabilityModelSourceSucceeded mirrors the CapabilityModelSourceSucceeded schema shape.
type CapabilityModelSourceSucceeded struct {
	ProtocolVersion string             `json:"protocol_version"`
	CommandID       string             `json:"command_id"`
	RunnerID        string             `json:"runner_id"`
	TenantID        string             `json:"tenant_id"`
	OwnerActorID    string             `json:"owner_actor_id"`
	ConnectionEpoch uint64             `json:"connection_epoch"`
	ExpiresAt       string             `json:"expires_at"`
	Type            string             `json:"type"`
	Kind            string             `json:"kind"`
	Action          string             `json:"action"`
	Outcome         string             `json:"outcome"`
	Status          *ModelSourceStatus `json:"status,omitempty"`
	TestResult      *ByokTestResult    `json:"test_result,omitempty"`
	ModelList       *ByokModelList     `json:"model_list,omitempty"`
}

// FixedFields lists the keys whose value the schema fixes for a CapabilityModelSourceSucceeded.
func (CapabilityModelSourceSucceeded) FixedFields() map[string]string {
	return map[string]string{"protocol_version": "2", "type": "executed", "kind": "model_source", "outcome": "succeeded"}
}

// RequiredFields lists the keys a CapabilityModelSourceSucceeded must carry.
func (CapabilityModelSourceSucceeded) RequiredFields() []string {
	return []string{"protocol_version", "command_id", "runner_id", "tenant_id", "owner_actor_id", "connection_epoch", "expires_at", "type", "kind", "action", "outcome"}
}

// CapabilityModelSourceFailed mirrors the CapabilityModelSourceFailed schema shape.
type CapabilityModelSourceFailed struct {
	ProtocolVersion string           `json:"protocol_version"`
	CommandID       string           `json:"command_id"`
	RunnerID        string           `json:"runner_id"`
	TenantID        string           `json:"tenant_id"`
	OwnerActorID    string           `json:"owner_actor_id"`
	ConnectionEpoch uint64           `json:"connection_epoch"`
	ExpiresAt       string           `json:"expires_at"`
	Type            string           `json:"type"`
	Kind            string           `json:"kind"`
	Action          string           `json:"action"`
	Error           AgentRunnerError `json:"error"`
	Outcome         string           `json:"outcome"`
}

// FixedFields lists the keys whose value the schema fixes for a CapabilityModelSourceFailed.
func (CapabilityModelSourceFailed) FixedFields() map[string]string {
	return map[string]string{"protocol_version": "2", "type": "executed", "kind": "model_source", "outcome": "failed"}
}

// RequiredFields lists the keys a CapabilityModelSourceFailed must carry.
func (CapabilityModelSourceFailed) RequiredFields() []string {
	return []string{"protocol_version", "command_id", "runner_id", "tenant_id", "owner_actor_id", "connection_epoch", "expires_at", "type", "kind", "action", "error", "outcome"}
}

// DownloadSourceState mirrors the DownloadSourceState schema shape.
type DownloadSourceState struct {
	Preference      string `json:"preference"`
	EffectiveRegion string `json:"effective_region,omitempty"`
	Method          string `json:"method,omitempty"`
	ResolvedAt      string `json:"resolved_at,omitempty"`
	EnvForced       bool   `json:"env_forced"`
}

// FixedFields lists the keys whose value the schema fixes for a DownloadSourceState.
func (DownloadSourceState) FixedFields() map[string]string { return nil }

// RequiredFields lists the keys a DownloadSourceState must carry.
func (DownloadSourceState) RequiredFields() []string { return []string{"preference", "env_forced"} }

// CapabilityDownloadSource mirrors the CapabilityDownloadSource schema shape.
type CapabilityDownloadSource struct {
	ProtocolVersion string `json:"protocol_version"`
	CommandID       string `json:"command_id"`
	RunnerID        string `json:"runner_id"`
	TenantID        string `json:"tenant_id"`
	OwnerActorID    string `json:"owner_actor_id"`
	ConnectionEpoch uint64 `json:"connection_epoch"`
	ExpiresAt       string `json:"expires_at"`
	Type            string `json:"type"`
	Kind            string `json:"kind"`
	Action          string `json:"action"`
	Preference      string `json:"preference,omitempty"`
}

// FixedFields lists the keys whose value the schema fixes for a CapabilityDownloadSource.
func (CapabilityDownloadSource) FixedFields() map[string]string {
	return map[string]string{"protocol_version": "2", "type": "execute", "kind": "download_source"}
}

// RequiredFields lists the keys a CapabilityDownloadSource must carry.
func (CapabilityDownloadSource) RequiredFields() []string {
	return []string{"protocol_version", "command_id", "runner_id", "tenant_id", "owner_actor_id", "connection_epoch", "expires_at", "type", "kind", "action"}
}

// CapabilityDownloadSourceSucceeded mirrors the CapabilityDownloadSourceSucceeded schema shape.
type CapabilityDownloadSourceSucceeded struct {
	ProtocolVersion string              `json:"protocol_version"`
	CommandID       string              `json:"command_id"`
	RunnerID        string              `json:"runner_id"`
	TenantID        string              `json:"tenant_id"`
	OwnerActorID    string              `json:"owner_actor_id"`
	ConnectionEpoch uint64              `json:"connection_epoch"`
	ExpiresAt       string              `json:"expires_at"`
	Type            string              `json:"type"`
	Kind            string              `json:"kind"`
	Action          string              `json:"action"`
	Outcome         string              `json:"outcome"`
	DownloadSource  DownloadSourceState `json:"download_source"`
}

// FixedFields lists the keys whose value the schema fixes for a CapabilityDownloadSourceSucceeded.
func (CapabilityDownloadSourceSucceeded) FixedFields() map[string]string {
	return map[string]string{"protocol_version": "2", "type": "executed", "kind": "download_source", "outcome": "succeeded"}
}

// RequiredFields lists the keys a CapabilityDownloadSourceSucceeded must carry.
func (CapabilityDownloadSourceSucceeded) RequiredFields() []string {
	return []string{"protocol_version", "command_id", "runner_id", "tenant_id", "owner_actor_id", "connection_epoch", "expires_at", "type", "kind", "action", "outcome", "download_source"}
}

// CapabilityDownloadSourceFailed mirrors the CapabilityDownloadSourceFailed schema shape.
type CapabilityDownloadSourceFailed struct {
	ProtocolVersion string           `json:"protocol_version"`
	CommandID       string           `json:"command_id"`
	RunnerID        string           `json:"runner_id"`
	TenantID        string           `json:"tenant_id"`
	OwnerActorID    string           `json:"owner_actor_id"`
	ConnectionEpoch uint64           `json:"connection_epoch"`
	ExpiresAt       string           `json:"expires_at"`
	Type            string           `json:"type"`
	Kind            string           `json:"kind"`
	Action          string           `json:"action"`
	Error           AgentRunnerError `json:"error"`
	Outcome         string           `json:"outcome"`
}

// FixedFields lists the keys whose value the schema fixes for a CapabilityDownloadSourceFailed.
func (CapabilityDownloadSourceFailed) FixedFields() map[string]string {
	return map[string]string{"protocol_version": "2", "type": "executed", "kind": "download_source", "outcome": "failed"}
}

// RequiredFields lists the keys a CapabilityDownloadSourceFailed must carry.
func (CapabilityDownloadSourceFailed) RequiredFields() []string {
	return []string{"protocol_version", "command_id", "runner_id", "tenant_id", "owner_actor_id", "connection_epoch", "expires_at", "type", "kind", "action", "error", "outcome"}
}

// RuntimeSetupProgress mirrors the RuntimeSetupProgress schema shape.
type RuntimeSetupProgress struct {
	Completed uint64  `json:"completed"`
	Total     *uint64 `json:"total,omitempty"`
}

// FixedFields lists the keys whose value the schema fixes for a RuntimeSetupProgress.
func (RuntimeSetupProgress) FixedFields() map[string]string { return nil }

// RequiredFields lists the keys a RuntimeSetupProgress must carry.
func (RuntimeSetupProgress) RequiredFields() []string { return []string{"completed"} }

// RuntimeSetupStatus mirrors the RuntimeSetupStatus schema shape.
type RuntimeSetupStatus struct {
	Runtime     string                `json:"runtime"`
	Phase       string                `json:"phase"`
	AuthURL     string                `json:"auth_url,omitempty"`
	UserCode    string                `json:"user_code,omitempty"`
	AcceptsCode *bool                 `json:"accepts_code,omitempty"`
	Progress    *RuntimeSetupProgress `json:"progress,omitempty"`
	Error       *AgentRunnerError     `json:"error,omitempty"`
}

// FixedFields lists the keys whose value the schema fixes for a RuntimeSetupStatus.
func (RuntimeSetupStatus) FixedFields() map[string]string { return nil }

// RequiredFields lists the keys a RuntimeSetupStatus must carry.
func (RuntimeSetupStatus) RequiredFields() []string { return []string{"runtime", "phase"} }

// CapabilityRuntimeSetup mirrors the CapabilityRuntimeSetup schema shape.
type CapabilityRuntimeSetup struct {
	ProtocolVersion string `json:"protocol_version"`
	CommandID       string `json:"command_id"`
	RunnerID        string `json:"runner_id"`
	TenantID        string `json:"tenant_id"`
	OwnerActorID    string `json:"owner_actor_id"`
	ConnectionEpoch uint64 `json:"connection_epoch"`
	ExpiresAt       string `json:"expires_at"`
	Type            string `json:"type"`
	Kind            string `json:"kind"`
	Runtime         string `json:"runtime"`
	Action          string `json:"action"`
	Method          string `json:"method,omitempty"`
	Code            string `json:"code,omitempty"`
}

// FixedFields lists the keys whose value the schema fixes for a CapabilityRuntimeSetup.
func (CapabilityRuntimeSetup) FixedFields() map[string]string {
	return map[string]string{"protocol_version": "2", "type": "execute", "kind": "runtime_setup"}
}

// RequiredFields lists the keys a CapabilityRuntimeSetup must carry.
func (CapabilityRuntimeSetup) RequiredFields() []string {
	return []string{"protocol_version", "command_id", "runner_id", "tenant_id", "owner_actor_id", "connection_epoch", "expires_at", "type", "kind", "runtime", "action"}
}

// CapabilityRuntimeSetupSucceeded mirrors the CapabilityRuntimeSetupSucceeded schema shape.
type CapabilityRuntimeSetupSucceeded struct {
	ProtocolVersion string             `json:"protocol_version"`
	CommandID       string             `json:"command_id"`
	RunnerID        string             `json:"runner_id"`
	TenantID        string             `json:"tenant_id"`
	OwnerActorID    string             `json:"owner_actor_id"`
	ConnectionEpoch uint64             `json:"connection_epoch"`
	ExpiresAt       string             `json:"expires_at"`
	Type            string             `json:"type"`
	Kind            string             `json:"kind"`
	Runtime         string             `json:"runtime"`
	Action          string             `json:"action"`
	Status          RuntimeSetupStatus `json:"status"`
	Outcome         string             `json:"outcome"`
}

// FixedFields lists the keys whose value the schema fixes for a CapabilityRuntimeSetupSucceeded.
func (CapabilityRuntimeSetupSucceeded) FixedFields() map[string]string {
	return map[string]string{"protocol_version": "2", "type": "executed", "kind": "runtime_setup", "outcome": "succeeded"}
}

// RequiredFields lists the keys a CapabilityRuntimeSetupSucceeded must carry.
func (CapabilityRuntimeSetupSucceeded) RequiredFields() []string {
	return []string{"protocol_version", "command_id", "runner_id", "tenant_id", "owner_actor_id", "connection_epoch", "expires_at", "type", "kind", "runtime", "action", "status", "outcome"}
}

// CapabilityRuntimeSetupFailed mirrors the CapabilityRuntimeSetupFailed schema shape.
type CapabilityRuntimeSetupFailed struct {
	ProtocolVersion string           `json:"protocol_version"`
	CommandID       string           `json:"command_id"`
	RunnerID        string           `json:"runner_id"`
	TenantID        string           `json:"tenant_id"`
	OwnerActorID    string           `json:"owner_actor_id"`
	ConnectionEpoch uint64           `json:"connection_epoch"`
	ExpiresAt       string           `json:"expires_at"`
	Type            string           `json:"type"`
	Kind            string           `json:"kind"`
	Runtime         string           `json:"runtime"`
	Action          string           `json:"action"`
	Error           AgentRunnerError `json:"error"`
	Outcome         string           `json:"outcome"`
}

// FixedFields lists the keys whose value the schema fixes for a CapabilityRuntimeSetupFailed.
func (CapabilityRuntimeSetupFailed) FixedFields() map[string]string {
	return map[string]string{"protocol_version": "2", "type": "executed", "kind": "runtime_setup", "outcome": "failed"}
}

// RequiredFields lists the keys a CapabilityRuntimeSetupFailed must carry.
func (CapabilityRuntimeSetupFailed) RequiredFields() []string {
	return []string{"protocol_version", "command_id", "runner_id", "tenant_id", "owner_actor_id", "connection_epoch", "expires_at", "type", "kind", "runtime", "action", "error", "outcome"}
}

// ComputerPermissionStatusSubjectsItemPermissionsItem mirrors the ComputerPermissionStatusSubjectsItemPermissionsItem schema shape.
type ComputerPermissionStatusSubjectsItemPermissionsItem struct {
	ID               string `json:"id"`
	State            string `json:"state"`
	Prompt           string `json:"prompt"`
	RelaunchRequired bool   `json:"relaunch_required"`
}

// FixedFields lists the keys whose value the schema fixes for a ComputerPermissionStatusSubjectsItemPermissionsItem.
func (ComputerPermissionStatusSubjectsItemPermissionsItem) FixedFields() map[string]string {
	return nil
}

// RequiredFields lists the keys a ComputerPermissionStatusSubjectsItemPermissionsItem must carry.
func (ComputerPermissionStatusSubjectsItemPermissionsItem) RequiredFields() []string {
	return []string{"id", "state", "prompt", "relaunch_required"}
}

// ComputerPermissionStatusSubjectsItem mirrors the ComputerPermissionStatusSubjectsItem schema shape.
type ComputerPermissionStatusSubjectsItem struct {
	Subject     string                                                `json:"subject"`
	Permissions []ComputerPermissionStatusSubjectsItemPermissionsItem `json:"permissions"`
}

// FixedFields lists the keys whose value the schema fixes for a ComputerPermissionStatusSubjectsItem.
func (ComputerPermissionStatusSubjectsItem) FixedFields() map[string]string { return nil }

// RequiredFields lists the keys a ComputerPermissionStatusSubjectsItem must carry.
func (ComputerPermissionStatusSubjectsItem) RequiredFields() []string {
	return []string{"subject", "permissions"}
}

// ComputerPermissionStatus mirrors the ComputerPermissionStatus schema shape.
type ComputerPermissionStatus struct {
	Platform string                                 `json:"platform"`
	Host     string                                 `json:"host"`
	Subjects []ComputerPermissionStatusSubjectsItem `json:"subjects"`
}

// FixedFields lists the keys whose value the schema fixes for a ComputerPermissionStatus.
func (ComputerPermissionStatus) FixedFields() map[string]string { return nil }

// RequiredFields lists the keys a ComputerPermissionStatus must carry.
func (ComputerPermissionStatus) RequiredFields() []string {
	return []string{"platform", "host", "subjects"}
}

// CapabilityComputerPermission mirrors the CapabilityComputerPermission schema shape.
type CapabilityComputerPermission struct {
	ProtocolVersion string `json:"protocol_version"`
	CommandID       string `json:"command_id"`
	RunnerID        string `json:"runner_id"`
	TenantID        string `json:"tenant_id"`
	OwnerActorID    string `json:"owner_actor_id"`
	ConnectionEpoch uint64 `json:"connection_epoch"`
	ExpiresAt       string `json:"expires_at"`
	Type            string `json:"type"`
	Action          string `json:"action"`
	Subject         string `json:"subject,omitempty"`
	Permission      string `json:"permission,omitempty"`
	Kind            string `json:"kind"`
}

// FixedFields lists the keys whose value the schema fixes for a CapabilityComputerPermission.
func (CapabilityComputerPermission) FixedFields() map[string]string {
	return map[string]string{"protocol_version": "2", "type": "execute", "kind": "computer_permission"}
}

// RequiredFields lists the keys a CapabilityComputerPermission must carry.
func (CapabilityComputerPermission) RequiredFields() []string {
	return []string{"protocol_version", "command_id", "runner_id", "tenant_id", "owner_actor_id", "connection_epoch", "expires_at", "type", "action", "kind"}
}

// CapabilityComputerPermissionSucceeded mirrors the CapabilityComputerPermissionSucceeded schema shape.
type CapabilityComputerPermissionSucceeded struct {
	ProtocolVersion string                   `json:"protocol_version"`
	CommandID       string                   `json:"command_id"`
	RunnerID        string                   `json:"runner_id"`
	TenantID        string                   `json:"tenant_id"`
	OwnerActorID    string                   `json:"owner_actor_id"`
	ConnectionEpoch uint64                   `json:"connection_epoch"`
	ExpiresAt       string                   `json:"expires_at"`
	Type            string                   `json:"type"`
	Action          string                   `json:"action"`
	Status          ComputerPermissionStatus `json:"status"`
	Kind            string                   `json:"kind"`
	Outcome         string                   `json:"outcome"`
}

// FixedFields lists the keys whose value the schema fixes for a CapabilityComputerPermissionSucceeded.
func (CapabilityComputerPermissionSucceeded) FixedFields() map[string]string {
	return map[string]string{"protocol_version": "2", "type": "executed", "kind": "computer_permission", "outcome": "succeeded"}
}

// RequiredFields lists the keys a CapabilityComputerPermissionSucceeded must carry.
func (CapabilityComputerPermissionSucceeded) RequiredFields() []string {
	return []string{"protocol_version", "command_id", "runner_id", "tenant_id", "owner_actor_id", "connection_epoch", "expires_at", "type", "action", "status", "kind", "outcome"}
}

// CapabilityComputerPermissionFailed mirrors the CapabilityComputerPermissionFailed schema shape.
type CapabilityComputerPermissionFailed struct {
	ProtocolVersion string           `json:"protocol_version"`
	CommandID       string           `json:"command_id"`
	RunnerID        string           `json:"runner_id"`
	TenantID        string           `json:"tenant_id"`
	OwnerActorID    string           `json:"owner_actor_id"`
	ConnectionEpoch uint64           `json:"connection_epoch"`
	ExpiresAt       string           `json:"expires_at"`
	Type            string           `json:"type"`
	Action          string           `json:"action"`
	Error           AgentRunnerError `json:"error"`
	Kind            string           `json:"kind"`
	Outcome         string           `json:"outcome"`
}

// FixedFields lists the keys whose value the schema fixes for a CapabilityComputerPermissionFailed.
func (CapabilityComputerPermissionFailed) FixedFields() map[string]string {
	return map[string]string{"protocol_version": "2", "type": "executed", "kind": "computer_permission", "outcome": "failed"}
}

// RequiredFields lists the keys a CapabilityComputerPermissionFailed must carry.
func (CapabilityComputerPermissionFailed) RequiredFields() []string {
	return []string{"protocol_version", "command_id", "runner_id", "tenant_id", "owner_actor_id", "connection_epoch", "expires_at", "type", "action", "error", "kind", "outcome"}
}

// CapabilitySkillsFailed mirrors the CapabilitySkillsFailed schema shape.
type CapabilitySkillsFailed struct {
	ProtocolVersion string           `json:"protocol_version"`
	CommandID       string           `json:"command_id"`
	RunnerID        string           `json:"runner_id"`
	TenantID        string           `json:"tenant_id"`
	OwnerActorID    string           `json:"owner_actor_id"`
	ConnectionEpoch uint64           `json:"connection_epoch"`
	ExpiresAt       string           `json:"expires_at"`
	Type            string           `json:"type"`
	Stage           string           `json:"stage"`
	ScanID          string           `json:"scan_id,omitempty"`
	Error           AgentRunnerError `json:"error"`
	Kind            string           `json:"kind"`
	Outcome         string           `json:"outcome"`
}

// FixedFields lists the keys whose value the schema fixes for a CapabilitySkillsFailed.
func (CapabilitySkillsFailed) FixedFields() map[string]string {
	return map[string]string{"protocol_version": "2", "type": "executed", "kind": "skills_scan", "outcome": "failed"}
}

// RequiredFields lists the keys a CapabilitySkillsFailed must carry.
func (CapabilitySkillsFailed) RequiredFields() []string {
	return []string{"protocol_version", "command_id", "runner_id", "tenant_id", "owner_actor_id", "connection_epoch", "expires_at", "type", "stage", "error", "kind", "outcome"}
}

// LocalModelGpu mirrors the LocalModelGpu schema shape.
type LocalModelGpu struct {
	Index      uint64 `json:"index"`
	Uuid       string `json:"uuid,omitempty"`
	Name       string `json:"name"`
	TotalBytes uint64 `json:"total_bytes"`
	FreeBytes  uint64 `json:"free_bytes"`
}

// FixedFields lists the keys whose value the schema fixes for a LocalModelGpu.
func (LocalModelGpu) FixedFields() map[string]string { return nil }

// RequiredFields lists the keys a LocalModelGpu must carry.
func (LocalModelGpu) RequiredFields() []string {
	return []string{"index", "name", "total_bytes", "free_bytes"}
}

// LocalModelHost mirrors the LocalModelHost schema shape.
type LocalModelHost struct {
	Platform        string          `json:"platform"`
	Arch            string          `json:"arch"`
	OsLabel         string          `json:"os_label"`
	EngineLabel     string          `json:"engine_label"`
	RamTotalBytes   uint64          `json:"ram_total_bytes"`
	DiskFreeBytes   uint64          `json:"disk_free_bytes"`
	ModelsDir       string          `json:"models_dir,omitempty"`
	ModelsDirExists *bool           `json:"models_dir_exists,omitempty"`
	Gpus            []LocalModelGpu `json:"gpus"`
}

// FixedFields lists the keys whose value the schema fixes for a LocalModelHost.
func (LocalModelHost) FixedFields() map[string]string { return nil }

// RequiredFields lists the keys a LocalModelHost must carry.
func (LocalModelHost) RequiredFields() []string {
	return []string{"platform", "arch", "os_label", "engine_label", "ram_total_bytes", "disk_free_bytes", "gpus"}
}

// LocalModelPoolHolder mirrors the LocalModelPoolHolder schema shape.
type LocalModelPoolHolder struct {
	Kind  string `json:"kind"`
	ID    string `json:"id"`
	Name  string `json:"name"`
	Bytes uint64 `json:"bytes"`
}

// FixedFields lists the keys whose value the schema fixes for a LocalModelPoolHolder.
func (LocalModelPoolHolder) FixedFields() map[string]string { return nil }

// RequiredFields lists the keys a LocalModelPoolHolder must carry.
func (LocalModelPoolHolder) RequiredFields() []string { return []string{"kind", "id", "name", "bytes"} }

// LocalModelPoolExternalHolder mirrors the LocalModelPoolExternalHolder schema shape.
type LocalModelPoolExternalHolder struct {
	Name  string `json:"name"`
	Bytes uint64 `json:"bytes"`
}

// FixedFields lists the keys whose value the schema fixes for a LocalModelPoolExternalHolder.
func (LocalModelPoolExternalHolder) FixedFields() map[string]string { return nil }

// RequiredFields lists the keys a LocalModelPoolExternalHolder must carry.
func (LocalModelPoolExternalHolder) RequiredFields() []string { return []string{"name", "bytes"} }

// LocalModelPool mirrors the LocalModelPool schema shape.
type LocalModelPool struct {
	ID              string                         `json:"id"`
	Kind            string                         `json:"kind"`
	GpuIndex        *uint64                        `json:"gpu_index,omitempty"`
	TotalBytes      uint64                         `json:"total_bytes"`
	UsedBytes       uint64                         `json:"used_bytes"`
	Holders         []LocalModelPoolHolder         `json:"holders"`
	ExternalHolders []LocalModelPoolExternalHolder `json:"external_holders,omitzero"`
}

// FixedFields lists the keys whose value the schema fixes for a LocalModelPool.
func (LocalModelPool) FixedFields() map[string]string { return nil }

// RequiredFields lists the keys a LocalModelPool must carry.
func (LocalModelPool) RequiredFields() []string {
	return []string{"id", "kind", "total_bytes", "used_bytes", "holders"}
}

// LocalModelAvailabilityReason mirrors the LocalModelAvailabilityReason schema shape.
type LocalModelAvailabilityReason struct {
	Code             string   `json:"code"`
	NeedBytes        *uint64  `json:"need_bytes,omitempty"`
	HaveBytes        *uint64  `json:"have_bytes,omitempty"`
	MemoryKind       string   `json:"memory_kind,omitempty"`
	GpuVendor        string   `json:"gpu_vendor,omitempty"`
	RequiredCuda     string   `json:"required_cuda,omitempty"`
	DetectedCuda     string   `json:"detected_cuda,omitempty"`
	DriverVersion    string   `json:"driver_version,omitempty"`
	MissingLibraries []string `json:"missing_libraries,omitempty"`
	RequiredGlibc    string   `json:"required_glibc,omitempty"`
	DetectedGlibc    string   `json:"detected_glibc,omitempty"`
}

// FixedFields lists the keys whose value the schema fixes for a LocalModelAvailabilityReason.
func (LocalModelAvailabilityReason) FixedFields() map[string]string { return nil }

// RequiredFields lists the keys a LocalModelAvailabilityReason must carry.
func (LocalModelAvailabilityReason) RequiredFields() []string { return []string{"code"} }

// LocalModelsDebugInfo mirrors the LocalModelsDebugInfo schema shape.
type LocalModelsDebugInfo struct {
	Mode       string `json:"mode"`
	Source     string `json:"source"`
	ConfigPath string `json:"config_path,omitempty"`
}

// FixedFields lists the keys whose value the schema fixes for a LocalModelsDebugInfo.
func (LocalModelsDebugInfo) FixedFields() map[string]string { return nil }

// RequiredFields lists the keys a LocalModelsDebugInfo must carry.
func (LocalModelsDebugInfo) RequiredFields() []string { return []string{"mode", "source"} }

// LocalModelAvailability mirrors the LocalModelAvailability schema shape.
type LocalModelAvailability struct {
	Downloadable bool                          `json:"downloadable"`
	Reason       *LocalModelAvailabilityReason `json:"reason,omitempty"`
}

// FixedFields lists the keys whose value the schema fixes for a LocalModelAvailability.
func (LocalModelAvailability) FixedFields() map[string]string { return nil }

// RequiredFields lists the keys a LocalModelAvailability must carry.
func (LocalModelAvailability) RequiredFields() []string { return []string{"downloadable"} }

// LocalModelDownloadProgress mirrors the LocalModelDownloadProgress schema shape.
type LocalModelDownloadProgress struct {
	Step           string  `json:"step"`
	DoneBytes      uint64  `json:"done_bytes"`
	TotalBytes     uint64  `json:"total_bytes"`
	BytesPerSecond *uint64 `json:"bytes_per_second,omitempty"`
	Source         string  `json:"source,omitempty"`
}

// FixedFields lists the keys whose value the schema fixes for a LocalModelDownloadProgress.
func (LocalModelDownloadProgress) FixedFields() map[string]string { return nil }

// RequiredFields lists the keys a LocalModelDownloadProgress must carry.
func (LocalModelDownloadProgress) RequiredFields() []string {
	return []string{"step", "done_bytes", "total_bytes"}
}

// LocalModelEndpoint mirrors the LocalModelEndpoint schema shape.
type LocalModelEndpoint struct {
	BaseURL string `json:"base_url"`
}

// FixedFields lists the keys whose value the schema fixes for a LocalModelEndpoint.
func (LocalModelEndpoint) FixedFields() map[string]string { return nil }

// RequiredFields lists the keys a LocalModelEndpoint must carry.
func (LocalModelEndpoint) RequiredFields() []string { return []string{"base_url"} }

// LocalModelError mirrors the LocalModelError schema shape.
type LocalModelError struct {
	Code           string  `json:"code"`
	Detail         string  `json:"detail,omitempty"`
	Cause          string  `json:"cause,omitempty"`
	Path           string  `json:"path,omitempty"`
	Pool           string  `json:"pool,omitempty"`
	NeedBytes      *uint64 `json:"need_bytes,omitempty"`
	FreeBytes      *uint64 `json:"free_bytes,omitempty"`
	ShortfallBytes *uint64 `json:"shortfall_bytes,omitempty"`
	CanForce       *bool   `json:"can_force,omitempty"`
}

// FixedFields lists the keys whose value the schema fixes for a LocalModelError.
func (LocalModelError) FixedFields() map[string]string { return nil }

// RequiredFields lists the keys a LocalModelError must carry.
func (LocalModelError) RequiredFields() []string { return []string{"code"} }

// LocalModelNote mirrors the LocalModelNote schema shape.
type LocalModelNote struct {
	Code string `json:"code"`
}

// FixedFields lists the keys whose value the schema fixes for a LocalModelNote.
func (LocalModelNote) FixedFields() map[string]string { return nil }

// RequiredFields lists the keys a LocalModelNote must carry.
func (LocalModelNote) RequiredFields() []string { return []string{"code"} }

// LocalModelBaselineComparison mirrors the LocalModelBaselineComparison schema shape.
type LocalModelBaselineComparison struct {
	ReferenceQuant     string `json:"reference_quant"`
	DownloadSavedBytes uint64 `json:"download_saved_bytes"`
	MemorySavedBytes   uint64 `json:"memory_saved_bytes"`
	ContextDeltaTokens int64  `json:"context_delta_tokens"`
}

// FixedFields lists the keys whose value the schema fixes for a LocalModelBaselineComparison.
func (LocalModelBaselineComparison) FixedFields() map[string]string { return nil }

// RequiredFields lists the keys a LocalModelBaselineComparison must carry.
func (LocalModelBaselineComparison) RequiredFields() []string {
	return []string{"reference_quant", "download_saved_bytes", "memory_saved_bytes", "context_delta_tokens"}
}

// LocalModelStorageFile mirrors the LocalModelStorageFile schema shape.
type LocalModelStorageFile struct {
	Path      string `json:"path"`
	Role      string `json:"role"`
	SizeBytes uint64 `json:"size_bytes"`
	Present   bool   `json:"present"`
	Shared    bool   `json:"shared"`
}

// FixedFields lists the keys whose value the schema fixes for a LocalModelStorageFile.
func (LocalModelStorageFile) FixedFields() map[string]string { return nil }

// RequiredFields lists the keys a LocalModelStorageFile must carry.
func (LocalModelStorageFile) RequiredFields() []string {
	return []string{"path", "role", "size_bytes", "present", "shared"}
}

// LocalModelStorage mirrors the LocalModelStorage schema shape.
type LocalModelStorage struct {
	Dir          string                  `json:"dir"`
	PrimaryPath  string                  `json:"primary_path"`
	DedicatedDir bool                    `json:"dedicated_dir"`
	DiskBytes    uint64                  `json:"disk_bytes"`
	FilesPresent bool                    `json:"files_present"`
	Files        []LocalModelStorageFile `json:"files"`
}

// FixedFields lists the keys whose value the schema fixes for a LocalModelStorage.
func (LocalModelStorage) FixedFields() map[string]string { return nil }

// RequiredFields lists the keys a LocalModelStorage must carry.
func (LocalModelStorage) RequiredFields() []string {
	return []string{"dir", "primary_path", "dedicated_dir", "disk_bytes", "files_present", "files"}
}

// LocalModelPosture mirrors the LocalModelPosture schema shape.
type LocalModelPosture struct {
	ContextTokens uint64 `json:"context_tokens"`
	Slots         uint64 `json:"slots"`
	KvCacheQuant  string `json:"kv_cache_quant,omitempty"`
}

// FixedFields lists the keys whose value the schema fixes for a LocalModelPosture.
func (LocalModelPosture) FixedFields() map[string]string { return nil }

// RequiredFields lists the keys a LocalModelPosture must carry.
func (LocalModelPosture) RequiredFields() []string { return []string{"context_tokens", "slots"} }

// LocalModelPressureWarning mirrors the LocalModelPressureWarning schema shape.
type LocalModelPressureWarning struct {
	Level       string  `json:"level"`
	Pool        string  `json:"pool,omitempty"`
	FreeBytes   *uint64 `json:"free_bytes,omitempty"`
	BudgetBytes *uint64 `json:"budget_bytes,omitempty"`
}

// FixedFields lists the keys whose value the schema fixes for a LocalModelPressureWarning.
func (LocalModelPressureWarning) FixedFields() map[string]string { return nil }

// RequiredFields lists the keys a LocalModelPressureWarning must carry.
func (LocalModelPressureWarning) RequiredFields() []string { return []string{"level"} }

// LocalModelEngineUpdate mirrors the LocalModelEngineUpdate schema shape.
type LocalModelEngineUpdate struct {
	Available        bool                        `json:"available"`
	Upgradeable      bool                        `json:"upgradeable"`
	InstalledVersion string                      `json:"installed_version,omitempty"`
	TargetVersion    string                      `json:"target_version,omitempty"`
	InstalledLabel   string                      `json:"installed_label,omitempty"`
	TargetLabel      string                      `json:"target_label,omitempty"`
	BlockedReason    string                      `json:"blocked_reason,omitempty"`
	DownloadBytes    *uint64                     `json:"download_bytes,omitempty"`
	DiskDeltaBytes   *int64                      `json:"disk_delta_bytes,omitempty"`
	ReusesWeights    *bool                       `json:"reuses_weights,omitempty"`
	RequiresRestart  *bool                       `json:"requires_restart,omitempty"`
	ReleaseNotes     string                      `json:"release_notes,omitempty"`
	UpgradeState     string                      `json:"upgrade_state,omitempty"`
	Progress         *LocalModelDownloadProgress `json:"progress,omitempty"`
	Error            *LocalModelError            `json:"error,omitempty"`
	Deferred         *bool                       `json:"deferred,omitempty"`
}

// FixedFields lists the keys whose value the schema fixes for a LocalModelEngineUpdate.
func (LocalModelEngineUpdate) FixedFields() map[string]string { return nil }

// RequiredFields lists the keys a LocalModelEngineUpdate must carry.
func (LocalModelEngineUpdate) RequiredFields() []string { return []string{"available", "upgradeable"} }

// LocalModel mirrors the LocalModel schema shape.
type LocalModel struct {
	ID                       string                        `json:"id"`
	Name                     string                        `json:"name"`
	Description              string                        `json:"description"`
	Quant                    string                        `json:"quant"`
	ContextTokens            uint64                        `json:"context_tokens"`
	Vision                   bool                          `json:"vision"`
	DownloadBytes            uint64                        `json:"download_bytes"`
	MemoryBytes              uint64                        `json:"memory_bytes"`
	Fit                      string                        `json:"fit"`
	Recommended              bool                          `json:"recommended"`
	Availability             LocalModelAvailability        `json:"availability"`
	Pool                     string                        `json:"pool,omitempty"`
	State                    string                        `json:"state"`
	Download                 *LocalModelDownloadProgress   `json:"download,omitempty"`
	Endpoint                 *LocalModelEndpoint           `json:"endpoint,omitempty"`
	PiModel                  string                        `json:"pi_model,omitempty"`
	TokensPerSecond          *float64                      `json:"tokens_per_second,omitempty"`
	Error                    *LocalModelError              `json:"error,omitempty"`
	Note                     *LocalModelNote               `json:"note,omitempty"`
	Family                   string                        `json:"family,omitempty"`
	Publisher                string                        `json:"publisher,omitempty"`
	Architecture             string                        `json:"architecture,omitempty"`
	Parameters               string                        `json:"parameters,omitempty"`
	ActiveParameters         string                        `json:"active_parameters,omitempty"`
	Capabilities             []string                      `json:"capabilities,omitempty"`
	License                  string                        `json:"license,omitempty"`
	SourceURL                string                        `json:"source_url,omitempty"`
	PromptTokensPerSecond    *float64                      `json:"prompt_tokens_per_second,omitempty"`
	Engine                   string                        `json:"engine,omitempty"`
	EngineLabel              string                        `json:"engine_label,omitempty"`
	Concurrency              *uint64                       `json:"concurrency,omitempty"`
	ConcurrencyProbing       *bool                         `json:"concurrency_probing,omitempty"`
	HostRamBytes             *uint64                       `json:"host_ram_bytes,omitempty"`
	Storage                  *LocalModelStorage            `json:"storage,omitempty"`
	MinimumMemoryBytes       *uint64                       `json:"minimum_memory_bytes,omitempty"`
	Degraded                 *bool                         `json:"degraded,omitempty"`
	RequestedPosture         *LocalModelPosture            `json:"requested_posture,omitempty"`
	EffectivePosture         *LocalModelPosture            `json:"effective_posture,omitempty"`
	DegradationReason        string                        `json:"degradation_reason,omitempty"`
	MemoryPressureWarning    *LocalModelPressureWarning    `json:"memory_pressure_warning,omitempty"`
	OomRetries               *uint64                       `json:"oom_retries,omitempty"`
	Forced                   *bool                         `json:"forced,omitempty"`
	FitsNow                  *bool                         `json:"fits_now,omitempty"`
	GroupID                  string                        `json:"group_id,omitempty"`
	DisplayName              string                        `json:"display_name,omitempty"`
	SuitabilityRank          *uint64                       `json:"suitability_rank,omitempty"`
	BestForHost              *bool                         `json:"best_for_host,omitempty"`
	BestForTier              *bool                         `json:"best_for_tier,omitempty"`
	QuantMethod              string                        `json:"quant_method,omitempty"`
	BitsPerWeight            *float64                      `json:"bits_per_weight,omitempty"`
	QuantFidelity            string                        `json:"quant_fidelity,omitempty"`
	EngineDisplayName        string                        `json:"engine_display_name,omitempty"`
	OffloadMode              string                        `json:"offload_mode,omitempty"`
	RecommendationReasons    []string                      `json:"recommendation_reasons,omitempty"`
	BaselineComparison       *LocalModelBaselineComparison `json:"baseline_comparison,omitempty"`
	QualityScore             *uint64                       `json:"quality_score,omitempty"`
	EstimatedTokensPerSecond *float64                      `json:"estimated_tokens_per_second,omitempty"`
	EngineUpdate             *LocalModelEngineUpdate       `json:"engine_update,omitempty"`
}

// FixedFields lists the keys whose value the schema fixes for a LocalModel.
func (LocalModel) FixedFields() map[string]string { return nil }

// RequiredFields lists the keys a LocalModel must carry.
func (LocalModel) RequiredFields() []string {
	return []string{"id", "name", "description", "quant", "context_tokens", "vision", "download_bytes", "memory_bytes", "fit", "recommended", "availability", "state"}
}

// LocalModelsUnavailableReason mirrors the LocalModelsUnavailableReason schema shape.
type LocalModelsUnavailableReason struct {
	Code   string `json:"code"`
	Detail string `json:"detail,omitempty"`
}

// FixedFields lists the keys whose value the schema fixes for a LocalModelsUnavailableReason.
func (LocalModelsUnavailableReason) FixedFields() map[string]string { return nil }

// RequiredFields lists the keys a LocalModelsUnavailableReason must carry.
func (LocalModelsUnavailableReason) RequiredFields() []string { return []string{"code"} }

// LocalModelsSnapshot mirrors the LocalModelsSnapshot schema shape.
type LocalModelsSnapshot struct {
	Available   bool                          `json:"available"`
	Reason      *LocalModelsUnavailableReason `json:"reason,omitempty"`
	ObservedAt  string                        `json:"observed_at"`
	ToolVersion string                        `json:"tool_version,omitempty"`
	Host        *LocalModelHost               `json:"host,omitempty"`
	Pools       []LocalModelPool              `json:"pools"`
	Models      []LocalModel                  `json:"models"`
	Debug       *LocalModelsDebugInfo         `json:"debug,omitempty"`
}

// FixedFields lists the keys whose value the schema fixes for a LocalModelsSnapshot.
func (LocalModelsSnapshot) FixedFields() map[string]string { return nil }

// RequiredFields lists the keys a LocalModelsSnapshot must carry.
func (LocalModelsSnapshot) RequiredFields() []string {
	return []string{"available", "observed_at", "pools", "models"}
}

// CapabilityLocalModelsExecute mirrors the CapabilityLocalModelsExecute schema shape.
type CapabilityLocalModelsExecute struct {
	ProtocolVersion string   `json:"protocol_version"`
	CommandID       string   `json:"command_id"`
	RunnerID        string   `json:"runner_id"`
	TenantID        string   `json:"tenant_id"`
	OwnerActorID    string   `json:"owner_actor_id"`
	ConnectionEpoch uint64   `json:"connection_epoch"`
	ExpiresAt       string   `json:"expires_at"`
	Type            string   `json:"type"`
	Kind            string   `json:"kind"`
	Action          string   `json:"action"`
	ModelID         string   `json:"model_id,omitempty"`
	UnloadFirst     []string `json:"unload_first,omitempty"`
	Force           *bool    `json:"force,omitempty"`
	DeferUntilIdle  *bool    `json:"defer_until_idle,omitempty"`
	ForceTerminate  *bool    `json:"force_terminate,omitempty"`
}

// FixedFields lists the keys whose value the schema fixes for a CapabilityLocalModelsExecute.
func (CapabilityLocalModelsExecute) FixedFields() map[string]string {
	return map[string]string{"protocol_version": "2", "type": "execute", "kind": "local_models"}
}

// RequiredFields lists the keys a CapabilityLocalModelsExecute must carry.
func (CapabilityLocalModelsExecute) RequiredFields() []string {
	return []string{"protocol_version", "command_id", "runner_id", "tenant_id", "owner_actor_id", "connection_epoch", "expires_at", "type", "kind", "action"}
}

// CapabilityLocalModelsAccepted mirrors the CapabilityLocalModelsAccepted schema shape.
type CapabilityLocalModelsAccepted struct {
	ProtocolVersion string `json:"protocol_version"`
	CommandID       string `json:"command_id"`
	RunnerID        string `json:"runner_id"`
	TenantID        string `json:"tenant_id"`
	OwnerActorID    string `json:"owner_actor_id"`
	ConnectionEpoch uint64 `json:"connection_epoch"`
	ExpiresAt       string `json:"expires_at"`
	Type            string `json:"type"`
	Kind            string `json:"kind"`
	Action          string `json:"action"`
	ModelID         string `json:"model_id,omitempty"`
	Outcome         string `json:"outcome"`
}

// FixedFields lists the keys whose value the schema fixes for a CapabilityLocalModelsAccepted.
func (CapabilityLocalModelsAccepted) FixedFields() map[string]string {
	return map[string]string{"protocol_version": "2", "type": "executed", "kind": "local_models", "outcome": "accepted"}
}

// RequiredFields lists the keys a CapabilityLocalModelsAccepted must carry.
func (CapabilityLocalModelsAccepted) RequiredFields() []string {
	return []string{"protocol_version", "command_id", "runner_id", "tenant_id", "owner_actor_id", "connection_epoch", "expires_at", "type", "kind", "action", "outcome"}
}

// LocalModelActionRefusal mirrors the LocalModelActionRefusal schema shape.
type LocalModelActionRefusal struct {
	Code           string  `json:"code"`
	Detail         string  `json:"detail,omitempty"`
	Pool           string  `json:"pool,omitempty"`
	NeedBytes      *uint64 `json:"need_bytes,omitempty"`
	FreeBytes      *uint64 `json:"free_bytes,omitempty"`
	ShortfallBytes *uint64 `json:"shortfall_bytes,omitempty"`
	CanForce       *bool   `json:"can_force,omitempty"`
}

// FixedFields lists the keys whose value the schema fixes for a LocalModelActionRefusal.
func (LocalModelActionRefusal) FixedFields() map[string]string { return nil }

// RequiredFields lists the keys a LocalModelActionRefusal must carry.
func (LocalModelActionRefusal) RequiredFields() []string { return []string{"code"} }

// CapabilityLocalModelsRefused mirrors the CapabilityLocalModelsRefused schema shape.
type CapabilityLocalModelsRefused struct {
	ProtocolVersion string                  `json:"protocol_version"`
	CommandID       string                  `json:"command_id"`
	RunnerID        string                  `json:"runner_id"`
	TenantID        string                  `json:"tenant_id"`
	OwnerActorID    string                  `json:"owner_actor_id"`
	ConnectionEpoch uint64                  `json:"connection_epoch"`
	ExpiresAt       string                  `json:"expires_at"`
	Type            string                  `json:"type"`
	Kind            string                  `json:"kind"`
	Action          string                  `json:"action"`
	ModelID         string                  `json:"model_id,omitempty"`
	Refusal         LocalModelActionRefusal `json:"refusal"`
	Outcome         string                  `json:"outcome"`
}

// FixedFields lists the keys whose value the schema fixes for a CapabilityLocalModelsRefused.
func (CapabilityLocalModelsRefused) FixedFields() map[string]string {
	return map[string]string{"protocol_version": "2", "type": "executed", "kind": "local_models", "outcome": "refused"}
}

// RequiredFields lists the keys a CapabilityLocalModelsRefused must carry.
func (CapabilityLocalModelsRefused) RequiredFields() []string {
	return []string{"protocol_version", "command_id", "runner_id", "tenant_id", "owner_actor_id", "connection_epoch", "expires_at", "type", "kind", "action", "refusal", "outcome"}
}

// RunnerLocalModels mirrors the RunnerLocalModels schema shape.
type RunnerLocalModels struct {
	Type            string              `json:"type"`
	ProtocolVersion string              `json:"protocol_version"`
	RunnerID        string              `json:"runner_id"`
	SentAt          string              `json:"sent_at"`
	Revision        uint64              `json:"revision"`
	LocalModels     LocalModelsSnapshot `json:"local_models"`
}

// FixedFields lists the keys whose value the schema fixes for a RunnerLocalModels.
func (RunnerLocalModels) FixedFields() map[string]string {
	return map[string]string{"type": "runner.local_models", "protocol_version": "2"}
}

// RequiredFields lists the keys a RunnerLocalModels must carry.
func (RunnerLocalModels) RequiredFields() []string {
	return []string{"type", "protocol_version", "runner_id", "sent_at", "revision", "local_models"}
}

// LocalModelsKitActionRefusal mirrors the LocalModelsKitActionRefusal schema shape.
type LocalModelsKitActionRefusal struct {
	Code   string `json:"code"`
	Detail string `json:"detail,omitempty"`
}

// FixedFields lists the keys whose value the schema fixes for a LocalModelsKitActionRefusal.
func (LocalModelsKitActionRefusal) FixedFields() map[string]string { return nil }

// RequiredFields lists the keys a LocalModelsKitActionRefusal must carry.
func (LocalModelsKitActionRefusal) RequiredFields() []string { return []string{"code"} }

// LocalModelsKitUpdateStatus mirrors the LocalModelsKitUpdateStatus schema shape.
type LocalModelsKitUpdateStatus struct {
	State              string          `json:"state"`
	Channel            string          `json:"channel,omitempty"`
	CurrentVersion     string          `json:"current_version,omitempty"`
	CurrentOrigin      string          `json:"current_origin,omitempty"`
	CurrentEngines     json.RawMessage `json:"current_engines,omitempty"`
	AvailableVersion   string          `json:"available_version,omitempty"`
	AvailableEngines   json.RawMessage `json:"available_engines,omitempty"`
	ReleaseNotes       json.RawMessage `json:"release_notes,omitempty"`
	DownloadBytes      *uint64         `json:"download_bytes,omitempty"`
	DownloadedBytes    *uint64         `json:"downloaded_bytes,omitempty"`
	SpeedBps           *uint64         `json:"speed_bps,omitempty"`
	CheckedAt          string          `json:"checked_at,omitempty"`
	IncompatibleReason string          `json:"incompatible_reason,omitempty"`
	MinLingerVersion   string          `json:"min_linger_version,omitempty"`
	ErrorCode          string          `json:"error_code,omitempty"`
	ErrorMessage       string          `json:"error_message,omitempty"`
	RolledBackFrom     string          `json:"rolled_back_from,omitempty"`
	RolledBackTo       string          `json:"rolled_back_to,omitempty"`
	LastAppliedAt      string          `json:"last_applied_at,omitempty"`
	AutoCheckEnabled   bool            `json:"auto_check_enabled"`
}

// FixedFields lists the keys whose value the schema fixes for a LocalModelsKitUpdateStatus.
func (LocalModelsKitUpdateStatus) FixedFields() map[string]string { return nil }

// RequiredFields lists the keys a LocalModelsKitUpdateStatus must carry.
func (LocalModelsKitUpdateStatus) RequiredFields() []string {
	return []string{"state", "auto_check_enabled"}
}

// CapabilityLocalModelsKitExecute mirrors the CapabilityLocalModelsKitExecute schema shape.
type CapabilityLocalModelsKitExecute struct {
	ProtocolVersion string `json:"protocol_version"`
	CommandID       string `json:"command_id"`
	RunnerID        string `json:"runner_id"`
	TenantID        string `json:"tenant_id"`
	OwnerActorID    string `json:"owner_actor_id"`
	ConnectionEpoch uint64 `json:"connection_epoch"`
	ExpiresAt       string `json:"expires_at"`
	Type            string `json:"type"`
	Kind            string `json:"kind"`
	Action          string `json:"action"`
	ForceRetry      *bool  `json:"force_retry,omitempty"`
	Channel         string `json:"channel,omitempty"`
}

// FixedFields lists the keys whose value the schema fixes for a CapabilityLocalModelsKitExecute.
func (CapabilityLocalModelsKitExecute) FixedFields() map[string]string {
	return map[string]string{"protocol_version": "2", "type": "execute", "kind": "local_models_kit"}
}

// RequiredFields lists the keys a CapabilityLocalModelsKitExecute must carry.
func (CapabilityLocalModelsKitExecute) RequiredFields() []string {
	return []string{"protocol_version", "command_id", "runner_id", "tenant_id", "owner_actor_id", "connection_epoch", "expires_at", "type", "kind", "action"}
}

// CapabilityLocalModelsKitAccepted mirrors the CapabilityLocalModelsKitAccepted schema shape.
type CapabilityLocalModelsKitAccepted struct {
	ProtocolVersion string                      `json:"protocol_version"`
	CommandID       string                      `json:"command_id"`
	RunnerID        string                      `json:"runner_id"`
	TenantID        string                      `json:"tenant_id"`
	OwnerActorID    string                      `json:"owner_actor_id"`
	ConnectionEpoch uint64                      `json:"connection_epoch"`
	ExpiresAt       string                      `json:"expires_at"`
	Type            string                      `json:"type"`
	Kind            string                      `json:"kind"`
	Action          string                      `json:"action"`
	Outcome         string                      `json:"outcome"`
	Status          *LocalModelsKitUpdateStatus `json:"status,omitempty"`
}

// FixedFields lists the keys whose value the schema fixes for a CapabilityLocalModelsKitAccepted.
func (CapabilityLocalModelsKitAccepted) FixedFields() map[string]string {
	return map[string]string{"protocol_version": "2", "type": "executed", "kind": "local_models_kit", "outcome": "accepted"}
}

// RequiredFields lists the keys a CapabilityLocalModelsKitAccepted must carry.
func (CapabilityLocalModelsKitAccepted) RequiredFields() []string {
	return []string{"protocol_version", "command_id", "runner_id", "tenant_id", "owner_actor_id", "connection_epoch", "expires_at", "type", "kind", "action", "outcome"}
}

// CapabilityLocalModelsKitRefused mirrors the CapabilityLocalModelsKitRefused schema shape.
type CapabilityLocalModelsKitRefused struct {
	ProtocolVersion string                      `json:"protocol_version"`
	CommandID       string                      `json:"command_id"`
	RunnerID        string                      `json:"runner_id"`
	TenantID        string                      `json:"tenant_id"`
	OwnerActorID    string                      `json:"owner_actor_id"`
	ConnectionEpoch uint64                      `json:"connection_epoch"`
	ExpiresAt       string                      `json:"expires_at"`
	Type            string                      `json:"type"`
	Kind            string                      `json:"kind"`
	Action          string                      `json:"action"`
	Outcome         string                      `json:"outcome"`
	Refusal         LocalModelsKitActionRefusal `json:"refusal"`
}

// FixedFields lists the keys whose value the schema fixes for a CapabilityLocalModelsKitRefused.
func (CapabilityLocalModelsKitRefused) FixedFields() map[string]string {
	return map[string]string{"protocol_version": "2", "type": "executed", "kind": "local_models_kit", "outcome": "refused"}
}

// RequiredFields lists the keys a CapabilityLocalModelsKitRefused must carry.
func (CapabilityLocalModelsKitRefused) RequiredFields() []string {
	return []string{"protocol_version", "command_id", "runner_id", "tenant_id", "owner_actor_id", "connection_epoch", "expires_at", "type", "kind", "action", "outcome", "refusal"}
}

// RunnerLocalModelsKit mirrors the RunnerLocalModelsKit schema shape.
type RunnerLocalModelsKit struct {
	Type            string                     `json:"type"`
	ProtocolVersion string                     `json:"protocol_version"`
	RunnerID        string                     `json:"runner_id"`
	SentAt          string                     `json:"sent_at"`
	Revision        uint64                     `json:"revision"`
	ObservedAt      string                     `json:"observed_at"`
	Status          LocalModelsKitUpdateStatus `json:"status"`
}

// FixedFields lists the keys whose value the schema fixes for a RunnerLocalModelsKit.
func (RunnerLocalModelsKit) FixedFields() map[string]string {
	return map[string]string{"type": "runner.local_models_kit", "protocol_version": "2"}
}

// RequiredFields lists the keys a RunnerLocalModelsKit must carry.
func (RunnerLocalModelsKit) RequiredFields() []string {
	return []string{"type", "protocol_version", "runner_id", "sent_at", "revision", "observed_at", "status"}
}

// LocalSpeechDownloadProgress mirrors the LocalSpeechDownloadProgress schema shape.
type LocalSpeechDownloadProgress struct {
	Step           string  `json:"step"`
	DoneBytes      uint64  `json:"done_bytes"`
	TotalBytes     uint64  `json:"total_bytes"`
	BytesPerSecond uint64  `json:"bytes_per_second"`
	Source         string  `json:"source,omitempty"`
	Connections    *uint64 `json:"connections,omitempty"`
}

// FixedFields lists the keys whose value the schema fixes for a LocalSpeechDownloadProgress.
func (LocalSpeechDownloadProgress) FixedFields() map[string]string { return nil }

// RequiredFields lists the keys a LocalSpeechDownloadProgress must carry.
func (LocalSpeechDownloadProgress) RequiredFields() []string {
	return []string{"step", "done_bytes", "total_bytes", "bytes_per_second"}
}

// LocalSpeechError mirrors the LocalSpeechError schema shape.
type LocalSpeechError struct {
	Code    string `json:"code"`
	Message string `json:"message"`
}

// FixedFields lists the keys whose value the schema fixes for a LocalSpeechError.
func (LocalSpeechError) FixedFields() map[string]string { return nil }

// RequiredFields lists the keys a LocalSpeechError must carry.
func (LocalSpeechError) RequiredFields() []string { return []string{"code", "message"} }

// LocalSpeechConfig mirrors the LocalSpeechConfig schema shape.
type LocalSpeechConfig struct {
	ModelID           string `json:"model_id,omitempty"`
	UseGpu            bool   `json:"use_gpu"`
	KeepLoadedSeconds int64  `json:"keep_loaded_seconds"`
	Language          string `json:"language"`
}

// FixedFields lists the keys whose value the schema fixes for a LocalSpeechConfig.
func (LocalSpeechConfig) FixedFields() map[string]string { return nil }

// RequiredFields lists the keys a LocalSpeechConfig must carry.
func (LocalSpeechConfig) RequiredFields() []string {
	return []string{"use_gpu", "keep_loaded_seconds", "language"}
}

// LocalSpeechModel mirrors the LocalSpeechModel schema shape.
type LocalSpeechModel struct {
	ID                string                       `json:"id"`
	Name              string                       `json:"name"`
	Engine            string                       `json:"engine"`
	Languages         []string                     `json:"languages"`
	LanguageCount     uint64                       `json:"language_count"`
	QualityRating     string                       `json:"quality_rating"`
	License           string                       `json:"license"`
	LicenseURL        string                       `json:"license_url"`
	CommercialNotice  string                       `json:"commercial_notice,omitempty"`
	DiskSizeBytes     uint64                       `json:"disk_size_bytes"`
	VramEstimateBytes uint64                       `json:"vram_estimate_bytes"`
	RamEstimateBytes  uint64                       `json:"ram_estimate_bytes"`
	GpuSupported      bool                         `json:"gpu_supported"`
	State             string                       `json:"state"`
	Active            bool                         `json:"active"`
	Download          *LocalSpeechDownloadProgress `json:"download,omitempty"`
	Error             *LocalSpeechError            `json:"error,omitempty"`
}

// FixedFields lists the keys whose value the schema fixes for a LocalSpeechModel.
func (LocalSpeechModel) FixedFields() map[string]string { return nil }

// RequiredFields lists the keys a LocalSpeechModel must carry.
func (LocalSpeechModel) RequiredFields() []string {
	return []string{"id", "name", "engine", "languages", "language_count", "quality_rating", "license", "license_url", "disk_size_bytes", "vram_estimate_bytes", "ram_estimate_bytes", "gpu_supported", "state", "active"}
}

// LocalSpeechRuntime mirrors the LocalSpeechRuntime schema shape.
type LocalSpeechRuntime struct {
	Running              bool    `json:"running"`
	State                string  `json:"state"`
	ActiveModel          string  `json:"active_model,omitempty"`
	Engine               string  `json:"engine,omitempty"`
	RequestedDevice      string  `json:"requested_device"`
	EffectiveDevice      string  `json:"effective_device,omitempty"`
	FallbackReason       string  `json:"fallback_reason,omitempty"`
	FallbackDetail       string  `json:"fallback_detail,omitempty"`
	VramUsedBytes        uint64  `json:"vram_used_bytes"`
	RamUsedBytes         uint64  `json:"ram_used_bytes"`
	KeepLoadedSeconds    int64   `json:"keep_loaded_seconds"`
	IdleRemainingSeconds *uint64 `json:"idle_remaining_seconds,omitempty"`
	ActiveSessions       uint64  `json:"active_sessions"`
}

// FixedFields lists the keys whose value the schema fixes for a LocalSpeechRuntime.
func (LocalSpeechRuntime) FixedFields() map[string]string { return nil }

// RequiredFields lists the keys a LocalSpeechRuntime must carry.
func (LocalSpeechRuntime) RequiredFields() []string {
	return []string{"running", "state", "requested_device", "vram_used_bytes", "ram_used_bytes", "keep_loaded_seconds", "active_sessions"}
}

// LocalSpeechUnavailableReason mirrors the LocalSpeechUnavailableReason schema shape.
type LocalSpeechUnavailableReason struct {
	Code   string `json:"code"`
	Detail string `json:"detail,omitempty"`
}

// FixedFields lists the keys whose value the schema fixes for a LocalSpeechUnavailableReason.
func (LocalSpeechUnavailableReason) FixedFields() map[string]string { return nil }

// RequiredFields lists the keys a LocalSpeechUnavailableReason must carry.
func (LocalSpeechUnavailableReason) RequiredFields() []string { return []string{"code"} }

// LocalSpeechSnapshot mirrors the LocalSpeechSnapshot schema shape.
type LocalSpeechSnapshot struct {
	Available   bool                          `json:"available"`
	Reason      *LocalSpeechUnavailableReason `json:"reason,omitempty"`
	ObservedAt  string                        `json:"observed_at"`
	ToolVersion string                        `json:"tool_version,omitempty"`
	Config      *LocalSpeechConfig            `json:"config,omitempty"`
	Runtime     *LocalSpeechRuntime           `json:"runtime,omitempty"`
	Models      []LocalSpeechModel            `json:"models"`
}

// FixedFields lists the keys whose value the schema fixes for a LocalSpeechSnapshot.
func (LocalSpeechSnapshot) FixedFields() map[string]string { return nil }

// RequiredFields lists the keys a LocalSpeechSnapshot must carry.
func (LocalSpeechSnapshot) RequiredFields() []string {
	return []string{"available", "observed_at", "models"}
}

// LocalSpeechActionRefusal mirrors the LocalSpeechActionRefusal schema shape.
type LocalSpeechActionRefusal struct {
	Code   string `json:"code"`
	Detail string `json:"detail,omitempty"`
}

// FixedFields lists the keys whose value the schema fixes for a LocalSpeechActionRefusal.
func (LocalSpeechActionRefusal) FixedFields() map[string]string { return nil }

// RequiredFields lists the keys a LocalSpeechActionRefusal must carry.
func (LocalSpeechActionRefusal) RequiredFields() []string { return []string{"code"} }

// LocalAsrTranscribeSegment mirrors the LocalAsrTranscribeSegment schema shape.
type LocalAsrTranscribeSegment struct {
	Start float64 `json:"start"`
	End   float64 `json:"end"`
	Text  string  `json:"text"`
}

// FixedFields lists the keys whose value the schema fixes for a LocalAsrTranscribeSegment.
func (LocalAsrTranscribeSegment) FixedFields() map[string]string { return nil }

// RequiredFields lists the keys a LocalAsrTranscribeSegment must carry.
func (LocalAsrTranscribeSegment) RequiredFields() []string { return []string{"start", "end", "text"} }

// RunnerLocalSpeech mirrors the RunnerLocalSpeech schema shape.
type RunnerLocalSpeech struct {
	Type            string              `json:"type"`
	ProtocolVersion string              `json:"protocol_version"`
	RunnerID        string              `json:"runner_id"`
	SentAt          string              `json:"sent_at"`
	Revision        uint64              `json:"revision"`
	LocalSpeech     LocalSpeechSnapshot `json:"local_speech"`
}

// FixedFields lists the keys whose value the schema fixes for a RunnerLocalSpeech.
func (RunnerLocalSpeech) FixedFields() map[string]string {
	return map[string]string{"type": "runner.local_speech", "protocol_version": "2"}
}

// RequiredFields lists the keys a RunnerLocalSpeech must carry.
func (RunnerLocalSpeech) RequiredFields() []string {
	return []string{"type", "protocol_version", "runner_id", "sent_at", "revision", "local_speech"}
}

// CapabilityLocalSpeechActionExecute mirrors the CapabilityLocalSpeechActionExecute schema shape.
type CapabilityLocalSpeechActionExecute struct {
	ProtocolVersion   string `json:"protocol_version"`
	CommandID         string `json:"command_id"`
	RunnerID          string `json:"runner_id"`
	TenantID          string `json:"tenant_id"`
	OwnerActorID      string `json:"owner_actor_id"`
	ConnectionEpoch   uint64 `json:"connection_epoch"`
	ExpiresAt         string `json:"expires_at"`
	Type              string `json:"type"`
	Kind              string `json:"kind"`
	Action            string `json:"action"`
	ModelID           string `json:"model_id,omitempty"`
	UseGpu            *bool  `json:"use_gpu,omitempty"`
	KeepLoadedSeconds *int64 `json:"keep_loaded_seconds,omitempty"`
	Language          string `json:"language,omitempty"`
	IncludeGpuEngine  *bool  `json:"include_gpu_engine,omitempty"`
}

// FixedFields lists the keys whose value the schema fixes for a CapabilityLocalSpeechActionExecute.
func (CapabilityLocalSpeechActionExecute) FixedFields() map[string]string {
	return map[string]string{"protocol_version": "2", "type": "execute", "kind": "local_speech_action"}
}

// RequiredFields lists the keys a CapabilityLocalSpeechActionExecute must carry.
func (CapabilityLocalSpeechActionExecute) RequiredFields() []string {
	return []string{"protocol_version", "command_id", "runner_id", "tenant_id", "owner_actor_id", "connection_epoch", "expires_at", "type", "kind", "action"}
}

// CapabilityLocalSpeechActionAccepted mirrors the CapabilityLocalSpeechActionAccepted schema shape.
type CapabilityLocalSpeechActionAccepted struct {
	ProtocolVersion string `json:"protocol_version"`
	CommandID       string `json:"command_id"`
	RunnerID        string `json:"runner_id"`
	TenantID        string `json:"tenant_id"`
	OwnerActorID    string `json:"owner_actor_id"`
	ConnectionEpoch uint64 `json:"connection_epoch"`
	ExpiresAt       string `json:"expires_at"`
	Type            string `json:"type"`
	Kind            string `json:"kind"`
	Action          string `json:"action"`
	ModelID         string `json:"model_id,omitempty"`
	Outcome         string `json:"outcome"`
}

// FixedFields lists the keys whose value the schema fixes for a CapabilityLocalSpeechActionAccepted.
func (CapabilityLocalSpeechActionAccepted) FixedFields() map[string]string {
	return map[string]string{"protocol_version": "2", "type": "executed", "kind": "local_speech_action", "outcome": "accepted"}
}

// RequiredFields lists the keys a CapabilityLocalSpeechActionAccepted must carry.
func (CapabilityLocalSpeechActionAccepted) RequiredFields() []string {
	return []string{"protocol_version", "command_id", "runner_id", "tenant_id", "owner_actor_id", "connection_epoch", "expires_at", "type", "kind", "action", "outcome"}
}

// CapabilityLocalSpeechActionRefused mirrors the CapabilityLocalSpeechActionRefused schema shape.
type CapabilityLocalSpeechActionRefused struct {
	ProtocolVersion string                   `json:"protocol_version"`
	CommandID       string                   `json:"command_id"`
	RunnerID        string                   `json:"runner_id"`
	TenantID        string                   `json:"tenant_id"`
	OwnerActorID    string                   `json:"owner_actor_id"`
	ConnectionEpoch uint64                   `json:"connection_epoch"`
	ExpiresAt       string                   `json:"expires_at"`
	Type            string                   `json:"type"`
	Kind            string                   `json:"kind"`
	Action          string                   `json:"action"`
	ModelID         string                   `json:"model_id,omitempty"`
	Refusal         LocalSpeechActionRefusal `json:"refusal"`
	Outcome         string                   `json:"outcome"`
}

// FixedFields lists the keys whose value the schema fixes for a CapabilityLocalSpeechActionRefused.
func (CapabilityLocalSpeechActionRefused) FixedFields() map[string]string {
	return map[string]string{"protocol_version": "2", "type": "executed", "kind": "local_speech_action", "outcome": "refused"}
}

// RequiredFields lists the keys a CapabilityLocalSpeechActionRefused must carry.
func (CapabilityLocalSpeechActionRefused) RequiredFields() []string {
	return []string{"protocol_version", "command_id", "runner_id", "tenant_id", "owner_actor_id", "connection_epoch", "expires_at", "type", "kind", "action", "refusal", "outcome"}
}

// CapabilityLocalAsrTranscribeExecute mirrors the CapabilityLocalAsrTranscribeExecute schema shape.
type CapabilityLocalAsrTranscribeExecute struct {
	ProtocolVersion   string `json:"protocol_version"`
	CommandID         string `json:"command_id"`
	RunnerID          string `json:"runner_id"`
	TenantID          string `json:"tenant_id"`
	OwnerActorID      string `json:"owner_actor_id"`
	ConnectionEpoch   uint64 `json:"connection_epoch"`
	ExpiresAt         string `json:"expires_at"`
	Type              string `json:"type"`
	Kind              string `json:"kind"`
	ModelID           string `json:"model_id,omitempty"`
	Language          string `json:"language,omitempty"`
	UseGpu            *bool  `json:"use_gpu,omitempty"`
	KeepLoadedSeconds *int64 `json:"keep_loaded_seconds,omitempty"`
	AudioWavBase64    string `json:"audio_wav_base64"`
}

// FixedFields lists the keys whose value the schema fixes for a CapabilityLocalAsrTranscribeExecute.
func (CapabilityLocalAsrTranscribeExecute) FixedFields() map[string]string {
	return map[string]string{"protocol_version": "2", "type": "execute", "kind": "local_asr_transcribe"}
}

// RequiredFields lists the keys a CapabilityLocalAsrTranscribeExecute must carry.
func (CapabilityLocalAsrTranscribeExecute) RequiredFields() []string {
	return []string{"protocol_version", "command_id", "runner_id", "tenant_id", "owner_actor_id", "connection_epoch", "expires_at", "type", "kind", "audio_wav_base64"}
}

// CapabilityLocalAsrTranscribeSucceeded mirrors the CapabilityLocalAsrTranscribeSucceeded schema shape.
type CapabilityLocalAsrTranscribeSucceeded struct {
	ProtocolVersion string                      `json:"protocol_version"`
	CommandID       string                      `json:"command_id"`
	RunnerID        string                      `json:"runner_id"`
	TenantID        string                      `json:"tenant_id"`
	OwnerActorID    string                      `json:"owner_actor_id"`
	ConnectionEpoch uint64                      `json:"connection_epoch"`
	ExpiresAt       string                      `json:"expires_at"`
	Type            string                      `json:"type"`
	Kind            string                      `json:"kind"`
	Outcome         string                      `json:"outcome"`
	Text            string                      `json:"text"`
	Language        string                      `json:"language,omitempty"`
	Duration        *float64                    `json:"duration,omitempty"`
	Model           string                      `json:"model"`
	RequestedDevice string                      `json:"requested_device"`
	EffectiveDevice string                      `json:"effective_device,omitempty"`
	FallbackReason  string                      `json:"fallback_reason,omitempty"`
	Segments        []LocalAsrTranscribeSegment `json:"segments,omitempty"`
}

// FixedFields lists the keys whose value the schema fixes for a CapabilityLocalAsrTranscribeSucceeded.
func (CapabilityLocalAsrTranscribeSucceeded) FixedFields() map[string]string {
	return map[string]string{"protocol_version": "2", "type": "executed", "kind": "local_asr_transcribe", "outcome": "succeeded"}
}

// RequiredFields lists the keys a CapabilityLocalAsrTranscribeSucceeded must carry.
func (CapabilityLocalAsrTranscribeSucceeded) RequiredFields() []string {
	return []string{"protocol_version", "command_id", "runner_id", "tenant_id", "owner_actor_id", "connection_epoch", "expires_at", "type", "kind", "outcome", "text", "model", "requested_device"}
}

// CapabilityLocalAsrTranscribeFailed mirrors the CapabilityLocalAsrTranscribeFailed schema shape.
type CapabilityLocalAsrTranscribeFailed struct {
	ProtocolVersion string `json:"protocol_version"`
	CommandID       string `json:"command_id"`
	RunnerID        string `json:"runner_id"`
	TenantID        string `json:"tenant_id"`
	OwnerActorID    string `json:"owner_actor_id"`
	ConnectionEpoch uint64 `json:"connection_epoch"`
	ExpiresAt       string `json:"expires_at"`
	Type            string `json:"type"`
	Kind            string `json:"kind"`
	Outcome         string `json:"outcome"`
	ErrorCode       string `json:"error_code"`
	ErrorMessage    string `json:"error_message,omitempty"`
	Retryable       *bool  `json:"retryable,omitempty"`
}

// FixedFields lists the keys whose value the schema fixes for a CapabilityLocalAsrTranscribeFailed.
func (CapabilityLocalAsrTranscribeFailed) FixedFields() map[string]string {
	return map[string]string{"protocol_version": "2", "type": "executed", "kind": "local_asr_transcribe", "outcome": "failed"}
}

// RequiredFields lists the keys a CapabilityLocalAsrTranscribeFailed must carry.
func (CapabilityLocalAsrTranscribeFailed) RequiredFields() []string {
	return []string{"protocol_version", "command_id", "runner_id", "tenant_id", "owner_actor_id", "connection_epoch", "expires_at", "type", "kind", "outcome", "error_code"}
}

// LocalTtsVoice mirrors the LocalTtsVoice schema shape.
type LocalTtsVoice struct {
	ID       string `json:"id"`
	Name     string `json:"name"`
	Language string `json:"language,omitempty"`
	Gender   string `json:"gender,omitempty"`
	IsClone  *bool  `json:"is_clone,omitempty"`
}

// FixedFields lists the keys whose value the schema fixes for a LocalTtsVoice.
func (LocalTtsVoice) FixedFields() map[string]string { return nil }

// RequiredFields lists the keys a LocalTtsVoice must carry.
func (LocalTtsVoice) RequiredFields() []string { return []string{"id", "name"} }

// LocalTtsConfig mirrors the LocalTtsConfig schema shape.
type LocalTtsConfig struct {
	ModelID           string  `json:"model_id,omitempty"`
	Voice             string  `json:"voice,omitempty"`
	Speed             float64 `json:"speed"`
	ResponseFormat    string  `json:"response_format"`
	UseGpu            bool    `json:"use_gpu"`
	KeepLoadedSeconds int64   `json:"keep_loaded_seconds"`
	Language          string  `json:"language"`
}

// FixedFields lists the keys whose value the schema fixes for a LocalTtsConfig.
func (LocalTtsConfig) FixedFields() map[string]string { return nil }

// RequiredFields lists the keys a LocalTtsConfig must carry.
func (LocalTtsConfig) RequiredFields() []string {
	return []string{"speed", "response_format", "use_gpu", "keep_loaded_seconds", "language"}
}

// LocalTtsModel mirrors the LocalTtsModel schema shape.
type LocalTtsModel struct {
	ID                string                       `json:"id"`
	Name              string                       `json:"name"`
	Engine            string                       `json:"engine"`
	Languages         []string                     `json:"languages"`
	LanguageCount     uint64                       `json:"language_count"`
	License           string                       `json:"license"`
	LicenseURL        string                       `json:"license_url"`
	CommercialNotice  string                       `json:"commercial_notice,omitempty"`
	OptInOnly         *bool                        `json:"opt_in_only,omitempty"`
	DiskSizeBytes     uint64                       `json:"disk_size_bytes"`
	VramEstimateBytes uint64                       `json:"vram_estimate_bytes"`
	RamEstimateBytes  uint64                       `json:"ram_estimate_bytes"`
	GpuSupported      bool                         `json:"gpu_supported"`
	Streaming         *bool                        `json:"streaming,omitempty"`
	SampleRate        *uint64                      `json:"sample_rate,omitempty"`
	SupportsClone     *bool                        `json:"supports_clone,omitempty"`
	DefaultVoice      string                       `json:"default_voice,omitempty"`
	VoiceCount        *uint64                      `json:"voice_count,omitempty"`
	Voices            []LocalTtsVoice              `json:"voices,omitempty"`
	State             string                       `json:"state"`
	Active            bool                         `json:"active"`
	Download          *LocalSpeechDownloadProgress `json:"download,omitempty"`
	Error             *LocalSpeechError            `json:"error,omitempty"`
}

// FixedFields lists the keys whose value the schema fixes for a LocalTtsModel.
func (LocalTtsModel) FixedFields() map[string]string { return nil }

// RequiredFields lists the keys a LocalTtsModel must carry.
func (LocalTtsModel) RequiredFields() []string {
	return []string{"id", "name", "engine", "languages", "language_count", "license", "license_url", "disk_size_bytes", "vram_estimate_bytes", "ram_estimate_bytes", "gpu_supported", "state", "active"}
}

// LocalTtsRuntime mirrors the LocalTtsRuntime schema shape.
type LocalTtsRuntime struct {
	Running              bool    `json:"running"`
	State                string  `json:"state"`
	ActiveModel          string  `json:"active_model,omitempty"`
	DefaultVoice         string  `json:"default_voice,omitempty"`
	Engine               string  `json:"engine,omitempty"`
	RequestedDevice      string  `json:"requested_device"`
	EffectiveDevice      string  `json:"effective_device,omitempty"`
	FallbackReason       string  `json:"fallback_reason,omitempty"`
	FallbackDetail       string  `json:"fallback_detail,omitempty"`
	VramUsedBytes        uint64  `json:"vram_used_bytes"`
	RamUsedBytes         uint64  `json:"ram_used_bytes"`
	KeepLoadedSeconds    int64   `json:"keep_loaded_seconds"`
	IdleRemainingSeconds *uint64 `json:"idle_remaining_seconds,omitempty"`
	ActiveSessions       uint64  `json:"active_sessions"`
}

// FixedFields lists the keys whose value the schema fixes for a LocalTtsRuntime.
func (LocalTtsRuntime) FixedFields() map[string]string { return nil }

// RequiredFields lists the keys a LocalTtsRuntime must carry.
func (LocalTtsRuntime) RequiredFields() []string {
	return []string{"running", "state", "requested_device", "vram_used_bytes", "ram_used_bytes", "keep_loaded_seconds", "active_sessions"}
}

// LocalTtsUnavailableReason mirrors the LocalTtsUnavailableReason schema shape.
type LocalTtsUnavailableReason struct {
	Code   string `json:"code"`
	Detail string `json:"detail,omitempty"`
}

// FixedFields lists the keys whose value the schema fixes for a LocalTtsUnavailableReason.
func (LocalTtsUnavailableReason) FixedFields() map[string]string { return nil }

// RequiredFields lists the keys a LocalTtsUnavailableReason must carry.
func (LocalTtsUnavailableReason) RequiredFields() []string { return []string{"code"} }

// LocalTtsSnapshot mirrors the LocalTtsSnapshot schema shape.
type LocalTtsSnapshot struct {
	Available   bool                       `json:"available"`
	Reason      *LocalTtsUnavailableReason `json:"reason,omitempty"`
	ObservedAt  string                     `json:"observed_at"`
	ToolVersion string                     `json:"tool_version,omitempty"`
	Config      *LocalTtsConfig            `json:"config,omitempty"`
	Runtime     *LocalTtsRuntime           `json:"runtime,omitempty"`
	Models      []LocalTtsModel            `json:"models"`
}

// FixedFields lists the keys whose value the schema fixes for a LocalTtsSnapshot.
func (LocalTtsSnapshot) FixedFields() map[string]string { return nil }

// RequiredFields lists the keys a LocalTtsSnapshot must carry.
func (LocalTtsSnapshot) RequiredFields() []string {
	return []string{"available", "observed_at", "models"}
}

// LocalTtsActionRefusal mirrors the LocalTtsActionRefusal schema shape.
type LocalTtsActionRefusal struct {
	Code   string `json:"code"`
	Detail string `json:"detail,omitempty"`
}

// FixedFields lists the keys whose value the schema fixes for a LocalTtsActionRefusal.
func (LocalTtsActionRefusal) FixedFields() map[string]string { return nil }

// RequiredFields lists the keys a LocalTtsActionRefusal must carry.
func (LocalTtsActionRefusal) RequiredFields() []string { return []string{"code"} }

// RunnerLocalTts mirrors the RunnerLocalTts schema shape.
type RunnerLocalTts struct {
	Type            string           `json:"type"`
	ProtocolVersion string           `json:"protocol_version"`
	RunnerID        string           `json:"runner_id"`
	SentAt          string           `json:"sent_at"`
	Revision        uint64           `json:"revision"`
	LocalTts        LocalTtsSnapshot `json:"local_tts"`
}

// FixedFields lists the keys whose value the schema fixes for a RunnerLocalTts.
func (RunnerLocalTts) FixedFields() map[string]string {
	return map[string]string{"type": "runner.local_tts", "protocol_version": "2"}
}

// RequiredFields lists the keys a RunnerLocalTts must carry.
func (RunnerLocalTts) RequiredFields() []string {
	return []string{"type", "protocol_version", "runner_id", "sent_at", "revision", "local_tts"}
}

// CapabilityLocalTtsActionExecute mirrors the CapabilityLocalTtsActionExecute schema shape.
type CapabilityLocalTtsActionExecute struct {
	ProtocolVersion   string   `json:"protocol_version"`
	CommandID         string   `json:"command_id"`
	RunnerID          string   `json:"runner_id"`
	TenantID          string   `json:"tenant_id"`
	OwnerActorID      string   `json:"owner_actor_id"`
	ConnectionEpoch   uint64   `json:"connection_epoch"`
	ExpiresAt         string   `json:"expires_at"`
	Type              string   `json:"type"`
	Kind              string   `json:"kind"`
	Action            string   `json:"action"`
	ModelID           string   `json:"model_id,omitempty"`
	Voice             string   `json:"voice,omitempty"`
	Speed             *float64 `json:"speed,omitempty"`
	ResponseFormat    string   `json:"response_format,omitempty"`
	UseGpu            *bool    `json:"use_gpu,omitempty"`
	KeepLoadedSeconds *int64   `json:"keep_loaded_seconds,omitempty"`
	Language          string   `json:"language,omitempty"`
	IncludeGpuEngine  *bool    `json:"include_gpu_engine,omitempty"`
}

// FixedFields lists the keys whose value the schema fixes for a CapabilityLocalTtsActionExecute.
func (CapabilityLocalTtsActionExecute) FixedFields() map[string]string {
	return map[string]string{"protocol_version": "2", "type": "execute", "kind": "local_tts_action"}
}

// RequiredFields lists the keys a CapabilityLocalTtsActionExecute must carry.
func (CapabilityLocalTtsActionExecute) RequiredFields() []string {
	return []string{"protocol_version", "command_id", "runner_id", "tenant_id", "owner_actor_id", "connection_epoch", "expires_at", "type", "kind", "action"}
}

// CapabilityLocalTtsActionAccepted mirrors the CapabilityLocalTtsActionAccepted schema shape.
type CapabilityLocalTtsActionAccepted struct {
	ProtocolVersion string `json:"protocol_version"`
	CommandID       string `json:"command_id"`
	RunnerID        string `json:"runner_id"`
	TenantID        string `json:"tenant_id"`
	OwnerActorID    string `json:"owner_actor_id"`
	ConnectionEpoch uint64 `json:"connection_epoch"`
	ExpiresAt       string `json:"expires_at"`
	Type            string `json:"type"`
	Kind            string `json:"kind"`
	Action          string `json:"action"`
	ModelID         string `json:"model_id,omitempty"`
	Outcome         string `json:"outcome"`
}

// FixedFields lists the keys whose value the schema fixes for a CapabilityLocalTtsActionAccepted.
func (CapabilityLocalTtsActionAccepted) FixedFields() map[string]string {
	return map[string]string{"protocol_version": "2", "type": "executed", "kind": "local_tts_action", "outcome": "accepted"}
}

// RequiredFields lists the keys a CapabilityLocalTtsActionAccepted must carry.
func (CapabilityLocalTtsActionAccepted) RequiredFields() []string {
	return []string{"protocol_version", "command_id", "runner_id", "tenant_id", "owner_actor_id", "connection_epoch", "expires_at", "type", "kind", "action", "outcome"}
}

// CapabilityLocalTtsActionRefused mirrors the CapabilityLocalTtsActionRefused schema shape.
type CapabilityLocalTtsActionRefused struct {
	ProtocolVersion string                `json:"protocol_version"`
	CommandID       string                `json:"command_id"`
	RunnerID        string                `json:"runner_id"`
	TenantID        string                `json:"tenant_id"`
	OwnerActorID    string                `json:"owner_actor_id"`
	ConnectionEpoch uint64                `json:"connection_epoch"`
	ExpiresAt       string                `json:"expires_at"`
	Type            string                `json:"type"`
	Kind            string                `json:"kind"`
	Action          string                `json:"action"`
	ModelID         string                `json:"model_id,omitempty"`
	Refusal         LocalTtsActionRefusal `json:"refusal"`
	Outcome         string                `json:"outcome"`
}

// FixedFields lists the keys whose value the schema fixes for a CapabilityLocalTtsActionRefused.
func (CapabilityLocalTtsActionRefused) FixedFields() map[string]string {
	return map[string]string{"protocol_version": "2", "type": "executed", "kind": "local_tts_action", "outcome": "refused"}
}

// RequiredFields lists the keys a CapabilityLocalTtsActionRefused must carry.
func (CapabilityLocalTtsActionRefused) RequiredFields() []string {
	return []string{"protocol_version", "command_id", "runner_id", "tenant_id", "owner_actor_id", "connection_epoch", "expires_at", "type", "kind", "action", "refusal", "outcome"}
}

// CapabilityLocalTtsSynthesizeExecute mirrors the CapabilityLocalTtsSynthesizeExecute schema shape.
type CapabilityLocalTtsSynthesizeExecute struct {
	ProtocolVersion   string   `json:"protocol_version"`
	CommandID         string   `json:"command_id"`
	RunnerID          string   `json:"runner_id"`
	TenantID          string   `json:"tenant_id"`
	OwnerActorID      string   `json:"owner_actor_id"`
	ConnectionEpoch   uint64   `json:"connection_epoch"`
	ExpiresAt         string   `json:"expires_at"`
	Type              string   `json:"type"`
	Kind              string   `json:"kind"`
	Input             string   `json:"input"`
	ModelID           string   `json:"model_id,omitempty"`
	Voice             string   `json:"voice,omitempty"`
	Speed             *float64 `json:"speed,omitempty"`
	ResponseFormat    string   `json:"response_format,omitempty"`
	UseGpu            *bool    `json:"use_gpu,omitempty"`
	KeepLoadedSeconds *int64   `json:"keep_loaded_seconds,omitempty"`
	Instructions      string   `json:"instructions,omitempty"`
	ContextID         string   `json:"context_id,omitempty"`
}

// FixedFields lists the keys whose value the schema fixes for a CapabilityLocalTtsSynthesizeExecute.
func (CapabilityLocalTtsSynthesizeExecute) FixedFields() map[string]string {
	return map[string]string{"protocol_version": "2", "type": "execute", "kind": "local_tts_synthesize"}
}

// RequiredFields lists the keys a CapabilityLocalTtsSynthesizeExecute must carry.
func (CapabilityLocalTtsSynthesizeExecute) RequiredFields() []string {
	return []string{"protocol_version", "command_id", "runner_id", "tenant_id", "owner_actor_id", "connection_epoch", "expires_at", "type", "kind", "input"}
}

// CapabilityLocalTtsSynthesizeSucceeded mirrors the CapabilityLocalTtsSynthesizeSucceeded schema shape.
type CapabilityLocalTtsSynthesizeSucceeded struct {
	ProtocolVersion string  `json:"protocol_version"`
	CommandID       string  `json:"command_id"`
	RunnerID        string  `json:"runner_id"`
	TenantID        string  `json:"tenant_id"`
	OwnerActorID    string  `json:"owner_actor_id"`
	ConnectionEpoch uint64  `json:"connection_epoch"`
	ExpiresAt       string  `json:"expires_at"`
	Type            string  `json:"type"`
	Kind            string  `json:"kind"`
	Outcome         string  `json:"outcome"`
	AudioWavBase64  string  `json:"audio_wav_base64"`
	ContentType     string  `json:"content_type"`
	SampleRate      uint64  `json:"sample_rate"`
	DurationSeconds float64 `json:"duration_seconds"`
	Model           string  `json:"model"`
	Voice           string  `json:"voice"`
	RequestedDevice string  `json:"requested_device"`
	EffectiveDevice string  `json:"effective_device,omitempty"`
	FallbackReason  string  `json:"fallback_reason,omitempty"`
}

// FixedFields lists the keys whose value the schema fixes for a CapabilityLocalTtsSynthesizeSucceeded.
func (CapabilityLocalTtsSynthesizeSucceeded) FixedFields() map[string]string {
	return map[string]string{"protocol_version": "2", "type": "executed", "kind": "local_tts_synthesize", "outcome": "succeeded"}
}

// RequiredFields lists the keys a CapabilityLocalTtsSynthesizeSucceeded must carry.
func (CapabilityLocalTtsSynthesizeSucceeded) RequiredFields() []string {
	return []string{"protocol_version", "command_id", "runner_id", "tenant_id", "owner_actor_id", "connection_epoch", "expires_at", "type", "kind", "outcome", "audio_wav_base64", "content_type", "sample_rate", "duration_seconds", "model", "voice", "requested_device"}
}

// CapabilityLocalTtsSynthesizeFailed mirrors the CapabilityLocalTtsSynthesizeFailed schema shape.
type CapabilityLocalTtsSynthesizeFailed struct {
	ProtocolVersion string `json:"protocol_version"`
	CommandID       string `json:"command_id"`
	RunnerID        string `json:"runner_id"`
	TenantID        string `json:"tenant_id"`
	OwnerActorID    string `json:"owner_actor_id"`
	ConnectionEpoch uint64 `json:"connection_epoch"`
	ExpiresAt       string `json:"expires_at"`
	Type            string `json:"type"`
	Kind            string `json:"kind"`
	Outcome         string `json:"outcome"`
	ErrorCode       string `json:"error_code"`
	ErrorMessage    string `json:"error_message,omitempty"`
	Retryable       *bool  `json:"retryable,omitempty"`
}

// FixedFields lists the keys whose value the schema fixes for a CapabilityLocalTtsSynthesizeFailed.
func (CapabilityLocalTtsSynthesizeFailed) FixedFields() map[string]string {
	return map[string]string{"protocol_version": "2", "type": "executed", "kind": "local_tts_synthesize", "outcome": "failed"}
}

// RequiredFields lists the keys a CapabilityLocalTtsSynthesizeFailed must carry.
func (CapabilityLocalTtsSynthesizeFailed) RequiredFields() []string {
	return []string{"protocol_version", "command_id", "runner_id", "tenant_id", "owner_actor_id", "connection_epoch", "expires_at", "type", "kind", "outcome", "error_code"}
}

// CapabilityLocalTtsStreamExecute mirrors the CapabilityLocalTtsStreamExecute schema shape.
type CapabilityLocalTtsStreamExecute struct {
	ProtocolVersion   string   `json:"protocol_version"`
	CommandID         string   `json:"command_id"`
	RunnerID          string   `json:"runner_id"`
	TenantID          string   `json:"tenant_id"`
	OwnerActorID      string   `json:"owner_actor_id"`
	ConnectionEpoch   uint64   `json:"connection_epoch"`
	ExpiresAt         string   `json:"expires_at"`
	Type              string   `json:"type"`
	Kind              string   `json:"kind"`
	Input             string   `json:"input"`
	ModelID           string   `json:"model_id,omitempty"`
	Voice             string   `json:"voice,omitempty"`
	Speed             *float64 `json:"speed,omitempty"`
	UseGpu            *bool    `json:"use_gpu,omitempty"`
	KeepLoadedSeconds *int64   `json:"keep_loaded_seconds,omitempty"`
	Instructions      string   `json:"instructions,omitempty"`
	ContextID         string   `json:"context_id,omitempty"`
}

// FixedFields lists the keys whose value the schema fixes for a CapabilityLocalTtsStreamExecute.
func (CapabilityLocalTtsStreamExecute) FixedFields() map[string]string {
	return map[string]string{"protocol_version": "2", "type": "execute", "kind": "local_tts_stream"}
}

// RequiredFields lists the keys a CapabilityLocalTtsStreamExecute must carry.
func (CapabilityLocalTtsStreamExecute) RequiredFields() []string {
	return []string{"protocol_version", "command_id", "runner_id", "tenant_id", "owner_actor_id", "connection_epoch", "expires_at", "type", "kind", "input"}
}

// CapabilityLocalTtsStreamChunk mirrors the CapabilityLocalTtsStreamChunk schema shape.
type CapabilityLocalTtsStreamChunk struct {
	ProtocolVersion string `json:"protocol_version"`
	CommandID       string `json:"command_id"`
	RunnerID        string `json:"runner_id"`
	TenantID        string `json:"tenant_id"`
	OwnerActorID    string `json:"owner_actor_id"`
	ConnectionEpoch uint64 `json:"connection_epoch"`
	ExpiresAt       string `json:"expires_at"`
	Type            string `json:"type"`
	Seq             uint64 `json:"seq"`
	SampleRate      uint64 `json:"sample_rate"`
	PcmBase64       string `json:"pcm_base64"`
	Model           string `json:"model,omitempty"`
	Voice           string `json:"voice,omitempty"`
	RequestedDevice string `json:"requested_device,omitempty"`
	EffectiveDevice string `json:"effective_device,omitempty"`
	FallbackReason  string `json:"fallback_reason,omitempty"`
}

// FixedFields lists the keys whose value the schema fixes for a CapabilityLocalTtsStreamChunk.
func (CapabilityLocalTtsStreamChunk) FixedFields() map[string]string {
	return map[string]string{"protocol_version": "2", "type": "local_tts.stream_chunk"}
}

// RequiredFields lists the keys a CapabilityLocalTtsStreamChunk must carry.
func (CapabilityLocalTtsStreamChunk) RequiredFields() []string {
	return []string{"protocol_version", "command_id", "runner_id", "tenant_id", "owner_actor_id", "connection_epoch", "expires_at", "type", "seq", "sample_rate", "pcm_base64"}
}

// CapabilityLocalTtsStreamSucceeded mirrors the CapabilityLocalTtsStreamSucceeded schema shape.
type CapabilityLocalTtsStreamSucceeded struct {
	ProtocolVersion string  `json:"protocol_version"`
	CommandID       string  `json:"command_id"`
	RunnerID        string  `json:"runner_id"`
	TenantID        string  `json:"tenant_id"`
	OwnerActorID    string  `json:"owner_actor_id"`
	ConnectionEpoch uint64  `json:"connection_epoch"`
	ExpiresAt       string  `json:"expires_at"`
	Type            string  `json:"type"`
	Kind            string  `json:"kind"`
	Outcome         string  `json:"outcome"`
	SampleRate      uint64  `json:"sample_rate"`
	TotalBytes      uint64  `json:"total_bytes"`
	ChunkCount      uint64  `json:"chunk_count"`
	DurationSeconds float64 `json:"duration_seconds"`
	Model           string  `json:"model"`
	Voice           string  `json:"voice"`
	RequestedDevice string  `json:"requested_device"`
	EffectiveDevice string  `json:"effective_device,omitempty"`
	FallbackReason  string  `json:"fallback_reason,omitempty"`
}

// FixedFields lists the keys whose value the schema fixes for a CapabilityLocalTtsStreamSucceeded.
func (CapabilityLocalTtsStreamSucceeded) FixedFields() map[string]string {
	return map[string]string{"protocol_version": "2", "type": "executed", "kind": "local_tts_stream", "outcome": "succeeded"}
}

// RequiredFields lists the keys a CapabilityLocalTtsStreamSucceeded must carry.
func (CapabilityLocalTtsStreamSucceeded) RequiredFields() []string {
	return []string{"protocol_version", "command_id", "runner_id", "tenant_id", "owner_actor_id", "connection_epoch", "expires_at", "type", "kind", "outcome", "sample_rate", "total_bytes", "chunk_count", "duration_seconds", "model", "voice", "requested_device"}
}

// CapabilityLocalTtsStreamFailed mirrors the CapabilityLocalTtsStreamFailed schema shape.
type CapabilityLocalTtsStreamFailed struct {
	ProtocolVersion string `json:"protocol_version"`
	CommandID       string `json:"command_id"`
	RunnerID        string `json:"runner_id"`
	TenantID        string `json:"tenant_id"`
	OwnerActorID    string `json:"owner_actor_id"`
	ConnectionEpoch uint64 `json:"connection_epoch"`
	ExpiresAt       string `json:"expires_at"`
	Type            string `json:"type"`
	Kind            string `json:"kind"`
	Outcome         string `json:"outcome"`
	ErrorCode       string `json:"error_code"`
	ErrorMessage    string `json:"error_message,omitempty"`
	Retryable       *bool  `json:"retryable,omitempty"`
}

// FixedFields lists the keys whose value the schema fixes for a CapabilityLocalTtsStreamFailed.
func (CapabilityLocalTtsStreamFailed) FixedFields() map[string]string {
	return map[string]string{"protocol_version": "2", "type": "executed", "kind": "local_tts_stream", "outcome": "failed"}
}

// RequiredFields lists the keys a CapabilityLocalTtsStreamFailed must carry.
func (CapabilityLocalTtsStreamFailed) RequiredFields() []string {
	return []string{"protocol_version", "command_id", "runner_id", "tenant_id", "owner_actor_id", "connection_epoch", "expires_at", "type", "kind", "outcome", "error_code"}
}

// RunnerHelloDaemonIdentity mirrors the RunnerHelloDaemonIdentity schema shape.
type RunnerHelloDaemonIdentity struct {
	DaemonID        string `json:"daemon_id"`
	PublicKey       string `json:"public_key"`
	IdentityVersion uint64 `json:"identity_version"`
	Proof           string `json:"proof"`
}

// FixedFields lists the keys whose value the schema fixes for a RunnerHelloDaemonIdentity.
func (RunnerHelloDaemonIdentity) FixedFields() map[string]string { return nil }

// RequiredFields lists the keys a RunnerHelloDaemonIdentity must carry.
func (RunnerHelloDaemonIdentity) RequiredFields() []string {
	return []string{"daemon_id", "public_key", "identity_version", "proof"}
}

// RunnerHello mirrors the RunnerHello schema shape.
type RunnerHello struct {
	Type                 string                           `json:"type"`
	ProtocolVersion      string                           `json:"protocol_version"`
	DaemonVersion        string                           `json:"daemon_version"`
	Platform             string                           `json:"platform"`
	RunnerID             string                           `json:"runner_id"`
	DisplayName          string                           `json:"display_name,omitempty"`
	ConnectionNonce      string                           `json:"connection_nonce"`
	DaemonIdentity       RunnerHelloDaemonIdentity        `json:"daemon_identity"`
	RuntimeRegistrations []RuntimeRegistrationObservation `json:"runtime_registrations"`
	SentAt               string                           `json:"sent_at"`
	Capacity             *uint64                          `json:"capacity,omitempty"`
	Runtimes             []string                         `json:"runtimes"`
	RuntimeDiagnostics   []RuntimeDiagnostic              `json:"runtime_diagnostics"`
	Capabilities         []string                         `json:"capabilities"`
	WorkspaceGrants      []WorkspaceGrant                 `json:"workspace_grants"`
	AgentRunners         []json.RawMessage                `json:"agent_runners"`
	ActiveOperations     []ActiveOperation                `json:"active_operations"`
}

// FixedFields lists the keys whose value the schema fixes for a RunnerHello.
func (RunnerHello) FixedFields() map[string]string {
	return map[string]string{"type": "runner.hello", "protocol_version": "2"}
}

// RequiredFields lists the keys a RunnerHello must carry.
func (RunnerHello) RequiredFields() []string {
	return []string{"type", "protocol_version", "daemon_version", "platform", "runner_id", "connection_nonce", "daemon_identity", "runtime_registrations", "sent_at", "runtimes", "runtime_diagnostics", "capabilities", "workspace_grants", "agent_runners", "active_operations"}
}

// RuntimeRegistrationSnapshot mirrors the RuntimeRegistrationSnapshot schema shape.
type RuntimeRegistrationSnapshot struct {
	Type            string                `json:"type"`
	ProtocolVersion string                `json:"protocol_version"`
	CommandID       string                `json:"command_id"`
	RunnerID        string                `json:"runner_id"`
	ConnectionEpoch uint64                `json:"connection_epoch"`
	Registrations   []RuntimeRegistration `json:"registrations"`
}

// FixedFields lists the keys whose value the schema fixes for a RuntimeRegistrationSnapshot.
func (RuntimeRegistrationSnapshot) FixedFields() map[string]string {
	return map[string]string{"type": "runtime.registration.snapshot", "protocol_version": "2"}
}

// RequiredFields lists the keys a RuntimeRegistrationSnapshot must carry.
func (RuntimeRegistrationSnapshot) RequiredFields() []string {
	return []string{"type", "protocol_version", "command_id", "runner_id", "connection_epoch", "registrations"}
}

// RuntimeRegistrationObserved mirrors the RuntimeRegistrationObserved schema shape.
type RuntimeRegistrationObserved struct {
	Type            string `json:"type"`
	ProtocolVersion string `json:"protocol_version"`
	CommandID       string `json:"command_id"`
	RunnerID        string `json:"runner_id"`
	ConnectionEpoch uint64 `json:"connection_epoch"`
	ObservedCount   uint64 `json:"observed_count"`
}

// FixedFields lists the keys whose value the schema fixes for a RuntimeRegistrationObserved.
func (RuntimeRegistrationObserved) FixedFields() map[string]string {
	return map[string]string{"type": "runtime.registration.observed", "protocol_version": "2"}
}

// RequiredFields lists the keys a RuntimeRegistrationObserved must carry.
func (RuntimeRegistrationObserved) RequiredFields() []string {
	return []string{"type", "protocol_version", "command_id", "runner_id", "connection_epoch", "observed_count"}
}

// RunnerHeartbeat mirrors the RunnerHeartbeat schema shape.
type RunnerHeartbeat struct {
	Type               string           `json:"type"`
	ProtocolVersion    string           `json:"protocol_version"`
	RunnerID           string           `json:"runner_id"`
	SentAt             string           `json:"sent_at"`
	ActiveOperationIDs []string         `json:"active_operation_ids"`
	ManagedServices    []ManagedService `json:"managed_services,omitempty"`
}

// FixedFields lists the keys whose value the schema fixes for a RunnerHeartbeat.
func (RunnerHeartbeat) FixedFields() map[string]string {
	return map[string]string{"type": "runner.heartbeat", "protocol_version": "2"}
}

// RequiredFields lists the keys a RunnerHeartbeat must carry.
func (RunnerHeartbeat) RequiredFields() []string {
	return []string{"type", "protocol_version", "runner_id", "sent_at", "active_operation_ids"}
}

// RunnerRuntimeDiagnostics mirrors the RunnerRuntimeDiagnostics schema shape.
type RunnerRuntimeDiagnostics struct {
	Type               string              `json:"type"`
	ProtocolVersion    string              `json:"protocol_version"`
	RunnerID           string              `json:"runner_id"`
	SentAt             string              `json:"sent_at"`
	Revision           uint64              `json:"revision"`
	RuntimeDiagnostics []RuntimeDiagnostic `json:"runtime_diagnostics"`
	WindowsGitBash     *bool               `json:"windows_git_bash,omitempty"`
}

// FixedFields lists the keys whose value the schema fixes for a RunnerRuntimeDiagnostics.
func (RunnerRuntimeDiagnostics) FixedFields() map[string]string {
	return map[string]string{"type": "runner.runtime_diagnostics", "protocol_version": "2"}
}

// RequiredFields lists the keys a RunnerRuntimeDiagnostics must carry.
func (RunnerRuntimeDiagnostics) RequiredFields() []string {
	return []string{"type", "protocol_version", "runner_id", "sent_at", "revision", "runtime_diagnostics"}
}

// RunnerReconciled mirrors the RunnerReconciled schema shape.
type RunnerReconciled struct {
	Type            string `json:"type"`
	ProtocolVersion string `json:"protocol_version"`
	RunnerID        string `json:"runner_id"`
	ConnectionEpoch uint64 `json:"connection_epoch"`
}

// FixedFields lists the keys whose value the schema fixes for a RunnerReconciled.
func (RunnerReconciled) FixedFields() map[string]string {
	return map[string]string{"type": "runner.reconciled", "protocol_version": "2"}
}

// RequiredFields lists the keys a RunnerReconciled must carry.
func (RunnerReconciled) RequiredFields() []string {
	return []string{"type", "protocol_version", "runner_id", "connection_epoch"}
}

// ComputerReleaseArchive mirrors the ComputerReleaseArchive schema shape.
type ComputerReleaseArchive struct {
	SHA256 string `json:"sha256"`
	Size   uint64 `json:"size"`
}

// FixedFields lists the keys whose value the schema fixes for a ComputerReleaseArchive.
func (ComputerReleaseArchive) FixedFields() map[string]string { return nil }

// RequiredFields lists the keys a ComputerReleaseArchive must carry.
func (ComputerReleaseArchive) RequiredFields() []string { return []string{"sha256", "size"} }

// ComputerTargetReleaseTargetsValue mirrors the ComputerTargetReleaseTargetsValue schema shape.
type ComputerTargetReleaseTargetsValue struct {
	App  ComputerReleaseArchive `json:"app"`
	Deps ComputerReleaseArchive `json:"deps"`
}

// FixedFields lists the keys whose value the schema fixes for a ComputerTargetReleaseTargetsValue.
func (ComputerTargetReleaseTargetsValue) FixedFields() map[string]string { return nil }

// RequiredFields lists the keys a ComputerTargetReleaseTargetsValue must carry.
func (ComputerTargetReleaseTargetsValue) RequiredFields() []string { return []string{"app", "deps"} }

// ComputerTargetRelease mirrors the ComputerTargetRelease schema shape.
type ComputerTargetRelease struct {
	Targets map[string]ComputerTargetReleaseTargetsValue `json:"targets"`
}

// FixedFields lists the keys whose value the schema fixes for a ComputerTargetRelease.
func (ComputerTargetRelease) FixedFields() map[string]string { return nil }

// RequiredFields lists the keys a ComputerTargetRelease must carry.
func (ComputerTargetRelease) RequiredFields() []string { return []string{"targets"} }

// RunnerWelcome mirrors the RunnerWelcome schema shape.
type RunnerWelcome struct {
	Type                  string                 `json:"type"`
	ProtocolVersion       string                 `json:"protocol_version"`
	RunnerID              string                 `json:"runner_id"`
	ConnectionID          string                 `json:"connection_id"`
	ConnectionEpoch       uint64                 `json:"connection_epoch"`
	HeartbeatIntervalMs   uint64                 `json:"heartbeat_interval_ms"`
	ReconcileOperationIDs []string               `json:"reconcile_operation_ids"`
	TargetRelease         *ComputerTargetRelease `json:"target_release,omitempty"`
	ContextContentURL     string                 `json:"context_content_url,omitempty"`
	ServiceFeatures       []string               `json:"service_features,omitempty"`
}

// FixedFields lists the keys whose value the schema fixes for a RunnerWelcome.
func (RunnerWelcome) FixedFields() map[string]string {
	return map[string]string{"type": "runner.welcome", "protocol_version": "2"}
}

// RequiredFields lists the keys a RunnerWelcome must carry.
func (RunnerWelcome) RequiredFields() []string {
	return []string{"type", "protocol_version", "runner_id", "connection_id", "connection_epoch", "heartbeat_interval_ms", "reconcile_operation_ids"}
}

// AgentRunnerWireIdentity mirrors the AgentRunnerWireIdentity schema shape.
type AgentRunnerWireIdentity struct {
	ProtocolVersion    string  `json:"protocol_version"`
	CommandID          string  `json:"command_id"`
	RunnerID           string  `json:"runner_id"`
	TenantID           string  `json:"tenant_id"`
	RegistrationID     string  `json:"registration_id,omitempty"`
	AssignmentRevision *uint64 `json:"assignment_revision,omitempty"`
	AgentID            string  `json:"agent_id"`
	ConnectionEpoch    uint64  `json:"connection_epoch"`
	RunnerRevision     uint64  `json:"runner_revision"`
}

// FixedFields lists the keys whose value the schema fixes for a AgentRunnerWireIdentity.
func (AgentRunnerWireIdentity) FixedFields() map[string]string {
	return map[string]string{"protocol_version": "2"}
}

// RequiredFields lists the keys a AgentRunnerWireIdentity must carry.
func (AgentRunnerWireIdentity) RequiredFields() []string {
	return []string{"protocol_version", "command_id", "runner_id", "tenant_id", "agent_id", "connection_epoch", "runner_revision"}
}

// AgentRunnerEnsure mirrors the AgentRunnerEnsure schema shape.
type AgentRunnerEnsure struct {
	ProtocolVersion    string        `json:"protocol_version"`
	CommandID          string        `json:"command_id"`
	RunnerID           string        `json:"runner_id"`
	TenantID           string        `json:"tenant_id"`
	RegistrationID     string        `json:"registration_id"`
	AssignmentRevision uint64        `json:"assignment_revision"`
	AgentID            string        `json:"agent_id"`
	ConnectionEpoch    uint64        `json:"connection_epoch"`
	RunnerRevision     uint64        `json:"runner_revision"`
	Type               string        `json:"type"`
	Runtime            RuntimeConfig `json:"runtime"`
	WorkspaceGrantID   string        `json:"workspace_grant_id"`
}

// FixedFields lists the keys whose value the schema fixes for a AgentRunnerEnsure.
func (AgentRunnerEnsure) FixedFields() map[string]string {
	return map[string]string{"protocol_version": "2", "type": "agent_runner.ensure"}
}

// RequiredFields lists the keys a AgentRunnerEnsure must carry.
func (AgentRunnerEnsure) RequiredFields() []string {
	return []string{"protocol_version", "command_id", "runner_id", "tenant_id", "registration_id", "assignment_revision", "agent_id", "connection_epoch", "runner_revision", "type", "runtime", "workspace_grant_id"}
}

// AgentRunnerRemove mirrors the AgentRunnerRemove schema shape.
type AgentRunnerRemove struct {
	ProtocolVersion    string  `json:"protocol_version"`
	CommandID          string  `json:"command_id"`
	RunnerID           string  `json:"runner_id"`
	TenantID           string  `json:"tenant_id"`
	RegistrationID     string  `json:"registration_id,omitempty"`
	AssignmentRevision *uint64 `json:"assignment_revision,omitempty"`
	AgentID            string  `json:"agent_id"`
	ConnectionEpoch    uint64  `json:"connection_epoch"`
	RunnerRevision     uint64  `json:"runner_revision"`
	Type               string  `json:"type"`
}

// FixedFields lists the keys whose value the schema fixes for a AgentRunnerRemove.
func (AgentRunnerRemove) FixedFields() map[string]string {
	return map[string]string{"protocol_version": "2", "type": "agent_runner.remove"}
}

// RequiredFields lists the keys a AgentRunnerRemove must carry.
func (AgentRunnerRemove) RequiredFields() []string {
	return []string{"protocol_version", "command_id", "runner_id", "tenant_id", "agent_id", "connection_epoch", "runner_revision", "type"}
}

// AgentCliProfile mirrors the AgentCliProfile schema shape.
type AgentCliProfile struct {
	URL      string `json:"url"`
	TenantID string `json:"tenant_id"`
	AgentID  string `json:"agent_id"`
}

// FixedFields lists the keys whose value the schema fixes for a AgentCliProfile.
func (AgentCliProfile) FixedFields() map[string]string { return nil }

// RequiredFields lists the keys a AgentCliProfile must carry.
func (AgentCliProfile) RequiredFields() []string { return []string{"url", "tenant_id", "agent_id"} }

// AgentCliCredentialReport mirrors the AgentCliCredentialReport schema shape.
type AgentCliCredentialReport struct {
	SHA256             string          `json:"sha256"`
	AssignmentRevision uint64          `json:"assignment_revision"`
	Profile            AgentCliProfile `json:"profile"`
}

// FixedFields lists the keys whose value the schema fixes for a AgentCliCredentialReport.
func (AgentCliCredentialReport) FixedFields() map[string]string { return nil }

// RequiredFields lists the keys a AgentCliCredentialReport must carry.
func (AgentCliCredentialReport) RequiredFields() []string {
	return []string{"sha256", "assignment_revision", "profile"}
}

// AgentRunnerReady mirrors the AgentRunnerReady schema shape.
type AgentRunnerReady struct {
	ProtocolVersion    string                    `json:"protocol_version"`
	CommandID          string                    `json:"command_id"`
	RunnerID           string                    `json:"runner_id"`
	TenantID           string                    `json:"tenant_id"`
	RegistrationID     string                    `json:"registration_id"`
	AssignmentRevision uint64                    `json:"assignment_revision"`
	AgentID            string                    `json:"agent_id"`
	ConnectionEpoch    uint64                    `json:"connection_epoch"`
	RunnerRevision     uint64                    `json:"runner_revision"`
	Type               string                    `json:"type"`
	RunnerPID          uint64                    `json:"runner_pid"`
	CLICredential      *AgentCliCredentialReport `json:"cli_credential,omitempty"`
	State              string                    `json:"state"`
}

// FixedFields lists the keys whose value the schema fixes for a AgentRunnerReady.
func (AgentRunnerReady) FixedFields() map[string]string {
	return map[string]string{"protocol_version": "2", "type": "agent_runner.state", "state": "ready"}
}

// RequiredFields lists the keys a AgentRunnerReady must carry.
func (AgentRunnerReady) RequiredFields() []string {
	return []string{"protocol_version", "command_id", "runner_id", "tenant_id", "registration_id", "assignment_revision", "agent_id", "connection_epoch", "runner_revision", "type", "runner_pid", "state"}
}

// AgentRunnerRemoved mirrors the AgentRunnerRemoved schema shape.
type AgentRunnerRemoved struct {
	ProtocolVersion    string  `json:"protocol_version"`
	CommandID          string  `json:"command_id"`
	RunnerID           string  `json:"runner_id"`
	TenantID           string  `json:"tenant_id"`
	RegistrationID     string  `json:"registration_id,omitempty"`
	AssignmentRevision *uint64 `json:"assignment_revision,omitempty"`
	AgentID            string  `json:"agent_id"`
	ConnectionEpoch    uint64  `json:"connection_epoch"`
	RunnerRevision     uint64  `json:"runner_revision"`
	Type               string  `json:"type"`
	State              string  `json:"state"`
}

// FixedFields lists the keys whose value the schema fixes for a AgentRunnerRemoved.
func (AgentRunnerRemoved) FixedFields() map[string]string {
	return map[string]string{"protocol_version": "2", "type": "agent_runner.state", "state": "removed"}
}

// RequiredFields lists the keys a AgentRunnerRemoved must carry.
func (AgentRunnerRemoved) RequiredFields() []string {
	return []string{"protocol_version", "command_id", "runner_id", "tenant_id", "agent_id", "connection_epoch", "runner_revision", "type", "state"}
}

// AgentRunnerFailed mirrors the AgentRunnerFailed schema shape.
type AgentRunnerFailed struct {
	ProtocolVersion    string           `json:"protocol_version"`
	CommandID          string           `json:"command_id"`
	RunnerID           string           `json:"runner_id"`
	TenantID           string           `json:"tenant_id"`
	RegistrationID     string           `json:"registration_id,omitempty"`
	AssignmentRevision *uint64          `json:"assignment_revision,omitempty"`
	AgentID            string           `json:"agent_id"`
	ConnectionEpoch    uint64           `json:"connection_epoch"`
	RunnerRevision     uint64           `json:"runner_revision"`
	Type               string           `json:"type"`
	Error              AgentRunnerError `json:"error"`
	State              string           `json:"state"`
}

// FixedFields lists the keys whose value the schema fixes for a AgentRunnerFailed.
func (AgentRunnerFailed) FixedFields() map[string]string {
	return map[string]string{"protocol_version": "2", "type": "agent_runner.state", "state": "failed"}
}

// RequiredFields lists the keys a AgentRunnerFailed must carry.
func (AgentRunnerFailed) RequiredFields() []string {
	return []string{"protocol_version", "command_id", "runner_id", "tenant_id", "agent_id", "connection_epoch", "runner_revision", "type", "error", "state"}
}

// AgentCliCredentialPut mirrors the AgentCliCredentialPut schema shape.
type AgentCliCredentialPut struct {
	ProtocolVersion    string          `json:"protocol_version"`
	CommandID          string          `json:"command_id"`
	RunnerID           string          `json:"runner_id"`
	TenantID           string          `json:"tenant_id"`
	RegistrationID     string          `json:"registration_id"`
	AssignmentRevision uint64          `json:"assignment_revision"`
	AgentID            string          `json:"agent_id"`
	ConnectionEpoch    uint64          `json:"connection_epoch"`
	RunnerRevision     uint64          `json:"runner_revision"`
	Type               string          `json:"type"`
	Profile            AgentCliProfile `json:"profile"`
	AccessToken        string          `json:"access_token"`
	Kind               string          `json:"kind"`
}

// FixedFields lists the keys whose value the schema fixes for a AgentCliCredentialPut.
func (AgentCliCredentialPut) FixedFields() map[string]string {
	return map[string]string{"protocol_version": "2", "type": "execute", "kind": "cli_credential"}
}

// RequiredFields lists the keys a AgentCliCredentialPut must carry.
func (AgentCliCredentialPut) RequiredFields() []string {
	return []string{"protocol_version", "command_id", "runner_id", "tenant_id", "registration_id", "assignment_revision", "agent_id", "connection_epoch", "runner_revision", "type", "profile", "access_token", "kind"}
}

// AgentCliCredentialStored mirrors the AgentCliCredentialStored schema shape.
type AgentCliCredentialStored struct {
	ProtocolVersion    string `json:"protocol_version"`
	CommandID          string `json:"command_id"`
	RunnerID           string `json:"runner_id"`
	TenantID           string `json:"tenant_id"`
	RegistrationID     string `json:"registration_id"`
	AssignmentRevision uint64 `json:"assignment_revision"`
	AgentID            string `json:"agent_id"`
	ConnectionEpoch    uint64 `json:"connection_epoch"`
	RunnerRevision     uint64 `json:"runner_revision"`
	Type               string `json:"type"`
	SHA256             string `json:"sha256"`
	Kind               string `json:"kind"`
	Outcome            string `json:"outcome"`
}

// FixedFields lists the keys whose value the schema fixes for a AgentCliCredentialStored.
func (AgentCliCredentialStored) FixedFields() map[string]string {
	return map[string]string{"protocol_version": "2", "type": "executed", "kind": "cli_credential", "outcome": "succeeded"}
}

// RequiredFields lists the keys a AgentCliCredentialStored must carry.
func (AgentCliCredentialStored) RequiredFields() []string {
	return []string{"protocol_version", "command_id", "runner_id", "tenant_id", "registration_id", "assignment_revision", "agent_id", "connection_epoch", "runner_revision", "type", "sha256", "kind", "outcome"}
}

// AgentCliCredentialFailed mirrors the AgentCliCredentialFailed schema shape.
type AgentCliCredentialFailed struct {
	ProtocolVersion    string           `json:"protocol_version"`
	CommandID          string           `json:"command_id"`
	RunnerID           string           `json:"runner_id"`
	TenantID           string           `json:"tenant_id"`
	RegistrationID     string           `json:"registration_id"`
	AssignmentRevision uint64           `json:"assignment_revision"`
	AgentID            string           `json:"agent_id"`
	ConnectionEpoch    uint64           `json:"connection_epoch"`
	RunnerRevision     uint64           `json:"runner_revision"`
	Type               string           `json:"type"`
	Error              AgentRunnerError `json:"error"`
	Kind               string           `json:"kind"`
	Outcome            string           `json:"outcome"`
}

// FixedFields lists the keys whose value the schema fixes for a AgentCliCredentialFailed.
func (AgentCliCredentialFailed) FixedFields() map[string]string {
	return map[string]string{"protocol_version": "2", "type": "executed", "kind": "cli_credential", "outcome": "failed"}
}

// RequiredFields lists the keys a AgentCliCredentialFailed must carry.
func (AgentCliCredentialFailed) RequiredFields() []string {
	return []string{"protocol_version", "command_id", "runner_id", "tenant_id", "registration_id", "assignment_revision", "agent_id", "connection_epoch", "runner_revision", "type", "error", "kind", "outcome"}
}

// SessionOptions mirrors the SessionOptions schema shape.
type SessionOptions struct {
	ThreadName            string `json:"thread_name"`
	BaseInstructions      string `json:"base_instructions,omitempty"`
	DeveloperInstructions string `json:"developer_instructions,omitempty"`
}

// FixedFields lists the keys whose value the schema fixes for a SessionOptions.
func (SessionOptions) FixedFields() map[string]string { return nil }

// RequiredFields lists the keys a SessionOptions must carry.
func (SessionOptions) RequiredFields() []string { return []string{"thread_name"} }

// AgentInputRuntimeResponse mirrors the AgentInputRuntimeResponse schema shape.
type AgentInputRuntimeResponse struct {
	RequestID string          `json:"request_id"`
	Payload   json.RawMessage `json:"payload"`
}

// FixedFields lists the keys whose value the schema fixes for a AgentInputRuntimeResponse.
func (AgentInputRuntimeResponse) FixedFields() map[string]string { return nil }

// RequiredFields lists the keys a AgentInputRuntimeResponse must carry.
func (AgentInputRuntimeResponse) RequiredFields() []string { return []string{"request_id", "payload"} }

// AgentInput mirrors the AgentInput schema shape.
type AgentInput struct {
	Type            string                     `json:"type"`
	Text            string                     `json:"text"`
	RuntimeResponse *AgentInputRuntimeResponse `json:"runtime_response,omitempty"`
}

// FixedFields lists the keys whose value the schema fixes for a AgentInput.
func (AgentInput) FixedFields() map[string]string { return map[string]string{"type": "text"} }

// RequiredFields lists the keys a AgentInput must carry.
func (AgentInput) RequiredFields() []string { return []string{"type", "text"} }

// ContextRunContext mirrors the ContextRunContext schema shape.
type ContextRunContext struct {
	HumanInteractions *bool    `json:"human_interactions,omitempty"`
	PermissionReview  *bool    `json:"permission_review,omitempty"`
	StopHook          *bool    `json:"stop_hook,omitempty"`
	ResumeAfterYield  *bool    `json:"resume_after_yield,omitempty"`
	ExecutionRunRef   string   `json:"execution_run_ref"`
	SourceInboxIDs    []string `json:"source_inbox_ids"`
}

// FixedFields lists the keys whose value the schema fixes for a ContextRunContext.
func (ContextRunContext) FixedFields() map[string]string { return nil }

// RequiredFields lists the keys a ContextRunContext must carry.
func (ContextRunContext) RequiredFields() []string {
	return []string{"execution_run_ref", "source_inbox_ids"}
}

// CliRunContextScope mirrors the CliRunContextScope schema shape.
type CliRunContextScope struct {
	Kind string `json:"kind"`
	ID   string `json:"id"`
}

// FixedFields lists the keys whose value the schema fixes for a CliRunContextScope.
func (CliRunContextScope) FixedFields() map[string]string { return nil }

// RequiredFields lists the keys a CliRunContextScope must carry.
func (CliRunContextScope) RequiredFields() []string { return []string{"kind", "id"} }

// CliRunContext mirrors the CliRunContext schema shape.
type CliRunContext struct {
	RunID string              `json:"run_id,omitempty"`
	Scope *CliRunContextScope `json:"scope,omitempty"`
}

// FixedFields lists the keys whose value the schema fixes for a CliRunContext.
func (CliRunContext) FixedFields() map[string]string { return nil }

// RequiredFields lists the keys a CliRunContext must carry.
func (CliRunContext) RequiredFields() []string { return nil }

// PreviousRuntimeSession mirrors the PreviousRuntimeSession schema shape.
type PreviousRuntimeSession struct {
	ProviderType string `json:"provider_type"`
	SessionID    string `json:"session_id"`
}

// FixedFields lists the keys whose value the schema fixes for a PreviousRuntimeSession.
func (PreviousRuntimeSession) FixedFields() map[string]string { return nil }

// RequiredFields lists the keys a PreviousRuntimeSession must carry.
func (PreviousRuntimeSession) RequiredFields() []string {
	return []string{"provider_type", "session_id"}
}

// ContextRunStartRequest mirrors the ContextRunStartRequest schema shape.
type ContextRunStartRequest struct {
	Kind            string                  `json:"kind"`
	Runtime         RuntimeConfig           `json:"runtime"`
	SessionOptions  SessionOptions          `json:"session_options"`
	Session         json.RawMessage         `json:"session"`
	PreviousSession *PreviousRuntimeSession `json:"previous_session,omitempty"`
	Input           AgentInput              `json:"input"`
	RunContext      ContextRunContext       `json:"run_context"`
	CLIRunContext   *CliRunContext          `json:"cli_run_context,omitempty"`
	RunResources    LocalRunResources       `json:"run_resources"`
}

// FixedFields lists the keys whose value the schema fixes for a ContextRunStartRequest.
func (ContextRunStartRequest) FixedFields() map[string]string {
	return map[string]string{"kind": "run.start"}
}

// RequiredFields lists the keys a ContextRunStartRequest must carry.
func (ContextRunStartRequest) RequiredFields() []string {
	return []string{"kind", "runtime", "session_options", "session", "input", "run_context", "run_resources"}
}

// OperationStart mirrors the OperationStart schema shape.
type OperationStart struct {
	ProtocolVersion     string          `json:"protocol_version"`
	HostAccess          string          `json:"host_access"`
	ExecutionContextKey string          `json:"execution_context_key"`
	RuntimeInstanceID   string          `json:"runtime_instance_id"`
	ContextViewRef      ContextViewRef  `json:"context_view_ref"`
	Type                string          `json:"type"`
	CommandID           string          `json:"command_id"`
	TenantID            string          `json:"tenant_id"`
	RegistrationID      string          `json:"registration_id"`
	AssignmentRevision  uint64          `json:"assignment_revision"`
	RunnerID            string          `json:"runner_id"`
	AgentID             string          `json:"agent_id"`
	OperationID         string          `json:"operation_id"`
	ConnectionEpoch     uint64          `json:"connection_epoch"`
	RunnerRevision      uint64          `json:"runner_revision"`
	Generation          uint64          `json:"generation"`
	ExecutionLeaseID    string          `json:"execution_lease_id"`
	WorkspaceGrantID    string          `json:"workspace_grant_id"`
	RuntimeType         string          `json:"runtime_type"`
	Request             json.RawMessage `json:"request"`
}

// FixedFields lists the keys whose value the schema fixes for a OperationStart.
func (OperationStart) FixedFields() map[string]string {
	return map[string]string{"protocol_version": "2", "host_access": "trusted", "type": "operation.start"}
}

// RequiredFields lists the keys a OperationStart must carry.
func (OperationStart) RequiredFields() []string {
	return []string{"protocol_version", "host_access", "execution_context_key", "runtime_instance_id", "context_view_ref", "type", "command_id", "tenant_id", "registration_id", "assignment_revision", "runner_id", "agent_id", "operation_id", "connection_epoch", "runner_revision", "generation", "execution_lease_id", "workspace_grant_id", "runtime_type", "request"}
}

// OperationPrepare mirrors the OperationPrepare schema shape.
type OperationPrepare struct {
	ProtocolVersion     string                    `json:"protocol_version"`
	HostAccess          string                    `json:"host_access"`
	ExecutionContextKey string                    `json:"execution_context_key"`
	RuntimeInstanceID   string                    `json:"runtime_instance_id"`
	ContextViewRef      ContextViewRef            `json:"context_view_ref"`
	TenantID            string                    `json:"tenant_id"`
	RegistrationID      string                    `json:"registration_id"`
	AssignmentRevision  uint64                    `json:"assignment_revision"`
	RunnerID            string                    `json:"runner_id"`
	AgentID             string                    `json:"agent_id"`
	OperationID         string                    `json:"operation_id"`
	ConnectionEpoch     uint64                    `json:"connection_epoch"`
	RunnerRevision      uint64                    `json:"runner_revision"`
	Generation          uint64                    `json:"generation"`
	ExecutionLeaseID    string                    `json:"execution_lease_id"`
	WorkspaceGrantID    string                    `json:"workspace_grant_id"`
	RuntimeType         string                    `json:"runtime_type"`
	Type                string                    `json:"type"`
	CommandID           string                    `json:"command_id"`
	Runtime             RuntimeConfig             `json:"runtime"`
	SessionOptions      SessionOptions            `json:"session_options"`
	Session             json.RawMessage           `json:"session"`
	PermissionReview    *bool                     `json:"permission_review,omitempty"`
	StopHook            *bool                     `json:"stop_hook,omitempty"`
	MCPRelays           []LocalMcpRelayDescriptor `json:"mcp_relays"`
	Target              string                    `json:"target"`
}

// FixedFields lists the keys whose value the schema fixes for a OperationPrepare.
func (OperationPrepare) FixedFields() map[string]string {
	return map[string]string{"protocol_version": "2", "host_access": "trusted", "type": "prepare", "target": "operation"}
}

// RequiredFields lists the keys a OperationPrepare must carry.
func (OperationPrepare) RequiredFields() []string {
	return []string{"protocol_version", "host_access", "execution_context_key", "runtime_instance_id", "context_view_ref", "tenant_id", "registration_id", "assignment_revision", "runner_id", "agent_id", "operation_id", "connection_epoch", "runner_revision", "generation", "execution_lease_id", "workspace_grant_id", "runtime_type", "type", "command_id", "runtime", "session_options", "session", "mcp_relays", "target"}
}

// OperationIdentity mirrors the OperationIdentity schema shape.
type OperationIdentity struct {
	ProtocolVersion     string         `json:"protocol_version"`
	HostAccess          string         `json:"host_access"`
	ExecutionContextKey string         `json:"execution_context_key"`
	RuntimeInstanceID   string         `json:"runtime_instance_id"`
	ContextViewRef      ContextViewRef `json:"context_view_ref"`
	TenantID            string         `json:"tenant_id"`
	RegistrationID      string         `json:"registration_id"`
	AssignmentRevision  uint64         `json:"assignment_revision"`
	RunnerID            string         `json:"runner_id"`
	AgentID             string         `json:"agent_id"`
	OperationID         string         `json:"operation_id"`
	ConnectionEpoch     uint64         `json:"connection_epoch"`
	RunnerRevision      uint64         `json:"runner_revision"`
	Generation          uint64         `json:"generation"`
	ExecutionLeaseID    string         `json:"execution_lease_id"`
	WorkspaceGrantID    string         `json:"workspace_grant_id"`
	RuntimeType         string         `json:"runtime_type"`
}

// FixedFields lists the keys whose value the schema fixes for a OperationIdentity.
func (OperationIdentity) FixedFields() map[string]string {
	return map[string]string{"protocol_version": "2", "host_access": "trusted"}
}

// RequiredFields lists the keys a OperationIdentity must carry.
func (OperationIdentity) RequiredFields() []string {
	return []string{"protocol_version", "host_access", "execution_context_key", "runtime_instance_id", "context_view_ref", "tenant_id", "registration_id", "assignment_revision", "runner_id", "agent_id", "operation_id", "connection_epoch", "runner_revision", "generation", "execution_lease_id", "workspace_grant_id", "runtime_type"}
}

// OperationInput mirrors the OperationInput schema shape.
type OperationInput struct {
	ProtocolVersion     string         `json:"protocol_version"`
	HostAccess          string         `json:"host_access"`
	ExecutionContextKey string         `json:"execution_context_key"`
	RuntimeInstanceID   string         `json:"runtime_instance_id"`
	ContextViewRef      ContextViewRef `json:"context_view_ref"`
	TenantID            string         `json:"tenant_id"`
	RegistrationID      string         `json:"registration_id"`
	AssignmentRevision  uint64         `json:"assignment_revision"`
	RunnerID            string         `json:"runner_id"`
	AgentID             string         `json:"agent_id"`
	OperationID         string         `json:"operation_id"`
	ConnectionEpoch     uint64         `json:"connection_epoch"`
	RunnerRevision      uint64         `json:"runner_revision"`
	Generation          uint64         `json:"generation"`
	ExecutionLeaseID    string         `json:"execution_lease_id"`
	WorkspaceGrantID    string         `json:"workspace_grant_id"`
	RuntimeType         string         `json:"runtime_type"`
	Type                string         `json:"type"`
	CommandID           string         `json:"command_id"`
	ExpectedTurnID      string         `json:"expected_turn_id"`
	InputContextViewRef ContextViewRef `json:"input_context_view_ref"`
	Input               AgentInput     `json:"input"`
}

// FixedFields lists the keys whose value the schema fixes for a OperationInput.
func (OperationInput) FixedFields() map[string]string {
	return map[string]string{"protocol_version": "2", "host_access": "trusted", "type": "operation.input"}
}

// RequiredFields lists the keys a OperationInput must carry.
func (OperationInput) RequiredFields() []string {
	return []string{"protocol_version", "host_access", "execution_context_key", "runtime_instance_id", "context_view_ref", "tenant_id", "registration_id", "assignment_revision", "runner_id", "agent_id", "operation_id", "connection_epoch", "runner_revision", "generation", "execution_lease_id", "workspace_grant_id", "runtime_type", "type", "command_id", "expected_turn_id", "input_context_view_ref", "input"}
}

// OperationCancel mirrors the OperationCancel schema shape.
type OperationCancel struct {
	ProtocolVersion     string         `json:"protocol_version"`
	HostAccess          string         `json:"host_access"`
	ExecutionContextKey string         `json:"execution_context_key"`
	RuntimeInstanceID   string         `json:"runtime_instance_id"`
	ContextViewRef      ContextViewRef `json:"context_view_ref"`
	TenantID            string         `json:"tenant_id"`
	RegistrationID      string         `json:"registration_id"`
	AssignmentRevision  uint64         `json:"assignment_revision"`
	RunnerID            string         `json:"runner_id"`
	AgentID             string         `json:"agent_id"`
	OperationID         string         `json:"operation_id"`
	ConnectionEpoch     uint64         `json:"connection_epoch"`
	RunnerRevision      uint64         `json:"runner_revision"`
	Generation          uint64         `json:"generation"`
	ExecutionLeaseID    string         `json:"execution_lease_id"`
	WorkspaceGrantID    string         `json:"workspace_grant_id"`
	RuntimeType         string         `json:"runtime_type"`
	Type                string         `json:"type"`
	CommandID           string         `json:"command_id"`
	Reason              string         `json:"reason"`
	Target              string         `json:"target"`
}

// FixedFields lists the keys whose value the schema fixes for a OperationCancel.
func (OperationCancel) FixedFields() map[string]string {
	return map[string]string{"protocol_version": "2", "host_access": "trusted", "type": "cancel", "target": "operation"}
}

// RequiredFields lists the keys a OperationCancel must carry.
func (OperationCancel) RequiredFields() []string {
	return []string{"protocol_version", "host_access", "execution_context_key", "runtime_instance_id", "context_view_ref", "tenant_id", "registration_id", "assignment_revision", "runner_id", "agent_id", "operation_id", "connection_epoch", "runner_revision", "generation", "execution_lease_id", "workspace_grant_id", "runtime_type", "type", "command_id", "reason", "target"}
}

// ModelInvokeCancel mirrors the ModelInvokeCancel schema shape.
type ModelInvokeCancel struct {
	Type            string `json:"type"`
	Target          string `json:"target"`
	CommandID       string `json:"command_id"`
	InvokeID        string `json:"invoke_id"`
	ProtocolVersion string `json:"protocol_version"`
	RunnerID        string `json:"runner_id"`
	ConnectionEpoch uint64 `json:"connection_epoch"`
	Reason          string `json:"reason"`
}

// FixedFields lists the keys whose value the schema fixes for a ModelInvokeCancel.
func (ModelInvokeCancel) FixedFields() map[string]string {
	return map[string]string{"type": "cancel", "target": "model_invoke", "protocol_version": "2"}
}

// RequiredFields lists the keys a ModelInvokeCancel must carry.
func (ModelInvokeCancel) RequiredFields() []string {
	return []string{"type", "target", "command_id", "invoke_id", "protocol_version", "runner_id", "connection_epoch", "reason"}
}

// LocalTtsStreamCancel mirrors the LocalTtsStreamCancel schema shape.
type LocalTtsStreamCancel struct {
	Type            string `json:"type"`
	Target          string `json:"target"`
	CommandID       string `json:"command_id"`
	StreamCommandID string `json:"stream_command_id"`
	ProtocolVersion string `json:"protocol_version"`
	RunnerID        string `json:"runner_id"`
	ConnectionEpoch uint64 `json:"connection_epoch"`
}

// FixedFields lists the keys whose value the schema fixes for a LocalTtsStreamCancel.
func (LocalTtsStreamCancel) FixedFields() map[string]string {
	return map[string]string{"type": "cancel", "target": "local_tts_stream", "protocol_version": "2"}
}

// RequiredFields lists the keys a LocalTtsStreamCancel must carry.
func (LocalTtsStreamCancel) RequiredFields() []string {
	return []string{"type", "target", "command_id", "stream_command_id", "protocol_version", "runner_id", "connection_epoch"}
}

// OperationAck mirrors the OperationAck schema shape.
type OperationAck struct {
	ProtocolVersion     string         `json:"protocol_version"`
	HostAccess          string         `json:"host_access"`
	ExecutionContextKey string         `json:"execution_context_key"`
	RuntimeInstanceID   string         `json:"runtime_instance_id"`
	ContextViewRef      ContextViewRef `json:"context_view_ref"`
	TenantID            string         `json:"tenant_id"`
	RegistrationID      string         `json:"registration_id"`
	AssignmentRevision  uint64         `json:"assignment_revision"`
	RunnerID            string         `json:"runner_id"`
	AgentID             string         `json:"agent_id"`
	OperationID         string         `json:"operation_id"`
	ConnectionEpoch     uint64         `json:"connection_epoch"`
	RunnerRevision      uint64         `json:"runner_revision"`
	Generation          uint64         `json:"generation"`
	ExecutionLeaseID    string         `json:"execution_lease_id"`
	WorkspaceGrantID    string         `json:"workspace_grant_id"`
	RuntimeType         string         `json:"runtime_type"`
	Type                string         `json:"type"`
	CommandID           string         `json:"command_id"`
	ThroughSeq          uint64         `json:"through_seq"`
}

// FixedFields lists the keys whose value the schema fixes for a OperationAck.
func (OperationAck) FixedFields() map[string]string {
	return map[string]string{"protocol_version": "2", "host_access": "trusted", "type": "operation.ack"}
}

// RequiredFields lists the keys a OperationAck must carry.
func (OperationAck) RequiredFields() []string {
	return []string{"protocol_version", "host_access", "execution_context_key", "runtime_instance_id", "context_view_ref", "tenant_id", "registration_id", "assignment_revision", "runner_id", "agent_id", "operation_id", "connection_epoch", "runner_revision", "generation", "execution_lease_id", "workspace_grant_id", "runtime_type", "type", "command_id", "through_seq"}
}

// OperationAccepted mirrors the OperationAccepted schema shape.
type OperationAccepted struct {
	ProtocolVersion     string          `json:"protocol_version"`
	HostAccess          string          `json:"host_access"`
	ExecutionContextKey string          `json:"execution_context_key"`
	RuntimeInstanceID   string          `json:"runtime_instance_id"`
	ContextViewRef      ContextViewRef  `json:"context_view_ref"`
	TenantID            string          `json:"tenant_id"`
	RegistrationID      string          `json:"registration_id"`
	AssignmentRevision  uint64          `json:"assignment_revision"`
	RunnerID            string          `json:"runner_id"`
	AgentID             string          `json:"agent_id"`
	OperationID         string          `json:"operation_id"`
	ConnectionEpoch     uint64          `json:"connection_epoch"`
	RunnerRevision      uint64          `json:"runner_revision"`
	Generation          uint64          `json:"generation"`
	ExecutionLeaseID    string          `json:"execution_lease_id"`
	WorkspaceGrantID    string          `json:"workspace_grant_id"`
	RuntimeType         string          `json:"runtime_type"`
	Type                string          `json:"type"`
	Seq                 uint64          `json:"seq"`
	CommandID           string          `json:"command_id"`
	RunnerPID           uint64          `json:"runner_pid"`
	RuntimePID          *uint64         `json:"runtime_pid,omitempty"`
	Session             json.RawMessage `json:"session,omitempty"`
}

// FixedFields lists the keys whose value the schema fixes for a OperationAccepted.
func (OperationAccepted) FixedFields() map[string]string {
	return map[string]string{"protocol_version": "2", "host_access": "trusted", "type": "operation.accepted"}
}

// RequiredFields lists the keys a OperationAccepted must carry.
func (OperationAccepted) RequiredFields() []string {
	return []string{"protocol_version", "host_access", "execution_context_key", "runtime_instance_id", "context_view_ref", "tenant_id", "registration_id", "assignment_revision", "runner_id", "agent_id", "operation_id", "connection_epoch", "runner_revision", "generation", "execution_lease_id", "workspace_grant_id", "runtime_type", "type", "seq", "command_id", "runner_pid"}
}

// NativeResumeMeasurement mirrors the NativeResumeMeasurement schema shape.
type NativeResumeMeasurement struct {
	DurationMs uint64 `json:"duration_ms"`
	Result     string `json:"result"`
}

// FixedFields lists the keys whose value the schema fixes for a NativeResumeMeasurement.
func (NativeResumeMeasurement) FixedFields() map[string]string { return nil }

// RequiredFields lists the keys a NativeResumeMeasurement must carry.
func (NativeResumeMeasurement) RequiredFields() []string { return []string{"duration_ms", "result"} }

// OperationPrepared mirrors the OperationPrepared schema shape.
type OperationPrepared struct {
	ProtocolVersion     string                   `json:"protocol_version"`
	HostAccess          string                   `json:"host_access"`
	ExecutionContextKey string                   `json:"execution_context_key"`
	RuntimeInstanceID   string                   `json:"runtime_instance_id"`
	ContextViewRef      ContextViewRef           `json:"context_view_ref"`
	TenantID            string                   `json:"tenant_id"`
	RegistrationID      string                   `json:"registration_id"`
	AssignmentRevision  uint64                   `json:"assignment_revision"`
	RunnerID            string                   `json:"runner_id"`
	AgentID             string                   `json:"agent_id"`
	OperationID         string                   `json:"operation_id"`
	ConnectionEpoch     uint64                   `json:"connection_epoch"`
	RunnerRevision      uint64                   `json:"runner_revision"`
	Generation          uint64                   `json:"generation"`
	ExecutionLeaseID    string                   `json:"execution_lease_id"`
	WorkspaceGrantID    string                   `json:"workspace_grant_id"`
	RuntimeType         string                   `json:"runtime_type"`
	Type                string                   `json:"type"`
	CommandID           string                   `json:"command_id"`
	PrepareCommandID    string                   `json:"prepare_command_id"`
	Prepared            bool                     `json:"prepared"`
	PrepareNativeResume *NativeResumeMeasurement `json:"prepare_native_resume,omitempty"`
	Outcome             string                   `json:"outcome"`
	DurationMs          uint64                   `json:"duration_ms"`
	Error               *AgentRunnerError        `json:"error,omitempty"`
	Reason              string                   `json:"reason,omitempty"`
	Target              string                   `json:"target"`
}

// FixedFields lists the keys whose value the schema fixes for a OperationPrepared.
func (OperationPrepared) FixedFields() map[string]string {
	return map[string]string{"protocol_version": "2", "host_access": "trusted", "type": "prepared", "target": "operation"}
}

// RequiredFields lists the keys a OperationPrepared must carry.
func (OperationPrepared) RequiredFields() []string {
	return []string{"protocol_version", "host_access", "execution_context_key", "runtime_instance_id", "context_view_ref", "tenant_id", "registration_id", "assignment_revision", "runner_id", "agent_id", "operation_id", "connection_epoch", "runner_revision", "generation", "execution_lease_id", "workspace_grant_id", "runtime_type", "type", "command_id", "prepare_command_id", "prepared", "outcome", "duration_ms", "target"}
}

// ProviderPrepareRunContext mirrors the ProviderPrepareRunContext schema shape.
type ProviderPrepareRunContext struct {
	HumanInteractions *bool `json:"human_interactions,omitempty"`
	PermissionReview  *bool `json:"permission_review,omitempty"`
	StopHook          *bool `json:"stop_hook,omitempty"`
}

// FixedFields lists the keys whose value the schema fixes for a ProviderPrepareRunContext.
func (ProviderPrepareRunContext) FixedFields() map[string]string { return nil }

// RequiredFields lists the keys a ProviderPrepareRunContext must carry.
func (ProviderPrepareRunContext) RequiredFields() []string { return nil }

// ProviderPrepare mirrors the ProviderPrepare schema shape.
type ProviderPrepare struct {
	Type                string                     `json:"type"`
	CommandID           string                     `json:"command_id"`
	PrepareID           string                     `json:"prepare_id"`
	ProtocolVersion     string                     `json:"protocol_version"`
	HostAccess          string                     `json:"host_access"`
	TenantID            string                     `json:"tenant_id"`
	RegistrationID      string                     `json:"registration_id"`
	AssignmentRevision  uint64                     `json:"assignment_revision"`
	RunnerID            string                     `json:"runner_id"`
	RunnerRevision      uint64                     `json:"runner_revision"`
	ConnectionEpoch     uint64                     `json:"connection_epoch"`
	AgentID             string                     `json:"agent_id"`
	WorkspaceGrantID    string                     `json:"workspace_grant_id"`
	RuntimeType         string                     `json:"runtime_type"`
	ExecutionContextKey string                     `json:"execution_context_key"`
	RuntimeInstanceID   string                     `json:"runtime_instance_id"`
	ContextViewRef      ContextViewRef             `json:"context_view_ref"`
	Runtime             RuntimeConfig              `json:"runtime"`
	SessionOptions      SessionOptions             `json:"session_options"`
	Session             json.RawMessage            `json:"session"`
	RunContext          *ProviderPrepareRunContext `json:"run_context,omitempty"`
	Target              string                     `json:"target"`
}

// FixedFields lists the keys whose value the schema fixes for a ProviderPrepare.
func (ProviderPrepare) FixedFields() map[string]string {
	return map[string]string{"type": "prepare", "protocol_version": "2", "host_access": "trusted", "target": "provider"}
}

// RequiredFields lists the keys a ProviderPrepare must carry.
func (ProviderPrepare) RequiredFields() []string {
	return []string{"type", "command_id", "prepare_id", "protocol_version", "host_access", "tenant_id", "registration_id", "assignment_revision", "runner_id", "runner_revision", "connection_epoch", "agent_id", "workspace_grant_id", "runtime_type", "execution_context_key", "runtime_instance_id", "context_view_ref", "runtime", "session_options", "session", "target"}
}

// SessionCompact mirrors the SessionCompact schema shape.
type SessionCompact struct {
	Type                string `json:"type"`
	CommandID           string `json:"command_id"`
	CompactID           string `json:"compact_id"`
	ProtocolVersion     string `json:"protocol_version"`
	RunnerID            string `json:"runner_id"`
	ConnectionEpoch     uint64 `json:"connection_epoch"`
	AgentID             string `json:"agent_id"`
	RuntimeType         string `json:"runtime_type"`
	ExecutionContextKey string `json:"execution_context_key"`
	Instructions        string `json:"instructions,omitempty"`
	Kind                string `json:"kind"`
}

// FixedFields lists the keys whose value the schema fixes for a SessionCompact.
func (SessionCompact) FixedFields() map[string]string {
	return map[string]string{"type": "execute", "protocol_version": "2", "kind": "session_compact"}
}

// RequiredFields lists the keys a SessionCompact must carry.
func (SessionCompact) RequiredFields() []string {
	return []string{"type", "command_id", "compact_id", "protocol_version", "runner_id", "connection_epoch", "agent_id", "runtime_type", "execution_context_key", "kind"}
}

// ModelInvokeFile mirrors the ModelInvokeFile schema shape.
type ModelInvokeFile struct {
	Path          string `json:"path"`
	ContentBase64 string `json:"content_base64"`
}

// FixedFields lists the keys whose value the schema fixes for a ModelInvokeFile.
func (ModelInvokeFile) FixedFields() map[string]string { return nil }

// RequiredFields lists the keys a ModelInvokeFile must carry.
func (ModelInvokeFile) RequiredFields() []string { return []string{"path", "content_base64"} }

// ModelInvoke mirrors the ModelInvoke schema shape.
type ModelInvoke struct {
	Type                      string            `json:"type"`
	CommandID                 string            `json:"command_id"`
	InvokeID                  string            `json:"invoke_id"`
	ProtocolVersion           string            `json:"protocol_version"`
	RunnerID                  string            `json:"runner_id"`
	ConnectionEpoch           uint64            `json:"connection_epoch"`
	TenantID                  string            `json:"tenant_id"`
	OwnerActorID              string            `json:"owner_actor_id"`
	AgentID                   string            `json:"agent_id"`
	RuntimeType               string            `json:"runtime_type"`
	Model                     string            `json:"model,omitempty"`
	Mode                      string            `json:"mode"`
	ReasoningEffort           string            `json:"reasoning_effort"`
	Instructions              string            `json:"instructions,omitempty"`
	Input                     string            `json:"input"`
	OutputSchema              json.RawMessage   `json:"output_schema,omitempty"`
	WorkspaceFiles            []ModelInvokeFile `json:"workspace_files,omitempty"`
	TimeoutMs                 uint64            `json:"timeout_ms"`
	Kind                      string            `json:"kind"`
	MaxOutputChars            *uint64           `json:"max_output_chars,omitempty"`
	SessionKey                string            `json:"session_key,omitempty"`
	WakeLocalModel            *bool             `json:"wake_local_model,omitempty"`
	StreamDeltas              *bool             `json:"stream_deltas,omitempty"`
	ExpectedSessionInstanceID string            `json:"expected_session_instance_id,omitempty"`
}

// FixedFields lists the keys whose value the schema fixes for a ModelInvoke.
func (ModelInvoke) FixedFields() map[string]string {
	return map[string]string{"type": "execute", "protocol_version": "2", "kind": "model_invoke"}
}

// RequiredFields lists the keys a ModelInvoke must carry.
func (ModelInvoke) RequiredFields() []string {
	return []string{"type", "command_id", "invoke_id", "protocol_version", "runner_id", "connection_epoch", "tenant_id", "owner_actor_id", "agent_id", "runtime_type", "mode", "reasoning_effort", "input", "timeout_ms", "kind"}
}

// ModelInvokeDelta mirrors the ModelInvokeDelta schema shape.
type ModelInvokeDelta struct {
	Type      string `json:"type"`
	CommandID string `json:"command_id"`
	RunnerID  string `json:"runner_id"`
	InvokeID  string `json:"invoke_id"`
	Seq       uint64 `json:"seq"`
	Delta     string `json:"delta"`
}

// FixedFields lists the keys whose value the schema fixes for a ModelInvokeDelta.
func (ModelInvokeDelta) FixedFields() map[string]string {
	return map[string]string{"type": "model_invoke.delta"}
}

// RequiredFields lists the keys a ModelInvokeDelta must carry.
func (ModelInvokeDelta) RequiredFields() []string {
	return []string{"type", "command_id", "runner_id", "invoke_id", "seq", "delta"}
}

// ModelInvokedUsage mirrors the ModelInvokedUsage schema shape.
type ModelInvokedUsage struct {
	InputTokens           uint64  `json:"input_tokens"`
	CachedInputTokens     uint64  `json:"cached_input_tokens"`
	CacheWriteInputTokens *uint64 `json:"cache_write_input_tokens,omitempty"`
	InputIncludesCached   *bool   `json:"input_includes_cached,omitempty"`
	OutputTokens          uint64  `json:"output_tokens"`
	ReasoningTokens       *uint64 `json:"reasoning_tokens,omitempty"`
}

// FixedFields lists the keys whose value the schema fixes for a ModelInvokedUsage.
func (ModelInvokedUsage) FixedFields() map[string]string { return nil }

// RequiredFields lists the keys a ModelInvokedUsage must carry.
func (ModelInvokedUsage) RequiredFields() []string {
	return []string{"input_tokens", "cached_input_tokens", "output_tokens"}
}

// ModelInvoked mirrors the ModelInvoked schema shape.
type ModelInvoked struct {
	Type              string             `json:"type"`
	CommandID         string             `json:"command_id"`
	RunnerID          string             `json:"runner_id"`
	InvokeID          string             `json:"invoke_id"`
	Outcome           string             `json:"outcome"`
	Text              string             `json:"text,omitempty"`
	WorkspaceFiles    []ModelInvokeFile  `json:"workspace_files,omitempty"`
	Model             string             `json:"model,omitempty"`
	RuntimeVersion    string             `json:"runtime_version,omitempty"`
	StatefulSession   *bool              `json:"stateful_session,omitempty"`
	SessionInstanceID string             `json:"session_instance_id,omitempty"`
	SessionMismatch   *bool              `json:"session_mismatch,omitempty"`
	Usage             *ModelInvokedUsage `json:"usage,omitempty"`
	Reason            string             `json:"reason,omitempty"`
	DurationMs        uint64             `json:"duration_ms"`
	Kind              string             `json:"kind"`
}

// FixedFields lists the keys whose value the schema fixes for a ModelInvoked.
func (ModelInvoked) FixedFields() map[string]string {
	return map[string]string{"type": "executed", "kind": "model_invoke"}
}

// RequiredFields lists the keys a ModelInvoked must carry.
func (ModelInvoked) RequiredFields() []string {
	return []string{"type", "command_id", "runner_id", "invoke_id", "outcome", "duration_ms", "kind"}
}

// RunTokenCounts mirrors the RunTokenCounts schema shape.
type RunTokenCounts struct {
	Input      uint64  `json:"input"`
	CacheRead  uint64  `json:"cache_read"`
	CacheWrite uint64  `json:"cache_write"`
	Output     uint64  `json:"output"`
	Reasoning  *uint64 `json:"reasoning,omitempty"`
}

// FixedFields lists the keys whose value the schema fixes for a RunTokenCounts.
func (RunTokenCounts) FixedFields() map[string]string { return nil }

// RequiredFields lists the keys a RunTokenCounts must carry.
func (RunTokenCounts) RequiredFields() []string {
	return []string{"input", "cache_read", "cache_write", "output"}
}

// SessionCompactedUsageEntry mirrors the SessionCompactedUsageEntry schema shape.
type SessionCompactedUsageEntry struct {
	Model      string  `json:"model"`
	Input      uint64  `json:"input"`
	CacheRead  uint64  `json:"cache_read"`
	CacheWrite uint64  `json:"cache_write"`
	Output     uint64  `json:"output"`
	Reasoning  *uint64 `json:"reasoning,omitempty"`
}

// FixedFields lists the keys whose value the schema fixes for a SessionCompactedUsageEntry.
func (SessionCompactedUsageEntry) FixedFields() map[string]string { return nil }

// RequiredFields lists the keys a SessionCompactedUsageEntry must carry.
func (SessionCompactedUsageEntry) RequiredFields() []string {
	return []string{"model", "input", "cache_read", "cache_write", "output"}
}

// SessionCompacted mirrors the SessionCompacted schema shape.
type SessionCompacted struct {
	Type                string                       `json:"type"`
	CommandID           string                       `json:"command_id"`
	RunnerID            string                       `json:"runner_id"`
	CompactID           string                       `json:"compact_id"`
	ExecutionContextKey string                       `json:"execution_context_key"`
	Outcome             string                       `json:"outcome"`
	PreTokens           *uint64                      `json:"pre_tokens,omitempty"`
	Model               string                       `json:"model,omitempty"`
	Usage               *RunTokenCounts              `json:"usage,omitempty"`
	UsageEntries        []SessionCompactedUsageEntry `json:"usage_entries,omitempty"`
	Reason              string                       `json:"reason,omitempty"`
	DurationMs          uint64                       `json:"duration_ms"`
	Kind                string                       `json:"kind"`
}

// FixedFields lists the keys whose value the schema fixes for a SessionCompacted.
func (SessionCompacted) FixedFields() map[string]string {
	return map[string]string{"type": "executed", "kind": "session_compact"}
}

// RequiredFields lists the keys a SessionCompacted must carry.
func (SessionCompacted) RequiredFields() []string {
	return []string{"type", "command_id", "runner_id", "compact_id", "execution_context_key", "outcome", "duration_ms", "kind"}
}

// ProviderPrepared mirrors the ProviderPrepared schema shape.
type ProviderPrepared struct {
	Type                string `json:"type"`
	CommandID           string `json:"command_id"`
	RunnerID            string `json:"runner_id"`
	PrepareID           string `json:"prepare_id"`
	ExecutionContextKey string `json:"execution_context_key"`
	Outcome             string `json:"outcome"`
	Reason              string `json:"reason,omitempty"`
	DurationMs          uint64 `json:"duration_ms"`
	Target              string `json:"target"`
}

// FixedFields lists the keys whose value the schema fixes for a ProviderPrepared.
func (ProviderPrepared) FixedFields() map[string]string {
	return map[string]string{"type": "prepared", "target": "provider"}
}

// RequiredFields lists the keys a ProviderPrepared must carry.
func (ProviderPrepared) RequiredFields() []string {
	return []string{"type", "command_id", "runner_id", "prepare_id", "execution_context_key", "outcome", "duration_ms", "target"}
}

// RunPlanStep mirrors the RunPlanStep schema shape.
type RunPlanStep struct {
	Content string `json:"content"`
	Status  string `json:"status"`
}

// FixedFields lists the keys whose value the schema fixes for a RunPlanStep.
func (RunPlanStep) FixedFields() map[string]string { return nil }

// RequiredFields lists the keys a RunPlanStep must carry.
func (RunPlanStep) RequiredFields() []string { return []string{"content", "status"} }

// RunActivityProgress mirrors the RunActivityProgress schema shape.
type RunActivityProgress struct {
	Done    *uint64 `json:"done,omitempty"`
	Total   *uint64 `json:"total,omitempty"`
	Cached  *uint64 `json:"cached,omitempty"`
	Percent *uint64 `json:"percent,omitempty"`
}

// FixedFields lists the keys whose value the schema fixes for a RunActivityProgress.
func (RunActivityProgress) FixedFields() map[string]string { return nil }

// RequiredFields lists the keys a RunActivityProgress must carry.
func (RunActivityProgress) RequiredFields() []string { return nil }

// RunActivityContentBlock mirrors the RunActivityContentBlock schema shape.
type RunActivityContentBlock struct {
	Format  string `json:"format"`
	Label   string `json:"label,omitempty"`
	Content string `json:"content"`
}

// FixedFields lists the keys whose value the schema fixes for a RunActivityContentBlock.
func (RunActivityContentBlock) FixedFields() map[string]string { return nil }

// RequiredFields lists the keys a RunActivityContentBlock must carry.
func (RunActivityContentBlock) RequiredFields() []string { return []string{"format", "content"} }

// OperationEvent mirrors the OperationEvent schema shape.
type OperationEvent struct {
	ProtocolVersion     string          `json:"protocol_version"`
	HostAccess          string          `json:"host_access"`
	ExecutionContextKey string          `json:"execution_context_key"`
	RuntimeInstanceID   string          `json:"runtime_instance_id"`
	ContextViewRef      ContextViewRef  `json:"context_view_ref"`
	TenantID            string          `json:"tenant_id"`
	RegistrationID      string          `json:"registration_id"`
	AssignmentRevision  uint64          `json:"assignment_revision"`
	RunnerID            string          `json:"runner_id"`
	AgentID             string          `json:"agent_id"`
	OperationID         string          `json:"operation_id"`
	ConnectionEpoch     uint64          `json:"connection_epoch"`
	RunnerRevision      uint64          `json:"runner_revision"`
	Generation          uint64          `json:"generation"`
	ExecutionLeaseID    string          `json:"execution_lease_id"`
	WorkspaceGrantID    string          `json:"workspace_grant_id"`
	RuntimeType         string          `json:"runtime_type"`
	Type                string          `json:"type"`
	Seq                 uint64          `json:"seq"`
	Event               json.RawMessage `json:"event"`
}

// FixedFields lists the keys whose value the schema fixes for a OperationEvent.
func (OperationEvent) FixedFields() map[string]string {
	return map[string]string{"protocol_version": "2", "host_access": "trusted", "type": "operation.event"}
}

// RequiredFields lists the keys a OperationEvent must carry.
func (OperationEvent) RequiredFields() []string {
	return []string{"protocol_version", "host_access", "execution_context_key", "runtime_instance_id", "context_view_ref", "tenant_id", "registration_id", "assignment_revision", "runner_id", "agent_id", "operation_id", "connection_epoch", "runner_revision", "generation", "execution_lease_id", "workspace_grant_id", "runtime_type", "type", "seq", "event"}
}

// OperationInputAck mirrors the OperationInputAck schema shape.
type OperationInputAck struct {
	ProtocolVersion     string         `json:"protocol_version"`
	HostAccess          string         `json:"host_access"`
	ExecutionContextKey string         `json:"execution_context_key"`
	RuntimeInstanceID   string         `json:"runtime_instance_id"`
	ContextViewRef      ContextViewRef `json:"context_view_ref"`
	TenantID            string         `json:"tenant_id"`
	RegistrationID      string         `json:"registration_id"`
	AssignmentRevision  uint64         `json:"assignment_revision"`
	RunnerID            string         `json:"runner_id"`
	AgentID             string         `json:"agent_id"`
	OperationID         string         `json:"operation_id"`
	ConnectionEpoch     uint64         `json:"connection_epoch"`
	RunnerRevision      uint64         `json:"runner_revision"`
	Generation          uint64         `json:"generation"`
	ExecutionLeaseID    string         `json:"execution_lease_id"`
	WorkspaceGrantID    string         `json:"workspace_grant_id"`
	RuntimeType         string         `json:"runtime_type"`
	Type                string         `json:"type"`
	Seq                 uint64         `json:"seq"`
	CommandID           string         `json:"command_id"`
	TurnID              string         `json:"turn_id"`
	Outcome             string         `json:"outcome"`
}

// FixedFields lists the keys whose value the schema fixes for a OperationInputAck.
func (OperationInputAck) FixedFields() map[string]string {
	return map[string]string{"protocol_version": "2", "host_access": "trusted", "type": "operation.input_result", "outcome": "accepted"}
}

// RequiredFields lists the keys a OperationInputAck must carry.
func (OperationInputAck) RequiredFields() []string {
	return []string{"protocol_version", "host_access", "execution_context_key", "runtime_instance_id", "context_view_ref", "tenant_id", "registration_id", "assignment_revision", "runner_id", "agent_id", "operation_id", "connection_epoch", "runner_revision", "generation", "execution_lease_id", "workspace_grant_id", "runtime_type", "type", "seq", "command_id", "turn_id", "outcome"}
}

// OperationInputClosed mirrors the OperationInputClosed schema shape.
type OperationInputClosed struct {
	ProtocolVersion     string         `json:"protocol_version"`
	HostAccess          string         `json:"host_access"`
	ExecutionContextKey string         `json:"execution_context_key"`
	RuntimeInstanceID   string         `json:"runtime_instance_id"`
	ContextViewRef      ContextViewRef `json:"context_view_ref"`
	TenantID            string         `json:"tenant_id"`
	RegistrationID      string         `json:"registration_id"`
	AssignmentRevision  uint64         `json:"assignment_revision"`
	RunnerID            string         `json:"runner_id"`
	AgentID             string         `json:"agent_id"`
	OperationID         string         `json:"operation_id"`
	ConnectionEpoch     uint64         `json:"connection_epoch"`
	RunnerRevision      uint64         `json:"runner_revision"`
	Generation          uint64         `json:"generation"`
	ExecutionLeaseID    string         `json:"execution_lease_id"`
	WorkspaceGrantID    string         `json:"workspace_grant_id"`
	RuntimeType         string         `json:"runtime_type"`
	Type                string         `json:"type"`
	CommandID           string         `json:"command_id"`
	ExpectedTurnID      string         `json:"expected_turn_id"`
	Effect              string         `json:"effect"`
	Outcome             string         `json:"outcome"`
}

// FixedFields lists the keys whose value the schema fixes for a OperationInputClosed.
func (OperationInputClosed) FixedFields() map[string]string {
	return map[string]string{"protocol_version": "2", "host_access": "trusted", "type": "operation.input_result", "outcome": "closed"}
}

// RequiredFields lists the keys a OperationInputClosed must carry.
func (OperationInputClosed) RequiredFields() []string {
	return []string{"protocol_version", "host_access", "execution_context_key", "runtime_instance_id", "context_view_ref", "tenant_id", "registration_id", "assignment_revision", "runner_id", "agent_id", "operation_id", "connection_epoch", "runner_revision", "generation", "execution_lease_id", "workspace_grant_id", "runtime_type", "type", "command_id", "expected_turn_id", "effect", "outcome"}
}

// OperationInputRejected mirrors the OperationInputRejected schema shape.
type OperationInputRejected struct {
	ProtocolVersion     string         `json:"protocol_version"`
	HostAccess          string         `json:"host_access"`
	ExecutionContextKey string         `json:"execution_context_key"`
	RuntimeInstanceID   string         `json:"runtime_instance_id"`
	ContextViewRef      ContextViewRef `json:"context_view_ref"`
	TenantID            string         `json:"tenant_id"`
	RegistrationID      string         `json:"registration_id"`
	AssignmentRevision  uint64         `json:"assignment_revision"`
	RunnerID            string         `json:"runner_id"`
	AgentID             string         `json:"agent_id"`
	OperationID         string         `json:"operation_id"`
	ConnectionEpoch     uint64         `json:"connection_epoch"`
	RunnerRevision      uint64         `json:"runner_revision"`
	Generation          uint64         `json:"generation"`
	ExecutionLeaseID    string         `json:"execution_lease_id"`
	WorkspaceGrantID    string         `json:"workspace_grant_id"`
	RuntimeType         string         `json:"runtime_type"`
	Type                string         `json:"type"`
	Seq                 uint64         `json:"seq"`
	CommandID           string         `json:"command_id"`
	ExpectedTurnID      string         `json:"expected_turn_id"`
	ActualTurnID        string         `json:"actual_turn_id,omitempty"`
	Effect              string         `json:"effect"`
	Reason              string         `json:"reason"`
	Message             string         `json:"message"`
	Outcome             string         `json:"outcome"`
}

// FixedFields lists the keys whose value the schema fixes for a OperationInputRejected.
func (OperationInputRejected) FixedFields() map[string]string {
	return map[string]string{"protocol_version": "2", "host_access": "trusted", "type": "operation.input_result", "outcome": "rejected"}
}

// RequiredFields lists the keys a OperationInputRejected must carry.
func (OperationInputRejected) RequiredFields() []string {
	return []string{"protocol_version", "host_access", "execution_context_key", "runtime_instance_id", "context_view_ref", "tenant_id", "registration_id", "assignment_revision", "runner_id", "agent_id", "operation_id", "connection_epoch", "runner_revision", "generation", "execution_lease_id", "workspace_grant_id", "runtime_type", "type", "seq", "command_id", "expected_turn_id", "effect", "reason", "message", "outcome"}
}

// RunUsageItem mirrors the RunUsageItem schema shape.
type RunUsageItem struct {
	Input           uint64          `json:"input"`
	CacheRead       uint64          `json:"cache_read"`
	CacheWrite      uint64          `json:"cache_write"`
	Output          uint64          `json:"output"`
	Reasoning       *uint64         `json:"reasoning,omitempty"`
	Model           string          `json:"model"`
	Provider        string          `json:"provider"`
	Last            *RunTokenCounts `json:"last,omitempty"`
	CompactionCount *uint64         `json:"compaction_count,omitempty"`
}

// FixedFields lists the keys whose value the schema fixes for a RunUsageItem.
func (RunUsageItem) FixedFields() map[string]string { return nil }

// RequiredFields lists the keys a RunUsageItem must carry.
func (RunUsageItem) RequiredFields() []string {
	return []string{"input", "cache_read", "cache_write", "output", "model", "provider"}
}

// RunResult mirrors the RunResult schema shape.
type RunResult struct {
	Type                string                   `json:"type"`
	FinalResponse       string                   `json:"final_response"`
	Session             json.RawMessage          `json:"session"`
	NativeResume        *NativeResumeMeasurement `json:"native_resume,omitempty"`
	PrepareNativeResume *NativeResumeMeasurement `json:"prepare_native_resume,omitempty"`
	Usage               []RunUsageItem           `json:"usage,omitempty"`
}

// FixedFields lists the keys whose value the schema fixes for a RunResult.
func (RunResult) FixedFields() map[string]string { return map[string]string{"type": "run"} }

// RequiredFields lists the keys a RunResult must carry.
func (RunResult) RequiredFields() []string { return []string{"type", "final_response", "session"} }

// OperationCompleted mirrors the OperationCompleted schema shape.
type OperationCompleted struct {
	ProtocolVersion     string          `json:"protocol_version"`
	HostAccess          string          `json:"host_access"`
	ExecutionContextKey string          `json:"execution_context_key"`
	RuntimeInstanceID   string          `json:"runtime_instance_id"`
	ContextViewRef      ContextViewRef  `json:"context_view_ref"`
	TenantID            string          `json:"tenant_id"`
	RegistrationID      string          `json:"registration_id"`
	AssignmentRevision  uint64          `json:"assignment_revision"`
	RunnerID            string          `json:"runner_id"`
	AgentID             string          `json:"agent_id"`
	OperationID         string          `json:"operation_id"`
	ConnectionEpoch     uint64          `json:"connection_epoch"`
	RunnerRevision      uint64          `json:"runner_revision"`
	Generation          uint64          `json:"generation"`
	ExecutionLeaseID    string          `json:"execution_lease_id"`
	WorkspaceGrantID    string          `json:"workspace_grant_id"`
	RuntimeType         string          `json:"runtime_type"`
	Type                string          `json:"type"`
	Seq                 uint64          `json:"seq"`
	Result              json.RawMessage `json:"result"`
}

// FixedFields lists the keys whose value the schema fixes for a OperationCompleted.
func (OperationCompleted) FixedFields() map[string]string {
	return map[string]string{"protocol_version": "2", "host_access": "trusted", "type": "operation.completed"}
}

// RequiredFields lists the keys a OperationCompleted must carry.
func (OperationCompleted) RequiredFields() []string {
	return []string{"protocol_version", "host_access", "execution_context_key", "runtime_instance_id", "context_view_ref", "tenant_id", "registration_id", "assignment_revision", "runner_id", "agent_id", "operation_id", "connection_epoch", "runner_revision", "generation", "execution_lease_id", "workspace_grant_id", "runtime_type", "type", "seq", "result"}
}

// RuntimeExecutionFailure mirrors the RuntimeExecutionFailure schema shape.
type RuntimeExecutionFailure struct {
	Code           string `json:"code"`
	RuntimeType    string `json:"runtime_type"`
	RuntimeVersion string `json:"runtime_version,omitempty"`
	Detail         string `json:"detail,omitempty"`
}

// FixedFields lists the keys whose value the schema fixes for a RuntimeExecutionFailure.
func (RuntimeExecutionFailure) FixedFields() map[string]string { return nil }

// RequiredFields lists the keys a RuntimeExecutionFailure must carry.
func (RuntimeExecutionFailure) RequiredFields() []string { return []string{"code", "runtime_type"} }

// RuntimeFailureDiagnostics mirrors the RuntimeFailureDiagnostics schema shape.
type RuntimeFailureDiagnostics struct {
	ExitCode   *int64  `json:"exitCode,omitempty"`
	Signal     string  `json:"signal,omitempty"`
	Code       string  `json:"code,omitempty"`
	StatusCode *uint64 `json:"statusCode,omitempty"`
}

// FixedFields lists the keys whose value the schema fixes for a RuntimeFailureDiagnostics.
func (RuntimeFailureDiagnostics) FixedFields() map[string]string { return nil }

// RequiredFields lists the keys a RuntimeFailureDiagnostics must carry.
func (RuntimeFailureDiagnostics) RequiredFields() []string { return nil }

// OperationFailedError mirrors the OperationFailedError schema shape.
type OperationFailedError struct {
	Code        string                     `json:"code"`
	Message     string                     `json:"message"`
	Retryable   bool                       `json:"retryable"`
	Failure     *RuntimeExecutionFailure   `json:"failure,omitempty"`
	Diagnostics *RuntimeFailureDiagnostics `json:"diagnostics,omitempty"`
}

// FixedFields lists the keys whose value the schema fixes for a OperationFailedError.
func (OperationFailedError) FixedFields() map[string]string { return nil }

// RequiredFields lists the keys a OperationFailedError must carry.
func (OperationFailedError) RequiredFields() []string {
	return []string{"code", "message", "retryable"}
}

// OperationFailed mirrors the OperationFailed schema shape.
type OperationFailed struct {
	ProtocolVersion     string                   `json:"protocol_version"`
	HostAccess          string                   `json:"host_access"`
	ExecutionContextKey string                   `json:"execution_context_key"`
	RuntimeInstanceID   string                   `json:"runtime_instance_id"`
	ContextViewRef      ContextViewRef           `json:"context_view_ref"`
	TenantID            string                   `json:"tenant_id"`
	RegistrationID      string                   `json:"registration_id"`
	AssignmentRevision  uint64                   `json:"assignment_revision"`
	RunnerID            string                   `json:"runner_id"`
	AgentID             string                   `json:"agent_id"`
	OperationID         string                   `json:"operation_id"`
	ConnectionEpoch     uint64                   `json:"connection_epoch"`
	RunnerRevision      uint64                   `json:"runner_revision"`
	Generation          uint64                   `json:"generation"`
	ExecutionLeaseID    string                   `json:"execution_lease_id"`
	WorkspaceGrantID    string                   `json:"workspace_grant_id"`
	RuntimeType         string                   `json:"runtime_type"`
	NativeResume        *NativeResumeMeasurement `json:"native_resume,omitempty"`
	PrepareNativeResume *NativeResumeMeasurement `json:"prepare_native_resume,omitempty"`
	Usage               []RunUsageItem           `json:"usage,omitempty"`
	Type                string                   `json:"type"`
	Seq                 uint64                   `json:"seq"`
	Stage               string                   `json:"stage,omitempty"`
	Error               OperationFailedError     `json:"error"`
}

// FixedFields lists the keys whose value the schema fixes for a OperationFailed.
func (OperationFailed) FixedFields() map[string]string {
	return map[string]string{"protocol_version": "2", "host_access": "trusted", "type": "operation.failed"}
}

// RequiredFields lists the keys a OperationFailed must carry.
func (OperationFailed) RequiredFields() []string {
	return []string{"protocol_version", "host_access", "execution_context_key", "runtime_instance_id", "context_view_ref", "tenant_id", "registration_id", "assignment_revision", "runner_id", "agent_id", "operation_id", "connection_epoch", "runner_revision", "generation", "execution_lease_id", "workspace_grant_id", "runtime_type", "type", "seq", "error"}
}

// OperationCancelled mirrors the OperationCancelled schema shape.
type OperationCancelled struct {
	ProtocolVersion     string                   `json:"protocol_version"`
	HostAccess          string                   `json:"host_access"`
	ExecutionContextKey string                   `json:"execution_context_key"`
	RuntimeInstanceID   string                   `json:"runtime_instance_id"`
	ContextViewRef      ContextViewRef           `json:"context_view_ref"`
	TenantID            string                   `json:"tenant_id"`
	RegistrationID      string                   `json:"registration_id"`
	AssignmentRevision  uint64                   `json:"assignment_revision"`
	RunnerID            string                   `json:"runner_id"`
	AgentID             string                   `json:"agent_id"`
	OperationID         string                   `json:"operation_id"`
	ConnectionEpoch     uint64                   `json:"connection_epoch"`
	RunnerRevision      uint64                   `json:"runner_revision"`
	Generation          uint64                   `json:"generation"`
	ExecutionLeaseID    string                   `json:"execution_lease_id"`
	WorkspaceGrantID    string                   `json:"workspace_grant_id"`
	RuntimeType         string                   `json:"runtime_type"`
	NativeResume        *NativeResumeMeasurement `json:"native_resume,omitempty"`
	PrepareNativeResume *NativeResumeMeasurement `json:"prepare_native_resume,omitempty"`
	Usage               []RunUsageItem           `json:"usage,omitempty"`
	Type                string                   `json:"type"`
	Seq                 uint64                   `json:"seq"`
	Reason              string                   `json:"reason"`
}

// FixedFields lists the keys whose value the schema fixes for a OperationCancelled.
func (OperationCancelled) FixedFields() map[string]string {
	return map[string]string{"protocol_version": "2", "host_access": "trusted", "type": "operation.cancelled"}
}

// RequiredFields lists the keys a OperationCancelled must carry.
func (OperationCancelled) RequiredFields() []string {
	return []string{"protocol_version", "host_access", "execution_context_key", "runtime_instance_id", "context_view_ref", "tenant_id", "registration_id", "assignment_revision", "runner_id", "agent_id", "operation_id", "connection_epoch", "runner_revision", "generation", "execution_lease_id", "workspace_grant_id", "runtime_type", "type", "seq", "reason"}
}

// ComputerToolCall mirrors the ComputerToolCall schema shape.
type ComputerToolCall struct {
	Type            string          `json:"type"`
	ProtocolVersion string          `json:"protocol_version"`
	CommandID       string          `json:"command_id"`
	RunnerID        string          `json:"runner_id"`
	ConnectionEpoch uint64          `json:"connection_epoch"`
	TenantID        string          `json:"tenant_id"`
	OwnerActorID    string          `json:"owner_actor_id"`
	AgentID         string          `json:"agent_id"`
	ToolSessionID   string          `json:"tool_session_id"`
	Server          string          `json:"server"`
	ToolName        string          `json:"tool_name"`
	Arguments       json.RawMessage `json:"arguments"`
	DeadlineMs      uint64          `json:"deadline_ms"`
	Kind            string          `json:"kind"`
}

// FixedFields lists the keys whose value the schema fixes for a ComputerToolCall.
func (ComputerToolCall) FixedFields() map[string]string {
	return map[string]string{"type": "execute", "protocol_version": "2", "kind": "computer_tool"}
}

// RequiredFields lists the keys a ComputerToolCall must carry.
func (ComputerToolCall) RequiredFields() []string {
	return []string{"type", "protocol_version", "command_id", "runner_id", "connection_epoch", "tenant_id", "owner_actor_id", "agent_id", "tool_session_id", "server", "tool_name", "arguments", "deadline_ms", "kind"}
}

// ComputerToolResult mirrors the ComputerToolResult schema shape.
type ComputerToolResult struct {
	Type            string          `json:"type"`
	ProtocolVersion string          `json:"protocol_version"`
	CommandID       string          `json:"command_id"`
	RunnerID        string          `json:"runner_id"`
	ConnectionEpoch uint64          `json:"connection_epoch"`
	TenantID        string          `json:"tenant_id"`
	OwnerActorID    string          `json:"owner_actor_id"`
	AgentID         string          `json:"agent_id"`
	Result          json.RawMessage `json:"result"`
	Kind            string          `json:"kind"`
}

// FixedFields lists the keys whose value the schema fixes for a ComputerToolResult.
func (ComputerToolResult) FixedFields() map[string]string {
	return map[string]string{"type": "executed", "protocol_version": "2", "kind": "computer_tool"}
}

// RequiredFields lists the keys a ComputerToolResult must carry.
func (ComputerToolResult) RequiredFields() []string {
	return []string{"type", "protocol_version", "command_id", "runner_id", "connection_epoch", "tenant_id", "owner_actor_id", "agent_id", "result", "kind"}
}

// LocalModelTelemetryProvenance mirrors the LocalModelTelemetryProvenance schema shape.
type LocalModelTelemetryProvenance struct {
	Engine      string `json:"engine"`
	Speed       string `json:"speed"`
	ContextFill string `json:"context_fill"`
	Gpu         string `json:"gpu"`
	Pcie        string `json:"pcie"`
	Cpu         string `json:"cpu"`
	Memory      string `json:"memory"`
	Disk        string `json:"disk"`
	Requests    string `json:"requests"`
}

// FixedFields lists the keys whose value the schema fixes for a LocalModelTelemetryProvenance.
func (LocalModelTelemetryProvenance) FixedFields() map[string]string { return nil }

// RequiredFields lists the keys a LocalModelTelemetryProvenance must carry.
func (LocalModelTelemetryProvenance) RequiredFields() []string {
	return []string{"engine", "speed", "context_fill", "gpu", "pcie", "cpu", "memory", "disk", "requests"}
}

// LocalModelTelemetryComputer mirrors the LocalModelTelemetryComputer schema shape.
type LocalModelTelemetryComputer struct {
	ID         string `json:"id"`
	Name       string `json:"name"`
	Os         string `json:"os"`
	Arch       string `json:"arch"`
	Status     string `json:"status"`
	LastSeenAt string `json:"last_seen_at,omitempty"`
}

// FixedFields lists the keys whose value the schema fixes for a LocalModelTelemetryComputer.
func (LocalModelTelemetryComputer) FixedFields() map[string]string { return nil }

// RequiredFields lists the keys a LocalModelTelemetryComputer must carry.
func (LocalModelTelemetryComputer) RequiredFields() []string {
	return []string{"id", "name", "os", "arch", "status"}
}

// LocalModelTelemetryActiveModel mirrors the LocalModelTelemetryActiveModel schema shape.
type LocalModelTelemetryActiveModel struct {
	ID              string   `json:"id"`
	Name            string   `json:"name"`
	DisplayName     string   `json:"display_name,omitempty"`
	Quant           string   `json:"quant,omitempty"`
	Engine          string   `json:"engine"`
	EngineVersion   string   `json:"engine_version,omitempty"`
	ContextTokens   uint64   `json:"context_tokens"`
	TotalSlots      *uint64  `json:"total_slots,omitempty"`
	ActiveSlots     *uint64  `json:"active_slots,omitempty"`
	QueuedRequests  uint64   `json:"queued_requests"`
	Phase           string   `json:"phase,omitempty"`
	PromptTokens    *uint64  `json:"prompt_tokens,omitempty"`
	PromptRead      *uint64  `json:"prompt_read,omitempty"`
	PromptTotal     *uint64  `json:"prompt_total,omitempty"`
	GeneratedTokens *uint64  `json:"generated_tokens,omitempty"`
	MaxTokens       *uint64  `json:"max_tokens,omitempty"`
	ElapsedS        *float64 `json:"elapsed_s,omitempty"`
	ReusedTokens    *uint64  `json:"reused_tokens,omitempty"`
	ExpertSlots     *uint64  `json:"expert_slots,omitempty"`
	ExpertCacheMib  *float64 `json:"expert_cache_mib,omitempty"`
}

// FixedFields lists the keys whose value the schema fixes for a LocalModelTelemetryActiveModel.
func (LocalModelTelemetryActiveModel) FixedFields() map[string]string { return nil }

// RequiredFields lists the keys a LocalModelTelemetryActiveModel must carry.
func (LocalModelTelemetryActiveModel) RequiredFields() []string {
	return []string{"id", "name", "engine", "context_tokens", "queued_requests"}
}

// LocalModelTelemetryLoadedModel mirrors the LocalModelTelemetryLoadedModel schema shape.
type LocalModelTelemetryLoadedModel struct {
	ID             string  `json:"id"`
	Name           string  `json:"name"`
	Role           string  `json:"role"`
	Engine         string  `json:"engine,omitempty"`
	State          string  `json:"state"`
	MemoryBytes    *uint64 `json:"memory_bytes,omitempty"`
	ActiveRequests *uint64 `json:"active_requests,omitempty"`
}

// FixedFields lists the keys whose value the schema fixes for a LocalModelTelemetryLoadedModel.
func (LocalModelTelemetryLoadedModel) FixedFields() map[string]string { return nil }

// RequiredFields lists the keys a LocalModelTelemetryLoadedModel must carry.
func (LocalModelTelemetryLoadedModel) RequiredFields() []string {
	return []string{"id", "name", "role", "state"}
}

// LocalModelTelemetrySpeed mirrors the LocalModelTelemetrySpeed schema shape.
type LocalModelTelemetrySpeed struct {
	DecodeNowTokS             *float64 `json:"decode_now_tok_s,omitempty"`
	DecodeAvgTokS             *float64 `json:"decode_avg_tok_s,omitempty"`
	DecodeMinTokS             *float64 `json:"decode_min_tok_s,omitempty"`
	DecodeMaxTokS             *float64 `json:"decode_max_tok_s,omitempty"`
	PrefillNowTokS            *float64 `json:"prefill_now_tok_s,omitempty"`
	PrefillAvgTokS            *float64 `json:"prefill_avg_tok_s,omitempty"`
	PrefillMinTokS            *float64 `json:"prefill_min_tok_s,omitempty"`
	PrefillMaxTokS            *float64 `json:"prefill_max_tok_s,omitempty"`
	EffectiveBandwidthGbS     *float64 `json:"effective_bandwidth_gb_s,omitempty"`
	MemoryBandwidthCeilingGbS *float64 `json:"memory_bandwidth_ceiling_gb_s,omitempty"`
	BandwidthUtilizationPct   *float64 `json:"bandwidth_utilization_pct,omitempty"`
}

// FixedFields lists the keys whose value the schema fixes for a LocalModelTelemetrySpeed.
func (LocalModelTelemetrySpeed) FixedFields() map[string]string { return nil }

// RequiredFields lists the keys a LocalModelTelemetrySpeed must carry.
func (LocalModelTelemetrySpeed) RequiredFields() []string { return nil }

// LocalModelTelemetrySessionTotals mirrors the LocalModelTelemetrySessionTotals schema shape.
type LocalModelTelemetrySessionTotals struct {
	SinceUnixMs         *uint64  `json:"since_unix_ms,omitempty"`
	Requests            uint64   `json:"requests"`
	PromptTokens        uint64   `json:"prompt_tokens"`
	ReusedTokens        uint64   `json:"reused_tokens"`
	OutputTokens        uint64   `json:"output_tokens"`
	PromptMs            float64  `json:"prompt_ms"`
	DecodeMs            float64  `json:"decode_ms"`
	PromptReusedPct     *float64 `json:"prompt_reused_pct,omitempty"`
	AvgPromptTokens     *float64 `json:"avg_prompt_tokens,omitempty"`
	AvgOutputTokens     *float64 `json:"avg_output_tokens,omitempty"`
	EstimatedTimeSavedS *float64 `json:"estimated_time_saved_s,omitempty"`
}

// FixedFields lists the keys whose value the schema fixes for a LocalModelTelemetrySessionTotals.
func (LocalModelTelemetrySessionTotals) FixedFields() map[string]string { return nil }

// RequiredFields lists the keys a LocalModelTelemetrySessionTotals must carry.
func (LocalModelTelemetrySessionTotals) RequiredFields() []string {
	return []string{"requests", "prompt_tokens", "reused_tokens", "output_tokens", "prompt_ms", "decode_ms"}
}

// LocalModelTelemetryContextFill mirrors the LocalModelTelemetryContextFill schema shape.
type LocalModelTelemetryContextFill struct {
	TotalTokens    uint64  `json:"total_tokens"`
	CachedTokens   uint64  `json:"cached_tokens"`
	ReadingTokens  uint64  `json:"reading_tokens"`
	AnswerTokens   uint64  `json:"answer_tokens"`
	FreeTokens     uint64  `json:"free_tokens"`
	UtilizationPct float64 `json:"utilization_pct"`
	Source         string  `json:"source"`
}

// FixedFields lists the keys whose value the schema fixes for a LocalModelTelemetryContextFill.
func (LocalModelTelemetryContextFill) FixedFields() map[string]string { return nil }

// RequiredFields lists the keys a LocalModelTelemetryContextFill must carry.
func (LocalModelTelemetryContextFill) RequiredFields() []string {
	return []string{"total_tokens", "cached_tokens", "reading_tokens", "answer_tokens", "free_tokens", "utilization_pct", "source"}
}

// LocalModelTelemetryGpuDevice mirrors the LocalModelTelemetryGpuDevice schema shape.
type LocalModelTelemetryGpuDevice struct {
	Index         uint64   `json:"index"`
	Name          string   `json:"name,omitempty"`
	UtilPct       *float64 `json:"util_pct,omitempty"`
	MemUsedBytes  *uint64  `json:"mem_used_bytes,omitempty"`
	MemTotalBytes *uint64  `json:"mem_total_bytes,omitempty"`
	TempC         *float64 `json:"temp_c,omitempty"`
	PowerW        *float64 `json:"power_w,omitempty"`
	PowerLimitW   *float64 `json:"power_limit_w,omitempty"`
}

// FixedFields lists the keys whose value the schema fixes for a LocalModelTelemetryGpuDevice.
func (LocalModelTelemetryGpuDevice) FixedFields() map[string]string { return nil }

// RequiredFields lists the keys a LocalModelTelemetryGpuDevice must carry.
func (LocalModelTelemetryGpuDevice) RequiredFields() []string { return []string{"index"} }

// LocalModelTelemetryGpu mirrors the LocalModelTelemetryGpu schema shape.
type LocalModelTelemetryGpu struct {
	Name                 string                         `json:"name,omitempty"`
	Count                uint64                         `json:"count"`
	UtilPct              *float64                       `json:"util_pct,omitempty"`
	MemUsedBytes         *uint64                        `json:"mem_used_bytes,omitempty"`
	MemTotalBytes        *uint64                        `json:"mem_total_bytes,omitempty"`
	TempC                *float64                       `json:"temp_c,omitempty"`
	TempWorkingAvgC      *float64                       `json:"temp_working_avg_c,omitempty"`
	PowerW               *float64                       `json:"power_w,omitempty"`
	PowerLimitW          *float64                       `json:"power_limit_w,omitempty"`
	PowerWorkingAvgW     *float64                       `json:"power_working_avg_w,omitempty"`
	ExpertsCached        *uint64                        `json:"experts_cached,omitempty"`
	ExpertCacheBytes     *uint64                        `json:"expert_cache_bytes,omitempty"`
	ExpertCacheHitPct    *float64                       `json:"expert_cache_hit_pct,omitempty"`
	WddmSharedSpillBytes *uint64                        `json:"wddm_shared_spill_bytes,omitempty"`
	Note                 string                         `json:"note,omitempty"`
	Gpus                 []LocalModelTelemetryGpuDevice `json:"gpus,omitempty"`
}

// FixedFields lists the keys whose value the schema fixes for a LocalModelTelemetryGpu.
func (LocalModelTelemetryGpu) FixedFields() map[string]string { return nil }

// RequiredFields lists the keys a LocalModelTelemetryGpu must carry.
func (LocalModelTelemetryGpu) RequiredFields() []string { return []string{"count"} }

// LocalModelTelemetryPcie mirrors the LocalModelTelemetryPcie schema shape.
type LocalModelTelemetryPcie struct {
	Gen            *uint64  `json:"gen,omitempty"`
	GenMax         *uint64  `json:"gen_max,omitempty"`
	Width          *uint64  `json:"width,omitempty"`
	WidthMax       *uint64  `json:"width_max,omitempty"`
	RxMbS          *float64 `json:"rx_mb_s,omitempty"`
	TxMbS          *float64 `json:"tx_mb_s,omitempty"`
	PcieSharePct   *float64 `json:"pcie_share_pct,omitempty"`
	BottleneckCard string   `json:"bottleneck_card,omitempty"`
}

// FixedFields lists the keys whose value the schema fixes for a LocalModelTelemetryPcie.
func (LocalModelTelemetryPcie) FixedFields() map[string]string { return nil }

// RequiredFields lists the keys a LocalModelTelemetryPcie must carry.
func (LocalModelTelemetryPcie) RequiredFields() []string { return nil }

// LocalModelTelemetryCpu mirrors the LocalModelTelemetryCpu schema shape.
type LocalModelTelemetryCpu struct {
	UtilPct        *float64 `json:"util_pct,omitempty"`
	PhysicalCores  *uint64  `json:"physical_cores,omitempty"`
	LogicalThreads *uint64  `json:"logical_threads,omitempty"`
	Name           string   `json:"name,omitempty"`
}

// FixedFields lists the keys whose value the schema fixes for a LocalModelTelemetryCpu.
func (LocalModelTelemetryCpu) FixedFields() map[string]string { return nil }

// RequiredFields lists the keys a LocalModelTelemetryCpu must carry.
func (LocalModelTelemetryCpu) RequiredFields() []string { return nil }

// LocalModelTelemetryMemory mirrors the LocalModelTelemetryMemory schema shape.
type LocalModelTelemetryMemory struct {
	RamUsedBytes   *uint64 `json:"ram_used_bytes,omitempty"`
	RamTotalBytes  *uint64 `json:"ram_total_bytes,omitempty"`
	SwapUsedBytes  *uint64 `json:"swap_used_bytes,omitempty"`
	SwapTotalBytes *uint64 `json:"swap_total_bytes,omitempty"`
	Pressure       string  `json:"pressure"`
}

// FixedFields lists the keys whose value the schema fixes for a LocalModelTelemetryMemory.
func (LocalModelTelemetryMemory) FixedFields() map[string]string { return nil }

// RequiredFields lists the keys a LocalModelTelemetryMemory must carry.
func (LocalModelTelemetryMemory) RequiredFields() []string { return []string{"pressure"} }

// LocalModelTelemetryDisk mirrors the LocalModelTelemetryDisk schema shape.
type LocalModelTelemetryDisk struct {
	ReadMbS  *float64 `json:"read_mb_s,omitempty"`
	WriteMbS *float64 `json:"write_mb_s,omitempty"`
}

// FixedFields lists the keys whose value the schema fixes for a LocalModelTelemetryDisk.
func (LocalModelTelemetryDisk) FixedFields() map[string]string { return nil }

// RequiredFields lists the keys a LocalModelTelemetryDisk must carry.
func (LocalModelTelemetryDisk) RequiredFields() []string { return nil }

// LocalModelTelemetryHardware mirrors the LocalModelTelemetryHardware schema shape.
type LocalModelTelemetryHardware struct {
	UnifiedMemory bool                      `json:"unified_memory"`
	Gpu           LocalModelTelemetryGpu    `json:"gpu"`
	Pcie          *LocalModelTelemetryPcie  `json:"pcie,omitempty"`
	Cpu           LocalModelTelemetryCpu    `json:"cpu"`
	Memory        LocalModelTelemetryMemory `json:"memory"`
	Disk          LocalModelTelemetryDisk   `json:"disk"`
}

// FixedFields lists the keys whose value the schema fixes for a LocalModelTelemetryHardware.
func (LocalModelTelemetryHardware) FixedFields() map[string]string { return nil }

// RequiredFields lists the keys a LocalModelTelemetryHardware must carry.
func (LocalModelTelemetryHardware) RequiredFields() []string {
	return []string{"unified_memory", "gpu", "cpu", "memory", "disk"}
}

// LocalModelTelemetryBottleneckDetails mirrors the LocalModelTelemetryBottleneckDetails schema shape.
type LocalModelTelemetryBottleneckDetails struct {
	SwapGib        *float64 `json:"swap_gib,omitempty"`
	RamPct         *float64 `json:"ram_pct,omitempty"`
	MemoryPressure string   `json:"memory_pressure,omitempty"`
	DiskReadMbS    *float64 `json:"disk_read_mb_s,omitempty"`
	GpuUtilPct     *float64 `json:"gpu_util_pct,omitempty"`
	TokS           *float64 `json:"tok_s,omitempty"`
	PrefillTokS    *float64 `json:"prefill_tok_s,omitempty"`
	PromptRead     *uint64  `json:"prompt_read,omitempty"`
	PromptTotal    *uint64  `json:"prompt_total,omitempty"`
	ReusedTokens   *uint64  `json:"reused_tokens,omitempty"`
	QueuedRequests *uint64  `json:"queued_requests,omitempty"`
}

// FixedFields lists the keys whose value the schema fixes for a LocalModelTelemetryBottleneckDetails.
func (LocalModelTelemetryBottleneckDetails) FixedFields() map[string]string { return nil }

// RequiredFields lists the keys a LocalModelTelemetryBottleneckDetails must carry.
func (LocalModelTelemetryBottleneckDetails) RequiredFields() []string { return nil }

// LocalModelTelemetryBottleneck mirrors the LocalModelTelemetryBottleneck schema shape.
type LocalModelTelemetryBottleneck struct {
	Code     string                                `json:"code"`
	Severity string                                `json:"severity"`
	Summary  string                                `json:"summary"`
	Details  *LocalModelTelemetryBottleneckDetails `json:"details,omitempty"`
}

// FixedFields lists the keys whose value the schema fixes for a LocalModelTelemetryBottleneck.
func (LocalModelTelemetryBottleneck) FixedFields() map[string]string { return nil }

// RequiredFields lists the keys a LocalModelTelemetryBottleneck must carry.
func (LocalModelTelemetryBottleneck) RequiredFields() []string {
	return []string{"code", "severity", "summary"}
}

// LocalModelTelemetryHistory mirrors the LocalModelTelemetryHistory schema shape.
type LocalModelTelemetryHistory struct {
	DecodeTokS    []json.RawMessage `json:"decode_tok_s"`
	PrefillTokS   []json.RawMessage `json:"prefill_tok_s"`
	GpuUtilPct    []json.RawMessage `json:"gpu_util_pct"`
	VramUsedBytes []json.RawMessage `json:"vram_used_bytes"`
	GpuTempC      []json.RawMessage `json:"gpu_temp_c"`
	GpuPowerW     []json.RawMessage `json:"gpu_power_w"`
	PcieRxMbS     []json.RawMessage `json:"pcie_rx_mb_s"`
	CpuUtilPct    []json.RawMessage `json:"cpu_util_pct"`
	DiskReadMbS   []json.RawMessage `json:"disk_read_mb_s"`
	RamUsedBytes  []json.RawMessage `json:"ram_used_bytes"`
}

// FixedFields lists the keys whose value the schema fixes for a LocalModelTelemetryHistory.
func (LocalModelTelemetryHistory) FixedFields() map[string]string { return nil }

// RequiredFields lists the keys a LocalModelTelemetryHistory must carry.
func (LocalModelTelemetryHistory) RequiredFields() []string {
	return []string{"decode_tok_s", "prefill_tok_s", "gpu_util_pct", "vram_used_bytes", "gpu_temp_c", "gpu_power_w", "pcie_rx_mb_s", "cpu_util_pct", "disk_read_mb_s", "ram_used_bytes"}
}

// LocalModelTelemetryRecentRequest mirrors the LocalModelTelemetryRecentRequest schema shape.
type LocalModelTelemetryRecentRequest struct {
	ID              string   `json:"id"`
	StartedAtUnixMs uint64   `json:"started_at_unix_ms"`
	DurationS       float64  `json:"duration_s"`
	Status          string   `json:"status"`
	Model           string   `json:"model,omitempty"`
	Engine          string   `json:"engine,omitempty"`
	PromptTokens    uint64   `json:"prompt_tokens"`
	ReusedTokens    uint64   `json:"reused_tokens"`
	OutputTokens    uint64   `json:"output_tokens"`
	TtftMs          *float64 `json:"ttft_ms,omitempty"`
	PrefillTokS     *float64 `json:"prefill_tok_s,omitempty"`
	DecodeTokS      *float64 `json:"decode_tok_s,omitempty"`
	VramHitRatePct  *float64 `json:"vram_hit_rate_pct,omitempty"`
	PcieSharePct    *float64 `json:"pcie_share_pct,omitempty"`
	AgentID         string   `json:"agent_id,omitempty"`
	AgentName       string   `json:"agent_name,omitempty"`
	RoomID          string   `json:"room_id,omitempty"`
	RoomName        string   `json:"room_name,omitempty"`
	SourceKind      string   `json:"source_kind,omitempty"`
}

// FixedFields lists the keys whose value the schema fixes for a LocalModelTelemetryRecentRequest.
func (LocalModelTelemetryRecentRequest) FixedFields() map[string]string { return nil }

// RequiredFields lists the keys a LocalModelTelemetryRecentRequest must carry.
func (LocalModelTelemetryRecentRequest) RequiredFields() []string {
	return []string{"id", "started_at_unix_ms", "duration_s", "status", "prompt_tokens", "reused_tokens", "output_tokens"}
}

// LocalModelTelemetryConversationCache mirrors the LocalModelTelemetryConversationCache schema shape.
type LocalModelTelemetryConversationCache struct {
	Enabled        bool     `json:"enabled"`
	BudgetMib      *float64 `json:"budget_mib,omitempty"`
	Slots          *uint64  `json:"slots,omitempty"`
	Parked         uint64   `json:"parked"`
	Bytes          uint64   `json:"bytes"`
	Evictions      uint64   `json:"evictions"`
	Parks          uint64   `json:"parks"`
	Restores       uint64   `json:"restores"`
	RequestsReused uint64   `json:"requests_reused"`
	TotalRequests  uint64   `json:"total_requests"`
}

// FixedFields lists the keys whose value the schema fixes for a LocalModelTelemetryConversationCache.
func (LocalModelTelemetryConversationCache) FixedFields() map[string]string { return nil }

// RequiredFields lists the keys a LocalModelTelemetryConversationCache must carry.
func (LocalModelTelemetryConversationCache) RequiredFields() []string {
	return []string{"enabled", "parked", "bytes", "evictions", "parks", "restores", "requests_reused", "total_requests"}
}

// LocalModelTelemetrySnapshot mirrors the LocalModelTelemetrySnapshot schema shape.
type LocalModelTelemetrySnapshot struct {
	SchemaVersion     string                                `json:"schema_version"`
	ObservedAt        string                                `json:"observed_at"`
	Computer          LocalModelTelemetryComputer           `json:"computer"`
	EngineState       string                                `json:"engine_state"`
	ActiveModel       *LocalModelTelemetryActiveModel       `json:"active_model,omitempty"`
	LoadedModels      []LocalModelTelemetryLoadedModel      `json:"loaded_models"`
	Speed             LocalModelTelemetrySpeed              `json:"speed"`
	SessionTotals     LocalModelTelemetrySessionTotals      `json:"session_totals"`
	ContextFill       LocalModelTelemetryContextFill        `json:"context_fill"`
	Hardware          LocalModelTelemetryHardware           `json:"hardware"`
	Bottleneck        LocalModelTelemetryBottleneck         `json:"bottleneck"`
	History           LocalModelTelemetryHistory            `json:"history"`
	RecentRequests    []LocalModelTelemetryRecentRequest    `json:"recent_requests"`
	ConversationCache *LocalModelTelemetryConversationCache `json:"conversation_cache,omitempty"`
	Provenance        LocalModelTelemetryProvenance         `json:"provenance"`
}

// FixedFields lists the keys whose value the schema fixes for a LocalModelTelemetrySnapshot.
func (LocalModelTelemetrySnapshot) FixedFields() map[string]string {
	return map[string]string{"schema_version": "2.0"}
}

// RequiredFields lists the keys a LocalModelTelemetrySnapshot must carry.
func (LocalModelTelemetrySnapshot) RequiredFields() []string {
	return []string{"schema_version", "observed_at", "computer", "engine_state", "loaded_models", "speed", "session_totals", "context_fill", "hardware", "bottleneck", "history", "recent_requests", "provenance"}
}

// SystemTelemetryUnavailableReason mirrors the SystemTelemetryUnavailableReason schema shape.
type SystemTelemetryUnavailableReason struct {
	Code   string `json:"code"`
	Detail string `json:"detail,omitempty"`
}

// FixedFields lists the keys whose value the schema fixes for a SystemTelemetryUnavailableReason.
func (SystemTelemetryUnavailableReason) FixedFields() map[string]string { return nil }

// RequiredFields lists the keys a SystemTelemetryUnavailableReason must carry.
func (SystemTelemetryUnavailableReason) RequiredFields() []string { return []string{"code"} }

// CapabilitySystemTelemetrySubscribe mirrors the CapabilitySystemTelemetrySubscribe schema shape.
type CapabilitySystemTelemetrySubscribe struct {
	Type            string  `json:"type"`
	ProtocolVersion string  `json:"protocol_version"`
	CommandID       string  `json:"command_id"`
	RunnerID        string  `json:"runner_id"`
	ConnectionEpoch uint64  `json:"connection_epoch"`
	LeaseTtlMs      uint64  `json:"lease_ttl_ms"`
	IntervalMs      *uint64 `json:"interval_ms,omitempty"`
}

// FixedFields lists the keys whose value the schema fixes for a CapabilitySystemTelemetrySubscribe.
func (CapabilitySystemTelemetrySubscribe) FixedFields() map[string]string {
	return map[string]string{"type": "capability.system_telemetry.subscribe", "protocol_version": "2"}
}

// RequiredFields lists the keys a CapabilitySystemTelemetrySubscribe must carry.
func (CapabilitySystemTelemetrySubscribe) RequiredFields() []string {
	return []string{"type", "protocol_version", "command_id", "runner_id", "connection_epoch", "lease_ttl_ms"}
}

// CapabilitySystemTelemetryUnsubscribe mirrors the CapabilitySystemTelemetryUnsubscribe schema shape.
type CapabilitySystemTelemetryUnsubscribe struct {
	Type            string `json:"type"`
	ProtocolVersion string `json:"protocol_version"`
	CommandID       string `json:"command_id"`
	RunnerID        string `json:"runner_id"`
	ConnectionEpoch uint64 `json:"connection_epoch"`
}

// FixedFields lists the keys whose value the schema fixes for a CapabilitySystemTelemetryUnsubscribe.
func (CapabilitySystemTelemetryUnsubscribe) FixedFields() map[string]string {
	return map[string]string{"type": "capability.system_telemetry.unsubscribe", "protocol_version": "2"}
}

// RequiredFields lists the keys a CapabilitySystemTelemetryUnsubscribe must carry.
func (CapabilitySystemTelemetryUnsubscribe) RequiredFields() []string {
	return []string{"type", "protocol_version", "command_id", "runner_id", "connection_epoch"}
}

// RunnerSystemTelemetry mirrors the RunnerSystemTelemetry schema shape.
type RunnerSystemTelemetry struct {
	Type            string                            `json:"type"`
	ProtocolVersion string                            `json:"protocol_version"`
	RunnerID        string                            `json:"runner_id"`
	ConnectionEpoch uint64                            `json:"connection_epoch"`
	SentAt          string                            `json:"sent_at"`
	Revision        uint64                            `json:"revision"`
	Status          string                            `json:"status"`
	Snapshot        *LocalModelTelemetrySnapshot      `json:"snapshot,omitempty"`
	Reason          *SystemTelemetryUnavailableReason `json:"reason,omitempty"`
}

// FixedFields lists the keys whose value the schema fixes for a RunnerSystemTelemetry.
func (RunnerSystemTelemetry) FixedFields() map[string]string {
	return map[string]string{"type": "runner.system_telemetry", "protocol_version": "2"}
}

// RequiredFields lists the keys a RunnerSystemTelemetry must carry.
func (RunnerSystemTelemetry) RequiredFields() []string {
	return []string{"type", "protocol_version", "runner_id", "connection_epoch", "sent_at", "revision", "status"}
}

// Shape is a generated message shape.
type Shape interface {
	RequiredFields() []string
	FixedFields() map[string]string
}

// Decode reads data into value, rejecting unknown and missing top-level keys
// and top-level values other than the ones the schema fixes.
func Decode(data []byte, value Shape) error {
	var keys map[string]json.RawMessage
	if err := json.Unmarshal(data, &keys); err != nil {
		return err
	}
	for _, key := range value.RequiredFields() {
		if raw, ok := keys[key]; !ok || string(raw) == "null" {
			return fmt.Errorf("%T requires %s", value, key)
		}
	}
	for key, want := range value.FixedFields() {
		var got string
		if raw, ok := keys[key]; ok && (json.Unmarshal(raw, &got) != nil || got != want) {
			return fmt.Errorf("%T requires %s %q", value, key, want)
		}
	}
	decoder := json.NewDecoder(bytes.NewReader(data))
	decoder.DisallowUnknownFields()
	return decoder.Decode(value)
}

// Discriminate names the shape of a frame among messages.
func Discriminate(data []byte, messages []Message) (Message, error) {
	var head map[string]json.RawMessage
	if err := json.Unmarshal(data, &head); err != nil {
		return Message{}, err
	}
	var frameType string
	if err := json.Unmarshal(head["type"], &frameType); err != nil {
		return Message{}, fmt.Errorf("frame type: %w", err)
	}
	for _, message := range messages {
		if message.Type != frameType {
			continue
		}
		matched := true
		for key, want := range message.Match {
			var value string
			if json.Unmarshal(head[key], &value) != nil || value != want {
				matched = false
			}
		}
		if matched {
			return message, nil
		}
	}
	return Message{}, fmt.Errorf("unknown Runner Gateway frame type %q", frameType)
}
