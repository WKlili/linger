package localmodels

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"math"
	"net"
	"net/http"
	"os"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"
)

const (
	// EngineTelemetrySchema is the snapshot document id for direct loopback
	// engine scrapes.
	EngineTelemetrySchema = "localmodels.engine-telemetry/v1"

	// EngineTelemetryBasisRuntimeIndex means slots and metrics URLs came from
	// runtime-index.json.
	EngineTelemetryBasisRuntimeIndex = "runtime-index"
	// EngineTelemetryBasisLibraryRecord means slots and metrics paths came from
	// a library model plan.endpoint.
	EngineTelemetryBasisLibraryRecord = "library-record"
	// EngineTelemetryBasisDerivedLlama means /slots and /metrics were derived
	// for llama.cpp because the on-disk plan omitted them.
	EngineTelemetryBasisDerivedLlama = "derived-llama"
	// EngineTelemetryBasisDerivedStrata means /metrics was derived for
	// PolyStrata/Strata because the on-disk plan omitted it.
	EngineTelemetryBasisDerivedStrata = "derived-strata"

	engineTelemetryScrapeTimeout  = 500 * time.Millisecond
	maxEngineTelemetryBody        = 1 << 20
	maxEngineTelemetrySlots       = 64
	maxEngineTelemetryModels      = 32
	maxEngineTelemetryRequests    = 50
	maxEngineTelemetryHistory     = 60
	maxEngineTelemetryGpus        = 32
	maxEngineTelemetryShortString = 200
)

// EngineTelemetrySnapshot is a privacy-safe scrape of loaded local engines.
// Slot prompt and completion text is never copied into this document.
type EngineTelemetrySnapshot struct {
	Schema     string                 `json:"schema"`
	ObservedAt string                 `json:"observed_at"`
	Available  bool                   `json:"available"`
	Models     []EngineModelTelemetry `json:"models"`
}

// EngineModelTelemetry is one loaded model's loopback scrape.
type EngineModelTelemetry struct {
	ID               string                     `json:"id"`
	DisplayName      string                     `json:"display_name,omitempty"`
	Quant            string                     `json:"quant,omitempty"`
	ContextTokens    uint64                     `json:"context_tokens,omitempty"`
	Engine           string                     `json:"engine,omitempty"`
	Pool             string                     `json:"pool,omitempty"`
	Basis            string                     `json:"basis"`
	BaseURL          string                     `json:"base_url,omitempty"`
	HealthURL        string                     `json:"health_url,omitempty"`
	SlotsURL         string                     `json:"slots_url,omitempty"`
	MetricsURL       string                     `json:"metrics_url,omitempty"`
	SlotsAvailable   bool                       `json:"slots_available"`
	MetricsAvailable bool                       `json:"metrics_available"`
	SlotsReason      string                     `json:"slots_reason,omitempty"`
	MetricsReason    string                     `json:"metrics_reason,omitempty"`
	Slots            *EngineSlotsSnapshot       `json:"slots,omitempty"`
	Metrics          *EngineMetricsSnapshot     `json:"metrics,omitempty"`
	PolyStrata       *PolyStrataMetricsSnapshot `json:"polystrata,omitempty"`
}

// EngineSlotsSnapshot is sanitized llama-server /slots state.
type EngineSlotsSnapshot struct {
	TotalSlots int                  `json:"total_slots"`
	BusySlots  int                  `json:"busy_slots"`
	IdleSlots  int                  `json:"idle_slots"`
	Slots      []EngineSlotSnapshot `json:"slots"`
}

// EngineSlotTimings holds numeric timing counters from a llama-server slot.
type EngineSlotTimings struct {
	PromptN            *int     `json:"prompt_n,omitempty"`
	PromptMs           *float64 `json:"prompt_ms,omitempty"`
	PromptPerSecond    *float64 `json:"prompt_per_second,omitempty"`
	PredictedN         *int     `json:"predicted_n,omitempty"`
	PredictedMs        *float64 `json:"predicted_ms,omitempty"`
	PredictedPerSecond *float64 `json:"predicted_per_second,omitempty"`
	CacheN             *int     `json:"cache_n,omitempty"`
}

// EngineSlotSnapshot keeps occupancy counters and drops prompt text.
type EngineSlotSnapshot struct {
	ID                int                `json:"id"`
	IsProcessing      bool               `json:"is_processing"`
	State             string             `json:"state,omitempty"`
	NCtx              *int               `json:"n_ctx,omitempty"`
	NPast             *int               `json:"n_past,omitempty"`
	NDecoded          *int               `json:"n_decoded,omitempty"`
	NPrompt           *int               `json:"n_prompt,omitempty"`
	NCached           *int               `json:"n_cached,omitempty"`
	TTokenGeneration  *float64           `json:"t_token_generation,omitempty"`
	TPromptProcessing *float64           `json:"t_prompt_processing,omitempty"`
	Timings           *EngineSlotTimings `json:"timings,omitempty"`
}

