package localmodels

import (
	"bytes"
	"encoding/json"
	"fmt"
	"math"
	"strconv"
	"strings"
)

func parsePolyStrataMetrics(body []byte) (PolyStrataMetricsSnapshot, bool) {
	trimmed := bytes.TrimSpace(body)
	if len(trimmed) == 0 || trimmed[0] != '{' {
		return PolyStrataMetricsSnapshot{}, false
	}
	var raw struct {
		Engine            *rawPolyStrataEngine            `json:"engine"`
		Live              *rawPolyStrataLive              `json:"live"`
		Requests          []rawPolyStrataRequest          `json:"requests"`
		Totals            *rawPolyStrataTotals            `json:"totals"`
		ConversationCache *rawPolyStrataConversationCache `json:"conversation_cache"`
		Hardware          *rawPolyStrataHardware          `json:"hardware"`
		HardwareStatic    *rawPolyStrataHardwareStatic    `json:"hardware_static"`
		History           *rawPolyStrataHistory           `json:"history"`
		Bottleneck        *rawPolyStrataBottleneck        `json:"bottleneck"`
		Time              *float64                        `json:"time"`
	}
	if err := json.Unmarshal(trimmed, &raw); err != nil {
		return PolyStrataMetricsSnapshot{}, false
	}
	if raw.Engine == nil && raw.Live == nil && raw.Hardware == nil &&
		raw.Totals == nil && raw.History == nil && raw.Bottleneck == nil &&
		raw.ConversationCache == nil && len(raw.Requests) == 0 {
		return PolyStrataMetricsSnapshot{}, false
	}

	out := PolyStrataMetricsSnapshot{
		Time: nonNegFiniteFloatPtr(raw.Time),
	}
	if raw.Engine != nil {
		out.Engine = &PolyStrataEngineInfo{
			Model:          sanitizeShortTelemetryString(raw.Engine.Model, maxEngineTelemetryShortString),
			MaxContext:     floatToNonNegInt64Ptr(raw.Engine.MaxContext),
			Images:         copyBoolPtr(raw.Engine.Images),
			Gen:            floatToNonNegInt64Ptr(raw.Engine.Gen),
			Version:        sanitizeShortTelemetryString(raw.Engine.Version, 120),
			ExpertSlots:    floatToNonNegInt64Ptr(raw.Engine.ExpertSlots),
			ExpertCacheMiB: nonNegFiniteFloatPtr(raw.Engine.ExpertCacheMiB),
			BatchSlots:     floatToNonNegInt64Ptr(raw.Engine.BatchSlots),
		}
	}
	if raw.Live != nil {
		live := &PolyStrataLiveInfo{
			State:           normalizePolyEngineState(raw.Live.State),
			Queued:          floatToNonNegInt64Ptr(raw.Live.Queued),
			Phase:           sanitizeShortTelemetryString(raw.Live.Phase, 64),
			PromptTokens:    floatToNonNegInt64Ptr(raw.Live.PromptTokens),
			PromptRead:      floatToNonNegInt64Ptr(raw.Live.PromptRead),
			PromptTotal:     floatToNonNegInt64Ptr(raw.Live.PromptTotal),
			Generated:       floatToNonNegInt64Ptr(raw.Live.Generated),
			MaxTokens:       floatToNonNegInt64Ptr(raw.Live.MaxTokens),
			ElapsedS:        nonNegFiniteFloatPtr(raw.Live.ElapsedS),
			TokS:            nonNegFiniteFloatPtr(raw.Live.TokS),
			TokSMean:        nonNegFiniteFloatPtr(raw.Live.TokSMean),
			PrefillTokSMean: nonNegFiniteFloatPtr(raw.Live.PrefillTokSMean),
			Reused:          floatToNonNegInt64Ptr(raw.Live.Reused),
			TokSWindowS:     nonNegFiniteFloatPtr(raw.Live.TokSWindowS),
			Parallel:        floatToNonNegInt64Ptr(raw.Live.Parallel),
			Running:         floatToNonNegInt64Ptr(raw.Live.Running),
			Waiting:         floatToNonNegInt64Ptr(raw.Live.Waiting),
		}
		if len(raw.Live.Slots) > 0 {
			limit := min(len(raw.Live.Slots), maxEngineTelemetrySlots)
			live.Slots = make([]PolyStrataLiveSlot, 0, limit)
			for i := 0; i < limit; i++ {
				slot := raw.Live.Slots[i]
				live.Slots = append(live.Slots, PolyStrataLiveSlot{
					Slot:         slotID(slot.Slot, i),
					State:        sanitizeShortTelemetryString(slot.State, 32),
					HeldTokens:   floatToNonNegInt64Ptr(slot.HeldTokens),
					PromptTokens: floatToNonNegInt64Ptr(slot.PromptTokens),
					PromptRead:   floatToNonNegInt64Ptr(slot.PromptRead),
					Generated:    floatToNonNegInt64Ptr(slot.Generated),
					ElapsedS:     nonNegFiniteFloatPtr(slot.ElapsedS),
					TokS:         nonNegFiniteFloatPtr(slot.TokS),
				})
			}
		}
		out.Live = live
	}
	if len(raw.Requests) > 0 {
		limit := min(len(raw.Requests), maxEngineTelemetryRequests)
		out.Requests = make([]PolyStrataRequestInfo, 0, limit)
		for i := 0; i < limit; i++ {
			req := raw.Requests[i]
			out.Requests = append(out.Requests, PolyStrataRequestInfo{
				ID:                sanitizePolyRequestID(req.ID, i),
				Time:              nonNegFiniteFloatPtr(req.Time),
				DurationS:         nonNegFiniteFloatPtr(req.DurationS),
				Finish:            sanitizeShortTelemetryString(req.Finish, 32),
				Gen:               floatToNonNegInt64Ptr(req.Gen),
				PromptTokens:      floatToNonNegInt64Ptr(req.PromptTokens),
				PromptTotal:       floatToNonNegInt64Ptr(req.PromptTotal),
				PromptRead:        floatToNonNegInt64Ptr(req.PromptRead),
				Reused:            floatToNonNegInt64Ptr(req.Reused),
				OutputTokens:      floatToNonNegInt64Ptr(req.OutputTokens),
				EngineGenerated:   floatToNonNegInt64Ptr(req.EngineGenerated),
				FirstEngineTokenS: nonNegFiniteFloatPtr(req.FirstEngineTokenS),
				PromptMs:          nonNegFiniteFloatPtr(req.PromptMs),
				DecodeMs:          nonNegFiniteFloatPtr(req.DecodeMs),
				DecodeTokS:        nonNegFiniteFloatPtr(req.DecodeTokS),
				HitRate:           clampedUnitFloatPtr(req.HitRate),
				PcieShare:         clampedUnitFloatPtr(req.PcieShare),
			})
		}
	}
	if raw.Totals != nil {
		out.Totals = &PolyStrataTotalsInfo{
			Since:          nonNegFiniteFloatPtr(raw.Totals.Since),
			Requests:       floatToNonNegInt64Ptr(raw.Totals.Requests),
			PromptTokens:   floatToNonNegInt64Ptr(raw.Totals.PromptTokens),
			Reused:         floatToNonNegInt64Ptr(raw.Totals.Reused),
			OutputTokens:   floatToNonNegInt64Ptr(raw.Totals.OutputTokens),
			PromptMs:       nonNegFiniteFloatPtr(raw.Totals.PromptMs),
			DecodeMs:       nonNegFiniteFloatPtr(raw.Totals.DecodeMs),
			DraftsOffered:  floatToNonNegInt64Ptr(raw.Totals.DraftsOffered),
			DraftsAccepted: floatToNonNegInt64Ptr(raw.Totals.DraftsAccepted),
		}
	}
	if raw.ConversationCache != nil {
		out.ConversationCache = &PolyStrataConversationCache{
			Enabled:        raw.ConversationCache.Enabled,
			BudgetMiB:      nonNegFiniteFloatPtr(raw.ConversationCache.BudgetMiB),
			Slots:          floatToNonNegInt64Ptr(raw.ConversationCache.Slots),
			Parked:         floatToNonNegInt64Ptr(raw.ConversationCache.Parked),
			Bytes:          floatToNonNegInt64Ptr(raw.ConversationCache.Bytes),
			Evictions:      floatToNonNegInt64Ptr(raw.ConversationCache.Evictions),
			Parks:          floatToNonNegInt64Ptr(raw.ConversationCache.Parks),
			Restores:       floatToNonNegInt64Ptr(raw.ConversationCache.Restores),
			Requests:       floatToNonNegInt64Ptr(raw.ConversationCache.Requests),
			RequestsReused: floatToNonNegInt64Ptr(raw.ConversationCache.RequestsReused),
			ReusedTokens:   floatToNonNegInt64Ptr(raw.ConversationCache.ReusedTokens),
			PromptTokens:   floatToNonNegInt64Ptr(raw.ConversationCache.PromptTokens),
			LastReused:     floatToNonNegInt64Ptr(raw.ConversationCache.LastReused),
			LastPrompt:     floatToNonNegInt64Ptr(raw.ConversationCache.LastPrompt),
		}
	}
	if raw.Hardware != nil {
		hw := &PolyStrataHardwareInfo{
			GpuUtil:           clampedPercentPtr(raw.Hardware.GpuUtil),
			GpuMemUtil:        clampedPercentPtr(raw.Hardware.GpuMemUtil),
			GpuMemUsed:        nonNegFiniteFloatPtr(raw.Hardware.GpuMemUsed),
			GpuMemTotal:       nonNegFiniteFloatPtr(raw.Hardware.GpuMemTotal),
			GpuTemp:           finiteFloatPtr(raw.Hardware.GpuTemp),
			GpuPower:          nonNegFiniteFloatPtr(raw.Hardware.GpuPower),
			GpuPowerLimit:     nonNegFiniteFloatPtr(raw.Hardware.GpuPowerLimit),
			GpuPcieGen:        floatToNonNegInt64Ptr(raw.Hardware.GpuPcieGen),
			GpuPcieGenMax:     floatToNonNegInt64Ptr(raw.Hardware.GpuPcieGenMax),
			GpuPcieWidth:      floatToNonNegInt64Ptr(raw.Hardware.GpuPcieWidth),
			GpuPcieWidthMax:   floatToNonNegInt64Ptr(raw.Hardware.GpuPcieWidthMax),
			GpuPcieRxMB:       nonNegFiniteFloatPtr(raw.Hardware.GpuPcieRxMB),
			GpuPcieTxMB:       nonNegFiniteFloatPtr(raw.Hardware.GpuPcieTxMB),
			GpuPcieBottleneck: parsePolyPcieBottleneck(raw.Hardware.GpuPcieBottleneck),
			Cpu:               clampedPercentPtr(raw.Hardware.Cpu),
			RamUsed:           nonNegFiniteFloatPtr(raw.Hardware.RamUsed),
			RamTotal:          nonNegFiniteFloatPtr(raw.Hardware.RamTotal),
			SwapUsed:          nonNegFiniteFloatPtr(raw.Hardware.SwapUsed),
			SwapTotal:         nonNegFiniteFloatPtr(raw.Hardware.SwapTotal),
			MemoryPressure:    normalizeMemoryPressure(raw.Hardware.MemoryPressure),
			DiskReadMB:        nonNegFiniteFloatPtr(raw.Hardware.DiskReadMB),
			DiskWriteMB:       nonNegFiniteFloatPtr(raw.Hardware.DiskWriteMB),
			TokS:              nonNegFiniteFloatPtr(raw.Hardware.TokS),
			TokSMean:          nonNegFiniteFloatPtr(raw.Hardware.TokSMean),
			PrefillTokSMean:   nonNegFiniteFloatPtr(raw.Hardware.PrefillTokSMean),
		}
		if len(raw.Hardware.Gpus) > 0 {
			limit := min(len(raw.Hardware.Gpus), maxEngineTelemetryGpus)
			hw.Gpus = make([]PolyStrataGpuDevice, 0, limit)
			for i := 0; i < limit; i++ {
				gpu := raw.Hardware.Gpus[i]
				hw.Gpus = append(hw.Gpus, PolyStrataGpuDevice{
					Index:        slotID(gpu.Index, i),
					Name:         sanitizeShortTelemetryString(gpu.Name, maxEngineTelemetryShortString),
					Util:         clampedPercentPtr(gpu.Util),
					MemUsed:      nonNegFiniteFloatPtr(gpu.MemUsed),
					MemTotal:     nonNegFiniteFloatPtr(gpu.MemTotal),
					Temp:         finiteFloatPtr(gpu.Temp),
					Power:        nonNegFiniteFloatPtr(gpu.Power),
					PowerLimit:   nonNegFiniteFloatPtr(gpu.PowerLimit),
					PcieGen:      floatToNonNegInt64Ptr(gpu.PcieGen),
					PcieGenMax:   floatToNonNegInt64Ptr(gpu.PcieGenMax),
					PcieWidth:    floatToNonNegInt64Ptr(gpu.PcieWidth),
					PcieWidthMax: floatToNonNegInt64Ptr(gpu.PcieWidthMax),
					PcieRxMB:     nonNegFiniteFloatPtr(gpu.PcieRxMB),
					PcieTxMB:     nonNegFiniteFloatPtr(gpu.PcieTxMB),
				})
			}
		}
		out.Hardware = hw
	}
	if raw.HardwareStatic != nil {
		out.HardwareStatic = &PolyStrataHardwareStatic{
			GpuName:        sanitizeShortTelemetryString(raw.HardwareStatic.GpuName, maxEngineTelemetryShortString),
			GpuVramTotalMB: nonNegFiniteFloatPtr(raw.HardwareStatic.GpuVramTotalMB),
			GpuCount:       floatToNonNegInt64Ptr(raw.HardwareStatic.GpuCount),
			GpuNote:        sanitizeShortTelemetryString(raw.HardwareStatic.GpuNote, 500),
			CpuName:        sanitizeShortTelemetryString(raw.HardwareStatic.CpuName, maxEngineTelemetryShortString),
			Cores:          floatToNonNegInt64Ptr(raw.HardwareStatic.Cores),
			Threads:        floatToNonNegInt64Ptr(raw.HardwareStatic.Threads),
		}
	}
	if raw.History != nil {
		out.History = &PolyStrataHistoryInfo{
			GpuUtil:         sanitizeHistorySeries(raw.History.GpuUtil),
			GpuMemUsed:      sanitizeHistorySeries(raw.History.GpuMemUsed),
			GpuTemp:         sanitizeHistorySeries(raw.History.GpuTemp),
			GpuPower:        sanitizeHistorySeries(raw.History.GpuPower),
			GpuPcieRxMB:     sanitizeHistorySeries(raw.History.GpuPcieRxMB),
			Cpu:             sanitizeHistorySeries(raw.History.Cpu),
			RamUsed:         sanitizeHistorySeries(raw.History.RamUsed),
			DiskReadMB:      sanitizeHistorySeries(raw.History.DiskReadMB),
			TokS:            sanitizeHistorySeries(raw.History.TokS),
			PrefillTokSMean: sanitizeHistorySeries(raw.History.PrefillTokSMean),
		}
	}
	if raw.Bottleneck != nil {
		b := &PolyStrataBottleneckInfo{
			Code:     normalizeBottleneckCode(raw.Bottleneck.Code),
			Severity: normalizeBottleneckSeverity(raw.Bottleneck.Severity),
			Summary:  sanitizeShortTelemetryString(raw.Bottleneck.Summary, 500),
		}
		if raw.Bottleneck.Details != nil {
			b.Details = &PolyStrataBottleneckDetails{
				SwapGiB:        nonNegFiniteFloatPtr(raw.Bottleneck.Details.SwapGiB),
				RamPct:         clampedPercentPtr(raw.Bottleneck.Details.RamPct),
				MemoryPressure: normalizeMemoryPressure(raw.Bottleneck.Details.MemoryPressure),
				DiskReadMB:     nonNegFiniteFloatPtr(raw.Bottleneck.Details.DiskReadMB),
				GpuUtil:        clampedPercentPtr(raw.Bottleneck.Details.GpuUtil),
				TokS:           nonNegFiniteFloatPtr(raw.Bottleneck.Details.TokS),
				PrefillTokS:    nonNegFiniteFloatPtr(raw.Bottleneck.Details.PrefillTokS),
				PromptRead:     floatToNonNegInt64Ptr(raw.Bottleneck.Details.PromptRead),
				PromptTotal:    floatToNonNegInt64Ptr(raw.Bottleneck.Details.PromptTotal),
				Reused:         floatToNonNegInt64Ptr(raw.Bottleneck.Details.Reused),
				Queued:         floatToNonNegInt64Ptr(raw.Bottleneck.Details.Queued),
			}
		}
		if b.Code != "" {
			out.Bottleneck = b
		}
	}
	return out, true
}

