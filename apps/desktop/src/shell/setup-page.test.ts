// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  minNvidiaDriverForCuda,
  nvidiaGpuFamilyKeyForComputeCapability,
} from "@linger/service-kit/nvidia-driver";
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { Language } from "../i18n/language.js";
import zhCN from "../i18n/locales/zh-CN.json" with { type: "json" };
import { localizePage } from "../i18n/page.js";
import {
  NVIDIA_DRIVER_DOWNLOAD_URL,
  NVIDIA_DRIVER_GUIDE_URL,
  type SetupCommand,
  type SetupLocalAccount,
  type SetupLocalModelsCheck,
  type SetupModelOption,
  type SetupReason,
  type SetupRuntimeRow,
  type SetupState,
} from "../shared/setup.js";

import { setupMessages } from "./setup.messages.js";

const shellFile = (name: string) =>
  readFileSync(
    path.join(path.dirname(fileURLToPath(import.meta.url)), name),
    "utf8",
  );
const rawPage = shellFile("setup.html");
const messagesRuntime = shellFile("messages.html");
const PASSWORD = "a-private-password";

const state = (
  phase: SetupState["localServer"]["phase"],
  account?: SetupLocalAccount,
): SetupState => ({
  platform: "linux",
  version: "1.0.0",
  serverUrl: "http://localhost:3000",
  signedIn: phase === "ready",
  enrolled: phase === "ready",
  displayName: "Desk",
  preventSleep: false,
  openAtLogin: false,
  folders: [],
  localServer: {
    available: true,
    phase,
    message: "",
    steps: ["prepare", "services", "connect", "agents"],
    step: phase === "ready" ? "agents" : "services",
    progress: phase === "ready" ? 1 : 0.5,
    attempt: 1,
    localModels: { state: "unavailable" },
    location: { path: "~/.simplexai", custom: false },
    keys: { composio: false },
    ...(account ? { account } : {}),
  },
});

// A loaded page keeps its timers, including a once-a-second render while
// installing, so a page from an earlier test would redraw its own state into
// the next test's document. Each test stops the previous page's timers first.
let stopPage = () => {};

// Loads the setup page with a fake main process, mid-install by default.
const openPage = async (
  initial: SetupState = state("installing"),
  step = "installing",
  language: Language = "en",
  // How long the welcome's intro plays; none unless a test watches it.
  introMs = 0,
) => {
  stopPage();
  const intervals: ReturnType<typeof setInterval>[] = [];
  const timeouts: ReturnType<typeof setTimeout>[] = [];
  stopPage = () => {
    intervals.forEach(clearInterval);
    timeouts.forEach(clearTimeout);
  };
  // The page as setup-window.ts serves it.
  const page = localizePage(rawPage, messagesRuntime, setupMessages, language);
  const [, body] = /<body[^>]*>([\s\S]*)<\/body>/.exec(page)!;
  const [, script] = /<script>([\s\S]*)<\/script>/.exec(body!)!;
  document.body.innerHTML = body!.replace(/<script>[\s\S]*<\/script>/, "");
  let listener: ((next: SetupState) => void) | undefined;
  let current = initial;
  const run = vi.fn(async (_command: SetupCommand) => current);
  // jsdom has no layout, so it has no scrollIntoView; a failed install
  // reveals its actions with it on the next frame.
  Element.prototype.scrollIntoView ??= () => {};
  Object.assign(window, {
    matchMedia: () => ({ matches: true }),
    lingerSetup: {
      introMs,
      nvidiaDriverDownloadUrl: NVIDIA_DRIVER_DOWNLOAD_URL,
      nvidiaDriverGuideUrl: NVIDIA_DRIVER_GUIDE_URL,
      minDriverForCuda: minNvidiaDriverForCuda,
      gpuFamilyKeyForComputeCapability: nvidiaGpuFamilyKeyForComputeCapability,
      getState: async () => current,
      onState: (callback: (next: SetupState) => void) => {
        listener = callback;
        return () => {};
      },
      run,
    },
  });
  new Function("setInterval", "setTimeout", script!)(
    (...args: Parameters<typeof setInterval>) => {
      const id = setInterval(...args);
      intervals.push(id);
      return id;
    },
    (...args: Parameters<typeof setTimeout>) => {
      const id = setTimeout(...args);
      timeouts.push(id);
      return id;
    },
  );
  await vi.waitFor(() =>
    expect(
      document.querySelector(`section[data-step="${step}"].active`),
    ).not.toBeNull(),
  );
  const push = (next: SetupState) => {
    current = next;
    listener!(next);
  };
  return { run, push };
};

const $ = (id: string) => document.getElementById(id)!;

beforeEach(() => {
  document.body.innerHTML = "";
  for (const key of Object.keys(document.body.dataset))
    delete document.body.dataset[key];
});

describe("setup page finish screen", () => {
  it("shows a passwordless ready screen without exposing local sign-in credentials", async () => {
    const { push, run } = await openPage();
    push(state("ready", { email: "admin@gmail.com" }));
    expect(
      document.querySelector('section[data-step="ready"].active'),
    ).not.toBeNull();
    expect($("ready-title").textContent).toBe("Linger is ready");
    expect(document.getElementById("ready-sub")).toBeNull();
    expect(document.getElementById("account")).toBeNull();
    expect(document.getElementById("account-toggle")).toBeNull();
    expect(document.getElementById("account-email")).toBeNull();
    expect(document.getElementById("account-password")).toBeNull();
    expect(document.getElementById("account-change")).toBeNull();
    expect(document.body.textContent).not.toContain("admin@gmail.com");
    expect(document.body.textContent).not.toContain(PASSWORD);

    $("open").click();
    await vi.waitFor(() => expect(run).toHaveBeenCalledWith({ op: "finish" }));
  });

  it("keeps credentials hidden even when the backend reports an account notice", async () => {
    const { push } = await openPage();
    push(
      state("ready", {
        error:
          "The local account file must be private and owned by the current user (chmod 600).",
      }),
    );
    expect(document.getElementById("account")).toBeNull();
    expect(document.body.textContent).not.toContain("chmod 600");
    expect($("open")).not.toBeNull();
  });
});

const GB = 1024 ** 3;
const capable: SetupLocalModelsCheck = {
  state: "checked",
  eligible: true,
  memoryBytes: 64 * GB,
  diskFreeBytes: 400 * GB,
  gpu: "RTX 4090",
  model: {
    name: "qwen3-8b",
    downloadBytes: 6 * GB,
    diskBytes: 8 * GB,
    memoryBytes: 12 * GB,
  },
  recommendation: "local-models",
};
const small: SetupLocalModelsCheck = {
  state: "checked",
  eligible: false,
  memoryBytes: 8 * GB,
  diskFreeBytes: 100 * GB,
  reasons: [{ code: "plan-unavailable" }],
  recommendation: "codex",
};
// The tool's own words, which the page must never show.
const TOOL_WORDS = "GPU service owners unknown; explicit sharing";
const reason = (fields: SetupReason): SetupReason =>
  ({ ...fields, message: TOOL_WORDS }) as SetupReason;
// The model fits the hardware, but other programs hold its memory now.
const held: SetupLocalModelsCheck = {
  state: "checked",
  eligible: false,
  blockedNow: true,
  memoryBytes: 16 * GB,
  diskFreeBytes: 400 * GB,
  model: {
    name: "qwen3-8b",
    downloadBytes: 6 * GB,
    diskBytes: 8 * GB,
    memoryBytes: 12 * GB,
  },
  reasons: [reason({ code: "free-memory-required" })],
  recommendation: "codex",
};
const welcome = (
  localModels: SetupLocalModelsCheck,
  localServer: Partial<SetupState["localServer"]> = {},
): SetupState => {
  const base = state("idle");
  return {
    ...base,
    localServer: { ...base.localServer, localModels, ...localServer },
  };
};
const installed = (run: ReturnType<typeof vi.fn>) =>
  run.mock.calls
    .map(([command]) => command as SetupCommand)
    .filter((command) => command.op === "local.start");
// What the computer has of each subscription runtime.
const row = (
  runtime: SetupRuntimeRow["runtime"],
  fields: Partial<SetupRuntimeRow> = {},
): SetupRuntimeRow => ({
  runtime,
  installed: false,
  signedIn: false,
  state: "idle",
  ...fields,
});
const rows = (
  claude: Partial<SetupRuntimeRow> = {},
  codex: Partial<SetupRuntimeRow> = {},
  pi: Partial<SetupRuntimeRow> = {},
  antigravity: Partial<SetupRuntimeRow> = {},
) => [
  row("claude", claude),
  row("codex", codex),
  row("pi", pi),
  row("antigravity", antigravity),
];
const card = (value: string) =>
  document.querySelector<HTMLButtonElement>(
    `.source-card[data-value="${value}"]`,
  )!;
const runtimeRow = (runtime: string) =>
  document.querySelector<HTMLElement>(
    `.choice.runtime[data-runtime="${runtime}"]`,
  )!;
const inRow = (runtime: string, selector: string) =>
  runtimeRow(runtime).querySelector<HTMLElement>(selector)!;
const stage = () =>
  document.querySelector<HTMLElement>('section[data-step="welcome"]')!.dataset
    .stage;
// Picks a source on step 1 and goes on to its settings.
const open = (value: string) => {
  card(value).click();
  $("source-continue").click();
};
const button = (id: string) => $(id) as HTMLButtonElement;

