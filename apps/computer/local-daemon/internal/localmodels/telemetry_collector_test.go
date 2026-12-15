package localmodels

import (
	"context"
	"encoding/json"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
	"unicode/utf8"

	wire "github.com/simplexai-labs/linger/contracts-go/runnergateway"
)

type stubHardwareSampler struct {
	mu     sync.Mutex
	sample HardwareSample
	calls  int
}

func (s *stubHardwareSampler) Sample(_ context.Context, _ bool) HardwareSample {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.calls++
	return s.sample
}

func float64Ptr(v float64) *float64 { return &v }
func intPtr(v int) *int             { return &v }

func TestTelemetryCollectorZeroHzIdleAndLeaseLifecycle(t *testing.T) {
	var scrapeCalls atomic.Int32
	updates := make(chan TelemetryUpdate, 16)
	hw := &stubHardwareSampler{
		sample: HardwareSample{
			UnifiedMemory: true,
			CPU:           HardwareCpuSample{Name: "Apple M4 Max", PhysicalCores: uint64Ptr(16), LogicalThreads: uint64Ptr(16)},
			Memory:        HardwareMemorySample{RamTotalBytes: uint64Ptr(64 << 30), RamUsedBytes: uint64Ptr(24 << 30), Pressure: "normal"},
		},
	}

	collector := NewTelemetryCollector(TelemetryOptions{
		ComputerID:   "comp-1",
		ComputerName: "Studio Mac",
		Hardware:     hw,
		Scrape: func(_ context.Context) (EngineTelemetrySnapshot, error) {
			scrapeCalls.Add(1)
			return EngineTelemetrySnapshot{Schema: EngineTelemetrySchema}, nil
		},
		Publish: func(u TelemetryUpdate) {
			updates <- u
		},
	})
	defer collector.Close()

	// 0 Hz when nobody is watching: no loop goroutine is started and no scrape runs.
	if collector.Active() || collector.loopDone() != nil || scrapeCalls.Load() != 0 {
		t.Fatalf("expected 0 scrapes and no loop when idle, got calls=%d active=%v", scrapeCalls.Load(), collector.Active())
	}

	collector.Subscribe(10*time.Second, 500*time.Millisecond)
	loopDone := collector.loopDone()
	if loopDone == nil {
		t.Fatal("expected active loop completion channel after Subscribe")
	}
	select {
	case update := <-updates:
		if update.Status != TelemetryStatusOk || update.Snapshot == nil {
			t.Fatalf("unexpected initial update: %+v", update)
		}
		if update.Snapshot.SchemaVersion != "2.0" || update.Snapshot.EngineState != "unloaded" {
			t.Fatalf("unexpected initial snapshot: %+v", update.Snapshot)
		}
		if update.Snapshot.Speed.MemoryBandwidthCeilingGbS == nil || *update.Snapshot.Speed.MemoryBandwidthCeilingGbS != 546 {
			t.Fatalf("expected M4 Max ceiling 546 GB/s, got %+v", update.Snapshot.Speed.MemoryBandwidthCeilingGbS)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("timed out waiting for first telemetry tick")
	}

	collector.Unsubscribe()
	select {
	case <-loopDone:
	case <-time.After(2 * time.Second):
		t.Fatal("collector loop did not exit after Unsubscribe")
	}
	if collector.Active() {
		t.Fatal("collector stayed active after Unsubscribe")
	}
	if got := scrapeCalls.Load(); got != 1 {
		t.Fatalf("expected exactly 1 initial scrape before Unsubscribe, got %d", got)
	}
	select {
	case extra := <-updates:
		t.Fatalf("unexpected telemetry update after loop exited: %+v", extra)
	default:
	}
}

func TestTelemetryCollectorPolyStrataParityAndSmartMerge(t *testing.T) {
	rawPoly := []byte(`{
		"engine": {
			"model": "Qwen3-30B-A3B-Q4_K_M",
			"max_context": 65536,
			"gen": 3,
			"version": "0.2.20-poly.9",
			"expert_slots": 96,
			"expert_cache_mib": 12288,
			"batch_slots": 4
		},
		"live": {
			"state": "generating",
			"queued": 0,
			"phase": "decode",
			"prompt_tokens": 10000,
			"prompt_read": 10000,
			"prompt_total": 10000,
			"generated": 512,
			"max_tokens": 2048,
			"elapsed_s": 8.4,
			"tok_s": 68.5,
			"prefill_tok_s_mean": 420.0,
			"reused": 7500,
			"parallel": 4,
			"running": 1,
			"waiting": 0
		},
		"requests": [
			{
				"id": "r-100",
				"time": 1765000000.5,
				"duration_s": 5.2,
				"finish": "stop",
				"gen": 3,
				"prompt_tokens": 4000,
				"reused": 3000,
				"output_tokens": 250,
				"first_engine_token_s": 0.42,
				"prompt_ms": 2000,
				"decode_ms": 4000,
				"decode_tok_s": 62.5,
				"hit_rate": 0.91,
				"pcie_share": 0.14,
				"prompt": "SECRET_DO_NOT_LEAK"
			},
			{
				"id": "r-99",
				"time": 1764999900.0,
				"duration_s": 3.0,
				"finish": "length",
				"gen": 3,
				"prompt_tokens": 2000,
				"reused": 0,
				"output_tokens": 180,
				"prompt_ms": 2500,
				"decode_ms": 2500,
				"decode_tok_s": 72.0
			}
		],
		"totals": {
			"since": 1764999000.0,
			"requests": 2,
			"prompt_tokens": 6000,
			"reused": 3000,
			"output_tokens": 430,
			"prompt_ms": 4500,
			"decode_ms": 6500
		},
		"conversation_cache": {
			"enabled": true,
			"budget_mib": 4096,
			"slots": 4,
			"parked": 2,
			"bytes": 1073741824,
			"evictions": 1,
			"parks": 5,
			"restores": 3,
			"requests": 10,
			"requests_reused": 8
		},
		"hardware": {
			"gpu_util": 92.0,
			"gpu_mem_used": 19327352832,
			"gpu_mem_total": 25769803776,
			"gpu_temp": 68.0,
			"gpu_power": 310.0,
			"gpu_power_limit": 450.0,
			"gpu_pcie_gen": 4,
			"gpu_pcie_gen_max": 4,
			"gpu_pcie_width": 16,
			"gpu_pcie_width_max": 16,
			"gpu_pcie_rx_mb": 4120.5,
			"gpu_pcie_tx_mb": 210.0,
			"cpu": 18.0,
			"ram_used": 32212254720,
			"ram_total": 68719476736,
			"swap_used": 0,
			"memory_pressure": "normal",
			"disk_read_mb": 12.5,
			"disk_write_mb": 1.2
		},
		"hardware_static": {
			"gpu_name": "NVIDIA GeForce RTX 4090",
			"gpu_count": 1,
			"cpu_name": "AMD Ryzen 9 7950X"
		},
		"history": {
			"tok_s": [null, 65.0, 68.5],
			"prefill_tok_s_mean": [400.0, null, 420.0],
			"gpu_util": [80.0, 90.0, 92.0]
		},
		"bottleneck": {
			"code": "healthy",
			"severity": "ok",
			"summary": "Generating at 68.5 tok/s | GPU 92%."
		}
	}`)
	poly, ok := parsePolyStrataMetrics(rawPoly)
	if !ok {
		t.Fatal("failed to parse PolyStrata metrics JSON")
	}

	// Native probe supplies physical cores, logical threads, and swap total omitted by PolyStrata.
	hw := &stubHardwareSampler{
		sample: HardwareSample{
			UnifiedMemory: false,
			CPU:           HardwareCpuSample{PhysicalCores: uint64Ptr(16), LogicalThreads: uint64Ptr(32)},
			Memory:        HardwareMemorySample{SwapTotalBytes: uint64Ptr(8 << 30), Pressure: "normal"},
		},
	}

	collector := NewTelemetryCollector(TelemetryOptions{
		ComputerID:   "comp-linux",
		ComputerName: "Workstation",
		Hardware:     hw,
		Scrape: func(_ context.Context) (EngineTelemetrySnapshot, error) {
			return EngineTelemetrySnapshot{
				Schema:    EngineTelemetrySchema,
				Available: true,
				Models: []EngineModelTelemetry{{
					ID:               "qwen3-30b-a3b:Q4_K_M",
					Quant:            "Q4_K_M",
					Engine:           "polystrata",
					MetricsAvailable: true,
					PolyStrata:       &poly,
				}},
			}, nil
		},
	})

	snap := collector.CollectSnapshot(context.Background())
	if snap.EngineState != "generating" || snap.ActiveModel == nil {
		t.Fatalf("unexpected state/model: %+v", snap)
	}
	if snap.ActiveModel.Engine != "polystrata" || snap.ActiveModel.ContextTokens != 65536 {
		t.Fatalf("unexpected active model: %+v", snap.ActiveModel)
	}
	// Context fill math: p=10000, cached=7500, reading=2500, answer=512, free=55024.
	if snap.ContextFill.CachedTokens != 7500 || snap.ContextFill.ReadingTokens != 2500 ||
		snap.ContextFill.AnswerTokens != 512 || snap.ContextFill.FreeTokens != 55024 ||
		snap.ContextFill.Source != "live" {
		t.Fatalf("unexpected context fill: %+v", snap.ContextFill)
	}
	if snap.Speed.DecodeNowTokS == nil || *snap.Speed.DecodeNowTokS != 68.5 ||
		snap.Speed.DecodeMinTokS == nil || *snap.Speed.DecodeMinTokS != 62.5 ||
		snap.Speed.DecodeMaxTokS == nil || *snap.Speed.DecodeMaxTokS != 72.0 {
		t.Fatalf("unexpected decode speed: %+v", snap.Speed)
	}
	if snap.Speed.MemoryBandwidthCeilingGbS == nil || *snap.Speed.MemoryBandwidthCeilingGbS != 1008 {
		t.Fatalf("expected RTX 4090 ceiling 1008 GB/s, got %+v", snap.Speed.MemoryBandwidthCeilingGbS)
	}
	// Smart merge: PolyStrata GPU + PCIe merged with Go physical cores & swap total.
	if snap.Hardware.Gpu.ExpertsCached == nil || *snap.Hardware.Gpu.ExpertsCached != 96 ||
		snap.Hardware.Gpu.ExpertCacheHitPct == nil || *snap.Hardware.Gpu.ExpertCacheHitPct != 91.0 {
		t.Fatalf("unexpected expert cache fields: %+v", snap.Hardware.Gpu)
	}
	if snap.Hardware.Pcie == nil || snap.Hardware.Pcie.Gen == nil || *snap.Hardware.Pcie.Gen != 4 ||
		snap.Hardware.Pcie.Width == nil || *snap.Hardware.Pcie.Width != 16 ||
		snap.Hardware.Pcie.RxMbS == nil || *snap.Hardware.Pcie.RxMbS != 4120.5 {
		t.Fatalf("unexpected PCIe: %+v", snap.Hardware.Pcie)
	}
	if snap.Hardware.Cpu.PhysicalCores == nil || *snap.Hardware.Cpu.PhysicalCores != 16 ||
		snap.Hardware.Memory.SwapTotalBytes == nil || *snap.Hardware.Memory.SwapTotalBytes != 8<<30 {
		t.Fatalf("smart merge dropped native gap fill: cpu=%+v mem=%+v", snap.Hardware.Cpu, snap.Hardware.Memory)
	}
	// History preserves JSON nulls.
	if len(snap.History.DecodeTokS) != 3 || string(snap.History.DecodeTokS[0]) != "null" || string(snap.History.DecodeTokS[2]) != "68.5" {
		t.Fatalf("unexpected history decode_tok_s: %v", snap.History.DecodeTokS)
	}
	if snap.ConversationCache == nil || !snap.ConversationCache.Enabled || snap.ConversationCache.Parked != 2 {
		t.Fatalf("unexpected conversation cache: %+v", snap.ConversationCache)
	}
	if len(snap.RecentRequests) != 2 || snap.RecentRequests[0].Status != "done" || snap.RecentRequests[1].Status != "max_tokens" {
		t.Fatalf("unexpected recent requests: %+v", snap.RecentRequests)
	}
	encoded, _ := json.Marshal(snap)
	if contains := string(encoded); len(contains) > 0 && (contains == "" || (len(contains) > 0 && containsString(contains, "SECRET_DO_NOT_LEAK"))) {
		t.Fatalf("prompt text leaked into snapshot: %s", contains)
	}
}

func TestTelemetryCollectorLlamaDeltaAndHistoryAndWorkingAvg(t *testing.T) {
	tick := 0
	hw := &stubHardwareSampler{
		sample: HardwareSample{
			UnifiedMemory: false,
			GPU: HardwareGpuSample{
				Name:          "NVIDIA GeForce RTX 4090",
				Count:         1,
				UtilPct:       float64Ptr(85),
				MemUsedBytes:  uint64Ptr(12 << 30),
				MemTotalBytes: uint64Ptr(24 << 30),
				TempC:         float64Ptr(70),
				PowerW:        float64Ptr(300),
				PowerLimitW:   float64Ptr(450),
			},
			CPU:    HardwareCpuSample{UtilPct: float64Ptr(25), PhysicalCores: uint64Ptr(8), LogicalThreads: uint64Ptr(16)},
			Memory: HardwareMemorySample{RamUsedBytes: uint64Ptr(16 << 30), RamTotalBytes: uint64Ptr(32 << 30), Pressure: "normal"},
			Disk:   HardwareDiskSample{ReadMbS: float64Ptr(10), WriteMbS: float64Ptr(2)},
		},
	}

	collector := NewTelemetryCollector(TelemetryOptions{
		ComputerID: "comp-llama",
		Hardware:   hw,
		Scrape: func(_ context.Context) (EngineTelemetrySnapshot, error) {
			tick++
			predTok := 100.0
			predSec := 2.0
			promptTok := 1000.0
			promptSec := 2.0
			if tick == 2 {
				predTok = 150.0  // delta = 50 tok
				predSec = 3.0    // delta = 1.0s => 50.0 tok/s live!
				promptTok = 1400 // delta = 400 tok
				promptSec = 2.5  // delta = 0.5s => 800.0 tok/s prefill!
			}
			return EngineTelemetrySnapshot{
				Schema:    EngineTelemetrySchema,
				Available: true,
				Models: []EngineModelTelemetry{{
					ID:               "qwen3-8b:Q4_K_M",
					Engine:           "llama.cpp",
					ContextTokens:    32768,
					SlotsAvailable:   true,
					MetricsAvailable: true,
					Slots: &EngineSlotsSnapshot{
						TotalSlots: 2,
						BusySlots:  1,
						IdleSlots:  1,
						Slots: []EngineSlotSnapshot{{
							ID:           0,
							IsProcessing: true,
							NCtx:         intPtr(32768),
							NPast:        intPtr(1200),
							NDecoded:     intPtr(50),
							NCached:      intPtr(800),
						}},
					},
					Metrics: &EngineMetricsSnapshot{
						RequestsProcessing:          float64Ptr(1),
						PromptTokensTotal:           float64Ptr(promptTok),
						PromptSecondsTotal:          float64Ptr(promptSec),
						TokensPredictedTotal:        float64Ptr(predTok),
						TokensPredictedSecondsTotal: float64Ptr(predSec),
					},
				}},
			}, nil
		},
	})

	_ = collector.CollectSnapshot(context.Background())
	hw.mu.Lock()
	hw.sample.GPU.TempC = float64Ptr(74)
	hw.sample.GPU.PowerW = float64Ptr(340)
	hw.mu.Unlock()
	snap2 := collector.CollectSnapshot(context.Background())

	if snap2.EngineState != "generating" {
		t.Fatalf("engine_state = %q, want generating", snap2.EngineState)
	}
	if snap2.Speed.DecodeNowTokS == nil || *snap2.Speed.DecodeNowTokS != 50.0 {
		t.Fatalf("expected live delta decode 50.0 tok/s, got %+v", snap2.Speed.DecodeNowTokS)
	}
	if snap2.Speed.PrefillNowTokS == nil || *snap2.Speed.PrefillNowTokS != 800.0 {
		t.Fatalf("expected live delta prefill 800.0 tok/s, got %+v", snap2.Speed.PrefillNowTokS)
	}
	if snap2.ContextFill.CachedTokens != 800 || snap2.ContextFill.AnswerTokens != 50 || snap2.ContextFill.ReadingTokens != 350 {
		t.Fatalf("unexpected llama context fill: %+v", snap2.ContextFill)
	}
	// Working avg over ticks 1 (70C, 300W) & 2 (74C, 340W) => 72C, 320W.
	if snap2.Hardware.Gpu.TempWorkingAvgC == nil || *snap2.Hardware.Gpu.TempWorkingAvgC != 72.0 ||
		snap2.Hardware.Gpu.PowerWorkingAvgW == nil || *snap2.Hardware.Gpu.PowerWorkingAvgW != 320.0 {
		t.Fatalf("unexpected working averages: temp=%+v power=%+v", snap2.Hardware.Gpu.TempWorkingAvgC, snap2.Hardware.Gpu.PowerWorkingAvgW)
	}
	if len(snap2.History.GpuUtilPct) != 2 {
		t.Fatalf("expected 2 history points, got %d", len(snap2.History.GpuUtilPct))
	}
}

func TestDiagnoseBottleneckSevenStatesPrecedence(t *testing.T) {
	cases := []struct {
		name         string
		in           BottleneckInput
		wantCode     string
		wantSeverity string
	}{
		{
			name:         "unloaded",
			in:           BottleneckInput{EngineState: "unloaded", MemoryPressure: "critical"},
			wantCode:     "unloaded",
			wantSeverity: "ok",
		},
		{
			name:         "swap_pressure_critical_active",
			in:           BottleneckInput{EngineState: "generating", MemoryPressure: "critical", DecodeTokS: float64Ptr(12)},
			wantCode:     "swap_pressure",
			wantSeverity: "critical",
		},
		{
			name:         "swap_pressure_critical_idle_downgrades_to_warn",
			in:           BottleneckInput{EngineState: "idle", SwapUsedBytes: uint64Ptr(5 << 30), RamUsedBytes: uint64Ptr(28 << 30), RamTotalBytes: uint64Ptr(32 << 30)},
			wantCode:     "swap_pressure",
			wantSeverity: "warn",
		},
		{
			name:         "queue_wait",
			in:           BottleneckInput{EngineState: "generating", QueuedOnly: 2, Parallel: 2},
			wantCode:     "queue_wait",
			wantSeverity: "warn",
		},
		{
			name:         "idle",
			in:           BottleneckInput{EngineState: "idle", MemoryPressure: "normal"},
			wantCode:     "idle",
			wantSeverity: "ok",
		},
		{
			name:         "ssd_cold_experts",
			in:           BottleneckInput{EngineState: "generating", DiskReadMbS: float64Ptr(350), GpuUtilPct: float64Ptr(25), DecodeTokS: float64Ptr(4.5)},
			wantCode:     "ssd_cold_experts",
			wantSeverity: "warn",
		},
		{
			name:         "cold_prefill",
			in:           BottleneckInput{EngineState: "reading", PromptTotal: 12000, PromptRead: 3000, ReusedTokens: 1000},
			wantCode:     "cold_prefill",
			wantSeverity: "warn",
		},
		{
			name:         "healthy",
			in:           BottleneckInput{EngineState: "generating", DecodeTokS: float64Ptr(48.2), GpuUtilPct: float64Ptr(94)},
			wantCode:     "healthy",
			wantSeverity: "ok",
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			got := DiagnoseBottleneck(tc.in)
			if got.Code != tc.wantCode || got.Severity != tc.wantSeverity {
				t.Fatalf("DiagnoseBottleneck(%s) = (%q, %q), want (%q, %q)", tc.name, got.Code, got.Severity, tc.wantCode, tc.wantSeverity)
			}
		})
	}
}

