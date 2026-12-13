package localtools

import (
	"bytes"
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"image"
	"io"
	"maps"
	"math"
	"net"
	"net/http"
	"path/filepath"
	"regexp"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"time"
	"unicode/utf8"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/computerconfig"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/mcpproxy"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/permission"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/uiruntime"
)

const unifiedToolTimeout = 10 * time.Minute
const uiImageBudget = 12 * 1024 * 1024

// maxReturnedTextBytes caps a single returned observation or text value sent
// back to the model (~3K tokens for YAML/AX trees) so multi-step browsing and
// dense pages do not overflow 16K-32K local-model context windows while still
// preserving top and footer controls of native windows; inside the QuickJS
// guest, v.text still holds the full snapshot for programmatic filtering.
const maxReturnedTextBytes = 12 * 1024

// maxLastResultTextBytes caps text snippets attached under error last_results so
// a single failed ui_exec call never leaks a full 40K+ snapshot into context.
const maxLastResultTextBytes = 2 * 1024

const uiMethodUnavailablePrefix = "UI method is unavailable"

// Leave enough time for a driver to act and return its receipt while accepting
// common model-supplied budgets such as 10000 ms.
const (
	uiDispatchReserve    = toolResponseMargin + 2*time.Second
	minUIExecutionBudget = uiDispatchReserve + time.Second
)

type uiDispatchReceipt struct {
	Server string `json:"server"`
	Method string `json:"method"`
	Status string `json:"status"`
}

type deliveredWindowFrame struct {
	pid, windowID int64
	frameFingerprint
}

type viewportImageScope struct {
	rect image.Rectangle
	full bool
}

type retainedImage struct {
	part          json.RawMessage
	window        deliveredWindowFrame
	rawBytes      []byte
	sourceImageID string
	logicalW      int
	logicalH      int
	deliveredW    int
	deliveredH    int
	viewportObs   string
	viewportScope viewportImageScope
}

// uiExecution keeps script state for one Operation and execution lease.
type uiExecution struct {
	cancel    context.CancelFunc
	set       *mcpproxy.Set
	endpoints map[string]mcpproxy.ToolEndpoint
	catalogs  map[string][]tool
	engine    *uiruntime.Runtime
	server    *toolServer
	slot      chan struct{}
	closeOnce sync.Once
	closeErr  error
	sequence  uint64
	blocked   map[string]bool
	receipts  []uiDispatchReceipt
	// driverFailed records that a driver call of this execution failed.
	driverFailed       bool
	lastDriverErr      error
	lastDriverCode     string
	lastDriverOccluder json.RawMessage
	// browserDispatched records whether this execution dispatched a browser call
	// past token validation; pure pre-dispatch JS throws keep an already
	// delivered viewportObservation valid for the next retry.
	browserDispatched      bool
	visualTransformed      bool
	viewportObservation    string
	viewportImageIDs       map[string]viewportImageScope
	viewportDelivered      bool
	viewportDeliveredFull  bool
	viewportDeliveredRects []image.Rectangle
	// unknown keeps every unknown-outcome receipt for the Operation; a lost
	// response or a reset must not hide which action may have applied.
	unknown             []uiDispatchReceipt
	lastResults         map[string]json.RawMessage
	images              map[string]retainedImage
	delivered           deliveredWindowFrame
	imageBytes          int
	zoomSourceBytes     int
	zoomSourceOrder     []string
	windowGeometries    map[string]windowGeometry
	windowGeometryOrder []string
	generation          uint64
	// Loop guard across ui_exec calls (intentionally NOT cleared by ui_reset).
	lastFailCodeHash string
	lastFailErrSig   string
	failPairStreak   int
	failErrStreak    int
	// Zero-action loop guard across ui_exec calls (intentionally NOT cleared by ui_reset).
	helpCalled       bool
	anyDriverAction  bool
	noActionStreak   int
	lastNoActionHash string
	// Lazy first-call OS-scoped playbook state (reset by ui_reset).
	guideInjected         bool
	guideBrowserInjected  bool
	guideComputerInjected bool
	prewarmDone           chan struct{}
	injectedAppHints      map[string]bool
	lastAppHintKey        string
	pendingAppHints       []string
	appHintPIDLookup      func(context.Context, int) (string, string, bool)
	features              computerconfig.UIFeatures
	saveReceipts          saveReceiptTracker
	ledger                uiStateLedger
	pauseGate             *pauseGate
	lastPauseRev          uint64
	onPauseResumed        func()
	// goos overrides runtime.GOOS in tests.
	goos string
}

// BindUI runs after the local driver bindings have been installed.
// Those bindings remain privately owned by Set for authorization and cleanup.
func (m *Manager) BindUI(ctx context.Context, spec provider.OperationSpec, identity mcpproxy.OperationIdentity, set *mcpproxy.Set) error {
	endpoints := set.ComputerEndpoints()
	if len(endpoints) == 0 {
		return nil
	}
	if !filepath.IsAbs(m.options.NodePath) {
		return errors.New("managed UI JavaScript runtime is unavailable")
	}
	ctx, cancel := context.WithCancel(ctx)
	u := &uiExecution{cancel: cancel, set: set, endpoints: map[string]mcpproxy.ToolEndpoint{}, catalogs: map[string][]tool{}, slot: make(chan struct{}, 1), blocked: map[string]bool{}, images: map[string]retainedImage{}, features: m.features(), goos: m.goos}
	if op := m.operationForIdentity(identity); op != nil && op.pauseGate != nil {
		u.pauseGate = op.pauseGate
		u.onPauseResumed = op.invalidateCuaSnapshotsAfterPause
	}
	for _, endpoint := range endpoints {
		if endpoint.Name != "computer" && endpoint.Name != "browser" {
			cancel()
			return errors.New("unexpected UI driver namespace")
		}
		u.endpoints[endpoint.Name] = endpoint
	}
	modules := filepath.Dir(filepath.Dir(filepath.Dir(m.options.PlaywrightEntry)))
	maxWall := 9 * time.Minute
	if u.pauseGate != nil {
		maxWall = 9*time.Minute + defaultMaxPauseBudget
	}
	engine, err := uiruntime.New(ctx, uiruntime.Options{NodePath: m.options.NodePath, QuickJSDirectory: filepath.Join(modules, "quickjs-wasi"), Platform: u.targetOS(), Features: uiFeatureFlagMap(u.features), Dispatch: u.dispatch, Limits: uiruntime.Limits{MaxWallTime: maxWall, MaxReturnedTextBytes: maxReturnedTextBytes}})
	if err != nil {
		cancel()
		return err
	}
	u.engine = engine
	server, err := openToolServerWithPauseGate(ctx, identity, unifiedUIToolsForOS(u.targetOS()), u.call, unifiedToolTimeout, u.pauseGate)
	if err != nil {
		return errors.Join(err, u.close())
	}
	u.server = server
	if err = set.PrivatizeComputerTools(identity, spec.PermissionReview); err != nil {
		return errors.Join(err, u.close())
	}
	bindingTimeout := unifiedToolTimeout
	if u.pauseGate != nil {
		bindingTimeout = unifiedToolTimeout + defaultMaxPauseBudget
	}
	if err = set.AddLocal(mcpproxy.LocalBinding{Name: "computer", URL: server.url, ToolNames: []string{"ui_exec", "ui_reset"}, WaitReady: server.waitReady, Close: u.close, Timeout: bindingTimeout}); err != nil {
		return errors.Join(err, u.close())
	}
	if u.features.BrowserFast {
		if _, hasBrowser := u.endpoints["browser"]; hasBrowser {
			if op := m.operationForIdentity(identity); op != nil {
				done := make(chan struct{})
				u.prewarmDone = done
				go func() {
					defer close(done)
					op.prewarmAgentBrowser(ctx)
				}()
			}
		}
	}
	return nil
}

func unifiedUITools() []tool {
	return unifiedUIToolsForOS(runtime.GOOS)
}

func unifiedUIToolsForOS(goos string) []tool {
	return []tool{
		{
			Name:        "ui_exec",
			Description: uiExecDescription(goos),
			InputSchema: schema(map[string]any{
				"code": map[string]any{"type": "string", "minLength": 1, "maxLength": 65536, "description": "Async JavaScript body. Put repeated decisions in a for loop: inspect v.text, stop on completion or ambiguity, derive values from that view, then assign each awaited action back to v. " +
					"Return what you read, e.g. return v (or extracted data). Do not yield between known stages. Single-step tasks need no loop."},
				"timeout_ms": map[string]any{"type": "integer", "minimum": minUIExecutionBudget.Milliseconds(), "maximum": 540000},
			}, "code"),
		},
		{Name: "ui_reset", Description: "Discard this Operation's persistent JavaScript state and image handles. Call it only after an image-budget note or when state holds values you no longer trust; it is not a finish step, so when the task is done answer the user without it. Does not close user apps, clear unknown action records, or replay actions. Re-read target state after resetting.", InputSchema: schema(map[string]any{})},
	}
}

var (
	leadingJSCommentsPattern = regexp.MustCompile(`^(?:\s*(?://[^\r\n\x{2028}\x{2029}]*|/\*[\s\S]*?\*/))+`)
	pureUIHelpReturnPattern  = regexp.MustCompile(`^return\s+(?:await\s+)?ui\.help\((?:\s*(?:'[A-Za-z0-9_.-]*'|"[A-Za-z0-9_.-]*")(?:\s*,\s*(?:'[A-Za-z0-9_.-]*'|"[A-Za-z0-9_.-]*"))?\s*)?\)\s*;?$`)
	pureUIHelpAwaitPattern   = regexp.MustCompile(`^await\s+ui\.help\((?:\s*(?:'[A-Za-z0-9_.-]*'|"[A-Za-z0-9_.-]*")(?:\s*,\s*(?:'[A-Za-z0-9_.-]*'|"[A-Za-z0-9_.-]*"))?\s*)?\)\s*;?(?:\s*return\s*;?)?$`)
	pureUIHelpBindingPattern = regexp.MustCompile(`^(?:const|let|var)\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*=\s*await\s+ui\.help\((?:\s*(?:'[A-Za-z0-9_.-]*'|"[A-Za-z0-9_.-]*")(?:\s*,\s*(?:'[A-Za-z0-9_.-]*'|"[A-Za-z0-9_.-]*"))?\s*)?\)\s*;?(?:\s*return\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*;?)?$`)
)

func isPureUIHelpScript(code string) bool {
	trimmed := strings.TrimSpace(leadingJSCommentsPattern.ReplaceAllString(code, ""))
	if pureUIHelpReturnPattern.MatchString(trimmed) || pureUIHelpAwaitPattern.MatchString(trimmed) {
		return true
	}
	if match := pureUIHelpBindingPattern.FindStringSubmatch(trimmed); match != nil {
		return match[2] == "" || match[1] == match[2]
	}
	return false
}

func outputHasRetainedImage(outputs []json.RawMessage) bool {
	for _, item := range outputs {
		if bytes.Contains(item, []byte(`"image_id"`)) {
			return true
		}
	}
	return false
}

func (u *uiExecution) targetOS() string {
	if u.goos != "" {
		return u.goos
	}
	return runtime.GOOS
}

func uiFeatureFlagMap(f computerconfig.UIFeatures) map[string]bool {
	return map[string]bool{
		"guide_v2":     f.GuideV2,
		"settle_v2":    f.SettleV2,
		"save_v2":      f.SaveV2,
		"ax_boost":     f.AXBoost,
		"browser_fast": f.BrowserFast,
		"mask":         f.Mask,
		"think_gears":  f.ThinkGears,
		"micro_prefix": f.MicroPrefix,
		"app_hints":    f.AppHints,
		"pip":          f.PiP,
	}
}

func (u *uiExecution) playbook() string {
	_, hasBrowser := u.endpoints["browser"]
	_, hasComputer := u.endpoints["computer"]
	if u.features.GuideV2 {
		return buildUIPlaybookV2WithAppHints(u.targetOS(), hasBrowser, hasComputer, u.features.AppHints)
	}
	return buildUIPlaybook(u.targetOS(), hasBrowser, hasComputer)
}

func (u *uiExecution) playbookForCall(receipts []uiDispatchReceipt) string {
	_, hasBrowser := u.endpoints["browser"]
	_, hasComputer := u.endpoints["computer"]
	if !u.features.GuideV2 {
		if u.guideInjected {
			return ""
		}
		u.guideInjected = true
		u.guideBrowserInjected = hasBrowser
		u.guideComputerInjected = hasComputer
		return u.playbook()
	}
	usedBrowser := false
	usedComputer := false
	for _, r := range receipts {
		switch r.Server {
		case "browser":
			usedBrowser = true
		case "computer":
			usedComputer = true
		}
	}
	if !u.guideInjected {
		u.guideInjected = true
		wantBrowser := hasBrowser
		wantComputer := hasComputer
		if usedBrowser && !usedComputer {
			wantComputer = false
		} else if usedComputer && !usedBrowser {
			wantBrowser = false
		}
		u.guideBrowserInjected = wantBrowser
		u.guideComputerInjected = wantComputer
		return buildUIPlaybookV2WithAppHints(u.targetOS(), wantBrowser, wantComputer, u.features.AppHints)
	}
	var extra []string
	if usedBrowser && hasBrowser && !u.guideBrowserInjected {
		u.guideBrowserInjected = true
		extra = append(extra, buildUIPlaybookSurfaceSection(u.targetOS(), "browser", u.features.AppHints))
	}
	if usedComputer && hasComputer && !u.guideComputerInjected {
		u.guideComputerInjected = true
		extra = append(extra, buildUIPlaybookSurfaceSection(u.targetOS(), "computer", u.features.AppHints))
	}
	return strings.Join(extra, "\n\n")
}

func (u *uiExecution) observeAppHint(ctx context.Context, callArgs, result json.RawMessage) {
	if !u.features.AppHints {
		return
	}
	resolver := u.appHintPIDLookup
	if resolver == nil {
		resolver = pidAppIdentity
	}
	canonicalID := extractCanonicalAppID(ctx, u.targetOS(), callArgs, result, resolver)
	if canonicalID == "" {
		return
	}
	key, hint, ok := lookupAppHint(u.targetOS(), canonicalID)
	if !ok {
		return
	}
	u.lastAppHintKey = key
	if u.injectedAppHints == nil {
		u.injectedAppHints = map[string]bool{}
	}
	if u.injectedAppHints[key] {
		return
	}
	u.injectedAppHints[key] = true
	u.pendingAppHints = append(u.pendingAppHints, hint)
}

