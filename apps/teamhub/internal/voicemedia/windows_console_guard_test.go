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
	"slices"
	"sort"
	"strconv"
	"strings"
	"testing"
	"testing/fstest"
)

func TestWindowsConsoleSpawnsAreHidden(t *testing.T) {
	for _, rootDir := range []string{"../../cmd", "../../internal"} {
		violations, err := checkTeamHubWindowsConsoleSpawns(os.DirFS(rootDir), path.Base(rootDir))
		if err != nil {
			t.Fatal(err)
		}
		if len(violations) > 0 {
			t.Fatalf("TeamHub Windows console spawn guard violations under %s:\n%s", path.Base(rootDir), strings.Join(violations, "\n"))
		}
	}
}

func TestWindowsConsoleGuardCatchesViolations(t *testing.T) {
	makeFile := func(body string) *fstest.MapFile {
		return &fstest.MapFile{Data: []byte(body)}
	}

	violationCases := map[string]fstest.MapFS{
		"bare exec.Command": {
			"voicemedia/bad.go": makeFile(`package voicemedia
import "os/exec"
func run() error { return exec.Command("ffmpeg").Run() }
`),
		},
		"bare exec.CommandContext": {
			"voicemedia/bad.go": makeFile(`package voicemedia
import (
	"context"
	"os/exec"
)
func run(ctx context.Context) error {
	cmd := exec.CommandContext(ctx, "ffmpeg")
	return cmd.Run()
}
`),
		},
		"aliased os/exec import": {
			"voicemedia/bad.go": makeFile(`package voicemedia
import osexec "os/exec"
func run() error { return osexec.Command("ffmpeg").Run() }
`),
		},
		"exec.Cmd literal": {
			"voicemedia/bad.go": makeFile(`package voicemedia
import "os/exec"
func run() error {
	cmd := &exec.Cmd{Path: "ffmpeg"}
	return cmd.Run()
}
`),
		},
		"os.StartProcess": {
			"voicemedia/bad.go": makeFile(`package voicemedia
import "os"
func run() (*os.Process, error) { return os.StartProcess("ffmpeg", nil, &os.ProcAttr{}) }
`),
		},
		"CREATE_NEW_CONSOLE forbidden": {
			"voicemedia/bad_windows.go": makeFile(`//go:build windows
package voicemedia
import (
	"os/exec"
	"syscall"
	"golang.org/x/sys/windows"
)
func run() error {
	cmd := exec.Command("ffmpeg")
	cmd.SysProcAttr = &syscall.SysProcAttr{HideWindow: true, CreationFlags: windows.CREATE_NEW_CONSOLE}
	return cmd.Run()
}
`),
		},
		"CREATE_NEW_CONSOLE ORed with CREATE_SUSPENDED forbidden": {
			"voicemedia/bad_windows.go": makeFile(`//go:build windows
package voicemedia
import (
	"os/exec"
	"syscall"
	"golang.org/x/sys/windows"
)
func run() error {
	cmd := exec.Command("ffmpeg")
	cmd.SysProcAttr = &syscall.SysProcAttr{HideWindow: true, CreationFlags: windows.CREATE_SUSPENDED | windows.CREATE_NEW_CONSOLE}
	return cmd.Run()
}
`),
		},
		"DETACHED_PROCESS forbidden": {
			"voicemedia/bad_windows.go": makeFile(`//go:build windows
package voicemedia
import (
	"os/exec"
	"syscall"
	"golang.org/x/sys/windows"
)
func run() error {
	cmd := exec.Command("ffmpeg")
	cmd.SysProcAttr = &syscall.SysProcAttr{HideWindow: true, CreationFlags: windows.DETACHED_PROCESS}
	return cmd.Run()
}
`),
		},
		"reassignment drops protection on second command": {
			"voicemedia/bad.go": makeFile(`package voicemedia
import "os/exec"
func run() error {
	cmd := exec.Command("first")
	hideCommandWindow(cmd)
	cmd = exec.Command("second")
	return cmd.Run()
}
`),
		},
		"hiding after execution does not protect launch": {
			"voicemedia/bad.go": makeFile(`package voicemedia
import "os/exec"
func run() error {
	cmd := exec.Command("ffmpeg")
	err := cmd.Run()
	hideCommandWindow(cmd)
	return err
}
`),
		},
		"shadowed closure parameter does not hide outer command": {
			"voicemedia/bad.go": makeFile(`package voicemedia
import "os/exec"
func run() error {
	cmd := exec.Command("ffmpeg")
	fn := func(cmd *exec.Cmd) { hideCommandWindow(cmd) }
	_ = fn
	return cmd.Run()
}
`),
		},
		"untagged _unix.go compiles on Windows and is checked": {
			"voicemedia/bad_unix.go": makeFile(`package voicemedia
import "os/exec"
func run() error { return exec.Command("ffmpeg").Run() }
`),
		},
	}

	for name, tree := range violationCases {
		violations, err := checkTeamHubWindowsConsoleSpawns(tree, "internal")
		if err != nil {
			t.Fatalf("%s: unexpected error: %v", name, err)
		}
		if len(violations) == 0 {
			t.Fatalf("%s: expected guard violation, got none", name)
		}
	}

	valid := fstest.MapFS{
		"voicemedia/command.go": makeFile(`package voicemedia
import (
	"context"
	"os/exec"
)
func newCommandContext(ctx context.Context, name string, args ...string) *exec.Cmd {
	cmd := exec.CommandContext(ctx, name, args...)
	hideCommandWindow(cmd)
	return cmd
}
`),
		"voicemedia/command_windows.go": makeFile(`//go:build windows
package voicemedia
import (
	"os/exec"
	"syscall"
	"golang.org/x/sys/windows"
)
func hideCommandWindow(cmd *exec.Cmd) {
	if cmd.SysProcAttr == nil {
		cmd.SysProcAttr = new(syscall.SysProcAttr)
	}
	cmd.SysProcAttr.HideWindow = true
	cmd.SysProcAttr.CreationFlags &^= windows.CREATE_NEW_CONSOLE | windows.DETACHED_PROCESS
	cmd.SysProcAttr.CreationFlags |= windows.CREATE_NO_WINDOW
}
`),
		"voicemedia/unix_only_unix.go": makeFile(`//go:build unix
package voicemedia
import "os/exec"
func run() error { return exec.Command("/bin/true").Run() }
`),
		"voicemedia/command_test.go": makeFile(`package voicemedia
import "os/exec"
func run() error { return exec.Command("ffmpeg").Run() }
`),
	}
	if violations, err := checkTeamHubWindowsConsoleSpawns(valid, "internal"); err != nil || len(violations) > 0 {
		t.Fatalf("valid patterns reported violations=%v err=%v", violations, err)
	}
}

