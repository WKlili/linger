import { mkdtemp, mkdir, writeFile, readFile, rm } from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { afterEach, expect, test, vi } from "vitest";
import {
  hasSavedLocalModelsPlan,
  localModelsEnvironment,
  localModelsLockFile,
  prepareLocalModels,
  reasonCodeList,
  restoreByokSource,
  stackProgress,
  withLocalModelsLock,
  type LocalModelsPlanSummary,
} from "./local-models.js";
import { lastJsonObject } from "./byok-source.js";
import { writeSetupChoice } from "./setup-selection.js";
import {
  localmodelsStateDirectory,
  readResumeLocalModels,
} from "./localmodels-tool.js";
import { expectPrivate } from "./test-support/private.js";
import {
  atomicPrivate,
  INSTANCE_BUSY,
  privateDirectory,
  type Instance,
} from "./instance.js";

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(
    roots.splice(0).map((p) => rm(p, { recursive: true, force: true })),
  );
});

const MODEL_ID = "qwen3.8-27b-iq3s:UD-IQ3_S";
const PI_MODEL = "localmodels-lib-qwen3-8-27b-iq3s-ud-iq3-s/qwen3.8-27b";

interface FakeModelRow {
  id: string;
  name?: string;
  pi_model?: string;
  state: string;
  pool?: string;
  fit?: string;
  context_tokens?: number;
  download_bytes?: number;
  memory_bytes?: number;
  recommended?: boolean;
  fits_now?: boolean | "omit";
  best_for_host?: boolean;
  best_for_tier?: boolean;
  quality_score?: number;
  suitability_rank?: number;
  availability?: { downloadable: boolean; reason?: { code: string } };
  license?: string;
  error?: {
    code?: string;
    detail?: string;
    pool?: string;
    need_bytes?: number;
    free_bytes?: number;
  };
}

function libraryStatusOutput(
  models: FakeModelRow[],
  gpus: {
    index: number;
    name: string;
    total_bytes?: number;
    free_bytes?: number;
  }[] = [{ index: 0, name: "RTX 4090" }],
) {
  return JSON.stringify({
    schema: "localmodels.library-status/v1",
    host: {
      platform: "linux",
      arch: "x86_64",
      gpus,
    },
    models: models.map((m) => ({
      id: m.id,
      name: m.name ?? "Qwen 3.8 27B",
      pi_model: m.pi_model ?? PI_MODEL,
      state: m.state,
      pool: m.pool ?? "gpu:0",
      ...(m.fit !== undefined ? { fit: m.fit } : {}),
      context_tokens: m.context_tokens ?? 131072,
      download_bytes: m.download_bytes ?? 14_000_000_000,
      memory_bytes: m.memory_bytes ?? 18_000_000_000,
      recommended: m.recommended ?? false,
      ...(m.fits_now === "omit" ? {} : { fits_now: m.fits_now ?? true }),
      ...(m.best_for_host !== undefined
        ? { best_for_host: m.best_for_host }
        : {}),
      ...(m.best_for_tier !== undefined
        ? { best_for_tier: m.best_for_tier }
        : {}),
      ...(m.quality_score !== undefined
        ? { quality_score: m.quality_score }
        : {}),
      ...(m.suitability_rank !== undefined
        ? { suitability_rank: m.suitability_rank }
        : {}),
      availability: m.availability ?? { downloadable: true },
      ...(m.license ? { license: m.license } : {}),
      ...(m.error ? { error: m.error } : {}),
    })),
  });
}

async function fixture(
  initialModels: FakeModelRow[] = [
    {
      id: MODEL_ID,
      state: "absent",
      recommended: true,
      fits_now: true,
      license: "Apache-2.0",
    },
  ],
) {
  const home = await mkdtemp(path.join(os.tmpdir(), "model-library-"));
  roots.push(home);
  const root = path.join(home, "instances/test");
  await mkdir(root, { recursive: true });
  let models = initialModels;
  const setModels = (next: FakeModelRow[]) => {
    models = next;
  };
  const call = vi.fn(
    async (
      _executable: string,
      args: string[],
      options?: { onOutput?: (chunk: string) => void },
    ) => {
      if (args[1] === "setup-inspect") {
        return {
          code: 0,
          stdout: JSON.stringify({
            schema: "linger.localmodels-setup-inspect/v1",
            ok: true,
            library: JSON.parse(libraryStatusOutput(models)),
          }),
          stderr: "",
        };
      }
      if (args[1] === "prepare") {
        const modelId = args.find(
          (arg, index) =>
            index > 1 && !arg.startsWith("-") && arg.includes(":"),
        );
        options?.onOutput?.(
          `${JSON.stringify({
            schema: "linger.localmodels-prepare/v1",
            event: "progress",
            phase: "download",
            done: 500,
            total: 1000,
            bytes_per_second: 250,
          })}\n`,
        );
        models = models.map((m) =>
          m.id === modelId ? { ...m, state: "loaded", pi_model: PI_MODEL } : m,
        );
        const resultLine = JSON.stringify({
          schema: "linger.localmodels-prepare/v1",
          event: "result",
          ok: true,
          model: modelId,
          state: "loaded",
          pi_model: PI_MODEL,
        });
        options?.onOutput?.(`${resultLine}\n`);
        return { code: 0, stdout: `${resultLine}\n`, stderr: "" };
      }
      return { code: 1, stdout: "", stderr: "unexpected daemon command" };
    },
  );
  return {
    home,
    instance: { root } as Instance,
    call,
    setModels,
    options: { signal: new AbortController().signal, onEvent: vi.fn() },
  };
}