func (u *uiExecution) call(ctx context.Context, name string, args json.RawMessage) (json.RawMessage, error) {
	if !u.set.ToolReviewerReady() {
		return nil, fmt.Errorf("UI action reviewer is not ready for this Operation: %w", errNotSent)
	}
	select {
	case u.slot <- struct{}{}:
		defer func() { <-u.slot }()
	default:
		return nil, fmt.Errorf("UI execution is busy; await the current call: %w", errNotSent)
	}
	if err := schedulingError(ctx); err != nil {
		return nil, err
	}
	if name == "ui_reset" {
		var empty struct{}
		if err := decodeUI(args, &empty); err != nil {
			return nil, err
		}
		if err := u.engine.Reset(ctx); err != nil {
			return nil, err
		}
		u.syncImageGeneration(u.engine.Generation(), false)
		u.guideInjected = false
		u.guideBrowserInjected = false
		u.guideComputerInjected = false
		u.injectedAppHints = nil
		u.lastAppHintKey = ""
		u.pendingAppHints = nil
		u.saveReceipts.Reset()
		u.ledger.Reset()
		return uiTextResult(map[string]any{"reset": true, "generation": u.engine.Generation(), "unknown_actions": u.unknown}), nil
	}
	if name != "ui_exec" {
		return nil, errors.New("unknown UI entry")
	}
	var input struct {
		Code      string `json:"code"`
		TimeoutMS *int64 `json:"timeout_ms"`
	}
	if err := decodeUI(args, &input); err != nil {
		return nil, err
	}
	if len(input.Code) == 0 || len(input.Code) > 65536 {
		return nil, errors.New("UI code must contain 1 to 65536 bytes")
	}
	codeHash := hashNormalizedCode(input.Code)
	if u.failPairStreak >= 2 && codeHash == u.lastFailCodeHash {
		return u.loopGuardReply("UI_LOOP_GUARD: this exact script already failed identically " + strconv.Itoa(u.failPairStreak) + " times in a row (calling ui_reset does not fix script or target errors). Stop retrying the same script; inspect ui.help(), read fresh state, try a different route, or report the blocker to the user."), nil
	}
	allowHelpLookup := isPureUIHelpScript(input.Code)
	if !allowHelpLookup && ((!u.anyDriverAction && u.noActionStreak >= 3) || (u.noActionStreak >= 5) || (u.noActionStreak >= 2 && codeHash == u.lastNoActionHash)) {
		return u.loopGuardReply("UI_LOOP_GUARD: ui_exec was called " + strconv.Itoa(u.noActionStreak) + " times in a row with zero browser or desktop actions. ui_exec cannot send chat messages, ask-user cards, or run shell/teamhub commands. Stop calling ui_exec; use bash/teamhub or reply directly to the user."), nil
	}
	budget := 165 * time.Second
	if input.TimeoutMS != nil {
		if *input.TimeoutMS < minUIExecutionBudget.Milliseconds() || *input.TimeoutMS > (9*time.Minute).Milliseconds() {
			return nil, fmt.Errorf("UI execution budget timeout_ms=%d is outside the allowed range (%d..%d ms); omit timeout_ms to use the default 165000 ms", *input.TimeoutMS, minUIExecutionBudget.Milliseconds(), (9 * time.Minute).Milliseconds())
		}
		// Add the internal dispatch reserve so a caller requesting e.g. 10000 ms
		// receives the full requested script time before dispatch stops.
		budget = min(time.Duration(*input.TimeoutMS)*time.Millisecond+uiDispatchReserve, 9*time.Minute)
	}
	ctx, cancel := pauseAwareBudgetContext(ctx, budget, defaultMaxPauseBudget, u.pauseGate)
	defer cancel()
	scheduling, stop := schedulingContext(ctx)
	defer stop()
	u.receipts = nil
	u.pendingAppHints = nil
	u.helpCalled = false
	u.driverFailed = false
	u.lastDriverErr = nil
	u.lastDriverCode = ""
	u.lastDriverOccluder = nil
	u.browserDispatched = false
	u.visualTransformed = false
	u.lastResults = map[string]json.RawMessage{}
	u.syncImageGeneration(u.engine.Generation(), false)
	result, err := u.engine.Exec(ctx, scheduling, input.Code)
	defer func() {
		u.syncImageGeneration(u.engine.Generation(), !u.browserDispatched && u.viewportDelivered)
	}()
	if len(u.receipts) > 0 {
		u.anyDriverAction = true
	}
	hasRetainedImage := outputHasRetainedImage(result.Output) || u.visualTransformed
	isPureHelp := u.helpCalled && isPureUIHelpScript(input.Code)
	// console.log() and plain-text ui.emit() populate result.Output without
	// executing any browser/desktop action; only driver receipts, retained
	// image handles, or pure ui.help() calls count as non-zero-action work.
	isZeroAction := err == nil && len(u.receipts) == 0 && !isPureHelp && !hasRetainedImage
	if isZeroAction {
		u.noActionStreak++
		sameNoAction := u.noActionStreak >= 2 && codeHash == u.lastNoActionHash
		u.lastNoActionHash = codeHash
		haltNoAction := (!u.anyDriverAction && u.noActionStreak >= 3) || u.noActionStreak >= 5
		hardNoAction := (!u.anyDriverAction && u.noActionStreak >= 2) || u.noActionStreak >= 4 || sameNoAction
		if haltNoAction {
			err = errors.New("UI_LOOP_GUARD: ui_exec was called " + strconv.Itoa(u.noActionStreak) + " times in a row with zero browser or desktop actions. ui_exec only automates live browsers (ui.page) or desktop windows (ui.app/ui.window/ui.computer). Stop calling ui_exec with no-op scripts; perform a UI action or reply directly to the user.")
		} else if hardNoAction {
			err = errors.New("UI_NO_ACTION: script ran 0 browser/desktop actions; ui_exec only automates live browsers (ui.page) or desktop windows (ui.app/ui.window/ui.computer) and cannot send chat messages or ask-user cards; perform a UI action or reply directly to the user")
		}
	} else if len(u.receipts) > 0 || hasRetainedImage {
		u.noActionStreak = 0
		u.lastNoActionHash = ""
	}
	summary := map[string]any{"generation": result.Generation, "value": result.Value, "receipts": u.receipts}
	if isZeroAction && err == nil {
		summary["note"] = "This script ran 0 browser/desktop actions. Call a ui.app/ui.window/ui.page action or reply directly in chat."
	}
	if !(isZeroAction && err != nil) {
		if guide := u.playbookForCall(u.receipts); guide != "" {
			summary["ui_guide"] = guide
		}
	}
	if u.features.AppHints && len(u.pendingAppHints) > 0 {
		summary["app_hint"] = strings.Join(u.pendingAppHints, "\n")
	}
	if len(u.unknown) > 0 {
		summary["unknown_actions"] = u.unknown
	}
	stateReset := false
	if current := u.engine.Generation(); current != result.Generation {
		stateReset = true
		summary["state_reset"] = true
		summary["current_generation"] = current
	}
	if err != nil {
		// Only count deterministic script failures toward loop guard; transient
		// driver errors, timeouts, busy locks, or cancellations must remain retryable.
		isTransient := u.driverFailed || errors.Is(err, context.DeadlineExceeded) || errors.Is(err, context.Canceled)
		if !isTransient {
			errSig := normalizeUIErrorSignature(err.Error())
			if codeHash == u.lastFailCodeHash && errSig == u.lastFailErrSig {
				u.failPairStreak++
			} else {
				u.lastFailCodeHash = codeHash
				u.failPairStreak = 1
			}
			if errSig == u.lastFailErrSig {
				u.failErrStreak++
			} else {
				u.lastFailErrSig = errSig
				u.failErrStreak = 1
			}
		}
		summary["error"] = err.Error()
		strippedErrMsg := stripAutoViewContext(err.Error())
		errCode := ""
		var errOccluder json.RawMessage
		classErr := err
		trustedExpectation := normalizeBoundedExpectation(result.Expectation)
		hasTrustedExpectation := len(trustedExpectation) > 0
		if hasTrustedExpectation {
			errCode = "COMPUTER_EXPECTATION_FAILED"
		} else if u.driverFailed && u.lastDriverErr != nil {
			driverMsg := strings.TrimSpace(u.lastDriverErr.Error())
			if driverMsg != "" && strings.Contains(strippedErrMsg, driverMsg) {
				classErr = u.lastDriverErr
				errCode = u.lastDriverCode
				errOccluder = u.lastDriverOccluder
			}
		}
		if errCode == "" {
			extracted := extractUIErrorCode(strippedErrMsg)
			// Only the runtime's private expectation payload may establish
			// COMPUTER_EXPECTATION_FAILED; plain guest throws keep generic error attribution.
			if extracted != "COMPUTER_EXPECTATION_FAILED" {
				errCode = extracted
			}
		}
		if errCode == "" && isUnknownActionError(classErr) {
			errCode = "COMPUTER_ACTION_UNKNOWN"
		}
		summary["escalation"] = classifyUIEscalation(classErr, errCode)
		if errCode != "" {
			summary["error_code"] = errCode
		}
		if errCode == "COMPUTER_TARGET_OCCLUDED" && len(errOccluder) > 0 {
			summary["occluder"] = json.RawMessage(errOccluder)
		}
		if hasTrustedExpectation {
			summary["expectation"] = trustedExpectation
		}
		summary["last_results"] = compactLastResults(u.lastResults, hasTrustedExpectation)
		// A failed driver call, catalog miss, expectation mismatch, UI_NO_ACTION, or
		// UI_LOOP_GUARD carries its own guidance; only a JavaScript runtime throw gets
		// the concise script-fix hint.
		if !u.driverFailed && errCode != "UI_NO_ACTION" && errCode != "UI_LOOP_GUARD" && errCode != "COMPUTER_KEYS_REFUSED" && errCode != "COMPUTER_EXPECTATION_FAILED" && !strings.Contains(strippedErrMsg, uiMethodUnavailablePrefix) {
			if stateReset {
				summary["hint"] = "The script threw a JS error (not an OS permission problem or site block), and state was already reset—do not call ui_reset. Helpers: ui.page(url?) for browsers; ui.app(name) or ui.window(pid,window_id).observe() for desktop apps; ui.help() for schemas. Confirmed receipts already ran."
			} else {
				summary["hint"] = "The script threw a JS error (not an OS permission problem or site block); state and window caches were preserved—do not call ui_reset unless you want to clear state. Helpers: ui.page(url?) for browsers; ui.app(name) or ui.window(pid,window_id).observe() for desktop apps; ui.help() for schemas. Confirmed receipts already ran."
			}
		}
		if !isTransient && (u.failPairStreak >= 2 || u.failErrStreak >= 3) {
			summary["loop_warning"] = fmt.Sprintf("UI_LOOP_GUARD warning: repeated failure detected (%d identical script+error failures, %d identical error signatures). Do not retry the same code or call ui_reset; change your approach, call ui.help(), or report the blocker.", u.failPairStreak, u.failErrStreak)
		}
	} else {
		u.lastFailCodeHash = ""
		u.lastFailErrSig = ""
		u.failPairStreak = 0
		u.failErrStreak = 0
	}
	content := []json.RawMessage{}
	expandedBytes := 0
	hasImage := false
	deliveredViewport := false
	deliveredViewportFull := false
	var deliveredViewportRects []image.Rectangle
	lastWindow := u.delivered
	emittedTextBytes := 0
	expand := func(outputs []json.RawMessage) bool {
		for _, output := range outputs {
			var outputHasImage bool
			candidate := lastWindow
			parts, expandErr := u.expandContent(output, 0, &outputHasImage, &deliveredViewport, &deliveredViewportFull, &deliveredViewportRects, &candidate, &emittedTextBytes)
			for _, part := range parts {
				expandedBytes += len(part)
			}
			if expandedBytes > maxMCPBytes/2 {
				expandErr = errors.New("UI expanded output exceeds its byte limit")
			}
			if expandErr != nil {
				err = errors.Join(err, expandErr)
				summary["error"] = err.Error()
				if _, hasEscalation := summary["escalation"]; !hasEscalation {
					summary["escalation"] = classifyUIEscalation(err, extractUIErrorCode(err.Error()))
				}
				return false
			}
			lastWindow = candidate
			content = append(content, parts...)
			hasImage = hasImage || outputHasImage
		}
		return true
	}
	// Notes and emitted text do not stand in for a returned screenshot: when
	// the script selected no image, the ones in its returned observation go.
	if expand(result.Output) && !hasImage {
		expand(u.returnedImages(result.Value))
	}
	// A returned string or observation object reads poorly once escaped inside
	// the summary JSON (and observation objects duplicate v.text inside content),
	// so the model gets the text verbatim before the summary and redundant copies
	// are stripped from the JSON value.
	shown := summary
	var value string
	if bytes.HasPrefix(result.Value, []byte(`"`)) && json.Unmarshal(result.Value, &value) == nil {
		capped := capReturnedText(value, maxReturnedTextBytes)
		plain, _ := json.Marshal(map[string]string{"type": "text", "text": capped})
		content = append(content, plain)
		if capped != value {
			summary["value"] = capped
		}
		shown = maps.Clone(summary)
		shown["value"] = "returned text shown above"
	} else if obsText, dedupVal, shownVal, ok := compactReturnedObservation(result.Value); ok {
		plain, _ := json.Marshal(map[string]string{"type": "text", "text": obsText})
		content = append(content, plain)
		summary["value"] = dedupVal
		shown = maps.Clone(summary)
		shown["value"] = shownVal
	} else if obsText, dedupVal, shownVal, ok := compactReturnedSoftExpect(result.Value); ok {
		plain, _ := json.Marshal(map[string]string{"type": "text", "text": obsText})
		content = append(content, plain)
		summary["value"] = dedupVal
		shown = maps.Clone(summary)
		shown["value"] = shownVal
	}
	if u.features.Mask {
		if ledgerBlock := u.ledger.FormatBlock(u.saveReceipts.LastVerified()); ledgerBlock != "" {
			summary["ui_state_ledger"] = ledgerBlock
			if shown != nil {
				shown["ui_state_ledger"] = ledgerBlock
			}
		}
	}
	encoded, _ := marshalJSONNoEscapeHTML(shown)
	text, _ := marshalJSONNoEscapeHTML(map[string]string{"type": "text", "text": string(encoded)})
	content = append(content, text)
	reply := map[string]any{"isError": err != nil, "content": content}
	// Codex gives the model structuredContent in place of content, which
	// drops the image parts. The last text part carries the same summary.
	if !hasImage {
		reply["structuredContent"] = summary
	}
	encodedReply, encodeErr := marshalJSONNoEscapeHTML(reply)
	if encodeErr == nil && err == nil {
		u.delivered = lastWindow
		if deliveredViewport {
			u.viewportDelivered = true
			u.viewportDeliveredFull = deliveredViewportFull
			u.viewportDeliveredRects = deliveredViewportRects
		}
	} else {
		if u.browserDispatched {
			u.viewportObservation = ""
			u.viewportDelivered = false
			u.viewportDeliveredFull = false
			u.viewportDeliveredRects = nil
		}
		if hasImage {
			// A partial error response cannot establish which frames were shown.
			u.delivered = deliveredWindowFrame{}
		}
	}
	u.viewportImageIDs = nil
	return encodedReply, encodeErr
}

func decodeUI[T any](data []byte, result *T) error {
	decoder := json.NewDecoder(bytes.NewReader(data))
	decoder.DisallowUnknownFields()
	if err := decoder.Decode(result); err != nil {
		return err
	}
	if decoder.Decode(new(any)) != io.EOF {
		return errors.New("trailing UI protocol data")
	}
	return nil
}

// compactReturnedObservation detects a returned ui.window()/ui.page() view
// object carrying both a content array and a non-empty text summary, strips
// duplicate text parts already included in text, and returns the verbatim text
// alongside deduplicated summary and shown JSON values.
func compactReturnedObservation(raw json.RawMessage) (obsText string, dedupVal, shownVal json.RawMessage, ok bool) {
	return compactReturnedObservationWithCap(raw, maxReturnedTextBytes, false, false)
}

