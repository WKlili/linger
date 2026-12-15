import path from "node:path";
import { expect, it, vi } from "vitest";
import {
  checkSetupModel,
  isLibraryModel,
  listSetupModels,
  pickBestFittingSetupModel,
  splitLibraryModel,
} from "./setup-models.js";

// Trimmed from `localmodels library status --json` and `stack hardware
// --json` on a simulated 64 GB Mac with a 24 GB GPU share.
const library = {
  schema: "localmodels.library-status/v1",
  host: {
    platform: "darwin",
    arch: "arm64",
    ram_total_bytes: 68719476736,
    ram_available_bytes: 41231686041,
  },
  models: [
    {
      id: "inkling-2-mini:UD-Q4_K_M",
      name: "Inkling 2 Mini (UD-Q4_K_M)",
      quant: "UD-Q4_K_M",
      download_bytes: 17252349088,
      memory_bytes: 26164568756,
      fit: "unified",
      recommended: true,
      availability: { downloadable: true },
      fits_now: true,
      minimum_memory_bytes: 19847946932,
      publisher: "Thinking Machines",
      family: "other",
      source_url: "https://huggingface.co/ThinkingMachines/Inkling-2-Mini-GGUF",
      architecture: "moe",
      parameters: "26.4B",
      active_parameters: "3.4B",
    },
    {
      id: "inkling-2-mini-iq3xxs:UD-IQ3_XXS",
      name: "Inkling 2 Mini (UD-IQ3_XXS)",
      quant: "UD-IQ3_XXS",
      download_bytes: 12305115264,
      memory_bytes: 24005334676,
      fit: "unified",
      availability: { downloadable: true },
      fits_now: true,
      publisher: "Thinking Machines",
      source_url: "https://example.com/inkling-2-mini",
    },
    {
      id: "qwen3.6-35b-a3b:UD-Q4_K_M",
      name: "Qwen3.6 35B-A3B (UD-Q4_K_M)",
      quant: "UD-Q4_K_M",
      download_bytes: 23566209952,
      memory_bytes: 27105678321,
      fit: "unified",
      availability: { downloadable: true },
      fits_now: false,
      minimum_memory_bytes: 25216865265,
      publisher: "Qwen",
      family: "qwen",
      source_url: "not a url",
    },
    {
      id: "qwen3.8-flash-next-iq2xs:GSQ-RCO-IQ2_XS",
      name: "Qwen3.8 Flash Next (GSQ-RCO-IQ2_XS)",
      quant: "GSQ-RCO-IQ2_XS",
      download_bytes: 68933635968,
      memory_bytes: 73749164887,
      fit: "none",
      availability: {
        downloadable: false,
        reason: {
          code: "MEMORY_INSUFFICIENT",
          need_bytes: 69513662903,
          have_bytes: 23788519008,
        },
      },
      fits_now: false,
      publisher: "Qwen",
    },
    { id: "../escape", name: "Bad", download_bytes: 1 },
  ],
};
const hardware = {
  cards: [
    {
      index: 0,
      llm: [
        {
          id: "inkling-2-mini",
          quant: "UD-Q4_K_M",
          quality: 54,
          decode_tok_s: 63.2,
        },
        {
          id: "inkling-2-mini-iq3xxs",
          quant: "UD-IQ3_XXS",
          quality: 53,
          decode_tok_s: 90,
        },
        // Not benchmarked: the kit scores it 0.
        {
          id: "qwen3.6-35b-a3b",
          quant: "UD-Q4_K_M",
          quality: 0,
          decode_tok_s: 76.9,
        },
      ],
    },
  ],
  picks: [
    { id: "inkling-2-mini", quant: "UD-Q4_K_M", role: "smartest" },
    { id: "inkling-2-mini-iq3xxs", quant: "UD-IQ3_XXS", role: "fastest" },
  ],
};
function daemonDocuments(libraryDoc: unknown, hardwareDoc?: unknown) {
  return vi.fn(async () => ({
    code: 0,
    stdout: JSON.stringify({
      schema: "linger.localmodels-setup-inspect/v1",
      ok: true,
      library: libraryDoc,
      ...(hardwareDoc === undefined ? {} : { hardware: hardwareDoc }),
    }),
    stderr: "",
  }));
}

