package process

import (
	"fmt"
	"go/ast"
	"go/build"
	"go/parser"
	"go/token"
	"io"
	"io/fs"
	"os"
	"path"
	"slices"
	"sort"
	"strconv"
	"strings"
	"testing"
	"testing/fstest"
)

type windowsSpawnAllowance struct {
	count  int
	reason string
}

// Every Windows-compiled exec.Command / exec.CommandContext call in
// apps/computer/local-daemon must hide its console window before execution via
// process.HideWindow / process.Prepare / process.Start / process.StartDirectChild
// / process.Run / process.RunDirectChild / process.CombinedOutput (or directly
// configure SysProcAttr with HideWindow: true and windows.CREATE_NO_WINDOW),
// unless explicitly accounted for below with an exact unguarded call count.
var allowedWindowsConsoleSpawns = map[string]windowsSpawnAllowance{
	// Interactive foreground and CLI passthrough launchers intentionally keep
	// the caller's console when run in a terminal and inherit the parent's
	// windowless console when invoked by the Daemon or Desktop.
	"cmd/linger-computer-launcher/main.go:runWithIO": {
		count:  1,
		reason: "CLI passthrough launcher keeps caller console for interactive commands",
	},
	"cmd/linger-teamhub-launcher/main.go:run": {
		count:  1,
		reason: "CLI passthrough launcher keeps caller console inside kill-on-close Job",
	},
	"cmd/linger-pi-launcher/main.go:run": {
		count:  1,
		reason: "CLI passthrough launcher keeps caller console inside kill-on-close Job",
	},
	"internal/computercli/runtime_login.go:executeRuntimeLogin": {
		count:  1,
		reason: "Interactive runtime sign-in intentionally uses process.PrepareForeground",
	},

	// Visible GUI application and browser launches must not hide their GUI windows.
	"internal/platform/winupdate/apply_windows.go:launchDetached": {
		count:  1,
		reason: "Relaunches the Electron GUI Linger.exe detached without hiding its main window",
	},
	"internal/computercli/setup.go:openBrowser": {
		count:  3,
		reason: "Opens the user's visible browser (open/xdg-open on POSIX, GUI rundll32.exe on Windows)",
	},
	"internal/linger/localtools/agent_browser_win.go:windowsAgentBrowserLaunch": {
		count:  1,
		reason: "Launches the user's visible GUI browser window for Computer Use",
	},
	"internal/linger/localtools/browser_pairing.go:launchChromeURL": {
		count:  1,
		reason: "Launches the user's visible Chrome GUI window for extension pairing",
	},
	"internal/linger/localtools/native_browser.go:nativeBrowserFor": {
		count:  1,
		reason: "Launches a visible managed Chrome window via process.RunWindowed",
	},
	"internal/linger/webaccess/headless.go:startHeadlessBrowser": {
		count:  1,
		reason: "Launches GUI-subsystem Chrome/Edge in --headless=new via process.RunWindowed",
	},
	"internal/linger/webaccess/window_windows.go:openAndReadZeroCDPWindow": {
		count:  1,
		reason: "Launches the visible zero-CDP browser window; its PowerShell reader uses process.Prepare",
	},

	// Delegated builders whose sole callers enforce CREATE_NO_WINDOW + HideWindow.
	"internal/computercli/launcher.go:startDetachedDaemon": {
		count:  1,
		reason: "Builder closure passed to startDetached (CREATE_NEW_PROCESS_GROUP | CREATE_NO_WINDOW)",
	},
	"internal/selfupdate/windows_stager.go:command": {
		count:  1,
		reason: "Builder passed to startInstaller (CREATE_NEW_PROCESS_GROUP | CREATE_NO_WINDOW)",
	},
	"internal/runtimesetup/install.go:runAntigravityUpdater": {
		count:  1,
		reason: "Passes cmd directly to runSetupCommand -> process.Run",
	},
	"internal/runtimesetup/install.go:runOfficialInstaller": {
		count:  4,
		reason: "Passes cmd directly to runSetupCommand -> process.Run",
	},
	"internal/linger/localtools/client.go:startClientWith": {
		count:  1,
		reason: "Passes cmd directly to run (process.Run or process.RunDirectChild)",
	},

	// Cross-platform files whose exec.Command paths are runtime-guarded to non-Windows OSes.
	"cmd/linger-computer-daemon/managed_tools.go:prepareManagedToolsEnvironment": {
		count:  1,
		reason: "Returns early when runtime.GOOS == windows",
	},
	"internal/selfupdate/stager.go:runInstaller": {
		count:  1,
		reason: "Unix bash ScriptStager; Windows uses WindowsStager",
	},
	"internal/runtimesetup/oauth_flows.go:startAntigravityPTYOAuth": {
		count:  1,
		reason: "openPTY returns errPTYUnsupported on Windows before reaching exec.CommandContext",
	},
	"internal/linger/localtools/agent_browser.go:launchAgentSafari": {
		count:  3,
		reason: "macOS /usr/bin/open everyday browser helper",
	},
	"internal/linger/localtools/agent_browser.go:lookupEverydayBrowserPID": {
		count:  2,
		reason: "macOS /bin/ps process discovery helper",
	},
	"internal/linger/localtools/agent_browser.go:agentFirefoxOpen": {
		count:  1,
		reason: "macOS Firefox launch helper",
	},
	"internal/linger/localtools/agent_browser_x11.go:inspectLinuxEverydayBrowserPID": {
		count:  1,
		reason: "Linux X11 ps process discovery helper",
	},
	"internal/linger/localtools/agent_browser_x11.go:inspectLinuxBrowserWindows": {
		count:  2,
		reason: "Linux X11 wmctrl/xdotool window inspection helper",
	},
	"internal/linger/localtools/agent_browser_x11.go:linuxAgentBrowserLaunch": {
		count:  1,
		reason: "Linux X11 browser launch helper",
	},
	"internal/linger/localtools/agent_chrome.go:agentChromeOpen": {
		count:  1,
		reason: "macOS /usr/bin/open Chrome helper",
	},
	"internal/linger/localtools/agent_chrome.go:agentChromePID": {
		count:  1,
		reason: "macOS /bin/ps helper",
	},
	"internal/linger/localtools/computer_permission.go:openURL": {
		count:  1,
		reason: "macOS /usr/bin/open permission settings helper",
	},
	"internal/linger/localtools/cua.go:frontmostPID": {
		count:  1,
		reason: "macOS /usr/bin/lsappinfo helper",
	},
	"internal/linger/localtools/cua.go:lsappPID": {
		count:  3,
		reason: "macOS /usr/bin/lsappinfo helper",
	},
	"internal/linger/localtools/cua.go:setClipboard": {
		count:  2,
		reason: "macOS /usr/bin/osascript pasteboard helper",
	},
	"internal/linger/localtools/cua.go:readMacPasteboardChangeCount": {
		count:  1,
		reason: "macOS /usr/bin/osascript pasteboard helper",
	},
	"internal/linger/localtools/cua.go:runMacOpen": {
		count:  1,
		reason: "macOS /usr/bin/open helper",
	},
	"internal/linger/localtools/cua_app_target.go:lookupWindowOwnerPID": {
		count:  1,
		reason: "macOS /usr/bin/osascript helper",
	},
	"internal/linger/localtools/cua_app_target.go:lookupPIDWindowIDs": {
		count:  1,
		reason: "macOS /usr/bin/osascript helper",
	},
	"internal/linger/localtools/cua_app_target.go:lookupPIDStart": {
		count:  1,
		reason: "macOS /bin/ps helper",
	},
	"internal/linger/localtools/cua_app_target.go:lookupPIDAppInfo": {
		count:  1,
		reason: "macOS /usr/bin/lsappinfo helper",
	},
	"internal/linger/localtools/cua_app_target.go:lookupBundleInstances": {
		count:  2,
		reason: "macOS /usr/bin/lsappinfo helper",
	},
	"internal/linger/localtools/cua_app_target.go:lookupAppBundleByName": {
		count:  1,
		reason: "macOS /usr/bin/mdls helper",
	},
	"internal/linger/localtools/cua_app_target.go:lookupPIDCommandArgs": {
		count:  1,
		reason: "macOS /bin/ps helper",
	},
	"internal/linger/localtools/cua_mac_apps.go:lookupWindowDisplayInfoOSAScript": {
		count:  1,
		reason: "macOS /usr/bin/osascript helper",
	},
	"internal/linger/localtools/cua_mac_apps.go:modalPanelsOSAScript": {
		count:  1,
		reason: "macOS /usr/bin/osascript helper",
	},
	"internal/linger/localtools/cua_mac_apps.go:allFloatingPanelsOSAScript": {
		count:  1,
		reason: "macOS /usr/bin/osascript helper",
	},
	"internal/linger/localtools/cua_mac_apps.go:appPathByNameOSAScript": {
		count:  1,
		reason: "macOS /usr/bin/osascript helper",
	},
	"internal/linger/localtools/cua_mac_apps.go:activateAppPIDOSAScript": {
		count:  1,
		reason: "macOS /usr/bin/osascript helper",
	},
	"internal/linger/localtools/cua_mac_apps.go:reopenMacApp": {
		count:  1,
		reason: "macOS /usr/bin/open helper",
	},
	"internal/linger/localtools/cua_service.go:ensureCuaService": {
		count:  1,
		reason: "Guarded by runtime.GOOS != darwin; launches CuaDriver.app via /usr/bin/open",
	},
	"internal/linger/localtools/cua_service.go:RequestCuaPermissions": {
		count:  1,
		reason: "Guarded by runtime.GOOS != darwin; launches macOS CuaDriver permissions grant",
	},
	"internal/linger/localtools/focus.go:processCommand": {
		count:  1,
		reason: "macOS /bin/ps helper",
	},
}

