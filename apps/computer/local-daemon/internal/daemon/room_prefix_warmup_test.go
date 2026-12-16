package daemon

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
	"time"

	lingercontext "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/context"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/transport"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/localmodels"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/protocol"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider/native"
	localworkspace "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/workspace"
	wire "github.com/simplexai-labs/linger/contracts-go/runnergateway"
)

type fakePolyStrataLibrary struct {
	engine        string
	standby       bool
	piSpec        localmodels.DirectPiModelSpec
	hasPiSpec     bool
	contextWindow int
	managedPiDir  string
	onAcquireUse  func(model string) func()
}

func (f fakePolyStrataLibrary) Act(context.Context, localmodels.Action, time.Time) (*wire.LocalModelActionRefusal, bool) {
	return nil, true
}
func (f fakePolyStrataLibrary) Refresh(context.Context) wire.LocalModelsSnapshot {
	return wire.LocalModelsSnapshot{}
}
func (f fakePolyStrataLibrary) EnsureLoaded(context.Context, string) error   { return nil }
func (f fakePolyStrataLibrary) WillLoad(string) bool                         { return false }
func (f fakePolyStrataLibrary) IsStandbyModel(string) bool                   { return f.standby }
func (f fakePolyStrataLibrary) IsLoadedHealthy(context.Context, string) bool { return !f.standby }
func (f fakePolyStrataLibrary) AcquireUse(model string) func() {
	if f.onAcquireUse != nil {
		return f.onAcquireUse(model)
	}
	return func() {}
}
func (f fakePolyStrataLibrary) PiModelContextWindow(string) int {
	if f.contextWindow > 0 {
		return f.contextWindow
	}
	return 65536
}
func (f fakePolyStrataLibrary) PiModelEffectiveContextWindow(string) int {
	if f.contextWindow > 0 {
		return f.contextWindow
	}
	return 65536
}
func (f fakePolyStrataLibrary) EngineForModel(string) string { return f.engine }
func (f fakePolyStrataLibrary) PiSpecForModel(string) (localmodels.DirectPiModelSpec, bool) {
	return f.piSpec, f.hasPiSpec
}
func (f fakePolyStrataLibrary) ManagedPiDirFor(string) string { return f.managedPiDir }

type piRoomWarmupResolver struct {
	spec provider.OperationSpec
}

func (r piRoomWarmupResolver) Resolve(context.Context, protocol.Command, json.RawMessage) (provider.OperationSpec, error) {
	return r.spec, nil
}

type blockingRoomWarmupResolver struct {
	spec     provider.OperationSpec
	started  chan struct{}
	canceled chan struct{}
	release  chan struct{}
	once     sync.Once
}

func (r *blockingRoomWarmupResolver) Resolve(ctx context.Context, _ protocol.Command, _ json.RawMessage) (provider.OperationSpec, error) {
	r.once.Do(func() {
		if r.started != nil {
			close(r.started)
		}
	})
	select {
	case <-r.release:
		return r.spec, nil
	case <-ctx.Done():
		if r.canceled != nil {
			select {
			case <-r.canceled:
			default:
				close(r.canceled)
			}
		}
		return provider.OperationSpec{}, ctx.Err()
	}
}

type blockingRoomOperationBackend struct {
	started chan struct{}
	release chan struct{}
	once    sync.Once
}

func (b *blockingRoomOperationBackend) Start(ctx context.Context, _ string, _ native.RunSpec) (*native.Run, error) {
	b.once.Do(func() {
		if b.started != nil {
			close(b.started)
		}
	})
	messages := make(chan native.Event)
	results := make(chan native.Outcome, 1)
	go func() {
		defer close(messages)
		defer close(results)
		select {
		case <-b.release:
			results <- native.Outcome{Status: "completed", SessionID: "sess-room-op"}
		case <-ctx.Done():
			results <- native.Outcome{Status: "cancelled"}
		}
	}()
	return &native.Run{Events: messages, Outcome: results}, nil
}

type blockingRoomModelInvoker struct {
	started chan struct{}
	release chan struct{}
}

func (b *blockingRoomModelInvoker) Invoke(ctx context.Context, _ provider.ModelInvokeRequest) provider.ModelInvokeResult {
	select {
	case <-b.started:
	default:
		close(b.started)
	}
	select {
	case <-b.release:
		return provider.ModelInvokeResult{Outcome: provider.ModelInvokeCompleted, Text: "ok"}
	case <-ctx.Done():
		return provider.ModelInvokeResult{Outcome: provider.ModelInvokeCanceled, Reason: "canceled"}
	}
}

func (b *blockingRoomModelInvoker) Close() {}

type piRoomWarmupFixture struct {
	daemon      *Daemon
	stream      *fakeStream
	backend     *providerPrepareBackend
	workDir     string
	runtimeRoot string
	spec        provider.OperationSpec
}

func newPiRoomWarmupFixture(t *testing.T, optsFn func(*Options)) *piRoomWarmupFixture {
	t.Helper()
	workDir := t.TempDir()
	runtimeRoot := t.TempDir()
	piAgentDir := t.TempDir()
	if err := os.WriteFile(filepath.Join(piAgentDir, "models.json"), []byte(`{}`), 0o600); err != nil {
		t.Fatal(err)
	}
	spec := provider.OperationSpec{
		OperationKind:           "run.start",
		Provider:                "pi",
		ExecutablePath:          "pi",
		WorkingDirectory:        workDir,
		Model:                   "localmodels/qwen3-32b",
		LocalEngine:             "polystrata",
		ThinkingLevel:           "low",
		SystemPrompt:            "You are a helpful Room Agent.\n\nRoom instructions.",
		CreateProviderSessionID: "sess-cold-1",
		Environment:             map[string]string{"PI_CODING_AGENT_DIR": piAgentDir},
		TenantID:                "tenant-1",
		OwnerActorID:            "owner-1",
		AgentID:                 "agent-1",
		ScopeID:                 "scope-1",
		ContextWindow:           65536,
	}
	backend := &providerPrepareBackend{}
	stream := &fakeStream{}
	boolFalse := false
	options := Options{
		ComputerID:        "computer-1",
		ControlPlane:      fakeControlPlane{stream: stream},
		IdentityStore:     fakeStore{},
		EnabledRuntimes:   []string{"pi"},
		Runtimes:          []string{"pi"},
		RuntimeHomeRoot:   runtimeRoot,
		LocalModels:       fakePolyStrataLibrary{engine: "polystrata"},
		OperationResolver: piRoomWarmupResolver{spec: spec},
		Executor: provider.Executor{
			RuntimeHomeRoot: runtimeRoot,
			NewBackend: func(string, native.Profile) (native.Runtime, error) {
				return backend, nil
			},
		},
		ProbeRoomWarmupCapabilities: func(context.Context, string) localmodels.PolyStrataWarmupCapabilities {
			return localmodels.PolyStrataWarmupCapabilities{
				Probed:               true,
				AllCached:            &boolFalse,
				EphemeralNonEvicting: true,
				PromptPerSecond:      220,
				RAMTotalGiB:          16,
			}
		},
		HostRAMBytes: func() uint64 { return 16 * 1024 * 1024 * 1024 },
	}
	if optsFn != nil {
		optsFn(&options)
	}
	d, err := newTestDaemon(t, options)
	if err != nil {
		t.Fatal(err)
	}
	d.roomWarmupDebounce = 15 * time.Millisecond
	d.roomWarmupTimeout = 5 * time.Second
	t.Cleanup(func() {
		d.Drain()
		d.WaitForOperations()
	})
	return &piRoomWarmupFixture{
		daemon:      d,
		stream:      stream,
		backend:     backend,
		workDir:     workDir,
		runtimeRoot: runtimeRoot,
		spec:        spec,
	}
}