func TestCollectLoadedModelsIncludesSpeechAndTts(t *testing.T) {
	libSnap := &wire.LocalModelsSnapshot{
		Available: true,
		Models: []wire.LocalModel{
			{ID: "qwen3-8b:Q4_K_M", Name: "Qwen3 8B", Engine: "llama.cpp", State: "loaded", MemoryBytes: 5 << 30},
			{ID: "idle-model:Q4", Name: "Idle", State: "idle"},
		},
	}
	speechSnap := &wire.LocalSpeechSnapshot{
		Available: true,
		Runtime:   &wire.LocalSpeechRuntime{ActiveModel: "sensevoice-small", RamUsedBytes: 400 << 20},
		Models:    []wire.LocalSpeechModel{{ID: "sensevoice-small", Name: "SenseVoice Small", Engine: "sherpa-onnx", State: "loaded"}},
	}
	ttsSnap := &wire.LocalTtsSnapshot{
		Available: true,
		Runtime:   &wire.LocalTtsRuntime{ActiveModel: "kokoro-v1.1", RamUsedBytes: 350 << 20, ActiveSessions: 1},
		Models:    []wire.LocalTtsModel{{ID: "kokoro-v1.1", Name: "Kokoro", Engine: "sherpa-onnx", State: "loaded"}},
	}
	loaded := collectLoadedModels(libSnap, speechSnap, ttsSnap, nil)
	if len(loaded) != 3 {
		t.Fatalf("expected 3 loaded models (llm+asr+tts), got %+v", loaded)
	}
	if loaded[0].Role != "llm" || loaded[1].Role != "asr" || loaded[2].Role != "tts" {
		t.Fatalf("unexpected roles: %+v", loaded)
	}
	if loaded[2].ActiveRequests == nil || *loaded[2].ActiveRequests != 1 {
		t.Fatalf("expected tts active_requests=1, got %+v", loaded[2])
	}
}

