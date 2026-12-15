package localmodels

import (
	"bytes"
	"encoding/json"
	"log/slog"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	wire "github.com/simplexai-labs/linger/contracts-go/runnergateway"
)

func TestMergeSpeechDownloadProgressLegacyMultiFileSequence(t *testing.T) {
	const total uint64 = 941 * 1024 * 1024
	const mb uint64 = 1024 * 1024

	steps := []struct {
		name          string
		in            *wire.LocalSpeechDownloadProgress
		wantStep      string
		wantDone      uint64
		wantTotal     uint64
		wantSpeed     uint64
		wantSource    string
		wantImmediate bool
	}{
		{
			name:          "initial file download from modelscope",
			in:            &wire.LocalSpeechDownloadProgress{Step: "download", DoneBytes: 42 * mb, TotalBytes: total, BytesPerSecond: 15 * mb, Source: "modelscope"},
			wantStep:      "download",
			wantDone:      42 * mb,
			wantTotal:     total,
			wantSpeed:     15 * mb,
			wantSource:    "modelscope",
			wantImmediate: true,
		},
		{
			name:          "mid-download verify drops to 8 MiB and flashes default huggingface",
			in:            &wire.LocalSpeechDownloadProgress{Step: "verify", DoneBytes: 8 * mb, TotalBytes: total, BytesPerSecond: 0, Source: "huggingface"},
			wantStep:      "verify",
			wantDone:      42 * mb,
			wantTotal:     total,
			wantSpeed:     0,
			wantSource:    "modelscope",
			wantImmediate: false,
		},
		{
			name:          "next file starts at lower byte count before catching up",
			in:            &wire.LocalSpeechDownloadProgress{Step: "download", DoneBytes: 16 * mb, TotalBytes: total, BytesPerSecond: 12 * mb, Source: "modelscope"},
			wantStep:      "download",
			wantDone:      42 * mb,
			wantTotal:     total,
			wantSpeed:     12 * mb,
			wantSource:    "modelscope",
			wantImmediate: false,
		},
		{
			name:          "zero-speed tick keeps last measured download speed",
			in:            &wire.LocalSpeechDownloadProgress{Step: "download", DoneBytes: 180 * mb, TotalBytes: total, BytesPerSecond: 0, Source: "modelscope"},
			wantStep:      "download",
			wantDone:      180 * mb,
			wantTotal:     total,
			wantSpeed:     12 * mb,
			wantSource:    "modelscope",
			wantImmediate: false,
		},
		{
			name:          "second mid-download verify holds high-water bytes and source",
			in:            &wire.LocalSpeechDownloadProgress{Step: "verify", DoneBytes: 16 * mb, TotalBytes: total, BytesPerSecond: 0, Source: "huggingface"},
			wantStep:      "verify",
			wantDone:      180 * mb,
			wantTotal:     total,
			wantSpeed:     0,
			wantSource:    "modelscope",
			wantImmediate: false,
		},
		{
			name:          "download advances to 900 MB",
			in:            &wire.LocalSpeechDownloadProgress{Step: "download", DoneBytes: 900 * mb, TotalBytes: total, BytesPerSecond: 18 * mb, Source: "modelscope"},
			wantStep:      "download",
			wantDone:      900 * mb,
			wantTotal:     total,
			wantSpeed:     18 * mb,
			wantSource:    "modelscope",
			wantImmediate: false,
		},
		{
			name:          "final verify publishes immediately at 100 percent and keeps source",
			in:            &wire.LocalSpeechDownloadProgress{Step: "verify", DoneBytes: total, TotalBytes: total, BytesPerSecond: 0, Source: "huggingface"},
			wantStep:      "verify",
			wantDone:      total,
			wantTotal:     total,
			wantSpeed:     0,
			wantSource:    "modelscope",
			wantImmediate: true,
		},
	}

	var prev *wire.LocalSpeechDownloadProgress
	prevState := "absent"
	prevStep := ""
	for _, tc := range steps {
		got := mergeSpeechDownloadProgress(prev, tc.in)
		gotImmediate := shouldPublishDownloadImmediately(prevState, prevStep, got.Step, got.DoneBytes, got.TotalBytes)
		if got.Step != tc.wantStep ||
			got.DoneBytes != tc.wantDone ||
			got.TotalBytes != tc.wantTotal ||
			got.BytesPerSecond != tc.wantSpeed ||
			got.Source != tc.wantSource ||
			gotImmediate != tc.wantImmediate {
			t.Fatalf("%s: got (%+v, immediate=%v), want (step=%q done=%d total=%d speed=%d source=%q immediate=%v)",
				tc.name, got, gotImmediate, tc.wantStep, tc.wantDone, tc.wantTotal, tc.wantSpeed, tc.wantSource, tc.wantImmediate)
		}
		prev = got
		prevState = "downloading"
		prevStep = got.Step
	}
}

