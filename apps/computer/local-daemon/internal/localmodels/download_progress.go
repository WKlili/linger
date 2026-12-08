package localmodels

import (
	"strings"
	"time"

	wire "github.com/simplexai-labs/linger/contracts-go/runnergateway"
)

// defaultDownloadStallGrace bounds how long a download with unchanged done
// bytes smooths transient 0 B/s ticks before surfacing a stall to clients.
const defaultDownloadStallGrace = 7 * time.Second

type downloadMergeOptions struct {
	AllowZeroSpeed bool
}

type downloadLiveness struct {
	doneBytes      uint64
	lastProgressAt time.Time
}

// downloadProgressTracker tracks when each active download last made forward
// byte progress so transient 0 B/s dips are smoothed while sustained stalls
// propagate bytes_per_second = 0. Callers must serialize access.
type downloadProgressTracker struct {
	grace time.Duration
	items map[string]downloadLiveness
}

func newDownloadProgressTracker(grace time.Duration) *downloadProgressTracker {
	if grace <= 0 {
		grace = defaultDownloadStallGrace
	}
	return &downloadProgressTracker{
		grace: grace,
		items: make(map[string]downloadLiveness),
	}
}

func (t *downloadProgressTracker) allowZeroSpeed(
	modelID string,
	prev *downloadProgressFields,
	next downloadProgressFields,
	now time.Time,
) bool {
	if t == nil || modelID == "" {
		return false
	}
	if t.items == nil {
		t.items = make(map[string]downloadLiveness)
	}
	if now.IsZero() {
		now = time.Now()
	}
	if prev == nil {
		done := next.DoneBytes
		if next.TotalBytes > 0 && done > next.TotalBytes {
			done = next.TotalBytes
		}
		t.items[modelID] = downloadLiveness{
			doneBytes:      done,
			lastProgressAt: now,
		}
		return false
	}
	prevDone := prev.DoneBytes
	if prev.TotalBytes > 0 && prevDone > prev.TotalBytes {
		prevDone = prev.TotalBytes
	}
	if normalizeDownloadStep(next.Step) == "verify" {
		t.items[modelID] = downloadLiveness{
			doneBytes:      max(prevDone, next.DoneBytes),
			lastProgressAt: now,
		}
		return true
	}
	if normalizeDownloadStep(prev.Step) == "verify" {
		t.items[modelID] = downloadLiveness{
			doneBytes:      max(prevDone, next.DoneBytes),
			lastProgressAt: now,
		}
		return false
	}
	if next.DoneBytes > prevDone || next.BytesPerSecond > 0 {
		t.items[modelID] = downloadLiveness{
			doneBytes:      max(prevDone, next.DoneBytes),
			lastProgressAt: now,
		}
		return false
	}
	entry, ok := t.items[modelID]
	if !ok || entry.doneBytes != prevDone {
		t.items[modelID] = downloadLiveness{
			doneBytes:      prevDone,
			lastProgressAt: now,
		}
		return false
	}
	return now.Sub(entry.lastProgressAt) >= t.grace
}

func (t *downloadProgressTracker) clear(modelID string) {
	if t == nil || modelID == "" {
		return
	}
	delete(t.items, modelID)
}

func (t *downloadProgressTracker) prune(active map[string]struct{}) {
	if t == nil || len(t.items) == 0 {
		return
	}
	for id := range t.items {
		if _, ok := active[id]; !ok {
			delete(t.items, id)
		}
	}
}

type downloadProgressFields struct {
	Step           string
	DoneBytes      uint64
	TotalBytes     uint64
	BytesPerSecond uint64
	HasSpeed       bool
	Source         string
	Connections    *uint64
}

func normalizeDownloadStep(step string) string {
	if strings.TrimSpace(step) == "verify" {
		return "verify"
	}
	return "download"
}