test("plans directly via library status without --direct or stack commands and requires approval", async () => {
  const f = await fixture();
  const result = await prepareLocalModels(f.instance, f.options, {
    runLocalModelsDaemon: f.call,
  });
  expect(result).toMatchObject({
    code: 4,
    state: "action_required",
    details: {
      code: "LOCAL_MODELS_APPROVAL_REQUIRED",
      localModelsPlan: {
        llm: MODEL_ID,
        gpuIndex: 0,
        gpuName: "RTX 4090",
        contextWindow: 131072,
        downloadBytes: 14_000_000_000,
        diskBytes: 14_000_000_000,
        memoryBytes: 18_000_000_000,
        components: [MODEL_ID, "Pi"],
        warnings: [`${MODEL_ID}: Apache-2.0`],
      },
    },
  });
  const plan = (result?.details as { localModelsPlan: LocalModelsPlanSummary })
    .localModelsPlan;
  expect(plan.planId).toMatch(/^[a-f0-9]{64}$/);
  expect(f.call).toHaveBeenCalledTimes(1);
  expect(f.call.mock.calls[0]?.[1].slice(0, 3)).toEqual([
    "localmodels",
    "setup-inspect",
    "--json",
  ]);
  expect(await hasSavedLocalModelsPlan(f.home)).toBe(true);
  await expectPrivate(path.join(f.home, "runtime/localmodels/plan.json"));
});

test("plans exactly the model picked in setup and keeps it through approval", async () => {
  const f = await fixture([
    { id: MODEL_ID, state: "absent", recommended: true, fits_now: true },
    {
      id: "inkling-2-mini:UD-Q4_K_M",
      pi_model: "localmodels-lib-inkling/inkling",
      state: "absent",
      recommended: false,
      fits_now: true,
    },
  ]);
  const picked = { ...f.options, localModel: "inkling-2-mini:UD-Q4_K_M" };
  const first = await prepareLocalModels(f.instance, picked, {
    runLocalModelsDaemon: f.call,
  });
  const plan = (first?.details as { localModelsPlan: LocalModelsPlanSummary })
    .localModelsPlan;
  expect(plan.llm).toBe("inkling-2-mini:UD-Q4_K_M");
  expect(
    await prepareLocalModels(
      f.instance,
      { ...picked, localModelsApproval: plan.planId },
      { runLocalModelsDaemon: f.call },
    ),
  ).toBeUndefined();
  expect(
    f.call.mock.calls.some(
      ([, args]) =>
        args[1] === "prepare" && args.includes("inkling-2-mini:UD-Q4_K_M"),
    ),
  ).toBe(true);
  // Picking another model replans for it; an unknown model returns unavailable.
  const replanned = await prepareLocalModels(
    f.instance,
    { ...f.options, localModel: MODEL_ID },
    { runLocalModelsDaemon: f.call },
  );
  expect(
    (replanned?.details as { localModelsPlan: LocalModelsPlanSummary })
      .localModelsPlan.llm,
  ).toBe(MODEL_ID);
  const missing = await prepareLocalModels(
    f.instance,
    { ...f.options, localModel: "unknown-model:Q4_K_M" },
    { runLocalModelsDaemon: f.call },
  );
  expect(missing).toMatchObject({
    code: 4,
    details: { code: "LOCAL_MODELS_UNAVAILABLE" },
  });
});

test("plans pre-fits_now recommended rows, skips explicit fits_now: false, and matches pickBestFittingSetupModel ranking", async () => {
  // Pre-fits_now kit (omits fits_now): recommended & downloadable still plans cleanly.
  const preFits = await fixture([
    {
      id: MODEL_ID,
      state: "absent",
      recommended: true,
      fits_now: "omit",
      availability: { downloadable: true },
    },
  ]);
  const preResult = await prepareLocalModels(
    preFits.instance,
    preFits.options,
    {
      runLocalModelsDaemon: preFits.call,
    },
  );
  expect(preResult).toMatchObject({
    code: 4,
    details: {
      code: "LOCAL_MODELS_APPROVAL_REQUIRED",
      localModelsPlan: { llm: MODEL_ID },
    },
  });

  // Explicit fits_now: false on the only recommended model: refuses rather than planning an unfitting model.
  const unfitting = await fixture([
    {
      id: MODEL_ID,
      state: "absent",
      recommended: true,
      fits_now: false,
      availability: { downloadable: true },
    },
  ]);
  const unfittingResult = await prepareLocalModels(
    unfitting.instance,
    unfitting.options,
    { runLocalModelsDaemon: unfitting.call },
  );
  expect(unfittingResult).toMatchObject({
    code: 4,
    details: { code: "LOCAL_MODELS_UNAVAILABLE" },
  });

  // Multiple confirmed fitting fallbacks: matches pickBestFittingSetupModel ranking (higher quality / best_for_tier wins).
  const ranked = await fixture([
    {
      id: "ornith-1.5-9b:Q4_K_M",
      state: "absent",
      recommended: true,
      fits_now: false,
      quality_score: 52,
    },
    {
      id: "qwen3-4b:Q4_K_M",
      state: "absent",
      recommended: false,
      fits_now: true,
      quality_score: 40,
    },
    {
      id: "spark-x2.6-4b-q4km:Q4_K_M",
      state: "absent",
      recommended: false,
      fits_now: true,
      quality_score: 44,
    },
  ]);
  const rankedResult = await prepareLocalModels(
    ranked.instance,
    ranked.options,
    { runLocalModelsDaemon: ranked.call },
  );
  expect(rankedResult).toMatchObject({
    code: 4,
    details: {
      code: "LOCAL_MODELS_APPROVAL_REQUIRED",
      localModelsPlan: { llm: "spark-x2.6-4b-q4km:Q4_K_M" },
    },
  });
});

