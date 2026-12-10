import {
  VoiceModeDisconnectedError,
  voiceModeErrorCode,
} from "./voice-mode-errors";
import { translate } from "@/i18n/language";
import {
  describeMicrophoneRefused,
  isMicrophoneRefused,
} from "@/features/rooms/voice-control/microphone-devices";
import { recordingMessages } from "@/features/rooms/voice-control/recording.messages";
import { spokenSeparator } from "./spoken-text";
import { voiceSessionMessages as m } from "./voice-session.messages";

export type VoiceModeEvent =
  | { kind: "loading"; loading: boolean }
  | { kind: "partial"; text: string; endOffsetMs: number }
  | { kind: "speech" | "turn"; id: string; text: string; endOffsetMs: number };

export interface VoiceModeHeardTurn {
  readonly id: string;
  readonly text: string;
}

export interface VoiceModeState {
  status: "idle" | "connecting" | "listening" | "closing" | "paused" | "error";
  /** Everything heard and not yet sent: `heardText`, then `speakingText`. */
  text: string;
  /** Finished turns still waiting to be sent. */
  heardText?: string;
  /** Individual finished turns waiting to enter the outbox, in spoken order. */
  heardTurns?: readonly VoiceModeHeardTurn[];
  /** The turn already handed to the outbox while its server commit is in flight. */
  sendingText?: string;
  /** The committed Message ID once the in-flight turn lands in the Room query. */
  sendingMessageId?: string;
  /** What the Human is saying now. */
  speakingText?: string;
  sending: boolean;
  flushing: boolean;
  microphoneActive?: boolean;
  /** The speech model is still loading; words are kept until it is ready. */
  speechLoading?: boolean;
  error?: string;
  /** Structured runtime/ASR failure code for recovery gating without prose matching. */
  errorCode?: string;
  canRetry?: boolean;
}

export interface VoiceModeReplySpeech {
  readonly messageId: string;
  readonly text: string;
  readonly modelId?: string;
  readonly voice?: string;
  readonly speed?: number;
  readonly volume?: number;
}

export type VoiceModeReplyResult = "idle" | "interrupted";

export interface VoiceModeConnection {
  commit(): Promise<void>;
  close(): Promise<void>;
  setMuted?(muted: boolean): Promise<void>;
  /** Silences reply audio playback only; the microphone keeps listening. */
  setSoundOff?(soundOff: boolean): void;
  /** Streams a Room Agent reply through the runtime's Local TTS track. */
  speakReply?(request: VoiceModeReplySpeech): Promise<VoiceModeReplyResult>;
  /** Cancels any active or queued runtime TTS playback immediately. */
  cancelReplySpeech?(reason?: string): void;
}

export interface VoiceModeMicrophone {
  setMuted(muted: boolean): Promise<void>;
}

/**
 * `keepsText` marks a send whose words stay shown until `onQueued` reports
 * that the outbox shows them (preventing an empty-frame gap). Live turns wait
 * for their reply before sending starts; dictation sets `sendingImmediately`
 * so the sending state shows right away while still keeping the draft text.
 */
type TurnSend = ((
  onQueued?: () => void,
  onCommitted?: (messageId: string) => void,
) => Promise<void>) & {
  keepsText?: boolean;
  sendingImmediately?: boolean;
  /** True once a newer continuation turn supersedes this turn before save. */
  isContinued?: () => boolean;
};
interface Turn {
  id: string;
  text: string;
  send?: TurnSend;
  /** The outbox shows this turn now, so its words are no longer shown here. */
  queued?: boolean;
  /** Server Message ID once committed, so overlays reconcile by identity. */
  committedMessageId?: string;
}

/**
 * A transport failure after which the session reopens at once, keeping the
 * unsent text; live Voice Mode uses it to fall back to dictation.
 */
export class VoiceModeReopen extends Error {}
const maximumQueuedTurns = 8;
const maximumTextLength = 50_000;

