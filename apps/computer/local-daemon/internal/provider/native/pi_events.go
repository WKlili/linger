package native

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"math"
	"strings"
	"time"
)

// piEventFrame is the union of the fields the adapter reads from a
// non-response stdout frame. Loosely typed fields stay raw so one odd
// field never hides the rest of the frame.
type piEventFrame struct {
	Type                  string             `json:"type"`
	TurnIndex             *int               `json:"turnIndex"`
	Message               json.RawMessage    `json:"message"`
	AssistantMessageEvent *piAssistantUpdate `json:"assistantMessageEvent"`
	ToolName              string             `json:"toolName"`
	ToolCallID            string             `json:"toolCallId"`
	Args                  json.RawMessage    `json:"args"`
	Result                json.RawMessage    `json:"result"`
	IsError               bool               `json:"isError"`
	Success               bool               `json:"success"`
	Diagnostics           []piWireDiagnostic `json:"diagnostics"`
	Error                 json.RawMessage    `json:"error"`
	StatusCode            *int               `json:"statusCode"`
	FinalError            json.RawMessage    `json:"finalError"`
	Aborted               bool               `json:"aborted"`
	Reason                string             `json:"reason"`
	WillRetry             bool               `json:"willRetry"`
	ErrorMessage          string             `json:"errorMessage"`
}

type piToolBlock struct {
	Type string `json:"type"`
	ID   string `json:"id"`
	Name string `json:"name"`
}

type piAssistantUpdate struct {
	Type         string      `json:"type"`
	Delta        string      `json:"delta"`
	Content      string      `json:"content"`
	ID           string      `json:"id"`
	ToolName     string      `json:"toolName"`
	ContentIndex *int        `json:"contentIndex"`
	ToolCall     piToolBlock `json:"toolCall"`
	Partial      struct {
		Content []piToolBlock `json:"content"`
	} `json:"partial"`
}

type piWireDiagnostic struct {
	Type  string `json:"type"`
	Error *struct {
		Code json.RawMessage `json:"code"`
		Type string          `json:"type"`
	} `json:"error"`
	Details map[string]json.RawMessage `json:"details"`
}

type piWireUsage struct {
	Input       float64 `json:"input"`
	Output      float64 `json:"output"`
	CacheRead   float64 `json:"cacheRead"`
	CacheWrite  float64 `json:"cacheWrite"`
	Reasoning   float64 `json:"reasoning"`
	TotalTokens float64 `json:"totalTokens"`
}

func piBoundedTokenCount(v float64) int64 {
	if math.IsNaN(v) || math.IsInf(v, 0) || v <= 0 {
		return 0
	}
	if v >= float64(math.MaxInt64) {
		return math.MaxInt64
	}
	return int64(v)
}

func (u piWireUsage) count() TokenCount {
	output := piBoundedTokenCount(u.Output)
	return TokenCount{
		Input:      piBoundedTokenCount(u.Input),
		Output:     output,
		CacheRead:  piBoundedTokenCount(u.CacheRead),
		CacheWrite: piBoundedTokenCount(u.CacheWrite),
		Reasoning:  min(piBoundedTokenCount(u.Reasoning), output),
	}
}

type piWireMessage struct {
	Role         string             `json:"role"`
	Provider     string             `json:"provider"`
	Model        string             `json:"model"`
	StopReason   string             `json:"stopReason"`
	ErrorMessage string             `json:"errorMessage"`
	Diagnostics  []piWireDiagnostic `json:"diagnostics"`
	Usage        *piWireUsage       `json:"usage"`
	Content      json.RawMessage    `json:"content"`
}

var piDiagnosticCodeKeys = []string{"errorCode", "error_code", "code", "type"}

func piDiagnosticIsRecoveredFallback(entry piWireDiagnostic) bool {
	if entry.Type != "provider_transport_failure" {
		return false
	}
	var fallback string
	raw, ok := entry.Details["fallbackTransport"]
	return ok && json.Unmarshal(raw, &fallback) == nil && strings.TrimSpace(fallback) != ""
}

