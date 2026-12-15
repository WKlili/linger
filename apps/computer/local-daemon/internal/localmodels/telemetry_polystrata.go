package localmodels

import (
	"encoding/json"
	"math"
	"strings"
	"time"

	wire "github.com/simplexai-labs/linger/contracts-go/runnergateway"
)

type polyRequestSummary struct {
	requests           []wire.LocalModelTelemetryRecentRequest
	decodeMin          *float64
	decodeMax          *float64
	prefillMin         *float64
	prefillMax         *float64
	latestHitRatePct   *float64
	latestPcieSharePct *float64
}

func (c *TelemetryCollector) assemblePolyStrataSnapshotLocked(
	now time.Time,
	model *EngineModelTelemetry,
	poly *PolyStrataMetricsSnapshot,
	hwSample HardwareSample,
	libSnap *wire.LocalModelsSnapshot,
	speechSnap *wire.LocalSpeechSnapshot,
	ttsSnap *wire.LocalTtsSnapshot,
	scrapedModels []EngineModelTelemetry,
) wire.LocalModelTelemetrySnapshot {
	engineState := "idle"
	if poly.Live != nil && poly.Live.State != "" {
		engineState = poly.Live.State
	}

	if c.activeModelID != model.ID {
		c.activeModelID = model.ID
		c.workingTempSum, c.workingTempCount = 0, 0
		c.workingPowerSum, c.workingPowerCount = 0, 0
	}

	libModel := findLibraryModel(libSnap, model.ID)
	activeModel, maxCtx := buildPolyActiveModel(model, poly, libModel, engineState)
	reqSummary := buildPolyRecentRequests(poly.Requests, activeModel.Name, activeModel.Engine)
	totals, decodeAvg, prefillAvg := buildPolySessionTotals(poly.Totals, c.sessionSinceUnixMs)
	decodeNow, prefillNow := resolvePolyInstantSpeed(engineState, poly.Live, decodeAvg, prefillAvg, reqSummary.requests)

	hardware, hwProv := mergePolyAndNativeHardware(poly, hwSample, reqSummary.latestHitRatePct, reqSummary.latestPcieSharePct)
	c.updateWorkingAveragesLocked(engineState == "reading" || engineState == "generating", &hardware.Gpu)

	ceilingGBs := LookupMemoryBandwidthCeilingGBs(hardware.Gpu.Name, hardware.Cpu.Name)
	footprintBytes := resolveModelFootprintBytes(libModel, hardware.Gpu.MemUsedBytes)
	effBW, bwPct := EstimateEffectiveBandwidth(decodeNow, footprintBytes, ceilingGBs)

	speed := wire.LocalModelTelemetrySpeed{
		DecodeNowTokS:             decodeNow,
		DecodeAvgTokS:             decodeAvg,
		DecodeMinTokS:             roundFloatPtr(reqSummary.decodeMin, 1),
		DecodeMaxTokS:             roundFloatPtr(reqSummary.decodeMax, 1),
		PrefillNowTokS:            prefillNow,
		PrefillAvgTokS:            prefillAvg,
		PrefillMinTokS:            roundFloatPtr(reqSummary.prefillMin, 1),
		PrefillMaxTokS:            roundFloatPtr(reqSummary.prefillMax, 1),
		EffectiveBandwidthGbS:     effBW,
		MemoryBandwidthCeilingGbS: roundFloatPtr(ceilingGBs, 1),
		BandwidthUtilizationPct:   bwPct,
	}

	contextFill := computePolyContextFill(engineState, maxCtx, poly)

	// Record nil while idle so idle ticks never paint session averages into sparklines.
	var histDecode, histPrefill *float64
	if engineState == "generating" {
		histDecode = decodeNow
	}
	if engineState == "reading" {
		histPrefill = prefillNow
	}
	c.pushHardwareHistoryLocked(histDecode, histPrefill, hardware)

	return wire.LocalModelTelemetrySnapshot{
		SchemaVersion:     "2.0",
		ObservedAt:        now.Format(time.RFC3339Nano),
		Computer:          c.computerMeta(now),
		EngineState:       engineState,
		ActiveModel:       activeModel,
		LoadedModels:      collectLoadedModels(libSnap, speechSnap, ttsSnap, scrapedModels),
		Speed:             speed,
		SessionTotals:     totals,
		ContextFill:       contextFill,
		Hardware:          hardware,
		Bottleneck:        buildPolyBottleneck(engineState, poly, hardware, decodeNow, prefillNow),
		History:           buildPolyHistory(poly.History, &c.history),
		RecentRequests:    reqSummary.requests,
		ConversationCache: buildPolyConversationCache(poly.ConversationCache),
		Provenance:        buildPolyProvenance(decodeNow, prefillNow, contextFill, reqSummary.requests, hwProv),
	}
}