test("an older daemon is DAEMON_UNAVAILABLE and a thrown inspect is not", async () => {
  const f = await fixture();
  const older = await prepareLocalModels(f.instance, f.options, {
    runLocalModelsDaemon: async () => ({
      code: 2,
      stdout: 'Unsupported localmodels subcommand "setup-inspect".\n',
      stderr: "",
    }),
  });
  expect(older).toMatchObject({
    details: {
      code: "LOCAL_MODELS_UNAVAILABLE",
      causeCode: "DAEMON_UNAVAILABLE",
    },
  });
  const thrown = await prepareLocalModels(f.instance, f.options, {
    runLocalModelsDaemon: async () => {
      throw new Error("kit checksum mismatch");
    },
  });
  expect(thrown).toMatchObject({
    details: { code: "LOCAL_MODELS_UNAVAILABLE" },
  });
  expect(
    (thrown?.details as { causeCode?: string } | undefined)?.causeCode,
  ).toBeUndefined();
});

test("wrong approval never downloads and returns the saved plan summary", async () => {
  const f = await fixture();
  const first = await prepareLocalModels(f.instance, f.options, {
    runLocalModelsDaemon: f.call,
  });
  const savedPlan = (
    first?.details as { localModelsPlan: LocalModelsPlanSummary }
  ).localModelsPlan;
  f.call.mockClear();

  const second = await prepareLocalModels(
    f.instance,
    { ...f.options, localModelsApproval: "c".repeat(64) },
    { runLocalModelsDaemon: f.call },
  );
  expect(second).toMatchObject({
    code: 4,
    details: {
      code: "LOCAL_MODELS_APPROVAL_REQUIRED",
      localModelsPlan: savedPlan,
    },
  });
  expect(f.call.mock.calls.some(([, args]) => args[1] === "prepare")).toBe(
    false,
  );
});

test("downloads and loads the approved model with streaming byte progress, then skips re-download on repeat", async () => {
  const f = await fixture();
  const events: unknown[] = [];
  const first = await prepareLocalModels(
    f.instance,
    { ...f.options, onEvent: (e) => events.push(e) },
    { runLocalModelsDaemon: f.call },
  );
  const planId = (first?.details as { localModelsPlan: LocalModelsPlanSummary })
    .localModelsPlan.planId;
  f.call.mockClear();

  expect(
    await prepareLocalModels(
      f.instance,
      {
        ...f.options,
        localModelsApproval: planId,
        onEvent: (e) => events.push(e),
      },
      { runLocalModelsDaemon: f.call },
    ),
  ).toBeUndefined();

  expect(f.call.mock.calls.map(([, args]) => args.slice(0, 3))).toEqual([
    ["localmodels", "setup-inspect", "--json"],
    ["localmodels", "prepare", "--jsonl"],
  ]);
  expect(events).toContainEqual({
    kind: "stage",
    stage: "runtime",
    state: "running",
    message: "Downloading the local model…",
    progress: {
      completed: 500,
      total: 1000,
      unit: "bytes",
      subject: "model",
      bytesPerSecond: 250,
    },
  });

  const persisted = JSON.parse(
    await readFile(path.join(f.home, "runtime/localmodels/plan.json"), "utf8"),
  ) as { approved: boolean };
  expect(persisted.approved).toBe(true);

  // Subsequent run sees the approved plan's model already loaded and returns immediately.
  f.call.mockClear();
  expect(
    await prepareLocalModels(f.instance, f.options, {
      runLocalModelsDaemon: f.call,
    }),
  ).toBeUndefined();
  expect(f.call.mock.calls.map(([, args]) => args[1])).toEqual([
    "setup-inspect",
  ]);
});

test("reloads an idle approved model instead of re-downloading", async () => {
  const f = await fixture([
    { id: MODEL_ID, state: "idle", recommended: true, fits_now: true },
  ]);
  const first = await prepareLocalModels(f.instance, f.options, {
    runLocalModelsDaemon: f.call,
  });
  const planId = (first?.details as { localModelsPlan: LocalModelsPlanSummary })
    .localModelsPlan.planId;
  f.call.mockClear();

  expect(
    await prepareLocalModels(
      f.instance,
      { ...f.options, localModelsApproval: planId },
      { runLocalModelsDaemon: f.call },
    ),
  ).toBeUndefined();
  expect(f.call.mock.calls.map(([, args]) => args[1])).toEqual([
    "setup-inspect",
    "prepare",
  ]);
});

test("carries the free and needed GPU memory when a library load has no room on a GPU", async () => {
  const freeBytes = Math.round(7.7 * 1024 ** 3);
  const needBytes = 6 * 1024 ** 3;
  for (const [pool, gpuMemory] of [
    ["gpu:0", { freeBytes, requiredBytes: needBytes }],
    ["system", undefined],
    ["unified", undefined],
  ] as const) {
    const f = await fixture([
      { id: MODEL_ID, state: "idle", recommended: true, fits_now: true },
    ]);
    const first = await prepareLocalModels(f.instance, f.options, {
      runLocalModelsDaemon: f.call,
    });
    const planId = (
      first?.details as { localModelsPlan: LocalModelsPlanSummary }
    ).localModelsPlan.planId;
    const original = f.call.getMockImplementation()!;
    f.call.mockImplementation(async (...a) => {
      if (a[1][1] !== "prepare") return original(...a);
      const gpu =
        pool === "gpu:0" ? { freeBytes, requiredBytes: needBytes } : undefined;
      const line = JSON.stringify({
        schema: "linger.localmodels-prepare/v1",
        event: "error",
        code: "LOAD_NO_ROOM",
        detail: "not enough free memory to load the model",
        pool,
        need_bytes: needBytes,
        free_bytes: freeBytes,
        ...(gpu ? { gpuMemory: gpu } : {}),
      });
      a[2]?.onOutput?.(`${line}\n`);
      return { code: 1, stdout: `${line}\n`, stderr: "" };
    });
    const outcome = await prepareLocalModels(
      f.instance,
      { ...f.options, localModelsApproval: planId },
      { runLocalModelsDaemon: f.call },
    );
    expect(outcome).toMatchObject({
      code: 4,
      details: {
        code: "LOCAL_MODELS_RECOVERY_REQUIRED",
        causeCode: "LOAD_NO_ROOM",
      },
    });
    expect(
      (outcome?.details as { gpuMemory?: unknown } | undefined)?.gpuMemory,
    ).toEqual(gpuMemory);
  }
});

