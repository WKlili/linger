package main

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"io"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/localtools"
)

type fakeStatusSource struct {
	mu              sync.Mutex
	state           string
	active          int
	modelInvokes    int
	computerUseApps []localtools.ComputerUseApp
}

func (f *fakeStatusSource) GatewayState() string {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.state
}

func (f *fakeStatusSource) ActiveOperationCount() int {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.active
}

func (f *fakeStatusSource) ActiveModelInvokeCount() int {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.modelInvokes
}

func (f *fakeStatusSource) ActiveComputerUseApps() []localtools.ComputerUseApp {
	f.mu.Lock()
	defer f.mu.Unlock()
	return cloneComputerUseApps(f.computerUseApps)
}

func (f *fakeStatusSource) set(state string, active int) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.state, f.active = state, active
}

func (f *fakeStatusSource) setModelInvokes(modelInvokes int) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.modelInvokes = modelInvokes
}

func (f *fakeStatusSource) setComputerUseApps(apps []localtools.ComputerUseApp) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.computerUseApps = cloneComputerUseApps(apps)
}

func TestDesktopChannelShutsDownOnStdinEOF(t *testing.T) {
	reader, writer := io.Pipe()
	channel := newDesktopChannel(io.Discard)
	done := make(chan struct{})
	go channel.read(reader, func() { close(done) })
	if _, err := writer.Write([]byte(`{"type":"hello","features":["permissions.v1"]}` + "\nnot json\n")); err != nil {
		t.Fatal(err)
	}
	select {
	case <-done:
		t.Fatal("shutdown before stdin closed")
	case <-time.After(20 * time.Millisecond):
	}
	_ = writer.Close()
	select {
	case <-done:
	case <-time.After(time.Second):
		t.Fatal("shutdown did not follow stdin EOF")
	}
	if _, err := channel.LingerPermissions(t.Context(), "status", ""); !errors.Is(err, localtools.ErrLingerBridgeUnavailable) {
		t.Fatalf("a closed channel accepted a request: %v", err)
	}
}

func TestReportDesktopStatusWritesChangesOnly(t *testing.T) {
	source := &fakeStatusSource{state: "connecting"}
	reader, writer := io.Pipe()
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	channel := newDesktopChannel(writer)
	go func() {
		reportDesktopStatus(ctx, channel.encode, source, 5*time.Millisecond)
		_ = writer.Close()
	}()
	lines := bufio.NewScanner(reader)
	next := func() desktopStatus {
		t.Helper()
		if !lines.Scan() {
			t.Fatal("status stream ended")
		}
		var status desktopStatus
		if err := json.Unmarshal(lines.Bytes(), &status); err != nil {
			t.Fatalf("line %q: %v", lines.Text(), err)
		}
		return status
	}
	if got := next(); !desktopStatusEqual(got, desktopStatus{Type: "status", GatewayState: "connecting"}) {
		t.Fatalf("first = %+v", got)
	}
	source.set("connected", 0)
	if got := next(); got.GatewayState != "connected" || got.ActiveOperations != 0 {
		t.Fatalf("second = %+v", got)
	}
	source.set("connected", 2)
	if got := next(); got.ActiveOperations != 2 || got.ActiveModelInvokes != 0 {
		t.Fatalf("third = %+v", got)
	}
	source.setModelInvokes(1)
	if got := next(); got.ActiveOperations != 2 || got.ActiveModelInvokes != 1 {
		t.Fatalf("fourth = %+v", got)
	}
	source.setModelInvokes(0)
	if got := next(); got.ActiveOperations != 2 || got.ActiveModelInvokes != 0 {
		t.Fatalf("fifth = %+v", got)
	}
	source.setComputerUseApps([]localtools.ComputerUseApp{
		{BundleID: "com.apple.Notes", AppName: "Notes", PID: 101, WindowIDs: []uint32{42}},
	})
	if got := next(); len(got.ComputerUseApps) != 1 || got.ComputerUseApps[0].BundleID != "com.apple.Notes" {
		t.Fatalf("sixth = %+v", got)
	}
	source.setComputerUseApps(nil)
	if got := next(); len(got.ComputerUseApps) != 0 {
		t.Fatalf("seventh = %+v", got)
	}
	cancel()
	if lines.Scan() {
		t.Fatalf("unchanged state was repeated: %q", lines.Text())
	}
}

