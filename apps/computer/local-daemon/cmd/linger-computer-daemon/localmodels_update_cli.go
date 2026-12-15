package main

import (
	"context"
	"crypto/ed25519"
	"encoding/json"
	"flag"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"path/filepath"
	"strings"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/computerconfig"
	lingercontrol "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/control"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/transport"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/localmodels"
)

const localModelsUpdateSchema = "localmodels.daemon-kit-update/v1"

type localModelsUpdateCLIResponse struct {
	Schema    string                      `json:"schema"`
	OK        bool                        `json:"ok"`
	Delegated bool                        `json:"delegated,omitempty"`
	Status    localmodels.KitUpdateStatus `json:"status"`
	Error     string                      `json:"error,omitempty"`
}

type localModelsUpdateCLIHooks struct {
	publicKeys         map[string]ed25519.PublicKey
	httpClient         *http.Client
	disableNpmFallback bool
}

func runLocalModelsUpdateCLI(ctx context.Context, args []string, environment map[string]string, stdout io.Writer) int {
	return runLocalModelsUpdateCLIWithHooks(ctx, args, environment, stdout, localModelsUpdateCLIHooks{})
}

func runLocalModelsUpdateCLIWithHooks(
	ctx context.Context,
	args []string,
	environment map[string]string,
	stdout io.Writer,
	hooks localModelsUpdateCLIHooks,
) int {
	flags := flag.NewFlagSet("localmodels update", flag.ContinueOnError)
	flags.SetOutput(io.Discard)

	var (
		wantStatus, wantCheck, wantApply, wantRollback, wantDismiss bool
		forceRetry, offline, asJSON                                 bool
		channel, feedURL                                            string
		timeout                                                     time.Duration
		daemonStateDir, configPath, toolsRoot                       string
		stateDir, baseDir, pythonPath, moduleDir                    string
	)

	flags.BoolVar(&wantStatus, "status", false, "report current kit update status")
	flags.BoolVar(&wantCheck, "check", false, "check signed channels for a newer compatible kit")
	flags.BoolVar(&wantApply, "apply", false, "download, verify, smoke-test, and activate the latest compatible kit")
	flags.BoolVar(&wantRollback, "rollback", false, "roll back to the previous verified kit")
	flags.BoolVar(&wantDismiss, "dismiss", false, "clear settled failure, rollback, or notice status")
	flags.StringVar(&channel, "channel", "", "explicit channel override (stable or next)")
	flags.StringVar(&feedURL, "feed-url", "", "optional HTTPS manifest feed base URL or direct manifest.json URL")
	flags.BoolVar(&forceRetry, "force-retry", false, "allow retrying a version recorded in rejected.json")
	flags.BoolVar(&offline, "offline", false, "bypass live Daemon control delegation and run directly")
	flags.BoolVar(&asJSON, "json", false, "emit JSON output")
	flags.DurationVar(&timeout, "timeout", 0, "operation timeout budget")
	flags.StringVar(&daemonStateDir, "daemon-state-dir", "", "optional resident Daemon state directory for control delegation")
	flags.StringVar(&configPath, "config", "", "optional Computer config.json path")
	flags.StringVar(&toolsRoot, "tools-root", "", "optional localmodels tools root directory")
	flags.StringVar(&stateDir, "state-dir", "", "localmodels state directory")
	flags.StringVar(&baseDir, "base-dir", "", "localmodels base directory")
	flags.StringVar(&pythonPath, "python", "", "localmodels Python executable")
	flags.StringVar(&moduleDir, "module-dir", "", "localmodels module directory")

	if err := flags.Parse(args); err != nil {
		writeLocalModelsUpdateCLIError(stdout, asJSON, fmt.Sprintf("Invalid localmodels update arguments: %v", err))
		return 2
	}
	if flags.NArg() > 0 {
		writeLocalModelsUpdateCLIError(stdout, asJSON, fmt.Sprintf("Unexpected arguments: %s", strings.Join(flags.Args(), " ")))
		return 2
	}

	mode, err := selectUpdateMode(wantStatus, wantCheck, wantApply, wantRollback, wantDismiss)
	if err != nil {
		writeLocalModelsUpdateCLIError(stdout, asJSON, err.Error())
		return 2
	}

	channel = strings.TrimSpace(channel)
	if channel != "" && channel != localmodels.KitChannelStable && channel != localmodels.KitChannelNext {
		writeLocalModelsUpdateCLIError(stdout, asJSON, "--channel must be stable or next.")
		return 2
	}

	feedURL = strings.TrimSpace(feedURL)
	if feedURL == "" {
		feedURL = strings.TrimSpace(environment["LINGER_LOCALMODELS_KIT_FEED_URL"])
	}
	if feedURL != "" {
		parsed, parseErr := url.Parse(feedURL)
		if parseErr != nil || !strings.EqualFold(parsed.Scheme, "https") || parsed.Host == "" || parsed.User != nil {
			writeLocalModelsUpdateCLIError(stdout, asJSON, "--feed-url must be a valid HTTPS URL without credentials.")
			return 2
		}
	}

	if timeout < 0 {
		writeLocalModelsUpdateCLIError(stdout, asJSON, "--timeout must not be negative.")
		return 2
	}
	if timeout == 0 {
		switch mode {
		case "apply":
			timeout = 15 * time.Minute
		case "check", "rollback":
			timeout = 60 * time.Second
		default:
			timeout = 15 * time.Second
		}
	}

	daemonStateDir = strings.TrimSpace(daemonStateDir)
	configPath = strings.TrimSpace(configPath)
	toolsRoot = strings.TrimSpace(toolsRoot)
	stateDir = strings.TrimSpace(stateDir)
	baseDir = strings.TrimSpace(baseDir)
	pythonPath = strings.TrimSpace(pythonPath)
	moduleDir = strings.TrimSpace(moduleDir)

	var computerID string
	var absoluteConfig string
	var hasConfig bool
	var desktopMode bool
	if configPath != "" {
		absCfg, absErr := filepath.Abs(configPath)
		if absErr != nil {
			writeLocalModelsUpdateCLIError(stdout, asJSON, fmt.Sprintf("Invalid --config path: %v", absErr))
			return 2
		}
		absoluteConfig = absCfg
		cfg, loadErr := computerconfig.Load(absoluteConfig, environment)
		if loadErr != nil {
			writeLocalModelsUpdateCLIError(stdout, asJSON, fmt.Sprintf("Could not load Computer config: %v", loadErr))
			return 2
		}
		hasConfig = true
		desktopMode = cfg.Desktop != nil
		computerID = cfg.ComputerID
		if daemonStateDir == "" {
			daemonStateDir = cfg.StateDirectory
		}
		if cfg.LocalModels != nil {
			if stateDir == "" {
				stateDir = cfg.LocalModels.StateDirectory
			}
			if baseDir == "" {
				baseDir = cfg.LocalModels.BaseDirectory
			}
			if pythonPath == "" {
				pythonPath = cfg.LocalModels.Python
			}
			if moduleDir == "" {
				moduleDir = cfg.LocalModels.ModuleDirectory
			}
		}
	}

	if stateDir == "" {
		stateDir = strings.TrimSpace(environment["LINGER_LOCALMODELS_STATE"])
	}
	if baseDir == "" {
		baseDir = strings.TrimSpace(environment["LINGER_LOCALMODELS_BASE_DIR"])
	}
	if pythonPath == "" {
		pythonPath = strings.TrimSpace(environment["LINGER_LOCALMODELS_PYTHON"])
	}
	if moduleDir == "" {
		moduleDir = strings.TrimSpace(environment["LINGER_LOCALMODELS_MODULE_DIR"])
	}

	for _, pair := range [][2]string{
		{"--daemon-state-dir", daemonStateDir},
		{"--tools-root", toolsRoot},
		{"--state-dir", stateDir},
		{"--base-dir", baseDir},
		{"--python", pythonPath},
		{"--module-dir", moduleDir},
	} {
		if pair[1] != "" && !filepath.IsAbs(pair[1]) {
			writeLocalModelsUpdateCLIError(stdout, asJSON, fmt.Sprintf("%s must be an absolute path.", pair[0]))
			return 2
		}
	}

	runCtx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()

	// Step 1: Delegate over the owner-only control socket when a live Daemon is
	// reachable so hot-swap runs in-process without restarting the Daemon.
	if !offline && daemonStateDir != "" {
		delegated, status, delErrMsg := tryDelegateLocalModelsUpdate(runCtx, daemonStateDir, mode, lingercontrol.LocalModelsKitUpdateRequest{
			Action:     mode,
			ForceRetry: forceRetry,
			Channel:    channel,
			FeedURL:    feedURL,
		})
		if delegated {
			return emitLocalModelsUpdateResult(stdout, asJSON, true, mode, status, delErrMsg)
		}
	}

	// Step 2: Standalone offline execution when the Daemon is stopped or --offline was requested.
	if stateDir != "" && mode != "status" {
		unlock, lockErr := localmodels.AcquireOfflineLifecycleLock(runCtx, stateDir)
		if lockErr != nil {
			writeLocalModelsUpdateCLIError(stdout, asJSON, fmt.Sprintf("Could not acquire localmodels lifecycle lock: %v", lockErr))
			return 1
		}
		defer unlock()
	}

	var configuredTool *localmodels.Tool
	if pythonPath != "" && moduleDir != "" {
		configuredTool = &localmodels.Tool{
			Python:          pythonPath,
			ModuleDirectory: moduleDir,
			StateDirectory:  stateDir,
			BaseDirectory:   baseDir,
		}
	}
	lingerVersion, allowMissingLinger := resolveCLILocalModelsCompat(environment, hasConfig, desktopMode, daemonStateDir)
	handle, res := resolveStartupLocalModelsTool(configuredTool, environment, startupLocalModelsOptions{
		retireStale:               false,
		allowMissingLingerVersion: allowMissingLinger,
		lingerVersionOverride:     lingerVersion,
		publicKeys:                hooks.publicKeys,
	})
	bundledCopy := res.BundledTool
	if bundledCopy == nil && configuredTool != nil {
		copied := *configuredTool
		bundledCopy = &copied
	}
	if toolsRoot == "" {
		toolsRoot = localmodels.KitToolsRoot(handle.Current())
	}
	if toolsRoot == "" {
		toolsRoot = localmodels.KitToolsRoot(configuredTool)
	}

	daemonVersion := strings.TrimSpace(transport.ReleaseVersion)
	var updateConfig func(string, string) error
	if absoluteConfig != "" {
		updateConfig = func(py, mod string) error {
			return computerconfig.UpdateLocalModelsTool(absoluteConfig, py, mod)
		}
	}

	updater := localmodels.NewKitUpdater(localmodels.KitUpdaterOptions{
		ToolHandle:                handle,
		BundledTool:               bundledCopy,
		ToolsRoot:                 toolsRoot,
		StateDirectory:            stateDir,
		BaseDirectory:             baseDir,
		ComputerID:                computerID,
		LingerVersion:             lingerVersion,
		DaemonVersion:             daemonVersion,
		AllowMissingLingerVersion: allowMissingLinger,
		Environment:               environment,
		UpdateComputerConfig:      updateConfig,
		PublicKeys:                hooks.publicKeys,
		HTTPClient:                hooks.httpClient,
		FeedBaseURL:               feedURL,
		DisableNpmFallback:        hooks.disableNpmFallback,
		DisableAutoCheck:          true,
	})
	defer updater.Close()

	var (
		status localmodels.KitUpdateStatus
		opErr  error
	)
	switch mode {
	case "status":
		status = updater.Status()
	case "check":
		status, opErr = updater.Check(runCtx, localmodels.KitCheckOptions{
			Channel:    channel,
			FeedURL:    feedURL,
			ForceRetry: forceRetry,
		})
	case "apply":
		status, opErr = updater.Apply(runCtx, localmodels.KitApplyOptions{
			Channel:    channel,
			FeedURL:    feedURL,
			ForceRetry: forceRetry,
		})
	case "rollback":
		status, opErr = updater.Rollback(runCtx)
	case "dismiss":
		status = updater.Dismiss()
	}

	errText := ""
	if opErr != nil {
		errText = opErr.Error()
	}
	return emitLocalModelsUpdateResult(stdout, asJSON, false, mode, status, errText)
}

