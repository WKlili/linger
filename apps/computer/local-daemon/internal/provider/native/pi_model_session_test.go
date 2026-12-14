package native

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"
)

const (
	piSessionFixtureRecordEnv   = "PI_MODEL_SESSION_FAKE_RECORD"
	piSessionFixtureModeEnv     = "PI_MODEL_SESSION_FAKE_MODE"
	piSessionFixtureWindowEnv   = "PI_MODEL_SESSION_FAKE_WINDOW"
	piSessionFixtureClampLowEnv = "PI_MODEL_SESSION_FAKE_CLAMP_LOW"
)

func piModelSessionFixture(args []string) int {
	var (
		systemPrompt string
		model        string
		thinking     string
		extension    string
	)
	for i := 0; i < len(args); i++ {
		switch args[i] {
		case "--system-prompt":
			if i+1 < len(args) {
				if data, err := os.ReadFile(args[i+1]); err == nil {
					systemPrompt = string(data)
				}
				i++
			}
		case "--model":
			if i+1 < len(args) {
				model = args[i+1]
				i++
			}
		case "--thinking":
			if i+1 < len(args) {
				thinking = args[i+1]
				i++
			}
		case "--extension":
			if i+1 < len(args) {
				extension = args[i+1]
				i++
			}
		}
	}
	if model == "" {
		model = "localmodels-byok/model-a"
	}
	providerName, modelID, hasSlash := strings.Cut(model, "/")
	if !hasSlash {
		providerName = "localmodels-byok"
		modelID = model
	}
	contextWindow := 65536
	if raw := strings.TrimSpace(os.Getenv(piSessionFixtureWindowEnv)); raw != "" {
		_, _ = fmt.Sscanf(raw, "%d", &contextWindow)
	}
	recordPath := os.Getenv(piSessionFixtureRecordEnv)
	mode := os.Getenv(piSessionFixtureModeEnv)
	clampLow := strings.TrimSpace(os.Getenv(piSessionFixtureClampLowEnv)) != ""
	cliThinking := thinking

	var writeMu sync.Mutex
	enc := json.NewEncoder(os.Stdout)
	enc.SetEscapeHTML(false)
	emit := func(frame any) {
		writeMu.Lock()
		defer writeMu.Unlock()
		_ = enc.Encode(frame)
	}
	record := func(entry map[string]any) {
		if recordPath == "" {
			return
		}
		line, err := json.Marshal(entry)
		if err != nil {
			return
		}
		f, err := os.OpenFile(recordPath, os.O_CREATE|os.O_WRONLY|os.O_APPEND, 0o600)
		if err != nil {
			return
		}
		_, _ = f.Write(append(line, '\n'))
		_ = f.Close()
	}

	var (
		turnNum          int
		newSessionCount  int
		setThinkingCount int
		messages         []string
		abortMu          sync.Mutex
		abortCh          chan struct{}
		activeTurn       bool
	)
	scanner := bufio.NewScanner(os.Stdin)
	scanner.Buffer(make([]byte, 0, 64<<10), 4<<20)
	for scanner.Scan() {
		var cmd struct {
			ID      string `json:"id"`
			Type    string `json:"type"`
			Message string `json:"message"`
			Level   string `json:"level"`
		}
		if json.Unmarshal(scanner.Bytes(), &cmd) != nil {
			continue
		}
		switch cmd.Type {
		case "get_state":
			if mode == "warmup-post-reset-error" && newSessionCount > 0 {
				emit(map[string]any{
					"type":    "response",
					"id":      cmd.ID,
					"command": "get_state",
					"success": false,
					"error":   "post-reset state read failed",
				})
				continue
			}
			isStreaming := false
			if (mode == "warmup-length-busy-state" && turnNum > 0) ||
				(mode == "warmup-post-reset-busy" && newSessionCount > 0) {
				isStreaming = true
			}
			stateProvider := providerName
			if mode == "warmup-post-reset-unmanaged" && newSessionCount > 0 {
				stateProvider = "openai"
			}
			modelPayload := map[string]any{
				"provider":      stateProvider,
				"id":            modelID,
				"reasoning":     true,
				"contextWindow": contextWindow,
				"maxTokens":     4096,
			}
			if clampLow {
				modelPayload["thinkingLevelMap"] = map[string]any{
					"off":     nil,
					"minimal": nil,
				}
			}
			emit(map[string]any{
				"type":    "response",
				"id":      cmd.ID,
				"command": "get_state",
				"success": true,
				"data": map[string]any{
					"sessionId":     "",
					"isStreaming":   isStreaming,
					"thinkingLevel": thinking,
					"model":         modelPayload,
				},
			})
		case "new_session":
			newSessionCount++
			if mode == "warmup-new-session-error" {
				emit(map[string]any{
					"type":    "response",
					"id":      cmd.ID,
					"command": "new_session",
					"success": false,
					"error":   "new_session failed",
				})
				continue
			}
			if mode == "warmup-new-session-cancelled" || mode == "warmup-empty-new-session-cancelled" {
				emit(map[string]any{
					"type":    "response",
					"id":      cmd.ID,
					"command": "new_session",
					"success": true,
					"data":    map[string]any{"cancelled": true},
				})
				continue
			}
			messages = nil
			thinking = cliThinking
			emit(map[string]any{
				"type":    "response",
				"id":      cmd.ID,
				"command": "new_session",
				"success": true,
				"data":    map[string]any{"cancelled": false},
			})
		case "set_thinking_level":
			setThinkingCount++
			thinking = cmd.Level
			emit(map[string]any{
				"type":    "response",
				"id":      cmd.ID,
				"command": "set_thinking_level",
				"success": true,
				"data":    map[string]any{},
			})
		case "abort":
			record(map[string]any{"pid": os.Getpid(), "event": "abort"})
			abortMu.Lock()
			if abortCh != nil {
				select {
				case <-abortCh:
				default:
					close(abortCh)
				}
			}
			abortMu.Unlock()
			emit(map[string]any{
				"type":    "response",
				"id":      cmd.ID,
				"command": "abort",
				"success": true,
				"data":    map[string]any{},
			})
		case "prompt":
			turnNum++
			currentTurn := turnNum
			priorMessages := len(messages)
			messages = append(messages, cmd.Message)
			record(map[string]any{
				"pid":              os.Getpid(),
				"turn":             currentTurn,
				"systemPrompt":     systemPrompt,
				"model":            model,
				"thinking":         thinking,
				"hasExtension":     extension != "",
				"message":          cmd.Message,
				"priorMessages":    priorMessages,
				"newSessionCount":  newSessionCount,
				"setThinkingCount": setThinkingCount,
			})
			emit(map[string]any{
				"type":    "response",
				"id":      cmd.ID,
				"command": "prompt",
				"success": true,
				"data":    map[string]any{"disposition": "started"},
			})

			switch mode {
			case "slow-abort":
				ch := make(chan struct{})
				abortMu.Lock()
				abortCh = ch
				activeTurn = true
				abortMu.Unlock()
				go func() {
					emit(map[string]any{"type": "agent_start"})
					emit(map[string]any{"type": "message_start", "message": map[string]any{"role": "assistant"}})
					emit(map[string]any{
						"type": "message_update",
						"assistantMessageEvent": map[string]any{
							"type":  "text_delta",
							"delta": "partial before cancel",
						},
					})
					select {
					case <-ch:
					case <-time.After(10 * time.Second):
					}
					emit(map[string]any{
						"type": "message_end",
						"message": map[string]any{
							"role":       "assistant",
							"provider":   providerName,
							"model":      modelID,
							"stopReason": "aborted",
							"content":    []any{},
						},
					})
					emit(map[string]any{"type": "agent_end"})
					emit(map[string]any{"type": "agent_settled", "aborted": true})
					abortMu.Lock()
					activeTurn = false
					abortMu.Unlock()
				}()
			case "overflow":
				emit(map[string]any{"type": "agent_start"})
				emit(map[string]any{"type": "message_start", "message": map[string]any{"role": "assistant"}})
				for range 20 {
					emit(map[string]any{
						"type": "message_update",
						"assistantMessageEvent": map[string]any{
							"type":  "text_delta",
							"delta": "0123456789",
						},
					})
				}
				emit(map[string]any{
					"type": "message_end",
					"message": map[string]any{
						"role":       "assistant",
						"provider":   providerName,
						"model":      modelID,
						"stopReason": "stop",
						"content":    []any{map[string]any{"type": "text", "text": strings.Repeat("0123456789", 20)}},
						"usage":      map[string]any{"input": 50, "output": 200},
					},
				})
				emit(map[string]any{"type": "agent_end"})
				emit(map[string]any{"type": "agent_settled"})
			case "empty-reply":
				emit(map[string]any{"type": "agent_start"})
				emit(map[string]any{"type": "message_start", "message": map[string]any{"role": "assistant"}})
				emit(map[string]any{
					"type": "message_end",
					"message": map[string]any{
						"role":       "assistant",
						"provider":   providerName,
						"model":      modelID,
						"stopReason": "stop",
						"content":    []any{map[string]any{"type": "text", "text": ""}},
						"usage":      map[string]any{"input": 40, "output": 5},
					},
				})
				emit(map[string]any{"type": "agent_end"})
				emit(map[string]any{"type": "agent_settled"})
			case "warmup-length-then-normal",
				"warmup-length-busy-state",
				"warmup-new-session-cancelled",
				"warmup-new-session-error",
				"warmup-post-reset-busy",
				"warmup-post-reset-unmanaged",
				"warmup-post-reset-error":
				if currentTurn == 1 {
					emit(map[string]any{"type": "agent_start"})
					emit(map[string]any{"type": "message_start", "message": map[string]any{"role": "assistant"}})
					emit(map[string]any{
						"type": "message_end",
						"message": map[string]any{
							"role":       "assistant",
							"provider":   providerName,
							"model":      modelID,
							"stopReason": "length",
							"content":    []any{map[string]any{"type": "text", "text": ""}},
							"usage":      map[string]any{"input": 100, "output": 4096},
						},
					})
					emit(map[string]any{"type": "agent_end"})
					emit(map[string]any{"type": "agent_settled"})
					break
				}
				reply := fmt.Sprintf(`{"speech":"turn %d: %s","tool_calls":[]}`, currentTurn, cmd.Message)
				emit(map[string]any{"type": "agent_start"})
				emit(map[string]any{"type": "message_start", "message": map[string]any{"role": "assistant"}})
				emit(map[string]any{
					"type": "message_end",
					"message": map[string]any{
						"role":       "assistant",
						"provider":   providerName,
						"model":      modelID,
						"stopReason": "stop",
						"content":    []any{map[string]any{"type": "text", "text": reply}},
						"usage":      map[string]any{"input": 50, "cacheRead": 800, "output": 12},
					},
				})
				emit(map[string]any{"type": "agent_end"})
				emit(map[string]any{"type": "agent_settled"})
			case "warmup-empty-then-normal", "warmup-empty-new-session-cancelled":
				if currentTurn == 1 {
					emit(map[string]any{"type": "agent_start"})
					emit(map[string]any{"type": "message_start", "message": map[string]any{"role": "assistant"}})
					emit(map[string]any{
						"type": "message_end",
						"message": map[string]any{
							"role":       "assistant",
							"provider":   providerName,
							"model":      modelID,
							"stopReason": "stop",
							"content":    []any{map[string]any{"type": "text", "text": ""}},
							"usage":      map[string]any{"input": 40, "output": 5},
						},
					})
					emit(map[string]any{"type": "agent_end"})
					emit(map[string]any{"type": "agent_settled"})
					break
				}
				reply := fmt.Sprintf(`{"speech":"turn %d: %s","tool_calls":[]}`, currentTurn, cmd.Message)
				emit(map[string]any{"type": "agent_start"})
				emit(map[string]any{"type": "message_start", "message": map[string]any{"role": "assistant"}})
				emit(map[string]any{
					"type": "message_end",
					"message": map[string]any{
						"role":       "assistant",
						"provider":   providerName,
						"model":      modelID,
						"stopReason": "stop",
						"content":    []any{map[string]any{"type": "text", "text": reply}},
						"usage":      map[string]any{"input": 50, "cacheRead": 800, "output": 12},
					},
				})
				emit(map[string]any{"type": "agent_end"})
				emit(map[string]any{"type": "agent_settled"})
			case "warmup-no-assistant-then-normal":
				if currentTurn == 1 {
					emit(map[string]any{"type": "agent_start"})
					emit(map[string]any{"type": "agent_end"})
					emit(map[string]any{"type": "agent_settled"})
					break
				}
				reply := fmt.Sprintf(`{"speech":"turn %d: %s","tool_calls":[]}`, currentTurn, cmd.Message)
				emit(map[string]any{"type": "agent_start"})
				emit(map[string]any{"type": "message_start", "message": map[string]any{"role": "assistant"}})
				emit(map[string]any{
					"type": "message_end",
					"message": map[string]any{
						"role":       "assistant",
						"provider":   providerName,
						"model":      modelID,
						"stopReason": "stop",
						"content":    []any{map[string]any{"type": "text", "text": reply}},
						"usage":      map[string]any{"input": 50, "cacheRead": 800, "output": 12},
					},
				})
				emit(map[string]any{"type": "agent_end"})
				emit(map[string]any{"type": "agent_settled"})
			case "warmup-error-secret":
				emit(map[string]any{"type": "agent_start"})
				emit(map[string]any{"type": "message_start", "message": map[string]any{"role": "assistant"}})
				emit(map[string]any{
					"type": "message_end",
					"message": map[string]any{
						"role":         "assistant",
						"provider":     providerName,
						"model":        modelID,
						"stopReason":   "error",
						"errorMessage": "upstream failed with Bearer topsecret-token-value\nsecond\tline",
						"content":      []any{},
					},
				})
				emit(map[string]any{"type": "agent_end"})
				emit(map[string]any{"type": "agent_settled"})
			case "context-overflow":
				emit(map[string]any{"type": "agent_start"})
				emit(map[string]any{"type": "message_start", "message": map[string]any{"role": "assistant"}})
				emit(map[string]any{
					"type": "message_end",
					"message": map[string]any{
						"role":         "assistant",
						"provider":     providerName,
						"model":        modelID,
						"stopReason":   "error",
						"errorMessage": `POST http://127.0.0.1:18100/v1/chat/completions: {"error":{"type":"exceed_context_size_error","message":"too long"}}`,
						"content":      []any{},
					},
				})
				emit(map[string]any{"type": "agent_end"})
				emit(map[string]any{"type": "agent_settled"})
			default:
				reply := fmt.Sprintf(`{"speech":"turn %d: %s","tool_calls":[]}`, currentTurn, cmd.Message)
				half := len(reply) / 2
				cacheRead := 0
				if currentTurn > 1 {
					cacheRead = 800
				}
				emit(map[string]any{"type": "agent_start"})
				emit(map[string]any{"type": "message_start", "message": map[string]any{"role": "assistant"}})
				emit(map[string]any{
					"type": "message_update",
					"assistantMessageEvent": map[string]any{
						"type":  "text_delta",
						"delta": reply[:half],
					},
				})
				emit(map[string]any{
					"type": "message_update",
					"assistantMessageEvent": map[string]any{
						"type":  "text_delta",
						"delta": reply[half:],
					},
				})
				emit(map[string]any{
					"type": "message_end",
					"message": map[string]any{
						"role":       "assistant",
						"provider":   providerName,
						"model":      modelID,
						"stopReason": "stop",
						"content":    []any{map[string]any{"type": "text", "text": reply}},
						"usage": map[string]any{
							"input":     50,
							"cacheRead": cacheRead,
							"output":    25,
						},
					},
				})
				emit(map[string]any{"type": "agent_end"})
				emit(map[string]any{"type": "agent_settled"})
			}
		}
	}
	abortMu.Lock()
	wasActive := activeTurn
	abortMu.Unlock()
	if wasActive {
		time.Sleep(50 * time.Millisecond)
	}
	return 0
}

