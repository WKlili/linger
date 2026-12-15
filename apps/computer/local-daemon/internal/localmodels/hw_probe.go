package localmodels

import (
	"context"
	"fmt"
	"math"
	"strings"

	wire "github.com/simplexai-labs/linger/contracts-go/runnergateway"
)

// HardwareSampler collects native host GPU, PCIe, CPU, memory, and disk
// metrics without spawning Python. Implementations are OS-specific.
type HardwareSampler interface {
	Sample(ctx context.Context, includeGPU bool) HardwareSample
}

// HardwareSample holds one native host hardware reading. Nil pointer fields
// indicate unavailable sensors and are never fabricated as zeros.
type HardwareSample struct {
	UnifiedMemory bool
	GPU           HardwareGpuSample
	PCIe          *HardwarePcieSample
	CPU           HardwareCpuSample
	Memory        HardwareMemorySample
	Disk          HardwareDiskSample
}

// HardwareGpuDeviceSample holds one GPU device reading.
type HardwareGpuDeviceSample struct {
	Index         uint64
	Name          string
	UtilPct       *float64
	MemUsedBytes  *uint64
	MemTotalBytes *uint64
	TempC         *float64
	PowerW        *float64
	PowerLimitW   *float64
}

// HardwareGpuSample holds aggregated GPU readings.
type HardwareGpuSample struct {
	Name                 string
	Count                uint64
	UtilPct              *float64
	MemUsedBytes         *uint64
	MemTotalBytes        *uint64
	TempC                *float64
	PowerW               *float64
	PowerLimitW          *float64
	WddmSharedSpillBytes *uint64
	Note                 string
	Devices              []HardwareGpuDeviceSample
}

// HardwarePcieSample holds discrete GPU PCIe link and throughput metrics.
type HardwarePcieSample struct {
	Gen            *uint64
	GenMax         *uint64
	Width          *uint64
	WidthMax       *uint64
	RxMbS          *float64
	TxMbS          *float64
	PcieSharePct   *float64
	BottleneckCard string
}

// HardwareCpuSample holds CPU load and topology readings.
type HardwareCpuSample struct {
	Name           string
	UtilPct        *float64
	PhysicalCores  *uint64
	LogicalThreads *uint64
}

// HardwareMemorySample holds host RAM, swap, and OS memory pressure readings.
type HardwareMemorySample struct {
	RamUsedBytes   *uint64
	RamTotalBytes  *uint64
	SwapUsedBytes  *uint64
	SwapTotalBytes *uint64
	Pressure       string // "normal" | "warn" | "critical" | "unknown"
}

// HardwareDiskSample holds host storage read/write throughput in MB/s.
type HardwareDiskSample struct {
	ReadMbS  *float64
	WriteMbS *float64
}

// bandwidthEntry maps a normalized substring (most specific first) to nominal
// memory bandwidth ceiling in GB/s.
type bandwidthEntry struct {
	match string
	gbps  float64
}

var knownMemoryBandwidthTable = []bandwidthEntry{
	// Apple Silicon UMA (order specific variants before base chips).
	{"m5 max", 614},
	{"m5 pro", 307},
	{"m5", 153},
	{"m4 ultra", 819},
	{"m4 max", 546},
	{"m4 pro", 273},
	{"m4", 120},
	{"m3 ultra", 819},
	{"m3 max", 400},
	{"m3 pro", 150},
	{"m3", 100},
	{"m2 ultra", 800},
	{"m2 max", 400},
	{"m2 pro", 200},
	{"m2", 100},
	{"m1 ultra", 800},
	{"m1 max", 400},
	{"m1 pro", 200},
	{"m1", 68.25},

	// NVIDIA Blackwell / Hopper / Ada / Ampere discrete & workstation GPUs.
	{"rtx pro 6000", 1792},
	{"rtx 5090", 1792},
	{"rtx 5080", 960},
	{"rtx 5070 ti", 896},
	{"rtx 5070", 672},
	{"rtx 5060 ti", 448},
	{"rtx 5060", 448},
	{"rtx 4090", 1008},
	{"rtx 4080 super", 736},
	{"rtx 4080", 717},
	{"rtx 4070 ti super", 672},
	{"rtx 4070 ti", 504},
	{"rtx 4070 super", 504},
	{"rtx 4070", 504},
	{"rtx 4060 ti", 288},
	{"rtx 4060", 272},
	{"rtx 3090 ti", 1008},
	{"rtx 3090", 936},
	{"rtx 3080 ti", 912},
	{"rtx 3080", 760},
	{"rtx 3070 ti", 608},
	{"rtx 3070", 448},
	{"rtx 3060 ti", 448},
	{"rtx 3060", 360},
	{"rtx 6000 ada", 960},
	{"rtx 5000 ada", 576},
	{"rtx 4000 ada", 360},
	{"rtx a6000", 768},
	{"rtx a5000", 768},
	{"rtx a4000", 448},
	{"h200", 4800},
	{"h100", 3350},
	{"a100 80gb", 2039},
	{"a100-sxm4-80gb", 2039},
	{"a100-pcie-80gb", 1935},
	{"a100", 1555},
	{"l40s", 864},
	{"l40", 864},
	{"l4", 300},
	{"gb10", 273},
	{"dgx spark", 273},
}

