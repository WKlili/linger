package main

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"os"
	"os/signal"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/computerconfig"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/localmodels"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/runtimesetup"
	wire "github.com/simplexai-labs/linger/contracts-go/runnergateway"
)

const runtimeSetupCLISchema = "linger.daemon.runtime-setup/v1"

type runtimeSetupCLIEvent struct {
	Schema          string                   `json:"schema"`
	Event           string                   `json:"event"`
	Status          *wire.RuntimeSetupStatus `json:"status,omitempty"`
	BrowserCaptured *bool                    `json:"browser_captured,omitempty"`
	Executable      string                   `json:"executable,omitempty"`
	Version         string                   `json:"version,omitempty"`
	Installed       *bool                    `json:"installed,omitempty"`
	Authenticated   *bool                    `json:"authenticated,omitempty"`
	Code            string                   `json:"code,omitempty"`
	Message         string                   `json:"message,omitempty"`
	Retryable       *bool                    `json:"retryable,omitempty"`
}

type runtimeSetupCLIDeps struct {
	discover      func(ctx context.Context, options provider.DiscoveryOptions) (provider.DiscoveryResult, error)
	installRunner func(ctx context.Context, runtimeKind string, env map[string]string, onProgress func(completed, total int64)) error
	loginStarter  func(ctx context.Context, runtimeKind, executable, method string, env map[string]string) (*runtimesetup.OAuthSession, error)
}

type runtimeSetupCLIArgs struct {
	verb        string
	runtimeKind string
	harnessRoot string
	stateDir    string
	pythonPath  string
	moduleDir   string
	baseDir     string
	nodePath    string
	executable  string
	method      string
}

type runtimeSetupCLIWriter struct {
	mu  sync.Mutex
	out io.Writer
}

func (w *runtimeSetupCLIWriter) event(event runtimeSetupCLIEvent) {
	event.Schema = runtimeSetupCLISchema
	encoded, err := json.Marshal(event)
	if err != nil {
		return
	}
	w.mu.Lock()
	_, _ = w.out.Write(append(encoded, '\n'))
	w.mu.Unlock()
}

func (w *runtimeSetupCLIWriter) err(code, message string, retryable bool) {
	w.event(runtimeSetupCLIEvent{
		Event:     "error",
		Code:      code,
		Message:   message,
		Retryable: &retryable,
	})
}

type runtimeSetupCLIDiagTracker struct {
	runtimeKind string
	discover    func(ctx context.Context, options provider.DiscoveryOptions) (provider.DiscoveryResult, error)
	resolveOpts func() provider.DiscoveryOptions

	mu      sync.RWMutex
	latest  provider.RuntimeDiagnostic
	hasDiag bool
}

func (t *runtimeSetupCLIDiagTracker) refresh(ctx context.Context) {
	result, err := t.discover(ctx, t.resolveOpts())
	if err != nil {
		return
	}
	for _, diag := range result.Diagnostics {
		if diag.Type == t.runtimeKind {
			t.mu.Lock()
			t.latest = diag
			t.hasDiag = true
			t.mu.Unlock()
			return
		}
	}
}

func (t *runtimeSetupCLIDiagTracker) status(rt string) string {
	if rt != t.runtimeKind {
		return ""
	}
	t.mu.RLock()
	defer t.mu.RUnlock()
	if !t.hasDiag {
		return ""
	}
	return t.latest.Status
}

func (t *runtimeSetupCLIDiagTracker) executable(rt string) string {
	if rt != t.runtimeKind {
		return ""
	}
	t.mu.RLock()
	defer t.mu.RUnlock()
	if !t.hasDiag {
		return ""
	}
	if t.latest.EntryPath != "" {
		return t.latest.EntryPath
	}
	return t.latest.ExecutablePath
}

func (t *runtimeSetupCLIDiagTracker) snapshot() provider.RuntimeDiagnostic {
	t.mu.RLock()
	defer t.mu.RUnlock()
	return t.latest
}