// EngineMetricsSnapshot holds named llama.cpp Prometheus series.
// Pointer fields are nil when that series was absent.
type EngineMetricsSnapshot struct {
	RequestsProcessing          *float64 `json:"requests_processing,omitempty"`
	RequestsDeferred            *float64 `json:"requests_deferred,omitempty"`
	PromptTokensTotal           *float64 `json:"prompt_tokens_total,omitempty"`
	PromptTokensCachedTotal     *float64 `json:"prompt_tokens_cached_total,omitempty"`
	TokensPredictedTotal        *float64 `json:"tokens_predicted_total,omitempty"`
	PromptSecondsTotal          *float64 `json:"prompt_seconds_total,omitempty"`
	TokensPredictedSecondsTotal *float64 `json:"tokens_predicted_seconds_total,omitempty"`
	PromptTokensSeconds         *float64 `json:"prompt_tokens_seconds,omitempty"`
	PredictedTokensSeconds      *float64 `json:"predicted_tokens_seconds,omitempty"`
	KVCacheUsageRatio           *float64 `json:"kv_cache_usage_ratio,omitempty"`
	NBusySlotsPerDecode         *float64 `json:"n_busy_slots_per_decode,omitempty"`
}

// PolyStrataMetricsSnapshot holds strictly allowlisted PolyStrata JSON /metrics fields.
// Prompt text, completion text, tool outputs, and credentials are never retained.
type PolyStrataMetricsSnapshot struct {
	Engine            *PolyStrataEngineInfo        `json:"engine,omitempty"`
	Live              *PolyStrataLiveInfo          `json:"live,omitempty"`
	Requests          []PolyStrataRequestInfo      `json:"requests,omitempty"`
	Totals            *PolyStrataTotalsInfo        `json:"totals,omitempty"`
	ConversationCache *PolyStrataConversationCache `json:"conversation_cache,omitempty"`
	Hardware          *PolyStrataHardwareInfo      `json:"hardware,omitempty"`
	HardwareStatic    *PolyStrataHardwareStatic    `json:"hardware_static,omitempty"`
	History           *PolyStrataHistoryInfo       `json:"history,omitempty"`
	Bottleneck        *PolyStrataBottleneckInfo    `json:"bottleneck,omitempty"`
	Time              *float64                     `json:"time,omitempty"`
}

// PolyStrataEngineInfo describes the loaded PolyStrata engine.
type PolyStrataEngineInfo struct {
	Model          string   `json:"model,omitempty"`
	MaxContext     *int64   `json:"max_context,omitempty"`
	Images         *bool    `json:"images,omitempty"`
	Gen            *int64   `json:"gen,omitempty"`
	Version        string   `json:"version,omitempty"`
	ExpertSlots    *int64   `json:"expert_slots,omitempty"`
	ExpertCacheMiB *float64 `json:"expert_cache_mib,omitempty"`
	BatchSlots     *int64   `json:"batch_slots,omitempty"`
}

// PolyStrataLiveSlot holds one active PolyStrata slot summary.
type PolyStrataLiveSlot struct {
	Slot         int      `json:"slot"`
	State        string   `json:"state,omitempty"`
	HeldTokens   *int64   `json:"held_tokens,omitempty"`
	PromptTokens *int64   `json:"prompt_tokens,omitempty"`
	PromptRead   *int64   `json:"prompt_read,omitempty"`
	Generated    *int64   `json:"generated,omitempty"`
	ElapsedS     *float64 `json:"elapsed_s,omitempty"`
	TokS         *float64 `json:"tok_s,omitempty"`
}

// PolyStrataLiveInfo describes live PolyStrata request state.
type PolyStrataLiveInfo struct {
	State           string               `json:"state,omitempty"`
	Queued          *int64               `json:"queued,omitempty"`
	Phase           string               `json:"phase,omitempty"`
	PromptTokens    *int64               `json:"prompt_tokens,omitempty"`
	PromptRead      *int64               `json:"prompt_read,omitempty"`
	PromptTotal     *int64               `json:"prompt_total,omitempty"`
	Generated       *int64               `json:"generated,omitempty"`
	MaxTokens       *int64               `json:"max_tokens,omitempty"`
	ElapsedS        *float64             `json:"elapsed_s,omitempty"`
	TokS            *float64             `json:"tok_s,omitempty"`
	TokSMean        *float64             `json:"tok_s_mean,omitempty"`
	PrefillTokSMean *float64             `json:"prefill_tok_s_mean,omitempty"`
	Reused          *int64               `json:"reused,omitempty"`
	TokSWindowS     *float64             `json:"tok_s_window_s,omitempty"`
	Parallel        *int64               `json:"parallel,omitempty"`
	Running         *int64               `json:"running,omitempty"`
	Waiting         *int64               `json:"waiting,omitempty"`
	Slots           []PolyStrataLiveSlot `json:"slots,omitempty"`
}

// PolyStrataRequestInfo describes one completed request from PolyStrata /metrics.
type PolyStrataRequestInfo struct {
	ID                string   `json:"id,omitempty"`
	Time              *float64 `json:"time,omitempty"`
	DurationS         *float64 `json:"duration_s,omitempty"`
	Finish            string   `json:"finish,omitempty"`
	Gen               *int64   `json:"gen,omitempty"`
	PromptTokens      *int64   `json:"prompt_tokens,omitempty"`
	PromptTotal       *int64   `json:"prompt_total,omitempty"`
	PromptRead        *int64   `json:"prompt_read,omitempty"`
	Reused            *int64   `json:"reused,omitempty"`
	OutputTokens      *int64   `json:"output_tokens,omitempty"`
	EngineGenerated   *int64   `json:"engine_generated,omitempty"`
	FirstEngineTokenS *float64 `json:"first_engine_token_s,omitempty"`
	PromptMs          *float64 `json:"prompt_ms,omitempty"`
	DecodeMs          *float64 `json:"decode_ms,omitempty"`
	DecodeTokS        *float64 `json:"decode_tok_s,omitempty"`
	HitRate           *float64 `json:"hit_rate,omitempty"`
	PcieShare         *float64 `json:"pcie_share,omitempty"`
}

