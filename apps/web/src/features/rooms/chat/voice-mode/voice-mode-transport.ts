import type {
  LocalAudioTrack,
  RemoteParticipant,
  RemoteTrack,
  RemoteTrackPublication,
  Room,
} from "livekit-client";
import { teamHubData } from "@/features/teamhub/teamhub-api";
import { type TeamHubClient } from "@/features/teamhub/teamhub-client";
import {
  VoiceRequestScope,
  waitForVoiceDelay,
} from "@/features/teamhub/voice-request-scope";
import type {
  TeamHubVoiceSession,
  TeamHubVoiceTranscriptEvent,
} from "@/features/teamhub/teamhub-types";
import type {
  VoiceEventFeed,
  VoiceEventTransport,
} from "@/features/teamhub/voice-event-transport";
import type {
  VoiceModeConnection,
  VoiceModeEvent,
  VoiceModeMicrophone,
  VoiceModeReplyResult,
  VoiceModeReplySpeech,
} from "./voice-mode-controller";
import {
  describeVoiceAsrFailure,
  resolveVoiceAsrFailureTerminal,
} from "@/features/rooms/voice-control/voice-asr-failure";
import {
  bounded,
  openVoiceMicrophone,
  publishVoiceMicrophone,
  setVoiceMicrophoneMuted,
} from "@/features/rooms/voice-control/voice-media-connection";
import {
  acquireVoiceMicrophone,
  closeAbandonedVoiceSession,
  closeVoiceSessionQuietly,
  observeAudioLevel,
  sessionReadinessFailure,
} from "./voice-media-room";
import { asError } from "@linger/service-kit";
import {
  VoiceModeDisconnectedError,
  VoiceModeFailureError,
} from "./voice-mode-errors";
import { translate } from "@/i18n/language";
import { voiceSessionMessages as m } from "./voice-session.messages";

export const voiceDictationTtsTopic = "linger.voice.dictation.tts";
export const voiceDictationReplyTrack = "linger-dictation-reply";
const publisherPrefix = "publisher-";

