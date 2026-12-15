import type { ConsumeTurnTtsParams } from "./cascaded-live-tts.js";
import { MAX_STREAM_START_MS } from "./cascaded-live-pcm.js";
import type { EmittedSpeechClause } from "./incremental-tts-chunker.js";
import {
  livePlaybackMaxWaitMs,
  livePlaybackPrebufferMs,
} from "./live-session.js";
import { DICTATION_TTS_TARGET_SAMPLE_RATE as REPLY_SAMPLE_RATE } from "./local-tts.js";
import { joinSpeechSegments, weightedSpeechLength } from "./tts-text.js";
import {
  MIN_LEADING_REPLY_SILENCE_MS,
  remainingInterSegmentPauseMs,
} from "./tts-silence.js";

// Padding protects the opening syllable during track wake-up. It does not
// demonstrate that the synthesizer can keep up with playback.
const MOSS_START_BUFFER_MS =
  livePlaybackPrebufferMs + MIN_LEADING_REPLY_SILENCE_MS;
const MAX_EXTRA_PREBUFFER_MS = 1_000;

export function mergeAdjacentClauses(
  first: EmittedSpeechClause,
  pendingClauses: EmittedSpeechClause[],
  maxWeight: number,
): EmittedSpeechClause {
  if (maxWeight <= 0 || first.index === 0) return first;
  // Merge adjacent already-buffered later clauses up to the engine's sentence
  // budget so MOSS preserves continuous prosody and Kokoro avoids extra fixed
  // ONNX call overhead and choppy mid-reply underruns.
  let mergedText = first.text;
  let mergedPauseAfterMs = first.pauseAfterMs;
  while (pendingClauses.length > 0) {
    const peek = pendingClauses[0]!;
    const candidate = joinSpeechSegments(mergedText, peek.text);
    if (weightedSpeechLength(candidate) > maxWeight) {
      break;
    }
    pendingClauses.shift();
    mergedText = candidate;
    mergedPauseAfterMs = peek.pauseAfterMs;
  }
  if (mergedText === first.text) return first;
  return {
    index: first.index,
    text: mergedText,
    pauseAfterMs: mergedPauseAfterMs,
  };
}

// Include the natural pause already available and count only queued requests.
function openingBuffer(params: ConsumeTurnTtsParams) {
  const { turnState, pendingClauses } = params;
  const opening = turnState.spokenLedger[0];
  const pause = turnState.pendingPause;
  if (
    !opening ||
    !pause ||
    !pendingClauses.length ||
    turnState.firstClauseSynthStartedAtMs === undefined ||
    turnState.firstAudioAtMs === undefined
  )
    return undefined;
  const elapsed =
    turnState.firstAudioAtMs - turnState.firstClauseSynthStartedAtMs;

  const firstWeight = Math.max(1, weightedSpeechLength(opening.text));
  const remaining = pendingClauses.slice();
  const quiet = remainingInterSegmentPauseMs(
    pause.pauseAfterMs,
    pause.emittedTrailingQuietSamples,
    REPLY_SAMPLE_RATE,
  );
  let available = opening.durationMs + quiet;
  let deficit = 0;
  let delay = 0;
  while (remaining.length && delay < MAX_EXTRA_PREBUFFER_MS) {
    const next = mergeAdjacentClauses(
      remaining.shift()!,
      remaining,
      turnState.mergeLaterMaxWeight,
    );
    const ratio = weightedSpeechLength(next.text) / firstWeight;
    // A fast opening can still run out before a much longer second clause.
    // Once that clause arrives the stream should keep up on its own.
    if (elapsed <= opening.durationMs) {
      return {
        delayMs: Math.min(
          MAX_EXTRA_PREBUFFER_MS,
          Math.max(0, Math.ceil(elapsed * ratio - available)),
        ),
        untilNextClause: true,
      };
    }
    // Carry spare time forward. Only a stream already behind needs
    // additional headroom for a longer request.
    const growth = elapsed * Math.max(0, ratio - 1);
    deficit += elapsed + growth - available;
    if (deficit > 0)
      delay = Math.max(delay, deficit + Math.min(deficit, growth));
    available = opening.durationMs + Math.min(quiet, next.pauseAfterMs);
  }
  return {
    delayMs: Math.min(MAX_EXTRA_PREBUFFER_MS, Math.ceil(delay)),
    untilNextClause: false,
  };
}