// PolyStrataTotalsInfo describes PolyStrata session totals.
type PolyStrataTotalsInfo struct {
	Since          *float64 `json:"since,omitempty"`
	Requests       *int64   `json:"requests,omitempty"`
	PromptTokens   *int64   `json:"prompt_tokens,omitempty"`
	Reused         *int64   `json:"reused,omitempty"`
	OutputTokens   *int64   `json:"output_tokens,omitempty"`
	PromptMs       *float64 `json:"prompt_ms,omitempty"`
	DecodeMs       *float64 `json:"decode_ms,omitempty"`
	DraftsOffered  *int64   `json:"drafts_offered,omitempty"`
	DraftsAccepted *int64   `json:"drafts_accepted,omitempty"`
}

// PolyStrataConversationCache describes PolyStrata's KV conversation cache.
type PolyStrataConversationCache struct {
	Enabled        bool     `json:"enabled"`
	BudgetMiB      *float64 `json:"budget_mib,omitempty"`
	Slots          *int64   `json:"slots,omitempty"`
	Parked         *int64   `json:"parked,omitempty"`
	Bytes          *int64   `json:"bytes,omitempty"`
	Evictions      *int64   `json:"evictions,omitempty"`
	Parks          *int64   `json:"parks,omitempty"`
	Restores       *int64   `json:"restores,omitempty"`
	Requests       *int64   `json:"requests,omitempty"`
	RequestsReused *int64   `json:"requests_reused,omitempty"`
	ReusedTokens   *int64   `json:"reused_tokens,omitempty"`
	PromptTokens   *int64   `json:"prompt_tokens,omitempty"`
	LastReused     *int64   `json:"last_reused,omitempty"`
	LastPrompt     *int64   `json:"last_prompt,omitempty"`
}

// PolyStrataGpuDevice describes one per-GPU telemetry row in PolyStrata /metrics.
type PolyStrataGpuDevice struct {
	Index        int      `json:"index"`
	Name         string   `json:"name,omitempty"`
	Util         *float64 `json:"util,omitempty"`
	MemUsed      *float64 `json:"mem_used,omitempty"`
	MemTotal     *float64 `json:"mem_total,omitempty"`
	Temp         *float64 `json:"temp,omitempty"`
	Power        *float64 `json:"power,omitempty"`
	PowerLimit   *float64 `json:"power_limit,omitempty"`
	PcieGen      *int64   `json:"pcie_gen,omitempty"`
	PcieGenMax   *int64   `json:"pcie_gen_max,omitempty"`
	PcieWidth    *int64   `json:"pcie_width,omitempty"`
	PcieWidthMax *int64   `json:"pcie_width_max,omitempty"`
	PcieRxMB     *float64 `json:"pcie_rx_mb,omitempty"`
	PcieTxMB     *float64 `json:"pcie_tx_mb,omitempty"`
}

// PolyStrataHardwareInfo describes PolyStrata live hardware readings.
type PolyStrataHardwareInfo struct {
	GpuUtil           *float64              `json:"gpu_util,omitempty"`
	GpuMemUtil        *float64              `json:"gpu_mem_util,omitempty"`
	GpuMemUsed        *float64              `json:"gpu_mem_used,omitempty"`
	GpuMemTotal       *float64              `json:"gpu_mem_total,omitempty"`
	GpuTemp           *float64              `json:"gpu_temp,omitempty"`
	GpuPower          *float64              `json:"gpu_power,omitempty"`
	GpuPowerLimit     *float64              `json:"gpu_power_limit,omitempty"`
	GpuPcieGen        *int64                `json:"gpu_pcie_gen,omitempty"`
	GpuPcieGenMax     *int64                `json:"gpu_pcie_gen_max,omitempty"`
	GpuPcieWidth      *int64                `json:"gpu_pcie_width,omitempty"`
	GpuPcieWidthMax   *int64                `json:"gpu_pcie_width_max,omitempty"`
	GpuPcieRxMB       *float64              `json:"gpu_pcie_rx_mb,omitempty"`
	GpuPcieTxMB       *float64              `json:"gpu_pcie_tx_mb,omitempty"`
	GpuPcieBottleneck string                `json:"gpu_pcie_bottleneck,omitempty"`
	Gpus              []PolyStrataGpuDevice `json:"gpus,omitempty"`
	Cpu               *float64              `json:"cpu,omitempty"`
	RamUsed           *float64              `json:"ram_used,omitempty"`
	RamTotal          *float64              `json:"ram_total,omitempty"`
	SwapUsed          *float64              `json:"swap_used,omitempty"`
	SwapTotal         *float64              `json:"swap_total,omitempty"`
	MemoryPressure    string                `json:"memory_pressure,omitempty"`
	DiskReadMB        *float64              `json:"disk_read_mb,omitempty"`
	DiskWriteMB       *float64              `json:"disk_write_mb,omitempty"`
	TokS              *float64              `json:"tok_s,omitempty"`
	TokSMean          *float64              `json:"tok_s_mean,omitempty"`
	PrefillTokSMean   *float64              `json:"prefill_tok_s_mean,omitempty"`
}

// PolyStrataHardwareStatic holds static host hardware labels from PolyStrata.
type PolyStrataHardwareStatic struct {
	GpuName        string   `json:"gpu_name,omitempty"`
	GpuVramTotalMB *float64 `json:"gpu_vram_total_mib,omitempty"`
	GpuCount       *int64   `json:"gpu_count,omitempty"`
	GpuNote        string   `json:"gpu_note,omitempty"`
	CpuName        string   `json:"cpu_name,omitempty"`
	Cores          *int64   `json:"cores,omitempty"`
	Threads        *int64   `json:"threads,omitempty"`
}