// piStructuredErrorFromDiagnostics extracts only structured HTTP error status
// and error codes from Pi's assistant message diagnostics. It skips recovered
// transport fallbacks and non-error diagnostics, and keeps the last coherent
// failure entry whole so fields from separate events are never mixed.
func piStructuredErrorFromDiagnostics(entries []piWireDiagnostic) (StructuredAPIError, bool) {
	var out StructuredAPIError
	found := false
	for _, entry := range entries {
		if piDiagnosticIsRecoveredFallback(entry) {
			continue
		}
		var candidate StructuredAPIError
		candidate.StatusCode = structuredHTTPErrorStatus(entry.Details)
		if candidate.StatusCode == nil && entry.Error != nil {
			if n, ok := integralNumber(entry.Error.Code); ok && isHTTPErrorStatus(n) {
				candidate.StatusCode = intPointer(int(n))
			}
		}
		if entry.Error != nil {
			candidate.Code = structuredDiagnosticCode(entry.Error.Code)
			candidate.Type = strings.TrimSpace(entry.Error.Type)
		}
		if candidate.Code == "" {
			for _, key := range piDiagnosticCodeKeys {
				raw, ok := entry.Details[key]
				if !ok {
					continue
				}
				if code := structuredDiagnosticCode(raw); code != "" {
					candidate.Code = code
					break
				}
			}
		}
		if candidate.Code == "" && entry.Type == "provider_transport_failure" {
			candidate.Code = entry.Type
		}
		if candidate.Code != "" || candidate.Type != "" || candidate.StatusCode != nil {
			out = candidate
			found = true
		}
	}
	return out, found
}

// piDiagnosticsIndicateContextOverflow scans all non-recovered diagnostic
// entries for any structured context-overflow token or HTTP 413 status,
// matching pi-mcp.mjs collectDiagnosticsStructuredFields parity.
func piDiagnosticsIndicateContextOverflow(entries []piWireDiagnostic) bool {
	for _, entry := range entries {
		if piDiagnosticIsRecoveredFallback(entry) {
			continue
		}
		if structuredFieldsHasHTTPStatus(entry.Details, 413) {
			return true
		}
		if entry.Error != nil {
			if n, ok := integralNumber(entry.Error.Code); ok && n == 413 {
				return true
			}
			if code, _ := ClassifyStructuredAPIError(StructuredAPIError{
				Code: structuredDiagnosticCode(entry.Error.Code),
				Type: strings.TrimSpace(entry.Error.Type),
			}); code == "context_too_long" {
				return true
			}
		}
		for _, key := range piDiagnosticCodeKeys {
			raw, ok := entry.Details[key]
			if !ok {
				continue
			}
			if token := structuredDiagnosticCode(raw); token != "" {
				if code, _ := ClassifyStructuredAPIError(StructuredAPIError{Code: token}); code == "context_too_long" {
					return true
				}
			}
		}
	}
	return false
}

