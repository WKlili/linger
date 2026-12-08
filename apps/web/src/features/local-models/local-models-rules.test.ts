import { describe, expect, it } from "vitest";

import { translate } from "@/i18n/language";

import {
  actionErrorCopy,
  debugBannerCopy,
  degradedDetailCopy,
  engineBadgeCopy,
  hostBlockerCopy,
  loadNoRoomRefusalCopy,
  modelErrorCopy,
  pressureWarningCopy,
  unavailableCopy,
} from "./local-models-copy";
import {
  blockedReason,
  buildModelGroups,
  contextLabel,
  downloadPercent,
  downloadStopped,
  featuredInklingEntry,
  formatGigabytes,
  hasMemoryFitShortfall,
  hostBlocker,
  isActiveOnComputer,
  isModelOnComputer,
  isStandbyNoRoomModel,
  loadCheck,
  localSwitchTargets,
  makeRoomSelection,
  makesRoom,
  memoryReclaimable,
  modelBaseName,
  modelEntries,
  modelGroupKey,
  modelStatus,
  parseLocalModelRefusalDetails,
  placeName,
  poolLabel,
  poolOtherBytes,
  poolUnaccountedBytes,
  safeModelSourceUrl,
} from "./local-models-rules";
import {
  gb,
  gpuPool,
  labView,
  localModel,
  macView,
  memoryPool,
  modelView,
} from "./local-models-test-support";

function loaded(id: string, memoryGb: number, usedBy: string[] = []) {
  return modelView(
    localModel({
      id,
      memory_bytes: gb(memoryGb),
      name: id,
      pool: "gpu:0",
      state: "loaded",
    }),
    usedBy,
  );
}

describe("local models rules", () => {
  it("orders models by status, then the recommended one, then by fit", () => {
    expect(
      modelEntries(labView()).map(
        (entry) => `${entry.model.name}: ${entry.status}`,
      ),
    ).toEqual([
      "Qwen3 Coder 30B: loaded",
      "Gemma 3 27B: idle",
      "GPT-OSS 20B: available",
      "Gemma 3 4B: available",
      "Llama 3.3 70B: available",
      "Llama 3.1 405B: unavailable",
    ]);
  });

  it("formats every size in GB with at most one decimal", () => {
    expect(formatGigabytes(gb(0.6), translate)).toBe("0.6 GB");
    expect(formatGigabytes(0, translate)).toBe("0 GB");
    expect(formatGigabytes(gb(46), translate)).toBe("46 GB");
    expect(formatGigabytes(gb(21.44), translate)).toBe("21.4 GB");
  });

  it("names pools from what the Computer reported", () => {
    const view = labView();
    expect(view.pools.map((pool) => poolLabel(view, pool, translate))).toEqual([
      "GPU 0 · RTX 4090",
      "GPU 1 · RTX 4090",
      "System memory",
    ]);
    expect(placeName(view, "gpu:1", translate)).toBe("GPU 1");
    expect(placeName(view, "system", translate)).toBe("system memory");
    expect(placeName(macView(), "unified", translate)).toBe("memory");
    // A model that fits nowhere has no placement to show.
    expect(placeName(view, undefined, translate)).toBeUndefined();
  });

  it("attributes other apps memory only to external holders and separates unaccounted overhead", () => {
    // 16 GB card with 7.5 GB model, 15 GB total used.
    // external_holders has desktop apps using 0.2 GB.
    const poolWithHolders = {
      ...gpuPool(0, 16, [
        { gb: 7.5, id: "inkling-2-mini", name: "Inkling 2 Mini" },
      ]),
      external_holders: [{ bytes: gb(0.2), name: "browser" }],
      used_bytes: gb(15),
    };

    // Residual is 15 - 7.5 = 7.5 GB.
    // Other apps should only be the 0.2 GB from external_holders.
    expect(poolOtherBytes(poolWithHolders)).toBe(gb(0.2));
    // Remaining 7.3 GB is unaccounted (system/engine overhead).
    expect(poolUnaccountedBytes(poolWithHolders)).toBe(gb(7.3));

    // When external_holders is empty list (no closeable apps found)
    const poolNoExternalApps = {
      ...gpuPool(0, 16, [
        { gb: 7.5, id: "inkling-2-mini", name: "Inkling 2 Mini" },
      ]),
      external_holders: [],
      used_bytes: gb(15),
    };
    expect(poolOtherBytes(poolNoExternalApps)).toBe(0);
    expect(poolUnaccountedBytes(poolNoExternalApps)).toBe(gb(7.5));

    // When external_holders is undefined (legacy daemon/localmodels)
    const legacyPool = {
      ...gpuPool(0, 16, [
        { gb: 7.5, id: "inkling-2-mini", name: "Inkling 2 Mini" },
      ]),
      used_bytes: gb(15),
    };
    expect(poolOtherBytes(legacyPool)).toBe(gb(7.5));
    expect(poolUnaccountedBytes(legacyPool)).toBe(0);

    // If external_holders report more bytes than the residual, cap to residual
    const cappedPool = {
      ...gpuPool(0, 16, [
        { gb: 7.5, id: "inkling-2-mini", name: "Inkling 2 Mini" },
      ]),
      external_holders: [{ bytes: gb(10), name: "game" }],
      used_bytes: gb(15),
    };
    expect(poolOtherBytes(cappedPool)).toBe(gb(7.5));
    expect(poolUnaccountedBytes(cappedPool)).toBe(0);
  });

  it("orders local switch targets with loaded models first, then recommended, then largest", () => {
    const idleLarge = localModel({
      id: "large:Q4",
      memory_bytes: gb(20),
      name: "Large",
      state: "idle",
    });
    const idleSmallRec = localModel({
      id: "small:Q4",
      memory_bytes: gb(4),
      name: "Small",
      recommended: true,
      state: "idle",
    });
    const loadedOther = localModel({
      id: "loaded:Q4",
      memory_bytes: gb(8),
      name: "Loaded",
      state: "loaded",
    });
    const view = macView({
      models: [
        modelView(idleLarge),
        modelView(idleSmallRec),
        modelView(loadedOther),
      ],
    });
    expect(localSwitchTargets(view).map((model) => model.id)).toEqual([
      "loaded:Q4",
      "small:Q4",
      "large:Q4",
    ]);
  });

  it("loads at once when the reported pool has room", () => {
    const view = labView();
    const gemma = view.models.find(
      (item) => item.model.name === "Gemma 3 27B",
    )!;
    expect(loadCheck(view, gemma.model)).toBeNull();
  });

  it("lists the other loaded models of a full pool", () => {
    const view = macView();
    const llama = view.models.find(
      (item) => item.model.name === "Llama 3.3 70B",
    )!;
    const check = loadCheck(view, llama.model)!;
    expect(check.needBytes).toBe(gb(46));
    expect(check.freeBytes).toBe(gb(51.2) - gb(14.3));
    expect(check.loaded.map((entry) => entry.model.name)).toEqual([
      "GPT-OSS 20B",
    ]);
    // The loaded model is offered, so nothing else holds the pool.
    expect(check.kept).toEqual([]);
    expect(poolOtherBytes(check.pool)).toBe(0);
  });

  it("preselects the fewest models, preferring ones no Agent uses", () => {
    const pool = gpuPool(0, 24, [{ gb: 22, id: "taken", name: "taken" }]);
    const big = loaded("big-used", 12, ["Research agent"]);
    const small = loaded("small-unused", 6);
    const medium = loaded("medium-unused", 9);
    const check = {
      freeBytes: gb(2),
      loaded: [big, small, medium].map((item) => ({
        ...item,
        status: "loaded" as const,
      })),
      kept: [],
      needBytes: gb(12),
      pool,
    };

    // Fewest first: the one used model frees enough where no single unused
    // one does; with a larger need, two unused models beat a used one.
    expect(makeRoomSelection(check)).toEqual(["big-used"]);
    expect(makeRoomSelection({ ...check, needBytes: gb(17) })).toEqual([
      "medium-unused",
      "small-unused",
    ]);
    expect(makeRoomSelection({ ...check, needBytes: gb(40) })).toEqual([]);
    expect(makesRoom(check, new Set(["small-unused"]))).toBe(false);
    expect(makesRoom(check, new Set(["small-unused", "medium-unused"]))).toBe(
      true,
    );
  });

  it("reports download progress in whole percent", () => {
    expect(
      downloadPercent(
        localModel({
          download: { done_bytes: 333, step: "download", total_bytes: 1000 },
          id: "m",
          name: "m",
          state: "downloading",
        }),
      ),
    ).toBe(33);
    expect(downloadPercent(localModel({ id: "m", name: "m" }))).toBe(0);
  });

  it("identifies models on the computer", () => {
    expect(
      isModelOnComputer(localModel({ id: "m", name: "M" }), "available"),
    ).toBe(false);
    expect(
      isModelOnComputer(localModel({ id: "m", name: "M" }), "unavailable"),
    ).toBe(false);
    expect(
      isModelOnComputer(
        localModel({
          error: { code: "DOWNLOAD_FAILED" },
          id: "m",
          name: "M",
          state: "failed",
        }),
        "failed",
      ),
    ).toBe(false);
    expect(
      isModelOnComputer(
        localModel({ id: "m", name: "M", state: "loaded" }),
        "loaded",
      ),
    ).toBe(true);
  });

  it("keeps only https source URLs and formats context sizes", () => {
    expect(safeModelSourceUrl("http://example.com/model")).toBeUndefined();
    const safe = safeModelSourceUrl("https://huggingface.co/Qwen/Qwen3-4B/");
    expect(safe).toBe("https://huggingface.co/Qwen/Qwen3-4B/");
    expect(contextLabel(512, translate)).toBe("512 tokens");
    expect(contextLabel(131_072, translate)).toBe("128K tokens");
  });
});