func compactReturnedObservationWithCap(raw json.RawMessage, limit int, strictCap, redactSensitive bool) (obsText string, dedupVal, shownVal json.RawMessage, ok bool) {
	if !bytes.HasPrefix(raw, []byte("{")) {
		return "", nil, nil, false
	}
	var obj map[string]json.RawMessage
	if json.Unmarshal(raw, &obj) != nil {
		return "", nil, nil, false
	}
	rawText, hasText := obj["text"]
	if !hasText || json.Unmarshal(rawText, &obsText) != nil || obsText == "" {
		return "", nil, nil, false
	}
	rawContent, hasContent := obj["content"]
	_, hasMeta := obj["_meta"]
	_, hasWindow := obj["window_id"]
	_, hasURL := obj["url"]
	if !hasContent && !hasMeta && !hasWindow && !hasURL && len(obj) != 1 {
		return "", nil, nil, false
	}
	forceFocused := redactSensitive && hasFocusedSensitiveDesktopRowText(obsText)
	effectiveText := obsText
	if redactSensitive {
		effectiveText = redactSensitiveSnapshotTextWithFocus(effectiveText, forceFocused)
	}
	var cappedText string
	if strictCap {
		cappedText = capReturnedTextStrict(effectiveText, limit)
	} else {
		cappedText = capReturnedText(effectiveText, limit)
	}
	dedupObj := maps.Clone(obj)
	if cappedText != obsText {
		dedupObj["text"], _ = marshalJSONNoEscapeHTML(cappedText)
	}
	if hasContent {
		var parts []json.RawMessage
		if json.Unmarshal(rawContent, &parts) != nil {
			return "", nil, nil, false
		}
		kept := make([]json.RawMessage, 0, len(parts))
		for _, part := range parts {
			var textPart struct {
				Type string `json:"type"`
				Text string `json:"text"`
			}
			if json.Unmarshal(part, &textPart) == nil && textPart.Type == "text" && textPart.Text != "" {
				partText := textPart.Text
				if redactSensitive {
					partText = redactSensitiveSnapshotTextWithFocus(partText, forceFocused)
				}
				if strings.Contains(obsText, textPart.Text) || strings.Contains(effectiveText, partText) {
					continue
				}
				if partText != textPart.Text {
					if enc, err := marshalJSONNoEscapeHTML(map[string]string{"type": "text", "text": partText}); err == nil {
						kept = append(kept, enc)
						continue
					}
				}
			}
			kept = append(kept, part)
		}
		if len(kept) == 0 {
			delete(dedupObj, "content")
		} else {
			dedupObj["content"], _ = marshalJSONNoEscapeHTML(kept)
		}
	}
	if redactSensitive {
		if rawSC, hasSC := dedupObj["structuredContent"]; hasSC {
			var scObj map[string]any
			if json.Unmarshal(rawSC, &scObj) == nil && scObj != nil {
				if _, changed := redactSensitiveAnyValue(scObj, false, forceFocused); changed {
					if encSC, err := marshalJSONNoEscapeHTML(scObj); err == nil {
						dedupObj["structuredContent"] = encSC
					}
				}
			}
		}
		if rawMeta, hasMeta := dedupObj["_meta"]; hasMeta {
			var metaObj map[string]any
			if json.Unmarshal(rawMeta, &metaObj) == nil && metaObj != nil {
				if redactSensitiveMetaMap(metaObj, forceFocused) {
					if len(metaObj) == 0 {
						delete(dedupObj, "_meta")
					} else if encMeta, err := marshalJSONNoEscapeHTML(metaObj); err == nil {
						dedupObj["_meta"] = encMeta
					}
				}
			}
		}
	}
	dedupEncoded, err := marshalJSONNoEscapeHTML(dedupObj)
	if err != nil {
		return "", nil, nil, false
	}
	shownObj := maps.Clone(dedupObj)
	shownObj["text"] = json.RawMessage(`"returned text shown above"`)
	shownEncoded, err := marshalJSONNoEscapeHTML(shownObj)
	if err != nil {
		return "", nil, nil, false
	}
	return cappedText, json.RawMessage(dedupEncoded), json.RawMessage(shownEncoded), true
}

func marshalJSONNoEscapeHTML(v any) ([]byte, error) {
	var buf bytes.Buffer
	enc := json.NewEncoder(&buf)
	enc.SetEscapeHTML(false)
	if err := enc.Encode(v); err != nil {
		return nil, err
	}
	return bytes.TrimSuffix(buf.Bytes(), []byte("\n")), nil
}

// normalizeBoundedExpectation validates result.Expectation as a JSON object and
// guarantees the final UTF-8 JSON encoding stays within 4096 bytes, falling back
// to a minimal truncated diagnostic object instead of dropping the field.
func normalizeBoundedExpectation(raw json.RawMessage) json.RawMessage {
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 || !bytes.HasPrefix(trimmed, []byte("{")) || !json.Valid(trimmed) {
		return nil
	}
	var parsed map[string]any
	if err := json.Unmarshal(trimmed, &parsed); err != nil || parsed == nil {
		return nil
	}
	if encoded, err := marshalJSONNoEscapeHTML(parsed); err == nil && len(encoded) <= 4096 {
		return json.RawMessage(encoded)
	}
	minimal := map[string]any{
		"expected":  map[string]any{"truncated": true},
		"actual":    map[string]any{"truncated": true},
		"diff":      []map[string]any{{"field": "expect", "expected": "[truncated]", "actual": "[truncated]"}},
		"alerts":    []string{},
		"truncated": true,
	}
	if elapsed, ok := parsed["elapsed_ms"]; ok {
		minimal["elapsed_ms"] = elapsed
	}
	encoded, err := marshalJSONNoEscapeHTML(minimal)
	if err != nil || len(encoded) > 4096 {
		return json.RawMessage(`{"expected":{"truncated":true},"actual":{"truncated":true},"diff":[],"alerts":[],"truncated":true}`)
	}
	return json.RawMessage(encoded)
}

// compactReturnedSoftExpect detects a returned {ok, view, expected, ...} soft
// expect result and applies the same 12 KiB output cap and text deduplication
// to nested view.text that top-level returned views receive.
func compactReturnedSoftExpect(raw json.RawMessage) (obsText string, dedupVal, shownVal json.RawMessage, ok bool) {
	if !bytes.HasPrefix(bytes.TrimSpace(raw), []byte("{")) {
		return "", nil, nil, false
	}
	var obj map[string]json.RawMessage
	if json.Unmarshal(raw, &obj) != nil {
		return "", nil, nil, false
	}
	var okFlag bool
	rawOK, hasOK := obj["ok"]
	rawView, hasView := obj["view"]
	_, hasExpected := obj["expected"]
	if !hasOK || !hasView || !hasExpected || json.Unmarshal(rawOK, &okFlag) != nil {
		return "", nil, nil, false
	}
	viewText, dedupView, shownView, matched := compactReturnedObservationWithCap(rawView, maxReturnedTextBytes, true, !okFlag)
	if !matched {
		return "", nil, nil, false
	}
	dedupObj := maps.Clone(obj)
	dedupObj["view"] = dedupView
	dedupEncoded, err := marshalJSONNoEscapeHTML(dedupObj)
	if err != nil {
		return "", nil, nil, false
	}
	shownObj := maps.Clone(obj)
	shownObj["view"] = shownView
	shownEncoded, err := marshalJSONNoEscapeHTML(shownObj)
	if err != nil {
		return "", nil, nil, false
	}
	return viewText, json.RawMessage(dedupEncoded), json.RawMessage(shownEncoded), true
}

func isWindowTreeText(text string) bool {
	return strings.HasPrefix(text, "window_id=") || strings.HasPrefix(text, `Window "`)
}

func isHighPriorityMiddleTreeLine(line string) bool {
	return strings.Contains(line, "[focused]") ||
		strings.Contains(line, "[selected]") ||
		strings.Contains(line, "[checked]") ||
		strings.Contains(line, "[expanded]") ||
		strings.Contains(line, "[active]") ||
		strings.Contains(line, "[default]") ||
		strings.Contains(line, " focused ") ||
		strings.Contains(line, " focused]") ||
		strings.Contains(line, " selected ") ||
		strings.Contains(line, " selected]") ||
		strings.Contains(line, "(focused") ||
		strings.Contains(line, "(selected") ||
		strings.Contains(line, "(checked") ||
		strings.Contains(line, "(expanded") ||
		strings.Contains(line, "(active") ||
		strings.Contains(line, "(default") ||
		strings.Contains(line, "id=OKButton") ||
		strings.Contains(line, "id=CancelButton") ||
		strings.Contains(line, "id=NewFolderButton") ||
		strings.Contains(line, "id=saveAsNameTextField") ||
		strings.Contains(line, "id=PathTextField") ||
		strings.Contains(line, "AXSheet") ||
		strings.Contains(line, "AXDefaultButton") ||
		strings.Contains(line, `AXButton "Save`) ||
		strings.Contains(line, `AXButton "Export`) ||
		strings.Contains(line, `AXButton "Replace"`) ||
		strings.Contains(line, `AXButton "Cancel"`) ||
		strings.Contains(line, `AXButton "New Folder"`) ||
		strings.Contains(line, `Edit "File name`) ||
		strings.Contains(line, `Button "Save"`)
}

func isImportantMiddleTreeLine(line string) bool {
	return isHighPriorityMiddleTreeLine(line) ||
		strings.Contains(line, "AXTextField") ||
		strings.Contains(line, "AXComboBox")
}

// compactWindowTreeText keeps the window header and leading controls, high-signal
// middle lines (focused/selected/editable/sheet controls), and the trailing footer
// controls (such as Save/Cancel/New Folder buttons) when a native AX/UIA tree
// exceeds limit, folding only repetitive middle rows.
func compactWindowTreeText(text string, limit int) string {
	lines := strings.Split(text, "\n")
	if len(lines) < 12 {
		return ""
	}
	const markerReserve = 180
	contentBudget := limit - markerReserve
	if contentBudget < 512 {
		return ""
	}
	headBudget := (contentBudget * 56) / 100
	tailBudget := (contentBudget * 30) / 100
	midBudget := contentBudget - headBudget - tailBudget

	headEnd := 0
	headBytes := 0
	for headEnd < len(lines) {
		add := len(lines[headEnd]) + 1
		if headBytes+add > headBudget {
			break
		}
		headBytes += add
		headEnd++
	}
	if headEnd == 0 {
		return ""
	}

	tailStart := len(lines)
	tailBytes := 0
	for tailStart > headEnd {
		add := len(lines[tailStart-1]) + 1
		if tailBytes+add > tailBudget {
			break
		}
		tailBytes += add
		tailStart--
	}
	if tailStart == len(lines) || tailStart <= headEnd+2 {
		return ""
	}

	keepFlags := make([]bool, tailStart-headEnd)
	midBytes := 0
	// Pass 1 reserves midBudget for stateful/dialog/action lines so long runs
	// of ordinary AXTextField file rows cannot starve OKButton or selected rows.
	for i := headEnd; i < tailStart; i++ {
		line := lines[i]
		if isHighPriorityMiddleTreeLine(line) && midBytes+len(line)+1 <= midBudget {
			keepFlags[i-headEnd] = true
			midBytes += len(line) + 1
		}
	}
	for i := headEnd; i < tailStart; i++ {
		if keepFlags[i-headEnd] {
			continue
		}
		line := lines[i]
		if isImportantMiddleTreeLine(line) && midBytes+len(line)+1 <= midBudget {
			keepFlags[i-headEnd] = true
			midBytes += len(line) + 1
		}
	}
	var midKeep []string
	omittedLines := 0
	omittedBytes := 0
	for i := headEnd; i < tailStart; i++ {
		line := lines[i]
		if keepFlags[i-headEnd] {
			midKeep = append(midKeep, line)
			continue
		}
		omittedLines++
		omittedBytes += len(line) + 1
	}
	if omittedLines == 0 {
		return ""
	}

	var out strings.Builder
	out.Grow(limit)
	for i := 0; i < headEnd; i++ {
		if i > 0 {
			out.WriteByte('\n')
		}
		out.WriteString(lines[i])
	}
	fmt.Fprintf(&out, "\n...(truncated %d middle bytes across %d lines; tail controls preserved below; inspect deeper lines via v.text inside ui_exec)", omittedBytes, omittedLines)
	for _, line := range midKeep {
		out.WriteByte('\n')
		out.WriteString(line)
	}
	for i := tailStart; i < len(lines); i++ {
		out.WriteByte('\n')
		out.WriteString(lines[i])
	}
	if out.Len() > limit {
		return ""
	}
	return out.String()
}

func capReturnedText(text string, limit int) string {
	if limit <= 0 || len(text) <= limit {
		return text
	}
	if limit >= 1024 && isWindowTreeText(text) {
		if compacted := compactWindowTreeText(text, limit); compacted != "" {
			return compacted
		}
	}
	cut := limit
	for cut > 0 && !utf8.RuneStart(text[cut]) {
		cut--
	}
	if nl := strings.LastIndexByte(text[:cut], '\n'); nl > limit/2 {
		cut = nl
	}
	return text[:cut] + fmt.Sprintf("\n...(truncated %d bytes; inspect deeper lines via v.text inside ui_exec)", len(text)-cut)
}

// capReturnedTextStrict guarantees the returned string including its truncation
// notice fits within limit UTF-8 bytes.
func capReturnedTextStrict(text string, limit int) string {
	if limit <= 0 || len(text) <= limit {
		return text
	}
	if limit >= 1024 && isWindowTreeText(text) {
		if compacted := compactWindowTreeText(text, limit); compacted != "" && len(compacted) <= limit {
			return compacted
		}
	}
	suffixFor := func(omitted int) string {
		return fmt.Sprintf("\n...(truncated %d bytes; inspect deeper lines via v.text inside ui_exec)", omitted)
	}
	maxSuffix := len(suffixFor(len(text)))
	bodyLimit := limit - maxSuffix
	if bodyLimit <= 0 {
		cut := limit
		for cut > 0 && !utf8.RuneStart(text[cut]) {
			cut--
		}
		return text[:cut]
	}
	cut := bodyLimit
	for cut > 0 && !utf8.RuneStart(text[cut]) {
		cut--
	}
	if nl := strings.LastIndexByte(text[:cut], '\n'); nl > bodyLimit/2 {
		cut = nl
	}
	suffix := suffixFor(len(text) - cut)
	for cut > 0 && cut+len(suffix) > limit {
		cut--
		for cut > 0 && !utf8.RuneStart(text[cut]) {
			cut--
		}
		suffix = suffixFor(len(text) - cut)
	}
	return text[:cut] + suffix
}

var (
	uiSensitiveFieldPattern  = regexp.MustCompile(`(?i)\b(?:password|passwd|passcode|secret|otp|pin|cvv|cvc|token|api[\s_-]?key|access[\s_-]?key|private[\s_-]?key|auth[\s_-]?key|credit[\s_-]?card|card[\s_-]?number|security[\s_-]?code|ssn|credentials?|axsecuretextfield|password\s+text)\b`)
	uiQuotedStringPattern    = regexp.MustCompile(`"(?:[^"\\]|\\.)*"`)
	uiSingleQuotedListItem   = regexp.MustCompile(`^(\s*-\s+)'(?:[^']|'')*'(\s*)$`)
	uiFocusedAttrPattern     = regexp.MustCompile(`(?i)(?:\(|\[)[^)\]]*\bfocused\b[^)\]]*(?:\)|\])`)
	uiDesktopEqValPattern    = regexp.MustCompile(`(\s=\s+)("(?:[^"\\]|\\.)*"|[^\s()\[\]]+)`)
	uiDesktopAttrValPattern  = regexp.MustCompile(`(\bvalue=)("(?:[^"\\]|\\.)*"|[^\s\]]+)`)
	uiDesktopRowHeaderPrefix = regexp.MustCompile(`^(\s*(?:[-+~]\s+)?\[\d+\]\*?\s+[^\s"=(\[\]]+(?:\s+(?:menu\s+item|button|box|item|tab|bar|cell|text))?)(?:\s+("(?:[^"\\]|\\.)*"))?`)
)

