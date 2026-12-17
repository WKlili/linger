package app

import (
	"encoding/json"
	"errors"
	"net/http"
	"net/netip"
	"net/url"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/gin-gonic/gin"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentruntimestate"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/ids"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/roomagent"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/urlpreview"
	"github.com/simplexai-labs/linger/contracts-go/nodeservicesinternal"
	"github.com/simplexai-labs/linger/contracts-go/teamhubinternal"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

var localModelsKitRefusalCodes = map[string]httpapi.LocalModelsKitErrorCode{
	"KIT_UPDATE_DISABLED":    httpapi.LocalModelsKitErrorCodeUpdateDisabled,
	"KIT_UPDATE_IN_PROGRESS": httpapi.LocalModelsKitErrorCodeUpdateInProgress,
	"KIT_NO_ROLLBACK_TARGET": httpapi.LocalModelsKitErrorCodeNoRollbackTarget,
}

var localModelsKitErrorMessages = map[httpapi.LocalModelsKitErrorCode]string{
	httpapi.LocalModelsKitErrorCodeLocalComputerOffline: "Local Computer is offline",
	httpapi.LocalModelsKitErrorCodeActionForbidden:      "Only the Computer's owner can manage localmodels kit updates",
	httpapi.LocalModelsKitErrorCodeUnsupported:          "This Computer does not support decoupled localmodels kit updates yet",
	httpapi.LocalModelsKitErrorCodeUpdateDisabled:       "Localmodels kit updates are disabled on this Computer",
	httpapi.LocalModelsKitErrorCodeUpdateInProgress:     "Another localmodels kit update operation is already in progress",
	httpapi.LocalModelsKitErrorCodeNoRollbackTarget:     "No previous localmodels kit is available to roll back to",
	httpapi.LocalModelsKitErrorCodeActionFailed:         "The Computer could not start this localmodels kit update action",
	httpapi.LocalModelsKitErrorCodeActionUnconfirmed:    "The Computer did not confirm the localmodels kit update action in time",
	httpapi.LocalModelsKitErrorCodeServiceUnavailable:   "Localmodels kit update service is unavailable",
}

var localModelsKitErrorStatuses = map[httpapi.LocalModelsKitErrorCode]int{
	httpapi.LocalModelsKitErrorCodeLocalComputerOffline: http.StatusServiceUnavailable,
	httpapi.LocalModelsKitErrorCodeActionForbidden:      http.StatusForbidden,
	httpapi.LocalModelsKitErrorCodeActionFailed:         http.StatusBadGateway,
	httpapi.LocalModelsKitErrorCodeActionUnconfirmed:    http.StatusGatewayTimeout,
	httpapi.LocalModelsKitErrorCodeServiceUnavailable:   http.StatusServiceUnavailable,
}

// getLocalComputerModelsKitUpdate shows a Computer's last reported decoupled
// localmodels kit update status to any member of its Tenant.
func (a *App) getLocalComputerModelsKitUpdate(c *gin.Context) {
	tenantID, computerID := c.Param("tenantId"), c.Param("computerId")
	viewerID, ok := a.spaceHuman(c, tenantID)
	if !ok {
		return
	}
	if a.agentRuntimeState == nil {
		a.writeLocalModelsKitError(c, httpapi.LocalModelsKitErrorCodeServiceUnavailable)
		return
	}
	record, err := a.agentRuntimeState.LocalModelsKit(c.Request.Context(), tenantID, computerID)
	switch {
	case errors.Is(err, agentruntimestate.ErrNotFound), errors.Is(err, agentruntimestate.ErrInvalid):
		a.writeError(c, http.StatusNotFound, "LOCAL_COMPUTER_NOT_FOUND", "Local Computer was not found")
		return
	case err != nil:
		a.internalError(c, "read Local Computer models kit update status", err)
		return
	}
	view, err := localModelsKitUpdateView(record, viewerID, time.Now())
	if err != nil {
		a.internalError(c, "project Local Computer models kit update status", err)
		return
	}
	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusOK, view)
}

