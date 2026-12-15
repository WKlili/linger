package app

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/gin-gonic/gin"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentregistry"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentruntimestate"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/ids"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/roomagent"
	"github.com/simplexai-labs/linger/contracts-go/teamhubinternal"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

type localModelRuntimeReader interface {
	GetLocalComputer(ctx context.Context, computerID string) (agentruntimestate.LocalComputer, error)
	LocalModels(ctx context.Context, tenantID, viewerID, computerID string) (agentruntimestate.LocalModelsRecord, error)
}

type localModelAgentController interface {
	BusyComputerModelAgents(ctx context.Context, tenantID, ownerActorID, computerID, targetPiModel string, includeLegacySentinel bool) ([]agentregistry.BusyComputerAgent, error)
	TerminateComputerModelWork(ctx context.Context, tenantID, ownerActorID, computerID, targetPiModel string, includeLegacySentinel bool) ([]agentruntimestate.TerminatedLocalRun, error)
}

func (a *App) localModelsReader() localModelRuntimeReader {
	if a.localModelRuntimeReader != nil {
		return a.localModelRuntimeReader
	}
	if a.agentRuntimeState != nil {
		return a.agentRuntimeState
	}
	return nil
}

func (a *App) localModelsAgents() localModelAgentController {
	if a.localModelAgents != nil {
		return a.localModelAgents
	}
	if a.agents != nil {
		return a.agents
	}
	return nil
}

// localModelActionLifetime bounds how long the Computer may take to accept
// an action; it matches the Agent Service's 30-second ack budget and stays
// inside HTTPGateway's local-models client timeout.
const (
	localModelActionLifetime     = 30 * time.Second
	maxLocalModelsSnapshotModels = 1024
)

// legacyLocalAgentTargetIndex returns the single library model index that a
// pre-direct-Pi `localmodels/localmodels-agent` Agent resolves to when the
// snapshot no longer exposes a literal `localmodels/localmodels-agent` entry.
func legacyLocalAgentTargetIndex(models []httpapi.LocalModel) int {
	loadedIndex := -1
	loadingIndex := -1
	idleIndex := -1
	for index, model := range models {
		if model.PiModel == nil {
			continue
		}
		normalized := agentregistry.NormalizeLocalPiModel(*model.PiModel)
		if normalized == agentregistry.LegacyLocalAgentPiModel {
			return -1
		}
		if !strings.HasPrefix(normalized, agentregistry.LocalPiProviderPrefix) {
			continue
		}
		switch model.State {
		case httpapi.LocalModelStateLoaded:
			if loadedIndex < 0 {
				loadedIndex = index
			}
		case httpapi.LocalModelStateLoading:
			if loadingIndex < 0 {
				loadingIndex = index
			}
		case httpapi.LocalModelStateIdle:
			if idleIndex < 0 {
				idleIndex = index
			}
		}
	}
	if loadedIndex >= 0 {
		return loadedIndex
	}
	if loadingIndex >= 0 {
		return loadingIndex
	}
	return idleIndex
}

var (
	localModelIDPattern                  = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._:-]{0,159}$`)
	localModelPoolIDPattern              = regexp.MustCompile(`^(gpu:(0|[1-9][0-9]{0,2})|system|unified)$`)
	localModelSourceURLPattern           = regexp.MustCompile(`^https://[A-Za-z0-9._~:/?#\[\]@!$&'()*+,;=%-]+$`)
	localModelGroupIDPattern             = regexp.MustCompile(`^[a-z0-9][a-z0-9._-]{0,119}$`)
	localModelBlockedReasonPattern       = regexp.MustCompile(`^[a-z0-9][a-z0-9._-]{0,63}$`)
	localModelSnapshotIDPattern          = regexp.MustCompile(`^[0-9a-f]{24,64}$`)
	localModelExternalAppIDPattern       = regexp.MustCompile(`^app_[0-9a-f]{16}$`)
	localModelExternalHolderTokenPattern = regexp.MustCompile(`^[a-z0-9][a-z0-9._-]{0,63}$`)
)

// localModelRefusalCodes maps the Computer's refusals a Human can act on to
// their own public code; every other refusal is LOCAL_MODEL_ACTION_FAILED.
var localModelRefusalCodes = map[string]httpapi.LocalModelsErrorCode{
	"TOOL_NOT_INSTALLED":         httpapi.LocalModelsErrorCodeLOCALMODELSUNAVAILABLE,
	"TOOL_FAILED":                httpapi.LocalModelsErrorCodeLOCALMODELSUNAVAILABLE,
	"MODEL_UNKNOWN":              httpapi.LocalModelsErrorCodeLOCALMODELUNKNOWN,
	"INVALID_STATE":              httpapi.LocalModelsErrorCodeLOCALMODELINVALIDSTATE,
	"JOB_RUNNING":                httpapi.LocalModelsErrorCodeLOCALMODELJOBRUNNING,
	"LOAD_NO_ROOM":               httpapi.LocalModelsErrorCodeLOCALMODELNOROOM,
	"MEMORY_INSUFFICIENT":        httpapi.LocalModelsErrorCodeLOCALMODELMEMORYINSUFFICIENT,
	"DISK_INSUFFICIENT":          httpapi.LocalModelsErrorCodeLOCALMODELDISKINSUFFICIENT,
	"PLATFORM_UNSUPPORTED":       httpapi.LocalModelsErrorCodeLOCALMODELPLATFORMUNSUPPORTED,
	"GPU_UNSUPPORTED":            httpapi.LocalModelsErrorCodeLOCALMODELGPUUNSUPPORTED,
	"DRIVER_UPDATE_REQUIRED":     httpapi.LocalModelsErrorCodeLOCALMODELDRIVERUPDATEREQUIRED,
	"RUNTIME_DEPENDENCY_MISSING": httpapi.LocalModelsErrorCodeLOCALMODELRUNTIMEDEPENDENCYMISSING,
	"ENGINE_UPGRADE_UNSUPPORTED": httpapi.LocalModelsErrorCodeENGINEUPGRADEUNSUPPORTED,
	"MODEL_BUSY":                 httpapi.LocalModelsErrorCodeMODELBUSY,
}