var allowedDetachedProcessFlags = map[string]string{
	"internal/platform/winupdate/apply_windows.go:launchDetached": "Relaunches Electron GUI Linger.exe detached without a console",
}

func TestWindowsConsoleSpawnsAreHidden(t *testing.T) {
	violations, err := checkWindowsConsoleSpawns(
		os.DirFS("../.."),
		allowedWindowsConsoleSpawns,
		allowedDetachedProcessFlags,
	)
	if err != nil {
		t.Fatal(err)
	}
	if len(violations) > 0 {
		t.Fatalf("Windows console spawn guard violations:\n%s", strings.Join(violations, "\n"))
	}
}

func TestWindowsConsoleGuardCatchesViolations(t *testing.T) {
	makeFile := func(body string) *fstest.MapFile {
		return &fstest.MapFile{Data: []byte(body)}
	}

	violationCases := map[string]fstest.MapFS{
		"bare exec.Command": {
			"internal/foo/bar.go": makeFile(`package foo
import "os/exec"
func run() error { return exec.Command("tool.exe").Run() }
`),
		},
		"bare exec.CommandContext": {
			"internal/foo/bar.go": makeFile(`package foo
import (
	"context"
	"os/exec"
)
func run(ctx context.Context) ([]byte, error) {
	cmd := exec.CommandContext(ctx, "tool.exe")
	return cmd.Output()
}
`),
		},
		"aliased os/exec import": {
			"internal/foo/bar.go": makeFile(`package foo
import osexec "os/exec"
func run() error {
	cmd := osexec.Command("tool.exe")
	return cmd.Run()
}
`),
		},
		"exec.Cmd literal": {
			"internal/foo/bar.go": makeFile(`package foo
import "os/exec"
func run() error {
	cmd := &exec.Cmd{Path: "tool.exe"}
	return cmd.Run()
}
`),
		},
		"os.StartProcess": {
			"internal/foo/bar.go": makeFile(`package foo
import "os"
func run() (*os.Process, error) {
	return os.StartProcess("tool.exe", nil, &os.ProcAttr{})
}
`),
		},
		"CREATE_NEW_CONSOLE forbidden": {
			"internal/foo/bar_windows.go": makeFile(`//go:build windows
package foo
import (
	"os/exec"
	"syscall"
	"golang.org/x/sys/windows"
)
func run() error {
	cmd := exec.Command("tool.exe")
	cmd.SysProcAttr = &syscall.SysProcAttr{HideWindow: true, CreationFlags: windows.CREATE_NEW_CONSOLE}
	return cmd.Run()
}
`),
		},
		"CREATE_NEW_CONSOLE ORed with CREATE_SUSPENDED forbidden": {
			"internal/foo/bar_windows.go": makeFile(`//go:build windows
package foo
import (
	"os/exec"
	"syscall"
	"golang.org/x/sys/windows"
)
func run() error {
	cmd := exec.Command("tool.exe")
	cmd.SysProcAttr = &syscall.SysProcAttr{HideWindow: true, CreationFlags: windows.CREATE_SUSPENDED | windows.CREATE_NEW_CONSOLE}
	return cmd.Run()
}
`),
		},
		"DETACHED_PROCESS forbidden outside allowlist": {
			"internal/foo/bar_windows.go": makeFile(`//go:build windows
package foo
import (
	"os/exec"
	"syscall"
	"golang.org/x/sys/windows"
)
func run() error {
	cmd := exec.Command("tool.exe")
	cmd.SysProcAttr = &syscall.SysProcAttr{HideWindow: true, CreationFlags: windows.DETACHED_PROCESS}
	return cmd.Run()
}
`),
		},
		"DETACHED_PROCESS ORed with CREATE_NEW_PROCESS_GROUP forbidden": {
			"internal/foo/bar_windows.go": makeFile(`//go:build windows
package foo
import (
	"os/exec"
	"syscall"
	"golang.org/x/sys/windows"
)
func run() error {
	cmd := exec.Command("tool.exe")
	cmd.SysProcAttr = &syscall.SysProcAttr{HideWindow: true, CreationFlags: windows.CREATE_NEW_PROCESS_GROUP | windows.DETACHED_PROCESS}
	return cmd.Run()
}
`),
		},
		"CREATE_NO_WINDOW without HideWindow": {
			"internal/foo/bar_windows.go": makeFile(`//go:build windows
package foo
import (
	"os/exec"
	"syscall"
	"golang.org/x/sys/windows"
)
func run() error {
	cmd := exec.Command("tool.exe")
	cmd.SysProcAttr = &syscall.SysProcAttr{CreationFlags: windows.CREATE_NO_WINDOW}
	return cmd.Run()
}
`),
		},
		"reassignment drops protection on second command": {
			"internal/foo/bar.go": makeFile(`package foo
import (
	"os/exec"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/process"
)
func run() error {
	cmd := exec.Command("first.exe")
	process.HideWindow(cmd)
	cmd = exec.Command("second.exe")
	return cmd.Run()
}
`),
		},
		"hiding after execution does not protect launch": {
			"internal/foo/bar.go": makeFile(`package foo
import (
	"os/exec"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/process"
)
func run() error {
	cmd := exec.Command("tool.exe")
	err := cmd.Run()
	process.HideWindow(cmd)
	return err
}
`),
		},
		"shadowed closure parameter does not hide outer command": {
			"internal/foo/bar.go": makeFile(`package foo
import (
	"os/exec"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/process"
)
func run() error {
	cmd := exec.Command("tool.exe")
	fn := func(cmd *exec.Cmd) { process.HideWindow(cmd) }
	_ = fn
	return cmd.Run()
}
`),
		},
		"uncalled closure capturing outer command does not hide it": {
			"internal/foo/bar.go": makeFile(`package foo
import (
	"os/exec"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/process"
)
func run() error {
	cmd := exec.Command("tool.exe")
	fn := func() { process.HideWindow(cmd) }
	_ = fn
	return cmd.Run()
}
`),
		},
		"inner block shadow does not hide outer command": {
			"internal/foo/bar.go": makeFile(`package foo
import (
	"os/exec"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/process"
)
func run() error {
	cmd := exec.Command("outer.exe")
	{
		cmd := exec.Command("inner.exe")
		process.HideWindow(cmd)
		_ = cmd.Run()
	}
	return cmd.Run()
}
`),
		},
		"untagged _unix.go compiles on Windows and is checked": {
			"internal/foo/bar_unix.go": makeFile(`package foo
import "os/exec"
func run() error { return exec.Command("tool.exe").Run() }
`),
		},
	}

	for name, tree := range violationCases {
		violations, err := checkWindowsConsoleSpawns(tree, nil, nil)
		if err != nil {
			t.Fatalf("%s: unexpected error: %v", name, err)
		}
		if len(violations) == 0 {
			t.Fatalf("%s: expected guard violation, got none", name)
		}
	}

	// Verify stale allowlist detection.
	staleViolations, err := checkWindowsConsoleSpawns(
		fstest.MapFS{"internal/foo/bar.go": makeFile("package foo\nfunc ok() {}\n")},
		map[string]windowsSpawnAllowance{"internal/foo/bar.go:ok": {count: 1, reason: "stale"}},
		nil,
	)
	if err != nil || len(staleViolations) == 0 {
		t.Fatalf("expected stale allowlist violation, got violations=%v err=%v", staleViolations, err)
	}

	// Verify valid patterns pass.
	valid := fstest.MapFS{
		"internal/foo/hidden.go": makeFile(`package foo
import (
	"context"
	"os/exec"
	"time"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/process"
)
func a(ctx context.Context) error {
	cmd := exec.CommandContext(ctx, "tool.exe")
	process.HideWindow(cmd)
	return cmd.Run()
}
func b(ctx context.Context) error {
	cmd := exec.CommandContext(ctx, "tool.exe")
	return process.Run(ctx, cmd, time.Second)
}
func c() error {
	cmd := exec.Command("tool.exe")
	return process.Start(cmd)
}
func d() error {
	cmd := exec.Command("tool.exe")
	process.Prepare(cmd)
	return cmd.Start()
}
func e(ctx context.Context) {
	cmd := exec.Command("tool.exe")
	go func() { _ = process.Run(ctx, cmd, time.Second) }()
}
func f(ctx context.Context, flag bool) error {
	var cmd *exec.Cmd
	if flag {
		cmd = exec.CommandContext(ctx, "a.exe")
	} else {
		cmd = exec.CommandContext(ctx, "b.exe")
	}
	return process.Run(ctx, cmd, time.Second)
}
`),
		"internal/foo/direct_windows.go": makeFile(`//go:build windows
package foo
import (
	"os/exec"
	"syscall"
	"golang.org/x/sys/windows"
)
func direct() error {
	cmd := exec.Command("tool.exe")
	cmd.SysProcAttr = &syscall.SysProcAttr{HideWindow: true, CreationFlags: windows.CREATE_NO_WINDOW}
	return cmd.Start()
}
`),
		"internal/foo/mac_darwin.go": makeFile(`package foo
import "os/exec"
func macOnly() error { return exec.Command("/usr/bin/open", "https://example.com").Run() }
`),
		"internal/foo/unix_tagged_unix.go": makeFile(`//go:build unix
package foo
import "os/exec"
func unixOnly() error { return exec.Command("/bin/ps").Run() }
`),
		"internal/foo/bar_test.go": makeFile(`package foo
import "os/exec"
func helper() error { return exec.Command("tool.exe").Run() }
`),
	}
	if violations, err := checkWindowsConsoleSpawns(valid, nil, nil); err != nil || len(violations) > 0 {
		t.Fatalf("valid patterns reported violations=%v err=%v", violations, err)
	}
}

