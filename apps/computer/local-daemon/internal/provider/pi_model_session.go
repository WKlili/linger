package provider

import (
	"bytes"
	"cmp"
	"context"
	"encoding/json"
	"errors"
	"path/filepath"
	"strings"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/platform/privatefs"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider/native"
	localworkspace "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/workspace"
)

// PiSessions holds resident tool-free Pi RPC processes for session calls, with
// isolated per-session directories under Root.
type PiSessions struct {
	Root string
	native.PiModelSessions
}

func (m ModelInvoker) piSessionInvoke(
	ctx context.Context,
	request ModelInvokeRequest,
	installed ModelInvokeRuntime,
) (ModelInvokeResult, bool) {
	sessions := m.PiSessions
	if sessions == nil || sessions.Root == "" || request.SessionKey == "" || !wantsPersistentNodeSession(request) ||
		request.RuntimeType != "pi" ||
		(request.Mode != ModelInvokeStructured && request.Mode != ModelInvokeText) {
		return ModelInvokeResult{}, false
	}
	if request.Mode == ModelInvokeStructured && len(bytes.TrimSpace(request.OutputSchema)) == 0 {
		return ModelInvokeResult{}, false
	}
	scratch := filepath.Join(sessions.Root, "tmp")
	for _, directory := range []string{sessions.Root, scratch} {
		if err := privatefs.EnsureDir(directory); err != nil {
			return ModelInvokeResult{Outcome: ModelInvokeFailed, Reason: "Prepare model session directory: " + err.Error()}, true
		}
	}
	work, err := m.prepareSharedWorkDir(filepath.Join(sessions.Root, "work"))
	if err != nil {
		return ModelInvokeResult{Outcome: ModelInvokeFailed, Reason: "Prepare model session directory: " + err.Error()}, true
	}
	environment, err := piModelInvokeEnvironment(installed, request, scratch)
	if err != nil {
		return ModelInvokeResult{Outcome: ModelInvokeRuntimeUnavailable, Reason: "Pi background profile is unavailable"}, true
	}
	configDigest, _ := localworkspace.PiConfigDigest(environment)
	requestedModel := strings.TrimSpace(request.Model)
	var schema json.RawMessage
	instructions := request.Instructions
	prompt := request.Input
	if request.Mode == ModelInvokeStructured {
		schema = request.OutputSchema
		if !request.PiNativeJSONSchema {
			// Place the schema contract once in the KV-cached system
			// instructions rather than repeating raw JSON Schema at the end of
			// every user turn, where smaller models often echo the schema back.
			instructions = structuredModelInvokeInstructions(request.Instructions, request.OutputSchema)
		}
	}
	invokeCtx, cancel := context.WithTimeout(ctx, modelInvokeTimeout(request.Timeout))
	defer cancel()
	answer, err := sessions.Run(invokeCtx, native.PiModelRuntime{
		Executable:          installed.ExecutablePath,
		Version:             installed.Version,
		Model:               requestedModel,
		Environment:         environment,
		Dir:                 work,
		Root:                sessions.Root,
		ManagedMCPExtension: m.PiMCPExtension,
		ConfigDigest:        configDigest,
		LocalEngine:         request.LocalEngine,
	}, native.PiModelCall{
		Session:                   request.SessionKey,
		ExpectedSessionInstanceID: request.ExpectedSessionInstanceID,
		Instructions:              instructions,
		Input:                     prompt,
		OutputSchema:              schema,
		PiNativeJSONSchema:        request.PiNativeJSONSchema,
		Effort:                    request.ReasoningEffort,
		MaxOutputChars:            request.MaxOutputChars,
		Warmup:                    request.Warmup,
		OnDelta:                   request.OnDelta,
	})
	model := cmp.Or(answer.Model, requestedModel, installed.DefaultModel)
	answerOut := max(answer.Output, 0)
	answerUsage := &ModelInvokeUsage{
		InputTokens:           max(answer.Input, 0),
		CachedInputTokens:     max(answer.CachedInput, 0),
		CacheWriteInputTokens: max(answer.CacheWrite, 0),
		OutputTokens:          answerOut,
		ReasoningTokens:       min(max(answer.Reasoning, 0), answerOut),
	}
	switch {
	case errors.Is(err, native.ErrModelSessionMismatch):
		return ModelInvokeResult{
			Outcome:         ModelInvokeFailed,
			Reason:          "Resident model session is no longer active",
			SessionMismatch: true,
		}, true
	case errors.Is(err, native.ErrPiModelSessionBusy):
		return ModelInvokeResult{}, false
	case errors.Is(err, native.ErrPiModelOutputLimit):
		return ModelInvokeResult{
			Outcome: ModelInvokeOutputLimited,
			Reason:  "Model reply exceeded its output limit",
			Text:    answer.Text,
			Model:   model,
			Usage:   nonZeroModelInvokeUsage(answerUsage),
		}, true
	case err != nil:
		result := classifyPiModelSessionFailure(ctx, invokeCtx, err)
		if result.Outcome == ModelInvokeTimedOut || result.Outcome == ModelInvokeCanceled {
			result.Text = answer.Text
		}
		if answer.SessionRetained {
			result.StatefulSession = true
			result.SessionInstanceID = answer.SessionInstanceID
		}
		result.Model = model
		result.Usage = nonZeroModelInvokeUsage(answerUsage)
		return result, true
	case len(answer.Text) > ModelInvokeMaxTextBytes:
		return ModelInvokeResult{
			Outcome: ModelInvokeOutputLimited,
			Reason:  "Pi background reply exceeds 1 MiB",
			Model:   model,
			Usage:   nonZeroModelInvokeUsage(answerUsage),
		}, true
	}
	return ModelInvokeResult{
		Outcome:           ModelInvokeCompleted,
		Text:              answer.Text,
		Model:             model,
		Usage:             nonZeroModelInvokeUsage(answerUsage),
		StatefulSession:   answer.SessionRetained,
		SessionInstanceID: answer.SessionInstanceID,
	}, true
}

func classifyPiModelSessionFailure(ctx, invokeCtx context.Context, err error) ModelInvokeResult {
	if ctx.Err() != nil {
		return ModelInvokeResult{Outcome: ModelInvokeCanceled, Reason: "Model invocation was canceled"}
	}
	if errors.Is(invokeCtx.Err(), context.DeadlineExceeded) {
		return ModelInvokeResult{Outcome: ModelInvokeTimedOut, Reason: "Model invocation timed out"}
	}
	var sessionErr *native.PiModelFailureError
	if errors.As(err, &sessionErr) {
		return classifyPiModelInvokeFailure(nil, native.Outcome{
			Status:         "failed",
			FailureCode:    sessionErr.FailureCode,
			StopReason:     sessionErr.StopReason,
			InternalReason: sessionErr.ReasonKind,
			Error:          sessionErr.Message,
			Diagnostics:    sessionErr.Diagnostics,
			ExitConfirmed:  true,
		})
	}
	return classifyPiModelInvokeFailure(err, native.Outcome{})
}
