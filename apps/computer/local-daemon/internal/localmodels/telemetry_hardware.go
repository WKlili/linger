package localmodels

import (
	"math"
	"strings"

	wire "github.com/simplexai-labs/linger/contracts-go/runnergateway"
)

type hardwareProvenance struct {
	gpu    string
	pcie   string
	cpu    string
	memory string
	disk   string
}

func nativeHardwareToWire(hw HardwareSample) (wire.LocalModelTelemetryHardware, hardwareProvenance) {
	gpu := wire.LocalModelTelemetryGpu{
		Name:                 hw.GPU.Name,
		Count:                hw.GPU.Count,
		UtilPct:              hw.GPU.UtilPct,
		MemUsedBytes:         hw.GPU.MemUsedBytes,
		MemTotalBytes:        hw.GPU.MemTotalBytes,
		TempC:                hw.GPU.TempC,
		PowerW:               hw.GPU.PowerW,
		PowerLimitW:          hw.GPU.PowerLimitW,
		WddmSharedSpillBytes: hw.GPU.WddmSharedSpillBytes,
		Note:                 hw.GPU.Note,
	}
	if len(hw.GPU.Devices) > 0 {
		gpu.Gpus = make([]wire.LocalModelTelemetryGpuDevice, 0, len(hw.GPU.Devices))
		for _, dev := range hw.GPU.Devices {
			gpu.Gpus = append(gpu.Gpus, wire.LocalModelTelemetryGpuDevice{
				Index:         dev.Index,
				Name:          dev.Name,
				UtilPct:       dev.UtilPct,
				MemUsedBytes:  dev.MemUsedBytes,
				MemTotalBytes: dev.MemTotalBytes,
				TempC:         dev.TempC,
				PowerW:        dev.PowerW,
				PowerLimitW:   dev.PowerLimitW,
			})
		}
	}

	var pcie *wire.LocalModelTelemetryPcie
	if !hw.UnifiedMemory && hw.PCIe != nil {
		pcie = &wire.LocalModelTelemetryPcie{
			Gen:            hw.PCIe.Gen,
			GenMax:         hw.PCIe.GenMax,
			Width:          hw.PCIe.Width,
			WidthMax:       hw.PCIe.WidthMax,
			RxMbS:          hw.PCIe.RxMbS,
			TxMbS:          hw.PCIe.TxMbS,
			PcieSharePct:   hw.PCIe.PcieSharePct,
			BottleneckCard: hw.PCIe.BottleneckCard,
		}
	}

	pressure := hw.Memory.Pressure
	if pressure == "" {
		pressure = "unknown"
	}

	out := wire.LocalModelTelemetryHardware{
		UnifiedMemory: hw.UnifiedMemory,
		Gpu:           gpu,
		Pcie:          pcie,
		Cpu: wire.LocalModelTelemetryCpu{
			UtilPct:        hw.CPU.UtilPct,
			PhysicalCores:  hw.CPU.PhysicalCores,
			LogicalThreads: hw.CPU.LogicalThreads,
			Name:           hw.CPU.Name,
		},
		Memory: wire.LocalModelTelemetryMemory{
			RamUsedBytes:   hw.Memory.RamUsedBytes,
			RamTotalBytes:  hw.Memory.RamTotalBytes,
			SwapUsedBytes:  hw.Memory.SwapUsedBytes,
			SwapTotalBytes: hw.Memory.SwapTotalBytes,
			Pressure:       pressure,
		},
		Disk: wire.LocalModelTelemetryDisk{
			ReadMbS:  hw.Disk.ReadMbS,
			WriteMbS: hw.Disk.WriteMbS,
		},
	}

	prov := hardwareProvenance{
		gpu:    presenceBasis(gpu.UtilPct != nil || gpu.MemUsedBytes != nil || gpu.MemTotalBytes != nil, "measured"),
		pcie:   presenceBasis(pcie != nil && (pcie.Gen != nil || pcie.Width != nil || pcie.RxMbS != nil), "measured"),
		cpu:    presenceBasis(out.Cpu.UtilPct != nil || out.Cpu.LogicalThreads != nil, "measured"),
		memory: presenceBasis(out.Memory.RamUsedBytes != nil || out.Memory.RamTotalBytes != nil, "measured"),
		disk:   presenceBasis(out.Disk.ReadMbS != nil || out.Disk.WriteMbS != nil, "measured"),
	}
	return out, prov
}