// fileCompiledOnWindows uses go/build.Context.MatchFile so filename suffixes,
// //go:build directives, and release/toolchain tags match the Go compiler.
func fileCompiledOnWindows(root fs.FS, relPath string) (bool, error) {
	dir := path.Dir(relPath)
	base := path.Base(relPath)
	for _, arch := range []string{"amd64", "arm64"} {
		ctx := build.Default
		ctx.GOOS = "windows"
		ctx.GOARCH = arch
		ctx.CgoEnabled = false
		ctx.UseAllFiles = false
		ctx.JoinPath = path.Join
		ctx.OpenFile = func(p string) (io.ReadCloser, error) {
			return root.Open(strings.TrimPrefix(path.Clean(p), "./"))
		}
		matched, err := ctx.MatchFile(dir, base)
		if err != nil {
			return false, err
		}
		if matched {
			return true, nil
		}
	}
	return false, nil
}

type fileImports struct {
	execNames    map[string]bool
	osNames      map[string]bool
	syscallNames map[string]bool
	windowsNames map[string]bool
	processNames map[string]bool
	inProcessPkg bool
}

func collectImports(file *ast.File, relPath string) fileImports {
	imps := fileImports{
		execNames:    map[string]bool{},
		osNames:      map[string]bool{},
		syscallNames: map[string]bool{},
		windowsNames: map[string]bool{},
		processNames: map[string]bool{},
		inProcessPkg: file.Name.Name == "process" && strings.HasPrefix(relPath, "internal/process/"),
	}
	for _, spec := range file.Imports {
		importPath, err := strconv.Unquote(spec.Path.Value)
		if err != nil {
			continue
		}
		local := path.Base(importPath)
		if spec.Name != nil {
			if spec.Name.Name == "_" || spec.Name.Name == "." {
				continue
			}
			local = spec.Name.Name
		}
		switch importPath {
		case "os/exec":
			imps.execNames[local] = true
		case "os":
			imps.osNames[local] = true
		case "syscall":
			imps.syscallNames[local] = true
		case "golang.org/x/sys/windows":
			imps.windowsNames[local] = true
		case "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/process":
			imps.processNames[local] = true
		}
	}
	return imps
}

