// Package localmodels runs the installer's stateless localmodels tool for the
// Daemon and manages pure-Go model-source switching (subscription, BYOK,
// local) on top of isolated Pi profiles.
package localmodels

import (
	"bytes"
	"context"
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/platform/privatefs"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/process"
	wire "github.com/simplexai-labs/linger/contracts-go/runnergateway"
)

const (
	installerRegionSchema = "linger.installer-region/v1"
	legacyRegionSchema    = "simplex.region/v1"
	probeRegionTTL        = 6 * time.Hour
	fallbackRegionTTL     = time.Hour
	maxRegionFileBytes    = 64 << 10
)

type regionRecord struct {
	Schema     string `json:"schema"`
	Region     string `json:"region"`
	ResolvedAt string `json:"resolved_at"`
	Method     string `json:"method"`
}

func samePathComponent(a, b string) bool {
	if runtime.GOOS == "windows" {
		return strings.EqualFold(a, b)
	}
	return a == b
}

// LingerHomeFromStateDir returns the Linger home derived from an absolute
// <home>/runtime/localmodels/state directory, or "" for relative or
// non-standard paths.
func LingerHomeFromStateDir(stateDir string) string {
	trimmed := strings.TrimSpace(stateDir)
	if trimmed == "" || !filepath.IsAbs(trimmed) {
		return ""
	}
	clean := filepath.Clean(trimmed)
	if !samePathComponent(filepath.Base(clean), "state") {
		return ""
	}
	localmodelsDir := filepath.Dir(clean)
	if !samePathComponent(filepath.Base(localmodelsDir), "localmodels") {
		return ""
	}
	runtimeDir := filepath.Dir(localmodelsDir)
	if !samePathComponent(filepath.Base(runtimeDir), "runtime") {
		return ""
	}
	home := filepath.Dir(runtimeDir)
	if home == "" || home == runtimeDir {
		return ""
	}
	return home
}

// InstallerRegionFile returns the Linger installer's private
// <home>/installer/region.json cache derived from stateDir, or "" when
// stateDir is not an absolute <home>/runtime/localmodels/state directory.
func InstallerRegionFile(stateDir string) string {
	home := LingerHomeFromStateDir(stateDir)
	if home == "" {
		return ""
	}
	return filepath.Join(home, "installer", "region.json")
}

// LegacyRuntimeRegionFile returns the legacy shared <home>/runtime/region.json
// file derived from stateDir, or "" when stateDir is not an absolute
// <home>/runtime/localmodels/state directory.
func LegacyRuntimeRegionFile(stateDir string) string {
	home := LingerHomeFromStateDir(stateDir)
	if home == "" {
		return ""
	}
	return filepath.Join(home, "runtime", "region.json")
}

// HarnessRoot returns the shared runtime/harness directory sibling to a
// localmodels StateDirectory, or an empty string when stateDir is unset.
func HarnessRoot(stateDir string) string {
	if stateDir == "" {
		return ""
	}
	return filepath.Clean(filepath.Join(stateDir, "..", "..", "harness"))
}

// ToolsDirectory returns the localmodels tools directory sibling to a
// localmodels StateDirectory, or an empty string when stateDir is unset.
func ToolsDirectory(stateDir string) string {
	if stateDir == "" {
		return ""
	}
	return filepath.Clean(filepath.Join(stateDir, "..", "tools"))
}

// LegacyToolsMarkerFile returns the file in which the installer records the
// shared tools directory a home kept from before per-home isolation, sibling
// to a localmodels StateDirectory, or an empty string when stateDir is unset.
func LegacyToolsMarkerFile(stateDir string) string {
	if stateDir == "" {
		return ""
	}
	return filepath.Clean(filepath.Join(stateDir, "..", "tools-dir"))
}

func resolveToolsDirectory(stateDir string) (string, bool) {
	if marker := LegacyToolsMarkerFile(stateDir); marker != "" {
		if raw, err := privatefs.ReadFile(marker, 4096); err == nil {
			if recorded := strings.TrimSpace(string(raw)); recorded != "" && filepath.IsAbs(recorded) {
				return filepath.Clean(recorded), true
			}
		}
	}
	return ToolsDirectory(stateDir), false
}

