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
	"sort"
	"strconv"
	"strings"
	"testing"
	"testing/fstest"
)

const daemonProcessImportPath = "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/process"

// Strictly macOS/Linux-only files compiled without build tags whose exec calls
// are runtime-guarded to non-Windows OSes.
var nonWindowsOnlyFiles = map[string]string{
	"internal/linger/localtools/agent_browser_x11.go": "Linux X11 browser discovery and launch helpers",
	"internal/linger/localtools/cua_app_target.go":    "macOS osascript/ps/lsappinfo/mdls target discovery helpers",
	"internal/linger/localtools/cua_mac_apps.go":      "macOS osascript/open app visibility helpers",
	"internal/linger/localtools/cua_service.go":       "macOS CuaDriver.app launch and permission helpers",
}

// Every Windows-compiled function in apps/computer/local-daemon that calls
// exec.Command or exec.CommandContext must either call a process hiding helper
// (HideWindow, Prepare, Start, StartDirectChild, Run, RunDirectChild,
// CombinedOutput) or configure SysProcAttr with HideWindow: true and
// windows.CREATE_NO_WINDOW, unless explicitly listed below.
var allowedWindowsConsoleSpawns = map[string]string{
	// Interactive foreground and CLI passthrough launchers intentionally keep
	// the caller's console when run in a terminal and inherit the parent's
	// windowless console when invoked by the Daemon or Desktop.
	"cmd/linger-computer-launcher/main.go:runWithIO":            "CLI passthrough launcher keeps caller console for interactive commands",
	"cmd/linger-teamhub-launcher/main.go:run":                   "CLI passthrough launcher keeps caller console inside kill-on-close Job",
	"cmd/linger-pi-launcher/main.go:run":                        "CLI passthrough launcher keeps caller console inside kill-on-close Job",
	"internal/computercli/runtime_login.go:executeRuntimeLogin": "Interactive runtime sign-in intentionally uses process.PrepareForeground",

	// Visible GUI application and browser launches must not hide their GUI windows.
	"internal/platform/winupdate/apply_windows.go:launchDetached":               "Relaunches Electron GUI Linger.exe detached without hiding its main window",
	"internal/computercli/setup.go:openBrowser":                                 "Opens the user's visible browser (open/xdg-open on POSIX, GUI rundll32.exe on Windows)",
	"internal/linger/localtools/agent_browser_win.go:windowsAgentBrowserLaunch": "Launches the user's visible GUI browser window for Computer Use",
	"internal/linger/localtools/browser_pairing.go:launchChromeURL":             "Launches the user's visible Chrome GUI window for extension pairing",
	"internal/linger/localtools/native_browser.go:nativeBrowserFor":             "Launches a visible managed Chrome window via process.RunWindowed",
	"internal/linger/webaccess/headless.go:startHeadlessBrowser":                "Launches GUI-subsystem Chrome/Edge in --headless=new via process.RunWindowed",

	// Delegated builders whose sole callers enforce CREATE_NO_WINDOW + HideWindow.
	"internal/computercli/launcher.go:startDetachedDaemon":   "Builder closure passed to startDetached (CREATE_NEW_PROCESS_GROUP | CREATE_NO_WINDOW)",
	"internal/selfupdate/windows_stager.go:command":          "Builder passed to startInstaller (CREATE_NEW_PROCESS_GROUP | CREATE_NO_WINDOW)",
	"internal/runtimesetup/install.go:runAntigravityUpdater": "Passes cmd directly to runSetupCommand -> process.Run",
	"internal/runtimesetup/install.go:runOfficialInstaller":  "Passes cmd directly to runSetupCommand -> process.Run",
	"internal/linger/localtools/client.go:startClientWith":   "Passes cmd directly to run (process.Run or process.RunDirectChild)",

	// Cross-platform files with individual functions runtime-guarded to POSIX.
	"cmd/linger-computer-daemon/managed_tools.go:prepareManagedToolsEnvironment": "Returns early when runtime.GOOS == windows",
	"internal/selfupdate/stager.go:runInstaller":                                 "Unix bash ScriptStager; Windows uses WindowsStager",
	"internal/runtimesetup/oauth_flows.go:startAntigravityPTYOAuth":              "openPTY returns errPTYUnsupported on Windows before exec.CommandContext",
	"internal/linger/localtools/agent_browser.go:launchAgentSafari":              "macOS /usr/bin/open everyday browser helper",
	"internal/linger/localtools/agent_browser.go:lookupEverydayBrowserPID":       "macOS /bin/ps process discovery helper",
	"internal/linger/localtools/agent_browser.go:agentFirefoxOpen":               "macOS Firefox launch helper",
	"internal/linger/localtools/agent_chrome.go:agentChromeOpen":                 "macOS /usr/bin/open Chrome helper",
	"internal/linger/localtools/agent_chrome.go:agentChromePID":                  "macOS /bin/ps helper",
	"internal/linger/localtools/computer_permission.go:openURL":                  "macOS /usr/bin/open permission settings helper",
	"internal/linger/localtools/cua.go:frontmostPID":                             "macOS /usr/bin/lsappinfo helper",
	"internal/linger/localtools/cua.go:lsappPID":                                 "macOS /usr/bin/lsappinfo helper",
	"internal/linger/localtools/cua.go:setClipboard":                             "macOS /usr/bin/osascript pasteboard helper",
	"internal/linger/localtools/cua.go:readMacPasteboardChangeCount":             "macOS /usr/bin/osascript pasteboard helper",
	"internal/linger/localtools/cua.go:runMacOpen":                               "macOS /usr/bin/open helper",
	"internal/linger/localtools/focus.go:processCommand":                         "macOS /bin/ps helper",
}

