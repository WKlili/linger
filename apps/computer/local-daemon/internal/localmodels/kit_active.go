package localmodels

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"sort"
	"strings"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/platform/privatefs"
)

const (
	// ActiveKitRecordSchema identifies <toolsRoot>/active.json documents.
	ActiveKitRecordSchema = "linger.localmodels-active/v1"
	// ActiveKitFileName is the filename of the verified active override record.
	ActiveKitFileName = "active.json"
	// BundledKitRecordSchema identifies <toolsRoot>/bundled.json documents.
	BundledKitRecordSchema = "linger.localmodels-bundled/v1"
	// BundledKitFileName is the filename persisting the bundled baseline kit.
	BundledKitFileName = "bundled.json"
	// RejectedKitsRecordSchema identifies <toolsRoot>/rejected.json documents.
	RejectedKitsRecordSchema = "linger.localmodels-rejected/v1"
	// RejectedKitsFileName is the filename tracking rolled-back kit versions.
	RejectedKitsFileName = "rejected.json"
	// HostCompatRecordSchema identifies <daemonStateDir>/localmodels-host-compat.json.
	HostCompatRecordSchema = "linger.localmodels-host-compat/v1"
	// HostCompatFileName persists the last confirmed Desktop LingerVersion for
	// standalone offline CLI compatibility checks without altering computer.json.
	HostCompatFileName = "localmodels-host-compat.json"

	// MaxActiveKitFileBytes bounds active.json reads (current + previous signed manifests).
	MaxActiveKitFileBytes = 640 * 1024
	// MaxBundledKitFileBytes bounds bundled.json reads.
	MaxBundledKitFileBytes = 64 * 1024
	// MaxRejectedKitsFileBytes bounds rejected.json reads.
	MaxRejectedKitsFileBytes = 128 * 1024
	// MaxHostCompatFileBytes bounds localmodels-host-compat.json reads.
	MaxHostCompatFileBytes = 16 * 1024
	// MaxRejectedKitEntries caps persisted rollback rejection records.
	MaxRejectedKitEntries = 64
	// DefaultMinRetainedKitDirs keeps at least two newest kit directories during GC.
	DefaultMinRetainedKitDirs = 2
	// kitRuntimesDirName stores content-addressed shared Python runtimes under <toolsRoot>/python/<sha256>.
	kitRuntimesDirName = "python"

	maxLauncherScanBytes = 512 * 1024
)

// ActiveKitSnapshot stores one signed manifest and its unpacked kit directory.
type ActiveKitSnapshot struct {
	ManifestRaw string `json:"manifestRaw"`
	Signature   string `json:"signature"`
	Target      string `json:"target"`
	KitDir      string `json:"kitDir"`
	UpdatedAt   string `json:"updatedAt"`
}

// ActiveKitRecord is the persisted <toolsRoot>/active.json pointer.
type ActiveKitRecord struct {
	Schema      string             `json:"schema"`
	ManifestRaw string             `json:"manifestRaw"`
	Signature   string             `json:"signature"`
	Target      string             `json:"target"`
	KitDir      string             `json:"kitDir"`
	UpdatedAt   string             `json:"updatedAt"`
	Previous    *ActiveKitSnapshot `json:"previous,omitempty"`
}

// VerifiedActiveKit holds a cryptographically verified active.json entry and its
// verified on-disk Python and module paths.
type VerifiedActiveKit struct {
	Record          ActiveKitRecord
	Manifest        KitManifestV2
	Target          string
	Kit             KitManifestTarget
	KitDir          string
	Python          string
	ModuleDirectory string
}

// ResolveEffectiveKitOptions configures active-vs-bundled kit resolution.
type ResolveEffectiveKitOptions struct {
	VerifyKitManifestOptions
	// BundledVersion optionally supplies the baseline bundled kit version.
	// When empty, ResolveEffectiveKit reads bundled.VersionFromDisk() unless
	// bundled already points at the verified active kit directory.
	BundledVersion string
	// RetireStale deletes active.json when it is overtaken by bundled, uses a
	// disallowed channel, or fails compatibility for the current Linger/Daemon.
	RetireStale bool
}

// BundledKitRecord persists the verified bundled baseline kit under
// <toolsRoot>/bundled.json so restarts, rollbacks, incompatible active.json
// retirements, and kit GC retain the baseline even when computer.json points
// at the active kit.
type BundledKitRecord struct {
	Schema          string `json:"schema"`
	KitDir          string `json:"kitDir"`
	Python          string `json:"python"`
	ModuleDirectory string `json:"moduleDirectory"`
	Version         string `json:"version,omitempty"`
	UpdatedAt       string `json:"updatedAt,omitempty"`
}

// HostCompatRecord persists the last confirmed Desktop Linger version inside
// the Daemon state directory so offline CLI invocations against the same
// Desktop config enforce minLingerVersion and maxLingerVersion without adding
// unknown fields to computer.json.
type HostCompatRecord struct {
	Schema        string `json:"schema"`
	LingerVersion string `json:"lingerVersion"`
	UpdatedAt     string `json:"updatedAt,omitempty"`
}

// EffectiveKitResolution describes which kit should be used and why.
type EffectiveKitResolution struct {
	Tool         *Tool
	BundledTool  *Tool
	Origin       KitOrigin
	Active       *VerifiedActiveKit
	RetiredStale bool
	Reason       string
	Err          error
}

// RejectedKitEntry records a kit version+sha256 rejected after post-activation
// rollback so future polls do not retry-loop on a broken kit.
type RejectedKitEntry struct {
	Key        string `json:"key"`
	Version    string `json:"version"`
	SHA256     string `json:"sha256"`
	Reason     string `json:"reason,omitempty"`
	RejectedAt string `json:"rejectedAt"`
}

// RejectedKitsRecord is the persisted <toolsRoot>/rejected.json document.
type RejectedKitsRecord struct {
	Schema  string             `json:"schema"`
	Entries []RejectedKitEntry `json:"entries"`
}

// PruneKitDirsOptions configures safe garbage collection of unused kit dirs.
type PruneKitDirsOptions struct {
	// KeepDirs lists absolute kit directories (or paths inside them) that must
	// never be deleted (for example bundled baseline, active, or rollback kits).
	KeepDirs []string
	// KeepSHA256s lists 64-hex kit directory names that must never be deleted.
	KeepSHA256s []string
	// StateDirectory is optional LOCALMODELS_STATE scanned for live model
	// deployments and Speech/TTS sidecar launcher references.
	StateDirectory string
	// BaseDirectory is optional LOCALMODELS_BASE_DIR (--base-dir) scanned for
	// live Speech/TTS frontend venv pyvenv.cfg references under <baseDir>/frontends/.
	// Defaults to <dirname(StateDirectory)>/models when StateDirectory is provided.
	BaseDirectory string
	// ToolsDataDir is optional LOCALMODELS_TOOLS_DIR scanned for owned.json and
	// frontend pyvenv.cfg references. Defaults to resolveToolsDirectory(StateDirectory).
	ToolsDataDir string
	// AdditionalReferencedPaths names extra launcher or config files to scan for
	// kit directory references before deleting anything.
	AdditionalReferencedPaths []string
	// MinRetained guarantees at least this many newest kit directories remain on
	// disk (defaults to DefaultMinRetainedKitDirs when <= 0).
	MinRetained int
}

// PruneKitDirsResult reports which kit directories were kept and removed.
type PruneKitDirsResult struct {
	Kept    []string
	Removed []string
}

type kitToolPythonRuntime struct {
	Package        string `json:"package"`
	Version        string `json:"version"`
	SHA256         string `json:"sha256"`
	Bytes          int64  `json:"bytes"`
	ManifestSHA256 string `json:"manifestSha256"`
	Python         string `json:"python"`
}