export async function openVoiceMode(input: {
  client: TeamHubClient;
  /** The accepted transcript and turns arrive through the shared event feed. */
  events: VoiceEventTransport | undefined;
  roomId: string;
  acquireMicrophone: () => Promise<() => Promise<void>>;
  deviceId?: string;
  /** The microphone that actually opened, for the bound-device setting. */
  adoptDevice?: (deviceId: string | undefined) => void;
  receive: (event: VoiceModeEvent) => void;
  fail: (error: unknown) => void;
  level: (level: number) => void;
  onSilenceChange?: (silent: boolean) => void;
  microphone?: (microphone: VoiceModeMicrophone | undefined) => void;
  /** Notified once the dictation connection is ready for reply playback controls. */
  onConnection?: (connection: VoiceModeConnection | undefined) => void;
  /** Initial speaker mute state for non-Live reply audio playback. */
  soundOff?: boolean;
  signal: AbortSignal;
}): Promise<VoiceModeConnection> {
  const requests = new VoiceRequestScope();
  const { client, signal } = input;
  signal.throwIfAborted();
  const livekitModulePromise = import("livekit-client");
  const release = await acquireVoiceMicrophone(input.acquireMicrophone, signal);
  let session: TeamHubVoiceSession | undefined;
  let room: Room | undefined;
  let track: LocalAudioTrack | undefined;
  let meter: (() => void) | undefined;
  let replyTrack: RemoteTrack | undefined;
  let replyAudio: HTMLAudioElement | undefined;
  let soundOff = input.soundOff ?? false;
  let replyVolume = 1;
  let closed = false;
  let stopping = false;
  let closing: Promise<void> | undefined;
  const encoder = new TextEncoder();
  const fromRuntime = (participant: RemoteParticipant | undefined) =>
    participant !== undefined &&
    !participant.identity.startsWith(publisherPrefix);
  const attachReplyTrack = (remote: RemoteTrack) => {
    if (closed || stopping || signal.aborted) return;
    if (!replyAudio) {
      replyAudio = document.createElement("audio");
      replyAudio.autoplay = true;
      replyAudio.hidden = true;
      document.body.append(replyAudio);
    }
    replyAudio.muted = soundOff;
    replyAudio.volume = replyVolume;
    remote.attach(replyAudio);
    void room?.startAudio?.().catch(() => undefined);
    void replyAudio.play?.().catch(() => undefined);
    replyTrack = remote;
  };
  const detachReplyAudio = () => {
    replyTrack = undefined;
    if (replyAudio) {
      replyAudio.srcObject = null;
      replyAudio.remove();
      replyAudio = undefined;
    }
  };
  const decoder = new TextDecoder();
  let activeSpeechWaiter:
    | {
        messageId: string;
        resolve: (result: VoiceModeReplyResult) => void;
        timer: ReturnType<typeof setTimeout>;
      }
    | undefined;
  const settleActiveSpeech = (
    messageId?: string,
    state: VoiceModeReplyResult = "idle",
  ) => {
    if (!activeSpeechWaiter) return;
    if (messageId && activeSpeechWaiter.messageId !== messageId) return;
    const current = activeSpeechWaiter;
    activeSpeechWaiter = undefined;
    clearTimeout(current.timer);
    current.resolve(state);
  };
  const publishTtsControl = (
    payload: Record<string, unknown>,
    onFailure?: () => void,
  ): boolean => {
    if (closed || stopping || signal.aborted || !room?.localParticipant) {
      return false;
    }
    const publishData = room.localParticipant.publishData;
    if (typeof publishData !== "function") return false;
    void publishData
      .call(room.localParticipant, encoder.encode(JSON.stringify(payload)), {
        reliable: true,
        topic: voiceDictationTtsTopic,
      })
      .catch(() => {
        onFailure?.();
      });
    return true;
  };
  let feed: VoiceEventFeed | undefined;
  let turnAcknowledgement: ReturnType<typeof acknowledgement> | undefined;
  let hasDraft = false;
  let pendingCommitId: string | undefined;
  let runtimeIdentity: string | undefined;
  let readinessFailure: Error | undefined;
  let expectedTrackSid: string | undefined;
  let inputStartedOffsetMs: number | undefined;
  const feedAbort = new AbortController();
  // The Runtime sets linger.voice_asr_loading while a local speech model is
  // still loading; a Runtime without the attribute is always ready.
  let speechLoading = false;
  const reportSpeechLoading = (attributes: Record<string, string>) => {
    const loading = attributes["linger.voice_asr_loading"] === "1";
    if (loading === speechLoading || closed || stopping) return;
    speechLoading = loading;
    input.receive({ kind: "loading", loading });
  };
  const cutAudio = () => {
    settleActiveSpeech();
    meter?.();
    meter = undefined;
    track?.stop();
    detachReplyAudio();
    input.level(0);
    input.onSilenceChange?.(false);
    input.microphone?.(undefined);
    input.onConnection?.(undefined);
  };
  const detachInput = async () => {
    cutAudio();
    // Unpublish is the media boundary; TeamHub owns the resulting drain state.
    if (room && track)
      await bounded(
        room.localParticipant.unpublishTrack(track).then(() => undefined),
        3_000,
      );
  };
  // Page departure must stop the microphone synchronously, even while a request waits.
  signal.addEventListener("abort", cutAudio, { once: true });
  try {
    signal.throwIfAborted();
    const events = input.events;
    if (!events) throw new Error(translate(m.transcriptionUnavailable));
    const creating = teamHubData(
      client.api.POST("/v0/rooms/{roomId}/voice-sessions", {
        params: { path: { roomId: input.roomId } },
        body: { purpose: "chat_dictation" },
      }),
    );
    closeAbandonedVoiceSession(
      client,
      creating,
      () => closed || signal.aborted,
    );
    const livekit = await livekitModulePromise;
    // Start the real browser microphone while TeamHub provisions the session.
    // Its track can then publish as soon as the credential and Room are ready,
    // instead of adding getUserMedia latency after both network round trips.
    const opening = openVoiceMicrophone(livekit, input.deviceId, signal);
    void opening.then(
      (opened) => {
        if (closed || signal.aborted) opened.stop();
        else track = opened;
      },
      () => undefined,
    );
    session = await bounded(creating, 5_000, signal);
    signal.throwIfAborted();
    if (session.purpose !== "chat_dictation")
      throw new Error(translate(m.dictationNotConfirmed));
    const sessionId = session.id;
    const media = await publishVoiceMicrophone({
      livekit,
      client,
      voiceSessionId: sessionId,
      microphone: opening,
      signal,
      observe(created, RoomEvent, credential) {
        room = created;
        const subscribeReply = (
          publication: RemoteTrackPublication,
          participant: RemoteParticipant,
        ) => {
          if (
            publication.trackName === voiceDictationReplyTrack &&
            fromRuntime(participant)
          )
            publication.setSubscribed(true);
        };
        if (RoomEvent.TrackPublished) {
          created.on(RoomEvent.TrackPublished, subscribeReply);
        }
        if (RoomEvent.TrackSubscribed) {
          created.on(
            RoomEvent.TrackSubscribed,
            (remote, publication, participant) => {
              if (
                publication.trackName === voiceDictationReplyTrack &&
                fromRuntime(participant)
              ) {
                runtimeIdentity = participant.identity;
                attachReplyTrack(remote);
              }
            },
          );
        }
        if (RoomEvent.TrackUnsubscribed) {
          created.on(RoomEvent.TrackUnsubscribed, (remote) => {
            if (remote === replyTrack) detachReplyAudio();
          });
        }
        if (RoomEvent.DataReceived) {
          created.on(
            RoomEvent.DataReceived,
            (payload, participant, _kind, topic) => {
              if (
                topic !== voiceDictationTtsTopic ||
                !participant ||
                !fromRuntime(participant)
              ) {
                return;
              }
              let parsed: unknown;
              try {
                parsed = JSON.parse(decoder.decode(payload));
              } catch {
                return;
              }
              if (
                !parsed ||
                typeof parsed !== "object" ||
                Array.isArray(parsed)
              ) {
                return;
              }
              const record = parsed as {
                type?: unknown;
                state?: unknown;
                message_id?: unknown;
              };
              if (record.type !== "tts_state") return;
              const messageId =
                typeof record.message_id === "string"
                  ? record.message_id
                  : undefined;
              if (record.state === "speaking") {
                if (
                  activeSpeechWaiter &&
                  (!messageId || messageId === activeSpeechWaiter.messageId)
                ) {
                  clearTimeout(activeSpeechWaiter.timer);
                  const waitingId = activeSpeechWaiter.messageId;
                  activeSpeechWaiter.timer = setTimeout(
                    () => settleActiveSpeech(waitingId),
                    120_000,
                  );
                }
                return;
              }
              if (record.state === "idle" || record.state === "interrupted") {
                settleActiveSpeech(messageId, record.state);
              }
            },
          );
        }
        created.on(RoomEvent.Disconnected, () => {
          settleActiveSpeech();
          if (!closed && !stopping)
            input.fail(
              new VoiceModeDisconnectedError(translate(m.connectionLost)),
            );
        });
        created.on(RoomEvent.MediaDevicesError, (error) => {
          if (!closed && !stopping) input.fail(error);
        });
        created.on(
          RoomEvent.ParticipantAttributesChanged,
          (attributes, participant) => {
            if (!participant.isAgent) return;
            const currentAttributes = {
              ...participant.attributes,
              ...attributes,
            };
            const generation = String(credential.generation);
            const readyForCurrentTrack =
              currentAttributes["linger.voice_ready_generation"] ===
                generation &&
              (!expectedTrackSid ||
                currentAttributes["linger.voice_ready_track"] ===
                  expectedTrackSid);
            const agentFailure = extractAgentFailure(
              currentAttributes,
              generation,
            );
            // A Runtime failure can happen before it publishes readiness. Learn
            // the trusted Agent identity from the generation-scoped signal so the
            // user sees the provider error instead of waiting for a generic timeout.
            if (readyForCurrentTrack || agentFailure)
              runtimeIdentity = participant.identity;
            if (participant.identity !== runtimeIdentity) return;
            reportSpeechLoading(currentAttributes);
            if (!closed && !stopping && agentFailure) {
              readinessFailure = new VoiceModeFailureError(
                describeVoiceAsrFailure(agentFailure.code),
                agentFailure.code,
              );
              input.fail(readinessFailure);
            }
          },
        );
        created.on(RoomEvent.ParticipantDisconnected, (participant) => {
          if (!closed && !stopping && runtimeIdentity === participant.identity)
            input.fail(
              new VoiceModeDisconnectedError(
                translate(m.recognitionDisconnected),
              ),
            );
        });
      },
      ended() {
        if (!closed && !stopping)
          input.fail(
            new VoiceModeDisconnectedError(
              translate(m.microphoneDisconnectedKept),
            ),
          );
      },
    });
    const { credential, publication } = media;
    track = media.track;
    expectedTrackSid = publication.trackSid;
    for (const participant of media.room.remoteParticipants?.values?.() ?? []) {
      for (const remotePub of participant.trackPublications?.values?.() ?? []) {
        if (
          remotePub.trackName === voiceDictationReplyTrack &&
          fromRuntime(participant)
        ) {
          remotePub.setSubscribed(true);
          if (remotePub.track) attachReplyTrack(remotePub.track);
        }
      }
    }
    input.adoptDevice?.(track.mediaStreamTrack.getSettings().deviceId);
    meter = observeAudioLevel(track.mediaStreamTrack, input.level, {
      onSilenceChange: input.onSilenceChange,
    });
    // Local capture is usable independently of the Runtime readiness handshake.
    // Expose mute now, while transcription continues connecting in the background.
    const microphone: VoiceModeMicrophone = {
      async setMuted(muted) {
        if (stopping || closed || signal.aborted || !track) return;
        await setVoiceMicrophoneMuted(track, muted);
      },
    };
    input.microphone?.(microphone);
    // Turns are acknowledged once, however often the feed delivers them.
    const seenTurns = new Set<string>();
    let feedActivity = false;
    const accept = (event: TeamHubVoiceTranscriptEvent) => {
      if (event.voice_session_id !== sessionId || event.lane !== "live") return;
      if (event.kind === "dictation_turn") {
        feedActivity = true;
        if (!seenTurns.has(event.id)) {
          seenTurns.add(event.id);
          turnAcknowledgement?.resolve();
        }
        hasDraft = false;
        input.receive({
          kind: "turn",
          id: event.id,
          text: event.text,
          endOffsetMs: event.end_offset_ms,
        });
      } else if (event.kind === "speech") {
        feedActivity = true;
        hasDraft = true;
        input.receive({
          kind: "speech",
          id: event.id,
          text: event.text,
          endOffsetMs: event.end_offset_ms,
        });
      }
    };
    // Start the transcript feed immediately after publishing. The Runtime can
    // successfully transcribe before the readiness attributes reach
    // TeamHub; blocking the feed on that projection made real
    // speech disappear behind the readiness timeout. The shared feed retries
    // failed reads itself, so a slow read no longer ends the session (M11-N3).
    feed = events.subscribe({
      voiceSessionId: sessionId,
      onTranscriptPage(page) {
        for (const event of page.items) accept(event);
        if (page.partial_transcript) {
          feedActivity = true;
          hasDraft = true;
        }
        input.receive({
          kind: "partial",
          text: page.partial_transcript ?? "",
          endOffsetMs: page.partial_end_offset_ms ?? 0,
        });
      },
      onEvents(page) {
        for (const item of page.items)
          if (item.transcript) accept(item.transcript);
      },
      onMode() {},
      onAccessLost() {
        if (!closed && !stopping)
          input.fail(new Error(translate(m.accessLost)));
      },
    });
    const readyDeadline = Date.now() + 15_000;
    for (;;) {
      if (readinessFailure) throw readinessFailure;
      const current = await requests.run(
        (requestSignal) =>
          teamHubData(
            client.api.GET("/v0/voice-sessions/{voiceSessionId}", {
              params: { path: { voiceSessionId: sessionId } },
              signal: requestSignal,
            }),
          ),
        signal,
      );
      if (current.purpose !== "chat_dictation")
        throw new Error(translate(m.authorizationChanged));
      inputStartedOffsetMs = current.input_started_offset_ms;
      const runtimeFailureCode = current.runtime_failure_code?.trim();
      if (
        runtimeFailureCode &&
        resolveVoiceAsrFailureTerminal(
          runtimeFailureCode,
          current.runtime_failure_terminal,
        )
      )
        throw new VoiceModeFailureError(
          describeVoiceAsrFailure(runtimeFailureCode),
          runtimeFailureCode,
        );
      const failure = sessionReadinessFailure(current);
      if (failure)
        throw new VoiceModeFailureError(
          translate(m.runtimeUnavailable, { code: failure }),
          failure,
        );
      if (current.input_ready_generation === credential.generation) {
        for (const participant of media.room.remoteParticipants.values())
          if (
            participant.isAgent &&
            participant.attributes["linger.voice_ready_generation"] ===
              String(credential.generation) &&
            participant.attributes["linger.voice_ready_track"] ===
              publication.trackSid
          ) {
            runtimeIdentity = participant.identity;
            reportSpeechLoading(participant.attributes);
          }
        // TeamHub verifies the active publisher, microphone track, generation
        // and fresh trusted-agent readiness. The Runtime may be hidden from
        // browser participants, so its local visibility cannot gate readiness.
        break;
      }
      if (feedActivity) break;
      if (Date.now() >= readyDeadline)
        throw new VoiceModeFailureError(
          translate(m.runtimeNotReady, { seconds: 15 }),
          "runtime_not_ready",
        );
      await waitForVoiceDelay(200, signal);
      signal.throwIfAborted();
    }
    const commit = async () => {
      pendingCommitId ??=
        globalThis.crypto?.randomUUID?.() ??
        `voice-commit-${Date.now()}-${Math.random().toString(16).slice(2)}`;
      const accepted = acknowledgement(
        15_000,
        translate(m.finalTextMissing),
        feedAbort.signal,
      );
      // Register before POST: a fast Runtime may publish its final before the
      // HTTP receipt arrives. The receipt alone never makes partial text final.
      turnAcknowledgement = accepted;
      try {
        await bounded(
          teamHubData(
            client.api.POST(
              "/v0/voice-sessions/{voiceSessionId}/dictation-commit",
              {
                params: { path: { voiceSessionId: sessionId } },
                body: { request_id: pendingCommitId },
              },
            ),
          ),
          5_000,
          feedAbort.signal,
        );
        await accepted.promise.catch((error: unknown) => {
          if (hasDraft || feedAbort.signal.aborted) throw error;
        });
        pendingCommitId = undefined;
      } finally {
        if (turnAcknowledgement === accepted) turnAcknowledgement = undefined;
        accepted.dispose();
      }
    };
    const connection: VoiceModeConnection = {
      commit,
      setMuted: microphone.setMuted,
      setSoundOff(next: boolean) {
        soundOff = next;
        if (replyAudio) replyAudio.muted = next;
        if (next) {
          settleActiveSpeech();
          publishTtsControl({ type: "tts_cancel", reason: "sound_off" });
        }
      },
      speakReply(request: VoiceModeReplySpeech) {
        if (request.volume !== undefined && Number.isFinite(request.volume)) {
          replyVolume = Math.max(0, Math.min(1, request.volume));
          if (replyAudio) replyAudio.volume = replyVolume;
        }
        if (soundOff || closed || stopping || signal.aborted) {
          return Promise.resolve("idle" as const);
        }
        const packet: Record<string, unknown> = {
          type: "tts_speak",
          message_id: request.messageId,
          text: request.text,
        };
        if (request.modelId) packet.model_id = request.modelId;
        if (request.voice) packet.voice = request.voice;
        if (request.speed !== undefined) packet.speed = request.speed;
        settleActiveSpeech();
        const published = publishTtsControl(packet, () =>
          settleActiveSpeech(request.messageId),
        );
        if (!published) {
          return Promise.resolve("idle" as const);
        }
        return new Promise<VoiceModeReplyResult>((resolve) => {
          const timer = setTimeout(
            () => settleActiveSpeech(request.messageId),
            120_000,
          );
          activeSpeechWaiter = {
            messageId: request.messageId,
            resolve,
            timer,
          };
        });
      },
      cancelReplySpeech(reason?: string) {
        settleActiveSpeech();
        publishTtsControl({
          type: "tts_cancel",
          ...(reason ? { reason } : {}),
        });
      },
      close() {
        if (closing) return closing;
        settleActiveSpeech();
        publishTtsControl({ type: "tts_cancel", reason: "session_close" });
        stopping = true;
        closing = (async () => {
          let failure: unknown;
          const drain = new AbortController();
          const drainTimer = setTimeout(() => {
            drain.abort(new Error(translate(m.shutdownUnconfirmed)));
          }, 15_000);
          const drainSignal = AbortSignal.any([feedAbort.signal, drain.signal]);
          try {
            await detachInput();
            for (;;) {
              const current = await requests.run(
                (requestSignal) =>
                  teamHubData(
                    client.api.GET("/v0/voice-sessions/{voiceSessionId}", {
                      params: { path: { voiceSessionId: sessionId } },
                      signal: requestSignal,
                    }),
                  ),
                drainSignal,
              );
              if (
                current.id !== sessionId ||
                current.purpose !== "chat_dictation" ||
                current.credential_generation !== credential.generation
              )
                throw new Error(translate(m.identityChanged));
              const started = current.input_started_offset_ms;
              const ended = current.input_ended_offset_ms;
              if (
                started !== undefined &&
                ended !== undefined &&
                started >= (inputStartedOffsetMs ?? 0) &&
                ended >= started
              )
                break;
              if (current.last_failure_code || current.status === "closed")
                throw new Error(translate(m.shutdownUnconfirmed));
              await waitForVoiceDelay(200, drainSignal);
              drainSignal.throwIfAborted();
            }
            // Persisted track_ended follows accepted transcript callbacks, so
            // one read of the feed after it confirms the last words and turn.
            await feed!.catchUp(drainSignal);
          } catch (error) {
            failure = error;
          } finally {
            clearTimeout(drainTimer);
            closed = true;
            feedAbort.abort();
            feed?.();
            requests.cancel();
            signal.removeEventListener("abort", cutAudio);
            await bounded(room!.disconnect(), 3_000).catch(() => undefined);
            try {
              await teamHubData(
                client.api.DELETE("/v0/voice-sessions/{voiceSessionId}", {
                  params: { path: { voiceSessionId: sessionId } },
                  signal: AbortSignal.timeout(5_000),
                  keepalive: true,
                }),
              );
            } finally {
              await bounded(release(), 3_000).catch(() => undefined);
            }
          }
          if (failure) throw asError(failure);
        })();
        return closing;
      },
    };
    input.onConnection?.(connection);
    return connection;
  } catch (error) {
    closed = true;
    stopping = true;
    feedAbort.abort();
    feed?.();
    requests.cancel();
    cutAudio();
    if (room) await bounded(room.disconnect(), 3_000).catch(() => undefined);
    signal.removeEventListener("abort", cutAudio);
    try {
      if (session) await closeVoiceSessionQuietly(client, session.id);
    } finally {
      await release();
    }
    throw error;
  }
}