// Tool is where the installer put the localmodels tool and its state, as
// the Computer config records it.
type Tool struct {
	Python          string
	ModuleDirectory string
	StateDirectory  string
	BaseDirectory   string
}

// Action is one owner-chosen library action. Model is empty only for
// refresh and custom_download; UnloadFirst and Force are only for load;
// DeferUntilIdle, ForceTerminate, and StageOnly are only for upgrade_engine;
// ContextTokens is for load or smoke_test; CustomDownload is only for
// custom_download.
type Action struct {
	Name           string
	Model          string
	UnloadFirst    []string
	Force          bool
	DeferUntilIdle bool
	ForceTerminate bool
	StageOnly      bool
	ContextTokens  uint64
	CustomDownload *wire.LocalModelCustomDownloadInput
}

// Action names, as the Runner Gateway sends them.
const (
	ActionDownload       = "download"
	ActionCancel         = "cancel"
	ActionLoad           = "load"
	ActionUnload         = "unload"
	ActionRemove         = "remove"
	ActionRefresh        = "refresh"
	ActionUpgradeEngine  = "upgrade_engine"
	ActionSmokeTest      = "smoke_test"
	ActionCustomDownload = "custom_download"
)

// arguments are the `library` arguments of one call. Model IDs are validated
// by the caller, so none starts with "-". Transient hub tokens are never
// placed on argv; custom_download receives its JSON input on stdin.
func (t Tool) arguments(action Action) []string {
	args := []string{"-P", "-s", "-m", "localmodels", "library"}
	switch action.Name {
	case ActionRefresh:
		return append(args, "status", "--base-dir", t.BaseDirectory, "--json")
	case ActionDownload:
		return append(args, "download", action.Model, "--base-dir", t.BaseDirectory, "--jsonl")
	case ActionCustomDownload:
		return append(args, "custom", "download", "--config-stdin", "--base-dir", t.BaseDirectory, "--jsonl")
	case ActionSmokeTest:
		ctxTokens := action.ContextTokens
		if ctxTokens == 0 {
			ctxTokens = 4096
		}
		return append(args, "smoke-test", action.Model, "--ctx", strconv.FormatUint(ctxTokens, 10), "--base-dir", t.BaseDirectory, "--jsonl")
	case ActionLoad:
		args = append(args, "load", action.Model)
		for _, other := range action.UnloadFirst {
			args = append(args, "--unload", other)
		}
		if action.Force {
			args = append(args, "--force")
		}
		if action.ContextTokens > 0 {
			args = append(args, "--ctx", strconv.FormatUint(action.ContextTokens, 10))
		}
		return append(args, "--base-dir", t.BaseDirectory, "--jsonl")
	case ActionUpgradeEngine:
		args = append(args, "upgrade", "--model", action.Model)
		if action.StageOnly {
			args = append(args, "--stage-only")
		}
		return append(args, "--base-dir", t.BaseDirectory, "--jsonl")
	default:
		return append(args, action.Name, action.Model, "--base-dir", t.BaseDirectory, "--json")
	}
}

// command builds one library invocation for the tool.
func (t Tool) command(environment map[string]string, action Action) *exec.Cmd {
	return t.commandArgs(environment, t.arguments(action))
}