// mergeDownloadProgressFieldsWithOptions folds one incoming progress
// observation onto the previous observation of the same active download
// lifecycle so done bytes, total bytes, speed, and download source never
// regress across multi-file verification steps, mirror retries, or stale
// status snapshots, while allowing explicit stall transitions to propagate.
func mergeDownloadProgressFieldsWithOptions(
	prev *downloadProgressFields,
	next downloadProgressFields,
	opts downloadMergeOptions,
) downloadProgressFields {
	next.Step = normalizeDownloadStep(next.Step)
	next.Source = clip(strings.TrimSpace(next.Source), 200)

	if prev == nil {
		if next.TotalBytes > 0 && next.DoneBytes > next.TotalBytes {
			next.DoneBytes = next.TotalBytes
		}
		if next.Step == "verify" {
			next.BytesPerSecond = 0
			next.HasSpeed = false
		} else if next.BytesPerSecond == 0 && !opts.AllowZeroSpeed {
			next.HasSpeed = false
		}
		next.Connections = cloneUint64Ptr(next.Connections)
		return next
	}

	prevTotal := prev.TotalBytes
	prevDone := prev.DoneBytes
	if prevTotal > 0 && prevDone > prevTotal {
		prevDone = prevTotal
	}
	incomingDone := next.DoneBytes
	incomingTotal := next.TotalBytes

	switch {
	case next.TotalBytes == 0 && prevTotal > 0:
		next.TotalBytes = prevTotal
		if next.DoneBytes < prevDone {
			next.DoneBytes = prevDone
		}
	case prevTotal == 0:
		if next.DoneBytes < prevDone {
			next.DoneBytes = prevDone
		}
	case next.TotalBytes == prevTotal:
		if next.DoneBytes < prevDone {
			next.DoneBytes = prevDone
		}
	case next.TotalBytes < prevTotal:
		// A smaller total during verification or with fewer done bytes
		// indicates a single-file or stale payload; keep the job total and
		// high-water bytes instead of bouncing backwards.
		clampedIncoming := min(next.DoneBytes, next.TotalBytes)
		if next.Step == "verify" || clampedIncoming < prevDone {
			next.TotalBytes = prevTotal
			next.DoneBytes = max(prevDone, min(next.DoneBytes, prevTotal))
		}
	default:
		// Total expanded mid-job: keep bytes non-decreasing without exceeding
		// the new total.
		if next.DoneBytes < prevDone {
			next.DoneBytes = prevDone
		}
	}

	if next.TotalBytes > 0 && next.DoneBytes > next.TotalBytes {
		next.DoneBytes = next.TotalBytes
	}

	// Keep final verification sticky if an older kit restarts byte counts to
	// hash the completed payload while reporting step="download" with no active
	// transfer speed. Intermediate multi-file verifications (prevDone <
	// prevTotal) and active retry downloads (BytesPerSecond > 0, e.g. after a
	// checksum mismatch) transition cleanly back to "download".
	if prev.Step == "verify" &&
		(prevTotal == 0 || prevDone >= prevTotal) &&
		next.Step == "download" &&
		next.BytesPerSecond == 0 &&
		(incomingTotal == 0 || incomingTotal == prevTotal) &&
		incomingDone < prevDone {
		next.Step = "verify"
	}

	if next.Step == "verify" {
		next.BytesPerSecond = 0
		next.HasSpeed = false
		if prev.Source != "" && (next.Source == "" || next.Source == "huggingface") {
			next.Source = prev.Source
		}
		next.Connections = cloneUint64Ptr(next.Connections)
	} else {
		if next.BytesPerSecond == 0 {
			if prev.BytesPerSecond > 0 && !opts.AllowZeroSpeed {
				next.BytesPerSecond = prev.BytesPerSecond
				next.HasSpeed = true
			} else if opts.AllowZeroSpeed {
				next.HasSpeed = next.HasSpeed || prev.HasSpeed
			} else {
				next.HasSpeed = false
			}
		}
		if next.Source == "" && prev.Source != "" {
			next.Source = prev.Source
		}
		if next.Connections == nil && prev.Connections != nil {
			next.Connections = cloneUint64Ptr(prev.Connections)
		} else {
			next.Connections = cloneUint64Ptr(next.Connections)
		}
	}

	return next
}

func cloneSpeechDownloadProgress(progress *wire.LocalSpeechDownloadProgress) *wire.LocalSpeechDownloadProgress {
	if progress == nil {
		return nil
	}
	copied := *progress
	copied.Connections = cloneUint64Ptr(progress.Connections)
	return &copied
}

func speechProgressToFields(progress *wire.LocalSpeechDownloadProgress) *downloadProgressFields {
	if progress == nil {
		return nil
	}
	return &downloadProgressFields{
		Step:           progress.Step,
		DoneBytes:      progress.DoneBytes,
		TotalBytes:     progress.TotalBytes,
		BytesPerSecond: progress.BytesPerSecond,
		HasSpeed:       progress.BytesPerSecond > 0,
		Source:         progress.Source,
		Connections:    progress.Connections,
	}
}

