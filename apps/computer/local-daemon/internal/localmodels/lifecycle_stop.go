package localmodels

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"log/slog"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"sync"
	"syscall"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/platform/privatefs"
	wire "github.com/simplexai-labs/linger/contracts-go/runnergateway"
)

const (
	// DefaultStopAllTimeout bounds a full localmodels stop on Desktop quit or
	// explicit Daemon shutdown with --stop-models.
	DefaultStopAllTimeout = 15 * time.Second

	resumeModelsSchema          = "linger.localmodels-resume/v1"
	firstFullShutdownKitVersion = "0.1.0.dev108"
	stackDownSchema             = "localmodels.stack-down/v1"
	libraryUnloadAllSchema      = "localmodels.library-unload-all/v1"
	legacyControllerSchema      = "localmodels.service-controller/v1"

	maxResumeModelsBytes    = 64 << 10
	maxLegacyControlBytes   = 64 << 10
	defaultCancelPollEvery  = 500 * time.Millisecond
	defaultCancelWaitMax    = 10 * time.Second
	defaultStopProbeCap     = 30 * time.Second
	defaultStopUnloadCap    = 60 * time.Second
	defaultStopStackDownCap = 120 * time.Second
	defaultStackDownReserve = 30 * time.Second
	sidecarHTTPStopTimeout  = 3 * time.Second
	sidecarExitPollWait     = 2 * time.Second
	sidecarExitPollInterval = 50 * time.Millisecond
	legacyControllerTimeout = 2 * time.Second
	cacheFlushStepTimeout   = 2500 * time.Millisecond
	cacheFlushBodyTimeoutMs = 2000
	maxCacheFlushBodyBytes  = 4096

	offlineLifecycleLockRetry = 50 * time.Millisecond
)

var stopErrorCodePattern = regexp.MustCompile(`^[A-Z][A-Z_]{0,63}$`)

// StopOptions configures a unified StopAll run.
type StopOptions struct {
	// Timeout bounds the entire stop orchestration. Zero uses DefaultStopAllTimeout (15s).
	Timeout time.Duration
	// KeepController skips legacy foundations controller retirement when true.
	KeepController bool
	// FoundationsRoot overrides <home>/runtime/model-services when non-empty.
	FoundationsRoot string
	// StateDirectory provides the localmodels state directory when no verified
	// Python tool kit is installed so direct HTTP sidecar shutdown still runs.
	StateDirectory string
	// Speech and Tts are optional live Daemon sidecar managers whose in-memory
	// state is cleared after stopping.
	Speech *SpeechLibrary
	Tts    *TtsLibrary
	// HTTPClient overrides the direct loopback HTTP client in tests.
	HTTPClient *http.Client
	// CancelPollEvery, CancelWaitMax, and StackDownReserve override internal
	// timers in tests when positive.
	CancelPollEvery  time.Duration
	CancelWaitMax    time.Duration
	StackDownReserve time.Duration
	// TempDir overrides the temporary output directory for buffered tool calls.
	TempDir string
}

// StopResult summarizes one StopAll run.
type StopResult struct {
	OK               bool     `json:"ok"`
	ResumableModels  []string `json:"resumable_models,omitempty"`
	UnloadedModels   []string `json:"unloaded_models,omitempty"`
	CancelledModels  []string `json:"cancelled_models,omitempty"`
	StoppedSidecars  []string `json:"stopped_sidecars,omitempty"`
	UsedFullShutdown bool     `json:"used_full_shutdown,omitempty"`
	Errors           []string `json:"errors,omitempty"`
}

type resumeModelsDoc struct {
	Schema string   `json:"schema"`
	Models []string `json:"models"`
}

// ResumeModelsFile returns <home>/runtime/localmodels/resume-models.json
// sibling to stateDir (<home>/runtime/localmodels/state), or "" when stateDir
// is empty.
func ResumeModelsFile(stateDir string) string {
	trimmed := strings.TrimSpace(stateDir)
	if trimmed == "" {
		return ""
	}
	return filepath.Join(filepath.Dir(filepath.Clean(trimmed)), "resume-models.json")
}

// PlanFile returns <home>/runtime/localmodels/plan.json sibling to stateDir,
// or "" when stateDir is empty.
func PlanFile(stateDir string) string {
	trimmed := strings.TrimSpace(stateDir)
	if trimmed == "" {
		return ""
	}
	return filepath.Join(filepath.Dir(filepath.Clean(trimmed)), "plan.json")
}

// FoundationsRoot returns <home>/runtime/model-services sibling to
// <home>/runtime/localmodels, or "" when stateDir is empty.
func FoundationsRoot(stateDir string) string {
	trimmed := strings.TrimSpace(stateDir)
	if trimmed == "" {
		return ""
	}
	return filepath.Clean(filepath.Join(trimmed, "..", "..", "model-services"))
}

// ReadResumeLocalModels reads the persisted post-stop local model list,
// returning (models, true) when a valid record exists (including an explicit
// empty slice) or (nil, false) when absent or invalid.
func ReadResumeLocalModels(stateDir string) ([]string, bool) {
	path := ResumeModelsFile(stateDir)
	if path == "" {
		return nil, false
	}
	info, err := os.Lstat(path)
	if err != nil || !info.Mode().IsRegular() || !ownedByCurrentUser(info) || info.Size() > maxResumeModelsBytes {
		return nil, false
	}
	raw, err := readBounded(path, maxResumeModelsBytes)
	if err != nil {
		return nil, false
	}
	var doc struct {
		Schema string    `json:"schema"`
		Models *[]string `json:"models"`
	}
	if json.Unmarshal(raw, &doc) != nil || doc.Schema != resumeModelsSchema || doc.Models == nil {
		return nil, false
	}
	return uniqueValidModelIDs(*doc.Models), true
}

// WriteResumeLocalModels atomically persists models in resume-models.json with
// owner-only permissions.
func WriteResumeLocalModels(stateDir string, models []string) error {
	path := ResumeModelsFile(stateDir)
	if path == "" {
		return errors.New("state directory is empty")
	}
	cleaned := uniqueValidModelIDs(models)
	if cleaned == nil {
		cleaned = []string{}
	}
	return writePrivateJSON(path, resumeModelsDoc{
		Schema: resumeModelsSchema,
		Models: cleaned,
	})
}

// ClearResumeLocalModels removes any persisted resume-models.json file.
func ClearResumeLocalModels(stateDir string) error {
	path := ResumeModelsFile(stateDir)
	if path == "" {
		return nil
	}
	err := os.Remove(path)
	if errors.Is(err, fs.ErrNotExist) {
		return nil
	}
	return err
}

// AcquireOfflineLifecycleLock acquires an exclusive kernel-managed file lock
// under stateDir to serialize localmodels stop and startup restore across the
// resident Daemon and stateless offline CLI invocations without creating
// operation.sqlite. The OS releases the lock immediately on process exit,
// crash, or hard kill. When stateDir does not exist yet, it returns a no-op
// unlock.
func AcquireOfflineLifecycleLock(ctx context.Context, stateDir string) (func(), error) {
	trimmed := strings.TrimSpace(stateDir)
	if trimmed == "" || !dirExists(trimmed) {
		return func() {}, nil
	}
	lockPath := filepath.Join(filepath.Clean(trimmed), "daemon-localmodels.lock")
	for {
		if err := ctx.Err(); err != nil {
			return nil, err
		}
		lockFile, acquired, err := privatefs.AcquireLock(lockPath)
		if err != nil {
			return nil, err
		}
		if acquired {
			var once sync.Once
			return func() {
				once.Do(func() {
					privatefs.ReleaseLock(lockFile)
				})
			}, nil
		}
		timer := time.NewTimer(offlineLifecycleLockRetry)
		select {
		case <-ctx.Done():
			timer.Stop()
			return nil, ctx.Err()
		case <-timer.C:
		}
	}
}