// runRuntimeSetupCLI runs stateless headless runtime install or OAuth login
// using the exact same runtimesetup.Manager and localmodels harness pipeline as
// the resident daemon, so Desktop Setup and Linger Installer share one engine
// with Web Settings.
func runRuntimeSetupCLI(
	ctx context.Context,
	args []string,
	environment map[string]string,
	stdin io.Reader,
	stdout io.Writer,
) int {
	sigCtx, stopSignals := signal.NotifyContext(ctx, os.Interrupt, syscall.SIGTERM)
	defer stopSignals()
	return runRuntimeSetupCLIWithDeps(sigCtx, args, environment, stdin, stdout, runtimeSetupCLIDeps{})
}

func parseRuntimeSetupCLIArgs(args []string) (runtimeSetupCLIArgs, error) {
	if len(args) == 0 {
		return runtimeSetupCLIArgs{}, errors.New("runtime-setup requires a subcommand: install or login.")
	}
	verb := args[0]
	if verb != "install" && verb != "login" {
		return runtimeSetupCLIArgs{}, fmt.Errorf("Unsupported runtime-setup subcommand: %s", verb)
	}

	flags := flag.NewFlagSet("runtime-setup "+verb, flag.ContinueOnError)
	flags.SetOutput(io.Discard)
	parsed := runtimeSetupCLIArgs{verb: verb}
	var asJSONL bool
	flags.StringVar(&parsed.runtimeKind, "runtime", "", "runtime kind (codex, claude, antigravity)")
	flags.StringVar(&parsed.harnessRoot, "harness-root", "", "managed harness root directory")
	flags.StringVar(&parsed.stateDir, "state-dir", "", "localmodels state directory")
	flags.StringVar(&parsed.pythonPath, "python", "", "localmodels python executable")
	flags.StringVar(&parsed.moduleDir, "module-dir", "", "localmodels module directory")
	flags.StringVar(&parsed.baseDir, "base-dir", "", "localmodels models base directory")
	flags.StringVar(&parsed.nodePath, "node", "", "bundled Node.js executable")
	flags.StringVar(&parsed.executable, "executable", "", "explicit runtime executable path")
	flags.StringVar(&parsed.method, "method", "", "login method for codex (browser or device)")
	flags.BoolVar(&asJSONL, "jsonl", true, "emit newline-delimited JSON events")
	if err := flags.Parse(args[1:]); err != nil {
		return runtimeSetupCLIArgs{}, fmt.Errorf("Invalid runtime-setup arguments: %w", err)
	}
	if flags.NArg() != 0 {
		return runtimeSetupCLIArgs{}, errors.New("runtime-setup does not accept positional arguments.")
	}
	if !asJSONL {
		return runtimeSetupCLIArgs{}, errors.New("runtime-setup only supports --jsonl output.")
	}
	parsed.runtimeKind = strings.TrimSpace(parsed.runtimeKind)
	if parsed.runtimeKind == "" {
		return runtimeSetupCLIArgs{}, errors.New("--runtime is required.")
	}
	for name, val := range map[string]string{
		"--harness-root": parsed.harnessRoot,
		"--state-dir":    parsed.stateDir,
		"--python":       parsed.pythonPath,
		"--module-dir":   parsed.moduleDir,
		"--base-dir":     parsed.baseDir,
		"--node":         parsed.nodePath,
		"--executable":   parsed.executable,
	} {
		trimmed := strings.TrimSpace(val)
		if trimmed != "" && !filepath.IsAbs(trimmed) {
			return runtimeSetupCLIArgs{}, fmt.Errorf("%s must be an absolute path.", name)
		}
	}
	parsed.harnessRoot = strings.TrimSpace(parsed.harnessRoot)
	parsed.stateDir = strings.TrimSpace(parsed.stateDir)
	parsed.pythonPath = strings.TrimSpace(parsed.pythonPath)
	parsed.moduleDir = strings.TrimSpace(parsed.moduleDir)
	parsed.baseDir = strings.TrimSpace(parsed.baseDir)
	parsed.nodePath = strings.TrimSpace(parsed.nodePath)
	parsed.executable = strings.TrimSpace(parsed.executable)
	parsed.method = strings.TrimSpace(parsed.method)
	if parsed.harnessRoot == "" && parsed.stateDir != "" {
		parsed.harnessRoot = localmodels.HarnessRoot(parsed.stateDir)
	}
	return parsed, nil
}