describe("setup page two-step welcome", () => {
  it("names Claude Code and Codex with their vendors' marks", async () => {
    await openPage(welcome({ state: "checking" }), "welcome");
    expect(inRow("claude", ".tile svg.brand path").getAttribute("fill")).toBe(
      "#D97757",
    );
    expect(inRow("codex", ".tile img.brand").getAttribute("src")).toBe(
      "codex.png",
    );
  });

  it("keeps body unready until the first render so scene and topbar never flash first", async () => {
    stopPage();
    expect(rawPage).toMatch(
      /body:not\(\[data-ready\]\)\s*\{\s*background:\s*#fbfbf9;/,
    );
    expect(rawPage).toMatch(
      /body:not\(\[data-ready\]\)\s*\.scene,\s*body:not\(\[data-ready\]\)\s*\.topbar\s*\{\s*display:\s*none;/,
    );
    const page = localizePage(rawPage, messagesRuntime, setupMessages, "en");
    const [, body] = /<body[^>]*>([\s\S]*)<\/body>/.exec(page)!;
    const [, script] = /<script>([\s\S]*)<\/script>/.exec(body!)!;
    document.body.innerHTML = body!.replace(/<script>[\s\S]*<\/script>/, "");
    let resolveState!: (next: SetupState) => void;
    let listener: ((next: SetupState) => void) | undefined;
    Object.assign(window, {
      matchMedia: () => ({ matches: true }),
      lingerSetup: {
        introMs: 80,
        nvidiaDriverDownloadUrl: NVIDIA_DRIVER_DOWNLOAD_URL,
        nvidiaDriverGuideUrl: NVIDIA_DRIVER_GUIDE_URL,
        minDriverForCuda: minNvidiaDriverForCuda,
        gpuFamilyKeyForComputeCapability:
          nvidiaGpuFamilyKeyForComputeCapability,
        getState: () =>
          new Promise<SetupState>((resolve) => {
            resolveState = resolve;
          }),
        onState: (callback: (next: SetupState) => void) => {
          listener = callback;
          return () => {};
        },
        run: vi.fn(async () => welcome({ state: "checking" })),
      },
    });
    const intervals: ReturnType<typeof setInterval>[] = [];
    const timeouts: ReturnType<typeof setTimeout>[] = [];
    stopPage = () => {
      intervals.forEach(clearInterval);
      timeouts.forEach(clearTimeout);
    };
    new Function("setInterval", "setTimeout", script!)(
      (...args: Parameters<typeof setInterval>) => {
        const id = setInterval(...args);
        intervals.push(id);
        return id;
      },
      (...args: Parameters<typeof setTimeout>) => {
        const id = setTimeout(...args);
        timeouts.push(id);
        return id;
      },
    );
    expect(document.body.dataset.ready).toBeUndefined();
    expect(document.body.dataset.look).toBeUndefined();

    // The main process pushes a state when the window shows, often before
    // getState answers (it refreshes permissions and sign-in first). The
    // page has no step yet and must not draw that state.
    listener!({ ...welcome({ state: "checking" }), windowShown: true });
    expect(document.body.dataset.ready).toBeUndefined();
    expect(document.body.dataset.look).toBeUndefined();

    resolveState({ ...welcome({ state: "checking" }), windowShown: false });
    await vi.waitFor(() =>
      expect(
        document.querySelector('section[data-step="welcome"].active'),
      ).not.toBeNull(),
    );
    expect(document.body.dataset.ready).toBe("true");
    expect(document.body.dataset.look).toBe("wizard");
    expect(document.body.dataset.chrome).toBe("off");

    // Non-wizard steps keep data-ready="true" without data-look="wizard" so
    // scene and topbar display normally.
    document.querySelector<HTMLElement>('[data-go="server"]')?.click();
    listener!({
      ...welcome({ state: "checking" }),
      signedIn: true,
      enrolled: false,
    });
    expect(document.body.dataset.ready).toBe("true");
    expect(document.body.dataset.look).toBeUndefined();
  });

  it("holds the welcome intro until windowShown becomes true, then starts INTRO_MS and hands off", async () => {
    expect(rawPage).toMatch(
      /\.intro\[data-intro="waiting"\]\s*\{\s*opacity:\s*0;/,
    );
    const { push } = await openPage(
      { ...welcome({ state: "checking" }), windowShown: false },
      "welcome",
      "en",
      80,
    );
    expect(stage()).toBe("intro");
    expect($("welcome-checking").hidden).toBe(false);
    expect($("welcome-checking").dataset.intro).toBe("waiting");
    expect($("intro-title").textContent).toBe("Welcome to Linger");
    await new Promise((resolve) => setTimeout(resolve, 140));
    expect(stage()).toBe("intro");
    expect($("welcome-checking").dataset.intro).toBe("waiting");
    push({ ...welcome({ state: "checking" }), windowShown: true });
    expect(stage()).toBe("intro");
    expect($("welcome-checking").dataset.intro).toBe("playing");
    await vi.waitFor(() => expect(stage()).toBe("choose"), { timeout: 2000 });
    expect($("welcome-checking").dataset.intro).toBeUndefined();
  });

  it("counts INTRO_MS from the intro's first frame, not from when it was asked to play", async () => {
    // A busy renderer: the intro's animations stay pending until a frame is
    // drawn, which here is when the test resolves `ready`.
    let firstFrame!: () => void;
    const ready = new Promise<void>((resolve) => {
      firstFrame = resolve;
    });
    const animate = vi.fn(() => ({
      ready,
      finished: new Promise(() => {}),
      cancel: () => {},
    }));
    const original = Object.getOwnPropertyDescriptor(
      Element.prototype,
      "animate",
    );
    Object.defineProperty(Element.prototype, "animate", {
      configurable: true,
      value: animate,
    });
    try {
      await openPage(
        { ...welcome({ state: "checking" }), windowShown: true },
        "welcome",
        "en",
        80,
      );
      expect(stage()).toBe("intro");
      expect($("welcome-checking").dataset.intro).toBe("playing");
      expect(animate).toHaveBeenCalled();
      // Well past INTRO_MS with no frame drawn: the intro is still showing.
      await new Promise((resolve) => setTimeout(resolve, 200));
      expect(stage()).toBe("intro");
      firstFrame();
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(stage()).toBe("intro");
      await vi.waitFor(() => expect(stage()).toBe("choose"), { timeout: 2000 });
    } finally {
      if (original)
        Object.defineProperty(Element.prototype, "animate", original);
      else delete (Element.prototype as { animate?: unknown }).animate;
    }
  });

  it("holds the welcome intro while hidden and starts once document visibility becomes visible", async () => {
    const original = Object.getOwnPropertyDescriptor(
      document,
      "visibilityState",
    );
    let visibility: DocumentVisibilityState = "hidden";
    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      get: () => visibility,
    });
    try {
      await openPage(
        { ...welcome({ state: "checking" }), windowShown: true },
        "welcome",
        "en",
        80,
      );
      expect(stage()).toBe("intro");
      await new Promise((resolve) => setTimeout(resolve, 140));
      expect(stage()).toBe("intro");
      visibility = "visible";
      document.dispatchEvent(new Event("visibilitychange"));
      expect(stage()).toBe("intro");
      await vi.waitFor(() => expect(stage()).toBe("choose"), { timeout: 2000 });
    } finally {
      if (original)
        Object.defineProperty(document, "visibilityState", original);
      else delete (document as { visibilityState?: unknown }).visibilityState;
    }
  });

  it("plays the welcome, then offers the three sources while the check still runs", async () => {
    const { run, push } = await openPage(
      welcome({ state: "checking" }),
      "welcome",
      "en",
      // Long enough to look at the intro on a busy machine.
      1500,
    );
    expect(stage()).toBe("intro");
    // The orb and a welcome: no words about the check.
    expect($("welcome-checking").hidden).toBe(false);
    expect($("intro-title").textContent).toBe("Welcome to Linger");
    const shown = () =>
      $("welcome-checking")
        .textContent!.replace($("intro-title").textContent!, "")
        .trim();
    expect(shown()).toBe("");
    expect(document.getElementById("checking-skip")).toBeNull();
    expect(document.body.textContent).not.toContain("Choose now");
    expect($("welcome-checking").getAttribute("aria-label")).toBe(
      "Getting ready",
    );
    expect($("stage-bar").hidden).toBe(true);
    expect($("local-setup").hidden).toBe(true);
    expect($("step-label").textContent).toBe("");
    // The runtime rows are read once, for step 2.
    expect(run).toHaveBeenCalledWith({ op: "local.runtimes.check" });
    // The intro hands off by itself; the check is still running.
    await vi.waitFor(() => expect(stage()).toBe("choose"), { timeout: 5000 });
    expect($("step-label").textContent).toBe("Step 1 of 3");
    // No step marks in the corner; the step is read out, not drawn.
    expect(document.querySelector("#pips, .pips")).toBeNull();
    expect($("welcome-checking").hidden).toBe(true);
    expect($("source-grid").hidden).toBe(false);
    // The local model can be picked and says, quietly, that it is checked.
    expect(card("local").disabled).toBe(false);
    expect(card("local").dataset.pending).toBe("true");
    expect($("source-local-about").textContent).toBe("Checking this computer…");
    expect(card("byok").disabled).toBe(false);
    expect(card("subscription").getAttribute("aria-checked")).toBe("true");
    expect($("plan-why").hidden).toBe(true);
    expect(card("local").querySelector(".spinner")).toBeNull();
    // The first run downloads the localmodels tool; no word of it.
    push(
      welcome({
        state: "checking",
        download: { completed: 12 * 1024 ** 2, total: 69 * 1024 ** 2 },
      }),
    );
    expect(document.body.textContent).not.toContain("setup tools");
    expect($("source-local-about").textContent).toBe("Checking this computer…");
    // The answer settles the advice once, onto the local model.
    push(welcome(capable));
    expect(card("local").getAttribute("aria-checked")).toBe("true");
    expect(card("local").dataset.pending).toBe("false");
    expect(card("local").tabIndex).toBe(0);
    expect(card("subscription").tabIndex).toBe(-1);
    // A title and one short line per card; no badges, no subtitle.
    expect(document.querySelector(".source-rec, .source-pill")).toBeNull();
    expect(
      document.querySelector(
        '[data-step="welcome"] :is(.eyebrow:not(.behind), .lead)',
      ),
    ).toBeNull();
    expect($("welcome-title").textContent).toBe("Create your first agent");
    expect($("welcome-lead").hidden).toBe(true);
    expect($("source-local-about").textContent).toBe(
      "Running AI models on this device",
    );
    expect(card("byok").querySelector("b")!.textContent).toBe("Model API key");
    expect($("source-byok-about").textContent).toBe(
      "Connect with your own model API key",
    );
    expect($("source-sub-about").textContent).toBe(
      "Use your existing AI subscription",
    );
    expect($("source-sub-about").textContent).not.toMatch(/ChatGPT|Claude/i);
    expect(document.body.textContent).not.toContain("BYOK");
    expect($("source-continue").hidden).toBe(false);
    expect($("local-install").hidden).toBe(true);
    expect($("plan-line").textContent).toBe("");
    // Step 1 offers no way off to a team server.
    expect(document.getElementById("team")).toBeNull();
    expect(
      [
        ...document.querySelectorAll<HTMLElement>(
          '[data-step="welcome"] [data-go="server"]',
        ),
      ].filter((el) => !el.closest("[hidden]")),
    ).toEqual([]);
    expect(document.body.textContent).not.toContain("team server");
    // Settled: a later sign-in does not move it again.
    push(
      welcome(capable, {
        runtimes: rows({}, { installed: true, signedIn: true }),
      }),
    );
    expect(card("local").getAttribute("aria-checked")).toBe("true");
    expect(installed(run)).toEqual([]);
  });

  it("never moves a card the person picked when the check answers", async () => {
    const { push } = await openPage(welcome({ state: "checking" }), "welcome");
    expect(stage()).toBe("choose");
    card("byok").click();
    push(welcome(capable));
    expect(card("byok").getAttribute("aria-checked")).toBe("true");
    expect(card("local").getAttribute("aria-checked")).toBe("false");
  });

  it("goes on to the local model while it is checked, and fills its card in", async () => {
    const { run, push } = await openPage(
      welcome({ state: "checking" }),
      "welcome",
    );
    open("local");
    expect(stage()).toBe("settings");
    expect($("welcome-title").textContent).toBe("Local model");
    // The card's outline, quietly shimmering; nothing to change or install.
    expect($("local-row").dataset.pending).toBe("true");
    expect($("local-row").getAttribute("aria-busy")).toBe("true");
    expect($("local-model-name").textContent).toBe("");
    expect($("local-model-sub").textContent).toBe("Checking this computer…");
    expect($("local-model-why-row").hidden).toBe(true);
    expect(button("model-change").disabled).toBe(true);
    expect(button("local-install").disabled).toBe(true);
    push(welcome(capable));
    expect($("local-row").dataset.pending).toBe("false");
    expect($("local-model-name").textContent).toBe("qwen3-8b");
    expect(button("local-install").disabled).toBe(false);
    $("local-install").click();
    await vi.waitFor(() =>
      expect(installed(run)[0]).toMatchObject({ runtime: "local" }),
    );
  });

  it("keeps Continue off a local model the check turned down", async () => {
    const { push } = await openPage(welcome({ state: "checking" }), "welcome");
    card("local").click();
    expect(button("source-continue").disabled).toBe(false);
    push(welcome(small));
    // The pick stays where the person put it, and says why it can't go on.
    expect(card("local").getAttribute("aria-checked")).toBe("true");
    expect(card("local").disabled).toBe(true);
    expect($("source-local-about").textContent).toBe("Not available here");
    expect($("plan-why").hidden).toBe(false);
    expect(button("source-continue").disabled).toBe(true);
    card("subscription").click();
    expect(button("source-continue").disabled).toBe(false);
  });

  it("says briefly when the check failed, and the other sources still work", async () => {
    const { push, run } = await openPage(
      welcome({ state: "checking" }),
      "welcome",
    );
    push(
      welcome(
        { state: "unavailable" },
        { runtimes: rows({}, { installed: true, signedIn: true }) },
      ),
    );
    expect(card("local").disabled).toBe(true);
    expect(card("local").dataset.pending).toBe("false");
    expect($("plan-why").textContent).toBe("Couldn't check this computer.");
    expect(card("byok").disabled).toBe(false);
    expect(card("subscription").getAttribute("aria-checked")).toBe("true");
    open("subscription");
    $("local-install").click();
    await vi.waitFor(() =>
      expect(installed(run)[0]).toMatchObject({ runtime: "subscription" }),
    );
  });

  it("lets BYOK and a subscription go on while the check runs", async () => {
    const { run } = await openPage(
      welcome(
        { state: "checking" },
        { runtimes: rows({}, { installed: true, signedIn: true }) },
      ),
      "welcome",
    );
    open("subscription");
    expect(stage()).toBe("settings");
    expect(button("local-install").disabled).toBe(false);
    $("local-install").click();
    await vi.waitFor(() =>
      expect(installed(run)[0]).toMatchObject({ runtime: "subscription" }),
    );
    expect(installed(run)[0]).not.toHaveProperty("model");
  });

  it("installs the local model with Pi from its settings", async () => {
    const { run } = await openPage(welcome(capable), "welcome");
    $("source-continue").click();
    expect(stage()).toBe("settings");
    expect($("step-label").textContent).toBe("Step 2 of 3");
    expect($("welcome-title").textContent).toBe("Local model");
    expect($("local-row").hidden).toBe(false);
    expect($("subscription-row").hidden).toBe(true);
    expect($("byok-row").hidden).toBe(true);
    expect($("local-model-name").textContent).toBe("qwen3-8b");
    expect($("plan-line").textContent).toBe("");
    expect(button("local-install").disabled).toBe(false);
    $("local-install").click();
    await vi.waitFor(() => expect(installed(run)).toHaveLength(1));
    const [command] = installed(run);
    expect(command).toMatchObject({ op: "local.start", runtime: "local" });
    // The installation makes its own sign-in account, as before.
    expect(command).not.toHaveProperty("account");
    expect(command).not.toHaveProperty("keys");
  });

  it("goes back to the sources with Back or Escape, and on with Enter", async () => {
    await openPage(welcome(capable), "welcome");
    open("subscription");
    expect(stage()).toBe("settings");
    expect($("welcome-title").textContent).toBe("Subscription");
    $("source-back").click();
    expect(stage()).toBe("choose");
    expect(card("subscription").getAttribute("aria-checked")).toBe("true");
    card("subscription").dispatchEvent(
      new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }),
    );
    expect(card("local").getAttribute("aria-checked")).toBe("true");
    card("local").dispatchEvent(
      new KeyboardEvent("keydown", { key: "Enter", bubbles: true }),
    );
    expect(stage()).toBe("settings");
    expect($("welcome-title").textContent).toBe("Local model");
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
    expect(stage()).toBe("choose");
  });

  it("picks the subscription when a runtime is signed in already", async () => {
    await openPage(
      welcome(capable, {
        runtimes: rows({}, { installed: true, signedIn: true }),
      }),
      "welcome",
    );
    expect(card("subscription").getAttribute("aria-checked")).toBe("true");
    expect($("source-sub-about").textContent).toBe(
      "Use your existing AI subscription",
    );
  });

  it("holds a local model that needs free memory and checks again on request", async () => {
    const { run } = await openPage(welcome(held), "welcome");
    expect(card("local").disabled).toBe(true);
    expect($("source-local-about").textContent).toBe("Temporarily unavailable");
    expect(card("subscription").getAttribute("aria-checked")).toBe("true");
    expect($("plan-why").textContent).toBe(
      "Not enough free memory. Close other apps.",
    );
    expect($("local-card-item").contains($("plan-why"))).toBe(true);
    expect($("local-card-item").contains($("local-recheck"))).toBe(true);
    expect(card("local").contains($("local-recheck"))).toBe(false);
    expect(document.querySelector(".wz-aux")!.contains($("plan-why"))).toBe(
      false,
    );
    expect(
      document.querySelector(".wz-aux")!.contains($("local-recheck")),
    ).toBe(false);
    expect($("local-card-item").dataset.hasWhy).toBe("true");
    expect($("local-card-item").dataset.actions).toBe("recheck");
    expect($("local-recheck").hidden).toBe(false);
    $("local-recheck").click();
    await vi.waitFor(() =>
      expect(run).toHaveBeenCalledWith({ op: "local.recheck" }),
    );
    // The held reason stays on step 1.
    $("source-continue").click();
    expect($("plan-why").hidden).toBe(true);
    expect($("local-recheck").hidden).toBe(true);
  });

  it("says how much memory a held local model needs and how much is free", async () => {
    const withCounts = (reasons: SetupReason[]): SetupLocalModelsCheck => ({
      ...held,
      freeMemory: {
        ramAvailableBytes: 2899102924,
        ramRequiredBytes: 13689304433,
        vramFreeBytes: 3 * GB,
        vramRequiredBytes: 9 * GB,
      },
      reasons,
    });
    // The GPU and the RAM each name what is free and what the install needs.
    await openPage(
      welcome(
        withCounts([
          reason({
            code: "gpu-memory-required",
            gpuIndex: 1,
            freeBytes: 3 * GB,
            requiredBytes: 9 * GB,
          }),
          reason({
            code: "free-memory-required",
            freeBytes: 2899102924,
            requiredBytes: 13689304433,
          }),
        ]),
      ),
      "welcome",
    );
    expect($("plan-why").textContent).toBe(
      "Other programs are using GPU 1's memory (3.0 GB free, 9.0 GB needed). Close apps using the GPU. Not enough free memory (qwen3-8b needs 12.7 GB, 2.7 GB available). Close other apps and try again.",
    );
    expect($("source-local-about").textContent).toBe("Temporarily unavailable");
    expect(document.body.textContent).not.toContain(TOOL_WORDS);

    // Without a target model name, fall back to the generic free-memory copy.
    const { model: _omitModel, ...heldWithoutModel } = held;
    await openPage(
      welcome({
        ...heldWithoutModel,
        freeMemory: {
          ramAvailableBytes: 2899102924,
          ramRequiredBytes: 13689304433,
        },
        reasons: [
          reason({
            code: "free-memory-required",
            freeBytes: 2899102924,
            requiredBytes: 13689304433,
          }),
        ],
      }),
      "welcome",
    );
    expect($("plan-why").textContent).toBe(
      "Not enough free memory (2.7 GB free, 12.7 GB needed). Close other apps.",
    );

    // Localized zh-CN model-named memory message and fallback.
    await openPage(
      welcome({
        ...held,
        model: {
          name: "Spark X2.6 4B",
          library: "spark-x2.6-4b-q4km:Q4_K_M",
          downloadBytes: 3 * GB,
          diskBytes: 3 * GB,
          memoryBytes: Math.round(6.2 * GB),
        },
        freeMemory: {
          ramAvailableBytes: Math.round(5.5 * GB),
          ramRequiredBytes: Math.round(6.2 * GB),
        },
        reasons: [
          reason({
            code: "free-memory-required",
            freeBytes: Math.round(5.5 * GB),
            requiredBytes: Math.round(6.2 * GB),
          }),
        ],
      }),
      "welcome",
      "zh-CN",
    );
    expect($("plan-why").textContent).toBe(
      zhCN.setup.reasonFreeMemoryModel
        .replace("{model}", "Spark X2.6 4B")
        .replace("{needed}", "6.2 GB")
        .replace("{free}", "5.5 GB"),
    );
    expect($("local-recheck").hidden).toBe(false);
  });

  it("installs a promoted non-recommended fitting model, drops unfitting pickedModel on recheck, and surfaces why an unfitting option disables Continue", async () => {
    const promoted: SetupLocalModelsCheck = {
      state: "checked",
      eligible: true,
      memoryBytes: 16 * GB,
      totalMemoryBytes: 16 * GB,
      availableMemoryBytes: Math.round(8.3 * GB),
      diskFreeBytes: 200 * GB,
      model: {
        name: "Spark X2.6 4B",
        library: "spark-x2.6-4b-q4km:Q4_K_M",
        downloadBytes: Math.round(2.8 * GB),
        diskBytes: Math.round(2.8 * GB),
        memoryBytes: Math.round(4.8 * GB),
      },
      models: [
        {
          library: "ornith-1.5-9b:Q4_K_M",
          name: "Ornith 1.5 9B (Q4_K_M)",
          displayName: "Ornith 1.5 9B",
          quant: "Q4_K_M",
          downloadBytes: Math.round(5.5 * GB),
          memoryBytes: Math.round(9.5 * GB),
          fits: false,
          needsMemoryBytes: Math.round(12.4 * GB),
          recommended: true,
        },
        {
          library: "spark-x2.6-4b-q4km:Q4_K_M",
          name: "Spark X2.6 4B (Q4_K_M)",
          displayName: "Spark X2.6 4B",
          publisher: "XHToken",
          quant: "Q4_K_M",
          downloadBytes: Math.round(2.8 * GB),
          memoryBytes: Math.round(4.8 * GB),
          fits: true,
          quality: 44,
          decodeTokS: 82.4,
        },
        {
          library: "qwen3-4b:Q4_K_M",
          name: "Qwen3 4B (Q4_K_M)",
          displayName: "Qwen3 4B",
          publisher: "Qwen",
          quant: "Q4_K_M",
          downloadBytes: Math.round(2.6 * GB),
          memoryBytes: Math.round(4.5 * GB),
          fits: true,
          quality: 40,
          decodeTokS: 88,
        },
      ],
      recommendation: "local-models",
    };
    const base = welcome(promoted);
    const { run, push } = await openPage(base, "welcome");

    expect(card("local").disabled).toBe(false);
    expect($("plan-why").hidden).toBe(true);
    expect($("local-recheck").hidden).toBe(true);

    open("local");
    expect($("local-model-name").textContent).toBe("Spark X2.6 4B");
    expect($("local-model-why-row").hidden).toBe(true);
    expect(button("settings-continue").disabled).toBe(false);

    // Clicking Install on a promoted non-recommended model passes its library id.
    $("local-install").click();
    await vi.waitFor(() =>
      expect(installed(run)[0]).toMatchObject({
        op: "local.start",
        runtime: "local",
        model: "spark-x2.6-4b-q4km:Q4_K_M",
      }),
    );
    run.mockClear();

    // Pick Qwen3 4B in the picker, then simulate a recheck where Qwen3 4B no
    // longer fits and modelCheck was cleared: Step 2 must fall back to Spark.
    $("model-change").click();
    const qwenRow = document.querySelector<HTMLButtonElement>(
      '#model-list .mrow[data-library="qwen3-4b:Q4_K_M"]',
    )!;
    qwenRow.click();
    await vi.waitFor(() =>
      expect(run).toHaveBeenCalledWith({
        op: "local.model.check",
        model: "qwen3-4b:Q4_K_M",
      }),
    );
    expect($("local-model-name").textContent).toBe("Qwen3 4B");

    const afterRecheck: SetupLocalModelsCheck = {
      ...promoted,
      models: promoted.models!.map((option) =>
        option.library === "qwen3-4b:Q4_K_M"
          ? { ...option, fits: false, needsMemoryBytes: Math.round(9 * GB) }
          : option,
      ),
    };
    push({
      ...welcome(afterRecheck),
      localServer: {
        ...welcome(afterRecheck).localServer,
        modelCheck: undefined,
      },
    });
    expect($("local-model-name").textContent).toBe("Spark X2.6 4B");
    expect(button("settings-continue").disabled).toBe(false);
    expect($("local-model-why-row").hidden).toBe(true);
    run.mockClear();
    $("local-install").click();
    await vi.waitFor(() =>
      expect(installed(run)[0]).toMatchObject({
        op: "local.start",
        runtime: "local",
        model: "spark-x2.6-4b-q4km:Q4_K_M",
      }),
    );

    // If eligible: true arrives with zero fitting catalog options, Continue is
    // disabled AND #local-model-why-row explains the memory shortfall.
    const stackDisagrees: SetupLocalModelsCheck = {
      ...promoted,
      model: {
        name: "Ornith 1.5 9B",
        library: "ornith-1.5-9b:Q4_K_M",
        downloadBytes: Math.round(5.5 * GB),
        diskBytes: Math.round(5.5 * GB),
        memoryBytes: Math.round(9.5 * GB),
      },
      models: [promoted.models![0]!],
    };
    push(welcome(stackDisagrees));
    expect(button("settings-continue").disabled).toBe(true);
    expect($("local-model-why-row").hidden).toBe(false);
    expect($("local-model-why").textContent).toContain("12.4 GB");
  });

  it("shows the hold reason and disables Change on Step 2 when blockedNow arrives without a plan or alongside fitting catalog rows", async () => {
    const { push } = await openPage(welcome({ state: "checking" }), "welcome");
    // Enter Step 2 while inspection is still in flight.
    open("local");

    // 1. Plan-less blocked-now hold (e.g. gateway-port-in-use).
    push(
      welcome({
        state: "checked",
        eligible: false,
        blockedNow: true,
        memoryBytes: 16 * GB,
        diskFreeBytes: 200 * GB,
        reasons: [reason({ code: "gateway-port-in-use" })],
        recommendation: "codex",
      }),
    );
    expect(button("settings-continue").disabled).toBe(true);
    expect($("local-model-why-row").hidden).toBe(false);
    expect($("local-model-why").textContent).toContain("gateway port");
    expect(button("model-change").disabled).toBe(true);

    // 2. blocked-now hold with a model and fitting catalog rows (e.g. pre-fits_now
    // or non-memory blocker alongside fitting library builds).
    push(
      welcome({
        state: "checked",
        eligible: false,
        blockedNow: true,
        memoryBytes: 16 * GB,
        totalMemoryBytes: 16 * GB,
        availableMemoryBytes: Math.round(8.3 * GB),
        diskFreeBytes: 200 * GB,
        model: {
          name: "Spark X2.6 4B",
          library: "spark-x2.6-4b-q4km:Q4_K_M",
          downloadBytes: Math.round(2.8 * GB),
          diskBytes: Math.round(2.8 * GB),
          memoryBytes: Math.round(4.8 * GB),
        },
        models: [
          {
            library: "spark-x2.6-4b-q4km:Q4_K_M",
            name: "Spark X2.6 4B (Q4_K_M)",
            displayName: "Spark X2.6 4B",
            quant: "Q4_K_M",
            downloadBytes: Math.round(2.8 * GB),
            memoryBytes: Math.round(4.8 * GB),
            fits: true,
          },
          {
            library: "qwen3-4b:Q4_K_M",
            name: "Qwen3 4B (Q4_K_M)",
            displayName: "Qwen3 4B",
            quant: "Q4_K_M",
            downloadBytes: Math.round(2.6 * GB),
            memoryBytes: Math.round(4.5 * GB),
            fits: true,
          },
        ],
        reasons: [reason({ code: "gateway-port-in-use" })],
        recommendation: "codex",
      }),
    );
    expect(button("settings-continue").disabled).toBe(true);
    expect($("local-model-why-row").hidden).toBe(false);
    expect($("local-model-why").textContent).toContain("gateway port");
    expect(button("model-change").disabled).toBe(true);
  });

  it("holds local models without a plan for gateway-port-in-use, harness-unavailable, port-check-failed and ports-in-use and offers Check again", async () => {
    for (const [code, expectWhy] of [
      [
        "gateway-port-in-use",
        "Another program is using the local model gateway port.",
      ],
      [
        "harness-unavailable",
        "The Pi runtime required for local models isn't ready right now. Check your connection or permissions.",
      ],
      [
        "port-check-failed",
        "Couldn't check whether the ports local models need are free.",
      ],
      [
        "ports-in-use",
        "Some local ports that local models need are in use. Close the programs using them, then choose Check again.",
      ],
    ] as const) {
      const blockedWithoutPlan: SetupLocalModelsCheck = {
        state: "checked",
        eligible: false,
        blockedNow: true,
        memoryBytes: 64 * GB,
        diskFreeBytes: 400 * GB,
        reasons: [reason({ code })],
        recommendation: "codex",
      };
      const { run } = await openPage(welcome(blockedWithoutPlan), "welcome");
      expect($("plan-why").textContent).toBe(expectWhy);
      expect($("source-local-about").textContent).toBe(
        "Temporarily unavailable",
      );
      expect(card("local").disabled).toBe(true);
      $("local-recheck").click();
      await vi.waitFor(() =>
        expect(run).toHaveBeenCalledWith({ op: "local.recheck" }),
      );
      expect(document.body.textContent).not.toContain(TOOL_WORDS);
      // Not held, only the reason itself offers Check again.
      const { blockedNow: _held, ...unavailable } = blockedWithoutPlan;
      await openPage(welcome(unavailable), "welcome");
      expect($("plan-why").textContent).toBe(expectWhy);
      expect($("local-recheck").hidden).toBe(false);
    }
  });

  it("offers Check again for a port reason that follows another blocker", async () => {
    for (const [code, portWhy] of [
      [
        "ports-in-use",
        "Some local ports that local models need are in use. Close the programs using them, then choose Check again.",
      ],
      [
        "port-check-failed",
        "Couldn't check whether the ports local models need are free.",
      ],
    ] as const) {
      // Not held: gpu-sharing-required alone offers no Check again, so the
      // button comes from the second reason.
      const unavailable: SetupLocalModelsCheck = {
        state: "checked",
        eligible: false,
        memoryBytes: 64 * GB,
        diskFreeBytes: 400 * GB,
        reasons: [reason({ code: "gpu-sharing-required" }), reason({ code })],
        recommendation: "codex",
      };
      const { run } = await openPage(welcome(unavailable), "welcome");
      expect($("plan-why").textContent).toBe(
        `Another app is using the GPU. ${portWhy}`,
      );
      expect($("local-recheck").hidden).toBe(false);
      $("local-recheck").click();
      await vi.waitFor(() =>
        expect(run).toHaveBeenCalledWith({ op: "local.recheck" }),
      );
      expect(document.body.textContent).not.toContain(TOOL_WORDS);
    }
  });

  it("holds local models for blocked-now CUDA driver blockers without duplicating Check again", async () => {
    const blockedCuda: SetupLocalModelsCheck = {
      state: "checked",
      eligible: false,
      blockedNow: true,
      memoryBytes: 64 * GB,
      diskFreeBytes: 400 * GB,
      reasons: [
        reason({
          code: "cuda-driver-update-required",
          detectedCudaVersion: "12.1",
          requiredCudaVersion: "12.4",
          driverVersion: "535.98",
        }),
      ],
      recommendation: "codex",
    };
    const { run } = await openPage(welcome(blockedCuda), "welcome");
    expect($("plan-why").textContent).toBe(
      "Your NVIDIA driver supports CUDA 12.1, but local models require NVIDIA driver 550+ (CUDA 12.4). Update your NVIDIA graphics driver (no CUDA Toolkit needed), then choose Check again.",
    );
    expect(
      $("plan-why").textContent?.match(/choose Check again/g),
    ).toHaveLength(1);
    expect($("source-local-about").textContent).toBe("Temporarily unavailable");
    expect($("local-card-item").dataset.actions).toBe("driver");
    expect($("local-card-item").contains($("local-plan-actions"))).toBe(true);
    expect($("local-recheck").hidden).toBe(false);
    expect($("local-driver-action").hidden).toBe(false);
    expect($("local-driver-action").textContent).toBe("Download NVIDIA driver");
    expect($("local-driver-guide").hidden).toBe(false);
    $("local-driver-action").click();
    await vi.waitFor(() =>
      expect(run).toHaveBeenCalledWith({
        op: "external.open",
        url: NVIDIA_DRIVER_DOWNLOAD_URL,
      }),
    );
    $("local-driver-guide").click();
    await vi.waitFor(() =>
      expect(run).toHaveBeenCalledWith({
        op: "external.open",
        url: NVIDIA_DRIVER_GUIDE_URL,
      }),
    );
    $("local-recheck").click();
    await vi.waitFor(() =>
      expect(run).toHaveBeenCalledWith({ op: "local.recheck" }),
    );
    expect(document.body.textContent).not.toContain(TOOL_WORDS);
  });

  it("words every localmodels reason by its code, never the tool's message", async () => {
    const cases: [SetupLocalModelsCheck, string][] = [
      [
        { ...held, reasons: [reason({ code: "gpu-sharing-required" })] },
        "Another app is using the GPU.",
      ],
      [
        { ...held, reasons: [reason({ code: "plan-unavailable" })] },
        "Another app is using the memory it needs. Quit it.",
      ],
      [
        { ...small, reasons: [reason({ code: "gpu-ownership-unknown" })] },
        "Couldn't check which apps are using the GPU. Close GPU apps.",
      ],
      [
        { ...small, reasons: [reason({ code: "facts-unavailable" })] },
        "Linger couldn't read this computer's memory, disk or GPU.",
      ],
      [
        {
          ...small,
          reasons: [
            reason({
              code: "cuda-driver-update-required",
              detectedCudaVersion: "12.1",
              requiredCudaVersion: "12.4",
              driverVersion: "535.98",
            }),
          ],
        },
        "Your NVIDIA driver supports CUDA 12.1, but local models require NVIDIA driver 550+ (CUDA 12.4). Update your NVIDIA graphics driver (no CUDA Toolkit needed), then choose Check again.",
      ],
      [
        {
          ...small,
          reasons: [
            reason({
              code: "cuda-driver-update-required",
              detectedCudaVersion: "11.4",
              requiredCudaVersion: "11.8",
            }),
          ],
        },
        "Your NVIDIA driver supports CUDA 11.4, but local models require CUDA 11.8 or newer. Update your NVIDIA graphics driver (no CUDA Toolkit needed), then choose Check again.",
      ],
      [
        {
          ...small,
          reasons: [
            reason({
              code: "cuda-driver-update-required",
              requiredCudaVersion: "12.4",
            }),
          ],
        },
        "Your NVIDIA driver is too old for local models (requires NVIDIA driver 550+ / CUDA 12.4). Update your NVIDIA graphics driver (no CUDA Toolkit needed), then choose Check again.",
      ],
      [
        {
          ...small,
          reasons: [
            reason({
              code: "cuda-driver-update-required",
              requiredCudaVersion: "11.8",
            }),
          ],
        },
        "Your NVIDIA driver is too old for local models (requires CUDA 11.8 or newer). Update your NVIDIA graphics driver (no CUDA Toolkit needed), then choose Check again.",
      ],
      [
        {
          ...small,
          reasons: [
            reason({
              code: "cuda-driver-version-unknown",
              requiredCudaVersion: "12.4",
            }),
          ],
        },
        "Linger couldn't read the CUDA version from your NVIDIA driver (requires CUDA 12.4 or newer). Update or reinstall your NVIDIA driver, then choose Check again.",
      ],
      [
        {
          ...small,
          reasons: [reason({ code: "cuda-driver-version-unknown" })],
        },
        "Linger couldn't read the CUDA version from your NVIDIA driver. Update or reinstall your NVIDIA driver, then choose Check again.",
      ],
      [
        { ...small, reasons: [reason({ code: "unsupported-platform" })] },
        "Local models don't run on this system.",
      ],
      [
        {
          ...small,
          reasons: [reason({ code: "gpu-unsupported", gpuVendor: "amd" })],
        },
        "AMD GPUs aren't supported for managed local models yet (NVIDIA GPU or Apple Silicon required). Use a model API key (including an existing local server) or Subscription instead.",
      ],
      [
        {
          ...small,
          reasons: [reason({ code: "gpu-unsupported", gpuVendor: "intel" })],
        },
        "Intel GPUs aren't supported for managed local models yet (NVIDIA GPU or Apple Silicon required). Use a model API key (including an existing local server) or Subscription instead.",
      ],
      [
        {
          ...small,
          reasons: [reason({ code: "gpu-unsupported", gpuVendor: "none" })],
        },
        "No supported GPU was detected for managed local models (NVIDIA GPU or Apple Silicon required). Use a model API key (including an existing local server) or Subscription instead.",
      ],
      [
        { ...small, reasons: [reason({ code: "gpu-unsupported" })] },
        "No supported GPU was detected for managed local models (NVIDIA GPU or Apple Silicon required). Use a model API key (including an existing local server) or Subscription instead.",
      ],
      [
        {
          ...small,
          reasons: [
            reason({
              code: "gpu-architecture-unsupported",
              detectedComputeCapability: "3.5",
              requiredComputeCapability: "5.0",
            }),
          ],
        },
        "Your NVIDIA GPU (SM 3.5) is older than the minimum required for managed local models (GTX 900 / Maxwell series, SM 5.0+). Updating drivers won't enable this GPU. Use a model API key (including an existing local server) or Subscription instead.",
      ],
      [
        {
          ...small,
          reasons: [
            reason({
              code: "gpu-architecture-unsupported",
              detectedComputeCapability: "6.1",
              requiredComputeCapability: "7.5",
            }),
          ],
        },
        "Your NVIDIA GPU (SM 6.1) is older than the minimum required for managed local models (RTX 20 series, SM 7.5+). Updating drivers won't enable this GPU. Use a model API key (including an existing local server) or Subscription instead.",
      ],
      [
        {
          ...small,
          reasons: [reason({ code: "gpu-architecture-unsupported" })],
        },
        "Your NVIDIA GPU architecture isn't supported for managed local models. Updating drivers won't enable this GPU. Use a model API key (including an existing local server) or Subscription instead.",
      ],
      [
        { ...small, reasons: [reason({ code: "a-new-code" })] },
        "This computer can't run a local model now.",
      ],
    ];
    for (const [check, words] of cases) {
      await openPage(welcome(check), "welcome");
      expect($("plan-why").textContent).toContain(words);
      expect(document.body.textContent).not.toContain(TOOL_WORDS);
    }
  });

  it("shows no driver update or recheck CTA for gpu-architecture-unsupported and localizes in zh-CN", async () => {
    const keplerCheck: SetupLocalModelsCheck = {
      ...small,
      reasons: [
        reason({
          code: "gpu-architecture-unsupported",
          detectedComputeCapability: "3.5",
          requiredComputeCapability: "5.0",
        }),
      ],
    };
    await openPage(welcome(keplerCheck), "welcome");
    expect(card("local").disabled).toBe(true);
    expect($("plan-why").textContent).toContain("SM 3.5");
    expect($("plan-why").textContent).toContain("GTX 900 / Maxwell series");
    expect($("local-recheck").hidden).toBe(true);
    expect($("local-driver-action").hidden).toBe(true);

    await openPage(welcome(keplerCheck), "welcome", "zh-CN");
    expect($("plan-why").textContent).toContain("SM 3.5");
    expect($("plan-why").textContent).toContain(zhCN.setup.gpuFamilyMaxwell);
    expect($("local-recheck").hidden).toBe(true);
    expect($("local-driver-action").hidden).toBe(true);
  });

  it("labels non-memory unavailable models in the picker with GPU architecture or driver reasons instead of memory", async () => {
    const models: SetupModelOption[] = [
      {
        library: "inkling-2-mini-llama:UD-Q4_K_M",
        name: "Inkling 2 Mini (UD-Q4_K_M)",
        displayName: "Inkling 2 Mini",
        groupId: "inkling-2-mini",
        quant: "UD-Q4_K_M",
        engine: "llama.cpp",
        engineDisplayName: "llama.cpp",
        downloadBytes: 5_000_000_000,
        memoryBytes: 6_500_000_000,
        fits: true,
        recommended: true,
      },
      {
        library: "inkling-2-mini-poly:GSQ-RCO-IQ3_S",
        name: "Inkling 2 Mini (GSQ-RCO-IQ3_S) · PolyStrata",
        displayName: "Inkling 2 Mini",
        groupId: "inkling-2-mini",
        quant: "GSQ-RCO-IQ3_S",
        engine: "polystrata",
        engineDisplayName: "PolyStrata",
        downloadBytes: 11_000_000_000,
        memoryBytes: 9_500_000_000,
        fits: false,
        unavailableReason: {
          code: "GPU_ARCH_UNSUPPORTED",
          detectedComputeCapability: "6.1",
          requiredComputeCapability: "7.5",
        },
      },
      {
        library: "qwen3-mix:Q4_K_M",
        name: "Qwen3 Mix",
        quant: "Q4_K_M",
        engine: "llama.cpp",
        engineDisplayName: "llama.cpp",
        downloadBytes: 7_000_000_000,
        memoryBytes: 8_000_000_000,
        fits: false,
        unavailableReason: {
          code: "GPU_ARCH_UNSUPPORTED",
          detectedComputeCapability: "6.1",
          requiredComputeCapability: "7.0",
        },
      },
      {
        library: "qwen3-driver:Q4_K_M",
        name: "Qwen3 Driver",
        quant: "Q4_K_M",
        downloadBytes: 5_000_000_000,
        memoryBytes: 6_000_000_000,
        fits: false,
        unavailableReason: {
          code: "DRIVER_UPDATE_REQUIRED",
          requiredCuda: "12.8",
        },
      },
      {
        library: "qwen3-huge:Q8_0",
        name: "Qwen3 Huge",
        quant: "Q8_0",
        downloadBytes: 30_000_000_000,
        memoryBytes: 36_000_000_000,
        fits: false,
        tooLarge: true,
        needsMemoryBytes: 36_000_000_000,
        unavailableReason: {
          code: "MEMORY_INSUFFICIENT",
        },
      },
    ];
    const check: SetupLocalModelsCheck = {
      state: "checked",
      eligible: true,
      memoryBytes: 32 * 1024 ** 3,
      totalMemoryBytes: 32 * 1024 ** 3,
      availableMemoryBytes: 24 * 1024 ** 3,
      diskFreeBytes: 200 * 1024 ** 3,
      gpu: "NVIDIA GeForce GTX 1080 Ti",
      model: {
        name: "Inkling 2 Mini (UD-Q4_K_M)",
        library: "inkling-2-mini-llama:UD-Q4_K_M",
        downloadBytes: 5_000_000_000,
        diskBytes: 6_000_000_000,
        memoryBytes: 6_500_000_000,
      },
      models,
      recommendation: "local-models",
    };
    await openPage(welcome(check), "welcome");
    $("source-continue").click();
    $("model-change").click();
    const rowNeeds = (lib: string) =>
      document
        .querySelector(`.mrow[data-library="${lib}"] .needs`)
        ?.textContent?.trim();
    expect(rowNeeds("inkling-2-mini-poly:GSQ-RCO-IQ3_S")).toBe(
      "Needs RTX 20 series (SM 7.5+)",
    );
    expect(rowNeeds("qwen3-mix:Q4_K_M")).toBe(
      "Needs Volta / RTX 20 series (SM 7.0+)",
    );
    expect(rowNeeds("qwen3-driver:Q4_K_M")).toBe("Driver update needed");
    expect(rowNeeds("qwen3-huge:Q8_0")).toBe("Needs 48 GB of memory");
  });

  it("shows non-memory unavailable guidance on the Step 2 card when the selected model fails GPU architecture", async () => {
    const blockedOnly: SetupModelOption[] = [
      {
        library: "inkling-2-mini-poly:GSQ-RCO-IQ3_S",
        name: "Inkling 2 Mini (GSQ-RCO-IQ3_S) · PolyStrata",
        displayName: "Inkling 2 Mini",
        groupId: "inkling-2-mini",
        quant: "GSQ-RCO-IQ3_S",
        engine: "polystrata",
        engineDisplayName: "PolyStrata",
        downloadBytes: 11_000_000_000,
        memoryBytes: 9_500_000_000,
        fits: false,
        unavailableReason: {
          code: "GPU_ARCH_UNSUPPORTED",
          detectedComputeCapability: "6.1",
          requiredComputeCapability: "7.5",
        },
      },
    ];
    const check: SetupLocalModelsCheck = {
      state: "checked",
      eligible: true,
      memoryBytes: 32 * 1024 ** 3,
      totalMemoryBytes: 32 * 1024 ** 3,
      availableMemoryBytes: 24 * 1024 ** 3,
      diskFreeBytes: 200 * 1024 ** 3,
      gpu: "NVIDIA GeForce GTX 1080 Ti",
      model: {
        name: "Inkling 2 Mini (GSQ-RCO-IQ3_S) · PolyStrata",
        library: "inkling-2-mini-poly:GSQ-RCO-IQ3_S",
        downloadBytes: 11_000_000_000,
        diskBytes: 12_000_000_000,
        memoryBytes: 9_500_000_000,
      },
      models: blockedOnly,
      recommendation: "local-models",
    };
    await openPage(welcome(check), "welcome");
    $("source-continue").click();
    expect($("local-model-why").textContent).toBe(
      "Needs RTX 20 series (SM 7.5+)",
    );
    expect($("local-model-why").textContent).not.toMatch(/memory/i);
  });

  it("shows the Local model card disabled with the reason when none can run", async () => {
    await openPage(welcome(small), "welcome");
    expect(card("local").disabled).toBe(true);
    expect($("source-local-about").textContent).toBe("Not available here");
    expect($("plan-why").textContent).toBe(
      "No local model fits this computer.",
    );
    expect(card("subscription").getAttribute("aria-checked")).toBe("true");
    await openPage(welcome({ state: "unavailable" }), "welcome");
    expect($("plan-why").textContent).toBe("Couldn't check this computer.");
    expect(card("local").disabled).toBe(true);
  });

  it("offers Open NVIDIA App on Windows when detected and names the required driver branch", async () => {
    const winState: SetupState = {
      ...welcome({
        ...small,
        blockedNow: true,
        reasons: [
          reason({
            code: "cuda-driver-update-required",
            detectedCudaVersion: "12.8",
            requiredCudaVersion: "13.0",
            driverVersion: "572.83",
          }),
        ],
        recommendation: "codex",
      }),
      platform: "win32",
      driverUpdate: { nvidiaApp: "nvidia_app" },
    };
    const { run } = await openPage(winState, "welcome");
    expect($("plan-why").textContent).toContain(
      "NVIDIA driver 580+ (CUDA 13.0)",
    );
    expect($("local-driver-action").hidden).toBe(false);
    expect($("local-driver-action").textContent).toBe("Open NVIDIA App");
    $("local-driver-action").click();
    await vi.waitFor(() =>
      expect(run).toHaveBeenCalledWith({ op: "driver.open-nvidia-app" }),
    );
  });

  it("keeps step 2 to the source and where it installs: no More options or app keys", async () => {
    await openPage(welcome(capable), "welcome");
    $("source-continue").click();
    expect(document.getElementById("local-customize")).toBeNull();
    expect(document.getElementById("local-options")).toBeNull();
    expect(document.getElementById("key-composio")).toBeNull();
    expect($("location-row").hidden).toBe(false);
    expect($("location-path").textContent).toBe("~/.simplexai");
    expect($("location-reset").hidden).toBe(true);
    expect(document.body.textContent).not.toContain("More options");
    expect(document.body.textContent).not.toContain("Private to this computer");
  });

  it("holds Install on a location without room and offers the defaults", async () => {
    const base = welcome(capable);
    const { run } = await openPage(
      {
        ...base,
        localServer: {
          ...base.localServer,
          location: {
            path: "D:\\Linger",
            custom: true,
            error: "Not enough free space on this drive.",
          },
        },
      },
      "welcome",
    );
    $("source-continue").click();
    expect(($("local-install") as HTMLButtonElement).disabled).toBe(true);
    // The row says what stops Install.
    expect($("location-row").dataset.warn).toBe("true");
    expect($("location-change").hidden).toBe(false);
    expect($("location-sub").textContent).toBe(
      "Not enough free space on this drive.",
    );
    expect($("location-reset").hidden).toBe(false);
    $("location-reset").click();
    await vi.waitFor(() =>
      expect(run).toHaveBeenCalledWith({ op: "local.location.reset" }),
    );
  });
});