// LookupMemoryBandwidthCeilingGBs returns the nominal memory bandwidth ceiling
// in GB/s for an Apple Silicon chip or discrete NVIDIA GPU name, or nil when
// unrecognized.
func LookupMemoryBandwidthCeilingGBs(names ...string) *float64 {
	for _, raw := range names {
		lower := strings.ToLower(strings.TrimSpace(raw))
		if lower == "" {
			continue
		}
		for _, entry := range knownMemoryBandwidthTable {
			if strings.Contains(lower, entry.match) {
				v := entry.gbps
				return &v
			}
		}
	}
	return nil
}

// EstimateEffectiveBandwidth computes effective decode memory bandwidth (GB/s)
// and utilization percentage against ceilingGBs from active decode tok/s and
// model resident footprint bytes.
func EstimateEffectiveBandwidth(decodeTokS *float64, footprintBytes uint64, ceilingGBs *float64) (effective *float64, utilPct *float64) {
	if decodeTokS == nil || *decodeTokS <= 0 || footprintBytes == 0 {
		return nil, nil
	}
	gbPerToken := float64(footprintBytes) / 1e9
	bw := roundTo(*decodeTokS*gbPerToken, 1)
	if bw <= 0 || math.IsNaN(bw) || math.IsInf(bw, 0) {
		return nil, nil
	}
	effective = &bw
	if ceilingGBs != nil && *ceilingGBs > 0 {
		pct := roundTo(math.Min(100.0, 100.0*bw/(*ceilingGBs)), 1)
		utilPct = &pct
	}
	return effective, utilPct
}

// BottleneckInput holds normalized engine and hardware inputs for the 7-state
// deterministic bottleneck diagnosis.
type BottleneckInput struct {
	EngineState    string // "unloaded" | "idle" | "reading" | "generating"
	SwapUsedBytes  *uint64
	RamUsedBytes   *uint64
	RamTotalBytes  *uint64
	MemoryPressure string // "normal" | "warn" | "critical" | "unknown"
	DiskReadMbS    *float64
	GpuUtilPct     *float64
	DecodeTokS     *float64
	PrefillTokS    *float64
	PromptRead     uint64
	PromptTotal    uint64
	ReusedTokens   uint64
	QueuedOnly     uint64
	WaitingOnly    uint64
	Parallel       uint64
}