func redactPageLineScalar(line string) string {
	indent := 0
	for indent < len(line) && line[indent] == ' ' {
		indent++
	}
	prefix := line[:indent]
	body := line[indent:]
	if !strings.HasPrefix(body, "- ") {
		return line
	}
	if strings.HasPrefix(body, "- '") {
		idx := 3
		for idx < len(body) {
			if body[idx] == '\'' {
				if idx+1 < len(body) && body[idx+1] == '\'' {
					idx += 2
					continue
				}
				break
			}
			idx++
		}
		if idx+1 < len(body) && body[idx+1] == ':' && strings.TrimSpace(body[idx+2:]) != "" {
			return prefix + body[:idx+2] + " [redacted]"
		}
		return line
	}
	inQuotes := false
	esc := false
	brackets := 0
	for i := 2; i < len(body); i++ {
		ch := body[i]
		if esc {
			esc = false
			continue
		}
		if inQuotes {
			if ch == '\\' {
				esc = true
			} else if ch == '"' {
				inQuotes = false
			}
			continue
		}
		switch ch {
		case '"':
			inQuotes = true
		case '[':
			brackets++
		case ']':
			if brackets > 0 {
				brackets--
			}
		case ':':
			if brackets == 0 && strings.TrimSpace(body[i+1:]) != "" {
				return prefix + body[:i+1] + " [redacted]"
			}
			if brackets == 0 {
				return line
			}
		}
	}
	return line
}

func pageLineHeaderBeforeColon(trimmed string) string {
	if !strings.HasPrefix(trimmed, "- ") {
		return ""
	}
	body := trimmed[2:]
	if strings.HasPrefix(body, "'") {
		idx := 1
		for idx < len(body) {
			if body[idx] == '\'' {
				if idx+1 < len(body) && body[idx+1] == '\'' {
					idx += 2
					continue
				}
				return body[1:idx]
			}
			idx++
		}
		return body
	}
	inQuotes := false
	esc := false
	brackets := 0
	for i := 0; i < len(body); i++ {
		ch := body[i]
		if esc {
			esc = false
			continue
		}
		if inQuotes {
			if ch == '\\' {
				esc = true
			} else if ch == '"' {
				inQuotes = false
			}
			continue
		}
		switch ch {
		case '"':
			inQuotes = true
		case '[':
			brackets++
		case ']':
			if brackets > 0 {
				brackets--
			}
		case ':':
			if brackets == 0 {
				return body[:i]
			}
		}
	}
	return body
}

func redactSensitiveJSONObjectMap(obj map[string]any, force, forceFocused bool) bool {
	changed := false
	role, _ := obj["role"].(string)
	name, _ := obj["name"].(string)
	label, _ := obj["label"].(string)
	desc, _ := obj["description"].(string)
	id, _ := obj["id"].(string)
	winTitle, _ := obj["window"].(string)
	title, _ := obj["title"].(string)
	sens := force || uiSensitiveFieldPattern.MatchString(role+" "+name+" "+label+" "+desc+" "+id)
	if sens {
		for _, field := range []string{"value", "text_tail", "text"} {
			if s, ok := obj[field].(string); ok && s != "" && s != "[redacted]" {
				obj[field] = "[redacted]"
				changed = true
			}
		}
	}
	winSens := force || uiSensitiveFieldPattern.MatchString(winTitle+" "+title)
	if focused, ok := obj["focused"].(map[string]any); ok {
		if redactSensitiveJSONObjectMap(focused, winSens || forceFocused, false) {
			changed = true
		}
	}
	if elements, ok := obj["elements"].([]any); ok {
		for _, item := range elements {
			if elem, ok := item.(map[string]any); ok {
				if redactSensitiveJSONObjectMap(elem, winSens, false) {
					changed = true
				}
			}
		}
	}
	return changed
}

func hasFocusedSensitiveDesktopRowText(text string) bool {
	if text == "" || strings.Contains(text, "### Snapshot") || strings.Contains(text, "[ref=") {
		return false
	}
	for _, line := range strings.Split(strings.ReplaceAll(text, "\r\n", "\n"), "\n") {
		if uiFocusedAttrPattern.MatchString(line) && uiDesktopRowHeaderPrefix.MatchString(line) && uiSensitiveFieldPattern.MatchString(line) {
			return true
		}
	}
	return false
}

func redactSensitiveSnapshotText(text string) string {
	return redactSensitiveSnapshotTextWithFocus(text, false)
}

func redactSensitiveSnapshotTextWithFocus(text string, forceFocused bool) string {
	if text == "" {
		return text
	}
	lines := strings.Split(strings.ReplaceAll(text, "\r\n", "\n"), "\n")
	sensitiveIndent := -1
	isPage := strings.Contains(text, "### Snapshot") || strings.Contains(text, "[ref=")
	hasFocusedSensitiveRow := forceFocused || (!isPage && hasFocusedSensitiveDesktopRowText(text))
	for i, line := range lines {
		trimmed := strings.TrimSpace(line)
		if strings.HasPrefix(trimmed, "{") && strings.HasSuffix(trimmed, "}") {
			var obj map[string]any
			if json.Unmarshal([]byte(trimmed), &obj) == nil && obj != nil {
				if redactSensitiveJSONObjectMap(obj, false, hasFocusedSensitiveRow) {
					if enc, err := marshalJSONNoEscapeHTML(obj); err == nil {
						lines[i] = string(enc)
					}
				}
			}
			continue
		}
		indent := 0
		for indent < len(line) && line[indent] == ' ' {
			indent++
		}
		if sensitiveIndent >= 0 && trimmed != "" && indent <= sensitiveIndent {
			sensitiveIndent = -1
		}
		if isPage {
			if sensitiveIndent >= 0 {
				redacted := redactPageLineScalar(line)
				redacted = uiQuotedStringPattern.ReplaceAllString(redacted, `"[redacted]"`)
				redacted = uiSingleQuotedListItem.ReplaceAllString(redacted, `$1'[redacted]'$2`)
				lines[i] = redacted
				continue
			}
			if strings.HasPrefix(trimmed, "- ") {
				header := pageLineHeaderBeforeColon(trimmed)
				if header != "" && uiSensitiveFieldPattern.MatchString(header) {
					sensitiveIndent = indent
					lines[i] = redactPageLineScalar(line)
				}
			}
			continue
		}
		if sensitiveIndent >= 0 {
			redacted := uiDesktopEqValPattern.ReplaceAllString(line, `$1"[redacted]"`)
			redacted = uiDesktopAttrValPattern.ReplaceAllString(redacted, `$1[redacted]`)
			redacted = uiQuotedStringPattern.ReplaceAllString(redacted, `"[redacted]"`)
			lines[i] = redacted
			continue
		}
		if m := uiDesktopRowHeaderPrefix.FindStringSubmatch(line); m != nil && uiSensitiveFieldPattern.MatchString(line) {
			sensitiveIndent = indent
			redacted := uiDesktopEqValPattern.ReplaceAllString(line, `$1"[redacted]"`)
			redacted = uiDesktopAttrValPattern.ReplaceAllString(redacted, `$1[redacted]`)
			lines[i] = redacted
		}
	}
	return strings.Join(lines, "\n")
}

func redactSensitiveAnyValue(val any, force, forceFocused bool) (any, bool) {
	switch typed := val.(type) {
	case string:
		if force {
			if typed != "" && typed != "[redacted]" {
				return "[redacted]", true
			}
			return typed, false
		}
		next := redactSensitiveSnapshotTextWithFocus(typed, forceFocused)
		if next == typed {
			trimmed := strings.TrimSpace(typed)
			if strings.HasPrefix(trimmed, "- ") && !uiDesktopRowHeaderPrefix.MatchString(trimmed) {
				if header := pageLineHeaderBeforeColon(trimmed); header != "" && uiSensitiveFieldPattern.MatchString(header) {
					next = redactPageLineScalar(typed)
				}
			}
		}
		return next, next != typed
	case []any:
		changed := false
		for i, item := range typed {
			next, itemChanged := redactSensitiveAnyValue(item, force, forceFocused)
			if itemChanged {
				typed[i] = next
				changed = true
			}
		}
		return typed, changed
	case map[string]any:
		changed := redactSensitiveJSONObjectMap(typed, force, forceFocused)
		for k, item := range typed {
			keySens := force || uiSensitiveFieldPattern.MatchString(k)
			next, itemChanged := redactSensitiveAnyValue(item, keySens, forceFocused)
			if itemChanged {
				typed[k] = next
				changed = true
			}
		}
		return typed, changed
	default:
		return val, false
	}
}

func redactSensitiveMetaMap(meta map[string]any, forceFocused bool) bool {
	if meta == nil {
		return false
	}
	changed := false
	if _, ok := meta["viewportScope"]; ok {
		delete(meta, "viewportScope")
		changed = true
	}
	if _, ok := meta["frameURLs"]; ok {
		delete(meta, "frameURLs")
		changed = true
	}
	if _, nestedChanged := redactSensitiveAnyValue(meta, false, forceFocused); nestedChanged {
		changed = true
	}
	return changed
}

func redactSensitiveLastResultObject(obj map[string]any) {
	forceFocused := false
	if t, ok := obj["text"].(string); ok && hasFocusedSensitiveDesktopRowText(t) {
		forceFocused = true
	}
	if parts, ok := obj["content"].([]any); ok {
		for _, p := range parts {
			if part, ok := p.(map[string]any); ok {
				if t, ok := part["text"].(string); ok && hasFocusedSensitiveDesktopRowText(t) {
					forceFocused = true
					break
				}
			}
		}
		for i, p := range parts {
			part, ok := p.(map[string]any)
			if !ok {
				continue
			}
			if t, ok := part["text"].(string); ok && t != "" {
				part["text"] = redactSensitiveSnapshotTextWithFocus(t, forceFocused)
				parts[i] = part
			}
		}
		obj["content"] = parts
	}
	if t, ok := obj["text"].(string); ok && t != "" {
		obj["text"] = redactSensitiveSnapshotTextWithFocus(t, forceFocused)
	}
	if sc, ok := obj["structuredContent"].(map[string]any); ok {
		redactSensitiveAnyValue(sc, false, forceFocused)
	}
	if meta, ok := obj["_meta"].(map[string]any); ok {
		redactSensitiveMetaMap(meta, forceFocused)
		if len(meta) == 0 {
			delete(obj, "_meta")
		}
	}
}

func compactLastResults(results map[string]json.RawMessage, redactSensitive bool) map[string]json.RawMessage {
	if len(results) == 0 {
		return results
	}
	out := make(map[string]json.RawMessage, len(results))
	for k, raw := range results {
		if !redactSensitive && len(raw) <= maxLastResultTextBytes {
			out[k] = raw
			continue
		}
		var obj map[string]any
		if json.Unmarshal(raw, &obj) == nil && obj != nil {
			if redactSensitive {
				redactSensitiveLastResultObject(obj)
			}
			if parts, ok := obj["content"].([]any); ok {
				for i, p := range parts {
					part, ok := p.(map[string]any)
					if !ok {
						continue
					}
					if t, ok := part["text"].(string); ok && len(t) > maxLastResultTextBytes {
						part["text"] = capReturnedText(t, maxLastResultTextBytes)
						parts[i] = part
					}
				}
				obj["content"] = parts
			}
			if encoded, err := marshalJSONNoEscapeHTML(obj); err == nil {
				if len(encoded) <= maxLastResultTextBytes*3 {
					out[k] = encoded
					continue
				}
				preview, _ := marshalJSONNoEscapeHTML(map[string]any{
					"truncated": true,
					"preview":   capReturnedText(string(encoded), maxLastResultTextBytes),
				})
				out[k] = preview
				continue
			}
		}
		rawStr := string(raw)
		if redactSensitive {
			rawStr = redactSensitiveSnapshotText(rawStr)
		}
		preview, _ := marshalJSONNoEscapeHTML(map[string]any{
			"truncated": true,
			"preview":   capReturnedText(rawStr, maxLastResultTextBytes),
		})
		out[k] = preview
	}
	return out
}

func uiTextResult(value any) json.RawMessage {
	encoded, _ := json.Marshal(value)
	result, _ := json.Marshal(map[string]any{"content": []any{map[string]string{"type": "text", "text": string(encoded)}}, "structuredContent": value})
	return result
}

func (u *uiExecution) loopGuardReply(message string) json.RawMessage {
	summary := map[string]any{
		"generation": u.engine.Generation(),
		"value":      nil,
		"receipts":   []uiDispatchReceipt{},
		"error":      message,
		"error_code": "UI_LOOP_GUARD",
		"escalation": "stop",
	}
	if len(u.unknown) > 0 {
		summary["unknown_actions"] = u.unknown
	}
	encoded, _ := json.Marshal(summary)
	result, _ := json.Marshal(map[string]any{
		"isError":           true,
		"content":           []any{map[string]string{"type": "text", "text": string(encoded)}},
		"structuredContent": summary,
	})
	return result
}

var (
	errViewportExpired       = errors.New("browser viewport observation expired; observe again")
	errUIModalityUnsupported = errors.New("UI namespace is unavailable; call ui.help()")
	errUIReviewDenied        = errors.New("UI action review denied")
	errUnknownActionBlocked  = errors.New("COMPUTER_ACTION_UNKNOWN: UI action outcome is unknown; this Operation cannot send further writes to this server")
	errUnknownActionOutcome  = errors.New("COMPUTER_ACTION_UNKNOWN: UI tool outcome is unknown")
)

type classifiedUIError struct {
	err       error
	sentinels []error
}

func (e classifiedUIError) Error() string   { return e.err.Error() }
func (e classifiedUIError) Unwrap() []error { return append([]error{e.err}, e.sentinels...) }

const autoViewContextMarker = "\nCurrent view after failure:\n"

// stripAutoViewContext removes any untrusted webpage or window snapshot text
// appended by runtime.mjs so page content can never spoof structured error codes.
func stripAutoViewContext(message string) string {
	head, _, _ := strings.Cut(message, autoViewContextMarker)
	return head
}

var uiErrorCodePattern = regexp.MustCompile(`\b(?:COMPUTER|BROWSER|UI|FILE_URL)_[A-Z0-9_]+\b`)
var exactUIErrorCodePattern = regexp.MustCompile(`^(?:COMPUTER|BROWSER|UI|FILE_URL)_[A-Z0-9_]+$`)

func exactUIErrorCode(raw string) string {
	trimmed := strings.TrimSpace(raw)
	if exactUIErrorCodePattern.MatchString(trimmed) {
		return trimmed
	}
	return ""
}

func escalationSeverity(escalation string) int {
	switch escalation {
	case "stop":
		return 4
	case "ask_user":
		return 3
	case "use_different_tool":
		return 2
	default:
		return 1
	}
}

func extractUIErrorCode(message string) string {
	matches := uiErrorCodePattern.FindAllString(stripAutoViewContext(message), -1)
	if len(matches) == 0 {
		return ""
	}
	best := matches[0]
	bestRank := escalationSeverity(classifyUIEscalation(nil, best))
	for _, cand := range matches[1:] {
		if rank := escalationSeverity(classifyUIEscalation(nil, cand)); rank > bestRank {
			best = cand
			bestRank = rank
		}
	}
	return best
}

type uiOccluderAction struct {
	Role string `json:"role,omitempty"`
	Name string `json:"name,omitempty"`
	Ref  string `json:"ref,omitempty"`
}

type uiOccluder struct {
	Role       string             `json:"role,omitempty"`
	Name       string             `json:"name,omitempty"`
	Ref        string             `json:"ref,omitempty"`
	Tag        string             `json:"tag,omitempty"`
	DialogRole string             `json:"dialog_role,omitempty"`
	DialogName string             `json:"dialog_name,omitempty"`
	DialogRef  string             `json:"dialog_ref,omitempty"`
	Actions    []uiOccluderAction `json:"actions,omitempty"`
}

