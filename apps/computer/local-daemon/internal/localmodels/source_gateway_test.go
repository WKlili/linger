package localmodels

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"testing/synctest"
	"time"

	wire "github.com/simplexai-labs/linger/contracts-go/runnergateway"
)

func TestEnsureGatewayUpgradesLegacyBifrostByokToDirectPi(t *testing.T) {
	stateDir := t.TempDir()
	creds := ByokCredentials{
		Schema:        byokCredentialsSchema,
		Protocol:      "openai-chat",
		BaseURL:       "https://api.example.com",
		Path:          "/v1",
		Endpoint:      "/chat/completions",
		APIKey:        "sk-legacy-key",
		ModelID:       "gpt-4o",
		ContextWindow: 128000,
		KeySaved:      true,
	}
	if err := SaveByokCredentials(stateDir, creds); err != nil {
		t.Fatal(err)
	}
	// Simulate an upgraded Computer still carrying a legacy Bifrost BYOK record.
	writeModelSourceJSON(t, stateDir, map[string]any{
		"schema":        modelSourceSchema,
		"mode":          "byok",
		"runtime":       "claude",
		"runtime_model": "localmodels-byok",
		"model_label":   "gpt-4o",
		"gateway_url":   "http://127.0.0.1:18480",
		"environment": map[string]string{
			"CLAUDE_CONFIG_DIR": filepath.Join(stateDir, "byok-home", ".claude"),
		},
	})

	ms := NewModelSource(ModelSourceOptions{StateDirectory: stateDir})
	defer ms.Close()

	if !ms.ReconcileOnStartup(t.Context()) {
		t.Fatal("expected ReconcileOnStartup to migrate legacy Bifrost BYOK state")
	}
	overlay := ReadOverlay(stateDir)
	if overlay == nil {
		t.Fatal("expected model-source.json after startup reconciliation")
	}
	if overlay.Mode != "byok" || overlay.Runtime != "pi" || overlay.RuntimeModel != "localmodels-byok/gpt-4o" || overlay.GatewayURL != "" {
		t.Fatalf("unexpected migrated overlay: %+v", overlay)
	}
	if overlay.Environment["PI_CODING_AGENT_DIR"] != ManagedPiDir(stateDir) {
		t.Fatalf("PI_CODING_AGENT_DIR = %q, want %q", overlay.Environment["PI_CODING_AGENT_DIR"], ManagedPiDir(stateDir))
	}
	if overlay.NeedsCleanup {
		t.Fatalf("expected NeedsCleanup=false after migration, got %+v", overlay)
	}

	// Second call is an immediate no-op.
	if ms.ReconcileOnStartup(t.Context()) {
		t.Fatal("expected second ReconcileOnStartup to be a no-op")
	}
	if err := ms.EnsureGateway(t.Context(), "pi"); err != nil {
		t.Fatalf("EnsureGateway error: %v", err)
	}
}

func TestReconcileOnStartupScrubsLegacyLocalModeAndKeepsSavedByok(t *testing.T) {
	stateDir := t.TempDir()
	creds := ByokCredentials{
		Schema:        byokCredentialsSchema,
		Protocol:      "openai-chat",
		BaseURL:       "https://api.example.com",
		Path:          "/v1",
		Endpoint:      "/chat/completions",
		APIKey:        "sk-saved-byok",
		ModelID:       "deepseek/v4.1-flash",
		ContextWindow: 128000,
		KeySaved:      true,
	}
	if err := SaveByokCredentials(stateDir, creds); err != nil {
		t.Fatal(err)
	}
	// Legacy local-mode record carrying stale CODEX_HOME/CLAUDE_CONFIG_DIR and gateway_url.
	writeModelSourceJSON(t, stateDir, map[string]any{
		"schema":        modelSourceSchema,
		"mode":          "local",
		"runtime":       "pi",
		"runtime_model": "localmodels-lib-qwen/Qwen",
		"gateway_url":   "http://127.0.0.1:18480",
		"environment": map[string]string{
			"CODEX_HOME":          filepath.Join(stateDir, "byok-home", ".codex"),
			"CLAUDE_CONFIG_DIR":   filepath.Join(stateDir, "byok-home", ".claude"),
			"PI_CODING_AGENT_DIR": filepath.Join(stateDir, "gateway-home", ".pi", "agent"),
		},
	})

	ms := NewModelSource(ModelSourceOptions{StateDirectory: stateDir})
	defer ms.Close()

	if !ms.ReconcileOnStartup(t.Context()) {
		t.Fatal("expected ReconcileOnStartup to clean legacy local model-source.json")
	}
	overlay := ReadOverlay(stateDir)
	if overlay == nil || overlay.Mode != "local" || overlay.GatewayURL != "" || overlay.NeedsCleanup ||
		overlay.Environment["PI_CODING_AGENT_DIR"] != ManagedPiDir(stateDir) {
		t.Fatalf("unexpected cleaned local overlay: %+v", overlay)
	}
	// Saved BYOK provider is materialized inside unified models.json even while active mode is local.
	if !managedPiMatchesByok(stateDir, creds, "https://api.example.com/v1", "openai-completions") {
		t.Fatal("expected saved BYOK provider materialized in unified models.json during local startup reconcile")
	}
	if ms.ReconcileOnStartup(t.Context()) {
		t.Fatal("expected second local ReconcileOnStartup to be a no-op")
	}
}

func TestEnsureGatewayStartsInProcessProxyForCustomByokEndpointPath(t *testing.T) {
	var (
		mu       sync.Mutex
		seenPath string
		seenAuth string
	)
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		seenPath = r.URL.Path
		seenAuth = r.Header.Get("Authorization")
		mu.Unlock()
		w.Header().Set("Content-Type", "application/json")
		_, _ = io.WriteString(w, `{"choices":[{"message":{"role":"assistant","content":"OK"}}]}`)
	}))
	defer upstream.Close()

	stateDir := t.TempDir()
	creds := ByokCredentials{
		Schema:           byokCredentialsSchema,
		Protocol:         "openai-chat",
		BaseURL:          upstream.URL,
		Path:             "/custom",
		Endpoint:         "/my-chat",
		APIKey:           "sk-custom-path",
		ModelID:          "custom-model",
		ContextWindow:    65536,
		ThinkingControl:  piThinkingControlNone,
		NativeJSONSchema: piNativeJSONSchemaUnsupported,
		KeySaved:         true,
	}
	if err := SaveByokCredentials(stateDir, creds); err != nil {
		t.Fatal(err)
	}
	writeModelSourceJSON(t, stateDir, map[string]any{
		"schema":        modelSourceSchema,
		"mode":          "byok",
		"runtime":       "pi",
		"runtime_model": "localmodels-byok/custom-model",
		"model_label":   "custom-model",
		"gateway_url":   nil,
		"environment": map[string]string{
			"PI_CODING_AGENT_DIR": ManagedPiDir(stateDir),
		},
	})

	ms := NewModelSource(ModelSourceOptions{StateDirectory: stateDir, HTTPClient: upstream.Client()})
	defer ms.Close()

	if err := ms.EnsureGateway(t.Context(), "pi"); err != nil {
		t.Fatalf("EnsureGateway failed: %v", err)
	}
	overlay := ReadOverlay(stateDir)
	if overlay == nil || !strings.HasPrefix(overlay.GatewayURL, "http://127.0.0.1:") {
		t.Fatalf("expected loopback proxy gateway_url, got %+v", overlay)
	}
	if !gatewayAnswers(t.Context(), overlay.GatewayURL+"/health") {
		t.Fatalf("custom path proxy health check failed at %s", overlay.GatewayURL)
	}

	// Verify models.json points to the loopback proxy and requests rewrite to /custom/my-chat.
	raw, err := os.ReadFile(filepath.Join(ManagedPiDir(stateDir), "models.json"))
	if err != nil {
		t.Fatal(err)
	}
	var doc piModelsFile
	if err := json.Unmarshal(raw, &doc); err != nil {
		t.Fatal(err)
	}
	provider := doc.Providers[byokPiProviderID]
	if provider.BaseURL != overlay.GatewayURL+"/v1" {
		t.Fatalf("models.json baseUrl = %q, want %q", provider.BaseURL, overlay.GatewayURL+"/v1")
	}

	req, err := http.NewRequestWithContext(t.Context(), http.MethodPost, provider.BaseURL+"/chat/completions", strings.NewReader(`{"model":"custom-model"}`))
	if err != nil {
		t.Fatal(err)
	}
	req.Header.Set("Authorization", "Bearer sk-custom-path")
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("proxy status = %d, want 200", resp.StatusCode)
	}
	mu.Lock()
	gotPath, gotAuth := seenPath, seenAuth
	mu.Unlock()
	if gotPath != "/custom/my-chat" || gotAuth != "Bearer sk-custom-path" {
		t.Fatalf("upstream saw path=%q auth=%q, want /custom/my-chat and Bearer sk-custom-path", gotPath, gotAuth)
	}

	// Unknown paths are rejected by the proxy mux.
	badResp, err := http.Get(overlay.GatewayURL + "/admin/secrets")
	if err != nil {
		t.Fatal(err)
	}
	_ = badResp.Body.Close()
	if badResp.StatusCode != http.StatusNotFound {
		t.Fatalf("disallowed path status = %d, want 404", badResp.StatusCode)
	}
}