func piProviderPrepareCmd(prepareID, agentID, roomID string, warmPrefix bool) protocol.Command {
	contextKey := string(mustJSON([]string{"meta", agentID, "room", roomID}))
	payload := map[string]any{
		"prepare_id": prepareID,
		"runtime":    map[string]any{"type": "pi", "model": "localmodels/qwen3-32b"},
		"session":    map[string]any{"provider": "pi", "sessionId": "sess-cold-1"},
	}
	if warmPrefix {
		payload["warm_prefix"] = true
	}
	return protocol.Command{
		Type:                protocol.CommandProviderPrepare,
		ProtocolVersion:     protocol.Version,
		CommandID:           "cmd-" + prepareID,
		RunnerID:            "computer-1",
		TenantID:            "tenant-1",
		AgentID:             agentID,
		RuntimeType:         "pi",
		ExecutionContextKey: contextKey,
		RuntimeInstanceID:   "inst-1",
		Payload:             mustJSON(payload),
	}
}

func TestRoomPrefixWarmupRequiresWarmPrefixFlag(t *testing.T) {
	var calls atomic.Int32
	f := newPiRoomWarmupFixture(t, func(opts *Options) {
		opts.WarmupRoomPrefix = func(context.Context, RoomPrefixWarmupRequest) (int, error) {
			calls.Add(1)
			return 512, nil
		}
	})

	cmd := piProviderPrepareCmd("prep-browse", "agent-1", "room-1", false)
	if err := f.daemon.handleProviderPrepare(t.Context(), f.stream, cmd); err != nil {
		t.Fatal(err)
	}
	receipt := waitForProviderPrepared(t, f.stream, "prep-browse")
	if receipt["outcome"] != "ready" && receipt["outcome"] != "already_ready" {
		t.Fatalf("outcome = %v", receipt)
	}
	f.daemon.preparationWG.Wait()
	f.daemon.roomWarmupWG.Wait()
	if calls.Load() != 0 {
		t.Fatalf("browse prepare scheduled %d Layer-2 warmups, want 0", calls.Load())
	}
}

func TestRoomPrefixWarmupSchedulesOnAllThreeComposePaths(t *testing.T) {
	t.Run("cold prepare ready schedules warmup", func(t *testing.T) {
		got := make(chan RoomPrefixWarmupRequest, 2)
		f := newPiRoomWarmupFixture(t, func(opts *Options) {
			opts.WarmupRoomPrefix = func(_ context.Context, req RoomPrefixWarmupRequest) (int, error) {
				got <- req
				return 400, nil
			}
		})
		cmd := piProviderPrepareCmd("prep-cold", "agent-1", "room-cold", true)
		if err := f.daemon.handleProviderPrepare(t.Context(), f.stream, cmd); err != nil {
			t.Fatal(err)
		}
		waitForProviderPrepared(t, f.stream, "prep-cold")
		select {
		case req := <-got:
			if req.Model != "localmodels/qwen3-32b" || req.WorkingDir != f.workDir {
				t.Fatalf("req = %+v", req)
			}
		case <-time.After(2 * time.Second):
			t.Fatal("timed out waiting for cold compose warmup")
		}
	})

	t.Run("compose upgrades in-flight browse prepare", func(t *testing.T) {
		got := make(chan RoomPrefixWarmupRequest, 2)
		f := newPiRoomWarmupFixture(t, func(opts *Options) {
			opts.WarmupRoomPrefix = func(_ context.Context, req RoomPrefixWarmupRequest) (int, error) {
				got <- req
				return 450, nil
			}
		})
		f.backend.started = make(chan struct{})
		f.backend.release = make(chan struct{})

		browseCmd := piProviderPrepareCmd("prep-browse-inflight", "agent-1", "room-inflight", false)
		if err := f.daemon.handleProviderPrepare(t.Context(), f.stream, browseCmd); err != nil {
			t.Fatal(err)
		}
		select {
		case <-f.backend.started:
		case <-time.After(2 * time.Second):
			t.Fatal("in-flight prepare did not start")
		}

		composeCmd := piProviderPrepareCmd("prep-compose-upgrade", "agent-1", "room-inflight", true)
		if err := f.daemon.handleProviderPrepare(t.Context(), f.stream, composeCmd); err != nil {
			t.Fatal(err)
		}
		receipt := waitForProviderPrepared(t, f.stream, "prep-compose-upgrade")
		if receipt["outcome"] != "already_ready" {
			t.Fatalf("upgrade receipt = %+v, want already_ready", receipt)
		}
		close(f.backend.release)
		waitForProviderPrepared(t, f.stream, "prep-browse-inflight")

		select {
		case req := <-got:
			if req.Model != "localmodels/qwen3-32b" {
				t.Fatalf("req = %+v", req)
			}
		case <-time.After(2 * time.Second):
			t.Fatal("upgraded in-flight prepare did not schedule Layer-2 warmup")
		}
	})

	t.Run("compose schedules when resident is already parked", func(t *testing.T) {
		got := make(chan RoomPrefixWarmupRequest, 2)
		f := newPiRoomWarmupFixture(t, func(opts *Options) {
			opts.WarmupRoomPrefix = func(_ context.Context, req RoomPrefixWarmupRequest) (int, error) {
				got <- req
				return 420, nil
			}
		})
		f.daemon.touchParkedResident = func(string) bool { return true }

		cmd := piProviderPrepareCmd("prep-parked-compose", "agent-1", "room-parked", true)
		if err := f.daemon.handleProviderPrepare(t.Context(), f.stream, cmd); err != nil {
			t.Fatal(err)
		}
		receipt := waitForProviderPrepared(t, f.stream, "prep-parked-compose")
		if receipt["outcome"] != "already_ready" {
			t.Fatalf("parked receipt = %+v, want already_ready", receipt)
		}
		select {
		case req := <-got:
			if req.Model != "localmodels/qwen3-32b" {
				t.Fatalf("req = %+v", req)
			}
		case <-time.After(2 * time.Second):
			t.Fatal("already-parked compose prepare did not schedule Layer-2 warmup")
		}
	})
}

