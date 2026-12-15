package main

import (
	"context"
	"encoding/json"
	"flag"
	"fmt"
	"io"
	"net/http"
	"path/filepath"
	"strings"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/computerconfig"
	lingercontrol "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/control"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/localmodels"
)

type setupCLIPaths struct {
	stateDir       string
	baseDir        string
	pythonPath     string
	moduleDir      string
	daemonStateDir string
	configPath     string
	shareGPU       bool
	asJSON         bool
}

func runLocalModelsSetupInspectCLI(ctx context.Context, args []string, environment map[string]string, stdout io.Writer) int {
	flags := flag.NewFlagSet("localmodels setup-inspect", flag.ContinueOnError)
	flags.SetOutput(io.Discard)
	paths := setupCLIPaths{shareGPU: true, asJSON: true}
	bindSetupPaths(flags, &paths)
	var noShare bool
	flags.BoolVar(&noShare, "no-share-gpu", false, "plan without sharing GPU memory")
	if err := flags.Parse(reorderSetupArgs(args)); err != nil || flags.NArg() != 0 {
		writeSetupCLIError(stdout, paths.asJSON, localmodels.SetupInspectSchemaName(), "Invalid setup-inspect arguments.")
		return 2
	}
	if noShare {
		paths.shareGPU = false
	}
	code, tool := resolveSetupTool(stdout, &paths, environment, localmodels.SetupInspectSchemaName())
	if code != 0 {
		return code
	}
	doc, err := localmodels.InspectSetup(ctx, tool, environment, localmodels.SetupInspectOptions{ShareGPU: paths.shareGPU})
	return emitSetupDocument(stdout, paths.asJSON, doc, err)
}

func runLocalModelsSetupCheckCLI(ctx context.Context, args []string, environment map[string]string, stdout io.Writer) int {
	flags := flag.NewFlagSet("localmodels setup-check", flag.ContinueOnError)
	flags.SetOutput(io.Discard)
	paths := setupCLIPaths{shareGPU: true, asJSON: true}
	bindSetupPaths(flags, &paths)
	var noShare bool
	flags.BoolVar(&noShare, "no-share-gpu", false, "plan without sharing GPU memory")
	if err := flags.Parse(reorderSetupArgs(args)); err != nil || flags.NArg() != 1 {
		writeSetupCLIError(stdout, paths.asJSON, localmodels.SetupCheckSchemaName(), "setup-check requires a model id.")
		return 2
	}
	if noShare {
		paths.shareGPU = false
	}
	modelID := strings.TrimSpace(flags.Arg(0))
	if !localmodels.ValidModelID(modelID) {
		doc := localmodels.SetupCheckDocument{Schema: localmodels.SetupCheckSchemaName(), Library: modelID, Code: "MODEL_UNKNOWN", Error: &localmodels.SetupCLIError{Code: "MODEL_UNKNOWN", Message: "Invalid local model id."}}
		return emitSetupDocument(stdout, paths.asJSON, doc, fmt.Errorf("invalid model id"))
	}
	code, tool := resolveSetupTool(stdout, &paths, environment, localmodels.SetupCheckSchemaName())
	if code != 0 {
		return code
	}
	doc, err := localmodels.CheckSetupModel(ctx, tool, environment, modelID, paths.shareGPU)
	return emitSetupDocument(stdout, paths.asJSON, doc, err)
}