it("validates and splits library ids", () => {
  expect(isLibraryModel("inkling-2-mini:UD-Q4_K_M")).toBe(true);
  expect(isLibraryModel("Qwen3-4B:Q4_K_M")).toBe(true);
  expect(isLibraryModel("sensevoice-small")).toBe(true);
  expect(isLibraryModel("a".repeat(160))).toBe(true);
  expect(isLibraryModel("")).toBe(false);
  expect(isLibraryModel("../x:y")).toBe(false);
  expect(isLibraryModel(":Q4")).toBe(false);
  expect(isLibraryModel("a".repeat(161))).toBe(false);
  expect(isLibraryModel(`a:${"b".repeat(160)}`)).toBe(false);
  expect(splitLibraryModel("qwen3.6-35b-a3b:UD-IQ4_XS")).toEqual({
    id: "qwen3.6-35b-a3b",
    quant: "UD-IQ4_XS",
  });
  expect(splitLibraryModel("Qwen3-Custom")).toEqual({
    id: "Qwen3-Custom",
    quant: "",
  });
  expect(() => splitLibraryModel("--llm")).toThrow();
});

it("lists every catalog model with the kit's estimates and whether it fits", async () => {
  const runDaemon = daemonDocuments(library, hardware);
  const home = path.resolve("/owned");
  const listing = await listSetupModels(home, {
    runDaemon,
    baseDir: "/target/models",
  });
  expect(runDaemon).toHaveBeenCalledWith(
    "linger-computer-daemon",
    expect.arrayContaining([
      "localmodels",
      "setup-inspect",
      "--json",
      "--base-dir",
      "/target/models",
    ]),
    expect.objectContaining({ timeoutMs: 120000 }),
  );
  expect(listing.totalMemoryBytes).toBe(68719476736);
  expect(listing.availableMemoryBytes).toBe(41231686041);
  expect(listing.models.map((model) => model.library)).toEqual([
    "inkling-2-mini:UD-Q4_K_M",
    "inkling-2-mini-iq3xxs:UD-IQ3_XXS",
    "qwen3.6-35b-a3b:UD-Q4_K_M",
    "qwen3.8-flash-next-iq2xs:GSQ-RCO-IQ2_XS",
  ]);
  expect(listing.models[0]).toEqual({
    library: "inkling-2-mini:UD-Q4_K_M",
    name: "Inkling 2 Mini (UD-Q4_K_M)",
    publisher: "Thinking Machines",
    quant: "UD-Q4_K_M",
    family: "other",
    featured: true,
    sourceOrg: "thinkingmachines",
    fit: "unified",
    quality: 54,
    decodeTokS: 63.2,
    downloadBytes: 17252349088,
    memoryBytes: 26164568756,
    fits: true,
    recommended: true,
    role: "smartest",
  });
  expect(listing.models[1]).toMatchObject({
    name: "Inkling 2 Mini (UD-IQ3_XXS)",
    role: "fastest",
    fits: true,
  });
  // Fits this computer, but not the memory free now.
  expect(listing.models[2]).toMatchObject({
    fits: false,
    needsMemoryBytes: 25216865265,
  });
  expect(listing.models[2]?.tooLarge).toBeUndefined();
  // The family names its icon; only Inkling 2 Mini is the featured one.
  expect(listing.models[2]).toMatchObject({ family: "qwen" });
  expect(listing.models[2]?.featured).toBeUndefined();
  // The Hugging Face organization names a publisher's logo; another host or
  // a malformed address gives none.
  expect(listing.models[1]?.sourceOrg).toBeUndefined();
  expect(listing.models[2]?.sourceOrg).toBeUndefined();
  // Parameter counts stay out: the page doesn't show them.
  expect(listing.models[0]).not.toHaveProperty("parameters");
  // An unscored model keeps its speed but has no quality.
  expect(listing.models[2]?.quality).toBeUndefined();
  expect(listing.models[2]?.decodeTokS).toBe(76.9);
  // Never fits: the memory the kit says it needs.
  expect(listing.models[3]).toMatchObject({
    fits: false,
    tooLarge: true,
    needsMemoryBytes: 69513662903,
  });
});