type kitToolManifest struct {
	SchemaVersion int                   `json:"schemaVersion"`
	ArchiveLayout string                `json:"archiveLayout,omitempty"`
	Platform      string                `json:"platform"`
	Arch          string                `json:"arch"`
	SourceCommit  string                `json:"sourceCommit"`
	Python        string                `json:"python"`
	PythonRuntime *kitToolPythonRuntime `json:"pythonRuntime,omitempty"`
	ModuleDir     string                `json:"moduleDir"`
	Assets        map[string]string     `json:"assets"`
}

type kitRuntimeManifest struct {
	SchemaVersion int               `json:"schemaVersion"`
	Kind          string            `json:"kind"`
	Platform      string            `json:"platform"`
	Arch          string            `json:"arch"`
	PythonVersion string            `json:"pythonVersion"`
	PythonRelease string            `json:"pythonRelease"`
	SourceSHA256  string            `json:"sourceSha256"`
	Python        string            `json:"python"`
	Assets        map[string]string `json:"assets"`
}

// ActiveKitFilePath returns <toolsRoot>/active.json, or "" when toolsRoot is empty.
func ActiveKitFilePath(toolsRoot string) string {
	trimmed := strings.TrimSpace(toolsRoot)
	if trimmed == "" {
		return ""
	}
	return filepath.Join(filepath.Clean(trimmed), ActiveKitFileName)
}

// BundledKitFilePath returns <toolsRoot>/bundled.json, or "" when toolsRoot is empty.
func BundledKitFilePath(toolsRoot string) string {
	trimmed := strings.TrimSpace(toolsRoot)
	if trimmed == "" {
		return ""
	}
	return filepath.Join(filepath.Clean(trimmed), BundledKitFileName)
}

// RejectedKitsFilePath returns <toolsRoot>/rejected.json, or "" when toolsRoot is empty.
func RejectedKitsFilePath(toolsRoot string) string {
	trimmed := strings.TrimSpace(toolsRoot)
	if trimmed == "" {
		return ""
	}
	return filepath.Join(filepath.Clean(trimmed), RejectedKitsFileName)
}

// HostCompatFilePath returns <daemonStateDir>/localmodels-host-compat.json,
// or "" when daemonStateDir is empty.
func HostCompatFilePath(daemonStateDir string) string {
	trimmed := strings.TrimSpace(daemonStateDir)
	if trimmed == "" {
		return ""
	}
	return filepath.Join(filepath.Clean(trimmed), HostCompatFileName)
}

// WriteHostCompatRecord atomically persists the confirmed Desktop LingerVersion
// with owner-only private permissions.
func WriteHostCompatRecord(daemonStateDir, lingerVersion string) error {
	trimmedDir := strings.TrimSpace(daemonStateDir)
	trimmedVer := strings.TrimSpace(lingerVersion)
	if trimmedDir == "" {
		return errors.New("daemon state directory is required")
	}
	if !IsValidSemver(trimmedVer) {
		return fmt.Errorf("lingerVersion %q is not valid semver", trimmedVer)
	}
	if err := privatefs.EnsureDir(trimmedDir); err != nil {
		return err
	}
	encoded, err := json.MarshalIndent(HostCompatRecord{
		Schema:        HostCompatRecordSchema,
		LingerVersion: trimmedVer,
		UpdatedAt:     time.Now().UTC().Format(time.RFC3339),
	}, "", "  ")
	if err != nil {
		return err
	}
	encoded = append(encoded, '\n')
	return privatefs.WriteFile(HostCompatFilePath(trimmedDir), encoded, false)
}

// ReadHostCompatRecord loads and validates the persisted Desktop LingerVersion
// from <daemonStateDir>/localmodels-host-compat.json.
func ReadHostCompatRecord(daemonStateDir string) (HostCompatRecord, error) {
	path := HostCompatFilePath(daemonStateDir)
	if path == "" {
		return HostCompatRecord{}, os.ErrNotExist
	}
	raw, err := privatefs.ReadFile(path, MaxHostCompatFileBytes)
	if err != nil {
		return HostCompatRecord{}, err
	}
	var record HostCompatRecord
	if err := json.Unmarshal(raw, &record); err != nil {
		return HostCompatRecord{}, fmt.Errorf("parse %s: %w", HostCompatFileName, err)
	}
	if record.Schema != HostCompatRecordSchema {
		return HostCompatRecord{}, fmt.Errorf("unsupported %s schema %q", HostCompatFileName, record.Schema)
	}
	record.LingerVersion = strings.TrimSpace(record.LingerVersion)
	if !IsValidSemver(record.LingerVersion) {
		return HostCompatRecord{}, fmt.Errorf("invalid lingerVersion %q in %s", record.LingerVersion, HostCompatFileName)
	}
	return record, nil
}

// KitDirFromTool extracts the <toolsRoot> and <toolsRoot>/<sha256> kit directory
// when tool points into a content-addressed kit directory. Returns ok=false for
// developer checkouts or non-hashed paths so dev overrides are never replaced.
func KitDirFromTool(tool *Tool) (toolsRoot, kitDir string, ok bool) {
	if tool == nil {
		return "", "", false
	}
	modDir := strings.TrimSpace(tool.ModuleDirectory)
	pythonPath := strings.TrimSpace(tool.Python)
	if modDir == "" || pythonPath == "" {
		return "", "", false
	}
	cleanMod := filepath.Clean(modDir)
	cleanPython := filepath.Clean(pythonPath)
	candidate := cleanMod
	for range 4 {
		parent := filepath.Dir(candidate)
		if parent == candidate {
			break
		}
		candidate = parent
		if kitHex64Pattern.MatchString(filepath.Base(candidate)) {
			toolsRoot := filepath.Dir(candidate)
			if isPathWithin(candidate, cleanPython) || isSharedRuntimePythonPath(toolsRoot, cleanPython) {
				return toolsRoot, candidate, true
			}
			return "", "", false
		}
	}
	return "", "", false
}

func isSharedRuntimePythonPath(toolsRoot, cleanPython string) bool {
	pythonRoot := filepath.Join(toolsRoot, kitRuntimesDirName)
	rel, err := filepath.Rel(pythonRoot, cleanPython)
	if err != nil || rel == "." || rel == ".." || strings.HasPrefix(rel, ".."+string(filepath.Separator)) {
		return false
	}
	parts := strings.Split(filepath.ToSlash(rel), "/")
	return len(parts) >= 2 && kitHex64Pattern.MatchString(parts[0])
}

func kitRuntimeDirPath(toolsRoot, runtimeSHA string) string {
	return filepath.Join(filepath.Clean(strings.TrimSpace(toolsRoot)), kitRuntimesDirName, runtimeSHA)
}

// KitToolsRoot returns the <toolsRoot> directory containing content-addressed
// localmodels kits and active.json for tool, or "" when tool is nil or not in
// a content-addressed kit directory.
func KitToolsRoot(tool *Tool) string {
	root, _, ok := KitDirFromTool(tool)
	if !ok {
		return ""
	}
	return root
}

// IsDevLocalModelsEnvironment reports whether the environment explicitly points
// at a developer localmodels source checkout override.
func IsDevLocalModelsEnvironment(environment map[string]string) bool {
	if len(environment) == 0 {
		return false
	}
	return strings.TrimSpace(environment["LINGER_LOCALMODELS_DEV_PYTHON"]) != "" ||
		strings.TrimSpace(environment["LINGER_LOCALMODELS_DEV_MODULE_DIR"]) != ""
}