func checkWindowsConsoleSpawns(
	root fs.FS,
	allowed map[string]windowsSpawnAllowance,
	allowedDetached map[string]string,
) ([]string, error) {
	var violations []string
	unguardedCounts := map[string]int{}
	detachedSeen := map[string]bool{}
	fset := token.NewFileSet()

	err := fs.WalkDir(root, ".", func(rel string, entry fs.DirEntry, walkErr error) error {
		if walkErr != nil {
			return walkErr
		}
		if entry.IsDir() {
			if rel != "." && strings.HasPrefix(entry.Name(), ".") {
				return fs.SkipDir
			}
			return nil
		}
		if !strings.HasSuffix(rel, ".go") || strings.HasSuffix(rel, "_test.go") {
			return nil
		}
		matched, err := fileCompiledOnWindows(root, rel)
		if err != nil {
			return err
		}
		if !matched {
			return nil
		}
		src, err := fs.ReadFile(root, rel)
		if err != nil {
			return err
		}
		parsed, err := parser.ParseFile(fset, rel, src, 0)
		if err != nil {
			return err
		}
		imps := collectImports(parsed, rel)

		for _, decl := range parsed.Decls {
			switch d := decl.(type) {
			case *ast.FuncDecl:
				if d.Body == nil {
					continue
				}
				key := rel + ":" + d.Name.Name
				checkDecl(fset, key, d.Recv, d.Type, d.Body, imps, &violations, unguardedCounts, detachedSeen, allowedDetached)
			case *ast.GenDecl:
				for _, spec := range d.Specs {
					vs, ok := spec.(*ast.ValueSpec)
					if !ok {
						continue
					}
					for i, value := range vs.Values {
						name := "<var>"
						if i < len(vs.Names) {
							name = vs.Names[i].Name
						}
						key := rel + ":" + name
						checkExprDecl(fset, key, value, imps, &violations, unguardedCounts, detachedSeen, allowedDetached)
					}
				}
			}
		}
		return nil
	})
	if err != nil {
		return nil, err
	}

	for key, count := range unguardedCounts {
		allow, ok := allowed[key]
		if !ok {
			violations = append(violations, fmt.Sprintf("%s: %d unguarded Windows exec.Command spawn(s); call process.HideWindow/Prepare/Start/Run or document explicit foreground/GUI exception", key, count))
			continue
		}
		if count != allow.count {
			violations = append(violations, fmt.Sprintf("%s: unguarded spawn count=%d, allowlist expects %d (%s)", key, count, allow.count, allow.reason))
		}
	}
	for key, allow := range allowed {
		if unguardedCounts[key] == 0 {
			violations = append(violations, fmt.Sprintf("%s: stale allowlist entry (expected %d unguarded spawns, found 0: %s)", key, allow.count, allow.reason))
		}
	}
	for key, reason := range allowedDetached {
		if !detachedSeen[key] {
			violations = append(violations, fmt.Sprintf("%s: stale DETACHED_PROCESS allowlist entry (%s)", key, reason))
		}
	}

	sort.Strings(violations)
	return violations, nil
}