var localModelsErrorMessages = map[httpapi.LocalModelsErrorCode]string{
	httpapi.LocalModelsErrorCodeLOCALCOMPUTEROFFLINE:               "Local Computer is offline",
	httpapi.LocalModelsErrorCodeLOCALMODELACTIONFORBIDDEN:          "Only the Computer's owner can change its models",
	httpapi.LocalModelsErrorCodeLOCALMODELSUNAVAILABLE:             "The Computer has no usable model library",
	httpapi.LocalModelsErrorCodeLOCALMODELUNKNOWN:                  "The Computer does not know this model",
	httpapi.LocalModelsErrorCodeLOCALMODELINVALIDSTATE:             "The model cannot do that in its current state",
	httpapi.LocalModelsErrorCodeLOCALMODELJOBRUNNING:               "The Computer is already working on this model",
	httpapi.LocalModelsErrorCodeLOCALMODELNOROOM:                   "There is not enough free memory to load this model",
	httpapi.LocalModelsErrorCodeLOCALMODELMEMORYINSUFFICIENT:       "The Computer does not have enough memory for this model",
	httpapi.LocalModelsErrorCodeLOCALMODELDISKINSUFFICIENT:         "The Computer does not have enough disk space for this model",
	httpapi.LocalModelsErrorCodeLOCALMODELPLATFORMUNSUPPORTED:      "The model does not run on this Computer",
	httpapi.LocalModelsErrorCodeLOCALMODELGPUUNSUPPORTED:           "This Computer's GPU is not supported for local models",
	httpapi.LocalModelsErrorCodeLOCALMODELDRIVERUPDATEREQUIRED:     "Update the NVIDIA driver on this Computer to run local models",
	httpapi.LocalModelsErrorCodeLOCALMODELRUNTIMEDEPENDENCYMISSING: "This Computer is missing required system runtime libraries for local models",
	httpapi.LocalModelsErrorCodeENGINEUPGRADEUNSUPPORTED:           "This Computer does not support in-place inference engine upgrades yet",
	httpapi.LocalModelsErrorCodeMODELBUSY:                          "This model is currently answering an active request",
	httpapi.LocalModelsErrorCodeAGENTHASACTIVERUNS:                 "Active Agent runs are using this model",
	httpapi.LocalModelsErrorCodeCLOSEAPPSUNSUPPORTED:               "Update Linger and localmodels on this Computer to close apps from here",
	httpapi.LocalModelsErrorCodeCLOSEAPPSSNAPSHOTSTALE:             "The app list has refreshed; select apps again to close them",
	httpapi.LocalModelsErrorCodeCLOSEAPPSAPPNOTCLOSEABLE:           "One or more selected apps cannot be closed from Linger",
	httpapi.LocalModelsErrorCodeLOCALMODELACTIONFAILED:             "The Computer could not start this action",
	httpapi.LocalModelsErrorCodeLOCALMODELACTIONUNCONFIRMED:        "The Computer did not confirm the action in time",
	httpapi.LocalModelsErrorCodeLOCALMODELSSERVICEUNAVAILABLE:      "Local models are unavailable",
}

var localModelsErrorStatuses = map[httpapi.LocalModelsErrorCode]int{
	httpapi.LocalModelsErrorCodeLOCALCOMPUTEROFFLINE:          http.StatusServiceUnavailable,
	httpapi.LocalModelsErrorCodeLOCALMODELACTIONFORBIDDEN:     http.StatusForbidden,
	httpapi.LocalModelsErrorCodeLOCALMODELACTIONFAILED:        http.StatusBadGateway,
	httpapi.LocalModelsErrorCodeLOCALMODELACTIONUNCONFIRMED:   http.StatusGatewayTimeout,
	httpapi.LocalModelsErrorCodeLOCALMODELSSERVICEUNAVAILABLE: http.StatusServiceUnavailable,
}

// storedLocalModelsSnapshot reads a stored snapshot into the public shapes,
// which match the internal ones field for field.
type storedLocalModelsSnapshot struct {
	Available         bool                                      `json:"available"`
	Reason            *httpapi.LocalModelsViewUnavailableReason `json:"reason"`
	ObservedAt        *time.Time                                `json:"observed_at"`
	ToolVersion       *string                                   `json:"tool_version"`
	SnapshotID        *string                                   `json:"snapshot_id,omitempty"`
	SnapshotExpiresAt *time.Time                                `json:"snapshot_expires_at,omitempty"`
	Pools             []httpapi.LocalModelPool                  `json:"pools"`
	Models            []httpapi.LocalModel                      `json:"models"`
	Debug             *httpapi.LocalModelsDebugInfo             `json:"debug,omitempty"`
}

// getLocalComputerModels shows a Computer's last reported model library to
// any member of its Tenant; only the owner may act on it.
func (a *App) getLocalComputerModels(c *gin.Context) {
	tenantID, computerID := c.Param("tenantId"), c.Param("computerId")
	viewerID, ok := a.spaceHuman(c, tenantID)
	if !ok {
		return
	}
	if a.agentRuntimeState == nil {
		a.writeLocalModelsError(c, httpapi.LocalModelsErrorCodeLOCALMODELSSERVICEUNAVAILABLE)
		return
	}
	record, err := a.agentRuntimeState.LocalModels(c.Request.Context(), tenantID, viewerID, computerID)
	switch {
	case errors.Is(err, agentruntimestate.ErrNotFound), errors.Is(err, agentruntimestate.ErrInvalid):
		a.writeError(c, http.StatusNotFound, "LOCAL_COMPUTER_NOT_FOUND", "Local Computer was not found")
		return
	case err != nil:
		a.internalError(c, "read Local Computer models", err)
		return
	}
	view, err := localModelsView(record, viewerID, time.Now())
	if err != nil {
		a.internalError(c, "project Local Computer models", err)
		return
	}
	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusOK, view)
}

func localModelsView(record agentruntimestate.LocalModelsRecord, viewerID string, now time.Time) (httpapi.LocalModelsView, error) {
	view := httpapi.LocalModelsView{
		Computer: httpapi.LocalModelsComputer{
			ComputerId: record.ComputerID, DisplayName: record.DisplayName,
			Status: httpapi.LocalModelsComputerOffline, LastSeenAt: record.LastSeenAt,
		},
		ViewerIsOwner: record.Owner.OwnerActorID == viewerID,
		Pools:         []httpapi.LocalModelPool{}, Models: []httpapi.LocalModelView{},
	}
	if localComputerOnline(record.Status, record.LastSeenAt, now) {
		view.Computer.Status = httpapi.LocalModelsComputerOnline
	}
	host, err := decodePublicLocalModelHost(record.Host, view.ViewerIsOwner)
	if err != nil {
		return httpapi.LocalModelsView{}, err
	}
	view.Computer.Host = host
	if len(record.Snapshot) == 0 {
		view.Reason = &httpapi.LocalModelsViewUnavailableReason{Code: httpapi.LocalModelsViewNotReported}
		return view, nil
	}
	var snapshot storedLocalModelsSnapshot
	if err := json.Unmarshal(record.Snapshot, &snapshot); err != nil {
		return httpapi.LocalModelsView{}, err
	}
	view.Available, view.Reason, view.ObservedAt, view.ToolVersion = snapshot.Available, snapshot.Reason, snapshot.ObservedAt, snapshot.ToolVersion
	if view.ViewerIsOwner {
		view.SnapshotId = snapshot.SnapshotID
		view.SnapshotExpiresAt = snapshot.SnapshotExpiresAt
	}
	if snapshot.Debug != nil {
		debugCopy := *snapshot.Debug
		if !view.ViewerIsOwner {
			debugCopy.ConfigPath = nil
		}
		view.Debug = &debugCopy
	}
	if snapshot.Pools != nil {
		if view.ViewerIsOwner {
			view.Pools = snapshot.Pools
		} else {
			pools := make([]httpapi.LocalModelPool, len(snapshot.Pools))
			for i, pool := range snapshot.Pools {
				if pool.ExternalHolders != nil {
					stripped := make([]httpapi.LocalModelPoolExternalHolder, len(*pool.ExternalHolders))
					for j, holder := range *pool.ExternalHolders {
						stripped[j] = httpapi.LocalModelPoolExternalHolder{
							Name:  holder.Name,
							Bytes: holder.Bytes,
						}
					}
					pool.ExternalHolders = &stripped
				}
				pools[i] = pool
			}
			view.Pools = pools
		}
	}
	legacyAgentIndex := legacyLocalAgentTargetIndex(snapshot.Models)
	for index, model := range snapshot.Models {
		users := []httpapi.LocalModelUser{}
		// An Agent on runtime pi stores the model's pi_model, which the model
		// keeps while it is on the Computer, loaded or not.
		if model.PiModel != nil {
			targetModel := agentregistry.NormalizeLocalPiModel(*model.PiModel)
			for _, user := range record.Users {
				normalizedUser := agentregistry.NormalizeLocalPiModel(user.RuntimeModel)
				if targetModel != "" && (normalizedUser == targetModel || (index == legacyAgentIndex && normalizedUser == agentregistry.LegacyLocalAgentPiModel)) {
					users = append(users, httpapi.LocalModelUser{AgentId: user.AgentID, Name: user.Name})
				}
			}
		}
		// Host filesystem paths and raw error details belong to the owner's machine.
		if !view.ViewerIsOwner {
			if model.Error != nil {
				model.Error.Path = nil
			}
			if model.EngineUpdate != nil && model.EngineUpdate.Error != nil {
				copied := *model.EngineUpdate
				errCopy := *copied.Error
				errCopy.Path = nil
				errCopy.Detail = nil
				copied.Error = &errCopy
				model.EngineUpdate = &copied
			}
			model.Storage = nil
		} else if model.EngineUpdate != nil && model.EngineUpdate.Error != nil && model.EngineUpdate.Error.Detail != nil {
			copied := *model.EngineUpdate
			errCopy := *copied.Error
			if scrubbed := clipLocalModelString(scrubComputerMessage(*errCopy.Detail), 512); scrubbed != "" {
				errCopy.Detail = &scrubbed
			} else {
				errCopy.Detail = nil
			}
			copied.Error = &errCopy
			model.EngineUpdate = &copied
		}
		view.Models = append(view.Models, httpapi.LocalModelView{Model: model, UsedBy: users})
	}
	return view, nil
}

