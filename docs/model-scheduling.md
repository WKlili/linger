# Model Scheduling

A model serves one more request only by slowing the others, and every agent,
approval and background job on a computer shares it. One queue per endpoint
decides what reaches the model: one runtime on one computer for Codex/Claude,
and per-model local (`local:<model>`) vs BYOK (`byok`) lanes for Pi, so a
saved BYOK default never throttles or collides with a loaded local library
model. Each unit of work waits its turn by priority. Codex runs with its
sub-agents turned off, because their requests would reach the model beside the
Run's own without waiting.

| Endpoint                                                      | Starts at | Grows to |
| ------------------------------------------------------------- | --------- | -------- |
| A runtime whose models go through a gateway or key            | 1         | 8        |
| A BYOK endpoint with configured concurrency or `/props` slots | `N`       | `N`      |
| A BYOK endpoint without explicit or probed slots              | 1         | 8        |
| A runtime whose every model is on your account                | 10        | 10       |
| A computer that does not say how it reaches them              | 1         | 8        |
| A local library model with verified concurrency               | `N`       | `N`      |

BYOK scheduling uses three buckets:

1. Operator-configured `concurrency` (`1..32` in `byok.json` / Daemon CLI) pins
   the endpoint to `{ initial: N, max: N, fixed: true }`, disabling adaptive
   probing and latency/TPS downgrades.
2. When no explicit concurrency is configured on a private BYOK endpoint, the
   Daemon probes `GET <baseURL>/props` for llama.cpp's static `total_slots`
   (`1..32`) and pins that endpoint to `{ initial: N, max: N, fixed: true }`.
3. Other BYOK endpoints start at `1` and grow up to `8` via comparable-batch
   one-shot background TPS probing (`output_tokens / (last_end - ready_at)`),
   requiring two consecutive comparable trial batches to improve aggregate
   throughput before promoting one step. Rate-limit overloads pause dispatch
   through an endpoint-wide cooldown gate with a single high-priority half-open
   probe without lowering `L`.

For loaded PolyStrata models, the Daemon resolves serving slots on the same
refresh via loopback `GET /v1/status`, with `GET /props` as a fallback within
the same 300 ms HTTP budget. It skips the fallback on dial failure and reuses
the lookup until the model unloads, the endpoint changes, or the configuration
changes. A valid serving count takes precedence over the hardware cap,
effective posture, and generation probe. If the engine cannot report its
slots, the Daemon applies the discrete GPU cap for cards with at most 8 GiB of
VRAM, then the effective posture and generation probe rules. Only a pending
generation probe overlays the loaded row as `state: "loading"` with
`concurrency_probing: true` and shows `"Probing max concurrency"`. That probe
measures one or two slots when the effective configured concurrency exceeds one.

Computers that support `local_models_concurrency_probe` (`0.64.0` or later)
can report verified concurrency. The queue pins that value as both the
initial and maximum capacity and keeps it through slow requests and overload
signals. The BYOK cooldown gate applies to BYOK endpoints. Older Computers
and local models without a reported slot count use `{ initial: 1, max: 8 }`.
An already loaded model keeps its slot count while another model loads.

The number of units at once adapts to how the endpoint answers. Each request
counts at the number of units that actually ran while it was timed, not at
the limit. The confirmed limit grows only through silent background probes:
once single-unit background calls establish a baseline and no foreground,
Task, Document or compaction work is active or waiting, the queue temporarily
launches one probe wave of yieldable background calls at one unit above the
confirmed limit (on Computers that can stop a model call), without refilling
the wave above the steady-state soft limit while it settles. If every call in
the wave overlaps at the probed concurrency for at least 30% of its timed span
and stays within 1.3x of the lone-unit speed, the confirmed limit promotes
by one; if any colliding probe call slows past 1.3x or the endpoint refuses
work, the probe stops immediately and the confirmed limit stays unchanged, and
a wave with only brief overlap aborts inconclusively without recording a
ceiling.
This rule applies to API-link endpoints using latency-based adaptation,
including local gateways without a reported slot count. A noisy endpoint whose normal per-call
latency occasionally exceeds 1.3x its lone-call median backs off conservatively
and retries after the ceiling cooldown rather than risking background
saturation. If
higher work arrives during a probe, the probe aborts at once and swaps out the
extra background calls so interactive work never pays for an unconfirmed limit. In
steady state, when requests at the confirmed limit get clearly slower (past
1.8x) it gives one back, and when the endpoint refuses work (rate limited,
overloaded, or a call runs out of time) it halves and holds off probing for a
minute. Speed is compared per
thousand new prompt tokens, so a long prompt does not look like a busy
endpoint. A number that failed a probe or had to be given back is not probed
again for five minutes; if that retry fails as well, the wait doubles, up to
half an hour. What it learns lasts until the service restarts or the runtime's
models change.

