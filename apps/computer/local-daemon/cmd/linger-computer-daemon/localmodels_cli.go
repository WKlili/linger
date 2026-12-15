package main

import (
	"context"
	"encoding/json"
	"flag"
	"fmt"
	"io"
	"net/http"
	"path/filepath"
	"runtime"
	"strings"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/computerconfig"
	lingercontrol "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/control"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/localmodels"
)

const localModelsStopSchema = "localmodels.daemon-stop/v1"

type localModelsStopCLIResponse struct {
	Schema           string   `json:"schema"`
	OK               bool     `json:"ok"`
	Delegated        bool     `json:"delegated,omitempty"`
	ResumableModels  []string `json:"resumable_models,omitempty"`
	UnloadedModels   []string `json:"unloaded_models,omitempty"`
	CancelledModels  []string `json:"cancelled_models,omitempty"`
	StoppedSidecars  []string `json:"stopped_sidecars,omitempty"`
	UsedFullShutdown bool     `json:"used_full_shutdown,omitempty"`
	Errors           []string `json:"errors,omitempty"`
}

// runLocalModelsCLI executes stateless localmodels subcommands: stop, update,
// setup-inspect, setup-check, and prepare. stop and update delegate to a live
// Daemon when reachable. prepare fences when that Daemon owns the state
// directory and never creates operation.sqlite.
func runLocalModelsCLI(ctx context.Context, args []string, environment map[string]string, stdout io.Writer) int {
	if len(args) == 0 {
		writeLocalModelsCLIError(stdout, true, "localmodels requires a subcommand: stop, update, setup-inspect, setup-check, or prepare.")
		return 2
	}
	switch args[0] {
	case "stop":
		return runLocalModelsStopCLI(ctx, args[1:], environment, stdout)
	case "update":
		return runLocalModelsUpdateCLI(ctx, args[1:], environment, stdout)
	case "setup-inspect":
		return runLocalModelsSetupInspectCLI(ctx, args[1:], environment, stdout)
	case "setup-check":
		return runLocalModelsSetupCheckCLI(ctx, args[1:], environment, stdout)
	case "prepare":
		return runLocalModelsPrepareCLI(ctx, args[1:], environment, stdout)
	default:
		writeLocalModelsCLIError(stdout, true, fmt.Sprintf("Unsupported localmodels subcommand %q.", args[0]))
		return 2
	}
}

