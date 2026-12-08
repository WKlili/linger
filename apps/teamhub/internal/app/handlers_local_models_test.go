package app

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"slices"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/gin-gonic/gin"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentregistry"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentruntimestate"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/roomagent"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
	"github.com/simplexai-labs/linger/contracts-go/teamhubinternal"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

const storedLocalModelsSnapshotJSON = `{"available":true,"observed_at":"2026-11-13T10:00:00Z","tool_version":"2.0.0",
"pools":[{"id":"gpu:0","kind":"gpu","gpu_index":0,"total_bytes":100,"used_bytes":40,"holders":[]}],
"models":[
 {"id":"qwen3-4b:Q4_K_M","name":"Qwen3 4B","description":"","quant":"Q4_K_M","context_tokens":32768,"vision":false,
  "download_bytes":10,"memory_bytes":40,"fit":"gpu","recommended":false,"availability":{"downloadable":true},
  "pool":"gpu:0","state":"loaded","endpoint":{"base_url":"http://127.0.0.1:18100/v1"},"pi_model":"localmodels-library/localmodels-lib-qwen3-8-27b-iq3s-ud-iq3-s/Qwen3.8-27B-UD-IQ3_S",
  "family":"qwen","publisher":"Alibaba Cloud","architecture":"moe","parameters":"30B","active_parameters":"3B",
  "capabilities":["tool_use","reasoning","coding"],"license":"Apache-2.0",
  "source_url":"https://huggingface.co/Qwen/Qwen3-Coder-30B-A3B-Instruct","prompt_tokens_per_second":612.5,
  "engine":"polystrata","engine_label":"PolyStrata 0.2.19-poly.1 · CUDA","concurrency":1,"host_ram_bytes":19800000000},
 {"id":"quick-install:Q4","name":"Quick Install","description":"","quant":"Q4","context_tokens":8192,"vision":false,
  "download_bytes":10,"memory_bytes":30,"fit":"gpu","recommended":false,"availability":{"downloadable":true},
  "pool":"gpu:0","state":"loaded","endpoint":{"base_url":"http://127.0.0.1:18101/v1"},"pi_model":"localmodels/localmodels-agent"},
 {"id":"idle:Q4","name":"Idle","description":"","quant":"Q4","context_tokens":8192,"vision":false,
  "download_bytes":10,"memory_bytes":30,"fit":"gpu","recommended":false,"availability":{"downloadable":true},
  "pool":"gpu:0","state":"idle","pi_model":"localmodels-library/localmodels-lib-idle-q4/Idle-Q4"},
 {"id":"too-big:Q8","name":"Too Big","description":"","quant":"Q8","context_tokens":8192,"vision":false,
  "download_bytes":10,"memory_bytes":3000,"fit":"none","recommended":false,
  "availability":{"downloadable":false,"reason":{"code":"MEMORY_INSUFFICIENT","need_bytes":3000,"have_bytes":100}},"state":"absent"},
 {"id":"gemma-3:Q4","name":"Gemma 3","description":"","quant":"Q4","context_tokens":8192,"vision":true,
  "download_bytes":10,"memory_bytes":30,"fit":"gpu","recommended":true,"availability":{"downloadable":true},
  "pool":"gpu:0","state":"absent"}]}`

// pi_model is <pi provider>/<pi model id>, what an Agent on runtime pi
// stores as its runtime model; direct-Pi and legacy localmodels-library/
// selectors for the same localmodels-lib-* model match each other.
func TestLocalModelsViewMatchesAgentsToModelsOnTheComputer(t *testing.T) {
	now := time.Date(2026, 11, 13, 10, 0, 30, 0, time.UTC)
	seen := now.Add(-20 * time.Second)
	record := agentruntimestate.LocalModelsRecord{
		ComputerID: "computer_1", DisplayName: "Studio", Status: "online", LastSeenAt: &seen,
		Owner:    agentruntimestate.LocalComputerOwner{TenantID: "tenant_1", OwnerActorID: "actor_owner"},
		Snapshot: json.RawMessage(storedLocalModelsSnapshotJSON),
		Host:     json.RawMessage(`{"platform":"linux","arch":"x86_64","os_label":"Ubuntu","engine_label":"llama.cpp","ram_total_bytes":1,"disk_free_bytes":1,"gpus":[]}`),
		Users: []agentruntimestate.LocalModelUser{
			{AgentID: "agent_1", Name: "Ada", RuntimeModel: "localmodels-library/localmodels-lib-qwen3-8-27b-iq3s-ud-iq3-s/Qwen3.8-27B-UD-IQ3_S"},
			{AgentID: "agent_2", Name: "Bea", RuntimeModel: "localmodels/localmodels-agent"},
			{AgentID: "agent_3", Name: "Cy", RuntimeModel: "localmodels-lib-qwen3-8-27b-iq3s-ud-iq3-s/Qwen3.8-27B-UD-IQ3_S"},
			{AgentID: "agent_4", Name: "Di", RuntimeModel: "pi-default"},
			{AgentID: "agent_5", Name: "Eve", RuntimeModel: "localmodels-library/localmodels-lib-idle-q4/Idle-Q4"},
			{AgentID: "agent_6", Name: "Fay", RuntimeModel: "other-provider/Qwen3.8-27B-UD-IQ3_S"},
		},
	}
	view, err := localModelsView(record, "actor_owner", now)
	if err != nil {
		t.Fatal(err)
	}
	if !view.ViewerIsOwner || !view.Available || view.Reason != nil || view.Computer.Status != httpapi.LocalModelsComputerOnline ||
		view.Computer.Host == nil || view.Computer.Host.OsLabel != "Ubuntu" || view.ToolVersion == nil || *view.ToolVersion != "2.0.0" ||
		view.ObservedAt == nil || len(view.Pools) != 1 || len(view.Models) != 5 {
		t.Fatalf("view=%+v", view)
	}
	if users := view.Models[0].UsedBy; len(users) != 2 || users[0].AgentId != "agent_1" || users[0].Name != "Ada" || users[1].AgentId != "agent_3" || users[1].Name != "Cy" {
		t.Fatalf("loaded model users=%+v", users)
	}
	first := view.Models[0].Model
	if first.Family == nil || *first.Family != httpapi.LocalModelFamilyQwen ||
		first.Publisher == nil || *first.Publisher != "Alibaba Cloud" ||
		first.Architecture == nil || *first.Architecture != httpapi.LocalModelArchitectureMoe ||
		first.Parameters == nil || *first.Parameters != "30B" ||
		first.ActiveParameters == nil || *first.ActiveParameters != "3B" ||
		first.Capabilities == nil || !slices.Equal(*first.Capabilities, []httpapi.LocalModelCapability{httpapi.LocalModelCapabilityToolUse, httpapi.LocalModelCapabilityReasoning, httpapi.LocalModelCapabilityCoding}) ||
		first.License == nil || *first.License != "Apache-2.0" ||
		first.SourceUrl == nil || *first.SourceUrl != "https://huggingface.co/Qwen/Qwen3-Coder-30B-A3B-Instruct" ||
		first.PromptTokensPerSecond == nil || *first.PromptTokensPerSecond != 612.5 ||
		first.Engine == nil || *first.Engine != httpapi.LocalModelEnginePolystrata ||
		first.EngineLabel == nil || *first.EngineLabel != "PolyStrata 0.2.19-poly.1 · CUDA" ||
		first.Concurrency == nil || *first.Concurrency != 1 ||
		first.HostRamBytes == nil || *first.HostRamBytes != 19800000000 {
		t.Fatalf("rich model fields=%+v", first)
	}
	if users := view.Models[1].UsedBy; len(users) != 1 || users[0].AgentId != "agent_2" {
		t.Fatalf("Quick Install model users=%+v", users)
	}
	if users := view.Models[2].UsedBy; len(users) != 1 || users[0].AgentId != "agent_5" {
		t.Fatalf("idle model users=%+v", users)
	}
	directSnapshot := strings.Replace(
		storedLocalModelsSnapshotJSON,
		`"pi_model":"localmodels-library/localmodels-lib-idle-q4/Idle-Q4"`,
		`"pi_model":"localmodels-lib-idle-q4/Idle-Q4"`,
		1,
	)
	directRecord := record
	directRecord.Snapshot = json.RawMessage(directSnapshot)
	directView, err := localModelsView(directRecord, "actor_owner", now)
	if err != nil {
		t.Fatal(err)
	}
	if users := directView.Models[2].UsedBy; len(users) != 1 || users[0].AgentId != "agent_5" {
		t.Fatalf("direct pi_model must match legacy Agent selector: users=%+v", users)
	}
	if view.Models[3].Model.Pool != nil || view.Models[3].Model.Fit != "none" || len(view.Models[3].UsedBy) != 0 {
		t.Fatalf("a model that fits nowhere has no pool: %+v", view.Models[3])
	}
	if users := view.Models[4].UsedBy; users == nil || len(users) != 0 {
		t.Fatalf("a model not on the Computer has no users: %+v", users)
	}

	stale := now.Add(-2 * time.Minute)
	record.LastSeenAt = &stale
	view, err = localModelsView(record, "actor_member", now)
	if err != nil || view.ViewerIsOwner || view.Computer.Status != httpapi.LocalModelsComputerOffline {
		t.Fatalf("stale Computer for a member: view=%+v err=%v", view, err)
	}
}