func TestGatewayModeNamesTheManagedSourceARuntimeReaches(t *testing.T) {
	stateDir := t.TempDir()
	ms := NewModelSource(ModelSourceOptions{StateDirectory: stateDir})
	if got := ms.GatewayMode("pi"); got != "" {
		t.Fatalf("mode without a saved source = %q, want empty", got)
	}
	for _, tc := range []struct {
		mode, home, runtime, want string
	}{
		{"byok", "byok-home", "pi", "byok"},
		{"local", "pi-home", "pi", "local"},
		{"local", "gateway-home", "pi", "local"},
		{"byok", "byok-home", "codex", ""},
		{"subscription", "byok-home", "pi", ""},
	} {
		t.Run(tc.mode+"/"+tc.home+"/"+tc.runtime, func(t *testing.T) {
			writeModelSourceJSON(t, stateDir, map[string]any{
				"schema":        modelSourceSchema,
				"mode":          tc.mode,
				"runtime":       "pi",
				"runtime_model": "localmodels-byok/gpt-4o",
				"gateway_url":   nil,
				"environment":   map[string]string{"PI_CODING_AGENT_DIR": filepath.Join(stateDir, tc.home, ".pi", "agent")},
			})
			if got := ms.GatewayMode(tc.runtime); got != tc.want {
				t.Fatalf("mode = %q, want %q", got, tc.want)
			}
		})
	}
}

func TestEnsureGatewayFastPathDetectsCredentialChangesAndReconcileNormalizesLegacy(t *testing.T) {
	stateDir := t.TempDir()
	creds := ByokCredentials{
		Schema: byokCredentialsSchema, Protocol: "openai-chat",
		BaseURL: "https://api.example.com", Path: "/v1", Endpoint: "/chat/completions",
		APIKey: "sk-key-v1", ModelID: "gpt-4o", ContextWindow: 128000, KeySaved: true,
	}
	if err := SaveByokCredentials(stateDir, creds); err != nil {
		t.Fatal(err)
	}
	ms := NewModelSource(ModelSourceOptions{StateDirectory: stateDir})
	if err := ms.EnsureGateway(t.Context(), "pi"); err != nil {
		t.Fatalf("initial EnsureGateway: %v", err)
	}
	// Rotate API key and context window in byok-credentials.json; fast path must rewrite models.json.
	creds.APIKey = "sk-key-v2"
	creds.ContextWindow = 256000
	if err := SaveByokCredentials(stateDir, creds); err != nil {
		t.Fatal(err)
	}
	if err := ms.EnsureGateway(t.Context(), "pi"); err != nil {
		t.Fatalf("second EnsureGateway: %v", err)
	}
	providers := readManagedPiModels(ManagedPiDir(stateDir))
	gotByok := providers[byokPiProviderID]
	if gotByok.APIKey != "sk-key-v2" || len(gotByok.Models) != 1 || gotByok.Models[0].ContextWindow != 256000 {
		t.Fatalf("models.json not updated after credential change: %+v", gotByok)
	}

	// ReconcileOnStartup normalizes legacy 3-segment localmodels-library/ runtime_model.
	writeModelSourceJSON(t, stateDir, map[string]any{
		"schema":        modelSourceSchema,
		"mode":          "local",
		"runtime":       "pi",
		"runtime_model": "localmodels-library/localmodels-lib-qwen3-4b/Qwen3-4B",
		"gateway_url":   nil,
		"environment":   map[string]string{"PI_CODING_AGENT_DIR": ManagedPiDir(stateDir)},
	})
	if changed := ms.ReconcileOnStartup(t.Context()); !changed {
		t.Fatal("expected ReconcileOnStartup to normalize legacy local runtime_model")
	}
	overlay := ReadOverlay(stateDir)
	if overlay == nil || overlay.RuntimeModel != "localmodels-lib-qwen3-4b/Qwen3-4B" {
		t.Fatalf("overlay after ReconcileOnStartup = %+v", overlay)
	}
}

func TestEnsureGatewaySkipsWriteWhenContextCanceled(t *testing.T) {
	stateDir := t.TempDir()
	creds := ByokCredentials{
		Schema: byokCredentialsSchema, Protocol: "openai-chat",
		BaseURL: "https://api.example.com", Path: "/custom/v1", Endpoint: "/chat/completions",
		APIKey: "sk-key-cancel", ModelID: "gpt-4o", ContextWindow: 128000, KeySaved: true,
	}
	if err := SaveByokCredentials(stateDir, creds); err != nil {
		t.Fatal(err)
	}
	ms := NewModelSource(ModelSourceOptions{StateDirectory: stateDir})

	canceledCtx, cancel := context.WithCancel(t.Context())
	cancel()
	if err := ms.EnsureGateway(canceledCtx, "pi"); !errors.Is(err, context.Canceled) {
		t.Fatalf("EnsureGateway(canceled) = %v, want context.Canceled", err)
	}
	if _, err := os.Stat(filepath.Join(ManagedPiDir(stateDir), "models.json")); !os.IsNotExist(err) {
		t.Fatalf("expected no models.json written after canceled EnsureGateway, stat err=%v", err)
	}
}