// decodePublicLocalModelHost unmarshals a Computer's stored host snapshot for
// public responses and strips owner-only host filesystem paths when the viewer
// does not own the Computer.
func decodePublicLocalModelHost(raw json.RawMessage, viewerIsOwner bool) (*httpapi.LocalModelHost, error) {
	if len(raw) == 0 {
		return nil, nil
	}
	var host httpapi.LocalModelHost
	if err := json.Unmarshal(raw, &host); err != nil {
		return nil, err
	}
	if !viewerIsOwner {
		host.ModelsDir = nil
		host.ModelsDirExists = nil
	}
	return &host, nil
}

// localComputerOnline applies the Computers page rule: online only while the
// Runner Gateway's last observation is fresh.
func localComputerOnline(status string, lastSeenAt *time.Time, now time.Time) bool {
	return status == "online" && lastSeenAt != nil && !lastSeenAt.After(now) &&
		now.Sub(*lastSeenAt) <= agentregistry.LocalComputerObservationFreshness
}

// actOnLocalComputerModel forwards the owner's action to their connected
// Computer and answers with the Computer's immediate accept or refusal.
func (a *App) actOnLocalComputerModel(c *gin.Context) {
	var request httpapi.LocalModelActionRequest
	modelID := c.Param("modelId")
	if err := decodeJSON(c, &request); err != nil || !validLocalModelAction(modelID, request) {
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "Local model action is invalid")
		return
	}
	var unloadFirst []string
	if request.UnloadFirst != nil {
		unloadFirst = *request.UnloadFirst
	}
	force := request.Force != nil && *request.Force
	deferUntilIdle := request.DeferUntilIdle != nil && *request.DeferUntilIdle
	forceTerminate := request.ForceTerminate != nil && *request.ForceTerminate
	a.forwardLocalModelAction(c, string(request.Action), modelID, unloadFirst, force, deferUntilIdle, forceTerminate, func(computerID string) {
		c.JSON(http.StatusAccepted, httpapi.LocalModelActionAccepted{
			ComputerId: computerID, ModelId: modelID, Action: httpapi.LocalModelActionAcceptedAction(request.Action),
		})
	})
}

// refreshLocalComputerModels asks an owned connected Computer to recheck
// free memory and models and report a fresh library snapshot.
func (a *App) refreshLocalComputerModels(c *gin.Context) {
	a.forwardLocalModelAction(c, "refresh", "", nil, false, false, false, func(computerID string) {
		c.JSON(http.StatusAccepted, httpapi.LocalModelsRefreshAccepted{
			ComputerId: computerID, Action: httpapi.LocalModelsRefreshAcceptedRefresh,
		})
	})
}

// closeLocalComputerApps forwards an owner-authorized request to close
// selected external desktop apps from a snapshot on the owner's Computer.
func (a *App) closeLocalComputerApps(c *gin.Context) {
	var request httpapi.LocalModelsCloseAppsRequest
	if err := decodeJSON(c, &request); err != nil || !validLocalModelsCloseAppsRequest(request) {
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "Close-apps request is invalid")
		return
	}
	tenantID, computerID := c.Param("tenantId"), c.Param("computerId")
	viewerID, ok := a.spaceHuman(c, tenantID)
	if !ok {
		return
	}
	reader := a.localModelsReader()
	management, hasManagement := a.localComputers.(roomagent.LocalModelsCloseAppsManagement)
	if reader == nil || !hasManagement {
		a.writeLocalModelsError(c, httpapi.LocalModelsErrorCodeLOCALMODELSSERVICEUNAVAILABLE)
		return
	}
	computer, err := reader.GetLocalComputer(c.Request.Context(), computerID)
	switch {
	case errors.Is(err, agentruntimestate.ErrNotFound), errors.Is(err, agentruntimestate.ErrInvalid),
		err == nil && computer.Owner.TenantID != tenantID:
		a.writeError(c, http.StatusNotFound, "LOCAL_COMPUTER_NOT_FOUND", "Local Computer was not found")
		return
	case err != nil:
		a.internalError(c, "read Local Computer for close-apps", err)
		return
	}
	if computer.Owner.OwnerActorID != viewerID {
		a.writeLocalModelsError(c, httpapi.LocalModelsErrorCodeLOCALMODELACTIONFORBIDDEN)
		return
	}
	if !localComputerOnline(computer.Status, computer.LastSeenAt, time.Now()) {
		a.writeLocalModelsError(c, httpapi.LocalModelsErrorCodeLOCALCOMPUTEROFFLINE)
		return
	}
	result, err := management.CloseLocalModelsApps(c.Request.Context(), roomagent.LocalModelsCloseAppsCommand{
		TenantID:     tenantID,
		OwnerActorID: viewerID,
		ComputerID:   computerID,
		SnapshotID:   request.SnapshotId,
		AppIDs:       request.AppIds,
		Mode:         string(request.Mode),
	})
	if err == nil && result != nil {
		c.Header("Cache-Control", "no-store")
		c.JSON(http.StatusOK, result)
		return
	}
	var closeErr *roomagent.LocalModelsCloseAppsError
	switch {
	case errors.Is(err, roomagent.ErrLocalComputerNotFound):
		a.writeError(c, http.StatusNotFound, "LOCAL_COMPUTER_NOT_FOUND", "Local Computer was not found")
	case errors.Is(err, roomagent.ErrLocalComputerOffline):
		a.writeLocalModelsError(c, httpapi.LocalModelsErrorCodeLOCALCOMPUTEROFFLINE)
	case errors.Is(err, roomagent.ErrLocalModelsTimeout):
		a.writeLocalModelsError(c, httpapi.LocalModelsErrorCodeLOCALMODELACTIONUNCONFIRMED)
	case errors.As(err, &closeErr):
		switch closeErr.Code {
		case "INVALID_REQUEST":
			a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "Close-apps request is invalid")
		case "LOCAL_MODEL_ACTION_FORBIDDEN":
			a.writeLocalModelsError(c, httpapi.LocalModelsErrorCodeLOCALMODELACTIONFORBIDDEN)
		case "CLOSE_APPS_UNSUPPORTED":
			a.writeLocalModelsError(c, httpapi.LocalModelsErrorCodeCLOSEAPPSUNSUPPORTED)
		case "CLOSE_APPS_SNAPSHOT_STALE":
			a.writeLocalModelsError(c, httpapi.LocalModelsErrorCodeCLOSEAPPSSNAPSHOTSTALE)
		case "CLOSE_APPS_APP_NOT_CLOSEABLE":
			a.writeLocalModelsError(c, httpapi.LocalModelsErrorCodeCLOSEAPPSAPPNOTCLOSEABLE)
		case "TOOL_NOT_INSTALLED":
			a.writeLocalModelsError(c, httpapi.LocalModelsErrorCodeLOCALMODELSUNAVAILABLE)
		default:
			a.writeLocalModelsError(c, httpapi.LocalModelsErrorCodeLOCALMODELACTIONFAILED)
		}
	default:
		a.logger.Error("local_models.close_apps_failed", "computer_id", computerID, "error", err)
		a.writeLocalModelsError(c, httpapi.LocalModelsErrorCodeLOCALMODELSSERVICEUNAVAILABLE)
	}
}