func TestRoomPrefixWarmupSkipsExistingPiSessionHistory(t *testing.T) {
	var calls atomic.Int32
	f := newPiRoomWarmupFixture(t, func(opts *Options) {
		opts.WarmupRoomPrefix = func(context.Context, RoomPrefixWarmupRequest) (int, error) {
			calls.Add(1)
			return 500, nil
		}
	})
	cmd := piProviderPrepareCmd("prep-warm-room", "agent-1", "room-warm", true)
	homePath, err := localworkspace.RuntimeHomePath(f.runtimeRoot, localworkspace.RuntimeHomeIdentity{
		TenantID: f.spec.TenantID, OwnerActorID: f.spec.OwnerActorID, AgentID: f.spec.AgentID,
		ScopeID: cmd.ExecutionContextKey, ProviderType: "pi",
	})
	if err != nil {
		t.Fatal(err)
	}
	sessDir := filepath.Join(homePath, "sessions", "sess-cold-1")
	if err := os.MkdirAll(sessDir, 0o700); err != nil {
		t.Fatal(err)
	}
	header := string(mustJSON(map[string]string{
		"type": "session",
		"id":   "sess-cold-1",
		"cwd":  f.workDir,
	}))
	transcript := header + "\n" + `{"type":"message","id":"m1","message":{"role":"user","content":"previous turn"}}` + "\n"
	if err := os.WriteFile(filepath.Join(sessDir, "2026-01-01T00-00-00Z_sess-cold-1.jsonl"), []byte(transcript), 0o600); err != nil {
		t.Fatal(err)
	}

	if err := f.daemon.handleProviderPrepare(t.Context(), f.stream, cmd); err != nil {
		t.Fatal(err)
	}
	waitForProviderPrepared(t, f.stream, "prep-warm-room")
	f.daemon.preparationWG.Wait()
	f.daemon.roomWarmupWG.Wait()
	if calls.Load() != 0 {
		t.Fatalf("warm room with session history triggered %d warmups, want 0", calls.Load())
	}
}

func TestRoomPrefixWarmupHardwareGateAndCacheInvalidation(t *testing.T) {
	boolPtr := func(v bool) *bool { return &v }
	const gib = uint64(1024 * 1024 * 1024)

	cases := []struct {
		name    string
		caps    localmodels.PolyStrataWarmupCapabilities
		hostRAM uint64
		wantRun bool
	}{
		{
			name:    "skips when all_cached is true",
			caps:    localmodels.PolyStrataWarmupCapabilities{Probed: true, AllCached: boolPtr(true), EphemeralNonEvicting: true},
			hostRAM: 16 * gib,
			wantRun: false,
		},
		{
			name:    "skips when prompt_per_second >= 600",
			caps:    localmodels.PolyStrataWarmupCapabilities{Probed: true, AllCached: boolPtr(false), PromptPerSecond: 650, EphemeralNonEvicting: true},
			hostRAM: 16 * gib,
			wantRun: false,
		},
		{
			name:    "runs when all_cached is false",
			caps:    localmodels.PolyStrataWarmupCapabilities{Probed: true, AllCached: boolPtr(false), PromptPerSecond: 200, EphemeralNonEvicting: true},
			hostRAM: 32 * gib,
			wantRun: true,
		},
		{
			name:    "runs on slow prefill < 500",
			caps:    localmodels.PolyStrataWarmupCapabilities{Probed: true, PromptPerSecond: 320, EphemeralNonEvicting: true},
			hostRAM: 64 * gib,
			wantRun: true,
		},
		{
			name:    "runs on legacy <= 24 GiB fallback",
			caps:    localmodels.PolyStrataWarmupCapabilities{Probed: false},
			hostRAM: 16 * gib,
			wantRun: true,
		},
		{
			name:    "skips on legacy > 24 GiB fallback",
			caps:    localmodels.PolyStrataWarmupCapabilities{Probed: false},
			hostRAM: 64 * gib,
			wantRun: false,
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			done := make(chan struct{}, 1)
			var calls atomic.Int32
			f := newPiRoomWarmupFixture(t, func(opts *Options) {
				opts.ProbeRoomWarmupCapabilities = func(context.Context, string) localmodels.PolyStrataWarmupCapabilities {
					return tc.caps
				}
				opts.HostRAMBytes = func() uint64 { return tc.hostRAM }
				opts.WarmupRoomPrefix = func(context.Context, RoomPrefixWarmupRequest) (int, error) {
					calls.Add(1)
					select {
					case done <- struct{}{}:
					default:
					}
					return 300, nil
				}
			})
			cmd := piProviderPrepareCmd("prep-gate", "agent-1", "room-gate", true)
			if err := f.daemon.handleProviderPrepare(t.Context(), f.stream, cmd); err != nil {
				t.Fatal(err)
			}
			waitForProviderPrepared(t, f.stream, "prep-gate")
			if tc.wantRun {
				select {
				case <-done:
				case <-time.After(2 * time.Second):
					t.Fatal("expected Layer-2 warmup to run")
				}
			} else {
				f.daemon.preparationWG.Wait()
				f.daemon.roomWarmupWG.Wait()
				if calls.Load() != 0 {
					t.Fatalf("calls = %d, want 0", calls.Load())
				}
			}
		})
	}

	t.Run("probe cache lasts 30s and clears on InvalidateRoomPrefixWarmups", func(t *testing.T) {
		var probes atomic.Int32
		now := time.Unix(1_700_000_000, 0)
		var nowMu sync.Mutex
		f := newPiRoomWarmupFixture(t, func(opts *Options) {
			opts.ProbeRoomWarmupCapabilities = func(context.Context, string) localmodels.PolyStrataWarmupCapabilities {
				probes.Add(1)
				return localmodels.PolyStrataWarmupCapabilities{Probed: true, AllCached: boolPtr(false), EphemeralNonEvicting: true}
			}
		})
		f.daemon.now = func() time.Time {
			nowMu.Lock()
			defer nowMu.Unlock()
			return now
		}

		_ = f.daemon.probeRoomWarmupCapabilities(t.Context(), "localmodels/qwen3-32b")
		_ = f.daemon.probeRoomWarmupCapabilities(t.Context(), "localmodels/qwen3-32b")
		if probes.Load() != 1 {
			t.Fatalf("probes = %d, want 1 (cached)", probes.Load())
		}
		f.daemon.InvalidateRoomPrefixWarmups()
		_ = f.daemon.probeRoomWarmupCapabilities(t.Context(), "localmodels/qwen3-32b")
		if probes.Load() != 2 {
			t.Fatalf("probes after invalidate = %d, want 2", probes.Load())
		}
		nowMu.Lock()
		now = now.Add(roomWarmupCapCacheTTL + time.Second)
		nowMu.Unlock()
		_ = f.daemon.probeRoomWarmupCapabilities(t.Context(), "localmodels/qwen3-32b")
		if probes.Load() != 3 {
			t.Fatalf("probes after TTL = %d, want 3", probes.Load())
		}
	})
}

