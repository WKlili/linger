package localmodels

import (
	"archive/tar"
	"bytes"
	"compress/gzip"
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"crypto/sha256"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"maps"
	"net"
	"net/http"
	"net/netip"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"sync"
	"time"

	"golang.org/x/net/http/httpproxy"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/platform/netguard"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/platform/privatefs"
)

const (
	// DefaultKitFeedBaseURL is the primary HTTPS feed hosting signed localmodels
	// channel and immutable version manifests.
	DefaultKitFeedBaseURL = "https://releases.heylinger.com/cli/localmodels"
	// DefaultKitNpmPackage is the npm meta-package consulted when primary
	// channel feeds are unreachable.
	DefaultKitNpmPackage = "@simplexai/localmodels"
	// DefaultKitNpmGlobalRegistry is the global npm registry endpoint.
	DefaultKitNpmGlobalRegistry = "https://registry.npmjs.org"
	// DefaultKitNpmChinaRegistry is the China-region npm mirror endpoint.
	DefaultKitNpmChinaRegistry = "https://registry.npmmirror.com"

	// MaxKitSignatureBytes bounds detached manifest.json.sig downloads.
	MaxKitSignatureBytes = 4 * 1024

	maxKitNpmMetadataBytes    int64 = 2 * 1024 * 1024
	maxKitNpmMetaTarballBytes int64 = 4 * 1024 * 1024
	maxKitRedirects                 = 5
	kitCandidateMaxAge              = 15 * time.Minute
	kitUpdaterUserAgent             = "linger-computer-daemon"

	defaultKitCheckTimeout      = 30 * time.Second
	defaultKitDownloadTimeout   = 10 * time.Minute
	defaultKitInitialPollDelay  = 90 * time.Second
	defaultKitInitialPollJitter = 30 * time.Second
	defaultKitPollInterval      = 6 * time.Hour
	defaultKitJobWaitTimeout    = 15 * time.Minute
	defaultKitJobPollInterval   = 500 * time.Millisecond
	defaultKitLiveVerifyTimeout = 15 * time.Second
	defaultKitProgressInterval  = 250 * time.Millisecond
	defaultKitLockWaitTimeout   = 15 * time.Second
)

var (
	// ErrKitUpdateInProgress indicates another check, apply, or rollback is active.
	ErrKitUpdateInProgress = errors.New("localmodels kit update operation is already in progress")
	// ErrKitUpdateDisabled indicates updates are disabled (for example under a
	// LINGER_LOCALMODELS_DEV_* checkout override or unconfigured tools root).
	ErrKitUpdateDisabled = errors.New("localmodels kit updater is disabled")
	// ErrKitNoRollbackTarget indicates there is no verified previous kit to restore.
	ErrKitNoRollbackTarget = errors.New("no previous localmodels kit available for rollback")

	npmDevSemverPattern = regexp.MustCompile(`^(\d+\.\d+\.\d+)-dev\.(\d+)$`)
	npmPreSemverPattern = regexp.MustCompile(`^(\d+\.\d+\.\d+)-(a|b|rc)\.(\d+)$`)
	chinaMirrorDomains  = []string{"npmmirror.com", "aliyun.com", "goproxy.cn"}
)

// KitUpdateState names the observable lifecycle state of KitUpdater.
type KitUpdateState string

const (
	// KitUpdateStateIdle indicates no check or update has completed yet.
	KitUpdateStateIdle KitUpdateState = "idle"
	// KitUpdateStateChecking indicates a metadata-only channel check is running.
	KitUpdateStateChecking KitUpdateState = "checking"
	// KitUpdateStateUpToDate indicates the installed kit is at or ahead of the feed.
	KitUpdateStateUpToDate KitUpdateState = "up_to_date"
	// KitUpdateStateAvailable indicates a verified compatible update is ready to apply.
	KitUpdateStateAvailable KitUpdateState = "available"
	// KitUpdateStateIncompatible indicates a signed newer release requires a newer Linger or Daemon.
	KitUpdateStateIncompatible KitUpdateState = "incompatible"
	// KitUpdateStateDownloading indicates the kit tarball is downloading.
	KitUpdateStateDownloading KitUpdateState = "downloading"
	// KitUpdateStateVerifying indicates archive extraction, integrity checks, and smoke tests are running.
	KitUpdateStateVerifying KitUpdateState = "verifying"
	// KitUpdateStateWaitingForJobs indicates activation is waiting for active CLI download/load jobs to drain.
	KitUpdateStateWaitingForJobs KitUpdateState = "waiting_for_jobs"
	// KitUpdateStateActivating indicates active.json, computer.json, ToolHandle, and live verification are running.
	KitUpdateStateActivating KitUpdateState = "activating"
	// KitUpdateStateRolledBack indicates activation failed or was manually reverted to the prior working kit.
	KitUpdateStateRolledBack KitUpdateState = "rolled_back"
	// KitUpdateStateFailed indicates the last check or update attempt failed without mutating live state.
	KitUpdateStateFailed KitUpdateState = "failed"
	// KitUpdateStateDisabled indicates kit updates are disabled (for example dev checkout override).
	KitUpdateStateDisabled KitUpdateState = "disabled"
)

// KitUpdateStatus is the observable JSON snapshot reported by KitUpdater.
type KitUpdateStatus struct {
	State              KitUpdateState      `json:"state"`
	Channel            string              `json:"channel,omitempty"`
	CurrentVersion     string              `json:"current_version,omitempty"`
	CurrentOrigin      KitOrigin           `json:"current_origin,omitempty"`
	CurrentEngines     map[string]string   `json:"current_engines,omitempty"`
	AvailableVersion   string              `json:"available_version,omitempty"`
	AvailableEngines   map[string]string   `json:"available_engines,omitempty"`
	ReleaseNotes       map[string][]string `json:"release_notes,omitempty"`
	DownloadBytes      int64               `json:"download_bytes,omitempty"`
	DownloadedBytes    int64               `json:"downloaded_bytes,omitempty"`
	SpeedBps           int64               `json:"speed_bps,omitempty"`
	CheckedAt          string              `json:"checked_at,omitempty"`
	IncompatibleReason string              `json:"incompatible_reason,omitempty"`
	MinLingerVersion   string              `json:"min_linger_version,omitempty"`
	ErrorCode          string              `json:"error_code,omitempty"`
	ErrorMessage       string              `json:"error_message,omitempty"`
	RolledBackFrom     string              `json:"rolled_back_from,omitempty"`
	RolledBackTo       string              `json:"rolled_back_to,omitempty"`
	LastAppliedAt      string              `json:"last_applied_at,omitempty"`
	AutoCheckEnabled   bool                `json:"auto_check_enabled"`
}

func cloneKitUpdateStatus(src KitUpdateStatus) KitUpdateStatus {
	out := src
	if src.CurrentEngines != nil {
		out.CurrentEngines = maps.Clone(src.CurrentEngines)
	}
	if src.AvailableEngines != nil {
		out.AvailableEngines = maps.Clone(src.AvailableEngines)
	}
	if src.ReleaseNotes != nil {
		notes := make(map[string][]string, len(src.ReleaseNotes))
		for lang, items := range src.ReleaseNotes {
			notes[lang] = slices.Clone(items)
		}
		out.ReleaseNotes = notes
	}
	return out
}

// KitCheckOptions customizes a single metadata-only update check.
type KitCheckOptions struct {
	Channel    string
	FeedURL    string
	ForceRetry bool
}

// KitApplyOptions customizes an update apply operation.
type KitApplyOptions struct {
	Channel    string
	FeedURL    string
	ForceRetry bool
}

// KitUpdaterOptions configures a KitUpdater instance.
type KitUpdaterOptions struct {
	ToolHandle              *ToolHandle
	BundledTool             *Tool
	BundledVersion          string
	ToolsRoot               string
	StateDirectory          string
	BaseDirectory           string
	ComputerID              string
	LingerVersion           string
	DaemonVersion           string
	Target                  string
	Environment             map[string]string
	Library                 *Library
	Speech                  *SpeechLibrary
	Tts                     *TtsLibrary
	UpdateComputerConfig    func(pythonPath, moduleDir string) error
	PublicKeys              map[string]ed25519.PublicKey
	MinimumRuntimeBaselines map[string]string
	MaxCatalogModelsCap     int
	FeedBaseURL             string
	NpmRegistries           []string
	DisableNpmFallback      bool
	HTTPClient              *http.Client
	DisableAutoCheck        bool
	InitialDelay            time.Duration
	InitialJitter           time.Duration
	PollInterval            time.Duration
	CheckTimeout            time.Duration
	DownloadTimeout         time.Duration
	SmokeTimeout            time.Duration
	MigrateTimeout          time.Duration
	LiveVerifyTimeout       time.Duration
	JobWaitTimeout          time.Duration
	JobPollInterval         time.Duration
	ProgressInterval        time.Duration
	Now                     func() time.Time
	Logger                  *slog.Logger
}

type verifiedKitCandidate struct {
	manifestRaw []byte
	signature   string
	manifest    KitManifestV2
	target      string
	kit         KitManifestTarget
	checkedAt   time.Time
	feedURL     string
	channelReq  string
}

type kitUpdaterError struct {
	code       string
	message    string
	statusCode int
	err        error
}

func isTrackNotPublishedError(err error) bool {
	var ke *kitUpdaterError
	return errors.As(err, &ke) && (ke.statusCode == http.StatusNotFound || ke.statusCode == http.StatusForbidden)
}

func (e *kitUpdaterError) Error() string {
	if e == nil {
		return ""
	}
	if e.message != "" {
		return e.code + ": " + e.message
	}
	if e.err != nil {
		return e.code + ": " + e.err.Error()
	}
	return e.code
}

func (e *kitUpdaterError) Unwrap() error {
	if e == nil {
		return nil
	}
	return e.err
}

// KitUpdater manages signed localmodels kit discovery, verification, mirror
// downloading, owner-writable 0700/0600 unpacking, isolated smoke testing,
// job-quiesced zero-restart ToolHandle hot-swapping, kit migrate, and automatic
// rollback.
type KitUpdater struct {
	toolHandle              *ToolHandle
	bundledTool             *Tool
	bundledKitDir           string
	bundledVersion          string
	toolsRoot               string
	stateDir                string
	baseDir                 string
	computerID              string
	lingerVersion           string
	daemonVersion           string
	target                  string
	environment             map[string]string
	library                 *Library
	speech                  *SpeechLibrary
	tts                     *TtsLibrary
	updateComputerConfig    func(pythonPath, moduleDir string) error
	publicKeys              map[string]ed25519.PublicKey
	minimumRuntimeBaselines map[string]string
	maxCatalogModelsCap     int
	feedBaseURL             string
	npmRegistries           []string
	disableNpmFallback      bool
	httpClient              *http.Client
	customHTTPClient        bool
	autoCheckEnabled        bool
	disabled                bool
	initialDelay            time.Duration
	initialJitter           time.Duration
	pollInterval            time.Duration
	checkTimeout            time.Duration
	downloadTimeout         time.Duration
	smokeTimeout            time.Duration
	migrateTimeout          time.Duration
	liveVerifyTimeout       time.Duration
	jobWaitTimeout          time.Duration
	jobPollInterval         time.Duration
	progressInterval        time.Duration
	now                     func() time.Time
	logger                  *slog.Logger

	ctx  context.Context
	stop context.CancelFunc
	wg   sync.WaitGroup

	notifyMu sync.Mutex

	prefetch kitPrefetchState

	mu        sync.Mutex
	closed    bool
	started   bool
	opBusy    bool
	status    KitUpdateStatus
	candidate *verifiedKitCandidate
	observers []func(KitUpdateStatus)
}

