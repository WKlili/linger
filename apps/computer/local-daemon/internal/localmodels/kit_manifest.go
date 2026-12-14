package localmodels

import (
	"crypto/ed25519"
	"crypto/sha256"
	"crypto/x509"
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"net/netip"
	"net/url"
	"regexp"
	"runtime"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/platform/netguard"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider/native"
)

const (
	// KitManifestSchemaVersion is the supported signed localmodels manifest schema.
	KitManifestSchemaVersion = 2
	// DefaultKitPublicKeyID is the pinned production Ed25519 signing key identifier.
	DefaultKitPublicKeyID = "localmodels-ed25519-2026-01"
	// DefaultKitPublicKeySPKIBase64 is the pinned production Ed25519 SPKI DER public key.
	DefaultKitPublicKeySPKIBase64 = "MCowBQYDK2VwAyEAF3D5zQZrI3Z+v4QTiYWS6pEne+x1EGjudhSLQjExpq0="
	// MaxKitManifestBytes bounds raw manifest.json payloads before verification.
	MaxKitManifestBytes = 256 * 1024
	// SupportedKitCLIContractMajor is the minimum CLI contract major version accepted.
	SupportedKitCLIContractMajor = 3
	// SupportedKitCLIContractMajorV4 is the CLI contract major version for npm-package-v2 kits.
	SupportedKitCLIContractMajorV4 = 4
	// SupportedKitArchiveLayout is the legacy single-archive kit layout.
	SupportedKitArchiveLayout = "npm-package-v1"
	// SupportedKitArchiveLayoutV2 is the dual-layer thin kit + shared Python runtime layout.
	SupportedKitArchiveLayoutV2 = "npm-package-v2"
	// DefaultMaxKitCatalogModels matches TeamHub and OpenAPI's catalog row limit.
	DefaultMaxKitCatalogModels = 1024
	// MaxKitArchiveBytes bounds declared kit tarball sizes (5 GiB).
	MaxKitArchiveBytes = 5 * 1024 * 1024 * 1024
	// MaxKitMirrors bounds the number of mirror URLs per kit target.
	MaxKitMirrors = 4

	// KitChannelNext is the prerelease channel.
	KitChannelNext = "next"
	// KitChannelStable is the stable release channel.
	KitChannelStable = "stable"

	// EnvLocalModelsUpdateChannel overrides the localmodels kit update channel
	// directly ("stable" or "next"; Desktop beta/canary values also map to "next").
	EnvLocalModelsUpdateChannel = "LINGER_LOCALMODELS_UPDATE_CHANNEL"
	// EnvDesktopUpdateChannel names the Desktop update channel ("stable", "beta",
	// or "canary") used as a fallback when EnvLocalModelsUpdateChannel is unset.
	EnvDesktopUpdateChannel = "LINGER_UPDATE_CHANNEL"
)

// KitManifestErrorCode identifies why manifest verification or compatibility failed.
type KitManifestErrorCode string

const (
	// ErrCodeManifestTooLarge reports an empty or oversized manifest payload.
	ErrCodeManifestTooLarge KitManifestErrorCode = "manifest_too_large"
	// ErrCodeInvalidJSON reports malformed UTF-8 or JSON syntax.
	ErrCodeInvalidJSON KitManifestErrorCode = "invalid_json"
	// ErrCodeUnknownKeyID reports a missing, malformed, or unpinned keyId.
	ErrCodeUnknownKeyID KitManifestErrorCode = "unknown_key_id"
	// ErrCodeInvalidSignature reports a missing, malformed, or failed Ed25519 signature.
	ErrCodeInvalidSignature KitManifestErrorCode = "invalid_signature"
	// ErrCodeUnsupportedSchema reports a schema other than 2.
	ErrCodeUnsupportedSchema KitManifestErrorCode = "unsupported_schema"
	// ErrCodeInvalidManifest reports invalid top-level or nested manifest fields.
	ErrCodeInvalidManifest KitManifestErrorCode = "invalid_manifest"
	// ErrCodeIncompatibleCLIContract reports an unsupported cliContract major version.
	ErrCodeIncompatibleCLIContract KitManifestErrorCode = "incompatible_cli_contract"
	// ErrCodeIncompatibleArchiveLayout reports an unsupported archiveLayout.
	ErrCodeIncompatibleArchiveLayout KitManifestErrorCode = "incompatible_archive_layout"
	// ErrCodeIncompatibleLingerVersion reports a Linger version outside [min, max].
	ErrCodeIncompatibleLingerVersion KitManifestErrorCode = "incompatible_linger_version"
	// ErrCodeIncompatibleDaemonVersion reports a Daemon version below minDaemonVersion.
	ErrCodeIncompatibleDaemonVersion KitManifestErrorCode = "incompatible_daemon_version"
	// ErrCodeIncompatibleCatalogLimit reports maxCatalogModels outside [1, cap].
	ErrCodeIncompatibleCatalogLimit KitManifestErrorCode = "incompatible_catalog_limit"
	// ErrCodeIncompatibleDiskSchema reports an unsupported required disk schema.
	ErrCodeIncompatibleDiskSchema KitManifestErrorCode = "incompatible_disk_schema"
	// ErrCodeIncompatibleHTTPContract reports an unsupported sidecar HTTP contract version.
	ErrCodeIncompatibleHTTPContract KitManifestErrorCode = "incompatible_http_contract"
	// ErrCodeIncompatibleRuntimeBaseline reports missing or downgraded managed runtime baselines.
	ErrCodeIncompatibleRuntimeBaseline KitManifestErrorCode = "incompatible_runtime_baseline"
	// ErrCodeUnsupportedTarget reports that the manifest has no kit for the requested target.
	ErrCodeUnsupportedTarget KitManifestErrorCode = "unsupported_target"
	// ErrCodeInvalidKit reports invalid kit URLs, mirrors, hashes, or byte size.
	ErrCodeInvalidKit KitManifestErrorCode = "invalid_kit"
)

// KitManifestError carries a structured rejection code for fail-closed checks.
type KitManifestError struct {
	Code    KitManifestErrorCode
	Message string
}

// Error returns a formatted error message including the rejection code.
func (e *KitManifestError) Error() string {
	if e == nil {
		return ""
	}
	return fmt.Sprintf("%s: %s", e.Code, e.Message)
}

// IsCompatibilityError reports whether err represents a version or capability
// incompatibility rather than signature tampering or malformed JSON.
func IsCompatibilityError(err error) bool {
	var manifestErr *KitManifestError
	if !errors.As(err, &manifestErr) {
		return false
	}
	switch manifestErr.Code {
	case ErrCodeIncompatibleCLIContract,
		ErrCodeIncompatibleArchiveLayout,
		ErrCodeIncompatibleLingerVersion,
		ErrCodeIncompatibleDaemonVersion,
		ErrCodeIncompatibleCatalogLimit,
		ErrCodeIncompatibleDiskSchema,
		ErrCodeIncompatibleHTTPContract,
		ErrCodeIncompatibleRuntimeBaseline,
		ErrCodeUnsupportedTarget:
		return true
	default:
		return false
	}
}

