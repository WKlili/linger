# Agent Service: Agent lifecycle and Runtime execution

The `agent` role of Node Services: Hono/TypeScript Agent
management and TeamHub callbacks. `src/agent/main.ts` exports
`startAgentService`, which mounts the Agent routes and the Runner Gateway
WebSocket on the host's shared listener. Host rules live in
`apps/node-services/AGENTS.md`; paths below are relative to
`apps/node-services`.

## Active Execution Context V0 Authority

Ordinary Room execution uses Local Run plus live-latest reads, without
Invocation admission or exact Document input staging. Preserve the current
orchestration and Human notification prompts. Dedicated delegated actions remain
separate; their Invocation identities must not enter the ordinary Room path.

Never restore Room-owned Artifact identity, per-replacement automatic Version
creation, or an Artifact write authority beside the unified Document module.

When older Agent documentation conflicts with the records above, the records
take precedence.

Cascaded Live may recover a resident session by resending full history.
The worker passes the remaining timeout and `allow_retry: false` on that
request. The Live route must not retry it again, with or without tools.

## Common Commands

- `pnpm --filter @linger/node-services exec vitest run <test-file>`: run
  one test.
- `pnpm --filter @linger/node-services exec vitest run --project agent`:
  run the Agent suite; `--project agent-process` runs the real process suite.
- `pnpm --filter @linger/node-services typecheck`: typecheck Node Services,
  including the Agent feature catalog check.
- `make check-node-services`: run the boundary gate.

- Keep model/provider behavior behind the existing runtime interfaces. The only
  exception is `src/runtime-model-call.ts`: a stateless prompt on the owner's
  Agent Runtime (Codex, Claude, Pi, or Antigravity) through the
  Daemon's one-shot `model.invoke`, for tool-less service work such as Agent
  Memory, also used by Memory, by the LLM Wiki, and exposed
  to TeamHub as `POST /v1/model-calls`. On Computer 0.67.0 or later
  (`FIRST_ANTIGRAVITY_MODEL_INVOKE_COMPUTER_VERSION`), an Antigravity owner
  runs on Antigravity (tool-free, without workspace mode), falling back to
  Claude and then Codex on the same Computer when Antigravity is unavailable
  (such as on older Computers). Agent Memory supports Codex, Claude, Pi, and
  Antigravity (reading Antigravity native transcripts on Computer 0.67.0 or
  later, `FIRST_ANTIGRAVITY_HISTORY_COMPUTER_VERSION`).
  It is not a Runtime turn and never creates a Context, Local Run, or
  Operation. Callers name an owner (or an Agent placement) and a reasoning
  effort; never add a model name, gateway, or model environment variable. Pi
  stays on Pi, on whatever model Pi defaults to, and never falls back to
  Codex or Claude. Pi and Antigravity serve structured and text calls without
  tools; workspace mode remains on Codex and Claude.
  Each background (non-interactive) call that ran on an Another Me's Computer
  and completed, or failed for a reason other than an offline Computer, a
  stopped call, a call the Daemon canceled (its connection closed or it is
  shutting down) or a missing Another Me, is reported once per execution to
  TeamHub's `POST /v0/agent-runtime/another-me/background-calls` with a
  reason code mapped from the error kind and the Daemon's structured outcome,
  never its text. The report is fire-and-forget off the caller's path; a
  failed one, including a TeamHub without the route, only logs
  `model_call.background_report_failed`. TeamHub counts the failures in a row
  and the Another Me Chat shows a banner from the third until the next
  completed call.
- TeamHub owns persisted Agent Runtime configuration, Execution Context,
  accepted input, Inbox cursor, Local Run, RuntimeSession, Runtime status,
  Local Computer and Agent placement state. Agent Runners and Operations live
  only in the Runner Gateway's memory. Agent
  Service accesses it only through generated domain APIs and must not create a
  second production persistence authority.
- Persisted Agent configuration contains canonical serializable JSON only.
  Never persist archives, secrets, live clients, callbacks, or caller-owned host
  paths. Existing inline tools remain a process-local test seam and are not
  accepted by the Agent Management HTTP protocol.
- The executor registry (`ExecutorRegistry`, behind the `AgentManager`
  contract) owns Agent identities, restore, preparation, deletion, and the
  per-Context-key state that outlives one Context instance. Each Context
  instance is one `ContextExecutor`: its residency transitions, feature
  composition, serialized admission boundary, and Runtime. A configuration or
  Runtime change replaces the whole executor. The registry consumes TeamHub
  configuration/Context snapshots; an executor reaches registry state only
  through `ExecutorHost`.
- AgentContextHost owns Context workspace and Runtime View plans, including the
  dedicated Document Comment input. Ordinary product resources use the CLI.
  TeamHub owns message bodies, stable Message identities, database Inbox state,
  product authorization and Context availability.