// PolyStrataHistoryInfo holds up to 60 rolling 1 Hz samples per metric.
type PolyStrataHistoryInfo struct {
	GpuUtil         []*float64 `json:"gpu_util,omitempty"`
	GpuMemUsed      []*float64 `json:"gpu_mem_used,omitempty"`
	GpuTemp         []*float64 `json:"gpu_temp,omitempty"`
	GpuPower        []*float64 `json:"gpu_power,omitempty"`
	GpuPcieRxMB     []*float64 `json:"gpu_pcie_rx_mb,omitempty"`
	Cpu             []*float64 `json:"cpu,omitempty"`
	RamUsed         []*float64 `json:"ram_used,omitempty"`
	DiskReadMB      []*float64 `json:"disk_read_mb,omitempty"`
	TokS            []*float64 `json:"tok_s,omitempty"`
	PrefillTokSMean []*float64 `json:"prefill_tok_s_mean,omitempty"`
}

// PolyStrataBottleneckDetails holds numeric detail values for a bottleneck diagnosis.
type PolyStrataBottleneckDetails struct {
	SwapGiB        *float64 `json:"swap_gib,omitempty"`
	RamPct         *float64 `json:"ram_pct,omitempty"`
	MemoryPressure string   `json:"memory_pressure,omitempty"`
	DiskReadMB     *float64 `json:"disk_read_mb,omitempty"`
	GpuUtil        *float64 `json:"gpu_util,omitempty"`
	TokS           *float64 `json:"tok_s,omitempty"`
	PrefillTokS    *float64 `json:"prefill_tok_s,omitempty"`
	PromptRead     *int64   `json:"prompt_read,omitempty"`
	PromptTotal    *int64   `json:"prompt_total,omitempty"`
	Reused         *int64   `json:"reused,omitempty"`
	Queued         *int64   `json:"queued,omitempty"`
}

// PolyStrataBottleneckInfo holds PolyStrata's deterministic bottleneck diagnosis.
type PolyStrataBottleneckInfo struct {
	Code     string                       `json:"code,omitempty"`
	Severity string                       `json:"severity,omitempty"`
	Summary  string                       `json:"summary,omitempty"`
	Details  *PolyStrataBottleneckDetails `json:"details,omitempty"`
}

type engineTelemetryTarget struct {
	id            string
	displayName   string
	quant         string
	contextTokens uint64
	engine        string
	pool          string
	basis         string
	baseURL       string
	healthURL     string
	slotsURL      string
	metricsURL    string
	apiKey        string
	skipReason    string
}

// ScrapeEngineTelemetry reads loaded engine endpoints from runtime-index.json,
// falling back to library/models/*.json, and scrapes loopback /slots and
// /metrics. It never spawns Python, never retains prompt text, and returns a
// partial snapshot when an engine does not expose those routes.
func (l *Library) ScrapeEngineTelemetry(ctx context.Context) (EngineTelemetrySnapshot, error) {
	snapshot := EngineTelemetrySnapshot{
		Schema:     EngineTelemetrySchema,
		ObservedAt: time.Now().UTC().Format(time.RFC3339Nano),
		Models:     []EngineModelTelemetry{},
	}
	if ctx == nil {
		ctx = context.Background()
	}
	if err := ctx.Err(); err != nil {
		return snapshot, err
	}
	tool := l.currentTool()
	if tool == nil || strings.TrimSpace(tool.StateDirectory) == "" {
		return snapshot, nil
	}
	targets := resolveEngineTelemetryTargets(tool.StateDirectory)
	if len(targets) == 0 {
		return snapshot, nil
	}
	client := newEngineTelemetryClient()
	defer client.CloseIdleConnections()

	results := make([]EngineModelTelemetry, len(targets))
	var wg sync.WaitGroup
	sem := make(chan struct{}, 4)
	for i := range targets {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			select {
			case sem <- struct{}{}:
				defer func() { <-sem }()
			case <-ctx.Done():
				results[i] = targetToModelTelemetry(targets[i])
				results[i].SlotsReason = "unreachable"
				results[i].MetricsReason = "unreachable"
				return
			}
			results[i] = scrapeEngineTarget(ctx, client, targets[i])
		}(i)
	}
	wg.Wait()
	sort.Slice(results, func(i, j int) bool { return results[i].ID < results[j].ID })
	snapshot.Models = results
	for i := range results {
		if results[i].SlotsAvailable || results[i].MetricsAvailable {
			snapshot.Available = true
			break
		}
	}
	return snapshot, ctx.Err()
}

func newEngineTelemetryClient() *http.Client {
	return &http.Client{
		Timeout: engineTelemetryScrapeTimeout,
		Transport: &http.Transport{
			Proxy:                 nil,
			DisableKeepAlives:     true,
			ResponseHeaderTimeout: engineTelemetryScrapeTimeout,
			DialContext:           (&net.Dialer{Timeout: engineTelemetryScrapeTimeout}).DialContext,
		},
		CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
	}
}