it("keeps the list empty when the library report fails, and estimates optional", async () => {
  const failing = vi.fn(async () => ({ code: 1, stdout: "", stderr: "no" }));
  expect(await listSetupModels("/owned", { runDaemon: failing })).toEqual({
    models: [],
  });
  const noHardware = daemonDocuments(library);
  const listing = await listSetupModels("/owned", { runDaemon: noHardware });
  expect(listing.models[0]?.quality).toBeUndefined();
  expect(listing.models[0]?.role).toBeUndefined();
  expect(listing.models).toHaveLength(4);
});

it("preserves engine, hybrid host RAM, context tokens, and catalog v2 presentation metadata", async () => {
  const v2Library = {
    schema: "localmodels.library-status/v1",
    host: {
      platform: "linux",
      arch: "x86_64",
      ram_total_bytes: 34359738368,
      ram_available_bytes: 25769803776,
    },
    models: [
      {
        id: "inkling-2-mini-gsq-iq3s-poly:GSQ-RCO-IQ3_S",
        name: "Inkling 2 Mini (GSQ-RCO-IQ3_S) · PolyStrata",
        display_name: "Inkling 2 Mini",
        group_id: "inkling-2-mini",
        publisher: "Thinking Machines",
        quant: "GSQ-RCO-IQ3_S",
        engine: "polystrata",
        engine_label: "PolyStrata 0.2.20-poly.9 · CUDA",
        engine_display_name: "PolyStrata",
        host_ram_bytes: 1288490188,
        context_tokens: 131072,
        fit: "gpu",
        offload_mode: "hybrid_gpu_ram",
        suitability_rank: 1,
        best_for_host: true,
        best_for_tier: true,
        quant_method: "gsq_rco",
        bits_per_weight: 3.5,
        quant_fidelity: "high_fidelity_compact",
        recommendation_reasons: [
          "best_quality_for_hardware",
          "polystrata_engine",
          "high_fidelity_compact_quant",
          "smaller_footprint",
          "unknown_future_reason",
        ],
        baseline_comparison: {
          reference_quant: "UD-Q4_K_XL",
          download_saved_bytes: 6206228070,
          memory_saved_bytes: 5476083302,
          context_delta_tokens: 0,
        },
        quality_score: 54,
        estimated_tokens_per_second: 96.5,
        download_bytes: 11424613007,
        memory_bytes: 9556302233,
        recommended: true,
        availability: { downloadable: true },
        fits_now: true,
      },
    ],
  };
  const listing = await listSetupModels("/owned", {
    runDaemon: daemonDocuments(v2Library),
  });
  expect(listing.models).toEqual([
    {
      library: "inkling-2-mini-gsq-iq3s-poly:GSQ-RCO-IQ3_S",
      name: "Inkling 2 Mini (GSQ-RCO-IQ3_S) · PolyStrata",
      displayName: "Inkling 2 Mini",
      groupId: "inkling-2-mini",
      publisher: "Thinking Machines",
      quant: "GSQ-RCO-IQ3_S",
      featured: true,
      engine: "polystrata",
      engineLabel: "PolyStrata 0.2.20-poly.9 · CUDA",
      engineDisplayName: "PolyStrata",
      hostRamBytes: 1288490188,
      contextTokens: 131072,
      fit: "gpu",
      offloadMode: "hybrid_gpu_ram",
      suitabilityRank: 1,
      bestForHost: true,
      bestForTier: true,
      quantMethod: "gsq_rco",
      bitsPerWeight: 3.5,
      quantFidelity: "high_fidelity_compact",
      recommendationReasons: [
        "best_quality_for_hardware",
        "polystrata_engine",
        "high_fidelity_compact_quant",
        "smaller_footprint",
      ],
      baselineComparison: {
        referenceQuant: "UD-Q4_K_XL",
        downloadSavedBytes: 6206228070,
        memorySavedBytes: 5476083302,
        contextDeltaTokens: 0,
      },
      quality: 54,
      decodeTokS: 96.5,
      downloadBytes: 11424613007,
      memoryBytes: 9556302233,
      fits: true,
      recommended: true,
    },
  ]);
});

