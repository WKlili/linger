package localmodels

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"testing"
	"time"

	wire "github.com/simplexai-labs/linger/contracts-go/runnergateway"
)

func fakeSpeechEnv() map[string]string {
	return map[string]string{"LOCALMODELS_FAKE_TOOL": "1"}
}

func TestLocalmodelsVersionAtLeast(t *testing.T) {
	cases := []struct {
		actual  string
		minimum string
		want    bool
		wantOK  bool
	}{
		{"0.1.0.dev38", firstLocalmodelsSpeechVersion, false, true},
		{"0.1.0.dev59", firstLocalmodelsSpeechVersion, false, true},
		{"0.1.0.dev60", firstLocalmodelsSpeechVersion, false, true},
		{"0.1.0.dev61", firstLocalmodelsSpeechVersion, true, true},
		{"0.1.0.dev62", firstLocalmodelsSpeechVersion, true, true},
		{"0.1.0.dev100", firstLocalmodelsSpeechVersion, true, true},
		{"0.1.0a1.dev1", firstLocalmodelsSpeechVersion, true, true},
		{"0.1.0a1", firstLocalmodelsSpeechVersion, true, true},
		{"0.1.0b1", firstLocalmodelsSpeechVersion, true, true},
		{"0.1.0rc1", firstLocalmodelsSpeechVersion, true, true},
		{"0.1.0", firstLocalmodelsSpeechVersion, true, true},
		{"0.1.0.post1", firstLocalmodelsSpeechVersion, true, true},
		{"0.2.0.dev1", firstLocalmodelsSpeechVersion, true, true},
		{"0.9.0", firstLocalmodelsSpeechVersion, true, true},
		{"1.0.0", firstLocalmodelsSpeechVersion, true, true},
		{"0.0.9", firstLocalmodelsSpeechVersion, false, true},
		{"0.1.0.dev61+local1", firstLocalmodelsSpeechVersion, true, true},
		{"v0.1.0.dev60", firstLocalmodelsSpeechVersion, false, true},
		{"not-a-version", firstLocalmodelsSpeechVersion, false, false},
		{"", firstLocalmodelsSpeechVersion, false, false},
	}
	for _, tc := range cases {
		got, ok := localmodelsVersionAtLeast(tc.actual, tc.minimum)
		if ok != tc.wantOK || got != tc.want {
			t.Errorf("localmodelsVersionAtLeast(%q, %q) = (%v, %v), want (%v, %v)",
				tc.actual, tc.minimum, got, ok, tc.want, tc.wantOK)
		}
	}
}

