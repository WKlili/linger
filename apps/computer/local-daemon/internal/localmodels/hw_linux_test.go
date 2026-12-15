//go:build linux

package localmodels

import (
	"context"
	"sync/atomic"
	"testing"
	"time"
)

func TestLinuxHardwareProbeCachesGPUWithoutFlickerOrOverlap(t *testing.T) {
	var nowUnixNano atomic.Int64
	nowUnixNano.Store(time.Date(2026, 12, 14, 12, 0, 0, 0, time.UTC).UnixNano())
	advance := func(d time.Duration) {
		nowUnixNano.Add(int64(d))
	}
	var calls atomic.Int32
	gate := make(chan struct{})
	secondStarted := make(chan struct{}, 1)

	util1 := 82.0
	util2 := 91.0
	gen4 := uint64(4)
	probe := &linuxHardwareProbe{
		nvidiaSmiPath:   "/usr/bin/nvidia-smi",
		nvidiaSmiLooked: true,
		nowFn:           func() time.Time { return time.Unix(0, nowUnixNano.Load()).UTC() },
		gpuQueryFn: func(ctx context.Context, _ string) (HardwareGpuSample, *HardwarePcieSample) {
			n := calls.Add(1)
			switch n {
			case 1:
				return HardwareGpuSample{
					Name:    "NVIDIA RTX PRO 6000",
					Count:   4,
					UtilPct: &util1,
				}, &HardwarePcieSample{Gen: &gen4}
			case 2:
				select {
				case secondStarted <- struct{}{}:
				default:
				}
				select {
				case <-gate:
				case <-ctx.Done():
					return HardwareGpuSample{}, nil
				}
				return HardwareGpuSample{
					Name:    "NVIDIA RTX PRO 6000",
					Count:   4,
					UtilPct: &util2,
				}, &HardwarePcieSample{Gen: &gen4}
			default:
				// Simulate a transient timeout/empty return on a later refresh.
				return HardwareGpuSample{}, nil
			}
		},
	}

	ctx := context.Background()

	// Tick 1: synchronous initial query returns GPU immediately.
	s1 := probe.Sample(ctx, true)
	if s1.GPU.Count != 4 || s1.GPU.UtilPct == nil || *s1.GPU.UtilPct != 82.0 {
		t.Fatalf("tick 1 expected 4 GPUs at 82%%, got %+v", s1.GPU)
	}
	if s1.PCIe == nil || s1.PCIe.Gen == nil || *s1.PCIe.Gen != 4 {
		t.Fatalf("tick 1 expected PCIe Gen4, got %+v", s1.PCIe)
	}

	// Tick 2 (1s later): starts async refresh #2 and immediately returns cached GPU.
	advance(1 * time.Second)
	s2 := probe.Sample(ctx, true)
	if s2.GPU.Count != 4 || s2.GPU.UtilPct == nil || *s2.GPU.UtilPct != 82.0 {
		t.Fatalf("tick 2 expected cached 4 GPUs at 82%%, got %+v", s2.GPU)
	}
	<-secondStarted

	// Tick 3 while refresh #2 is still in flight: must not overlap or flicker to 0.
	advance(1 * time.Second)
	s3 := probe.Sample(ctx, true)
	if s3.GPU.Count != 4 {
		t.Fatalf("tick 3 flickered during in-flight refresh: %+v", s3.GPU)
	}
	if got := calls.Load(); got != 2 {
		t.Fatalf("expected no overlapping nvidia-smi queries, got %d calls", got)
	}

	// Complete refresh #2 and wait deterministically for its completion channel.
	refresh2Done := probe.gpuRefreshDone()
	close(gate)
	select {
	case <-refresh2Done:
	case <-time.After(2 * time.Second):
		t.Fatal("timed out waiting for async GPU refresh #2 to finish")
	}

	s4 := probe.Sample(ctx, true)
	if s4.GPU.Count != 4 || s4.GPU.UtilPct == nil || *s4.GPU.UtilPct != 91.0 {
		t.Fatalf("tick 4 expected refreshed 91%% util, got %+v", s4.GPU)
	}

	// Transient empty refresh within max age holds last valid GPU.
	advance(2 * time.Second)
	s5 := probe.Sample(ctx, true)
	if s5.GPU.Count != 4 || s5.GPU.UtilPct == nil || *s5.GPU.UtilPct != 91.0 {
		t.Fatalf("tick 5 expected held GPU on transient miss, got %+v", s5.GPU)
	}
	if refresh3Done := probe.gpuRefreshDone(); refresh3Done != nil {
		select {
		case <-refresh3Done:
		case <-time.After(2 * time.Second):
			t.Fatal("timed out waiting for async GPU refresh #3 to finish")
		}
	}

	// Beyond max age without a fresh sample, stale GPU clears cleanly.
	advance(nvidiaSMICacheMaxAge + time.Second)
	s6 := probe.Sample(ctx, true)
	if s6.GPU.Count != 0 {
		t.Fatalf("tick 6 expected expired GPU cache to clear, got %+v", s6.GPU)
	}
}