- The `ContextExecutor` and its Run loop (`run-loop.ts`) own the durable
  Local Run queue, active execution, steer,
  cancellation, and the only Runtime execution path. A durable stop of an
  active Run uses `user_stop` in the existing gateway cancellation reason.
  Older Computers still retire the process. Internal failures and scheduler
  yields keep their own cancellation semantics. In a Meta Context a chat
  steers the running Run from any Inbox; a Run not yet sent to its Runtime,
  first or after a yield, goes back to the queue once the chat is queued, and
  TeamHub claims the chat first. Do not add a second
  scheduler, execution store, or Runtime executor beside it, and do not
  restore TeamHub Run admission.
- A trusted turn commits the queued Run and active residency together. A ready
  executor can claim that work directly. Cache its acknowledged revision
  without waking the same executor again for an unchanged residency.
- The executor assembles the latest response in memory with a limit of one million
  Unicode code points per retained message. Above 4 MiB of UTF-16 IDs and text it evicts the
  least recently active messages. A delta for an evicted ID starts fresh.
  Each presentation offer that receives a detail-free runtime conflict rechecks
  Run revocation before isolating a conflicting event.
- A Room Agent speaks only through TeamHub message writes, which the Computer
  classifies as `message` activities (`reply-delivery.ts`). Before a Room Run
  ends, the `room-reply-guard` feature (`onRunBeforeStop`) checks TeamHub's
  persisted reply status (`GET /v0/agent-runtime/runs/reply-status`) for each
  Inbox where a Human mentioned the Agent, so a chat steered in from another
  Inbox needs its own reply, and blocks the Runtime's Stop hook at most once
  so the model can still send a visible reply in the same turn. A Run woken
  only by a Task report is blocked once too when it sent no visible message,
  since the report is private. TeamHub does not count a message sent with
  `--continuing` as the reply, unless the Run also delegated or messaged a
  background Task for this Context (so a visible handoff message satisfies the
  check instead of failing with `reply_not_sent`). When the Stop
  hook confirms delivery (`replyConfirmed`), the Run loop skips both
  `reply_undelivered` and `reply_not_sent` and avoids a redundant post-hoc check.
  Otherwise (for instance, when a Stop hook blocked once, its check failed, or
  an older Daemon/Runtime never ran Stop hooks), before failing a Room Run for
  a missing reply while a Human's Message that mentioned the Agent (a direct
  chat always does) waits, the Run loop re-checks TeamHub's persisted reply
  status so compound scripts, decision cards, presentation sequences, and
  reactions that activity classification missed are not misreported. When no
  reply reached the Room while such a Human waits, a Run with at least one
  failed write attempt finishes failed with `reply_undelivered`, and one with
  no failed write attempt finishes failed with `reply_not_sent`. After a Stop
  hook block that no reply confirmed, a delivered write may be only a
  `--continuing` acknowledgement, so the Run loop asks TeamHub as well and
  fails the Run with `reply_not_sent` only when TeamHub answers that no reply
  landed; a failed check keeps the Run succeeded. Runs where no
  Human waits on a reply are not failed as `reply_undelivered` or
  `reply_not_sent`. The Runtime's final text is private scratch and is never
  posted for it.
- Ordinary Room/Meta execution reads effective Agent configuration before a new
  Local Run. Skill saves do not activate idle Contexts. If versions changed,
  reuse graceful activation to resume the same native history; running/steered
  and recovered executions retain their exact versions in RuntimeSession
  metadata. This metadata is not a resource grant. Contexts other than ordinary
  Meta run one read-only Context resolve before a Run; it issues no session or
  credential.
- Fixed Context activation prepares the Context workspace, publishes the
  Context View, configures CLI, and creates or resumes the Provider Runtime.
  When the Computer does not offer the Agent's model or reasoning effort, or
  the Runtime requires authentication, activation finishes every queued Run as
  failed with `model_not_offered` or `authentication_required`, so
  the Room shows the cause; the next input activates again. Ordinary
  resource reads do not repeat activation or replace filesystem policy. Keep
  this a fixed pipeline, not a dynamic hook registry.
- A Context View is named by the SHA-256 of its content manifest. The manifest
  names each Skill by its TeamHub package manifest and digest; the Computer
  daemon fetches the package from TeamHub with the Agent CLI credential,
  verifies the digest and projects it read-only into the Context workspace.
  Agent Service stores no Skill bytes. TeamHub configuration still selects
  versions; cached bytes confer no authority. Do not reintroduce Run Tokens,
  Run grants, Run-scoped resource snapshots, staging, or checkpoint hooks.
- A delegated AlterEgo reads its frozen Skill pointers and effort from its
  Execution Context. The Context instructions put the Skill reminder after
  the static prefix marker. The initial brief carries the same reminder in
  its rendered input. Tasks combine the Skill effort with the Agent's effort
  by taking the higher level, then step down to the nearest advertised level
  when needed. These settings travel on the operation while Runner readiness
  uses the Agent's base configuration. This adds no network round trip or
  file walk before `provider_ready`.