func selectUpdateMode(wantStatus, wantCheck, wantApply, wantRollback, wantDismiss bool) (string, error) {
	chosen := make([]string, 0, 1)
	if wantStatus {
		chosen = append(chosen, "status")
	}
	if wantCheck {
		chosen = append(chosen, "check")
	}
	if wantApply {
		chosen = append(chosen, "apply")
	}
	if wantRollback {
		chosen = append(chosen, "rollback")
	}
	if wantDismiss {
		chosen = append(chosen, "dismiss")
	}
	if len(chosen) > 1 {
		return "", fmt.Errorf("choose only one of --status, --check, --apply, --rollback, or --dismiss (got %s)", strings.Join(chosen, ", "))
	}
	if len(chosen) == 0 {
		return "status", nil
	}
	return chosen[0], nil
}

func tryDelegateLocalModelsUpdate(
	ctx context.Context,
	daemonStateDir string,
	mode string,
	req lingercontrol.LocalModelsKitUpdateRequest,
) (delegated bool, status localmodels.KitUpdateStatus, errMsg string) {
	var (
		method = http.MethodPost
		body   json.RawMessage
	)
	if mode == "status" {
		method = http.MethodGet
	} else {
		encoded, marshalErr := json.Marshal(req)
		if marshalErr != nil {
			return false, localmodels.KitUpdateStatus{}, ""
		}
		body = encoded
	}
	resp, callErr := lingercontrol.Call(ctx, daemonStateDir, method, "/localmodels/kit-update", body)
	if callErr != nil {
		return false, localmodels.KitUpdateStatus{}, ""
	}
	if resp.Status == http.StatusNotImplemented || resp.Status == http.StatusNotFound {
		return false, localmodels.KitUpdateStatus{}, ""
	}
	var envelope struct {
		OK    bool            `json:"ok"`
		Data  json.RawMessage `json:"data"`
		Error *struct {
			Code    string `json:"code"`
			Message string `json:"message"`
		} `json:"error"`
	}
	if json.Unmarshal(resp.Body, &envelope) != nil {
		return false, localmodels.KitUpdateStatus{}, ""
	}
	if !envelope.OK {
		msg := "daemon localmodels kit update failed"
		if envelope.Error != nil && envelope.Error.Message != "" {
			msg = envelope.Error.Message
		}
		return true, localmodels.KitUpdateStatus{State: localmodels.KitUpdateStateFailed, ErrorMessage: msg}, msg
	}
	if json.Unmarshal(envelope.Data, &status) != nil {
		return false, localmodels.KitUpdateStatus{}, ""
	}
	return true, status, ""
}