type rawPolyStrataEngine struct {
	Model          string   `json:"model"`
	MaxContext     *float64 `json:"max_context"`
	Images         *bool    `json:"images"`
	Gen            *float64 `json:"gen"`
	Version        string   `json:"version"`
	ExpertSlots    *float64 `json:"expert_slots"`
	ExpertCacheMiB *float64 `json:"expert_cache_mib"`
	BatchSlots     *float64 `json:"batch_slots"`
}

type rawPolyStrataLiveSlot struct {
	Slot         any      `json:"slot"`
	State        string   `json:"state"`
	HeldTokens   *float64 `json:"held_tokens"`
	PromptTokens *float64 `json:"prompt_tokens"`
	PromptRead   *float64 `json:"prompt_read"`
	Generated    *float64 `json:"generated"`
	ElapsedS     *float64 `json:"elapsed_s"`
	TokS         *float64 `json:"tok_s"`
}

type rawPolyStrataLive struct {
	State           string                  `json:"state"`
	Queued          *float64                `json:"queued"`
	Phase           string                  `json:"phase"`
	PromptTokens    *float64                `json:"prompt_tokens"`
	PromptRead      *float64                `json:"prompt_read"`
	PromptTotal     *float64                `json:"prompt_total"`
	Generated       *float64                `json:"generated"`
	MaxTokens       *float64                `json:"max_tokens"`
	ElapsedS        *float64                `json:"elapsed_s"`
	TokS            *float64                `json:"tok_s"`
	TokSMean        *float64                `json:"tok_s_mean"`
	PrefillTokSMean *float64                `json:"prefill_tok_s_mean"`
	Reused          *float64                `json:"reused"`
	TokSWindowS     *float64                `json:"tok_s_window_s"`
	Parallel        *float64                `json:"parallel"`
	Running         *float64                `json:"running"`
	Waiting         *float64                `json:"waiting"`
	Slots           []rawPolyStrataLiveSlot `json:"slots"`
}