func TestSpeechLibraryGracefulUnsupportedByVersion(t *testing.T) {
	fake := newFakeTool(t)
	// Older kit (0.1.0.dev60) fails `speech` with arbitrary opaque stderr (not
	// Python argparse prose), while `library status --json` structurally reports
	// tool_version 0.1.0.dev60.
	oldStatus := status()
	oldStatus["tool_version"] = "0.1.0.dev60"
	fake.write("status.json", oldStatus)
	if err := os.WriteFile(filepath.Join(fake.state, "speech-exit"), []byte("2\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(fake.state, "speech-stderr"), []byte("opaque parser failure\n"), 0o600); err != nil {
		t.Fatal(err)
	}

	var published []wire.LocalSpeechSnapshot
	lib := NewSpeech(SpeechOptions{
		Tool:         &fake.tool,
		Environment:  fakeSpeechEnv(),
		JobDirectory: filepath.Join(t.TempDir(), "jobs"),
		Publish:      func(s wire.LocalSpeechSnapshot) { published = append(published, s) },
	})
	defer lib.Close()

	snap := lib.Refresh(context.Background())
	if snap.Available {
		t.Fatalf("expected unavailable snapshot, got %+v", snap)
	}
	if snap.Reason == nil || snap.Reason.Code != CodeSpeechUnsupported {
		t.Fatalf("expected SPEECH_UNSUPPORTED, got %+v", snap.Reason)
	}
	if !strings.Contains(snap.Reason.Detail, "0.1.0.dev60") {
		t.Fatalf("expected version detail, got %q", snap.Reason.Detail)
	}
	if len(published) != 1 {
		t.Fatalf("expected 1 published snapshot, got %d", len(published))
	}

	// Subsequent actions and transcriptions immediately return SPEECH_UNSUPPORTED
	// from the cached structural probe.
	refusal, answered := lib.Act(context.Background(), SpeechAction{Name: SpeechActionUnload}, time.Now().Add(5*time.Second))
	if !answered || refusal == nil || refusal.Code != CodeSpeechUnsupported {
		t.Fatalf("expected SPEECH_UNSUPPORTED refusal on Act, got answered=%v refusal=%+v", answered, refusal)
	}

	_, err := lib.Transcribe(context.Background(), SpeechTranscribeRequest{
		AudioWavBase64: base64.StdEncoding.EncodeToString([]byte("RIFF\x24\x00\x00\x00WAVEfmt ")),
	})
	var transcribeErr *SpeechTranscribeError
	if !errors.As(err, &transcribeErr) || transcribeErr.Code != CodeSpeechUnsupported {
		t.Fatalf("expected SPEECH_UNSUPPORTED transcribe error, got %v", err)
	}
}

func TestSpeechLibraryNewerKitFailureReportsToolFailed(t *testing.T) {
	fake := newFakeTool(t)
	// Newer kit (0.1.0.dev61) reports speech support structurally, so a crash
	// during `speech status` must surface TOOL_FAILED rather than SPEECH_UNSUPPORTED.
	newStatus := status()
	newStatus["tool_version"] = "0.1.0.dev61"
	fake.write("status.json", newStatus)
	if err := os.WriteFile(filepath.Join(fake.state, "speech-exit"), []byte("1\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(fake.state, "speech-stderr"), []byte("invalid choice: 'speech'\n"), 0o600); err != nil {
		t.Fatal(err)
	}

	lib := NewSpeech(SpeechOptions{
		Tool:         &fake.tool,
		Environment:  fakeSpeechEnv(),
		JobDirectory: filepath.Join(t.TempDir(), "jobs"),
	})
	defer lib.Close()

	snap := lib.Refresh(context.Background())
	if snap.Available || snap.Reason == nil || snap.Reason.Code != CodeToolFailed {
		t.Fatalf("expected TOOL_FAILED for 0.1.0.dev61 failure, got %+v", snap.Reason)
	}

	refusal, answered := lib.Act(context.Background(), SpeechAction{Name: SpeechActionUnload}, time.Now().Add(5*time.Second))
	if !answered || refusal == nil || refusal.Code != CodeToolFailed {
		t.Fatalf("expected TOOL_FAILED refusal on Act, got answered=%v refusal=%+v", answered, refusal)
	}
}

func TestSpeechLibraryStatusActionsAndTranscribe(t *testing.T) {
	keyFile := filepath.Join(t.TempDir(), "speech.key")
	if err := os.WriteFile(keyFile, []byte("secret-loopback-token\n"), 0o600); err != nil {
		t.Fatal(err)
	}

	var mu sync.Mutex
	var lastAuth, lastModel, lastLang, lastUseGPU, lastKeep string
	var lastAudioLen int
	sidecar := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/health":
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"status":"ok","state":"standby","active_model":null,"effective_device":null}`))
		case "/v1/audio/transcriptions":
			if err := r.ParseMultipartForm(4 << 20); err != nil {
				http.Error(w, err.Error(), http.StatusBadRequest)
				return
			}
			file, _, err := r.FormFile("file")
			if err != nil {
				http.Error(w, "missing file", http.StatusBadRequest)
				return
			}
			data, _ := io.ReadAll(file)
			_ = file.Close()
			mu.Lock()
			lastAuth = r.Header.Get("Authorization")
			lastModel = r.FormValue("model")
			lastLang = r.FormValue("language")
			lastUseGPU = r.FormValue("use_gpu")
			lastKeep = r.FormValue("keep_loaded_seconds")
			lastAudioLen = len(data)
			mu.Unlock()
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{
				"text": "Hello local voice.",
				"language": "en",
				"duration": 1.5,
				"model": "sensevoice-small",
				"requested_device": "gpu",
				"effective_device": "cpu",
				"fallback_reason": "cpu_optimal_for_int8",
				"segments": [{"start": 0.0, "end": 1.5, "text": "Hello local voice."}]
			}`))
		default:
			http.NotFound(w, r)
		}
	}))
	defer sidecar.Close()

	fake := newFakeTool(t)
	fake.write("speech-status.json", map[string]any{
		"schema":       "localmodels.speech-status/v1",
		"tool_version": "0.1.0.dev61",
		"observed_at":  "2026-11-26T13:20:00Z",
		"config": map[string]any{
			"model_id":            "sensevoice-small",
			"use_gpu":             true,
			"keep_loaded_seconds": 900,
			"language":            "auto",
		},
		"runtime": map[string]any{
			"running":                true,
			"state":                  "standby",
			"base_url":               sidecar.URL,
			"key_file":               keyFile,
			"active_model":           nil,
			"engine":                 nil,
			"requested_device":       "gpu",
			"effective_device":       nil,
			"fallback_reason":        nil,
			"fallback_detail":        nil,
			"vram_used_bytes":        0,
			"ram_used_bytes":         0,
			"keep_loaded_seconds":    900,
			"idle_remaining_seconds": nil,
			"active_sessions":        0,
		},
		"models": []any{map[string]any{
			"id":                  "sensevoice-small",
			"name":                "SenseVoice Small (INT8)",
			"engine":              "sherpa-onnx",
			"languages":           []string{"zh", "en", "ja", "ko", "yue"},
			"language_count":      5,
			"quality_rating":      "fast-cjk",
			"license":             "FunASR-MODEL-LICENSE-1.1",
			"license_url":         "https://huggingface.co/FunAudioLLM/SenseVoiceSmall/blob/main/MODEL_LICENSE",
			"commercial_notice":   "Custom license",
			"disk_size_bytes":     240123904,
			"vram_estimate_bytes": 0,
			"ram_estimate_bytes":  629145600,
			"gpu_supported":       false,
			"state":               "idle",
			"active":              false,
			"download":            nil,
			"error":               nil,
		}},
	})
	fake.write("speech-start.json", map[string]any{
		"schema": "localmodels.speech-runtime/v1",
		"runtime": map[string]any{
			"running":  true,
			"state":    "standby",
			"base_url": sidecar.URL,
			"key_file": keyFile,
		},
	})

	var pubMu sync.Mutex
	var published []wire.LocalSpeechSnapshot
	lib := NewSpeech(SpeechOptions{
		Tool:         &fake.tool,
		Environment:  fakeSpeechEnv(),
		JobDirectory: filepath.Join(t.TempDir(), "jobs"),
		Publish: func(s wire.LocalSpeechSnapshot) {
			pubMu.Lock()
			published = append(published, s)
			pubMu.Unlock()
		},
	})
	defer lib.Close()

	snap := lib.Refresh(context.Background())
	if !snap.Available || len(snap.Models) != 1 || snap.Models[0].ID != "sensevoice-small" {
		t.Fatalf("unexpected speech status snapshot: %+v", snap)
	}
	rawWire, _ := json.Marshal(snap)
	if len(rawWire) == 0 || strings.Contains(string(rawWire), "key_file") || strings.Contains(string(rawWire), "base_url") {
		t.Fatalf("wire snapshot must never leak key_file or base_url: %s", string(rawWire))
	}

	// Refused download returns structured refusal.
	refusal, answered := lib.Act(context.Background(), SpeechAction{Name: SpeechActionDownload, Model: "bad-model"}, time.Now().Add(5*time.Second))
	if !answered || refusal == nil || refusal.Code != "MODEL_UNKNOWN" {
		t.Fatalf("expected MODEL_UNKNOWN refusal, got answered=%v refusal=%+v", answered, refusal)
	}
	if refusal.Detail != "unknown" {
		t.Fatalf("expected refusal detail from the event message, got %q", refusal.Detail)
	}

	// A JSON verb's pretty-printed error document is still a structured refusal.
	refusal, answered = lib.Act(context.Background(), SpeechAction{Name: SpeechActionRemove, Model: "bad-model"}, time.Now().Add(5*time.Second))
	if !answered || refusal == nil || refusal.Code != "MODEL_UNKNOWN" || refusal.Detail != "unknown speech model" {
		t.Fatalf("expected MODEL_UNKNOWN refusal from indented JSON, got answered=%v refusal=%+v", answered, refusal)
	}

	// Accepted download returns nil refusal.
	refusal, answered = lib.Act(context.Background(), SpeechAction{Name: SpeechActionDownload, Model: "sensevoice-small"}, time.Now().Add(5*time.Second))
	if !answered || refusal != nil {
		t.Fatalf("expected accepted download, got answered=%v refusal=%+v", answered, refusal)
	}

	// Synchronous configure returns nil refusal.
	useGPU := true
	keep := int64(300)
	refusal, answered = lib.Act(context.Background(), SpeechAction{
		Name: SpeechActionConfigure, UseGPU: &useGPU, KeepLoadedSeconds: &keep, Language: "zh",
	}, time.Now().Add(5*time.Second))
	if !answered || refusal != nil {
		t.Fatalf("expected accepted configure, got answered=%v refusal=%+v", answered, refusal)
	}

	// Transcribe sends multipart WAV with Bearer auth and parses structured response.
	wav := []byte("RIFF\x24\x00\x00\x00WAVEfmt ")
	res, err := lib.Transcribe(context.Background(), SpeechTranscribeRequest{
		ModelID:           "sensevoice-small",
		Language:          "en",
		UseGPU:            &useGPU,
		KeepLoadedSeconds: &keep,
		AudioWavBase64:    base64.StdEncoding.EncodeToString(wav),
	})
	if err != nil {
		t.Fatalf("Transcribe failed: %v", err)
	}
	if res.Text != "Hello local voice." || res.EffectiveDevice != "cpu" || res.FallbackReason != "cpu_optimal_for_int8" || len(res.Segments) != 1 {
		t.Fatalf("unexpected transcribe result: %+v", res)
	}
	mu.Lock()
	defer mu.Unlock()
	if lastAuth != "Bearer secret-loopback-token" || lastModel != "sensevoice-small" || lastLang != "en" || lastUseGPU != "true" || lastKeep != "300" || lastAudioLen != len(wav) {
		t.Fatalf("unexpected sidecar request: auth=%q model=%q lang=%q gpu=%q keep=%q bytes=%d", lastAuth, lastModel, lastLang, lastUseGPU, lastKeep, lastAudioLen)
	}
}

func TestParseSpeechRefusalMatchesKitErrorEvents(t *testing.T) {
	cases := []struct {
		name   string
		stdout string
		code   string
		detail string
	}{
		{
			name:   "compact JSONL error after progress",
			stdout: `{"schema":"localmodels.speech-event/v1","event":"progress","model":"m","step":"download","done_bytes":1,"total_bytes":2}` + "\n" + `{"schema":"localmodels.speech-event/v1","event":"error","ok":false,"code":"DISK_INSUFFICIENT","message":"need 1 GiB","model":"m"}` + "\n",
			code:   "DISK_INSUFFICIENT",
			detail: "need 1 GiB",
		},
		{
			name:   "indented JSON error",
			stdout: "{\n \"schema\": \"localmodels.speech-event/v1\",\n \"event\": \"error\",\n \"ok\": false,\n \"code\": \"INVALID_STATE\",\n \"message\": \"not downloading\"\n}\n",
			code:   "INVALID_STATE",
			detail: "not downloading",
		},
		{
			name:   "kit-only code falls back to UNKNOWN_ERROR",
			stdout: `{"schema":"localmodels.speech-event/v1","event":"error","ok":false,"code":"RUNTIME_ERROR","message":"boom"}`,
			code:   "UNKNOWN_ERROR",
			detail: "boom",
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			refusal := parseSpeechRefusal(tc.stdout, "")
			if refusal == nil || refusal.Code != tc.code || refusal.Detail != tc.detail {
				t.Fatalf("got %+v, want code %s detail %q", refusal, tc.code, tc.detail)
			}
		})
	}
	for _, stdout := range []string{
		`{"schema":"localmodels.speech-event/v1","event":"result","ok":true}`,
		`{"schema":"localmodels.speech-runtime/v1","ok":true,"runtime":{}}`,
		"not json",
	} {
		if refusal := parseSpeechRefusal(stdout, ""); refusal != nil {
			t.Fatalf("expected no refusal for %q, got %+v", stdout, refusal)
		}
	}
}