func validLocalModelsCloseAppsRequest(request httpapi.LocalModelsCloseAppsRequest) bool {
	if !localModelSnapshotIDPattern.MatchString(request.SnapshotId) || !request.Mode.Valid() {
		return false
	}
	if len(request.AppIds) == 0 || len(request.AppIds) > 32 {
		return false
	}
	for index, id := range request.AppIds {
		if !localModelExternalAppIDPattern.MatchString(id) || slices.Contains(request.AppIds[:index], id) {
			return false
		}
	}
	return true
}

func (a *App) forwardLocalModelAction(c *gin.Context, action string, modelID string, unloadFirst []string, force bool, deferUntilIdle bool, forceTerminate bool, onAccepted func(computerID string)) {
	tenantID, computerID := c.Param("tenantId"), c.Param("computerId")
	viewerID, ok := a.spaceHuman(c, tenantID)
	if !ok {
		return
	}
	reader := a.localModelsReader()
	if reader == nil || a.localComputers == nil {
		a.writeLocalModelsError(c, httpapi.LocalModelsErrorCodeLOCALMODELSSERVICEUNAVAILABLE)
		return
	}
	computer, err := reader.GetLocalComputer(c.Request.Context(), computerID)
	switch {
	case errors.Is(err, agentruntimestate.ErrNotFound), errors.Is(err, agentruntimestate.ErrInvalid),
		err == nil && computer.Owner.TenantID != tenantID:
		a.writeError(c, http.StatusNotFound, "LOCAL_COMPUTER_NOT_FOUND", "Local Computer was not found")
		return
	case err != nil:
		a.internalError(c, "read Local Computer for a model action", err)
		return
	}
	if computer.Owner.OwnerActorID != viewerID {
		a.writeLocalModelsError(c, httpapi.LocalModelsErrorCodeLOCALMODELACTIONFORBIDDEN)
		return
	}
	if !localComputerOnline(computer.Status, computer.LastSeenAt, time.Now()) {
		a.writeLocalModelsError(c, httpapi.LocalModelsErrorCodeLOCALCOMPUTEROFFLINE)
		return
	}
	if action == string(httpapi.LocalModelActionRequestUpgradeEngine) {
		if !a.guardLoadedModelEngineUpgrade(c, reader, tenantID, viewerID, computerID, modelID, deferUntilIdle, forceTerminate) {
			return
		}
	}
	command := roomagent.LocalModelActionCommand{
		TenantID: tenantID, OwnerActorID: viewerID, ComputerID: computerID,
		RequestID: ids.New("local_model_action"), Action: action, ModelID: modelID,
		UnloadFirst: unloadFirst, Force: force,
		DeferUntilIdle: deferUntilIdle, ForceTerminate: forceTerminate,
		ExpiresAt: time.Now().UTC().Add(localModelActionLifetime),
	}
	refusal, err := a.localComputers.ActOnLocalModels(c.Request.Context(), command)
	switch {
	case err == nil && refusal == nil:
		onAccepted(computerID)
	case err == nil:
		code, known := localModelRefusalCodes[refusal.Code]
		if !known {
			a.logger.Warn("local_models.action_refused", "computer_id", computerID, "action", command.Action, "refusal_code", refusal.Code)
			code = httpapi.LocalModelsErrorCodeLOCALMODELACTIONFAILED
		}
		a.writeLocalModelsErrorDetails(c, code, localModelRefusalDetails(refusal))
	case errors.Is(err, roomagent.ErrLocalComputerNotFound):
		a.writeError(c, http.StatusNotFound, "LOCAL_COMPUTER_NOT_FOUND", "Local Computer was not found")
	case errors.Is(err, roomagent.ErrLocalComputerOffline):
		a.writeLocalModelsError(c, httpapi.LocalModelsErrorCodeLOCALCOMPUTEROFFLINE)
	case errors.Is(err, roomagent.ErrLocalModelsTimeout):
		// The Computer is connected but had not decided; it may still act.
		a.writeLocalModelsError(c, httpapi.LocalModelsErrorCodeLOCALMODELACTIONUNCONFIRMED)
	case errors.Is(err, roomagent.ErrLocalModelsUnsupported):
		a.writeLocalModelsError(c, httpapi.LocalModelsErrorCodeLOCALMODELSUNAVAILABLE)
	default:
		a.logger.Error("local_models.action_failed", "computer_id", computerID, "action", command.Action, "error", err)
		a.writeLocalModelsError(c, httpapi.LocalModelsErrorCodeLOCALMODELSSERVICEUNAVAILABLE)
	}
}

