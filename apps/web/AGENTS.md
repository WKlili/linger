# Web: Vite React Product Client for TeamHub

React Router Data Mode and TanStack Query power the active Room-first UI.

## Common Commands

- `pnpm --filter @linger/web test <test-file>`: run one test. Use the script, not `exec vitest`: it disables Node's experimental Web Storage, which hides jsdom's `localStorage`.
- `pnpm --filter @linger/web typecheck`: typecheck Web.
- `pnpm --filter @linger/web test:build`: run real Vite build configuration tests (`*.build.test.ts`, also run by `make check-web-build`).
- `make check-web`: run Web types, tests, and React diagnostics. Run this
  before opening a pull request. If the change adds a static import on the
  Room or app initial graph, also run `pnpm --filter @linger/web run
build:assets` to check the initial JS budget.
  CI runs it as `make check-web-static` plus `make check-web-tests` in two
  shards (`SHARD=1/2` and `SHARD=2/2`).

Room runtime status reads composition, recovery, review, and response labels
from the activity kind and machine title. Task presentations can omit activity
content. Concise Activity counts retain open and unsuccessful composition phases
and keep a successful composition visible until its tool or the next phase arrives
during an active Run. The Dock prioritizes human input,
remote review, and recovery before provider waits or typing. The Sidebar shows
live phases at the frontier and omits successful response and review phases
from history. Parallel tools share a frontier row that follows the most recently
started tool still running and shows the number still running. The left Room
navigation spinner (`useRoomActivity`) reflects both active Meta Runs and
visible running background Tasks, refreshing on `work_item.changed` Room
Events, `room` / `room-run-status` SSE hints, and background-task cancellation
without issuing extra `background-tasks` requests for idle Rooms. Unsuccessful outcomes each
get a visible row. The frontier stays mounted without shimmer between clean
tool completions and the next call, until a narrative beat or Run stop.

## Structure

- Connector authorization uses the Web completion route or, when the desktop
  bridge is available, its one-time browser callback. The signed-in desktop
  page asks TeamHub to verify the return and refreshes its connector queries.

- `src/app`: routes, providers, route error boundaries, and global CSS.
- Settings › General › Preferences offers Light (default) and Black. The Web
  client restores `localStorage["linger.theme"]` in the HTML head before
  first paint. Sandboxed chat fragments receive palette changes through
  parent messages so inputs and running scripts survive a switch. Use the
  semantic tokens in `visual-theme.css` for both themes and `useTheme()` for
  components that require an explicit light or dark mode.
- `src/features/desktop-update`: lazy-loaded v12 bottom-left porcelain update orb (`DesktopUpdateOrb` with plain-language per-state tooltips), top porcelain status capsules via `<UpdateStatusToast>` (`.linger-upd-toast`, pausing auto-dismiss on independent hover or focus: 8s one-time post-2+1 hot-update capsule whose dismiss button carries `data-voice-close` and persists via `markChangelogSeen`, and 4s silent up-to-date confirmation capsule), and centered luminous porcelain macOS-style single-version Software Update sheet (read-only `Close`-only sheet when `idle` with an installed-version eyebrow above changelog items and no `Check for Updates` CTA, hiding the bottom-left current-version badge whenever current and target versions match). `openDesktopUpdatePanel()` / `linger:open-desktop-update-panel` (from `AccountMenu`, coordinated by `useManualUpdateCheck`) opens the sheet immediately for actionable/failed/rollback states, or triggers a silent `api.check()` when `idle` (ignoring intermediate `idle` states while `api.check()` is in flight) that shows the 4s up-to-date capsule if nothing is available and opens the sheet only if an update or error arrives. Mounted only when `window.lingerDesktop.update` is present so browsers pay zero JS/CSS beyond the entry gate.
- `src/features/teamhub`: Human API, Session, error, and realtime adapters.
- `src/features/rooms`: Room routes, Chat, Timeline, the right sidebar (Agent Info, Activity, Thread, Document) and membership UI. External IM Channel Rooms (`room.channel` such as `wechat` or `imessage`) group under the sidebar `Channels` section with `<ChannelBrandIcon>`, render strictly view-only in Web (`ChannelViewOnlyBanner` in place of the composer, with threads, quote replies, `@` mentions, emoji reactions, forwarding into Channel Rooms, and Voice Mode disabled), and omit the top room header chip and Room Settings entry (all channel configuration lives under `Settings › Channels`).
  The Dock and Activity Sidebar localize tool steps from the same action IDs,
  with a compatibility parser for English steps from older Computers. The
  Sidebar shows untitled thinking, queued and background waits only at the
  live frontier, and preserves follow-up delivery warnings after a Run stops.
  For an active Run with no live activity row, the Sidebar shows Starting before
  the first event and Working after a working status event, with queue and
  background labels taking precedence.
  Once the viewed Run ends or replies, a visible Activity tab follows the
  Agent's next working Run in the same Room or Thread. Opening a past Run
  keeps it selected while an already-active Run continues.
  Dock text and controls follow the same Run. A stationary icon keeps live Dock
  text aligned as it rolls between thinking and tool steps. Pending decision
  cards rotate alongside working Agents and appear as a wait in the pinned
  Activity view. Decision waits, warnings and failures bypass the Dock dwell and tool
  queue. Working yields immediately to composition and both yield to real work.
  For the same Agent, finishing an activity releases its dwell on the next
  snapshot. A busy queue retains one intermediate step of ongoing work. A
  finished sibling cannot displace a running tool. With no successor, the
  Dock keeps the last action's wording and drops its shimmer and duration. The Sidebar
  uses completed wording for its quiet handoff and shows adverse outcomes in
  history with Working at the frontier. The Dock shows starting dots before
  the first action or thought and whole minutes beside a long-running activity.
  An MCP tool without status steps uses its wire name on both surfaces. Other
  generic tools keep the Dock's localized kind label. An unnamed command keeps
  the preceding description, or uses the command label when none exists.
  Message delivery and model phases close finished tool steps.
  The pinned view and the Dock observe the same scoped event page. A Room
  stream marks its collection live with its first snapshot and releases it on
  unmount. A pinned Run can use a detached snapshot to resolve its identity
  and checks its lifecycle through the exact Run lookup. A visible pin without
  a conversation stream reconciles its Run on scoped Room hints and resync.
  Across the Sidebar and native history and trajectory views, thinking, commentary,
  and transcript messages share a 14px sparkle and muted 12px prose. Content
  taller than two 20px lines folds behind Show more. TeamHub message delivery
  steps use ink. Published message bodies appear directly on the timeline as
  15px ink Markdown. Native text deliveries use the same presentation when
  the command succeeds and supplies a literal body.
  Published outputs stay visible with a summary when their Messages are
  outside the loaded pages. Reply and card links open the Message in its Room
  chat, including when the Run published it to a different Room or Thread.
  Task activity and conversation views pause their
  live indicators while the Task waits for approval. Task conversations refresh
  native history on Run revision changes, every three seconds while active,
  and on an observed stop with one more read two seconds later. Background Task
  summaries (`GET /v0/rooms/{roomId}/background-tasks`, refreshed live via
  `room-background-tasks` SSE invalidation hints with a 5-second fallback poll)
  carry structured real-time `status` (`pending`, `queued`,
  `loading_local_model`, `yielded`, `waiting_for_approval`,
  `waiting_background`, `running`), optional `queue_ahead`, `activity_phase`,
  and `activity_kind`. `BackgroundTasksPill` keeps concise count copy
  (`{count} task(s)`) while switching its leading status icon between neutral
  active execution, soft warning queued/loading waits, and approval waits
  (never spinning when all tasks are waiting). Expanded popover rows omit
  elapsed timestamps and stay two lines: running tasks show a neutral dot with
  title + brief, while queued (folding internal `pending`, `queued`, and
  `yielded`), `loading_local_model`, and `waiting_for_approval` tasks highlight
  with the soft warning icon and replace the second line with the live waiting
  status. Live updates also flow into `TaskConversationDialog` (which keeps
  presentation events active alongside native trajectory records so mid-run
  queue/yield states surface once in the middle run header without duplicating
  top title pills or bottom activity notices, alongside
  `TaskActivitiesPanelTab`). Native history
  pairs reused tool IDs by transcript position within their turn and parent.
  It folds copies within an attempt before matching complete replayed pairs.
  Activity details localize fixed progress labels and display free-form notes
  verbatim.
  Input-only single-file reads and shell commands stay quiet with hover tooltips.
  Expanded Activity cards abbreviate absolute home directory prefixes to `~`
  and keep full paths in tooltips and copy. Shell-backed reads with a known
  file path show and copy that path. Commands wrap without body duplication.
  Structured tool input hides protocol metadata from display and copy.
  Failed, canceled, and declined steps
  show one muted outcome chip beside the step title and render card errors in
  muted monospace. TeamHub CLI failures fold inside clusters that make forward
  progress (showing `Retried`, `Skipped`, or `Waiting` where applicable), do not
  pin past the recent history limit, and simplify CLI error envelopes to one
  localized line; settled steps omit ephemeral fixed progress labels such as
  `Receiving output`, and `teamhub web open` presents as `fetch_web` with the
  site hostname and browse icon (including for legacy `teamhub_open_web`
  records) using non-completed phrasing when failed. Native reads of `.md`, `.mdx`, and `.markdown` files
  preserve the source and highlight headings, list markers, and bold spans.
