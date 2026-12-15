package localmodels

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"os"
	"strings"
	"sync"
	"time"

	wire "github.com/simplexai-labs/linger/contracts-go/runnergateway"
)

// speechEventLine is one localmodels.speech-event/v1 or localmodels.tts-event/v1
// JSONL event line (or terminal JSON document).
type speechEventLine struct {
	Schema         string          `json:"schema"`
	Event          string          `json:"event"`
	Model          json.RawMessage `json:"model"`
	Step           string          `json:"step"`
	DoneBytes      float64         `json:"done_bytes"`
	TotalBytes     float64         `json:"total_bytes"`
	BytesPerSecond float64         `json:"bytes_per_second"`
	Source         string          `json:"source"`
	Connections    *float64        `json:"connections"`
	Code           string          `json:"code"`
	Message        string          `json:"message"`
}

func (e speechEventLine) modelID(fallback string) string {
	var id string
	if json.Unmarshal(e.Model, &id) == nil && id != "" {
		return id
	}
	var obj struct {
		ID string `json:"id"`
	}
	if json.Unmarshal(e.Model, &obj) == nil && obj.ID != "" {
		return obj.ID
	}
	return fallback
}

func parseSidecarEvent(line []byte, expectedSchema string) (speechEventLine, bool) {
	if len(line) == 0 {
		return speechEventLine{}, false
	}
	var ev speechEventLine
	if err := json.Unmarshal(line, &ev); err != nil || ev.Schema != expectedSchema {
		return speechEventLine{}, false
	}
	switch ev.Event {
	case "progress", "result", "error":
		return ev, true
	default:
		return speechEventLine{}, false
	}
}

func buildSidecarDownloadProgress(step string, ev speechEventLine) *wire.LocalSpeechDownloadProgress {
	return &wire.LocalSpeechDownloadProgress{
		Step:           step,
		DoneBytes:      bytesValue(ev.DoneBytes),
		TotalBytes:     bytesValue(ev.TotalBytes),
		BytesPerSecond: bytesValue(ev.BytesPerSecond),
		Source:         clip(strings.TrimSpace(ev.Source), 200),
		Connections:    counter(ev.Connections),
	}
}

func cloneJSON[T any](value T) T {
	encoded, err := json.Marshal(value)
	if err != nil {
		return value
	}
	var clone T
	if json.Unmarshal(encoded, &clone) != nil {
		return value
	}
	return clone
}

// tailSidecarJSONL tails a streaming speech or tts action's JSONL output file
// until the child exits (returning true and its exit error) or ctx is cancelled
// (returning false, nil).
func tailSidecarJSONL(
	ctx context.Context,
	path string,
	expectedSchema string,
	doneCh <-chan error,
	onEvent func(speechEventLine),
) (bool, error) {
	file, err := os.Open(path)
	if err != nil {
		select {
		case exitErr := <-doneCh:
			return true, exitErr
		case <-ctx.Done():
			return false, nil
		}
	}
	defer func() { _ = file.Close() }()

	reader := bufio.NewReader(file)
	var pending []byte
	discardLine := false
	drain := func() {
		for {
			chunk, readErr := reader.ReadBytes('\n')
			if discardLine {
				if readErr == nil {
					discardLine = false
				}
				if readErr != nil {
					return
				}
				continue
			}
			pending = append(pending, chunk...)
			if len(pending) > maxEventLine {
				pending = nil
				if readErr != nil {
					discardLine = true
					return
				}
				continue
			}
			if readErr != nil {
				return
			}
			if ev, ok := parseSidecarEvent(bytes.TrimSpace(pending), expectedSchema); ok {
				onEvent(ev)
			}
			pending = nil
		}
	}

	ticker := time.NewTicker(tailPollInterval)
	defer ticker.Stop()
	for {
		drain()
		select {
		case exitErr := <-doneCh:
			drain()
			if !discardLine {
				if ev, ok := parseSidecarEvent(bytes.TrimSpace(pending), expectedSchema); ok {
					onEvent(ev)
				}
			}
			return true, exitErr
		case <-ctx.Done():
			return false, nil
		case <-ticker.C:
		}
	}
}