func mergePolyAndNativeHardware(
	poly *PolyStrataMetricsSnapshot,
	hwSample HardwareSample,
	latestHitRatePct *float64,
	latestPcieSharePct *float64,
) (wire.LocalModelTelemetryHardware, hardwareProvenance) {
	base, prov := nativeHardwareToWire(hwSample)

	if poly.Engine != nil {
		if poly.Engine.ExpertSlots != nil {
			base.Gpu.ExpertsCached = telemetryUint64Ptr(uint64(*poly.Engine.ExpertSlots))
		}
		if poly.Engine.ExpertCacheMiB != nil && *poly.Engine.ExpertCacheMiB > 0 {
			b := uint64(math.Round(*poly.Engine.ExpertCacheMiB * 1024 * 1024))
			base.Gpu.ExpertCacheBytes = &b
		}
	}
	if latestHitRatePct != nil {
		base.Gpu.ExpertCacheHitPct = latestHitRatePct
	}

	mergePolyStaticHardware(poly.HardwareStatic, &base)
	if poly.Hardware != nil {
		mergePolyLiveGpuHardware(poly.Hardware, &base.Gpu, &prov)
		mergePolyLivePcieHardware(poly.Hardware, latestPcieSharePct, &base, &prov)
		mergePolyLiveHostHardware(poly.Hardware, &base, &prov)
	}
	return base, prov
}

func mergePolyStaticHardware(st *PolyStrataHardwareStatic, base *wire.LocalModelTelemetryHardware) {
	if st == nil {
		return
	}
	if st.GpuName != "" {
		base.Gpu.Name = st.GpuName
	}
	if st.GpuCount != nil && *st.GpuCount > 0 {
		base.Gpu.Count = uint64(*st.GpuCount)
	}
	if st.GpuVramTotalMB != nil && *st.GpuVramTotalMB > 0 {
		b := uint64(math.Round(*st.GpuVramTotalMB * 1024 * 1024))
		base.Gpu.MemTotalBytes = &b
	}
	if st.GpuNote != "" {
		base.Gpu.Note = st.GpuNote
	}
	if st.CpuName != "" {
		base.Cpu.Name = st.CpuName
	}
	if st.Cores != nil && *st.Cores > 0 {
		base.Cpu.PhysicalCores = telemetryUint64Ptr(uint64(*st.Cores))
	}
	if st.Threads != nil && *st.Threads > 0 {
		base.Cpu.LogicalThreads = telemetryUint64Ptr(uint64(*st.Threads))
	}
}

func mergePolyLiveGpuHardware(phw *PolyStrataHardwareInfo, gpu *wire.LocalModelTelemetryGpu, prov *hardwareProvenance) {
	if phw.GpuUtil != nil {
		gpu.UtilPct = roundFloatPtr(phw.GpuUtil, 1)
		prov.gpu = "live"
	}
	if phw.GpuMemUsed != nil {
		b := uint64(math.Round(*phw.GpuMemUsed))
		gpu.MemUsedBytes = &b
		prov.gpu = "live"
	}
	if phw.GpuMemTotal != nil {
		b := uint64(math.Round(*phw.GpuMemTotal))
		gpu.MemTotalBytes = &b
		prov.gpu = "live"
	}
	if phw.GpuTemp != nil {
		gpu.TempC = roundFloatPtr(phw.GpuTemp, 1)
	}
	if phw.GpuPower != nil {
		gpu.PowerW = roundFloatPtr(phw.GpuPower, 1)
	}
	if phw.GpuPowerLimit != nil {
		gpu.PowerLimitW = roundFloatPtr(phw.GpuPowerLimit, 1)
	}
	if len(phw.Gpus) == 0 {
		return
	}
	gpu.Gpus = make([]wire.LocalModelTelemetryGpuDevice, 0, len(phw.Gpus))
	for _, dev := range phw.Gpus {
		var used, total *uint64
		if dev.MemUsed != nil {
			b := uint64(math.Round(*dev.MemUsed))
			used = &b
		}
		if dev.MemTotal != nil {
			b := uint64(math.Round(*dev.MemTotal))
			total = &b
		}
		gpu.Gpus = append(gpu.Gpus, wire.LocalModelTelemetryGpuDevice{
			Index:         uint64(max(dev.Index, 0)),
			Name:          dev.Name,
			UtilPct:       roundFloatPtr(dev.Util, 1),
			MemUsedBytes:  used,
			MemTotalBytes: total,
			TempC:         roundFloatPtr(dev.Temp, 1),
			PowerW:        roundFloatPtr(dev.Power, 1),
			PowerLimitW:   roundFloatPtr(dev.PowerLimit, 1),
		})
	}
	if gpu.Count == 0 {
		gpu.Count = uint64(len(gpu.Gpus))
	}
}