func buildPolyActiveModel(
	model *EngineModelTelemetry,
	poly *PolyStrataMetricsSnapshot,
	libModel *wire.LocalModel,
	engineState string,
) (*wire.LocalModelTelemetryActiveModel, uint64) {
	displayName := sanitizeShortTelemetryString(firstNonEmpty(model.DisplayName, libDisplayName(libModel)), maxEngineTelemetryShortString)
	quant := sanitizeShortTelemetryString(firstNonEmpty(model.Quant, libQuant(libModel)), 64)
	modelID := sanitizeShortTelemetryString(model.ID, maxEngineTelemetryShortString)
	modelName := sanitizeShortTelemetryString(firstNonEmpty(polyEngineModelName(poly), displayName, modelID), maxEngineTelemetryShortString)

	maxCtx := model.ContextTokens
	if poly.Engine != nil && poly.Engine.MaxContext != nil && *poly.Engine.MaxContext > 0 {
		maxCtx = uint64(*poly.Engine.MaxContext)
	} else if libModel != nil && libModel.ContextTokens > 0 {
		maxCtx = libModel.ContextTokens
	}

	var totalSlots, activeSlots *uint64
	var queuedRequests uint64
	if poly.Engine != nil && poly.Engine.BatchSlots != nil && *poly.Engine.BatchSlots > 0 {
		totalSlots = telemetryUint64Ptr(uint64(*poly.Engine.BatchSlots))
	}
	if poly.Live != nil {
		if totalSlots == nil && poly.Live.Parallel != nil && *poly.Live.Parallel > 0 {
			totalSlots = telemetryUint64Ptr(uint64(*poly.Live.Parallel))
		}
		activeSlots = resolvePolyActiveSlots(poly.Live, engineState)
		if poly.Live.Queued != nil {
			queuedRequests += uint64(*poly.Live.Queued)
		}
		if poly.Live.Waiting != nil {
			queuedRequests += uint64(*poly.Live.Waiting)
		}
	}

	activeModel := &wire.LocalModelTelemetryActiveModel{
		ID:             modelID,
		Name:           modelName,
		DisplayName:    displayName,
		Quant:          quant,
		Engine:         normalizeTelemetryEngineKind(model.Engine),
		ContextTokens:  maxCtx,
		TotalSlots:     totalSlots,
		ActiveSlots:    activeSlots,
		QueuedRequests: queuedRequests,
	}
	if poly.Engine != nil {
		activeModel.EngineVersion = poly.Engine.Version
		if poly.Engine.ExpertSlots != nil {
			activeModel.ExpertSlots = telemetryUint64Ptr(uint64(*poly.Engine.ExpertSlots))
		}
		activeModel.ExpertCacheMib = nonNegFiniteFloatPtr(poly.Engine.ExpertCacheMiB)
	}
	if poly.Live != nil {
		activeModel.Phase = poly.Live.Phase
		activeModel.PromptTokens = int64PtrToUint64Ptr(poly.Live.PromptTokens)
		activeModel.PromptRead = int64PtrToUint64Ptr(poly.Live.PromptRead)
		activeModel.PromptTotal = int64PtrToUint64Ptr(poly.Live.PromptTotal)
		activeModel.GeneratedTokens = int64PtrToUint64Ptr(poly.Live.Generated)
		activeModel.MaxTokens = int64PtrToUint64Ptr(poly.Live.MaxTokens)
		activeModel.ElapsedS = nonNegFiniteFloatPtr(poly.Live.ElapsedS)
		activeModel.ReusedTokens = int64PtrToUint64Ptr(poly.Live.Reused)
	}
	return activeModel, maxCtx
}

