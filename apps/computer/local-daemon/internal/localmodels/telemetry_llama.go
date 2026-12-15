package localmodels

import (
	"math"
	"time"

	wire "github.com/simplexai-labs/linger/contracts-go/runnergateway"
)

type llamaDeltaBaseline struct {
	modelID              string
	promptTokens         float64
	promptSeconds        float64
	predictedTokens      float64
	predictedSeconds     float64
	hasPromptBaseline    bool
	hasPredictedBaseline bool
	observedAt           time.Time
}

type llamaMetricsSummary struct {
	totals         wire.LocalModelTelemetrySessionTotals
	decodeNow      *float64
	decodeAvg      *float64
	prefillNow     *float64
	prefillAvg     *float64
	queuedRequests uint64
	processingReqs float64
}

func (c *TelemetryCollector) assembleGenericSnapshotLocked(
	now time.Time,
	model *EngineModelTelemetry,
	hwSample HardwareSample,
	libSnap *wire.LocalModelsSnapshot,
	speechSnap *wire.LocalSpeechSnapshot,
	ttsSnap *wire.LocalTtsSnapshot,
	scrapedModels []EngineModelTelemetry,
) wire.LocalModelTelemetrySnapshot {
	hardware, hwProv := nativeHardwareToWire(hwSample)
	loadedModels := collectLoadedModels(libSnap, speechSnap, ttsSnap, scrapedModels)
	if model == nil {
		return c.assembleIdleOrUnloadedSnapshotLocked(now, hardware, hwProv, libSnap, loadedModels)
	}

	libModel := findLibraryModel(libSnap, model.ID)
	contextTokens := resolveLlamaContextTokens(model, libModel)
	if c.activeModelID != model.ID || c.llamaDelta.modelID != model.ID {
		c.resetLlamaModelStateLocked(model.ID)
	}

	metricsSummary := c.computeLlamaMetricsLocked(now, model.Metrics)
	totalSlots, activeSlots, activeSlot, decodeNow, prefillNow := c.inspectLlamaSlotsLocked(
		model.Slots,
		metricsSummary.decodeNow,
		metricsSummary.prefillNow,
	)
	engineState, decodeNow, prefillNow := c.resolveLlamaEngineStateAndSpeedLocked(
		decodeNow,
		prefillNow,
		metricsSummary.decodeAvg,
		metricsSummary.prefillAvg,
		activeSlot,
		metricsSummary.processingReqs,
	)

	totals := metricsSummary.totals
	if totals.ReusedTokens > 0 && metricsSummary.prefillAvg != nil && *metricsSummary.prefillAvg > 0 {
		saved := roundTo(float64(totals.ReusedTokens)/(*metricsSummary.prefillAvg), 1)
		totals.EstimatedTimeSavedS = &saved
	}

	activeModel, promptRead, promptTotal, reusedTokens := buildLlamaActiveModel(
		model,
		libModel,
		contextTokens,
		totalSlots,
		activeSlots,
		metricsSummary.queuedRequests,
		activeSlot,
	)
	contextFill := computeLlamaContextFill(contextTokens, model.Slots, model.Metrics)
	c.updateWorkingAveragesLocked(engineState == "reading" || engineState == "generating", &hardware.Gpu)

	ceilingGBs := LookupMemoryBandwidthCeilingGBs(hardware.Gpu.Name, hardware.Cpu.Name)
	footprintBytes := resolveModelFootprintBytes(libModel, hardware.Gpu.MemUsedBytes)
	effBW, bwPct := EstimateEffectiveBandwidth(decodeNow, footprintBytes, ceilingGBs)

	speed := wire.LocalModelTelemetrySpeed{
		DecodeNowTokS:             decodeNow,
		DecodeAvgTokS:             metricsSummary.decodeAvg,
		DecodeMinTokS:             roundFloatPtr(c.decodeMin, 1),
		DecodeMaxTokS:             roundFloatPtr(c.decodeMax, 1),
		PrefillNowTokS:            prefillNow,
		PrefillAvgTokS:            metricsSummary.prefillAvg,
		PrefillMinTokS:            roundFloatPtr(c.prefillMin, 1),
		PrefillMaxTokS:            roundFloatPtr(c.prefillMax, 1),
		EffectiveBandwidthGbS:     effBW,
		MemoryBandwidthCeilingGbS: roundFloatPtr(ceilingGBs, 1),
		BandwidthUtilizationPct:   bwPct,
	}

	var histDecode, histPrefill *float64
	if engineState == "generating" {
		histDecode = decodeNow
	}
	if engineState == "reading" {
		histPrefill = prefillNow
	}
	c.pushHardwareHistoryLocked(histDecode, histPrefill, hardware)

	var parallel uint64
	if totalSlots != nil {
		parallel = *totalSlots
	}
	bottleneck := DiagnoseBottleneck(BottleneckInput{
		EngineState:    engineState,
		SwapUsedBytes:  hardware.Memory.SwapUsedBytes,
		RamUsedBytes:   hardware.Memory.RamUsedBytes,
		RamTotalBytes:  hardware.Memory.RamTotalBytes,
		MemoryPressure: hardware.Memory.Pressure,
		DiskReadMbS:    hardware.Disk.ReadMbS,
		GpuUtilPct:     hardware.Gpu.UtilPct,
		DecodeTokS:     decodeNow,
		PrefillTokS:    prefillNow,
		PromptRead:     promptRead,
		PromptTotal:    promptTotal,
		ReusedTokens:   reusedTokens,
		QueuedOnly:     metricsSummary.queuedRequests,
		Parallel:       parallel,
	})

	return wire.LocalModelTelemetrySnapshot{
		SchemaVersion:  "2.0",
		ObservedAt:     now.Format(time.RFC3339Nano),
		Computer:       c.computerMeta(now),
		EngineState:    engineState,
		ActiveModel:    activeModel,
		LoadedModels:   loadedModels,
		Speed:          speed,
		SessionTotals:  totals,
		ContextFill:    contextFill,
		Hardware:       hardware,
		Bottleneck:     bottleneck,
		History:        ringToWireHistory(&c.history),
		RecentRequests: []wire.LocalModelTelemetryRecentRequest{},
		Provenance:     buildLlamaProvenance(model, engineState, decodeNow, prefillNow, contextFill, hwProv),
	}
}