func uniqueValidModelIDs(values []string) []string {
	if len(values) == 0 {
		return []string{}
	}
	seen := make(map[string]struct{}, len(values))
	result := make([]string, 0, len(values))
	for _, value := range values {
		trimmed := strings.TrimSpace(value)
		if !ValidModelID(trimmed) {
			continue
		}
		if _, dup := seen[trimmed]; dup {
			continue
		}
		seen[trimmed] = struct{}{}
		result = append(result, trimmed)
	}
	return result
}

func isNonRecoverableFailedErrorCode(code string) bool {
	trimmed := strings.TrimSpace(code)
	return trimmed == "INVALID_STATE" || slices.Contains(stoppedDownloadCodes, trimmed)
}

func newDirectLoopbackStopClient(timeout time.Duration) *http.Client {
	var transport *http.Transport
	if base, ok := http.DefaultTransport.(*http.Transport); ok {
		transport = base.Clone()
		transport.Proxy = nil
		transport.DisableKeepAlives = true
	} else {
		transport = &http.Transport{Proxy: nil, DisableKeepAlives: true}
	}
	return &http.Client{
		Timeout:   timeout,
		Transport: transport,
		CheckRedirect: func(*http.Request, []*http.Request) error {
			return http.ErrUseLastResponse
		},
	}
}

// HasInstalledTool reports whether the library is bound to an installed
// localmodels tool kit on disk.
func (l *Library) HasInstalledTool() bool {
	tool := l.currentTool()
	return tool != nil && tool.installed()
}

// StopAll records active LLM models into resume-models.json, cancels active
// LLM/Speech/TTS jobs, unloads loaded LLMs, stops Speech and TTS sidecars, and
// clears Daemon in-memory state within a bounded budget.
func (l *Library) StopAll(ctx context.Context, opts StopOptions) (StopResult, error) {
	if l == nil {
		return StopResult{OK: true}, nil
	}
	endStop := l.beginStopAll()
	defer endStop()
	l.lifecycleMu.Lock()
	defer l.lifecycleMu.Unlock()

	timeout := opts.Timeout
	if timeout <= 0 {
		timeout = DefaultStopAllTimeout
	}
	lockCtx, lockCancel := context.WithTimeout(ctx, timeout)
	defer lockCancel()

	l.waitPreLaunch(lockCtx)
	if err := lockCtx.Err(); err != nil {
		return StopResult{OK: false, Errors: []string{fmt.Sprintf("wait for in-flight localmodels launches: %v", err)}}, err
	}

	tool := l.currentTool()
	stateDir := strings.TrimSpace(opts.StateDirectory)
	if stateDir == "" && tool != nil {
		stateDir = strings.TrimSpace(tool.StateDirectory)
	}
	if stateDir != "" {
		unlock, err := AcquireOfflineLifecycleLock(lockCtx, stateDir)
		if err != nil {
			return StopResult{OK: false, Errors: []string{fmt.Sprintf("acquire localmodels lifecycle lock: %v", err)}}, err
		}
		defer unlock()
	}

	l.cancelAllProbes()
	l.cancelAllPrefixWarmups()

	tempDir := opts.TempDir
	if tempDir == "" {
		tempDir = l.jobDirectory
	}
	return stopAll(lockCtx, tool, l.environment, tempDir, l, opts)
}

// StopAllOffline runs the unified localmodels stop sequence outside a resident
// Daemon (for pre-enrollment Desktop quit or standalone CLI teardown).
func StopAllOffline(ctx context.Context, tool *Tool, environment map[string]string, opts StopOptions) (StopResult, error) {
	return stopAll(ctx, tool, environment, opts.TempDir, nil, opts)
}

func stopAll(
	ctx context.Context,
	tool *Tool,
	environment map[string]string,
	tempDir string,
	lib *Library,
	opts StopOptions,
) (StopResult, error) {
	timeout := opts.Timeout
	if timeout <= 0 {
		timeout = DefaultStopAllTimeout
	}
	stopCtx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	deadline, _ := stopCtx.Deadline()

	httpClient := opts.HTTPClient
	if httpClient == nil {
		owned := newDirectLoopbackStopClient(sidecarHTTPStopTimeout)
		defer owned.CloseIdleConnections()
		httpClient = owned
	}

	var stateDir string
	if tool != nil {
		stateDir = strings.TrimSpace(tool.StateDirectory)
	}
	if stateDir == "" {
		stateDir = strings.TrimSpace(opts.StateDirectory)
	}
	foundationsRoot := strings.TrimSpace(opts.FoundationsRoot)
	if foundationsRoot == "" && stateDir != "" {
		foundationsRoot = FoundationsRoot(stateDir)
	}

	untouchedHome := stateDir != "" && !dirExists(filepath.Dir(filepath.Clean(stateDir)))
	stopSidecarInFlightLoads(stopCtx, opts.Speech, opts.Tts)
	if tool == nil || !tool.installed() || untouchedHome {
		result := StopResult{OK: true}
		if stateDir != "" && !untouchedHome {
			if stopped, _ := tryDirectSidecarShutdown(stopCtx, stateDir, "speech", httpClient); stopped {
				result.StoppedSidecars = appendUnique(result.StoppedSidecars, "speech")
			}
			if stopped, _ := tryDirectSidecarShutdown(stopCtx, stateDir, "tts", httpClient); stopped {
				result.StoppedSidecars = appendUnique(result.StoppedSidecars, "tts")
			}
		}
		if !opts.KeepController && foundationsRoot != "" {
			retireLegacyFoundationsController(stopCtx, foundationsRoot, httpClient)
		}
		resetStateDir := stateDir
		if untouchedHome {
			resetStateDir = ""
		}
		resetInMemoryAfterStop(lib, opts.Speech, opts.Tts, resetStateDir)
		return result, nil
	}

	result := StopResult{}
	if tempDir == "" {
		tempDir = os.TempDir()
	}

	// Step 1: Capture active/resumable LLM models from disk records, job files,
	// and live snapshot before unloading so a quit or mid-stop crash preserves
	// what to restore on next launch.
	preResumable, hasDownloadedDisk := collectPreStopResumableModels(stateDir, lib)
	if len(preResumable) > 0 || hasDownloadedDisk {
		if err := persistResumeModels(stateDir, preResumable, hasDownloadedDisk); err != nil {
			slog.Warn("local_models.resume_record_write_failed", "error", err)
		}
		result.ResumableModels = uniqueValidModelIDs(preResumable)
	}

	// Step 2: Shut down live Speech and TTS sidecars over the shared loopback
	// HTTP client, discovered from runtime-index.json or runtime.json.
	speechStoppedViaHTTP, speechHasJobs := tryDirectSidecarShutdown(stopCtx, stateDir, "speech", httpClient)
	if speechStoppedViaHTTP {
		result.StoppedSidecars = appendUnique(result.StoppedSidecars, "speech")
	}
	ttsStoppedViaHTTP, ttsHasJobs := tryDirectSidecarShutdown(stopCtx, stateDir, "tts", httpClient)
	if ttsStoppedViaHTTP {
		result.StoppedSidecars = appendUnique(result.StoppedSidecars, "tts")
	}

	// Step 2.5: Explicitly flush completed in-memory conversations and prompt
	// prefixes to SSD on every loaded local LLM before stopping model servers.
	// Bounded and best-effort so older engines/kits or unreachable servers never
	// delay or fail quit.
	flushLoadedLocalModelCaches(stopCtx, deadline, stateDir, lib, nil, httpClient)

	// Step 3: Prefer single-call full shutdown (stack down --all --json /
	// library unload --all --json) when supported by the installed kit, falling
	// back seamlessly on older kits.
	fullShutdownHandled := false
	libraryHandled := false
	if toolMightSupportFullShutdown(tool) {
		if !opts.KeepController {
			handled, unsupported := runStackDownAll(stopCtx, tool, environment, tempDir, foundationsRoot, stateDir, &result)
			if handled {
				fullShutdownHandled = true
				libraryHandled = true
			} else if unsupported {
				// Some kits or fixtures may support library unload --all independently.
				if unloadHandled, _ := runLibraryUnloadAll(stopCtx, tool, environment, tempDir, stateDir, &result); unloadHandled {
					libraryHandled = true
				}
			}
		} else {
			if unloadHandled, _ := runLibraryUnloadAll(stopCtx, tool, environment, tempDir, stateDir, &result); unloadHandled {
				libraryHandled = true
			}
		}
	}

	// Step 4: Fallback path for <= dev106 kits (or when KeepController skipped
	// stack down --all): per-model library cancel/unload + speech/tts CLI stop
	// + legacy foundations retirement + stack down with budget reservation.
	if !fullShutdownHandled {
		runLegacyStopFallback(
			stopCtx,
			deadline,
			timeout,
			tool,
			environment,
			tempDir,
			stateDir,
			foundationsRoot,
			httpClient,
			libraryHandled,
			speechStoppedViaHTTP && !speechHasJobs,
			ttsStoppedViaHTTP && !ttsHasJobs,
			opts,
			&result,
		)
	}

	// Step 5: Reset Daemon in-memory state so no stale loaded snapshots remain.
	resetInMemoryAfterStop(lib, opts.Speech, opts.Tts, stateDir)
	result.ResumableModels = uniqueValidModelIDs(result.ResumableModels)
	result.UnloadedModels = uniqueValidModelIDs(result.UnloadedModels)
	result.CancelledModels = uniqueValidModelIDs(result.CancelledModels)
	result.OK = len(result.Errors) == 0
	return result, nil
}