describe("downloadStopped", () => {
  const model = (fields: Parameters<typeof localModel>[0]) =>
    localModel(fields);

  it("is true only for a failed model with a download error code", () => {
    const base = { id: "m", name: "M", state: "failed" as const };
    expect(
      downloadStopped(model({ ...base, error: { code: "DOWNLOAD_FAILED" } })),
    ).toBe(true);
    expect(
      downloadStopped(
        model({ ...base, error: { code: "NETWORK_UNAVAILABLE" } }),
      ),
    ).toBe(true);
    expect(
      downloadStopped(model({ ...base, error: { code: "DISK_INSUFFICIENT" } })),
    ).toBe(true);
    expect(
      downloadStopped(
        model({ ...base, error: { code: "ENGINE_START_FAILED" } }),
      ),
    ).toBe(false);
    expect(downloadStopped(model(base))).toBe(false);
    expect(
      downloadStopped(
        model({
          ...base,
          error: { code: "DOWNLOAD_FAILED" },
          state: "downloading",
        }),
      ),
    ).toBe(false);
  });
});

describe("featured Inkling 2 Mini rules", () => {
  it("matches case-insensitive and org-prefixed Inkling 2 Mini IDs via the shared helper", () => {
    const view = labView({
      models: [
        modelView(
          localModel({
            fit: "gpu",
            id: "gemma3-4b:Q4_K_M",
            name: "Gemma 3 4B",
          }),
        ),
        modelView(
          localModel({
            fit: "system",
            id: "thinkingmachines/Inkling-2-Mini",
            name: "Inkling 2 Mini",
            pool: "system",
          }),
        ),
      ],
    });
    const ordered = modelEntries(view);
    expect(ordered.map((entry) => entry.model.id)).toEqual([
      "thinkingmachines/Inkling-2-Mini",
      "gemma3-4b:Q4_K_M",
    ]);
    expect(featuredInklingEntry(ordered)?.model.id).toBe(
      "thinkingmachines/Inkling-2-Mini",
    );
  });

  it("orders featured models after recommended within each status and before fit order", () => {
    const view = labView({
      models: [
        modelView(
          localModel({
            fit: "gpu",
            id: "gemma3-4b:Q4_K_M",
            name: "Gemma 3 4B",
          }),
        ),
        modelView(
          localModel({
            fit: "system",
            id: "inkling-2-mini:UD-Q4_K_M",
            name: "Inkling 2 Mini",
            pool: "system",
          }),
        ),
        modelView(
          localModel({
            fit: "gpu",
            id: "gpt-oss-20b:Q4_K_M",
            name: "GPT-OSS 20B",
            recommended: true,
          }),
        ),
        // Display name alone never promotes a non-matching ID.
        modelView(
          localModel({
            fit: "system",
            id: "custom-model:Q4_K_M",
            name: "Inkling 2 Mini Clone",
            pool: "system",
          }),
        ),
        modelView(
          localModel({
            id: "qwen3-coder-30b:Q4_K_M",
            name: "Qwen3 Coder 30B",
            state: "loaded",
          }),
        ),
      ],
    });
    expect(modelEntries(view).map((entry) => entry.model.id)).toEqual([
      "qwen3-coder-30b:Q4_K_M",
      "gpt-oss-20b:Q4_K_M",
      "inkling-2-mini:UD-Q4_K_M",
      "gemma3-4b:Q4_K_M",
      "custom-model:Q4_K_M",
    ]);

    // When nothing else is recommended, featured rises to the top of available.
    const noRecommended = labView({
      models: [
        modelView(localModel({ id: "gemma3-4b:Q4_K_M", name: "Gemma 3 4B" })),
        modelView(
          localModel({
            id: "inkling-2-mini:UD-Q4_K_M",
            name: "Inkling 2 Mini",
          }),
        ),
      ],
    });
    expect(modelEntries(noRecommended).map((entry) => entry.model.id)).toEqual([
      "inkling-2-mini:UD-Q4_K_M",
      "gemma3-4b:Q4_K_M",
    ]);
  });

  it("selects the best Inkling 2 Mini entry, preferring UD-Q4_K_M when variants tie", () => {
    expect(featuredInklingEntry(modelEntries(labView()))).toBeUndefined();

    const multiAvailable = labView({
      models: [
        modelView(
          localModel({
            id: "inkling-2-mini-iq3xxs:UD-IQ3_XXS",
            name: "Inkling 2 Mini (IQ3_XXS)",
            quant: "UD-IQ3_XXS",
          }),
        ),
        modelView(
          localModel({
            id: "inkling-2-mini:UD-Q4_K_M",
            name: "Inkling 2 Mini",
            quant: "UD-Q4_K_M",
          }),
        ),
      ],
    });
    expect(featuredInklingEntry(modelEntries(multiAvailable))?.model.id).toBe(
      "inkling-2-mini:UD-Q4_K_M",
    );

    // On a 16 GB host where Q4 is unavailable, sibling IQ3_XXS wins.
    const q4Unavailable = labView({
      models: [
        modelView(
          localModel({
            availability: {
              downloadable: false,
              reason: {
                code: "MEMORY_INSUFFICIENT",
                have_bytes: gb(16),
                need_bytes: gb(19.2),
              },
            },
            fit: "none",
            id: "inkling-2-mini:UD-Q4_K_M",
            name: "Inkling 2 Mini",
            pool: undefined,
            quant: "UD-Q4_K_M",
          }),
        ),
        modelView(
          localModel({
            fit: "gpu",
            id: "inkling-2-mini-iq3xxs:UD-IQ3_XXS",
            memory_bytes: gb(13.5),
            name: "Inkling 2 Mini (IQ3_XXS)",
            quant: "UD-IQ3_XXS",
          }),
        ),
      ],
    });
    expect(featuredInklingEntry(modelEntries(q4Unavailable))?.model.id).toBe(
      "inkling-2-mini-iq3xxs:UD-IQ3_XXS",
    );

    // A loaded variant beats an available UD-Q4_K_M.
    const iq3Loaded = labView({
      models: [
        modelView(
          localModel({
            id: "inkling-2-mini:UD-Q4_K_M",
            name: "Inkling 2 Mini",
            quant: "UD-Q4_K_M",
          }),
        ),
        modelView(
          localModel({
            id: "inkling-2-mini:UD-IQ3_S",
            name: "Inkling 2 Mini (IQ3)",
            quant: "UD-IQ3_S",
            state: "loaded",
          }),
        ),
      ],
    });
    expect(featuredInklingEntry(modelEntries(iq3Loaded))?.model.id).toBe(
      "inkling-2-mini:UD-IQ3_S",
    );

    // When all Inkling variants are unavailable (e.g. 16 GB Mac), prefer the smallest memory build.
    const bothUnavailable = labView({
      models: [
        modelView(
          localModel({
            availability: {
              downloadable: false,
              reason: {
                code: "MEMORY_INSUFFICIENT",
                have_bytes: gb(10.5),
                need_bytes: gb(17.9),
              },
            },
            fit: "none",
            id: "inkling-2-mini:UD-Q4_K_M",
            memory_bytes: gb(21.4),
            name: "Inkling 2 Mini (UD-Q4_K_M)",
            pool: undefined,
            quant: "UD-Q4_K_M",
          }),
        ),
        modelView(
          localModel({
            availability: {
              downloadable: false,
              reason: {
                code: "MEMORY_INSUFFICIENT",
                have_bytes: gb(10.5),
                need_bytes: gb(13.5),
              },
            },
            fit: "none",
            id: "inkling-2-mini-iq3xxs:UD-IQ3_XXS",
            memory_bytes: gb(16.8),
            name: "Inkling 2 Mini (UD-IQ3_XXS)",
            pool: undefined,
            quant: "UD-IQ3_XXS",
          }),
        ),
      ],
    });
    expect(featuredInklingEntry(modelEntries(bothUnavailable))?.model.id).toBe(
      "inkling-2-mini-iq3xxs:UD-IQ3_XXS",
    );
  });
});

