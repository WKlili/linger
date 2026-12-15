package localmodels

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func runFakeCloseAppsTool(state string, args []string) int {
	logFile, _ := os.OpenFile(filepath.Join(state, "calls.log"), os.O_APPEND|os.O_CREATE|os.O_WRONLY, 0o600)
	_, _ = fmt.Fprintf(logFile, "close-apps %s\n", strings.Join(args, " "))
	_ = logFile.Close()
	if rawStatusAfter, err := os.ReadFile(filepath.Join(state, "close-apps-status-after.json")); err == nil {
		_ = os.WriteFile(filepath.Join(state, "status.json"), rawStatusAfter, 0o600)
	}
	if rawErr, err := os.ReadFile(filepath.Join(state, "close-apps-stderr")); err == nil {
		_, _ = os.Stderr.Write(rawErr)
	}
	if rawOut, err := os.ReadFile(filepath.Join(state, "close-apps.json")); err == nil {
		_, _ = os.Stdout.Write(rawOut)
	}
	if rawExit, err := os.ReadFile(filepath.Join(state, "close-apps-exit")); err == nil {
		var code int
		_, _ = fmt.Sscan(string(rawExit), &code)
		return code
	}
	return 0
}

func newFakeCloseAppsLibrary(t *testing.T) (*Library, string, *recorder) {
	t.Helper()
	root := t.TempDir()
	state := filepath.Join(root, "state")
	if err := os.MkdirAll(state, 0o700); err != nil {
		t.Fatal(err)
	}
	baseStatus := `{"schema":"localmodels.library-status/v1","tool_version":"0.1.0.dev120","observed_at":"2026-12-15T10:00:00Z","snapshot_id":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","host":{"platform":"linux","arch":"x86_64","os_label":"Linux","engine_label":"llama.cpp","ram_total_bytes":34359738368,"disk_free_bytes":10737418240,"gpus":[]},"pools":[{"id":"system","total_bytes":34359738368,"used_bytes":4294967296,"holders":[],"external_holders":[]}],"models":[]}`
	if err := os.WriteFile(filepath.Join(state, "status.json"), []byte(baseStatus), 0o600); err != nil {
		t.Fatal(err)
	}
	exe, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	published := &recorder{}
	lib := New(Options{
		Tool: &Tool{
			Python:          exe,
			ModuleDirectory: root,
			StateDirectory:  state,
			BaseDirectory:   filepath.Join(root, "models"),
		},
		Environment:  map[string]string{"LOCALMODELS_FAKE_TOOL": "1"},
		JobDirectory: filepath.Join(root, "jobs"),
		Publish:      published.publish,
	})
	t.Cleanup(lib.Close)
	return lib, state, published
}

