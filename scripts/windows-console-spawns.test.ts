import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";

import ts from "typescript";
import { describe, expect, it } from "vitest";

const repository = path.resolve(import.meta.dirname, "..");

// The desktop, its installer, node services, voice runtime, CLI helpers, and
// native supervisor have no console on Windows. A console program they start
// without windowsHide opens a visible window; polling loops would keep flashing
// console windows.
const roots = [
  "apps/desktop/src",
  "apps/linger-installer/src",
  "apps/node-services/src",
  "apps/voice-runtime/src",
  "apps/teamhub-cli/src",
  "apps/computer/tools",
  "packages/local-installation/src",
  "packages/service-kit/src",
];
const scripts = [
  "apps/node-services/scripts/dev-supervisor.ts",
  "scripts/prepare-local-computer-release.mjs",
  "scripts/replace-process.mjs",
  "scripts/with-local-env.mjs",
  "scripts/source-native.mjs",
];

// Files that never start a process on Windows.
const posixOnlyFiles = new Set([
  "apps/desktop/src/main/imsg-rpc.ts",
  "apps/desktop/src/main/imsg-runtime.ts",
  "apps/desktop/src/main/mac-permissions.ts",
  "apps/desktop/src/main/macos-relaunch.ts",
  "apps/desktop/src/main/open-url.ts",
  "apps/desktop/src/main/shell-env.ts",
  "apps/linger-installer/src/server/platform.ts",
]);

interface SpawnAllowance {
  readonly count: number;
  readonly reason: string;
}

// Per-function exemptions for mixed-platform files that still guard their
// Windows background spawns in the same file.
const allowedUnguardedCalls: Readonly<Record<string, SpawnAllowance>> = {
  "apps/desktop/src/main/embedded-computer-use.ts:installedDriver": {
    count: 1,
    reason: "macOS-only /usr/bin/codesign verification",
  },
  "apps/desktop/src/main/updater.ts:untar": {
    count: 1,
    reason: "macOS-only /usr/bin/tar extraction",
  },
  "apps/desktop/src/main/updater.ts:#runSetup": {
    count: 1,
    reason: "Launches visible NSIS GUI installer (/update /relaunch)",
  },
  "apps/desktop/src/main/updater.ts:#swapCrossVolume": {
    count: 1,
    reason: "macOS-only /usr/bin/ditto cross-volume bundle copy",
  },
};

const CHILD_PROCESS_APIS = new Set([
  "spawn",
  "spawnSync",
  "execFile",
  "execFileSync",
  "exec",
  "execSync",
  "fork",
]);

const CHILD_PROCESS_MODULES = new Set(["child_process", "node:child_process"]);
const UTIL_MODULES = new Set(["util", "node:util"]);

function walkSources(relativeDir: string): string[] {
  const results: string[] = [];
  const fullDir = path.join(repository, relativeDir);
  for (const entry of readdirSync(fullDir, { withFileTypes: true })) {
    const relativePath = `${relativeDir}/${entry.name}`;
    if (entry.isDirectory()) {
      results.push(...walkSources(relativePath));
      continue;
    }
    if (
      /\.(?:ts|mts|mjs|js)$/.test(entry.name) &&
      !/\.(?:test|spec)\.(?:ts|mts|mjs|js)$/.test(entry.name) &&
      !/\.d\.m?ts$/.test(entry.name)
    ) {
      results.push(relativePath);
    }
  }
  return results;
}

function collectSources(): string[] {
  const files = [...scripts];
  for (const root of roots) files.push(...walkSources(root));
  return files.sort();
}

function scriptKindFor(filePath: string): ts.ScriptKind {
  if (filePath.endsWith(".mjs") || filePath.endsWith(".js"))
    return ts.ScriptKind.JS;
  return ts.ScriptKind.TS;
}