// KitManifestCompatibility holds the Schema v2 compatibility contract.
type KitManifestCompatibility struct {
	CLIContract      string            `json:"cliContract"`
	ArchiveLayout    string            `json:"archiveLayout"`
	MinLingerVersion string            `json:"minLingerVersion"`
	MaxLingerVersion *string           `json:"maxLingerVersion"`
	MinDaemonVersion string            `json:"minDaemonVersion"`
	KitPythonMinor   string            `json:"kitPythonMinor"`
	MaxCatalogModels int               `json:"maxCatalogModels"`
	DiskSchemas      map[string]string `json:"diskSchemas"`
	HTTPContracts    map[string]int    `json:"httpContracts"`
}

// KitManifestRollout controls deterministic per-Computer canary bucketing.
type KitManifestRollout struct {
	Percent int    `json:"percent"`
	Salt    string `json:"salt"`
}

// KitManifestEngine describes one bundled inference engine version.
type KitManifestEngine struct {
	Tag       string   `json:"tag"`
	Version   string   `json:"version"`
	Platforms []string `json:"platforms"`
}

// KitManifestPythonRuntime describes the shared content-addressed Python runtime
// paired with an npm-package-v2 thin localmodels kit.
type KitManifestPythonRuntime struct {
	Package        string   `json:"package"`
	Version        string   `json:"version"`
	URL            string   `json:"url"`
	Mirrors        []string `json:"mirrors,omitempty"`
	SHA256         string   `json:"sha256"`
	Bytes          int64    `json:"bytes"`
	ManifestSHA256 string   `json:"manifestSha256"`
	Python         string   `json:"python"`
}

// KitManifestTarget describes one platform-specific localmodels kit tarball.
type KitManifestTarget struct {
	URL            string                    `json:"url"`
	Mirrors        []string                  `json:"mirrors,omitempty"`
	SHA256         string                    `json:"sha256"`
	Bytes          int64                     `json:"bytes"`
	SourceCommit   string                    `json:"sourceCommit"`
	ManifestSHA256 string                    `json:"manifestSha256"`
	PythonRuntime  *KitManifestPythonRuntime `json:"pythonRuntime,omitempty"`
}

// KitManifestV2 is the verified Schema v2 signed manifest published by localmodels.
type KitManifestV2 struct {
	Schema           int                          `json:"schema"`
	KeyID            string                       `json:"keyId"`
	Channel          string                       `json:"channel"`
	Sequence         int64                        `json:"sequence"`
	PublishedAt      string                       `json:"publishedAt"`
	Version          string                       `json:"version"`
	NpmVersion       string                       `json:"npmVersion"`
	SourceCommit     string                       `json:"sourceCommit"`
	Compatibility    KitManifestCompatibility     `json:"compatibility"`
	Capabilities     map[string]string            `json:"capabilities,omitempty"`
	Rollout          KitManifestRollout           `json:"rollout"`
	Engines          map[string]KitManifestEngine `json:"engines,omitempty"`
	ReleaseNotes     map[string][]string          `json:"releaseNotes,omitempty"`
	RuntimeVersions  map[string]string            `json:"runtimeVersions"`
	RuntimeBaselines map[string]string            `json:"runtimeBaselines"`
	Kits             map[string]KitManifestTarget `json:"kits"`
}

// VerifyKitManifestOptions configures cryptographic and compatibility validation.
type VerifyKitManifestOptions struct {
	// PublicKeys overrides the pinned Ed25519 key registry for testing or rotation.
	// When nil, the built-in production key registry is used. When non-nil and
	// empty, verification fails closed.
	PublicKeys map[string]ed25519.PublicKey
	// Target selects the platform target key in Kits (defaults to CurrentKitTarget()).
	Target string
	// LingerVersion is the effective Linger app version checked against
	// minLingerVersion and maxLingerVersion when non-empty.
	LingerVersion string
	// DaemonVersion is the Local Computer Daemon version checked against
	// minDaemonVersion when non-empty.
	DaemonVersion string
	// MaxCatalogModelsCap overrides the upper bound for compatibility.maxCatalogModels.
	// Zero or negative uses DefaultMaxKitCatalogModels (1024).
	MaxCatalogModelsCap int
	// MinimumRuntimeBaselines overrides native.MinimumVersions for tests when non-nil.
	MinimumRuntimeBaselines map[string]string
}

var (
	kitKeyIDPattern        = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$`)
	kitVersionPattern      = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._+-]{0,63}$`)
	kitSemverPattern       = regexp.MustCompile(`^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$`)
	kitPEP440DevPattern    = regexp.MustCompile(`^(\d+\.\d+\.\d+)\.dev(\d+)$`)
	kitPEP440PrePattern    = regexp.MustCompile(`^(\d+\.\d+\.\d+)(a|b|rc)(\d+)$`)
	kitMajorMinorPattern   = regexp.MustCompile(`^(0|[1-9]\d*)\.(0|[1-9]\d*)$`)
	kitHex40Pattern        = regexp.MustCompile(`^[a-f0-9]{40}$`)
	kitHex64Pattern        = regexp.MustCompile(`^[a-f0-9]{64}$`)
	kitStrictBase64Pattern = regexp.MustCompile(`^[A-Za-z0-9+/]+={0,2}$`)
	kitTargetKeyPattern    = regexp.MustCompile(`^[a-z0-9]+-[a-z0-9]+$`)

	managedHarnessRuntimes = []string{"claude", "codex", "pi"}

	requiredDiskSchemas = map[string]string{
		"runtimeIndex":  "localmodels.runtime-index/v1",
		"libraryStatus": "localmodels.library-status/v1",
		"libraryJob":    "localmodels.library-job/v1",
		"speechStatus":  "localmodels.speech-status/v1",
		"ttsStatus":     "localmodels.tts-status/v1",
	}

	requiredHTTPContracts = map[string]int{
		"speechSidecar": 1,
		"ttsSidecar":    1,
	}

	internalKitHosts = map[string]struct{}{
		"localhost":                  {},
		"metadata.google.internal":   {},
		"metadata.goog":              {},
		"instance-data.ec2.internal": {},
	}

	internalKitHostSuffixes = []string{
		".localhost",
		".local",
		".lan",
		".internal",
		".intranet",
		".corp",
		".home.arpa",
		".localdomain",
		".localnet",
		".private",
	}

	tunFakeIPv4Prefix = netip.MustParsePrefix("198.18.0.0/15")

	nonPublicIPv4Prefixes = []netip.Prefix{
		netip.MustParsePrefix("0.0.0.0/8"),
		netip.MustParsePrefix("10.0.0.0/8"),
		netip.MustParsePrefix("100.64.0.0/10"),
		netip.MustParsePrefix("127.0.0.0/8"),
		netip.MustParsePrefix("169.254.0.0/16"),
		netip.MustParsePrefix("172.16.0.0/12"),
		netip.MustParsePrefix("192.0.0.0/24"),
		netip.MustParsePrefix("192.0.2.0/24"),
		netip.MustParsePrefix("192.168.0.0/16"),
		tunFakeIPv4Prefix,
		netip.MustParsePrefix("198.51.100.0/24"),
		netip.MustParsePrefix("203.0.113.0/24"),
		netip.MustParsePrefix("224.0.0.0/4"),
		netip.MustParsePrefix("240.0.0.0/4"),
	}

	nat64WellKnownPrefix = netip.MustParsePrefix("64:ff9b::/96")
	ipv6DocPrefix        = netip.MustParsePrefix("2001:db8::/32")
	ipv6GlobalUnicast    = netip.MustParsePrefix("2000::/3")
	ipv6SiteLocalPrefix  = netip.MustParsePrefix("fec0::/10")

	productionKitPublicKeys = mustBuildProductionKitPublicKeys()
)