func localModelsKitUpdateView(record agentruntimestate.LocalModelsKitRecord, viewerID string, now time.Time) (httpapi.LocalModelsKitUpdateView, error) {
	view := httpapi.LocalModelsKitUpdateView{
		ComputerId:    record.ComputerID,
		Online:        localComputerOnline(record.Status, record.LastSeenAt, now),
		ViewerIsOwner: record.Owner.OwnerActorID == viewerID,
		Supported:     false,
	}
	if len(record.Snapshot) == 0 {
		return view, nil
	}
	var status httpapi.LocalModelsKitUpdateStatus
	if err := json.Unmarshal(record.Snapshot, &status); err != nil {
		return httpapi.LocalModelsKitUpdateView{}, err
	}
	sanitizeLocalModelsKitStatusForViewer(&status, view.ViewerIsOwner)
	view.Supported = true
	view.ObservedAt = record.ObservedAt
	view.Status = &status
	return view, nil
}

func sanitizeLocalModelsKitStatusForViewer(status *httpapi.LocalModelsKitUpdateStatus, viewerIsOwner bool) {
	if status == nil {
		return
	}
	status.ErrorMessage = scrubKitMessageForViewer(status.ErrorMessage, viewerIsOwner, 512)
	status.AutoUpdateLastError = scrubKitMessageForViewer(status.AutoUpdateLastError, viewerIsOwner, 500)
	if status.ReleaseNotesUrl != nil && !validPublicReleaseNotesURL(*status.ReleaseNotesUrl) {
		status.ReleaseNotesUrl = nil
	}
}

func scrubKitMessageForViewer(value *string, viewerIsOwner bool, maxRunes int) *string {
	if value == nil {
		return nil
	}
	if !viewerIsOwner {
		return nil
	}
	scrubbed := safeComputerMessage(*value)
	if scrubbed == "" {
		return nil
	}
	if utf8.RuneCountInString(scrubbed) > maxRunes {
		runes := []rune(scrubbed)
		scrubbed = string(runes[:maxRunes])
	}
	return &scrubbed
}