/** Owns text/turn delivery only. The Runtime, not a browser timer, ends a turn. */
export class VoiceModeController {
  private state: VoiceModeState = {
    status: "idle",
    text: "",
    sending: false,
    flushing: false,
  };
  private connection?: VoiceModeConnection;
  private microphone?: VoiceModeMicrophone;
  private opening?: Promise<void>;
  private closing?: Promise<void>;
  private automatic = false;
  private generation = 0;
  private finalizedThrough = -1;
  private readonly speech = new Map<
    string,
    { text: string; endOffsetMs: number }
  >();
  private partial = { text: "", endOffsetMs: -1 };
  private carriedText = "";
  private inFlightId?: string;
  /** A delivery pump is running; only one runs at a time. */
  private delivering = false;
  private deliveryCompletion: Promise<void> = Promise.resolve();
  private deliveryFailed = false;
  private readonly seen = new Set<string>();
  private readonly queue: Turn[] = [];
  private readonly listeners = new Set<(state: VoiceModeState) => void>();
  private muted = false;
  private recoveryAttempts = 0;
  private recoveryTimer?: ReturnType<typeof setTimeout>;

  constructor(
    private readonly options: {
      open: (
        receive: (event: VoiceModeEvent) => void,
        fail: (error: unknown) => void,
        microphone: (microphone: VoiceModeMicrophone | undefined) => void,
      ) => Promise<VoiceModeConnection>;
      send: (turn: Turn) => Promise<void>;
      prepareSend?: (turn: Turn) => TurnSend;
    },
  ) {}

  getState() {
    return this.state;
  }
  whenDeliverySettles() {
    return this.deliveryCompletion;
  }
  subscribe(listener: (state: VoiceModeState) => void) {
    this.listeners.add(listener);
    listener(this.state);
    return () => {
      this.listeners.delete(listener);
    };
  }

  start(): Promise<void> {
    if (this.opening) return this.opening;
    if (this.closing) return this.closing.then(() => this.start());
    if (this.state.error) return Promise.resolve();
    if (this.state.status === "listening") return Promise.resolve();
    const generation = ++this.generation;
    this.automatic = true;
    this.finalizedThrough = -1;
    this.carriedText = joinSpoken([
      this.carriedText,
      ...[...this.speech.values()].map((part) => part.text),
      this.partial.text,
    ]);
    this.speech.clear();
    this.partial = { text: "", endOffsetMs: -1 };
    this.microphone = undefined;
    this.publish({
      status: "connecting",
      microphoneActive: false,
      speechLoading: false,
      error: undefined,
      errorCode: undefined,
    });
    const operation = (async () => {
      try {
        await this.closing;
        if (!this.automatic || generation !== this.generation) return;
        const connection = await this.options.open(
          (event) => {
            if (generation === this.generation) this.receive(event);
          },
          (error) => {
            if (generation === this.generation) this.fail(error);
          },
          (microphone) => {
            if (generation !== this.generation) return;
            if (microphone && !this.automatic) return;
            this.microphone = microphone;
            this.publish({ microphoneActive: Boolean(microphone) });
            if (microphone && this.muted)
              void microphone.setMuted(true).catch((error: unknown) => {
                if (generation === this.generation) this.fail(error);
              });
          },
        );
        this.connection = connection;
        if (!this.automatic || generation !== this.generation) {
          await connection.close();
          if (this.connection === connection) this.connection = undefined;
          return;
        }
        if (this.muted) await connection.setMuted?.(true);
        this.recoveryAttempts = 0;
        this.publish({ status: "listening" });
        void this.deliver();
      } catch (error) {
        this.fail(error);
      }
    })();
    this.opening = operation;
    void operation.finally(() => {
      if (this.opening === operation) this.opening = undefined;
    });
    return operation;
  }

  async commit() {
    if (this.state.status === "paused" && this.queue.length)
      return this.deliver(true);
    if (!this.connection || this.state.flushing || !this.automatic) return;
    this.publish({ flushing: true });
    try {
      await this.connection.commit();
    } catch (error) {
      this.fail(error);
    } finally {
      this.publish({ flushing: false });
    }
  }