func TestParsePolyStrataMetricsObjectPcieBottleneck(t *testing.T) {
	rawObj := []byte(`{
		"engine": {"model": "Qwen3-30B-A3B-Q4_K_M", "max_context": 32768},
		"live": {"state": "generating", "tok_s": 54.2},
		"hardware": {
			"gpu_util": 88.0,
			"gpu_mem_used": 17179869184,
			"gpu_mem_total": 25769803776,
			"gpu_pcie_gen": 4,
			"gpu_pcie_gen_max": 4,
			"gpu_pcie_width": 8,
			"gpu_pcie_width_max": 16,
			"gpu_pcie_bottleneck": {"card": 0, "gen": 4, "gen_max": 4, "width": 8, "width_max": 16}
		},
		"hardware_static": {"gpu_name": "NVIDIA GeForce RTX 4090", "gpu_count": 1}
	}`)
	poly, ok := parsePolyStrataMetrics(rawObj)
	if !ok {
		t.Fatal("parsePolyStrataMetrics failed on object-typed gpu_pcie_bottleneck")
	}
	if poly.Hardware == nil || poly.Hardware.GpuPcieBottleneck != "GPU 0 (Gen4 x8 of x16)" {
		t.Fatalf("gpu_pcie_bottleneck = %q, want %q", poly.Hardware.GpuPcieBottleneck, "GPU 0 (Gen4 x8 of x16)")
	}

	collector := NewTelemetryCollector(TelemetryOptions{
		ComputerID: "comp-rtx",
		Hardware:   &stubHardwareSampler{sample: HardwareSample{UnifiedMemory: false}},
		Scrape: func(_ context.Context) (EngineTelemetrySnapshot, error) {
			return EngineTelemetrySnapshot{
				Schema:    EngineTelemetrySchema,
				Available: true,
				Models: []EngineModelTelemetry{{
					ID:               "qwen3-30b-a3b:Q4_K_M",
					Engine:           "polystrata",
					MetricsAvailable: true,
					PolyStrata:       &poly,
				}},
			}, nil
		},
	})
	snap := collector.CollectSnapshot(context.Background())
	if snap.Hardware.Pcie == nil || snap.Hardware.Pcie.BottleneckCard != "GPU 0 (Gen4 x8 of x16)" {
		t.Fatalf("expected wire pcie.bottleneck_card = %q, got %+v", "GPU 0 (Gen4 x8 of x16)", snap.Hardware.Pcie)
	}

	// Also verify legacy string, partial object, and null variants.
	cases := []struct {
		name string
		raw  string
		want string
	}{
		{name: "string", raw: `{"hardware":{"gpu_pcie_bottleneck":"GPU 1 (Gen3 x8)"}}`, want: "GPU 1 (Gen3 x8)"},
		{name: "null", raw: `{"hardware":{"gpu_pcie_bottleneck":null}}`, want: ""},
		{name: "partial_object", raw: `{"hardware":{"gpu_pcie_bottleneck":{"card":1,"gen":4,"gen_max":null,"width":8,"width_max":null}}}`, want: "GPU 1 (Gen4 x8)"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			parsed, parsedOK := parsePolyStrataMetrics([]byte(tc.raw))
			if !parsedOK || parsed.Hardware == nil {
				t.Fatalf("parsePolyStrataMetrics failed for %s", tc.name)
			}
			if parsed.Hardware.GpuPcieBottleneck != tc.want {
				t.Fatalf("got %q, want %q", parsed.Hardware.GpuPcieBottleneck, tc.want)
			}
		})
	}
}