type rawPolyStrataRequest struct {
	ID                any      `json:"id"`
	Time              *float64 `json:"time"`
	DurationS         *float64 `json:"duration_s"`
	Finish            string   `json:"finish"`
	Gen               *float64 `json:"gen"`
	PromptTokens      *float64 `json:"prompt_tokens"`
	PromptTotal       *float64 `json:"prompt_total"`
	PromptRead        *float64 `json:"prompt_read"`
	Reused            *float64 `json:"reused"`
	OutputTokens      *float64 `json:"output_tokens"`
	EngineGenerated   *float64 `json:"engine_generated"`
	FirstEngineTokenS *float64 `json:"first_engine_token_s"`
	PromptMs          *float64 `json:"prompt_ms"`
	DecodeMs          *float64 `json:"decode_ms"`
	DecodeTokS        *float64 `json:"decode_tok_s"`
	HitRate           *float64 `json:"hit_rate"`
	PcieShare         *float64 `json:"pcie_share"`
}

type rawPolyStrataTotals struct {
	Since          *float64 `json:"since"`
	Requests       *float64 `json:"requests"`
	PromptTokens   *float64 `json:"prompt_tokens"`
	Reused         *float64 `json:"reused"`
	OutputTokens   *float64 `json:"output_tokens"`
	PromptMs       *float64 `json:"prompt_ms"`
	DecodeMs       *float64 `json:"decode_ms"`
	DraftsOffered  *float64 `json:"drafts_offered"`
	DraftsAccepted *float64 `json:"drafts_accepted"`
}