func TestMergeSpeechDownloadProgressCumulativeMultiFileSequence(t *testing.T) {
	const total uint64 = 941 * 1024 * 1024
	const mb uint64 = 1024 * 1024

	p1 := mergeSpeechDownloadProgress(nil, &wire.LocalSpeechDownloadProgress{
		Step: "download", DoneBytes: 42 * mb, TotalBytes: total, BytesPerSecond: 15 * mb, Source: "modelscope",
	})
	if !shouldPublishDownloadImmediately("absent", "", p1.Step, p1.DoneBytes, p1.TotalBytes) {
		t.Fatal("initial download should publish immediately")
	}

	p2 := mergeSpeechDownloadProgress(p1, &wire.LocalSpeechDownloadProgress{
		Step: "verify", DoneBytes: 42 * mb, TotalBytes: total, BytesPerSecond: 0, Source: "modelscope",
	})
	if p2.Step != "verify" || p2.DoneBytes != 42*mb || p2.BytesPerSecond != 0 || p2.Source != "modelscope" {
		t.Fatalf("intermediate verify = %+v", p2)
	}
	if shouldPublishDownloadImmediately("downloading", p1.Step, p2.Step, p2.DoneBytes, p2.TotalBytes) {
		t.Fatal("intermediate verify must stay throttled")
	}

	p3 := mergeSpeechDownloadProgress(p2, &wire.LocalSpeechDownloadProgress{
		Step: "download", DoneBytes: 216 * mb, TotalBytes: total, BytesPerSecond: 20 * mb, Source: "modelscope",
	})
	if p3.Step != "download" || p3.DoneBytes != 216*mb || p3.BytesPerSecond != 20*mb || p3.Source != "modelscope" {
		t.Fatalf("second file download = %+v", p3)
	}
	if shouldPublishDownloadImmediately("downloading", p2.Step, p3.Step, p3.DoneBytes, p3.TotalBytes) {
		t.Fatal("verify-to-download transition must stay throttled")
	}

	p4 := mergeSpeechDownloadProgress(p3, &wire.LocalSpeechDownloadProgress{
		Step: "verify", DoneBytes: total, TotalBytes: total, BytesPerSecond: 0, Source: "modelscope",
	})
	if p4.Step != "verify" || p4.DoneBytes != total || p4.BytesPerSecond != 0 || p4.Source != "modelscope" {
		t.Fatalf("final verify = %+v", p4)
	}
	if !shouldPublishDownloadImmediately("downloading", p3.Step, p4.Step, p4.DoneBytes, p4.TotalBytes) {
		t.Fatal("final verify at 100 percent should publish immediately")
	}
}

func TestMergeSpeechDownloadProgressSingleFileFinalVerifyStaysSticky(t *testing.T) {
	const total uint64 = 237_431_441
	p1 := mergeSpeechDownloadProgress(nil, &wire.LocalSpeechDownloadProgress{
		Step: "verify", DoneBytes: total, TotalBytes: total, BytesPerSecond: 0, Source: "modelscope",
	})
	p2 := mergeSpeechDownloadProgress(p1, &wire.LocalSpeechDownloadProgress{
		Step: "download", DoneBytes: 8_388_608, TotalBytes: total, BytesPerSecond: 0, Source: "huggingface",
	})
	if p2.Step != "verify" || p2.DoneBytes != total || p2.TotalBytes != total || p2.Source != "modelscope" || p2.BytesPerSecond != 0 {
		t.Fatalf("post-final-verify hash restart = %+v, want sticky verify at %d bytes from modelscope", p2, total)
	}

	// Starting a brand-new download lifecycle passes prev=nil and resets cleanly.
	fresh := mergeSpeechDownloadProgress(nil, &wire.LocalSpeechDownloadProgress{
		Step: "download", DoneBytes: 1024, TotalBytes: total, BytesPerSecond: 512, Source: "modelscope",
	})
	if fresh.Step != "download" || fresh.DoneBytes != 1024 || fresh.BytesPerSecond != 512 {
		t.Fatalf("fresh download after reset = %+v", fresh)
	}
}