// actOnLocalComputerModelsKitUpdate forwards an owner-triggered decoupled
// localmodels kit update action to the connected Computer.
func (a *App) actOnLocalComputerModelsKitUpdate(c *gin.Context) {
	var request httpapi.LocalModelsKitUpdateActionRequest
	if err := decodeJSON(c, &request); err != nil || !validLocalModelsKitActionRequest(request) {
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "Local models kit update action is invalid")
		return
	}
	tenantID, computerID := c.Param("tenantId"), c.Param("computerId")
	viewerID, ok := a.spaceHuman(c, tenantID)
	if !ok {
		return
	}
	if a.agentRuntimeState == nil {
		a.writeLocalModelsKitError(c, httpapi.LocalModelsKitErrorCodeServiceUnavailable)
		return
	}
	management, ok := a.localComputers.(roomagent.LocalModelsKitManagement)
	if !ok || management == nil {
		a.writeLocalModelsKitError(c, httpapi.LocalModelsKitErrorCodeServiceUnavailable)
		return
	}
	computer, err := a.agentRuntimeState.GetLocalComputer(c.Request.Context(), computerID)
	switch {
	case errors.Is(err, agentruntimestate.ErrNotFound), errors.Is(err, agentruntimestate.ErrInvalid),
		err == nil && computer.Owner.TenantID != tenantID:
		a.writeError(c, http.StatusNotFound, "LOCAL_COMPUTER_NOT_FOUND", "Local Computer was not found")
		return
	case err != nil:
		a.internalError(c, "read Local Computer for localmodels kit action", err)
		return
	}
	if computer.Owner.OwnerActorID != viewerID {
		a.writeLocalModelsKitError(c, httpapi.LocalModelsKitErrorCodeActionForbidden)
		return
	}
	if !localComputerOnline(computer.Status, computer.LastSeenAt, time.Now()) {
		a.writeLocalModelsKitError(c, httpapi.LocalModelsKitErrorCodeLocalComputerOffline)
		return
	}
	channel := ""
	if request.Channel != nil {
		channel = string(*request.Channel)
	}
	command := roomagent.LocalModelsKitActionCommand{
		TenantID:          tenantID,
		OwnerActorID:      viewerID,
		ComputerID:        computerID,
		RequestID:         ids.New("local_models_kit_action"),
		Action:            string(request.Action),
		ForceRetry:        request.ForceRetry,
		Channel:           channel,
		AutoUpdateEnabled: request.AutoUpdateEnabled,
		ExpiresAt:         time.Now().UTC().Add(localModelActionLifetime),
	}
	result, err := management.ActOnLocalModelsKit(c.Request.Context(), command)
	switch {
	case err == nil && result.Accepted:
		status := publicLocalModelsKitStatusFromInternal(result.Status)
		sanitizeLocalModelsKitStatusForViewer(status, true)
		response := httpapi.LocalModelsKitUpdateActionResponse{
			ComputerId: computerID,
			Action:     request.Action,
			Accepted:   true,
			Status:     status,
		}
		c.Header("Cache-Control", "no-store")
		c.JSON(http.StatusOK, response)
	case err == nil && result.Refusal != nil:
		code, known := localModelsKitRefusalCodes[result.Refusal.Code]
		if !known {
			a.logger.Warn("local_models_kit.action_refused", "computer_id", computerID, "action", command.Action, "refusal_code", result.Refusal.Code)
			code = httpapi.LocalModelsKitErrorCodeActionFailed
		}
		var details []httpapi.ErrorDetail
		if detail := strings.TrimSpace(result.Refusal.Detail); detail != "" {
			details = append(details, httpapi.ErrorDetail{Field: "detail", Reason: detail})
		}
		a.writeLocalModelsKitErrorDetails(c, code, details)
	case errors.Is(err, roomagent.ErrLocalComputerNotFound):
		a.writeError(c, http.StatusNotFound, "LOCAL_COMPUTER_NOT_FOUND", "Local Computer was not found")
	case errors.Is(err, roomagent.ErrLocalComputerOffline):
		a.writeLocalModelsKitError(c, httpapi.LocalModelsKitErrorCodeLocalComputerOffline)
	case errors.Is(err, roomagent.ErrLocalModelsKitUnsupported):
		a.writeLocalModelsKitError(c, httpapi.LocalModelsKitErrorCodeUnsupported)
	case errors.Is(err, roomagent.ErrLocalModelsKitTimeout):
		a.writeLocalModelsKitError(c, httpapi.LocalModelsKitErrorCodeActionUnconfirmed)
	default:
		a.logger.Error("local_models_kit.action_failed", "computer_id", computerID, "action", command.Action, "error", err)
		a.writeLocalModelsKitError(c, httpapi.LocalModelsKitErrorCodeServiceUnavailable)
	}
}

// recordAgentRuntimeLocalModelsKit stores a Computer's latest decoupled
// localmodels kit update status forwarded by Agent Service.
func (a *App) recordAgentRuntimeLocalModelsKit(c *gin.Context) {
	var request teamhubinternal.RecordLocalModelsKitRequest
	if !a.decodeAgentRuntimeStateBody(c, &request) {
		return
	}
	if request.ObservedAt.IsZero() || !validLocalModelsKitStatus(request.Status) {
		a.writeAgentRuntimeStateError(c, "decode Local Computer models kit status", agentruntimestate.ErrInvalid)
		return
	}
	snapshot, err := json.Marshal(request.Status)
	if err != nil {
		a.writeAgentRuntimeStateError(c, "encode Local Computer models kit status", err)
		return
	}
	err = a.agentRuntimeState.RecordLocalModelsKit(c.Request.Context(), agentruntimestate.RecordLocalModelsKitInput{
		ComputerID: request.ComputerId,
		Snapshot:   snapshot,
		ObservedAt: request.ObservedAt.UTC(),
	})
	if a.writeAgentRuntimeStateError(c, "record Local Computer models kit status", err) {
		return
	}
	c.Status(http.StatusNoContent)
}