func TestLocalModelsViewAttributesLegacyLocalAgentSentinelToSingleDirectPiTarget(t *testing.T) {
	now := time.Date(2026, 11, 13, 10, 0, 30, 0, time.UTC)
	seen := now.Add(-10 * time.Second)
	multiModelSnapshot := `{"available":true,"observed_at":"2026-11-13T10:00:00Z","tool_version":"2.0.0","pools":[],"models":[
	 {"id":"idle:Q4","name":"Idle","description":"","quant":"Q4","context_tokens":8192,"vision":false,
	  "download_bytes":10,"memory_bytes":30,"fit":"gpu","recommended":false,"availability":{"downloadable":true},
	  "state":"idle","pi_model":"localmodels-lib-idle-q4/Idle-Q4"},
	 {"id":"qwen3-4b:Q4_K_M","name":"Qwen3 4B","description":"","quant":"Q4_K_M","context_tokens":32768,"vision":false,
	  "download_bytes":10,"memory_bytes":40,"fit":"gpu","recommended":false,"availability":{"downloadable":true},
	  "state":"loaded","pi_model":"localmodels-lib-qwen3-4b/Qwen3-4B"}
	]}`
	record := agentruntimestate.LocalModelsRecord{
		ComputerID: "computer_1", DisplayName: "Studio", Status: "online", LastSeenAt: &seen,
		Owner:    agentruntimestate.LocalComputerOwner{TenantID: "tenant_1", OwnerActorID: "actor_owner"},
		Snapshot: json.RawMessage(multiModelSnapshot),
		Users: []agentruntimestate.LocalModelUser{
			{AgentID: "agent_legacy", Name: "Legacy Local", RuntimeModel: "localmodels/localmodels-agent"},
		},
	}
	view, err := localModelsView(record, "actor_owner", now)
	if err != nil {
		t.Fatal(err)
	}
	if len(view.Models[0].UsedBy) != 0 {
		t.Fatalf("idle model must not also claim legacy sentinel when a loaded model exists: %+v", view.Models[0].UsedBy)
	}
	if users := view.Models[1].UsedBy; len(users) != 1 || users[0].AgentId != "agent_legacy" {
		t.Fatalf("loaded model must claim legacy local sentinel: %+v", users)
	}

	// Single idle model still receives the legacy local sentinel.
	singleIdleSnapshot := `{"available":true,"observed_at":"2026-11-13T10:00:00Z","tool_version":"2.0.0","pools":[],"models":[
	 {"id":"idle:Q4","name":"Idle","description":"","quant":"Q4","context_tokens":8192,"vision":false,
	  "download_bytes":10,"memory_bytes":30,"fit":"gpu","recommended":false,"availability":{"downloadable":true},
	  "state":"idle","pi_model":"localmodels-lib-idle-q4/Idle-Q4"}
	]}`
	record.Snapshot = json.RawMessage(singleIdleSnapshot)
	singleView, err := localModelsView(record, "actor_owner", now)
	if err != nil {
		t.Fatal(err)
	}
	if users := singleView.Models[0].UsedBy; len(users) != 1 || users[0].AgentId != "agent_legacy" {
		t.Fatalf("single direct-Pi local model must claim legacy local sentinel: %+v", users)
	}

	// Failed rows are excluded and loading takes precedence over idle.
	failedAndLoadingSnapshot := `{"available":true,"observed_at":"2026-11-13T10:00:00Z","tool_version":"2.0.0","pools":[],"models":[
	 {"id":"failed:Q4","name":"Failed","description":"","quant":"Q4","context_tokens":8192,"vision":false,
	  "download_bytes":10,"memory_bytes":30,"fit":"gpu","recommended":false,"availability":{"downloadable":true},
	  "state":"failed","pi_model":"localmodels-lib-failed-q4/Failed-Q4"},
	 {"id":"idle:Q4","name":"Idle","description":"","quant":"Q4","context_tokens":8192,"vision":false,
	  "download_bytes":10,"memory_bytes":30,"fit":"gpu","recommended":false,"availability":{"downloadable":true},
	  "state":"idle","pi_model":"localmodels-lib-idle-q4/Idle-Q4"},
	 {"id":"loading:Q4","name":"Loading","description":"","quant":"Q4","context_tokens":8192,"vision":false,
	  "download_bytes":10,"memory_bytes":30,"fit":"gpu","recommended":false,"availability":{"downloadable":true},
	  "state":"loading","pi_model":"localmodels-lib-loading-q4/Loading-Q4"}
	]}`
	record.Snapshot = json.RawMessage(failedAndLoadingSnapshot)
	priorityView, err := localModelsView(record, "actor_owner", now)
	if err != nil {
		t.Fatal(err)
	}
	if len(priorityView.Models[0].UsedBy) != 0 || len(priorityView.Models[1].UsedBy) != 0 {
		t.Fatalf("failed and idle rows must not claim legacy sentinel when loading exists: failed=%+v idle=%+v", priorityView.Models[0].UsedBy, priorityView.Models[1].UsedBy)
	}
	if users := priorityView.Models[2].UsedBy; len(users) != 1 || users[0].AgentId != "agent_legacy" {
		t.Fatalf("loading model must claim legacy local sentinel: %+v", users)
	}
}

// The folder a gateway cause names is a path on the owner's machine: only
// the owner, who can rename it, reads it.
func TestLocalModelsViewShowsTheCausePathOnlyToTheOwner(t *testing.T) {
	snapshot := strings.Replace(storedLocalModelsSnapshotJSON, `"state":"idle"`,
		`"state":"failed","error":{"code":"GATEWAY_REGISTRATION_FAILED","cause":"GATEWAY_HOME_NOT_PRIVATE","path":"/home/ana/.local/share/localmodels/tools/gateway-home"}`, 1)
	record := agentruntimestate.LocalModelsRecord{
		ComputerID: "computer_1", DisplayName: "Studio", Status: "offline",
		Owner:    agentruntimestate.LocalComputerOwner{TenantID: "tenant_1", OwnerActorID: "actor_owner"},
		Snapshot: json.RawMessage(snapshot),
	}
	for viewer, wantPath := range map[string]bool{"actor_owner": true, "actor_member": false} {
		view, err := localModelsView(record, viewer, time.Now())
		if err != nil {
			t.Fatal(err)
		}
		failed := view.Models[2].Model.Error
		if failed == nil || failed.Cause == nil || *failed.Cause != httpapi.LocalModelErrorCauseGatewayHomeNotPrivate ||
			(failed.Path != nil) != wantPath {
			t.Fatalf("%s: error=%+v", viewer, failed)
		}
	}
}

func TestLocalModelsViewWithoutSnapshotIsNotReported(t *testing.T) {
	view, err := localModelsView(agentruntimestate.LocalModelsRecord{ComputerID: "computer_1", DisplayName: "Studio", Status: "offline"}, "actor_owner", time.Now())
	if err != nil || view.Available || view.Reason == nil || view.Reason.Code != httpapi.LocalModelsViewNotReported ||
		view.ObservedAt != nil || view.Pools == nil || view.Models == nil || view.Computer.Status != httpapi.LocalModelsComputerOffline {
		t.Fatalf("view=%+v err=%v", view, err)
	}
	encoded, err := json.Marshal(view)
	if err != nil {
		t.Fatal(err)
	}
	var shape map[string]any
	if err := json.Unmarshal(encoded, &shape); err != nil || shape["pools"] == nil || shape["models"] == nil {
		t.Fatalf("lists must encode as arrays: %s", encoded)
	}
}

func TestValidLocalModelAction(t *testing.T) {
	list := func(values ...string) *[]string { return &values }
	for _, test := range []struct {
		name    string
		modelID string
		request httpapi.LocalModelActionRequest
		want    bool
	}{
		{"download", "qwen3-4b:Q4_K_M", httpapi.LocalModelActionRequest{Action: "download"}, true},
		{"load making room", "qwen3-4b:Q4_K_M", httpapi.LocalModelActionRequest{Action: "load", UnloadFirst: list("a:1", "b:2")}, true},
		{"refresh is not public", "qwen3-4b:Q4_K_M", httpapi.LocalModelActionRequest{Action: "refresh"}, false},
		{"bad model id", "../etc", httpapi.LocalModelActionRequest{Action: "unload"}, false},
		{"unload_first only with load", "m:1", httpapi.LocalModelActionRequest{Action: "unload", UnloadFirst: list("a:1")}, false},
		{"empty unload_first", "m:1", httpapi.LocalModelActionRequest{Action: "load", UnloadFirst: list()}, false},
		{"duplicate unload_first", "m:1", httpapi.LocalModelActionRequest{Action: "load", UnloadFirst: list("a:1", "a:1")}, false},
		{"unloads itself", "m:1", httpapi.LocalModelActionRequest{Action: "load", UnloadFirst: list("m:1")}, false},
	} {
		if got := validLocalModelAction(test.modelID, test.request); got != test.want {
			t.Errorf("%s: got %v", test.name, got)
		}
	}
}