func TestMergeModelDownloadProgressTotalChangesAndBounds(t *testing.T) {
	rate := uint64(5_000_000)
	p1 := mergeModelDownloadProgress(nil, &wire.LocalModelDownloadProgress{
		Step: "download", DoneBytes: 400, TotalBytes: 1000, BytesPerSecond: &rate, Source: "modelscope",
	})

	// Missing total retains previous total and clamps done monotonically.
	zeroRate := uint64(0)
	p2 := mergeModelDownloadProgress(p1, &wire.LocalModelDownloadProgress{
		Step: "download", DoneBytes: 100, TotalBytes: 0, BytesPerSecond: &zeroRate,
	})
	if p2.TotalBytes != 1000 || p2.DoneBytes != 400 || p2.Source != "modelscope" || p2.BytesPerSecond == nil || *p2.BytesPerSecond != rate {
		t.Fatalf("missing-total merge = %+v", p2)
	}

	// Single-file smaller total during verify keeps job total and high-water bytes.
	p3 := mergeModelDownloadProgress(p2, &wire.LocalModelDownloadProgress{
		Step: "verify", DoneBytes: 50, TotalBytes: 200, Source: "huggingface",
	})
	if p3.Step != "verify" || p3.TotalBytes != 1000 || p3.DoneBytes != 400 || p3.Source != "modelscope" || p3.BytesPerSecond != nil {
		t.Fatalf("smaller-total verify merge = %+v", p3)
	}

	// Single-file smaller total during download with higher ratio (15/20 = 75% > 40%)
	// but fewer done bytes (15 < 400) must still keep the job total and high-water bytes.
	p3b := mergeModelDownloadProgress(p3, &wire.LocalModelDownloadProgress{
		Step: "download", DoneBytes: 15, TotalBytes: 20, BytesPerSecond: &rate, Source: "modelscope",
	})
	if p3b.Step != "download" || p3b.TotalBytes != 1000 || p3b.DoneBytes != 400 || p3b.Source != "modelscope" {
		t.Fatalf("smaller-total single-file download merge = %+v, want 400/1000", p3b)
	}

	// Done exceeding total is clamped to total.
	p4 := mergeModelDownloadProgress(p3b, &wire.LocalModelDownloadProgress{
		Step: "download", DoneBytes: 1500, TotalBytes: 1000, BytesPerSecond: &rate, Source: "modelscope",
	})
	if p4.DoneBytes != 1000 || p4.TotalBytes != 1000 {
		t.Fatalf("overflow clamp = %+v", p4)
	}
}

