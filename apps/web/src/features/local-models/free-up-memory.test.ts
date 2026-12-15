import { describe, expect, it } from "vitest";

import {
  collectExternalMemoryApps,
  memoryTarget,
  memoryTargetFreeBytes,
  plannerSnapshot,
} from "./local-models-rules";
import {
  gb,
  gpuPool,
  labView,
  localModel,
  memoryPool,
} from "./local-models-test-support";

describe("Free up memory", () => {
  it("deduplicates RAM and VRAM while crediting only the target pool", () => {
    const app = {
      app_id: "app_0000000000000001",
      name: "Browser",
      ram_bytes: gb(2),
      vram_bytes: gb(0.5),
      process_count: 4,
      can_close: true,
    };
    const view = labView({
      pools: [
        {
          ...gpuPool(0, 12),
          external_holders: [
            { ...app, bytes: app.vram_bytes },
            { name: "Overlay", bytes: 64 * 1024 ** 2 },
            { name: "Tiny GPU", bytes: 64 * 1024 ** 2 - 1 },
          ],
        },
        {
          ...memoryPool("system", 32),
          external_holders: [
            { ...app, bytes: app.ram_bytes },
            { name: "Editor", bytes: 256 * 1024 ** 2 },
            { name: "Tiny RAM", bytes: 256 * 1024 ** 2 - 1 },
          ],
        },
      ],
    });
    const apps = collectExternalMemoryApps(view);
    expect(apps.map((app) => app.name)).toEqual([
      "Browser",
      "Editor",
      "Overlay",
    ]);
    expect(apps[0]).toMatchObject({
      bytes: gb(2.5),
      processCount: 4,
      canClose: true,
    });
    expect(collectExternalMemoryApps(view, "gpu:0")[0]?.bytes).toBe(gb(0.5));
    expect(collectExternalMemoryApps(view, "system")[0]?.bytes).toBe(gb(2));
  });

  it("keeps only the ten largest apps on unified memory", () => {
    const view = labView({
      pools: [
        {
          ...memoryPool("unified", 64),
          external_holders: Array.from({ length: 12 }, (_, i) => ({
            name: String(i),
            bytes: gb(i + 1),
          })),
        },
      ],
    });
    expect(collectExternalMemoryApps(view).map((app) => app.name)).toEqual([
      "11",
      "10",
      "9",
      "8",
      "7",
      "6",
      "5",
      "4",
      "3",
      "2",
    ]);
  });

  it("keeps the refusal until a later planner reading, including on legacy Computers", () => {
    const model = localModel({ id: "small", name: "Small" });
    const view = labView({
      pools: [gpuPool(0, 11)],
      snapshot_id: "a".repeat(32),
    });
    const refusal = { pool: "gpu:0", needBytes: gb(10), freeBytes: gb(4) };
    const target = memoryTarget(view, model, {
      ...refusal,
      snapshot: plannerSnapshot(view),
    });
    const later = "2026-11-13T10:00:05.000Z";
    expect(target.haveBytes).toBe(gb(4));
    expect(memoryTargetFreeBytes({ ...view, observed_at: later }, target)).toBe(
      gb(4),
    );
    expect(
      memoryTargetFreeBytes(
        {
          ...view,
          snapshot_id: "b".repeat(32),
          observed_at: "2026-11-13T09:59:59.000Z",
        },
        target,
      ),
    ).toBe(gb(4));
    expect(
      memoryTargetFreeBytes({ ...view, snapshot_id: "c".repeat(32) }, target),
    ).toBe(gb(11));

    const legacy = { ...view, snapshot_id: undefined };
    const legacyTarget = memoryTarget(legacy, model, {
      ...refusal,
      snapshot: plannerSnapshot(legacy),
    });
    expect(legacyTarget.haveBytes).toBe(gb(4));
    expect(
      memoryTargetFreeBytes({ ...legacy, observed_at: later }, legacyTarget),
    ).toBe(gb(11));
  });

  it("uses live capacity from the requested pool and falls back to the refusal when absent", () => {
    const model = localModel({
      id: "small",
      name: "Small",
      pool: "gpu:0",
      availability: {
        downloadable: true,
        reason: {
          code: "MEMORY_INSUFFICIENT",
          memory_kind: "ram",
          have_bytes: gb(1),
          need_bytes: gb(5),
        },
      },
    });
    const view = labView({
      pools: [memoryPool("system", 12), gpuPool(0, 16), gpuPool(1, 8)],
    });
    expect(memoryTarget(view, model)).toMatchObject({
      haveBytes: gb(12),
      needBytes: gb(5),
      poolId: "system",
    });
    expect(
      memoryTarget(
        view,
        model,
        { pool: "gpu:1", freeBytes: 0, needBytes: gb(3) },
        true,
      ),
    ).toMatchObject({
      haveBytes: gb(8),
      needBytes: gb(3),
      poolId: "gpu:1",
      switchSource: true,
    });
    expect(
      memoryTarget(view, model, { pool: "gpu:2", freeBytes: gb(2) }),
    ).toMatchObject({
      haveBytes: gb(2),
      poolId: "gpu:2",
    });
  });
});