func resolveRuntimeSetupCLIToolHandle(parsed runtimeSetupCLIArgs, environment map[string]string) *localmodels.ToolHandle {
	if parsed.pythonPath == "" || parsed.moduleDir == "" {
		return nil
	}
	configured := &localmodels.Tool{
		Python:          parsed.pythonPath,
		ModuleDirectory: parsed.moduleDir,
		StateDirectory:  parsed.stateDir,
		BaseDirectory:   parsed.baseDir,
	}
	lingerVersion, allowMissingLinger := resolveHeadlessLocalModelsCompat(environment, false, false, "")
	handle, _ := resolveStartupLocalModelsTool(configured, environment, startupLocalModelsOptions{
		retireStale:               false,
		allowMissingLingerVersion: allowMissingLinger,
		lingerVersionOverride:     lingerVersion,
	})
	return handle
}

func makeRuntimeSetupDiscoveryResolver(parsed runtimeSetupCLIArgs, environment map[string]string) func() provider.DiscoveryOptions {
	configuredPaths := map[string]string{}
	if parsed.executable != "" {
		configuredPaths[parsed.runtimeKind] = parsed.executable
	}
	return func() provider.DiscoveryOptions {
		bundledPaths, bundledPiVersion := resolveProbeBundled()
		var managedPaths map[string]string
		if parsed.harnessRoot != "" {
			managedPaths = localmodels.ResolveHarnessPaths(parsed.harnessRoot, bundledPiVersion)
		}
		opts, err := computerconfig.RuntimeDiscoveryOptions(computerconfig.RuntimeDiscoveryRequest{
			ConfiguredPaths:      configuredPaths,
			ManagedPaths:         managedPaths,
			BundledPaths:         bundledPaths,
			Environment:          environment,
			Runtimes:             []string{parsed.runtimeKind},
			SkipModelCatalog:     true,
			RequireAbsolutePaths: true,
		})
		if err != nil {
			return provider.DiscoveryOptions{
				ConfiguredPaths:  configuredPaths,
				ManagedPaths:     managedPaths,
				Environment:      computerconfig.RuntimeEnvironment(environment, ""),
				Runtimes:         []string{parsed.runtimeKind},
				SkipModelCatalog: true,
			}
		}
		return opts
	}
}