// A `library load` that refuses for lack of room in a memory pool.
function noRoom(pool: string) {
  const line = JSON.stringify({
    schema: "localmodels.library-event/v1",
    event: "error",
    code: "LOAD_NO_ROOM",
    detail: "not enough free memory to load the model",
    pool,
    need_bytes: 6 * 1024 ** 3,
    free_bytes: Math.round(7.7 * 1024 ** 3),
  });
  return { code: 2, stdout: `${line}\n`, stderr: "" };
}

test("loads once more after a download stays idle for room, keeping a GPU refusal's counts", async () => {
  for (const [load, gpuMemory] of [
    [
      noRoom("gpu:0"),
      { freeBytes: Math.round(7.7 * 1024 ** 3), requiredBytes: 6 * 1024 ** 3 },
    ],
    [noRoom("system"), undefined],
    [noRoom("unified"), undefined],
    ["loaded", undefined],
  ] as const) {
    const f = await fixture();
    const first = await prepareLocalModels(f.instance, f.options, {
      runLocalModelsDaemon: f.call,
    });
    const planId = (
      first?.details as { localModelsPlan: LocalModelsPlanSummary }
    ).localModelsPlan.planId;
    f.call.mockImplementation(async (_executable, args, options) => {
      if (args[1] === "setup-inspect") {
        return {
          code: 0,
          stdout: JSON.stringify({
            schema: "linger.localmodels-setup-inspect/v1",
            ok: true,
            library: JSON.parse(
              libraryStatusOutput([
                {
                  id: MODEL_ID,
                  state: "absent",
                  recommended: true,
                  fits_now: true,
                },
              ]),
            ),
          }),
          stderr: "",
        };
      }
      if (load === "loaded") {
        const line = JSON.stringify({
          schema: "linger.localmodels-prepare/v1",
          event: "result",
          ok: true,
          state: "loaded",
          pi_model: PI_MODEL,
        });
        options?.onOutput?.(`${line}\n`);
        return { code: 0, stdout: `${line}\n`, stderr: "" };
      }
      const refused = load as { stdout: string };
      const parsed = JSON.parse(refused.stdout) as {
        pool?: string;
        free_bytes?: number;
        need_bytes?: number;
      };
      const line = JSON.stringify({
        schema: "linger.localmodels-prepare/v1",
        event: "error",
        code: "NO_ROOM_TO_LOAD",
        detail: "not enough free memory to load the model",
        downloaded: true,
        pool: parsed.pool,
        free_bytes: parsed.free_bytes,
        need_bytes: parsed.need_bytes,
        ...(parsed.pool === "gpu:0"
          ? {
              gpuMemory: {
                freeBytes: parsed.free_bytes,
                requiredBytes: parsed.need_bytes,
              },
            }
          : {}),
      });
      options?.onOutput?.(`${line}\n`);
      return { code: 1, stdout: `${line}\n`, stderr: "" };
    });
    const outcome = await prepareLocalModels(
      f.instance,
      { ...f.options, localModelsApproval: planId },
      { runLocalModelsDaemon: f.call },
    );
    expect(f.call.mock.calls.map(([, args]) => args[1])).toContain("prepare");
    if (load === "loaded") {
      expect(outcome).toBeUndefined();
      continue;
    }
    expect(outcome).toMatchObject({
      code: 4,
      details: {
        code: "LOCAL_MODELS_RECOVERY_REQUIRED",
        causeCode: "NO_ROOM_TO_LOAD",
      },
    });
    expect(
      (outcome?.details as { gpuMemory?: unknown } | undefined)?.gpuMemory,
    ).toEqual(gpuMemory);
  }
});

test("keeps the GPU counts of a joined load that fails for room", async () => {
  const f = await fixture([
    { id: MODEL_ID, state: "idle", recommended: true, fits_now: true },
  ]);
  const first = await prepareLocalModels(f.instance, f.options, {
    runLocalModelsDaemon: f.call,
  });
  const planId = (first?.details as { localModelsPlan: LocalModelsPlanSummary })
    .localModelsPlan.planId;
  f.call.mockImplementation(async (_executable, args, options) => {
    if (args[1] === "setup-inspect") {
      return {
        code: 0,
        stdout: JSON.stringify({
          schema: "linger.localmodels-setup-inspect/v1",
          ok: true,
          library: JSON.parse(
            libraryStatusOutput([
              {
                id: MODEL_ID,
                state: "idle",
                recommended: true,
                fits_now: true,
              },
            ]),
          ),
        }),
        stderr: "",
      };
    }
    const line = JSON.stringify({
      schema: "linger.localmodels-prepare/v1",
      event: "error",
      code: "LOAD_NO_ROOM",
      detail: "not enough free memory to load the model",
      pool: "gpu:0",
      free_bytes: 7 * 1024 ** 3,
      need_bytes: 6 * 1024 ** 3,
      gpuMemory: {
        freeBytes: 7 * 1024 ** 3,
        requiredBytes: 6 * 1024 ** 3,
      },
    });
    options?.onOutput?.(`${line}\n`);
    return { code: 1, stdout: `${line}\n`, stderr: "" };
  });
  const outcome = await prepareLocalModels(
    f.instance,
    { ...f.options, localModelsApproval: planId },
    { runLocalModelsDaemon: f.call },
  );
  expect(outcome).toMatchObject({
    details: {
      code: "LOCAL_MODELS_RECOVERY_REQUIRED",
      causeCode: "LOAD_NO_ROOM",
      gpuMemory: { freeBytes: 7 * 1024 ** 3, requiredBytes: 6 * 1024 ** 3 },
    },
  });
});

