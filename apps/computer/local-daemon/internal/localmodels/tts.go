package localmodels

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/base64"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"math"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"
	"unicode/utf8"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/process"
	wire "github.com/simplexai-labs/linger/contracts-go/runnergateway"
)

const (
	ttsStatusSchema  = "localmodels.tts-status/v1"
	ttsRuntimeSchema = "localmodels.tts-runtime/v1"
	ttsEventSchema   = "localmodels.tts-event/v1"
	ttsVoicesSchema  = "localmodels.tts-voices/v1"

	// firstLocalmodelsTtsVersion is the first localmodels kit release that
	// ships the `localmodels tts` subcommand.
	firstLocalmodelsTtsVersion = "0.1.0.dev102"

	// CodeTtsUnsupported reports that the installed localmodels kit does
	// not yet implement the `localmodels tts` subcommand.
	CodeTtsUnsupported = "TTS_UNSUPPORTED"

	// maxTtsAudioBytes keeps base64-encoded WAV safely inside the 4 MiB Runner
	// Gateway frame limit and the 3,600,000-character wire schema ceiling.
	maxTtsAudioBytes = 2_600_000

	// maxTtsStreamChunkBytes bounds each streamed PCM frame (~340 ms at 48 kHz
	// mono PCM16, ~44 KB base64) well below the 262,144-char wire chunk limit.
	maxTtsStreamChunkBytes = 32 * 1024

	// maxTtsStreamBytes caps total streamed PCM (~5.5 minutes at 48 kHz mono).
	maxTtsStreamBytes = 32 << 20

	// Contract bounds matching LocalTtsSnapshot / LocalTtsModel in local-tts.yaml.
	maxLocalTtsSnapshotModels = 64
	maxLocalTtsLanguages      = 256
	maxLocalTtsLanguageLength = 32
	maxLocalTtsLanguageCount  = 1000
	maxLocalTtsVoiceCount     = 10000
	maxLocalTtsVoices         = 256
	minLocalTtsSampleRate     = 8000
	maxLocalTtsSampleRate     = 192000
	maxLocalTtsDownloadConns  = 64
)

// TtsAction names, as the Runner Gateway sends them.
const (
	TtsActionDownload  = "download"
	TtsActionCancel    = "cancel"
	TtsActionRemove    = "remove"
	TtsActionLoad      = "load"
	TtsActionUnload    = "unload"
	TtsActionConfigure = "configure"
	TtsActionRefresh   = "refresh"
)