var allowedDetachedProcessFlags = map[string]string{
	"internal/platform/winupdate/apply_windows.go:launchDetached": "Relaunches Electron GUI Linger.exe detached without a console",
}

func TestWindowsConsoleSpawnsAreHidden(t *testing.T) {
	violations, err := checkWindowsConsoleSpawns(
		os.DirFS("../.."),
		nonWindowsOnlyFiles,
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
	goodTree := fstest.MapFS{
		"internal/demo/good.go": &fstest.MapFile{Data: []byte(`package demo
import (
	"context"
	"os/exec"
	"syscall"
	"golang.org/x/sys/windows"
	proc "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/process"
)
func hiddenByHelper(ctx context.Context) {
	cmd := exec.CommandContext(ctx, "tool")
	proc.HideWindow(cmd)
	_ = cmd.Run()
}
func hiddenBySysProcAttr() {
	cmd := exec.Command("tool")
	cmd.SysProcAttr = &syscall.SysProcAttr{
		HideWindow: true,
		CreationFlags: windows.CREATE_NEW_PROCESS_GROUP | windows.CREATE_NO_WINDOW,
	}
	_ = cmd.Start()
}
func clearLegacy(cmd *exec.Cmd) {
	cmd.SysProcAttr.CreationFlags &^= windows.CREATE_NEW_CONSOLE | windows.DETACHED_PROCESS
}
`)},
		"internal/demo/ignored_unix.go": &fstest.MapFile{Data: []byte(`//go:build unix

package demo
import "os/exec"
func unixOnly() { _ = exec.Command("sh").Run() }
`)},
		"internal/demo/ignored_darwin.go": &fstest.MapFile{Data: []byte(`package demo
import "os/exec"
func darwinOnly() { _ = exec.Command("open").Run() }
`)},
		"internal/demo/ignored_buildtag.go": &fstest.MapFile{Data: []byte(`//go:build linux

package demo
import "os/exec"
func linuxOnly() { _ = exec.Command("sh").Run() }
`)},
	}

	if violations, err := checkWindowsConsoleSpawns(goodTree, nil, nil, nil); err != nil || len(violations) > 0 {
		t.Fatalf("expected valid files to pass, got err=%v violations=%v", err, violations)
	}

	badCases := map[string]string{
		"bare exec.Command": `package demo
import "os/exec"
func bad() { _ = exec.Command("tool").Run() }
`,
		"bare exec.CommandContext": `package demo
import (
	"context"
	"os/exec"
)
func bad(ctx context.Context) { _ = exec.CommandContext(ctx, "tool").Run() }
`,
		"defer HideWindow does not guard command": `package demo
import (
	"os/exec"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/process"
)
func bad() {
	cmd := exec.Command("tool")
	defer process.HideWindow(cmd)
	_ = cmd.Run()
}
`,
		"local HideWindow in another package cannot bypass": `package demo
import "os/exec"
func HideWindow(*exec.Cmd) {}
func bad() {
	cmd := exec.Command("tool")
	HideWindow(cmd)
	_ = cmd.Run()
}
`,
		"HideWindow without CREATE_NO_WINDOW": `package demo
import (
	"os/exec"
	"syscall"
)
func bad() {
	cmd := exec.Command("tool")
	cmd.SysProcAttr = &syscall.SysProcAttr{HideWindow: true}
	_ = cmd.Run()
}
`,
		"CREATE_NO_WINDOW without HideWindow": `package demo
import (
	"os/exec"
	"syscall"
	"golang.org/x/sys/windows"
)
func bad() {
	cmd := exec.Command("tool")
	cmd.SysProcAttr = &syscall.SysProcAttr{CreationFlags: windows.CREATE_NO_WINDOW}
	_ = cmd.Run()
}
`,
		"CREATE_NEW_CONSOLE forbidden": `package demo
import (
	"os/exec"
	"syscall"
	"golang.org/x/sys/windows"
)
func bad() {
	cmd := exec.Command("tool")
	cmd.SysProcAttr = &syscall.SysProcAttr{HideWindow: true, CreationFlags: windows.CREATE_SUSPENDED | windows.CREATE_NEW_CONSOLE}
	_ = cmd.Run()
}
`,
		"DETACHED_PROCESS forbidden": `package demo
import (
	"os/exec"
	"syscall"
	"golang.org/x/sys/windows"
)
func bad() {
	cmd := exec.Command("tool")
	cmd.SysProcAttr = &syscall.SysProcAttr{HideWindow: true, CreationFlags: windows.DETACHED_PROCESS}
	_ = cmd.Run()
}
`,
		"exec.Cmd composite literal": `package demo
import "os/exec"
func bad() { _ = (&exec.Cmd{Path: "tool"}).Run() }
`,
		"os.StartProcess": `package demo
import "os"
func bad() { _, _ = os.StartProcess("tool", nil, &os.ProcAttr{}) }
`,
		"syscall.StartProcess and ForkExec": `package demo
import "syscall"
func bad() {
	_, _, _ = syscall.StartProcess("tool", nil, nil)
	_, _ = syscall.ForkExec("tool", nil, nil)
}
`,
		"package-level exec.Command": `package demo
import "os/exec"
var globalCmd = exec.Command("tool")
`,
	}

	for name, body := range badCases {
		t.Run(name, func(t *testing.T) {
			tree := fstest.MapFS{"internal/demo/bad.go": &fstest.MapFile{Data: []byte(body)}}
			violations, err := checkWindowsConsoleSpawns(tree, nil, nil, nil)
			if err != nil {
				t.Fatal(err)
			}
			if len(violations) == 0 {
				t.Fatalf("expected guard violation for %q, got none", name)
			}
		})
	}
}

var hidingProcessHelpers = map[string]bool{
	"HideWindow":       true,
	"Prepare":          true,
	"Start":            true,
	"StartDirectChild": true,
	"Run":              true,
	"RunDirectChild":   true,
	"CombinedOutput":   true,
}

func checkWindowsConsoleSpawns(
	root fs.FS,
	posixFiles map[string]string,
	allowlist map[string]string,
	detachedAllowlist map[string]string,
) ([]string, error) {
	buildCtx := build.Default
	buildCtx.GOOS = "windows"
	buildCtx.GOARCH = "amd64"
	buildCtx.CgoEnabled = false
	buildCtx.JoinPath = path.Join
	buildCtx.OpenFile = func(p string) (io.ReadCloser, error) {
		return root.Open(strings.TrimPrefix(path.Clean(strings.ReplaceAll(p, "\\", "/")), "/"))
	}

	fset := token.NewFileSet()
	var violations []string
	seenPosixFiles := map[string]bool{}
	seenAllowlist := map[string]bool{}
	seenDetached := map[string]bool{}

	err := fs.WalkDir(root, ".", func(rel string, d fs.DirEntry, walkErr error) error {
		if walkErr != nil {
			return walkErr
		}
		if d.IsDir() {
			name := d.Name()
			if rel != "." && (strings.HasPrefix(name, ".") || name == "vendor" || name == "node_modules") {
				return fs.SkipDir
			}
			return nil
		}
		if !strings.HasSuffix(rel, ".go") || strings.HasSuffix(rel, "_test.go") {
			return nil
		}
		matched, err := buildCtx.MatchFile(path.Dir(rel), path.Base(rel))
		if err != nil {
			return fmt.Errorf("match build constraints for %s: %w", rel, err)
		}
		if !matched {
			return nil
		}

		src, err := fs.ReadFile(root, rel)
		if err != nil {
			return err
		}
		file, err := parser.ParseFile(fset, rel, src, 0)
		if err != nil {
			return fmt.Errorf("parse %s: %w", rel, err)
		}

		imports := parseGuardImports(file)
		inProcessPkg := strings.HasPrefix(rel, "internal/process/") && file.Name.Name == "process"
		_, isPosixOnly := posixFiles[rel]
		fileHasExecCmd := false

		// File-wide check for low-level process launchers, forbidden console
		// flags, and package-level exec.Command calls.
		var stack []ast.Node
		ast.Inspect(file, func(n ast.Node) bool {
			if n == nil {
				stack = stack[:len(stack)-1]
				return false
			}
			switch node := n.(type) {
			case *ast.CallExpr:
				switch {
				case imports.isCall(node, "os/exec", "Command", "CommandContext"):
					fileHasExecCmd = true
					if !isPosixOnly && enclosingFuncName(stack) == "" {
						violations = append(violations, fmt.Sprintf("%s: package-level os/exec.Command* call is not hidden for Windows", fset.Position(node.Pos())))
					}
				case imports.isCall(node, "os", "StartProcess"),
					imports.isCall(node, "syscall", "StartProcess", "ForkExec"):
					violations = append(violations, fmt.Sprintf("%s: low-level process launch bypasses Windows console hiding", fset.Position(node.Pos())))
				}
			case *ast.CompositeLit:
				if imports.isType(node.Type, "os/exec", "Cmd") {
					violations = append(violations, fmt.Sprintf("%s: exec.Cmd composite literal bypasses Windows console hiding", fset.Position(node.Pos())))
				}
			case *ast.SelectorExpr:
				if (node.Sel.Name == "CREATE_NEW_CONSOLE" || node.Sel.Name == "DETACHED_PROCESS") &&
					(imports.isPkg(node.X, "golang.org/x/sys/windows") || imports.isPkg(node.X, "syscall")) &&
					!inBitClearAssignmentRHS(stack, node) {
					key := rel + ":" + enclosingFuncName(stack)
					if node.Sel.Name == "DETACHED_PROCESS" {
						if _, ok := detachedAllowlist[key]; ok {
							seenDetached[key] = true
							break
						}
					}
					violations = append(violations, fmt.Sprintf("%s (%s): forbidden %s; use windows.CREATE_NO_WINDOW", key, fset.Position(node.Pos()), node.Sel.Name))
				}
			}
			stack = append(stack, n)
			return true
		})

		if isPosixOnly {
			seenPosixFiles[rel] = true
			if !fileHasExecCmd {
				violations = append(violations, fmt.Sprintf("%s: stale nonWindowsOnlyFiles entry (no os/exec.Command* call)", rel))
			}
			return nil
		}

		for _, fn := range collectTopLevelFunctions(file) {
			cmdPositions := findExecCommandPositions(fn.body, imports)
			if len(cmdPositions) == 0 {
				continue
			}
			key := rel + ":" + fn.name
			if functionHidesConsole(fn.body, imports, inProcessPkg) {
				continue
			}
			if _, allowed := allowlist[key]; allowed {
				seenAllowlist[key] = true
				continue
			}
			violations = append(violations, fmt.Sprintf("%s (%s): os/exec.Command* without process.HideWindow/Prepare/Start/Run or HideWindow+CREATE_NO_WINDOW", key, fset.Position(cmdPositions[0])))
		}
		return nil
	})
	if err != nil {
		return nil, err
	}

	for rel := range posixFiles {
		if !seenPosixFiles[rel] {
			violations = append(violations, fmt.Sprintf("%s: stale nonWindowsOnlyFiles entry (file not found or excluded)", rel))
		}
	}
	for key := range allowlist {
		if !seenAllowlist[key] {
			violations = append(violations, fmt.Sprintf("%s: stale allowedWindowsConsoleSpawns entry", key))
		}
	}
	for key := range detachedAllowlist {
		if !seenDetached[key] {
			violations = append(violations, fmt.Sprintf("%s: stale allowedDetachedProcessFlags entry", key))
		}
	}
	sort.Strings(violations)
	return violations, nil
}

func findExecCommandPositions(body *ast.BlockStmt, imports guardImports) []token.Pos {
	var positions []token.Pos
	ast.Inspect(body, func(n ast.Node) bool {
		if call, ok := n.(*ast.CallExpr); ok && imports.isCall(call, "os/exec", "Command", "CommandContext") {
			positions = append(positions, call.Pos())
		}
		return true
	})
	return positions
}

func functionHidesConsole(body *ast.BlockStmt, imports guardImports, inProcessPkg bool) bool {
	hasHelper := false
	hasHideWindowTrue := false
	hasHideWindowFalse := false
	hasCreateNoWindow := false

	var stack []ast.Node
	ast.Inspect(body, func(n ast.Node) bool {
		if n == nil {
			stack = stack[:len(stack)-1]
			return false
		}
		// Deferred calls execute after the function returns, never before spawn.
		if _, isDefer := n.(*ast.DeferStmt); isDefer {
			return false
		}
		switch node := n.(type) {
		case *ast.CallExpr:
			if isHidingHelperCall(node, imports, inProcessPkg) {
				hasHelper = true
			}
		case *ast.KeyValueExpr:
			if key, ok := node.Key.(*ast.Ident); ok && key.Name == "HideWindow" {
				if val, ok := node.Value.(*ast.Ident); ok {
					switch val.Name {
					case "true":
						hasHideWindowTrue = true
					case "false":
						hasHideWindowFalse = true
					}
				}
			}
		case *ast.AssignStmt:
			if node.Tok == token.ASSIGN && len(node.Lhs) == 1 && len(node.Rhs) == 1 {
				if sel, ok := node.Lhs[0].(*ast.SelectorExpr); ok && sel.Sel.Name == "HideWindow" {
					if val, ok := node.Rhs[0].(*ast.Ident); ok {
						switch val.Name {
						case "true":
							hasHideWindowTrue = true
						case "false":
							hasHideWindowFalse = true
						}
					}
				}
			}
		case *ast.SelectorExpr:
			if node.Sel.Name == "CREATE_NO_WINDOW" &&
				(imports.isPkg(node.X, "golang.org/x/sys/windows") || imports.isPkg(node.X, "syscall")) &&
				!inBitClearAssignmentRHS(stack, node) {
				hasCreateNoWindow = true
			}
		}
		stack = append(stack, n)
		return true
	})

	return hasHelper || (hasHideWindowTrue && !hasHideWindowFalse && hasCreateNoWindow)
}

func isHidingHelperCall(call *ast.CallExpr, imports guardImports, inProcessPkg bool) bool {
	switch fn := call.Fun.(type) {
	case *ast.SelectorExpr:
		return imports.isPkg(fn.X, daemonProcessImportPath) && hidingProcessHelpers[fn.Sel.Name]
	case *ast.Ident:
		return (inProcessPkg || imports.dot[daemonProcessImportPath]) && hidingProcessHelpers[fn.Name]
	default:
		return false
	}
}

type topLevelFunction struct {
	name string
	body *ast.BlockStmt
}

func collectTopLevelFunctions(file *ast.File) []topLevelFunction {
	var fns []topLevelFunction
	for _, decl := range file.Decls {
		switch d := decl.(type) {
		case *ast.FuncDecl:
			if d.Body != nil {
				fns = append(fns, topLevelFunction{name: d.Name.Name, body: d.Body})
			}
		case *ast.GenDecl:
			if d.Tok != token.VAR {
				continue
			}
			for _, spec := range d.Specs {
				vs, ok := spec.(*ast.ValueSpec)
				if !ok {
					continue
				}
				for idx, val := range vs.Values {
					lit, ok := val.(*ast.FuncLit)
					if ok && lit.Body != nil && idx < len(vs.Names) {
						fns = append(fns, topLevelFunction{name: vs.Names[idx].Name, body: lit.Body})
					}
				}
			}
		}
	}
	return fns
}

func enclosingFuncName(ancestors []ast.Node) string {
	for idx := len(ancestors) - 1; idx >= 0; idx-- {
		switch node := ancestors[idx].(type) {
		case *ast.FuncDecl:
			return node.Name.Name
		case *ast.FuncLit:
			if idx > 0 {
				if vs, ok := ancestors[idx-1].(*ast.ValueSpec); ok {
					for i, val := range vs.Values {
						if val == node && i < len(vs.Names) {
							return vs.Names[i].Name
						}
					}
				}
			}
		}
	}
	return ""
}

type guardImports struct {
	aliases map[string]map[string]bool
	dot     map[string]bool
}

func parseGuardImports(file *ast.File) guardImports {
	info := guardImports{
		aliases: map[string]map[string]bool{},
		dot:     map[string]bool{},
	}
	for _, spec := range file.Imports {
		importPath, err := strconv.Unquote(spec.Path.Value)
		if err != nil {
			continue
		}
		if spec.Name != nil {
			switch spec.Name.Name {
			case "_":
				continue
			case ".":
				info.dot[importPath] = true
				continue
			default:
				if info.aliases[importPath] == nil {
					info.aliases[importPath] = map[string]bool{}
				}
				info.aliases[importPath][spec.Name.Name] = true
				continue
			}
		}
		if info.aliases[importPath] == nil {
			info.aliases[importPath] = map[string]bool{}
		}
		info.aliases[importPath][path.Base(importPath)] = true
	}
	return info
}

func (i guardImports) isPkg(expr ast.Expr, importPath string) bool {
	ident, ok := expr.(*ast.Ident)
	return ok && i.aliases[importPath][ident.Name]
}

func (i guardImports) isCall(call *ast.CallExpr, importPath string, names ...string) bool {
	return i.matches(call.Fun, importPath, names...)
}

func (i guardImports) isType(expr ast.Expr, importPath string, names ...string) bool {
	return i.matches(expr, importPath, names...)
}

func (i guardImports) matches(expr ast.Expr, importPath string, names ...string) bool {
	switch fn := expr.(type) {
	case *ast.SelectorExpr:
		if !i.isPkg(fn.X, importPath) {
			return false
		}
		for _, name := range names {
			if fn.Sel.Name == name {
				return true
			}
		}
	case *ast.Ident:
		if !i.dot[importPath] {
			return false
		}
		for _, name := range names {
			if fn.Name == name {
				return true
			}
		}
	}
	return false
}

func inBitClearAssignmentRHS(ancestors []ast.Node, target ast.Node) bool {
	cur := target
	for idx := len(ancestors) - 1; idx >= 0; idx-- {
		switch parent := ancestors[idx].(type) {
		case *ast.ParenExpr:
			cur = parent
		case *ast.BinaryExpr:
			if parent.Op != token.OR {
				return false
			}
			cur = parent
		case *ast.AssignStmt:
			if parent.Tok != token.AND_NOT_ASSIGN {
				return false
			}
			for _, rhs := range parent.Rhs {
				if rhs == cur {
					return true
				}
			}
			return false
		default:
			return false
		}
	}
	return false
}