test("reports recovery required when download finishes idle with NO_ROOM_TO_LOAD", async () => {
  const f = await fixture();
  const first = await prepareLocalModels(f.instance, f.options, {
    runLocalModelsDaemon: f.call,
  });
  const planId = (first?.details as { localModelsPlan: LocalModelsPlanSummary })
    .localModelsPlan.planId;
  f.call.mockImplementation(async (_executable, args, options) => {
    if (args[1] === "setup-inspect") {
      return {
        code: 0,
        stdout: JSON.stringify({
          schema: "linger.localmodels-setup-inspect/v1",
          ok: true,
          library: JSON.parse(
            libraryStatusOutput([
              {
                id: MODEL_ID,
                state: "absent",
                recommended: true,
                fits_now: true,
              },
            ]),
          ),
        }),
        stderr: "",
      };
    }
    const line = JSON.stringify({
      schema: "linger.localmodels-prepare/v1",
      event: "error",
      code: "NO_ROOM_TO_LOAD",
      detail:
        "The local model finished downloading, but there was not enough free memory to load it right now.",
      downloaded: true,
    });
    options?.onOutput?.(`${line}\n`);
    return { code: 1, stdout: `${line}\n`, stderr: "" };
  });

  const outcome = await prepareLocalModels(
    f.instance,
    { ...f.options, localModelsApproval: planId },
    { runLocalModelsDaemon: f.call },
  );
  expect(outcome).toMatchObject({
    code: 4,
    details: {
      code: "LOCAL_MODELS_RECOVERY_REQUIRED",
      causeCode: "NO_ROOM_TO_LOAD",
    },
  });
});

test("refuses simultaneous replan and approval, and refuses approval without a saved plan", async () => {
  const f = await fixture();
  expect(
    await prepareLocalModels(
      f.instance,
      {
        ...f.options,
        localModelsReplan: true,
        localModelsApproval: "a".repeat(64),
      },
      { runLocalModelsDaemon: f.call },
    ),
  ).toMatchObject({
    code: 4,
    details: { code: "LOCAL_MODELS_RECOVERY_REQUIRED" },
  });
  expect(
    await prepareLocalModels(
      f.instance,
      { ...f.options, localModelsApproval: "a".repeat(64) },
      { runLocalModelsDaemon: f.call },
    ),
  ).toMatchObject({
    code: 4,
    details: { code: "LOCAL_MODELS_APPROVAL_REQUIRED" },
  });
  expect(f.call).not.toHaveBeenCalled();
});

test("reports STACK_PLAN_INVALID on corrupt saved plan until replanned", async () => {
  const f = await fixture();
  const root = path.join(f.home, "runtime/localmodels");
  await privateDirectory(root);
  await atomicPrivate(
    path.join(root, "plan.json"),
    JSON.stringify({
      schema: "linger.local-model-plan/v1",
      plan_id: "not-a-valid-sha256",
    }),
  );
  expect(
    await prepareLocalModels(f.instance, f.options, {
      runLocalModelsDaemon: f.call,
    }),
  ).toMatchObject({
    code: 4,
    details: {
      code: "LOCAL_MODELS_RECOVERY_REQUIRED",
      causeCode: "STACK_PLAN_INVALID",
    },
  });

  const replanned = await prepareLocalModels(
    f.instance,
    { ...f.options, localModelsReplan: true },
    { runLocalModelsDaemon: f.call },
  );
  expect(replanned).toMatchObject({
    code: 4,
    details: { code: "LOCAL_MODELS_APPROVAL_REQUIRED" },
  });
});

test("migrates legacy localmodels.stack-plan/v1 seamlessly during upgrade without STACK_PLAN_INVALID", async () => {
  const f = await fixture([
    {
      id: MODEL_ID,
      state: "idle",
      pi_model: "localmodels-lib-qwen3-6-35b-a3b/qwen3.6-35b-a3b",
    },
  ]);
  const root = path.join(f.home, "runtime/localmodels");
  await privateDirectory(root);
  await atomicPrivate(
    path.join(root, "plan.json"),
    JSON.stringify({
      schema: "localmodels.stack-plan/v1",
      plan_id: "a".repeat(64),
      llm: { model: { id: "qwen3.6-35b-a3b", quant: "UD-IQ4_XS" } },
    }),
  );

  const outcome = await prepareLocalModels(f.instance, f.options, {
    runLocalModelsDaemon: f.call,
  });
  expect(outcome).toBeUndefined();
  expect(f.call.mock.calls.map(([, args]) => args.slice(0, 3))).toEqual([
    ["localmodels", "setup-inspect", "--json"],
    ["localmodels", "prepare", "--jsonl"],
  ]);

  const migrated = JSON.parse(
    await readFile(path.join(root, "plan.json"), "utf8"),
  ) as { schema: string; model_id: string; approved: boolean };
  expect(migrated).toMatchObject({
    schema: "linger.local-model-plan/v1",
    model_id: MODEL_ID,
    approved: true,
  });
});

test("returns LOCAL_MODELS_UNAVAILABLE when no catalog model fits", async () => {
  const f = await fixture([
    {
      id: MODEL_ID,
      state: "absent",
      recommended: false,
      fits_now: false,
      availability: { downloadable: false },
    },
  ]);
  expect(
    await prepareLocalModels(f.instance, f.options, {
      runLocalModelsDaemon: f.call,
    }),
  ).toMatchObject({
    code: 4,
    details: { code: "LOCAL_MODELS_UNAVAILABLE" },
  });
});