describe("setup page subscription runtimes", () => {
  it("enables Install only once Claude Code or Codex is signed in", async () => {
    const { run, push } = await openPage(
      welcome(small, { runtimes: rows({}, {}, {}) }),
      "welcome",
    );
    open("subscription");
    expect($("welcome-lead").hidden).toBe(false);
    expect($("welcome-lead").textContent).toBe(
      "Connect an AI tool on this device to power your agent.",
    );
    // Claude Code, Codex, and Antigravity only; Pi installs by itself when it is needed.
    expect(
      [...document.querySelectorAll<HTMLElement>(".choice.runtime")].map(
        (el) => el.dataset.runtime,
      ),
    ).toEqual(["claude", "codex", "antigravity"]);
    // A name and one status line each: no plans, versions or roles.
    for (const runtime of ["claude", "codex", "antigravity"])
      expect(inRow(runtime, "[data-runtime-sub]").textContent).toBe(
        "Not connected",
      );
    expect(inRow("claude", "[data-runtime-install]").hidden).toBe(false);
    expect(inRow("claude", "[data-runtime-install]").textContent).toBe(
      "Connect",
    );
    expect(inRow("claude", "[data-runtime-signin]").hidden).toBe(true);
    expect(button("local-install").disabled).toBe(true);
    expect($("plan-line").textContent).toBe("Connect at least one to continue");
    // Pi alone is not enough, and is not shown.
    push(welcome(small, { runtimes: rows({}, {}, { installed: true }) }));
    expect(button("local-install").disabled).toBe(true);
    // Installed but not connected: Connect (never "Sign in").
    push(
      welcome(small, {
        runtimes: rows({ installed: true, version: "2.1.0" }, {}, {}),
      }),
    );
    expect(inRow("claude", "[data-runtime-sub]").textContent).toBe(
      "Not connected",
    );
    expect(inRow("claude", "[data-runtime-signin]").hidden).toBe(false);
    expect(inRow("claude", "[data-runtime-signin]").textContent).toBe(
      "Connect",
    );
    expect($("subscription-row").textContent).not.toMatch(/sign in/i);
    expect(button("local-install").disabled).toBe(true);
    push(
      welcome(small, {
        runtimes: rows({ installed: true, signedIn: true }, {}, {}),
      }),
    );
    // Connected says so under the name; the tick only marks it.
    expect(inRow("claude", "[data-runtime-sub]").textContent).toBe("Connected");
    expect(inRow("claude", "[data-runtime-done]").hidden).toBe(false);
    expect(inRow("claude", "[data-runtime-done]").textContent).toBe("");
    expect(button("local-install").disabled).toBe(false);
    expect($("plan-line").textContent).toBe("");
    $("local-install").click();
    await vi.waitFor(() =>
      expect(installed(run)[0]).toMatchObject({
        op: "local.start",
        runtime: "subscription",
      }),
    );
  });

  it("installs a runtime with progress and can cancel it", async () => {
    const { run, push } = await openPage(
      welcome(small, { runtimes: rows() }),
      "welcome",
    );
    open("subscription");
    inRow("codex", "[data-runtime-install]").click();
    await vi.waitFor(() =>
      expect(run).toHaveBeenCalledWith({
        op: "local.runtime.install",
        runtime: "codex",
      }),
    );
    push(
      welcome(small, {
        runtimes: rows(
          {},
          { state: "installing", install: { completed: 40, total: 100 } },
        ),
      }),
    );
    const progress = inRow("codex", ".runtime-progress");
    expect(progress.hidden).toBe(false);
    expect(progress.getAttribute("aria-valuenow")).toBe("40");
    expect(progress.querySelector(".pct")!.textContent).toBe("40%");
    expect(progress.getAttribute("aria-label")).toBe("Preparing Codex");
    expect(inRow("codex", "[data-runtime-install]").hidden).toBe(true);
    expect(inRow("codex", "[data-runtime-sub]").textContent).toBe("Preparing…");
    // One at a time: Install waits for it.
    expect(button("local-install").disabled).toBe(true);
    expect($("plan-line").textContent).toBe("Waiting for Codex…");
    inRow("codex", "[data-runtime-cancel]").click();
    await vi.waitFor(() =>
      expect(run).toHaveBeenCalledWith({
        op: "local.runtime.cancel",
        runtime: "codex",
      }),
    );
    // A failed install says so and offers Try again.
    push(
      welcome(small, {
        runtimes: rows({}, { failed: "install", message: "npm exited 1" }),
      }),
    );
    expect(inRow("codex", "[data-runtime-sub]").textContent).toBe(
      "npm exited 1",
    );
    expect(inRow("codex", "[data-runtime-sub]").dataset.warn).toBe("true");
    expect(inRow("codex", "[data-runtime-install]").textContent).toBe(
      "Try Again",
    );
  });

  it("auto-starts OAuth sign-in after a Connect-triggered install finishes", async () => {
    const { run, push } = await openPage(
      welcome(small, { runtimes: rows() }),
      "welcome",
    );
    open("subscription");
    inRow("claude", "[data-runtime-install]").click();
    await vi.waitFor(() =>
      expect(run).toHaveBeenCalledWith({
        op: "local.runtime.install",
        runtime: "claude",
      }),
    );
    await new Promise((resolve) => setTimeout(resolve, 0));
    push(
      welcome(small, {
        runtimes: rows({
          state: "installing",
          install: { completed: 50, total: 100 },
        }),
      }),
    );
    push(
      welcome(small, {
        runtimes: rows({ installed: true, signedIn: false, state: "idle" }),
      }),
    );
    await vi.waitFor(() =>
      expect(run).toHaveBeenCalledWith({
        op: "local.runtime.signin",
        runtime: "claude",
      }),
    );
  });

  it("signs in in the browser, with the link, code and cancel at hand", async () => {
    const { run, push } = await openPage(
      welcome(small, {
        runtimes: rows({ installed: true }, { installed: true }),
      }),
      "welcome",
    );
    open("subscription");
    inRow("claude", "[data-runtime-signin]").click();
    await vi.waitFor(() =>
      expect(run).toHaveBeenCalledWith({
        op: "local.runtime.signin",
        runtime: "claude",
      }),
    );
    push(
      welcome(small, {
        runtimes: rows(
          {
            installed: true,
            state: "signing_in",
            signIn: { url: "https://claude.ai/oauth", acceptsCode: true },
          },
          { installed: true },
        ),
      }),
    );
    expect(inRow("claude", "[data-runtime-sub]").textContent).toBe(
      "Authorizing…",
    );
    expect(inRow("claude", ".runtime-wait").hidden).toBe(false);
    expect(inRow("claude", "[data-runtime-cancel]").hidden).toBe(false);
    expect(inRow("claude", "[data-runtime-extra]").hidden).toBe(false);
    expect(inRow("claude", "[data-runtime-paste]").hidden).toBe(false);
    inRow("claude", "[data-runtime-open]").click();
    await vi.waitFor(() =>
      expect(run).toHaveBeenCalledWith({
        op: "local.runtime.open",
        runtime: "claude",
      }),
    );
    inRow("claude", '[data-runtime-copy="url"]').click();
    await vi.waitFor(() =>
      expect(inRow("claude", '[data-runtime-copy="url"]').textContent).toBe(
        "Copied",
      ),
    );
    expect(run).toHaveBeenCalledWith({
      op: "local.runtime.copy",
      runtime: "claude",
      what: "url",
    });
    const input = inRow("claude", "[data-runtime-input]") as HTMLInputElement;
    input.value = " code-from-page ";
    inRow("claude", "[data-runtime-paste]").dispatchEvent(
      new Event("submit", { cancelable: true }),
    );
    await vi.waitFor(() =>
      expect(run).toHaveBeenCalledWith({
        op: "local.runtime.code",
        runtime: "claude",
        code: "code-from-page",
      }),
    );
    expect(input.value).toBe("");
    // Codex: a device code for another device.
    inRow("codex", "[data-runtime-signin]").click();
    await vi.waitFor(() =>
      expect(run).toHaveBeenCalledWith({
        op: "local.runtime.signin",
        runtime: "codex",
      }),
    );
    // One command at a time: the next waits for this one's reply.
    await new Promise((resolve) => setTimeout(resolve, 0));
    push(
      welcome(small, {
        runtimes: rows(
          { installed: true },
          {
            installed: true,
            state: "signing_in",
            signIn: { url: "https://auth.openai.com/codex/device" },
          },
        ),
      }),
    );
    inRow("codex", "[data-runtime-device]").click();
    await vi.waitFor(() =>
      expect(run).toHaveBeenCalledWith({
        op: "local.runtime.signin",
        runtime: "codex",
        device: true,
      }),
    );
    push(
      welcome(small, {
        runtimes: rows(
          { installed: true },
          {
            installed: true,
            state: "signing_in",
            signIn: {
              url: "https://auth.openai.com/codex/device",
              deviceCode: "ABCD-1234",
            },
          },
        ),
      }),
    );
    expect(inRow("codex", "[data-runtime-code]").hidden).toBe(false);
    expect(inRow("codex", "[data-runtime-code-value]").textContent).toBe(
      "ABCD-1234",
    );
    expect(inRow("codex", "[data-runtime-device]").hidden).toBe(true);
    // The wait says what it waits for: the code, not a browser.
    expect(inRow("codex", ".runtime-wait").textContent).toBe(
      "Waiting for the code",
    );
    inRow("codex", "[data-runtime-cancel]").click();
    await vi.waitFor(() =>
      expect(run).toHaveBeenCalledWith({
        op: "local.runtime.cancel",
        runtime: "codex",
      }),
    );
  });

  it("maps sign-in failure reasons through localized copy and falls back to message", async () => {
    const { push } = await openPage(
      welcome(small, {
        runtimes: rows(
          {
            installed: true,
            failed: "signin",
            reason: "timed_out",
            message: "The operation was aborted due to timeout",
          },
          {
            installed: true,
            failed: "signin",
            message: "Custom failure detail",
          },
        ),
      }),
      "welcome",
    );
    open("subscription");
    expect(inRow("claude", "[data-runtime-sub]").textContent).toBe(
      setupMessages.signInTimedOut.source,
    );
    expect(inRow("claude", "[data-runtime-sub]").dataset.warn).toBe("true");
    expect(inRow("codex", "[data-runtime-sub]").textContent).toBe(
      "Custom failure detail",
    );
    push(
      welcome(small, {
        runtimes: rows(
          {
            installed: true,
            failed: "signin",
            reason: "ended",
            message: "Raw ended text",
          },
          {
            installed: true,
            failed: "signin",
            reason: "unavailable",
            message: "Raw unavailable text",
          },
        ),
      }),
    );
    expect(inRow("claude", "[data-runtime-sub]").textContent).toBe(
      setupMessages.signInEnded.source,
    );
    expect(inRow("codex", "[data-runtime-sub]").textContent).toBe(
      setupMessages.signInUnavailable.source,
    );
  });

  it("sets up both when both are signed in, Codex first", async () => {
    const { run } = await openPage(
      welcome(small, {
        runtimes: rows(
          { installed: true, signedIn: true },
          { installed: true, signedIn: true },
          {},
        ),
      }),
      "welcome",
    );
    open("subscription");
    expect(document.querySelector(".runtime-rec")).toBeNull();
    expect($("plan-line").textContent).toBe("Codex is the default");
    $("local-install").click();
    await vi.waitFor(() =>
      expect(installed(run)[0]).toMatchObject({ runtime: "subscription" }),
    );
  });

  it("offers no local model download beside a subscription", async () => {
    const { run } = await openPage(
      welcome(capable, {
        runtimes: rows({}, { installed: true, signedIn: true }),
      }),
      "welcome",
    );
    open("subscription");
    expect(document.getElementById("background-row")).toBeNull();
    expect(document.getElementById("background-model")).toBeNull();
    expect(document.body.textContent).not.toContain("Also download");
    $("local-install").click();
    await vi.waitFor(() =>
      expect(installed(run)[0]).toMatchObject({ runtime: "subscription" }),
    );
    expect(installed(run)[0]).not.toHaveProperty("background");
    expect(installed(run)[0]).not.toHaveProperty("model");
  });
});