func teamHubCompiledOnWindows(root fs.FS, relPath string) (bool, error) {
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

type teamHubImports struct {
	execNames    map[string]bool
	osNames      map[string]bool
	syscallNames map[string]bool
	windowsNames map[string]bool
}

type teamHubCmdInstance struct {
	pos            token.Pos
	guarded        bool
	hasHideAttr    bool
	hasNoWindowBit bool
	executed       bool
}

type teamHubCmdBinding struct {
	active []*teamHubCmdInstance
}

type teamHubCmdScope struct {
	vars          map[string]*teamHubCmdBinding
	funcBoundary  bool
	canGuardOuter bool
}

type teamHubFlowChecker struct {
	fset       *token.FileSet
	key        string
	imps       teamHubImports
	violations *[]string
	scopes     []*teamHubCmdScope
	allCmds    []*teamHubCmdInstance
}

func checkTeamHubWindowsConsoleSpawns(root fs.FS, prefix string) ([]string, error) {
	var violations []string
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
		matched, err := teamHubCompiledOnWindows(root, rel)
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
		fullPath := path.Join(prefix, rel)
		parsed, err := parser.ParseFile(fset, fullPath, src, 0)
		if err != nil {
			return err
		}

		imps := teamHubImports{
			execNames:    map[string]bool{},
			osNames:      map[string]bool{},
			syscallNames: map[string]bool{},
			windowsNames: map[string]bool{},
		}
		for _, spec := range parsed.Imports {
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
			}
		}

		for _, decl := range parsed.Decls {
			switch d := decl.(type) {
			case *ast.FuncDecl:
				if d.Body == nil {
					continue
				}
				fc := &teamHubFlowChecker{fset: fset, key: fullPath + ":" + d.Name.Name, imps: imps, violations: &violations}
				fc.pushScope(true, false)
				fc.bindFields(d.Recv)
				if d.Type != nil {
					fc.bindFields(d.Type.Params)
					fc.bindFields(d.Type.Results)
				}
				fc.walkBlock(d.Body)
				fc.popScope()
				fc.finalize()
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
						fc := &teamHubFlowChecker{fset: fset, key: fullPath + ":" + name, imps: imps, violations: &violations}
						fc.pushScope(true, false)
						fc.walkExpr(value, false)
						fc.popScope()
						fc.finalize()
					}
				}
			}
		}
		return nil
	})
	if err != nil {
		return nil, err
	}
	sort.Strings(violations)
	return violations, nil
}