func TestEnsureGatewayForExplicitByokModelWorksInSubscriptionMode(t *testing.T) {
	stateDir := t.TempDir()
	creds := ByokCredentials{
		Schema: byokCredentialsSchema, Protocol: "openai-chat",
		BaseURL: "https://api.example.com", Path: "/custom/v1", Endpoint: "/custom/completions",
		APIKey: "sk-key-sub", ModelID: "gpt-5.4", ContextWindow: 128000, KeySaved: true,
	}
	if err := SaveByokCredentials(stateDir, creds); err != nil {
		t.Fatal(err)
	}
	writeModelSourceJSON(t, stateDir, map[string]any{
		"schema":        modelSourceSchema,
		"mode":          "subscription",
		"runtime":       "claude",
		"runtime_model": "claude-default",
		"gateway_url":   nil,
		"environment":   map[string]string{},
	})
	ms := NewModelSource(ModelSourceOptions{StateDirectory: stateDir})
	defer ms.Close()

	// Without an explicit BYOK model, subscription mode skips BYOK proxy/profile setup.
	if err := ms.EnsureGatewayForModel(t.Context(), "pi", ""); err != nil {
		t.Fatalf("EnsureGatewayForModel(empty): %v", err)
	}
	if providers := readManagedPiModels(ManagedPiDir(stateDir)); len(providers) != 0 {
		t.Fatalf("expected no models.json written for non-BYOK call in subscription mode, got %+v", providers)
	}

	// An explicit localmodels-byok/* call in subscription mode must start the
	// custom-path loopback proxy and materialize localmodels-byok without
	// writing settings.json's default to paid BYOK.
	if err := ms.EnsureGatewayForModel(t.Context(), "pi", "localmodels-byok/gpt-5.4"); err != nil {
		t.Fatalf("EnsureGatewayForModel(explicit BYOK): %v", err)
	}
	providers := readManagedPiModels(ManagedPiDir(stateDir))
	entry, ok := providers[byokPiProviderID]
	if !ok || !strings.HasPrefix(entry.BaseURL, "http://127.0.0.1:") {
		t.Fatalf("expected proxy-backed BYOK entry in models.json, got %+v", entry)
	}
	if settings := readManagedPiSettings(ManagedPiDir(stateDir)); settings.DefaultProvider == byokPiProviderID {
		t.Fatalf("explicit BYOK in subscription mode must not hijack settings.json default: %+v", settings)
	}
}

func TestEnsureGatewayBackfillsLegacyPrivateByokThinkingControl(t *testing.T) {
	var propsCalls atomic.Int32
	var seenAuth atomic.Value
	propsGate := make(chan struct{})
	propsEntered := make(chan struct{}, 1)
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		if r.URL.Path == "/props" {
			propsCalls.Add(1)
			seenAuth.Store(r.Header.Get("Authorization"))
			select {
			case propsEntered <- struct{}{}:
			default:
			}
			<-propsGate
			_, _ = io.WriteString(w, `{"chat_template":"{%- set eff = reasoning_effort if reasoning_effort is defined else 0.9 -%}"}`)
			return
		}
		w.WriteHeader(http.StatusNotFound)
	}))
	defer upstream.Close()

	stateDir := t.TempDir()
	creds := ByokCredentials{
		Schema:        byokCredentialsSchema,
		Protocol:      "openai-chat",
		BaseURL:       upstream.URL,
		Path:          "/v1",
		Endpoint:      "/chat/completions",
		APIKey:        "sk-llama-local",
		ModelID:       "inkling-2-mini",
		ContextWindow: 65536,
		KeySaved:      true,
	}
	if err := SaveByokCredentials(stateDir, creds); err != nil {
		t.Fatal(err)
	}
	piDir := ManagedPiDir(stateDir)
	writeModelSourceJSON(t, stateDir, map[string]any{
		"schema":        modelSourceSchema,
		"mode":          "byok",
		"runtime":       "pi",
		"runtime_model": "localmodels-byok/inkling-2-mini",
		"model_label":   "inkling-2-mini",
		"gateway_url":   nil,
		"environment":   map[string]string{"PI_CODING_AGENT_DIR": piDir},
	})
	// Write a pre-upgrade models.json lacking thinkingLevelMap.off="none".
	if _, _, err := WriteByokPiProfile(stateDir, creds, upstream.URL+"/v1", "openai-completions"); err != nil {
		t.Fatal(err)
	}

	ms := NewModelSource(ModelSourceOptions{StateDirectory: stateDir, HTTPClient: upstream.Client()})
	defer ms.Close()

	// EnsureGateway must return immediately without blocking the user turn on /props.
	started := time.Now()
	if err := ms.EnsureGateway(t.Context(), "pi"); err != nil {
		t.Fatalf("first EnsureGateway: %v", err)
	}
	if elapsed := time.Since(started); elapsed > 500*time.Millisecond {
		t.Fatalf("EnsureGateway blocked on backfill for %v, want immediate return", elapsed)
	}
	select {
	case <-propsEntered:
	case <-time.After(3 * time.Second):
		t.Fatal("background /props backfill did not start")
	}
	close(propsGate)
	ms.waitByokBackfill()

	gotAuth, _ := seenAuth.Load().(string)
	if propsCalls.Load() != 1 || gotAuth != "Bearer sk-llama-local" {
		t.Fatalf("/props calls=%d auth=%q, want 1 and Bearer sk-llama-local", propsCalls.Load(), gotAuth)
	}
	loaded, err := LoadByokCredentials(stateDir)
	if err != nil {
		t.Fatalf("LoadByokCredentials: %v", err)
	}
	if loaded.ThinkingControl != piThinkingControlReasoningEffortNone {
		t.Fatalf("saved ThinkingControl = %q, want %q", loaded.ThinkingControl, piThinkingControlReasoningEffortNone)
	}
	model := readRawPiModelJSON(t, piDir, byokPiProviderID)
	levelMap, _ := model["thinkingLevelMap"].(map[string]any)
	if got, _ := levelMap["off"].(string); got != "none" {
		t.Fatalf("rewritten models.json thinkingLevelMap.off = %#v, want \"none\"", levelMap["off"])
	}

	// Second call must take the zero-network fast path.
	if err := ms.EnsureGateway(t.Context(), "pi"); err != nil {
		t.Fatalf("second EnsureGateway: %v", err)
	}
	ms.waitByokBackfill()
	if propsCalls.Load() != 1 {
		t.Fatalf("/props calls after second EnsureGateway = %d, want 1", propsCalls.Load())
	}
}