type rawPolyStrataConversationCache struct {
	Enabled        bool     `json:"enabled"`
	BudgetMiB      *float64 `json:"budget_mib"`
	Slots          *float64 `json:"slots"`
	Parked         *float64 `json:"parked"`
	Bytes          *float64 `json:"bytes"`
	Evictions      *float64 `json:"evictions"`
	Parks          *float64 `json:"parks"`
	Restores       *float64 `json:"restores"`
	Requests       *float64 `json:"requests"`
	RequestsReused *float64 `json:"requests_reused"`
	ReusedTokens   *float64 `json:"reused_tokens"`
	PromptTokens   *float64 `json:"prompt_tokens"`
	LastReused     *float64 `json:"last_reused"`
	LastPrompt     *float64 `json:"last_prompt"`
}

type rawPolyStrataGpuDevice struct {
	Index        any      `json:"index"`
	Name         string   `json:"name"`
	Util         *float64 `json:"util"`
	MemUsed      *float64 `json:"mem_used"`
	MemTotal     *float64 `json:"mem_total"`
	Temp         *float64 `json:"temp"`
	Power        *float64 `json:"power"`
	PowerLimit   *float64 `json:"power_limit"`
	PcieGen      *float64 `json:"pcie_gen"`
	PcieGenMax   *float64 `json:"pcie_gen_max"`
	PcieWidth    *float64 `json:"pcie_width"`
	PcieWidthMax *float64 `json:"pcie_width_max"`
	PcieRxMB     *float64 `json:"pcie_rx_mb"`
	PcieTxMB     *float64 `json:"pcie_tx_mb"`
}