func runLocalModelsStopCLI(ctx context.Context, args []string, environment map[string]string, stdout io.Writer) int {
	flags := flag.NewFlagSet("localmodels stop", flag.ContinueOnError)
	flags.SetOutput(io.Discard)
	var timeout time.Duration
	var asJSON, keepController bool
	var daemonStateDir, configPath string
	var stateDir, baseDir, pythonPath, moduleDir, foundationsRoot string

	flags.DurationVar(&timeout, "timeout", localmodels.DefaultStopAllTimeout, "stop timeout budget")
	flags.BoolVar(&asJSON, "json", false, "emit JSON output")
	flags.BoolVar(&keepController, "keep-controller", false, "skip legacy foundations controller retirement")
	flags.StringVar(&daemonStateDir, "daemon-state-dir", "", "optional resident Daemon state directory for control delegation")
	flags.StringVar(&configPath, "config", "", "optional Computer config.json path")
	flags.StringVar(&stateDir, "state-dir", "", "localmodels state directory")
	flags.StringVar(&baseDir, "base-dir", "", "localmodels base directory")
	flags.StringVar(&pythonPath, "python", "", "localmodels Python executable")
	flags.StringVar(&moduleDir, "module-dir", "", "localmodels module directory")
	flags.StringVar(&foundationsRoot, "foundations-root", "", "optional legacy foundations controller root")

	if err := flags.Parse(args); err != nil {
		writeLocalModelsCLIError(stdout, asJSON, fmt.Sprintf("Invalid localmodels stop arguments: %v", err))
		return 2
	}
	if flags.NArg() > 0 {
		writeLocalModelsCLIError(stdout, asJSON, fmt.Sprintf("Unexpected arguments: %s", strings.Join(flags.Args(), " ")))
		return 2
	}
	if timeout <= 0 {
		writeLocalModelsCLIError(stdout, asJSON, "--timeout must be positive.")
		return 2
	}

	daemonStateDir = strings.TrimSpace(daemonStateDir)
	configPath = strings.TrimSpace(configPath)
	stateDir = strings.TrimSpace(stateDir)
	baseDir = strings.TrimSpace(baseDir)
	pythonPath = strings.TrimSpace(pythonPath)
	moduleDir = strings.TrimSpace(moduleDir)
	foundationsRoot = strings.TrimSpace(foundationsRoot)

	hasConfig := false
	desktopMode := false
	if configPath != "" {
		cfg, err := computerconfig.Load(configPath, environment)
		if err != nil {
			writeLocalModelsCLIError(stdout, asJSON, fmt.Sprintf("Could not load Computer config: %v", err))
			return 2
		}
		hasConfig = true
		desktopMode = cfg.Desktop != nil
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
		{"--state-dir", stateDir},
		{"--base-dir", baseDir},
		{"--python", pythonPath},
		{"--module-dir", moduleDir},
		{"--foundations-root", foundationsRoot},
	} {
		if pair[1] != "" && !filepath.IsAbs(pair[1]) {
			writeLocalModelsCLIError(stdout, asJSON, fmt.Sprintf("%s must be an absolute path.", pair[0]))
			return 2
		}
	}

	// Step 1: Delegate to the live resident Daemon when its owner-only control
	// endpoint is reachable and owns this localmodels state directory.
	if daemonStateDir != "" {
		if delegated, res := tryDelegateLocalModelsStop(ctx, daemonStateDir, lingercontrol.LocalModelsStopOptions{
			TimeoutMs:       int(timeout / time.Millisecond),
			StateDir:        stateDir,
			FoundationsRoot: foundationsRoot,
			KeepController:  keepController,
		}, timeout); delegated {
			return emitLocalModelsStopResult(stdout, asJSON, true, res)
		}
	}

	// Step 2: Offline execution when no live Daemon owns the state directory
	// (e.g., Desktop quit during pre-enrollment Setup or multi-home --extra-home).
	runCtx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()

	unlock, lockErr := localmodels.AcquireOfflineLifecycleLock(runCtx, stateDir)
	if lockErr != nil {
		writeLocalModelsCLIError(stdout, asJSON, fmt.Sprintf("Could not acquire localmodels lifecycle lock: %v", lockErr))
		return 1
	}
	defer unlock()

	var tool *localmodels.Tool
	if pythonPath != "" && moduleDir != "" && stateDir != "" && baseDir != "" {
		configured := &localmodels.Tool{
			Python:          pythonPath,
			ModuleDirectory: moduleDir,
			StateDirectory:  stateDir,
			BaseDirectory:   baseDir,
		}
		// Stopping never installs a kit, so an unknown Shell version must not
		// downgrade the active kit to bundled outside a Desktop-managed home.
		lingerVersion, allowMissingLinger := resolveHeadlessLocalModelsCompat(environment, hasConfig, desktopMode, daemonStateDir)
		handle, _ := resolveStartupLocalModelsTool(configured, environment, startupLocalModelsOptions{
			retireStale:               false,
			allowMissingLingerVersion: allowMissingLinger,
			lingerVersionOverride:     lingerVersion,
		})
		tool = handle.Current()
	}
	res, err := localmodels.StopAllOffline(runCtx, tool, environment, localmodels.StopOptions{
		Timeout:         timeout,
		KeepController:  keepController,
		FoundationsRoot: foundationsRoot,
		StateDirectory:  stateDir,
	})
	if err != nil {
		writeLocalModelsCLIError(stdout, asJSON, err.Error())
		return 1
	}
	return emitLocalModelsStopResult(stdout, asJSON, false, res)
}