function unwrapExpression(expr: ts.Expression): ts.Expression {
  let current = expr;
  for (;;) {
    if (ts.isParenthesizedExpression(current)) current = current.expression;
    else if (ts.isAsExpression(current)) current = current.expression;
    else if (ts.isTypeAssertionExpression(current))
      current = current.expression;
    else if (ts.isSatisfiesExpression(current)) current = current.expression;
    else if (ts.isNonNullExpression(current)) current = current.expression;
    else return current;
  }
}

function isChildProcessModuleLoad(expr: ts.Expression): boolean {
  let current = unwrapExpression(expr);
  if (ts.isAwaitExpression(current))
    current = unwrapExpression(current.expression);
  if (!ts.isCallExpression(current) || current.arguments.length !== 1)
    return false;
  const arg = unwrapExpression(current.arguments[0]!);
  if (!ts.isStringLiteralLike(arg) || !CHILD_PROCESS_MODULES.has(arg.text))
    return false;
  if (current.expression.kind === ts.SyntaxKind.ImportKeyword) return true;
  return (
    ts.isIdentifier(current.expression) && current.expression.text === "require"
  );
}

interface BindingTable {
  readonly direct: Map<string, string>;
  readonly namespaces: Set<string>;
  readonly promisifyNames: Set<string>;
  readonly privateFields: Map<string, string>;
}

function resolveSpawnKind(
  expr: ts.Expression,
  bindings: BindingTable,
): string | undefined {
  const unwrapped = unwrapExpression(expr);
  if (ts.isIdentifier(unwrapped)) {
    return bindings.direct.get(unwrapped.text);
  }
  if (ts.isPropertyAccessExpression(unwrapped)) {
    if (
      CHILD_PROCESS_APIS.has(unwrapped.name.text) &&
      isChildProcessModuleLoad(unwrapped.expression)
    ) {
      return unwrapped.name.text;
    }
    if (
      ts.isIdentifier(unwrapped.expression) &&
      bindings.namespaces.has(unwrapped.expression.text) &&
      CHILD_PROCESS_APIS.has(unwrapped.name.text)
    ) {
      return unwrapped.name.text;
    }
    if (
      unwrapped.expression.kind === ts.SyntaxKind.ThisKeyword &&
      ts.isPrivateIdentifier(unwrapped.name)
    ) {
      return bindings.privateFields.get(unwrapped.name.text);
    }
  }
  if (
    ts.isBinaryExpression(unwrapped) &&
    (unwrapped.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken ||
      unwrapped.operatorToken.kind === ts.SyntaxKind.BarBarToken)
  ) {
    return (
      resolveSpawnKind(unwrapped.right, bindings) ??
      resolveSpawnKind(unwrapped.left, bindings)
    );
  }
  if (ts.isCallExpression(unwrapped)) {
    const callee = unwrapExpression(unwrapped.expression);
    if (
      ts.isIdentifier(callee) &&
      bindings.promisifyNames.has(callee.text) &&
      unwrapped.arguments.length >= 1
    ) {
      return resolveSpawnKind(unwrapped.arguments[0]!, bindings);
    }
  }
  return undefined;
}

// Evaluates object literal properties in source order so a trailing spread
// (`{ windowsHide: true, ...options }`) or a dynamic expression
// (`{ windowsHide: options.windowsHide ?? true }`) cannot weaken hiding.
function objectEnforcesWindowsHideTrue(
  literal: ts.ObjectLiteralExpression,
): boolean {
  let effective = false;
  for (const prop of literal.properties) {
    if (ts.isSpreadAssignment(prop)) {
      effective = false;
      continue;
    }
    if (ts.isShorthandPropertyAssignment(prop)) {
      if (prop.name.text === "windowsHide") effective = false;
      continue;
    }
    if (!ts.isPropertyAssignment(prop)) continue;
    const name =
      ts.isIdentifier(prop.name) || ts.isStringLiteral(prop.name)
        ? prop.name.text
        : undefined;
    if (name === "windowsHide") {
      effective =
        unwrapExpression(prop.initializer).kind === ts.SyntaxKind.TrueKeyword;
    }
  }
  return effective;
}