describe("hostBlocker, RAM reclaimability, and diagnostics copy", () => {
  it("picks the highest-priority host blocker only when no model is downloadable or active", () => {
    const blocked = (
      id: string,
      reason: NonNullable<
        ReturnType<typeof localModel>["availability"]["reason"]
      >,
    ) =>
      modelView(
        localModel({
          availability: { downloadable: false, reason },
          fit: "none",
          id,
          name: id,
          pool: undefined,
        }),
      );

    const mixedView = labView({
      models: [
        blocked("m1", { code: "GPU_UNSUPPORTED", gpu_vendor: "amd" }),
        blocked("m2", {
          code: "DRIVER_UPDATE_REQUIRED",
          detected_cuda: "11.8",
          required_cuda: "12.4",
        }),
      ],
    });
    expect(hostBlocker(mixedView)).toEqual({
      code: "DRIVER_UPDATE_REQUIRED",
      detected_cuda: "11.8",
      required_cuda: "12.4",
    });

    // Once any model can be downloaded, no global host blocker banner is shown.
    const partialView = labView({
      models: [
        modelView(localModel({ id: "ok", name: "OK" })),
        blocked("m1", { code: "GPU_UNSUPPORTED", gpu_vendor: "amd" }),
      ],
    });
    expect(hostBlocker(partialView)).toBeNull();

    // Pure MEMORY_INSUFFICIENT does not trigger a host blocker.
    const memoryOnlyView = labView({
      models: [
        blocked("huge", {
          code: "MEMORY_INSUFFICIENT",
          have_bytes: gb(8),
          need_bytes: gb(40),
        }),
      ],
    });
    expect(hostBlocker(memoryOnlyView)).toBeNull();

    // All-GPU_ARCH_UNSUPPORTED selects the lowest required_compute_capability across the catalog.
    const keplerView = labView({
      models: [
        blocked("poly", {
          code: "GPU_ARCH_UNSUPPORTED",
          detected_compute_capability: "3.5",
          required_compute_capability: "7.5",
        }),
        blocked("llama", {
          code: "GPU_ARCH_UNSUPPORTED",
          detected_compute_capability: "3.5",
          required_compute_capability: "5.0",
        }),
      ],
    });
    expect(hostBlocker(keplerView)).toEqual({
      code: "GPU_ARCH_UNSUPPORTED",
      detected_compute_capability: "3.5",
      required_compute_capability: "5.0",
    });

    // Mixed GTX 1080 Ti host: llama.cpp is downloadable while PolyStrata is GPU_ARCH_UNSUPPORTED -> no host blocker.
    const gtx1080TiView = labView({
      models: [
        modelView(localModel({ id: "llama:Q4", name: "Llama 4B" })),
        blocked("poly", {
          code: "GPU_ARCH_UNSUPPORTED",
          detected_compute_capability: "6.1",
          required_compute_capability: "7.5",
        }),
      ],
    });
    expect(hostBlocker(gtx1080TiView)).toBeNull();

    // Mixed GTX 1080 Ti host where llama.cpp is idle (Standby), download-only,
    // or memory-blocked must NOT promote PolyStrata's SM 7.5+ error into a host blocker.
    const gtx1080TiStandbyView = labView({
      models: [
        modelView(
          localModel({
            availability: { downloadable: false },
            fit: "gpu",
            id: "llama-standby:Q4",
            name: "Llama 4B",
            state: "idle",
          }),
        ),
        blocked("poly", {
          code: "GPU_ARCH_UNSUPPORTED",
          detected_compute_capability: "6.1",
          required_compute_capability: "7.5",
        }),
      ],
    });
    expect(hostBlocker(gtx1080TiStandbyView)).toBeNull();

    const gtx1080TiDownloadOnlyView = labView({
      models: [
        modelView(
          localModel({
            availability: {
              downloadable: true,
              reason: {
                code: "MEMORY_INSUFFICIENT",
                have_bytes: gb(8),
                memory_kind: "vram",
                need_bytes: gb(14),
              },
            },
            fit: "none",
            id: "llama-dl-only:Q4",
            name: "Llama 14B",
            pool: undefined,
            state: "absent",
          }),
        ),
        blocked("poly", {
          code: "GPU_ARCH_UNSUPPORTED",
          detected_compute_capability: "6.1",
          required_compute_capability: "7.5",
        }),
      ],
    });
    expect(hostBlocker(gtx1080TiDownloadOnlyView)).toBeNull();

    const gtx1080TiMemoryBlockedView = labView({
      models: [
        blocked("llama-mem", {
          code: "MEMORY_INSUFFICIENT",
          have_bytes: gb(8),
          memory_kind: "vram",
          need_bytes: gb(24),
        }),
        blocked("poly", {
          code: "GPU_ARCH_UNSUPPORTED",
          detected_compute_capability: "6.1",
          required_compute_capability: "7.5",
        }),
      ],
    });
    expect(hostBlocker(gtx1080TiMemoryBlockedView)).toBeNull();

    // Preserves detected_compute_capability from another row when the lowest
    // required_compute_capability row omits it, and ignores PLATFORM_UNSUPPORTED rows.
    const partialMetadataKeplerView = labView({
      models: [
        blocked("mlx", { code: "PLATFORM_UNSUPPORTED" }),
        blocked("poly", {
          code: "GPU_ARCH_UNSUPPORTED",
          detected_compute_capability: "3.5",
          required_compute_capability: "7.5",
        }),
        blocked("llama", {
          code: "GPU_ARCH_UNSUPPORTED",
          required_compute_capability: "5.0",
        }),
      ],
    });
    expect(hostBlocker(partialMetadataKeplerView)).toEqual({
      code: "GPU_ARCH_UNSUPPORTED",
      detected_compute_capability: "3.5",
      required_compute_capability: "5.0",
    });
  });

  it("evaluates memory_kind=ram against system pools instead of GPU pools", () => {
    const busyRamModel = localModel({
      availability: {
        downloadable: false,
        reason: {
          code: "MEMORY_INSUFFICIENT",
          have_bytes: gb(4),
          memory_kind: "ram",
          need_bytes: gb(20),
        },
      },
      fit: "none",
      id: "ram-tight:Q4",
      name: "RAM Tight",
      pool: undefined,
    });
    const busySystemPool = {
      ...memoryPool("system", 32),
      used_bytes: gb(28),
    };
    const view = labView({
      models: [modelView(busyRamModel)],
      pools: [gpuPool(0, 24), busySystemPool],
    });
    expect(memoryReclaimable(view, busyRamModel)).toBe(true);

    // Clean system pool with busy GPU does not mark a RAM shortfall reclaimable.
    const cleanRamBusyGpu = labView({
      models: [modelView(busyRamModel)],
      pools: [
        { ...gpuPool(0, 24), used_bytes: gb(20) },
        memoryPool("system", 32),
      ],
    });
    expect(memoryReclaimable(cleanRamBusyGpu, busyRamModel)).toBe(false);
  });

  it("formats actionable copy for GPU, driver, runtime, RAM, debug, and unknown fallback codes", () => {
    expect(
      unavailableCopy(
        { code: "GPU_UNSUPPORTED", gpu_vendor: "amd" },
        false,
        translate,
      ),
    ).toContain("AMD GPUs");
    expect(
      unavailableCopy(
        {
          code: "DRIVER_UPDATE_REQUIRED",
          detected_cuda: "11.8",
          required_cuda: "12.4",
        },
        false,
        translate,
      ),
    ).toContain("CUDA 11.8");
    expect(
      unavailableCopy(
        {
          code: "RUNTIME_DEPENDENCY_MISSING",
          missing_libraries: ["libgomp.so.1"],
        },
        false,
        translate,
      ),
    ).toContain("libgomp.so.1");
    expect(
      unavailableCopy(
        {
          code: "RUNTIME_DEPENDENCY_MISSING",
          detected_glibc: "2.28",
          required_glibc: "2.35",
        },
        false,
        translate,
      ),
    ).toContain("2.28");
    expect(
      unavailableCopy(
        {
          code: "MEMORY_INSUFFICIENT",
          have_bytes: gb(8),
          memory_kind: "vram",
          need_bytes: gb(13.7),
        },
        false,
        translate,
      ),
    ).toContain("GPU memory (VRAM)");
    expect(
      unavailableCopy(
        {
          code: "MEMORY_INSUFFICIENT",
          have_bytes: gb(8),
          memory_kind: "ram",
          need_bytes: gb(16),
        },
        false,
        translate,
      ),
    ).toContain("system memory (RAM)");
    expect(
      hostBlockerCopy(
        {
          code: "DRIVER_UPDATE_REQUIRED",
          detected_cuda: "11.8",
          required_cuda: "12.4",
        },
        translate,
      ).body,
    ).toContain("CUDA 12.4");
    expect(
      debugBannerCopy({ mode: "tiny", source: "env" }, translate),
    ).toMatchObject({
      title: "Debug mode active (tiny)",
    });
    expect(
      debugBannerCopy(
        {
          config_path: "/home/u/.config/localmodels/debug.json",
          mode: "simulate",
          source: "user_config",
        },
        translate,
      ).body,
    ).toContain("/home/u/.config/localmodels/debug.json");
    expect(
      debugBannerCopy({ mode: "simulate", source: "user_config" }, translate)
        .body,
    ).not.toContain("debug.json");
    expect(actionErrorCopy("LOCAL_MODEL_GPU_UNSUPPORTED", translate)).toContain(
      "supported GPU",
    );
    expect(
      actionErrorCopy("LOCAL_MODEL_GPU_ARCH_UNSUPPORTED", translate),
    ).toContain("GPU architecture");
    expect(
      unavailableCopy(
        {
          code: "GPU_ARCH_UNSUPPORTED",
          detected_compute_capability: "6.1",
          required_compute_capability: "7.5",
        },
        false,
        translate,
        "PolyStrata",
      ),
    ).toBe(
      "PolyStrata requires an NVIDIA RTX 20 series GPU (SM 7.5+) or newer. Your GPU supports SM 6.1.",
    );
    expect(
      unavailableCopy(
        {
          code: "GPU_ARCH_UNSUPPORTED",
          detected_compute_capability: "6.1",
          required_compute_capability: "7.0",
        },
        false,
        translate,
      ),
    ).toBe(
      "This model requires an NVIDIA Volta / RTX 20 series GPU (SM 7.0+) or newer. Your GPU supports SM 6.1.",
    );
    expect(
      hostBlockerCopy(
        {
          code: "GPU_ARCH_UNSUPPORTED",
          detected_compute_capability: "3.5",
          required_compute_capability: "5.0",
        },
        translate,
      ),
    ).toEqual({
      body: "Your NVIDIA GPU (SM 3.5) is older than the minimum required for local models (GTX 900 / Maxwell series, SM 5.0+). Updating drivers won't enable this GPU.",
      title: "GPU architecture isn't supported for local models",
    });
    expect(modelErrorCopy({ code: "UNKNOWN_ERROR" }, translate)).toContain(
      "Something went wrong",
    );
  });

  it("formats structured engine badges and prefers PolyStrata for the spotlight", () => {
    expect(engineBadgeCopy("polystrata")).toBe("PolyStrata");
    expect(engineBadgeCopy("llama.cpp")).toBe("llama.cpp");
    expect(engineBadgeCopy("strata")).toBe("Strata");
    expect(engineBadgeCopy("mlx")).toBe("MLX");
    expect(engineBadgeCopy(undefined)).toBeUndefined();

    const polyEntry = {
      ...modelView(
        localModel({
          engine: "polystrata",
          id: "inkling-2-mini-q4-poly:UD-Q4_K_XL",
          name: "Inkling 2 Mini (UD-Q4_K_XL)",
          quant: "UD-Q4_K_XL",
        }),
      ),
      status: "available" as const,
    };
    const llamaEntry = {
      ...modelView(
        localModel({
          engine: "llama.cpp",
          id: "inkling-2-mini:UD-Q4_K_M",
          name: "Inkling 2 Mini (UD-Q4_K_M)",
          quant: "UD-Q4_K_M",
        }),
      ),
      status: "available" as const,
    };
    expect(featuredInklingEntry([llamaEntry, polyEntry])?.model.id).toBe(
      "inkling-2-mini-q4-poly:UD-Q4_K_XL",
    );

    // Among unavailable Inkling variants on a 12 GB CUDA 12.8 card, actionable
    // driver upgrades beat hard memory misses and keep backend order (q3 before q4).
    const driverQ3 = {
      ...modelView(
        localModel({
          availability: {
            downloadable: false,
            reason: {
              code: "DRIVER_UPDATE_REQUIRED",
              detected_cuda: "12.8",
              required_cuda: "13.0",
            },
          },
          engine: "polystrata",
          fit: "none",
          id: "inkling-2-mini-q3-poly:UD-Q3_K_XL",
          memory_bytes: gb(5),
          name: "Inkling 2 Mini (UD-Q3_K_XL)",
          pool: undefined,
          quant: "UD-Q3_K_XL",
        }),
      ),
      status: "unavailable" as const,
    };
    const driverQ4 = {
      ...modelView(
        localModel({
          availability: {
            downloadable: false,
            reason: {
              code: "DRIVER_UPDATE_REQUIRED",
              detected_cuda: "12.8",
              required_cuda: "13.0",
            },
          },
          engine: "polystrata",
          fit: "none",
          id: "inkling-2-mini-q4-poly:UD-Q4_K_XL",
          memory_bytes: gb(19),
          name: "Inkling 2 Mini (UD-Q4_K_XL)",
          pool: undefined,
          quant: "UD-Q4_K_XL",
        }),
      ),
      status: "unavailable" as const,
    };
    const memMissIq3 = {
      ...modelView(
        localModel({
          availability: {
            downloadable: false,
            reason: {
              code: "MEMORY_INSUFFICIENT",
              have_bytes: gb(11),
              memory_kind: "vram",
              need_bytes: gb(13.7),
            },
          },
          engine: "llama.cpp",
          fit: "none",
          id: "inkling-2-mini-iq3xxs:UD-IQ3_XXS",
          memory_bytes: gb(13.7),
          name: "Inkling 2 Mini (UD-IQ3_XXS)",
          pool: undefined,
          quant: "UD-IQ3_XXS",
        }),
      ),
      status: "unavailable" as const,
    };
    expect(
      featuredInklingEntry([memMissIq3, driverQ3, driverQ4])?.model.id,
    ).toBe("inkling-2-mini-q3-poly:UD-Q3_K_XL");

    // On an 8 GB VRAM / 16 GB RAM host, compare actual shortfall (4 GB RAM < 6.7 GB VRAM).
    const ramShortQ2 = {
      ...modelView(
        localModel({
          availability: {
            downloadable: false,
            reason: {
              code: "MEMORY_INSUFFICIENT",
              have_bytes: gb(16),
              memory_kind: "ram",
              need_bytes: gb(20),
            },
          },
          engine: "polystrata",
          fit: "none",
          id: "inkling-2-mini-q2-poly:UD-Q2_K_XL",
          memory_bytes: gb(5),
          name: "Inkling 2 Mini (UD-Q2_K_XL)",
          pool: undefined,
          quant: "UD-Q2_K_XL",
        }),
      ),
      status: "unavailable" as const,
    };
    const vramShortIq3 = {
      ...memMissIq3,
      model: {
        ...memMissIq3.model,
        availability: {
          downloadable: false,
          reason: {
            code: "MEMORY_INSUFFICIENT" as const,
            have_bytes: gb(7),
            memory_kind: "vram" as const,
            need_bytes: gb(13.7),
          },
        },
      },
    };
    expect(featuredInklingEntry([vramShortIq3, ramShortQ2])?.model.id).toBe(
      "inkling-2-mini-q2-poly:UD-Q2_K_XL",
    );
  });

  it("prefers a hardware-fitting driver-update Inkling variant over a VRAM-insufficient Q4 variant", () => {
    const q4TooBig = {
      ...modelView(
        localModel({
          availability: {
            downloadable: false,
            reason: {
              code: "MEMORY_INSUFFICIENT",
              have_bytes: gb(8),
              memory_kind: "vram",
              need_bytes: gb(20),
            },
          },
          engine: "polystrata",
          fit: "none",
          id: "inkling-2-mini-q4-poly:UD-Q4_K_XL",
          name: "Inkling 2 Mini (UD-Q4_K_XL)",
          pool: undefined,
          quant: "UD-Q4_K_XL",
          recommended: false,
        }),
      ),
      status: "unavailable" as const,
    };
    const q3DriverBlocked = {
      ...modelView(
        localModel({
          availability: {
            downloadable: false,
            reason: {
              code: "DRIVER_UPDATE_REQUIRED",
              detected_cuda: "12.8",
              driver_version: "572.83",
              required_cuda: "13.0",
            },
          },
          engine: "polystrata",
          fit: "none",
          id: "inkling-2-mini-q3-poly:UD-Q3_K_XL",
          name: "Inkling 2 Mini (UD-Q3_K_XL)",
          pool: undefined,
          quant: "UD-Q3_K_XL",
          recommended: false,
        }),
      ),
      status: "unavailable" as const,
    };
    expect(featuredInklingEntry([q4TooBig, q3DriverBlocked])?.model.id).toBe(
      "inkling-2-mini-q3-poly:UD-Q3_K_XL",
    );
    expect(
      unavailableCopy(
        q3DriverBlocked.model.availability.reason,
        false,
        translate,
        "PolyStrata",
      ),
    ).toContain("PolyStrata requires NVIDIA driver 580+");
  });

  it("groups sibling quantizations by structured source_url, keeps a model too large for the computer out of the Market, and keeps extra active variants visible", () => {
    const qwenRepo = "https://huggingface.co/unsloth/Qwen3.8-27B-GGUF";
    const flashRepo = "https://huggingface.co/unsloth/Qwen3.8-Flash-Next-GGUF";
    const inklingRepo = "https://huggingface.co/unsloth/Inkling-2-Mini-GGUF";

    expect(
      modelBaseName(
        localModel({
          id: "qwen3.8-27b:UD-Q4_K_M",
          name: "Qwen3.8 27B (UD-Q4_K_M)",
          quant: "UD-Q4_K_M",
        }),
      ),
    ).toBe("Qwen3.8 27B");
    expect(
      modelBaseName(
        localModel({
          id: "inkling-2-mini-iq3xxs:UD-IQ3_XXS",
          name: "Inkling 2 Mini (IQ3_XXS)",
          quant: "UD-IQ3_XXS",
        }),
      ),
    ).toBe("Inkling 2 Mini");
    expect(
      modelBaseName(
        localModel({
          engine: "polystrata",
          id: "inkling-2-mini-gsq-iq3s-poly:GSQ-RCO-IQ3_S",
          name: "Inkling 2 Mini (GSQ-RCO-IQ3_S) · PolyStrata",
          quant: "GSQ-RCO-IQ3_S",
        }),
      ),
    ).toBe("Inkling 2 Mini");
    expect(
      modelBaseName(
        localModel({
          engine: "strata",
          id: "qwen3.8-27b-strata:UD-Q4_K_M",
          name: "Qwen3.8 27B (UD-Q4_K_M) · Strata",
          quant: "UD-Q4_K_M",
        }),
      ),
    ).toBe("Qwen3.8 27B");
    expect(
      modelGroupKey(
        localModel({
          id: "qwen3.8-27b:UD-Q4_K_M",
          name: "Qwen3.8 27B (UD-Q4_K_M)",
          source_url: qwenRepo,
        }),
      ),
    ).toBe(`source:${qwenRepo.toLowerCase()}`);

    // 16 GB Mac: Ornith fits (recommended), Inkling & Flash Next are unavailable.
    const mac16Entries = modelEntries(
      macView({
        models: [
          modelView(
            localModel({
              engine: "llama.cpp",
              fit: "unified",
              id: "ornith-1.5-9b:Q4_K_M",
              memory_bytes: gb(10.4),
              name: "Ornith 1.5 9B (Q4_K_M)",
              pool: "unified",
              quant: "Q4_K_M",
              recommended: true,
              source_url: "https://huggingface.co/unsloth/Ornith-1.5-9B-GGUF",
            }),
          ),
          modelView(
            localModel({
              availability: {
                downloadable: false,
                reason: {
                  code: "MEMORY_INSUFFICIENT",
                  have_bytes: gb(13),
                  need_bytes: gb(16.2),
                },
              },
              engine: "llama.cpp",
              fit: "none",
              id: "inkling-2-mini-iq3xxs:UD-IQ3_XXS",
              memory_bytes: gb(16.2),
              name: "Inkling 2 Mini (UD-IQ3_XXS)",
              pool: undefined,
              quant: "UD-IQ3_XXS",
              source_url: inklingRepo,
            }),
          ),
          modelView(
            localModel({
              availability: {
                downloadable: false,
                reason: {
                  code: "MEMORY_INSUFFICIENT",
                  have_bytes: gb(13),
                  need_bytes: gb(72),
                },
              },
              engine: "llama.cpp",
              fit: "none",
              id: "qwen3.8-flash-next-iq2xs:GSQ-RCO-IQ2_XS",
              memory_bytes: gb(72),
              name: "Qwen3.8 Flash Next (GSQ-RCO-IQ2_XS)",
              pool: undefined,
              quant: "GSQ-RCO-IQ2_XS",
              source_url: flashRepo,
            }),
          ),
          modelView(
            localModel({
              availability: {
                downloadable: false,
                reason: {
                  code: "MEMORY_INSUFFICIENT",
                  have_bytes: gb(13),
                  need_bytes: gb(88),
                },
              },
              engine: "llama.cpp",
              fit: "none",
              id: "qwen3.8-flash-next-iq3s:GSQ-RCO-IQ3_S",
              memory_bytes: gb(88),
              name: "Qwen3.8 Flash Next (GSQ-RCO-IQ3_S)",
              pool: undefined,
              quant: "GSQ-RCO-IQ3_S",
              source_url: flashRepo,
            }),
          ),
        ],
      }),
    );
    const mac16Sections = buildModelGroups(mac16Entries);
    expect(mac16Sections.spotlight?.defaultEntry.status).toBe("unavailable");
    expect(mac16Sections.featuredInstalled).toBe(false);
    expect(mac16Sections.myModels).toEqual([]);
    expect(mac16Sections.market.map((g) => g.defaultEntry.model.id)).toEqual([
      "ornith-1.5-9b:Q4_K_M",
    ]);
    expect(mac16Sections.blocked).toHaveLength(1);
    expect(mac16Sections.blocked[0]!.variants.map((v) => v.model.id)).toEqual([
      "qwen3.8-flash-next-iq2xs:GSQ-RCO-IQ2_XS",
      "qwen3.8-flash-next-iq3s:GSQ-RCO-IQ3_S",
    ]);

    // When two variants of the same model are both active on the computer,
    // both stay visible: the loaded one in My Models, the download in the Market.
    const dualActiveEntries = modelEntries(
      macView({
        models: [
          modelView(
            localModel({
              engine: "llama.cpp",
              fit: "unified",
              id: "qwen3.8-27b:UD-Q4_K_M",
              name: "Qwen3.8 27B (UD-Q4_K_M)",
              pool: "unified",
              quant: "UD-Q4_K_M",
              source_url: qwenRepo,
              state: "loaded",
            }),
          ),
          modelView(
            localModel({
              engine: "llama.cpp",
              fit: "unified",
              id: "qwen3.8-27b-iq3s:UD-IQ3_S",
              name: "Qwen3.8 27B (UD-IQ3_S)",
              pool: "unified",
              quant: "UD-IQ3_S",
              source_url: qwenRepo,
              state: "downloading",
            }),
          ),
        ],
      }),
    );
    const dualActiveSections = buildModelGroups(dualActiveEntries);
    expect(
      dualActiveSections.myModels.map((g) => g.defaultEntry.model.id),
    ).toEqual(["qwen3.8-27b:UD-Q4_K_M"]);
    expect(
      dualActiveSections.market.map((g) => g.defaultEntry.model.id),
    ).toEqual(["qwen3.8-27b-iq3s:UD-IQ3_S"]);
  });

  it("gates elastic pre-load checks against minimum_memory_bytes and parses refusal details", () => {
    const elasticModel = localModel({
      id: "elastic:Q4",
      memory_bytes: gb(14),
      minimum_memory_bytes: gb(6),
      name: "Elastic 14B",
      pool: "gpu:0",
      state: "idle",
    });
    // 10 GB free: below full memory_bytes (14 GB), above minimum_memory_bytes (6 GB) -> allowed!
    const roomForFloor = labView({
      models: [modelView(elasticModel)],
      pools: [{ ...gpuPool(0, 24), used_bytes: gb(14) }],
    });
    expect(loadCheck(roomForFloor, elasticModel)).toBeNull();

    // 4 GB free: below minimum_memory_bytes (6 GB) -> Make Room with needBytes = 6 GB, shortfall = 2 GB.
    const belowFloor = labView({
      models: [modelView(elasticModel)],
      pools: [{ ...gpuPool(0, 24), used_bytes: gb(20) }],
    });
    const check = loadCheck(belowFloor, elasticModel);
    expect(check).not.toBeNull();
    expect(check?.needBytes).toBe(gb(6));
    expect(check?.freeBytes).toBe(gb(4));
    expect(check!.needBytes - check!.freeBytes).toBe(gb(2));

    const parsed = parseLocalModelRefusalDetails([
      { field: "pool", reason: "unified" },
      { field: "need_bytes", reason: String(gb(10)) },
      { field: "free_bytes", reason: String(gb(6)) },
      { field: "shortfall_bytes", reason: String(gb(4)) },
      { field: "can_force", reason: "true" },
    ]);
    expect(parsed).toEqual({
      canForce: true,
      freeBytes: gb(6),
      needBytes: gb(10),
      pool: "unified",
      shortfallBytes: gb(4),
    });
    expect(loadNoRoomRefusalCopy(parsed, translate)).toBe(
      "Needs 4 GB more free memory (6 GB free, 10 GB minimum required).",
    );

    const degraded = localModel({
      degraded: true,
      effective_posture: { context_tokens: 32_768, slots: 1 },
      id: "degraded:Q4",
      memory_pressure_warning: {
        budget_bytes: gb(12),
        free_bytes: gb(1.5),
        level: "soft",
        pool: "unified",
      },
      name: "Degraded",
      requested_posture: { context_tokens: 65_536, slots: 2 },
      state: "loaded",
    });
    expect(degradedDetailCopy(degraded, translate)).toBe(
      "Running in low-memory mode (1 slot · 32K instead of 2 slots · 64K) to fit current memory.",
    );
    expect(
      pressureWarningCopy(degraded.memory_pressure_warning, translate),
    ).toEqual({
      detail:
        "Running under tight memory — closing unused apps improves responsiveness.",
      label: "Tight memory",
    });
  });

  it("surfaces INVALID_STATE detail in model errors and action refusals", () => {
    const detail = "Model is retired; remove it to free disk space.";
    expect(modelErrorCopy({ code: "INVALID_STATE", detail }, translate)).toBe(
      detail,
    );
    const parsed = parseLocalModelRefusalDetails([
      { field: "detail", reason: ` ${detail} ` },
    ]);
    expect(parsed).toEqual({ detail });
    expect(
      actionErrorCopy("LOCAL_MODEL_INVALID_STATE", translate, parsed?.detail),
    ).toBe(detail);
  });

  it("groups by group_id, uses display_name cleanly, ranks by suitability_rank / best_for_host, and favors GSQ-RCO IQ3_S PolyStrata over legacy fallback", () => {
    // group_id unites variants hosted in different HF repos.
    const gsq = localModel({
      display_name: "Qwen3.8 Flash Next",
      engine: "polystrata",
      group_id: "qwen3.8-flash-next",
      id: "qwen3.8-flash-next-gsq:GSQ-RCO-IQ3_S",
      name: "Qwen3.8 Flash Next (GSQ-RCO IQ3_S)",
      quant: "GSQ-RCO-IQ3_S",
      source_url: "https://huggingface.co/ISTA-DASLab/Qwen3.8-GSQ",
      suitability_rank: 1,
    });
    const unsloth = localModel({
      display_name: "Qwen3.8 Flash Next",
      engine: "llama.cpp",
      group_id: "qwen3.8-flash-next",
      id: "qwen3.8-flash-next:UD-Q4_K_M",
      name: "Qwen3.8 Flash Next (UD-Q4_K_M)",
      quant: "UD-Q4_K_M",
      source_url: "https://huggingface.co/unsloth/Qwen3.8-GGUF",
      suitability_rank: 2,
    });
    expect(modelGroupKey(gsq)).toBe("group:qwen3.8-flash-next");
    expect(modelGroupKey(unsloth)).toBe("group:qwen3.8-flash-next");
    expect(modelBaseName(gsq)).toBe("Qwen3.8 Flash Next");
    // Even without display_name, hyphen vs space in trailing quant strips cleanly.
    expect(
      modelBaseName({
        ...gsq,
        display_name: undefined,
      }),
    ).toBe("Qwen3.8 Flash Next");

    // Legacy fallback (without suitability_rank) puts PolyStrata GSQ-RCO IQ3_S above legacy Q4/Q2.
    const polyGsqLegacy = localModel({
      engine: "polystrata",
      fit: "gpu",
      id: "inkling-2-mini-gsq-iq3s-poly:GSQ-RCO-IQ3_S",
      memory_bytes: gb(8.9),
      name: "Inkling 2 Mini (GSQ-RCO-IQ3_S) · PolyStrata",
      pool: "gpu:0",
      quant: "GSQ-RCO-IQ3_S",
      quant_fidelity: "high_fidelity_compact",
      quant_method: "gsq_rco",
      state: "absent",
    });
    const polyQ2Legacy = localModel({
      engine: "polystrata",
      fit: "gpu",
      id: "inkling-2-mini-q2-poly:UD-Q2_K_XL",
      memory_bytes: gb(7.0),
      name: "Inkling 2 Mini (UD-Q2_K_XL) · PolyStrata",
      pool: "gpu:0",
      quant: "UD-Q2_K_XL",
      state: "absent",
    });
    const legacyOrdered = modelEntries(
      labView({
        models: [modelView(polyQ2Legacy), modelView(polyGsqLegacy)],
      }),
    );
    expect(featuredInklingEntry(legacyOrdered)?.model.id).toBe(
      "inkling-2-mini-gsq-iq3s-poly:GSQ-RCO-IQ3_S",
    );

    // Structured suitability_rank overrides fallback order on hosts where Q4 is ranked #1.
    const q4Rank1 = localModel({
      best_for_host: true,
      engine: "polystrata",
      fit: "gpu",
      group_id: "inkling-2-mini",
      id: "inkling-2-mini-q4-poly:UD-Q4_K_XL",
      memory_bytes: gb(16.4),
      name: "Inkling 2 Mini (UD-Q4_K_XL)",
      pool: "gpu:0",
      quant: "UD-Q4_K_XL",
      state: "absent",
      suitability_rank: 1,
    });
    const gsqRank2 = {
      ...polyGsqLegacy,
      group_id: "inkling-2-mini",
      suitability_rank: 2,
    };
    const rankedSections = buildModelGroups(
      modelEntries(
        labView({
          models: [modelView(gsqRank2), modelView(q4Rank1)],
        }),
      ),
    );
    expect(rankedSections.spotlight?.defaultEntry.model.id).toBe(
      "inkling-2-mini-q4-poly:UD-Q4_K_XL",
    );
    expect(
      rankedSections.spotlight?.variants.map((variant) => variant.model.id),
    ).toEqual([
      "inkling-2-mini-q4-poly:UD-Q4_K_XL",
      "inkling-2-mini-gsq-iq3s-poly:GSQ-RCO-IQ3_S",
    ]);

    // localSwitchTargets prefers loaded -> best_for_host -> suitability_rank -> polystrata over larger memory_bytes.
    const idleLargeLlama = localModel({
      engine: "llama.cpp",
      id: "inkling-2-mini:UD-Q4_K_M",
      memory_bytes: gb(18),
      name: "Inkling 2 Mini (UD-Q4_K_M)",
      quant: "UD-Q4_K_M",
      state: "idle",
      suitability_rank: 2,
    });
    const idleCompactPoly = localModel({
      best_for_host: true,
      engine: "polystrata",
      id: "inkling-2-mini-gsq-iq3s-poly:GSQ-RCO-IQ3_S",
      memory_bytes: gb(8.9),
      name: "Inkling 2 Mini (GSQ-RCO-IQ3_S)",
      quant: "GSQ-RCO-IQ3_S",
      state: "idle",
      suitability_rank: 1,
    });
    const switchView = labView({
      models: [modelView(idleLargeLlama), modelView(idleCompactPoly)],
    });
    expect(localSwitchTargets(switchView).map((model) => model.id)).toEqual([
      "inkling-2-mini-gsq-iq3s-poly:GSQ-RCO-IQ3_S",
      "inkling-2-mini:UD-Q4_K_M",
    ]);
  });

  it("presents the catalog's per-tier Inkling pick first on a compact card and keeps the older order without it", () => {
    // A 16 GB card: localmodels flags the compact candidate as the row to
    // present first while `recommended` stays the UD build.
    const udDefault = localModel({
      best_for_host: true,
      engine: "polystrata",
      fit: "gpu",
      group_id: "inkling-2-mini",
      id: "inkling-2-mini-q3-poly:UD-Q3_K_XL",
      memory_bytes: gb(12.4),
      name: "Inkling 2 Mini (UD-Q3_K_XL) · PolyStrata",
      pool: "gpu:0",
      quant: "UD-Q3_K_XL",
      recommended: true,
      suitability_rank: 1,
    });
    const tierPick = localModel({
      best_for_tier: true,
      engine: "polystrata",
      fit: "gpu",
      group_id: "inkling-2-mini",
      id: "inkling-2-mini-gsq-iq3s-poly:GSQ-RCO-IQ3_S",
      memory_bytes: gb(8.9),
      name: "Inkling 2 Mini (GSQ-RCO-IQ3_S) · PolyStrata",
      pool: "gpu:0",
      quant: "GSQ-RCO-IQ3_S",
      quant_fidelity: "high_fidelity_compact",
      quant_method: "gsq_rco",
      suitability_rank: 2,
    });
    const tieredCards = buildModelGroups(
      modelEntries(
        labView({ models: [modelView(udDefault), modelView(tierPick)] }),
      ),
    );
    expect(tieredCards.spotlight?.defaultEntry.model.id).toBe(
      "inkling-2-mini-gsq-iq3s-poly:GSQ-RCO-IQ3_S",
    );
    // The candidate is presented first, never labelled as the pick.
    expect(tieredCards.spotlight?.defaultEntry.model.recommended).toBe(false);
    expect(tieredCards.spotlight?.defaultEntry.model.best_for_host).toBe(
      undefined,
    );
    expect(
      tieredCards.spotlight?.variants.map((variant) => variant.model.id),
    ).toEqual([
      "inkling-2-mini-gsq-iq3s-poly:GSQ-RCO-IQ3_S",
      "inkling-2-mini-q3-poly:UD-Q3_K_XL",
    ]);

    // A Computer that predates the field omits it, so the UD default stays first.
    const { best_for_tier: _omitted, ...olderTierPick } = tierPick;
    const olderCards = buildModelGroups(
      modelEntries(
        labView({ models: [modelView(udDefault), modelView(olderTierPick)] }),
      ),
    );
    expect(olderCards.spotlight?.defaultEntry.model.id).toBe(
      "inkling-2-mini-q3-poly:UD-Q3_K_XL",
    );

    // Tier presentation still never outranks a row that cannot be downloaded.
    const unavailableTierPick = localModel({
      ...tierPick,
      availability: { downloadable: false },
      fit: "none",
      pool: undefined,
    });
    const blockedCards = buildModelGroups(
      modelEntries(
        labView({
          models: [modelView(udDefault), modelView(unavailableTierPick)],
        }),
      ),
    );
    expect(blockedCards.spotlight?.defaultEntry.model.id).toBe(
      "inkling-2-mini-q3-poly:UD-Q3_K_XL",
    );
  });

  it("classifies an absent model by whether this computer could ever hold it", () => {
    const ready = localModel({
      availability: { downloadable: true },
      fit: "gpu",
      id: "ready:Q4",
      memory_bytes: gb(6),
      name: "Ready 4B",
      pool: "gpu:0",
      state: "absent",
    });
    // Memory in use right now does not stop a model that fits from downloading.
    const memoryBusy = localModel({
      availability: {
        downloadable: true,
        reason: {
          code: "MEMORY_INSUFFICIENT",
          have_bytes: gb(8),
          memory_kind: "vram",
          need_bytes: gb(14),
        },
      },
      fit: "gpu",
      id: "memory-busy:Q4",
      memory_bytes: gb(14),
      name: "Memory Busy 14B",
      pool: "gpu:0",
      state: "absent",
    });
    // Mixed rollout: a newer localmodels that still offers a download of a
    // model larger than the computer's total memory.
    const tooLargeDownloadable = localModel({
      availability: { downloadable: true },
      fit: "none",
      id: "too-large:Q4",
      memory_bytes: gb(24),
      name: "Too Large 24B",
      pool: undefined,
      state: "absent",
    });
    // Legacy <= dev111: MEMORY_INSUFFICIENT still sets downloadable: false.
    const legacyMemoryBlocked = localModel({
      availability: {
        downloadable: false,
        reason: {
          code: "MEMORY_INSUFFICIENT",
          have_bytes: gb(8),
          memory_kind: "vram",
          need_bytes: gb(24),
        },
      },
      fit: "gpu",
      id: "legacy-blocked:Q4",
      memory_bytes: gb(24),
      name: "Legacy Blocked 24B",
      pool: "gpu:0",
      state: "absent",
    });
    const diskShort = localModel({
      availability: {
        downloadable: false,
        reason: {
          code: "DISK_INSUFFICIENT",
          have_bytes: gb(10),
          need_bytes: gb(40),
        },
      },
      fit: "gpu",
      id: "disk-short:Q4",
      memory_bytes: gb(6),
      name: "Disk Short 9B",
      pool: "gpu:0",
      state: "absent",
    });
    // Freeing disk would not help a model this computer can never run.
    const diskShortTooLarge = localModel({
      availability: {
        downloadable: false,
        reason: {
          code: "DISK_INSUFFICIENT",
          have_bytes: gb(10),
          need_bytes: gb(40),
        },
      },
      fit: "none",
      id: "disk-too-large:Q4",
      memory_bytes: gb(24),
      name: "Disk Too Large 70B",
      pool: undefined,
      state: "absent",
    });
    const unsupported = localModel({
      availability: {
        downloadable: false,
        reason: { code: "GPU_UNSUPPORTED", gpu_vendor: "amd" },
      },
      fit: "gpu",
      id: "unsupported:Q4",
      memory_bytes: gb(6),
      name: "Unsupported 4B",
      pool: "gpu:0",
      state: "absent",
    });
    const standbyNoRoom = localModel({
      availability: {
        downloadable: true,
        reason: {
          code: "MEMORY_INSUFFICIENT",
          have_bytes: gb(8),
          memory_kind: "vram",
          need_bytes: gb(18),
        },
      },
      fit: "none",
      id: "standby-fit-none:Q4",
      memory_bytes: gb(18),
      name: "Standby 27B",
      note: { code: "NO_ROOM_TO_LOAD" },
      pool: undefined,
      state: "idle",
    });
    const standbyNormalIdle = localModel({
      availability: { downloadable: true },
      fit: "gpu",
      id: "standby-ok:Q4",
      memory_bytes: gb(6),
      name: "Standby Fitting 4B",
      pool: "gpu:0",
      state: "idle",
    });
    const failedLoad = localModel({
      error: { code: "ENGINE_START_FAILED" },
      id: "failed-load:Q4",
      memory_bytes: gb(6),
      name: "Failed Load 4B",
      state: "failed",
    });
    const stoppedDownload = localModel({
      error: { code: "DOWNLOAD_FAILED" },
      id: "stopped:Q4",
      memory_bytes: gb(6),
      name: "Stopped 4B",
      state: "failed",
    });

    expect(modelStatus(ready)).toBe("available");
    expect(hasMemoryFitShortfall(ready)).toBe(false);
    expect(modelStatus(memoryBusy)).toBe("available");
    expect(isModelOnComputer(memoryBusy, "available")).toBe(false);
    expect(isActiveOnComputer("available")).toBe(false);
    expect(isActiveOnComputer("unavailable")).toBe(false);
    expect(isActiveOnComputer("failed")).toBe(true);
    expect(modelStatus(tooLargeDownloadable)).toBe("unavailable");
    expect(modelStatus(legacyMemoryBlocked)).toBe("unavailable");
    expect(modelStatus(diskShort)).toBe("unavailable");
    expect(modelStatus(unsupported)).toBe("unavailable");

    expect(blockedReason(tooLargeDownloadable)).toBe("too_large");
    expect(blockedReason(legacyMemoryBlocked)).toBe("too_large");
    expect(blockedReason(diskShort)).toBe("disk");
    expect(blockedReason(diskShortTooLarge)).toBe("too_large");
    // A driver or hardware reason names the problem better than size.
    expect(
      blockedReason(
        localModel({
          availability: {
            downloadable: false,
            reason: { code: "DRIVER_UPDATE_REQUIRED" },
          },
          fit: "none",
          id: "driver-blocked",
          name: "Driver blocked",
        }),
      ),
    ).toBe("unsupported");
    expect(blockedReason(unsupported)).toBe("unsupported");

    expect(isStandbyNoRoomModel(standbyNoRoom)).toBe(true);
    expect(hasMemoryFitShortfall(standbyNoRoom)).toBe(true);
    expect(modelStatus(standbyNoRoom)).toBe("idle");

    expect(isStandbyNoRoomModel(standbyNormalIdle)).toBe(false);
    expect(modelStatus(standbyNormalIdle)).toBe("idle");

    // Standby idle model with GPU_ARCH_UNSUPPORTED must NOT be treated as a memory shortfall.
    const standbyGpuArch = localModel({
      availability: {
        downloadable: false,
        reason: {
          code: "GPU_ARCH_UNSUPPORTED",
          detected_compute_capability: "6.1",
          required_compute_capability: "7.5",
        },
      },
      fit: "none",
      id: "standby-poly:IQ3",
      memory_bytes: gb(9),
      name: "Standby PolyStrata",
      pool: undefined,
      state: "idle",
    });
    expect(hasMemoryFitShortfall(standbyGpuArch)).toBe(false);
    expect(isStandbyNoRoomModel(standbyGpuArch)).toBe(false);

    // Among tier-8 unavailable variants in the same group, memory shortfall ranks ahead of GPU_ARCH_UNSUPPORTED.
    const groupVariantsView = labView({
      models: [
        modelView(
          localModel({
            availability: {
              downloadable: false,
              reason: {
                code: "GPU_ARCH_UNSUPPORTED",
                detected_compute_capability: "6.1",
                required_compute_capability: "7.5",
              },
            },
            fit: "none",
            group_id: "qwen3-test",
            id: "qwen3-poly:IQ3",
            memory_bytes: gb(9),
            name: "Qwen3 Poly",
            pool: undefined,
          }),
        ),
        modelView(
          localModel({
            availability: {
              downloadable: false,
              reason: {
                code: "MEMORY_INSUFFICIENT",
                have_bytes: gb(11),
                need_bytes: gb(20),
              },
            },
            fit: "none",
            group_id: "qwen3-test",
            id: "qwen3-llama:Q4",
            memory_bytes: gb(20),
            name: "Qwen3 Llama",
            pool: undefined,
          }),
        ),
      ],
    });
    const grouped = buildModelGroups(modelEntries(groupVariantsView));
    expect(grouped.blocked[0]?.defaultEntry.model.id).toBe("qwen3-llama:Q4");

    // Each group lands in My Models, the Model Market, or the blocked list.
    const view = labView({
      models: [
        modelView(diskShortTooLarge),
        modelView(diskShort),
        modelView(tooLargeDownloadable),
        modelView(legacyMemoryBlocked),
        modelView(unsupported),
        modelView(memoryBusy),
        modelView(ready),
        modelView(standbyNoRoom),
        modelView(standbyNormalIdle),
        modelView(failedLoad),
        modelView(stoppedDownload),
      ],
    });
    const sections = buildModelGroups(modelEntries(view));
    const ids = (groups: typeof sections.market) =>
      groups.map((g) => g.defaultEntry.model.id).sort();
    // Installed models, including a failed load, are My Models.
    expect(ids(sections.myModels)).toEqual([
      "failed-load:Q4",
      "standby-fit-none:Q4",
      "standby-ok:Q4",
    ]);
    // A stopped download and a model short only of disk can still be had.
    expect(ids(sections.market)).toEqual([
      "disk-short:Q4",
      "memory-busy:Q4",
      "ready:Q4",
      "stopped:Q4",
    ]);
    expect(ids(sections.blocked)).toEqual([
      "disk-too-large:Q4",
      "legacy-blocked:Q4",
      "too-large:Q4",
      "unsupported:Q4",
    ]);

    // localSwitchTargets prefers loadable idle models over fit="none" standby ones.
    expect(localSwitchTargets(view).map((model) => model.id)).toEqual([
      "standby-ok:Q4",
      "standby-fit-none:Q4",
    ]);
  });

  it("features a driver-blocked Inkling variant, keeps it out of the Market until installed, then lists it in My Models", () => {
    const driverBlockedPoly = localModel({
      availability: {
        downloadable: false,
        reason: {
          code: "DRIVER_UPDATE_REQUIRED",
          detected_cuda: "12.4",
          required_cuda: "13.0",
        },
      },
      engine: "polystrata",
      fit: "none",
      group_id: "inkling-2-mini",
      id: "inkling-2-mini-q3-poly:UD-Q3_K_XL",
      memory_bytes: gb(6),
      name: "Inkling 2 Mini (UD-Q3_K_XL)",
      pool: undefined,
      quant: "UD-Q3_K_XL",
      state: "absent",
    });
    const downloadOnlyLlama = localModel({
      availability: {
        downloadable: true,
        reason: {
          code: "MEMORY_INSUFFICIENT",
          have_bytes: gb(8),
          memory_kind: "vram",
          need_bytes: gb(14),
        },
      },
      engine: "llama.cpp",
      fit: "none",
      group_id: "inkling-2-mini",
      id: "inkling-2-mini-iq3xxs:UD-IQ3_XXS",
      memory_bytes: gb(14),
      name: "Inkling 2 Mini (UD-IQ3_XXS)",
      pool: undefined,
      quant: "UD-IQ3_XXS",
      state: "absent",
    });
    const hostBlockerView = labView({
      models: [modelView(downloadOnlyLlama), modelView(driverBlockedPoly)],
    });
    // No runnable model exists yet, so the host driver blocker still surfaces.
    expect(hostBlocker(hostBlockerView)?.code).toBe("DRIVER_UPDATE_REQUIRED");
    const driverSections = buildModelGroups(modelEntries(hostBlockerView));
    expect(driverSections.spotlight?.defaultEntry.model.id).toBe(
      "inkling-2-mini-q3-poly:UD-Q3_K_XL",
    );

    // Whatever its state, an Inkling that is not installed stays the spotlight.
    const fittingOther = localModel({
      availability: { downloadable: true },
      fit: "gpu",
      id: "gemma3-4b:Q4_K_M",
      memory_bytes: gb(4),
      name: "Gemma 3 4B",
      pool: "gpu:0",
      state: "absent",
    });
    const mixedSections = buildModelGroups(
      modelEntries(
        labView({
          models: [modelView(downloadOnlyLlama), modelView(fittingOther)],
        }),
      ),
    );
    expect(mixedSections.spotlight?.defaultEntry.model.id).toBe(
      "inkling-2-mini-iq3xxs:UD-IQ3_XXS",
    );
    expect(mixedSections.featuredInstalled).toBe(false);
    expect(mixedSections.market.map((g) => g.defaultEntry.model.id)).toEqual([
      "gemma3-4b:Q4_K_M",
    ]);
    expect(mixedSections.blocked).toEqual([]);

    // Once installed, it is an ordinary row in My Models.
    const installedSections = buildModelGroups(
      modelEntries(
        labView({
          models: [
            modelView({
              ...downloadOnlyLlama,
              availability: { downloadable: true },
              fit: "gpu",
              pool: "gpu:0",
              state: "idle",
            }),
            modelView(fittingOther),
          ],
        }),
      ),
    );
    expect(installedSections.spotlight).toBeUndefined();
    expect(installedSections.featuredInstalled).toBe(true);
    expect(
      installedSections.myModels.map((g) => g.defaultEntry.model.id),
    ).toEqual(["inkling-2-mini-iq3xxs:UD-IQ3_XXS"]);
    expect(
      installedSections.market.map((g) => g.defaultEntry.model.id),
    ).toEqual(["gemma3-4b:Q4_K_M"]);
  });
});