func mergePolyLivePcieHardware(
	phw *PolyStrataHardwareInfo,
	latestPcieSharePct *float64,
	base *wire.LocalModelTelemetryHardware,
	prov *hardwareProvenance,
) {
	if base.UnifiedMemory {
		base.Pcie = nil
		prov.pcie = "unavailable"
		return
	}
	if phw.GpuPcieGen == nil && phw.GpuPcieWidth == nil && phw.GpuPcieRxMB == nil &&
		phw.GpuPcieTxMB == nil && phw.GpuPcieBottleneck == "" && latestPcieSharePct == nil {
		return
	}
	if base.Pcie == nil {
		base.Pcie = &wire.LocalModelTelemetryPcie{}
	}
	if phw.GpuPcieGen != nil {
		base.Pcie.Gen = telemetryUint64Ptr(uint64(*phw.GpuPcieGen))
	}
	if phw.GpuPcieGenMax != nil {
		base.Pcie.GenMax = telemetryUint64Ptr(uint64(*phw.GpuPcieGenMax))
	}
	if phw.GpuPcieWidth != nil {
		base.Pcie.Width = telemetryUint64Ptr(uint64(*phw.GpuPcieWidth))
	}
	if phw.GpuPcieWidthMax != nil {
		base.Pcie.WidthMax = telemetryUint64Ptr(uint64(*phw.GpuPcieWidthMax))
	}
	if phw.GpuPcieRxMB != nil {
		base.Pcie.RxMbS = roundFloatPtr(phw.GpuPcieRxMB, 2)
	}
	if phw.GpuPcieTxMB != nil {
		base.Pcie.TxMbS = roundFloatPtr(phw.GpuPcieTxMB, 2)
	}
	if phw.GpuPcieBottleneck != "" {
		base.Pcie.BottleneckCard = phw.GpuPcieBottleneck
	}
	if latestPcieSharePct != nil {
		base.Pcie.PcieSharePct = latestPcieSharePct
	}
	prov.pcie = "live"
}

func mergePolyLiveHostHardware(phw *PolyStrataHardwareInfo, base *wire.LocalModelTelemetryHardware, prov *hardwareProvenance) {
	if phw.Cpu != nil {
		base.Cpu.UtilPct = roundFloatPtr(phw.Cpu, 1)
		prov.cpu = "live"
	}
	if phw.RamUsed != nil {
		b := uint64(math.Round(*phw.RamUsed))
		base.Memory.RamUsedBytes = &b
		prov.memory = "live"
	}
	if phw.RamTotal != nil {
		b := uint64(math.Round(*phw.RamTotal))
		base.Memory.RamTotalBytes = &b
		prov.memory = "live"
	}
	if phw.SwapUsed != nil {
		b := uint64(math.Round(*phw.SwapUsed))
		base.Memory.SwapUsedBytes = &b
	}
	if phw.SwapTotal != nil {
		b := uint64(math.Round(*phw.SwapTotal))
		base.Memory.SwapTotalBytes = &b
	}
	if phw.MemoryPressure != "" {
		base.Memory.Pressure = phw.MemoryPressure
	}
	if phw.DiskReadMB != nil {
		base.Disk.ReadMbS = roundFloatPtr(phw.DiskReadMB, 2)
		prov.disk = "live"
	}
	if phw.DiskWriteMB != nil {
		base.Disk.WriteMbS = roundFloatPtr(phw.DiskWriteMB, 2)
		prov.disk = "live"
	}
}