it("delegates a picked model check to the Computer daemon", async () => {
  const runDaemon = vi.fn(async () => ({
    code: 0,
    stdout: JSON.stringify({
      schema: "linger.localmodels-setup-check/v1",
      ok: true,
      library: "inkling-2-mini:UD-Q4_K_M",
      fits: false,
      code: "MEMORY_INSUFFICIENT",
      memoryBytes: 16e9,
      diskBytes: 20e9,
      diskFreeBytes: 5e9,
    }),
    stderr: "",
  }));
  expect(
    await checkSetupModel("/owned", "inkling-2-mini:UD-Q4_K_M", { runDaemon }),
  ).toEqual({
    library: "inkling-2-mini:UD-Q4_K_M",
    fits: false,
    code: "MEMORY_INSUFFICIENT",
    memoryBytes: 16e9,
    diskBytes: 20e9,
    diskFreeBytes: 5e9,
  });
  expect(runDaemon).toHaveBeenCalledWith(
    "linger-computer-daemon",
    expect.arrayContaining([
      "localmodels",
      "setup-check",
      "inkling-2-mini:UD-Q4_K_M",
      "--json",
    ]),
    expect.anything(),
  );
  expect(
    await checkSetupModel("/owned", "--help:x", { runDaemon }),
  ).toMatchObject({ fits: false, code: "MODEL_UNKNOWN" });
});

it("propagates known inference engines and labels from library status", async () => {
  const dualMac = {
    schema: "localmodels.library-status/v1",
    host: {
      platform: "darwin",
      arch: "arm64",
      ram_total_bytes: 38654705664,
      ram_available_bytes: 28991029248,
    },
    models: [
      {
        id: "inkling-2-mini:UD-Q4_K_M",
        name: "Inkling 2 Mini (UD-Q4_K_M)",
        quant: "UD-Q4_K_M",
        engine: "llama.cpp",
        engine_label: "llama.cpp b12588 · Metal",
        download_bytes: 17252349088,
        memory_bytes: 26164568756,
        fit: "unified",
        recommended: true,
        availability: { downloadable: true },
        fits_now: true,
        publisher: "Thinking Machines",
      },
      {
        id: "inkling-2-mini-q4-poly:UD-Q4_K_XL",
        name: "Inkling 2 Mini (UD-Q4_K_XL)",
        quant: "UD-Q4_K_XL",
        engine: "polystrata",
        engine_label: "PolyStrata 0.2.20-poly.9 · Metal",
        download_bytes: 18100000000,
        memory_bytes: 26164568756,
        fit: "unified",
        availability: { downloadable: true },
        fits_now: true,
        publisher: "Thinking Machines",
      },
      {
        id: "future-model:Q4_K_M",
        name: "Future Model (Q4_K_M)",
        quant: "Q4_K_M",
        engine: "unknown-engine",
        engine_label: "Future 1.0",
        download_bytes: 4000000000,
        memory_bytes: 6000000000,
        fit: "unified",
        availability: { downloadable: true },
        fits_now: true,
      },
    ],
  };
  const listing = await listSetupModels("/owned", {
    runDaemon: daemonDocuments(dualMac),
  });
  expect(listing.models).toEqual([
    expect.objectContaining({
      library: "inkling-2-mini:UD-Q4_K_M",
      engine: "llama.cpp",
      engineLabel: "llama.cpp b12588 · Metal",
    }),
    expect.objectContaining({
      library: "inkling-2-mini-q4-poly:UD-Q4_K_XL",
      engine: "polystrata",
      engineLabel: "PolyStrata 0.2.20-poly.9 · Metal",
    }),
    expect.objectContaining({
      library: "future-model:Q4_K_M",
      engineLabel: "Future 1.0",
    }),
  ]);
  expect(listing.models[2]).not.toHaveProperty("engine");
});