func TestValidLocalModelsSnapshot(t *testing.T) {
	var snapshot teamhubinternal.LocalModelsSnapshot
	if err := json.Unmarshal([]byte(storedLocalModelsSnapshotJSON), &snapshot); err != nil {
		t.Fatal(err)
	}
	if !validLocalModelsSnapshot(snapshot) {
		t.Fatal("a valid snapshot was refused")
	}
	reason := &teamhubinternal.LocalModelsUnavailableReason{Code: "TOOL_NOT_INSTALLED"}
	unavailable := teamhubinternal.LocalModelsSnapshot{ObservedAt: snapshot.ObservedAt, Reason: reason}
	if !validLocalModelsSnapshot(unavailable) {
		t.Fatal("an unavailable library with its reason was refused")
	}
	for name, mutate := range map[string]func(*teamhubinternal.LocalModelsSnapshot){
		"available with a reason": func(s *teamhubinternal.LocalModelsSnapshot) { s.Reason = reason },
		"unavailable, no reason":  func(s *teamhubinternal.LocalModelsSnapshot) { s.Available = false },
		"no observation time":     func(s *teamhubinternal.LocalModelsSnapshot) { s.ObservedAt = time.Time{} },
		"unknown state":           func(s *teamhubinternal.LocalModelsSnapshot) { s.Models[0].State = "paused" },
		"duplicate model":         func(s *teamhubinternal.LocalModelsSnapshot) { s.Models[1].Id = s.Models[0].Id },
		"unknown pool kind":       func(s *teamhubinternal.LocalModelsSnapshot) { s.Pools[0].Kind = "tpu" },
		"unknown unavailable code": func(s *teamhubinternal.LocalModelsSnapshot) {
			s.Available, s.Reason = false, &teamhubinternal.LocalModelsUnavailableReason{Code: "X"}
		},
		"unknown family": func(s *teamhubinternal.LocalModelsSnapshot) {
			f := teamhubinternal.LocalModelFamily("unknown")
			s.Models[0].Family = &f
		},
		"unknown architecture": func(s *teamhubinternal.LocalModelsSnapshot) {
			a := teamhubinternal.LocalModelArchitecture("ssm")
			s.Models[0].Architecture = &a
		},
		"unknown capability": func(s *teamhubinternal.LocalModelsSnapshot) {
			c := []teamhubinternal.LocalModelCapability{"audio"}
			s.Models[0].Capabilities = &c
		},
		"duplicate capability": func(s *teamhubinternal.LocalModelsSnapshot) {
			c := []teamhubinternal.LocalModelCapability{teamhubinternal.LocalModelCapabilityVision, teamhubinternal.LocalModelCapabilityVision}
			s.Models[0].Capabilities = &c
		},
		"non-https source_url": func(s *teamhubinternal.LocalModelsSnapshot) {
			u := "http://huggingface.co/Qwen/Qwen3-4B"
			s.Models[0].SourceUrl = &u
		},
		"unknown error cause": func(s *teamhubinternal.LocalModelsSnapshot) {
			c := teamhubinternal.LocalModelErrorCause("DISK_LOCKED")
			s.Models[0].State = teamhubinternal.LocalModelStateFailed
			s.Models[0].Error = &teamhubinternal.LocalModelError{Code: "GATEWAY_REGISTRATION_FAILED", Cause: &c}
		},
		"negative prompt_tokens_per_second": func(s *teamhubinternal.LocalModelsSnapshot) {
			p := float32(-1)
			s.Models[0].PromptTokensPerSecond = &p
		},
		"unknown engine": func(s *teamhubinternal.LocalModelsSnapshot) {
			e := teamhubinternal.LocalModelEngine("vllm")
			s.Models[0].Engine = &e
		},
		"zero concurrency": func(s *teamhubinternal.LocalModelsSnapshot) {
			c := 0
			s.Models[0].Concurrency = &c
		},
		"negative host_ram_bytes": func(s *teamhubinternal.LocalModelsSnapshot) {
			r := int64(-1)
			s.Models[0].HostRamBytes = &r
		},
		"concurrency_probing outside loading": func(s *teamhubinternal.LocalModelsSnapshot) {
			p := true
			s.Models[0].ConcurrencyProbing = &p
		},
	} {
		var copied teamhubinternal.LocalModelsSnapshot
		if err := json.Unmarshal([]byte(storedLocalModelsSnapshotJSON), &copied); err != nil {
			t.Fatal(err)
		}
		mutate(&copied)
		if validLocalModelsSnapshot(copied) {
			t.Errorf("%s: accepted", name)
		}
	}
}

func TestLocalModelsViewShowsDebugConfigPathOnlyToOwner(t *testing.T) {
	snapshot := strings.TrimSuffix(storedLocalModelsSnapshotJSON, "}") +
		`,"debug":{"mode":"tiny","source":"user_config","config_path":"/home/ana/.config/localmodels/debug.json"}}`
	record := agentruntimestate.LocalModelsRecord{
		ComputerID: "computer_1", DisplayName: "Studio", Status: "online",
		Owner:    agentruntimestate.LocalComputerOwner{TenantID: "tenant_1", OwnerActorID: "actor_owner"},
		Snapshot: json.RawMessage(snapshot),
	}
	for viewer, wantPath := range map[string]bool{"actor_owner": true, "actor_member": false} {
		view, err := localModelsView(record, viewer, time.Now())
		if err != nil {
			t.Fatal(err)
		}
		if view.Debug == nil || view.Debug.Mode != httpapi.LocalModelsDebugModeTiny ||
			view.Debug.Source != httpapi.LocalModelsDebugSourceUserConfig ||
			(view.Debug.ConfigPath != nil) != wantPath {
			t.Fatalf("%s: debug=%+v", viewer, view.Debug)
		}
	}
}

func TestSanitizeLocalModelsSnapshotForwardCompatibility(t *testing.T) {
	var snapshot teamhubinternal.LocalModelsSnapshot
	if err := json.Unmarshal([]byte(storedLocalModelsSnapshotJSON), &snapshot); err != nil {
		t.Fatal(err)
	}
	badFamily := teamhubinternal.LocalModelFamily("new_vendor")
	badArch := teamhubinternal.LocalModelArchitecture("ssm")
	badCaps := []teamhubinternal.LocalModelCapability{"vision", "vision", "audio"}
	badCause := teamhubinternal.LocalModelErrorCause("FUTURE_CAUSE")
	path := "/tmp/x"
	badNote := teamhubinternal.LocalModelNoteCode("FUTURE_NOTE")
	badEngine := teamhubinternal.LocalModelEngine("future_engine")
	badConcurrency := 0
	badHostRam := int64(-5)
	probingOnFailed := true
	snapshot.Models[0].Family = &badFamily
	snapshot.Models[0].Architecture = &badArch
	snapshot.Models[0].Capabilities = &badCaps
	snapshot.Models[0].Engine = &badEngine
	snapshot.Models[0].Concurrency = &badConcurrency
	snapshot.Models[0].ConcurrencyProbing = &probingOnFailed
	snapshot.Models[0].HostRamBytes = &badHostRam
	snapshot.Models[0].State = teamhubinternal.LocalModelStateFailed
	snapshot.Models[0].Error = &teamhubinternal.LocalModelError{Code: "FUTURE_CODE", Cause: &badCause, Path: &path}
	snapshot.Models[2].Note = &teamhubinternal.LocalModelNote{Code: badNote}
	snapshot.Models[3].Availability.Reason = &teamhubinternal.LocalModelAvailabilityReason{Code: "FUTURE_REASON"}

	sanitizeLocalModelsSnapshot(&snapshot)
	if !validLocalModelsSnapshot(snapshot) {
		t.Fatal("sanitized snapshot was rejected")
	}
	if snapshot.Models[0].Family == nil || *snapshot.Models[0].Family != teamhubinternal.LocalModelFamilyOther ||
		snapshot.Models[0].Architecture != nil ||
		snapshot.Models[0].Engine != nil ||
		snapshot.Models[0].Concurrency != nil ||
		snapshot.Models[0].ConcurrencyProbing != nil ||
		snapshot.Models[0].HostRamBytes != nil ||
		snapshot.Models[0].Capabilities == nil || !slices.Equal(*snapshot.Models[0].Capabilities, []teamhubinternal.LocalModelCapability{teamhubinternal.LocalModelCapabilityVision}) ||
		snapshot.Models[0].Error.Code != teamhubinternal.UNKNOWNERROR || snapshot.Models[0].Error.Cause != nil || snapshot.Models[0].Error.Path != nil ||
		snapshot.Models[2].Note != nil ||
		snapshot.Models[3].Availability.Reason.Code != teamhubinternal.LocalModelAvailabilityUnavailable {
		t.Fatalf("unexpected sanitized models: %+v", snapshot.Models)
	}
}

func TestLocalModelsViewPassesThroughConcurrencyProbingWhileLoading(t *testing.T) {
	probingSnapshot := strings.Replace(storedLocalModelsSnapshotJSON,
		`"state":"idle"`,
		`"state":"loading","concurrency_probing":true`, 1)
	var internal teamhubinternal.LocalModelsSnapshot
	if err := json.Unmarshal([]byte(probingSnapshot), &internal); err != nil {
		t.Fatal(err)
	}
	if !validLocalModelsSnapshot(internal) {
		t.Fatal("loading snapshot with concurrency_probing=true was rejected")
	}
	record := agentruntimestate.LocalModelsRecord{
		ComputerID: "computer_1", DisplayName: "Studio", Status: "online",
		Owner:    agentruntimestate.LocalComputerOwner{TenantID: "tenant_1", OwnerActorID: "actor_owner"},
		Snapshot: json.RawMessage(probingSnapshot),
	}
	view, err := localModelsView(record, "actor_owner", time.Now())
	if err != nil {
		t.Fatal(err)
	}
	probingModel := view.Models[2].Model
	if probingModel.State != httpapi.LocalModelStateLoading || probingModel.ConcurrencyProbing == nil || !*probingModel.ConcurrencyProbing {
		t.Fatalf("probing model = %+v, want state=loading concurrency_probing=true", probingModel)
	}
}

