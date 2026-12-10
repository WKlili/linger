import type { QueryClient } from "@tanstack/react-query";

import type { TeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import type { useOptionalVoiceControl } from "@/features/rooms/voice-control/voice-control-context";
import { tryAcquireVoicePublisherLease } from "@/features/rooms/voice-control/voice-publisher-lease";
import {
  VoiceModeController,
  VoiceModeReopen,
  type VoiceModeConnection,
  type VoiceModeState,
} from "./voice-mode-controller";
import {
  watchDictationRoomReplies,
  type DictationReplyWatcherHandle,
} from "./voice-dictation-reply-watcher";
import type { VoiceModePresentation } from "./voice-mode-presentation";
import {
  keepUnsentVoiceText,
  sendVoiceTurnToRoom,
  type VoiceTurnPrefix,
} from "./voice-mode-room-sender";
import type {
  VoiceModeLivePresentation,
  VoiceModeModes,
  VoiceModeRoomBinding,
  VoiceModeSession,
  VoiceModeSessionTarget,
  VoiceModeTurnSend,
} from "./voice-mode-session";
import { openVoiceMode } from "./voice-mode-transport";
import { readVoicePage, voicePageState } from "./live/voice-page-reader";
import {
  createVoiceLiveArbiter,
  type VoiceLiveArbiter,
  type VoiceLiveLine,
  type VoiceLiveToolActivity,
} from "./live/voice-live-arbiter";
import {
  openVoiceLive,
  type VoiceLiveConnection,
} from "./live/voice-live-transport";
import { closeVoicePip } from "./voice-pip";
import { roomMessageSender } from "../room-message-sender";
import { translate } from "@/i18n/language";
import { voiceSessionMessages as m } from "./voice-session.messages";

interface LiveView {
  connection?: VoiceLiveConnection;
  thinking?: boolean;
  activeTurnId?: string;
  toolActivities?: readonly VoiceLiveToolActivity[];
  transcript?: readonly VoiceLiveLine[];
  /** The live model is not connected yet, or is reconnecting. */
  waking?: boolean;
}

/**
 * Runs one Voice Mode session's controller and transport. Loaded on the first
 * start so the app shell's initial bundle carries only the session context.
 * Live mode is tried first when allowed; any live failure stops playback,
 * closes the live session and reopens as dictation with the unsent text.
 * Returns the cleanup that pauses the session and drains trailing text.
 */
export function runVoiceModeSession({
  abortRef,
  binding,
  entered,
  exitByVoice,
  hardware,
  modes,
  muted,
  onDictationConnection,
  onLevel,
  onLive,
  onSilenceChange,
  onState,
  prefix,
  present,
  queryClient,
  runtime,
  setController,
  soundOff,
  startedAt,
  target,
}: {
  abortRef: { current: AbortController | undefined };
  binding: (roomId: string) => VoiceModeRoomBinding | undefined;
  entered: () => boolean;
  /** Ends Voice Mode after the spoken exit turn has settled. */
  exitByVoice: () => void;
  hardware: () => ReturnType<typeof useOptionalVoiceControl>;
  modes: VoiceModeModes;
  muted?: () => boolean;
  onDictationConnection?: (connection: VoiceModeConnection | undefined) => void;
  onLevel: (level: number) => void;
  /** The live connection and its transcript, or undefined for dictation. */
  onLive: (live: LiveView | undefined) => void;
  /** Whether active microphone capture has remained strictly all-zero. */
  onSilenceChange?: (silent: boolean) => void;
  onState: (state: VoiceModeState) => void;
  prefix: VoiceTurnPrefix;
  present: (state: VoiceModeState) => VoiceModePresentation;
  queryClient: QueryClient | undefined;
  runtime: TeamHubRuntime;
  setController: (controller: VoiceModeController | undefined) => void;
  soundOff: () => boolean;
  startedAt: string;
  target: VoiceModeSessionTarget;
}) {
  const { roomId, tenantId } = target;
  // A turn is frozen when it is accepted: the Room composer prepares it when
  // mounted, otherwise the direct sender does. Before it is sent, the turn is
  // matched once against the Voice Mode commands available now; a command
  // decides whether the turn is still sent as a Message.
  const commandContext = {
    client: runtime.client,
    exitVoiceMode: () => setTimeout(exitByVoice),
    queryClient,
    roomId,
    tenantId,
  };
  const prepareMessage = (text: string, eventId: string): VoiceModeTurnSend => {
    const prepared = binding(roomId)?.prepareSend(text, eventId);
    if (prepared) return prepared;
    // Like the composer's, the first send fixes the turn's one key.
    let first: { voiceLiveTurn?: Parameters<VoiceModeTurnSend>[0] } | undefined;
    return (voiceLiveTurn, onQueued, onCommitted) => {
      first ??= { voiceLiveTurn };
      // Without a composer here no live words are shown in this Room.
      onQueued?.();
      return sendVoiceTurnToRoom({
        composition: roomMessageSender(runtime.client),
        eventId,
        onCommitted,
        prefix,
        queryClient,
        target,
        text,
        voiceLiveTurn: first.voiceLiveTurn,
      });
    };
  };
  let mode: "live" | "dictation" = modes.live ? "live" : "dictation";
  let arbiter: VoiceLiveArbiter | undefined;
  let connection: VoiceLiveConnection | undefined;
  let dictationConnection: VoiceModeConnection | undefined;
  let replyWatcher: DictationReplyWatcherHandle | undefined;
  let stopReplyWatcher: (() => void) | undefined;
  let systemTtsSeq = 0;
  let systemTtsMicPaused = false;
  let systemTtsResumeTimer: ReturnType<typeof setTimeout> | undefined;
  let systemTtsPlayer:
    | ReturnType<
        typeof import("@/features/voice-settings/voice-tts-player").createVoiceTtsPlayer
      >
    | undefined;
  const clearSystemTtsResumeTimer = () => {
    if (systemTtsResumeTimer !== undefined) {
      clearTimeout(systemTtsResumeTimer);
      systemTtsResumeTimer = undefined;
    }
  };
  const releaseSystemTtsMic = () => {
    clearSystemTtsResumeTimer();
    if (!systemTtsMicPaused) return;
    systemTtsMicPaused = false;
    if (entered() && !muted?.()) {
      void controller.setMuted(false).catch(() => undefined);
    }
  };
  const cancelSystemReplySpeech = () => {
    systemTtsSeq += 1;
    systemTtsPlayer?.stop();
    releaseSystemTtsMic();
  };
  const speakSystemReply = (reply: {
    readonly text: string;
    readonly voice?: string;
    readonly speed?: number;
    readonly volume?: number;
  }): Promise<void> => {
    const seq = ++systemTtsSeq;
    clearSystemTtsResumeTimer();
    return import("@/features/voice-settings/voice-tts-player")
      .then(async ({ createVoiceTtsPlayer, stripMarkdownForTts }) => {
        if (seq !== systemTtsSeq || !entered() || soundOff()) return;
        const spoken = stripMarkdownForTts(reply.text);
        if (!spoken) return;
        systemTtsPlayer ??= createVoiceTtsPlayer();
        // Browser speechSynthesis plays via OS audio outside Chromium's WebRTC
        // AEC graph. Temporarily mute the microphone while System speech speaks
        // so loudspeaker output is never re-transcribed as user speech.
        if (!muted?.() && !systemTtsMicPaused) {
          systemTtsMicPaused = true;
          await controller.setMuted(true).catch(() => undefined);
        }
        if (seq !== systemTtsSeq || !entered() || soundOff()) {
          releaseSystemTtsMic();
          return;
        }
        try {
          await systemTtsPlayer.play({
            engine: "system",
            speed: reply.speed ?? 1,
            text: spoken,
            voice: reply.voice,
            volume: Math.round((reply.volume ?? 1) * 100),
          });
        } finally {
          if (seq === systemTtsSeq && systemTtsMicPaused) {
            // Brief tail guard so room reverberation clears before unmuting.
            systemTtsResumeTimer = setTimeout(() => {
              systemTtsResumeTimer = undefined;
              if (seq === systemTtsSeq) releaseSystemTtsMic();
            }, 300);
          }
        }
      })
      .catch(() => {
        if (seq === systemTtsSeq) releaseSystemTtsMic();
      });
  };
  const ensureReplyWatcher = () => {
    if (stopReplyWatcher || mode !== "dictation") return;
    const watcher = watchDictationRoomReplies({
      client: runtime.client,
      queryClient,
      tenantId,
      roomId,
      startedAt,
      defaultRecipientId: target.recipient?.id,
      policy: "correlated_queue",
      isActive: () => entered() && mode === "dictation" && !soundOff(),
      onReply: async (reply) => {
        if (reply.engine === "system") {
          dictationConnection?.cancelReplySpeech?.("system_reply");
          await speakSystemReply(reply);
          return;
        }
        cancelSystemReplySpeech();
        return dictationConnection?.speakReply?.(reply);
      },
    });
    replyWatcher = watcher;
    stopReplyWatcher = () => {
      watcher.stop();
      if (replyWatcher === watcher) replyWatcher = undefined;
    };
  };
  const prepare = (text: string, eventId: string) => {
    if (arbiter) return arbiter.prepareTurn(eventId, text);
    const send = prepareMessage(text, eventId);
    // Keep the live draft visible until the outbox shows this turn synchronously,
    // avoiding an empty-frame collapse before PendingMessageRow mounts.
    return Object.assign(
      (onQueued?: () => void, onCommitted?: (messageId: string) => void) => {
        replyWatcher?.clearQueue();
        dictationConnection?.cancelReplySpeech?.("user_turn");
        cancelSystemReplySpeech();
        return send(undefined, onQueued, (messageId) => {
          replyWatcher?.noteUserTurn({ messageId });
          onCommitted?.(messageId);
        });
      },
      {
        keepsText: true,
        sendingImmediately: true,
      },
    );
  };
  /** Turns already heard keep their arbiter; new turns are dictation. */
  const fallBack = () => {
    mode = "dictation";
    arbiter?.dispose();
    arbiter = undefined;
    connection = undefined;
    onSilenceChange?.(false);
    onLive(undefined);
  };
  const acquireMicrophone = async () => {
    const control = hardware();
    if (control?.acquireComposerMicrophone)
      return control.acquireComposerMicrophone({
        resumeListening: false,
      });
    const release = await tryAcquireVoicePublisherLease(tenantId);
    if (!release) throw new Error(translate(m.microphoneOtherTab));
    return async () => release();
  };
  const openLive = (
    receive: Parameters<typeof openVoiceMode>[0]["receive"],
    fail: (error: unknown) => void,
    microphone: Parameters<typeof openVoiceMode>[0]["microphone"],
    signal: AbortSignal,
  ) => {
    let transcript: readonly VoiceLiveLine[] = [];
    let toolActivities: readonly VoiceLiveToolActivity[] = [];
    let activeTurnId: string | undefined;
    let liveSessionId: string | undefined;
    let thinking = false;
    let waking = true;
    const publishLive = () => {
      if (arbiter === live)
        onLive({
          activeTurnId,
          connection,
          thinking,
          toolActivities,
          transcript,
          waking,
        });
    };
    const live = createVoiceLiveArbiter({
      voiceSessionId: () => liveSessionId ?? connection?.voiceSessionId,
      active: () => connection?.active() ?? false,
      send: (event) => connection?.send(event),
      context: commandContext,
      prepare: prepareMessage,
      page: { state: voicePageState, read: readVoicePage },
      onTranscript: (next) => {
        transcript = next;
        publishLive();
      },
      onThinking: (next, turnId) => {
        thinking = next;
        activeTurnId = next ? turnId : undefined;
        publishLive();
      },
      onToolActivity: (activities) => {
        toolActivities = activities;
        publishLive();
      },
    });
    arbiter = live;
    onLive({});
    return openVoiceLive({
      client: runtime.client,
      roomId,
      ...(modes.liveEngine ? { liveEngine: modes.liveEngine } : {}),
      acquireMicrophone,
      deviceId: hardware()?.boundDevice?.deviceId,
      receive,
      runtime: live.receive,
      fail: (error) => {
        if (arbiter !== live) return;
        fallBack();
        fail(
          new VoiceModeReopen(
            error instanceof Error && error.message.trim()
              ? translate(m.continuingAsDictationWithReason, {
                  reason: error.message.trim(),
                })
              : translate(m.continuingAsDictation),
          ),
        );
      },
      level: onLevel,
      onSilenceChange: (silent) => {
        if (arbiter === live) onSilenceChange?.(silent);
      },
      microphone,
      channel: (opened) => {
        if (arbiter !== live) return;
        connection = opened;
        liveSessionId = opened.voiceSessionId;
        publishLive();
      },
      providerReady: (ready) => {
        if (arbiter !== live) return;
        waking = !ready;
        publishLive();
      },
      audible: live.audible,
      beforeClose: live.settle,
      soundOff: soundOff(),
      signal,
    });
  };
  const controller = new VoiceModeController({
    open: async (receive, fail, microphone) => {
      const abort = new AbortController();
      abortRef.current = abort;
      if (mode === "live")
        try {
          return await openLive(receive, fail, microphone, abort.signal);
        } catch (error) {
          if (abort.signal.aborted) throw error;
          // Not available or not ready: continue as dictation at once.
          fallBack();
          if (!modes.dictation) throw error;
        }
      ensureReplyWatcher();
      return openVoiceMode({
        client: runtime.client,
        events: runtime.voiceEvents,
        roomId,
        // The entry button is enabled only after this same policy has been
        // loaded, so the transport need not spend another startup RTT on it.

        receive,
        fail,
        signal: abort.signal,
        level: onLevel,
        onSilenceChange,
        microphone,
        onConnection: (opened) => {
          const wrapped = opened
            ? {
                ...opened,
                setSoundOff: opened.setSoundOff
                  ? (next: boolean) => {
                      if (next) {
                        replyWatcher?.clearQueue();
                        cancelSystemReplySpeech();
                      }
                      opened.setSoundOff?.(next);
                    }
                  : undefined,
                cancelReplySpeech: opened.cancelReplySpeech
                  ? (reason?: string) => {
                      replyWatcher?.clearQueue();
                      cancelSystemReplySpeech();
                      opened.cancelReplySpeech?.(reason);
                    }
                  : undefined,
              }
            : undefined;
          // Internal engine switches cancel the current player without
          // dropping the next queued reply. External controls cancel both.
          dictationConnection = opened;
          onDictationConnection?.(wrapped);
        },
        soundOff: soundOff(),
        deviceId: hardware()?.boundDevice?.deviceId,
        acquireMicrophone,
      });
    },
    send: (turn) => prepare(turn.text, turn.id)(),
    prepareSend: (turn) => prepare(turn.text, turn.id),
  });
  setController(controller);
  const unsubscribe = controller.subscribe((next) => {
    onState(next);
    if (entered()) binding(roomId)?.onChange(present(next));
  });
  const depart = () => {
    cancelSystemReplySpeech();
    void controller.pause();
    abortRef.current?.abort();
  };
  window.addEventListener("pagehide", depart);
  void controller.start();
  return () => {
    stopReplyWatcher?.();
    stopReplyWatcher = undefined;
    cancelSystemReplySpeech();
    dictationConnection?.cancelReplySpeech?.("session_close");
    dictationConnection = undefined;
    onDictationConnection?.(undefined);
    unsubscribe();
    window.removeEventListener("pagehide", depart);
    abortRef.current?.abort();
    void Promise.all([controller.pause(), controller.whenDeliverySettles()]);
    arbiter?.dispose();
    setController(undefined);
  };
}

/**
 * Drains an exiting session, then hands its final words back: to the Room
 * composer when it is mounted, otherwise to that Room's draft.
 */
export async function finishVoiceModeSession({
  before,
  binding,
  controller,
  drained,
  prefix,
  present,
  target,
}: {
  before: VoiceModeState;
  binding: () => VoiceModeRoomBinding | undefined;
  controller: VoiceModeController | undefined;
  /** Pause and delivery drain, started synchronously when the Human exits. */
  drained: Promise<unknown>;
  prefix: VoiceTurnPrefix;
  present: (
    state: VoiceModeState,
    extra: Partial<VoiceModePresentation>,
  ) => VoiceModePresentation;
  target: VoiceModeSessionTarget;
}) {
  await drained;
  const finalState = controller?.getState() ?? before;
  const composer = binding();
  if (composer)
    composer.onChange(
      present(finalState, {
        entered: false,
        expectedText: before.text,
        status: "paused",
      }),
    );
  else if (finalState.text.trim())
    keepUnsentVoiceText(target, prefix, finalState.text);
}

/** The longest an exit may hold the window before it closes regardless. */
export const voiceModeExitCeilingMs = 30_000;

const idleState: VoiceModeState = {
  status: "idle",
  text: "",
  sending: false,
  flushing: false,
};

interface Run {
  prefix: VoiceTurnPrefix;
  sourceId: string;
  startedAt: string;
  target: VoiceModeSessionTarget;
}

/**
 * Owns the one Voice Mode session for the app shell: its run, controller and
 * transport, and the snapshot the provider renders. Room composers come and
 * go through `bindings`; the session never depends on which one is mounted.
 */
export function createVoiceModeSessionEngine({
  bindings,
  deps,
  publish,
  publishLevel,
}: {
  bindings: Map<string, VoiceModeRoomBinding>;
  deps: () => {
    hardware: ReturnType<typeof useOptionalVoiceControl>;
    queryClient: QueryClient | undefined;
    runtime: TeamHubRuntime | null;
  };
  publish: (session: VoiceModeSession | undefined) => void;
  /** The microphone level arrives about every 50 ms; it skips the session. */
  publishLevel: (level: number) => void;
}) {
  let run: Run | undefined;
  let state = idleState;
  let muted = false;
  let microphoneSilent = false;
  let soundOff = false;
  let live: LiveView | undefined;
  let dictationConnection: VoiceModeConnection | undefined;
  let entered = false;
  let closing = false;
  let exitPromise: Promise<void> | undefined;
  let controller: VoiceModeController | undefined;
  let stop: (() => void) | undefined;
  const abortRef: { current: AbortController | undefined } = {
    current: undefined,
  };
  const snapshot = () =>
    publish(
      run && {
        closing,
        entered,
        live: live && liveView(),
        ...(live || !dictationConnection?.setSoundOff
          ? {}
          : { replySoundOff: soundOff }),
        microphoneSilent,
        muted,
        prefix: run.prefix,
        sourceId: run.sourceId,
        startedAt: run.startedAt,
        state,
        target: run.target,
      },
    );
  const liveView = (): VoiceModeLivePresentation => ({
    soundOff,
    thinking: Boolean(live?.thinking),
    ...(live?.connection?.voiceSessionId
      ? { voiceSessionId: live.connection.voiceSessionId }
      : {}),
    ...(live?.activeTurnId ? { activeTurnId: live.activeTurnId } : {}),
    ...(live?.toolActivities?.length
      ? { toolActivities: live.toolActivities }
      : {}),
    transcript: live?.transcript ?? [],
    waking: live?.waking ?? true,
  });
  const present = (
    current: Run,
    next: VoiceModeState,
    extra: Partial<VoiceModePresentation> = {},
  ): VoiceModePresentation => ({
    entered: true,
    text: next.text,
    heardTurns: next.heardTurns,
    speakingText: next.speakingText,
    error: next.error,
    errorCode: next.errorCode,
    status: next.status,
    microphoneActive: next.microphoneActive,
    sending: next.sending,
    flushing: next.flushing,
    sourceId: current.sourceId,
    prefix: current.prefix.body,
    ...extra,
  });

  const engine = {
    start(
      target: VoiceModeSessionTarget,
      prefix: VoiceTurnPrefix,
      modes: VoiceModeModes = { dictation: true, live: false },
    ) {
      const { hardware, queryClient, runtime } = deps();
      if (run || !runtime) return;
      const current: Run = {
        prefix,
        // Plain-http origins have no crypto.randomUUID.
        sourceId:
          globalThis.crypto?.randomUUID?.() ??
          `voice-${Date.now()}-${Math.random().toString(16).slice(2)}`,
        startedAt: new Date().toISOString(),
        target,
      };
      run = current;
      entered = true;
      muted = false;
      microphoneSilent = false;
      soundOff = false;
      live = undefined;
      dictationConnection = undefined;
      state = { ...idleState, status: "connecting" };
      snapshot();
      bindings.get(target.roomId)?.onChange(present(current, state));
      stop = runVoiceModeSession({
        abortRef,
        binding: (roomId) => bindings.get(roomId),
        entered: () => entered,
        exitByVoice: () => {
          void engine.exit();
        },
        hardware: () => deps().hardware ?? hardware,
        modes,
        muted: () => muted,
        onDictationConnection: (next) => {
          dictationConnection = next;
          snapshot();
        },
        onLevel: publishLevel,
        onLive: (next) => {
          live = next;
          snapshot();
        },
        onSilenceChange: (silent) => {
          const next = silent && !muted;
          if (next === microphoneSilent) return;
          microphoneSilent = next;
          snapshot();
        },
        onState: (next) => {
          state = next;
          if (!next.microphoneActive && microphoneSilent)
            microphoneSilent = false;
          snapshot();
        },
        prefix,
        present: (next) => present(current, next),
        queryClient,
        runtime,
        setController: (next) => {
          controller = next;
        },
        soundOff: () => soundOff,
        startedAt: current.startedAt,
        target,
      });
    },
    exit({ switchingToMeeting = false } = {}) {
      const current = run;
      if (!current || !entered) return exitPromise;
      entered = false;
      closing = true;
      const before = controller?.getState() ?? idleState;
      const exiting = controller;
      snapshot();
      closeVoicePip("voice-mode");
      bindings
        .get(current.target.roomId)
        ?.onChange(
          present(current, before, { entered: false, status: "closing" }),
        );
      // Stop the physical microphone and reply audio at once; keep the session
      // until trailing text has drained and the shared microphone lease is released.
      dictationConnection?.cancelReplySpeech?.("session_close");
      abortRef.current?.abort();
      // The window always closes: past the ceiling a stuck send or shutdown
      // stops holding it, and unsent words still return to the draft.
      const microphoneClosed = exiting?.pause();
      const drained = Promise.race([
        Promise.all([
          microphoneClosed,
          switchingToMeeting ? undefined : exiting?.whenDeliverySettles(),
        ]),
        new Promise<void>((resolve) =>
          setTimeout(resolve, voiceModeExitCeilingMs),
        ),
      ]);
      const finished = finishVoiceModeSession({
        before,
        binding: () => bindings.get(current.target.roomId),
        controller: exiting,
        drained,
        prefix: current.prefix,
        present: (next, extra) => present(current, next, extra),
        target: current.target,
      })
        .catch(() => undefined)
        .then(() => {
          stop?.();
          stop = undefined;
          run = undefined;
          closing = false;
          microphoneSilent = false;
          state = idleState;
          live = undefined;
          dictationConnection = undefined;
          publishLevel(0);
          snapshot();
        });
      // A mode switch must wait for the microphone even if the UI reaches its
      // deadline for preserving the last turn.
      exitPromise = Promise.all([finished, microphoneClosed]).then(() => {
        exitPromise = undefined;
      });
      return exitPromise;
    },
    /** A composer that mounts mid-session resumes the live presentation. */
    resume(roomId: string, binding: VoiceModeRoomBinding) {
      if (run?.target.roomId === roomId && entered)
        binding.onChange(present(run, controller?.getState() ?? state));
    },
    retry() {
      void controller?.retry();
    },
    async setMuted(next: boolean) {
      muted = next;
      if (next) microphoneSilent = false;
      snapshot();
      try {
        await controller?.setMuted(next);
      } catch {
        muted = !next;
        snapshot();
      }
    },
    /** Silences reply audio playback only; the microphone keeps listening. */
    setSoundOff(next: boolean) {
      soundOff = next;
      live?.connection?.setSoundOff(next);
      dictationConnection?.setSoundOff?.(next);
      snapshot();
    },
    dispose() {
      closeVoicePip("voice-mode");
      stop?.();
      stop = undefined;
      run = undefined;
    },
  };
  return engine;
}

export type VoiceModeSessionEngine = ReturnType<
  typeof createVoiceModeSessionEngine
>;