func TestDesktopChannelDispatchesComputerUseStopCommands(t *testing.T) {
	desktop := startFakeDesktop(t, time.Second)
	type stopAppCall struct {
		bundleID string
		pid      int
	}
	stoppedApp := make(chan stopAppCall, 1)
	stoppedAll := make(chan struct{}, 1)
	desktop.channel.onStopComputerUseApp = func(bundleID string, pid int) {
		stoppedApp <- stopAppCall{bundleID: bundleID, pid: pid}
	}
	desktop.channel.onStopAllComputerUse = func() {
		stoppedAll <- struct{}{}
	}

	desktop.send(t, `{"type":"computer_use.stop_app","bundle_id":"com.apple.Notes","pid":123}`)
	select {
	case got := <-stoppedApp:
		if got.bundleID != "com.apple.Notes" || got.pid != 123 {
			t.Fatalf("stop_app = %+v", got)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("timed out waiting for computer_use.stop_app callback")
	}

	desktop.send(t, `{"type":"computer_use.stop_all"}`)
	select {
	case <-stoppedAll:
	case <-time.After(2 * time.Second):
		t.Fatal("timed out waiting for computer_use.stop_all callback")
	}
}

func TestDesktopChannelDispatchesAppUpdatePrefetchAndIgnoresUnknownFrames(t *testing.T) {
	desktop := startFakeDesktop(t, time.Second)
	type prefetchCall struct {
		targetAppVersion string
		source           string
	}
	dispatched := make(chan prefetchCall, 2)
	blockFirst := make(chan struct{})
	desktop.channel.onAppUpdatePrefetch = func(targetAppVersion, source string) {
		dispatched <- prefetchCall{targetAppVersion: targetAppVersion, source: source}
		if targetAppVersion == "0.2.15" {
			<-blockFirst
		}
	}

	// Unknown future frame types are silently ignored without disrupting the channel.
	desktop.send(t, `{"type":"future.unknown_event","payload":{"nested":true}}`)
	desktop.send(t, `{"type":"localmodels.app_update_prefetch","target_app_version":"0.2.15","source":"desktop_shell"}`)
	// A second frame arrives while the first callback is still blocked, proving
	// dispatch runs non-blockingly off the stdin scanner goroutine.
	desktop.send(t, `{"type":"localmodels.app_update_prefetch","target_app_version":"0.2.16","source":"app_bundle"}`)

	got := make([]prefetchCall, 0, 2)
	for range 2 {
		select {
		case call := <-dispatched:
			got = append(got, call)
		case <-time.After(2 * time.Second):
			t.Fatal("timed out waiting for localmodels.app_update_prefetch dispatch")
		}
	}
	close(blockFirst)

	sawShell := false
	sawBundle := false
	for _, call := range got {
		if call.targetAppVersion == "0.2.15" && call.source == "desktop_shell" {
			sawShell = true
		}
		if call.targetAppVersion == "0.2.16" && call.source == "app_bundle" {
			sawBundle = true
		}
	}
	if !sawShell || !sawBundle {
		t.Fatalf("unexpected prefetch dispatches: %+v", got)
	}
}

// fakeDesktop plays the Desktop app on the other end of the stdio pipes.
type fakeDesktop struct {
	channel *desktopChannel
	stdin   *io.PipeWriter
	lines   chan map[string]any
	done    chan struct{}
}

func startFakeDesktop(t *testing.T, timeout time.Duration) *fakeDesktop {
	t.Helper()
	stdinReader, stdinWriter := io.Pipe()
	stdoutReader, stdoutWriter := io.Pipe()
	desktop := &fakeDesktop{channel: newDesktopChannel(stdoutWriter), stdin: stdinWriter, lines: make(chan map[string]any, 64), done: make(chan struct{})}
	desktop.channel.timeout = timeout
	go desktop.channel.read(stdinReader, func() { close(desktop.done) })
	go func() {
		scanner := bufio.NewScanner(stdoutReader)
		for scanner.Scan() {
			var line map[string]any
			if err := json.Unmarshal(scanner.Bytes(), &line); err != nil {
				t.Errorf("stdout line %q is not one JSON object: %v", scanner.Text(), err)
				continue
			}
			desktop.lines <- line
		}
	}()
	t.Cleanup(func() {
		_ = stdinWriter.Close()
		_ = stdoutWriter.Close()
	})
	return desktop
}

func (f *fakeDesktop) send(t *testing.T, line string) {
	t.Helper()
	if _, err := f.stdin.Write([]byte(line + "\n")); err != nil {
		t.Fatal(err)
	}
}

// request returns the next permission request, skipping status lines.
func (f *fakeDesktop) request(t *testing.T) map[string]any {
	t.Helper()
	for {
		select {
		case line := <-f.lines:
			if line["type"] == "permission.request" {
				return line
			}
		case <-time.After(5 * time.Second):
			t.Fatal("no permission request")
		}
	}
}

func TestDesktopChannelWithoutHelloReportsUnavailable(t *testing.T) {
	desktop := startFakeDesktop(t, time.Second)
	if _, err := desktop.channel.LingerPermissions(t.Context(), "status", ""); !errors.Is(err, localtools.ErrLingerBridgeUnavailable) {
		t.Fatalf("err = %v", err)
	}
	desktop.send(t, `{"type":"hello","features":["other"]}`)
	time.Sleep(20 * time.Millisecond)
	if _, err := desktop.channel.LingerPermissions(t.Context(), "status", ""); !errors.Is(err, localtools.ErrLingerBridgeUnavailable) {
		t.Fatalf("a hello without permissions.v1 enabled requests: %v", err)
	}
	// The permission service then reports the app's permissions as unknown.
	service := localtools.NewComputerPermissions(localtools.ComputerPermissionOptions{Platform: "darwin", Desktop: true, Linger: desktop.channel})
	status, err := service.ComputerPermission(t.Context(), "status", "", "")
	if err != nil {
		t.Fatal(err)
	}
	for _, item := range status.Subjects[0].Permissions {
		if item.State != "unknown" || item.Prompt != "settings_only" {
			t.Fatalf("linger = %+v", status.Subjects[0])
		}
	}
}

func (f *fakeDesktop) awaitPermissions(t *testing.T) {
	t.Helper()
	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		f.channel.mu.Lock()
		ready := f.channel.permissions
		f.channel.mu.Unlock()
		if ready {
			return
		}
		time.Sleep(time.Millisecond)
	}
	t.Fatal("desktop channel did not record permissions.v1 hello")
}