func parseValidatedOccluder(raw json.RawMessage) json.RawMessage {
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 || len(trimmed) > 4096 || trimmed[0] != '{' {
		return nil
	}
	var parsed uiOccluder
	if err := json.Unmarshal(trimmed, &parsed); err != nil {
		return nil
	}
	parsed.Role = strings.TrimSpace(parsed.Role)
	parsed.Name = strings.TrimSpace(parsed.Name)
	parsed.Ref = strings.TrimSpace(parsed.Ref)
	parsed.Tag = strings.TrimSpace(parsed.Tag)
	parsed.DialogRole = strings.TrimSpace(parsed.DialogRole)
	parsed.DialogName = strings.TrimSpace(parsed.DialogName)
	parsed.DialogRef = strings.TrimSpace(parsed.DialogRef)
	if parsed.Role == "" {
		return nil
	}
	if len(parsed.Actions) > 0 {
		validActions := make([]uiOccluderAction, 0, min(len(parsed.Actions), 3))
		for _, act := range parsed.Actions {
			act.Role = strings.TrimSpace(act.Role)
			act.Name = strings.TrimSpace(act.Name)
			act.Ref = strings.TrimSpace(act.Ref)
			if act.Role == "" {
				continue
			}
			validActions = append(validActions, act)
			if len(validActions) == 3 {
				break
			}
		}
		parsed.Actions = validActions
	}
	encoded, err := json.Marshal(parsed)
	if err != nil || len(encoded) > 4096 {
		return nil
	}
	return encoded
}

func isUnknownActionError(err error) bool {
	return errors.Is(err, mcpproxy.ErrCleanupUnconfirmed) ||
		errors.Is(err, uiruntime.ErrCleanupUnconfirmed) ||
		errors.Is(err, errOutcomeUnknown) ||
		errors.Is(err, errUnknownActionBlocked) ||
		errors.Is(err, errUnknownActionOutcome)
}

// classifyUIEscalation maps a UI execution error and/or structured UPPER_SNAKE
// error code to one of four deterministic recovery actions for local models:
// "retry", "use_different_tool", "ask_user", or "stop".
func classifyUIEscalation(err error, code string) string {
	code = strings.TrimSpace(code)
	if code == "" && err != nil {
		code = extractUIErrorCode(err.Error())
	}
	if isUnknownActionError(err) {
		return "stop"
	}
	if code != "" {
		switch {
		case code == "UI_LOOP_GUARD",
			code == "COMPUTER_POLICY_DENIED",
			code == "COMPUTER_INPUT_BUDGET",
			code == "COMPUTER_SITE_COOLDOWN",
			code == "COMPUTER_ACTION_UNKNOWN",
			code == "COMPUTER_INPUT_PARTIAL":
			return "stop"
		case strings.HasPrefix(code, "COMPUTER_PERMISSION_"),
			code == "COMPUTER_APP_NOT_APPROVED",
			code == "COMPUTER_DESKTOP_LOCKED",
			code == "COMPUTER_SESSION_NONINTERACTIVE",
			code == "COMPUTER_USER_TOOK_OVER",
			code == "BROWSER_CONNECTION_REQUIRED",
			code == "BROWSER_CONNECTION_INVALID",
			code == "BROWSER_TOKEN_REJECTED",
			code == "BROWSER_FILE_ACCESS_DISABLED",
			code == "BROWSER_CONNECTION_FAILED",
			code == "BROWSER_CONNECTION_TIMEOUT",
			code == "BROWSER_DISCONNECTED":
			return "ask_user"
		case code == "UI_NO_ACTION",
			code == "COMPUTER_BOT_WALL",
			code == "COMPUTER_ROUTE_HUMANLIKE",
			code == "COMPUTER_SITE_BLOCKED",
			code == "COMPUTER_UNAVAILABLE",
			code == "COMPUTER_BROWSER_UNAVAILABLE",
			code == "COMPUTER_BROWSER_REFUSED",
			code == "COMPUTER_KEYS_REFUSED",
			code == "COMPUTER_HOME_PAGE_ONLY",
			code == "BROWSER_UNAVAILABLE",
			code == "BROWSER_CONNECTION_UNSUPPORTED",
			code == "FILE_URL_INVALID",
			code == "FILE_URL_OUTSIDE_WORKSPACE":
			return "use_different_tool"
		case code == "COMPUTER_STALE_SNAPSHOT",
			code == "COMPUTER_BUSY",
			code == "BROWSER_BUSY",
			code == "COMPUTER_INPUT_NOT_SENT",
			code == "COMPUTER_TARGET_REQUIRED",
			code == "COMPUTER_TARGET_NOT_FOUND",
			code == "COMPUTER_TARGET_AMBIGUOUS",
			code == "COMPUTER_TARGET_OCCLUDED",
			code == "COMPUTER_TARGET_UNREADABLE",
			code == "COMPUTER_WINDOW_NOT_FOUND",
			code == "COMPUTER_WINDOW_AMBIGUOUS",
			code == "COMPUTER_WINDOW_MISMATCH",
			code == "COMPUTER_WINDOW_OFF_SPACE",
			code == "COMPUTER_MULTI_APP_BATCH",
			code == "COMPUTER_MULTI_APP_SCRIPT",
			code == "COMPUTER_VIEW_UNAVAILABLE",
			code == "COMPUTER_TAB_CHANGED",
			code == "COMPUTER_DEEPLINK_BLOCKED",
			code == "COMPUTER_EXPECTATION_FAILED":
			return "retry"
		}
	}
	switch {
	case errors.Is(err, errUIModalityUnsupported):
		return "use_different_tool"
	case errors.Is(err, errUIReviewDenied):
		return "ask_user"
	case errors.Is(err, context.DeadlineExceeded),
		errors.Is(err, errViewportExpired):
		return "retry"
	default:
		return "retry"
	}
}

func hashNormalizedCode(code string) string {
	normalized := strings.TrimSpace(code)
	sum := sha256.Sum256([]byte(normalized))
	return hex.EncodeToString(sum[:16])
}

func normalizeUIErrorSignature(message string) string {
	first, _, _ := strings.Cut(strings.TrimSpace(message), "\n")
	if len(first) > 200 {
		first = first[:200]
	}
	return strings.Join(strings.Fields(first), " ")
}

func (u *uiExecution) dispatch(ctx context.Context, call uiruntime.Call) (output json.RawMessage, err error) {
	structuredCode := ""
	var structuredOccluder json.RawMessage
	skipDriverFailed := false
	defer func() {
		if err != nil && !skipDriverFailed {
			u.driverFailed = true
			u.lastDriverErr = err
			u.lastDriverOccluder = structuredOccluder
			if structuredCode != "" {
				u.lastDriverCode = structuredCode
			} else if code := extractUIErrorCode(err.Error()); code != "" {
				u.lastDriverCode = code
			} else if isUnknownActionError(err) {
				u.lastDriverCode = "COMPUTER_ACTION_UNKNOWN"
			} else {
				u.lastDriverCode = ""
			}
		}
	}()
	u.syncImageGeneration(call.Generation, false)
	if err := schedulingError(ctx); err != nil {
		return nil, err
	}
	if call.Namespace == "help" {
		u.helpCalled = true
		return u.helpWithArgs(ctx, call.Method, call.Arguments)
	}
	if call.Namespace == "visual" {
		skipDriverFailed = true
		return u.handleVisualCall(call.Method, call.Arguments)
	}
	if call.Namespace == "save_receipt" {
		skipDriverFailed = true
		return u.handleSaveReceiptCall(call.Method, call.Arguments)
	}
	if call.Namespace == "memo" {
		skipDriverFailed = true
		return u.handleMemoCall(call.Method, call.Arguments)
	}
	endpoint, ok := u.endpoints[call.Namespace]
	if !ok {
		return nil, errUIModalityUnsupported
	}
	methods, err := u.catalog(ctx, endpoint)
	if err != nil {
		return nil, err
	}
	var object map[string]json.RawMessage
	validObject := json.Unmarshal(call.Arguments, &object) == nil && object != nil
	name := call.Method
	if u.pauseGate != nil {
		_, resumed, waitErr := u.pauseGate.Wait(ctx)
		if waitErr != nil {
			return nil, waitErr
		}
		rev := u.pauseGate.Revision()
		if resumed || rev != u.lastPauseRev {
			u.lastPauseRev = rev
			u.viewportObservation, u.viewportImageIDs, u.viewportDelivered, u.viewportDeliveredFull, u.viewportDeliveredRects = "", nil, false, false, nil
			if u.onPauseResumed != nil {
				u.onPauseResumed()
			}
		}
	}
	if call.Namespace == "browser" {
		name = "browser_" + name
	}
	if call.Namespace == "computer" && validObject {
		name, call.Arguments = normalizeComputerDispatchArgs(name, object, call.Arguments, methods)
	}
	found := false
	for _, method := range methods {
		if method.Name == name {
			found = true
			break
		}
	}
	if !found {
		skipDriverFailed = true
		return nil, unavailableUIMethodError(u.targetOS(), call.Namespace, call.Method, methods)
	}
	if !validObject {
		return nil, errors.New("UI method arguments must be an object")
	}
	// Consume the previous observation on any browser call that proceeds to
	// dispatch. A bound call rejected before dispatch with a mismatched token
	// never reaches the browser and must not consume a different valid token.
	if call.Namespace == "browser" && validObject {
		if rawScope, hasScope := object["scope"]; hasScope {
			var scopeVal string
			if json.Unmarshal(rawScope, &scopeVal) == nil && (scopeVal == "viewport" || scopeVal == "full" || scopeVal == "none") {
				unsupported := !catalogMethodSupportsStringEnumValue(methods, name, "scope", scopeVal)
				if scopeVal == "none" && !u.features.BrowserFast {
					unsupported = true
				}
				if unsupported {
					delete(object, "scope")
					if encodedArgs, marshalErr := json.Marshal(object); marshalErr == nil {
						call.Arguments = encodedArgs
					}
				}
			}
		}
	}
	if call.Namespace == "browser" && name == "browser_click" && validObject && hasTrueBoolArg(object, "force") {
		if !catalogMethodSupportsBoolProperty(methods, "browser_click", "force") {
			u.receipts = append(u.receipts, uiDispatchReceipt{Server: endpoint.Name, Method: name, Status: "not_dispatched"})
			structuredCode = "COMPUTER_UNAVAILABLE"
			return nil, classifiedUIError{
				err:       uiruntime.WithErrorCode(errors.New("COMPUTER_UNAVAILABLE: connected browser driver does not advertise browser_click force capability; dismiss the occluding overlay or update the browser driver"), "COMPUTER_UNAVAILABLE"),
				sentinels: []error{uiruntime.ErrNoAutoContext},
			}
		}
	}
	if u.pauseGate != nil {
		_, resumed, waitErr := u.pauseGate.Wait(ctx)
		if waitErr != nil {
			return nil, waitErr
		}
		rev := u.pauseGate.Revision()
		if resumed || rev != u.lastPauseRev {
			u.lastPauseRev = rev
			u.viewportObservation, u.viewportImageIDs, u.viewportDelivered, u.viewportDeliveredFull, u.viewportDeliveredRects = "", nil, false, false, nil
			if u.onPauseResumed != nil {
				u.onPauseResumed()
			}
		}
	}
	browserBound := false
	if call.Namespace == "browser" {
		rawCallArgs := call.Arguments
		token, bound := object["expectedObservation"]
		browserBound = bound
		if call.Method == "mouse_click_xy" && !bound {
			if u.viewportObservation == "" || !u.viewportDelivered {
				u.receipts = append(u.receipts, uiDispatchReceipt{Server: endpoint.Name, Method: name, Status: "not_dispatched"})
				return nil, errViewportExpired
			}
			object["expectedObservation"], _ = json.Marshal(u.viewportObservation)
			if encodedArgs, marshalErr := json.Marshal(object); marshalErr == nil {
				call.Arguments = encodedArgs
			}
		} else if call.Method == "mouse_click_xy" || bound {
			var expected string
			if u.viewportObservation == "" || json.Unmarshal(token, &expected) != nil || expected != u.viewportObservation || (call.Method == "mouse_click_xy" && !u.viewportDelivered) {
				u.receipts = append(u.receipts, uiDispatchReceipt{Server: endpoint.Name, Method: name, Status: "not_dispatched"})
				return nil, errViewportExpired
			}
		}
		if call.Method == "mouse_click_xy" {
			x, y, canonicalArgs, parseErr := parseStrictMouseClickXY(rawCallArgs, u.viewportObservation)
			if parseErr != nil {
				u.receipts = append(u.receipts, uiDispatchReceipt{Server: endpoint.Name, Method: name, Status: "not_dispatched"})
				return nil, parseErr
			}
			if !u.viewportDeliveredFull && !pointInAnyRect(x, y, u.viewportDeliveredRects) {
				u.receipts = append(u.receipts, uiDispatchReceipt{Server: endpoint.Name, Method: name, Status: "not_dispatched"})
				return nil, errors.New("click coordinates fall outside the delivered zoomed viewport region; capture the full viewport or zoom into the target region first")
			}
			call.Arguments = canonicalArgs
		}
		u.browserDispatched = true
		u.viewportObservation, u.viewportImageIDs, u.viewportDelivered, u.viewportDeliveredFull, u.viewportDeliveredRects = "", nil, false, false, nil
	}
	if call.Namespace == "computer" && name == "launch_app" {
		var launchArgs map[string]any
		if json.Unmarshal(call.Arguments, &launchArgs) == nil {
			if err = checkAgentBrowserLaunchArgs(launchArgs); err != nil {
				return nil, classifiedUIError{err: err, sentinels: []error{uiruntime.ErrNoAutoContext}}
			}
		}
	}
	fullName := "mcp__" + endpoint.Name + "__" + name
	write := !permission.ReadOnlyLocalTool(fullName, string(call.Arguments)) || isBlockedOnUnknownDesktopTool(endpoint.Name, name)
	if write && u.blocked[endpoint.Name] {
		return nil, errUnknownActionBlocked
	}
	if deadline, ok := ctx.Deadline(); ok && time.Until(deadline) <= uiDispatchReserve {
		return nil, errors.New("UI action was not dispatched: insufficient response budget")
	}
	receipt := uiDispatchReceipt{Server: endpoint.Name, Method: name, Status: "not_dispatched"}
	u.receipts = append(u.receipts, receipt)
	index := len(u.receipts) - 1
	wait, stop := schedulingContext(ctx)
	err = u.set.ReviewTool(wait, endpoint.Name, name, call.Arguments)
	stop()
	if err != nil {
		code := extractUIErrorCode(err.Error())
		if code == "COMPUTER_WINDOW_NOT_FOUND" {
			return nil, err
		}
		if ctx.Err() == nil && code == "" {
			return nil, classifiedUIError{err: err, sentinels: []error{errUIReviewDenied, uiruntime.ErrNoAutoContext}}
		}
		return nil, classifiedUIError{err: err, sentinels: []error{uiruntime.ErrNoAutoContext}}
	}
	if err = schedulingError(ctx); err != nil {
		return nil, err
	}
	if u.pauseGate != nil {
		_, resumed, waitErr := u.pauseGate.Wait(ctx)
		if waitErr != nil {
			return nil, waitErr
		}
		rev := u.pauseGate.Revision()
		if resumed || rev != u.lastPauseRev {
			u.lastPauseRev = rev
			u.viewportObservation, u.viewportImageIDs, u.viewportDelivered, u.viewportDeliveredFull, u.viewportDeliveredRects = "", nil, false, false, nil
			if u.onPauseResumed != nil {
				u.onPauseResumed()
			}
			if call.Namespace == "browser" && (call.Method == "mouse_click_xy" || browserBound) {
				u.receipts[index].Status = "not_dispatched"
				return nil, errViewportExpired
			}
		}
	}
	if deadline, ok := ctx.Deadline(); ok && time.Until(deadline) <= uiDispatchReserve {
		return nil, errors.New("UI action was not dispatched: permission review exhausted the response budget")
	}
	u.receipts[index].Status = "dispatched"
	result, err := u.rpc(ctx, endpoint, "tools/call", map[string]any{"name": name, "arguments": call.Arguments})
	if err != nil {
		if errors.Is(err, errNotSent) {
			u.receipts[index].Status = "not_dispatched"
			return nil, err
		}
		u.markUnknown(index, write)
		return nil, classifiedUIError{err: fmt.Errorf("COMPUTER_ACTION_UNKNOWN: UI tool outcome is unknown; do not replay: %w", err), sentinels: []error{errUnknownActionOutcome}}
	}
	var envelope struct {
		IsError bool `json:"isError"`
		Content []struct {
			Text string `json:"text"`
		} `json:"content"`
		Structured json.RawMessage `json:"structuredContent"`
		Meta       struct {
			ViewportObservation string `json:"viewportObservation"`
			PageURL             string `json:"pageURL"`
		} `json:"_meta"`
	}
	if json.Unmarshal(result, &envelope) != nil || envelope.Content == nil {
		u.markUnknown(index, write)
		return nil, classifiedUIError{err: errors.New("COMPUTER_ACTION_UNKNOWN: UI tool returned an invalid result; outcome unknown"), sentinels: []error{errUnknownActionOutcome}}
	}
	var structured struct {
		Outcome     string          `json:"outcome"`
		Code        string          `json:"code"`
		Occluder    json.RawMessage `json:"occluder"`
		Snapshot    string          `json:"snapshot"`
		ErrorReason string          `json:"error_reason"`
	}
	_ = json.Unmarshal(envelope.Structured, &structured)
	coordinate := name == "browser_mouse_click_xy"
	if structured.Outcome == "unknown" || (coordinate && structured.Outcome != "confirmed" && structured.Outcome != "not_dispatched") {
		u.markUnknown(index, write)
		return nil, classifiedUIError{err: errors.New("COMPUTER_ACTION_UNKNOWN: UI tool outcome is unknown; inspect the current state"), sentinels: []error{errUnknownActionOutcome}}
	}
	if coordinate && structured.Outcome == "confirmed" && envelope.IsError {
		// The driver finished input before the post-action observation failed.
		u.receipts[index].Status = "confirmed"
		return json.RawMessage(`{"content":[{"type":"text","text":"Click delivered; viewport observation unavailable."}],"visual_status":"unavailable"}`), nil
	}
	if envelope.IsError || structured.Outcome == "not_dispatched" {
		u.receipts[index].Status = "failed"
		if structured.Outcome == "not_dispatched" {
			u.receipts[index].Status = "not_dispatched"
		}
		var message strings.Builder
		for _, c := range envelope.Content {
			message.WriteString(c.Text)
			message.WriteByte('\n')
		}
		text := message.String()
		if len(text) > 4000 {
			text = text[:4000]
		}
		if code := exactUIErrorCode(structured.Code); code != "" {
			structuredCode = code
		}
		if call.Namespace == "browser" && name == "browser_click" && structuredCode == "COMPUTER_TARGET_OCCLUDED" {
			structuredOccluder = parseValidatedOccluder(structured.Occluder)
		}
		var callErr error = fmt.Errorf("UI tool failed: %s", text)
		if structured.ErrorReason == "front_window_blocked" {
			callErr = classifiedUIError{err: callErr, sentinels: []error{uiruntime.ErrFrontWindowBlocked}}
		}
		if structuredCode != "" {
			callErr = uiruntime.WithErrorCode(callErr, structuredCode)
		}
		if call.Namespace == "browser" && name == "browser_click" && structuredCode == "COMPUTER_TARGET_OCCLUDED" && strings.TrimSpace(structured.Snapshot) != "" {
			snap := strings.TrimSpace(structured.Snapshot)
			if len(snap) > 16384 {
				snap = snap[:16384]
			}
			callErr = uiruntime.WithErrorSnapshot(callErr, snap)
		}
		return nil, callErr
	}
	u.receipts[index].Status = "confirmed"
	delete(u.lastResults, endpoint.Name)
	retained, err := u.retainImages(result, call)
	if err == nil && call.Namespace == "browser" {
		u.viewportObservation = envelope.Meta.ViewportObservation
		if envelope.Meta.PageURL != "" {
			u.ledger.RecordPageURL(envelope.Meta.PageURL)
		}
	}
	if err == nil && call.Namespace == "computer" && validObject {
		var target struct {
			PID      float64 `json:"pid"`
			WindowID float64 `json:"window_id"`
			App      string  `json:"app"`
			Name     string  `json:"name"`
		}
		if json.Unmarshal(call.Arguments, &target) == nil && (target.PID > 0 || target.WindowID > 0) {
			appName := target.App
			if appName == "" {
				appName = target.Name
			}
			u.ledger.RecordDesktopWindow(int(target.PID), int64(target.WindowID), appName)
		}
		u.observeAppHint(ctx, call.Arguments, retained)
	}
	if err == nil && len(retained) <= 262144 {
		u.lastResults[endpoint.Name] = retained
	}
	return retained, err
}