func resolvePolyActiveSlots(live *PolyStrataLiveInfo, engineState string) *uint64 {
	if live.Running != nil {
		return telemetryUint64Ptr(uint64(*live.Running))
	}
	if len(live.Slots) > 0 {
		var busy uint64
		for _, s := range live.Slots {
			if s.State != "" && s.State != "idle" {
				busy++
			}
		}
		return telemetryUint64Ptr(busy)
	}
	if engineState == "reading" || engineState == "generating" {
		return telemetryUint64Ptr(1)
	}
	return telemetryUint64Ptr(0)
}

func buildPolyRecentRequests(
	rawRequests []PolyStrataRequestInfo,
	modelName string,
	engine string,
) polyRequestSummary {
	summary := polyRequestSummary{
		requests: make([]wire.LocalModelTelemetryRecentRequest, 0, len(rawRequests)),
	}
	for i, req := range rawRequests {
		promptTokens := int64PtrVal(req.PromptTokens)
		if promptTokens == 0 {
			promptTokens = int64PtrVal(req.PromptTotal)
		}
		reusedTokens := int64PtrVal(req.Reused)
		outputTokens := int64PtrVal(req.OutputTokens)
		if outputTokens == 0 {
			outputTokens = int64PtrVal(req.EngineGenerated)
		}

		var startedMs uint64
		if req.Time != nil && *req.Time > 0 {
			startedMs = uint64(math.Round(*req.Time * 1000.0))
		}
		var durationS float64
		if req.DurationS != nil && *req.DurationS >= 0 {
			durationS = roundTo(*req.DurationS, 3)
		}
		ttftMs := resolvePolyRequestTTFT(req)

		var prefillTokS *float64
		var freshPrompt uint64
		if promptTokens > reusedTokens {
			freshPrompt = promptTokens - reusedTokens
		}
		if freshPrompt > 0 && req.PromptMs != nil && *req.PromptMs > 0 {
			v := roundTo(float64(freshPrompt)/(*req.PromptMs/1000.0), 1)
			prefillTokS = &v
			summary.prefillMin, summary.prefillMax = updateMinMax(summary.prefillMin, summary.prefillMax, v)
		}

		decodeTokS := roundFloatPtr(req.DecodeTokS, 1)
		if decodeTokS == nil && outputTokens > 0 && req.DecodeMs != nil && *req.DecodeMs > 0 {
			v := roundTo(float64(outputTokens)/(*req.DecodeMs/1000.0), 1)
			decodeTokS = &v
		}
		if decodeTokS != nil && *decodeTokS > 0 {
			summary.decodeMin, summary.decodeMax = updateMinMax(summary.decodeMin, summary.decodeMax, *decodeTokS)
		}

		var hitRatePct *float64
		if req.HitRate != nil {
			v := roundTo(math.Min(100, math.Max(0, *req.HitRate*100.0)), 1)
			hitRatePct = &v
			if i == 0 {
				summary.latestHitRatePct = &v
			}
		}
		var pcieSharePct *float64
		if req.PcieShare != nil {
			v := roundTo(math.Min(100, math.Max(0, *req.PcieShare*100.0)), 1)
			pcieSharePct = &v
			if i == 0 {
				summary.latestPcieSharePct = &v
			}
		}

		summary.requests = append(summary.requests, wire.LocalModelTelemetryRecentRequest{
			ID:              req.ID,
			StartedAtUnixMs: startedMs,
			DurationS:       durationS,
			Status:          mapPolyFinishStatus(req.Finish),
			Model:           modelName,
			Engine:          engine,
			PromptTokens:    promptTokens,
			ReusedTokens:    reusedTokens,
			OutputTokens:    outputTokens,
			TtftMs:          ttftMs,
			PrefillTokS:     prefillTokS,
			DecodeTokS:      decodeTokS,
			VramHitRatePct:  hitRatePct,
			PcieSharePct:    pcieSharePct,
			SourceKind:      "engine",
		})
	}
	return summary
}

