package daemon

import (
	"context"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/localmodels"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/protocol"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider/native"
	localworkspace "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/workspace"
)

type coldCacheLibrary struct {
	fakeLocalModels
	instance *localmodels.PiModelInstance
	disk     bool
	checks   int
}

func (l *coldCacheLibrary) LoadedPiModel(model string) *localmodels.PiModelInstance {
	if model != localmodels.NormalizeLocalPiModel(localRunModel) {
		return nil
	}
	return l.instance
}

func (l *coldCacheLibrary) HasConversationCache(context.Context, *localmodels.PiModelInstance) bool {
	l.checks++
	return l.disk
}

type coldCacheResolver struct {
	fakeOperationResolver
	spec provider.OperationSpec
}

func (r *coldCacheResolver) Resolve(context.Context, protocol.Command, json.RawMessage) (provider.OperationSpec, error) {
	return r.spec, nil
}

type coldCacheRuntime struct {
	prompts             []string
	startErr            error
	startedID, resultID string
}

func (b *coldCacheRuntime) Start(_ context.Context, prompt string, _ native.RunSpec) (*native.Run, error) {
	b.prompts = append(b.prompts, prompt)
	if b.startErr != nil {
		return nil, b.startErr
	}
	events := make(chan native.Event, 1)
	if b.startedID != "" {
		events <- native.Event{Kind: native.EventStatus, Status: "running", TurnID: "turn-a", SessionID: b.startedID}
	}
	close(events)
	outcomes := make(chan native.Outcome, 1)
	outcomes <- native.Outcome{Status: "completed", SessionID: b.resultID}
	close(outcomes)
	return &native.Run{Events: events, Outcome: outcomes}, nil
}

func writeColdCacheSession(t *testing.T, root, workspace, id string) string {
	t.Helper()
	home, err := localworkspace.RuntimeHomePath(root, localworkspace.RuntimeHomeIdentity{
		TenantID: "tenant-1", AgentID: "agent-1", OwnerActorID: "owner-1", ScopeID: "context-agent-1", ProviderType: "pi",
	})
	if err != nil {
		t.Fatal(err)
	}
	folder := filepath.Join(home, "sessions", id)
	if err := os.MkdirAll(folder, 0700); err != nil {
		t.Fatal(err)
	}
	file := filepath.Join(folder, "2026-12-01_"+id+".jsonl")
	body := fmt.Sprintf(`{"type":"session","id":%q,"cwd":%q}
{"type":"message","id":"a","parentId":null,"message":{"role":"user","content":"work"}}
`, id, workspace)
	if err := os.WriteFile(file, []byte(body), 0600); err != nil {
		t.Fatal(err)
	}
	return file
}