func TestPiModelSessionsReuseRotateAbortAndLimits(t *testing.T) {
	exe, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	schema := json.RawMessage(`{"type":"object","properties":{"speech":{"type":"string"},"tool_calls":{"type":"array"}},"required":["speech","tool_calls"]}`)

	t.Run("reuses_process_across_turns_and_rotates_on_signature_change", func(t *testing.T) {
		recordPath := filepath.Join(t.TempDir(), "records.jsonl")
		root := filepath.Join(t.TempDir(), "pi-sessions")
		work := t.TempDir()
		sessions := &PiModelSessions{}
		defer sessions.Close()

		rt := PiModelRuntime{
			Executable: exe,
			Version:    "1.5.2",
			Model:      "localmodels-byok/model-a",
			Environment: map[string]string{
				fixtureEnvKey:             "pi-model-session",
				piSessionFixtureRecordEnv: recordPath,
			},
			Dir:          work,
			Root:         root,
			ConfigDigest: "digest-v1",
		}

		var deltas1 []string
		ans1, err := sessions.Run(t.Context(), rt, PiModelCall{
			Session:      "live:pi-1",
			Instructions: "Stay concise.",
			Input:        "hello",
			OutputSchema: schema,
			Effort:       "none",
			OnDelta:      func(chunk string) { deltas1 = append(deltas1, chunk) },
		})
		if err != nil {
			t.Fatalf("turn 1 err = %v", err)
		}
		if !ans1.SessionRetained || ans1.Text != `{"speech":"turn 1: hello","tool_calls":[]}` || ans1.Model != "localmodels-byok/model-a" {
			t.Fatalf("turn 1 answer = %+v", ans1)
		}
		if strings.Join(deltas1, "") != ans1.Text || len(deltas1) < 2 {
			t.Fatalf("turn 1 deltas = %q", deltas1)
		}

		var deltas2 []string
		ans2, err := sessions.Run(t.Context(), rt, PiModelCall{
			Session:      "live:pi-1",
			Instructions: "Stay concise.",
			Input:        "follow up",
			OutputSchema: schema,
			Effort:       "none",
			OnDelta:      func(chunk string) { deltas2 = append(deltas2, chunk) },
		})
		if err != nil {
			t.Fatalf("turn 2 err = %v", err)
		}
		if !ans2.SessionRetained || ans2.Text != `{"speech":"turn 2: follow up","tool_calls":[]}` {
			t.Fatalf("turn 2 answer = %+v", ans2)
		}
		if ans2.CachedInput != 800 || ans2.Input != 850 || ans2.Output != 25 {
			t.Fatalf("turn 2 usage = %+v", ans2)
		}
		if strings.Join(deltas2, "") != ans2.Text || len(deltas2) < 2 {
			t.Fatalf("turn 2 deltas = %q", deltas2)
		}

		// Changing ConfigDigest must rotate to a fresh process (turn resets to 1).
		rt.ConfigDigest = "digest-v2"
		ans3, err := sessions.Run(t.Context(), rt, PiModelCall{
			Session:      "live:pi-1",
			Instructions: "Stay concise.",
			Input:        "after reload",
			OutputSchema: schema,
			Effort:       "none",
		})
		if err != nil {
			t.Fatalf("turn 3 err = %v", err)
		}
		if !ans3.SessionRetained || ans3.Text != `{"speech":"turn 1: after reload","tool_calls":[]}` {
			t.Fatalf("turn 3 answer = %+v, want rotated turn 1", ans3)
		}

		raw, err := os.ReadFile(recordPath)
		if err != nil {
			t.Fatal(err)
		}
		lines := strings.Split(strings.TrimSpace(string(raw)), "\n")
		if len(lines) != 3 {
			t.Fatalf("expected 3 recorded prompts, got %d: %s", len(lines), raw)
		}
		var r1, r2, r3 struct {
			PID          int    `json:"pid"`
			SystemPrompt string `json:"systemPrompt"`
			Thinking     string `json:"thinking"`
		}
		if json.Unmarshal([]byte(lines[0]), &r1) != nil || json.Unmarshal([]byte(lines[1]), &r2) != nil || json.Unmarshal([]byte(lines[2]), &r3) != nil {
			t.Fatalf("decode records: %s", raw)
		}
		if r1.PID != r2.PID {
			t.Fatalf("expected turn 1 and turn 2 to share PID: %d vs %d", r1.PID, r2.PID)
		}
		if r3.PID == r1.PID {
			t.Fatalf("expected turn 3 to spawn a new PID after config digest change: %d", r3.PID)
		}
		if r1.SystemPrompt != "Stay concise." || r1.Thinking != "off" {
			t.Fatalf("unexpected r1 = %+v", r1)
		}
	})

	t.Run("enforces_max_output_chars_and_retires_session", func(t *testing.T) {
		sessions := &PiModelSessions{}
		defer sessions.Close()
		rt := PiModelRuntime{
			Executable: exe,
			Environment: map[string]string{
				fixtureEnvKey:           "pi-model-session",
				piSessionFixtureModeEnv: "overflow",
			},
			Dir:  t.TempDir(),
			Root: filepath.Join(t.TempDir(), "pi-sessions"),
		}
		ans, err := sessions.Run(t.Context(), rt, PiModelCall{
			Session:        "live:overflow",
			Instructions:   "Rules.",
			Input:          "go",
			MaxOutputChars: 35,
		})
		if !errors.Is(err, ErrPiModelOutputLimit) {
			t.Fatalf("err = %v, want ErrPiModelOutputLimit", err)
		}
		if ans.SessionRetained || len(ans.Text) == 0 {
			t.Fatalf("overflow answer = %+v", ans)
		}
	})

	t.Run("sends_abort_on_context_cancel_and_exits_quickly", func(t *testing.T) {
		recordPath := filepath.Join(t.TempDir(), "abort.jsonl")
		sessions := &PiModelSessions{}
		defer sessions.Close()
		rt := PiModelRuntime{
			Executable: exe,
			Environment: map[string]string{
				fixtureEnvKey:             "pi-model-session",
				piSessionFixtureModeEnv:   "slow-abort",
				piSessionFixtureRecordEnv: recordPath,
			},
			Dir:  t.TempDir(),
			Root: filepath.Join(t.TempDir(), "pi-sessions"),
		}
		ctx, cancel := context.WithCancel(t.Context())
		defer cancel()
		started := time.Now()
		ans, err := sessions.Run(ctx, rt, PiModelCall{
			Session:      "live:cancel",
			Instructions: "Rules.",
			Input:        "talk",
			OnDelta: func(_ string) {
				cancel()
			},
		})
		elapsed := time.Since(started)
		if !errors.Is(err, context.Canceled) {
			t.Fatalf("err = %v, want context.Canceled", err)
		}
		if ans.SessionRetained || !strings.Contains(ans.Text, "partial before cancel") {
			t.Fatalf("canceled answer = %+v", ans)
		}
		if elapsed > 2*time.Second {
			t.Fatalf("cancel took %v, want fast abort + exit (<2s)", elapsed)
		}
		raw, err := os.ReadFile(recordPath)
		if err != nil || !strings.Contains(string(raw), `"event":"abort"`) {
			t.Fatalf("expected abort RPC to be sent before stop, records=%q err=%v", string(raw), err)
		}
	})

	t.Run("retires_session_when_max_input_reached_and_clears_retained_flag", func(t *testing.T) {
		sessions := &PiModelSessions{MaxInputTokens: 500}
		defer sessions.Close()
		rt := PiModelRuntime{
			Executable: exe,
			Environment: map[string]string{
				fixtureEnvKey: "pi-model-session",
			},
			Dir:  t.TempDir(),
			Root: filepath.Join(t.TempDir(), "pi-sessions"),
		}
		ans1, err := sessions.Run(t.Context(), rt, PiModelCall{
			Session:      "live:budget",
			Instructions: "Rules.",
			Input:        "first",
		})
		if err != nil || !ans1.SessionRetained {
			t.Fatalf("turn 1 = %+v, err=%v (want retained)", ans1, err)
		}
		// Turn 2 reports input=50 + cacheRead=800 = 850 >= MaxInputTokens(500).
		ans2, err := sessions.Run(t.Context(), rt, PiModelCall{
			Session:      "live:budget",
			Instructions: "Rules.",
			Input:        "second",
		})
		if err != nil || ans2.SessionRetained {
			t.Fatalf("turn 2 = %+v, err=%v (want retired at MaxInputTokens)", ans2, err)
		}
		// Turn 3 must start fresh (turn 1).
		ans3, err := sessions.Run(t.Context(), rt, PiModelCall{
			Session:      "live:budget",
			Instructions: "Rules.",
			Input:        "third",
		})
		if err != nil || !ans3.SessionRetained || !strings.Contains(ans3.Text, "turn 1: third") {
			t.Fatalf("turn 3 = %+v, err=%v (want fresh turn 1)", ans3, err)
		}
	})

	t.Run("retires_session_on_empty_reply_without_error", func(t *testing.T) {
		sessions := &PiModelSessions{}
		defer sessions.Close()
		rt := PiModelRuntime{
			Executable: exe,
			Environment: map[string]string{
				fixtureEnvKey:           "pi-model-session",
				piSessionFixtureModeEnv: "empty-reply",
			},
			Dir:  t.TempDir(),
			Root: filepath.Join(t.TempDir(), "pi-sessions"),
		}
		ans, err := sessions.Run(t.Context(), rt, PiModelCall{
			Session:      "live:empty",
			Instructions: "Rules.",
			Input:        "hi",
		})
		if err != nil || ans.Text != "" || ans.SessionRetained {
			t.Fatalf("empty reply = %+v, err=%v", ans, err)
		}
	})

	t.Run("expected_session_instance_id_prevents_silent_respawn_after_eviction", func(t *testing.T) {
		sessions := &PiModelSessions{}
		defer sessions.Close()
		rt := PiModelRuntime{
			Executable: exe,
			Environment: map[string]string{
				fixtureEnvKey: "pi-model-session",
			},
			Dir:  t.TempDir(),
			Root: filepath.Join(t.TempDir(), "pi-sessions"),
		}
		ans1, err := sessions.Run(t.Context(), rt, PiModelCall{
			Session:      "live:inst",
			Instructions: "Rules.",
			Input:        "hello",
		})
		if err != nil || !ans1.SessionRetained || ans1.SessionInstanceID == "" {
			t.Fatalf("turn 1 = %+v, err=%v", ans1, err)
		}
		ans2, err := sessions.Run(t.Context(), rt, PiModelCall{
			Session:                   "live:inst",
			ExpectedSessionInstanceID: ans1.SessionInstanceID,
			Instructions:              "Rules.",
			Input:                     "follow-up",
		})
		if err != nil || !ans2.SessionRetained || ans2.SessionInstanceID != ans1.SessionInstanceID || !strings.Contains(ans2.Text, "turn 2:") {
			t.Fatalf("turn 2 = %+v, err=%v", ans2, err)
		}
		sessions.Close()
		if _, err := sessions.Run(t.Context(), rt, PiModelCall{
			Session:                   "live:inst",
			ExpectedSessionInstanceID: ans1.SessionInstanceID,
			Instructions:              "Rules.",
			Input:                     "stale delta",
		}); !errors.Is(err, ErrModelSessionMismatch) {
			t.Fatalf("post-close err = %v, want ErrModelSessionMismatch", err)
		}
	})

	t.Run("propagates_provider_endpoints_strata_pin_and_local_engine_telemetry", func(t *testing.T) {
		agentDir := t.TempDir()
		modelsJSON := `{"providers":{"localmodels":{"baseUrl":"http://127.0.0.1:18100/v1"}}}`
		if err := os.WriteFile(filepath.Join(agentDir, "models.json"), []byte(modelsJSON), 0o600); err != nil {
			t.Fatal(err)
		}
		sessions := &PiModelSessions{}
		defer sessions.Close()
		rt := PiModelRuntime{
			Executable: exe,
			Environment: map[string]string{
				fixtureEnvKey:         "pi-model-session",
				"PI_CODING_AGENT_DIR": agentDir,
				piStrataPinEnvKey:     "1",
			},
			Dir:         t.TempDir(),
			Root:        filepath.Join(t.TempDir(), "pi-sessions"),
			LocalEngine: "llamacpp",
		}
		ans, err := sessions.Run(t.Context(), rt, PiModelCall{
			Session:      "live:telemetry",
			Instructions: "Rules.",
			Input:        "hello",
		})
		if err != nil || !ans.SessionRetained {
			t.Fatalf("telemetry turn = %+v, err=%v", ans, err)
		}
		sess, ok := sessions.pool.lookup("live:telemetry")
		if !ok || sess == nil {
			t.Fatal("expected retained piModelSession")
		}
		if sess.localEngine != "llama.cpp" {
			t.Fatalf("localEngine = %q, want llama.cpp", sess.localEngine)
		}
		if !sess.proc.strataPinActive {
			t.Fatal("expected strataPinActive to be true")
		}
		if got := sess.proc.providerEndpoints["localmodels"]; got.BaseURL != "http://127.0.0.1:18100/v1" {
			t.Fatalf("providerEndpoints[localmodels] = %+v, want BaseURL http://127.0.0.1:18100/v1", got)
		}
	})

	t.Run("cancel_at_turn_end_retires_without_killing_next_turn", func(t *testing.T) {
		sessions := &PiModelSessions{}
		defer sessions.Close()
		rt := PiModelRuntime{
			Executable: exe,
			Environment: map[string]string{
				fixtureEnvKey: "pi-model-session",
			},
			Dir:  t.TempDir(),
			Root: filepath.Join(t.TempDir(), "pi-sessions"),
		}
		ctx1, cancel1 := context.WithCancel(t.Context())
		deltaCount := 0
		ans1, err := sessions.Run(ctx1, rt, PiModelCall{
			Session:      "live:cancel-end",
			Instructions: "Rules.",
			Input:        "first",
			OnDelta: func(_ string) {
				deltaCount++
				if deltaCount == 2 {
					// Cancel on the final text_delta right as agent_settled arrives.
					cancel1()
				}
			},
		})
		if err == nil || ans1.SessionRetained || ans1.SessionInstanceID != "" {
			t.Fatalf("turn 1 = (%+v, %v), want canceled & retired session", ans1, err)
		}
		if remaining := sessions.pool.count(); remaining != 0 {
			t.Fatalf("expected canceled Pi session removed from pool, remaining=%d", remaining)
		}
		ans2, err := sessions.Run(t.Context(), rt, PiModelCall{
			Session:      "live:cancel-end",
			Instructions: "Rules.",
			Input:        "second",
		})
		if err != nil || !ans2.SessionRetained || ans2.SessionInstanceID == "" {
			t.Fatalf("turn 2 = (%+v, %v), want retained fresh session", ans2, err)
		}
		ans3, err := sessions.Run(t.Context(), rt, PiModelCall{
			Session:                   "live:cancel-end",
			ExpectedSessionInstanceID: ans2.SessionInstanceID,
			Instructions:              "Rules.",
			Input:                     "third",
		})
		if err != nil || !ans3.SessionRetained || ans3.SessionInstanceID != ans2.SessionInstanceID {
			t.Fatalf("turn 3 = (%+v, %v), want reused instance %q", ans3, err, ans2.SessionInstanceID)
		}
	})

	t.Run("warmup_retains_verified_idle_session_across_recoverable_outcomes_and_reuses_pid", func(t *testing.T) {
		for _, tc := range []struct {
			name           string
			mode           string
			wantErr        bool
			wantReasonKind string
			wantStopReason string
		}{
			{
				name:           "length_truncated",
				mode:           "warmup-length-then-normal",
				wantErr:        true,
				wantReasonKind: "length",
				wantStopReason: "length",
			},
			{
				name:    "empty_reply",
				mode:    "warmup-empty-then-normal",
				wantErr: false,
			},
			{
				name:           "no_assistant",
				mode:           "warmup-no-assistant-then-normal",
				wantErr:        true,
				wantReasonKind: "no_assistant",
			},
		} {
			t.Run(tc.name, func(t *testing.T) {
				recordPath := filepath.Join(t.TempDir(), "turns.jsonl")
				sessions := &PiModelSessions{}
				defer sessions.Close()
				rt := PiModelRuntime{
					Executable: exe,
					Environment: map[string]string{
						fixtureEnvKey:               "pi-model-session",
						piSessionFixtureModeEnv:     tc.mode,
						piSessionFixtureRecordEnv:   recordPath,
						piSessionFixtureClampLowEnv: "1",
					},
					Dir:  t.TempDir(),
					Root: filepath.Join(t.TempDir(), "pi-sessions"),
				}

				if piModelSessionSignature(rt, PiModelCall{Session: "s", Instructions: "Rules.", Warmup: true}) !=
					piModelSessionSignature(rt, PiModelCall{Session: "s", Instructions: "Rules.", Warmup: false}) {
					t.Fatal("Warmup must not change piModelSessionSignature")
				}

				ans1, err := sessions.Run(t.Context(), rt, PiModelCall{
					Session:      "live:warm-" + tc.name,
					Instructions: "Rules.",
					Input:        "## Session Readiness",
					Effort:       "none",
					Warmup:       true,
				})
				if tc.wantErr {
					var failErr *PiModelFailureError
					if !errors.As(err, &failErr) {
						t.Fatalf("warmup err = %v, want *PiModelFailureError", err)
					}
					if failErr.ReasonKind != tc.wantReasonKind || failErr.StopReason != tc.wantStopReason {
						t.Fatalf("failErr = %+v, want ReasonKind=%q StopReason=%q", failErr, tc.wantReasonKind, tc.wantStopReason)
					}
				} else if err != nil {
					t.Fatalf("warmup err = %v, want nil", err)
				}
				if !ans1.SessionRetained || ans1.SessionInstanceID == "" {
					t.Fatalf("warmup answer = %+v, want SessionRetained=true and non-empty SessionInstanceID", ans1)
				}

				ans2, err := sessions.Run(t.Context(), rt, PiModelCall{
					Session:                   "live:warm-" + tc.name,
					ExpectedSessionInstanceID: ans1.SessionInstanceID,
					Instructions:              "Rules.",
					Input:                     "USER: Hello",
					Effort:                    "none",
					Warmup:                    false,
				})
				if err != nil || !ans2.SessionRetained || ans2.SessionInstanceID != ans1.SessionInstanceID || !strings.Contains(ans2.Text, "turn 2:") {
					t.Fatalf("turn 1 after warmup = (%+v, %v), want reused session %q", ans2, err, ans1.SessionInstanceID)
				}

				raw, err := os.ReadFile(recordPath)
				if err != nil {
					t.Fatal(err)
				}
				lines := strings.Split(strings.TrimSpace(string(raw)), "\n")
				if len(lines) != 2 {
					t.Fatalf("expected 2 turn records, got %d: %s", len(lines), raw)
				}
				var r1, r2 struct {
					PID              int    `json:"pid"`
					PriorMessages    int    `json:"priorMessages"`
					NewSessionCount  int    `json:"newSessionCount"`
					SetThinkingCount int    `json:"setThinkingCount"`
					Thinking         string `json:"thinking"`
				}
				if json.Unmarshal([]byte(lines[0]), &r1) != nil || json.Unmarshal([]byte(lines[1]), &r2) != nil || r1.PID != r2.PID {
					t.Fatalf("expected identical PID across warmup and turn 1: %s", raw)
				}
				if r2.NewSessionCount != 1 || r2.PriorMessages != 0 || r2.SetThinkingCount != 2 || r2.Thinking != "low" {
					t.Fatalf("expected new_session wipe and re-clamped thinking before turn 1: r2=%+v raw=%s", r2, raw)
				}
			})
		}

		t.Run("non_empty_warmup_skips_new_session", func(t *testing.T) {
			recordPath := filepath.Join(t.TempDir(), "turns.jsonl")
			sessions := &PiModelSessions{}
			defer sessions.Close()
			rt := PiModelRuntime{
				Executable: exe,
				Environment: map[string]string{
					fixtureEnvKey:             "pi-model-session",
					piSessionFixtureRecordEnv: recordPath,
				},
				Dir:  t.TempDir(),
				Root: filepath.Join(t.TempDir(), "pi-sessions"),
			}
			ans1, err := sessions.Run(t.Context(), rt, PiModelCall{
				Session:      "live:warm-ok",
				Instructions: "Rules.",
				Input:        "## Session Readiness",
				Warmup:       true,
			})
			if err != nil || !ans1.SessionRetained || ans1.SessionInstanceID == "" {
				t.Fatalf("non-empty warmup = (%+v, %v)", ans1, err)
			}
			ans2, err := sessions.Run(t.Context(), rt, PiModelCall{
				Session:                   "live:warm-ok",
				ExpectedSessionInstanceID: ans1.SessionInstanceID,
				Instructions:              "Rules.",
				Input:                     "USER: Hello",
				Warmup:                    false,
			})
			if err != nil || !ans2.SessionRetained || ans2.SessionInstanceID != ans1.SessionInstanceID {
				t.Fatalf("turn 1 after non-empty warmup = (%+v, %v)", ans2, err)
			}
			raw, err := os.ReadFile(recordPath)
			if err != nil {
				t.Fatal(err)
			}
			lines := strings.Split(strings.TrimSpace(string(raw)), "\n")
			var r2 struct {
				PriorMessages   int `json:"priorMessages"`
				NewSessionCount int `json:"newSessionCount"`
			}
			if len(lines) != 2 || json.Unmarshal([]byte(lines[1]), &r2) != nil {
				t.Fatalf("unexpected records: %s", raw)
			}
			if r2.NewSessionCount != 0 || r2.PriorMessages != 1 {
				t.Fatalf("non-empty warmup should not invoke new_session: r2=%+v", r2)
			}
		})
	})

	t.Run("warmup_retires_when_reset_fails", func(t *testing.T) {
		for _, tc := range []struct {
			name    string
			mode    string
			wantErr bool
		}{
			{name: "new_session_cancelled", mode: "warmup-new-session-cancelled", wantErr: true},
			{name: "empty_new_session_cancelled", mode: "warmup-empty-new-session-cancelled", wantErr: false},
			{name: "new_session_error", mode: "warmup-new-session-error", wantErr: true},
			{name: "post_reset_busy", mode: "warmup-post-reset-busy", wantErr: true},
			{name: "post_reset_unmanaged", mode: "warmup-post-reset-unmanaged", wantErr: true},
			{name: "post_reset_get_state_error", mode: "warmup-post-reset-error", wantErr: true},
		} {
			t.Run(tc.name, func(t *testing.T) {
				sessions := &PiModelSessions{}
				defer sessions.Close()
				ans, err := sessions.Run(t.Context(), PiModelRuntime{
					Executable: exe,
					Environment: map[string]string{
						fixtureEnvKey:           "pi-model-session",
						piSessionFixtureModeEnv: tc.mode,
					},
					Dir:  t.TempDir(),
					Root: filepath.Join(t.TempDir(), "pi-sessions"),
				}, PiModelCall{
					Session:      "live:warm-reset-fail-" + tc.name,
					Instructions: "Rules.",
					Input:        "probe",
					Warmup:       true,
				})
				if tc.wantErr && err == nil {
					t.Fatalf("expected error for mode %s, got nil", tc.mode)
				}
				if !tc.wantErr && err != nil {
					t.Fatalf("unexpected error for mode %s: %v", tc.mode, err)
				}
				if ans.SessionRetained || ans.SessionInstanceID != "" {
					t.Fatalf("mode %s should retire session, got %+v", tc.mode, ans)
				}
			})
		}
	})

	t.Run("warmup_retires_when_busy_or_unrecoverable_and_redacts_failure_logs", func(t *testing.T) {
		// Busy get_state retires even on length truncation.
		busySessions := &PiModelSessions{}
		defer busySessions.Close()
		busyAns, busyErr := busySessions.Run(t.Context(), PiModelRuntime{
			Executable: exe,
			Environment: map[string]string{
				fixtureEnvKey:           "pi-model-session",
				piSessionFixtureModeEnv: "warmup-length-busy-state",
			},
			Dir:  t.TempDir(),
			Root: filepath.Join(t.TempDir(), "pi-sessions"),
		}, PiModelCall{
			Session:      "live:warm-busy",
			Instructions: "Rules.",
			Input:        "probe",
			Warmup:       true,
		})
		if busyErr == nil || busyAns.SessionRetained || busyAns.SessionInstanceID != "" {
			t.Fatalf("busy warmup = (%+v, %v), want retired session", busyAns, busyErr)
		}

		// Non-warmup empty reply still retires.
		nonWarmupSessions := &PiModelSessions{}
		defer nonWarmupSessions.Close()
		nonWarmupAns, nonWarmupErr := nonWarmupSessions.Run(t.Context(), PiModelRuntime{
			Executable: exe,
			Environment: map[string]string{
				fixtureEnvKey:           "pi-model-session",
				piSessionFixtureModeEnv: "warmup-empty-then-normal",
			},
			Dir:  t.TempDir(),
			Root: filepath.Join(t.TempDir(), "pi-sessions"),
		}, PiModelCall{
			Session:      "live:non-warm-empty",
			Instructions: "Rules.",
			Input:        "hello",
			Warmup:       false,
		})
		if nonWarmupErr != nil || nonWarmupAns.SessionRetained {
			t.Fatalf("non-warmup empty = (%+v, %v), want retired session", nonWarmupAns, nonWarmupErr)
		}

		// stopReason=error retires even for warmup and logs redacted stop_reason/failure.
		var logBuf strings.Builder
		logger := slog.New(slog.NewJSONHandler(&logBuf, nil))
		errSessions := &PiModelSessions{}
		defer errSessions.Close()
		errAns, errOut := errSessions.Run(t.Context(), PiModelRuntime{
			Executable: exe,
			Environment: map[string]string{
				fixtureEnvKey:           "pi-model-session",
				piSessionFixtureModeEnv: "warmup-error-secret",
			},
			Dir:    t.TempDir(),
			Root:   filepath.Join(t.TempDir(), "pi-sessions"),
			Logger: logger,
		}, PiModelCall{
			Session:      "live:warm-err",
			Instructions: "Rules.",
			Input:        "probe",
			Warmup:       true,
		})
		if errOut == nil || errAns.SessionRetained {
			t.Fatalf("error warmup = (%+v, %v), want error and retired session", errAns, errOut)
		}
		logged := logBuf.String()
		if !strings.Contains(logged, `"stop_reason":"error"`) || !strings.Contains(logged, `[REDACTED]`) {
			t.Fatalf("expected stop_reason and redacted failure in log: %s", logged)
		}
		if strings.Contains(logged, "topsecret-token-value") {
			t.Fatalf("log leaked secret token: %s", logged)
		}
	})
}