func (t *piTurn) apply(event piEventFrame, observed time.Time) {
	switch event.Type {
	case "agent_start":
		t.mu.Lock()
		t.active = true
		t.loopEnded = false
		first := !t.running
		t.running = true
		t.turnIndex = 0
		t.sawTurnStart = false
		t.pendingKVCache = nil
		if first {
			t.deferredToolsLoaded = false
		} else {
			// A subsequent agent_start inside the same run begins a fresh
			// continuation pass (auto-retry, overflow compaction retry, steer
			// continuation, or incomplete-response self-healing retry); clear
			// prior failed-attempt state so an abort or compaction error before
			// the next message_end is not masked by the superseded failure.
			t.failure = ""
			t.failureCode = ""
			t.diagnostics = RuntimeFailureDiagnostics{}
			t.lengthTruncated = false
			t.aborted = false
			t.compactionAbortRequested = false
		}
		t.mu.Unlock()
		if first {
			now := time.Now()
			t.requests.begin("", now)
			reused := t.reused
			t.timing("pi.agent_start", "process_reused", reused)
			t.emit(Event{Kind: EventStatus, Status: "running", TurnID: t.id, SessionID: t.proc.sessionID, ProcessReused: &reused, SentAt: now})
		}
	case "turn_start":
		t.abandonCompositions("canceled")
		if event.TurnIndex != nil && *event.TurnIndex >= 0 {
			t.mu.Lock()
			t.sawTurnStart = true
			t.turnIndex = *event.TurnIndex
			t.mu.Unlock()
		}
	case "agent_end":
		t.mu.Lock()
		t.loopEnded = true
		t.prefillPending = false
		t.prefillActive = false
		t.mu.Unlock()
	case "agent_settled":
		t.mu.Lock()
		clear(t.openExecutions)
		t.prefillPending = false
		t.prefillActive = false
		t.mu.Unlock()
		t.abandonCompositions("canceled")
		t.markSettled(event.Aborted)
	case "message_start":
		// A steered user message is an input of the next request.
		message := piMessageOf(event)
		if message.Role == "user" {
			t.requests.ready("", observed)
			t.consumeSteer(piUserText(message.Content))
			t.recordTurnLink(true)
		}
		if message.Role == "assistant" {
			t.abandonCompositions("canceled")
			t.messageGen++
			t.recordTurnLink(false)
			t.mu.Lock()
			t.textID = "pi-text-" + piRandomHex(12)
			t.filter = piMarkupFilter{}
			t.thinkingOpen = false
			t.sawThinkingDelta = false
			t.thinkingClosed = false
			t.mu.Unlock()
		}
	case "message_update":
		var emitResponding bool
		if event.AssistantMessageEvent != nil && event.AssistantMessageEvent.Type != "start" {
			t.mu.Lock()
			wasPrefilling := t.prefillActive
			t.prefillPending = false
			t.prefillActive = false
			t.mu.Unlock()
			switch event.AssistantMessageEvent.Type {
			case "text_start", "text_delta":
				emitResponding = wasPrefilling
			}
		}
		t.requests.item("", observed)
		if emitResponding {
			t.emit(Event{Kind: EventResponding, ObservedAt: observed})
		}
		t.applyDelta(event, observed)
	case "message_end":
		t.mu.Lock()
		t.prefillPending = false
		t.prefillActive = false
		t.mu.Unlock()
		t.applyMessageEnd(piMessageOf(event), observed)
	case "tool_execution_start":
		if event.ToolCallID == "" {
			return
		}
		var input map[string]any
		if json.Unmarshal(event.Args, &input) != nil {
			input = nil
		}
		kind := activityForNamedTool(event.ToolName, piToolActivities)
		key := t.takeComposition(event.ToolCallID)
		t.mu.Lock()
		t.modelPending = false
		t.prefillPending = false
		t.prefillActive = false
		if t.openExecutions == nil {
			t.openExecutions = map[string]piExecution{}
		}
		t.openExecutions[event.ToolCallID] = piExecution{name: event.ToolName}
		t.mu.Unlock()
		t.emit(Event{Kind: EventToolCall, ObservedAt: observed, ToolName: event.ToolName, InvocationID: piInvocationID(event.ToolCallID), CompositionKey: key, Input: input, ActivityKind: kind})
	case "tool_execution_update":
		t.toolProgress(event.ToolCallID, observed)
	case "tool_execution_end":
		if event.ToolCallID == "" {
			return
		}
		denied := t.finishExecution(event.ToolCallID)
		t.requests.ready("", observed)
		output := piText(event.Result)
		status := "completed"
		if event.IsError {
			if denied {
				status = "declined"
			} else {
				status = "failed"
			}
		} else if event.ToolName == "tool_search" && piToolSearchLoadedAny(event.Result) {
			t.mu.Lock()
			t.deferredToolsLoaded = true
			t.mu.Unlock()
		}
		t.emit(Event{Kind: EventToolOutput, ObservedAt: observed, Status: status, IsError: event.IsError, ToolName: event.ToolName, InvocationID: piInvocationID(event.ToolCallID), Output: output})
	case "auto_retry_start":
		t.mu.Lock()
		t.prefillPending = false
		t.prefillActive = false
		t.mu.Unlock()
		t.abandonCompositions("canceled")
		diagnostic, ok := piStructuredErrorFromDiagnostics(event.Diagnostics)
		if !ok {
			diagnostic, _ = decodeAPIErrorData(event.Error)
			if diagnostic.Code == "" {
				diagnostic.Code = structuredDiagnosticCode(event.Error)
			}
		}
		if diagnostic.Code == "" && diagnostic.StatusCode == nil {
			// Pi 1.5 carries structured provider errors inside errorMessage.
			if nested, ok := decodeAPIErrorData(json.RawMessage(event.ErrorMessage)); ok {
				diagnostic = nested
			} else if nested, ok := ParseStructuredAPIError(event.ErrorMessage); ok {
				diagnostic = nested
			}
		}
		if diagnostic.StatusCode == nil {
			diagnostic.StatusCode = event.StatusCode
		}
		t.emit(Event{Kind: EventRetry, Diagnostics: retryDiagnostics(diagnostic), ObservedAt: observed})
	case "auto_retry_end":
		outcome := "succeeded"
		if !event.Success {
			outcome = "failed"
			t.noteFailure(piText(event.FinalError))
		}
		t.emit(Event{Kind: EventRetry, Status: outcome, ObservedAt: observed})
	case "compaction_start", "auto_compaction_start":
		t.mu.Lock()
		t.modelPending = false
		t.prefillPending = false
		t.prefillActive = false
		t.mu.Unlock()
		t.promptCompaction(true, observed)
		t.emit(Event{Kind: EventCompaction, ObservedAt: observed})
	case "compaction_end", "auto_compaction_end":
		t.promptCompaction(false, observed)
		result := strings.TrimSpace(string(event.Result))
		outcome := "succeeded"
		switch {
		case event.Aborted:
			outcome = "canceled"
		case event.ErrorMessage != "" || result == "" || result == "null":
			outcome = "failed"
		}
		t.emit(Event{Kind: EventCompaction, Status: outcome, ObservedAt: observed})
		if !event.Aborted && result != "" && result != "null" {
			t.mu.Lock()
			t.compactions++
			t.mu.Unlock()
		} else if !event.Aborted && (result == "" || result == "null") && event.Reason == "overflow" && !event.WillRetry {
			// Pi emits message_end before _checkCompaction emits compaction_end,
			// so an unretried overflow failure upgrades a preceding turn error (or a
			// turn with no assistant reply) while leaving completed replies and
			// ambiguous length-truncation recovery intact unless compaction itself
			// reports a structured overflow error.
			structuredOverflow := false
			if apiErr, ok := ParseStructuredAPIError(event.ErrorMessage); ok {
				code, _ := ClassifyStructuredAPIError(apiErr)
				structuredOverflow = code == "context_too_long"
			}
			t.mu.Lock()
			if !t.aborted && (!t.sawAssistant || (t.failure != "" && (!t.lengthTruncated || t.failureCode == "context_too_long" || structuredOverflow))) {
				t.failureCode = "context_too_long"
				t.diagnostics.Code = "contextWindowExceeded"
				if t.failure == "" {
					t.failure = strings.TrimSpace(event.ErrorMessage)
					if t.failure == "" {
						t.failure = "Pi context overflow compaction failed"
					}
				}
			}
			t.mu.Unlock()
		}
	case "summarization_retry_scheduled", "summarization_retry_attempt_start", "summarization_retry_finished":
		// These attempts belong to the enclosing compaction until compaction_end.
		return
	case "error":
		t.abandonCompositions("failed")
		t.noteFailure(piText(event.Message))
	}
}