func TestEnsureGatewayBackfillsLegacyPrivateByokNativeJSONSchema(t *testing.T) {
	var propsCalls atomic.Int32
	var schemaCalls atomic.Int32
	var seenReasoningEffort atomic.Value
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/props":
			propsCalls.Add(1)
			w.Header().Set("Content-Type", "application/json")
			_, _ = io.WriteString(w, `{"chat_template":"{%- set eff = reasoning_effort if reasoning_effort is defined else 0.9 -%}"}`)
		case "/v1/chat/completions":
			var body map[string]any
			if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
				w.WriteHeader(http.StatusBadRequest)
				return
			}
			if _, ok := body["response_format"]; ok {
				schemaCalls.Add(1)
				if eff, ok := body["reasoning_effort"]; ok {
					seenReasoningEffort.Store(eff)
				}
				w.Header().Set("Content-Type", "application/json")
				_, _ = io.WriteString(w, `{"choices":[{"message":{"role":"assistant","content":"{\"ok\":true}"}}]}`)
				return
			}
			w.Header().Set("Content-Type", "application/json")
			_, _ = io.WriteString(w, `{"choices":[{"message":{"role":"assistant","content":"OK"}}]}`)
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer upstream.Close()

	stateDir := t.TempDir()
	creds := ByokCredentials{
		Schema:        byokCredentialsSchema,
		Protocol:      "openai-chat",
		BaseURL:       upstream.URL,
		Path:          "/v1",
		Endpoint:      "/chat/completions",
		APIKey:        "sk-llama-local",
		ModelID:       "inkling-2-mini",
		ContextWindow: 65536,
		KeySaved:      true,
	}
	if err := SaveByokCredentials(stateDir, creds); err != nil {
		t.Fatal(err)
	}
	piDir := ManagedPiDir(stateDir)
	writeModelSourceJSON(t, stateDir, map[string]any{
		"schema":        modelSourceSchema,
		"mode":          "byok",
		"runtime":       "pi",
		"runtime_model": "localmodels-byok/inkling-2-mini",
		"model_label":   "inkling-2-mini",
		"gateway_url":   nil,
		"environment":   map[string]string{"PI_CODING_AGENT_DIR": piDir},
	})

	ms := NewModelSource(ModelSourceOptions{StateDirectory: stateDir, HTTPClient: upstream.Client()})
	defer ms.Close()

	if ms.SupportsByokNativeJSONSchema("localmodels-byok/inkling-2-mini", false) {
		t.Fatal("expected SupportsByokNativeJSONSchema=false before backfill")
	}

	if err := ms.EnsureGateway(t.Context(), "pi"); err != nil {
		t.Fatalf("first EnsureGateway: %v", err)
	}
	ms.waitByokBackfill()
	if propsCalls.Load() != 1 || schemaCalls.Load() != 1 {
		t.Fatalf("calls props=%d schema=%d, want 1 and 1", propsCalls.Load(), schemaCalls.Load())
	}
	if seenReasoningEffort.Load() != "low" || ms.SupportsByokReasoningBudget("") {
		t.Fatal("a buffered reply must not enable the streaming reasoning budget")
	}
	loaded, err := LoadByokCredentials(stateDir)
	if err != nil {
		t.Fatalf("LoadByokCredentials: %v", err)
	}
	if loaded.NativeJSONSchema != piNativeJSONSchemaSupportedBuffered {
		t.Fatalf("saved NativeJSONSchema = %q, want %q", loaded.NativeJSONSchema, piNativeJSONSchemaSupportedBuffered)
	}
	if !ms.SupportsByokNativeJSONSchema("localmodels-byok/inkling-2-mini", false) {
		t.Fatal("expected SupportsByokNativeJSONSchema(streaming=false)=true for buffered BYOK model")
	}
	if ms.SupportsByokNativeJSONSchema("localmodels-byok/inkling-2-mini", true) {
		t.Fatal("expected SupportsByokNativeJSONSchema(streaming=true)=false for buffered BYOK model")
	}
	if !ms.SupportsByokNativeJSONSchema("", false) {
		t.Fatal("expected SupportsByokNativeJSONSchema(empty, streaming=false)=true for active buffered BYOK model")
	}
	if ms.SupportsByokNativeJSONSchema("localmodels-byok/other-model", false) {
		t.Fatal("expected SupportsByokNativeJSONSchema=false for mismatched BYOK model")
	}
	if ms.SupportsByokNativeJSONSchema("localmodels-lib-foo/bar", false) {
		t.Fatal("expected SupportsByokNativeJSONSchema=false for non-BYOK model")
	}

	// Second call takes the zero-network fast path.
	if err := ms.EnsureGateway(t.Context(), "pi"); err != nil {
		t.Fatalf("second EnsureGateway: %v", err)
	}
	ms.waitByokBackfill()
	if propsCalls.Load() != 1 || schemaCalls.Load() != 1 {
		t.Fatalf("calls after second EnsureGateway props=%d schema=%d, want 1 and 1", propsCalls.Load(), schemaCalls.Load())
	}

	// Legacy "supported" value saved before streaming classification upgrades once in background.
	loaded.NativeJSONSchema = piNativeJSONSchemaLegacySupported
	if err := SaveByokCredentials(stateDir, *loaded); err != nil {
		t.Fatal(err)
	}
	ms2 := NewModelSource(ModelSourceOptions{StateDirectory: stateDir, HTTPClient: upstream.Client()})
	defer ms2.Close()
	if err := ms2.EnsureGateway(t.Context(), "pi"); err != nil {
		t.Fatalf("upgrade EnsureGateway: %v", err)
	}
	ms2.waitByokBackfill()
	upgraded, err := LoadByokCredentials(stateDir)
	if err != nil {
		t.Fatalf("LoadByokCredentials upgraded: %v", err)
	}
	if upgraded.NativeJSONSchema != piNativeJSONSchemaSupportedBuffered ||
		upgraded.NativeJSONSchemaProbeVersion != byokNativeJSONSchemaProbeVersion ||
		schemaCalls.Load() != 2 {
		t.Fatalf("upgraded NativeJSONSchema=%q probeVersion=%d schemaCalls=%d, want %q, %d, and 2",
			upgraded.NativeJSONSchema, upgraded.NativeJSONSchemaProbeVersion, schemaCalls.Load(),
			piNativeJSONSchemaSupportedBuffered, byokNativeJSONSchemaProbeVersion)
	}

	// Once saved at the current probe version, supported_buffered does not re-probe.
	ms3 := NewModelSource(ModelSourceOptions{StateDirectory: stateDir, HTTPClient: upstream.Client()})
	defer ms3.Close()
	if err := ms3.EnsureGateway(t.Context(), "pi"); err != nil {
		t.Fatalf("versioned EnsureGateway: %v", err)
	}
	ms3.waitByokBackfill()
	if schemaCalls.Load() != 2 {
		t.Fatalf("schemaCalls after versioned supported_buffered=%d, want 2", schemaCalls.Load())
	}

	// A stale supported_buffered saved without probe version re-probes once and records the version.
	upgraded.NativeJSONSchemaProbeVersion = 0
	if err := SaveByokCredentials(stateDir, *upgraded); err != nil {
		t.Fatal(err)
	}
	ms4 := NewModelSource(ModelSourceOptions{StateDirectory: stateDir, HTTPClient: upstream.Client()})
	defer ms4.Close()
	if err := ms4.EnsureGateway(t.Context(), "pi"); err != nil {
		t.Fatalf("stale buffered EnsureGateway: %v", err)
	}
	ms4.waitByokBackfill()
	reprobed, err := LoadByokCredentials(stateDir)
	if err != nil {
		t.Fatalf("LoadByokCredentials reprobed: %v", err)
	}
	if reprobed.NativeJSONSchemaProbeVersion != byokNativeJSONSchemaProbeVersion || schemaCalls.Load() != 3 {
		t.Fatalf("reprobed probeVersion=%d schemaCalls=%d, want %d and 3",
			reprobed.NativeJSONSchemaProbeVersion, schemaCalls.Load(), byokNativeJSONSchemaProbeVersion)
	}
}