func collectPreStopResumableModels(stateDir string, lib *Library) (resumable []string, hasAny bool) {
	seen := make(map[string]struct{})
	add := func(id string) {
		if !ValidModelID(id) {
			return
		}
		if _, dup := seen[id]; dup {
			return
		}
		seen[id] = struct{}{}
		resumable = append(resumable, id)
	}
	if stateDir != "" {
		scan := readDiskModelRecords(stateDir)
		records := scan.records
		if scan.fromRuntimeIndex {
			fallback := scanLibraryModelFiles(stateDir)
			records = mergeDiskRecords(records, fallback.records)
		}
		for _, rec := range records {
			hasAny = true
			if rec.State == "loaded" || rec.State == "starting" || rec.State == "loading" {
				add(rec.ID)
			} else if rec.State == "failed" && !isNonRecoverableFailedErrorCode(rec.ErrorCode) {
				add(rec.ID)
			}
		}
		for _, id := range readDiskLoadJobModelIDs(stateDir) {
			hasAny = true
			add(id)
		}
	}
	if lib != nil {
		if snap := lib.Snapshot(); snap != nil && snap.Available {
			for _, row := range snap.Models {
				if !ValidModelID(row.ID) {
					continue
				}
				if row.State != "absent" {
					hasAny = true
				}
				if row.State == "loaded" || row.State == "loading" {
					add(row.ID)
				} else if row.State == "failed" {
					errCode := ""
					if row.Error != nil {
						errCode = row.Error.Code
					}
					if !isNonRecoverableFailedErrorCode(errCode) {
						add(row.ID)
					}
				}
			}
		}
	}
	return resumable, hasAny
}

type cacheFlushTarget struct {
	id       string
	flushURL string
	apiKey   string
}

func resolveFlushAPIKey(baseURL, keyFile, deployDir string, spec *DirectPiModelSpec) string {
	if trimmed := strings.TrimSpace(keyFile); trimmed != "" {
		if key := readTelemetryAPIKey(trimmed); key != "" {
			return key
		}
	}
	if spec != nil && (strings.TrimSpace(spec.BaseURL) == "" || sameEndpointRoot(spec.BaseURL, baseURL)) {
		if trimmed := strings.TrimSpace(spec.APIKeyFile); trimmed != "" {
			if key := readTelemetryAPIKey(trimmed); key != "" {
				return key
			}
		}
	}
	if trimmed := strings.TrimSpace(deployDir); trimmed != "" {
		if key := readTelemetryAPIKey(filepath.Join(trimmed, "api-key")); key != "" {
			return key
		}
	}
	return ""
}

func collectCacheFlushTargets(stateDir string, lib *Library, onlyModelIDs []string) []cacheFlushTarget {
	var allowIDs map[string]struct{}
	if len(onlyModelIDs) > 0 {
		allowIDs = make(map[string]struct{}, len(onlyModelIDs))
		for _, id := range onlyModelIDs {
			if trimmed := strings.TrimSpace(id); trimmed != "" {
				allowIDs[trimmed] = struct{}{}
			}
		}
		if len(allowIDs) == 0 {
			return nil
		}
	}

	seenURL := make(map[string]int)
	targets := make([]cacheFlushTarget, 0, 4)
	keyByURL := make(map[string]string)

	addTarget := func(id, baseURL, apiKey string) {
		if allowIDs != nil {
			if _, ok := allowIDs[id]; !ok {
				return
			}
		}
		flushURL := loopbackEngineURL(baseURL, "/v1/cache/flush")
		if flushURL == "" {
			return
		}
		norm := strings.ToLower(flushURL)
		if apiKey == "" {
			apiKey = keyByURL[norm]
		} else if _, exists := keyByURL[norm]; !exists {
			keyByURL[norm] = apiKey
		}
		if idx, dup := seenURL[norm]; dup {
			if targets[idx].apiKey == "" && apiKey != "" {
				targets[idx].apiKey = apiKey
			}
			return
		}
		seenURL[norm] = len(targets)
		targets = append(targets, cacheFlushTarget{
			id:       id,
			flushURL: flushURL,
			apiKey:   apiKey,
		})
	}

	if lib != nil {
		for _, spec := range lib.Specs() {
			if spec.APIKeyFile == "" {
				continue
			}
			key := readTelemetryAPIKey(spec.APIKeyFile)
			if key == "" {
				continue
			}
			if flushURL := loopbackEngineURL(spec.BaseURL, "/v1/cache/flush"); flushURL != "" {
				keyByURL[strings.ToLower(flushURL)] = key
			}
		}
	}

	seenDiskID := make(map[string]struct{})
	if stateDir != "" {
		scan := readDiskModelRecords(stateDir)
		fallbackByID := make(map[string]diskModelRecord)
		if scan.fromRuntimeIndex {
			fallback := scanLibraryModelFiles(stateDir)
			for _, rec := range fallback.records {
				fallbackByID[rec.ID] = rec
			}
		}
		for _, rec := range scan.records {
			seenDiskID[rec.ID] = struct{}{}
			if strings.TrimSpace(rec.State) != "loaded" {
				continue
			}
			keyFile, deployDir, spec := rec.APIKeyFile, rec.DeployDir, rec.PiSpec
			if fb, ok := fallbackByID[rec.ID]; ok &&
				(strings.TrimSpace(fb.BaseURL) == "" || sameEndpointRoot(fb.BaseURL, rec.BaseURL)) {
				if keyFile == "" {
					keyFile = fb.APIKeyFile
				}
				if deployDir == "" {
					deployDir = fb.DeployDir
				}
				if spec == nil {
					spec = fb.PiSpec
				}
			}
			apiKey := resolveFlushAPIKey(rec.BaseURL, keyFile, deployDir, spec)
			addTarget(rec.ID, rec.BaseURL, apiKey)
		}
		if scan.fromRuntimeIndex {
			for _, rec := range fallbackByID {
				if _, seen := seenDiskID[rec.ID]; seen {
					continue
				}
				seenDiskID[rec.ID] = struct{}{}
				if strings.TrimSpace(rec.State) != "loaded" {
					continue
				}
				apiKey := resolveFlushAPIKey(rec.BaseURL, rec.APIKeyFile, rec.DeployDir, rec.PiSpec)
				addTarget(rec.ID, rec.BaseURL, apiKey)
			}
		}
	}

	if lib != nil {
		if snap := lib.Snapshot(); snap != nil && snap.Available {
			for _, row := range snap.Models {
				if _, seenOnDisk := seenDiskID[row.ID]; seenOnDisk {
					continue
				}
				if row.State != "loaded" || row.Endpoint == nil || strings.TrimSpace(row.Endpoint.BaseURL) == "" {
					continue
				}
				// Keys bind strictly by endpoint URL (keyByURL), never by model ID across ports.
				addTarget(row.ID, row.Endpoint.BaseURL, "")
			}
		}
	}

	if len(targets) > maxEngineTelemetryModels {
		targets = targets[:maxEngineTelemetryModels]
	}
	return targets
}