// WriteActiveKitRecord atomically writes <toolsRoot>/active.json with 0600
// owner-only permissions (and Windows retry rename semantics via privatefs).
func WriteActiveKitRecord(toolsRoot string, record ActiveKitRecord) error {
	trimmedRoot := strings.TrimSpace(toolsRoot)
	if trimmedRoot == "" {
		return errors.New("tools root is required")
	}
	cleanRoot := filepath.Clean(trimmedRoot)
	if record.Schema == "" {
		record.Schema = ActiveKitRecordSchema
	}
	if record.Schema != ActiveKitRecordSchema {
		return fmt.Errorf("unsupported active kit record schema %q", record.Schema)
	}
	if err := validateActiveKitSnapshot(cleanRoot, ActiveKitSnapshot{
		ManifestRaw: record.ManifestRaw,
		Signature:   record.Signature,
		Target:      record.Target,
		KitDir:      record.KitDir,
		UpdatedAt:   record.UpdatedAt,
	}); err != nil {
		return err
	}
	if record.Previous != nil {
		if err := validateActiveKitSnapshot(cleanRoot, *record.Previous); err != nil {
			return fmt.Errorf("previous active snapshot: %w", err)
		}
	}
	encoded, err := json.MarshalIndent(record, "", "  ")
	if err != nil {
		return err
	}
	encoded = append(encoded, '\n')
	return privatefs.WriteFile(ActiveKitFilePath(cleanRoot), encoded, false)
}

func validateActiveKitSnapshot(cleanRoot string, snap ActiveKitSnapshot) error {
	if snap.ManifestRaw == "" || len(snap.ManifestRaw) > MaxKitManifestBytes {
		return errors.New("active kit manifestRaw is missing or oversized")
	}
	if strings.TrimSpace(snap.Signature) == "" {
		return errors.New("active kit signature is required")
	}
	if !kitTargetKeyPattern.MatchString(snap.Target) {
		return fmt.Errorf("active kit target %q is invalid", snap.Target)
	}
	if _, err := time.Parse(time.RFC3339, snap.UpdatedAt); err != nil {
		return errors.New("active kit updatedAt must be RFC3339")
	}
	rawKitDir := strings.TrimSpace(snap.KitDir)
	if !filepath.IsAbs(rawKitDir) || hasDotDotSegment(rawKitDir) {
		return errors.New("active kitDir must be a clean absolute <toolsRoot>/<sha256> path")
	}
	cleanKitDir := filepath.Clean(rawKitDir)
	if !kitHex64Pattern.MatchString(filepath.Base(cleanKitDir)) {
		return errors.New("active kitDir must be an absolute <toolsRoot>/<sha256> path")
	}
	expectedDir := filepath.Join(cleanRoot, filepath.Base(cleanKitDir))
	if !samePathOrResolvedParent(cleanKitDir, expectedDir) {
		return errors.New("active kitDir escapes tools root")
	}
	return nil
}

// ClearActiveKitRecord removes <toolsRoot>/active.json if present.
func ClearActiveKitRecord(toolsRoot string) error {
	filePath := ActiveKitFilePath(toolsRoot)
	if filePath == "" {
		return nil
	}
	if err := os.Remove(filePath); err != nil && !errors.Is(err, os.ErrNotExist) {
		return err
	}
	return nil
}

// ReadVerifiedActiveKit reads <toolsRoot>/active.json, re-verifies the Ed25519
// manifest signature and Schema v2 compatibility gates, and checks that kitDir
// resides directly under <toolsRoot>/<sha256> with a verified tool.json, Python
// binary, and modules directory.
func ReadVerifiedActiveKit(toolsRoot string, opts VerifyKitManifestOptions) (*VerifiedActiveKit, error) {
	cleanRoot := filepath.Clean(strings.TrimSpace(toolsRoot))
	if cleanRoot == "" || cleanRoot == "." {
		return nil, os.ErrNotExist
	}
	raw, err := privatefs.ReadFile(ActiveKitFilePath(cleanRoot), MaxActiveKitFileBytes)
	if err != nil {
		return nil, err
	}
	var record ActiveKitRecord
	if err := json.Unmarshal(raw, &record); err != nil {
		return nil, fmt.Errorf("parse active.json: %w", err)
	}
	if record.Schema != ActiveKitRecordSchema {
		return nil, fmt.Errorf("unsupported active.json schema %q", record.Schema)
	}
	if _, err := time.Parse(time.RFC3339, record.UpdatedAt); err != nil {
		return nil, errors.New("active.json updatedAt is invalid")
	}
	target := strings.TrimSpace(opts.Target)
	if target == "" {
		target = CurrentKitTarget()
	}
	if record.Target != target {
		return nil, &KitManifestError{
			Code:    ErrCodeUnsupportedTarget,
			Message: fmt.Sprintf("active.json target %q does not match host target %q", record.Target, target),
		}
	}
	verifyOpts := opts
	verifyOpts.Target = target
	manifest, kit, err := VerifyAndValidateKitManifest([]byte(record.ManifestRaw), record.Signature, verifyOpts)
	if err != nil {
		return nil, err
	}
	pythonPath, moduleDir, verifiedDir, err := verifyKitDirectory(cleanRoot, record.KitDir, target, &kit)
	if err != nil {
		return nil, err
	}
	return &VerifiedActiveKit{
		Record:          record,
		Manifest:        manifest,
		Target:          target,
		Kit:             kit,
		KitDir:          verifiedDir,
		Python:          pythonPath,
		ModuleDirectory: moduleDir,
	}, nil
}

func verifyKitDirectory(cleanRoot, rawKitDir, target string, expected *KitManifestTarget) (pythonPath, moduleDir, verifiedDir string, err error) {
	kind := "bundled"
	if expected != nil {
		kind = "active"
	}
	if strings.TrimSpace(target) == "" {
		target = CurrentKitTarget()
	}
	trimmedKitDir := strings.TrimSpace(rawKitDir)
	if trimmedKitDir == "" || !filepath.IsAbs(trimmedKitDir) || hasDotDotSegment(trimmedKitDir) {
		return "", "", "", fmt.Errorf("%s kitDir must be a clean absolute path", kind)
	}
	cleanKitDir := filepath.Clean(trimmedKitDir)
	sha := filepath.Base(cleanKitDir)
	if expected != nil {
		if sha != expected.SHA256 {
			return "", "", "", errors.New("active kitDir basename does not match manifest sha256")
		}
	} else if !kitHex64Pattern.MatchString(sha) {
		return "", "", "", errors.New("bundled kitDir basename must be a 64-hex sha256")
	}
	expectedDir := filepath.Join(cleanRoot, sha)
	if !samePathOrResolvedParent(cleanKitDir, expectedDir) {
		return "", "", "", fmt.Errorf("%s kitDir does not match <toolsRoot>/<sha256>", kind)
	}
	// Verify no symlink escapes toolsRoot or redirects expectedDir.
	if err := privatefs.CheckPath(expectedDir, "directory", false); err != nil {
		return "", "", "", fmt.Errorf("verify %s kit directory: %w", kind, err)
	}
	resolvedRoot, err := filepath.EvalSymlinks(cleanRoot)
	if err != nil {
		return "", "", "", fmt.Errorf("resolve tools root: %w", err)
	}
	resolvedKit, err := filepath.EvalSymlinks(expectedDir)
	if err != nil {
		return "", "", "", fmt.Errorf("resolve %s kit directory: %w", kind, err)
	}
	if !samePathString(resolvedKit, filepath.Join(resolvedRoot, sha)) {
		return "", "", "", fmt.Errorf("resolved %s kit directory escapes tools root", kind)
	}

	toolManifestPath := filepath.Join(expectedDir, "tool.json")
	manifestBytes, err := privatefs.ReadFile(toolManifestPath, maxToolManifestBytes)
	if err != nil {
		return "", "", "", fmt.Errorf("read %s kit tool.json: %w", kind, err)
	}
	if expected != nil {
		sum := sha256.Sum256(manifestBytes)
		if hex.EncodeToString(sum[:]) != expected.ManifestSHA256 {
			return "", "", "", errors.New("active kit tool.json checksum mismatch")
		}
	}
	var doc kitToolManifest
	if err := json.Unmarshal(manifestBytes, &doc); err != nil {
		return "", "", "", fmt.Errorf("parse %s kit tool.json: %w", kind, err)
	}
	if doc.Platform+"-"+doc.Arch != target ||
		(expected != nil && doc.SourceCommit != expected.SourceCommit) ||
		!safeRelativeKitPath(doc.Python) ||
		!safeRelativeKitPath(doc.ModuleDir) ||
		len(doc.Assets) == 0 {
		return "", "", "", fmt.Errorf("%s kit tool.json metadata invalid", kind)
	}
	switch doc.SchemaVersion {
	case 1:
		if doc.PythonRuntime != nil ||
			(doc.ArchiveLayout != "" && doc.ArchiveLayout != SupportedKitArchiveLayout) ||
			(expected != nil && expected.PythonRuntime != nil) ||
			doc.Assets[doc.Python] == "" {
			return "", "", "", fmt.Errorf("%s kit tool.json metadata invalid", kind)
		}
		pythonPath, err = verifyRelativeKitEntry(expectedDir, doc.Python, false)
		if err != nil {
			return "", "", "", fmt.Errorf("%s kit python: %w", kind, err)
		}
	case 2:
		if doc.ArchiveLayout != SupportedKitArchiveLayoutV2 || doc.PythonRuntime == nil {
			return "", "", "", fmt.Errorf("%s kit tool.json v2 metadata invalid", kind)
		}
		if err := verifyToolPythonRuntimeMatch(target, doc.Python, *doc.PythonRuntime, expected); err != nil {
			return "", "", "", fmt.Errorf("%s kit %w", kind, err)
		}
		pythonPath, _, err = verifyRuntimeDirectory(cleanRoot, target, *doc.PythonRuntime)
		if err != nil {
			return "", "", "", fmt.Errorf("%s kit shared python runtime: %w", kind, err)
		}
	default:
		return "", "", "", fmt.Errorf("%s kit tool.json schemaVersion %d unsupported", kind, doc.SchemaVersion)
	}
	moduleDir, err = verifyRelativeKitEntry(expectedDir, doc.ModuleDir, true)
	if err != nil {
		return "", "", "", fmt.Errorf("%s kit modules: %w", kind, err)
	}
	return pythonPath, moduleDir, expectedDir, nil
}