test("falls back to a fitting catalog model when the recommended model does not fit now", async () => {
  const f = await fixture([
    {
      id: "ornith-1.5-9b:Q4_K_M",
      state: "absent",
      recommended: true,
      fits_now: false,
      availability: { downloadable: true },
    },
    {
      id: "spark-x2.6-4b-q4km:Q4_K_M",
      state: "absent",
      recommended: false,
      fits_now: true,
      availability: { downloadable: true },
    },
  ]);
  expect(
    await prepareLocalModels(f.instance, f.options, {
      runLocalModelsDaemon: f.call,
    }),
  ).toMatchObject({
    code: 4,
    details: {
      code: "LOCAL_MODELS_APPROVAL_REQUIRED",
      localModelsPlan: { llm: "spark-x2.6-4b-q4km:Q4_K_M" },
    },
  });
});

test("localModelsEnvironment derives Pi env and revision from model-source.json only in local mode", async () => {
  const f = await fixture();
  const stateDir = localmodelsStateDirectory(f.home);
  const piDir = path.join(stateDir, "pi-home", ".pi", "agent");
  await privateDirectory(stateDir);
  await privateDirectory(piDir);

  expect(await localModelsEnvironment(f.instance)).toEqual({});

  await atomicPrivate(
    path.join(stateDir, "model-source.json"),
    JSON.stringify({
      schema: "localmodels.model-source/v1",
      mode: "byok",
      runtime: "pi",
      runtime_model: "localmodels-byok/gpt-4o",
      model_label: "gpt-4o",
      gateway_url: null,
      environment: { PI_CODING_AGENT_DIR: piDir },
    }),
  );
  expect(await localModelsEnvironment(f.instance)).toEqual({});

  await atomicPrivate(
    path.join(stateDir, "model-source.json"),
    JSON.stringify({
      schema: "localmodels.model-source/v1",
      mode: "local",
      runtime: "pi",
      runtime_model: PI_MODEL,
      model_label: null,
      gateway_url: null,
      environment: { PI_CODING_AGENT_DIR: piDir },
    }),
  );
  const env1 = await localModelsEnvironment(f.instance);
  expect(env1).toEqual({
    PI_CODING_AGENT_DIR: piDir,
    LINGER_LOCAL_MODELS_REVISION: expect.stringMatching(/^[a-f0-9]{64}$/),
  });
  expect(env1.LINGER_PI_PATH).toBeUndefined();
});

test("stackProgress maps library download, verify, load, and warm events and rejects invalid input", () => {
  const base = {
    schema: "localmodels.library-event/v1",
    event: "progress",
    model: MODEL_ID,
    phase: "download",
    done: 20,
    total: 100,
  };
  expect(stackProgress({ ...base, bytes_per_second: 3 })).toEqual({
    kind: "stage",
    stage: "runtime",
    state: "running",
    message: "Downloading the local model…",
    progress: {
      completed: 20,
      total: 100,
      unit: "bytes",
      subject: "model",
      bytesPerSecond: 3,
    },
  });
  expect(stackProgress({ ...base, step: "engine" })).toEqual({
    kind: "stage",
    stage: "runtime",
    state: "running",
    message: "Downloading the inference engine…",
    progress: { completed: 20, total: 100, unit: "bytes", subject: "engine" },
  });
  expect(
    stackProgress({ ...base, phase: "verify", bytes_per_second: 5 }),
  ).toEqual({
    kind: "stage",
    stage: "runtime",
    state: "running",
    message: "Checking the local model…",
    progress: { completed: 20, total: 100, unit: "bytes", subject: "model" },
  });
  expect(stackProgress({ ...base, phase: "load", done: 3, total: 7 })).toEqual({
    kind: "stage",
    stage: "runtime",
    state: "running",
    message: "Loading the local model…",
  });
  expect(stackProgress({ ...base, phase: "warm", done: 1, total: 2 })).toEqual({
    kind: "stage",
    stage: "runtime",
    state: "running",
    message: "Warming up the local model…",
  });
  expect(stackProgress({ ...base, done: 101 })).toBeUndefined();
  expect(stackProgress({ event: "other" })).toBeUndefined();
  expect(stackProgress(null)).toBeUndefined();
});

test("helpers validate reason codes, JSON output parsing, and local-models lock contention", async () => {
  expect(reasonCodeList(["plan-invalid", "BAD_CODE", 42])).toEqual([
    "plan-invalid",
  ]);
  expect(lastJsonObject('{"a":1}\n{"b":2}')).toEqual({ b: 2 });

  const home = await mkdtemp(path.join(os.tmpdir(), "model-lock-"));
  roots.push(home);
  await mkdir(path.join(home, "runtime/localmodels"), { recursive: true });
  expect(localModelsLockFile(home)).toContain("localmodels");
  let release!: () => void;
  let held!: () => void;
  const ready = new Promise<void>((r) => (held = r));
  const first = withLocalModelsLock(home, async () => {
    held();
    await new Promise<void>((r) => (release = r));
  });
  await ready;
  await expect(
    withLocalModelsLock(home, async () => {}, {
      busyWindowMs: 20,
      busyRetryMs: 5,
    }),
  ).rejects.toMatchObject({ code: INSTANCE_BUSY });
  release();
  await first;
  await writeFile(path.join(home, "runtime/localmodels/marker"), "ok");
});