function extractAgentFailure(
  attributes: Record<string, string>,
  generation: string,
): { code: string | undefined } | undefined {
  const asrCode = attributes["linger.voice_asr_failure_code"]?.trim();
  if (
    asrCode &&
    attributes["linger.voice_asr_failure_generation"] === generation &&
    resolveVoiceAsrFailureTerminal(
      asrCode,
      attributes["linger.voice_asr_failure_terminal"],
    )
  ) {
    return { code: asrCode };
  }
  if (
    Boolean(attributes["linger.voice_dictation_failure"]) &&
    attributes["linger.voice_dictation_failure_generation"] === generation
  ) {
    return {
      code:
        attributes["linger.voice_dictation_failure_code"]?.trim() || undefined,
    };
  }
  return undefined;
}

function acknowledgement(
  milliseconds: number,
  message: string,
  signal: AbortSignal,
) {
  let settled = false;
  let resolve!: () => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<void>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  const finish = (error?: unknown) => {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    signal.removeEventListener("abort", abort);
    if (error !== undefined) reject(error);
    else resolve();
  };
  const abort = () =>
    finish(
      signal.reason ?? new DOMException("Voice input closed", "AbortError"),
    );
  const timer = setTimeout(() => finish(new Error(message)), milliseconds);
  signal.addEventListener("abort", abort, { once: true });
  if (signal.aborted) abort();
  // The network operation may still be pending when the deadline/abort fires.
  // Its owner awaits this same promise afterwards; avoid an unhandled rejection.
  void promise.catch(() => undefined);
  return { promise, resolve: () => finish(), dispose: () => finish() };
}