func TestLinuxHardwareProbeFailingNvidiaSmiDoesNotBlockSubsequentTicks(t *testing.T) {
	var nowUnixNano atomic.Int64
	nowUnixNano.Store(time.Date(2026, 12, 14, 12, 0, 0, 0, time.UTC).UnixNano())
	advance := func(d time.Duration) {
		nowUnixNano.Add(int64(d))
	}

	var calls atomic.Int32
	retryStarted := make(chan struct{}, 1)
	retryRelease := make(chan struct{})
	recoveredUtil := 47.0

	probe := &linuxHardwareProbe{
		nvidiaSmiPath:   "/usr/bin/nvidia-smi",
		nvidiaSmiLooked: true,
		nowFn:           func() time.Time { return time.Unix(0, nowUnixNano.Load()).UTC() },
		gpuQueryFn: func(ctx context.Context, _ string) (HardwareGpuSample, *HardwarePcieSample) {
			n := calls.Add(1)
			if n == 1 {
				// Simulate initial failure / 0 GPUs returned.
				return HardwareGpuSample{}, nil
			}
			select {
			case retryStarted <- struct{}{}:
			default:
			}
			select {
			case <-retryRelease:
			case <-ctx.Done():
				return HardwareGpuSample{}, nil
			}
			return HardwareGpuSample{
				Name:    "NVIDIA RTX 4090",
				Count:   1,
				UtilPct: &recoveredUtil,
			}, nil
		},
	}

	ctx := context.Background()

	// Tick 1: first attempt fails synchronously and records gpuAttempted.
	s1 := probe.Sample(ctx, true)
	if s1.GPU.Count != 0 {
		t.Fatalf("tick 1 expected 0 GPUs on failed nvidia-smi, got %+v", s1.GPU)
	}
	if got := calls.Load(); got != 1 {
		t.Fatalf("tick 1 expected 1 call, got %d", got)
	}

	// Ticks during failure cooldown must return immediately without re-running nvidia-smi.
	for i := 0; i < 5; i++ {
		advance(1 * time.Second)
		s := probe.Sample(ctx, true)
		if s.GPU.Count != 0 {
			t.Fatalf("cooldown tick %d expected 0 GPUs, got %+v", i+2, s.GPU)
		}
	}
	if got := calls.Load(); got != 1 {
		t.Fatalf("expected no retries during failure cooldown, got %d calls", got)
	}

	// After failure cooldown elapses, retry runs asynchronously (never blocks Sample).
	advance(nvidiaSMIFailureCooldown)
	sampleDone := make(chan HardwareSample, 1)
	go func() {
		sampleDone <- probe.Sample(ctx, true)
	}()

	select {
	case sRetry := <-sampleDone:
		if sRetry.GPU.Count != 0 {
			t.Fatalf("async retry trigger tick expected empty immediate GPU, got %+v", sRetry.GPU)
		}
	case <-time.After(500 * time.Millisecond):
		t.Fatal("Sample blocked synchronously on retry after initial nvidia-smi failure")
	}

	select {
	case <-retryStarted:
	case <-time.After(2 * time.Second):
		t.Fatal("expected asynchronous retry to start after failure cooldown")
	}

	doneCh := probe.gpuRefreshDone()
	close(retryRelease)
	select {
	case <-doneCh:
	case <-time.After(2 * time.Second):
		t.Fatal("timed out waiting for async recovery retry to finish")
	}

	// Next tick immediately observes the recovered GPU cache.
	sRecovered := probe.Sample(ctx, true)
	if sRecovered.GPU.Count != 1 || sRecovered.GPU.UtilPct == nil || *sRecovered.GPU.UtilPct != 47.0 {
		t.Fatalf("expected recovered GPU after async retry, got %+v", sRecovered.GPU)
	}
}