func TestLocalModelsViewRedactsStoragePathsForNonOwnersAndKeepsOfflineHost(t *testing.T) {
	storageJSON := `,"storage":{"dir":"/home/alice/.simplexai/runtime/localmodels/models/models","primary_path":"/home/alice/.simplexai/runtime/localmodels/models/models/idle.gguf","dedicated_dir":false,"disk_bytes":1024,"files_present":true,"files":[{"path":"/home/alice/.simplexai/runtime/localmodels/models/models/idle.gguf","role":"weights","size_bytes":1024,"present":true,"shared":false}]}`
	snapshot := strings.Replace(storedLocalModelsSnapshotJSON, `"state":"idle"`, `"state":"idle"`+storageJSON, 1)
	hostJSON := `{"platform":"linux","arch":"x86_64","os_label":"Ubuntu","engine_label":"llama.cpp","ram_total_bytes":1,"disk_free_bytes":1,"models_dir":"/home/alice/.simplexai/runtime/localmodels/models/models","models_dir_exists":true,"gpus":[]}`

	record := agentruntimestate.LocalModelsRecord{
		ComputerID: "computer_1", DisplayName: "Studio", Status: "offline",
		Owner:    agentruntimestate.LocalComputerOwner{TenantID: "tenant_1", OwnerActorID: "actor_owner"},
		Snapshot: json.RawMessage(snapshot),
		Host:     json.RawMessage(hostJSON),
	}

	ownerView, err := localModelsView(record, "actor_owner", time.Now())
	if err != nil {
		t.Fatal(err)
	}
	if ownerView.Computer.Status != httpapi.LocalModelsComputerOffline ||
		ownerView.Computer.Host == nil ||
		ownerView.Computer.Host.ModelsDir == nil ||
		*ownerView.Computer.Host.ModelsDir != "/home/alice/.simplexai/runtime/localmodels/models/models" ||
		ownerView.Computer.Host.ModelsDirExists == nil ||
		!*ownerView.Computer.Host.ModelsDirExists {
		t.Fatalf("owner offline host lost storage fields: %+v", ownerView.Computer.Host)
	}
	if ownerView.Models[2].Model.Storage == nil ||
		ownerView.Models[2].Model.Storage.PrimaryPath != "/home/alice/.simplexai/runtime/localmodels/models/models/idle.gguf" {
		t.Fatalf("owner model lost storage: %+v", ownerView.Models[2].Model.Storage)
	}

	memberView, err := localModelsView(record, "actor_member", time.Now())
	if err != nil {
		t.Fatal(err)
	}
	if memberView.Computer.Host == nil || memberView.Computer.Host.ModelsDir != nil || memberView.Computer.Host.ModelsDirExists != nil {
		t.Fatalf("non-owner saw host storage fields: %+v", memberView.Computer.Host)
	}
	for _, entry := range memberView.Models {
		if entry.Model.Storage != nil {
			t.Fatalf("non-owner saw model storage on %s: %+v", entry.Model.Id, entry.Model.Storage)
		}
	}
	encodedMember, err := json.Marshal(memberView)
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(encodedMember), "/home/alice") || strings.Contains(string(encodedMember), `"models_dir"`) || strings.Contains(string(encodedMember), `"storage"`) {
		t.Fatalf("non-owner serialized localModelsView leaked host path: %s", encodedMember)
	}

	// Offline Computer with no snapshot still preserves host.models_dir for owner only.
	noSnap := record
	noSnap.Snapshot = nil
	ownerNoSnap, err := localModelsView(noSnap, "actor_owner", time.Now())
	if err != nil {
		t.Fatal(err)
	}
	if ownerNoSnap.Computer.Host == nil || ownerNoSnap.Computer.Host.ModelsDir == nil {
		t.Fatalf("owner without snapshot lost host.models_dir: %+v", ownerNoSnap.Computer.Host)
	}
	memberNoSnap, err := localModelsView(noSnap, "actor_member", time.Now())
	if err != nil {
		t.Fatal(err)
	}
	if memberNoSnap.Computer.Host == nil || memberNoSnap.Computer.Host.ModelsDir != nil || memberNoSnap.Computer.Host.ModelsDirExists != nil {
		t.Fatalf("non-owner without snapshot saw host storage fields: %+v", memberNoSnap.Computer.Host)
	}
}

func TestSanitizeLocalModelsSnapshotStorage(t *testing.T) {
	var snapshot teamhubinternal.LocalModelsSnapshot
	if err := json.Unmarshal([]byte(storedLocalModelsSnapshotJSON), &snapshot); err != nil {
		t.Fatal(err)
	}
	rawDir := "  /tmp/models  "
	exists := true
	snapshot.Host = &teamhubinternal.LocalModelHost{
		Platform:        teamhubinternal.LocalModelHostPlatformLinux,
		Arch:            teamhubinternal.LocalModelHostArchX8664,
		OsLabel:         "Ubuntu",
		EngineLabel:     "llama.cpp",
		RamTotalBytes:   1,
		DiskFreeBytes:   1,
		ModelsDir:       &rawDir,
		ModelsDirExists: &exists,
		Gpus:            []teamhubinternal.LocalModelGpu{},
	}
	// Idle model with dirty storage fields gets sanitized.
	snapshot.Models[2].Storage = &teamhubinternal.LocalModelStorage{
		Dir:          "  /tmp/models  ",
		PrimaryPath:  "  /tmp/models/m.gguf  ",
		DedicatedDir: false,
		DiskBytes:    -10,
		FilesPresent: true,
		Files: []teamhubinternal.LocalModelStorageFile{
			{Path: "  /tmp/models/m.gguf ", Role: "future_role", SizeBytes: -5, Present: true, Shared: false},
			{Path: "   ", Role: teamhubinternal.LocalModelStorageFileRoleMmproj, SizeBytes: 100, Present: true, Shared: true},
		},
	}
	// Absent model must have storage cleared.
	snapshot.Models[4].Storage = &teamhubinternal.LocalModelStorage{
		Dir: "/tmp/models", PrimaryPath: "/tmp/models/a.gguf",
		Files: []teamhubinternal.LocalModelStorageFile{{Path: "/tmp/models/a.gguf", Role: teamhubinternal.LocalModelStorageFileRoleWeights}},
	}

	sanitizeLocalModelsSnapshot(&snapshot)
	if !validLocalModelsSnapshot(snapshot) {
		t.Fatal("sanitized snapshot with storage was rejected")
	}
	if snapshot.Host.ModelsDir == nil || *snapshot.Host.ModelsDir != "/tmp/models" {
		t.Fatalf("sanitized host models_dir = %+v", snapshot.Host.ModelsDir)
	}
	if got := snapshot.Models[2].Storage; got == nil || got.Dir != "/tmp/models" || got.PrimaryPath != "/tmp/models/m.gguf" ||
		got.DiskBytes != 0 || len(got.Files) != 1 || got.Files[0].Role != teamhubinternal.LocalModelStorageFileRoleOther || got.Files[0].SizeBytes != 0 {
		t.Fatalf("sanitized model storage = %+v", got)
	}
	if snapshot.Models[4].Storage != nil {
		t.Fatalf("absent model retained storage: %+v", snapshot.Models[4].Storage)
	}
}

func TestValidLocalModelActionForce(t *testing.T) {
	yes := true
	if !validLocalModelAction("qwen3-4b:Q4_K_M", httpapi.LocalModelActionRequest{Action: httpapi.LocalModelActionRequestLoad, Force: &yes}) {
		t.Fatal("load with force=true should be valid")
	}
	for _, action := range []httpapi.LocalModelActionRequestAction{
		httpapi.LocalModelActionRequestDownload,
		httpapi.LocalModelActionRequestCancel,
		httpapi.LocalModelActionRequestUnload,
		httpapi.LocalModelActionRequestRemove,
	} {
		if validLocalModelAction("qwen3-4b:Q4_K_M", httpapi.LocalModelActionRequest{Action: action, Force: &yes}) {
			t.Errorf("%s with force=true should be rejected", action)
		}
	}
}
func TestValidLocalModelActionSupportsSmokeTestAndLoadOverrides(t *testing.T) {
	boolPtr := func(v bool) *bool { return &v }
	int64Ptr := func(v int64) *int64 { return &v }
	for _, test := range []struct {
		name    string
		modelID string
		request httpapi.LocalModelActionRequest
		want    bool
	}{
		{"smoke_test default", "hf-qwen-qwen3-4b:Q4_K_M", httpapi.LocalModelActionRequest{Action: httpapi.LocalModelActionRequestSmokeTest}, true},
		{"smoke_test 4096", "hf-qwen-qwen3-4b:Q4_K_M", httpapi.LocalModelActionRequest{Action: httpapi.LocalModelActionRequestSmokeTest, ContextTokens: int64Ptr(4096)}, true},
		{"smoke_test 2048", "hf-qwen-qwen3-4b:Q4_K_M", httpapi.LocalModelActionRequest{Action: httpapi.LocalModelActionRequestSmokeTest, ContextTokens: int64Ptr(2048)}, true},
		{"smoke_test invalid ctx", "hf-qwen-qwen3-4b:Q4_K_M", httpapi.LocalModelActionRequest{Action: httpapi.LocalModelActionRequestSmokeTest, ContextTokens: int64Ptr(1024)}, false},
		{"smoke_test forbids force", "hf-qwen-qwen3-4b:Q4_K_M", httpapi.LocalModelActionRequest{Action: httpapi.LocalModelActionRequestSmokeTest, Force: boolPtr(true)}, false},
		{"load force and ctx", "hf-qwen-qwen3-4b:Q4_K_M", httpapi.LocalModelActionRequest{Action: httpapi.LocalModelActionRequestLoad, Force: boolPtr(true), ContextTokens: int64Ptr(8192)}, true},
		{"load ctx too small", "hf-qwen-qwen3-4b:Q4_K_M", httpapi.LocalModelActionRequest{Action: httpapi.LocalModelActionRequestLoad, ContextTokens: int64Ptr(256)}, false},
		{"unload forbids force", "hf-qwen-qwen3-4b:Q4_K_M", httpapi.LocalModelActionRequest{Action: httpapi.LocalModelActionRequestUnload, Force: boolPtr(true)}, false},
	} {
		if got := validLocalModelAction(test.modelID, test.request); got != test.want {
			t.Errorf("%s: got %v, want %v", test.name, got, test.want)
		}
	}
}

