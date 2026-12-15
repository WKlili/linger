import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  within,
} from "@testing-library/react";
import type { ReactElement } from "react";
import { MemoryRouter } from "react-router";
import { afterEach, describe, expect, it } from "vitest";

import { getTranslation, setLanguage } from "@/i18n/language";
import zhCN from "@/i18n/locales/zh-CN.json";

import { ContextFillCard } from "../context-fill-card";
import { ConversationCacheStrip } from "../conversation-cache-strip";
import { HardwareGrid } from "../hardware-grid";
import { formatBottleneckSummary, LiveStatusStrip } from "../live-status-strip";
import { ModelValueCard } from "../model-value-card";
import { MonitorHeader } from "../monitor-header";
import {
  advanceClientMonitorBuffers,
  createEmptyMonitorBuffers,
  resolveEffectiveHistory,
} from "../monitor-math";
import type {
  LocalModelTelemetryBottleneck,
  LocalModelTelemetryBottleneckCode,
} from "../monitor-types";
import { RecentRequestsCard } from "../recent-requests-card";
import { SpeedHeroCard } from "../speed-hero-card";
import {
  makeAppleUmaSnapshot,
  makeDiscreteRtxSnapshot,
  makeRecentRequests,
} from "./monitor-fixtures";

function renderWithRouter(ui: ReactElement) {
  return render(<MemoryRouter>{ui}</MemoryRouter>);
}

afterEach(async () => {
  cleanup();
  await setLanguage("en");
});