func validLocalModelsKitActionRequest(request httpapi.LocalModelsKitUpdateActionRequest) bool {
	if !request.Action.Valid() {
		return false
	}
	allowsCheckApplyOptions := request.Action == httpapi.LocalModelsKitUpdateActionCheck ||
		request.Action == httpapi.LocalModelsKitUpdateActionApply
	if request.ForceRetry != nil && !allowsCheckApplyOptions {
		return false
	}
	if request.Channel != nil {
		if !allowsCheckApplyOptions || !request.Channel.Valid() {
			return false
		}
	}
	isSetAutoUpdate := request.Action == httpapi.LocalModelsKitUpdateActionSetAutoUpdate
	if isSetAutoUpdate && request.AutoUpdateEnabled == nil {
		return false
	}
	if !isSetAutoUpdate && request.AutoUpdateEnabled != nil {
		return false
	}
	return true
}

func validLocalModelsKitStatus(status teamhubinternal.LocalModelsKitUpdateStatus) bool {
	if !status.State.Valid() {
		return false
	}
	if status.CurrentOrigin != nil && !status.CurrentOrigin.Valid() {
		return false
	}
	if !validOptionalBoundedString(status.Channel, 32) ||
		!validOptionalBoundedString(status.CurrentVersion, 64) ||
		!validOptionalBoundedString(status.AvailableVersion, 64) ||
		!validOptionalBoundedString(status.IncompatibleReason, 128) ||
		!validOptionalBoundedString(status.MinLingerVersion, 64) ||
		!validOptionalBoundedString(status.ErrorCode, 128) ||
		!validOptionalBoundedString(status.ErrorMessage, 1000) ||
		!validOptionalBoundedString(status.RolledBackFrom, 64) ||
		!validOptionalBoundedString(status.RolledBackTo, 64) ||
		!validOptionalBoundedString(status.PreviousVersion, 64) ||
		!validOptionalPublicReleaseNotesURL(status.ReleaseNotesUrl) ||
		!validOptionalBoundedString(status.AutoUpdateSkipReason, 64) ||
		!validOptionalBoundedString(status.AutoUpdateLastError, 500) {
		return false
	}
	if !validOptionalNonNegativeInt64(status.DownloadBytes) ||
		!validOptionalNonNegativeInt64(status.DownloadedBytes) ||
		!validOptionalNonNegativeInt64(status.SpeedBps) {
		return false
	}
	if !validKitEnginesMap(status.CurrentEngines) ||
		!validKitEnginesMap(status.AvailableEngines) {
		return false
	}
	if status.ReleaseNotes != nil {
		if len(*status.ReleaseNotes) > 16 {
			return false
		}
		for locale, bullets := range *status.ReleaseNotes {
			if !validBoundedString(locale, 32) || len(bullets) > 32 {
				return false
			}
			for _, bullet := range bullets {
				if !validBoundedString(bullet, 500) {
					return false
				}
			}
		}
	}
	return true
}

func validOptionalBoundedString(value *string, maxRunes int) bool {
	if value == nil {
		return true
	}
	return validBoundedString(*value, maxRunes)
}

var (
	releaseNotesInternalHosts = map[string]struct{}{
		"localhost":                  {},
		"metadata.google.internal":   {},
		"metadata.goog":              {},
		"instance-data.ec2.internal": {},
	}
	releaseNotesInternalSuffixes = []string{
		".localhost",
		".local",
		".lan",
		".internal",
		".intranet",
		".corp",
		".home.arpa",
		".localdomain",
		".localnet",
		".private",
	}
)