func (t *piTurn) noteFailure(message string) {
	if message == "" {
		message = "Pi reported an error"
	}
	var failureCode string
	var diagnostics RuntimeFailureDiagnostics
	if apiErr, ok := ParseStructuredAPIError(message); ok {
		failureCode, diagnostics = ClassifyStructuredAPIError(apiErr)
	}
	t.mu.Lock()
	t.failure = message
	t.aborted = false
	t.compactionAbortRequested = false
	t.lengthTruncated = false
	t.failureCode = failureCode
	t.diagnostics = diagnostics
	t.mu.Unlock()
}

func (t *piTurn) finishThinking(content string, observed time.Time) {
	t.mu.Lock()
	if t.thinkingClosed {
		t.mu.Unlock()
		return
	}
	open, sawDelta := t.thinkingOpen, t.sawThinkingDelta
	if !open && content == "" {
		t.mu.Unlock()
		return
	}
	t.thinkingOpen = false
	t.sawThinkingDelta = false
	t.thinkingClosed = true
	t.mu.Unlock()
	body := ""
	if !sawDelta {
		body = content
	}
	t.emit(Event{Kind: EventReasoning, ObservedAt: observed, Body: body, Complete: true})
}

func (t *piTurn) applyDelta(event piEventFrame, observed time.Time) {
	update := event.AssistantMessageEvent
	if update == nil {
		return
	}
	switch update.Type {
	case "text_delta":
		t.mu.Lock()
		if t.textID == "" {
			t.textID = "pi-text-" + piRandomHex(12)
		}
		visible, id := t.filter.push(update.Delta), t.textID
		t.mu.Unlock()
		if visible != "" {
			t.emit(Event{Kind: EventText, ObservedAt: observed, ID: id, Body: visible, StreamingText: true})
		}
	case "thinking_start":
		t.mu.Lock()
		t.thinkingOpen = true
		t.sawThinkingDelta = false
		t.thinkingClosed = false
		t.mu.Unlock()
		t.emit(Event{Kind: EventReasoning, ObservedAt: observed})
	case "thinking_delta":
		t.mu.Lock()
		t.thinkingOpen = true
		t.sawThinkingDelta = true
		t.thinkingClosed = false
		t.mu.Unlock()
		t.emit(Event{Kind: EventReasoning, ObservedAt: observed, Body: update.Delta})
	case "thinking_end":
		t.finishThinking(update.Content, observed)
	case "text_start":
		t.finishThinking("", observed)
	case "toolcall_start":
		t.finishThinking("", observed)
		t.updateComposition(update, observed)
	case "toolcall_delta", "toolcall_end":
		t.updateComposition(update, observed)
	}
}