func TestDownloadProgressTrackerSurfacesStallAfterGraceWindow(t *testing.T) {
	const modelID = "qwen3.5-35b:IQ3_XXS"
	tracker := newDownloadProgressTracker(7 * time.Second)
	t0 := time.Date(2026, 12, 12, 2, 0, 0, 0, time.UTC)

	activeRate := uint64(45_000_000)
	zeroRate := uint64(0)
	resumedRate := uint64(22_000_000)

	// Active download starts at 27.0 GB / 27.7 GB at 45 MB/s.
	p1 := mergeModelDownloadProgressWithTracker(tracker, modelID, nil, &wire.LocalModelDownloadProgress{
		Step: "download", DoneBytes: 27_000, TotalBytes: 27_700, BytesPerSecond: &activeRate, Source: "modelscope",
	}, t0)
	if p1.BytesPerSecond == nil || *p1.BytesPerSecond != activeRate {
		t.Fatalf("initial speed = %v, want %d", p1.BytesPerSecond, activeRate)
	}

	// Within the 7s grace window (3s later), a 0 B/s tick with unchanged bytes stays smoothed.
	p2 := mergeModelDownloadProgressWithTracker(tracker, modelID, p1, &wire.LocalModelDownloadProgress{
		Step: "download", DoneBytes: 27_000, TotalBytes: 27_700, BytesPerSecond: &zeroRate, Source: "modelscope",
	}, t0.Add(3*time.Second))
	if p2.BytesPerSecond == nil || *p2.BytesPerSecond != activeRate {
		t.Fatalf("within grace window speed = %v, want %d", p2.BytesPerSecond, activeRate)
	}
	if !modelDownloadProgressEqual(p1, p2) {
		t.Fatalf("within grace window expected equal progress to avoid jitter publish")
	}

	// Once grace elapses (7s with unchanged bytes), 0 B/s propagates and breaks equality so the stall publishes.
	p3 := mergeModelDownloadProgressWithTracker(tracker, modelID, p2, &wire.LocalModelDownloadProgress{
		Step: "download", DoneBytes: 27_000, TotalBytes: 27_700, BytesPerSecond: &zeroRate, Source: "modelscope",
	}, t0.Add(7*time.Second))
	if p3.BytesPerSecond == nil || *p3.BytesPerSecond != 0 {
		t.Fatalf("stalled speed = %v, want 0", p3.BytesPerSecond)
	}
	if modelDownloadProgressEqual(p2, p3) {
		t.Fatalf("stall transition must not compare equal to prior non-zero speed snapshot")
	}

	// Subsequent stall ticks remain equal so duplicate stall frames are suppressed.
	p4 := mergeModelDownloadProgressWithTracker(tracker, modelID, p3, &wire.LocalModelDownloadProgress{
		Step: "download", DoneBytes: 27_000, TotalBytes: 27_700, BytesPerSecond: &zeroRate, Source: "modelscope",
	}, t0.Add(15*time.Second))
	if !modelDownloadProgressEqual(p3, p4) {
		t.Fatalf("repeated stall tick should stay equal: prev=%+v next=%+v", p3, p4)
	}

	// Recovery with positive speed publishes again and resets the grace window.
	p5 := mergeModelDownloadProgressWithTracker(tracker, modelID, p4, &wire.LocalModelDownloadProgress{
		Step: "download", DoneBytes: 27_200, TotalBytes: 27_700, BytesPerSecond: &resumedRate, Source: "modelscope",
	}, t0.Add(18*time.Second))
	if p5.BytesPerSecond == nil || *p5.BytesPerSecond != resumedRate || p5.DoneBytes != 27_200 {
		t.Fatalf("recovered progress = %+v", p5)
	}
	if modelDownloadProgressEqual(p4, p5) {
		t.Fatalf("recovery from stall must break equality")
	}

	// Speech download tracker mirrors the same grace-window behavior.
	s1 := mergeSpeechDownloadProgressWithTracker(tracker, "speech-1", nil, &wire.LocalSpeechDownloadProgress{
		Step: "download", DoneBytes: 100, TotalBytes: 1000, BytesPerSecond: 1000, Source: "modelscope",
	}, t0)
	s2 := mergeSpeechDownloadProgressWithTracker(tracker, "speech-1", s1, &wire.LocalSpeechDownloadProgress{
		Step: "download", DoneBytes: 100, TotalBytes: 1000, BytesPerSecond: 0, Source: "modelscope",
	}, t0.Add(8*time.Second))
	if s2.BytesPerSecond != 0 || speechDownloadProgressEqual(s1, s2) {
		t.Fatalf("speech stall = %+v, want 0 B/s breaking equality", s2)
	}
}

func TestApplyProgressWithTrackerHandlesFuturePhasesAndStalls(t *testing.T) {
	const modelID = "qwen3.5-35b:IQ3_XXS"
	tracker := newDownloadProgressTracker(6 * time.Second)
	t0 := time.Date(2026, 12, 12, 2, 0, 0, 0, time.UTC)
	snapshot := wire.LocalModelsSnapshot{
		Available: true,
		Models: []wire.LocalModel{
			{ID: modelID, State: "absent"},
		},
	}

	// Unknown phase with no byte counters on a non-downloading model is ignored.
	if applyProgressWithTracker(&snapshot, libraryEvent{
		Event: "progress", Model: json.RawMessage(`"` + modelID + `"`), Phase: "future_noop",
	}, tracker, t0) {
		t.Fatal("expected unknown phase with zero counters on absent model to be ignored")
	}

	// Unknown future phase carrying byte counters preserves download telemetry using valid wire step "download".
	if !applyProgressWithTracker(&snapshot, libraryEvent{
		Event: "progress", Model: json.RawMessage(`"` + modelID + `"`), Phase: "reconnecting",
		Done: 500, Total: 1000, BytesPerSecond: 50, Source: "modelscope",
	}, tracker, t0) {
		t.Fatal("expected future phase with byte counters to update downloading state")
	}
	dl := snapshot.Models[0].Download
	if snapshot.Models[0].State != "downloading" || dl == nil || dl.Step != "download" || dl.DoneBytes != 500 || dl.BytesPerSecond == nil || *dl.BytesPerSecond != 50 {
		t.Fatalf("unexpected future-phase download state: %+v", snapshot.Models[0])
	}

	// Sustained 0 B/s tick past grace window publishes a stall snapshot.
	if !applyProgressWithTracker(&snapshot, libraryEvent{
		Event: "progress", Model: json.RawMessage(`"` + modelID + `"`), Phase: "download",
		Done: 500, Total: 1000, BytesPerSecond: 0, Source: "modelscope",
	}, tracker, t0.Add(7*time.Second)) {
		t.Fatal("expected stall past grace window to mark snapshot changed")
	}
	if snapshot.Models[0].Download.BytesPerSecond == nil || *snapshot.Models[0].Download.BytesPerSecond != 0 {
		t.Fatalf("expected 0 B/s after stall grace, got %+v", snapshot.Models[0].Download)
	}
}