type rawPolyStrataHardware struct {
	GpuUtil           *float64                 `json:"gpu_util"`
	GpuMemUtil        *float64                 `json:"gpu_mem_util"`
	GpuMemUsed        *float64                 `json:"gpu_mem_used"`
	GpuMemTotal       *float64                 `json:"gpu_mem_total"`
	GpuTemp           *float64                 `json:"gpu_temp"`
	GpuPower          *float64                 `json:"gpu_power"`
	GpuPowerLimit     *float64                 `json:"gpu_power_limit"`
	GpuPcieGen        *float64                 `json:"gpu_pcie_gen"`
	GpuPcieGenMax     *float64                 `json:"gpu_pcie_gen_max"`
	GpuPcieWidth      *float64                 `json:"gpu_pcie_width"`
	GpuPcieWidthMax   *float64                 `json:"gpu_pcie_width_max"`
	GpuPcieRxMB       *float64                 `json:"gpu_pcie_rx_mb"`
	GpuPcieTxMB       *float64                 `json:"gpu_pcie_tx_mb"`
	GpuPcieBottleneck json.RawMessage          `json:"gpu_pcie_bottleneck"`
	Gpus              []rawPolyStrataGpuDevice `json:"gpus"`
	Cpu               *float64                 `json:"cpu"`
	RamUsed           *float64                 `json:"ram_used"`
	RamTotal          *float64                 `json:"ram_total"`
	SwapUsed          *float64                 `json:"swap_used"`
	SwapTotal         *float64                 `json:"swap_total"`
	MemoryPressure    *string                  `json:"memory_pressure"`
	DiskReadMB        *float64                 `json:"disk_read_mb"`
	DiskWriteMB       *float64                 `json:"disk_write_mb"`
	TokS              *float64                 `json:"tok_s"`
	TokSMean          *float64                 `json:"tok_s_mean"`
	PrefillTokSMean   *float64                 `json:"prefill_tok_s_mean"`
}