func (t *piTurn) applyMessageEnd(message piWireMessage, observed time.Time) {
	if message.Role != "assistant" {
		return
	}
	t.finishThinking("", observed)
	switch message.StopReason {
	case "error", "length":
		t.abandonCompositions("failed")
	case "aborted":
		t.abandonCompositions("canceled")
	default:
		var blocks []piToolBlock
		_ = json.Unmarshal(message.Content, &blocks)
		t.reconcileCompositions(blocks, observed)
	}
	var errorFailureCode string
	var errorDiagnostics RuntimeFailureDiagnostics
	if message.StopReason == "error" {
		if apiErr, ok := ParseStructuredAPIError(message.ErrorMessage); ok {
			errorFailureCode, errorDiagnostics = ClassifyStructuredAPIError(apiErr)
		}
		if diagErr, ok := piStructuredErrorFromDiagnostics(message.Diagnostics); ok {
			if errorFailureCode != "" {
				_, diagDiag := ClassifyStructuredAPIError(diagErr)
				if errorDiagnostics.StatusCode == nil && diagDiag.StatusCode != nil {
					errorDiagnostics.StatusCode = intPointer(*diagDiag.StatusCode)
				}
			} else {
				if diagErr.StatusCode == nil && errorDiagnostics.StatusCode != nil {
					diagErr.StatusCode = intPointer(*errorDiagnostics.StatusCode)
				}
				errorFailureCode, errorDiagnostics = ClassifyStructuredAPIError(diagErr)
			}
		}
	}
	var fallbackModel string
	var endpoints map[string]piProviderEndpointMeta
	if t.proc != nil {
		fallbackModel = t.proc.modelID()
		endpoints = t.proc.providerEndpoints
	}
	t.mu.Lock()
	requestMaxTokens := t.requestMaxTokens
	t.requestMaxTokens = 0
	rest, id := t.filter.flush(), t.textID
	if id == "" && rest != "" {
		id = "pi-text-" + piRandomHex(12)
	}
	t.textID = ""
	t.sawAssistant = true
	t.modelPending = t.modelPending && message.StopReason == "aborted"
	t.output = piMessageText(message.Content)
	if !t.oneShot {
		t.output = piFilterMarkup(t.output)
	}
	if t.compactionAbortRequested && message.StopReason == "aborted" {
		t.aborted = true
		t.lengthTruncated = false
	} else {
		t.failure = ""
		t.failureCode = ""
		t.diagnostics = RuntimeFailureDiagnostics{}
		t.compactionAbortRequested = false
		t.lengthTruncated = false
		t.aborted = message.StopReason == "aborted"
		switch {
		case message.StopReason == "error":
			t.failure = message.ErrorMessage
			if t.failure == "" {
				t.failure = "Pi assistant message stopped: " + message.StopReason
			}
			t.failureCode = errorFailureCode
			t.diagnostics = errorDiagnostics
		case t.aborted:
			t.failure = message.ErrorMessage
			if t.failure == "" {
				t.failure = "Pi assistant message stopped: " + message.StopReason
			}
		case message.StopReason == "length" && !t.prefillOnly:
			t.lengthTruncated = true
			t.failure = "Pi assistant response truncated by token limit (stopReason=length)"
			if detail := strings.TrimSpace(message.ErrorMessage); detail != "" {
				t.failure += ": " + detail
			}
			if piLengthIndicatesContextOverflow(message, t.contextWindow, t.maxTokens, requestMaxTokens) {
				t.failureCode = "context_too_long"
				t.diagnostics.Code = "contextWindowExceeded"
			}
		}
	}
	var status string
	switch {
	case t.aborted:
		status = "canceled"
	case t.failure != "":
		status = "failed"
	}
	failed := status != ""
	if failed {
		t.output = ""
	}
	model := piQualifiedModel(message.Provider, message.Model)
	response := ModelResponse{Model: model}
	if usage := message.Usage; usage != nil {
		count := usage.count()
		response.Usage = count
		t.lastUsage = map[string]TokenCount{model: count}
		total := t.usage[model]
		total.Input += count.Input
		total.Output += count.Output
		total.CacheRead += count.CacheRead
		total.CacheWrite += count.CacheWrite
		total.Reasoning += count.Reasoning
		t.usage[model] = total
	}
	kvObs, hasKVObs := t.buildTurnKVCacheObservationLocked(message, fallbackModel, endpoints)
	t.mu.Unlock()
	if hasKVObs {
		t.logTurnKVCache(kvObs)
	}
	if rest != "" && !failed {
		t.emit(Event{Kind: EventText, ObservedAt: observed, ID: id, Body: rest})
	}
	response = t.requests.respond(response, observed)
	t.emit(Event{Kind: EventModelResponse, ObservedAt: observed, Status: status, IsError: failed, Response: &response})
}