// NewKitUpdater constructs a KitUpdater for the given ToolHandle and toolsRoot.
func NewKitUpdater(opts KitUpdaterOptions) *KitUpdater {
	nowFn := opts.Now
	if nowFn == nil {
		nowFn = time.Now
	}
	logger := opts.Logger
	if logger == nil {
		logger = slog.Default()
	}
	handle := opts.ToolHandle
	if handle == nil {
		handle = NewToolHandle(opts.BundledTool)
	}
	bundledTool := cloneTool(opts.BundledTool)
	curTool := handle.Current()

	toolsRoot := strings.TrimSpace(opts.ToolsRoot)
	if toolsRoot == "" {
		toolsRoot = KitToolsRoot(curTool)
	}
	if toolsRoot == "" {
		toolsRoot = KitToolsRoot(bundledTool)
	}
	if toolsRoot != "" {
		toolsRoot = filepath.Clean(toolsRoot)
		if resolved := resolveBundledBaseline(toolsRoot, bundledTool); resolved != nil {
			bundledTool = resolved
		}
	}

	_, bundledKitDir, _ := KitDirFromTool(bundledTool)
	stateDir := strings.TrimSpace(opts.StateDirectory)
	if stateDir == "" && curTool != nil {
		stateDir = strings.TrimSpace(curTool.StateDirectory)
	}
	baseDir := strings.TrimSpace(opts.BaseDirectory)
	if baseDir == "" && curTool != nil {
		baseDir = strings.TrimSpace(curTool.BaseDirectory)
	}
	target := strings.TrimSpace(opts.Target)
	if target == "" {
		target = CurrentKitTarget()
	}
	feedBase := strings.TrimSpace(opts.FeedBaseURL)
	if feedBase == "" {
		feedBase = DefaultKitFeedBaseURL
	}
	envCopy := maps.Clone(opts.Environment)
	if envCopy == nil {
		envCopy = make(map[string]string)
	}

	var client *http.Client
	customClient := opts.HTTPClient != nil
	if customClient {
		client = wrapHardenedKitHTTPClient(opts.HTTPClient)
	} else {
		client = newKitHTTPClient(envCopy)
	}

	initialDelay := opts.InitialDelay
	switch {
	case initialDelay < 0:
		initialDelay = 0
	case initialDelay == 0:
		initialDelay = defaultKitInitialPollDelay
	}
	initialJitter := opts.InitialJitter
	switch {
	case initialJitter < 0:
		initialJitter = 0
	case initialJitter == 0:
		initialJitter = defaultKitInitialPollJitter
	}
	pollInterval := opts.PollInterval
	if pollInterval <= 0 {
		pollInterval = defaultKitPollInterval
	}
	checkTimeout := opts.CheckTimeout
	if checkTimeout <= 0 {
		checkTimeout = defaultKitCheckTimeout
	}
	downloadTimeout := opts.DownloadTimeout
	if downloadTimeout <= 0 {
		downloadTimeout = defaultKitDownloadTimeout
	}
	smokeTimeout := opts.SmokeTimeout
	if smokeTimeout <= 0 {
		smokeTimeout = defaultKitSmokeTimeout
	}
	migrateTimeout := opts.MigrateTimeout
	if migrateTimeout <= 0 {
		migrateTimeout = defaultKitMigrateTime
	}
	liveVerifyTimeout := opts.LiveVerifyTimeout
	if liveVerifyTimeout <= 0 {
		liveVerifyTimeout = defaultKitLiveVerifyTimeout
	}
	jobWaitTimeout := opts.JobWaitTimeout
	if jobWaitTimeout <= 0 {
		jobWaitTimeout = defaultKitJobWaitTimeout
	}
	jobPollInterval := opts.JobPollInterval
	if jobPollInterval <= 0 {
		jobPollInterval = defaultKitJobPollInterval
	}
	progressInterval := opts.ProgressInterval
	if progressInterval <= 0 {
		progressInterval = defaultKitProgressInterval
	}

	origin := handle.ActiveOrigin()
	devMode := origin == KitOriginDev || IsDevLocalModelsEnvironment(envCopy)
	disabled := devMode || toolsRoot == ""

	bundledVersion := strings.TrimSpace(opts.BundledVersion)
	if bundledVersion == "" && bundledTool != nil {
		bundledVersion = bundledTool.VersionFromDisk()
	}

	ctx, stop := context.WithCancel(context.Background())
	u := &KitUpdater{
		toolHandle:              handle,
		bundledTool:             bundledTool,
		bundledKitDir:           bundledKitDir,
		bundledVersion:          bundledVersion,
		toolsRoot:               toolsRoot,
		stateDir:                stateDir,
		baseDir:                 baseDir,
		computerID:              strings.TrimSpace(opts.ComputerID),
		lingerVersion:           strings.TrimSpace(opts.LingerVersion),
		daemonVersion:           strings.TrimSpace(opts.DaemonVersion),
		target:                  target,
		environment:             envCopy,
		library:                 opts.Library,
		speech:                  opts.Speech,
		tts:                     opts.Tts,
		updateComputerConfig:    opts.UpdateComputerConfig,
		publicKeys:              opts.PublicKeys,
		minimumRuntimeBaselines: opts.MinimumRuntimeBaselines,
		maxCatalogModelsCap:     opts.MaxCatalogModelsCap,
		feedBaseURL:             feedBase,
		npmRegistries:           slices.Clone(opts.NpmRegistries),
		disableNpmFallback:      opts.DisableNpmFallback,
		httpClient:              client,
		customHTTPClient:        customClient,
		autoCheckEnabled:        !opts.DisableAutoCheck && !disabled,
		disabled:                disabled,
		initialDelay:            initialDelay,
		initialJitter:           initialJitter,
		pollInterval:            pollInterval,
		checkTimeout:            checkTimeout,
		downloadTimeout:         downloadTimeout,
		smokeTimeout:            smokeTimeout,
		migrateTimeout:          migrateTimeout,
		liveVerifyTimeout:       liveVerifyTimeout,
		jobWaitTimeout:          jobWaitTimeout,
		jobPollInterval:         jobPollInterval,
		progressInterval:        progressInterval,
		now:                     nowFn,
		logger:                  logger,
		ctx:                     ctx,
		stop:                    stop,
	}

	initialState := KitUpdateStateIdle
	if disabled {
		initialState = KitUpdateStateDisabled
	}
	curVer, curOrig, _, _ := u.inspectCurrentKit()
	curEngines := u.inspectCurrentEngines()
	if devMode {
		curOrig = KitOriginDev
	}
	u.status = KitUpdateStatus{
		State:            initialState,
		CurrentVersion:   curVer,
		CurrentOrigin:    curOrig,
		CurrentEngines:   curEngines,
		AutoCheckEnabled: u.autoCheckEnabled,
	}
	return u
}

// OnStatus registers a status observer called whenever KitUpdater transitions
// state or publishes download progress. Observers run outside internal locks
// and in strict publication order.
func (u *KitUpdater) OnStatus(fn func(KitUpdateStatus)) {
	if u == nil || fn == nil {
		return
	}
	u.mu.Lock()
	u.observers = append(u.observers, fn)
	u.mu.Unlock()
}

// Status returns a defensive copy of the current observable status snapshot.
func (u *KitUpdater) Status() KitUpdateStatus {
	if u == nil {
		return KitUpdateStatus{State: KitUpdateStateDisabled}
	}
	curVer, curOrig, _, _ := u.inspectCurrentKit()
	curEngines := u.inspectCurrentEngines()
	u.mu.Lock()
	snap := cloneKitUpdateStatus(u.status)
	if curVer != "" {
		snap.CurrentVersion = curVer
	}
	if curOrig != "" {
		snap.CurrentOrigin = curOrig
	}
	if len(curEngines) > 0 {
		snap.CurrentEngines = curEngines
	}
	u.mu.Unlock()
	return snap
}

// Start begins silent background metadata-only polling. It never downloads or
// applies updates automatically. Calling Start more than once is a no-op.
func (u *KitUpdater) Start(ctx context.Context) {
	if u == nil || u.disabled || !u.autoCheckEnabled {
		return
	}
	u.mu.Lock()
	if u.started || u.closed {
		u.mu.Unlock()
		return
	}
	u.started = true
	u.wg.Add(1)
	u.mu.Unlock()

	go func() {
		defer u.wg.Done()
		u.runPollLoop(ctx)
	}()
}

// Close stops background polling, cancels any in-flight check, apply, or
// rollback operation, and waits for all updater work to exit.
func (u *KitUpdater) Close() {
	if u == nil {
		return
	}
	u.mu.Lock()
	u.closed = true
	u.mu.Unlock()
	u.stop()
	u.wg.Wait()
	if !u.customHTTPClient && u.httpClient != nil {
		u.httpClient.CloseIdleConnections()
	}
}

func (u *KitUpdater) runPollLoop(parentCtx context.Context) {
	loopCtx, cancel := context.WithCancel(u.ctx)
	defer cancel()
	stopWatch := context.AfterFunc(parentCtx, cancel)
	defer stopWatch()

	wait := u.initialDelay + randomDurationUpTo(u.initialJitter)
	if wait > 0 {
		timer := time.NewTimer(wait)
		select {
		case <-loopCtx.Done():
			timer.Stop()
			return
		case <-timer.C:
		}
	}
	u.backgroundCheckOnce(loopCtx)

	ticker := time.NewTicker(u.pollInterval)
	defer ticker.Stop()
	for {
		select {
		case <-loopCtx.Done():
			return
		case <-ticker.C:
			u.backgroundCheckOnce(loopCtx)
		}
	}
}

func (u *KitUpdater) backgroundCheckOnce(ctx context.Context) {
	if _, err := u.Check(ctx, KitCheckOptions{}); err != nil && !errors.Is(err, ErrKitUpdateInProgress) && !errors.Is(err, context.Canceled) {
		u.logger.Debug("localmodels.kit_update.background_check_failed", "error", err)
	}
}

func randomDurationUpTo(maxJitter time.Duration) time.Duration {
	if maxJitter <= 0 {
		return 0
	}
	var buf [8]byte
	if _, err := rand.Read(buf[:]); err != nil {
		return 0
	}
	val := binary.BigEndian.Uint64(buf[:])
	return time.Duration(val % uint64(maxJitter))
}

// Dismiss clears settled failure, rollback, incompatibility, or availability
// notices back to idle without disturbing an in-progress check or apply.
func (u *KitUpdater) Dismiss() KitUpdateStatus {
	if u == nil {
		return KitUpdateStatus{State: KitUpdateStateDisabled}
	}
	if err := u.acquireOp(); err != nil {
		return u.Status()
	}
	defer u.releaseOp()

	u.mu.Lock()
	switch u.status.State {
	case KitUpdateStateRolledBack, KitUpdateStateFailed, KitUpdateStateIncompatible, KitUpdateStateAvailable:
		u.status.State = KitUpdateStateIdle
		u.status.AvailableVersion = ""
		u.status.AvailableEngines = nil
		u.status.ReleaseNotes = nil
		u.status.DownloadBytes = 0
		u.status.DownloadedBytes = 0
		u.status.SpeedBps = 0
		u.status.IncompatibleReason = ""
		u.status.MinLingerVersion = ""
		u.status.ErrorCode = ""
		u.status.ErrorMessage = ""
		u.status.RolledBackFrom = ""
		u.status.RolledBackTo = ""
		u.candidate = nil
		snap := cloneKitUpdateStatus(u.status)
		u.mu.Unlock()
		u.notify(snap)
		return snap
	default:
		snap := cloneKitUpdateStatus(u.status)
		u.mu.Unlock()
		return snap
	}
}

// Check performs a metadata-only signed manifest check without downloading or
// modifying any kit files.
func (u *KitUpdater) Check(ctx context.Context, opts KitCheckOptions) (KitUpdateStatus, error) {
	if u == nil {
		return KitUpdateStatus{State: KitUpdateStateDisabled}, ErrKitUpdateDisabled
	}
	if err := u.acquireOp(); err != nil {
		return u.Status(), err
	}
	defer u.releaseOp()
	opCtx, cancelOp := u.bindOperationContext(ctx)
	defer cancelOp()
	return u.checkLocked(opCtx, opts)
}