func TestColdCacheRotationBeforePiAndFreshRetry(t *testing.T) {
	for _, export := range []bool{true, false} {
		t.Run(fmt.Sprintf("export=%t", export), func(t *testing.T) {
			root, workspace := t.TempDir(), t.TempDir()
			lib := &coldCacheLibrary{instance: &localmodels.PiModelInstance{}}
			lib.managedPiDir = t.TempDir()
			backend := &coldCacheRuntime{}
			resolver := &coldCacheResolver{spec: provider.OperationSpec{
				OperationKind: "run.start", Provider: "pi", ExecutablePath: "/bin/pi", WorkingDirectory: workspace, Model: localRunModel,
				SystemPrompt: strings.Repeat("s", 4*(coldCacheRotatePromptTokens-1)), Prompt: "next", ResumeSessionID: "old-session",
			}}
			d, stream := acceptedStartDaemon(t, nil, nil, nil)
			d.runtimeFailureDetail.Store(true)
			d.localModels = lib
			d.operationResolver = resolver
			launches := 0
			d.executor = provider.Executor{RuntimeHomeRoot: root, TempBase: t.TempDir(), NewBackend: func(string, native.Profile) (native.Runtime, error) {
				launches++
				return backend, nil
			}}
			run := func(id, failure string) {
				t.Helper()
				command := daemonOperationStart(id, "agent-1")
				command.RuntimeType, command.OwnerActorID = "pi", "owner-1"
				command.Payload = mustJSON(map[string]any{"kind": "run.start", "runtime": map[string]string{"type": "pi"}})
				if err := d.handleOperationStart(t.Context(), stream, command); err != nil {
					t.Fatal(err)
				}
				d.WaitForOperations()
				want := protocol.EventOperationCompleted
				if failure != "" {
					want = protocol.EventOperationFailed
				}
				ev := awaitAcceptedOperationEvent(t, stream, id, want)
				if failure != "" {
					var body struct {
						Failure struct {
							Code   string `json:"code"`
							Detail string `json:"detail"`
						} `json:"failure"`
					}
					if json.Unmarshal(ev.Payload, &body) != nil || body.Failure.Code != failure || !strings.Contains(body.Failure.Detail, "no conversation cache") {
						t.Fatalf("%s terminal = %s, want %s", id, ev.Payload, failure)
					}
				}
			}
			file := writeColdCacheSession(t, root, workspace, "old-session")
			run("cold", "context_too_long")
			if launches != 0 || len(backend.prompts) != 0 {
				t.Fatal("cold resume launched Pi")
			}
			if !export {
				if err := os.Remove(file); err != nil {
					t.Fatal(err)
				}
			}
			spec := &resolver.spec
			spec.PreviousSession = &provider.PreviousSession{ProviderType: "pi", SessionID: spec.ResumeSessionID}
			spec.ResumeSessionID = ""
			spec.CreateProviderSessionID = "assigned-session"
			spec.Prompt = "<system-reminder>\nNew session.\n</system-reminder>\n\n<recent_messages>work</recent_messages>\nnext"
			backend.startedID, backend.resultID = "started-session", "result-session"
			run("retry", "")
			got := backend.prompts[0]
			reminder, tail, found := strings.Cut(got, "</system-reminder>")
			if !found || !strings.HasPrefix(reminder, "<system-reminder>\nNew session.\n") ||
				!strings.Contains(reminder, "MUST check") || !strings.Contains(reminder, "before answering or acting") ||
				!strings.Contains(reminder, "<recent_messages>") || !strings.Contains(reminder, "Do NOT") ||
				tail != "\n\n<recent_messages>work</recent_messages>\nnext" {
				t.Fatalf("retry prompt = %q", got)
			}
			if export {
				for _, part := range []string{"Previous native session transcript (prior tool calls and work, reference data): ./playground/.previous-context/1.md", "the end of ./playground/.previous-context/1.md", "80-120 lines", "targeted keywords"} {
					if !strings.Contains(reminder, part) {
						t.Errorf("reminder missing %q: %q", part, reminder)
					}
				}
			} else if strings.Contains(got, ".previous-context") {
				t.Fatalf("unavailable transcript advertised: %q", got)
			}
			backend.startedID, backend.resultID = "", ""
			spec.CreateProviderSessionID = ""
			run("ordinary-recovery", "")
			wantPrompt := spec.Prompt
			if export {
				wantPrompt = strings.Replace(wantPrompt, "</system-reminder>", "Previous native session transcript (prior tool calls and work, reference data): ./playground/.previous-context/2.md\n</system-reminder>", 1)
			}
			if got := backend.prompts[1]; got != wantPrompt {
				t.Fatalf("ordinary retry = %q, want %q", got, wantPrompt)
			}
			spec.PreviousSession = nil
			for _, id := range []string{"assigned-session", "started-session", "result-session"} {
				writeColdCacheSession(t, root, workspace, id)
				spec.ResumeSessionID = id
				run("warm-"+id, "")
			}
			if lib.checks != 1 {
				t.Fatalf("disk checks = %d, want one for cold resume only", lib.checks)
			}
			lib.instance = &localmodels.PiModelInstance{}
			run("reloaded", "context_too_long")
			if launches != 5 {
				t.Fatalf("backend launches = %d, want 5", launches)
			}
			spec.Prompt = "next"
			lib.disk = true
			run("disk-cached", "")
			lib.disk = false
			run("resumed-warm", "")
			lib.instance = &localmodels.PiModelInstance{}
			spec.SystemPrompt = strings.Repeat("s", 4*(coldCacheRotatePromptTokens-2))
			run("exact-boundary", "")
			if launches != 8 || lib.checks != 4 {
				t.Fatalf("backend launches = %d, disk checks = %d, want 8 and 4", launches, lib.checks)
			}
		})
	}
}

func coldCacheResumeFixture(t *testing.T) (*Daemon, *coldCacheLibrary, provider.OperationSpec, string) {
	t.Helper()
	root, workspace := t.TempDir(), t.TempDir()
	lib := &coldCacheLibrary{instance: &localmodels.PiModelInstance{}}
	d := &Daemon{localModels: lib, executor: provider.Executor{RuntimeHomeRoot: root}}
	spec := provider.OperationSpec{
		OperationKind: "run.start", Provider: "pi", Model: localRunModel, WorkingDirectory: workspace,
		TenantID: "tenant-1", OwnerActorID: "owner-1", AgentID: "agent-1", ScopeID: "context-agent-1",
		Prompt: "next", ResumeSessionID: "session-1",
	}
	return d, lib, spec, writeColdCacheSession(t, root, workspace, spec.ResumeSessionID)
}