func TestDesktopChannelRoundTripsRequestsBesideStatusLines(t *testing.T) {
	desktop := startFakeDesktop(t, 5*time.Second)
	desktop.send(t, `{"type":"hello","features":["permissions.v1"]}`)
	desktop.awaitPermissions(t)
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	source := &fakeStatusSource{state: "connecting"}
	go reportDesktopStatus(ctx, desktop.channel.encode, source, time.Millisecond)
	go func() {
		for i := 0; ctx.Err() == nil; i++ {
			source.set("connecting", i)
			time.Sleep(time.Millisecond)
		}
	}()

	type answer struct {
		permissions []localtools.LingerPermission
		err         error
	}
	answers := make(chan answer, 2)
	go func() {
		permissions, err := desktop.channel.LingerPermissions(ctx, "prompt", "screen_recording")
		answers <- answer{permissions, err}
	}()
	first := desktop.request(t)
	if first["op"] != "prompt" || first["permission"] != "screen_recording" || first["id"] == "" {
		t.Fatalf("request = %v", first)
	}
	go func() {
		permissions, err := desktop.channel.LingerPermissions(ctx, "status", "")
		answers <- answer{permissions, err}
	}()
	second := desktop.request(t)
	if _, ok := second["permission"]; ok || second["op"] != "status" {
		t.Fatalf("status request = %v", second)
	}
	// Answers arrive out of order; each reaches its own request.
	desktop.send(t, `{"type":"permission.response","id":"`+second["id"].(string)+`","ok":false,"error":"busy"}`)
	desktop.send(t, `{"type":"permission.response","id":"unknown","ok":true,"permissions":[]}`)
	desktop.send(t, `{"type":"permission.response","id":"`+first["id"].(string)+`","ok":true,"permissions":[{"id":"screen_recording","state":"denied","relaunch_required":true},{"id":"accessibility","state":"granted","relaunch_required":false}]}`)
	var refused *localtools.LingerBridgeError
	for range 2 {
		got := <-answers
		switch {
		case errors.As(got.err, &refused):
			if refused.Code != "busy" {
				t.Fatalf("refusal = %+v", refused)
			}
		case got.err != nil:
			t.Fatal(got.err)
		case len(got.permissions) != 2 || got.permissions[0] != (localtools.LingerPermission{ID: "screen_recording", State: "denied", RelaunchRequired: true}):
			t.Fatalf("permissions = %+v", got.permissions)
		}
	}
	if refused == nil {
		t.Fatal("the refusal did not reach its request")
	}
}