func TestMapSpeechStatusAcceptsObjectAndStringFallbackDetail(t *testing.T) {
	rawObj := `{
		"schema": "localmodels.speech-status/v1",
		"tool_version": "0.1.0.dev62",
		"observed_at": "2026-11-28T10:00:00Z",
		"runtime": {
			"running": true,
			"state": "loaded",
			"requested_device": "gpu",
			"effective_device": "cpu",
			"fallback_reason": "gpu_init_failed",
			"fallback_detail": {"previous_device": "cuda", "error": "CUDA init failed"},
			"keep_loaded_seconds": 900
		},
		"models": []
	}`
	snap, _, _, err := mapSpeechStatus(rawObj, time.Now())
	if err != nil {
		t.Fatalf("mapSpeechStatus with object fallback_detail failed: %v", err)
	}
	if snap.Runtime == nil || snap.Runtime.FallbackReason != "gpu_init_failed" ||
		snap.Runtime.FallbackDetail != `{"previous_device":"cuda","error":"CUDA init failed"}` {
		t.Fatalf("unexpected runtime: %+v", snap.Runtime)
	}

	rawStr := strings.Replace(rawObj, `{"previous_device": "cuda", "error": "CUDA init failed"}`, `"plain reason"`, 1)
	snap, _, _, err = mapSpeechStatus(rawStr, time.Now())
	if err != nil {
		t.Fatalf("mapSpeechStatus with string fallback_detail failed: %v", err)
	}
	if snap.Runtime == nil || snap.Runtime.FallbackDetail != "plain reason" {
		t.Fatalf("unexpected string fallback_detail: %+v", snap.Runtime)
	}
}

func TestSpeechLibraryLoopbackClientDisablesProxyAndReconcilesAdoptedDownload(t *testing.T) {
	fake := newFakeTool(t)
	downloadingDoc := map[string]any{
		"schema":       "localmodels.speech-status/v1",
		"tool_version": "0.1.0.dev62",
		"observed_at":  "2026-11-28T10:00:00Z",
		"models": []any{map[string]any{
			"id":                  "sensevoice-small",
			"name":                "SenseVoice Small (INT8)",
			"engine":              "sherpa-onnx",
			"languages":           []string{"en"},
			"language_count":      1,
			"quality_rating":      "fast-cjk",
			"license":             "MIT",
			"license_url":         "https://example.com/license",
			"disk_size_bytes":     100,
			"vram_estimate_bytes": 0,
			"ram_estimate_bytes":  100,
			"gpu_supported":       false,
			"state":               "downloading",
			"active":              false,
		}},
	}
	fake.write("speech-status.json", downloadingDoc)

	var pubMu sync.Mutex
	var published []wire.LocalSpeechSnapshot
	lib := NewSpeech(SpeechOptions{
		Tool:             &fake.tool,
		Environment:      fakeSpeechEnv(),
		JobDirectory:     filepath.Join(t.TempDir(), "jobs"),
		ProgressInterval: 40 * time.Millisecond,
		Publish: func(s wire.LocalSpeechSnapshot) {
			pubMu.Lock()
			published = append(published, s)
			pubMu.Unlock()
		},
	})
	defer lib.Close()

	tr, ok := lib.httpClient.Transport.(*http.Transport)
	if !ok || tr.Proxy != nil {
		t.Fatalf("expected loopback speech HTTP client transport with Proxy == nil, got %T (%+v)", lib.httpClient.Transport, tr)
	}

	snap := lib.Refresh(context.Background())
	if !snap.Available || len(snap.Models) != 1 || snap.Models[0].State != "downloading" {
		t.Fatalf("unexpected initial snapshot: %+v", snap)
	}

	// Transition the on-disk fixture to idle; reconcile should observe and publish it automatically.
	downloadingDoc["models"].([]any)[0].(map[string]any)["state"] = "idle"
	fake.write("speech-status.json", downloadingDoc)

	waitFor(t, "reconciled idle speech snapshot", func() bool {
		pubMu.Lock()
		defer pubMu.Unlock()
		return len(published) >= 2 && len(published[len(published)-1].Models) == 1 &&
			published[len(published)-1].Models[0].State == "idle"
	})

	// A caller-cancelled Refresh must not overwrite the last healthy snapshot with TOOL_FAILED.
	pubMu.Lock()
	publishedBeforeCancel := len(published)
	pubMu.Unlock()
	cancelledCtx, cancel := context.WithCancel(context.Background())
	cancel()
	kept := lib.Refresh(cancelledCtx)
	if !kept.Available || len(kept.Models) != 1 || kept.Models[0].State != "idle" {
		t.Fatalf("cancelled Refresh should preserve cached healthy snapshot, got %+v", kept)
	}
	pubMu.Lock()
	publishedAfterCancel := len(published)
	pubMu.Unlock()
	if publishedAfterCancel != publishedBeforeCancel {
		t.Fatalf("cancelled Refresh must not publish TOOL_FAILED: before=%d after=%d", publishedBeforeCancel, publishedAfterCancel)
	}
}

func TestSpeechLibraryWindowsORTPreload(t *testing.T) {
	if runtime.GOOS != "windows" {
		t.Skip("Windows-specific onnxruntime preload")
	}
	fake := newFakeTool(t)
	sitePackages := filepath.Join(fake.tool.BaseDirectory, "frontends", "speech-sv", "Lib", "site-packages")
	if err := os.MkdirAll(sitePackages, 0o700); err != nil {
		t.Fatal(err)
	}
	lib := NewSpeech(SpeechOptions{
		Tool:         &fake.tool,
		Environment:  fakeSpeechEnv(),
		JobDirectory: filepath.Join(t.TempDir(), "jobs"),
	})
	defer lib.Close()

	cmd := exec.Command(fake.tool.Python)
	cmd.Env = []string{"PYTHONPATH=" + fake.tool.ModuleDirectory}
	lib.prepareSpeechCommand(cmd)

	siteCustomize := filepath.Join(fake.tool.StateDirectory, "speech-preload", "sitecustomize.py")
	if _, err := os.Stat(siteCustomize); err != nil {
		t.Fatalf("expected sitecustomize.py at %s: %v", siteCustomize, err)
	}
	pthFile := filepath.Join(sitePackages, "_linger_sherpa_ort_preload.pth")
	if _, err := os.Stat(pthFile); err != nil {
		t.Fatalf("expected venv preload .pth at %s: %v", pthFile, err)
	}
	expectedPrefix := "PYTHONPATH=" + filepath.Join(fake.tool.StateDirectory, "speech-preload") + string(os.PathListSeparator)
	if len(cmd.Env) != 1 || !strings.HasPrefix(cmd.Env[0], expectedPrefix) {
		t.Fatalf("expected PYTHONPATH to prepend preload dir, got %v", cmd.Env)
	}
}

func TestSpeechActAnswersBeforeDeadlineWhenRefreshMuContended(t *testing.T) {
	fake := newFakeTool(t)
	fake.write("speech-status.json", map[string]any{
		"schema":       "localmodels.speech-status/v1",
		"tool_version": "0.1.0",
		"observed_at":  "2026-12-01T00:00:00Z",
		"models": []any{
			map[string]any{
				"id":     "sensevoice-small-int8",
				"name":   "SenseVoice Small",
				"engine": "sensevoice",
				"state":  "idle",
			},
		},
	})
	var pubMu sync.Mutex
	var published []wire.LocalSpeechSnapshot
	lib := NewSpeech(SpeechOptions{
		Tool:         &fake.tool,
		Environment:  fakeSpeechEnv(),
		JobDirectory: filepath.Join(t.TempDir(), "jobs"),
		Publish: func(s wire.LocalSpeechSnapshot) {
			pubMu.Lock()
			published = append(published, s)
			pubMu.Unlock()
		},
	})
	defer lib.Close()

	// Hold refreshMu across Act's deadline to simulate a slow background Refresh.
	lib.refreshMu.Lock()
	deadline := time.Now().Add(2300 * time.Millisecond)
	refusal, answered := lib.Act(context.Background(), SpeechAction{Name: SpeechActionUnload}, deadline)
	returnedAt := time.Now()
	if refusal != nil || !answered {
		lib.refreshMu.Unlock()
		t.Fatalf("Act with contended refreshMu = (%+v, %v), want (nil, true)", refusal, answered)
	}
	if !returnedAt.Before(deadline) {
		lib.refreshMu.Unlock()
		t.Fatalf("Act answered at %v after deadline %v despite refreshMu contention", returnedAt, deadline)
	}

	// Releasing refreshMu lets the async post-action Refresh finish and publish.
	lib.refreshMu.Unlock()
	waitFor(t, "post-action speech snapshot after refreshMu release", func() bool {
		pubMu.Lock()
		defer pubMu.Unlock()
		return len(published) >= 1 && published[len(published)-1].Available
	})
}

