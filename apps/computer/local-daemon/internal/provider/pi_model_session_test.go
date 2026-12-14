package provider

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

func TestModelInvokerPiResidentSession(t *testing.T) {
	fakeBin := buildAntigravityFakeBinary(t)
	home := t.TempDir()
	agentDir := filepath.Join(home, ".pi", "agent")
	if err := os.MkdirAll(agentDir, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(agentDir, "models.json"), []byte(`{"providers":{}}`), 0o600); err != nil {
		t.Fatal(err)
	}

	makeInvoker := func(extraEnv map[string]string) ModelInvoker {
		env := map[string]string{
			"HOME":                home,
			"PI_CODING_AGENT_DIR": agentDir,
			"PATH":                os.Getenv("PATH"),
			"NATIVE_TEST_FIXTURE": "pi-model-session",
		}
		for k, v := range extraEnv {
			env[k] = v
		}
		return ModelInvoker{
			TempBase:      t.TempDir(),
			StableWorkDir: filepath.Join(t.TempDir(), "stable-work"),
			PiSessions:    &PiSessions{Root: filepath.Join(t.TempDir(), "pi-sessions")},
			Lookup: func(_ context.Context, runtimeType string) (ModelInvokeRuntime, bool, error) {
				return ModelInvokeRuntime{
					ExecutablePath: fakeBin,
					Environment:    env,
					Version:        "1.5.2",
					DefaultModel:   "localmodels-byok/model-a",
				}, runtimeType == "pi", nil
			},
		}
	}

	schema := json.RawMessage(`{"type":"object","properties":{"speech":{"type":"string"},"tool_calls":{"type":"array"}},"required":["speech","tool_calls"]}`)

	t.Run("reuses_resident_process_and_streams_deltas", func(t *testing.T) {
		recordPath := filepath.Join(t.TempDir(), "turns.jsonl")
		invoker := makeInvoker(map[string]string{"PI_MODEL_SESSION_FAKE_RECORD": recordPath})
		defer invoker.Close()

		var deltas1 []string
		req := ModelInvokeRequest{
			RuntimeType:     "pi",
			Mode:            ModelInvokeStructured,
			Model:           "localmodels-byok/model-a",
			ReasoningEffort: "none",
			Instructions:    "Short voice assistant.",
			Input:           "first question",
			OutputSchema:    schema,
			SessionKey:      "live:pi-room",
			Timeout:         15 * time.Second,
			OnDelta:         func(chunk string) { deltas1 = append(deltas1, chunk) },
		}
		res1 := invoker.Invoke(t.Context(), req)
		if res1.Outcome != ModelInvokeCompleted || !res1.StatefulSession || res1.Text != `{"speech":"turn 1: first question","tool_calls":[]}` {
			t.Fatalf("turn 1 = %+v", res1)
		}
		if strings.Join(deltas1, "") != res1.Text || len(deltas1) < 2 {
			t.Fatalf("turn 1 deltas = %q", deltas1)
		}

		var deltas2 []string
		req.Input = "second question"
		req.OnDelta = func(chunk string) { deltas2 = append(deltas2, chunk) }
		res2 := invoker.Invoke(t.Context(), req)
		if res2.Outcome != ModelInvokeCompleted || !res2.StatefulSession || res2.Text != `{"speech":"turn 2: second question","tool_calls":[]}` {
			t.Fatalf("turn 2 = %+v", res2)
		}
		if strings.Join(deltas2, "") != res2.Text || len(deltas2) < 2 {
			t.Fatalf("turn 2 deltas = %q", deltas2)
		}
		if res2.Usage == nil || res2.Usage.CachedInputTokens != 800 || res2.Usage.InputTokens != 850 {
			t.Fatalf("turn 2 usage = %+v, want cached=800 input=850", res2.Usage)
		}

		rawTurns, err := os.ReadFile(recordPath)
		if err != nil {
			t.Fatal(err)
		}
		lines := strings.Split(strings.TrimSpace(string(rawTurns)), "\n")
		if len(lines) != 2 {
			t.Fatalf("expected 2 turn records, got %d: %s", len(lines), rawTurns)
		}
		var t1, t2 struct {
			PID          int    `json:"pid"`
			SystemPrompt string `json:"systemPrompt"`
		}
		if json.Unmarshal([]byte(lines[0]), &t1) != nil || json.Unmarshal([]byte(lines[1]), &t2) != nil || t1.PID != t2.PID {
			t.Fatalf("expected identical PID across turns: %s", rawTurns)
		}
		wantSystemPrompt := structuredModelInvokeInstructions("Short voice assistant.", schema)
		if t1.SystemPrompt != wantSystemPrompt {
			t.Fatalf("unexpected systemPrompt: %q", t1.SystemPrompt)
		}
	})

	t.Run("classifies_context_overflow_and_output_limit", func(t *testing.T) {
		invOverflow := makeInvoker(map[string]string{"PI_MODEL_SESSION_FAKE_MODE": "context-overflow"})
		defer invOverflow.Close()
		res := invOverflow.Invoke(t.Context(), ModelInvokeRequest{
			RuntimeType:  "pi",
			Mode:         ModelInvokeText,
			Instructions: "Rules.",
			Input:        "huge input",
			SessionKey:   "live:ctx",
			StreamDeltas: true,
			Timeout:      15 * time.Second,
		})
		if res.Outcome != ModelInvokeContextTooLong || strings.Contains(res.Reason, "127.0.0.1") {
			t.Fatalf("context-overflow result = %+v", res)
		}

		invLimit := makeInvoker(map[string]string{"PI_MODEL_SESSION_FAKE_MODE": "overflow"})
		defer invLimit.Close()
		resLimit := invLimit.Invoke(t.Context(), ModelInvokeRequest{
			RuntimeType:    "pi",
			Mode:           ModelInvokeText,
			Instructions:   "Rules.",
			Input:          "long reply",
			SessionKey:     "live:limit",
			StreamDeltas:   true,
			MaxOutputChars: 35,
			Timeout:        15 * time.Second,
		})
		if resLimit.Outcome != ModelInvokeOutputLimited || resLimit.StatefulSession || resLimit.Text == "" {
			t.Fatalf("output-limit result = %+v", resLimit)
		}
	})

	t.Run("rejects_non_managed_external_model", func(t *testing.T) {
		inv := makeInvoker(nil)
		defer inv.Close()
		res := inv.Invoke(t.Context(), ModelInvokeRequest{
			RuntimeType:  "pi",
			Mode:         ModelInvokeText,
			Model:        "anthropic/claude-sonnet-4",
			Instructions: "Rules.",
			Input:        "Must not launch.",
			SessionKey:   "live:unmanaged",
			StreamDeltas: true,
			Timeout:      15 * time.Second,
		})
		if res.Outcome != ModelInvokeRuntimeUnavailable || res.StatefulSession {
			t.Fatalf("non-managed Pi session result = %+v, want %q", res, ModelInvokeRuntimeUnavailable)
		}
	})

	t.Run("background_non_streaming_session_key_bypasses_resident_pool", func(t *testing.T) {
		inv := makeInvoker(nil)
		defer inv.Close()
		// piSessionInvoke returns (zero, false) for background calls with a
		// SessionKey that neither stream deltas nor pin a session instance ID.
		installed, ok, err := inv.Lookup(t.Context(), "pi")
		if err != nil || !ok {
			t.Fatalf("lookup failed: ok=%v err=%v", ok, err)
		}
		if _, handled := inv.piSessionInvoke(t.Context(), ModelInvokeRequest{
			RuntimeType:     "pi",
			Mode:            ModelInvokeStructured,
			Model:           "localmodels-byok/model-a",
			ReasoningEffort: "low",
			Instructions:    "Background memory step.",
			Input:           "extract facts",
			OutputSchema:    schema,
			SessionKey:      "memory-task/1",
			Timeout:         15 * time.Second,
		}, installed); handled {
			t.Fatal("background non-streaming Pi call with SessionKey unexpectedly entered resident PiSessions pool")
		}
	})

	t.Run("warmup_length_failure_retains_stateful_session_for_turn_1_reuse", func(t *testing.T) {
		recordPath := filepath.Join(t.TempDir(), "warm-turns.jsonl")
		inv := makeInvoker(map[string]string{
			"PI_MODEL_SESSION_FAKE_MODE":   "warmup-length-then-normal",
			"PI_MODEL_SESSION_FAKE_RECORD": recordPath,
		})
		defer inv.Close()

		warmRes := inv.Invoke(t.Context(), ModelInvokeRequest{
			RuntimeType:     "pi",
			Mode:            ModelInvokeStructured,
			Model:           "localmodels-byok/model-a",
			ReasoningEffort: "none",
			Instructions:    "Short voice assistant.",
			Input:           "## Session Readiness",
			OutputSchema:    schema,
			SessionKey:      "live:warm-reuse",
			StreamDeltas:    true,
			Warmup:          true,
			Timeout:         15 * time.Second,
		})
		if warmRes.Outcome != ModelInvokeFailed ||
			warmRes.Reason != "Pi background response truncated by token limit (stop_reason=length)" ||
			!warmRes.StatefulSession ||
			warmRes.SessionInstanceID == "" {
			t.Fatalf("warmup result = %+v, want failed length with retained stateful session", warmRes)
		}

		turn1Res := inv.Invoke(t.Context(), ModelInvokeRequest{
			RuntimeType:               "pi",
			Mode:                      ModelInvokeStructured,
			Model:                     "localmodels-byok/model-a",
			ReasoningEffort:           "none",
			Instructions:              "Short voice assistant.",
			Input:                     "USER: Hi",
			OutputSchema:              schema,
			SessionKey:                "live:warm-reuse",
			ExpectedSessionInstanceID: warmRes.SessionInstanceID,
			StreamDeltas:              true,
			Warmup:                    false,
			Timeout:                   15 * time.Second,
		})
		if turn1Res.Outcome != ModelInvokeCompleted ||
			!turn1Res.StatefulSession ||
			turn1Res.SessionInstanceID != warmRes.SessionInstanceID ||
			!strings.Contains(turn1Res.Text, "turn 2:") {
			t.Fatalf("turn 1 result = %+v, want completed reusing %q", turn1Res, warmRes.SessionInstanceID)
		}

		raw, err := os.ReadFile(recordPath)
		if err != nil {
			t.Fatal(err)
		}
		lines := strings.Split(strings.TrimSpace(string(raw)), "\n")
		if len(lines) != 2 {
			t.Fatalf("expected 2 turns, got %d: %s", len(lines), raw)
		}
		var t1, t2 struct {
			PID int `json:"pid"`
		}
		if json.Unmarshal([]byte(lines[0]), &t1) != nil || json.Unmarshal([]byte(lines[1]), &t2) != nil || t1.PID != t2.PID {
			t.Fatalf("expected identical PID across retained warmup and turn 1: %s", raw)
		}
	})
}