func (u *KitUpdater) checkLocked(ctx context.Context, opts KitCheckOptions) (status KitUpdateStatus, retErr error) {
	defer func() {
		u.logger.Info("localmodels.kit_update.check_completed",
			"state", string(status.State),
			"current_version", status.CurrentVersion,
			"current_origin", string(status.CurrentOrigin),
			"available_version", status.AvailableVersion,
			"channel", status.Channel,
			"error_code", status.ErrorCode,
		)
	}()
	curVer, curOrig, activeSeq, activeChan := u.inspectCurrentKit()
	curEngines := u.inspectCurrentEngines()
	baselineVer := u.effectiveBaselineVersion(curVer)

	u.updateStatus(func(s *KitUpdateStatus) {
		s.State = KitUpdateStateChecking
		s.CurrentVersion = curVer
		s.CurrentOrigin = curOrig
		if len(curEngines) > 0 {
			s.CurrentEngines = maps.Clone(curEngines)
		}
		s.ErrorCode = ""
		s.ErrorMessage = ""
		s.DownloadBytes = 0
		s.DownloadedBytes = 0
		s.SpeedBps = 0
	})

	feedURL := strings.TrimSpace(opts.FeedURL)
	if feedURL == "" {
		feedURL = u.feedBaseURL
	}
	if err := u.validateFetchURL(feedURL); err != nil {
		return u.failStatus("invalid_feed_url", err.Error(), curVer, curOrig), err
	}

	requestedChannel := strings.TrimSpace(opts.Channel)
	channels, err := resolveCheckChannels(requestedChannel, baselineVer)
	if err != nil {
		return u.failStatus("invalid_channel", err.Error(), curVer, curOrig), err
	}

	isDirectManifest := strings.HasSuffix(feedURL, "/manifest.json")
	if isDirectManifest && len(channels) > 1 {
		// A direct manifest.json URL carries a single signed manifest document.
		channels = channels[:1]
	}

	verifyOpts := u.verifyManifestOptions()
	checkedAt := u.now().UTC()
	checkedAtStr := checkedAt.Format(time.RFC3339)

	var (
		bestCandidate    *verifiedKitCandidate
		bestIncompat     *incompatibleCandidate
		sawValidResponse bool
		firstErr         error
		firstErrCode     string
	)

	evalCtx := kitManifestEvalContext{
		verifyOpts:       verifyOpts,
		feedURL:          feedURL,
		isDirectManifest: isDirectManifest,
		requestedChannel: requestedChannel,
		baselineVer:      baselineVer,
		curVer:           curVer,
		activeSeq:        activeSeq,
		activeChan:       activeChan,
		checkedAt:        checkedAt,
		forceRetry:       opts.ForceRetry,
	}

	evalFetched := func(ch string, rawManifest []byte, sig string, fromPrimaryFeed bool) kitEvalOutcome {
		res := u.evaluateFetchedManifest(evalCtx, ch, rawManifest, sig, fromPrimaryFeed)
		if res.sawValidResponse {
			sawValidResponse = true
		}
		if res.err != nil && firstErr == nil {
			firstErr = res.err
			firstErrCode = res.errCode
		}
		if res.incompatible != nil {
			if bestIncompat == nil || compareKitVersionGT(res.incompatible.version, bestIncompat.version) {
				bestIncompat = res.incompatible
			}
		}
		if res.candidate != nil {
			if bestCandidate == nil || candidateBetter(res.candidate, bestCandidate) {
				bestCandidate = res.candidate
			}
		}
		return res.outcome
	}

	trimmedFeed := strings.TrimRight(feedURL, "/")
	for _, ch := range channels {
		if isDirectManifest {
			rawManifest, sig, fetchErr := u.fetchManifestPair(ctx, feedURL, feedURL+".sig")
			if fetchErr != nil {
				if firstErr == nil {
					firstErr = fetchErr
					firstErrCode = errorCodeFor(fetchErr, "fetch_failed")
				}
				continue
			}
			evalFetched(ch, rawManifest, sig, false)
			continue
		}

		// Evaluate contract-major split-track feed (channels/v4/<ch>) first.
		// Fall back to the root feed (channels/<ch>) only when v4 is unpublished
		// (HTTP 404/403) or ineligible for non-kill-switch reasons (partial
		// rollout exclusion or higher version floor). An explicit kill-switch
		// (rollout.percent == 0) or a locally rejected version in rejected.json
		// stops immediately without falling back to the root track or npm. Skip
		// probing the same CDN host twice on non-404/403 transport/timeout/5xx
		// errors so npm fallback runs within the check timeout budget.
		v4URL := fmt.Sprintf("%s/channels/v%d/%s/manifest.json", trimmedFeed, SupportedKitCLIContractMajorV4, ch)
		rootURL := fmt.Sprintf("%s/channels/%s/manifest.json", trimmedFeed, ch)

		var (
			primaryErr         error
			skipRootCDNProbe   bool
			v4PrimaryReachable bool
		)
		v4Raw, v4Sig, v4Err := u.fetchManifestPair(ctx, v4URL, v4URL+".sig")
		if v4Err == nil {
			v4PrimaryReachable = true
			switch evalFetched(ch, v4Raw, v4Sig, true) {
			case kitEvalEligible, kitEvalAlreadyAtOrAbove, kitEvalRolloutKillSwitch, kitEvalRejected:
				continue
			}
		} else if !isTrackNotPublishedError(v4Err) {
			primaryErr = v4Err
			skipRootCDNProbe = true
		}

		if !skipRootCDNProbe {
			rootRaw, rootSig, rootErr := u.fetchManifestPair(ctx, rootURL, rootURL+".sig")
			if rootErr == nil {
				evalFetched(ch, rootRaw, rootSig, true)
				continue
			}
			if v4PrimaryReachable && isTrackNotPublishedError(rootErr) {
				continue
			}
			primaryErr = rootErr
		}

		if primaryErr == nil {
			primaryErr = v4Err
		}
		if u.disableNpmFallback {
			if firstErr == nil && primaryErr != nil {
				firstErr = primaryErr
				firstErrCode = errorCodeFor(primaryErr, "fetch_failed")
			}
			continue
		}

		u.logger.Info("localmodels.kit_update.channel_feed_fallback_npm",
			"channel", ch,
			"error", primaryErr,
		)
		fbRaw, fbSig, fallbackErr := u.fetchManifestViaNpmFallback(ctx, feedURL, ch, curVer)
		if fallbackErr != nil {
			if firstErr == nil {
				combined := fmt.Errorf("channel feed failed (%w); npm fallback failed: %w", primaryErr, fallbackErr)
				firstErr = combined
				firstErrCode = errorCodeFor(combined, "fetch_failed")
			}
			continue
		}
		evalFetched(ch, fbRaw, fbSig, false)
	}

	if bestCandidate != nil {
		engines := extractTargetEngines(bestCandidate.manifest.Engines, bestCandidate.target)
		notes := cloneReleaseNotes(bestCandidate.manifest.ReleaseNotes)
		u.mu.Lock()
		u.candidate = bestCandidate
		u.mu.Unlock()
		downloadBytes := bestCandidate.kit.Bytes
		if bestCandidate.kit.PythonRuntime != nil {
			if _, _, rtErr := verifyRuntimeDirectory(u.toolsRoot, bestCandidate.target, manifestRuntimeToToolRuntime(*bestCandidate.kit.PythonRuntime)); rtErr != nil {
				downloadBytes += bestCandidate.kit.PythonRuntime.Bytes
			}
		}
		snap := u.updateStatus(func(s *KitUpdateStatus) {
			s.State = KitUpdateStateAvailable
			s.Channel = bestCandidate.manifest.Channel
			s.CurrentVersion = curVer
			s.CurrentOrigin = curOrig
			s.AvailableVersion = bestCandidate.manifest.Version
			s.AvailableEngines = engines
			s.ReleaseNotes = notes
			s.DownloadBytes = downloadBytes
			s.DownloadedBytes = 0
			s.SpeedBps = 0
			s.CheckedAt = checkedAtStr
			s.IncompatibleReason = ""
			s.MinLingerVersion = ""
			s.ErrorCode = ""
			s.ErrorMessage = ""
		})
		return snap, nil
	}

	u.mu.Lock()
	u.candidate = nil
	u.mu.Unlock()

	if bestIncompat != nil {
		snap := u.updateStatus(func(s *KitUpdateStatus) {
			s.State = KitUpdateStateIncompatible
			s.Channel = bestIncompat.channel
			s.CurrentVersion = curVer
			s.CurrentOrigin = curOrig
			s.AvailableVersion = bestIncompat.version
			s.AvailableEngines = nil
			s.ReleaseNotes = nil
			s.DownloadBytes = 0
			s.DownloadedBytes = 0
			s.SpeedBps = 0
			s.CheckedAt = checkedAtStr
			s.IncompatibleReason = bestIncompat.reason
			s.MinLingerVersion = bestIncompat.minLingerVersion
			s.ErrorCode = ""
			s.ErrorMessage = bestIncompat.message
		})
		return snap, nil
	}

	if !sawValidResponse && firstErr != nil {
		snap := u.updateStatus(func(s *KitUpdateStatus) {
			s.State = KitUpdateStateFailed
			s.CurrentVersion = curVer
			s.CurrentOrigin = curOrig
			s.CheckedAt = checkedAtStr
			s.ErrorCode = firstErrCode
			s.ErrorMessage = firstErr.Error()
		})
		return snap, firstErr
	}

	snap := u.updateStatus(func(s *KitUpdateStatus) {
		s.State = KitUpdateStateUpToDate
		if requestedChannel != "" {
			s.Channel = requestedChannel
		} else if activeChan != "" {
			s.Channel = activeChan
		}
		s.CurrentVersion = curVer
		s.CurrentOrigin = curOrig
		s.AvailableVersion = ""
		s.AvailableEngines = nil
		s.ReleaseNotes = nil
		s.DownloadBytes = 0
		s.DownloadedBytes = 0
		s.SpeedBps = 0
		s.CheckedAt = checkedAtStr
		s.IncompatibleReason = ""
		s.MinLingerVersion = ""
		s.ErrorCode = ""
		s.ErrorMessage = ""
	})
	return snap, nil
}

type incompatibleCandidate struct {
	channel          string
	version          string
	reason           string
	minLingerVersion string
	message          string
}

func compareKitVersionGT(a, b string) bool {
	cmp, err := CompareKitVersion(a, b)
	return err == nil && cmp > 0
}

func candidateBetter(a, b *verifiedKitCandidate) bool {
	cmp, err := CompareKitVersion(a.manifest.Version, b.manifest.Version)
	if err == nil && cmp != 0 {
		return cmp > 0
	}
	if a.manifest.Sequence != b.manifest.Sequence {
		return a.manifest.Sequence > b.manifest.Sequence
	}
	return a.manifest.Channel == KitChannelStable && b.manifest.Channel != KitChannelStable
}

func resolveCheckChannels(requested, baselineVersion string) ([]string, error) {
	if requested == "" {
		return AllowedChannelsForBaseline(baselineVersion), nil
	}
	if requested != KitChannelStable && requested != KitChannelNext {
		return nil, fmt.Errorf("unsupported channel %q (expected stable or next)", requested)
	}
	if baselineVersion != "" && !IsPrereleaseVersion(baselineVersion) && requested != KitChannelStable {
		return nil, fmt.Errorf("channel %q is not allowed for stable baseline %s", requested, baselineVersion)
	}
	return []string{requested}, nil
}

// Apply downloads, verifies, smoke-tests, and activates the available signed
// localmodels kit in-place without restarting the Daemon. If no recent verified
// candidate is cached, Apply runs a check first.
func (u *KitUpdater) Apply(ctx context.Context, opts KitApplyOptions) (KitUpdateStatus, error) {
	if u == nil {
		return KitUpdateStatus{State: KitUpdateStateDisabled}, ErrKitUpdateDisabled
	}
	if err := u.acquireOp(); err != nil {
		return u.Status(), err
	}
	defer u.releaseOp()
	opCtx, cancelOp := u.bindOperationContext(ctx)
	defer cancelOp()

	explicitFeedURL := strings.TrimSpace(opts.FeedURL)
	feedURL := explicitFeedURL
	if feedURL == "" {
		feedURL = u.feedBaseURL
	}
	requestedChannel := strings.TrimSpace(opts.Channel)

	u.mu.Lock()
	cand := u.candidate
	u.mu.Unlock()

	needsCheck := cand == nil ||
		opts.ForceRetry ||
		(explicitFeedURL != "" && cand.feedURL != explicitFeedURL) ||
		(requestedChannel != "" && cand.manifest.Channel != requestedChannel) ||
		u.now().Sub(cand.checkedAt) > kitCandidateMaxAge

	if needsCheck {
		status, err := u.checkLocked(opCtx, KitCheckOptions{
			Channel:    requestedChannel,
			FeedURL:    feedURL,
			ForceRetry: opts.ForceRetry,
		})
		if err != nil {
			return status, err
		}
		if status.State == KitUpdateStateUpToDate {
			return status, nil
		}
		if status.State != KitUpdateStateAvailable {
			return status, fmt.Errorf("cannot apply kit update in state %s", status.State)
		}
		u.mu.Lock()
		cand = u.candidate
		u.mu.Unlock()
		if cand == nil {
			return u.Status(), errors.New("no verified update candidate available")
		}
	}

	curVer, curOrig, _, _ := u.inspectCurrentKit()

	// Stage, download (if needed), unpack, verify integrity, and run smoke checks.
	staged, err := u.stageAndVerifyCandidate(opCtx, cand, curVer, curOrig)
	if err != nil {
		code := errorCodeFor(err, "stage_failed")
		return u.failStatus(code, err.Error(), curVer, curOrig), err
	}

	// Wait for active localmodels CLI jobs (download/load/unload) to finish,
	// without disturbing active LLM inference or Agent chat sessions.
	return u.activateStagedKit(opCtx, cand, staged, opts.ForceRetry)
}

func (u *KitUpdater) stageAndVerifyCandidate(
	ctx context.Context,
	cand *verifiedKitCandidate,
	curVer string,
	curOrig KitOrigin,
) (unpackedKitResult, error) {
	unlock, err := u.acquireKitUpdateLock(ctx)
	if err != nil {
		return unpackedKitResult{}, &kitUpdaterError{code: "lock_failed", message: err.Error(), err: err}
	}
	defer unlock()

	// Fast path: reuse an already-unpacked kit directory if it passes full verification.
	if existing, verifyErr := verifyExistingKitDir(ctx, u.toolsRoot, cand.target, cand.kit); verifyErr == nil {
		u.updateStatus(func(s *KitUpdateStatus) {
			s.State = KitUpdateStateVerifying
			s.CurrentVersion = curVer
			s.CurrentOrigin = curOrig
			s.AvailableVersion = cand.manifest.Version
			s.DownloadBytes = cand.kit.Bytes
			s.DownloadedBytes = cand.kit.Bytes
			s.SpeedBps = 0
		})
		if smokeErr := RunKitSmokeTests(ctx, existing.Python, existing.ModuleDirectory, KitSmokeOptions{
			Environment: u.environment,
			StepTimeout: u.smokeTimeout,
		}); smokeErr != nil {
			return unpackedKitResult{}, &kitUpdaterError{code: "smoke_test_failed", message: smokeErr.Error(), err: smokeErr}
		}
		return existing, nil
	} else if ctx.Err() != nil {
		return unpackedKitResult{}, &kitUpdaterError{code: "canceled", message: ctx.Err().Error(), err: ctx.Err()}
	}

	stagingRoot := filepath.Join(u.toolsRoot, kitStagingDirName)
	if err := privatefs.EnsureDir(stagingRoot); err != nil {
		return unpackedKitResult{}, &kitUpdaterError{code: "staging_failed", message: err.Error(), err: err}
	}

	var (
		runtimeNeedsDownload  bool
		verifiedRuntimePython string
		totalBytes            = cand.kit.Bytes
	)
	if cand.kit.PythonRuntime != nil {
		if existingPython, rtErr := verifyExistingRuntimeDir(ctx, u.toolsRoot, cand.target, *cand.kit.PythonRuntime); rtErr == nil {
			verifiedRuntimePython = existingPython
		} else if ctx.Err() != nil {
			return unpackedKitResult{}, &kitUpdaterError{code: "canceled", message: ctx.Err().Error(), err: ctx.Err()}
		} else {
			runtimeNeedsDownload = true
			totalBytes += cand.kit.PythonRuntime.Bytes
		}
	}

	u.updateStatus(func(s *KitUpdateStatus) {
		s.State = KitUpdateStateDownloading
		s.CurrentVersion = curVer
		s.CurrentOrigin = curOrig
		s.AvailableVersion = cand.manifest.Version
		s.DownloadBytes = totalBytes
		s.DownloadedBytes = 0
		s.SpeedBps = 0
		s.ErrorCode = ""
		s.ErrorMessage = ""
	})

	var downloadedOffset int64
	if runtimeNeedsDownload && cand.kit.PythonRuntime != nil {
		rt := *cand.kit.PythonRuntime
		rtPartPath := filepath.Join(stagingRoot, rt.SHA256+".runtime.tgz.part")
		defer func() { _ = os.Remove(rtPartPath) }()

		rtURLs := make([]string, 0, 1+len(rt.Mirrors))
		rtURLs = append(rtURLs, rt.URL)
		rtURLs = append(rtURLs, rt.Mirrors...)
		if err := u.downloadVerifiedArchive(ctx, rtURLs, rt.Bytes, rt.SHA256, rtPartPath, 0, totalBytes); err != nil {
			return unpackedKitResult{}, err
		}
		unpackedRuntimePython, err := unpackAndVerifyRuntimeArchive(ctx, rtPartPath, u.toolsRoot, cand.target, rt)
		if err != nil {
			return unpackedKitResult{}, &kitUpdaterError{code: "unpack_verify_failed", message: err.Error(), err: err}
		}
		verifiedRuntimePython = unpackedRuntimePython
		downloadedOffset = rt.Bytes
	}

	partPath := filepath.Join(stagingRoot, cand.kit.SHA256+".tgz.part")
	defer func() { _ = os.Remove(partPath) }()

	if err := u.downloadKitArchive(ctx, cand.kit, partPath, downloadedOffset, totalBytes); err != nil {
		return unpackedKitResult{}, err
	}

	u.updateStatus(func(s *KitUpdateStatus) {
		s.State = KitUpdateStateVerifying
		s.DownloadBytes = totalBytes
		s.DownloadedBytes = totalBytes
		s.SpeedBps = 0
	})

	unpacked, err := unpackAndVerifyKitArchive(ctx, partPath, u.toolsRoot, cand.target, cand.kit, verifiedRuntimePython)
	if err != nil {
		return unpackedKitResult{}, &kitUpdaterError{code: "unpack_verify_failed", message: err.Error(), err: err}
	}

	if smokeErr := RunKitSmokeTests(ctx, unpacked.Python, unpacked.ModuleDirectory, KitSmokeOptions{
		Environment: u.environment,
		StepTimeout: u.smokeTimeout,
	}); smokeErr != nil {
		return unpackedKitResult{}, &kitUpdaterError{code: "smoke_test_failed", message: smokeErr.Error(), err: smokeErr}
	}
	return unpacked, nil
}