func TestByokBackfillSingleflightTransientRetryAndPublicGuard(t *testing.T) {
	t.Run("concurrent_callers_share_singleflight_and_wait", func(t *testing.T) {
		var propsCalls atomic.Int32
		var schemaCalls atomic.Int32
		propsGate := make(chan struct{})
		propsEntered := make(chan struct{}, 1)
		schemaGate := make(chan struct{})
		schemaEntered := make(chan struct{}, 1)

		upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			switch r.URL.Path {
			case "/props":
				propsCalls.Add(1)
				select {
				case propsEntered <- struct{}{}:
				default:
				}
				<-propsGate
				w.Header().Set("Content-Type", "application/json")
				_, _ = io.WriteString(w, `{"chat_template":"reasoning_effort"}`)
			case "/v1/chat/completions":
				schemaCalls.Add(1)
				select {
				case schemaEntered <- struct{}{}:
				default:
				}
				<-schemaGate
				w.Header().Set("Content-Type", "text/event-stream")
				_, _ = io.WriteString(w, "data: {\"choices\":[{\"delta\":{\"content\":\"{\\\"ok\\\":\"}}]}\n\ndata: {\"choices\":[{\"delta\":{\"content\":\"true}\"}}]}\n\ndata: [DONE]\n\n")
			default:
				w.WriteHeader(http.StatusNotFound)
			}
		}))
		defer upstream.Close()

		stateDir := t.TempDir()
		creds := ByokCredentials{
			Schema:        byokCredentialsSchema,
			Protocol:      "openai-chat",
			BaseURL:       upstream.URL,
			Path:          "/v1",
			Endpoint:      "/chat/completions",
			APIKey:        "sk-singleflight",
			ModelID:       "model-a",
			ContextWindow: 65536,
			KeySaved:      true,
		}
		if err := SaveByokCredentials(stateDir, creds); err != nil {
			t.Fatal(err)
		}
		ms := NewModelSource(ModelSourceOptions{StateDirectory: stateDir, HTTPClient: upstream.Client()})
		defer ms.Close()

		var wg sync.WaitGroup
		for range 4 {
			wg.Add(1)
			go func() {
				defer wg.Done()
				ms.backfillByokThinkingControl(t.Context(), creds)
			}()
		}
		select {
		case <-propsEntered:
		case <-time.After(3 * time.Second):
			close(propsGate)
			t.Fatal("timed out waiting for /props probe")
		}
		time.Sleep(25 * time.Millisecond)
		close(propsGate)
		wg.Wait()

		if propsCalls.Load() != 1 {
			t.Fatalf("concurrent thinking backfill made %d /props calls, want 1", propsCalls.Load())
		}
		loaded, err := LoadByokCredentials(stateDir)
		if err != nil || loaded.ThinkingControl != piThinkingControlReasoningEffortNone {
			t.Fatalf("loaded ThinkingControl = %+v (err=%v), want %q", loaded, err, piThinkingControlReasoningEffortNone)
		}

		for range 4 {
			wg.Add(1)
			go func() {
				defer wg.Done()
				ms.backfillByokNativeJSONSchema(t.Context(), *loaded)
			}()
		}
		select {
		case <-schemaEntered:
		case <-time.After(3 * time.Second):
			close(schemaGate)
			t.Fatal("timed out waiting for schema probe")
		}
		time.Sleep(25 * time.Millisecond)
		close(schemaGate)
		wg.Wait()

		if schemaCalls.Load() != 1 {
			t.Fatalf("concurrent schema backfill made %d calls, want 1", schemaCalls.Load())
		}
		loaded, err = LoadByokCredentials(stateDir)
		if err != nil || loaded.NativeJSONSchema != piNativeJSONSchemaSupportedStreaming {
			t.Fatalf("loaded NativeJSONSchema = %+v (err=%v), want %q", loaded, err, piNativeJSONSchemaSupportedStreaming)
		}
	})

	t.Run("transient_empty_result_does_not_permanently_cache_probed_key", func(t *testing.T) {
		var propsAttempt atomic.Int32
		var schemaAttempt atomic.Int32
		upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			switch r.URL.Path {
			case "/props":
				if propsAttempt.Add(1) == 1 {
					w.WriteHeader(http.StatusServiceUnavailable)
					return
				}
				w.Header().Set("Content-Type", "application/json")
				_, _ = io.WriteString(w, `{"chat_template":"reasoning_effort"}`)
			case "/v1/chat/completions":
				if schemaAttempt.Add(1) == 1 {
					w.WriteHeader(http.StatusServiceUnavailable)
					return
				}
				w.Header().Set("Content-Type", "text/event-stream")
				_, _ = io.WriteString(w, "data: {\"choices\":[{\"delta\":{\"content\":\"{\\\"ok\\\":true}\"}}]}\n\ndata: [DONE]\n\n")
			default:
				w.WriteHeader(http.StatusNotFound)
			}
		}))
		defer upstream.Close()

		stateDir := t.TempDir()
		creds := ByokCredentials{
			Schema:        byokCredentialsSchema,
			Protocol:      "openai-chat",
			BaseURL:       upstream.URL,
			Path:          "/v1",
			Endpoint:      "/chat/completions",
			APIKey:        "sk-retry",
			ModelID:       "model-retry",
			ContextWindow: 65536,
			KeySaved:      true,
		}
		if err := SaveByokCredentials(stateDir, creds); err != nil {
			t.Fatal(err)
		}
		ms := NewModelSource(ModelSourceOptions{StateDirectory: stateDir, HTTPClient: upstream.Client()})
		defer ms.Close()

		// Attempt 1 sees transient HTTP 503 (empty outcome); must NOT poison probedKey.
		if updated, transientFailure := ms.backfillByokThinkingControl(t.Context(), creds); updated || !transientFailure {
			t.Fatalf("transient 503 /props = (updated=%v, transient=%v), want (false, true)", updated, transientFailure)
		}
		if !ms.needsByokThinkingBackfill(creds) {
			t.Fatal("transient /props failure permanently cached probedKey")
		}
		if updated, transientFailure := ms.backfillByokNativeJSONSchema(t.Context(), creds); updated || !transientFailure {
			t.Fatalf("transient 503 schema = (updated=%v, transient=%v), want (false, true)", updated, transientFailure)
		}
		if !ms.needsByokNativeJSONSchemaBackfill(creds) {
			t.Fatal("transient schema failure permanently cached probedKey")
		}

		// Attempt 2 retries and persists definitive results.
		if updated, transientFailure := ms.backfillByokThinkingControl(t.Context(), creds); !updated || transientFailure {
			t.Fatalf("retry /props = (updated=%v, transient=%v), want (true, false)", updated, transientFailure)
		}
		if updated, transientFailure := ms.backfillByokNativeJSONSchema(t.Context(), creds); !updated || transientFailure {
			t.Fatalf("retry schema = (updated=%v, transient=%v), want (true, false)", updated, transientFailure)
		}
		loaded, err := LoadByokCredentials(stateDir)
		if err != nil || loaded.ThinkingControl != piThinkingControlReasoningEffortNone ||
			loaded.NativeJSONSchema != piNativeJSONSchemaSupportedStreaming {
			t.Fatalf("retried credentials = %+v (err=%v)", loaded, err)
		}
	})

	t.Run("exponential_backoff_cooldown_prevents_per_turn_reprobing", func(t *testing.T) {
		var propsCalls atomic.Int32
		var schemaCalls atomic.Int32
		var failProbes atomic.Bool
		failProbes.Store(true)
		upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			switch r.URL.Path {
			case "/props":
				propsCalls.Add(1)
				if failProbes.Load() {
					w.WriteHeader(http.StatusServiceUnavailable)
					return
				}
				w.Header().Set("Content-Type", "application/json")
				_, _ = io.WriteString(w, `{"chat_template":"reasoning_effort"}`)
			case "/v1/chat/completions":
				schemaCalls.Add(1)
				if failProbes.Load() {
					w.WriteHeader(http.StatusServiceUnavailable)
					return
				}
				w.Header().Set("Content-Type", "text/event-stream")
				_, _ = io.WriteString(w, "data: {\"choices\":[{\"delta\":{\"content\":\"{\\\"ok\\\":true}\"}}]}\n\ndata: [DONE]\n\n")
			default:
				w.WriteHeader(http.StatusNotFound)
			}
		}))
		defer upstream.Close()

		stateDir := t.TempDir()
		creds := ByokCredentials{
			Schema:        byokCredentialsSchema,
			Protocol:      "openai-chat",
			BaseURL:       upstream.URL,
			Path:          "/v1",
			Endpoint:      "/chat/completions",
			APIKey:        "sk-backoff",
			ModelID:       "model-backoff",
			ContextWindow: 65536,
			KeySaved:      true,
		}
		if err := SaveByokCredentials(stateDir, creds); err != nil {
			t.Fatal(err)
		}
		var clockMu sync.Mutex
		now := time.Date(2026, 12, 9, 0, 0, 0, 0, time.UTC)
		advance := func(d time.Duration) {
			clockMu.Lock()
			now = now.Add(d)
			clockMu.Unlock()
		}
		ms := NewModelSource(ModelSourceOptions{StateDirectory: stateDir, HTTPClient: upstream.Client()})
		ms.now = func() time.Time {
			clockMu.Lock()
			defer clockMu.Unlock()
			return now
		}
		defer ms.Close()

		// Failure 1 triggers one probe and arms the initial 30s cooldown.
		if err := ms.EnsureGatewayForModel(t.Context(), "pi", byokPiProviderID+"/model-backoff"); err != nil {
			t.Fatal(err)
		}
		ms.waitByokBackfill()
		if propsCalls.Load() != 1 || schemaCalls.Load() != 1 {
			t.Fatalf("after first failure: props=%d schema=%d, want 1/1", propsCalls.Load(), schemaCalls.Load())
		}

		// Subsequent turns within the 30s cooldown must NOT re-probe.
		advance(29 * time.Second)
		for range 3 {
			if err := ms.EnsureGatewayForModel(t.Context(), "pi", byokPiProviderID+"/model-backoff"); err != nil {
				t.Fatal(err)
			}
		}
		ms.waitByokBackfill()
		if propsCalls.Load() != 1 || schemaCalls.Load() != 1 {
			t.Fatalf("during first cooldown: props=%d schema=%d, want 1/1", propsCalls.Load(), schemaCalls.Load())
		}

		// After 30s elapses, failure 2 probes once and doubles cooldown to 60s.
		advance(2 * time.Second)
		if err := ms.EnsureGatewayForModel(t.Context(), "pi", byokPiProviderID+"/model-backoff"); err != nil {
			t.Fatal(err)
		}
		ms.waitByokBackfill()
		if propsCalls.Load() != 2 || schemaCalls.Load() != 2 {
			t.Fatalf("after second failure: props=%d schema=%d, want 2/2", propsCalls.Load(), schemaCalls.Load())
		}

		// Within the doubled 60s cooldown, turns still skip re-probing.
		advance(59 * time.Second)
		if err := ms.EnsureGatewayForModel(t.Context(), "pi", byokPiProviderID+"/model-backoff"); err != nil {
			t.Fatal(err)
		}
		ms.waitByokBackfill()
		if propsCalls.Load() != 2 || schemaCalls.Load() != 2 {
			t.Fatalf("during second cooldown: props=%d schema=%d, want 2/2", propsCalls.Load(), schemaCalls.Load())
		}

		// Once cooldown expires and endpoint recovers, backfill succeeds and persists.
		failProbes.Store(false)
		advance(2 * time.Second)
		if err := ms.EnsureGatewayForModel(t.Context(), "pi", byokPiProviderID+"/model-backoff"); err != nil {
			t.Fatal(err)
		}
		ms.waitByokBackfill()
		if propsCalls.Load() != 3 || schemaCalls.Load() != 3 {
			t.Fatalf("after recovery: props=%d schema=%d, want 3/3", propsCalls.Load(), schemaCalls.Load())
		}
		loaded, err := LoadByokCredentials(stateDir)
		if err != nil || loaded.ThinkingControl != piThinkingControlReasoningEffortNone ||
			loaded.NativeJSONSchema != piNativeJSONSchemaSupportedStreaming {
			t.Fatalf("recovered credentials = %+v (err=%v)", loaded, err)
		}
	})

	t.Run("backfill_profile_sync_serializes_with_settingsSyncMu", func(t *testing.T) {
		stateDir := t.TempDir()
		creds := ByokCredentials{
			Schema:          byokCredentialsSchema,
			Protocol:        "openai-chat",
			BaseURL:         "http://127.0.0.1:18100",
			Path:            "/v1",
			Endpoint:        "/chat/completions",
			APIKey:          "sk-sync",
			ModelID:         "model-sync",
			ContextWindow:   65536,
			ThinkingControl: piThinkingControlReasoningEffortNone,
			KeySaved:        true,
		}
		if err := SaveByokCredentials(stateDir, creds); err != nil {
			t.Fatal(err)
		}
		if err := WriteModelSourceState(stateDir, storedModelSourceFile{
			Schema:       modelSourceSchema,
			Mode:         "byok",
			Runtime:      "pi",
			RuntimeModel: byokPiProviderID + "/model-sync",
			Environment:  map[string]string{"PI_CODING_AGENT_DIR": ManagedPiDir(stateDir)},
		}); err != nil {
			t.Fatal(err)
		}
		ms := NewModelSource(ModelSourceOptions{StateDirectory: stateDir})
		defer ms.Close()

		// Hold settingsSyncMu read lock (simulating Library.Refresh) and confirm
		// syncByokProfileAfterBackfill waits for exclusive settingsSyncMu write lock.
		ms.settingsSyncMu.RLock()
		done := make(chan struct{})
		go func() {
			ms.syncByokProfileAfterBackfill(creds, 0)
			close(done)
		}()
		select {
		case <-done:
			ms.settingsSyncMu.RUnlock()
			t.Fatal("syncByokProfileAfterBackfill wrote settings.json without waiting for settingsSyncMu")
		case <-time.After(40 * time.Millisecond):
		}
		ms.settingsSyncMu.RUnlock()
		select {
		case <-done:
		case <-time.After(3 * time.Second):
			t.Fatal("syncByokProfileAfterBackfill did not complete after releasing settingsSyncMu")
		}
	})

	t.Run("public_endpoint_never_receives_props_or_backfill_requests", func(t *testing.T) {
		var outgoing atomic.Int32
		client := &http.Client{
			Transport: roundTripFunc(func(r *http.Request) (*http.Response, error) {
				outgoing.Add(1)
				return nil, errors.New("unexpected network call to " + r.URL.String())
			}),
		}
		stateDir := t.TempDir()
		creds := ByokCredentials{
			Schema:        byokCredentialsSchema,
			Protocol:      "openai-chat",
			BaseURL:       "https://api.example.com",
			Path:          "/v1",
			Endpoint:      "/chat/completions",
			APIKey:        "sk-public-secret",
			ModelID:       "gpt-4o",
			ContextWindow: 128000,
			KeySaved:      true,
		}
		if err := SaveByokCredentials(stateDir, creds); err != nil {
			t.Fatal(err)
		}
		ms := NewModelSource(ModelSourceOptions{StateDirectory: stateDir, HTTPClient: client})
		defer ms.Close()

		if updated, failed := ms.backfillByokThinkingControl(t.Context(), creds); updated || failed {
			t.Fatalf("public thinking backfill = (updated=%v, failed=%v), want (false, false)", updated, failed)
		}
		if updated, failed := ms.backfillByokNativeJSONSchema(t.Context(), creds); updated || failed {
			t.Fatalf("public schema backfill = (updated=%v, failed=%v), want (false, false)", updated, failed)
		}
		if outgoing.Load() != 0 {
			t.Fatalf("public endpoint sent %d HTTP requests during backfill, want 0", outgoing.Load())
		}
	})

	t.Run("stale_backfill_failure_from_old_key_does_not_cooldown_new_key", func(t *testing.T) {
		oldProbeEntered := make(chan struct{})
		oldProbeRelease := make(chan struct{})
		var oldProbeOnce sync.Once
		var newKeyHealthy atomic.Bool
		var newKeyPropsCalls atomic.Int32
		var newKeySchemaCalls atomic.Int32

		upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			auth := r.Header.Get("Authorization")
			switch r.URL.Path {
			case "/props":
				if auth == "Bearer sk-old-bad" {
					oldProbeOnce.Do(func() { close(oldProbeEntered) })
					<-oldProbeRelease
					w.WriteHeader(http.StatusServiceUnavailable)
					return
				}
				newKeyPropsCalls.Add(1)
				if !newKeyHealthy.Load() {
					w.WriteHeader(http.StatusServiceUnavailable)
					return
				}
				w.Header().Set("Content-Type", "application/json")
				_, _ = io.WriteString(w, `{"chat_template":"reasoning_effort"}`)
			case "/v1/models":
				w.Header().Set("Content-Type", "application/json")
				_, _ = io.WriteString(w, `{"data":[{"id":"model-gen","context_length":65536}]}`)
			case "/v1/chat/completions":
				var body map[string]any
				_ = json.NewDecoder(r.Body).Decode(&body)
				_, hasSchema := body["response_format"]
				if auth == "Bearer sk-old-bad" {
					w.WriteHeader(http.StatusServiceUnavailable)
					return
				}
				if hasSchema {
					newKeySchemaCalls.Add(1)
					if !newKeyHealthy.Load() {
						w.WriteHeader(http.StatusServiceUnavailable)
						return
					}
					w.Header().Set("Content-Type", "text/event-stream")
					_, _ = io.WriteString(w, "data: {\"choices\":[{\"delta\":{\"content\":\"{\\\"ok\\\":true}\"}}]}\n\ndata: [DONE]\n\n")
					return
				}
				w.Header().Set("Content-Type", "application/json")
				_, _ = io.WriteString(w, `{"choices":[{"message":{"role":"assistant","content":"OK"}}]}`)
			default:
				w.WriteHeader(http.StatusNotFound)
			}
		}))
		defer upstream.Close()

		stateDir := t.TempDir()
		oldCreds := ByokCredentials{
			Schema:        byokCredentialsSchema,
			Protocol:      "openai-chat",
			BaseURL:       upstream.URL,
			Path:          "/v1",
			Endpoint:      "/chat/completions",
			APIKey:        "sk-old-bad",
			ModelID:       "model-gen",
			ContextWindow: 65536,
			KeySaved:      true,
		}
		if err := SaveByokCredentials(stateDir, oldCreds); err != nil {
			t.Fatal(err)
		}
		now := time.Date(2026, 12, 9, 0, 0, 0, 0, time.UTC)
		ms := NewModelSource(ModelSourceOptions{StateDirectory: stateDir, HTTPClient: upstream.Client()})
		ms.now = func() time.Time { return now }
		defer ms.Close()

		// Launch async backfill for old bad key and pause it inside /props.
		if err := ms.EnsureGatewayForModel(t.Context(), "pi", byokPiProviderID+"/model-gen"); err != nil {
			t.Fatal(err)
		}
		select {
		case <-oldProbeEntered:
		case <-time.After(3 * time.Second):
			close(oldProbeRelease)
			t.Fatal("timed out waiting for old-key backfill probe")
		}

		// Save a new valid key via Apply while old-key backfill is still in flight.
		// Keep capability probes transiently 503 during Apply so the new key still
		// needs backfill right after Apply.
		if _, err := ms.Apply(t.Context(), ModelSourceApply{
			Mode:    "byok",
			Runtime: "pi",
			Byok: &wire.ByokConfigInput{
				BaseURL:  upstream.URL,
				Path:     "/v1",
				Endpoint: "/chat/completions",
				Protocol: "openai-chat",
				APIKey:   "sk-new-valid",
				ModelID:  "model-gen",
			},
		}); err != nil {
			close(oldProbeRelease)
			t.Fatalf("Apply with new key failed: %v", err)
		}

		// Release the stale old-key backfill so it completes with transientFailure=true.
		close(oldProbeRelease)
		ms.waitByokBackfill()

		// Stale failure from old generation must NOT record cooldown for the new generation.
		ms.mu.Lock()
		cooldownLen := len(ms.byokBackfillCooldown)
		ms.mu.Unlock()
		if cooldownLen != 0 {
			t.Fatalf("stale old-key failure recorded %d cooldown entries for newly applied key", cooldownLen)
		}

		// With zero clock advance, the next turn under the new valid key must
		// backfill immediately and persist its capabilities.
		newKeyHealthy.Store(true)
		propsBefore := newKeyPropsCalls.Load()
		schemaBefore := newKeySchemaCalls.Load()
		if err := ms.EnsureGatewayForModel(t.Context(), "pi", byokPiProviderID+"/model-gen"); err != nil {
			t.Fatal(err)
		}
		ms.waitByokBackfill()
		if newKeyPropsCalls.Load() != propsBefore+1 || newKeySchemaCalls.Load() != schemaBefore+1 {
			t.Fatalf("expected immediate new-key backfill without cooldown: props %d->%d schema %d->%d",
				propsBefore, newKeyPropsCalls.Load(), schemaBefore, newKeySchemaCalls.Load())
		}
		loaded, err := LoadByokCredentials(stateDir)
		if err != nil || loaded == nil ||
			loaded.APIKey != "sk-new-valid" ||
			loaded.ThinkingControl != piThinkingControlReasoningEffortNone ||
			loaded.NativeJSONSchema != piNativeJSONSchemaSupportedStreaming {
			t.Fatalf("loaded new-key credentials = %+v (err=%v)", loaded, err)
		}

		// Calling scheduleByokBackfill with a pre-Apply generation must abort immediately
		// without running another probe or arming cooldown on the newer generation.
		propsBeforeStale := newKeyPropsCalls.Load()
		schemaBeforeStale := newKeySchemaCalls.Load()
		ms.mu.Lock()
		staleGen := ms.byokGeneration - 1
		ms.mu.Unlock()
		ms.scheduleByokBackfill(oldCreds, staleGen)
		ms.waitByokBackfill()
		if newKeyPropsCalls.Load() != propsBeforeStale || newKeySchemaCalls.Load() != schemaBeforeStale {
			t.Fatalf("stale expectedGen triggered probes: props %d->%d schema %d->%d",
				propsBeforeStale, newKeyPropsCalls.Load(), schemaBeforeStale, newKeySchemaCalls.Load())
		}
	})
}

