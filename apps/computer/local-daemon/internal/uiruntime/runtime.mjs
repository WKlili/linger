"use strict";
// The trusted wrapper only exchanges JSON strings with the guest realm.
const version = process.versions.node.split(".").map(Number);
if (version[0] < 26 || (version[0] === 26 && version[1] < 5)) {
  throw new Error("UI runtime requires Node 26.5 or newer");
}
import { readFile } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
const limits = JSON.parse(process.argv[2] ?? process.argv[1]);
const engineBase = pathToFileURL(limits.engineDirectory + path.sep);
const { QuickJS, Intrinsics } = await import(
  new URL("dist/index.js", engineBase)
);
const wasm = await WebAssembly.compile(
  await readFile(new URL("quickjs.wasm", engineBase)),
);
// Only this wrapper owns the protocol pipes. Neither VM receives host I/O,
// module loaders, native extensions, callbacks, or a shared memory object.
const wasi = () => ({ fd_write: () => 8, fd_fdstat_get: () => 8 });
let deadline = Infinity;
const options = {
  wasm,
  wasi,
  memoryLimit: limits.heapBytes,
  interruptHandler: () => performance.now() >= deadline,
};
const compiler = await QuickJS.create(options);
// QuickJS reports a promise as handled only after reporting it unhandled, and
// its promise handle is not a stable identity, so a count tracks the balance.
let unhandled = 0;
let guest = null;
const drain = compiler.compile("__uiBridge.drain()");
let execution = 0,
  waiting = 0,
  sleepTimer = null,
  sleepCount = 0,
  sleepTotalMs = 0,
  active = false,
  dead = false;
const MAX_EXEC_SLEEPS = 30;
const MAX_EXEC_SLEEP_MS = 16000;
function clearSleepTimer() {
  if (sleepTimer) {
    clearTimeout(sleepTimer);
    sleepTimer = null;
  }
}
function send(message) {
  const text = JSON.stringify(message);
  if (Buffer.byteLength(text) >= limits.maxProtocolBytes)
    throw new Error("UI protocol frame exceeds byte limit");
  process.stdout.write(text + "\n");
}
function fail(message) {
  if (dead) return;
  dead = true;
  clearSleepTimer();
  try {
    send({ type: "fatal", error: message.slice(0, 4096) });
  } finally {
    process.exitCode = 1;
    process.stdin.destroy();
  }
}
// The CPU budget bounds guest work. The trusted bridge setup runs unbounded,
// so a slow host cannot fail the runtime before it is ready.
function evaluate(source, budgetMs = limits.pumpMs) {
  // Only bytecode produced by our own compiler enters the guest.
  const bytecode =
    source instanceof Uint8Array
      ? source
      : source === drain
        ? drain
        : compiler.compile(source);
  deadline = performance.now() + budgetMs;
  try {
    return guest.withScope(() => {
      using value = guest.evalBytecode(bytecode);
      guest.executePendingJobs();
      if (unhandled > 0) throw new Error("UI unhandled asynchronous rejection");
      return value.typeof === "string" ? value.toString() : undefined;
    });
  } finally {
    deadline = Infinity;
  }
}
// Functions, Promises and errors below originate inside the context. Go treats
// every bridge request as untrusted and applies its own limits and validation.
const MAX_COMPACT_VIEW_ITEMS = limits?.features?.mask === true ? 120 : 250;
const MAX_COMPACT_VIEW_BYTES = limits?.features?.mask === true ? 6000 : 8200;
const COMPACT_BYPASS_LINES = 120;
const COMPACT_BYPASS_BYTES = 6144;
function wordSet(words) {
  return new Set(words.split(" "));
}
const LONG_LIST_FOLD_MIN = 16;
const LONG_SIBLING_FOLD_MIN = 24;
const LIST_FOLD_HEAD = 6;
const LIST_FOLD_TAIL = 4;
const LIST_FOLD_MIN_OMIT = 5;
const LIST_FOLD_MIN_GAP = 3;
const LIST_FOLD_MAX_PINNED_NEIGHBORS = 6;
const DESKTOP_WRAPPER_ROLES_WORDS =
  "axgroup axsplitgroup axscrollarea axlayoutarea axlayoutitem axlist axoutline axtable axtoolbar axunknown axscrollbar axsplitter group pane custom scrollviewer scrollbar thumb panel filler scrollpane viewport layeredpane rootpane separator";
const DESKTOP_DIALOG_ROLES_WORDS =
  "axsheet axdialog axsystemdialog dialog alert alertdialog filechooser";
const DESKTOP_LIST_CONTAINER_ROLES_WORDS =
  "axoutline axtable axlist axbrowser list datagrid table tree treetable layeredpane listbox";
const DESKTOP_LIST_ROW_ROLES_WORDS =
  "axrow listitem dataitem treeitem tablerow tablecell tableitem";
const DESKTOP_LIST_CHILD_ITEM_ROLES_WORDS =
  "axcell aximage axtextfield axstatictext icon label text";
const DESKTOP_MENUBAR_ROLES_WORDS = "axmenubar menubar";
const DESKTOP_DIALOG_CONTROL_IDS = new Set([
  "OKButton",
  "CancelButton",
  "NewFolderButton",
  "saveAsNameTextField",
  "PathTextField",
  "Search",
  "ShrinkToFit Text Field",
  "where popup",
]);
const desktopWrapperRoles = wordSet(DESKTOP_WRAPPER_ROLES_WORDS);
const desktopDialogRoles = wordSet(DESKTOP_DIALOG_ROLES_WORDS);
const desktopListContainerRoles = wordSet(DESKTOP_LIST_CONTAINER_ROLES_WORDS);
const desktopListRowRoles = wordSet(DESKTOP_LIST_ROW_ROLES_WORDS);
const desktopListChildItemRoles = wordSet(DESKTOP_LIST_CHILD_ITEM_ROLES_WORDS);
const desktopMenuBarRoles = wordSet(DESKTOP_MENUBAR_ROLES_WORDS);
function buildWindowRoleGroups() {
  const out = Object.create(null);
  for (const [canon, aliases] of [
    ["button", "axbutton button pushbutton togglebutton splitbutton"],
    [
      "textinput",
      "axtextfield axtextarea axsearchfield axsecuretextfield axedit textfield textarea searchfield textbox searchbox edit document input entry passwordtext",
    ],
    ["checkbox", "checkbox axcheckbox"],
    [
      "menuitem",
      "menuitem axmenuitem checkmenuitem radiomenuitem menubaritem axmenubaritem",
    ],
    ["statictext", "statictext axstatictext label"],
    ["link", "link axlink hyperlink"],
    [
      "combobox",
      "combobox axcombobox popupbutton axpopupbutton dropdown select",
    ],
    ["slider", "slider axslider"],
    [
      "tabradio",
      "tabgroup axtabgroup radiobutton axradiobutton tabitem pagetab tab radio",
    ],
    ["item", "listitem treeitem dataitem axrow"],
  ]) {
    for (const alias of aliases.split(" ")) out[alias] = canon;
  }
  return out;
}
const windowRoleGroups = buildWindowRoleGroups();
function canonicalWindowRole(role) {
  if (typeof role !== "string") return "";
  const trimmed = role.trim();
  if (!trimmed) return "";
  // Keep Windows UIA static "Text" separate from Linux AT-SPI editable "text".
  if (trimmed === "Text") return "statictext";
  if (trimmed === "text") return "textinput";
  return windowRoleGroups[trimmed.toLowerCase().replace(/[\s_-]+/g, "")] || "";
}
function unquoteRowField(raw) {
  if (!raw) return "";
  if (raw.startsWith('"') && raw.endsWith('"')) {
    try {
      return JSON.parse(raw);
    } catch {
      return raw.slice(1, -1);
    }
  }
  return raw;
}
function findLastSnapshotYaml(normalized) {
  if (!normalized) return null;
  const marker = "### Snapshot\n```yaml\n";
  let searchEnd = normalized.length;
  let lastBodyStart = -1;
  let lastHeaderStart = -1;
  while (searchEnd >= 0) {
    const idx = normalized.lastIndexOf(marker, searchEnd);
    if (idx < 0) break;
    if (idx === 0 || normalized.charCodeAt(idx - 1) === 10) {
      lastHeaderStart = idx;
      lastBodyStart = idx + marker.length;
      break;
    }
    searchEnd = idx - 1;
  }
  if (lastBodyStart < 0) return null;
  if (
    normalized.startsWith("```", lastBodyStart) &&
    (lastBodyStart + 3 === normalized.length ||
      normalized.charCodeAt(lastBodyStart + 3) === 10)
  ) {
    return {
      start: lastHeaderStart,
      bodyStart: lastBodyStart,
      bodyEnd: lastBodyStart,
      body: "",
      fenced: true,
    };
  }
  let fencePos = lastBodyStart;
  let bodyEnd = normalized.length;
  while (fencePos < normalized.length) {
    const nlFence = normalized.indexOf("\n```", fencePos);
    if (nlFence < 0) break;
    const afterFence = nlFence + 4;
    if (
      afterFence === normalized.length ||
      normalized.charCodeAt(afterFence) === 10
    ) {
      bodyEnd = nlFence;
      break;
    }
    fencePos = nlFence + 1;
  }
  return {
    start: lastHeaderStart,
    bodyStart: lastBodyStart,
    bodyEnd,
    body: normalized.slice(lastBodyStart, bodyEnd),
    fenced: true,
  };
}
const SENSITIVE_FIELD_WORD_RE =
  /\b(?:password|passwd|passcode|secret|otp|pin|cvv|cvc|token|api[\s_-]?key|access[\s_-]?key|private[\s_-]?key|auth[\s_-]?key|credit[\s_-]?card|card[\s_-]?number|security[\s_-]?code|ssn|credentials?)\b/i;
function isSensitiveField(role, ...fields) {
  const rLow = String(role || "")
    .toLowerCase()
    .replace(/[\s_-]+/g, "");
  if (rLow === "axsecuretextfield" || rLow === "passwordtext") return true;
  for (const f of fields) {
    const s = String(f || "");
    if (!s) continue;
    if (/\baxsecuretextfield\b/i.test(s) || SENSITIVE_FIELD_WORD_RE.test(s)) {
      return true;
    }
  }
  return false;
}
const sharedBridgeHelpersSource = [
  buildWindowRoleGroups.toString(),
  "const windowRoleGroups = buildWindowRoleGroups();",
  canonicalWindowRole.toString(),
  unquoteRowField.toString(),
  findLastSnapshotYaml.toString(),
  `const SENSITIVE_FIELD_WORD_RE = ${SENSITIVE_FIELD_WORD_RE.toString()};`,
  isSensitiveField.toString(),
].join("\n");
function isPurePunctuation(str) {
  return /^[\s|\u2022\u00b7/\\()[\]{}<>.,:;\u2013\u2014-]+$/.test(str);
}
function truncateCompactPreview(str, maxLen = 180) {
  const clean = String(str || "")
    .replace(/\s+/g, " ")
    .trim();
  if (clean.length <= maxLen) return { text: clean, truncated: false };
  return {
    text: clean.slice(0, maxLen - 3).trimEnd() + "...",
    truncated: true,
  };
}
function compactViewFooter(shown, total) {
  return `- Compact view: showing ${shown} of ${total} items (full text is in v.text inside ui_exec; filter v.text in JS or call await v.full({ compact: false }) when needed).`;
}
function redactCompactLineValue(line, valStart, valEnd) {
  let out = line;
  if (valStart >= 0 && valEnd > valStart && valEnd <= out.length) {
    out = out.slice(0, valStart) + '"[REDACTED]"' + out.slice(valEnd);
  }
  out = out.replace(
    /\bvalue=(?:"(?:[^"\\]|\\.)*"|[^\s\]]+)/g,
    'value="[REDACTED]"',
  );
  return out;
}
function selectCompactCandidates(candidates, totalItems, anyTruncated) {
  const ranked = candidates
    .slice()
    .sort(
      (a, b) =>
        a.tier - b.tier || (a.subTier || 0) - (b.subTier || 0) || a.idx - b.idx,
    );
  const chosen = [];
  const runBounds = new Map();
  let shownItems = 0;
  let usedBytes = 0;
  for (const c of ranked) {
    const isMarker = c.kind === "marker";
    const isBanner = c.kind === "banner";
    const itemCount =
      isMarker || isBanner ? 0 : c.kind === "group" ? c.itemCount || 0 : 1;
    if (itemCount > 0 && shownItems + itemCount > MAX_COMPACT_VIEW_ITEMS) {
      continue;
    }
    const unitBytes =
      c.kind === "group" ? c.totalBytes : Buffer.byteLength(c.line, "utf8") + 1;
    if (usedBytes + unitBytes > MAX_COMPACT_VIEW_BYTES) {
      if (
        !(
          c.tier <= 0 &&
          (itemCount === 0 ||
            shownItems + itemCount <= MAX_COMPACT_VIEW_ITEMS) &&
          usedBytes + unitBytes <= MAX_COMPACT_VIEW_BYTES + 800
        )
      ) {
        continue;
      }
    }
    chosen.push(c);
    if (itemCount > 0) {
      shownItems += itemCount;
      if (c.runId) {
        const b = runBounds.get(c.runId);
        if (!b) {
          runBounds.set(c.runId, { firstIdx: c.idx, lastIdx: c.idx });
        } else {
          if (c.idx < b.firstIdx) b.firstIdx = c.idx;
          if (c.idx > b.lastIdx) b.lastIdx = c.idx;
        }
      }
    }
    usedBytes += unitBytes;
  }
  chosen.sort((a, b) => a.idx - b.idx);
  const effectiveTotal = Math.max(totalItems, shownItems);
  const outLines = [];
  let prevWasMarker = false;
  for (const c of chosen) {
    if (c.kind === "marker") {
      if (c.runId) {
        const b = runBounds.get(c.runId);
        if (!b || c.idx <= b.firstIdx || c.idx >= b.lastIdx) continue;
      }
      if (prevWasMarker) continue;
      prevWasMarker = true;
      outLines.push(c.line);
      continue;
    }
    prevWasMarker = false;
    if (c.kind === "group") {
      for (const ln of c.lines) outLines.push(ln);
    } else {
      outLines.push(c.line);
    }
  }
  if (shownItems < effectiveTotal || anyTruncated) {
    outLines.push(compactViewFooter(shownItems, effectiveTotal));
  }
  return outLines;
}
function isWindowHeaderDelta(allLines, firstItemIdx) {
  const firstLine = (allLines[0] || "").trim();
  if (/^no change since\s+s[0-9a-f]+\b/.test(firstLine)) return true;
  const limit = firstItemIdx >= 0 ? firstItemIdx : allLines.length;
  for (let i = 0; i < limit; i++) {
    const hdr = allLines[i].trim();
    if (!hdr) continue;
    if (/^since\s+s[0-9a-f]+:/.test(hdr)) return true;
    if (
      /^(?:window_id=|-\s+)/.test(hdr) &&
      /\bsince_status=(?:diff|no_change)\b/.test(hdr)
    ) {
      return true;
    }
  }
  return false;
}
const COMPACT_ATTR_KNOWN_KEYS = new Set([
  "id",
  "actions",
  "help",
  "placeholder",
  "role_desc",
  "subrole",
  "focused",
  "disabled",
  "selected",
  "checked",
  "expanded",
  "active",
  "bounds",
  "frame",
  "value",
  "class",
  "automation_id",
  "url",
  "title",
  "range",
]);
const COMPACT_ATTR_KNOWN_FLAGS = new Set([
  "focused",
  "disabled",
  "selected",
  "checked",
  "expanded",
  "active",
  "default",
  "AXDefaultButton",
]);
function extractCompactAttrs(tail) {
  const out = {
    elemId: "",
    url: "",
    attrValue: "",
    focused: false,
    selected: false,
    selectedFalse: false,
    checked: false,
    expanded: false,
    active: false,
    isDefault: false,
    disabled: false,
  };
  if (!tail) return out;
  let inQuotes = false;
  let escaped = false;
  let parenDepth = 0;
  let parenStart = -1;
  let bracketDepth = 0;
  let blockStart = -1;
  const parenBlocks = [];
  for (let i = 0; i < tail.length; i++) {
    const ch = tail[i];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (inQuotes) {
      if (ch === "\\") escaped = true;
      else if (ch === '"') inQuotes = false;
      continue;
    }
    if (ch === '"') {
      inQuotes = true;
      continue;
    }
    if (bracketDepth === 0) {
      if (ch === "(") {
        if (parenDepth === 0) parenStart = i;
        parenDepth++;
        continue;
      }
      if (ch === ")") {
        if (parenDepth > 0) {
          parenDepth--;
          if (parenDepth === 0 && parenStart >= 0) {
            parenBlocks.push(tail.slice(parenStart + 1, i));
            parenStart = -1;
          }
        }
        continue;
      }
      if (parenDepth > 0) continue;
    }
    if (ch === "[") {
      if (bracketDepth === 0) blockStart = i;
      bracketDepth++;
    } else if (ch === "]" && bracketDepth > 0) {
      bracketDepth--;
      if (bracketDepth === 0 && blockStart >= 0) {
        const inner = tail.slice(blockStart + 1, i);
        blockStart = -1;
        const tokens = [];
        let tokStart = -1;
        let tQuotes = false;
        let tEsc = false;
        let tBrack = 0;
        for (let j = 0; j <= inner.length; j++) {
          const c = j < inner.length ? inner[j] : " ";
          if (tEsc) {
            tEsc = false;
            continue;
          }
          if (tQuotes) {
            if (c === "\\") tEsc = true;
            else if (c === '"') tQuotes = false;
            continue;
          }
          if (c === '"') {
            if (tokStart < 0) tokStart = j;
            tQuotes = true;
            continue;
          }
          if (c === "[") {
            if (tokStart < 0) tokStart = j;
            tBrack++;
            continue;
          }
          if (c === "]" && tBrack > 0) {
            tBrack--;
            continue;
          }
          if (tBrack === 0 && (c === " " || c === "\t")) {
            if (tokStart >= 0) {
              tokens.push(inner.slice(tokStart, j));
              tokStart = -1;
            }
            continue;
          }
          if (tokStart < 0) tokStart = j;
        }
        for (let k = 0; k < tokens.length; k++) {
          const tok = tokens[k];
          const lowTok = tok.toLowerCase();
          if (lowTok === "focused" || lowTok === "focused=true") {
            out.focused = true;
          } else if (lowTok === "selected" || lowTok === "selected=true") {
            out.selected = true;
          } else if (lowTok === "selected=false") {
            out.selectedFalse = true;
          } else if (lowTok === "checked" || lowTok === "checked=true") {
            out.checked = true;
            out.checkedFalse = false;
            out.checkedMixed = false;
          } else if (lowTok === "checked=false") {
            out.checked = false;
            out.checkedFalse = true;
            out.checkedMixed = false;
          } else if (lowTok === "checked=mixed") {
            out.checked = false;
            out.checkedFalse = false;
            out.checkedMixed = true;
          } else if (lowTok === "expanded" || lowTok === "expanded=true") {
            out.expanded = true;
          } else if (lowTok === "active" || lowTok === "active=true") {
            out.active = true;
          } else if (lowTok === "disabled" || lowTok === "disabled=true") {
            out.disabled = true;
          } else if (lowTok === "disabled=false") {
            out.disabled = false;
          } else if (
            lowTok === "default" ||
            lowTok === "default=true" ||
            tok === "subrole=AXDefaultButton" ||
            tok === "AXDefaultButton"
          ) {
            out.isDefault = true;
          } else if (tok.startsWith("value=")) {
            out.attrValue = tok.slice(6).trim();
          } else if (tok.startsWith("url=")) {
            out.url = unquoteRowField(tok.slice(4).trim());
          } else if (tok.startsWith("id=")) {
            const rawVal = tok.slice(3);
            if (
              rawVal.startsWith('"') &&
              rawVal.endsWith('"') &&
              rawVal.length >= 2
            ) {
              out.elemId = unquoteRowField(rawVal).trim();
            } else {
              const parts = [rawVal];
              while (k + 1 < tokens.length) {
                const next = tokens[k + 1];
                const eq = next.indexOf("=");
                if (eq > 0 && COMPACT_ATTR_KNOWN_KEYS.has(next.slice(0, eq)))
                  break;
                if (COMPACT_ATTR_KNOWN_FLAGS.has(next)) break;
                parts.push(next);
                k++;
              }
              out.elemId = parts.join(" ").trim();
            }
          }
        }
      }
    }
  }
  for (const pb of parenBlocks) {
    for (const rawPart of pb.split(",")) {
      const st = rawPart.trim().toLowerCase();
      if (st === "focused") out.focused = true;
      else if (st === "selected") out.selected = true;
      else if (st === "checked") out.checked = true;
      else if (st === "expanded") out.expanded = true;
      else if (st === "active") out.active = true;
      else if (st === "default") out.isDefault = true;
      else if (st === "disabled") out.disabled = true;
    }
  }
  if (out.elemId === "OKButton") out.isDefault = true;
  return out;
}
const PURE_SENSITIVE_LABEL_RE =
  /^(?:api[\s_-]*(?:key|token)|access[\s_-]*key|private[\s_-]*key|secret[\s_-]*key|password|passwd|passcode|secret|token|otp|pin|cvv|credentials?)$/i;
function isPureSensitiveLabelText(text) {
  return PURE_SENSITIVE_LABEL_RE.test(String(text || "").trim());
}
function redactUnnumberedSubLine(subLine) {
  let out = String(subLine || "");
  if (/=\s*(?:"(?:[^"\\]|\\.)*"|[^\s()[\]]+)/.test(out)) {
    return out.replace(
      /=\s*(?:"(?:[^"\\]|\\.)*"|[^\s()[\]]+)/,
      '= "[REDACTED]"',
    );
  }
  if (/"(?:[^"\\]|\\.)*"/.test(out)) {
    return out.replace(/"(?:[^"\\]|\\.)*"/, '"[REDACTED]"');
  }
  return out;
}
const HOST_FINDER_VIEW_IDS = new Set([
  "IconView",
  "ListView",
  "ColumnView",
  "GalleryView",
]);
const HOST_EDITABLE_ROLES = new Set([
  "axtextfield",
  "axtextarea",
  "axsearchfield",
  "axcombobox",
  "edit",
  "text",
  "entry",
]);
const HOST_ROW_CONTAINER_ROLES = new Set([
  "AXRow",
  "ListItem",
  "DataItem",
  "TreeItem",
]);
function hostParseWindowRows(sourceText, isDiffView, includeRawLine) {
  const windowItemRegex =
    /^(\s*)(?:([-+~])\s+)?\[(\d+)\]\*?\s+([^\s"=([\]]+(?:\s+(?:menu\s+item|button|box|item|tab|bar|cell|text|row))?)(?:\s+("(?:[^"\\]|\\.)*"))?(?:\s+=\s+("(?:[^"\\]|\\.)*"|[^\s()[\]]+))?(?:\s+\(([^()\n]*(?:\([^()\n]*\)[^()\n]*)*)\))?(?:\s+=\s+("(?:[^"\\]|\\.)*"|[^\s()[\]]+))?(?=\s|$)/;
  const unnumberedTextRe =
    /^(\s*)-\s+AXStaticText(?:\s+("(?:[^"\\]|\\.)*"))?(?:\s+=\s+("(?:[^"\\]|\\.)*"|[^\s()[\]]+))?(.*)$/;
  const rows = [];
  const removedRanges = [];
  const removedIds = [];
  let lastRow = null;
  let lastIndent = -1;
  let sawRootWindow = false;
  let rootWinIndent = -1;
  let pastRootWindow = false;
  let contentViewIndent = -1;
  const activeRowStack = [];
  const keepRaw = Boolean(isDiffView || includeRawLine);
  for (const line of String(sourceText || "").split("\n")) {
    if (isDiffView) {
      const removedRange = /^\s*-\s+\[(\d+)\.\.(\d+)\](?:\s|$)/.exec(line);
      if (removedRange) {
        const start = Number(removedRange[1]);
        const end = Number(removedRange[2]);
        if (
          Number.isSafeInteger(start) &&
          Number.isSafeInteger(end) &&
          end >= start &&
          end - start <= 100000
        ) {
          removedRanges.push([start, end]);
        }
        lastRow = null;
        continue;
      }
    }
    const match = windowItemRegex.exec(line);
    if (!match) {
      if (lastRow) {
        const um = unnumberedTextRe.exec(line);
        if (um && um[1].length > lastIndent) {
          const textVal = unquoteRowField(um[2] || um[3] || "").trim();
          if (textVal) {
            if (!lastRow[10]) lastRow[10] = [];
            lastRow[10].push(textVal);
            if (keepRaw) {
              if (!lastRow[11]) lastRow[11] = [];
              lastRow[11].push(line.trimEnd());
            }
            if (isSensitiveField("AXStaticText", textVal, line)) {
              lastRow[9] |= 32;
              if (activeRowStack.length > 0) {
                activeRowStack[activeRowStack.length - 1].sensitive = true;
              }
            }
          }
        }
      }
      continue;
    }
    if (isDiffView && match[2] === "-") {
      removedIds.push(match[3]);
      lastRow = null;
      continue;
    }
    const indent = match[1].length;
    const attrs = extractCompactAttrs(line.slice(match[0].length));
    const rawVal = match[6] || match[8] || attrs.attrValue || "";
    const quotedValue = rawVal
      ? rawVal.startsWith('"')
        ? rawVal
        : JSON.stringify(rawVal)
      : "";
    const normalizedLine = keepRaw
      ? isDiffView
        ? line.replace(/^(\s*)[+~]\s+/, "$1- ")
        : line
      : "";
    const role = match[4];
    const quotedName = match[5] || "";
    const unquotedName = unquoteRowField(quotedName);
    const desc = match[7] ? match[7].trim() : "";
    if (!isDiffView) {
      if (!sawRootWindow && (role === "AXWindow" || role === "Window")) {
        sawRootWindow = true;
        rootWinIndent = indent;
      } else if (sawRootWindow && indent <= rootWinIndent) {
        pastRootWindow = true;
      }
    }
    if (contentViewIndent >= 0 && indent <= contentViewIndent) {
      contentViewIndent = -1;
    }
    if (attrs.elemId && HOST_FINDER_VIEW_IDS.has(attrs.elemId)) {
      contentViewIndent = indent;
    }
    const inContentView = contentViewIndent >= 0 && indent > contentViewIndent;
    while (
      activeRowStack.length > 0 &&
      activeRowStack[activeRowStack.length - 1].indent >= indent
    ) {
      const closed = activeRowStack.pop();
      if (closed.sensitive) {
        for (const memberTuple of closed.members) {
          memberTuple[9] |= 32;
        }
      }
    }
    const roleLow = role.toLowerCase();
    const unlabeledEditable =
      !unquotedName &&
      Boolean(quotedValue) &&
      HOST_EDITABLE_ROLES.has(roleLow) &&
      !inContentView;
    const directSensitive =
      isSensitiveField(role, unquotedName, desc, attrs.elemId, line) ||
      unlabeledEditable;
    const labelOnlySafe =
      Boolean(unquotedName) &&
      !quotedValue &&
      isPureSensitiveLabelText(unquotedName);
    const flags =
      (attrs.focused ? 1 : 0) |
      (attrs.selected ? 2 : 0) |
      (attrs.selectedFalse ? 4 : 0) |
      (attrs.isDefault ? 8 : 0) |
      (attrs.disabled ? 16 : 0) |
      (directSensitive ? 32 : 0) |
      (pastRootWindow ? 64 : 0) |
      (labelOnlySafe ? 128 : 0) |
      (attrs.checked ? 256 : 0) |
      (attrs.checkedFalse ? 512 : 0) |
      (attrs.checkedMixed ? 1024 : 0);
    // Compact positional tuple keeps QuickJS JSON.parse payload tiny on 500+ row trees.
    const tuple = [
      match[3],
      match[2] || "",
      indent,
      role,
      quotedName,
      quotedValue,
      desc,
      attrs.elemId,
      attrs.url,
      flags,
      null,
      null,
      normalizedLine,
    ];
    if (HOST_ROW_CONTAINER_ROLES.has(role)) {
      activeRowStack.push({
        indent,
        sensitive: directSensitive,
        members: [tuple],
      });
    } else if (activeRowStack.length > 0) {
      const curRow = activeRowStack[activeRowStack.length - 1];
      if (directSensitive) curRow.sensitive = true;
      curRow.members.push(tuple);
    }
    rows.push(tuple);
    lastRow = tuple;
    lastIndent = indent;
  }
  while (activeRowStack.length > 0) {
    const closed = activeRowStack.pop();
    if (closed.sensitive) {
      for (const memberTuple of closed.members) {
        memberTuple[9] |= 32;
      }
    }
  }
  return JSON.stringify([rows, removedRanges, removedIds]);
}
function classifyLinuxCellShape(node) {
  const txt = unquoteRowField(node.quotedName || node.rawVal || "").trim();
  if (!txt) return "empty";
  if (/^\d{4}-\d{2}-\d{2}/.test(txt) || /^\d{1,2}:\d{2}/.test(txt)) {
    return "date";
  }
  if (/^\d+(?:\.\d+)?\s*(?:[KMGT]?i?B|bytes?)$/i.test(txt)) {
    return "size";
  }
  if (/^[+-]?\d+(?:[.,]\d+)?%?$/.test(txt)) {
    return "num";
  }
  if (/\.[A-Za-z0-9]{1,6}$/.test(txt)) {
    return "file";
  }
  return "skel:" + txt.replace(/\d+/g, "#");
}
function detectFlatTableColumnStride(
  surviving,
  startIdx,
  endIdx,
  priorHeaderCols,
) {
  const runLen = endIdx - startIdx;
  if (runLen < 12) return 1;
  if (
    priorHeaderCols >= 2 &&
    priorHeaderCols <= 12 &&
    runLen % priorHeaderCols === 0 &&
    runLen / priorHeaderCols >= 6
  ) {
    return priorHeaderCols;
  }
  const sampleLen = Math.min(runLen, 48);
  const shapes = new Array(sampleLen);
  for (let i = 0; i < sampleLen; i++) {
    shapes[i] = classifyLinuxCellShape(surviving[startIdx + i]);
  }
  let adjSame = 0;
  for (let i = 0; i + 1 < sampleLen; i++) {
    if (shapes[i] === shapes[i + 1]) adjSame++;
  }
  if (sampleLen > 1 && adjSame / (sampleLen - 1) >= 0.85) {
    return 1;
  }
  for (let k = 2; k <= 8; k++) {
    if (runLen % k !== 0 || runLen / k < 6) continue;
    let matches = 0;
    let total = 0;
    for (let i = 0; i + k < sampleLen; i++) {
      total++;
      if (shapes[i] === shapes[i + k]) matches++;
    }
    if (total >= k * 2 && matches / total >= 0.85) {
      return k;
    }
  }
  return 1;
}
function foldDesktopEntryRuns(entries, denseMode) {
  const out = [];
  let anyFolded = false;
  let nextRunId = 1;
  let i = 0;
  while (i < entries.length) {
    const first = entries[i];
    if (!first.foldableKey || (!first.isListEntry && !denseMode)) {
      out.push({
        kind: "entry",
        entry: first,
        runId: 0,
        pinnedInRun: false,
        subTier: 0,
      });
      i++;
      continue;
    }
    let j = i + 1;
    while (
      j < entries.length &&
      entries[j].foldableKey === first.foldableKey &&
      entries[j].isListEntry === first.isListEntry
    ) {
      j++;
    }
    const runLen = j - i;
    const minLen = first.isListEntry
      ? LONG_LIST_FOLD_MIN
      : LONG_SIBLING_FOLD_MIN;
    if (runLen < minLen) {
      for (let k = i; k < j; k++) {
        out.push({
          kind: "entry",
          entry: entries[k],
          runId: 0,
          pinnedInRun: false,
          subTier: 0,
        });
      }
      i = j;
      continue;
    }
    const keepFlags = new Uint8Array(runLen);
    for (let k = 0; k < Math.min(LIST_FOLD_HEAD, runLen); k++) {
      keepFlags[k] = 1;
    }
    for (let k = Math.max(0, runLen - LIST_FOLD_TAIL); k < runLen; k++) {
      keepFlags[k] = 1;
    }
    const pinnedOffsets = [];
    for (let k = 0; k < runLen; k++) {
      if (entries[i + k].pinned) {
        keepFlags[k] = 1;
        pinnedOffsets.push(k);
      }
    }
    if (
      pinnedOffsets.length > 0 &&
      pinnedOffsets.length <= LIST_FOLD_MAX_PINNED_NEIGHBORS
    ) {
      for (const off of pinnedOffsets) {
        if (off - 1 >= 0) keepFlags[off - 1] = 1;
        if (off + 1 < runLen) keepFlags[off + 1] = 1;
      }
    }
    // Avoid noisy fold markers for tiny 1-2 entry gaps between kept slices.
    let gapStart = -1;
    for (let k = 0; k <= runLen; k++) {
      const kept = k < runLen ? keepFlags[k] === 1 : true;
      if (!kept && gapStart < 0) {
        gapStart = k;
      } else if (kept && gapStart >= 0) {
        if (k - gapStart < LIST_FOLD_MIN_GAP) {
          for (let g = gapStart; g < k; g++) keepFlags[g] = 1;
        }
        gapStart = -1;
      }
    }
    let omittedTotal = 0;
    for (let k = 0; k < runLen; k++) {
      if (keepFlags[k] === 0) omittedTotal++;
    }
    if (omittedTotal < LIST_FOLD_MIN_OMIT) {
      for (let k = i; k < j; k++) {
        out.push({
          kind: "entry",
          entry: entries[k],
          runId: 0,
          pinnedInRun: false,
          subTier: 0,
        });
      }
      i = j;
      continue;
    }
    anyFolded = true;
    const runId = nextRunId++;
    const noun = first.isListEntry ? "rows" : "items";
    const markerPrefix = first.inDialog ? "  " : "";
    let k = 0;
    while (k < runLen) {
      if (keepFlags[k] === 1) {
        const ent = entries[i + k];
        const isBoundary =
          k === 0 || k === 1 || k === runLen - 1 || k === runLen - 2;
        out.push({
          kind: "entry",
          entry: ent,
          runId,
          pinnedInRun: ent.pinned,
          subTier: isBoundary ? 0 : 1,
        });
        k++;
        continue;
      }
      const skipStart = k;
      while (k < runLen && keepFlags[k] === 0) k++;
      const omittedCount = k - skipStart;
      const anchorIdx = entries[i + skipStart].anchorIdx;
      out.push({
        kind: "marker",
        runId,
        idx: anchorIdx,
        inDialog: first.inDialog,
        line: `${markerPrefix}... (${omittedCount} middle ${noun} omitted) ...`,
      });
    }
    i = j;
  }
  return { items: out, anyFolded };
}
function formatCompactWindowTree(rawText, ignoreHeaderDelta = false) {
  if (typeof rawText !== "string" || !rawText) return rawText;
  const normalized =
    rawText.indexOf("\r") >= 0 ? rawText.replace(/\r\n/g, "\n") : rawText;
  if (
    !normalized.startsWith("window_id=") &&
    !normalized.startsWith('Window "')
  )
    return rawText;
  const allLines = normalized.split("\n");
  let firstItemIdx = -1;
  let lastItemIdx = -1;
  let nonEmptyBodyLines = 0;
  let totalItems = 0;
  const itemLineRe =
    /^(\s*)(?:-\s+)?\[(\d+)\]\*?\s+([^\s"=([\]]+(?:\s+(?:menu\s+item|button|box|item|tab|bar|cell|text|pane|chooser|row|table|column\s+header|header))?)(.*)$/;
  const unnumberedRoleRe =
    /^(\s*)-\s+([^\s"=([\]]+(?:\s+(?:menu\s+item|button|box|item|tab|bar|cell|text|pane|chooser|row|table|column\s+header|header))?)(.*)$/;
  for (let i = 1; i < allLines.length; i++) {
    const trimmed = allLines[i].trim();
    if (!trimmed) continue;
    nonEmptyBodyLines++;
    if (itemLineRe.test(allLines[i])) {
      if (firstItemIdx < 0) firstItemIdx = i;
      lastItemIdx = i;
      totalItems++;
    }
  }
  if (!ignoreHeaderDelta && isWindowHeaderDelta(allLines, firstItemIdx)) {
    return rawText;
  }
  if (firstItemIdx < 0) return rawText;
  const rawBytes = Buffer.byteLength(normalized, "utf8");
  const denseMode =
    nonEmptyBodyLines > COMPACT_BYPASS_LINES ||
    totalItems > MAX_COMPACT_VIEW_ITEMS ||
    rawBytes >= COMPACT_BYPASS_BYTES;
  // Short windows with fewer items than the list-folding threshold always pass
  // through verbatim without running the structural parser.
  if (!denseMode && totalItems < LONG_LIST_FOLD_MIN) {
    return rawText;
  }
  const headerBlock = allLines.slice(0, firstItemIdx).join("\n");
  const trailingBlock =
    lastItemIdx + 1 < allLines.length
      ? allLines.slice(lastItemIdx + 1).join("\n")
      : "";
  const nodes = [];
  const stack = [];
  let nextContainerId = 1;
  let anyTruncated = false;
  let windowEndIdx = -1;
  for (let i = firstItemIdx; i <= lastItemIdx; i++) {
    const line = allLines[i].trimEnd();
    const trimmed = line.trimStart();
    if (!trimmed) continue;
    const m = itemLineRe.exec(line);
    if (!m) {
      if (/^(?:Viewport:|Note:|Modal:|NEW_OWNED_WINDOW)/i.test(trimmed)) {
        nodes.push({
          idx: nodes.length,
          kind: "banner",
          tier: 0,
          line: trimmed,
        });
        continue;
      }
      const um = unnumberedRoleRe.exec(line);
      if (um) {
        const uIndent = um[1].length;
        const uRoleCompact = um[2]
          .trim()
          .toLowerCase()
          .replace(/[\s_-]+/g, "");
        const uTail = um[3] || "";
        if (
          windowEndIdx < 0 &&
          uIndent === 0 &&
          desktopMenuBarRoles.has(uRoleCompact)
        ) {
          windowEndIdx = nodes.length;
        }
        const uIsListContainer = desktopListContainerRoles.has(uRoleCompact);
        const uIsDialogNode =
          desktopDialogRoles.has(uRoleCompact) ||
          uTail.toLowerCase().includes("[modal]");
        if (
          uIsListContainer ||
          uIsDialogNode ||
          desktopListRowRoles.has(uRoleCompact)
        ) {
          while (
            stack.length > 0 &&
            stack[stack.length - 1].indent >= uIndent
          ) {
            stack.pop();
          }
          const uParent = stack.length > 0 ? stack[stack.length - 1] : null;
          stack.push({
            structuralOnly: true,
            indent: uIndent,
            roleCompact: uRoleCompact,
            inDialog: Boolean((uParent && uParent.inDialog) || uIsDialogNode),
            listContainerId: uIsListContainer
              ? nextContainerId++
              : uParent
                ? uParent.listContainerId
                : 0,
            listContainerRole: uIsListContainer
              ? uRoleCompact
              : uParent
                ? uParent.listContainerRole
                : "",
            inListRow:
              desktopListRowRoles.has(uRoleCompact) ||
              Boolean(uParent && uParent.inListRow),
          });
        } else if (
          uRoleCompact === "axstatictext" ||
          uRoleCompact === "label"
        ) {
          while (
            stack.length > 0 &&
            stack[stack.length - 1].indent >= uIndent
          ) {
            stack.pop();
          }
          const uParent = stack.length > 0 ? stack[stack.length - 1] : null;
          if (uParent && !uParent.structuralOnly && uParent.inListRow) {
            const nameM = /^\s+("(?:[^"\\]|\\.)*")/.exec(uTail);
            const afterNM = nameM ? uTail.slice(nameM[0].length) : uTail;
            const valM = /^(\s+=\s+)("(?:[^"\\]|\\.)*"|[^\s()[\]]+)/.exec(
              afterNM,
            );
            const txtRaw = unquoteRowField(
              (nameM ? nameM[1] : "") || (valM ? valM[2] : ""),
            ).trim();
            if (txtRaw && !isPurePunctuation(txtRaw)) {
              let subLine = trimmed;
              if (txtRaw.length > 160) {
                const prev = truncateCompactPreview(txtRaw, 160);
                if (prev.truncated) {
                  anyTruncated = true;
                  subLine = `- ${um[2].trim()} = ${JSON.stringify(prev.text)}`;
                }
              }
              if (!uParent.unnumberedSubLines) uParent.unnumberedSubLines = [];
              uParent.unnumberedSubLines.push({
                line: subLine,
                text: txtRaw,
                sensitive: isSensitiveField(um[2], txtRaw, subLine),
              });
            }
          }
        }
      }
      continue;
    }
    const indent = m[1].length;
    while (stack.length > 0 && stack[stack.length - 1].indent >= indent) {
      stack.pop();
    }
    const parent = stack.length > 0 ? stack[stack.length - 1] : null;
    const itemNum = m[2];
    const role = m[3].trim();
    const roleCompact = role.toLowerCase().replace(/[\s_-]+/g, "");
    const tail = m[4] || "";
    const nameMatch = /^\s+("(?:[^"\\]|\\.)*")/.exec(tail);
    const quotedName = nameMatch ? nameMatch[1] : "";
    const afterNameOffset = nameMatch ? nameMatch[0].length : 0;
    const afterName = tail.slice(afterNameOffset);
    const valMatch = /^(\s+=\s+)("(?:[^"\\]|\\.)*"|[^\s()[\]]+)/.exec(
      afterName,
    );
    const rawVal = valMatch ? valMatch[2] : "";
    const lowLine = line.toLowerCase();
    const attrs = extractCompactAttrs(tail);
    const elemId = attrs.elemId;
    const focused = attrs.focused;
    const selected = attrs.selected;
    const checked = attrs.checked;
    const expanded = attrs.expanded;
    const active = attrs.active;
    const isDefault = attrs.isDefault || roleCompact === "axdefaultbutton";
    const isDialogControlId = Boolean(
      elemId && DESKTOP_DIALOG_CONTROL_IDS.has(elemId),
    );
    if (parent && !parent.structuralOnly) parent.hasElementChild = true;
    const isDialogNode =
      desktopDialogRoles.has(roleCompact) || lowLine.includes("[modal]");
    const inDialog = Boolean((parent && parent.inDialog) || isDialogNode);
    const isListContainer = desktopListContainerRoles.has(roleCompact);
    const parentListContainerId = parent ? parent.listContainerId : 0;
    const listContainerId = isListContainer
      ? nextContainerId++
      : parentListContainerId;
    const listContainerRole = isListContainer
      ? roleCompact
      : parent
        ? parent.listContainerRole
        : "";
    const isListRowRole = desktopListRowRoles.has(roleCompact);
    const inListRow = isListRowRole || Boolean(parent && parent.inListRow);
    const isListChildItem =
      !isListRowRole &&
      !isDialogControlId &&
      parentListContainerId > 0 &&
      desktopListChildItemRoles.has(roleCompact);
    const inListItem = inListRow || isListChildItem;
    if (
      windowEndIdx < 0 &&
      indent === 0 &&
      desktopMenuBarRoles.has(roleCompact)
    ) {
      windowEndIdx = nodes.length;
    }
    const rawTrimmed = trimmed.startsWith("- ") ? trimmed : "- " + trimmed;
    const headLenInTrimmed = rawTrimmed.length - tail.length + afterNameOffset;
    const sensitive = isSensitiveField(
      role,
      unquoteRowField(quotedName),
      elemId,
      rawTrimmed,
    );
    const node = {
      idx: nodes.length,
      kind: "item",
      indent,
      itemNum,
      role,
      roleCompact,
      elemId,
      quotedName,
      nameSpanStart:
        rawTrimmed.length -
        tail.length +
        (nameMatch ? nameMatch[0].indexOf('"') : 0),
      nameSpanEnd: rawTrimmed.length - tail.length + afterNameOffset,
      rawVal,
      valSpanStart: valMatch ? headLenInTrimmed + valMatch[1].length : -1,
      valSpanEnd: valMatch ? headLenInTrimmed + valMatch[0].length : -1,
      focused,
      selected,
      checked,
      expanded,
      active,
      isDefault,
      isDialogControlId,
      isDialogNode,
      inDialog,
      isListContainer,
      parentListContainerId,
      listContainerId,
      listContainerRole,
      isListRowRole,
      inListRow,
      isListChildItem,
      inListItem,
      sensitive,
      hasElementChild: false,
      unnumberedSubLines: null,
      rawTrimmed,
    };
    nodes.push(node);
    stack.push(node);
  }
  const effectiveWindowEnd = windowEndIdx >= 0 ? windowEndIdx : nodes.length;
  const footerThreshold = Math.max(effectiveWindowEnd - 18, 0);
  const surviving = [];
  for (let idx = 0; idx < nodes.length; idx++) {
    const n = nodes[idx];
    if (n.kind === "banner") {
      surviving.push(n);
      continue;
    }
    const canon = canonicalWindowRole(n.role);
    const isStateful =
      n.focused ||
      n.selected ||
      n.checked ||
      n.expanded ||
      n.active ||
      n.isDefault;
    if (
      desktopWrapperRoles.has(n.roleCompact) &&
      !isStateful &&
      !n.isDialogNode &&
      !n.isDialogControlId
    ) {
      if (!n.quotedName && !n.rawVal) continue;
      if (n.hasElementChild && n.quotedName.length > 80) continue;
    }
    if (canon === "statictext" && !isStateful) {
      const txt = unquoteRowField(n.quotedName || n.rawVal || "");
      if (!txt.trim() || isPurePunctuation(txt)) continue;
    }
    let renderedLine = n.rawTrimmed;
    if (n.sensitive) {
      renderedLine = redactCompactLineValue(
        renderedLine,
        n.valSpanStart,
        n.valSpanEnd,
      );
    } else if (renderedLine.length > 220) {
      if (n.rawVal && n.valSpanStart >= 0 && n.valSpanEnd >= n.valSpanStart) {
        const valPreview = truncateCompactPreview(
          unquoteRowField(n.rawVal),
          160,
        );
        if (valPreview.truncated) {
          anyTruncated = true;
          renderedLine =
            renderedLine.slice(0, n.valSpanStart) +
            JSON.stringify(valPreview.text) +
            renderedLine.slice(n.valSpanEnd);
        }
      } else if (
        (canon === "statictext" || (!canon && n.quotedName.length > 180)) &&
        n.quotedName &&
        n.nameSpanStart >= 0 &&
        n.nameSpanEnd >= n.nameSpanStart
      ) {
        const txtPreview = truncateCompactPreview(
          unquoteRowField(n.quotedName),
          160,
        );
        if (txtPreview.truncated) {
          anyTruncated = true;
          renderedLine =
            renderedLine.slice(0, n.nameSpanStart) +
            JSON.stringify(txtPreview.text) +
            renderedLine.slice(n.nameSpanEnd);
        }
      }
    }
    if (n.inDialog && !n.isDialogNode) {
      renderedLine = "  " + renderedLine;
    }
    n.canon = canon;
    n.isStateful = isStateful;
    n.isFooterRegion = idx >= footerThreshold && idx < effectiveWindowEnd;
    n.renderedLine = renderedLine;
    surviving.push(n);
  }
  // Group surviving nodes into logical entries so multi-cell rows (e.g. AXRow
  // with child AXCell/AXTextField, Windows ListItem/DataItem with child Edit
  // cells, or Linux multi-column table rows) fold and budget as atomic units.
  const entries = [];
  let recentHeaderCols = 0;
  let si = 0;
  while (si < surviving.length) {
    const n = surviving[si];
    if (n.kind === "banner") {
      recentHeaderCols = 0;
      entries.push({
        kind: "banner",
        anchorIdx: n.idx,
        members: [n],
        isListEntry: false,
        foldableKey: "",
        pinned: true,
        inDialog: false,
      });
      si++;
      continue;
    }
    if (
      n.roleCompact === "tablecolumnheader" ||
      n.roleCompact === "columnheader"
    ) {
      recentHeaderCols++;
      entries.push({
        kind: "item",
        anchorIdx: n.idx,
        members: [n],
        isListEntry: false,
        foldableKey: "",
        pinned: n.isStateful,
        inDialog: n.inDialog,
      });
      si++;
      continue;
    }
    // Flat Linux AT-SPI table cell runs: detect multi-column stride so all cells
    // of a selected row stay grouped atomically and markers count logical rows.
    if (
      n.roleCompact === "tablecell" &&
      n.indent === 0 &&
      n.parentListContainerId === 0
    ) {
      let runEnd = si + 1;
      while (
        runEnd < surviving.length &&
        surviving[runEnd].kind === "item" &&
        surviving[runEnd].roleCompact === "tablecell" &&
        surviving[runEnd].indent === 0 &&
        surviving[runEnd].parentListContainerId === 0
      ) {
        runEnd++;
      }
      const stride = detectFlatTableColumnStride(
        surviving,
        si,
        runEnd,
        recentHeaderCols,
      );
      recentHeaderCols = 0;
      for (let pos = si; pos < runEnd; pos += stride) {
        const members = surviving.slice(pos, Math.min(pos + stride, runEnd));
        let pinned = false;
        let rowSensitive = false;
        for (const mNode of members) {
          if (
            mNode.isStateful ||
            mNode.isDialogNode ||
            mNode.isDialogControlId ||
            mNode.roleCompact === "axalert" ||
            mNode.roleCompact === "alert"
          ) {
            pinned = true;
          }
          if (mNode.sensitive) rowSensitive = true;
        }
        if (rowSensitive) {
          for (const mNode of members) {
            mNode.rowSensitive = true;
            if (mNode.rawVal || mNode.renderedLine.includes("value=")) {
              const prefix = mNode.inDialog && !mNode.isDialogNode ? "  " : "";
              mNode.renderedLine =
                prefix +
                redactCompactLineValue(
                  mNode.rawTrimmed,
                  mNode.valSpanStart,
                  mNode.valSpanEnd,
                );
            } else if (!mNode.sensitive && !mNode.isListRowRole) {
              if (
                mNode.unnumberedSubLines &&
                mNode.unnumberedSubLines.length > 0
              ) {
                for (const sub of mNode.unnumberedSubLines)
                  sub.sensitive = true;
              } else if (mNode.renderedLine.includes('"')) {
                mNode.renderedLine = mNode.renderedLine.replace(
                  /"(?:[^"\\]|\\.)*"/,
                  '"[REDACTED]"',
                );
              }
            }
          }
        }
        entries.push({
          kind: "item",
          anchorIdx: members[0].idx,
          members,
          isListEntry: true,
          foldableKey: `flattable:${stride}:${n.inDialog ? 1 : 0}`,
          pinned,
          inDialog: n.inDialog,
        });
      }
      si = runEnd;
      continue;
    }
    recentHeaderCols = 0;
    if (n.isListRowRole) {
      const members = [n];
      let sj = si + 1;
      while (sj < surviving.length) {
        const child = surviving[sj];
        if (
          child.kind === "banner" ||
          child.indent <= n.indent ||
          child.isListRowRole ||
          child.isDialogNode ||
          child.isListContainer
        ) {
          break;
        }
        members.push(child);
        sj++;
      }
      let pinned = false;
      let rowSensitive = false;
      for (const mNode of members) {
        if (
          mNode.isStateful ||
          mNode.isDialogNode ||
          mNode.isDialogControlId ||
          mNode.roleCompact === "axalert" ||
          mNode.roleCompact === "alert"
        ) {
          pinned = true;
        }
        if (
          mNode.sensitive ||
          (mNode.unnumberedSubLines &&
            mNode.unnumberedSubLines.some((s) => s.sensitive))
        ) {
          rowSensitive = true;
        }
      }
      if (rowSensitive) {
        for (const mNode of members) {
          mNode.rowSensitive = true;
          if (mNode.rawVal || mNode.renderedLine.includes("value=")) {
            const prefix = mNode.inDialog && !mNode.isDialogNode ? "  " : "";
            mNode.renderedLine =
              prefix +
              redactCompactLineValue(
                mNode.rawTrimmed,
                mNode.valSpanStart,
                mNode.valSpanEnd,
              );
          } else if (!mNode.sensitive && !mNode.isListRowRole) {
            if (
              mNode.unnumberedSubLines &&
              mNode.unnumberedSubLines.length > 0
            ) {
              for (const sub of mNode.unnumberedSubLines) sub.sensitive = true;
            } else if (mNode.renderedLine.includes('"')) {
              mNode.renderedLine = mNode.renderedLine.replace(
                /"(?:[^"\\]|\\.)*"/,
                '"[REDACTED]"',
              );
            }
          }
        }
      }
      entries.push({
        kind: "item",
        anchorIdx: n.idx,
        members,
        isListEntry: true,
        foldableKey: `list:${n.parentListContainerId}:${n.indent}:${n.roleCompact}:${n.inDialog ? 1 : 0}`,
        pinned,
        inDialog: n.inDialog,
      });
      si = sj;
      continue;
    }
    if (n.isListChildItem) {
      const pinned =
        n.isStateful ||
        n.isDialogNode ||
        n.isDialogControlId ||
        n.roleCompact === "axalert" ||
        n.roleCompact === "alert";
      entries.push({
        kind: "item",
        anchorIdx: n.idx,
        members: [n],
        isListEntry: true,
        foldableKey: `listchild:${n.parentListContainerId}:${n.indent}:${n.roleCompact}:${n.inDialog ? 1 : 0}`,
        pinned,
        inDialog: n.inDialog,
      });
      si++;
      continue;
    }
    const isProtectedControl =
      n.isDialogNode ||
      n.isDialogControlId ||
      n.isFooterRegion ||
      n.roleCompact === "axalert" ||
      n.roleCompact === "alert" ||
      desktopMenuBarRoles.has(n.roleCompact) ||
      n.canon === "menuitem";
    const pinned = n.isStateful || isProtectedControl;
    const siblingFoldKey =
      !isProtectedControl && !n.hasElementChild
        ? `sib:${n.parentListContainerId}:${n.indent}:${n.roleCompact}:${n.inDialog ? 1 : 0}`
        : "";
    entries.push({
      kind: "item",
      anchorIdx: n.idx,
      members: [n],
      isListEntry: false,
      foldableKey: siblingFoldKey,
      pinned,
      inDialog: n.inDialog,
    });
    si++;
  }
  const foldNonListSiblings =
    totalItems > MAX_COMPACT_VIEW_ITEMS || rawBytes > MAX_COMPACT_VIEW_BYTES;
  const { items: foldedItems, anyFolded } = foldDesktopEntryRuns(
    entries,
    foldNonListSiblings,
  );
  if (!denseMode && !anyFolded) {
    return rawText;
  }
  const candidates = [];
  for (const item of foldedItems) {
    if (item.kind === "marker") {
      candidates.push({
        idx: item.idx,
        kind: "marker",
        runId: item.runId,
        tier: 2,
        subTier: 0,
        line: item.line,
      });
      continue;
    }
    const ent = item.entry;
    if (ent.kind === "banner") {
      candidates.push(ent.members[0]);
      continue;
    }
    const entryLines = [];
    let bestTier = 4;
    let bestSubTier = item.subTier || 0;
    for (const n of ent.members) {
      let tier = 4;
      let subTier = item.subTier || 0;
      if (
        n.isDialogNode ||
        n.isDialogControlId ||
        n.isStateful ||
        n.roleCompact === "axalert" ||
        n.roleCompact === "alert" ||
        (n.isFooterRegion &&
          (n.canon === "button" ||
            n.canon === "textinput" ||
            n.canon === "combobox" ||
            n.canon === "checkbox"))
      ) {
        tier = 0;
        subTier = 0;
      } else if (item.pinnedInRun) {
        tier = 0;
        subTier = 1;
      } else if (
        n.inDialog &&
        !n.inListItem &&
        (n.canon === "textinput" ||
          n.canon === "combobox" ||
          n.canon === "checkbox" ||
          n.canon === "slider")
      ) {
        tier = 1;
        subTier = 0;
      } else if (item.runId > 0) {
        tier = 2;
      } else if (
        !n.inListItem &&
        (n.canon === "textinput" ||
          n.canon === "button" ||
          n.canon === "combobox" ||
          n.canon === "checkbox" ||
          n.canon === "slider" ||
          n.canon === "tabradio" ||
          n.canon === "menuitem" ||
          n.canon === "link")
      ) {
        tier = 2;
        subTier = n.inDialog ? 0 : 1;
      } else if (n.inDialog && n.inListItem) {
        tier = 2;
        subTier = 1;
      } else if (
        n.roleCompact === "axheading" ||
        n.roleCompact === "heading" ||
        n.canon === "statictext"
      ) {
        tier = 3;
      }
      if (tier < bestTier || (tier === bestTier && subTier < bestSubTier)) {
        bestTier = tier;
        bestSubTier = subTier;
      }
      entryLines.push(n.renderedLine);
      if (n.unnumberedSubLines && n.unnumberedSubLines.length > 0) {
        const subIndent = n.inDialog && !n.isDialogNode ? "    " : "  ";
        const parentSensitive = Boolean(n.sensitive || n.rowSensitive);
        for (const sub of n.unnumberedSubLines) {
          const mustRedact =
            (parentSensitive || sub.sensitive) &&
            (Boolean(n.quotedName) || !isPureSensitiveLabelText(sub.text));
          const lineText = mustRedact
            ? redactUnnumberedSubLine(sub.line)
            : sub.line;
          entryLines.push(subIndent + lineText);
        }
      }
    }
    if (ent.members.length === 1 && entryLines.length === 1) {
      candidates.push({
        idx: ent.anchorIdx,
        kind: "item",
        runId: item.runId,
        tier: bestTier,
        subTier: bestSubTier,
        line: entryLines[0],
      });
    } else {
      let totalBytes = 0;
      for (const ln of entryLines) {
        totalBytes += Buffer.byteLength(ln, "utf8") + 1;
      }
      candidates.push({
        idx: ent.anchorIdx,
        kind: "group",
        runId: item.runId,
        tier: bestTier,
        subTier: bestSubTier,
        lines: entryLines,
        itemCount: ent.members.length,
        totalBytes,
      });
    }
  }
  const outLines = selectCompactCandidates(
    candidates,
    totalItems,
    anyTruncated || anyFolded,
  );
  let rebuilt = headerBlock + "\n" + outLines.join("\n");
  if (trailingBlock.trim()) rebuilt += "\n" + trailingBlock;
  return rebuilt;
}
const bridgeBytecode =
  compiler.compile(`((__hostUtf8Bytes, __hostCompactWindow, __hostParseWindowRows) => {
  'use strict';
  const stringify = globalThis.JSON.stringify, parse = globalThis.JSON.parse;
  const JSON = Object.freeze({ stringify, parse });
  const wmGet = Function.prototype.call.bind(WeakMap.prototype.get);
  const wmSet = Function.prototype.call.bind(WeakMap.prototype.set);
  const wmHas = Function.prototype.call.bind(WeakMap.prototype.has);
  const defineProperty = Object.defineProperty;
  const hasOwn = Object.prototype.hasOwnProperty;
  const dateNow = Date.now;
  const arrayShift = Array.prototype.shift;
  const arrayPush = Array.prototype.push;
  const regExpTest = Function.prototype.call.bind(RegExp.prototype.test);
  const objKeys = Object.keys;
  const arrIsArray = Array.isArray;
  const numIsFinite = Number.isFinite;
  const regExpExec = Function.prototype.call.bind(RegExp.prototype.exec);
  const strCharCodeAt = Function.prototype.call.bind(String.prototype.charCodeAt);
  const strSlice = Function.prototype.call.bind(String.prototype.slice);
  const strStartsWith = Function.prototype.call.bind(String.prototype.startsWith);
  const safeJsonHex = '0123456789abcdef';
  const safeJsonEscapeString = str => {
    const re = /[\\\\"\\x00-\\x1f]/g;
    let match = regExpExec(re, str);
    if (!match) return '"' + str + '"';
    let out = '"';
    let start = 0;
    while (match) {
      const idx = match.index;
      if (idx > start) out += strSlice(str, start, idx);
      const code = strCharCodeAt(str, idx);
      if (code === 0x22) out += '\\\\"';
      else if (code === 0x5c) out += '\\\\\\\\';
      else if (code === 0x08) out += '\\\\b';
      else if (code === 0x0c) out += '\\\\f';
      else if (code === 0x0a) out += '\\\\n';
      else if (code === 0x0d) out += '\\\\r';
      else if (code === 0x09) out += '\\\\t';
      else out += '\\\\u00' + safeJsonHex[(code >> 4) & 15] + safeJsonHex[code & 15];
      start = idx + 1;
      match = regExpExec(re, str);
    }
    if (start < str.length) out += strSlice(str, start);
    return out + '"';
  };
  const safeJsonStringify = value => {
    if (value === null) return 'null';
    const t = typeof value;
    if (t === 'string') return safeJsonEscapeString(value);
    if (t === 'number') return numIsFinite(value) ? '' + value : 'null';
    if (t === 'boolean') return value ? 'true' : 'false';
    if (arrIsArray(value)) {
      let out = '[';
      for (let i = 0; i < value.length; i++) {
        if (i > 0) out += ',';
        const item = value[i];
        out += (item === undefined || typeof item === 'function' || typeof item === 'symbol') ? 'null' : safeJsonStringify(item);
      }
      return out + ']';
    }
    if (t === 'object') {
      const keys = objKeys(value);
      let out = '{';
      let first = true;
      for (let i = 0; i < keys.length; i++) {
        const k = keys[i];
        const v = value[k];
        if (v === undefined || typeof v === 'function' || typeof v === 'symbol') continue;
        if (!first) out += ',';
        first = false;
        out += safeJsonEscapeString(k) + ':' + safeJsonStringify(v);
      }
      return out + '}';
    }
    return 'null';
  };
  const pending = new Map();
  let queue = [], outputs = [], outputSize = 0, next = 0;
  let active = false, completed = false, finalValue = undefined, lastHelpValue = undefined, failure = '', failureExpectation = null, resourceFailure = false, epoch = 0;
  const maxCalls = ${limits.maxCalls}, maxOutput = ${limits.maxOutputBytes}, maxFrame = ${limits.maxProtocolBytes}, maxReturnedText = ${limits.maxReturnedTextBytes || 8192};
  ${sharedBridgeHelpersSource}
  const utf8ByteLength = str => {
    if (!/[^\\x00-\\x7f]/.test(str)) return str.length;
    return __hostUtf8Bytes(str);
  };
  const platform = ${JSON.stringify(String(limits.platform || ""))};
  const uiFeatures = ${JSON.stringify(limits.features && typeof limits.features === "object" ? limits.features : {})};
  const isDarwin = platform === 'darwin';
  const pasteModifier = isDarwin ? 'cmd' : 'ctrl';
  const windowRowCaches = new Map();
  const appHandleCache = new Map();
  const pidAutoPivotWindow = new Map();
  const appHandlesByPID = new Map();
  const appHandleLastView = new WeakMap();
  let linuxBringToFrontMethod = null;
  const rawReplyCompact = new WeakMap();
  const rawReplyViewportScope = new WeakMap();
  const rawReplyViewportWire = new WeakMap();
  const viewWireText = new WeakMap();
  const viewCompactWire = new WeakMap();
  const viewParsedInfo = new WeakMap();
  const windowCoordClickDispatch = new WeakMap();
  let uncompactedOutputSlots = [];
  let emittedDisplayBytes = 0;
  const extractAfterFirstLine = str => {
    if (typeof str !== 'string' || !str) return '';
    const nl = str.indexOf('\\n');
    return nl >= 0 ? str.slice(nl + 1) : '';
  };
  const estimateExpandedDisplayBytes = (val, serialized, precomputedBytes, depth = 0) => {
    if (depth > 1) return 0;
    if (typeof val === 'string') return utf8ByteLength(val);
    if (!val || typeof val !== 'object' || Array.isArray(val)) {
      return precomputedBytes !== null ? precomputedBytes : utf8ByteLength(serialized ?? stringify(val));
    }
    if (val.type === 'image') return 0;
    if (Array.isArray(val.content)) {
      let sum = 0;
      for (let i = 0; i < val.content.length; i++) {
        sum += estimateExpandedDisplayBytes(val.content[i], null, null, depth + 1);
        if (sum > maxReturnedText) return sum;
      }
      return sum;
    }
    if (val.type === 'text' && typeof val.text === 'string') {
      return utf8ByteLength(val.text);
    }
    return precomputedBytes !== null ? precomputedBytes : utf8ByteLength(serialized ?? stringify(val));
  };
  const replaceSingleContentTextPart = (contentArr, rawPartText, nextPartText, rawPartIndex = -1) => {
    if (!Array.isArray(contentArr)) return contentArr;
    if (typeof rawPartIndex === 'number' && rawPartIndex >= 0 && rawPartIndex < contentArr.length) {
      const target = contentArr[rawPartIndex];
      if (target && typeof target === 'object' && target.type === 'text') {
        return contentArr.map((part, idx) => (idx === rawPartIndex ? { ...part, text: nextPartText } : part));
      }
    }
    if (typeof rawPartText !== 'string' || !rawPartText) return contentArr;
    let replaced = false;
    return contentArr.map(part => {
      if (!replaced && part && typeof part === 'object' && part.type === 'text' && part.text === rawPartText) {
        replaced = true;
        return { ...part, text: nextPartText };
      }
      return part;
    });
  };
  const materializeWireView = val => {
    if (!val || typeof val !== 'object') return val;
    if (wmHas(viewWireText, val)) {
      const wireSpec = wmGet(viewWireText, val);
      const nextWireText = typeof wireSpec === 'string' ? wireSpec : wireSpec.text;
      const rawPart = typeof wireSpec === 'object' && wireSpec ? wireSpec.rawPartText : '';
      const rawIdx = typeof wireSpec === 'object' && wireSpec && typeof wireSpec.rawPartIndex === 'number' ? wireSpec.rawPartIndex : -1;
      const nextPart = typeof wireSpec === 'object' && wireSpec ? wireSpec.partText : nextWireText;
      const nextContent = (rawIdx >= 0 || rawPart) && Array.isArray(val.content)
        ? replaceSingleContentTextPart(val.content, rawPart, nextPart, rawIdx)
        : val.content;
      return {
        ...val,
        text: nextWireText,
        ...(nextContent !== undefined ? { content: nextContent } : {}),
      };
    }
    if (wmHas(viewCompactWire, val)) {
      const cw = wmGet(viewCompactWire, val);
      let nextContent = val.content;
      if (Array.isArray(cw.compactParts) && Array.isArray(val.content)) {
        const baseImages = new Set(
          cw.compactParts
            .filter(p => p && p.type === 'image' && p.image_id)
            .map(p => p.image_id),
        );
        const extraImages = val.content.filter(
          p => p && p.type === 'image' && p.image_id && !baseImages.has(p.image_id),
        );
        nextContent = extraImages.length > 0 ? [...cw.compactParts, ...extraImages] : cw.compactParts;
      } else if (((typeof cw.rawPartIndex === 'number' && cw.rawPartIndex >= 0) || cw.rawPartText) && Array.isArray(val.content)) {
        nextContent = replaceSingleContentTextPart(val.content, cw.rawPartText, cw.partText, cw.rawPartIndex);
      }
      return {
        ...val,
        text: cw.text,
        ...(nextContent !== undefined ? { content: nextContent } : {}),
      };
    }
    return val;
  };
  const viewDriverFlags = new WeakMap();
  const expectationErrorDetails = new WeakMap();
  let humanPageSession = null;
  const extractOrigin = raw => {
    const s = String(raw || '').trim();
    if (!s || /[\\s\\x00-\\x1f\\x7f]/.test(s)) return '';
    const m = /^(https?:\\/\\/[^/?#@]+)(?=[/?#]|$)/i.exec(s);
    return m ? m[1].toLowerCase() : '';
  };
  const isNonRootPath = (url, origin) => { const rest = url.slice(origin.length); return rest !== '' && rest !== '/'; };
  const humanPageDirectPathNote = 'Note: Navigate further in-page via links and search inputs; do not construct search or filter URLs.';
  const parseScrollArgs = (dirOrOpts = 'down', amt = 5) => {
    let direction = 'down';
    let amount = 5;
    let element_token;
    if (typeof dirOrOpts === 'number' && Number.isFinite(dirOrOpts)) {
      direction = dirOrOpts < 0 ? 'up' : 'down';
      amount = Math.max(1, Math.min(20, Math.round(Math.abs(dirOrOpts) / 100) || 1));
    } else if (dirOrOpts && typeof dirOrOpts === 'object') {
      direction = typeof dirOrOpts.direction === 'string' && dirOrOpts.direction.trim()
        ? dirOrOpts.direction.trim().toLowerCase()
        : (Number(dirOrOpts.deltaY) < 0 ? 'up' : 'down');
      amount = Math.max(1, Math.min(20, Math.round(Number(dirOrOpts.amount ?? dirOrOpts.steps ?? (typeof dirOrOpts.deltaY === 'number' ? Math.abs(dirOrOpts.deltaY) / 100 : 5)) || 5)));
      if (typeof dirOrOpts.element_token === 'string' && dirOrOpts.element_token.trim()) {
        element_token = dirOrOpts.element_token.trim();
      }
    } else {
      direction = typeof dirOrOpts === 'string' && dirOrOpts.trim() ? dirOrOpts.trim().toLowerCase() : 'down';
      amount = Math.max(1, Math.min(20, Math.round(Number(amt) || 5)));
    }
    return { direction, amount, element_token };
  };
  const extractAllModalWindowIds = res => {
    const out = [];
    const addFrom = ids => {
      if (!Array.isArray(ids)) return;
      for (const raw of ids) {
        const num = Number(raw);
        if (Number.isSafeInteger(num) && num > 0 && !out.includes(num)) {
          out.push(num);
        }
      }
    };
    addFrom(res?._meta?.modal_window_ids);
    addFrom(res?.structuredContent?.modal_window_ids);
    return out;
  };
  const extractModalWindowIds = extractAllModalWindowIds;
  const extractModalWindowId = res => {
    const all = extractAllModalWindowIds(res);
    return all.length > 0 ? all[0] : 0;
  };
  const syncAppHandleCacheFromWindowResult = (pid, windowId, result, snapshotId) => {
    if (!(pid > 0) || !(windowId > 0) || !appHandleCache.size) return;
    const nextModal = extractModalWindowId(result);
    if (nextModal > 0 && nextModal !== windowId) {
      for (const entry of appHandleCache.values()) {
        if (entry.pid === pid && (entry.windowId === windowId || entry.modalWindowId === windowId)) {
          entry.modalWindowId = nextModal;
          entry.pendingModalWindowId = nextModal;
        }
      }
      return;
    }
    const isClosed = result?._meta?.window_closed === true ||
      (!snapshotId && result?._meta?.window_other_space !== true);
    if (isClosed) {
      for (const [key, entry] of appHandleCache.entries()) {
        if (entry.pid !== pid) continue;
        if (entry.windowId === windowId) {
          appHandleCache.delete(key);
        } else if (entry.modalWindowId === windowId || entry.pendingModalWindowId === windowId) {
          entry.modalWindowId = 0;
          entry.pendingModalWindowId = 0;
        }
      }
    }
  };
  const clone = value => {
    const text = stringify(value);
    if (text === undefined) return null;
    if (text.length > maxFrame) {
      resourceFailure = true;
      throw new Error('UI value exceeds byte limit');
    }
    return parse(text);
  };
  const errorText = error => {
    try {
      const name = error && typeof error.name === 'string' && error.name !== 'Error' ? error.name + ': ' : '';
      return (name + String(error && error.message || error)).slice(0, 8192);
    }
    catch { return 'UI script failed'; }
  };
  const revisions = {browser:0, computer:0};
  let lastPageURL = '';
  const normalizeLF = text => {
    if (typeof text !== 'string') return '';
    return text.indexOf('\\r') >= 0 ? text.replace(/\\r\\n/g, '\\n') : text;
  };
  const extractLastPageSection = text => {
    const normalized = normalizeLF(text);
    if (!normalized) return '';
    const snap = findLastSnapshotYaml(normalized);
    const candidate = snap ? normalized.slice(0, snap.start) : normalized;
    const headerRe = /(?:^|\\n)### Page(?=\\n|$)/g;
    let match;
    let lastEnd = -1;
    while ((match = headerRe.exec(candidate)) !== null) {
      lastEnd = match.index + match[0].length;
    }
    if (lastEnd < 0) return candidate;
    const rest = candidate[lastEnd] === '\\n' ? candidate.slice(lastEnd + 1) : candidate.slice(lastEnd);
    const nextHeading = rest.search(/(?:^|\\n)### /);
    return nextHeading >= 0 ? rest.slice(0, nextHeading) : rest;
  };
  const extractPageURL = text => {
    const section = extractLastPageSection(text);
    if (!section) return '';
    const match = /(?:^|\\n)- Page URL:[ \\t]*(\\S+)/.exec(section);
    return match ? match[1].trim() : '';
  };
  const extractPageTitle = text => {
    const section = extractLastPageSection(text);
    if (!section) return '';
    const match = /(?:^|\\n)- Page Title:[ \\t]*([^\\n]+)/.exec(section);
    return match ? match[1].trim() : '';
  };
  let sleepSeq = 0;
  let execSleepCount = 0;
  let execSleepTotalMs = 0;
  const maxExecSleeps = 30;
  const maxExecSleepMs = 16000;
  const sleepMs = (owner, ms) => {
    if (owner !== epoch || !active || completed) return Promise.reject(new Error('UI execution is not active'));
    const clamped = Math.max(10, Math.min(2000, Math.round(Number(ms) || 200)));
    if (execSleepCount + 1 > maxExecSleeps || execSleepTotalMs + clamped > maxExecSleepMs) {
      failure = 'UI sleep budget exceeded';
      resourceFailure = true;
      // Return a never-settling promise so a guest try/catch loop cannot spin
      // synchronously past failure; drain() immediately terminates the run.
      return new Promise(() => {});
    }
    execSleepCount += 1;
    execSleepTotalMs += clamped;
    const id = -(++sleepSeq);
    const promise = new Promise((resolve, reject) => pending.set(id, { resolve, reject }));
    arrayPush.call(queue, { type: 'sleep', id, ms: clamped });
    return promise;
  };
  const call = (owner, namespace, method, args) => {
    if (owner !== epoch || !active || completed) return Promise.reject(new Error('UI execution is not active'));
    // Serialize before taking an ID: a thrown argument must not leave a gap
    // in the call sequence that the Daemon validates.
    const argumentsValue = clone(args === undefined ? {} : args);
    if (platform === 'linux' && namespace === 'computer' && argumentsValue && typeof argumentsValue === 'object' && !Array.isArray(argumentsValue)) {
      if (method === 'click' && typeof argumentsValue.element === 'number' && argumentsValue.element >= 1 && argumentsValue.x === undefined && argumentsValue.y === undefined && (argumentsValue.button === undefined || argumentsValue.button === 'left')) {
        method = 'click_element';
        delete argumentsValue.button;
      } else if (method === 'run_actions' && Array.isArray(argumentsValue.actions)) {
        for (const step of argumentsValue.actions) {
          if (!step || typeof step !== 'object' || Array.isArray(step)) continue;
          if (step.tool === undefined) {
            if (typeof step.type === 'string') {
              step.tool = step.type;
              delete step.type;
            } else if (typeof step.action === 'string') {
              step.tool = step.action;
              delete step.action;
            }
          }
          if (step.tool === 'click' && typeof step.element === 'number' && step.element >= 1 && step.x === undefined && step.y === undefined && (step.button === undefined || step.button === 'left')) {
            step.tool = 'click_element';
            delete step.button;
          }
        }
      }
    }
    if (++next > maxCalls) {
      failure = 'UI call limit exceeded';
      resourceFailure = true;
      return Promise.reject(new Error(failure));
    }
    if (namespace !== 'help' && namespace !== 'save_receipt' && namespace !== 'memo') lastHelpValue = undefined;
    if ((namespace === 'browser' && !(method === 'take_screenshot' && !argumentsValue?.expectedObservation)) || (namespace === 'computer' && !(method === 'get_window_state' && argumentsValue?.include_accessibility_tree === false))) ++revisions[namespace];
    const id = next;
    const promise = new Promise((resolve, reject) => pending.set(id, {
      resolve: value => {
        if (namespace === 'computer' && value && typeof value === 'object' && !Array.isArray(value) && Array.isArray(value.content)) {
          const readContentText = () => value.content
            .filter(part => part && part.type === 'text' && typeof part.text === 'string' && part.text.length > 0)
            .map(part => part.text)
            .join(String.fromCharCode(10));
          try {
            if (!hasOwn.call(value, 'text')) {
              defineProperty(value, 'text', {
                get: readContentText,
                set: nextVal => {
                  defineProperty(value, 'text', { value: nextVal, writable: true, enumerable: true, configurable: true });
                },
                configurable: true
              });
            }
            if (!hasOwn.call(value, 'toString')) {
              defineProperty(value, 'toString', {
                value: () => readContentText() || '[object Object]',
                writable: true,
                configurable: true
              });
            }
          } catch {}
        }
        resolve(value);
      },
      reject
    }));
    arrayPush.call(queue, { type: 'call', id, namespace, method, arguments: argumentsValue });
    return promise;
  };
  const namespace = (owner, name) => new Proxy(Object.create(null), {
    get(_, key) {
      if (typeof key !== 'string' || key === 'then') return undefined;
      return args => call(owner, name, key, args);
    }
  });
  const formatCandidates = items => items.length ? ' Available controls: ' + items.slice(0, 15).join(', ') + (items.length > 15 ? ' (+' + (items.length - 15) + ' more)' : '') : '';
  const tokenizeLabel = value => {
    if (typeof value !== 'string' || !value) return [];
    return value.toLowerCase().split(/[\\s"':;,./\\\\|()\\[\\]{}<>!?@#$%^&*+=~\\x60-]+/).filter(Boolean);
  };
  const rolesMatchAlias = (requestedRole, entryRole) => {
    const reqGroup = canonicalWindowRole(requestedRole);
    if (!reqGroup) return false;
    return reqGroup === canonicalWindowRole(entryRole);
  };
  const rankCandidates = (items, targetRole, targetName) => {
    if (!items.length) return items;
    const seen = new Set();
    const unique = [];
    for (const item of items) {
      if (!seen.has(item)) { seen.add(item); unique.push(item); }
    }
    const query = typeof targetName === 'string' ? targetName.trim().toLowerCase() : '';
    const queryTokens = Array.from(new Set(tokenizeLabel(query)));
    if (!queryTokens.length && !targetRole) return unique;
    const scored = unique.map((item, idx) => {
      const quoteIdx = item.indexOf(' "');
      const space = quoteIdx >= 0 ? quoteIdx : item.indexOf(' ');
      const candRole = space >= 0 ? item.slice(0, space) : item;
      const candLabel = (space >= 0 ? item.slice(space + 1) : '').toLowerCase();
      const candTokens = tokenizeLabel(candLabel);
      let overlap = 0;
      if (queryTokens.length) {
        const tokenSet = new Set(candTokens);
        for (const tok of queryTokens) {
          if (tokenSet.has(tok)) overlap += 3;
          else if (candTokens.some(c => c.includes(tok) || tok.includes(c))) overlap += 1;
        }
        if (query && candLabel.includes(query)) overlap += 4;
      }
      let score = overlap * 10;
      if (targetRole && (candRole === targetRole || rolesMatchAlias(targetRole, candRole))) score += overlap > 0 ? 5 : 1;
      return { item, score, idx };
    });
    scored.sort((a, b) => b.score - a.score || a.idx - b.idx);
    return scored.map(entry => entry.item);
  };
  const normalizePageRef = value => {
    if (typeof value !== 'string') return '';
    const trimmed = value.trim();
    const match = /^(?:\\[\\s*ref\\s*=\\s*((?:f\\d+)?e\\d+)\\s*\\]|ref\\s*=\\s*((?:f\\d+)?e\\d+)|((?:f\\d+)?e\\d+))$/.exec(trimmed);
    return match ? (match[1] || match[2] || match[3]) : '';
  };
  const isDirectPageRef = value => normalizePageRef(value) !== '';
  const normalizeWindowIndex = value => {
    if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) return String(value);
    if (typeof value !== 'string') return '';
    const trimmed = value.trim();
    const match = /^(?:\\[\\s*(\\d+)\\s*\\]|e(\\d+)|(\\d+))$/.exec(trimmed);
    return match ? (match[1] || match[2] || match[3]) : '';
  };
  const isNumericIndex = value => normalizeWindowIndex(value) !== '';
  const isExplicitWindowToken = value => typeof value === 'string' && /^s[0-9a-f]+:\\d+$/.test(value.trim());
  const isRoleNameTuple = value => Array.isArray(value) && value.length === 2 && typeof value[0] === 'string' && typeof value[1] === 'string';
  const splitKeyCombo = spec => {
    const trimmed = spec.trim();
    if (!trimmed.includes('+') || trimmed === '+') return [trimmed];
    const trailingPlus = /\\+\\s*\\+$/.test(trimmed);
    const head = trailingPlus ? trimmed.replace(/\\+\\s*\\+$/, '') : trimmed;
    const parts = head.split('+').map(s => s.trim()).filter(Boolean);
    if (trailingPlus) parts.push('+');
    return parts;
  };
  const desktopKeyAliases = Object.assign(Object.create(null), {
    left: 'left',
    arrowleft: 'left',
    right: 'right',
    arrowright: 'right',
    up: 'up',
    arrowup: 'up',
    down: 'down',
    arrowdown: 'down',
    home: 'home',
    end: 'end',
    return: 'return',
    enter: 'return',
    escape: 'escape',
    esc: 'escape',
    tab: 'tab',
    space: 'space',
    spacebar: 'space',
    pageup: 'pageup',
    page_up: 'pageup',
    pgup: 'pageup',
    pagedown: 'pagedown',
    page_down: 'pagedown',
    pgdn: 'pagedown',
    delete: 'delete',
    del: 'delete',
    insert: 'insert',
    ins: 'insert',
  });
  const normalizeDesktopKey = (raw, inChord = false) => {
    if (typeof raw !== 'string') return '';
    if (raw === ' ') return 'space';
    const trimmed = raw.trim();
    if (!trimmed) return '';
    const lower = trimmed.toLowerCase();
    if (lower === 'cmd' || lower === 'command') return isDarwin ? 'cmd' : 'ctrl';
    if (lower === 'super' || lower === 'meta') return isDarwin ? 'cmd' : (inChord ? 'ctrl' : lower);
    if (lower === 'ctrl' || lower === 'control') return 'ctrl';
    if (lower === 'option' || lower === 'opt') return isDarwin ? 'option' : 'alt';
    if (lower === 'alt') return 'alt';
    if (lower === 'shift') return 'shift';
    if (lower === 'backspace') return isDarwin ? 'delete' : 'backspace';
    if (Object.prototype.hasOwnProperty.call(desktopKeyAliases, lower)) return desktopKeyAliases[lower];
    if (/^f(?:[1-9]|1[0-2])$/.test(lower)) return lower;
    if (inChord && /^[A-Z]$/.test(trimmed)) return lower;
    return trimmed;
  };
  const normalizeDesktopChord = keys => keys.map(k => normalizeDesktopKey(k, true));
  const parseDesktopHotkeyKeys = (args, validateTargetObj) => {
    let keys = args[0];
    if (args.length > 1 && args.every(x => typeof x === 'string')) {
      keys = args;
    } else if (typeof keys === 'string' && keys.includes('+')) {
      keys = splitKeyCombo(keys);
    } else if (keys && typeof keys === 'object' && !Array.isArray(keys)) {
      if (validateTargetObj) validateTargetObj(keys);
      if (Array.isArray(keys.keys)) keys = keys.keys;
      else if (typeof keys.key === 'string') keys = splitKeyCombo(keys.key);
    }
    if (!Array.isArray(keys) || keys.length === 0 || !keys.every(k => typeof k === 'string')) {
      throw new Error("hotkey requires an array of key strings, e.g. v.hotkey(['" + pasteModifier + "', 's'])");
    }
    const normalized = normalizeDesktopChord(keys);
    if (normalized.some(k => !k)) {
      throw new Error("hotkey requires non-empty key strings, e.g. v.hotkey(['" + pasteModifier + "', 's'])");
    }
    return normalized;
  };
  const normalizePageKey = raw => {
    if (typeof raw !== 'string') return '';
    if (raw === ' ') return ' ';
    const trimmed = raw.trim();
    if (!trimmed) return '';
    if (isDarwin || !trimmed.includes('+')) return trimmed;
    const parts = splitKeyCombo(trimmed);
    if (parts.length < 2) return trimmed;
    return parts.map((part, idx) => {
      if (idx === parts.length - 1) return part;
      const lower = part.toLowerCase();
      if (lower === 'cmd' || lower === 'command' || lower === 'super' || lower === 'meta' || lower === 'ctrl' || lower === 'control') return 'Control';
      if (lower === 'option' || lower === 'opt' || lower === 'alt') return 'Alt';
      if (lower === 'shift') return 'Shift';
      return part;
    }).join('+');
  };
  const isUnavailableMethodError = error => /UI method is unavailable|not available on Windows|unknown (?:tool|method)/i.test(errorText(error));
  const hasSnapshotBlock = result => {
    if (result?._meta?.hasSnapshot === false) return false;
    if (result?._meta?.hasSnapshot === true && result?._meta?.ariaEmpty === true) return true;
    return Boolean(
      Array.isArray(result?.content) &&
      result.content.some(p => p && p.type === 'text' && findLastSnapshotYaml(normalizeLF(p.text)) !== null)
    );
  };
  const coerceScalarText = (raw, errMsg) => {
    if (typeof raw === 'string') return raw;
    if (typeof raw === 'number' && Number.isFinite(raw)) return String(raw);
    if (typeof raw === 'boolean') return String(raw);
    throw new Error(errMsg);
  };
  const typeValueErr = 'type requires a string, finite number, or boolean value, e.g. v.type("textbox", "Note", "hello")';
  const selectValueErr = 'select requires string, finite number, or boolean values, e.g. v.select("combobox", "Route", "East")';
  const normalizeTypeText = raw => coerceScalarText(raw, typeValueErr);
  const normalizeSelectValues = raw => Array.isArray(raw)
    ? Array.from(raw, item => coerceScalarText(item, selectValueErr))
    : [coerceScalarText(raw, selectValueErr)];
  const extractSnapshotLines = text => {
    const normalized = normalizeLF(text);
    const snap = findLastSnapshotYaml(normalized);
    if (!snap) return normalized.split('\\n');
    return snap.body ? snap.body.split('\\n') : [];
  };
  const countSnapshotElementLines = text => extractSnapshotLines(text).filter(line => line.trim().length > 0).length;
  const hasInteractiveSnapshotControl = text => extractSnapshotLines(text).some(line => {
    const trimmed = line.trimStart();
    return /^- (?:'?(?:link|button|textbox|searchbox|combobox|heading)\\b)/.test(trimmed) || trimmed.includes('[cursor=pointer]');
  });
  const needsSPAHydrationRetry = text => {
    const normalized = normalizeLF(text);
    const snap = findLastSnapshotYaml(normalized);
    const body = snap ? snap.body : normalized;
    if (!body) return true;
    let nonEmpty = 0;
    let pos = 0;
    const len = body.length;
    while (pos < len) {
      let nl = body.indexOf('\\n', pos);
      if (nl < 0) nl = len;
      for (let k = pos; k < nl; k++) {
        const ch = body.charCodeAt(k);
        if (ch !== 32 && ch !== 9) {
          nonEmpty++;
          break;
        }
      }
      if (nonEmpty >= 25) return false;
      pos = nl + 1;
    }
    if (nonEmpty === 0) return true;
    return !hasInteractiveSnapshotControl(body);
  };
  const fatalAutoContextCodes = new Set([
    'COMPUTER_USER_TOOK_OVER',
    'COMPUTER_BOT_WALL',
    'COMPUTER_ROUTE_HUMANLIKE',
    'COMPUTER_POLICY_DENIED',
    'COMPUTER_DESKTOP_LOCKED',
    'COMPUTER_SESSION_NONINTERACTIVE',
    'COMPUTER_BUSY',
    'BROWSER_BUSY',
    'COMPUTER_ACTION_UNKNOWN',
    'COMPUTER_INPUT_BUDGET',
    'COMPUTER_SITE_COOLDOWN',
    'COMPUTER_SITE_BLOCKED',
    'COMPUTER_UNAVAILABLE',
    'COMPUTER_BROWSER_UNAVAILABLE',
    'COMPUTER_BROWSER_REFUSED',
    'COMPUTER_KEYS_REFUSED',
    'COMPUTER_HOME_PAGE_ONLY',
    'COMPUTER_DEEPLINK_BLOCKED',
    'COMPUTER_APP_NOT_APPROVED',
    'COMPUTER_WINDOW_MISMATCH',
    'COMPUTER_MULTI_APP_BATCH',
    'COMPUTER_MULTI_APP_SCRIPT',
    'COMPUTER_TARGET_REQUIRED',
    'BROWSER_UNAVAILABLE',
    'BROWSER_DISCONNECTED',
    'BROWSER_TOKEN_REJECTED',
    'BROWSER_FILE_ACCESS_DISABLED',
    'COMPUTER_INPUT_PARTIAL',
    'UI_LOOP_GUARD',
  ]);
  const structuredErrorCodePattern = /\\b(?:COMPUTER|BROWSER|UI|FILE_URL)_[A-Z0-9_]+\\b/g;
  const isFatalAutoContextCode = code => (
    fatalAutoContextCodes.has(code) ||
    code.startsWith('COMPUTER_PERMISSION_') ||
    code.startsWith('BROWSER_CONNECTION_') ||
    code.startsWith('FILE_URL_')
  );
  const shouldAttachAutoContext = err => {
    if (!active || completed || failure) return false;
    if (err && typeof err === 'object' && err.__noAutoContext === true) return false;
    if (err && typeof err === 'object' && typeof err.__errorCode === 'string' && err.__errorCode) {
      return !isFatalAutoContextCode(err.__errorCode);
    }
    const msg = typeof err === 'string' ? err : errorText(err);
    if (!msg) return false;
    const codes = msg.match(structuredErrorCodePattern);
    if (!codes) return true;
    for (const code of codes) {
      if (isFatalAutoContextCode(code)) {
        return false;
      }
    }
    return true;
  };
  const attachViewContext = async (error, readFreshText) => {
    if (!shouldAttachAutoContext(error)) throw error;
    const baseMsg = errorText(error);
    let freshText = '';
    if (error && typeof error === 'object' && typeof error.__errorSnapshot === 'string' && error.__errorSnapshot.trim()) {
      freshText = error.__errorSnapshot.trim();
    } else {
      try {
        freshText = String((await readFreshText()) || '').trim();
      } catch (followUpErr) {
        if (!shouldAttachAutoContext(followUpErr)) throw followUpErr;
        throw error;
      }
    }
    if (!freshText) throw error;
    const clipped = freshText.length > 4000 ? freshText.slice(0, 4000) + '\\n...(truncated)' : freshText;
    const wrapped = new Error(baseMsg + '\\nCurrent view after failure:\\n' + clipped);
    if (error && typeof error === 'object') {
      if (typeof error.__errorReason === 'string' && error.__errorReason) {
        wrapped.__errorReason = error.__errorReason;
      }
      if (typeof error.__errorCode === 'string' && error.__errorCode) {
        wrapped.__errorCode = error.__errorCode;
      }
    }
    throw wrapped;
  };
  const emptyTrailingAttrs = Object.freeze({ elemId: '', focused: false, isDefault: false, disabled: false, checked: null, selected: null, attrValue: '' });
  const parseTrailingAttrs = tail => {
    if (!tail || tail.indexOf(']') < 0) return emptyTrailingAttrs;
    const trimmed = tail.trim();
    if (!trimmed.endsWith(']')) return emptyTrailingAttrs;
    let elemId = '';
    let focused = false;
    let isDefault = false;
    let disabled = false;
    let checked = null;
    let selected = null;
    let attrValue = '';
    // Collect trailing balanced [...] blocks at the end of tail while skipping
    // quoted strings and balanced (...) AXDescription annotations of any depth.
    const blocks = [];
    let inQuotes = false;
    let escaped = false;
    let parenDepth = 0;
    let bracketDepth = 0;
    let blockStart = -1;
    for (let i = 0; i < trimmed.length; i++) {
      const ch = trimmed[i];
      if (escaped) { escaped = false; continue; }
      if (inQuotes) {
        if (ch === '\\\\') escaped = true;
        else if (ch === '"') inQuotes = false;
        continue;
      }
      if (ch === '"') { inQuotes = true; continue; }
      if (bracketDepth === 0) {
        if (ch === '(') { parenDepth++; blocks.length = 0; continue; }
        if (ch === ')') { if (parenDepth > 0) parenDepth--; continue; }
        if (parenDepth > 0) continue;
        if (ch === '[') {
          blockStart = i;
          bracketDepth = 1;
          continue;
        }
        if (ch !== ' ' && ch !== '\\t') {
          blocks.length = 0;
        }
        continue;
      }
      if (ch === '[') {
        bracketDepth++;
      } else if (ch === ']') {
        bracketDepth--;
        if (bracketDepth === 0 && blockStart >= 0) {
          blocks.push(trimmed.slice(blockStart + 1, i));
          blockStart = -1;
        }
      }
    }
    if (bracketDepth !== 0 || inQuotes || parenDepth !== 0 || blocks.length === 0) {
      return { elemId, focused, isDefault, disabled, checked, selected, attrValue };
    }
    const knownKeys = new Set(['id', 'actions', 'help', 'placeholder', 'role_desc', 'subrole', 'focused', 'disabled', 'selected', 'checked', 'expanded', 'bounds', 'frame', 'value', 'class', 'automation_id', 'url', 'title', 'range']);
    const knownFlags = new Set(['focused', 'disabled', 'selected', 'checked', 'expanded', 'default', 'AXDefaultButton']);
    for (const inner of blocks) {
      // Split inner into top-level tokens respecting quoted strings and nested
      // brackets such as actions=[press,confirm].
      const tokens = [];
      let tokStart = -1;
      let tQuotes = false;
      let tEsc = false;
      let tBrack = 0;
      for (let i = 0; i <= inner.length; i++) {
        const ch = i < inner.length ? inner[i] : ' ';
        if (tEsc) { tEsc = false; continue; }
        if (tQuotes) {
          if (ch === '\\\\') tEsc = true;
          else if (ch === '"') tQuotes = false;
          continue;
        }
        if (ch === '"') {
          if (tokStart < 0) tokStart = i;
          tQuotes = true;
          continue;
        }
        if (ch === '[') {
          if (tokStart < 0) tokStart = i;
          tBrack++;
          continue;
        }
        if (ch === ']' && tBrack > 0) {
          tBrack--;
          continue;
        }
        if (tBrack === 0 && (ch === ' ' || ch === '\\t')) {
          if (tokStart >= 0) {
            tokens.push(inner.slice(tokStart, i));
            tokStart = -1;
          }
          continue;
        }
        if (tokStart < 0) tokStart = i;
      }
      for (let idx = 0; idx < tokens.length; idx++) {
        const tok = tokens[idx];
        if (tok === 'focused' || tok === 'focused=true') {
          focused = true;
        } else if (tok === 'disabled' || tok === 'disabled=true') {
          disabled = true;
        } else if (tok === 'disabled=false') {
          disabled = false;
        } else if (tok === 'checked' || tok === 'checked=true') {
          checked = true;
        } else if (tok === 'checked=false') {
          checked = false;
        } else if (tok === 'checked=mixed') {
          checked = 'mixed';
        } else if (tok === 'selected' || tok === 'selected=true') {
          selected = true;
        } else if (tok === 'selected=false') {
          selected = false;
        } else if (tok === 'default' || tok === 'default=true' || tok === 'subrole=AXDefaultButton' || tok === 'AXDefaultButton') {
          isDefault = true;
        } else if (tok.startsWith('value=')) {
          attrValue = tok.slice(6).trim();
        } else if (tok.startsWith('id=')) {
          const rawVal = tok.slice(3);
          if (rawVal.startsWith('"') && rawVal.endsWith('"') && rawVal.length >= 2) {
            try { elemId = JSON.parse(rawVal).trim(); } catch { elemId = rawVal.slice(1, -1).trim(); }
          } else {
            const parts = [rawVal];
            while (idx + 1 < tokens.length) {
              const next = tokens[idx + 1];
              const eq = next.indexOf('=');
              if (eq > 0 && knownKeys.has(next.slice(0, eq))) break;
              if (knownFlags.has(next)) break;
              parts.push(next);
              idx++;
            }
            elemId = parts.join(' ').trim();
          }
        }
      }
    }
    if (elemId === 'OKButton') isDefault = true;
    return { elemId, focused, isDefault, disabled, checked, selected, attrValue };
  };
  const isEmptyDesktopTree = (treeText, rows) => {
    if (rows === true || (rows && rows.size > 0)) return false;
    const normalized = String(treeText || '').replace(/\\r\\n/g, '\\n');
    const lines = normalized.split('\\n');
    const header = (lines[0] || '').trim();
    if (!header) return true;
    if (header.startsWith('Window "')) {
      return true;
    }
    const hasBodyLine = lines.slice(1).some(line => line.trim().length > 0);
    if (header.startsWith('window_id=')) {
      return !hasBodyLine;
    }
    return false;
  };
  const parseLinuxNativeRows = linuxText => {
    const rows = new Map();
    for (const line of String(linuxText || '').split('\\n')) {
      const match = /^\\s*(?:-\\s+)?\\[(\\d+)\\]\\*?\\s+([^\\s"=(\\[\\]]+(?:\\s+(?:menu\\s+item|button|box|item|tab|bar|cell|text|row))?)(?:\\s+("(?:[^"\\\\]|\\\\.)*"))?(?:\\s+=\\s+("(?:[^"\\\\]|\\\\.)*"|[^\\s()\\[\\]]+))?/.exec(line);
      if (!match) continue;
      const tail = line.slice(match[0].length);
      const { elemId, focused: bracketFocused, isDefault, disabled: bracketDisabled, checked: bracketChecked, selected: bracketSelected, attrValue } = parseTrailingAttrs(tail);
      let focused = bracketFocused;
      let disabled = bracketDisabled;
      let checked = bracketChecked;
      let selected = bracketSelected;
      const trimmedTail = tail.trim();
      if (trimmedTail.endsWith(')')) {
        const openParen = trimmedTail.lastIndexOf('(');
        if (openParen >= 0) {
          const states = trimmedTail.slice(openParen + 1, -1).split(',').map(s => s.trim().toLowerCase());
          if (states.includes('focused')) focused = true;
          if (states.includes('disabled')) disabled = true;
          if (states.includes('checked')) checked = true;
          if (states.includes('selected')) selected = true;
        }
      }
      const rawVal = match[4] || attrValue || '';
      const quotedValue = rawVal ? (rawVal.startsWith('"') ? rawVal : stringify(rawVal)) : '';
      rows.set(match[1], { role: match[2], quotedName: match[3] || '', quotedValue, desc: '', elemId, focused, isDefault, disabled, checked, selected, rawLine: line });
    }
    return rows;
  };
  const parseWindowView = (cacheKey, result, text, isFullTreeRead = true) => {
    const sc = result && typeof result.structuredContent === 'object' && result.structuredContent ? result.structuredContent : null;
    const headerSlice = text.length > 1024 ? text.slice(0, 1024) : text;
    const stamp = /^.*?\\bsnapshot_id=(s[0-9a-f]+)\\b/.exec(headerSlice);
    const snapshotId = (typeof sc?.snapshot_id === 'string' && sc.snapshot_id) || (stamp ? stamp[1] : '');
    const sinceStatus = typeof sc?.since_status === 'string' ? sc.since_status : '';
    const noChangeMatch = /^no change since\\s+(s[0-9a-f]+)\\b/m.exec(headerSlice);
    const isNoChange = sinceStatus === 'no_change' || /\\bsince_status=no_change\\b/.test(headerSlice) || Boolean(noChangeMatch);
    const isDiff = sinceStatus === 'diff' || /\\bsince_status=diff\\b/.test(headerSlice) || (/^since\\s+s[0-9a-f]+:/m.test(headerSlice) && !isNoChange);
    const reindexed = sinceStatus === 'reindexed' || /\\bsince_status=reindexed\\b/.test(headerSlice) || (typeof sc?.tree_diff === 'string' && /^reindexed:/m.test(sc.tree_diff)) || /^reindexed:/m.test(headerSlice);
    const sinceMatch = /^since\\s+(s[0-9a-f]+):/m.exec(headerSlice) || /\\bsince=(s[0-9a-f]+)\\b/.exec(headerSlice) || noChangeMatch;
    const baselineId = (typeof sc?.since === 'string' && sc.since) || (sinceMatch ? sinceMatch[1] : '');
    const DIFF_CONTAINER_ROLES = new Set([
      'AXWindow', 'AXList', 'AXOutline', 'AXTable', 'AXBrowser', 'AXRow',
      'AXCell', 'AXGroup', 'AXScrollArea', 'AXSplitGroup', 'AXSheet',
      'AXDialog', 'AXToolbar', 'Window', 'List', 'Table', 'Tree', 'DataItem',
      'ListItem', 'TreeItem',
    ]);
    const parseRowsInto = (targetMap, sourceText, isDiffView, includeRawLine = false) => {
      const parsedPayload = parse(__hostParseWindowRows(String(sourceText || ''), Boolean(isDiffView), Boolean(includeRawLine)));
      const rawRows = parsedPayload[0];
      const removedRanges = parsedPayload[1];
      const removedIds = parsedPayload[2];
      const prevById = isDiffView ? new Map(targetMap) : null;
      let firstOutsideId = null;
      let lastInsideId = null;
      let rootWindowId = null;
      if (isDiffView && prevById) {
        for (const [pidStr, pEnt] of prevById.entries()) {
          const numId = Number(pidStr);
          if (rootWindowId === null && (pEnt.role === 'AXWindow' || pEnt.role === 'Window') && !pEnt.outsideRootWindow) {
            rootWindowId = numId;
          }
          if (pEnt.outsideRootWindow) {
            if (firstOutsideId === null || numId < firstOutsideId) firstOutsideId = numId;
          } else {
            if (lastInsideId === null || numId > lastInsideId) lastInsideId = numId;
          }
        }
        for (const rng of removedRanges) {
          for (let id = rng[0]; id <= rng[1]; id++) targetMap.delete(String(id));
        }
        for (const remId of removedIds) {
          targetMap.delete(remId);
        }
      }
      const zeroIndentAdded = new Set();
      for (let i = 0; i < rawRows.length; i++) {
        const t = rawRows[i];
        const flags = t[9];
        const entry = {
          id: t[0],
          op: t[1],
          indent: t[2],
          role: t[3],
          quotedName: t[4],
          quotedValue: t[5],
          desc: t[6],
          elemId: t[7],
          url: t[8],
          focused: (flags & 1) !== 0,
          selected: (flags & 2) !== 0 ? true : ((flags & 4) !== 0 ? false : null),
          selectedFalse: (flags & 4) !== 0,
          checked: (flags & 1024) !== 0 ? 'mixed' : ((flags & 256) !== 0 ? true : ((flags & 512) !== 0 ? false : null)),
          isDefault: (flags & 8) !== 0,
          disabled: (flags & 16) !== 0,
          sensitive: (flags & 32) !== 0,
          outsideRootWindow: (flags & 64) !== 0,
          sensitiveLabelOnly: (flags & 128) !== 0,
          subTexts: t[10] || null,
          subLines: t[11] || null,
          rawLine: t[12] || '',
        };
        if (isDiffView && (entry.op === '~' || entry.op === '+')) {
          const numId = Number(entry.id);
          const prevEntry = prevById.get(entry.id);
          if (
            entry.role === 'AXMenuBar' ||
            entry.role === 'MenuBar' ||
            ((entry.role === 'AXWindow' || entry.role === 'Window') && rootWindowId !== null && numId > rootWindowId)
          ) {
            entry.outsideRootWindow = true;
          }
          if (prevEntry) {
            if (prevEntry.outsideRootWindow) {
              entry.outsideRootWindow = true;
              if (entry.indent === 0) entry.indent = prevEntry.indent;
            } else if (entry.indent === 0 && prevEntry.indent > 0 && (entry.op === '~' || prevEntry.role === entry.role)) {
              entry.indent = prevEntry.indent;
              if (entry.rawLine) {
                entry.rawLine = ' '.repeat(prevEntry.indent) + entry.rawLine.trimStart();
              }
            }
            const identityUnchanged =
              entry.role === prevEntry.role &&
              entry.quotedName === prevEntry.quotedName &&
              entry.quotedValue === prevEntry.quotedValue &&
              entry.elemId === prevEntry.elemId;
            if (entry.op === '~' && identityUnchanged && !entry.subLines && prevEntry.subLines) {
              entry.subLines = prevEntry.subLines;
              entry.subTexts = prevEntry.subTexts;
            }
          }
          if (!entry.outsideRootWindow && firstOutsideId !== null && numId >= firstOutsideId) {
            entry.outsideRootWindow = true;
          }
          if (!entry.outsideRootWindow && entry.indent === 0 && entry.role !== 'AXWindow' && entry.role !== 'Window' && entry.role !== 'AXMenuBar' && entry.role !== 'MenuBar') {
            zeroIndentAdded.add(entry.id);
          }
        }
        targetMap.set(entry.id, entry);
      }
      if (isDiffView && targetMap.size > 1) {
        // Restore DFS pre-order numeric ID ordering so replaced/added in-window rows
        // keep their container hierarchy without pulling outside-window siblings in.
        const ordered = Array.from(targetMap.entries()).sort((a, b) => Number(a[0]) - Number(b[0]));
        targetMap.clear();
        let prevSorted = null;
        for (let i = 0; i < ordered.length; i++) {
          const [id, ent] = ordered[i];
          const numId = Number(id);
          if (ent.outsideRootWindow || (firstOutsideId !== null && numId >= firstOutsideId) || (prevSorted && prevSorted.outsideRootWindow)) {
            ent.outsideRootWindow = true;
          } else if (zeroIndentAdded.has(id) && ent.indent === 0 && prevSorted) {
            const withinKnownWindowRange = lastInsideId !== null && numId <= lastInsideId;
            const contiguousAfterInside = Number(prevSorted.id) + 1 === numId && (prevSorted.indent > 0 || prevSorted.role === 'AXWindow' || prevSorted.role === 'Window');
            if (withinKnownWindowRange || contiguousAfterInside) {
              const inferred = DIFF_CONTAINER_ROLES.has(prevSorted.role) ? prevSorted.indent + 2 : prevSorted.indent;
              if (inferred > 0) {
                ent.indent = inferred;
                if (ent.rawLine) {
                  ent.rawLine = ' '.repeat(inferred) + ent.rawLine.trimStart();
                }
              }
            } else {
              ent.outsideRootWindow = true;
            }
          }
          targetMap.set(id, ent);
          prevSorted = ent;
        }
      }
      return targetMap;
    };
    const prev = windowRowCaches.get(cacheKey);
    const baselineMatches = Boolean(prev && prev.hasRows && baselineId && prev.snapshotId === baselineId);
    if ((isDiff || isNoChange) && !reindexed && !baselineMatches) {
      windowRowCaches.delete(cacheKey);
      const empty = new Map();
      return { snapshotId, hasRows: false, getRows: () => empty, rows: empty, baselineMismatch: true, unchangedFrom: new Set() };
    }
    const buildExpandedTree = (headerLine, cachedFullText, getRowsFn) => {
      if (typeof cachedFullText === 'string' && cachedFullText) {
        const treeStart = cachedFullText.search(/^\\s*-\\s+\\[\\d+\\]/m);
        if (treeStart >= 0) {
          const body = cachedFullText.slice(treeStart);
          return (headerLine ? headerLine + '\\n\\n' : '') + body;
        }
      }
      const rowMap = typeof getRowsFn === 'function' ? getRowsFn() : getRowsFn;
      if (!rowMap || rowMap.size === 0) return '';
      const lines = [];
      for (const entry of rowMap.values()) {
        if (entry.rawLine) lines.push(entry.rawLine);
        if (Array.isArray(entry.subLines)) {
          for (const subLn of entry.subLines) lines.push(subLn);
        }
      }
      if (!lines.length) return '';
      return (headerLine ? headerLine + '\\n\\n' : '') + lines.join('\\n');
    };
    const baselineDelivered = Boolean(baselineMatches && prev && prev.deliveredToModel === true);
    const prevDelivered = Boolean(isNoChange && baselineDelivered);
    let hasRows = false;
    let getRows;
    const unchangedFrom = new Set();
    let expandedText = '';
    let nextFullText = '';
    const firstNl = text.indexOf('\\n');
    const nextHeaderLine = firstNl >= 0 ? text.slice(0, firstNl) : text;
    let compactExpandedText = '';
    let nextCompactAfterFirstLine = '';
    if (isNoChange && baselineMatches) {
      hasRows = prev.hasRows;
      getRows = prev.getRows;
      if (prev.unchangedFrom) {
        for (const id of Array.from(prev.unchangedFrom).slice(-15)) {
          unchangedFrom.add(id);
        }
      }
      unchangedFrom.add(baselineId);
      expandedText = buildExpandedTree(nextHeaderLine || prev.headerLine || '', prev.fullText, getRows);
      nextFullText = expandedText;
      if (expandedText) {
        if (prev.compactAfterFirstLine) {
          compactExpandedText = (nextHeaderLine || prev.headerLine || '') + '\\n' + prev.compactAfterFirstLine;
          nextCompactAfterFirstLine = prev.compactAfterFirstLine;
        } else {
          const cand = __hostCompactWindow(expandedText, true);
          if (cand !== expandedText) {
            compactExpandedText = cand;
            nextCompactAfterFirstLine = extractAfterFirstLine(cand);
          }
        }
      }
    } else if (!isDiff && !reindexed) {
      // Defer parsing thousands of rows until an action resolves a target on this view.
      hasRows = /^\\s*(?:[-+~]\\s+)?\\[\\d+\\]\\*?\\s+/m.test(text);
      let lazyRows = null;
      getRows = () => {
        if (!lazyRows) lazyRows = hasRows ? parseRowsInto(new Map(), text, false) : new Map();
        return lazyRows;
      };
      if (isFullTreeRead && hasRows) {
        nextFullText = text;
        if (result && typeof result === 'object' && wmHas(rawReplyCompact, result)) {
          nextCompactAfterFirstLine = extractAfterFirstLine(wmGet(rawReplyCompact, result).partText);
        }
      }
    } else {
      const mergedRows = (isDiff && !reindexed && baselineMatches)
        ? (prev.fullText ? parseRowsInto(new Map(), prev.fullText, false, true) : new Map(prev.getRows()))
        : new Map();
      parseRowsInto(mergedRows, text, true, true);
      hasRows = mergedRows.size > 0;
      getRows = () => mergedRows;
      if (isDiff && !reindexed && baselineMatches && isFullTreeRead && hasRows) {
        nextFullText = buildExpandedTree(nextHeaderLine, '', getRows);
        if (!baselineDelivered) {
          expandedText = nextFullText;
        }
        const cand = __hostCompactWindow(nextFullText, true);
        if (cand !== nextFullText) {
          nextCompactAfterFirstLine = extractAfterFirstLine(cand);
          if (expandedText) compactExpandedText = cand;
        }
      }
    }
    if (!isFullTreeRead || !hasRows || reindexed) {
      windowRowCaches.delete(cacheKey);
    } else if (snapshotId) {
      const isFullRead = !(isDiff || isNoChange);
      // Keep expandedUndelivered scoped to isNoChange so a diff over an
      // undelivered baseline still performs one clean full read on the next
      // turn rather than chaining auto-diffs (see TestWindowCacheDeliveryOffscreenEvictionAndInputArgs).
      const expandedUndelivered = Boolean(isNoChange && !baselineDelivered && expandedText);
      const deliveredCandidateText = expandedUndelivered ? expandedText : text;
      const fitsModelTextCap = deliveredCandidateText.length <= maxReturnedText && utf8ByteLength(deliveredCandidateText) <= maxReturnedText;
      const canDeliverComplete = Boolean((isFullRead || baselineDelivered || expandedUndelivered) && fitsModelTextCap);
      const deliveryText = canDeliverComplete ? deliveredCandidateText : '';
      const deliveredToModel = Boolean(isNoChange && baselineDelivered);
      windowRowCaches.set(cacheKey, {
        snapshotId,
        hasRows,
        getRows,
        get rows() { return getRows(); },
        deliveredToModel,
        canDeliverComplete,
        deliveryText,
        unchangedFrom: new Set(unchangedFrom),
        fullText: nextFullText,
        headerLine: nextHeaderLine,
        compactAfterFirstLine: nextCompactAfterFirstLine,
      });
    }
    return {
      snapshotId,
      hasRows,
      getRows,
      get rows() { return getRows(); },
      baselineMismatch: false,
      reindexed,
      unchangedFrom,
      expandedText,
      compactExpandedText,
      fullText: nextFullText,
      priorDelivered: prevDelivered,
    };
  };
  const resolveWindowTarget = (snapshotId, rows, targetOrRole, name, unchangedFrom) => {
    if (!snapshotId) throw new Error("Window snapshot_id unavailable; observe again (if this window has no accessibility tree, click logical screenshot coordinates with v.click({x, y}) or send keys with v.press('escape')/'return').");
    if (name === undefined && isExplicitWindowToken(targetOrRole)) {
      const trimmed = targetOrRole.trim();
      const colon = trimmed.indexOf(':');
      const tokSnap = trimmed.slice(0, colon);
      const tokIdx = trimmed.slice(colon + 1);
      if (tokSnap !== snapshotId && !(unchangedFrom && unchangedFrom.has(tokSnap))) {
        throw new Error('Element token ' + trimmed + ' belongs to snapshot ' + tokSnap + ', not current ' + snapshotId + '; observe again or use an index from the latest v.text.');
      }
      targetOrRole = tokIdx;
    }
    if (name === undefined && isNumericIndex(targetOrRole)) {
      const idx = normalizeWindowIndex(targetOrRole);
      if (!rows.has(idx)) {
        const candidates = [];
        for (const [id, entry] of rows.entries()) {
          if (candidates.length >= 20) break;
          const safeQuotedName = entry.sensitive && !entry.sensitiveLabelOnly ? (entry.quotedName ? '"[REDACTED]"' : '') : entry.quotedName;
          const safeQuotedValue = entry.sensitive ? '"[REDACTED]"' : entry.quotedValue;
          const label = safeQuotedName || (entry.desc ? '(' + entry.desc + ')' : (entry.elemId ? '[id=' + entry.elemId + ']' : (safeQuotedValue ? '= ' + safeQuotedValue : '')));
          candidates.push('[' + id + '] ' + entry.role + (label ? ' ' + label : ''));
        }
        throw new Error('No control with index [' + idx + '] in current window observation; inspect v.text or call v.observe().' + formatCandidates(candidates));
      }
      return snapshotId + ':' + idx;
    }
    const candidates = [];
    const wanted = stringify(name);
    const wantedDesc = typeof name === 'string' ? name : '';
    const collectMatches = matchRole => {
      const matched = [];
      const unnamedMatched = [];
      const untitledDescMatched = [];
      const titledDescMatched = [];
      const idMatched = [];
      const valueMatched = [];
      for (const [id, entry] of rows.entries()) {
        if (!matchRole(entry.role)) continue;
        const hasQuoted = Boolean(entry.quotedName && entry.quotedName !== '""');
        if (entry.quotedName === wanted) matched.push(id);
        else if (name === '' && !hasQuoted) unnamedMatched.push(id);
        else if (wantedDesc && entry.desc === wantedDesc) {
          if (!hasQuoted) untitledDescMatched.push(id);
          else titledDescMatched.push(id);
        } else if (wantedDesc && entry.elemId && entry.elemId === wantedDesc) {
          idMatched.push(id);
        } else if (entry.quotedValue && entry.quotedValue === wanted) {
          valueMatched.push(id);
        }
      }
      if (matched.length > 0) return matched;
      if (unnamedMatched.length > 0) return unnamedMatched;
      if (untitledDescMatched.length > 0) return untitledDescMatched;
      if (titledDescMatched.length > 0) return titledDescMatched;
      if (idMatched.length > 0) return idMatched;
      return valueMatched;
    };
    for (const [, entry] of rows.entries()) {
      const safeQuotedName = entry.sensitive && !entry.sensitiveLabelOnly ? (entry.quotedName ? '"[REDACTED]"' : '') : entry.quotedName;
      const safeQuotedValue = entry.sensitive ? '"[REDACTED]"' : entry.quotedValue;
      const hasQuoted = Boolean(safeQuotedName && safeQuotedName !== '""');
      const display = hasQuoted ? safeQuotedName : (entry.desc ? stringify(entry.desc) : (entry.elemId ? stringify(entry.elemId) : (safeQuotedValue || safeQuotedName)));
      if (candidates.length < 500 && display) candidates.push(entry.role + ' ' + display);
    }
    // Always try exact role match first; only fall back to canonical cross-OS
    // role aliases when exact role match finds 0 controls.
    let resolved = collectMatches(role => role === targetOrRole);
    if (resolved.length === 0) {
      resolved = collectMatches(role => rolesMatchAlias(targetOrRole, role));
    }
    if (resolved.length !== 1) {
      const ranked = rankCandidates(candidates, targetOrRole, name);
      throw new Error((resolved.length > 1 ? 'Several controls match ' : 'No control matches ') + targetOrRole + ' ' + wanted + '; copy the role and the quoted name exactly from v.text.' + formatCandidates(ranked));
    }
    return snapshotId + ':' + resolved[0];
  };
  const makeUI = owner => {
    const b = namespace(owner, 'browser');
    const c = namespace(owner, 'computer');
    const textOf = result => result.content.filter(part => part.type === 'text').map(part => part.text).join('\\n');
    const NON_EDITABLE_PAGE_ROLES = new Set(['separator', 'img', 'progressbar']);
    const POPUP_ITEM_ROLES = new Set([
      'option', 'listbox', 'menu', 'menuitem', 'menuitemcheckbox', 'menuitemradio', 'treeitem',
    ]);
    const parsePageLineAttrs = rawLine => {
      let row = String(rawLine || '').trim();
      if (row.startsWith("- '")) {
        const quoted = /^- '((?:[^']|'')*)'(?=:|$)/.exec(row);
        if (quoted) row = '- ' + quoted[1].replace(/''/g, "'") + row.slice(quoted[0].length);
      }
      const m = /^- ([^\\s"[:]+)(?:\\s+"(?:[^"\\\\]|\\\\.)*")?/.exec(row);
      if (!m) return null;
      const role = m[1].toLowerCase();
      const rest = row.slice(m[0].length);
      const attrs = [];
      let ref = '';
      let i = 0;
      while (i < rest.length) {
        while (i < rest.length && (rest[i] === ' ' || rest[i] === '\\t')) i++;
        if (i >= rest.length || rest[i] === ':') break;
        if (rest[i] !== '[') break;
        const close = rest.indexOf(']', i + 1);
        if (close < 0) break;
        const tok = rest.slice(i + 1, close).trim();
        if (tok.startsWith('ref=')) ref = tok.slice(4);
        else if (tok) attrs.push(tok.toLowerCase());
        i = close + 1;
      }
      return { role, ref, attrs };
    };
    const findPageRefMetaFromText = (snapText, inlineRows, targetRef) => {
      if (!targetRef) return null;
      const needle = '[ref=' + targetRef + ']';
      const checkLines = lines => {
        for (const line of lines) {
          if (!line.includes(needle)) continue;
          const parsed = parsePageLineAttrs(line);
          if (!parsed || parsed.ref !== targetRef) continue;
          const isDisabled = parsed.attrs.includes('disabled') || parsed.attrs.includes('disabled=true');
          const isExpanded = parsed.attrs.includes('expanded') || parsed.attrs.includes('expanded=true');
          const isPopupTrigger = parsed.role === 'combobox';
          return {
            role: parsed.role,
            ref: parsed.ref,
            attrs: parsed.attrs,
            isDisabled,
            isExpanded,
            isNonEditable: NON_EDITABLE_PAGE_ROLES.has(parsed.role),
            isPopupTrigger,
          };
        }
        return null;
      };
      return checkLines(extractSnapshotLines(snapText)) || (Array.isArray(inlineRows) ? checkLines(inlineRows) : null);
    };
    const countPopupItemsInText = snapText => {
      let count = 0;
      for (const line of extractSnapshotLines(snapText)) {
        const parsed = parsePageLineAttrs(line);
        if (parsed && POPUP_ITEM_ROLES.has(parsed.role)) count++;
      }
      return count;
    };
    const snapshotLinesOf = snapshot => (snapshot?._meta?.hasSnapshot === false || snapshot?._meta?.ariaEmpty === true)
      ? []
      : extractSnapshotLines(textOf(snapshot));
    const verifyPageRef = (snapshot, ref) => {
      const normalized = normalizePageRef(ref);
      if (!normalized) throw new Error('Expected a ref such as "e4" from v.text');
      const needle = '[ref=' + normalized + ']';
      const lines = snapshotLinesOf(snapshot);
      if (lines.some(line => line.includes(needle)) || (snapshot._meta?.inlineGenericRows ?? []).some(row => row.includes(needle)))
        return normalized;
      throw new Error('Ref ' + normalized + ' is not in the current snapshot; observe again or copy a ref from v.text.');
    };
    const pageViewInlineRows = new WeakMap();
    const carryPageWireMeta = (targetObj, sourceView) => {
      if (!targetObj || typeof targetObj !== 'object' || !sourceView || typeof sourceView !== 'object') return targetObj;
      if (wmHas(viewWireText, sourceView)) wmSet(viewWireText, targetObj, wmGet(viewWireText, sourceView));
      if (wmHas(viewCompactWire, sourceView)) wmSet(viewCompactWire, targetObj, wmGet(viewCompactWire, sourceView));
      if (wmHas(pageViewInlineRows, sourceView)) wmSet(pageViewInlineRows, targetObj, wmGet(pageViewInlineRows, sourceView));
      if (wmHas(viewDriverFlags, sourceView)) wmSet(viewDriverFlags, targetObj, wmGet(viewDriverFlags, sourceView));
      return targetObj;
    };
    const parseWaitForTarget = targetOrPredicate => {
      if (typeof targetOrPredicate === 'number' && Number.isFinite(targetOrPredicate) && targetOrPredicate > 0) {
        return { mode: 'delay', delayMs: Math.max(50, Math.min(5000, Math.round(targetOrPredicate))), fn: null, textNeedle: '', roleWanted: '', nameWanted: undefined, gone: false, requireEnabled: false, desc: targetOrPredicate + 'ms' };
      }
      if (typeof targetOrPredicate === 'function') {
        return { mode: 'fn', fn: targetOrPredicate, textNeedle: '', roleWanted: '', nameWanted: undefined, gone: false, requireEnabled: false, desc: 'predicate' };
      }
      if (typeof targetOrPredicate === 'string' && targetOrPredicate.trim()) {
        return { mode: 'text', fn: null, textNeedle: targetOrPredicate.trim().toLowerCase(), roleWanted: '', nameWanted: undefined, gone: false, requireEnabled: false, desc: stringify(targetOrPredicate.trim()) };
      }
      if (Array.isArray(targetOrPredicate) && targetOrPredicate.length === 2 && typeof targetOrPredicate[0] === 'string' && targetOrPredicate[0].trim()) {
        return { mode: 'control', fn: null, textNeedle: '', roleWanted: targetOrPredicate[0].trim(), nameWanted: targetOrPredicate[1], gone: false, requireEnabled: false, desc: stringify(targetOrPredicate) };
      }
      if (targetOrPredicate && typeof targetOrPredicate === 'object' && !Array.isArray(targetOrPredicate)) {
        const hasText = typeof targetOrPredicate.text === 'string' && targetOrPredicate.text.trim().length > 0;
        const hasRole = typeof targetOrPredicate.role === 'string' && targetOrPredicate.role.trim().length > 0;
        if (!hasText && !hasRole) {
          throw new Error('waitFor object target requires non-empty text and/or role');
        }
        const hasGone = typeof targetOrPredicate.gone === 'boolean';
        const hasAbsent = typeof targetOrPredicate.absent === 'boolean';
        if (hasGone && hasAbsent && targetOrPredicate.gone !== targetOrPredicate.absent) {
          throw new Error('waitFor object target cannot set conflicting gone and absent values');
        }
        return {
          mode: 'obj',
          fn: null,
          textNeedle: hasText ? targetOrPredicate.text.trim().toLowerCase() : '',
          roleWanted: hasRole ? targetOrPredicate.role.trim() : '',
          nameWanted: hasRole ? targetOrPredicate.name : undefined,
          gone: targetOrPredicate.gone === true || targetOrPredicate.absent === true,
          requireEnabled: targetOrPredicate.enabled === true,
          desc: stringify(targetOrPredicate),
        };
      }
      throw new Error('waitFor requires a non-empty string, [role, name], {text/role/name/gone/absent/enabled}, or predicate function');
    };
    const runWaitFor = async (initialView, observeFn, targetOrPredicate, opts, surfaceKind, ui, checkInitialRev, useWaitPoll = false) => {
      const spec = parseWaitForTarget(targetOrPredicate);
      if (checkInitialRev) checkInitialRev();
      const optsObj = opts && typeof opts === 'object' ? opts : {};
      const timeoutMs = Math.max(100, Math.min(15000, Math.round(Number(optsObj.timeoutMs ?? optsObj.timeout ?? 8000) || 8000)));
      const intervalMs = Math.max(50, Math.min(2000, Math.round(Number(optsObj.intervalMs ?? optsObj.interval ?? 400) || 400)));
      const wantShot = optsObj.screenshot === true;
      const matchPageLines = (text, inlineRows, role, name, needEnabled) => {
        const rLow = role.toLowerCase();
        const wantQuoted = name !== undefined ? stringify(name) : '';
        const scan = lines => {
          for (const line of lines) {
            const parsed = parsePageLineAttrs(line);
            if (!parsed || parsed.role !== rLow) continue;
            if (needEnabled && (parsed.attrs.includes('disabled') || parsed.attrs.includes('disabled=true'))) continue;
            if (name === undefined) return true;
            let row = String(line || '').trim();
            if (row.startsWith("- '")) {
              const quoted = /^- '((?:[^']|'')*)'(?=:|$)/.exec(row);
              if (quoted) row = '- ' + quoted[1].replace(/''/g, "'") + row.slice(quoted[0].length);
            }
            if (row.startsWith('- ' + role + ' ' + wantQuoted + ' ') || row.startsWith('- ' + rLow + ' ' + wantQuoted + ' ')) return true;
            if (name === '' && (row.startsWith('- ' + role + ' [') || row.startsWith('- ' + rLow + ' ['))) return true;
            const colon = row.indexOf(': ');
            if (colon >= 0) {
              const label = row.slice(colon + 2).trim();
              if (label === name || label === wantQuoted) return true;
            }
          }
          return false;
        };
        return scan(extractSnapshotLines(text)) || (Array.isArray(inlineRows) && scan(inlineRows));
      };
      const hasControlInView = (view, role, name, needEnabled) => {
        if (surfaceKind === 'page') {
          const text = String(view?.text || '');
          const inlineRows = wmGet(pageViewInlineRows, view);
          if (name === undefined) {
            return matchPageLines(text, inlineRows, role, undefined, needEnabled);
          }
          try {
            const synth = { content: [{ type: 'text', text }], _meta: inlineRows ? { inlineGenericRows: inlineRows } : {} };
            const ref = ui.ref(synth, role, name);
            if (!needEnabled) return true;
            const meta = findPageRefMetaFromText(text, inlineRows, ref);
            return !(meta && meta.isDisabled);
          } catch (err) {
            if (/^Several controls match /.test(errorText(err))) {
              return !needEnabled || matchPageLines(text, inlineRows, role, name, true);
            }
            return false;
          }
        }
        const info = view && typeof view === 'object' ? wmGet(viewParsedInfo, view) : null;
        const rows = info?.rows;
        if (!rows || !rows.size) return false;
        if (name === undefined) {
          for (const r of rows.values()) {
            if (r.role === role || rolesMatchAlias(role, r.role)) {
              if (needEnabled && r.disabled) continue;
              return true;
            }
          }
          return false;
        }
        try {
          const tok = resolveWindowTarget('wait', rows, role, name, info.unchangedFrom);
          if (!needEnabled) return true;
          const entry = rows.get(tok.slice(tok.indexOf(':') + 1));
          return !(entry && entry.disabled);
        } catch (err) {
          if (/^Several controls match /.test(errorText(err))) {
            if (!needEnabled) return true;
            const wanted = stringify(name);
            for (const r of rows.values()) {
              if (!(r.role === role || rolesMatchAlias(role, r.role))) continue;
              if (r.disabled) continue;
              if (r.quotedName === wanted || r.desc === name || r.elemId === name || r.quotedValue === wanted) return true;
            }
          }
          return false;
        }
      };
      const assertNotAborted = view => {
        if (view?._meta?.bot_wall?.detected) {
          throw new Error('COMPUTER_BOT_WALL: waitFor aborted because a bot wall or challenge appeared.');
        }
        if (view?._meta?.window_closed === true) {
          throw new Error('COMPUTER_WINDOW_NOT_FOUND: waitFor aborted because the target window closed.');
        }
      };
      const textForMatch = view => {
        if (surfaceKind === 'desktop') {
          const info = view && typeof view === 'object' ? wmGet(viewParsedInfo, view) : null;
          if (info && typeof info.fullText === 'string' && info.fullText) return info.fullText;
        }
        return String(view?.text || '');
      };
      const unreadableReason = view => {
        if (surfaceKind === 'desktop') {
          if (view?._meta?.window_other_space === true) return 'window_other_space';
          if (view?._meta?.window_offscreen === true) return 'window_offscreen';
          const degraded =
            (typeof view?._meta?.degraded_reason === 'string' && view._meta.degraded_reason.trim()) ||
            (typeof view?.structuredContent?.degraded_reason === 'string' && view.structuredContent.degraded_reason.trim()) ||
            '';
          if (degraded) return 'degraded (' + degraded + ')';
          if (view?._meta?.window_tree_empty === true) return 'empty window tree';
          const info = view && typeof view === 'object' ? wmGet(viewParsedInfo, view) : null;
          if (info && (info.hasTreeText === false || info.emptyTree === true)) return 'empty window tree';
          if (!info && (!view?.text || !String(view.text).trim())) return 'empty window tree';
          return '';
        }
        if (surfaceKind === 'page') {
          if (typeof view?.text !== 'string') return 'empty page snapshot';
          const inlineRows = wmGet(pageViewInlineRows, view);
          if (countSnapshotElementLines(view.text) === 0 && !(Array.isArray(inlineRows) && inlineRows.length > 0)) {
            return 'empty page snapshot';
          }
          return '';
        }
        return '';
      };
      const checkMatch = view => {
        assertNotAborted(view);
        if (spec.mode === 'fn') return Boolean(spec.fn(view));
        if (unreadableReason(view)) return false;
        if (spec.mode === 'text') return textForMatch(view).toLowerCase().includes(spec.textNeedle);
        if (spec.mode === 'control') return hasControlInView(view, spec.roleWanted, spec.nameWanted, false);
        let ok = true;
        if (spec.textNeedle) ok = ok && textForMatch(view).toLowerCase().includes(spec.textNeedle);
        if (spec.roleWanted) ok = ok && hasControlInView(view, spec.roleWanted, spec.nameWanted, spec.requireEnabled);
        return spec.gone ? !ok : ok;
      };
      const finalizeMatch = async (view, isInitial) => {
        if (isInitial && checkInitialRev) checkInitialRev();
        if (wantShot) {
          if (surfaceKind === 'desktop' && !(Array.isArray(view?.content) && view.content.some(p => p && p.type === 'image'))) {
            const shotView = await observeFn({ full: true, screenshot: true });
            assertNotAborted(shotView);
            return shotView;
          }
          if (surfaceKind === 'page') {
            const shot = await b.take_screenshot({ type: 'jpeg' });
            const shotImages = Array.isArray(shot?.content) ? shot.content.filter(p => p && p.type === 'image') : [];
            if (shotImages.length > 0) {
              const baseParts = Array.isArray(view?.content) ? view.content : [{ type: 'text', text: view.text }];
              return carryPageWireMeta(Object.freeze({ ...view, content: [...baseParts, ...shotImages] }), view);
            }
          }
        }
        return view;
      };
      const startedAt = dateNow();
      const deadline = startedAt + timeoutMs;
      const maxPolls = 25;
      let current = initialView;
      if (spec.mode === 'delay') {
        assertNotAborted(current);
        let remainingDelay = spec.delayMs;
        while (remainingDelay > 0) {
          const step = Math.min(2000, remainingDelay);
          await sleepMs(owner, step);
          remainingDelay -= step;
        }
        current = surfaceKind === 'desktop'
          ? await observeFn({ full: true, screenshot: wantShot })
          : await observeFn();
        assertNotAborted(current);
        return surfaceKind === 'desktop' ? current : finalizeMatch(current, false);
      }
      if (checkMatch(current)) return finalizeMatch(current, true);
      const pollOpts = useWaitPoll
        ? { full: true, screenshot: false, wait_poll: true }
        : { full: true, screenshot: false };
        const waitBackoff = uiFeatures.settle_v2 !== false ? [50, 75, 100, 150, 200, 250, 350, 500] : null;
      for (let poll = 0; poll < maxPolls; poll++) {
        const remaining = deadline - dateNow();
        if (remaining <= 0) break;
        const stepMs = (opts && typeof opts === 'object' && opts.intervalMs !== undefined) || !waitBackoff
          ? intervalMs
          : Math.min(intervalMs, waitBackoff[Math.min(poll, waitBackoff.length - 1)]);
        await sleepMs(owner, Math.min(stepMs, remaining));
        current = surfaceKind === 'desktop'
          ? await observeFn(pollOpts)
          : await observeFn();
        if (checkMatch(current)) return finalizeMatch(current, false);
      }
      const reason = unreadableReason(current);
      const preview = textForMatch(current).replace(/\\s+/g, ' ').slice(0, 200);
      throw new Error(
        'waitFor timed out after ' +
          (dateNow() - startedAt) +
          'ms waiting for ' +
          spec.desc +
          (reason ? '; last view unreadable: ' + reason : '') +
          (preview ? '; last view: ' + preview : ''),
      );
    };
    const EXPECT_ALLOWED_KEYS = new Set([
      'text', 'notText', 'url', 'title', 'role', 'name', 'value', 'checked', 'selected', 'disabled', 'gone', 'exists',
    ]);
    const EXPECT_OPT_KEYS = new Set(['timeout', 'timeoutMs', 'interval', 'intervalMs', 'soft']);
    const PAGE_VALUE_ROLES = new Set(['textbox', 'searchbox', 'spinbutton', 'slider', 'combobox', 'progressbar', 'meter']);
    const CHECKABLE_ROLES = new Set([
      'checkbox', 'radio', 'switch', 'menuitemcheckbox', 'menuitemradio',
      'axcheckbox', 'axradiobutton', 'radiobutton', 'axswitch',
      'togglebutton', 'checkmenuitem', 'radiomenuitem',
    ]);
    const SELECTABLE_ROLES = new Set([
      'option', 'tab', 'treeitem', 'gridcell', 'row', 'columnheader', 'rowheader', 'listbox',
      'tabitem', 'pagetab', 'axtabbutton', 'axradiobutton', 'radiobutton', 'listitem', 'dataitem', 'axrow',
    ]);
    const EXPECT_DESKTOP_ROLE_GROUPS = Object.assign(Object.create(null), {
      button: 'button',
      axbutton: 'button',
      pushbutton: 'button',
      togglebutton: 'button',
      axtextfield: 'textinput',
      axtextarea: 'textinput',
      axsearchfield: 'textinput',
      axsecuretextfield: 'textinput',
      axedit: 'textinput',
      textfield: 'textinput',
      textarea: 'textinput',
      searchfield: 'textinput',
      textbox: 'textinput',
      searchbox: 'textinput',
      edit: 'textinput',
      document: 'textinput',
      input: 'textinput',
      entry: 'textinput',
      passwordtext: 'textinput',
      checkbox: 'checkbox',
      axcheckbox: 'checkbox',
      radio: 'radio',
      radiobutton: 'radio',
      axradiobutton: 'radio',
      tab: 'tab',
      tabitem: 'tab',
      pagetab: 'tab',
      axtabbutton: 'tab',
      menuitem: 'menuitem',
      axmenuitem: 'menuitem',
      checkmenuitem: 'menuitem',
      radiomenuitem: 'menuitem',
      menubaritem: 'menuitem',
      axmenubaritem: 'menuitem',
      statictext: 'statictext',
      axstatictext: 'statictext',
      label: 'statictext',
      link: 'link',
      axlink: 'link',
      hyperlink: 'link',
      combobox: 'combobox',
      axcombobox: 'combobox',
      popupbutton: 'combobox',
      axpopupbutton: 'combobox',
      dropdown: 'combobox',
      select: 'combobox',
      slider: 'slider',
      axslider: 'slider',
      dialog: 'dialog',
      alertdialog: 'dialog',
      axdialog: 'dialog',
      axsheet: 'dialog',
      alert: 'alert',
      axalert: 'alert',
      status: 'status',
      statusbar: 'status',
      axstatusbar: 'status',
      heading: 'heading',
      axheading: 'heading',
      listitem: 'listitem',
      treeitem: 'treeitem',
      option: 'option',
    });
    const ALERT_SURFACE_ROLES = new Set([
      'alert', 'alertdialog', 'status', 'dialog', 'axdialog', 'axsheet', 'statusbar', 'axstatusbar', 'axalert',
    ]);
    const clipUtf8 = (str, maxBytes) => {
      const s = String(str ?? '');
      if (utf8ByteLength(s) <= maxBytes) return s;
      const limit = Math.max(0, maxBytes - 3);
      let out = '';
      let bytes = 0;
      for (let i = 0; i < s.length; i++) {
        const code = s.charCodeAt(i);
        let ch = s[i];
        let chBytes = 3;
        if (code < 0x80) chBytes = 1;
        else if (code < 0x800) chBytes = 2;
        else if (code >= 0xd800 && code <= 0xdbff && i + 1 < s.length) {
          const nextCode = s.charCodeAt(i + 1);
          if (nextCode >= 0xdc00 && nextCode <= 0xdfff) {
            ch = s.slice(i, i + 2);
            chBytes = 4;
            i++;
          }
        }
        if (bytes + chBytes > limit) break;
        out += ch;
        bytes += chBytes;
      }
      return out + '...';
    };
    const sanitizeInline = (str, maxBytes = 160) => {
      const s = String(str ?? '').replace(/[\\r\\n]+/g, ' ').replace(/\\s+/g, ' ').trim();
      return clipUtf8(s, maxBytes);
    };
    const encodedJsonByteLength = value => {
      const raw = safeJsonStringify(value);
      let extra = 0;
      for (let i = 0; i < raw.length; i++) {
        const ch = raw[i];
        if (ch === '&' || ch === '<' || ch === '>') extra += 5;
        else if (ch === '\\u2028' || ch === '\\u2029') extra += 3;
      }
      return utf8ByteLength(raw) + extra;
    };
    const shrinkJsonValue = (val, maxStrBytes) => {
      if (typeof val === 'string') return clipUtf8(val, maxStrBytes);
      if (Array.isArray(val)) return val.map(item => shrinkJsonValue(item, maxStrBytes));
      if (val && typeof val === 'object') {
        const out = {};
        for (const k of Object.keys(val)) {
          out[k] = shrinkJsonValue(val[k], maxStrBytes);
        }
        return out;
      }
      return val;
    };
    const deepFreezeClone = val => {
      const copy = parse(safeJsonStringify(val));
      const freezeRec = node => {
        if (!node || typeof node !== 'object') return node;
        if (Array.isArray(node)) {
          for (let i = 0; i < node.length; i++) freezeRec(node[i]);
        } else {
          for (const k of Object.keys(node)) freezeRec(node[k]);
        }
        return Object.freeze(node);
      };
      return freezeRec(copy);
    };
    const expectCanonicalDesktopRole = role => {
      if (typeof role !== 'string') return '';
      const trimmed = role.trim();
      if (!trimmed) return '';
      if (trimmed === 'Text') return 'statictext';
      if (trimmed === 'text') return 'textinput';
      const compact = trimmed.toLowerCase().replace(/[\\s_-]+/g, '');
      return EXPECT_DESKTOP_ROLE_GROUPS[compact] || '';
    };
    const expectRoleMatches = (expectedRole, actualRole, surfaceKind) => {
      if (typeof expectedRole !== 'string' || typeof actualRole !== 'string') return false;
      const expLow = expectedRole.trim().toLowerCase();
      const actLow = actualRole.trim().toLowerCase();
      if (!expLow || !actLow) return false;
      if (expLow === actLow) return true;
      if (surfaceKind === 'page') {
        // WAI-ARIA alertdialog is a specialized dialog; keep all other ARIA roles strict.
        return expLow === 'dialog' && actLow === 'alertdialog';
      }
      const expGroup = expectCanonicalDesktopRole(expectedRole);
      return Boolean(expGroup && expGroup === expectCanonicalDesktopRole(actualRole));
    };
    const compileExpectMatcher = (raw, fieldName, { allowEmpty = false, allowNumber = false, mode = 'substringCI' } = {}) => {
      if (raw instanceof RegExp) {
        const flags = raw.flags.replace(/g/g, '');
        const re = new RegExp(raw.source, flags);
        const startIdx = raw.sticky ? raw.lastIndex : 0;
        const display = String(raw);
        return {
          kind: 'regexp',
          display,
          test: val => {
            re.lastIndex = startIdx;
            return regExpTest(re, String(val ?? ''));
          },
        };
      }
      if (allowNumber && typeof raw === 'number' && Number.isFinite(raw)) {
        raw = String(raw);
      }
      if (typeof raw === 'string') {
        if (!allowEmpty && !raw.trim()) {
          throw new Error('expect ' + fieldName + ' must be a non-empty string or RegExp');
        }
        const needle = mode === 'exact' ? raw : raw.trim();
        if (mode === 'exact') {
          return { kind: 'exact', display: needle, test: val => String(val ?? '') === needle };
        }
        if (mode === 'substringCS') {
          return { kind: 'substring', display: needle, test: val => String(val ?? '').includes(needle) };
        }
        const low = needle.toLowerCase();
        return { kind: 'substringCI', display: needle, test: val => String(val ?? '').toLowerCase().includes(low) };
      }
      throw new Error('expect ' + fieldName + ' must be a ' + (allowNumber ? 'string, finite number, or RegExp' : 'string or RegExp'));
    };
    const parseExpectTarget = target => {
      if (typeof target === 'string') {
        if (!target.trim()) throw new Error('expect requires a non-empty string, RegExp, or predicate object');
        const m = compileExpectMatcher(target, 'text', { mode: 'substringCI' });
        return {
          text: m, notText: null, url: null, title: null,
          role: '', name: null, value: null,
          checked: undefined, selected: undefined, disabled: undefined,
          wantGone: false, wantExists: false,
          hasControlSpec: false, textScopedToControl: false,
          sensitiveTarget: false,
          expectedSummary: { text: sanitizeInline(m.display, 160) },
        };
      }
      if (target instanceof RegExp) {
        const m = compileExpectMatcher(target, 'text', { mode: 'substringCI' });
        return {
          text: m, notText: null, url: null, title: null,
          role: '', name: null, value: null,
          checked: undefined, selected: undefined, disabled: undefined,
          wantGone: false, wantExists: false,
          hasControlSpec: false, textScopedToControl: false,
          sensitiveTarget: false,
          expectedSummary: { text: sanitizeInline(m.display, 160) },
        };
      }
      if (!target || typeof target !== 'object' || Array.isArray(target)) {
        throw new Error('expect requires a non-empty string, RegExp, or predicate object');
      }
      for (const key of Object.keys(target)) {
        if (!EXPECT_ALLOWED_KEYS.has(key)) {
          throw new Error('Unknown expect property ' + safeJsonStringify(key) + '; supported: text, notText, url, title, role, name, value, checked, selected, disabled, gone, exists');
        }
      }
      const text = target.text !== undefined ? compileExpectMatcher(target.text, 'text', { mode: 'substringCI' }) : null;
      const notText = target.notText !== undefined ? compileExpectMatcher(target.notText, 'notText', { mode: 'substringCI' }) : null;
      const url = target.url !== undefined ? compileExpectMatcher(target.url, 'url', { mode: 'substringCS' }) : null;
      const title = target.title !== undefined ? compileExpectMatcher(target.title, 'title', { mode: 'substringCI' }) : null;
      let role = '';
      if (target.role !== undefined) {
        if (typeof target.role !== 'string' || !target.role.trim()) {
          throw new Error('expect role must be a non-empty string');
        }
        role = target.role.trim();
      }
      const name = target.name !== undefined ? compileExpectMatcher(target.name, 'name', { allowEmpty: true, mode: 'exact' }) : null;
      const value = target.value !== undefined ? compileExpectMatcher(target.value, 'value', { allowEmpty: true, allowNumber: true, mode: 'exact' }) : null;
      let checked;
      if (target.checked !== undefined) {
        if (typeof target.checked !== 'boolean') throw new Error('expect checked must be a boolean');
        checked = target.checked;
      }
      let selected;
      if (target.selected !== undefined) {
        if (typeof target.selected !== 'boolean') throw new Error('expect selected must be a boolean');
        selected = target.selected;
      }
      let disabled;
      if (target.disabled !== undefined) {
        if (typeof target.disabled !== 'boolean') throw new Error('expect disabled must be a boolean');
        disabled = target.disabled;
      }
      const hasGone = target.gone !== undefined;
      if (hasGone && typeof target.gone !== 'boolean') throw new Error('expect gone must be a boolean');
      const hasExists = target.exists !== undefined;
      if (hasExists && typeof target.exists !== 'boolean') throw new Error('expect exists must be a boolean');
      if (hasGone && hasExists && target.gone === target.exists) {
        throw new Error('expect cannot set conflicting gone and exists values');
      }
      const wantGone = (hasGone && target.gone === true) || (hasExists && target.exists === false);
      const wantExists = (hasGone && target.gone === false) || (hasExists && target.exists === true);
      const hasControlSpec = Boolean(role || name || value || checked !== undefined || selected !== undefined || disabled !== undefined);
      if (!text && !notText && !url && !title && !hasControlSpec) {
        throw new Error('expect predicate requires at least one of text, notText, url, title, role, name, value, checked, selected, or disabled');
      }
      if ((wantGone || wantExists) && !hasControlSpec && !text) {
        throw new Error('expect gone/exists requires a control selector or text');
      }
      const textScopedToControl = Boolean(text && hasControlSpec);
      const sensitiveTarget = isSensitiveField(role, name ? name.display : '');
      const expectedSummary = {};
      if (role) expectedSummary.role = sanitizeInline(role, 80);
      if (name) expectedSummary.name = sanitizeInline(name.display, 160);
      if (value) expectedSummary.value = sensitiveTarget ? '[redacted]' : sanitizeInline(value.display, 160);
      if (checked !== undefined) expectedSummary.checked = checked;
      if (selected !== undefined) expectedSummary.selected = selected;
      if (disabled !== undefined) expectedSummary.disabled = disabled;
      if (text) expectedSummary.text = sanitizeInline(text.display, 160);
      if (notText) expectedSummary.notText = sanitizeInline(notText.display, 160);
      if (url) expectedSummary.url = sanitizeInline(url.display, 200);
      if (title) expectedSummary.title = sanitizeInline(title.display, 160);
      if (wantGone) expectedSummary.gone = true;
      else if (wantExists) expectedSummary.exists = true;
      return {
        text, notText, url, title, role, name, value,
        checked, selected, disabled,
        wantGone, wantExists,
        hasControlSpec, textScopedToControl,
        sensitiveTarget,
        expectedSummary,
      };
    };
    const parseExpectOpts = opts => {
      if (opts === undefined || opts === null) {
        return { timeoutMs: 3000, intervalMs: null, soft: false };
      }
      if (typeof opts !== 'object' || Array.isArray(opts)) {
        throw new Error('expect options must be an object');
      }
      for (const key of Object.keys(opts)) {
        if (!EXPECT_OPT_KEYS.has(key)) {
          throw new Error('Unknown expect option ' + safeJsonStringify(key) + '; supported: timeout, timeoutMs, interval, intervalMs, soft');
        }
      }
      const rawTimeout = opts.timeout !== undefined ? opts.timeout : opts.timeoutMs;
      let timeoutMs = 3000;
      if (rawTimeout !== undefined) {
        const n = Number(rawTimeout);
        if (typeof rawTimeout === 'boolean' || !Number.isFinite(n) || n < 0) {
          throw new Error('expect timeout must be a non-negative finite number');
        }
        timeoutMs = Math.max(0, Math.min(15000, Math.round(n)));
      }
      const rawInterval = opts.interval !== undefined ? opts.interval : opts.intervalMs;
      let intervalMs = null;
      if (rawInterval !== undefined) {
        const n = Number(rawInterval);
        if (typeof rawInterval === 'boolean' || !Number.isFinite(n) || n <= 0) {
          throw new Error('expect interval must be a positive finite number');
        }
        intervalMs = Math.max(50, Math.min(2000, Math.round(n)));
      }
      if (opts.soft !== undefined && typeof opts.soft !== 'boolean') {
        throw new Error('expect soft must be a boolean');
      }
      return { timeoutMs, intervalMs, soft: opts.soft === true };
    };
    const decodeYamlDoubleQuoted = inner => {
      let out = '';
      for (let i = 0; i < inner.length; i++) {
        const ch = inner[i];
        if (ch !== '\\\\' || i + 1 >= inner.length) {
          out += ch;
          continue;
        }
        const esc = inner[++i];
        switch (esc) {
          case '0': out += '\\0'; break;
          case 'a': out += '\\x07'; break;
          case 'b': out += '\\b'; break;
          case 't': case '\\t': out += '\\t'; break;
          case 'n': out += '\\n'; break;
          case 'v': out += '\\v'; break;
          case 'f': out += '\\f'; break;
          case 'r': out += '\\r'; break;
          case 'e': out += '\\x1b'; break;
          case ' ': out += ' '; break;
          case '"': out += '"'; break;
          case '/': out += '/'; break;
          case '\\\\': out += '\\\\'; break;
          case 'N': out += '\\u0085'; break;
          case '_': out += '\\u00a0'; break;
          case 'L': out += '\\u2028'; break;
          case 'P': out += '\\u2029'; break;
          case 'x': {
            const hex = inner.slice(i + 1, i + 3);
            if (/^[0-9a-fA-F]{2}$/.test(hex)) {
              out += String.fromCharCode(parseInt(hex, 16));
              i += 2;
            } else {
              out += '\\\\x';
            }
            break;
          }
          case 'u': {
            const hex = inner.slice(i + 1, i + 5);
            if (/^[0-9a-fA-F]{4}$/.test(hex)) {
              out += String.fromCharCode(parseInt(hex, 16));
              i += 4;
            } else {
              out += '\\\\u';
            }
            break;
          }
          case 'U': {
            const hex = inner.slice(i + 1, i + 9);
            if (/^[0-9a-fA-F]{8}$/.test(hex)) {
              const cp = parseInt(hex, 16);
              if (cp <= 0x10ffff) {
                out += String.fromCodePoint(cp);
                i += 8;
                break;
              }
            }
            out += '\\\\U';
            break;
          }
          default:
            out += esc;
            break;
        }
      }
      return out;
    };
    const unquoteYamlScalar = raw => {
      const s = String(raw || '').trim();
      if (!s) return '';
      if (s.startsWith('"') && s.endsWith('"') && s.length >= 2) {
        try { return parse(s); } catch { return decodeYamlDoubleQuoted(s.slice(1, -1)); }
      }
      if (s.startsWith("'") && s.endsWith("'") && s.length >= 2) {
        return s.slice(1, -1).replace(/''/g, "'");
      }
      return s;
    };
    const parsePageControlLine = rawLine => {
      if (typeof rawLine !== 'string') return null;
      let indent = 0;
      while (indent < rawLine.length && rawLine[indent] === ' ') indent++;
      let body = rawLine.slice(indent);
      if (!body.startsWith('- ')) return null;
      body = body.slice(2);
      let hasColon = false;
      let inlineRaw = '';
      if (body.startsWith("'")) {
        let idx = 1;
        let unquoted = '';
        while (idx < body.length) {
          if (body[idx] === "'") {
            if (body[idx + 1] === "'") { unquoted += "'"; idx += 2; continue; }
            break;
          }
          unquoted += body[idx++];
        }
        if (idx >= body.length || body[idx] !== "'") return null;
        const after = body.slice(idx + 1);
        if (after.startsWith(':')) {
          hasColon = true;
          inlineRaw = after.slice(1).trim();
        } else if (after.trim() !== '') {
          return null;
        }
        body = unquoted;
      }
      const roleMatch = /^([^\\s"[:]+)/.exec(body);
      if (!roleMatch) return null;
      const role = roleMatch[1].toLowerCase();
      let pos = roleMatch[0].length;
      while (pos < body.length && (body[pos] === ' ' || body[pos] === '\\t')) pos++;
      let quotedName = '';
      let hasQuotedName = false;
      if (pos < body.length && body[pos] === '"') {
        let end = pos + 1;
        let esc = false;
        while (end < body.length) {
          const ch = body[end];
          if (esc) { esc = false; end++; continue; }
          if (ch === '\\\\') { esc = true; end++; continue; }
          if (ch === '"') break;
          end++;
        }
        if (end < body.length && body[end] === '"') {
          const rawQ = body.slice(pos, end + 1);
          try { quotedName = parse(rawQ); } catch { quotedName = decodeYamlDoubleQuoted(rawQ.slice(1, -1)); }
          hasQuotedName = true;
          pos = end + 1;
        }
      }
      let ref = '';
      const attrs = [];
      while (pos < body.length) {
        while (pos < body.length && (body[pos] === ' ' || body[pos] === '\\t')) pos++;
        if (pos >= body.length || body[pos] !== '[') break;
        const close = body.indexOf(']', pos + 1);
        if (close < 0) break;
        const tok = body.slice(pos + 1, close).trim();
        if (tok.startsWith('ref=')) ref = tok.slice(4);
        else if (tok) attrs.push(tok.toLowerCase());
        pos = close + 1;
      }
      while (pos < body.length && (body[pos] === ' ' || body[pos] === '\\t')) pos++;
      if (!hasColon && pos < body.length && body[pos] === ':') {
        hasColon = true;
        inlineRaw = body.slice(pos + 1).trim();
      }
      const inlineText = hasColon && inlineRaw ? unquoteYamlScalar(inlineRaw) : '';
      const name = hasQuotedName ? quotedName : (PAGE_VALUE_ROLES.has(role) ? '' : inlineText);
      const value = inlineText;
      let checked;
      if (attrs.includes('checked=mixed')) checked = 'mixed';
      else if (attrs.includes('checked') || attrs.includes('checked=true')) checked = true;
      else if (attrs.includes('checked=false')) checked = false;
      else if (CHECKABLE_ROLES.has(role)) checked = false;
      let selected;
      if (attrs.includes('selected') || attrs.includes('selected=true')) selected = true;
      else if (attrs.includes('selected=false')) selected = false;
      else if (SELECTABLE_ROLES.has(role)) selected = false;
      const disabled = attrs.includes('disabled') || attrs.includes('disabled=true');
      const focused = attrs.includes('active') || attrs.includes('focused') || attrs.includes('focused=true');
      const invalid = attrs.includes('invalid') || attrs.includes('invalid=true');
      const sensitive = isSensitiveField(role, hasQuotedName ? quotedName : '');
      return {
        indent, role, name, hasQuotedName, desc: '', elemId: '',
        value, inlineText, ref, index: '',
        checked, selected, disabled, focused, invalid, sensitive,
        descendantOfSensitive: false,
        subtreeParts: [], subtreeLen: 0,
        selectedOptions: [], childTextParts: [],
        subtreeText: '', rawLine: rawLine.trim(),
      };
    };
    const redactPageLineValue = rawLine => {
      if (typeof rawLine !== 'string') return rawLine;
      let indent = 0;
      while (indent < rawLine.length && rawLine[indent] === ' ') indent++;
      const prefix = rawLine.slice(0, indent);
      const body = rawLine.slice(indent);
      if (!body.startsWith('- ')) return rawLine;
      if (body.startsWith("- '")) {
        let idx = 3;
        while (idx < body.length) {
          if (body[idx] === "'") {
            if (body[idx + 1] === "'") { idx += 2; continue; }
            break;
          }
          idx++;
        }
        if (idx < body.length && body[idx + 1] === ':') {
          const val = body.slice(idx + 2).trim();
          if (val) return prefix + body.slice(0, idx + 2) + ' [redacted]';
        }
        return rawLine;
      }
      let pos = 2;
      let inQuotes = false;
      let esc = false;
      let bracketDepth = 0;
      while (pos < body.length) {
        const ch = body[pos];
        if (esc) { esc = false; pos++; continue; }
        if (inQuotes) {
          if (ch === '\\\\') esc = true;
          else if (ch === '"') inQuotes = false;
          pos++;
          continue;
        }
        if (ch === '"') { inQuotes = true; pos++; continue; }
        if (ch === '[') { bracketDepth++; pos++; continue; }
        if (ch === ']' && bracketDepth > 0) { bracketDepth--; pos++; continue; }
        if (bracketDepth === 0 && ch === ':') {
          const val = body.slice(pos + 1).trim();
          if (val) return prefix + body.slice(0, pos + 1) + ' [redacted]';
          return rawLine;
        }
        pos++;
      }
      return rawLine;
    };
    const redactPageDescendantLine = rawLine => {
      let out = redactPageLineValue(rawLine);
      out = out.replace(/("(?:[^"\\\\]|\\\\.)*")/g, '"[redacted]"');
      out = out.replace(/^(\\s*-\\s+)'(?:[^']|'')*'(\\s*)$/, "$1'[redacted]'$2");
      return out;
    };
    const redactDesktopLineValue = (rawLine, redactAllQuoted = false) => {
      let out = rawLine.replace(/(\\s=\\s+)("(?:[^"\\\\]|\\\\.)*"|[^\\s()\\[\\]]+)/g, '$1"[redacted]"');
      out = out.replace(/(\\bvalue=)("(?:[^"\\\\]|\\\\.)*"|[^\\s\\]]+)/g, '$1[redacted]');
      if (redactAllQuoted) {
        out = out.replace(/("(?:[^"\\\\]|\\\\.)*")/g, '"[redacted]"');
      }
      return out;
    };
    const redactSensitiveJsonLine = (line, forceFocused = false) => {
      const trimmed = line.trim();
      if (!trimmed.startsWith('{') || !trimmed.endsWith('}')) return line;
      let obj;
      try { obj = parse(trimmed); } catch { return line; }
      if (!obj || typeof obj !== 'object' || arrIsArray(obj)) return line;
      let changed = false;
      const redactItem = (item, force) => {
        if (!item || typeof item !== 'object' || arrIsArray(item)) return;
        const sens = force || isSensitiveField(item.role, item.name, item.label, item.description, item.id);
        if (!sens) return;
        for (const field of ['value', 'text_tail', 'text']) {
          if (typeof item[field] === 'string' && item[field] !== '') {
            item[field] = '[redacted]';
            changed = true;
          }
        }
      };
      const winSensitive = isSensitiveField('', obj.window, obj.title);
      if (obj.focused && typeof obj.focused === 'object') {
        redactItem(obj.focused, winSensitive || forceFocused);
      }
      if (arrIsArray(obj.elements)) {
        for (let i = 0; i < obj.elements.length; i++) {
          redactItem(obj.elements[i], winSensitive);
        }
      }
      return changed ? safeJsonStringify(obj) : line;
    };
    const hasFocusedSensitiveDesktopRow = rawText => {
      if (!rawText) return false;
      return normalizeLF(rawText).split('\\n').some(line => {
        if (!/(?:\\(|\\[)[^)\\]]*\\bfocused\\b[^)\\]]*(?:\\)|\\])/i.test(line)) return false;
        const m = /^\\s*(?:[-+~]\\s+)?\\[(\\d+)\\]\\*?\\s+([^\\s"=(\\[\\]]+(?:\\s+(?:menu\\s+item|button|box|item|tab|bar|cell|text))?)(?:\\s+("(?:[^"\\\\]|\\\\.)*"))?/.exec(line);
        return Boolean(m && isSensitiveField(m[2], unquoteRowField(m[3] || ''), line));
      });
    };
    const redactSensitiveViewText = (rawText, surfaceKind, forceFocusedJson = false) => {
      if (!rawText) return '';
      const lines = normalizeLF(rawText).split('\\n');
      if (surfaceKind === 'page') {
        let sensitiveParentIndent = -1;
        return lines.map(line => {
          let indent = 0;
          while (indent < line.length && line[indent] === ' ') indent++;
          const trimmed = line.slice(indent);
          if (sensitiveParentIndent >= 0 && trimmed && indent <= sensitiveParentIndent) {
            sensitiveParentIndent = -1;
          }
          const node = parsePageControlLine(line);
          if (sensitiveParentIndent >= 0) {
            return redactPageDescendantLine(line);
          }
          if (node && node.sensitive) {
            sensitiveParentIndent = node.indent;
            return redactPageLineValue(line);
          }
          return line;
        }).join('\\n');
      }
      const hasFocusedSensitiveRow = forceFocusedJson || hasFocusedSensitiveDesktopRow(rawText);
      let desktopSensitiveIndent = -1;
      return lines.map(line => {
        if (line.trimStart().startsWith('{')) {
          return redactSensitiveJsonLine(line, hasFocusedSensitiveRow);
        }
        let indent = 0;
        while (indent < line.length && line[indent] === ' ') indent++;
        const trimmed = line.slice(indent);
        if (desktopSensitiveIndent >= 0 && trimmed && indent <= desktopSensitiveIndent) {
          desktopSensitiveIndent = -1;
        }
        const m = /^\\s*(?:[-+~]\\s+)?\\[(\\d+)\\]\\*?\\s+([^\\s"=(\\[\\]]+(?:\\s+(?:menu\\s+item|button|box|item|tab|bar|cell|text))?)(?:\\s+("(?:[^"\\\\]|\\\\.)*"))?/.exec(line);
        if (!m) return desktopSensitiveIndent >= 0 ? redactDesktopLineValue(line, true) : line;
        const role = m[2];
        const name = unquoteRowField(m[3] || '');
        if (desktopSensitiveIndent >= 0) {
          return redactDesktopLineValue(line, true);
        }
        if (isSensitiveField(role, name, line)) {
          desktopSensitiveIndent = indent;
          return redactDesktopLineValue(line, false);
        }
        return line;
      }).join('\\n');
    };
    const parsePageControls = (text, inlineRows) => {
      const controls = [];
      const stack = [];
      const seenRefs = new Set();
      for (const rawLine of extractSnapshotLines(text)) {
        const node = parsePageControlLine(rawLine);
        if (!node) continue;
        while (stack.length > 0 && stack[stack.length - 1].indent >= node.indent) {
          stack.pop();
        }
        const insideSensitive = stack.some(anc => anc.sensitive);
        if (insideSensitive) {
          node.sensitive = true;
          node.descendantOfSensitive = true;
        }
        // Never bubble sensitive values or any descendant of a sensitive control (such as
        // selected options under Credit Card) into ancestor subtreeText or parent alerts.
        const safeChunk = insideSensitive
          ? ''
          : (node.sensitive ? (node.hasQuotedName ? node.name : '') : (node.inlineText || node.name));
        if (safeChunk) {
          for (const anc of stack) {
            if (anc.subtreeLen < 4000) {
              anc.subtreeParts.push(safeChunk);
              anc.subtreeLen += safeChunk.length + 1;
            }
          }
        }
        if (node.role === 'option' && node.selected === true) {
          const optLabel = node.name || node.inlineText;
          if (optLabel) {
            for (let i = stack.length - 1; i >= 0; i--) {
              if (stack[i].role === 'combobox' || stack[i].role === 'listbox') {
                stack[i].selectedOptions.push(optLabel);
                break;
              }
            }
          }
        }
        if (node.role === 'text' && node.inlineText && stack.length > 0) {
          const parent = stack[stack.length - 1];
          if ((parent.role === 'textbox' || parent.role === 'searchbox') && !parent.inlineText && parent.childTextParts.length < 20) {
            parent.childTextParts.push(node.inlineText);
          }
        }
        stack.push(node);
        if (node.role !== 'text') {
          if (node.ref) seenRefs.add(node.ref);
          controls.push(node);
        }
      }
      if (Array.isArray(inlineRows)) {
        for (const row of inlineRows) {
          const node = parsePageControlLine(row);
          if (!node || (node.ref && seenRefs.has(node.ref))) continue;
          if (node.ref) seenRefs.add(node.ref);
          controls.push(node);
        }
      }
      for (const ctrl of controls) {
        if ((ctrl.role === 'combobox' || ctrl.role === 'listbox') && !ctrl.value && ctrl.selectedOptions.length > 0) {
          ctrl.value = ctrl.selectedOptions.join(', ');
        } else if ((ctrl.role === 'textbox' || ctrl.role === 'searchbox') && !ctrl.value && ctrl.childTextParts.length > 0) {
          ctrl.value = ctrl.childTextParts.join('\\n');
        }
        const pieces = [];
        const addPiece = s => {
          const t = String(s || '').trim();
          if (!t) return;
          if (pieces.length === 0 || pieces[pieces.length - 1] !== t) pieces.push(t);
        };
        if (ctrl.descendantOfSensitive) {
          ctrl.subtreeText = '[redacted]';
        } else if (ctrl.sensitive) {
          ctrl.subtreeText = ctrl.hasQuotedName ? ctrl.name : '[redacted]';
        } else {
          addPiece(ctrl.name);
          if (ctrl.inlineText && ctrl.inlineText !== ctrl.name) addPiece(ctrl.inlineText);
          for (const p of ctrl.subtreeParts) addPiece(p);
          ctrl.subtreeText = pieces.join(' ');
        }
      }
      return controls;
    };
    const parseDesktopControls = (view, fullText) => {
      const info = view && typeof view === 'object' ? wmGet(viewParsedInfo, view) : null;
      const rows = info?.rows;
      if (!rows || !rows.size) return [];
      const byId = new Map();
      const controls = [];
      for (const [id, entry] of rows.entries()) {
        const compactRole = String(entry.role || '').toLowerCase().replace(/[\\s_-]+/g, '');
        const name = unquoteRowField(entry.quotedName || '');
        const value = unquoteRowField(entry.quotedValue || '');
        const valLow = value.trim().toLowerCase();
        let checked;
        if (entry.checked === true || entry.checked === false || entry.checked === 'mixed') {
          checked = entry.checked;
        } else if (CHECKABLE_ROLES.has(compactRole)) {
          if (valLow === '1' || valLow === 'true' || valLow === 'on' || valLow === 'checked') checked = true;
          else if (valLow === 'mixed') checked = 'mixed';
          else checked = false;
        }
        let selected;
        if (entry.selected === true || entry.selected === false) {
          selected = entry.selected;
        } else if (SELECTABLE_ROLES.has(compactRole)) {
          if (valLow === '1' || valLow === 'true') selected = true;
          else selected = false;
        }
        const sensitive = isSensitiveField(entry.role, name, entry.desc, entry.elemId);
        const ctrl = {
          indent: 0,
          role: entry.role,
          name,
          hasQuotedName: Boolean(entry.quotedName && entry.quotedName !== '""'),
          desc: entry.desc || '',
          elemId: entry.elemId || '',
          value,
          inlineText: '',
          ref: '',
          index: String(id),
          checked,
          selected,
          disabled: Boolean(entry.disabled),
          focused: Boolean(entry.focused),
          invalid: false,
          sensitive,
          descendantOfSensitive: false,
          subtreeParts: [],
          subtreeLen: 0,
          subtreeText: '',
          rawLine: String(entry.rawLine || '').trim(),
        };
        byId.set(String(id), ctrl);
        controls.push(ctrl);
      }
      const stack = [];
      for (const rawLine of normalizeLF(fullText).split('\\n')) {
        const m = /^(\\s*)(?:[-+~]\\s+)?\\[(\\d+)\\]\\*?/.exec(rawLine);
        if (!m) continue;
        const ctrl = byId.get(m[2]);
        if (!ctrl) continue;
        ctrl.indent = m[1].length;
        while (stack.length > 0 && stack[stack.length - 1].indent >= ctrl.indent) {
          stack.pop();
        }
        const insideSensitive = stack.some(anc => anc.sensitive);
        if (insideSensitive) {
          ctrl.sensitive = true;
          ctrl.descendantOfSensitive = true;
        }
        const safeChunk = insideSensitive
          ? ''
          : (ctrl.sensitive ? (ctrl.name || ctrl.desc) : (ctrl.name || ctrl.desc || ctrl.value));
        if (safeChunk) {
          for (const anc of stack) {
            if (anc.subtreeLen < 4000) {
              anc.subtreeParts.push(safeChunk);
              anc.subtreeLen += safeChunk.length + 1;
            }
          }
        }
        stack.push(ctrl);
      }
      for (const ctrl of controls) {
        const pieces = [];
        const addPiece = s => {
          const t = String(s || '').trim();
          if (!t) return;
          if (pieces.length === 0 || pieces[pieces.length - 1] !== t) pieces.push(t);
        };
        if (ctrl.descendantOfSensitive) {
          ctrl.subtreeText = '[redacted]';
        } else if (ctrl.sensitive) {
          ctrl.subtreeText = ctrl.name || ctrl.desc || '[redacted]';
        } else {
          addPiece(ctrl.name);
          if (ctrl.desc && ctrl.desc !== ctrl.name) addPiece(ctrl.desc);
          if (ctrl.value && ctrl.value !== ctrl.name) addPiece(ctrl.value);
          for (const p of ctrl.subtreeParts) addPiece(p);
          ctrl.subtreeText = pieces.join(' ');
        }
      }
      return controls;
    };
    const extractLiveDesktopURL = (baseView, rawText, rows) => {
      if (typeof baseView?.structuredContent?.url === 'string' && baseView.structuredContent.url.trim()) {
        return baseView.structuredContent.url.trim();
      }
      if (typeof baseView?._meta?.pageURL === 'string' && baseView._meta.pageURL.trim()) {
        return baseView._meta.pageURL.trim();
      }
      if (typeof baseView?._meta?.url === 'string' && baseView._meta.url.trim()) {
        return baseView._meta.url.trim();
      }
      const norm = normalizeLF(rawText || '');
      const hdrLineMatch = /^window_id=\\S+[^\\n]*\\burl=(?:"((?:[^"\\\\]|\\\\.)*)"|(https?:\\/\\/[^\\s\\]]+))/m.exec(norm);
      if (hdrLineMatch) {
        const candidate = hdrLineMatch[1] ? unquoteRowField('"' + hdrLineMatch[1] + '"') : hdrLineMatch[2];
        if (candidate && extractOrigin(candidate)) return candidate.trim();
      }
      if (rows && rows.size > 0) {
        for (const entry of rows.values()) {
          const compactRole = String(entry.role || '').toLowerCase().replace(/[\\s_-]+/g, '');
          if (compactRole === 'axwebarea' || compactRole === 'documentweb' || compactRole === 'document') {
            const webAreaUrl = /\\burl=(?:"((?:[^"\\\\]|\\\\.)*)"|(https?:\\/\\/[^\\s\\]]+))/.exec(String(entry.rawLine || ''));
            if (webAreaUrl) {
              const cand = webAreaUrl[1] ? unquoteRowField('"' + webAreaUrl[1] + '"') : webAreaUrl[2];
              if (cand && extractOrigin(cand)) return cand.trim();
            }
            break;
          }
          const group = expectCanonicalDesktopRole(entry.role);
          if (group === 'textinput' || group === 'combobox') {
            const val = unquoteRowField(entry.quotedValue || '').trim();
            if (val && extractOrigin(val)) return val;
          }
        }
      }
      return '';
    };
    const detectTruncatedOrOmittedTree = (result, rawText) => {
      if (result?._meta?.truncated === true || result?.structuredContent?.truncated === true) {
        return 'truncated window tree';
      }
      const metaOmitted = Number(result?._meta?.omitted ?? result?.structuredContent?.omitted ?? 0);
      if (Number.isFinite(metaOmitted) && metaOmitted > 0) {
        return 'incomplete window tree (' + metaOmitted + ' omitted)';
      }
      const parts = Array.isArray(result?.content) ? result.content : [];
      for (const p of parts) {
        if (!p || p.type !== 'text' || typeof p.text !== 'string') continue;
        const t = p.text.trim();
        if (t.startsWith('{') && t.endsWith('}')) {
          try {
            const parsedJson = parse(t);
            if (parsedJson && typeof parsedJson === 'object') {
              const jsonOmitted = Number(parsedJson.omitted ?? 0);
              if (Number.isFinite(jsonOmitted) && jsonOmitted > 0) {
                return 'incomplete window tree (' + jsonOmitted + ' omitted)';
              }
              if (parsedJson.truncated === true) {
                return 'truncated window tree';
              }
            }
          } catch {}
        }
      }
      const norm = normalizeLF(rawText || '');
      const omitMatch = /\\b(\\d+)\\s+(?:more\\s+)?(?:elements|controls)\\s+omitted\\b/i.exec(norm);
      if (omitMatch && Number(omitMatch[1]) > 0) {
        return 'incomplete window tree (' + omitMatch[1] + ' omitted)';
      }
      if (/\\bmore controls than one read covers\\b/i.test(norm)) {
        return 'truncated window tree';
      }
      return '';
    };
    const extractDesktopWindowTitle = (view, fullText) => {
      const flags = view && typeof view === 'object' ? wmGet(viewDriverFlags, view) : null;
      if (flags?.liveTitle) return flags.liveTitle;
      if (typeof view?.title === 'string' && view.title.trim()) return view.title.trim();
      if (typeof view?.structuredContent?.title === 'string' && view.structuredContent.title.trim()) {
        return view.structuredContent.title.trim();
      }
      const norm = normalizeLF(fullText);
      const linuxTitle = /^Window "((?:[^"\\\\]|\\\\.)*)"/m.exec(norm);
      if (linuxTitle) return unquoteRowField('"' + linuxTitle[1] + '"');
      const headerTitle = /^window_id=\\S+[^\\n]*\\btitle="((?:[^"\\\\]|\\\\.)*)"/m.exec(norm);
      if (headerTitle) return unquoteRowField('"' + headerTitle[1] + '"');
      const rootWin = /\\[0\\]\\s+(?:AXWindow|Window)\\s+("(?:[^"\\\\]|\\\\.)*")/.exec(norm);
      if (rootWin) return unquoteRowField(rootWin[1]);
      return '';
    };
    const viewURLForExpect = (view, surfaceKind) => {
      const flags = view && typeof view === 'object' ? wmGet(viewDriverFlags, view) : null;
      if (surfaceKind === 'page') return String(view?.url || '');
      if (flags && typeof flags.liveURL === 'string') return flags.liveURL;
      if (typeof view?.structuredContent?.url === 'string' && view.structuredContent.url.trim()) {
        return view.structuredContent.url.trim();
      }
      return typeof view?.url === 'string' ? view.url.trim() : '';
    };
    const viewTitleForExpect = (view, fullText, surfaceKind) => {
      if (surfaceKind === 'page') return String(view?.title || '');
      return extractDesktopWindowTitle(view, fullText);
    };
    const extractVisibleAlerts = controls => {
      const high = [];
      const normal = [];
      const seen = new Set();
      for (const ctrl of controls) {
        const compact = String(ctrl.role || '').toLowerCase().replace(/[\\s_-]+/g, '');
        const isAlertRole = ALERT_SURFACE_ROLES.has(compact);
        if (!isAlertRole && !ctrl.invalid) continue;
        const body = ctrl.descendantOfSensitive
          ? '[redacted]'
          : (ctrl.sensitive ? (ctrl.hasQuotedName || ctrl.desc ? (ctrl.name || ctrl.desc) : '[redacted]') : (ctrl.subtreeText || ctrl.name || ctrl.value));
        const cleanBody = sanitizeInline(body, 160);
        if (!cleanBody) continue;
        const tag = ctrl.invalid && !isAlertRole ? 'invalid ' + ctrl.role : ctrl.role;
        const entry = '[' + tag + '] ' + cleanBody;
        if (seen.has(entry)) continue;
        seen.add(entry);
        if (compact === 'alert' || compact === 'alertdialog' || compact === 'axalert' || ctrl.invalid) {
          high.push(entry);
        } else {
          normal.push(entry);
        }
      }
      return high.concat(normal).slice(0, 5);
    };
    const summarizeControl = (ctrl, spec) => {
      const descSensitive = Boolean(ctrl.descendantOfSensitive);
      const sensitive = descSensitive || Boolean(ctrl.sensitive) || isSensitiveField(ctrl.role, ctrl.hasQuotedName ? ctrl.name : '', ctrl.desc, ctrl.elemId);
      const out = { role: ctrl.role };
      const label = descSensitive ? '[redacted]' : (ctrl.name || ctrl.desc || ctrl.elemId || '');
      if (label || spec.name) out.name = sanitizeInline(label, 120);
      if (spec.value !== null || ctrl.value !== '') {
        out.value = sensitive ? '[redacted]' : sanitizeInline(ctrl.value, 160);
      }
      if (spec.checked !== undefined || ctrl.checked === true || ctrl.checked === 'mixed') {
        out.checked = ctrl.checked === undefined ? null : ctrl.checked;
      }
      if (spec.selected !== undefined || ctrl.selected === true) {
        out.selected = ctrl.selected === undefined ? null : ctrl.selected;
      }
      if (spec.disabled !== undefined || ctrl.disabled === true) {
        out.disabled = ctrl.disabled;
      }
      if (spec.textScopedToControl) {
        out.text = sensitive ? '[redacted]' : sanitizeInline(ctrl.subtreeText || label || ctrl.value, 160);
      }
      if (ctrl.ref) out.ref = ctrl.ref;
      else if (ctrl.index) out.index = ctrl.index;
      return out;
    };
    const describeControlLocator = spec => {
      const parts = [];
      if (spec.role) parts.push(spec.role);
      if (spec.name) parts.push(safeJsonStringify(spec.name.display));
      if (!parts.length) {
        if (spec.value) parts.push('value=' + (spec.sensitiveTarget ? '[redacted]' : safeJsonStringify(spec.value.display)));
        if (spec.checked !== undefined) parts.push('checked=' + spec.checked);
        if (spec.selected !== undefined) parts.push('selected=' + spec.selected);
        if (spec.disabled !== undefined) parts.push('disabled=' + spec.disabled);
      }
      return parts.join(' ') || 'control';
    };
    const controlMatchesLocator = (ctrl, spec, surfaceKind) => {
      if (spec.role && !expectRoleMatches(spec.role, ctrl.role, surfaceKind)) return false;
      if (spec.name) {
        const candidates = [ctrl.name];
        if (ctrl.desc) candidates.push(ctrl.desc);
        if (ctrl.elemId) candidates.push(ctrl.elemId);
        if (!candidates.some(c => spec.name.test(c))) return false;
      }
      return true;
    };
    const controlMatchesState = (ctrl, spec) => {
      if (spec.value) {
        const valOk = spec.value.test(ctrl.value) ||
          (Array.isArray(ctrl.selectedOptions) && ctrl.selectedOptions.some(opt => spec.value.test(opt)));
        if (!valOk) return false;
      }
      if (spec.checked !== undefined && ctrl.checked !== spec.checked) return false;
      if (spec.selected !== undefined && ctrl.selected !== spec.selected) return false;
      if (spec.disabled !== undefined && ctrl.disabled !== spec.disabled) return false;
      if (spec.textScopedToControl) {
        const combined = ctrl.sensitive ? (ctrl.name || '') : (ctrl.subtreeText || ctrl.name || ctrl.value || '');
        if (!spec.text.test(combined)) return false;
      }
      return true;
    };
    const buildBoundedExpectPayload = (expectedSummary, actual, diff, alerts, elapsedMs) => {
      const maxEncodedBytes = 3584;
      const tier1 = {
        expected: expectedSummary,
        actual,
        diff,
        alerts,
        elapsed_ms: elapsedMs,
      };
      if (encodedJsonByteLength(tier1) <= maxEncodedBytes) return tier1;
      const trimmedActual = { ...actual };
      delete trimmedActual.nearby_controls;
      delete trimmedActual.controls;
      const tier2 = {
        expected: expectedSummary,
        actual: trimmedActual,
        diff: Array.isArray(diff) ? diff.slice(0, 4) : diff,
        alerts: Array.isArray(alerts) ? alerts.slice(0, 3) : alerts,
        elapsed_ms: elapsedMs,
      };
      if (encodedJsonByteLength(tier2) <= maxEncodedBytes) return tier2;
      for (const maxStr of [96, 48, 24]) {
        const tier3 = {
          expected: shrinkJsonValue(expectedSummary, maxStr),
          actual: shrinkJsonValue(trimmedActual, maxStr),
          diff: shrinkJsonValue(Array.isArray(diff) ? diff.slice(0, 3) : [], maxStr),
          alerts: shrinkJsonValue(Array.isArray(alerts) ? alerts.slice(0, 2) : [], maxStr),
          elapsed_ms: elapsedMs,
          truncated: true,
        };
        if (encodedJsonByteLength(tier3) <= maxEncodedBytes) return tier3;
      }
      const minimal = {
        expected: shrinkJsonValue(expectedSummary, 16),
        actual: { truncated: true },
        diff: shrinkJsonValue(Array.isArray(diff) ? diff.slice(0, 1) : [], 16),
        alerts: [],
        elapsed_ms: elapsedMs,
        truncated: true,
      };
      if (encodedJsonByteLength(minimal) <= maxEncodedBytes) return minimal;
      return {
        expected: { truncated: true },
        actual: { truncated: true },
        diff: [{ field: Array.isArray(diff) && diff[0]?.field ? String(diff[0].field).slice(0, 24) : 'expect', expected: '[truncated]', actual: '[truncated]' }],
        alerts: [],
        elapsed_ms: elapsedMs,
        truncated: true,
      };
    };
    const makeRedactedSoftView = (view, surfaceKind) => {
      if (!view || typeof view !== 'object') return view;
      const origText = typeof view.text === 'string' ? view.text : '';
      const allPartsText = Array.isArray(view.content)
        ? origText + '\\n' + view.content.map(p => (p && p.type === 'text' && typeof p.text === 'string' ? p.text : '')).join('\\n')
        : origText;
      const focusedSensitive = surfaceKind !== 'page' && hasFocusedSensitiveDesktopRow(allPartsText);
      const redactedText = redactSensitiveViewText(origText, surfaceKind, focusedSensitive);
      let redactedContent = view.content;
      let contentChanged = false;
      if (Array.isArray(view.content)) {
        redactedContent = view.content.map(part => {
          if (part && part.type === 'text' && typeof part.text === 'string') {
            const nextText = redactSensitiveViewText(part.text, surfaceKind, focusedSensitive);
            if (nextText !== part.text) {
              contentChanged = true;
              return Object.freeze({ ...part, text: nextText });
            }
          }
          return part;
        });
      }
      if (redactedText === origText && !contentChanged) return view;
      const wrapped = Object.freeze({
        ...view,
        text: redactedText,
        ...(Array.isArray(redactedContent) ? { content: redactedContent } : {}),
      });
      const flags = wmGet(viewDriverFlags, view);
      if (flags) wmSet(viewDriverFlags, wrapped, flags);
      const info = wmGet(viewParsedInfo, view);
      if (info) wmSet(viewParsedInfo, wrapped, info);
      const inlineRows = wmGet(pageViewInlineRows, view);
      if (inlineRows) wmSet(pageViewInlineRows, wrapped, inlineRows);
      return wrapped;
    };
    const throwExpectationFailed = (spec, evalRes, elapsedMs, latestView, latestText, surfaceKind) => {
      const payload = buildBoundedExpectPayload(spec.expectedSummary, evalRes.actual, evalRes.diff, evalRes.alerts, elapsedMs);
      const payloadJson = safeJsonStringify(payload);
      const diffParts = evalRes.diff.slice(0, 4).map(d => d.field + ': expected ' + safeJsonStringify(d.expected) + ', actual ' + safeJsonStringify(d.actual));
      const alertsNote = evalRes.alerts.length > 0 ? '; alerts: ' + sanitizeInline(evalRes.alerts.slice(0, 3).join(' | '), 220) : '';
      const header =
        'COMPUTER_EXPECTATION_FAILED: Expected ' +
        sanitizeInline(safeJsonStringify(payload.expected), 220) +
        ' within ' +
        elapsedMs +
        'ms; actual ' +
        sanitizeInline(diffParts.join('; ') || safeJsonStringify(payload.actual), 260) +
        alertsNote +
        '. Do not blindly replay the write if the UI already changed or shows an error.';
      const redactedText = redactSensitiveViewText(latestText, surfaceKind).trim();
      const clipped = redactedText
        ? (redactedText.length > 4000 ? redactedText.slice(0, 4000) + '\\n...(truncated)' : redactedText)
        : '';
      const err = new Error(clipped ? header + '\\nCurrent view after failure:\\n' + clipped : header);
      const guestCopy = deepFreezeClone(payload);
      Object.defineProperties(err, {
        code: { value: 'COMPUTER_EXPECTATION_FAILED', enumerable: true },
        expected: { value: guestCopy.expected, enumerable: true },
        actual: { value: guestCopy.actual, enumerable: true },
        diff: { value: guestCopy.diff, enumerable: true },
        alerts: { value: guestCopy.alerts, enumerable: true },
        elapsedMs: { value: elapsedMs, enumerable: true },
        view: { value: makeRedactedSoftView(latestView, surfaceKind), enumerable: true },
        __noAutoContext: { value: true },
      });
      wmSet(expectationErrorDetails, err, payloadJson);
      throw err;
    };
    const runExpect = async (initialView, observeFn, target, opts, surfaceKind, ui, checkInitialRev, useWaitPoll = false, callsPerPoll = 1) => {
      const spec = parseExpectTarget(target);
      const opt = parseExpectOpts(opts);
      const revNs = surfaceKind === 'page' ? 'browser' : 'computer';
      const staleError = () => new Error(
        surfaceKind === 'page'
          ? 'This page view is stale: a newer browser call (another ui.page() or ui.browser.*) replaced it; act on the latest view'
          : 'Window observation expired; observe again',
      );
      let expectedRev = revisions[revNs];
      const assertRevisionCurrent = () => {
        if (revisions[revNs] !== expectedRev) throw staleError();
      };
      const assertObservedViewRevision = view => {
        const flags = view && typeof view === 'object' ? wmGet(viewDriverFlags, view) : null;
        const viewRev = flags && typeof flags.getRevision === 'function' ? flags.getRevision() : flags?.revision;
        if (typeof viewRev === 'number' && viewRev !== revisions[revNs]) {
          throw staleError();
        }
        expectedRev = revisions[revNs];
      };
      if (checkInitialRev) checkInitialRev();
      else assertObservedViewRevision(initialView);
      const assertExpectNotAborted = view => {
        const flags = view && typeof view === 'object' ? wmGet(viewDriverFlags, view) : null;
        const botWall = flags ? flags.botWall === true : Boolean(view?._meta?.bot_wall?.detected);
        if (botWall) {
          throw new Error('COMPUTER_BOT_WALL: expect aborted because a bot wall or challenge appeared.');
        }
        const closed = flags ? flags.windowClosed === true : view?._meta?.window_closed === true;
        if (closed) {
          throw new Error('COMPUTER_WINDOW_NOT_FOUND: expect aborted because the target window closed.');
        }
      };
      const textForExpect = view => {
        if (surfaceKind === 'desktop') {
          const info = view && typeof view === 'object' ? wmGet(viewParsedInfo, view) : null;
          if (info && typeof info.fullText === 'string') return info.fullText;
        }
        return String(view?.text || '');
      };
      const unreadableForExpect = view => {
        const flags = view && typeof view === 'object' ? wmGet(viewDriverFlags, view) : null;
        if (surfaceKind === 'desktop') {
          if (flags ? flags.otherSpace : view?._meta?.window_other_space === true) return 'window_other_space';
          if (flags ? flags.offscreen : view?._meta?.window_offscreen === true) return 'window_offscreen';
          const degraded = flags
            ? flags.degradedReason
            : ((typeof view?._meta?.degraded_reason === 'string' && view._meta.degraded_reason.trim()) ||
              (typeof view?.structuredContent?.degraded_reason === 'string' && view.structuredContent.degraded_reason.trim()) ||
              '');
          if (degraded) return 'degraded (' + degraded + ')';
          if (flags ? flags.windowTreeEmpty : view?._meta?.window_tree_empty === true) return 'empty window tree';
          if (flags?.partial === true) return flags.partialReason || 'partial window view';
          const info = view && typeof view === 'object' ? wmGet(viewParsedInfo, view) : null;
          if (info && (info.hasTreeText === false || info.emptyTree === true)) return 'empty window tree';
          if (!info && (!view?.text || !String(view.text).trim())) return 'empty window tree';
          return '';
        }
        if (surfaceKind === 'page') {
          if (typeof view?.text !== 'string') return 'empty page snapshot';
          if (flags?.ariaEmpty === true) return 'empty page snapshot';
          const inlineRows = wmGet(pageViewInlineRows, view);
          const hasInline = Array.isArray(inlineRows) && inlineRows.length > 0;
          const norm = normalizeLF(view.text);
          const snap = findLastSnapshotYaml(norm);
          if (flags?.hasSnapshot === false) return 'missing page snapshot';
          if (snap) {
            const nonEmpty = snap.body ? snap.body.split('\\n').some(line => line.trim().length > 0) : false;
            if (!nonEmpty && !hasInline) return 'empty page snapshot';
            return '';
          }
          if (/(?:^|\\n)### Page(?:\\n|$)/.test(norm) && !hasInline) {
            return 'missing page snapshot';
          }
          const parsedControls = parsePageControls(view.text, inlineRows);
          if (parsedControls.length === 0 && !hasInline) {
            return 'empty page snapshot';
          }
          return '';
        }
        return '';
      };
      const needsInitialFullRead = view => {
        const flags = view && typeof view === 'object' ? wmGet(viewDriverFlags, view) : null;
        if (surfaceKind === 'desktop') return Boolean(flags?.partial);
        if (surfaceKind === 'page') {
          if (flags?.hasSnapshot === false || flags?.partial) return true;
          const norm = normalizeLF(String(view?.text || ''));
          return /(?:^|\\n)### Page(?:\\n|$)/.test(norm) && findLastSnapshotYaml(norm) === null;
        }
        return false;
      };
      const controlsForView = (view, fullText) => surfaceKind === 'page'
        ? parsePageControls(fullText, wmGet(pageViewInlineRows, view))
        : parseDesktopControls(view, fullText);
      const evaluate = view => {
        assertExpectNotAborted(view);
        const unreadable = unreadableForExpect(view);
        if (unreadable) {
          return {
            ok: false,
            actual: { unreadable },
            diff: [{ field: 'view', expected: 'readable view', actual: unreadable }],
            alerts: [],
          };
        }
        const fullText = textForExpect(view);
        const actual = {};
        const diff = [];
        let parsedControls = null;
        const getControls = () => {
          if (parsedControls === null) parsedControls = controlsForView(view, fullText);
          return parsedControls;
        };
        if (spec.url) {
          const curUrl = viewURLForExpect(view, surfaceKind);
          actual.url = sanitizeInline(curUrl, 200);
          if (!spec.url.test(curUrl)) {
            diff.push({ field: 'url', expected: sanitizeInline(spec.url.display, 160), actual: actual.url });
          }
        }
        if (spec.title) {
          const curTitle = viewTitleForExpect(view, fullText, surfaceKind);
          actual.title = sanitizeInline(curTitle, 160);
          if (!spec.title.test(curTitle)) {
            diff.push({ field: 'title', expected: sanitizeInline(spec.title.display, 160), actual: actual.title });
          }
        }
        if (spec.notText) {
          const present = spec.notText.test(fullText);
          if (present) {
            actual.not_text_present = true;
            diff.push({ field: 'notText', expected: 'absent: ' + sanitizeInline(spec.notText.display, 120), actual: 'present' });
          }
        }
        if (spec.text && !spec.textScopedToControl) {
          const matched = spec.text.test(fullText);
          if (!spec.hasControlSpec && spec.wantGone) {
            if (matched) {
              actual.text_present = true;
              diff.push({ field: 'text', expected: 'gone: ' + sanitizeInline(spec.text.display, 120), actual: 'still present' });
            }
          } else if (!matched) {
            actual.text_matched = false;
            diff.push({ field: 'text', expected: sanitizeInline(spec.text.display, 120), actual: 'not found' });
          }
        }
        if (spec.hasControlSpec) {
          const controls = getControls();
          const locatorMatches = controls.filter(c => controlMatchesLocator(c, spec, surfaceKind));
          const fullMatches = locatorMatches.filter(c => controlMatchesState(c, spec));
          if (spec.wantGone) {
            actual.matched_count = fullMatches.length;
            if (fullMatches.length > 0) {
              actual.control = summarizeControl(fullMatches[0], spec);
              diff.push({ field: 'gone', expected: true, actual: 'still present (' + fullMatches.length + ')' });
            }
          } else if (fullMatches.length > 0) {
            actual.matched_count = fullMatches.length;
            actual.control = summarizeControl(fullMatches[0], spec);
          } else if (locatorMatches.length > 0) {
            actual.matched_count = locatorMatches.length;
            const cand = locatorMatches[0];
            const summary = summarizeControl(cand, spec);
            actual.control = summary;
            if (locatorMatches.length > 1) {
              actual.controls = locatorMatches.slice(0, 3).map(c => summarizeControl(c, spec));
            }
            const sensitive = Boolean(cand.sensitive || cand.descendantOfSensitive) || isSensitiveField(cand.role, cand.hasQuotedName ? cand.name : '', cand.desc, cand.elemId) || spec.sensitiveTarget;
            if (spec.value) {
              const valOk = spec.value.test(cand.value) ||
                (Array.isArray(cand.selectedOptions) && cand.selectedOptions.some(opt => spec.value.test(opt)));
              if (!valOk) {
                diff.push({
                  field: 'value',
                  expected: sensitive ? '[redacted]' : sanitizeInline(spec.value.display, 120),
                  actual: sensitive ? '[redacted]' : sanitizeInline(cand.value, 120),
                });
              }
            }
            if (spec.checked !== undefined && cand.checked !== spec.checked) {
              diff.push({ field: 'checked', expected: spec.checked, actual: cand.checked === undefined ? null : cand.checked });
            }
            if (spec.selected !== undefined && cand.selected !== spec.selected) {
              diff.push({ field: 'selected', expected: spec.selected, actual: cand.selected === undefined ? null : cand.selected });
            }
            if (spec.disabled !== undefined && cand.disabled !== spec.disabled) {
              diff.push({ field: 'disabled', expected: spec.disabled, actual: cand.disabled });
            }
            if (spec.textScopedToControl) {
              const combined = sensitive ? (cand.name || '') : (cand.subtreeText || cand.name || cand.value || '');
              if (!spec.text.test(combined)) {
                diff.push({
                  field: 'text',
                  expected: sensitive ? '[redacted]' : sanitizeInline(spec.text.display, 120),
                  actual: sensitive ? '[redacted]' : sanitizeInline(combined, 120),
                });
              }
            }
          } else {
            actual.matched_count = 0;
            actual.control = null;
            const nearby = [];
            for (const c of controls) {
              if (nearby.length >= 5) break;
              if (spec.role && !expectRoleMatches(spec.role, c.role, surfaceKind)) continue;
              const lbl = c.descendantOfSensitive ? '[redacted]' : (c.name || c.desc || c.elemId || '');
              if (lbl) nearby.push(c.role + ' ' + safeJsonStringify(sanitizeInline(lbl, 60)));
            }
            if (nearby.length > 0) actual.nearby_controls = nearby;
            diff.push({ field: 'control', expected: describeControlLocator(spec), actual: 'not found' });
          }
        }
        const viewFlags = view && typeof view === 'object' ? wmGet(viewDriverFlags, view) : null;
        const truncatedReason = viewFlags?.truncatedReason || '';
        if (diff.length === 0 && truncatedReason && (spec.wantGone || spec.notText)) {
          actual.incomplete = truncatedReason;
          diff.push({ field: 'view', expected: 'complete view for absence check', actual: truncatedReason });
        }
        const ok = diff.length === 0;
        const alerts = (!ok || opt.soft) ? extractVisibleAlerts(getControls()) : [];
        return { ok, actual, diff, alerts };
      };
      const startedAt = dateNow();
      const deadline = startedAt + opt.timeoutMs;
      const pollOpts = useWaitPoll
        ? { full: true, screenshot: false, wait_poll: true }
        : { full: true, screenshot: false };
      let current = initialView;
      if (needsInitialFullRead(current)) {
        assertExpectNotAborted(current);
        assertRevisionCurrent();
        if (next + callsPerPoll <= maxCalls) {
          current = surfaceKind === 'desktop'
            ? await observeFn(pollOpts)
            : await observeFn();
          assertObservedViewRevision(current);
        }
      }
      let evalRes = evaluate(current);
      if (evalRes.ok) {
        if (opt.soft) {
          return Object.freeze({
            ok: true,
            view: current,
            expected: deepFreezeClone(spec.expectedSummary),
            actual: deepFreezeClone(evalRes.actual),
            diff: null,
            alerts: deepFreezeClone(evalRes.alerts),
            elapsedMs: dateNow() - startedAt,
          });
        }
        return current;
      }
      if (opt.timeoutMs > 0) {
        const backoff = uiFeatures.settle_v2 !== false
          ? [50, 75, 100, 150, 200, 250, 350, 500]
          : [150, 200, 250, 300, 300, 300, 400, 500, 500, 750];
        const maxPolls = 25;
        for (let poll = 0; poll < maxPolls; poll++) {
          assertRevisionCurrent();
          const remaining = deadline - dateNow();
          if (remaining < 10) break;
          const remSleepCount = maxExecSleeps - execSleepCount;
          const remSleepMs = maxExecSleepMs - execSleepTotalMs;
          if (remSleepCount <= 0 || remSleepMs < 10 || next + callsPerPoll > maxCalls) break;
          const baseStep = opt.intervalMs !== null ? opt.intervalMs : backoff[Math.min(poll, backoff.length - 1)];
          const step = Math.min(baseStep, remaining, remSleepMs);
          if (step < 10) break;
          await sleepMs(owner, step);
          assertRevisionCurrent();
          if (next + callsPerPoll > maxCalls) break;
          current = surfaceKind === 'desktop'
            ? await observeFn(pollOpts)
            : await observeFn();
          assertObservedViewRevision(current);
          evalRes = evaluate(current);
          if (evalRes.ok) {
            if (opt.soft) {
              return Object.freeze({
                ok: true,
                view: current,
                expected: deepFreezeClone(spec.expectedSummary),
                actual: deepFreezeClone(evalRes.actual),
                diff: null,
                alerts: deepFreezeClone(evalRes.alerts),
                elapsedMs: dateNow() - startedAt,
              });
            }
            return current;
          }
        }
      }
      const elapsedMs = dateNow() - startedAt;
      if (opt.soft) {
        return Object.freeze({
          ok: false,
          view: makeRedactedSoftView(current, surfaceKind),
          expected: deepFreezeClone(spec.expectedSummary),
          actual: deepFreezeClone(evalRes.actual),
          diff: deepFreezeClone(evalRes.diff),
          alerts: deepFreezeClone(evalRes.alerts),
          elapsedMs,
        });
      }
      throwExpectationFailed(spec, evalRes, elapsedMs, current, textForExpect(current), surfaceKind);
    };
    const failExpectCallBudget = (target, opts) => {
      const spec = parseExpectTarget(target);
      const opt = parseExpectOpts(opts);
      const evalRes = {
        ok: false,
        actual: { call_budget_exhausted: true },
        diff: [{ field: 'budget', expected: 'calls available', actual: 'call budget exhausted' }],
        alerts: [],
      };
      if (opt.soft) {
        return Object.freeze({
          ok: false,
          view: null,
          expected: deepFreezeClone(spec.expectedSummary),
          actual: deepFreezeClone(evalRes.actual),
          diff: deepFreezeClone(evalRes.diff),
          alerts: [],
          elapsedMs: 0,
        });
      }
      throwExpectationFailed(spec, evalRes, 0, null, '', 'desktop');
    };
    const VISUAL_OVERLAY_KEYS = new Set(['som', 'grid', 'rulers']);
    const VISUAL_ZOOM_KEYS = new Set(['som', 'grid', 'rulers', 'padding']);
    const VISUAL_RECT_KEYS = new Set(['x', 'y', 'width', 'height', 'w', 'h']);
    const MAX_VISUAL_COORD = 1000000;
    const parseVisualOverlayOpts = (opts, allowPadding) => {
      if (opts === undefined || opts === null) {
        return { wantTransform: false, som: false, gridCols: 0, gridRows: 0, rulers: undefined, padding: 0, hasPadding: false };
      }
      if (typeof opts !== 'object' || Array.isArray(opts)) {
        throw new Error('Visual overlay options must be an object');
      }
      const allowed = allowPadding ? VISUAL_ZOOM_KEYS : VISUAL_OVERLAY_KEYS;
      for (const k of Object.keys(opts)) {
        if (!allowed.has(k)) throw new Error('Unsupported visual option: ' + k);
      }
      let som = false;
      if (opts.som !== undefined) {
        if (typeof opts.som !== 'boolean') throw new Error('som option must be a boolean');
        som = opts.som;
      }
      let gridCols = 0;
      let gridRows = 0;
      if (opts.grid !== undefined) {
        if (opts.som === false) throw new Error('Conflicting visual options: som=false cannot be combined with grid');
        if (typeof opts.grid === 'number') {
          if (!Number.isSafeInteger(opts.grid) || opts.grid < 2 || opts.grid > 12) {
            throw new Error('grid option must be an integer between 2 and 12');
          }
          gridCols = opts.grid;
          gridRows = opts.grid;
          som = true;
        } else if (opts.grid && typeof opts.grid === 'object' && !Array.isArray(opts.grid)) {
          for (const gk of Object.keys(opts.grid)) {
            if (gk !== 'cols' && gk !== 'rows') throw new Error('Unsupported grid option key: ' + gk);
          }
          if (opts.grid.cols !== undefined) {
            if (!Number.isSafeInteger(opts.grid.cols) || opts.grid.cols < 2 || opts.grid.cols > 12) {
              throw new Error('grid.cols must be an integer between 2 and 12');
            }
            gridCols = opts.grid.cols;
          }
          if (opts.grid.rows !== undefined) {
            if (!Number.isSafeInteger(opts.grid.rows) || opts.grid.rows < 2 || opts.grid.rows > 12) {
              throw new Error('grid.rows must be an integer between 2 and 12');
            }
            gridRows = opts.grid.rows;
          }
          if (gridCols === 0 && gridRows === 0) throw new Error('grid object must specify cols and/or rows');
          som = true;
        } else {
          throw new Error('grid option must be an integer (2..12) or {cols, rows}');
        }
      }
      let rulers;
      if (opts.rulers !== undefined) {
        if (typeof opts.rulers !== 'boolean') throw new Error('rulers option must be a boolean');
        rulers = opts.rulers;
      }
      let padding = 0;
      let hasPadding = false;
      if (allowPadding && opts.padding !== undefined) {
        if (!Number.isSafeInteger(opts.padding) || opts.padding < 0 || opts.padding > 200) {
          throw new Error('padding option must be an integer between 0 and 200');
        }
        padding = opts.padding;
        hasPadding = true;
      }
      // Explicitly passing {som: false} or {rulers: false} without a grid must
      // keep zero-overhead raw screenshot semantics without invoking transform.
      const wantTransform = som || gridCols > 0 || gridRows > 0 || rulers === true;
      return { wantTransform, som, gridCols, gridRows, rulers, padding, hasPadding };
    };
    const validateBoundedVisualRect = (x, y, width, height, shapeLabel) => {
      if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(width) || !Number.isFinite(height)) {
        throw new Error('zoom rect requires finite numeric ' + shapeLabel);
      }
      if (Math.abs(x) > MAX_VISUAL_COORD || Math.abs(y) > MAX_VISUAL_COORD || width > MAX_VISUAL_COORD || height > MAX_VISUAL_COORD) {
        throw new Error('zoom rect coordinates exceed safe bounds (+/-' + MAX_VISUAL_COORD + ')');
      }
      const rx = Math.round(x), ry = Math.round(y), rw = Math.round(width), rh = Math.round(height);
      if (rw <= 0 || rh <= 0) throw new Error('zoom rect requires positive width and height');
      return { x: rx, y: ry, width: rw, height: rh };
    };
    const parseVisualRectArg = rect => {
      if (Array.isArray(rect)) {
        if (rect.length !== 4) return null;
        const [x, y, width, height] = rect;
        if (typeof x !== 'number' || typeof y !== 'number' || typeof width !== 'number' || typeof height !== 'number') return null;
        return validateBoundedVisualRect(x, y, width, height, '[x, y, width, height]');
      }
      if (rect && typeof rect === 'object' && ('x' in rect || 'y' in rect || 'width' in rect || 'height' in rect || 'w' in rect || 'h' in rect)) {
        for (const k of Object.keys(rect)) {
          if (!VISUAL_RECT_KEYS.has(k)) throw new Error('Unsupported zoom rect key: ' + k);
        }
        const x = rect.x;
        const y = rect.y;
        const width = rect.width !== undefined ? rect.width : rect.w;
        const height = rect.height !== undefined ? rect.height : rect.h;
        if (typeof x !== 'number' || typeof y !== 'number' || typeof width !== 'number' || typeof height !== 'number') {
          throw new Error('zoom rect requires finite numeric {x, y, width, height}');
        }
        return validateBoundedVisualRect(x, y, width, height, '{x, y, width, height}');
      }
      return null;
    };
    const extractImageIDFromResult = res => {
      const parts = Array.isArray(res?.content) ? res.content : [];
      for (const p of parts) {
        if (p && p.type === 'image' && typeof p.image_id === 'string' && p.image_id) return p.image_id;
      }
      return '';
    };
    const hasCanvasRoleInSnapshot = (snapshot, rawText) => {
      if (snapshot?._meta?.hasSnapshot === false || snapshot?._meta?.ariaEmpty === true) return false;
      // Fast substring precheck keeps huge 20,000-row snapshots O(1) inside QuickJS-WASI.
      if (!rawText || (!rawText.includes('canvas') && !rawText.includes('Canvas') && !rawText.includes('CANVAS'))) return false;
      const snap = findLastSnapshotYaml(normalizeLF(rawText));
      if (!snap || !snap.body) return false;
      // Stop at any subsequent markdown section heading so an unclosed YAML fence
      // cannot let trailing event or modal lines trigger the canvas hint.
      const nextSection = /(?:^|\\n)###[ \\t]+/.exec(snap.body);
      const yamlBody = nextSection ? snap.body.slice(0, nextSection.index) : snap.body;
      return /(?:^|\\n)[ \\t]*-[ \\t]+'?canvas(?:'?[ \\t"':\\[]|$)/i.test(yamlBody);
    };
    const runVisualTransform = async (imageId, crop, parsedOpts, surface, extra = null) => {
      if (!imageId) throw new Error('Visual transform requires a captured image; observe or capture again');
      const args = { image_id: imageId, surface };
      if (crop) args.crop = crop;
      if (extra?.element_token) args.element_token = extra.element_token;
      if (extra?.window_origin) args.window_origin = extra.window_origin;
      if (parsedOpts.padding > 0) args.padding = parsedOpts.padding;
      if (parsedOpts.som) args.som = true;
      if (parsedOpts.gridCols > 0) args.grid_cols = parsedOpts.gridCols;
      if (parsedOpts.gridRows > 0) args.grid_rows = parsedOpts.gridRows;
      if (parsedOpts.rulers !== undefined) args.rulers = parsedOpts.rulers;
      return await call(owner, 'visual', 'transform', args);
    };
    const resolveLinuxWindowBounds = async (pid, windowId, baseResult) => {
      const wb = baseResult?.structuredContent?.window_bounds;
      if (wb && Number.isFinite(Number(wb.x)) && Number.isFinite(Number(wb.y))) {
        return {
          x: Math.round(Number(wb.x)),
          y: Math.round(Number(wb.y)),
          width: Number.isFinite(Number(wb.width)) ? Math.round(Number(wb.width)) : 0,
          height: Number.isFinite(Number(wb.height)) ? Math.round(Number(wb.height)) : 0,
        };
      }
      if (!(windowId > 0)) return null;
      try {
        const listed = await c.list_windows(pid > 0 ? { pid } : {});
        const wins = Array.isArray(listed?.structuredContent?.windows) ? listed.structuredContent.windows : [];
        const match = wins.find(w => w && Number(w.window_id) === Number(windowId));
        const bnd = match?.bounds;
        if (bnd && Number.isFinite(Number(bnd.x)) && Number.isFinite(Number(bnd.y))) {
          return {
            x: Math.round(Number(bnd.x)),
            y: Math.round(Number(bnd.y)),
            width: Number.isFinite(Number(bnd.width ?? bnd.w)) ? Math.round(Number(bnd.width ?? bnd.w)) : 0,
            height: Number.isFinite(Number(bnd.height ?? bnd.h)) ? Math.round(Number(bnd.height ?? bnd.h)) : 0,
          };
        }
      } catch {
        return null;
      }
      return null;
    };
    const translateLinuxWindowRect = (rect, winBounds, requireBounds = false, windowId = 0) => {
      if (!winBounds) {
        if (requireBounds) {
          throw new Error(
            'Linux window bounds are unavailable' +
              (windowId > 0 ? ' for window_id ' + windowId : '') +
              '; cannot safely map window-local zoom coordinates onto the root desktop screenshot'
          );
        }
        return { crop: rect, origin: null };
      }
      let rx0 = rect.x;
      let ry0 = rect.y;
      let rx1 = rect.x + rect.width;
      let ry1 = rect.y + rect.height;
      if (winBounds.width > 0 && winBounds.height > 0) {
        if (rx0 >= winBounds.width || ry0 >= winBounds.height || rx1 <= 0 || ry1 <= 0) {
          throw new Error('zoom rect lies outside the ' + winBounds.width + 'x' + winBounds.height + ' Linux window bounds');
        }
        rx0 = Math.max(0, rx0);
        ry0 = Math.max(0, ry0);
        rx1 = Math.min(winBounds.width, rx1);
        ry1 = Math.min(winBounds.height, ry1);
      }
      return {
        crop: { x: winBounds.x + rx0, y: winBounds.y + ry0, width: Math.max(1, rx1 - rx0), height: Math.max(1, ry1 - ry0) },
        origin: { x: winBounds.x, y: winBounds.y },
      };
    };
    const normalizePageScope = opts => {
      if (!opts || typeof opts !== 'object' || opts.scope === undefined || opts.scope === null) return undefined;
      if (opts.scope === 'viewport' || opts.scope === 'full') return opts.scope;
      throw new Error('Page scope must be "viewport" or "full"');
    };
    const buildPageView = (snapshot, revision, ui, viewOpts = null) => {
      const resolvedViewOpts = typeof viewOpts === 'string'
        ? { capturedImageId: viewOpts, compact: true }
        : (viewOpts && typeof viewOpts === 'object' ? viewOpts : {});
      const wantCompact = resolvedViewOpts.compact !== false;
      const capturedImageId = typeof resolvedViewOpts.capturedImageId === 'string' ? resolvedViewOpts.capturedImageId : '';
      const viewScope = normalizePageScope(resolvedViewOpts);
      const isSkippedSnapshot = Boolean(resolvedViewOpts.snapshotSkipped === true || snapshot?._meta?.snapshotSkipped === true);
      const refSnapshot = resolvedViewOpts.refSnapshot || snapshot;
      const refNavGen = typeof resolvedViewOpts.navGeneration === 'number'
        ? resolvedViewOpts.navGeneration
        : (typeof snapshot?._meta?.navGeneration === 'number' ? snapshot._meta.navGeneration : null);
      const allowViewportWire = resolvedViewOpts.viewportWire !== false && viewScope !== 'full';
      const vpScope = snapshot && typeof snapshot === 'object' && wmHas(rawReplyViewportScope, snapshot) ? wmGet(rawReplyViewportScope, snapshot) : null;
      const vpWire = snapshot && typeof snapshot === 'object' && wmHas(rawReplyViewportWire, snapshot) ? wmGet(rawReplyViewportWire, snapshot) : null;
      const isViewportPruned = Boolean(vpScope && vpScope.mode === 'viewport');
      const isViewportIncomplete = Boolean(vpScope && vpScope.mode === 'viewport' && (vpScope.pruned === true || vpScope.complete === false || vpScope.omitted > 0));
      const read = async (obsOpts) => {
        const nextCompact = (obsOpts && typeof obsOpts === 'object' && typeof obsOpts.compact === 'boolean')
          ? obsOpts.compact
          : wantCompact;
        const nextScope = (obsOpts && typeof obsOpts === 'object' && 'scope' in obsOpts)
          ? normalizePageScope(obsOpts)
          : viewScope;
        const pending = b.snapshot(nextScope ? { scope: nextScope } : {});
        const nextRevision = revisions.browser;
        return buildPageView(await pending, nextRevision, ui, { compact: nextCompact, scope: nextScope });
      };
      const rawSnapshotText = ui.text(snapshot);
      const canvasHint = hasCanvasRoleInSnapshot(snapshot, rawSnapshotText)
        ? '[Visual canvas detected: call v.capture({som: true}) or v.zoom({x, y, width, height}, {som: true}) and v.clickAt(x, y) for pixel-accurate targeting.]'
        : '';
      const snapshotText = canvasHint && !rawSnapshotText.includes(canvasHint)
        ? (rawSnapshotText ? rawSnapshotText + '\\n' + canvasHint : canvasHint)
        : rawSnapshotText;
      const pageURL = typeof snapshot?._meta?.pageURL === 'string'
        ? snapshot._meta.pageURL.trim()
        : typeof snapshot?.structuredContent?.url === 'string'
          ? snapshot.structuredContent.url.trim()
          : extractPageURL(snapshotText);
      const pageTitle = typeof snapshot?._meta?.pageTitle === 'string'
        ? snapshot._meta.pageTitle.trim()
        : typeof snapshot?.structuredContent?.title === 'string'
          ? snapshot.structuredContent.title.trim()
          : extractPageTitle(snapshotText);
      if (snapshot._meta?.bot_wall?.detected) {
        lastPageURL = '';
      } else if (pageURL) {
        lastPageURL = pageURL;
      }
      const checkRevision = () => {
        if (revision !== revisions.browser) throw new Error('This page view is stale: a newer browser call (another ui.page() or ui.browser.*) replaced it; act on the latest view');
      };
      const expectedObservation = snapshot._meta?.viewportObservation;
      const resolveTarget = (snap, roleOrRef, name) => {
        if (isDirectPageRef(roleOrRef)) return verifyPageRef(isSkippedSnapshot ? refSnapshot : snap, roleOrRef);
        if (isSkippedSnapshot) {
          throw new Error('Snapshot was skipped via { observe: false }; only direct ref targets or await v.observe() are allowed');
        }
        if (name === undefined && isRoleNameTuple(roleOrRef)) return ui.ref(snap, roleOrRef[0], roleOrRef[1]);
        return ui.ref(snap, roleOrRef, name);
      };
      const attachSkippedTextGuard = obj => {
        Object.defineProperty(obj, 'text', {
          enumerable: false,
          configurable: false,
          get() {
            throw new Error('Snapshot was skipped via { observe: false }; call await v.observe() before reading v.text');
          },
        });
        return Object.freeze(obj);
      };
      const wrapVisualPageFrame = (baseSnapshot, baseRevision, transformed, includeBaseText) => {
        const legend = textOf(transformed);
        const newImgId = extractImageIDFromResult(transformed);
        const nextMeta = {
          ...(baseSnapshot?._meta && typeof baseSnapshot._meta === 'object' ? baseSnapshot._meta : {}),
          ...(transformed?._meta && typeof transformed._meta === 'object' ? transformed._meta : {}),
        };
        const nextSnapshot = {...baseSnapshot, _meta: nextMeta};
        if (wmHas(rawReplyCompact, baseSnapshot)) wmSet(rawReplyCompact, nextSnapshot, wmGet(rawReplyCompact, baseSnapshot));
        if (wmHas(rawReplyViewportScope, baseSnapshot)) wmSet(rawReplyViewportScope, nextSnapshot, wmGet(rawReplyViewportScope, baseSnapshot));
        if (wmHas(rawReplyViewportWire, baseSnapshot)) wmSet(rawReplyViewportWire, nextSnapshot, wmGet(rawReplyViewportWire, baseSnapshot));
        const baseView = buildPageView(nextSnapshot, baseRevision, ui, { compact: wantCompact, capturedImageId: newImgId, scope: viewScope, viewportWire: allowViewportWire });
        const combinedText = includeBaseText && baseView.text
          ? (legend ? legend + '\\n\\n' + baseView.text : baseView.text)
          : (legend || baseView.text);
        const wrapped = Object.freeze({
          ...transformed,
          ...baseView,
          text: combinedText,
          content: transformed.content,
          ...(transformed.structuredContent ? { structuredContent: transformed.structuredContent } : {}),
          ...(Object.keys(nextMeta).length > 0 ? { _meta: nextMeta } : {}),
        });
        if (includeBaseText && wmHas(viewCompactWire, baseView)) {
          const baseCw = wmGet(viewCompactWire, baseView);
          const cwText = legend ? (baseCw.text ? legend + '\\n\\n' + baseCw.text : legend) : baseCw.text;
          wmSet(viewCompactWire, wrapped, { ...baseCw, text: cwText });
        }
        if (wmHas(pageViewInlineRows, baseView)) wmSet(pageViewInlineRows, wrapped, wmGet(pageViewInlineRows, baseView));
        if (wmHas(viewDriverFlags, baseView)) wmSet(viewDriverFlags, wrapped, wmGet(viewDriverFlags, baseView));
        return wrapped;
      };
      const capture = async opts => {
        checkRevision();
        const overlay = parseVisualOverlayOpts(opts, false);
        if (!expectedObservation) throw new Error('Capture requires a current viewport observation');
        const pending = b.take_screenshot({type: 'png', expectedObservation});
        const nextRevision = revisions.browser;
        const frame = await pending;
        if (nextRevision !== revisions.browser || !frame._meta?.viewportObservation || !frame.content.some(p => p.type === 'image'))
          throw new Error('Viewport capture unavailable; observe again');
        const frameImgId = extractImageIDFromResult(frame);
        const nextSnapshot = {...snapshot, _meta: {...snapshot._meta, viewportObservation: frame._meta.viewportObservation}};
        if (wmHas(rawReplyCompact, snapshot)) wmSet(rawReplyCompact, nextSnapshot, wmGet(rawReplyCompact, snapshot));
        if (wmHas(rawReplyViewportScope, snapshot)) wmSet(rawReplyViewportScope, nextSnapshot, wmGet(rawReplyViewportScope, snapshot));
        if (wmHas(rawReplyViewportWire, snapshot)) wmSet(rawReplyViewportWire, nextSnapshot, wmGet(rawReplyViewportWire, snapshot));
        if (overlay.wantTransform) {
          const transformed = await runVisualTransform(frameImgId, null, overlay, 'browser');
          if (nextRevision !== revisions.browser) throw new Error('Viewport capture unavailable; observe again');
          return wrapVisualPageFrame(nextSnapshot, nextRevision, transformed, true);
        }
        const scaleNote = textOf(frame);
        const baseView = buildPageView(nextSnapshot, nextRevision, ui, { compact: wantCompact, capturedImageId: frameImgId, scope: viewScope, viewportWire: allowViewportWire });
        const mergedText = scaleNote && !baseView.text.includes(scaleNote)
          ? (baseView.text ? scaleNote + '\\n\\n' + baseView.text : scaleNote)
          : baseView.text;
        const wrapped = Object.freeze({...frame, ...baseView, text: mergedText});
        if (wmHas(viewCompactWire, baseView)) {
          const baseCw = wmGet(viewCompactWire, baseView);
          const nextCwText = scaleNote && !baseCw.text.includes(scaleNote)
            ? (baseCw.text ? scaleNote + '\\n\\n' + baseCw.text : scaleNote)
            : baseCw.text;
          wmSet(viewCompactWire, wrapped, { ...baseCw, text: nextCwText });
        }
        if (wmHas(pageViewInlineRows, baseView)) wmSet(pageViewInlineRows, wrapped, wmGet(pageViewInlineRows, baseView));
        if (wmHas(viewDriverFlags, baseView)) wmSet(viewDriverFlags, wrapped, wmGet(viewDriverFlags, baseView));
        return wrapped;
      };
      const zoom = async (rectOrTarget, opts) => {
        checkRevision();
        const overlay = parseVisualOverlayOpts(opts, true);
        const rect = parseVisualRectArg(rectOrTarget);
        if (rect) {
          let sourceImgId = capturedImageId;
          let activeSnapshot = snapshot;
          let activeRev = revision;
          if (!sourceImgId) {
            const frame = await capture();
            sourceImgId = extractImageIDFromResult(frame);
            activeSnapshot = {...snapshot, _meta: {...snapshot._meta, viewportObservation: frame._meta?.viewportObservation}};
            if (wmHas(rawReplyCompact, snapshot)) wmSet(rawReplyCompact, activeSnapshot, wmGet(rawReplyCompact, snapshot));
            if (wmHas(rawReplyViewportScope, snapshot)) wmSet(rawReplyViewportScope, activeSnapshot, wmGet(rawReplyViewportScope, snapshot));
            if (wmHas(rawReplyViewportWire, snapshot)) wmSet(rawReplyViewportWire, activeSnapshot, wmGet(rawReplyViewportWire, snapshot));
            activeRev = revisions.browser;
          }
          const transformed = await runVisualTransform(sourceImgId, rect, overlay, 'browser');
          if (activeRev !== revisions.browser) throw new Error('Viewport capture unavailable; observe again');
          return wrapVisualPageFrame(activeSnapshot, activeRev, transformed, true);
        }
        if (overlay.padding > 0) {
          throw new Error('padding is only supported for rectangle or desktop control zoom; pass {x, y, width, height} to pad a browser region');
        }
        let targetRef = '';
        if (isDirectPageRef(rectOrTarget)) {
          targetRef = verifyPageRef(snapshot, rectOrTarget);
        } else if (isRoleNameTuple(rectOrTarget)) {
          targetRef = ui.ref(snapshot, rectOrTarget[0], rectOrTarget[1]);
        } else if (rectOrTarget && typeof rectOrTarget === 'object' && !Array.isArray(rectOrTarget) && typeof rectOrTarget.role === 'string') {
          targetRef = ui.ref(snapshot, rectOrTarget.role, rectOrTarget.name ?? '');
        } else {
          throw new Error('zoom requires {x, y, width, height}, [x, y, width, height], a ref such as "e4", or [role, name]');
        }
        const expectedRev = revision;
        const shot = await b.take_screenshot({type: 'png', target: targetRef});
        if (revisions.browser !== expectedRev) {
          throw new Error('This page view is stale: page changed during element zoom; observe again');
        }
        const shotImgId = extractImageIDFromResult(shot);
        const elemOverlay = {...overlay, rulers: overlay.rulers !== undefined ? overlay.rulers : false};
        const transformed = await runVisualTransform(shotImgId, null, elemOverlay, 'browser_element');
        if (revisions.browser !== expectedRev) {
          throw new Error('This page view is stale: page changed during element zoom; observe again');
        }
        return wrapVisualPageFrame(snapshot, expectedRev, transformed, false);
      };
      const clickAt = async (x, y, opts = {}) => {
        checkRevision();
        if (!Number.isSafeInteger(x) || x < 0 || !Number.isSafeInteger(y) || y < 0)
          throw new Error('Click requires nonnegative integer CSS coordinates');
        if (opts !== undefined && (typeof opts !== 'object' || opts === null || Array.isArray(opts)))
          throw new Error('clickAt options must be an object');
        const optsObj = opts || {};
        const {visual, som, grid, rulers, ...extra} = optsObj;
        const extraKeys = Object.keys(extra);
        if (extraKeys.length > 0) throw new Error('Unsupported clickAt option: ' + extraKeys[0]);
        if (visual !== undefined && visual !== 'always') throw new Error('Unsupported viewport visual mode');
        const hasOverlayKey = som !== undefined || grid !== undefined || rulers !== undefined;
        let overlayParsed = null;
        if (hasOverlayKey) {
          overlayParsed = parseVisualOverlayOpts({som, grid, rulers}, false);
          if (overlayParsed.wantTransform && visual !== 'always') {
            throw new Error('clickAt overlay options (som/grid/rulers) require {visual: "always"}');
          }
        }
        const args = {
          x,
          y,
          ...(expectedObservation ? { expectedObservation } : {}),
          ...(viewScope ? { scope: viewScope } : {}),
        };
        const pending = b.mouse_click_xy(args);
        const nextRevision = revisions.browser;
        const receipt = await pending;
        const next = buildPageView(receipt, nextRevision, ui, { compact: wantCompact, scope: viewScope });
        if (receipt._meta?.viewportObservation && nextRevision === revisions.browser) {
          if (!visual) return carryPageWireMeta(Object.freeze({...receipt, ...next}), next);
          try {
            return await next.capture(overlayParsed?.wantTransform ? {som, grid, rulers} : undefined);
          } catch (error) {
            return carryPageWireMeta(Object.freeze({...receipt, text: next.text, visual_status: 'unavailable', visual_error: errorText(error)}), next);
          }
        }
        return carryPageWireMeta(Object.freeze({...receipt, text: next.text, visual_status: 'unavailable'}), next);
      };
      const assertActionableTarget = (target, method, textForCheck, inlineRowsForCheck) => {
        const meta = findPageRefMetaFromText(textForCheck, inlineRowsForCheck, target);
        if (!meta) return null;
        if (meta.isDisabled) {
          throw new Error('Ref ' + target + ' (' + meta.role + ') is disabled in the current snapshot; wait for it to become enabled or satisfy prerequisites before acting.');
        }
        if (method === 'type' && meta.isNonEditable) {
          throw new Error('Ref ' + target + ' has non-editable role "' + meta.role + '"; target a textbox, searchbox, or combobox instead.');
        }
        return meta;
      };
      const act = async (method, argumentsForView, actOpts = null) => {
        checkRevision();
        const skipObserveAllowed = method === 'click' || method === 'type' || method === 'select_option' || method === 'fill_form';
        const wantSkipObserve = Boolean(actOpts && typeof actOpts === 'object' && actOpts.observe === false);
        if (wantSkipObserve && !skipObserveAllowed) {
          throw new Error('{ observe: false } is only supported on ref-addressed click, type, select, and fill');
        }
        const effectiveSkipObserve = wantSkipObserve && uiFeatures.browser_fast !== false;
        let activeSnap = isSkippedSnapshot ? refSnapshot : snapshot;
        let activeText = isSkippedSnapshot ? ui.text(refSnapshot) : snapshotText;
        let callArgs;
        try {
          callArgs = argumentsForView(activeSnap);
        } catch (resolveErr) {
          if (!isSkippedSnapshot && isViewportIncomplete && resolveErr && typeof resolveErr === 'object' && resolveErr.__targetMiss === true) {
            // Escalate once to a full-page snapshot on the same revision before dispatching any write.
            const escalatePending = b.snapshot({ scope: 'full' });
            const escalateRev = revisions.browser;
            const fullSnap = await escalatePending;
            if (escalateRev !== revisions.browser) throw new Error('Page changed during action; observe again');
            if (fullSnap?._meta?.bot_wall?.detected) {
              lastPageURL = '';
              throw new Error('COMPUTER_BOT_WALL: page changed to a bot challenge during snapshot escalation; stop and report the blocker.');
            }
            activeSnap = fullSnap;
            activeText = ui.text(fullSnap);
            const fullURL = typeof fullSnap?._meta?.pageURL === 'string'
              ? fullSnap._meta.pageURL.trim()
              : extractPageURL(activeText);
            if (!pageURL || !fullURL || fullURL !== pageURL) {
              throw new Error('Page changed during action; observe again');
            }
            callArgs = argumentsForView(activeSnap);
          } else {
            throw resolveErr;
          }
        }
        let targetMeta = null;
        if ((method === 'click' || method === 'type' || method === 'select_option') && typeof callArgs?.target === 'string') {
          targetMeta = assertActionableTarget(callArgs.target, method, activeText, activeSnap._meta?.inlineGenericRows);
        } else if (method === 'fill_form' && Array.isArray(callArgs?.fields)) {
          for (const f of callArgs.fields) {
            if (typeof f?.target === 'string') assertActionableTarget(f.target, 'fill_form', activeText, activeSnap._meta?.inlineGenericRows);
          }
        }
        const trackPopup = Boolean(
          !effectiveSkipObserve && (
            (method === 'type' && targetMeta?.isPopupTrigger) ||
            (method === 'click' && targetMeta?.isPopupTrigger && !targetMeta.isExpanded)
          )
        );
        const prePopupCount = trackPopup ? countPopupItemsInText(activeText) : 0;
        let dispatchArgs = callArgs;
        if (effectiveSkipObserve) {
          dispatchArgs = { ...callArgs, scope: 'none' };
        } else if (viewScope && method !== 'mouse_wheel' && method !== 'fill_form') {
          dispatchArgs = { ...callArgs, scope: viewScope };
        }
        const pending = b[method](dispatchArgs);
        const nextRevision = revisions.browser;
        let result;
        try {
          result = await pending;
        } catch (error) {
          await attachViewContext(error, async () => {
            const fresh = await b.snapshot(viewScope ? { scope: viewScope } : {});
            if (fresh?._meta?.bot_wall?.detected) lastPageURL = '';
            if (fresh && typeof fresh === 'object' && wmHas(rawReplyViewportWire, fresh)) {
              return wmGet(rawReplyViewportWire, fresh).text;
            }
            return ui.text(fresh);
          });
        }
        if (nextRevision !== revisions.browser) throw new Error('Page changed during action; observe again');
        if (result?._meta?.bot_wall?.detected) {
          lastPageURL = '';
          if (effectiveSkipObserve) {
            throw new Error('COMPUTER_BOT_WALL: page navigated to an anti-bot or challenge wall; stop immediately and call reportBlocker.');
          }
        }
        // Some Playwright actions return delivery only. Read once, without replaying the input.
        const resultHasSnapshot = hasSnapshotBlock(result);
        const resultNavGen = typeof result?._meta?.navGeneration === 'number' ? result._meta.navGeneration : null;
        const navChangedDuringSkip = Boolean(
          effectiveSkipObserve && (
            result?._meta?.snapshotAutoUpgraded === true ||
            (refNavGen !== null && resultNavGen !== null && resultNavGen !== refNavGen) ||
            (pageURL && typeof result?._meta?.pageURL === 'string' && result._meta.pageURL.trim() && result._meta.pageURL.trim() !== pageURL)
          )
        );
        const resultSkipped = Boolean(effectiveSkipObserve && !resultHasSnapshot && !navChangedDuringSkip && result?._meta?.snapshotSkipped === true);
        let finalResult = result;
        let currentSnap = result;
        let next;
        if (resultSkipped) {
          next = buildPageView(result, nextRevision, ui, {
            compact: wantCompact,
            scope: viewScope,
            snapshotSkipped: true,
            refSnapshot: activeSnap,
            navGeneration: resultNavGen !== null ? resultNavGen : refNavGen,
          });
          return attachSkippedTextGuard({ ...finalResult, ...next });
        }
        if (resultHasSnapshot) {
          next = buildPageView(result, nextRevision, ui, { compact: wantCompact, scope: viewScope });
        } else {
          const snapPending = b.snapshot(viewScope ? { scope: viewScope } : {});
          const snapRev = revisions.browser;
          currentSnap = await snapPending;
          if (snapRev !== revisions.browser) throw new Error('Page changed during action; observe again');
          next = buildPageView(currentSnap, snapRev, ui, { compact: wantCompact, scope: viewScope });
        }
        // Event-aware <=200ms micro-wait for async combobox dropdowns when the
        // post-action snapshot did not already surface updated popup items or [expanded].
        if (trackPopup && !next._meta?.bot_wall?.detected && (!next.url || !pageURL || next.url === pageURL)) {
          const postPopupCount = countPopupItemsInText(next.text);
          const postMeta = findPageRefMetaFromText(next.text, currentSnap._meta?.inlineGenericRows, callArgs.target);
          const popupChanged = method === 'type'
            ? (postPopupCount !== prePopupCount || Boolean(postMeta?.isExpanded && !targetMeta?.isExpanded))
            : (postPopupCount > prePopupCount || Boolean(postMeta?.isExpanded));
          if (!popupChanged) {
            const waitPending = b.wait_for({time: 0.2});
            const waitRev = revisions.browser;
            try {
              await waitPending;
            } catch (waitErr) {
              if (!isUnavailableMethodError(waitErr)) throw waitErr;
            }
            if (waitRev !== revisions.browser) throw new Error('Page changed during action; observe again');
            const settledPending = b.snapshot(viewScope ? { scope: viewScope } : {});
            const settledRev = revisions.browser;
            const settledSnap = await settledPending;
            if (settledRev !== revisions.browser) throw new Error('Page changed during action; observe again');
            finalResult = settledSnap;
            next = buildPageView(settledSnap, settledRev, ui, { compact: wantCompact, scope: viewScope });
          }
        }
        return carryPageWireMeta(Object.freeze({...finalResult, ...next}), next);
      };
      const reportBlocker = (kind, blockerUrl) => c.report_blocker({
        kind: String(kind || '').trim(),
        url: (typeof blockerUrl === 'string' && blockerUrl.trim()) ? blockerUrl.trim() : (pageURL || lastPageURL || ''),
      });
      const full = async (fullOpts) => {
        const nextCompact = (fullOpts && typeof fullOpts === 'object' && typeof fullOpts.compact === 'boolean')
          ? fullOpts.compact
          : false;
        const forceReload = Boolean(fullOpts && typeof fullOpts === 'object' && fullOpts.reload === true);
        const needsFullFetch = forceReload || isViewportIncomplete || revision !== revisions.browser || (nextCompact && !wmHas(rawReplyCompact, snapshot) && Boolean(vpWire));
        if (!needsFullFetch) {
          return buildPageView(snapshot, revision, ui, { compact: nextCompact, scope: 'full', viewportWire: false });
        }
        return read({ compact: nextCompact, scope: 'full' });
      };
      let pageView;
      const waitFor = async (target, opts) => {
        if (isSkippedSnapshot) {
          const fresh = await read();
          return fresh.waitFor(target, opts);
        }
        return runWaitFor(pageView, read, target, opts, 'page', ui, checkRevision, false);
      };
      const expectObserve = viewScope === 'viewport' ? () => read({ scope: 'full' }) : read;
      const expect = async (target, opts) => {
        if (isSkippedSnapshot) {
          const fresh = await expectObserve();
          return fresh.expect(target, opts);
        }
        return runExpect(pageView, expectObserve, target, opts, 'page', ui, checkRevision, false);
      };
      const pageBotWallDetected = Boolean(snapshot?._meta?.bot_wall?.detected);
      const frozenPageMeta = snapshot?._meta?.bot_wall
        ? Object.freeze({
            ...snapshot._meta,
            bot_wall: Object.freeze({ ...snapshot._meta.bot_wall }),
          })
        : null;
      const pageViewRaw = {
        ...(frozenPageMeta ? { _meta: frozenPageMeta } : {}),
        ...(isSkippedSnapshot ? { snapshotSkipped: true } : { text: snapshotText }),
        url: pageURL,
        title: pageTitle,
        observe: read,
        snapshot: read,
        full,
        waitFor,
        wait_for: waitFor,
        expect,
        capture,
        zoom,
        clickAt,
        screenshot: async opts => {
          const optsObj = opts && typeof opts === 'object' && !Array.isArray(opts) ? opts : {};
          const {som, grid, rulers, ...shotOpts} = optsObj;
          const overlay = parseVisualOverlayOpts(
            som !== undefined || grid !== undefined || rulers !== undefined ? {som, grid, rulers} : undefined,
            false,
          );
          const wantTransform = overlay.wantTransform;
          const rawType = typeof shotOpts.type === 'string' ? shotOpts.type.toLowerCase() : '';
          const rawFilename = typeof shotOpts.filename === 'string' ? shotOpts.filename.trim() : '';
          const isWebpFilename = /\\.webp$/i.test(rawFilename);
          if (isWebpFilename && wantTransform) {
            throw new Error('Visual overlays (som/grid/rulers) cannot write to a .webp filename; use a .png/.jpg filename or omit filename');
          }
          if (isWebpFilename && !wantTransform) {
            return await b.take_screenshot({...shotOpts, type: 'webp'});
          }
          const reqType = wantTransform
            ? 'png'
            : (rawType === 'webp' || !rawType ? 'jpeg' : shotOpts.type);
          const shot = await b.take_screenshot({...shotOpts, type: reqType});
          if (!wantTransform) return shot;
          let previewSurface = 'browser_preview';
          if (shotOpts.target) previewSurface = 'browser_element';
          else if (shotOpts.scale === 'device' && shotOpts.fullPage === true) previewSurface = 'browser_fullpage_device';
          else if (shotOpts.scale === 'device') previewSurface = 'browser_device';
          else if (shotOpts.fullPage === true) previewSurface = 'browser_fullpage';
          const effectiveOverlay = previewSurface === 'browser_element' && overlay.rulers === undefined
            ? {...overlay, rulers: false}
            : overlay;
          return await runVisualTransform(extractImageIDFromResult(shot), null, effectiveOverlay, previewSurface);
        },
        click: (roleOrRef, nameOrOpts, maybeOpts) => {
          const opts = (maybeOpts && typeof maybeOpts === 'object')
            ? maybeOpts
            : (nameOrOpts && typeof nameOrOpts === 'object' && !Array.isArray(nameOrOpts) ? nameOrOpts : null);
          const name = opts === nameOrOpts ? undefined : nameOrOpts;
          if (opts?.observe === false && !isDirectPageRef(roleOrRef)) {
            throw new Error('{ observe: false } requires a direct ref target (e.g. "e4"), not a (role, name) locator');
          }
          return act('click', snap => {
            const args = {target: resolveTarget(snap, roleOrRef, name)};
            if (opts?.force === true) args.force = true;
            return args;
          }, opts);
        },
        hover: (roleOrRef, name) => act('hover', snap => ({target: resolveTarget(snap, roleOrRef, name)})),
        type: (roleOrRef, nameOrText, maybeText, maybeOpts) => {
          const opts = maybeOpts && typeof maybeOpts === 'object'
            ? maybeOpts
            : (maybeText && typeof maybeText === 'object' && !Array.isArray(maybeText) ? maybeText : null);
          const textArg = opts === maybeText ? undefined : maybeText;
          if (opts?.observe === false && !isDirectPageRef(roleOrRef)) {
            throw new Error('{ observe: false } requires a direct ref target (e.g. "e4"), not a (role, name) locator');
          }
          return act('type', snap => {
            if (textArg === undefined && isDirectPageRef(roleOrRef)) {
              return {target: verifyPageRef(snap, roleOrRef), text: normalizeTypeText(nameOrText)};
            }
            if (isSkippedSnapshot) {
              throw new Error('Snapshot was skipped via { observe: false }; only direct ref targets or await v.observe() are allowed');
            }
            if (textArg === undefined && isRoleNameTuple(roleOrRef)) {
              return {target: ui.ref(snap, roleOrRef[0], roleOrRef[1]), text: normalizeTypeText(nameOrText)};
            }
            return {target: ui.ref(snap, roleOrRef, nameOrText), text: normalizeTypeText(textArg)};
          }, opts);
        },
        select: (roleOrRef, nameOrValues, maybeValues, maybeOpts) => {
          const opts = maybeOpts && typeof maybeOpts === 'object'
            ? maybeOpts
            : (maybeValues && typeof maybeValues === 'object' && !Array.isArray(maybeValues) ? maybeValues : null);
          const valuesArg = opts === maybeValues ? undefined : maybeValues;
          if (opts?.observe === false && !isDirectPageRef(roleOrRef)) {
            throw new Error('{ observe: false } requires a direct ref target (e.g. "e4"), not a (role, name) locator');
          }
          return act('select_option', snap => {
            if (valuesArg === undefined && isDirectPageRef(roleOrRef)) {
              return {target: verifyPageRef(snap, roleOrRef), values: normalizeSelectValues(nameOrValues)};
            }
            if (isSkippedSnapshot) {
              throw new Error('Snapshot was skipped via { observe: false }; only direct ref targets or await v.observe() are allowed');
            }
            if (valuesArg === undefined && isRoleNameTuple(roleOrRef)) {
              return {target: ui.ref(snap, roleOrRef[0], roleOrRef[1]), values: normalizeSelectValues(nameOrValues)};
            }
            return {target: ui.ref(snap, roleOrRef, nameOrValues), values: normalizeSelectValues(valuesArg)};
          }, opts);
        },
        press: (key, pressOpts) => {
          if (pressOpts && typeof pressOpts === 'object' && pressOpts.observe === false) {
            throw new Error('{ observe: false } is not supported on press; key presses can trigger navigation or modals');
          }
          return act('press_key', () => {
            const normalized = normalizePageKey(key);
            if (!normalized) throw new Error('press requires a non-empty key name');
            return {key: normalized};
          });
        },
        scroll: (deltaY = 500, scrollOpts) => {
          if (scrollOpts && typeof scrollOpts === 'object' && scrollOpts.observe === false) {
            throw new Error('{ observe: false } is not supported on scroll');
          }
          if (deltaY && typeof deltaY === 'object' && deltaY.observe === false) {
            throw new Error('{ observe: false } is not supported on scroll');
          }
          return act('mouse_wheel', () => {
            if (deltaY && typeof deltaY === 'object') {
              const dx = deltaY.deltaX ?? 0, dy = deltaY.deltaY ?? 500;
              if (typeof dx !== 'number' || !Number.isFinite(dx) || typeof dy !== 'number' || !Number.isFinite(dy))
                throw new Error('scroll requires finite numeric deltas');
              return {deltaX: dx, deltaY: dy};
            }
            if (typeof deltaY !== 'number' || !Number.isFinite(deltaY))
              throw new Error('scroll requires a finite numeric deltaY');
            return {deltaX: 0, deltaY};
          });
        },
        drag: (fromRef, toRef) => act('drag', snap => ({
          startTarget: verifyPageRef(snap, fromRef),
          endTarget: verifyPageRef(snap, toRef),
        })),
        fill: (fields, fillOpts) => act('fill_form', snap => {
          if (!Array.isArray(fields) || !fields.length) throw new Error('Expected at least one form field');
          const wantSkip = Boolean(fillOpts && typeof fillOpts === 'object' && fillOpts.observe === false);
          const targets = new Set();
          return {fields: fields.map(({target: explicitTarget, ref: explicitRef, type, name, value}) => {
            const directRef = explicitTarget || explicitRef;
            let target;
            if (directRef && isDirectPageRef(directRef)) {
              target = verifyPageRef(snap, directRef);
            } else {
              if (wantSkip || isSkippedSnapshot) {
                throw new Error('{ observe: false } on fill requires direct ref/target on every field');
              }
              target = ui.ref(snap, type, name);
            }
            if (targets.has(target)) throw new Error('Form field appears more than once');
            targets.add(target);
            return {target, type, name: name ?? '', value};
          })};
        }, fillOpts),
        reportBlocker,
        report_blocker: reportBlocker,
      };
      pageView = isSkippedSnapshot ? attachSkippedTextGuard(pageViewRaw) : Object.freeze(pageViewRaw);
      if (Array.isArray(snapshot?._meta?.inlineGenericRows)) {
        wmSet(pageViewInlineRows, pageView, snapshot._meta.inlineGenericRows);
      }
      const appendCanvasHint = txt => canvasHint && !txt.includes(canvasHint) ? (txt ? txt + '\\n' + canvasHint : canvasHint) : txt;
      if (isViewportPruned && vpWire) {
        const baseWireText = !wantCompact && typeof vpWire.rawText === 'string' ? vpWire.rawText : vpWire.text;
        const wireText = appendCanvasHint(baseWireText);
        const wireParts = !wantCompact && Array.isArray(vpWire.rawParts) ? vpWire.rawParts : vpWire.compactParts;
        wmSet(viewCompactWire, pageView, {
          text: wireText,
          partText: wireText,
          rawPartIndex: typeof vpWire.rawPartIndex === 'number' ? vpWire.rawPartIndex : -1,
          rawPartText: vpWire.rawPartText || '',
          ...(Array.isArray(wireParts) ? { compactParts: wireParts } : {}),
        });
      } else if (wantCompact && allowViewportWire && vpWire) {
        wmSet(viewCompactWire, pageView, {
          text: appendCanvasHint(vpWire.text),
          partText: vpWire.partText,
          rawPartIndex: typeof vpWire.rawPartIndex === 'number' ? vpWire.rawPartIndex : -1,
          rawPartText: vpWire.rawPartText || '',
          ...(Array.isArray(vpWire.compactParts) ? { compactParts: vpWire.compactParts } : {}),
        });
      } else if (wantCompact && wmHas(rawReplyCompact, snapshot)) {
        const info = wmGet(rawReplyCompact, snapshot);
        const compactPageText = canvasHint && !info.text.includes(canvasHint)
          ? (info.text ? info.text + '\\n' + canvasHint : canvasHint)
          : info.text;
        wmSet(viewCompactWire, pageView, {
          text: compactPageText,
          partText: info.partText,
          rawPartIndex: typeof info.rawPartIndex === 'number' ? info.rawPartIndex : -1,
          rawPartText: info.rawPartText || '',
          ...(Array.isArray(info.compactParts) ? { compactParts: info.compactParts } : {}),
        });
      }
      wmSet(viewDriverFlags, pageView, Object.freeze({
        botWall: pageBotWallDetected,
        windowClosed: false,
        revision,
        hasSnapshot: snapshot?._meta?.hasSnapshot === false ? false : hasSnapshotBlock(snapshot),
        ariaEmpty: snapshot?._meta?.ariaEmpty === true,
        partial: isViewportIncomplete,
        partialReason: isViewportIncomplete ? 'viewport-scoped page view' : '',
        truncatedReason: isViewportIncomplete ? 'viewport-scoped page view' : '',
      }));
      return pageView;
    };
    const normalizeObserveExtra = raw => {
      const out = raw && typeof raw === 'object' ? {...raw} : {};
      if (out.maxDepth !== undefined) {
        if (out.max_depth === undefined) out.max_depth = out.maxDepth;
        delete out.maxDepth;
      }
      if (out.maxElements !== undefined) {
        if (out.max_elements === undefined) out.max_elements = out.maxElements;
        delete out.maxElements;
      }
      if (out.includeScreenshot !== undefined) {
        if (out.include_screenshot === undefined) out.include_screenshot = out.includeScreenshot;
        delete out.includeScreenshot;
      }
      if (out.includeAccessibilityTree !== undefined) {
        if (out.include_accessibility_tree === undefined) out.include_accessibility_tree = out.includeAccessibilityTree;
        delete out.includeAccessibilityTree;
      }
      if (out.timeoutMs !== undefined) {
        if (out.timeout_ms === undefined) out.timeout_ms = out.timeoutMs;
        delete out.timeoutMs;
      }
      if (out.fullOutput !== undefined) {
        if (out.full === undefined) out.full = out.fullOutput;
        delete out.fullOutput;
      }
      return out;
    };
    const hasAttachedMacSheetRows = rowMap => {
      if (!rowMap || typeof rowMap.values !== 'function') return false;
      for (const entry of rowMap.values()) {
        if (
          entry.role === 'AXSheet' ||
          entry.elemId === 'save-panel' ||
          entry.elemId === 'open-panel' ||
          entry.elemId === 'GoToWindow' ||
          entry.elemId === 'PathTextField'
        ) {
          return true;
        }
      }
      return false;
    };
    const isMacFrontWindowGuardError = err =>
      Boolean(isDarwin && err && typeof err === 'object' && err.__errorReason === 'front_window_blocked');
    let ui;
    const pageFn = (url, opts) => {
      // Resume coordinate input from a delivered frame without replacing it with a snapshot.
      // Attach clickAt to both the returned Promise and resolved handle so both
      // await ui.page({viewportObservation}).clickAt(...) and
      // (await ui.page({viewportObservation})).clickAt(...) work.
      if (url && typeof url === 'object' && 'viewportObservation' in url) {
        const meta = typeof url.viewportObservation === 'string' && url.viewportObservation ? {viewportObservation: url.viewportObservation} : {};
        const saved = buildPageView({_meta: meta, content: []}, revisions.browser, ui);
        const handle = Object.freeze({clickAt: saved.clickAt});
        const promise = Promise.resolve(handle);
        promise.clickAt = saved.clickAt;
        return promise;
      }
      let navURL = url;
      let pageOpts = opts;
      if (url && typeof url === 'object' && !Array.isArray(url) && opts === undefined) {
        navURL = undefined;
        pageOpts = url;
      }
      const wantCompact = !(pageOpts && typeof pageOpts === 'object' && pageOpts.compact === false);
      const requestedScope = normalizePageScope(pageOpts);
      return (async () => {
        const read = async () => {
          const pending = b.snapshot(requestedScope ? { scope: requestedScope } : {});
          const revision = revisions.browser;
          return buildPageView(await pending, revision, ui, { compact: wantCompact, scope: requestedScope });
        };
        let didNavigateHTTP = false;
        let navResult = null;
        let navRevision = -1;
        if (typeof navURL === 'string') {
          const target = navURL.trim();
          const forceReload = Boolean(pageOpts && typeof pageOpts === 'object' && pageOpts.reload === true);
          const isHTTP = /^https?:\\/\\//i.test(target);
          if (!forceReload && isHTTP && target && lastPageURL && lastPageURL === target) {
            const current = await read();
            if (!current._meta?.bot_wall?.detected && current.url === target) return current;
          }
          const navPending = b.navigate(requestedScope ? { url: target, scope: requestedScope } : { url: target });
          navRevision = revisions.browser;
          navResult = await navPending;
          didNavigateHTTP = isHTTP;
          lastPageURL = (isHTTP && !navResult?._meta?.bot_wall?.detected) ? target : '';
        } else if (navURL !== undefined) {
          const navPending = b.navigate(requestedScope ? { url: navURL, scope: requestedScope } : { url: navURL });
          navRevision = revisions.browser;
          navResult = await navPending;
        }
        // Reuse the snapshot serialized by browser_navigate when no concurrent
        // browser call interleaved; fall back to snapshot() only when navigate
        // returned no snapshot block or the browser revision advanced.
        const canReuseNav = Boolean(navResult && navRevision === revisions.browser && hasSnapshotBlock(navResult));
        let view = canReuseNav ? buildPageView(navResult, navRevision, ui, { compact: wantCompact, scope: requestedScope }) : await read();
        const navVpScope = navResult && typeof navResult === 'object' && wmHas(rawReplyViewportScope, navResult)
          ? wmGet(rawReplyViewportScope, navResult)
          : null;
        const hasOffViewportContent = Boolean(navVpScope && navVpScope.omitted > 0);
        const needsHydration = hasOffViewportContent
          ? false
          : (canReuseNav && navResult?._meta?.ariaEmpty === true ? true : needsSPAHydrationRetry(view.text));
        if (didNavigateHTTP && !view._meta?.bot_wall?.detected && needsHydration) {
          try {
            await b.wait_for({time: 0.2});
          } catch {}
          view = await read();
        }
        return view;
      })();
    };
    pageFn.open = Object.freeze((url, opts) => pageFn(url, opts));
    Object.freeze(pageFn);
    ui = Object.freeze({
    computer: c, browser: b,
    text(result) {
      return textOf(result);
    },
    ref(snapshot, role, name) {
      const prefix = '- ' + role + ' ' + stringify(name) + ' ';
      const refs = [];
      const candidates = [];
      const snapshotText = this.text(snapshot);
      const hasInlineGenericMeta = Array.isArray(snapshot._meta?.inlineGenericRows);
      if (hasInlineGenericMeta && typeof name === 'string' && name.length) {
        for (const row of snapshot._meta.inlineGenericRows) {
          const match = /^- generic (?:\\[[^\\]]+\\] )*?\\[ref=([a-zA-Z0-9_-]+)\\] \\[cursor=pointer\\]: (.+)$/.exec(row);
          if (!match) continue;
          const label = match[2];
          if (candidates.length < 500) candidates.push('generic ' + (label.startsWith('"') ? label : stringify(label)));
          if (role === 'generic' && (label.startsWith('"') ? label === stringify(name) : label === name)) {
            refs.push(match[1]);
          }
        }
      }
      for (const line of snapshotLinesOf(snapshot)) {
        let row = line.trimStart();
        // Playwright quotes an entire YAML key when a name contains e.g. ": " or " #".
        if (row.startsWith("- '")) {
          const quoted = /^- '((?:[^']|'')*)'(?=:|$)/.exec(row);
          if (!quoted) continue;
          row = '- ' + quoted[1].replace(/''/g, "'") + row.slice(quoted[0].length);
        }
        if (candidates.length < 500) {
          const cand = /^- ([^\\s"]+) ("(?:[^"\\\\]|\\\\.)*") (?:\\[[^\\]\\n]*\\] )*\\[ref=[a-zA-Z0-9_-]+\\]/.exec(row);
          if (cand) candidates.push(cand[1] + ' ' + cand[2]);
        }
        if (row.startsWith(prefix)) {
          const match = /^(?:\\[[^\\]\\n]*\\] )*\\[ref=([a-zA-Z0-9_-]+)\\](?=(?: \\[[^\\]\\n]*\\])*[: \\t]|$)/.exec(row.slice(prefix.length));
          if (match) { refs.push(match[1]); continue; }
        }
        if (name === '' && row.startsWith('- ' + role + ' [')) {
          const match = /^(?:\\[[^\\]\\n]*\\] )*\\[ref=([a-zA-Z0-9_-]+)\\](?=(?: \\[[^\\]\\n]*\\])*[: \\t]|$)/.exec(row.slice(role.length + 3));
          if (match) { refs.push(match[1]); continue; }
        }
        if (typeof name === 'string' && name.length) {
          const inline = /^- ([^\\s"]+) ((?:\\[[^\\]\\n]*\\] )*)\\[ref=([a-zA-Z0-9_-]+)\\]((?: \\[[^\\]\\n]*\\])*): (.+)$/.exec(row);
          if (inline) {
            const inlineRole = inline[1], attrs = inline[2] + inline[4], inlineRef = inline[3], label = inline[5];
            const isPointerGeneric = inlineRole === 'generic' && attrs.includes('[cursor=pointer]');
            if (!(isPointerGeneric && hasInlineGenericMeta) && candidates.length < 500) {
              candidates.push(inlineRole + ' ' + (label.startsWith('"') ? label : stringify(label)));
            }
            const labelMatch = label.startsWith('"') ? label === stringify(name) : label === name;
            if (labelMatch && inlineRole === role && !(isPointerGeneric && hasInlineGenericMeta)) {
              refs.push(inlineRef);
            }
          }
        }
      }
      if (refs.length !== 1) {
        const pageURL = (typeof snapshot?._meta?.pageURL === 'string' && snapshot._meta.pageURL.trim()) || extractPageURL(snapshotText) || lastPageURL;
        const urlContext = pageURL ? ' (Page URL: ' + pageURL + ')' : '';
        const ranked = rankCandidates(candidates, role, name);
        const refErr = new Error((refs.length ? 'Several controls match ' : 'No control matches ') + role + ' ' + stringify(name) + urlContext + '; copy the role and the quoted name exactly from a line such as - button "Save" [ref=e4] in v.text.' + formatCandidates(ranked));
        if (refs.length === 0 && typeof role === 'string' && role.trim() !== '' && typeof name === 'string') refErr.__targetMiss = true;
        throw refErr;
      }
      return refs[0];
    },
    clickAt(x, y, opts) {
      const saved = buildPageView({_meta: {}, content: []}, revisions.browser, this);
      return saved.clickAt(x, y, opts);
    },
    page: pageFn,
    async humanPage(homeURL, opts) {
      const ui = this;
      let rawURL = homeURL;
      let optsObj = opts && typeof opts === 'object' ? opts : {};
      if (rawURL && typeof rawURL === 'object' && !Array.isArray(rawURL) && opts === undefined) {
        optsObj = rawURL;
        rawURL = undefined;
      }
      const hasURL = typeof rawURL === 'string' && rawURL.trim().length > 0;
      const trimmedURL = hasURL ? rawURL.trim() : '';
      const requestedOrigin = hasURL ? extractOrigin(trimmedURL) : '';
      if (hasURL && !requestedOrigin) {
        throw new Error('ui.humanPage requires a valid http:// or https:// URL');
      }
      if (optsObj.observe === false || optsObj.scope === 'none') {
        throw new Error('ui.humanPage does not allow { observe: false } or { scope: "none" }; watched/signed-in sites must always observe every step');
      }
      const allowDeepLink = optsObj.allowDeepLink === true || optsObj.allow_deep_link === true;
      const initialAdvisoryNote = hasURL && isNonRootPath(trimmedURL, requestedOrigin) ? humanPageDirectPathNote : '';
      const pickWid = sc => {
        const wins = Array.isArray(sc?.windows) ? sc.windows : [];
        const pick = wins.find(w => w && w.on_screen !== false && w.is_on_screen !== false && Number(w.window_id) > 0) || wins.find(w => w && Number(w.window_id) > 0);
        const id = Number(pick?.window_id ?? sc?.window_id);
        return Number.isSafeInteger(id) && id > 0 ? id : 0;
      };
      const normLinuxObs = o => {
        const out = normalizeObserveExtra(o);
        delete out.full;
        delete out.compact;
        delete out.wait_poll;
        if (out.screenshot === true) { out.include_screenshot = true; }
        delete out.screenshot;
        return out;
      };
      const parseTypeCall = (a, bArg, cArg) => {
        if (Array.isArray(a) && a.length === 2 && typeof a[0] === 'string' && cArg === undefined) {
          if (bArg === undefined) throw new Error('type requires text');
          return { r: a[0], n: a[1], t: String(bArg) };
        }
        if (cArg === undefined && a && typeof a === 'object' && !Array.isArray(a) && typeof a.role === 'string') {
          const val = bArg !== undefined ? bArg : a.text;
          if (val === undefined) throw new Error('type requires text');
          return { r: a.role, n: a.name, t: String(val) };
        }
        if (cArg === undefined && (isNumericIndex(a) || isExplicitWindowToken(a))) {
          if (bArg === undefined) throw new Error('type requires text');
          return { r: a, n: undefined, t: String(bArg) };
        }
        if (cArg === undefined) throw new Error('humanPage.type requires target and text, e.g. v.type("AXTextField", "Search", "query")');
        return { r: a, n: bArg, t: String(cArg) };
      };
      const redactIfSensitive = (err, entry, callerRole, callerName) => {
        const sensitive = entry
          ? isSensitiveField(entry.role, unquoteRowField(entry.quotedName || ''), entry.desc, entry.elemId, entry.rawLine, callerRole, callerName)
          : isSensitiveField(callerRole, callerName);
        if (!sensitive) throw err;
        const rawMsg = errorText(err);
        const codeMatch = /\\b((?:COMPUTER|BROWSER|UI)_[A-Z0-9_]+)\\b/.exec(rawMsg);
        const prefix = codeMatch ? codeMatch[1] + ': ' : '';
        throw new Error(prefix + 'Failed to set sensitive field value (value redacted)');
      };
      const wrap = (sess, baseView, linRows = null, wrapOpts = null) => {
        const resolvedWrapOpts = typeof wrapOpts === 'string'
          ? { advisoryNote: wrapOpts, compact: true, isFiltered: false }
          : (wrapOpts && typeof wrapOpts === 'object' ? wrapOpts : {});
        const hpCompact = resolvedWrapOpts.compact !== false;
        const advisoryNote = typeof resolvedWrapOpts.advisoryNote === 'string' ? resolvedWrapOpts.advisoryNote : '';
        const isFiltered = Boolean(resolvedWrapOpts.isFiltered);
        const rewrap = (nextBase, nextLinRows = null) => wrap(sess, nextBase, nextLinRows, { compact: hpCompact });
        const everyday = isDarwin && sess.channel === 'everyday_chrome';
        const baseInfo = baseView && typeof baseView === 'object' ? wmGet(viewParsedInfo, baseView) : null;
        const obs = async o => {
          const oObj = o && typeof o === 'object' ? o : {};
          const nextCompact = typeof oObj.compact === 'boolean' ? oObj.compact : hpCompact;
          const filtered = oObj.query !== undefined || oObj.max_depth !== undefined || oObj.max_elements !== undefined || oObj.include_accessibility_tree === false;
          if (sess.linuxActive) {
            const raw = await c.get_window_state(normLinuxObs(oObj));
            const txt = textOf(raw);
            const wrappedRaw = {...raw, text: txt};
            if (wmHas(rawReplyCompact, raw)) wmSet(rawReplyCompact, wrappedRaw, wmGet(rawReplyCompact, raw));
            return wrap(sess, wrappedRaw, parseLinuxNativeRows(txt), { compact: nextCompact, isFiltered: filtered });
          }
          return wrap(sess, await ui.window(sess.pid, sess.window_id).observe({...oObj, compact: nextCompact}), null, { compact: nextCompact, isFiltered: filtered });
        };
        const wrapLinuxOrObs = async res => {
          const parts = Array.isArray(res?.content) ? res.content : [];
          const hasTree = parts.some(p => p && p.type === 'text' && typeof p.text === 'string' && p.text.startsWith('Window "'));
          if (hasTree) {
            const txt = textOf(res);
            const wrappedRes = {...res, text: txt};
            if (wmHas(rawReplyCompact, res)) wmSet(rawReplyCompact, wrappedRes, wmGet(rawReplyCompact, res));
            return rewrap(wrappedRes, parseLinuxNativeRows(txt));
          }
          return obs();
        };
        const wrapHydratedOrObs = async nextWin => {
          const info = nextWin && typeof nextWin === 'object' ? wmGet(viewParsedInfo, nextWin) : null;
          if (info && (info.hasRows || (info.rows && info.rows.size > 0))) {
            return rewrap(nextWin);
          }
          return obs();
        };
        const rowsOf = () => sess.linuxActive ? (linRows || new Map()) : (baseInfo?.rows || new Map());
        const findEntryForRedaction = (r, n) => {
          const rows = rowsOf();
          if (!rows.size) return null;
          try {
            const snapId = sess.linuxActive ? 'linux' : ((/\\bsnapshot_id=(s[0-9a-f]+)\\b/.exec(String(baseView?.text || '')) || [])[1] || windowRowCaches.get(sess.pid + ':' + sess.window_id)?.snapshotId || '');
            if (!snapId) return null;
            const tok = resolveWindowTarget(snapId, rows, r, n, baseInfo?.unchangedFrom);
            return rows.get(tok.slice(tok.indexOf(':') + 1)) || null;
          } catch {
            return null;
          }
        };
        const setText = async (method, a, bArg, cArg) => {
          const p = parseTypeCall(a, bArg, cArg);
          const entry = findEntryForRedaction(p.r, p.n);
          try {
            if (sess.linuxActive) {
              const tok = resolveWindowTarget('linux', rowsOf(), p.r, p.n, undefined);
              const res = await c.set_value({element: Number(tok.slice(tok.indexOf(':') + 1)), value: p.t});
              return wrapLinuxOrObs(res);
            }
            // On macOS everyday Chrome, c.set_value (baseView.setValue) is directly
            // permitted in the background, avoiding run_script double-pacing and extra rereads.
            const targetMethod = everyday ? 'setValue' : method;
            const nextWin = p.n === undefined ? await baseView[targetMethod](p.r, p.t) : await baseView[targetMethod](p.r, p.n, p.t);
            return rewrap(nextWin);
          } catch (err) {
            redactIfSensitive(err, entry, typeof p.r === 'string' ? p.r : '', p.n);
          }
        };
        const click = async (target, name, o) => {
          if (sess.linuxActive) {
            if (Array.isArray(target) && target.length === 2 && typeof target[0] === 'number' && typeof target[1] === 'number') {
              return wrapLinuxOrObs(await c.click({x: Math.round(target[0]), y: Math.round(target[1])}));
            }
            if (target && typeof target === 'object' && !Array.isArray(target) && typeof target.x === 'number' && typeof target.y === 'number') {
              return wrapLinuxOrObs(await c.click({x: Math.round(target.x), y: Math.round(target.y)}));
            }
            const tok = (Array.isArray(target) && target.length === 2 && name === undefined)
              ? resolveWindowTarget('linux', rowsOf(), target[0], target[1], undefined)
              : (name === undefined && target && typeof target === 'object' && typeof target.role === 'string')
                ? resolveWindowTarget('linux', rowsOf(), target.role, target.name, undefined)
                : resolveWindowTarget('linux', rowsOf(), target, name, undefined);
            return wrapLinuxOrObs(await c.click_element({element: Number(tok.slice(tok.indexOf(':') + 1))}));
          }
          if (name === undefined && target && typeof target === 'object' && !Array.isArray(target) && typeof target.role === 'string') {
            return rewrap(o !== undefined ? await baseView.click(target.role, target.name, o) : await baseView.click(target.role, target.name));
          }
          return rewrap(o !== undefined ? await baseView.click(target, name, o) : (name !== undefined ? await baseView.click(target, name) : await baseView.click(target)));
        };
        const scroll = async (d = 'down', amt = 5) => {
          const { direction, amount, element_token } = parseScrollArgs(d, amt);
          if (sess.linuxActive) return wrapLinuxOrObs(await c.scroll({direction, steps: amount}));
          let nextWin;
          if (platform === 'windows' && !element_token) {
            nextWin = await baseView.press(direction === 'up' ? 'PageUp' : 'PageDown');
          } else {
            const sArgs = {direction, amount};
            if (element_token) sArgs.element_token = element_token;
            nextWin = await baseView.scroll(sArgs);
          }
          return wrapHydratedOrObs(nextWin);
        };
        const press = async (...args) => {
          if (everyday) throw new Error("COMPUTER_KEYS_REFUSED: the user's everyday Chrome takes no synthetic keys; use v.type(...) or v.click(...) instead.");
          if (sess.linuxActive) {
            const first = args[0];
            const res = (typeof first === 'string' && first.includes('+'))
              ? await c.hotkey({keys: normalizeDesktopChord(splitKeyCombo(first))})
              : await c.press_key({key: normalizeDesktopKey(first, false)});
            return wrapLinuxOrObs(res);
          }
          return rewrap(await baseView.press(...args));
        };
        const hotkey = async (...args) => {
          if (everyday) throw new Error("COMPUTER_KEYS_REFUSED: the user's everyday Chrome takes no synthetic keys; use v.type(...) or v.click(...) instead.");
          if (sess.linuxActive) {
            const rawKeys = args.length === 1 && typeof args[0] === 'string' && args[0].includes('+') ? splitKeyCombo(args[0]) : (Array.isArray(args[0]) ? args[0] : args);
            return wrapLinuxOrObs(await c.hotkey({keys: normalizeDesktopChord(rawKeys)}));
          }
          return rewrap(await baseView.hotkey(...args));
        };
        const reportBlocker = (kind, blockerUrl) => c.report_blocker({kind: String(kind || '').trim(), url: (typeof blockerUrl === 'string' && blockerUrl.trim()) ? blockerUrl.trim() : sess.url});
        const fillAndSubmit = async (fieldTarget, value, submitTarget) => {
          const valStr = String(value ?? '');
          const isArr = Array.isArray(fieldTarget) && fieldTarget.length === 2;
          const fRole = isArr ? fieldTarget[0] : (fieldTarget && typeof fieldTarget === 'object' ? fieldTarget.role : '');
          const fName = isArr ? fieldTarget[1] : (fieldTarget && typeof fieldTarget === 'object' ? fieldTarget.name : '');
          const afterType = isArr ? await setText('type', fRole, fName, valStr) : await setText('type', fieldTarget, valStr);
          if (valStr.trim() && !isSensitiveField(fRole, fName)) {
            const postRows = wmGet(viewParsedInfo, afterType)?.rows;
            if (postRows && postRows.size > 0) {
              let row = isNumericIndex(fieldTarget) ? (postRows.get(normalizeWindowIndex(fieldTarget)) || null) : null;
              if (!row && fRole && fName) {
                for (const r of postRows.values()) {
                  if ((r.role === fRole || rolesMatchAlias(fRole, r.role)) && (unquoteRowField(r.quotedName || '') === fName || r.desc === fName || r.elemId === fName)) {
                    row = r;
                    break;
                  }
                }
              }
              if (row && !isSensitiveField(row.role, unquoteRowField(row.quotedName || ''), row.desc, row.elemId, row.rawLine)) {
                const observedVal = unquoteRowField(row.quotedValue || '');
                if (observedVal.trim() === '') {
                  throw new Error('Pre-submit check failed: target input remained empty after typing; aborted submit click.');
                }
              }
            }
          }
          return Array.isArray(submitTarget) && submitTarget.length === 2 ? afterType.click(submitTarget[0], submitTarget[1]) : afterType.click(submitTarget);
        };
        const hvRevision = sess.linuxActive ? revisions.computer : (baseInfo?.revision ?? revisions.computer);
        let hv;
        const checkHvRev = () => {
          if (hvRevision !== revisions.computer) throw new Error('Window observation expired; observe again');
        };
        const waitFor = (target, opts) => runWaitFor(hv, obs, target, opts, 'desktop', ui, checkHvRev, !sess.linuxActive);
        const expect = (target, opts) => runExpect(hv, obs, target, opts, 'desktop', ui, checkHvRev, !sess.linuxActive);
        const baseDegraded = typeof baseView?.structuredContent?.degraded_reason === 'string' ? baseView.structuredContent.degraded_reason.trim() : '';
        const hvMeta = baseView?._meta || baseDegraded
          ? { ...(baseView?._meta && typeof baseView._meta === 'object' ? baseView._meta : {}), ...(baseDegraded && !baseView?._meta?.degraded_reason ? { degraded_reason: baseDegraded } : {}) }
          : null;
        const rawBaseText = typeof baseView?.text === 'string' ? baseView.text : textOf(baseView || {content: []});
        const hvText = advisoryNote ? (rawBaseText ? rawBaseText + '\\n' + advisoryNote : advisoryNote) : rawBaseText;
        const baseFlags = baseView && typeof baseView === 'object' ? wmGet(viewDriverFlags, baseView) : null;
        const liveURL = extractLiveDesktopURL(baseView, rawBaseText, rowsOf()) || baseFlags?.liveURL || '';
        const hvURL = liveURL || sess.url;
        const frozenHvMeta = hvMeta
          ? Object.freeze({
              ...hvMeta,
              ...(hvMeta.bot_wall && typeof hvMeta.bot_wall === 'object' ? { bot_wall: Object.freeze({ ...hvMeta.bot_wall }) } : {}),
            })
          : null;
        hv = Object.freeze({
          ...(frozenHvMeta ? { _meta: frozenHvMeta } : {}),
          ...(Array.isArray(baseView?.content) ? { content: baseView.content } : {}),
          ...(advisoryNote ? { note: advisoryNote } : {}),
          text: hvText,
          pid: sess.pid, window_id: sess.window_id, windowId: sess.window_id,
          channel: sess.channel, isolated: sess.isolated, url: hvURL,
          observe: obs,
          full: fullOpts => obs({ ...(fullOpts && typeof fullOpts === 'object' ? fullOpts : {}), full: true, compact: (fullOpts && typeof fullOpts === 'object' && typeof fullOpts.compact === 'boolean') ? fullOpts.compact : false }),
          waitFor,
          wait_for: waitFor,
          expect,
          screenshot: async o => {
            if (!sess.linuxActive) return ui.window(sess.pid, sess.window_id).screenshot(o);
            const overlay = parseVisualOverlayOpts(o, false);
            const shot = await c.screenshot({});
            if (!overlay.wantTransform) return shot;
            return await runVisualTransform(extractImageIDFromResult(shot), null, overlay, 'desktop_linux');
          },
          capture: async o => {
            if (!sess.linuxActive) return ui.window(sess.pid, sess.window_id).screenshot(o);
            const overlay = parseVisualOverlayOpts(o, false);
            const shot = await c.screenshot({});
            if (!overlay.wantTransform) return shot;
            return await runVisualTransform(extractImageIDFromResult(shot), null, overlay, 'desktop_linux');
          },
          zoom: async (rectOrTarget, o) => {
            if (!sess.linuxActive) {
              if (typeof baseView?.zoom === 'function') return baseView.zoom(rectOrTarget, o);
              return ui.window(sess.pid, sess.window_id).zoom(rectOrTarget, o);
            }
            const overlay = parseVisualOverlayOpts(o, true);
            const rect = parseVisualRectArg(rectOrTarget);
            if (!rect) throw new Error('Linux humanPage.zoom requires {x, y, width, height} or [x, y, width, height]');
            const existingImg = extractImageIDFromResult(baseView);
            const shotRes = existingImg ? baseView : await c.screenshot({});
            const imgId = existingImg || extractImageIDFromResult(shotRes);
            const winBounds = await resolveLinuxWindowBounds(sess.pid, sess.window_id, shotRes);
            const { crop, origin } = translateLinuxWindowRect(rect, winBounds, sess.window_id > 0, sess.window_id);
            return await runVisualTransform(imgId, crop, overlay, 'desktop_linux', origin ? { window_origin: origin } : null);
          },
          click,
          type: (a, bArg, cArg) => setText('type', a, bArg, cArg),
          setValue: (a, bArg, cArg) => setText('setValue', a, bArg, cArg),
          scroll, press, hotkey, reportBlocker, report_blocker: reportBlocker, fillAndSubmit, fill_and_submit: fillAndSubmit,
        });
        const appendAdvisory = txt => advisoryNote ? (txt ? txt + '\\n' + advisoryNote : advisoryNote) : txt;
        if (baseView && typeof baseView === 'object' && wmHas(viewWireText, baseView)) {
          const baseWire = wmGet(viewWireText, baseView);
          if (typeof baseWire === 'string') {
            wmSet(viewWireText, hv, appendAdvisory(baseWire));
          } else {
            wmSet(viewWireText, hv, { ...baseWire, text: appendAdvisory(baseWire.text) });
          }
        } else if (baseView && typeof baseView === 'object' && wmHas(viewCompactWire, baseView)) {
          const baseCw = wmGet(viewCompactWire, baseView);
          wmSet(viewCompactWire, hv, { ...baseCw, text: appendAdvisory(baseCw.text) });

        } else if (sess.linuxActive && hpCompact && baseView && typeof baseView === 'object' && wmHas(rawReplyCompact, baseView)) {
          const info = wmGet(rawReplyCompact, baseView);
          wmSet(viewCompactWire, hv, {
            text: appendAdvisory(info.partText),
            partText: info.partText,
            rawPartIndex: typeof info.rawPartIndex === 'number' ? info.rawPartIndex : -1,
            rawPartText: info.rawPartText || '',
          });
        }
        if (sess.linuxActive && linRows) {
          const parts = Array.isArray(baseView?.content) ? baseView.content : [];
          const linuxState = parts.find(p => p && p.type === 'text' && typeof p.text === 'string' && p.text.startsWith('Window "'));
          const hasTreeText = Boolean(linuxState);
          const emptyTree = Boolean(linuxState && isEmptyDesktopTree(linuxState.text, linRows));
          wmSet(viewParsedInfo, hv, { rows: linRows, reindexed: false, linuxNative: true, fullText: rawBaseText, revision: hvRevision, hasTreeText, emptyTree });
        } else if (baseInfo) {
          wmSet(viewParsedInfo, hv, baseInfo);
        } else {
          wmSet(viewParsedInfo, hv, { rows: new Map(), reindexed: false, linuxNative: Boolean(sess.linuxActive), fullText: rawBaseText, revision: hvRevision, hasTreeText: Boolean(rawBaseText), emptyTree: !rawBaseText.trim() });
        }
        let cachedHvTruncatedReason;
        wmSet(viewDriverFlags, hv, Object.freeze({
          botWall: Boolean(baseFlags ? baseFlags.botWall : baseView?._meta?.bot_wall?.detected),
          windowClosed: Boolean(baseFlags ? baseFlags.windowClosed : baseView?._meta?.window_closed === true),
          otherSpace: Boolean(baseFlags ? baseFlags.otherSpace : baseView?._meta?.window_other_space === true),
          offscreen: Boolean(baseFlags ? baseFlags.offscreen : baseView?._meta?.window_offscreen === true),
          degradedReason: baseFlags ? baseFlags.degradedReason : ((typeof hvMeta?.degraded_reason === 'string' && hvMeta.degraded_reason.trim()) || ''),
          windowTreeEmpty: Boolean(baseFlags ? baseFlags.windowTreeEmpty : baseView?._meta?.window_tree_empty === true),
          partial: Boolean(isFiltered || baseFlags?.partial),
          partialReason: isFiltered ? 'filtered window view' : (baseFlags?.partialReason || ''),
          get truncatedReason() {
            if (cachedHvTruncatedReason === undefined) cachedHvTruncatedReason = baseFlags?.truncatedReason || detectTruncatedOrOmittedTree(baseView, rawBaseText);
            return cachedHvTruncatedReason;
          },
          revision: hvRevision,
          liveURL,
          liveTitle: baseFlags?.liveTitle || (typeof baseView?.structuredContent?.title === 'string' ? baseView.structuredContent.title.trim() : ''),
        }));
        return hv;
      };
      const obsOpts = {};
      if (typeof optsObj.query === 'string' && optsObj.query.trim()) obsOpts.query = optsObj.query.trim();
      if (optsObj.screenshot === true) obsOpts.screenshot = true;
      const wantHpCompact = optsObj.compact !== false;
      if (typeof optsObj.compact === 'boolean') obsOpts.compact = optsObj.compact;
      const openSessionFiltered = obsOpts.query !== undefined || obsOpts.max_depth !== undefined || obsOpts.max_elements !== undefined;
      const openSessionView = async sess => {
        if (sess.linuxActive) {
          const raw = await c.get_window_state(normLinuxObs(obsOpts));
          const txt = textOf(raw);
          const wrappedRaw = {...raw, text: txt};
          if (wmHas(rawReplyCompact, raw)) wmSet(rawReplyCompact, wrappedRaw, wmGet(rawReplyCompact, raw));
          return wrap(sess, wrappedRaw, parseLinuxNativeRows(txt), { compact: wantHpCompact, advisoryNote: initialAdvisoryNote, isFiltered: openSessionFiltered });
        }
        return wrap(sess, await ui.window(sess.pid, sess.window_id).observe(obsOpts), null, { compact: wantHpCompact, advisoryNote: initialAdvisoryNote, isFiltered: openSessionFiltered });
      };
      const sameURLAllowed = trimmedURL === humanPageSession?.url && (!humanPageSession?.deepLinkAllowed || allowDeepLink);
      const isRootOrSameURL = !hasURL || sameURLAllowed || (requestedOrigin && !isNonRootPath(trimmedURL, requestedOrigin));
      if (humanPageSession && optsObj.reopen !== true && (!hasURL || (requestedOrigin === humanPageSession.origin && isRootOrSameURL))) {
        try {
          const reusedView = await openSessionView(humanPageSession);
          if (reusedView?._meta?.window_closed === true) {
            humanPageSession = null;
            if (!hasURL) throw new Error('The humanPage browser window was closed; open it again with await ui.humanPage("https://...")');
          } else {
            return reusedView;
          }
        } catch (err) {
          if (/\\bCOMPUTER_WINDOW_NOT_FOUND\\b/.test(errorText(err))) {
            humanPageSession = null;
            if (!hasURL) throw err;
          } else {
            throw err;
          }
        }
      }
      if (!hasURL) throw new Error('No active humanPage session; open one first with await ui.humanPage("https://...")');
      const launchArgs = { agent_browser: true, urls: [trimmedURL] };
      if (allowDeepLink) launchArgs.allow_deep_link = true;
      if (typeof optsObj.bundle_id === 'string' && optsObj.bundle_id.trim()) launchArgs.bundle_id = optsObj.bundle_id.trim();
      if (typeof optsObj.name === 'string' && optsObj.name.trim()) launchArgs.name = optsObj.name.trim();
      const sc = (await c.launch_app(launchArgs))?.structuredContent || {};
      const pid = Number(sc.pid) || 0;
      let window_id = pickWid(sc);
      if (pid > 0 && !(window_id > 0) && platform !== 'linux') window_id = pickWid((await c.list_windows({pid}))?.structuredContent);
      if (platform !== 'linux' && (!(pid > 0) || !(window_id > 0))) throw new Error('ui.humanPage could not locate the opened browser window from launch_app');
      humanPageSession = { origin: requestedOrigin, url: trimmedURL, deepLinkAllowed: allowDeepLink, pid, window_id, channel: typeof sc.channel === 'string' ? sc.channel : '', isolated: sc.isolated_profile === true, linuxActive: platform === 'linux' && (!(pid > 0) || !(window_id > 0)) };
      return openSessionView(humanPageSession);
    },
    human_page(homeURL, opts) {
      return this.humanPage(homeURL, opts);
    },
    window(pid, window_id) {
      if (!Number.isSafeInteger(pid) || pid <= 0 || !Number.isSafeInteger(window_id) || window_id <= 0)
        throw new Error('A window requires positive numeric process and window identifiers');
      const cacheKey = pid + ':' + window_id;
      const prefix = 'window_id=' + window_id + ' pid=' + pid + ' ';
      const invalidateDeliveredCache = () => {
        const entry = windowRowCaches.get(cacheKey);
        if (entry) entry.deliveredToModel = false;
      };
      const parseLinuxNativeView = (linuxText) => ({
        snapshotId: 'linux',
        rows: parseLinuxNativeRows(linuxText),
        baselineMismatch: false,
        reindexed: false,
        unchangedFrom: new Set(),
        expandedText: '',
        priorDelivered: false,
        linuxNative: true,
      });
      const hydrateView = async (result, revision, fallbackOpts, isFullTreeRead = true, isActionResult = false, fallbackOnReindexed = false, wantCompact = true) => {
        const parts = Array.isArray(result.content) ? result.content : [];
        let stateIndex = parts.findIndex(part => part && part.type === 'text' && typeof part.text === 'string' && part.text.startsWith(prefix));
        const state = stateIndex >= 0 ? parts[stateIndex] : undefined;
        if (!state) {
          if (platform === 'linux') {
            const linuxIndex = parts.findIndex(part => part && part.type === 'text' && typeof part.text === 'string' && part.text.startsWith('Window "'));
            if (linuxIndex >= 0) {
              return view(result, revision, parseLinuxNativeView(parts[linuxIndex].text), wantCompact, !isFullTreeRead);
            }
          }
          if (!isFullTreeRead) windowRowCaches.delete(cacheKey);
          if (isActionResult || result?._meta?.window_closed === true) {
            syncAppHandleCacheFromWindowResult(pid, window_id, result, '');
          }
          return view(result, revision, { snapshotId: '', rows: new Map(), baselineMismatch: false, reindexed: false, unchangedFrom: new Set(), expandedText: '', priorDelivered: false }, wantCompact, !isFullTreeRead);
        }
        const parsed = parseWindowView(cacheKey, result, state.text, isFullTreeRead);
        if (parsed.baselineMismatch || (fallbackOnReindexed && parsed.reindexed)) {
          const priorImages = parts.filter(part => part && part.type === 'image');
          const priorNotes = parts
            .slice(stateIndex + 1)
            .filter(part => part && part.type === 'text' && typeof part.text === 'string' && part.text.trim() !== '');
          const fullPending = c.get_window_state({...(fallbackOpts || {}), pid, window_id});
          const fullRevision = revisions.computer;
          const fullResult = await fullPending;
          const fullContent = Array.isArray(fullResult.content) ? [...fullResult.content] : [];
          if (priorImages.length > 0 && !fullContent.some(part => part && part.type === 'image')) {
            fullContent.push(...priorImages);
          }
          for (const note of priorNotes) {
            if (!fullContent.some(part => part && part.type === 'text' && part.text === note.text)) {
              fullContent.push(note);
            }
          }
          const mergedResult = {...fullResult, content: fullContent};
          if (wmHas(rawReplyCompact, fullResult)) {
            wmSet(rawReplyCompact, mergedResult, wmGet(rawReplyCompact, fullResult));
          }
          if (result.visual_status !== undefined && mergedResult.visual_status === undefined) {
            mergedResult.visual_status = result.visual_status;
          }
          if (result._window_frame !== undefined && mergedResult._window_frame === undefined) {
            mergedResult._window_frame = result._window_frame;
          }
          if (result._meta && typeof result._meta === 'object') {
            mergedResult._meta = {...result._meta, ...(mergedResult._meta && typeof mergedResult._meta === 'object' ? mergedResult._meta : {})};
          }
          const fullState = mergedResult.content.find(part => part.type === 'text' && part.text.startsWith(prefix));
          const fullParsed = fullState ? parseWindowView(cacheKey, mergedResult, fullState.text, true) : { snapshotId: '', rows: new Map(), baselineMismatch: false, reindexed: false, unchangedFrom: new Set(), expandedText: '', priorDelivered: false };
          if (isActionResult || mergedResult?._meta?.window_closed === true) {
            syncAppHandleCacheFromWindowResult(pid, window_id, mergedResult, fullParsed.snapshotId);
          }
          return view(mergedResult, fullRevision, fullParsed, wantCompact, false);
        }
        if (isActionResult || result?._meta?.window_closed === true) {
          syncAppHandleCacheFromWindowResult(pid, window_id, result, parsed.snapshotId);
        }
        return view(result, revision, parsed, wantCompact, !isFullTreeRead);
      };
      const dispatchWindowCall = async (method, buildArgs, wantCompact = true) => {
        const args = buildArgs();
        invalidateDeliveredCache();
        const pending = c[method](args);
        const nextRevision = revisions.computer;
        let res;
        try {
          res = await pending;
        } catch (error) {
          await attachViewContext(error, async () => {
            const fresh = await c.get_window_state({pid, window_id});
            return textOf(fresh);
          });
        }
        return hydrateView(res, nextRevision, null, true, true, false, wantCompact);
      };
      const assertBoundWindowTarget = obj => {
        if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return;
        if (obj.pid !== undefined && obj.pid !== pid) {
          throw new Error('Target pid ' + obj.pid + ' does not match window pid ' + pid);
        }
        const targetWid = obj.window_id !== undefined ? obj.window_id : obj.windowId;
        if (targetWid !== undefined && targetWid !== window_id) {
          throw new Error('Target window_id ' + targetWid + ' does not match window ' + window_id);
        }
      };
      const normalizeMenuPath = (pathOrObj, rest) => {
        let path;
        if (Array.isArray(pathOrObj)) {
          path = pathOrObj;
        } else if (pathOrObj && typeof pathOrObj === 'object' && Array.isArray(pathOrObj.path)) {
          assertBoundWindowTarget(pathOrObj);
          path = pathOrObj.path;
        } else if (typeof pathOrObj === 'string' && rest.every(x => typeof x === 'string')) {
          path = [pathOrObj, ...rest];
        }
        if (!Array.isArray(path) || path.length === 0 || !path.every(item => typeof item === 'string' && item.trim().length > 0)) {
          throw new Error("invokeMenu requires a non-empty array of menu path strings, e.g. v.invokeMenu(['File', 'Save'])");
        }
        return path.map(item => item.trim());
      };
      const invokeMenu = (pathOrObj, ...rest) => {
        if (platform !== 'darwin') {
          return Promise.reject(new Error('invokeMenu is only supported on macOS; use v.hotkey(...) or v.click(...) instead'));
        }
        return dispatchWindowCall('invoke_menu', () => ({
          pid,
          window_id,
          path: normalizeMenuPath(pathOrObj, rest),
        }));
      };
      const observe = async opts => {
        const extra = normalizeObserveExtra(opts);
        const forceFull = extra.full === true;
        const wantCompact = extra.compact !== false;
        delete extra.full;
        delete extra.compact;
        if (platform === 'linux' || extra.wait_poll !== true) {
          delete extra.wait_poll;
        }
        if (extra.screenshot === true) {
          extra.include_screenshot = true;
          if (extra.include_accessibility_tree === undefined) extra.include_accessibility_tree = true;
        } else if (extra.screenshot === false) {
          extra.include_screenshot = false;
        }
        delete extra.screenshot;
        const isFiltered =
          extra.query !== undefined ||
          extra.max_depth !== undefined ||
          extra.max_elements !== undefined ||
          extra.include_accessibility_tree === false;
        const cached = windowRowCaches.get(cacheKey);
        const canAutoDiff = !forceFull &&
          extra.since === undefined &&
          !isFiltered &&
          Boolean(cached && cached.deliveredToModel === true && cached.hasRows);
        if (canAutoDiff) extra.since = 'latest';
        const fallbackOpts = extra.include_screenshot === true ? {include_screenshot: true} : null;
        const pending = c.get_window_state({...extra, pid, window_id});
        const revision = revisions.computer;
        return hydrateView(await pending, revision, fallbackOpts, !isFiltered, false, canAutoDiff, wantCompact);
      };
      const desktopSurface = platform === 'linux' ? 'desktop_linux' : 'desktop';
      const screenshot = async opts => {
        const overlay = parseVisualOverlayOpts(opts, false);
        const shot = await c.get_window_state({pid, window_id, include_screenshot: true, include_accessibility_tree: false});
        if (!overlay.wantTransform) return shot;
        return await runVisualTransform(extractImageIDFromResult(shot), null, overlay, desktopSurface);
      };
      const buildHandleZoomView = (baseImgId, baseRev, transformed, cachedLinuxBounds) => {
        const chainedZoom = async (rectArg, opts) => {
          const overlay = parseVisualOverlayOpts(opts, true);
          const rect = parseVisualRectArg(rectArg);
          if (!rect) throw new Error('ui.window().zoom requires {x, y, width, height} or [x, y, width, height]; call observe() first to zoom a named control');
          const reuseCachedFrame = Boolean(baseImgId && baseRev === revisions.computer);
          let useImgId = reuseCachedFrame ? baseImgId : '';
          let useRev = baseRev;
          let winBounds = reuseCachedFrame ? cachedLinuxBounds : null;
          if (!useImgId) {
            const shot = await c.get_window_state({pid, window_id, include_screenshot: true, include_accessibility_tree: false});
            useImgId = extractImageIDFromResult(shot);
            if (platform === 'linux') {
              winBounds = await resolveLinuxWindowBounds(pid, window_id, shot);
            }
            useRev = revisions.computer;
          } else if (platform === 'linux' && !winBounds) {
            const revBefore = revisions.computer;
            winBounds = await resolveLinuxWindowBounds(pid, window_id, null);
            if (useRev === revBefore && revisions.computer === revBefore + 1) {
              useRev = revisions.computer;
            }
          }
          let crop = rect;
          let origin = null;
          if (platform === 'linux') {
            const translated = translateLinuxWindowRect(rect, winBounds, true, window_id);
            crop = translated.crop;
            origin = translated.origin;
          }
          const nextTransformed = await runVisualTransform(useImgId, crop, overlay, desktopSurface, origin ? { window_origin: origin } : null);
          return buildHandleZoomView(useImgId, useRev, nextTransformed, winBounds);
        };
        return Object.freeze({
          ...transformed,
          pid,
          window_id,
          windowId: window_id,
          text: textOf(transformed),
          observe,
          screenshot,
          capture: screenshot,
          zoom: chainedZoom,
        });
      };
      const handleZoom = async (rectArg, opts) => {
        const overlay = parseVisualOverlayOpts(opts, true);
        const rect = parseVisualRectArg(rectArg);
        if (!rect) throw new Error('ui.window().zoom requires {x, y, width, height} or [x, y, width, height]; call observe() first to zoom a named control');
        const shot = await c.get_window_state({pid, window_id, include_screenshot: true, include_accessibility_tree: false});
        const imgId = extractImageIDFromResult(shot);
        let crop = rect;
        let origin = null;
        let winBounds = null;
        if (platform === 'linux') {
          winBounds = await resolveLinuxWindowBounds(pid, window_id, shot);
          const translated = translateLinuxWindowRect(rect, winBounds, true, window_id);
          crop = translated.crop;
          origin = translated.origin;
        }
        const baseRev = revisions.computer;
        const transformed = await runVisualTransform(imgId, crop, overlay, desktopSurface, origin ? { window_origin: origin } : null);
        return buildHandleZoomView(imgId, baseRev, transformed, winBounds);
      };
      let linuxBringToFrontProbeCalls = 0;
      const bringToFront = async () => {
        linuxBringToFrontProbeCalls = 0;
        if (isDarwin) {
          linuxBringToFrontProbeCalls = 1;
          return c.bring_to_front({pid, window_id});
        }
        if (platform === 'windows') {
          return Object.freeze({
            ok: true,
            background_only: true,
            pid,
            window_id,
            windowId: window_id,
            content: [{type: 'text', text: 'Windows desktop inputs run in the background without bringing windows to the front; proceed with v.observe(), v.click(), v.type(), or v.hotkey() directly.'}],
          });
        }
        if (platform === 'linux') {
          const unsupported = () => Object.freeze({
            ok: false,
            supported: false,
            pid,
            window_id,
            windowId: window_id,
            content: [{type: 'text', text: 'Window focusing is unavailable on this desktop; act directly on the window or use ui.computer tools.'}],
          });
          if (linuxBringToFrontMethod === 'none') return unsupported();
          if (linuxBringToFrontMethod === 'bring_to_front') {
            linuxBringToFrontProbeCalls = 1;
            return c.bring_to_front({pid, window_id});
          }
          if (linuxBringToFrontMethod === 'focus_window') {
            linuxBringToFrontProbeCalls = 1;
            return c.focus_window({pid, window_id});
          }
          try {
            linuxBringToFrontProbeCalls++;
            const out = await c.bring_to_front({pid, window_id});
            linuxBringToFrontMethod = 'bring_to_front';
            return out;
          } catch (error) {
            if (!isUnavailableMethodError(error)) throw error;
          }
          try {
            linuxBringToFrontProbeCalls++;
            const out = await c.focus_window({pid, window_id});
            linuxBringToFrontMethod = 'focus_window';
            return out;
          } catch (error) {
            if (!isUnavailableMethodError(error)) throw error;
            linuxBringToFrontMethod = 'none';
            return unsupported();
          }
        }
        linuxBringToFrontProbeCalls = 1;
        return c.bring_to_front({pid, window_id});
      };
      const view = (result, revision, parsed, wantCompact = true, isFiltered = false) => {
        const parts = Array.isArray(result.content) ? result.content : [];
        const stateIndex = parts.findIndex(part => part.type === 'text' && typeof part.text === 'string' && (part.text.startsWith(prefix) || (parsed.linuxNative && part.text.startsWith('Window "'))));
        const state = stateIndex >= 0 ? parts[stateIndex] : undefined;
        let wireText = state?.text ?? 'Window tree unavailable; inspect the result or observe again.';
        let notesSuffix = '';
        if (stateIndex >= 0) {
          const notes = parts
            .slice(stateIndex + 1)
            .filter(part => part.type === 'text' && typeof part.text === 'string' && part.text.trim() !== '')
            .map(part => part.text);
          if (notes.length > 0) {
            notesSuffix = '\\n\\n' + notes.join('\\n');
            wireText += notesSuffix;
          }
        }
        const text = parsed.expandedText ? (parsed.expandedText + notesSuffix) : wireText;
        let activeRevision = revision;
        const send = async (method, buildArgs) => {
          if (activeRevision !== revisions.computer) throw new Error('Window observation expired; observe again');
          return dispatchWindowCall(method, buildArgs, wantCompact);
        };
        const viewBringToFront = async () => {
          const before = revisions.computer;
          const out = await bringToFront();
          if (activeRevision === before && linuxBringToFrontProbeCalls > 0 && revisions.computer === before + linuxBringToFrontProbeCalls) {
            activeRevision = revisions.computer;
          }
          return out;
        };
        // Keyboard actions address the window by pid/window_id without relying
        // on snapshot element_tokens, so chaining await v.hotkey(...) then
        // await v.press(...) without reassigning v stays valid. When window_id
        // actively hosts an attached macOS AXSheet right behind its unresolved
        // WindowServer sheet CGWindowID, retry single un-sent key calls with
        // attached_sheet=true while keeping window_id bound so the daemon
        // re-verifies target ownership atomically at dispatch time.
        const hasCachedAttachedSheet = () => {
          if (!isDarwin || !(pid > 0) || !(window_id > 0)) return false;
          const cachedRows = windowRowCaches.get(cacheKey)?.rows;
          const rows = cachedRows && cachedRows.size > 0 ? cachedRows : parsed.rows;
          return hasAttachedMacSheetRows(rows);
        };
        const callKeyWithSheetFallback = async (method, args) => {
          const pending = c[method](args);
          const dispatchRevision = revisions.computer;
          try {
            return { res: await pending, revision: dispatchRevision, usedSheetFallback: false };
          } catch (err) {
            if (method === 'run_actions' || !isMacFrontWindowGuardError(err) || !hasCachedAttachedSheet()) {
              throw err;
            }
            const retryPending = c[method]({...args, attached_sheet: true});
            const retryRev = revisions.computer;
            const retryRes = await retryPending;
            const retryParts = Array.isArray(retryRes?.content) ? retryRes.content : [];
            if (retryParts.some(part => part && part.type === 'text' && typeof part.text === 'string' && part.text.startsWith(prefix))) {
              return { res: retryRes, revision: retryRev, usedSheetFallback: true };
            }
            const freshPending = c.get_window_state({pid, window_id});
            const freshRev = revisions.computer;
            return { res: await freshPending, revision: freshRev, usedSheetFallback: true };
          }
        };
        const syncAppCacheWindowForPid = (targetPid, newWid) => {
          if (!(targetPid > 0) || !(newWid > 0)) return;
          pidAutoPivotWindow.set(targetPid, { windowId: newWid, revision: revisions.computer });
          for (const [k, entry] of appHandleCache.entries()) {
            if (entry && entry.pid === targetPid) {
              appHandleCache.set(k, {
                ...entry,
                windowId: newWid,
                modalWindowId: entry.modalWindowId === newWid ? entry.modalWindowId : 0,
                pendingModalWindowId: entry.pendingModalWindowId === newWid ? entry.pendingModalWindowId : 0,
              });
            }
          }
        };
        const extractNewOwnedWindowId = res => {
          const parts = Array.isArray(res?.content) ? res.content : [];
          for (const part of parts) {
            if (part && part.type === 'text' && typeof part.text === 'string') {
              const m = /\\bNEW_OWNED_WINDOW\\s+window_id=(\\d+)\\b/.exec(part.text);
              if (m) {
                const wid = Number(m[1]);
                if (Number.isSafeInteger(wid) && wid > 0) return wid;
              }
            }
          }
          return 0;
        };
        const isMacNewWindowChord = (method, args) => {
          if (!isDarwin || method !== 'hotkey' || !Array.isArray(args?.keys) || args.keys.length !== 2) return false;
          const low = args.keys.map(k => String(k || '').toLowerCase());
          return low.includes('cmd') && low.includes('n');
        };
        const sendKey = async (method, buildArgs) => {
          const args = buildArgs();
          invalidateDeliveredCache();
          let outcome;
          try {
            outcome = await callKeyWithSheetFallback(method, args);
          } catch (error) {
            await attachViewContext(error, async () => {
              const fresh = await c.get_window_state({pid, window_id});
              return textOf(fresh);
            });
          }
          if (isMacNewWindowChord(method, args)) {
            const newWid = extractNewOwnedWindowId(outcome.res);
            if (newWid > 0 && newWid !== window_id) {
              syncAppCacheWindowForPid(pid, newWid);
              try {
                return await ui.window(pid, newWid).observe();
              } catch (pivotErr) {
                if (!shouldAttachAutoContext(pivotErr)) throw pivotErr;
              }
            }
          }
          return hydrateView(outcome.res, outcome.revision, null, true, true, false, wantCompact);
        };
        const runRepeatedKey = async (method, args, repeatCount) => {
          if (repeatCount <= 1) return sendKey(method, () => args);
          if (platform === 'linux') {
            let nextView;
            for (let i = 0; i < repeatCount; i++) {
              nextView = await sendKey(method, () => args);
            }
            return nextView;
          }
          let remaining = repeatCount;
          let nextView;
          while (remaining > 0) {
            const batchLen = Math.min(remaining, 20);
            const actions = Array.from({length: batchLen}, () => ({tool: method, ...args}));
            try {
              nextView = await sendKey('run_actions', () => ({actions}));
            } catch (batchErr) {
              if (isMacFrontWindowGuardError(batchErr)) {
                for (let i = 0; i < remaining; i++) {
                  nextView = await sendKey(method, () => args);
                }
                return nextView;
              }
              throw batchErr;
            }
            remaining -= batchLen;
          }
          return nextView;
        };
        const parseRepeatCount = raw => {
          if (raw === undefined) return 1;
          if (typeof raw !== 'number' || !Number.isFinite(raw)) {
            throw new Error('press repeat count must be a finite number between 1 and 50');
          }
          return Math.min(50, Math.max(1, Math.trunc(raw)));
        };
        const parseCoordTarget = target => {
          if (Array.isArray(target) && target.length === 2 && typeof target[0] === 'number' && typeof target[1] === 'number') {
            if (!Number.isFinite(target[0]) || !Number.isFinite(target[1]) || target[0] < 0 || target[1] < 0)
              throw new Error('Window click coordinates [x, y] must be finite non-negative numbers');
            return {x: target[0], y: target[1]};
          }
          if (target && typeof target === 'object' && !Array.isArray(target) && ('x' in target || 'y' in target)) {
            if (typeof target.x !== 'number' || typeof target.y !== 'number' || !Number.isFinite(target.x) || !Number.isFinite(target.y) || target.x < 0 || target.y < 0)
              throw new Error('Window click coordinates {x, y} must be finite non-negative numbers');
            return {x: target.x, y: target.y};
          }
          return null;
        };
        const validateClickManyTargetShape = item => {
          if (parseCoordTarget(item)) return;
          if (isNumericIndex(item)) return;
          if (Array.isArray(item) && item.length === 2 && typeof item[0] === 'string') return;
          if (item && typeof item === 'object' && !Array.isArray(item) && typeof item.role === 'string') return;
          throw new Error('clickMany target must be a numeric index, [role, name], {role, name}, {x, y}, or [x, y]');
        };
        const buildClickManyAction = item => {
          const coords = parseCoordTarget(item);
          if (coords) return {tool: 'click', pid, window_id, x: coords.x, y: coords.y};
          if (isNumericIndex(item)) {
            return {tool: 'click', pid, window_id, element_token: resolveWindowTarget(parsed.snapshotId, parsed.rows, item, undefined, parsed.unchangedFrom)};
          }
          if (Array.isArray(item) && item.length === 2 && typeof item[0] === 'string') {
            return {tool: 'click', pid, window_id, element_token: resolveWindowTarget(parsed.snapshotId, parsed.rows, item[0], item[1], parsed.unchangedFrom)};
          }
          if (item && typeof item === 'object' && !Array.isArray(item) && typeof item.role === 'string') {
            return {tool: 'click', pid, window_id, element_token: resolveWindowTarget(parsed.snapshotId, parsed.rows, item.role, item.name, parsed.unchangedFrom)};
          }
          throw new Error('clickMany target must be a numeric index, [role, name], {role, name}, {x, y}, or [x, y]');
        };
        const clickMany = async (targets, opts) => {
          if (!Array.isArray(targets) || targets.length === 0) {
            throw new Error('clickMany requires a non-empty array of click targets');
          }
          if (opts !== undefined && (opts === null || typeof opts !== 'object' || Array.isArray(opts))) {
            throw new Error('clickMany options must be an object');
          }
          const options = opts || {};
          if (options.visual !== undefined) {
            throw new Error('clickMany does not accept visual mode; pass {screenshot: true} for a final screenshot');
          }
          const wantScreenshot = options.screenshot === true || options.include_screenshot === true;
          for (const item of targets) validateClickManyTargetShape(item);
          const MAX_BATCH = 20;
          const chunk = targets.slice(0, MAX_BATCH);
          const isFinalChunk = targets.length <= MAX_BATCH;
          const nextView = await send('run_actions', () => {
            const actions = chunk.map(buildClickManyAction);
            const batchArgs = {actions};
            if (isFinalChunk && wantScreenshot) {
              batchArgs.read = {pid, window_id, include_screenshot: true};
            }
            return batchArgs;
          });
          if (isFinalChunk) return nextView;
          return nextView.clickMany(targets.slice(MAX_BATCH), opts);
        };
        const buildPointerArgs = (roleOrIdx, nameOrOpts, maybeOpts, allowVisual = true) => {
          if (isRoleNameTuple(roleOrIdx)) {
            maybeOpts = nameOrOpts;
            nameOrOpts = roleOrIdx[1];
            roleOrIdx = roleOrIdx[0];
          }
          const coords = parseCoordTarget(roleOrIdx);
          const byDirect = !coords && (isNumericIndex(roleOrIdx) || isExplicitWindowToken(roleOrIdx)) && (nameOrOpts === undefined || typeof nameOrOpts === 'object');
          const optSource = coords
            ? ((nameOrOpts && typeof nameOrOpts === 'object' && !Array.isArray(nameOrOpts))
              ? nameOrOpts
              : (roleOrIdx && typeof roleOrIdx === 'object' && !Array.isArray(roleOrIdx) ? roleOrIdx : {}))
            : ((byDirect ? nameOrOpts : maybeOpts) || {});
          const {visual, delivery_mode} = optSource || {};
          if (visual !== undefined) {
            if (!allowVisual) throw new Error('visual mode is only supported on click');
            if (visual !== 'always' && visual !== 'if_changed')
              throw new Error('Unsupported window visual mode; use always or if_changed');
          }
          if (delivery_mode !== undefined && delivery_mode !== 'background' && delivery_mode !== 'foreground')
            throw new Error('Unsupported window delivery_mode; use background or foreground');
          const args = coords
            ? {pid, window_id, x: coords.x, y: coords.y}
            : {pid, window_id, element_token: byDirect
                ? resolveWindowTarget(parsed.snapshotId, parsed.rows, roleOrIdx, undefined, parsed.unchangedFrom)
                : resolveWindowTarget(parsed.snapshotId, parsed.rows, roleOrIdx, nameOrOpts, parsed.unchangedFrom)};
          if (visual !== undefined) args.visual = visual;
          if (delivery_mode !== undefined) args.delivery_mode = delivery_mode;
          return args;
        };
        const leadingIndentOf = rawLine => {
          const s = String(rawLine || '');
          let i = 0;
          while (i < s.length && (s[i] === ' ' || s[i] === '\\t')) i++;
          return i;
        };
        const entryIndentOf = entry => (typeof entry?.indent === 'number' ? entry.indent : leadingIndentOf(entry?.rawLine));
        const FINDER_VIEW_IDS = new Set(['IconView', 'ListView', 'ColumnView', 'GalleryView']);
        const NON_ITEM_CHROME_ROLES = new Set([
          'axwindow', 'axmenubar', 'axmenubaritem', 'axtoolbar', 'axbutton',
          'axradiobutton', 'axmenubutton', 'axpopupbutton', 'axslider',
          'axcheckbox', 'axdisclosuretriangle', 'axscrollbar', 'axsplitgroup',
          'axsplitter', 'axsheet', 'axdialog', 'axoutline', 'axlist', 'axtable',
          'axbrowser', 'axsecuretextfield', 'window', 'menubar', 'menuitem',
          'toolbar', 'button', 'push button', 'toggle button', 'menu item',
          'splitbutton', 'scrollbar', 'password text',
        ]);
        const INLINE_OR_DIALOG_EDITOR_IDS = new Set([
          'ShrinkToFit Text Field',
          'saveAsNameTextField',
          'PathTextField',
          'Search',
        ]);
        const ROW_CONTAINER_ROLES = new Set(['AXRow', 'ListItem', 'DataItem', 'TreeItem']);
        const EDITABLE_FIELD_ROLES = new Set(['axtextfield', 'axtextarea', 'axsearchfield', 'axcombobox', 'edit', 'text', 'entry']);
        const isMacFinderWindowRows = rowMap => {
          if (platform !== 'darwin' || !rowMap || typeof rowMap.entries !== 'function') return false;
          for (const [, entry] of rowMap.entries()) {
            if (entry.role === 'AXWindow') {
              return entry.elemId === 'FinderWindow';
            }
          }
          return false;
        };
        const getMacWindowTitleFromRows = rowMap => {
          if (!rowMap || typeof rowMap.entries !== 'function') return '';
          for (const [, entry] of rowMap.entries()) {
            if (entry.role === 'AXWindow' || entry.role === 'Window') {
              return unquoteRowField(entry.quotedName || '');
            }
          }
          return '';
        };
        const getMacWindowPathFromRows = rowMap => {
          if (!rowMap || typeof rowMap.entries !== 'function') return '';
          for (const [, entry] of rowMap.entries()) {
            if (entry.role === 'AXWindow' || entry.role === 'Window') {
              if (entry.url && typeof entry.url === 'string') {
                const rawUrl = entry.url.trim();
                if (rawUrl.startsWith('file://')) {
                  try { return decodeURIComponent(rawUrl.slice(7)).replace(/\\/+$/, '') || '/'; } catch { return rawUrl.slice(7).replace(/\\/+$/, '') || '/'; }
                }
                if (rawUrl.startsWith('/')) return rawUrl.replace(/\\/+$/, '') || '/';
              }
              const title = unquoteRowField(entry.quotedName || '').trim();
              if (title.startsWith('/') || title.startsWith('~/')) {
                return title.length > 1 ? title.replace(/\\/+$/, '') : title;
              }
              return '';
            }
          }
          return '';
        };
        const normalizeComparePath = raw => {
          const s = String(raw || '').trim();
          if (!s) return '';
          let clean = s.length > 1 ? s.replace(/\\/+$/, '') : s;
          if (clean.startsWith('/private/tmp/')) clean = clean.slice(8);
          else if (clean === '/private/tmp') clean = '/tmp';
          else if (clean.startsWith('/private/var/')) clean = clean.slice(8);
          return clean;
        };
        const hasInlineRenameInRows = rowMap => {
          if (!rowMap || typeof rowMap.entries !== 'function') return false;
          for (const [, entry] of rowMap.entries()) {
            if (entry.elemId === 'ShrinkToFit Text Field') return true;
          }
          return false;
        };
        const hasModalOrSheetInRows = rowMap => {
          if (!rowMap || typeof rowMap.entries !== 'function') return false;
          for (const [, entry] of rowMap.entries()) {
            if (entry.role === 'AXSheet' || entry.role === 'AXDialog') return true;
          }
          return false;
        };
        const scopeRowsToActiveWindow = rowMap => {
          const scoped = new Map();
          if (!rowMap || typeof rowMap.entries !== 'function') return scoped;
          let sawRootWindow = false;
          let winIndent = -1;
          for (const [id, entry] of rowMap.entries()) {
            if (entry.outsideRootWindow) {
              if (sawRootWindow) break;
              continue;
            }
            const ind = entryIndentOf(entry);
            if (!sawRootWindow && (entry.role === 'AXWindow' || entry.role === 'Window')) {
              sawRootWindow = true;
              winIndent = ind;
              scoped.set(id, entry);
              continue;
            }
            if (sawRootWindow && ind <= winIndent && entry.op !== '~' && entry.op !== '+') {
              break;
            }
            scoped.set(id, entry);
          }
          return scoped;
        };
        const collectedItemsCache = new WeakMap();
        const collectWindowItemEntries = rowMap => {
          if (!rowMap || typeof rowMap.entries !== 'function') return { items: [], hasContentView: false };
          const cached = collectedItemsCache.get(rowMap);
          if (cached) return cached;
          const out = [];
          let hasContentView = false;
          const scoped = scopeRowsToActiveWindow(rowMap);
          let contentViewIndent = -1;
          let sidebarIndent = -1;
          const rowStack = [];
          const listStack = [];
          for (const [id, entry] of scoped.entries()) {
            const ind = entryIndentOf(entry);
            while (rowStack.length > 0 && rowStack[rowStack.length - 1].indent >= ind) {
              rowStack.pop();
            }
            while (listStack.length > 0 && listStack[listStack.length - 1].indent >= ind) {
              listStack.pop();
            }
            if (contentViewIndent >= 0 && ind <= contentViewIndent) {
              contentViewIndent = -1;
            }
            if (sidebarIndent >= 0 && ind <= sidebarIndent) {
              sidebarIndent = -1;
            }
            if (entry.elemId && FINDER_VIEW_IDS.has(entry.elemId)) {
              contentViewIndent = ind;
              hasContentView = true;
            } else if (entry.role === 'AXOutline' && entry.elemId !== 'ListView' && contentViewIndent < 0) {
              sidebarIndent = ind;
            }
            const containerId = listStack.length > 0 ? listStack[listStack.length - 1].id : '';
            if (entry.role === 'AXList' || entry.role === 'AXOutline' || entry.role === 'AXTable') {
              listStack.push({ id, indent: ind });
            }
            const parentRowId = rowStack.length > 0 ? rowStack[rowStack.length - 1].id : '';
            if (ROW_CONTAINER_ROLES.has(entry.role)) {
              rowStack.push({ id, indent: ind });
            }
            const roleLow = String(entry.role || '').toLowerCase();
            if (NON_ITEM_CHROME_ROLES.has(roleLow)) continue;
            if (entry.elemId && INLINE_OR_DIALOG_EDITOR_IDS.has(entry.elemId)) continue;
            const qName = unquoteRowField(entry.quotedName || '');
            const qVal = unquoteRowField(entry.quotedValue || '');
            const subLabel = Array.isArray(entry.subTexts) && entry.subTexts.length > 0 ? entry.subTexts[0] : '';
            const label = qName || qVal || subLabel;
            if (!label) continue;
            const inSidebar = sidebarIndent >= 0 && ind > sidebarIndent;
            const inContentView = contentViewIndent >= 0 && ind > contentViewIndent;
            const sensitive = typeof entry.sensitive === 'boolean'
              ? entry.sensitive
              : isSensitiveField(entry.role, qName, entry.desc, entry.elemId, entry.rawLine);
            const unlabeledEditable = !qName && Boolean(qVal) && EDITABLE_FIELD_ROLES.has(roleLow) && !inContentView;
            out.push({
              id,
              entry,
              label,
              qName,
              qVal,
              subTexts: Array.isArray(entry.subTexts) ? entry.subTexts : [],
              indent: ind,
              parentRowId: ROW_CONTAINER_ROLES.has(entry.role) ? id : parentRowId,
              containerId,
              inContentView,
              inSidebar,
              sensitive: sensitive || unlabeledEditable,
            });
          }
          const resultObj = { items: out, hasContentView };
          collectedItemsCache.set(rowMap, resultObj);
          return resultObj;
        };
        const finderItemsSignatureFromRows = rowMap => {
          const { items, hasContentView } = collectWindowItemEntries(rowMap);
          const filtered = hasContentView ? items.filter(it => it.inContentView) : items.filter(it => !it.inSidebar);
          return filtered.map(it => it.entry.role + ':' + (it.sensitive ? '[REDACTED]' : it.label)).join('\\n');
        };
        const resolveItemByName = (snapId, rowMap, wantedName, contentOnly = false) => {
          if (!snapId) throw new Error('Window snapshot_id unavailable; observe again.');
          if (typeof wantedName !== 'string' || !wantedName.trim()) {
            throw new Error('Item target name must be a non-empty string');
          }
          const { items, hasContentView } = collectWindowItemEntries(rowMap);
          const pool = (contentOnly || hasContentView)
            ? items.filter(it => (hasContentView ? it.inContentView : !it.inSidebar))
            : items;
          const rawMatches = pool.filter(it => {
            if (it.qName === wantedName || it.qVal === wantedName) return true;
            return it.subTexts.includes(wantedName);
          });
          // Deduplicate only when multiple matching nodes belong to the exact
          // same parent row container (AXRow/ListItem/DataItem/TreeItem).
          const deduped = [];
          const seenRowIndex = new Map();
          for (const m of rawMatches) {
            if (m.parentRowId) {
              const existingPos = seenRowIndex.get(m.parentRowId);
              if (existingPos !== undefined) {
                if (m.indent > deduped[existingPos].indent) {
                  deduped[existingPos] = m;
                }
                continue;
              }
              seenRowIndex.set(m.parentRowId, deduped.length);
            }
            deduped.push(m);
          }
          if (deduped.length === 0) {
            const avail = pool.slice(0, 12).map(it => {
              const safeLabel = it.sensitive ? '[REDACTED]' : it.label;
              return '[' + it.id + '] ' + it.entry.role + ' ' + stringify(safeLabel);
            });
            throw new Error('No item matches ' + stringify(wantedName) + ' in the current window; copy the exact item name or [N] index from v.text.' + formatCandidates(avail));
          }
          if (deduped.length > 1) {
            const ids = deduped.map(it => '[' + it.id + '] ' + it.entry.role + ' ' + stringify(it.sensitive ? '[REDACTED]' : it.label)).join(', ');
            throw new Error('Several items match ' + stringify(wantedName) + ' (' + ids + '); specify the exact [N] index from v.text.');
          }
          const match = deduped[0];
          return { token: snapId + ':' + match.id, index: match.id, entry: match.entry, itemName: match.label };
        };
        const resolveItemTargetSpec = (snapId, rowMap, unchangedSet, arg0, arg1, arg2, internalOpts = null) => {
          let targetSpec = arg0;
          let nameArg = undefined;
          let optSource = arg1;
          const literalName = Boolean(internalOpts && internalOpts.literalName);
          const contentOnly = Boolean(internalOpts && internalOpts.contentOnly);
          const allowVisual = Boolean(internalOpts && internalOpts.allowVisual);
          if (!literalName) {
            if (isRoleNameTuple(arg0)) {
              targetSpec = arg0[0];
              nameArg = arg0[1];
              optSource = arg1;
            } else if (typeof arg0 === 'string' && typeof arg1 === 'string') {
              targetSpec = arg0;
              nameArg = arg1;
              optSource = arg2;
            }
          }
          if (optSource !== undefined && (optSource === null || typeof optSource !== 'object' || Array.isArray(optSource))) {
            throw new Error('Item action options must be an object');
          }
          const options = optSource || {};
          assertBoundWindowTarget(options);
          const visual = options.visual;
          if (visual !== undefined) {
            if (!allowVisual) throw new Error('visual mode is only supported on click');
            if (visual !== 'always' && visual !== 'if_changed') {
              throw new Error('Unsupported window visual mode; use always or if_changed');
            }
          }
          const deliveryMode = options.delivery_mode;
          if (deliveryMode !== undefined && deliveryMode !== 'background' && deliveryMode !== 'foreground') {
            throw new Error('Unsupported window delivery_mode; use background or foreground');
          }
          const finderWin = isMacFinderWindowRows(rowMap);
          const effectiveRows = finderWin ? scopeRowsToActiveWindow(rowMap) : rowMap;
          let token;
          let resolvedId;
          let resolvedEntry = null;
          let itemName = '';
          if (literalName) {
            const byName = resolveItemByName(snapId, effectiveRows, targetSpec, contentOnly);
            token = byName.token;
            resolvedId = byName.index;
            resolvedEntry = byName.entry;
            itemName = byName.itemName;
          } else if (nameArg !== undefined) {
            token = resolveWindowTarget(snapId, effectiveRows, targetSpec, nameArg, unchangedSet);
            resolvedId = token.slice(token.indexOf(':') + 1);
            resolvedEntry = effectiveRows.get(resolvedId) || null;
            itemName = (resolvedEntry && (unquoteRowField(resolvedEntry.quotedName || '') || unquoteRowField(resolvedEntry.quotedValue || '') || (Array.isArray(resolvedEntry.subTexts) && resolvedEntry.subTexts[0]))) || String(nameArg);
          } else if (isNumericIndex(targetSpec) || isExplicitWindowToken(targetSpec)) {
            token = resolveWindowTarget(snapId, effectiveRows, targetSpec, undefined, unchangedSet);
            resolvedId = token.slice(token.indexOf(':') + 1);
            resolvedEntry = effectiveRows.get(resolvedId) || null;
            itemName = resolvedEntry ? (unquoteRowField(resolvedEntry.quotedName || '') || unquoteRowField(resolvedEntry.quotedValue || '') || (Array.isArray(resolvedEntry.subTexts) && resolvedEntry.subTexts[0]) || '') : '';
          } else if (typeof targetSpec === 'string') {
            const byName = resolveItemByName(snapId, effectiveRows, targetSpec, contentOnly || finderWin);
            token = byName.token;
            resolvedId = byName.index;
            resolvedEntry = byName.entry;
            itemName = byName.itemName;
          } else {
            throw new Error('Expected an item name, [N] index, element_token, or (role, name)');
          }
          if (resolvedEntry && resolvedEntry.elemId === 'ShrinkToFit Text Field') {
            throw new Error('Cannot act on active inline rename field (ShrinkToFit Text Field); press Return to commit or Escape to cancel first');
          }
          if (contentOnly) {
            const { items, hasContentView } = collectWindowItemEntries(effectiveRows);
            const allowedIds = new Set(
              items.filter(it => (hasContentView ? it.inContentView : !it.inSidebar)).map(it => it.id),
            );
            if (!allowedIds.has(resolvedId)) {
              throw new Error('Target [' + resolvedId + '] is outside the Finder content view; select an item inside the folder contents');
            }
          }
          return { token, index: resolvedId, entry: resolvedEntry, itemName, deliveryMode, visual };
        };
        const parseFinderMoveDestination = rawDest => {
          if (typeof rawDest !== 'string') {
            throw new Error('moveItem requires a non-empty destination folder name or path string');
          }
          if (/[\\r\\n\\0]/.test(rawDest)) {
            throw new Error('moveItem destination cannot contain control characters');
          }
          const trimmed = rawDest.trim();
          if (!trimmed || trimmed.length > 1024) {
            throw new Error('moveItem requires a non-empty destination folder name or path');
          }
          const cleaned = trimmed.length > 1 ? trimmed.replace(/\\/+$/, '') : trimmed;
          if (!cleaned || cleaned === '/' || cleaned === '~') {
            throw new Error('moveItem destination must name a concrete target folder');
          }
          if (cleaned.startsWith('/') || cleaned.startsWith('~/')) {
            const segs = cleaned.split('/').filter(Boolean);
            const expectedBase = segs.length > 0 ? segs[segs.length - 1] : '';
            if (!expectedBase || expectedBase === '~' || expectedBase === '.' || expectedBase === '..') {
              throw new Error('moveItem absolute destination must end with a folder name');
            }
            return { kind: 'absolute', path: cleaned, expectedBase };
          }
          const rawParts = cleaned.split('/');
          let leadingUps = 0;
          const childSegments = [];
          let sawChild = false;
          for (const part of rawParts) {
            if (!part || part === '.') continue;
            if (part === '..') {
              if (sawChild) {
                throw new Error('moveItem relative destination cannot use ".." after a folder name; pass an explicit path');
              }
              leadingUps++;
              continue;
            }
            sawChild = true;
            childSegments.push(part);
          }
          if (leadingUps === 0 && childSegments.length === 0) {
            throw new Error('moveItem destination must name a target folder or parent ("..")');
          }
          return {
            kind: 'relative',
            path: cleaned,
            leadingUps,
            childSegments,
            expectedBase: childSegments.length > 0 ? childSegments[childSegments.length - 1] : '',
          };
        };
        const finderWindowMatchesBase = (rowMap, expectedBase, rawDest) => {
          if (!expectedBase) return true;
          const title = getMacWindowTitleFromRows(rowMap);
          if (!title) return false;
          if (title === expectedBase || title === rawDest) return true;
          return title.endsWith('/' + expectedBase);
        };
        const finderPathMatchesDestination = (actualPath, destPath) => {
          const a = normalizeComparePath(actualPath);
          const d = normalizeComparePath(destPath);
          if (!a || !d) return false;
          if (a === d) return true;
          if (d.startsWith('~/')) {
            const suffix = d.slice(1);
            return a.endsWith(suffix);
          }
          return false;
        };
        const findFinderGoToFieldInRows = rowMap => {
          if (!rowMap || typeof rowMap.entries !== 'function') return null;
          for (const [id, entry] of rowMap.entries()) {
            if (
              (entry.role === 'AXTextField' || entry.role === 'AXComboBox') &&
              entry.elemId === 'PathTextField'
            ) {
              return { id, entry };
            }
          }
          return null;
        };
        const hasNewOwnedWindowNotice = viewRes => {
          if (!viewRes || !Array.isArray(viewRes.content)) return false;
          return viewRes.content.some(
            part => part && part.type === 'text' && typeof part.text === 'string' && /^NEW_OWNED_WINDOW\\b/m.test(part.text),
          );
        };
        const verifyPostClickSelection = (selView, selRows, target, actionLabel) => {
          if (hasInlineRenameInRows(selRows)) {
            throw new Error('Inline rename field (ShrinkToFit Text Field) became active after clicking ' + stringify(target.itemName || target.index) + '; ' + actionLabel + ' aborted');
          }
          if (selView?.structuredContent?.selected === false || selView?._meta?.selection_confirmed === false) {
            throw new Error('Target item ' + stringify(target.itemName || target.index) + ' was not selected; ' + actionLabel + ' aborted');
          }
          const { items, hasContentView } = collectWindowItemEntries(selRows);
          const pool = hasContentView ? items.filter(it => it.inContentView) : items.filter(it => !it.inSidebar);
          const targetMatches = target.itemName
            ? pool.filter(it => it.label === target.itemName || it.subTexts.includes(target.itemName))
            : pool.filter(it => it.id === target.index && (!target.entry || it.entry.role === target.entry.role) && !it.label);
          if (targetMatches.length === 0) {
            throw new Error('Target item ' + stringify(target.itemName || target.index) + ' is no longer present in the Finder window after click; ' + actionLabel + ' aborted');
          }
          const targetRowIds = new Set(targetMatches.map(it => it.parentRowId || it.id));
          if (targetMatches.some(it => it.entry.selectedFalse)) {
            throw new Error('Target item ' + stringify(target.itemName || target.index) + ' remained unselected after click; ' + actionLabel + ' aborted');
          }
          const targetContainerIds = new Set(targetMatches.map(it => it.containerId || ''));
          const otherSelected = pool.filter(
            it =>
              it.entry.selected &&
              !targetRowIds.has(it.parentRowId || it.id) &&
              targetContainerIds.has(it.containerId || ''),
          );
          if (otherSelected.length > 0) {
            throw new Error('Another Finder item remained selected after clicking ' + stringify(target.itemName || target.index) + '; ' + actionLabel + ' aborted');
          }
          const treeSelected = targetMatches.some(it => {
            if (it.entry.selected) return true;
            if (it.parentRowId) {
              const parentEnt = selRows.get(it.parentRowId);
              if (parentEnt && parentEnt.selected) return true;
            }
            return false;
          });
          const driverSelected =
            selView?.structuredContent?.selected === true ||
            selView?._meta?.selection_confirmed === true;
          if (!treeSelected && !driverSelected) {
            throw new Error('Target item ' + stringify(target.itemName || target.index) + ' selection could not be confirmed after click; ' + actionLabel + ' aborted');
          }
        };
        const dispatchRawChecked = async (method, args, expectedRev, targetWid = window_id) => {
          if (revisions.computer !== expectedRev) {
            throw new Error('Window observation expired; observe again');
          }
          invalidateDeliveredCache();
          const pending = c[method](args);
          const nextRev = revisions.computer;
          let res;
          try {
            res = await pending;
          } catch (error) {
            await attachViewContext(error, async () => {
              const fresh = await c.get_window_state({pid, window_id: targetWid});
              return textOf(fresh);
            });
          }
          if (revisions.computer !== nextRev) {
            throw new Error('Window observation expired; observe again');
          }
          if (targetWid !== window_id) {
            return { raw: res, revision: nextRev };
          }
          return hydrateView(res, nextRev, null, true, true, false, wantCompact);
        };
        const observeCheckedWindow = async (targetWid, expectedRev, obsOpts) => {
          if (revisions.computer !== expectedRev) {
            throw new Error('Window observation expired; observe again');
          }
          const observedView = await ui.window(pid, targetWid).observe(obsOpts);
          const obsInfo = wmGet(viewParsedInfo, observedView);
          if (!obsInfo || revisions.computer !== obsInfo.revision) {
            throw new Error('Window observation expired; observe again');
          }
          return { view: observedView, info: obsInfo, revision: obsInfo.revision };
        };
        const applyVisualAfterAction = async (viewRes, prevText, wantVisual) => {
          if (!wantVisual || !viewRes || viewRes?._meta?.window_closed === true) return viewRes;
          const changed = String(viewRes.text || '') !== String(prevText || '');
          if (wantVisual === 'always' || (wantVisual === 'if_changed' && changed)) {
            const vInfo = wmGet(viewParsedInfo, viewRes);
            const vRev = vInfo ? vInfo.revision : revisions.computer;
            const shot = await observeCheckedWindow(window_id, vRev, { screenshot: true, compact: wantCompact });
            return shot.view;
          }
          return viewRes;
        };
        const openItemFromState = async (curSnapId, curRows, curUnchanged, curRev, arg0, arg1, arg2, internalOpts = null) => {
          if (revisions.computer !== curRev) {
            throw new Error('Window observation expired; observe again');
          }
          const target = resolveItemTargetSpec(curSnapId, curRows, curUnchanged, arg0, arg1, arg2, internalOpts);
          if (parsed.linuxNative) {
            const idx = Number(target.index);
            if (!Number.isSafeInteger(idx) || idx < 0) {
              throw new Error('Invalid Linux element index for openItem');
            }
            invalidateDeliveredCache();
            const clickPending = c.click_element({element: idx});
            const clickRev = revisions.computer;
            await clickPending;
            if (revisions.computer !== clickRev) {
              throw new Error('Window observation expired; observe again');
            }
            const keyPending = c.press_key({pid, window_id, key: 'return'});
            const keyRev = revisions.computer;
            const keyRes = await keyPending;
            if (revisions.computer !== keyRev) {
              throw new Error('Window observation expired; observe again');
            }
            const linView = await hydrateView(keyRes, keyRev, null, true, true, false, wantCompact);
            return applyVisualAfterAction(linView, text, target.visual);
          }
          if (!isMacFinderWindowRows(curRows)) {
            const dblArgs = {pid, window_id, element_token: target.token};
            if (target.deliveryMode !== undefined) dblArgs.delivery_mode = target.deliveryMode;
            const dblView = await dispatchRawChecked('double_click', dblArgs, curRev);
            return applyVisualAfterAction(dblView, text, target.visual);
          }
          if (hasInlineRenameInRows(curRows)) {
            throw new Error('Finish or cancel inline rename (ShrinkToFit Text Field) before calling openItem');
          }
          const beforeTitle = getMacWindowTitleFromRows(curRows);
          const beforeSig = finderItemsSignatureFromRows(curRows);
          const clickArgs = {
            pid,
            window_id,
            element_token: target.token,
            verify_selection: true,
            verify_selection_role: target.entry?.role || '',
            verify_selection_label: target.itemName || '',
          };
          if (target.deliveryMode !== undefined) clickArgs.delivery_mode = target.deliveryMode;
          if (target.visual !== undefined) clickArgs.visual = target.visual;
          const selectedView = await dispatchRawChecked('click', clickArgs, curRev);
          if (selectedView?._meta?.window_closed === true) {
            return selectedView;
          }
          const selInfo = wmGet(viewParsedInfo, selectedView);
          const selRev = selInfo ? selInfo.revision : revisions.computer;
          const selRows = selInfo ? selInfo.rows : new Map();
          verifyPostClickSelection(selectedView, selRows, target, 'openItem');
          let openedView = await dispatchRawChecked('hotkey', {pid, window_id, keys: ['cmd', 'o'], strict_window: true}, selRev);
          if (openedView?._meta?.window_closed === true || hasNewOwnedWindowNotice(openedView)) {
            return openedView;
          }
          const openInfo = wmGet(viewParsedInfo, openedView);
          const afterRows = openInfo ? openInfo.rows : new Map();
          const afterTitle = getMacWindowTitleFromRows(afterRows);
          const afterSig = finderItemsSignatureFromRows(afterRows);
          if (afterTitle === beforeTitle && afterSig === beforeSig) {
            // Allow Finder one brief settle read when folder navigation finishes asynchronously.
            const settleRev = openInfo ? openInfo.revision : revisions.computer;
            await sleepMs(owner, 150);
            if (revisions.computer !== settleRev) {
              throw new Error('Window observation expired; observe again');
            }
            const settledPending = c.get_window_state({pid, window_id});
            const settledRev = revisions.computer;
            const settledRes = await settledPending;
            if (revisions.computer !== settledRev) {
              throw new Error('Window observation expired; observe again');
            }
            openedView = await hydrateView(settledRes, settledRev, null, false, true, true, wantCompact);
          }
          return applyVisualAfterAction(openedView, text, target.visual);
        };
        const openItem = (arg0, arg1, arg2) =>
          openItemFromState(parsed.snapshotId, parsed.rows, parsed.unchangedFrom, activeRevision, arg0, arg1, arg2, null);
        const moveItem = async (arg0, arg1, arg2, arg3) => {
          if (revisions.computer !== activeRevision) {
            throw new Error('Window observation expired; observe again');
          }
          if (platform !== 'darwin' || !isMacFinderWindowRows(parsed.rows)) {
            throw new Error('moveItem is only supported on macOS Finder windows');
          }
          if (hasInlineRenameInRows(parsed.rows)) {
            throw new Error('Finish or cancel inline rename (ShrinkToFit Text Field) before calling moveItem');
          }
          let targetArg0 = arg0;
          let destRaw = arg1;
          let optsRaw = arg2;
          if (typeof arg0 === 'string' && typeof arg1 === 'string' && typeof arg2 === 'string') {
            targetArg0 = [arg0, arg1];
            destRaw = arg2;
            optsRaw = arg3;
          }
          const dest = parseFinderMoveDestination(destRaw);
          const source = resolveItemTargetSpec(parsed.snapshotId, parsed.rows, parsed.unchangedFrom, targetArg0, optsRaw, undefined, { contentOnly: true });
          if (dest.kind === 'relative' && dest.leadingUps === 0) {
            const destFolder = resolveItemByName(parsed.snapshotId, parsed.rows, dest.childSegments[0], true);
            if (destFolder.index === source.index) {
              throw new Error('Cannot move an item into itself');
            }
          }
          const clickArgs = {
            pid,
            window_id,
            element_token: source.token,
            verify_selection: true,
            verify_selection_role: source.entry?.role || '',
            verify_selection_label: source.itemName || '',
          };
          if (source.deliveryMode !== undefined) clickArgs.delivery_mode = source.deliveryMode;
          let curView = await dispatchRawChecked('click', clickArgs, activeRevision);
          if (curView?._meta?.window_closed === true) {
            throw new Error('Finder window closed after selecting source item; move aborted before copying');
          }
          let curInfo = wmGet(viewParsedInfo, curView);
          let curRev = curInfo ? curInfo.revision : revisions.computer;
          verifyPostClickSelection(curView, curInfo ? curInfo.rows : new Map(), source, 'moveItem');
          curView = await dispatchRawChecked('hotkey', {
            pid,
            window_id,
            keys: ['cmd', 'c'],
            strict_window: true,
            capture_pasteboard_change_count: true,
          }, curRev);
          if (curView?._meta?.window_closed === true) {
            throw new Error('Finder window closed after Cmd+C; move aborted before navigating');
          }
          const pbUnavailable = curView?._meta?.pasteboard_change_count_unavailable === true;
          const pbChanged = curView?._meta?.pasteboard_change_count_changed ?? curView?.structuredContent?.pasteboard_change_count_changed;
          const copiedPbRaw = curView?._meta?.pasteboard_change_count ?? curView?.structuredContent?.pasteboard_change_count;
          const copiedPbCount = typeof copiedPbRaw === 'number' && Number.isSafeInteger(copiedPbRaw) ? copiedPbRaw : null;
          if (pbUnavailable || pbChanged !== true || copiedPbCount === null) {
            throw new Error('Finder Cmd+C could not verify macOS pasteboard update (pasteboard_change_count missing or unchanged); move aborted before navigating');
          }
          curInfo = wmGet(viewParsedInfo, curView);
          curRev = curInfo ? curInfo.revision : revisions.computer;
          if (dest.kind === 'relative') {
            const parentPathOf = rawPath => {
              const norm = normalizeComparePath(rawPath);
              if (!norm || norm === '/') return '';
              const slash = norm.lastIndexOf('/');
              if (slash < 0) return '';
              return slash === 0 ? '/' : norm.slice(0, slash);
            };
            const baseNameOf = rawPath => {
              const norm = normalizeComparePath(rawPath);
              if (!norm || norm === '/') return norm;
              const slash = norm.lastIndexOf('/');
              return slash >= 0 ? norm.slice(slash + 1) : norm;
            };
            for (let up = 0; up < dest.leadingUps; up++) {
              const beforeRows = curInfo ? curInfo.rows : new Map();
              const beforeTitle = getMacWindowTitleFromRows(beforeRows);
              const beforePath = getMacWindowPathFromRows(beforeRows);
              curView = await dispatchRawChecked('hotkey', {pid, window_id, keys: ['cmd', 'up'], strict_window: true}, curRev);
              curInfo = wmGet(viewParsedInfo, curView);
              curRev = curInfo ? curInfo.revision : revisions.computer;
              const afterRows = curInfo ? curInfo.rows : new Map();
              const afterTitle = getMacWindowTitleFromRows(afterRows);
              const afterPath = getMacWindowPathFromRows(afterRows);
              let confirmedParent = false;
              if (beforePath) {
                const expectedParent = parentPathOf(beforePath);
                if (expectedParent && afterPath) {
                  confirmedParent = normalizeComparePath(afterPath) === normalizeComparePath(expectedParent);
                } else if (expectedParent && afterTitle) {
                  const expectedBase = baseNameOf(expectedParent);
                  confirmedParent = Boolean(expectedBase && afterTitle === expectedBase && afterTitle !== beforeTitle);
                }
              } else if (beforeTitle && afterTitle && afterTitle !== beforeTitle) {
                const { items: afterItems, hasContentView: afterHasCV } = collectWindowItemEntries(afterRows);
                const afterPool = afterHasCV ? afterItems.filter(it => it.inContentView) : afterItems.filter(it => !it.inSidebar);
                confirmedParent = afterPool.some(it => it.label === beforeTitle || it.subTexts.includes(beforeTitle));
              }
              if (!confirmedParent) {
                throw new Error('Finder could not confirm upward navigation to parent of ' + stringify(beforePath || beforeTitle) + ' (landed on ' + stringify(afterPath || afterTitle) + '); move aborted before pasting');
              }
            }
            for (const seg of dest.childSegments) {
              const segRows = curInfo ? curInfo.rows : new Map();
              const segSnapId = curInfo ? curInfo.snapshotId : '';
              const segUnchanged = curInfo ? curInfo.unchangedFrom : new Set();
              curView = await openItemFromState(segSnapId, segRows, segUnchanged, curRev, seg, undefined, undefined, { literalName: true, contentOnly: true });
              curInfo = wmGet(viewParsedInfo, curView);
              curRev = curInfo ? curInfo.revision : revisions.computer;
              const enteredRows = curInfo ? curInfo.rows : new Map();
              if (!finderWindowMatchesBase(enteredRows, seg, seg)) {
                const actualTitle = getMacWindowTitleFromRows(enteredRows);
                throw new Error('Finder did not enter destination folder ' + stringify(seg) + ' (window title: ' + stringify(actualTitle) + '); move aborted before pasting');
              }
            }
          } else {
            const listAppWindows = async rev => {
              if (revisions.computer !== rev) {
                throw new Error('Window observation expired; observe again');
              }
              const pending = c.list_windows({pid});
              const nextRev = revisions.computer;
              const res = await pending;
              if (revisions.computer !== nextRev) {
                throw new Error('Window observation expired; observe again');
              }
              const wins = res?.structuredContent?.windows || res?.windows || [];
              return { res, wins: Array.isArray(wins) ? wins : [], revision: nextRev };
            };
            const preGoRows = curInfo ? curInfo.rows : new Map();
            const preGoTitle = getMacWindowTitleFromRows(preGoRows);
            const preGoPath = getMacWindowPathFromRows(preGoRows);
            const preModalIds = new Set(extractModalWindowIds(curView));
            const preGoListed = await listAppWindows(curRev);
            curRev = preGoListed.revision;
            const preGoWindowIds = new Set(
              preGoListed.wins.map(w => Number(w?.window_id)).filter(n => Number.isSafeInteger(n) && n > 0),
            );
            curView = await dispatchRawChecked('hotkey', {pid, window_id, keys: ['cmd', 'shift', 'g'], strict_window: true}, curRev);
            curInfo = wmGet(viewParsedInfo, curView);
            curRev = curInfo ? curInfo.revision : revisions.computer;
            let goView = curView;
            let goWid = window_id;
            let goField = findFinderGoToFieldInRows(curInfo ? curInfo.rows : new Map());
            for (let attempt = 0; attempt < 3 && !goField; attempt++) {
              const modalCands = extractModalWindowIds(curView).filter(id => id !== window_id && !preModalIds.has(id));
              if (modalCands.length === 0) {
                if (revisions.computer !== curRev) {
                  throw new Error('Window observation expired; observe again');
                }
                const listedPending = c.list_windows({pid});
                const listedRev = revisions.computer;
                const listed = await listedPending;
                if (revisions.computer !== listedRev) {
                  throw new Error('Window observation expired; observe again');
                }
                curRev = listedRev;
                for (const mid of extractModalWindowIds(listed)) {
                  if (mid !== window_id && !preModalIds.has(mid) && !modalCands.includes(mid)) {
                    modalCands.push(mid);
                  }
                }
              }
              for (const mid of modalCands) {
                const probed = await observeCheckedWindow(mid, curRev, {full: true});
                curRev = probed.revision;
                const found = findFinderGoToFieldInRows(probed.info.rows);
                if (found) {
                  goView = probed.view;
                  goWid = mid;
                  goField = found;
                  break;
                }
              }
              if (!goField && attempt < 2) {
                await sleepMs(owner, 180);
                const refreshed = await observeCheckedWindow(window_id, curRev, {full: true, compact: wantCompact});
                curView = refreshed.view;
                curInfo = refreshed.info;
                curRev = refreshed.revision;
                goView = curView;
                goWid = window_id;
                goField = findFinderGoToFieldInRows(curInfo.rows);
              }
            }
            if (!goField) {
              throw new Error('Finder Go to Folder field (PathTextField) did not open; move aborted before pasting');
            }
            // Attached Finder GoToWindow sheets expose PathTextField inside the
            // parent window's AX tree while macOS creates a separate untitled CG
            // sheet window in front of it; bind strict keyboard calls to that
            // sheet window when present while keeping element_token calls on goWid.
            let goInputWid = goWid;
            if (goWid === window_id) {
              const postGoListed = await listAppWindows(curRev);
              curRev = postGoListed.revision;
              let bestSheet = null;
              for (const w of postGoListed.wins) {
                const wid = Number(w?.window_id);
                if (!Number.isSafeInteger(wid) || wid <= 0 || wid === window_id || preGoWindowIds.has(wid)) continue;
                if (w?.is_on_screen === false) continue;
                if (String(w?.title || '').trim() !== '') continue;
                const z = Number(w?.z_index ?? 0);
                if (!bestSheet || z > bestSheet.z) bestSheet = { wid, z };
              }
              if (bestSheet) {
                goInputWid = bestSheet.wid;
              }
            }
            const goInfo = wmGet(viewParsedInfo, goView);
            const goSnapId = goInfo ? goInfo.snapshotId : '';
            if (!goSnapId) {
              throw new Error('Finder Go to Folder snapshot_id unavailable; move aborted before pasting');
            }
            const goToken = goSnapId + ':' + goField.id;
            let setOk = false;
            if (revisions.computer !== curRev) {
              throw new Error('Window observation expired; observe again');
            }
            let setRev = curRev;
            try {
              const setPending = c.set_value({pid, window_id: goWid, element_token: goToken, value: dest.path});
              setRev = revisions.computer;
              const setRes = await setPending;
              if (revisions.computer !== setRev) {
                throw new Error('Window observation expired; observe again');
              }
              if (goWid === window_id) {
                goView = await hydrateView(setRes, setRev, null, true, true, false, wantCompact);
              }
              curRev = setRev;
              setOk = true;
            } catch (setErr) {
              if (revisions.computer !== setRev) {
                throw new Error('Window observation expired; observe again');
              }
              if (!shouldAttachAutoContext(setErr)) throw setErr;
              curRev = setRev;
            }
            if (!setOk) {
              const freshGo = await observeCheckedWindow(goWid, curRev, {full: true});
              curRev = freshGo.revision;
              const freshSnapId = freshGo.info.snapshotId || '';
              const freshField = findFinderGoToFieldInRows(freshGo.info.rows);
              if (!freshField || !freshSnapId) {
                throw new Error('Finder Go to Folder field disappeared before entering path; move aborted before pasting');
              }
              const freshTok = freshSnapId + ':' + freshField.id;
              const clickedGo = await dispatchRawChecked('click', {pid, window_id: goWid, element_token: freshTok}, curRev, goWid);
              curRev = goWid === window_id ? (wmGet(viewParsedInfo, clickedGo)?.revision ?? revisions.computer) : clickedGo.revision;
              const selAllGo = await dispatchRawChecked('hotkey', {pid, window_id: goInputWid, keys: ['cmd', 'a'], strict_window: true}, curRev, goInputWid);
              curRev = goInputWid === window_id ? (wmGet(viewParsedInfo, selAllGo)?.revision ?? revisions.computer) : selAllGo.revision;
              const typedGo = await dispatchRawChecked('type_text', {pid, window_id: goInputWid, text: dest.path, strict_window: true}, curRev, goInputWid);
              curRev = goInputWid === window_id ? (wmGet(viewParsedInfo, typedGo)?.revision ?? revisions.computer) : typedGo.revision;
            }
            for (let submitAttempt = 0; submitAttempt < 2; submitAttempt++) {
              if (revisions.computer !== curRev) {
                throw new Error('Window observation expired; observe again');
              }
              const retPending = c.press_key({pid, window_id: goInputWid, key: 'return', strict_window: true});
              const retRev = revisions.computer;
              await retPending;
              if (revisions.computer !== retRev) {
                throw new Error('Window observation expired; observe again');
              }
              curRev = retRev;
              await sleepMs(owner, 180);
              const postSubmit = await observeCheckedWindow(window_id, curRev, {full: true, compact: wantCompact});
              curView = postSubmit.view;
              curInfo = postSubmit.info;
              curRev = postSubmit.revision;
              const stillInSheet = Boolean(findFinderGoToFieldInRows(curInfo.rows));
              if (stillInSheet) continue;
              const stillModal = goWid !== window_id && extractModalWindowIds(curView).includes(goWid);
              if (!stillModal) break;
              // Re-inspect the modal live before allowing a second Return so an
              // overwrite/confirmation dialog replacing GoToWindow is never confirmed.
              const modalLive = await observeCheckedWindow(goWid, curRev, {full: true});
              curRev = modalLive.revision;
              if (!findFinderGoToFieldInRows(modalLive.info.rows)) {
                throw new Error('Finder modal window ' + goWid + ' changed after Go to Folder Return (PathTextField absent); move aborted before pasting');
              }
            }
            const postGoRows = curInfo ? curInfo.rows : new Map();
            const postGoModals = extractModalWindowIds(curView).filter(id => id !== window_id && !preModalIds.has(id));
            const goStillOpen =
              Boolean(findFinderGoToFieldInRows(postGoRows)) ||
              postGoModals.length > 0 ||
              hasModalOrSheetInRows(postGoRows);
            const postGoPath = getMacWindowPathFromRows(postGoRows);
            const pathVerified = postGoPath ? finderPathMatchesDestination(postGoPath, dest.path) : false;
            const pathMismatch = Boolean(postGoPath && !pathVerified);
            const sameBaseUnverified = !pathVerified && preGoTitle === dest.expectedBase;
            if (
              goStillOpen ||
              pathMismatch ||
              sameBaseUnverified ||
              (!pathVerified && !finderWindowMatchesBase(postGoRows, dest.expectedBase, dest.path))
            ) {
              const actualTitle = getMacWindowTitleFromRows(postGoRows);
              throw new Error('Finder did not confirm navigation to ' + stringify(dest.path) + ' (window title: ' + stringify(actualTitle) + '); move aborted before pasting');
            }
            if (preGoPath && postGoPath && normalizeComparePath(preGoPath) === normalizeComparePath(postGoPath) && !finderPathMatchesDestination(postGoPath, dest.path)) {
              throw new Error('Finder remained at ' + stringify(postGoPath) + ' instead of ' + stringify(dest.path) + '; move aborted before pasting');
            }
          }
          const itemPresentInDest = rowsMap => {
            if (!source.itemName) return true;
            const { items, hasContentView } = collectWindowItemEntries(rowsMap);
            const pool = hasContentView ? items.filter(it => it.inContentView) : items.filter(it => !it.inSidebar);
            return pool.some(it => it.label === source.itemName || it.subTexts.includes(source.itemName));
          };
          const prePasteRows = curInfo ? curInfo.rows : new Map();
          const existedBeforePaste = itemPresentInDest(prePasteRows);
          let prePasteWindowIds = null;
          if (existedBeforePaste) {
            if (revisions.computer !== curRev) {
              throw new Error('Window observation expired; observe again');
            }
            const preListPending = c.list_windows({pid});
            const preListRev = revisions.computer;
            const preListRes = await preListPending;
            if (revisions.computer !== preListRev) {
              throw new Error('Window observation expired; observe again');
            }
            curRev = preListRev;
            const preList = (preListRes?.structuredContent?.windows || preListRes?.windows || []);
            prePasteWindowIds = new Set(preList.map(w => Number(w.window_id)).filter(n => Number.isSafeInteger(n)));
          }
          const pasteArgs = {
            pid,
            window_id,
            keys: ['cmd', 'option', 'v'],
            strict_window: true,
            expected_pasteboard_change_count: copiedPbCount,
          };
          curView = await dispatchRawChecked('hotkey', pasteArgs, curRev);
          curInfo = wmGet(viewParsedInfo, curView);
          curRev = curInfo ? curInfo.revision : revisions.computer;
          let postRows = curInfo ? curInfo.rows : new Map();
          if (hasModalOrSheetInRows(postRows) || extractModalWindowIds(curView).some(id => id !== window_id)) {
            return curView;
          }
          const needCollisionSettle = existedBeforePaste;
          for (let wait = 0; wait < 2 && (needCollisionSettle || !itemPresentInDest(postRows)); wait++) {
            await sleepMs(owner, 200);
            if (revisions.computer !== curRev) {
              throw new Error('Window observation expired; observe again');
            }
            const settlePending = c.get_window_state({pid, window_id});
            const settleRev = revisions.computer;
            const settleRes = await settlePending;
            if (revisions.computer !== settleRev) {
              throw new Error('Window observation expired; observe again');
            }
            curView = await hydrateView(settleRes, settleRev, null, false, true, true, wantCompact);
            curInfo = wmGet(viewParsedInfo, curView);
            curRev = curInfo ? curInfo.revision : revisions.computer;
            postRows = curInfo ? curInfo.rows : new Map();
            if (hasModalOrSheetInRows(postRows) || extractModalWindowIds(curView).some(id => id !== window_id)) {
              return curView;
            }
            if (needCollisionSettle && prePasteWindowIds) {
              const postListPending = c.list_windows({pid});
              const postListRev = revisions.computer;
              const postListRes = await postListPending;
              if (revisions.computer !== postListRev) {
                throw new Error('Window observation expired; observe again');
              }
              curRev = postListRev;
              const postList = (postListRes?.structuredContent?.windows || postListRes?.windows || []);
              if (postList.some(w => Number.isSafeInteger(Number(w.window_id)) && !prePasteWindowIds.has(Number(w.window_id)))) {
                return curView;
              }
            }
          }
          if (existedBeforePaste && source.itemName) {
            throw new Error('Move collision outcome unconfirmed: destination already contained ' + stringify(source.itemName) + ' and no overwrite prompt appeared; inspect Finder windows before retrying');
          }
          if (!existedBeforePaste && source.itemName && !itemPresentInDest(postRows)) {
            throw new Error('Move could not be confirmed: ' + stringify(source.itemName) + ' did not appear in the destination Finder window; inspect v.text before retrying');
          }
          return curView;
        };
        const doubleClick = (roleOrIdx, nameOrOpts, maybeOpts) => send('double_click', () => buildPointerArgs(roleOrIdx, nameOrOpts, maybeOpts, false));
        const rightClick = (roleOrIdx, nameOrOpts, maybeOpts) => send('right_click', () => buildPointerArgs(roleOrIdx, nameOrOpts, maybeOpts, false));
        const viewObserve = obsOpts => observe({
          ...(obsOpts && typeof obsOpts === 'object' ? obsOpts : {}),
          compact: (obsOpts && typeof obsOpts === 'object' && typeof obsOpts.compact === 'boolean') ? obsOpts.compact : wantCompact,
        });
        const viewInvokeMenu = (pathOrObj, ...rest) => {
          if (platform !== 'darwin') {
            return Promise.reject(new Error('invokeMenu is only supported on macOS; use v.hotkey(...) or v.click(...) instead'));
          }
          return dispatchWindowCall('invoke_menu', () => ({
            pid,
            window_id,
            path: normalizeMenuPath(pathOrObj, rest),
          }), wantCompact);
        };
        const fullWindow = fullOpts => observe({
          ...(fullOpts && typeof fullOpts === 'object' ? fullOpts : {}),
          full: true,
          compact: (fullOpts && typeof fullOpts === 'object' && typeof fullOpts.compact === 'boolean') ? fullOpts.compact : false,
        });
        const viewObj = Object.freeze({
          ...result,
          pid,
          window_id,
          windowId: window_id,
          text,
          observe: viewObserve,
          full: fullWindow,
          screenshot,
          capture: screenshot,
          zoom: (() => {
            let cachedShotImgId = extractImageIDFromResult(result);
            let cachedLinuxBounds = null;
            const doViewZoom = async (rectOrTarget, opts) => {
              if (activeRevision !== revisions.computer) throw new Error('Window observation expired; observe again');
              const overlay = parseVisualOverlayOpts(opts, true);
              let rect = parseVisualRectArg(rectOrTarget);
              let resolvedToken = '';
              if (!rect) {
                if (platform === 'linux') {
                  throw new Error('Linux desktop zoom requires explicit {x, y, width, height} or [x, y, width, height]');
                }
                if (isRoleNameTuple(rectOrTarget)) {
                  resolvedToken = resolveWindowTarget(parsed.snapshotId, parsed.rows, rectOrTarget[0], rectOrTarget[1], parsed.unchangedFrom);
                } else if (rectOrTarget && typeof rectOrTarget === 'object' && !Array.isArray(rectOrTarget) && typeof rectOrTarget.role === 'string') {
                  resolvedToken = resolveWindowTarget(parsed.snapshotId, parsed.rows, rectOrTarget.role, rectOrTarget.name, parsed.unchangedFrom);
                } else if (isNumericIndex(rectOrTarget)) {
                  resolvedToken = resolveWindowTarget(parsed.snapshotId, parsed.rows, rectOrTarget, undefined, parsed.unchangedFrom);
                } else {
                  throw new Error('zoom requires {x, y, width, height}, [x, y, width, height], a numeric control index, or [role, name]');
                }
                if (!overlay.hasPadding) overlay.padding = 16;
              }
              if (!cachedShotImgId) {
                const shotResult = await c.get_window_state({pid, window_id, include_screenshot: true, include_accessibility_tree: false});
                if (activeRevision !== revisions.computer) throw new Error('Window observation expired; observe again');
                cachedShotImgId = extractImageIDFromResult(shotResult);
                if (rect && platform === 'linux') {
                  const revBefore = revisions.computer;
                  cachedLinuxBounds = await resolveLinuxWindowBounds(pid, window_id, shotResult);
                  if (activeRevision === revBefore && revisions.computer === revBefore + 1) {
                    activeRevision = revisions.computer;
                  }
                }
              } else if (rect && platform === 'linux' && !cachedLinuxBounds) {
                const revBefore = revisions.computer;
                cachedLinuxBounds = await resolveLinuxWindowBounds(pid, window_id, result);
                if (activeRevision === revBefore && revisions.computer === revBefore + 1) {
                  activeRevision = revisions.computer;
                }
              }
              let origin = null;
              if (rect && platform === 'linux') {
                const translated = translateLinuxWindowRect(rect, cachedLinuxBounds, true, window_id);
                rect = translated.crop;
                origin = translated.origin;
              }
              const extra = {};
              if (resolvedToken) extra.element_token = resolvedToken;
              if (origin) extra.window_origin = origin;
              const transformed = await runVisualTransform(cachedShotImgId, rect, overlay, desktopSurface, extra);
              const legend = textOf(transformed);
              return Object.freeze({
                ...viewObj,
                ...transformed,
                pid,
                window_id,
                windowId: window_id,
                content: transformed.content,
                text: legend ? legend + '\\n\\n' + text : text,
                zoom: doViewZoom,
              });
            };
            return doViewZoom;
          })(),
          bringToFront: viewBringToFront,
          bring_to_front: viewBringToFront,
          raiseToFront: viewBringToFront,
          invokeMenu: viewInvokeMenu,
          invoke_menu: viewInvokeMenu,
          click: (roleOrIdx, nameOrOpts, maybeOpts) => {
            const isCoord = Boolean(parseCoordTarget(roleOrIdx));
            const clickOpt =
              (maybeOpts && typeof maybeOpts === 'object' && !Array.isArray(maybeOpts))
                ? maybeOpts
                : ((nameOrOpts && typeof nameOrOpts === 'object' && !Array.isArray(nameOrOpts))
                  ? nameOrOpts
                  : (isCoord && roleOrIdx && typeof roleOrIdx === 'object' ? roleOrIdx : null));
            const wantDouble = Boolean(clickOpt && (clickOpt.doubleClick === true || clickOpt.double_click === true));
            if (wantDouble) {
              if (!isCoord && (parsed.linuxNative || isMacFinderWindowRows(parsed.rows))) {
                return openItemFromState(parsed.snapshotId, parsed.rows, parsed.unchangedFrom, activeRevision, roleOrIdx, nameOrOpts, maybeOpts, { allowVisual: true });
              }
              const wantVisual = clickOpt && clickOpt.visual !== undefined ? clickOpt.visual : undefined;
              if (wantVisual !== undefined && wantVisual !== 'always' && wantVisual !== 'if_changed') {
                return Promise.reject(new Error('Unsupported window visual mode; use always or if_changed'));
              }
              if (isCoord && parsed.linuxNative) {
                const coords = parseCoordTarget(roleOrIdx);
                return (async () => {
                  const first = await dispatchRawChecked('click', {x: coords.x, y: coords.y, button: 'left'}, activeRevision);
                  const firstRev = wmGet(viewParsedInfo, first)?.revision ?? revisions.computer;
                  const second = await dispatchRawChecked('click', {x: coords.x, y: coords.y, button: 'left'}, firstRev);
                  return applyVisualAfterAction(second, text, wantVisual);
                })();
              }
              if (wantVisual !== undefined) {
                const strippedOpt = {...clickOpt};
                delete strippedOpt.visual;
                const nextNameOrOpts = nameOrOpts === clickOpt ? strippedOpt : nameOrOpts;
                const nextMaybeOpts = maybeOpts === clickOpt ? strippedOpt : maybeOpts;
                const nextRoleOrIdx = roleOrIdx === clickOpt ? strippedOpt : roleOrIdx;
                return doubleClick(nextRoleOrIdx, nextNameOrOpts, nextMaybeOpts).then(v =>
                  applyVisualAfterAction(v, text, wantVisual),
                );
              }
              return doubleClick(roleOrIdx, nameOrOpts, maybeOpts);
            }
            if (parsed.linuxNative && !parseCoordTarget(roleOrIdx)) {
              return send('click_element', () => {
                const args = buildPointerArgs(roleOrIdx, nameOrOpts, maybeOpts);
                const tok = String(args.element_token || '');
                const idx = Number(tok.slice(tok.indexOf(':') + 1));
                return {element: idx};
              });
            }
            return send('click', () => buildPointerArgs(roleOrIdx, nameOrOpts, maybeOpts));
          },
          clickAt: (x, y, maybeOpts) => {
            if (platform === 'linux') {
              return Promise.reject(new Error('Window-relative clickAt(x, y) is not supported on Linux desktop views because Linux pointer coordinates are screen-relative; use v.click(role, name), v.click(index), or ui.computer.click({x, y}) with full-screen coordinates'));
            }
            return viewObj.click({x, y}, maybeOpts);
          },
          doubleClick,
          double_click: doubleClick,
          openItem,
          open_item: openItem,
          moveItem,
          move_item: moveItem,
          rightClick,
          right_click: rightClick,
          clickMany,
          saveSheet: (targetPath, saveOpts) => {
            const appH = appHandlesByPID.get(pid);
            if (appH) return appH.saveSheet(targetPath, saveOpts);
            return Promise.reject(new Error('saveSheet requires an app handle: call const app = await ui.app(name); await app.saveSheet(path, opts)'));
          },
          save_sheet: (targetPath, saveOpts) => {
            const appH = appHandlesByPID.get(pid);
            if (appH) return appH.saveSheet(targetPath, saveOpts);
            return Promise.reject(new Error('saveSheet requires an app handle: call const app = await ui.app(name); await app.saveSheet(path, opts)'));
          },
          openSheet: (targetPath, openOpts) => {
            const appH = appHandlesByPID.get(pid);
            if (appH) return appH.openSheet(targetPath, openOpts);
            return Promise.reject(new Error('openSheet requires an app handle: call const app = await ui.app(name); await app.openSheet(path, opts)'));
          },
          open_sheet: (targetPath, openOpts) => {
            const appH = appHandlesByPID.get(pid);
            if (appH) return appH.openSheet(targetPath, openOpts);
            return Promise.reject(new Error('openSheet requires an app handle: call const app = await ui.app(name); await app.openSheet(path, opts)'));
          },
          type: (roleOrIdx, nameOrValue, maybeValue) => {
            if (nameOrValue === undefined && maybeValue === undefined && typeof roleOrIdx === 'string') {
              return sendKey('type_text', () => ({pid, window_id, text: roleOrIdx}));
            }
            const typeIntoTarget = async (token, rawText) => {
              if (parsed.linuxNative) {
                if (activeRevision !== revisions.computer) throw new Error('Window observation expired; observe again');
                const idx = Number(token.slice(token.indexOf(':') + 1));
                invalidateDeliveredCache();
                await c.click_element({element: idx});
                const typedResult = await c.type_text({pid, window_id, text: String(rawText)});
                return hydrateView(typedResult, revisions.computer, null, true, true, false, wantCompact);
              }
              return send('type_text', () => ({pid, window_id, element_token: token, text: String(rawText)}));
            };
            if (
              maybeValue === undefined &&
              roleOrIdx &&
              typeof roleOrIdx === 'object' &&
              !Array.isArray(roleOrIdx) &&
              typeof roleOrIdx.element_token === 'string'
            ) {
              assertBoundWindowTarget(roleOrIdx);
              const rawText = nameOrValue !== undefined ? nameOrValue : roleOrIdx.text;
              if (rawText === undefined) return Promise.reject(new Error('type requires text'));
              try {
                return typeIntoTarget(resolveWindowTarget(parsed.snapshotId, parsed.rows, roleOrIdx.element_token, undefined, parsed.unchangedFrom), rawText);
              } catch (err) {
                return Promise.reject(err);
              }
            }
            if (
              maybeValue === undefined &&
              roleOrIdx &&
              typeof roleOrIdx === 'object' &&
              !Array.isArray(roleOrIdx) &&
              typeof roleOrIdx.role !== 'string'
            ) {
              const hasWindowFields = 'pid' in roleOrIdx || 'window_id' in roleOrIdx || 'windowId' in roleOrIdx;
              if (nameOrValue === undefined && typeof roleOrIdx.text === 'string') {
                return sendKey('type_text', () => {
                  assertBoundWindowTarget(roleOrIdx);
                  return {pid, window_id, text: roleOrIdx.text};
                });
              }
              if (hasWindowFields) {
                return sendKey('type_text', () => {
                  if (nameOrValue === undefined) throw new Error('type requires text');
                  assertBoundWindowTarget(roleOrIdx);
                  return {pid, window_id, text: String(nameOrValue)};
                });
              }
            }
            try {
              let token;
              let rawText;
              if (isRoleNameTuple(roleOrIdx) && maybeValue === undefined) {
                if (nameOrValue === undefined) throw new Error('type requires text');
                token = resolveWindowTarget(parsed.snapshotId, parsed.rows, roleOrIdx[0], roleOrIdx[1], parsed.unchangedFrom);
                rawText = nameOrValue;
              } else if (maybeValue === undefined && roleOrIdx && typeof roleOrIdx === 'object' && !Array.isArray(roleOrIdx) && typeof roleOrIdx.role === 'string') {
                assertBoundWindowTarget(roleOrIdx);
                rawText = nameOrValue !== undefined ? nameOrValue : roleOrIdx.text;
                if (rawText === undefined) throw new Error('type requires text');
                token = resolveWindowTarget(parsed.snapshotId, parsed.rows, roleOrIdx.role, roleOrIdx.name, parsed.unchangedFrom);
              } else if (maybeValue === undefined && (isNumericIndex(roleOrIdx) || isExplicitWindowToken(roleOrIdx))) {
                if (nameOrValue === undefined) throw new Error('type requires text');
                token = resolveWindowTarget(parsed.snapshotId, parsed.rows, roleOrIdx, undefined, parsed.unchangedFrom);
                rawText = nameOrValue;
              } else {
                if (maybeValue === undefined) throw new Error('type requires text');
                token = resolveWindowTarget(parsed.snapshotId, parsed.rows, roleOrIdx, nameOrValue, parsed.unchangedFrom);
                rawText = maybeValue;
              }
              return typeIntoTarget(token, rawText);
            } catch (err) {
              return Promise.reject(err);
            }
          },
          setValue: (roleOrIdx, nameOrValue, maybeValue) => send('set_value', () => {
            let token;
            let val;
            if (isRoleNameTuple(roleOrIdx) && maybeValue === undefined) {
              token = resolveWindowTarget(parsed.snapshotId, parsed.rows, roleOrIdx[0], roleOrIdx[1], parsed.unchangedFrom);
              val = nameOrValue;
            } else if (maybeValue === undefined && (isNumericIndex(roleOrIdx) || isExplicitWindowToken(roleOrIdx))) {
              token = resolveWindowTarget(parsed.snapshotId, parsed.rows, roleOrIdx, undefined, parsed.unchangedFrom);
              val = nameOrValue;
            } else {
              token = resolveWindowTarget(parsed.snapshotId, parsed.rows, roleOrIdx, nameOrValue, parsed.unchangedFrom);
              val = maybeValue;
            }
            if (parsed.linuxNative) {
              const idx = Number(token.slice(token.indexOf(':') + 1));
              return {element: idx, value: String(val ?? '')};
            }
            return {pid, window_id, element_token: token, value: val};
          }),
          paste: async text => {
            const payload = String(text);
            if (parsed.linuxNative) {
              invalidateDeliveredCache();
              const typedResult = await c.type_text({pid, window_id, text: payload});
              return hydrateView(typedResult, revisions.computer, null, true, true, false, wantCompact);
            }
            let previous = null;
            let canPreserveClipboard = false;
            try {
              const prior = await c.clipboard_read({});
              const sc = prior && typeof prior.structuredContent === 'object' ? prior.structuredContent : null;
              // Only use clipboard_write + paste hotkey when clipboard_read
              // confirms plain text (or an explicitly empty clipboard with
              // is_text: true or types: []) that we can faithfully restore;
              // otherwise fall back to type_text so non-text (image/file)
              // clipboards are never clobbered.
              if (
                sc &&
                typeof sc.text === 'string' &&
                sc.has_image !== true &&
                sc.is_text !== false &&
                (sc.text.length > 0 || sc.is_text === true || (Array.isArray(sc.types) && sc.types.length === 0))
              ) {
                previous = sc.text;
                canPreserveClipboard = true;
              }
            } catch {
              canPreserveClipboard = false;
            }
            invalidateDeliveredCache();
            if (!canPreserveClipboard) {
              const typedOutcome = await callKeyWithSheetFallback('type_text', {pid, window_id, text: payload});
              return hydrateView(typedOutcome.res, typedOutcome.revision, null, true, true, false, wantCompact);
            }
            let pastedOutcome;
            let restoreCalls = 0;
            try {
              await c.clipboard_write({text: payload});
              pastedOutcome = await callKeyWithSheetFallback('hotkey', {pid, window_id, keys: [pasteModifier, 'v']});
            } finally {
              if (previous !== null) {
                try {
                  restoreCalls++;
                  const current = await c.clipboard_read({});
                  if (current?.structuredContent?.text === payload) {
                    restoreCalls++;
                    await c.clipboard_write({text: previous});
                  }
                } catch {}
              }
            }
            const effectiveRev = revisions.computer === pastedOutcome.revision + restoreCalls
              ? revisions.computer
              : pastedOutcome.revision;
            return hydrateView(pastedOutcome.res, effectiveRev, null, true, true, false, wantCompact);
          },
          press: (keyOrObj, ...rest) => {
            if (
              rest.length >= 1 &&
              !Array.isArray(rest[0]) &&
              (typeof keyOrObj === 'number' ||
                isExplicitWindowToken(keyOrObj) ||
                (typeof keyOrObj === 'string' && /^\\d+$/.test(keyOrObj) && rest[0] && typeof rest[0] === 'object' && (typeof rest[0].key === 'string' || Array.isArray(rest[0].keys))) ||
                (keyOrObj && typeof keyOrObj === 'object' && !Array.isArray(keyOrObj) && keyOrObj.key === undefined && keyOrObj.keys === undefined))
            ) {
              assertBoundWindowTarget(keyOrObj);
              keyOrObj = rest.shift();
            }
            const invalidKeyErr = () => new Error("press requires a key string like v.press('return') or v.press('" + pasteModifier + "+a')");
            if (Array.isArray(keyOrObj)) {
              const optsObj = rest.length === 1 && rest[0] && typeof rest[0] === 'object' && !Array.isArray(rest[0]) ? rest[0] : null;
              const repeatCount = parseRepeatCount(optsObj ? (optsObj.n !== undefined ? optsObj.n : optsObj.repeat) : 1);
              const keys = normalizeDesktopChord(keyOrObj);
              if (!keys.length || keys.some(k => !k)) throw invalidKeyErr();
              return runRepeatedKey('hotkey', {pid, window_id, keys}, repeatCount);
            }
            if (typeof keyOrObj === 'string' && rest.length === 1 && rest[0] && typeof rest[0] === 'object' && !Array.isArray(rest[0])) {
              keyOrObj = {...rest[0], key: keyOrObj};
              rest = [];
            }
            if (keyOrObj && typeof keyOrObj === 'object' && !Array.isArray(keyOrObj)) {
              assertBoundWindowTarget(keyOrObj);
              const repeatCount = parseRepeatCount(keyOrObj.n !== undefined ? keyOrObj.n : keyOrObj.repeat);
              if (Array.isArray(keyOrObj.keys)) {
                const keys = normalizeDesktopChord(keyOrObj.keys);
                if (!keys.length || keys.some(k => !k)) throw invalidKeyErr();
                return runRepeatedKey('hotkey', {pid, window_id, keys}, repeatCount);
              }
              if (typeof keyOrObj.key !== 'string' || (keyOrObj.key !== ' ' && !keyOrObj.key.trim())) {
                throw invalidKeyErr();
              }
              const parts = keyOrObj.key === ' ' ? ['space'] : splitKeyCombo(keyOrObj.key);
              const mods = Array.isArray(keyOrObj.modifiers) ? keyOrObj.modifiers.filter(m => typeof m === 'string' && m.trim()) : [];
              if (parts.length >= 2) {
                const keys = normalizeDesktopChord([...mods, ...parts]);
                if (!keys.length || keys.some(k => !k)) throw invalidKeyErr();
                return runRepeatedKey('hotkey', {pid, window_id, keys}, repeatCount);
              }
              if (mods.length > 0) {
                const normMods = normalizeDesktopChord(mods);
                const normKey = normalizeDesktopKey(parts[0], true);
                if (!normKey || normMods.some(m => !m)) throw invalidKeyErr();
                return runRepeatedKey('press_key', {pid, window_id, key: normKey, modifiers: normMods}, repeatCount);
              }
              const normKey = normalizeDesktopKey(parts[0], false);
              if (!normKey) throw invalidKeyErr();
              return runRepeatedKey('press_key', {pid, window_id, key: normKey}, repeatCount);
            }
            if (rest.length === 1 && Array.isArray(rest[0])) {
              if (typeof keyOrObj !== 'string') throw invalidKeyErr();
              const normKey = normalizeDesktopKey(keyOrObj, true);
              const normMods = normalizeDesktopChord(rest[0]);
              if (!normKey || normMods.some(m => !m)) throw invalidKeyErr();
              return sendKey('press_key', () => ({pid, window_id, key: normKey, modifiers: normMods}));
            }
            if (rest.length >= 1 && typeof keyOrObj === 'string' && rest.every(x => typeof x === 'string')) {
              const keys = normalizeDesktopChord([keyOrObj, ...rest]);
              if (!keys.length || keys.some(k => !k)) throw invalidKeyErr();
              return sendKey('hotkey', () => ({pid, window_id, keys}));
            }
            if (typeof keyOrObj !== 'string') throw invalidKeyErr();
            if (keyOrObj.includes('+')) {
              const parts = splitKeyCombo(keyOrObj);
              if (parts.length >= 2) {
                const keys = normalizeDesktopChord(parts);
                if (!keys.length || keys.some(k => !k)) throw invalidKeyErr();
                return sendKey('hotkey', () => ({pid, window_id, keys}));
              }
            }
            const normKey = normalizeDesktopKey(keyOrObj, false);
            if (!normKey) throw invalidKeyErr();
            return sendKey('press_key', () => ({pid, window_id, key: normKey}));
          },
          hotkey: (...args) => sendKey('hotkey', () => ({
            pid,
            window_id,
            keys: parseDesktopHotkeyKeys(args, assertBoundWindowTarget),
          })),
          scroll: (dirOrOpts = 'down', amt = 5) => dispatchWindowCall('scroll', () => {
            if (dirOrOpts && typeof dirOrOpts === 'object') assertBoundWindowTarget(dirOrOpts);
            const { direction, amount, element_token } = parseScrollArgs(dirOrOpts, amt);
            if (parsed.linuxNative) {
              return {direction, steps: amount};
            }
            const args = {pid, window_id, direction, amount};
            if (element_token) args.element_token = element_token;
            return args;
          }, wantCompact),
          waitFor: (target, opts) => runWaitFor(viewObj, viewObserve, target, opts, 'desktop', ui, () => {
            if (activeRevision !== revisions.computer) throw new Error('Window observation expired; observe again');
          }, true),
          wait_for: (target, opts) => runWaitFor(viewObj, viewObserve, target, opts, 'desktop', ui, () => {
            if (activeRevision !== revisions.computer) throw new Error('Window observation expired; observe again');
          }, true),
          expect: (target, opts) => runExpect(viewObj, observe, target, opts, 'desktop', ui, () => {
            if (activeRevision !== revisions.computer) throw new Error('Window observation expired; observe again');
          }, true),
        });
        const hasTreeText = Boolean(state);
        const parsedHasRows = parsed.hasRows !== undefined ? Boolean(parsed.hasRows) : Boolean(parsed.rows && parsed.rows.size > 0);
        const resolveParsedRows = typeof parsed.getRows === 'function' ? parsed.getRows : () => parsed.rows;
        const emptyTree = Boolean(state && isEmptyDesktopTree(state.text, parsedHasRows));
        const winFullText = parsed.fullText ? (parsed.fullText + notesSuffix) : text;
        wmSet(viewParsedInfo, viewObj, {
          snapshotId: parsed.snapshotId,
          hasRows: parsedHasRows,
          get rows() { return resolveParsedRows(); },
          reindexed: Boolean(parsed.reindexed),
          linuxNative: Boolean(parsed.linuxNative),
          unchangedFrom: parsed.unchangedFrom,
          fullText: winFullText,
          revision: activeRevision,
          hasTreeText,
          emptyTree,
        });
        const isPartial = Boolean(
          isFiltered ||
          parsed.reindexed ||
          parsed.baselineMismatch ||
          (!parsed.linuxNative && hasTreeText && !parsed.fullText),
        );
        const partialReason = isFiltered
          ? 'filtered window view'
          : (parsed.reindexed ? 'reindexed diff view' : (isPartial ? 'partial window view' : ''));
        let cachedTruncatedReason;
        let cachedLiveURL;
        wmSet(viewDriverFlags, viewObj, Object.freeze({
          botWall: Boolean(result?._meta?.bot_wall?.detected),
          windowClosed: result?._meta?.window_closed === true,
          otherSpace: result?._meta?.window_other_space === true,
          offscreen: result?._meta?.window_offscreen === true,
          degradedReason:
            (typeof result?._meta?.degraded_reason === 'string' && result._meta.degraded_reason.trim()) ||
            (typeof result?.structuredContent?.degraded_reason === 'string' && result.structuredContent.degraded_reason.trim()) ||
            '',
          windowTreeEmpty: result?._meta?.window_tree_empty === true,
          partial: isPartial,
          partialReason,
          get truncatedReason() {
            if (cachedTruncatedReason === undefined) cachedTruncatedReason = detectTruncatedOrOmittedTree(result, winFullText);
            return cachedTruncatedReason;
          },
          getRevision: () => activeRevision,
          get liveURL() {
            if (cachedLiveURL === undefined) cachedLiveURL = extractLiveDesktopURL(result, winFullText, resolveParsedRows());
            return cachedLiveURL;
          },
          liveTitle: typeof result?.structuredContent?.title === 'string' ? result.structuredContent.title.trim() : '',
        }));
        if (text !== wireText && parsed.priorDelivered === true) {
          wmSet(viewWireText, viewObj, { text: wireText, partText: state ? state.text : wireText, rawPartText: state ? state.text : '' });
        } else if (wantCompact) {
          if (!parsed.expandedText && wmHas(rawReplyCompact, result)) {
            const info = wmGet(rawReplyCompact, result);
            wmSet(viewCompactWire, viewObj, {
              text: info.partText + notesSuffix,
              partText: info.partText,
              rawPartIndex: typeof info.rawPartIndex === 'number' ? info.rawPartIndex : -1,
              rawPartText: info.rawPartText || '',
            });
          } else if (parsed.expandedText && parsed.compactExpandedText) {
            wmSet(viewCompactWire, viewObj, {
              text: parsed.compactExpandedText + notesSuffix,
              partText: parsed.compactExpandedText,
              rawPartText: state ? state.text : '',
            });
          }
        }
        return viewObj;
      };
      const unread = () => { throw new Error('Read the window first: let v = await ui.window(pid, window_id).observe()'); };
      const dispatchCoordClick = (x, y, maybeOpts) => {
        if (typeof x !== 'number' || !Number.isFinite(x) || x < 0 || typeof y !== 'number' || !Number.isFinite(y) || y < 0) {
          return Promise.reject(new Error('click({x, y}) requires finite non-negative numbers x and y'));
        }
        const optSource = maybeOpts && typeof maybeOpts === 'object' && !Array.isArray(maybeOpts) ? maybeOpts : {};
        const {visual, delivery_mode} = optSource;
        if (visual !== undefined && visual !== 'always' && visual !== 'if_changed') {
          return Promise.reject(new Error('Unsupported window visual mode; use always or if_changed'));
        }
        if (delivery_mode !== undefined && delivery_mode !== 'background' && delivery_mode !== 'foreground') {
          return Promise.reject(new Error('Unsupported window delivery_mode; use background or foreground'));
        }
        return dispatchWindowCall('click', () => {
          const args = {pid, window_id, x, y};
          if (visual !== undefined) args.visual = visual;
          if (delivery_mode !== undefined) args.delivery_mode = delivery_mode;
          return args;
        });
      };
      const winHandle = Object.freeze({
        pid,
        window_id,
        windowId: window_id,
        observe,
        full: fullOpts => observe({ ...(fullOpts && typeof fullOpts === 'object' ? fullOpts : {}), full: true, compact: (fullOpts && typeof fullOpts === 'object' && typeof fullOpts.compact === 'boolean') ? fullOpts.compact : false }),
        waitFor: async (target, opts) => { parseWaitForTarget(target); return runWaitFor(await observe({ full: true, screenshot: false, wait_poll: true }), observe, target, opts, 'desktop', ui, null, true); },
        wait_for: async (target, opts) => { parseWaitForTarget(target); return runWaitFor(await observe({ full: true, screenshot: false, wait_poll: true }), observe, target, opts, 'desktop', ui, null, true); },
        expect: async (target, opts) => {
          parseExpectTarget(target);
          parseExpectOpts(opts);
          if (next + 1 > maxCalls) return failExpectCallBudget(target, opts);
          return runExpect(await observe({ full: true, screenshot: false, wait_poll: true }), observe, target, opts, 'desktop', ui, null, true, 1);
        },
        screenshot,
        capture: screenshot,
        zoom: handleZoom,
        bringToFront,
        bring_to_front: bringToFront,
        raiseToFront: bringToFront,
        invokeMenu,
        invoke_menu: invokeMenu,
        get text() { return unread(); },
        get click() { return unread(); },
        get clickAt() { return unread(); },
        get doubleClick() { return unread(); },
        get double_click() { return unread(); },
        get openItem() { return unread(); },
        get open_item() { return unread(); },
        get moveItem() { return unread(); },
        get move_item() { return unread(); },
        get rightClick() { return unread(); },
        get right_click() { return unread(); },
        get clickMany() { return unread(); },
        get type() { return unread(); },
        get setValue() { return unread(); },
        get paste() { return unread(); },
        get press() { return unread(); },
        get hotkey() { return unread(); },
      });
      windowCoordClickDispatch.set(winHandle, dispatchCoordClick);
      return winHandle;
    },
    async app(nameOrBundle, opts) {
      if (typeof nameOrBundle !== 'string' || !nameOrBundle.trim()) {
        throw new Error('ui.app requires a non-empty app name or bundle_id');
      }
      const ui = this;
      const target = nameOrBundle.trim();
      const targetLower = target.toLowerCase();
      const options = opts && typeof opts === 'object' ? opts : {};
      const isBundleId = /^[A-Za-z0-9-]+(?:\\.[A-Za-z0-9-]+){2,}$/.test(target);
      const hasWindowSnapshot = (res, wid) => {
        if (!res || !Array.isArray(res.content) || !(wid > 0)) return false;
        const head = 'window_id=' + wid + ' ';
        return res.content.some(part => part.type === 'text' && typeof part.text === 'string' && part.text.startsWith(head) && /\\bsnapshot_id=s[0-9a-f]+\\b/.test(part.text));
      };
      const windowArea = w => {
        const b = w && typeof w.bounds === 'object' && w.bounds ? w.bounds : null;
        const width = Number(b?.width ?? b?.w ?? 0);
        const height = Number(b?.height ?? b?.h ?? 0);
        return width > 0 && height > 0 ? width * height : 0;
      };
      const isTinyWindow = w => {
        const b = w && typeof w.bounds === 'object' && w.bounds ? w.bounds : null;
        if (!b) return false;
        const width = Number(b.width ?? b.w ?? 0);
        const height = Number(b.height ?? b.h ?? 0);
        return (width > 0 || height > 0) && (width <= 40 || height <= 40);
      };
      const windowVisibilityScore = w => {
        if (!w || typeof w !== 'object') return 0;
        if (w.is_on_screen !== false && w.on_screen !== false) return 2;
        if (w.on_current_space === false && w.minimized !== true) return 1;
        return 0;
      };
      const sortBestWindow = list => {
        if (!Array.isArray(list) || !list.length) return null;
        const sorted = [...list].sort((a, b) => {
          const aVis = windowVisibilityScore(a);
          const bVis = windowVisibilityScore(b);
          if (aVis !== bVis) return bVis - aVis;
          const aTiny = isTinyWindow(a) ? 1 : 0;
          const bTiny = isTinyWindow(b) ? 1 : 0;
          if (aTiny !== bTiny) return aTiny - bTiny;
          const aElevated = (Number(a.layer) || 0) > 0 ? 1 : 0;
          const bElevated = (Number(b.layer) || 0) > 0 ? 1 : 0;
          if (aElevated !== bElevated) return aElevated - bElevated;
          const aPlaceholder = String(a.title || '').trim() === 'Window' && windowArea(a) > 0 && windowArea(a) < 10000 ? 1 : 0;
          const bPlaceholder = String(b.title || '').trim() === 'Window' && windowArea(b) > 0 && windowArea(b) < 10000 ? 1 : 0;
          if (aPlaceholder !== bPlaceholder) return aPlaceholder - bPlaceholder;
          return (Number(b.z_index) || 0) - (Number(a.z_index) || 0);
        });
        return sorted[0] || null;
      };
      const genericWrapperHosts = new Set([
        'applicationframehost',
        'powershell',
        'pwsh',
        'python',
        'python3',
        'pythonw',
        'javaw',
        'java',
        'wscript',
        'cscript',
        'mshta',
      ]);
      const normalizeAppName = value => String(value || '').trim().toLowerCase().replace(/\\.(?:app|exe)$/i, '').replace(/[\\s_-]+/g, '');
      const targetNorm = normalizeAppName(target);
      const matchAppWindow = list => {
        if (!Array.isArray(list)) return null;
        const exact = list.filter(w => {
          const appName = String(w.app_name || '').trim().toLowerCase();
          if (!appName) return false;
          return appName === targetLower || (targetNorm.length >= 2 && normalizeAppName(appName) === targetNorm);
        });
        if (exact.length) return sortBestWindow(exact);
        const partial = list.filter(w => {
          const appName = String(w.app_name || '').trim().toLowerCase();
          if (!appName) return false;
          if (appName.includes(targetLower)) return true;
          return targetNorm.length >= 2 && normalizeAppName(appName).includes(targetNorm);
        });
        if (partial.length) return sortBestWindow(partial);
        // Only fall back to window titles when app_name misses:
        // - Exact title match on all OSes (never hijacks e.g. VS Code "notes.md — repo").
        // - Trailing " - <app>" / " — <app>" title segment match on non-Darwin for
        //   localized Windows/Linux app titles (e.g. "file.png - Paint").
        // - Substring title match on non-Darwin ONLY for generic wrapper hosts
        //   (e.g. WinForms powershell.exe, UWP ApplicationFrameHost, GTK python3).
        const titleExact = list.filter(w => {
          const title = String(w.title || '').trim().toLowerCase();
          if (!title) return false;
          return title === targetLower || (targetNorm.length >= 2 && normalizeAppName(title) === targetNorm);
        });
        if (titleExact.length) return sortBestWindow(titleExact);
        const titleSuffixExcludedApps = new Set([
          'chrome', 'googlechrome', 'msedge', 'chromium', 'chromiumbrowser', 'firefox', 'brave', 'vivaldi', 'opera', 'safari', 'arc', 'helium',
          'windowsterminal', 'cmd', 'conhost', 'powershell', 'pwsh',
          'gnometerminal', 'gnometerminalserver', 'konsole', 'alacritty', 'kitty', 'wezterm', 'xterm', 'xfce4terminal', 'tilix', 'terminator', 'foot', 'urxvt', 'st',
          'code', 'codeinsiders', 'cursor', 'windsurf', 'codium', 'vscodium', 'idea64', 'pycharm64', 'webstorm64', 'goland64', 'clion64', 'rider64',
          'explorer', 'nautilus', 'thunar', 'dolphin',
        ]);
        if (!isDarwin) {
          if (targetNorm.length >= 2) {
            const titleSuffix = list.filter(w => {
              if (titleSuffixExcludedApps.has(normalizeAppName(w.app_name))) return false;
              const title = String(w.title || '').trim().toLowerCase();
              if (!title) return false;
              const sep = /\\s+[-\\u2013\\u2014]\\s+/g;
              let lastEnd = -1;
              for (let m; (m = sep.exec(title)) !== null;) lastEnd = m.index + m[0].length;
              if (lastEnd < 0 || lastEnd >= title.length) return false;
              const suffix = title.slice(lastEnd).trim();
              if (!suffix) return false;
              return suffix === targetLower || normalizeAppName(suffix) === targetNorm;
            });
            if (titleSuffix.length) return sortBestWindow(titleSuffix);
          }
          const titlePartial = list.filter(w => {
            if (!genericWrapperHosts.has(normalizeAppName(w.app_name))) return false;
            const title = String(w.title || '').trim().toLowerCase();
            if (!title) return false;
            if (title.includes(targetLower)) return true;
            return targetNorm.length >= 2 && normalizeAppName(title).includes(targetNorm);
          });
          if (titlePartial.length) return sortBestWindow(titlePartial);
        }
        return null;
      };
      let pid = 0;
      let currentWindowId = 0;
      let modalWindowId = 0;
      let pendingModalWindowId = 0;
      let windowResolvedFresh = false;
      let fromCache = false;
      let knownSiblingWindows = [];
      const captureSiblingWindows = (winsList, ownerPid) => {
        if (!Array.isArray(winsList) || !(ownerPid > 0)) return;
        const seen = new Set();
        const out = [];
        for (const w of winsList) {
          if (!w || Number(w.pid) !== ownerPid) continue;
          if (w.minimized === true) continue;
          const otherSpace = w.on_current_space === false;
          if ((w.is_on_screen === false || w.on_screen === false) && !otherSpace) continue;
          const wid = Number(w.window_id);
          if (!Number.isSafeInteger(wid) || wid <= 0 || seen.has(wid)) continue;
          seen.add(wid);
          out.push({
            window_id: wid,
            title: typeof w.title === 'string' ? w.title.trim() : '',
            otherSpace,
          });
        }
        if (out.length > 0) knownSiblingWindows = out;
      };
      const hasUrls = Array.isArray(options.urls) && options.urls.length > 0;
      const saveAppCache = () => {
        if (!hasUrls && pid > 0 && currentWindowId > 0) {
          appHandleCache.set(targetLower, {pid, windowId: currentWindowId, modalWindowId, pendingModalWindowId});
        }
      };
      const discoverApp = async () => {
        pid = 0;
        currentWindowId = 0;
        modalWindowId = 0;
        pendingModalWindowId = 0;
        knownSiblingWindows = [];
        if (!hasUrls && !isBundleId) {
          let listed = await c.list_windows({app: target});
          let found = sortBestWindow(listed?.structuredContent?.windows);
          if (!found) {
            listed = await c.list_windows({});
            found = matchAppWindow(listed?.structuredContent?.windows);
          }
          if (found && Number.isSafeInteger(found.pid) && found.pid > 0) {
            pid = found.pid;
            currentWindowId = Number(found.window_id) || 0;
            captureSiblingWindows(listed?.structuredContent?.windows, pid);
            const detected = extractModalWindowId(listed);
            if (detected > 0) {
              modalWindowId = detected;
              if (detected !== currentWindowId) pendingModalWindowId = detected;
            }
          }
        }
        if (!pid) {
          let launched;
          if (platform === 'linux' && !hasUrls && !isBundleId) {
            const opened = await c.open_application({application: target});
            let openMeta = opened?.structuredContent && typeof opened.structuredContent === 'object' ? opened.structuredContent : null;
            if (!openMeta || !(Number.isSafeInteger(openMeta.pid) && openMeta.pid > 0)) {
              const firstText = Array.isArray(opened?.content) ? opened.content.find(p => p && p.type === 'text' && typeof p.text === 'string')?.text : '';
              if (firstText && firstText.trim().startsWith('{')) {
                try { openMeta = parse(firstText); } catch {}
              }
            }
            if (openMeta && Number.isSafeInteger(openMeta.pid) && openMeta.pid > 0) {
              pid = openMeta.pid;
              currentWindowId = Number(openMeta.window_id) || 0;
            }
            if (!pid) {
              const listed = await c.list_windows({});
              const found = matchAppWindow(listed?.structuredContent?.windows);
              if (found && Number.isSafeInteger(found.pid) && found.pid > 0) {
                pid = found.pid;
                currentWindowId = Number(found.window_id) || 0;
              }
            }
          } else {
            const launchArgs = isBundleId ? {bundle_id: target} : {name: target};
            if (hasUrls) launchArgs.urls = options.urls;
            launched = await c.launch_app(launchArgs);
          }
          const sc = launched?.structuredContent;
          if (!pid && sc && Number.isSafeInteger(sc.pid) && sc.pid > 0) {
            pid = sc.pid;
            const win = sortBestWindow(sc.windows);
            currentWindowId = Number(win?.window_id) || 0;
          }
          if (!pid) throw new Error('Could not resolve running pid for app ' + stringify(target));
        }
        windowResolvedFresh = currentWindowId > 0;
        fromCache = false;
        saveAppCache();
      };
      if (hasUrls) {
        appHandleCache.delete(targetLower);
      }
      const cachedHandle = !hasUrls ? appHandleCache.get(targetLower) : null;
      if (cachedHandle && Number.isSafeInteger(cachedHandle.pid) && cachedHandle.pid > 0 && Number.isSafeInteger(cachedHandle.windowId) && cachedHandle.windowId > 0) {
        pid = cachedHandle.pid;
        currentWindowId = cachedHandle.windowId;
        modalWindowId = Number(cachedHandle.modalWindowId) || 0;
        pendingModalWindowId = Number(cachedHandle.pendingModalWindowId) || 0;
        windowResolvedFresh = true;
        fromCache = true;
      } else {
        await discoverApp();
      }
      let lastView = null;
      let lastRevision = -1;
      let coordObservation = null;
      const resolveWindow = async (preferredWindowId) => {
        if (Number.isSafeInteger(preferredWindowId) && preferredWindowId > 0) {
          currentWindowId = preferredWindowId;
          pendingModalWindowId = 0;
          windowResolvedFresh = false;
          saveAppCache();
          return currentWindowId;
        }
        const pivoted = pid > 0 ? pidAutoPivotWindow.get(pid) : null;
        if (pivoted && pivoted.windowId > 0 && pivoted.windowId !== currentWindowId) {
          pidAutoPivotWindow.delete(pid);
          currentWindowId = pivoted.windowId;
          modalWindowId = 0;
          pendingModalWindowId = 0;
          windowResolvedFresh = false;
          saveAppCache();
          return currentWindowId;
        }
        if (pendingModalWindowId > 0) {
          currentWindowId = pendingModalWindowId;
          pendingModalWindowId = 0;
          windowResolvedFresh = false;
          saveAppCache();
          return currentWindowId;
        }
        if (windowResolvedFresh && currentWindowId > 0) {
          windowResolvedFresh = false;
          return currentWindowId;
        }
        const listed = await c.list_windows({pid});
        captureSiblingWindows(listed?.structuredContent?.windows, pid);
        const detectedModal = extractModalWindowId(listed);
        if (detectedModal > 0) {
          modalWindowId = detectedModal;
          pendingModalWindowId = 0;
          currentWindowId = detectedModal;
          saveAppCache();
          return currentWindowId;
        }
        modalWindowId = 0;
        pendingModalWindowId = 0;
        const win = sortBestWindow(listed?.structuredContent?.windows);
        if (win && Number(win.window_id) > 0) {
          currentWindowId = Number(win.window_id);
          saveAppCache();
          return currentWindowId;
        }
        currentWindowId = 0;
        appHandleCache.delete(targetLower);
        const noWinErr = new Error('No visible window found for app ' + stringify(target) + ' (pid ' + pid + ')');
        noWinErr.__noVisibleWindow = true;
        throw noWinErr;
      };
      const runWithAppWindow = async (explicitWid, fn) => {
        const hasExplicitWid = Number.isSafeInteger(explicitWid) && explicitWid > 0;
        const usedFastPath = !hasExplicitWid && (pendingModalWindowId > 0 || windowResolvedFresh || fromCache);
        const wasCached = !hasExplicitWid && fromCache;
        let checkCachedOffscreen = wasCached;
        let wid = await resolveWindow(explicitWid);
        let res;
        try {
          res = await fn(pid, wid);
        } catch (error) {
          if (!shouldAttachAutoContext(error)) throw error;
          if (wasCached) {
            checkCachedOffscreen = false;
            appHandleCache.delete(targetLower);
            await discoverApp();
            wid = await resolveWindow(0);
            res = await fn(pid, wid);
          } else if (!hasExplicitWid && ((modalWindowId > 0 && wid === modalWindowId) || usedFastPath)) {
            if (modalWindowId > 0 && wid === modalWindowId) {
              modalWindowId = 0;
              pendingModalWindowId = 0;
            }
            windowResolvedFresh = false;
            wid = await resolveWindow(0);
            res = await fn(pid, wid);
          } else {
            throw error;
          }
        }
        fromCache = false;
        if (checkCachedOffscreen && (res?._meta?.window_offscreen === true || res?._meta?.window_other_space === true || res?._meta?.window_closed === true)) {
          appHandleCache.delete(targetLower);
          let listed = null;
          try {
            listed = await c.list_windows({pid});
          } catch (listErr) {
            if (!shouldAttachAutoContext(listErr)) throw listErr;
          }
          let switched = false;
          if (listed) {
            const detectedModal = extractModalWindowId(listed);
            const freshWin = sortBestWindow(listed?.structuredContent?.windows);
            const minVisScore = res?._meta?.window_other_space === true ? 2 : 1;
            const nextWid = detectedModal > 0
              ? detectedModal
              : (freshWin && windowVisibilityScore(freshWin) >= minVisScore ? Number(freshWin.window_id) || 0 : 0);
            if (nextWid > 0 && nextWid !== wid) {
              const prevModal = modalWindowId;
              const prevPending = pendingModalWindowId;
              const prevCur = currentWindowId;
              if (detectedModal > 0) {
                modalWindowId = detectedModal;
                pendingModalWindowId = 0;
              } else {
                modalWindowId = 0;
                pendingModalWindowId = 0;
              }
              currentWindowId = nextWid;
              try {
                res = await fn(pid, nextWid);
                wid = nextWid;
                switched = true;
              } catch (retryErr) {
                if (!shouldAttachAutoContext(retryErr)) throw retryErr;
                modalWindowId = prevModal;
                pendingModalWindowId = prevPending;
                currentWindowId = prevCur;
              }
            }
          }
          if (!switched && res?._meta?.window_closed !== true) {
            // list_windows incremented revisions.computer (even if it threw a
            // non-fatal error or found no replacement); re-run so returned view
            // stays at the current revision.
            res = await fn(pid, wid);
          }
        } else if (
          !hasExplicitWid &&
          isDarwin &&
          (res?._meta?.degraded_reason === 'ax_window_unresolved' || res?.structuredContent?.degraded_reason === 'ax_window_unresolved') &&
          res?._meta?.window_other_space !== true &&
          res?._meta?.window_offscreen !== true &&
          res?._meta?.window_closed !== true
        ) {
          const initialRev = revisions.computer;
          let listed = null;
          try {
            listed = await c.list_windows({pid});
          } catch (listErr) {
            if (!shouldAttachAutoContext(listErr)) throw listErr;
          }
          const sheetHosts = [];
          if (listed) {
            const wins = Array.isArray(listed?.structuredContent?.windows) ? listed.structuredContent.windows : [];
            const candidates = wins
              .filter(w => w && w.is_on_screen !== false && Number(w.layer || 0) === 0 && Number(w.window_id) > 0 && Number(w.window_id) !== wid);
            for (const cand of candidates) {
              const candWid = Number(cand.window_id);
              try {
                const candRes = await fn(pid, candWid);
                const candDegraded = candRes?._meta?.degraded_reason || candRes?.structuredContent?.degraded_reason || '';
                if (candDegraded) continue;
                const candRows = viewParsedInfo.get(candRes)?.rows;
                if (hasAttachedMacSheetRows(candRows)) {
                  sheetHosts.push({ wid: candWid, res: candRes });
                  if (sheetHosts.length > 1) break;
                }
              } catch (candErr) {
                if (!shouldAttachAutoContext(candErr)) throw candErr;
              }
            }
          }
          if (sheetHosts.length === 1) {
            const match = sheetHosts[0];
            if (modalWindowId === wid) {
              modalWindowId = 0;
              pendingModalWindowId = 0;
            }
            currentWindowId = match.wid;
            wid = match.wid;
            if (viewParsedInfo.get(match.res)?.revision !== undefined && viewParsedInfo.get(match.res).revision !== revisions.computer) {
              res = await fn(pid, match.wid);
            } else {
              res = match.res;
            }
          } else if (revisions.computer !== initialRev) {
            res = await fn(pid, wid);
          }
        }
        const nextModal = extractModalWindowId(res);
        if (!hasExplicitWid && usedFastPath && nextModal > 0 && nextModal !== wid) {
          modalWindowId = nextModal;
          pendingModalWindowId = 0;
          currentWindowId = nextModal;
          try {
            res = await fn(pid, nextModal);
          } catch (modalErr) {
            if (!shouldAttachAutoContext(modalErr)) throw modalErr;
            modalWindowId = 0;
            currentWindowId = wid;
            // Re-run on main window so any returned view revision matches revisions.computer.
            res = await fn(pid, wid);
          }
        } else if (nextModal > 0 && nextModal !== wid) {
          modalWindowId = nextModal;
          pendingModalWindowId = nextModal;
        }
        if (res?._meta?.window_offscreen === true || res?._meta?.window_closed === true) {
          appHandleCache.delete(targetLower);
        } else {
          saveAppCache();
        }
        return res;
      };
      const observe = async (observeOpts) => {
        const optsObj = normalizeObserveExtra(observeOpts);
        delete optsObj.wait_poll;
        const explicitWid = optsObj.window_id;
        delete optsObj.window_id;
        const autoSwitchSpace = optsObj.autoSwitchSpace !== false;
        delete optsObj.autoSwitchSpace;
        lastView = await runWithAppWindow(explicitWid, (p, w) => ui.window(p, w).observe(optsObj));
        const observedWid = Number(lastView?.window_id) || currentWindowId;
        if (
          isDarwin &&
          autoSwitchSpace &&
          optsObj.include_accessibility_tree !== false &&
          lastView?._meta?.window_other_space === true &&
          lastView?._meta?.window_ax_unresolved === true &&
          lastView?._meta?.window_auto_surface === true &&
          pid > 0 &&
          observedWid > 0
        ) {
          try {
            await c.bring_to_front({pid, window_id: observedWid, respect_user_focus: true});
          } catch (switchErr) {
            if (!shouldAttachAutoContext(switchErr) || errorText(switchErr).includes('COMPUTER_USER_TOOK_OVER')) {
              throw switchErr;
            }
          }
          // Even when bring_to_front returns a non-fatal verification error (such as
          // bring_to_front_exact_window_unverified because a modal dialog on Space 2
          // is in front of observedWid), re-observe through runWithAppWindow so the
          // Space-2 modal is detected and pivoted to with a fresh revision.
          currentWindowId = observedWid;
          windowResolvedFresh = true;
          lastView = await runWithAppWindow(explicitWid, (p, w) => ui.window(p, w).observe({...optsObj, full: true}));
        }
        lastRevision = revisions.computer;
        const finalObservedWid = Number(lastView?.window_id) || currentWindowId;
        if (finalObservedWid > 0 && lastView?._meta?.window_closed !== true) {
          coordObservation = {
            windowId: finalObservedWid,
            revision: lastRevision,
            explicit: Number.isSafeInteger(explicitWid) && explicitWid > 0,
          };
        } else {
          coordObservation = null;
        }
        if (isDarwin && !(Number.isSafeInteger(explicitWid) && explicitWid > 0) && knownSiblingWindows.length > 1 && lastView && typeof lastView.text === 'string') {
          const others = knownSiblingWindows.filter(w => w.window_id !== finalObservedWid);
          if (others.length > 0) {
            const summary = others
              .slice(0, 6)
              .map(w => 'window_id=' + w.window_id + (w.title ? ' ' + stringify(w.title) : '') + (w.otherSpace ? ' (other Space)' : ''))
              .join(', ');
            const note = 'Other visible windows of ' + target + ' (pid=' + pid + '): ' + summary + ' — use ui.window(' + pid + ', window_id).observe() to target one directly.';
            if (!lastView.text.includes('Other visible windows of ')) {
              const appendNote = txt => (txt ? txt + '\\n' + note : note);
              const baseInfo = wmGet(viewParsedInfo, lastView);
              const annotated = Object.freeze({
                ...lastView,
                text: appendNote(lastView.text),
              });
              if (baseInfo) wmSet(viewParsedInfo, annotated, baseInfo);
              const baseFlags = wmGet(viewDriverFlags, lastView);
              if (baseFlags) wmSet(viewDriverFlags, annotated, baseFlags);
              if (wmHas(viewWireText, lastView)) {
                const baseWire = wmGet(viewWireText, lastView);
                if (typeof baseWire === 'string') {
                  wmSet(viewWireText, annotated, appendNote(baseWire));
                } else if (baseWire && typeof baseWire === 'object') {
                  wmSet(viewWireText, annotated, { ...baseWire, text: appendNote(baseWire.text) });
                }
              }
              if (wmHas(viewCompactWire, lastView)) {
                const baseCw = wmGet(viewCompactWire, lastView);
                if (baseCw && typeof baseCw === 'object') {
                  wmSet(viewCompactWire, annotated, { ...baseCw, text: appendNote(baseCw.text) });
                }
              }
              lastView = annotated;
            }
          }
        }
        return lastView;
      };
      const ensureView = async () => {
        if (lastView && lastRevision === revisions.computer && pendingModalWindowId === 0 && (modalWindowId === 0 || modalWindowId === currentWindowId)) {
          return lastView;
        }
        return observe();
      };
      const recordAppActionResult = (next, preserveExplicit = false) => {
        const nextModal = extractModalWindowId(next);
        if (nextModal > 0 && nextModal !== currentWindowId) {
          modalWindowId = nextModal;
          pendingModalWindowId = nextModal;
          lastView = null;
          lastRevision = -1;
          coordObservation = null;
          saveAppCache();
        } else if (hasWindowSnapshot(next, currentWindowId)) {
          lastView = next;
          lastRevision = revisions.computer;
          coordObservation = { windowId: currentWindowId, revision: lastRevision, explicit: Boolean(preserveExplicit) };
          saveAppCache();
        } else {
          // Post-action result carries no snapshot for currentWindowId (for
          // example a dialog or document window closed); evict cached handle so
          // the next ui.app() call re-discovers live windows cleanly.
          lastView = null;
          lastRevision = -1;
          coordObservation = null;
          if (modalWindowId > 0 && currentWindowId === modalWindowId) {
            modalWindowId = 0;
            pendingModalWindowId = 0;
          }
          currentWindowId = 0;
          appHandleCache.delete(targetLower);
        }
        return next;
      };
      const actOnApp = async (method, args) => {
        let v;
        try {
          v = await ensureView();
        } catch (err) {
          if (isDarwin && pid > 0 && err?.__noVisibleWindow === true && method === 'hotkey' && args.length >= 1) {
            const keys = parseDesktopHotkeyKeys(args, obj => {
              if (obj.pid !== undefined && obj.pid !== pid) {
                throw new Error('Target pid ' + obj.pid + ' does not match app pid ' + pid);
              }
              const targetWid = obj.window_id !== undefined ? obj.window_id : obj.windowId;
              if (targetWid !== undefined) {
                throw err;
              }
            });
            const hkRes = await c.hotkey({pid, keys});
            try {
              return await observe();
            } catch (obsErr) {
              if (obsErr?.__noVisibleWindow === true) return hkRes;
              throw obsErr;
            }
          }
          throw err;
        }
        const keepExplicit = Boolean(coordObservation?.explicit && coordObservation.windowId === currentWindowId);
        return recordAppActionResult(await v[method](...args), keepExplicit);
      };
      const screenshot = async opts => {
        let shotWid = 0;
        const out = await runWithAppWindow(0, (p, w) => {
          shotWid = w;
          return ui.window(p, w).screenshot(opts);
        });
        if (shotWid > 0) {
          coordObservation = { windowId: shotWid, revision: revisions.computer, explicit: false };
        } else {
          coordObservation = null;
        }
        return out;
      };
      const clickAt = async (x, y, opts) => {
        if (platform === 'linux') {
          throw new Error('Window-relative clickAt(x, y) is not supported on Linux desktop handles because Linux pointer coordinates are screen-relative; use app.click(role, name) or ui.computer.click({x, y}) with full-screen coordinates');
        }
        if (typeof x !== 'number' || !Number.isFinite(x) || x < 0 || typeof y !== 'number' || !Number.isFinite(y) || y < 0) {
          throw new Error('click({x, y}) requires finite non-negative numbers x and y');
        }
        if (
          !coordObservation ||
          !(coordObservation.windowId > 0) ||
          coordObservation.revision !== revisions.computer ||
          pendingModalWindowId > 0 ||
          (modalWindowId > 0 && modalWindowId !== coordObservation.windowId)
        ) {
          throw new Error('Window coordinate observation expired or missing; call await app.observe({screenshot: true}) or await app.screenshot() before app.clickAt(x, y)');
        }
        const boundWid = coordObservation.windowId;
        const wasExplicit = coordObservation.explicit === true;
        coordObservation = null;
        const listedPending = c.list_windows({pid});
        const expectedRevAfterList = revisions.computer;
        const listed = await listedPending;
        if (revisions.computer !== expectedRevAfterList) {
          lastView = null;
          lastRevision = -1;
          throw new Error('Window coordinate observation expired due to concurrent input; call await app.observe({screenshot: true}) or await app.screenshot() before app.clickAt(x, y)');
        }
        const detectedModal = extractModalWindowId(listed);
        const wins = Array.isArray(listed?.structuredContent?.windows) ? listed.structuredContent.windows : [];
        const topWin = sortBestWindow(wins);
        const liveWid = detectedModal > 0 ? detectedModal : (Number(topWin?.window_id) || 0);
        const boundStillOnScreen =
          detectedModal === boundWid ||
          wins.some(w => w && w.is_on_screen !== false && w.on_screen !== false && Number(w.window_id) === boundWid);
        const mismatch = wasExplicit
          ? (!boundStillOnScreen || (detectedModal > 0 && detectedModal !== boundWid))
          : (liveWid !== boundWid);
        if (mismatch) {
          if (detectedModal > 0) {
            modalWindowId = detectedModal;
            pendingModalWindowId = detectedModal;
          } else if (liveWid > 0) {
            currentWindowId = liveWid;
          }
          lastView = null;
          lastRevision = -1;
          saveAppCache();
          throw new Error('Active window changed from ' + boundWid + ' to ' + (liveWid || 'none') + ' since observation; observe window ' + (liveWid || boundWid) + ' before calling clickAt');
        }
        currentWindowId = boundWid;
        const winHandle = ui.window(pid, boundWid);
        const dispatchCoord = windowCoordClickDispatch.get(winHandle);
        return recordAppActionResult(await dispatchCoord(x, y, opts), wasExplicit);
      };
      const bringToFront = async () => {
        try {
          return await runWithAppWindow(0, (p, w) => ui.window(p, w).bringToFront());
        } catch (err) {
          if (isDarwin && pid > 0 && err?.__noVisibleWindow === true) {
            return c.bring_to_front({pid});
          }
          throw err;
        }
      };
      const zoom = async (rectOrTarget, opts) => {
        parseVisualOverlayOpts(opts, true);
        if (parseVisualRectArg(rectOrTarget)) {
          let shotWid = 0;
          const out = await runWithAppWindow(0, (p, w) => {
            shotWid = w;
            return ui.window(p, w).zoom(rectOrTarget, opts);
          });
          if (shotWid > 0) {
            coordObservation = { windowId: shotWid, revision: revisions.computer, explicit: false };
          } else {
            coordObservation = null;
          }
          return out;
        }
        const v = await ensureView();
        const out = await v.zoom(rectOrTarget, opts);
        if (currentWindowId > 0) {
          coordObservation = { windowId: currentWindowId, revision: revisions.computer, explicit: false };
        }
        return out;
      };
      const invokeMenu = async (...args) => {
        if (platform !== 'darwin') {
          throw new Error('invokeMenu is only supported on macOS; use v.hotkey(...) or v.click(...) instead');
        }
        let wid;
        if (fromCache) {
          windowResolvedFresh = false;
          pendingModalWindowId = 0;
          try {
            wid = await resolveWindow(0);
          } catch (error) {
            if (!shouldAttachAutoContext(error)) throw error;
            appHandleCache.delete(targetLower);
            await discoverApp();
            wid = await resolveWindow(0);
          }
          fromCache = false;
        } else {
          wid = await resolveWindow(0);
        }
        return recordAppActionResult(await ui.window(pid, wid).invokeMenu(...args));
      };
        const mapToSheetRows = rowMap => {
          const out = [];
          if (!rowMap || typeof rowMap.entries !== 'function') return out;
          for (const [idStr, entry] of rowMap.entries()) {
            out.push({
              index: Number(idStr),
              role: entry.role || '',
              name: unquoteRowField(entry.quotedName || ''),
              value: unquoteRowField(entry.quotedValue || ''),
              elemId: entry.elemId || '',
              url: typeof entry.url === 'string' ? entry.url : '',
              focused: Boolean(entry.focused),
              isDefault: Boolean(entry.isDefault),
            });
          }
          return out;
        };
        // Read merged rows already maintained by parseWindowView (which applies
        // diff deletions and preserves unchanged controls). On reindexed or
        // uncached post-action readbacks, refresh once with {full: true}.
        const resolveViewRows = async viewObj => {
          if (viewObj?._meta?.window_closed === true) {
            return { view: viewObj, rows: [] };
          }
          const info = wmGet(viewParsedInfo, viewObj);
          if (info && (info.linuxNative || !info.reindexed)) {
            return { view: viewObj, rows: mapToSheetRows(info.rows) };
          }
          const targetWid = Number(viewObj?.window_id) || currentWindowId;
          if (targetWid > 0) {
            try {
              const fresh = await ui.window(pid, targetWid).observe({full: true});
              const freshInfo = wmGet(viewParsedInfo, fresh);
              if (freshInfo) return { view: fresh, rows: mapToSheetRows(freshInfo.rows) };
            } catch (obsErr) {
              if (!shouldAttachAutoContext(obsErr)) throw obsErr;
            }
          }
          return { view: viewObj, rows: [] };
        };
        // setField re-observes targetWid cleanly before click+paste fallback so
        // an expired view after a failed set_value never throws.
        const setField = async (viewObj, row, val) => {
          const targetWid = Number(viewObj?.window_id) || currentWindowId;
          try {
            const nextV = await viewObj.setValue(row.index, val);
            recordAppActionResult(nextV);
            return nextV;
          } catch (setErr) {
            if (!shouldAttachAutoContext(setErr)) throw setErr;
            let fresh = await ui.window(pid, targetWid).observe({full: true});
            const resolved = await resolveViewRows(fresh);
            fresh = resolved.view;
            const freshRows = resolved.rows;
            const target =
              (row.elemId ? freshRows.find(r => r.elemId === row.elemId) : null) ||
              freshRows.find(r => r.role === row.role && r.name === row.name) ||
              freshRows.find(r => r.index === row.index && r.role === row.role) ||
              freshRows.find(r => r.role === row.role && r.focused);
            if (!target) throw setErr;
            fresh = await fresh.click(target.index);
            fresh = await fresh.hotkey([pasteModifier, 'a']);
            fresh = await fresh.paste(val);
            recordAppActionResult(fresh);
            return fresh;
          }
        };
        const isMacGoToRole = r => r.role === 'AXTextField' || r.role === 'AXComboBox';
        // Unambiguous Go-to-Folder detection: never matches an NSSavePanel's
        // default-focused filename field (e.g. saveAsNameTextField, "Name:",
        // localized labels, or empty labels) or an arbitrary panel AXComboBox.
        const findExplicitMacGoToField = (rows, preFieldKeys = null, fieldKeyFn = null) => {
          const byId = rows.find(r => isMacGoToRole(r) && r.elemId === 'PathTextField');
          if (byId) return byId;
          const byLabel = rows.find(r => isMacGoToRole(r) && r.elemId !== 'saveAsNameTextField' && /go\\s*to\\s*(?:the\\s*)?folder/i.test(r.name));
          if (byLabel) return byLabel;
          if (rows.some(r => r.elemId === 'GoToWindow')) {
            const topIsGoToWindow = rows[0]?.elemId === 'GoToWindow';
            const goToCandidates = rows.filter(r =>
              isMacGoToRole(r) &&
              r.elemId !== 'saveAsNameTextField' &&
              !/save\\s*as|export\\s*as|search/i.test(r.name) &&
              (preFieldKeys && fieldKeyFn ? !preFieldKeys.has(fieldKeyFn(r)) : topIsGoToWindow),
            );
            return goToCandidates.find(r => r.focused) || goToCandidates[0] || null;
          }
          return null;
        };
        const isMacPanelRow = (row, panelId) =>
          row.role === 'AXSheet' ||
          ((row.role === 'AXWindow' || row.role === 'AXDialog') && (row.elemId === panelId || row.elemId === 'GoToWindow')) ||
          ((row.role === 'AXTextField' || row.role === 'AXComboBox') && row.elemId === 'PathTextField') ||
          (row.role === 'AXButton' && row.elemId === 'OKButton');
        const ensureMacDialog = async (optsObj, isDialogRows, notFoundMsg) => {
          const hasAutoPivot = pidAutoPivotWindow.has(pid);
          const preferExplicitWid = !hasAutoPivot && currentWindowId > 0 && lastView && Number(lastView.window_id) === currentWindowId ? currentWindowId : 0;
          let v = preferExplicitWid > 0 ? await observe({window_id: preferExplicitWid}) : await observe();
          let resolved = await resolveViewRows(v);
          v = resolved.view;
          let rows = resolved.rows;
          let originWid = Number(v?.window_id) || currentWindowId;
          const originWasUnresolved = (v?._meta?.degraded_reason || v?.structuredContent?.degraded_reason) === 'ax_window_unresolved';
          const hasOpenShortcut = Array.isArray(optsObj.openShortcut) && optsObj.openShortcut.length > 0;
          const preExistingWids = new Set(extractAllModalWindowIds(v));
          if (!isDialogRows(rows)) {
            if (hasOpenShortcut) {
              const listedBefore = await c.list_windows({pid});
              for (const preModal of extractAllModalWindowIds(listedBefore)) {
                preExistingWids.add(preModal);
              }
              const winsBefore = Array.isArray(listedBefore?.structuredContent?.windows) ? listedBefore.structuredContent.windows : [];
              for (const w of winsBefore) {
                const id = Number(w?.window_id);
                if (id > 0) preExistingWids.add(id);
              }
              if (originWid > 0 && (Number(v?.window_id) !== originWid || v !== lastView || lastRevision !== revisions.computer)) {
                v = await observe({window_id: originWid});
              }
              v = await v.hotkey(optsObj.openShortcut);
              recordAppActionResult(v);
              if (originWid > 0 && pendingModalWindowId > 0 && preExistingWids.has(pendingModalWindowId) && pendingModalWindowId !== originWid) {
                if (modalWindowId === pendingModalWindowId) modalWindowId = 0;
                pendingModalWindowId = 0;
                currentWindowId = originWid;
                saveAppCache();
              }
              if (originWid > 0 && Number(v?.window_id) !== originWid) {
                v = await observe({window_id: originWid, max_depth: 3});
              }
              resolved = await resolveViewRows(v);
              v = resolved.view;
              rows = resolved.rows;
            }
            // Native NSOpenPanel/NSSavePanel opened by a shortcut can take a few
            // hundred ms to register with WindowServer; stay strictly bound to
            // originWid or a newly spawned standalone modal panel so we never
            // submit into another document's pre-existing or attached sheet.
            for (let wait = 0; wait < 3 && !isDialogRows(rows); wait++) {
              if (originWid > 0 && !originWasUnresolved) {
                v = await observe({window_id: originWid, max_depth: 3});
                resolved = await resolveViewRows(v);
                v = resolved.view;
                rows = resolved.rows;
                if (isDialogRows(rows)) break;
              }
              const listed = await c.list_windows({pid});
              const modalCands = [...new Set([...extractAllModalWindowIds(listed), ...extractAllModalWindowIds(v)])];
              const allowedModals = modalCands.filter(id => id > 0 && (!hasOpenShortcut || !preExistingWids.has(id) || id === originWid));
              let matchedModal = false;
              for (const candWid of allowedModals) {
                if (candWid === originWid && !originWasUnresolved) continue;
                const candView = await observe({window_id: candWid, max_depth: 3});
                const candResolved = await resolveViewRows(candView);
                if (!isDialogRows(candResolved.rows)) continue;
                // An AXSheet is always attached to its own host AXWindow; any
                // other window ID exposing AXSheet belongs to a sibling document.
                if (originWid > 0 && !originWasUnresolved && candWid !== originWid && candResolved.rows.some(r => r.role === 'AXSheet')) {
                  continue;
                }
                currentWindowId = candWid;
                v = candResolved.view;
                rows = candResolved.rows;
                matchedModal = true;
                break;
              }
              if (matchedModal || isDialogRows(rows)) break;
              if (!(originWid > 0 && !originWasUnresolved)) {
                v = await observe();
                resolved = await resolveViewRows(v);
                v = resolved.view;
                rows = resolved.rows;
                if (isDialogRows(rows)) break;
              }
              if (!isDialogRows(rows) && !hasOpenShortcut && originWasUnresolved) {
                const wins = Array.isArray(listed?.structuredContent?.windows) ? listed.structuredContent.windows : [];
                const siblings = wins
                  .filter(w => w && w.is_on_screen !== false && Number(w.layer || 0) === 0 && Number(w.window_id) > 0 && Number(w.window_id) !== originWid);
                const matchingSiblings = [];
                for (const sib of siblings) {
                  const sibWid = Number(sib.window_id);
                  const sibView = await observe({window_id: sibWid, max_depth: 3});
                  const sibResolved = await resolveViewRows(sibView);
                  if (isDialogRows(sibResolved.rows)) {
                    matchingSiblings.push({ wid: sibWid, view: sibResolved.view, rows: sibResolved.rows });
                    if (matchingSiblings.length > 1) break;
                  }
                }
                if (matchingSiblings.length === 1) {
                  currentWindowId = matchingSiblings[0].wid;
                  v = matchingSiblings[0].view;
                  rows = matchingSiblings[0].rows;
                }
              }
            }
          }
          const dialogWid = Number(v?.window_id) || currentWindowId;
          if (!isDialogRows(rows) || !(dialogWid > 0)) {
            throw new Error(notFoundMsg);
          }
          if (originWid > 0 && !originWasUnresolved && dialogWid !== originWid) {
            if ((hasOpenShortcut && preExistingWids.has(dialogWid)) || rows.some(r => r.role === 'AXSheet')) {
              throw new Error(notFoundMsg);
            }
          }
          return { view: v, rows, originWid, dialogWid, preExistingWids };
        };
        const navigateMacGoToFolder = async (v, rows, targetPath, missingFieldMsg, dialogCtx = null) => {
          const preWid = dialogCtx?.dialogWid || Number(v?.window_id) || 0;
          const preExistingWids = dialogCtx?.preExistingWids instanceof Set ? dialogCtx.preExistingWids : new Set();
          const preGoModals = new Set([...preExistingWids, ...extractAllModalWindowIds(v)]);
          const fieldKey = r => (r.elemId ? 'id:' + r.elemId : r.index + ':' + r.role + ':' + r.name);
          const preFieldKeys = new Set(rows.filter(isMacGoToRole).map(fieldKey));
          const pickAllowedGoToModal = (...sources) => {
            let fallbackPreWid = 0;
            for (const src of sources) {
              for (const id of extractAllModalWindowIds(src)) {
                if (!preGoModals.has(id)) return id;
                if (id === preWid && fallbackPreWid === 0) fallbackPreWid = id;
              }
            }
            return fallbackPreWid;
          };
          const observeAfterGoToStep = async (curView, goWid, goWasSeparate) => {
            if (goWasSeparate && goWid > 0) {
              const listed = await c.list_windows({pid});
              const wins = Array.isArray(listed?.structuredContent?.windows) ? listed.structuredContent.windows : [];
              const goStillOpen =
                extractAllModalWindowIds(listed).includes(goWid) ||
                wins.some(w => w && w.is_on_screen !== false && Number(w.window_id) === goWid);
              if (goStillOpen) {
                return observe({window_id: goWid});
              }
            }
            if (preWid > 0) {
              return observe({window_id: preWid});
            }
            return observe();
          };
          let goField = findExplicitMacGoToField(rows);
          if (!goField) {
            const preGoWindowIds = new Set([...preGoModals]);
            if (preWid > 0) preGoWindowIds.add(preWid);
            let preListedWins = [];
            if (uiFeatures.save_v2 !== false) {
              const preListed = await c.list_windows({pid});
              preListedWins = Array.isArray(preListed?.structuredContent?.windows) ? preListed.structuredContent.windows : [];
            }
            for (const w of preListedWins) {
              const id = Number(w?.window_id);
              if (Number.isSafeInteger(id) && id > 0) preGoWindowIds.add(id);
            }
            const pickNewlyListedWindow = listedRes => {
              const wins = Array.isArray(listedRes?.structuredContent?.windows) ? listedRes.structuredContent.windows : [];
              for (const w of wins) {
                const id = Number(w?.window_id);
                if (w && w.is_on_screen !== false && Number.isSafeInteger(id) && id > 0 && !preGoWindowIds.has(id)) {
                  return id;
                }
              }
              return 0;
            };
            let retriedGoToHotkey = false;
            v = await v.hotkey(['cmd', 'shift', 'g']);
            recordAppActionResult(v);
            for (let attempt = 0; attempt < 4; attempt++) {
              const resolved = await resolveViewRows(v);
              v = resolved.view;
              const currWid = Number(v?.window_id) || 0;
              goField = findExplicitMacGoToField(resolved.rows, preFieldKeys, fieldKey);
              if (!goField) {
                const isNewPopup = currWid > 0 && preWid > 0 && currWid !== preWid && !preGoModals.has(currWid);
                const candidates = resolved.rows.filter(r =>
                  isMacGoToRole(r) &&
                  r.elemId !== 'saveAsNameTextField' &&
                  !/save\\s*as|export\\s*as|search/i.test(r.name) &&
                  (isNewPopup || !preFieldKeys.has(fieldKey(r))),
                );
                goField =
                  candidates.find(r => r.role === 'AXComboBox') ||
                  candidates.find(r => r.focused) ||
                  (isNewPopup ? candidates[0] : null);
              }
              if (goField) break;
              const listed = await c.list_windows({pid});
              const mWid = pickAllowedGoToModal(v, listed);
              const newWinId = uiFeatures.save_v2 !== false ? pickNewlyListedWindow(listed) : 0;
              if (mWid > 0 && mWid !== Number(v?.window_id)) {
                v = await observe({window_id: mWid});
              } else if (newWinId > 0 && newWinId !== Number(v?.window_id)) {
                v = await observe({window_id: newWinId});
              } else if (
                uiFeatures.save_v2 !== false &&
                attempt === 1 &&
                !retriedGoToHotkey &&
                (mWid === 0 || mWid === preWid) &&
                newWinId === 0 &&
                (preWid <= 0 || currWid === preWid) &&
                !resolved.rows.some(r => r.elemId === 'GoToWindow') &&
                resolved.rows.some(
                  r =>
                    isMacPanelRow(r, 'save-panel') ||
                    isMacPanelRow(r, 'open-panel') ||
                    r.elemId === 'saveAsNameTextField',
                )
              ) {
                retriedGoToHotkey = true;
                v = await v.hotkey(['cmd', 'shift', 'g']);
                recordAppActionResult(v);
              } else if (mWid > 0) {
                v = await observe({window_id: mWid, full: true});
              } else if (preWid > 0) {
                v = await observe({window_id: preWid, full: true});
              } else {
                v = await observe({full: true});
              }
            }
          }
          if (!goField) {
            throw new Error(missingFieldMsg);
          }
          const goWid = Number(v?.window_id) || 0;
          const goKey = fieldKey(goField);
          const goWasSeparate = goWid > 0 && preWid > 0 && goWid !== preWid;
          const findRetryGoToField = candidateRows =>
            candidateRows.find(r => isMacGoToRole(r) && r.elemId === 'PathTextField') ||
            candidateRows.find(r => isMacGoToRole(r) && fieldKey(r) === goKey) ||
            null;
          const isGoToStillOpen = (candidateRows, wid) =>
            candidateRows.some(r => r.elemId === 'GoToWindow' || r.elemId === 'PathTextField') ||
            Boolean(findRetryGoToField(candidateRows) && (goWasSeparate || !preFieldKeys.has(goKey))) ||
            (goWasSeparate && wid === goWid && candidateRows.some(isMacGoToRole));
          v = await setField(v, goField, targetPath);
          v = await v.press('return');
          recordAppActionResult(v);
          if (!(uiFeatures.save_v2 === true && !goWasSeparate && Number(v?.window_id) === preWid)) {
            v = await observeAfterGoToStep(v, goWid, goWasSeparate);
          }
          let after = await resolveViewRows(v);
          let afterWid = Number(after.view?.window_id) || 0;
          let stayedOpen = isGoToStillOpen(after.rows, afterWid);
          if (stayedOpen) {
            const retryField = findRetryGoToField(after.rows);
            if (retryField) {
              v = after.view;
              const otherInitiallyFocused = after.rows.some(r => r.focused && r.index !== retryField.index);
              let fieldReady = Boolean(retryField.focused && !otherInitiallyFocused);
              if (!fieldReady) {
                let clickSucceeded = false;
                try {
                  v = await v.click(retryField.index);
                  clickSucceeded = true;
                } catch (clickErr) {
                  if (!shouldAttachAutoContext(clickErr)) throw clickErr;
                  v = await observeAfterGoToStep(v, goWid, goWasSeparate);
                }
                after = await resolveViewRows(v);
                afterWid = Number(after.view?.window_id) || 0;
                const postClickField = findRetryGoToField(after.rows);
                if (postClickField) {
                  const otherFocused = after.rows.some(r => r.focused && r.index !== postClickField.index);
                  fieldReady = Boolean(postClickField.focused || (clickSucceeded && !otherFocused));
                } else {
                  fieldReady = false;
                }
                v = after.view;
              }
              if (fieldReady) {
                v = await v.hotkey([pasteModifier, 'a']);
                v = await v.type(targetPath);
                v = await v.press('return');
                recordAppActionResult(v);
                await sleepMs(owner, 120);
                v = await observeAfterGoToStep(v, goWid, goWasSeparate);
                after = await resolveViewRows(v);
                afterWid = Number(after.view?.window_id) || 0;
                stayedOpen = isGoToStillOpen(after.rows, afterWid);
              } else {
                stayedOpen = true;
              }
            } else {
              stayedOpen = true;
            }
          }
          if (!stayedOpen && preWid > 0 && Number(after.view?.window_id) !== preWid) {
            v = await observe({window_id: preWid});
            after = await resolveViewRows(v);
          }
          return { view: after.view, rows: after.rows, stayedOpen };
        };
        const findWindowsDialog = async (optsObj, titlePattern, matchConfirm, notFoundMsg) => {
          if (Array.isArray(optsObj.openShortcut) && optsObj.openShortcut.length > 0) {
            await actOnApp('hotkey', [optsObj.openShortcut]);
          }
          let ownerWid = currentWindowId;
          if (!ownerWid) {
            try {
              ownerWid = await resolveWindow(0);
            } catch (resolveErr) {
              if (!shouldAttachAutoContext(resolveErr)) throw resolveErr;
            }
          }
          const preExistingWids = new Set();
          if (ownerWid > 0) preExistingWids.add(ownerWid);
          const candidateWids = [];
          const pushCand = wid => {
            const num = Number(wid);
            if (Number.isSafeInteger(num) && num > 0 && !candidateWids.includes(num)) candidateWids.push(num);
          };
          try {
            const listed = await c.list_windows({pid});
            const wins = Array.isArray(listed?.structuredContent?.windows) ? listed.structuredContent.windows : [];
            const visible = wins.filter(w => w && w.is_on_screen !== false && Number(w.window_id) > 0);
            for (const w of visible) preExistingWids.add(Number(w.window_id));
            for (const w of visible) {
              if (titlePattern.test(String(w.title || ''))) pushCand(w.window_id);
            }
            for (const w of visible) {
              if (Number(w.window_id) !== ownerWid) pushCand(w.window_id);
            }
          } catch (listErr) {
            if (!shouldAttachAutoContext(listErr)) throw listErr;
          }
          pushCand(ownerWid);
          for (const candWid of candidateWids) {
            const candView = await ui.window(pid, candWid).observe();
            const resolved = await resolveViewRows(candView);
            const candRows = resolved.rows;
            if (!candRows.some(matchConfirm)) continue;
            const candField =
              candRows.find(r => (r.role === 'Edit' || r.role === 'ComboBox') && /file\\s*name|\\bname\\b/i.test(r.name)) ||
              (candWid !== ownerWid ? candRows.find(r => (r.role === 'Edit' || r.role === 'ComboBox') && !/search|address/i.test(r.name)) : null);
            if (candField) {
              return { view: resolved.view, nameField: candField, activeDialogWid: candWid, ownerWid, preExistingWids };
            }
          }
          throw new Error(notFoundMsg);
        };
        const runLinuxFileDialog = async (optsObj, full, matchConfirm, matchOverwrite, allowOverwrite, notFoundMsg) => {
          if (Array.isArray(optsObj.openShortcut) && optsObj.openShortcut.length > 0) {
            await actOnApp('hotkey', [optsObj.openShortcut]);
          }
          let v = await observe();
          let resolved = await resolveViewRows(v);
          v = resolved.view;
          let rows = resolved.rows;
          let nameField = rows.find(r => r.role.toLowerCase() === 'text' && /name|location|file/i.test(r.name));
          if (!nameField && rows.some(matchConfirm)) {
            v = await v.hotkey(['ctrl', 'l']);
            recordAppActionResult(v);
            resolved = await resolveViewRows(v);
            v = resolved.view;
            rows = resolved.rows;
            nameField = rows.find(r => r.role.toLowerCase() === 'text' && (r.focused || /location|name|file/i.test(r.name))) ||
              rows.find(r => r.role.toLowerCase() === 'text');
          }
          if (!nameField || !rows.some(matchConfirm)) {
            throw new Error(notFoundMsg);
          }
          v = await setField(v, nameField, full);
          const afterSet = await resolveViewRows(v);
          v = afterSet.view;
          const confirmBtn = afterSet.rows.find(matchConfirm);
          if (confirmBtn) {
            v = await v.click(confirmBtn.index);
          } else {
            v = await v.press('return');
          }
          recordAppActionResult(v);
          if (allowOverwrite && matchOverwrite) {
            const afterConfirm = await resolveViewRows(v);
            v = afterConfirm.view;
            const replaceBtn = afterConfirm.rows.find(matchOverwrite);
            if (replaceBtn) {
              v = await v.click(replaceBtn.index);
              recordAppActionResult(v);
            }
          }
          const finalResolved = await resolveViewRows(v);
          v = finalResolved.view;
          const stillOpen = finalResolved.rows.some(matchConfirm) || (Boolean(matchOverwrite) && finalResolved.rows.some(matchOverwrite));
          return { view: v, stillOpen };
        };
        const openSheet = async (filePath, openOpts) => {
          if (typeof filePath !== 'string' || !filePath.trim()) {
            throw new Error('openSheet requires a non-empty file path');
          }
          const optsObj = openOpts && typeof openOpts === 'object' ? openOpts : {};
          const full = filePath.trim();
          const confirmLabel = typeof optsObj.confirmButton === 'string' && optsObj.confirmButton.trim() ? optsObj.confirmButton.trim().toLowerCase() : '';
          const matchOpenConfirm = row => {
            if (!row) return false;
            const roleLow = row.role.toLowerCase();
            if (roleLow !== 'axbutton' && roleLow !== 'button' && roleLow !== 'push button') return false;
            const n = row.name.trim().toLowerCase();
            if (confirmLabel) return n === confirmLabel;
            if (row.elemId === 'OKButton') return true;
            if (row.isDefault && !n.includes('cancel')) return true;
            if (!n || n.includes('cancel')) return false;
            return /^(open|choose|select|import|ok)(\\b|…|\\.\\.\\.)/.test(n);
          };
          const isMacOpenDialogRows = rows => rows.some(r => isMacPanelRow(r, 'open-panel'));
          if (isDarwin) {
            const initial = await ensureMacDialog(
              optsObj,
              isMacOpenDialogRows,
              'No Open dialog detected; open the Open dialog first (e.g. Cmd+O) or pass {openShortcut: ["cmd", "o"]}',
            );
            const nav = await navigateMacGoToFolder(
              initial.view,
              initial.rows,
              full,
              'Go-to-Folder input did not appear after Cmd+Shift+G; aborting openSheet',
              initial,
            );
            let v = nav.view;
            if (nav.stayedOpen) {
              return {opened: false, pending_dialog: true, path: full, window_id: v?.window_id ?? currentWindowId, text: v?.text ?? ''};
            }
            if (isMacOpenDialogRows(nav.rows)) {
              if (initial.dialogWid > 0 && Number(v?.window_id) !== initial.dialogWid) {
                throw new Error('Open dialog target window changed from ' + initial.dialogWid + ' to ' + (v?.window_id ?? 'none') + '; aborting openSheet');
              }
              const confirmBtn = nav.rows.find(matchOpenConfirm);
              if (confirmBtn) {
                v = await v.click(confirmBtn.index);
              } else {
                v = await v.press('return');
              }
              recordAppActionResult(v);
            }
            const post = await resolveViewRows(v);
            v = post.view;
            const stillOpen = isMacOpenDialogRows(post.rows) ||
              extractAllModalWindowIds(v).some(id => id === initial.dialogWid || !initial.preExistingWids.has(id));
            return {opened: !stillOpen, pending_dialog: stillOpen, path: full, window_id: v?.window_id ?? currentWindowId, text: v?.text ?? ''};
          }
          if (platform === 'windows') {
            const dlg = await findWindowsDialog(
              optsObj,
              /open|import|choose/i,
              matchOpenConfirm,
              'No Open dialog detected on Windows; open the Open dialog first or pass {openShortcut: ["ctrl", "o"]}',
            );
            let v = await setField(dlg.view, dlg.nameField, full);
            const afterSet = await resolveViewRows(v);
            v = afterSet.view;
            const confirmBtn = afterSet.rows.find(matchOpenConfirm);
            if (confirmBtn) {
              v = await v.click(confirmBtn.index);
            } else {
              v = await v.press('return');
            }
            recordAppActionResult(v);
            const post = await resolveViewRows(v);
            v = post.view;
            let stillOpen = post.rows.some(matchOpenConfirm);
            if (dlg.activeDialogWid !== dlg.ownerWid) {
              try {
                const postList = await c.list_windows({pid});
                const postWins = Array.isArray(postList?.structuredContent?.windows) ? postList.structuredContent.windows : [];
                stillOpen = stillOpen || postWins.some(w => w && w.is_on_screen !== false && Number(w.window_id) === dlg.activeDialogWid);
              } catch {
                stillOpen = true;
              }
            }
            return {opened: !stillOpen, pending_dialog: stillOpen, path: full, window_id: v?.window_id ?? dlg.activeDialogWid, text: v?.text ?? ''};
          }
          const linuxRes = await runLinuxFileDialog(
            optsObj,
            full,
            matchOpenConfirm,
            null,
            false,
            'No Open dialog detected on Linux; open the Open dialog first or pass {openShortcut: ["ctrl", "o"]}',
          );
          return {opened: !linuxRes.stillOpen, pending_dialog: linuxRes.stillOpen, path: full, window_id: linuxRes.view?.window_id ?? currentWindowId, text: linuxRes.view?.text ?? ''};
        };
        const markSaveReceipt = async targetPath => {
          if (uiFeatures.save_v2 !== true) return '';
          try {
            const res = await call(owner, 'save_receipt', 'mark', { path: targetPath });
            return typeof res?.token === 'string' ? res.token : '';
          } catch {
            return '';
          }
        };
        const verifySaveReceipt = async (token, maxWaitMs = 0) => {
          if (uiFeatures.save_v2 !== true || !token) return null;
          const deadline = dateNow() + Math.max(0, maxWaitMs);
          for (let attempt = 0; attempt < 12; attempt++) {
            try {
              const res = await call(owner, 'save_receipt', 'verify', { token });
              if (res && res.verified === true && Number(res.size_bytes) > 0) {
                return { verified: true, size_bytes: Number(res.size_bytes) };
              }
            } catch {
              return null;
            }
            const rem = deadline - dateNow();
            if (rem <= 0) break;
            await sleepMs(owner, Math.min(50, rem));
          }
          return null;
        };
        const saveSheet = async (targetPath, saveOpts) => {
          if (typeof targetPath !== 'string' || !targetPath.trim()) {
            throw new Error('saveSheet requires a non-empty target file path');
          }
          const optsObj = saveOpts && typeof saveOpts === 'object' ? saveOpts : {};
          const full = targetPath.trim();
          const sep = Math.max(full.lastIndexOf('/'), full.lastIndexOf('\\\\'));
          const dir = sep >= 0 ? (full.slice(0, sep) || (full.startsWith('/') ? '/' : '')) : '';
          const name = sep >= 0 ? full.slice(sep + 1) : full;
          if (!name) {
            throw new Error('saveSheet targetPath must include a file name: ' + stringify(targetPath));
          }
          const allowOverwrite = optsObj.overwrite !== false;
          const confirmLabel = typeof optsObj.confirmButton === 'string' && optsObj.confirmButton.trim() ? optsObj.confirmButton.trim().toLowerCase() : '';
          const overwriteLabel = typeof optsObj.overwriteButton === 'string' && optsObj.overwriteButton.trim() ? optsObj.overwriteButton.trim().toLowerCase() : '';
          const matchConfirm = row => {
            if (!row) return false;
            const roleLow = row.role.toLowerCase();
            if (roleLow !== 'axbutton' && roleLow !== 'button' && roleLow !== 'push button') return false;
            const n = row.name.trim().toLowerCase();
            if (confirmLabel) return n === confirmLabel;
            if (row.elemId === 'OKButton') return true;
            if (row.isDefault && !n.includes('cancel')) return true;
            if (!n || n.includes('save as') || n.includes('cancel')) return false;
            return /^(save|export|ok|done|choose)(\\b|…|\\.\\.\\.)/.test(n);
          };
          const matchOverwrite = row => {
            if (!row) return false;
            const roleLow = row.role.toLowerCase();
            if (roleLow !== 'axbutton' && roleLow !== 'button' && roleLow !== 'push button') return false;
            const n = row.name.trim().toLowerCase();
            if (overwriteLabel) return n === overwriteLabel;
            return n === 'replace' || n === 'yes' || n === 'overwrite';
          };
          const isMacSaveDialogRows = rows => {
            if (rows.some(r => isMacPanelRow(r, 'save-panel'))) return true;
            const hasSaveField = rows.some(r => r.role === 'AXTextField' && r.elemId !== 'PathTextField' && /save\\s*as|export\\s*as|file\\s*name/i.test(r.name));
            return hasSaveField && rows.some(matchConfirm);
          };

          if (isDarwin) {
            const initial = await ensureMacDialog(
              optsObj,
              isMacSaveDialogRows,
              'No Save/Export dialog detected; open the Save sheet first (e.g. Cmd+S) or pass {openShortcut: ["cmd", "s"]}',
            );
            let v = initial.view;
            let sheetRows = initial.rows;
            const normSaveDir = rawPath => {
              const s = String(rawPath || '').trim();
              if (!s) return '';
              let clean = s.length > 1 ? s.replace(/\\/+$/, '') : s;
              if (clean.startsWith('/private/tmp/')) clean = clean.slice(8);
              else if (clean === '/private/tmp') clean = '/tmp';
              else if (clean.startsWith('/private/var/')) clean = clean.slice(8);
              return clean;
            };
            const savePanelDirMatches = (rowsList, wantDir) => {
              const targetNorm = normSaveDir(wantDir);
              if (!targetNorm) return false;
              for (const r of rowsList) {
                if ((r.role === 'AXSheet' || r.elemId === 'save-panel') && typeof r.url === 'string' && r.url.trim().startsWith('file://')) {
                  let rawDir = r.url.trim().slice(7);
                  try { rawDir = decodeURIComponent(rawDir); } catch {}
                  if (normSaveDir(rawDir) === targetNorm) return true;
                }
              }
              return false;
            };
            if (dir && !savePanelDirMatches(sheetRows, dir)) {
              const nav = await navigateMacGoToFolder(
                v,
                sheetRows,
                dir,
                'Go-to-Folder input did not appear after Cmd+Shift+G; aborting saveSheet without modifying document',
                initial,
              );
              v = nav.view;
              sheetRows = nav.rows;
              if (nav.stayedOpen) {
                throw new Error('Go-to-Folder dialog stayed open or lost target input before navigating; check directory path and retry');
              }
            }
            if (initial.dialogWid > 0 && Number(v?.window_id) !== initial.dialogWid) {
              throw new Error('Save dialog target window changed from ' + initial.dialogWid + ' to ' + (v?.window_id ?? 'none') + '; aborting saveSheet without confirming');
            }
            const nameField =
              sheetRows.find(r => r.role === 'AXTextField' && r.elemId === 'saveAsNameTextField') ||
              sheetRows.find(r => r.role === 'AXTextField' && r.elemId !== 'PathTextField' && /save\\s*as|export\\s*as|file\\s*name|\\bname\\b/i.test(r.name)) ||
              sheetRows.find(r => r.role === 'AXTextField' && r.elemId !== 'PathTextField' && !/search/i.test(r.name));
            if (!nameField) {
              throw new Error('Save dialog file name field not found; aborting saveSheet without confirming');
            }
            const preConfirmModals = new Set([...initial.preExistingWids, ...extractAllModalWindowIds(v)]);
            const receiptToken = await markSaveReceipt(full);
            v = await setField(v, nameField, name);
            let confirmBtn = null;
            if (uiFeatures.save_v2 === true) {
              const curInfo = wmGet(viewParsedInfo, v);
              const curRows = curInfo && curInfo.rows ? mapToSheetRows(curInfo.rows) : [];
              confirmBtn = curRows.find(matchConfirm) || null;
            }
            if (!confirmBtn) {
              const afterSet = await resolveViewRows(v);
              v = afterSet.view;
              confirmBtn = afterSet.rows.find(matchConfirm) || null;
            }
            if (initial.dialogWid > 0 && Number(v?.window_id) !== initial.dialogWid) {
              throw new Error('Save dialog target window changed from ' + initial.dialogWid + ' to ' + (v?.window_id ?? 'none') + '; aborting saveSheet without confirming');
            }
            if (confirmBtn) {
              v = await v.click(confirmBtn.index);
            } else {
              v = await v.press('return');
            }
            recordAppActionResult(v);
            const earlyMacReceipt = uiFeatures.save_v2 === true ? await verifySaveReceipt(receiptToken, 200) : null;
            if (earlyMacReceipt?.verified === true) {
              return {saved: true, pending_dialog: false, path: full, dir, name, window_id: v?.window_id ?? currentWindowId, text: v?.text ?? '', file_receipt: earlyMacReceipt};
            }
            if (allowOverwrite) {
              let afterConfirm = await resolveViewRows(v);
              v = afterConfirm.view;
              let replaceBtn = afterConfirm.rows.find(matchOverwrite);
              const postModalWid = extractAllModalWindowIds(v).find(id => id > 0 && !preConfirmModals.has(id)) || 0;
              if (!replaceBtn && postModalWid > 0) {
                const alertView = await observe({window_id: postModalWid});
                const alertResolved = await resolveViewRows(alertView);
                if (!alertResolved.rows.some(r => r.role === 'AXSheet') || postModalWid === initial.dialogWid) {
                  v = alertResolved.view;
                  afterConfirm = alertResolved;
                  replaceBtn = afterConfirm.rows.find(matchOverwrite);
                }
              }
              if (replaceBtn) {
                v = await v.click(replaceBtn.index);
                recordAppActionResult(v);
              }
            }
            const post = await resolveViewRows(v);
            v = post.view;
            const uiStillOpen = isMacSaveDialogRows(post.rows) ||
              post.rows.some(matchOverwrite) ||
              extractAllModalWindowIds(v).some(id => id === initial.dialogWid || !initial.preExistingWids.has(id));
            const fileReceipt = await verifySaveReceipt(receiptToken, uiStillOpen ? 500 : 150);
            const stillOpen = fileReceipt?.verified === true ? false : uiStillOpen;
            const macOut = {saved: !stillOpen, pending_dialog: stillOpen, path: full, dir, name, window_id: v?.window_id ?? currentWindowId, text: v?.text ?? ''};
            if (fileReceipt?.verified === true) macOut.file_receipt = fileReceipt;
            return macOut;
          }

          if (platform === 'windows') {
            const dlg = await findWindowsDialog(
              optsObj,
              /save|export/i,
              matchConfirm,
              'No Save/Export dialog detected on Windows; open Save As first or pass {openShortcut: ["ctrl", "s"]}',
            );
            const isSeparateDialog = dlg.activeDialogWid !== dlg.ownerWid;
            const receiptToken = await markSaveReceipt(full);
            let v = await setField(dlg.view, dlg.nameField, full);
            const afterSet = await resolveViewRows(v);
            v = afterSet.view;
            const confirmBtn = afterSet.rows.find(matchConfirm);
            if (confirmBtn) {
              v = await v.click(confirmBtn.index);
            } else {
              v = await v.press('return');
            }
            recordAppActionResult(v);
            if (allowOverwrite) {
              const earlyReceipt = await verifySaveReceipt(receiptToken, 0);
              if (!earlyReceipt?.verified) {
                const afterConfirm = await resolveViewRows(v);
                v = afterConfirm.view;
                let yesBtn = afterConfirm.rows.find(matchOverwrite);
                if (!yesBtn) {
                  try {
                    const listedAfter = await c.list_windows({pid});
                    const winsAfter = Array.isArray(listedAfter?.structuredContent?.windows) ? listedAfter.structuredContent.windows : [];
                    const freshWins = winsAfter.filter(w => w && w.is_on_screen !== false && Number(w.window_id) > 0 && !dlg.preExistingWids.has(Number(w.window_id)));
                    const fallbackWins = freshWins.length > 0
                      ? freshWins
                      : winsAfter.filter(w => w && w.is_on_screen !== false && Number(w.window_id) > 0 && Number(w.window_id) !== dlg.ownerWid && Number(w.window_id) !== dlg.activeDialogWid);
                    for (const confirmWin of fallbackWins) {
                      const candConfirmView = await ui.window(pid, Number(confirmWin.window_id)).observe();
                      const candResolved = await resolveViewRows(candConfirmView);
                      const foundYes = candResolved.rows.find(matchOverwrite);
                      if (foundYes) {
                        v = candResolved.view;
                        yesBtn = foundYes;
                        break;
                      }
                    }
                  } catch (confirmErr) {
                    if (!shouldAttachAutoContext(confirmErr)) throw confirmErr;
                  }
                }
                if (yesBtn) {
                  v = await v.click(yesBtn.index);
                  recordAppActionResult(v);
                }
              }
            }
            const post = await resolveViewRows(v);
            v = post.view;
            let uiStillOpen = post.rows.some(matchConfirm) || post.rows.some(matchOverwrite);
            const fileReceipt = await verifySaveReceipt(receiptToken, uiStillOpen ? 500 : 150);
            if (isSeparateDialog && !fileReceipt?.verified) {
              try {
                const postList = await c.list_windows({pid});
                const postWins = Array.isArray(postList?.structuredContent?.windows) ? postList.structuredContent.windows : [];
                uiStillOpen = uiStillOpen || postWins.some(w => w && w.is_on_screen !== false && Number(w.window_id) === dlg.activeDialogWid);
              } catch {
                uiStillOpen = true;
              }
            }
            const stillOpen = fileReceipt?.verified === true ? false : uiStillOpen;
            const winOut = {saved: !stillOpen, pending_dialog: stillOpen, path: full, dir, name, window_id: v?.window_id ?? dlg.activeDialogWid, text: v?.text ?? ''};
            if (fileReceipt?.verified === true) winOut.file_receipt = fileReceipt;
            return winOut;
          }

          const receiptToken = await markSaveReceipt(full);
          const linuxRes = await runLinuxFileDialog(
            optsObj,
            full,
            matchConfirm,
            matchOverwrite,
            allowOverwrite,
            'No Save/Export dialog detected on Linux; open Save dialog first or pass {openShortcut: ["ctrl", "s"]}',
          );
          const fileReceipt = await verifySaveReceipt(receiptToken, linuxRes.stillOpen ? 500 : 150);
          const stillOpen = fileReceipt?.verified === true ? false : linuxRes.stillOpen;
          const linuxOut = {saved: !stillOpen, pending_dialog: stillOpen, path: full, dir, name, window_id: linuxRes.view?.window_id ?? currentWindowId, text: linuxRes.view?.text ?? ''};
          if (fileReceipt?.verified === true) linuxOut.file_receipt = fileReceipt;
          return linuxOut;
        };
      const handle = Object.freeze({
        get pid() { return pid; },
        get windowId() { return currentWindowId; },
        get window_id() { return currentWindowId; },
        windows: () => c.list_windows({pid}),
        window: (wid) => ui.window(pid, wid ?? currentWindowId),
        observe,
        full: fullOpts => observe({ ...(fullOpts && typeof fullOpts === 'object' ? fullOpts : {}), full: true, compact: (fullOpts && typeof fullOpts === 'object' && typeof fullOpts.compact === 'boolean') ? fullOpts.compact : false }),
        waitFor: async (target, opts) => { parseWaitForTarget(target); return runWaitFor(await observe({ full: true, screenshot: false }), observe, target, opts, 'desktop', ui, null, false); },
        wait_for: async (target, opts) => { parseWaitForTarget(target); return runWaitFor(await observe({ full: true, screenshot: false }), observe, target, opts, 'desktop', ui, null, false); },
        expect: async (expectTarget, opts) => {
          parseExpectTarget(expectTarget);
          parseExpectOpts(opts);
          let boundWid = pendingModalWindowId > 0 ? pendingModalWindowId : (modalWindowId > 0 ? modalWindowId : currentWindowId);
          if (!(boundWid > 0)) {
            if (next + 2 > maxCalls) return failExpectCallBudget(expectTarget, opts);
            const listed = await c.list_windows({pid});
            const detectedModal = extractModalWindowId(listed);
            const win = detectedModal > 0 ? null : sortBestWindow(listed?.structuredContent?.windows);
            boundWid = detectedModal > 0 ? detectedModal : (win && Number(win.window_id) > 0 ? Number(win.window_id) : 0);
            if (!(boundWid > 0)) {
              throw new Error('COMPUTER_WINDOW_NOT_FOUND: No visible window found for app ' + safeJsonStringify(target) + ' (pid ' + pid + ')');
            }
          }
          if (next + 1 > maxCalls) {
            return failExpectCallBudget(expectTarget, opts);
          }
          const boundWin = ui.window(pid, boundWid);
          const readOnlyObserve = () => boundWin.observe({ full: true, screenshot: false, wait_poll: true });
          const firstView = await readOnlyObserve();
          return runExpect(firstView, readOnlyObserve, expectTarget, opts, 'desktop', ui, null, true, 1);
        },
        screenshot,
        capture: screenshot,
        zoom,
        bringToFront,
        bring_to_front: bringToFront,
        raiseToFront: bringToFront,
        invokeMenu,
        invoke_menu: invokeMenu,
        saveSheet,
        save_sheet: saveSheet,
        openSheet,
        open_sheet: openSheet,
        click: (...args) => actOnApp('click', args),
        clickAt,
        doubleClick: (...args) => actOnApp('doubleClick', args),
        double_click: (...args) => actOnApp('doubleClick', args),
        openItem: (...args) => actOnApp('openItem', args),
        open_item: (...args) => actOnApp('openItem', args),
        moveItem: (...args) => actOnApp('moveItem', args),
        move_item: (...args) => actOnApp('moveItem', args),
        rightClick: (...args) => actOnApp('rightClick', args),
        right_click: (...args) => actOnApp('rightClick', args),
        clickMany: (...args) => actOnApp('clickMany', args),
        type: (...args) => actOnApp('type', args),
        setValue: (...args) => actOnApp('setValue', args),
        paste: (...args) => actOnApp('paste', args),
        press: (...args) => actOnApp('press', args),
        hotkey: (...args) => actOnApp('hotkey', args),
      });
      wmSet(appHandleLastView, handle, () => lastView);
      if (pid > 0) appHandlesByPID.set(pid, handle);
      return handle;
    },
    memo(key, value) {
      if (typeof key !== 'string' || !/^[A-Za-z0-9_.-]{1,48}$/.test(key)) {
        throw new Error('ui.memo requires a key matching /^[A-Za-z0-9_.-]{1,48}$/');
      }
      if (value !== null && value !== undefined && typeof value !== 'string' && typeof value !== 'number' && typeof value !== 'boolean') {
        throw new Error('ui.memo value must be a scalar string, number, boolean, or null');
      }
      const normalized = value === undefined ? null : (typeof value === 'string' && value.length > 160 ? value.slice(0, 160) : value);
      if (uiFeatures.mask === true) {
        return call(owner, 'memo', 'set', { key, value: normalized });
      }
      return Promise.resolve({ ok: true });
    },
    help(topic = "", methodOrOpts = "") {
      if (typeof topic !== 'string' || topic.length > 256) throw new Error('UI help requires a topic');
      const helpArgs = {};
      if (typeof methodOrOpts === 'string' && methodOrOpts.trim()) {
        if (methodOrOpts.length > 256) throw new Error('UI help method name is too long');
        helpArgs.method = methodOrOpts.trim();
      } else if (methodOrOpts && typeof methodOrOpts === 'object') {
        if (typeof methodOrOpts.method === 'string' && methodOrOpts.method.trim()) {
          helpArgs.method = methodOrOpts.method.trim();
        }
        if (methodOrOpts.full === true) {
          helpArgs.full = true;
        }
      }
      return call(owner, 'help', topic, helpArgs).then(res => {
        if (owner === epoch) lastHelpValue = res;
        return res;
      });
    },
    emit(value) {
      if (owner !== epoch || !active || completed) throw new Error('UI execution is not active');
      const isPreCompacted = Boolean(value && typeof value === 'object' && wmHas(viewCompactWire, value));
      const materialized = materializeWireView(value);
      const copy = clone(materialized);
      const serialized = stringify(copy);
      if (outputSize + serialized.length > maxOutput) {
        failure = 'UI output exceeds byte limit'; resourceFailure = true; throw new Error(failure);
      }
      const size = utf8ByteLength(serialized);
      if (outputSize + size > maxOutput) {
        failure = 'UI output exceeds byte limit'; resourceFailure = true; throw new Error(failure);
      }
      if (emittedDisplayBytes <= maxReturnedText) {
        const itemDisplayBytes = estimateExpandedDisplayBytes(copy, serialized, size, 0);
        if (!isPreCompacted && emittedDisplayBytes + itemDisplayBytes <= maxReturnedText) {
          arrayPush.call(uncompactedOutputSlots, serialized);
        }
        emittedDisplayBytes += itemDisplayBytes;
      }
      outputSize += size; arrayPush.call(outputs, copy);
    }
    });
    return ui;
  };
  Object.defineProperty(globalThis, 'state', { value: Object.create(null) });
  // Scripts habitually log. Console lines join this execution's output within
  // a quarter of its byte budget, so a log never crowds out the return value;
  // later lines are dropped instead of failing the script.
  let consoleBytes = 0;
  const log = (...values) => {
    if (!active || completed) return;
    const line = values.map(value => {
      if (typeof value === 'string') return value;
      if (value instanceof Error) return errorText(value);
      try { return stringify(value) ?? String(value); } catch { return String(value); }
    }).join(' ');
    const size = utf8ByteLength(stringify(line));
    if (consoleBytes + size > Math.floor(maxOutput / 4) || outputSize + size > maxOutput) return;
    consoleBytes += size; outputSize += size; emittedDisplayBytes += utf8ByteLength(line); arrayPush.call(outputs, line);
  };
  Object.defineProperty(globalThis, 'console', { value: Object.freeze({ log, info: log, warn: log, error: log, debug: log }) });
  Object.defineProperty(globalThis, '__uiBridge', { value: Object.freeze({
    restoreHumanSession(text) {
      try { humanPageSession = parse(text); } catch { humanPageSession = null; }
    },
    start(fn) {
      if (active || pending.size) throw new Error('UI runtime is busy');
      queue = []; outputs = []; outputSize = 0; consoleBytes = 0; next = 0;
      uncompactedOutputSlots = []; emittedDisplayBytes = 0;
      execSleepCount = 0; execSleepTotalMs = 0;
      completed = false; failure = ''; failureExpectation = null; resourceFailure = false; finalValue = undefined; lastHelpValue = undefined; active = true;
      fn(makeUI(++epoch)).then(value => { finalValue = value; completed = true; }, error => {
        const text = errorText(error);
        if (
          text === 'UI call limit exceeded' ||
          text === 'UI sleep budget exceeded' ||
          text === 'UI output exceeds byte limit' ||
          text === 'UI value exceeds byte limit' ||
          text.startsWith('InternalError: out of memory')
        ) {
          resourceFailure = true;
        }
        failureExpectation = (error && typeof error === 'object' && wmGet(expectationErrorDetails, error)) || null;
        failure = text; completed = true;
      });
    },
    reply(text) {
      const message = parse(text), item = pending.get(message.id);
      if (!item) throw new Error('Unknown UI reply');
      pending.delete(message.id);
      if (typeof message.error === 'string') {
        const err = new Error(message.error);
        if (message.no_auto_context === true) err.__noAutoContext = true;
        if (typeof message.error_code === 'string' && message.error_code) err.__errorCode = message.error_code;
        if (typeof message.error_snapshot === 'string' && message.error_snapshot) err.__errorSnapshot = message.error_snapshot;
        if (typeof message.error_reason === 'string') err.__errorReason = message.error_reason;
        item.reject(err);
      } else {
        if (message.value && typeof message.value === 'object') {
          if (message.compact_info) wmSet(rawReplyCompact, message.value, message.compact_info);
          if (message.viewport_scope) wmSet(rawReplyViewportScope, message.value, message.viewport_scope);
          if (message.viewport_wire_info) wmSet(rawReplyViewportWire, message.value, message.viewport_wire_info);
        }
        item.resolve(message.value);
      }
    },
    drain() {
      if (failure) {
        const errText = failure;
        const expDetail = failureExpectation;
        const settled = !resourceFailure && !strStartsWith(errText, 'InternalError: out of memory') && pending.size === 0 && queue.length === 0;
        const out = outputs;
        lastHelpValue = undefined;
        if (settled) {
          active = false;
          completed = false;
          finalValue = undefined;
          failure = '';
          failureExpectation = null;
          outputs = [];
          uncompactedOutputSlots = [];
          emittedDisplayBytes = 0;
          outputSize = 0;
          consoleBytes = 0;
        }
        let doneJson = '{"type":"done","error":' + safeJsonStringify(errText);
        if (typeof expDetail === 'string' && strStartsWith(expDetail, '{')) {
          doneJson += ',"expectation":' + expDetail;
        }
        if (settled) doneJson += ',"settled":true';
        doneJson += ',"output":' + safeJsonStringify(out) + ',"human_session":' + safeJsonStringify(humanPageSession) + '}';
        return doneJson;
      }
      if (completed) {
        if (pending.size) return safeJsonStringify({ type: 'done', error: 'UI calls must be awaited before execution completes', human_session: humanPageSession });
        let resolvedFinal = finalValue;
        if (resolvedFinal && typeof resolvedFinal === 'object' && wmHas(appHandleLastView, resolvedFinal)) {
          const latestView = wmGet(appHandleLastView, resolvedFinal)();
          if (latestView) resolvedFinal = latestView;
        } else if (resolvedFinal === undefined && outputs.length === 0 && lastHelpValue !== undefined) {
          resolvedFinal = lastHelpValue;
        }
        const finalWasPreCompacted = Boolean(resolvedFinal && typeof resolvedFinal === 'object' && wmHas(viewCompactWire, resolvedFinal));
        resolvedFinal = materializeWireView(resolvedFinal);
        const value = clone(resolvedFinal);
        const serializedValue = stringify(value);
        if (outputSize + serializedValue.length > maxOutput || outputSize + utf8ByteLength(serializedValue) > maxOutput) {
          throw new Error('UI output exceeds byte limit');
        }
        const valueFitsModelCap =
          !finalWasPreCompacted &&
          (typeof value !== 'string' || (value.length <= maxReturnedText && utf8ByteLength(value) <= maxReturnedText)) &&
          !(value && typeof value === 'object' && typeof value.text === 'string' && (value.text.length > maxReturnedText || utf8ByteLength(value.text) > maxReturnedText));
        const uncompactedSerializedOutputs = uncompactedOutputSlots.length > 0 ? uncompactedOutputSlots.join('\\n') : '';
        for (const entry of windowRowCaches.values()) {
          if (!entry.snapshotId || !entry.canDeliverComplete || !entry.deliveryText) continue;
          const encodedBody = stringify(entry.deliveryText).slice(1, -1);
          if (!encodedBody) continue;
          if (
            (valueFitsModelCap && serializedValue.includes(encodedBody)) ||
            (uncompactedSerializedOutputs && uncompactedSerializedOutputs.includes(encodedBody))
          ) {
            entry.deliveredToModel = true;
          }
        }
        lastHelpValue = undefined;
        uncompactedOutputSlots = [];
        emittedDisplayBytes = 0;
        active = false;
        return stringify({
          type: 'done',
          value,
          output: outputs,
          human_session: humanPageSession,
        });
      }
      if (queue.length) return safeJsonStringify(arrayShift.call(queue));
      return '';
    }
  }) });
})`);

let persistedHumanSession = null;

async function initGuest(preserveSession = false) {
  clearSleepTimer();
  sleepCount = 0;
  sleepTotalMs = 0;
  if (!preserveSession) {
    persistedHumanSession = null;
  }
  if (guest) {
    try {
      guest.dispose();
    } catch {
      // Old VM is discarded regardless of disposal error.
    }
    guest = null;
  }
  unhandled = 0;
  guest = await QuickJS.create({
    ...options,
    intrinsics: Intrinsics.ALL & ~Intrinsics.EVAL,
    onUnhandledRejection(_promise, _reason, handled) {
      unhandled += handled ? -1 : 1;
    },
  });
  deadline = Infinity;
  guest.withScope(() => {
    using initBridge = guest.evalBytecode(bridgeBytecode);
    using hostUtf8Fn = guest.newFunction("__hostUtf8Bytes", (strHandle) =>
      guest.newNumber(Buffer.byteLength(strHandle.toString(), "utf8")),
    );
    using hostCompactWinFn = guest.newFunction(
      "__hostCompactWindow",
      (rawHandle, ignoreDeltaHandle) =>
        guest.newString(
          formatCompactWindowTree(
            rawHandle.toString(),
            Boolean(
              ignoreDeltaHandle &&
              !ignoreDeltaHandle.isUndefined &&
              ignoreDeltaHandle.toString() === "true",
            ),
          ),
        ),
    );
    using hostParseRowsFn = guest.newFunction(
      "__hostParseWindowRows",
      (rawHandle, isDiffHandle, includeRawHandle) =>
        guest.newString(
          hostParseWindowRows(
            rawHandle.toString(),
            Boolean(
              isDiffHandle &&
              !isDiffHandle.isUndefined &&
              isDiffHandle.toString() === "true",
            ),
            Boolean(
              includeRawHandle &&
              !includeRawHandle.isUndefined &&
              includeRawHandle.toString() === "true",
            ),
          ),
        ),
    );
    using bootResult = guest.callFunction(
      initBridge,
      guest.undefined,
      hostUtf8Fn,
      hostCompactWinFn,
      hostParseRowsFn,
    );
    void bootResult;
    guest.executePendingJobs();
  });
  if (preserveSession && persistedHumanSession) {
    evaluate(
      `__uiBridge.restoreHumanSession(${JSON.stringify(JSON.stringify(persistedHumanSession))})`,
      Infinity,
    );
  }
}

await initGuest();

let currentCode = "";
const errorHintModifier = limits.platform === "darwin" ? "cmd" : "ctrl";
function annotateGuestError(errMessage) {
  if (typeof errMessage !== "string") {
    return errMessage;
  }
  if (errMessage.startsWith("ReferenceError: setTimeout is not defined")) {
    return `${errMessage} (setTimeout is unavailable in this sandbox; actions settle automatically, or use await v.waitFor(...) to wait for a UI condition)`;
  }
  if (
    /^ReferenceError:\s*['"]?(?:v|app|w|win|p|page)['"]?\s+is\s+(?:not defined|not initialized)\b|^ReferenceError:\s*cannot access\s+['"]?(?:v|app|w|win|p|page)['"]?\s+before initialization/i.test(
      errMessage,
    )
  ) {
    return `${errMessage} (local variables do not persist across ui_exec calls; re-bind const app = await ui.app('...') and let v = await app.observe() in each call, or store data on state.*)`;
  }
  if (!errMessage.startsWith("TypeError: not a function")) {
    return errMessage;
  }
  if (/\.(?:text|url|title)\s*\(/.test(currentCode)) {
    return `${errMessage} (v.text, v.url, and v.title are plain strings, not functions; read them without ())`;
  }
  if (
    /(?:^|[^\w$.])ui\.(?:click|doubleClick|double_click|openItem|open_item|moveItem|move_item|rightClick|right_click|clickMany|press|type|type_text|press_key|hotkey|run_actions|run_script|set_value|setValue|paste|observe|screenshot|capture|zoom|bring_to_front|bringToFront|invoke_menu|invokeMenu|list_windows|get_window_state)\s*\(/.test(
      currentCode,
    )
  ) {
    return `${errMessage} (ui has no such direct method; call v.click/v.type/v.press/v.hotkey(['${errorHintModifier}','s']) on an observed view v, or call ui.computer.<method>({...}))`;
  }
  if (
    /(?:^|[^\w$.])(?!computer\b)[A-Za-z_$][\w$]*\.(?:press_key|type_text|run_script|set_value|run_actions|get_window_state|list_windows|pickMenuItem)\s*\(/.test(
      currentCode,
    )
  ) {
    const menuHint =
      limits.platform === "darwin" ? " v.invokeMenu([...])," : "";
    return `${errMessage} (use v.press(key), v.hotkey(['${errorHintModifier}','s']), v.paste(text), v.type(text),${menuHint} or ui.computer.<method>({...}))`;
  }
  if (
    /\blist_windows\b/.test(currentCode) &&
    /\.(?:find|filter|map|forEach)\s*\(/.test(currentCode)
  ) {
    return `${errMessage} (list_windows returns {structuredContent: {windows: [...]}}; iterate res.structuredContent.windows)`;
  }
  return errMessage;
}

const interactivePageRoles = wordSet(
  "button link textbox searchbox combobox listbox option checkbox radio switch slider spinbutton menuitem menuitemcheckbox menuitemradio tab treeitem summary",
);
const primaryControlPageRoles = wordSet(
  "textbox searchbox combobox listbox checkbox radio switch slider spinbutton button menuitem menuitemcheckbox menuitemradio tab",
);
const landmarkPageRoles = wordSet(
  "heading dialog alertdialog alert status progressbar meter timer",
);
const namedSectionPageRoles = wordSet("region navigation main banner form");
function stripPriorSnapshotBlocks(prefix) {
  if (!prefix || !/(?:^|\n)### Snapshot\n```yaml\n/.test(prefix)) {
    return { cleanPrefix: prefix, hadPriorSnapshot: false };
  }
  let stripped = prefix.replace(
    /(?:^|\n)### Snapshot\n```yaml\n(?:```(?=\n|$)|[\s\S]*?(?:\n```(?=\n|$)|$))\n?/g,
    "\n",
  );
  const pageHeaderRe = /(?:^|\n)### Page(?=\n|$)/g;
  let match;
  let lastPageIdx = -1;
  while ((match = pageHeaderRe.exec(stripped)) !== null) {
    lastPageIdx = match.index + (stripped[match.index] === "\n" ? 1 : 0);
  }
  if (lastPageIdx >= 0) {
    stripped = stripped.slice(lastPageIdx);
  } else {
    stripped = stripped.replace(/^\n+/, "");
  }
  if (stripped && !stripped.endsWith("\n")) stripped += "\n";
  return { cleanPrefix: stripped, hadPriorSnapshot: true };
}
function extractHostPageSnapBounds(normalized) {
  const snap = findLastSnapshotYaml(normalized);
  if (snap) return snap;
  const allLines = normalized.split("\n");
  let firstTreeIdx = -1;
  let lastTreeIdx = -1;
  let treeLines = 0;
  for (let i = 0; i < allLines.length; i++) {
    const trimmed = allLines[i].trimStart();
    if (!trimmed) continue;
    const isHeader =
      /^(?:###\s|-\s+Page (?:URL|Title):|Page (?:URL|Title):|Viewport:|Note:)/i.test(
        trimmed,
      );
    if (!isHeader && trimmed.startsWith("- ")) {
      if (firstTreeIdx < 0) firstTreeIdx = i;
      lastTreeIdx = i;
      treeLines++;
    }
  }
  if (firstTreeIdx < 0 || treeLines === 0) return null;
  const prefixLines = allLines.slice(0, firstTreeIdx);
  const bodyLines = allLines.slice(firstTreeIdx, lastTreeIdx + 1);
  const bodyStart =
    prefixLines.length > 0 ? prefixLines.join("\n").length + 1 : 0;
  const body = bodyLines.join("\n");
  const bodyEnd = bodyStart + body.length;
  return { start: bodyStart, bodyStart, bodyEnd, body, fenced: false };
}
function formatCompactPageSnapshot(rawText) {
  if (typeof rawText !== "string" || !rawText) return rawText;
  const normalized =
    rawText.indexOf("\r") >= 0 ? rawText.replace(/\r\n/g, "\n") : rawText;
  const snap = extractHostPageSnapBounds(normalized);
  if (!snap) return rawText;
  const { cleanPrefix, hadPriorSnapshot } = snap.fenced
    ? stripPriorSnapshotBlocks(normalized.slice(0, snap.start))
    : { cleanPrefix: normalized.slice(0, snap.start), hadPriorSnapshot: false };
  const rawLines = snap.body ? snap.body.split("\n") : [];
  let nonEmptyLines = 0;
  let totalRefs = 0;
  for (const l of rawLines) {
    if (l.trim().length > 0) {
      nonEmptyLines++;
      if (/\[ref=[a-zA-Z0-9_-]+\]/.test(l)) totalRefs++;
    }
  }
  if (
    nonEmptyLines <= COMPACT_BYPASS_LINES &&
    nonEmptyLines <= MAX_COMPACT_VIEW_ITEMS &&
    totalRefs <= MAX_COMPACT_VIEW_ITEMS &&
    Buffer.byteLength(snap.body, "utf8") < COMPACT_BYPASS_BYTES
  ) {
    return hadPriorSnapshot
      ? cleanPrefix + normalized.slice(snap.start)
      : rawText;
  }
  const nodes = [];
  const stack = [];
  let anyTruncated = false;
  for (let i = 0; i < rawLines.length; i++) {
    const line = rawLines[i];
    const trimmed = line.trimStart();
    if (!trimmed) continue;
    const indent = line.length - trimmed.length;
    while (stack.length > 0 && stack[stack.length - 1].indent >= indent) {
      stack.pop();
    }
    const parent = stack.length > 0 ? stack[stack.length - 1] : null;
    let row = trimmed;
    if (row.startsWith("- '")) {
      const quoted = /^- '((?:[^']|'')*)'(?=:|$)/.exec(row);
      if (quoted) {
        row =
          "- " + quoted[1].replace(/''/g, "'") + row.slice(quoted[0].length);
      }
    }
    const propMatch = /^-\s+\/(url|placeholder):\s*(.*)$/.exec(row);
    if (propMatch) {
      if (parent) {
        if (propMatch[1] === "url") parent.urlProp = propMatch[2].trim();
        else if (propMatch[1] === "placeholder")
          parent.placeholderProp = propMatch[2].trim();
      }
      continue;
    }
    const textMatch = /^-\s+text:\s*(.*)$/.exec(row);
    if (textMatch) {
      let val = textMatch[1].trim();
      if (
        (val.startsWith('"') && val.endsWith('"')) ||
        (val.startsWith("'") && val.endsWith("'"))
      ) {
        val = val.slice(1, -1);
      }
      if (!parent || !parent.inAriaHidden) {
        nodes.push({
          idx: nodes.length,
          kind: "text",
          indent,
          textVal: val,
          inDialog: Boolean(parent && parent.inDialog),
          inAriaHidden: false,
          hasElementChild: false,
        });
      }
      continue;
    }
    const elemMatch = /^-\s+([^\s"[\]:]+)(.*)$/.exec(row);
    if (!elemMatch) continue;
    const role = elemMatch[1].toLowerCase();
    let rest = elemMatch[2];
    let quotedName = "";
    const nameMatch = /^\s+("(?:[^"\\]|\\.)*")/.exec(rest);
    if (nameMatch) {
      quotedName = nameMatch[1];
      rest = rest.slice(nameMatch[0].length);
    }
    let ref = "";
    const keptAttrs = [];
    let ariaHidden = false,
      cursorPointer = false,
      focused = false,
      selected = false,
      checked = false,
      expanded = false,
      modal = false;
    const attrRe = /\s+\[([^\][\n]+)\]/g;
    let am;
    let lastAttrEnd = 0;
    while ((am = attrRe.exec(rest)) !== null) {
      if (
        am.index !== lastAttrEnd &&
        rest.slice(lastAttrEnd, am.index).trim() !== ""
      )
        break;
      lastAttrEnd = am.index + am[0].length;
      const attr = am[1].trim();
      if (attr.startsWith("ref=")) {
        ref = attr.slice(4);
      } else if (attr === "aria-hidden") {
        ariaHidden = true;
      } else if (attr === "cursor=pointer") {
        cursorPointer = true;
      } else {
        const lowAttr = attr.toLowerCase();
        if (lowAttr === "focused") focused = true;
        else if (lowAttr === "selected") selected = true;
        else if (lowAttr === "checked" || lowAttr.startsWith("checked="))
          checked = true;
        else if (lowAttr === "expanded" || lowAttr.startsWith("expanded="))
          expanded = true;
        else if (lowAttr === "modal") modal = true;
        keptAttrs.push("[" + attr + "]");
      }
    }
    const afterAttrs = rest.slice(lastAttrEnd);
    let inlineVal = "";
    const colonMatch = /^:\s+(.+)$/.exec(afterAttrs);
    if (colonMatch) inlineVal = colonMatch[1].trim();
    if (parent) parent.hasElementChild = true;
    const inDialog = Boolean(
      (parent && parent.inDialog) ||
      role === "dialog" ||
      role === "alertdialog" ||
      modal,
    );
    const inAriaHidden = Boolean((parent && parent.inAriaHidden) || ariaHidden);
    const node = {
      idx: nodes.length,
      kind: "elem",
      indent,
      role,
      quotedName,
      ref,
      keptAttrs,
      cursorPointer,
      focused,
      selected,
      checked,
      expanded,
      inlineVal,
      urlProp: "",
      placeholderProp: "",
      inDialog,
      inAriaHidden,
      hasElementChild: false,
    };
    nodes.push(node);
    stack.push(node);
  }
  const candidates = [];
  let textCount = 0;
  let totalMeaningfulItems = 0;
  for (const n of nodes) {
    if (n.inAriaHidden && !(interactivePageRoles.has(n.role) && n.quotedName))
      continue;
    if (n.kind === "text") {
      const preview = truncateCompactPreview(n.textVal, 180);
      if (!preview.text || isPurePunctuation(preview.text)) continue;
      totalMeaningfulItems++;
      if (textCount >= 80) {
        anyTruncated = true;
        continue;
      }
      if (preview.truncated) anyTruncated = true;
      textCount++;
      candidates.push({
        idx: n.idx,
        kind: "text",
        tier: n.inDialog ? 0 : 4,
        line:
          (n.inDialog ? "  " : "") + "- text: " + JSON.stringify(preview.text),
      });
      continue;
    }
    const isInteractive =
      interactivePageRoles.has(n.role) ||
      (n.cursorPointer && Boolean(n.quotedName || n.inlineVal)) ||
      n.focused ||
      n.selected ||
      n.checked ||
      n.expanded;
    const isLandmark =
      landmarkPageRoles.has(n.role) ||
      (namedSectionPageRoles.has(n.role) &&
        Boolean(n.quotedName) &&
        n.quotedName.length <= 120);
    let keep = false;
    if (isInteractive || isLandmark) {
      keep = true;
    } else if (!n.hasElementChild || n.inlineVal) {
      const rawLeaf = n.inlineVal || unquoteRowField(n.quotedName || "");
      const preview = truncateCompactPreview(rawLeaf, 180);
      if (preview.text && !isPurePunctuation(preview.text)) {
        keep = true;
      }
    }
    if (!keep) continue;
    totalMeaningfulItems++;
    let tier = 4;
    if (n.inDialog) tier = 0;
    else if (
      n.focused ||
      n.selected ||
      n.checked ||
      n.expanded ||
      n.role === "alert" ||
      n.role === "status"
    )
      tier = 1;
    else if (primaryControlPageRoles.has(n.role)) tier = 2;
    else if (n.role === "heading") tier = 3;
    const parts = [
      (n.inDialog && n.role !== "dialog" && n.role !== "alertdialog"
        ? "  - "
        : "- ") + n.role,
    ];
    if (n.quotedName) {
      const unquoted = unquoteRowField(n.quotedName);
      if (unquoted.length > 160 && !isInteractive) {
        const preview = truncateCompactPreview(unquoted, 160);
        anyTruncated = true;
        parts.push(JSON.stringify(preview.text));
      } else {
        parts.push(n.quotedName);
      }
    }
    for (const a of n.keptAttrs) parts.push(a);
    if (n.ref) parts.push("[ref=" + n.ref + "]");
    if (n.cursorPointer && n.role === "generic") parts.push("[cursor=pointer]");
    let rendered = parts.join(" ");
    if (n.inlineVal) {
      const preview = truncateCompactPreview(n.inlineVal, 180);
      if (preview.truncated) anyTruncated = true;
      rendered += ": " + preview.text;
    } else if (
      n.role === "link" &&
      n.urlProp &&
      n.urlProp !== "javascript:void(0)" &&
      n.urlProp !== "#"
    ) {
      const u = n.urlProp.length > 160 ? n.urlProp.slice(0, 160) : n.urlProp;
      rendered += ":\n" + (n.inDialog ? "    " : "  ") + "- /url: " + u;
    } else if (n.placeholderProp && !n.quotedName) {
      const preview = truncateCompactPreview(n.placeholderProp, 80);
      rendered +=
        ":\n" +
        (n.inDialog ? "    " : "  ") +
        "- /placeholder: " +
        preview.text;
    }
    candidates.push({
      idx: n.idx,
      kind: "elem",
      tier,
      line: rendered,
    });
  }
  const totalCount = Math.max(totalRefs, totalMeaningfulItems);
  const outLines = selectCompactCandidates(
    candidates,
    totalCount,
    anyTruncated,
  );
  const snapLead = normalized.slice(snap.start, snap.bodyStart);
  const suffix = normalized.slice(snap.bodyEnd);
  const sep = suffix.length > 0 && suffix[0] !== "\n" ? "\n" : "";
  return cleanPrefix + snapLead + outLines.join("\n") + sep + suffix;
}
function stripSnapshotAndPageFromPart(rawPartText) {
  const norm = rawPartText.replace(/\r\n/g, "\n");
  const withoutSnap = norm.replace(
    /(?:^|\n)### Snapshot\n```yaml\n(?:```(?=\n|$)|[\s\S]*?(?:\n```(?=\n|$)|$))\n?/g,
    "\n",
  );
  const withoutPage = withoutSnap.replace(
    /(?:^|\n)### Page\n(?:- [^\n]*\n)*(?:Viewport:[^\n]*\n?)?/g,
    "\n",
  );
  const lines = withoutPage.split("\n");
  const kept = lines.filter((l) => !/\[ref=[a-zA-Z0-9_-]+\]/.test(l));
  return kept.join("\n").trim();
}
function computeReplyCompactInfo(value) {
  if (!value || typeof value !== "object" || !Array.isArray(value.content)) {
    return null;
  }
  const parts = value.content;
  const winIdx = parts.findIndex(
    (p) =>
      p &&
      p.type === "text" &&
      typeof p.text === "string" &&
      (p.text.startsWith("window_id=") || p.text.startsWith('Window "')),
  );
  if (winIdx >= 0) {
    const rawPart = parts[winIdx].text;
    const compacted = formatCompactWindowTree(rawPart, false);
    if (compacted !== rawPart) {
      return {
        surface: "window",
        text: compacted,
        partText: compacted,
        rawPartIndex: winIdx,
      };
    }
    return null;
  }
  let lastSnapIdx = -1;
  for (let i = parts.length - 1; i >= 0; i--) {
    const p = parts[i];
    if (p && p.type === "text" && typeof p.text === "string") {
      const norm =
        p.text.indexOf("\r") >= 0 ? p.text.replace(/\r\n/g, "\n") : p.text;
      if (
        findLastSnapshotYaml(norm) !== null ||
        /\[ref=[a-zA-Z0-9_-]+\]/.test(norm)
      ) {
        lastSnapIdx = i;
        break;
      }
    }
  }
  if (lastSnapIdx < 0) {
    for (let i = parts.length - 1; i >= 0; i--) {
      const p = parts[i];
      if (p && p.type === "text" && typeof p.text === "string") {
        const norm =
          p.text.indexOf("\r") >= 0 ? p.text.replace(/\r\n/g, "\n") : p.text;
        if (extractHostPageSnapBounds(norm) !== null) {
          lastSnapIdx = i;
          break;
        }
      }
    }
  }
  if (lastSnapIdx < 0) return null;
  const compactParts = [];
  let partsChanged = false;
  for (let i = 0; i < parts.length; i++) {
    const p = parts[i];
    if (
      i < lastSnapIdx &&
      p &&
      p.type === "text" &&
      typeof p.text === "string"
    ) {
      const norm =
        p.text.indexOf("\r") >= 0 ? p.text.replace(/\r\n/g, "\n") : p.text;
      if (
        /(?:^|\n)### Snapshot\n```yaml\n/.test(norm) ||
        /\[ref=[a-zA-Z0-9_-]+\]/.test(norm)
      ) {
        partsChanged = true;
        const remainder = stripSnapshotAndPageFromPart(norm);
        if (remainder) {
          compactParts.push({ ...p, text: remainder });
        }
        continue;
      }
    }
    if (i === lastSnapIdx) {
      const compactedSnap = formatCompactPageSnapshot(p.text);
      if (compactedSnap !== p.text) partsChanged = true;
      compactParts.push({ ...p, text: compactedSnap });
      continue;
    }
    compactParts.push(p);
  }
  const rawJoined = parts
    .filter((p) => p && p.type === "text" && typeof p.text === "string")
    .map((p) => p.text)
    .join("\n");
  const compactedJoined = compactParts
    .filter((p) => p && p.type === "text" && typeof p.text === "string")
    .map((p) => p.text)
    .join("\n");
  if (partsChanged || compactedJoined !== rawJoined) {
    return {
      surface: "page",
      text: compactedJoined,
      partText: compactedJoined,
      rawPartIndex: -1,
      compactParts,
    };
  }
  return null;
}
function applyViewportNoteToSnapshotPart(
  partText,
  mode,
  omitted,
  above,
  below,
  sliceBody,
) {
  const normalized =
    partText.indexOf("\r") >= 0 ? partText.replace(/\r\n/g, "\n") : partText;
  const snap = findLastSnapshotYaml(normalized);
  if (!snap) return null;
  const note =
    omitted > 0
      ? mode === "viewport"
        ? `- Viewport: ${omitted} elements outside the viewport are not shown (${above} above, ${below} below). Scroll with v.scroll(deltaY) or call await v.full() for the whole page.`
        : `- Viewport: ${omitted} elements outside the viewport are not shown (${above} above, ${below} below). Scroll with v.scroll(deltaY) to bring them into view; v.text inside the script holds the whole page.`
      : mode === "viewport"
        ? "- Viewport: some off-viewport content is omitted. Scroll with v.scroll(deltaY) or call await v.full() for the whole page."
        : "- Viewport: some off-viewport content is omitted. Scroll with v.scroll(deltaY) to bring it into view; v.text inside the script holds the whole page.";
  const nextBody = mode === "slice" ? sliceBody : snap.body;
  let afterCloseFence = snap.bodyEnd;
  if (snap.body === "" && normalized.startsWith("```", snap.bodyStart)) {
    afterCloseFence = snap.bodyStart + 3;
  } else if (normalized.startsWith("\n```", snap.bodyEnd)) {
    afterCloseFence = snap.bodyEnd + 4;
  }
  const suffix = normalized.slice(afterCloseFence);
  const { cleanPrefix } = stripPriorSnapshotBlocks(
    normalized.slice(0, snap.start),
  );
  const headerAndFence = normalized.slice(snap.start, snap.bodyStart);
  const fencedBody = nextBody ? nextBody + "\n```" : "```";
  return cleanPrefix + headerAndFence + fencedBody + "\n" + note + suffix;
}
function formatErrorSnapshotForAutoContext(rawSnapshot) {
  const compacted = formatCompactPageSnapshot(rawSnapshot);
  if (compacted.length <= 4000) return compacted;
  const normalized =
    compacted.indexOf("\r") >= 0 ? compacted.replace(/\r\n/g, "\n") : compacted;
  const snap = extractHostPageSnapBounds(normalized);
  if (!snap || !snap.body) return compacted;
  const lines = snap.body.split("\n");
  const dialogLines = [];
  const otherLines = [];
  let inDialogIndent = -1;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const trimmed = line.trimStart();
    if (!trimmed) continue;
    const indent = line.length - trimmed.length;
    if (inDialogIndent >= 0 && indent > inDialogIndent) {
      dialogLines.push(line);
      continue;
    }
    inDialogIndent = -1;
    if (/^-\s+(?:alert)?dialog\b/.test(trimmed)) {
      inDialogIndent = indent;
      dialogLines.push(line);
      continue;
    }
    otherLines.push(line);
  }
  if (!dialogLines.length) return compacted;
  const header = normalized.slice(0, snap.bodyStart);
  const tail = normalized.slice(snap.bodyEnd);
  return header + dialogLines.concat(otherLines).join("\n") + tail;
}
function prepareHostReplyForBridge(message) {
  if (typeof message.error === "string") {
    if (typeof message.error_snapshot === "string" && message.error_snapshot) {
      const compacted = formatErrorSnapshotForAutoContext(
        message.error_snapshot,
      );
      if (compacted !== message.error_snapshot) {
        return { ...message, error_snapshot: compacted };
      }
    }
    return message;
  }
  if (!message.value || typeof message.value !== "object") {
    return message;
  }
  const rawMeta = message.value._meta;
  const rawVp =
    rawMeta && typeof rawMeta === "object" ? rawMeta.viewportScope : null;
  const hasFrameURLs = Boolean(
    rawMeta && typeof rawMeta === "object" && "frameURLs" in rawMeta,
  );
  if (!rawVp || typeof rawVp !== "object") {
    let cleanMsg = message;
    if (hasFrameURLs) {
      const restMeta = { ...rawMeta };
      delete restMeta.frameURLs;
      cleanMsg = { ...message, value: { ...message.value, _meta: restMeta } };
    }
    const compactInfo = computeReplyCompactInfo(cleanMsg.value);
    return compactInfo ? { ...cleanMsg, compact_info: compactInfo } : cleanMsg;
  }
  const restMeta = { ...rawMeta };
  delete restMeta.viewportScope;
  delete restMeta.frameURLs;
  const cleanedValue = { ...message.value, _meta: restMeta };
  const mode = rawVp.mode === "viewport" ? "viewport" : "slice";
  const omitted =
    Number.isSafeInteger(rawVp.omitted) && rawVp.omitted > 0
      ? rawVp.omitted
      : 0;
  const above =
    Number.isSafeInteger(rawVp.above) && rawVp.above > 0 ? rawVp.above : 0;
  const below =
    Number.isSafeInteger(rawVp.below) && rawVp.below > 0 ? rawVp.below : 0;
  const pruned =
    rawVp.pruned === true || rawVp.complete === false || omitted > 0;
  const complete = !pruned;
  const viewportScopeMeta = { mode, complete, pruned, omitted, above, below };
  let viewportWireInfo = null;
  if (
    pruned &&
    (mode === "viewport" || typeof rawVp.snapshot === "string") &&
    Array.isArray(cleanedValue.content) &&
    cleanedValue.content.length > 0
  ) {
    const parts = cleanedValue.content;
    let lastSnapIdx = -1;
    for (let i = parts.length - 1; i >= 0; i--) {
      const p = parts[i];
      if (p && p.type === "text" && typeof p.text === "string") {
        const norm =
          p.text.indexOf("\r") >= 0 ? p.text.replace(/\r\n/g, "\n") : p.text;
        if (findLastSnapshotYaml(norm) !== null) {
          lastSnapIdx = i;
          break;
        }
      }
    }
    if (lastSnapIdx >= 0) {
      const updatedPartText = applyViewportNoteToSnapshotPart(
        parts[lastSnapIdx].text,
        mode,
        omitted,
        above,
        below,
        typeof rawVp.snapshot === "string" ? rawVp.snapshot : "",
      );
      if (typeof updatedPartText === "string") {
        const rawParts = [];
        const compactParts = [];
        for (let i = 0; i < parts.length; i++) {
          const p = parts[i];
          if (
            i < lastSnapIdx &&
            p &&
            p.type === "text" &&
            typeof p.text === "string"
          ) {
            const norm =
              p.text.indexOf("\r") >= 0
                ? p.text.replace(/\r\n/g, "\n")
                : p.text;
            if (
              /(?:^|\n)### Snapshot\n```yaml\n/.test(norm) ||
              /\[ref=[a-zA-Z0-9_-]+\]/.test(norm)
            ) {
              const remainder = stripSnapshotAndPageFromPart(norm);
              if (remainder) {
                rawParts.push({ ...p, text: remainder });
                compactParts.push({ ...p, text: remainder });
              }
              continue;
            }
          }
          if (i === lastSnapIdx) {
            rawParts.push({ ...p, text: updatedPartText });
            compactParts.push({
              ...p,
              text: formatCompactPageSnapshot(updatedPartText),
            });
            continue;
          }
          rawParts.push(p);
          compactParts.push(p);
        }
        const rawJoined = rawParts
          .filter((p) => p && p.type === "text" && typeof p.text === "string")
          .map((p) => p.text)
          .join("\n");
        const compactJoined = compactParts
          .filter((p) => p && p.type === "text" && typeof p.text === "string")
          .map((p) => p.text)
          .join("\n");
        viewportWireInfo = {
          surface: "page",
          mode,
          text: compactJoined,
          partText: compactJoined,
          rawPartIndex: -1,
          compactParts,
          ...(compactJoined !== rawJoined
            ? { rawText: rawJoined, rawParts }
            : {}),
        };
      }
    }
  }
  const compactInfo = viewportWireInfo
    ? null
    : computeReplyCompactInfo(cleanedValue);
  return {
    ...message,
    value: cleanedValue,
    viewport_scope: viewportScopeMeta,
    ...(viewportWireInfo ? { viewport_wire_info: viewportWireInfo } : {}),
    ...(compactInfo ? { compact_info: compactInfo } : {}),
  };
}
function pump() {
  if (dead || !active || waiting) return;
  if (process.memoryUsage().rss > limits.rssBytes)
    return fail("UI RSS supervision limit exceeded");
  const text = evaluate(drain);
  if (typeof text !== "string") throw new Error("Invalid UI bridge result");
  if (!text) return;
  if (Buffer.byteLength(text) >= limits.maxProtocolBytes)
    throw new Error("UI protocol frame exceeds byte limit");
  const message = JSON.parse(text);
  if (message.type === "sleep") {
    if (!Number.isSafeInteger(message.id) || message.id >= 0) {
      return fail("Invalid UI sleep message");
    }
    const sleepId = message.id;
    const sleepExec = execution;
    const delay = Math.max(
      10,
      Math.min(2000, Math.round(Number(message.ms) || 200)),
    );
    if (
      sleepCount + 1 > MAX_EXEC_SLEEPS ||
      sleepTotalMs + delay > MAX_EXEC_SLEEP_MS
    ) {
      return fail("UI sleep budget exceeded");
    }
    sleepCount += 1;
    sleepTotalMs += delay;
    waiting = sleepId;
    clearSleepTimer();
    sleepTimer = setTimeout(() => {
      sleepTimer = null;
      if (dead || !active || waiting !== sleepId || execution !== sleepExec)
        return;
      waiting = 0;
      try {
        evaluate(
          "__uiBridge.reply(" +
            JSON.stringify(JSON.stringify({ id: sleepId, value: true })) +
            ")",
        );
        pump();
      } catch (error) {
        fail(`UI protocol or execution failed: ${error?.message ?? error}`);
      }
    }, delay);
    return;
  }
  if (message.type === "call") waiting = message.id;
  else if (message.type === "done") {
    active = false;
    if ("human_session" in message) {
      persistedHumanSession = message.human_session || null;
      delete message.human_session;
    }

    if (typeof message.error === "string") {
      message.error = annotateGuestError(message.error);
    }
    currentCode = "";
  } else throw new Error("Invalid UI bridge message");
  send({ ...message, execution });
}
async function receive(message) {
  if (dead) return;
  if (message.type === "reset") {
    if (active || waiting) throw new Error("Invalid UI reset while active");
    if (process.memoryUsage().rss > limits.rssBytes)
      return fail("UI RSS supervision limit exceeded");
    currentCode = "";
    await initGuest(message.preserve_session === true);
    send({ type: "reset_ok" });
    return;
  }
  if (message.type === "exec") {
    if (
      active ||
      waiting ||
      typeof message.code !== "string" ||
      !Number.isSafeInteger(message.execution)
    )
      throw new Error("Invalid UI execution");
    const wrappedSource =
      '__uiBridge.start(async function(ui) {\n"use strict";\n' +
      message.code +
      "\n})";
    let bytecode;
    deadline = performance.now() + limits.pumpMs;
    try {
      bytecode =
        typeof compiler.withScope === "function"
          ? compiler.withScope(() => compiler.compile(wrappedSource))
          : compiler.compile(wrappedSource);
    } catch (compileErr) {
      const rawMsg = String(compileErr?.message ?? compileErr);
      if (
        compileErr instanceof SyntaxError ||
        rawMsg.startsWith("SyntaxError:") ||
        rawMsg.startsWith("Compilation error: SyntaxError:")
      ) {
        const rawErr = rawMsg.startsWith("Compilation error: ")
          ? rawMsg.slice("Compilation error: ".length)
          : rawMsg;
        currentCode = message.code;
        const annotated = annotateGuestError(rawErr);
        currentCode = "";
        send({
          type: "done",
          execution: message.execution,
          error: annotated,
          settled: true,
          output: [],
        });
        return;
      }
      throw compileErr;
    } finally {
      deadline = Infinity;
    }
    execution = message.execution;
    currentCode = message.code;
    sleepCount = 0;
    sleepTotalMs = 0;
    active = true;
    evaluate(bytecode);
  } else if (message.type === "reply") {
    if (
      !active ||
      !waiting ||
      sleepTimer !== null ||
      message.execution !== execution ||
      message.id !== waiting
    )
      throw new Error("Invalid UI reply");
    waiting = 0;
    const bridgeReply = prepareHostReplyForBridge(message);
    const serializedReply = JSON.stringify(bridgeReply);
    deadline = performance.now() + limits.pumpMs;
    try {
      guest.withScope(() => {
        using bridgeObj = guest.global.getProp("__uiBridge");
        using replyFn = bridgeObj.getProp("reply");
        using argStr = guest.newString(serializedReply);
        using res = guest.callFunction(replyFn, bridgeObj, argStr);
        void res;
        guest.executePendingJobs();
        if (unhandled > 0)
          throw new Error("UI unhandled asynchronous rejection");
      });
    } finally {
      deadline = Infinity;
    }
  } else throw new Error("Invalid UI request");
  pump();
}
let input = Buffer.alloc(0);
let messageChain = Promise.resolve();
process.stdin.on("data", (chunk) => {
  if (dead) return;
  try {
    input = Buffer.concat([input, chunk]);
    const lines = [];
    for (;;) {
      const end = input.indexOf(10);
      if (end === -1) break;
      if (end >= limits.maxProtocolBytes)
        throw new Error("UI protocol frame exceeds byte limit");
      lines.push(input.subarray(0, end).toString("utf8"));
      input = input.subarray(end + 1);
    }
    if (input.length >= limits.maxProtocolBytes)
      throw new Error("UI protocol frame exceeds byte limit");
    for (const line of lines) {
      const parsed = JSON.parse(line);
      messageChain = messageChain
        .then(() => receive(parsed))
        .catch((error) =>
          fail(`UI protocol or execution failed: ${error?.message ?? error}`),
        );
    }
  } catch (error) {
    fail(`UI protocol or execution failed: ${error?.message ?? error}`);
  }
});
process.stdin.on("end", () => {
  dead = true;
  clearSleepTimer();
  process.exitCode = 0;
});
process.on("unhandledRejection", () =>
  fail("UI unhandled asynchronous rejection"),
);
const supervision = setInterval(() => {
  if (dead) {
    clearInterval(supervision);
    return;
  }
  try {
    if (process.memoryUsage().rss > limits.rssBytes)
      return fail("UI RSS supervision limit exceeded");
    pump();
  } catch {
    fail("UI execution exceeded its CPU or serialization budget");
  }
}, 10);
supervision.unref();
send({ type: "ready" });