func TestSpeechStreamingDownloadAndLoadTailJSONLWithZeroMidFlightStatusPolls(t *testing.T) {
	statusDoc := func(modelState, runtimeState, activeModel string) map[string]any {
		var activePtr any
		if activeModel != "" {
			activePtr = activeModel
		}
		return map[string]any{
			"schema":       speechStatusSchema,
			"tool_version": "0.1.0.dev103",
			"observed_at":  "2026-12-02T12:00:00Z",
			"runtime": map[string]any{
				"running":             runtimeState != "stopped",
				"state":               runtimeState,
				"active_model":        activePtr,
				"requested_device":    "gpu",
				"vram_used_bytes":     0,
				"ram_used_bytes":      0,
				"keep_loaded_seconds": 900,
				"active_sessions":     0,
			},
			"models": []any{map[string]any{
				"id":                  "sensevoice-small",
				"name":                "SenseVoice Small (INT8)",
				"engine":              "sherpa-onnx",
				"languages":           []string{"zh", "en"},
				"language_count":      2,
				"quality_rating":      "fast-cjk",
				"license":             "MIT",
				"license_url":         "https://example.test/license",
				"disk_size_bytes":     1000,
				"vram_estimate_bytes": 0,
				"ram_estimate_bytes":  1000,
				"gpu_supported":       false,
				"state":               modelState,
				"active":              activeModel == "sensevoice-small",
			}},
		}
	}

	countStatusCalls := func(state string) int {
		raw, _ := os.ReadFile(filepath.Join(state, "calls.log"))
		count := 0
		for _, line := range strings.Split(string(raw), "\n") {
			if strings.HasPrefix(line, "speech status ") {
				count++
			}
		}
		return count
	}

	t.Run("download tails JSONL progress with zero mid-flight status polls", func(t *testing.T) {
		fake := newFakeTool(t)
		fake.write("speech-status.json", statusDoc("absent", "stopped", ""))

		afterBytes, err := json.Marshal(statusDoc("idle", "stopped", ""))
		if err != nil {
			t.Fatal(err)
		}
		gate1 := filepath.Join(fake.state, "dl-gate-1")
		gate2 := filepath.Join(fake.state, "dl-gate-2")
		if err := os.WriteFile(gate1, []byte("hold"), 0o600); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(gate2, []byte("hold"), 0o600); err != nil {
			t.Fatal(err)
		}
		defer func() {
			_ = os.Remove(gate1)
			_ = os.Remove(gate2)
		}()

		fake.write("speech-download-script.json", fakeScript{
			Lines: []fakeLine{
				{Line: json.RawMessage(`{"schema":"localmodels.speech-event/v1","event":"progress","model":"sensevoice-small","step":"download","done_bytes":250,"total_bytes":1000,"bytes_per_second":500,"source":"huggingface","connections":4}`)},
				{WaitFile: "dl-gate-1", Line: json.RawMessage(`{"schema":"localmodels.speech-event/v1","event":"progress","model":"sensevoice-small","step":"download","done_bytes":750,"total_bytes":1000,"bytes_per_second":600,"source":"huggingface","connections":4}`)},
				{Line: json.RawMessage(`{"schema":"localmodels.speech-event/v1","event":"progress","model":"sensevoice-small","step":"verify","done_bytes":1000,"total_bytes":1000,"bytes_per_second":0,"source":"huggingface","connections":0}`)},
				{WaitFile: "dl-gate-2", Line: json.RawMessage(`{"schema":"localmodels.speech-event/v1","event":"result","ok":true,"model":{"id":"sensevoice-small","state":"idle"}}`)},
			},
			StatusAfter: afterBytes,
			Exit:        0,
		})

		var pubMu sync.Mutex
		var published []wire.LocalSpeechSnapshot
		lib := NewSpeech(SpeechOptions{
			Tool:             &fake.tool,
			Environment:      fakeSpeechEnv(),
			JobDirectory:     filepath.Join(t.TempDir(), "jobs"),
			ProgressInterval: 40 * time.Millisecond,
			Publish: func(s wire.LocalSpeechSnapshot) {
				pubMu.Lock()
				published = append(published, s)
				pubMu.Unlock()
			},
		})
		defer lib.Close()

		initial := lib.Refresh(context.Background())
		if !initial.Available || len(initial.Models) != 1 || initial.Models[0].State != "absent" {
			t.Fatalf("unexpected initial snapshot: %+v", initial)
		}
		statusBefore := countStatusCalls(fake.state)

		refusal, answered := lib.Act(context.Background(), SpeechAction{Name: SpeechActionDownload, Model: "sensevoice-small"}, time.Now().Add(5*time.Second))
		if !answered || refusal != nil {
			t.Fatalf("download Act = (%+v, %v), want (nil, true)", refusal, answered)
		}

		// Wait for first progress snapshot from JSONL.
		waitFor(t, "first speech JSONL download progress", func() bool {
			pubMu.Lock()
			defer pubMu.Unlock()
			for _, s := range published {
				if len(s.Models) == 1 && s.Models[0].State == "downloading" && s.Models[0].Download != nil && s.Models[0].Download.DoneBytes == 250 {
					return true
				}
			}
			return false
		})

		// Hold across several ProgressIntervals to prove no status polling ticker fires.
		time.Sleep(180 * time.Millisecond)
		if got := countStatusCalls(fake.state) - statusBefore; got != 0 {
			t.Fatalf("mid-flight speech status polls during download = %d, want 0", got)
		}

		// Advance to mid-download + verify step, still held before exit.
		_ = os.Remove(gate1)
		waitFor(t, "verify step progress from speech JSONL", func() bool {
			pubMu.Lock()
			defer pubMu.Unlock()
			for _, s := range published {
				if len(s.Models) == 1 && s.Models[0].State == "downloading" && s.Models[0].Download != nil && s.Models[0].Download.Step == "verify" && s.Models[0].Download.DoneBytes == 1000 {
					return true
				}
			}
			return false
		})
		time.Sleep(120 * time.Millisecond)
		if got := countStatusCalls(fake.state) - statusBefore; got != 0 {
			t.Fatalf("mid-flight speech status polls during verify = %d, want 0", got)
		}

		// Release exit gate; exactly one final status reconciliation must run.
		_ = os.Remove(gate2)
		waitFor(t, "final reconciled idle speech snapshot", func() bool {
			pubMu.Lock()
			defer pubMu.Unlock()
			last := published[len(published)-1]
			return len(last.Models) == 1 && last.Models[0].State == "idle"
		})
		if got := countStatusCalls(fake.state) - statusBefore; got != 1 {
			t.Fatalf("final speech status polls after download exit = %d, want 1", got)
		}
	})

	t.Run("load tails JSONL progress with zero mid-flight status polls", func(t *testing.T) {
		fake := newFakeTool(t)
		fake.write("speech-status.json", statusDoc("idle", "standby", ""))

		afterBytes, err := json.Marshal(statusDoc("loaded", "loaded", "sensevoice-small"))
		if err != nil {
			t.Fatal(err)
		}
		gate := filepath.Join(fake.state, "load-gate")
		if err := os.WriteFile(gate, []byte("hold"), 0o600); err != nil {
			t.Fatal(err)
		}
		defer func() { _ = os.Remove(gate) }()

		fake.write("speech-load-script.json", fakeScript{
			Lines: []fakeLine{
				{Line: json.RawMessage(`{"schema":"localmodels.speech-event/v1","event":"progress","model":"sensevoice-small","step":"prepare","done_steps":1,"total_steps":4}`)},
				{WaitFile: "load-gate", Line: json.RawMessage(`{"schema":"localmodels.speech-event/v1","event":"result","ok":true,"model":{"id":"sensevoice-small","state":"loaded"}}`)},
			},
			StatusAfter: afterBytes,
			Exit:        0,
		})

		var pubMu sync.Mutex
		var published []wire.LocalSpeechSnapshot
		lib := NewSpeech(SpeechOptions{
			Tool:             &fake.tool,
			Environment:      fakeSpeechEnv(),
			JobDirectory:     filepath.Join(t.TempDir(), "jobs"),
			ProgressInterval: 40 * time.Millisecond,
			Publish: func(s wire.LocalSpeechSnapshot) {
				pubMu.Lock()
				published = append(published, s)
				pubMu.Unlock()
			},
		})
		defer lib.Close()

		lib.Refresh(context.Background())
		statusBefore := countStatusCalls(fake.state)

		refusal, answered := lib.Act(context.Background(), SpeechAction{Name: SpeechActionLoad, Model: "sensevoice-small"}, time.Now().Add(5*time.Second))
		if !answered || refusal != nil {
			t.Fatalf("load Act = (%+v, %v), want (nil, true)", refusal, answered)
		}

		waitFor(t, "loading state from speech JSONL", func() bool {
			pubMu.Lock()
			defer pubMu.Unlock()
			for _, s := range published {
				if len(s.Models) == 1 && s.Models[0].State == "loading" && s.Runtime != nil && s.Runtime.State == "loading" && s.Runtime.ActiveModel == "sensevoice-small" {
					return true
				}
			}
			return false
		})

		time.Sleep(180 * time.Millisecond)
		if got := countStatusCalls(fake.state) - statusBefore; got != 0 {
			t.Fatalf("mid-flight speech status polls during load = %d, want 0", got)
		}

		_ = os.Remove(gate)
		waitFor(t, "final reconciled loaded speech snapshot", func() bool {
			pubMu.Lock()
			defer pubMu.Unlock()
			last := published[len(published)-1]
			return len(last.Models) == 1 && last.Models[0].State == "loaded"
		})
		if got := countStatusCalls(fake.state) - statusBefore; got != 1 {
			t.Fatalf("final speech status polls after load exit = %d, want 1", got)
		}
	})

	t.Run("throttled download progress coalesces rapid updates and closes cleanly with pending timer", func(t *testing.T) {
		fake := newFakeTool(t)
		fake.write("speech-status.json", statusDoc("absent", "stopped", ""))

		afterBytes, err := json.Marshal(statusDoc("idle", "stopped", ""))
		if err != nil {
			t.Fatal(err)
		}
		gate := filepath.Join(fake.state, "throttle-gate")
		if err := os.WriteFile(gate, []byte("hold"), 0o600); err != nil {
			t.Fatal(err)
		}
		defer func() { _ = os.Remove(gate) }()

		fake.write("speech-download-script.json", fakeScript{
			Lines: []fakeLine{
				{Line: json.RawMessage(`{"schema":"localmodels.speech-event/v1","event":"progress","model":"sensevoice-small","step":"download","done_bytes":100,"total_bytes":1000,"bytes_per_second":500,"source":"huggingface","connections":2}`)},
				{Line: json.RawMessage(`{"schema":"localmodels.speech-event/v1","event":"progress","model":"sensevoice-small","step":"download","done_bytes":200,"total_bytes":1000,"bytes_per_second":500,"source":"huggingface","connections":2}`)},
				{Line: json.RawMessage(`{"schema":"localmodels.speech-event/v1","event":"progress","model":"sensevoice-small","step":"download","done_bytes":400,"total_bytes":1000,"bytes_per_second":500,"source":"huggingface","connections":2}`)},
				{WaitFile: "throttle-gate", Line: json.RawMessage(`{"schema":"localmodels.speech-event/v1","event":"result","ok":true,"model":{"id":"sensevoice-small","state":"idle"}}`)},
			},
			StatusAfter: afterBytes,
			Exit:        0,
		})

		var pubMu sync.Mutex
		var published []wire.LocalSpeechSnapshot
		lib := NewSpeech(SpeechOptions{
			Tool:             &fake.tool,
			Environment:      fakeSpeechEnv(),
			JobDirectory:     filepath.Join(t.TempDir(), "jobs"),
			ProgressInterval: 80 * time.Millisecond,
			Publish: func(s wire.LocalSpeechSnapshot) {
				pubMu.Lock()
				published = append(published, s)
				pubMu.Unlock()
			},
		})
		defer lib.Close()

		lib.Refresh(context.Background())
		statusBefore := countStatusCalls(fake.state)

		refusal, answered := lib.Act(context.Background(), SpeechAction{Name: SpeechActionDownload, Model: "sensevoice-small"}, time.Now().Add(5*time.Second))
		if !answered || refusal != nil {
			t.Fatalf("download Act = (%+v, %v), want (nil, true)", refusal, answered)
		}

		waitFor(t, "coalesced throttled speech progress at 400 bytes", func() bool {
			pubMu.Lock()
			defer pubMu.Unlock()
			for _, s := range published {
				if len(s.Models) == 1 && s.Models[0].State == "downloading" && s.Models[0].Download != nil && s.Models[0].Download.DoneBytes == 400 {
					return true
				}
			}
			return false
		})
		if got := countStatusCalls(fake.state) - statusBefore; got != 0 {
			t.Fatalf("mid-flight speech status polls during throttled download = %d, want 0", got)
		}
		_ = os.Remove(gate)
		waitFor(t, "reconciled idle speech snapshot after throttled download", func() bool {
			pubMu.Lock()
			defer pubMu.Unlock()
			last := published[len(published)-1]
			return len(last.Models) == 1 && last.Models[0].State == "idle"
		})

		// Verify Close tears down promptly when a long throttle timer is armed.
		fake2 := newFakeTool(t)
		fake2.write("speech-status.json", statusDoc("absent", "stopped", ""))
		holdGate := filepath.Join(fake2.state, "close-gate")
		if err := os.WriteFile(holdGate, []byte("hold"), 0o600); err != nil {
			t.Fatal(err)
		}
		defer func() { _ = os.Remove(holdGate) }()
		fake2.write("speech-download-script.json", fakeScript{
			Lines: []fakeLine{
				{Line: json.RawMessage(`{"schema":"localmodels.speech-event/v1","event":"progress","model":"sensevoice-small","step":"download","done_bytes":100,"total_bytes":1000}`)},
				{Line: json.RawMessage(`{"schema":"localmodels.speech-event/v1","event":"progress","model":"sensevoice-small","step":"download","done_bytes":250,"total_bytes":1000}`)},
				{WaitFile: "close-gate", Line: json.RawMessage(`{"schema":"localmodels.speech-event/v1","event":"result","ok":true}`)},
			},
			Exit: 0,
		})
		var closeMu sync.Mutex
		closed := false
		publishedAfterClose := false
		lib2 := NewSpeech(SpeechOptions{
			Tool:             &fake2.tool,
			Environment:      fakeSpeechEnv(),
			JobDirectory:     filepath.Join(filepath.Dir(fake2.state), "jobs"),
			ProgressInterval: 10 * time.Second,
			Publish: func(wire.LocalSpeechSnapshot) {
				closeMu.Lock()
				if closed {
					publishedAfterClose = true
				}
				closeMu.Unlock()
			},
		})
		lib2.Refresh(context.Background())
		if refusal, answered := lib2.Act(context.Background(), SpeechAction{Name: SpeechActionDownload, Model: "sensevoice-small"}, time.Now().Add(5*time.Second)); !answered || refusal != nil {
			t.Fatalf("second download Act = (%+v, %v), want (nil, true)", refusal, answered)
		}
		var armedTimerID uint64
		waitFor(t, "armed speech progress timer", func() bool {
			lib2.mu.Lock()
			defer lib2.mu.Unlock()
			if lib2.current != nil &&
				len(lib2.current.Models) == 1 &&
				lib2.current.Models[0].Download != nil &&
				lib2.current.Models[0].Download.DoneBytes == 250 &&
				lib2.publisher.timer != nil {
				armedTimerID = lib2.publisher.timerID
				return true
			}
			return false
		})
		startClose := time.Now()
		lib2.Close()
		if elapsed := time.Since(startClose); elapsed > 2*time.Second {
			t.Fatalf("Close() with pending throttle timer took %v, want < 2s", elapsed)
		}
		closeMu.Lock()
		closed = true
		closeMu.Unlock()
		lib2.mu.Lock()
		timerStillArmed := lib2.publisher.timer != nil
		lib2.mu.Unlock()
		if timerStillArmed {
			t.Fatal("speech progress timer was not cleared by Close()")
		}
		_ = os.Remove(holdGate)
		lib2.applyProgressEvent(SpeechActionDownload, "sensevoice-small", speechEventLine{
			Event:      "progress",
			Model:      json.RawMessage(`"sensevoice-small"`),
			Step:       "verify",
			DoneBytes:  1000,
			TotalBytes: 1000,
		})
		lib2.publisher.flush(lib2.ctx, &lib2.mu, &lib2.closed, &lib2.current, lib2.now, lib2.publish, armedTimerID)
		time.Sleep(40 * time.Millisecond)
		closeMu.Lock()
		after := publishedAfterClose
		closeMu.Unlock()
		if after {
			t.Fatal("Publish was invoked after SpeechLibrary.Close() returned")
		}
	})
}