func TestLibraryTailCapturesRedactedRateLimitedStderr(t *testing.T) {
	var buf bytes.Buffer
	prevLogger := slog.Default()
	slog.SetDefault(slog.New(slog.NewJSONHandler(&buf, nil)))
	defer slog.SetDefault(prevLogger)

	now := time.Date(2026, 12, 12, 2, 0, 0, 0, time.UTC)
	lib := New(Options{
		JobDirectory: t.TempDir(),
		Now:          func() time.Time { return now },
	})
	defer lib.Close()

	jobFile := filepath.Join(t.TempDir(), "job.jsonl")
	lines := []string{
		`Traceback (most recent call last): Authorization: Bearer sk-secret-token-value-123456`,
		`urllib3.exceptions.ReadTimeoutError: read timed out`,
		`line 3 warning`,
		`line 4 warning`,
		`line 5 warning`,
		`line 6 suppressed`,
		`line 7 suppressed`,
		`{"schema":"localmodels.library-event/v1","event":"progress","model":"m","phase":"download","done":10,"total":100,"bytes_per_second":10}`,
	}
	if err := os.WriteFile(jobFile, []byte(strings.Join(lines, "\n")+"\n"), 0o600); err != nil {
		t.Fatal(err)
	}

	exited := make(chan int, 1)
	exited <- 1
	events := make(chan libraryEvent, 4)
	res := lib.tail(Action{Name: ActionDownload, Model: "m"}, jobFile, exited, events)

	if res.exitCode != 1 {
		t.Fatalf("exitCode = %d, want 1", res.exitCode)
	}
	if len(res.stderrTail) != 7 {
		t.Fatalf("stderrTail len = %d, want 7 (%v)", len(res.stderrTail), res.stderrTail)
	}
	if res.suppressed != 2 {
		t.Fatalf("suppressed = %d, want 2", res.suppressed)
	}
	logged := buf.String()
	if !strings.Contains(logged, "local_models.job_stderr") {
		t.Fatalf("expected local_models.job_stderr log, got: %s", logged)
	}
	if strings.Contains(logged, "sk-secret-token-value-123456") || strings.Contains(strings.Join(res.stderrTail, "\n"), "sk-secret-token-value-123456") {
		t.Fatalf("secret leaked into stderr capture: logs=%s tail=%v", logged, res.stderrTail)
	}
	if len(events) != 1 {
		t.Fatalf("parsed events = %d, want 1", len(events))
	}
}