  /** Disable automatic sends synchronously before waiting for trailing finals. */
  pause(): Promise<void> {
    this.automatic = false;
    this.recoveryAttempts = 0;
    if (this.recoveryTimer !== undefined) clearTimeout(this.recoveryTimer);
    if (this.closing) return this.closing;
    this.microphone = undefined;
    this.publish({ status: "closing", microphoneActive: false });
    const operation = (async () => {
      try {
        // The transport cuts the physical track before its bounded final drain.
        await this.connection?.close();
        await this.opening;
        this.publish({ status: "paused", flushing: false });
      } catch (error) {
        this.publish({
          status: "error",
          error: describe(error),
          errorCode: voiceModeErrorCode(error),
          flushing: false,
        });
      } finally {
        this.connection = undefined;
      }
    })();
    this.closing = operation;
    void operation.finally(() => {
      if (this.closing === operation) this.closing = undefined;
    });
    return operation;
  }

  async retry() {
    if (!this.state.canRetry) return;
    this.publish({ error: undefined, errorCode: undefined });
    await this.deliver(true);
  }

  async setMuted(muted: boolean) {
    this.muted = muted;
    await (this.microphone ?? this.connection)?.setMuted?.(muted);
  }

  private receive(event: VoiceModeEvent) {
    if (event.kind === "loading") {
      this.publish({ speechLoading: event.loading });
      return;
    }
    if (event.kind === "partial") {
      if (
        event.endOffsetMs > this.finalizedThrough &&
        event.endOffsetMs >= this.partial.endOffsetMs
      )
        this.partial = { text: event.text, endOffsetMs: event.endOffsetMs };
    } else {
      if (this.seen.has(event.id)) return;
      // IDs are bounded by the lifetime of this explicitly opened session.
      if (this.seen.size >= 4_000) {
        this.fail(new Error(translate(m.sessionLimit)));
        return;
      }
      this.seen.add(event.id);
      if (event.kind === "speech") {
        if (event.endOffsetMs > this.finalizedThrough)
          this.speech.set(event.id, event);
        if (this.partial.endOffsetMs <= event.endOffsetMs)
          this.partial = { text: "", endOffsetMs: event.endOffsetMs };
      } else {
        this.finalizedThrough = Math.max(
          this.finalizedThrough,
          event.endOffsetMs,
        );
        for (const [id, value] of this.speech)
          if (value.endOffsetMs <= event.endOffsetMs) this.speech.delete(id);
        if (this.partial.endOffsetMs <= event.endOffsetMs)
          this.partial = { text: "", endOffsetMs: event.endOffsetMs };
        if (event.text.trim()) {
          const turn: Turn = {
            id: event.id,
            text: joinSpoken([this.carriedText, event.text.trim()]),
          };
          // Freeze explicit reference context at acceptance, not when a slow
          // previous message finally releases the sending queue.
          if (this.options.prepareSend)
            turn.send = this.options.prepareSend(turn);
          this.queue.push(turn);
          this.carriedText = "";
        }
      }
    }
    this.publish({});
    if (
      this.queue.length >= maximumQueuedTurns ||
      this.state.text.length > maximumTextLength
    ) {
      this.fail(new Error(translate(m.inputAhead)));
      return;
    }
    // Transcript events may arrive while the transport is still completing its
    // readiness handshake. Keep them in the queue, but wait for the connection
    // before attempting to send the turn.
    if (this.connection && this.automatic && !this.state.error)
      void this.deliver();
  }

  private async deliver(manualRetry = false) {
    if (this.delivering || (!this.automatic && !manualRetry)) return;
    let done!: () => void;
    this.deliveryCompletion = new Promise<void>((resolve) => {
      done = resolve;
    });
    this.delivering = true;
    this.publish({});
    try {
      await this.deliverHead(manualRetry, maximumQueuedTurns);
    } catch (error) {
      this.deliveryFailed = true;
      this.fail(error);
    } finally {
      this.delivering = false;
      this.inFlightId = undefined;
      this.publish({});
      done();
    }
    if (this.automatic && !this.state.error && this.queue.length)
      void this.deliver();
  }

  private async deliverHead(
    manualRetry: boolean,
    remaining: number,
  ): Promise<void> {
    if (
      remaining === 0 ||
      !this.queue.length ||
      (!this.automatic && !manualRetry)
    )
      return;
    // A later turn cannot overtake an unresolved Chat/outbox command. Limit
    // each pump to the queue budget so continuous input cannot grow a chain.
    const turn = this.queue[0]!;
    delete turn.queued;
    delete turn.committedMessageId;
    this.inFlightId = turn.id;
    this.publish({});
    await (turn.send
      ? turn.send(
          () => {
            turn.queued = true;
            this.publish({});
          },
          (messageId) => {
            turn.committedMessageId = messageId;
            this.publish({});
          },
        )
      : this.options.send(turn));
    this.queue.shift();
    this.inFlightId = undefined;
    this.publish({});
    return this.deliverHead(manualRetry, remaining - 1);
  }