// sidecarProgressPublisher coordinates deep-cloned snapshot commits and
// throttled JSONL progress updates for SpeechLibrary and TtsLibrary.
type sidecarProgressPublisher[S any] struct {
	publishMu sync.Mutex

	lastProgress time.Time
	timer        *time.Timer
	timerID      uint64
	commits      uint64
}

func (p *sidecarProgressPublisher[S]) stopTimerLocked() {
	if p.timer != nil {
		p.timer.Stop()
		p.timer = nil
		p.timerID++
	}
}

func (p *sidecarProgressPublisher[S]) waitPendingPublish() {
	p.publishMu.Lock()
	p.publishMu.Unlock() //nolint:staticcheck // SA2001: barrier lock waits for any in-flight publish callback to finish
}

func (p *sidecarProgressPublisher[S]) commitAndPublish(
	mu *sync.Mutex,
	closed *bool,
	current **S,
	publish func(S),
	snapshot S,
	onCommit func(),
) {
	p.publishMu.Lock()
	defer p.publishMu.Unlock()
	mu.Lock()
	if *closed {
		mu.Unlock()
		return
	}
	p.stopTimerLocked()
	stored := cloneJSON(snapshot)
	*current = &stored
	p.commits++
	if onCommit != nil {
		onCommit()
	}
	mu.Unlock()
	publish(cloneJSON(stored))
}

func (p *sidecarProgressPublisher[S]) publishIfUnchanged(
	mu *sync.Mutex,
	closed *bool,
	publish func(S),
	snapshot S,
	expectedCommits uint64,
) bool {
	p.publishMu.Lock()
	defer p.publishMu.Unlock()
	mu.Lock()
	if *closed {
		mu.Unlock()
		return false
	}
	newerCommitted := p.commits != expectedCommits
	mu.Unlock()
	if newerCommitted {
		return true
	}
	publish(snapshot)
	return true
}

type sidecarUpdateStatus int

const (
	sidecarUpdateRejected sidecarUpdateStatus = iota
	sidecarUpdateCommitted
	sidecarUpdateStale
)

func (p *sidecarProgressPublisher[S]) commitAndPublishIf(
	mu *sync.Mutex,
	closed *bool,
	current **S,
	publish func(S),
	snapshot S,
	allowLocked func() bool,
	prepareLocked func(prev *S, next *S),
	onCommit func(),
) (S, bool) {
	p.publishMu.Lock()
	defer p.publishMu.Unlock()
	mu.Lock()
	if *closed {
		mu.Unlock()
		return snapshot, false
	}
	if allowLocked != nil && !allowLocked() {
		var existing S
		if *current != nil {
			existing = cloneJSON(**current)
		}
		mu.Unlock()
		return existing, false
	}
	p.stopTimerLocked()
	stored := cloneJSON(snapshot)
	if prepareLocked != nil {
		prepareLocked(*current, &stored)
	}
	*current = &stored
	p.commits++
	if onCommit != nil {
		onCommit()
	}
	published := cloneJSON(stored)
	mu.Unlock()
	publish(published)
	return cloneJSON(published), true
}

func (p *sidecarProgressPublisher[S]) updateAndPublish(
	mu *sync.Mutex,
	closed *bool,
	current **S,
	publish func(S),
	allowLocked func(commits uint64) bool,
	mutate func(*S) bool,
	onCommit func(S),
) (S, sidecarUpdateStatus) {
	var zero S
	p.publishMu.Lock()
	defer p.publishMu.Unlock()
	mu.Lock()
	if *closed || *current == nil {
		mu.Unlock()
		return zero, sidecarUpdateRejected
	}
	if allowLocked != nil && !allowLocked(p.commits) {
		existing := cloneJSON(**current)
		mu.Unlock()
		return existing, sidecarUpdateStale
	}
	next := cloneJSON(**current)
	if !mutate(&next) {
		mu.Unlock()
		return zero, sidecarUpdateRejected
	}
	p.stopTimerLocked()
	*current = &next
	p.commits++
	if onCommit != nil {
		onCommit(next)
	}
	published := cloneJSON(next)
	mu.Unlock()
	publish(published)
	return cloneJSON(published), sidecarUpdateCommitted
}

