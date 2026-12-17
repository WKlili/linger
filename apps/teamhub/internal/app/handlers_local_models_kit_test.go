package app

import (
	"encoding/json"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/gin-gonic/gin"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentruntimestate"
	"github.com/simplexai-labs/linger/contracts-go/teamhubinternal"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

func TestLocalModelsKitUpdateViewProjection(t *testing.T) {
	now := time.Date(2026, 12, 6, 10, 0, 30, 0, time.UTC)
	seen := now.Add(-15 * time.Second)
	observed := now.Add(-10 * time.Second)

	t.Run("unsupported when Computer never reported kit status", func(t *testing.T) {
		record := agentruntimestate.LocalModelsKitRecord{
			ComputerID: "computer_1",
			Status:     "online",
			LastSeenAt: &seen,
			Owner:      agentruntimestate.LocalComputerOwner{TenantID: "tenant_1", OwnerActorID: "actor_owner"},
		}
		view, err := localModelsKitUpdateView(record, "actor_other", now)
		if err != nil {
			t.Fatal(err)
		}
		if view.ComputerId != "computer_1" || !view.Online || view.ViewerIsOwner || view.Supported || view.Status != nil {
			t.Fatalf("unexpected view: %+v", view)
		}
	})

	t.Run("supported when snapshot exists, including when offline", func(t *testing.T) {
		stale := now.Add(-10 * time.Minute)
		raw := json.RawMessage(`{"state":"available","channel":"stable","current_version":"0.1.0","current_origin":"bundled","current_engines":{"llama.cpp":"b4900","polystrata":"0.2.20-poly.9"},"available_version":"0.2.0","available_engines":{"llama.cpp":"b5000"},"release_notes":{"en":["Faster"],"zh-CN":["\u66f4\u5feb"]},"download_bytes":2048,"auto_check_enabled":true}`)
		record := agentruntimestate.LocalModelsKitRecord{
			ComputerID: "computer_1",
			Status:     "online",
			LastSeenAt: &stale,
			ObservedAt: &observed,
			Snapshot:   raw,
			Owner:      agentruntimestate.LocalComputerOwner{TenantID: "tenant_1", OwnerActorID: "actor_owner"},
		}
		view, err := localModelsKitUpdateView(record, "actor_owner", now)
		if err != nil {
			t.Fatal(err)
		}
		if view.Online || !view.ViewerIsOwner || !view.Supported || view.Status == nil {
			t.Fatalf("unexpected view: %+v", view)
		}
		if view.Status.State != httpapi.LocalModelsKitUpdateStateAvailable ||
			view.Status.AvailableVersion == nil || *view.Status.AvailableVersion != "0.2.0" ||
			view.Status.CurrentOrigin == nil || *view.Status.CurrentOrigin != httpapi.LocalModelsKitOriginBundled ||
			view.Status.CurrentEngines == nil || (*view.Status.CurrentEngines)["llama.cpp"] != "b4900" {
			t.Fatalf("unexpected status: %+v", view.Status)
		}
	})

	t.Run("redacts raw error_message and auto_update_last_error for non-owners and scrubs paths/URLs for owners", func(t *testing.T) {
		raw := json.RawMessage(`{"state":"failed","current_version":"0.1.0","current_origin":"bundled","error_code":"download_failed","error_message":"open /Users/alice/.linger/tools/kit.tgz: GET https://user:pass@cdn.example.com/kit.tgz?token=secret failed","auto_check_enabled":true,"auto_update_enabled":true,"auto_update_skip_reason":"retry_backoff","auto_update_last_error":"open /Users/alice/.linger/tools/auto.tgz: GET https://user:pass@cdn.example.com/auto.tgz?token=secret failed"}`)
		record := agentruntimestate.LocalModelsKitRecord{
			ComputerID: "computer_1",
			Status:     "online",
			LastSeenAt: &seen,
			ObservedAt: &observed,
			Snapshot:   raw,
			Owner:      agentruntimestate.LocalComputerOwner{TenantID: "tenant_1", OwnerActorID: "actor_owner"},
		}

		nonOwnerView, err := localModelsKitUpdateView(record, "actor_other", now)
		if err != nil {
			t.Fatal(err)
		}
		if nonOwnerView.ViewerIsOwner || nonOwnerView.Status == nil || nonOwnerView.Status.ErrorMessage != nil || nonOwnerView.Status.AutoUpdateLastError != nil {
			t.Fatalf("expected non-owner error_message and auto_update_last_error omitted, got %+v", nonOwnerView.Status)
		}

		ownerView, err := localModelsKitUpdateView(record, "actor_owner", now)
		if err != nil {
			t.Fatal(err)
		}
		if !ownerView.ViewerIsOwner || ownerView.Status == nil || ownerView.Status.ErrorMessage == nil || ownerView.Status.AutoUpdateLastError == nil {
			t.Fatalf("expected scrubbed owner error_message and auto_update_last_error, got %+v", ownerView.Status)
		}
		for _, field := range []string{*ownerView.Status.ErrorMessage, *ownerView.Status.AutoUpdateLastError} {
			for _, forbidden := range []string{"/Users/alice", "user:pass", "token=secret"} {
				if strings.Contains(field, forbidden) {
					t.Fatalf("owner error leaked %q: %q", forbidden, field)
				}
			}
			if !strings.Contains(field, "[REDACTED PATH]") || !strings.Contains(field, "?[REDACTED]") {
				t.Fatalf("expected redaction markers in owner error, got %q", field)
			}
		}
	})

	t.Run("scrubs invalid or non-public release_notes_url while preserving valid public HTTPS links", func(t *testing.T) {
		for _, badURL := range []string{
			"javascript:alert(1)",
			"http://github.com/simplexai-labs/localmodels/releases/tag/v0.2.1",
			"https://127.0.0.1/notes",
			"https://192.168.1.1/notes",
			"https://localhost/notes",
			"https://intranet.local/notes",
			"https://github.com/simplexai-labs/localmodels/releases/tag/v0.2.1?track=1",
			"https://github.com/simplexai-labs/localmodels/releases/tag/v0.2.1#frag",
		} {
			raw, err := json.Marshal(map[string]any{
				"state":              "up_to_date",
				"current_version":    "0.2.1",
				"current_origin":     "active",
				"auto_check_enabled": true,
				"release_notes_url":  badURL,
			})
			if err != nil {
				t.Fatal(err)
			}
			record := agentruntimestate.LocalModelsKitRecord{
				ComputerID: "computer_1",
				Status:     "online",
				LastSeenAt: &seen,
				ObservedAt: &observed,
				Snapshot:   raw,
				Owner:      agentruntimestate.LocalComputerOwner{TenantID: "tenant_1", OwnerActorID: "actor_owner"},
			}
			view, err := localModelsKitUpdateView(record, "actor_owner", now)
			if err != nil {
				t.Fatal(err)
			}
			if view.Status == nil || view.Status.ReleaseNotesUrl != nil {
				t.Fatalf("expected invalid release_notes_url %q scrubbed to nil, got %v", badURL, view.Status.ReleaseNotesUrl)
			}
		}

		validRaw := json.RawMessage(`{"state":"up_to_date","current_version":"0.2.1","current_origin":"active","auto_check_enabled":true,"release_notes_url":"https://github.com/simplexai-labs/localmodels/releases/tag/v0.2.1"}`)
		validView, err := localModelsKitUpdateView(agentruntimestate.LocalModelsKitRecord{
			ComputerID: "computer_1",
			Status:     "online",
			LastSeenAt: &seen,
			ObservedAt: &observed,
			Snapshot:   validRaw,
			Owner:      agentruntimestate.LocalComputerOwner{TenantID: "tenant_1", OwnerActorID: "actor_owner"},
		}, "actor_owner", now)
		if err != nil {
			t.Fatal(err)
		}
		if validView.Status == nil || validView.Status.ReleaseNotesUrl == nil || *validView.Status.ReleaseNotesUrl != "https://github.com/simplexai-labs/localmodels/releases/tag/v0.2.1" {
			t.Fatalf("expected valid release_notes_url preserved, got %+v", validView.Status)
		}
	})
}

func TestValidLocalModelsKitActionRequest(t *testing.T) {
	truth := true
	falsy := false
	stable := httpapi.LocalModelsKitChannelStable
	badChannel := httpapi.LocalModelsKitChannel("nightly")

	for _, valid := range []httpapi.LocalModelsKitUpdateActionRequest{
		{Action: httpapi.LocalModelsKitUpdateActionCheck},
		{Action: httpapi.LocalModelsKitUpdateActionCheck, ForceRetry: &truth, Channel: &stable},
		{Action: httpapi.LocalModelsKitUpdateActionApply, ForceRetry: &truth, Channel: &stable},
		{Action: httpapi.LocalModelsKitUpdateActionRollback},
		{Action: httpapi.LocalModelsKitUpdateActionDismiss},
		{Action: httpapi.LocalModelsKitUpdateActionSetAutoUpdate, AutoUpdateEnabled: &truth},
		{Action: httpapi.LocalModelsKitUpdateActionSetAutoUpdate, AutoUpdateEnabled: &falsy},
	} {
		if !validLocalModelsKitActionRequest(valid) {
			t.Fatalf("expected valid request: %+v", valid)
		}
	}

	for _, invalid := range []httpapi.LocalModelsKitUpdateActionRequest{
		{Action: httpapi.LocalModelsKitUpdateActionKind("upgrade")},
		{Action: httpapi.LocalModelsKitUpdateActionCheck, Channel: &badChannel},
		{Action: httpapi.LocalModelsKitUpdateActionCheck, AutoUpdateEnabled: &truth},
		{Action: httpapi.LocalModelsKitUpdateActionRollback, ForceRetry: &truth},
		{Action: httpapi.LocalModelsKitUpdateActionDismiss, Channel: &stable},
		{Action: httpapi.LocalModelsKitUpdateActionSetAutoUpdate},
		{Action: httpapi.LocalModelsKitUpdateActionSetAutoUpdate, AutoUpdateEnabled: &truth, ForceRetry: &truth},
		{Action: httpapi.LocalModelsKitUpdateActionSetAutoUpdate, AutoUpdateEnabled: &truth, Channel: &stable},
	} {
		if validLocalModelsKitActionRequest(invalid) {
			t.Fatalf("expected invalid request: %+v", invalid)
		}
	}
}

func TestValidLocalModelsKitStatus(t *testing.T) {
	neg := int64(-1)
	origin := teamhubinternal.LocalModelsKitOriginActive
	ver := "0.2.0"
	tooLong := strings.Repeat("a", 65)
	tooLongURL := "https://github.com/" + strings.Repeat("a", 500)
	validURL := "https://github.com/simplexai-labs/localmodels/releases/tag/v0.2.0"
	validSkip := "retry_backoff"
	tooLongErr := strings.Repeat("e", 501)
	truth := true

	valid := teamhubinternal.LocalModelsKitUpdateStatus{
		State:                teamhubinternal.LocalModelsKitUpdateStateAvailable,
		CurrentVersion:       &ver,
		CurrentOrigin:        &origin,
		AutoCheckEnabled:     true,
		AutoUpdateEnabled:    &truth,
		PreviousVersion:      &ver,
		ReleaseNotesUrl:      &validURL,
		AutoUpdateSkipReason: &validSkip,
	}
	if !validLocalModelsKitStatus(valid) {
		t.Fatalf("expected valid status")
	}

	badSkipStatus := valid
	badSkipStatus.AutoUpdateSkipReason = &tooLong
	if validLocalModelsKitStatus(badSkipStatus) {
		t.Fatalf("expected oversize auto_update_skip_reason rejected")
	}

	badLastErrStatus := valid
	badLastErrStatus.AutoUpdateLastError = &tooLongErr
	if validLocalModelsKitStatus(badLastErrStatus) {
		t.Fatalf("expected oversize auto_update_last_error rejected")
	}

	badURLStatus := valid
	badURLStatus.ReleaseNotesUrl = &tooLongURL
	if validLocalModelsKitStatus(badURLStatus) {
		t.Fatalf("expected oversize release_notes_url rejected")
	}

	for _, badURL := range []string{
		"javascript:alert(1)",
		"http://github.com/simplexai-labs/localmodels/releases/tag/v0.2.0",
		"https://127.0.0.1/notes",
		"https://127.1/notes",
		"https://0177.0.0.1/notes",
		"https://0x7f.0.0.1/notes",
		"https://192.168.1.1/notes",
		"https://10.0.0.1/notes",
		"https://100.64.0.1/notes",
		"https://[::1]/notes",
		"https://[::ffff:127.0.0.1]/notes",
		"https://[fe80::1]/notes",
		"https://localhost/notes",
		"https://metadata.goog/notes",
		"https://metadata.google.internal/notes",
		"https://intranet.local/notes",
		"https://intranet/notes",
		"https://user:pass@github.com/notes",
		"https://example.com/notes?track=1",
		"https://example.com/notes#frag",
	} {
		u := badURL
		st := valid
		st.ReleaseNotesUrl = &u
		if validLocalModelsKitStatus(st) {
			t.Fatalf("expected invalid release_notes_url %q rejected by validLocalModelsKitStatus", badURL)
		}
	}

	badPrevStatus := valid
	badPrevStatus.PreviousVersion = &tooLong
	if validLocalModelsKitStatus(badPrevStatus) {
		t.Fatalf("expected oversize previous_version rejected")
	}

	badState := valid
	badState.State = "unknown_state"
	if validLocalModelsKitStatus(badState) {
		t.Fatalf("expected bad state rejected")
	}

	badNeg := valid
	badNeg.DownloadBytes = &neg
	if validLocalModelsKitStatus(badNeg) {
		t.Fatalf("expected negative download_bytes rejected")
	}

	badLen := valid
	badLen.AvailableVersion = &tooLong
	if validLocalModelsKitStatus(badLen) {
		t.Fatalf("expected >64 available_version rejected")
	}

	goodCurrentEngines := valid
	ce := map[string]string{"llama.cpp": "b12977", "polystrata": "0.2.20-poly.10-hotfix"}
	goodCurrentEngines.CurrentEngines = &ce
	if !validLocalModelsKitStatus(goodCurrentEngines) {
		t.Fatalf("expected valid current_engines accepted")
	}

	badCurrentEngines := valid
	badCE := map[string]string{"llama.cpp": tooLong}
	badCurrentEngines.CurrentEngines = &badCE
	if validLocalModelsKitStatus(badCurrentEngines) {
		t.Fatalf("expected oversize current_engines value rejected")
	}
}

func TestActOnLocalComputerModelsKitUpdateRejectsInvalidJSONBody(t *testing.T) {
	gin.SetMode(gin.TestMode)
	app := &App{logger: slog.New(slog.DiscardHandler)}
	for _, body := range []string{`{}`, `{"action":"invalid"}`, `{"action":"rollback","force_retry":true}`} {
		recorder := httptest.NewRecorder()
		c, _ := gin.CreateTestContext(recorder)
		c.Request = httptest.NewRequest(http.MethodPost, "/v0/tenants/t1/local-computers/c1/local-models/kit-update/actions", strings.NewReader(body))
		c.Set("request_id", "req_1")
		app.actOnLocalComputerModelsKitUpdate(c)
		if recorder.Code != http.StatusBadRequest || !strings.Contains(recorder.Body.String(), "INVALID_REQUEST") {
			t.Fatalf("body=%s status=%d response=%s", body, recorder.Code, recorder.Body.String())
		}
	}
}