func tryDelegateLocalModelsStop(
	ctx context.Context,
	daemonStateDir string,
	opts lingercontrol.LocalModelsStopOptions,
	timeout time.Duration,
) (bool, localmodels.StopResult) {
	body, err := json.Marshal(opts)
	if err != nil {
		return false, localmodels.StopResult{}
	}
	callCtx, cancel := context.WithTimeout(ctx, timeout+5*time.Second)
	defer cancel()
	resp, err := lingercontrol.Call(callCtx, daemonStateDir, http.MethodPost, "/localmodels/stop", body)
	if err != nil {
		return false, localmodels.StopResult{}
	}
	if resp.Status == http.StatusConflict || resp.Status == http.StatusNotImplemented || resp.Status == http.StatusNotFound {
		return false, localmodels.StopResult{}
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
		return false, localmodels.StopResult{}
	}
	if !envelope.OK {
		if envelope.Error != nil && (envelope.Error.Code == "state_dir_mismatch" || envelope.Error.Code == "not_implemented" || envelope.Error.Code == "not_found") {
			return false, localmodels.StopResult{}
		}
		msg := "daemon localmodels stop failed"
		if envelope.Error != nil && envelope.Error.Message != "" {
			msg = envelope.Error.Message
		}
		return true, localmodels.StopResult{OK: false, Errors: []string{msg}}
	}
	var res localmodels.StopResult
	if json.Unmarshal(envelope.Data, &res) != nil {
		return false, localmodels.StopResult{}
	}
	return true, res
}

func emitLocalModelsStopResult(stdout io.Writer, asJSON, delegated bool, res localmodels.StopResult) int {
	if asJSON {
		doc := localModelsStopCLIResponse{
			Schema:           localModelsStopSchema,
			OK:               res.OK,
			Delegated:        delegated,
			ResumableModels:  res.ResumableModels,
			UnloadedModels:   res.UnloadedModels,
			CancelledModels:  res.CancelledModels,
			StoppedSidecars:  res.StoppedSidecars,
			UsedFullShutdown: res.UsedFullShutdown,
			Errors:           res.Errors,
		}
		encoded, err := json.Marshal(doc)
		if err != nil {
			return 1
		}
		if _, err := stdout.Write(append(encoded, '\n')); err != nil {
			return 1
		}
	} else {
		if res.OK {
			_, _ = fmt.Fprintf(stdout, "Stopped local models (unloaded=%d, cancelled=%d, sidecars=%d)\n",
				len(res.UnloadedModels), len(res.CancelledModels), len(res.StoppedSidecars))
		} else {
			_, _ = fmt.Fprintf(stdout, "Local models stop reported errors: %s\n", strings.Join(res.Errors, "; "))
		}
	}
	if !res.OK {
		return 1
	}
	return 0
}

func writeLocalModelsCLIError(stdout io.Writer, asJSON bool, message string) {
	if asJSON {
		encoded, err := json.Marshal(localModelsStopCLIResponse{
			Schema: localModelsStopSchema,
			OK:     false,
			Errors: []string{message},
		})
		if err == nil {
			_, _ = stdout.Write(append(encoded, '\n'))
			return
		}
	}
	_, _ = fmt.Fprintln(stdout, message)
}

func sameCleanPath(left, right string) bool {
	cleanLeft := filepath.Clean(strings.TrimSpace(left))
	cleanRight := filepath.Clean(strings.TrimSpace(right))
	if resolved, err := filepath.EvalSymlinks(cleanLeft); err == nil {
		cleanLeft = filepath.Clean(resolved)
	}
	if resolved, err := filepath.EvalSymlinks(cleanRight); err == nil {
		cleanRight = filepath.Clean(resolved)
	}
	if runtime.GOOS == "windows" {
		return strings.EqualFold(cleanLeft, cleanRight)
	}
	return cleanLeft == cleanRight
}
