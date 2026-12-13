package localmodels

import (
	"bytes"
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"sync"
)

const (
	maxToolManifestBytes = 4 << 20
	maxToolPackageBytes  = 64 << 10
	maxToolInitPyBytes   = 16 << 10
)

var (
	toolInitVersionPattern = regexp.MustCompile(`(?m)^\s*__version__\s*=\s*["']([^"'\r\n]+)["']`)
	capabilityVersionRegex = regexp.MustCompile(`^\d+(?:\.\d+)*$`)

	toolVersionMu    sync.Mutex
	toolVersionCache = make(map[toolVersionCacheKey]string)
)

type toolVersionCacheKey struct {
	python    string
	moduleDir string
	stateDir  string
}

type toolCompatibilityDoc struct {
	CLIContract      string `json:"cliContract"`
	CLIContractSnake string `json:"cli_contract"`
}

func (c *toolCompatibilityDoc) cliContract() string {
	if c == nil {
		return ""
	}
	if v := strings.TrimSpace(c.CLIContract); v != "" {
		return v
	}
	return strings.TrimSpace(c.CLIContractSnake)
}

type toolManifestDoc struct {
	Version       string                `json:"version"`
	ToolVersion   string                `json:"tool_version"`
	Subcommands   []string              `json:"subcommands"`
	Compatibility *toolCompatibilityDoc `json:"compatibility"`
	Capabilities  json.RawMessage       `json:"capabilities"`
	Assets        map[string]string     `json:"assets"`
}

func (t *Tool) versionCacheKey() toolVersionCacheKey {
	if t == nil {
		return toolVersionCacheKey{}
	}
	return toolVersionCacheKey{
		python:    filepath.Clean(strings.TrimSpace(t.Python)),
		moduleDir: filepath.Clean(strings.TrimSpace(t.ModuleDirectory)),
		stateDir:  filepath.Clean(strings.TrimSpace(t.StateDirectory)),
	}
}

// CachedVersion returns the memoized localmodels version for this Tool, or "".
func (t *Tool) CachedVersion() string {
	if t == nil {
		return ""
	}
	key := t.versionCacheKey()
	if key.python == "." && key.moduleDir == "." && key.stateDir == "." {
		return ""
	}
	toolVersionMu.Lock()
	v := toolVersionCache[key]
	toolVersionMu.Unlock()
	return v
}

// CacheVersion stores a non-empty localmodels version in memory for this Tool.
func (t *Tool) CacheVersion(version string) {
	if t == nil {
		return
	}
	normalized := normalizeToolVersion(version)
	if normalized == "" {
		return
	}
	key := t.versionCacheKey()
	if key.python == "." && key.moduleDir == "." && key.stateDir == "." {
		return
	}
	toolVersionMu.Lock()
	toolVersionCache[key] = normalized
	toolVersionMu.Unlock()
}

// ClearVersionCache removes any memoized localmodels version entry for this Tool.
func (t *Tool) ClearVersionCache() {
	if t == nil {
		return
	}
	key := t.versionCacheKey()
	toolVersionMu.Lock()
	delete(toolVersionCache, key)
	toolVersionMu.Unlock()
}

// normalizeToolVersion accepts PEP 440 versions as-is and converts npm kit
// prerelease strings such as "0.1.0-dev.103" or "0.2.0-rc.1" into their PEP 440
// forms ("0.1.0.dev103", "0.2.0rc1").
func normalizeToolVersion(raw string) string {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return ""
	}
	if _, ok := parsePEP440Version(trimmed); ok {
		return trimmed
	}
	candidate := npmSemverToPEP440(trimmed)
	if candidate != trimmed {
		if _, ok := parsePEP440Version(candidate); ok {
			return candidate
		}
	}
	return trimmed
}

func (t *Tool) manifestCandidatePaths() []string {
	if t == nil {
		return nil
	}
	candidates := make([]string, 0, 3)
	add := func(path string) {
		if path == "" || slices.Contains(candidates, path) {
			return
		}
		candidates = append(candidates, path)
	}
	if modDir := strings.TrimSpace(t.ModuleDirectory); modDir != "" {
		cleanMod := filepath.Clean(modDir)
		add(filepath.Join(cleanMod, "tool.json"))
		add(filepath.Join(filepath.Dir(cleanMod), "tool.json"))
	}
	if stateDir := strings.TrimSpace(t.StateDirectory); stateDir != "" {
		cleanState := filepath.Clean(stateDir)
		add(filepath.Join(filepath.Dir(cleanState), "tool.json"))
	}
	return candidates
}