function callSetsWindowsHideTrue(call: ts.CallExpression): boolean {
  for (const arg of call.arguments) {
    const unwrapped = unwrapExpression(arg);
    if (
      ts.isObjectLiteralExpression(unwrapped) &&
      objectEnforcesWindowsHideTrue(unwrapped)
    ) {
      return true;
    }
  }
  return false;
}

function enclosingName(node: ts.Node): string {
  let current: ts.Node | undefined = node.parent;
  while (current) {
    if (ts.isMethodDeclaration(current) && current.name) {
      if (
        ts.isIdentifier(current.name) ||
        ts.isPrivateIdentifier(current.name) ||
        ts.isStringLiteral(current.name)
      ) {
        return current.name.text;
      }
    }
    if (ts.isFunctionDeclaration(current) && current.name) {
      return current.name.text;
    }
    if (
      ts.isVariableDeclaration(current) &&
      ts.isIdentifier(current.name) &&
      current.initializer &&
      (ts.isArrowFunction(current.initializer) ||
        ts.isFunctionExpression(current.initializer))
    ) {
      return current.name.text;
    }
    current = current.parent;
  }
  return "<top-level>";
}

function splitCallArguments(rawArgs: string): string[] {
  const args: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < rawArgs.length; i++) {
    const ch = rawArgs[i];
    if (ch === "(") depth++;
    else if (ch === ")") depth--;
    else if (ch === "," && depth === 0) {
      args.push(rawArgs.slice(start, i).trim());
      start = i + 1;
    }
  }
  args.push(rawArgs.slice(start).trim());
  return args;
}

function extractStringLiteralPayload(node: ts.Node): string | undefined {
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
    return node.text;
  }
  if (ts.isTemplateExpression(node)) {
    let combined = node.head.text;
    for (const span of node.templateSpans) {
      combined += `__TEMPLATE_EXPR__${span.literal.text}`;
    }
    return combined;
  }
  return undefined;
}

