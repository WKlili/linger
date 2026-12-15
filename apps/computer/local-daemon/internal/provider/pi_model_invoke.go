package provider

import (
	"context"
	"errors"
	"maps"
	"os"
	"path/filepath"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider/native"
	localworkspace "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/workspace"
)

func piModelInvokeEnvironment(installed ModelInvokeRuntime, request ModelInvokeRequest, scratch string) (map[string]string, error) {
	baseEnv := maps.Clone(installed.Environment)
	if len(request.Environment) > 0 {
		if baseEnv == nil {
			baseEnv = make(map[string]string, len(request.Environment))
		}
		for key, value := range request.Environment {
			baseEnv[key] = value
		}
	}
	return localworkspace.PiSourceEnvironment(modelInvokeEnvironment(baseEnv, scratch))
}

func invokePiModel(
	ctx context.Context,
	request ModelInvokeRequest,
	installed ModelInvokeRuntime,
	piMCPExtension string,
	work, scratch string,
	retainTemp func() (func() error, error),
) ModelInvokeResult {
	if request.Mode == ModelInvokeWorkspace {
		return ModelInvokeResult{
			Outcome: ModelInvokeUnsupported,
			Reason:  "Pi background calls do not run file tools",
		}
	}
	environment, err := piModelInvokeEnvironment(installed, request, scratch)
	if err != nil {
		return ModelInvokeResult{Outcome: ModelInvokeRuntimeUnavailable, Reason: "Pi background profile is unavailable"}
	}
	// Keep --system-prompt strictly static so local KV and cloud prefix caches
	// never invalidate on output schema changes.
	instructionsFile := ""
	if request.Instructions != "" {
		instructionsFile = filepath.Join(scratch, "instructions.md")
		if err := os.WriteFile(instructionsFile, []byte(request.Instructions), 0o600); err != nil {
			return ModelInvokeResult{Outcome: ModelInvokeFailed, Reason: "Could not prepare Pi background instructions"}
		}
	}
	extensionFile := ""
	prompt := request.Input
	if request.Mode == ModelInvokeStructured {
		if request.PiNativeJSONSchema {
			extensionFile, err = native.WritePiStructuredOutputExtension(scratch, request.OutputSchema, request.PiReasoningBudgetTokens)
			if err != nil {
				return ModelInvokeResult{Outcome: ModelInvokeFailed, Reason: "Could not prepare Pi structured output extension"}
			}
		} else {
			prompt = structuredModelInvokeInput(request)
		}
	}
	invokeCtx, cancel := context.WithTimeout(ctx, modelInvokeTimeout(request.Timeout))
	defer cancel()
	answer, model, err := native.InvokePiModelStreaming(
		invokeCtx,
		native.Profile{
			Program:             installed.ExecutablePath,
			Env:                 environment,
			ManagedMCPExtension: piMCPExtension,
			LocalEngine:         request.LocalEngine,
			RetainProcessTemp:   retainTemp,
		},
		work, scratch, instructionsFile, extensionFile, request.Model, prompt, request.ReasoningEffort, request.OnDelta,
	)
	var result ModelInvokeResult
	switch {
	case invokeCtx.Err() != nil:
		result = classifyModelInvokeFailure(ctx, invokeCtx, err, "", "")
	case err != nil || answer.Status != "completed" || !answer.ExitConfirmed:
		result = classifyPiModelInvokeFailure(err, answer)
	case len(answer.Output) > ModelInvokeMaxTextBytes:
		result = ModelInvokeResult{Outcome: ModelInvokeOutputLimited, Reason: "Pi background reply exceeds 1 MiB"}
	default:
		result = ModelInvokeResult{Outcome: ModelInvokeCompleted, Text: answer.Output}
	}
	return attachNativeModelInvokeOutcome(result, model, answer.Usage)
}

// classifyPiModelInvokeFailure maps Pi background call errors to sanitized
// structured outcomes without forwarding raw Pi messages that may contain
// provider URLs or credentials.
func classifyPiModelInvokeFailure(err error, answer native.Outcome) ModelInvokeResult {
	if errors.Is(err, native.ErrPiUnsupportedEffort) {
		return ModelInvokeResult{Outcome: ModelInvokeFailed, Reason: "Pi background reasoning effort is unsupported"}
	}
	if errors.Is(err, native.ErrPiModelAuthenticationRequired) {
		return ModelInvokeResult{Outcome: ModelInvokeRuntimeUnavailable, Reason: "Pi requires a configured local model or BYOK provider"}
	}
	if err == nil && answer.FailureCode == "context_too_long" {
		return ModelInvokeResult{Outcome: ModelInvokeContextTooLong, Reason: "Model invocation prompt exceeds the model context window"}
	}
	return classifyNativeModelInvokeFailure("Pi", err, answer, false)
}