func TestApplySpeechProgressScopesByAction(t *testing.T) {
	now := time.Date(2026, 4, 15, 12, 0, 0, 0, time.UTC)
	snap := wire.LocalSpeechSnapshot{
		Available: true,
		Runtime: &wire.LocalSpeechRuntime{
			State:       "loaded",
			ActiveModel: "whisper-small",
		},
		Models: []wire.LocalSpeechModel{
			{ID: "whisper-small", State: "loaded", Active: true},
			{ID: "sensevoice-small", State: "absent", Active: false},
		},
	}

	// A download emitting an unexpected load-phase step must not mutate Runtime or demote loaded models.
	changed, immediate := applySpeechProgress(&snap, SpeechActionDownload, "sensevoice-small", speechEventLine{
		Event: "progress",
		Model: json.RawMessage(`"sensevoice-small"`),
		Step:  "prepare",
	}, now)
	if changed || immediate {
		t.Fatalf("download with step=prepare returned (%v, %v), want (false, false)", changed, immediate)
	}
	if snap.Runtime.State != "loaded" || snap.Runtime.ActiveModel != "whisper-small" {
		t.Fatalf("download step=prepare mutated runtime: %+v", snap.Runtime)
	}
	if snap.Models[0].State != "loaded" || !snap.Models[0].Active || snap.Models[1].State != "absent" {
		t.Fatalf("download step=prepare mutated models: %+v", snap.Models)
	}

	// A load emitting an unexpected download-phase step must not write download progress.
	changed, immediate = applySpeechProgress(&snap, SpeechActionLoad, "sensevoice-small", speechEventLine{
		Event:      "progress",
		Model:      json.RawMessage(`"sensevoice-small"`),
		Step:       "verify",
		DoneBytes:  512,
		TotalBytes: 1024,
	}, now)
	if changed || immediate {
		t.Fatalf("load with step=verify returned (%v, %v), want (false, false)", changed, immediate)
	}
	if snap.Models[1].Download != nil || snap.Models[1].State != "absent" {
		t.Fatalf("load step=verify mutated target model: %+v", snap.Models[1])
	}

	// A legitimate load step updates target model and runtime as expected.
	changed, immediate = applySpeechProgress(&snap, SpeechActionLoad, "sensevoice-small", speechEventLine{
		Event: "progress",
		Model: json.RawMessage(`"sensevoice-small"`),
		Step:  "prepare",
	}, now)
	if !changed || !immediate {
		t.Fatalf("load with step=prepare returned (%v, %v), want (true, true)", changed, immediate)
	}
	if snap.Runtime.State != "loading" || snap.Runtime.ActiveModel != "sensevoice-small" {
		t.Fatalf("load step=prepare runtime = %+v", snap.Runtime)
	}
	if snap.Models[0].State != "idle" || snap.Models[0].Active || snap.Models[1].State != "loading" || !snap.Models[1].Active {
		t.Fatalf("load step=prepare models = %+v", snap.Models)
	}
}