func runLocalModelsPrepareCLI(ctx context.Context, args []string, environment map[string]string, stdout io.Writer) int {
	flags := flag.NewFlagSet("localmodels prepare", flag.ContinueOnError)
	flags.SetOutput(io.Discard)
	paths := setupCLIPaths{}
	bindSetupPaths(flags, &paths)
	var force, downloadOnly, jsonl bool
	flags.BoolVar(&force, "force", false, "force the load")
	flags.BoolVar(&downloadOnly, "download-only", false, "download without loading")
	flags.BoolVar(&jsonl, "jsonl", true, "stream JSONL progress")
	if err := flags.Parse(reorderSetupArgs(args)); err != nil || flags.NArg() != 1 {
		writeSetupCLIError(stdout, true, localmodels.PrepareEventSchemaName(), "prepare requires a model id.")
		return 2
	}
	_ = jsonl
	modelID := strings.TrimSpace(flags.Arg(0))
	if !localmodels.ValidModelID(modelID) {
		_ = writePrepareCLIError(stdout, "MODEL_UNKNOWN", "Invalid local model id.")
		return 2
	}
	code, tool := resolveSetupTool(stdout, &paths, environment, localmodels.PrepareEventSchemaName())
	if code != 0 {
		return code
	}
	fenced := false
	if paths.daemonStateDir != "" && tool.StateDirectory != "" {
		if owns, _ := daemonOwnsLocalModels(ctx, paths.daemonStateDir, tool.StateDirectory); owns {
			fenced = true
		}
	}
	err := localmodels.Prepare(ctx, tool, environment, modelID, localmodels.PrepareOptions{
		Force: force, DownloadOnly: downloadOnly, Fenced: fenced,
	}, stdout)
	if err != nil {
		if strings.Contains(err.Error(), "MODEL_UNKNOWN") {
			return 2
		}
		return 1
	}
	return 0
}

func bindSetupPaths(flags *flag.FlagSet, paths *setupCLIPaths) {
	flags.StringVar(&paths.stateDir, "state-dir", "", "localmodels state directory")
	flags.StringVar(&paths.baseDir, "base-dir", "", "localmodels base directory")
	flags.StringVar(&paths.pythonPath, "python", "", "localmodels Python executable")
	flags.StringVar(&paths.moduleDir, "module-dir", "", "localmodels module directory")
	flags.StringVar(&paths.daemonStateDir, "daemon-state-dir", "", "resident Daemon state directory")
	flags.StringVar(&paths.configPath, "config", "", "optional Computer config.json path")
	flags.BoolVar(&paths.asJSON, "json", true, "emit JSON output")
	flags.BoolVar(&paths.shareGPU, "share-gpu", true, "plan beside other GPU work")
}

func reorderSetupArgs(args []string) []string {
	flags := make([]string, 0, len(args))
	positionals := make([]string, 0, 1)
	for i := 0; i < len(args); i++ {
		arg := args[i]
		if arg == "--" {
			positionals = append(positionals, args[i+1:]...)
			break
		}
		if strings.HasPrefix(arg, "-") && arg != "-" {
			flags = append(flags, arg)
			if strings.Contains(arg, "=") || !setupFlagTakesValue(arg) {
				continue
			}
			if i+1 < len(args) {
				i++
				flags = append(flags, args[i])
			}
			continue
		}
		positionals = append(positionals, arg)
	}
	return append(flags, positionals...)
}

func setupFlagTakesValue(arg string) bool {
	name := strings.TrimLeft(arg, "-")
	switch name {
	case "state-dir", "base-dir", "python", "module-dir", "daemon-state-dir", "config":
		return true
	default:
		return false
	}
}