func mergeSpeechDownloadProgress(prev, next *wire.LocalSpeechDownloadProgress) *wire.LocalSpeechDownloadProgress {
	return mergeSpeechDownloadProgressWithTracker(nil, "", prev, next, time.Time{})
}

func mergeSpeechDownloadProgressWithTracker(
	tracker *downloadProgressTracker,
	modelID string,
	prev, next *wire.LocalSpeechDownloadProgress,
	now time.Time,
) *wire.LocalSpeechDownloadProgress {
	if next == nil {
		return cloneSpeechDownloadProgress(prev)
	}
	prevFields := speechProgressToFields(prev)
	nextFields := *speechProgressToFields(next)
	allowZero := tracker.allowZeroSpeed(modelID, prevFields, nextFields, now)
	merged := mergeDownloadProgressFieldsWithOptions(prevFields, nextFields, downloadMergeOptions{
		AllowZeroSpeed: allowZero,
	})
	return &wire.LocalSpeechDownloadProgress{
		Step:           merged.Step,
		DoneBytes:      merged.DoneBytes,
		TotalBytes:     merged.TotalBytes,
		BytesPerSecond: merged.BytesPerSecond,
		Source:         merged.Source,
		Connections:    merged.Connections,
	}
}

func speechDownloadProgressEqual(a, b *wire.LocalSpeechDownloadProgress) bool {
	if a == nil || b == nil {
		return a == b
	}
	return a.Step == b.Step &&
		a.DoneBytes == b.DoneBytes &&
		a.TotalBytes == b.TotalBytes &&
		a.BytesPerSecond == b.BytesPerSecond &&
		a.Source == b.Source &&
		equalUint64Ptr(a.Connections, b.Connections)
}

func modelProgressToFields(progress *wire.LocalModelDownloadProgress) *downloadProgressFields {
	if progress == nil {
		return nil
	}
	var rate uint64
	hasSpeed := progress.BytesPerSecond != nil
	if hasSpeed {
		rate = *progress.BytesPerSecond
	}
	return &downloadProgressFields{
		Step:           progress.Step,
		DoneBytes:      progress.DoneBytes,
		TotalBytes:     progress.TotalBytes,
		BytesPerSecond: rate,
		HasSpeed:       hasSpeed,
		Source:         progress.Source,
	}
}

func mergeModelDownloadProgress(prev, next *wire.LocalModelDownloadProgress) *wire.LocalModelDownloadProgress {
	return mergeModelDownloadProgressWithTracker(nil, "", prev, next, time.Time{})
}

func mergeModelDownloadProgressWithTracker(
	tracker *downloadProgressTracker,
	modelID string,
	prev, next *wire.LocalModelDownloadProgress,
	now time.Time,
) *wire.LocalModelDownloadProgress {
	if next == nil {
		return cloneDownloadProgress(prev)
	}
	prevFields := modelProgressToFields(prev)
	nextFields := *modelProgressToFields(next)
	allowZero := tracker.allowZeroSpeed(modelID, prevFields, nextFields, now)
	merged := mergeDownloadProgressFieldsWithOptions(prevFields, nextFields, downloadMergeOptions{
		AllowZeroSpeed: allowZero,
	})
	var ratePtr *uint64
	if merged.Step == "download" && merged.HasSpeed {
		rate := merged.BytesPerSecond
		ratePtr = &rate
	}
	shardIndex := cloneUint64Ptr(next.ShardIndex)
	if shardIndex == nil && prev != nil {
		shardIndex = cloneUint64Ptr(prev.ShardIndex)
	}
	shardCount := cloneUint64Ptr(next.ShardCount)
	if shardCount == nil && prev != nil {
		shardCount = cloneUint64Ptr(prev.ShardCount)
	}
	engineTotal := cloneUint64Ptr(next.EngineTotalBytes)
	engineDone := cloneUint64Ptr(next.EngineDoneBytes)
	if engineTotal != nil && prev != nil && prev.EngineDoneBytes != nil {
		if engineDone == nil || *engineDone < *prev.EngineDoneBytes {
			engineDone = cloneUint64Ptr(prev.EngineDoneBytes)
		}
	}
	result := &wire.LocalModelDownloadProgress{
		Step:             merged.Step,
		DoneBytes:        merged.DoneBytes,
		TotalBytes:       merged.TotalBytes,
		BytesPerSecond:   ratePtr,
		Source:           merged.Source,
		ShardIndex:       shardIndex,
		ShardCount:       shardCount,
		EngineTotalBytes: engineTotal,
		EngineDoneBytes:  engineDone,
	}
	normalizeEngineBytes(result)
	return result
}