func TestDownloadProgressTrackerMasksInitialAndPostVerifyZeroSpeedDuringGrace(t *testing.T) {
	const modelID = "qwen3.5-35b:IQ3_XXS"
	tracker := newDownloadProgressTracker(7 * time.Second)
	t0 := time.Date(2026, 12, 12, 3, 0, 0, 0, time.UTC)
	zeroRate := uint64(0)
	activeRate := uint64(30_000_000)

	// (a) Partial-download resume (prev == nil, done > 0, bytes_per_second: 0)
	// must omit BytesPerSecond during the 7s grace window and only emit &0 after 7s.
	p1 := mergeModelDownloadProgressWithTracker(tracker, modelID, nil, &wire.LocalModelDownloadProgress{
		Step: "download", DoneBytes: 12_000, TotalBytes: 27_700, BytesPerSecond: &zeroRate, Source: "modelscope",
	}, t0)
	if p1.BytesPerSecond != nil {
		t.Fatalf("initial partial-resume speed = %d, want nil during grace window", *p1.BytesPerSecond)
	}

	p2 := mergeModelDownloadProgressWithTracker(tracker, modelID, p1, &wire.LocalModelDownloadProgress{
		Step: "download", DoneBytes: 12_000, TotalBytes: 27_700, BytesPerSecond: &zeroRate, Source: "modelscope",
	}, t0.Add(3*time.Second))
	if p2.BytesPerSecond != nil {
		t.Fatalf("within-grace partial-resume speed = %d, want nil", *p2.BytesPerSecond)
	}
	if !modelDownloadProgressEqual(p1, p2) {
		t.Fatalf("within-grace nil speed ticks should compare equal")
	}

	p3 := mergeModelDownloadProgressWithTracker(tracker, modelID, p2, &wire.LocalModelDownloadProgress{
		Step: "download", DoneBytes: 12_000, TotalBytes: 27_700, BytesPerSecond: &zeroRate, Source: "modelscope",
	}, t0.Add(7*time.Second))
	if p3.BytesPerSecond == nil || *p3.BytesPerSecond != 0 {
		t.Fatalf("post-grace partial-resume speed = %v, want 0", p3.BytesPerSecond)
	}
	if modelDownloadProgressEqual(p2, p3) {
		t.Fatalf("transition from nil to &0 after grace must break equality")
	}

	// (b) Post-verify transition (even after a 10s verification phase) must reset
	// the 7s grace window and omit BytesPerSecond until 7s elapse without progress.
	p4 := mergeModelDownloadProgressWithTracker(tracker, modelID, p3, &wire.LocalModelDownloadProgress{
		Step: "download", DoneBytes: 15_000, TotalBytes: 27_700, BytesPerSecond: &activeRate, Source: "modelscope",
	}, t0.Add(10*time.Second))
	pVerify := mergeModelDownloadProgressWithTracker(tracker, modelID, p4, &wire.LocalModelDownloadProgress{
		Step: "verify", DoneBytes: 15_000, TotalBytes: 27_700, BytesPerSecond: &zeroRate, Source: "modelscope",
	}, t0.Add(11*time.Second))
	if pVerify.Step != "verify" || pVerify.BytesPerSecond != nil {
		t.Fatalf("verify progress = %+v, want verify with nil speed", pVerify)
	}

	// Verify lasts 10s, then next shard starts downloading with 0 B/s.
	tPostVerify := t0.Add(21 * time.Second)
	pResume := mergeModelDownloadProgressWithTracker(tracker, modelID, pVerify, &wire.LocalModelDownloadProgress{
		Step: "download", DoneBytes: 15_000, TotalBytes: 27_700, BytesPerSecond: &zeroRate, Source: "modelscope",
	}, tPostVerify)
	if pResume.Step != "download" || pResume.BytesPerSecond != nil {
		t.Fatalf("post-verify initial 0 B/s = %+v, want download with nil speed during grace", pResume)
	}

	pResumeMid := mergeModelDownloadProgressWithTracker(tracker, modelID, pResume, &wire.LocalModelDownloadProgress{
		Step: "download", DoneBytes: 15_000, TotalBytes: 27_700, BytesPerSecond: &zeroRate, Source: "modelscope",
	}, tPostVerify.Add(4*time.Second))
	if pResumeMid.BytesPerSecond != nil {
		t.Fatalf("post-verify within-grace speed = %d, want nil", *pResumeMid.BytesPerSecond)
	}

	pResumeStalled := mergeModelDownloadProgressWithTracker(tracker, modelID, pResumeMid, &wire.LocalModelDownloadProgress{
		Step: "download", DoneBytes: 15_000, TotalBytes: 27_700, BytesPerSecond: &zeroRate, Source: "modelscope",
	}, tPostVerify.Add(7*time.Second))
	if pResumeStalled.BytesPerSecond == nil || *pResumeStalled.BytesPerSecond != 0 {
		t.Fatalf("post-verify stalled speed = %v, want 0", pResumeStalled.BytesPerSecond)
	}
	if modelDownloadProgressEqual(pResumeMid, pResumeStalled) {
		t.Fatalf("post-verify stall transition from nil to &0 must break equality")
	}
}