func TestRoomPrefixWarmupLegacyAntiEvictionGuard(t *testing.T) {
	boolFalse := false
	now := time.Unix(1_700_000_000, 0)

	t.Run("legacy engine skips when another Room ran within 5 minutes", func(t *testing.T) {
		var calls atomic.Int32
		f := newPiRoomWarmupFixture(t, func(opts *Options) {
			opts.ProbeRoomWarmupCapabilities = func(context.Context, string) localmodels.PolyStrataWarmupCapabilities {
				return localmodels.PolyStrataWarmupCapabilities{
					Probed:               true,
					AllCached:            &boolFalse,
					EphemeralNonEvicting: false,
				}
			}
			opts.WarmupRoomPrefix = func(context.Context, RoomPrefixWarmupRequest) (int, error) {
				calls.Add(1)
				return 300, nil
			}
		})
		f.daemon.now = func() time.Time { return now }
		f.daemon.recordRoomOperationActivity(string(mustJSON([]string{"meta", "agent-1", "room", "room-active"})))

		cmd := piProviderPrepareCmd("prep-other", "agent-1", "room-new", true)
		if err := f.daemon.handleProviderPrepare(t.Context(), f.stream, cmd); err != nil {
			t.Fatal(err)
		}
		waitForProviderPrepared(t, f.stream, "prep-other")
		f.daemon.preparationWG.Wait()
		f.daemon.roomWarmupWG.Wait()
		if calls.Load() != 0 {
			t.Fatalf("legacy engine ran %d warmups despite recent other room, want 0", calls.Load())
		}
	})

	t.Run("long-running Room A operation started >5m ago but finished <5m ago still protects Room A", func(t *testing.T) {
		var clockMu sync.Mutex
		current := now
		advance := func(d time.Duration) {
			clockMu.Lock()
			current = current.Add(d)
			clockMu.Unlock()
		}

		opBackend := &blockingRoomOperationBackend{
			started: make(chan struct{}),
			release: make(chan struct{}),
		}
		warmed := make(chan struct{}, 2)
		var calls atomic.Int32
		f := newPiRoomWarmupFixture(t, func(opts *Options) {
			opts.Executor.NewBackend = func(string, native.Profile) (native.Runtime, error) {
				return opBackend, nil
			}
			opts.ProbeRoomWarmupCapabilities = func(context.Context, string) localmodels.PolyStrataWarmupCapabilities {
				return localmodels.PolyStrataWarmupCapabilities{
					Probed:               true,
					AllCached:            &boolFalse,
					EphemeralNonEvicting: false,
				}
			}
			opts.WarmupRoomPrefix = func(context.Context, RoomPrefixWarmupRequest) (int, error) {
				calls.Add(1)
				warmed <- struct{}{}
				return 300, nil
			}
		})
		f.daemon.now = func() time.Time {
			clockMu.Lock()
			defer clockMu.Unlock()
			return current
		}
		f.daemon.touchParkedResident = func(string) bool { return true }

		// Start a Room A Operation at t=0.
		opCmd := startFromPrepare(prepareCommand("op-room-a-long"))
		opCmd.RuntimeType = "pi"
		opCmd.ExecutionContextKey = string(mustJSON([]string{"meta", "agent-1", "room", "room-a"}))
		if err := f.daemon.handleOperationStart(t.Context(), f.stream, opCmd); err != nil {
			t.Fatal(err)
		}
		select {
		case <-opBackend.started:
		case <-time.After(2 * time.Second):
			t.Fatal("Room A operation did not start")
		}

		// Operation runs for 6 minutes (> 5m window) and completes at t=6m.
		advance(6 * time.Minute)
		close(opBackend.release)
		f.daemon.operationWG.Wait()

		// At t=8m (8m after start, 2m after completion), Room B must still skip.
		advance(2 * time.Minute)
		cmdBlocked := piProviderPrepareCmd("prep-room-b-blocked", "agent-1", "room-b", true)
		if err := f.daemon.handleProviderPrepare(t.Context(), f.stream, cmdBlocked); err != nil {
			t.Fatal(err)
		}
		waitForProviderPrepared(t, f.stream, "prep-room-b-blocked")
		f.daemon.preparationWG.Wait()
		f.daemon.roomWarmupWG.Wait()
		if calls.Load() != 0 {
			t.Fatalf("legacy engine warmed Room B only 2m after Room A completed (calls=%d)", calls.Load())
		}

		// At t=12m (6m after completion > 5m window), Room B is allowed to warm.
		advance(4 * time.Minute)
		cmdAllowed := piProviderPrepareCmd("prep-room-b-allowed", "agent-1", "room-b", true)
		if err := f.daemon.handleProviderPrepare(t.Context(), f.stream, cmdAllowed); err != nil {
			t.Fatal(err)
		}
		waitForProviderPrepared(t, f.stream, "prep-room-b-allowed")
		select {
		case <-warmed:
		case <-time.After(2 * time.Second):
			t.Fatal("legacy engine did not allow Room B warmup after protection window expired")
		}
	})

	t.Run("patched engine with ephemeral_non_evicting allows warmup", func(t *testing.T) {
		done := make(chan struct{}, 1)
		f := newPiRoomWarmupFixture(t, func(opts *Options) {
			opts.ProbeRoomWarmupCapabilities = func(context.Context, string) localmodels.PolyStrataWarmupCapabilities {
				return localmodels.PolyStrataWarmupCapabilities{
					Probed:               true,
					AllCached:            &boolFalse,
					EphemeralNonEvicting: true,
				}
			}
			opts.WarmupRoomPrefix = func(context.Context, RoomPrefixWarmupRequest) (int, error) {
				done <- struct{}{}
				return 300, nil
			}
		})
		f.daemon.now = func() time.Time { return now }
		f.daemon.recordRoomOperationActivity(string(mustJSON([]string{"meta", "agent-1", "room", "room-active"})))

		cmd := piProviderPrepareCmd("prep-patched", "agent-1", "room-new", true)
		if err := f.daemon.handleProviderPrepare(t.Context(), f.stream, cmd); err != nil {
			t.Fatal(err)
		}
		waitForProviderPrepared(t, f.stream, "prep-patched")
		select {
		case <-done:
		case <-time.After(2 * time.Second):
			t.Fatal("patched engine did not allow Layer-2 warmup")
		}
	})
}