// flushLoadedLocalModelCaches sends a bounded, parallel POST /v1/cache/flush
// to every loaded local model's loopback endpoint so completed in-memory
// conversations and prompt prefixes are persisted to SSD before unload/quit.
// When onlyModelIDs is empty, all loaded models are flushed; otherwise only
// listed model IDs are targeted. Unsupported endpoints (404/405/501) and
// transient failures are ignored so older kits/engines or busy models never
// block shutdown.
func flushLoadedLocalModelCaches(
	ctx context.Context,
	deadline time.Time,
	stateDir string,
	lib *Library,
	onlyModelIDs []string,
	client *http.Client,
) {
	if ctx == nil || ctx.Err() != nil {
		return
	}
	targets := collectCacheFlushTargets(stateDir, lib, onlyModelIDs)
	if len(targets) == 0 {
		return
	}
	budget := cacheFlushStepTimeout
	if !deadline.IsZero() {
		remaining := time.Until(deadline)
		if remaining <= 0 {
			return
		}
		if remaining < 6*time.Second {
			budget = min(budget, remaining/3)
		}
	}
	if budget < 100*time.Millisecond {
		return
	}
	bodyTimeoutMs := min(cacheFlushBodyTimeoutMs, max(100, int(budget.Milliseconds())-250))
	payload := []byte(fmt.Sprintf(`{"timeout_ms":%d}`, bodyTimeoutMs))

	if client == nil {
		owned := newDirectLoopbackStopClient(budget)
		defer owned.CloseIdleConnections()
		client = owned
	}

	flushCtx, cancel := context.WithTimeout(ctx, budget)
	defer cancel()

	var wg sync.WaitGroup
	sem := make(chan struct{}, 4)
	for _, target := range targets {
		wg.Add(1)
		go func(t cacheFlushTarget) {
			defer wg.Done()
			select {
			case sem <- struct{}{}:
				defer func() { <-sem }()
			case <-flushCtx.Done():
				return
			}
			postCacheFlush(flushCtx, client, t, payload)
		}(target)
	}
	wg.Wait()
}

func postCacheFlush(ctx context.Context, client *http.Client, target cacheFlushTarget, payload []byte) {
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, target.flushURL, bytes.NewReader(payload))
	if err != nil {
		return
	}
	req.Close = true
	req.Header.Set("Connection", "close")
	req.Header.Set("Content-Type", "application/json")
	if target.apiKey != "" {
		req.Header.Set("Authorization", "Bearer "+target.apiKey)
	}
	resp, err := client.Do(req)
	if err != nil {
		slog.Debug("local_models.cache_flush_skipped", "model", target.id, "error", err)
		return
	}
	body, _ := io.ReadAll(io.LimitReader(resp.Body, maxCacheFlushBodyBytes))
	_ = resp.Body.Close()
	if resp.StatusCode == http.StatusOK {
		var doc struct {
			Status   string  `json:"status"`
			Flushed  int     `json:"flushed"`
			Skipped  int     `json:"skipped"`
			TimedOut bool    `json:"timed_out"`
			MS       float64 `json:"ms"`
		}
		if json.Unmarshal(body, &doc) == nil {
			slog.Info("local_models.cache_flushed",
				"model", target.id,
				"status", doc.Status,
				"flushed", doc.Flushed,
				"skipped", doc.Skipped,
				"timed_out", doc.TimedOut,
				"ms", doc.MS,
			)
		} else {
			slog.Info("local_models.cache_flushed", "model", target.id, "http_status", resp.StatusCode)
		}
		return
	}
	slog.Debug("local_models.cache_flush_unsupported", "model", target.id, "http_status", resp.StatusCode)
}

func readDiskLoadJobModelIDs(stateDir string) []string {
	jobsDir := filepath.Join(filepath.Clean(stateDir), "library", "jobs")
	entries, err := os.ReadDir(jobsDir)
	if err != nil {
		return nil
	}
	var ids []string
	for _, entry := range entries {
		if entry.IsDir() || !isSafeJSONEntryName(entry.Name()) {
			continue
		}
		path := filepath.Join(jobsDir, entry.Name())
		info, statErr := os.Lstat(path)
		if statErr != nil || !info.Mode().IsRegular() {
			continue
		}
		raw, readErr := readBounded(path, maxResumeModelsBytes)
		if readErr != nil {
			continue
		}
		var doc struct {
			Kind    string `json:"kind"`
			ModelID string `json:"model_id"`
			ID      string `json:"id"`
		}
		if json.Unmarshal(raw, &doc) != nil {
			continue
		}
		if doc.Kind != "load" {
			continue
		}
		modelID := strings.TrimSpace(doc.ModelID)
		if !ValidModelID(modelID) {
			modelID = strings.TrimSpace(doc.ID)
		}
		if ValidModelID(modelID) {
			ids = append(ids, modelID)
		}
	}
	return uniqueValidModelIDs(ids)
}

// persistResumeModels records active models before unloading without wiping a
// pending non-empty resume list during chained stops where models are already idle.
func persistResumeModels(stateDir string, resumable []string, hasAnyModels bool) error {
	if stateDir == "" {
		return nil
	}
	existing, hasExisting := ReadResumeLocalModels(stateDir)
	cleaned := uniqueValidModelIDs(resumable)
	if len(cleaned) > 0 {
		merged := append(append([]string(nil), cleaned...), existing...)
		return WriteResumeLocalModels(stateDir, merged)
	}
	if hasAnyModels && (!hasExisting || len(existing) == 0) {
		return WriteResumeLocalModels(stateDir, []string{})
	}
	return nil
}

func hasSidecarActiveJobFiles(stateDir, subdir string) bool {
	if strings.TrimSpace(stateDir) == "" || subdir == "" {
		return false
	}
	entries, err := os.ReadDir(filepath.Join(filepath.Clean(stateDir), subdir, "jobs"))
	if err != nil {
		return false
	}
	for _, entry := range entries {
		if entry.IsDir() {
			continue
		}
		name := entry.Name()
		if strings.HasSuffix(name, ".json") || strings.HasSuffix(name, ".pid") {
			return true
		}
	}
	return false
}

// tryDirectSidecarShutdown stops a live speech or tts sidecar through the
// shared loopback client. Discovery follows runtime-index.json, then
// runtime.json, and refuses a stopped or non-loopback endpoint. Exit is
// confirmed by a short health poll so callers fall back to the CLI only when
// the sidecar stays up or has active background jobs.
func tryDirectSidecarShutdown(
	ctx context.Context,
	stateDir, subdir string,
	client *http.Client,
) (stopped bool, hasActiveJobs bool) {
	hasActiveJobs = hasSidecarActiveJobFiles(stateDir, subdir)
	ep, err := discoverSidecarEndpoint(stateDir, subdir)
	if err != nil {
		return false, hasActiveJobs
	}
	reqCtx, cancel := context.WithTimeout(ctx, sidecarHTTPStopTimeout)
	defer cancel()
	httpClient := newSidecarHTTPClient(client)
	outcome, _, shutdownErr := httpClient.Shutdown(reqCtx, subdir, ep)
	if outcome != sidecarHTTPOK || shutdownErr != nil {
		return false, hasActiveJobs
	}
	waitDeadline := time.Now().Add(sidecarExitPollWait)
	for time.Now().Before(waitDeadline) {
		if ctx.Err() != nil {
			return false, hasActiveJobs
		}
		probeCtx, probeCancel := context.WithTimeout(ctx, fastPathHealthTimeout)
		_, healthOutcome, _ := httpClient.Health(probeCtx, ep)
		probeCancel()
		if healthOutcome != sidecarHTTPOK {
			if healthOutcome == sidecarHTTPContextDone && ctx.Err() != nil {
				return false, hasActiveJobs
			}
			return true, hasActiveJobs
		}
		timer := time.NewTimer(sidecarExitPollInterval)
		select {
		case <-ctx.Done():
			timer.Stop()
			return false, hasActiveJobs
		case <-timer.C:
		}
	}
	return false, hasActiveJobs
}