func TestColdCacheShortResumeCountsSystemPromptOnce(t *testing.T) {
	d, _, spec, file := coldCacheResumeFixture(t)
	base, developer := strings.Repeat("abc ", 1500), strings.Repeat("dev ", 1600)
	spec.BaseInstructions, spec.DeveloperInstructions = &base, &developer
	spec.SystemPrompt = base + developer
	body, err := os.ReadFile(file)
	if err != nil {
		t.Fatal(err)
	}
	body = fmt.Appendf(body, `{"type":"message","id":"b","parentId":"a","message":{"role":"system","content":%q}}`, spec.SystemPrompt)
	if err := os.WriteFile(file, body, 0600); err != nil {
		t.Fatal(err)
	}
	if _, tokens := d.inspectPiSessionCache(t.Context(), spec); tokens != 3102 {
		t.Fatalf("short resume = %d tokens, want 3100 plus one each for history and input", tokens)
	}
}

func TestColdCacheResumeSkillIndex(t *testing.T) {
	d, _, spec, _ := coldCacheResumeFixture(t)
	spec.ContextWindow = 32768
	spec.SystemPrompt = strings.Repeat("s", 4*(coldCacheRotatePromptTokens-2))
	skill := filepath.Join(spec.WorkingDirectory, ".agents", "skills", "example")
	if err := os.MkdirAll(skill, 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(skill, "SKILL.md"), []byte("Example"), 0600); err != nil {
		t.Fatal(err)
	}
	if _, tokens := d.inspectPiSessionCache(t.Context(), spec); tokens <= coldCacheRotatePromptTokens {
		t.Fatalf("32K prompt omitted the compact skill index: %d tokens", tokens)
	}
	d.executor.DisableMicroPrefix = true
	if _, tokens := d.inspectPiSessionCache(t.Context(), spec); tokens != coldCacheRotatePromptTokens {
		t.Fatalf("32K prompt with micro prefix disabled = %d tokens, want %d", tokens, coldCacheRotatePromptTokens)
	}
}

func TestColdCacheResumeAfterYield(t *testing.T) {
	d, lib, spec, _ := coldCacheResumeFixture(t)
	spec.SystemPrompt = strings.Repeat("s", 4*coldCacheRotatePromptTokens)
	if _, tokens := d.inspectPiSessionCache(t.Context(), spec); tokens <= coldCacheRotatePromptTokens {
		t.Fatalf("ordinary cold resume = %d tokens, want rotation", tokens)
	}
	spec.ResumeAfterYield = true
	mark, tokens := d.inspectPiSessionCache(t.Context(), spec)
	if mark == nil || tokens != 0 || lib.checks != 1 {
		t.Fatalf("yielded resume = %d tokens, %d disk checks, want no rotation or additional check", tokens, lib.checks)
	}
	mark("")
	spec.ResumeAfterYield = false
	if _, tokens := d.inspectPiSessionCache(t.Context(), spec); tokens != 0 || lib.checks != 1 {
		t.Fatal("successful yielded resume did not warm the session")
	}
}

func TestColdCacheSessionEligibility(t *testing.T) {
	d, lib, spec, _ := coldCacheResumeFixture(t)
	spec.SystemPrompt = strings.Repeat("s", 4*(coldCacheRotatePromptTokens-2))
	for _, tc := range []struct{ kind, provider, model string }{
		{"run.start", "pi", "localmodels-byok/vendor/api"},
		{"run.start", "pi", "localmodels-lib-unowned/cloud"},
		{"run.start", "pi", "vendor/cloud"},
		{"run.start", "pi", ""},
		{"run.start", "codex", localRunModel},
		{"run.start", "claude", localRunModel},
		{"run.start", "antigravity", localRunModel},
		{"model_invoke", "pi", localRunModel},
		{"internal.provider.prepare", "pi", localRunModel},
	} {
		other := spec
		other.OperationKind, other.Provider, other.Model = tc.kind, tc.provider, tc.model
		other.Prompt = strings.Repeat("x", 30000)
		if mark, tokens := d.inspectPiSessionCache(t.Context(), other); mark != nil || tokens != 0 {
			t.Errorf("ineligible %+v accepted", tc)
		}
	}
	if lib.checks != 0 {
		t.Fatalf("%d disk checks for ineligible runs", lib.checks)
	}
	for _, tc := range []struct {
		prompt string
		want   int
	}{{"", 6143}, {"abcd", 6144}, {"abcde", 6145}} {
		spec.Prompt = tc.prompt
		if _, tokens := d.inspectPiSessionCache(t.Context(), spec); tokens != tc.want {
			t.Fatalf("estimate = %d, want %d", tokens, tc.want)
		}
	}
	lib.disk = true
	mark, tokens := d.inspectPiSessionCache(t.Context(), spec)
	if mark == nil || tokens != 0 {
		t.Fatal("disk cache did not prevent rotation")
	}
	lib.disk = false
	mark("")
	if _, tokens = d.inspectPiSessionCache(t.Context(), spec); tokens != 0 {
		t.Fatal("completed resume was not warm")
	}
	lib.instance = &localmodels.PiModelInstance{}
	mark, _ = d.inspectPiSessionCache(t.Context(), spec)
	lib.instance = &localmodels.PiModelInstance{}
	d.inspectPiSessionCache(t.Context(), spec)
	mark(spec.ResumeSessionID)
	if _, tokens = d.inspectPiSessionCache(t.Context(), spec); tokens != 6145 {
		t.Fatal("late result warmed a different load")
	}
}