describe("setup page BYOK", () => {
  // Types into a field as a person does.
  const type = (id: string, value: string) => {
    const input = $(id) as HTMLInputElement;
    input.value = value;
    input.dispatchEvent(new Event("input"));
  };
  const withLocal = (
    base: SetupState,
    localServer: Partial<SetupState["localServer"]>,
  ): SetupState => ({
    ...base,
    localServer: { ...base.localServer, ...localServer },
  });

  // Answers Install's quiet test with this, and everything else as before.
  const answering = (
    run: ReturnType<typeof vi.fn>,
    base: SetupState,
    byokCheck: () => Promise<SetupState["localServer"]["byokCheck"]>,
  ) =>
    run.mockImplementation(async (command: SetupCommand) =>
      command.op === "local.byok.check"
        ? withLocal(base, { byokCheck: await byokCheck() })
        : base,
    );
  const ops = (run: ReturnType<typeof vi.fn>) =>
    run.mock.calls.map(([command]) => (command as SetupCommand).op);

  it("asks only for an address, a key and a model, and tests them quietly on Install", async () => {
    const { run } = await openPage(welcome(capable), "welcome");
    open("byok");
    expect($("welcome-title").textContent).toBe("Model API key");
    expect($("welcome-lead").hidden).toBe(false);
    expect($("welcome-lead").textContent).toBe(
      "Your key stays on this device and powers your agent.",
    );
    expect($("byok-row").hidden).toBe(false);
    expect($("local-row").hidden).toBe(true);
    expect($("subscription-row").hidden).toBe(true);
    // Three fields, with model discovery and Test inline (no separate path/endpoint inputs).
    expect(
      [...$("byok-fields").querySelectorAll("input")].map((input) => input.id),
    ).toEqual(["byok-url", "byok-key", "byok-model"]);
    for (const id of ["byok-path", "byok-endpoint"])
      expect(document.getElementById(id)).toBeNull();
    expect(button("byok-list").disabled).toBe(true);
    expect(button("byok-test").disabled).toBe(true);
    expect($("byok-status").hidden).toBe(true);
    expect(button("local-install").disabled).toBe(true);
    type("byok-url", "https://open.bigmodel.cn/api/paas/v4/");
    type("byok-key", " sk-top-secret ");
    expect(button("byok-list").disabled).toBe(false);
    expect(button("byok-test").disabled).toBe(true);
    expect(button("local-install").disabled).toBe(true);
    type("byok-model", "glm-4.6");
    expect(button("byok-test").disabled).toBe(false);
    expect(button("local-install").disabled).toBe(false);
    expect($("plan-line").textContent).toBe("");
    expect(document.getElementById("background-model")).toBeNull();

    let answer!: (check: SetupState["localServer"]["byokCheck"]) => void;
    answering(
      run,
      welcome(capable),
      () => new Promise((resolve) => (answer = resolve)),
    );
    $("local-install").click();
    // An address with a path is used as typed, with Pi's own format.
    const config = {
      baseUrl: "https://open.bigmodel.cn/api/paas/v4",
      path: "",
      endpoint: "/chat/completions",
      protocol: "openai-chat",
      apiKey: "sk-top-secret",
      modelId: "glm-4.6",
      runtime: "pi",
    };
    expect(run).toHaveBeenCalledWith({ op: "local.byok.check", byok: config });
    await vi.waitFor(() =>
      expect($("local-install-label").textContent).toBe("Checking…"),
    );
    expect(button("local-install").disabled).toBe(true);
    answer({
      state: "ready",
      protocol: "openai-chat",
      url: "https://open.bigmodel.cn/api/paas/v4/chat/completions",
      modelId: "glm-4.6",
      contextWindow: 204_800,
    });
    await vi.waitFor(() => {
      expect(installed(run)).toHaveLength(1);
      expect(($("byok-key") as HTMLInputElement).value).toBe("");
    });
    // A passing test says nothing; Install goes on.
    expect($("byok-status").hidden).toBe(true);
    expect(ops(run).indexOf("local.byok.check")).toBeLessThan(
      ops(run).indexOf("local.start"),
    );
    expect(installed(run)[0]).toEqual({
      op: "local.start",
      runtime: "pi",
      byok: config,
    });
  });

  it("keeps the usual defaults for a bare host or a whole request address, and shows only a failed test", async () => {
    const { run } = await openPage(welcome(small), "welcome");
    open("byok");
    type("byok-url", "https://llm.example.com");
    type("byok-model", "glm-4.6");
    answering(run, welcome(small), async () => ({
      state: "failed",
      message: "Nothing answered at https://llm.example.com/v1 (HTTP 404).",
    }));
    $("local-install").click();
    // A bare host gets /v1 and Pi's format.
    expect(run).toHaveBeenCalledWith({
      op: "local.byok.check",
      byok: {
        baseUrl: "https://llm.example.com",
        path: "/v1",
        endpoint: "/chat/completions",
        protocol: "openai-chat",
        modelId: "glm-4.6",
        runtime: "pi",
      },
    });
    await vi.waitFor(() => expect($("byok-status").hidden).toBe(false));
    expect($("byok-status").textContent).toBe(
      "Nothing answered at https://llm.example.com/v1 (HTTP 404).",
    );
    expect($("byok-status").getAttribute("role")).toBe("alert");
    expect(installed(run)).toEqual([]);
    expect($("local-install-label").textContent).toBe("Set up workspace");
    expect(button("local-install").disabled).toBe(false);
    // The error goes once the fields change.
    type("byok-model", "glm-4.5-air");
    expect($("byok-status").hidden).toBe(true);

    // An ending that names a format picks it.
    type("byok-url", "https://api.anthropic.com/v1/messages");
    answering(run, welcome(small), async () => ({
      state: "ready",
      protocol: "anthropic",
      url: "https://api.anthropic.com/v1/messages",
      modelId: "glm-4.5-air",
      contextWindow: 131_072,
    }));
    $("local-install").click();
    await vi.waitFor(() => expect(installed(run)).toHaveLength(1));
    expect(installed(run)[0]).toMatchObject({
      runtime: "pi",
      byok: {
        baseUrl: "https://api.anthropic.com/v1",
        path: "",
        endpoint: "/messages",
        protocol: "anthropic",
        modelId: "glm-4.5-air",
      },
    });
  });

  it("says a usual BYOK failure in a few words", async () => {
    const { run } = await openPage(welcome(small), "welcome");
    open("byok");
    type("byok-url", "http://127.0.0.1:8090/v1");
    type("byok-model", "glm-4.6");
    for (const [code, shown] of [
      ["BYOK_UNREACHABLE", "Couldn't reach this URL."],
      ["BYOK_CHECK_TIMEOUT", "Couldn't reach this URL."],
      ["BYOK_AUTH_FAILED", "This API key was refused."],
      ["BYOK_NOT_FOUND", "This model wasn't found at this URL."],
      ["BYOK_UPSTREAM_REJECTED", "The endpoint refused the test request."],
      // Anything else keeps the check's own words.
      ["BYOK_INVALID_CONFIG", "An HTTPS endpoint needs an API key."],
    ]) {
      answering(run, welcome(small), async () => ({
        state: "failed",
        code,
        message:
          code === "BYOK_INVALID_CONFIG"
            ? "An HTTPS endpoint needs an API key."
            : "Could not reach http://127.0.0.1:8090/v1/chat/completions (URLError).",
      }));
      $("local-install").click();
      await vi.waitFor(() => expect($("byok-status").textContent).toBe(shown));
      type("byok-model", "glm-4.6");
    }
    expect(installed(run)).toEqual([]);
  });

  it("offers the same BYOK fields inside the runtime sign-in dialog", async () => {
    const base = state("installing");
    const { run } = await openPage({
      ...base,
      localServer: {
        ...base.localServer,
        steps: ["prepare", "services", "signin", "connect", "agents"],
        step: "signin",
        signIn: { runtime: "claude", state: "required" },
      },
    });
    expect($("runtime-signin").hidden).toBe(false);
    expect($("runtime-signin-byok").hidden).toBe(true);
    $("runtime-signin-byok-toggle").click();
    expect($("runtime-signin-byok").hidden).toBe(false);
    expect(($("signin-byok-endpoint") as HTMLInputElement).value).toBe(
      "/messages",
    );
    type("signin-byok-url", "https://api.anthropic.com");
    type("signin-byok-key", "sk-ant-fallback");
    type("signin-byok-model", "claude-sonnet-4-6");
    $("runtime-signin-byok").dispatchEvent(
      new Event("submit", { cancelable: true }),
    );
    await vi.waitFor(() =>
      expect(run).toHaveBeenCalledWith({
        op: "local.signin.byok",
        byok: {
          runtime: "pi",
          baseUrl: "https://api.anthropic.com",
          path: "/v1",
          endpoint: "/messages",
          protocol: "anthropic",
          apiKey: "sk-ant-fallback",
          modelId: "claude-sonnet-4-6",
        },
      }),
    );
    expect(($("signin-byok-key") as HTMLInputElement).value).toBe("");
  });
});

describe("setup page leaving the local model's wait", () => {
  const downloading = (): SetupState => {
    const base = state("installing");
    return {
      ...base,
      localServer: {
        ...base.localServer,
        source: "local",
        localModels: capable,
        transfer: {
          label: "Downloading the local model…",
          completed: 2 * GB,
          total: 6 * GB,
        },
      },
    };
  };

  it("offers another source while the model downloads, and keeps the model coming", async () => {
    const { run, push } = await openPage(downloading());
    expect($("local-model-leave").hidden).toBe(false);
    // It stays between downloads too: a step with no bytes moving does not
    // take it away while the local model installs.
    const quiet = downloading();
    push({
      ...quiet,
      localServer: { ...quiet.localServer, transfer: undefined },
    });
    expect($("local-model-leave").hidden).toBe(false);
    // Not for the other sources' installs.
    push(state("installing"));
    expect($("local-model-leave").hidden).toBe(true);
    push(downloading());
    const behind = welcome(capable, {
      runtimes: rows({}, { installed: true, signedIn: true }),
      backgroundModel: {
        model: "qwen3-8b",
        state: "downloading",
        completed: 42,
        total: 100,
      },
    });
    run.mockImplementationOnce(async () => behind);
    document.querySelector<HTMLButtonElement>('[data-leave="choose"]')!.click();
    await vi.waitFor(() =>
      expect(
        document.querySelector('section[data-step="welcome"].active'),
      ).not.toBeNull(),
    );
    expect(run).toHaveBeenCalledWith({ op: "local.leave-local" });
    // Back on step 1, the model still coming in its card.
    expect(stage()).toBe("choose");
    expect(card("local").disabled).toBe(true);
    expect($("source-local-about").textContent).toBe("Downloading · 42%");
    // The advice moves off the local model it left, without a shimmer.
    expect(card("subscription").getAttribute("aria-checked")).toBe("true");
    expect(card("local").dataset.pending).toBe("false");
    open("subscription");
    expect(stage()).toBe("settings");
    expect($("welcome-title").textContent).toBe("Subscription");
    expect($("model-behind").hidden).toBe(false);
    expect($("model-behind-text").textContent).toBe("Local model 42%");
    expect($("local-install-label").textContent).toBe("Continue setup");
    expect($("plan-line").textContent).toBe("");
    $("source-back").click();
    expect(card("local").disabled).toBe(true);
    expect($("source-local-about").textContent).toBe("Downloading · 42%");
    open("subscription");
    $("local-install").click();
    await vi.waitFor(() =>
      expect(installed(run)[0]).toMatchObject({ runtime: "subscription" }),
    );
  });

  it("says where a failed switch went wrong", async () => {
    const { run } = await openPage(downloading());
    run.mockRejectedValueOnce(new Error("The installer stopped answering."));
    document.querySelector<HTMLButtonElement>('[data-leave="choose"]')!.click();
    await vi.waitFor(() =>
      expect($("leave-error").textContent).toBe(
        "The installer stopped answering.",
      ),
    );
    expect(
      document.querySelector('section[data-step="installing"].active'),
    ).not.toBeNull();
  });

  it("keeps the install line to the install while the model downloads", async () => {
    const base = state("installing");
    const background = {
      model: "qwen3-8b",
      state: "downloading" as const,
      completed: 1,
      total: 2,
    };
    const { push } = await openPage({
      ...base,
      localServer: { ...base.localServer, backgroundModel: background },
    });
    expect($("installing-step").textContent).toBe("Configuring your workspace");
    const ready = state("ready", { email: "admin@gmail.com" });
    push({
      ...ready,
      localServer: { ...ready.localServer, backgroundModel: background },
    });
    expect(document.getElementById("ready-lead")).toBeNull();
  });
});

describe("setup page sign-in account", () => {
  it("never asks for an account before Install", async () => {
    const { run } = await openPage(welcome(capable), "welcome");
    $("source-continue").click();
    for (const id of [
      "credentials-row",
      "credentials-sheet",
      "credentials-edit",
    ])
      expect(document.getElementById(id)).toBeNull();
    $("local-install").click();
    await vi.waitFor(() => expect(installed(run)).toHaveLength(1));
    expect(installed(run)[0]).not.toHaveProperty("account");
  });

  it("omits password management controls on the ready screen", async () => {
    const { push } = await openPage();
    push(state("ready", { email: "admin@gmail.com" }));
    for (const id of [
      "account",
      "account-toggle",
      "account-change",
      "account-change-open",
      "account-new-password",
    ])
      expect(document.getElementById(id)).toBeNull();
  });
});

describe("setup page permissions", () => {
  it("names the menu bar on macOS and the system tray elsewhere", async () => {
    const permissions = () =>
      document.querySelector('[data-step="permissions"]')!.textContent!;
    for (const [platform, place] of [
      ["darwin", "menu bar"],
      ["win32", "system tray"],
      ["linux", "system tray"],
    ] as const) {
      await openPage({ ...welcome(capable), platform }, "welcome");
      const words = permissions().replace(/\s+/g, " ");
      expect(words).toContain(`Change these later from the ${place} or`);
      expect(words).toContain(`Start in the ${place} when you log in.`);
      if (platform !== "darwin") expect(words).not.toContain("menu bar");
    }
  });
});

describe("setup page installing", () => {
  // A failure scrolls its actions into view, which jsdom lacks.
  beforeEach(() => {
    Element.prototype.scrollIntoView = () => {};
  });
  const withLocal = (
    phase: SetupState["localServer"]["phase"],
    fields: Partial<SetupState["localServer"]> = {},
  ): SetupState => {
    const base = state(phase);
    return { ...base, localServer: { ...base.localServer, ...fields } };
  };

  it("shows one bar and one line that changes with the step", async () => {
    const { push } = await openPage(withLocal("installing"));
    const section = document.querySelector('[data-step="installing"]')!;
    // No checklist, timings or second line.
    expect(section.querySelectorAll('[role="progressbar"]')).toHaveLength(1);
    for (const id of [
      "installing-checks",
      "installing-transfer",
      "installing-waiting",
      "installing-plan",
    ])
      expect(document.getElementById(id)).toBeNull();
    expect($("installing-title").textContent).toBe("Setting up your workspace");
    expect($("installing-lead").hidden).toBe(false);
    expect($("installing-lead").textContent).toBe(
      "Starting local services and preparing your first agent on this device.",
    );
    expect($("installing-step").textContent).toBe("Configuring your workspace");
    expect($("installing-count").textContent).toMatch(/^\d+%$/u);
    push(withLocal("installing", { step: "agents" }));
    expect($("installing-step").textContent).toBe("Creating your first agent");
    // The runtime lookup says what the bar waits on, in the same line.
    push(withLocal("installing", { waiting: "runtime" }));
    expect($("installing-step").textContent).toBe("Checking the AI runtime…");
    expect($("installing-actions").hidden).toBe(true);
  });

  it("draws Linger's mark, its trace following the bar and stopping grey on a failure", async () => {
    const { push } = await openPage(withLocal("installing", { progress: 0.4 }));
    // Every mark is the favicon's wedge and dot, the same on every source.
    expect($("logo-wedge").getAttribute("d")).toMatch(/^M316\.285,237\.609c/u);
    expect($("logo-dot").getAttribute("d")).toMatch(/^M642,366c/u);
    const fills = [...document.querySelectorAll(".source-card .mk-fill")];
    expect(fills).toHaveLength(3);
    for (const fill of fills)
      expect(fill.getAttribute("href")).toBe("#logo-wedge");
    expect(document.querySelectorAll(".orb")).toHaveLength(0);
    const mark = $("sc-mark");
    // The page's own .scene (the old top-bar art) is hidden in the wizard;
    // the install mark must not share that class.
    expect(mark.matches(".scene")).toBe(false);
    const trace = mark.querySelector<SVGPathElement>(".mk-trace")!;
    const traced = () => 100 - Number(trace.style.strokeDashoffset);
    const bar = () => Number($("installing-bar").getAttribute("aria-valuenow"));
    expect(bar()).toBeGreaterThanOrEqual(40);
    expect(traced()).toBe(bar());
    expect(mark.classList.contains("off")).toBe(false);
    push(withLocal("installing", { progress: 0.7 }));
    expect(bar()).toBeGreaterThanOrEqual(70);
    expect(traced()).toBe(bar());
    // A failure greys the mark; the trace stays with the bar, which stops
    // within the step that failed.
    push(
      withLocal("failed", { progress: 0.7, message: "Services did not start" }),
    );
    expect(mark.classList.contains("off")).toBe(true);
    expect(mark.classList.contains("breathe")).toBe(false);
    expect(traced()).toBe(bar());
  });

  it("folds a download into the same line, in its own words", async () => {
    // The installer's words name tools and timings; the line does not, and
    // it carries no file sizes: the bar says how far.
    const { push } = await openPage(
      withLocal("installing", {
        step: "download",
        progress: 0,
        transfer: {
          label: "Downloading private Go 1.26.5",
          completed: 26 * 1024 ** 2,
          total: 62 * 1024 ** 2,
          subject: "source",
        },
      }),
    );
    expect($("installing-step").textContent).toBe(
      "Preparing workspace components",
    );
    // The download moves the bar through its step: 26 of 62 MB of the
    // first of the install's steps.
    const steps = withLocal("installing").localServer.steps.length;
    const filled = Number($("installing-bar").getAttribute("aria-valuenow"));
    expect(filled).toBeGreaterThanOrEqual(Math.floor((26 / 62 / steps) * 98));
    expect(filled).toBeLessThan(Math.ceil(100 / steps));
    // The local model downloads while the services start.
    push(
      withLocal("installing", {
        source: "local",
        transfer: {
          label: "Downloading the local model files…",
          completed: 12 * GB,
          total: 31 * GB,
          bytesPerSecond: 50 * 1024 ** 2,
          subject: "model",
        },
      }),
    );
    expect($("installing-step").textContent).toBe(
      "Downloading the local model",
    );
    push(
      withLocal("installing", {
        source: "local",
        transfer: {
          label: "Downloading the local model files…",
          completed: 3 * GB,
          total: 4 * GB,
          partial: true,
          subject: "model",
        },
      }),
    );
    expect($("installing-step").textContent).toBe(
      "Downloading the local model",
    );
    push(withLocal("installing", { source: "local" }));
    expect($("installing-step").textContent).toBe("Configuring your workspace");
  });

  it("calls a copy from the package by its step, and names what it fetches", async () => {
    // PostgreSQL and the model tools ship inside the package: copying them
    // moves bytes but downloads nothing, so the line keeps the step's words.
    const { push } = await openPage(
      withLocal("installing", {
        step: "prepare",
        transfer: {
          label: "Unpacking PostgreSQL",
          completed: 20 * 1024 ** 2,
          total: 35 * 1024 ** 2,
          subject: "bundled",
        },
      }),
    );
    expect($("installing-step").textContent).toBe("Starting local services");
    const fetched = (
      subject: string,
      name?: string,
    ): ReturnType<typeof withLocal> =>
      withLocal("installing", {
        step: "services",
        transfer: {
          label: "Downloading…",
          completed: 1,
          total: 2,
          subject,
          ...(name ? { name } : {}),
        },
      } as never);
    for (const [subject, name, line] of [
      ["gateway", undefined, "Downloading the model gateway"],
      ["engine", undefined, "Downloading the inference engine"],
      ["kit", undefined, "Downloading the model tools"],
      ["dependency", undefined, "Downloading components"],
      ["harness", "codex", "Downloading the Codex runtime"],
      ["harness", "claude", "Downloading the Claude Code runtime"],
      ["harness", undefined, "Downloading the AI runtime"],
    ] as const) {
      push(fetched(subject, name));
      expect($("installing-step").textContent).toBe(line);
    }
  });

  it("says what went wrong, with Back to choices and Report issue", async () => {
    const { push } = await openPage(
      withLocal("failed", { message: "Services did not start" }),
    );
    expect($("installing-title").textContent).toBe("Setup stopped");
    expect($("installing-lead").hidden).toBe(true);
    expect($("installing-error").textContent).toBe("Services did not start");
    expect($("installing-actions").hidden).toBe(false);
    const section = document.querySelector('[data-step="installing"]')!;
    const shown = [...section.querySelectorAll<HTMLButtonElement>("button")]
      .filter((el) => !el.closest("[hidden]"))
      .map((el) => el.id);
    expect(shown).toEqual(["install-back", "report-issue"]);
    expect($("install-back").textContent).toBe("Back to choices");
    expect($("report-issue").textContent).toBe("Report issue");
    for (const id of ["local-retry", "local-back", "send-diagnostics"])
      expect(document.getElementById(id)).toBeNull();
    // A runtime lookup that did not finish says so briefly.
    push(
      withLocal("failed", {
        message:
          "Checking the AI runtime on this computer did not finish in time.",
        failure: "runtime_lookup_timed_out",
      }),
    );
    expect($("installing-error").textContent).toBe(
      "Checking the AI runtime took too long.",
    );
  });

  it("returns to source choices from a failed install and installs the newly chosen source", async () => {
    const failedLocal = withLocal("failed", {
      source: "local",
      message:
        "This computer can't run the local model right now. Choose another AI runtime and try again.",
      localModels: {
        state: "checked",
        eligible: true,
        memoryBytes: 32_000_000_000,
        diskFreeBytes: 100_000_000_000,
        model: {
          library: "inkling-2-mini-q3-poly:UD-Q3_K_XL",
          name: "Inkling 2 Mini",
          downloadBytes: 5_000_000_000,
          diskBytes: 5_000_000_000,
          memoryBytes: 6_000_000_000,
        },
        models: [
          {
            library: "inkling-2-mini-q3-poly:UD-Q3_K_XL",
            name: "Inkling 2 Mini",
            quant: "UD-Q3_K_XL",
            fits: true,
            recommended: true,
            downloadBytes: 5_000_000_000,
            memoryBytes: 6_000_000_000,
          },
        ],
      },
    });
    const { run } = await openPage(failedLocal);
    run.mockImplementation(async (command: SetupCommand) => {
      if (command.op === "local.byok.check")
        return {
          ...failedLocal,
          localServer: {
            ...failedLocal.localServer,
            byokCheck: {
              state: "ready",
              protocol: "openai-chat",
              url: "https://api.example.com/v1/chat/completions",
              modelId: "gpt-5",
              contextWindow: 128_000,
            },
          },
        };
      if (command.op === "local.start")
        return withLocal("installing", { source: "byok" });
      return failedLocal;
    });

    $("install-back").click();

    expect(
      document.querySelector('section[data-step="welcome"].active'),
    ).not.toBeNull();
    expect(
      (document.querySelector('section[data-step="welcome"]') as HTMLElement)
        .dataset.stage,
    ).toBe("choose");
    expect(document.body.dataset.scene).toBeUndefined();
    expect(document.body.dataset.failed).toBeUndefined();

    // Switch to BYOK and install: must test BYOK and start "pi", not replay the failed "local".
    card("byok").click();
    $("source-continue").click();
    ($("byok-url") as HTMLInputElement).value = "https://api.example.com";
    ($("byok-url") as HTMLInputElement).dispatchEvent(new Event("input"));
    ($("byok-key") as HTMLInputElement).value = "sk-test-123";
    ($("byok-key") as HTMLInputElement).dispatchEvent(new Event("input"));
    ($("byok-model") as HTMLInputElement).value = "gpt-5";
    ($("byok-model") as HTMLInputElement).dispatchEvent(new Event("input"));
    expect(($("local-install") as HTMLButtonElement).disabled).toBe(false);

    $("local-install").click();

    await vi.waitFor(() =>
      expect(run).toHaveBeenCalledWith(
        expect.objectContaining({
          op: "local.byok.check",
          byok: expect.objectContaining({ modelId: "gpt-5" }),
        }),
      ),
    );
    await vi.waitFor(() =>
      expect(run).toHaveBeenCalledWith(
        expect.objectContaining({
          op: "local.start",
          runtime: "pi",
          byok: expect.objectContaining({ modelId: "gpt-5" }),
        }),
      ),
    );
    expect(
      document.querySelector('section[data-step="installing"].active'),
    ).not.toBeNull();
  });

  it("keeps the background local-model download bar and disabled local card after Back to choices", async () => {
    const failedWithBackground = withLocal("failed", {
      source: "byok",
      message: "BYOK provider returned HTTP 401",
      backgroundModel: {
        state: "downloading",
        model: "inkling-2-mini-q3-poly:UD-Q3_K_XL",
        completed: 2_500_000_000,
        total: 5_000_000_000,
      },
      localModels: {
        state: "checked",
        eligible: true,
        memoryBytes: 32_000_000_000,
        diskFreeBytes: 100_000_000_000,
        model: {
          library: "inkling-2-mini-q3-poly:UD-Q3_K_XL",
          name: "Inkling 2 Mini",
          downloadBytes: 5_000_000_000,
          diskBytes: 5_000_000_000,
          memoryBytes: 6_000_000_000,
        },
        models: [
          {
            library: "inkling-2-mini-q3-poly:UD-Q3_K_XL",
            name: "Inkling 2 Mini",
            quant: "UD-Q3_K_XL",
            fits: true,
            recommended: true,
            downloadBytes: 5_000_000_000,
            memoryBytes: 6_000_000_000,
          },
        ],
      },
    });
    await openPage(failedWithBackground);

    $("install-back").click();

    expect($("model-behind").hidden).toBe(false);
    expect($("model-behind-text").textContent).toContain("50%");
    expect(card("local").disabled).toBe(true);
    expect(card("subscription").getAttribute("aria-checked")).toBe("true");
  });

  it("words both in Chinese", async () => {
    const { push } = await openPage(
      withLocal("installing", { waiting: "runtime" }),
      "installing",
      "zh-CN",
    );
    expect($("installing-step").textContent).toBe(zhCN.setup.waitingRuntime);
    push(
      withLocal("failed", {
        message: "Lost the connection to the installer.",
        failure: "runtime_lookup_unreachable",
      }),
    );
    expect($("installing-error").textContent).toBe(
      zhCN.setup.runtimeLookupUnreachable,
    );
    expect($("install-back").textContent).toBe(zhCN.setup.backToChoices);
    expect($("report-issue").textContent).toBe(zhCN.setup.reportIssue);
  });

  it("says beside the install mark that Linger runs locally and is your own agent", async () => {
    for (const [language, want] of [
      [
        "en",
        [
          "Local",
          "Runs on your computer",
          "Personal agent",
          "Works just for you",
        ],
      ],
      [
        "zh-CN",
        [
          zhCN.setup.agentLocal,
          zhCN.setup.agentLocalAbout,
          zhCN.setup.agentPersonal,
          zhCN.setup.agentPersonalAbout,
        ],
      ],
    ] as const) {
      await openPage(withLocal("installing"), "installing", language);
      const cards = [...document.querySelectorAll("#floaters .agent")];
      expect(
        cards.flatMap((card) =>
          [...card.querySelectorAll("b, small")].map((el) => el.textContent),
        ),
      ).toEqual(want);
    }
  });

  it("words a lost installer without asking to try again", async () => {
    for (const [language, want] of [
      ["en", "Couldn't reconnect to the installation."],
      ["zh-CN", zhCN.setup.installerUnreachable],
    ] as const) {
      const { push } = await openPage(
        withLocal("installing"),
        "installing",
        language,
      );
      push(
        withLocal("failed", {
          message: "Couldn't reconnect to the installation.",
          failure: "installer_unreachable",
        }),
      );
      expect($("installing-error").textContent).toBe(want);
      expect($("installing-error").textContent).not.toMatch(/try again/i);
      const section = document.querySelector('[data-step="installing"]')!;
      const shown = [...section.querySelectorAll<HTMLButtonElement>("button")]
        .filter((el) => !el.closest("[hidden]"))
        .map((el) => el.id);
      expect(shown).toEqual(["install-back", "report-issue"]);
    }
  });

  it("words low free GPU memory in the page's language instead of the installer's English", async () => {
    for (const [language, want] of [
      [
        "en",
        "The graphics card doesn't have enough free memory for this local model. Close programs that use the GPU, then go back and try again, or choose another AI runtime.",
      ],
      ["zh-CN", zhCN.setup.localModelGpuMemory],
    ] as const) {
      const { push } = await openPage(
        withLocal("installing"),
        "installing",
        language,
      );
      push(
        withLocal("failed", {
          message:
            "The local model service didn't start or couldn't be verified. Details (STACK_VRAM_INSUFFICIENT): Local model installation or verification did not finish.",
          failure: "local_model_gpu_memory",
        }),
      );
      expect($("installing-error").textContent).toBe(want);
      expect($("installing-error").textContent).not.toMatch(
        /permission|STACK_/i,
      );
    }
  });

  it("says how much GPU memory was free and needed, in GiB with one decimal", async () => {
    for (const [language, want] of [
      [
        "en",
        "The graphics card doesn't have enough free memory for this local model (7.7 GB free, 6.0 GB needed). Close programs that use the GPU, then go back and try again, or choose another AI runtime.",
      ],
      [
        "zh-CN",
        zhCN.setup.localModelGpuMemoryCounts
          .replace("{free}", "7.7 GB")
          .replace("{needed}", "6.0 GB"),
      ],
    ] as const) {
      const { push } = await openPage(
        withLocal("installing"),
        "installing",
        language,
      );
      push(
        withLocal("failed", {
          message: "The local model service didn't start.",
          failure: "local_model_gpu_memory",
          gpuMemory: { freeBytes: 8_268_000_000, requiredBytes: 6_442_450_944 },
        }),
      );
      expect($("installing-error").textContent).toBe(want);
    }
  });
});