func TestTelemetryCollectorLlamaPromptCacheReuseMath(t *testing.T) {
	collector := NewTelemetryCollector(TelemetryOptions{
		ComputerID: "comp-llama-cache",
		Hardware:   &stubHardwareSampler{sample: HardwareSample{UnifiedMemory: false}},
		Scrape: func(_ context.Context) (EngineTelemetrySnapshot, error) {
			return EngineTelemetrySnapshot{
				Schema:    EngineTelemetrySchema,
				Available: true,
				Models: []EngineModelTelemetry{{
					ID:               "qwen3-8b:Q4_K_M",
					Engine:           "llama.cpp",
					ContextTokens:    32768,
					MetricsAvailable: true,
					Metrics: &EngineMetricsSnapshot{
						PromptTokensTotal:       float64Ptr(500),
						PromptTokensCachedTotal: float64Ptr(8000),
						PromptSecondsTotal:      float64Ptr(0.5),
					},
				}},
			}, nil
		},
	})

	snap := collector.CollectSnapshot(context.Background())
	if snap.SessionTotals.PromptTokens != 8500 {
		t.Fatalf("SessionTotals.PromptTokens = %d, want 8500 (500 evaluated + 8000 cached)", snap.SessionTotals.PromptTokens)
	}
	if snap.SessionTotals.ReusedTokens != 8000 {
		t.Fatalf("SessionTotals.ReusedTokens = %d, want 8000", snap.SessionTotals.ReusedTokens)
	}
	if snap.SessionTotals.PromptReusedPct == nil || *snap.SessionTotals.PromptReusedPct != 94.1 {
		t.Fatalf("SessionTotals.PromptReusedPct = %+v, want 94.1", snap.SessionTotals.PromptReusedPct)
	}
	// prefillAvg must stay over evaluated tokens only (500 / 0.5s = 1000.0 tok/s).
	if snap.Speed.PrefillAvgTokS == nil || *snap.Speed.PrefillAvgTokS != 1000.0 {
		t.Fatalf("Speed.PrefillAvgTokS = %+v, want 1000.0", snap.Speed.PrefillAvgTokS)
	}
}