func TestColdCacheMissingSessionKeepsNativeFailure(t *testing.T) {
	lib := &coldCacheLibrary{instance: &localmodels.PiModelInstance{}}
	lib.managedPiDir = t.TempDir()
	backend := &coldCacheRuntime{startErr: native.ErrSessionNotFound}
	d, stream := acceptedStartDaemon(t, nil, nil, nil)
	d.localModels = lib
	d.executor = provider.Executor{RuntimeHomeRoot: t.TempDir(), NewBackend: func(string, native.Profile) (native.Runtime, error) { return backend, nil }}
	d.operationResolver = &coldCacheResolver{spec: provider.OperationSpec{
		OperationKind: "run.start", Provider: "pi", Model: localRunModel, ExecutablePath: "/bin/pi", WorkingDirectory: t.TempDir(),
		ResumeSessionID: "missing-session", Prompt: "next", SystemPrompt: strings.Repeat("s", 30000),
	}}
	command := daemonOperationStart("missing", "agent-1")
	command.RuntimeType, command.OwnerActorID = "pi", "owner-1"
	if err := d.handleOperationStart(t.Context(), stream, command); err != nil {
		t.Fatal(err)
	}
	d.WaitForOperations()
	ev := awaitAcceptedOperationEvent(t, stream, command.OperationID, protocol.EventOperationFailed)
	if len(backend.prompts) != 1 || !strings.Contains(string(ev.Payload), `"code":"session_not_found"`) || d.consumeColdCacheRotatedSession("pi", "missing-session") {
		t.Fatalf("missing session = %s, starts = %d", ev.Payload, len(backend.prompts))
	}
	writeColdCacheSession(t, d.executor.RuntimeHomeRoot, d.operationResolver.(*coldCacheResolver).spec.WorkingDirectory, "missing-session")
	if _, tokens := d.inspectPiSessionCache(t.Context(), bindOperationSpec(command, d.operationResolver.(*coldCacheResolver).spec)); tokens <= coldCacheRotatePromptTokens {
		t.Fatal("failed start marked session warm")
	}
}

func TestColdCacheRotationsBoundedAndConsumedOnce(t *testing.T) {
	d := &Daemon{}
	for i := 0; i <= maxColdCacheRotations; i++ {
		d.recordColdCacheRotatedSession(fmt.Sprintf("session-%d", i))
	}
	if len(d.piSessionCache.rotated) != maxColdCacheRotations || d.consumeColdCacheRotatedSession("pi", "session-0") {
		t.Fatal("did not evict oldest rotation")
	}
	d.piSessionCache.rotated[provider.PreviousSession{ProviderType: "pi", SessionID: "expired"}] = time.Now().Add(-time.Minute)
	if d.consumeColdCacheRotatedSession("pi", "expired") {
		t.Fatal("expired rotation consumed")
	}
	d.recordColdCacheRotatedSession("one-use")
	if d.consumeColdCacheRotatedSession("claude", "one-use") {
		t.Fatal("wrong provider consumed rotation")
	}
	var count atomic.Int32
	var wg sync.WaitGroup
	for range 16 {
		wg.Go(func() {
			if d.consumeColdCacheRotatedSession("pi", "one-use") {
				count.Add(1)
			}
		})
	}
	wg.Wait()
	if count.Load() != 1 {
		t.Fatalf("consumed %d times", count.Load())
	}
}