func validOptionalPublicReleaseNotesURL(value *string) bool {
	if value == nil {
		return true
	}
	return validPublicReleaseNotesURL(*value)
}

func validPublicReleaseNotesURL(raw string) bool {
	if !validBoundedString(raw, 512) || strings.TrimSpace(raw) != raw {
		return false
	}
	if strings.ContainsAny(raw, "?#") {
		return false
	}
	parsed, err := url.Parse(raw)
	if err != nil || !strings.EqualFold(parsed.Scheme, "https") || parsed.User != nil || parsed.Host == "" || parsed.RawQuery != "" || parsed.Fragment != "" {
		return false
	}
	host := strings.ToLower(strings.TrimRight(parsed.Hostname(), "."))
	if host == "" {
		return false
	}
	if addr, err := netip.ParseAddr(host); err == nil {
		return urlpreview.IsPublicAddress(addr)
	}
	// Reject dotted non-canonical IPv4 literals (such as 127.1, 0177.0.0.1,
	// 0x7f.0.0.1): valid public DNS TLDs are never purely decimal or 0x-hex.
	if isNumericOrHexIPv4LikeHost(host) {
		return false
	}
	if _, forbidden := releaseNotesInternalHosts[host]; forbidden || !strings.Contains(host, ".") {
		return false
	}
	for _, suffix := range releaseNotesInternalSuffixes {
		if strings.HasSuffix(host, suffix) {
			return false
		}
	}
	return true
}

func isNumericOrHexIPv4LikeHost(host string) bool {
	idx := strings.LastIndexByte(host, '.')
	if idx < 0 || idx == len(host)-1 {
		return false
	}
	lastLabel := host[idx+1:]
	if strings.HasPrefix(lastLabel, "0x") && len(lastLabel) > 2 {
		for i := 2; i < len(lastLabel); i++ {
			c := lastLabel[i]
			if !((c >= '0' && c <= '9') || (c >= 'a' && c <= 'f')) {
				return false
			}
		}
		return true
	}
	for i := range len(lastLabel) {
		if lastLabel[i] < '0' || lastLabel[i] > '9' {
			return false
		}
	}
	return true
}

func validBoundedString(value string, maxRunes int) bool {
	return value != "" && utf8.ValidString(value) && utf8.RuneCountInString(value) <= maxRunes
}

func validOptionalNonNegativeInt64(value *int64) bool {
	return value == nil || *value >= 0
}

func validKitEnginesMap(engines *map[string]string) bool {
	if engines == nil {
		return true
	}
	if len(*engines) > 32 {
		return false
	}
	for k, v := range *engines {
		if !validBoundedString(k, 64) || !validBoundedString(v, 64) {
			return false
		}
	}
	return true
}

func publicLocalModelsKitStatusFromInternal(status *nodeservicesinternal.LocalModelsKitUpdateStatus) *httpapi.LocalModelsKitUpdateStatus {
	if status == nil {
		return nil
	}
	encoded, err := json.Marshal(status)
	if err != nil {
		return nil
	}
	var out httpapi.LocalModelsKitUpdateStatus
	if err := json.Unmarshal(encoded, &out); err != nil {
		return nil
	}
	return &out
}

func (a *App) writeLocalModelsKitError(c *gin.Context, code httpapi.LocalModelsKitErrorCode) {
	a.writeLocalModelsKitErrorDetails(c, code, nil)
}

func (a *App) writeLocalModelsKitErrorDetails(c *gin.Context, code httpapi.LocalModelsKitErrorCode, details []httpapi.ErrorDetail) {
	status, found := localModelsKitErrorStatuses[code]
	if !found {
		status = http.StatusConflict
	}
	a.writeErrorWithDetails(c, status, string(code), localModelsKitErrorMessages[code], details)
}