- Agent Memory files and the recall summary come from one published document
  read at Context activation. The read-only files are inline Context View
  content, retained with the View rather than backed by a shared directory.
  Before-run synchronization neither rereads Agent Memory nor walks those files.
  The shared Coordinator schedules extraction after ten successful Meta Runs.
  Setting `LINGER_DISABLE_AGENT_MEMORY_MAINTENANCE` to `1` or `true` at startup
  disables extraction, consolidation and automatic Context compaction.
  Published memory remains readable and other model calls stay enabled.
- Local Runner Runtimes read collaboration resources through the
  standalone TeamHub CLI, authorized by current Agent identity on each request.
  Tenant workers, resource roots, file deltas, topology registration and
  transferManifest are retired. Do not restore members/team.md/documents/fragment
  mounts or per-Run Tenant reconciliation. Keep Context-owned Skill installations, Memory,
  Playground and native Provider state; Document Comment retains its trusted
  comments.md snapshot. First use of a new view deletes only known retired Tenant
  entries, preserving user files and the other owned resources.
- Agents execute only on the user's own Local Computer over the Runner
  Gateway; each Computer owns its native Runtime home. There is no
  platform-managed cloud Computer. Never restore in-pod Host execution, a
  service-wide native home or shared app-server, E2B, or the Kubernetes cloud
  sandbox. Every Agent registration, update, and stored Ghost carries a Local
  placement; one without it is rejected.
- A Computer's model library is the Daemon's; Agent Service stores none of it
  (`runner-gateway/runner-local-models.ts`). It records each
  `runner.local_models` snapshot in TeamHub (`recordAgentRuntimeLocalModels`),
  drops a revision at or below the connection's last, and keeps one snapshot
  per Computer in flight, sending only the newest after it, so TeamHub never
  stores an older one last. A failed record is logged, the connection stays,
  and the unsaved snapshot is written again after a backoff of 1 to 60
  seconds (at once when a newer one arrives) until TeamHub stores it or
  answers that it never will (a 4xx). `actOnLocalComputerModels` sends `execute` `local_models` only to a
  connection that has reported a library (an older Daemon would treat the
  command as a protocol error), and answers with the Computer's
  accept or refusal, `LOCAL_MODELS_ACTION_TIMEOUT` past the command's
  `expires_at` (at most 30 seconds; the Daemon never answers after that
  deadline, so the outcome is unknown, not refused), or
  `LOCAL_COMPUTER_OFFLINE`.
- A Computer's model source is the Daemon's too
  (`runner-gateway/runner-local-capabilities.ts`, `modelSource`). Agent Service
  sends `execute` `model_source` only to Computer 0.54.0 or later
  (`FIRST_MODEL_SOURCE_COMPUTER_VERSION`), because an older one closes the
  connection on a kind it cannot decode, and maps the Computer's refusals in
  `executor/http/local-computer-http.ts`. A BYOK key stays inside the request
  and the envelope; it is never logged, stored or returned. A command with a
  BYOK input goes only to Computer 0.56.0 or later
  (`FIRST_BYOK_ENDPOINT_COMPUTER_VERSION`), whose welcome also names the
  `byok_endpoint` service feature. A BYOK input carrying `concurrency` goes only
  to Computer 0.77.0 or later (`FIRST_BYOK_CONCURRENCY_COMPUTER_VERSION`), whose
  welcome also names the `byok_concurrency` service feature.
- One-click managed Runtime setup (`execute` `runtime_setup` in
  `runner-gateway/runner-local-capabilities.ts`, `runtimeSetup`) and
  `execute` `model_source` with `runtime: "antigravity"` go only to
  Computer 0.79.0 or later (`FIRST_RUNTIME_SETUP_COMPUTER_VERSION`), because an
  older Computer rejects unknown command kinds or runtime values and closes the
  connection. `submit_code` OAuth codes stay inside the transient request and
  envelope and are never logged, stored, or echoed back. `runner.welcome` also
  advertises `runtime_available_version` and `antigravity_model_source` so
  Daemons can publish `available_version` on `RuntimeDiagnostic` rows and
  `status.runtime: "antigravity"` on `ModelSourceStatus` after welcome without
  breaking older Agent Services.
- Runtime stop-hook bridging (`stop_hook` on `provider.prepare`,
  `operation.prepare`, and `operation.start`) goes only to Computer 0.57.0 or
  later (`FIRST_STOP_HOOK_COMPUTER_VERSION`), because an older Computer rejects
  unknown envelope fields and closes the connection; Runs on older Computers
  rely on `RunLoop`'s post-hoc reply check (`reply_not_sent` / `reply_undelivered`).
- Typing-intent Layer-2 cold-Room prefix warm-up (`warm_prefix: true` on
  `prepare` with `target: "provider"`, parsed conservatively from TeamHub's
  `context.prepare` SSE wake payload and threaded through `ExecutorRegistry`
  and `RemoteCodexProvider` on both cold-activation and already-ready presence
  hints) goes only to Computer 0.80.0 or later
  (`FIRST_ROOM_PREFIX_WARMUP_COMPUTER_VERSION`), because older Computers reject
  unknown envelope fields and close the connection.