func (c *TelemetryCollector) assembleIdleOrUnloadedSnapshotLocked(
	now time.Time,
	hardware wire.LocalModelTelemetryHardware,
	hwProv hardwareProvenance,
	libSnap *wire.LocalModelsSnapshot,
	loadedModels []wire.LocalModelTelemetryLoadedModel,
) wire.LocalModelTelemetrySnapshot {
	c.pushHardwareHistoryLocked(nil, nil, hardware)
	ceilingGBs := LookupMemoryBandwidthCeilingGBs(hardware.Gpu.Name, hardware.Cpu.Name)

	engineState := "unloaded"
	engineProv := "unavailable"
	var activeModel *wire.LocalModelTelemetryActiveModel
	contextFill := wire.LocalModelTelemetryContextFill{Source: "none"}

	// Surface a loaded LLM from the cached Library snapshot when runtime-index has not been scraped yet.
	if libLoaded := findFirstLoadedLibraryModel(libSnap); libLoaded != nil {
		engineState = "idle"
		engineProv = "measured"
		libID := sanitizeShortTelemetryString(libLoaded.ID, maxEngineTelemetryShortString)
		libDisplay := sanitizeShortTelemetryString(libLoaded.DisplayName, maxEngineTelemetryShortString)
		libName := sanitizeShortTelemetryString(firstNonEmpty(libDisplay, libLoaded.Name, libID), maxEngineTelemetryShortString)
		activeModel = &wire.LocalModelTelemetryActiveModel{
			ID:             libID,
			Name:           libName,
			DisplayName:    libDisplay,
			Quant:          sanitizeShortTelemetryString(libLoaded.Quant, 64),
			Engine:         normalizeTelemetryEngineKind(libLoaded.Engine),
			ContextTokens:  libLoaded.ContextTokens,
			QueuedRequests: 0,
		}
		contextFill.TotalTokens = libLoaded.ContextTokens
		contextFill.FreeTokens = libLoaded.ContextTokens
	}

	bottleneck := DiagnoseBottleneck(BottleneckInput{
		EngineState:    engineState,
		SwapUsedBytes:  hardware.Memory.SwapUsedBytes,
		RamUsedBytes:   hardware.Memory.RamUsedBytes,
		RamTotalBytes:  hardware.Memory.RamTotalBytes,
		MemoryPressure: hardware.Memory.Pressure,
		DiskReadMbS:    hardware.Disk.ReadMbS,
		GpuUtilPct:     hardware.Gpu.UtilPct,
	})

	return wire.LocalModelTelemetrySnapshot{
		SchemaVersion: "2.0",
		ObservedAt:    now.Format(time.RFC3339Nano),
		Computer:      c.computerMeta(now),
		EngineState:   engineState,
		ActiveModel:   activeModel,
		LoadedModels:  loadedModels,
		Speed: wire.LocalModelTelemetrySpeed{
			MemoryBandwidthCeilingGbS: roundFloatPtr(ceilingGBs, 1),
		},
		SessionTotals: wire.LocalModelTelemetrySessionTotals{
			SinceUnixMs: telemetryUint64Ptr(c.sessionSinceUnixMs),
		},
		ContextFill:    contextFill,
		Hardware:       hardware,
		Bottleneck:     bottleneck,
		History:        ringToWireHistory(&c.history),
		RecentRequests: []wire.LocalModelTelemetryRecentRequest{},
		Provenance: wire.LocalModelTelemetryProvenance{
			Engine:      engineProv,
			Speed:       "unavailable",
			ContextFill: "unavailable",
			Gpu:         hwProv.gpu,
			Pcie:        hwProv.pcie,
			Cpu:         hwProv.cpu,
			Memory:      hwProv.memory,
			Disk:        hwProv.disk,
			Requests:    "unavailable",
		},
	}
}