test("snapshots on-disk loaded library models in restoreByokSource during legacy BYOK migration", async () => {
  const f = await fixture();
  await writeSetupChoice(f.instance, "claude");
  const state = localmodelsStateDirectory(f.home);
  const modelsDir = path.join(state, "library", "models");
  await mkdir(modelsDir, { recursive: true });
  await writeFile(
    path.join(state, "model-source.json"),
    JSON.stringify({
      schema: "localmodels.model-source/v1",
      mode: "byok",
      runtime: "pi",
      runtime_model: "localmodels-byok/my-model",
      model_label: "my-model",
      gateway_url: "http://127.0.0.1:18480",
      environment: {},
    }),
    { mode: 0o600 },
  );
  const recordFile = path.join(modelsDir, "spark.json");
  await writeFile(
    recordFile,
    JSON.stringify({ id: "spark-x2.6-4b:Q4_K_M", state: "loaded" }),
    { mode: 0o644 },
  );
  const runDaemon = vi.fn(async () => ({ code: 0, stdout: "{}", stderr: "" }));

  const byokFailure = await restoreByokSource(f.home, f.options, {
    runDaemon,
  });
  expect(byokFailure).toBeUndefined();
  expect(runDaemon).toHaveBeenCalledWith(
    expect.arrayContaining(["apply", "--mode", "byok", "--runtime", "pi"]),
    expect.anything(),
  );
  expect(await readResumeLocalModels(f.home)).toEqual(["spark-x2.6-4b:Q4_K_M"]);
});

test("hasSavedLocalModelsPlan returns false on legacy or corrupt plan files", async () => {
  const home = await mkdtemp(path.join(os.tmpdir(), "linger-legacy-plan-"));
  roots.push(home);
  const lmDir = path.join(home, "runtime", "localmodels");
  await privateDirectory(lmDir);
  await atomicPrivate(
    path.join(lmDir, "plan.json"),
    JSON.stringify({
      schema: "localmodels.stack-plan/v1",
      plan_id: "a".repeat(64),
    }),
  );
  expect(await hasSavedLocalModelsPlan(home)).toBe(false);
});

test("prepareLocalModels extracts structured note.code on idle download and persists approval while loading", async () => {
  const home = await mkdtemp(path.join(os.tmpdir(), "linger-note-code-"));
  roots.push(home);
  const instance = {
    name: "default",
    root: path.join(home, "instances", "default"),
  } as Instance;
  await privateDirectory(instance.root);
  const events: unknown[] = [];
  const baseStatus = {
    schema: "localmodels.library-status/v1",
    host: { gpus: [{ index: 0, name: "Test GPU" }] },
    models: [
      {
        id: "qwen3-4b:Q4_K_M",
        name: "Qwen3 4B",
        state: "absent",
        pi_model: "localmodels-lib-qwen3-4b/Qwen3-4B",
        context_tokens: 32768,
        download_bytes: 1000,
        memory_bytes: 2000,
        recommended: true,
        fits_now: true,
      },
    ],
  };
  const planOutcome = await prepareLocalModels(
    instance,
    { signal: new AbortController().signal, onEvent: (e) => events.push(e) },
    {
      runLocalModelsDaemon: vi.fn(async () => ({
        code: 0,
        stdout: JSON.stringify({
          schema: "linger.localmodels-setup-inspect/v1",
          ok: true,
          library: baseStatus,
        }),
        stderr: "",
      })),
    },
  );
  const planId = (
    planOutcome?.details as { localModelsPlan?: LocalModelsPlanSummary }
  )?.localModelsPlan?.planId;
  expect(planId).toBeTruthy();

  const idleNoteOutcome = await prepareLocalModels(
    instance,
    {
      signal: new AbortController().signal,
      localModelsApproval: planId,
      onEvent: (e) => events.push(e),
    },
    {
      runLocalModelsDaemon: vi.fn(async (_executable, args, opts) => {
        if (args[1] === "setup-inspect") {
          return {
            code: 0,
            stdout: JSON.stringify({
              schema: "linger.localmodels-setup-inspect/v1",
              ok: true,
              library: baseStatus,
            }),
            stderr: "",
          };
        }
        const line = JSON.stringify({
          schema: "linger.localmodels-prepare/v1",
          event: "error",
          code: "NO_ROOM_TO_LOAD",
          detail: "not enough free memory",
          downloaded: true,
        });
        opts?.onOutput?.(`${line}\n`);
        return { code: 1, stdout: `${line}\n`, stderr: "" };
      }),
    },
  );
  expect(idleNoteOutcome?.details).toMatchObject({
    code: "LOCAL_MODELS_RECOVERY_REQUIRED",
    causeCode: "NO_ROOM_TO_LOAD",
  });
  const idleSavedPlan = JSON.parse(
    await readFile(
      path.join(home, "runtime", "localmodels", "plan.json"),
      "utf8",
    ),
  ) as { approved?: boolean };
  expect(idleSavedPlan.approved).toBe(true);

  // Approving while the model is already loading persists approved: true and
  // waits until the in-flight load reaches loaded so applyNativeSource does not
  // collide with JOB_RUNNING.
  const loadingStatus = {
    ...baseStatus,
    models: [{ ...baseStatus.models[0], state: "loading" }],
  };
  const loadedStatus = {
    ...baseStatus,
    models: [{ ...baseStatus.models[0], state: "loaded" }],
  };
  const loadingOutcome = await prepareLocalModels(
    instance,
    {
      signal: new AbortController().signal,
      localModelsApproval: planId,
      onEvent: (e) => events.push(e),
    },
    {
      runLocalModelsDaemon: vi.fn(async (_executable, args) => {
        if (args[1] === "setup-inspect") {
          return {
            code: 0,
            stdout: JSON.stringify({
              schema: "linger.localmodels-setup-inspect/v1",
              ok: true,
              library: loadingStatus,
            }),
            stderr: "",
          };
        }
        return {
          code: 0,
          stdout: `${JSON.stringify({
            schema: "linger.localmodels-prepare/v1",
            event: "result",
            ok: true,
            state: "loaded",
            pi_model: loadedStatus.models[0]?.pi_model,
          })}\n`,
          stderr: "",
        };
      }),
    },
  );
  expect(loadingOutcome).toBeUndefined();
  const savedPlan = JSON.parse(
    await readFile(
      path.join(home, "runtime", "localmodels", "plan.json"),
      "utf8",
    ),
  ) as { approved?: boolean };
  expect(savedPlan.approved).toBe(true);

  // Verify stackProgress emits load/warm events even when done/total are absent.
  expect(stackProgress({ event: "progress", phase: "load" })).toEqual({
    kind: "stage",
    stage: "runtime",
    state: "running",
    message: "Loading the local model…",
  });
  expect(stackProgress({ event: "progress", phase: "warm" })).toEqual({
    kind: "stage",
    stage: "runtime",
    state: "running",
    message: "Warming up the local model…",
  });
});

