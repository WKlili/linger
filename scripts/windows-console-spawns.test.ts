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
  shadowed: ReadonlySet<string> = new Set(),
): string | undefined {
  const unwrapped = unwrapExpression(expr);
  if (ts.isIdentifier(unwrapped)) {
    if (shadowed.has(unwrapped.text)) return undefined;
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
      !shadowed.has(unwrapped.expression.text) &&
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
      resolveSpawnKind(unwrapped.right, bindings, shadowed) ??
      resolveSpawnKind(unwrapped.left, bindings, shadowed)
    );
  }
  if (ts.isCallExpression(unwrapped)) {
    const callee = unwrapExpression(unwrapped.expression);
    if (
      ts.isIdentifier(callee) &&
      !shadowed.has(callee.text) &&
      bindings.promisifyNames.has(callee.text) &&
      unwrapped.arguments.length >= 1
    ) {
      return resolveSpawnKind(unwrapped.arguments[0]!, bindings, shadowed);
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

function inspectWin32CreateProcessCalls(
  filePath: string,
  text: string,
): string[] {
  const violations: string[] = [];
  const pattern = /(?<!extern\s+bool\s+)\b(CreateProcess(?:AsUser)?W)\s*\(/g;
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
  return violations;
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

  const bindings: BindingTable = {
    direct: new Map(),
    namespaces: new Set(),
    promisifyNames: new Set(),
    privateFields: new Map(),
  };
  let importsChildProcess = false;

  // Pass 1: collect static/dynamic child_process and util.promisify imports/requires.
  function collectImports(node: ts.Node) {
    if (
      ts.isImportDeclaration(node) &&
      ts.isStringLiteral(node.moduleSpecifier)
    ) {
      const mod = node.moduleSpecifier.text;
      const clause = node.importClause;
      if (CHILD_PROCESS_MODULES.has(mod) && clause && !clause.isTypeOnly) {
        importsChildProcess = true;
        if (clause.name) bindings.namespaces.add(clause.name.text);
        if (clause.namedBindings) {
          if (ts.isNamespaceImport(clause.namedBindings)) {
            bindings.namespaces.add(clause.namedBindings.name.text);
          } else if (ts.isNamedImports(clause.namedBindings)) {
            for (const element of clause.namedBindings.elements) {
              if (element.isTypeOnly) continue;
              const imported = element.propertyName?.text ?? element.name.text;
              if (CHILD_PROCESS_APIS.has(imported)) {
                bindings.direct.set(element.name.text, imported);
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
              bindings.promisifyNames.add(element.name.text);
          }
        }
      }
    }
    if (
      ts.isVariableDeclaration(node) &&
      node.initializer &&
      isChildProcessModuleLoad(node.initializer)
    ) {
      importsChildProcess = true;
      if (ts.isIdentifier(node.name)) {
        bindings.namespaces.add(node.name.text);
      } else if (ts.isObjectBindingPattern(node.name)) {
        for (const element of node.name.elements) {
          if (!ts.isIdentifier(element.name)) continue;
          const imported =
            element.propertyName && ts.isIdentifier(element.propertyName)
              ? element.propertyName.text
              : element.name.text;
          if (CHILD_PROCESS_APIS.has(imported)) {
            bindings.direct.set(element.name.text, imported);
          }
        }
      }
    }
    ts.forEachChild(node, collectImports);
  }
  collectImports(sourceFile);

  // Pass 2: track local aliases, promisify wrappers, and private field defaults.
  function collectAliases(node: ts.Node) {
    if (
      ts.isVariableDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      node.initializer
    ) {
      const kind = resolveSpawnKind(node.initializer, bindings);
      if (kind) bindings.direct.set(node.name.text, kind);
    }
    if (
      ts.isPropertyDeclaration(node) &&
      ts.isPrivateIdentifier(node.name) &&
      node.initializer
    ) {
      const kind = resolveSpawnKind(node.initializer, bindings);
      if (kind) bindings.privateFields.set(node.name.text, kind);
    }
    if (
      ts.isBinaryExpression(node) &&
      node.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
      ts.isPropertyAccessExpression(node.left) &&
      node.left.expression.kind === ts.SyntaxKind.ThisKeyword &&
      ts.isPrivateIdentifier(node.left.name)
    ) {
      const kind = resolveSpawnKind(node.right, bindings);
      if (kind) bindings.privateFields.set(node.left.name.text, kind);
    }
    ts.forEachChild(node, collectAliases);
  }
  collectAliases(sourceFile);

  // Pass 3: inspect every child-process invocation while respecting shadowed parameter names.
  let checked = 0;
  const unguarded: Array<{ key: string; line: number; kind: string }> = [];
  function collectBoundNames(name: ts.BindingName, out: Set<string>) {
    if (ts.isIdentifier(name)) {
      out.add(name.text);
      return;
    }
    for (const element of name.elements) {
      if (ts.isBindingElement(element)) collectBoundNames(element.name, out);
    }
  }
  function visitCalls(node: ts.Node, shadowed: ReadonlySet<string>) {
    let nextShadowed = shadowed;
    if (ts.isFunctionLike(node) && node.parameters.length > 0) {
      const extended = new Set(shadowed);
      for (const param of node.parameters)
        collectBoundNames(param.name, extended);
      nextShadowed = extended;
    }
    if (ts.isCallExpression(node)) {
      const kind = resolveSpawnKind(node.expression, bindings, nextShadowed);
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
    ts.forEachChild(node, (child) => visitCalls(child, nextShadowed));
  }
  visitCalls(sourceFile, new Set());

  const win32Violations = inspectWin32CreateProcessCalls(filePath, text);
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
      export async function ok(opts: Record<string, unknown>) {
        const match = /abc/.exec("abc");
        spawn("ffmpeg", [], { ...opts, stdio: "pipe", windowsHide: true });
        await runFile("tool", [], { windowsHide: true });
        return match;
      }
    `;
    const goodResult = inspectSource("synthetic/good.ts", goodSnippet);
    expect(goodResult.checked).toBe(2);
    expect(goodResult.unguarded).toEqual([]);
    expect(goodResult.win32Violations).toEqual([]);
  });
});