func runRuntimeSetupCLIWithDeps(
	ctx context.Context,
	args []string,
	environment map[string]string,
	stdin io.Reader,
	stdout io.Writer,
	deps runtimeSetupCLIDeps,
) int {
	writer := &runtimeSetupCLIWriter{out: stdout}
	parsed, err := parseRuntimeSetupCLIArgs(args)
	if err != nil {
		writer.err("RUNTIME_SETUP_INVALID", err.Error(), false)
		return 2
	}

	discoverFn := deps.discover
	if discoverFn == nil {
		discoverFn = provider.NewTerminalEnvironmentCache().Discover
	}
	resolveOpts := makeRuntimeSetupDiscoveryResolver(parsed, environment)
	tracker := &runtimeSetupCLIDiagTracker{
		runtimeKind: parsed.runtimeKind,
		discover:    discoverFn,
		resolveOpts: resolveOpts,
	}

	runCtx, cancelRun := context.WithCancel(ctx)
	defer cancelRun()

	var (
		managerPtr   atomic.Pointer[runtimesetup.Manager]
		loginReadyCh = make(chan struct{})
	)
	if parsed.verb == "login" && stdin != nil {
		go readRuntimeSetupLoginStdin(runCtx, cancelRun, stdin, &managerPtr, loginReadyCh, parsed.runtimeKind, writer.err)
	}

	probeCtx, probeCancel := context.WithTimeout(runCtx, 45*time.Second)
	tracker.refresh(probeCtx)
	probeCancel()
	if parsed.verb == "login" && runCtx.Err() != nil {
		writer.err("RUNTIME_SETUP_CANCELED", "Sign-in was canceled.", true)
		return 130
	}

	doneCh := make(chan wire.RuntimeSetupStatus, 1)
	var manager *runtimesetup.Manager
	manager = runtimesetup.New(runtimesetup.Options{
		ToolHandle:              resolveRuntimeSetupCLIToolHandle(parsed, environment),
		HarnessRoot:             parsed.harnessRoot,
		NodeExecutable:          parsed.nodePath,
		ResolveEnvironment:      func() map[string]string { return computerconfig.RuntimeEnvironment(environment, "") },
		ResolveDiscoveryOptions: resolveOpts,
		CurrentExecutable:       tracker.executable,
		CurrentStatus:           tracker.status,
		RefreshDiagnostics:      tracker.refresh,
		ProbeRuntimeReady: func(probeCtx context.Context, runtimeKind string) bool {
			opts := resolveOpts()
			opts.Runtimes = []string{runtimeKind}
			opts.SkipModelCatalog = true
			result, discoverErr := discoverFn(probeCtx, opts)
			if discoverErr != nil {
				return false
			}
			for _, diag := range result.Diagnostics {
				if diag.Type == runtimeKind && diag.Status == "ready" {
					tracker.mu.Lock()
					tracker.latest = diag
					tracker.hasDiag = true
					tracker.mu.Unlock()
					return true
				}
			}
			return false
		},
		InstallRunner: deps.installRunner,
		LoginStarter:  deps.loginStarter,
		OnEvent: func(status wire.RuntimeSetupStatus) {
			copied := status
			ev := runtimeSetupCLIEvent{
				Event:  "status",
				Status: &copied,
			}
			if status.Phase == "awaiting_oauth" && manager != nil && manager.BrowserCaptured(parsed.runtimeKind) {
				captured := true
				ev.BrowserCaptured = &captured
			}
			writer.event(ev)
			switch status.Phase {
			case "ready", "failed":
				select {
				case doneCh <- status:
				default:
				}
			case "installed":
				if parsed.verb == "install" {
					select {
					case doneCh <- status:
					default:
					}
				}
			}
		},
	})
	managerPtr.Store(manager)
	defer manager.Close()

	if parsed.verb == "install" {
		return runRuntimeSetupCLIInstall(runCtx, parsed, manager, tracker, writer, doneCh)
	}
	return runRuntimeSetupCLILogin(runCtx, parsed, manager, loginReadyCh, tracker, writer, doneCh)
}

func runRuntimeSetupCLIInstall(
	ctx context.Context,
	parsed runtimeSetupCLIArgs,
	manager *runtimesetup.Manager,
	tracker *runtimeSetupCLIDiagTracker,
	writer *runtimeSetupCLIWriter,
	doneCh <-chan wire.RuntimeSetupStatus,
) int {
	initial, err := manager.Act(ctx, runtimesetup.ActRequest{
		Runtime: parsed.runtimeKind,
		Action:  "install",
	})
	if err != nil {
		return emitCLISetupError(err, writer.err)
	}
	if initial.Phase == "ready" || initial.Phase == "installed" || initial.Phase == "failed" {
		statusCopy := initial
		writer.event(runtimeSetupCLIEvent{Event: "status", Status: &statusCopy})
		return emitRuntimeSetupCLIResult(initial, tracker, writer)
	}
	select {
	case finalStatus := <-doneCh:
		return emitRuntimeSetupCLIResult(finalStatus, tracker, writer)
	case <-ctx.Done():
		manager.Close()
		writer.err("RUNTIME_SETUP_CANCELED", "Runtime installation was canceled.", true)
		return 130
	}
}