func (u *KitUpdater) activateStagedKit(
	ctx context.Context,
	cand *verifiedKitCandidate,
	staged unpackedKitResult,
	forceRetry bool,
) (KitUpdateStatus, error) {
	deadline := u.now().Add(u.jobWaitTimeout)
	for {
		if err := u.waitForActiveJobs(ctx, deadline); err != nil {
			curVer, curOrig, _, _ := u.inspectCurrentKit()
			return u.failStatus(errorCodeFor(err, "jobs_busy_timeout"), err.Error(), curVer, curOrig), err
		}

		if u.library != nil {
			u.library.lifecycleMu.Lock()
		}
		if u.library != nil && u.library.isStoppingOrClosed() {
			u.library.lifecycleMu.Unlock()
			err := errors.New("local models library is stopping")
			curVer, curOrig, _, _ := u.inspectCurrentKit()
			return u.failStatus("library_stopping", err.Error(), curVer, curOrig), err
		}
		if u.activeJobCount() > 0 {
			if u.library != nil {
				u.library.lifecycleMu.Unlock()
			}
			continue
		}

		status, err := u.commitActivationLocked(ctx, cand, staged, forceRetry)
		if u.library != nil {
			u.library.lifecycleMu.Unlock()
		}
		if err == nil {
			u.refreshVoiceLibrariesAsync()
		}
		return status, err
	}
}

func (u *KitUpdater) commitActivationLocked(
	ctx context.Context,
	cand *verifiedKitCandidate,
	staged unpackedKitResult,
	forceRetry bool,
) (KitUpdateStatus, error) {
	prevTool := u.toolHandle.Current()
	prevOrigin := u.toolHandle.ActiveOrigin()
	prevVersion, _, _, _ := u.inspectCurrentKit()
	_, prevKitDir, _ := KitDirFromTool(prevTool)

	u.updateStatus(func(s *KitUpdateStatus) {
		s.State = KitUpdateStateActivating
		s.CurrentVersion = prevVersion
		s.CurrentOrigin = prevOrigin
		s.AvailableVersion = cand.manifest.Version
	})

	unlock, lockErr := u.acquireKitUpdateLock(ctx)
	if lockErr != nil {
		return u.failStatus("lock_failed", lockErr.Error(), prevVersion, prevOrigin), lockErr
	}
	defer unlock()

	if u.library != nil && u.library.isStoppingOrClosed() {
		err := errors.New("local models library is stopping")
		return u.failStatus("library_stopping", err.Error(), prevVersion, prevOrigin), err
	}
	if err := ctx.Err(); err != nil {
		return u.failStatus("canceled", err.Error(), prevVersion, prevOrigin), err
	}

	var (
		prevAvailable  bool
		prevModelCount int
		stopGenBefore  uint64
	)
	if u.library != nil {
		if snap := u.library.Snapshot(); snap != nil {
			prevAvailable = snap.Available
			prevModelCount = len(snap.Models)
		}
		var stopping bool
		stopping, stopGenBefore = u.library.stopState()
		if stopping {
			err := errors.New("local models library is stopping")
			return u.failStatus("library_stopping", err.Error(), prevVersion, prevOrigin), err
		}
	}

	// Capture any existing verified active.json record for previous rollback snapshot.
	var (
		hadPriorActive    bool
		priorActiveRecord ActiveKitRecord
		prevSnapshot      *ActiveKitSnapshot
	)
	if existingActive, readErr := ReadVerifiedActiveKit(u.toolsRoot, u.verifyManifestOptions()); readErr == nil && existingActive != nil {
		hadPriorActive = true
		priorActiveRecord = existingActive.Record
		prevSnapshot = &ActiveKitSnapshot{
			ManifestRaw: existingActive.Record.ManifestRaw,
			Signature:   existingActive.Record.Signature,
			Target:      existingActive.Record.Target,
			KitDir:      existingActive.Record.KitDir,
			UpdatedAt:   existingActive.Record.UpdatedAt,
		}
	}

	// Persist the bundled baseline before the first bundled -> active swap
	// overwrites computer.json so restart, rollback, retirement, and GC retain it.
	if !hadPriorActive && prevOrigin == KitOriginBundled && prevTool != nil {
		if prevRoot, _, ok := KitDirFromTool(prevTool); ok && samePathOrResolvedParent(prevRoot, u.toolsRoot) {
			if err := WriteBundledKitRecord(u.toolsRoot, prevTool); err != nil {
				return u.failStatus("bundled_write_failed", err.Error(), prevVersion, prevOrigin), err
			}
		}
	}

	nowStr := u.now().UTC().Format(time.RFC3339)
	newRecord := ActiveKitRecord{
		Schema:      ActiveKitRecordSchema,
		ManifestRaw: string(cand.manifestRaw),
		Signature:   cand.signature,
		Target:      cand.target,
		KitDir:      staged.KitDir,
		UpdatedAt:   nowStr,
		Previous:    prevSnapshot,
	}
	if err := WriteActiveKitRecord(u.toolsRoot, newRecord); err != nil {
		return u.failStatus("active_write_failed", err.Error(), prevVersion, prevOrigin), err
	}

	if u.updateComputerConfig != nil {
		if err := u.updateComputerConfig(staged.Python, staged.ModuleDirectory); err != nil {
			u.restoreActiveRecordBestEffort(hadPriorActive, priorActiveRecord)
			return u.failStatus("config_update_failed", err.Error(), prevVersion, prevOrigin), err
		}
	}

	stateDir := u.stateDir
	baseDir := u.baseDir
	if prevTool != nil {
		if prevTool.StateDirectory != "" {
			stateDir = prevTool.StateDirectory
		}
		if prevTool.BaseDirectory != "" {
			baseDir = prevTool.BaseDirectory
		}
	}
	newTool := &Tool{
		Python:          staged.Python,
		ModuleDirectory: staged.ModuleDirectory,
		StateDirectory:  stateDir,
		BaseDirectory:   baseDir,
	}

	swapped := false
	activateSwappedTool := func() {
		if swapped {
			return
		}
		swapped = true
		// Atomically hot-swap ToolHandle without restarting Daemon or touching active LLM leases.
		u.toolHandle.SwapWithOrigin(newTool, KitOriginActive)
		newTool.ClearVersionCache()
		u.speech.ResetKitCaches()
		u.tts.ResetKitCaches()
	}

	rollbackActivation := func(failureCode string, failureErr error) (KitUpdateStatus, error) {
		var abortErr *liveVerifyAbortError
		aborted := errors.As(failureErr, &abortErr)

		u.logger.Warn("localmodels.kit_update.live_verify_failed_rolling_back",
			"version", cand.manifest.Version,
			"sha256", cand.kit.SHA256,
			"code", failureCode,
			"aborted", aborted,
			"error", failureErr,
		)
		if swapped {
			u.toolHandle.SwapWithOrigin(prevTool, prevOrigin)
			if prevTool != nil {
				prevTool.ClearVersionCache()
			}
			u.speech.ResetKitCaches()
			u.tts.ResetKitCaches()
		}
		u.restoreActiveRecordBestEffort(hadPriorActive, priorActiveRecord)
		if u.updateComputerConfig != nil && prevTool != nil {
			if cfgErr := u.updateComputerConfig(prevTool.Python, prevTool.ModuleDirectory); cfgErr != nil {
				u.logger.Warn("localmodels.kit_update.rollback_config_failed", "error", cfgErr)
			}
		}
		if !aborted {
			if rejErr := RecordRejectedKit(u.toolsRoot, RejectedKitEntry{
				Version:    cand.manifest.Version,
				SHA256:     cand.kit.SHA256,
				Reason:     failureErr.Error(),
				RejectedAt: u.now().UTC().Format(time.RFC3339),
			}); rejErr != nil {
				u.logger.Warn("localmodels.kit_update.record_rejected_failed", "error", rejErr)
			}
		}
		if u.library != nil && !u.library.isStoppingOrClosed() && u.ctx.Err() == nil {
			restoreCtx, restoreCancel := context.WithTimeout(context.Background(), u.liveVerifyTimeout)
			_ = u.library.Refresh(restoreCtx)
			restoreCancel()
		}
		u.mu.Lock()
		u.candidate = nil
		u.mu.Unlock()
		if aborted {
			snap := u.failStatus(abortErr.code, abortErr.Error(), prevVersion, prevOrigin)
			return snap, fmt.Errorf("kit activation aborted and restored to %s: %w", prevVersion, failureErr)
		}
		restoredEngines := u.inspectCurrentEngines()
		snap := u.updateStatus(func(s *KitUpdateStatus) {
			s.State = KitUpdateStateRolledBack
			s.CurrentVersion = prevVersion
			s.CurrentOrigin = prevOrigin
			s.CurrentEngines = restoredEngines
			s.AvailableVersion = ""
			s.AvailableEngines = nil
			s.ReleaseNotes = nil
			s.DownloadBytes = 0
			s.DownloadedBytes = 0
			s.SpeedBps = 0
			s.RolledBackFrom = cand.manifest.Version
			s.RolledBackTo = prevVersion
			s.ErrorCode = failureCode
			s.ErrorMessage = clip(failureErr.Error(), 1000)
		})
		return snap, fmt.Errorf("kit activation rolled back from %s to %s: %w", cand.manifest.Version, prevVersion, failureErr)
	}

	// Run `localmodels kit migrate --base-dir <real-base-dir> --json` against newTool
	// before exposing it on ToolHandle (never kills running processes).
	skipPrune := false
	if newTool.BaseDirectory != "" {
		migrateRes, migrateErr := runKitMigrate(ctx, newTool, u.environment, "", u.migrateTimeout)
		if u.library != nil {
			if stoppingAfter, stopGenAfter := u.library.stopState(); stoppingAfter || stopGenAfter != stopGenBefore {
				return rollbackActivation("library_stopping", &liveVerifyAbortError{
					code: "library_stopping",
					err:  errors.New("local models library is stopping"),
				})
			}
		}
		if ctxErr := ctx.Err(); ctxErr != nil {
			return rollbackActivation("canceled", &liveVerifyAbortError{code: "canceled", err: ctxErr})
		}
		if migrateErr != nil {
			u.logger.Warn("localmodels.kit_migrate.failed",
				"version", cand.manifest.Version,
				"error", migrateErr,
			)
			return rollbackActivation("kit_migrate_failed", migrateErr)
		}
		logFields := []any{
			"version", cand.manifest.Version,
			"migrated", len(migrateRes.Migrated),
			"skipped_running", len(migrateRes.SkippedRunning),
			"errors", len(migrateRes.Errors),
		}
		if summary := summarizeKitMigrateEntries(migrateRes.SkippedRunning); summary != "" {
			logFields = append(logFields, "skipped_running_summary", summary)
		}
		if summary := summarizeKitMigrateEntries(migrateRes.Errors); summary != "" {
			logFields = append(logFields, "error_summary", summary)
		}
		if len(migrateRes.Errors) > 0 {
			u.logger.Warn("localmodels.kit_migrate.failed", logFields...)
			detail := summarizeKitMigrateEntries(migrateRes.Errors)
			if detail == "" {
				detail = fmt.Sprintf("kit migrate reported %d error(s)", len(migrateRes.Errors))
			}
			return rollbackActivation("kit_migrate_failed", fmt.Errorf("kit migrate reported errors: %s", detail))
		}
		u.logger.Info("localmodels.kit_migrate.completed", logFields...)
		if len(migrateRes.SkippedRunning) > 0 {
			skipPrune = true
		}
	}

	// Live verification runs a single `library status` against newTool and only
	// swaps ToolHandle + commits Pi/snapshot state after validation passes.
	if liveErr := u.verifyLiveSwap(ctx, newTool, prevAvailable, prevModelCount, stopGenBefore, activateSwappedTool); liveErr != nil {
		return rollbackActivation("live_verify_failed", liveErr)
	}
	activateSwappedTool()

	if forceRetry {
		_ = ClearRejectedKit(u.toolsRoot, cand.manifest.Version, cand.kit.SHA256)
	}
	u.mu.Lock()
	u.candidate = nil
	u.mu.Unlock()

	if !skipPrune {
		keepDirs := make([]string, 0, 3)
		for _, dir := range []string{staged.KitDir, prevKitDir, u.bundledKitDir} {
			if dir != "" {
				keepDirs = append(keepDirs, dir)
			}
		}
		if pruneRes, pruneErr := PruneUnusedKitDirs(u.toolsRoot, PruneKitDirsOptions{
			KeepDirs:       keepDirs,
			StateDirectory: stateDir,
			BaseDirectory:  baseDir,
		}); pruneErr != nil {
			u.logger.Warn("localmodels.kit_update.prune_failed", "error", pruneErr)
		} else if len(pruneRes.Removed) > 0 {
			u.logger.Info("localmodels.kit_update.pruned_old_kits", "removed", len(pruneRes.Removed), "kept", len(pruneRes.Kept))
		}
	}

	appliedAt := u.now().UTC().Format(time.RFC3339)
	newEngines := extractTargetEngines(cand.manifest.Engines, cand.target)
	if len(newEngines) == 0 {
		newEngines = u.inspectCurrentEngines()
	}
	snap := u.updateStatus(func(s *KitUpdateStatus) {
		s.State = KitUpdateStateUpToDate
		s.Channel = cand.manifest.Channel
		s.CurrentVersion = cand.manifest.Version
		s.CurrentOrigin = KitOriginActive
		s.CurrentEngines = newEngines
		s.AvailableVersion = ""
		s.AvailableEngines = nil
		s.ReleaseNotes = nil
		s.DownloadBytes = 0
		s.DownloadedBytes = 0
		s.SpeedBps = 0
		s.IncompatibleReason = ""
		s.MinLingerVersion = ""
		s.ErrorCode = ""
		s.ErrorMessage = ""
		s.RolledBackFrom = ""
		s.RolledBackTo = ""
		s.LastAppliedAt = appliedAt
	})
	return snap, nil
}