func resolveEngineTelemetryTargets(stateDir string) []engineTelemetryTarget {
	// A valid runtime-index is authoritative. Library files are read only when
	// that index is absent or invalid, so a stale loaded record cannot be scraped
	// after the index dropped the model.
	scan := readDiskModelRecords(stateDir)
	raw := make([]engineTelemetryTarget, 0, len(scan.records))
	seen := map[string]struct{}{}
	for _, rec := range scan.records {
		if _, ok := seen[rec.ID]; ok || strings.TrimSpace(rec.State) != "loaded" {
			continue
		}
		seen[rec.ID] = struct{}{}
		basis := EngineTelemetryBasisLibraryRecord
		if scan.fromRuntimeIndex {
			basis = EngineTelemetryBasisRuntimeIndex
		}
		target := buildEngineTelemetryTarget(
			rec.ID,
			rec.Engine,
			rec.Pool,
			basis,
			rec.BaseURL,
			rec.HealthURL,
			rec.SlotsURL,
			rec.MetricsURL,
			rec.APIKeyFile,
		)
		target.displayName = rec.DisplayName
		target.quant = rec.Quant
		target.contextTokens = rec.ContextTokens
		raw = append(raw, target)
	}
	if len(raw) > maxEngineTelemetryModels {
		raw = raw[:maxEngineTelemetryModels]
	}
	return raw
}

func buildEngineTelemetryTarget(id, engine, pool, basis, baseURL, healthURL, slots, metrics, keyFile string) engineTelemetryTarget {
	target := engineTelemetryTarget{
		id:     id,
		engine: engine,
		pool:   pool,
		basis:  basis,
	}
	base := strings.TrimSpace(baseURL)
	var baseHost string
	if base != "" {
		parsed, ok := parseLoopbackHTTPURL(base, true)
		if !ok {
			target.skipReason = "non_loopback"
			return target
		}
		baseHost = parsed.Host
		target.baseURL = parsed.Scheme + "://" + parsed.Host + strings.TrimSuffix(parsed.Path, "/v1")
	}
	if health := strings.TrimSpace(healthURL); health != "" {
		if !loopbackSameHost(health, baseHost) {
			target.skipReason = "host_mismatch"
			return target
		}
		target.healthURL = validatedLoopbackURL(health)
	}
	deriveLlama := engine == "llama.cpp" || engine == ""
	if engine == "" {
		target.engine = "llama.cpp"
		deriveLlama = true
	}
	deriveStrata := target.engine == "polystrata" || target.engine == "strata"
	slotsURL, slotsReject := resolveTelemetryEndpoint(base, baseHost, slots, "/slots", deriveLlama && slots == "")
	metricsURL, metricsReject := resolveTelemetryEndpoint(base, baseHost, metrics, "/metrics", (deriveLlama || deriveStrata) && metrics == "")
	if slotsReject != "" || metricsReject != "" {
		target.skipReason = slotsReject
		if target.skipReason == "" {
			target.skipReason = metricsReject
		}
		return target
	}
	target.slotsURL = slotsURL
	target.metricsURL = metricsURL
	if target.slotsURL == "" && target.metricsURL == "" && target.skipReason == "" {
		target.skipReason = "not_exposed"
	}
	if (slots == "" && slotsURL != "") || (metrics == "" && metricsURL != "") {
		if deriveStrata {
			target.basis = EngineTelemetryBasisDerivedStrata
		} else {
			target.basis = EngineTelemetryBasisDerivedLlama
		}
	}
	if strings.TrimSpace(keyFile) != "" {
		target.apiKey = readTelemetryAPIKey(keyFile)
	}
	return target
}

func loopbackSameHost(raw, baseHost string) bool {
	parsed, ok := parseLoopbackHTTPURL(raw, true)
	if !ok {
		return false
	}
	if baseHost == "" {
		return true
	}
	return strings.EqualFold(parsed.Host, baseHost)
}

func resolveTelemetryEndpoint(base, baseHost, explicit, derivePath string, derive bool) (string, string) {
	explicit = strings.TrimSpace(explicit)
	if explicit != "" {
		if strings.Contains(explicit, "://") {
			if !loopbackSameHost(explicit, baseHost) {
				if validatedLoopbackURL(explicit) == "" {
					return "", "non_loopback"
				}
				return "", "host_mismatch"
			}
			return validatedLoopbackURL(explicit), ""
		}
		if !strings.HasPrefix(explicit, "/") {
			explicit = "/" + explicit
		}
		resolved := loopbackEngineURL(base, explicit)
		if resolved == "" {
			return "", "non_loopback"
		}
		return resolved, ""
	}
	if !derive {
		return "", ""
	}
	resolved := loopbackEngineURL(base, derivePath)
	if resolved == "" {
		if strings.TrimSpace(base) == "" {
			return "", ""
		}
		return "", "non_loopback"
	}
	return resolved, ""
}

func loopbackEngineURL(base, path string) string {
	parsed, ok := parseLoopbackHTTPURL(base, true)
	if !ok {
		return ""
	}
	root := strings.TrimSuffix(parsed.Path, "/v1")
	if path == "" {
		return parsed.Scheme + "://" + parsed.Host + root
	}
	if !strings.HasPrefix(path, "/") {
		path = "/" + path
	}
	return parsed.Scheme + "://" + parsed.Host + root + path
}

func readTelemetryAPIKey(path string) string {
	if !isSafeAbsolutePath(path) {
		return ""
	}
	info, err := os.Lstat(path)
	if err != nil || !info.Mode().IsRegular() || info.Size() > maxDeployAPIKeyBytes {
		return ""
	}
	raw, err := readBounded(path, maxDeployAPIKeyBytes)
	if err != nil {
		return ""
	}
	key := strings.TrimSpace(string(raw))
	if key == "" || strings.ContainsAny(key, "\r\n\x00") {
		return ""
	}
	return key
}

