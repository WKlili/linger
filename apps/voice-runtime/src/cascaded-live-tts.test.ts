import { afterEach, describe, expect, it, vi } from "vitest";
import { CascadedTtsPlayer } from "./cascaded-live-tts.js";
import {
  createLocalTtsStreamer,
  type LocalTTSSynthesizeFn,
  type LocalTTSSynthesizeStreamFn,
} from "./local-tts.js";
import { VoiceFailure } from "./voice-failure.js";

const text = "a".repeat(119);
function setup(
  synthesizeStream: LocalTTSSynthesizeStreamFn,
  synthesize: LocalTTSSynthesizeFn = vi.fn(),
) {
  const player = new CascadedTtsPlayer("session", "connection", {
    modelId: "moss-tts-nano-100m",
    synthesizeStream,
    synthesize,
  });
  const turnState = player.createTurnState({
    turnId: "turn_1",
    update: false,
    basePlaybackOffsetMs: 0,
    spokenLedger: [],
  });
  const signal = new AbortController();
  const params = {
    turnState,
    signal: signal.signal,
    pendingClauses: [{ index: 0, text, pauseAfterMs: 0 }],
    isLlmFinished: () => true,
    isActive: () => true,
    waitForClause: async () => {},
    onAudioStarted: vi.fn(),
    onTextDelta: vi.fn(),
    onAudioDelta: vi.fn(),
    onProviderError: vi.fn(),
  };
  return {
    player,
    turnState,
    params,
    signal,
    run: () => player.consumeClauses(params),
  };
}

function chunk(ms: number, amplitude = 0) {
  return { pcm: new Int16Array(ms * 24).fill(amplitude), sampleRate: 24000 };
}

afterEach(() => vi.useRealTimers());