// guardLoadedModelEngineUpgrade checks whether active Agent Runs are using a
// loaded target model before an immediate engine upgrade, answering 409
// AGENT_HAS_ACTIVE_RUNS unless defer_until_idle or force_terminate was chosen.
// When force_terminate is true, it stops those active runs before forwarding.
func (a *App) guardLoadedModelEngineUpgrade(
	c *gin.Context,
	reader localModelRuntimeReader,
	tenantID, viewerID, computerID, modelID string,
	deferUntilIdle, forceTerminate bool,
) bool {
	if deferUntilIdle {
		return true
	}
	agents := a.localModelsAgents()
	if agents == nil {
		return true
	}
	record, err := reader.LocalModels(c.Request.Context(), tenantID, viewerID, computerID)
	switch {
	case errors.Is(err, agentruntimestate.ErrNotFound), errors.Is(err, agentruntimestate.ErrInvalid):
		a.writeError(c, http.StatusNotFound, "LOCAL_COMPUTER_NOT_FOUND", "Local Computer was not found")
		return false
	case err != nil:
		a.internalError(c, "read Local Computer models for engine upgrade guard", err)
		return false
	}
	if len(record.Snapshot) == 0 {
		return true
	}
	var snapshot storedLocalModelsSnapshot
	if json.Unmarshal(record.Snapshot, &snapshot) != nil || !snapshot.Available {
		return true
	}
	targetIndex := slices.IndexFunc(snapshot.Models, func(model httpapi.LocalModel) bool { return model.Id == modelID })
	if targetIndex < 0 {
		return true
	}
	target := snapshot.Models[targetIndex]
	if target.State != httpapi.LocalModelStateLoaded || target.PiModel == nil {
		return true
	}
	targetPiModel := agentregistry.NormalizeLocalPiModel(*target.PiModel)
	if targetPiModel == "" {
		return true
	}
	includeLegacy := targetIndex == legacyLocalAgentTargetIndex(snapshot.Models)
	if !forceTerminate {
		busy, err := agents.BusyComputerModelAgents(c.Request.Context(), tenantID, viewerID, computerID, targetPiModel, includeLegacy)
		if err != nil {
			a.internalError(c, "check active Agents for local model engine upgrade", err)
			return false
		}
		if len(busy) > 0 {
			a.writeLocalModelAgentsBusy(c, busy)
			return false
		}
		return true
	}
	terminated, err := agents.TerminateComputerModelWork(c.Request.Context(), tenantID, viewerID, computerID, targetPiModel, includeLegacy)
	if err != nil {
		a.internalError(c, "terminate active Agents for local model engine upgrade", err)
		return false
	}
	a.stopTerminatedRuns(c.Request.Context(), terminated)
	return true
}

func (a *App) writeLocalModelAgentsBusy(c *gin.Context, agents []agentregistry.BusyComputerAgent) {
	code := string(httpapi.LocalModelsErrorCodeAGENTHASACTIVERUNS)
	details := make([]httpapi.ErrorDetail, len(agents))
	for index, agent := range agents {
		details[index] = httpapi.ErrorDetail{Code: &code, Field: "agent", Reason: agent.Name}
	}
	a.writeLocalModelsErrorDetails(c, httpapi.LocalModelsErrorCodeAGENTHASACTIVERUNS, details)
}

func validLocalModelAction(modelID string, request httpapi.LocalModelActionRequest) bool {
	if !localModelIDPattern.MatchString(modelID) || !request.Action.Valid() {
		return false
	}
	if request.Force != nil && request.Action != httpapi.LocalModelActionRequestLoad {
		return false
	}
	if (request.DeferUntilIdle != nil || request.ForceTerminate != nil) && request.Action != httpapi.LocalModelActionRequestUpgradeEngine {
		return false
	}
	if request.DeferUntilIdle != nil && *request.DeferUntilIdle && request.ForceTerminate != nil && *request.ForceTerminate {
		return false
	}
	if request.UnloadFirst == nil {
		return true
	}
	unloadFirst := *request.UnloadFirst
	if request.Action != httpapi.LocalModelActionRequestLoad || len(unloadFirst) == 0 || len(unloadFirst) > 64 {
		return false
	}
	for index, id := range unloadFirst {
		if !localModelIDPattern.MatchString(id) || id == modelID || slices.Contains(unloadFirst[:index], id) {
			return false
		}
	}
	return true
}

func localModelRefusalDetails(refusal *roomagent.LocalModelActionRefusal) []httpapi.ErrorDetail {
	if refusal == nil {
		return nil
	}
	var details []httpapi.ErrorDetail
	if refusal.Pool != "" {
		details = append(details, httpapi.ErrorDetail{Field: "pool", Reason: refusal.Pool})
	}
	if refusal.NeedBytes != nil && *refusal.NeedBytes >= 0 {
		details = append(details, httpapi.ErrorDetail{Field: "need_bytes", Reason: strconv.FormatInt(*refusal.NeedBytes, 10)})
	}
	if refusal.FreeBytes != nil && *refusal.FreeBytes >= 0 {
		details = append(details, httpapi.ErrorDetail{Field: "free_bytes", Reason: strconv.FormatInt(*refusal.FreeBytes, 10)})
	}
	if refusal.ShortfallBytes != nil && *refusal.ShortfallBytes >= 0 {
		details = append(details, httpapi.ErrorDetail{Field: "shortfall_bytes", Reason: strconv.FormatInt(*refusal.ShortfallBytes, 10)})
	}
	if refusal.CanForce != nil {
		details = append(details, httpapi.ErrorDetail{Field: "can_force", Reason: strconv.FormatBool(*refusal.CanForce)})
	}
	if refusal.Code == "INVALID_STATE" {
		if detail := strings.TrimSpace(refusal.Detail); detail != "" {
			details = append(details, httpapi.ErrorDetail{Field: "detail", Reason: detail})
		}
	}
	return details
}

func (a *App) writeLocalModelsError(c *gin.Context, code httpapi.LocalModelsErrorCode) {
	a.writeLocalModelsErrorDetails(c, code, nil)
}

func (a *App) writeLocalModelsErrorDetails(c *gin.Context, code httpapi.LocalModelsErrorCode, details []httpapi.ErrorDetail) {
	status, found := localModelsErrorStatuses[code]
	if !found {
		status = http.StatusConflict
	}
	a.writeErrorWithDetails(c, status, string(code), localModelsErrorMessages[code], details)
}

// recordAgentRuntimeLocalModels stores a Computer's latest model library as
// the Agent Service forwarded it.
func (a *App) recordAgentRuntimeLocalModels(c *gin.Context) {
	var request teamhubinternal.RecordLocalModelsRequest
	if !a.decodeAgentRuntimeStateBody(c, &request) {
		return
	}
	sanitizeLocalModelsSnapshot(&request.Snapshot)
	if !validLocalModelsSnapshot(request.Snapshot) {
		a.writeAgentRuntimeStateError(c, "decode Local Computer models", agentruntimestate.ErrInvalid)
		return
	}
	snapshot, err := json.Marshal(request.Snapshot)
	var host []byte
	if err == nil && request.Snapshot.Host != nil {
		host, err = json.Marshal(request.Snapshot.Host)
	}
	if err != nil {
		a.writeAgentRuntimeStateError(c, "encode Local Computer models", err)
		return
	}
	err = a.agentRuntimeState.RecordLocalModels(c.Request.Context(), agentruntimestate.RecordLocalModelsInput{
		ComputerID: request.ComputerId, Snapshot: snapshot, Host: host, ObservedAt: request.Snapshot.ObservedAt,
	})
	if a.writeAgentRuntimeStateError(c, "record Local Computer models", err) {
		return
	}
	c.Status(http.StatusNoContent)
}