func mustBuildProductionKitPublicKeys() map[string]ed25519.PublicKey {
	pub, err := ParseEd25519SPKIBase64(DefaultKitPublicKeySPKIBase64)
	if err != nil {
		panic("invalid built-in localmodels Ed25519 public key: " + err.Error())
	}
	return map[string]ed25519.PublicKey{
		DefaultKitPublicKeyID: pub,
	}
}

// ParseEd25519SPKIBase64 decodes a base64-encoded SPKI DER Ed25519 public key
// (with or without PEM armor).
func ParseEd25519SPKIBase64(encoded string) (ed25519.PublicKey, error) {
	cleaned := strings.TrimSpace(encoded)
	cleaned = strings.TrimPrefix(cleaned, "-----BEGIN PUBLIC KEY-----")
	cleaned = strings.TrimSuffix(cleaned, "-----END PUBLIC KEY-----")
	cleaned = stripASCIIWhitespace(cleaned)
	if cleaned == "" || len(cleaned)%4 != 0 || !kitStrictBase64Pattern.MatchString(cleaned) {
		return nil, errors.New("invalid SPKI base64 encoding")
	}
	der, err := base64.StdEncoding.DecodeString(cleaned)
	if err != nil {
		return nil, fmt.Errorf("decode SPKI public key: %w", err)
	}
	parsed, err := x509.ParsePKIXPublicKey(der)
	if err != nil {
		return nil, fmt.Errorf("parse SPKI public key: %w", err)
	}
	pub, ok := parsed.(ed25519.PublicKey)
	if !ok || len(pub) != ed25519.PublicKeySize {
		return nil, errors.New("public key is not Ed25519")
	}
	return pub, nil
}

// ProductionKitPublicKeys returns a defensive copy of the pinned production
// key registry.
func ProductionKitPublicKeys() map[string]ed25519.PublicKey {
	out := make(map[string]ed25519.PublicKey, len(productionKitPublicKeys))
	for id, key := range productionKitPublicKeys {
		copied := make(ed25519.PublicKey, len(key))
		copy(copied, key)
		out[id] = copied
	}
	return out
}

// KitPlatformTarget converts Go GOOS/GOARCH values into the Node-style target
// key used by distribution.json and manifest.json (for example win32-x64).
func KitPlatformTarget(goos, goarch string) string {
	platform := goos
	if platform == "windows" {
		platform = "win32"
	}
	arch := goarch
	if arch == "amd64" {
		arch = "x64"
	}
	return platform + "-" + arch
}

// CurrentKitTarget returns the manifest target key for the running machine.
func CurrentKitTarget() string {
	return KitPlatformTarget(runtime.GOOS, runtime.GOARCH)
}

func stripASCIIWhitespace(raw string) string {
	var b strings.Builder
	b.Grow(len(raw))
	for i := range len(raw) {
		switch raw[i] {
		case ' ', '\t', '\r', '\n':
			continue
		default:
			b.WriteByte(raw[i])
		}
	}
	return b.String()
}

func decodeEd25519Signature(encoded string) ([]byte, error) {
	cleaned := stripASCIIWhitespace(encoded)
	if cleaned == "" || len(cleaned)%4 != 0 || !kitStrictBase64Pattern.MatchString(cleaned) {
		return nil, &KitManifestError{Code: ErrCodeInvalidSignature, Message: "signature is not valid base64"}
	}
	sig, err := base64.StdEncoding.DecodeString(cleaned)
	if err != nil || len(sig) != ed25519.SignatureSize {
		return nil, &KitManifestError{Code: ErrCodeInvalidSignature, Message: "signature must decode to 64 bytes"}
	}
	return sig, nil
}

// VerifyKitManifestV2 verifies the Ed25519 signature over rawBytes against the
// pinned key registry and parses the Schema v2 manifest structure.
func VerifyKitManifestV2(rawBytes []byte, signature string, opts VerifyKitManifestOptions) (KitManifestV2, error) {
	if len(rawBytes) == 0 || len(rawBytes) > MaxKitManifestBytes {
		return KitManifestV2{}, &KitManifestError{
			Code:    ErrCodeManifestTooLarge,
			Message: fmt.Sprintf("manifest size must be between 1 and %d bytes", MaxKitManifestBytes),
		}
	}
	if !utf8.Valid(rawBytes) {
		return KitManifestV2{}, &KitManifestError{Code: ErrCodeInvalidJSON, Message: "manifest is not valid UTF-8"}
	}
	var rawObj map[string]json.RawMessage
	if err := json.Unmarshal(rawBytes, &rawObj); err != nil || rawObj == nil {
		return KitManifestV2{}, &KitManifestError{Code: ErrCodeInvalidJSON, Message: "manifest is not a JSON object"}
	}
	var keyID string
	if rawKeyID, exists := rawObj["keyId"]; !exists || json.Unmarshal(rawKeyID, &keyID) != nil || !kitKeyIDPattern.MatchString(keyID) {
		return KitManifestV2{}, &KitManifestError{Code: ErrCodeUnknownKeyID, Message: "manifest keyId is missing or invalid"}
	}
	keys := productionKitPublicKeys
	if opts.PublicKeys != nil {
		keys = opts.PublicKeys
	}
	pubKey, ok := keys[keyID]
	if !ok || len(pubKey) != ed25519.PublicKeySize {
		return KitManifestV2{}, &KitManifestError{Code: ErrCodeUnknownKeyID, Message: fmt.Sprintf("unknown signing keyId %q", keyID)}
	}
	sigBytes, err := decodeEd25519Signature(signature)
	if err != nil {
		return KitManifestV2{}, err
	}
	if !ed25519.Verify(pubKey, rawBytes, sigBytes) {
		return KitManifestV2{}, &KitManifestError{Code: ErrCodeInvalidSignature, Message: "manifest Ed25519 signature verification failed"}
	}

	var schemaVersion int
	if rawSchema, exists := rawObj["schema"]; !exists || json.Unmarshal(rawSchema, &schemaVersion) != nil || schemaVersion != KitManifestSchemaVersion {
		return KitManifestV2{}, &KitManifestError{Code: ErrCodeUnsupportedSchema, Message: fmt.Sprintf("unsupported manifest schema %d", schemaVersion)}
	}

	var manifest KitManifestV2
	if err := json.Unmarshal(rawBytes, &manifest); err != nil {
		return KitManifestV2{}, &KitManifestError{Code: ErrCodeInvalidManifest, Message: fmt.Sprintf("manifest fields have invalid types: %v", err)}
	}
	if err := validateManifestStructure(rawObj, &manifest); err != nil {
		return KitManifestV2{}, err
	}
	return manifest, nil
}