func resolvePolyRequestTTFT(req PolyStrataRequestInfo) *float64 {
	if req.FirstEngineTokenS != nil && *req.FirstEngineTokenS >= 0 {
		v := roundTo(*req.FirstEngineTokenS*1000.0, 1)
		return &v
	}
	if req.PromptMs != nil && *req.PromptMs >= 0 {
		v := roundTo(*req.PromptMs, 1)
		return &v
	}
	return nil
}

func buildPolySessionTotals(
	raw *PolyStrataTotalsInfo,
	sessionSinceUnixMs uint64,
) (wire.LocalModelTelemetrySessionTotals, *float64, *float64) {
	totals := wire.LocalModelTelemetrySessionTotals{
		SinceUnixMs: telemetryUint64Ptr(sessionSinceUnixMs),
	}
	if raw == nil {
		return totals, nil, nil
	}
	if raw.Since != nil && *raw.Since > 0 {
		totals.SinceUnixMs = telemetryUint64Ptr(uint64(math.Round(*raw.Since * 1000.0)))
	}
	totals.Requests = int64PtrVal(raw.Requests)
	totals.PromptTokens = int64PtrVal(raw.PromptTokens)
	totals.ReusedTokens = int64PtrVal(raw.Reused)
	totals.OutputTokens = int64PtrVal(raw.OutputTokens)
	if raw.PromptMs != nil && *raw.PromptMs >= 0 {
		totals.PromptMs = roundTo(*raw.PromptMs, 1)
	}
	if raw.DecodeMs != nil && *raw.DecodeMs >= 0 {
		totals.DecodeMs = roundTo(*raw.DecodeMs, 1)
	}
	if totals.PromptTokens > 0 {
		pct := roundTo(math.Min(100, 100.0*float64(totals.ReusedTokens)/float64(totals.PromptTokens)), 1)
		totals.PromptReusedPct = &pct
	}
	if totals.Requests > 0 {
		avgP := roundTo(float64(totals.PromptTokens)/float64(totals.Requests), 1)
		avgO := roundTo(float64(totals.OutputTokens)/float64(totals.Requests), 1)
		totals.AvgPromptTokens = &avgP
		totals.AvgOutputTokens = &avgO
	}

	var decodeAvg, prefillAvg *float64
	if totals.OutputTokens > 0 && totals.DecodeMs > 0 {
		v := roundTo(float64(totals.OutputTokens)/(totals.DecodeMs/1000.0), 1)
		decodeAvg = &v
	}
	var freshSessionPrompt uint64
	if totals.PromptTokens > totals.ReusedTokens {
		freshSessionPrompt = totals.PromptTokens - totals.ReusedTokens
	}
	if freshSessionPrompt > 0 && totals.PromptMs > 0 {
		v := roundTo(float64(freshSessionPrompt)/(totals.PromptMs/1000.0), 1)
		prefillAvg = &v
	}
	if totals.ReusedTokens > 0 && prefillAvg != nil && *prefillAvg > 0 {
		saved := roundTo(float64(totals.ReusedTokens)/(*prefillAvg), 1)
		totals.EstimatedTimeSavedS = &saved
	}
	return totals, decodeAvg, prefillAvg
}