var (
	ttsFallbackReasons = []string{
		"insufficient_vram", "insufficient_unified_memory", "memory_pressure_warn",
		"memory_pressure_critical", "driver_update_required", "vulkan_unavailable",
		"gpu_engine_unavailable", "gpu_unsupported_platform", "cpu_optimal_for_int8",
		"gpu_init_failed", "runtime_oom_fallback", "yielded_to_llm",
		"yielded_to_stt", "no_supported_gpu",
	}
	ttsRefusalCodes = []string{
		"MODEL_UNKNOWN", "VOICE_UNKNOWN", "INVALID_STATE", "JOB_RUNNING",
		"DISK_INSUFFICIENT", "MEMORY_INSUFFICIENT", "PLATFORM_UNSUPPORTED",
		"DOWNLOAD_FAILED", "CHECKSUM_MISMATCH", "NETWORK_UNAVAILABLE",
		"ENGINE_START_FAILED", "MODEL_FILES_MISSING", "CANCELLED",
		"TTS_UNSUPPORTED", "TOOL_NOT_INSTALLED", "TOOL_FAILED", "UNKNOWN_ERROR",
	}
	ttsVoiceIDPattern = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$`)
)

// ValidTtsVoiceID reports whether voice is a safe local TTS voice identifier.
func ValidTtsVoiceID(voice string) bool {
	return ttsVoiceIDPattern.MatchString(voice)
}

// TtsAction is one owner-chosen localmodels tts command.
type TtsAction struct {
	Name              string
	Model             string
	Voice             string
	Speed             *float64
	ResponseFormat    string
	UseGPU            *bool
	KeepLoadedSeconds *int64
	Language          string
	IncludeGPUEngine  *bool
}

// TtsSynthesizeRequest is one speech synthesis call routed to the local TTS
// sidecar. Input and Instructions carry user content and must never be logged.
type TtsSynthesizeRequest struct {
	Input             string
	ModelID           string
	Voice             string
	Speed             *float64
	ResponseFormat    string
	UseGPU            *bool
	KeepLoadedSeconds *int64
	Instructions      string
	ContextID         string
}

// TtsSynthesizeResult is the synthesized audio and runtime metadata returned
// by the loopback TTS sidecar.
type TtsSynthesizeResult struct {
	AudioWavBase64  string
	ContentType     string
	SampleRate      uint64
	DurationSeconds float64
	Model           string
	Voice           string
	RequestedDevice string
	EffectiveDevice string
	FallbackReason  string
}

// TtsStreamMeta carries audio format and runtime metadata read from the
// streaming sidecar response headers before the first PCM chunk arrives.
type TtsStreamMeta struct {
	SampleRate      uint64
	Model           string
	Voice           string
	RequestedDevice string
	EffectiveDevice string
	FallbackReason  string
}

// TtsStreamResult summarizes a completed streaming PCM synthesis call.
type TtsStreamResult struct {
	SampleRate      uint64
	TotalBytes      uint64
	ChunkCount      uint64
	DurationSeconds float64
	Model           string
	Voice           string
	RequestedDevice string
	EffectiveDevice string
	FallbackReason  string
}

// TtsSynthesizeError carries a structured failure code from local TTS
// synthesis back over the Runner Gateway.
type TtsSynthesizeError struct {
	Code      string
	Message   string
	Retryable bool
}

func (e *TtsSynthesizeError) Error() string {
	if e.Message != "" {
		return e.Code + ": " + e.Message
	}
	return e.Code
}

// TtsOptions configures a TtsLibrary.
type TtsOptions struct {
	Tool             *Tool
	ToolHandle       *ToolHandle
	Environment      map[string]string
	JobDirectory     string
	Publish          func(wire.LocalTtsSnapshot)
	ProgressInterval time.Duration
	StatusTimeout    time.Duration
	ActionTimeout    time.Duration
	HTTPClient       *http.Client
}

// TtsLibrary manages `localmodels tts` status, downloads/loads, config, and
// loopback HTTP synthesis for one Computer.
type TtsLibrary struct {
	toolHandle       *ToolHandle
	environment      map[string]string
	jobDirectory     string
	publish          func(wire.LocalTtsSnapshot)
	hasPublisher     bool
	progressInterval time.Duration
	statusTimeout    time.Duration
	actionTimeout    time.Duration
	httpClient       *http.Client
	controlClient    *sidecarHTTPClient
	now              func() time.Time
	ctx              context.Context
	stop             context.CancelFunc

	refreshMu sync.Mutex
	startMu   sync.Mutex
	probeMu   sync.Mutex
	wg        sync.WaitGroup
	publisher sidecarProgressPublisher[wire.LocalTtsSnapshot]

	mu                 sync.Mutex
	closed             bool
	polling            bool
	mutationSeq        uint64
	jobs               map[string]int
	downloadTracker    *downloadProgressTracker
	current            *wire.LocalTtsSnapshot
	lastRefreshAt      time.Time
	ttsSupport         speechSupportState
	probedToolVersion  string
	probedToolGen      uint64
	sidecarBaseURL     string
	sidecarKeyFile     string
	lastLoadedModel    string
	activeLoad         *runningTtsLoad
	lastEffectiveDev   string
	lastFallbackRsn    string
	synthesizeFailing  bool
	voicesCacheVersion string
	voicesCache        map[string][]wire.LocalTtsVoice
}

type runningTtsLoad struct {
	model  string
	useGPU *bool
	cmd    *exec.Cmd
	done   chan struct{}
}

func (r *runningTtsLoad) matches(action TtsAction) bool {
	if r == nil || r.model != action.Model {
		return false
	}
	if r.useGPU == nil && action.UseGPU == nil {
		return true
	}
	return r.useGPU != nil && action.UseGPU != nil && *r.useGPU == *action.UseGPU
}

// NewTts returns a TtsLibrary. Close stops supervision goroutines.
func NewTts(options TtsOptions) *TtsLibrary {
	ctx, stop := context.WithCancel(context.Background())
	client := options.HTTPClient
	if client == nil {
		client = newLoopbackSpeechHTTPClient()
	}
	handle := options.ToolHandle
	if handle == nil {
		handle = NewToolHandle(options.Tool)
	}
	t := &TtsLibrary{
		toolHandle:       handle,
		environment:      options.Environment,
		jobDirectory:     options.JobDirectory,
		publish:          options.Publish,
		hasPublisher:     options.Publish != nil,
		progressInterval: options.ProgressInterval,
		statusTimeout:    options.StatusTimeout,
		actionTimeout:    options.ActionTimeout,
		httpClient:       client,
		controlClient:    newSidecarHTTPClient(client),
		now:              time.Now,
		ctx:              ctx,
		stop:             stop,
		jobs:             make(map[string]int),
		downloadTracker:  newDownloadProgressTracker(defaultDownloadStallGrace),
		voicesCache:      make(map[string][]wire.LocalTtsVoice),
	}
	if t.progressInterval <= 0 {
		t.progressInterval = defaultProgressInterval
	}
	if t.statusTimeout <= 0 {
		t.statusTimeout = defaultStatusTimeout
	}
	if t.actionTimeout <= 0 {
		t.actionTimeout = defaultActionTimeout
	}
	if t.publish == nil {
		t.publish = func(wire.LocalTtsSnapshot) {}
	}
	if t.jobDirectory != "" {
		_ = os.RemoveAll(t.jobDirectory)
	}
	return t
}

func (t *TtsLibrary) currentTool() *Tool {
	if t == nil {
		return nil
	}
	return t.toolHandle.Current()
}

func (t *TtsLibrary) currentToolSnapshot() (*Tool, uint64) {
	if t == nil {
		return nil, 0
	}
	return t.toolHandle.Snapshot()
}

// ResetKitCaches clears cached kit capability probes and per-kit voice catalogs
// so a newly swapped kit is re-probed cleanly.
func (t *TtsLibrary) ResetKitCaches() {
	if t == nil {
		return
	}
	t.mu.Lock()
	t.ttsSupport = speechSupportUnknown
	t.probedToolVersion = ""
	t.probedToolGen = 0
	t.voicesCacheVersion = ""
	t.voicesCache = make(map[string][]wire.LocalTtsVoice)
	t.mu.Unlock()
}

// ActiveJobCount reports the number of active TTS CLI download, load, or
// adopted jobs. Active loopback synthesis requests are intentionally excluded.
func (t *TtsLibrary) ActiveJobCount() int {
	if t == nil {
		return 0
	}
	t.mu.Lock()
	defer t.mu.Unlock()
	count := 0
	for _, active := range t.jobs {
		if active > 0 {
			count += active
		}
	}
	if t.activeLoad != nil && t.jobs[t.activeLoad.model] == 0 {
		count++
	}
	if t.current != nil && t.current.Available {
		for _, model := range t.current.Models {
			if model.State != "downloading" && model.State != "loading" {
				continue
			}
			if t.jobs[model.ID] == 0 {
				count++
			}
		}
	}
	return count
}

// Close stops background supervision goroutines; detached jobs continue.
func (t *TtsLibrary) Close() {
	t.stop()
	t.mu.Lock()
	t.closed = true
	t.publisher.stopTimerLocked()
	t.mu.Unlock()
	t.wg.Wait()
	// Wait for any in-flight publish callback started by a timer right before Close.
	t.publisher.waitPendingPublish()
}

func (t *TtsLibrary) track(n int) bool {
	t.mu.Lock()
	defer t.mu.Unlock()
	if t.closed {
		return false
	}
	t.wg.Add(n)
	return true
}

func ttsUnavailable(code, detail string, now time.Time) wire.LocalTtsSnapshot {
	return wire.LocalTtsSnapshot{
		Available:  false,
		Reason:     &wire.LocalTtsUnavailableReason{Code: code, Detail: clip(detail, 4000)},
		ObservedAt: now.UTC().Format(time.RFC3339Nano),
		Models:     []wire.LocalTtsModel{},
	}
}

func (t *TtsLibrary) pruneDownloadTrackerLocked(snapshot *wire.LocalTtsSnapshot) {
	activeDownloads := make(map[string]struct{})
	if snapshot != nil && snapshot.Available {
		for i := range snapshot.Models {
			if snapshot.Models[i].State == "downloading" {
				activeDownloads[snapshot.Models[i].ID] = struct{}{}
			}
		}
	}
	t.downloadTracker.prune(activeDownloads)
}

func (t *TtsLibrary) commitAndPublish(snapshot wire.LocalTtsSnapshot) {
	t.publisher.commitAndPublish(&t.mu, &t.closed, &t.current, t.publish, snapshot, func() {
		t.pruneDownloadTrackerLocked(t.current)
		if snapshot.Available {
			t.lastRefreshAt = t.now()
		}
	})
}

// PublishCachedIfFresh republishes the cached TTS snapshot on Gateway
// reconnect when it is recent and still consistent with the local TTS sidecar
// health, or immediately reports TTS_UNSUPPORTED from tool.json without
// spawning Python.
func (t *TtsLibrary) PublishCachedIfFresh(ctx context.Context) bool {
	if t == nil {
		return false
	}
	tool := t.currentTool()
	if tool == nil {
		t.Refresh(ctx)
		return true
	}
	if detail, unsupported := t.cachedTtsUnsupported(); unsupported {
		t.commitAndPublish(ttsUnavailable(CodeTtsUnsupported, detail, t.now()))
		return true
	}
	if detail, unsupported := t.checkTtsUnsupportedFromDisk(); unsupported {
		t.commitAndPublish(ttsUnavailable(CodeTtsUnsupported, detail, t.now()))
		return true
	}
	t.mu.Lock()
	if t.closed || t.current == nil || !t.current.Available {
		t.mu.Unlock()
		return false
	}
	if t.lastRefreshAt.IsZero() || t.now().Sub(t.lastRefreshAt) > welcomeSnapshotCacheTTL {
		t.mu.Unlock()
		return false
	}
	if len(t.jobs) > 0 || t.activeLoad != nil || t.hasAdoptedJobLocked(*t.current) {
		t.mu.Unlock()
		return false
	}
	cached := cloneJSON(*t.current)
	cachedCommits := t.publisher.commits
	baseURL := t.sidecarBaseURL
	runtimeRunning := cached.Runtime != nil && cached.Runtime.Running
	hasCatalog := len(cached.Models) > 0
	t.mu.Unlock()

	if hasAnyLiveSidecarDiskJob(tool.StateDirectory, sidecarKindTts) {
		return false
	}

	if hasCatalog {
		probeCtx, cancel := context.WithTimeout(ctx, sidecarHealthTimeout)
		ep, rt, outcome, _ := t.tryDirectStatus(probeCtx)
		cancel()
		if outcome == sidecarHTTPOK {
			snap, st := t.applyLiveRuntimeAndPublishGuarded(ep, &rt, nil, false, func(commits uint64) bool {
				return commits == cachedCommits
			})
			switch st {
			case sidecarUpdateCommitted:
				t.reconcile(snap)
				return true
			case sidecarUpdateStale:
				return true
			default:
				return false
			}
		}
		if outcome == sidecarHTTPContextDone {
			return false
		}
	}

	if runtimeRunning {
		healthURL := resolveSidecarHealthURL(tool.StateDirectory, "tts", baseURL)
		if healthURL == "" || !probeFastLoopbackHealth(ctx, healthURL) {
			return false
		}
	} else if healthURL, ok := readSidecarRuntimeHealthURL(tool.StateDirectory, "tts"); ok && probeFastLoopbackHealth(ctx, healthURL) {
		return false
	}

	return t.publisher.publishIfUnchanged(&t.mu, &t.closed, t.publish, cached, cachedCommits)
}

// Refresh probes `localmodels tts status --base-dir <dir> --json` and publishes
// the resulting snapshot. When the installed tool lacks the `tts` subcommand,
// it publishes TTS_UNSUPPORTED gracefully.
func (t *TtsLibrary) Refresh(ctx context.Context) wire.LocalTtsSnapshot {
	t.refreshMu.Lock()
	defer t.refreshMu.Unlock()
	return t.refreshLocked(ctx)
}

// RefreshRuntime updates live TTS runtime and model residency directly via
// loopback HTTP (`GET /v1/tts/status`) when a cached catalog snapshot is
// available and no downloads are active, falling back to full CLI Refresh
// otherwise so catalog, voices, and disk state remain authoritative.
func (t *TtsLibrary) RefreshRuntime(ctx context.Context) wire.LocalTtsSnapshot {
	t.refreshMu.Lock()
	defer t.refreshMu.Unlock()
	if t.currentTool() == nil {
		snap := ttsUnavailable(CodeToolNotInstalled, "localmodels tool is not installed", t.now())
		t.commitAndPublish(snap)
		return snap
	}
	if detail, unsupported := t.cachedTtsUnsupported(); unsupported {
		snap := ttsUnavailable(CodeTtsUnsupported, detail, t.now())
		t.commitAndPublish(snap)
		return snap
	}
	if detail, unsupported := t.checkTtsUnsupportedFromDisk(); unsupported {
		snap := ttsUnavailable(CodeTtsUnsupported, detail, t.now())
		t.commitAndPublish(snap)
		return snap
	}
	if snap, ok := t.tryRefreshRuntimeFromSidecar(ctx); ok {
		t.reconcile(snap)
		return snap
	}
	return t.refreshLocked(ctx)
}

func (t *TtsLibrary) refreshLocked(ctx context.Context) wire.LocalTtsSnapshot {
	tool, toolGen := t.currentToolSnapshot()
	if tool == nil {
		snap := ttsUnavailable(CodeToolNotInstalled, "localmodels tool is not installed", t.now())
		t.commitAndPublish(snap)
		return snap
	}
	if detail, unsupported := t.cachedTtsUnsupported(); unsupported {
		snap := ttsUnavailable(CodeTtsUnsupported, detail, t.now())
		t.commitAndPublish(snap)
		return snap
	}
	if detail, unsupported := t.checkTtsUnsupportedFromDisk(); unsupported {
		snap := ttsUnavailable(CodeTtsUnsupported, detail, t.now())
		t.commitAndPublish(snap)
		return snap
	}
	for attempt := 0; ; attempt++ {
		t.mu.Lock()
		startMutationSeq := t.mutationSeq
		t.mu.Unlock()

		runCtx, cancel := context.WithTimeout(ctx, t.statusTimeout)
		args := []string{"-P", "-s", "-m", "localmodels", "tts", "status", "--base-dir", tool.BaseDirectory, "--json"}
		stdout, stderr, err := t.runToolWith(runCtx, tool, args)
		if err != nil {
			if ctx.Err() != nil {
				cancel()
				t.mu.Lock()
				if t.current != nil {
					cached := cloneJSON(*t.current)
					t.mu.Unlock()
					return cached
				}
				t.mu.Unlock()
				return ttsUnavailable(CodeToolFailed, ctx.Err().Error(), t.now())
			}
			if detail, unsupported := t.checkTtsUnsupported(runCtx); unsupported {
				cancel()
				snap := ttsUnavailable(CodeTtsUnsupported, detail, t.now())
				t.commitAndPublish(snap)
				return snap
			}
			cancel()
			detail := strings.TrimSpace(stderr)
			if detail == "" {
				detail = err.Error()
			}
			snap := ttsUnavailable(CodeToolFailed, detail, t.now())
			t.commitAndPublish(snap)
			return snap
		}
		snap, baseURL, keyFile, mapErr := mapTtsStatus(stdout, t.now())
		if mapErr != nil {
			if detail, unsupported := t.checkTtsUnsupported(runCtx); unsupported {
				cancel()
				snap = ttsUnavailable(CodeTtsUnsupported, detail, t.now())
				t.commitAndPublish(snap)
				return snap
			}
			cancel()
			snap = ttsUnavailable(CodeToolFailed, mapErr.Error(), t.now())
			t.commitAndPublish(snap)
			return snap
		}
		cancel()
		tool.CacheVersion(snap.ToolVersion)
		t.setTtsSupport(toolGen, speechSupportYes, snap.ToolVersion)
		t.populateCatalogVoices(ctx, tool, toolGen, &snap)
		t.ensureTtsPlatformPreload()
		committedSnap, committed := t.publisher.commitAndPublishIf(
			&t.mu,
			&t.closed,
			&t.current,
			t.publish,
			snap,
			func() bool { return t.mutationSeq == startMutationSeq },
			func(prev, next *wire.LocalTtsSnapshot) {
				preserveSupervisedTtsDownloadsLocked(prev, next, t.jobs, t.downloadTracker, t.now())
			},
			func() {
				t.pruneDownloadTrackerLocked(t.current)
				if snap.Available {
					t.lastRefreshAt = t.now()
				}
				if baseURL != "" && keyFile != "" {
					t.sidecarBaseURL = baseURL
					t.sidecarKeyFile = keyFile
				}
				if snap.Runtime != nil {
					t.lastEffectiveDev = snap.Runtime.EffectiveDevice
					t.lastFallbackRsn = snap.Runtime.FallbackReason
					if snap.Runtime.ActiveModel != "" {
						t.lastLoadedModel = snap.Runtime.ActiveModel
					} else if t.activeLoad == nil && (snap.Runtime.State == "stopped" || snap.Runtime.State == "standby") {
						t.lastLoadedModel = ""
					}
				}
			},
		)
		if committed {
			t.reconcile(committedSnap)
			return committedSnap
		}
		if attempt == 0 && ctx.Err() == nil {
			t.mu.Lock()
			closed := t.closed
			t.mu.Unlock()
			if !closed {
				continue
			}
		}
		if committedSnap.Available {
			t.reconcile(committedSnap)
			return committedSnap
		}
		return snap
	}
}

func (t *TtsLibrary) reconcile(snapshot wire.LocalTtsSnapshot) {
	t.mu.Lock()
	defer t.mu.Unlock()
	if t.closed || t.polling || !t.hasAdoptedJobLocked(snapshot) {
		return
	}
	t.polling = true
	t.wg.Add(1)
	go t.pollAdopted()
}

func (t *TtsLibrary) pollAdopted() {
	defer t.wg.Done()
	delay := t.progressInterval
	for {
		select {
		case <-t.ctx.Done():
			return
		case <-time.After(delay):
		}
		t.mu.Lock()
		if t.closed {
			t.polling = false
			t.mu.Unlock()
			return
		}
		var adoptedDownloading, adoptedLoading []string
		if t.current != nil && t.current.Available {
			adoptedDownloading, adoptedLoading = t.adoptedJobModelsLocked(*t.current)
		}
		if len(adoptedDownloading) == 0 && len(adoptedLoading) == 0 {
			t.polling = false
			t.mu.Unlock()
			return
		}
		stateDir := ""
		if tool := t.currentTool(); tool != nil {
			stateDir = tool.StateDirectory
		}
		t.mu.Unlock()

		if len(adoptedDownloading) > 0 {
			activeJobs := make([]diskSidecarJob, 0, len(adoptedDownloading))
			allActive := true
			for _, id := range adoptedDownloading {
				job, st := readDiskSidecarJob(stateDir, sidecarKindTts, id)
				if st != diskJobActive {
					allActive = false
					break
				}
				activeJobs = append(activeJobs, job)
			}
			if allActive {
				t.applyDiskAdoptedJobs(activeJobs)
				if len(adoptedLoading) == 0 {
					continue
				}
				t.refreshMu.Lock()
				next, ok := t.tryRefreshRuntimeFromSidecarAllowDownloads(t.ctx)
				t.refreshMu.Unlock()
				if ok {
					t.mu.Lock()
					if t.closed || !t.hasAdoptedJobLocked(next) {
						t.polling = false
						t.mu.Unlock()
						return
					}
					t.mu.Unlock()
					continue
				}
			}
		} else if len(adoptedLoading) > 0 {
			next := t.RefreshRuntime(t.ctx)
			t.mu.Lock()
			if t.closed || !t.hasAdoptedJobLocked(next) {
				t.polling = false
				t.mu.Unlock()
				return
			}
			t.mu.Unlock()
			continue
		}

		next := t.Refresh(t.ctx)
		t.mu.Lock()
		if t.closed || !t.hasAdoptedJobLocked(next) {
			t.polling = false
			t.mu.Unlock()
			return
		}
		t.mu.Unlock()
	}
}

func (t *TtsLibrary) adoptedJobModelsLocked(snapshot wire.LocalTtsSnapshot) (downloading, loading []string) {
	if !snapshot.Available {
		return nil, nil
	}
	for _, model := range snapshot.Models {
		if t.jobs[model.ID] != 0 {
			continue
		}
		switch model.State {
		case "downloading":
			downloading = append(downloading, model.ID)
		case "loading":
			loading = append(loading, model.ID)
		}
	}
	return downloading, loading
}

func (t *TtsLibrary) applyDiskAdoptedJobs(jobs []diskSidecarJob) {
	if len(jobs) == 0 {
		return
	}
	t.publisher.applyProgress(
		t.ctx,
		&t.mu,
		&t.closed,
		&t.current,
		t.now,
		t.progressInterval,
		t.publish,
		func(snapshot *wire.LocalTtsSnapshot) (bool, bool) {
			return applyDiskTtsJobsWithTracker(snapshot, jobs, t.jobs, t.downloadTracker, t.now())
		},
	)
}

func applyDiskTtsJobs(
	snapshot *wire.LocalTtsSnapshot,
	jobs []diskSidecarJob,
	supervised map[string]int,
	now time.Time,
) (changed, immediate bool) {
	return applyDiskTtsJobsWithTracker(snapshot, jobs, supervised, nil, now)
}

func applyDiskTtsJobsWithTracker(
	snapshot *wire.LocalTtsSnapshot,
	jobs []diskSidecarJob,
	supervised map[string]int,
	tracker *downloadProgressTracker,
	now time.Time,
) (changed, immediate bool) {
	if snapshot == nil || !snapshot.Available {
		return false, false
	}
	for _, job := range jobs {
		if supervised[job.Model] != 0 {
			continue
		}
		for i := range snapshot.Models {
			model := &snapshot.Models[i]
			if model.ID != job.Model {
				continue
			}
			// Never revert a model that already transitioned out of downloading.
			if model.State != "downloading" {
				break
			}
			prevState := model.State
			prevStep := ""
			if model.Download != nil {
				prevStep = model.Download.Step
			}
			merged := mergeSpeechDownloadProgressWithTracker(tracker, model.ID, model.Download, &wire.LocalSpeechDownloadProgress{
				Step:           job.Step,
				DoneBytes:      job.DoneBytes,
				TotalBytes:     job.TotalBytes,
				BytesPerSecond: job.BytesPerSecond,
				Source:         job.Source,
				Connections:    cloneUint64Ptr(job.Connections),
			}, now)
			if model.State == "downloading" &&
				speechDownloadProgressEqual(model.Download, merged) &&
				model.Error == nil {
				break
			}
			model.State = "downloading"
			model.Download = merged
			model.Error = nil
			changed = true
			if shouldPublishDownloadImmediately(prevState, prevStep, merged.Step, merged.DoneBytes, merged.TotalBytes) {
				immediate = true
			}
			break
		}
	}
	if changed {
		snapshot.ObservedAt = now.UTC().Format(time.RFC3339Nano)
	}
	return changed, immediate
}

func (t *TtsLibrary) hasAdoptedJobLocked(snapshot wire.LocalTtsSnapshot) bool {
	if !snapshot.Available {
		return false
	}
	for _, model := range snapshot.Models {
		if model.State != "downloading" && model.State != "loading" {
			continue
		}
		if t.jobs[model.ID] == 0 {
			return true
		}
	}
	return false
}

// Act executes one owner-chosen TTS action (download, cancel, remove, load,
// unload, configure, refresh) and returns nil when accepted or a refusal.
func (t *TtsLibrary) Act(ctx context.Context, action TtsAction, deadline time.Time) (refusal *wire.LocalTtsActionRefusal, answered bool) {
	if t.currentTool() == nil {
		return &wire.LocalTtsActionRefusal{Code: CodeToolNotInstalled}, true
	}
	if action.Name == TtsActionRefresh {
		t.Refresh(ctx)
		return nil, true
	}
	if detail, unsupported := t.cachedTtsUnsupported(); unsupported {
		return &wire.LocalTtsActionRefusal{Code: CodeTtsUnsupported, Detail: clip(detail, 4000)}, true
	}
	if action.Name == TtsActionDownload {
		return t.startStreamingAction(ctx, action, deadline)
	}
	if action.Name == TtsActionLoad {
		return t.loadTtsModel(ctx, action, deadline)
	}
	if action.Name == TtsActionUnload || action.Name == TtsActionConfigure {
		t.startMu.Lock()
		defer t.startMu.Unlock()
		if t.requestExpired(ctx, deadline) {
			return nil, false
		}
		if action.Name == TtsActionUnload {
			if !t.stopSupersededLoad(ctx, deadline) {
				return nil, false
			}
			httpCtx, httpCancel := context.WithDeadline(ctx, deadline)
			ep, rt, outcome, ref := t.tryDirectUnload(httpCtx)
			httpCancel()
			switch outcome {
			case sidecarHTTPContextDone:
				return nil, false
			case sidecarHTTPRefused:
				return ref, true
			case sidecarHTTPOK:
				t.noteLiveSidecarRuntime(ep, &rt, true)
				if _, st := t.applyLiveRuntimeAndPublishGuarded(ep, &rt, nil, true, nil); st == sidecarUpdateCommitted {
					return nil, true
				}
				t.scheduleBoundedRefresh(ctx, deadline)
				return nil, true
			}
		} else if action.Name == TtsActionConfigure {
			httpCtx, httpCancel := context.WithDeadline(ctx, deadline)
			ep, rt, outcome, ref := t.tryDirectConfigure(httpCtx, action)
			httpCancel()
			switch outcome {
			case sidecarHTTPContextDone:
				return nil, false
			case sidecarHTTPRefused:
				return ref, true
			case sidecarHTTPOK:
				t.noteLiveSidecarRuntime(ep, &rt, true)
				if _, st := t.applyLiveRuntimeAndPublishGuarded(ep, &rt, &action, true, nil); st == sidecarUpdateCommitted {
					return nil, true
				}
				t.scheduleBoundedRefresh(ctx, deadline)
				return nil, true
			}
		}
	}
	runCtx, cancel := context.WithDeadline(ctx, deadline)
	defer cancel()
	tool, toolGen := t.currentToolSnapshot()
	if tool == nil {
		return &wire.LocalTtsActionRefusal{Code: CodeToolNotInstalled}, true
	}
	args := ttsActionArgsForBaseDir(tool.BaseDirectory, action)
	stdout, stderr, err := t.runToolWith(runCtx, tool, args)
	if errors.Is(runCtx.Err(), context.DeadlineExceeded) && !deadline.After(t.now()) {
		return nil, false
	}
	if err != nil {
		if ref := parseTtsRefusal(stdout, stderr); ref != nil {
			return ref, true
		}
		if detail, unsupported := t.checkTtsUnsupported(runCtx); unsupported {
			return &wire.LocalTtsActionRefusal{Code: CodeTtsUnsupported, Detail: clip(detail, 4000)}, true
		}
		detail := strings.TrimSpace(stderr)
		if detail == "" {
			detail = err.Error()
		}
		return &wire.LocalTtsActionRefusal{Code: CodeToolFailed, Detail: clip(detail, 4000)}, true
	}
	t.setTtsSupport(toolGen, speechSupportYes, "")
	if action.Name == TtsActionUnload {
		t.mu.Lock()
		t.sidecarBaseURL = ""
		t.sidecarKeyFile = ""
		t.lastLoadedModel = ""
		t.mu.Unlock()
	}
	t.scheduleBoundedRefresh(ctx, deadline)
	return nil, true
}

func (t *TtsLibrary) scheduleBoundedRefresh(ctx context.Context, deadline time.Time) {
	if t.track(1) {
		refreshDone := make(chan struct{})
		go func() {
			defer t.wg.Done()
			defer close(refreshDone)
			t.Refresh(t.ctx)
		}()
		remaining := deadline.Sub(t.now())
		if remaining > 2*time.Second {
			timer := time.NewTimer(remaining - 500*time.Millisecond)
			defer timer.Stop()
			select {
			case <-refreshDone:
			case <-timer.C:
			case <-ctx.Done():
			}
		}
	}
}

func (t *TtsLibrary) requestExpired(ctx context.Context, deadline time.Time) bool {
	return ctx.Err() != nil || (!deadline.IsZero() && !deadline.After(t.now()))
}

// loadTtsModel serializes TTS model switches, coalesces duplicate in-flight
// loads for the same target, kills a superseded different-model load, and
// confirms the previous model unloaded before starting the new load so
// switching across engines cannot leave duplicate sidecars.
func (t *TtsLibrary) loadTtsModel(ctx context.Context, action TtsAction, deadline time.Time) (*wire.LocalTtsActionRefusal, bool) {
	t.startMu.Lock()
	defer t.startMu.Unlock()
	if t.requestExpired(ctx, deadline) {
		return nil, false
	}
	var supersededModel string
	var forceUnload bool
	t.mu.Lock()
	active := t.activeLoad
	t.mu.Unlock()
	if active != nil {
		select {
		case <-active.done:
		default:
			if active.matches(action) {
				return nil, true
			}
			supersededModel = active.model
			forceUnload = true
		}
	}
	if !t.stopSupersededLoad(ctx, deadline) {
		return nil, false
	}
	if refusal, proceed := t.unloadBeforeModelSwitch(ctx, action.Model, supersededModel, forceUnload, deadline); !proceed || refusal != nil {
		return refusal, proceed
	}
	if t.requestExpired(ctx, deadline) {
		return nil, false
	}
	refusal, answered := t.startStreamingAction(ctx, action, deadline)
	if refusal == nil {
		t.mu.Lock()
		t.lastLoadedModel = action.Model
		t.mu.Unlock()
	}
	return refusal, answered
}

func (t *TtsLibrary) stopSupersededLoad(ctx context.Context, deadline time.Time) bool {
	if t.requestExpired(ctx, deadline) {
		return false
	}
	t.mu.Lock()
	active := t.activeLoad
	t.mu.Unlock()
	if active == nil {
		return true
	}
	select {
	case <-active.done:
		return true
	default:
	}
	if t.requestExpired(ctx, deadline) {
		return false
	}
	if active.cmd != nil && active.cmd.Process != nil {
		_ = active.cmd.Process.Kill()
	}
	if deadline.IsZero() {
		select {
		case <-active.done:
			return true
		case <-ctx.Done():
			return false
		}
	}
	waitTime := deadline.Sub(t.now())
	if waitTime <= 0 {
		return false
	}
	timer := time.NewTimer(waitTime)
	defer timer.Stop()
	select {
	case <-active.done:
		return true
	case <-ctx.Done():
		return false
	case <-timer.C:
		return false
	}
}

func (t *TtsLibrary) waitForActiveLoad(ctx context.Context) error {
	t.mu.Lock()
	active := t.activeLoad
	t.mu.Unlock()
	if active == nil {
		return nil
	}
	select {
	case <-active.done:
		return nil
	case <-ctx.Done():
		return ctx.Err()
	}
}

func (t *TtsLibrary) unloadBeforeModelSwitch(ctx context.Context, targetModel, supersededModel string, forceUnload bool, deadline time.Time) (*wire.LocalTtsActionRefusal, bool) {
	if t.requestExpired(ctx, deadline) {
		return nil, false
	}
	t.mu.Lock()
	previous := t.lastLoadedModel
	if previous == "" && t.current != nil && t.current.Runtime != nil {
		previous = t.current.Runtime.ActiveModel
	}
	t.mu.Unlock()
	if previous == "" {
		previous = supersededModel
	}
	if !forceUnload && (previous == "" || previous == targetModel) {
		return nil, true
	}
	unloadDeadline := t.now().Add(10 * time.Second)
	if !deadline.IsZero() && deadline.Before(unloadDeadline) {
		unloadDeadline = deadline
	}
	if !unloadDeadline.After(t.now()) {
		return nil, false
	}
	unloadCtx, cancel := context.WithDeadline(ctx, unloadDeadline)
	defer cancel()
	if ep, rt, outcome, ref := t.tryDirectUnload(unloadCtx); outcome != sidecarHTTPFallback {
		if outcome == sidecarHTTPContextDone {
			return nil, false
		}
		if outcome == sidecarHTTPRefused {
			return ref, true
		}
		t.noteLiveSidecarRuntime(ep, &rt, true)
		t.mu.Lock()
		t.lastLoadedModel = ""
		t.mu.Unlock()
		return nil, true
	}
	stdout, stderr, err := t.runTool(unloadCtx, t.ttsActionArgs(TtsAction{Name: TtsActionUnload}))
	if err != nil {
		slog.Warn("local_tts.unload_before_switch_failed", "previous_model", previous, "target_model", targetModel, "error", err)
		t.refreshInBackground()
		if t.requestExpired(ctx, deadline) {
			return nil, false
		}
		if ref := parseTtsRefusal(stdout, stderr); ref != nil {
			return ref, true
		}
		detail := strings.TrimSpace(stderr)
		if detail == "" {
			detail = err.Error()
		}
		return &wire.LocalTtsActionRefusal{Code: CodeToolFailed, Detail: clip(detail, 4000)}, true
	}
	t.mu.Lock()
	t.sidecarBaseURL = ""
	t.sidecarKeyFile = ""
	t.lastLoadedModel = ""
	t.mu.Unlock()
	return nil, true
}

func (t *TtsLibrary) ttsActionArgs(action TtsAction) []string {
	baseDir := ""
	if tool := t.currentTool(); tool != nil {
		baseDir = tool.BaseDirectory
	}
	return ttsActionArgsForBaseDir(baseDir, action)
}

func ttsActionArgsForBaseDir(baseDir string, action TtsAction) []string {
	args := []string{"-P", "-s", "-m", "localmodels", "tts"}
	switch action.Name {
	case TtsActionDownload:
		args = append(args, "download", action.Model, "--base-dir", baseDir)
		if action.IncludeGPUEngine != nil && *action.IncludeGPUEngine {
			args = append(args, "--include-gpu-engine")
		}
		return append(args, "--jsonl")
	case TtsActionLoad:
		args = append(args, "load", action.Model, "--base-dir", baseDir)
		if action.UseGPU != nil {
			args = append(args, "--use-gpu", strconv.FormatBool(*action.UseGPU))
		}
		return append(args, "--jsonl")
	case TtsActionCancel:
		return append(args, "cancel", action.Model, "--base-dir", baseDir, "--json")
	case TtsActionRemove:
		return append(args, "remove", action.Model, "--base-dir", baseDir, "--json")
	case TtsActionUnload:
		return append(args, "unload", "--base-dir", baseDir, "--json")
	case TtsActionConfigure:
		args = append(args, "configure", "--base-dir", baseDir)
		if action.Model != "" {
			args = append(args, "--model", action.Model)
		}
		if action.Voice != "" {
			args = append(args, "--voice", action.Voice)
		}
		if action.Speed != nil {
			args = append(args, "--speed", strconv.FormatFloat(*action.Speed, 'f', 2, 64))
		}
		if action.ResponseFormat != "" {
			args = append(args, "--response-format", action.ResponseFormat)
		}
		if action.UseGPU != nil {
			args = append(args, "--use-gpu", strconv.FormatBool(*action.UseGPU))
		}
		if action.KeepLoadedSeconds != nil {
			args = append(args, "--keep-loaded-seconds", strconv.FormatInt(*action.KeepLoadedSeconds, 10))
		}
		if action.Language != "" {
			args = append(args, "--language", action.Language)
		}
		return append(args, "--json")
	default:
		return append(args, "status", "--base-dir", baseDir, "--json")
	}
}

func (t *TtsLibrary) startStreamingAction(ctx context.Context, action TtsAction, deadline time.Time) (*wire.LocalTtsActionRefusal, bool) {
	jobDir := t.jobDirectory
	if jobDir == "" {
		jobDir = os.TempDir()
	}
	if err := os.MkdirAll(jobDir, 0o700); err != nil {
		return &wire.LocalTtsActionRefusal{Code: CodeToolFailed, Detail: err.Error()}, true
	}
	var nonce [8]byte
	_, _ = rand.Read(nonce[:])
	tag := fmt.Sprintf("tts-%s-%s", action.Name, hex.EncodeToString(nonce[:]))
	outPath := filepath.Join(jobDir, tag+".jsonl")
	errPath := filepath.Join(jobDir, tag+".err")
	outFile, err := os.OpenFile(outPath, os.O_CREATE|os.O_RDWR|os.O_TRUNC, 0o600)
	if err != nil {
		return &wire.LocalTtsActionRefusal{Code: CodeToolFailed, Detail: err.Error()}, true
	}
	errFile, err := os.OpenFile(errPath, os.O_CREATE|os.O_RDWR|os.O_TRUNC, 0o600)
	if err != nil {
		_ = outFile.Close()
		_ = os.Remove(outPath)
		return &wire.LocalTtsActionRefusal{Code: CodeToolFailed, Detail: err.Error()}, true
	}
	tool, toolGen := t.currentToolSnapshot()
	if tool == nil {
		_ = outFile.Close()
		_ = errFile.Close()
		_ = os.Remove(outPath)
		_ = os.Remove(errPath)
		return &wire.LocalTtsActionRefusal{Code: CodeToolNotInstalled}, true
	}
	cmd := tool.commandArgs(t.environment, ttsActionArgsForBaseDir(tool.BaseDirectory, action))
	t.prepareTtsCommand(cmd)
	process.Prepare(cmd)
	cmd.Stdout = outFile
	cmd.Stderr = errFile
	if err := cmd.Start(); err != nil {
		_ = outFile.Close()
		_ = errFile.Close()
		_ = os.Remove(outPath)
		_ = os.Remove(errPath)
		return &wire.LocalTtsActionRefusal{Code: CodeToolFailed, Detail: err.Error()}, true
	}
	_ = outFile.Close()
	_ = errFile.Close()

	doneCh := make(chan error, 1)
	closedCh := make(chan struct{})
	var trackedLoad *runningTtsLoad
	if action.Name == TtsActionLoad {
		trackedLoad = &runningTtsLoad{
			model:  action.Model,
			useGPU: cloneBoolPtr(action.UseGPU),
			cmd:    cmd,
			done:   closedCh,
		}
		t.mu.Lock()
		t.activeLoad = trackedLoad
		t.mu.Unlock()
	}
	go func() {
		err := cmd.Wait()
		if trackedLoad != nil {
			t.mu.Lock()
			if t.activeLoad == trackedLoad {
				t.activeLoad = nil
			}
			t.mu.Unlock()
		}
		close(closedCh)
		doneCh <- err
	}()

	pollTicker := time.NewTicker(50 * time.Millisecond)
	defer pollTicker.Stop()
	var firstLine string
	var exitErr error
	exited := false
	cleanupAsync := func() {
		if exited {
			_ = os.Remove(outPath)
			_ = os.Remove(errPath)
			return
		}
		go func() {
			<-doneCh
			_ = os.Remove(outPath)
			_ = os.Remove(errPath)
		}()
	}
waitFirst:
	for {
		if line := readFirstNonEmptyLine(outPath); line != "" {
			firstLine = line
			break waitFirst
		}
		select {
		case exitErr = <-doneCh:
			exited = true
			firstLine = readFirstNonEmptyLine(outPath)
			break waitFirst
		case <-ctx.Done():
			t.superviseStreamingAction(action.Name, action.Model, doneCh, outPath, errPath, cleanupAsync)
			return nil, false
		case <-pollTicker.C:
			if !deadline.After(t.now()) {
				t.superviseStreamingAction(action.Name, action.Model, doneCh, outPath, errPath, cleanupAsync)
				return nil, false
			}
		}
	}

	if firstLine != "" {
		var ev speechEventLine
		if err := json.Unmarshal([]byte(firstLine), &ev); err == nil && ev.Schema == ttsEventSchema {
			t.setTtsSupport(toolGen, speechSupportYes, "")
			if ev.Event == "error" {
				code := CodeToolFailed
				if ev.Code != "" {
					code = sanitizeTtsRefusalCode(ev.Code)
				}
				cleanupAsync()
				return &wire.LocalTtsActionRefusal{Code: code, Detail: clip(ev.Message, 4000)}, true
			}
		}
	} else if exited && exitErr != nil {
		stderrBytes, _ := readBounded(errPath, 4096)
		stderrText := string(stderrBytes)
		cleanupAsync()
		if ref := parseTtsRefusal("", stderrText); ref != nil {
			return ref, true
		}
		probeCtx, cancel := context.WithDeadline(ctx, deadline)
		detail, unsupported := t.checkTtsUnsupported(probeCtx)
		cancel()
		if unsupported {
			return &wire.LocalTtsActionRefusal{Code: CodeTtsUnsupported, Detail: clip(detail, 4000)}, true
		}
		return &wire.LocalTtsActionRefusal{Code: CodeToolFailed, Detail: clip(strings.TrimSpace(stderrText), 4000)}, true
	}

	if exited {
		if t.track(1) {
			go func() {
				defer t.wg.Done()
				defer func() {
					_ = os.Remove(outPath)
					_ = os.Remove(errPath)
				}()
				t.Refresh(t.ctx)
			}()
		} else {
			cleanupAsync()
		}
		return nil, true
	}
	t.superviseStreamingAction(action.Name, action.Model, doneCh, outPath, errPath, cleanupAsync)
	return nil, true
}

// superviseStreamingAction tails the streaming action's JSONL output file to
// apply live progress directly to cached state without mid-flight Python status
// polls, then runs one final reconciliation Refresh once the process exits.
func (t *TtsLibrary) superviseStreamingAction(actionName, modelID string, doneCh <-chan error, outPath, errPath string, cleanupAsync func()) {
	var refreshOnSuccess func(context.Context)
	if actionName == TtsActionLoad {
		refreshOnSuccess = func(ctx context.Context) { t.RefreshRuntime(ctx) }
	}
	superviseSidecarStream(sidecarStreamConfig{
		ctx:              t.ctx,
		track:            t.track,
		done:             t.wg.Done,
		mu:               &t.mu,
		jobs:             t.jobs,
		modelID:          modelID,
		outPath:          outPath,
		errPath:          errPath,
		expectedSchema:   ttsEventSchema,
		doneCh:           doneCh,
		cleanupAsync:     cleanupAsync,
		hasCached:        t.hasCachedSnapshot,
		refresh:          func(ctx context.Context) { t.Refresh(ctx) },
		refreshOnSuccess: refreshOnSuccess,
		onProgress:       func(ev speechEventLine) { t.applyProgressEvent(actionName, modelID, ev) },
		onReleaseLocked:  func() { t.downloadTracker.clear(modelID) },
	})
}

func (t *TtsLibrary) hasCachedSnapshot() bool {
	t.mu.Lock()
	defer t.mu.Unlock()
	return t.current != nil && t.current.Available
}

func (t *TtsLibrary) applyProgressEvent(actionName, fallbackModelID string, ev speechEventLine) {
	t.publisher.applyProgress(
		t.ctx,
		&t.mu,
		&t.closed,
		&t.current,
		t.now,
		t.progressInterval,
		t.publish,
		func(snapshot *wire.LocalTtsSnapshot) (bool, bool) {
			return applyTtsProgressWithTracker(snapshot, actionName, fallbackModelID, ev, t.downloadTracker, t.now())
		},
	)
}

func applyTtsProgress(snapshot *wire.LocalTtsSnapshot, actionName, fallbackModelID string, ev speechEventLine, now time.Time) (changed bool, immediate bool) {
	return applyTtsProgressWithTracker(snapshot, actionName, fallbackModelID, ev, nil, now)
}

func applyTtsProgressWithTracker(snapshot *wire.LocalTtsSnapshot, actionName, fallbackModelID string, ev speechEventLine, tracker *downloadProgressTracker, now time.Time) (changed bool, immediate bool) {
	if snapshot == nil || !snapshot.Available {
		return false, false
	}
	id := ev.modelID(fallbackModelID)
	if id == "" {
		return false, false
	}
	step := strings.TrimSpace(ev.Step)
	for i := range snapshot.Models {
		model := &snapshot.Models[i]
		if model.ID != id {
			continue
		}
		switch actionName {
		case TtsActionDownload:
			if step != "" && step != "download" && step != "verify" {
				return false, false
			}
			dlStep := "download"
			if step == "verify" {
				dlStep = "verify"
			}
			prevState := model.State
			prevStep := ""
			var prevDownload *wire.LocalSpeechDownloadProgress
			if prevState == "downloading" && model.Download != nil {
				prevStep = model.Download.Step
				prevDownload = model.Download
			}
			merged := mergeSpeechDownloadProgressWithTracker(tracker, model.ID, prevDownload, buildSidecarDownloadProgress(dlStep, ev), now)
			if prevState == "downloading" && model.Error == nil && speechDownloadProgressEqual(model.Download, merged) {
				return false, false
			}
			model.State = "downloading"
			model.Download = merged
			model.Error = nil
			snapshot.ObservedAt = now.UTC().Format(time.RFC3339Nano)
			return true, shouldPublishDownloadImmediately(prevState, prevStep, merged.Step, merged.DoneBytes, merged.TotalBytes)
		case TtsActionLoad:
			if step != "" && step != "prepare" && step != "start" && step != "load" && step != "warm" {
				return false, false
			}
			prevState := model.State
			for j := range snapshot.Models {
				if j != i {
					snapshot.Models[j].Active = false
					if snapshot.Models[j].State == "loaded" {
						snapshot.Models[j].State = "idle"
					}
				}
			}
			model.State = "loading"
			model.Active = true
			model.Download = nil
			model.Error = nil
			tracker.clear(model.ID)
			if snapshot.Runtime != nil {
				snapshot.Runtime.State = "loading"
				snapshot.Runtime.ActiveModel = id
			}
			snapshot.ObservedAt = now.UTC().Format(time.RFC3339Nano)
			return true, prevState != "loading"
		default:
			return false, false
		}
	}
	return false, false
}

// Synthesize calls the local loopback TTS sidecar (`POST /v1/audio/speech`),
// auto-starting the sidecar in standby if needed.
func (t *TtsLibrary) Synthesize(ctx context.Context, req TtsSynthesizeRequest) (TtsSynthesizeResult, error) {
	if t.currentTool() == nil {
		return TtsSynthesizeResult{}, &TtsSynthesizeError{
			Code:    CodeToolNotInstalled,
			Message: "localmodels tool is not installed",
		}
	}
	if strings.TrimSpace(req.Input) == "" {
		return TtsSynthesizeResult{}, &TtsSynthesizeError{
			Code:    "INVALID_INPUT",
			Message: "input text is required",
		}
	}
	result, err := t.synthesizeOnSidecar(ctx, req)
	if err != nil {
		if ttsFailureChangesRuntime(err) && t.setSynthesizeFailing(true) {
			t.refreshRuntimeInBackground()
		}
		return TtsSynthesizeResult{}, err
	}

	t.mu.Lock()
	changed := (result.EffectiveDevice != "" && result.EffectiveDevice != t.lastEffectiveDev) ||
		result.FallbackReason != t.lastFallbackRsn
	if result.EffectiveDevice != "" {
		t.lastEffectiveDev = result.EffectiveDevice
	}
	t.lastFallbackRsn = result.FallbackReason
	t.mu.Unlock()
	if recovered := t.setSynthesizeFailing(false); changed || recovered {
		t.refreshRuntimeInBackground()
	}
	return result, nil
}

func (t *TtsLibrary) synthesizeOnSidecar(ctx context.Context, req TtsSynthesizeRequest) (TtsSynthesizeResult, error) {
	baseURL, keyFile, err := t.ensureSidecar(ctx, false)
	if err != nil {
		return TtsSynthesizeResult{}, err
	}
	result, err := t.postSynthesis(ctx, baseURL, keyFile, req)
	if err != nil && isRetryableSidecarDialError(err) {
		baseURL, keyFile, startErr := t.ensureSidecar(ctx, true)
		if startErr != nil {
			return TtsSynthesizeResult{}, startErr
		}
		result, err = t.postSynthesis(ctx, baseURL, keyFile, req)
	}
	return result, err
}

// SynthesizeStream calls the local loopback TTS sidecar with streaming mono
// PCM16 (`POST /v1/audio/speech` with `stream: true, response_format: "pcm"`),
// invoking onChunk for every sample-aligned PCM chunk as soon as it arrives.
func (t *TtsLibrary) SynthesizeStream(
	ctx context.Context,
	req TtsSynthesizeRequest,
	onChunk func(meta TtsStreamMeta, pcm []byte) error,
) (TtsStreamResult, error) {
	if t.currentTool() == nil {
		return TtsStreamResult{}, &TtsSynthesizeError{
			Code:    CodeToolNotInstalled,
			Message: "localmodels tool is not installed",
		}
	}
	if strings.TrimSpace(req.Input) == "" {
		return TtsStreamResult{}, &TtsSynthesizeError{
			Code:    "INVALID_INPUT",
			Message: "input text is required",
		}
	}
	if onChunk == nil {
		return TtsStreamResult{}, &TtsSynthesizeError{
			Code:    "INVALID_INPUT",
			Message: "stream chunk callback is required",
		}
	}
	result, err := t.synthesizeStreamOnSidecar(ctx, req, onChunk)
	if err != nil {
		if ctx.Err() == nil && ttsFailureChangesRuntime(err) && t.setSynthesizeFailing(true) {
			t.refreshRuntimeInBackground()
		}
		return TtsStreamResult{}, err
	}

	t.mu.Lock()
	changed := (result.EffectiveDevice != "" && result.EffectiveDevice != t.lastEffectiveDev) ||
		result.FallbackReason != t.lastFallbackRsn
	if result.EffectiveDevice != "" {
		t.lastEffectiveDev = result.EffectiveDevice
	}
	t.lastFallbackRsn = result.FallbackReason
	t.mu.Unlock()
	if recovered := t.setSynthesizeFailing(false); changed || recovered {
		t.refreshRuntimeInBackground()
	}
	return result, nil
}

func (t *TtsLibrary) synthesizeStreamOnSidecar(
	ctx context.Context,
	req TtsSynthesizeRequest,
	onChunk func(meta TtsStreamMeta, pcm []byte) error,
) (TtsStreamResult, error) {
	baseURL, keyFile, err := t.ensureSidecar(ctx, false)
	if err != nil {
		return TtsStreamResult{}, err
	}
	var emitted bool
	wrapped := func(meta TtsStreamMeta, pcm []byte) error {
		emitted = true
		return onChunk(meta, pcm)
	}
	result, err := t.postSynthesisStream(ctx, baseURL, keyFile, req, wrapped)
	if err != nil && !emitted && isRetryableSidecarDialError(err) {
		baseURL, keyFile, startErr := t.ensureSidecar(ctx, true)
		if startErr != nil {
			return TtsStreamResult{}, startErr
		}
		result, err = t.postSynthesisStream(ctx, baseURL, keyFile, req, onChunk)
	}
	return result, err
}

func (t *TtsLibrary) setSynthesizeFailing(failing bool) bool {
	t.mu.Lock()
	defer t.mu.Unlock()
	changed := t.synthesizeFailing != failing
	t.synthesizeFailing = failing
	return changed
}

func (t *TtsLibrary) refreshInBackground() {
	if !t.track(1) {
		return
	}
	go func() {
		defer t.wg.Done()
		t.Refresh(t.ctx)
	}()
}

func (t *TtsLibrary) refreshRuntimeInBackground() {
	if !t.track(1) {
		return
	}
	go func() {
		defer t.wg.Done()
		t.RefreshRuntime(t.ctx)
	}()
}

func ttsFailureChangesRuntime(err error) bool {
	var ttsErr *TtsSynthesizeError
	if !errors.As(err, &ttsErr) {
		return false
	}
	if ttsErr.Code == "SIDECAR_START_FAILED" {
		return true
	}
	return strings.HasPrefix(ttsErr.Code, "SIDECAR_HTTP_5")
}

func (t *TtsLibrary) ensureSidecar(ctx context.Context, forceRestart bool) (baseURL, keyFile string, err error) {
	// Wait for any in-flight model load outside startMu so a newer model switch
	// can supersede that load promptly without queuing behind synthesis.
	for {
		if ctx.Err() != nil {
			return "", "", ctx.Err()
		}
		if err := t.waitForActiveLoad(ctx); err != nil {
			return "", "", err
		}
		t.startMu.Lock()
		t.mu.Lock()
		active := t.activeLoad
		t.mu.Unlock()
		if active != nil {
			select {
			case <-active.done:
			default:
				t.startMu.Unlock()
				continue
			}
		}
		if ctx.Err() != nil {
			t.startMu.Unlock()
			return "", "", ctx.Err()
		}
		break
	}
	defer t.startMu.Unlock()

	t.ensureTtsPlatformPreload()

	tool, toolGen := t.currentToolSnapshot()
	if !forceRestart {
		t.mu.Lock()
		cachedURL, cachedKey := t.sidecarBaseURL, t.sidecarKeyFile
		t.mu.Unlock()
		if cachedURL != "" && cachedKey != "" {
			cachedEP := sidecarEndpoint{BaseURL: cachedURL, APIKeyFile: cachedKey}
			if tool != nil {
				cachedEP.HealthURL = resolveSidecarHealthURL(tool.StateDirectory, sidecarKindTts, cachedURL)
			}
			if t.sidecarEndpointHealthy(ctx, cachedEP) {
				return cachedURL, cachedKey, nil
			}
		}
		if tool != nil {
			if ep, discErr := discoverSidecarEndpoint(tool.StateDirectory, sidecarKindTts); discErr == nil &&
				ep.BaseURL != "" && ep.APIKeyFile != "" && t.sidecarEndpointHealthy(ctx, ep) {
				if _, keyErr := readSidecarAPIKey(ep.APIKeyFile); keyErr == nil {
					t.mu.Lock()
					t.sidecarBaseURL = ep.BaseURL
					t.sidecarKeyFile = ep.APIKeyFile
					t.mu.Unlock()
					return ep.BaseURL, ep.APIKeyFile, nil
				}
			}
		}
	}

	if tool == nil {
		return "", "", &TtsSynthesizeError{
			Code:    CodeToolNotInstalled,
			Message: "localmodels tool is not installed",
		}
	}
	if detail, unsupported := t.cachedTtsUnsupported(); unsupported {
		return "", "", &TtsSynthesizeError{
			Code:    CodeTtsUnsupported,
			Message: clip(detail, 1000),
		}
	}

	startCtx, cancel := context.WithTimeout(ctx, t.actionTimeout)
	defer cancel()
	args := []string{"-P", "-s", "-m", "localmodels", "tts", "start", "--base-dir", tool.BaseDirectory, "--standby", "--json"}
	stdout, stderr, runErr := t.runToolWith(startCtx, tool, args)
	if runErr != nil {
		if detail, unsupported := t.checkTtsUnsupported(startCtx); unsupported {
			return "", "", &TtsSynthesizeError{
				Code:    CodeTtsUnsupported,
				Message: clip(detail, 1000),
			}
		}
		detail := strings.TrimSpace(stderr)
		if detail == "" {
			detail = runErr.Error()
		}
		return "", "", &TtsSynthesizeError{
			Code:      "SIDECAR_START_FAILED",
			Message:   clip(detail, 1000),
			Retryable: true,
		}
	}
	parsedURL, parsedKey, parseErr := parseTtsRuntimeStart(stdout)
	if parseErr != nil {
		return "", "", &TtsSynthesizeError{
			Code:      "SIDECAR_START_FAILED",
			Message:   clip(parseErr.Error(), 1000),
			Retryable: true,
		}
	}
	t.setTtsSupport(toolGen, speechSupportYes, "")
	t.mu.Lock()
	t.sidecarBaseURL = parsedURL
	t.sidecarKeyFile = parsedKey
	t.mu.Unlock()
	return parsedURL, parsedKey, nil
}

func (t *TtsLibrary) sidecarEndpoints() ([]sidecarEndpoint, error) {
	stateDir := ""
	if tool := t.currentTool(); tool != nil {
		stateDir = tool.StateDirectory
	}
	t.mu.Lock()
	cachedURL, cachedKey := t.sidecarBaseURL, t.sidecarKeyFile
	t.mu.Unlock()
	return resolveSidecarEndpoints(stateDir, sidecarKindTts, cachedURL, cachedKey)
}

func (t *TtsLibrary) noteLiveSidecarRuntime(ep sidecarEndpoint, rt *sidecarRuntimePayload, isMutation bool) {
	t.setTtsSupport(t.toolHandle.Generation(), speechSupportYes, "")
	wireRT, rtURL, rtKey := mapTtsRuntimeFromPayload(rt)
	baseURL := ep.BaseURL
	keyFile := ep.APIKeyFile
	if rtURL != "" {
		baseURL = rtURL
	}
	if rtKey != "" {
		keyFile = rtKey
	}
	t.mu.Lock()
	if isMutation {
		t.mutationSeq++
	}
	if baseURL != "" && keyFile != "" {
		t.sidecarBaseURL = baseURL
		t.sidecarKeyFile = keyFile
	}
	if wireRT != nil {
		t.lastEffectiveDev = wireRT.EffectiveDevice
		t.lastFallbackRsn = wireRT.FallbackReason
		if wireRT.ActiveModel != "" {
			t.lastLoadedModel = wireRT.ActiveModel
		} else if t.activeLoad == nil && (wireRT.State == "stopped" || wireRT.State == "standby") {
			t.lastLoadedModel = ""
		}
	}
	t.mu.Unlock()
}

func (t *TtsLibrary) tryDirectStatus(ctx context.Context) (sidecarEndpoint, sidecarRuntimePayload, sidecarHTTPOutcome, error) {
	candidates, err := t.sidecarEndpoints()
	if err != nil {
		return sidecarEndpoint{}, sidecarRuntimePayload{}, sidecarHTTPFallback, err
	}
	var lastErr error
	for _, ep := range candidates {
		rt, outcome, callErr := t.controlClient.Status(ctx, sidecarKindTts, ep)
		switch outcome {
		case sidecarHTTPOK, sidecarHTTPContextDone:
			return ep, rt, outcome, callErr
		default:
			lastErr = callErr
		}
	}
	return sidecarEndpoint{}, sidecarRuntimePayload{}, sidecarHTTPFallback, lastErr
}

func (t *TtsLibrary) tryDirectConfigure(
	ctx context.Context,
	action TtsAction,
) (sidecarEndpoint, sidecarRuntimePayload, sidecarHTTPOutcome, *wire.LocalTtsActionRefusal) {
	candidates, err := t.sidecarEndpoints()
	if err != nil {
		return sidecarEndpoint{}, sidecarRuntimePayload{}, sidecarHTTPFallback, nil
	}
	updates := map[string]any{}
	if action.Model != "" {
		updates["model_id"] = action.Model
	}
	if action.Voice != "" {
		updates["voice"] = action.Voice
	}
	if action.Speed != nil {
		updates["speed"] = *action.Speed
	}
	if action.ResponseFormat != "" {
		updates["response_format"] = action.ResponseFormat
	}
	if action.UseGPU != nil {
		updates["use_gpu"] = *action.UseGPU
	}
	if action.KeepLoadedSeconds != nil {
		updates["keep_loaded_seconds"] = *action.KeepLoadedSeconds
	}
	if action.Language != "" {
		updates["language"] = action.Language
	}
	for _, ep := range candidates {
		rt, outcome, ref, _ := t.controlClient.Configure(ctx, sidecarKindTts, ep, updates)
		switch outcome {
		case sidecarHTTPOK, sidecarHTTPContextDone:
			return ep, rt, outcome, nil
		case sidecarHTTPRefused:
			return ep, sidecarRuntimePayload{}, sidecarHTTPRefused, &wire.LocalTtsActionRefusal{
				Code:   sanitizeTtsRefusalCode(ref.Code),
				Detail: clip(ref.Message, 4000),
			}
		}
	}
	return sidecarEndpoint{}, sidecarRuntimePayload{}, sidecarHTTPFallback, nil
}

func (t *TtsLibrary) tryDirectUnload(
	ctx context.Context,
) (sidecarEndpoint, sidecarRuntimePayload, sidecarHTTPOutcome, *wire.LocalTtsActionRefusal) {
	candidates, err := t.sidecarEndpoints()
	if err != nil {
		return sidecarEndpoint{}, sidecarRuntimePayload{}, sidecarHTTPFallback, nil
	}
	for _, ep := range candidates {
		rt, outcome, ref, _ := t.controlClient.Unload(ctx, sidecarKindTts, ep)
		switch outcome {
		case sidecarHTTPOK, sidecarHTTPContextDone:
			return ep, rt, outcome, nil
		case sidecarHTTPRefused:
			return ep, sidecarRuntimePayload{}, sidecarHTTPRefused, &wire.LocalTtsActionRefusal{
				Code:   sanitizeTtsRefusalCode(ref.Code),
				Detail: clip(ref.Message, 4000),
			}
		}
	}
	return sidecarEndpoint{}, sidecarRuntimePayload{}, sidecarHTTPFallback, nil
}

// ShutdownSidecar stops a live local TTS sidecar via direct loopback HTTP
// (`POST /v1/tts/shutdown`), falling back to `localmodels tts stop` when direct
// HTTP is unavailable or unsupported by the installed kit.
func (t *TtsLibrary) ShutdownSidecar(ctx context.Context) error {
	tool := t.currentTool()
	if tool == nil {
		return errors.New("localmodels tool is not installed")
	}
	t.startMu.Lock()
	defer t.startMu.Unlock()
	if !t.stopSupersededLoad(ctx, time.Time{}) {
		return ctx.Err()
	}
	candidates, discErr := t.sidecarEndpoints()
	if errors.Is(discErr, errSidecarNonLoopback) {
		return discErr
	}
	for _, ep := range candidates {
		outcome, _, err := t.controlClient.Shutdown(ctx, sidecarKindTts, ep)
		switch outcome {
		case sidecarHTTPContextDone:
			return err
		case sidecarHTTPOK:
			t.clearSidecarCacheAndMarkStopped()
			return nil
		}
	}
	runCtx, cancel := context.WithTimeout(ctx, t.actionTimeout)
	defer cancel()
	_, stderr, err := t.runToolWith(runCtx, tool, []string{"-P", "-s", "-m", "localmodels", "tts", "stop", "--base-dir", tool.BaseDirectory, "--json"})
	if err != nil {
		if ctx.Err() != nil {
			return ctx.Err()
		}
		if detail := strings.TrimSpace(stderr); detail != "" {
			return errors.New(detail)
		}
		return err
	}
	t.clearSidecarCacheAndMarkStopped()
	return nil
}

func (t *TtsLibrary) clearSidecarCacheAndMarkStopped() {
	t.mu.Lock()
	t.mutationSeq++
	t.sidecarBaseURL = ""
	t.sidecarKeyFile = ""
	t.lastLoadedModel = ""
	t.mu.Unlock()

	_, _ = t.publisher.updateAndPublish(
		&t.mu,
		&t.closed,
		&t.current,
		t.publish,
		nil,
		func(snap *wire.LocalTtsSnapshot) bool {
			if !snap.Available || len(snap.Models) == 0 {
				return false
			}
			keep := int64(600)
			reqDev := "cpu"
			var defaultVoice *string
			if snap.Config != nil {
				keep = snap.Config.KeepLoadedSeconds
				if snap.Config.UseGpu {
					reqDev = "gpu"
				}
				if snap.Config.Voice != "" {
					v := snap.Config.Voice
					defaultVoice = &v
				}
			} else if snap.Runtime != nil {
				keep = snap.Runtime.KeepLoadedSeconds
				if snap.Runtime.RequestedDevice != "" {
					reqDev = snap.Runtime.RequestedDevice
				}
				if snap.Runtime.DefaultVoice != "" {
					v := snap.Runtime.DefaultVoice
					defaultVoice = &v
				}
			}
			stopped := sidecarRuntimePayload{
				Running:           false,
				State:             "stopped",
				DefaultVoice:      defaultVoice,
				RequestedDevice:   reqDev,
				KeepLoadedSeconds: keep,
			}
			return applyTtsRuntimeToSnapshot(snap, &stopped, nil, nil, t.now())
		},
		func(snap wire.LocalTtsSnapshot) {
			t.mutationSeq++
			t.sidecarBaseURL = ""
			t.sidecarKeyFile = ""
			t.lastLoadedModel = ""
			if snap.Available {
				t.lastRefreshAt = t.now()
			}
		},
	)
}

func (t *TtsLibrary) applyLiveRuntimeAndPublishGuarded(
	ep sidecarEndpoint,
	rt *sidecarRuntimePayload,
	action *TtsAction,
	isMutation bool,
	allowLocked func(commits uint64) bool,
) (wire.LocalTtsSnapshot, sidecarUpdateStatus) {
	var diskCfg *wire.LocalTtsConfig
	if tool := t.currentTool(); tool != nil {
		diskCfg = readTtsDiskConfig(tool.StateDirectory)
	}
	wireRT, rtURL, rtKey := mapTtsRuntimeFromPayload(rt)
	baseURL := ep.BaseURL
	keyFile := ep.APIKeyFile
	if rtURL != "" {
		baseURL = rtURL
	}
	if rtKey != "" {
		keyFile = rtKey
	}
	snap, st := t.publisher.updateAndPublish(
		&t.mu,
		&t.closed,
		&t.current,
		t.publish,
		allowLocked,
		func(next *wire.LocalTtsSnapshot) bool {
			return applyTtsRuntimeToSnapshot(next, rt, diskCfg, action, t.now())
		},
		func(committed wire.LocalTtsSnapshot) {
			if isMutation {
				t.mutationSeq++
			}
			if committed.Available {
				t.lastRefreshAt = t.now()
			}
			if baseURL != "" && keyFile != "" {
				t.sidecarBaseURL = baseURL
				t.sidecarKeyFile = keyFile
			}
			if wireRT != nil {
				t.lastEffectiveDev = wireRT.EffectiveDevice
				t.lastFallbackRsn = wireRT.FallbackReason
				if wireRT.ActiveModel != "" {
					t.lastLoadedModel = wireRT.ActiveModel
				} else if t.activeLoad == nil && (wireRT.State == "stopped" || wireRT.State == "standby") {
					t.lastLoadedModel = ""
				}
			}
		},
	)
	if st == sidecarUpdateCommitted {
		t.setTtsSupport(t.toolHandle.Generation(), speechSupportYes, "")
	}
	return snap, st
}

func (t *TtsLibrary) tryRefreshRuntimeFromSidecar(ctx context.Context) (wire.LocalTtsSnapshot, bool) {
	return t.tryRefreshRuntimeFromSidecarInternal(ctx, false)
}

func (t *TtsLibrary) tryRefreshRuntimeFromSidecarAllowDownloads(ctx context.Context) (wire.LocalTtsSnapshot, bool) {
	return t.tryRefreshRuntimeFromSidecarInternal(ctx, true)
}

func (t *TtsLibrary) tryRefreshRuntimeFromSidecarInternal(ctx context.Context, allowDownloads bool) (wire.LocalTtsSnapshot, bool) {
	tool := t.currentTool()
	if tool == nil {
		return wire.LocalTtsSnapshot{}, false
	}
	t.mu.Lock()
	if t.closed || t.current == nil || !t.current.Available || len(t.current.Models) == 0 {
		t.mu.Unlock()
		return wire.LocalTtsSnapshot{}, false
	}
	if !allowDownloads {
		if len(t.jobs) > 0 {
			t.mu.Unlock()
			return wire.LocalTtsSnapshot{}, false
		}
		for _, m := range t.current.Models {
			if m.State == "downloading" {
				t.mu.Unlock()
				return wire.LocalTtsSnapshot{}, false
			}
		}
	}
	startMutationSeq := t.mutationSeq
	t.mu.Unlock()

	if !allowDownloads && hasAnyLiveSidecarDiskJob(tool.StateDirectory, sidecarKindTts) {
		return wire.LocalTtsSnapshot{}, false
	}
	ep, rt, outcome, _ := t.tryDirectStatus(ctx)
	if outcome != sidecarHTTPOK {
		return wire.LocalTtsSnapshot{}, false
	}
	snap, st := t.applyLiveRuntimeAndPublishGuarded(ep, &rt, nil, false, func(uint64) bool {
		return t.mutationSeq == startMutationSeq
	})
	return snap, st == sidecarUpdateCommitted || st == sidecarUpdateStale
}

func (t *TtsLibrary) sidecarEndpointHealthy(ctx context.Context, ep sidecarEndpoint) bool {
	_, outcome, _ := t.controlClient.Health(ctx, ep)
	return outcome == sidecarHTTPOK
}

func (t *TtsLibrary) postSynthesis(
	ctx context.Context,
	baseURL, keyFile string,
	req TtsSynthesizeRequest,
) (TtsSynthesizeResult, error) {
	tokenBytes, err := readBounded(keyFile, maxSpeechKeyBytes)
	if err != nil {
		return TtsSynthesizeResult{}, &TtsSynthesizeError{
			Code:      "SIDECAR_KEY_UNREADABLE",
			Message:   "failed to read local TTS sidecar token",
			Retryable: true,
		}
	}
	token := strings.TrimSpace(string(tokenBytes))
	if token == "" {
		return TtsSynthesizeResult{}, &TtsSynthesizeError{
			Code:      "SIDECAR_KEY_EMPTY",
			Message:   "local TTS sidecar token is empty",
			Retryable: true,
		}
	}

	responseFormat := strings.TrimSpace(req.ResponseFormat)
	if responseFormat != "wav" && responseFormat != "pcm" {
		responseFormat = "wav"
	}
	bodyMap := map[string]any{
		"input":           req.Input,
		"response_format": responseFormat,
		"stream":          false,
	}
	if model := strings.TrimSpace(req.ModelID); model != "" {
		bodyMap["model"] = model
	}
	if voice := strings.TrimSpace(req.Voice); voice != "" {
		bodyMap["voice"] = voice
	}
	if req.Speed != nil {
		bodyMap["speed"] = *req.Speed
	}
	if req.UseGPU != nil {
		bodyMap["use_gpu"] = *req.UseGPU
	}
	if req.KeepLoadedSeconds != nil {
		bodyMap["keep_loaded_seconds"] = *req.KeepLoadedSeconds
	}
	if instructions := strings.TrimSpace(req.Instructions); instructions != "" {
		bodyMap["instructions"] = instructions
	}
	if contextID := strings.TrimSpace(req.ContextID); contextID != "" {
		bodyMap["context_id"] = contextID
	}
	encodedBody, err := json.Marshal(bodyMap)
	if err != nil {
		return TtsSynthesizeResult{}, err
	}

	endpoint := strings.TrimRight(baseURL, "/") + "/v1/audio/speech"
	httpReq, err := http.NewRequestWithContext(ctx, http.MethodPost, endpoint, bytes.NewReader(encodedBody))
	if err != nil {
		return TtsSynthesizeResult{}, err
	}
	httpReq.Header.Set("Content-Type", "application/json")
	httpReq.Header.Set("Authorization", "Bearer "+token)

	resp, err := t.httpClient.Do(httpReq)
	if err != nil {
		return TtsSynthesizeResult{}, err
	}
	defer func() { _ = resp.Body.Close() }()
	respBytes, err := io.ReadAll(io.LimitReader(resp.Body, maxTtsAudioBytes+1))
	if err != nil {
		return TtsSynthesizeResult{}, &TtsSynthesizeError{
			Code:      "SYNTHESIZE_READ_FAILED",
			Message:   err.Error(),
			Retryable: true,
		}
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		code := fmt.Sprintf("SIDECAR_HTTP_%d", resp.StatusCode)
		message := clip(strings.TrimSpace(string(respBytes)), 1000)
		var errDoc struct {
			Error *struct {
				Code    string `json:"code"`
				Message string `json:"message"`
			} `json:"error"`
		}
		if json.Unmarshal(respBytes, &errDoc) == nil && errDoc.Error != nil {
			if c := strings.TrimSpace(errDoc.Error.Code); c != "" {
				code = clip(c, 128)
			}
			if m := strings.TrimSpace(errDoc.Error.Message); m != "" {
				message = clip(m, 1000)
			}
		}
		return TtsSynthesizeResult{}, &TtsSynthesizeError{
			Code:      code,
			Message:   message,
			Retryable: resp.StatusCode >= 500 || resp.StatusCode == http.StatusTooManyRequests,
		}
	}
	if len(respBytes) == 0 {
		return TtsSynthesizeResult{}, &TtsSynthesizeError{
			Code:      "SYNTHESIZE_EMPTY_AUDIO",
			Message:   "local TTS sidecar returned empty audio",
			Retryable: true,
		}
	}
	if len(respBytes) > maxTtsAudioBytes {
		return TtsSynthesizeResult{}, &TtsSynthesizeError{
			Code:      "AUDIO_TOO_LARGE",
			Message:   "synthesized audio exceeds maximum frame size",
			Retryable: false,
		}
	}

	contentType := strings.TrimSpace(resp.Header.Get("Content-Type"))
	if contentType == "" {
		contentType = "audio/wav"
	}
	if semi := strings.IndexByte(contentType, ';'); semi >= 0 {
		contentType = strings.TrimSpace(contentType[:semi])
	}

	sampleRate := uint64(24000)
	if hdr := strings.TrimSpace(resp.Header.Get("X-Audio-Sample-Rate")); hdr != "" {
		if parsed, parseErr := strconv.ParseUint(hdr, 10, 64); parseErr == nil && parsed >= 8000 && parsed <= 192000 {
			sampleRate = parsed
		}
	} else if parsedRate, ok := wavSampleRate(respBytes); ok {
		sampleRate = parsedRate
	}

	durationSeconds := 0.0
	if hdr := strings.TrimSpace(resp.Header.Get("X-Audio-Seconds")); hdr != "" {
		if parsed, parseErr := strconv.ParseFloat(hdr, 64); parseErr == nil && parsed >= 0 {
			durationSeconds = parsed
		}
	} else if len(respBytes) > 44 && sampleRate > 0 {
		durationSeconds = float64(len(respBytes)-44) / float64(sampleRate*2)
	}

	modelOut := strings.TrimSpace(resp.Header.Get("X-TTS-Model"))
	if modelOut == "" {
		modelOut = strings.TrimSpace(req.ModelID)
	}
	if modelOut == "" {
		modelOut = "default"
	}
	voiceOut := strings.TrimSpace(resp.Header.Get("X-TTS-Voice"))
	if voiceOut == "" {
		voiceOut = strings.TrimSpace(req.Voice)
	}
	if voiceOut == "" {
		voiceOut = "default"
	}
	requestedDevice := strings.TrimSpace(resp.Header.Get("X-TTS-Requested-Device"))
	if !slices.Contains(speechRequestedDevices, requestedDevice) {
		if req.UseGPU != nil && *req.UseGPU {
			requestedDevice = "gpu"
		} else {
			requestedDevice = "cpu"
		}
	}
	effectiveDevice := strings.TrimSpace(resp.Header.Get("X-TTS-Effective-Device"))
	if !slices.Contains(speechEffectiveDevices, effectiveDevice) {
		effectiveDevice = ""
	}
	fallbackReason := strings.TrimSpace(resp.Header.Get("X-TTS-Fallback-Reason"))
	if !slices.Contains(ttsFallbackReasons, fallbackReason) {
		fallbackReason = ""
	}

	return TtsSynthesizeResult{
		AudioWavBase64:  base64.StdEncoding.EncodeToString(respBytes),
		ContentType:     clip(contentType, 64),
		SampleRate:      sampleRate,
		DurationSeconds: durationSeconds,
		Model:           clip(modelOut, 160),
		Voice:           clip(voiceOut, 128),
		RequestedDevice: requestedDevice,
		EffectiveDevice: effectiveDevice,
		FallbackReason:  fallbackReason,
	}, nil
}

func (t *TtsLibrary) streamingHTTPClient() *http.Client {
	if t.httpClient == nil {
		return &http.Client{}
	}
	return &http.Client{
		Transport: t.httpClient.Transport,
	}
}

func parseTtsStreamMeta(headers http.Header, req TtsSynthesizeRequest) TtsStreamMeta {
	sampleRate := uint64(24000)
	if hdr := strings.TrimSpace(headers.Get("X-Audio-Sample-Rate")); hdr != "" {
		if parsed, err := strconv.ParseUint(hdr, 10, 64); err == nil && parsed >= 8000 && parsed <= 192000 {
			sampleRate = parsed
		}
	}
	modelOut := strings.TrimSpace(headers.Get("X-TTS-Model"))
	if modelOut == "" {
		modelOut = strings.TrimSpace(req.ModelID)
	}
	if modelOut == "" {
		modelOut = "default"
	}
	voiceOut := strings.TrimSpace(headers.Get("X-TTS-Voice"))
	if voiceOut == "" {
		voiceOut = strings.TrimSpace(req.Voice)
	}
	if voiceOut == "" {
		voiceOut = "default"
	}
	requestedDevice := strings.TrimSpace(headers.Get("X-TTS-Requested-Device"))
	if !slices.Contains(speechRequestedDevices, requestedDevice) {
		if req.UseGPU != nil && *req.UseGPU {
			requestedDevice = "gpu"
		} else {
			requestedDevice = "cpu"
		}
	}
	effectiveDevice := strings.TrimSpace(headers.Get("X-TTS-Effective-Device"))
	if !slices.Contains(speechEffectiveDevices, effectiveDevice) {
		effectiveDevice = ""
	}
	fallbackReason := strings.TrimSpace(headers.Get("X-TTS-Fallback-Reason"))
	if !slices.Contains(ttsFallbackReasons, fallbackReason) {
		fallbackReason = ""
	}
	return TtsStreamMeta{
		SampleRate:      sampleRate,
		Model:           clip(modelOut, 160),
		Voice:           clip(voiceOut, 128),
		RequestedDevice: requestedDevice,
		EffectiveDevice: effectiveDevice,
		FallbackReason:  fallbackReason,
	}
}

func (t *TtsLibrary) postSynthesisStream(
	ctx context.Context,
	baseURL, keyFile string,
	req TtsSynthesizeRequest,
	onChunk func(meta TtsStreamMeta, pcm []byte) error,
) (TtsStreamResult, error) {
	tokenBytes, err := readBounded(keyFile, maxSpeechKeyBytes)
	if err != nil {
		return TtsStreamResult{}, &TtsSynthesizeError{
			Code:      "SIDECAR_KEY_UNREADABLE",
			Message:   "failed to read local TTS sidecar token",
			Retryable: true,
		}
	}
	token := strings.TrimSpace(string(tokenBytes))
	if token == "" {
		return TtsStreamResult{}, &TtsSynthesizeError{
			Code:      "SIDECAR_KEY_EMPTY",
			Message:   "local TTS sidecar token is empty",
			Retryable: true,
		}
	}

	bodyMap := map[string]any{
		"input":           req.Input,
		"response_format": "pcm",
		"stream":          true,
	}
	if model := strings.TrimSpace(req.ModelID); model != "" {
		bodyMap["model"] = model
	}
	if voice := strings.TrimSpace(req.Voice); voice != "" {
		bodyMap["voice"] = voice
	}
	if req.Speed != nil {
		bodyMap["speed"] = *req.Speed
	}
	if req.UseGPU != nil {
		bodyMap["use_gpu"] = *req.UseGPU
	}
	if req.KeepLoadedSeconds != nil {
		bodyMap["keep_loaded_seconds"] = *req.KeepLoadedSeconds
	}
	if instructions := strings.TrimSpace(req.Instructions); instructions != "" {
		bodyMap["instructions"] = instructions
	}
	if contextID := strings.TrimSpace(req.ContextID); contextID != "" {
		bodyMap["context_id"] = contextID
	}
	encodedBody, err := json.Marshal(bodyMap)
	if err != nil {
		return TtsStreamResult{}, err
	}

	endpoint := strings.TrimRight(baseURL, "/") + "/v1/audio/speech"
	httpReq, err := http.NewRequestWithContext(ctx, http.MethodPost, endpoint, bytes.NewReader(encodedBody))
	if err != nil {
		return TtsStreamResult{}, err
	}
	httpReq.Header.Set("Content-Type", "application/json")
	httpReq.Header.Set("Authorization", "Bearer "+token)

	resp, err := t.streamingHTTPClient().Do(httpReq)
	if err != nil {
		return TtsStreamResult{}, err
	}
	readDone := make(chan struct{})
	defer func() {
		close(readDone)
		_ = resp.Body.Close()
	}()
	// Unblock resp.Body.Read promptly when a client cancels playback mid-stream.
	go func() {
		select {
		case <-ctx.Done():
			_ = resp.Body.Close()
		case <-readDone:
		}
	}()

	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		errBytes, _ := io.ReadAll(io.LimitReader(resp.Body, 16*1024))
		code := fmt.Sprintf("SIDECAR_HTTP_%d", resp.StatusCode)
		if resp.StatusCode == http.StatusNotFound || resp.StatusCode == http.StatusNotImplemented {
			code = "LOCAL_TTS_STREAM_UNSUPPORTED"
		}
		message := clip(strings.TrimSpace(string(errBytes)), 1000)
		var errDoc struct {
			Error *struct {
				Code    string `json:"code"`
				Message string `json:"message"`
			} `json:"error"`
		}
		if json.Unmarshal(errBytes, &errDoc) == nil && errDoc.Error != nil {
			if c := strings.TrimSpace(errDoc.Error.Code); c != "" && code != "LOCAL_TTS_STREAM_UNSUPPORTED" {
				code = clip(c, 128)
			}
			if m := strings.TrimSpace(errDoc.Error.Message); m != "" {
				message = clip(m, 1000)
			}
		}
		return TtsStreamResult{}, &TtsSynthesizeError{
			Code:      code,
			Message:   message,
			Retryable: resp.StatusCode >= 500 || resp.StatusCode == http.StatusTooManyRequests,
		}
	}

	contentType := strings.ToLower(strings.TrimSpace(resp.Header.Get("Content-Type")))
	if semi := strings.IndexByte(contentType, ';'); semi >= 0 {
		contentType = strings.TrimSpace(contentType[:semi])
	}
	if contentType != "" && contentType != "audio/pcm" && contentType != "application/octet-stream" {
		return TtsStreamResult{}, &TtsSynthesizeError{
			Code:      "LOCAL_TTS_STREAM_UNSUPPORTED",
			Message:   "local TTS sidecar returned non-PCM content type: " + clip(contentType, 64),
			Retryable: false,
		}
	}

	meta := parseTtsStreamMeta(resp.Header, req)
	buf := make([]byte, maxTtsStreamChunkBytes)
	var carry []byte
	var totalBytes uint64
	var chunkCount uint64

	for {
		n, readErr := resp.Body.Read(buf)
		if n > 0 {
			var frame []byte
			if len(carry) > 0 {
				frame = make([]byte, len(carry)+n)
				copy(frame, carry)
				copy(frame[len(carry):], buf[:n])
				carry = nil
			} else {
				frame = buf[:n]
			}
			// Keep every emitted chunk aligned to whole 16-bit mono PCM samples.
			if len(frame)%2 == 1 {
				carry = []byte{frame[len(frame)-1]}
				frame = frame[:len(frame)-1]
			}
			if len(frame) > 0 {
				if totalBytes+uint64(len(frame)) > maxTtsStreamBytes {
					return TtsStreamResult{}, &TtsSynthesizeError{
						Code:      "AUDIO_TOO_LARGE",
						Message:   "streamed audio exceeds maximum stream size",
						Retryable: false,
					}
				}
				chunkCopy := append([]byte(nil), frame...)
				if cbErr := onChunk(meta, chunkCopy); cbErr != nil {
					return TtsStreamResult{}, cbErr
				}
				totalBytes += uint64(len(chunkCopy))
				chunkCount++
			}
		}
		if readErr != nil {
			if errors.Is(readErr, io.EOF) {
				break
			}
			if ctx.Err() != nil {
				return TtsStreamResult{}, ctx.Err()
			}
			return TtsStreamResult{}, &TtsSynthesizeError{
				Code:      "SYNTHESIZE_READ_FAILED",
				Message:   readErr.Error(),
				Retryable: chunkCount == 0,
			}
		}
	}

	if totalBytes == 0 {
		return TtsStreamResult{}, &TtsSynthesizeError{
			Code:      "SYNTHESIZE_EMPTY_AUDIO",
			Message:   "local TTS sidecar returned empty audio stream",
			Retryable: true,
		}
	}

	durationSeconds := 0.0
	if meta.SampleRate > 0 {
		durationSeconds = float64(totalBytes) / float64(meta.SampleRate*2)
	}
	return TtsStreamResult{
		SampleRate:      meta.SampleRate,
		TotalBytes:      totalBytes,
		ChunkCount:      chunkCount,
		DurationSeconds: durationSeconds,
		Model:           meta.Model,
		Voice:           meta.Voice,
		RequestedDevice: meta.RequestedDevice,
		EffectiveDevice: meta.EffectiveDevice,
		FallbackReason:  meta.FallbackReason,
	}, nil
}

func wavSampleRate(wav []byte) (uint64, bool) {
	if len(wav) < 28 || string(wav[0:4]) != "RIFF" || string(wav[8:12]) != "WAVE" {
		return 0, false
	}
	rate := uint64(binary.LittleEndian.Uint32(wav[24:28]))
	if rate < 8000 || rate > 192000 {
		return 0, false
	}
	return rate, true
}

func (t *TtsLibrary) runTool(ctx context.Context, args []string) (stdout, stderr string, err error) {
	return t.runToolWith(ctx, t.currentTool(), args)
}

func (t *TtsLibrary) runToolWith(ctx context.Context, tool *Tool, args []string) (stdout, stderr string, err error) {
	if tool == nil {
		return "", "", errors.New("localmodels tool is not installed")
	}
	var customize func(*exec.Cmd)
	if sub := localmodelsSubcommand(args); len(sub) > 0 && sub[0] == "tts" {
		customize = t.prepareTtsCommand
	}
	outBytes, errBytes, code, runErr := tool.runBufferedWith(
		ctx,
		t.environment,
		t.jobDirectory,
		"tts",
		maxSpeechResponseBytes,
		args,
		nil,
		customize,
	)
	if runErr != nil {
		return string(outBytes), string(errBytes), runErr
	}
	if code != 0 {
		return string(outBytes), string(errBytes), fmt.Errorf("localmodels exited with code %d", code)
	}
	return string(outBytes), string(errBytes), nil
}

type ttsStatusModel struct {
	ID                string            `json:"id"`
	Name              string            `json:"name"`
	Engine            string            `json:"engine"`
	Languages         []json.RawMessage `json:"languages"`
	LanguageCount     int64             `json:"language_count"`
	License           string            `json:"license"`
	LicenseURL        string            `json:"license_url"`
	CommercialNotice  *string           `json:"commercial_notice"`
	OptInOnly         *bool             `json:"opt_in_only"`
	DiskSizeBytes     uint64            `json:"disk_size_bytes"`
	VRAMEstimateBytes uint64            `json:"vram_estimate_bytes"`
	RAMEstimateBytes  uint64            `json:"ram_estimate_bytes"`
	GPUSupported      bool              `json:"gpu_supported"`
	Streaming         *bool             `json:"streaming"`
	SupportsStreaming *bool             `json:"supports_streaming"`
	SampleRate        *int64            `json:"sample_rate"`
	SupportsClone     *bool             `json:"supports_clone"`
	DefaultVoice      *string           `json:"default_voice"`
	VoiceCount        *int64            `json:"voice_count"`
	Voices            []json.RawMessage `json:"voices"`
	State             string            `json:"state"`
	CompatState       json.RawMessage   `json:"compat_state"`
	Active            bool              `json:"active"`
	Download          *struct {
		Step           string `json:"step"`
		DoneBytes      uint64 `json:"done_bytes"`
		TotalBytes     uint64 `json:"total_bytes"`
		BytesPerSecond uint64 `json:"bytes_per_second"`
		Source         string `json:"source"`
		Connections    *int64 `json:"connections"`
	} `json:"download"`
	Error *struct {
		Code    string `json:"code"`
		Message string `json:"message"`
	} `json:"error"`
}

type ttsStatusDoc struct {
	Schema      string `json:"schema"`
	ToolVersion string `json:"tool_version"`
	ObservedAt  string `json:"observed_at"`
	Config      *struct {
		ModelID           *string  `json:"model_id"`
		Voice             *string  `json:"voice"`
		Speed             *float64 `json:"speed"`
		ResponseFormat    *string  `json:"response_format"`
		UseGPU            bool     `json:"use_gpu"`
		KeepLoadedSeconds int64    `json:"keep_loaded_seconds"`
		Language          string   `json:"language"`
	} `json:"config"`
	Runtime *sidecarRuntimePayload `json:"runtime"`
	Models  []json.RawMessage      `json:"models"`
}

type ttsVoiceDoc struct {
	ID       string  `json:"id"`
	Name     string  `json:"name"`
	Language *string `json:"language"`
	Gender   *string `json:"gender"`
	IsClone  *bool   `json:"is_clone"`
}

type ttsVoicesDoc struct {
	Schema string            `json:"schema"`
	OK     bool              `json:"ok"`
	Model  string            `json:"model"`
	Voices []json.RawMessage `json:"voices"`
}

func sanitizeTtsLanguages(raw []json.RawMessage) []string {
	langs := make([]string, 0, min(len(raw), maxLocalTtsLanguages))
	for _, entry := range raw {
		if len(langs) >= maxLocalTtsLanguages {
			break
		}
		trimmed := rawString(entry)
		if trimmed == "" || utf8.RuneCountInString(trimmed) > maxLocalTtsLanguageLength {
			continue
		}
		langs = append(langs, trimmed)
	}
	return langs
}

func mapTtsVoices(raw []json.RawMessage) []wire.LocalTtsVoice {
	if len(raw) == 0 {
		return nil
	}
	voices := make([]wire.LocalTtsVoice, 0, min(len(raw), maxLocalTtsVoices))
	for _, entry := range raw {
		if len(voices) >= maxLocalTtsVoices {
			break
		}
		var v ttsVoiceDoc
		if err := json.Unmarshal(entry, &v); err != nil {
			slog.Warn("local_tts.voice_skipped", "id", extractRawID(entry), "reason", err.Error())
			continue
		}
		if !ValidTtsVoiceID(v.ID) {
			continue
		}
		name := clip(strings.TrimSpace(v.Name), 200)
		if name == "" {
			name = v.ID
		}
		wv := wire.LocalTtsVoice{
			ID:      v.ID,
			Name:    name,
			IsClone: v.IsClone,
		}
		if v.Language != nil {
			wv.Language = clip(strings.TrimSpace(*v.Language), maxLocalTtsLanguageLength)
		}
		if v.Gender != nil {
			wv.Gender = clip(strings.TrimSpace(*v.Gender), 32)
		}
		voices = append(voices, wv)
	}
	if len(voices) == 0 {
		return nil
	}
	return voices
}

func parseTtsVoices(raw string) ([]wire.LocalTtsVoice, error) {
	var doc ttsVoicesDoc
	if err := json.Unmarshal([]byte(raw), &doc); err != nil {
		return nil, fmt.Errorf("decode tts voices: %w", err)
	}
	if doc.Schema != ttsVoicesSchema {
		return nil, fmt.Errorf("tts voices schema is %q", doc.Schema)
	}
	if !doc.OK {
		return nil, errors.New("tts voices returned ok=false")
	}
	return mapTtsVoices(doc.Voices), nil
}

// populateCatalogVoices fills in per-model voice catalogs via
// `localmodels tts voices --model <id> --json` when `tts status` omits the
// inline voices array, caching results per kit version so steady-state
// refreshes incur zero extra subprocesses.
func (t *TtsLibrary) populateCatalogVoices(ctx context.Context, tool *Tool, toolGen uint64, snap *wire.LocalTtsSnapshot) {
	if tool == nil || snap == nil || len(snap.Models) == 0 {
		return
	}
	isCurrentGen := func() bool {
		return toolGen == 0 || toolGen == t.toolHandle.Generation()
	}
	t.mu.Lock()
	if isCurrentGen() && (t.probedToolGen != toolGen || snap.ToolVersion != t.voicesCacheVersion) {
		t.voicesCache = make(map[string][]wire.LocalTtsVoice)
		t.voicesCacheVersion = snap.ToolVersion
		if toolGen != 0 {
			t.probedToolGen = toolGen
		}
	}
	t.mu.Unlock()

	for i := range snap.Models {
		modelID := snap.Models[i].ID
		if len(snap.Models[i].Voices) > 0 {
			copied := slices.Clone(snap.Models[i].Voices)
			t.mu.Lock()
			if isCurrentGen() {
				t.voicesCache[modelID] = copied
			}
			t.mu.Unlock()
			continue
		}
		var cached []wire.LocalTtsVoice
		var ok bool
		t.mu.Lock()
		if isCurrentGen() && t.probedToolGen == toolGen {
			cached, ok = t.voicesCache[modelID]
		}
		t.mu.Unlock()
		if ok {
			snap.Models[i].Voices = slices.Clone(cached)
			continue
		}
		if ctx.Err() != nil {
			return
		}
		voicesCtx, cancel := context.WithTimeout(ctx, t.statusTimeout)
		args := []string{"-P", "-s", "-m", "localmodels", "tts", "voices", "--base-dir", tool.BaseDirectory, "--model", modelID, "--json"}
		stdout, _, err := t.runToolWith(voicesCtx, tool, args)
		cancel()
		if err != nil {
			continue
		}
		voices, parseErr := parseTtsVoices(stdout)
		if parseErr != nil {
			continue
		}
		t.mu.Lock()
		if isCurrentGen() {
			t.voicesCache[modelID] = slices.Clone(voices)
		}
		t.mu.Unlock()
		snap.Models[i].Voices = voices
	}
}

func mapTtsStatus(raw string, now time.Time) (snap wire.LocalTtsSnapshot, baseURL, keyFile string, err error) {
	var doc ttsStatusDoc
	if err := json.Unmarshal([]byte(raw), &doc); err != nil {
		return wire.LocalTtsSnapshot{}, "", "", fmt.Errorf("decode tts status: %w", err)
	}
	if doc.Schema != ttsStatusSchema {
		return wire.LocalTtsSnapshot{}, "", "", fmt.Errorf("tts status schema is %q", doc.Schema)
	}
	observedAt := now.UTC().Format(time.RFC3339Nano)
	if parsed, err := time.Parse(time.RFC3339Nano, doc.ObservedAt); err == nil {
		observedAt = parsed.UTC().Format(time.RFC3339Nano)
	}
	snap = wire.LocalTtsSnapshot{
		Available:   true,
		ObservedAt:  observedAt,
		ToolVersion: clip(strings.TrimSpace(doc.ToolVersion), 64),
		Models:      make([]wire.LocalTtsModel, 0, min(len(doc.Models), maxLocalTtsSnapshotModels)),
	}
	if doc.Config != nil {
		lang := strings.TrimSpace(doc.Config.Language)
		if !ValidSpeechLanguage(lang) {
			lang = "auto"
		}
		keep := doc.Config.KeepLoadedSeconds
		if keep < -1 || keep > 86400 {
			keep = 600
		}
		speed := 1.0
		if doc.Config.Speed != nil && !math.IsNaN(*doc.Config.Speed) && !math.IsInf(*doc.Config.Speed, 0) &&
			*doc.Config.Speed >= 0.5 && *doc.Config.Speed <= 2.0 {
			speed = *doc.Config.Speed
		}
		respFormat := "wav"
		if doc.Config.ResponseFormat != nil && (*doc.Config.ResponseFormat == "wav" || *doc.Config.ResponseFormat == "pcm") {
			respFormat = *doc.Config.ResponseFormat
		}
		cfg := &wire.LocalTtsConfig{
			Speed:             speed,
			ResponseFormat:    respFormat,
			UseGpu:            doc.Config.UseGPU,
			KeepLoadedSeconds: keep,
			Language:          lang,
		}
		if doc.Config.ModelID != nil && ValidModelID(*doc.Config.ModelID) {
			cfg.ModelID = *doc.Config.ModelID
		}
		if doc.Config.Voice != nil && ValidTtsVoiceID(*doc.Config.Voice) {
			cfg.Voice = *doc.Config.Voice
		}
		snap.Config = cfg
	}
	if doc.Runtime != nil {
		wireRT, rtBaseURL, rtKeyFile := mapTtsRuntimeFromPayload(doc.Runtime)
		snap.Runtime = wireRT
		baseURL = rtBaseURL
		keyFile = rtKeyFile
	}
	seenModels := make(map[string]struct{}, min(len(doc.Models), maxLocalTtsSnapshotModels))
	for _, rawModel := range doc.Models {
		if len(snap.Models) >= maxLocalTtsSnapshotModels {
			slog.Warn("local_tts.model_skipped", "id", extractRawID(rawModel), "reason", "model count exceeds contract limit")
			break
		}
		var m ttsStatusModel
		if err := json.Unmarshal(rawModel, &m); err != nil {
			slog.Warn("local_tts.model_skipped", "id", extractRawID(rawModel), "reason", err.Error())
			continue
		}
		engine := sanitizeSafeASCIIEngine(m.Engine)
		state := strings.TrimSpace(m.State)
		if !slices.Contains(speechModelStates, state) {
			if compat := rawString(m.CompatState); slices.Contains(speechModelStates, compat) {
				state = compat
			}
		}
		if !ValidModelID(m.ID) || engine == "" || !slices.Contains(speechModelStates, state) {
			slog.Warn("local_tts.model_skipped", "id", clip(strings.TrimSpace(m.ID), 160), "engine", clip(strings.TrimSpace(m.Engine), 64), "state", clip(strings.TrimSpace(m.State), 64))
			continue
		}
		if _, dup := seenModels[m.ID]; dup {
			slog.Warn("local_tts.model_skipped", "id", m.ID, "reason", "duplicate model id")
			continue
		}
		seenModels[m.ID] = struct{}{}
		name := clip(strings.TrimSpace(m.Name), 200)
		if name == "" {
			name = m.ID
		}
		license := clip(strings.TrimSpace(m.License), 128)
		if license == "" {
			license = "unknown"
		}
		licenseURL := clip(strings.TrimSpace(m.LicenseURL), 2048)
		if licenseURL == "" {
			licenseURL = "about:blank"
		}
		langs := sanitizeTtsLanguages(m.Languages)
		var languageCount uint64
		if m.LanguageCount > 0 {
			languageCount = min(uint64(m.LanguageCount), maxLocalTtsLanguageCount)
		}
		streaming := m.Streaming
		if streaming == nil {
			streaming = m.SupportsStreaming
		}
		wm := wire.LocalTtsModel{
			ID:                m.ID,
			Name:              name,
			Engine:            engine,
			Languages:         langs,
			LanguageCount:     languageCount,
			License:           license,
			LicenseURL:        licenseURL,
			OptInOnly:         m.OptInOnly,
			DiskSizeBytes:     min(m.DiskSizeBytes, maxWireInteger),
			VramEstimateBytes: min(m.VRAMEstimateBytes, maxWireInteger),
			RamEstimateBytes:  min(m.RAMEstimateBytes, maxWireInteger),
			GpuSupported:      m.GPUSupported,
			Streaming:         streaming,
			SupportsClone:     m.SupportsClone,
			State:             state,
			Active:            m.Active,
		}
		if m.SampleRate != nil && *m.SampleRate >= minLocalTtsSampleRate && *m.SampleRate <= maxLocalTtsSampleRate {
			sr := uint64(*m.SampleRate)
			wm.SampleRate = &sr
		}
		if m.VoiceCount != nil && *m.VoiceCount >= 0 {
			vc := min(uint64(*m.VoiceCount), maxLocalTtsVoiceCount)
			wm.VoiceCount = &vc
		}
		if m.CommercialNotice != nil {
			wm.CommercialNotice = clip(strings.TrimSpace(*m.CommercialNotice), 1000)
		}
		if m.DefaultVoice != nil && ValidTtsVoiceID(*m.DefaultVoice) {
			wm.DefaultVoice = *m.DefaultVoice
		}
		if voices := mapTtsVoices(m.Voices); len(voices) > 0 {
			wm.Voices = voices
		}
		if m.Download != nil {
			step := m.Download.Step
			if step != "download" && step != "verify" {
				step = "download"
			}
			var connections *uint64
			if m.Download.Connections != nil && *m.Download.Connections >= 0 {
				c := min(uint64(*m.Download.Connections), maxLocalTtsDownloadConns)
				connections = &c
			}
			wm.Download = &wire.LocalSpeechDownloadProgress{
				Step:           step,
				DoneBytes:      min(m.Download.DoneBytes, maxWireInteger),
				TotalBytes:     min(m.Download.TotalBytes, maxWireInteger),
				BytesPerSecond: min(m.Download.BytesPerSecond, maxWireInteger),
				Source:         clip(strings.TrimSpace(m.Download.Source), 200),
				Connections:    connections,
			}
		}
		if m.Error != nil {
			code := clip(strings.TrimSpace(m.Error.Code), 128)
			msg := clip(strings.TrimSpace(m.Error.Message), 4000)
			if code == "" && msg != "" {
				code = "UNKNOWN_ERROR"
			}
			if code != "" {
				wm.Error = &wire.LocalSpeechError{
					Code:    code,
					Message: msg,
				}
			}
		}
		snap.Models = append(snap.Models, wm)
	}
	if len(doc.Models) > 0 && len(snap.Models) == 0 {
		return wire.LocalTtsSnapshot{}, "", "", fmt.Errorf("tts status dropped all %d model rows during mapping", len(doc.Models))
	}
	if doc.Runtime != nil {
		attachTtsRuntimeErrorDetail(&snap, doc.Runtime.Error)
	}
	return snap, baseURL, keyFile, nil
}

func parseTtsRuntimeStart(raw string) (baseURL, keyFile string, err error) {
	var doc struct {
		Schema  string `json:"schema"`
		Runtime *struct {
			BaseURL *string `json:"base_url"`
			KeyFile *string `json:"key_file"`
		} `json:"runtime"`
		BaseURL *string `json:"base_url"`
		KeyFile *string `json:"key_file"`
	}
	if err := json.Unmarshal([]byte(raw), &doc); err != nil {
		return "", "", fmt.Errorf("decode tts start response: %w", err)
	}
	if doc.Schema != "" && doc.Schema != ttsRuntimeSchema {
		return "", "", fmt.Errorf("unexpected tts runtime schema %q", doc.Schema)
	}
	var rawURL, rawKey string
	if doc.Runtime != nil {
		if doc.Runtime.BaseURL != nil {
			rawURL = *doc.Runtime.BaseURL
		}
		if doc.Runtime.KeyFile != nil {
			rawKey = *doc.Runtime.KeyFile
		}
	}
	if rawURL == "" && doc.BaseURL != nil {
		rawURL = *doc.BaseURL
	}
	if rawKey == "" && doc.KeyFile != nil {
		rawKey = *doc.KeyFile
	}
	validURL, ok := validateLoopbackSpeechURL(rawURL)
	if !ok {
		return "", "", fmt.Errorf("tts sidecar base_url %q is not a valid loopback URL", rawURL)
	}
	rawKey = strings.TrimSpace(rawKey)
	if rawKey == "" {
		return "", "", errors.New("tts sidecar key_file is missing")
	}
	return validURL, rawKey, nil
}

func (t *TtsLibrary) setTtsSupport(gen uint64, state speechSupportState, toolVersion string) {
	if gen == 0 || gen != t.toolHandle.Generation() {
		return
	}
	t.mu.Lock()
	if gen == t.toolHandle.Generation() {
		if t.probedToolGen != gen {
			t.voicesCacheVersion = ""
			t.voicesCache = make(map[string][]wire.LocalTtsVoice)
		}
		t.ttsSupport = state
		t.probedToolGen = gen
		if toolVersion != "" {
			t.probedToolVersion = toolVersion
		}
	}
	t.mu.Unlock()
}

func (t *TtsLibrary) ttsSupportSnapshot() (speechSupportState, string) {
	gen := t.toolHandle.Generation()
	t.mu.Lock()
	defer t.mu.Unlock()
	if t.probedToolGen != gen {
		t.ttsSupport = speechSupportUnknown
		t.probedToolVersion = ""
		t.probedToolGen = gen
		t.voicesCacheVersion = ""
		t.voicesCache = make(map[string][]wire.LocalTtsVoice)
	}
	return t.ttsSupport, t.probedToolVersion
}

func (t *TtsLibrary) ttsUnsupportedDetail(version string) string {
	if version != "" {
		return fmt.Sprintf("localmodels %s does not include the tts subcommand yet", version)
	}
	return "installed localmodels version does not include the tts subcommand yet"
}

func (t *TtsLibrary) cachedTtsUnsupported() (string, bool) {
	state, version := t.ttsSupportSnapshot()
	if state == speechSupportNo {
		return t.ttsUnsupportedDetail(version), true
	}
	return "", false
}

// checkTtsUnsupportedFromDisk checks cached in-memory or on-disk tool.json
// metadata and version floors before spawning Python.
func (t *TtsLibrary) checkTtsUnsupportedFromDisk() (string, bool) {
	tool, toolGen := t.currentToolSnapshot()
	if tool == nil {
		return "", false
	}
	state, version := t.ttsSupportSnapshot()
	switch state {
	case speechSupportYes:
		return "", false
	case speechSupportNo:
		return t.ttsUnsupportedDetail(version), true
	}
	toolVersion := tool.CachedOrDiskVersion()
	if supported, known := tool.HasCapabilityFromDisk("tts"); known {
		if !supported {
			t.setTtsSupport(toolGen, speechSupportNo, toolVersion)
			if toolGen != t.toolHandle.Generation() {
				return "", false
			}
			return t.ttsUnsupportedDetail(toolVersion), true
		}
		t.setTtsSupport(toolGen, speechSupportYes, toolVersion)
		return "", false
	}
	if toolVersion != "" {
		if atLeast, ok := localmodelsVersionAtLeast(toolVersion, firstLocalmodelsTtsVersion); ok && atLeast {
			t.setTtsSupport(toolGen, speechSupportYes, toolVersion)
			return "", false
		}
		if atLeast, ok := localmodelsVersionAtLeast(toolVersion, firstLocalmodelsSpeechVersion); ok && !atLeast {
			t.setTtsSupport(toolGen, speechSupportNo, toolVersion)
			if toolGen != t.toolHandle.Generation() {
				return "", false
			}
			return t.ttsUnsupportedDetail(toolVersion), true
		}
	}
	if supported, known := tool.HasSubcommandFromDisk("tts"); known {
		if !supported {
			t.setTtsSupport(toolGen, speechSupportNo, toolVersion)
			if toolGen != t.toolHandle.Generation() {
				return "", false
			}
			return t.ttsUnsupportedDetail(toolVersion), true
		}
		t.setTtsSupport(toolGen, speechSupportYes, toolVersion)
		return "", false
	}
	return "", false
}

// checkTtsUnsupported determines whether the installed localmodels kit lacks
// the `tts` subcommand using cached tool.json metadata and version floors
// first, falling back to `Tool.Version` and `localmodels tts --help` only when
// on-disk metadata cannot decide.
func (t *TtsLibrary) checkTtsUnsupported(ctx context.Context) (string, bool) {
	state, version := t.ttsSupportSnapshot()
	switch state {
	case speechSupportNo:
		return t.ttsUnsupportedDetail(version), true
	case speechSupportYes:
		return "", false
	}

	t.probeMu.Lock()
	defer t.probeMu.Unlock()

	state, version = t.ttsSupportSnapshot()
	switch state {
	case speechSupportNo:
		return t.ttsUnsupportedDetail(version), true
	case speechSupportYes:
		return "", false
	}

	if detail, unsupported := t.checkTtsUnsupportedFromDisk(); unsupported {
		return detail, true
	}
	state, _ = t.ttsSupportSnapshot()
	if state == speechSupportYes {
		return "", false
	}

	tool, toolGen := t.currentToolSnapshot()
	if tool == nil {
		return "", false
	}
	probeCtx, cancel := context.WithTimeout(ctx, t.statusTimeout)
	defer cancel()
	toolVersion, ok := tool.Version(probeCtx, t.environment, t.jobDirectory)
	if !ok {
		return "", false
	}
	if atLeast, parsed := localmodelsVersionAtLeast(toolVersion, firstLocalmodelsTtsVersion); parsed && atLeast {
		t.setTtsSupport(toolGen, speechSupportYes, toolVersion)
		return "", false
	}
	_, _, helpErr := t.runToolWith(probeCtx, tool, []string{"-P", "-s", "-m", "localmodels", "tts", "--help"})
	if helpErr != nil {
		t.setTtsSupport(toolGen, speechSupportNo, toolVersion)
		if toolGen != t.toolHandle.Generation() {
			return "", false
		}
		return t.ttsUnsupportedDetail(toolVersion), true
	}
	t.setTtsSupport(toolGen, speechSupportYes, toolVersion)
	return "", false
}

func parseTtsRefusal(stdout, stderr string) *wire.LocalTtsActionRefusal {
	for _, text := range []string{stdout, stderr} {
		candidates := append([]string{text}, strings.Split(text, "\n")...)
		for _, candidate := range candidates {
			if refusal := ttsRefusalFromEvent(candidate); refusal != nil {
				return refusal
			}
		}
	}
	return nil
}

func ttsRefusalFromEvent(raw string) *wire.LocalTtsActionRefusal {
	trimmed := strings.TrimSpace(raw)
	if !strings.HasPrefix(trimmed, "{") {
		return nil
	}
	var ev speechEventLine
	if err := json.Unmarshal([]byte(trimmed), &ev); err != nil ||
		ev.Schema != ttsEventSchema || ev.Event != "error" || ev.Code == "" {
		return nil
	}
	return &wire.LocalTtsActionRefusal{
		Code:   sanitizeTtsRefusalCode(ev.Code),
		Detail: clip(ev.Message, 4000),
	}
}

func sanitizeTtsRefusalCode(code string) string {
	trimmed := strings.TrimSpace(code)
	if slices.Contains(ttsRefusalCodes, trimmed) {
		return trimmed
	}
	return "UNKNOWN_ERROR"
}

// Snapshot returns a shallow clone of the latest cached TTS snapshot without
// spawning Python.
func (t *TtsLibrary) Snapshot() *wire.LocalTtsSnapshot {
	if t == nil {
		return nil
	}
	t.mu.Lock()
	defer t.mu.Unlock()
	if t.current == nil {
		return nil
	}
	copied := *t.current
	copied.Models = append([]wire.LocalTtsModel(nil), t.current.Models...)
	if t.current.Runtime != nil {
		rt := *t.current.Runtime
		copied.Runtime = &rt
	}
	return &copied
}