func stopSidecarInFlightLoads(ctx context.Context, speech *SpeechLibrary, tts *TtsLibrary) {
	if speech != nil {
		speech.startMu.Lock()
		_ = speech.stopSupersededLoad(ctx, time.Time{})
		speech.startMu.Unlock()
	}
	if tts != nil {
		tts.startMu.Lock()
		_ = tts.stopSupersededLoad(ctx, time.Time{})
		tts.startMu.Unlock()
	}
}

func toolMightSupportFullShutdown(tool *Tool) bool {
	if tool == nil {
		return false
	}
	if supported, known := tool.HasCapabilityFromDisk("library_unload_all"); known {
		return supported
	}
	if modDir := strings.TrimSpace(tool.ModuleDirectory); modDir != "" {
		unloadPy := filepath.Join(filepath.Clean(modDir), "localmodels", "library_unload.py")
		if info, err := os.Lstat(unloadPy); err == nil && info.Mode().IsRegular() {
			return true
		}
	}
	if version := tool.CachedOrDiskVersion(); version != "" {
		if atLeast, ok := localmodelsVersionAtLeast(version, firstFullShutdownKitVersion); ok {
			return atLeast
		}
	}
	return true
}

func isUnsupportedAllFlag(exitCode int, stdout, stderr []byte) bool {
	if exitCode == 0 {
		return false
	}
	lowerErr := strings.ToLower(string(stderr))
	if strings.Contains(lowerErr, "unrecognized arguments") ||
		strings.Contains(lowerErr, "no such option") ||
		strings.Contains(lowerErr, "unknown option") ||
		strings.Contains(lowerErr, "unknown flag") {
		return true
	}
	trimmedOut := bytes.TrimSpace(stdout)
	return exitCode == 2 && len(trimmedOut) == 0
}

type stackDownAllDoc struct {
	Schema string `json:"schema"`
	Scope  string `json:"scope"`
	OK     bool   `json:"ok"`
	Parts  []struct {
		Name   string `json:"name"`
		Task   string `json:"task"`
		Action string `json:"action"`
		Detail string `json:"detail"`
	} `json:"parts"`
	Subsystems *struct {
		Stack       stackDownSubsystemDoc `json:"stack"`
		Library     stackDownSubsystemDoc `json:"library"`
		Sidecars    stackDownSubsystemDoc `json:"sidecars"`
		Foundations stackDownSubsystemDoc `json:"foundations"`
	} `json:"subsystems"`
}

type stackDownSubsystemDoc struct {
	Stopped []string `json:"stopped"`
	Skipped []string `json:"skipped"`
	Errors  []struct {
		Name   string `json:"name"`
		Code   string `json:"code"`
		Detail string `json:"detail"`
	} `json:"errors"`
}

func runStackDownAll(
	ctx context.Context,
	tool *Tool,
	environment map[string]string,
	tempDir, foundationsRoot, stateDir string,
	result *StopResult,
) (handled bool, unsupported bool) {
	args := []string{"-P", "-s", "-m", "localmodels", "stack", "down", "--all"}
	if foundationsRoot != "" && dirExists(foundationsRoot) {
		args = append(args, "--foundations-root", foundationsRoot)
	}
	args = append(args, "--json")

	_, legacyBifrostDir := detectLegacyBifrostState(stateDir)
	stdout, stderr, exitCode, err := tool.runBufferedWith(
		ctx,
		environment,
		tempDir,
		"stop-all",
		maxEventLine,
		args,
		nil,
		withLegacyBifrostDir(legacyBifrostDir),
	)
	if err != nil {
		if ctx.Err() != nil {
			result.Errors = append(result.Errors, fmt.Sprintf("localmodels stack down --all: %v", err))
			return true, false
		}
		return false, true
	}
	var doc stackDownAllDoc
	if jsonDoc := lastJSONDocument(stdout); len(jsonDoc) > 0 && json.Unmarshal(jsonDoc, &doc) == nil &&
		doc.Schema == stackDownSchema && doc.Scope == "all" {
		result.UsedFullShutdown = true
		var resumableFromReport []string
		downloadCancelled := make(map[string]struct{})
		for _, part := range doc.Parts {
			if part.Task == "library" && strings.Contains(strings.ToLower(part.Detail), "downloading") {
				downloadCancelled[part.Name] = struct{}{}
			}
			if part.Task == "library" && part.Action == "stopped" && ValidModelID(part.Name) {
				if strings.HasPrefix(strings.ToLower(part.Detail), "cancelled ") {
					result.CancelledModels = appendUnique(result.CancelledModels, part.Name)
				} else {
					result.UnloadedModels = appendUnique(result.UnloadedModels, part.Name)
				}
				if _, isDl := downloadCancelled[part.Name]; !isDl {
					resumableFromReport = append(resumableFromReport, part.Name)
				}
			}
		}
		if doc.Subsystems != nil {
			for _, id := range doc.Subsystems.Library.Stopped {
				if !ValidModelID(id) {
					continue
				}
				if !slices.Contains(result.CancelledModels, id) {
					result.UnloadedModels = appendUnique(result.UnloadedModels, id)
				}
				if _, isDl := downloadCancelled[id]; !isDl {
					resumableFromReport = append(resumableFromReport, id)
				}
			}
			for _, sidecar := range doc.Subsystems.Sidecars.Stopped {
				result.StoppedSidecars = appendUnique(result.StoppedSidecars, sidecar)
			}
			collectSubsystemErrors := func(prefix string, sub stackDownSubsystemDoc) {
				for _, e := range sub.Errors {
					label := e.Code
					if label == "" {
						label = e.Detail
					}
					if label == "" {
						label = "failed"
					}
					result.Errors = append(result.Errors, fmt.Sprintf("localmodels %s %s: %s", prefix, e.Name, label))
				}
			}
			collectSubsystemErrors("stack", doc.Subsystems.Stack)
			collectSubsystemErrors("library", doc.Subsystems.Library)
			collectSubsystemErrors("sidecar", doc.Subsystems.Sidecars)
			collectSubsystemErrors("foundations", doc.Subsystems.Foundations)
		}
		hasAnyFromReport := len(resumableFromReport) > 0 || (doc.Subsystems != nil && len(doc.Subsystems.Library.Skipped) > 0)
		if len(resumableFromReport) > 0 || hasAnyFromReport {
			if writeErr := persistResumeModels(stateDir, resumableFromReport, hasAnyFromReport); writeErr != nil {
				slog.Warn("local_models.resume_record_write_failed", "error", writeErr)
			}
			result.ResumableModels = uniqueValidModelIDs(append(result.ResumableModels, resumableFromReport...))
		}
		if !doc.OK && len(result.Errors) == 0 {
			result.Errors = append(result.Errors, fmt.Sprintf("localmodels stack down --all: %s", formatStopFailure(exitCode, stdout)))
		}
		return true, false
	}
	if isUnsupportedAllFlag(exitCode, stdout, stderr) {
		return false, true
	}
	result.Errors = append(result.Errors, fmt.Sprintf("localmodels stack down --all: %s", formatStopFailure(exitCode, stdout)))
	return false, false
}

type libraryUnloadAllDoc struct {
	Schema   string `json:"schema"`
	OK       bool   `json:"ok"`
	Unloaded []struct {
		ID            string `json:"id"`
		PreviousState string `json:"previous_state"`
		Action        string `json:"action"`
		Detail        string `json:"detail"`
	} `json:"unloaded"`
	Skipped []struct {
		ID     string `json:"id"`
		State  string `json:"state"`
		Reason string `json:"reason"`
	} `json:"skipped"`
	Errors []struct {
		ID     string `json:"id"`
		Code   string `json:"code"`
		Detail string `json:"detail"`
	} `json:"errors"`
}