func verifyToolPythonRuntimeMatch(target, docPython string, rt kitToolPythonRuntime, expected *KitManifestTarget) error {
	expectedPkg := "@simplexai/localmodels-python-" + target
	if rt.Package != expectedPkg ||
		!IsValidSemver(rt.Version) ||
		!kitHex64Pattern.MatchString(rt.SHA256) ||
		!kitHex64Pattern.MatchString(rt.ManifestSHA256) ||
		rt.Bytes <= 0 || rt.Bytes > MaxKitArchiveBytes ||
		!safeRelativeKitPath(rt.Python) ||
		rt.Python != docPython {
		return errors.New("tool.json pythonRuntime metadata invalid")
	}
	if expected != nil {
		if expected.PythonRuntime == nil {
			return errors.New("manifest missing pythonRuntime for v2 kit")
		}
		exp := expected.PythonRuntime
		if rt.Package != exp.Package ||
			rt.Version != exp.Version ||
			rt.SHA256 != exp.SHA256 ||
			rt.Bytes != exp.Bytes ||
			rt.ManifestSHA256 != exp.ManifestSHA256 ||
			rt.Python != exp.Python {
			return errors.New("tool.json pythonRuntime does not match manifest")
		}
	}
	return nil
}

func manifestRuntimeToToolRuntime(rt KitManifestPythonRuntime) kitToolPythonRuntime {
	return kitToolPythonRuntime{
		Package:        rt.Package,
		Version:        rt.Version,
		SHA256:         rt.SHA256,
		Bytes:          rt.Bytes,
		ManifestSHA256: rt.ManifestSHA256,
		Python:         rt.Python,
	}
}

func verifyRuntimeDirectory(cleanRoot, target string, rt kitToolPythonRuntime) (pythonPath, runtimeDir string, err error) {
	if !kitHex64Pattern.MatchString(rt.SHA256) || !kitHex64Pattern.MatchString(rt.ManifestSHA256) || !safeRelativeKitPath(rt.Python) {
		return "", "", errors.New("invalid pythonRuntime reference")
	}
	pythonRoot := filepath.Join(cleanRoot, kitRuntimesDirName)
	expectedDir := filepath.Join(pythonRoot, rt.SHA256)
	if err := privatefs.CheckPath(expectedDir, "directory", false); err != nil {
		return "", "", fmt.Errorf("verify runtime directory: %w", err)
	}
	resolvedRoot, err := filepath.EvalSymlinks(cleanRoot)
	if err != nil {
		return "", "", fmt.Errorf("resolve tools root: %w", err)
	}
	resolvedRuntime, err := filepath.EvalSymlinks(expectedDir)
	if err != nil {
		return "", "", fmt.Errorf("resolve runtime directory: %w", err)
	}
	if !samePathString(resolvedRuntime, filepath.Join(resolvedRoot, kitRuntimesDirName, rt.SHA256)) {
		return "", "", errors.New("resolved runtime directory escapes tools root")
	}

	runtimeManifestPath := filepath.Join(expectedDir, "runtime.json")
	manifestBytes, err := privatefs.ReadFile(runtimeManifestPath, maxToolManifestBytes)
	if err != nil {
		return "", "", fmt.Errorf("read runtime.json: %w", err)
	}
	sum := sha256.Sum256(manifestBytes)
	if hex.EncodeToString(sum[:]) != rt.ManifestSHA256 {
		return "", "", errors.New("runtime.json checksum mismatch")
	}
	var doc kitRuntimeManifest
	if err := json.Unmarshal(manifestBytes, &doc); err != nil {
		return "", "", fmt.Errorf("parse runtime.json: %w", err)
	}
	if doc.SchemaVersion != 1 ||
		doc.Kind != "python-runtime" ||
		doc.Platform+"-"+doc.Arch != target ||
		doc.Python != rt.Python ||
		len(doc.Assets) == 0 ||
		doc.Assets[doc.Python] == "" {
		return "", "", errors.New("runtime.json metadata invalid")
	}
	pythonPath, err = verifyRelativeKitEntry(expectedDir, doc.Python, false)
	if err != nil {
		return "", "", fmt.Errorf("runtime python executable: %w", err)
	}
	return pythonPath, expectedDir, nil
}

func safeRelativeKitPath(raw string) bool {
	if raw == "" || strings.HasPrefix(raw, "/") || strings.Contains(raw, "\\") || strings.Contains(raw, ":") {
		return false
	}
	for segment := range strings.SplitSeq(raw, "/") {
		if segment == "" || segment == "." || segment == ".." {
			return false
		}
		for i := range len(segment) {
			if segment[i] < 32 {
				return false
			}
		}
		if strings.HasSuffix(segment, ".") || strings.HasSuffix(segment, " ") {
			return false
		}
	}
	return true
}

func verifyRelativeKitEntry(kitDir, rel string, expectDir bool) (string, error) {
	if !safeRelativeKitPath(rel) {
		return "", errors.New("unsafe relative path")
	}
	segments := strings.Split(rel, "/")
	current := kitDir
	for i, seg := range segments {
		current = filepath.Join(current, seg)
		info, err := os.Lstat(current)
		if err != nil {
			return "", err
		}
		if info.Mode()&os.ModeSymlink != 0 {
			return "", errors.New("symlinked kit entry is forbidden")
		}
		isLast := i == len(segments)-1
		if !isLast || expectDir {
			if !info.IsDir() {
				return "", errors.New("expected directory")
			}
		} else if !info.Mode().IsRegular() {
			return "", errors.New("expected regular file")
		}
	}
	return current, nil
}