func (c *TelemetryCollector) resetLlamaModelStateLocked(modelID string) {
	c.activeModelID = modelID
	c.llamaDelta = llamaDeltaBaseline{modelID: modelID}
	c.decodeMin, c.decodeMax = nil, nil
	c.prefillMin, c.prefillMax = nil, nil
	c.lastDecodeNow, c.lastPrefillNow = nil, nil
	c.workingTempSum, c.workingTempCount = 0, 0
	c.workingPowerSum, c.workingPowerCount = 0, 0
}

func (c *TelemetryCollector) computeLlamaMetricsLocked(now time.Time, m *EngineMetricsSnapshot) llamaMetricsSummary {
	out := llamaMetricsSummary{
		totals: wire.LocalModelTelemetrySessionTotals{
			SinceUnixMs: telemetryUint64Ptr(c.sessionSinceUnixMs),
		},
	}
	if m == nil {
		return out
	}

	if m.RequestsDeferred != nil && *m.RequestsDeferred > 0 {
		out.queuedRequests = uint64(*m.RequestsDeferred)
	}
	if m.RequestsProcessing != nil && *m.RequestsProcessing > 0 {
		out.processingReqs = *m.RequestsProcessing
	}

	// llama-server's prompt_tokens_total counts evaluated (non-cached) tokens only;
	// total prompt tokens = evaluated + cached, while prefillAvg stays over evaluated tokens.
	var processedPromptTokens uint64
	if m.PromptTokensTotal != nil && *m.PromptTokensTotal >= 0 {
		processedPromptTokens = uint64(*m.PromptTokensTotal)
	}
	if m.PromptTokensCachedTotal != nil && *m.PromptTokensCachedTotal >= 0 {
		out.totals.ReusedTokens = uint64(*m.PromptTokensCachedTotal)
	}
	out.totals.PromptTokens = processedPromptTokens + out.totals.ReusedTokens
	if m.TokensPredictedTotal != nil && *m.TokensPredictedTotal >= 0 {
		out.totals.OutputTokens = uint64(*m.TokensPredictedTotal)
	}
	if m.PromptSecondsTotal != nil && *m.PromptSecondsTotal >= 0 {
		out.totals.PromptMs = roundTo(*m.PromptSecondsTotal*1000.0, 1)
	}
	if m.TokensPredictedSecondsTotal != nil && *m.TokensPredictedSecondsTotal >= 0 {
		out.totals.DecodeMs = roundTo(*m.TokensPredictedSecondsTotal*1000.0, 1)
	}
	if out.totals.PromptTokens > 0 && out.totals.ReusedTokens > 0 {
		pct := roundTo(math.Min(100, 100.0*float64(out.totals.ReusedTokens)/float64(out.totals.PromptTokens)), 1)
		out.totals.PromptReusedPct = &pct
	}

	if m.TokensPredictedTotal != nil && m.TokensPredictedSecondsTotal != nil && *m.TokensPredictedTotal > 0 && *m.TokensPredictedSecondsTotal > 0 {
		v := roundTo(*m.TokensPredictedTotal/(*m.TokensPredictedSecondsTotal), 1)
		out.decodeAvg = &v
	} else if m.PredictedTokensSeconds != nil && *m.PredictedTokensSeconds > 0 {
		v := roundTo(*m.PredictedTokensSeconds, 1)
		out.decodeAvg = &v
	}
	if m.PromptTokensTotal != nil && m.PromptSecondsTotal != nil && *m.PromptTokensTotal > 0 && *m.PromptSecondsTotal > 0 {
		v := roundTo(*m.PromptTokensTotal/(*m.PromptSecondsTotal), 1)
		out.prefillAvg = &v
	} else if m.PromptTokensSeconds != nil && *m.PromptTokensSeconds > 0 {
		v := roundTo(*m.PromptTokensSeconds, 1)
		out.prefillAvg = &v
	}

	if m.TokensPredictedTotal != nil && m.TokensPredictedSecondsTotal != nil {
		if c.llamaDelta.hasPredictedBaseline {
			dTok := *m.TokensPredictedTotal - c.llamaDelta.predictedTokens
			dSec := *m.TokensPredictedSecondsTotal - c.llamaDelta.predictedSeconds
			if dTok > 0 && dSec > 0.001 {
				v := roundTo(dTok/dSec, 1)
				out.decodeNow = &v
				c.lastDecodeNow = &v
				c.decodeMin, c.decodeMax = updateMinMax(c.decodeMin, c.decodeMax, v)
			}
		}
		c.llamaDelta.predictedTokens = *m.TokensPredictedTotal
		c.llamaDelta.predictedSeconds = *m.TokensPredictedSecondsTotal
		c.llamaDelta.hasPredictedBaseline = true
	}
	if m.PromptTokensTotal != nil && m.PromptSecondsTotal != nil {
		if c.llamaDelta.hasPromptBaseline {
			dTok := *m.PromptTokensTotal - c.llamaDelta.promptTokens
			dSec := *m.PromptSecondsTotal - c.llamaDelta.promptSeconds
			if dTok > 0 && dSec > 0.001 {
				v := roundTo(dTok/dSec, 1)
				out.prefillNow = &v
				c.lastPrefillNow = &v
				c.prefillMin, c.prefillMax = updateMinMax(c.prefillMin, c.prefillMax, v)
			}
		}
		c.llamaDelta.promptTokens = *m.PromptTokensTotal
		c.llamaDelta.promptSeconds = *m.PromptSecondsTotal
		c.llamaDelta.hasPromptBaseline = true
	}
	c.llamaDelta.observedAt = now
	return out
}