// sanitizeLocalModelsSnapshot normalizes extensible display and diagnostic
// enums so a newer Computer Daemon or localmodels catalog never fails snapshot
// ingestion with HTTP 400 while preserving structural and security checks.
func sanitizeLocalModelsSnapshot(snapshot *teamhubinternal.LocalModelsSnapshot) {
	if snapshot.Host != nil && snapshot.Host.ModelsDir != nil {
		trimmed := clipLocalModelString(strings.TrimSpace(*snapshot.Host.ModelsDir), 4096)
		if trimmed == "" {
			snapshot.Host.ModelsDir = nil
		} else {
			snapshot.Host.ModelsDir = &trimmed
		}
	}
	if snapshot.Debug != nil && (!snapshot.Debug.Mode.Valid() || !snapshot.Debug.Source.Valid()) {
		snapshot.Debug = nil
	}
	if snapshot.SnapshotId != nil {
		trimmed := strings.TrimSpace(*snapshot.SnapshotId)
		if localModelSnapshotIDPattern.MatchString(trimmed) {
			snapshot.SnapshotId = &trimmed
		} else {
			snapshot.SnapshotId = nil
			snapshot.SnapshotExpiresAt = nil
		}
	} else {
		snapshot.SnapshotExpiresAt = nil
	}
	for i := range snapshot.Pools {
		pool := &snapshot.Pools[i]
		if pool.ExternalHolders == nil {
			continue
		}
		sanitized := make([]teamhubinternal.LocalModelPoolExternalHolder, 0, min(len(*pool.ExternalHolders), 256))
		for _, holder := range *pool.ExternalHolders {
			if len(sanitized) >= 256 {
				break
			}
			holder.Name = clipLocalModelString(strings.TrimSpace(holder.Name), 200)
			if holder.Name == "" || holder.Bytes < 0 {
				continue
			}
			if holder.AppId != nil {
				id := strings.TrimSpace(*holder.AppId)
				if localModelExternalAppIDPattern.MatchString(id) {
					holder.AppId = &id
				} else {
					holder.AppId = nil
				}
			}
			if holder.RamBytes != nil && *holder.RamBytes < 0 {
				holder.RamBytes = nil
			}
			if holder.VramBytes != nil && *holder.VramBytes < 0 {
				holder.VramBytes = nil
			}
			if holder.ProcessCount != nil && (*holder.ProcessCount < 1 || *holder.ProcessCount > 10000) {
				holder.ProcessCount = nil
			}
			if holder.BlockReason != nil {
				reason := strings.TrimSpace(*holder.BlockReason)
				if localModelExternalHolderTokenPattern.MatchString(reason) {
					holder.BlockReason = &reason
				} else {
					holder.BlockReason = nil
				}
			}
			if holder.Category != nil {
				category := strings.TrimSpace(*holder.Category)
				if localModelExternalHolderTokenPattern.MatchString(category) {
					holder.Category = &category
				} else {
					holder.Category = nil
				}
			}
			sanitized = append(sanitized, holder)
		}
		pool.ExternalHolders = &sanitized
	}
	for i := range snapshot.Models {
		model := &snapshot.Models[i]
		if model.State == teamhubinternal.LocalModelStateAbsent {
			model.Storage = nil
			model.EngineUpdate = nil
		} else {
			if model.Storage != nil {
				model.Storage = sanitizeLocalModelStorage(model.Storage)
			}
			if model.EngineUpdate != nil {
				model.EngineUpdate = sanitizeLocalModelEngineUpdate(model.EngineUpdate)
			}
		}
		if model.Family != nil && !model.Family.Valid() {
			other := teamhubinternal.LocalModelFamilyOther
			model.Family = &other
		}
		if model.Architecture != nil && !model.Architecture.Valid() {
			model.Architecture = nil
		}
		if model.Engine != nil && !model.Engine.Valid() {
			model.Engine = nil
		}
		if model.EngineLabel != nil && len(*model.EngineLabel) == 0 {
			model.EngineLabel = nil
		}
		if model.Concurrency != nil && (*model.Concurrency < 1 || *model.Concurrency > 64) {
			model.Concurrency = nil
		}
		if model.ConcurrencyProbing != nil && (!*model.ConcurrencyProbing || model.State != teamhubinternal.LocalModelStateLoading) {
			model.ConcurrencyProbing = nil
		}
		if model.HostRamBytes != nil && *model.HostRamBytes < 0 {
			model.HostRamBytes = nil
		}
		if model.MinimumMemoryBytes != nil && *model.MinimumMemoryBytes < 0 {
			model.MinimumMemoryBytes = nil
		}
		sanitizeLocalModelCatalogMeta(model)
		if model.State != teamhubinternal.LocalModelStateLoaded {
			model.Degraded = nil
			model.RequestedPosture = nil
			model.EffectivePosture = nil
			model.DegradationReason = nil
			model.MemoryPressureWarning = nil
			model.OomRetries = nil
			model.Forced = nil
		} else {
			if model.Degraded != nil && !*model.Degraded {
				model.Degraded = nil
			}
			sanitizeInternalPosture(&model.RequestedPosture)
			sanitizeInternalPosture(&model.EffectivePosture)
			if model.DegradationReason != nil && !model.DegradationReason.Valid() {
				model.DegradationReason = nil
			}
			if model.MemoryPressureWarning != nil && !model.MemoryPressureWarning.Level.Valid() {
				model.MemoryPressureWarning = nil
			} else if model.MemoryPressureWarning != nil {
				if model.MemoryPressureWarning.FreeBytes != nil && *model.MemoryPressureWarning.FreeBytes < 0 {
					model.MemoryPressureWarning.FreeBytes = nil
				}
				if model.MemoryPressureWarning.BudgetBytes != nil && *model.MemoryPressureWarning.BudgetBytes < 0 {
					model.MemoryPressureWarning.BudgetBytes = nil
				}
			}
			if model.OomRetries != nil && (*model.OomRetries <= 0 || *model.OomRetries > 64) {
				model.OomRetries = nil
			}
			if model.Forced != nil && !*model.Forced {
				model.Forced = nil
			}
		}
		if model.Capabilities != nil {
			filtered := make([]teamhubinternal.LocalModelCapability, 0, len(*model.Capabilities))
			for _, capability := range *model.Capabilities {
				if capability.Valid() && !slices.Contains(filtered, capability) {
					filtered = append(filtered, capability)
				}
			}
			if len(filtered) > 0 {
				model.Capabilities = &filtered
			} else {
				model.Capabilities = nil
			}
		}
		if reason := model.Availability.Reason; reason != nil {
			if !reason.Code.Valid() {
				model.Availability.Reason = &teamhubinternal.LocalModelAvailabilityReason{
					Code: teamhubinternal.LocalModelAvailabilityUnavailable,
				}
			} else {
				if reason.MemoryKind != nil && !reason.MemoryKind.Valid() {
					reason.MemoryKind = nil
				}
				if reason.GpuVendor != nil && !reason.GpuVendor.Valid() {
					reason.GpuVendor = nil
				}
			}
		}
		if model.Error != nil {
			if !model.Error.Code.Valid() {
				model.Error.Code = teamhubinternal.UNKNOWNERROR
				model.Error.Cause, model.Error.Path = nil, nil
			} else if model.Error.Cause != nil && !model.Error.Cause.Valid() {
				model.Error.Cause, model.Error.Path = nil, nil
			}
			if model.Error.Pool != nil && !localModelPoolIDPattern.MatchString(*model.Error.Pool) {
				model.Error.Pool = nil
			}
			if model.Error.NeedBytes != nil && *model.Error.NeedBytes < 0 {
				model.Error.NeedBytes = nil
			}
			if model.Error.FreeBytes != nil && *model.Error.FreeBytes < 0 {
				model.Error.FreeBytes = nil
			}
			if model.Error.ShortfallBytes != nil && *model.Error.ShortfallBytes < 0 {
				model.Error.ShortfallBytes = nil
			}
		}
		if model.Note != nil && !model.Note.Code.Valid() {
			model.Note = nil
		}
	}
}