type liveVerifyAbortError struct {
	code string
	err  error
}

func (e *liveVerifyAbortError) Error() string {
	if e == nil || e.err == nil {
		return ""
	}
	return e.err.Error()
}

func (e *liveVerifyAbortError) Unwrap() error {
	if e == nil {
		return nil
	}
	return e.err
}

func (u *KitUpdater) verifyLiveSwap(
	ctx context.Context,
	newTool *Tool,
	prevAvailable bool,
	prevModelCount int,
	stopGenBefore uint64,
	onVerified func(),
) error {
	if err := ctx.Err(); err != nil {
		return &liveVerifyAbortError{code: "canceled", err: err}
	}
	if u.library != nil {
		stopping, stopGenNow := u.library.stopState()
		if stopping || stopGenNow != stopGenBefore {
			return &liveVerifyAbortError{code: "library_stopping", err: errors.New("local models library is stopping")}
		}
	}

	verifyCtx, cancel := context.WithTimeout(ctx, u.liveVerifyTimeout)
	defer cancel()

	if u.library != nil {
		return u.library.refreshForKitSwap(ctx, verifyCtx, newTool, prevAvailable, prevModelCount, stopGenBefore, onVerified)
	}

	// Standalone CLI mode: validate live `library status` against real state/base dir.
	if newTool == nil || !newTool.installed() || strings.TrimSpace(newTool.BaseDirectory) == "" {
		return nil
	}
	stdout, stderr, exitCode, err := newTool.runBuffered(
		verifyCtx,
		u.environment,
		"",
		"kit-live-verify",
		maxStatusOutputBytes,
		newTool.arguments(Action{Name: ActionRefresh}),
		nil,
	)
	if ctxErr := ctx.Err(); ctxErr != nil {
		return &liveVerifyAbortError{code: "canceled", err: ctxErr}
	}
	if err != nil {
		return fmt.Errorf("post-swap live status failed: %w", err)
	}
	if exitCode != 0 {
		return fmt.Errorf("post-swap live status exited %d: %s", exitCode, summarizeSmokeStderr(stderr))
	}
	if _, _, mapErr := mapStatusWithSpecs(stdout, u.now()); mapErr != nil {
		return fmt.Errorf("post-swap live status failed mapping: %w", mapErr)
	}
	return nil
}

// Rollback reverts the active signed kit override back to the previous verified
// active kit snapshot (or the bundled baseline kit when no previous snapshot
// exists) and records the reverted kit in rejected.json.
func (u *KitUpdater) Rollback(ctx context.Context) (KitUpdateStatus, error) {
	if u == nil {
		return KitUpdateStatus{State: KitUpdateStateDisabled}, ErrKitUpdateDisabled
	}
	if err := u.acquireOp(); err != nil {
		return u.Status(), err
	}
	defer u.releaseOp()
	opCtx, cancelOp := u.bindOperationContext(ctx)
	defer cancelOp()

	deadline := u.now().Add(u.jobWaitTimeout)
	for {
		if err := u.waitForActiveJobs(opCtx, deadline); err != nil {
			curVer, curOrig, _, _ := u.inspectCurrentKit()
			return u.failStatus(errorCodeFor(err, "jobs_busy_timeout"), err.Error(), curVer, curOrig), err
		}

		if u.library != nil {
			u.library.lifecycleMu.Lock()
		}
		if u.library != nil && u.library.isStoppingOrClosed() {
			u.library.lifecycleMu.Unlock()
			err := errors.New("local models library is stopping")
			curVer, curOrig, _, _ := u.inspectCurrentKit()
			return u.failStatus("library_stopping", err.Error(), curVer, curOrig), err
		}
		if u.activeJobCount() > 0 {
			if u.library != nil {
				u.library.lifecycleMu.Unlock()
			}
			continue
		}

		status, err := u.commitRollbackLocked(opCtx)
		if u.library != nil {
			u.library.lifecycleMu.Unlock()
		}
		if err == nil {
			u.refreshVoiceLibrariesAsync()
		}
		return status, err
	}
}

func (u *KitUpdater) commitRollbackLocked(ctx context.Context) (KitUpdateStatus, error) {
	curTool := u.toolHandle.Current()
	curVer, curOrig, _, _ := u.inspectCurrentKit()

	unlock, lockErr := u.acquireKitUpdateLock(ctx)
	if lockErr != nil {
		return u.failStatus("lock_failed", lockErr.Error(), curVer, curOrig), lockErr
	}
	defer unlock()

	verifyOpts := u.verifyManifestOptions()
	active, readErr := ReadVerifiedActiveKit(u.toolsRoot, verifyOpts)
	if readErr != nil {
		if errors.Is(readErr, os.ErrNotExist) {
			return u.failStatus("no_rollback_target", ErrKitNoRollbackTarget.Error(), curVer, curOrig), ErrKitNoRollbackTarget
		}
		return u.failStatus("active_read_failed", readErr.Error(), curVer, curOrig), readErr
	}

	fromVersion := active.Manifest.Version
	fromSHA := active.Kit.SHA256
	stateDir := u.stateDir
	baseDir := u.baseDir
	if curTool != nil {
		if curTool.StateDirectory != "" {
			stateDir = curTool.StateDirectory
		}
		if curTool.BaseDirectory != "" {
			baseDir = curTool.BaseDirectory
		}
	}

	var (
		targetTool    *Tool
		targetOrigin  KitOrigin
		targetVersion string
		writePrevious *ActiveKitRecord
	)

	if active.Record.Previous != nil {
		prevSnap := *active.Record.Previous
		prevOpts := verifyOpts
		prevOpts.Target = prevSnap.Target
		prevManifest, prevKit, err := VerifyAndValidateKitManifest([]byte(prevSnap.ManifestRaw), prevSnap.Signature, prevOpts)
		if err != nil {
			return u.failStatus("invalid_previous_kit", err.Error(), curVer, curOrig), err
		}
		prevPython, prevModule, prevDir, err := verifyKitDirectory(u.toolsRoot, prevSnap.KitDir, prevSnap.Target, &prevKit)
		if err != nil {
			return u.failStatus("missing_previous_kit", err.Error(), curVer, curOrig), err
		}
		targetTool = &Tool{
			Python:          prevPython,
			ModuleDirectory: prevModule,
			StateDirectory:  stateDir,
			BaseDirectory:   baseDir,
		}
		targetOrigin = KitOriginActive
		targetVersion = prevManifest.Version
		rec := ActiveKitRecord{
			Schema:      ActiveKitRecordSchema,
			ManifestRaw: prevSnap.ManifestRaw,
			Signature:   prevSnap.Signature,
			Target:      prevSnap.Target,
			KitDir:      prevDir,
			UpdatedAt:   u.now().UTC().Format(time.RFC3339),
		}
		writePrevious = &rec
	} else {
		bundledTarget := u.bundledTool
		if bundledTarget != nil {
			if _, bundledDir, okBundled := KitDirFromTool(bundledTarget); okBundled && samePathOrResolvedParent(bundledDir, active.KitDir) {
				bundledTarget = nil
			}
		}
		if bundledTarget == nil {
			if persisted, _, readBundledErr := ReadVerifiedBundledKit(u.toolsRoot, curTool); readBundledErr == nil && persisted != nil {
				if _, persistedDir, okPersisted := KitDirFromTool(persisted); !okPersisted || !samePathOrResolvedParent(persistedDir, active.KitDir) {
					bundledTarget = persisted
				}
			}
		}
		if bundledTarget == nil || !bundledTarget.installed() {
			return u.failStatus("no_rollback_target", ErrKitNoRollbackTarget.Error(), curVer, curOrig), ErrKitNoRollbackTarget
		}
		targetTool = &Tool{
			Python:          bundledTarget.Python,
			ModuleDirectory: bundledTarget.ModuleDirectory,
			StateDirectory:  stateDir,
			BaseDirectory:   baseDir,
		}
		targetOrigin = KitOriginBundled
		targetVersion = targetTool.VersionFromDisk()
		if targetVersion == "" {
			targetVersion = u.bundledVersion
		}
	}

	u.updateStatus(func(s *KitUpdateStatus) {
		s.State = KitUpdateStateActivating
	})

	if writePrevious != nil {
		if err := WriteActiveKitRecord(u.toolsRoot, *writePrevious); err != nil {
			return u.failStatus("active_write_failed", err.Error(), curVer, curOrig), err
		}
	} else {
		if err := ClearActiveKitRecord(u.toolsRoot); err != nil {
			return u.failStatus("active_clear_failed", err.Error(), curVer, curOrig), err
		}
	}

	if u.updateComputerConfig != nil {
		if err := u.updateComputerConfig(targetTool.Python, targetTool.ModuleDirectory); err != nil {
			_ = WriteActiveKitRecord(u.toolsRoot, active.Record)
			return u.failStatus("config_update_failed", err.Error(), curVer, curOrig), err
		}
	}

	u.toolHandle.SwapWithOrigin(targetTool, targetOrigin)
	targetTool.ClearVersionCache()
	u.speech.ResetKitCaches()
	u.tts.ResetKitCaches()

	if targetTool.BaseDirectory != "" {
		if _, migrateErr := runKitMigrate(ctx, targetTool, u.environment, "", u.migrateTimeout); migrateErr != nil {
			u.logger.Warn("localmodels.kit_rollback.migrate_failed", "error", migrateErr)
		}
	}

	if rejErr := RecordRejectedKit(u.toolsRoot, RejectedKitEntry{
		Version:    fromVersion,
		SHA256:     fromSHA,
		Reason:     "manual_rollback",
		RejectedAt: u.now().UTC().Format(time.RFC3339),
	}); rejErr != nil {
		u.logger.Warn("localmodels.kit_rollback.record_rejected_failed", "error", rejErr)
	}

	if u.library != nil && !u.library.isStoppingOrClosed() {
		refreshCtx, cancel := context.WithTimeout(ctx, u.liveVerifyTimeout)
		_ = u.library.Refresh(refreshCtx)
		cancel()
	}

	u.mu.Lock()
	u.candidate = nil
	u.mu.Unlock()

	restoredEngines := u.inspectCurrentEngines()
	snap := u.updateStatus(func(s *KitUpdateStatus) {
		s.State = KitUpdateStateRolledBack
		s.CurrentVersion = targetVersion
		s.CurrentOrigin = targetOrigin
		s.CurrentEngines = restoredEngines
		s.AvailableVersion = ""
		s.AvailableEngines = nil
		s.ReleaseNotes = nil
		s.DownloadBytes = 0
		s.DownloadedBytes = 0
		s.SpeedBps = 0
		s.RolledBackFrom = fromVersion
		s.RolledBackTo = targetVersion
		s.ErrorCode = ""
		s.ErrorMessage = ""
	})
	return snap, nil
}

func (u *KitUpdater) refreshVoiceLibrariesAsync() {
	if u == nil {
		return
	}
	var tasks []func(context.Context)
	if u.speech != nil && u.speech.hasPublisher {
		tasks = append(tasks, func(ctx context.Context) {
			_ = u.speech.Refresh(ctx)
		})
	}
	if u.tts != nil && u.tts.hasPublisher {
		tasks = append(tasks, func(ctx context.Context) {
			_ = u.tts.Refresh(ctx)
		})
	}
	if len(tasks) == 0 {
		return
	}
	u.mu.Lock()
	if u.closed {
		u.mu.Unlock()
		return
	}
	u.wg.Add(len(tasks))
	u.mu.Unlock()

	for _, run := range tasks {
		go func(fn func(context.Context)) {
			defer u.wg.Done()
			refreshCtx, cancel := context.WithTimeout(u.ctx, u.liveVerifyTimeout)
			defer cancel()
			fn(refreshCtx)
		}(run)
	}
}

func (u *KitUpdater) restoreActiveRecordBestEffort(hadPrior bool, prior ActiveKitRecord) {
	if hadPrior {
		if err := WriteActiveKitRecord(u.toolsRoot, prior); err != nil {
			u.logger.Warn("localmodels.kit_update.restore_active_failed", "error", err)
		}
		return
	}
	if err := ClearActiveKitRecord(u.toolsRoot); err != nil {
		u.logger.Warn("localmodels.kit_update.clear_active_failed", "error", err)
	}
}

func (u *KitUpdater) activeJobCount() int {
	return u.library.ActiveJobCount() + u.speech.ActiveJobCount() + u.tts.ActiveJobCount()
}

func (u *KitUpdater) waitForActiveJobs(ctx context.Context, deadline time.Time) error {
	if u.library != nil {
		u.library.yieldBackgroundPrefetchStage(ctx)
	}
	if u.activeJobCount() == 0 {
		return nil
	}
	u.updateStatus(func(s *KitUpdateStatus) {
		s.State = KitUpdateStateWaitingForJobs
	})
	ticker := time.NewTicker(u.jobPollInterval)
	defer ticker.Stop()
	for {
		if u.activeJobCount() == 0 {
			return nil
		}
		if !u.now().Before(deadline) {
			return &kitUpdaterError{
				code:    "jobs_busy_timeout",
				message: "timed out waiting for active localmodels download or load jobs to finish",
			}
		}
		select {
		case <-ctx.Done():
			return &kitUpdaterError{code: "canceled", message: ctx.Err().Error(), err: ctx.Err()}
		case <-u.ctx.Done():
			return &kitUpdaterError{code: "canceled", message: "updater closed", err: u.ctx.Err()}
		case <-ticker.C:
		}
	}
}