func updateStatusSucceeded(mode string, status localmodels.KitUpdateStatus, errText string) bool {
	if errText != "" {
		return false
	}
	switch mode {
	case "status", "dismiss":
		return status.State != localmodels.KitUpdateStateFailed
	case "check":
		return status.State != localmodels.KitUpdateStateFailed
	case "apply":
		return status.State == localmodels.KitUpdateStateUpToDate
	case "rollback":
		return status.State == localmodels.KitUpdateStateRolledBack
	default:
		return status.State != localmodels.KitUpdateStateFailed
	}
}

func emitLocalModelsUpdateResult(
	stdout io.Writer,
	asJSON bool,
	delegated bool,
	mode string,
	status localmodels.KitUpdateStatus,
	errText string,
) int {
	ok := updateStatusSucceeded(mode, status, errText)
	if errText == "" && !ok && status.ErrorMessage != "" {
		errText = status.ErrorMessage
	}
	if asJSON {
		encoded, err := json.Marshal(localModelsUpdateCLIResponse{
			Schema:    localModelsUpdateSchema,
			OK:        ok,
			Delegated: delegated,
			Status:    status,
			Error:     errText,
		})
		if err != nil {
			return 1
		}
		if _, err := stdout.Write(append(encoded, '\n')); err != nil {
			return 1
		}
	} else {
		_, _ = fmt.Fprintln(stdout, formatLocalModelsUpdateSummary(status, delegated, errText))
	}
	if !ok {
		return 1
	}
	return 0
}