// sanitizeLocalModelCatalogMeta drops presentation metadata a newer
// localmodels catalog may send outside the enums and ranges this TeamHub
// knows, so the field disappears rather than the snapshot.
func sanitizeLocalModelCatalogMeta(model *teamhubinternal.LocalModel) {
	if model.GroupId != nil && !localModelGroupIDPattern.MatchString(*model.GroupId) {
		model.GroupId = nil
	}
	if model.DisplayName != nil {
		name := clipLocalModelString(strings.TrimSpace(*model.DisplayName), 120)
		if name == "" {
			model.DisplayName = nil
		} else {
			model.DisplayName = &name
		}
	}
	if model.SuitabilityRank != nil && *model.SuitabilityRank < 1 {
		model.SuitabilityRank = nil
	}
	if model.QuantMethod != nil && !model.QuantMethod.Valid() {
		model.QuantMethod = nil
	}
	if model.BitsPerWeight != nil && (*model.BitsPerWeight <= 0 || *model.BitsPerWeight > 32) {
		model.BitsPerWeight = nil
	}
	if model.QuantFidelity != nil && !model.QuantFidelity.Valid() {
		model.QuantFidelity = nil
	}
	if model.EngineDisplayName != nil && !model.EngineDisplayName.Valid() {
		model.EngineDisplayName = nil
	}
	if model.OffloadMode != nil && !model.OffloadMode.Valid() {
		model.OffloadMode = nil
	}
	if model.RecommendationReasons != nil {
		reasons := make([]teamhubinternal.LocalModelRecommendationReason, 0, len(*model.RecommendationReasons))
		for _, reason := range *model.RecommendationReasons {
			if reason.Valid() && !slices.Contains(reasons, reason) && len(reasons) < 16 {
				reasons = append(reasons, reason)
			}
		}
		if len(reasons) > 0 {
			model.RecommendationReasons = &reasons
		} else {
			model.RecommendationReasons = nil
		}
	}
	if comparison := model.BaselineComparison; comparison != nil &&
		(comparison.ReferenceQuant == "" || utf8.RuneCountInString(comparison.ReferenceQuant) > 64 ||
			comparison.DownloadSavedBytes < 0 || comparison.MemorySavedBytes < 0) {
		model.BaselineComparison = nil
	}
	if model.QualityScore != nil && (*model.QualityScore < 0 || *model.QualityScore > 100) {
		model.QualityScore = nil
	}
	if model.EstimatedTokensPerSecond != nil && *model.EstimatedTokensPerSecond <= 0 {
		model.EstimatedTokensPerSecond = nil
	}
}

func sanitizeLocalModelStorage(raw *teamhubinternal.LocalModelStorage) *teamhubinternal.LocalModelStorage {
	dir := clipLocalModelString(strings.TrimSpace(raw.Dir), 4096)
	primaryPath := clipLocalModelString(strings.TrimSpace(raw.PrimaryPath), 4096)
	if dir == "" || primaryPath == "" || len(raw.Files) == 0 {
		return nil
	}
	files := make([]teamhubinternal.LocalModelStorageFile, 0, min(len(raw.Files), 256))
	for _, entry := range raw.Files {
		if len(files) >= 256 {
			break
		}
		filePath := clipLocalModelString(strings.TrimSpace(entry.Path), 4096)
		if filePath == "" {
			continue
		}
		role := entry.Role
		if !role.Valid() {
			role = teamhubinternal.LocalModelStorageFileRoleOther
		}
		files = append(files, teamhubinternal.LocalModelStorageFile{
			Path:      filePath,
			Role:      role,
			SizeBytes: max(entry.SizeBytes, int64(0)),
			Present:   entry.Present,
			Shared:    entry.Shared,
		})
	}
	if len(files) == 0 {
		return nil
	}
	return &teamhubinternal.LocalModelStorage{
		Dir:          dir,
		PrimaryPath:  primaryPath,
		DedicatedDir: raw.DedicatedDir,
		DiskBytes:    max(raw.DiskBytes, int64(0)),
		FilesPresent: raw.FilesPresent,
		Files:        files,
	}
}

func sanitizeLocalModelEngineUpdate(raw *teamhubinternal.LocalModelEngineUpdate) *teamhubinternal.LocalModelEngineUpdate {
	if raw == nil {
		return nil
	}
	out := &teamhubinternal.LocalModelEngineUpdate{
		Available:       raw.Available,
		Upgradeable:     raw.Upgradeable && raw.Available,
		ReusesWeights:   raw.ReusesWeights,
		RequiresRestart: raw.RequiresRestart,
		Deferred:        raw.Deferred,
	}
	clipOpt := func(value *string, limit int) *string {
		if value == nil {
			return nil
		}
		trimmed := clipLocalModelString(strings.TrimSpace(*value), limit)
		if trimmed == "" {
			return nil
		}
		return &trimmed
	}
	out.InstalledVersion = clipOpt(raw.InstalledVersion, 120)
	out.TargetVersion = clipOpt(raw.TargetVersion, 120)
	out.InstalledLabel = clipOpt(raw.InstalledLabel, 160)
	out.TargetLabel = clipOpt(raw.TargetLabel, 160)
	if raw.BlockedReason != nil {
		reason := strings.ToLower(strings.TrimSpace(*raw.BlockedReason))
		if localModelBlockedReasonPattern.MatchString(reason) {
			out.BlockedReason = &reason
		}
	}
	if raw.DownloadBytes != nil && *raw.DownloadBytes >= 0 {
		v := *raw.DownloadBytes
		out.DownloadBytes = &v
	}
	if raw.DiskDeltaBytes != nil {
		v := *raw.DiskDeltaBytes
		out.DiskDeltaBytes = &v
	}
	if raw.ReleaseNotes != nil {
		if scrubbed := clipLocalModelString(scrubComputerMessage(*raw.ReleaseNotes), 500); scrubbed != "" {
			out.ReleaseNotes = &scrubbed
		}
	}
	if raw.UpgradeState != nil && raw.UpgradeState.Valid() {
		state := *raw.UpgradeState
		out.UpgradeState = &state
	}
	if raw.Progress != nil {
		progress := *raw.Progress
		if !progress.Step.Valid() {
			progress.Step = teamhubinternal.LocalModelDownloadStepDownload
		}
		if progress.DoneBytes < 0 {
			progress.DoneBytes = 0
		}
		if progress.TotalBytes < 0 {
			progress.TotalBytes = 0
		}
		if progress.BytesPerSecond != nil && *progress.BytesPerSecond < 0 {
			progress.BytesPerSecond = nil
		}
		progress.Source = clipOpt(progress.Source, 200)
		out.Progress = &progress
	}
	if raw.Error != nil {
		errCopy := *raw.Error
		if !errCopy.Code.Valid() {
			errCopy.Code = teamhubinternal.UNKNOWNERROR
		}
		if errCopy.Cause != nil && !errCopy.Cause.Valid() {
			errCopy.Cause = nil
			errCopy.Path = nil
		}
		if errCopy.Detail != nil {
			if scrubbed := clipLocalModelString(scrubComputerMessage(*errCopy.Detail), 512); scrubbed != "" {
				errCopy.Detail = &scrubbed
			} else {
				errCopy.Detail = nil
			}
		}
		out.Error = &errCopy
	}
	return out
}