func readToolManifest(path string) (toolManifestDoc, bool) {
	info, err := os.Lstat(path)
	if err != nil || !info.Mode().IsRegular() {
		return toolManifestDoc{}, false
	}
	raw, err := readBounded(path, maxToolManifestBytes)
	if err != nil {
		return toolManifestDoc{}, false
	}
	var doc toolManifestDoc
	if json.Unmarshal(raw, &doc) != nil {
		return toolManifestDoc{}, false
	}
	return doc, true
}

func readPackageJSONVersion(kitDir string) string {
	path := filepath.Join(kitDir, "package.json")
	info, err := os.Lstat(path)
	if err != nil || !info.Mode().IsRegular() {
		return ""
	}
	raw, err := readBounded(path, maxToolPackageBytes)
	if err != nil {
		return ""
	}
	var doc struct {
		Version string `json:"version"`
	}
	if json.Unmarshal(raw, &doc) != nil {
		return ""
	}
	return normalizeToolVersion(doc.Version)
}

func readInitPyVersion(moduleDir string) string {
	if strings.TrimSpace(moduleDir) == "" {
		return ""
	}
	path := filepath.Join(filepath.Clean(moduleDir), "localmodels", "__init__.py")
	info, err := os.Lstat(path)
	if err != nil || !info.Mode().IsRegular() {
		return ""
	}
	raw, err := readBounded(path, maxToolInitPyBytes)
	if err != nil {
		return ""
	}
	match := toolInitVersionPattern.FindSubmatch(raw)
	if len(match) < 2 {
		return ""
	}
	return normalizeToolVersion(string(match[1]))
}

// VersionFromDisk reads the installed localmodels version from local kit
// metadata (tool.json, sibling package.json, or localmodels/__init__.py) in
// pure Go without spawning Python.
func (t *Tool) VersionFromDisk() string {
	if t == nil {
		return ""
	}
	for _, manifestPath := range t.manifestCandidatePaths() {
		doc, ok := readToolManifest(manifestPath)
		if !ok {
			continue
		}
		if v := normalizeToolVersion(doc.Version); v != "" {
			return v
		}
		if v := normalizeToolVersion(doc.ToolVersion); v != "" {
			return v
		}
		if v := readPackageJSONVersion(filepath.Dir(manifestPath)); v != "" {
			return v
		}
	}
	return readInitPyVersion(t.ModuleDirectory)
}

// CachedOrDiskVersion returns the memoized tool version, populating the cache
// from on-disk kit metadata when available without running Python.
func (t *Tool) CachedOrDiskVersion() string {
	if t == nil {
		return ""
	}
	if cached := t.CachedVersion(); cached != "" {
		return cached
	}
	if disk := t.VersionFromDisk(); disk != "" {
		t.CacheVersion(disk)
		return disk
	}
	return ""
}

// Version returns the installed localmodels version, reading the in-memory
// cache and tool.json / kit metadata first and falling back to Python
// `library status --json` only when no on-disk version is present.
func (t *Tool) Version(ctx context.Context, environment map[string]string, tempDir string) (string, bool) {
	if t == nil {
		return "", false
	}
	if v := t.CachedOrDiskVersion(); v != "" {
		return v, true
	}
	if !t.installed() {
		return "", false
	}
	args := t.arguments(Action{Name: ActionRefresh})
	stdout, _, exitCode, err := t.runBuffered(ctx, environment, tempDir, "tool-version", maxStatusOutputBytes, args, nil)
	if err != nil || exitCode != 0 {
		return "", false
	}
	var doc struct {
		Schema      string `json:"schema"`
		ToolVersion string `json:"tool_version"`
	}
	if json.Unmarshal(stdout, &doc) != nil || doc.Schema != statusSchema {
		return "", false
	}
	v := normalizeToolVersion(doc.ToolVersion)
	if v == "" {
		return "", false
	}
	t.CacheVersion(v)
	return v, true
}

type parsedToolCapabilities struct {
	isList bool
	values map[string]bool
}