describe("setup page Report issue", () => {
  beforeEach(() => {
    Element.prototype.scrollIntoView = () => {};
  });

  const failed = (
    diagnosticsSend?: SetupState["diagnosticsSend"],
  ): SetupState => {
    const base = state("failed");
    return {
      ...base,
      localServer: { ...base.localServer, message: "Services did not start" },
      ...(diagnosticsSend ? { diagnosticsSend } : {}),
    };
  };

  it("saves diagnostics to Downloads while no receiver is set up", async () => {
    const { run, push } = await openPage(failed());
    expect($("send-modal").hidden).toBe(true);
    $("report-issue").click();
    await vi.waitFor(() =>
      expect(run).toHaveBeenCalledWith({ op: "diagnostics.save" }),
    );
    push({
      ...failed(),
      diagnostics: { file: "linger-diagnostics.zip" },
    } as SetupState);
    expect($("diagnostics-note").textContent).toBe(
      "Saved linger-diagnostics.zip. Send it to Linger support.",
    );
  });

  it("asks before sending and lists every file", async () => {
    const { run, push } = await openPage(failed({ phase: "idle" }));
    $("report-issue").click();
    await vi.waitFor(() =>
      expect(run).toHaveBeenCalledWith({
        op: "diagnostics.send",
        action: "start",
      }),
    );
    push(failed({ phase: "preparing" }));
    expect($("send-modal").hidden).toBe(false);
    expect($("send-title").textContent).toBe("Preparing diagnostics");
    expect($("send-primary").hidden).toBe(true);
    push(
      failed({
        phase: "confirm",
        host: "diagnostics.example.com",
        files: ["summary.json", "desktop/logs/main.log"],
        bytes: 2048,
      }),
    );
    expect($("send-title").textContent).toBe(
      "Send diagnostics to diagnostics.example.com?",
    );
    expect($("send-lead").textContent).toContain("2 files, 2 KB");
    expect($("send-lead").textContent).toContain("home folder path");
    expect(
      [...$("send-files").querySelectorAll("li")].map((li) => li.textContent),
    ).toEqual(["summary.json", "desktop/logs/main.log"]);
    expect($("send-primary").textContent).toBe("Send");
    expect($("send-close").textContent).toBe("Cancel");
    $("send-primary").click();
    await vi.waitFor(() =>
      expect(run).toHaveBeenLastCalledWith({
        op: "diagnostics.send",
        action: "confirm",
      }),
    );
  });

  it("shows progress, then the report id to copy", async () => {
    const { run, push } = await openPage(failed({ phase: "idle" }));
    push(
      failed({
        phase: "sending",
        host: "diagnostics.example.com",
        sent: 512,
        total: 2048,
      }),
    );
    expect($("send-title").textContent).toBe("Sending diagnostics");
    expect($("send-lead").textContent).toBe(
      "Uploading to diagnostics.example.com… 25%",
    );
    expect($("send-track").hidden).toBe(false);
    expect($("send-fill").style.width).toBe("25%");
    expect($("send-close").hidden).toBe(true);
    push(
      failed({
        phase: "sent",
        host: "diagnostics.example.com",
        reportId: "LD-7K3Q9XPM",
      }),
    );
    expect($("send-report").hidden).toBe(false);
    expect($("send-report-id").textContent).toBe("LD-7K3Q9XPM");
    $("send-primary").click();
    await vi.waitFor(() =>
      expect($("send-primary").textContent).toBe("Copied"),
    );
    expect(run).toHaveBeenCalledWith({
      op: "diagnostics.send",
      action: "copy",
    });
    $("send-close").click();
    await vi.waitFor(() =>
      expect(run).toHaveBeenLastCalledWith({
        op: "diagnostics.send",
        action: "cancel",
      }),
    );
  });

  it("retries a send that can be retried, else saves it to Downloads", async () => {
    const { run, push } = await openPage(failed({ phase: "idle" }));
    push(failed({ phase: "failed", error: "Couldn't reach it", retry: true }));
    expect($("send-error").textContent).toBe("Couldn't reach it");
    expect($("send-primary").textContent).toBe("Try Again");
    $("send-primary").click();
    await vi.waitFor(() =>
      expect(run).toHaveBeenLastCalledWith({
        op: "diagnostics.send",
        action: "retry",
      }),
    );
    push(failed({ phase: "failed", error: "Too large", retry: false }));
    expect($("send-primary").textContent).toBe("Save to Downloads");
    expect($("send-close").textContent).toBe("Close");
    $("send-primary").click();
    await vi.waitFor(() =>
      expect(run).toHaveBeenLastCalledWith({ op: "diagnostics.save" }),
    );
    expect(run).toHaveBeenCalledWith({
      op: "diagnostics.send",
      action: "cancel",
    });
  });
});

describe("setup page in Chinese", () => {
  const zh = zhCN.setup;
  const fill = (text: string, values: Record<string, string>) =>
    text.replace(/\{(\w+)\}/gu, (_, name: string) => values[name]!);

  it("speaks the language it was served in", async () => {
    await openPage(welcome(capable), "welcome", "zh-CN");
    // The harness loads the body only; static text comes from data-t.
    expect($("intro-title").textContent).toBe(zh.welcomeTitle);
    expect($("welcome-title").textContent).toBe(zh.chooseTitle);
    expect($("welcome-lead").hidden).toBe(true);
    expect($("step-label").textContent).toBe(
      fill(zh.stepOf, { step: "1", total: "3" }),
    );
    expect($("source-local-about").textContent).toBe(zh.sourceLocalAbout);
    expect(card("byok").querySelector("b")!.textContent).toBe(zh.sourceByok);
    expect($("source-byok-about").textContent).toBe(zh.sourceByokAbout);
    expect($("source-sub-about").textContent).toBe(zh.sourceSubAbout);
    expect($("source-sub-about").textContent).not.toMatch(/ChatGPT|Claude/i);
    expect(document.body.textContent).not.toContain("BYOK");
    $("source-continue").click();
    expect($("step-label").textContent).toBe(
      fill(zh.stepOf, { step: "2", total: "3" }),
    );
    expect($("welcome-lead").hidden).toBe(false);
    expect($("welcome-lead").textContent).toBe(zh.settingsLeadLocal);
    expect($("plan-line").textContent).toBe("");
    expect($("local-install-label").textContent).toBe(zh.install);
    $("source-back").click();
    expect($("welcome-lead").hidden).toBe(true);
    open("byok");
    expect($("welcome-title").textContent).toBe(zh.sourceByok);
    expect($("welcome-lead").textContent).toBe(zh.settingsLeadByok);
  });

  it("words the subscription runtimes from the catalog", async () => {
    await openPage(
      welcome(small, {
        runtimes: rows(
          { installed: true },
          { installed: true, signedIn: true },
        ),
      }),
      "welcome",
      "zh-CN",
    );
    open("subscription");
    expect($("welcome-lead").textContent).toBe(zh.settingsLeadSub);
    expect(inRow("claude", "[data-runtime-sub]").textContent).toBe(
      zh.rtInstalledNotSignedIn,
    );
    expect(inRow("claude", "[data-runtime-signin]").textContent).toBe(
      zh.rtConnect,
    );
    expect(inRow("codex", "[data-runtime-sub]").textContent).toBe(
      zh.rtConnected,
    );
  });

  it("words a held local model from the catalog", async () => {
    await openPage(welcome(held), "welcome", "zh-CN");
    expect($("source-local-about").textContent).toBe(zh.onHold);
    expect($("plan-why").textContent).toBe(zh.reasonHeld);
    expect($("local-recheck").getAttribute("aria-label")).toBe(zh.checkAgain);
    expect($("local-recheck").getAttribute("title")).toBe(zh.checkAgain);
    expect($("local-card-item").contains($("plan-why"))).toBe(true);
    expect($("local-card-item").contains($("local-recheck"))).toBe(true);
  });

  it("names the download in its words", async () => {
    const base = state("installing");
    await openPage(
      {
        ...base,
        localServer: {
          ...base.localServer,
          source: "local",
          transfer: {
            label: "Downloading the local model files…",
            completed: 3 * GB,
            total: 4 * GB,
            partial: true,
            subject: "model",
          },
        },
      },
      "installing",
      "zh-CN",
    );
    expect($("installing-title").textContent).toBe(zh.installingTitle);
    expect($("installing-lead").textContent).toBe(zh.installingLead);
    expect($("installing-step").textContent).toBe(zh.stepModel);
  });

  it("words the loader and passwordless ready screen in Chinese", async () => {
    await openPage(welcome({ state: "checking" }), "welcome", "zh-CN");
    expect($("welcome-checking").getAttribute("aria-label")).toBe(
      zh.gettingReady,
    );
    expect($("source-local-about").textContent).toBe(zh.checkingComputer);
    const { push } = await openPage(undefined, undefined, "zh-CN");
    push(state("ready", { email: "admin@gmail.com" }));
    expect($("ready-title").textContent).toBe(zh.readyTitle);
    expect(document.getElementById("ready-sub")).toBeNull();
    expect(document.getElementById("account-toggle")).toBeNull();
  });
});

