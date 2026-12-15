import type { SpeechActivity } from "./voice-activity.js";

/** Shared start thresholds for the live track and streaming local speech. */
export const livePlaybackPrebufferMs = 200;
export const livePlaybackMaxWaitMs = 180;

/** Provider-independent events. Audio/turn boundaries may be locally observed. */
export interface LiveAudioFrameMeta {
  /** Downsampled 16 kHz mono PCM already produced by the worker's resampler. */
  readonly pcm16k: Int16Array;
  /**
   * Local VAD observations emitted while processing `pcm16k`, with `speech`
   * reflecting the worker's foreground/barge-in gate. Present when the worker
   * owns a live VAD detector so the session does not run a duplicate VAD.
   */
  readonly vadActivities?: readonly SpeechActivity[];
  /** True when the worker replaced this frame with digital silence while gated. */
  readonly gatedSilence?: boolean;
}

export interface LiveTool {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}

export interface LiveSetup {
  instructions: string;
  tools: LiveTool[];
  history: Array<{ role: "user" | "assistant"; text: string }>;
  tenantId?: string;
  ownerActorId?: string;
  agentActorId?: string;
  liveEngine?: "xai" | "cascaded";
}

export interface LiveFunctionCall {
  callId: string;
  name: string;
  arguments: string;
}

export type LiveEvent =
  | { type: "speech_started"; itemId: string }
  | { type: "transcript_delta"; itemId: string; text: string }
  | { type: "transcript_completed"; itemId: string; text: string }
  | { type: "audio_started"; update: boolean }
  | { type: "audio_delta"; pcm: Int16Array }
  | {
      type: "audio_done";
      /** Present on a synthesis cutoff. Only completed clauses of this audio round are safe to persist. */
      completedText?: string;
    }
  | {
      type: "text_delta";
      text: string;
      /** Words of an update composed with tell(). */
      update: boolean;
    }
  | {
      type: "function_calls";
      calls: LiveFunctionCall[];
      /** Calls of an update composed with tell(), before or after its words. */
      update: boolean;
      /**
       * Complete opening speech already queued for TTS alongside these calls in
       * a cascaded session, before the first audio/text frame has emitted.
       */
      plannedSpeech?: string;
    }
  /** The model began a reply to the user (not an update). */
  | { type: "response_started" }
  /** The provider started a response for the update tell() named. */
  | { type: "update_accepted"; id: string }
  | {
      type: "response_finished";
      canceled: boolean;
      /** The update the response said, when it said one. */
      updateId?: string;
    }
  /** detail is the provider's own reason, bounded, for the log. */
  | { type: "provider_error"; code: string; detail: string };

export interface LiveSession {
  /** Await each append: a provider may pace buffered microphone frames. */
  appendAudio(
    frame: Int16Array,
    meta?: LiveAudioFrameMeta,
  ): void | Promise<void>;
  mute(): void;
  unmute(): void;
  /** Drop old output immediately. Local speech waits for provider onset before editing the conversation. */
  cancel(options?: { playedMs?: number; localSpeech?: boolean }): void;
  /** Asks for a reply to the conversation so far. */
  respond(): void;
  /**
   * Says an update the model composes from the cue and what it already knows
   * of the call; with allowTools it may first call tools, and the response
   * after their results is still the update. Its words arrive as update text.
   */
  tell(cue: string, allowTools: boolean, id: string): void;
  /**
   * Asks again for the update `id` without telling its cue again, when its
   * response ended without a word.
   */
  repeatUpdate(id: string, allowTools: boolean): void;
  /** Ends a session that stopped answering, as a transient loss. */
  abandon(code: string): void;
  /** Adds application context without generating speech. */
  note(text: string): void;
  /**
   * `reply: false` adds the results without a new reply, for work the model
   * already announced.
   */
  sendToolResults(
    results: Array<{ callId: string; output: string }>,
    options?: { reply?: boolean },
  ): void;
  /** Changes the reply speed from the next response; false when out of range. */
  setSpeed(speed: number): boolean;
  events(): AsyncIterable<LiveEvent>;
  close(): Promise<void>;
}

export class LiveSessionError extends Error {
  constructor(
    readonly code: string,
    readonly transient: boolean,
    /** What the provider said when it ended the session, if anything. */
    readonly detail = "",
  ) {
    super(`Voice live session failed with ${code}`);
    this.name = "LiveSessionError";
  }
}