func scrapeEngineTarget(ctx context.Context, client *http.Client, target engineTelemetryTarget) EngineModelTelemetry {
	model := targetToModelTelemetry(target)
	if target.skipReason != "" {
		model.SlotsReason = target.skipReason
		model.MetricsReason = target.skipReason
		return model
	}
	var slotsPiece, metricsPiece telemetryPiece
	var wg sync.WaitGroup
	wg.Add(2)
	go func() {
		defer wg.Done()
		slotsPiece = scrapeSlots(ctx, client, target)
	}()
	go func() {
		defer wg.Done()
		metricsPiece = scrapeMetrics(ctx, client, target)
	}()
	wg.Wait()
	model.SlotsAvailable = slotsPiece.available
	model.SlotsReason = slotsPiece.reason
	model.Slots = slotsPiece.slots
	model.MetricsAvailable = metricsPiece.available
	model.MetricsReason = metricsPiece.reason
	model.Metrics = metricsPiece.metrics
	model.PolyStrata = metricsPiece.polyStrata
	return model
}

type telemetryPiece struct {
	available  bool
	reason     string
	slots      *EngineSlotsSnapshot
	metrics    *EngineMetricsSnapshot
	polyStrata *PolyStrataMetricsSnapshot
}

func scrapeSlots(ctx context.Context, client *http.Client, target engineTelemetryTarget) telemetryPiece {
	if target.slotsURL == "" {
		return telemetryPiece{reason: "not_exposed"}
	}
	body, _, reason := scrapeLoopback(ctx, client, target.slotsURL, target)
	if reason != "" {
		return telemetryPiece{reason: reason}
	}
	slots, ok := parseSlotsBody(body)
	if !ok {
		return telemetryPiece{reason: "parse_error"}
	}
	return telemetryPiece{available: true, slots: &slots}
}

func scrapeMetrics(ctx context.Context, client *http.Client, target engineTelemetryTarget) telemetryPiece {
	if target.metricsURL == "" {
		return telemetryPiece{reason: "not_exposed"}
	}
	body, contentType, reason := scrapeLoopback(ctx, client, target.metricsURL, target)
	if reason != "" {
		return telemetryPiece{reason: reason}
	}
	trimmed := bytes.TrimSpace(body)
	isJSON := strings.Contains(strings.ToLower(contentType), "application/json") ||
		(len(trimmed) > 0 && trimmed[0] == '{')
	if isJSON {
		poly, ok := parsePolyStrataMetrics(trimmed)
		if !ok {
			return telemetryPiece{reason: "parse_error"}
		}
		return telemetryPiece{available: true, polyStrata: &poly}
	}
	metrics, ok := parseLlamaMetrics(body)
	if !ok {
		return telemetryPiece{reason: "parse_error"}
	}
	return telemetryPiece{available: true, metrics: &metrics}
}

func scrapeLoopback(ctx context.Context, client *http.Client, rawURL string, target engineTelemetryTarget) ([]byte, string, string) {
	if _, ok := parseLoopbackHTTPURL(rawURL, true); !ok {
		return nil, "", "non_loopback"
	}
	reqCtx, cancel := context.WithTimeout(ctx, engineTelemetryScrapeTimeout)
	defer cancel()
	request, err := http.NewRequestWithContext(reqCtx, http.MethodGet, rawURL, nil)
	if err != nil {
		return nil, "", "unreachable"
	}
	request.Header.Set("Accept", "application/json, text/plain")
	request.Header.Set("User-Agent", "linger-computer-daemon")
	if target.apiKey != "" {
		request.Header.Set("Authorization", "Bearer "+target.apiKey)
	}
	response, err := client.Do(request)
	if err != nil {
		return nil, "", "unreachable"
	}
	defer response.Body.Close()
	contentType := response.Header.Get("Content-Type")
	switch response.StatusCode {
	case http.StatusNotFound, http.StatusNotImplemented:
		_, _ = io.Copy(io.Discard, io.LimitReader(response.Body, maxEngineTelemetryBody))
		return nil, contentType, "not_supported"
	case http.StatusUnauthorized, http.StatusForbidden:
		_, _ = io.Copy(io.Discard, io.LimitReader(response.Body, maxEngineTelemetryBody))
		return nil, contentType, "unauthorized"
	}
	if response.StatusCode < 200 || response.StatusCode >= 300 {
		_, _ = io.Copy(io.Discard, io.LimitReader(response.Body, maxEngineTelemetryBody))
		return nil, contentType, "http_error"
	}
	body, err := io.ReadAll(io.LimitReader(response.Body, maxEngineTelemetryBody+1))
	if err != nil {
		return nil, contentType, "unreachable"
	}
	if len(body) > maxEngineTelemetryBody {
		return nil, contentType, "response_too_large"
	}
	return body, contentType, ""
}

func parseSlotsBody(body []byte) (EngineSlotsSnapshot, bool) {
	trimmed := bytes.TrimSpace(body)
	if len(trimmed) == 0 || trimmed[0] == 'n' {
		return EngineSlotsSnapshot{}, false
	}
	if trimmed[0] == '[' {
		var slots []rawEngineSlot
		if err := json.Unmarshal(trimmed, &slots); err != nil {
			return EngineSlotsSnapshot{}, false
		}
		return slotsSnapshot(slots, nil, nil, nil), true
	}
	if trimmed[0] != '{' {
		return EngineSlotsSnapshot{}, false
	}
	var doc struct {
		TotalSlots *int            `json:"total_slots"`
		BusySlots  *int            `json:"busy_slots"`
		IdleSlots  *int            `json:"idle_slots"`
		Slots      []rawEngineSlot `json:"slots"`
	}
	if err := json.Unmarshal(trimmed, &doc); err != nil {
		return EngineSlotsSnapshot{}, false
	}
	if doc.Slots == nil && doc.TotalSlots == nil {
		return EngineSlotsSnapshot{}, false
	}
	return slotsSnapshot(doc.Slots, doc.TotalSlots, doc.BusySlots, doc.IdleSlots), true
}