describe("setup page model picker", () => {
  // What the kit lists on a 36 GB Mac: two builds of one model, a smaller
  // and faster one, and one that needs more memory. The words stay the same
  // on every system.
  const option = (
    fields: Partial<SetupModelOption> & { library: string },
  ): SetupModelOption => ({
    name: "Inkling 2 Mini (UD-Q4_K_M)",
    publisher: "Thinking Machines",
    quant: "UD-Q4_K_M",
    family: "other",
    featured: true,
    downloadBytes: 16 * GB,
    memoryBytes: 18 * GB,
    fits: true,
    ...fields,
  });
  const listed: SetupLocalModelsCheck = {
    ...capable,
    memoryBytes: 36 * GB,
    totalMemoryBytes: 36 * GB,
    availableMemoryBytes: 27 * GB,
    model: {
      name: "Inkling 2 Mini (UD-Q4_K_M)",
      library: "inkling-2-mini:UD-Q4_K_M",
      downloadBytes: 16 * GB,
      diskBytes: 17 * GB,
      memoryBytes: 18 * GB,
    },
    models: [
      option({
        library: "inkling-2-mini:UD-Q4_K_M",
        quality: 61,
        decodeTokS: 63.2,
        recommended: true,
        role: "smartest",
      }),
      option({
        library: "inkling-2-mini:IQ3_XXS",
        name: "Inkling 2 Mini (IQ3_XXS)",
        quant: "IQ3_XXS",
        downloadBytes: 11 * GB,
        memoryBytes: 13 * GB,
        quality: 58,
        decodeTokS: 71,
      }),
      option({
        library: "spark-x2.6-4b-q4km:Q4_K_M",
        name: "Spark X2.6 4B (Q4_K_M)",
        publisher: "XHToken",
        featured: undefined,
        downloadBytes: 3 * GB,
        memoryBytes: 5 * GB,
        quality: 44,
        decodeTokS: 140,
        role: "fastest",
      }),
      option({
        library: "qwen3.8-flash-next-iq2xs:IQ2_XS",
        name: "Qwen 3.8 Flash Next (IQ2_XS)",
        publisher: "Qwen",
        family: "qwen",
        featured: undefined,
        downloadBytes: 48 * GB,
        memoryBytes: 52 * GB,
        fits: false,
        tooLarge: true,
        needsMemoryBytes: 52 * GB,
      }),
    ],
  };
  const onMac = () => ({ ...welcome(listed), platform: "darwin" as const });
  const rowFor = (library: string) =>
    document.querySelector<HTMLButtonElement>(
      `#model-list .mrow[data-library="${library}"]`,
    )!;

  it("shows the kit's pick on the card with its estimates", async () => {
    await openPage(onMac(), "welcome");
    open("local");
    // Shows the kit's model name verbatim without synthesized suffixes.
    expect($("local-model-name").textContent).toBe(
      "Inkling 2 Mini (UD-Q4_K_M)",
    );
    // Who makes it, and nothing more: no parameter counts.
    expect($("local-model-sub").textContent).toBe("Thinking Machines");
    // Its maker's logo before the name, as on the Local models page.
    expect($("local-model-icon").dataset.brand).toBe("thinkingmachines");
    expect($("local-model-icon").dataset.fullBleed).toBe("true");
    expect(
      $("local-model-icon").querySelector("img")!.getAttribute("src"),
    ).toBe("model-logo/thinkingmachines.png");
    // No pitch line while the model fits.
    expect($("local-model-why-row").hidden).toBe(true);
    // Two estimates; the download size is not on the card.
    expect($("local-model-quality").textContent).toBe("≈ Sonnet 4.6");
    expect($("local-model-speed").textContent).toBe("~63 tok/s");
    expect(
      [...document.querySelectorAll("#local-facts > div")].map(
        (cell) => cell.querySelector("span")!.textContent,
      ),
    ).toEqual(["Quality", "Speed · est."]);
    expect(document.getElementById("local-model-needs")).toBeNull();
    expect($("local-model-mem").textContent).toBe("18 GB of 36 GB");
    // The bar: what macOS and apps hold now (36 - 27 GB), then the model,
    // then what is free, with a key for each.
    expect($("local-model-sys").style.width).toBe("25%");
    expect($("local-model-bar").style.width).toBe("50%");
    expect(
      [...document.querySelectorAll("#local-model-memory .memkey > span")].map(
        (key) => key.textContent,
      ),
    ).toEqual(["System & apps", "Inkling 2 Mini (UD-Q4_K_M)", "Free"]);
    expect($("model-change").hidden).toBe(false);
    expect($("model-sheet").hidden).toBe(true);
  });

  it("lists every model with its estimates, and dims one too large", async () => {
    await openPage(onMac(), "welcome");
    open("local");
    $("model-change").click();
    expect($("model-sheet").hidden).toBe(false);
    expect($("model-change").getAttribute("aria-expanded")).toBe("true");
    expect($("model-sheet-title").textContent).toBe("Models for this computer");
    // No subtitle: the estimates carry their own ≈ and ~.
    expect(document.querySelector("#model-sheet .head p")).toBeNull();
    const rows =
      document.querySelectorAll<HTMLButtonElement>("#model-list .mrow");
    expect(rows).toHaveLength(4);
    // What fits comes first; what cannot run here is last, dimmed.
    expect(rows[3]!.dataset.library).toBe("qwen3.8-flash-next-iq2xs:IQ2_XS");
    const best = rowFor("inkling-2-mini:UD-Q4_K_M");
    expect(best.getAttribute("aria-checked")).toBe("true");
    expect(document.activeElement).toBe(best);
    expect(best.querySelector(".nm")!.textContent).toBe(
      "Inkling 2 Mini (UD-Q4_K_M)",
    );
    expect(best.querySelector(".tg")!.textContent).toBe("Thinking Machines");
    // Each row leads with its maker's logo: Inkling's, XHToken's for its
    // Spark id, and Qwen's for its family.
    expect(
      [...rows].map(
        (row) => row.querySelector<HTMLElement>(".m-ico")!.dataset.brand,
      ),
    ).toEqual(["thinkingmachines", "thinkingmachines", "xhtoken", "qwen"]);
    expect(
      [...rows].map((row) =>
        row.querySelector(".m-ico img")!.getAttribute("src"),
      ),
    ).toEqual([
      "model-logo/thinkingmachines.png",
      "model-logo/thinkingmachines.png",
      "model-logo/xhtoken.png",
      "model-logo/qwen.svg",
    ]);
    expect(
      [...rows].map((row) => row.querySelector(".tg")!.textContent),
    ).toEqual(["Thinking Machines", "Thinking Machines", "XHToken", "Qwen"]);
    expect([...best.querySelectorAll(".mc")].map((c) => c.textContent)).toEqual(
      ["16.0 GB", "Best fit"],
    );
    expect(
      [...best.querySelectorAll(".meter em")].map((c) => c.textContent),
    ).toEqual(["≈ Sonnet 4.6", "~63 tok/s"]);
    expect(
      rowFor("inkling-2-mini:IQ3_XXS").querySelector(".nm")!.textContent,
    ).toBe("Inkling 2 Mini (IQ3_XXS)");
    // Fastest only where the kit says so.
    expect(
      [...rowFor("spark-x2.6-4b-q4km:Q4_K_M").querySelectorAll(".mc")].map(
        (c) => c.textContent,
      ),
    ).toEqual(["3.0 GB", "Fastest"]);
    const large = rowFor("qwen3.8-flash-next-iq2xs:IQ2_XS");
    expect(large.disabled).toBe(true);
    expect(large.querySelector(".needs")!.textContent).toBe(
      "Needs 96 GB of memory",
    );
    expect(large.querySelector(".meter")).toBeNull();
    $("model-sheet").dispatchEvent(
      new KeyboardEvent("keydown", { key: "Escape", bubbles: true }),
    );
    expect($("model-change").getAttribute("aria-expanded")).toBe("false");
    expect($("model-sheet").hidden).toBe(true);
    expect(stage()).toBe("settings");
  });

  it("presents the catalog's per-tier build first while the recommended one stays the pick", async () => {
    // An 8-16 GB card: localmodels marks the compact candidate as the build
    // to present first, and the UD build stays the recommended default.
    const tierListed: SetupLocalModelsCheck = {
      ...listed,
      models: [
        option({
          library: "inkling-2-mini-q3-poly:UD-Q3_K_XL",
          name: "Inkling 2 Mini (UD-Q3_K_XL)",
          groupId: "inkling-2-mini",
          quant: "UD-Q3_K_XL",
          bestForHost: true,
          recommended: true,
          downloadBytes: 13 * GB,
          memoryBytes: 15 * GB,
          quality: 61,
          decodeTokS: 54.9,
        }),
        option({
          library: "inkling-2-mini-gsq-iq3s-poly:GSQ-RCO-IQ3_S",
          name: "Inkling 2 Mini (GSQ-RCO-IQ3_S)",
          groupId: "inkling-2-mini",
          quant: "GSQ-RCO-IQ3_S",
          bestForTier: true,
          quantFidelity: "high_fidelity_compact",
          downloadBytes: 11 * GB,
          memoryBytes: 13 * GB,
          quality: 58,
          decodeTokS: 69.4,
        }),
      ],
    };
    await openPage(
      { ...welcome(tierListed), platform: "linux" as const },
      "welcome",
    );
    open("local");
    // The card still offers the recommended build to install.
    expect($("local-model-name").textContent).toBe(
      "Inkling 2 Mini (UD-Q3_K_XL)",
    );
    $("model-change").click();
    expect(
      [
        ...document.querySelectorAll<HTMLButtonElement>("#model-list .mrow"),
      ].map((row) => row.dataset.library),
    ).toEqual([
      "inkling-2-mini-gsq-iq3s-poly:GSQ-RCO-IQ3_S",
      "inkling-2-mini-q3-poly:UD-Q3_K_XL",
    ]);
    const tier = rowFor("inkling-2-mini-gsq-iq3s-poly:GSQ-RCO-IQ3_S");
    const recommended = rowFor("inkling-2-mini-q3-poly:UD-Q3_K_XL");
    // The candidate is presented first, never labelled the pick.
    expect(tier.dataset.rec).toBe("false");
    expect(recommended.dataset.rec).toBe("true");
    expect(
      [...tier.querySelectorAll(".mc")].map((chip) => chip.textContent),
    ).toEqual(["11.0 GB", "High-fidelity compact"]);
    expect(
      [...recommended.querySelectorAll(".mc")].map((chip) => chip.textContent),
    ).toEqual(["13.0 GB", "Best fit"]);
    expect(recommended.getAttribute("aria-checked")).toBe("true");
  });

  it("finds each model's logo as the Local models page does", async () => {
    const other = (library: string, fields: Partial<SetupModelOption> = {}) =>
      option({ library, name: library, featured: undefined, ...fields });
    await openPage(
      {
        ...welcome({
          ...listed,
          models: [
            listed.models![0]!,
            other("llama-4-scout:Q4_K_M", { family: "llama" }),
            other("kimi-k3:Q4_K_M", { family: "kimi" }),
            other("starcoder-9b:Q4_K_M", { family: "starcoder" }),
            other("ornith-coder:Q4_K_M", { sourceOrg: "ornith-ai" }),
            other("ling-lite:Q4_K_M"),
            other("tiny-1b:Q4_K_M", { sourceOrg: "someone" }),
          ],
        }),
        platform: "darwin" as const,
      },
      "welcome",
    );
    open("local");
    $("model-change").click();
    const icons = [
      ...document.querySelectorAll<HTMLElement>("#model-list .mrow .m-ico"),
    ];
    expect(icons.map((icon) => icon.dataset.brand)).toEqual([
      "thinkingmachines",
      "meta",
      "kimi",
      // A family with no logo keeps the plain mark, as on that page.
      "default",
      "ornith",
      "inclusionai",
      "default",
    ]);
    expect(icons.map((icon) => icon.dataset.fullBleed)).toEqual([
      "true",
      "false",
      "true",
      "false",
      "true",
      "true",
      "false",
    ]);
    expect(icons[3]!.querySelector("img")).toBeNull();
    expect(icons[3]!.querySelector("svg path")).not.toBeNull();
  });

  it("changes the card to a picked model, checks it fits, and installs it", async () => {
    const { run, push } = await openPage(onMac(), "welcome");
    open("local");
    $("model-change").click();
    rowFor("spark-x2.6-4b-q4km:Q4_K_M").click();
    await vi.waitFor(() => expect($("model-sheet").hidden).toBe(true));
    expect($("local-model-name").textContent).toBe("Spark X2.6 4B (Q4_K_M)");
    expect($("local-model-sub").textContent).toBe("XHToken");
    expect($("local-model-icon").dataset.brand).toBe("xhtoken");
    expect($("local-model-icon").dataset.fullBleed).toBe("false");
    expect($("local-model-quality").textContent).toBe("≈ Gemini 2.5 Pro");
    expect(run).toHaveBeenCalledWith({
      op: "local.model.check",
      model: "spark-x2.6-4b-q4km:Q4_K_M",
    });
    const base = onMac();
    const priced = (modelCheck: SetupState["localServer"]["modelCheck"]) =>
      push({ ...base, localServer: { ...base.localServer, modelCheck } });
    priced({ library: "spark-x2.6-4b-q4km:Q4_K_M", state: "checking" });
    expect($("local-model-why").textContent).toBe(
      "Checking it fits this computer…",
    );
    expect(button("local-install").disabled).toBe(true);
    priced({
      library: "spark-x2.6-4b-q4km:Q4_K_M",
      state: "checked",
      fits: false,
      code: "MEMORY_INSUFFICIENT",
      memoryBytes: 30 * GB,
    });
    expect($("local-model-why").textContent).toBe(
      "Needs 30.0 GB of free memory.",
    );
    expect(button("local-install").disabled).toBe(true);
    priced({
      library: "spark-x2.6-4b-q4km:Q4_K_M",
      state: "checked",
      fits: true,
    });
    expect(button("local-install").disabled).toBe(false);
    $("local-install").click();
    await vi.waitFor(() =>
      expect(installed(run)[0]).toMatchObject({
        runtime: "local",
        model: "spark-x2.6-4b-q4km:Q4_K_M",
      }),
    );
  });

  it("words a picked model refused for its ports and checks it again when picked again", async () => {
    const library = "spark-x2.6-4b-q4km:Q4_K_M";
    for (const [code, expectWhy] of [
      [
        "PORTS_IN_USE",
        "Some local ports that local models need are in use. Close the programs using them, then pick this model again.",
      ],
      [
        "PORT_PROBE_FAILED",
        "Couldn't check whether the ports local models need are free. Wait a moment, then pick this model again.",
      ],
    ] as const) {
      const { run, push } = await openPage(onMac(), "welcome");
      open("local");
      $("model-change").click();
      rowFor(library).click();
      await vi.waitFor(() => expect($("model-sheet").hidden).toBe(true));
      const base = onMac();
      push({
        ...base,
        localServer: {
          ...base.localServer,
          modelCheck: { library, state: "checked", fits: false, code },
        },
      });
      expect($("local-model-why").textContent).toBe(expectWhy);
      expect(button("local-install").disabled).toBe(true);
      run.mockClear();
      $("model-change").click();
      rowFor(library).click();
      await vi.waitFor(() =>
        expect(run).toHaveBeenCalledWith({
          op: "local.model.check",
          model: library,
        }),
      );
    }
  });

  it("installs the kit's pick without a model when none was picked", async () => {
    const { run } = await openPage(onMac(), "welcome");
    open("local");
    $("local-install").click();
    await vi.waitFor(() => expect(installed(run)).toHaveLength(1));
    expect(installed(run)[0]).not.toHaveProperty("model");
    expect(run).not.toHaveBeenCalledWith(
      expect.objectContaining({ op: "local.model.check" }),
    );
  });

  it("offers no picker when the kit lists one model or none", async () => {
    await openPage(welcome(capable), "welcome");
    open("local");
    expect($("model-change").hidden).toBe(true);
    expect($("local-model-name").textContent).toBe("qwen3-8b");
  });

  it("keeps duplicate kit-returned names verbatim without Standard or Compact labels", async () => {
    await openPage(
      {
        ...welcome({
          ...listed,
          models: [
            option({
              library: "inkling-2-mini:UD-Q4_K_M",
              name: "Inkling 2 Mini",
              downloadBytes: 16 * GB,
              recommended: true,
            }),
            option({
              library: "inkling-2-mini:IQ3_XXS",
              name: "Inkling 2 Mini",
              quant: "IQ3_XXS",
              downloadBytes: 11 * GB,
            }),
          ],
        }),
        platform: "darwin" as const,
      },
      "welcome",
    );
    open("local");
    expect($("local-model-name").textContent).toBe("Inkling 2 Mini");
    expect($("local-model-key").textContent).toBe("Inkling 2 Mini");
    $("model-change").click();
    expect(
      [...document.querySelectorAll("#model-list .mrow .nm")].map(
        (el) => el.textContent,
      ),
    ).toEqual(["Inkling 2 Mini", "Inkling 2 Mini"]);
  });

  it("shows engine chips in the picker and card subline only when multiple engines appear", async () => {
    await openPage(
      {
        ...welcome({
          ...listed,
          models: [
            option({
              library: "inkling-2-mini:UD-Q4_K_M",
              name: "Inkling 2 Mini (UD-Q4_K_M)",
              engine: "llama.cpp",
              engineLabel: "llama.cpp b12588 · Metal",
              downloadBytes: 16 * GB,
              recommended: true,
            }),
            option({
              library: "inkling-2-mini-q4-poly:UD-Q4_K_XL",
              name: "Inkling 2 Mini (UD-Q4_K_XL) · PolyStrata",
              quant: "UD-Q4_K_XL",
              engine: "polystrata",
              engineLabel: "PolyStrata 0.2.20-poly.9 · Metal",
              downloadBytes: 17 * GB,
            }),
          ],
        }),
        platform: "darwin" as const,
      },
      "welcome",
    );
    open("local");
    expect($("local-model-sub").textContent).toBe(
      "Thinking Machines · llama.cpp",
    );

    $("model-change").click();
    const llamaRow = rowFor("inkling-2-mini:UD-Q4_K_M");
    const polyRow = rowFor("inkling-2-mini-q4-poly:UD-Q4_K_XL");
    expect(
      [...llamaRow.querySelectorAll(".mc")].map((c) => c.textContent),
    ).toEqual(["16.0 GB", "llama.cpp", "Best fit"]);
    expect(llamaRow.querySelector(".nm")?.textContent).toBe(
      "Inkling 2 Mini (UD-Q4_K_M)",
    );
    expect(polyRow.querySelector(".nm")?.textContent).toBe(
      "Inkling 2 Mini (UD-Q4_K_XL)",
    );
    expect(
      [...polyRow.querySelectorAll(".mc")].map((c) => c.textContent),
    ).toEqual(["17.0 GB", "PolyStrata"]);
    const llamaChip = llamaRow.querySelector<HTMLElement>(
      '.mc[data-kind="engine"]',
    )!;
    expect(llamaChip.dataset.engine).toBe("llama.cpp");
    expect(llamaChip.dataset.accelerated).toBeUndefined();
    const polyChip = polyRow.querySelector<HTMLElement>(
      '.mc[data-kind="engine"]',
    )!;
    expect(polyChip.dataset.engine).toBe("polystrata");
    expect(polyChip.dataset.accelerated).toBe("true");
    expect(polyChip.title).toBe("PolyStrata 0.2.20-poly.9 · Metal");

    polyRow.click();
    await vi.waitFor(() => expect($("model-sheet").hidden).toBe(true));
    expect($("local-model-name").textContent).toBe(
      "Inkling 2 Mini (UD-Q4_K_XL)",
    );
    expect($("local-model-key").textContent).toBe(
      "Inkling 2 Mini (UD-Q4_K_XL)",
    );
    expect($("local-model-sub").textContent).toBe(
      "Thinking Machines · PolyStrata",
    );
    // Step 1 does not repeat "· PolyStrata" when a dev105+ option has no displayName.
    await openPage(
      {
        ...welcome({
          ...listed,
          model: {
            name: "Inkling 2 Mini (UD-Q4_K_XL) · PolyStrata",
            library: "inkling-2-mini-q4-poly:UD-Q4_K_XL",
            downloadBytes: 17 * GB,
            diskBytes: 18 * GB,
            memoryBytes: 17 * GB,
          },
          models: [
            option({
              library: "inkling-2-mini-q4-poly:UD-Q4_K_XL",
              name: "Inkling 2 Mini (UD-Q4_K_XL) · PolyStrata",
              quant: "UD-Q4_K_XL",
              engine: "polystrata",
              downloadBytes: 17 * GB,
              recommended: true,
            }),
          ],
        }),
        platform: "darwin" as const,
      },
      "welcome",
    );
    expect($("source-local-about").textContent).toBe(
      "Inkling 2 Mini (UD-Q4_K_XL) · PolyStrata · On this computer",
    );
  });

  it("shows PolyStrata, high-fidelity compact badges, context window, split VRAM + System RAM bars, grouped picker, and PolyStrata engine progress", async () => {
    const polyModels: SetupLocalModelsCheck = {
      ...capable,
      gpu: "RTX 4060 Ti 16GB",
      gpuTotalMemoryBytes: 16 * GB,
      gpuFreeMemoryBytes: 14 * GB,
      memoryBytes: 32 * GB,
      totalMemoryBytes: 32 * GB,
      availableMemoryBytes: 24 * GB,
      model: {
        name: "Inkling 2 Mini (GSQ-RCO-IQ3_S) · PolyStrata",
        library: "inkling-2-mini-gsq-iq3s-poly:GSQ-RCO-IQ3_S",
        downloadBytes: 10.6 * GB,
        diskBytes: 11 * GB,
        memoryBytes: 8.9 * GB,
      },
      models: [
        option({
          library: "inkling-2-mini-gsq-iq3s-poly:GSQ-RCO-IQ3_S",
          name: "Inkling 2 Mini (GSQ-RCO-IQ3_S) · PolyStrata",
          displayName: "Inkling 2 Mini",
          groupId: "inkling-2-mini",
          quant: "GSQ-RCO-IQ3_S",
          engine: "polystrata",
          engineDisplayName: "PolyStrata",
          engineLabel: "PolyStrata 0.2.20-poly.9 · CUDA",
          fit: "gpu",
          offloadMode: "hybrid_gpu_ram",
          hostRamBytes: 1.2 * GB,
          contextTokens: 131_072,
          quantMethod: "gsq_rco",
          quantFidelity: "high_fidelity_compact",
          baselineComparison: {
            referenceQuant: "UD-Q4_K_XL",
            downloadSavedBytes: 5.8 * GB,
            memorySavedBytes: 5.1 * GB,
            contextDeltaTokens: 0,
          },
          downloadBytes: 10.6 * GB,
          memoryBytes: 8.9 * GB,
          quality: 54,
          decodeTokS: 96,
          recommended: true,
          bestForHost: true,
        }),
        option({
          library: "inkling-2-mini:UD-Q4_K_M",
          name: "Inkling 2 Mini (UD-Q4_K_M)",
          displayName: "Inkling 2 Mini",
          groupId: "inkling-2-mini",
          quant: "UD-Q4_K_M",
          engine: "llama.cpp",
          engineDisplayName: "llama.cpp",
          fit: "gpu",
          contextTokens: 131_072,
          quantFidelity: "near_lossless",
          downloadBytes: 16.4 * GB,
          memoryBytes: 14 * GB,
          quality: 55,
          decodeTokS: 52,
        }),
        option({
          library: "inkling-2-mini-q2-poly:UD-Q2_K_XL",
          name: "Inkling 2 Mini (UD-Q2_K_XL)",
          displayName: "Inkling 2 Mini",
          groupId: "inkling-2-mini",
          quant: "UD-Q2_K_XL",
          engine: "polystrata",
          engineDisplayName: "PolyStrata",
          fit: "gpu",
          quantFidelity: "ultra_compact",
          downloadBytes: 8 * GB,
          memoryBytes: 7 * GB,
          quality: 38,
          decodeTokS: 108,
        }),
      ],
    };

    const { push } = await openPage(welcome(polyModels), "welcome");
    // Step 1 Local model card previews model + PolyStrata.
    expect($("source-local-about").textContent).toBe(
      "Inkling 2 Mini · PolyStrata · On this computer",
    );

    open("local");
    // Step 2 shows clean displayName + Recommended + High-fidelity compact (never Near-lossless) + PolyStrata.
    expect($("local-model-name").textContent).toBe("Inkling 2 Mini");
    expect($("local-model-badges").hidden).toBe(false);
    expect(
      [...$("local-model-badges").querySelectorAll(".m-badge")].map(
        (el) => el.textContent,
      ),
    ).toEqual([
      "Recommended",
      "High-fidelity compact · GSQ-RCO-IQ3_S",
      "PolyStrata",
    ]);
    expect($("local-model-badges").textContent).not.toContain("Near-lossless");
    expect($("local-model-savings").textContent).toBe(
      "Saves 5.8 GB download · 5.1 GB VRAM vs UD-Q4_K_XL",
    );
    // Specs include Quality, Speed, and Context (128K).
    expect($("local-facts").dataset.cols).toBe("3");
    expect(
      [...document.querySelectorAll("#local-facts > div")].map(
        (cell) => cell.querySelector("span")!.textContent,
      ),
    ).toEqual(["Quality", "Speed · est.", "Context"]);
    expect($("local-model-context").textContent).toBe("128K");
    // Hybrid VRAM + System RAM split bars instead of plotting VRAM against System RAM.
    expect($("local-model-memory").dataset.memoryMode).toBe("hybrid");
    expect($("local-model-mem-label").textContent).toBe("VRAM");
    expect($("local-model-mem").textContent).toBe("8.9 GB of 16 GB");
    expect($("local-model-ram").hidden).toBe(false);
    expect($("local-model-ram-mem").textContent).toBe("1.2 GB of 32 GB");

    // Step 2 Change picker groups siblings by groupId and differentiates ultra_compact from Sonnet 4.6.
    $("model-change").click();
    const groups = document.querySelectorAll("#model-list .mgroup");
    expect(groups).toHaveLength(1);
    expect(groups[0]!.getAttribute("data-group")).toBe("inkling-2-mini");
    expect(groups[0]!.querySelector(".mgroup-title")!.textContent).toBe(
      "Inkling 2 Mini",
    );
    expect(groups[0]!.querySelector(".mgroup-count")!.textContent).toBe(
      "3 builds",
    );
    const polyRow = rowFor("inkling-2-mini-gsq-iq3s-poly:GSQ-RCO-IQ3_S");
    expect(
      [...polyRow.querySelectorAll(".mc")].map((c) => c.textContent),
    ).toEqual(["10.6 GB", "PolyStrata", "Best fit", "High-fidelity compact"]);
    expect(
      [...polyRow.querySelectorAll(".meter em")].map((c) => c.textContent),
    ).toEqual(["≈ Sonnet 4.6", "~96 tok/s"]);
    const q2Row = rowFor("inkling-2-mini-q2-poly:UD-Q2_K_XL");
    expect(q2Row.querySelector(".meter em")!.textContent).toBe("Capable");

    // Step 3 names PolyStrata while downloading the inference engine.
    const installing = state("installing");
    push({
      ...installing,
      localServer: {
        ...installing.localServer,
        localModels: polyModels,
        transfer: {
          label: "Downloading inference engine",
          subject: "engine",
          completed: 50 * 1024 ** 2,
          total: 200 * 1024 ** 2,
        },
      },
    });
    expect($("installing-step").textContent).toBe(
      "Downloading PolyStrata engine",
    );

    // Chinese locale verifies translated badges, savings, hybrid labels, and engine download line.
    const { push: pushZh } = await openPage(
      welcome(polyModels),
      "welcome",
      "zh-CN",
    );
    expect($("source-local-about").textContent).toBe(
      zhCN.setup.sourceLocalAboutModelEngine
        .replace("{model}", "Inkling 2 Mini")
        .replace("{engine}", "PolyStrata"),
    );
    open("local");
    expect($("local-model-badges").textContent).toContain(
      zhCN.setup.quantFidelityHighFidelityCompact,
    );
    expect($("local-model-mem-label").textContent).toBe(zhCN.setup.memoryVram);
    pushZh({
      ...installing,
      localServer: {
        ...installing.localServer,
        localModels: polyModels,
        transfer: {
          label: "Downloading inference engine",
          subject: "engine",
          completed: 50 * 1024 ** 2,
          total: 200 * 1024 ** 2,
        },
      },
    });
    expect($("installing-step").textContent).toBe(
      zhCN.setup.stepEngineNamed.replace("{engine}", "PolyStrata"),
    );
  });

  it("omits download savings when baselineComparison saves VRAM or memory only", async () => {
    const baseOption = option({
      library: "inkling-2-mini-q4-poly:UD-Q4_K_XL",
      name: "Inkling 2 Mini (UD-Q4_K_XL)",
      displayName: "Inkling 2 Mini",
      groupId: "inkling-2-mini",
      quant: "UD-Q4_K_XL",
      engine: "polystrata",
      engineDisplayName: "PolyStrata",
      fit: "gpu",
      offloadMode: "hybrid_gpu_ram",
      baselineComparison: {
        referenceQuant: "UD-Q4_K_XL",
        downloadSavedBytes: 0,
        memorySavedBytes: 4 * GB,
        contextDeltaTokens: 0,
      },
      downloadBytes: 16 * GB,
      memoryBytes: 10 * GB,
      fits: true,
      recommended: true,
    });
    const vramOnlyModels: SetupLocalModelsCheck = {
      ...capable,
      model: {
        name: "Inkling 2 Mini (UD-Q4_K_XL)",
        library: "inkling-2-mini-q4-poly:UD-Q4_K_XL",
        downloadBytes: 16 * GB,
        diskBytes: 18 * GB,
        memoryBytes: 10 * GB,
      },
      models: [baseOption],
    };

    await openPage(welcome(vramOnlyModels), "welcome");
    open("local");
    expect($("local-model-savings").hidden).toBe(false);
    expect($("local-model-savings").textContent).toBe(
      "Saves 4.0 GB VRAM vs UD-Q4_K_XL",
    );

    const unifiedOnlyModels: SetupLocalModelsCheck = {
      ...vramOnlyModels,
      models: [
        {
          ...baseOption,
          fit: "unified",
          offloadMode: "unified",
        },
      ],
    };
    await openPage(welcome(unifiedOnlyModels), "welcome");
    open("local");
    expect($("local-model-savings").textContent).toBe(
      "Saves 4.0 GB memory vs UD-Q4_K_XL",
    );

    await openPage(welcome(vramOnlyModels), "welcome", "zh-CN");
    open("local");
    expect($("local-model-savings").textContent).toBe(
      zhCN.setup.baselineSavingsVramOnly
        .replace("{memory}", "4.0 GB")
        .replace("{reference}", "UD-Q4_K_XL"),
    );

    await openPage(welcome(unifiedOnlyModels), "welcome", "zh-CN");
    open("local");
    expect($("local-model-savings").textContent).toBe(
      zhCN.setup.baselineSavingsMemoryOnly
        .replace("{memory}", "4.0 GB")
        .replace("{reference}", "UD-Q4_K_XL"),
    );
  });
});

describe("setup page local model plan", () => {
  it("names the model on step 2, and no badge or link", async () => {
    await openPage(
      welcome({
        ...capable,
        model: {
          name: "inkling-2-mini:Q4_K_M",
          downloadBytes: 15 * GB,
          diskBytes: 18 * GB,
          memoryBytes: 22 * GB,
        },
      }),
      "welcome",
    );
    expect(card("local").getAttribute("aria-checked")).toBe("true");
    expect($("source-local-about").textContent).toBe(
      "Running AI models on this device",
    );
    $("source-continue").click();
    expect($("local-model-name").textContent).toBe("inkling-2-mini:Q4_K_M");
    expect(
      document.querySelector(".featured-pill, .spotlight-link"),
    ).toBeNull();
  });

  it("does not offer a held Inkling 2 Mini", async () => {
    await openPage(
      welcome({
        ...held,
        model: {
          name: "inkling-2-mini:UD-Q4_K_M",
          downloadBytes: 15 * GB,
          diskBytes: 18 * GB,
          memoryBytes: 22 * GB,
        },
      }),
      "welcome",
    );
    expect(card("local").disabled).toBe(true);
    expect(card("subscription").getAttribute("aria-checked")).toBe("true");
  });

  it("offers one-click driver installation and renders live progress on Windows Setup", async () => {
    const driverBlocked: SetupLocalModelsCheck = {
      state: "checked",
      eligible: false,
      blockedNow: true,
      memoryBytes: 32 * GB,
      diskFreeBytes: 200 * GB,
      gpu: "NVIDIA GeForce RTX 5060",
      recommendation: "codex",
      reasons: [
        {
          code: "cuda-driver-update-required",
          detectedCudaVersion: "12.8",
          requiredCudaVersion: "13.0",
          driverVersion: "572.83",
        },
      ],
    };
    const base = {
      ...welcome(driverBlocked),
      platform: "win32" as const,
      driverUpdate: {
        nvidiaApp: "nvidia_app" as const,
        directInstallSupported: true,
        installState: { phase: "idle" as const },
      },
    };
    const { run, push } = await openPage(base, "welcome");

    expect($("local-driver-install").hidden).toBe(false);
    expect($("local-driver-install").textContent).toBe("Install driver update");
    $("local-driver-install").click();
    await vi.waitFor(() =>
      expect(run).toHaveBeenCalledWith({
        op: "driver.start-install",
        requiredCuda: "13.0",
      }),
    );

    push({
      ...base,
      driverUpdate: {
        ...base.driverUpdate,
        installState: {
          phase: "downloading",
          version: "621.24",
          completedBytes: 512 * 1024 ** 2,
          totalBytes: 1024 * 1024 ** 2,
        },
      },
    });
    expect($("local-driver-status").hidden).toBe(false);
    expect($("local-driver-status").textContent).toContain(
      "Downloading NVIDIA driver 621.24",
    );
    expect(($("local-driver-install") as HTMLButtonElement).disabled).toBe(
      true,
    );

    push({
      ...base,
      driverUpdate: {
        ...base.driverUpdate,
        installState: {
          phase: "reboot_required",
          version: "621.24",
        },
      },
    });
    expect($("local-driver-status").textContent).toContain(
      "NVIDIA driver 621.24 installed. Restart Windows to finish",
    );
  });

  it("marks detected runtimes on the runtime sign-in switcher", async () => {
    const detectedCheck: SetupLocalModelsCheck = {
      ...small,
      recommendation: "claude",
      runtimes: [
        {
          runtime: "claude",
          installed: true,
          authenticated: true,
          ready: true,
        },
        {
          runtime: "codex",
          installed: false,
          authenticated: false,
          ready: false,
        },
        { runtime: "pi", installed: true, authenticated: true, ready: true },
      ],
    };
    const base = state("installing");
    await openPage({
      ...base,
      localServer: {
        ...base.localServer,
        localModels: detectedCheck,
        steps: ["prepare", "services", "signin", "connect", "agents"],
        step: "signin",
        signIn: { runtime: "claude", state: "required" },
      },
    });
    const switcher = (value: string) =>
      document.querySelector<HTMLButtonElement>(`[data-switch="${value}"]`);
    expect(switcher("claude")?.dataset.detected).toBe("true");
    expect(switcher("codex")?.dataset.detected).toBe("false");
    expect(switcher("pi")).toBeNull();
  });
});