type rawPolyStrataHardwareStatic struct {
	GpuName        string   `json:"gpu_name"`
	GpuVramTotalMB *float64 `json:"gpu_vram_total_mib"`
	GpuCount       *float64 `json:"gpu_count"`
	GpuNote        string   `json:"gpu_note"`
	CpuName        string   `json:"cpu_name"`
	Cores          *float64 `json:"cores"`
	Threads        *float64 `json:"threads"`
}

type rawPolyStrataHistory struct {
	GpuUtil         []*float64 `json:"gpu_util"`
	GpuMemUsed      []*float64 `json:"gpu_mem_used"`
	GpuTemp         []*float64 `json:"gpu_temp"`
	GpuPower        []*float64 `json:"gpu_power"`
	GpuPcieRxMB     []*float64 `json:"gpu_pcie_rx_mb"`
	Cpu             []*float64 `json:"cpu"`
	RamUsed         []*float64 `json:"ram_used"`
	DiskReadMB      []*float64 `json:"disk_read_mb"`
	TokS            []*float64 `json:"tok_s"`
	PrefillTokSMean []*float64 `json:"prefill_tok_s_mean"`
}

type rawPolyStrataBottleneckDetails struct {
	SwapGiB        *float64 `json:"swap_gib"`
	RamPct         *float64 `json:"ram_pct"`
	MemoryPressure *string  `json:"memory_pressure"`
	DiskReadMB     *float64 `json:"disk_read_mb"`
	GpuUtil        *float64 `json:"gpu_util"`
	TokS           *float64 `json:"tok_s"`
	PrefillTokS    *float64 `json:"prefill_tok_s"`
	PromptRead     *float64 `json:"prompt_read"`
	PromptTotal    *float64 `json:"prompt_total"`
	Reused         *float64 `json:"reused"`
	Queued         *float64 `json:"queued"`
}