// commandArgs builds one tool invocation: the sealed kit on PYTHONPATH and as
// the working directory, no user site packages, no bytecode writes into the
// sealed kit, forced UTF-8 mode, resolved SIMPLEX_REGION (never passing
// SIMPLEX_REGION_FILE so localmodels owns $LOCALMODELS_STATE/region.json),
// and per-home isolated LOCALMODELS_STATE and LOCALMODELS_TOOLS_DIR.
func (t Tool) commandArgs(environment map[string]string, args []string) *exec.Cmd {
	cmd := exec.Command(t.Python, args...)
	cmd.Dir = t.ModuleDirectory
	effective := make(map[string]string, len(environment)+10)
	for key, value := range environment {
		switch strings.ToUpper(key) {
		case "PYTHONHOME", "PYTHONSTARTUP", "PYTHONINSPECT", "PYTHONPATH",
			"PYTHONUTF8", "PYTHONIOENCODING",
			"LOCALMODELS_STATE", "LOCALMODELS_TOOLS_DIR",
			"LOCALMODELS_BIFROST_DIR", "LOCALMODELS_BIFROST_ADDR",
			"SIMPLEX_REGION", "SIMPLEX_REGION_FILE":
			continue
		}
		effective[key] = value
	}
	effective["SIMPLEX_REGION"] = resolveRegionEnv(
		environment,
		InstallerRegionFile(t.StateDirectory),
		LegacyRuntimeRegionFile(t.StateDirectory),
	)
	effective["PYTHONPATH"] = t.ModuleDirectory
	effective["LOCALMODELS_STATE"] = t.StateDirectory
	if t.StateDirectory != "" {
		toolsDir, legacy := resolveToolsDirectory(t.StateDirectory)
		if !legacy {
			ensureToolsDirectory(t.StateDirectory, toolsDir)
		}
		effective["LOCALMODELS_TOOLS_DIR"] = toolsDir
	}
	effective["PYTHONNOUSERSITE"] = "1"
	effective["PYTHONDONTWRITEBYTECODE"] = "1"
	effective["PYTHONUTF8"] = "1"
	effective["PYTHONIOENCODING"] = "utf-8"
	cmd.Env = make([]string, 0, len(effective))
	for key, value := range effective {
		cmd.Env = append(cmd.Env, key+"="+value)
	}
	return cmd
}

func resolveRegionEnv(environment map[string]string, installerRegionFile, legacyRegionFile string) string {
	if raw, ok := lookupEnvCaseInsensitive(environment, "SIMPLEX_REGION"); ok {
		if explicit := parseExplicitRegion(raw); explicit != "" {
			return explicit
		}
	}
	// Only an explicit user preference forces localmodels; auto lets localmodels
	// manage its own private cache in $LOCALMODELS_STATE/region.json.
	if record, ok := readRegionRecord(installerRegionFile); ok && record.Method == "user" {
		return record.Region
	}
	if record, ok := readRegionRecord(legacyRegionFile); ok && record.Method == "user" {
		return record.Region
	}
	return "auto"
}

func lookupEnvCaseInsensitive(environment map[string]string, canonical string) (string, bool) {
	if value, ok := environment[canonical]; ok {
		return value, true
	}
	var matchedKey string
	found := false
	for key := range environment {
		if !strings.EqualFold(key, canonical) {
			continue
		}
		if !found || key < matchedKey {
			matchedKey = key
			found = true
		}
	}
	if !found {
		return "", false
	}
	return environment[matchedKey], true
}

func parseExplicitRegion(raw string) string {
	switch strings.TrimSpace(raw) {
	case "cn":
		return "cn"
	case "global":
		return "global"
	default:
		return ""
	}
}

func readRegionRecord(path string) (regionRecord, bool) {
	if path == "" {
		return regionRecord{}, false
	}
	info, err := os.Lstat(path)
	if err != nil || !info.Mode().IsRegular() || info.Size() > maxRegionFileBytes {
		return regionRecord{}, false
	}
	raw, err := readBounded(path, maxRegionFileBytes)
	if err != nil {
		return regionRecord{}, false
	}
	var rec regionRecord
	if err := json.Unmarshal(raw, &rec); err != nil {
		return regionRecord{}, false
	}
	if (rec.Schema != installerRegionSchema && rec.Schema != legacyRegionSchema) || (rec.Region != "cn" && rec.Region != "global") {
		return regionRecord{}, false
	}
	switch rec.Method {
	case "env", "user", "probe", "fallback":
	default:
		return regionRecord{}, false
	}
	if _, err := time.Parse(time.RFC3339Nano, rec.ResolvedAt); err != nil {
		return regionRecord{}, false
	}
	return rec, true
}