// DiagnoseBottleneck implements the 7-state deterministic bottleneck diagnosis
// in strict precedence order:
// unloaded -> swap_pressure -> queue_wait -> idle -> ssd_cold_experts -> cold_prefill -> healthy.
func DiagnoseBottleneck(in BottleneckInput) wire.LocalModelTelemetryBottleneck {
	state := in.EngineState
	if state == "" {
		state = "unloaded"
	}
	active := state == "reading" || state == "generating"

	var swapGiB *float64
	if in.SwapUsedBytes != nil {
		v := float64(*in.SwapUsedBytes) / (1024.0 * 1024.0 * 1024.0)
		swapGiB = &v
	}
	var ramPct *float64
	if in.RamUsedBytes != nil && in.RamTotalBytes != nil && *in.RamUsedBytes > 0 && *in.RamTotalBytes > 0 {
		v := 100.0 * float64(*in.RamUsedBytes) / float64(*in.RamTotalBytes)
		if v > 100 {
			v = 100
		}
		ramPct = &v
	}
	pressure := ""
	switch in.MemoryPressure {
	case "normal", "warn", "critical":
		pressure = in.MemoryPressure
	}
	var diskRead *float64
	if in.DiskReadMbS != nil && *in.DiskReadMbS >= 0 && !math.IsNaN(*in.DiskReadMbS) && !math.IsInf(*in.DiskReadMbS, 0) {
		v := *in.DiskReadMbS
		diskRead = &v
	}
	var gpuUtil *float64
	if in.GpuUtilPct != nil && *in.GpuUtilPct >= 0 && !math.IsNaN(*in.GpuUtilPct) && !math.IsInf(*in.GpuUtilPct, 0) {
		v := math.Min(100, *in.GpuUtilPct)
		gpuUtil = &v
	}
	var tokS *float64
	if in.DecodeTokS != nil && *in.DecodeTokS >= 0 && !math.IsNaN(*in.DecodeTokS) && !math.IsInf(*in.DecodeTokS, 0) {
		v := *in.DecodeTokS
		tokS = &v
	}
	var prefillTokS *float64
	if in.PrefillTokS != nil && *in.PrefillTokS >= 0 && !math.IsNaN(*in.PrefillTokS) && !math.IsInf(*in.PrefillTokS, 0) {
		v := *in.PrefillTokS
		prefillTokS = &v
	}
	queued := in.QueuedOnly + in.WaitingOnly

	details := &wire.LocalModelTelemetryBottleneckDetails{
		SwapGib:        roundFloatPtr(swapGiB, 2),
		RamPct:         roundFloatPtr(ramPct, 1),
		MemoryPressure: pressure,
		DiskReadMbS:    roundFloatPtr(diskRead, 1),
		GpuUtilPct:     roundFloatPtr(gpuUtil, 1),
		TokS:           roundFloatPtr(tokS, 1),
		PrefillTokS:    roundFloatPtr(prefillTokS, 1),
		PromptRead:     telemetryUint64Ptr(in.PromptRead),
		PromptTotal:    telemetryUint64Ptr(in.PromptTotal),
		ReusedTokens:   telemetryUint64Ptr(in.ReusedTokens),
		QueuedRequests: telemetryUint64Ptr(queued),
	}

	if state == "unloaded" {
		return wire.LocalModelTelemetryBottleneck{
			Code:     "unloaded",
			Severity: "ok",
			Summary:  "Engine is unloaded; the next request will load the model.",
			Details:  details,
		}
	}

	criticalPressure := pressure == "critical" ||
		(swapGiB != nil && *swapGiB >= 4.0 && ramPct != nil && *ramPct >= 85.0)
	warnPressure := pressure == "warn" ||
		(swapGiB != nil && *swapGiB >= 2.0 && (ramPct == nil || *ramPct >= 80.0))

	if criticalPressure {
		severity := "warn"
		if active {
			severity = "critical"
		}
		var parts []string
		if swapGiB != nil {
			parts = append(parts, fmt.Sprintf("%.1f GB swap", *swapGiB))
		}
		if ramPct != nil {
			parts = append(parts, fmt.Sprintf("%.0f%% RAM", *ramPct))
		}
		if pressure == "critical" {
			parts = append(parts, "critical OS pressure")
		}
		cause := strings.Join(parts, ", ")
		if cause == "" {
			cause = "critical memory pressure"
		}
		return wire.LocalModelTelemetryBottleneck{
			Code:     "swap_pressure",
			Severity: severity,
			Summary:  fmt.Sprintf("Severe memory pressure (%s); close memory-heavy apps or lower concurrency.", cause),
			Details:  details,
		}
	}

	if warnPressure && (active || pressure == "warn") {
		severity := "warn"
		if active && ((diskRead != nil && *diskRead >= 100.0) || (state == "generating" && tokS != nil && *tokS < 6.0)) {
			severity = "critical"
		}
		var parts []string
		if swapGiB != nil {
			parts = append(parts, fmt.Sprintf("%.1f GB swap", *swapGiB))
		}
		if ramPct != nil {
			parts = append(parts, fmt.Sprintf("%.0f%% RAM", *ramPct))
		}
		if pressure == "warn" {
			parts = append(parts, "warn OS pressure")
		}
		cause := strings.Join(parts, ", ")
		if cause == "" {
			cause = "elevated memory pressure"
		}
		summary := fmt.Sprintf("Elevated memory pressure (%s); close memory-heavy apps or lower concurrency if speed drops.", cause)
		if severity == "critical" {
			summary = fmt.Sprintf("Memory pressure slowing inference (%s); close memory-heavy apps or lower concurrency.", cause)
		}
		return wire.LocalModelTelemetryBottleneck{
			Code:     "swap_pressure",
			Severity: severity,
			Summary:  summary,
			Details:  details,
		}
	}

	parallel := in.Parallel
	if parallel == 0 {
		parallel = 1
	}
	if queued > 0 && (state == "idle" || in.WaitingOnly > 0 || queued >= parallel) {
		var summary string
		switch {
		case in.WaitingOnly > 0 && in.QueuedOnly > 0:
			summary = fmt.Sprintf("%d requests queued (%d waiting for a slot).", queued, in.WaitingOnly)
		case in.WaitingOnly > 0:
			noun := "requests"
			if in.WaitingOnly == 1 {
				noun = "request"
			}
			summary = fmt.Sprintf("%d %s waiting for a free slot.", in.WaitingOnly, noun)
		default:
			noun := "requests"
			if queued == 1 {
				noun = "request"
			}
			summary = fmt.Sprintf("%d %s queued behind active work.", queued, noun)
		}
		return wire.LocalModelTelemetryBottleneck{
			Code:     "queue_wait",
			Severity: "warn",
			Summary:  summary,
			Details:  details,
		}
	}

	if !active {
		return wire.LocalModelTelemetryBottleneck{
			Code:     "idle",
			Severity: "ok",
			Summary:  "Engine idle and ready.",
			Details:  details,
		}
	}

	if diskRead != nil && *diskRead >= 150.0 &&
		(gpuUtil == nil || *gpuUtil < 65.0) &&
		((state == "generating" && tokS != nil && *tokS < 10.0) ||
			(state == "reading" && prefillTokS != nil && *prefillTokS < 40.0)) {
		gpuPart := ""
		if gpuUtil != nil {
			gpuPart = fmt.Sprintf(", GPU %.0f%%", *gpuUtil)
		}
		return wire.LocalModelTelemetryBottleneck{
			Code:     "ssd_cold_experts",
			Severity: "warn",
			Summary:  fmt.Sprintf("Cold experts streaming from SSD (disk read %.0f MB/s%s); warming cache will speed up replies.", *diskRead, gpuPart),
			Details:  details,
		}
	}

	if state == "reading" && in.PromptTotal >= 4096 &&
		in.PromptTotal >= in.ReusedTokens && (in.PromptTotal-in.ReusedTokens) >= 4096 &&
		float64(in.ReusedTokens) < float64(in.PromptTotal)*0.5 {
		cachedPct := int(math.Round(100.0 * float64(in.ReusedTokens) / float64(in.PromptTotal)))
		return wire.LocalModelTelemetryBottleneck{
			Code:     "cold_prefill",
			Severity: "warn",
			Summary:  fmt.Sprintf("Cold prefill (%d / %d tokens, %d%% cached); prefix cache will be reused on follow-up turns.", in.PromptRead, in.PromptTotal, cachedPct),
			Details:  details,
		}
	}

	var speedPart string
	switch {
	case state == "generating" && tokS != nil:
		speedPart = fmt.Sprintf("Generating at %.1f tok/s", *tokS)
	case state == "reading" && prefillTokS != nil:
		speedPart = fmt.Sprintf("Reading prompt at %.0f tok/s", *prefillTokS)
	case state == "reading":
		speedPart = "Reading prompt"
	default:
		speedPart = "Generating"
	}
	gpuPart := ""
	if gpuUtil != nil {
		gpuPart = fmt.Sprintf(" | GPU %.0f%%", *gpuUtil)
	}
	return wire.LocalModelTelemetryBottleneck{
		Code:     "healthy",
		Severity: "ok",
		Summary:  fmt.Sprintf("%s%s.", speedPart, gpuPart),
		Details:  details,
	}
}