func computePolyContextFill(engineState string, maxContext uint64, poly *PolyStrataMetricsSnapshot) wire.LocalModelTelemetryContextFill {
	var cached, reading, answer uint64
	source := "none"

	if (engineState == "reading" || engineState == "generating") && poly.Live != nil {
		source = "live"
		p := int64PtrVal(poly.Live.PromptTokens)
		if p == 0 {
			p = int64PtrVal(poly.Live.PromptTotal)
		}
		reused := int64PtrVal(poly.Live.Reused)
		cached = min(reused, p)
		if engineState == "generating" {
			reading = p - cached
			answer = int64PtrVal(poly.Live.Generated)
		} else {
			promptRead := int64PtrVal(poly.Live.PromptRead)
			var deltaRead uint64
			if promptRead > cached {
				deltaRead = promptRead - cached
			}
			reading = min(deltaRead, p-cached)
			answer = 0
		}
	} else if len(poly.Requests) > 0 {
		last := poly.Requests[0]
		sameGen := true
		if poly.Engine != nil && poly.Engine.Gen != nil && last.Gen != nil {
			sameGen = *poly.Engine.Gen == *last.Gen
		}
		if sameGen {
			p := int64PtrVal(last.PromptTokens)
			if p == 0 {
				p = int64PtrVal(last.PromptTotal)
			}
			out := int64PtrVal(last.OutputTokens)
			if out == 0 {
				out = int64PtrVal(last.EngineGenerated)
			}
			if p+out > 0 {
				cached = p + out
				source = "last_request"
			}
		}
	}

	return finalizeContextFill(maxContext, cached, reading, answer, source)
}

func computeLlamaContextFill(maxContext uint64, slots *EngineSlotsSnapshot, metrics *EngineMetricsSnapshot) wire.LocalModelTelemetryContextFill {
	if slots != nil && len(slots.Slots) > 0 {
		var chosen *EngineSlotSnapshot
		for i := range slots.Slots {
			if slots.Slots[i].IsProcessing {
				chosen = &slots.Slots[i]
				break
			}
		}
		if chosen == nil {
			chosen = &slots.Slots[0]
		}
		total := maxContext
		if chosen.NCtx != nil && *chosen.NCtx > 0 {
			total = uint64(*chosen.NCtx)
		}
		var cached, reading, answer uint64
		if chosen.NCached != nil && *chosen.NCached > 0 {
			cached = uint64(*chosen.NCached)
		}
		if chosen.NDecoded != nil && *chosen.NDecoded > 0 {
			answer = uint64(*chosen.NDecoded)
		}
		if chosen.NPast != nil && *chosen.NPast > 0 {
			past := uint64(*chosen.NPast)
			if past > cached+answer {
				reading = past - cached - answer
			}
		} else if chosen.NPrompt != nil && *chosen.NPrompt > 0 {
			prompt := uint64(*chosen.NPrompt)
			if prompt > cached {
				reading = prompt - cached
			}
		}
		if total > 0 {
			return finalizeContextFill(total, cached, reading, answer, "slots")
		}
	}
	if maxContext > 0 && metrics != nil && metrics.KVCacheUsageRatio != nil && *metrics.KVCacheUsageRatio >= 0 {
		ratio := math.Min(1.0, *metrics.KVCacheUsageRatio)
		cached := uint64(math.Round(float64(maxContext) * ratio))
		return finalizeContextFill(maxContext, cached, 0, 0, "slots")
	}
	return finalizeContextFill(maxContext, 0, 0, 0, "none")
}