func hasRawArgValue(object map[string]json.RawMessage, key string) bool {
	raw, ok := object[key]
	if !ok {
		return false
	}
	trimmed := bytes.TrimSpace(raw)
	return len(trimmed) > 0 && !bytes.Equal(trimmed, []byte("null"))
}

func hasRawArrayValue(object map[string]json.RawMessage, key string) bool {
	raw, ok := object[key]
	if !ok {
		return false
	}
	trimmed := bytes.TrimSpace(raw)
	return len(trimmed) > 0 && trimmed[0] == '['
}

func hasTrueBoolArg(object map[string]json.RawMessage, key string) bool {
	raw, ok := object[key]
	if !ok {
		return false
	}
	var flag bool
	return json.Unmarshal(raw, &flag) == nil && flag
}

func catalogHasMethod(methods []tool, name string) bool {
	for _, method := range methods {
		if method.Name == name {
			return true
		}
	}
	return false
}

func catalogMethodSupportsStringEnumValue(methods []tool, methodName, propName, value string) bool {
	for _, method := range methods {
		if method.Name != methodName || len(method.InputSchema) == 0 {
			continue
		}
		var schema struct {
			Properties map[string]json.RawMessage `json:"properties"`
		}
		if json.Unmarshal(method.InputSchema, &schema) != nil {
			return false
		}
		raw, ok := schema.Properties[propName]
		if !ok {
			return false
		}
		var propSchema struct {
			Type  any     `json:"type"`
			Const *string `json:"const"`
			Enum  []any   `json:"enum"`
		}
		if json.Unmarshal(raw, &propSchema) != nil {
			return false
		}
		if propSchema.Const != nil {
			return *propSchema.Const == value
		}
		if len(propSchema.Enum) > 0 {
			for _, item := range propSchema.Enum {
				if s, isStr := item.(string); isStr && s == value {
					return true
				}
			}
			return false
		}
		switch t := propSchema.Type.(type) {
		case string:
			return t == "string"
		case []any:
			for _, item := range t {
				if s, isStr := item.(string); isStr && s == "string" {
					return true
				}
			}
		}
		return false
	}
	return false
}

func catalogMethodSupportsBoolProperty(methods []tool, methodName, propName string) bool {
	for _, method := range methods {
		if method.Name != methodName || len(method.InputSchema) == 0 {
			continue
		}
		var schema struct {
			Properties map[string]json.RawMessage `json:"properties"`
		}
		if json.Unmarshal(method.InputSchema, &schema) != nil {
			return false
		}
		raw, ok := schema.Properties[propName]
		if !ok {
			return false
		}
		var propSchema struct {
			Type  any   `json:"type"`
			Const *bool `json:"const"`
			Enum  []any `json:"enum"`
		}
		if json.Unmarshal(raw, &propSchema) != nil {
			return false
		}
		if propSchema.Const != nil {
			return *propSchema.Const
		}
		if len(propSchema.Enum) > 0 {
			for _, item := range propSchema.Enum {
				if b, isBool := item.(bool); isBool && b {
					return true
				}
			}
			return false
		}
		switch t := propSchema.Type.(type) {
		case string:
			return t == "boolean"
		case []any:
			for _, item := range t {
				if s, isStr := item.(string); isStr && s == "boolean" {
					return true
				}
			}
			return false
		default:
			return false
		}
	}
	return false
}

// normalizeComputerDispatchArgs applies safe pre-review argument aliases so
// small-model slip-ups (press_key with keys array, list_windows with app_name)
// resolve cleanly and still pass through permission review under the exact
// normalized tool name and arguments.
func normalizeComputerDispatchArgs(name string, object map[string]json.RawMessage, raw json.RawMessage, methods []tool) (string, json.RawMessage) {
	changed := false
	switch name {
	case "press_key":
		if hasRawArrayValue(object, "keys") && !hasRawArgValue(object, "key") && catalogHasMethod(methods, "hotkey") {
			name = "hotkey"
			if _, hadKey := object["key"]; hadKey {
				delete(object, "key")
				changed = true
			}
		}
	case "list_windows":
		if hasRawArgValue(object, "app_name") && !hasRawArgValue(object, "app") {
			object["app"] = object["app_name"]
			delete(object, "app_name")
			changed = true
		}
	}
	if changed {
		if encoded, err := json.Marshal(object); err == nil {
			raw = encoded
		}
	}
	return name, raw
}

func isBlockedOnUnknownDesktopTool(server, method string) bool {
	if server != "computer" {
		return false
	}
	switch method {
	case "bring_to_front", "scroll", "move_cursor", "set_window_frame":
		return true
	default:
		return false
	}
}

func unavailableUIMethodError(targetOS, namespace, method string, methods []tool) error {
	if namespace == "computer" {
		if targetOS == "linux" {
			switch method {
			case "observe":
				return errors.New(`UI method is unavailable: "computer.observe" does not exist; on Linux use await ui.computer.get_window_state({})`)
			case "capture":
				return errors.New(`UI method is unavailable: "computer.capture" does not exist; on Linux use await ui.computer.screenshot({})`)
			case "bringToFront", "raiseToFront", "focus":
				return fmt.Errorf(`UI method is unavailable: "computer.%s" does not exist; on Linux use await ui.computer.focus_window({window_id})`, method)
			}
		} else {
			switch method {
			case "observe":
				return fmt.Errorf(`UI method is unavailable: "computer.observe" does not exist; use await app.observe({screenshot: true}), await ui.window(pid, window_id).observe(), or await ui.computer.get_window_state({pid, window_id, include_screenshot: true})`)
			case "screenshot", "capture":
				return fmt.Errorf(`UI method is unavailable: "computer.%s" does not exist; use await v.screenshot() or await ui.computer.get_window_state({pid, window_id, include_screenshot: true})`, method)
			case "invokeMenu":
				if catalogHasMethod(methods, "invoke_menu") {
					return errors.New(`UI method is unavailable: "computer.invokeMenu" does not exist; use await v.invokeMenu(path) or await ui.computer.invoke_menu({pid, window_id, path})`)
				}
			case "bringToFront", "raiseToFront", "focus":
				if catalogHasMethod(methods, "bring_to_front") {
					return fmt.Errorf(`UI method is unavailable: "computer.%s" does not exist; use await app.bringToFront() or await ui.computer.bring_to_front({pid, window_id})`, method)
				}
				if catalogHasMethod(methods, "focus_window") {
					return fmt.Errorf(`UI method is unavailable: "computer.%s" does not exist; use await ui.computer.focus_window({window_id})`, method)
				}
			}
		}
	}
	var names []string
	for _, item := range methods {
		short := item.Name
		if namespace == "browser" {
			short = strings.TrimPrefix(short, "browser_")
		}
		names = append(names, short)
	}
	if len(names) > 0 {
		return fmt.Errorf("UI method is unavailable: %s.%s; read ui.help(%q). Available: %s", namespace, method, namespace, strings.Join(names, ", "))
	}
	return fmt.Errorf("UI method is unavailable: %s.%s; read this namespace's help", namespace, method)
}

func (u *uiExecution) markUnknown(index int, write bool) {
	u.receipts[index].Status = "unknown"
	u.unknown = append(u.unknown, u.receipts[index])
	if write {
		u.blocked[u.receipts[index].Server] = true
	}
}

func (u *uiExecution) syncImageGeneration(generation uint64, preserveViewport bool) {
	if generation == u.generation {
		return
	}
	u.generation = generation
	u.viewportImageIDs = nil
	if !preserveViewport {
		u.viewportObservation, u.viewportDelivered, u.viewportDeliveredFull, u.viewportDeliveredRects = "", false, false, nil
	}
	u.images = map[string]retainedImage{}
	u.delivered = deliveredWindowFrame{}
	u.imageBytes = 0
	u.zoomSourceBytes = 0
	u.zoomSourceOrder = nil
	u.windowGeometries = nil
	u.windowGeometryOrder = nil
}

func (u *uiExecution) availableNamespaces() []string {
	var namespaces []string
	for _, name := range []string{"computer", "browser"} {
		if _, ok := u.endpoints[name]; ok {
			namespaces = append(namespaces, name)
		}
	}
	return namespaces
}

func (u *uiExecution) help(ctx context.Context, topic string) (json.RawMessage, error) {
	return u.helpWithArgs(ctx, topic, nil)
}

func (u *uiExecution) helpWithArgs(ctx context.Context, topic string, rawArgs json.RawMessage) (json.RawMessage, error) {
	var opts struct {
		Method string `json:"method"`
		Full   bool   `json:"full"`
	}
	if len(rawArgs) > 0 {
		_ = json.Unmarshal(rawArgs, &opts)
	}
	methodName := strings.TrimSpace(opts.Method)
	if methodName == "" {
		if ns, meth, ok := strings.Cut(strings.TrimSpace(topic), "."); ok && ns != "" && meth != "" {
			topic = ns
			methodName = meth
		}
	}
	if topic == "" {
		return json.Marshal(map[string]any{
			"namespaces": u.availableNamespaces(),
			"topics":     append([]string{"guide"}, u.availableNamespaces()...),
			"state":      "Only properties of the global state object persist across calls. Await each method. Use ui.emit(result) for native images and selected output. Call ui.help('guide') for the full OS-scoped UI playbook, ui.help('<namespace>') for a method index, or ui.help('<namespace>', '<method>') for one method's schema. Methods return original MCP content and optional structuredContent. Errors throw; unknown effects cannot be retried.",
			"scope":      "This Operation and execution lease only; resets invalidate state and image handles.",
		})
	}
	if topic == "guide" {
		resp := map[string]any{
			"topic":    "guide",
			"os":       u.targetOS(),
			"surfaces": u.availableNamespaces(),
			"guide":    u.playbook(),
		}
		// Reset injected hints so reloading the guide after compaction/masking
		// re-emits the active canonical app hint once.
		u.injectedAppHints = nil
		if u.features.AppHints && u.lastAppHintKey != "" {
			if hint, ok := lookupAppHintByKey(u.targetOS(), u.lastAppHintKey); ok {
				resp["app_hint"] = hint
				u.injectedAppHints = map[string]bool{u.lastAppHintKey: true}
			}
		}
		return json.Marshal(resp)
	}
	if _, hasComputer := u.endpoints["computer"]; hasComputer && topic == "app" {
		return json.Marshal(map[string]any{
			"topic": topic,
			"app_methods": []string{
				"const app = await ui.app(nameOrBundle)",
				"await app.observe({window_id?, screenshot?})",
				"await app.bring_to_front() / app.bringToFront()",
				"await app.saveSheet(fullPath, {openShortcut: ['cmd', 's']})",
				"await app.openSheet(fullPath, {openShortcut: ['cmd', 'o']})",
				"await app.invokeMenu(['Menu', 'Item'])",
			},
			"window_methods": []string{
				"let v = await ui.window(pid, window_id).observe({screenshot?})",
				"v = await v.click(idx | [role, name] | {x, y})",
				"v = await v.clickMany([['AXButton', '1'], ...])",
				"v = await v.type(text) / v.type(idx, text)",
				"v = await v.paste(text)",
				"v = await v.setValue(idx, value)",
				"v = await v.press('cmd+s' | 'return' | ['cmd', 'n'])",
				"v = await v.hotkey(['cmd', 'shift', 'n'])",
				"v = await v.invokeMenu(['File', 'Save'])",
				"v = await v.openItem(nameOrIdx) / v.moveItem(nameOrIdx, dest)",
			},
			"hint": "Chain multiple deterministic actions on v in one ui_exec script and return v at the end. Use ui.computer.list_windows({}) to list all windows.",
		})
	}
	endpoint, ok := u.endpoints[topic]
	if !ok {
		calls := []string{"ui.help()", `ui.help("guide")`}
		for _, name := range u.availableNamespaces() {
			calls = append(calls, fmt.Sprintf("ui.help(%q)", name))
		}
		var hint string
		switch len(calls) {
		case 1:
			hint = calls[0]
		case 2:
			hint = calls[0] + " or " + calls[1]
		default:
			hint = strings.Join(calls[:len(calls)-1], ", ") + ", or " + calls[len(calls)-1]
		}
		return nil, fmt.Errorf("help topic %q is invalid; call %s", topic, hint)
	}
	methods, err := u.catalog(ctx, endpoint)
	if err != nil {
		return nil, err
	}
	listed := compactHelpMethods(topic, methods)
	if methodName != "" {
		lookup := methodName
		if topic == "browser" {
			lookup = strings.TrimPrefix(lookup, "browser_")
		}
		for _, item := range listed {
			if item.Name == lookup {
				return json.Marshal(map[string]any{"namespace": topic, "method": item})
			}
		}
		names := make([]string, 0, len(listed))
		for _, item := range listed {
			names = append(names, item.Name)
		}
		return nil, fmt.Errorf("UI method %s.%s not found; available: %s", topic, lookup, strings.Join(names, ", "))
	}
	if u.features.GuideV2 && !opts.Full {
		index := make([]map[string]string, 0, len(listed))
		for _, item := range listed {
			index = append(index, map[string]string{
				"name":    item.Name,
				"summary": compactHelpText(item.Description, 72),
			})
		}
		return json.Marshal(map[string]any{
			"namespace": topic,
			"methods":   index,
			"hint":      fmt.Sprintf("Call ui.help(%q, '<method>') for one method's full schema.", topic),
		})
	}
	return json.Marshal(map[string]any{"namespace": topic, "methods": listed})
}