func clipLocalModelString(text string, limit int) string {
	if utf8.RuneCountInString(text) <= limit {
		return text
	}
	return string([]rune(text)[:limit])
}

// validLocalModelsSnapshot checks what the public view relies on: the
// unavailable reason travels only with an unavailable library, and every
// enum the Web branches on is known.
func validLocalModelsSnapshot(snapshot teamhubinternal.LocalModelsSnapshot) bool {
	if snapshot.ObservedAt.IsZero() || len(snapshot.Pools) > 65 || len(snapshot.Models) > maxLocalModelsSnapshotModels ||
		snapshot.Available != (snapshot.Reason == nil) || (snapshot.Reason != nil && !snapshot.Reason.Code.Valid()) {
		return false
	}
	if snapshot.Host != nil && snapshot.Host.ModelsDir != nil &&
		(*snapshot.Host.ModelsDir == "" || utf8.RuneCountInString(*snapshot.Host.ModelsDir) > 4096) {
		return false
	}
	if snapshot.SnapshotId != nil && !localModelSnapshotIDPattern.MatchString(*snapshot.SnapshotId) {
		return false
	}
	for _, pool := range snapshot.Pools {
		if !pool.Kind.Valid() {
			return false
		}
		if pool.ExternalHolders != nil {
			if len(*pool.ExternalHolders) > 256 {
				return false
			}
			for _, holder := range *pool.ExternalHolders {
				if holder.Name == "" || holder.Bytes < 0 {
					return false
				}
				if holder.AppId != nil && !localModelExternalAppIDPattern.MatchString(*holder.AppId) {
					return false
				}
				if holder.RamBytes != nil && *holder.RamBytes < 0 {
					return false
				}
				if holder.VramBytes != nil && *holder.VramBytes < 0 {
					return false
				}
				if holder.ProcessCount != nil && (*holder.ProcessCount < 1 || *holder.ProcessCount > 10000) {
					return false
				}
				if holder.BlockReason != nil && !localModelExternalHolderTokenPattern.MatchString(*holder.BlockReason) {
					return false
				}
				if holder.Category != nil && !localModelExternalHolderTokenPattern.MatchString(*holder.Category) {
					return false
				}
			}
		}
	}
	seen := make(map[string]bool, len(snapshot.Models))
	for _, model := range snapshot.Models {
		if !localModelIDPattern.MatchString(model.Id) || seen[model.Id] || !model.State.Valid() || !model.Fit.Valid() {
			return false
		}
		if model.Family != nil && !model.Family.Valid() {
			return false
		}
		if model.Architecture != nil && !model.Architecture.Valid() {
			return false
		}
		if model.Engine != nil && !model.Engine.Valid() {
			return false
		}
		if model.Concurrency != nil && (*model.Concurrency < 1 || *model.Concurrency > 64) {
			return false
		}
		if model.ConcurrencyProbing != nil && *model.ConcurrencyProbing && model.State != teamhubinternal.LocalModelStateLoading {
			return false
		}
		if model.HostRamBytes != nil && *model.HostRamBytes < 0 {
			return false
		}
		if model.Storage != nil {
			if model.State == teamhubinternal.LocalModelStateAbsent ||
				model.Storage.Dir == "" || utf8.RuneCountInString(model.Storage.Dir) > 4096 ||
				model.Storage.PrimaryPath == "" || utf8.RuneCountInString(model.Storage.PrimaryPath) > 4096 ||
				model.Storage.DiskBytes < 0 || len(model.Storage.Files) == 0 || len(model.Storage.Files) > 256 {
				return false
			}
			for _, file := range model.Storage.Files {
				if file.Path == "" || utf8.RuneCountInString(file.Path) > 4096 || !file.Role.Valid() || file.SizeBytes < 0 {
					return false
				}
			}
		}
		if model.MinimumMemoryBytes != nil && *model.MinimumMemoryBytes < 0 {
			return false
		}
		if model.RequestedPosture != nil && !validInternalPosture(*model.RequestedPosture) {
			return false
		}
		if model.EffectivePosture != nil && !validInternalPosture(*model.EffectivePosture) {
			return false
		}
		if model.DegradationReason != nil && !model.DegradationReason.Valid() {
			return false
		}
		if model.MemoryPressureWarning != nil && !model.MemoryPressureWarning.Level.Valid() {
			return false
		}
		if model.OomRetries != nil && (*model.OomRetries < 0 || *model.OomRetries > 64) {
			return false
		}
		if model.Capabilities != nil {
			for index, capability := range *model.Capabilities {
				if !capability.Valid() || slices.Contains((*model.Capabilities)[:index], capability) {
					return false
				}
			}
		}
		if model.SourceUrl != nil && (len(*model.SourceUrl) > 2048 || !localModelSourceURLPattern.MatchString(*model.SourceUrl)) {
			return false
		}
		if model.PromptTokensPerSecond != nil && *model.PromptTokensPerSecond < 0 {
			return false
		}
		if model.Error != nil && model.Error.Cause != nil && !model.Error.Cause.Valid() {
			return false
		}
		if model.EngineUpdate != nil {
			if model.State == teamhubinternal.LocalModelStateAbsent || !validLocalModelEngineUpdate(*model.EngineUpdate) {
				return false
			}
		}
		seen[model.Id] = true
	}
	return true
}

func validLocalModelEngineUpdate(update teamhubinternal.LocalModelEngineUpdate) bool {
	if !validOptionalBoundedString(update.InstalledVersion, 120) ||
		!validOptionalBoundedString(update.TargetVersion, 120) ||
		!validOptionalBoundedString(update.InstalledLabel, 160) ||
		!validOptionalBoundedString(update.TargetLabel, 160) ||
		!validOptionalBoundedString(update.ReleaseNotes, 500) {
		return false
	}
	if update.BlockedReason != nil && !localModelBlockedReasonPattern.MatchString(*update.BlockedReason) {
		return false
	}
	if update.DownloadBytes != nil && *update.DownloadBytes < 0 {
		return false
	}
	if update.UpgradeState != nil && !update.UpgradeState.Valid() {
		return false
	}
	if update.Progress != nil {
		if !update.Progress.Step.Valid() || update.Progress.DoneBytes < 0 || update.Progress.TotalBytes < 0 ||
			(update.Progress.BytesPerSecond != nil && *update.Progress.BytesPerSecond < 0) ||
			!validOptionalBoundedString(update.Progress.Source, 200) {
			return false
		}
	}
	if update.Error != nil {
		if !update.Error.Code.Valid() || (update.Error.Cause != nil && !update.Error.Cause.Valid()) {
			return false
		}
	}
	return true
}

func sanitizeInternalPosture(posture **teamhubinternal.LocalModelPosture) {
	if *posture == nil {
		return
	}
	if (*posture).ContextTokens < 1 || (*posture).Slots < 1 || (*posture).Slots > 64 {
		*posture = nil
		return
	}
	if (*posture).KvCacheQuant != nil && !(*posture).KvCacheQuant.Valid() {
		(*posture).KvCacheQuant = nil
	}
}

func validInternalPosture(posture teamhubinternal.LocalModelPosture) bool {
	if posture.ContextTokens < 1 || posture.Slots < 1 || posture.Slots > 64 {
		return false
	}
	if posture.KvCacheQuant != nil && !posture.KvCacheQuant.Valid() {
		return false
	}
	return true
}