func TestLibraryCloseAppsSuccessRefreshesSnapshotAndStripsPIDs(t *testing.T) {
	lib, state, published := newFakeCloseAppsLibrary(t)
	snapID := "0123456789abcdef0123456789abcdef"
	refreshedStatus := `{"schema":"localmodels.library-status/v1","tool_version":"0.1.0.dev120","observed_at":"2026-12-15T10:00:05Z","snapshot_id":"bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb","host":{"platform":"linux","arch":"x86_64","os_label":"Linux","engine_label":"llama.cpp","ram_total_bytes":34359738368,"disk_free_bytes":10737418240,"gpus":[]},"pools":[{"id":"system","total_bytes":34359738368,"used_bytes":1073741824,"holders":[],"external_holders":[]}],"models":[]}`
	if err := os.WriteFile(filepath.Join(state, "close-apps-status-after.json"), []byte(refreshedStatus), 0o600); err != nil {
		t.Fatal(err)
	}
	responseJSON := `{
		"schema": "localmodels.close-apps/v1",
		"ok": true,
		"snapshot_id": "0123456789abcdef0123456789abcdef",
		"mode": "graceful",
		"all_closed": false,
		"available_bytes": 33285996544,
		"ram_available_bytes": 33285996544,
		"vram_available_bytes": 0,
		"pools": [{"id": "system", "available_bytes": 33285996544, "before_available_bytes": 30064771072, "delta_available_bytes": 3221225472}],
		"results": [
			{"app_id": "app_0123456789abcdef", "name": "Chrome", "status": "closed", "reclaimed_ram_bytes_estimate": 3221225472, "reclaimed_vram_bytes_estimate": 0},
			{"app_id": "app_fedcba9876543210", "name": "StubbornApp", "status": "still_running", "remaining_pids": [9999]}
		]
	}`
	if err := os.WriteFile(filepath.Join(state, "close-apps.json"), []byte(responseJSON), 0o600); err != nil {
		t.Fatal(err)
	}

	result, err := lib.CloseApps(context.Background(), CloseAppsRequest{
		SnapshotID: snapID,
		AppIDs:     []string{"app_0123456789abcdef", "app_fedcba9876543210"},
		Mode:       "graceful",
	}, time.Now().Add(20*time.Second))
	if err != nil {
		t.Fatalf("CloseApps() error = %v", err)
	}
	if result.SnapshotID != snapID || result.Mode != "graceful" || result.AllClosed {
		t.Fatalf("unexpected result header = %+v", result)
	}
	if len(result.Results) != 2 || result.Results[0].Status != "closed" || result.Results[1].Status != "still_running" {
		t.Fatalf("unexpected results = %+v", result.Results)
	}
	if result.Results[0].ReclaimedRamBytes == nil || *result.Results[0].ReclaimedRamBytes != 3221225472 {
		t.Fatalf("reclaimed_ram_bytes = %v", result.Results[0].ReclaimedRamBytes)
	}
	if len(result.Pools) != 1 || result.Pools[0].DeltaAvailableBytes == nil || *result.Pools[0].DeltaAvailableBytes != 3221225472 {
		t.Fatalf("pools = %+v", result.Pools)
	}
	encoded, err := json.Marshal(result)
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(encoded), "remaining_pids") || strings.Contains(string(encoded), "9999") {
		t.Fatalf("remaining_pids leaked into wire result: %s", encoded)
	}
	waitFor(t, "post-close snapshot", func() bool {
		return published.last().SnapshotID == "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
	})
	calls, err := os.ReadFile(filepath.Join(state, "calls.log"))
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(calls), "close-apps --snapshot "+snapID+" --app app_0123456789abcdef --app app_fedcba9876543210 --mode graceful --json") {
		t.Fatalf("unexpected CLI args in calls.log: %s", calls)
	}
}

func TestLibraryCloseAppsRepliesWhileStatusIsBlocked(t *testing.T) {
	lib, state, published := newFakeCloseAppsLibrary(t)
	response := `{"schema":"localmodels.close-apps/v1","ok":true,"snapshot_id":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","mode":"graceful","all_closed":true,"results":[{"app_id":"app_0123456789abcdef","status":"closed"}]}`
	if err := os.WriteFile(filepath.Join(state, "close-apps.json"), []byte(response), 0o600); err != nil {
		t.Fatal(err)
	}
	gate := filepath.Join(state, "status-wait")
	if err := os.WriteFile(gate, nil, 0o600); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.Remove(gate) })
	done := make(chan error, 1)
	go func() {
		result, err := lib.CloseApps(t.Context(), CloseAppsRequest{
			SnapshotID: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
			AppIDs:     []string{"app_0123456789abcdef"},
			Mode:       "graceful",
		}, soon())
		if err == nil && !result.AllClosed {
			err = errors.New("missing close result")
		}
		done <- err
	}()
	waitFor(t, "status read to start", func() bool {
		_, err := os.Stat(filepath.Join(state, "status-entered"))
		return err == nil
	})
	select {
	case err := <-done:
		if err != nil {
			t.Fatal(err)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("close-apps reply blocked on the status read")
	}
	if err := os.Remove(gate); err != nil {
		t.Fatal(err)
	}
	waitFor(t, "background refresh to publish", func() bool { return published.last().Available })
}