// compactHelpMethods trims verbose schema prose from ui.help responses so
// inspecting driver methods stays compact (~1.2K tokens instead of ~8.5K) and
// never crowds out 16K-32K local-model context windows.
func compactHelpMethods(topic string, methods []tool) []tool {
	listed := make([]tool, len(methods))
	for i, m := range methods {
		if topic == "browser" {
			m.Name = strings.TrimPrefix(m.Name, "browser_")
		}
		m.Description = compactHelpText(m.Description, 100)
		m.InputSchema = compactHelpSchema(m.InputSchema)
		listed[i] = m
	}
	return listed
}

func compactHelpText(text string, maxBytes int) string {
	trimmed := strings.TrimSpace(text)
	if trimmed == "" {
		return ""
	}
	if nl := strings.IndexByte(trimmed, '\n'); nl >= 0 {
		trimmed = strings.TrimSpace(trimmed[:nl])
	}
	if idx := strings.Index(trimmed, ". "); idx > 0 && idx+1 <= maxBytes {
		return trimmed[:idx+1]
	}
	if len(trimmed) <= maxBytes {
		return trimmed
	}
	cut := maxBytes
	for cut > 0 && !utf8.RuneStart(trimmed[cut]) {
		cut--
	}
	if sp := strings.LastIndexByte(trimmed[:cut], ' '); sp > maxBytes/2 {
		cut = sp
	}
	return strings.TrimRight(trimmed[:cut], " ,;:") + "..."
}

func compactHelpSchema(raw json.RawMessage) json.RawMessage {
	if len(raw) == 0 {
		return raw
	}
	var schema any
	if json.Unmarshal(raw, &schema) != nil {
		return raw
	}
	compactHelpSchemaNode(schema)
	encoded, err := json.Marshal(schema)
	if err != nil {
		return raw
	}
	return encoded
}

func compactHelpSchemaNode(node any) {
	switch v := node.(type) {
	case map[string]any:
		if _, isBool := v["additionalProperties"].(bool); isBool {
			delete(v, "additionalProperties")
		}
		delete(v, "description")
		delete(v, "title")
		for key, child := range v {
			switch key {
			case "enum", "const", "default", "examples":
				continue
			case "properties", "patternProperties", "$defs", "definitions":
				if container, ok := child.(map[string]any); ok {
					for _, sub := range container {
						compactHelpSchemaNode(sub)
					}
					continue
				}
			}
			compactHelpSchemaNode(child)
		}
	case []any:
		for _, item := range v {
			compactHelpSchemaNode(item)
		}
	}
}

func (u *uiExecution) catalog(ctx context.Context, endpoint mcpproxy.ToolEndpoint) ([]tool, error) {
	if methods, ok := u.catalogs[endpoint.Name]; ok {
		return methods, nil
	}
	wait, stop := schedulingContext(ctx)
	defer stop()
	wait, cancel := context.WithTimeout(wait, 10*time.Second)
	defer cancel()
	raw, err := u.rpc(wait, endpoint, "tools/list", map[string]any{})
	if err != nil {
		return nil, err
	}
	var result struct {
		Tools []tool `json:"tools"`
	}
	if json.Unmarshal(raw, &result) != nil || result.Tools == nil {
		return nil, errors.New("UI driver catalog is unavailable")
	}
	for _, method := range result.Tools {
		if method.Name == "browser_run_code_unsafe" || method.Name == "ui_exec" || method.Name == "ui_reset" {
			return nil, errors.New("unexpected UI driver capability")
		}
	}
	u.catalogs[endpoint.Name] = result.Tools
	return result.Tools, nil
}

func (u *uiExecution) rpc(ctx context.Context, endpoint mcpproxy.ToolEndpoint, method string, params any) (json.RawMessage, error) {
	u.sequence++
	body, err := json.Marshal(map[string]any{"jsonrpc": "2.0", "id": u.sequence, "method": method, "params": params})
	if err != nil {
		return nil, err
	}
	request, err := http.NewRequestWithContext(ctx, http.MethodPost, endpoint.URL, bytes.NewReader(body))
	if err != nil {
		return nil, err
	}
	request.Header.Set("Content-Type", "application/json")
	if deadline, ok := ctx.Deadline(); ok {
		budget := time.Until(deadline) - time.Second
		if budget <= toolResponseMargin {
			return nil, fmt.Errorf("%w: response budget exhausted", errNotSent)
		}
		request.Header.Set("X-Linger-Tool-Budget-Ms", strconv.FormatInt(budget.Milliseconds(), 10))
	}
	response, err := http.DefaultClient.Do(request)
	if err != nil {
		if opErr := (*net.OpError)(nil); errors.As(err, &opErr) && opErr.Op == "dial" {
			return nil, fmt.Errorf("local UI server is unreachable: %w: %w", err, errNotSent)
		}
		return nil, err
	}
	defer response.Body.Close()
	if response.StatusCode == http.StatusTooManyRequests || response.StatusCode == http.StatusGone {
		return nil, fmt.Errorf("local UI server refused admission (%d): %w", response.StatusCode, errNotSent)
	}
	data, err := io.ReadAll(io.LimitReader(response.Body, maxMCPBytes+1))
	if err != nil {
		return nil, err
	}
	if len(data) > maxMCPBytes || response.StatusCode != http.StatusOK {
		return nil, errors.New("UI driver response is unavailable or exceeds its limit")
	}
	var envelope struct {
		JSONRPC string          `json:"jsonrpc"`
		ID      uint64          `json:"id"`
		Result  json.RawMessage `json:"result"`
		Error   json.RawMessage `json:"error"`
	}
	if json.Unmarshal(data, &envelope) != nil || envelope.JSONRPC != "2.0" || envelope.ID != u.sequence || len(envelope.Error) > 0 || len(envelope.Result) == 0 {
		return nil, errors.New("invalid UI driver response")
	}
	return envelope.Result, nil
}

func pointInAnyRect(x, y int, rects []image.Rectangle) bool {
	for _, r := range rects {
		if x >= r.Min.X && x < r.Max.X && y >= r.Min.Y && y < r.Max.Y {
			return true
		}
	}
	return false
}

const maxRetainedWindowGeometries = 16

// parseStrictMouseClickXY validates top-level mouse_click_xy JSON arguments
// with exact case-sensitive key uniqueness (rejecting mixed-case aliases such
// as "X"/"Y" or duplicate keys) and rebuilds canonical lowercase arguments so
// the driver receives the exact coordinates verified against delivered crops.
func parseStrictMouseClickXY(raw json.RawMessage, expectedObs string) (int, int, json.RawMessage, error) {
	dec := json.NewDecoder(bytes.NewReader(raw))
	dec.UseNumber()
	tok, err := dec.Token()
	if err != nil || tok != json.Delim('{') {
		return 0, 0, nil, errors.New("mouse_click_xy arguments must be a JSON object")
	}
	seenExact := map[string]bool{}
	seenFold := map[string]string{}
	fields := map[string]json.RawMessage{}
	for dec.More() {
		keyTok, kErr := dec.Token()
		if kErr != nil {
			return 0, 0, nil, errors.New("invalid mouse_click_xy arguments")
		}
		key, ok := keyTok.(string)
		if !ok {
			return 0, 0, nil, errors.New("invalid mouse_click_xy argument key")
		}
		lower := strings.ToLower(key)
		if seenExact[key] {
			return 0, 0, nil, fmt.Errorf("duplicate mouse_click_xy field %q", key)
		}
		if prev, dupFold := seenFold[lower]; dupFold {
			return 0, 0, nil, fmt.Errorf("ambiguous mouse_click_xy fields %q and %q", prev, key)
		}
		if (lower == "x" && key != "x") || (lower == "y" && key != "y") || (lower == "expectedobservation" && key != "expectedObservation") {
			return 0, 0, nil, fmt.Errorf("mouse_click_xy field %q must use canonical casing", key)
		}
		seenExact[key] = true
		seenFold[lower] = key
		var val json.RawMessage
		if vErr := dec.Decode(&val); vErr != nil {
			return 0, 0, nil, errors.New("invalid mouse_click_xy field value")
		}
		fields[key] = val
	}
	if endTok, endErr := dec.Token(); endErr != nil || endTok != json.Delim('}') {
		return 0, 0, nil, errors.New("malformed mouse_click_xy arguments")
	}
	if dec.Decode(new(any)) != io.EOF {
		return 0, 0, nil, errors.New("trailing data in mouse_click_xy arguments")
	}
	parseCoord := func(key string) (int, error) {
		rawVal, ok := fields[key]
		if !ok {
			return 0, fmt.Errorf("mouse_click_xy requires integer %q", key)
		}
		trimmed := bytes.TrimSpace(rawVal)
		if len(trimmed) == 0 || trimmed[0] == '"' {
			return 0, fmt.Errorf("mouse_click_xy %q must be a nonnegative JSON integer", key)
		}
		d := json.NewDecoder(bytes.NewReader(trimmed))
		d.UseNumber()
		tok, err := d.Token()
		num, isNum := tok.(json.Number)
		if err != nil || !isNum || d.Decode(new(any)) != io.EOF {
			return 0, fmt.Errorf("mouse_click_xy %q must be a nonnegative JSON integer", key)
		}
		v, err := strconv.ParseInt(num.String(), 10, 64)
		if err != nil || v < 0 || v > math.MaxInt32 {
			return 0, fmt.Errorf("mouse_click_xy %q must be a nonnegative JSON integer", key)
		}
		return int(v), nil
	}
	x, err := parseCoord("x")
	if err != nil {
		return 0, 0, nil, err
	}
	y, err := parseCoord("y")
	if err != nil {
		return 0, 0, nil, err
	}
	fields["x"], _ = json.Marshal(x)
	fields["y"], _ = json.Marshal(y)
	if expectedObs != "" {
		fields["expectedObservation"], _ = json.Marshal(expectedObs)
	}
	canonical, err := json.Marshal(fields)
	if err != nil {
		return 0, 0, nil, err
	}
	return x, y, canonical, nil
}

func (u *uiExecution) storeWindowGeometry(geom windowGeometry) {
	if geom.SnapshotID == "" || geom.Bounds.Width <= 0 || geom.Bounds.Height <= 0 {
		return
	}
	if u.windowGeometries == nil {
		u.windowGeometries = map[string]windowGeometry{}
	}
	if _, exists := u.windowGeometries[geom.SnapshotID]; !exists {
		for len(u.windowGeometryOrder) >= maxRetainedWindowGeometries {
			old := u.windowGeometryOrder[0]
			u.windowGeometryOrder = u.windowGeometryOrder[1:]
			delete(u.windowGeometries, old)
		}
		u.windowGeometryOrder = append(u.windowGeometryOrder, geom.SnapshotID)
	}
	u.windowGeometries[geom.SnapshotID] = geom
}

func (u *uiExecution) resolveWindowElementCrop(token string, logicalW, logicalH int) (*visualRect, error) {
	colon := strings.LastIndexByte(token, ':')
	if colon <= 0 || colon >= len(token)-1 {
		return nil, errors.New("invalid element_token; observe again or pass explicit {x, y, width, height} to v.zoom()")
	}
	snapID := token[:colon]
	idx, err := strconv.Atoi(token[colon+1:])
	if err != nil {
		return nil, errors.New("invalid element index in element_token")
	}
	geom, ok := u.windowGeometries[snapID]
	if !ok || geom.Bounds.Width <= 0 || geom.Bounds.Height <= 0 {
		return nil, errors.New("control bounding box is unavailable for this snapshot; observe with {full: true} or pass explicit {x, y, width, height} to v.zoom()")
	}
	for _, el := range geom.Elements {
		if el.Index != idx {
			continue
		}
		relX := el.X - geom.Bounds.X
		relY := el.Y - geom.Bounds.Y
		sx := 1.0
		sy := 1.0
		if logicalW > 0 && logicalH > 0 {
			sx = float64(logicalW) / geom.Bounds.Width
			sy = float64(logicalH) / geom.Bounds.Height
		}
		return &visualRect{
			X:      int(math.Round(relX * sx)),
			Y:      int(math.Round(relY * sy)),
			Width:  max(1, int(math.Round(el.W*sx))),
			Height: max(1, int(math.Round(el.H*sy))),
		}, nil
	}
	return nil, errors.New("control bounding box is unavailable for this element; observe with {full: true} or pass explicit {x, y, width, height} to v.zoom()")
}

func (u *uiExecution) storeZoomSource(id string, raw []byte) {
	if len(raw) == 0 || len(raw) > maxZoomSourceBytes {
		return
	}
	img, ok := u.images[id]
	if !ok {
		return
	}
	for len(u.zoomSourceOrder) > 0 && u.zoomSourceBytes+len(raw) > maxZoomSourceBytes {
		oldID := u.zoomSourceOrder[0]
		u.zoomSourceOrder = u.zoomSourceOrder[1:]
		if old, exists := u.images[oldID]; exists && len(old.rawBytes) > 0 {
			u.zoomSourceBytes -= len(old.rawBytes)
			old.rawBytes = nil
			u.images[oldID] = old
		}
	}
	if u.zoomSourceBytes < 0 {
		u.zoomSourceBytes = 0
	}
	img.rawBytes = raw
	u.images[id] = img
	u.zoomSourceBytes += len(raw)
	u.zoomSourceOrder = append(u.zoomSourceOrder, id)
}