type cmdInstance struct {
	pos            token.Pos
	guarded        bool
	hasHideAttr    bool
	hasNoWindowBit bool
	executed       bool
}

type cmdBinding struct {
	active []*cmdInstance
}

type cmdScope struct {
	vars          map[string]*cmdBinding
	funcBoundary  bool
	canGuardOuter bool
}

type flowChecker struct {
	fset            *token.FileSet
	key             string
	imps            fileImports
	violations      *[]string
	detachedSeen    map[string]bool
	allowedDetached map[string]string
	scopes          []*cmdScope
	allCmds         []*cmdInstance
	inlineUnguarded int
}

func checkDecl(
	fset *token.FileSet,
	key string,
	recv *ast.FieldList,
	funcType *ast.FuncType,
	body *ast.BlockStmt,
	imps fileImports,
	violations *[]string,
	unguardedCounts map[string]int,
	detachedSeen map[string]bool,
	allowedDetached map[string]string,
) {
	fc := &flowChecker{
		fset:            fset,
		key:             key,
		imps:            imps,
		violations:      violations,
		detachedSeen:    detachedSeen,
		allowedDetached: allowedDetached,
	}
	fc.pushScope(true, false)
	fc.bindFields(recv)
	if funcType != nil {
		fc.bindFields(funcType.Params)
		fc.bindFields(funcType.Results)
	}
	fc.walkBlock(body)
	fc.popScope()
	fc.finalize(unguardedCounts)
}

func checkExprDecl(
	fset *token.FileSet,
	key string,
	expr ast.Expr,
	imps fileImports,
	violations *[]string,
	unguardedCounts map[string]int,
	detachedSeen map[string]bool,
	allowedDetached map[string]string,
) {
	fc := &flowChecker{
		fset:            fset,
		key:             key,
		imps:            imps,
		violations:      violations,
		detachedSeen:    detachedSeen,
		allowedDetached: allowedDetached,
	}
	fc.pushScope(true, false)
	fc.walkExpr(expr, false)
	fc.popScope()
	fc.finalize(unguardedCounts)
}

func (fc *flowChecker) finalize(unguardedCounts map[string]int) {
	total := fc.inlineUnguarded
	for _, inst := range fc.allCmds {
		if !inst.guarded {
			total++
		}
	}
	if total > 0 {
		unguardedCounts[fc.key] += total
	}
}

func (fc *flowChecker) pushScope(funcBoundary, canGuardOuter bool) {
	fc.scopes = append(fc.scopes, &cmdScope{
		vars:          map[string]*cmdBinding{},
		funcBoundary:  funcBoundary,
		canGuardOuter: canGuardOuter,
	})
}

func (fc *flowChecker) popScope() {
	fc.scopes = fc.scopes[:len(fc.scopes)-1]
}

func (fc *flowChecker) bindFields(list *ast.FieldList) {
	if list == nil {
		return
	}
	for _, field := range list.List {
		for _, name := range field.Names {
			if name.Name != "_" {
				fc.declareVar(name.Name, nil)
			}
		}
	}
}

func (fc *flowChecker) declareVar(name string, active []*cmdInstance) {
	if name == "" || name == "_" {
		return
	}
	fc.scopes[len(fc.scopes)-1].vars[name] = &cmdBinding{active: active}
}

// lookup returns the binding for name and whether the current scope is allowed
// to mark outer commands as guarded.
func (fc *flowChecker) lookup(name string) (*cmdBinding, bool) {
	canGuard := true
	for i := len(fc.scopes) - 1; i >= 0; i-- {
		scope := fc.scopes[i]
		if b, ok := scope.vars[name]; ok {
			return b, canGuard
		}
		if scope.funcBoundary && !scope.canGuardOuter {
			canGuard = false
		}
	}
	return nil, false
}

func (fc *flowChecker) snapshotBindings() map[*cmdBinding][]*cmdInstance {
	snap := map[*cmdBinding][]*cmdInstance{}
	for _, scope := range fc.scopes {
		for _, b := range scope.vars {
			snap[b] = slices.Clone(b.active)
		}
	}
	return snap
}

func restoreSnapshot(snap map[*cmdBinding][]*cmdInstance) {
	for b, active := range snap {
		b.active = slices.Clone(active)
	}
}

func mergeSnapshots(base map[*cmdBinding][]*cmdInstance, branches []map[*cmdBinding][]*cmdInstance, exhaustive bool) {
	for b, pre := range base {
		var merged []*cmdInstance
		seen := map[*cmdInstance]bool{}
		add := func(items []*cmdInstance) {
			for _, item := range items {
				if !seen[item] {
					seen[item] = true
					merged = append(merged, item)
				}
			}
		}
		if !exhaustive {
			add(pre)
		}
		for _, br := range branches {
			add(br[b])
		}
		b.active = merged
	}
}

func (fc *flowChecker) walkBlock(block *ast.BlockStmt) {
	if block == nil {
		return
	}
	fc.pushScope(false, true)
	for _, stmt := range block.List {
		fc.walkStmt(stmt)
	}
	fc.popScope()
}