func roundTo(value float64, decimals int) float64 {
	pow := math.Pow(10, float64(decimals))
	return math.Round(value*pow) / pow
}

func roundFloatPtr(value *float64, decimals int) *float64 {
	if value == nil || math.IsNaN(*value) || math.IsInf(*value, 0) {
		return nil
	}
	v := roundTo(*value, decimals)
	return &v
}

func telemetryUint64Ptr(value uint64) *uint64 {
	v := value
	return &v
}

// estimateDarwinMetalBudgetBytes returns macOS Metal's GPU working-set budget
// from iogpu.wired_limit_mb when set, falling back to macOS's standard UMA
// fraction (67% for <= 32 GiB RAM, 75% for > 32 GiB RAM).
func estimateDarwinMetalBudgetBytes(memTotalBytes uint64, wiredLimitMB uint64) uint64 {
	if wiredLimitMB > 0 {
		budget := wiredLimitMB * 1024 * 1024
		if memTotalBytes > 0 && budget > memTotalBytes {
			return memTotalBytes
		}
		return budget
	}
	if memTotalBytes == 0 {
		return 0
	}
	const thirtyTwoGiB = 32 << 30
	if memTotalBytes <= thirtyTwoGiB {
		return uint64(math.Round(float64(memTotalBytes) * 0.67))
	}
	return uint64(math.Round(float64(memTotalBytes) * 0.75))
}