type rawPolyStrataBottleneck struct {
	Code     string                          `json:"code"`
	Severity string                          `json:"severity"`
	Summary  string                          `json:"summary"`
	Details  *rawPolyStrataBottleneckDetails `json:"details"`
}

func normalizeSlotState(raw any) string {
	switch typed := raw.(type) {
	case string:
		switch strings.ToLower(strings.TrimSpace(typed)) {
		case "idle", "processing", "reading", "generating", "done", "started":
			return strings.ToLower(strings.TrimSpace(typed))
		}
	case float64:
		switch int(typed) {
		case 0:
			return "idle"
		case 1:
			return "processing"
		}
	}
	return ""
}

func normalizePolyEngineState(raw string) string {
	switch strings.ToLower(strings.TrimSpace(raw)) {
	case "unloaded", "idle", "reading", "generating":
		return strings.ToLower(strings.TrimSpace(raw))
	default:
		return ""
	}
}

func normalizeMemoryPressure(raw *string) string {
	if raw == nil {
		return ""
	}
	switch strings.ToLower(strings.TrimSpace(*raw)) {
	case "normal", "warn", "critical":
		return strings.ToLower(strings.TrimSpace(*raw))
	default:
		return ""
	}
}

func normalizeBottleneckCode(raw string) string {
	switch strings.ToLower(strings.TrimSpace(raw)) {
	case "unloaded", "swap_pressure", "queue_wait", "idle", "ssd_cold_experts", "cold_prefill", "healthy":
		return strings.ToLower(strings.TrimSpace(raw))
	default:
		return ""
	}
}

func normalizeBottleneckSeverity(raw string) string {
	switch strings.ToLower(strings.TrimSpace(raw)) {
	case "ok", "warn", "critical":
		return strings.ToLower(strings.TrimSpace(raw))
	default:
		return "ok"
	}
}