func (p *sidecarProgressPublisher[S]) applyProgress(
	ctx context.Context,
	mu *sync.Mutex,
	closed *bool,
	current **S,
	now func() time.Time,
	interval time.Duration,
	publish func(S),
	apply func(*S) (changed bool, immediate bool),
) {
	p.publishMu.Lock()
	defer p.publishMu.Unlock()
	mu.Lock()
	if *closed || *current == nil {
		mu.Unlock()
		return
	}
	changed, immediate := apply(*current)
	if !changed {
		mu.Unlock()
		return
	}
	p.commits++
	var toPublish *S
	wait := interval - now().Sub(p.lastProgress)
	if immediate || wait <= 0 {
		snap := p.takeSnapshotLocked(*current, now)
		toPublish = &snap
	} else if p.timer == nil {
		p.timerID++
		id := p.timerID
		p.timer = time.AfterFunc(wait, func() {
			p.flush(ctx, mu, closed, current, now, publish, id)
		})
	}
	mu.Unlock()
	if toPublish != nil {
		publish(*toPublish)
	}
}

func (p *sidecarProgressPublisher[S]) flush(
	ctx context.Context,
	mu *sync.Mutex,
	closed *bool,
	current **S,
	now func() time.Time,
	publish func(S),
	id uint64,
) {
	p.publishMu.Lock()
	defer p.publishMu.Unlock()
	mu.Lock()
	if *closed || ctx.Err() != nil || *current == nil || p.timer == nil || p.timerID != id {
		mu.Unlock()
		return
	}
	snapshot := p.takeSnapshotLocked(*current, now)
	mu.Unlock()
	publish(snapshot)
}

func (p *sidecarProgressPublisher[S]) takeSnapshotLocked(current *S, now func() time.Time) S {
	p.stopTimerLocked()
	p.lastProgress = now()
	return cloneJSON(*current)
}

type sidecarStreamConfig struct {
	ctx              context.Context
	track            func(int) bool
	done             func()
	mu               *sync.Mutex
	jobs             map[string]int
	modelID          string
	outPath          string
	errPath          string
	expectedSchema   string
	doneCh           <-chan error
	cleanupAsync     func()
	hasCached        func() bool
	refresh          func(context.Context)
	refreshOnSuccess func(context.Context)
	onProgress       func(speechEventLine)
	onReleaseLocked  func()
}

func superviseSidecarStream(cfg sidecarStreamConfig) {
	if !cfg.track(1) {
		cfg.cleanupAsync()
		return
	}
	if cfg.modelID != "" {
		cfg.mu.Lock()
		cfg.jobs[cfg.modelID]++
		cfg.mu.Unlock()
	}
	go func() {
		defer cfg.done()
		jobReleased := false
		releaseJob := func() {
			if jobReleased || cfg.modelID == "" {
				return
			}
			jobReleased = true
			cfg.mu.Lock()
			if cfg.jobs[cfg.modelID] <= 1 {
				delete(cfg.jobs, cfg.modelID)
				if cfg.onReleaseLocked != nil {
					cfg.onReleaseLocked()
				}
			} else {
				cfg.jobs[cfg.modelID]--
			}
			cfg.mu.Unlock()
		}
		defer func() {
			releaseJob()
			_ = os.Remove(cfg.outPath)
			_ = os.Remove(cfg.errPath)
		}()
		if !cfg.hasCached() {
			cfg.refresh(cfg.ctx)
		}
		sawError := false
		exited, exitErr := tailSidecarJSONL(cfg.ctx, cfg.outPath, cfg.expectedSchema, cfg.doneCh, func(ev speechEventLine) {
			if ev.Event == "error" {
				sawError = true
				return
			}
			if ev.Event == "progress" {
				cfg.onProgress(ev)
			}
		})
		if exited && cfg.ctx.Err() == nil {
			releaseJob()
			if exitErr == nil && !sawError && cfg.refreshOnSuccess != nil {
				cfg.refreshOnSuccess(cfg.ctx)
				return
			}
			cfg.refresh(cfg.ctx)
		}
	}()
}