func TestLinuxHardwareProbeCanceledContextDoesNotTriggerFailureCooldown(t *testing.T) {
	var nowUnixNano atomic.Int64
	nowUnixNano.Store(time.Date(2026, 12, 16, 12, 0, 0, 0, time.UTC).UnixNano())
	advance := func(d time.Duration) {
		nowUnixNano.Add(int64(d))
	}

	var calls atomic.Int32
	syncStarted := make(chan struct{}, 1)
	asyncStarted := make(chan struct{}, 1)
	utilInitial := 64.0
	utilResumed := 79.0

	probe := &linuxHardwareProbe{
		nvidiaSmiPath:   "/usr/bin/nvidia-smi",
		nvidiaSmiLooked: true,
		nowFn:           func() time.Time { return time.Unix(0, nowUnixNano.Load()).UTC() },
		gpuQueryFn: func(ctx context.Context, _ string) (HardwareGpuSample, *HardwarePcieSample) {
			n := calls.Add(1)
			switch n {
			case 1:
				// Initial synchronous probe canceled mid-flight (e.g. Unsubscribe).
				select {
				case syncStarted <- struct{}{}:
				default:
				}
				<-ctx.Done()
				return HardwareGpuSample{}, nil
			case 2:
				return HardwareGpuSample{
					Name:    "NVIDIA RTX 4090",
					Count:   1,
					UtilPct: &utilInitial,
				}, nil
			case 3:
				// Subsequent async refresh canceled mid-flight.
				select {
				case asyncStarted <- struct{}{}:
				default:
				}
				<-ctx.Done()
				return HardwareGpuSample{}, nil
			default:
				return HardwareGpuSample{
					Name:    "NVIDIA RTX 4090",
					Count:   1,
					UtilPct: &utilResumed,
				}, nil
			}
		},
	}

	// Already-canceled context before first attempt must not invoke nvidia-smi or set cooldown.
	preCanceledCtx, preCancel := context.WithCancel(context.Background())
	preCancel()
	s0 := probe.Sample(preCanceledCtx, true)
	if s0.GPU.Count != 0 || calls.Load() != 0 {
		t.Fatalf("pre-canceled context must skip nvidia-smi, got count=%d calls=%d", s0.GPU.Count, calls.Load())
	}

	// Cancel mid-flight during the first synchronous probe.
	ctx1, cancel1 := context.WithCancel(context.Background())
	syncDone := make(chan HardwareSample, 1)
	go func() {
		syncDone <- probe.Sample(ctx1, true)
	}()
	select {
	case <-syncStarted:
	case <-time.After(2 * time.Second):
		t.Fatal("timed out waiting for initial probe to start")
	}
	cancel1()
	s1 := <-syncDone
	if s1.GPU.Count != 0 {
		t.Fatalf("canceled initial probe expected 0 GPUs, got %+v", s1.GPU)
	}

	// Immediate resume with a fresh context must NOT hit the 30s failure cooldown.
	s2 := probe.Sample(context.Background(), true)
	if s2.GPU.Count != 1 || s2.GPU.UtilPct == nil || *s2.GPU.UtilPct != 64.0 {
		t.Fatalf("resume after canceled initial probe expected immediate GPU 64%%, got %+v", s2.GPU)
	}

	// Trigger an async refresh and cancel its context mid-flight.
	advance(1 * time.Second)
	ctx3, cancel3 := context.WithCancel(context.Background())
	_ = probe.Sample(ctx3, true)
	select {
	case <-asyncStarted:
	case <-time.After(2 * time.Second):
		t.Fatal("timed out waiting for async refresh #3 to start")
	}
	done3 := probe.gpuRefreshDone()
	cancel3()
	select {
	case <-done3:
	case <-time.After(2 * time.Second):
		t.Fatal("timed out waiting for canceled async refresh #3 to exit")
	}

	// Advance past cache expiry (11s) but well below the 30s failure cooldown;
	// a fresh-context resume must still refresh immediately without cooldown suppression.
	advance(nvidiaSMICacheMaxAge + time.Second)
	_ = probe.Sample(context.Background(), true)
	done4 := probe.gpuRefreshDone()
	if done4 == nil || done4 == done3 {
		t.Fatal("expected immediate async refresh after cache expiry when prior miss was context cancellation")
	}
	select {
	case <-done4:
	case <-time.After(2 * time.Second):
		t.Fatal("timed out waiting for resumed async refresh #4 to finish")
	}

	s5 := probe.Sample(context.Background(), true)
	if s5.GPU.Count != 1 || s5.GPU.UtilPct == nil || *s5.GPU.UtilPct != 79.0 {
		t.Fatalf("expected resumed GPU 79%% without cooldown suppression, got %+v", s5.GPU)
	}
}