func parseToolCapabilities(raw json.RawMessage) (parsedToolCapabilities, bool) {
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 || bytes.Equal(trimmed, []byte("null")) {
		return parsedToolCapabilities{}, false
	}
	switch trimmed[0] {
	case '[':
		var items []json.RawMessage
		if json.Unmarshal(trimmed, &items) != nil || len(items) == 0 {
			return parsedToolCapabilities{}, false
		}
		values := make(map[string]bool, len(items))
		for _, item := range items {
			if name := rawString(item); name != "" {
				values[name] = true
			}
		}
		if len(values) == 0 {
			return parsedToolCapabilities{}, false
		}
		return parsedToolCapabilities{isList: true, values: values}, true
	case '{':
		var entries map[string]json.RawMessage
		if json.Unmarshal(trimmed, &entries) != nil || len(entries) == 0 {
			return parsedToolCapabilities{}, false
		}
		values := make(map[string]bool, len(entries))
		for key, rawVal := range entries {
			name := strings.TrimSpace(key)
			if name == "" {
				continue
			}
			if supported, ok := parseCapabilityValue(rawVal); ok {
				values[name] = supported
			}
		}
		if len(values) == 0 {
			return parsedToolCapabilities{}, false
		}
		return parsedToolCapabilities{isList: false, values: values}, true
	default:
		return parsedToolCapabilities{}, false
	}
}

func parseCapabilityValue(raw json.RawMessage) (bool, bool) {
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 || bytes.Equal(trimmed, []byte("null")) {
		return false, false
	}
	var b bool
	if json.Unmarshal(trimmed, &b) == nil {
		return b, true
	}
	var version string
	if json.Unmarshal(trimmed, &version) == nil {
		if ok, positive := parseDottedCapabilityVersion(version); ok {
			return positive, true
		}
		return false, false
	}
	var obj map[string]json.RawMessage
	if json.Unmarshal(trimmed, &obj) == nil {
		for _, field := range []string{"supported", "enabled", "available"} {
			if rawFlag, exists := obj[field]; exists {
				if flag := rawBool(rawFlag); flag != nil {
					return *flag, true
				}
			}
		}
	}
	return false, false
}

// parseDottedCapabilityVersion parses positive numeric version strings such as
// "1.0" or "2.1" used by decoupled localmodels manifests, while rejecting
// arbitrary prose strings such as "disabled".
func parseDottedCapabilityVersion(raw string) (valid bool, positive bool) {
	trimmed := strings.TrimSpace(raw)
	if !capabilityVersionRegex.MatchString(trimmed) {
		return false, false
	}
	for _, part := range strings.Split(trimmed, ".") {
		n, err := strconv.Atoi(part)
		if err != nil {
			return false, false
		}
		if n > 0 {
			positive = true
		}
	}
	return true, positive
}

func compareMajorMinorAtLeast(raw string, minMajor, minMinor int) (atLeast bool, valid bool) {
	trimmed := strings.TrimSpace(raw)
	if !capabilityVersionRegex.MatchString(trimmed) {
		return false, false
	}
	parts := strings.Split(trimmed, ".")
	major, err := strconv.Atoi(parts[0])
	if err != nil {
		return false, false
	}
	minor := 0
	if len(parts) > 1 {
		minor, err = strconv.Atoi(parts[1])
		if err != nil {
			return false, false
		}
	}
	if major != minMajor {
		return major > minMajor, true
	}
	return minor >= minMinor, true
}

func capabilityAliases(capability string) []string {
	switch capability {
	case "speech":
		return []string{"speech", "speech_cli", "speech_status_v1", "speech_http_v1"}
	case "tts":
		return []string{"tts", "tts_cli", "tts_status_v1", "tts_http_v1"}
	case "library_unload_all":
		return []string{"library_unload_all", "library_unload", "stack_down_all", "full_shutdown", "fullShutdown"}
	case "engine_upgrade":
		return []string{"engine_upgrade", "engineUpgrade", "library_upgrade", "library_upgrade_v1"}
	default:
		return []string{capability}
	}
}

func (p parsedToolCapabilities) lookup(capability string) (supported, known bool) {
	normalized := strings.TrimSpace(capability)
	if normalized == "" {
		return false, false
	}
	aliases := capabilityAliases(normalized)
	if p.isList {
		for _, candidate := range aliases {
			if p.values[candidate] {
				return true, true
			}
		}
		return false, false
	}
	if val, exists := p.values[normalized]; exists {
		return val, true
	}
	foundAlias := false
	for _, candidate := range aliases[1:] {
		if val, exists := p.values[candidate]; exists {
			foundAlias = true
			if val {
				return true, true
			}
		}
	}
	if foundAlias {
		return false, true
	}
	return false, false
}