func TestRoomPrefixWarmupImmediateCancellationAndDedup(t *testing.T) {
	t.Run("cancels immediately on operation.start, model_invoke, agent stop, multi-agent fan-out, and invalidation", func(t *testing.T) {
		triggers := []struct {
			name    string
			trigger func(t *testing.T, f *piRoomWarmupFixture)
		}{
			{
				name: "operation.start",
				trigger: func(t *testing.T, f *piRoomWarmupFixture) {
					cmd := startFromPrepare(prepareCommand("op-start-1"))
					cmd.RuntimeType = "pi"
					cmd.ExecutionContextKey = string(mustJSON([]string{"meta", "agent-1", "room", "room-cancel"}))
					if err := f.daemon.handleOperationStart(t.Context(), f.stream, cmd); err != nil {
						t.Fatal(err)
					}
				},
			},
			{
				name: "model_invoke",
				trigger: func(t *testing.T, f *piRoomWarmupFixture) {
					invoker := &blockingRoomModelInvoker{started: make(chan struct{}), release: make(chan struct{})}
					f.daemon.modelInvoker = invoker
					cmd := protocol.Command{
						Type:            protocol.CommandModelInvoke,
						ProtocolVersion: protocol.Version,
						CommandID:       "cmd-mi-1",
						RunnerID:        "computer-1",
						TenantID:        "tenant-1",
						AgentID:         "agent-1",
						RuntimeType:     "pi",
						Payload: mustJSON(map[string]any{
							"invoke_id":        "mi-1",
							"mode":             provider.ModelInvokeText,
							"reasoning_effort": "low",
							"input":            "hello",
							"timeout_ms":       5000,
						}),
					}
					if err := f.daemon.handleModelInvoke(t.Context(), f.stream, cmd); err != nil {
						t.Fatal(err)
					}
					close(invoker.release)
				},
			},
			{
				name: "session_compact",
				trigger: func(t *testing.T, f *piRoomWarmupFixture) {
					compactStarted := make(chan struct{})
					compactRelease := make(chan struct{})
					f.daemon.takeParkedSession = func(string, string) parkedSession {
						return blockingCompactSession{started: compactStarted, release: compactRelease}
					}
					cmd := protocol.Command{
						Type:                protocol.CommandSessionCompact,
						ProtocolVersion:     protocol.Version,
						CommandID:           "cmd-compact-1",
						RunnerID:            "computer-1",
						TenantID:            "tenant-1",
						AgentID:             "agent-1",
						RuntimeType:         "pi",
						ExecutionContextKey: string(mustJSON([]string{"meta", "agent-1", "room", "room-other-compact"})),
						Payload:             mustJSON(map[string]any{"compact_id": "compact-1"}),
					}
					if err := f.daemon.handleSessionCompact(t.Context(), f.stream, cmd); err != nil {
						t.Fatal(err)
					}
					close(compactRelease)
				},
			},
			{
				name: "agent_stop",
				trigger: func(t *testing.T, f *piRoomWarmupFixture) {
					if err := f.daemon.StopAgentRunner(t.Context(), "agent-1"); err != nil {
						t.Fatal(err)
					}
				},
			},
			{
				name: "multi_agent_fanout",
				trigger: func(_ *testing.T, f *piRoomWarmupFixture) {
					f.daemon.recordRoomPresencePrepare(string(mustJSON([]string{"meta", "agent-2", "room", "room-cancel"})))
				},
			},
			{
				name: "invalidate",
				trigger: func(_ *testing.T, f *piRoomWarmupFixture) {
					f.daemon.InvalidateRoomPrefixWarmups()
				},
			},
		}

		for _, tc := range triggers {
			t.Run(tc.name, func(t *testing.T) {
				started := make(chan struct{}, 1)
				canceled := make(chan struct{}, 1)
				f := newPiRoomWarmupFixture(t, func(opts *Options) {
					opts.WarmupRoomPrefix = func(ctx context.Context, _ RoomPrefixWarmupRequest) (int, error) {
						started <- struct{}{}
						<-ctx.Done()
						canceled <- struct{}{}
						return 0, ctx.Err()
					}
				})
				cmd := piProviderPrepareCmd("prep-cancel-"+tc.name, "agent-1", "room-cancel", true)
				if err := f.daemon.handleProviderPrepare(t.Context(), f.stream, cmd); err != nil {
					t.Fatal(err)
				}
				select {
				case <-started:
				case <-time.After(2 * time.Second):
					t.Fatal("warmup did not start")
				}
				tc.trigger(t, f)
				select {
				case <-canceled:
				case <-time.After(2 * time.Second):
					t.Fatalf("warmup was not canceled by %s", tc.name)
				}
			})
		}
	})

	t.Run("dedups identical fingerprint within 5m TTL and clears on InvalidateRoomPrefixWarmups", func(t *testing.T) {
		var calls atomic.Int32
		done := make(chan struct{}, 4)
		f := newPiRoomWarmupFixture(t, func(opts *Options) {
			opts.WarmupRoomPrefix = func(context.Context, RoomPrefixWarmupRequest) (int, error) {
				calls.Add(1)
				done <- struct{}{}
				return 512, nil
			}
		})
		f.daemon.touchParkedResident = func(string) bool { return true }

		cmd1 := piProviderPrepareCmd("prep-dedup-1", "agent-1", "room-dedup", true)
		if err := f.daemon.handleProviderPrepare(t.Context(), f.stream, cmd1); err != nil {
			t.Fatal(err)
		}
		select {
		case <-done:
		case <-time.After(2 * time.Second):
			t.Fatal("first warmup did not run")
		}
		// Wait for preparation and fingerprint recording to complete after warmupFn returns.
		f.daemon.preparationWG.Wait()
		f.daemon.roomWarmupWG.Wait()

		// Second call with identical fingerprint within 5m TTL skips.
		cmd2 := piProviderPrepareCmd("prep-dedup-2", "agent-1", "room-dedup", true)
		if err := f.daemon.handleProviderPrepare(t.Context(), f.stream, cmd2); err != nil {
			t.Fatal(err)
		}
		f.daemon.preparationWG.Wait()
		f.daemon.roomWarmupWG.Wait()
		if calls.Load() != 1 {
			t.Fatalf("calls = %d after dedup, want 1", calls.Load())
		}

		// After InvalidateRoomPrefixWarmups, same fingerprint runs again.
		f.daemon.InvalidateRoomPrefixWarmups()
		cmd3 := piProviderPrepareCmd("prep-dedup-3", "agent-1", "room-dedup", true)
		if err := f.daemon.handleProviderPrepare(t.Context(), f.stream, cmd3); err != nil {
			t.Fatal(err)
		}
		select {
		case <-done:
		case <-time.After(2 * time.Second):
			t.Fatal("warmup did not re-run after invalidation")
		}
		if calls.Load() != 2 {
			t.Fatalf("calls = %d after invalidation, want 2", calls.Load())
		}
	})
}

func TestPrefixWarmupRunnerWarmupRoomPrefix(t *testing.T) {
	workDir := t.TempDir()
	skillsDir := filepath.Join(workDir, ".agents", "skills")
	if err := os.MkdirAll(skillsDir, 0o700); err != nil {
		t.Fatal(err)
	}
	var (
		gotOpts         native.PiPrefixWarmupOptions
		gotPin          native.StrataPinSpec
		gotInstructions string
		gotModel        string
		gotEffort       string
		mcpClosed       bool
	)
	runner := &PrefixWarmupRunner{
		ManagedMCPExtension: "/fake/pi-mcp.mjs",
		TempBase:            t.TempDir(),
		PiInstallation: func() (lingercontext.ProviderInstallation, bool) {
			return lingercontext.ProviderInstallation{ExecutablePath: "/fake/pi"}, true
		},
		WarmupMCPServers: func(context.Context) (json.RawMessage, func(), error) {
			return json.RawMessage(`{"mcpServers":{"computer":{"type":"http","url":"http://127.0.0.1:4321"}}}`), func() {
				mcpClosed = true
			}, nil
		},
		RunRoomWarmup: func(_ context.Context, _ native.Profile, opts native.PiPrefixWarmupOptions, instructionsFile, model, effort string, pin native.StrataPinSpec, _ json.RawMessage) (int, error) {
			gotOpts = opts
			gotPin = pin
			gotModel = model
			gotEffort = effort
			raw, err := os.ReadFile(instructionsFile)
			if err != nil {
				return 0, err
			}
			gotInstructions = string(raw)
			return 640, nil
		},
	}

	tokens, err := runner.WarmupRoomPrefix(t.Context(), RoomPrefixWarmupRequest{
		Model:        "localmodels/qwen3-32b",
		Effort:       "low",
		Engine:       "polystrata",
		WorkingDir:   workDir,
		SkillsDir:    skillsDir,
		SystemPrompt: "Room instructions body",
	})
	if err != nil {
		t.Fatalf("WarmupRoomPrefix: %v", err)
	}
	if tokens != 640 {
		t.Fatalf("tokens = %d, want 640", tokens)
	}
	if !mcpClosed {
		t.Fatal("WarmupMCPServers close callback was not invoked")
	}
	if gotPin != (native.StrataPinSpec{Name: "linger-room-ephemeral", PrefillOnly: true, Resident: "cache"}) {
		t.Fatalf("pin = %+v", gotPin)
	}
	if gotOpts.WorkDir != workDir || gotOpts.SkillsDir != skillsDir || gotOpts.ScratchDir == "" || gotOpts.ScratchDir == workDir {
		t.Fatalf("opts = %+v", gotOpts)
	}
	if gotInstructions != "Room instructions body" || gotModel != "localmodels/qwen3-32b" || gotEffort != "low" {
		t.Fatalf("got=(%q, %q, %q)", gotInstructions, gotModel, gotEffort)
	}
	// Scratch directory should be cleaned up on return.
	if _, statErr := os.Stat(gotOpts.ScratchDir); !os.IsNotExist(statErr) {
		t.Fatalf("scratchDir %q was not removed", gotOpts.ScratchDir)
	}
}