  private fail(error: unknown) {
    const connection = this.connection;
    this.connection = undefined;
    this.microphone = undefined;
    if (
      this.automatic &&
      !this.closing &&
      isRecoverableVoiceError(error) &&
      this.recoveryAttempts < 3
    ) {
      this.recoveryAttempts += 1;
      const operation =
        connection?.close().catch(() => undefined) ?? Promise.resolve();
      this.closing = operation;
      this.publish({
        status: "connecting",
        microphoneActive: false,
        error: undefined,
        errorCode: undefined,
      });
      void operation.then(() => {
        if (this.closing === operation) this.closing = undefined;
        if (!this.automatic) return;
        this.recoveryTimer = setTimeout(() => {
          this.recoveryTimer = undefined;
          void this.start();
        }, 100);
      });
      return;
    }
    this.automatic = false;
    this.publish({
      status: "error",
      microphoneActive: false,
      error: describe(error),
      errorCode: voiceModeErrorCode(error),
    });
    if (connection && !this.closing) {
      const operation = connection.close().catch(() => undefined);
      this.closing = operation;
      void operation.finally(() => {
        if (this.closing === operation) this.closing = undefined;
      });
    }
  }

  private publish(update: Partial<VoiceModeState>) {
    const heardTurns: VoiceModeHeardTurn[] = [];
    for (const turn of this.queue) {
      if (turn.send?.isContinued?.()) continue;
      if (
        turn.id !== this.inFlightId ||
        (turn.send?.keepsText && !turn.queued)
      ) {
        const trimmed = turn.text.trim();
        if (trimmed) heardTurns.push({ id: turn.id, text: trimmed });
      }
    }
    // Submitted text is retained by the ordinary durable outbox, not also
    // copied into an editable draft while its result is still unknown.
    const heardText = heardTurns.map((turn) => turn.text).join("\n");
    // A live turn waiting for its reply to end is not being sent yet: it
    // shows as heard words, and sending starts once the outbox has it.
    const inFlight = this.queue.find((turn) => turn.id === this.inFlightId);
    const keepingInFlight = Boolean(
      inFlight?.send?.keepsText && !inFlight.queued,
    );
    const waiting = Boolean(
      keepingInFlight && !inFlight?.send?.sendingImmediately,
    );
    const sendingText =
      inFlight && !keepingInFlight
        ? inFlight.text.trim() || undefined
        : undefined;
    const sendingMessageId =
      inFlight && !keepingInFlight ? inFlight.committedMessageId : undefined;
    // Join intra-turn phrases the same way the Runtime commits a turn, so
    // brief breaths do not add temporary line breaks that collapse on send.
    const speakingText = joinSpoken([
      this.carriedText,
      ...[...this.speech.values()].map((part) => part.text),
      this.partial.text,
    ]);
    this.state = {
      ...this.state,
      ...update,
      sending: this.delivering && !waiting,
      text: [heardText, speakingText].filter(Boolean).join("\n"),
      heardText,
      heardTurns,
      sendingText,
      sendingMessageId,
      speakingText,
      canRetry:
        this.deliveryFailed &&
        Boolean(update.error ?? this.state.error) &&
        this.queue.length > 0,
    };
    for (const listener of this.listeners) listener(this.state);
  }
}

function joinSpoken(parts: readonly string[]) {
  let result = "";
  for (const part of parts) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    result += result
      ? `${spokenSeparator(result, trimmed)}${trimmed}`
      : trimmed;
  }
  return result;
}

function isRecoverableVoiceError(error: unknown) {
  return (
    error instanceof VoiceModeReopen ||
    error instanceof VoiceModeDisconnectedError
  );
}

function describe(error: unknown) {
  // Chromium says only "Permission denied"; say where to allow the microphone.
  if (isMicrophoneRefused(error))
    return describeMicrophoneRefused(recordingMessages.microphoneDenied);
  return error instanceof Error ? error.message : translate(m.couldNotContinue);
}