The current confirmed concurrency is the hard limit. Recording questions and
notes, conversation Runs and standalone approvals can use every confirmed
place. A delegated Task can also use every place on a verified local model.
Two Tasks, or a chat and a Task, can therefore run together on a two-slot
local model. Other work uses the soft limit, `max(1, hard - 1)`, measured
against the total active count. A subscription endpoint with ten places
admits up to nine Tasks and keeps the tenth available for interactive work.
Fixed and adaptive BYOK endpoints also keep this reserve.

The queue considers waiters by priority and arrival order and admits the first
one that can use an available place. A Document and a Task both have rank 12.
On a verified local endpoint a Document waiting at its soft cap lets the Task
behind it use the last place. Routines and follow-ups retain rank 11 and can
ask an active Task to yield. Each Context runs one Operation at a time.

| Work in priority order        | Unit                                                                                                                                                             |
| ----------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Tool approval                 | The review borrows the reviewed Run's place on the same endpoint. A standalone review queues first.                                                              |
| Recording questions and notes | A question in a recording's Ask tab, and the quick notes written when a recording ends.                                                                          |
| Chat                          | A Human's message, a Human's answer to a card, and a request sent to the Agent from a recording's Ask tab.                                                       |
| Conversation work             | Task callbacks, agent messages, automatic follow-ups, routines and proactive Runs share one priority.                                                            |
| Tasks and documents           | Task and document Runs share one priority.                                                                                                                       |
| Compaction                    | An idle conversation's session compaction and Voice Live rolling summary calls (`voice_live_summary`). New work for an idle conversation cancels its compaction. |
| Background                    | Agent memory, user memory, profile, insights and wiki refresh, in descending priority.                                                                           |

Each confirmed place is free, active or warm. Only active leases count toward
capacity and probe measurements. When a conversation turn completes cleanly
on a local GPU with at most 16 GiB, its place stays warm for 20 seconds at any
concurrency limit. On a single-slot (`limit = 1`) BYOK or managed local
endpoint (including local GPUs above 16 GiB and standby local models), a
foreground turn also holds a 20-second quiet window so lower-priority
background work does not steal the sole slot between consecutive turns; when
the endpoint's effective limit is 2 or more (and the model has no `<= 16 GiB`
VRAM hold), single-slot foreground warmth clears immediately so multi-slot
endpoints run foreground and background work concurrently. The queue identifies
a conversation by tenant, Agent and Context, including the native session ID
when available. Compaction rewrites the prefix and has no chat affinity.
Subscription and generic cloud API conversation turns have zero foreground hold
time.

A waiter first takes a warm place with matching affinity (or, for
`voice_live_summary`, an idle warm place owned by the same tenant and Agent's
`voice_live` `warmGroup`), then a free place. When a `voice_live_summary`
reuses its own Agent's idle warm place, releasing the summary restores only
the remaining unexpired portion of the original foreground hold without
extending its deadline, so waiting Tasks are neither blocked past the original
quiet window nor able to sneak in early. With only other owners' warm places
available, higher-priority work and interactive peers take over immediately.
Lower-priority switching work waits for a place's protection to expire. A chat
warming one place on a two-slot model leaves the other place available
immediately, subject to the waiter's capacity policy. Speculative warm-up calls
(`skipWhenSingleSlotBusy`) fail fast without enqueueing or preempting running
work when a single-slot endpoint already has an active lease or active BYOK
cooldown.

Each acquire or resume fixes its locality deadline when it joins the queue.
It can wait for cache locality for at most the longer of the endpoint's
effective foreground hold and its one-second chain hold. Once that deadline
passes, the waiter can take a warm place even if another chat or chain has
refreshed it. Active leases, capacity caps, higher-ranked eligible waiters and
BYOK cooldown still govern admission. One endpoint timer wakes the queue at the
next expiry.