func TestDesktopChannelRequestTimesOut(t *testing.T) {
	desktop := startFakeDesktop(t, 30*time.Millisecond)
	desktop.send(t, `{"type":"hello","features":["permissions.v1"]}`)
	desktop.awaitPermissions(t)
	result := make(chan error, 1)
	go func() {
		_, err := desktop.channel.LingerPermissions(t.Context(), "status", "")
		result <- err
	}()
	request := desktop.request(t)
	if err := <-result; !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("err = %v", err)
	}
	// A late answer finds no waiter and changes nothing.
	desktop.send(t, `{"type":"permission.response","id":"`+request["id"].(string)+`","ok":true,"permissions":[]}`)
	desktop.channel.mu.Lock()
	pending := len(desktop.channel.pending)
	desktop.channel.mu.Unlock()
	if pending != 0 {
		t.Fatalf("pending = %d", pending)
	}

	desktop.channel.timeout = 2 * time.Second
	ctx, cancel := context.WithCancel(t.Context())
	go func() {
		_, err := desktop.channel.LingerPermissions(ctx, "status", "")
		result <- err
	}()
	desktop.request(t)
	cancel()
	if err := <-result; !errors.Is(err, context.Canceled) {
		t.Fatalf("a canceled request kept waiting: %v", err)
	}
}

func TestDesktopChannelFailsPendingRequestsAtEOF(t *testing.T) {
	desktop := startFakeDesktop(t, 5*time.Second)
	desktop.send(t, `{"type":"hello","features":["permissions.v1"]}`)
	desktop.awaitPermissions(t)
	result := make(chan error, 1)
	go func() {
		_, err := desktop.channel.LingerPermissions(t.Context(), "relaunch", "")
		result <- err
	}()
	desktop.request(t)
	_ = desktop.stdin.Close()
	select {
	case err := <-result:
		if err == nil || !strings.Contains(err.Error(), "closed") {
			t.Fatalf("err = %v", err)
		}
	case <-time.After(time.Second):
		t.Fatal("the request outlived stdin")
	}
	<-desktop.done
}