func (fc *flowChecker) walkStmt(stmt ast.Stmt) {
	if stmt == nil {
		return
	}
	switch s := stmt.(type) {
	case *ast.BlockStmt:
		fc.walkBlock(s)
	case *ast.DeclStmt:
		if gen, ok := s.Decl.(*ast.GenDecl); ok {
			for _, spec := range gen.Specs {
				vs, ok := spec.(*ast.ValueSpec)
				if !ok {
					continue
				}
				for i, name := range vs.Names {
					var active []*cmdInstance
					if i < len(vs.Values) {
						if call, ok := fc.asExecCommandCall(vs.Values[i]); ok {
							fc.walkExecCommandArgs(call)
							inst := &cmdInstance{pos: call.Pos()}
							fc.allCmds = append(fc.allCmds, inst)
							active = []*cmdInstance{inst}
						} else {
							fc.walkExpr(vs.Values[i], false)
						}
					}
					fc.declareVar(name.Name, active)
				}
			}
		}
	case *ast.AssignStmt:
		fc.walkAssign(s)
	case *ast.ExprStmt:
		fc.walkExpr(s.X, false)
	case *ast.GoStmt:
		fc.walkCall(s.Call, true)
	case *ast.DeferStmt:
		fc.walkCall(s.Call, false)
	case *ast.ReturnStmt:
		for _, res := range s.Results {
			fc.walkExpr(res, false)
		}
	case *ast.SendStmt:
		fc.walkExpr(s.Chan, false)
		fc.walkExpr(s.Value, false)
	case *ast.IncDecStmt:
		fc.walkExpr(s.X, false)
	case *ast.LabeledStmt:
		fc.walkStmt(s.Stmt)
	case *ast.IfStmt:
		fc.pushScope(false, true)
		fc.walkStmt(s.Init)
		fc.walkExpr(s.Cond, false)
		base := fc.snapshotBindings()
		var branches []map[*cmdBinding][]*cmdInstance
		fc.walkBlock(s.Body)
		branches = append(branches, fc.snapshotBindings())
		exhaustive := s.Else != nil
		if s.Else != nil {
			restoreSnapshot(base)
			fc.walkStmt(s.Else)
			branches = append(branches, fc.snapshotBindings())
		}
		mergeSnapshots(base, branches, exhaustive)
		fc.popScope()
	case *ast.SwitchStmt:
		fc.pushScope(false, true)
		fc.walkStmt(s.Init)
		fc.walkExpr(s.Tag, false)
		fc.walkClauseList(s.Body)
		fc.popScope()
	case *ast.TypeSwitchStmt:
		fc.pushScope(false, true)
		fc.walkStmt(s.Init)
		fc.walkStmt(s.Assign)
		fc.walkClauseList(s.Body)
		fc.popScope()
	case *ast.SelectStmt:
		fc.walkClauseList(s.Body)
	case *ast.ForStmt:
		fc.pushScope(false, true)
		fc.walkStmt(s.Init)
		fc.walkExpr(s.Cond, false)
		fc.walkBlock(s.Body)
		fc.walkStmt(s.Post)
		fc.popScope()
	case *ast.RangeStmt:
		fc.pushScope(false, true)
		fc.walkExpr(s.X, false)
		if s.Tok == token.DEFINE {
			if id, ok := s.Key.(*ast.Ident); ok {
				fc.declareVar(id.Name, nil)
			}
			if id, ok := s.Value.(*ast.Ident); ok {
				fc.declareVar(id.Name, nil)
			}
		}
		fc.walkBlock(s.Body)
		fc.popScope()
	}
}

func (fc *flowChecker) walkClauseList(body *ast.BlockStmt) {
	if body == nil {
		return
	}
	base := fc.snapshotBindings()
	var branches []map[*cmdBinding][]*cmdInstance
	hasDefault := false
	for _, stmt := range body.List {
		restoreSnapshot(base)
		fc.pushScope(false, true)
		switch clause := stmt.(type) {
		case *ast.CaseClause:
			if clause.List == nil {
				hasDefault = true
			}
			for _, expr := range clause.List {
				fc.walkExpr(expr, false)
			}
			for _, st := range clause.Body {
				fc.walkStmt(st)
			}
		case *ast.CommClause:
			if clause.Comm == nil {
				hasDefault = true
			} else {
				fc.walkStmt(clause.Comm)
			}
			for _, st := range clause.Body {
				fc.walkStmt(st)
			}
		}
		fc.popScope()
		branches = append(branches, fc.snapshotBindings())
	}
	if len(branches) > 0 {
		mergeSnapshots(base, branches, hasDefault)
	}
}

func (fc *flowChecker) walkAssign(s *ast.AssignStmt) {
	// Direct command creation: cmd := exec.Command(...) or cmd = exec.Command(...)
	if len(s.Lhs) == 1 && len(s.Rhs) == 1 {
		if call, ok := fc.asExecCommandCall(s.Rhs[0]); ok {
			fc.walkExecCommandArgs(call)
			if ident, ok := s.Lhs[0].(*ast.Ident); ok && ident.Name != "_" {
				inst := &cmdInstance{pos: call.Pos()}
				fc.allCmds = append(fc.allCmds, inst)
				if s.Tok == token.DEFINE {
					fc.declareVar(ident.Name, []*cmdInstance{inst})
				} else if b, _ := fc.lookup(ident.Name); b != nil {
					b.active = []*cmdInstance{inst}
				} else {
					fc.declareVar(ident.Name, []*cmdInstance{inst})
				}
				return
			}
			fc.inlineUnguarded++
			return
		}
		if cmdVar, field := sysProcAttrField(s.Lhs[0]); cmdVar != "" {
			inBitClear := s.Tok == token.AND_NOT_ASSIGN
			fc.walkExpr(s.Rhs[0], inBitClear)
			if b, canGuard := fc.lookup(cmdVar); b != nil && canGuard {
				fc.applySysProcAttrAssign(b, field, s.Tok, s.Rhs[0])
			}
			return
		}
	}

	inBitClear := s.Tok == token.AND_NOT_ASSIGN
	for _, rhs := range s.Rhs {
		fc.walkExpr(rhs, inBitClear)
	}
	for _, lhs := range s.Lhs {
		if s.Tok == token.DEFINE {
			if ident, ok := lhs.(*ast.Ident); ok {
				fc.declareVar(ident.Name, nil)
			}
		} else {
			fc.walkExpr(lhs, false)
		}
	}
}