func (u *KitUpdater) fetchManifestPair(ctx context.Context, manifestURL, sigURL string) ([]byte, string, error) {
	reqCtx, cancel := context.WithTimeout(ctx, u.checkTimeout)
	defer cancel()

	rawManifest, err := u.fetchBoundedBytes(reqCtx, manifestURL, MaxKitManifestBytes, "application/json")
	if err != nil {
		return nil, "", err
	}
	rawSig, err := u.fetchBoundedBytes(reqCtx, sigURL, MaxKitSignatureBytes, "text/plain")
	if err != nil {
		return nil, "", err
	}
	return rawManifest, strings.TrimSpace(string(rawSig)), nil
}

func (u *KitUpdater) fetchManifestViaNpmFallback(ctx context.Context, feedBaseURL, channel, curVer string) ([]byte, string, error) {
	distTag := "latest"
	if channel == KitChannelNext {
		distTag = "next"
	}
	registries := u.orderedNpmRegistries()
	var (
		resolvedNpmVer string
		tarballURL     string
		lastErr        error
	)
	for _, reg := range registries {
		ver, tb, err := u.resolveNpmDistTag(ctx, reg, distTag)
		if err != nil || ver == "" {
			if err != nil {
				lastErr = err
			}
			continue
		}
		if resolvedNpmVer == "" ||
			compareKitVersionGT(npmSemverToPEP440(ver), npmSemverToPEP440(resolvedNpmVer)) ||
			(resolvedNpmVer == ver && tarballURL == "" && tb != "") {
			resolvedNpmVer = ver
			tarballURL = tb
		}
		if curVer == "" {
			break
		}
		// Keep regional mirror preference when the first mirror is caught up or
		// offers an upgrade; keep scanning remaining registries when it lags
		// behind curVer.
		if cmp, cmpErr := CompareKitVersion(npmSemverToPEP440(ver), curVer); cmpErr == nil && cmp >= 0 {
			break
		}
	}
	if resolvedNpmVer == "" {
		if lastErr == nil {
			lastErr = errors.New("npm registry did not return a candidate version")
		}
		return nil, "", lastErr
	}

	// Prefer immutable versioned CDN manifest first.
	trimmedBase := strings.TrimRight(feedBaseURL, "/")
	candidates := []string{npmSemverToPEP440(resolvedNpmVer)}
	if resolvedNpmVer != candidates[0] {
		candidates = append(candidates, resolvedNpmVer)
	}
	var cdnErr error
	for _, verSegment := range candidates {
		mURL := fmt.Sprintf("%s/%s/manifest.json", trimmedBase, url.PathEscape(verSegment))
		rawManifest, sig, err := u.fetchManifestPair(ctx, mURL, mURL+".sig")
		if err == nil {
			return rawManifest, sig, nil
		}
		cdnErr = err
	}

	// If immutable CDN is unreachable too, extract signed manifest.json + .sig
	// from the small @simplexai/localmodels npm meta-package tarball.
	if tarballURL != "" {
		if err := u.validateFetchURL(tarballURL); err != nil {
			return nil, "", fmt.Errorf("immutable CDN failed (%w); invalid npm meta-package URL: %w", cdnErr, err)
		}
		rawManifest, sig, tarErr := u.fetchManifestFromNpmMetaTarball(ctx, tarballURL)
		if tarErr == nil {
			return rawManifest, sig, nil
		}
		return nil, "", fmt.Errorf("immutable CDN failed (%w); npm meta-package extraction failed: %w", cdnErr, tarErr)
	}
	return nil, "", cdnErr
}

func (u *KitUpdater) resolveNpmDistTag(ctx context.Context, registryBase, distTag string) (version, tarballURL string, err error) {
	reqCtx, cancel := context.WithTimeout(ctx, u.checkTimeout)
	defer cancel()

	base := strings.TrimRight(registryBase, "/")
	// Try direct single-tag endpoint first (compact ~2 KiB response on npmjs and npmmirror).
	tagURL := fmt.Sprintf("%s/%s/%s", base, DefaultKitNpmPackage, distTag)
	body, tagErr := u.fetchBoundedBytes(reqCtx, tagURL, maxKitNpmMetadataBytes, "application/vnd.npm.install-v1+json, application/json")
	if tagErr == nil {
		var single struct {
			Version string `json:"version"`
			Dist    struct {
				Tarball string `json:"tarball"`
			} `json:"dist"`
		}
		if json.Unmarshal(body, &single) == nil && IsValidSemver(single.Version) {
			return strings.TrimSpace(single.Version), strings.TrimSpace(single.Dist.Tarball), nil
		}
	}

	// Fall back to abbreviated packument endpoint containing dist-tags + versions.
	pkgURL := fmt.Sprintf("%s/%s", base, DefaultKitNpmPackage)
	body, pkgErr := u.fetchBoundedBytes(reqCtx, pkgURL, maxKitNpmMetadataBytes, "application/vnd.npm.install-v1+json, application/json")
	if pkgErr != nil {
		if tagErr != nil {
			return "", "", tagErr
		}
		return "", "", pkgErr
	}
	var packument struct {
		DistTags map[string]string `json:"dist-tags"`
		Versions map[string]struct {
			Dist struct {
				Tarball string `json:"tarball"`
			} `json:"dist"`
		} `json:"versions"`
	}
	if err := json.Unmarshal(body, &packument); err != nil {
		return "", "", fmt.Errorf("parse npm packument: %w", err)
	}
	ver := strings.TrimSpace(packument.DistTags[distTag])
	if !IsValidSemver(ver) {
		return "", "", fmt.Errorf("npm dist-tag %q missing or invalid", distTag)
	}
	var tb string
	if vEntry, ok := packument.Versions[ver]; ok {
		tb = strings.TrimSpace(vEntry.Dist.Tarball)
	}
	return ver, tb, nil
}

func (u *KitUpdater) fetchManifestFromNpmMetaTarball(ctx context.Context, tarballURL string) ([]byte, string, error) {
	reqCtx, cancel := context.WithTimeout(ctx, u.checkTimeout)
	defer cancel()

	rawTarball, err := u.fetchBoundedBytes(reqCtx, tarballURL, maxKitNpmMetaTarballBytes, "application/octet-stream")
	if err != nil {
		return nil, "", err
	}
	gz, err := gzip.NewReader(bytes.NewReader(rawTarball))
	if err != nil {
		return nil, "", fmt.Errorf("decompress npm meta-package: %w", err)
	}
	defer gz.Close()

	tr := tar.NewReader(gz)
	var manifestBytes []byte
	var sigBytes []byte
	entries := 0
	for {
		hdr, err := tr.Next()
		if errors.Is(err, io.EOF) {
			break
		}
		if err != nil {
			return nil, "", fmt.Errorf("read npm meta-package tar: %w", err)
		}
		entries++
		if entries > 1024 {
			return nil, "", errors.New("npm meta-package exceeds entry limit")
		}
		if hdr.Typeflag != tar.TypeReg && hdr.Typeflag != tar.TypeRegA {
			continue
		}
		rel, _, ok := normalizeArchiveEntryPath(hdr.Name, false)
		if !ok {
			continue
		}
		switch rel {
		case "package/manifest.json":
			if hdr.Size <= 0 || hdr.Size > MaxKitManifestBytes {
				return nil, "", errors.New("npm meta-package manifest.json exceeds size limit")
			}
			data, readErr := io.ReadAll(io.LimitReader(tr, MaxKitManifestBytes+1))
			if readErr != nil || len(data) > MaxKitManifestBytes {
				return nil, "", errors.New("failed to read manifest.json from npm meta-package")
			}
			manifestBytes = data
		case "package/manifest.json.sig":
			if hdr.Size <= 0 || hdr.Size > MaxKitSignatureBytes {
				return nil, "", errors.New("npm meta-package manifest.json.sig exceeds size limit")
			}
			data, readErr := io.ReadAll(io.LimitReader(tr, MaxKitSignatureBytes+1))
			if readErr != nil || len(data) > MaxKitSignatureBytes {
				return nil, "", errors.New("failed to read manifest.json.sig from npm meta-package")
			}
			sigBytes = data
		}
		if manifestBytes != nil && sigBytes != nil {
			break
		}
	}
	if len(manifestBytes) == 0 || len(sigBytes) == 0 {
		return nil, "", errors.New("npm meta-package does not contain manifest.json and manifest.json.sig")
	}
	return manifestBytes, strings.TrimSpace(string(sigBytes)), nil
}

func (u *KitUpdater) downloadKitArchive(ctx context.Context, kit KitManifestTarget, partPath string, progressOffset, totalBytes int64) error {
	rawURLs := make([]string, 0, 1+len(kit.Mirrors))
	rawURLs = append(rawURLs, kit.URL)
	rawURLs = append(rawURLs, kit.Mirrors...)
	return u.downloadVerifiedArchive(ctx, rawURLs, kit.Bytes, kit.SHA256, partPath, progressOffset, totalBytes)
}

func (u *KitUpdater) downloadVerifiedArchive(
	ctx context.Context,
	rawURLs []string,
	expectedBytes int64,
	expectedSHA256 string,
	partPath string,
	progressOffset int64,
	totalBytes int64,
) error {
	region := u.currentEffectiveRegion()
	ordered := orderURLsByRegion(region, rawURLs)

	var lastErr error
	for idx, rawURL := range ordered {
		if err := ctx.Err(); err != nil {
			return &kitUpdaterError{code: "canceled", message: err.Error(), err: err}
		}
		if err := u.validateFetchURL(rawURL); err != nil {
			lastErr = &kitUpdaterError{code: "invalid_download_url", message: err.Error(), err: err}
			continue
		}
		dlErr := u.downloadVerifiedArchiveOnce(ctx, rawURL, expectedBytes, expectedSHA256, partPath, progressOffset, totalBytes)
		if dlErr == nil {
			return nil
		}
		lastErr = dlErr
		_ = os.Remove(partPath)
		if idx+1 < len(ordered) {
			u.logger.Warn("localmodels.kit_update.mirror_failover",
				"failed_url", sanitizeURLHost(rawURL),
				"next_url", sanitizeURLHost(ordered[idx+1]),
				"error", dlErr,
			)
		}
	}
	if lastErr == nil {
		lastErr = &kitUpdaterError{code: "download_failed", message: "no download URLs available"}
	}
	return lastErr
}

func (u *KitUpdater) downloadVerifiedArchiveOnce(
	ctx context.Context,
	rawURL string,
	expectedBytes int64,
	expectedSHA256 string,
	partPath string,
	progressOffset int64,
	totalBytes int64,
) error {
	dlCtx, cancel := context.WithTimeout(ctx, u.downloadTimeout)
	defer cancel()

	req, err := http.NewRequestWithContext(dlCtx, http.MethodGet, rawURL, nil)
	if err != nil {
		return &kitUpdaterError{code: "download_failed", message: err.Error(), err: err}
	}
	req.Header.Set("User-Agent", kitUpdaterUserAgent)

	resp, err := u.httpClient.Do(req)
	if err != nil {
		return &kitUpdaterError{code: "download_failed", message: err.Error(), err: err}
	}
	defer resp.Body.Close()

	if resp.StatusCode != http.StatusOK {
		return &kitUpdaterError{
			code:    "download_http_error",
			message: fmt.Sprintf("HTTP %d from %s", resp.StatusCode, sanitizeURLHost(rawURL)),
		}
	}
	if resp.ContentLength > 0 && resp.ContentLength != expectedBytes {
		return &kitUpdaterError{
			code:    "size_mismatch",
			message: fmt.Sprintf("expected %d bytes, server reported %d", expectedBytes, resp.ContentLength),
		}
	}

	_ = os.Remove(partPath)
	out, err := openNewStagedFile(partPath, 0o600)
	if err != nil {
		return &kitUpdaterError{code: "staging_failed", message: err.Error(), err: err}
	}

	hasher := sha256.New()
	limited := io.LimitReader(resp.Body, expectedBytes+1)
	buf := make([]byte, 32*1024)
	var downloaded int64
	startedAt := u.now()
	lastEmit := startedAt

	for {
		n, readErr := limited.Read(buf)
		if n > 0 {
			downloaded += int64(n)
			if downloaded > expectedBytes {
				_ = out.Close()
				return &kitUpdaterError{
					code:    "size_mismatch",
					message: fmt.Sprintf("download exceeded declared %d bytes", expectedBytes),
				}
			}
			if _, wErr := out.Write(buf[:n]); wErr != nil {
				_ = out.Close()
				return &kitUpdaterError{code: "staging_failed", message: wErr.Error(), err: wErr}
			}
			_, _ = hasher.Write(buf[:n])

			now := u.now()
			if now.Sub(lastEmit) >= u.progressInterval {
				lastEmit = now
				elapsed := now.Sub(startedAt).Seconds()
				var speed int64
				if elapsed > 0 {
					speed = int64(float64(downloaded) / elapsed)
				}
				u.updateStatus(func(s *KitUpdateStatus) {
					s.State = KitUpdateStateDownloading
					s.DownloadBytes = totalBytes
					s.DownloadedBytes = progressOffset + downloaded
					s.SpeedBps = speed
				})
			}
		}
		if errors.Is(readErr, io.EOF) {
			break
		}
		if readErr != nil {
			_ = out.Close()
			return &kitUpdaterError{code: "download_failed", message: readErr.Error(), err: readErr}
		}
	}
	if err := out.Sync(); err != nil {
		_ = out.Close()
		return &kitUpdaterError{code: "staging_failed", message: err.Error(), err: err}
	}
	if err := out.Close(); err != nil {
		return &kitUpdaterError{code: "staging_failed", message: err.Error(), err: err}
	}

	if downloaded != expectedBytes {
		return &kitUpdaterError{
			code:    "size_mismatch",
			message: fmt.Sprintf("downloaded %d bytes, expected %d", downloaded, expectedBytes),
		}
	}
	actualSHA := hex.EncodeToString(hasher.Sum(nil))
	if actualSHA != expectedSHA256 {
		return &kitUpdaterError{
			code:    "checksum_mismatch",
			message: fmt.Sprintf("archive sha256 %s does not match manifest %s", actualSHA, expectedSHA256),
		}
	}

	elapsed := u.now().Sub(startedAt).Seconds()
	var finalSpeed int64
	if elapsed > 0 {
		finalSpeed = int64(float64(downloaded) / elapsed)
	}
	u.updateStatus(func(s *KitUpdateStatus) {
		s.State = KitUpdateStateDownloading
		s.DownloadBytes = totalBytes
		s.DownloadedBytes = progressOffset + downloaded
		s.SpeedBps = finalSpeed
	})
	return nil
}