func modelDownloadProgressEqual(a, b *wire.LocalModelDownloadProgress) bool {
	if a == nil || b == nil {
		return a == b
	}
	return a.Step == b.Step &&
		a.DoneBytes == b.DoneBytes &&
		a.TotalBytes == b.TotalBytes &&
		equalUint64Ptr(a.BytesPerSecond, b.BytesPerSecond) &&
		a.Source == b.Source &&
		equalUint64Ptr(a.ShardIndex, b.ShardIndex) &&
		equalUint64Ptr(a.ShardCount, b.ShardCount) &&
		equalUint64Ptr(a.EngineTotalBytes, b.EngineTotalBytes) &&
		equalUint64Ptr(a.EngineDoneBytes, b.EngineDoneBytes)
}

// shouldPublishDownloadImmediately returns true when entering downloading for
// the first time or entering final verification (all bytes accounted for),
// while keeping mid-download file-level download/verify flips throttled.
func shouldPublishDownloadImmediately(prevState, prevStep, nextStep string, doneBytes, totalBytes uint64) bool {
	if prevState != "downloading" {
		return true
	}
	if prevStep != "verify" && nextStep == "verify" {
		return totalBytes == 0 || doneBytes >= totalBytes
	}
	return false
}

// preserveSupervisedSpeechDownloadsLocked merges live in-memory download
// progress for actively supervised speech jobs onto an incoming status
// refresh so a slower CLI status read cannot roll back JSONL stream progress.
func preserveSupervisedSpeechDownloadsLocked(
	prev *wire.LocalSpeechSnapshot,
	next *wire.LocalSpeechSnapshot,
	jobs map[string]int,
	tracker *downloadProgressTracker,
	now time.Time,
) {
	if prev == nil || !prev.Available || next == nil || !next.Available || len(jobs) == 0 {
		return
	}
	live := make(map[string]*wire.LocalSpeechDownloadProgress)
	for i := range prev.Models {
		model := &prev.Models[i]
		if jobs[model.ID] > 0 && model.State == "downloading" && model.Download != nil {
			live[model.ID] = model.Download
		}
	}
	if len(live) == 0 {
		return
	}
	for i := range next.Models {
		model := &next.Models[i]
		prevDL, ok := live[model.ID]
		if !ok {
			continue
		}
		switch model.State {
		case "downloading":
			model.Download = mergeSpeechDownloadProgressWithTracker(tracker, model.ID, prevDL, model.Download, now)
			model.Error = nil
		case "absent":
			model.State = "downloading"
			model.Download = cloneSpeechDownloadProgress(prevDL)
			model.Error = nil
		}
	}
}

// preserveSupervisedTtsDownloadsLocked mirrors
// preserveSupervisedSpeechDownloadsLocked for local TTS snapshots.
func preserveSupervisedTtsDownloadsLocked(
	prev *wire.LocalTtsSnapshot,
	next *wire.LocalTtsSnapshot,
	jobs map[string]int,
	tracker *downloadProgressTracker,
	now time.Time,
) {
	if prev == nil || !prev.Available || next == nil || !next.Available || len(jobs) == 0 {
		return
	}
	live := make(map[string]*wire.LocalSpeechDownloadProgress)
	for i := range prev.Models {
		model := &prev.Models[i]
		if jobs[model.ID] > 0 && model.State == "downloading" && model.Download != nil {
			live[model.ID] = model.Download
		}
	}
	if len(live) == 0 {
		return
	}
	for i := range next.Models {
		model := &next.Models[i]
		prevDL, ok := live[model.ID]
		if !ok {
			continue
		}
		switch model.State {
		case "downloading":
			model.Download = mergeSpeechDownloadProgressWithTracker(tracker, model.ID, prevDL, model.Download, now)
			model.Error = nil
		case "absent":
			model.State = "downloading"
			model.Download = cloneSpeechDownloadProgress(prevDL)
			model.Error = nil
		}
	}
}