func TestEnsureGatewayBackfillsByokReasoningBudget(t *testing.T) {
	for _, tc := range []struct {
		name       string
		status     int
		wantBudget bool
		wantCalls  int32
		wantRetry  bool
	}{
		{"accepted", http.StatusOK, true, 1, false},
		{"rejected", http.StatusBadRequest, false, 2, false},
		{"timeout", 0, false, 2, true},
		{"request timeout", http.StatusRequestTimeout, false, 2, true},
		{"gateway timeout", http.StatusGatewayTimeout, false, 2, true},
		{"rate limited", http.StatusTooManyRequests, false, 1, true},
		{"unavailable", http.StatusServiceUnavailable, false, 1, true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			var calls atomic.Int32
			client := &http.Client{Transport: roundTripFunc(func(r *http.Request) (*http.Response, error) {
				var body map[string]any
				if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
					return nil, err
				}
				budget, present := body["reasoning_budget_tokens"]
				if calls.Add(1) == 1 {
					if budget != float64(StreamingReasoningBudgetTokens) || body["reasoning_effort"] != "low" {
						t.Error("missing live reasoning budget on streaming upgrade")
					}
					if tc.status == 0 {
						return nil, context.DeadlineExceeded
					}
					if tc.status != http.StatusOK {
						return &http.Response{StatusCode: tc.status, Body: http.NoBody}, nil
					}
				} else if present || body["reasoning_effort"] != "none" {
					t.Error("strict endpoint must receive the original schema probe on fallback")
				}
				return &http.Response{
					StatusCode: http.StatusOK,
					Header:     http.Header{"Content-Type": {"text/event-stream"}},
					Body:       io.NopCloser(strings.NewReader(`data: {"choices":[{"delta":{"content":"{\"ok\":true}"}}]}`)),
				}, nil
			})}
			dir := t.TempDir()
			creds := ByokCredentials{
				Protocol: "openai-chat", BaseURL: "http://localhost", Path: "/v1",
				Endpoint: "/chat/completions", ModelID: "demo",
				ThinkingControl:              piThinkingControlReasoningEffortNone,
				NativeJSONSchema:             piNativeJSONSchemaSupportedStreaming,
				NativeJSONSchemaProbeVersion: byokStreamingSchemaProbeVersion,
			}
			if err := SaveByokCredentials(dir, creds); err != nil {
				t.Fatal(err)
			}
			ms := NewModelSource(ModelSourceOptions{StateDirectory: dir, HTTPClient: client})
			defer ms.Close()
			model := byokPiProviderID + "/demo"
			if ms.SupportsByokReasoningBudget(model) {
				t.Fatal("existing streaming capability alone must not authorize the new field")
			}
			for range 2 {
				if err := ms.EnsureGatewayForModel(t.Context(), "pi", model); err != nil {
					t.Fatal(err)
				}
				ms.waitByokBackfill()
			}
			if !ms.SupportsByokNativeJSONSchema(model, true) || ms.SupportsByokReasoningBudget(model) != tc.wantBudget ||
				ms.SupportsByokReasoningBudget(byokPiProviderID+"/other") || calls.Load() != tc.wantCalls {
				t.Fatalf("streaming=%v budget=%v calls=%d", ms.SupportsByokNativeJSONSchema(model, true), ms.SupportsByokReasoningBudget(model), calls.Load())
			}
			loaded, err := LoadByokCredentials(dir)
			if err != nil || loaded == nil || needsByokNativeJSONSchemaReprobe(*loaded) != tc.wantRetry {
				t.Fatalf("only a transient failure should leave the probe pending: %v", err)
			}
		})
	}
}