func (u *KitUpdater) fetchBoundedBytes(ctx context.Context, rawURL string, maxBytes int64, accept string) ([]byte, error) {
	if err := u.validateFetchURL(rawURL); err != nil {
		return nil, &kitUpdaterError{code: "invalid_url", message: err.Error(), err: err}
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, rawURL, nil)
	if err != nil {
		return nil, &kitUpdaterError{code: "fetch_failed", message: err.Error(), err: err}
	}
	req.Header.Set("User-Agent", kitUpdaterUserAgent)
	if accept != "" {
		req.Header.Set("Accept", accept)
	}
	resp, err := u.httpClient.Do(req)
	if err != nil {
		return nil, &kitUpdaterError{code: "fetch_failed", message: err.Error(), err: err}
	}
	defer resp.Body.Close()

	if resp.StatusCode != http.StatusOK {
		return nil, &kitUpdaterError{
			code:       "http_status_error",
			statusCode: resp.StatusCode,
			message:    fmt.Sprintf("HTTP %d from %s", resp.StatusCode, sanitizeURLHost(rawURL)),
		}
	}
	if resp.ContentLength > maxBytes {
		return nil, &kitUpdaterError{
			code:    "response_too_large",
			message: fmt.Sprintf("response exceeds maximum of %d bytes", maxBytes),
		}
	}
	data, err := io.ReadAll(io.LimitReader(resp.Body, maxBytes+1))
	if err != nil {
		return nil, &kitUpdaterError{code: "fetch_failed", message: err.Error(), err: err}
	}
	if int64(len(data)) > maxBytes {
		return nil, &kitUpdaterError{
			code:    "response_too_large",
			message: fmt.Sprintf("response exceeds maximum of %d bytes", maxBytes),
		}
	}
	return data, nil
}

func (u *KitUpdater) validateFetchURL(raw string) error {
	if !u.customHTTPClient {
		return validatePublicHTTPSURL(raw)
	}
	if raw == "" || strings.TrimSpace(raw) != raw {
		return errors.New("URL must not be empty or contain surrounding whitespace")
	}
	parsed, err := url.Parse(raw)
	if err != nil {
		return errors.New("malformed URL")
	}
	if !strings.EqualFold(parsed.Scheme, "https") {
		return fmt.Errorf("scheme %q is not https", parsed.Scheme)
	}
	if parsed.User != nil {
		return errors.New("embedded credentials are forbidden")
	}
	if parsed.RawQuery != "" || parsed.Fragment != "" || strings.Contains(raw, "?") || strings.Contains(raw, "#") {
		return errors.New("query strings and fragments are forbidden")
	}
	// Injectable hermetic test clients may route to loopback TLS servers while
	// still enforcing HTTPS-only without credentials, queries, or fragments.
	if strings.TrimSpace(parsed.Hostname()) == "" {
		return errors.New("missing hostname")
	}
	return nil
}

type (
	kitLookupNetIPFunc func(ctx context.Context, network, host string) ([]netip.Addr, error)
	kitDialContextFunc func(ctx context.Context, network, address string) (net.Conn, error)
)

func newKitHTTPClient(environment map[string]string) *http.Client {
	publicDialer := &net.Dialer{Timeout: 30 * time.Second, KeepAlive: 30 * time.Second}
	return newKitHTTPClientWithDialDeps(environment, net.DefaultResolver.LookupNetIP, publicDialer.DialContext)
}

func newKitHTTPClientWithDialDeps(
	environment map[string]string,
	lookupIP kitLookupNetIPFunc,
	publicDial kitDialContextFunc,
) *http.Client {
	base := netguard.NewHTTPClient(false, false, 0)
	transport := base.Transport.(*http.Transport).Clone()

	var proxyHostsMu sync.RWMutex
	proxyHosts := collectConfiguredProxyHosts(environment)

	rawProxyFunc := buildKitProxyFunc(environment)
	transport.Proxy = func(req *http.Request) (*url.URL, error) {
		proxyURL, err := rawProxyFunc(req)
		if err != nil || proxyURL == nil {
			return proxyURL, err
		}
		if host := strings.ToLower(strings.TrimRight(strings.TrimSpace(proxyURL.Hostname()), ".")); host != "" {
			proxyHostsMu.Lock()
			proxyHosts[host] = struct{}{}
			proxyHostsMu.Unlock()
		}
		return proxyURL, nil
	}

	baseDial := netguard.DialContext(false, 30*time.Second)

	transport.DialContext = func(ctx context.Context, network, address string) (net.Conn, error) {
		host, port, err := net.SplitHostPort(address)
		if err != nil {
			return nil, err
		}
		lowerHost := strings.ToLower(strings.TrimRight(strings.TrimSpace(host), "."))
		proxyHostsMu.RLock()
		_, isProxy := proxyHosts[lowerHost]
		proxyHostsMu.RUnlock()
		if isProxy {
			// Local/corporate proxies still pass through netguard to block IMDS.
			return baseDial(ctx, network, address)
		}
		if ip, parseErr := netip.ParseAddr(lowerHost); parseErr == nil {
			if !isPublicIP(ip) || netguard.IsDisallowedIP(ip) {
				return nil, netguard.ErrDisallowedIP
			}
			return publicDial(ctx, network, net.JoinHostPort(ip.Unmap().String(), port))
		}
		if err := validatePublicHTTPSHost(lowerHost); err != nil {
			return nil, netguard.ErrDisallowedIP
		}
		ips, err := lookupIP(ctx, "ip", host)
		if err != nil {
			return nil, err
		}
		allowed, err := filterKitDialAddrs(lowerHost, ips)
		if err != nil {
			return nil, err
		}
		var lastErr error
		for _, ip := range allowed {
			conn, dialErr := publicDial(ctx, network, net.JoinHostPort(ip.String(), port))
			if dialErr == nil {
				return conn, nil
			}
			lastErr = dialErr
		}
		return nil, lastErr
	}

	return &http.Client{
		Transport: transport,
		Jar:       nil,
		CheckRedirect: func(req *http.Request, via []*http.Request) error {
			if len(via) >= maxKitRedirects {
				return errors.New("too many redirects")
			}
			if !strings.EqualFold(req.URL.Scheme, "https") || req.URL.User != nil {
				return errors.New("redirect target must be HTTPS without credentials")
			}
			if err := validatePublicHTTPSHost(req.URL.Hostname()); err != nil {
				return fmt.Errorf("redirect target rejected: %w", err)
			}
			return sanitizeKitRedirectRequest(req)
		},
	}
}

type kitEvalOutcome int

const (
	kitEvalFailed kitEvalOutcome = iota
	kitEvalEligible
	kitEvalAlreadyAtOrAbove
	kitEvalIncompatible
	kitEvalRolloutKillSwitch
	kitEvalRolloutPartialExcluded
	kitEvalRejected
	kitEvalPolicyRejected
)

type kitManifestEvalContext struct {
	verifyOpts       VerifyKitManifestOptions
	feedURL          string
	isDirectManifest bool
	requestedChannel string
	baselineVer      string
	curVer           string
	activeSeq        int64
	activeChan       string
	checkedAt        time.Time
	forceRetry       bool
	// policyFilter optionally rejects a verified manifest before channel,
	// sequence, compatibility, rollout, or rejected-kit evaluation, returning
	// a non-empty reason code to skip cleanly without error.
	policyFilter func(KitManifestV2) string
}

type kitManifestEvalResult struct {
	outcome          kitEvalOutcome
	sawValidResponse bool
	candidate        *verifiedKitCandidate
	incompatible     *incompatibleCandidate
	manifest         KitManifestV2
	policyReason     string
	errCode          string
	err              error
}

// evaluateFetchedManifest runs the single authoritative manifest verification,
// channel/baseline gating, monotonic sequence anti-rollback, compatibility,
// rollout, and rejected-kit evaluation shared by checkLocked and app-update
// prefetch.
func (u *KitUpdater) evaluateFetchedManifest(
	evalCtx kitManifestEvalContext,
	ch string,
	rawManifest []byte,
	sig string,
	fromPrimaryFeed bool,
) kitManifestEvalResult {
	manifest, verifyErr := VerifyKitManifestV2(rawManifest, sig, evalCtx.verifyOpts)
	if verifyErr != nil {
		return kitManifestEvalResult{
			outcome: kitEvalFailed,
			errCode: errorCodeFor(verifyErr, "manifest_verification_failed"),
			err:     verifyErr,
		}
	}
	if evalCtx.policyFilter != nil {
		if reason := evalCtx.policyFilter(manifest); reason != "" {
			return kitManifestEvalResult{
				outcome:      kitEvalPolicyRejected,
				manifest:     manifest,
				policyReason: reason,
			}
		}
	}
	if evalCtx.requestedChannel != "" && manifest.Channel != evalCtx.requestedChannel {
		return kitManifestEvalResult{
			outcome:  kitEvalFailed,
			manifest: manifest,
			errCode:  "channel_mismatch",
			err:      fmt.Errorf("manifest channel %q does not match requested channel %q", manifest.Channel, evalCtx.requestedChannel),
		}
	}
	if fromPrimaryFeed && manifest.Channel != ch {
		return kitManifestEvalResult{
			outcome:  kitEvalFailed,
			manifest: manifest,
			errCode:  "channel_mismatch",
			err:      fmt.Errorf("channel feed %q returned manifest for channel %q", ch, manifest.Channel),
		}
	}
	if !evalCtx.isDirectManifest && ch == KitChannelStable && manifest.Channel != KitChannelStable {
		return kitManifestEvalResult{
			outcome:  kitEvalFailed,
			manifest: manifest,
			errCode:  "channel_mismatch",
			err:      fmt.Errorf("stable channel fallback returned non-stable manifest channel %q", manifest.Channel),
		}
	}
	if !IsChannelAllowedForBaseline(manifest.Channel, manifest.Version, evalCtx.baselineVer) {
		res := kitManifestEvalResult{outcome: kitEvalFailed, manifest: manifest}
		if evalCtx.requestedChannel != "" {
			res.errCode = "channel_disallowed"
			res.err = fmt.Errorf("channel %q version %s is not allowed for stable baseline %s", manifest.Channel, manifest.Version, evalCtx.baselineVer)
		}
		return res
	}

	versionCmp := 1
	if evalCtx.curVer != "" {
		cmp, cmpErr := CompareKitVersion(manifest.Version, evalCtx.curVer)
		if cmpErr != nil {
			return kitManifestEvalResult{
				outcome:  kitEvalFailed,
				manifest: manifest,
				errCode:  "invalid_version",
				err:      cmpErr,
			}
		}
		versionCmp = cmp
	}

	// Anti-rollback monotonic sequence guard: never accept a lower sequence on
	// the active channel or when upgrading to a newer version. Regional npm
	// mirrors may lag behind an already-active newer kit, so ignore an older
	// cryptographically verified npm-fallback release without downgrading or
	// surfacing a false rollback error.
	if evalCtx.activeSeq > 0 && manifest.Sequence < evalCtx.activeSeq && (manifest.Channel == evalCtx.activeChan || versionCmp > 0) {
		if !fromPrimaryFeed && !evalCtx.isDirectManifest && versionCmp < 0 {
			u.logger.Warn("localmodels.kit_update.lagging_mirror_ignored",
				"channel", manifest.Channel,
				"version", manifest.Version,
				"sequence", manifest.Sequence,
				"active_sequence", evalCtx.activeSeq,
			)
			return kitManifestEvalResult{
				outcome:          kitEvalAlreadyAtOrAbove,
				sawValidResponse: true,
				manifest:         manifest,
			}
		}
		return kitManifestEvalResult{
			outcome:  kitEvalFailed,
			manifest: manifest,
			errCode:  "sequence_rollback",
			err:      fmt.Errorf("manifest sequence %d is older than active sequence %d", manifest.Sequence, evalCtx.activeSeq),
		}
	}

	if versionCmp <= 0 {
		return kitManifestEvalResult{
			outcome:          kitEvalAlreadyAtOrAbove,
			sawValidResponse: true,
			manifest:         manifest,
		}
	}

	kitTarget, compatErr := ValidateKitManifestCompatibility(manifest, evalCtx.verifyOpts)
	if compatErr != nil {
		if IsCompatibilityError(compatErr) {
			var mErr *KitManifestError
			_ = errors.As(compatErr, &mErr)
			reason := ""
			msg := compatErr.Error()
			if mErr != nil {
				reason = string(mErr.Code)
				msg = mErr.Message
			}
			return kitManifestEvalResult{
				outcome:          kitEvalIncompatible,
				sawValidResponse: true,
				manifest:         manifest,
				incompatible: &incompatibleCandidate{
					channel:          manifest.Channel,
					version:          manifest.Version,
					reason:           reason,
					minLingerVersion: manifest.Compatibility.MinLingerVersion,
					message:          msg,
				},
			}
		}
		return kitManifestEvalResult{
			outcome:          kitEvalFailed,
			sawValidResponse: true,
			manifest:         manifest,
			errCode:          errorCodeFor(compatErr, "manifest_validation_failed"),
			err:              compatErr,
		}
	}

	// Rollout gate: percent == 0 is an instant kill-switch even on manual checks.
	if !IsInRollout(u.computerID, manifest.Rollout) {
		u.logger.Info("localmodels.kit_update.rollout_excluded",
			"version", manifest.Version,
			"channel", manifest.Channel,
			"percent", manifest.Rollout.Percent,
		)
		outcome := kitEvalRolloutPartialExcluded
		if manifest.Rollout.Percent <= 0 {
			outcome = kitEvalRolloutKillSwitch
		}
		return kitManifestEvalResult{
			outcome:          outcome,
			sawValidResponse: true,
			manifest:         manifest,
		}
	}

	// Skip versions previously rolled back in rejected.json unless explicitly forced.
	if !evalCtx.forceRetry && IsKitRejected(u.toolsRoot, manifest.Version, kitTarget.SHA256) {
		u.logger.Info("localmodels.kit_update.skipped_rejected",
			"version", manifest.Version,
			"sha256", kitTarget.SHA256,
		)
		return kitManifestEvalResult{
			outcome:          kitEvalRejected,
			sawValidResponse: true,
			manifest:         manifest,
		}
	}

	return kitManifestEvalResult{
		outcome:          kitEvalEligible,
		sawValidResponse: true,
		manifest:         manifest,
		candidate: &verifiedKitCandidate{
			manifestRaw: slices.Clone(rawManifest),
			signature:   sig,
			manifest:    manifest,
			target:      evalCtx.verifyOpts.Target,
			kit:         kitTarget,
			checkedAt:   evalCtx.checkedAt,
			feedURL:     evalCtx.feedURL,
			channelReq:  evalCtx.requestedChannel,
		},
	}
}