describe("setup page install location and free space", () => {
  const fill = (text: string, values: Record<string, string>) =>
    text.replace(/\{(\w+)\}/gu, (_, name: string) => values[name]!);
  const withLocation = (
    localModels: SetupLocalModelsCheck,
    location: SetupState["localServer"]["location"],
  ): SetupState => welcome(localModels, { location });
  const type = (id: string, value: string) => {
    const input = $(id) as HTMLInputElement;
    input.value = value;
    input.dispatchEvent(new Event("input"));
  };
  const roomy = {
    path: "~/.linger",
    custom: false,
    freeBytes: 80 * GB,
    minFreeBytes: 6 * GB,
  };

  const calm = () => {
    expect($("location-row").hidden).toBe(false);
    expect($("location-row").dataset.warn).toBe("false");
    expect($("location-sub").hidden).toBe(true);
    expect($("location-change").hidden).toBe(false);
  };

  it("shows where Linger installs for every source, quietly while the disk has room", async () => {
    for (const value of ["local", "byok", "subscription"]) {
      await openPage(withLocation(capable, roomy), "welcome");
      open(value);
      calm();
      expect($("location-path").textContent).toBe("~/.linger");
      expect($("location-path").title).toBe("~/.linger");
      // The default needs no Reset.
      expect($("location-reset").hidden).toBe(true);
    }

    const { run, push } = await openPage(
      withLocation(capable, roomy),
      "welcome",
    );
    open("local");
    expect(button("local-install").disabled).toBe(false);
    push(
      withLocation(capable, {
        path: "/Volumes/Data/Linger",
        custom: true,
        freeBytes: 120 * GB,
        minFreeBytes: 6 * GB,
      }),
    );
    calm();
    expect($("location-path").textContent).toBe("/Volumes/Data/Linger");
    expect($("location-reset").hidden).toBe(false);
    expect(button("local-install").disabled).toBe(false);
    expect(run).not.toHaveBeenCalledWith({ op: "local.location.pick" });
    $("location-change").click();
    await vi.waitFor(() =>
      expect(run).toHaveBeenCalledWith({ op: "local.location.pick" }),
    );
  });

  it("shortens a long Windows path in the middle and keeps all of it in the tooltip", async () => {
    const long =
      "D:\\Users\\someone.with.a.long.name\\AppData\\Local\\Programs\\Linger Workspace\\data";
    await openPage(
      {
        ...withLocation(small, {
          path: long,
          custom: true,
          freeBytes: 200 * GB,
          minFreeBytes: 6 * GB,
        }),
        platform: "win32",
      },
      "welcome",
    );
    open("byok");
    calm();
    const shown = $("location-path").textContent!;
    expect(shown.length).toBeLessThan(long.length);
    expect(shown).toContain("…");
    expect(shown.startsWith("D:\\Users\\")).toBe(true);
    expect(shown.endsWith("\\data")).toBe(true);
    expect($("location-path").title).toBe(long);
    expect($("location-reset").hidden).toBe(false);
  });

  it("warns and holds Install when the disk is below what the services need, in EN and zh-CN", async () => {
    const low = {
      path: "C:\\Users\\demo\\.linger",
      custom: false,
      freeBytes: 3 * GB,
      minFreeBytes: 6 * GB,
    };
    const { run } = await openPage(withLocation(small, low), "welcome");
    open("byok");
    expect($("location-row").hidden).toBe(false);
    expect($("location-row").dataset.warn).toBe("true");
    expect($("location-path").textContent).toBe("C:\\Users\\demo\\.linger");
    expect($("location-sub").textContent).toBe(
      "Needs 6 GB free; this disk has 3 GB.",
    );
    type("byok-url", "https://api.example.com");
    type("byok-key", "sk-test");
    type("byok-model", "claude-sonnet-4-6");
    expect(button("local-install").disabled).toBe(true);
    expect($("location-reset").hidden).toBe(true);
    $("location-change").click();
    await vi.waitFor(() =>
      expect(run).toHaveBeenCalledWith({ op: "local.location.pick" }),
    );

    await openPage(withLocation(small, low), "welcome", "zh-CN");
    open("byok");
    expect($("location-sub").textContent).toBe(
      fill(zhCN.setup.locationSpaceLow, { needed: "6", free: "3" }),
    );
  });

  it("counts the picked local model's disk only while the local model is the source", async () => {
    const roomForServices = {
      path: "~/.linger",
      custom: false,
      freeBytes: 10 * GB,
      minFreeBytes: 6 * GB,
    };
    await openPage(withLocation(capable, roomForServices), "welcome");
    open("local");
    // 10 GB covers the 6 GB the services need, not 6 + 8 for the model.
    expect($("location-row").hidden).toBe(false);
    expect($("location-sub").textContent).toBe(
      "Needs 14 GB free; this disk has 10 GB.",
    );
    expect(button("local-install").disabled).toBe(true);

    await openPage(withLocation(capable, roomForServices), "welcome");
    open("byok");
    calm();
    type("byok-url", "https://api.example.com");
    type("byok-key", "sk-test");
    type("byok-model", "claude-sonnet-4-6");
    expect(button("local-install").disabled).toBe(false);
  });

  it("puts the folder's error first and shows the folder it refused, with Reset", async () => {
    const errorMessage =
      "Linger can't write to this folder. Choose another one.";
    const { run, push } = await openPage(
      withLocation(capable, {
        ...roomy,
        freeBytes: 2 * GB,
        error: errorMessage,
        rejectedPath: "/Volumes/ReadOnly/Linger",
      }),
      "welcome",
    );
    open("local");
    expect($("location-row").hidden).toBe(false);
    // Beside Reset the path is shortened in the middle; the tooltip has it all.
    expect($("location-path").textContent).toBe("/Volumes/…dOnly/Linger");
    expect($("location-path").title).toBe("/Volumes/ReadOnly/Linger");
    expect($("location-sub").textContent).toBe(errorMessage);
    expect($("location-reset").hidden).toBe(false);
    expect($("location-reset").textContent).toBe("Reset");
    expect(button("local-install").disabled).toBe(true);
    $("location-reset").click();
    await vi.waitFor(() =>
      expect(run).toHaveBeenCalledWith({ op: "local.location.reset" }),
    );

    push(withLocation(capable, roomy));
    calm();
    expect($("location-path").textContent).toBe("~/.linger");
    expect($("location-reset").hidden).toBe(true);
    expect(button("local-install").disabled).toBe(false);
  });

  it("names Reset in Chinese for a custom folder without room", async () => {
    await openPage(
      withLocation(small, {
        path: "/Volumes/Data/Linger",
        custom: true,
        freeBytes: 0,
        minFreeBytes: 6 * GB,
      }),
      "welcome",
      "zh-CN",
    );
    open("byok");
    expect($("location-row").hidden).toBe(false);
    expect($("location-reset").hidden).toBe(false);
    expect($("location-reset").textContent).toBe(zhCN.setup.resetLocation);
    expect($("location-sub").textContent).toBe(
      fill(zhCN.setup.locationSpaceLow, { needed: "6", free: "0" }),
    );
  });

  it("handles snapshots without freeBytes or minFreeBytes", async () => {
    await openPage(
      withLocation(capable, { path: "~/.linger", custom: false }),
      "welcome",
    );
    open("local");
    calm();
    expect(button("local-install").disabled).toBe(false);
  });
});

describe("setup page layout guards", () => {
  const styleBlock = /<style>([\s\S]*?)<\/style>/u.exec(rawPage)?.[1] ?? "";

  it("exposes full model name, publisher, and legend text via title tooltips when truncated", async () => {
    const longName = "DeepSeek-R1-Distill-Qwen-32B-Instruct-Q4_K_M";
    const longPublisher = "DeepSeek AI / Hugging Face Community";
    const option: SetupModelOption = {
      library: "deepseek-r1-distill-qwen-32b-instruct:q4_k_m",
      name: longName,
      publisher: longPublisher,
      quant: "Q4_K_M",
      family: "deepseek",
      quality: 64,
      decodeTokS: 38.4,
      downloadBytes: 20 * GB,
      memoryBytes: 22 * GB,
      fits: true,
      recommended: true,
    };
    const { push } = await openPage(welcome({ state: "checking" }), "welcome");
    open("local");
    expect($("local-model-name").title).toBe("");
    expect($("local-model-sub").title).toBe("");

    push(
      welcome({
        state: "checked",
        eligible: true,
        memoryBytes: 24 * GB,
        totalMemoryBytes: 24 * GB,
        availableMemoryBytes: 18 * GB,
        diskFreeBytes: 100 * GB,
        recommendation: "local-models",
        model: {
          name: longName,
          library: option.library,
          downloadBytes: option.downloadBytes,
          diskBytes: 22 * GB,
          memoryBytes: option.memoryBytes,
        },
        models: [option],
      }),
    );

    expect($("local-model-name").textContent).toBe(longName);
    expect($("local-model-name").title).toBe(longName);
    expect($("local-model-sub").textContent).toBe(longPublisher);
    expect($("local-model-sub").title).toBe(longPublisher);
    expect($("local-model-key").textContent).toBe(longName);
    expect($("local-model-key").title).toBe(longName);
  });

  it("positions the source-card glider after driver actions update card heights", async () => {
    const driverHeld = welcome({
      state: "checked",
      eligible: false,
      blockedNow: true,
      memoryBytes: 24 * GB,
      diskFreeBytes: 100 * GB,
      gpu: "NVIDIA GeForce RTX 5090 Laptop GPU (24 GB VRAM)",
      reasons: [
        reason({
          code: "cuda-driver-update-required",
          detectedCudaVersion: "11.8",
          requiredCudaVersion: "12.8",
        }),
      ],
      recommendation: "codex",
    });
    const { push } = await openPage(
      { ...driverHeld, platform: "win32" },
      "welcome",
    );
    const subCard = card("subscription");
    Object.defineProperty(subCard, "offsetTop", {
      configurable: true,
      get: () => ($("local-plan-actions").hidden ? 228 : 188),
    });

    // Simulate transitioning from a clean check (actions hidden) to a driver-held
    // check (actions revealed in the same render pass).
    push(welcome(capable));
    expect($("local-plan-actions").hidden).toBe(true);
    push({
      ...driverHeld,
      platform: "win32",
      driverUpdate: {
        nvidiaApp: "none",
        directInstallSupported: true,
        installState: { phase: "idle" },
      },
    });

    expect($("local-plan-actions").hidden).toBe(false);
    expect($("glider").style.transform).toBe("translateY(188px)");
  });

  it("uses flow layout and responsive centering across wizard stages and modals", () => {
    stopPage();
    // Stage uses centered flex flow rather than hardcoded 760px pixel offsets.
    expect(styleBlock).toMatch(
      /\.wz-stage\s*\{[^}]*display:\s*flex;[^}]*flex-direction:\s*column;[^}]*margin:\s*0 auto;/s,
    );
    expect(styleBlock).not.toMatch(/\.wz-stage\s*\{[^}]*left:\s*160px;/s);
    expect(styleBlock).not.toMatch(/\.sc-mark\s*\{[^}]*left:\s*320px;/s);
    expect(styleBlock).not.toMatch(/\.intro-mark\s*\{[^}]*left:\s*324px;/s);
    expect(styleBlock).not.toMatch(/\.agent\.a2\s*\{[^}]*left:\s*560px;/s);

    // Step 2 collapses the header mark and stretches .source-panel inside the
    // flex column .wz-body without duplicating the 3-branch :has() height rule.
    expect(styleBlock).toMatch(
      /\.wz-body\s*\{[^}]*display:\s*flex;[^}]*flex-direction:\s*column;/s,
    );
    expect(styleBlock).toMatch(
      /section\[data-stage="settings"\]:has\(\s*#location-row\[data-warn="true"\],\s*#subscription-row:not\(\[hidden\]\)\s+\.runtime-extra:not\(\[hidden\]\),\s*#local-row:not\(\[hidden\]\)\s+#local-model-why-row:not\(\[hidden\]\)\s*\)\s*\.wz-hd\s*\.slot\s*\{\s*display:\s*none;/s,
    );
    expect(styleBlock).toMatch(
      /\.source-panel:not\(\[hidden\]\)\s*\{[^}]*flex:\s*1;/s,
    );
    expect(styleBlock).not.toMatch(
      /\.source-panel:not\(\[hidden\]\)\s*\{[^}]*min-height:\s*(?:272|330)px;/s,
    );
    expect(styleBlock).toMatch(
      /\.source-panel\s*>\s*\.mcard\s*\{[^}]*flex:\s*1 0 auto;/s,
    );
    expect(styleBlock).toMatch(
      /#local-model-key\s*\{[^}]*overflow:\s*hidden;[^}]*text-overflow:\s*ellipsis;[^}]*white-space:\s*nowrap;/s,
    );

    // Model picker sheet stays anchored to the viewport even if Step 2 scrolls.
    expect(styleBlock).toMatch(/\.msheet\s*\{[^}]*position:\s*fixed;/s);

    // Driver actions wrap inside the Local model card without shrinking Step 1
    // card heights to 84px or shifting .wz-stage on ordinary recheck states;
    // the sign-in modal scrolls on the overlay rather than clipping BYOK
    // combobox menus or Test toasts inside .sheet.
    expect(styleBlock).toMatch(
      /\.src-local-item\s+\.plan-actions\s*\{[^}]*flex-wrap:\s*wrap;/s,
    );
    expect(styleBlock).not.toMatch(/#local-plan-actions:not\(\[hidden\]\)/s);
    expect(styleBlock).not.toMatch(/height:\s*84px;/s);
    expect(styleBlock).toMatch(
      /section\[data-stage="choose"\]:has\(#local-driver-action:not\(\[hidden\]\)\)\s*\.wz-stage/s,
    );
    expect(styleBlock).toMatch(
      /\.signin-modal\s*\{[^}]*display:\s*flex;[^}]*padding:\s*16px;[^}]*overflow-x:\s*hidden;[^}]*overflow-y:\s*auto;/s,
    );
    expect(styleBlock).toMatch(
      /\.signin-modal\s+\.sheet\s*\{[^}]*width:\s*min\(340px,\s*100%\);[^}]*margin:\s*auto;/s,
    );
    expect(styleBlock).toMatch(
      /\.signin-modal\s+\.sheet:has\(\.signin-byok:not\(\[hidden\]\)\)\s*\{[^}]*width:\s*min\(448px,\s*100%\);/s,
    );
    expect(styleBlock).not.toMatch(
      /\.signin-modal\s+\.sheet\s*\{[^}]*(?:max-height:|overflow-x:|overflow-y:)/s,
    );
  });
});