func TestWriteLocalModelsErrorDetailsPreservesNoRoomRefusalFields(t *testing.T) {
	gin.SetMode(gin.TestMode)
	recorder := httptest.NewRecorder()
	ctx, _ := gin.CreateTestContext(recorder)
	ctx.Set("request_id", "req-local-model-test")
	need, free, shortfall := int64(12_000_000_000), int64(8_000_000_000), int64(4_000_000_000)
	canForce := true
	refusal := &roomagent.LocalModelActionRefusal{
		Code: "LOAD_NO_ROOM", Pool: "unified", NeedBytes: &need, FreeBytes: &free,
		ShortfallBytes: &shortfall, CanForce: &canForce,
	}
	app := &App{}
	app.writeLocalModelsErrorDetails(ctx, httpapi.LocalModelsErrorCodeLOCALMODELNOROOM, localModelRefusalDetails(refusal))

	if recorder.Code != http.StatusConflict {
		t.Fatalf("status = %d, want 409", recorder.Code)
	}
	var payload struct {
		Error struct {
			Code    string `json:"code"`
			Details []struct {
				Field  string `json:"field"`
				Reason string `json:"reason"`
			} `json:"details"`
		} `json:"error"`
	}
	if err := json.Unmarshal(recorder.Body.Bytes(), &payload); err != nil {
		t.Fatal(err)
	}
	if payload.Error.Code != string(httpapi.LocalModelsErrorCodeLOCALMODELNOROOM) {
		t.Fatalf("error code = %q", payload.Error.Code)
	}
	got := map[string]string{}
	for _, item := range payload.Error.Details {
		got[item.Field] = item.Reason
	}
	want := map[string]string{
		"pool":            "unified",
		"need_bytes":      "12000000000",
		"free_bytes":      "8000000000",
		"shortfall_bytes": "4000000000",
		"can_force":       "true",
	}
	for k, v := range want {
		if got[k] != v {
			t.Errorf("details[%q] = %q, want %q (all=%v)", k, got[k], v, got)
		}
	}
}
func TestWriteLocalModelsRefusalPreservesStructuredByteDetailsAndNeverReturns401(t *testing.T) {
	gin.SetMode(gin.TestMode)
	a := &App{logger: slog.New(slog.NewTextHandler(io.Discard, nil))}
	need := int64(8_000_000_000)
	free := int64(2_000_000_000)

	recorder := httptest.NewRecorder()
	c, _ := gin.CreateTestContext(recorder)
	c.Set("request_id", "req_refusal")
	a.writeMappedLocalModelRefusal(c, "computer_1", "load", &roomagent.LocalModelActionRefusal{
		Code: "LOAD_NO_ROOM", Pool: "gpu:0", NeedBytes: &need, FreeBytes: &free,
	})
	if recorder.Code != http.StatusConflict {
		t.Fatalf("status=%d body=%s", recorder.Code, recorder.Body.String())
	}
	var resp httpapi.LocalModelsErrorResponse
	if err := json.Unmarshal(recorder.Body.Bytes(), &resp); err != nil {
		t.Fatal(err)
	}
	if resp.Error.Code != httpapi.LocalModelsErrorCodeLOCALMODELNOROOM ||
		resp.Error.Pool == nil || *resp.Error.Pool != "gpu:0" ||
		resp.Error.NeedBytes == nil || *resp.Error.NeedBytes != need ||
		resp.Error.FreeBytes == nil || *resp.Error.FreeBytes != free {
		t.Fatalf("refusal response=%+v", resp.Error)
	}

	// Hub auth refusals MUST return HTTP 409 (never HTTP 401, which logs Web out).
	for _, code := range []string{"HUB_AUTH_REQUIRED", "HUB_FORBIDDEN"} {
		rec := httptest.NewRecorder()
		ctx, _ := gin.CreateTestContext(rec)
		ctx.Set("request_id", "req_hub")
		a.writeMappedLocalModelRefusal(ctx, "computer_1", "custom_download", &roomagent.LocalModelActionRefusal{Code: code})
		if rec.Code != http.StatusConflict {
			t.Fatalf("%s returned status %d, want 409 (never 401)", code, rec.Code)
		}
	}
}

func TestSanitizeAndValidateElasticAdmissionSnapshotFields(t *testing.T) {
	var snapshot teamhubinternal.LocalModelsSnapshot
	if err := json.Unmarshal([]byte(storedLocalModelsSnapshotJSON), &snapshot); err != nil {
		t.Fatal(err)
	}
	minBytes := int64(4_000_000_000)
	degraded, forced := true, true
	retries := 2
	kv := teamhubinternal.LocalModelKvQuantQ80
	reason := teamhubinternal.LocalModelDegradationReasonReducedContext
	snapshot.Models[0].MinimumMemoryBytes = &minBytes
	snapshot.Models[0].Degraded = &degraded
	snapshot.Models[0].RequestedPosture = &teamhubinternal.LocalModelPosture{ContextTokens: 65536, Slots: 2}
	snapshot.Models[0].EffectivePosture = &teamhubinternal.LocalModelPosture{ContextTokens: 32768, Slots: 1, KvCacheQuant: &kv}
	snapshot.Models[0].DegradationReason = &reason
	pressurePool := teamhubinternal.LocalModelPoolId("unified")
	pressureFree := int64(1_000_000_000)
	pressureBudget := int64(8_000_000_000)
	snapshot.Models[0].MemoryPressureWarning = &teamhubinternal.LocalModelPressureWarning{
		Level: teamhubinternal.LocalModelPressureWarningLevelSoft, Pool: &pressurePool, FreeBytes: &pressureFree, BudgetBytes: &pressureBudget,
	}
	snapshot.Models[0].OomRetries = &retries
	snapshot.Models[0].Forced = &forced
	if !validLocalModelsSnapshot(snapshot) {
		t.Fatal("valid elastic admission snapshot was rejected")
	}

	// Unknown future enums and invalid values are sanitized forward-compatibly.
	badMin := int64(-10)
	badReason := teamhubinternal.LocalModelDegradationReason("future_reason")
	badKV := teamhubinternal.LocalModelKvQuant("fp8")
	badLevel := teamhubinternal.LocalModelPressureWarningLevel("critical")
	badRetries := -1
	snapshot.Models[0].MinimumMemoryBytes = &badMin
	snapshot.Models[0].DegradationReason = &badReason
	snapshot.Models[0].EffectivePosture.KvCacheQuant = &badKV
	snapshot.Models[0].MemoryPressureWarning.Level = badLevel
	snapshot.Models[0].OomRetries = &badRetries
	sanitizeLocalModelsSnapshot(&snapshot)
	if !validLocalModelsSnapshot(snapshot) {
		t.Fatal("sanitized elastic admission snapshot was rejected")
	}
	if snapshot.Models[0].MinimumMemoryBytes != nil || snapshot.Models[0].DegradationReason != nil ||
		snapshot.Models[0].EffectivePosture.KvCacheQuant != nil || snapshot.Models[0].MemoryPressureWarning != nil ||
		snapshot.Models[0].OomRetries != nil {
		t.Fatalf("unexpected remaining invalid elastic fields: %+v", snapshot.Models[0])
	}
}

func TestSanitizeLocalModelsSnapshotCatalogMetadata(t *testing.T) {
	var snapshot teamhubinternal.LocalModelsSnapshot
	if err := json.Unmarshal([]byte(storedLocalModelsSnapshotJSON), &snapshot); err != nil {
		t.Fatal(err)
	}
	group, name := "inkling-2-mini", "  Inkling 2 Mini  "
	rank, score := int64(1), 53
	bits, speed := float32(3.5), float32(95)
	fits, best := true, true
	method := teamhubinternal.LocalModelQuantMethodGsqRco
	fidelity := teamhubinternal.LocalModelQuantFidelityHighFidelityCompact
	engineName := teamhubinternal.LocalModelEngineDisplayNamePolyStrata
	mode := teamhubinternal.LocalModelOffloadModeGpuResident
	reasons := []teamhubinternal.LocalModelRecommendationReason{
		teamhubinternal.LocalModelRecommendationReasonBestQualityForHardware,
		"future_reason",
		teamhubinternal.LocalModelRecommendationReasonPolystrataEngine,
		teamhubinternal.LocalModelRecommendationReasonPolystrataEngine,
	}
	model := &snapshot.Models[0]
	model.FitsNow, model.BestForHost, model.BestForTier = &fits, &best, &best
	model.GroupId, model.DisplayName = &group, &name
	model.SuitabilityRank, model.QualityScore = &rank, &score
	model.BitsPerWeight, model.EstimatedTokensPerSecond = &bits, &speed
	model.QuantMethod, model.QuantFidelity = &method, &fidelity
	model.EngineDisplayName, model.OffloadMode = &engineName, &mode
	model.RecommendationReasons = &reasons
	model.BaselineComparison = &teamhubinternal.LocalModelBaselineComparison{
		ReferenceQuant: "UD-Q4_K_XL", DownloadSavedBytes: 6206228070, MemorySavedBytes: 5476083302, ContextDeltaTokens: -1024,
	}
	sanitizeLocalModelsSnapshot(&snapshot)
	if !validLocalModelsSnapshot(snapshot) {
		t.Fatal("catalog metadata snapshot was rejected")
	}
	if *model.DisplayName != "Inkling 2 Mini" || *model.GroupId != group || model.BaselineComparison == nil ||
		model.BestForTier == nil || !*model.BestForTier ||
		len(*model.RecommendationReasons) != 2 || model.QuantFidelity == nil || model.EstimatedTokensPerSecond == nil {
		t.Fatalf("valid catalog metadata was not kept: %+v", model)
	}

	// Values a newer catalog sends outside this TeamHub's enums or ranges drop the field.
	badGroup := "Not A Slug"
	badRank, badScore := int64(0), 101
	badBits, badSpeed := float32(40), float32(0)
	badMethod := teamhubinternal.LocalModelQuantMethod("future_method")
	badFidelity := teamhubinternal.LocalModelQuantFidelity("future_tier")
	badEngine := teamhubinternal.LocalModelEngineDisplayName("FutureEngine")
	badMode := teamhubinternal.LocalModelOffloadMode("future_mode")
	onlyUnknown := []teamhubinternal.LocalModelRecommendationReason{"future_reason"}
	model.GroupId, model.SuitabilityRank, model.QualityScore = &badGroup, &badRank, &badScore
	model.BitsPerWeight, model.EstimatedTokensPerSecond = &badBits, &badSpeed
	model.QuantMethod, model.QuantFidelity = &badMethod, &badFidelity
	model.EngineDisplayName, model.OffloadMode = &badEngine, &badMode
	model.RecommendationReasons = &onlyUnknown
	model.BaselineComparison = &teamhubinternal.LocalModelBaselineComparison{ReferenceQuant: "UD-Q4_K_XL", DownloadSavedBytes: -1}
	sanitizeLocalModelsSnapshot(&snapshot)
	if !validLocalModelsSnapshot(snapshot) {
		t.Fatal("sanitized catalog metadata snapshot was rejected")
	}
	if model.GroupId != nil || model.SuitabilityRank != nil || model.QualityScore != nil || model.BitsPerWeight != nil ||
		model.EstimatedTokensPerSecond != nil || model.QuantMethod != nil || model.QuantFidelity != nil ||
		model.EngineDisplayName != nil || model.OffloadMode != nil || model.RecommendationReasons != nil ||
		model.BaselineComparison != nil {
		t.Fatalf("unexpected remaining invalid catalog fields: %+v", model)
	}
}

func TestLocalModelRefusalDetailsIncludesInvalidStateDetail(t *testing.T) {
	details := localModelRefusalDetails(&roomagent.LocalModelActionRefusal{
		Code:   "INVALID_STATE",
		Detail: "  Model is retired; remove it to free disk space.  ",
	})
	if len(details) != 1 || details[0].Field != "detail" || details[0].Reason != "Model is retired; remove it to free disk space." {
		t.Fatalf("details = %+v, want single trimmed detail entry", details)
	}
	other := localModelRefusalDetails(&roomagent.LocalModelActionRefusal{
		Code:   "JOB_RUNNING",
		Detail: "internal detail",
	})
	if len(other) != 0 {
		t.Fatalf("non-INVALID_STATE details = %+v, want empty", other)
	}
}