func TestDarwinMetalBudgetAndPolyStaticVramOverride(t *testing.T) {
	// Wired limit overrides default fraction, clamped to RAM.
	if got := estimateDarwinMetalBudgetBytes(64<<30, 49152); got != 48<<30 {
		t.Fatalf("wired_limit_mb=49152 got %d, want %d", got, uint64(48<<30))
	}
	if got := estimateDarwinMetalBudgetBytes(16<<30, 32768); got != 16<<30 {
		t.Fatalf("wired_limit_mb above RAM got %d, want clamped %d", got, uint64(16<<30))
	}
	// Fallback: 67% for <= 32 GiB, 75% for > 32 GiB.
	budget16 := estimateDarwinMetalBudgetBytes(16<<30, 0)
	if budget16 >= 16<<30 || budget16 < 10<<30 {
		t.Fatalf("16 GiB fallback budget = %d, expected ~67%% of 16 GiB", budget16)
	}
	if got := estimateDarwinMetalBudgetBytes(64<<30, 0); got != 48<<30 {
		t.Fatalf("64 GiB fallback budget = %d, want 48 GiB (75%%)", got)
	}

	// PolyStrata hardware_static.gpu_vram_total_mib must override native base MemTotalBytes.
	vramMiB := 49152.0
	poly := &PolyStrataMetricsSnapshot{
		HardwareStatic: &PolyStrataHardwareStatic{
			GpuName:        "Apple M4 Max",
			GpuVramTotalMB: &vramMiB,
		},
	}
	native := HardwareSample{
		UnifiedMemory: true,
		GPU: HardwareGpuSample{
			Name:          "Apple M4 Max",
			Count:         1,
			MemTotalBytes: uint64Ptr(64 << 30),
		},
	}
	merged, _ := mergePolyAndNativeHardware(poly, native, nil, nil)
	if merged.Gpu.MemTotalBytes == nil || *merged.Gpu.MemTotalBytes != 48<<30 {
		t.Fatalf("expected hardware_static.gpu_vram_total_mib to override native total to 48 GiB, got %+v", merged.Gpu.MemTotalBytes)
	}

	// Live hardware.gpu_mem_total still takes precedence over hardware_static.
	liveTotal := float64(50 << 30)
	poly.Hardware = &PolyStrataHardwareInfo{GpuMemTotal: &liveTotal}
	mergedLive, _ := mergePolyAndNativeHardware(poly, native, nil, nil)
	if mergedLive.Gpu.MemTotalBytes == nil || *mergedLive.Gpu.MemTotalBytes != 50<<30 {
		t.Fatalf("expected live hardware.gpu_mem_total to override static total to 50 GiB, got %+v", mergedLive.Gpu.MemTotalBytes)
	}
}