describe("Local Model Monitor components", () => {
  it("renders Discrete NVIDIA RTX cockpit cards, provenance popover, and co-residing models", () => {
    const snapshot = makeDiscreteRtxSnapshot();
    const history = resolveEffectiveHistory(
      snapshot.history,
      createEmptyMonitorBuffers(),
    );

    renderWithRouter(
      <div>
        <MonitorHeader
          computerId="comp-rtx-3050"
          computerOptions={[]}
          hiddenPaused={false}
          modelsHref="/t/t1/settings/models"
          onSelectComputer={() => undefined}
          onTogglePaused={() => undefined}
          paused={false}
          phase="live"
          showComputerPicker={false}
          snapshot={snapshot}
        />
        <ModelValueCard
          modelsHref="/t/t1/settings/models"
          snapshot={snapshot}
        />
        <SpeedHeroCard history={history} snapshot={snapshot} />
        <HardwareGrid
          history={history}
          powerWorkingAvgW={38}
          snapshot={snapshot}
          tempWorkingAvgC={65}
        />
        <ContextFillCard snapshot={snapshot} />
        <ConversationCacheStrip cache={snapshot.conversation_cache} />
      </div>,
    );

    expect(screen.getByText("100% On-Device · Private")).toBeVisible();
    expect(screen.getByText("Generating · 77.6 t/s")).toBeVisible();
    expect(screen.getByText("qwen4-35b-a3b-gsq-rco-iq3_xxs")).toBeVisible();
    expect(screen.getByText("Saved ~24s")).toBeVisible();
    expect(screen.getByText("SenseVoice ASR")).toBeVisible();
    expect(screen.getByText("~15× reading speed")).toBeVisible();
    expect(screen.getByText("1,037")).toBeVisible();

    // All 7 discrete cards rendered.
    expect(screen.getByRole("article", { name: "GPU load" })).toBeVisible();
    expect(screen.getByRole("article", { name: "VRAM" })).toBeVisible();
    expect(screen.getByText("1,032 experts cached · 96% hit")).toBeVisible();
    expect(screen.getByRole("article", { name: "PCIe" })).toBeVisible();
    expect(screen.getByText("Gen4")).toBeVisible();
    expect(screen.getByText("to GPU 1,838 MB/s")).toBeVisible();
    expect(screen.getByRole("article", { name: "CPU" })).toBeVisible();
    expect(screen.getByRole("article", { name: "Disk I/O" })).toBeVisible();
    expect(screen.getByRole("article", { name: "GPU temp" })).toBeVisible();
    expect(screen.getByRole("article", { name: "Power" })).toBeVisible();

    // Context Fill + Conversation cache strip.
    expect(screen.getByText("26%")).toBeVisible();
    expect(screen.getByText("Experts in VRAM")).toBeVisible();
    expect(screen.queryByText("WDDM Shared Spill")).toBeNull();
    expect(screen.getByText("Conversation KV cache")).toBeVisible();

    // Sources popover reveals provenance breakdown.
    fireEvent.click(screen.getByRole("button", { name: "Sources" }));
    expect(
      screen.getByRole("region", { name: "Telemetry provenance" }),
    ).toBeVisible();
  });

  it("renders Apple Silicon UMA mode with Unified GPU Budget, Memory Bandwidth, and zero dead cards", () => {
    const snapshot = makeAppleUmaSnapshot();
    const buffers = advanceClientMonitorBuffers(
      createEmptyMonitorBuffers(),
      snapshot,
    );
    const history = resolveEffectiveHistory(snapshot.history, buffers);

    renderWithRouter(
      <div>
        <HardwareGrid
          history={history}
          powerWorkingAvgW={null}
          snapshot={snapshot}
          tempWorkingAvgC={null}
        />
        <ContextFillCard snapshot={snapshot} />
      </div>,
    );

    expect(
      screen.getByRole("article", { name: "Unified GPU Budget" }),
    ).toBeVisible();
    expect(
      screen.getByRole("article", { name: "Memory Bandwidth" }),
    ).toBeVisible();
    expect(screen.getByText("98.4")).toBeVisible();
    expect(screen.getByText("82% of 120 GB/s chip peak")).toBeVisible();
    expect(screen.queryByRole("article", { name: "PCIe" })).toBeNull();
    expect(screen.queryByRole("article", { name: "GPU temp" })).toBeNull();
    expect(screen.queryByRole("article", { name: "Power" })).toBeNull();
    expect(screen.getByText("System Swap")).toBeVisible();
    expect(screen.getByText("Warn")).toBeVisible();
  });

  it("surfaces Windows WDDM Shared Spill bar only when wddm_shared_spill_bytes > 0", () => {
    const snapshot = makeDiscreteRtxSnapshot();
    snapshot.hardware.gpu.wddm_shared_spill_bytes = Math.round(
      1.8 * 1_024 ** 3,
    );

    renderWithRouter(<ContextFillCard snapshot={snapshot} />);
    expect(screen.getByText("WDDM Shared Spill")).toBeVisible();
    expect(screen.getByText("Shared RAM spill active")).toBeVisible();
  });

  it.each<{
    code: LocalModelTelemetryBottleneckCode;
    details?: LocalModelTelemetryBottleneck["details"];
    engineState: "generating" | "idle" | "reading" | "unloaded";
    expectedEn: string;
    expectsAction: boolean;
    severity: "critical" | "ok" | "warn";
  }>([
    {
      code: "unloaded",
      engineState: "unloaded",
      expectedEn: "Engine is unloaded; the next request will load the model.",
      expectsAction: true,
      severity: "ok",
    },
    {
      code: "swap_pressure",
      details: {
        memory_pressure: "warn",
        ram_pct: 89.2,
        swap_gib: 3.4,
      },
      engineState: "generating",
      expectedEn:
        "Elevated memory pressure (3.4 GB swap, 89% RAM, warn OS pressure); close memory-heavy apps or lower concurrency if speed drops.",
      expectsAction: true,
      severity: "warn",
    },
    {
      code: "queue_wait",
      details: { queued_requests: 3 },
      engineState: "generating",
      expectedEn: "3 requests queued behind active work.",
      expectsAction: false,
      severity: "warn",
    },
    {
      code: "idle",
      engineState: "idle",
      expectedEn: "Engine idle and ready.",
      expectsAction: false,
      severity: "ok",
    },
    {
      code: "ssd_cold_experts",
      details: { disk_read_mb_s: 420.4, gpu_util_pct: 38.2 },
      engineState: "generating",
      expectedEn:
        "Cold experts streaming from SSD (disk read 420 MB/s, GPU 38%); warming cache will speed up replies.",
      expectsAction: true,
      severity: "critical",
    },
    {
      code: "cold_prefill",
      details: { prompt_read: 2048, prompt_total: 8192, reused_tokens: 1024 },
      engineState: "reading",
      expectedEn:
        "Cold prefill (2,048 / 8,192 tokens, 13% cached); prefix cache will be reused on follow-up turns.",
      expectsAction: false,
      severity: "warn",
    },
    {
      code: "healthy",
      details: { gpu_util_pct: 91, tok_s: 77.6 },
      engineState: "generating",
      expectedEn: "Generating at 77.6 t/s · GPU 91%",
      expectsAction: false,
      severity: "ok",
    },
  ])(
    "renders localized bottleneck banner for code=$code severity=$severity",
    ({ code, details, engineState, expectedEn, expectsAction, severity }) => {
      const rawEnglish = `Raw daemon summary for ${code}`;
      const snapshot = makeDiscreteRtxSnapshot({
        bottleneck: {
          code,
          details,
          severity,
          summary: rawEnglish,
        },
        engine_state: engineState,
      });

      expect(formatBottleneckSummary(snapshot, getTranslation().t)).toBe(
        expectedEn,
      );

      renderWithRouter(
        <LiveStatusStrip
          modelsHref="/t/t1/settings/models"
          snapshot={snapshot}
        />,
      );

      if (code === "idle") {
        expect(screen.queryByText(expectedEn)).toBeNull();
        return;
      }

      expect(screen.getByText(expectedEn)).toBeVisible();
      expect(screen.queryByText(rawEnglish)).toBeNull();
      if (expectsAction) {
        expect(
          screen.getByRole("link", { name: "Manage models" }),
        ).toBeVisible();
      } else {
        expect(
          screen.queryByRole("link", { name: "Manage models" }),
        ).toBeNull();
      }
    },
  );

  it("localizes bottleneck banner copy in zh-CN and falls back to summary for unknown codes", async () => {
    await act(() => setLanguage("zh-CN"));

    const unloadedSnap = makeDiscreteRtxSnapshot({
      bottleneck: {
        code: "unloaded",
        severity: "ok",
        summary: "Raw English unloaded summary",
      },
      engine_state: "unloaded",
    });
    const { rerender } = renderWithRouter(
      <LiveStatusStrip
        modelsHref="/t/t1/settings/models"
        snapshot={unloadedSnap}
      />,
    );
    expect(
      screen.getByText(zhCN.localModelMonitor.bottleneckUnloaded),
    ).toBeVisible();
    expect(screen.queryByText("Raw English unloaded summary")).toBeNull();

    // Every closed code renders localized zh-CN copy instead of raw English.
    const zhSamples: LocalModelTelemetryBottleneck[] = [
      { code: "unloaded", severity: "ok", summary: "RAW_EN_UNLOADED" },
      { code: "idle", severity: "ok", summary: "RAW_EN_IDLE" },
      {
        code: "swap_pressure",
        details: { memory_pressure: "critical", ram_pct: 95, swap_gib: 5.2 },
        severity: "critical",
        summary: "RAW_EN_SWAP",
      },
      {
        code: "queue_wait",
        details: { queued_requests: 2 },
        severity: "warn",
        summary: "RAW_EN_QUEUE",
      },
      {
        code: "ssd_cold_experts",
        details: { disk_read_mb_s: 310, gpu_util_pct: 40 },
        severity: "warn",
        summary: "RAW_EN_SSD",
      },
      {
        code: "cold_prefill",
        details: { prompt_read: 1000, prompt_total: 4096, reused_tokens: 512 },
        severity: "warn",
        summary: "RAW_EN_PREFILL",
      },
      {
        code: "healthy",
        details: { gpu_util_pct: 88, tok_s: 64.5 },
        severity: "ok",
        summary: "RAW_EN_HEALTHY",
      },
    ];
    for (const bottleneck of zhSamples) {
      const formatted = formatBottleneckSummary(
        makeDiscreteRtxSnapshot({
          bottleneck,
          engine_state:
            bottleneck.code === "cold_prefill" ? "reading" : "generating",
        }),
        getTranslation().t,
      );
      expect(formatted).not.toBe(bottleneck.summary);
      expect(formatted.length).toBeGreaterThan(0);
    }

    // Unknown future bottleneck codes safely fall back to bottleneck.summary.
    const unknownSnap = makeDiscreteRtxSnapshot({
      bottleneck: {
        code: "future_thermal_throttle" as LocalModelTelemetryBottleneckCode,
        severity: "warn",
        summary: "Thermal throttle active on GPU 0.",
      },
      engine_state: "generating",
    });
    rerender(
      <MemoryRouter>
        <LiveStatusStrip
          modelsHref="/t/t1/settings/models"
          snapshot={unknownSnap}
        />
      </MemoryRouter>,
    );
    expect(screen.getByText("Thermal throttle active on GPU 0.")).toBeVisible();
  });

  it("renders RecentRequestsCard conditional columns, Show all toggle, and empty state", () => {
    const richSnapshot = makeDiscreteRtxSnapshot({
      recent_requests: makeRecentRequests(15, {
        withSource: true,
        withVramHit: true,
      }),
    });

    const { rerender } = renderWithRouter(
      <RecentRequestsCard snapshot={richSnapshot} />,
    );

    const table = screen.getByRole("table");
    expect(within(table).getByText("Source")).toBeVisible();
    expect(within(table).getByText("VRAM Hit")).toBeVisible();
    // 1 header row + 12 default visible rows.
    expect(within(table).getAllByRole("row")).toHaveLength(13);

    fireEvent.click(screen.getByRole("button", { name: "Show all (15)" }));
    expect(within(table).getAllByRole("row")).toHaveLength(16);

    fireEvent.click(screen.getByRole("button", { name: "Show fewer" }));
    expect(within(table).getAllByRole("row")).toHaveLength(13);

    // Hide Source and VRAM Hit columns when absent.
    const minimalSnapshot = makeDiscreteRtxSnapshot({
      recent_requests: makeRecentRequests(2, {
        withSource: false,
        withVramHit: false,
      }),
    });
    rerender(
      <MemoryRouter>
        <RecentRequestsCard snapshot={minimalSnapshot} />
      </MemoryRouter>,
    );
    expect(screen.queryByText("Source")).toBeNull();
    expect(screen.queryByText("VRAM Hit")).toBeNull();

    // Graceful empty state when 0 requests.
    const emptySnapshot = makeDiscreteRtxSnapshot({
      recent_requests: [],
      session_totals: {
        decode_ms: 0,
        output_tokens: 0,
        prompt_ms: 0,
        prompt_tokens: 0,
        requests: 0,
        reused_tokens: 0,
      },
    });
    rerender(
      <MemoryRouter>
        <RecentRequestsCard snapshot={emptySnapshot} />
      </MemoryRouter>,
    );
    expect(screen.getByText("Waiting for requests")).toBeVisible();
  });

  it("suppresses redundant role suffix in co-residing pills and renders non-pulsing forbidden/not_found header badges", () => {
    const snapshot = makeDiscreteRtxSnapshot();
    renderWithRouter(
      <div>
        <ModelValueCard
          modelsHref="/t/t1/settings/models"
          snapshot={snapshot}
        />
        <MonitorHeader
          computerId="comp-other"
          computerOptions={[]}
          hiddenPaused={false}
          modelsHref="/t/t1/settings/models"
          onSelectComputer={() => undefined}
          onTogglePaused={() => undefined}
          paused={false}
          phase="forbidden"
          showComputerPicker={false}
          snapshot={null}
        />
        <MonitorHeader
          computerId="comp-gone"
          computerOptions={[]}
          hiddenPaused={false}
          modelsHref="/t/t1/settings/models"
          onSelectComputer={() => undefined}
          onTogglePaused={() => undefined}
          paused={false}
          phase="not_found"
          showComputerPicker={false}
          snapshot={null}
        />
      </div>,
    );

    // "SenseVoice ASR" already contains "ASR" -> no redundant trailing ASR tag.
    const asrPill = screen.getByText("SenseVoice ASR").parentElement!;
    expect(within(asrPill).queryByText("ASR")).toBeNull();
    // "Qwen4-35B" does not contain "LLM" -> keeps trailing LLM tag.
    const llmPill = screen.getByText("Qwen4-35B").parentElement!;
    expect(within(llmPill).getByText("LLM")).toBeVisible();

    expect(screen.getByText("Access restricted")).toBeVisible();
    expect(screen.getByText("Not found")).toBeVisible();
    expect(screen.queryByText("Connecting…")).toBeNull();
  });

  it("uses localized token count fallback in LiveStatusStrip when decode speed is absent", () => {
    const snapshot = makeDiscreteRtxSnapshot({
      speed: {
        decode_now_tok_s: null,
      },
    });
    renderWithRouter(
      <LiveStatusStrip
        modelsHref="/t/t1/settings/models"
        snapshot={snapshot}
      />,
    );
    expect(screen.getByText("2,500 tokens")).toBeVisible();
  });
});