// The opening buffer decides when a reply can start. This buffer only
// stages a later clause while enough of that same reply is still playing.
export function stageClause(
  params: ConsumeTurnTtsParams,
  holdMs: number,
  replacing: boolean,
) {
  let staged: (string | Int16Array)[] | undefined =
    holdMs > 0 || replacing ? [] : undefined;
  const release = () => {
    const pending = staged;
    staged = undefined;
    if (!pending) return;
    for (const part of pending) {
      if (params.signal.aborted || !params.isActive()) return;
      if (typeof part === "string") params.onTextDelta(part);
      else params.onAudioDelta(part);
    }
  };
  const output: ConsumeTurnTtsParams = staged
    ? {
        ...params,
        onTextDelta: (text) => {
          if (staged) staged.push(text);
          else params.onTextDelta(text);
        },
        onAudioDelta: (pcm) => {
          if (!staged) return params.onAudioDelta(pcm);
          staged.push(pcm);
          if (replacing) release();
        },
      }
    : params;
  const releaseTimer = holdMs > 0 ? setTimeout(release, holdMs) : undefined;
  releaseTimer?.unref();
  return {
    output,
    release,
    pending: () => staged !== undefined,
    stopTimer: () => clearTimeout(releaseTimer),
  };
}

export async function bufferOpening(
  params: ConsumeTurnTtsParams,
  consume: (
    output: ConsumeTurnTtsParams,
    onOpening: () => void,
  ) => Promise<void>,
): Promise<void> {
  const { turnState, signal } = params;
  const streaming = turnState.autoregressiveTts;
  // Until the first batch is released, the session must still be listening.
  // Publishing audio_started early arms echo rejection and can lose a short
  // continuation. Hold the caption with the audio, never the next synthesis.
  let held: Array<string | Int16Array> | undefined = [];
  let releaseOnNextClause = false;
  let bufferedSamples = 0;
  let catchUpLimitMs: number | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const release = () => {
    clearTimeout(timer);
    const batch = held;
    held = undefined;
    if (!batch?.length || signal.aborted || !params.isActive()) return;
    turnState.firstAudioAtMs = performance.now();
    params.onAudioStarted();
    for (const item of batch) {
      if (signal.aborted || !params.isActive()) return;
      if (typeof item === "string") params.onTextDelta(item);
      else params.onAudioDelta(item);
    }
  };
  signal.addEventListener("abort", release, { once: true });
  try {
    await consume(
      {
        ...params,
        onAudioStarted: () => {
          if (streaming)
            timer = setTimeout(
              release,
              MAX_STREAM_START_MS - livePlaybackMaxWaitMs,
            );
        },
        onTextDelta: (text) => {
          if (!held) return params.onTextDelta(text);
          held.push(text);
          // The caption arrives with the first audio of each clause.
          if (releaseOnNextClause) release();
        },
        onAudioDelta: (pcm) => {
          if (!held) return params.onAudioDelta(pcm);
          held.push(pcm);
          if (!streaming || turnState.firstAudioAtMs === undefined) return;

          bufferedSamples += pcm.length;
          const bufferedMs = (bufferedSamples * 1_000) / REPLY_SAMPLE_RATE;
          if (bufferedMs < MOSS_START_BUFFER_MS) return;

          // After a slow start, allow for two more such stalls.
          // Freeze the target so a real-time stream can still reach it.
          const elapsed = performance.now() - turnState.firstAudioAtMs;
          catchUpLimitMs ??=
            MOSS_START_BUFFER_MS +
            2 * Math.max(0, elapsed - MOSS_START_BUFFER_MS);
          if (bufferedMs >= Math.min(elapsed, catchUpLimitMs)) release();
        },
      },
      () => {
        if (streaming) return release();
        const plan = openingBuffer(params);
        if (!plan?.delayMs) return release();
        releaseOnNextClause = plan.untilNextClause;
        timer = setTimeout(release, plan.delayMs);
      },
    );
  } finally {
    signal.removeEventListener("abort", release);
    release();
  }
}