func TestTelemetrySanitizationUTF8AndWireLengthClamp(t *testing.T) {
	// Multi-byte UTF-8 accented Latin string must truncate on rune boundaries without invalid UTF-8.
	longUTF8 := strings.Repeat("\u00e9", 250)
	clamped := sanitizeShortTelemetryString(longUTF8, 120)
	if !utf8.ValidString(clamped) {
		t.Fatalf("sanitizeShortTelemetryString produced invalid UTF-8")
	}
	if len([]rune(clamped)) != 120 {
		t.Fatalf("clamped rune count = %d, want 120", len([]rune(clamped)))
	}

	longQuant := strings.Repeat("Q", 90)
	collector := NewTelemetryCollector(TelemetryOptions{
		ComputerID:   "comp-clamp",
		ComputerName: longUTF8,
		Hardware:     &stubHardwareSampler{},
		Scrape: func(_ context.Context) (EngineTelemetrySnapshot, error) {
			return EngineTelemetrySnapshot{
				Schema:    EngineTelemetrySchema,
				Available: true,
				Models: []EngineModelTelemetry{{
					ID:          "model-1",
					DisplayName: longUTF8,
					Quant:       longQuant,
					Engine:      "llama.cpp",
				}},
			}, nil
		},
	})
	snap := collector.CollectSnapshot(context.Background())
	if len([]rune(snap.Computer.Name)) != 120 || !utf8.ValidString(snap.Computer.Name) {
		t.Fatalf("computer.name rune len = %d valid=%v, want 120", len([]rune(snap.Computer.Name)), utf8.ValidString(snap.Computer.Name))
	}
	if snap.ActiveModel == nil || len([]rune(snap.ActiveModel.DisplayName)) != 200 || len([]rune(snap.ActiveModel.Quant)) != 64 {
		t.Fatalf("active model fields not clamped: display=%d quant=%d", len([]rune(snap.ActiveModel.DisplayName)), len([]rune(snap.ActiveModel.Quant)))
	}
}