func (u *uiExecution) handleVisualCall(method string, rawArgs json.RawMessage) (json.RawMessage, error) {
	if method != "transform" {
		return nil, fmt.Errorf("UI method is unavailable: visual.%s", method)
	}
	var req visualTransformRequest
	if err := decodeUI(rawArgs, &req); err != nil {
		return nil, fmt.Errorf("invalid visual.transform arguments: %w", err)
	}
	if strings.TrimSpace(req.ImageID) == "" {
		return nil, errors.New("visual.transform requires a non-empty image_id")
	}
	src, ok := u.images[req.ImageID]
	if !ok || len(src.part) == 0 {
		return nil, errors.New("UI image handle is stale or unavailable; capture or observe again")
	}
	// Always read pixels from the clean un-annotated root capture so chaining
	// capture({som:true}).zoom(...) or zoom(...).zoom(...) never double-draws
	// overlays or misinterprets sub-crop coordinates.
	rootID := req.ImageID
	pixelSrc := src
	if src.sourceImageID != "" {
		if root, exists := u.images[src.sourceImageID]; exists && len(root.part) > 0 {
			rootID = src.sourceImageID
			pixelSrc = root
		} else {
			return nil, errors.New("UI image handle is stale or unavailable; capture or observe again")
		}
	}
	srcBytes := pixelSrc.rawBytes
	if len(srcBytes) == 0 {
		var imgPart struct {
			Data string `json:"data"`
		}
		if json.Unmarshal(pixelSrc.part, &imgPart) == nil && imgPart.Data != "" {
			if decoded, err := base64.StdEncoding.DecodeString(imgPart.Data); err == nil {
				srcBytes = decoded
			}
		}
	}
	if req.Crop == nil && strings.TrimSpace(req.ElementToken) != "" {
		resolvedCrop, resolveErr := u.resolveWindowElementCrop(strings.TrimSpace(req.ElementToken), pixelSrc.logicalW, pixelSrc.logicalH)
		if resolveErr != nil {
			return nil, resolveErr
		}
		req.Crop = resolvedCrop
	}
	res, err := renderVisualTransform(srcBytes, pixelSrc.logicalW, pixelSrc.logicalH, req)
	if err != nil {
		return nil, err
	}
	if u.imageBytes+len(res.ImagePart) > uiImageBudget {
		return nil, errors.New("Image omitted: the UI image budget is exhausted. Call ui_reset to capture more images.")
	}
	u.visualTransformed = true
	newID := rand.Text()
	entry := retainedImage{
		part:          res.ImagePart,
		sourceImageID: rootID,
		logicalW:      res.LogicalWidth,
		logicalH:      res.LogicalHeight,
		deliveredW:    res.DeliveredWidth,
		deliveredH:    res.DeliveredHeight,
	}
	var meta map[string]any
	rootScope, validRoot := u.viewportImageIDs[rootID]
	if _, validReq := u.viewportImageIDs[req.ImageID]; validReq && validRoot && u.viewportObservation != "" && pixelSrc.viewportObs == u.viewportObservation {
		newScope := viewportImageScope{rect: res.LogicalCrop, full: req.Crop == nil && rootScope.full}
		if !newScope.full && !rootScope.rect.Empty() {
			newScope.rect = res.LogicalCrop.Intersect(rootScope.rect)
		}
		if !newScope.rect.Empty() {
			if u.viewportImageIDs == nil {
				u.viewportImageIDs = map[string]viewportImageScope{}
			}
			u.viewportImageIDs[newID] = newScope
			entry.viewportObs = src.viewportObs
			entry.viewportScope = newScope
			meta = map[string]any{
				"viewportObservation": src.viewportObs,
				"viewportPixels":      true,
			}
		}
	}
	u.images[newID] = entry
	u.imageBytes += len(res.ImagePart)
	structured := map[string]any{
		"logical_width":  res.LogicalWidth,
		"logical_height": res.LogicalHeight,
		"image_width":    res.DeliveredWidth,
		"image_height":   res.DeliveredHeight,
		"crop": map[string]int{
			"x":      res.LogicalCrop.Min.X,
			"y":      res.LogicalCrop.Min.Y,
			"width":  res.LogicalCrop.Dx(),
			"height": res.LogicalCrop.Dy(),
		},
		"som": res.HasSOM,
	}
	if res.HasSOM {
		structured["grid_cols"] = res.GridCols
		structured["grid_rows"] = res.GridRows
	}
	payload := map[string]any{
		"content": []any{
			map[string]string{"type": "text", "text": res.LegendText},
			map[string]string{"type": "image", "image_id": newID},
		},
		"structuredContent": structured,
	}
	if meta != nil {
		payload["_meta"] = meta
	}
	return json.Marshal(payload)
}

func (u *uiExecution) retainImages(raw json.RawMessage, call uiruntime.Call) (json.RawMessage, error) {
	var result map[string]json.RawMessage
	if json.Unmarshal(raw, &result) != nil {
		return nil, errors.New("invalid UI result")
	}
	var content []json.RawMessage
	if len(result["content"]) == 0 {
		if result["_window_geometry"] != nil {
			delete(result, "_window_geometry")
			if cleaned, mErr := json.Marshal(result); mErr == nil {
				return cleaned, nil
			}
		}
		return raw, nil
	}
	if err := json.Unmarshal(result["content"], &content); err != nil {
		return nil, err
	}
	var window deliveredWindowFrame
	var options struct {
		PID      int64
		WindowID int64 `json:"window_id"`
		Visual   string
	}
	if geomRaw := result["_window_geometry"]; geomRaw != nil {
		delete(result, "_window_geometry")
		var geom windowGeometry
		if json.Unmarshal(geomRaw, &geom) == nil {
			u.storeWindowGeometry(geom)
		}
	} else if call.Namespace == "computer" && len(result["structuredContent"]) > 0 {
		var sc struct {
			SnapshotID   string             `json:"snapshot_id"`
			WindowBounds *cuaWindowBounds   `json:"window_bounds"`
			Elements     []cuaElementRecord `json:"elements"`
		}
		if json.Unmarshal(result["structuredContent"], &sc) == nil && sc.SnapshotID != "" && sc.WindowBounds != nil && sc.WindowBounds.Width > 0 && sc.WindowBounds.Height > 0 {
			elems := make([]windowElementGeometry, 0, len(sc.Elements))
			for _, el := range sc.Elements {
				if el.Frame == nil || el.Frame.W <= 0 || el.Frame.H <= 0 {
					continue
				}
				elems = append(elems, windowElementGeometry{Index: el.ElementIndex, X: el.Frame.X, Y: el.Frame.Y, W: el.Frame.W, H: el.Frame.H})
			}
			u.storeWindowGeometry(windowGeometry{SnapshotID: sc.SnapshotID, Bounds: *sc.WindowBounds, Elements: elems})
		}
	}
	if frame := result["_window_frame"]; frame != nil {
		delete(result, "_window_frame")
		if call.Namespace == "computer" && call.Method == "click" && json.Unmarshal(call.Arguments, &options) == nil && json.Unmarshal(frame, &window.frameFingerprint) == nil {
			window.pid, window.windowID = options.PID, options.WindowID
		}
	}
	var meta struct {
		ViewportObservation string `json:"viewportObservation"`
		ViewportPixels      bool   `json:"viewportPixels"`
	}
	if call.Namespace == "browser" && call.Method == "take_screenshot" {
		_ = json.Unmarshal(result["_meta"], &meta)
	}
	kept := make([]json.RawMessage, 0, len(content))
	for _, part := range content {
		var kind struct{ Type string }
		if json.Unmarshal(part, &kind) != nil {
			return nil, errors.New("invalid UI content")
		}
		if kind.Type != "image" {
			kept = append(kept, part)
			continue
		}
		if window.Pixels != "" {
			status := "changed"
			switch {
			case u.delivered.pid != window.pid || u.delivered.windowID != window.windowID || u.delivered.Width != window.Width || u.delivered.Height != window.Height:
				status = "baseline"
			case u.delivered == window:
				status = "unchanged"
			}
			result["visual_status"], _ = json.Marshal(status)
			if options.Visual == "if_changed" && status == "unchanged" {
				continue
			}
		}
		var info imageScaleInfo
		var rawSource []byte
		var scaleNote string
		var decodedOK bool
		var prepErr error
		switch {
		case call.Namespace == "browser":
			part, info, rawSource, scaleNote, decodedOK, prepErr = prepareOptimalImagePart(part, optimalScreenshotMaxEdge, "browser", meta.ViewportPixels)
		default:
			// Scale wide (>1280px) desktop frames for delivery after retaining
			// full logical source bytes for zoom crops (cua_images already fingerprinted).
			part, info, rawSource, scaleNote, decodedOK, prepErr = prepareOptimalImagePart(part, optimalScreenshotMaxEdge, "desktop", false)
		}
		if prepErr != nil {
			if window.Pixels != "" {
				result["visual_status"] = json.RawMessage(`"unavailable"`)
			}
			note, _ := json.Marshal(map[string]string{
				"type": "text",
				"text": "Image omitted: " + prepErr.Error() + ". Capture a smaller viewport or region.",
			})
			kept = append(kept, note)
			continue
		}
		if u.imageBytes+len(part) > uiImageBudget {
			if window.Pixels != "" {
				result["visual_status"] = json.RawMessage(`"unavailable"`)
			}
			note, _ := json.Marshal(map[string]string{"type": "text", "text": "Image omitted: the UI image budget is exhausted. Call ui_reset to capture more images."})
			kept = append(kept, note)
			continue
		}
		id := rand.Text()
		entry := retainedImage{
			part:       part,
			window:     window,
			logicalW:   info.LogicalWidth,
			logicalH:   info.LogicalHeight,
			deliveredW: info.ImageWidth,
			deliveredH: info.ImageHeight,
		}
		if meta.ViewportPixels {
			scope := viewportImageScope{full: true}
			if decodedOK && info.LogicalWidth > 0 && info.LogicalHeight > 0 {
				scope.rect = image.Rect(0, 0, info.LogicalWidth, info.LogicalHeight)
			}
			if u.viewportImageIDs == nil {
				u.viewportImageIDs = map[string]viewportImageScope{}
			}
			u.viewportImageIDs[id] = scope
			entry.viewportObs = meta.ViewportObservation
			entry.viewportScope = scope
		}
		u.images[id] = entry
		u.imageBytes += len(part)
		if decodedOK && len(rawSource) > 0 {
			u.storeZoomSource(id, rawSource)
		}
		if scaleNote != "" {
			notePart, _ := json.Marshal(map[string]string{"type": "text", "text": scaleNote})
			kept = append(kept, notePart)
		}
		handle, _ := json.Marshal(map[string]string{"type": "image", "image_id": id})
		kept = append(kept, handle)
	}
	result["content"], _ = json.Marshal(kept)
	return json.Marshal(result)
}

// returnedImages selects the screenshots of a driver observation the script
// returned without emitting anything, so returning a view shows it to the
// model. The observation itself stays in the summary's value.
func (u *uiExecution) returnedImages(value json.RawMessage) []json.RawMessage {
	var observation struct {
		Content []json.RawMessage `json:"content"`
	}
	if json.Unmarshal(value, &observation) != nil {
		return nil
	}
	parts := observation.Content
	if parts == nil {
		parts = []json.RawMessage{value}
	}
	var images []json.RawMessage
	for _, part := range parts {
		var handle struct {
			Type    string `json:"type"`
			ImageID string `json:"image_id"`
		}
		if json.Unmarshal(part, &handle) == nil && handle.Type == "image" && u.images[handle.ImageID].part != nil {
			images = append(images, part)
		}
	}
	return images
}

func capEmittedText(text string, emittedTextBytes *int) (string, bool) {
	if emittedTextBytes == nil {
		return capReturnedText(text, maxReturnedTextBytes), true
	}
	if *emittedTextBytes > maxReturnedTextBytes {
		return "", false
	}
	remaining := maxReturnedTextBytes - *emittedTextBytes
	if remaining <= 0 {
		*emittedTextBytes = maxReturnedTextBytes + 1
		return "...(emitted text limit reached; remaining emitted text omitted)", true
	}
	capped := capReturnedText(text, remaining)
	*emittedTextBytes += len(capped)
	if *emittedTextBytes > maxReturnedTextBytes {
		*emittedTextBytes = maxReturnedTextBytes
	}
	return capped, true
}

func (u *uiExecution) expandContent(raw json.RawMessage, depth int, hasImage, deliveredViewport, deliveredViewportFull *bool, deliveredViewportRects *[]image.Rectangle, lastWindow *deliveredWindowFrame, emittedTextBytes *int) ([]json.RawMessage, error) {
	if depth > 1 {
		return nil, errors.New("UI content envelopes cannot be nested")
	}
	var text string
	if json.Unmarshal(raw, &text) == nil {
		capped, keep := capEmittedText(text, emittedTextBytes)
		if !keep {
			return nil, nil
		}
		part, _ := json.Marshal(map[string]string{"type": "text", "text": capped})
		return []json.RawMessage{part}, nil
	}
	var object struct {
		Type    string            `json:"type"`
		Text    string            `json:"text"`
		ImageID string            `json:"image_id"`
		Content []json.RawMessage `json:"content"`
	}
	if json.Unmarshal(raw, &object) != nil {
		capped, keep := capEmittedText(string(raw), emittedTextBytes)
		if !keep {
			return nil, nil
		}
		part, _ := json.Marshal(map[string]string{"type": "text", "text": capped})
		return []json.RawMessage{part}, nil
	}
	if object.Type == "image" {
		image, ok := u.images[object.ImageID]
		if !ok {
			return nil, errors.New("UI image handle is stale or unavailable")
		}
		*hasImage = true
		if scope, ok := u.viewportImageIDs[object.ImageID]; ok {
			*deliveredViewport = true
			if scope.full {
				*deliveredViewportFull = true
			} else if !scope.rect.Empty() {
				*deliveredViewportRects = append(*deliveredViewportRects, scope.rect)
			}
		}
		if image.window.Pixels != "" {
			*lastWindow = image.window
		}
		return []json.RawMessage{image.part}, nil
	}
	if object.Content != nil {
		var out []json.RawMessage
		for _, c := range object.Content {
			parts, err := u.expandContent(c, depth+1, hasImage, deliveredViewport, deliveredViewportFull, deliveredViewportRects, lastWindow, emittedTextBytes)
			if err != nil {
				return nil, err
			}
			out = append(out, parts...)
		}
		return out, nil
	}
	if object.Type == "text" {
		capped, keep := capEmittedText(object.Text, emittedTextBytes)
		if !keep {
			return nil, nil
		}
		part, _ := json.Marshal(map[string]string{"type": "text", "text": capped})
		return []json.RawMessage{part}, nil
	}
	if object.Type == "resource_link" || object.Type == "resource" {
		if emittedTextBytes != nil {
			if *emittedTextBytes+len(raw) <= maxReturnedTextBytes {
				*emittedTextBytes += len(raw)
				return []json.RawMessage{raw}, nil
			}
			capped, keep := capEmittedText(string(raw), emittedTextBytes)
			if !keep {
				return nil, nil
			}
			part, _ := json.Marshal(map[string]string{"type": "text", "text": capped})
			return []json.RawMessage{part}, nil
		}
		return []json.RawMessage{raw}, nil
	}
	capped, keep := capEmittedText(string(raw), emittedTextBytes)
	if !keep {
		return nil, nil
	}
	part, _ := json.Marshal(map[string]string{"type": "text", "text": capped})
	return []json.RawMessage{part}, nil
}

func (u *uiExecution) close() error {
	u.closeOnce.Do(func() {
		u.cancel()
		if u.prewarmDone != nil {
			<-u.prewarmDone
		}
		if u.server != nil {
			_ = u.server.server.Close()
		}
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		if err := u.engine.Close(ctx); err != nil {
			u.closeErr = errors.Join(mcpproxy.ErrCleanupUnconfirmed, err)
		}
	})
	return u.closeErr
}