func (fc *flowChecker) applySysProcAttrAssign(b *cmdBinding, field string, tok token.Token, rhs ast.Expr) {
	for _, inst := range b.active {
		if inst.executed {
			continue
		}
		switch field {
		case "":
			inst.hasHideAttr = exprSetsHideWindowTrue(rhs)
			inst.hasNoWindowBit = exprContainsCreateNoWindow(rhs, fc.imps)
			inst.guarded = inst.hasHideAttr && inst.hasNoWindowBit
		case "HideWindow":
			if ident, ok := rhs.(*ast.Ident); ok {
				switch ident.Name {
				case "true":
					inst.hasHideAttr = true
					if inst.hasNoWindowBit {
						inst.guarded = true
					}
				case "false":
					inst.hasHideAttr = false
					inst.guarded = false
				}
			}
		case "CreationFlags":
			hasNoWin := exprContainsCreateNoWindow(rhs, fc.imps)
			switch tok {
			case token.AND_NOT_ASSIGN:
				if hasNoWin {
					inst.hasNoWindowBit = false
					inst.guarded = false
				}
			case token.OR_ASSIGN:
				if hasNoWin {
					inst.hasNoWindowBit = true
					if inst.hasHideAttr {
						inst.guarded = true
					}
				}
			case token.ASSIGN:
				inst.hasNoWindowBit = hasNoWin
				inst.guarded = inst.hasHideAttr && inst.hasNoWindowBit
			}
		}
	}
}

func (fc *flowChecker) walkExpr(expr ast.Expr, inBitClearRHS bool) {
	if expr == nil {
		return
	}
	switch e := expr.(type) {
	case *ast.ParenExpr:
		fc.walkExpr(e.X, inBitClearRHS)
	case *ast.BinaryExpr:
		if e.Op == token.AND_NOT {
			fc.walkExpr(e.X, false)
			fc.walkExpr(e.Y, true)
			return
		}
		if e.Op == token.OR {
			fc.walkExpr(e.X, inBitClearRHS)
			fc.walkExpr(e.Y, inBitClearRHS)
			return
		}
		fc.walkExpr(e.X, false)
		fc.walkExpr(e.Y, false)
	case *ast.UnaryExpr:
		fc.walkExpr(e.X, false)
	case *ast.StarExpr:
		fc.walkExpr(e.X, false)
	case *ast.SelectorExpr:
		fc.checkForbiddenFlag(e, inBitClearRHS)
		fc.walkExpr(e.X, false)
	case *ast.CompositeLit:
		if sel, ok := e.Type.(*ast.SelectorExpr); ok {
			if ident, ok := sel.X.(*ast.Ident); ok && fc.imps.execNames[ident.Name] && sel.Sel.Name == "Cmd" {
				*fc.violations = append(*fc.violations, fmt.Sprintf("%s (%s): direct exec.Cmd literal bypasses console hiding", fc.key, fc.fset.Position(e.Pos())))
			}
		}
		for _, elt := range e.Elts {
			fc.walkExpr(elt, false)
		}
	case *ast.KeyValueExpr:
		fc.walkExpr(e.Value, false)
	case *ast.CallExpr:
		fc.walkCall(e, false)
	case *ast.FuncLit:
		// Non-immediately-invoked closure: check its body, but never let it
		// mark an outer command variable as guarded.
		fc.walkFuncLit(e, false)
	case *ast.IndexExpr:
		fc.walkExpr(e.X, false)
		fc.walkExpr(e.Index, false)
	case *ast.IndexListExpr:
		fc.walkExpr(e.X, false)
		for _, idx := range e.Indices {
			fc.walkExpr(idx, false)
		}
	case *ast.SliceExpr:
		fc.walkExpr(e.X, false)
		fc.walkExpr(e.Low, false)
		fc.walkExpr(e.High, false)
		fc.walkExpr(e.Max, false)
	case *ast.TypeAssertExpr:
		fc.walkExpr(e.X, false)
	}
}

func (fc *flowChecker) walkFuncLit(lit *ast.FuncLit, invoked bool) {
	fc.pushScope(true, invoked)
	if lit.Type != nil {
		fc.bindFields(lit.Type.Params)
		fc.bindFields(lit.Type.Results)
	}
	fc.walkBlock(lit.Body)
	fc.popScope()
}