func resolveSetupTool(stdout io.Writer, paths *setupCLIPaths, environment map[string]string, schema string) (int, localmodels.Tool) {
	stateDir := strings.TrimSpace(paths.stateDir)
	baseDir := strings.TrimSpace(paths.baseDir)
	pythonPath := strings.TrimSpace(paths.pythonPath)
	moduleDir := strings.TrimSpace(paths.moduleDir)
	configPath := strings.TrimSpace(paths.configPath)
	paths.daemonStateDir = strings.TrimSpace(paths.daemonStateDir)
	hasConfig := false
	desktopMode := false
	if configPath != "" {
		cfg, err := computerconfig.Load(configPath, environment)
		if err != nil {
			writeSetupCLIError(stdout, true, schema, fmt.Sprintf("Could not load Computer config: %v", err))
			return 2, localmodels.Tool{}
		}
		hasConfig = true
		desktopMode = cfg.Desktop != nil
		if paths.daemonStateDir == "" {
			paths.daemonStateDir = cfg.StateDirectory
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
	for _, pair := range [][2]string{{"--state-dir", stateDir}, {"--base-dir", baseDir}, {"--python", pythonPath}, {"--module-dir", moduleDir}, {"--daemon-state-dir", paths.daemonStateDir}} {
		if pair[1] != "" && !filepath.IsAbs(pair[1]) {
			writeSetupCLIError(stdout, true, schema, fmt.Sprintf("%s must be an absolute path.", pair[0]))
			return 2, localmodels.Tool{}
		}
	}
	if pythonPath == "" || moduleDir == "" || stateDir == "" || baseDir == "" {
		writeSetupCLIError(stdout, true, schema, "setup requires --python, --module-dir, --state-dir, and --base-dir.")
		return 2, localmodels.Tool{}
	}
	paths.stateDir = stateDir
	configured := &localmodels.Tool{Python: pythonPath, ModuleDirectory: moduleDir, StateDirectory: stateDir, BaseDirectory: baseDir}
	// Setup prepares a kit, never activates one, so a headless caller without a
	// Desktop shell must not be downgraded to bundled.
	lingerVersion, allowMissingLinger := resolveHeadlessLocalModelsCompat(environment, hasConfig, desktopMode, paths.daemonStateDir)
	handle, _ := resolveStartupLocalModelsTool(configured, environment, startupLocalModelsOptions{
		retireStale:               false,
		allowMissingLingerVersion: allowMissingLinger,
		lingerVersionOverride:     lingerVersion,
	})
	resolved := handle.Current()
	if resolved == nil {
		return 0, *configured
	}
	return 0, *resolved
}

func daemonOwnsLocalModels(ctx context.Context, daemonStateDir, stateDir string) (bool, error) {
	probe, cancel := context.WithTimeout(ctx, 2*time.Second)
	defer cancel()
	resp, err := lingercontrol.Call(probe, daemonStateDir, http.MethodGet, "/localmodels/owner", nil)
	if err != nil || resp.Status == http.StatusNotFound || resp.Status == http.StatusNotImplemented {
		return false, err
	}
	var envelope struct {
		OK   bool `json:"ok"`
		Data struct {
			StateDir string `json:"state_dir"`
		} `json:"data"`
	}
	if json.Unmarshal(resp.Body, &envelope) != nil || !envelope.OK {
		return false, nil
	}
	return sameCleanPath(envelope.Data.StateDir, stateDir), nil
}

func emitSetupDocument(stdout io.Writer, asJSON bool, doc any, err error) int {
	encoded, marshalErr := json.Marshal(doc)
	if marshalErr != nil {
		return 1
	}
	if asJSON {
		if _, writeErr := stdout.Write(append(encoded, '\n')); writeErr != nil {
			return 1
		}
	}
	if err != nil {
		return 1
	}
	return 0
}

func writeSetupCLIError(stdout io.Writer, asJSON bool, schema, message string) {
	if asJSON {
		encoded, err := json.Marshal(map[string]any{
			"schema": schema,
			"ok":     false,
			"error":  map[string]string{"code": "INVALID_ARGUMENTS", "message": message},
		})
		if err == nil {
			_, _ = stdout.Write(append(encoded, '\n'))
			return
		}
	}
	_, _ = fmt.Fprintln(stdout, message)
}

func writePrepareCLIError(stdout io.Writer, code, message string) error {
	encoded, err := json.Marshal(localmodels.PrepareEvent{
		Schema: localmodels.PrepareEventSchemaName(),
		Event:  "error",
		Code:   code,
		Detail: message,
	})
	if err != nil {
		return err
	}
	_, err = stdout.Write(append(encoded, '\n'))
	return err
}
