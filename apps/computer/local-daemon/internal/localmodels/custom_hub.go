package localmodels

import (
	"context"
	"encoding/json"
	"errors"
	"log/slog"
	"math"
	"regexp"
	"runtime"
	"slices"
	"strings"
	"unicode/utf8"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider/redact"
	wire "github.com/simplexai-labs/linger/contracts-go/runnergateway"
)

// CustomHubError reports a structured failure from a synchronous custom hub
// search or probe call. Message is always scrubbed of transient tokens.
type CustomHubError struct {
	Code      string
	Message   string
	Retryable bool
}

func (e *CustomHubError) Error() string {
	if e.Message != "" {
		return e.Code + ": " + e.Message
	}
	return e.Code
}

const (
	customSearchSchema = "localmodels.library-custom-search/v1"
	customProbeSchema  = "localmodels.library-custom-probe/v1"
	maxCustomOutput    = 4 << 20
	maxCustomFilePath  = 512
)

// wireIDPattern matches #/$defs/Id in contracts/runner-gateway/envelope.schema.json.
var wireIDPattern = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$`)

func sanitizeNonNegativeFloat(value *float64) *float64 {
	if value == nil || math.IsNaN(*value) || math.IsInf(*value, 0) || *value < 0 {
		return nil
	}
	v := *value
	return &v
}

var customRepoSegmentPattern = regexp.MustCompile(`^[A-Za-z0-9._-]+$`)

func hasASCIIControl(value string) bool {
	for _, r := range value {
		if r < 0x20 || r == 0x7f {
			return true
		}
	}
	return false
}

func hasWindowsDrivePrefix(value string) bool {
	if len(value) < 2 || value[1] != ':' {
		return false
	}
	c := value[0]
	return (c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z')
}

// ValidCustomFilePath reports whether path is a clean POSIX relative repository
// file path (no leading slash, backslashes, Windows drive prefixes, dot/dot-dot
// segments, empty segments, or ASCII control bytes).
func ValidCustomFilePath(path string) bool {
	if path == "" || utf8.RuneCountInString(path) > maxCustomFilePath {
		return false
	}
	if strings.ContainsRune(path, '\\') || hasASCIIControl(path) || hasWindowsDrivePrefix(path) {
		return false
	}
	for _, seg := range strings.Split(path, "/") {
		if seg == "" || seg == "." || seg == ".." || hasWindowsDrivePrefix(seg) {
			return false
		}
	}
	return true
}

// ValidCustomRepoID reports whether repoID is a strict owner/name hub
// repository identifier free of path-traversal segments, whitespace, or control bytes.
func ValidCustomRepoID(repoID string) bool {
	if repoID == "" || utf8.RuneCountInString(repoID) > 256 || hasASCIIControl(repoID) {
		return false
	}
	owner, name, ok := strings.Cut(repoID, "/")
	if !ok || strings.ContainsRune(name, '/') {
		return false
	}
	for _, seg := range []string{owner, name} {
		if seg == "" || seg == "." || seg == ".." || !customRepoSegmentPattern.MatchString(seg) {
			return false
		}
	}
	return true
}

// ValidCustomRevision reports whether revision is a safe non-empty hub git ref
// or commit SHA free of traversal segments, whitespace, backslashes, or control bytes.
func ValidCustomRevision(revision string) bool {
	if revision == "" || utf8.RuneCountInString(revision) > 128 || hasASCIIControl(revision) {
		return false
	}
	if strings.ContainsAny(revision, "\\ \t\r\n") || strings.Contains(revision, "..") {
		return false
	}
	for _, seg := range strings.Split(revision, "/") {
		if seg == "" || seg == "." || seg == ".." {
			return false
		}
	}
	return true
}

func validCustomFilePath(path string) bool {
	return ValidCustomFilePath(path)
}

func (t Tool) runCustomSearch(
	ctx context.Context,
	environment map[string]string,
	tempDir string,
	req wire.LocalModelCustomSearchInput,
) (wire.LocalModelCustomSearchResult, error) {
	if !t.installed() {
		return wire.LocalModelCustomSearchResult{}, &CustomHubError{
			Code:    CodeToolNotInstalled,
			Message: "The localmodels tool is not installed on this Computer.",
		}
	}
	stdin, err := json.Marshal(req)
	if err != nil {
		return wire.LocalModelCustomSearchResult{}, &CustomHubError{
			Code:    "INVALID_REPO_SPEC",
			Message: "Custom model search input is invalid.",
		}
	}
	defer clear(stdin)
	args := []string{"-P", "-s", "-m", "localmodels", "library", "custom", "search", "--config-stdin", "--base-dir", t.BaseDirectory, "--json"}
	stdout, stderrBytes, exitCode, runErr := t.runBuffered(ctx, environment, tempDir, "custom-search", maxCustomOutput, args, stdin)
	if exitCode != 0 && len(stderrBytes) > 0 {
		slog.Debug("local_models.tool_stderr", "action", "custom_search", "stderr", redact.TextWithSecrets(string(stderrBytes), req.Token))
	}
	if runErr != nil {
		if errors.Is(runErr, context.DeadlineExceeded) || errors.Is(ctx.Err(), context.DeadlineExceeded) {
			return wire.LocalModelCustomSearchResult{}, &CustomHubError{
				Code:      "HUB_UNREACHABLE",
				Message:   "Custom model search timed out on this Computer.",
				Retryable: true,
			}
		}
		return wire.LocalModelCustomSearchResult{}, &CustomHubError{
			Code:      CodeToolFailed,
			Message:   "Could not run custom model search on this Computer.",
			Retryable: true,
		}
	}
	doc := lastJSONDocument(stdout)
	if exitCode != 0 {
		return wire.LocalModelCustomSearchResult{}, parseCustomHubFailure(doc, "Custom model search failed on this Computer.", req.Token)
	}
	var envelope struct {
		Schema string `json:"schema"`
		OK     bool   `json:"ok"`
	}
	if len(doc) == 0 || json.Unmarshal(doc, &envelope) != nil || envelope.Schema != customSearchSchema || !envelope.OK {
		return wire.LocalModelCustomSearchResult{}, parseCustomHubFailure(doc, "Custom model search returned an unreadable response.", req.Token)
	}
	var result wire.LocalModelCustomSearchResult
	if err := json.Unmarshal(doc, &result); err != nil {
		return wire.LocalModelCustomSearchResult{}, &CustomHubError{
			Code:      CodeToolFailed,
			Message:   "Custom model search returned an unreadable response.",
			Retryable: true,
		}
	}
	return sanitizeCustomSearchResult(result, req.Token), nil
}

func (t Tool) runCustomProbe(
	ctx context.Context,
	environment map[string]string,
	tempDir string,
	req wire.LocalModelCustomProbeInput,
) (wire.LocalModelCustomProbeResult, error) {
	if !t.installed() {
		return wire.LocalModelCustomProbeResult{}, &CustomHubError{
			Code:    CodeToolNotInstalled,
			Message: "The localmodels tool is not installed on this Computer.",
		}
	}
	stdin, err := json.Marshal(req)
	if err != nil {
		return wire.LocalModelCustomProbeResult{}, &CustomHubError{
			Code:    "INVALID_REPO_SPEC",
			Message: "Custom model probe input is invalid.",
		}
	}
	defer clear(stdin)
	args := []string{"-P", "-s", "-m", "localmodels", "library", "custom", "probe", "--config-stdin", "--base-dir", t.BaseDirectory, "--json"}
	stdout, stderrBytes, exitCode, runErr := t.runBuffered(ctx, environment, tempDir, "custom-probe", maxCustomOutput, args, stdin)
	if exitCode != 0 && len(stderrBytes) > 0 {
		slog.Debug("local_models.tool_stderr", "action", "custom_probe", "stderr", redact.TextWithSecrets(string(stderrBytes), req.Token))
	}
	if runErr != nil {
		if errors.Is(runErr, context.DeadlineExceeded) || errors.Is(ctx.Err(), context.DeadlineExceeded) {
			return wire.LocalModelCustomProbeResult{}, &CustomHubError{
				Code:      "HUB_UNREACHABLE",
				Message:   "Custom model probe timed out on this Computer.",
				Retryable: true,
			}
		}
		return wire.LocalModelCustomProbeResult{}, &CustomHubError{
			Code:      CodeToolFailed,
			Message:   "Could not run custom model probe on this Computer.",
			Retryable: true,
		}
	}
	doc := lastJSONDocument(stdout)
	if exitCode != 0 {
		return wire.LocalModelCustomProbeResult{}, parseCustomHubFailure(doc, "Custom model probe failed on this Computer.", req.Token)
	}
	var envelope struct {
		Schema string `json:"schema"`
		OK     bool   `json:"ok"`
	}
	if len(doc) == 0 || json.Unmarshal(doc, &envelope) != nil || envelope.Schema != customProbeSchema || !envelope.OK {
		return wire.LocalModelCustomProbeResult{}, parseCustomHubFailure(doc, "Custom model probe returned an unreadable response.", req.Token)
	}
	var result wire.LocalModelCustomProbeResult
	if err := json.Unmarshal(doc, &result); err != nil {
		return wire.LocalModelCustomProbeResult{}, &CustomHubError{
			Code:      CodeToolFailed,
			Message:   "Custom model probe returned an unreadable response.",
			Retryable: true,
		}
	}
	return sanitizeCustomProbeResult(result, req.Token)
}

func parseCustomHubFailure(doc []byte, fallback, token string) *CustomHubError {
	var body struct {
		Code    string `json:"code"`
		Message string `json:"message"`
		Detail  string `json:"detail"`
	}
	if len(doc) > 0 && json.Unmarshal(doc, &body) == nil {
		code := strings.TrimSpace(body.Code)
		if !wireIDPattern.MatchString(code) {
			code = CodeToolFailed
		}
		rawMsg := strings.TrimSpace(body.Message)
		if rawMsg == "" {
			rawMsg = strings.TrimSpace(body.Detail)
		}
		msg := fallback
		if rawMsg != "" {
			if sanitized := clip(strings.TrimSpace(redact.TextWithSecrets(rawMsg, token)), 1000); sanitized != "" {
				msg = sanitized
			}
		}
		return &CustomHubError{
			Code:      code,
			Message:   msg,
			Retryable: code == "HUB_UNREACHABLE" || code == "NETWORK_UNAVAILABLE" || code == CodeToolFailed,
		}
	}
	return &CustomHubError{
		Code:      CodeToolFailed,
		Message:   fallback,
		Retryable: true,
	}
}

func normalizeArch(arch string) string {
	switch arch {
	case "amd64":
		return "x86_64"
	case "aarch64":
		return "arm64"
	default:
		return arch
	}
}

func sanitizeSupportedFormats(raw []string) []string {
	if len(raw) == 0 {
		return nil
	}
	out := make([]string, 0, min(len(raw), 8))
	for _, item := range raw {
		if (item == "gguf" || item == "mlx") && !slices.Contains(out, item) {
			out = append(out, item)
			if len(out) == 8 {
				break
			}
		}
	}
	if len(out) == 0 {
		return nil
	}
	return out
}

func sanitizeCustomSearchResult(result wire.LocalModelCustomSearchResult, token string) wire.LocalModelCustomSearchResult {
	result.Query = clip(redact.TextWithSecrets(strings.TrimSpace(result.Query), token), 256)
	if !slices.Contains([]string{"all", "huggingface", "modelscope"}, result.Hub) {
		result.Hub = "all"
	}
	if !slices.Contains([]string{"compatible", "gguf", "mlx", "all"}, result.Format) {
		result.Format = "compatible"
	}
	if !slices.Contains([]string{"linux", "darwin", "windows"}, result.Platform) {
		result.Platform = runtime.GOOS
	}
	result.Arch = normalizeArch(result.Arch)
	if result.Arch != "x86_64" && result.Arch != "arm64" {
		result.Arch = normalizeArch(runtime.GOARCH)
	}
	result.SupportedFormats = sanitizeSupportedFormats(result.SupportedFormats)
	if result.SupportedFormats == nil {
		result.SupportedFormats = []string{"gguf"}
	}
	if result.Results == nil {
		result.Results = []wire.LocalModelCustomSearchResultItem{}
	}
	if len(result.Results) > 100 {
		result.Results = result.Results[:100]
	}
	filtered := make([]wire.LocalModelCustomSearchResultItem, 0, len(result.Results))
	for _, item := range result.Results {
		if !slices.Contains([]string{"huggingface", "modelscope"}, item.Hub) {
			continue
		}
		item.RepoID = clip(strings.TrimSpace(item.RepoID), 256)
		item.URL = clip(strings.TrimSpace(item.URL), 2048)
		item.Title = clip(strings.TrimSpace(item.Title), 200)
		item.Owner = clip(strings.TrimSpace(item.Owner), 120)
		if item.RepoID == "" || item.URL == "" || item.Title == "" || item.Owner == "" {
			continue
		}
		if !slices.Contains([]string{"gguf", "mlx", "safetensors", "unknown"}, item.Format) {
			item.Format = "unknown"
		}
		if item.Family != "" && !slices.Contains(families, item.Family) {
			item.Family = "other"
		}
		item.Architecture = clip(strings.TrimSpace(item.Architecture), 64)
		item.ParameterBillions = sanitizeNonNegativeFloat(item.ParameterBillions)
		item.ContextTokens = clampCounter(item.ContextTokens)
		item.Downloads = min(item.Downloads, maxWireInteger)
		item.Likes = min(item.Likes, maxWireInteger)
		item.UpdatedAt = clip(strings.TrimSpace(item.UpdatedAt), 64)
		item.Description = clip(redact.TextWithSecrets(strings.TrimSpace(item.Description), token), 2000)
		item.License = clip(strings.TrimSpace(item.License), 120)
		item.IncompatibilityCode = clip(strings.TrimSpace(item.IncompatibilityCode), 64)
		item.QuantCount = clampCounter(item.QuantCount)
		if item.DefaultQuant != nil {
			dq := *item.DefaultQuant
			dq.ID = clip(strings.TrimSpace(dq.ID), 128)
			dq.Label = clip(strings.TrimSpace(dq.Label), 128)
			dq.SizeBytes = min(dq.SizeBytes, maxWireInteger)
			if dq.ID == "" || dq.Label == "" {
				item.DefaultQuant = nil
			} else {
				item.DefaultQuant = &dq
			}
		}
		filtered = append(filtered, item)
	}
	result.Results = filtered
	warnings := make([]wire.LocalModelCustomSearchWarning, 0, min(len(result.Warnings), 20))
	for _, w := range result.Warnings {
		if len(warnings) >= 20 {
			break
		}
		w.Code = clip(strings.TrimSpace(w.Code), 64)
		if !slices.Contains([]string{"huggingface", "modelscope"}, w.Hub) || w.Code == "" {
			continue
		}
		w.Detail = clip(redact.TextWithSecrets(strings.TrimSpace(w.Detail), token), 400)
		warnings = append(warnings, w)
	}
	result.Warnings = warnings
	return result
}

func sanitizeCustomProbeResult(result wire.LocalModelCustomProbeResult, token string) (wire.LocalModelCustomProbeResult, error) {
	if !slices.Contains([]string{"ready", "gated", "incompatible", "not_found"}, result.Outcome) {
		return wire.LocalModelCustomProbeResult{}, &CustomHubError{
			Code:      CodeToolFailed,
			Message:   "Custom model probe returned an unknown outcome.",
			Retryable: true,
		}
	}
	result.MetadataNote = clip(redact.TextWithSecrets(strings.TrimSpace(result.MetadataNote), token), 400)
	result.RecommendedVariantID = clip(strings.TrimSpace(result.RecommendedVariantID), 128)
	result.SelectedQuantID = clip(strings.TrimSpace(result.SelectedQuantID), 128)
	result.SuggestedSearchQuery = clip(strings.TrimSpace(result.SuggestedSearchQuery), 256)
	result.RepoID = clip(strings.TrimSpace(result.RepoID), 256)
	if result.Hub != "" && !slices.Contains([]string{"huggingface", "modelscope"}, result.Hub) {
		result.Hub = ""
	}
	if result.Reason != "" && !slices.Contains([]string{"raw_safetensors", "mlx_unsupported", "no_runnable_files"}, result.Reason) {
		result.Reason = "no_runnable_files"
	}
	if result.HubHTTPStatus != nil && (*result.HubHTTPStatus < 400 || *result.HubHTTPStatus > 499) {
		result.HubHTTPStatus = nil
	}
	// access_reason only qualifies a gated outcome; an unknown value from a
	// newer tool reads as absent, which clients treat as "any of the three".
	if result.Outcome != "gated" || !slices.Contains([]string{"gated", "not_found_or_private"}, result.AccessReason) {
		result.AccessReason = ""
	}
	if result.Repo != nil {
		repo := *result.Repo
		repo.RepoID = clip(strings.TrimSpace(repo.RepoID), 256)
		repo.Revision = clip(strings.TrimSpace(repo.Revision), 128)
		repo.URL = clip(strings.TrimSpace(repo.URL), 2048)
		repo.Title = clip(strings.TrimSpace(repo.Title), 200)
		repo.Owner = clip(strings.TrimSpace(repo.Owner), 120)
		repo.License = clip(strings.TrimSpace(repo.License), 120)
		if repo.Format != "" && !slices.Contains([]string{"gguf", "mlx", "safetensors", "unknown"}, repo.Format) {
			repo.Format = "unknown"
		}
		if repo.Family != "" && !slices.Contains(families, repo.Family) {
			repo.Family = "other"
		}
		if repo.Revision != "" && !ValidCustomRevision(repo.Revision) {
			repo.Revision = ""
		}
		if !slices.Contains([]string{"huggingface", "modelscope"}, repo.Hub) || !ValidCustomRepoID(repo.RepoID) || repo.URL == "" {
			result.Repo = nil
		} else {
			result.Repo = &repo
		}
	}
	if result.GgufMeta != nil {
		meta := *result.GgufMeta
		meta.Architecture = clip(strings.TrimSpace(meta.Architecture), 64)
		meta.NCtxTrain = clampCounter(meta.NCtxTrain)
		meta.NLayer = clampCounter(meta.NLayer)
		result.GgufMeta = &meta
	}
	if result.Host != nil {
		host := *result.Host
		if !slices.Contains([]string{"linux", "darwin", "windows"}, host.Platform) {
			host.Platform = runtime.GOOS
		}
		host.Arch = normalizeArch(host.Arch)
		if host.Arch != "x86_64" && host.Arch != "arm64" {
			host.Arch = normalizeArch(runtime.GOARCH)
		}
		host.SupportedFormats = sanitizeSupportedFormats(host.SupportedFormats)
		if host.SupportedFormats == nil {
			host.SupportedFormats = []string{"gguf"}
		}
		host.DiskFreeBytes = min(host.DiskFreeBytes, maxWireInteger)
		if host.TargetPool != "" {
			if _, _, err := poolKind(host.TargetPool); err != nil {
				host.TargetPool = ""
			}
		}
		host.PoolTotalBytes = clampCounter(host.PoolTotalBytes)
		host.PoolSoftBudgetBytes = clampCounter(host.PoolSoftBudgetBytes)
		host.PoolHardCeilingBytes = clampCounter(host.PoolHardCeilingBytes)
		host.EngineDownloadBytes = clampCounter(host.EngineDownloadBytes)
		result.Host = &host
	}
	if len(result.MmprojCandidates) > 0 {
		validCandidates := make([]wire.LocalModelCustomMmprojCandidate, 0, min(len(result.MmprojCandidates), 32))
		for _, c := range result.MmprojCandidates {
			c.Path = strings.TrimSpace(c.Path)
			if !validCustomFilePath(c.Path) {
				continue
			}
			c.SizeBytes = min(c.SizeBytes, maxWireInteger)
			c.SHA256 = clip(strings.TrimSpace(c.SHA256), 128)
			validCandidates = append(validCandidates, c)
			if len(validCandidates) == 32 {
				break
			}
		}
		result.MmprojCandidates = validCandidates
	}
	if len(result.QuantVariants) > 0 {
		validVariants := make([]wire.LocalModelCustomQuantVariant, 0, min(len(result.QuantVariants), 128))
		for _, v := range result.QuantVariants {
			v.ID = clip(strings.TrimSpace(v.ID), 128)
			v.Label = clip(strings.TrimSpace(v.Label), 128)
			v.Quant = clip(strings.TrimSpace(v.Quant), 64)
			v.BitsPerWeight = sanitizeNonNegativeFloat(v.BitsPerWeight)
			v.MmprojFile = strings.TrimSpace(v.MmprojFile)
			if v.MmprojFile != "" && !validCustomFilePath(v.MmprojFile) {
				v.MmprojFile = ""
				v.MmprojBytes = 0
			}
			if v.ID == "" || v.Label == "" || v.Quant == "" || !ValidModelID(v.CustomModelID) {
				continue
			}
			if v.ShardCount < 1 {
				v.ShardCount = 1
			} else {
				v.ShardCount = min(v.ShardCount, maxWireInteger)
			}
			if len(v.Files) > 256 {
				continue
			}
			validFiles := make([]wire.LocalModelCustomQuantFile, 0, len(v.Files))
			invalidFile := false
			for _, f := range v.Files {
				f.Path = strings.TrimSpace(f.Path)
				if !validCustomFilePath(f.Path) {
					invalidFile = true
					break
				}
				f.SizeBytes = min(f.SizeBytes, maxWireInteger)
				f.SHA256 = clip(strings.TrimSpace(f.SHA256), 128)
				f.Revision = clip(strings.TrimSpace(f.Revision), 128)
				validFiles = append(validFiles, f)
			}
			if invalidFile {
				continue
			}
			v.Files = validFiles
			v.WeightsBytes = min(v.WeightsBytes, maxWireInteger)
			v.MmprojBytes = min(v.MmprojBytes, maxWireInteger)
			v.TotalDownloadBytes = min(v.TotalDownloadBytes, maxWireInteger)
			v.DiskRequiredBytes = min(v.DiskRequiredBytes, maxWireInteger)
			v.EstimatedMemoryBytes = min(v.EstimatedMemoryBytes, maxWireInteger)
			if v.MemoryEstimateBasis != "gguf_header" && v.MemoryEstimateBasis != "rough_1.2x_plus_0.8gb" {
				v.MemoryEstimateBasis = "rough_1.2x_plus_0.8gb"
			}
			if !slices.Contains([]string{"comfortable", "tight", "exceeds"}, v.MemoryStatus) {
				v.MemoryStatus = "tight"
			}
			validVariants = append(validVariants, v)
			if len(validVariants) == 128 {
				break
			}
		}
		result.QuantVariants = validVariants
	}
	return result, nil
}