func (fc *flowChecker) walkCall(call *ast.CallExpr, inGoStmt bool) {
	if call == nil {
		return
	}
	// Immediately-invoked closure (e.g. `go func() { process.Run(ctx, cmd, ...) }()`).
	if lit, ok := call.Fun.(*ast.FuncLit); ok {
		for _, arg := range call.Args {
			fc.walkExpr(arg, false)
		}
		fc.walkFuncLit(lit, inGoStmt || len(call.Args) == 0)
		return
	}

	if sel, ok := call.Fun.(*ast.SelectorExpr); ok {
		if ident, ok := sel.X.(*ast.Ident); ok {
			if (fc.imps.osNames[ident.Name] && sel.Sel.Name == "StartProcess") ||
				(fc.imps.syscallNames[ident.Name] && (sel.Sel.Name == "StartProcess" || sel.Sel.Name == "ForkExec")) {
				*fc.violations = append(*fc.violations, fmt.Sprintf("%s (%s): direct %s.%s bypasses console hiding", fc.key, fc.fset.Position(call.Pos()), ident.Name, sel.Sel.Name))
				for _, arg := range call.Args {
					fc.walkExpr(arg, false)
				}
				return
			}
			if fc.imps.execNames[ident.Name] && (sel.Sel.Name == "Command" || sel.Sel.Name == "CommandContext") {
				fc.walkExecCommandArgs(call)
				fc.inlineUnguarded++
				return
			}
		}
		// Execution call on a tracked command variable: mark any unguarded active
		// instance as executed so later HideWindow calls cannot retroactively save it.
		switch sel.Sel.Name {
		case "Run", "Start", "Output", "CombinedOutput":
			if ident, ok := sel.X.(*ast.Ident); ok {
				if b, _ := fc.lookup(ident.Name); b != nil {
					for _, inst := range b.active {
						if !inst.guarded {
							inst.executed = true
						}
					}
				}
			}
		}
	}

	if isHidingProcessCall(call, fc.imps) {
		for _, arg := range call.Args {
			if cmdCall, ok := fc.asExecCommandCall(arg); ok {
				fc.walkExecCommandArgs(cmdCall)
				continue
			}
			if ident, ok := arg.(*ast.Ident); ok {
				if b, canGuard := fc.lookup(ident.Name); b != nil && canGuard {
					for _, inst := range b.active {
						if !inst.executed {
							inst.guarded = true
						}
					}
					continue
				}
			}
			fc.walkExpr(arg, false)
		}
		return
	}

	fc.walkExpr(call.Fun, false)
	for _, arg := range call.Args {
		fc.walkExpr(arg, false)
	}
}

func (fc *flowChecker) asExecCommandCall(expr ast.Expr) (*ast.CallExpr, bool) {
	call, ok := expr.(*ast.CallExpr)
	if !ok {
		return nil, false
	}
	sel, ok := call.Fun.(*ast.SelectorExpr)
	if !ok {
		return nil, false
	}
	ident, ok := sel.X.(*ast.Ident)
	if !ok {
		return nil, false
	}
	if fc.imps.execNames[ident.Name] && (sel.Sel.Name == "Command" || sel.Sel.Name == "CommandContext") {
		return call, true
	}
	return nil, false
}

func (fc *flowChecker) walkExecCommandArgs(call *ast.CallExpr) {
	for _, arg := range call.Args {
		fc.walkExpr(arg, false)
	}
}

func (fc *flowChecker) checkForbiddenFlag(sel *ast.SelectorExpr, inBitClearRHS bool) {
	ident, ok := sel.X.(*ast.Ident)
	if !ok || !fc.imps.windowsNames[ident.Name] {
		return
	}
	switch sel.Sel.Name {
	case "CREATE_NEW_CONSOLE":
		if !inBitClearRHS {
			*fc.violations = append(*fc.violations, fmt.Sprintf("%s (%s): forbidden windows.CREATE_NEW_CONSOLE; use windows.CREATE_NO_WINDOW", fc.key, fc.fset.Position(sel.Pos())))
		}
	case "DETACHED_PROCESS":
		if !inBitClearRHS {
			if _, ok := fc.allowedDetached[fc.key]; ok {
				fc.detachedSeen[fc.key] = true
			} else {
				*fc.violations = append(*fc.violations, fmt.Sprintf("%s (%s): forbidden windows.DETACHED_PROCESS; use windows.CREATE_NO_WINDOW", fc.key, fc.fset.Position(sel.Pos())))
			}
		}
	}
}

func isHidingProcessCall(call *ast.CallExpr, imps fileImports) bool {
	switch fun := call.Fun.(type) {
	case *ast.SelectorExpr:
		ident, ok := fun.X.(*ast.Ident)
		if !ok || !imps.processNames[ident.Name] {
			return false
		}
		switch fun.Sel.Name {
		case "HideWindow", "Prepare", "Start", "StartDirectChild", "Run", "RunDirectChild", "CombinedOutput":
			return true
		}
	case *ast.Ident:
		if !imps.inProcessPkg {
			return false
		}
		switch fun.Name {
		case "HideWindow", "preparePlatform", "Prepare", "Start", "StartDirectChild", "Run", "RunDirectChild", "CombinedOutput":
			return true
		}
	}
	return false
}

// sysProcAttrField returns (cmdVar, field) for `cmdVar.SysProcAttr` (field="")
// or `cmdVar.SysProcAttr.<Field>` (field="<Field>").
func sysProcAttrField(expr ast.Expr) (string, string) {
	sel, ok := expr.(*ast.SelectorExpr)
	if !ok {
		return "", ""
	}
	if sel.Sel.Name == "SysProcAttr" {
		if ident, ok := sel.X.(*ast.Ident); ok {
			return ident.Name, ""
		}
		return "", ""
	}
	inner, ok := sel.X.(*ast.SelectorExpr)
	if !ok || inner.Sel.Name != "SysProcAttr" {
		return "", ""
	}
	if ident, ok := inner.X.(*ast.Ident); ok {
		return ident.Name, sel.Sel.Name
	}
	return "", ""
}

func exprSetsHideWindowTrue(expr ast.Expr) bool {
	found := false
	ast.Inspect(expr, func(node ast.Node) bool {
		kv, ok := node.(*ast.KeyValueExpr)
		if !ok {
			return true
		}
		key, ok := kv.Key.(*ast.Ident)
		val, okVal := kv.Value.(*ast.Ident)
		if ok && okVal && key.Name == "HideWindow" && val.Name == "true" {
			found = true
			return false
		}
		return true
	})
	return found
}

func exprContainsCreateNoWindow(expr ast.Expr, imps fileImports) bool {
	found := false
	ast.Inspect(expr, func(node ast.Node) bool {
		sel, ok := node.(*ast.SelectorExpr)
		if !ok {
			return true
		}
		if ident, ok := sel.X.(*ast.Ident); ok && imps.windowsNames[ident.Name] && sel.Sel.Name == "CREATE_NO_WINDOW" {
			found = true
			return false
		}
		return true
	})
	return found
}