func (fc *teamHubFlowChecker) finalize() {
	for _, inst := range fc.allCmds {
		if !inst.guarded {
			*fc.violations = append(*fc.violations, fmt.Sprintf("%s (%s): unguarded exec.Command must hide Windows console with CREATE_NO_WINDOW", fc.key, fc.fset.Position(inst.pos)))
		}
	}
}

func (fc *teamHubFlowChecker) pushScope(funcBoundary, canGuardOuter bool) {
	fc.scopes = append(fc.scopes, &teamHubCmdScope{
		vars:          map[string]*teamHubCmdBinding{},
		funcBoundary:  funcBoundary,
		canGuardOuter: canGuardOuter,
	})
}

func (fc *teamHubFlowChecker) popScope() {
	fc.scopes = fc.scopes[:len(fc.scopes)-1]
}

func (fc *teamHubFlowChecker) bindFields(list *ast.FieldList) {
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

func (fc *teamHubFlowChecker) declareVar(name string, active []*teamHubCmdInstance) {
	if name == "" || name == "_" {
		return
	}
	fc.scopes[len(fc.scopes)-1].vars[name] = &teamHubCmdBinding{active: active}
}

func (fc *teamHubFlowChecker) lookup(name string) (*teamHubCmdBinding, bool) {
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

func (fc *teamHubFlowChecker) snapshotBindings() map[*teamHubCmdBinding][]*teamHubCmdInstance {
	snap := map[*teamHubCmdBinding][]*teamHubCmdInstance{}
	for _, scope := range fc.scopes {
		for _, b := range scope.vars {
			snap[b] = slices.Clone(b.active)
		}
	}
	return snap
}

func (fc *teamHubFlowChecker) walkBlock(block *ast.BlockStmt) {
	if block == nil {
		return
	}
	fc.pushScope(false, true)
	for _, stmt := range block.List {
		fc.walkStmt(stmt)
	}
	fc.popScope()
}

func (fc *teamHubFlowChecker) walkStmt(stmt ast.Stmt) {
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
					var active []*teamHubCmdInstance
					if i < len(vs.Values) {
						if call, ok := fc.asExecCommandCall(vs.Values[i]); ok {
							for _, arg := range call.Args {
								fc.walkExpr(arg, false)
							}
							inst := &teamHubCmdInstance{pos: call.Pos()}
							fc.allCmds = append(fc.allCmds, inst)
							active = []*teamHubCmdInstance{inst}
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
	case *ast.LabeledStmt:
		fc.walkStmt(s.Stmt)
	case *ast.IfStmt:
		fc.pushScope(false, true)
		fc.walkStmt(s.Init)
		fc.walkExpr(s.Cond, false)
		base := fc.snapshotBindings()
		var branches []map[*teamHubCmdBinding][]*teamHubCmdInstance
		fc.walkBlock(s.Body)
		branches = append(branches, fc.snapshotBindings())
		if s.Else != nil {
			for b, active := range base {
				b.active = slices.Clone(active)
			}
			fc.walkStmt(s.Else)
			branches = append(branches, fc.snapshotBindings())
		}
		for b, pre := range base {
			var merged []*teamHubCmdInstance
			seen := map[*teamHubCmdInstance]bool{}
			add := func(items []*teamHubCmdInstance) {
				for _, item := range items {
					if !seen[item] {
						seen[item] = true
						merged = append(merged, item)
					}
				}
			}
			if s.Else == nil {
				add(pre)
			}
			for _, br := range branches {
				add(br[b])
			}
			b.active = merged
		}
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

func (fc *teamHubFlowChecker) walkClauseList(body *ast.BlockStmt) {
	if body == nil {
		return
	}
	base := fc.snapshotBindings()
	var branches []map[*teamHubCmdBinding][]*teamHubCmdInstance
	hasDefault := false
	for _, stmt := range body.List {
		for b, active := range base {
			b.active = slices.Clone(active)
		}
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
		for b, pre := range base {
			var merged []*teamHubCmdInstance
			seen := map[*teamHubCmdInstance]bool{}
			add := func(items []*teamHubCmdInstance) {
				for _, item := range items {
					if !seen[item] {
						seen[item] = true
						merged = append(merged, item)
					}
				}
			}
			if !hasDefault {
				add(pre)
			}
			for _, br := range branches {
				add(br[b])
			}
			b.active = merged
		}
	}
}

func (fc *teamHubFlowChecker) walkAssign(s *ast.AssignStmt) {
	if len(s.Lhs) == 1 && len(s.Rhs) == 1 {
		if call, ok := fc.asExecCommandCall(s.Rhs[0]); ok {
			for _, arg := range call.Args {
				fc.walkExpr(arg, false)
			}
			if ident, ok := s.Lhs[0].(*ast.Ident); ok && ident.Name != "_" {
				inst := &teamHubCmdInstance{pos: call.Pos()}
				fc.allCmds = append(fc.allCmds, inst)
				if s.Tok == token.DEFINE {
					fc.declareVar(ident.Name, []*teamHubCmdInstance{inst})
				} else if b, _ := fc.lookup(ident.Name); b != nil {
					b.active = []*teamHubCmdInstance{inst}
				} else {
					fc.declareVar(ident.Name, []*teamHubCmdInstance{inst})
				}
				return
			}
			*fc.violations = append(*fc.violations, fmt.Sprintf("%s (%s): unguarded exec.Command must hide Windows console with CREATE_NO_WINDOW", fc.key, fc.fset.Position(call.Pos())))
			return
		}
		if cmdVar, field := teamHubSysProcAttrField(s.Lhs[0]); cmdVar != "" {
			fc.walkExpr(s.Rhs[0], s.Tok == token.AND_NOT_ASSIGN)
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

func (fc *teamHubFlowChecker) applySysProcAttrAssign(b *teamHubCmdBinding, field string, tok token.Token, rhs ast.Expr) {
	for _, inst := range b.active {
		if inst.executed {
			continue
		}
		switch field {
		case "":
			inst.hasHideAttr = teamHubExprSetsHideWindowTrue(rhs)
			inst.hasNoWindowBit = teamHubExprContainsCreateNoWindow(rhs, fc.imps.windowsNames)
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
			hasNoWin := teamHubExprContainsCreateNoWindow(rhs, fc.imps.windowsNames)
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

func (fc *teamHubFlowChecker) walkExpr(expr ast.Expr, inBitClearRHS bool) {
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
		if ident, ok := e.X.(*ast.Ident); ok && fc.imps.windowsNames[ident.Name] {
			if (e.Sel.Name == "CREATE_NEW_CONSOLE" || e.Sel.Name == "DETACHED_PROCESS") && !inBitClearRHS {
				*fc.violations = append(*fc.violations, fmt.Sprintf("%s (%s): forbidden windows.%s; use windows.CREATE_NO_WINDOW", fc.key, fc.fset.Position(e.Pos()), e.Sel.Name))
			}
		}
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
		fc.walkFuncLit(e, false)
	case *ast.IndexExpr:
		fc.walkExpr(e.X, false)
		fc.walkExpr(e.Index, false)
	case *ast.SliceExpr:
		fc.walkExpr(e.X, false)
		fc.walkExpr(e.Low, false)
		fc.walkExpr(e.High, false)
		fc.walkExpr(e.Max, false)
	case *ast.TypeAssertExpr:
		fc.walkExpr(e.X, false)
	}
}

func (fc *teamHubFlowChecker) walkFuncLit(lit *ast.FuncLit, invoked bool) {
	fc.pushScope(true, invoked)
	if lit.Type != nil {
		fc.bindFields(lit.Type.Params)
		fc.bindFields(lit.Type.Results)
	}
	fc.walkBlock(lit.Body)
	fc.popScope()
}

func (fc *teamHubFlowChecker) walkCall(call *ast.CallExpr, inGoStmt bool) {
	if call == nil {
		return
	}
	if lit, ok := call.Fun.(*ast.FuncLit); ok {
		for _, arg := range call.Args {
			fc.walkExpr(arg, false)
		}
		fc.walkFuncLit(lit, inGoStmt || len(call.Args) == 0)
		return
	}
	if ident, ok := call.Fun.(*ast.Ident); ok && ident.Name == "hideCommandWindow" && len(call.Args) == 1 {
		if cmdCall, ok := fc.asExecCommandCall(call.Args[0]); ok {
			for _, arg := range cmdCall.Args {
				fc.walkExpr(arg, false)
			}
			return
		}
		if argIdent, ok := call.Args[0].(*ast.Ident); ok {
			if b, canGuard := fc.lookup(argIdent.Name); b != nil && canGuard {
				for _, inst := range b.active {
					if !inst.executed {
						inst.guarded = true
					}
				}
				return
			}
		}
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
				for _, arg := range call.Args {
					fc.walkExpr(arg, false)
				}
				*fc.violations = append(*fc.violations, fmt.Sprintf("%s (%s): unguarded %s.%s must hide Windows console with CREATE_NO_WINDOW", fc.key, fc.fset.Position(call.Pos()), ident.Name, sel.Sel.Name))
				return
			}
		}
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
	fc.walkExpr(call.Fun, false)
	for _, arg := range call.Args {
		fc.walkExpr(arg, false)
	}
}

func (fc *teamHubFlowChecker) asExecCommandCall(expr ast.Expr) (*ast.CallExpr, bool) {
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

func teamHubSysProcAttrField(expr ast.Expr) (string, string) {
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

func teamHubExprSetsHideWindowTrue(expr ast.Expr) bool {
	found := false
	ast.Inspect(expr, func(node ast.Node) bool {
		kv, ok := node.(*ast.KeyValueExpr)
		if !ok {
			return true
		}
		k, okK := kv.Key.(*ast.Ident)
		v, okV := kv.Value.(*ast.Ident)
		if okK && okV && k.Name == "HideWindow" && v.Name == "true" {
			found = true
			return false
		}
		return true
	})
	return found
}

func teamHubExprContainsCreateNoWindow(expr ast.Expr, windowsNames map[string]bool) bool {
	found := false
	ast.Inspect(expr, func(node ast.Node) bool {
		sel, ok := node.(*ast.SelectorExpr)
		if !ok {
			return true
		}
		if ident, ok := sel.X.(*ast.Ident); ok && windowsNames[ident.Name] && sel.Sel.Name == "CREATE_NO_WINDOW" {
			found = true
			return false
		}
		return true
	})
	return found
}