func TestTelemetryPolyIdleFallbackHistoryAndLlamaModelSwitchReset(t *testing.T) {
	// PolyStrata idle state with empty poly.History must push null into fallback ring, not decodeAvg.
	rawIdle := []byte(`{
		"engine": {"model": "Qwen3-8B", "max_context": 32768},
		"live": {"state": "idle"},
		"totals": {"requests": 1, "prompt_tokens": 1000, "output_tokens": 200, "prompt_ms": 1000, "decode_ms": 4000}
	}`)
	polyIdle, ok := parsePolyStrataMetrics(rawIdle)
	if !ok {
		t.Fatal("failed to parse idle PolyStrata payload")
	}
	polyCollector := NewTelemetryCollector(TelemetryOptions{
		ComputerID: "comp-poly-idle",
		Hardware:   &stubHardwareSampler{},
		Scrape: func(_ context.Context) (EngineTelemetrySnapshot, error) {
			return EngineTelemetrySnapshot{
				Schema:    EngineTelemetrySchema,
				Available: true,
				Models: []EngineModelTelemetry{{
					ID:               "qwen3-8b",
					Engine:           "polystrata",
					MetricsAvailable: true,
					PolyStrata:       &polyIdle,
				}},
			}, nil
		},
	})
	idleSnap := polyCollector.CollectSnapshot(context.Background())
	if len(idleSnap.History.DecodeTokS) != 1 || string(idleSnap.History.DecodeTokS[0]) != "null" {
		t.Fatalf("expected null fallback history on idle PolyStrata, got %v", idleSnap.History.DecodeTokS)
	}
	if len(idleSnap.History.PrefillTokS) != 1 || string(idleSnap.History.PrefillTokS[0]) != "null" {
		t.Fatalf("expected null fallback prefill history on idle PolyStrata, got %v", idleSnap.History.PrefillTokS)
	}

	// Llama model switch must reset lastDecodeNow, lastPrefillNow, and working temp/power accumulators.
	currentModel := "model-a"
	predTok := 100.0
	predSec := 2.0
	hw := &stubHardwareSampler{
		sample: HardwareSample{
			GPU: HardwareGpuSample{TempC: float64Ptr(80), PowerW: float64Ptr(350)},
		},
	}
	llamaCollector := NewTelemetryCollector(TelemetryOptions{
		ComputerID: "comp-switch",
		Hardware:   hw,
		Scrape: func(_ context.Context) (EngineTelemetrySnapshot, error) {
			return EngineTelemetrySnapshot{
				Schema:    EngineTelemetrySchema,
				Available: true,
				Models: []EngineModelTelemetry{{
					ID:               currentModel,
					Engine:           "llama.cpp",
					MetricsAvailable: true,
					Metrics: &EngineMetricsSnapshot{
						TokensPredictedTotal:        float64Ptr(predTok),
						TokensPredictedSecondsTotal: float64Ptr(predSec),
					},
				}},
			}, nil
		},
	})
	_ = llamaCollector.CollectSnapshot(context.Background())
	predTok, predSec = 160.0, 3.0 // 60 tok/s live on model-a
	snapA := llamaCollector.CollectSnapshot(context.Background())
	if snapA.Hardware.Gpu.TempWorkingAvgC == nil || *snapA.Hardware.Gpu.TempWorkingAvgC != 80.0 {
		t.Fatalf("expected working temp avg 80.0 on model-a, got %+v", snapA.Hardware.Gpu.TempWorkingAvgC)
	}

	// Switch to idle model-b with zero counters.
	currentModel = "model-b"
	predTok, predSec = 0, 0
	snapB := llamaCollector.CollectSnapshot(context.Background())
	if snapB.Hardware.Gpu.TempWorkingAvgC != nil || snapB.Hardware.Gpu.PowerWorkingAvgW != nil {
		t.Fatalf("expected working temp/power averages to reset on model switch, got temp=%+v power=%+v", snapB.Hardware.Gpu.TempWorkingAvgC, snapB.Hardware.Gpu.PowerWorkingAvgW)
	}
	if snapB.Speed.DecodeNowTokS != nil || snapB.Speed.PrefillNowTokS != nil {
		t.Fatalf("expected decode/prefill speeds to reset on model switch, got %+v", snapB.Speed)
	}
}

type cancelingHardwareSampler struct {
	cancelFn func()
	sample   HardwareSample
}

func (s *cancelingHardwareSampler) Sample(_ context.Context, _ bool) HardwareSample {
	if s.cancelFn != nil {
		s.cancelFn()
	}
	return s.sample
}