func TestDownloadProgressTrackerResetsGraceOnLowerByteOffsetAndPrune(t *testing.T) {
	const modelID = "qwen3-asr-0.6b"
	tracker := newDownloadProgressTracker(7 * time.Second)
	t0 := time.Date(2026, 12, 12, 3, 0, 0, 0, time.UTC)

	// First download reaches 200 MB at t0.
	_ = mergeSpeechDownloadProgressWithTracker(tracker, modelID, nil, &wire.LocalSpeechDownloadProgress{
		Step: "download", DoneBytes: 200_000_000, TotalBytes: 941_000_000, BytesPerSecond: 10_000_000, Source: "modelscope",
	}, t0)

	// Even before explicit prune, restarting at a lower byte offset (50 MB)
	// 30s later must reset the grace window instead of immediately stalling.
	restartedPrev := &wire.LocalSpeechDownloadProgress{
		Step: "download", DoneBytes: 50_000_000, TotalBytes: 941_000_000, BytesPerSecond: 12_000_000, Source: "modelscope",
	}
	restartedZero := mergeSpeechDownloadProgressWithTracker(tracker, modelID, restartedPrev, &wire.LocalSpeechDownloadProgress{
		Step: "download", DoneBytes: 50_000_000, TotalBytes: 941_000_000, BytesPerSecond: 0, Source: "modelscope",
	}, t0.Add(30*time.Second))
	if restartedZero.BytesPerSecond != 12_000_000 {
		t.Fatalf("lower-offset restart speed = %d, want 12000000 (fresh grace window)", restartedZero.BytesPerSecond)
	}
	afterGrace := mergeSpeechDownloadProgressWithTracker(tracker, modelID, restartedZero, &wire.LocalSpeechDownloadProgress{
		Step: "download", DoneBytes: 50_000_000, TotalBytes: 941_000_000, BytesPerSecond: 0, Source: "modelscope",
	}, t0.Add(37*time.Second))
	if afterGrace.BytesPerSecond != 0 {
		t.Fatalf("after fresh 7s grace speed = %d, want 0", afterGrace.BytesPerSecond)
	}

	// Pruning clears the tracker so restarting at the exact same byte offset (0 B or 50 MB)
	// after >= 7s also gets a fresh grace window.
	tracker.prune(map[string]struct{}{})
	equalOffsetPrev := &wire.LocalSpeechDownloadProgress{
		Step: "download", DoneBytes: 50_000_000, TotalBytes: 941_000_000, BytesPerSecond: 9_000_000, Source: "modelscope",
	}
	equalOffsetZero := mergeSpeechDownloadProgressWithTracker(tracker, modelID, equalOffsetPrev, &wire.LocalSpeechDownloadProgress{
		Step: "download", DoneBytes: 50_000_000, TotalBytes: 941_000_000, BytesPerSecond: 0, Source: "modelscope",
	}, t0.Add(60*time.Second))
	if equalOffsetZero.BytesPerSecond != 9_000_000 {
		t.Fatalf("post-prune equal-offset restart speed = %d, want 9000000", equalOffsetZero.BytesPerSecond)
	}
}

func TestLibraryTailRedactsSecretsBeforeClippingAndSuperviseClipsStderrTail(t *testing.T) {
	var buf bytes.Buffer
	prevLogger := slog.Default()
	slog.SetDefault(slog.New(slog.NewJSONHandler(&buf, nil)))
	defer slog.SetDefault(prevLogger)

	now := time.Date(2026, 12, 12, 3, 0, 0, 0, time.UTC)
	lib := New(Options{
		JobDirectory: t.TempDir(),
		Now:          func() time.Time { return now },
	})
	defer lib.Close()

	// Construct a long stderr line where a proxy credential URL and sk- API token
	// straddle rune 400 (maxJobStderrLineLen). Redacting before clipping must
	// ensure no unredacted secret prefix leaks into either logs or stderrTail.
	prefix := strings.Repeat("x", 385)
	secretLine := prefix + " https://proxyuser:SuperSecretPass9876@proxy.example.test:8080/path token=sk-SecretPrefixStraddlingBoundary1234567890"
	jobFile := filepath.Join(t.TempDir(), "secret-boundary.jsonl")
	if err := os.WriteFile(jobFile, []byte(secretLine+"\n"), 0o600); err != nil {
		t.Fatal(err)
	}

	exited := make(chan int, 1)
	exited <- 1
	events := make(chan libraryEvent, 1)
	res := lib.tail(Action{Name: ActionDownload, Model: "m"}, jobFile, exited, events)
	if len(res.stderrTail) != 1 {
		t.Fatalf("stderrTail len = %d, want 1", len(res.stderrTail))
	}
	combined := buf.String() + "\n" + res.stderrTail[0]
	for _, leaked := range []string{"SuperSecretPass", "proxyuser:Super", "sk-SecretPrefix"} {
		if strings.Contains(combined, leaked) {
			t.Fatalf("secret fragment %q leaked across clip boundary: %s", leaked, combined)
		}
	}

	// Verify clipTail and superviseJob retain the trailing exception lines when
	// stderr exceeds 1,000 runes.
	buf.Reset()
	longTail := make([]string, 0, 12)
	for i := 0; i < 11; i++ {
		longTail = append(longTail, "early traceback frame "+strings.Repeat("a", 120))
	}
	finalException := "RuntimeError: final fatal exception message at end of trace"
	longTail = append(longTail, finalException)
	if clipped := clipTail(strings.Join(longTail, "\n"), 1000); !strings.Contains(clipped, finalException) {
		t.Fatalf("clipTail dropped final exception: %q", clipped)
	}

	supEvents := make(chan libraryEvent)
	close(supEvents)
	supEnded := make(chan jobTailResult, 1)
	supEnded <- jobTailResult{exitCode: 1, stderrTail: longTail}
	answer := newPendingAnswer()
	lib.superviseJob(Action{Name: ActionDownload, Model: "m"}, supEvents, supEnded, answer, false)

	supLogs := buf.String()
	if !strings.Contains(supLogs, finalException) {
		t.Fatalf("superviseJob stderr_tail dropped final exception: %s", supLogs)
	}
}