func finalizeContextFill(total, cached, reading, answer uint64, source string) wire.LocalModelTelemetryContextFill {
	used := cached + reading + answer
	if total > 0 && used > total {
		// Clamp segments proportionally so cached + reading + answer <= total.
		excess := used - total
		if answer >= excess {
			answer -= excess
		} else {
			excess -= answer
			answer = 0
			if reading >= excess {
				reading -= excess
			} else {
				excess -= reading
				reading = 0
				if cached >= excess {
					cached -= excess
				} else {
					cached = 0
				}
			}
		}
		used = cached + reading + answer
	}
	var free uint64
	var utilPct float64
	if total > 0 {
		if total > used {
			free = total - used
		}
		utilPct = roundTo(math.Min(100, 100.0*float64(used)/float64(total)), 1)
	}
	return wire.LocalModelTelemetryContextFill{
		TotalTokens:    total,
		CachedTokens:   cached,
		ReadingTokens:  reading,
		AnswerTokens:   answer,
		FreeTokens:     free,
		UtilizationPct: utilPct,
		Source:         source,
	}
}

func collectLoadedModels(
	libSnap *wire.LocalModelsSnapshot,
	speechSnap *wire.LocalSpeechSnapshot,
	ttsSnap *wire.LocalTtsSnapshot,
	scraped []EngineModelTelemetry,
) []wire.LocalModelTelemetryLoadedModel {
	items := make([]wire.LocalModelTelemetryLoadedModel, 0, 4)
	seen := make(map[string]struct{})

	items = appendLibraryLoadedModels(items, seen, libSnap)
	items = appendScrapedLoadedModels(items, seen, scraped)
	items = appendSpeechLoadedModels(items, seen, speechSnap)
	items = appendTtsLoadedModels(items, seen, ttsSnap)

	if len(items) > 64 {
		items = items[:64]
	}
	return items
}

func appendLibraryLoadedModels(
	items []wire.LocalModelTelemetryLoadedModel,
	seen map[string]struct{},
	libSnap *wire.LocalModelsSnapshot,
) []wire.LocalModelTelemetryLoadedModel {
	if libSnap == nil {
		return items
	}
	for _, m := range libSnap.Models {
		if m.State != "loaded" && m.State != "loading" {
			continue
		}
		key := "llm:" + m.ID
		if _, ok := seen[key]; ok {
			continue
		}
		seen[key] = struct{}{}
		var memBytes *uint64
		if m.MemoryBytes > 0 {
			b := m.MemoryBytes
			memBytes = &b
		}
		items = append(items, wire.LocalModelTelemetryLoadedModel{
			ID:          sanitizeShortTelemetryString(m.ID, maxEngineTelemetryShortString),
			Name:        sanitizeShortTelemetryString(firstNonEmpty(m.DisplayName, m.Name, m.ID), maxEngineTelemetryShortString),
			Role:        "llm",
			Engine:      normalizeTelemetryEngineKind(m.Engine),
			State:       m.State,
			MemoryBytes: memBytes,
		})
	}
	return items
}

func appendScrapedLoadedModels(
	items []wire.LocalModelTelemetryLoadedModel,
	seen map[string]struct{},
	scraped []EngineModelTelemetry,
) []wire.LocalModelTelemetryLoadedModel {
	for _, s := range scraped {
		key := "llm:" + s.ID
		if _, ok := seen[key]; ok {
			continue
		}
		seen[key] = struct{}{}
		var activeReqs *uint64
		if s.Slots != nil {
			b := uint64(max(s.Slots.BusySlots, 0))
			activeReqs = &b
		} else if s.PolyStrata != nil && s.PolyStrata.Live != nil && s.PolyStrata.Live.Running != nil {
			b := uint64(max(*s.PolyStrata.Live.Running, 0))
			activeReqs = &b
		}
		items = append(items, wire.LocalModelTelemetryLoadedModel{
			ID:             sanitizeShortTelemetryString(s.ID, maxEngineTelemetryShortString),
			Name:           sanitizeShortTelemetryString(firstNonEmpty(s.DisplayName, s.ID), maxEngineTelemetryShortString),
			Role:           "llm",
			Engine:         normalizeTelemetryEngineKind(s.Engine),
			State:          "loaded",
			ActiveRequests: activeReqs,
		})
	}
	return items
}