func (c *TelemetryCollector) inspectLlamaSlotsLocked(
	slots *EngineSlotsSnapshot,
	decodeNow *float64,
	prefillNow *float64,
) (*uint64, *uint64, *EngineSlotSnapshot, *float64, *float64) {
	if slots == nil {
		return nil, nil, nil, decodeNow, prefillNow
	}
	totalSlots := telemetryUint64Ptr(uint64(max(slots.TotalSlots, 0)))
	activeSlots := telemetryUint64Ptr(uint64(max(slots.BusySlots, 0)))
	var activeSlot *EngineSlotSnapshot
	for i := range slots.Slots {
		s := &slots.Slots[i]
		if !s.IsProcessing {
			continue
		}
		activeSlot = s
		if decodeNow == nil && s.Timings != nil && s.Timings.PredictedPerSecond != nil && *s.Timings.PredictedPerSecond > 0 {
			v := roundTo(*s.Timings.PredictedPerSecond, 1)
			decodeNow = &v
			c.decodeMin, c.decodeMax = updateMinMax(c.decodeMin, c.decodeMax, v)
		}
		if prefillNow == nil && s.Timings != nil && s.Timings.PromptPerSecond != nil && *s.Timings.PromptPerSecond > 0 {
			v := roundTo(*s.Timings.PromptPerSecond, 1)
			prefillNow = &v
			c.prefillMin, c.prefillMax = updateMinMax(c.prefillMin, c.prefillMax, v)
		}
		break
	}
	return totalSlots, activeSlots, activeSlot, decodeNow, prefillNow
}

func (c *TelemetryCollector) resolveLlamaEngineStateAndSpeedLocked(
	decodeNow *float64,
	prefillNow *float64,
	decodeAvg *float64,
	prefillAvg *float64,
	activeSlot *EngineSlotSnapshot,
	processingReqs float64,
) (string, *float64, *float64) {
	engineState := "idle"
	if decodeNow != nil && *decodeNow > 0 {
		engineState = "generating"
	} else if activeSlot != nil {
		if activeSlot.NDecoded != nil && *activeSlot.NDecoded > 0 {
			engineState = "generating"
		} else {
			engineState = "reading"
		}
	} else if processingReqs > 0 {
		engineState = "reading"
	}

	if decodeNow == nil {
		if engineState == "generating" && c.lastDecodeNow != nil {
			decodeNow = c.lastDecodeNow
		} else if decodeAvg != nil {
			decodeNow = decodeAvg
		}
	}
	if prefillNow == nil {
		if (engineState == "reading" || engineState == "generating") && c.lastPrefillNow != nil {
			prefillNow = c.lastPrefillNow
		} else if prefillAvg != nil {
			prefillNow = prefillAvg
		}
	}
	return engineState, decodeNow, prefillNow
}