test("prepareLocalModels legacy plan adoption matches legacy localmodels-library/ runtime_model", async () => {
  const secondId = "gemma3-4b:Q4_K_M";
  const secondPiModel = "localmodels-lib-gemma3-4b/Gemma-3-4B";
  const f = await fixture([
    { id: MODEL_ID, pi_model: PI_MODEL, state: "idle" },
    { id: secondId, pi_model: secondPiModel, state: "idle" },
  ]);
  const root = path.join(f.home, "runtime", "localmodels");
  await privateDirectory(root);
  await atomicPrivate(
    path.join(root, "plan.json"),
    JSON.stringify({
      schema: "localmodels.stack-plan/v1",
      plan_id: "c".repeat(64),
    }),
  );
  const stateDir = localmodelsStateDirectory(f.home);
  await privateDirectory(stateDir);
  await atomicPrivate(
    path.join(stateDir, "model-source.json"),
    JSON.stringify({
      schema: "localmodels.model-source/v1",
      mode: "local",
      runtime: "pi",
      runtime_model: `localmodels-library/${secondPiModel}`,
      model_label: null,
      gateway_url: "http://127.0.0.1:18080",
      environment: {},
    }),
  );

  expect(
    await prepareLocalModels(f.instance, f.options, {
      runLocalModelsDaemon: f.call,
    }),
  ).toBeUndefined();
  expect(f.call.mock.calls.map(([, args]) => args.slice(0, 3))).toEqual([
    ["localmodels", "setup-inspect", "--json"],
    ["localmodels", "prepare", "--jsonl"],
  ]);
  const migrated = JSON.parse(
    await readFile(path.join(root, "plan.json"), "utf8"),
  ) as { model_id: string; approved: boolean };
  expect(migrated).toMatchObject({ model_id: secondId, approved: true });
});

test("prepareLocalModels emits a runtime stage running event before invoking localmodels prepare", async () => {
  const f = await fixture([
    { id: MODEL_ID, pi_model: PI_MODEL, state: "idle" },
  ]);
  const events: Array<{ kind: string; stage?: string; state?: string }> = [];
  const options = {
    ...f.options,
    onEvent: (event: { kind: string; stage?: string; state?: string }) => {
      events.push(event);
    },
  };
  let sawRunningBeforePrepare = false;
  const first = await prepareLocalModels(f.instance, options, {
    runLocalModelsDaemon: f.call,
  });
  const planId = (first?.details as { localModelsPlan: { planId: string } })
    .localModelsPlan.planId;

  const outcome = await prepareLocalModels(
    f.instance,
    { ...options, localModelsApproval: planId },
    {
      runLocalModelsDaemon: async (executable, args, runOptions) => {
        if (args[1] === "prepare") {
          sawRunningBeforePrepare = events.some(
            (event) =>
              event.kind === "stage" &&
              event.stage === "runtime" &&
              event.state === "running",
          );
        }
        return f.call(executable, args, runOptions);
      },
    },
  );
  expect(outcome).toBeUndefined();
  expect(sawRunningBeforePrepare).toBe(true);
});

test("prepareLocalModels selects the best free NVIDIA GPU when pool has no explicit GPU index", async () => {
  const f = await fixture([
    {
      id: MODEL_ID,
      state: "absent",
      pool: "",
      recommended: true,
      fits_now: true,
    },
  ]);
  const multiGpuCall = vi.fn(async (_executable: string, args: string[]) => {
    if (args[1] === "setup-inspect") {
      return {
        code: 0,
        stdout: JSON.stringify({
          schema: "linger.localmodels-setup-inspect/v1",
          ok: true,
          library: JSON.parse(
            libraryStatusOutput(
              [
                {
                  id: MODEL_ID,
                  state: "absent",
                  pool: "",
                  recommended: true,
                  fits_now: true,
                },
              ],
              [
                {
                  index: 0,
                  name: "Intel(R) UHD Graphics 770",
                  total_bytes: 2_000_000_000,
                  free_bytes: 2_000_000_000,
                },
                {
                  index: 1,
                  name: "NVIDIA GeForce RTX 4090",
                  total_bytes: 24_000_000_000,
                  free_bytes: 2_000_000_000,
                },
                {
                  index: 2,
                  name: "NVIDIA GeForce RTX 4090",
                  total_bytes: 24_000_000_000,
                  free_bytes: 23_000_000_000,
                },
              ],
            ),
          ),
        }),
        stderr: "",
      };
    }
    return { code: 1, stdout: "", stderr: "unexpected command" };
  });

  const outcome = await prepareLocalModels(f.instance, f.options, {
    runLocalModelsDaemon: multiGpuCall,
  });
  expect(
    (outcome?.details as { localModelsPlan: LocalModelsPlanSummary })
      .localModelsPlan,
  ).toMatchObject({
    gpuIndex: 2,
    gpuName: "NVIDIA GeForce RTX 4090",
  });
});