func regionRecordFresh(rec regionRecord, now time.Time) bool {
	if rec.Method == "user" || rec.Method == "env" {
		return true
	}
	resolvedAt, err := time.Parse(time.RFC3339Nano, rec.ResolvedAt)
	if err != nil {
		return false
	}
	age := now.Sub(resolvedAt)
	limit := probeRegionTTL
	if rec.Method == "fallback" {
		limit = fallbackRegionTTL
	}
	return age >= 0 && age < limit
}

func dirExists(path string) bool {
	info, err := os.Stat(path)
	return err == nil && info.IsDir()
}

func ensureToolsDirectory(stateDir, toolsDir string) {
	parentDir := filepath.Dir(filepath.Clean(stateDir))
	if !dirExists(parentDir) {
		return
	}
	_ = privatefs.EnsureDir(parentDir)
	_ = privatefs.EnsureDir(toolsDir)
}

// runBuffered executes localmodels with stdout and stderr redirected to
// temporary files (never pipes) so any background inference server child
// spawned by localmodels survives after the CLI process exits.
func (t Tool) runBuffered(
	ctx context.Context,
	environment map[string]string,
	tempDir, prefix string,
	maxBytes int64,
	args []string,
	stdin []byte,
) (stdoutBytes, stderrBytes []byte, exitCode int, err error) {
	return t.runBufferedWith(ctx, environment, tempDir, prefix, maxBytes, args, stdin, nil)
}

func (t Tool) runBufferedWith(
	ctx context.Context,
	environment map[string]string,
	tempDir, prefix string,
	maxBytes int64,
	args []string,
	stdin []byte,
	customize func(*exec.Cmd),
) (stdoutBytes, stderrBytes []byte, exitCode int, err error) {
	if err := ctx.Err(); err != nil {
		return nil, nil, -1, context.Cause(ctx)
	}
	if tempDir != "" {
		if mkErr := os.MkdirAll(tempDir, 0o700); mkErr != nil {
			return nil, nil, -1, mkErr
		}
	}
	stdout, err := os.CreateTemp(tempDir, prefix+"-*.out")
	if err != nil {
		return nil, nil, -1, err
	}
	defer func() { _ = os.Remove(stdout.Name()) }()
	stderr, err := os.CreateTemp(tempDir, prefix+"-*.err")
	if err != nil {
		_ = stdout.Close()
		return nil, nil, -1, err
	}
	defer func() { _ = os.Remove(stderr.Name()) }()

	cmd := t.commandArgs(environment, args)
	if customize != nil {
		customize(cmd)
	}
	if len(stdin) > 0 {
		cmd.Stdin = bytes.NewReader(stdin)
	}
	cmd.Stdout, cmd.Stderr = stdout, stderr
	process.Prepare(cmd)
	startErr := cmd.Start()
	_ = stdout.Close()
	_ = stderr.Close()
	if startErr != nil {
		return nil, nil, -1, startErr
	}
	exited := make(chan error, 1)
	go func() { exited <- cmd.Wait() }()
	select {
	case <-exited:
	case <-ctx.Done():
		_ = cmd.Process.Kill()
		<-exited
		return nil, nil, -1, context.Cause(ctx)
	}
	code := cmd.ProcessState.ExitCode()
	out, readErr := readBounded(stdout.Name(), maxBytes)
	var errOut []byte
	if code != 0 {
		if diagnostic, diagErr := readBounded(stderr.Name(), 4096); diagErr == nil {
			errOut = diagnostic
		}
	}
	return out, errOut, code, readErr
}

// Installed reports whether the configured interpreter still exists.
func (t Tool) Installed() bool {
	return t.installed()
}

// installed reports whether the configured interpreter still exists.
func (t Tool) installed() bool {
	if t.Python == "" {
		return false
	}
	info, err := os.Stat(t.Python)
	return err == nil && info.Mode().IsRegular()
}

func localmodelsSubcommand(args []string) []string {
	for i := 0; i+1 < len(args); i++ {
		if args[i] == "-m" && args[i+1] == "localmodels" {
			return args[i+2:]
		}
	}
	return args
}