func TestPostFinalVerifyRetryExitsVerifyWhileLegacyHashRestartStaysSticky(t *testing.T) {
	const modelID = "qwen3-8b:Q4_K_M"
	const total uint64 = 1_000_000_000
	t0 := time.Date(2026, 12, 12, 4, 0, 0, 0, time.UTC)
	tracker := newDownloadProgressTracker(7 * time.Second)

	// Reach final verification (done == total).
	finalVerify := mergeModelDownloadProgressWithTracker(tracker, modelID, &wire.LocalModelDownloadProgress{
		Step:           "download",
		DoneBytes:      total,
		TotalBytes:     total,
		BytesPerSecond: uint64Ptr(20_000_000),
		Source:         "modelscope",
	}, &wire.LocalModelDownloadProgress{
		Step:           "verify",
		DoneBytes:      total,
		TotalBytes:     total,
		BytesPerSecond: uint64Ptr(0),
		Source:         "modelscope",
	}, t0)
	if finalVerify.Step != "verify" || finalVerify.BytesPerSecond != nil {
		t.Fatalf("final verify = %+v, want step=verify nil speed", finalVerify)
	}

	// Legacy kits hashing the finished file while reporting step="download" and
	// bytes_per_second=0 (or omitted) must stay sticky in "verify".
	legacyRestart := mergeModelDownloadProgressWithTracker(tracker, modelID, finalVerify, &wire.LocalModelDownloadProgress{
		Step:           "download",
		DoneBytes:      100_000_000,
		TotalBytes:     total,
		BytesPerSecond: uint64Ptr(0),
		Source:         "modelscope",
	}, t0.Add(1*time.Second))
	if legacyRestart.Step != "verify" || legacyRestart.BytesPerSecond != nil {
		t.Fatalf("legacy zero-speed hash restart = %+v, want sticky step=verify nil speed", legacyRestart)
	}

	// Active checksum-mismatch retry download (bytes_per_second > 0) must exit
	// final verification cleanly and report live retry speed.
	retryActive := mergeModelDownloadProgressWithTracker(tracker, modelID, finalVerify, &wire.LocalModelDownloadProgress{
		Step:           "download",
		DoneBytes:      200_000_000,
		TotalBytes:     total,
		BytesPerSecond: uint64Ptr(15_000_000),
		Source:         "modelscope",
	}, t0.Add(2*time.Second))
	if retryActive.Step != "download" {
		t.Fatalf("active retry Step = %q, want download", retryActive.Step)
	}
	if retryActive.BytesPerSecond == nil || *retryActive.BytesPerSecond != 15_000_000 {
		t.Fatalf("active retry BytesPerSecond = %v, want 15000000", retryActive.BytesPerSecond)
	}

	// Transient 0 B/s inside the 7s grace window smooths the retry speed.
	duringGrace := mergeModelDownloadProgressWithTracker(tracker, modelID, retryActive, &wire.LocalModelDownloadProgress{
		Step:           "download",
		DoneBytes:      200_000_000,
		TotalBytes:     total,
		BytesPerSecond: uint64Ptr(0),
		Source:         "modelscope",
	}, t0.Add(5*time.Second))
	if duringGrace.Step != "download" || duringGrace.BytesPerSecond == nil || *duringGrace.BytesPerSecond != 15_000_000 {
		t.Fatalf("retry inside grace = %+v, want smoothed speed 15000000", duringGrace)
	}

	// Once 7s elapse without progress, the retry stall surfaces as 0 B/s.
	stalled := mergeModelDownloadProgressWithTracker(tracker, modelID, duringGrace, &wire.LocalModelDownloadProgress{
		Step:           "download",
		DoneBytes:      200_000_000,
		TotalBytes:     total,
		BytesPerSecond: uint64Ptr(0),
		Source:         "modelscope",
	}, t0.Add(9*time.Second))
	if stalled.Step != "download" || stalled.BytesPerSecond == nil || *stalled.BytesPerSecond != 0 {
		t.Fatalf("post-grace retry stall = %+v, want step=download speed=0", stalled)
	}
}