func appendSpeechLoadedModels(
	items []wire.LocalModelTelemetryLoadedModel,
	seen map[string]struct{},
	speechSnap *wire.LocalSpeechSnapshot,
) []wire.LocalModelTelemetryLoadedModel {
	if speechSnap == nil || !speechSnap.Available {
		return items
	}
	for _, m := range speechSnap.Models {
		if m.State != "loaded" && m.State != "loading" {
			continue
		}
		key := "asr:" + m.ID
		if _, ok := seen[key]; ok {
			continue
		}
		seen[key] = struct{}{}
		var memBytes *uint64
		if speechSnap.Runtime != nil && speechSnap.Runtime.ActiveModel == m.ID {
			total := speechSnap.Runtime.VramUsedBytes + speechSnap.Runtime.RamUsedBytes
			if total > 0 {
				memBytes = &total
			}
		}
		items = append(items, wire.LocalModelTelemetryLoadedModel{
			ID:          sanitizeShortTelemetryString(m.ID, maxEngineTelemetryShortString),
			Name:        sanitizeShortTelemetryString(firstNonEmpty(m.Name, m.ID), maxEngineTelemetryShortString),
			Role:        "asr",
			Engine:      sanitizeShortTelemetryString(m.Engine, 64),
			State:       m.State,
			MemoryBytes: memBytes,
		})
	}
	return items
}

func appendTtsLoadedModels(
	items []wire.LocalModelTelemetryLoadedModel,
	seen map[string]struct{},
	ttsSnap *wire.LocalTtsSnapshot,
) []wire.LocalModelTelemetryLoadedModel {
	if ttsSnap == nil || !ttsSnap.Available {
		return items
	}
	for _, m := range ttsSnap.Models {
		if m.State != "loaded" && m.State != "loading" {
			continue
		}
		key := "tts:" + m.ID
		if _, ok := seen[key]; ok {
			continue
		}
		seen[key] = struct{}{}
		var memBytes *uint64
		var activeReqs *uint64
		if ttsSnap.Runtime != nil && ttsSnap.Runtime.ActiveModel == m.ID {
			total := ttsSnap.Runtime.VramUsedBytes + ttsSnap.Runtime.RamUsedBytes
			if total > 0 {
				memBytes = &total
			}
			activeReqs = telemetryUint64Ptr(ttsSnap.Runtime.ActiveSessions)
		}
		items = append(items, wire.LocalModelTelemetryLoadedModel{
			ID:             sanitizeShortTelemetryString(m.ID, maxEngineTelemetryShortString),
			Name:           sanitizeShortTelemetryString(firstNonEmpty(m.Name, m.ID), maxEngineTelemetryShortString),
			Role:           "tts",
			Engine:         sanitizeShortTelemetryString(m.Engine, 64),
			State:          m.State,
			MemoryBytes:    memBytes,
			ActiveRequests: activeReqs,
		})
	}
	return items
}

func findLibraryModel(snap *wire.LocalModelsSnapshot, id string) *wire.LocalModel {
	if snap == nil || id == "" {
		return nil
	}
	for i := range snap.Models {
		if snap.Models[i].ID == id {
			return &snap.Models[i]
		}
	}
	return nil
}

func findFirstLoadedLibraryModel(snap *wire.LocalModelsSnapshot) *wire.LocalModel {
	if snap == nil {
		return nil
	}
	for i := range snap.Models {
		if snap.Models[i].State == "loaded" {
			return &snap.Models[i]
		}
	}
	return nil
}

func libDisplayName(m *wire.LocalModel) string {
	if m == nil {
		return ""
	}
	return firstNonEmpty(m.DisplayName, m.Name)
}

func libQuant(m *wire.LocalModel) string {
	if m == nil {
		return ""
	}
	return m.Quant
}

func resolveModelFootprintBytes(libModel *wire.LocalModel, gpuMemUsed *uint64) uint64 {
	if libModel != nil && libModel.MemoryBytes > 0 {
		return libModel.MemoryBytes
	}
	if gpuMemUsed != nil && *gpuMemUsed > 0 {
		return *gpuMemUsed
	}
	return 0
}