func validateManifestStructure(rawObj map[string]json.RawMessage, m *KitManifestV2) error {
	if _, exists := rawObj["schema"]; !exists || m.Schema != KitManifestSchemaVersion {
		return &KitManifestError{Code: ErrCodeUnsupportedSchema, Message: fmt.Sprintf("unsupported manifest schema %d", m.Schema)}
	}
	if m.Channel != KitChannelNext && m.Channel != KitChannelStable {
		return &KitManifestError{Code: ErrCodeInvalidManifest, Message: fmt.Sprintf("unsupported manifest channel %q", m.Channel)}
	}
	if m.Sequence < 1 {
		return &KitManifestError{Code: ErrCodeInvalidManifest, Message: "manifest sequence must be >= 1"}
	}
	if _, err := time.Parse(time.RFC3339, m.PublishedAt); err != nil {
		return &KitManifestError{Code: ErrCodeInvalidManifest, Message: "manifest publishedAt must be RFC3339"}
	}
	if !kitVersionPattern.MatchString(m.Version) {
		return &KitManifestError{Code: ErrCodeInvalidManifest, Message: "manifest version is invalid"}
	}
	if !IsValidSemver(m.NpmVersion) {
		return &KitManifestError{Code: ErrCodeInvalidManifest, Message: "manifest npmVersion must be valid semver"}
	}
	mapped, ok := ToNpmSemver(m.Version)
	if !ok || mapped != m.NpmVersion {
		return &KitManifestError{Code: ErrCodeInvalidManifest, Message: "manifest version does not match npmVersion"}
	}
	if !kitHex40Pattern.MatchString(m.SourceCommit) {
		return &KitManifestError{Code: ErrCodeInvalidManifest, Message: "manifest sourceCommit must be 40 lowercase hex characters"}
	}
	if rawCompat, exists := rawObj["compatibility"]; !exists || len(rawCompat) == 0 {
		return &KitManifestError{Code: ErrCodeInvalidManifest, Message: "manifest compatibility object is required"}
	}
	if rawRollout, exists := rawObj["rollout"]; !exists || len(rawRollout) == 0 {
		return &KitManifestError{Code: ErrCodeInvalidManifest, Message: "manifest rollout object is required"}
	}
	if m.Rollout.Percent < 0 || m.Rollout.Percent > 100 || strings.TrimSpace(m.Rollout.Salt) == "" || len(m.Rollout.Salt) > 128 {
		return &KitManifestError{Code: ErrCodeInvalidManifest, Message: "manifest rollout percent or salt is invalid"}
	}
	for capName, capVersion := range m.Capabilities {
		if strings.TrimSpace(capName) == "" || !kitMajorMinorPattern.MatchString(capVersion) {
			return &KitManifestError{Code: ErrCodeInvalidManifest, Message: fmt.Sprintf("manifest capability %q has invalid version", capName)}
		}
	}
	for engName, eng := range m.Engines {
		if strings.TrimSpace(engName) == "" || strings.TrimSpace(eng.Version) == "" || strings.TrimSpace(eng.Tag) == "" {
			return &KitManifestError{Code: ErrCodeInvalidManifest, Message: fmt.Sprintf("manifest engine %q is incomplete", engName)}
		}
	}
	if len(m.Kits) == 0 {
		return &KitManifestError{Code: ErrCodeInvalidManifest, Message: "manifest kits map must be non-empty"}
	}
	for target, kit := range m.Kits {
		if !kitTargetKeyPattern.MatchString(target) {
			return &KitManifestError{Code: ErrCodeInvalidKit, Message: fmt.Sprintf("invalid kit target key %q", target)}
		}
		if err := validateKitTargetEntry(target, kit, m.Compatibility.ArchiveLayout); err != nil {
			return err
		}
	}
	return nil
}

func isSupportedKitCLIContractMajor(major int) bool {
	return major == SupportedKitCLIContractMajor || major == SupportedKitCLIContractMajorV4
}

func isSupportedKitArchiveLayout(layout string) bool {
	return layout == SupportedKitArchiveLayout || layout == SupportedKitArchiveLayoutV2
}

func validateKitPythonRuntimeEntry(target string, rt *KitManifestPythonRuntime) error {
	if rt == nil {
		return &KitManifestError{Code: ErrCodeInvalidKit, Message: "kit pythonRuntime is required for npm-package-v2"}
	}
	expectedPkg := "@simplexai/localmodels-python-" + target
	if rt.Package != expectedPkg {
		return &KitManifestError{Code: ErrCodeInvalidKit, Message: fmt.Sprintf("kit pythonRuntime package %q does not match %q", rt.Package, expectedPkg)}
	}
	if !IsValidSemver(rt.Version) {
		return &KitManifestError{Code: ErrCodeInvalidKit, Message: "kit pythonRuntime version must be valid semver"}
	}
	if err := validatePublicHTTPSURL(rt.URL); err != nil {
		return &KitManifestError{Code: ErrCodeInvalidKit, Message: fmt.Sprintf("kit pythonRuntime url: %v", err)}
	}
	if len(rt.Mirrors) > MaxKitMirrors {
		return &KitManifestError{Code: ErrCodeInvalidKit, Message: fmt.Sprintf("kit pythonRuntime mirrors exceed maximum of %d", MaxKitMirrors)}
	}
	for _, mirror := range rt.Mirrors {
		if err := validatePublicHTTPSURL(mirror); err != nil {
			return &KitManifestError{Code: ErrCodeInvalidKit, Message: fmt.Sprintf("kit pythonRuntime mirror url: %v", err)}
		}
	}
	if !kitHex64Pattern.MatchString(rt.SHA256) {
		return &KitManifestError{Code: ErrCodeInvalidKit, Message: "kit pythonRuntime sha256 must be 64 lowercase hex characters"}
	}
	if !kitHex64Pattern.MatchString(rt.ManifestSHA256) {
		return &KitManifestError{Code: ErrCodeInvalidKit, Message: "kit pythonRuntime manifestSha256 must be 64 lowercase hex characters"}
	}
	if rt.Bytes <= 0 || rt.Bytes > MaxKitArchiveBytes {
		return &KitManifestError{Code: ErrCodeInvalidKit, Message: "kit pythonRuntime bytes must be positive and within bounds"}
	}
	if !isSafeKitRelativePath(rt.Python) {
		return &KitManifestError{Code: ErrCodeInvalidKit, Message: "kit pythonRuntime python path is invalid"}
	}
	return nil
}