func TestMapSpeechStatusAcceptsFutureEngineAndUnknownQualityRating(t *testing.T) {
	payload := `{
		"schema": "localmodels.speech-status/v1",
		"tool_version": "0.1.0.dev120",
		"observed_at": "2026-12-05T00:00:00Z",
		"runtime": {
			"running": true,
			"state": "loaded",
			"active_model": "qwen3-asr-mlx",
			"engine": "mlx-audio",
			"requested_device": "gpu",
			"effective_device": "metal",
			"vram_used_bytes": 0,
			"ram_used_bytes": 512000000,
			"keep_loaded_seconds": 900,
			"active_sessions": 0
		},
		"models": [
			{
				"id": "qwen3-asr-mlx",
				"name": "Qwen3 ASR MLX",
				"engine": "mlx-audio",
				"languages": ["en", "ja"],
				"language_count": 20,
				"quality_rating": "studio-multilingual",
				"license": "Apache-2.0",
				"license_url": "https://example.com/license",
				"disk_size_bytes": 600000000,
				"vram_estimate_bytes": 0,
				"ram_estimate_bytes": 900000000,
				"gpu_supported": true,
				"state": "upgrading",
				"compat_state": "loading",
				"active": true
			},
			{
				"id": "bad-engine-row",
				"name": "Bad Engine",
				"engine": "invalid\ncontrol",
				"languages": ["en"],
				"language_count": 1,
				"quality_rating": "fast-cjk",
				"license": "MIT",
				"license_url": "https://example.com/license",
				"disk_size_bytes": 100,
				"vram_estimate_bytes": 0,
				"ram_estimate_bytes": 100,
				"gpu_supported": false,
				"state": "idle",
				"active": false
			},
			{
				"id": "type-drift-row",
				"disk_size_bytes": "not-an-int"
			},
			{
				"id": "sensevoice-small",
				"name": "SenseVoice Small",
				"engine": "sherpa-onnx",
				"languages": ["en"],
				"language_count": 5,
				"quality_rating": "fast-cjk",
				"license": "MIT",
				"license_url": "https://example.com/license",
				"disk_size_bytes": 240000000,
				"vram_estimate_bytes": 0,
				"ram_estimate_bytes": 620000000,
				"gpu_supported": false,
				"state": "idle",
				"active": false
			}
		]
	}`

	snap, _, _, err := mapSpeechStatus(payload, time.Now())
	if err != nil {
		t.Fatalf("mapSpeechStatus failed: %v", err)
	}
	if snap.Runtime == nil || snap.Runtime.Engine != "mlx-audio" {
		t.Fatalf("runtime engine = %+v, want mlx-audio", snap.Runtime)
	}
	if len(snap.Models) != 2 {
		t.Fatalf("surviving speech models = %d, want 2: %+v", len(snap.Models), snap.Models)
	}
	first := snap.Models[0]
	if first.ID != "qwen3-asr-mlx" || first.Engine != "mlx-audio" || first.QualityRating != "" || first.State != "loading" {
		t.Fatalf("future speech model = %+v", first)
	}
	second := snap.Models[1]
	if second.ID != "sensevoice-small" || second.Engine != "sherpa-onnx" || second.QualityRating != "fast-cjk" {
		t.Fatalf("existing speech model = %+v", second)
	}
}

func TestMapSpeechStatusDeduplicatesAndCapsAt64Models(t *testing.T) {
	models := make([]map[string]any, 0, 70)
	models = append(models, map[string]any{
		"id": "dup-speech", "name": "First", "engine": "sherpa-onnx",
		"languages": []string{"en"}, "language_count": 1, "quality_rating": "fast-cjk",
		"license": "MIT", "license_url": "https://example.com/mit",
		"disk_size_bytes": 100, "vram_estimate_bytes": 0, "ram_estimate_bytes": 100,
		"gpu_supported": false, "state": "idle", "active": false,
	})
	models = append(models, map[string]any{
		"id": "dup-speech", "name": "Duplicate", "engine": "sherpa-onnx",
		"languages": []string{"en"}, "language_count": 1, "quality_rating": "fast-cjk",
		"license": "MIT", "license_url": "https://example.com/mit",
		"disk_size_bytes": 100, "vram_estimate_bytes": 0, "ram_estimate_bytes": 100,
		"gpu_supported": false, "state": "loaded", "active": true,
	})
	for i := range 68 {
		models = append(models, map[string]any{
			"id": fmt.Sprintf("speech-model-%02d", i), "name": "Model", "engine": "sherpa-onnx",
			"languages": []string{"en"}, "language_count": 1, "quality_rating": "fast-cjk",
			"license": "MIT", "license_url": "https://example.com/mit",
			"disk_size_bytes": 100, "vram_estimate_bytes": 0, "ram_estimate_bytes": 100,
			"gpu_supported": false, "state": "idle", "active": false,
		})
	}
	raw, err := json.Marshal(map[string]any{
		"schema":       "localmodels.speech-status/v1",
		"observed_at":  "2026-12-05T08:00:00Z",
		"tool_version": "0.2.0",
		"models":       models,
	})
	if err != nil {
		t.Fatal(err)
	}
	snap, _, _, err := mapSpeechStatus(string(raw), time.Now())
	if err != nil {
		t.Fatalf("mapSpeechStatus failed: %v", err)
	}
	if len(snap.Models) != maxLocalSpeechSnapshotModels {
		t.Fatalf("len(snap.Models) = %d, want %d", len(snap.Models), maxLocalSpeechSnapshotModels)
	}
	if snap.Models[0].ID != "dup-speech" || snap.Models[0].Name != "First" {
		t.Fatalf("first row should keep first non-duplicate entry, got %+v", snap.Models[0])
	}
	if snap.Models[1].ID != "speech-model-00" {
		t.Fatalf("second row should skip duplicate id, got %+v", snap.Models[1])
	}
}

