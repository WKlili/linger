import { afterEach, describe, expect, it, vi } from "vitest";
import { CascadedTtsPlayer } from "./cascaded-live-tts.js";
import type { LocalTTSSynthesizeStreamFn } from "./local-tts.js";
import { VoiceFailure } from "./voice-failure.js";

const text = "a".repeat(119);
function setup(synthesizeStream: LocalTTSSynthesizeStreamFn) {
  const player = new CascadedTtsPlayer("session", "connection", {
    modelId: "moss-tts-nano-100m",
    synthesizeStream,
    synthesize: vi.fn(),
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
    expect(spoken).toEqual(["Window closed, The music continues."]);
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

  it("uses a light separator inside packed text without rewriting captions", async () => {
    const original = "One\uff0ctwo\u3002Three\uff0cfour\u3002";
    const t = setup(async function* ({ text }) {
      expect(text).toBe("One\uff0ctwo\u3001Three\uff0cfour\u3002");
      yield chunk(320, 3000);
    });
    t.params.pendingClauses[0]!.text = original;
    await t.run();
    expect(t.params.onTextDelta).toHaveBeenCalledExactlyOnceWith(original);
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

  it("keeps one voice generation for already queued sentences within the MOSS budget", async () => {
    const spoken: string[] = [];
    const t = setup(async function* (input) {
      spoken.push(input.text);
      yield chunk(230, 2000);
    });
    const chunker = t.player.createClauseChunker();
    const opener = "a".repeat(82) + " 3.14. More? Yes... Later.";
    const tail = "z".repeat(140) + ".";
    t.params.pendingClauses = chunker.push(opener + " " + tail);
    await t.run();
    expect(spoken).toEqual([opener.replace("14.", "14,"), tail]);
    expect(t.params.onTextDelta.mock.calls[0]?.[0]).toBe(opener);
    expect(chunker.flush()).toEqual([]);
  });

  it("returns complete sentences immediately and leaves an unfinished tail in the chunker", () => {
    const { player } = setup(vi.fn());
    const chunker = player.createClauseChunker();
    const first = "x".repeat(85) + ".";
    const second = " Another.";
    expect(
      chunker.push(first + second + " Not yet").map((c) => c.text),
    ).toEqual([first + second]);
    expect(chunker.flush().map((c) => c.text)).toEqual(["Not yet"]);
  });

  it("keeps a silent prefix on the shorter limit even for multiple sentences", async () => {
    let requests = 0;
    const t = setup(async function* ({ signal }) {
      requests++;
      yield chunk(3800);
      if (!signal.aborted) yield chunk(300, 2500);
    });
    t.params.pendingClauses[0]!.text = "A quiet start. A second thought.";
    await t.run();
    expect(requests).toBe(2);
    expect(t.params.onAudioStarted).not.toHaveBeenCalled();
    expect(t.turnState.incomplete).toBe(true);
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
    const done = t.run();
    await vi.advanceTimersByTimeAsync(11999);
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

  it("pins the resolved voice across clauses and rejects a different speaker before playout", async () => {
    const voices: Array<string | undefined> = [];
    const t = setup(async function* ({ voice }) {
      voices.push(voice);
      yield {
        ...chunk(200, 1800),
        voice: voices.length === 1 ? "Ava" : "Adam",
      };
    });
    t.params.pendingClauses.push({ index: 1, text: "Next.", pauseAfterMs: 0 });
    await t.run();
    expect(voices).toEqual([undefined, "Ava"]);
    expect(t.params.onTextDelta).toHaveBeenCalledOnce();
    expect(t.params.onProviderError).toHaveBeenCalledOnce();
    expect(t.turnState.incomplete).toBe(true);
  });
});