func TestRoomPrefixWarmupParkedResidentIsTrackedAndReadOnly(t *testing.T) {
	t.Run("skips ensureContextView and PrepareProvider and schedules PolyStrata warmup", func(t *testing.T) {
		var viewFetches atomic.Int32
		contentServer := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
			viewFetches.Add(1)
			http.Error(w, "must not fetch view", http.StatusInternalServerError)
		}))
		defer contentServer.Close()

		got := make(chan RoomPrefixWarmupRequest, 1)
		views := openTestViews(t)
		f := newPiRoomWarmupFixture(t, func(opts *Options) {
			opts.ContextViews = views
			opts.WarmupRoomPrefix = func(_ context.Context, req RoomPrefixWarmupRequest) (int, error) {
				got <- req
				return 420, nil
			}
		})
		contentURL := contentServer.URL
		f.daemon.contentURL.Store(&contentURL)
		f.daemon.touchParkedResident = func(string) bool { return true }

		cmd := piProviderPrepareCmd("prep-parked-ro", "agent-1", "room-parked-ro", true)
		cmd.ContextViewRef = mustJSON(lingercontext.ViewRef{ViewDigest: strings.Repeat("b", 64)})
		if err := f.daemon.handleProviderPrepare(t.Context(), f.stream, cmd); err != nil {
			t.Fatal(err)
		}
		receipt := waitForProviderPrepared(t, f.stream, "prep-parked-ro")
		if receipt["outcome"] != "already_ready" {
			t.Fatalf("receipt = %+v, want already_ready", receipt)
		}
		select {
		case req := <-got:
			if req.Model != "localmodels/qwen3-32b" || req.WorkingDir != f.workDir {
				t.Fatalf("req = %+v", req)
			}
		case <-time.After(2 * time.Second):
			t.Fatal("parked-resident compose did not schedule Layer-2 warmup")
		}
		if viewFetches.Load() != 0 {
			t.Fatalf("ensureContextView fetched %d times on parked resident, want 0", viewFetches.Load())
		}
		if execs := f.backend.executions(); len(execs) != 0 {
			t.Fatalf("PrepareProvider ran %d times on parked resident, want 0", len(execs))
		}
	})

	t.Run("skips ensureModelGateway and warmup for BYOK Pi models", func(t *testing.T) {
		source := &gatewayModelSource{}
		var warmupCalls atomic.Int32
		f := newPiRoomWarmupFixture(t, func(opts *Options) {
			opts.ModelSource = source
			opts.LocalModels = fakePolyStrataLibrary{engine: ""}
			opts.WarmupRoomPrefix = func(context.Context, RoomPrefixWarmupRequest) (int, error) {
				warmupCalls.Add(1)
				return 400, nil
			}
		})
		byokSpec := f.spec
		byokSpec.Model = "localmodels-byok/gpt-4o-mini"
		byokSpec.LocalEngine = ""
		f.daemon.operationResolver = piRoomWarmupResolver{spec: byokSpec}
		f.daemon.touchParkedResident = func(string) bool { return true }

		cmd := piProviderPrepareCmd("prep-parked-byok", "agent-1", "room-parked-byok", true)
		if err := f.daemon.handleProviderPrepare(t.Context(), f.stream, cmd); err != nil {
			t.Fatal(err)
		}
		receipt := waitForProviderPrepared(t, f.stream, "prep-parked-byok")
		if receipt["outcome"] != "already_ready" {
			t.Fatalf("receipt = %+v, want already_ready", receipt)
		}
		f.daemon.preparationWG.Wait()
		f.daemon.roomWarmupWG.Wait()
		if len(source.runtime) != 0 {
			t.Fatalf("ensureModelGateway called %v on parked BYOK compose, want none", source.runtime)
		}
		if warmupCalls.Load() != 0 {
			t.Fatalf("BYOK parked compose scheduled %d warmups, want 0", warmupCalls.Load())
		}
		if execs := f.backend.executions(); len(execs) != 0 {
			t.Fatalf("PrepareProvider ran %d times on parked resident, want 0", len(execs))
		}
	})

	for _, tc := range []struct {
		name   string
		cancel func(t *testing.T, d *Daemon)
	}{
		{
			name: "StopAgentRunner",
			cancel: func(t *testing.T, d *Daemon) {
				if err := d.StopAgentRunner(t.Context(), "agent-1"); err != nil {
					t.Fatal(err)
				}
			},
		},
		{
			name: "Drain",
			cancel: func(_ *testing.T, d *Daemon) {
				d.Drain()
			},
		},
	} {
		t.Run("tracked in d.providerPrepares and canceled on "+tc.name, func(t *testing.T) {
			var warmupCalls atomic.Int32
			resolver := &blockingRoomWarmupResolver{
				started:  make(chan struct{}),
				canceled: make(chan struct{}),
				release:  make(chan struct{}),
			}
			f := newPiRoomWarmupFixture(t, func(opts *Options) {
				opts.OperationResolver = resolver
				opts.WarmupRoomPrefix = func(context.Context, RoomPrefixWarmupRequest) (int, error) {
					warmupCalls.Add(1)
					return 400, nil
				}
			})
			resolver.spec = f.spec
			f.daemon.touchParkedResident = func(string) bool { return true }

			cmd := piProviderPrepareCmd("prep-parked-cancel-"+tc.name, "agent-1", "room-parked-cancel", true)
			if err := f.daemon.handleProviderPrepare(t.Context(), f.stream, cmd); err != nil {
				t.Fatal(err)
			}
			select {
			case <-resolver.started:
			case <-time.After(2 * time.Second):
				t.Fatal("parked-only resolve did not start")
			}
			if !f.daemon.providerPrepareInFlight(cmd.ExecutionContextKey) {
				t.Fatal("parked-resident compose prepare is not tracked in d.providerPrepares")
			}

			tc.cancel(t, f.daemon)

			select {
			case <-resolver.canceled:
			case <-time.After(2 * time.Second):
				t.Fatalf("parked-resident compose resolve was not canceled by %s", tc.name)
			}
			receipt := waitForProviderPrepared(t, f.stream, "prep-parked-cancel-"+tc.name)
			if receipt["outcome"] != "canceled" {
				t.Fatalf("receipt = %+v, want canceled", receipt)
			}
			if f.daemon.providerPrepareInFlight(cmd.ExecutionContextKey) {
				t.Fatal("canceled parked-resident prepare still present in d.providerPrepares")
			}
			f.daemon.preparationWG.Wait()
			f.daemon.roomWarmupWG.Wait()
			if warmupCalls.Load() != 0 {
				t.Fatalf("canceled parked-resident prepare scheduled %d warmups, want 0", warmupCalls.Load())
			}
		})
	}
}