func TestValidLocalModelsSnapshotAcceptsUpTo1024ModelsAndMlxEngine(t *testing.T) {
	now := time.Now().UTC()
	makeModels := func(count int) []teamhubinternal.LocalModel {
		models := make([]teamhubinternal.LocalModel, count)
		mlx := teamhubinternal.LocalModelEngineMlx
		for i := range count {
			models[i] = teamhubinternal.LocalModel{
				Id:           "model-" + strconv.Itoa(i) + ":Q4",
				Name:         "Model",
				Description:  "Desc",
				Quant:        "Q4",
				Fit:          teamhubinternal.LocalModelFitUnified,
				State:        teamhubinternal.LocalModelStateAbsent,
				Availability: teamhubinternal.LocalModelAvailability{Downloadable: true},
				Engine:       &mlx,
			}
		}
		return models
	}

	for _, count := range []int{300, 1024} {
		snap := teamhubinternal.LocalModelsSnapshot{
			Available:  true,
			ObservedAt: now,
			Pools:      []teamhubinternal.LocalModelPool{},
			Models:     makeModels(count),
		}
		sanitizeLocalModelsSnapshot(&snap)
		if !validLocalModelsSnapshot(snap) {
			t.Fatalf("expected snapshot with %d models to be valid", count)
		}
		if snap.Models[0].Engine == nil || *snap.Models[0].Engine != teamhubinternal.LocalModelEngineMlx {
			t.Fatalf("expected mlx engine preserved, got %+v", snap.Models[0].Engine)
		}
	}

	overLimit := teamhubinternal.LocalModelsSnapshot{
		Available:  true,
		ObservedAt: now,
		Pools:      []teamhubinternal.LocalModelPool{},
		Models:     makeModels(1025),
	}
	if validLocalModelsSnapshot(overLimit) {
		t.Fatal("expected snapshot with 1025 models to be rejected")
	}
}

func TestSanitizeLocalModelsSnapshotPreservesUnknownErrorRefusalMetadata(t *testing.T) {
	var snapshot teamhubinternal.LocalModelsSnapshot
	if err := json.Unmarshal([]byte(storedLocalModelsSnapshotJSON), &snapshot); err != nil {
		t.Fatal(err)
	}
	pool := "gpu:0"
	need := int64(12_000_000_000)
	free := int64(8_000_000_000)
	shortfall := int64(4_000_000_000)
	canForce := true
	badCause := teamhubinternal.LocalModelErrorCause("FUTURE_CAUSE")
	path := "/tmp/x"
	snapshot.Models[0].State = teamhubinternal.LocalModelStateFailed
	snapshot.Models[0].Error = &teamhubinternal.LocalModelError{
		Code:           teamhubinternal.LocalModelErrorCode("FUTURE_MEMORY_CODE"),
		Cause:          &badCause,
		Path:           &path,
		Pool:           &pool,
		NeedBytes:      &need,
		FreeBytes:      &free,
		ShortfallBytes: &shortfall,
		CanForce:       &canForce,
	}

	badPool := "npu:0"
	snapshot.Models[1].State = teamhubinternal.LocalModelStateFailed
	snapshot.Models[1].Error = &teamhubinternal.LocalModelError{
		Code:      teamhubinternal.LocalModelErrorCode("FUTURE_NPU_CODE"),
		Pool:      &badPool,
		NeedBytes: &need,
		CanForce:  &canForce,
	}

	sanitizeLocalModelsSnapshot(&snapshot)
	if !validLocalModelsSnapshot(snapshot) {
		t.Fatal("sanitized snapshot with unknown error refusal metadata was rejected")
	}
	err0 := snapshot.Models[0].Error
	if err0 == nil || err0.Code != teamhubinternal.UNKNOWNERROR || err0.Cause != nil || err0.Path != nil ||
		err0.Pool == nil || *err0.Pool != "gpu:0" ||
		err0.NeedBytes == nil || *err0.NeedBytes != need ||
		err0.FreeBytes == nil || *err0.FreeBytes != free ||
		err0.ShortfallBytes == nil || *err0.ShortfallBytes != shortfall ||
		err0.CanForce == nil || !*err0.CanForce {
		t.Fatalf("unexpected sanitized error 0: %+v", err0)
	}
	err1 := snapshot.Models[1].Error
	if err1 == nil || err1.Code != teamhubinternal.UNKNOWNERROR || err1.Pool != nil ||
		err1.NeedBytes == nil || *err1.NeedBytes != need ||
		err1.CanForce == nil || !*err1.CanForce {
		t.Fatalf("unexpected sanitized error 1: %+v", err1)
	}
}

func TestValidLocalModelActionUpgradeEngine(t *testing.T) {
	yes := true
	if !validLocalModelAction("qwen3-4b:Q4_K_M", httpapi.LocalModelActionRequest{Action: httpapi.LocalModelActionRequestUpgradeEngine}) {
		t.Fatal("upgrade_engine should be valid")
	}
	if !validLocalModelAction("qwen3-4b:Q4_K_M", httpapi.LocalModelActionRequest{Action: httpapi.LocalModelActionRequestUpgradeEngine, DeferUntilIdle: &yes}) {
		t.Fatal("upgrade_engine with defer_until_idle should be valid")
	}
	if !validLocalModelAction("qwen3-4b:Q4_K_M", httpapi.LocalModelActionRequest{Action: httpapi.LocalModelActionRequestUpgradeEngine, ForceTerminate: &yes}) {
		t.Fatal("upgrade_engine with force_terminate should be valid")
	}
	if validLocalModelAction("qwen3-4b:Q4_K_M", httpapi.LocalModelActionRequest{Action: httpapi.LocalModelActionRequestUpgradeEngine, DeferUntilIdle: &yes, ForceTerminate: &yes}) {
		t.Fatal("upgrade_engine with both defer_until_idle and force_terminate should be rejected")
	}
	if validLocalModelAction("qwen3-4b:Q4_K_M", httpapi.LocalModelActionRequest{Action: httpapi.LocalModelActionRequestLoad, DeferUntilIdle: &yes}) {
		t.Fatal("defer_until_idle on load should be rejected")
	}
	if validLocalModelAction("qwen3-4b:Q4_K_M", httpapi.LocalModelActionRequest{Action: httpapi.LocalModelActionRequestUpgradeEngine, Force: &yes}) {
		t.Fatal("force on upgrade_engine should be rejected")
	}
}

func TestSanitizeAndValidateEngineUpdateSnapshotFields(t *testing.T) {
	var snapshot teamhubinternal.LocalModelsSnapshot
	if err := json.Unmarshal([]byte(storedLocalModelsSnapshotJSON), &snapshot); err != nil {
		t.Fatal(err)
	}
	installed, target := "0.2.19-poly.1", "0.2.20-poly.1"
	dl, delta := int64(120_000_000), int64(-10_000_000)
	reuses, restart := true, true
	notes := "Fixes crash in /Users/alice/secret/run.sh and https://user:pass@example.com/a?token=secret"
	detail := "open /home/bob/.linger/engine: Bearer supersecretvalue123456"
	path := "/home/bob/.linger/engine"
	rolledBack := teamhubinternal.LocalModelEngineUpgradeStateRolledBack
	snapshot.Models[0].EngineUpdate = &teamhubinternal.LocalModelEngineUpdate{
		Available:        true,
		Upgradeable:      true,
		InstalledVersion: &installed,
		TargetVersion:    &target,
		DownloadBytes:    &dl,
		DiskDeltaBytes:   &delta,
		ReusesWeights:    &reuses,
		RequiresRestart:  &restart,
		ReleaseNotes:     &notes,
		UpgradeState:     &rolledBack,
		Error: &teamhubinternal.LocalModelError{
			Code:   teamhubinternal.HEALTHCHECKFAILED,
			Detail: &detail,
			Path:   &path,
		},
	}
	// Absent row must have engine_update stripped cleanly.
	snapshot.Models[4].EngineUpdate = &teamhubinternal.LocalModelEngineUpdate{Available: true, Upgradeable: true}

	sanitizeLocalModelsSnapshot(&snapshot)
	if !validLocalModelsSnapshot(snapshot) {
		t.Fatal("sanitized engine_update snapshot was rejected")
	}
	if snapshot.Models[4].EngineUpdate != nil {
		t.Fatalf("absent model should not keep engine_update: %+v", snapshot.Models[4].EngineUpdate)
	}
	eu := snapshot.Models[0].EngineUpdate
	if eu == nil || eu.ReleaseNotes == nil || eu.Error == nil || eu.Error.Detail == nil {
		t.Fatalf("unexpected engine_update: %+v", eu)
	}
	for _, forbidden := range []string{"/Users/alice", "user:pass", "token=secret", "/home/bob", "supersecretvalue"} {
		if strings.Contains(*eu.ReleaseNotes, forbidden) || strings.Contains(*eu.Error.Detail, forbidden) {
			t.Fatalf("scrubbing leaked %q: notes=%q detail=%q", forbidden, *eu.ReleaseNotes, *eu.Error.Detail)
		}
	}

	// Non-owner public view must strip engine_update.error.path and detail.
	raw, err := json.Marshal(snapshot)
	if err != nil {
		t.Fatal(err)
	}
	now := time.Now().UTC()
	seen := now.Add(-5 * time.Second)
	record := agentruntimestate.LocalModelsRecord{
		ComputerID: "computer_1", DisplayName: "Studio", Status: "online", LastSeenAt: &seen,
		Owner:    agentruntimestate.LocalComputerOwner{TenantID: "tenant_1", OwnerActorID: "actor_owner"},
		Snapshot: raw,
	}
	memberView, err := localModelsView(record, "actor_member", now)
	if err != nil {
		t.Fatal(err)
	}
	memberEU := memberView.Models[0].Model.EngineUpdate
	if memberEU == nil || memberEU.Error == nil || memberEU.Error.Path != nil || memberEU.Error.Detail != nil {
		t.Fatalf("non-owner view must omit engine_update error path and detail: %+v", memberEU)
	}
}