func resolveLlamaContextTokens(model *EngineModelTelemetry, libModel *wire.LocalModel) uint64 {
	if model.ContextTokens > 0 {
		return model.ContextTokens
	}
	if libModel != nil && libModel.ContextTokens > 0 {
		return libModel.ContextTokens
	}
	if model.Slots != nil {
		for _, slot := range model.Slots.Slots {
			if slot.NCtx != nil && *slot.NCtx > 0 {
				return uint64(*slot.NCtx)
			}
		}
	}
	return 0
}

func buildLlamaActiveModel(
	model *EngineModelTelemetry,
	libModel *wire.LocalModel,
	contextTokens uint64,
	totalSlots *uint64,
	activeSlots *uint64,
	queuedRequests uint64,
	activeSlot *EngineSlotSnapshot,
) (*wire.LocalModelTelemetryActiveModel, uint64, uint64, uint64) {
	modelID := sanitizeShortTelemetryString(model.ID, maxEngineTelemetryShortString)
	displayName := sanitizeShortTelemetryString(firstNonEmpty(model.DisplayName, libDisplayName(libModel)), maxEngineTelemetryShortString)
	quant := sanitizeShortTelemetryString(firstNonEmpty(model.Quant, libQuant(libModel)), 64)
	modelName := sanitizeShortTelemetryString(firstNonEmpty(displayName, modelID), maxEngineTelemetryShortString)

	activeModel := &wire.LocalModelTelemetryActiveModel{
		ID:             modelID,
		Name:           modelName,
		DisplayName:    displayName,
		Quant:          quant,
		Engine:         normalizeTelemetryEngineKind(model.Engine),
		ContextTokens:  contextTokens,
		TotalSlots:     totalSlots,
		ActiveSlots:    activeSlots,
		QueuedRequests: queuedRequests,
	}
	var promptRead, promptTotal, reusedTokens uint64
	if activeSlot != nil {
		if activeSlot.NPrompt != nil && *activeSlot.NPrompt >= 0 {
			promptTotal = uint64(*activeSlot.NPrompt)
			activeModel.PromptTokens = telemetryUint64Ptr(promptTotal)
			activeModel.PromptTotal = telemetryUint64Ptr(promptTotal)
		}
		if activeSlot.NCached != nil && *activeSlot.NCached >= 0 {
			reusedTokens = uint64(*activeSlot.NCached)
			activeModel.ReusedTokens = telemetryUint64Ptr(reusedTokens)
		}
		if activeSlot.NPast != nil && *activeSlot.NPast >= 0 {
			promptRead = uint64(*activeSlot.NPast)
			activeModel.PromptRead = telemetryUint64Ptr(promptRead)
		}
		if activeSlot.NDecoded != nil && *activeSlot.NDecoded >= 0 {
			activeModel.GeneratedTokens = telemetryUint64Ptr(uint64(*activeSlot.NDecoded))
		}
	}
	return activeModel, promptRead, promptTotal, reusedTokens
}

func buildLlamaProvenance(
	model *EngineModelTelemetry,
	engineState string,
	decodeNow *float64,
	prefillNow *float64,
	contextFill wire.LocalModelTelemetryContextFill,
	hwProv hardwareProvenance,
) wire.LocalModelTelemetryProvenance {
	engineProv := "unavailable"
	if model.SlotsAvailable || model.MetricsAvailable {
		engineProv = "live"
	}
	speedProv := "unavailable"
	if decodeNow != nil || prefillNow != nil {
		if engineState == "generating" || engineState == "reading" {
			speedProv = "live"
		} else {
			speedProv = "measured"
		}
	}
	ctxProv := "unavailable"
	if contextFill.Source == "slots" || contextFill.Source == "live" {
		ctxProv = "live"
	}
	return wire.LocalModelTelemetryProvenance{
		Engine:      engineProv,
		Speed:       speedProv,
		ContextFill: ctxProv,
		Gpu:         hwProv.gpu,
		Pcie:        hwProv.pcie,
		Cpu:         hwProv.cpu,
		Memory:      hwProv.memory,
		Disk:        hwProv.disk,
		Requests:    "unavailable",
	}
}