// HasCapabilityFromDisk reads optional structured capabilities (either a string
// list or a capability map) from the installed kit's tool.json without spawning
// Python or probing private Python filenames. known is false when tool.json has
// no capabilities declaration covering capability (including when a capability
// array does not mention it, so partial feature lists fall back to subcommands,
// version floors, and asset probes rather than negating unmentioned features).
func (t *Tool) HasCapabilityFromDisk(capability string) (supported bool, known bool) {
	if t == nil {
		return false, false
	}
	normalized := strings.TrimSpace(capability)
	if normalized == "" {
		return false, false
	}
	for _, manifestPath := range t.manifestCandidatePaths() {
		doc, ok := readToolManifest(manifestPath)
		if !ok {
			continue
		}
		parsed, hasCaps := parseToolCapabilities(doc.Capabilities)
		if !hasCaps {
			continue
		}
		if supported, known := parsed.lookup(normalized); known {
			return supported, true
		}
	}
	return false, false
}

// HasSubcommandFromDisk checks whether the installed kit's tool.json manifest
// or module tree includes the CLI module for subcommand ("speech" or "tts")
// without spawning Python. known is false when neither manifest assets nor a
// Python module tree is present on disk (e.g., synthetic test fixtures).
func (t *Tool) HasSubcommandFromDisk(subcommand string) (supported bool, known bool) {
	if t == nil || subcommand == "" {
		return false, false
	}
	if supported, known := t.HasCapabilityFromDisk(subcommand); known {
		return supported, true
	}
	var cliModule string
	switch subcommand {
	case "speech":
		cliModule = "localmodels/speech_cli.py"
	case "tts":
		cliModule = "localmodels/tts_cli.py"
	default:
		return false, false
	}

	for _, manifestPath := range t.manifestCandidatePaths() {
		doc, ok := readToolManifest(manifestPath)
		if !ok {
			continue
		}
		if len(doc.Subcommands) > 0 {
			return slices.Contains(doc.Subcommands, subcommand), true
		}
		if len(doc.Assets) > 0 {
			isLocalmodelsManifest := false
			hasCLI := false
			for asset := range doc.Assets {
				normalized := strings.ReplaceAll(asset, `\`, "/")
				if normalized == "localmodels/__main__.py" || strings.HasSuffix(normalized, "/localmodels/__main__.py") ||
					normalized == "localmodels/library_cli.py" || strings.HasSuffix(normalized, "/localmodels/library_cli.py") {
					isLocalmodelsManifest = true
				}
				if normalized == cliModule || strings.HasSuffix(normalized, "/"+cliModule) {
					hasCLI = true
				}
			}
			if isLocalmodelsManifest || hasCLI {
				return hasCLI, true
			}
		}
	}

	if modDir := strings.TrimSpace(t.ModuleDirectory); modDir != "" {
		cleanMod := filepath.Clean(modDir)
		mainPy := filepath.Join(cleanMod, "localmodels", "__main__.py")
		if info, err := os.Lstat(mainPy); err == nil && info.Mode().IsRegular() {
			cliPath := filepath.Join(cleanMod, filepath.FromSlash(cliModule))
			cliInfo, cliErr := os.Lstat(cliPath)
			return cliErr == nil && cliInfo.Mode().IsRegular(), true
		}
	}
	return false, false
}

// SupportsEngineUpgrade reports whether the installed localmodels kit supports
// `localmodels library upgrade --model <id> --jsonl` without spawning Python.
// It inspects tool.json capabilities (engineUpgrade / engine_upgrade),
// compatibility.cliContract >= 3.2, modules/localmodels/compatibility.json,
// and finally the kit asset/module tree for localmodels/library_upgrade.py.
func (t *Tool) SupportsEngineUpgrade() bool {
	if t == nil {
		return false
	}
	if supported, known := t.HasCapabilityFromDisk("engine_upgrade"); known {
		return supported
	}
	for _, manifestPath := range t.manifestCandidatePaths() {
		doc, ok := readToolManifest(manifestPath)
		if !ok {
			continue
		}
		if atLeast, valid := compareMajorMinorAtLeast(doc.Compatibility.cliContract(), 3, 2); valid {
			return atLeast
		}
	}
	if modDir := strings.TrimSpace(t.ModuleDirectory); modDir != "" {
		compatPath := filepath.Join(filepath.Clean(modDir), "localmodels", "compatibility.json")
		if doc, ok := readToolManifest(compatPath); ok {
			if parsed, hasCaps := parseToolCapabilities(doc.Capabilities); hasCaps {
				if supported, known := parsed.lookup("engine_upgrade"); known {
					return supported
				}
			}
			if atLeast, valid := compareMajorMinorAtLeast(doc.Compatibility.cliContract(), 3, 2); valid {
				return atLeast
			}
		}
	}
	for _, manifestPath := range t.manifestCandidatePaths() {
		doc, ok := readToolManifest(manifestPath)
		if !ok || len(doc.Assets) == 0 {
			continue
		}
		for asset := range doc.Assets {
			normalized := strings.ReplaceAll(asset, `\`, "/")
			if normalized == "localmodels/library_upgrade.py" || strings.HasSuffix(normalized, "/localmodels/library_upgrade.py") {
				return true
			}
		}
		return false
	}
	if modDir := strings.TrimSpace(t.ModuleDirectory); modDir != "" {
		upgradePy := filepath.Join(filepath.Clean(modDir), "localmodels", "library_upgrade.py")
		if info, err := os.Lstat(upgradePy); err == nil && info.Mode().IsRegular() {
			return true
		}
	}
	return false
}

// supportsVersionedEngineStaging reports whether the installed kit explicitly
// advertises capabilities.engineUpgrade >= 1.1 (hash-versioned venvs safe to
// stage on Windows while PolyStrata/Strata servers are running).
func (t *Tool) supportsVersionedEngineStaging() bool {
	if t == nil {
		return false
	}
	for _, manifestPath := range t.manifestCandidatePaths() {
		doc, ok := readToolManifest(manifestPath)
		if !ok {
			continue
		}
		if atLeast, known := parseCapabilityVersionAtLeast(doc.Capabilities, "engine_upgrade", 1, 1); known {
			return atLeast
		}
	}
	if modDir := strings.TrimSpace(t.ModuleDirectory); modDir != "" {
		compatPath := filepath.Join(filepath.Clean(modDir), "localmodels", "compatibility.json")
		if doc, ok := readToolManifest(compatPath); ok {
			if atLeast, known := parseCapabilityVersionAtLeast(doc.Capabilities, "engine_upgrade", 1, 1); known {
				return atLeast
			}
		}
	}
	return false
}

// parseCapabilityVersionAtLeast returns (atLeast, true) when a capability
// alias parses as a dotted numeric version or explicitly disables the
// capability (false / supported:false). A boolean true without a version
// string leaves known == false so callers can check remaining aliases and
// subsequent manifest files (such as localmodels/compatibility.json) while
// still failing closed when no manifest specifies a version >= minMajor.minMinor.
func parseCapabilityVersionAtLeast(raw json.RawMessage, capability string, minMajor, minMinor int) (atLeast, known bool) {
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 || trimmed[0] != '{' {
		return false, false
	}
	var entries map[string]json.RawMessage
	if json.Unmarshal(trimmed, &entries) != nil || len(entries) == 0 {
		return false, false
	}
	for _, alias := range capabilityAliases(capability) {
		val, exists := entries[alias]
		if !exists {
			continue
		}
		ver, disabled, ok := extractCapabilityVersion(val)
		if disabled {
			return false, true
		}
		if ok {
			if okAtLeast, valid := compareMajorMinorAtLeast(ver, minMajor, minMinor); valid {
				return okAtLeast, true
			}
		}
	}
	return false, false
}

func extractCapabilityVersion(raw json.RawMessage) (version string, disabled bool, ok bool) {
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 || bytes.Equal(trimmed, []byte("null")) {
		return "", false, false
	}
	var b bool
	if json.Unmarshal(trimmed, &b) == nil {
		return "", !b, false
	}
	var ver string
	if json.Unmarshal(trimmed, &ver) == nil {
		ver = strings.TrimSpace(ver)
		return ver, false, ver != ""
	}
	var obj map[string]json.RawMessage
	if json.Unmarshal(trimmed, &obj) == nil {
		for _, flagKey := range []string{"supported", "enabled", "available"} {
			if rawFlag, exists := obj[flagKey]; exists {
				if flag := rawBool(rawFlag); flag != nil && !*flag {
					return "", true, false
				}
			}
		}
		if rawVer, exists := obj["version"]; exists {
			var nested string
			if json.Unmarshal(rawVer, &nested) == nil && strings.TrimSpace(nested) != "" {
				return strings.TrimSpace(nested), false, true
			}
		}
	}
	return "", false, false
}