func resolvePolyInstantSpeed(
	engineState string,
	live *PolyStrataLiveInfo,
	decodeAvg *float64,
	prefillAvg *float64,
	recentRequests []wire.LocalModelTelemetryRecentRequest,
) (*float64, *float64) {
	var decodeNow, prefillNow *float64
	if engineState == "generating" && live != nil && live.TokS != nil && *live.TokS > 0 {
		decodeNow = roundFloatPtr(live.TokS, 1)
	} else if decodeAvg != nil {
		decodeNow = decodeAvg
	} else if len(recentRequests) > 0 && recentRequests[0].DecodeTokS != nil {
		decodeNow = recentRequests[0].DecodeTokS
	}
	if (engineState == "reading" || engineState == "generating") && live != nil && live.PrefillTokSMean != nil && *live.PrefillTokSMean > 0 {
		prefillNow = roundFloatPtr(live.PrefillTokSMean, 1)
	} else if prefillAvg != nil {
		prefillNow = prefillAvg
	}
	return decodeNow, prefillNow
}

func buildPolyBottleneck(
	engineState string,
	poly *PolyStrataMetricsSnapshot,
	hardware wire.LocalModelTelemetryHardware,
	decodeNow *float64,
	prefillNow *float64,
) wire.LocalModelTelemetryBottleneck {
	if poly.Bottleneck != nil && poly.Bottleneck.Code != "" {
		bottleneck := wire.LocalModelTelemetryBottleneck{
			Code:     poly.Bottleneck.Code,
			Severity: poly.Bottleneck.Severity,
			Summary:  firstNonEmpty(poly.Bottleneck.Summary, "Engine status updated."),
		}
		if poly.Bottleneck.Details != nil {
			bottleneck.Details = &wire.LocalModelTelemetryBottleneckDetails{
				SwapGib:        poly.Bottleneck.Details.SwapGiB,
				RamPct:         poly.Bottleneck.Details.RamPct,
				MemoryPressure: poly.Bottleneck.Details.MemoryPressure,
				DiskReadMbS:    poly.Bottleneck.Details.DiskReadMB,
				GpuUtilPct:     poly.Bottleneck.Details.GpuUtil,
				TokS:           poly.Bottleneck.Details.TokS,
				PrefillTokS:    poly.Bottleneck.Details.PrefillTokS,
				PromptRead:     int64PtrToUint64Ptr(poly.Bottleneck.Details.PromptRead),
				PromptTotal:    int64PtrToUint64Ptr(poly.Bottleneck.Details.PromptTotal),
				ReusedTokens:   int64PtrToUint64Ptr(poly.Bottleneck.Details.Reused),
				QueuedRequests: int64PtrToUint64Ptr(poly.Bottleneck.Details.Queued),
			}
		}
		return bottleneck
	}

	var promptRead, promptTotal, reused, queuedOnly, waitingOnly, parallel uint64
	if poly.Live != nil {
		promptRead = int64PtrVal(poly.Live.PromptRead)
		promptTotal = int64PtrVal(poly.Live.PromptTotal)
		if promptTotal == 0 {
			promptTotal = int64PtrVal(poly.Live.PromptTokens)
		}
		reused = int64PtrVal(poly.Live.Reused)
		queuedOnly = int64PtrVal(poly.Live.Queued)
		waitingOnly = int64PtrVal(poly.Live.Waiting)
		parallel = int64PtrVal(poly.Live.Parallel)
	}
	return DiagnoseBottleneck(BottleneckInput{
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
		ReusedTokens:   reused,
		QueuedOnly:     queuedOnly,
		WaitingOnly:    waitingOnly,
		Parallel:       parallel,
	})
}

