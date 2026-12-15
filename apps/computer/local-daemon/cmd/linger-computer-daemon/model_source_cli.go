package main

import (
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"path/filepath"
	"strings"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/localmodels"
	wire "github.com/simplexai-labs/linger/contracts-go/runnergateway"
)

const (
	modelSourceStatusSchema = "localmodels.model-source-status/v1"
	modelSourceCheckSchema  = "localmodels.byok-check/v1"
	modelSourceModelsSchema = "localmodels.byok-models/v1"
	maxModelSourceStdin     = 256 * 1024
)

type cliByokInput struct {
	BaseURL       string  `json:"baseUrl"`
	BaseURLSnake  string  `json:"base_url"`
	Path          *string `json:"path"`
	Endpoint      *string `json:"endpoint"`
	Protocol      string  `json:"protocol"`
	APIKey        string  `json:"apiKey"`
	APIKeySnake   string  `json:"api_key"`
	ModelID       string  `json:"modelId"`
	ModelIDSnake  string  `json:"model_id"`
	ContextWindow *uint64 `json:"contextWindow"`
	ContextWinSnk *uint64 `json:"context_window"`
	Concurrency   *uint64 `json:"concurrency"`
	ReuseSavedKey *bool   `json:"reuseSavedKey"`
	ReuseSavedSnk *bool   `json:"reuse_saved_key"`
}

func decodeCLIByokStdin(stdin io.Reader) (*wire.ByokConfigInput, error) {
	raw, err := io.ReadAll(io.LimitReader(stdin, maxModelSourceStdin+1))
	if err != nil || len(raw) > maxModelSourceStdin {
		return nil, &localmodels.ModelSourceError{Code: "BYOK_INVALID_CONFIG", Message: "BYOK configuration input is invalid."}
	}
	var payload cliByokInput
	if err := json.Unmarshal(raw, &payload); err != nil {
		return nil, &localmodels.ModelSourceError{Code: "BYOK_INVALID_CONFIG", Message: "BYOK configuration JSON is invalid."}
	}
	baseURL := payload.BaseURL
	if baseURL == "" {
		baseURL = payload.BaseURLSnake
	}
	apiKey := payload.APIKey
	if apiKey == "" {
		apiKey = payload.APIKeySnake
	}
	modelID := payload.ModelID
	if modelID == "" {
		modelID = payload.ModelIDSnake
	}
	contextWindow := payload.ContextWindow
	if contextWindow == nil {
		contextWindow = payload.ContextWinSnk
	}
	reuseSavedKey := payload.ReuseSavedKey
	if reuseSavedKey == nil {
		reuseSavedKey = payload.ReuseSavedSnk
	}
	if payload.Path == nil || payload.Endpoint == nil {
		return nil, &localmodels.ModelSourceError{Code: "BYOK_INVALID_CONFIG", Message: "Path and endpoint fields are required."}
	}
	return &wire.ByokConfigInput{
		BaseURL:       baseURL,
		Path:          *payload.Path,
		Endpoint:      *payload.Endpoint,
		Protocol:      payload.Protocol,
		APIKey:        apiKey,
		ModelID:       modelID,
		ContextWindow: contextWindow,
		Concurrency:   payload.Concurrency,
		ReuseSavedKey: reuseSavedKey,
	}, nil
}