func TestSanitizePiFailureSummaryRedactsBeforeTruncating(t *testing.T) {
	prefix := strings.Repeat("a", 20)
	raw := prefix + " Bearer sk-secret-boundary-token-1234567890\n\tnext"
	got := sanitizePiFailureSummary(raw, 40)
	if strings.Contains(got, "sk-secret") || strings.Contains(got, "\n") || strings.Contains(got, "\t") {
		t.Fatalf("sanitizePiFailureSummary leaked secret or control char: %q", got)
	}
	if !strings.Contains(got, "[REDACTED]") {
		t.Fatalf("expected [REDACTED] placeholder in %q", got)
	}
}

func TestIsRecoverableWarmupOutcomeRequiresRecoverableReasonKind(t *testing.T) {
	if isRecoverableWarmupOutcome(&PiModelFailureError{ReasonKind: "unsettled", StopReason: "length"}, "") {
		t.Fatal("unsettled crash after stopReason=length must not be recoverable")
	}
	if !isRecoverableWarmupOutcome(&PiModelFailureError{ReasonKind: "length", StopReason: "length"}, "") {
		t.Fatal("length ReasonKind should be recoverable")
	}
	if !isRecoverableWarmupOutcome(&PiModelFailureError{ReasonKind: "no_assistant"}, "") {
		t.Fatal("no_assistant ReasonKind should be recoverable")
	}
}