func buildPolyConversationCache(raw *PolyStrataConversationCache) *wire.LocalModelTelemetryConversationCache {
	if raw == nil {
		return nil
	}
	return &wire.LocalModelTelemetryConversationCache{
		Enabled:        raw.Enabled,
		BudgetMib:      nonNegFiniteFloatPtr(raw.BudgetMiB),
		Slots:          int64PtrToUint64Ptr(raw.Slots),
		Parked:         int64PtrVal(raw.Parked),
		Bytes:          int64PtrVal(raw.Bytes),
		Evictions:      int64PtrVal(raw.Evictions),
		Parks:          int64PtrVal(raw.Parks),
		Restores:       int64PtrVal(raw.Restores),
		RequestsReused: int64PtrVal(raw.RequestsReused),
		TotalRequests:  int64PtrVal(raw.Requests),
	}
}

func buildPolyProvenance(
	decodeNow *float64,
	prefillNow *float64,
	contextFill wire.LocalModelTelemetryContextFill,
	recentRequests []wire.LocalModelTelemetryRecentRequest,
	hwProv hardwareProvenance,
) wire.LocalModelTelemetryProvenance {
	speedProv := "live"
	if decodeNow == nil && prefillNow == nil {
		speedProv = "measured"
	}
	ctxProv := "live"
	if contextFill.Source == "last_request" {
		ctxProv = "measured"
	} else if contextFill.Source == "none" {
		ctxProv = "unavailable"
	}
	reqProv := "live"
	if len(recentRequests) == 0 {
		reqProv = "measured"
	}
	return wire.LocalModelTelemetryProvenance{
		Engine:      "live",
		Speed:       speedProv,
		ContextFill: ctxProv,
		Gpu:         hwProv.gpu,
		Pcie:        hwProv.pcie,
		Cpu:         hwProv.cpu,
		Memory:      hwProv.memory,
		Disk:        hwProv.disk,
		Requests:    reqProv,
	}
}

func buildPolyHistory(poly *PolyStrataHistoryInfo, fallback *telemetryHistoryRing) wire.LocalModelTelemetryHistory {
	pick := func(primary []*float64, backup []*float64) []json.RawMessage {
		if len(primary) > 0 {
			return encodeNullableFloatSeries(primary)
		}
		return encodeNullableFloatSeries(backup)
	}
	if poly == nil {
		return ringToWireHistory(fallback)
	}
	return wire.LocalModelTelemetryHistory{
		DecodeTokS:    pick(poly.TokS, fallback.decodeTokS),
		PrefillTokS:   pick(poly.PrefillTokSMean, fallback.prefillTokS),
		GpuUtilPct:    pick(poly.GpuUtil, fallback.gpuUtilPct),
		VramUsedBytes: pick(poly.GpuMemUsed, fallback.vramUsedBytes),
		GpuTempC:      pick(poly.GpuTemp, fallback.gpuTempC),
		GpuPowerW:     pick(poly.GpuPower, fallback.gpuPowerW),
		PcieRxMbS:     pick(poly.GpuPcieRxMB, fallback.pcieRxMbS),
		CpuUtilPct:    pick(poly.Cpu, fallback.cpuUtilPct),
		DiskReadMbS:   pick(poly.DiskReadMB, fallback.diskReadMbS),
		RamUsedBytes:  pick(poly.RamUsed, fallback.ramUsedBytes),
	}
}

func polyEngineModelName(poly *PolyStrataMetricsSnapshot) string {
	if poly == nil || poly.Engine == nil {
		return ""
	}
	return poly.Engine.Model
}

func mapPolyFinishStatus(finish string) string {
	switch strings.ToLower(strings.TrimSpace(finish)) {
	case "stop", "done", "":
		return "done"
	case "length", "max_tokens":
		return "max_tokens"
	case "cancel", "stopped":
		return "stopped"
	case "disconnect", "closed":
		return "closed"
	case "timeout":
		return "timeout"
	case "error", "failed":
		return "error"
	case "streaming":
		return "streaming"
	case "reading":
		return "reading"
	default:
		return "done"
	}
}