- `local_model_unavailable`, `model_gateway_unavailable`,
  `byok_authentication_failed`, and `runtime_failure_detail` in
  `runner.welcome`'s `service_features` go to every Computer that receives the
  field: the Go Daemon decodes the list as strings and ignores a value it does
  not know. A Daemon that sees `local_model_unavailable` reports a Pi Run whose
  local model it could not load with that failure code (otherwise falling back
  to `model_unavailable`); one that sees `model_gateway_unavailable` reports a
  Run whose local model gateway it could not start or reach with
  `model_gateway_unavailable` (otherwise falling back to `execution_failed`);
  one that sees `byok_authentication_failed` reports a BYOK Run whose upstream
  endpoint rejected its API key with `byok_authentication_failed` (otherwise
  downgrading to `authentication_required` on the wire); one that sees
  `runtime_failure_detail` attaches a redacted, bounded single-line `detail` to
  `operation.failed.error.failure` (otherwise omitting it). For older TeamHub
  releases that reject `byok_authentication_failed` or `terminal.failure.detail`
  with HTTP 400, `ContextRuntimeState.finishLocalRun` downgrades
  `byok_authentication_failed` to `authentication_required` (preserving
  `detail`) or drops `detail` and retries once.
  TeamHub must accept each code before an Agent Service announcing the feature
  reaches it.