describe("MOSS playout", () => {
  it("preserves normal-rate audio when the engine ignores a faster speed", async () => {
    const t = setup(async function* () {
      yield chunk(9000, 2000);
      yield chunk(200, 3500);
    });
    t.player.setSpeed(2);
    await t.run();
    expect(t.params.onAudioDelta.mock.calls.at(-1)?.[0].at(-1)).toBe(3500);
    expect(t.turnState.incomplete).toBe(false);
    expect(t.turnState.spokenLedger).toHaveLength(1);
  });

  it.each([2150, 2850, 2860])(
    "bounds quiet after %i ms and continues without replay",
    async (ms) => {
      let quiet = 0;
      const requests: string[] = [];
      const t = setup(async function* (input) {
        requests.push(input.text);
        if (requests.length === 1) {
          yield chunk(ms, 2000);
          while (!input.signal.aborted && quiet < 17000) {
            quiet += 80;
            yield chunk(80);
          }
        } else yield chunk(240, 3000);
      });
      t.params.pendingClauses.push({
        index: 1,
        text: "Next.",
        pauseAfterMs: 0,
      });
      await t.run();
      expect(quiet).toBe(ms < 2856 ? 3520 : 2560);
      expect(requests).toEqual([text, "Next."]);
      expect(t.params.onAudioStarted).toHaveBeenCalledOnce();
      expect(t.params.onTextDelta).toHaveBeenCalledTimes(2);
      expect(t.turnState.spokenLedger.map((entry) => entry.text)).toEqual([
        "Next.",
      ]);
      expect(t.turnState.incomplete).toBe(true);
      expect(t.params.onProviderError).not.toHaveBeenCalled();
    },
  );

  it("plays a second sentence after a generated pause without replaying its opening", async () => {
    const original = "Window closed. The music continues.";
    const spoken: string[] = [];
    const t = setup(async function* (input) {
      spoken.push(input.text);
      yield chunk(2200, 2000);
      yield chunk(4650);
      yield chunk(1650, 3500);
    });
    t.params.pendingClauses[0]!.text = original;
    await t.run();
    expect(spoken).toEqual([original]);
    expect(t.params.onAudioDelta.mock.calls.at(-1)?.[0].at(-1)).toBe(3500);
    expect(t.turnState.playedCursorMs).toBeLessThan(4600);
    expect(t.turnState.incomplete).toBe(false);
    expect(t.turnState.spokenLedger.map((entry) => entry.text)).toEqual([
      original,
    ]);
    expect(t.params.onTextDelta).toHaveBeenCalledExactlyOnceWith(original);
  });

  it("replaces a stalled take while earlier speech plays, emitting each caption once", async () => {
    let calls = 0;
    const t = setup(async function* () {
      calls++;
      if (calls === 1) {
        yield chunk(8400, 2000);
      } else if (calls === 2) {
        yield chunk(2360, 5000);
        yield chunk(4000);
      } else {
        yield chunk(7200, 3000);
      }
    });
    const next = "b".repeat(119);
    t.params.pendingClauses.push({ index: 1, text: next, pauseAfterMs: 0 });
    await t.run();
    expect(calls).toBe(3);
    expect(t.params.onTextDelta.mock.calls).toEqual([[text], [" " + next]]);
    expect(
      t.params.onAudioDelta.mock.calls.some(([p]) => p.includes(5000)),
    ).toBe(false);
    expect(t.turnState.spokenLedger.map((entry) => entry.text)).toEqual([
      text,
      next,
    ]);
    expect(t.turnState.incomplete).toBe(false);
  });

  it("releases a slow take before playout runs dry and never repeats audible words", async () => {
    vi.useFakeTimers();
    let calls = 0;
    const t = setup(async function* () {
      calls++;
      if (calls === 1) {
        yield chunk(2000, 2000);
        return;
      }
      yield chunk(400, 3000);
      await new Promise((resolve) => setTimeout(resolve, 2500));
      yield chunk(4000);
    });
    t.params.pendingClauses.push({ index: 1, text, pauseAfterMs: 0 });
    const run = t.run();
    await vi.advanceTimersByTimeAsync(50);
    expect(t.params.onTextDelta).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(1900);
    expect(t.params.onTextDelta).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(550);
    await run;
    expect(calls).toBe(2);
    expect(t.turnState.incomplete).toBe(true);
  });

  it("discards staged audio and its caption on barge-in", async () => {
    vi.useFakeTimers();
    let calls = 0;
    const t = setup(async function* ({ signal }) {
      if (++calls === 1) {
        yield chunk(5000, 2000);
        return;
      }
      yield chunk(500, 3200);
      await new Promise<void>((resolve) =>
        signal.addEventListener("abort", () => resolve(), { once: true }),
      );
    });
    t.params.pendingClauses.push({ index: 1, text, pauseAfterMs: 0 });
    const run = t.run();
    await vi.advanceTimersByTimeAsync(100);
    t.signal.abort();
    await run;
    expect(vi.getTimerCount()).toBe(0);
    expect(t.params.onTextDelta).toHaveBeenCalledOnce();
    expect(
      t.params.onAudioDelta.mock.calls.some(([p]) => p.includes(3200)),
    ).toBe(false);
    expect(calls).toBe(2);
  });

  it("keeps a bounded stop for endless quiet in a packed request", async () => {
    let quiet = 0;
    const t = setup(async function* ({ signal }) {
      yield chunk(2000, 2000);
      while (!signal.aborted && quiet < 12000) {
        quiet += 80;
        yield chunk(80);
      }
    });
    t.params.pendingClauses[0]!.text = "Part one. Part two.";
    await t.run();
    expect(quiet).toBe(6000);
    expect(t.turnState.incomplete).toBe(true);
    expect(t.turnState.spokenLedger).toEqual([]);
  });

  it("keeps the first word after several seconds of quickly generated quiet", async () => {
    let requests = 0;
    const t = setup(async function* ({ signal }) {
      requests++;
      yield chunk(3890);
      if (!signal.aborted) yield chunk(300, 2500);
    });
    t.params.pendingClauses[0]!.text = "A quiet start. A second thought.";
    await t.run();
    expect(requests).toBe(1);
    expect(t.params.onAudioStarted).toHaveBeenCalledOnce();
    expect(t.turnState.incomplete).toBe(false);
  });

  it("preserves resumed speech just below the continuous silence limit", async () => {
    const t = setup(async function* () {
      yield chunk(310, 2000);
      yield chunk(1590);
      yield chunk(670, 2000);
      yield chunk(3440);
      yield chunk(1200, 3500);
    });
    await t.run();
    expect(t.params.onAudioDelta.mock.calls.at(-1)?.[0].at(-1)).toBe(3500);
    expect(t.turnState.incomplete).toBe(false);
    expect(t.turnState.spokenLedger).toHaveLength(1);
  });

  it("does not wake playback with a partial frame of trimmed silence", async () => {
    const t = setup(async function* () {
      yield chunk(2160, 2000);
      yield chunk(6000);
    });
    await t.run();
    expect(
      t.params.onAudioDelta.mock.calls.every(([pcm]) => pcm.length === 480),
    ).toBe(true);
    expect(t.turnState.playedCursorMs).toBe(
      t.params.onAudioDelta.mock.calls.length * 20,
    );
    expect(t.turnState.playedCursorMs).toBe(2740);
  });

  it("does not retry or advance after barge-in while waiting for speech", async () => {
    vi.useFakeTimers();
    let calls = 0;
    const t = setup(async function* ({ signal }) {
      calls++;
      yield chunk(100);
      await new Promise<void>((resolve) =>
        signal.addEventListener("abort", () => resolve(), { once: true }),
      );
    });
    t.params.pendingClauses.push({ index: 1, text: "Next.", pauseAfterMs: 0 });
    const done = t.run();
    await vi.advanceTimersByTimeAsync(50);
    t.signal.abort();
    await done;
    expect(calls).toBe(1);
    expect(t.params.onTextDelta).not.toHaveBeenCalled();
    expect(t.params.onProviderError).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("does not publish a silent stream as speech, even after a bounded retry", async () => {
    let calls = 0;
    const t = setup(async function* () {
      calls++;
      yield chunk(5000);
    });
    await t.run();
    expect(calls).toBe(2);
    expect(t.params.onTextDelta).not.toHaveBeenCalled();
    expect(t.params.onAudioStarted).not.toHaveBeenCalled();
    expect(t.params.onAudioDelta).not.toHaveBeenCalled();
    expect(t.turnState.spokenLedger).toEqual([]);
    expect(t.turnState.incomplete).toBe(true);
  });

  it("recovers a relay empty-audio error before any samples arrive", async () => {
    let calls = 0;
    const t = setup(async function* () {
      if (++calls === 1)
        throw new VoiceFailure("local_tts_empty_audio", "Empty");
      yield chunk(240, 2000);
    });
    await t.run();
    expect(calls).toBe(2);
    expect(t.params.onProviderError).not.toHaveBeenCalled();
    expect(t.turnState.spokenLedger).toHaveLength(1);
    expect(t.turnState.incomplete).toBe(false);
  });

  it("retries an unheard clause once, without duplicating text or retaining a stalled decoder", async () => {
    const ids: Array<string | undefined> = [];
    const t = setup(async function* ({ contextId }) {
      ids.push(contextId);
      yield ids.length === 1 ? chunk(4100) : chunk(300, 2000);
    });
    await t.run();
    expect(ids).toHaveLength(2);
    expect(ids[0]).toBeTruthy();
    expect(ids[1]).toBeTruthy();
    expect(ids[1]).not.toBe(ids[0]);
    expect(t.params.onTextDelta).toHaveBeenCalledOnce();
    expect(t.turnState.spokenLedger).toHaveLength(1);
    expect(t.turnState.incomplete).toBe(false);
  });

  it("does not reset the stall deadline on occasional silent samples", async () => {
    vi.useFakeTimers();
    const t = setup(async function* ({ signal }) {
      yield chunk(180, 2000);
      for (let i = 0; i < 10 && !signal.aborted; i++) {
        await new Promise((resolve) => setTimeout(resolve, 1000));
        yield chunk(20);
      }
    });
    const done = t.run();
    await vi.advanceTimersByTimeAsync(4100);
    expect(t.turnState.incomplete).toBe(true);
    await done;
    expect(vi.getTimerCount()).toBe(0);
  });

  it("allows a cold start but releases a stalled first request without retry", async () => {
    vi.useFakeTimers();
    let attempts = 0;
    const t = setup(async function* ({ signal }) {
      attempts++;
      await new Promise<void>((resolve) =>
        signal.addEventListener("abort", () => resolve(), { once: true }),
      );
      if (!signal.aborted) yield chunk(80, 1800);
    });
    t.params.pendingClauses.push(
      { index: 1, text, pauseAfterMs: 0 },
      { index: 2, text, pauseAfterMs: 0 },
    );
    const done = t.run();
    await vi.advanceTimersByTimeAsync(19999);
    expect(t.turnState.incomplete).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await done;
    expect(t.turnState.incomplete).toBe(true);
    expect(attempts).toBe(1);
    expect(t.params.onAudioDelta).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("refreshes the deadline on new speech but not silence", async () => {
    vi.useFakeTimers();
    const t = setup(async function* ({ signal }) {
      yield chunk(240, 2000);
      await new Promise((resolve) => setTimeout(resolve, 3000));
      yield chunk(240, 2000);
      await new Promise((resolve) => setTimeout(resolve, 2000));
      yield chunk(80);
      await new Promise<void>((resolve) =>
        signal.addEventListener("abort", () => resolve(), { once: true }),
      );
    });
    const done = t.run();
    await vi.advanceTimersByTimeAsync(6999);
    expect(t.turnState.incomplete).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await done;
    expect(t.turnState.incomplete).toBe(true);
    expect(t.turnState.spokenLedger).toHaveLength(0);
  });

  it("bounds a stream that stops delivering samples and leaves no running timer", async () => {
    vi.useFakeTimers();
    const t = setup(async function* ({ signal }) {
      yield chunk(240, 2000);
      await new Promise<void>((resolve) =>
        signal.addEventListener("abort", () => resolve(), { once: true }),
      );
    });
    const done = t.run();
    await vi.advanceTimersByTimeAsync(4100);
    await done;
    expect(t.turnState.incomplete).toBe(true);
    expect(t.turnState.spokenLedger).toHaveLength(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("recovers an empty synthesis response from the local relay", async () => {
    let calls = 0;
    const t = setup(
      createLocalTtsStreamer(
        {
          url: "http://127.0.0.1:4319",
          token: "fixture",
          tenantId: "tenant",
          ownerActorId: "owner",
          computerId: "computer",
        },
        {
          fetchImpl: async () =>
            ++calls === 1
              ? Response.json(
                  { error: { code: "SYNTHESIZE_EMPTY_AUDIO" } },
                  { status: 502 },
                )
              : new Response(chunk(260, 2200).pcm.buffer, {
                  headers: { "x-audio-sample-rate": "24000" },
                }),
        },
      ),
    );
    await t.run();
    expect(calls).toBe(2);
    expect(t.params.onAudioStarted).toHaveBeenCalledOnce();
    expect(t.params.onTextDelta).toHaveBeenCalledExactlyOnceWith(text);
    expect(t.params.onProviderError).not.toHaveBeenCalled();
    expect(t.turnState.incomplete).toBe(false);
  });

  it("keeps the end of a normal clause that fits without startup padding", async () => {
    const t = setup(async function* () {
      yield chunk(2600, 2200);
      yield chunk(120, 3400);
    });
    t.params.pendingClauses[0]!.text = "hello";
    await t.run();
    expect(t.params.onAudioDelta.mock.calls.at(-1)?.[0].at(-1)).toBe(3400);
    expect(t.turnState.playedCursorMs).toBe(2820);
    expect(t.turnState.incomplete).toBe(false);
  });

  it("keeps the normal whole-request timeout after an unsupported stream", async () => {
    vi.useFakeTimers();
    let attempts = 0;
    const t = setup(
      async function* () {
        if (++attempts === 1) yield chunk(400, 2100);
        else throw new VoiceFailure("local_tts_http_501", "Unsupported");
      },
      async () => {
        await new Promise((resolve) => setTimeout(resolve, 5100));
        return chunk(380, 2600);
      },
    );
    t.params.pendingClauses.push({ index: 1, text, pauseAfterMs: 0 });
    const done = t.run();
    await vi.advanceTimersByTimeAsync(5200);
    await done;
    expect(attempts).toBe(2);
    expect(t.turnState.spokenLedger).toHaveLength(2);
    expect(t.turnState.incomplete).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("does not resynthesize the full clause after the stream delivered speech", async () => {
    const whole = vi.fn(async () => chunk(380, 2600));
    const t = setup(async function* () {
      yield chunk(400, 2100);
      throw new VoiceFailure("local_tts_http_501", "Unsupported");
    }, whole);
    await t.run();
    expect(whole).not.toHaveBeenCalled();
    expect(t.params.onTextDelta).toHaveBeenCalledOnce();
    expect(t.params.onProviderError).toHaveBeenCalledOnce();
    expect(t.turnState.incomplete).toBe(true);
  });

  it("preserves the staged prefix when a replacement is empty", async () => {
    let calls = 0;
    const t = setup(async function* () {
      if (++calls === 1) yield chunk(5100, 2100);
      else if (calls === 2) {
        yield chunk(680, 3300);
        yield chunk(5100);
      }
    });
    t.params.pendingClauses.push({
      index: 1,
      text: "b".repeat(130),
      pauseAfterMs: 0,
    });
    await t.run();
    expect(calls).toBe(3);
    expect(t.params.onTextDelta).toHaveBeenCalledTimes(2);
    expect(
      t.params.onAudioDelta.mock.calls.some(([pcm]) => pcm.includes(3300)),
    ).toBe(true);
    expect(t.turnState.spokenLedger).toHaveLength(1);
    expect(t.turnState.incomplete).toBe(true);
  });

  it("stops a slow silent prefix on the short limit", async () => {
    vi.useFakeTimers();
    let calls = 0;
    const t = setup(async function* () {
      if (++calls === 1) {
        yield chunk(3000);
        await new Promise((resolve) => setTimeout(resolve, 1600));
        yield chunk(600);
      }
      yield chunk(440, 2500);
    });
    const done = t.run();
    await vi.advanceTimersByTimeAsync(1600);
    await done;
    expect(calls).toBe(2);
    expect(t.params.onAudioStarted).toHaveBeenCalledOnce();
    expect(t.turnState.incomplete).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(["quiet", "short", "fallback"])(
    "releases the backup before playout drains on a %s replacement",
    async (kind) => {
      vi.useFakeTimers();
      let calls = 0;
      const t = setup(
        async function* ({ signal }) {
          if (++calls === 1) yield chunk(2000, 2100);
          else if (calls === 2) {
            yield chunk(280, 4200);
            yield chunk(5000);
          } else {
            if (kind === "fallback")
              throw new VoiceFailure("local_tts_http_501", "Unsupported");
            yield kind === "quiet" ? chunk(80) : chunk(10, 3700);
            await new Promise<void>((resolve) =>
              signal.addEventListener("abort", () => resolve(), { once: true }),
            );
          }
        },
        async ({ signal }) => {
          await new Promise<void>((resolve) =>
            signal.addEventListener("abort", () => resolve(), { once: true }),
          );
          return chunk(250, 3800);
        },
      );
      t.params.pendingClauses.push({ index: 1, text, pauseAfterMs: 0 });
      const done = t.run();
      await vi.advanceTimersByTimeAsync(1500);
      expect(t.params.onTextDelta).toHaveBeenCalledTimes(2);
      expect(
        t.params.onAudioDelta.mock.calls.some(([x]) => x.includes(4200)),
      ).toBe(true);
      expect(
        t.params.onAudioDelta.mock.calls.some(([x]) => x.includes(3700)),
      ).toBe(false);
      await done;
      expect(calls).toBe(3);
      expect(t.turnState.incomplete).toBe(true);
      expect(vi.getTimerCount()).toBe(0);
    },
  );

  it("does not replay a staged take after the replacement starts then fails", async () => {
    let calls = 0;
    const t = setup(async function* () {
      if (++calls === 1) yield chunk(5200, 2400);
      else if (calls === 2) {
        yield chunk(820, 3200);
        yield chunk(4600);
      } else {
        yield chunk(400, 4300);
        throw new Error("stream failed");
      }
    });
    t.params.pendingClauses.push({ index: 1, text, pauseAfterMs: 0 });
    await t.run();
    expect(calls).toBe(3);
    expect(t.params.onTextDelta).toHaveBeenCalledTimes(2);
    expect(
      t.params.onAudioDelta.mock.calls.some(([pcm]) => pcm.includes(3200)),
    ).toBe(false);
    expect(t.turnState.playedCursorMs).toBe(5700);
    expect(t.turnState.incomplete).toBe(true);
  });

  it("uses the warm deadline and context for tool continuations only", async () => {
    vi.useFakeTimers();
    const seen: (string | undefined)[] = [];
    const t = setup(async function* ({ contextId, signal }) {
      seen.push(contextId);
      if (seen.length === 2)
        await new Promise<void>((resolve) =>
          signal.addEventListener("abort", () => resolve(), { once: true }),
        );
      else yield chunk(300, 4200);
    });
    await t.run();
    for (const afterTool of [true, false]) {
      t.params.turnState = t.player.createTurnState({
        turnId: afterTool ? "turn_2" : "turn_3",
        basePlaybackOffsetMs: afterTool ? 400 : 0,
        afterTool,
        update: false,
        spokenLedger: [],
      });
      t.params.pendingClauses.push({ index: 0, text, pauseAfterMs: 0 });
      const active = t.run();
      await vi.advanceTimersByTimeAsync(4000);
      await active;
      expect(t.params.turnState.incomplete).toBe(afterTool);
    }
    expect(seen[0]).toBe(seen[1]);
    expect(seen[0]).not.toBe(seen[2]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([2780, 2800, 2810])(
    "applies the speech budget to %i ms independently of packet size",
    async (ms) => {
      const data = chunk(70 + ms, 2700).pcm;
      data.fill(570, 0, 70 * 24);
      data.fill(3500, data.length - 60 * 24);
      const results = [];
      for (const size of [data.length, 70 * 24, 173]) {
        const t = setup(async function* () {
          for (let start = 0; start < data.length; start += size)
            yield {
              sampleRate: 24000,
              pcm: data.subarray(start, start + size),
            };
        });
        t.params.pendingClauses[0]!.text = "hello";
        await t.run();
        expect(t.turnState.incomplete).toBe(ms > 2800);
        expect(t.turnState.spokenLedger).toHaveLength(ms > 2800 ? 0 : 1);
        expect(t.turnState.playedCursorMs).toBe(Math.min(ms, 2800) + 100);
        expect(t.params.onAudioDelta.mock.calls.at(-1)?.[0].at(-1)).toBe(
          ms > 2800 ? 0 : 3500,
        );
        results.push(
          Buffer.concat(
            t.params.onAudioDelta.mock.calls.map(([v]) =>
              Buffer.from(v.buffer, v.byteOffset, v.byteLength),
            ),
          ),
        );
      }
      expect(results[0]!.equals(results[1]!)).toBe(true);
      expect(results[0]!.equals(results[2]!)).toBe(true);
    },
  );

  it.each([160, 4460])(
    "stops at the same quiet boundary in %i ms packets",
    async (size) => {
      const data = chunk(4460).pcm;
      data.fill(2300, 0, 720 * 24);
      data.fill(3300, 4220 * 24);
      const t = setup(async function* () {
        for (let i = 0; i < data.length; i += size * 24)
          yield { sampleRate: 24000, pcm: data.subarray(i, i + size * 24) };
      });
      await t.run();
      expect(t.turnState.incomplete).toBe(true);
      expect(
        t.params.onAudioDelta.mock.calls.some(([pcm]) => pcm.includes(3300)),
      ).toBe(false);
    },
  );
});