func parsePolyPcieBottleneck(raw json.RawMessage) string {
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 || bytes.Equal(trimmed, []byte("null")) {
		return ""
	}
	if trimmed[0] == '"' {
		var text string
		if err := json.Unmarshal(trimmed, &text); err != nil {
			return ""
		}
		return sanitizeShortTelemetryString(text, maxEngineTelemetryShortString)
	}
	if trimmed[0] != '{' {
		return ""
	}
	var obj struct {
		Card     *float64 `json:"card"`
		Gen      *float64 `json:"gen"`
		GenMax   *float64 `json:"gen_max"`
		Width    *float64 `json:"width"`
		WidthMax *float64 `json:"width_max"`
	}
	if err := json.Unmarshal(trimmed, &obj); err != nil {
		return ""
	}
	card := floatToNonNegInt64Ptr(obj.Card)
	gen := floatToNonNegInt64Ptr(obj.Gen)
	genMax := floatToNonNegInt64Ptr(obj.GenMax)
	width := floatToNonNegInt64Ptr(obj.Width)
	widthMax := floatToNonNegInt64Ptr(obj.WidthMax)

	var parts []string
	if gen != nil && *gen > 0 {
		if genMax != nil && *genMax > *gen {
			parts = append(parts, fmt.Sprintf("Gen%d of Gen%d", *gen, *genMax))
		} else {
			parts = append(parts, fmt.Sprintf("Gen%d", *gen))
		}
	}
	if width != nil && *width > 0 {
		if widthMax != nil && *widthMax > *width {
			parts = append(parts, fmt.Sprintf("x%d of x%d", *width, *widthMax))
		} else {
			parts = append(parts, fmt.Sprintf("x%d", *width))
		}
	}
	label := "GPU"
	if card != nil {
		label = fmt.Sprintf("GPU %d", *card)
	}
	if len(parts) > 0 {
		return sanitizeShortTelemetryString(fmt.Sprintf("%s (%s)", label, strings.Join(parts, " ")), maxEngineTelemetryShortString)
	}
	if card != nil {
		return sanitizeShortTelemetryString(label, maxEngineTelemetryShortString)
	}
	return ""
}

func sanitizeShortTelemetryString(raw string, limit int) string {
	cleaned := strings.TrimSpace(strings.Map(func(r rune) rune {
		if r < 0x20 || r == 0x7f {
			return ' '
		}
		return r
	}, raw))
	if limit > 0 {
		runes := []rune(cleaned)
		if len(runes) > limit {
			cleaned = string(runes[:limit])
		}
	}
	return cleaned
}

func sanitizePolyRequestID(raw any, fallback int) string {
	var text string
	switch typed := raw.(type) {
	case string:
		text = sanitizeShortTelemetryString(typed, 128)
	case float64:
		if !math.IsNaN(typed) && !math.IsInf(typed, 0) {
			text = strconv.FormatInt(int64(typed), 10)
		}
	}
	if text == "" {
		return "req-" + strconv.Itoa(fallback+1)
	}
	return text
}

func sanitizeHistorySeries(raw []*float64) []*float64 {
	if len(raw) == 0 {
		return nil
	}
	start := 0
	if len(raw) > maxEngineTelemetryHistory {
		start = len(raw) - maxEngineTelemetryHistory
	}
	sliced := raw[start:]
	out := make([]*float64, len(sliced))
	for i, item := range sliced {
		if item == nil || math.IsNaN(*item) || math.IsInf(*item, 0) {
			continue
		}
		v := *item
		out[i] = &v
	}
	return out
}

func firstIntPtr(values ...*float64) *int {
	for _, value := range values {
		if parsed := floatToIntPtr(value); parsed != nil {
			return parsed
		}
	}
	return nil
}

func finiteFloatPtr(value *float64) *float64 {
	if value == nil || math.IsNaN(*value) || math.IsInf(*value, 0) {
		return nil
	}
	copied := *value
	return &copied
}

func nonNegFiniteFloatPtr(value *float64) *float64 {
	if value == nil || math.IsNaN(*value) || math.IsInf(*value, 0) || *value < 0 {
		return nil
	}
	copied := *value
	return &copied
}

func clampedPercentPtr(value *float64) *float64 {
	v := nonNegFiniteFloatPtr(value)
	if v == nil {
		return nil
	}
	if *v > 100 {
		capped := 100.0
		return &capped
	}
	return v
}

func clampedUnitFloatPtr(value *float64) *float64 {
	v := nonNegFiniteFloatPtr(value)
	if v == nil {
		return nil
	}
	if *v > 1 {
		capped := 1.0
		return &capped
	}
	return v
}

func floatToNonNegInt64Ptr(value *float64) *int64 {
	if value == nil || math.IsNaN(*value) || math.IsInf(*value, 0) || *value < 0 || *value > float64(math.MaxInt64/2) {
		return nil
	}
	v := int64(*value)
	return &v
}

func copyBoolPtr(value *bool) *bool {
	if value == nil {
		return nil
	}
	v := *value
	return &v
}