- Extended local-model diagnostics and debug metadata (`local_models_diagnostics`
  in `runner.welcome`'s `service_features`) are advertised only to Computer
  0.58.0 or later (`FIRST_LOCAL_MODELS_DIAGNOSTICS_COMPUTER_VERSION`), the
  first release that acts on it; every Computer since 0.52.0 decodes
  `service_features` as strings and ignores a value it does not know. A
  Daemon talking to an older Agent Service downgrades those snapshot and
  refusal fields to legacy values.
- Extended `executed` `model_invoke` outcomes (`context_too_long` and
  `unsupported`, gated by `model_invoke_outcomes` in `runner.welcome`'s
  `service_features`) are advertised only to Computer 0.60.0 or later
  (`FIRST_MODEL_INVOKE_OUTCOMES_COMPUTER_VERSION`); otherwise a Daemon
  downgrades them to `failed` and `runtime_unavailable`. The `rate_limited`
  `model_invoke` outcome is gated by `byok_concurrency` and downgraded to
  `failed` for older Agent Services.
- Per-model local inference engine metadata (`local_models_engine` in
  `runner.welcome`'s `service_features`) is advertised only to Computer 0.61.0
  or later (`FIRST_LOCAL_MODELS_ENGINE_COMPUTER_VERSION`); a Daemon talking to
  an older Agent Service strips `engine`, `engine_label`, `concurrency`, and
  `host_ram_bytes` from `LocalModel` rows.
- Post-load local-model concurrency probing (`local_models_concurrency_probe`
  in `runner.welcome`'s `service_features`) is advertised only to Computer
  0.64.0 or later (`FIRST_LOCAL_MODELS_CONCURRENCY_PROBE_COMPUTER_VERSION`); a
  Daemon talking to an older Agent Service strips `concurrency_probing` from
  `LocalModel` rows. `ModelQueue` trusts `LocalModel.concurrency` only from
  Computers at or above `FIRST_LOCAL_MODELS_CONCURRENCY_PROBE_COMPUTER_VERSION`:
  a verified `N >= 1` pins the queue to `{ initial: N, max: N }`, disabling
  adaptive growth and reductions. The cooldown gate applies to BYOK.
  Older Computers and unmeasured loads use the adaptive range
  `{ initial: 1, max: 8 }`. An already loaded model keeps its slot count while
  another library model loads.
- `local_models_external_holders`, `local_models_admission_v2`, and
  `local_model_loading_status` are advertised to every Computer (a Daemon
  ignores an unknown feature); a Daemon talking to an older Agent Service
  strips `external_holders` from `LocalModelPool` rows, strips elastic
  admission fields (`minimum_memory_bytes`, `degraded`, `requested_posture`,
  `effective_posture`, `degradation_reason`, `memory_pressure_warning`,
  `oom_retries`, `forced`, and error/refusal room fields) without
  `local_models_admission_v2`, and omits pre-`run.started`
  `status.changed` (`stage: "loading_local_model"`) events without
  `local_model_loading_status`. Sending `force: true` on `execute`
  `local_models` (`load`) requires Computer 0.70.0 or later
  (`FIRST_LOCAL_MODELS_FORCE_LOAD_COMPUTER_VERSION`), because an older Computer
  rejects unknown envelope fields and closes the connection.
- `local_models_storage` is advertised to every Computer (a Daemon ignores an
  unknown feature); a Daemon talking to an older Agent Service strips
  `host.models_dir`, `host.models_dir_exists`, and per-model `storage` from
  `LocalModelsSnapshot` frames.
- `local_models_catalog_v2` is advertised to every Computer (a Daemon ignores an
  unknown feature); a Daemon talking to an older Agent Service strips catalog v2
  presentation fields (`fits_now`, `group_id`, `display_name`,
  `suitability_rank`, `best_for_host`, `quant_method`, `bits_per_weight`,
  `quant_fidelity`, `engine_display_name`, `offload_mode`,
  `recommendation_reasons`, `baseline_comparison`, `quality_score`,
  `estimated_tokens_per_second`) from `LocalModel` rows.
- `local_models_best_for_tier` follows the same pattern for the per-tier
  presentation pick (`best_for_tier` on `LocalModel` rows): an older Agent
  Service would reject the unknown property, so only a Daemon told the feature
  sends it. TeamHub must accept the field before an Agent Service advertises
  the feature, because the snapshot relay records the row unchanged and an
  older TeamHub rejects unknown fields.
- `local_models_forward_compat` and `local_speech_forward_compat` are advertised
  to every Computer: the former lets a Daemon send `engine: "mlx"` and up to
  1024 `LocalModelsSnapshot.models` rows without tripping older Agent Services'
  enum or 256-item ceiling; the latter lets a Daemon send bounded ASCII Speech
  engine identifiers outside `sherpa-onnx`/`whisper.cpp` and empty degraded
  `quality_rating` values. TeamHub must accept these shapes before an Agent
  Service advertises either feature, because `RunnerSnapshotRelay` forwards the
  snapshot unchanged and an older TeamHub rejects `>256` local models,
  non-legacy Speech engines, or `""` `quality_rating` with HTTP 400.
- `local_models_kit_update` is advertised in `runner.welcome`'s
  `service_features` to every Computer (`>= 0.52.0`). `RunnerLocalModelsKit`
  (`runner-gateway/runner-local-models-kit.ts`) relays `runner.local_models_kit`
  status frames to TeamHub (`recordAgentRuntimeLocalModelsKit`) via
  `RunnerSnapshotRelay` (deduplicating identical consecutive status payloads on
  the same connection while always forwarding the initial report on connect) and
  forwards `actOnLocalComputerModelsKit` (`execute` `local_models_kit`) only to
  a connection that has reported `runner.local_models_kit`
  (`localModelsKitRevision > 0`), refusing older Daemons with
  `409 LOCAL_MODELS_KIT_UNSUPPORTED`. TeamHub must accept
  `/v0/agent-runtime/local-computers/local-models-kit` before an Agent Service
  advertises this feature. `local_models_kit_current_engines` is likewise
  advertised so newer Daemons include `current_engines` (installed per-engine
  runtime versions from the active/bundled kit) on `LocalModelsKitUpdateStatus`
  without breaking older Agent Services that enforce
  `additionalProperties: false`.
- `local_models_engine_upgrade` is advertised in `runner.welcome`'s
  `service_features` to every Computer (`>= 0.52.0`) so newer Daemons include
  per-model `engine_update` drift/upgrade metadata and `ENGINE_UPGRADE_UNSUPPORTED`
  / `MODEL_BUSY` refusal codes. `execute` `local_models` with action
  `upgrade_engine` (and optional `defer_until_idle` / `force_terminate`) goes
  only to Computer 0.76.0 or later
  (`FIRST_LOCAL_MODELS_ENGINE_UPGRADE_COMPUTER_VERSION`); older Computers return
  a structured `ENGINE_UPGRADE_UNSUPPORTED` refusal before any frame is sent.
- `operation_background_wait` in `runner.welcome`'s `service_features` is
  advertised to every Computer (a Daemon ignores an unknown feature); only a
  Daemon that sees it emits `run.background_waiting` and
  `run.background_resumed` events. While an Antigravity turn enters
  `waiting_background` (following `end_turn` or a `Stop` hook with
  `fullyIdle: false` while native background tool calls remain open),
  `RunnerOperation` tracks `phase: "waiting_background"` and active
  `background_tools`, `ModelLease.suspend()` yields the `ModelQueue`
  concurrency slot. `ModelLease.resume()` reclaims it through the queue at the
  Run's priority, subject to the endpoint's capacity and cooldown. Operation
  events and acknowledgements continue while the lease waits. Only Runs
  holding a slot can be asked to yield. On reconnect, retained running
  Operations retry their model leases in priority order before the Gateway
  wakes callers waiting for the Computer. Connection replacement clears old
  model waiters before reconciliation, so a late close preserves the new
  connection's queued resumes. Incoming steers wake the session directly with
  `session/prompt` while active turns receive steers via Antigravity's
  `PreInvocation` hook (`injectSteps`).
- `dynamic_reasoning_efforts` is advertised to every Computer (a Daemon
  ignores an unknown feature); a Daemon filters `runner.hello` to the legacy
  seven-value set so older Agent Services accept it, and publishes the full
  model-advertised efforts in `runner.runtime_diagnostics` once welcome names
  `dynamic_reasoning_efforts`.
- `runtime_available_version` in `runner.welcome`'s `service_features` is
  advertised to every Computer (a Daemon ignores an unknown feature); a Daemon
  that sees it includes optional `available_version` on `ready` runtime entries
  in `runner.runtime_diagnostics` when the locked harness release is newer than
  the active binary, and omits it when talking to an older Agent Service.
- `antigravity_usage_provider` and `pi_usage_provider` in `runner.welcome`'s
  `service_features` are advertised to every Computer (a Daemon ignores an
  unknown feature); a Daemon that sees them reports `provider: "antigravity"`
  / `"pi"` on Antigravity / Pi terminal `RunUsage` entries, and downgrades to
  `"unknown"` (including on retained event replay) when talking to an older
  Agent Service. TeamHub accepts both `"antigravity"` and `"unknown"` for
  `antigravity` runs, and both `"pi"` and `"unknown"` for `pi` runs.
- `model_invoke_usage_details` and `session_compact_usage` in
  `runner.welcome`'s `service_features` are advertised to every Computer:
  `model_invoke_usage_details` unlocks optional `input_includes_cached`,
  `cache_write_input_tokens`, and `reasoning_tokens` on `ModelInvoked.usage`
  (with `input_tokens` as total input including cached reads and cache writes,
  falling back cleanly to uncached `input_tokens` for older Daemons without
  `input_includes_cached` on Claude and Pi), and `session_compact_usage` unlocks
  optional `model`, `usage`, and per-model `usage_entries` on `SessionCompacted`.
  Matched `model_invoke` and `session.compact` receipts (including yielded and
  caller-aborted calls that spent tokens or compacted) report usage to
  TeamHub's standalone `POST /v0/agent-runtime/usage-totals` route
  (`agent_usage_totals`).
- Explicit model selection on `execute` `model_invoke` (`model`) is sent only
  to Computer 0.62.0 or later (`FIRST_MODEL_INVOKE_MODEL_COMPUTER_VERSION`),
  because an older Computer rejects unknown envelope fields and closes the
  connection. Background calls resolve the placed Agent's configured model on
  its Runtime and fall back to the target Runtime's catalog default on
  cross-Runtime fallback or when unconfigured.
- Local-model wake control on `execute` `model_invoke` (`wake_local_model`) is
  sent only to Computer 0.69.0 or later
  (`FIRST_MODEL_INVOKE_WAKE_LOCAL_MODEL_COMPUTER_VERSION`), because an older
  Computer rejects unknown envelope fields and closes the connection.
  Background maintenance calls set `wake_local_model: false` so they do not
  wake standby local models (the Daemon answers `unavailable`, which reuses the
  scheduler's retry-without-attempt-penalty deferral up to its offline wait
  limit rather than waking the model), while interactive calls set
  `wake_local_model: true` and receive extra cold-load wait grace
  (`MODEL_INVOKE_LOCAL_LOAD_GRACE_MS`) when targeting an unloaded local Pi
  model.
- Reasoning effort `"none"` on `execute` `model_invoke` goes only to Computer
  0.72.0 or later (`FIRST_MODEL_INVOKE_NONE_EFFORT_COMPUTER_VERSION`), because
  older Computers reject `"none"` and fail or close the connection; Agent
  Service downgrades `"none"` to `"low"` for older releases, while `0.72.0`+
  Daemons clamp `"none"` per model against discovered reasoning efforts (or pass
  `--thinking disabled` on Claude when the model omits effort options).
- Streaming local TTS (`execute` `local_tts_stream` and `cancel`
  `local_tts_stream`) goes only to Computer 0.74.0 or later
  (`FIRST_LOCAL_TTS_STREAM_COMPUTER_VERSION`), because an older Computer
  closes the connection on a kind it cannot decode. Below it the stream route
  answers 501 `LOCAL_TTS_STREAM_UNSUPPORTED` before sending anything, and Voice
  Runtime falls back to batch WAV synthesis (`local_tts_synthesize`, Computer
  0.73.0 or later).
- `model_invoke_delta` in `runner.welcome`'s `service_features` is advertised
  to every Computer (`>= 0.52.0`; a Daemon ignores unknown features). Sending
  `stream_deltas` and `expected_session_instance_id` on `execute`
  `model_invoke` and sending `context_id` on `local_tts_synthesize` /
  `local_tts_stream` require Computer 0.78.0 or later
  (`FIRST_MODEL_INVOKE_DELTA_COMPUTER_VERSION`). Below 0.78.0, `stream_deltas`
  and `context_id` are omitted, and a `model_invoke` carrying
  `expected_session_instance_id` fails fast before sending with
  `session_mismatch: true` (so callers re-seed with full history rather than
  running a delta-only turn context-free).
- `execute` `download_source` goes only to Computer 0.75.0 or later
  (`FIRST_DOWNLOAD_SOURCE_COMPUTER_VERSION`). An older Computer closes the
  connection on a kind it cannot decode, so Agent Service refuses the command
  before sending it. Optional `source` on local-model download progress is sent
  only when `runner.welcome` names `local_models_download_source`.
- For local Pi Run selection and prompt sizing:
  `runtimeModelCatalogForComputer()` overlays `runner.local_models`
  `effective_posture.context_tokens` when `state === "loaded"` and restores
  nominal `context_tokens` when a model returns to standby. Foreground
  Context activations (`queued_input`, `trusted_turn`,
  `preparation_input_recovery`, pending-work recovery, and `prepareNextRun`)
  call `RunnerGateway.ensureLocalModelLoaded()` (`DEFAULT_LOCAL_MODEL_LOAD_WAIT_MS`,
  10 minutes matching Daemon `defaultEnsureLoadTimeout`) before resolving
  `instructionTier` so standby local Pi models load and report their real
  posture before prompts are rendered (raising `LocalModelUnavailableError` /
  `local_model_unavailable` if loading fails), while background, presence, and
  empty restore activations skip model wake. `ensureLocalModelLoaded()` retries
  downloaded `"failed"` rows (failing fast only on `absent`, `downloading`, and
  stopped-download error codes `DOWNLOAD_FAILED`, `NETWORK_UNAVAILABLE`,
  `DISK_INSUFFICIENT`), ignores unchanged pre-retry `"failed"` rows from
  unrelated snapshot revisions, grants a bounded reset-unload grace window
  (`UNCONFIRMED_RESET_UNLOAD_GRACE_MS`) after ack timeout when recovering
  `HEALTH_CHECK_FAILED` (and the full 10-minute budget once `"loading"` starts)
  while keeping `UNCONFIRMED_LOAD_GRACE_MS` for normal loads, continues awaiting snapshot transitions after
  `LocalModelsActionTimeoutError`, and scopes `#pendingLoads` and waiters to the
  active `connectionEpoch`. When `preflight` or `prepareNextRun` blocks on an
  unloaded model, `ContextExecutor` and `RunLoop` peek the next queued Run and
  open its Room status early with `status: "queued", stage: "loading_local_model"`
  off the activation handoff and `claimLocalRun` critical path (reverting to
  plain `"queued"` if activation aborts, goes offline, or recycles before
  claiming, while dropping stale `next_queued_run` previews on overlapping wakes),
  and `RunLoop` reuses that status session and serializes pre-start status
  before transitioning to `working`. When a running segment yields to higher-
  priority work (`ProviderRunYieldedError`), `RunLoop` chains
  `status: "queued", stage: "yielded"` and subsequent `onQueueWait` updates
  onto `preStartStatusPublish` (drained before requeue or finish and skipped
  after abort), and transitions back to `working` when the resumed segment
  starts (with `runtime-status.ts` stripping `stage: "yielded"` before
  `queue_ahead` on HTTP 400 fallback against older TeamHub releases). When a
  suspended background-tool `ModelLease` waits to reacquire a busy slot via
  `lease.resume()`, `RunnerOperationState.pushLeaseQueueStatus` surfaces queued
  and resumed `status.changed` events in FIFO order on the Operation's event
  stream. With `prestart_runtime_stages`, a queued
  model retry or context compaction opens a recovery activity on that session.
  At native handoff the Run closes a startup retry and carries an open
  compaction into its native activity so the same row receives its outcome.
  A startup that ends before handoff settles the activity with the Run.
  Startup activity conflicts recheck revocation while the provider waits. The
  status publisher orders this handoff while the provider stream continues.
  `ActivatedContextRuntime.prepareNextRun()` re-checks `instructionTier` across
  `meta`, `alter_ego`, and `document` Contexts and recycles the Runtime if the
  active tier shifts.
- `previous_session` on `operation.start` goes only to Computer 0.63.0 or later
  (`FIRST_PREVIOUS_SESSION_COMPUTER_VERSION`), because older Computers reject
  unknown envelope fields and close the connection. On `session_not_found` or
  `context_too_long`, `RunLoop` silently requeues the Run, clears the persisted
  Runtime Session with `recovery_reason` (asserting `sessionMaterialized: true`
  when prior progress occurred so first-run Pi/Claude sessions still export
  their transcript), and reactivates in a fresh native session so the Run
  resumes with inlined recent messages and an exported transcript referenced in
  `<system-reminder>` (wire field gated on Computer 0.63.0+; current Daemon
  builds write `./playground/.previous-context/<idx>.md`). Fresh-session runs
  with durable in-run progress (tool calls, file changes, or confirmed applied
  steers, which are preserved into the fresh claim) and previously yielded runs
  can recover silently from `context_too_long` up to
  `MAX_CONTEXT_TOO_LONG_SESSION_RECOVERIES_PER_RUN` (3) times per Run, while
  zero-progress fresh-session `context_too_long` failures fail immediately
  without looping.
- Pi idle session compaction (`execute` `session_compact` with
  `runtime_type: "pi"`) goes only to Computer 0.65.0 or later
  (`FIRST_PI_SESSION_COMPACTION_COMPUTER_VERSION`), because older Computers
  reject `"pi"` in `SessionCompact.runtime_type` and close the connection.
  Codex and Claude session compaction stay enabled regardless of that gate.
- Antigravity idle session compaction (`execute` `session_compact` with
  `runtime_type: "antigravity"`) goes only to Computer 0.66.0 or later
  (`FIRST_ANTIGRAVITY_SESSION_COMPACTION_COMPUTER_VERSION`), because Computers
  on 0.65.0 and earlier reject `"antigravity"` in `SessionCompact.runtime_type`
  and close the connection.
- `context-restart` durable compaction lifecycle: `succeeded_runs`,
  `period_started_at_ms`, `last_run_at_ms`, `notice_pending`, and
  `notice_message_id` persist on TeamHub `agent_execution_contexts.compaction_state`
  without bumping `state_revision`, hydrating synchronously from the already-loaded
  Context record so `user message -> provider_ready` adds zero network round
  trips. State survives 20-minute `idle_suspend` and Agent Service restarts
  (`IDLE_TIMER` restores remaining future delay on Context bind, and timers
  marked `surviveIdleRelease` hand off to `ExecutorRegistry` on `releaseIfIdle`
  so an idle-released Context can re-bind once when due if the Computer is
  online, without retrying on offline/unavailable or scanning across process
  restarts), retries a
  failed write on `flush()` before maintenance suspend, idle teardown (which
  rechecks ownership and pending activations after `flush()`), shutdown close
  (`ContextExecutor.stop()` before Runtime state closes), or stale-session clears
  (`onBeforeClear` / `onBeforeSessionClear`, only when clearing), fences compaction
  writes with `epoch` and Meta `expected_session_revision`, and resets atomically
  when the native Runtime Session is cleared.
- `antigravity_history` in `runner.welcome`'s `service_features` is advertised
  to every Computer (a Daemon ignores an unknown feature); only a Daemon that
  sees it returns `antigravity_transcript` history inspection results. Agent
  Service gates detached Antigravity history reads
  (`FIRST_ANTIGRAVITY_HISTORY_COMPUTER_VERSION`) and Antigravity `model_invoke`
  (`FIRST_ANTIGRAVITY_MODEL_INVOKE_COMPUTER_VERSION`) on Computer 0.67.0 or
  later.
- Default unit, integration, and fixture smoke tests use deterministic adapters
  and do not call a live model provider. Explicitly named live suites such as
  `smoke:local-runner:live` may use an authenticated provider and must remain
  outside the default gate.

## Structure

- `src/agent/executor`: the Agent executor. The process assembly
  (`application.ts`) builds the registry (`registry.ts`), which creates one
  `ContextExecutor` (`context-executor.ts`) per Context instance; the
  executor composes its features (`context-features.ts`), reaches registry
  state through `executor-host.ts`, and runs its Run loop (`run-loop.ts`).
  Around them: Context identity (`context-ref.ts`), domain types, Ghost
  configuration, the Provider seam, Runtime History, the public contract
  (`agent-manager-api.ts`), lifecycle locks (`lifecycle-coordinator.ts`),
  restart restore (`restart-restore.ts`), the TeamHub Runtime State layer
  (`teamhub-runtime-state-client.ts`, `context-store.ts`, `ghost-store.ts`,
  `context-runtime-state.ts`, `runtime-status.ts`), the activation layer
  (`workspace.ts`, `activation.ts`, `local-backend.ts`,
  `teamhub-context-resolvers.ts`), and the HTTP adapters (`http/`).
  Internal business operations use the standalone TeamHub CLI.
- `src/agent/agent-features`: feature declarations, the generated static catalog,
  scope composition, and the explicit builtin assembly; Context-bound sources
  and interaction features live here.
- `src/agent/prompt`: Agent Service-owned prompt templates and pure prompt rendering.
- `tests/agent/executor`: tests of the executor modules, the public
  AgentManager behavior, and the real process test.
- `tests/agent/executor-hook-trace.test.ts`: golden traces of feature hook
  timing against the executor's own steps, in `tests/agent/__golden__/`.

## Important Conventions

- Implement generated Agent management routes and use one handwritten adapter
  over the generated TeamHub callback client.
- TeamHub configuration snapshots contain JSON Agent configuration only.
  Canonical V0 Skill/MCP descriptors may enter the generated protocol; Skill
  archives, secrets, live objects, and caller-owned host paths may not.
- Resolve immutable Skill archives below the trusted Agent dependency root,
  then project verified independent copies into the Runtime workspace. Never
  expose cache directories as writable mounts or share mutable projections.
- Default tests use deterministic providers and fake model calls, and never
  call a live model.
- A structural executor change must reproduce the hook-trace goldens exactly;
  update them with `-u` only for an intended behavior change and say so in
  the commit.
- Keep `agent-manager-process.test.ts` in the `agent-process` Vitest project,
  which runs alone after every other project. It starts the real host with
  `NODE_SERVICES_ROLES=agent`. Its startup wait is a test watchdog, not a
  product SLA; do not mask load contention with retries or by changing product
  Runner, MCP, or WebSocket deadlines.
- Runtime secrets stay in process environment and must not be logged.

- The connected-apps prompt routes new Gmail, Outlook and Feishu Mail emails
  to the canvas Skill and the Human's Send card; replies keep the reply command.