func runRuntimeSetupCLILogin(
	loginCtx context.Context,
	parsed runtimeSetupCLIArgs,
	manager *runtimesetup.Manager,
	loginReadyCh chan struct{},
	tracker *runtimeSetupCLIDiagTracker,
	writer *runtimeSetupCLIWriter,
	doneCh <-chan wire.RuntimeSetupStatus,
) int {
	initial, err := manager.Act(loginCtx, runtimesetup.ActRequest{
		Runtime: parsed.runtimeKind,
		Action:  "login",
		Method:  parsed.method,
	})
	if loginCtx.Err() != nil {
		manager.Close()
		writer.err("RUNTIME_SETUP_CANCELED", "Sign-in was canceled.", true)
		return 130
	}
	if err != nil {
		return emitCLISetupError(err, writer.err)
	}
	if initial.Phase == "ready" || initial.Phase == "failed" {
		statusCopy := initial
		writer.event(runtimeSetupCLIEvent{Event: "status", Status: &statusCopy})
		return emitRuntimeSetupCLIResult(initial, tracker, writer)
	}
	close(loginReadyCh)

	select {
	case finalStatus := <-doneCh:
		return emitRuntimeSetupCLIResult(finalStatus, tracker, writer)
	case <-loginCtx.Done():
		manager.Close()
		writer.err("RUNTIME_SETUP_CANCELED", "Sign-in was canceled.", true)
		return 130
	}
}

func emitRuntimeSetupCLIResult(
	finalStatus wire.RuntimeSetupStatus,
	tracker *runtimeSetupCLIDiagTracker,
	writer *runtimeSetupCLIWriter,
) int {
	if finalStatus.Phase == "failed" {
		code := "RUNTIME_SETUP_FAILED"
		msg := "Runtime setup failed."
		retryable := true
		if finalStatus.Error != nil {
			if finalStatus.Error.Code != "" {
				code = finalStatus.Error.Code
			}
			if finalStatus.Error.Message != "" {
				msg = finalStatus.Error.Message
			}
			retryable = finalStatus.Error.Retryable
		}
		writer.err(code, msg, retryable)
		return 1
	}
	diag := tracker.snapshot()
	exe := diag.EntryPath
	if exe == "" {
		exe = diag.ExecutablePath
	}
	installed := diag.Status != "not_installed" && (exe != "" || finalStatus.Phase == "installed" || finalStatus.Phase == "ready")
	authenticated := diag.Status == "ready" || finalStatus.Phase == "ready"
	statusCopy := finalStatus
	writer.event(runtimeSetupCLIEvent{
		Event:         "result",
		Status:        &statusCopy,
		Executable:    exe,
		Version:       sanitizeProbeVersion(diag.Version),
		Installed:     &installed,
		Authenticated: &authenticated,
	})
	return 0
}

func readRuntimeSetupLoginStdin(
	ctx context.Context,
	cancelLogin context.CancelFunc,
	stdin io.Reader,
	managerPtr *atomic.Pointer[runtimesetup.Manager],
	loginReadyCh <-chan struct{},
	runtimeKind string,
	writeError func(code, message string, retryable bool),
) {
	scanner := bufio.NewScanner(stdin)
	scanner.Buffer(make([]byte, 0, 8192), 64*1024)
	for scanner.Scan() {
		if ctx.Err() != nil {
			return
		}
		line := strings.TrimSpace(scanner.Text())
		if line == "" {
			continue
		}
		var payload struct {
			Action string `json:"action"`
			Code   string `json:"code"`
		}
		isJSON := strings.HasPrefix(line, "{") && json.Unmarshal([]byte(line), &payload) == nil
		if isJSON && payload.Action == "cancel" {
			if mgr := managerPtr.Load(); mgr != nil {
				_, _ = mgr.Act(context.Background(), runtimesetup.ActRequest{Runtime: runtimeKind, Action: "cancel"})
			}
			cancelLogin()
			return
		}
		code := line
		if isJSON {
			if payload.Action != "submit_code" {
				continue
			}
			code = payload.Code
		}
		select {
		case <-loginReadyCh:
		case <-ctx.Done():
			return
		}
		if mgr := managerPtr.Load(); mgr != nil {
			if _, err := mgr.Act(ctx, runtimesetup.ActRequest{
				Runtime: runtimeKind,
				Action:  "submit_code",
				Code:    code,
			}); err != nil && ctx.Err() == nil {
				emitCLISetupError(err, writeError)
			}
		}
	}
}

func emitCLISetupError(err error, writeError func(code, message string, retryable bool)) int {
	var setupErr *runtimesetup.SetupError
	if errors.As(err, &setupErr) {
		writeError(setupErr.Code, setupErr.Message, setupErr.Retryable)
		return 1
	}
	writeError("RUNTIME_SETUP_FAILED", err.Error(), true)
	return 1
}