- `src/features/settings` & `src/features/local-computer/desktop-imessage*`: Settings › Channels (`settings/channels`) presents every external messaging channel as a `<ChannelCard>` row inside one `SettingsCard` (errors and unavailable notices above it), each a collapsible shell (`collapsible` decoupled from `enabled` so paused server bindings remain expandable for Account ID, Reconnect, and Disconnect), pairing QR graphics (`QrCodeGraphic`), WeChat server pairing/verification, and macOS Desktop iMessage permission steps, QR pairing, and allowed sender management.
- `src/features/local-computer/computers-page.tsx`: Settings › Computers
  (`settings/computers`) shows only the current Computer: the one this desktop
  runs on (even while offline), else the most recently seen, preferring an
  online one. It has no Computer list, count, or `?computer=` link; TeamHub
  still knows every Computer. When the Connect flow is available (a remote
  workspace), a newer recommended Linger Computer shows a quiet `Update to
<version>` that opens the same update dialog as a required update.
- `src/features/web-search`: web search backend queries, bundled provider
  logos and the key field. The chat's search key card reads the backend list
  with `include_quota=false`, so it never makes TeamHub call a provider; the
  Connectors Web search group reads it with live quota. Saving a key or the
  default from either refreshes both.
- `src/features/local-models`: Settings › Models (`settings/models?computer=<id>`).
  Its tabs read and switch the Computer's model source (Local model, BYOK);
  Voice models live only in Settings › Voice, and service API keys live on
  Settings › Third party (`settings/services`, `ApiKeysSettings`), with an old
  `models?tab=keys` link redirecting there,
  through TeamHub's `model-source` API, which asks the Computer live; the page
  offers no switch to Subscription, and a Computer already on one opens on
  Local model; the page never holds a saved API key (reusing a saved key only
  for the saved endpoint's origin, clearing entered keys after saving, offering
  manual model ID entry even when endpoints list models, and disabling BYOK
  edits while offline). BYOK addresses requests as base URL + path + endpoint
  and sends the format the address's ending names (else the Runtime's own);
  it edits the saved endpoint in place, lists models only on request, and
  shows a Test result beside the Test button, with the Computer's own message for endpoint refusals; switch
  failures also surface the Computer's diagnostic detail for
  `BYOK_GATEWAY_FAILED` (from the `gateway` detail entry) and BYOK endpoint
  refusals. A switch
  refused with `AGENT_HAS_ACTIVE_RUNS` retries with `force_terminate` only
  after the owner confirms. The Local model
  tab is one Computer's model library as TeamHub last stored it. The Computer
  decides fit, availability, placement, the recommendation and memory; the page
  only orders and labels them, picks the Make room default (including
  external-app cleanup & `Recheck memory` prompts when other apps occupy pool
  memory or unified memory is constrained), keeps memory in each model row and
  `Details` rather than a page-level summary, offers a header `Recheck memory`
  button (`POST .../local-models`), offers the per-row `Use` action that
  switches the whole Computer's model source to that local model on older
  Daemons without `status.direct_pi` (whose Agents follow that one model) and
  on direct-Pi Computers outside local mode (the way back from BYOK or a
  subscription). On older Daemons `Use` replaces `Start` on a stopped model;
  on direct-Pi Computers it sits beside `Start`, which loads a model for the
  Agents that name it without moving the rest. The Agents' model offers no
  `Use`. A direct-Pi Computer in local mode assigns models per
  Agent in Runtime settings, so its rows keep only `Start` / `Resume` /
  `Stop`, and its recorded `runtime_model` never marks a model as the Agents'
  (only Agents' own models do). The page enables cross-mode per-agent
  assignment when `status.direct_pi` is true, marks downloaded unloaded local
  models with a `Standby` badge in Pi model pickers, pins Thinking Machines'
  Inkling 2 Mini in a `Featured` section of its own
  (`featured-model-spotlight.tsx`) directly before the Model Market, wrapping its `ModelRow` until it is installed and
  then listing it in My Models (matched via
  `@linger/service-kit/featured-models`, degrading to a partner highlight with
  external links when absent from a non-empty catalog, hiding when the catalog
  is empty or a host blocker is active, and supporting persistent localStorage
  dismissal), guides owners through
  outdated NVIDIA drivers via `UpdateDriverDialog`
  (`local-model-driver-dialog.tsx`) with engine-scoped driver guidance, signed
  one-click Windows installation with live progress and post-reboot resume
  banners (`window.lingerDesktop.driverUpdate`), desktop NVIDIA App launch,
  copyable Linux commands with WAI-ARIA keyboard-navigable distro tabs, and
  focus-triggered rechecks, preserves unsaved BYOK edits across tab switches on
  the same Computer (with an API key reveal toggle and a route-leave
  confirmation dialog via `useBlocker`), groups sibling quantizations of
  the same logical model (preferring `localmodels`'s structured `group_id` and
  falling back to `source_url`) into one card showing the host's best version,
  and splits the library into `My Models` (loaded, loading, standby, failed
  load), the `Model Market` (downloadable, downloading, stopped downloads, and
  models only short of disk space), and a collapsed `Not available on this
computer` group. An absent model is downloadable unless the Computer refuses
  it or its `fit` is `none` (judged on total capacity); memory merely in use
  never blocks a download. `blockedReason` reports a stated hardware or
  software reason first (`Not supported`), then a model too large for the
  computer, and short of disk only for a model that fits, so freeing disk never
  leads to a model that cannot run. Rows show one short status (`Running`,
  `Stopped`, or `Stopped · starts when needed` for a model the Agents use,
  `Starting`, `Not enough memory`, `Failed to start`, `Downloading`,
  `Download failed`, or the blocked reason; dimmed rows in the unavailable group
  show none) and one main action (`Download`, `Cancel`, `Retry`, `Start`,
  `Resume` for a stopped model the Agents use that has room to run, `Stop`,
  or `Remove` for damaged files), with only a Featured pill
  (no Agent-usage or posture pills; who uses a model shows before Unload or
  Remove). Whatever is wrong (an error, why it is blocked, a standby
  memory shortfall, a note, memory pressure, Agents unable to reach a loaded model through Pi, degraded
  running) shows on the
  info icon beside the name, tinted by severity unless the row is dimmed; the
  model description shows there otherwise. Each row expands on its own
  (`AutoHeight`) to four key figures with icons (Parameters, Memory, Download
  or On disk, Context; Memory is what loading needs, as the load check counts
  it, until the model is loaded), the engine upgrade, and one footer line with
  `Show API address` (a loaded model) on the left and Remove or Discard as
  danger text on the right, inset like the header. The page resolves Sponsor-owned Agent
  eligibility and `Pi` runtime switch payloads in
  `local-model-agents.ts` (`Use` on an idle model opening `Make room` when
  memory is full and switching the model source once loaded, and `Make room`
  automatic Agent handoff once the replacement model loads when `Pi` is ready;
  rows offer no per-Agent `Use with` or `Open chat`), and maps every code and enum
  label to English in `local-models-copy.ts`. A row's publisher mark
  (`local-model-brand-icon.tsx`, mirrored by Desktop Setup) is matched by
  catalog id prefix, then `family`, then Hugging Face org, and drawn as a
  transparent mark on the neutral tile; a one-color dark mark sets
  `invertInDark`, and only an illustration with no separable mark fills the
  tile (`fullBleed`). Without `?computer=` the page
  reopens the last owned Computer chosen in this browser
  (`last-models-computer.ts`, cleared on logout), else the desktop app opens its
  own Computer and a browser prefers an online Computer. The header
  `ComputerPicker` (`computer-picker.tsx`) shows connection dots and orders
  online Computers first, and once more than 10 Computers exist it adds
  in-popover search plus `All` / `Online` / `Offline` status filtering. Only the
  Computer's owner can act; actions return at once and progress arrives as
  `local-models` invalidation hints (while `directory` hints and model-source
  switches keep `Used by` and Agent registrations synchronized). From the click
  until a snapshot with another status, error code, or observation time, or a
  refusal (or while offline), the row shows a requested load or download as
  started, labels a cancel, unload or remove under way (Cancelling, Stopping,
  Removing) in the status line in place of that action's button, with the
  row's actions off; a
  download the Computer accepted can be cancelled before its first progress. The status line reads Downloading with the percent done. A
  `loading` row running the one-time concurrency probe
  (`concurrency_probing: true`) reads Starting like any start, until the
  Computer publishes `loaded` with the verified `concurrency`.
  Model dialogs follow the app's plain style: a title, one sentence, and at
  most two buttons, with no tinted boxes, badges, or lists. Stop (the `actionUnload` action, which only frees memory: the Agents on the
  model start it again when they next need it) and Remove name the Agents that
  use the model and then lead the title with a warning icon. Make room picks the
  models to unload itself (fewest, unused first, stale IDs left out of
  `unload_first`), names them, and hands their non-busy Agents over once the
  new model loads (`Free up memory for {name}?`, `Stop and start`). When
  unloading cannot free enough it says `Not enough memory` with the need and
  the free memory, and offers only `Start anyway` (`force: true`) when the
  Computer allows it. Recheck memory stays in the page header.
  Settings › Models shows no model folder or file path and does not call
  `window.lingerDesktop.localModelsStorage`; `On disk` prefers
  `model.storage.disk_bytes`. Manual download source selection is hidden on
  Settings › Models so users always use automatic mirror selection; when an
  online owner opens Settings › Models (with an available library) or
  Settings › Voice (on Local) for a Computer that still holds a legacy
  non-`auto` preference (and `env_forced` is false), `useAutoDownloadSource`
  silently resets its preference to `auto` once per Computer per session
  without surfacing transient or unsupported-server errors. Decoupled
  `localmodels` kit updates live entirely inside lazy-loaded
  `local-models-kit-update.tsx` (adding zero bytes to the initial bundle) and
  surface exclusively inside `AdvancedDialog` (Settings › Models › Details) via
  `LocalModelsKitDetailsSection` — Settings › Models stays free of standalone
  top-of-page update banners or bottom-of-page update cards. Inside
  `AdvancedDialog`, `LocalModelsKitDetailsSection` shows the current runtime
  version and recent sync status (`Up to date`, `Automatically updated to
  vX.Y.Z`, `Update vX.Y.Z available`, live download progress, `rolled_back`,
  `failed`, `incompatible`, or backoff/failure-suppressed skip hints), an
  `Automatic runtime updates` switch (default ON, transparent zero-upload
  privacy copy, `LINGER_LOCALMODELS_KIT_AUTO_UPDATE` lock indicator, and
  gracefully omitted when an older Daemon omits `auto_update_enabled`), safe
  public-HTTPS `Release notes` link when provided by the manifest, `Roll back`
  whenever `rollback_available` is true, and contextual `Check for updates` /
  `Update` / `Retry` (`force_retry: true` on `smoke_test_failed`,
  `unpack_verify_failed`, `kit_migrate_failed`, `failure_suppressed`, or
  automatic rollback) actions. A check, update, or rollback the Computer
  accepted stays under way until a snapshot newer than the one it was sent
  against (`observed_at`) settles, so a stale snapshot never reads as the
  result. Its
  query key nests under `localModelsQueryKey(tenantId, computerId)` so existing
  `local-models` and `computers` SSE hints refresh it automatically. Per-model
  in-place inference engine upgrades live in lazy-loaded
  `local-model-engine-upgrade.tsx` (`0 B` initial bundle impact): expanded
  details mount `LocalModelEngineUpgradeSection` (incremental download size,
  weights-preserved reassurance, NVIDIA driver dialog link when blocked by CUDA
  driver, live `staging`/`waiting_for_idle`/`restarting` progress, and
  non-destructive `rolled_back` warning with Retry while keeping the model
  `Running`), idle models upgrade immediately without a modal, and loaded models
  confirm via `UpgradeEngineDialog` with busy-deferral (_Upgrade after current
  reply_) and force-stop (_Stop active tasks & upgrade now_) paths on `409`
  `AGENT_HAS_ACTIVE_RUNS` / `MODEL_BUSY`.
  Opening the page or
  reconnecting an offline Computer auto-refreshes `model-source` and triggers a
  fresh `POST .../local-models` memory snapshot for the owner, while
  `LOCAL_COMPUTER_OFFLINE` disables BYOK edits immediately. A Computer's detail
  on the Computers page links here, reads `model-source` for its active runtime
  pill, and reads no local model library state itself.
- `src/features/voice-settings`: Settings › Voice (`settings/voice`), the only
  place voice models live; Settings › Models has no voice tab or
  sections. One `Voice mode` segmented control (`SegmentedTabs`, `Local` |
  `Cloud`, wrapped with `[data-voice-source]`, with the success-colored dot on
  the source in use, matching Settings › Models' `ModelSourceTabs`) sits
  directly under the page heading. The tabs only choose which source's setup
  is shown; the saved source changes when the Human picks a local model (or a
  local voice model) on Local, or presses `Switch to Cloud` (enabled once a
  cloud key is set) on Cloud. While Cloud is in use, no local model reads as in
  use and no local TTS is pre-warmed. It shows that source's setup
  (`[data-voice-source-panel]`) after waiting for
  both `voice-settings` and `voice-media-policy` so Local users see a loading
  skeleton instead of a Cloud panel flash. The choice is `speech_provider`
  (`cloud` or `local`, saved with `local_computer_id`; `auto` reads as what
  TeamHub dispatches to, preferring Local on cold start when an online Computer
  is available and no cloud key is active). TeamHub's `VoiceMediaPolicy` is the
  single source of truth for Voice Mode routing (no browser `localStorage`
  live-mode flag): Cloud uses Grok or GPT-Live when `live_supported` is true (else
  cascaded Live or dictation), while Local (`speech_provider === "local"` or
  `active_speech_provider === "local"`) never starts cloud Live and uses cascaded
  Live or dictation. Local is offered only when the Voice media policy reports
  `local_speech_enabled: true`; otherwise the page is Cloud only and reads no
  Computers. Switching to Local waits for the Computers list and forwards
  `configure` to local speech and local TTS. Sections are labelled regions built
  from `voice-settings-layout.tsx`:
  1. Cloud: `Live voice calls` groups xAI (Grok) and, when supported,
     OpenAI (GPT-Live 1.1) in one card with the same short description.
     The card is a radio group. Each configured row selects the device
     preference per tenant independently of its key button. A single
     configured provider is selected automatically. With both configured
     the default is Grok. A checked radio alone marks the selected cloud
     model. Server-managed Live keys show `Set by your server` without
     exposing environment variable names. The OpenAI dialog explains the model
     access check and API credit usage. Throttling and exhausted credit have
     separate messages. Cascaded Live uses an agent hint without a cloud
     provider name. Local model rows retain their separate `In use` label.
     `Meeting recording` (Soniox) has its own card. All keys use
     `ProviderKeySettingRow` (`api-keys-settings.tsx`) as in Settings › Services,
     rendered through `SettingRow`: provider brand logo, one-line description
     (`Not set on this server.` when storage is unavailable), and an `Add key` /
     `Replace key` button when `can_save` is true. Clicking the button opens a
     `ModalDialog` backed by `useProviderKeyForm` (`PUT
/v0/voice-provider-keys/{provider}`), with a `Get a key` link to the
     provider's console and a draft visibility toggle. Missing cloud keys lead
     here from `VoiceKeyDialog` through `?provider=xai`, `?provider=openai` or `?provider=soniox`,
     which shows the Cloud panel and opens that provider's key dialog when
     editable even if `speech_provider` is `local`, without a banner and
     without mutating the saved source on navigation. `ApiKeysSettings` manages only Composio; voice keys have no
     second form there or in the setup dialog. Cloud shows `Language` and
     microphone `Input` together in one card below the provider sections,
     without a `Text to speech` section.
  2. Local: `Speech to text` (`VoiceLocalModelsSection` listed inline, then one
     card with `Language` and microphone `Input`) and `Text to speech`
     (`VoiceTtsSection`:
     `VoiceTtsModelRow` listing local TTS models inline without a `System speech`
     option, then `Voice` with `Preview`; switching voices stops active preview,
     fallback notices render once, and idle local TTS pre-warming runs only when
     local TTS is selected); playback uses the saved `tts_speed`,
     which the page does not edit, because the Human can ask Live to speak
     faster or slower.
     Voice settings has no separate `Microphone` heading, advanced hardware
     section, Computer picker, or GPU toggle. Local speech prefers an online
     Computer (configured, desktop, then first available), falling back to an
     offline Computer only when none are online. Synthesis requests retain
     the saved `use_gpu` preference.
     Both local lists are radio groups of `ModelChoiceRow`s
     (`voice-model-choice.tsx`); the row itself is the radio that picks the
     model. Rows carry no brand icon or model name: the title is a capability
     label from structured fields (`quality_rating`, `language_count`,
     `disk_size_bytes`). The `fast-cjk` model (SenseVoice Small) is `Tiny`.
     When it is offered, `visibleLocalSpeechModels` hides absent
     `cohere-transcribe-2.0-nano` rows and keeps existing downloads usable
     and deletable as `Legacy`. Without `fast-cjk`, a compact multilingual
     model under 550 MiB can be `Tiny` alongside a full-size `Accurate` model.
     Other labels include Multilingual and Standard. Any
     remaining same-tier collisions read Higher or Best quality by size.
     The line under the label names
     up to two known languages (e.g. `English and Chinese · {size}`) or falls
     back to `{count} languages · {size}`, replaced by download, loading or
     failure status while one applies. Download, Cancel, Retry, and (once
     direct Delete icon button sit at the row's end, with no expandable details
     drawer. The delete and runtime-failure dialogs name the model by its label.
     TTS lists put MOSS first without changing the selected model or default
     fallback. Both ASR and TTS lists resolve the model in use like TeamHub
     dispatch: saved model, Computer's configured or active model, then the
     first downloaded model. Idle unloading does not clear selection, an
     unavailable saved model does not select a fallback, and removing the model
     in use clears only `local_model_id`, keeping the Human's Cloud or Local
     choice. Refresh appears on the card of a Computer that reports local speech
     unavailable (silence auto-stop and idle-unload TTL are fixed to defaults of
     `0` and `900s`). Manages local speech models (`local-speech` invalidation
     hints, background `load` prewarm on selection, and fallback notices) and
     browser-local
     microphone selection (`localStorage` only); there is no microphone test. Changing speech config or active speech
     provider retires idle live `VoiceControlProvider` sessions so the next
     recording picks up the new provider/model immediately without interrupting
     active captures. A runtime in state `error` shows a danger card naming the
     model's label, with the Computer's detail folded under Technical details,
     and Try again (a `load` action), Use another downloaded model, Switch to Cloud
     (selecting Cloud) and Save diagnostics, and that model's row reads Failed to
     load instead of In use. A TTS model that carries its own load error shows it
     on its row only. An accepted download stays Downloading until its
     model leaves the state it was requested from (or 60 seconds pass) and shares
     `steadyModelDownload` (across local speech, local TTS, voice quick setup,
     local LLM rows, and engine upgrade staging) so progress stays monotonic
     across multi-file verification and never falsely jumps to 100% before all
     bytes complete; bytes that restart after final verification keep showing
     100% with the verifying progress bar. A download or load answered
     `LOCAL_SPEECH_ACTION_UNCONFIRMED` (the kit started after the answer
     deadline) waits the same way, and says the action was not confirmed only if
     nothing moved. Downloading rows show the Local Models status dot with
     `Downloading · {percent}%` and the progress bar, with throttled 25%-step
     `aria-live="polite"` announcements. Local
     quick setup in the voice key dialog also shows only when the policy reports
     `local_speech_enabled: true`. Every `useVoiceMediaPolicy` reader and the
     voice backend (`VoiceBackendController`) read the policy again on its
     Tenant's `computers`, `local-speech`, and `local-tts` hints and on a stream
     resync, and a Voice Mode, Meetings, or Pocket Notes dictation click whose
     policy offers no voice reads it again and, while the saved choice is local
     speech, waits up to 15 seconds for the Computer to report it (the control's
     hint or status says so) before asking for a cloud key, so a Room opened
     before the Computer reconnects after a restart still starts local speech.
     When a Soniox key is already configured while `voice_media_supported` is
     false (local-only speech unavailable), `VoiceKeyDialog` offers direct
     one-click cloud activation (`Use Soniox`) without adding a duplicate key
     form. The voice backend loads its engine from the first policy that offers
     transcription and keeps it for the Tenant; later reads change only the
     capabilities, so a new active Room or a Computer dropping mid-meeting never
     ends a running recording. Non-Live Voice Mode (`chat_dictation`) with
     `tts_engine: "local"` or `"system"` speaks replies itself: local TTS
     subscribes to the runtime's `linger-dictation-reply` LiveKit audio track
     (preserving native WebRTC AEC for spoken barge-in), streams newly arriving
     Agent replies via `voice-dictation-reply-watcher.ts` and
     `linger.voice.dictation.tts`, and exposes the reply `soundOff` mute toggle
     in both `VoiceModeControls` and `VoiceModeMiniWindow`.
- `src/features/settings`: Settings shell (`SettingsLayout`) and sections,
  including Settings › Phones (`settings/phones`, `PhonesSettingsPage`) for
  one-time QR phone pairing, paired phone approval and removal, same-Wi-Fi and
  Tailscale direct connection status, and Relay status and toggle. On the
  desktop that owns the local server, Phones also mirrors General's Keep
  online setting. Only shells reporting `closedLid` show lid guidance.
  A failure with the switch off warns that power settings may need recovery.
- `src/i18n`: the interface languages (English and Simplified Chinese).
  `messages.ts` re-exports the React-free core from
  `@linger/service-kit/messages`, which the desktop shell shares,
  `language.ts` holds the language on screen and the stored choice,
  `desktop-language.ts` reports a stored choice to the desktop app so its
  menus and pages follow, `use-translation.tsx` is the React side, and
  `locales/` holds one catalog per translated language plus its glossary,
  which the desktop catalog follows too.
- `src/test`: unit-test support, including the in-process TeamHub test server.
- `e2e`: Playwright product workflows; every spec runs on the real TeamHub and
  Document Runtime stack (`make check-e2e-room-document`).

## Important Conventions

- Every Settings page is built from `src/features/settings/settings-ui.tsx`:
  `SettingsPage` (width, heading, actions, body spacing; or
  `SettingsPageHeader` where the heading depends on state the page loads),
  `SettingsSection`, `SettingsCard` (or `settingsCardClassName` /
  `settingsSurfaceClassName` on a non-`div`), `SettingRow`, and
  `SettingsStatusBadge`, and segmented choices use
  `SegmentedTabs` or its `segmentedTrackClassName` / `segmentedItemClassName`.
  A page does not restyle its own copy of these; a variation changes the shared
  piece for every page. Settings shows no success color except the dot on the
  segmented source in use: a thing that works says nothing, and only what
  needs the owner's attention is colored.
- The first-visit Agent introduction uses its display name from TeamHub,
  including the default `Linger` name and any name the Human chooses.
- The login page keeps Linger's headline and day timeline on the left,
  and the sign-in form on the right. A faint white grid fades gently into the
  form's white background without a dark panel, colored glow, or blur. The
  timeline speaks in the first person and uses dark and muted text on white;
  reduced motion holds its first nudge still. Below 64rem the illustration is
  hidden, while remote browser and Thin Client sessions keep the email/password
  sign-in form with visible labels. In pure-local Desktop mode
  (`useDesktopLocalWorkspaceState()` in `src/app/desktop-shell.ts`), `/login`
  silently authenticates through `localAccount` without rendering email/password
  fields (showing a minimal Retry connection + Save diagnostics recovery card if
  local services are not yet ready), `AccountMenu` shows `Local workspace`
  without `Log out`, and **Settings › General** hides the credential plate and
  shows the `Keep online` switch with its power and lid guidance.
- Login body copy uses the Room font and chat body typography tokens. Times,
  dividers, and the footer use the chat metadata tokens. Its titles keep their
  own scale, with desktop content inset toward the middle on both sides and
  the left copy and timeline inset by two additional 40px grid cells. Linger
  uses the fox portrait on its teal tile.
- The login header uses the transparent horizontal Linger wordmark in
  `public/linger-wordmark.svg`, with the proportions of `assets/logo-horizontal.svg`.
- The Another Me Chat shows a collapsed header alert icon while TeamHub's
  Another Me carries `background_failure` (three or more failed background
  model calls in a row), revealing the explanation (naming the configured
  runtime when known), a link to Settings › Computers, and a dismiss action on
  hover, focus, or click. Its dismissal persists in `sessionStorage` per Room for
  the active reason code (cleared on sign-out or when a new session starts) and
  reappears if the reason changes or if TeamHub clears the streak (observed by
  `RoomShell` even while viewing another Room). Ended Agent Runs (failed,
  stopped, or with unconfirmed follow-ups) plus deleted-Agent and left-Room
  notices render as centered timeline pills, while local Runtime notices above
  the composer use the same `sessionStorage`-backed dismissal store and reappear
  on a different issue or after a confirmed healthy state. A Run with
  `cleanup_unconfirmed` asks the reader to check what it did and restart Linger
  on the Computer where it ran before retrying.
- In Live, a `user_turn` with `continuation_of` set to a turn ID adds the new
  words to that turn only while it is waiting to be saved. After its send
  starts, show and save just the new words. Null marks an independent turn,
  including deliberate repetition. Older runtimes may omit the field and
  send cumulative transcripts. Keep unsaved Live replies in spoken order
  before the next queued or saved turn in Chat, as in the voice window.
  Display a localized timeout notice when Live
  cannot play it, distinguishing an unstarted action from an uncertain result.
- Switching between Meeting and Voice Mode ends the previous session and
  releases its microphone before the new mode starts. Meeting saving can
  continue in the background. The sidebar Meeting entry spins only while a
  Stop or save is under way: a transcript recovery shows its attempt
  ("Recovering 2/8"), and a Stop that failed three times or a failed recovery
  shows a red dot and opens the window on its Retry without starting a new
  recording. If browser activation expires during the switch in a browser,
  the new mode opens in the page; the desktop app needs no activation.
  During Live, the Meeting entry offers to start a new Meeting even while an
  earlier one is saving. Both in-page voice windows retain a visible, draggable
  bar. The recording window's title bar uses the window's surface colour
  in browsers and the desktop app. Voice Mode's bar is its white
  island: Another Me, a one-line state, four pill bars that follow the
  microphone, and the controls (mute, reply sound, conversation, hang up). It
  says Waking up until the call listens and, in Live, until the runtime's
  `linger.voice_provider_ready` attribute says the live model is connected
  (a runtime without it counts as connected), and in dictation while the
  runtime's `linger.voice_asr_loading` attribute says a local speech model is
  still loading; meanwhile Another Me rests grey and breathes, with every
  control already in place, then it leans in once. A Runtime failure code
  starting `local_asr_` reads, with the
  next steps, as a local speech model that failed to load for the Runtime's
  `local_asr_model_` family, as an offline Computer for
  `local_asr_local_computer_offline`, and otherwise as local speech
  recognition that is not responding.
  For each Live audio stream Web reads `totalSamplesReceived` with a fallback to `samplesReceived`.
  Meeting startup separates microphone connection (`Connecting the microphone…`)
  from speech recognition readiness (`Starting speech recognition…`), bounds
  retryable Capture start errors (`requestVoiceCaptureStart`, max 4 retries /
  20 s), never re-prompts the microphone on non-microphone readiness or
  connection timeouts, and fails fast when the LiveKit agent participant or
  TeamHub's `GET /v0/voice-sessions/{id}` (`runtime_failure_code` /
  `runtime_failure_terminal`) reports a terminal ASR failure. On join or
  reconnect, the first LiveKit agent join or attribute update reporting the
  current publisher generation and microphone track as ready prompts an
  immediate TeamHub recheck. The 200 ms poll remains the fallback. A local
  speech model can still be loading when input is ready. During an active
  Meeting capture, `observeVoiceRoom` tracks `linger.voice_asr_failure_*` and
  `linger.voice_asr_loading` as structured `asrFailure` / `asrLoading` state and
  `VoiceFocusNotices` surfaces live ASR failures while keeping the microphone
  published so the separate recorder continues saving meeting audio. When a
  cloud ASR failure (`isCloudAsrSwitchableFailure`) occurs while
  `local_speech_enabled` and `local_speech_available` are true and
  `active_speech_provider !== "local"`, all four voice error surfaces (Meeting
  `VoiceFocusNotices`, chat `VoiceLiveDraftRow`, floating `VoiceModeMiniWindow`
  error banner with PiP auto-expand, and `PocketNotePanel`) offer a gated
  `Switch to Local Speech Model` (`Switch to Local Speech` once ready) CTA:
  in-page non-recording surfaces open `VoiceKeyDialog` with `preferLocal`, while
  active Meeting recordings and floating PiP windows navigate the main window to
  `/t/:tenantId/settings/voice` (and restore/focus the main window via
  `window.lingerDesktop.voiceWindow.showMainWindow` + `window.focus()`) without
  interrupting active audio capture.
  In the Room the Human's live words fade in phrase by phrase as in the
  window, and leave the moment the turn shows in the outbox. Active microphone
  capture in Voice Mode (Live and dictation) and Meeting recordings monitors
  raw PCM energy through `observeAudioLevel` / `observeMicrophoneSilence`; if
  unmuted active capture stays strictly at digital zero for ~5.5 s, Voice Mode
  changes its island state to `No mic audio` and both surfaces show a warning
  guiding the Human to check Microphone settings or restart Linger (offering
  direct `Microphone Settings` and `Restart Linger` actions on macOS Desktop,
  and clearing immediately on mute or non-zero audio). Both Meeting and
  Voice Mode stay in the page in browsers: neither opens browser picture-in-picture,
  whose title bar and controls the page cannot hide or style. The desktop app floats
  them in its own always-on-top window, which stays up while the main window
  is minimized or closed to the tray: when the preload offers
  `window.lingerDesktop.voiceWindow.floats` (older apps:
  `voiceWindow.showMainWindow`), `voice-pip.ts` opens it with
  `window.open("")` (the desktop main process allows only that call) and is
  the only place that knows which kind of window it got. In the desktop app
  the voice windows live only there: Meeting opens floating, also when the
  page finds a running recording after a reload, and shows in the page only
  if the app refused the window, so Stop stays within reach; it offers no
  Float button and does not ask again. A desktop app without
  that field keeps voice windows in the page with no float button. Voice Mode
  has no float button: it floats when it starts. Only the floating window's
  title gets a tooltip, and only while it is cut off. In the page on macOS they stay out of the
  window drag strip. In the page both windows resize by any edge or corner
  (`voice-window-resize.tsx`), down to a minimum size and never past the
  viewport; the corner grip also takes arrow keys. Dragging the title bar
  keeps the whole window inside the viewport too, and a window that grows
  where it sits, or whose viewport shrinks, moves back in. Neither window can
  be taller than the viewport leaves room for, so the header stays reachable.
  The size lasts while the window is open and is not stored. Voice Mode opens
  as the island alone; its arrow (and the spoken expand and shrink) opens the
  conversation directly under it with the chat's resize timing
  (`AutoHeight`); a dragged size lasts through closing (its width) and
  opening again (its height), and the window keeps one width either way. Only
  the open conversation resizes by its edges. A floated Voice Mode window
  also opens as the island alone (96px, the desktop app's minimum) and grows
  to show the conversation or shrinks back inside the arrow's click, frame
  by frame with the same timing and easing, the island staying at its top and
  the conversation going once the window has shut over it. It keeps its
  width and the open height the Human gave it. A minimized
  recording resizes in width only. Meeting exposes its collapse arrow from
  startup, before its Capture arrives. Its in-page body uses the same
  `AutoHeight` timing as Voice Mode, preserving the expanded height, transcript
  scroll and Ask draft through collapse. A floated window has no handles: the
  desktop app resizes it.
- The compact primary rail reveals labels on hover and keyboard focus without
  moving link hit areas or neighbouring links. A stationary pointer at an edge
  must not trigger repeated hover enter/leave; sidebar expansion and Chat list
  collapse remain explicit button actions. Pointer movement only resizes during
  an active drag; keyboard resizing and double-click reset remain available.
- Opening Meeting from the sidebar requests the initial floating-window
  size in the desktop app so a new recording opens expanded. In browsers it
  opens the in-page window and offers no Float or Show Linger controls; the
  floating window has none either and is moved by its native title bar.
- Recording desktop-window collapse remembers that window's actual
  expanded outer dimensions and restores both dimensions with an absolute
  resize inside the user's click, bounded by the current screen. A pending
  native resize must not replace the saved expanded size with collapsed
  metrics. Collapse never closes the window or stops the recording; native
  window placement remains under desktop control. Stop preserves the current
  recording view and window dimensions. A minimized window, in the page
  or floated, shows the confirmation
  actions side by side within its control row in place of Pause and Stop, so
  they stay on screen wherever the row sits and never draw over the controls;
  the timer stays beside them while it fits. An open window keeps the vertical
  confirmation card. Escape or Keep recording returns focus to Stop.
- Closing a desktop recording window ends the recording at once; there is no
  way back into the page or to the main window from it. A Stop that fails
  after the close keeps a still-running recording and opens its floating
  window again at full size, showing why Stop did not end it. Nothing sizes a
  window right after `window.open`: it has not laid out yet and reports no
  inner height. Closing a floated Voice Mode window ends the call. Browser visibility or focus changes never decide
  whether a window close ends a session.
  Recording moves one portal host between documents so paused state, Ask
  drafts and transcript scroll survive the move. Hide it while processing a
  native close.
- Pausing a recording mutes the shared microphone for that recording only:
  the microphone track can outlive it, so a new recording turns the
  microphone back on before it starts, and Start on a running paused
  recording keeps it paused.
- Gmail and Outlook message approvals show the subject and recipients once.
  The subject row toggles the preview and owns its hover highlight; the
  recipient line stays outside the control. The shared AutoHeight transition
  and chevron rotation use the chat resize timing and reduced-motion setting.
  Expanding replaces the compact recipient line with read-only
  From/To/Cc/Bcc headers, followed by the full body and attachments. An empty
  Cc row reads None; Bcc appears only when populated. Email
  actions are Send and Don't send; declining does not request a reason.
- Feishu Mail setup in the connection card and app management dialog reads the
  same account-scoped status. Rechecking does not create a connection or
  open OAuth. The connect action starts authorization after setup is ready.
- A mail canvas (`gmail` or `feishu_mail` target) message segment renders as its email card
  (`rooms/chat/message-mail-canvas.tsx`), laid out like a message approval:
  subject row with open-in-panel and expand controls, recipient line, then
  Send and Don't send, or one receipt line once decided; an unknown result
  keeps Send again and Don't send. Only members who can edit see the actions,
  and with several Gmail accounts a Send from picker chooses the sender.
  Expanding mounts the same collaborative editor as the side panel; Send waits
  until it is saved and posts the digest the card last loaded, refreshed after
  each durable save. Clicking Send is what uploads to Gmail; the side-panel
  canvas has no Send.
- Active product data comes from TeamHub, never retired Workspace APIs. Web has
  no fixture backend and no build mode that swaps TeamHub out.
- Unit tests that need TeamHub use `createTestTeamHubRuntime`
  (`src/test/teamhub-test-runtime.ts`): the real typed client against an
  in-process `TeamHubTestServer` that answers seeded reads. Declare every write a
  test depends on with `runtime.server.on(...)` or an `accept*` helper; an
  undeclared request fails with `TEST_ROUTE_MISSING`. Tests of one client call
  may inject `fetchRequest` (`fetchDouble`) instead.
- Unit tests must not depend on machine speed: rely on the global 5s async wait (Testing Library and `vi.waitFor`) instead of per-test `timeout` options, use fake timers for time-based behavior, and put real Vite/Rollup builds in `*.build.test.ts`.
- TanStack Query owns remote state; route loaders only ensure feature-owned queries.
- Components do not handwrite TeamHub endpoints or wire DTOs. Every TeamHub
  request names a generated contract path through the `openapi-fetch` client in
  `src/features/teamhub/teamhub-api.ts`; SSE, XHR upload, and download URLs use
  its `teamHubUrl`.
- Web never serves the Local Computer release. The Agent Service owns
  `/install/`: the production static host forwards `/install/`,
  `/v1/runner-gateway`, `/v1/local-mcp-relay/`, and `/v1/context-content/` to
  `TEAMHUB_NODE_SERVICES_URL` when it is set, and Vite
  development forwards `/install/` to the local Agent Service listener. Both
  hosts forward the Computer `teamhub` CLI's `/api/agent/` to
  `TEAMHUB_BASE_URL`, so a Computer needs only the Web origin.
  Never bundle installers or CLI releases into Web. The desktop app's own local
  server runs with its built-in Computer and ships no `/install/` release, so
  when `window.lingerDesktop.localServer.owned()` (falling back to
  `localAccount.available()` on older desktop builds) reports true
  (`useCliInstallAvailable`), Web hides standalone CLI daemon download, update,
  and terminal troubleshooting entry points across Computers, LocalComputerGate,
  and Agent creation; browsers and desktop windows connected to a remote server
  keep them.
- Effects owning SSE, WebSocket, polling, timers, or subscriptions may depend only on resource identity; UI callbacks and presentation state must not recreate them. Lifecycle changes require a test proving unrelated rerenders do not resubscribe and identity changes clean up exactly once.
- Browser configuration for local Vite reads `import.meta.env.VITE_*`
  through the app config boundary. Production builds follow the page origin
  (same-origin TeamHub `/v0` and Document Runtime `/document-collaboration`)
  so one image works on every gateway, test environment, and deployed
  environment.
- Use Tailwind and local components; do not add a broad UI library. Render UI icons
  only through `Icon` from `src/components/ui/icon.tsx` with
  `@hugeicons/core-free-icons` (14px in rows and menus, 16px in buttons and the
  rail).
- Styling: Tailwind utilities plus design tokens are the standard. Use token
  classes (Town semantic tokens such as `text-muted-foreground`, or
  `--color-app-*` roles such as `text-app-ink`) instead of hex arbitrary values;
  when no token fits, add one to `src/app/visual-theme.css` and the
  `@theme inline` block in `src/app/globals.css`.
- Input hints use `--app-placeholder` / `text-app-placeholder` across native
  fields, chat composers, select prompts, and editable empty states. Keep
  entered text and adjacent labels on their own text tokens.
- Chat Markdown ends bare URLs at CJK prose punctuation without changing
  explicit links, email autolinks, or code spans.
- The Room and Thread composers keep the last 50 sent messages of up to
  2,000 characters per draft scope in this browser's `localStorage`
  (`room-drafts.ts`); a full quota drops older entries, and local sign-out
  clears them with the drafts. From an empty draft, ArrowUp on the first line
  and ArrowDown on the last line step through them, with a `History n/N`
  label, unless a picker is open or an input method is composing; unsent text
  is never replaced. Stepping past the newest message empties the composer;
  editing a recalled message makes it the draft.
- Room avatar stacks give each tile an opaque surface behind the member's
  portrait or initials so overlapping members never show through one another.
- Room and Agent rows in `RoomSecondaryNavigation` expose one trailing `···`
  button plus right-click menu (`Pin/Unpin`, `Rename`, separator, `Delete Room`
  / `Delete Agent` — `Another Me` is never deletable) inside `.room-nav-action-menu`.
  Inline rename (`NavRowInlineRename`, `RoomSettingsPanel`, `AgentInfoContent`)
  guards `Enter` with `isImeComposition` (from `src/lib/ime.ts`), reuses row line 2 for hints/errors
  inside `min-h-14` without shifting row height, and keeps `PanelFooterActions`
  sticky (`sticky bottom-0 bg-card border-t`) while lazy-loading
  `RoomDeleteDialog` and `AgentDeleteDialog` (`.porcelain-confirm-dialog`) so
  delete dialogs stay off the initial JS bundle budget. Place
  `-webkit-backdrop-filter` before `backdrop-filter` in `globals.css` so
  LightningCSS keeps both declarations.
- Published folder segments (`artifact_tree`) render `FolderFanCard` regardless
  of whether `entry_document_id` is set, so pure Markdown/file folders stay
  interactive. Legacy messages lacking `preview_items` degrade to blank
  paper-lines fan sheets and lazy-fetch `/v0/document-publication-groups/{id}/items`
  when expanded. Homogeneous folders keep extension badges neutral gray;
  `FolderFanDeck` is lazy-loaded (with CSS in `src/app/globals.css`) to keep
  the expanded rail and Web directory modal off the initial JS bundle budget.
- Compose conditional class names with `cn` from `src/lib/cn.ts`.
- Do not add CSS Modules or feature-level `.css` files, and do not add new hex
  colors in TSX. Use inline `style` only for runtime-computed values.
- Keep element-level CSS resets (for example `button, input { font: inherit }`) inside
  `@layer base`; unlayered rules beat Tailwind utilities and silently disable `text-*`
  classes. Reference CSS variables for font families with
  `font-(family-name:--var)`, never `font-[var(--var)]`, which Tailwind reads as a
  font-weight.
- Two Tailwind utilities that set the same CSS property are resolved by their order
  in the generated stylesheet, not by their order in the `className` string. Writing
  the one you want last does nothing. Never stack competing `display` or `position`
  utilities on one element, and never pass such a utility to a component that already
  hardcodes one: `.relative` is emitted after `.absolute`, so an `absolute` handed to
  a component whose base classes include `relative` is dropped and the element falls
  back into normal flow; `.block` is emitted after `.line-clamp-*`, so adding `block`
  replaces the `display:-webkit-box` the clamp needs and the clamp stops truncating.
  Put the conflicting utility on a wrapper element instead. Neither typecheck nor
  React Doctor catches this and it renders fine in unit tests, so assert the outcome
  (the wrapper carries the positioning, the clamped node carries no `block`) in a test
  and confirm that test fails when the utility is put back on the same element.
- Interface text on a translated surface comes from a message, not a literal.
  English is the source and the fallback: a string with no translation shows
  its English text.
  - Add a string: declare it in the feature's `*.messages.ts` with
    `defineMessages("<namespace>", { name: "English text" })`, show it with
    `const t = useT()` and `t(messages.name)`, and add the same
    `<namespace>.<name>` to `src/i18n/locales/zh-CN.json` following
    `src/i18n/locales/zh-CN.glossary.md`. `src/i18n/catalog.test.ts` fails when
    a key, a `{placeholder}`, a `<tag>` or a plural form is missing from a
    catalog, or when a catalog keeps a key the source no longer has.
  - Values go in `{name}` placeholders (`t(m.space, { name })`); never join
    translated fragments into a sentence, because word order differs. A count
    is a plural message, `{ one: "{count} file", other: "{count} files" }`,
    called with `count`; a catalog lists the plural forms of its own language.
    An element inside a sentence is a `<name>…</name>` span rendered with
    `RichMessage`, which keeps user-supplied text as text.
  - Outside React (a toast, an error built in a helper) call `translate()`
    when the text is shown, never at module load: a module-level string keeps
    the language it was created in after the Human switches.
  - Dates and numbers inside translated text take `formatLocale(language)`.
    `lib/date-format.ts` stays on `APP_LOCALE` for surfaces that are still
    English, so one screen does not mix an English sentence with a Chinese
    date; a translated surface passes its locale or translation to those
    helpers.
  - A label on a translated surface follows the language, so CSS and DOM
    queries never select by its text. Use a class or a `data-*` marker such as
    `data-voice-area` and `data-chat-composer`, not `[aria-label="…"]`.
  - A translated control tells Voice Mode what clicking it does with a
    marker, never with words in its label: `data-voice-risk="never"` for
    deleting, removing, sending, leaving, signing out, paying, archiving or
    discarding (spoken commands never click it, the live model asks first),
    `data-voice-risk="confirm"` for other decisions such as approve, deny or
    revoke (the live model asks first), and `data-voice-close` on the button
    that closes its panel or dialog. An `ActionMenu` item takes `voiceRisk`.
    `voice-risk-markers.test.ts` fails when a control named by such a message
    lacks its marker.
  - Text this client keeps beyond the screen (the Outbox, saved state) is
    stored as a reason or a key and worded when it is shown, so it follows a
    language switch and a reload. `pending-message-failure.ts` is the pattern:
    the Outbox stores `failure.reason`, the hook words it with `t`.
  - Names and text that people or Agents wrote (Agent names, message
    previews) are data and are shown as they are. Built-in default Agent
    profile fields (`New Agent`, starter Agent names/descriptions/instructions,
    and Another Me default instructions) are worded at display time when they
    exactly match their defaults, and edit controls prefill that localized text
    while keeping save disabled until the Human changes it (persisting edits
    verbatim and skipping no-op writes matching the stored English default).
    `@mention` tokens always use the stored TeamHub name.
  - TeamHub stores blank Agent and Another Me openings in canonical English
    with stable option IDs (`opening_*`). This client localizes both openings
    at display time (including Direct Room latest-message previews), and
    submits the localized choice label when a Human clicks a blank Agent
    opening preset in a non-English UI so TeamHub hands off that language to
    the Agent.
  - The client usually words TeamHub's own copy from what it means, such as
    a status from its stable code
    (`agent-availability-text.ts`), a card's ask from its kind and fields
    (`card-prompts.ts`). A code or kind this client does not know shows
    TeamHub's English.
  - Errors are worded from the code only when TeamHub's message says nothing
    more (`teamhub-error-text.ts`: expired sign-in, rate limit, server error,
    a response without a TeamHub body). `FORBIDDEN`, `CONFLICT`, `NOT_FOUND`,
    `INVALID_REQUEST` and the like keep TeamHub's message, which says what to
    do; a case worth its own wording needs its own code from TeamHub.
  - Fixed catalog text (`web-search-backend-text.ts`, `app-groups.ts`,
    `runtime-model-label.ts`) keeps a copy by id
    for other languages only, through `teamHubCatalogText`: English shows
    TeamHub's text, so a change on the server shows at once.
  - Add a language: add it to `LANGUAGES` and `catalogLoaders` in
    `src/i18n/language.ts` and add `src/i18n/locales/<tag>.json`. Catalogs
    load on demand, so English users download none.
  - The choice is stored on the device (`localStorage["linger.language"]`);
    an absent value means no explicit choice, which is English today. Tests
    start in English: `src/test/setup.ts` resets the language after each test,
    and a test of translated text reads the expected string from the catalog
    instead of writing Chinese, which the repository gate allows only under
    `src/i18n/locales/`.
