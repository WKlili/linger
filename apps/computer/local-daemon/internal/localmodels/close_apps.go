package localmodels

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"slices"
	"strings"
	"time"

	wire "github.com/simplexai-labs/linger/contracts-go/runnergateway"
)

const (
	// closeAppsCommandTimeout caps one localmodels close-apps invocation so
	// the Daemon still has headroom inside the 30-second Runner Gateway RPC
	// budget to refresh the library snapshot before answering.
	closeAppsCommandTimeout = 25 * time.Second
	maxCloseAppsOutputBytes = 1 << 20
	maxCloseAppsBatchSize   = 32
	maxCloseAppsPoolSummary = 16
)

// CloseAppsRequest identifies a validated owner-approved batch of external
// desktop apps from a snapshot to close in graceful or force mode.
type CloseAppsRequest struct {
	SnapshotID string
	AppIDs     []string
	Mode       string
}

// CloseAppsError is a typed failure returned when closing external apps cannot
// run or is refused by localmodels.
type CloseAppsError struct {
	Code      string
	Message   string
	Retryable bool
}

// Error returns the human-readable failure message.
func (e *CloseAppsError) Error() string {
	if e.Message != "" {
		return e.Message
	}
	return e.Code
}

// ValidCloseAppsRequest reports whether req satisfies the close-apps wire
// schema and CLI argument safety invariants.
func ValidCloseAppsRequest(req CloseAppsRequest) bool {
	if !snapshotIDPattern.MatchString(req.SnapshotID) {
		return false
	}
	if req.Mode != "graceful" && req.Mode != "force" {
		return false
	}
	if len(req.AppIDs) == 0 || len(req.AppIDs) > maxCloseAppsBatchSize {
		return false
	}
	for i, id := range req.AppIDs {
		if !externalAppIDPattern.MatchString(id) || slices.Contains(req.AppIDs[:i], id) {
			return false
		}
	}
	return true
}

func closeAppsArguments(req CloseAppsRequest) []string {
	args := make([]string, 0, 10+len(req.AppIDs)*2)
	args = append(args, "-P", "-s", "-m", "localmodels", "close-apps", "--snapshot", req.SnapshotID)
	for _, appID := range req.AppIDs {
		args = append(args, "--app", appID)
	}
	args = append(args, "--mode", req.Mode, "--json")
	return args
}

type closeAppsToolOutput struct {
	Schema             string                     `json:"schema"`
	OK                 bool                       `json:"ok"`
	SnapshotID         string                     `json:"snapshot_id"`
	Mode               string                     `json:"mode"`
	AllClosed          *bool                      `json:"all_closed"`
	AvailableBytes     *float64                   `json:"available_bytes"`
	RamAvailableBytes  *float64                   `json:"ram_available_bytes"`
	VramAvailableBytes *float64                   `json:"vram_available_bytes"`
	Pools              []closeAppsToolPoolSummary `json:"pools"`
	Results            []closeAppsToolAppResult   `json:"results"`
	Error              struct {
		Code string `json:"code"`
	} `json:"error"`
}

type closeAppsToolPoolSummary struct {
	ID                   string   `json:"id"`
	AvailableBytes       *float64 `json:"available_bytes"`
	BeforeAvailableBytes *float64 `json:"before_available_bytes"`
	DeltaAvailableBytes  *float64 `json:"delta_available_bytes"`
}

type closeAppsToolAppResult struct {
	AppID                      string   `json:"app_id"`
	Name                       string   `json:"name"`
	Status                     string   `json:"status"`
	ReclaimedRamBytesEstimate  *float64 `json:"reclaimed_ram_bytes_estimate"`
	ReclaimedVramBytesEstimate *float64 `json:"reclaimed_vram_bytes_estimate"`
}

// CloseApps runs `localmodels close-apps` synchronously without a shell,
// refreshes the library snapshot before returning on success, and strips any
// process IDs from the returned wire result.
func (l *Library) CloseApps(ctx context.Context, req CloseAppsRequest, deadline time.Time) (wire.LocalModelsCloseAppsResult, error) {
	if l == nil || l.isStoppingOrClosed() {
		return wire.LocalModelsCloseAppsResult{}, &CloseAppsError{
			Code:    CodeToolFailed,
			Message: "Local model supervision has stopped.",
		}
	}
	if !ValidCloseAppsRequest(req) {
		return wire.LocalModelsCloseAppsResult{}, &CloseAppsError{
			Code:    "INVALID_REQUEST",
			Message: "The close-apps request is invalid.",
		}
	}
	tool := l.currentTool()
	if tool == nil || !tool.installed() {
		return wire.LocalModelsCloseAppsResult{}, &CloseAppsError{
			Code:    CodeToolNotInstalled,
			Message: "The localmodels tool is not installed on this Computer.",
		}
	}
	if supported, known := tool.HasSubcommandFromDisk("close-apps"); known && !supported {
		return wire.LocalModelsCloseAppsResult{}, mapCloseAppsToolError("unsupported")
	}

	runLimit := time.Now().Add(closeAppsCommandTimeout)
	if !deadline.IsZero() && deadline.Before(runLimit) {
		runLimit = deadline
	}
	runCtx, cancel := context.WithDeadline(ctx, runLimit)
	defer cancel()

	stdout, _, exitCode, err := tool.runBuffered(
		runCtx,
		l.environment,
		l.jobDirectory,
		"close-apps",
		maxCloseAppsOutputBytes,
		closeAppsArguments(req),
		nil,
	)
	if err != nil {
		if errors.Is(err, context.DeadlineExceeded) || errors.Is(err, context.Canceled) {
			return wire.LocalModelsCloseAppsResult{}, err
		}
		return wire.LocalModelsCloseAppsResult{}, &CloseAppsError{
			Code:      CodeToolFailed,
			Message:   "The Computer could not run close-apps.",
			Retryable: true,
		}
	}

	// With validated arguments an older argparse CLI exits 2 before it
	// can emit a JSON response for the unrecognized subcommand.
	if exitCode == 2 && len(bytes.TrimSpace(stdout)) == 0 {
		return wire.LocalModelsCloseAppsResult{}, mapCloseAppsToolError("unsupported")
	}
	var parsed closeAppsToolOutput
	if json.Unmarshal(stdout, &parsed) != nil || parsed.Schema != closeAppsSchema {
		return wire.LocalModelsCloseAppsResult{}, mapCloseAppsToolError("invalid_response")
	}
	if exitCode != 0 || !parsed.OK {
		return wire.LocalModelsCloseAppsResult{}, mapCloseAppsToolError(parsed.Error.Code)
	}

	result, err := mapCloseAppsResult(parsed, req)
	if err != nil {
		return wire.LocalModelsCloseAppsResult{}, &CloseAppsError{
			Code:    CodeToolFailed,
			Message: "The Computer returned an invalid close-apps response.",
		}
	}
	// Publish a fresh library snapshot before replying so TeamHub and Web see
	// the updated available memory alongside the close response.
	l.Refresh(l.ctx)
	return result, nil
}