func runLibraryUnloadAll(
	ctx context.Context,
	tool *Tool,
	environment map[string]string,
	tempDir, stateDir string,
	result *StopResult,
) (handled bool, unsupported bool) {
	args := []string{"-P", "-s", "-m", "localmodels", "library", "unload", "--all", "--base-dir", tool.BaseDirectory, "--json"}
	stdout, stderr, exitCode, err := tool.runBuffered(ctx, environment, tempDir, "unload-all", maxEventLine, args, nil)
	if err != nil {
		if ctx.Err() != nil {
			result.Errors = append(result.Errors, fmt.Sprintf("localmodels library unload --all: %v", err))
			return true, false
		}
		return false, true
	}
	var doc libraryUnloadAllDoc
	if jsonDoc := lastJSONDocument(stdout); len(jsonDoc) > 0 && json.Unmarshal(jsonDoc, &doc) == nil &&
		doc.Schema == libraryUnloadAllSchema {
		result.UsedFullShutdown = true
		var resumable []string
		for _, item := range doc.Unloaded {
			if !ValidModelID(item.ID) {
				continue
			}
			if item.Action == "cancelled" {
				result.CancelledModels = appendUnique(result.CancelledModels, item.ID)
			} else {
				result.UnloadedModels = appendUnique(result.UnloadedModels, item.ID)
			}
			if item.PreviousState != "downloading" && item.PreviousState != "smoke_test" {
				resumable = append(resumable, item.ID)
			}
		}
		for _, e := range doc.Errors {
			label := e.Code
			if label == "" {
				label = e.Detail
			}
			if label == "" {
				label = "failed"
			}
			result.Errors = append(result.Errors, fmt.Sprintf("localmodels library unload %s: %s", e.ID, label))
		}
		hasAny := len(resumable) > 0 || len(doc.Skipped) > 0
		if len(resumable) > 0 || hasAny {
			if writeErr := persistResumeModels(stateDir, resumable, hasAny); writeErr != nil {
				slog.Warn("local_models.resume_record_write_failed", "error", writeErr)
			}
			result.ResumableModels = uniqueValidModelIDs(append(result.ResumableModels, resumable...))
		}
		if !doc.OK && len(result.Errors) == 0 {
			result.Errors = append(result.Errors, fmt.Sprintf("localmodels library unload --all: %s", formatStopFailure(exitCode, stdout)))
		}
		return true, false
	}
	if isUnsupportedAllFlag(exitCode, stdout, stderr) {
		return false, true
	}
	result.Errors = append(result.Errors, fmt.Sprintf("localmodels library unload --all: %s", formatStopFailure(exitCode, stdout)))
	return false, false
}

func detectLegacyBifrostState(stateDir string) (present bool, bifrostDir string) {
	trimmed := strings.TrimSpace(stateDir)
	if trimmed == "" {
		return false, ""
	}
	runtimeDir := filepath.Dir(filepath.Clean(trimmed))
	candidateDir := filepath.Join(runtimeDir, "bifrost")
	hasDir := dirExists(candidateDir)
	if hasDir {
		bifrostDir = candidateDir
	}
	_, addrErr := os.Stat(filepath.Join(runtimeDir, "bifrost-addr"))
	hasAddr := addrErr == nil

	hasOwnedBifrost := false
	seenTools := make(map[string]struct{}, 2)
	toolsCandidates := []string{ToolsDirectory(trimmed)}
	if resolvedTools, _ := resolveToolsDirectory(trimmed); resolvedTools != "" {
		toolsCandidates = append(toolsCandidates, resolvedTools)
	}
	for _, toolsDir := range toolsCandidates {
		cleanTools := filepath.Clean(toolsDir)
		if cleanTools == "" || cleanTools == "." {
			continue
		}
		if _, dup := seenTools[cleanTools]; dup {
			continue
		}
		seenTools[cleanTools] = struct{}{}
		raw, err := readBounded(filepath.Join(cleanTools, "owned.json"), 1<<20)
		if err != nil {
			continue
		}
		var doc struct {
			Gateway *struct {
				Bifrost json.RawMessage `json:"bifrost"`
			} `json:"gateway"`
		}
		if json.Unmarshal(raw, &doc) == nil && doc.Gateway != nil {
			trimmedRaw := bytes.TrimSpace(doc.Gateway.Bifrost)
			if len(trimmedRaw) > 0 && !bytes.Equal(trimmedRaw, []byte("null")) && trimmedRaw[0] == '{' {
				hasOwnedBifrost = true
				break
			}
		}
	}
	return hasDir || hasAddr || hasOwnedBifrost, bifrostDir
}

func withLegacyBifrostDir(bifrostDir string) func(*exec.Cmd) {
	trimmed := strings.TrimSpace(bifrostDir)
	if trimmed == "" {
		return nil
	}
	return func(cmd *exec.Cmd) {
		cmd.Env = append(cmd.Env, "LOCALMODELS_BIFROST_DIR="+trimmed)
	}
}

func hasLegacyStackRuns(stateDir string) bool {
	if strings.TrimSpace(stateDir) == "" {
		return false
	}
	if legacyBifrost, _ := detectLegacyBifrostState(stateDir); legacyBifrost {
		return true
	}
	for _, subdir := range []string{"stacks", "runs"} {
		entries, err := os.ReadDir(filepath.Join(filepath.Clean(stateDir), subdir))
		if err != nil {
			continue
		}
		for _, entry := range entries {
			if !entry.IsDir() && strings.HasSuffix(entry.Name(), ".run.json") {
				return true
			}
		}
	}
	return false
}

func hasActiveTtsState(ttsDir string) bool {
	if _, err := os.Stat(filepath.Join(ttsDir, "runtime.json")); err == nil {
		return true
	}
	if _, err := os.Stat(filepath.Join(ttsDir, "server.pid")); err == nil {
		return true
	}
	entries, err := os.ReadDir(filepath.Join(ttsDir, "jobs"))
	if err != nil {
		return false
	}
	for _, entry := range entries {
		if entry.IsDir() {
			continue
		}
		name := entry.Name()
		if strings.HasSuffix(name, ".json") || strings.HasSuffix(name, ".pid") {
			return true
		}
	}
	return false
}

type legacyStepResult struct {
	stdout   []byte
	exitCode int
	skipped  bool
}

