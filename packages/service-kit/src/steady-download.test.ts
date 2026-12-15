import { describe, expect, it } from "vitest";

import { applySteadyDownload, steadyModelDownload } from "./steady-download.js";

const MB = 1024 * 1024;
const TOTAL = 1000 * MB;

describe("steadyModelDownload", () => {
  it("guards smaller-total single-file download payloads from regressing done_bytes", () => {
    const start = steadyModelDownload(null, "downloading", {
      bytes_per_second: 20 * MB,
      done_bytes: 100 * MB,
      source: "modelscope",
      step: "download",
      total_bytes: TOTAL,
    });
    expect(start?.percent).toBe(10);

    // Single-file download event with higher ratio (15/20 = 75% > 10%) but fewer done bytes (15 MB < 100 MB).
    const singleFile = steadyModelDownload(start, "downloading", {
      bytes_per_second: 15 * MB,
      done_bytes: 15 * MB,
      source: "modelscope",
      step: "download",
      total_bytes: 20 * MB,
    });
    expect(singleFile).toEqual({
      bytesPerSecond: 15 * MB,
      doneBytes: 100 * MB,
      percent: 10,
      source: "modelscope",
      totalBytes: TOTAL,
      verifying: false,
    });

    // Next cumulative event advances cleanly without bouncing down from 75%/100% to 12%.
    const next = steadyModelDownload(singleFile, "downloading", {
      bytes_per_second: 25 * MB,
      done_bytes: 120 * MB,
      source: "modelscope",
      step: "download",
      total_bytes: TOTAL,
    });
    expect(next?.doneBytes).toBe(120 * MB);
    expect(next?.totalBytes).toBe(TOTAL);
    expect(next?.percent).toBe(12);
  });

  it("does not latch a 0-byte huggingface placeholder over a resolved modelscope verify tick", () => {
    const initial = steadyModelDownload(null, "downloading", {
      bytes_per_second: 0,
      done_bytes: 0,
      source: "huggingface",
      step: "download",
      total_bytes: TOTAL,
    });
    expect(initial?.source).toBeUndefined();
    expect(
      applySteadyDownload(
        {
          bytes_per_second: 0,
          done_bytes: 0,
          source: "huggingface",
          step: "download",
          total_bytes: TOTAL,
        },
        initial,
      )?.source,
    ).toBeUndefined();

    // Small first file finishes inside throttle window and emits verify from modelscope.
    const verified = steadyModelDownload(initial, "downloading", {
      bytes_per_second: 0,
      done_bytes: 500 * 1024,
      source: "modelscope",
      step: "verify",
      total_bytes: TOTAL,
    });
    expect(verified?.source).toBe("modelscope");
    expect(verified?.verifying).toBe(true);

    // Subsequent legacy verify tick flashing default huggingface still holds modelscope.
    const legacyVerify = steadyModelDownload(verified, "downloading", {
      bytes_per_second: 0,
      done_bytes: 500 * 1024,
      source: "huggingface",
      step: "verify",
      total_bytes: TOTAL,
    });
    expect(legacyVerify?.source).toBe("modelscope");
  });

  it("handles unknown-total verify as 100% and keeps final verify sticky across hash restarts", () => {
    const unknownVerify = steadyModelDownload(null, "downloading", {
      bytes_per_second: 0,
      done_bytes: 0,
      source: "modelscope",
      step: "verify",
      total_bytes: 0,
    });
    expect(unknownVerify?.percent).toBe(100);
    expect(unknownVerify?.source).toBe("modelscope");

    const finalVerify = steadyModelDownload(null, "downloading", {
      bytes_per_second: 0,
      done_bytes: TOTAL,
      source: "modelscope",
      step: "verify",
      total_bytes: TOTAL,
    });
    const hashRestart = steadyModelDownload(finalVerify, "downloading", {
      bytes_per_second: 0,
      done_bytes: 8 * MB,
      source: "huggingface",
      step: "download",
      total_bytes: TOTAL,
    });
    expect(hashRestart).toEqual({
      bytesPerSecond: 0,
      doneBytes: TOTAL,
      percent: 100,
      source: "modelscope",
      totalBytes: TOTAL,
      verifying: true,
    });
  });

  it("smooths transient 0 B/s ticks during grace window and surfaces stalls after grace elapses", () => {
    const active = steadyModelDownload(
      null,
      "downloading",
      {
        bytes_per_second: 45 * MB,
        done_bytes: 970 * MB,
        source: "modelscope",
        step: "download",
        total_bytes: TOTAL,
      },
      { nowMs: 1_000, stallGraceMs: 7_000 },
    );
    expect(active).toMatchObject({
      bytesPerSecond: 45 * MB,
      percent: 97,
    });

    // Within 7s grace window: speed stays smoothed.
    const dipping = steadyModelDownload(
      active,
      "downloading",
      {
        bytes_per_second: 0,
        done_bytes: 970 * MB,
        source: "modelscope",
        step: "download",
        total_bytes: TOTAL,
      },
      { nowMs: 5_000, stallGraceMs: 7_000 },
    );
    expect(dipping).toMatchObject({
      bytesPerSecond: 45 * MB,
    });

    // Past 7s grace window with unchanged bytes: surfaces 0 B/s.
    const stalled = steadyModelDownload(
      dipping,
      "downloading",
      {
        bytes_per_second: 0,
        done_bytes: 970 * MB,
        source: "modelscope",
        step: "download",
        total_bytes: TOTAL,
      },
      { nowMs: 8_000, stallGraceMs: 7_000 },
    );
    expect(stalled).toMatchObject({
      bytesPerSecond: 0,
      percent: 97,
      source: "modelscope",
    });

    // Recovery resumes live speed.
    const recovered = steadyModelDownload(
      stalled,
      "downloading",
      {
        bytes_per_second: 22 * MB,
        done_bytes: 980 * MB,
        source: "modelscope",
        step: "download",
        total_bytes: TOTAL,
      },
      { nowMs: 11_000, stallGraceMs: 7_000 },
    );
    expect(recovered).toMatchObject({
      bytesPerSecond: 22 * MB,
      percent: 98,
    });
  });

  it("surfaces post-grace daemon stall snapshots immediately without injecting 0 for omitted speed", () => {
    const active = steadyModelDownload(null, "downloading", {
      bytes_per_second: 45 * MB,
      done_bytes: 970 * MB,
      source: "modelscope",
      step: "download",
      total_bytes: TOTAL,
    });
    const stalled = steadyModelDownload(active, "downloading", {
      bytes_per_second: 0,
      done_bytes: 970 * MB,
      source: "modelscope",
      step: "download",
      total_bytes: TOTAL,
    });
    expect(stalled?.bytesPerSecond).toBe(0);

    // Omitted bytes_per_second (older daemon) never injects 0.
    const legacyInput: {
      bytes_per_second?: number;
      done_bytes: number;
      step: "download";
      total_bytes: number;
    } = {
      done_bytes: 320 * MB,
      step: "download",
      total_bytes: TOTAL,
    };
    const legacy = steadyModelDownload(null, "downloading", legacyInput);
    expect(legacy?.bytesPerSecond).toBe(0);
    expect(
      applySteadyDownload(legacyInput, legacy)?.bytes_per_second,
    ).toBeUndefined();
  });

  it("caps active downloading percentage at 99% until all bytes arrive", () => {
    const almostDone = steadyModelDownload(null, "downloading", {
      bytes_per_second: 10 * MB,
      done_bytes: 997 * MB,
      source: "modelscope",
      step: "download",
      total_bytes: TOTAL,
    });
    expect(almostDone?.percent).toBe(99);

    const complete = steadyModelDownload(almostDone, "downloading", {
      bytes_per_second: 10 * MB,
      done_bytes: TOTAL,
      source: "modelscope",
      step: "download",
      total_bytes: TOTAL,
    });
    expect(complete?.percent).toBe(100);
  });

  it("exits final verify on active retry download and surfaces subsequent stall while keeping legacy 0 B/s hash restart sticky", () => {
    const downloading = steadyModelDownload(
      null,
      "downloading",
      {
        bytes_per_second: 20 * MB,
        done_bytes: TOTAL,
        source: "modelscope",
        step: "download",
        total_bytes: TOTAL,
      },
      { nowMs: 1_000, stallGraceMs: 7_000 },
    );
    const finalVerify = steadyModelDownload(
      downloading,
      "downloading",
      {
        bytes_per_second: 0,
        done_bytes: TOTAL,
        source: "modelscope",
        step: "verify",
        total_bytes: TOTAL,
      },
      { nowMs: 2_000, stallGraceMs: 7_000 },
    );
    expect(finalVerify).toMatchObject({
      bytesPerSecond: 0,
      doneBytes: TOTAL,
      percent: 100,
      verifying: true,
    });

    // Legacy hash restart with step="download" and 0 B/s stays sticky in verify.
    const legacyHashRestart = steadyModelDownload(
      finalVerify,
      "downloading",
      {
        bytes_per_second: 0,
        done_bytes: 120 * MB,
        source: "modelscope",
        step: "download",
        total_bytes: TOTAL,
      },
      { nowMs: 3_000, stallGraceMs: 7_000 },
    );
    expect(legacyHashRestart).toMatchObject({
      bytesPerSecond: 0,
      doneBytes: TOTAL,
      verifying: true,
    });

    // Active checksum-mismatch retry with bytes_per_second > 0 exits verify.
    const retryActive = steadyModelDownload(
      finalVerify,
      "downloading",
      {
        bytes_per_second: 15 * MB,
        done_bytes: 200 * MB,
        source: "modelscope",
        step: "download",
        total_bytes: TOTAL,
      },
      { nowMs: 3_000, stallGraceMs: 7_000 },
    );
    expect(retryActive).toMatchObject({
      bytesPerSecond: 15 * MB,
      doneBytes: TOTAL,
      source: "modelscope",
      verifying: false,
    });

    // Brief 0 B/s dip inside the 7s grace window smooths the retry speed.
    const retryDip = steadyModelDownload(
      retryActive,
      "downloading",
      {
        bytes_per_second: 0,
        done_bytes: 200 * MB,
        source: "modelscope",
        step: "download",
        total_bytes: TOTAL,
      },
      { nowMs: 6_000, stallGraceMs: 7_000 },
    );
    expect(retryDip).toMatchObject({
      bytesPerSecond: 15 * MB,
      verifying: false,
    });

    // Once 7s elapse without progress, the retry stall surfaces as 0 B/s.
    const retryStalled = steadyModelDownload(
      retryDip,
      "downloading",
      {
        bytes_per_second: 0,
        done_bytes: 200 * MB,
        source: "modelscope",
        step: "download",
        total_bytes: TOTAL,
      },
      { nowMs: 10_000, stallGraceMs: 7_000 },
    );
    expect(retryStalled).toMatchObject({
      bytesPerSecond: 0,
      verifying: false,
    });
  });
});