type rawEngineSlotTimings struct {
	PromptN            *float64 `json:"prompt_n"`
	PromptMs           *float64 `json:"prompt_ms"`
	PromptPerSecond    *float64 `json:"prompt_per_second"`
	PredictedN         *float64 `json:"predicted_n"`
	PredictedMs        *float64 `json:"predicted_ms"`
	PredictedPerSecond *float64 `json:"predicted_per_second"`
	CacheN             *float64 `json:"cache_n"`
}

type rawEngineSlot struct {
	ID                any                   `json:"id"`
	IsProcessing      bool                  `json:"is_processing"`
	State             any                   `json:"state"`
	NCtx              *float64              `json:"n_ctx"`
	NPast             *float64              `json:"n_past"`
	NDecoded          *float64              `json:"n_decoded"`
	NPrompt           *float64              `json:"n_prompt"`
	NPromptTokens     *float64              `json:"n_prompt_tokens"`
	CacheTokens       *float64              `json:"cache_tokens"`
	NCache            *float64              `json:"n_cache"`
	NCached           *float64              `json:"n_cached"`
	TTokenGeneration  *float64              `json:"t_token_generation"`
	TPromptProcessing *float64              `json:"t_prompt_processing"`
	Timings           *rawEngineSlotTimings `json:"timings"`
}

func slotsSnapshot(raw []rawEngineSlot, total, busy, idle *int) EngineSlotsSnapshot {
	if len(raw) > maxEngineTelemetrySlots {
		raw = raw[:maxEngineTelemetrySlots]
	}
	slots := make([]EngineSlotSnapshot, 0, len(raw))
	computedBusy := 0
	for i, slot := range raw {
		item := EngineSlotSnapshot{
			ID:                slotID(slot.ID, i),
			IsProcessing:      slot.IsProcessing,
			State:             normalizeSlotState(slot.State),
			NCtx:              floatToIntPtr(slot.NCtx),
			NPast:             floatToIntPtr(slot.NPast),
			NDecoded:          floatToIntPtr(slot.NDecoded),
			NPrompt:           firstIntPtr(slot.NPrompt, slot.NPromptTokens),
			NCached:           firstIntPtr(slot.CacheTokens, slot.NCache, slot.NCached),
			TTokenGeneration:  finiteFloatPtr(slot.TTokenGeneration),
			TPromptProcessing: finiteFloatPtr(slot.TPromptProcessing),
		}
		if slot.Timings != nil {
			timings := EngineSlotTimings{
				PromptN:            floatToIntPtr(slot.Timings.PromptN),
				PromptMs:           nonNegFiniteFloatPtr(slot.Timings.PromptMs),
				PromptPerSecond:    nonNegFiniteFloatPtr(slot.Timings.PromptPerSecond),
				PredictedN:         floatToIntPtr(slot.Timings.PredictedN),
				PredictedMs:        nonNegFiniteFloatPtr(slot.Timings.PredictedMs),
				PredictedPerSecond: nonNegFiniteFloatPtr(slot.Timings.PredictedPerSecond),
				CacheN:             floatToIntPtr(slot.Timings.CacheN),
			}
			if timings.PromptN != nil || timings.PromptMs != nil || timings.PromptPerSecond != nil ||
				timings.PredictedN != nil || timings.PredictedMs != nil || timings.PredictedPerSecond != nil ||
				timings.CacheN != nil {
				item.Timings = &timings
			}
			if item.NPrompt == nil {
				item.NPrompt = timings.PromptN
			}
			if item.NCached == nil {
				item.NCached = timings.CacheN
			}
			if item.TPromptProcessing == nil {
				item.TPromptProcessing = timings.PromptMs
			}
		}
		if item.IsProcessing {
			computedBusy++
		}
		slots = append(slots, item)
	}
	snapshot := EngineSlotsSnapshot{
		TotalSlots: len(slots),
		BusySlots:  computedBusy,
		IdleSlots:  len(slots) - computedBusy,
		Slots:      slots,
	}
	if total != nil && *total >= 0 {
		snapshot.TotalSlots = *total
	}
	if busy != nil && *busy >= 0 {
		snapshot.BusySlots = *busy
	}
	if idle != nil && *idle >= 0 {
		snapshot.IdleSlots = *idle
	}
	return snapshot
}

func parseLlamaMetrics(body []byte) (EngineMetricsSnapshot, bool) {
	text := string(body)
	if strings.TrimSpace(text) == "" {
		return EngineMetricsSnapshot{}, false
	}
	var metrics EngineMetricsSnapshot
	found := false
	for _, line := range strings.Split(text, "\n") {
		name, value, ok := parsePrometheusSample(line)
		if !ok {
			continue
		}
		if assignLlamaMetric(&metrics, name, value) {
			found = true
		}
	}
	if !found {
		return EngineMetricsSnapshot{}, false
	}
	return metrics, true
}