func runLegacyStopFallback(
	ctx context.Context,
	deadline time.Time,
	totalBudget time.Duration,
	tool *Tool,
	environment map[string]string,
	tempDir, stateDir, foundationsRoot string,
	httpClient *http.Client,
	libraryHandled, speechHandled, ttsHandled bool,
	opts StopOptions,
	result *StopResult,
) {
	legacyStacks := hasLegacyStackRuns(stateDir)
	reserve := time.Duration(0)
	if legacyStacks {
		switch {
		case opts.StackDownReserve > 0:
			reserve = opts.StackDownReserve
		case totalBudget <= 45*time.Second:
			reserve = min(5*time.Second, totalBudget/3)
		default:
			reserve = defaultStackDownReserve
		}
	}
	minStepBudget := 5 * time.Second
	if totalBudget < 30*time.Second {
		minStepBudget = min(2*time.Second, max(500*time.Millisecond, totalBudget/6))
	}

	stepWith := func(subArgs []string, name string, report bool, capDuration time.Duration, reserveForStackDown bool, customize func(*exec.Cmd)) legacyStepResult {
		if ctx.Err() != nil {
			if report {
				result.Errors = append(result.Errors, fmt.Sprintf("localmodels %s: %v", name, ctx.Err()))
			}
			return legacyStepResult{exitCode: 1, skipped: true}
		}
		remaining := time.Until(deadline)
		effectiveReserve := time.Duration(0)
		if reserveForStackDown {
			effectiveReserve = reserve
		}
		available := remaining - effectiveReserve
		if effectiveReserve > 0 && available < minStepBudget {
			if report {
				result.Errors = append(result.Errors, fmt.Sprintf("localmodels %s: skipped to reserve budget for stack down", name))
			}
			return legacyStepResult{exitCode: 1, skipped: true}
		}
		var stepTimeout time.Duration
		if effectiveReserve > 0 {
			stepTimeout = min(capDuration, available)
		} else {
			stepTimeout = min(capDuration, max(minStepBudget, remaining))
		}
		if stepTimeout <= 0 {
			if report {
				result.Errors = append(result.Errors, fmt.Sprintf("localmodels %s: stop budget exceeded", name))
			}
			return legacyStepResult{exitCode: 1, skipped: true}
		}
		stepCtx, stepCancel := context.WithTimeout(ctx, stepTimeout)
		fullArgs := append([]string{"-P", "-s", "-m", "localmodels"}, subArgs...)
		var limit int64 = maxEventLine
		if len(subArgs) >= 2 && subArgs[0] == "library" && subArgs[1] == "status" {
			limit = maxStatusOutputBytes
		}
		stdout, _, exitCode, err := tool.runBufferedWith(stepCtx, environment, tempDir, "stop-step", limit, fullArgs, nil, customize)
		stepCancel()
		if err != nil {
			if report {
				result.Errors = append(result.Errors, fmt.Sprintf("localmodels %s: %v", name, err))
			}
			return legacyStepResult{exitCode: 1}
		}
		if report && exitCode != 0 {
			result.Errors = append(result.Errors, fmt.Sprintf("localmodels %s: %s", name, formatStopFailure(exitCode, stdout)))
		}
		return legacyStepResult{stdout: stdout, exitCode: exitCode}
	}
	step := func(subArgs []string, name string, report bool, capDuration time.Duration, reserveForStackDown bool) legacyStepResult {
		return stepWith(subArgs, name, report, capDuration, reserveForStackDown, nil)
	}

	baseDir := tool.BaseDirectory
	if !libraryHandled {
		statusRes := step([]string{"library", "status", "--base-dir", baseDir, "--json"}, "library status", true, defaultStopProbeCap, true)
		if !statusRes.skipped && statusRes.exitCode == 0 {
			parsed, parsedOK := parseLibraryStatusForStop(statusRes.stdout)
			if !parsedOK {
				result.Errors = append(result.Errors, "localmodels library status: no model list")
			} else {
				if writeErr := persistResumeModels(stateDir, parsed.resumable, parsed.hasAny); writeErr != nil {
					slog.Warn("local_models.resume_record_write_failed", "error", writeErr)
				}
				result.ResumableModels = uniqueValidModelIDs(append(result.ResumableModels, parsed.resumable...))

				cancelFailures := make(map[string]string)
				for _, modelID := range parsed.loading {
					name := "library cancel " + modelID
					res := step([]string{"library", "cancel", modelID, "--base-dir", baseDir, "--json"}, name, false, defaultStopProbeCap, true)
					if res.skipped {
						break
					}
					if res.exitCode == 0 {
						result.CancelledModels = appendUnique(result.CancelledModels, modelID)
					} else {
						cancelFailures[modelID] = fmt.Sprintf("localmodels %s: %s", name, formatStopFailure(res.exitCode, res.stdout))
					}
				}
				if len(parsed.loading) > 0 {
					pollEvery := opts.CancelPollEvery
					if pollEvery <= 0 {
						pollEvery = defaultCancelPollEvery
					}
					cancelWait := opts.CancelWaitMax
					if cancelWait <= 0 {
						cancelWait = defaultCancelWaitMax
					}
					cancelDeadline := time.Now().Add(cancelWait)
					for {
						again := step([]string{"library", "status", "--base-dir", baseDir, "--json"}, "library status", false, defaultStopProbeCap, true)
						if again.skipped {
							break
						}
						if again.exitCode == 0 {
							if refreshed, ok := parseLibraryStatusForStop(again.stdout); ok {
								parsed = refreshed
							}
						}
						if len(parsed.loading) == 0 || !time.Now().Before(cancelDeadline) {
							break
						}
						timer := time.NewTimer(pollEvery)
						select {
						case <-ctx.Done():
							timer.Stop()
							goto afterCancelWait
						case <-timer.C:
						}
					}
				afterCancelWait:
					for _, modelID := range parsed.loading {
						if failure, ok := cancelFailures[modelID]; ok {
							result.Errors = append(result.Errors, failure)
						} else {
							result.Errors = append(result.Errors, fmt.Sprintf("localmodels library cancel %s: still loading", modelID))
						}
					}
				}
				for i, modelID := range parsed.unloadable {
					name := "library unload " + modelID
					res := step([]string{"library", "unload", modelID, "--base-dir", baseDir, "--json"}, name, true, defaultStopUnloadCap, true)
					if res.skipped {
						for _, remainingModel := range parsed.unloadable[i+1:] {
							result.Errors = append(result.Errors, fmt.Sprintf("localmodels library unload %s: skipped to reserve budget for stack down", remainingModel))
						}
						break
					}
					if res.exitCode == 0 {
						result.UnloadedModels = appendUnique(result.UnloadedModels, modelID)
					}
				}
			}
		}
	}

	if !speechHandled && stateDir != "" && dirExists(filepath.Join(stateDir, "speech")) {
		speechStatus := step([]string{"speech", "status", "--base-dir", baseDir, "--json"}, "speech status", false, defaultStopProbeCap, true)
		if speechStatus.skipped {
			result.Errors = append(result.Errors, "localmodels speech status: skipped to reserve budget for stack down")
		} else if speechStatus.exitCode == 0 {
			parsed := parseSidecarStatusForStop(speechStatus.stdout)
			for _, modelID := range parsed.activeJobs {
				res := step([]string{"speech", "cancel", modelID, "--base-dir", baseDir, "--json"}, "speech cancel "+modelID, false, defaultStopProbeCap, true)
				if res.skipped {
					break
				}
			}
			if parsed.shouldStop {
				res := step([]string{"speech", "stop", "--base-dir", baseDir, "--json"}, "speech stop", true, defaultStopUnloadCap, true)
				if !res.skipped && res.exitCode == 0 {
					result.StoppedSidecars = appendUnique(result.StoppedSidecars, "speech")
				}
			}
		}
	}

	if !ttsHandled && stateDir != "" && hasActiveTtsState(filepath.Join(stateDir, "tts")) {
		ttsStatus := step([]string{"tts", "status", "--base-dir", baseDir, "--json"}, "tts status", false, defaultStopProbeCap, true)
		if ttsStatus.skipped {
			result.Errors = append(result.Errors, "localmodels tts status: skipped to reserve budget for stack down")
		} else if ttsStatus.exitCode == 0 {
			parsed := parseSidecarStatusForStop(ttsStatus.stdout)
			for _, modelID := range parsed.activeJobs {
				res := step([]string{"tts", "cancel", modelID, "--base-dir", baseDir, "--json"}, "tts cancel "+modelID, false, defaultStopProbeCap, true)
				if res.skipped {
					break
				}
			}
			if parsed.shouldStop {
				res := step([]string{"tts", "stop", "--base-dir", baseDir, "--json"}, "tts stop", true, defaultStopUnloadCap, true)
				if !res.skipped && res.exitCode == 0 {
					result.StoppedSidecars = appendUnique(result.StoppedSidecars, "tts")
				}
			}
		}
	}

	if !opts.KeepController && foundationsRoot != "" {
		retireLegacyFoundationsController(ctx, foundationsRoot, httpClient)
	}

	if legacyStacks {
		_, legacyBifrostDir := detectLegacyBifrostState(stateDir)
		_ = stepWith(
			[]string{"stack", "down", "--json"},
			"stack down",
			false,
			defaultStopStackDownCap,
			false,
			withLegacyBifrostDir(legacyBifrostDir),
		)
	}
}

type parsedLibraryStopStatus struct {
	hasAny     bool
	loading    []string
	unloadable []string
	resumable  []string
}