// sanitizeKitRedirectRequest enforces zero-upload read-only GET invariants on
// every redirect followed by KitUpdater's HTTP client.
func sanitizeKitRedirectRequest(req *http.Request) error {
	if req == nil {
		return errors.New("redirect request is nil")
	}
	if req.Method != "" && req.Method != http.MethodGet {
		return fmt.Errorf("redirect method %q is not GET", req.Method)
	}
	if req.Header == nil {
		req.Header = make(http.Header)
	}
	req.Header.Del("Referer")
	req.Header.Del("Cookie")
	req.Header.Del("Authorization")
	req.Header.Del("X-Forwarded-For")
	req.Header.Set("User-Agent", kitUpdaterUserAgent)
	return nil
}

// wrapHardenedKitHTTPClient shallow-copies an injected *http.Client so custom
// test or transport clients still enforce Jar: nil, HTTPS-only redirects
// without credentials, fixed User-Agent, and sensitive header stripping.
func wrapHardenedKitHTTPClient(base *http.Client) *http.Client {
	if base == nil {
		return nil
	}
	origCheckRedirect := base.CheckRedirect
	cloned := *base
	cloned.Jar = nil
	cloned.CheckRedirect = func(req *http.Request, via []*http.Request) error {
		if len(via) >= maxKitRedirects {
			return errors.New("too many redirects")
		}
		if !strings.EqualFold(req.URL.Scheme, "https") || req.URL.User != nil {
			return errors.New("redirect target must be HTTPS without credentials")
		}
		if err := sanitizeKitRedirectRequest(req); err != nil {
			return err
		}
		if origCheckRedirect != nil {
			return origCheckRedirect(req, via)
		}
		return nil
	}
	return &cloned
}

// filterKitDialAddrs selects DNS-resolved IP addresses that newKitHTTPClient may
// dial for a validated public hostname. Public IPs (excluding netguard-disallowed
// ranges) are always permitted; RFC 2544 TUN FakeIP addresses (198.18.0.0/15) are
// permitted only when host is a validated non-IP public HTTPS hostname.
func filterKitDialAddrs(host string, ips []netip.Addr) ([]netip.Addr, error) {
	lowerHost := strings.ToLower(strings.TrimRight(strings.TrimSpace(host), "."))
	if _, parseErr := netip.ParseAddr(lowerHost); parseErr == nil {
		return nil, netguard.ErrDisallowedIP
	}
	if err := validatePublicHTTPSHost(lowerHost); err != nil {
		return nil, netguard.ErrDisallowedIP
	}
	allowed := make([]netip.Addr, 0, len(ips))
	for _, ip := range ips {
		if !ip.IsValid() || ip.Zone() != "" {
			continue
		}
		unmapped := ip.Unmap()
		if netguard.IsDisallowedIP(unmapped) {
			continue
		}
		if isPublicIP(unmapped) || isFakeIPProxyAddr(unmapped) {
			allowed = append(allowed, unmapped)
		}
	}
	if len(allowed) == 0 {
		return nil, netguard.ErrDisallowedIP
	}
	return allowed, nil
}

func buildKitProxyFunc(environment map[string]string) func(*http.Request) (*url.URL, error) {
	httpProxy, okHTTP := lookupEnvCaseInsensitive(environment, "HTTP_PROXY")
	httpsProxy, okHTTPS := lookupEnvCaseInsensitive(environment, "HTTPS_PROXY")
	noProxy, okNo := lookupEnvCaseInsensitive(environment, "NO_PROXY")
	if !okHTTP && !okHTTPS && !okNo {
		return http.ProxyFromEnvironment
	}
	cfg := httpproxy.Config{
		HTTPProxy:  httpProxy,
		HTTPSProxy: httpsProxy,
		NoProxy:    noProxy,
	}
	fn := cfg.ProxyFunc()
	return func(req *http.Request) (*url.URL, error) {
		return fn(req.URL)
	}
}

func collectConfiguredProxyHosts(environment map[string]string) map[string]struct{} {
	hosts := make(map[string]struct{})
	addProxy := func(raw string) {
		trimmed := strings.TrimSpace(raw)
		if trimmed == "" {
			return
		}
		if !strings.Contains(trimmed, "://") {
			trimmed = "http://" + trimmed
		}
		if parsed, err := url.Parse(trimmed); err == nil {
			if host := strings.ToLower(strings.TrimRight(strings.TrimSpace(parsed.Hostname()), ".")); host != "" {
				hosts[host] = struct{}{}
			}
		}
	}
	for _, key := range []string{"HTTPS_PROXY", "HTTP_PROXY"} {
		if val, ok := lookupEnvCaseInsensitive(environment, key); ok {
			addProxy(val)
		}
	}
	return hosts
}

func (u *KitUpdater) currentEffectiveRegion() string {
	state := ReadDownloadSourceState(
		u.environment,
		InstallerRegionFile(u.stateDir),
		LegacyRuntimeRegionFile(u.stateDir),
		u.now(),
	)
	if state.EffectiveRegion == "cn" {
		return "cn"
	}
	return "global"
}

func (u *KitUpdater) orderedNpmRegistries() []string {
	if len(u.npmRegistries) > 0 {
		return orderURLsByRegion(u.currentEffectiveRegion(), u.npmRegistries)
	}
	return orderURLsByRegion(u.currentEffectiveRegion(), []string{
		DefaultKitNpmGlobalRegistry,
		DefaultKitNpmChinaRegistry,
	})
}

func kitSourceRegion(rawURL string) string {
	parsed, err := url.Parse(rawURL)
	if err != nil {
		return "global"
	}
	host := strings.ToLower(strings.TrimRight(parsed.Hostname(), "."))
	for _, domain := range chinaMirrorDomains {
		if host == domain || strings.HasSuffix(host, "."+domain) {
			return "cn"
		}
	}
	return "global"
}

func orderURLsByRegion(region string, sources []string) []string {
	preferred := make([]string, 0, len(sources))
	fallback := make([]string, 0, len(sources))
	seen := make(map[string]struct{}, len(sources))
	for _, raw := range sources {
		trimmed := strings.TrimSpace(raw)
		if trimmed == "" {
			continue
		}
		if _, dup := seen[trimmed]; dup {
			continue
		}
		seen[trimmed] = struct{}{}
		if kitSourceRegion(trimmed) == region {
			preferred = append(preferred, trimmed)
		} else {
			fallback = append(fallback, trimmed)
		}
	}
	return append(preferred, fallback...)
}

func npmSemverToPEP440(npmVer string) string {
	trimmed := strings.TrimSpace(npmVer)
	if match := npmDevSemverPattern.FindStringSubmatch(trimmed); match != nil {
		return match[1] + ".dev" + match[2]
	}
	if match := npmPreSemverPattern.FindStringSubmatch(trimmed); match != nil {
		return match[1] + match[2] + match[3]
	}
	return trimmed
}

func extractTargetEngines(engines map[string]KitManifestEngine, target string) map[string]string {
	if len(engines) == 0 {
		return nil
	}
	out := make(map[string]string, len(engines))
	for name, engine := range engines {
		if len(engine.Platforms) > 0 && !slices.Contains(engine.Platforms, target) {
			continue
		}
		out[name] = engine.Version
	}
	if len(out) == 0 {
		return nil
	}
	return out
}

func cloneReleaseNotes(notes map[string][]string) map[string][]string {
	if len(notes) == 0 {
		return nil
	}
	out := make(map[string][]string, len(notes))
	for lang, items := range notes {
		out[lang] = slices.Clone(items)
	}
	return out
}

func (u *KitUpdater) verifyManifestOptions() VerifyKitManifestOptions {
	return VerifyKitManifestOptions{
		PublicKeys:              u.publicKeys,
		Target:                  u.target,
		LingerVersion:           u.lingerVersion,
		DaemonVersion:           u.daemonVersion,
		MaxCatalogModelsCap:     u.maxCatalogModelsCap,
		MinimumRuntimeBaselines: u.minimumRuntimeBaselines,
	}
}

func (u *KitUpdater) inspectCurrentKit() (version string, origin KitOrigin, activeSequence int64, activeChannel string) {
	if u == nil {
		return "", KitOriginBundled, 0, ""
	}
	origin = u.toolHandle.ActiveOrigin()
	if u.disabled && IsDevLocalModelsEnvironment(u.environment) {
		origin = KitOriginDev
	}
	if origin == KitOriginActive && u.toolsRoot != "" {
		if active, err := ReadVerifiedActiveKit(u.toolsRoot, u.verifyManifestOptions()); err == nil && active != nil {
			return active.Manifest.Version, KitOriginActive, active.Manifest.Sequence, active.Manifest.Channel
		}
	}
	if tool := u.toolHandle.Current(); tool != nil {
		version = tool.VersionFromDisk()
	}
	if version == "" {
		version = u.bundledVersion
	}
	return version, origin, 0, ""
}

func (u *KitUpdater) inspectCurrentEngines() map[string]string {
	if u == nil {
		return nil
	}
	origin := u.toolHandle.ActiveOrigin()
	if origin == KitOriginActive && u.toolsRoot != "" {
		if active, err := ReadVerifiedActiveKit(u.toolsRoot, u.verifyManifestOptions()); err == nil && active != nil {
			target := active.Target
			if target == "" {
				target = u.target
			}
			if engines := extractTargetEngines(active.Manifest.Engines, target); len(engines) > 0 {
				return engines
			}
		}
	}
	if tool := u.toolHandle.Current(); tool != nil {
		if engines := tool.EnginesFromDisk(u.target); len(engines) > 0 {
			return engines
		}
	}
	return nil
}

func (u *KitUpdater) effectiveBaselineVersion(currentVersion string) string {
	if u.bundledVersion != "" {
		return u.bundledVersion
	}
	return currentVersion
}

func (u *KitUpdater) acquireKitUpdateLock(ctx context.Context) (func(), error) {
	if err := privatefs.EnsureDir(u.toolsRoot); err != nil {
		return nil, err
	}
	lockPath := filepath.Join(u.toolsRoot, ".kit-update.lock")
	deadline := u.now().Add(defaultKitLockWaitTimeout)
	for {
		lockFile, acquired, err := privatefs.AcquireLock(lockPath)
		if err != nil {
			return nil, err
		}
		if acquired {
			return func() { privatefs.ReleaseLock(lockFile) }, nil
		}
		if !u.now().Before(deadline) {
			return nil, errors.New("another localmodels kit update holds the staging lock")
		}
		select {
		case <-ctx.Done():
			return nil, ctx.Err()
		case <-time.After(50 * time.Millisecond):
		}
	}
}

func (u *KitUpdater) acquireOp() error {
	u.mu.Lock()
	defer u.mu.Unlock()
	if u.disabled {
		return ErrKitUpdateDisabled
	}
	if u.closed {
		return context.Canceled
	}
	if u.opBusy {
		return ErrKitUpdateInProgress
	}
	u.opBusy = true
	u.wg.Add(1)
	return nil
}

func (u *KitUpdater) releaseOp() {
	u.mu.Lock()
	u.opBusy = false
	u.mu.Unlock()
	u.wg.Done()
}

func (u *KitUpdater) bindOperationContext(ctx context.Context) (context.Context, func()) {
	if ctx == nil {
		ctx = context.Background()
	}
	opCtx, cancel := context.WithCancel(ctx)
	stopWatch := context.AfterFunc(u.ctx, cancel)
	return opCtx, func() {
		stopWatch()
		cancel()
	}
}

func (u *KitUpdater) updateStatus(mutate func(*KitUpdateStatus)) KitUpdateStatus {
	u.mu.Lock()
	mutate(&u.status)
	snap := cloneKitUpdateStatus(u.status)
	u.mu.Unlock()
	u.notify(snap)
	return snap
}

func (u *KitUpdater) failStatus(code, message, curVer string, curOrig KitOrigin) KitUpdateStatus {
	if snap, ok := u.suppressedPrefetchFailStatus(code, message, curVer, curOrig); ok {
		return snap
	}
	return u.updateStatus(func(s *KitUpdateStatus) {
		s.State = KitUpdateStateFailed
		s.CurrentVersion = curVer
		s.CurrentOrigin = curOrig
		s.ErrorCode = code
		s.ErrorMessage = message
		s.SpeedBps = 0
	})
}

func (u *KitUpdater) notify(snap KitUpdateStatus) {
	u.mu.Lock()
	observers := slices.Clone(u.observers)
	u.mu.Unlock()
	if len(observers) == 0 {
		return
	}
	u.notifyMu.Lock()
	defer u.notifyMu.Unlock()
	for _, fn := range observers {
		fn(cloneKitUpdateStatus(snap))
	}
}

func errorCodeFor(err error, fallback string) string {
	var updErr *kitUpdaterError
	if errors.As(err, &updErr) && updErr.code != "" {
		return updErr.code
	}
	var mErr *KitManifestError
	if errors.As(err, &mErr) && mErr.Code != "" {
		return string(mErr.Code)
	}
	return fallback
}

func sanitizeURLHost(raw string) string {
	parsed, err := url.Parse(raw)
	if err != nil || parsed.Host == "" {
		return "<invalid-url>"
	}
	return parsed.Host
}