func formatLocalModelsUpdateSummary(status localmodels.KitUpdateStatus, delegated bool, errText string) string {
	via := "offline"
	if delegated {
		via = "daemon"
	}
	parts := []string{fmt.Sprintf("localmodels kit update (%s): state=%s", via, status.State)}
	if status.CurrentVersion != "" {
		parts = append(parts, fmt.Sprintf("current=%s (%s)", status.CurrentVersion, status.CurrentOrigin))
	}
	if status.AvailableVersion != "" {
		parts = append(parts, fmt.Sprintf("available=%s", status.AvailableVersion))
	}
	if status.IncompatibleReason != "" {
		parts = append(parts, fmt.Sprintf("incompatible=%s", status.IncompatibleReason))
		if status.MinLingerVersion != "" {
			parts = append(parts, fmt.Sprintf("min_linger=%s", status.MinLingerVersion))
		}
	}
	if status.RolledBackFrom != "" {
		parts = append(parts, fmt.Sprintf("rolled_back=%s->%s", status.RolledBackFrom, status.RolledBackTo))
	}
	if errText != "" {
		parts = append(parts, fmt.Sprintf("error=%s", errText))
	} else if status.ErrorMessage != "" && status.State == localmodels.KitUpdateStateFailed {
		parts = append(parts, fmt.Sprintf("error=%s", status.ErrorMessage))
	}
	return strings.Join(parts, " ")
}

func writeLocalModelsUpdateCLIError(stdout io.Writer, asJSON bool, message string) {
	if asJSON {
		encoded, err := json.Marshal(localModelsUpdateCLIResponse{
			Schema: localModelsUpdateSchema,
			OK:     false,
			Status: localmodels.KitUpdateStatus{
				State:        localmodels.KitUpdateStateFailed,
				ErrorMessage: message,
			},
			Error: message,
		})
		if err == nil {
			_, _ = stdout.Write(append(encoded, '\n'))
			return
		}
	}
	_, _ = fmt.Fprintln(stdout, message)
}