it("pickBestFittingSetupModel enforces a strict total order across mixed scored and unscored candidates", () => {
  interface Candidate {
    id: string;
    fits: boolean;
    recommended?: boolean;
    bestForHost?: boolean;
    bestForTier?: boolean;
    quality?: number;
    suitabilityRank?: number;
  }
  const permutations = <T>(items: readonly T[]): T[][] => {
    if (items.length <= 1) return [[...items]];
    const out: T[][] = [];
    for (let i = 0; i < items.length; i++) {
      const rest = [...items.slice(0, i), ...items.slice(i + 1)];
      for (const perm of permutations(rest)) {
        out.push([items[i]!, ...perm]);
      }
    }
    return out;
  };

  // Every permutation of [quality: 40, unscored, quality: 50] must pick quality: 50.
  const qualityMixed: Candidate[] = [
    { id: "q40", fits: true, quality: 40 },
    { id: "unscored", fits: true },
    { id: "q50", fits: true, quality: 50 },
  ];
  for (const order of permutations(qualityMixed)) {
    expect(pickBestFittingSetupModel(order)?.id).toBe("q50");
  }
  // A scored candidate always beats an unscored candidate regardless of order.
  expect(
    pickBestFittingSetupModel([
      { id: "unscored", fits: true },
      { id: "q40", fits: true, quality: 40 },
    ])?.id,
  ).toBe("q40");
  expect(
    pickBestFittingSetupModel([
      { id: "q40", fits: true, quality: 40 },
      { id: "unscored", fits: true },
    ])?.id,
  ).toBe("q40");

  // Every permutation of suitabilityRank [undefined, 1, 2] must pick rank 1.
  const rankMixed: Candidate[] = [
    { id: "no-rank", fits: true, quality: 44 },
    { id: "rank-2", fits: true, quality: 44, suitabilityRank: 2 },
    { id: "rank-1", fits: true, quality: 44, suitabilityRank: 1 },
  ];
  for (const order of permutations(rankMixed)) {
    expect(pickBestFittingSetupModel(order)?.id).toBe("rank-1");
  }
  expect(
    pickBestFittingSetupModel([
      { id: "no-rank", fits: true },
      { id: "rank-2", fits: true, suitabilityRank: 2 },
    ])?.id,
  ).toBe("rank-2");

  // Ranking hierarchy: recommended > bestForHost > bestForTier > quality > suitabilityRank; unfitting ignored.
  expect(
    pickBestFittingSetupModel([
      { id: "unfitting-rec", fits: false, recommended: true, quality: 99 },
      { id: "tier", fits: true, bestForTier: true, quality: 40 },
      { id: "host", fits: true, bestForHost: true, quality: 30 },
    ])?.id,
  ).toBe("host");
  expect(
    pickBestFittingSetupModel([
      { id: "high-q", fits: true, quality: 70 },
      { id: "tier", fits: true, bestForTier: true, quality: 40 },
    ])?.id,
  ).toBe("tier");
  expect(
    pickBestFittingSetupModel([
      { id: "host", fits: true, bestForHost: true, quality: 70 },
      { id: "rec", fits: true, recommended: true, quality: 40 },
    ])?.id,
  ).toBe("rec");
  expect(
    pickBestFittingSetupModel([
      { id: "a", fits: false },
      { id: "b", fits: false },
    ]),
  ).toBeUndefined();
});