// WriteBundledKitRecord atomically persists a verified bundled baseline kit at
// <toolsRoot>/bundled.json with 0600 owner-only permissions.
func WriteBundledKitRecord(toolsRoot string, tool *Tool) error {
	trimmedRoot := strings.TrimSpace(toolsRoot)
	if trimmedRoot == "" {
		return errors.New("tools root is required")
	}
	if tool == nil {
		return errors.New("bundled tool is required")
	}
	cleanRoot := filepath.Clean(trimmedRoot)
	toolRoot, kitDir, ok := KitDirFromTool(tool)
	if !ok || !samePathOrResolvedParent(toolRoot, cleanRoot) {
		return errors.New("bundled tool must reside inside <toolsRoot>/<sha256>")
	}
	pythonPath, moduleDir, verifiedDir, err := verifyKitDirectory(cleanRoot, kitDir, "", nil)
	if err != nil {
		return err
	}
	if !samePathOrResolvedParent(pythonPath, tool.Python) || !samePathOrResolvedParent(moduleDir, tool.ModuleDirectory) {
		return errors.New("bundled tool paths do not match kit tool.json")
	}
	record := BundledKitRecord{
		Schema:          BundledKitRecordSchema,
		KitDir:          verifiedDir,
		Python:          pythonPath,
		ModuleDirectory: moduleDir,
		Version:         tool.VersionFromDisk(),
		UpdatedAt:       time.Now().UTC().Format(time.RFC3339),
	}
	encoded, err := json.MarshalIndent(record, "", "  ")
	if err != nil {
		return err
	}
	encoded = append(encoded, '\n')
	return privatefs.WriteFile(BundledKitFilePath(cleanRoot), encoded, false)
}

// ReadVerifiedBundledKit loads and verifies <toolsRoot>/bundled.json against
// the kit directory's tool.json on disk, copying StateDirectory and
// BaseDirectory from template when provided.
func ReadVerifiedBundledKit(toolsRoot string, template *Tool) (*Tool, string, error) {
	trimmedRoot := strings.TrimSpace(toolsRoot)
	if trimmedRoot == "" {
		return nil, "", os.ErrNotExist
	}
	cleanRoot := filepath.Clean(trimmedRoot)
	raw, err := privatefs.ReadFile(BundledKitFilePath(cleanRoot), MaxBundledKitFileBytes)
	if err != nil {
		return nil, "", err
	}
	var record BundledKitRecord
	if err := json.Unmarshal(raw, &record); err != nil {
		return nil, "", fmt.Errorf("parse bundled.json: %w", err)
	}
	if record.Schema != BundledKitRecordSchema {
		return nil, "", fmt.Errorf("unsupported bundled.json schema %q", record.Schema)
	}
	pythonPath, moduleDir, verifiedDir, err := verifyKitDirectory(cleanRoot, record.KitDir, "", nil)
	if err != nil {
		return nil, "", err
	}
	if strings.TrimSpace(record.Python) != "" && !samePathOrResolvedParent(record.Python, pythonPath) {
		return nil, "", errors.New("bundled.json python path does not match tool.json")
	}
	if strings.TrimSpace(record.ModuleDirectory) != "" && !samePathOrResolvedParent(record.ModuleDirectory, moduleDir) {
		return nil, "", errors.New("bundled.json moduleDirectory does not match tool.json")
	}
	tool := &Tool{
		Python:          pythonPath,
		ModuleDirectory: moduleDir,
	}
	if template != nil {
		tool.StateDirectory = template.StateDirectory
		tool.BaseDirectory = template.BaseDirectory
	}
	return tool, verifiedDir, nil
}

func readUnverifiedActiveKitDir(cleanRoot string) (kitDir string, fileExists bool) {
	activePath := ActiveKitFilePath(cleanRoot)
	if activePath == "" {
		return "", false
	}
	if _, err := os.Lstat(activePath); errors.Is(err, os.ErrNotExist) {
		return "", false
	}
	raw, err := readBounded(activePath, MaxActiveKitFileBytes)
	if err != nil || len(raw) == 0 {
		return "", true
	}
	var partial struct {
		KitDir string `json:"kitDir"`
	}
	if json.Unmarshal(raw, &partial) != nil {
		return "", true
	}
	return strings.TrimSpace(partial.KitDir), true
}

func resolveBundledBaseline(cleanRoot string, configured *Tool) *Tool {
	if cleanRoot == "" || cleanRoot == "." {
		return cloneTool(configured)
	}
	recorded, recordedDir, err := ReadVerifiedBundledKit(cleanRoot, configured)
	if err != nil || recorded == nil {
		return cloneTool(configured)
	}
	if configured == nil {
		return recorded
	}
	rawActiveKitDir, activeExists := readUnverifiedActiveKitDir(cleanRoot)
	if !activeExists {
		return cloneTool(configured)
	}
	_, cfgDir, okCfg := KitDirFromTool(configured)
	if !okCfg {
		return cloneTool(configured)
	}
	if samePathOrResolvedParent(cfgDir, recordedDir) {
		return cloneTool(configured)
	}
	if rawActiveKitDir != "" {
		if samePathOrResolvedParent(cfgDir, rawActiveKitDir) {
			return recorded
		}
		// configured points at a distinct non-active kit (e.g., a newer bundled
		// baseline installed by a Desktop Shell upgrade).
		return cloneTool(configured)
	}
	// active.json exists on disk but could not be parsed while configured
	// diverges from the verified bundled baseline: fail closed to bundled.json.
	return recorded
}

func shouldRetireActiveOnCompatError(err error, opts VerifyKitManifestOptions) bool {
	var manifestErr *KitManifestError
	if !errors.As(err, &manifestErr) {
		return false
	}
	switch manifestErr.Code {
	case ErrCodeIncompatibleLingerVersion:
		return IsValidSemver(opts.LingerVersion)
	case ErrCodeIncompatibleDaemonVersion:
		return IsValidSemver(opts.DaemonVersion)
	default:
		return IsCompatibilityError(err)
	}
}