func TestRoomPrefixWarmupDefaultModelFallback(t *testing.T) {
	for _, tc := range []struct {
		name      string
		specModel string
	}{
		{name: "empty model", specModel: ""},
		{name: "pi-default model", specModel: "pi-default"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			got := make(chan RoomPrefixWarmupRequest, 1)
			f := newPiRoomWarmupFixture(t, func(opts *Options) {
				opts.LocalModels = fakePolyStrataLibrary{
					engine:        "polystrata",
					contextWindow: 65536,
					hasPiSpec:     true,
					piSpec: localmodels.DirectPiModelSpec{
						Efforts:       []string{"low", "high"},
						DefaultEffort: "low",
					},
				}
				opts.WarmupRoomPrefix = func(_ context.Context, req RoomPrefixWarmupRequest) (int, error) {
					got <- req
					return 410, nil
				}
			})
			defaultSpec := f.spec
			defaultSpec.Model = tc.specModel
			defaultSpec.DefaultModel = "localmodels/qwen3-32b"
			defaultSpec.LocalEngine = ""
			defaultSpec.ThinkingLevel = ""
			defaultSpec.ContextWindow = 0
			f.daemon.operationResolver = piRoomWarmupResolver{spec: defaultSpec}

			cmd := piProviderPrepareCmd("prep-default-"+tc.name, "agent-1", "room-default", true)
			if err := f.daemon.handleProviderPrepare(t.Context(), f.stream, cmd); err != nil {
				t.Fatal(err)
			}
			waitForProviderPrepared(t, f.stream, "prep-default-"+tc.name)
			select {
			case req := <-got:
				if req.Model != "localmodels/qwen3-32b" || req.Engine != "polystrata" || req.Effort != "low" {
					t.Fatalf("req = %+v, want model=localmodels/qwen3-32b engine=polystrata effort=low", req)
				}
			case <-time.After(2 * time.Second):
				t.Fatalf("default-model (%q) Pi Agent did not schedule Layer-2 warmup", tc.specModel)
			}
		})
	}
}

func TestPrefixWarmupRunnerWarmupRoomPrefixCanceledContextBailsEarly(t *testing.T) {
	t.Run("already canceled context skips scratch files, WarmupMCPServers, and RunRoomWarmup", func(t *testing.T) {
		tempBase := filepath.Join(t.TempDir(), "should-not-be-created")
		var mcpCalled, runCalled atomic.Int32
		runner := &PrefixWarmupRunner{
			ManagedMCPExtension: "/fake/pi-mcp.mjs",
			TempBase:            tempBase,
			PiInstallation: func() (lingercontext.ProviderInstallation, bool) {
				return lingercontext.ProviderInstallation{ExecutablePath: "/fake/pi"}, true
			},
			WarmupMCPServers: func(context.Context) (json.RawMessage, func(), error) {
				mcpCalled.Add(1)
				return nil, nil, nil
			},
			RunRoomWarmup: func(context.Context, native.Profile, native.PiPrefixWarmupOptions, string, string, string, native.StrataPinSpec, json.RawMessage) (int, error) {
				runCalled.Add(1)
				return 100, nil
			},
		}
		canceledCtx, cancel := context.WithCancel(t.Context())
		cancel()

		tokens, err := runner.WarmupRoomPrefix(canceledCtx, RoomPrefixWarmupRequest{
			Model:        "localmodels/qwen3-32b",
			Effort:       "low",
			Engine:       "polystrata",
			WorkingDir:   t.TempDir(),
			SystemPrompt: "Room instructions body",
		})
		if !errors.Is(err, context.Canceled) {
			t.Fatalf("err = %v, want context.Canceled", err)
		}
		if tokens != 0 {
			t.Fatalf("tokens = %d, want 0", tokens)
		}
		if mcpCalled.Load() != 0 || runCalled.Load() != 0 {
			t.Fatalf("mcpCalled=%d runCalled=%d, want 0/0", mcpCalled.Load(), runCalled.Load())
		}
		if _, statErr := os.Stat(tempBase); !os.IsNotExist(statErr) {
			t.Fatalf("tempBase %q was created despite canceled context", tempBase)
		}
	})

	t.Run("context canceled during WarmupMCPServers closes MCP and skips RunRoomWarmup", func(t *testing.T) {
		ctx, cancel := context.WithCancel(t.Context())
		var mcpClosed, runCalled atomic.Int32
		runner := &PrefixWarmupRunner{
			ManagedMCPExtension: "/fake/pi-mcp.mjs",
			TempBase:            t.TempDir(),
			PiInstallation: func() (lingercontext.ProviderInstallation, bool) {
				return lingercontext.ProviderInstallation{ExecutablePath: "/fake/pi"}, true
			},
			WarmupMCPServers: func(context.Context) (json.RawMessage, func(), error) {
				cancel()
				return json.RawMessage(`{"mcpServers":{}}`), func() {
					mcpClosed.Add(1)
				}, nil
			},
			RunRoomWarmup: func(context.Context, native.Profile, native.PiPrefixWarmupOptions, string, string, string, native.StrataPinSpec, json.RawMessage) (int, error) {
				runCalled.Add(1)
				return 100, nil
			},
		}

		tokens, err := runner.WarmupRoomPrefix(ctx, RoomPrefixWarmupRequest{
			Model:        "localmodels/qwen3-32b",
			Effort:       "low",
			Engine:       "polystrata",
			WorkingDir:   t.TempDir(),
			SystemPrompt: "Room instructions body",
		})
		if !errors.Is(err, context.Canceled) {
			t.Fatalf("err = %v, want context.Canceled", err)
		}
		if tokens != 0 {
			t.Fatalf("tokens = %d, want 0", tokens)
		}
		if mcpClosed.Load() != 1 {
			t.Fatalf("mcpClosed = %d, want 1", mcpClosed.Load())
		}
		if runCalled.Load() != 0 {
			t.Fatalf("runCalled = %d, want 0", runCalled.Load())
		}
	})
}

type blockingCompactSession struct {
	started chan struct{}
	release chan struct{}
}

func (b blockingCompactSession) CompactWithPrepare(ctx context.Context, _ string, _ func(context.Context, string) error) native.CompactResult {
	if b.started != nil {
		select {
		case <-b.started:
		default:
			close(b.started)
		}
	}
	select {
	case <-b.release:
		return native.CompactResult{Outcome: "compacted"}
	case <-ctx.Done():
		return native.CompactResult{Outcome: "canceled"}
	}
}