func parsePrometheusSample(line string) (string, float64, bool) {
	line = strings.TrimSpace(strings.TrimRight(line, "\r"))
	if line == "" || strings.HasPrefix(line, "#") {
		return "", 0, false
	}
	nameEnd := 0
	for nameEnd < len(line) {
		c := line[nameEnd]
		if (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') || c == '_' || c == ':' {
			nameEnd++
			continue
		}
		break
	}
	if nameEnd == 0 || line[0] >= '0' && line[0] <= '9' {
		return "", 0, false
	}
	name := line[:nameEnd]
	rest := strings.TrimSpace(line[nameEnd:])
	if strings.HasPrefix(rest, "{") {
		end := strings.IndexByte(rest, '}')
		if end < 0 {
			return "", 0, false
		}
		rest = strings.TrimSpace(rest[end+1:])
	}
	fields := strings.Fields(rest)
	if len(fields) == 0 {
		return "", 0, false
	}
	value, err := strconv.ParseFloat(fields[0], 64)
	if err != nil || math.IsNaN(value) || math.IsInf(value, 0) {
		return "", 0, false
	}
	return name, value, true
}

func assignLlamaMetric(metrics *EngineMetricsSnapshot, name string, value float64) bool {
	switch name {
	case "llamacpp:requests_processing":
		setFloat(&metrics.RequestsProcessing, value)
	case "llamacpp:requests_deferred":
		setFloat(&metrics.RequestsDeferred, value)
	case "llamacpp:prompt_tokens_total":
		setFloat(&metrics.PromptTokensTotal, value)
	case "llamacpp:prompt_tokens_cached_total":
		setFloat(&metrics.PromptTokensCachedTotal, value)
	case "llamacpp:tokens_predicted_total":
		setFloat(&metrics.TokensPredictedTotal, value)
	case "llamacpp:prompt_seconds_total":
		setFloat(&metrics.PromptSecondsTotal, value)
	case "llamacpp:tokens_predicted_seconds_total":
		setFloat(&metrics.TokensPredictedSecondsTotal, value)
	case "llamacpp:prompt_tokens_seconds":
		setFloat(&metrics.PromptTokensSeconds, value)
	case "llamacpp:predicted_tokens_seconds":
		setFloat(&metrics.PredictedTokensSeconds, value)
	case "llamacpp:kv_cache_usage_ratio":
		setFloat(&metrics.KVCacheUsageRatio, value)
	case "llamacpp:n_busy_slots_per_decode":
		setFloat(&metrics.NBusySlotsPerDecode, value)
	default:
		return false
	}
	return true
}

func setFloat(dst **float64, value float64) {
	if *dst != nil {
		return
	}
	copied := value
	*dst = &copied
}

func targetToModelTelemetry(target engineTelemetryTarget) EngineModelTelemetry {
	return EngineModelTelemetry{
		ID:            target.id,
		DisplayName:   target.displayName,
		Quant:         target.quant,
		ContextTokens: target.contextTokens,
		Engine:        target.engine,
		Pool:          target.pool,
		Basis:         target.basis,
		BaseURL:       target.baseURL,
		HealthURL:     target.healthURL,
		SlotsURL:      target.slotsURL,
		MetricsURL:    target.metricsURL,
	}
}

func engineFromPlan(raw json.RawMessage, launchRuntime string) string {
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 || string(trimmed) == "null" {
		return engineFromLaunch(launchRuntime)
	}
	if trimmed[0] == '"' {
		var name string
		if err := json.Unmarshal(trimmed, &name); err == nil {
			return normalizeEngineName(name)
		}
	}
	var doc struct {
		Build   string `json:"build"`
		Binary  string `json:"binary"`
		Runtime string `json:"runtime"`
	}
	if err := json.Unmarshal(trimmed, &doc); err != nil {
		return engineFromLaunch(launchRuntime)
	}
	build := strings.ToLower(strings.TrimSpace(doc.Build))
	switch {
	case strings.HasPrefix(build, "strata-poly"):
		return "polystrata"
	case strings.HasPrefix(build, "strata"):
		return "strata"
	case strings.HasPrefix(build, "mlx") || strings.Contains(strings.ToLower(doc.Binary), "mlx"):
		return "mlx"
	}
	if strings.TrimSpace(doc.Runtime) != "" {
		return normalizeEngineName(doc.Runtime)
	}
	return engineFromLaunch(launchRuntime)
}

func engineFromLaunch(runtime string) string {
	if strings.TrimSpace(runtime) == "" {
		return "llama.cpp"
	}
	return normalizeEngineName(runtime)
}

func normalizeEngineName(raw string) string {
	switch strings.ToLower(strings.TrimSpace(raw)) {
	case "", "llama.cpp", "llamacpp", "llama-cpp", "llama":
		return "llama.cpp"
	case "polystrata", "strata-poly":
		return "polystrata"
	case "strata":
		return "strata"
	case "mlx", "mlx-lm":
		return "mlx"
	default:
		return strings.TrimSpace(raw)
	}
}

func derefString(value *string) string {
	if value == nil {
		return ""
	}
	return strings.TrimSpace(*value)
}

func slotID(value any, fallback int) int {
	switch typed := value.(type) {
	case float64:
		if typed >= 0 && typed <= float64(math.MaxInt) {
			return int(typed)
		}
	case json.Number:
		if parsed, err := typed.Int64(); err == nil && parsed >= 0 {
			return int(parsed)
		}
	case string:
		if parsed, err := strconv.Atoi(strings.TrimSpace(typed)); err == nil && parsed >= 0 {
			return parsed
		}
	}
	return fallback
}

func floatToIntPtr(value *float64) *int {
	if value == nil || math.IsNaN(*value) || math.IsInf(*value, 0) || *value < 0 {
		return nil
	}
	converted := int(*value)
	return &converted
}