func TestSpeechDownloadMonotonicAcrossVerifyAndRefreshRace(t *testing.T) {
	fake := newFakeTool(t)
	const total uint64 = 941_000_000
	statusDoc := func(modelState string, download map[string]any) map[string]any {
		modelRow := map[string]any{
			"id":                  "qwen3-asr-0.6b",
			"name":                "Qwen3 ASR 0.6B",
			"engine":              "qwen-asr",
			"languages":           []string{"zh", "en"},
			"language_count":      30,
			"quality_rating":      "high-multilingual",
			"license":             "Apache-2.0",
			"license_url":         "https://example.com/apache-2.0",
			"disk_size_bytes":     total,
			"vram_estimate_bytes": 1_500_000_000,
			"ram_estimate_bytes":  1_500_000_000,
			"gpu_supported":       true,
			"state":               modelState,
			"active":              false,
		}
		if download != nil {
			modelRow["download"] = download
		}
		return map[string]any{
			"schema":       speechStatusSchema,
			"observed_at":  "2026-12-08T00:00:00Z",
			"tool_version": "0.1.0.dev113",
			"config":       map[string]any{"use_gpu": true, "keep_loaded_seconds": 900, "language": "auto"},
			"runtime":      map[string]any{"running": false, "state": "stopped", "requested_device": "auto", "effective_device": "cpu", "active_sessions": 0, "keep_loaded_seconds": 900},
			"models":       []map[string]any{modelRow},
		}
	}

	fake.write("speech-status.json", statusDoc("absent", nil))
	afterBytes, err := json.Marshal(statusDoc("idle", nil))
	if err != nil {
		t.Fatal(err)
	}

	gateMid := filepath.Join(fake.state, "speech-mono-mid")
	gateEnd := filepath.Join(fake.state, "speech-mono-end")
	for _, path := range []string{gateMid, gateEnd} {
		if err := os.WriteFile(path, []byte("hold"), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	defer func() {
		_ = os.Remove(gateMid)
		_ = os.Remove(gateEnd)
	}()

	fake.write("speech-download-script.json", fakeScript{
		Lines: []fakeLine{
			{Line: json.RawMessage(`{"schema":"localmodels.speech-event/v1","event":"progress","model":"qwen3-asr-0.6b","step":"download","done_bytes":42000000,"total_bytes":941000000,"bytes_per_second":15000000,"source":"modelscope","connections":4}`)},
			{DelayMS: 30, Line: json.RawMessage(`{"schema":"localmodels.speech-event/v1","event":"progress","model":"qwen3-asr-0.6b","step":"verify","done_bytes":8388608,"total_bytes":941000000,"bytes_per_second":0,"source":"huggingface","connections":0}`)},
			{DelayMS: 30, Line: json.RawMessage(`{"schema":"localmodels.speech-event/v1","event":"progress","model":"qwen3-asr-0.6b","step":"download","done_bytes":16000000,"total_bytes":941000000,"bytes_per_second":12000000,"source":"modelscope","connections":4}`)},
			{DelayMS: 30, Line: json.RawMessage(`{"schema":"localmodels.speech-event/v1","event":"progress","model":"qwen3-asr-0.6b","step":"download","done_bytes":180000000,"total_bytes":941000000,"bytes_per_second":15000000,"source":"modelscope","connections":4}`)},
			{WaitFile: "speech-mono-mid", Line: json.RawMessage(`{"schema":"localmodels.speech-event/v1","event":"progress","model":"qwen3-asr-0.6b","step":"verify","done_bytes":941000000,"total_bytes":941000000,"bytes_per_second":0,"source":"huggingface","connections":0}`)},
			{WaitFile: "speech-mono-end", Line: json.RawMessage(`{"schema":"localmodels.speech-event/v1","event":"result","ok":true,"model":{"id":"qwen3-asr-0.6b","state":"idle"}}`)},
		},
		StatusAfter: afterBytes,
		Exit:        0,
	})

	var pubMu sync.Mutex
	var published []wire.LocalSpeechSnapshot
	lib := NewSpeech(SpeechOptions{
		Tool:             &fake.tool,
		Environment:      fakeSpeechEnv(),
		JobDirectory:     filepath.Join(filepath.Dir(fake.state), "jobs"),
		ProgressInterval: 20 * time.Millisecond,
		Publish: func(s wire.LocalSpeechSnapshot) {
			pubMu.Lock()
			published = append(published, s)
			pubMu.Unlock()
		},
	})
	defer lib.Close()

	lib.Refresh(context.Background())
	if refusal, answered := lib.Act(context.Background(), SpeechAction{Name: SpeechActionDownload, Model: "qwen3-asr-0.6b"}, time.Now().Add(5*time.Second)); !answered || refusal != nil {
		t.Fatalf("download Act = (%+v, %v), want (nil, true)", refusal, answered)
	}

	waitFor(t, "speech progress reaches 180MB", func() bool {
		pubMu.Lock()
		defer pubMu.Unlock()
		for _, snap := range published {
			if len(snap.Models) == 1 && snap.Models[0].Download != nil && snap.Models[0].Download.DoneBytes == 180_000_000 {
				return true
			}
		}
		return false
	})

	// Concurrent Refresh reading stale disk progress (10 MB) must not roll back live 180 MB progress.
	fake.write("speech-status.json", statusDoc("downloading", map[string]any{
		"step": "download", "done_bytes": 10_000_000, "total_bytes": total, "bytes_per_second": 1_000_000, "source": "modelscope",
	}))
	staleRefresh := lib.Refresh(context.Background())
	if len(staleRefresh.Models) != 1 || staleRefresh.Models[0].State != "downloading" || staleRefresh.Models[0].Download == nil || staleRefresh.Models[0].Download.DoneBytes != 180_000_000 {
		t.Fatalf("stale downloading Refresh rolled back progress: %+v", staleRefresh.Models)
	}

	// Concurrent Refresh seeing stale absent state while job is still supervised must keep downloading at 180 MB.
	fake.write("speech-status.json", statusDoc("absent", nil))
	absentRefresh := lib.Refresh(context.Background())
	if len(absentRefresh.Models) != 1 || absentRefresh.Models[0].State != "downloading" || absentRefresh.Models[0].Download == nil || absentRefresh.Models[0].Download.DoneBytes != 180_000_000 {
		t.Fatalf("stale absent Refresh clobbered active download: %+v", absentRefresh.Models)
	}

	_ = os.Remove(gateMid)
	waitFor(t, "speech final verify 941MB", func() bool {
		pubMu.Lock()
		defer pubMu.Unlock()
		for _, snap := range published {
			if len(snap.Models) == 1 && snap.Models[0].Download != nil && snap.Models[0].Download.Step == "verify" && snap.Models[0].Download.DoneBytes == total {
				return true
			}
		}
		return false
	})

	_ = os.Remove(gateEnd)
	waitFor(t, "speech reaches idle", func() bool {
		pubMu.Lock()
		defer pubMu.Unlock()
		last := published[len(published)-1]
		return len(last.Models) == 1 && last.Models[0].State == "idle"
	})

	pubMu.Lock()
	var highWater uint64
	for _, snap := range published {
		if len(snap.Models) != 1 || snap.Models[0].State != "downloading" || snap.Models[0].Download == nil {
			continue
		}
		dl := snap.Models[0].Download
		if dl.DoneBytes < highWater {
			pubMu.Unlock()
			t.Fatalf("speech published regressed DoneBytes %d after %d", dl.DoneBytes, highWater)
		}
		if dl.Source != "modelscope" {
			pubMu.Unlock()
			t.Fatalf("speech flashed source %q during download/verify, want modelscope", dl.Source)
		}
		highWater = dl.DoneBytes
	}
	pubMu.Unlock()

	// A brand-new download after the model returns to absent starts cleanly from a low byte count.
	gateSecond := filepath.Join(fake.state, "speech-mono-second")
	if err := os.WriteFile(gateSecond, []byte("hold"), 0o600); err != nil {
		t.Fatal(err)
	}
	defer func() { _ = os.Remove(gateSecond) }()

	fake.write("speech-status.json", statusDoc("absent", nil))
	lib.Refresh(context.Background())
	fake.write("speech-download-script.json", fakeScript{
		Lines: []fakeLine{
			{Line: json.RawMessage(`{"schema":"localmodels.speech-event/v1","event":"progress","model":"qwen3-asr-0.6b","step":"download","done_bytes":5000000,"total_bytes":941000000,"bytes_per_second":10000000,"source":"modelscope","connections":4}`)},
			{WaitFile: "speech-mono-second", Line: json.RawMessage(`{"schema":"localmodels.speech-event/v1","event":"result","ok":true,"model":{"id":"qwen3-asr-0.6b","state":"idle"}}`)},
		},
		StatusAfter: afterBytes,
		Exit:        0,
	})
	if refusal, answered := lib.Act(context.Background(), SpeechAction{Name: SpeechActionDownload, Model: "qwen3-asr-0.6b"}, time.Now().Add(5*time.Second)); !answered || refusal != nil {
		t.Fatalf("second download Act = (%+v, %v), want (nil, true)", refusal, answered)
	}
	waitFor(t, "second download starts cleanly at 5MB", func() bool {
		pubMu.Lock()
		defer pubMu.Unlock()
		for _, snap := range published {
			if len(snap.Models) == 1 && snap.Models[0].State == "downloading" && snap.Models[0].Download != nil && snap.Models[0].Download.DoneBytes == 5_000_000 {
				return true
			}
		}
		return false
	})
	_ = os.Remove(gateSecond)
	waitFor(t, "second speech download reaches idle", func() bool {
		pubMu.Lock()
		defer pubMu.Unlock()
		last := published[len(published)-1]
		return len(last.Models) == 1 && last.Models[0].State == "idle"
	})
}

func TestMapSpeechStatusRejectsTotalRowDropAndAllowsEmptyCatalog(t *testing.T) {
	now := time.Date(2026, 12, 12, 0, 0, 0, 0, time.UTC)

	t.Run("all_raw_rows_invalid_returns_error", func(t *testing.T) {
		raw := `{
			"schema": "localmodels.speech-status/v1",
			"tool_version": "0.2.1",
			"observed_at": "2026-12-12T00:00:00Z",
			"models": [
				{"id": "bad-speech-1", "engine": "sherpa-onnx", "state": "unknown_future"},
				{"id": "bad-speech-2", "disk_size_bytes": "not-a-number"}
			]
		}`
		if _, _, _, err := mapSpeechStatus(raw, now); err == nil || !strings.Contains(err.Error(), "dropped all 2 model rows") {
			t.Fatalf("mapSpeechStatus(all invalid) err = %v, want total row-drop error", err)
		}
	})

	t.Run("empty_raw_models_array_succeeds", func(t *testing.T) {
		raw := `{
			"schema": "localmodels.speech-status/v1",
			"tool_version": "0.2.1",
			"observed_at": "2026-12-12T00:00:00Z",
			"models": []
		}`
		snap, _, _, err := mapSpeechStatus(raw, now)
		if err != nil {
			t.Fatalf("mapSpeechStatus(empty) err = %v, want nil", err)
		}
		if !snap.Available || len(snap.Models) != 0 {
			t.Fatalf("mapSpeechStatus(empty) = %+v, want Available=true with 0 models", snap)
		}
	})

	t.Run("mixed_valid_and_invalid_rows_keeps_valid", func(t *testing.T) {
		raw := `{
			"schema": "localmodels.speech-status/v1",
			"tool_version": "0.2.1",
			"observed_at": "2026-12-12T00:00:00Z",
			"models": [
				{"id": "bad-speech-1", "engine": "sherpa-onnx", "state": "unknown_future"},
				{"id": "good-speech-1", "name": "Good ASR", "engine": "sherpa-onnx", "languages": ["en"], "language_count": 1, "license": "MIT", "license_url": "https://example.com", "state": "idle"}
			]
		}`
		snap, _, _, err := mapSpeechStatus(raw, now)
		if err != nil {
			t.Fatalf("mapSpeechStatus(mixed) err = %v, want nil", err)
		}
		if len(snap.Models) != 1 || snap.Models[0].ID != "good-speech-1" {
			t.Fatalf("mapSpeechStatus(mixed) models = %+v, want [good-speech-1]", snap.Models)
		}
	})
}

func TestSpeechLibraryPrunesAndClearsDownloadTrackerAcrossRedownload(t *testing.T) {
	const modelID = "qwen3-asr-0.6b"
	const total uint64 = 941_000_000
	now := time.Date(2026, 12, 12, 3, 0, 0, 0, time.UTC)

	lib := NewSpeech(SpeechOptions{})
	lib.now = func() time.Time { return now }
	defer lib.Close()

	// Seed an initial downloading snapshot and tracker entry at 200 MB at t0.
	snapDownloading := wire.LocalSpeechSnapshot{
		Available:  true,
		ObservedAt: now.UTC().Format(time.RFC3339Nano),
		Models: []wire.LocalSpeechModel{
			{
				ID:    modelID,
				State: "downloading",
				Download: &wire.LocalSpeechDownloadProgress{
					Step: "download", DoneBytes: 200_000_000, TotalBytes: total, BytesPerSecond: 10_000_000, Source: "modelscope",
				},
			},
		},
	}
	lib.commitAndPublish(snapDownloading)
	_ = mergeSpeechDownloadProgressWithTracker(lib.downloadTracker, modelID, nil, snapDownloading.Models[0].Download, now)

	// Committing a non-downloading snapshot (completion/cancellation) prunes the tracker.
	snapIdle := wire.LocalSpeechSnapshot{
		Available:  true,
		ObservedAt: now.Add(time.Second).UTC().Format(time.RFC3339Nano),
		Models:     []wire.LocalSpeechModel{{ID: modelID, State: "idle"}},
	}
	lib.commitAndPublish(snapIdle)

	// Re-downloading 30s later at the exact same byte offset (200 MB) must get a fresh
	// 7s grace window and preserve live speed on a transient 0 B/s tick.
	now = now.Add(30 * time.Second)
	prev := &wire.LocalSpeechDownloadProgress{
		Step: "download", DoneBytes: 200_000_000, TotalBytes: total, BytesPerSecond: 8_000_000, Source: "modelscope",
	}
	got := mergeSpeechDownloadProgressWithTracker(lib.downloadTracker, modelID, prev, &wire.LocalSpeechDownloadProgress{
		Step: "download", DoneBytes: 200_000_000, TotalBytes: total, BytesPerSecond: 0, Source: "modelscope",
	}, now)
	if got.BytesPerSecond != 8_000_000 {
		t.Fatalf("speech redownload after prune speed = %d, want 8000000", got.BytesPerSecond)
	}

	// Transitioning to loading via applySpeechProgressWithTracker clears the tracker.
	snapForLoad := wire.LocalSpeechSnapshot{
		Available: true,
		Models:    []wire.LocalSpeechModel{{ID: modelID, State: "downloading", Download: prev}},
	}
	changed, _ := applySpeechProgressWithTracker(&snapForLoad, SpeechActionLoad, modelID, speechEventLine{
		Event: "progress", Model: json.RawMessage(`"` + modelID + `"`), Step: "load",
	}, lib.downloadTracker, now)
	if !changed {
		t.Fatal("expected load progress to mutate speech snapshot")
	}
	if _, exists := lib.downloadTracker.items[modelID]; exists {
		t.Fatal("expected SpeechActionLoad to clear downloadTracker entry")
	}
}