it("treats a loaded library model as fitting even if fits_now is false", async () => {
  const loadedDoc = {
    schema: "localmodels.library-status/v1",
    host: {
      platform: "darwin",
      arch: "arm64",
      ram_total_bytes: 16 * 1024 ** 3,
      ram_available_bytes: 6 * 1024 ** 3,
    },
    models: [
      {
        id: "spark-x2.6-4b-q4km:Q4_K_M",
        name: "Spark X2.6 4B (Q4_K_M)",
        quant: "Q4_K_M",
        state: "loaded",
        fit: "unified",
        fits_now: false,
        download_bytes: 3 * 1024 ** 3,
        memory_bytes: 5 * 1024 ** 3,
        availability: { downloadable: false },
      },
    ],
  };
  const listing = await listSetupModels("/owned", {
    runDaemon: daemonDocuments(loadedDoc),
  });
  expect(listing.models).toEqual([
    expect.objectContaining({
      library: "spark-x2.6-4b-q4km:Q4_K_M",
      fits: true,
    }),
  ]);
  expect(listing.models[0]).not.toHaveProperty("tooLarge");
});

it("computes live OS-RAM unlock thresholds across minimum_unlock_bytes, load_need/load_free, GPU rows, and zero load_free_bytes", async () => {
  const GIB = 1024 ** 3;
  const avail49 = Math.round(4.9 * GIB);
  const avail45 = Math.round(4.5 * GIB);
  const avail10 = Math.round(1.0 * GIB);

  // 1. Unified host at 4.9 GiB free: minimum_unlock_bytes wins over load_need/load_free,
  //    load_need/load_free derives exact OS-RAM unlock when minimum_unlock_bytes is absent,
  //    tooLarge and fitting models never get ramUnlockBytes, and malformed values fall back.
  const unifiedDoc = {
    schema: "localmodels.library-status/v1",
    host: {
      platform: "darwin",
      arch: "arm64",
      ram_total_bytes: 16 * GIB,
      ram_available_bytes: avail49,
    },
    models: [
      {
        id: "spark-p2:Q4_K_M",
        name: "Spark P2 (Q4_K_M)",
        quant: "Q4_K_M",
        fit: "unified",
        fits_now: false,
        download_bytes: Math.round(2.8 * GIB),
        memory_bytes: Math.round(4.8 * GIB),
        minimum_memory_bytes: Math.round(4.79 * GIB),
        load_need_bytes: Math.round(5.92 * GIB),
        load_free_bytes: Math.round(2.18 * GIB),
        minimum_unlock_bytes: Math.round(9.89 * GIB),
        availability: { downloadable: true },
      },
      {
        id: "spark-x2.6-4b-q4km:Q4_K_M",
        name: "Spark-X2.6 4B (Q4_K_M)",
        quant: "Q4_K_M",
        fit: "unified",
        fits_now: false,
        download_bytes: Math.round(2.8 * GIB),
        memory_bytes: Math.round(4.8 * GIB),
        minimum_memory_bytes: Math.round(4.79 * GIB),
        load_need_bytes: Math.round(5.92 * GIB),
        load_free_bytes: Math.round(3.4 * GIB),
        availability: { downloadable: true },
      },
      {
        id: "legacy-cpu:Q4_K_M",
        name: "Legacy CPU (Q4_K_M)",
        quant: "Q4_K_M",
        fit: "system",
        fits_now: false,
        download_bytes: Math.round(3.0 * GIB),
        memory_bytes: Math.round(6.0 * GIB),
        minimum_memory_bytes: Math.round(5.5 * GIB),
        minimum_unlock_bytes: 0,
        load_need_bytes: -1,
        availability: { downloadable: true },
      },
      {
        id: "too-large:Q4_K_M",
        name: "Too Large (Q4_K_M)",
        quant: "Q4_K_M",
        fit: "none",
        fits_now: false,
        download_bytes: Math.round(30 * GIB),
        memory_bytes: Math.round(35 * GIB),
        minimum_unlock_bytes: Math.round(40 * GIB),
        availability: {
          downloadable: false,
          reason: { code: "MEMORY_INSUFFICIENT", need_bytes: 36 * GIB },
        },
      },
      {
        id: "fitting-model:Q4_K_M",
        name: "Fitting Model (Q4_K_M)",
        quant: "Q4_K_M",
        fit: "unified",
        fits_now: true,
        download_bytes: Math.round(2.0 * GIB),
        memory_bytes: Math.round(3.0 * GIB),
        minimum_unlock_bytes: Math.round(4.0 * GIB),
        availability: { downloadable: true },
      },
    ],
  };
  const unifiedListing = await listSetupModels("/owned", {
    runDaemon: daemonDocuments(unifiedDoc),
  });
  expect(unifiedListing.models[0]).toMatchObject({
    library: "spark-p2:Q4_K_M",
    ramUnlockBytes: Math.round(9.89 * GIB),
    needsMemoryBytes: Math.round(9.89 * GIB),
  });
  const expectedDerived49 =
    avail49 + (Math.round(5.92 * GIB) - Math.round(3.4 * GIB));
  expect(unifiedListing.models[1]).toMatchObject({
    library: "spark-x2.6-4b-q4km:Q4_K_M",
    ramUnlockBytes: expectedDerived49,
    needsMemoryBytes: expectedDerived49,
  });
  expect(unifiedListing.models[2]).toMatchObject({
    library: "legacy-cpu:Q4_K_M",
    needsMemoryBytes: Math.round(5.5 * GIB),
  });
  expect(unifiedListing.models[2]?.ramUnlockBytes).toBeUndefined();
  expect(unifiedListing.models[3]).toMatchObject({
    library: "too-large:Q4_K_M",
    tooLarge: true,
    needsMemoryBytes: 36 * GIB,
  });
  expect(unifiedListing.models[3]?.ramUnlockBytes).toBeUndefined();
  expect(unifiedListing.models[4]?.ramUnlockBytes).toBeUndefined();
  expect(unifiedListing.models[4]?.needsMemoryBytes).toBeUndefined();

  // 2. Unified host at 4.5 GiB free: truthful 7.42 GiB instead of 4.79 GiB floor.
  const unified45 = await listSetupModels("/owned", {
    runDaemon: daemonDocuments({
      schema: "localmodels.library-status/v1",
      host: {
        platform: "darwin",
        arch: "arm64",
        ram_total_bytes: 16 * GIB,
        ram_available_bytes: avail45,
      },
      models: [
        {
          id: "spark-x2.6-4b-q4km:Q4_K_M",
          name: "Spark-X2.6 4B (Q4_K_M)",
          quant: "Q4_K_M",
          fit: "unified",
          fits_now: false,
          download_bytes: Math.round(2.8 * GIB),
          memory_bytes: Math.round(4.8 * GIB),
          minimum_memory_bytes: Math.round(4.79 * GIB),
          load_need_bytes: Math.round(5.92 * GIB),
          load_free_bytes: Math.round(3.0 * GIB),
          availability: { downloadable: true },
        },
      ],
    }),
  });
  const expectedDerived45 =
    avail45 + (Math.round(5.92 * GIB) - Math.round(3.0 * GIB));
  expect(unified45.models[0]).toMatchObject({
    ramUnlockBytes: expectedDerived45,
    needsMemoryBytes: expectedDerived45,
  });

  // 3. load_free_bytes === 0 is valid (not falsy) on unified/system rows.
  const zeroFreeListing = await listSetupModels("/owned", {
    runDaemon: daemonDocuments({
      schema: "localmodels.library-status/v1",
      host: {
        platform: "darwin",
        arch: "arm64",
        ram_total_bytes: 16 * GIB,
        ram_available_bytes: avail10,
      },
      models: [
        {
          id: "spark-x2.6-4b-q4km:Q4_K_M",
          name: "Spark-X2.6 4B (Q4_K_M)",
          quant: "Q4_K_M",
          fit: "unified",
          fits_now: false,
          download_bytes: Math.round(2.8 * GIB),
          memory_bytes: Math.round(4.8 * GIB),
          minimum_memory_bytes: Math.round(4.79 * GIB),
          load_need_bytes: Math.round(5.92 * GIB),
          load_free_bytes: 0,
          availability: { downloadable: true },
        },
      ],
    }),
  });
  expect(zeroFreeListing.models[0]).toMatchObject({
    ramUnlockBytes: avail10 + Math.round(5.92 * GIB),
    needsMemoryBytes: avail10 + Math.round(5.92 * GIB),
  });

  // 4. Discrete GPU host: host-RAM shortfall (minimum_unlock_bytes or
  //    load_free_bytes === host.ram_available_bytes) records ramUnlockBytes,
  //    while VRAM shortfalls leave ramUnlockBytes undefined and keep VRAM needs.
  const gpuListing = await listSetupModels("/owned", {
    runDaemon: daemonDocuments({
      schema: "localmodels.library-status/v1",
      host: {
        platform: "win32",
        arch: "x64",
        ram_total_bytes: 32 * GIB,
        ram_available_bytes: avail49,
      },
      models: [
        {
          id: "nanbeige4.3-3b:Q4_K_M",
          name: "Nanbeige 4.3 3B (Q4_K_M)",
          quant: "Q4_K_M",
          fit: "gpu",
          fits_now: false,
          download_bytes: Math.round(2.2 * GIB),
          memory_bytes: Math.round(3.1 * GIB),
          minimum_memory_bytes: Math.round(2.6 * GIB),
          minimum_unlock_bytes: Math.round(7.9 * GIB),
          availability: { downloadable: true },
        },
        {
          id: "spark-x2.6-4b-q4km:Q4_K_M",
          name: "Spark-X2.6 4B (Q4_K_M)",
          quant: "Q4_K_M",
          fit: "gpu",
          fits_now: false,
          download_bytes: Math.round(2.8 * GIB),
          memory_bytes: Math.round(4.2 * GIB),
          minimum_memory_bytes: Math.round(3.96 * GIB),
          load_need_bytes: Math.round(9.65 * GIB),
          load_free_bytes: avail49,
          availability: { downloadable: true },
        },
        {
          id: "vram-blocked:Q4_K_M",
          name: "VRAM Blocked (Q4_K_M)",
          quant: "Q4_K_M",
          fit: "gpu",
          fits_now: false,
          download_bytes: Math.round(5.0 * GIB),
          memory_bytes: Math.round(8.0 * GIB),
          minimum_memory_bytes: Math.round(6.0 * GIB),
          load_need_bytes: Math.round(7.5 * GIB),
          load_free_bytes: Math.round(4.0 * GIB),
          availability: { downloadable: true },
        },
        {
          id: "vram-zero-free:Q4_K_M",
          name: "VRAM Zero Free (Q4_K_M)",
          quant: "Q4_K_M",
          fit: "gpu",
          fits_now: false,
          download_bytes: Math.round(5.0 * GIB),
          memory_bytes: Math.round(8.0 * GIB),
          minimum_memory_bytes: Math.round(6.0 * GIB),
          load_need_bytes: Math.round(7.5 * GIB),
          load_free_bytes: 0,
          availability: { downloadable: true },
        },
      ],
    }),
  });
  expect(gpuListing.models[0]).toMatchObject({
    library: "nanbeige4.3-3b:Q4_K_M",
    ramUnlockBytes: Math.round(7.9 * GIB),
    needsMemoryBytes: Math.round(7.9 * GIB),
  });
  expect(gpuListing.models[1]).toMatchObject({
    library: "spark-x2.6-4b-q4km:Q4_K_M",
    ramUnlockBytes: Math.round(9.65 * GIB),
    needsMemoryBytes: Math.round(9.65 * GIB),
  });
  expect(gpuListing.models[2]).toMatchObject({
    library: "vram-blocked:Q4_K_M",
    needsMemoryBytes: Math.round(6.0 * GIB),
  });
  expect(gpuListing.models[2]?.ramUnlockBytes).toBeUndefined();
  expect(gpuListing.models[3]).toMatchObject({
    library: "vram-zero-free:Q4_K_M",
    needsMemoryBytes: Math.round(6.0 * GIB),
  });
  expect(gpuListing.models[3]?.ramUnlockBytes).toBeUndefined();
});