A failed, unsent, yielded or suspended operation releases its place cold,
except that a single-slot `voice_live` turn preserves the 20-second quiet
window across recoverable `failed` and `output_limited` outcomes (even on
stateless retries without affinity) while cancellations, aborts, timeouts,
rate limits, and unavailable outcomes release cold immediately. Disconnects,
model unloads, and BYOK cooldown invalidate cached places. Concurrent models
sharing a lane keep their own warm-place affinity and hold times without
invalidating each other. A smaller confirmed limit discards excess warmth while
active leases finish normally.

When conversation work or anything before it is first in line and cannot
start, it swaps out the lowest-priority work below it on that endpoint, one
unit at a time and at any limit. A background model call goes first: the
Computer stops the call, the waiting work starts once the Computer confirms
the stop, and the call queues again at its priority to run the same attempt
later, without counting it as a failed try. A Computer before release 0.53.0
cannot stop one call, so there the waiting work waits for it. Otherwise the
work asks the lowest-priority running Run below it on that endpoint to yield.
A recording question can swap out a chat, a chat can swap out a routine, and any conversation Run can swap out a Task. Routines and
proactive Runs rank above Tasks on purpose: a routine that comes due or a
reminder the user asked for runs on time instead of waiting for a long Task,
and the Task gives up its current turn for it. Work of one
priority never swaps out its own kind. A Run can yield once the Runtime has a
resumable native session and the Run has produced model output, its thinking
included, or a tool event since it last started or resumed. Its original input
is then in its history, and every resume makes some progress before the Run
can be swapped out again. A pending tool approval or human interaction is
answered before yielding. The waiting work starts after the Computer confirms
cleanup. A Run that finishes on its own while it is asked to yield completes
normally. The yielded Run keeps its ID, running status and claim while it
waits, and continues in the same session when admitted again. A user stop
still ends it. A yield the Computer has not finished after 90 seconds no
longer blocks other swaps: the Agent Service logs it, does not ask that Run
again, and lets the waiting work ask the next Run below it. A Task the user
stopped keeps its place until its Computer confirms the stop, so a chat
cannot start beside it, but for at most the cancel timeout plus 45 seconds;
then the Agent Service ends it, logs the unconfirmed stop and frees the place.
If a yielded Run's cleanup cannot be confirmed, the Computer refuses further
work on that Runtime until it restarts. Other stops only report the unknown
cleanup. A recording question, its notes, an approval and a compaction are
never interrupted, so waiting work may still wait for one of them.

Each running Operation holds one place across its tool calls. Within a Room
conversation, a chat does not wait behind non-chat work of that conversation.
If a non-chat Run has not yet been sent to its Runtime — before claim, waiting
for a place, or waiting to resume after a yield — the waiting Run returns to
the queue and the chat is claimed first. If the Run has already reached its
Runtime, the chat steers into it from any of the Room's Inboxes and raises the
Run's priority to chat, so it can swap out lower work ahead of it. The priority
never drops while the Run lives. Task and document Runs keep theirs. Eligible
work at the same priority starts in arrival order. When interactive work has
waited 30 seconds for a place, the Agent Service log names the Runs holding
places and why none of them can yield.

Wiki and Memory chains keep their steps in order on one endpoint. Each model
attempt releases its place when the Runtime answers or the step is swapped
out. A waiting chat can start before the next step, retry or correction, even
at a hard limit of one. The chain then continues with the results of its
completed steps. A successful background step keeps its own place warm for up
to one second. The chain signal identifies its next step and releases protection
when the chain ends. A peer can use another free place immediately. Once a
higher-priority call takes over the warm place, the next step competes in its
usual priority and arrival order.

Time limits count running time. A model call's timeout starts when the
Runtime starts the attempt, so waiting for a place, also while other work was
swapped in, does not count. A recording question or its notes may therefore
wait for a place up to the five minutes TeamHub keeps any model call open. A
Wiki refresh's 150-minute budget counts only the time at least one of its
model attempts holds a place. Because TeamHub waits at most four hours for the
whole refresh, a refresh also starts no new step after three and a half hours
and publishes what it has accepted.

Every model call is retried and corrected in one place. A timeout, a reply past
its length cap or a runtime failure is tried again after a pause, and an answer
that does not fit its schema or its caller's checks is sent back with the
reason. How many tries a call gets depends on its kind.

<sub>The queue only admits work; within a Room conversation, a chat may join
the reply in progress or go ahead of queued non-chat work, while chats keep
their order.</sub>