func TestRoomPrefixWarmupSessionCompactBlocksWarmup(t *testing.T) {
	var calls atomic.Int32
	f := newPiRoomWarmupFixture(t, func(opts *Options) {
		opts.WarmupRoomPrefix = func(context.Context, RoomPrefixWarmupRequest) (int, error) {
			calls.Add(1)
			return 400, nil
		}
	})
	compactStarted := make(chan struct{})
	compactRelease := make(chan struct{})
	f.daemon.takeParkedSession = func(string, string) parkedSession {
		return blockingCompactSession{started: compactStarted, release: compactRelease}
	}
	var closeOnce sync.Once
	releaseCompact := func() { closeOnce.Do(func() { close(compactRelease) }) }
	t.Cleanup(releaseCompact)

	compactCmd := protocol.Command{
		Type:                protocol.CommandSessionCompact,
		ProtocolVersion:     protocol.Version,
		CommandID:           "cmd-compact-block",
		RunnerID:            "computer-1",
		TenantID:            "tenant-1",
		AgentID:             "agent-1",
		RuntimeType:         "pi",
		ExecutionContextKey: string(mustJSON([]string{"meta", "agent-1", "room", "room-compacting"})),
		Payload:             mustJSON(map[string]any{"compact_id": "compact-block"}),
	}
	if err := f.daemon.handleSessionCompact(t.Context(), f.stream, compactCmd); err != nil {
		t.Fatal(err)
	}
	select {
	case <-compactStarted:
	case <-time.After(2 * time.Second):
		t.Fatal("session compaction did not start")
	}

	if !f.daemon.hasActiveRoomWarmupBlocker("agent-1") {
		t.Fatal("active session compaction did not block Layer-2 warm-up")
	}
	cmd := piProviderPrepareCmd("prep-during-compact", "agent-1", "room-cold-compact", true)
	f.daemon.maybeScheduleRoomPrefixWarmup(cmd, f.spec)
	releaseCompact()
	f.daemon.preparationWG.Wait()
	f.daemon.roomWarmupWG.Wait()
	if calls.Load() != 0 {
		t.Fatalf("Layer-2 warmup ran %d times while session_compact was active, want 0", calls.Load())
	}
}

func TestRoomPrefixWarmupConnectionLostCancelsWarmup(t *testing.T) {
	device, err := transport.GenerateIdentity()
	if err != nil {
		t.Fatal(err)
	}
	streamRelease := make(chan struct{})
	stream := &fakeStream{wait: streamRelease}
	started := make(chan struct{}, 1)
	canceled := make(chan struct{}, 1)
	f := newPiRoomWarmupFixture(t, func(opts *Options) {
		opts.ControlPlane = fakeControlPlane{stream: stream}
		opts.IdentityStore = fakeStore{value: device}
		opts.WarmupRoomPrefix = func(ctx context.Context, _ RoomPrefixWarmupRequest) (int, error) {
			started <- struct{}{}
			<-ctx.Done()
			canceled <- struct{}{}
			return 0, ctx.Err()
		}
	})
	f.daemon.daemonID = device.DaemonID

	connErr := make(chan error, 1)
	go func() {
		connErr <- f.daemon.runConnection(t.Context(), device)
	}()
	waitForEvents(t, stream, 1)

	cmd := piProviderPrepareCmd("prep-conn-loss", "agent-1", "room-conn-loss", true)
	if err := f.daemon.handleProviderPrepare(t.Context(), stream, cmd); err != nil {
		t.Fatal(err)
	}
	select {
	case <-started:
	case <-time.After(2 * time.Second):
		t.Fatal("warmup did not start before connection loss")
	}

	close(streamRelease)
	select {
	case err := <-connErr:
		if !errors.Is(err, io.EOF) {
			t.Fatalf("runConnection err = %v, want io.EOF", err)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("runConnection did not return on stream EOF")
	}
	select {
	case <-canceled:
	case <-time.After(2 * time.Second):
		t.Fatal("in-flight Layer-2 warmup was not canceled on connection loss")
	}
}

func TestRoomPrefixWarmupStandbyDefaultModelAndUseLease(t *testing.T) {
	t.Run("skips when DefaultModel fallback resolves to standby local model", func(t *testing.T) {
		var calls atomic.Int32
		f := newPiRoomWarmupFixture(t, func(opts *Options) {
			opts.LocalModels = fakePolyStrataLibrary{engine: "polystrata", standby: true}
			opts.WarmupRoomPrefix = func(context.Context, RoomPrefixWarmupRequest) (int, error) {
				calls.Add(1)
				return 400, nil
			}
		})
		defaultSpec := f.spec
		defaultSpec.Model = "pi-default"
		defaultSpec.DefaultModel = "localmodels/qwen3-32b"
		defaultSpec.LocalEngine = ""
		f.daemon.operationResolver = piRoomWarmupResolver{spec: defaultSpec}

		cmd := piProviderPrepareCmd("prep-standby-default", "agent-1", "room-standby-default", true)
		if err := f.daemon.handleProviderPrepare(t.Context(), f.stream, cmd); err != nil {
			t.Fatal(err)
		}
		waitForProviderPrepared(t, f.stream, "prep-standby-default")
		f.daemon.preparationWG.Wait()
		f.daemon.roomWarmupWG.Wait()
		if calls.Load() != 0 {
			t.Fatalf("standby DefaultModel scheduled %d warmups, want 0", calls.Load())
		}
	})

	t.Run("holds local model use lease around warmupFn and releases after", func(t *testing.T) {
		var (
			activeLeases   atomic.Int32
			acquireCalls   atomic.Int32
			releaseCalls   atomic.Int32
			heldDuringRun  atomic.Bool
			acquiredModels sync.Map
		)
		done := make(chan struct{}, 1)
		f := newPiRoomWarmupFixture(t, func(opts *Options) {
			opts.LocalModels = fakePolyStrataLibrary{
				engine: "polystrata",
				onAcquireUse: func(model string) func() {
					acquireCalls.Add(1)
					activeLeases.Add(1)
					acquiredModels.Store(model, true)
					return func() {
						activeLeases.Add(-1)
						releaseCalls.Add(1)
					}
				},
			}
			opts.WarmupRoomPrefix = func(_ context.Context, req RoomPrefixWarmupRequest) (int, error) {
				if activeLeases.Load() == 1 {
					heldDuringRun.Store(true)
				}
				done <- struct{}{}
				return 512, nil
			}
		})

		cmd := piProviderPrepareCmd("prep-lease", "agent-1", "room-lease", true)
		if err := f.daemon.handleProviderPrepare(t.Context(), f.stream, cmd); err != nil {
			t.Fatal(err)
		}
		select {
		case <-done:
		case <-time.After(2 * time.Second):
			t.Fatal("warmup did not run")
		}
		f.daemon.preparationWG.Wait()
		f.daemon.roomWarmupWG.Wait()
		if !heldDuringRun.Load() {
			t.Fatal("local model use lease was not held during warmupFn")
		}
		if acquireCalls.Load() != 1 || releaseCalls.Load() != 1 || activeLeases.Load() != 0 {
			t.Fatalf("leases acquire=%d release=%d active=%d, want 1/1/0",
				acquireCalls.Load(), releaseCalls.Load(), activeLeases.Load())
		}
		if _, ok := acquiredModels.Load("localmodels/qwen3-32b"); !ok {
			t.Fatal("AcquireUse was not called with resolved model localmodels/qwen3-32b")
		}
	})
}