func TestTelemetryCollectorCanceledSnapshotDoesNotMutateHistoryOrWorkingAverages(t *testing.T) {
	polyGenerating, ok := parsePolyStrataMetrics([]byte(`{
		"engine": {"model": "Qwen3-30B-A3B", "max_context": 32768},
		"live": {"state": "generating", "tok_s": 74.0},
		"hardware": {"gpu_util": 92.0, "gpu_temp": 76.0, "gpu_power": 280.0}
	}`))
	if !ok {
		t.Fatal("failed to parse generating PolyStrata payload")
	}
	polyIdle, ok := parsePolyStrataMetrics([]byte(`{
		"engine": {"model": "Qwen3-30B-A3B", "max_context": 32768},
		"live": {"state": "idle"},
		"hardware": {"gpu_util": 3.0, "gpu_temp": 42.0, "gpu_power": 25.0}
	}`))
	if !ok {
		t.Fatal("failed to parse idle PolyStrata payload")
	}

	var scrapeCancel context.CancelFunc
	var hwCancel context.CancelFunc
	mode := "generating"
	hwSampler := &cancelingHardwareSampler{
		cancelFn: func() {
			if hwCancel != nil {
				hwCancel()
			}
		},
	}

	collector := NewTelemetryCollector(TelemetryOptions{
		ComputerID: "comp-cancel",
		Hardware:   hwSampler,
		Scrape: func(_ context.Context) (EngineTelemetrySnapshot, error) {
			switch mode {
			case "generating":
				return EngineTelemetrySnapshot{
					Schema:    EngineTelemetrySchema,
					Available: true,
					Models: []EngineModelTelemetry{{
						ID:               "qwen3-30b",
						Engine:           "polystrata",
						MetricsAvailable: true,
						PolyStrata:       &polyGenerating,
					}},
				}, nil
			case "canceled_scrape":
				// Simulate Unsubscribe() canceling ctx mid-scrape so PolyStrata is nil.
				if scrapeCancel != nil {
					scrapeCancel()
				}
				return EngineTelemetrySnapshot{
					Schema:    EngineTelemetrySchema,
					Available: true,
					Models: []EngineModelTelemetry{{
						ID:     "qwen3-30b",
						Engine: "polystrata",
					}},
				}, context.Canceled
			default:
				return EngineTelemetrySnapshot{
					Schema:    EngineTelemetrySchema,
					Available: true,
					Models: []EngineModelTelemetry{{
						ID:               "qwen3-30b",
						Engine:           "polystrata",
						MetricsAvailable: true,
						PolyStrata:       &polyIdle,
					}},
				}, nil
			}
		},
	})

	// Tick 1: healthy generating sample establishes working averages and 1 history entry.
	snap1 := collector.CollectSnapshot(context.Background())
	if snap1.Hardware.Gpu.TempWorkingAvgC == nil || *snap1.Hardware.Gpu.TempWorkingAvgC != 76.0 ||
		snap1.Hardware.Gpu.PowerWorkingAvgW == nil || *snap1.Hardware.Gpu.PowerWorkingAvgW != 280.0 {
		t.Fatalf("tick 1 unexpected working averages: temp=%v power=%v", snap1.Hardware.Gpu.TempWorkingAvgC, snap1.Hardware.Gpu.PowerWorkingAvgW)
	}
	if len(snap1.History.DecodeTokS) != 1 {
		t.Fatalf("tick 1 expected 1 history sample, got %d", len(snap1.History.DecodeTokS))
	}

	// Tick 2: canceled mid-scrape must NOT fall into llama reset or push to history.
	mode = "canceled_scrape"
	ctx2, cancel2 := context.WithCancel(context.Background())
	scrapeCancel = cancel2
	_ = collector.CollectSnapshot(ctx2)
	scrapeCancel = nil

	// Tick 3: canceled during hardware sampling must NOT push to history either.
	mode = "idle"
	ctx3, cancel3 := context.WithCancel(context.Background())
	hwCancel = cancel3
	_ = collector.CollectSnapshot(ctx3)
	hwCancel = nil

	// Tick 4: resumed idle sample must show exactly 2 history ticks (tick 1 + tick 4)
	// and retain tick 1's PolyStrata working temp/power averages intact.
	snap4 := collector.CollectSnapshot(context.Background())
	if len(snap4.History.DecodeTokS) != 2 {
		t.Fatalf("expected canceled snapshots to leave history untouched (len=2), got %d (%v)", len(snap4.History.DecodeTokS), snap4.History.DecodeTokS)
	}
	if snap4.Hardware.Gpu.TempWorkingAvgC == nil || *snap4.Hardware.Gpu.TempWorkingAvgC != 76.0 ||
		snap4.Hardware.Gpu.PowerWorkingAvgW == nil || *snap4.Hardware.Gpu.PowerWorkingAvgW != 280.0 {
		t.Fatalf("expected PolyStrata working averages preserved after canceled scrape, got temp=%v power=%v", snap4.Hardware.Gpu.TempWorkingAvgC, snap4.Hardware.Gpu.PowerWorkingAvgW)
	}
}

func containsString(haystack, needle string) bool {
	return len(needle) > 0 && len(haystack) >= len(needle) && jsonContains(haystack, needle)
}

func jsonContains(s, sub string) bool {
	for i := 0; i+len(sub) <= len(s); i++ {
		if s[i:i+len(sub)] == sub {
			return true
		}
	}
	return false
}