describe("setup page intent-triggered Pi prewarm", () => {
  const prewarmCalls = (run: ReturnType<typeof vi.fn>) =>
    run.mock.calls
      .map(([command]) => command as SetupCommand)
      .filter((command) => command.op === "local.pi.prewarm");

  it("never prewarms Pi on initial load, auto-advice, subscription selection, or Codex/Claude actions", async () => {
    const base = welcome(capable);
    const { run } = await openPage(
      {
        ...base,
        localServer: {
          ...base.localServer,
          runtimes: rows(
            { installed: false, signedIn: false, state: "idle" },
            { installed: true, signedIn: false, state: "idle" },
          ),
        },
      },
      "welcome",
    );

    // Auto-advice selected Local model on load, but user has not acted yet.
    expect(prewarmCalls(run)).toEqual([]);

    // Explicit Subscription flow + Codex/Claude install & sign-in must stay untouched.
    card("subscription").click();
    $("source-continue").click();
    expect(stage()).toBe("settings");
    inRow("claude", "[data-runtime-install]").click();
    inRow("codex", "[data-runtime-signin]").click();
    expect(prewarmCalls(run)).toEqual([]);
  });

  it("prewarms Pi once when clicking the BYOK card and deduplicates repeated clicks and Continue", async () => {
    const { run } = await openPage(welcome(capable), "welcome");
    expect(prewarmCalls(run)).toEqual([]);

    card("byok").click();
    expect(prewarmCalls(run)).toEqual([
      { op: "local.pi.prewarm", source: "byok" },
    ]);

    card("local").click();
    card("byok").click();
    $("source-continue").click();
    expect(prewarmCalls(run)).toEqual([
      { op: "local.pi.prewarm", source: "byok" },
    ]);
  });

  it("prewarms Pi when explicitly continuing into auto-advised Local model settings", async () => {
    const { run } = await openPage(welcome(capable), "welcome");
    expect(prewarmCalls(run)).toEqual([]);

    $("source-continue").click();
    expect(stage()).toBe("settings");
    expect(prewarmCalls(run)).toEqual([
      { op: "local.pi.prewarm", source: "local" },
    ]);

    $("source-back").click();
    $("source-continue").click();
    expect(prewarmCalls(run)).toEqual([
      { op: "local.pi.prewarm", source: "local" },
    ]);
  });

  it("prewarms Pi once when opening BYOK inside the runtime sign-in dialog", async () => {
    const base = state("installing");
    const { run } = await openPage({
      ...base,
      localServer: {
        ...base.localServer,
        steps: ["prepare", "services", "signin", "connect", "agents"],
        step: "signin",
        signIn: { runtime: "claude", state: "required" },
      },
    });
    expect(prewarmCalls(run)).toEqual([]);

    $("runtime-signin-byok-toggle").click();
    expect(prewarmCalls(run)).toEqual([
      { op: "local.pi.prewarm", source: "byok" },
    ]);

    // Closing and reopening does not emit another prewarm command.
    $("runtime-signin-byok-toggle").click();
    $("runtime-signin-byok-toggle").click();
    expect(prewarmCalls(run)).toEqual([
      { op: "local.pi.prewarm", source: "byok" },
    ]);
  });

  it("never prewarms Pi when traversing past BYOK with arrow keys to Subscription", async () => {
    const { run } = await openPage(welcome(capable), "welcome");
    expect(prewarmCalls(run)).toEqual([]);

    const keyDown = (element: HTMLElement, key: string) =>
      element.dispatchEvent(
        new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }),
      );

    // Start on auto-advised Local model and press ArrowDown twice: local -> byok -> subscription.
    keyDown(card("local"), "ArrowDown");
    expect(prewarmCalls(run)).toEqual([]);
    keyDown(card("byok"), "ArrowDown");
    expect(prewarmCalls(run)).toEqual([]);

    // Continuing into Subscription still never prewarms Pi.
    $("source-continue").click();
    expect(stage()).toBe("settings");
    expect(prewarmCalls(run)).toEqual([]);
  });

  it("prewarms Pi once when arrow-keying to BYOK and committing with Enter or Continue", async () => {
    const keyDown = (element: HTMLElement, key: string) =>
      element.dispatchEvent(
        new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }),
      );

    // Commit with Enter on BYOK.
    const enterFlow = await openPage(welcome(capable), "welcome");
    keyDown(card("local"), "ArrowDown");
    expect(prewarmCalls(enterFlow.run)).toEqual([]);
    keyDown(card("byok"), "Enter");
    expect(stage()).toBe("settings");
    expect(prewarmCalls(enterFlow.run)).toEqual([
      { op: "local.pi.prewarm", source: "byok" },
    ]);

    // Commit with Continue button after arrow-keying to BYOK.
    const continueFlow = await openPage(welcome(capable), "welcome");
    keyDown(card("local"), "ArrowDown");
    expect(prewarmCalls(continueFlow.run)).toEqual([]);
    $("source-continue").click();
    expect(stage()).toBe("settings");
    expect(prewarmCalls(continueFlow.run)).toEqual([
      { op: "local.pi.prewarm", source: "byok" },
    ]);
  });

  it("localizes rejected install folder errors under zh-CN and wraps wizard BYOK error text", async () => {
    const base = welcome(capable, {
      location: {
        path: "~/.simplexai",
        custom: false,
        error: "Linger can't write to this folder. Choose another one.",
        errorDetail: { code: "not_writable" },
        rejectedPath: "/readonly/linger",
      },
    });
    const page = await openPage(base, "welcome", "zh-CN");
    expect($("location-sub").textContent).toBe(zhCN.setup.locationNotWritable);

    page.push(
      welcome(capable, {
        location: {
          path: "~/.simplexai",
          custom: false,
          error: "Needs 15 GB free; this disk has 4 GB.",
          errorDetail: { code: "space_low", neededGb: 15, freeGb: 4 },
          rejectedPath: "/small/linger",
        },
      }),
    );
    expect($("location-sub").textContent).toBe(
      zhCN.setup.locationSpaceLow
        .replace("{needed}", "15")
        .replace("{free}", "4"),
    );

    const byokRule =
      /body\[data-look="wizard"\]\s+\.fld\s+\.byok-status\s*\{([^}]*)\}/.exec(
        rawPage,
      )?.[1];
    expect(byokRule).toBeDefined();
    expect(byokRule).toContain("white-space: normal");
    expect(byokRule).toContain("overflow-wrap: anywhere");
    expect(byokRule).not.toContain("white-space: nowrap");
    const badFieldRule = /\.fld\[data-bad="true"\]\s*\{([^}]*)\}/.exec(
      rawPage,
    )?.[1];
    expect(badFieldRule).toBeDefined();
    expect(badFieldRule).toContain("height: auto");
    expect(badFieldRule).toContain("min-height: 64px");
  });

  it("hides the API key visibility toggle when the key input is empty and resets visibility when cleared", async () => {
    await openPage(welcome(capable), "welcome");
    open("byok");
    const keyInput = $("byok-key") as HTMLInputElement;
    const eyeBtn = $("byok-fields").querySelector(
      'button[aria-label="Show key"]',
    ) as HTMLButtonElement;
    expect(eyeBtn).not.toBeNull();
    expect(eyeBtn.hidden).toBe(true);
    expect(eyeBtn.disabled).toBe(true);
    expect(keyInput.type).toBe("password");

    const setKey = (value: string) => {
      keyInput.value = value;
      keyInput.dispatchEvent(new Event("input", { bubbles: true }));
    };

    setKey("sk-demo-key");
    expect(eyeBtn.hidden).toBe(false);
    expect(eyeBtn.disabled).toBe(false);
    expect(eyeBtn.dataset.icon).toBe("off");

    eyeBtn.click();
    expect(keyInput.type).toBe("text");
    expect(eyeBtn.getAttribute("aria-pressed")).toBe("true");
    expect(eyeBtn.getAttribute("aria-label")).toBe("Hide key");
    expect(eyeBtn.dataset.icon).toBe("open");

    setKey("");
    expect(eyeBtn.hidden).toBe(true);
    expect(eyeBtn.disabled).toBe(true);
    expect(keyInput.type).toBe("password");
    expect(eyeBtn.getAttribute("aria-pressed")).toBe("false");
    expect(eyeBtn.getAttribute("aria-label")).toBe("Show key");
    expect(eyeBtn.dataset.icon).toBe("off");
  });

  it("discovers models manually and automatically, filters and picks via keyboard/mouse, and handles listing errors", async () => {
    const base = welcome(capable);
    const patchLocal = (
      patch: Partial<SetupState["localServer"]>,
    ): SetupState => ({
      ...base,
      localServer: { ...base.localServer, ...patch },
    });
    const { run } = await openPage(base, "welcome");
    open("byok");
    const fill = (id: string, value: string) => {
      const input = $(id) as HTMLInputElement;
      input.value = value;
      input.dispatchEvent(new Event("input", { bubbles: true }));
    };

    run.mockImplementation(async (command: SetupCommand) => {
      if (command.op === "local.byok.models") {
        return patchLocal({
          byokModels: {
            state: "ready",
            url: "https://api.openai.com/v1/models",
            models: [
              { id: "gpt-5.4", name: "GPT-5.4", contextWindow: 128_000 },
              {
                id: "gpt-5-mini",
                name: "GPT-5 Mini",
                contextWindow: 128_000,
              },
              {
                id: "claude-sonnet-4-6",
                name: "Claude Sonnet 4.6",
                contextWindow: 200_000,
              },
            ],
          },
        });
      }
      return base;
    });

    fill("byok-url", "https://api.openai.com");
    fill("byok-key", "sk-list-test");
    // Blurring the API key field triggers automatic model discovery once.
    $("byok-key").dispatchEvent(new FocusEvent("blur"));
    await vi.waitFor(() =>
      expect(run).toHaveBeenCalledWith({
        op: "local.byok.models",
        byok: {
          baseUrl: "https://api.openai.com",
          path: "/v1",
          endpoint: "/chat/completions",
          protocol: "openai-chat",
          apiKey: "sk-list-test",
        },
      }),
    );
    await vi.waitFor(() => expect($("byok-model-toggle").hidden).toBe(false));

    // Clicking refresh opens the portaled listbox with all models.
    button("byok-list").click();
    const menu = $("byok-model-menu");
    await vi.waitFor(() => expect(menu.hidden).toBe(false));
    expect(menu.parentElement).toBe(document.body);
    expect(menu.children).toHaveLength(3);
    expect(
      [...menu.querySelectorAll('[role="option"]')].map((el) =>
        el.textContent?.trim(),
      ),
    ).toEqual(["gpt-5.4", "gpt-5-mini", "claude-sonnet-4-6"]);

    // Filtering narrows the options live.
    fill("byok-model", "mini");
    expect(menu.hidden).toBe(false);
    expect(
      [...menu.querySelectorAll('[role="option"]')].map(
        (el) => (el as HTMLElement).dataset.value,
      ),
    ).toEqual(["gpt-5-mini"]);

    // Escape closes the combobox without navigating back to step 1.
    const modelInput = $("byok-model") as HTMLInputElement;
    modelInput.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Escape", bubbles: true }),
    );
    expect(menu.hidden).toBe(true);
    expect(
      document.querySelector<HTMLElement>('[data-step="welcome"]')?.dataset
        .stage,
    ).toBe("settings");
    expect($("byok-row").hidden).toBe(false);

    // ArrowDown reopens and highlights the first option; IME Enter is ignored, real Enter selects.
    modelInput.dispatchEvent(
      new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }),
    );
    expect(menu.hidden).toBe(false);
    modelInput.dispatchEvent(
      new KeyboardEvent("keydown", {
        key: "Enter",
        isComposing: true,
        bubbles: true,
      }),
    );
    expect(menu.hidden).toBe(false);
    modelInput.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Enter", bubbles: true }),
    );
    expect(menu.hidden).toBe(true);
    expect(modelInput.value).toBe("gpt-5.4");

    // A listing failure shows a quiet note under the model row without blocking manual input.
    run.mockImplementation(async (command: SetupCommand) =>
      command.op === "local.byok.models"
        ? patchLocal({
            byokModels: {
              state: "failed",
              message: "Endpoint does not expose /models.",
            },
          })
        : base,
    );
    button("byok-list").click();
    await vi.waitFor(() => expect($("byok-model-note").hidden).toBe(false));
    expect($("byok-model-note").textContent).toBe(
      "Endpoint does not expose /models.",
    );
    fill("byok-model", "custom-model-id");
    expect(button("byok-test").disabled).toBe(false);
    expect(button("local-install").disabled).toBe(false);
  });

  it("tests BYOK connection inline with success/failure states and clears stale status on edit", async () => {
    const base = welcome(capable);
    const patchLocal = (
      patch: Partial<SetupState["localServer"]>,
    ): SetupState => ({
      ...base,
      localServer: { ...base.localServer, ...patch },
    });
    const { run } = await openPage(base, "welcome");
    open("byok");
    const fill = (id: string, value: string) => {
      const input = $(id) as HTMLInputElement;
      input.value = value;
      input.dispatchEvent(new Event("input", { bubbles: true }));
    };
    const mockCheck = (
      fn: () => Promise<SetupState["localServer"]["byokCheck"]>,
    ) =>
      run.mockImplementation(async (command: SetupCommand) =>
        command.op === "local.byok.check"
          ? patchLocal({ byokCheck: await fn() })
          : base,
      );

    fill("byok-url", "https://api.openai.com/v1");
    fill("byok-key", "sk-good-key");
    fill("byok-model", "gpt-5.4");

    let resolveCheck!: (check: SetupState["localServer"]["byokCheck"]) => void;
    mockCheck(() => new Promise((resolve) => (resolveCheck = resolve)));

    button("byok-test").click();
    expect(button("byok-test").disabled).toBe(true);
    expect(button("byok-test").textContent).toBe("Testing…");
    expect(button("local-install").disabled).toBe(true);

    resolveCheck({
      state: "ready",
      protocol: "openai-chat",
      url: "https://api.openai.com/v1/chat/completions",
      modelId: "gpt-5.4",
      contextWindow: 131_072,
    });

    await vi.waitFor(() => expect($("byok-check-ok").hidden).toBe(false));
    expect($("byok-check-ok").textContent?.trim()).toBe("Connected");
    expect($("byok-status").hidden).toBe(true);
    expect(button("byok-test").disabled).toBe(false);
    expect(button("byok-test").textContent).toBe("Test");

    // Editing any field clears the previous Connected status.
    fill("byok-model", "gpt-5-mini");
    expect($("byok-check-ok").hidden).toBe(true);

    // Failed test highlights the matching field (key for BYOK_AUTH_FAILED).
    mockCheck(async () => ({
      state: "failed",
      code: "BYOK_AUTH_FAILED",
      message: "HTTP 401 Unauthorized",
    }));
    button("byok-test").click();
    await vi.waitFor(() => expect($("byok-status").hidden).toBe(false));
    expect($("byok-status").textContent).toBe("This API key was refused.");
    expect($("byok-key").closest(".fld")?.getAttribute("data-bad")).toBe(
      "true",
    );
    expect($("byok-check-ok").hidden).toBe(true);

    // Updating the key clears the error.
    fill("byok-key", "sk-new-key");
    expect($("byok-status").hidden).toBe(true);
    expect($("byok-key").closest(".fld")?.getAttribute("data-bad")).toBe(
      "false",
    );
  });

  it("ignores auto model-list failures when only base URL is entered, and shows errors on manual refresh or with API key", async () => {
    const base = welcome(capable);
    const { run } = await openPage(base, "welcome");
    const open = (which: string) => {
      card(which).click();
      $("source-continue").click();
    };
    const fill = (id: string, value: string) => {
      const input = $(id) as HTMLInputElement;
      input.value = value;
      input.dispatchEvent(new Event("input", { bubbles: true }));
    };
    open("byok");

    let nextModels: SetupState["localServer"]["byokModels"] = {
      state: "failed",
      message:
        "rejected the API key (HTTP 401): no API key was sent in Authorization header",
    };
    run.mockImplementation(async (command) => {
      if (command.op === "local.byok.models") {
        return {
          ...base,
          localServer: { ...base.localServer, byokModels: nextModels },
        };
      }
      return base;
    });

    // Only base URL entered (empty API key) -> auto fetch fails with 401 -> silent!
    fill("byok-url", "http://192.168.10.118:3425");
    $("byok-url").dispatchEvent(new FocusEvent("blur"));
    await vi.waitFor(() =>
      expect(run).toHaveBeenCalledWith(
        expect.objectContaining({ op: "local.byok.models" }),
      ),
    );
    await vi.waitFor(() => expect(button("byok-list").disabled).toBe(false));
    expect($("byok-model-note").hidden).toBe(true);
    expect($("byok-model-note").textContent).toBe("");

    // Manual refresh click without key -> error IS shown.
    button("byok-list").click();
    await vi.waitFor(() => expect($("byok-model-note").hidden).toBe(false));
    expect($("byok-model-note").textContent).toContain("HTTP 401");

    // Typing into API key immediately clears the previous model list error.
    fill("byok-key", "sk-partial");
    expect($("byok-model-note").hidden).toBe(true);
    expect($("byok-model-note").textContent).toBe("");

    // Auto fetch with a key that still fails -> error IS shown.
    $("byok-key").dispatchEvent(new FocusEvent("blur"));
    await vi.waitFor(() => expect($("byok-model-note").hidden).toBe(false));
    expect($("byok-model-note").textContent).toContain("HTTP 401");

    // Local endpoint with empty key that succeeds -> models populate normally.
    nextModels = {
      state: "ready",
      url: "http://127.0.0.1:11434/v1/models",
      models: [{ id: "qwen3:8b" }],
    };
    fill("byok-key", "");
    fill("byok-url", "http://127.0.0.1:11434");
    $("byok-url").dispatchEvent(new FocusEvent("blur"));
    await vi.waitFor(() => expect($("byok-model-toggle").hidden).toBe(false));
    expect($("byok-model-note").hidden).toBe(true);
  });

  it("walks through the profile step with letter avatar preview, preserves state, and submits profile on install", async () => {
    const base = welcome(capable);
    const { run } = await openPage(base, "welcome");

    // Step 1 -> Step 2 (Local model)
    $("source-continue").click();
    expect(stage()).toBe("settings");
    expect($("settings-continue").hidden).toBe(false);
    expect($("local-install").hidden).toBe(true);
    expect($("profile-panel").hidden).toBe(true);

    // Step 2 -> Step 3 (Profile)
    $("settings-continue").click();
    expect(stage()).toBe("profile");
    expect($("step-label").textContent).toBe("Step 3 of 3");
    expect($("profile-panel").hidden).toBe(false);
    expect($("source-panel").hidden).toBe(true);
    expect($("source-back").hidden).toBe(false);
    expect($("settings-continue").hidden).toBe(true);
    expect($("local-install").hidden).toBe(false);

    // Custom avatar picker/upload are removed; letter-avatar preview follows the product's initials logic.
    expect($("profile-avatars")).toBeNull();
    expect($("profile-upload")).toBeNull();
    const preview = $("profile-avatar-preview");
    expect(preview.textContent).toBe("?");

    // Auto-focuses name input on entering profile and keeps Install disabled until non-empty.
    const nameInput = $("profile-name") as HTMLInputElement;
    expect(document.activeElement).toBe(nameInput);
    expect(nameInput.placeholder).toBe("Enter your name");
    expect(button("local-install").disabled).toBe(true);

    // Whitespace-only name still keeps Install disabled and blocks Enter submit.
    nameInput.value = "   ";
    nameInput.dispatchEvent(new Event("input", { bubbles: true }));
    expect(button("local-install").disabled).toBe(true);
    expect(preview.textContent).toBe("?");
    nameInput.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Enter", bubbles: true }),
    );
    expect(installed(run)).toHaveLength(0);

    // Enter a display name enables Install and updates the letter-avatar initials.
    nameInput.value = "Alex Rivera";
    nameInput.dispatchEvent(new Event("input", { bubbles: true }));
    expect(button("local-install").disabled).toBe(false);
    expect(preview.textContent).toBe("AR");

    // Going back to settings and returning to profile preserves name & letter preview.
    $("source-back").click();
    expect(stage()).toBe("settings");
    $("settings-continue").click();
    expect(stage()).toBe("profile");
    expect(($("profile-name") as HTMLInputElement).value).toBe("Alex Rivera");
    expect(preview.textContent).toBe("AR");

    // IME composition Enter does not submit.
    nameInput.dispatchEvent(
      new KeyboardEvent("keydown", {
        key: "Enter",
        isComposing: true,
        bubbles: true,
      }),
    );
    expect(installed(run)).toHaveLength(0);

    // Plain Enter in name input submits local.start with only { name }.
    nameInput.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Enter", bubbles: true }),
    );
    await vi.waitFor(() => expect(installed(run)).toHaveLength(1));
    expect(installed(run)[0]).toMatchObject({
      op: "local.start",
      runtime: "local",
      profile: { name: "Alex Rivera" },
    });
    expect(
      (installed(run)[0] as { profile?: Record<string, unknown> }).profile,
    ).toEqual({ name: "Alex Rivera" });
  });

  it("enforces the 120-byte UTF-8 profile name limit on step 3", async () => {
    const base = welcome(capable);
    await openPage(base, "welcome");
    $("source-continue").click();
    $("settings-continue").click();
    expect(stage()).toBe("profile");

    const nameInput = $("profile-name") as HTMLInputElement;
    // 40 three-byte characters = 120 UTF-8 bytes (allowed).
    nameInput.value = "\u4e2d".repeat(40);
    nameInput.dispatchEvent(new Event("input", { bubbles: true }));
    expect(button("local-install").disabled).toBe(false);
    expect($("profile-name-error").hidden).toBe(true);
    expect(nameInput.getAttribute("aria-invalid")).toBeNull();

    // 41 three-byte characters = 123 UTF-8 bytes (rejected client-side).
    nameInput.value = "\u4e2d".repeat(41);
    nameInput.dispatchEvent(new Event("input", { bubbles: true }));
    expect(button("local-install").disabled).toBe(true);
    expect($("profile-name-error").hidden).toBe(false);
    expect(nameInput.getAttribute("aria-invalid")).toBe("true");
  });

  it("uploads a custom avatar on step 3, preserves it across navigation, and validates invalid files", async () => {
    const base = welcome(capable);
    const { run } = await openPage(base, "welcome");
    $("source-continue").click();
    $("settings-continue").click();
    expect(stage()).toBe("profile");

    const avatarBtn = button("profile-avatar-btn");
    const avatarInput = $("profile-avatar-input") as HTMLInputElement;
    const avatarImg = $("profile-avatar-img") as HTMLImageElement;
    const avatarPreview = $("profile-avatar-preview");
    const avatarError = $("profile-avatar-error");

    expect(avatarBtn.getAttribute("aria-label")).toBe("Upload profile photo");
    expect(avatarImg.hidden).toBe(true);
    expect(avatarPreview.hidden).toBe(false);
    expect(avatarError.hidden).toBe(true);

    const inputClick = vi
      .spyOn(avatarInput, "click")
      .mockImplementation(() => {});
    avatarBtn.click();
    expect(inputClick).toHaveBeenCalledTimes(1);
    inputClick.mockRestore();

    const selectFile = (file: File) => {
      Object.defineProperty(avatarInput, "files", {
        configurable: true,
        value: [file],
      });
      avatarInput.dispatchEvent(new Event("change", { bubbles: true }));
    };

    // Unsupported MIME type shows error and keeps letter preview usable.
    selectFile(new File(["gif"], "avatar.gif", { type: "image/gif" }));
    await vi.waitFor(() => expect(avatarError.hidden).toBe(false));
    expect(avatarError.textContent).toBe("Choose a JPEG, PNG, or WebP image.");
    expect(avatarImg.hidden).toBe(true);
    expect(avatarPreview.hidden).toBe(false);

    // Oversized file (> 5 MB) shows size error.
    const huge = new File([new Uint8Array(5 * 1024 * 1024 + 1)], "huge.png", {
      type: "image/png",
    });
    selectFile(huge);
    await vi.waitFor(() =>
      expect(avatarError.textContent).toBe("Choose an image under 5 MB."),
    );
    expect(avatarImg.hidden).toBe(true);

    // Valid image is scaled to <= 512px, encoded as JPEG, and shown in preview.
    const sampleDataUrl = "data:image/jpeg;base64,/9j/4AAQSkZJRg==";
    const closeBitmap = vi.fn();
    const fillRect = vi.fn();
    const drawImage = vi.fn();
    const origCreateImageBitmap = (
      globalThis as { createImageBitmap?: unknown }
    ).createImageBitmap;
    (globalThis as { createImageBitmap?: unknown }).createImageBitmap = vi
      .fn()
      .mockResolvedValue({
        width: 1024,
        height: 512,
        close: closeBitmap,
      });
    let drawnWidth = 0;
    let drawnHeight = 0;
    const getContextSpy = vi
      .spyOn(HTMLCanvasElement.prototype, "getContext")
      .mockImplementation(function (this: HTMLCanvasElement) {
        drawnWidth = this.width;
        drawnHeight = this.height;
        return {
          fillStyle: "",
          fillRect,
          drawImage,
        } as unknown as CanvasRenderingContext2D;
      });
    const toDataUrlSpy = vi
      .spyOn(HTMLCanvasElement.prototype, "toDataURL")
      .mockReturnValue(sampleDataUrl);

    try {
      selectFile(new File(["png"], "photo.png", { type: "image/png" }));
      await vi.waitFor(() => expect(avatarImg.hidden).toBe(false));
      expect(avatarImg.getAttribute("src")).toBe(sampleDataUrl);
      expect(avatarPreview.hidden).toBe(true);
      expect(avatarError.hidden).toBe(true);
      expect(avatarInput.value).toBe("");
      expect(drawnWidth).toBe(512);
      expect(drawnHeight).toBe(256);
      expect(closeBitmap).toHaveBeenCalledTimes(1);

      // Preserved across Step 3 -> Step 2 -> Step 3 navigation.
      $("source-back").click();
      expect(stage()).toBe("settings");
      $("settings-continue").click();
      expect(stage()).toBe("profile");
      expect(avatarImg.hidden).toBe(false);
      expect(avatarImg.getAttribute("src")).toBe(sampleDataUrl);

      // Submitting local.start carries both name and avatarImage.
      const nameInput = $("profile-name") as HTMLInputElement;
      nameInput.value = "Alex Rivera";
      nameInput.dispatchEvent(new Event("input", { bubbles: true }));
      button("local-install").click();
      await vi.waitFor(() => expect(installed(run)).toHaveLength(1));
      expect(installed(run)[0]).toMatchObject({
        op: "local.start",
        runtime: "local",
        profile: {
          name: "Alex Rivera",
          avatarImage: sampleDataUrl,
        },
      });
    } finally {
      getContextSpy.mockRestore();
      toDataUrlSpy.mockRestore();
      if (origCreateImageBitmap === undefined) {
        delete (globalThis as { createImageBitmap?: unknown })
          .createImageBitmap;
      } else {
        (globalThis as { createImageBitmap?: unknown }).createImageBitmap =
          origCreateImageBitmap;
      }
    }
  });

  it("blocks advancing from BYOK settings to profile when endpoint check fails, then advances without a second probe on install", async () => {
    const base = welcome(capable);
    const { run } = await openPage(base, "welcome");
    card("byok").click();
    $("source-continue").click();
    const fill = (id: string, value: string) => {
      const input = $(id) as HTMLInputElement;
      input.value = value;
      input.dispatchEvent(new Event("input", { bubbles: true }));
    };
    fill("byok-url", "https://api.openai.com/v1");
    fill("byok-key", "sk-bad-key");
    fill("byok-model", "gpt-5.4");

    let checkCalls = 0;
    let checkResult: SetupState["localServer"]["byokCheck"] = {
      state: "failed",
      code: "BYOK_AUTH_FAILED",
      message: "HTTP 401",
    };
    run.mockImplementation(async (command) => {
      if (command.op === "local.byok.check") {
        checkCalls += 1;
        return {
          ...base,
          localServer: { ...base.localServer, byokCheck: checkResult },
        };
      }
      return base;
    });

    $("settings-continue").click();
    await vi.waitFor(() => expect($("byok-status").hidden).toBe(false));
    expect(stage()).toBe("settings");
    expect(checkCalls).toBe(1);

    checkResult = {
      state: "ready",
      protocol: "openai-chat",
      url: "https://api.openai.com/v1/chat/completions",
      modelId: "gpt-5.4",
      contextWindow: 128_000,
    };
    fill("byok-key", "sk-good-key");
    $("settings-continue").click();
    await vi.waitFor(() => expect(stage()).toBe("profile"));
    expect(checkCalls).toBe(2);

    // Submitting install on step 3 reuses the verification from Continue.
    fill("profile-name", "Ada");
    $("local-install").click();
    await vi.waitFor(() => expect(installed(run)).toHaveLength(1));
    expect(checkCalls).toBe(2);
  });

  it("disables Back and ignores Escape while BYOK Continue check is in flight", async () => {
    const base = welcome(capable);
    const { run } = await openPage(base, "welcome");
    card("byok").click();
    $("source-continue").click();
    const fill = (id: string, value: string) => {
      const input = $(id) as HTMLInputElement;
      input.value = value;
      input.dispatchEvent(new Event("input", { bubbles: true }));
    };
    fill("byok-url", "https://api.openai.com/v1");
    fill("byok-key", "sk-live");
    fill("byok-model", "gpt-5.4");

    let resolveCheck!: (state: SetupState) => void;
    run.mockImplementation(async (command) => {
      if (command.op === "local.byok.check") {
        return new Promise<SetupState>((resolve) => {
          resolveCheck = resolve;
        });
      }
      return base;
    });

    $("settings-continue").click();
    await vi.waitFor(() => expect(button("source-back").disabled).toBe(true));

    // Escape and Back click must not leave settings while probing.
    document.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Escape", bubbles: true }),
    );
    $("source-back").click();
    expect(stage()).toBe("settings");

    resolveCheck({
      ...base,
      localServer: {
        ...base.localServer,
        byokCheck: {
          state: "ready",
          protocol: "openai-chat",
          url: "https://api.openai.com/v1/chat/completions",
          modelId: "gpt-5.4",
          contextWindow: 128_000,
        },
      },
    });
    await vi.waitFor(() => expect(stage()).toBe("profile"));
    expect(button("source-back").disabled).toBe(false);
  });

  it("clears stale BYOK connected status and model list when returning after an install attempt", async () => {
    const base = welcome(capable);
    const { run } = await openPage(base, "welcome");
    card("byok").click();
    $("source-continue").click();
    const fill = (id: string, value: string) => {
      const input = $(id) as HTMLInputElement;
      input.value = value;
      input.dispatchEvent(new Event("input", { bubbles: true }));
    };
    fill("byok-url", "https://api.openai.com/v1");
    fill("byok-key", "sk-live");
    fill("byok-model", "gpt-5.4");

    run.mockImplementation(async (command) => {
      if (command.op === "local.byok.models") {
        return {
          ...base,
          localServer: {
            ...base.localServer,
            byokModels: {
              state: "ready",
              url: "https://api.openai.com/v1/models",
              models: [{ id: "gpt-5.4" }],
            },
          },
        };
      }
      if (command.op === "local.byok.check") {
        return {
          ...base,
          localServer: {
            ...base.localServer,
            byokCheck: {
              state: "ready",
              protocol: "openai-chat",
              url: "https://api.openai.com/v1/chat/completions",
              modelId: "gpt-5.4",
              contextWindow: 128_000,
            },
          },
        };
      }
      if (command.op === "local.start") {
        return {
          ...base,
          localServer: {
            ...base.localServer,
            phase: "failed",
            message: "Disk full",
          },
        };
      }
      return base;
    });

    $("byok-list").click();
    await vi.waitFor(() => expect($("byok-model-toggle").hidden).toBe(false));
    $("byok-test").click();
    await vi.waitFor(() => expect($("byok-check-ok").hidden).toBe(false));

    $("settings-continue").click();
    expect(stage()).toBe("profile");
    fill("profile-name", "Ada");
    $("local-install").click();
    await vi.waitFor(() => {
      expect(installed(run)).toHaveLength(1);
      expect(
        document.querySelector('section[data-step="installing"].active'),
      ).not.toBeNull();
    });

    // Return to BYOK settings after clearKeys() ran: Connected banner and model list must be cleared.
    $("install-back").click();
    card("byok").click();
    $("source-continue").click();
    expect(($("byok-key") as HTMLInputElement).value).toBe("");
    expect($("byok-check-ok").hidden).toBe(true);
    expect($("byok-model-toggle").hidden).toBe(true);
    expect($("byok-model-menu").hidden).toBe(true);
  });

  it("does not open an empty dropdown when /models returns an empty list", async () => {
    const base = welcome(capable);
    const { run } = await openPage(base, "welcome");
    card("byok").click();
    $("source-continue").click();
    const urlInput = $("byok-url") as HTMLInputElement;
    urlInput.value = "https://api.openai.com/v1";
    urlInput.dispatchEvent(new Event("input", { bubbles: true }));

    run.mockImplementation(async (command) => {
      if (command.op === "local.byok.models") {
        return {
          ...base,
          localServer: {
            ...base.localServer,
            byokModels: {
              state: "ready",
              url: "https://api.openai.com/v1/models",
              models: [],
            },
          },
        };
      }
      return base;
    });

    $("byok-list").click();
    await vi.waitFor(() =>
      expect(run.mock.calls.some(([c]) => c.op === "local.byok.models")).toBe(
        true,
      ),
    );
    expect($("byok-model-toggle").hidden).toBe(true);
    expect($("byok-model-menu").hidden).toBe(true);
    expect($("byok-model").getAttribute("aria-expanded")).toBe("false");
  });

  it("does not auto-trigger subscription OAuth or block other sources after leaving Subscription settings", async () => {
    const base = welcome(capable);
    const installingState: SetupState = {
      ...base,
      localServer: {
        ...base.localServer,
        runtimes: [
          {
            runtime: "codex",
            installed: false,
            signedIn: false,
            state: "installing",
          },
          {
            runtime: "claude",
            installed: false,
            signedIn: false,
            state: "idle",
          },
        ],
      },
    };
    const { run, push } = await openPage(base, "welcome");
    card("subscription").click();
    $("source-continue").click();

    run.mockImplementation(async (command) => {
      if (command.op === "local.runtime.install") return installingState;
      return base;
    });

    const codexRow = document.querySelector(
      '.choice.runtime[data-runtime="codex"]',
    ) as HTMLElement;
    (
      codexRow.querySelector("[data-runtime-install]") as HTMLButtonElement
    ).click();
    await vi.waitFor(() =>
      expect(
        run.mock.calls.some(([c]) => c.op === "local.runtime.install"),
      ).toBe(true),
    );

    // Leave Subscription settings and switch to Local model while codex is still installing.
    $("source-back").click();
    card("local").click();
    $("source-continue").click();
    expect(stage()).toBe("settings");
    // Background subscription install must not block Local model Continue button.
    expect(button("settings-continue").disabled).toBe(false);

    // When codex finishes installing in the background, OAuth signin must NOT fire.
    push({
      ...base,
      localServer: {
        ...base.localServer,
        runtimes: [
          {
            runtime: "codex",
            installed: true,
            signedIn: false,
            state: "idle",
          },
          {
            runtime: "claude",
            installed: false,
            signedIn: false,
            state: "idle",
          },
        ],
      },
    });
    await Promise.resolve();
    await Promise.resolve();
    expect(run.mock.calls.some(([c]) => c.op === "local.runtime.signin")).toBe(
      false,
    );
  });
});