func validateKitTargetEntry(target string, kit KitManifestTarget, archiveLayout string) error {
	if err := validatePublicHTTPSURL(kit.URL); err != nil {
		return &KitManifestError{Code: ErrCodeInvalidKit, Message: fmt.Sprintf("kit url: %v", err)}
	}
	if len(kit.Mirrors) > MaxKitMirrors {
		return &KitManifestError{Code: ErrCodeInvalidKit, Message: fmt.Sprintf("kit mirrors exceed maximum of %d", MaxKitMirrors)}
	}
	for _, mirror := range kit.Mirrors {
		if err := validatePublicHTTPSURL(mirror); err != nil {
			return &KitManifestError{Code: ErrCodeInvalidKit, Message: fmt.Sprintf("kit mirror url: %v", err)}
		}
	}
	if !kitHex64Pattern.MatchString(kit.SHA256) {
		return &KitManifestError{Code: ErrCodeInvalidKit, Message: "kit sha256 must be 64 lowercase hex characters"}
	}
	if !kitHex64Pattern.MatchString(kit.ManifestSHA256) {
		return &KitManifestError{Code: ErrCodeInvalidKit, Message: "kit manifestSha256 must be 64 lowercase hex characters"}
	}
	if !kitHex40Pattern.MatchString(kit.SourceCommit) {
		return &KitManifestError{Code: ErrCodeInvalidKit, Message: "kit sourceCommit must be 40 lowercase hex characters"}
	}
	if kit.Bytes <= 0 || kit.Bytes > MaxKitArchiveBytes {
		return &KitManifestError{Code: ErrCodeInvalidKit, Message: "kit bytes must be positive and within bounds"}
	}
	switch archiveLayout {
	case SupportedKitArchiveLayoutV2:
		if err := validateKitPythonRuntimeEntry(target, kit.PythonRuntime); err != nil {
			return err
		}
	case SupportedKitArchiveLayout:
		if kit.PythonRuntime != nil {
			return &KitManifestError{
				Code:    ErrCodeInvalidKit,
				Message: fmt.Sprintf("kit pythonRuntime is not allowed for archiveLayout %q", archiveLayout),
			}
		}
	default:
		if kit.PythonRuntime != nil {
			if err := validateKitPythonRuntimeEntry(target, kit.PythonRuntime); err != nil {
				return err
			}
		}
	}
	return nil
}

func validatePublicHTTPSURL(raw string) error {
	if raw == "" || strings.TrimSpace(raw) != raw {
		return errors.New("URL must not be empty or contain surrounding whitespace")
	}
	parsed, err := url.Parse(raw)
	if err != nil {
		return errors.New("malformed URL")
	}
	if !strings.EqualFold(parsed.Scheme, "https") {
		return fmt.Errorf("scheme %q is not https", parsed.Scheme)
	}
	if parsed.User != nil {
		return errors.New("embedded credentials are forbidden")
	}
	if parsed.RawQuery != "" || parsed.Fragment != "" || strings.Contains(raw, "?") || strings.Contains(raw, "#") {
		return errors.New("query strings and fragments are forbidden")
	}
	return validatePublicHTTPSHost(parsed.Hostname())
}

func validatePublicHTTPSHost(hostname string) error {
	host := strings.TrimRight(strings.ToLower(strings.TrimSpace(hostname)), ".")
	if host == "" {
		return errors.New("missing hostname")
	}
	if addr, parseErr := netip.ParseAddr(host); parseErr == nil {
		if !isPublicIP(addr) || netguard.IsDisallowedIP(addr) {
			return fmt.Errorf("non-public IP host %q", host)
		}
		return nil
	}
	// Reject dotted non-canonical IPv4 literals (such as 127.1, 0177.0.0.1,
	// 0x7f.0.0.1, 169.254.43518): valid public DNS TLDs are never purely decimal
	// digits or 0x-prefixed hex.
	if isNumericOrHexIPv4LikeHost(host) {
		return fmt.Errorf("unsupported IP literal host %q", host)
	}
	if _, forbidden := internalKitHosts[host]; forbidden || !strings.Contains(host, ".") {
		return fmt.Errorf("non-public host %q", host)
	}
	for _, suffix := range internalKitHostSuffixes {
		if strings.HasSuffix(host, suffix) {
			return fmt.Errorf("non-public host %q", host)
		}
	}
	return nil
}

func isNumericOrHexIPv4LikeHost(host string) bool {
	idx := strings.LastIndexByte(host, '.')
	if idx < 0 || idx == len(host)-1 {
		return false
	}
	lastLabel := host[idx+1:]
	if len(lastLabel) == 0 {
		return false
	}
	if strings.HasPrefix(lastLabel, "0x") && len(lastLabel) > 2 {
		for i := 2; i < len(lastLabel); i++ {
			c := lastLabel[i]
			if !((c >= '0' && c <= '9') || (c >= 'a' && c <= 'f')) {
				return false
			}
		}
		return true
	}
	for i := range len(lastLabel) {
		if lastLabel[i] < '0' || lastLabel[i] > '9' {
			return false
		}
	}
	return true
}

func isPublicIP(addr netip.Addr) bool {
	if addr.Zone() != "" {
		return false
	}
	ip := addr.Unmap()
	if ip.Is4() {
		for _, prefix := range nonPublicIPv4Prefixes {
			if prefix.Contains(ip) {
				return false
			}
		}
		return true
	}
	if ip.Is6() {
		if nat64WellKnownPrefix.Contains(ip) {
			raw := ip.As16()
			v4 := netip.AddrFrom4([4]byte{raw[12], raw[13], raw[14], raw[15]})
			return isPublicIP(v4)
		}
		if ip.IsUnspecified() || ip.IsLoopback() || ip.IsMulticast() ||
			ip.IsPrivate() || ip.IsLinkLocalUnicast() || ip.IsLinkLocalMulticast() ||
			ipv6SiteLocalPrefix.Contains(ip) || ipv6DocPrefix.Contains(ip) {
			return false
		}
		return ipv6GlobalUnicast.Contains(ip)
	}
	return false
}