// ResolveEffectiveKit decides between a verified <toolsRoot>/active.json kit
// and the bundled/configured baseline kit. It activates active.json iff it
// verifies cleanly, passes compatibility gates, and is strictly newer than the
// bundled baseline (or matches an already-reconciled computer.json kitDir when
// no separate BundledVersion was provided).
func ResolveEffectiveKit(toolsRoot string, bundled *Tool, opts ResolveEffectiveKitOptions) EffectiveKitResolution {
	cleanRoot := filepath.Clean(strings.TrimSpace(toolsRoot))
	explicitBundledVersion := strings.TrimSpace(opts.BundledVersion)
	effectiveBundled := cloneTool(bundled)
	if cleanRoot != "" && cleanRoot != "." && explicitBundledVersion == "" {
		effectiveBundled = resolveBundledBaseline(cleanRoot, bundled)
	}
	active, err := ReadVerifiedActiveKit(toolsRoot, opts.VerifyKitManifestOptions)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return EffectiveKitResolution{
				Tool:        cloneTool(effectiveBundled),
				BundledTool: cloneTool(effectiveBundled),
				Origin:      KitOriginBundled,
				Reason:      "no_active_record",
			}
		}
		if IsCompatibilityError(err) {
			retired := false
			if opts.RetireStale && shouldRetireActiveOnCompatError(err, opts.VerifyKitManifestOptions) && ClearActiveKitRecord(toolsRoot) == nil {
				retired = true
			}
			return EffectiveKitResolution{
				Tool:         cloneTool(effectiveBundled),
				BundledTool:  cloneTool(effectiveBundled),
				Origin:       KitOriginBundled,
				RetiredStale: retired,
				Reason:       "active_incompatible",
				Err:          err,
			}
		}
		return EffectiveKitResolution{
			Tool:        cloneTool(effectiveBundled),
			BundledTool: cloneTool(effectiveBundled),
			Origin:      KitOriginBundled,
			Reason:      "active_unverified",
			Err:         err,
		}
	}

	bundledVersion := explicitBundledVersion
	if bundledVersion == "" && effectiveBundled != nil {
		if _, configuredKitDir, ok := KitDirFromTool(effectiveBundled); ok && samePathOrResolvedParent(configuredKitDir, active.KitDir) {
			activeTool := buildActiveTool(active, effectiveBundled)
			return EffectiveKitResolution{
				Tool:        activeTool,
				BundledTool: cloneTool(effectiveBundled),
				Origin:      KitOriginActive,
				Active:      active,
				Reason:      "active_matches_configured",
			}
		}
		bundledVersion = effectiveBundled.VersionFromDisk()
	}

	if bundledVersion != "" {
		if !IsChannelAllowedForBaseline(active.Manifest.Channel, active.Manifest.Version, bundledVersion) {
			retired := false
			if opts.RetireStale && ClearActiveKitRecord(toolsRoot) == nil {
				retired = true
			}
			return EffectiveKitResolution{
				Tool:         cloneTool(effectiveBundled),
				BundledTool:  cloneTool(effectiveBundled),
				Origin:       KitOriginBundled,
				RetiredStale: retired,
				Reason:       "active_channel_disallowed",
			}
		}
		cmp, cmpErr := CompareKitVersion(active.Manifest.Version, bundledVersion)
		if cmpErr != nil || cmp <= 0 {
			retired := false
			if opts.RetireStale && ClearActiveKitRecord(toolsRoot) == nil {
				retired = true
			}
			return EffectiveKitResolution{
				Tool:         cloneTool(effectiveBundled),
				BundledTool:  cloneTool(effectiveBundled),
				Origin:       KitOriginBundled,
				RetiredStale: retired,
				Reason:       "bundled_overtook_active",
			}
		}
	}

	activeTool := buildActiveTool(active, effectiveBundled)
	return EffectiveKitResolution{
		Tool:        activeTool,
		BundledTool: cloneTool(effectiveBundled),
		Origin:      KitOriginActive,
		Active:      active,
		Reason:      "active_newer",
	}
}

func buildActiveTool(active *VerifiedActiveKit, template *Tool) *Tool {
	tool := &Tool{
		Python:          active.Python,
		ModuleDirectory: active.ModuleDirectory,
	}
	if template != nil {
		tool.StateDirectory = template.StateDirectory
		tool.BaseDirectory = template.BaseDirectory
	}
	return tool
}

// RejectedKitKey formats the canonical <version>:<sha256> key stored in rejected.json.
func RejectedKitKey(version, sha256Hex string) string {
	return strings.TrimSpace(version) + ":" + strings.ToLower(strings.TrimSpace(sha256Hex))
}

// ReadRejectedKits loads <toolsRoot>/rejected.json, returning an empty record
// when the file does not exist.
func ReadRejectedKits(toolsRoot string) (RejectedKitsRecord, error) {
	empty := RejectedKitsRecord{Schema: RejectedKitsRecordSchema}
	filePath := RejectedKitsFilePath(toolsRoot)
	if filePath == "" {
		return empty, nil
	}
	raw, err := privatefs.ReadFile(filePath, MaxRejectedKitsFileBytes)
	if errors.Is(err, os.ErrNotExist) {
		return empty, nil
	}
	if err != nil {
		return empty, err
	}
	var doc RejectedKitsRecord
	if err := json.Unmarshal(raw, &doc); err != nil {
		return empty, fmt.Errorf("parse rejected.json: %w", err)
	}
	if doc.Schema != RejectedKitsRecordSchema {
		return empty, fmt.Errorf("unsupported rejected.json schema %q", doc.Schema)
	}
	valid := make([]RejectedKitEntry, 0, len(doc.Entries))
	for _, entry := range doc.Entries {
		if entry.Version == "" || !kitHex64Pattern.MatchString(entry.SHA256) {
			continue
		}
		if entry.Key == "" {
			entry.Key = RejectedKitKey(entry.Version, entry.SHA256)
		}
		valid = append(valid, entry)
	}
	doc.Entries = valid
	return doc, nil
}

// IsKitRejected reports whether <version>:<sha256> is recorded in rejected.json.
func IsKitRejected(toolsRoot, version, sha256Hex string) bool {
	doc, err := ReadRejectedKits(toolsRoot)
	if err != nil {
		return false
	}
	want := RejectedKitKey(version, sha256Hex)
	for _, entry := range doc.Entries {
		if entry.Key == want || (entry.Version == version && strings.EqualFold(entry.SHA256, sha256Hex)) {
			return true
		}
	}
	return false
}

// RecordRejectedKit atomically appends or updates a <version>:<sha256> entry in
// <toolsRoot>/rejected.json with 0600 permissions.
func RecordRejectedKit(toolsRoot string, entry RejectedKitEntry) error {
	cleanRoot := filepath.Clean(strings.TrimSpace(toolsRoot))
	if cleanRoot == "" || cleanRoot == "." {
		return errors.New("tools root is required")
	}
	entry.Version = strings.TrimSpace(entry.Version)
	entry.SHA256 = strings.ToLower(strings.TrimSpace(entry.SHA256))
	if entry.Version == "" || !kitHex64Pattern.MatchString(entry.SHA256) {
		return errors.New("rejected kit requires valid version and 64-hex sha256")
	}
	entry.Key = RejectedKitKey(entry.Version, entry.SHA256)
	if entry.RejectedAt == "" {
		entry.RejectedAt = time.Now().UTC().Format(time.RFC3339)
	}
	doc, err := ReadRejectedKits(cleanRoot)
	if err != nil {
		// Start fresh if an earlier rejected.json was corrupted; do not block rollback recording.
		doc = RejectedKitsRecord{Schema: RejectedKitsRecordSchema}
	}
	filtered := make([]RejectedKitEntry, 0, len(doc.Entries)+1)
	for _, existing := range doc.Entries {
		if existing.Key == entry.Key {
			continue
		}
		filtered = append(filtered, existing)
	}
	filtered = append(filtered, entry)
	if len(filtered) > MaxRejectedKitEntries {
		filtered = filtered[len(filtered)-MaxRejectedKitEntries:]
	}
	doc.Schema = RejectedKitsRecordSchema
	doc.Entries = filtered
	encoded, err := json.MarshalIndent(doc, "", "  ")
	if err != nil {
		return err
	}
	encoded = append(encoded, '\n')
	return privatefs.WriteFile(RejectedKitsFilePath(cleanRoot), encoded, false)
}

// ClearRejectedKit removes one <version>:<sha256> entry from rejected.json.
func ClearRejectedKit(toolsRoot, version, sha256Hex string) error {
	cleanRoot := filepath.Clean(strings.TrimSpace(toolsRoot))
	if cleanRoot == "" || cleanRoot == "." {
		return nil
	}
	doc, err := ReadRejectedKits(cleanRoot)
	if err != nil {
		return err
	}
	want := RejectedKitKey(version, sha256Hex)
	filtered := make([]RejectedKitEntry, 0, len(doc.Entries))
	removed := false
	for _, entry := range doc.Entries {
		if entry.Key == want {
			removed = true
			continue
		}
		filtered = append(filtered, entry)
	}
	if !removed {
		return nil
	}
	doc.Entries = filtered
	encoded, err := json.MarshalIndent(doc, "", "  ")
	if err != nil {
		return err
	}
	encoded = append(encoded, '\n')
	return privatefs.WriteFile(RejectedKitsFilePath(cleanRoot), encoded, false)
}