func TestLibraryCloseAppsErrorMappingsAndLegacyFallback(t *testing.T) {
	snapID := "0123456789abcdef0123456789abcdef"
	cases := []struct {
		name     string
		stdout   string
		stderr   string
		exitCode string
		wantCode string
	}{
		{
			name:     "snapshot_expired",
			stdout:   `{"schema":"localmodels.close-apps/v1","ok":false,"error":{"code":"snapshot_expired","message":"expired"}}`,
			exitCode: "2",
			wantCode: CodeCloseAppsSnapshotStale,
		},
		{
			name:     "app_not_in_snapshot",
			stdout:   `{"schema":"localmodels.close-apps/v1","ok":false,"error":{"code":"app_not_in_snapshot","message":"missing"}}`,
			exitCode: "2",
			wantCode: CodeCloseAppsSnapshotStale,
		},
		{
			name:     "app_not_closeable",
			stdout:   `{"schema":"localmodels.close-apps/v1","ok":false,"error":{"code":"app_not_closeable","message":"blocked"}}`,
			exitCode: "2",
			wantCode: CodeCloseAppsAppNotCloseable,
		},
		{
			name:     "unknown_error_with_private_details",
			stdout:   `{"schema":"localmodels.close-apps/v1","ok":false,"error":{"code":"close_failed","detail":"pid 12345"}}`,
			exitCode: "1",
			wantCode: CodeToolFailed,
		},
		{
			name:     "mismatched_success",
			stdout:   `{"schema":"localmodels.close-apps/v1","ok":true,"snapshot_id":"0123456789abcdef0123456789abcdef","mode":"graceful","all_closed":true,"results":[{"app_id":"app_ffffffffffffffff","status":"closed"}]}`,
			exitCode: "0",
			wantCode: CodeToolFailed,
		},
		{
			name:     "legacy_cli_unknown_subcommand",
			stderr:   "usage: localmodels [-h] {library,source}\nlocalmodels: error: argument command: invalid choice: 'close-apps'",
			exitCode: "2",
			wantCode: CodeCloseAppsUnsupported,
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			lib, state, _ := newFakeCloseAppsLibrary(t)
			if tc.stdout != "" {
				if err := os.WriteFile(filepath.Join(state, "close-apps.json"), []byte(tc.stdout), 0o600); err != nil {
					t.Fatal(err)
				}
			}
			if tc.stderr != "" {
				if err := os.WriteFile(filepath.Join(state, "close-apps-stderr"), []byte(tc.stderr), 0o600); err != nil {
					t.Fatal(err)
				}
			}
			if err := os.WriteFile(filepath.Join(state, "close-apps-exit"), []byte(tc.exitCode), 0o600); err != nil {
				t.Fatal(err)
			}
			_, err := lib.CloseApps(context.Background(), CloseAppsRequest{
				SnapshotID: snapID,
				AppIDs:     []string{"app_0123456789abcdef"},
				Mode:       "graceful",
			}, time.Now().Add(10*time.Second))
			var closeErr *CloseAppsError
			if !errors.As(err, &closeErr) || closeErr.Code != tc.wantCode || strings.Contains(closeErr.Message, "12345") {
				t.Fatalf("CloseApps() error = %v, want code %s", err, tc.wantCode)
			}
		})
	}
}

func TestCloseAppsRejectsInvalidOrUnsupportedRequestsBeforeInvocation(t *testing.T) {
	lib, state, _ := newFakeCloseAppsLibrary(t)
	req := CloseAppsRequest{SnapshotID: "0123456789abcdef0123456789abcdef", AppIDs: []string{"app_0123456789abcdef"}, Mode: "graceful"}
	for _, bad := range []CloseAppsRequest{
		{SnapshotID: "--help", AppIDs: req.AppIDs, Mode: req.Mode},
		{SnapshotID: req.SnapshotID, AppIDs: []string{"--app"}, Mode: req.Mode},
		{SnapshotID: req.SnapshotID, AppIDs: []string{req.AppIDs[0], req.AppIDs[0]}, Mode: req.Mode},
		{SnapshotID: req.SnapshotID, AppIDs: req.AppIDs, Mode: "other"},
	} {
		_, err := lib.CloseApps(t.Context(), bad, time.Time{})
		var closeErr *CloseAppsError
		if !errors.As(err, &closeErr) || closeErr.Code != "INVALID_REQUEST" {
			t.Fatalf("invalid request returned %v", err)
		}
	}
	for _, doc := range []string{
		`{"capabilities":{"memoryReclaim":false}}`,
		`{"subcommands":["library","tts"]}`,
	} {
		if err := os.WriteFile(filepath.Join(filepath.Dir(state), "tool.json"), []byte(doc), 0o600); err != nil {
			t.Fatal(err)
		}
		_, err := lib.CloseApps(t.Context(), req, time.Time{})
		var closeErr *CloseAppsError
		if !errors.As(err, &closeErr) || closeErr.Code != CodeCloseAppsUnsupported {
			t.Fatalf("unsupported manifest %s returned %v", doc, err)
		}
	}
	if calls, _ := os.ReadFile(filepath.Join(state, "calls.log")); strings.Contains(string(calls), "close-apps") {
		t.Fatalf("unexpected invocation: %s", calls)
	}
}