// isFakeIPProxyAddr reports whether addr is an unmapped RFC 2544 IPv4 address
// in 198.18.0.0/15, used by transparent TUN proxies (Clash/Mihomo, Surge,
// Shadowrocket, sing-box) in FakeIP DNS mode. Callers must allow this range
// only for DNS-resolved validated public HTTPS hostnames, never for literal IP
// URLs, manifests, or redirects.
func isFakeIPProxyAddr(addr netip.Addr) bool {
	if !addr.IsValid() || addr.Zone() != "" {
		return false
	}
	ip := addr.Unmap()
	return ip.Is4() && tunFakeIPv4Prefix.Contains(ip)
}

// ValidateKitManifestCompatibility checks a verified Schema v2 manifest against
// this Linger release's CLI, schema, HTTP, catalog, runtime baseline, and target
// compatibility gates, returning the target's kit metadata on success.
func ValidateKitManifestCompatibility(m KitManifestV2, opts VerifyKitManifestOptions) (KitManifestTarget, error) {
	compat := m.Compatibility
	cliMajor, _, ok := parseMajorMinor(compat.CLIContract)
	if !ok || !isSupportedKitCLIContractMajor(cliMajor) {
		return KitManifestTarget{}, &KitManifestError{
			Code:    ErrCodeIncompatibleCLIContract,
			Message: fmt.Sprintf("cliContract %q is not supported (requires major %d or %d)", compat.CLIContract, SupportedKitCLIContractMajor, SupportedKitCLIContractMajorV4),
		}
	}
	if !isSupportedKitArchiveLayout(compat.ArchiveLayout) {
		return KitManifestTarget{}, &KitManifestError{
			Code:    ErrCodeIncompatibleArchiveLayout,
			Message: fmt.Sprintf("archiveLayout %q is not supported", compat.ArchiveLayout),
		}
	}
	if !kitMajorMinorPattern.MatchString(compat.KitPythonMinor) {
		return KitManifestTarget{}, &KitManifestError{
			Code:    ErrCodeInvalidManifest,
			Message: fmt.Sprintf("kitPythonMinor %q is invalid", compat.KitPythonMinor),
		}
	}
	if !IsValidSemver(compat.MinLingerVersion) {
		return KitManifestTarget{}, &KitManifestError{
			Code:    ErrCodeIncompatibleLingerVersion,
			Message: "minLingerVersion must be valid semver",
		}
	}
	if compat.MaxLingerVersion != nil {
		if !IsValidSemver(*compat.MaxLingerVersion) {
			return KitManifestTarget{}, &KitManifestError{
				Code:    ErrCodeIncompatibleLingerVersion,
				Message: "maxLingerVersion must be valid semver",
			}
		}
		cmp, err := CompareSemver(*compat.MaxLingerVersion, compat.MinLingerVersion)
		if err != nil || cmp < 0 {
			return KitManifestTarget{}, &KitManifestError{
				Code:    ErrCodeIncompatibleLingerVersion,
				Message: "maxLingerVersion must be >= minLingerVersion",
			}
		}
	}
	if opts.LingerVersion != "" {
		if !IsValidSemver(opts.LingerVersion) {
			return KitManifestTarget{}, &KitManifestError{
				Code:    ErrCodeIncompatibleLingerVersion,
				Message: fmt.Sprintf("current Linger version %q is not valid semver", opts.LingerVersion),
			}
		}
		minCmp, err := CompareSemver(opts.LingerVersion, compat.MinLingerVersion)
		if err != nil || minCmp < 0 {
			return KitManifestTarget{}, &KitManifestError{
				Code:    ErrCodeIncompatibleLingerVersion,
				Message: fmt.Sprintf("Linger %s is below minLingerVersion %s", opts.LingerVersion, compat.MinLingerVersion),
			}
		}
		if compat.MaxLingerVersion != nil {
			maxCmp, err := CompareSemver(opts.LingerVersion, *compat.MaxLingerVersion)
			if err != nil || maxCmp > 0 {
				return KitManifestTarget{}, &KitManifestError{
					Code:    ErrCodeIncompatibleLingerVersion,
					Message: fmt.Sprintf("Linger %s exceeds maxLingerVersion %s", opts.LingerVersion, *compat.MaxLingerVersion),
				}
			}
		}
	}
	if !IsValidSemver(compat.MinDaemonVersion) {
		return KitManifestTarget{}, &KitManifestError{
			Code:    ErrCodeIncompatibleDaemonVersion,
			Message: "minDaemonVersion must be valid semver",
		}
	}
	if opts.DaemonVersion != "" {
		if !IsValidSemver(opts.DaemonVersion) {
			return KitManifestTarget{}, &KitManifestError{
				Code:    ErrCodeIncompatibleDaemonVersion,
				Message: fmt.Sprintf("current Daemon version %q is not valid semver", opts.DaemonVersion),
			}
		}
		cmp, err := CompareSemver(opts.DaemonVersion, compat.MinDaemonVersion)
		if err != nil || cmp < 0 {
			return KitManifestTarget{}, &KitManifestError{
				Code:    ErrCodeIncompatibleDaemonVersion,
				Message: fmt.Sprintf("Daemon %s is below minDaemonVersion %s", opts.DaemonVersion, compat.MinDaemonVersion),
			}
		}
	}
	capLimit := opts.MaxCatalogModelsCap
	if capLimit <= 0 {
		capLimit = DefaultMaxKitCatalogModels
	}
	if compat.MaxCatalogModels < 1 || compat.MaxCatalogModels > capLimit {
		return KitManifestTarget{}, &KitManifestError{
			Code:    ErrCodeIncompatibleCatalogLimit,
			Message: fmt.Sprintf("maxCatalogModels %d outside supported range [1, %d]", compat.MaxCatalogModels, capLimit),
		}
	}
	for key, want := range requiredDiskSchemas {
		got, exists := compat.DiskSchemas[key]
		if !exists || got != want {
			return KitManifestTarget{}, &KitManifestError{
				Code:    ErrCodeIncompatibleDiskSchema,
				Message: fmt.Sprintf("diskSchemas.%s %q does not match %q", key, got, want),
			}
		}
	}
	for key, want := range requiredHTTPContracts {
		got, exists := compat.HTTPContracts[key]
		if !exists || got != want {
			return KitManifestTarget{}, &KitManifestError{
				Code:    ErrCodeIncompatibleHTTPContract,
				Message: fmt.Sprintf("httpContracts.%s %d does not match %d", key, got, want),
			}
		}
	}

	minBaselines := opts.MinimumRuntimeBaselines
	if minBaselines == nil {
		minBaselines = make(map[string]string, len(managedHarnessRuntimes))
		for _, rt := range managedHarnessRuntimes {
			if minVer, ok := native.MinimumVersions[rt]; ok {
				minBaselines[rt] = minVer
			}
		}
	}
	for rt, minVer := range minBaselines {
		baseline, exists := m.RuntimeBaselines[rt]
		if !exists || !IsValidSemver(baseline) {
			return KitManifestTarget{}, &KitManifestError{
				Code:    ErrCodeIncompatibleRuntimeBaseline,
				Message: fmt.Sprintf("runtimeBaselines.%s is missing or invalid", rt),
			}
		}
		cmp, err := CompareSemver(baseline, minVer)
		if err != nil || cmp < 0 {
			return KitManifestTarget{}, &KitManifestError{
				Code:    ErrCodeIncompatibleRuntimeBaseline,
				Message: fmt.Sprintf("runtimeBaselines.%s %s is below minimum %s", rt, baseline, minVer),
			}
		}
		version, versionExists := m.RuntimeVersions[rt]
		if !versionExists || !IsValidSemver(version) {
			return KitManifestTarget{}, &KitManifestError{
				Code:    ErrCodeIncompatibleRuntimeBaseline,
				Message: fmt.Sprintf("runtimeVersions.%s is missing or invalid", rt),
			}
		}
		verCmp, err := CompareSemver(version, minVer)
		if err != nil || verCmp < 0 {
			return KitManifestTarget{}, &KitManifestError{
				Code:    ErrCodeIncompatibleRuntimeBaseline,
				Message: fmt.Sprintf("runtimeVersions.%s %s is below minimum %s", rt, version, minVer),
			}
		}
	}

	target := strings.TrimSpace(opts.Target)
	if target == "" {
		target = CurrentKitTarget()
	}
	kit, exists := m.Kits[target]
	if !exists {
		return KitManifestTarget{}, &KitManifestError{
			Code:    ErrCodeUnsupportedTarget,
			Message: fmt.Sprintf("manifest has no kit for target %q", target),
		}
	}
	if err := validateKitTargetEntry(target, kit, compat.ArchiveLayout); err != nil {
		return KitManifestTarget{}, err
	}
	return kit, nil
}