func parseLibraryStatusForStop(stdout []byte) (parsedLibraryStopStatus, bool) {
	var doc struct {
		Models *[]struct {
			ID    string `json:"id"`
			State string `json:"state"`
			Error *struct {
				Code string `json:"code"`
			} `json:"error"`
		} `json:"models"`
	}
	if json.Unmarshal(bytes.TrimSpace(stdout), &doc) != nil || doc.Models == nil {
		return parsedLibraryStopStatus{}, false
	}
	var out parsedLibraryStopStatus
	for _, model := range *doc.Models {
		if !ValidModelID(model.ID) {
			continue
		}
		out.hasAny = true
		errCode := ""
		if model.Error != nil {
			errCode = model.Error.Code
		}
		recoverableFailed := model.State == "failed" && !isNonRecoverableFailedErrorCode(errCode)
		if model.State == "loading" {
			out.loading = append(out.loading, model.ID)
		}
		if model.State == "loaded" || recoverableFailed {
			out.unloadable = append(out.unloadable, model.ID)
		}
		if model.State == "loaded" || model.State == "loading" || recoverableFailed {
			out.resumable = append(out.resumable, model.ID)
		}
	}
	out.loading = uniqueValidModelIDs(out.loading)
	out.unloadable = uniqueValidModelIDs(out.unloadable)
	out.resumable = uniqueValidModelIDs(out.resumable)
	return out, true
}

type parsedSidecarStopStatus struct {
	activeJobs []string
	shouldStop bool
}

func parseSidecarStatusForStop(stdout []byte) parsedSidecarStopStatus {
	var doc struct {
		Models []struct {
			ID    string `json:"id"`
			State string `json:"state"`
		} `json:"models"`
		Runtime *struct {
			Running bool `json:"running"`
		} `json:"runtime"`
	}
	if json.Unmarshal(bytes.TrimSpace(stdout), &doc) != nil {
		return parsedSidecarStopStatus{}
	}
	var out parsedSidecarStopStatus
	for _, model := range doc.Models {
		if !ValidModelID(model.ID) {
			continue
		}
		if model.State == "downloading" || model.State == "loading" {
			out.activeJobs = append(out.activeJobs, model.ID)
		}
		if model.State == "loading" || model.State == "loaded" {
			out.shouldStop = true
		}
	}
	if doc.Runtime != nil && doc.Runtime.Running {
		out.shouldStop = true
	}
	out.activeJobs = uniqueValidModelIDs(out.activeJobs)
	return out
}

func formatStopFailure(exitCode int, stdout []byte) string {
	if docBytes := lastJSONDocument(stdout); len(docBytes) > 0 {
		var report struct {
			Code  string `json:"code"`
			Error any    `json:"error"`
		}
		if json.Unmarshal(docBytes, &report) == nil {
			if stopErrorCodePattern.MatchString(report.Code) {
				return report.Code
			}
			if msg, ok := report.Error.(string); ok && strings.TrimSpace(msg) != "" {
				return strings.TrimSpace(msg)
			}
		}
	}
	return fmt.Sprintf("exit %d", exitCode)
}

func retireLegacyFoundationsController(ctx context.Context, rootDir string, client *http.Client) {
	controlJSON := filepath.Join(rootDir, "control.json")
	controlKey := filepath.Join(rootDir, "control.key")
	info, err := os.Lstat(controlJSON)
	if err != nil || !info.Mode().IsRegular() || !ownedByCurrentUser(info) || info.Size() > maxLegacyControlBytes {
		return
	}
	configRaw, err := readBounded(controlJSON, maxLegacyControlBytes)
	if err != nil {
		return
	}
	keyRaw, err := privatefs.ReadFile(controlKey, maxLegacyControlBytes)
	if err != nil {
		return
	}
	var cfg struct {
		Schema string `json:"schema"`
		Port   int    `json:"port"`
	}
	if json.Unmarshal(configRaw, &cfg) != nil || cfg.Schema != legacyControllerSchema || cfg.Port < 1 || cfg.Port > 65535 {
		return
	}
	var key string
	if json.Unmarshal(keyRaw, &key) != nil || strings.TrimSpace(key) == "" {
		return
	}
	reqCtx, cancel := context.WithTimeout(ctx, legacyControllerTimeout)
	defer cancel()
	req, err := http.NewRequestWithContext(
		reqCtx,
		http.MethodPost,
		fmt.Sprintf("http://127.0.0.1:%d/v1/controller/stop", cfg.Port),
		bytes.NewReader([]byte("{}")),
	)
	if err != nil {
		return
	}
	req.Header.Set("Authorization", "Bearer "+key)
	req.Header.Set("Content-Type", "application/json")
	resp, err := client.Do(req)
	removeStale := false
	if err == nil {
		_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 4096))
		_ = resp.Body.Close()
		removeStale = resp.StatusCode >= 200 && resp.StatusCode < 300
	} else if ctx.Err() == nil && isConnectionRefused(err) {
		removeStale = true
	}
	if removeStale {
		_ = os.Remove(controlJSON)
		_ = os.Remove(controlKey)
	}
}

const wsaeConnRefused syscall.Errno = 10061

func isConnectionRefused(err error) bool {
	if errors.Is(err, syscall.ECONNREFUSED) {
		return true
	}
	var errno syscall.Errno
	return errors.As(err, &errno) && errno == wsaeConnRefused
}

func resetInMemoryAfterStop(lib *Library, speech *SpeechLibrary, tts *TtsLibrary, stateDir string) {
	if lib != nil {
		lib.resetStateAfterStop(stateDir)
	}
	if speech != nil {
		resetSpeechStateAfterStop(speech)
	}
	if tts != nil {
		resetTtsStateAfterStop(tts)
	}
}

func (l *Library) resetStateAfterStop(stateDir string) {
	l.mu.Lock()
	l.specs = nil
	l.specGen++
	l.mu.Unlock()
	if stateDir != "" {
		syncProfile := func() {
			if _, _, err := SyncLocalPiProfile(stateDir, nil, ""); err != nil {
				slog.Warn("local_models.pi_profile_sync_failed", "error", err)
			}
		}
		if l.withPiSettingsSync != nil {
			l.withPiSettingsSync(syncProfile)
		} else {
			syncProfile()
		}
	}

	hadLoaded := false
	l.publishMu.Lock()
	l.mu.Lock()
	l.specs = nil
	l.healthURLs = make(map[string]cachedHealthEndpoint)
	clear(l.piInstances)
	l.diskEngines = make(map[string]string)
	l.thinkingControls = make(map[string]string)
	l.lastRefreshAt = time.Time{}
	if l.progressTimer != nil {
		l.progressTimer.Stop()
		l.progressTimer = nil
		l.progressTimerID++
	}
	var published *wire.LocalModelsSnapshot
	if l.current != nil {
		for i := range l.current.Models {
			row := &l.current.Models[i]
			if row.State == "loaded" || row.State == "loading" {
				hadLoaded = true
				row.State = "idle"
				row.Download = nil
				row.Endpoint = nil
				row.ConcurrencyProbing = nil
			}
		}
		if l.current.Available {
			key := loadedKey(*l.current)
			l.loaded = &key
		}
		l.signalLocked()
		if !l.closed {
			copied := cloneSnapshot(*l.current)
			published = &copied
			l.lastProgress = l.now()
		}
	}
	l.mu.Unlock()
	if published != nil {
		l.publish(*published)
	}
	l.publishMu.Unlock()

	if hadLoaded {
		l.runtimeChanged()
	}
}

func resetSpeechStateAfterStop(s *SpeechLibrary) {
	if s == nil {
		return
	}
	s.clearSidecarCacheAndMarkStopped()
	s.publisher.publishMu.Lock()
	s.mu.Lock()
	s.lastRefreshAt = time.Time{}
	s.publisher.stopTimerLocked()
	s.mu.Unlock()
	s.publisher.publishMu.Unlock()
}

func resetTtsStateAfterStop(t *TtsLibrary) {
	if t == nil {
		return
	}
	t.clearSidecarCacheAndMarkStopped()
	t.publisher.publishMu.Lock()
	t.mu.Lock()
	t.lastRefreshAt = time.Time{}
	t.publisher.stopTimerLocked()
	t.mu.Unlock()
	t.publisher.publishMu.Unlock()
}

func appendUnique(items []string, value string) []string {
	if value == "" || slices.Contains(items, value) {
		return items
	}
	return append(items, value)
}