type fakeLocalModelRuntimeReader struct {
	computer       agentruntimestate.LocalComputer
	record         agentruntimestate.LocalModelsRecord
	localModelsErr error
}

func (f *fakeLocalModelRuntimeReader) GetLocalComputer(_ context.Context, _ string) (agentruntimestate.LocalComputer, error) {
	return f.computer, nil
}

func (f *fakeLocalModelRuntimeReader) LocalModels(_ context.Context, _, _, _ string) (agentruntimestate.LocalModelsRecord, error) {
	if f.localModelsErr != nil {
		return agentruntimestate.LocalModelsRecord{}, f.localModelsErr
	}
	return f.record, nil
}

type fakeLocalModelAgentController struct {
	busy           []agentregistry.BusyComputerAgent
	busyCalls      int
	terminateCalls int
	lastTarget     string
}

func (f *fakeLocalModelAgentController) BusyComputerModelAgents(_ context.Context, _, _, _, targetPiModel string, _ bool) ([]agentregistry.BusyComputerAgent, error) {
	f.busyCalls++
	f.lastTarget = targetPiModel
	return f.busy, nil
}

func (f *fakeLocalModelAgentController) TerminateComputerModelWork(_ context.Context, _, _, _, targetPiModel string, _ bool) ([]agentruntimestate.TerminatedLocalRun, error) {
	f.terminateCalls++
	f.lastTarget = targetPiModel
	return nil, nil
}

type fakeLocalComputerManager struct {
	roomagent.LocalComputerManagement
	commands []roomagent.LocalModelActionCommand
	refusal  *roomagent.LocalModelActionRefusal
}

func (f *fakeLocalComputerManager) ActOnLocalModels(_ context.Context, cmd roomagent.LocalModelActionCommand) (*roomagent.LocalModelActionRefusal, error) {
	f.commands = append(f.commands, cmd)
	return f.refusal, nil
}

func TestActOnLocalComputerModelUpgradeEngineFlow(t *testing.T) {
	gin.SetMode(gin.TestMode)
	now := time.Now().UTC()
	seen := now.Add(-5 * time.Second)
	computer := agentruntimestate.LocalComputer{
		ComputerID: "computer_1", Status: "online", LastSeenAt: &seen,
		Owner: agentruntimestate.LocalComputerOwner{TenantID: "tenant_1", OwnerActorID: "actor_owner"},
	}
	record := agentruntimestate.LocalModelsRecord{
		ComputerID: "computer_1", DisplayName: "Studio", Status: "online", LastSeenAt: &seen,
		Owner:    computer.Owner,
		Snapshot: json.RawMessage(storedLocalModelsSnapshotJSON),
	}

	call := func(app *App, viewerActorID, modelID, body string) *httptest.ResponseRecorder {
		t.Helper()
		rec := httptest.NewRecorder()
		c, _ := gin.CreateTestContext(rec)
		req := httptest.NewRequest(http.MethodPost, "/v0/tenants/tenant_1/local-computers/computer_1/local-models/"+modelID+"/actions", bytes.NewBufferString(body))
		req.Header.Set("Content-Type", "application/json")
		c.Request = req
		c.Params = gin.Params{
			{Key: "tenantId", Value: "tenant_1"},
			{Key: "computerId", Value: "computer_1"},
			{Key: "modelId", Value: modelID},
		}
		c.Set("request_id", "req-ue")
		c.Set(principalKey, principal{
			Session: store.GetActiveSessionRow{HumanTenantID: "tenant_1", HumanActorID: viewerActorID},
		})
		app.actOnLocalComputerModel(c)
		return rec
	}

	t.Run("non_owner_is_forbidden", func(t *testing.T) {
		mgr := &fakeLocalComputerManager{}
		app := &App{
			logger:                  slog.Default(),
			localModelRuntimeReader: &fakeLocalModelRuntimeReader{computer: computer, record: record},
			localModelAgents:        &fakeLocalModelAgentController{},
			localComputers:          mgr,
		}
		rec := call(app, "actor_member", "qwen3-4b:Q4_K_M", `{"action":"upgrade_engine"}`)
		if rec.Code != http.StatusForbidden {
			t.Fatalf("status = %d, want 403 body=%s", rec.Code, rec.Body.String())
		}
		if len(mgr.commands) != 0 {
			t.Fatal("non-owner should not reach Daemon")
		}
	})

	t.Run("busy_loaded_model_returns_409_AGENT_HAS_ACTIVE_RUNS", func(t *testing.T) {
		mgr := &fakeLocalComputerManager{}
		agents := &fakeLocalModelAgentController{
			busy: []agentregistry.BusyComputerAgent{{AgentID: "agent_1", Name: "Ada"}},
		}
		app := &App{
			logger:                  slog.Default(),
			localModelRuntimeReader: &fakeLocalModelRuntimeReader{computer: computer, record: record},
			localModelAgents:        agents,
			localComputers:          mgr,
		}
		rec := call(app, "actor_owner", "qwen3-4b:Q4_K_M", `{"action":"upgrade_engine"}`)
		if rec.Code != http.StatusConflict {
			t.Fatalf("status = %d, want 409 body=%s", rec.Code, rec.Body.String())
		}
		var payload struct {
			Error struct {
				Code    string `json:"code"`
				Details []struct {
					Field  string `json:"field"`
					Reason string `json:"reason"`
				} `json:"details"`
			} `json:"error"`
		}
		if err := json.Unmarshal(rec.Body.Bytes(), &payload); err != nil {
			t.Fatal(err)
		}
		if payload.Error.Code != "AGENT_HAS_ACTIVE_RUNS" || len(payload.Error.Details) != 1 || payload.Error.Details[0].Field != "agent" || payload.Error.Details[0].Reason != "Ada" {
			t.Fatalf("unexpected 409 payload: %+v", payload)
		}
		if len(mgr.commands) != 0 {
			t.Fatal("busy loaded model must refuse before calling Daemon")
		}
	})

	t.Run("defer_until_idle_bypasses_busy_check_and_forwards", func(t *testing.T) {
		mgr := &fakeLocalComputerManager{}
		agents := &fakeLocalModelAgentController{
			busy: []agentregistry.BusyComputerAgent{{AgentID: "agent_1", Name: "Ada"}},
		}
		app := &App{
			logger:                  slog.Default(),
			localModelRuntimeReader: &fakeLocalModelRuntimeReader{computer: computer, record: record},
			localModelAgents:        agents,
			localComputers:          mgr,
		}
		rec := call(app, "actor_owner", "qwen3-4b:Q4_K_M", `{"action":"upgrade_engine","defer_until_idle":true}`)
		if rec.Code != http.StatusAccepted {
			t.Fatalf("status = %d, want 202 body=%s", rec.Code, rec.Body.String())
		}
		if agents.busyCalls != 0 || agents.terminateCalls != 0 {
			t.Fatalf("defer_until_idle should bypass busy/terminate checks, got busy=%d term=%d", agents.busyCalls, agents.terminateCalls)
		}
		if len(mgr.commands) != 1 || mgr.commands[0].Action != "upgrade_engine" || !mgr.commands[0].DeferUntilIdle {
			t.Fatalf("forwarded commands = %+v", mgr.commands)
		}
	})

	t.Run("force_terminate_stops_active_runs_and_forwards", func(t *testing.T) {
		mgr := &fakeLocalComputerManager{}
		agents := &fakeLocalModelAgentController{}
		app := &App{
			logger:                  slog.Default(),
			localModelRuntimeReader: &fakeLocalModelRuntimeReader{computer: computer, record: record},
			localModelAgents:        agents,
			localComputers:          mgr,
		}
		rec := call(app, "actor_owner", "qwen3-4b:Q4_K_M", `{"action":"upgrade_engine","force_terminate":true}`)
		if rec.Code != http.StatusAccepted {
			t.Fatalf("status = %d, want 202 body=%s", rec.Code, rec.Body.String())
		}
		if agents.terminateCalls != 1 {
			t.Fatalf("terminateCalls = %d, want 1", agents.terminateCalls)
		}
		if len(mgr.commands) != 1 || !mgr.commands[0].ForceTerminate {
			t.Fatalf("forwarded commands = %+v", mgr.commands)
		}
	})

	t.Run("local_models_snapshot_read_error_fails_closed", func(t *testing.T) {
		for _, tc := range []struct {
			name   string
			err    error
			status int
		}{
			{name: "not_found", err: agentruntimestate.ErrNotFound, status: http.StatusNotFound},
			{name: "storage_error", err: errors.New("db unavailable"), status: http.StatusInternalServerError},
		} {
			t.Run(tc.name, func(t *testing.T) {
				mgr := &fakeLocalComputerManager{}
				app := &App{
					logger:                  slog.Default(),
					localModelRuntimeReader: &fakeLocalModelRuntimeReader{computer: computer, localModelsErr: tc.err},
					localModelAgents:        &fakeLocalModelAgentController{},
					localComputers:          mgr,
				}
				rec := call(app, "actor_owner", "qwen3-4b:Q4_K_M", `{"action":"upgrade_engine"}`)
				if rec.Code != tc.status {
					t.Fatalf("status = %d, want %d body=%s", rec.Code, tc.status, rec.Body.String())
				}
				if len(mgr.commands) != 0 {
					t.Fatalf("guard must fail closed without forwarding to Daemon, got %+v", mgr.commands)
				}
			})
		}
	})

	t.Run("daemon_refusals_map_to_ENGINE_UPGRADE_UNSUPPORTED_and_MODEL_BUSY", func(t *testing.T) {
		for _, code := range []string{"ENGINE_UPGRADE_UNSUPPORTED", "MODEL_BUSY"} {
			mgr := &fakeLocalComputerManager{refusal: &roomagent.LocalModelActionRefusal{Code: code}}
			app := &App{
				logger:                  slog.Default(),
				localModelRuntimeReader: &fakeLocalModelRuntimeReader{computer: computer, record: record},
				localModelAgents:        &fakeLocalModelAgentController{},
				localComputers:          mgr,
			}
			rec := call(app, "actor_owner", "idle:Q4", `{"action":"upgrade_engine"}`)
			if rec.Code != http.StatusConflict || !strings.Contains(rec.Body.String(), `"`+code+`"`) {
				t.Fatalf("code=%s: status=%d body=%s", code, rec.Code, rec.Body.String())
			}
		}
	})
}

