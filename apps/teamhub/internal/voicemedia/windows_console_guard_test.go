package voicemedia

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

const (
	allowedTeamHubCommandFile = "internal/voicemedia/command.go"
	allowedTeamHubClearFile   = "internal/voicemedia/command_windows.go"
)

func TestWindowsConsoleSpawnsAreHidden(t *testing.T) {
	violations, err := checkTeamHubWindowsConsoleSpawns(os.DirFS("../.."))
	if err != nil {
		t.Fatal(err)
	}
	if len(violations) > 0 {
		t.Fatalf("Windows console spawn guard violations:\n%s", strings.Join(violations, "\n"))
	}
}

func TestWindowsConsoleGuardCatchesViolations(t *testing.T) {
	baseFiles := func() fstest.MapFS {
		return fstest.MapFS{
			allowedTeamHubCommandFile: &fstest.MapFile{Data: []byte(`package voicemedia
import (
	"context"
	"os/exec"
)
func newCommandContext(ctx context.Context, name string, args ...string) *exec.Cmd {
	cmd := exec.CommandContext(ctx, name, args...)
	hideCommandWindow(cmd)
	return cmd
}
`)},
			allowedTeamHubClearFile: &fstest.MapFile{Data: []byte(`//go:build windows

package voicemedia
import (
	"os/exec"
	"syscall"
	"golang.org/x/sys/windows"
)
func hideCommandWindow(cmd *exec.Cmd) {
	cmd.SysProcAttr = &syscall.SysProcAttr{HideWindow: true}
	cmd.SysProcAttr.CreationFlags &^= windows.CREATE_NEW_CONSOLE | windows.DETACHED_PROCESS
	cmd.SysProcAttr.CreationFlags |= windows.CREATE_NO_WINDOW
}
`)},
			"internal/voicemedia/ignored_linux.go": &fstest.MapFile{Data: []byte(`package voicemedia
import "os/exec"
func linuxOnly() { _ = exec.Command("ffmpeg").Run() }
`)},
			"internal/voicemedia/ignored_unix.go": &fstest.MapFile{Data: []byte(`//go:build unix

package voicemedia
import "os/exec"
func unixOnly() { _ = exec.Command("ffmpeg").Run() }
`)},
		}
	}

	if violations, err := checkTeamHubWindowsConsoleSpawns(baseFiles()); err != nil || len(violations) > 0 {
		t.Fatalf("expected valid layout to pass, got err=%v violations=%v", err, violations)
	}

	badCases := map[string]struct {
		file string
		body string
	}{
		"other package cannot bypass with local hideCommandWindow": {
			file: "internal/other/tool.go",
			body: `package other
import "os/exec"
func hideCommandWindow(*exec.Cmd) {}
func bad() {
	cmd := exec.Command("ffmpeg")
	hideCommandWindow(cmd)
	_ = cmd.Run()
}
`,
		},
		"exec.CommandContext outside command.go": {
			file: "internal/voicemedia/extra.go",
			body: `package voicemedia
import (
	"context"
	"os/exec"
)
func bad(ctx context.Context) { _ = exec.CommandContext(ctx, "ffmpeg").Run() }
`,
		},
		"exec.Cmd composite literal": {
			file: "internal/other/literal.go",
			body: `package other
import "os/exec"
func bad() { _ = (&exec.Cmd{Path: "ffmpeg"}).Run() }
`,
		},
		"os.StartProcess": {
			file: "internal/other/start.go",
			body: `package other
import "os"
func bad() { _, _ = os.StartProcess("ffmpeg", nil, &os.ProcAttr{}) }
`,
		},
		"syscall.StartProcess and ForkExec": {
			file: "internal/other/sys.go",
			body: `package other
import "syscall"
func bad() {
	_, _, _ = syscall.StartProcess("ffmpeg", nil, nil)
	_, _ = syscall.ForkExec("ffmpeg", nil, nil)
}
`,
		},
		"CREATE_NEW_CONSOLE forbidden": {
			file: "internal/other/flags.go",
			body: `package other
import (
	"syscall"
	"golang.org/x/sys/windows"
)
func bad() *syscall.SysProcAttr {
	return &syscall.SysProcAttr{HideWindow: true, CreationFlags: windows.CREATE_SUSPENDED | windows.CREATE_NEW_CONSOLE}
}
`,
		},
		"DETACHED_PROCESS forbidden": {
			file: "internal/other/detached.go",
			body: `package other
import (
	"syscall"
	"golang.org/x/sys/windows"
)
func bad() *syscall.SysProcAttr {
	return &syscall.SysProcAttr{CreationFlags: windows.DETACHED_PROCESS}
}
`,
		},
	}

	for name, tc := range badCases {
		t.Run(name, func(t *testing.T) {
			tree := baseFiles()
			tree[tc.file] = &fstest.MapFile{Data: []byte(tc.body)}
			violations, err := checkTeamHubWindowsConsoleSpawns(tree)
			if err != nil {
				t.Fatal(err)
			}
			if len(violations) == 0 {
				t.Fatalf("expected guard violation for %q, got none", name)
			}
		})
	}
}

func checkTeamHubWindowsConsoleSpawns(root fs.FS) ([]string, error) {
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
	allowedCommandCount := 0

	err := fs.WalkDir(root, ".", func(rel string, d fs.DirEntry, walkErr error) error {
		if walkErr != nil {
			return walkErr
		}
		if d.IsDir() {
			name := d.Name()
			if rel != "." && (strings.HasPrefix(name, ".") || name == "vendor" || name == "node_modules" || name == "tests") {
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

		imports := teamHubFileImports(file)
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
					if rel == allowedTeamHubCommandFile {
						allowedCommandCount++
					} else {
						violations = append(violations, fmt.Sprintf("%s: route os/exec command through internal/voicemedia/command.go", fset.Position(node.Pos())))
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
					(imports.isPkg(node.X, "golang.org/x/sys/windows") || imports.isPkg(node.X, "syscall")) {
					if rel != allowedTeamHubClearFile || !inBitClearAssignmentRHS(stack, node) {
						violations = append(violations, fmt.Sprintf("%s: forbidden %s; use windows.CREATE_NO_WINDOW", fset.Position(node.Pos()), node.Sel.Name))
					}
				}
			}
			stack = append(stack, n)
			return true
		})
		return nil
	})
	if err != nil {
		return nil, err
	}
	if allowedCommandCount != 1 {
		violations = append(violations, fmt.Sprintf("%s: expected 1 os/exec.Command* call, found %d", allowedTeamHubCommandFile, allowedCommandCount))
	}
	sort.Strings(violations)
	return violations, nil
}

type teamHubImports struct {
	aliases map[string]map[string]bool
	dot     map[string]bool
}

func teamHubFileImports(file *ast.File) teamHubImports {
	info := teamHubImports{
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

func (i teamHubImports) isPkg(expr ast.Expr, importPath string) bool {
	ident, ok := expr.(*ast.Ident)
	return ok && i.aliases[importPath][ident.Name]
}

func (i teamHubImports) isCall(call *ast.CallExpr, importPath string, names ...string) bool {
	return i.matchesIdentOrSelector(call.Fun, importPath, names...)
}

func (i teamHubImports) isType(expr ast.Expr, importPath string, names ...string) bool {
	return i.matchesIdentOrSelector(expr, importPath, names...)
}

func (i teamHubImports) matchesIdentOrSelector(expr ast.Expr, importPath string, names ...string) bool {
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
	// Check whether target sits on the RHS of an `&^=` assignment, with only
	// bitwise-OR / parenthesized expressions in between.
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