// VerifyAndValidateKitManifest verifies the Ed25519 signature over rawBytes and
// enforces all Schema v2 compatibility gates for the target platform.
func VerifyAndValidateKitManifest(rawBytes []byte, signature string, opts VerifyKitManifestOptions) (KitManifestV2, KitManifestTarget, error) {
	manifest, err := VerifyKitManifestV2(rawBytes, signature, opts)
	if err != nil {
		return KitManifestV2{}, KitManifestTarget{}, err
	}
	kit, err := ValidateKitManifestCompatibility(manifest, opts)
	if err != nil {
		return KitManifestV2{}, KitManifestTarget{}, err
	}
	return manifest, kit, nil
}

func parseMajorMinor(raw string) (major, minor int, ok bool) {
	match := kitMajorMinorPattern.FindStringSubmatch(strings.TrimSpace(raw))
	if match == nil {
		return 0, 0, false
	}
	maj, err1 := strconv.Atoi(match[1])
	minVal, err2 := strconv.Atoi(match[2])
	if err1 != nil || err2 != nil {
		return 0, 0, false
	}
	return maj, minVal, true
}

// ToNpmSemver converts supported PEP 440 localmodels versions (such as
// "0.1.0.dev112" or "0.1.0rc1") and standard semver strings into canonical
// semver form.
func ToNpmSemver(raw string) (string, bool) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return "", false
	}
	if match := kitPEP440DevPattern.FindStringSubmatch(trimmed); match != nil {
		trimmed = match[1] + "-dev." + match[2]
	} else if match := kitPEP440PrePattern.FindStringSubmatch(trimmed); match != nil {
		trimmed = match[1] + "-" + match[2] + "." + match[3]
	}
	if !IsValidSemver(trimmed) {
		return "", false
	}
	return trimmed, true
}

// IsValidSemver reports whether raw matches strict x.y.z[-prerelease] semver.
func IsValidSemver(raw string) bool {
	return kitSemverPattern.MatchString(strings.TrimSpace(raw))
}

// IsPrereleaseVersion reports whether a semver or PEP 440 kit version has a
// prerelease qualifier.
func IsPrereleaseVersion(raw string) bool {
	mapped, ok := ToNpmSemver(raw)
	if !ok {
		return false
	}
	return strings.Contains(mapped, "-")
}

type parsedSemver struct {
	core [3]uint64
	pre  []string
}

func parseSemver(raw string) (parsedSemver, error) {
	match := kitSemverPattern.FindStringSubmatch(strings.TrimSpace(raw))
	if match == nil {
		return parsedSemver{}, fmt.Errorf("invalid semver %q", raw)
	}
	var out parsedSemver
	for i := range 3 {
		v, err := strconv.ParseUint(match[i+1], 10, 64)
		if err != nil {
			return parsedSemver{}, fmt.Errorf("semver numeric overflow in %q", raw)
		}
		out.core[i] = v
	}
	if match[4] != "" {
		out.pre = strings.Split(match[4], ".")
	}
	return out, nil
}

// CompareSemver returns -1, 0, or 1 comparing two strict semver strings using
// SemVer 2.0.0 precedence.
func CompareSemver(a, b string) (int, error) {
	pa, err := parseSemver(a)
	if err != nil {
		return 0, err
	}
	pb, err := parseSemver(b)
	if err != nil {
		return 0, err
	}
	for i := range 3 {
		if pa.core[i] != pb.core[i] {
			if pa.core[i] < pb.core[i] {
				return -1, nil
			}
			return 1, nil
		}
	}
	if len(pa.pre) == 0 && len(pb.pre) == 0 {
		return 0, nil
	}
	if len(pa.pre) == 0 {
		return 1, nil
	}
	if len(pb.pre) == 0 {
		return -1, nil
	}
	limit := min(len(pa.pre), len(pb.pre))
	for i := range limit {
		x, y := pa.pre[i], pb.pre[i]
		if x == y {
			continue
		}
		nx, errX := parseUnsignedDigits(x)
		ny, errY := parseUnsignedDigits(y)
		if errX == nil && errY == nil {
			if nx < ny {
				return -1, nil
			}
			if nx > ny {
				return 1, nil
			}
			continue
		}
		if errX == nil {
			return -1, nil
		}
		if errY == nil {
			return 1, nil
		}
		if x < y {
			return -1, nil
		}
		return 1, nil
	}
	if len(pa.pre) < len(pb.pre) {
		return -1, nil
	}
	if len(pa.pre) > len(pb.pre) {
		return 1, nil
	}
	return 0, nil
}

func parseUnsignedDigits(s string) (uint64, error) {
	if s == "" {
		return 0, errors.New("empty")
	}
	for i := range len(s) {
		if s[i] < '0' || s[i] > '9' {
			return 0, errors.New("not digits")
		}
	}
	return strconv.ParseUint(s, 10, 64)
}