func TestModelInvokerPiResidentSessionRealCLI(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("fixture launches the POSIX pnpm Pi shim")
	}
	pi, err := filepath.Abs("../../../node_modules/.bin/pi")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(pi); err != nil {
		t.Skip("install Computer's pinned Pi with pnpm install to run the local endpoint fixture")
	}
	root := t.TempDir()
	var reqCount atomic.Int32
	payloads := make(chan string, 4)
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
		var payload json.RawMessage
		if req.URL.Path != "/v1/chat/completions" || json.NewDecoder(req.Body).Decode(&payload) != nil {
			t.Error("unexpected Pi model request")
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		n := reqCount.Add(1)
		payloads <- string(payload)
		w.Header().Set("Content-Type", "text/event-stream")
		reply := fmt.Sprintf(`{"speech":"reply-%d","tool_calls":[]}`, n)
		if _, err := fmt.Fprintf(w, `data: {"id":"test-%d","object":"chat.completion.chunk","created":1,"model":"fixture","choices":[{"index":0,"delta":{"role":"assistant","content":%q},"finish_reason":null}]}

data: {"id":"test-%d","choices":[{"index":0,"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":%d,"completion_tokens":12,"total_tokens":%d}}

data: [DONE]

`, n, reply, n, 100*n, 100*n+12); err != nil {
			t.Error(err)
		}
	}))
	defer server.Close()

	write := func(name, content string) {
		t.Helper()
		if err := os.WriteFile(filepath.Join(root, name), []byte(content), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	write("models.json", fmt.Sprintf(`{"providers":{"localmodels-byok":{"baseUrl":%q,"api":"openai-completions","apiKey":"fixture","models":[{"id":"fixture","contextWindow":32768,"maxTokens":4096}]}}}`, server.URL+"/v1"))
	write("settings.json", `{"defaultProvider":"localmodels-byok","defaultModel":"fixture"}`)

	stableWorkDir, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	invoker := ModelInvoker{
		TempBase:      root,
		StableWorkDir: stableWorkDir,
		PiSessions:    &PiSessions{Root: filepath.Join(t.TempDir(), "pi-sessions")},
		Lookup: func(_ context.Context, runtimeType string) (ModelInvokeRuntime, bool, error) {
			return ModelInvokeRuntime{
				ExecutablePath: pi,
				Environment:    map[string]string{"HOME": root, "PI_CODING_AGENT_DIR": root, "PATH": os.Getenv("PATH")},
			}, runtimeType == "pi", nil
		},
	}
	defer invoker.Close()

	schema := json.RawMessage(`{"type":"object","properties":{"speech":{"type":"string"},"tool_calls":{"type":"array"}},"required":["speech","tool_calls"]}`)
	var deltas1, deltas2 []string

	t1Start := time.Now()
	res1 := invoker.Invoke(t.Context(), ModelInvokeRequest{
		RuntimeType:        "pi",
		Mode:               ModelInvokeStructured,
		ReasoningEffort:    "none",
		Instructions:       "Fixture live instructions.",
		Input:              "First spoken turn.",
		OutputSchema:       schema,
		PiNativeJSONSchema: true,
		SessionKey:         "voice-live:real-pi:0",
		Timeout:            15 * time.Second,
		OnDelta:            func(chunk string) { deltas1 = append(deltas1, chunk) },
	})
	t1Dur := time.Since(t1Start)
	if res1.Outcome != ModelInvokeCompleted || !res1.StatefulSession || res1.Text != `{"speech":"reply-1","tool_calls":[]}` || res1.Model != "localmodels-byok/fixture" {
		t.Fatalf("real Pi turn 1 = %+v", res1)
	}
	if strings.Join(deltas1, "") != res1.Text {
		t.Fatalf("real Pi turn 1 deltas = %q", deltas1)
	}
	p1 := decodePiCapturedRequest(t, <-payloads)
	if len(p1.Messages) != 2 || p1.ResponseFormat == nil || p1.ResponseFormat.Type != "json_schema" {
		t.Fatalf("turn 1 captured = %+v", p1)
	}

	t2Start := time.Now()
	res2 := invoker.Invoke(t.Context(), ModelInvokeRequest{
		RuntimeType:        "pi",
		Mode:               ModelInvokeStructured,
		ReasoningEffort:    "none",
		Instructions:       "Fixture live instructions.",
		Input:              "Second spoken turn.",
		OutputSchema:       schema,
		PiNativeJSONSchema: true,
		SessionKey:         "voice-live:real-pi:0",
		Timeout:            15 * time.Second,
		OnDelta:            func(chunk string) { deltas2 = append(deltas2, chunk) },
	})
	t2Dur := time.Since(t2Start)
	if res2.Outcome != ModelInvokeCompleted || !res2.StatefulSession || res2.Text != `{"speech":"reply-2","tool_calls":[]}` {
		t.Fatalf("real Pi turn 2 = %+v", res2)
	}
	if strings.Join(deltas2, "") != res2.Text {
		t.Fatalf("real Pi turn 2 deltas = %q", deltas2)
	}
	p2 := decodePiCapturedRequest(t, <-payloads)
	// Turn 2 must preserve Turn 1's conversation history in-memory (system, user1, assistant1, user2).
	if len(p2.Messages) != 4 ||
		piCapturedMessageText(t, p2.Messages[0].Content) != piCapturedMessageText(t, p1.Messages[0].Content) ||
		piCapturedMessageText(t, p2.Messages[1].Content) != "First spoken turn." ||
		piCapturedMessageText(t, p2.Messages[2].Content) != `{"speech":"reply-1","tool_calls":[]}` ||
		piCapturedMessageText(t, p2.Messages[3].Content) != "Second spoken turn." {
		t.Fatalf("turn 2 did not preserve stateful prefix history: %+v", p2.Messages)
	}
	if p2.ResponseFormat == nil || p2.ResponseFormat.Type != "json_schema" {
		t.Fatalf("turn 2 missing native json_schema response_format: %+v", p2.ResponseFormat)
	}
	t.Logf("real Pi latency: turn1(cold)=%v turn2(warm)=%v", t1Dur, t2Dur)
}
