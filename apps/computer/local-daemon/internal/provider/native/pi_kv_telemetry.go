package native

import (
	"encoding/json"
	"io"
	"log/slog"
	"math"
	"net/url"
	"os"
	"path/filepath"
	"strings"
)

// piKVCacheStatusKey names the fire-and-forget extension status update carrying
// per-turn KV prefix telemetry from pi-mcp.mjs before message_end settles.
const piKVCacheStatusKey = "linger.kv_cache"

const (
	piTurnKVCacheEvent       = "pi.turn.kv_cache"
	piModelsConfigReadBudget = 512 << 10
)

type piKVCacheMeta struct {
	TurnIndex           *int   `json:"turnIndex"`
	Provider            string `json:"provider"`
	Model               string `json:"model"`
	StrataPinActive     bool   `json:"strataPinActive"`
	InputTokens         *int64 `json:"inputTokens"`
	CacheReadTokens     *int64 `json:"cacheReadTokens"`
	CacheWriteTokens    *int64 `json:"cacheWriteTokens"`
	OutputTokens        *int64 `json:"outputTokens"`
	DeferredToolsLoaded *bool  `json:"deferredToolsLoaded"`
}

type piProviderEndpointMeta struct {
	BaseURL string `json:"baseUrl"`
	API     string `json:"api"`
}

type piTurnKVCacheObservation struct {
	operationID         string
	turnIndex           int
	requestIndex        int
	provider            string
	model               string
	engine              string
	inputTokens         int64
	cacheReadTokens     int64
	cacheWriteTokens    int64
	promptTokens        int64
	outputTokens        int64
	kvHitRatio          float64
	deferredToolsLoaded bool
}

func normalizePiLocalEngine(engine string) string {
	switch strings.ToLower(strings.TrimSpace(engine)) {
	case "polystrata", "strata", "strata-poly":
		return "polystrata"
	case "mlx", "mlx-lm":
		return "mlx"
	case "llama.cpp", "llamacpp", "llama-cpp", "llama":
		return "llama.cpp"
	default:
		return ""
	}
}

// IsPolyStrataLocalEngine reports whether engine identifies a managed
// PolyStrata local serving backend.
func IsPolyStrataLocalEngine(engine string) bool {
	return normalizePiLocalEngine(engine) == "polystrata"
}

func piSaturatingAddInt64(a, b int64) int64 {
	if a <= 0 {
		return max(b, 0)
	}
	if b <= 0 {
		return a
	}
	if a > math.MaxInt64-b {
		return math.MaxInt64
	}
	return a + b
}

// piLoadProviderEndpoints snapshots non-secret provider endpoint metadata from
// Pi's models.json at launch so local loopback OpenAI-compatible endpoints are
// classified without mid-turn file reads.
func piLoadProviderEndpoints(agentDir string) map[string]piProviderEndpointMeta {
	agentDir = strings.TrimSpace(agentDir)
	if agentDir == "" {
		return nil
	}
	file, err := os.Open(filepath.Join(agentDir, "models.json"))
	if err != nil {
		return nil
	}
	defer file.Close()
	raw, err := io.ReadAll(io.LimitReader(file, piModelsConfigReadBudget+1))
	if err != nil || len(raw) > piModelsConfigReadBudget {
		return nil
	}
	var doc struct {
		Providers map[string]piProviderEndpointMeta `json:"providers"`
	}
	if json.Unmarshal(raw, &doc) != nil || len(doc.Providers) == 0 {
		return nil
	}
	out := make(map[string]piProviderEndpointMeta, len(doc.Providers))
	for id, meta := range doc.Providers {
		normalized := strings.ToLower(strings.TrimSpace(id))
		if normalized == "" {
			continue
		}
		out[normalized] = piProviderEndpointMeta{
			BaseURL: strings.TrimSpace(meta.BaseURL),
			API:     strings.TrimSpace(meta.API),
		}
	}
	return out
}

func piSplitProviderModel(rawProvider, rawModel, fallbackQualified string) (string, string) {
	provider := strings.TrimSpace(rawProvider)
	model := strings.TrimSpace(rawModel)
	if provider == "" && model != "" {
		if prefix, rest, ok := strings.Cut(model, "/"); ok && prefix != "" && rest != "" {
			provider, model = prefix, rest
		}
	} else if provider != "" && strings.HasPrefix(model, provider+"/") {
		model = strings.TrimPrefix(model, provider+"/")
	}
	if provider == "" && model == "" && strings.TrimSpace(fallbackQualified) != "" {
		return piSplitProviderModel("", fallbackQualified, "")
	}
	return provider, model
}