func piLengthIndicatesContextOverflow(message piWireMessage, contextWindow, maxTokens, requestMaxTokens int) bool {
	if structuredErrorMessageIndicatesHTTP413(message.ErrorMessage) {
		return true
	}
	if apiErr, ok := ParseStructuredAPIError(message.ErrorMessage); ok {
		if code, _ := ClassifyStructuredAPIError(apiErr); code == "context_too_long" {
			return true
		}
	}
	if piDiagnosticsIndicateContextOverflow(message.Diagnostics) {
		return true
	}
	if message.Usage != nil && maxTokens > 0 && piBoundedTokenCount(message.Usage.Output) >= int64(maxTokens) {
		return false
	}
	if requestMaxTokens > 0 && maxTokens > 0 && requestMaxTokens < maxTokens {
		return true
	}
	if contextWindow <= 0 || message.Usage == nil {
		return false
	}
	total := piBoundedTokenCount(message.Usage.TotalTokens)
	if total == 0 {
		total = piBoundedTokenCount(message.Usage.Input) + piBoundedTokenCount(message.Usage.Output) + piBoundedTokenCount(message.Usage.CacheRead) + piBoundedTokenCount(message.Usage.CacheWrite)
	}
	if total >= int64(contextWindow) {
		return true
	}
	return piBoundedTokenCount(message.Usage.Output) == 0 &&
		(piBoundedTokenCount(message.Usage.Input)+piBoundedTokenCount(message.Usage.CacheRead)) >= int64(contextWindow)*99/100
}