func TestWriteLocalModelsCustomFailureMappings(t *testing.T) {
	gin.SetMode(gin.TestMode)
	a := &App{logger: slog.New(slog.NewTextHandler(io.Discard, nil))}
	for _, test := range []struct {
		name       string
		err        error
		wantStatus int
		wantCode   string
	}{
		{"unsupported daemon", roomagent.ErrLocalModelsCustomUnsupported, http.StatusConflict, string(httpapi.LocalModelsErrorCodeLOCALMODELSCUSTOMUNSUPPORTED)},
		{"hub unreachable", &roomagent.LocalModelsCustomError{Code: "HUB_UNREACHABLE"}, http.StatusBadGateway, string(httpapi.LocalModelsErrorCodeLOCALMODELHUBUNREACHABLE)},
		{"hub auth never 401", &roomagent.LocalModelsCustomError{Code: "HUB_AUTH_REQUIRED"}, http.StatusConflict, string(httpapi.LocalModelsErrorCodeLOCALMODELHUBAUTHREQUIRED)},
		{"invalid repo spec", &roomagent.LocalModelsCustomError{Code: "INVALID_REPO_SPEC"}, http.StatusBadRequest, "INVALID_REQUEST"},
		{"deadline exceeded", context.DeadlineExceeded, http.StatusGatewayTimeout, string(httpapi.LocalModelsErrorCodeLOCALMODELACTIONUNCONFIRMED)},
	} {
		rec := httptest.NewRecorder()
		c, _ := gin.CreateTestContext(rec)
		c.Set("request_id", "req_custom")
		a.writeLocalModelsCustomFailure(c, "computer_1", "probe", test.err)
		if rec.Code != test.wantStatus || !strings.Contains(rec.Body.String(), `"code":"`+test.wantCode+`"`) {
			t.Fatalf("%s: status=%d body=%s", test.name, rec.Code, rec.Body.String())
		}
	}
}

func TestCustomProbeInvalidRequestNeverEchoesHubToken(t *testing.T) {
	gin.SetMode(gin.TestMode)
	var logs bytes.Buffer
	a := &App{logger: slog.New(slog.NewJSONHandler(&logs, nil))}
	secret := "hf_abcdefghijklmnopqrstuvwxyz123456"
	rec := httptest.NewRecorder()
	c, _ := gin.CreateTestContext(rec)
	c.Request = httptest.NewRequest(http.MethodPost, "/v0/tenants/t1/local-computers/c1/local-models/custom/probe",
		strings.NewReader(`{"target":"","token":"`+secret+`"}`))
	c.Set("request_id", "req_bad_probe")
	a.probeLocalComputerCustomModel(c)
	if rec.Code != http.StatusBadRequest || strings.Contains(rec.Body.String(), secret) || strings.Contains(logs.String(), secret) {
		t.Fatalf("status=%d body=%s logs=%s", rec.Code, rec.Body.String(), logs.String())
	}
}

func TestLocalModelsViewScrubsDiagnosticLogForNonOwnersAndSanitizesCustomFields(t *testing.T) {
	hfSecret := "hf_secretToken1234567890abcd"
	msSecret := "ms-secret_token_1234567890abcd"
	customSnapshot := `{
		"available":true,"observed_at":"2026-11-26T10:00:00Z","tool_version":"2.1.0",
		"host":{"platform":"darwin","arch":"arm64","os_label":"macOS 15","engine_label":"MLX","ram_total_bytes":100,"disk_free_bytes":100,"gpus":[],"supported_formats":["mlx","gguf","gguf","unknown_fmt"]},
		"pools":[{"id":"unified","kind":"unified","total_bytes":100,"used_bytes":10,"holders":[]}],
		"models":[{
			"id":"hf-qwen-qwen3-4b:Q4_K_M","name":"Qwen3 4B","description":"","quant":"Q4_K_M","context_tokens":32768,"vision":false,
			"download_bytes":10,"memory_bytes":40,"fit":"unified","recommended":false,"availability":{"downloadable":true},
			"pool":"unified","state":"idle","engine":"mlx","origin":"custom",
			"download":{"step":"download","downloaded_bytes":5,"total_bytes":10,"shard_index":1,"shard_count":3},
			"custom":{"hub":"huggingface","repo_id":"Qwen/Qwen3-4B-GGUF","variant_id":"Q4_K_M","format":"gguf","shard_count":3,"url":"https://huggingface.co/Qwen/Qwen3-4B-GGUF"},
			"verification":{
				"status":"failed",
				"failure":{
					"kind":"unsupported_architecture",
					"code":"UNSUPPORTED_ARCHITECTURE",
					"context_tokens":4096,
					"diagnostic_log":"failed auth ` + hfSecret + ` and ` + msSecret + ` ` + strings.Repeat("x", 4500) + `"
				}
			}
		}]
	}`
	var internal teamhubinternal.LocalModelsSnapshot
	if err := json.Unmarshal([]byte(customSnapshot), &internal); err != nil {
		t.Fatal(err)
	}
	sanitizeLocalModelsSnapshot(&internal)
	if !validLocalModelsSnapshot(internal) {
		t.Fatal("sanitized custom snapshot was rejected")
	}
	if internal.Host == nil || internal.Host.SupportedFormats == nil ||
		!slices.Equal(*internal.Host.SupportedFormats, []teamhubinternal.LocalModelFormat{teamhubinternal.LocalModelFormatMlx, teamhubinternal.LocalModelFormatGguf}) {
		t.Fatalf("supported_formats=%+v", internal.Host)
	}
	diag := *internal.Models[0].Verification.Failure.DiagnosticLog
	if strings.Contains(diag, hfSecret) || strings.Contains(diag, msSecret) || len([]rune(diag)) > 4000 {
		t.Fatalf("diagnostic_log not redacted or capped: len=%d containsHF=%v containsMS=%v", len([]rune(diag)), strings.Contains(diag, hfSecret), strings.Contains(diag, msSecret))
	}

	sanitizedJSON, err := json.Marshal(internal)
	if err != nil {
		t.Fatal(err)
	}
	hostJSON, err := json.Marshal(internal.Host)
	if err != nil {
		t.Fatal(err)
	}
	record := agentruntimestate.LocalModelsRecord{
		ComputerID: "computer_1", DisplayName: "Mac", Status: "online",
		Owner:    agentruntimestate.LocalComputerOwner{TenantID: "tenant_1", OwnerActorID: "actor_owner"},
		Snapshot: sanitizedJSON,
		Host:     hostJSON,
	}
	for viewer, wantDiag := range map[string]bool{"actor_owner": true, "actor_member": false} {
		view, err := localModelsView(record, viewer, time.Now())
		if err != nil {
			t.Fatal(err)
		}
		got := view.Models[0].Model
		if got.Origin == nil || *got.Origin != httpapi.LocalModelOriginCustom ||
			got.Engine == nil || *got.Engine != httpapi.LocalModelEngineMlx ||
			got.Custom == nil || got.Custom.RepoId != "Qwen/Qwen3-4B-GGUF" ||
			got.Download == nil || got.Download.ShardIndex == nil || *got.Download.ShardIndex != 1 ||
			got.Verification == nil || got.Verification.Failure == nil ||
			(got.Verification.Failure.DiagnosticLog != nil) != wantDiag {
			t.Fatalf("%s: got=%+v", viewer, got)
		}
	}
}

func TestValidCustomDownloadAndProbeRejectPathTraversal(t *testing.T) {
	goodFiles := []string{"Q4_K_M/model.gguf"}
	goodMmproj := "mmproj-F16.gguf"
	goodRev := "main"
	if !validCustomDownloadInput(httpapi.LocalModelCustomDownloadInput{
		Hub:       httpapi.LocalModelCustomHubHuggingface,
		RepoId:    "bartowski/SmolLM2-135M-Instruct-GGUF",
		VariantId: "Q4_K_M",
		Revision:  &goodRev,
		Files:     &goodFiles,
		Mmproj:    &goodMmproj,
	}) {
		t.Fatal("expected valid custom download input to pass")
	}
	for _, badFile := range []string{"../../.bashrc", "/tmp/evil", `..\startup\evil.cmd`, "C:/evil.gguf", "a//b.gguf"} {
		files := []string{badFile}
		if validCustomDownloadInput(httpapi.LocalModelCustomDownloadInput{
			Hub: httpapi.LocalModelCustomHubHuggingface, RepoId: "bartowski/SmolLM2", VariantId: "Q4_K_M", Files: &files,
		}) {
			t.Fatalf("expected files=[%q] to be rejected", badFile)
		}
		f := badFile
		if validCustomDownloadInput(httpapi.LocalModelCustomDownloadInput{
			Hub: httpapi.LocalModelCustomHubHuggingface, RepoId: "bartowski/SmolLM2", VariantId: "Q4_K_M", Mmproj: &f,
		}) {
			t.Fatalf("expected mmproj=%q to be rejected", badFile)
		}
		if validCustomProbeRequest(httpapi.LocalModelCustomProbeRequest{Target: "bartowski/SmolLM2", FileName: &f}) {
			t.Fatalf("expected probe file_name=%q to be rejected", badFile)
		}
	}
	for _, badRepo := range []string{"../evil", "org/..", "a/b/c", "single"} {
		if validCustomDownloadInput(httpapi.LocalModelCustomDownloadInput{
			Hub: httpapi.LocalModelCustomHubHuggingface, RepoId: badRepo, VariantId: "Q4_K_M",
		}) {
			t.Fatalf("expected repo_id=%q to be rejected", badRepo)
		}
	}
	badRev := "../main"
	if validCustomDownloadInput(httpapi.LocalModelCustomDownloadInput{
		Hub: httpapi.LocalModelCustomHubHuggingface, RepoId: "bartowski/SmolLM2", VariantId: "Q4_K_M", Revision: &badRev,
	}) {
		t.Fatal("expected traversal revision to be rejected")
	}
}