func piIsLocalModelsProvider(provider string) bool {
	return provider == "localmodels" ||
		provider == "localmodels-library" ||
		provider == "localmodels-llm" ||
		strings.HasPrefix(provider, "localmodels-lib-")
}

func piIsByokProvider(provider string) bool {
	return provider == "localmodels-byok" || strings.HasPrefix(provider, "localmodels-byok-")
}

func piIsLoopbackBaseURL(rawURL string) bool {
	rawURL = strings.TrimSpace(rawURL)
	if rawURL == "" {
		return false
	}
	parsed, err := url.Parse(rawURL)
	if err != nil || (parsed.Scheme != "http" && parsed.Scheme != "https") {
		return false
	}
	host := strings.ToLower(strings.Trim(parsed.Hostname(), "[]"))
	return host == "127.0.0.1" || host == "localhost" || host == "::1"
}

func piIsOpenAICompatibleAPI(api string) bool {
	api = strings.ToLower(strings.TrimSpace(api))
	return api == "" || api == "openai-completions" || api == "openai-responses"
}

// piClassifyEngine classifies the serving engine purely from structured runtime
// fields: active strata_pin, library-reported localEngine, explicit provider
// IDs, and models.json loopback OpenAI endpoint metadata.
func piClassifyEngine(provider, localEngine, baseURL, api string, strataPinActive bool) string {
	if strataPinActive {
		return "polystrata"
	}
	if normalizedLocal := normalizePiLocalEngine(localEngine); normalizedLocal != "" {
		return normalizedLocal
	}
	normalizedProvider := strings.ToLower(strings.TrimSpace(provider))
	if piIsByokProvider(normalizedProvider) {
		return normalizedProvider
	}
	switch {
	case normalizedProvider == "polystrata" ||
		normalizedProvider == "strata-poly" ||
		normalizedProvider == "strata" ||
		strings.HasPrefix(normalizedProvider, "polystrata-") ||
		strings.HasPrefix(normalizedProvider, "strata-poly-") ||
		strings.HasPrefix(normalizedProvider, "strata-"):
		return "polystrata"
	case normalizedProvider == "mlx" ||
		normalizedProvider == "mlx-lm" ||
		strings.HasPrefix(normalizedProvider, "mlx-"):
		return "mlx"
	case normalizedProvider == "llama.cpp" ||
		normalizedProvider == "llamacpp" ||
		normalizedProvider == "llama-cpp" ||
		piIsLocalModelsProvider(normalizedProvider) ||
		(piIsLoopbackBaseURL(baseURL) && piIsOpenAICompatibleAPI(api)):
		return "llama.cpp"
	case normalizedProvider != "":
		return normalizedProvider
	default:
		return "cloud"
	}
}

func piKVCacheHitRatio(cacheRead, promptTokens int64) float64 {
	if promptTokens <= 0 || cacheRead <= 0 {
		return 0
	}
	if cacheRead >= promptTokens {
		return 1
	}
	return math.Round((float64(cacheRead)/float64(promptTokens))*1e6) / 1e6
}

func (t *piTurn) observeKVCache(payload string) {
	var meta piKVCacheMeta
	if json.Unmarshal([]byte(payload), &meta) != nil {
		return
	}
	t.mu.Lock()
	defer t.mu.Unlock()
	t.pendingKVCache = &meta
}