// runModelSourceCLI executes stateless one-shot model-source operations
// (status, check, models, apply) directly in Go so the Desktop shell and local
// installer manage BYOK and model sources with zero Python and zero Bifrost.
func runModelSourceCLI(ctx context.Context, args []string, environment map[string]string, stdin io.Reader, stdout io.Writer) int {
	if len(args) == 0 {
		writeModelSourceCLIError(stdout, "MODEL_SOURCE_INVALID", "model-source requires a subcommand: status, check, models, or apply.")
		return 2
	}
	verb := args[0]
	flags := flag.NewFlagSet("model-source "+verb, flag.ContinueOnError)
	flags.SetOutput(io.Discard)
	var stateDir, mode, runtimeName, modelID string
	var pythonPath, moduleDir, baseDir, daemonStateDir string
	var claudePath, codexPath, piPath, antigravityPath, bundledPiPath string
	var configStdin, asJSON bool
	flags.StringVar(&stateDir, "state-dir", "", "localmodels state directory")
	flags.StringVar(&daemonStateDir, "daemon-state-dir", "", "Computer state directory holding localmodels-host-compat.json")
	flags.StringVar(&mode, "mode", "", "target model source mode (local, subscription, byok)")
	flags.StringVar(&runtimeName, "runtime", "", "target runtime (claude, codex, pi, antigravity)")
	flags.StringVar(&modelID, "model", "", "local model ID for local mode")
	flags.StringVar(&pythonPath, "python", "", "optional localmodels python executable for local mode")
	flags.StringVar(&moduleDir, "module-dir", "", "optional localmodels module directory for local mode")
	flags.StringVar(&baseDir, "base-dir", "", "optional localmodels models base directory")
	flags.StringVar(&claudePath, "claude-path", "", "optional non-harness Claude executable path to persist")
	flags.StringVar(&codexPath, "codex-path", "", "optional non-harness Codex executable path to persist")
	flags.StringVar(&piPath, "pi-path", "", "optional non-harness Pi executable path to persist")
	flags.StringVar(&antigravityPath, "antigravity-path", "", "optional non-harness Antigravity executable path to persist")
	flags.StringVar(&bundledPiPath, "bundled-pi-path", "", "optional bundled Pi executable path excluded from runtime_paths")
	flags.BoolVar(&configStdin, "config-stdin", false, "read BYOK configuration JSON from stdin")
	flags.BoolVar(&asJSON, "json", true, "emit JSON output")
	if err := flags.Parse(args[1:]); err != nil {
		writeModelSourceCLIError(stdout, "MODEL_SOURCE_INVALID", fmt.Sprintf("Invalid model-source arguments: %v", err))
		return 2
	}
	if !asJSON {
		writeModelSourceCLIError(stdout, "MODEL_SOURCE_INVALID", "model-source only supports --json output.")
		return 2
	}
	stateDir = strings.TrimSpace(stateDir)
	if stateDir == "" && (verb == "status" || verb == "apply") {
		writeModelSourceCLIError(stdout, "MODEL_SOURCE_INVALID", "--state-dir is required.")
		return 2
	}
	if stateDir != "" && !filepath.IsAbs(stateDir) {
		writeModelSourceCLIError(stdout, "MODEL_SOURCE_INVALID", "--state-dir must be an absolute path.")
		return 2
	}
	daemonStateDir = strings.TrimSpace(daemonStateDir)
	if daemonStateDir != "" && !filepath.IsAbs(daemonStateDir) {
		writeModelSourceCLIError(stdout, "MODEL_SOURCE_INVALID", "--daemon-state-dir must be an absolute path.")
		return 2
	}

	var toolHandle *localmodels.ToolHandle
	if pythonPath != "" && moduleDir != "" && baseDir != "" && stateDir != "" {
		configured := &localmodels.Tool{
			Python:          pythonPath,
			ModuleDirectory: moduleDir,
			StateDirectory:  stateDir,
			BaseDirectory:   baseDir,
		}
		// The stateless CLI has no Desktop shell to compare against. Prefer the
		// Shell version recorded by the Daemon when --daemon-state-dir is known
		// and otherwise let the Daemon enforce the kit's own compatibility.
		lingerVersion, allowMissingLinger := resolveHeadlessLocalModelsCompat(environment, false, false, daemonStateDir)
		toolHandle, _ = resolveStartupLocalModelsTool(configured, environment, startupLocalModelsOptions{
			allowMissingLingerVersion: allowMissingLinger,
			lingerVersionOverride:     lingerVersion,
		})
	}
	controller := localmodels.NewModelSource(localmodels.ModelSourceOptions{
		StateDirectory: stateDir,
		ToolHandle:     toolHandle,
		Environment:    environment,
		OneShot:        true,
	})
	defer controller.Close()

	switch verb {
	case "status":
		status, err := controller.Status(ctx)
		if err != nil {
			return emitModelSourceError(stdout, err)
		}
		overlay := localmodels.ReadOverlay(stateDir)
		return emitModelSourceStatus(stdout, status, overlay)
	case "check":
		if !configStdin {
			writeModelSourceCLIError(stdout, "BYOK_INVALID_CONFIG", "check requires --config-stdin.")
			return 2
		}
		input, err := decodeCLIByokStdin(stdin)
		if err != nil {
			return emitModelSourceError(stdout, err)
		}
		res, err := controller.TestByok(ctx, *input)
		if err != nil {
			return emitModelSourceError(stdout, err)
		}
		return writeModelSourceCLIJSON(stdout, map[string]any{
			"schema":         modelSourceCheckSchema,
			"ok":             res.Ok,
			"protocol":       res.Protocol,
			"url":            res.URL,
			"model_id":       res.ModelID,
			"context_window": res.ContextWindow,
		})
	case "models":
		if !configStdin {
			writeModelSourceCLIError(stdout, "BYOK_INVALID_CONFIG", "models requires --config-stdin.")
			return 2
		}
		input, err := decodeCLIByokStdin(stdin)
		if err != nil {
			return emitModelSourceError(stdout, err)
		}
		list, err := controller.ListByokModels(ctx, *input)
		if err != nil {
			return emitModelSourceError(stdout, err)
		}
		return writeModelSourceCLIJSON(stdout, map[string]any{
			"schema": modelSourceModelsSchema,
			"ok":     true,
			"url":    list.URL,
			"models": list.Models,
		})
	case "apply":
		var byokInput *wire.ByokConfigInput
		if configStdin {
			var err error
			byokInput, err = decodeCLIByokStdin(stdin)
			if err != nil {
				return emitModelSourceError(stdout, err)
			}
		}
		runtimePaths := map[string]string{}
		if trimmed := strings.TrimSpace(claudePath); trimmed != "" {
			runtimePaths["claude"] = trimmed
		}
		if trimmed := strings.TrimSpace(codexPath); trimmed != "" {
			runtimePaths["codex"] = trimmed
		}
		if trimmed := strings.TrimSpace(piPath); trimmed != "" {
			runtimePaths["pi"] = trimmed
		}
		if trimmed := strings.TrimSpace(antigravityPath); trimmed != "" {
			runtimePaths["antigravity"] = trimmed
		}
		// --bundled-pi-path is accepted as a no-op for older callers; Pi paths
		// are never persisted into model-source.json.
		_ = bundledPiPath
		status, err := controller.Apply(ctx, localmodels.ModelSourceApply{
			Mode:         mode,
			Runtime:      runtimeName,
			LocalModelID: modelID,
			Byok:         byokInput,
			RuntimePaths: runtimePaths,
		})
		if err != nil {
			return emitModelSourceError(stdout, err)
		}
		overlay := localmodels.ReadOverlay(stateDir)
		return emitModelSourceStatus(stdout, status, overlay)
	default:
		writeModelSourceCLIError(stdout, "MODEL_SOURCE_INVALID", fmt.Sprintf("Unsupported model-source subcommand %q.", verb))
		return 2
	}
}