func piMessageOf(event piEventFrame) piWireMessage {
	var message piWireMessage
	_ = json.Unmarshal(event.Message, &message)
	return message
}

func piMessageText(content json.RawMessage) string {
	var parts []json.RawMessage
	if json.Unmarshal(content, &parts) != nil {
		return ""
	}
	var text strings.Builder
	for _, raw := range parts {
		var part struct {
			Type string `json:"type"`
			Text string `json:"text"`
		}
		if json.Unmarshal(raw, &part) == nil && part.Type == "text" {
			text.WriteString(part.Text)
		}
	}
	return text.String()
}

// piToolActivities classifies Pi's built-in tools; MCP tools follow their
// server and anything else is a generic tool.
var piToolActivities = map[string]string{
	"read":        ActivityRead,
	"edit":        ActivityFileChange,
	"write":       ActivityFileChange,
	"grep":        ActivitySearch,
	"find":        ActivitySearch,
	"ls":          ActivitySearch,
	"bash":        ActivityCommand,
	"powershell":  ActivityCommand,
	"tool_search": ActivityNone,
}

// piInvocationID hashes the whole native call id, so composite ids that
// share a prefix stay distinct and the result fits the Gateway format.
func piInvocationID(native string) string {
	sum := sha256.Sum256([]byte(native))
	return "pi-call-" + hex.EncodeToString(sum[:])
}

// piQualifiedModel formats Pi's provider and model identifiers into the
// canonical provider/id key without double-prefixing or emitting a bare slash.
func piQualifiedModel(provider, model string) string {
	provider = strings.TrimSpace(provider)
	model = strings.TrimSpace(model)
	if model == "" {
		return ""
	}
	if provider == "" || strings.HasPrefix(model, provider+"/") {
		return model
	}
	return provider + "/" + model
}

// piToolSearchLoadedAny reports whether a tool_search execution result loaded
// at least one deferred tool. Legacy/test results without details.loaded are
// treated as having loaded tools; an explicit empty details.loaded slice is not.
func piToolSearchLoadedAny(result json.RawMessage) bool {
	var parsed struct {
		Details *struct {
			Loaded *[]string `json:"loaded"`
		} `json:"details"`
	}
	if json.Unmarshal(result, &parsed) != nil || parsed.Details == nil || parsed.Details.Loaded == nil {
		return true
	}
	return len(*parsed.Details.Loaded) > 0
}

// piUserText reads a user message supplied as a string or as text parts.
func piUserText(content json.RawMessage) string {
	var text string
	if json.Unmarshal(content, &text) == nil {
		return text
	}
	return piMessageText(content)
}