// Error details from the tool may include host-local process information.
func mapCloseAppsToolError(code string) *CloseAppsError {
	switch code {
	case "invalid_args":
		return &CloseAppsError{Code: "INVALID_REQUEST", Message: "The close-apps request is invalid."}
	case "snapshot_not_found", "snapshot_expired", "snapshot_invalid", "app_not_in_snapshot":
		return &CloseAppsError{
			Code:    CodeCloseAppsSnapshotStale,
			Message: "The app list has expired. Refresh memory and select apps again.",
		}
	case "app_not_closeable":
		return &CloseAppsError{
			Code:    CodeCloseAppsAppNotCloseable,
			Message: "One or more selected apps cannot be closed from Linger.",
		}
	case "unsupported", "close_apps_unsupported", "not_supported":
		return &CloseAppsError{
			Code:    CodeCloseAppsUnsupported,
			Message: "Update localmodels on this Computer to close apps from Linger.",
		}
	default:
		return &CloseAppsError{
			Code:      CodeToolFailed,
			Message:   "The Computer could not close the selected apps.",
			Retryable: true,
		}
	}
}

func mapCloseAppsResult(doc closeAppsToolOutput, req CloseAppsRequest) (wire.LocalModelsCloseAppsResult, error) {
	if doc.SnapshotID != req.SnapshotID || doc.Mode != req.Mode || doc.AllClosed == nil || len(doc.Results) != len(req.AppIDs) {
		return wire.LocalModelsCloseAppsResult{}, errors.New("mismatched close-apps response")
	}
	results := make([]wire.LocalModelsCloseAppResult, 0, len(doc.Results))
	seen := make(map[string]bool, len(doc.Results))
	allClosed := true
	for _, entry := range doc.Results {
		if seen[entry.AppID] || !slices.Contains(req.AppIDs, entry.AppID) {
			return wire.LocalModelsCloseAppsResult{}, errors.New("unexpected app in close-apps result")
		}
		seen[entry.AppID] = true
		if entry.Status != "closed" && entry.Status != "still_running" && entry.Status != "access_denied" {
			return wire.LocalModelsCloseAppsResult{}, errors.New("invalid status in close-apps result")
		}
		allClosed = allClosed && entry.Status == "closed"
		results = append(results, wire.LocalModelsCloseAppResult{
			AppID:              entry.AppID,
			Name:               clip(strings.TrimSpace(entry.Name), 200),
			Status:             entry.Status,
			ReclaimedRamBytes:  counter(entry.ReclaimedRamBytesEstimate),
			ReclaimedVramBytes: counter(entry.ReclaimedVramBytesEstimate),
		})
	}
	if allClosed != *doc.AllClosed {
		return wire.LocalModelsCloseAppsResult{}, errors.New("inconsistent close-apps outcome")
	}
	var pools []wire.LocalModelsCloseAppsPoolSummary
	if len(doc.Pools) > 0 {
		pools = make([]wire.LocalModelsCloseAppsPoolSummary, 0, min(len(doc.Pools), maxCloseAppsPoolSummary))
		for _, pool := range doc.Pools {
			if len(pools) >= maxCloseAppsPoolSummary {
				break
			}
			if _, _, err := poolKind(pool.ID); err != nil || pool.AvailableBytes == nil {
				continue
			}
			pools = append(pools, wire.LocalModelsCloseAppsPoolSummary{
				ID:                   pool.ID,
				AvailableBytes:       bytesValue(*pool.AvailableBytes),
				BeforeAvailableBytes: counter(pool.BeforeAvailableBytes),
				DeltaAvailableBytes:  signedCounter(pool.DeltaAvailableBytes),
			})
		}
		if len(pools) == 0 {
			pools = nil
		}
	}
	return wire.LocalModelsCloseAppsResult{
		SnapshotID:         doc.SnapshotID,
		Mode:               doc.Mode,
		AllClosed:          allClosed,
		AvailableBytes:     counter(doc.AvailableBytes),
		RamAvailableBytes:  counter(doc.RamAvailableBytes),
		VramAvailableBytes: counter(doc.VramAvailableBytes),
		Pools:              pools,
		Results:            results,
	}, nil
}