function inspectWin32CreateProcessCalls(
  filePath: string,
  sourceFile: ts.SourceFile,
): string[] {
  const violations: string[] = [];
  const pattern = /(?<!extern\s+bool\s+)\b(CreateProcess(?:AsUser)?W)\s*\(/g;

  function visitStrings(node: ts.Node) {
    const raw = extractStringLiteralPayload(node);
    if (raw && raw.includes("CreateProcess")) {
      // Strip C# single-line comments inside embedded scripts before parsing calls.
      const text = raw.replace(/\/\/[^\n]*/g, "");
      for (const match of text.matchAll(pattern)) {
        const fnName = match[1]!;
        const openParen = match.index + match[0].length - 1;
        let depth = 0;
        let closeParen = openParen;
        for (; closeParen < text.length; closeParen++) {
          if (text[closeParen] === "(") depth++;
          else if (text[closeParen] === ")" && --depth === 0) break;
        }
        const args = splitCallArguments(text.slice(openParen + 1, closeParen));
        // CreateProcessAsUserW takes dwCreationFlags as arg index 6; CreateProcessW at index 5.
        const flagsIndex = fnName === "CreateProcessAsUserW" ? 6 : 5;
        const flagsArg = args[flagsIndex] ?? "";
        if (!/\bCREATE_NO_WINDOW\b/.test(flagsArg)) {
          violations.push(
            `${filePath}: Win32 ${fnName} dwCreationFlags (${flagsArg || "<missing>"}) missing CREATE_NO_WINDOW`,
          );
        }
        if (/\b(?:CREATE_NEW_CONSOLE|DETACHED_PROCESS)\b/.test(flagsArg)) {
          violations.push(
            `${filePath}: Win32 ${fnName} dwCreationFlags (${flagsArg}) combines conflicting console flags`,
          );
        }
      }
      // Still traverse template span expressions for nested string literals.
      if (ts.isTemplateExpression(node)) {
        for (const span of node.templateSpans) visitStrings(span.expression);
      }
      return;
    }
    ts.forEachChild(node, visitStrings);
  }

  visitStrings(sourceFile);
  return violations;
}

function cloneBindings(bindings: BindingTable): BindingTable {
  return {
    direct: new Map(bindings.direct),
    namespaces: new Set(bindings.namespaces),
    promisifyNames: new Set(bindings.promisifyNames),
    privateFields: new Map(bindings.privateFields),
  };
}

function shadowName(bindings: BindingTable, name: string) {
  bindings.direct.delete(name);
  bindings.namespaces.delete(name);
  bindings.promisifyNames.delete(name);
}

function collectBoundNames(name: ts.BindingName, out: Set<string>) {
  if (ts.isIdentifier(name)) {
    out.add(name.text);
    return;
  }
  for (const element of name.elements) {
    if (ts.isBindingElement(element)) collectBoundNames(element.name, out);
  }
}

function shadowBindingName(bindings: BindingTable, name: ts.BindingName) {
  const names = new Set<string>();
  collectBoundNames(name, names);
  for (const bound of names) shadowName(bindings, bound);
}

interface InspectResult {
  readonly importsChildProcess: boolean;
  readonly checked: number;
  readonly unguarded: Array<{
    readonly key: string;
    readonly line: number;
    readonly kind: string;
  }>;
  readonly win32Violations: string[];
}

function inspectSource(filePath: string, text: string): InspectResult {
  if (!text.includes("child_process") && !text.includes("CreateProcess")) {
    return {
      importsChildProcess: false,
      checked: 0,
      unguarded: [],
      win32Violations: [],
    };
  }
  const sourceFile = ts.createSourceFile(
    filePath,
    text,
    ts.ScriptTarget.Latest,
    true,
    scriptKindFor(filePath),
  );

  const rootScope: BindingTable = {
    direct: new Map(),
    namespaces: new Set(),
    promisifyNames: new Set(),
    privateFields: new Map(),
  };
  let importsChildProcess = false;

  function applyVariableDeclaration(
    decl: ts.VariableDeclaration,
    scope: BindingTable,
  ) {
    shadowBindingName(scope, decl.name);
    if (!decl.initializer) return;
    if (isChildProcessModuleLoad(decl.initializer)) {
      importsChildProcess = true;
      if (ts.isIdentifier(decl.name)) {
        scope.namespaces.add(decl.name.text);
      } else if (ts.isObjectBindingPattern(decl.name)) {
        for (const element of decl.name.elements) {
          if (!ts.isIdentifier(element.name)) continue;
          const imported =
            element.propertyName && ts.isIdentifier(element.propertyName)
              ? element.propertyName.text
              : element.name.text;
          if (CHILD_PROCESS_APIS.has(imported)) {
            scope.direct.set(element.name.text, imported);
          }
        }
      }
      return;
    }
    if (ts.isIdentifier(decl.name)) {
      const kind = resolveSpawnKind(decl.initializer, scope);
      if (kind) scope.direct.set(decl.name.text, kind);
    }
  }

  // Pass 1: collect module-level imports and top-level aliases so hoisted
  // functions can reference top-level bindings declared later in the file.
  for (const stmt of sourceFile.statements) {
    if (
      ts.isImportDeclaration(stmt) &&
      ts.isStringLiteral(stmt.moduleSpecifier)
    ) {
      const mod = stmt.moduleSpecifier.text;
      const clause = stmt.importClause;
      if (CHILD_PROCESS_MODULES.has(mod) && clause && !clause.isTypeOnly) {
        importsChildProcess = true;
        if (clause.name) rootScope.namespaces.add(clause.name.text);
        if (clause.namedBindings) {
          if (ts.isNamespaceImport(clause.namedBindings)) {
            rootScope.namespaces.add(clause.namedBindings.name.text);
          } else if (ts.isNamedImports(clause.namedBindings)) {
            for (const element of clause.namedBindings.elements) {
              if (element.isTypeOnly) continue;
              const imported = element.propertyName?.text ?? element.name.text;
              if (CHILD_PROCESS_APIS.has(imported)) {
                rootScope.direct.set(element.name.text, imported);
              }
            }
          }
        }
      } else if (UTIL_MODULES.has(mod) && clause && !clause.isTypeOnly) {
        if (clause.namedBindings && ts.isNamedImports(clause.namedBindings)) {
          for (const element of clause.namedBindings.elements) {
            if (element.isTypeOnly) continue;
            const imported = element.propertyName?.text ?? element.name.text;
            if (imported === "promisify")
              rootScope.promisifyNames.add(element.name.text);
          }
        }
      }
    } else if (ts.isFunctionDeclaration(stmt) && stmt.name) {
      shadowName(rootScope, stmt.name.text);
    }
  }
  for (const stmt of sourceFile.statements) {
    if (ts.isVariableStatement(stmt)) {
      for (const decl of stmt.declarationList.declarations) {
        applyVariableDeclaration(decl, rootScope);
      }
    }
  }

  // Pass 2: walk every lexical scope in order so local aliases never leak
  // across functions/blocks and local declarations shadow outer bindings.
  let checked = 0;
  const unguarded: Array<{ key: string; line: number; kind: string }> = [];

  function shadowHoistedFunctions(
    statements: ts.NodeArray<ts.Statement>,
    scope: BindingTable,
  ) {
    for (const stmt of statements) {
      if (ts.isFunctionDeclaration(stmt) && stmt.name) {
        shadowName(scope, stmt.name.text);
      }
    }
  }

  function collectClassPrivateFields(
    cls: ts.ClassLikeDeclaration,
    scope: BindingTable,
  ) {
    for (const member of cls.members) {
      if (
        ts.isPropertyDeclaration(member) &&
        ts.isPrivateIdentifier(member.name) &&
        member.initializer
      ) {
        const kind = resolveSpawnKind(member.initializer, scope);
        if (kind) scope.privateFields.set(member.name.text, kind);
      } else if (ts.isConstructorDeclaration(member) && member.body) {
        const ctorScope = cloneBindings(scope);
        for (const param of member.parameters)
          shadowBindingName(ctorScope, param.name);
        const scanCtor = (node: ts.Node) => {
          if (
            ts.isBinaryExpression(node) &&
            node.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
            ts.isPropertyAccessExpression(node.left) &&
            node.left.expression.kind === ts.SyntaxKind.ThisKeyword &&
            ts.isPrivateIdentifier(node.left.name)
          ) {
            const kind = resolveSpawnKind(node.right, ctorScope);
            if (kind) scope.privateFields.set(node.left.name.text, kind);
          }
          ts.forEachChild(node, scanCtor);
        };
        scanCtor(member.body);
      }
    }
  }

  function visit(node: ts.Node, scope: BindingTable) {
    if (ts.isBlock(node) || ts.isModuleBlock(node)) {
      const blockScope = cloneBindings(scope);
      shadowHoistedFunctions(node.statements, blockScope);
      for (const stmt of node.statements) visit(stmt, blockScope);
      return;
    }
    if (ts.isCaseClause(node) || ts.isDefaultClause(node)) {
      const clauseScope = cloneBindings(scope);
      shadowHoistedFunctions(node.statements, clauseScope);
      if (ts.isCaseClause(node)) visit(node.expression, scope);
      for (const stmt of node.statements) visit(stmt, clauseScope);
      return;
    }
    if (ts.isClassLike(node)) {
      const classScope = cloneBindings(scope);
      if (node.name) shadowName(classScope, node.name.text);
      collectClassPrivateFields(node, classScope);
      ts.forEachChild(node, (child) => visit(child, classScope));
      return;
    }
    if (ts.isFunctionLike(node)) {
      const fnScope = cloneBindings(scope);
      if (
        (ts.isFunctionExpression(node) || ts.isFunctionDeclaration(node)) &&
        node.name
      ) {
        shadowName(fnScope, node.name.text);
      }
      for (const param of node.parameters) {
        if (param.initializer) visit(param.initializer, fnScope);
        shadowBindingName(fnScope, param.name);
      }
      if (node.body) visit(node.body, fnScope);
      return;
    }
    if (ts.isCatchClause(node)) {
      const catchScope = cloneBindings(scope);
      if (node.variableDeclaration) {
        shadowBindingName(catchScope, node.variableDeclaration.name);
      }
      visit(node.block, catchScope);
      return;
    }
    if (
      ts.isForStatement(node) ||
      ts.isForInStatement(node) ||
      ts.isForOfStatement(node)
    ) {
      const loopScope = cloneBindings(scope);
      ts.forEachChild(node, (child) => visit(child, loopScope));
      return;
    }
    if (ts.isVariableDeclaration(node)) {
      if (node.initializer) visit(node.initializer, scope);
      applyVariableDeclaration(node, scope);
      return;
    }
    if (ts.isCallExpression(node)) {
      if (isChildProcessModuleLoad(node)) importsChildProcess = true;
      const kind = resolveSpawnKind(node.expression, scope);
      if (kind) {
        checked++;
        if (!callSetsWindowsHideTrue(node)) {
          const { line } = sourceFile.getLineAndCharacterOfPosition(
            node.getStart(sourceFile),
          );
          unguarded.push({
            key: `${filePath}:${enclosingName(node)}`,
            line: line + 1,
            kind,
          });
        }
      }
    }
    ts.forEachChild(node, (child) => visit(child, scope));
  }

  for (const stmt of sourceFile.statements) {
    visit(stmt, rootScope);
  }

  const win32Violations = inspectWin32CreateProcessCalls(filePath, sourceFile);
  return { importsChildProcess, checked, unguarded, win32Violations };
}

describe("Windows console spawn guard", () => {
  it("starts every Windows child process without a console window", () => {
    const violations: string[] = [];
    const seenPosixFiles = new Set<string>();
    const unguardedCounts = new Map<string, number>();
    let checked = 0;

    for (const file of collectSources()) {
      const text = readFileSync(path.join(repository, file), "utf8");
      const result = inspectSource(file, text);

      if (posixOnlyFiles.has(file)) {
        seenPosixFiles.add(file);
        if (!result.importsChildProcess) {
          violations.push(
            `${file}: stale posixOnlyFiles entry (does not import child_process)`,
          );
        }
        continue;
      }

      checked += result.checked;
      violations.push(...result.win32Violations);

      for (const item of result.unguarded) {
        unguardedCounts.set(item.key, (unguardedCounts.get(item.key) ?? 0) + 1);
        if (!(item.key in allowedUnguardedCalls)) {
          violations.push(
            `${item.key}:${item.line}: ${item.kind}() missing windowsHide: true`,
          );
        }
      }
    }

    for (const file of posixOnlyFiles) {
      if (!seenPosixFiles.has(file)) {
        violations.push(
          `${file}: stale posixOnlyFiles entry (file not scanned)`,
        );
      }
    }

    for (const [key, allow] of Object.entries(allowedUnguardedCalls)) {
      const found = unguardedCounts.get(key) ?? 0;
      if (found !== allow.count) {
        violations.push(
          `${key}: unguarded call count=${found}, allowlist expects ${allow.count} (${allow.reason})`,
        );
      }
    }

    expect(checked).toBeGreaterThan(35);
    expect(violations).toEqual([]);
  });

  it("catches unhidden spawns, option overrides, dynamic imports, and conflicting Win32 flags", () => {
    const badSnippets: Record<string, string> = {
      spawn: `import { spawn } from "node:child_process"; export function f() { spawn("ffmpeg", []); }`,
      spawnFalse: `import { spawn } from "node:child_process"; export function f() { spawn("ffmpeg", [], { windowsHide: false }); }`,
      spreadAfterHide: `import { spawn } from "node:child_process"; export function f(options: Record<string, unknown>) { spawn("ffmpeg", [], { windowsHide: true, ...options }); }`,
      nullishDefault: `import { spawn } from "node:child_process"; export function f(options: { windowsHide?: boolean }) { spawn("ffmpeg", [], { windowsHide: options.windowsHide ?? true }); }`,
      exec: `import { exec } from "node:child_process"; export function f() { exec("dir"); }`,
      execSync: `import { execSync } from "node:child_process"; export function f() { execSync("dir"); }`,
      fork: `import { fork } from "node:child_process"; export function f() { fork("worker.js"); }`,
      aliasedFallback: `import { spawn as spawnProcess } from "node:child_process"; export function f(o: { spawn?: typeof spawnProcess }) { const run = o.spawn ?? spawnProcess; run("tool", []); }`,
      namespaceImport: `import * as cp from "node:child_process"; export function f() { cp.execFile("tool", []); }`,
      promisified: `import { execFile } from "node:child_process"; import { promisify } from "node:util"; const runFile = promisify(execFile); export async function f() { await runFile("tool", []); }`,
      inlinePromisify: `import { execFile } from "node:child_process"; import { promisify } from "node:util"; export async function f() { await promisify(execFile)("tool", []); }`,
      privateField: `import { spawn } from "node:child_process"; class Runner { #spawn = spawn; run() { this.#spawn("tool", []); } }`,
      dynamicImportDestructured: `export async function f() { const { spawn } = await import("node:child_process"); spawn("tool", []); }`,
      dynamicImportInline: `export async function f() { (await import("node:child_process")).spawn("tool", []); }`,
      inlineRequire: `export function f() { require("node:child_process").spawn("tool", []); }`,
    };

    for (const [name, snippet] of Object.entries(badSnippets)) {
      const result = inspectSource(`synthetic/${name}.ts`, snippet);
      expect(result.unguarded.length, `${name} should fail`).toBe(1);
    }

    const badWin32Missing = inspectSource(
      "synthetic/win32-missing.ts",
      `export const s = \`CreateProcessAsUserW(tok, null, cmd, IntPtr.Zero, IntPtr.Zero, true, CREATE_SUSPENDED, IntPtr.Zero, null, ref si, out pi);\`;`,
    );
    expect(badWin32Missing.win32Violations.length).toBe(1);

    const badWin32Conflict = inspectSource(
      "synthetic/win32-conflict.ts",
      `export const s = \`CreateProcessAsUserW(tok, null, cmd, IntPtr.Zero, IntPtr.Zero, true, CREATE_NEW_CONSOLE | CREATE_SUSPENDED | CREATE_NO_WINDOW, IntPtr.Zero, null, ref si, out pi);\`;`,
    );
    expect(badWin32Conflict.win32Violations.length).toBe(1);

    const goodSnippet = `
      import { execFile, spawn } from "node:child_process";
      import { promisify } from "node:util";
      const runFile = promisify(execFile);
      // spawn("commented-out");
      // CreateProcessW(null, cmd, IntPtr.Zero, IntPtr.Zero, false, 0, IntPtr.Zero, null, ref si, out pi);
      export async function ok(opts: Record<string, unknown>) {
        const match = /abc/.exec("abc");
        const localRun = promisify(execFile);
        spawn("ffmpeg", [], { ...opts, stdio: "pipe", windowsHide: true });
        await runFile("tool", [], { windowsHide: true });
        await localRun("tool", [], { windowsHide: true });
        return match;
      }
      export function unrelatedSibling() {
        const localRun = () => 1;
        function runFile() { return 2; }
        return localRun() + runFile();
      }
      declare function leakedAlias(): number;
      export function leakCheck() {
        return leakedAlias();
      }
      export async function aliasOwner() {
        const leakedAlias = promisify(execFile);
        await leakedAlias("tool", [], { windowsHide: true });
      }
    `;
    const goodResult = inspectSource("synthetic/good.ts", goodSnippet);
    expect(goodResult.checked).toBe(4);
    expect(goodResult.unguarded).toEqual([]);
    expect(goodResult.win32Violations).toEqual([]);
  });
});