// PruneUnusedKitDirs removes unreferenced content-addressed kit directories
// under toolsRoot while strictly preserving the active kit, previous rollback
// kit, bundled baseline / caller-kept kits, any kit referenced in live model or
// sidecar launchers, and at least MinRetained newest kit directories.
func PruneUnusedKitDirs(toolsRoot string, opts PruneKitDirsOptions) (PruneKitDirsResult, error) {
	cleanRoot := filepath.Clean(strings.TrimSpace(toolsRoot))
	if cleanRoot == "" || cleanRoot == "." {
		return PruneKitDirsResult{}, nil
	}
	entries, err := os.ReadDir(cleanRoot)
	if errors.Is(err, os.ErrNotExist) {
		return PruneKitDirsResult{}, nil
	}
	if err != nil {
		return PruneKitDirsResult{}, err
	}

	type kitEntry struct {
		sha     string
		dir     string
		modTime time.Time
	}
	var candidates []kitEntry
	knownSHAs := make(map[string]struct{})
	for _, entry := range entries {
		name := entry.Name()
		if !kitHex64Pattern.MatchString(name) {
			continue
		}
		fullPath := filepath.Join(cleanRoot, name)
		info, statErr := os.Lstat(fullPath)
		if statErr != nil || !info.IsDir() || info.Mode()&os.ModeSymlink != 0 {
			continue
		}
		candidates = append(candidates, kitEntry{sha: name, dir: fullPath, modTime: info.ModTime()})
		knownSHAs[name] = struct{}{}
	}
	if len(candidates) == 0 {
		return PruneKitDirsResult{}, nil
	}

	protected := make(map[string]struct{})
	protectDir := func(p string) {
		for _, sha := range extractSHA256FromPath(p) {
			protected[sha] = struct{}{}
		}
	}
	for _, dir := range opts.KeepDirs {
		protectDir(dir)
	}
	for _, sha := range opts.KeepSHA256s {
		normalized := strings.ToLower(strings.TrimSpace(sha))
		if kitHex64Pattern.MatchString(normalized) {
			protected[normalized] = struct{}{}
		}
	}
	// Always protect active and previous rollback kits recorded in active.json,
	// and the persisted bundled baseline in bundled.json, even if the caller did
	// not pass them explicitly.
	collectActiveRecordRefs(cleanRoot, protectDir)
	collectBundledRecordRefs(cleanRoot, protectDir)
	// Always protect any kit referenced by live model deployments, launchers,
	// pyvenv.cfg files, or Speech/TTS sidecar runtime descriptors.
	collectLiveLauncherRefs(cleanRoot, opts, knownSHAs, protected)

	// Sort newest-first (deterministic tie-break by sha256) so MinRetained keeps
	// the newest kits on disk.
	sort.Slice(candidates, func(i, j int) bool {
		if !candidates[i].modTime.Equal(candidates[j].modTime) {
			return candidates[i].modTime.After(candidates[j].modTime)
		}
		return candidates[i].sha > candidates[j].sha
	})

	minRetained := opts.MinRetained
	if minRetained <= 0 {
		minRetained = DefaultMinRetainedKitDirs
	}
	// Count already-protected kits among existing candidates first, then retain
	// newest unprotected kits until total kept >= minRetained.
	keptCount := 0
	for _, cand := range candidates {
		if _, ok := protected[cand.sha]; ok {
			keptCount++
		}
	}
	for _, cand := range candidates {
		if keptCount >= minRetained {
			break
		}
		if _, ok := protected[cand.sha]; ok {
			continue
		}
		protected[cand.sha] = struct{}{}
		keptCount++
	}

	var result PruneKitDirsResult
	for _, cand := range candidates {
		if _, keep := protected[cand.sha]; keep {
			result.Kept = append(result.Kept, cand.dir)
			continue
		}
		if err := removeSealedKitDir(cand.dir); err != nil {
			// Keep directories that cannot be removed cleanly (e.g. Windows in-use lock).
			result.Kept = append(result.Kept, cand.dir)
			continue
		}
		_ = os.Remove(cand.dir + ".verified.json")
		result.Removed = append(result.Removed, cand.dir)
	}
	pruneUnusedRuntimeDirs(cleanRoot, opts, result.Kept, &result)
	slices.Sort(result.Kept)
	slices.Sort(result.Removed)
	return result, nil
}

func pruneUnusedRuntimeDirs(cleanRoot string, opts PruneKitDirsOptions, keptKitDirs []string, result *PruneKitDirsResult) {
	pythonRoot := filepath.Join(cleanRoot, kitRuntimesDirName)
	entries, err := os.ReadDir(pythonRoot)
	if err != nil {
		return
	}
	type runtimeEntry struct {
		sha string
		dir string
	}
	var candidates []runtimeEntry
	knownSHAs := make(map[string]struct{})
	for _, entry := range entries {
		name := entry.Name()
		if !kitHex64Pattern.MatchString(name) {
			continue
		}
		fullPath := filepath.Join(pythonRoot, name)
		info, statErr := os.Lstat(fullPath)
		if statErr != nil || !info.IsDir() || info.Mode()&os.ModeSymlink != 0 {
			continue
		}
		candidates = append(candidates, runtimeEntry{sha: name, dir: fullPath})
		knownSHAs[name] = struct{}{}
	}
	if len(candidates) == 0 {
		return
	}

	protected := make(map[string]struct{})
	protectPath := func(p string) {
		for _, sha := range extractSHA256FromPath(p) {
			protected[sha] = struct{}{}
		}
	}
	for _, dir := range opts.KeepDirs {
		protectPath(dir)
	}
	for _, sha := range opts.KeepSHA256s {
		normalized := strings.ToLower(strings.TrimSpace(sha))
		if kitHex64Pattern.MatchString(normalized) {
			protected[normalized] = struct{}{}
		}
	}
	// Protect every runtime referenced by any kept v2 kit's tool.json on disk.
	for _, kitDir := range keptKitDirs {
		raw, readErr := readBounded(filepath.Join(kitDir, "tool.json"), maxToolManifestBytes)
		if readErr != nil {
			continue
		}
		var doc struct {
			PythonRuntime *struct {
				SHA256 string `json:"sha256"`
			} `json:"pythonRuntime"`
		}
		if json.Unmarshal(raw, &doc) == nil && doc.PythonRuntime != nil && kitHex64Pattern.MatchString(doc.PythonRuntime.SHA256) {
			protected[doc.PythonRuntime.SHA256] = struct{}{}
		}
	}
	collectActiveRecordRefs(cleanRoot, protectPath)
	collectBundledRecordRefs(cleanRoot, protectPath)
	collectLiveLauncherRefs(cleanRoot, opts, knownSHAs, protected)

	for _, cand := range candidates {
		if _, keep := protected[cand.sha]; keep {
			result.Kept = append(result.Kept, cand.dir)
			continue
		}
		if err := removeSealedKitDir(cand.dir); err != nil {
			result.Kept = append(result.Kept, cand.dir)
			continue
		}
		_ = os.Remove(cand.dir + ".verified.json")
		result.Removed = append(result.Removed, cand.dir)
	}
}

func collectActiveRecordRefs(cleanRoot string, protectDir func(string)) {
	raw, err := privatefs.ReadFile(ActiveKitFilePath(cleanRoot), MaxActiveKitFileBytes)
	if err != nil {
		// Fall back to bounded non-private read only to avoid accidentally
		// pruning an active kit whose permissions are temporarily relaxed.
		raw, err = readBounded(ActiveKitFilePath(cleanRoot), MaxActiveKitFileBytes)
		if err != nil {
			return
		}
	}
	var record ActiveKitRecord
	if json.Unmarshal(raw, &record) != nil {
		return
	}
	protectDir(record.KitDir)
	protectManifestKitRefs(record.ManifestRaw, protectDir)
	if record.Previous != nil {
		protectDir(record.Previous.KitDir)
		protectManifestKitRefs(record.Previous.ManifestRaw, protectDir)
	}
}

func collectBundledRecordRefs(cleanRoot string, protectDir func(string)) {
	raw, err := privatefs.ReadFile(BundledKitFilePath(cleanRoot), MaxBundledKitFileBytes)
	if err != nil {
		raw, err = readBounded(BundledKitFilePath(cleanRoot), MaxBundledKitFileBytes)
		if err != nil {
			return
		}
	}
	var record BundledKitRecord
	if json.Unmarshal(raw, &record) != nil {
		return
	}
	protectDir(record.KitDir)
	protectDir(record.Python)
}