func TestByokBudgetProbeIndependentFallbackDeadline(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		var requests []string
		var acceptBudget bool
		client := &http.Client{Transport: roundTripFunc(func(r *http.Request) (*http.Response, error) {
			body := `{"data":[]}`
			switch r.URL.Path {
			case "/props":
				body = `{"chat_template":"reasoning_effort"}`
			case "/v1/chat/completions":
				var req map[string]any
				if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
					return nil, err
				}
				if req["response_format"] == nil {
					body = `{"choices":[]}`
					break
				}
				deadline, ok := r.Context().Deadline()
				if !ok || time.Until(deadline) != byokNativeSchemaProbeTimeout {
					t.Errorf("schema probe %v has %v left", req["reasoning_effort"], time.Until(deadline))
				}
				effort, _ := req["reasoning_effort"].(string)
				requests = append(requests, effort)
				if req["reasoning_budget_tokens"] != nil && !acceptBudget {
					if req["model"] == "strict" {
						time.Sleep(byokNativeSchemaProbeTimeout - time.Second)
						return &http.Response{StatusCode: http.StatusBadRequest, Body: http.NoBody}, nil
					}
					<-r.Context().Done()
					return nil, r.Context().Err()
				}
				time.Sleep(byokNativeSchemaProbeTimeout - time.Second)
				if err := r.Context().Err(); err != nil {
					return nil, err
				}
				body = `data: {"choices":[{"delta":{"content":"{\"ok\":true}"}}]}`
			}
			return &http.Response{StatusCode: http.StatusOK, Body: io.NopCloser(strings.NewReader(body))}, nil
		})}
		dir := t.TempDir()
		ms := NewModelSource(ModelSourceOptions{StateDirectory: dir, HTTPClient: client})
		defer ms.Close()
		check := func(model string, version int, budget bool) {
			t.Helper()
			saved, err := LoadByokCredentials(dir)
			if err != nil || saved == nil || saved.ModelID != model ||
				saved.NativeJSONSchema != piNativeJSONSchemaSupportedStreaming ||
				saved.NativeJSONSchemaProbeVersion != version || saved.ReasoningBudgetSupported != budget {
				t.Fatalf("%s: expected streaming schema version %d with budget=%v (err=%v)", model, version, budget, err)
			}
			want := "low,none"
			if budget {
				want = "low"
			}
			if got := strings.Join(requests, ","); got != want {
				t.Fatalf("schema requests = %q, want %q", got, want)
			}
			requests = nil
		}
		for _, model := range []string{"fresh", "strict", "switched"} {
			input := wire.ByokConfigInput{
				BaseURL: "http://localhost", Path: "/v1", Endpoint: "/chat/completions",
				Protocol: "openai-chat", ModelID: model,
			}
			if _, err := ms.Apply(t.Context(), ModelSourceApply{Mode: "byok", Runtime: "pi", Byok: &input}); err != nil {
				t.Fatal(err)
			}
			if model == "strict" {
				check(model, byokNativeJSONSchemaProbeVersion, false)
				continue
			}
			check(model, byokStreamingSchemaProbeVersion, false)
		}
		backfill := func() {
			t.Helper()
			if err := ms.EnsureGatewayForModel(t.Context(), "pi", byokPiProviderID+"/switched"); err != nil {
				t.Fatal(err)
			}
			ms.waitByokBackfill()
		}
		time.Sleep(byokBackfillInitialBackoff)
		backfill()
		check("switched", byokStreamingSchemaProbeVersion, false)
		acceptBudget = true
		backfill()
		if len(requests) != 0 {
			t.Fatal("a successful fallback must not bypass the budget retry cooldown")
		}
		time.Sleep(byokBackfillInitialBackoff)
		backfill()
		check("switched", byokNativeJSONSchemaProbeVersion, true)
	})
}