// CompareKitVersion compares two localmodels kit versions (PEP 440 or semver)
// after mapping both with ToNpmSemver, ordering PEP 440 prerelease tags
// (dev < a < b < rc < final release) to match Python packaging and speech.go.
func CompareKitVersion(a, b string) (int, error) {
	na, okA := ToNpmSemver(a)
	if !okA {
		return 0, fmt.Errorf("invalid kit version %q", a)
	}
	nb, okB := ToNpmSemver(b)
	if !okB {
		return 0, fmt.Errorf("invalid kit version %q", b)
	}
	pa, err := parseSemver(na)
	if err != nil {
		return 0, err
	}
	pb, err := parseSemver(nb)
	if err != nil {
		return 0, err
	}
	for i := range 3 {
		if pa.core[i] != pb.core[i] {
			if pa.core[i] < pb.core[i] {
				return -1, nil
			}
			return 1, nil
		}
	}
	if len(pa.pre) == 0 && len(pb.pre) == 0 {
		return 0, nil
	}
	if len(pa.pre) == 0 {
		return 1, nil
	}
	if len(pb.pre) == 0 {
		return -1, nil
	}
	rankA, okRankA := pep440PrereleaseTagRank(pa.pre[0])
	rankB, okRankB := pep440PrereleaseTagRank(pb.pre[0])
	if okRankA && okRankB && rankA != rankB {
		if rankA < rankB {
			return -1, nil
		}
		return 1, nil
	}
	return CompareSemver(na, nb)
}

func pep440PrereleaseTagRank(tag string) (int, bool) {
	switch strings.ToLower(tag) {
	case "dev":
		return 0, true
	case "a", "alpha":
		return 1, true
	case "b", "beta":
		return 2, true
	case "rc":
		return 3, true
	default:
		return 0, false
	}
}

// NormalizeKitChannel maps a kit or Desktop update channel string ("stable",
// "next", "beta", "canary") to its canonical localmodels kit channel. Unknown
// or empty inputs return ("", false) so callers fail closed to "stable".
func NormalizeKitChannel(raw string) (string, bool) {
	switch strings.ToLower(strings.TrimSpace(raw)) {
	case KitChannelStable:
		return KitChannelStable, true
	case KitChannelNext, "beta", "canary":
		return KitChannelNext, true
	default:
		return "", false
	}
}

// ResolveConfiguredKitChannel resolves the effective localmodels kit update
// channel policy ("stable" or "next") in precedence order:
// LINGER_LOCALMODELS_UPDATE_CHANNEL > LINGER_UPDATE_CHANNEL > configuredChannel
// > "stable". Any non-empty unrecognized value fails closed to "stable" rather
// than falling through to a lower-precedence source.
func ResolveConfiguredKitChannel(configuredChannel string, environment map[string]string) string {
	if raw, ok := lookupEnvCaseInsensitive(environment, EnvLocalModelsUpdateChannel); ok {
		if trimmed := strings.TrimSpace(raw); trimmed != "" {
			if ch, valid := NormalizeKitChannel(trimmed); valid {
				return ch
			}
			return KitChannelStable
		}
	}
	if raw, ok := lookupEnvCaseInsensitive(environment, EnvDesktopUpdateChannel); ok {
		if trimmed := strings.TrimSpace(raw); trimmed != "" {
			if ch, valid := NormalizeKitChannel(trimmed); valid {
				return ch
			}
			return KitChannelStable
		}
	}
	if ch, ok := NormalizeKitChannel(configuredChannel); ok {
		return ch
	}
	return KitChannelStable
}

// AllowedChannelsForPolicy returns the manifest channels checked for a
// configured channel policy. Explicit "next" opt-in checks "next" and also
// allows promoted "stable" releases to win; default and unrecognized policies
// fail closed to ["stable"].
func AllowedChannelsForPolicy(configuredChannel string) []string {
	if ch, ok := NormalizeKitChannel(configuredChannel); ok && ch == KitChannelNext {
		return []string{KitChannelNext, KitChannelStable}
	}
	return []string{KitChannelStable}
}

// AllowedChannelsForBaseline returns the default manifest channels allowed when
// no explicit channel opt-in is configured: strictly ["stable"], regardless of
// whether baselineVersion is a prerelease (.devN/rcN), formal semver, or empty.
func AllowedChannelsForBaseline(_ string) []string {
	return []string{KitChannelStable}
}

// IsChannelAllowedForPolicy reports whether a candidate manifest on channel
// with candidateVersion is eligible under configuredChannel for baselineVersion.
// Default ("stable") policy strictly rejects "next" manifests (and rejects
// prerelease versions unless baselineVersion is itself a prerelease); explicit
// "next" policy allows both "next" and promoted "stable" manifests regardless
// of baselineVersion.
func IsChannelAllowedForPolicy(channel, candidateVersion, baselineVersion, configuredChannel string) bool {
	if channel != KitChannelNext && channel != KitChannelStable {
		return false
	}
	if _, ok := ToNpmSemver(candidateVersion); !ok {
		return false
	}
	trimmedBase := strings.TrimSpace(baselineVersion)
	if trimmedBase != "" {
		if _, ok := ToNpmSemver(trimmedBase); !ok {
			return false
		}
	}
	policy := KitChannelStable
	if ch, ok := NormalizeKitChannel(configuredChannel); ok {
		policy = ch
	}
	if policy == KitChannelNext {
		return true
	}
	if channel != KitChannelStable {
		return false
	}
	if trimmedBase == "" || !IsPrereleaseVersion(trimmedBase) {
		return !IsPrereleaseVersion(candidateVersion)
	}
	return true
}

// IsChannelAllowedForBaseline reports whether a candidate manifest on channel
// with candidateVersion is eligible under the default fail-closed "stable"
// policy for baselineVersion.
func IsChannelAllowedForBaseline(channel, candidateVersion, baselineVersion string) bool {
	return IsChannelAllowedForPolicy(channel, candidateVersion, baselineVersion, KitChannelStable)
}

// RolloutBucket computes the deterministic 0..99 rollout bucket as:
// binary.BigEndian.Uint32(sha256(computerID + ":" + salt)[:4]) % 100.
func RolloutBucket(computerID, salt string) int {
	sum := sha256.Sum256([]byte(computerID + ":" + salt))
	return int(binary.BigEndian.Uint32(sum[:4]) % 100)
}

// IsInRollout reports whether computerID falls within the rollout percentage.
func IsInRollout(computerID string, rollout KitManifestRollout) bool {
	if rollout.Percent <= 0 {
		return false
	}
	if rollout.Percent >= 100 {
		return true
	}
	if strings.TrimSpace(computerID) == "" || strings.TrimSpace(rollout.Salt) == "" {
		return false
	}
	return RolloutBucket(computerID, rollout.Salt) < rollout.Percent
}