func protectManifestKitRefs(manifestRaw string, protectDir func(string)) {
	if manifestRaw == "" {
		return
	}
	var partial struct {
		Kits map[string]struct {
			SHA256        string `json:"sha256"`
			PythonRuntime *struct {
				SHA256 string `json:"sha256"`
			} `json:"pythonRuntime"`
		} `json:"kits"`
	}
	if json.Unmarshal([]byte(manifestRaw), &partial) != nil {
		return
	}
	for _, kit := range partial.Kits {
		if kitHex64Pattern.MatchString(kit.SHA256) {
			protectDir(kit.SHA256)
		}
		if kit.PythonRuntime != nil && kitHex64Pattern.MatchString(kit.PythonRuntime.SHA256) {
			protectDir(kit.PythonRuntime.SHA256)
		}
	}
}

func collectLiveLauncherRefs(cleanRoot string, opts PruneKitDirsOptions, knownSHAs, protected map[string]struct{}) {
	filesToScan := make([]string, 0, 16)
	addFile := func(p string) {
		if p != "" {
			filesToScan = append(filesToScan, p)
		}
	}
	for _, extra := range opts.AdditionalReferencedPaths {
		addFile(extra)
	}
	stateDir := strings.TrimSpace(opts.StateDirectory)
	if stateDir != "" {
		cleanState := filepath.Clean(stateDir)
		addFile(filepath.Join(cleanState, "runtime-index.json"))
		addFile(filepath.Join(cleanState, "speech", "runtime.json"))
		addFile(filepath.Join(cleanState, "tts", "runtime.json"))

		modelsDir := filepath.Join(cleanState, "library", "models")
		if modelEntries, err := os.ReadDir(modelsDir); err == nil {
			for _, entry := range modelEntries {
				if entry.IsDir() || !strings.HasSuffix(entry.Name(), ".json") {
					continue
				}
				modelFile := filepath.Join(modelsDir, entry.Name())
				addFile(modelFile)
				for _, deployDir := range extractDeployDirs(modelFile) {
					addFile(filepath.Join(deployDir, "run.sh"))
					addFile(filepath.Join(deployDir, "run.cmd"))
					addFile(filepath.Join(deployDir, "pyvenv.cfg"))
					addFile(filepath.Join(deployDir, "venv", "pyvenv.cfg"))
				}
			}
		}
	}
	baseDir := strings.TrimSpace(opts.BaseDirectory)
	if baseDir == "" && stateDir != "" {
		baseDir = filepath.Join(filepath.Dir(filepath.Clean(stateDir)), "models")
	}
	if baseDir != "" {
		scanFrontendVenvs(filepath.Join(filepath.Clean(baseDir), "frontends"), addFile)
	}
	toolsDataDir := strings.TrimSpace(opts.ToolsDataDir)
	if toolsDataDir == "" && stateDir != "" {
		toolsDataDir, _ = resolveToolsDirectory(stateDir)
	}
	if toolsDataDir != "" {
		cleanToolsData := filepath.Clean(toolsDataDir)
		addFile(filepath.Join(cleanToolsData, "owned.json"))
		scanFrontendVenvs(cleanToolsData, addFile)
		scanFrontendVenvs(filepath.Join(cleanToolsData, "frontends"), addFile)
	}

	_ = cleanRoot
	for _, filePath := range filesToScan {
		content, err := readBounded(filePath, maxLauncherScanBytes)
		if err != nil || len(content) == 0 {
			continue
		}
		text := strings.ToLower(string(content))
		for sha := range knownSHAs {
			if strings.Contains(text, sha) {
				protected[sha] = struct{}{}
			}
		}
	}
}

func scanFrontendVenvs(root string, addFile func(string)) {
	entries, err := os.ReadDir(root)
	if err != nil {
		return
	}
	for _, entry := range entries {
		if !entry.IsDir() {
			continue
		}
		child := filepath.Join(root, entry.Name())
		addFile(filepath.Join(child, "pyvenv.cfg"))
		addFile(filepath.Join(child, "venv", "pyvenv.cfg"))
	}
}

func extractDeployDirs(modelJSONPath string) []string {
	raw, err := readBounded(modelJSONPath, maxLauncherScanBytes)
	if err != nil {
		return nil
	}
	var doc struct {
		DeployDir string `json:"deploy_dir"`
	}
	if json.Unmarshal(raw, &doc) != nil {
		return nil
	}
	trimmed := strings.TrimSpace(doc.DeployDir)
	if trimmed == "" || !filepath.IsAbs(trimmed) {
		return nil
	}
	return []string{filepath.Clean(trimmed)}
}

func extractSHA256FromPath(p string) []string {
	trimmed := strings.TrimSpace(p)
	if trimmed == "" {
		return nil
	}
	lower := strings.ToLower(trimmed)
	if kitHex64Pattern.MatchString(lower) {
		return []string{lower}
	}
	var found []string
	for part := range strings.SplitSeq(filepath.ToSlash(filepath.Clean(trimmed)), "/") {
		seg := strings.ToLower(part)
		if kitHex64Pattern.MatchString(seg) {
			found = append(found, seg)
		}
	}
	return found
}

func removeSealedKitDir(dir string) error {
	if runtime.GOOS != "windows" {
		_ = os.Chmod(dir, 0o700) //nolint:gosec // G302: owner execute bit is required to traverse and remove sealed directories
		_ = filepath.WalkDir(dir, func(path string, d fs.DirEntry, err error) error {
			if err != nil {
				return nil //nolint:nilerr // best-effort chmod before RemoveAll; continue walking sibling entries
			}
			if d.Type()&os.ModeSymlink != 0 {
				return nil
			}
			if d.IsDir() {
				_ = os.Chmod(path, 0o700) //nolint:gosec // G302: owner execute bit is required to traverse and remove sealed directories
			} else {
				_ = os.Chmod(path, 0o600)
			}
			return nil
		})
	} else {
		_ = filepath.WalkDir(dir, func(path string, d fs.DirEntry, err error) error {
			if err != nil {
				return nil //nolint:nilerr // best-effort chmod before RemoveAll; continue walking sibling entries
			}
			if d.Type()&os.ModeSymlink != 0 {
				return nil
			}
			_ = os.Chmod(path, 0o600)
			return nil
		})
	}
	return os.RemoveAll(dir)
}

func hasDotDotSegment(raw string) bool {
	normalized := strings.ReplaceAll(raw, `\`, "/")
	for seg := range strings.SplitSeq(normalized, "/") {
		if seg == ".." {
			return true
		}
	}
	return false
}

func samePathOrResolvedParent(left, right string) bool {
	if samePathString(left, right) {
		return true
	}
	if filepath.Base(left) != filepath.Base(right) {
		return false
	}
	leftParent, errL := filepath.EvalSymlinks(filepath.Dir(left))
	rightParent, errR := filepath.EvalSymlinks(filepath.Dir(right))
	if errL != nil || errR != nil {
		return false
	}
	return samePathString(leftParent, rightParent)
}

func samePathString(left, right string) bool {
	cleanLeft := filepath.Clean(strings.TrimSpace(left))
	cleanRight := filepath.Clean(strings.TrimSpace(right))
	if runtime.GOOS == "windows" {
		return strings.EqualFold(cleanLeft, cleanRight)
	}
	return cleanLeft == cleanRight
}

func isPathWithin(root, target string) bool {
	rel, err := filepath.Rel(filepath.Clean(root), filepath.Clean(target))
	if err != nil {
		return false
	}
	return rel != "." && rel != ".." && !strings.HasPrefix(rel, ".."+string(filepath.Separator))
}