func emitModelSourceStatus(stdout io.Writer, status wire.ModelSourceStatus, overlay *localmodels.OverlayState) int {
	var gatewayURL *string
	if status.GatewayURL != "" {
		v := status.GatewayURL
		gatewayURL = &v
	}
	env := map[string]string{}
	var runtimePaths map[string]string
	if overlay != nil {
		if overlay.Environment != nil {
			env = overlay.Environment
		}
		if len(overlay.RuntimePaths) > 0 {
			runtimePaths = overlay.RuntimePaths
		}
	}
	doc := map[string]any{
		"schema":        modelSourceStatusSchema,
		"ok":            true,
		"mode":          status.Mode,
		"runtime":       status.Runtime,
		"runtime_model": status.RuntimeModel,
		"gateway_url":   gatewayURL,
		"environment":   env,
		"byok":          status.Byok,
	}
	if len(runtimePaths) > 0 {
		doc["runtime_paths"] = runtimePaths
	}
	return writeModelSourceCLIJSON(stdout, doc)
}

func emitModelSourceError(stdout io.Writer, err error) int {
	var msErr *localmodels.ModelSourceError
	if errors.As(err, &msErr) {
		writeModelSourceCLIError(stdout, msErr.Code, msErr.Message)
		return 1
	}
	writeModelSourceCLIError(stdout, localmodels.CodeToolFailed, err.Error())
	return 1
}

func writeModelSourceCLIError(stdout io.Writer, code, message string) {
	_ = writeModelSourceCLIJSON(stdout, map[string]any{
		"ok":      false,
		"code":    code,
		"message": message,
	})
}

func writeModelSourceCLIJSON(stdout io.Writer, doc any) int {
	encoded, err := json.Marshal(doc)
	if err != nil {
		return 1
	}
	_, err = stdout.Write(append(encoded, '\n'))
	if err != nil {
		return 1
	}
	return 0
}