func selectPrimaryEngineModel(models []EngineModelTelemetry) *EngineModelTelemetry {
	if len(models) == 0 {
		return nil
	}
	for i := range models {
		if models[i].PolyStrata != nil && models[i].PolyStrata.Live != nil &&
			(models[i].PolyStrata.Live.State == "generating" || models[i].PolyStrata.Live.State == "reading") {
			return &models[i]
		}
	}
	for i := range models {
		if models[i].Slots != nil && models[i].Slots.BusySlots > 0 {
			return &models[i]
		}
	}
	for i := range models {
		if models[i].PolyStrata != nil {
			return &models[i]
		}
	}
	for i := range models {
		if models[i].MetricsAvailable || models[i].SlotsAvailable {
			return &models[i]
		}
	}
	return &models[0]
}

func normalizeTelemetryEngineKind(raw string) string {
	switch strings.ToLower(strings.TrimSpace(raw)) {
	case "polystrata", "strata-poly":
		return "polystrata"
	case "llama.cpp", "llamacpp", "llama-cpp", "llama":
		return "llama.cpp"
	case "strata":
		return "strata"
	case "splash":
		return "splash"
	case "mlx", "mlx-lm":
		return "mlx"
	default:
		return "unknown"
	}
}

func presenceBasis(present bool, basis string) string {
	if present {
		return basis
	}
	return "unavailable"
}

func updateMinMax(curMin, curMax *float64, value float64) (*float64, *float64) {
	if value <= 0 || math.IsNaN(value) || math.IsInf(value, 0) {
		return curMin, curMax
	}
	if curMin == nil || value < *curMin {
		v := value
		curMin = &v
	}
	if curMax == nil || value > *curMax {
		v := value
		curMax = &v
	}
	return curMin, curMax
}

func int64PtrVal(v *int64) uint64 {
	if v == nil || *v < 0 {
		return 0
	}
	return uint64(*v)
}

func int64PtrToUint64Ptr(v *int64) *uint64 {
	if v == nil || *v < 0 {
		return nil
	}
	u := uint64(*v)
	return &u
}

func (c *TelemetryCollector) updateWorkingAveragesLocked(working bool, gpu *wire.LocalModelTelemetryGpu) {
	if working {
		if gpu.TempC != nil {
			c.workingTempSum += *gpu.TempC
			c.workingTempCount++
		}
		if gpu.PowerW != nil {
			c.workingPowerSum += *gpu.PowerW
			c.workingPowerCount++
		}
	}
	if c.workingTempCount > 0 {
		avg := roundTo(c.workingTempSum/float64(c.workingTempCount), 1)
		gpu.TempWorkingAvgC = &avg
	}
	if c.workingPowerCount > 0 {
		avg := roundTo(c.workingPowerSum/float64(c.workingPowerCount), 1)
		gpu.PowerWorkingAvgW = &avg
	}
}

func (c *TelemetryCollector) pushHardwareHistoryLocked(decodeTokS, prefillTokS *float64, hw wire.LocalModelTelemetryHardware) {
	var vramBytes, ramBytes, pcieRx *float64
	if hw.Gpu.MemUsedBytes != nil {
		v := float64(*hw.Gpu.MemUsedBytes)
		vramBytes = &v
	}
	if hw.Memory.RamUsedBytes != nil {
		v := float64(*hw.Memory.RamUsedBytes)
		ramBytes = &v
	}
	if hw.Pcie != nil {
		pcieRx = hw.Pcie.RxMbS
	}
	c.history.push(
		decodeTokS,
		prefillTokS,
		hw.Gpu.UtilPct,
		vramBytes,
		hw.Gpu.TempC,
		hw.Gpu.PowerW,
		pcieRx,
		hw.Cpu.UtilPct,
		hw.Disk.ReadMbS,
		ramBytes,
	)
}

func firstNonEmpty(values ...string) string {
	for _, v := range values {
		if trimmed := strings.TrimSpace(v); trimmed != "" {
			return trimmed
		}
	}
	return ""
}