// buildTurnKVCacheObservationLocked combines normalized assistant message usage
// with any preceding pi-mcp.mjs linger.kv_cache snapshot. Callers must hold
// t.mu and pass fallbackModel resolved before taking t.mu so p.mu -> t.mu lock
// ordering is preserved.
func (t *piTurn) buildTurnKVCacheObservationLocked(message piWireMessage, fallbackModel string, endpoints map[string]piProviderEndpointMeta) (piTurnKVCacheObservation, bool) {
	kvMeta := t.pendingKVCache
	t.pendingKVCache = nil
	currentTurnIndex := t.turnIndex
	if !t.sawTurnStart {
		t.turnIndex++
	}
	if message.Usage == nil && kvMeta == nil {
		return piTurnKVCacheObservation{}, false
	}
	var count TokenCount
	if message.Usage != nil {
		count = message.Usage.count()
		// Adopt pi-mcp.mjs timings.cache_n fallback when Pi's OpenAI parser
		// saw zero cacheRead/cacheWrite because cached_tokens was omitted.
		if count.CacheRead == 0 && count.CacheWrite == 0 && kvMeta != nil && kvMeta.CacheReadTokens != nil && *kvMeta.CacheReadTokens > 0 {
			count.CacheRead = *kvMeta.CacheReadTokens
			if kvMeta.InputTokens != nil {
				count.Input = max(*kvMeta.InputTokens, 0)
			}
			if kvMeta.CacheWriteTokens != nil {
				count.CacheWrite = max(*kvMeta.CacheWriteTokens, 0)
			}
		}
	} else {
		if kvMeta.InputTokens != nil {
			count.Input = max(*kvMeta.InputTokens, 0)
		}
		if kvMeta.OutputTokens != nil {
			count.Output = max(*kvMeta.OutputTokens, 0)
		}
		if kvMeta.CacheReadTokens != nil {
			count.CacheRead = max(*kvMeta.CacheReadTokens, 0)
		}
		if kvMeta.CacheWriteTokens != nil {
			count.CacheWrite = max(*kvMeta.CacheWriteTokens, 0)
		}
	}
	// Pi normalizes usage.input across OpenAI, Responses, and Anthropic by
	// subtracting cacheRead and cacheWrite from total prompt tokens, so full
	// prompt length is input + cacheRead + cacheWrite. Reject zeroed usage
	// (such as pre-response errors or aborted turns) so bogus 0% entries are
	// never emitted.
	promptTokens := piSaturatingAddInt64(piSaturatingAddInt64(count.Input, count.CacheRead), count.CacheWrite)
	if promptTokens <= 0 {
		return piTurnKVCacheObservation{}, false
	}
	kvHitRatio := piKVCacheHitRatio(count.CacheRead, promptTokens)

	turnIndex := currentTurnIndex
	if kvMeta != nil && kvMeta.TurnIndex != nil && *kvMeta.TurnIndex >= 0 {
		turnIndex = *kvMeta.TurnIndex
	}
	deferredLoaded := t.deferredToolsLoaded
	if kvMeta != nil && kvMeta.DeferredToolsLoaded != nil {
		deferredLoaded = *kvMeta.DeferredToolsLoaded
	}
	rawProvider, rawModel := message.Provider, message.Model
	if kvMeta != nil {
		if strings.TrimSpace(rawProvider) == "" {
			rawProvider = kvMeta.Provider
		}
		if strings.TrimSpace(rawModel) == "" {
			rawModel = kvMeta.Model
		}
	}
	provider, model := piSplitProviderModel(rawProvider, rawModel, fallbackModel)

	strataPinActive := t.strataPinActive ||
		(t.proc != nil && t.proc.strataPinActive) ||
		(kvMeta != nil && kvMeta.StrataPinActive)
	var endpoint piProviderEndpointMeta
	if endpoints != nil {
		endpoint = endpoints[strings.ToLower(provider)]
	}
	requestIndex := t.kvRequestIndex
	t.kvRequestIndex++
	engine := piClassifyEngine(provider, t.localEngine, endpoint.BaseURL, endpoint.API, strataPinActive)
	return piTurnKVCacheObservation{
		operationID:         t.operationID,
		turnIndex:           turnIndex,
		requestIndex:        requestIndex,
		provider:            provider,
		model:               model,
		engine:              engine,
		inputTokens:         count.Input,
		cacheReadTokens:     count.CacheRead,
		cacheWriteTokens:    count.CacheWrite,
		promptTokens:        promptTokens,
		outputTokens:        count.Output,
		kvHitRatio:          kvHitRatio,
		deferredToolsLoaded: deferredLoaded,
	}, true
}

func (t *piTurn) logTurnKVCache(obs piTurnKVCacheObservation) {
	logger := t.logger
	if logger == nil {
		logger = slog.Default()
	}
	logger.Info(piTurnKVCacheEvent,
		"operation_id", obs.operationID,
		"turn_index", obs.turnIndex,
		"request_index", obs.requestIndex,
		"provider", obs.provider,
		"model", obs.model,
		"engine", obs.engine,
		"input_tokens", obs.inputTokens,
		"cache_read_tokens", obs.cacheReadTokens,
		"cache_write_tokens", obs.cacheWriteTokens,
		"prompt_tokens", obs.promptTokens,
		"output_tokens", obs.outputTokens,
		"kv_hit_ratio", obs.kvHitRatio,
		"deferred_tools_loaded", obs.deferredToolsLoaded,
	)
}