func TestByokBudgetProbeStopsOnParentCancellation(t *testing.T) {
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	calls := 0
	client := &http.Client{Transport: roundTripFunc(func(r *http.Request) (*http.Response, error) {
		calls++
		cancel()
		return nil, context.DeadlineExceeded
	})}
	probeByokNativeJSONSchema(ctx, client, ByokEndpoint{
		BaseURL: "http://localhost", Protocol: "openai-chat", ModelID: "demo", Private: true,
	}, piThinkingControlReasoningEffortNone)
	if calls != 1 {
		t.Fatalf("schema calls = %d, want no fallback after cancellation", calls)
	}
}

func TestApplyByokReasoningBudgetTimeoutPreservesOnlyMatchingStream(t *testing.T) {
	dir := t.TempDir()
	creds := ByokCredentials{
		Protocol: "openai-chat", BaseURL: "http://localhost", Path: "/v1",
		Endpoint: "/chat/completions", ModelID: "demo",
		ThinkingControl:  piThinkingControlReasoningEffortNone,
		NativeJSONSchema: piNativeJSONSchemaSupportedStreaming,
	}
	if err := SaveByokCredentials(dir, creds); err != nil {
		t.Fatal(err)
	}
	client := &http.Client{Transport: roundTripFunc(func(r *http.Request) (*http.Response, error) {
		body := `{"data":[]}`
		switch r.URL.Path {
		case "/props":
			body = `{"chat_template":"reasoning_effort"}`
		case "/v1/chat/completions":
			var req map[string]any
			if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
				return nil, err
			}
			if req["response_format"] != nil {
				return &http.Response{StatusCode: http.StatusRequestTimeout, Body: http.NoBody}, nil
			}
			if req["reasoning_budget_tokens"] != nil {
				t.Error("ordinary connection check sent a reasoning budget")
			}
			body = `{"choices":[]}`
		}
		return &http.Response{StatusCode: http.StatusOK, Body: io.NopCloser(strings.NewReader(body))}, nil
	})}
	ms := NewModelSource(ModelSourceOptions{StateDirectory: dir, HTTPClient: client})
	defer ms.Close()
	for _, model := range []string{"demo", "other"} {
		input := wire.ByokConfigInput{
			BaseURL: creds.BaseURL, Path: creds.Path, Endpoint: creds.Endpoint,
			Protocol: creds.Protocol, ModelID: model,
		}
		if _, err := ms.Apply(t.Context(), ModelSourceApply{Mode: "byok", Runtime: "pi", Byok: &input}); err != nil {
			t.Fatal(err)
		}
		if ms.SupportsByokNativeJSONSchema("", true) != (model == "demo") || ms.SupportsByokReasoningBudget("") {
			t.Fatalf("unexpected capabilities after timeout for %s", model)
		}
	}
}
