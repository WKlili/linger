# Local Computer Conventions

## Boundary

- This directory owns the resident Local Computer Daemon, its local control
  CLI, outbound Runner Gateway transport, workspace grants, provider process
  supervision, and Runtime execution.
- The Go implementation under `local-daemon/` is the only Local Computer
  Daemon and Runtime execution implementation, and `local-daemon/cmd/linger-computer`
  is the control CLI the release bundle ships as `cli/linger-computer`. The bundled Node runs only the `teamhub` CLI, the managed
  Computer tools, and the bundled Pi runtime.
- The Desktop app (`apps/desktop`) ships the same Daemon and runs it as its
  child. A `desktop` config section selects Desktop mode: no
  self-update, shutdown when stdin closes, status lines on stdout, and the
  app's TeamHub CLI directory.
- It consumes generated Runner Gateway contracts and shared Runtime packages.
  It must not import another `apps/*` source tree or own TeamHub records, Agent
  orchestration, model selection, or Room callback behavior.
- It executes the local-model library actions a Computer owner chose
  (download, cancel, load, unload, remove, refresh) through the installer's
  `localmodels` tool, and is the sole owner of localmodels stop and startup
  restore (`internal/localmodels/lifecycle_stop.go`,
  `internal/localmodels/lifecycle_restore.go`):
  - On stop (`Library.StopAll`, exposed via owner-only `POST /localmodels/stop`,
    optional `{"stop_localmodels": true}` on `POST /shutdown`, and stateless
    `linger-computer-daemon localmodels stop`), the Daemon records active LLM
    models into `<home>/runtime/localmodels/resume-models.json` atomically,
    stops Speech and TTS sidecars via direct loopback HTTP `POST /v1/{speech,tts}/shutdown`
    when runtime metadata exists, prefers `stack down --all --json` /
    `library unload --all --json` with automatic fallback on older kits, and
    clears in-memory snapshots.
  - Headless `linger-computer daemon stop` and self-updates default to
    `stop_localmodels: false` (keeping loaded models warm); pass `--stop-models`
    to unload them. Desktop `before-quit` explicitly stops local models before
    terminating the Daemon.
  - On startup (`Library.StartStartupRestore`), the Daemon waits read-only for
    any existing legacy `operation.sqlite` (`installer_lock.go`, never creating
    it), reuses already-healthy engines without reloading, restores models from
    `resume-models.json` or stale on-disk `loaded` records while respecting an
    explicit empty `resume-models.json` (Standby), clears `resume-models.json`
    atomically, and republishes snapshots and Pi catalog in-place with zero
    Daemon restart.
  - `linger-computer-daemon model-source apply` is the sole atomic writer of
    `model-source.json`, accepting `--claude-path`, `--codex-path`, `--pi-path`,
    and `--bundled-pi-path` to filter and persist non-harness `runtime_paths`.
  - Signed `localmodels` kit resolution and component updater
    (`internal/localmodels/kit_manifest.go`, `kit_active.go`, `tool_handle.go`,
    `kit_unpack.go`, `kit_smoke.go`, `kit_updater.go`): on startup (and in
    stateless `localmodels`, `model-source`, and `setup-*` CLI paths), the
    Daemon verifies any `<toolsRoot>/active.json` record
    (`linger.localmodels-active/v1`) fail-closed against the pinned Ed25519
    `keyId` registry, Schema v2 compatibility gates (`cliContract` major `3`,
    `archiveLayout`, `LINGER_APP_VERSION` vs `min/maxLingerVersion`,
    `minDaemonVersion`, `maxCatalogModels`, required disk/HTTP contracts,
    managed runtime baselines), and non-symlink `<toolsRoot>/<sha256>/tool.json`
    integrity, activating it when newer than the bundled baseline and retiring
    stale or incompatible records on startup while leaving
    `LINGER_LOCALMODELS_DEV_*` untouched. `Library`, `ModelSource`,
    `SpeechLibrary`, and `TtsLibrary` share one lock-free atomic `ToolHandle` so
    in-process kit swaps bump the tool generation and automatically invalidate
    cached Speech/TTS support probes and TTS voice lists without restarting the
    Daemon. `KitUpdater` performs silent background metadata-only checks (90 s
    initial delay plus bounded jitter, 6 h interval; disabled under
    `LINGER_LOCALMODELS_DEV_*`) against signed channel feeds with region-ordered
    npm dist-tag fallback, never auto-downloading or auto-applying without an
    explicit trigger. On apply, it downloads via region-ordered mirrors over
    `netguard`-hardened HTTPS with exact SHA-256 verification, unpacks safely
    with POSIX `0700`/`0600` permissions (Windows owner-only private ACLs) and
    PEP 552 `.pyc` source mtime preservation, runs isolated pre-activation smoke
    checks (`capabilities --json` and `library status --json`), waits only for
    active CLI download/load/unload jobs (`ActiveJobCount`) without disturbing
    active LLM inference leases, persists the verified bundled baseline in
    `<toolsRoot>/bundled.json` (`linger.localmodels-bundled/v1`) before the
    first bundled-to-active swap so restarts, rollbacks, incompatible/corrupt
    `active.json` retirements, and kit GC never lose the baseline, atomically
    updates `active.json`, `computer.json`
    (`computerconfig.UpdateLocalModelsTool`), and `ToolHandle`, runs
    `kit migrate --base-dir <dir> --json`, and verifies live `Library.Refresh`
    — rolling back automatically to the prior kit and recording
    `<version>:<sha256>` in `rejected.json` on genuine live failure (while
    aborting and restoring cleanly without blacklisting when `StopAll` or
    cancellation interrupts activation). The
    owner-only control socket exposes `GET /localmodels/kit-update` and
    `POST /localmodels/kit-update` (`check`, `apply`, `rollback`, `dismiss`),
    and `linger-computer-daemon localmodels update` delegates to a live Daemon
    when reachable or runs standalone when offline. Over the Runner Gateway
    (`internal/daemon/local_models_kit.go`), the Daemon publishes sanitized
    `runner.local_models_kit` status frames (on welcome, immediately on state
    changes, and throttled every 1.5s while downloading) and handles
    owner-verified `execute` `local_models_kit` commands only after
    `runner.welcome.service_features` names `local_models_kit_update`.
  - Stateless `linger-computer-daemon localmodels setup-inspect`,
    `setup-check`, and `prepare` serve pre-enrollment setup. `setup-inspect`
    prefers one `setup inspect --include-models` fork and falls back to
    `setup inspect` plus `library status` plus `stack hardware` on older kits.
    `prepare` downloads and loads under the offline lifecycle lock, waits
    read-only on a pre-existing `operation.sqlite`, never creates that file,
    and refuses with `DAEMON_OWNS_STATE` when `GET /localmodels/owner` reports
    that a live Daemon owns the same state directory. Model-source writes stay
    on `model-source apply`.
  - Otherwise it never chooses a model on its own: it loads only the downloaded
    model a Run names, never downloads a model, and never unloads another one to
    make room. Fit, placement and recommendation come from `localmodels`.
- When `runner.welcome`'s `service_features` includes `local_voice_asr` (the
  Agent Service names it only while `LINGER_LOCAL_SPEECH` is on), it
  runs the parallel `localmodels speech` catalog and sidecar bridge
  (`internal/localmodels/speech.go`, `internal/daemon/local_speech.go`):
  reporting sanitized `runner.local_speech` snapshots (never sending `base_url`
  or `key_file` over the wire), handling `execute:local_speech_action`, and
  relaying `execute:local_asr_transcribe` to the local loopback speech sidecar.
  A download or load is answered once the kit prints its first line; one that
  misses the answer deadline keeps running and is still supervised by tailing
  its JSONL event file directly into the cached snapshot (throttled updates
  with zero mid-flight `status` polls, followed by one final reconciliation
  `Refresh` on process exit). `Tool` invocations also propagate
  `SIMPLEX_REGION` (`cn` or `global` only for an explicit env or `region.json`
  `method: "user"`, otherwise `"auto"`) and `SIMPLEX_REGION_FILE` so a probe or
  fallback cache cannot bypass localmodels probing. `user` does not expire;
  `probe` lasts 6 hours and `fallback` 1 hour. Unknown `region.json` fields
  such as `host_net_fp` are ignored. `SpeechLibrary` serializes `load`, `unload`,
  `configure`, and sidecar startup (`ensureSidecar`), terminates any superseded
  in-flight `load` subprocess, and unloads a previously loaded distinct model
  before loading the next one so switching speech models does not spawn
  duplicate sidecars. When a live Speech or TTS sidecar is reachable over direct
  loopback HTTP (`sidecar_http.go`, discovered from
  `$LOCALMODELS_STATE/runtime-index.json` with fallback to
  `<state>/{speech,tts}/runtime.json` and owner-only `api-key`, enforcing
  fail-closed loopback-only URL validation, `Proxy: nil`, redirect refusal, and
  Bearer auth), `configure`, `unload`, `ShutdownSidecar`, live runtime
  refreshes, and adopted `loading` polls talk directly to the sidecar's
  `/health` and `/v1/{speech,tts}/{status,config,unload,shutdown}` endpoints
  with zero Python forks while preserving full catalog rows and TTS
  `voicesCache`, falling back transparently to the Python CLI when the sidecar
  is stopped, unreachable, or returns an unsupported status code
  (`404`/`405`/`501`/non-JSON). Adopted Speech and TTS downloads read
  `$LOCALMODELS_STATE/{speech,tts}/jobs/*.json` with OS PID identity
  verification (`job_disk.go`) at zero Python forks until the job finishes or
  exits, then run one authoritative `Refresh`.
  A runtime in state `error` has its detail (the kit's `runtime.error`, else a
  generic `RUNTIME_ERROR`) copied onto the active or configured model's
  `error` without changing that model's state, and the first sidecar
  transcription failure of a streak (start failure or 5xx) and the next
  success each publish a fresh snapshot, so Settings shows the failure within
  seconds. If the installed `localmodels` build does not yet support `speech`, it
  reports `available: false` (`SPEECH_UNSUPPORTED`) without affecting LLM
  `local_models`. On Windows it runs `localmodels speech` commands with
  temporary-file output and a private `speech-preload/sitecustomize.py` (plus a
  venv `.pth` when `frontends/speech-sv` exists) so Electron's inherited
  `PreferSystem32Images` policy does not load the older inbox
  `System32\onnxruntime.dll` ahead of `sherpa-onnx`, and sends loopback
  sidecar HTTP requests directly without any ambient proxy.
- When `runner.welcome`'s `service_features` includes `local_voice_tts` (named
  only for Daemons `>= 0.73.0` while `LINGER_LOCAL_SPEECH` is on), it runs the
  parallel `localmodels tts` catalog and loopback synthesis bridge
  (`internal/localmodels/tts.go`, `internal/daemon/local_tts.go`): reporting
  sanitized `runner.local_tts` snapshots (never sending `base_url` or
  `key_file`), handling `execute:local_tts_action`, relaying
  `execute:local_tts_synthesize` (batch WAV), and (from 0.74.0, the first
  release that decodes them) streaming raw mono PCM16 chunks over
  `execute:local_tts_stream` / `local_tts.stream_chunk` /
  `cancel:local_tts_stream` to the loopback `/v1/audio/speech` sidecar
  without logging synthesis input text or instructions. Older `localmodels`
  kits lacking the `tts` subcommand degrade gracefully to `TTS_UNSUPPORTED`.

## Structure

- `local-daemon/` is a Go module. Its `internal/daemon` owns the daemon
  lifecycle; `internal/process`, `internal/provider`, and `internal/workspace`
  contain local execution mechanics; `internal/linger` contains Linger
  transport, identity, process-instance lease, Registration, Context, Local MCP
  Relay, and Local Skill adapters.
- `internal/computercli` implements the control commands over
  `internal/computerconfig` (the config parser and process environment shared
  with the Daemon), `internal/platform/privatefs`, `internal/provider`
  discovery, and `internal/linger/control` (control client and the Daemon
  owner record). It never re-implements a Daemon mechanism.
- `runtime login <type>` opens an installed Runtime on the caller's terminal so
  the user can sign in to it. It reuses the Daemon's discovery, Runtime
  environment and launcher handling, so the user signs in to the process the
  Daemon starts; only `process.PrepareForeground` skips the hidden window.
- Native provider clients live in `internal/provider/native`; process-tree
  helpers live in `internal/process`; runtime-home helpers live in
  `internal/workspace`. Keep tests next to their implementation.
- Context refresh publishes validated input files atomically into a stable
  workspace and never deletes local writable output or a running provider's cwd.
  Every Ensure also creates whichever files of the Context's own `agent/`
  package project (`pyproject.toml` for uv, `package.json` for npm) are
  missing and never replaces one the Agent changed.

- `cmd/linger-computer-launcher` is the stable Windows command: as
  `linger-computer-<environment>.exe` it runs the active bundle's CLI, and as
  `cli/teamhub.exe` the bundled Node TeamHub CLI. `cmd/linger-pi-launcher` is
  the minimal Windows native launcher shipped as `cli/computer-tools/bin/pi.exe`
  that starts the bundled Pi runtime on the sibling bundled Node inside a
  kill-on-close Job Object. `cmd/linger-teamhub-launcher` is the Windows native
  launcher Desktop ships as `dist/teamhub-cli/teamhub.exe`; it runs `teamhub.js`
  on the Desktop bundled Node (or `Linger.exe` with `ELECTRON_RUN_AS_NODE=1`,
  falling back to `LINGER_NODE` or `node` on `PATH` from source) inside a
  kill-on-close Job Object without routing arguments through `cmd.exe`. Both
  `cmd/linger-computer-launcher` and `cmd/linger-teamhub-launcher` also expose
  an internal `--linger-internal-protect-windows-dirs` mode (stdin/stdout JSON
  protocol `linger-win-private-v1`) that delegates directly to
  `internal/platform/privatefs.ValidateOrRepair` so `apps/teamhub-cli` can
  protect Windows private directories without spawning PowerShell. The
  Daemon's Windows-only `platform` subcommand (including persistent NDJSON
  `platform --worker` mode) serves the Windows installer helper (owner-only
  files, `validate-private-path`, `process-snapshot`, process identity, and
  owned-process cleanup) and `apps/teamhub-cli`'s secondary `validate-private-path`
  fallback when `LINGER_COMPUTER_DAEMON` is configured; its Windows-only
  `apply-windows-update <config-json>`
  subcommand (`internal/platform/winupdate`) serves Desktop background
  self-updates by moving its cwd to the config file's folder (Windows
  refuses to rename a directory that is any process's cwd), waiting for the
  exiting Desktop PID, preserving
  `Uninstall Linger.exe` and `resources\stops-services`, swapping `installDir`
  atomically with bounded retries and rollback, updating HKCU `DisplayVersion`
  when `InstallLocation` matches, removing the empty `.Linger-update-*`
  wrapper, and relaunching `Linger.exe` detached with that same folder as
  its cwd; nothing else calls either.
- Chrome invokes `linger-computer-daemon native-messaging` (or the sibling
  `linger-computer native-messaging` launcher) as the Native Messaging host
  `com.heylinger.computer`. Each running Daemon registers its control socket
  and computer identity under `~/.linger/browser-native-hosts/` (using
  `USERPROFILE` on Windows) and writes Chrome's `NativeMessagingHosts`
  manifest (and HKCU registry key on Windows) so multiple local Daemons share
  one Native Messaging host registration.
- `scripts/` builds the development bundle, and `tests/` holds the Vitest
  checks of the bundle tools and the Runner Gateway wire against the Go
  Daemon. Do not add a second Runtime detector, Runtime executor, Gateway
  client, operation ledger, or daemon entrypoint outside `local-daemon/`.
- Add grant, runner-supervision, and other CLI feature directories only when
  their behavior and colocated tests are implemented.
- Keep process entrypoints thin over owning modules. Do not add nested
  export-only barrels.
- Do not use `host`, `runtime host`, or `local host` as names for the Go
  process; use `local-daemon` or Local Computer Daemon.

## Runtime And Safety

- On Windows an npm-launched Runtime starts on the Node the bundle ships in
  `runtime/bin`, so an engine requirement a Runtime declares is independent of
  the Node installed on the machine; the machine's `PATH` stays the user's.
- Background model calls (`execute` `model_invoke`) follow the same model as
  Agent Runs when the Agent Service supplies `model` (Computer `0.62.0` or
  later), passing it explicitly to Codex (`-m` / `--config model=...`), Claude
  (`--model`), Pi (`--model`, keeping `--system-prompt` purely static, injecting
  `response_format: json_schema` via `before_provider_request` for managed local
  `llama.cpp` models, and appending the schema at the end of the user prompt for
  BYOK and `PolyStrata`), and Antigravity (isolated headless `agy`
  `--input-format text|stream-json --output-format stream-json` with native
  `--json-schema`, `--gemini_dir`, a `PreToolUse` hook denying all tools except
  `finish`, and resident `AntigravityModelSessions` reuse for `SessionKey`-scoped
  structured calls), normalizing reasoning effort against that model, sharing a
  stable empty working directory across non-workspace calls, and calling
  `ensureLocalModel` for Pi library models on demand.
- For legacy callers that omit `model`, a Pi background model call runs on
  whatever model Pi's profile selects by default (refused when no library model
  is loaded), and a Codex call runs the model its `config.toml` selects or the
  signed-in account's catalog default when `config.toml` names none. A call the
  provider rejects with `model_not_found` is reported as
  `runtime_incompatible`, not as a transient failure.
- Codex turn cleanup keeps receiving a process's notifications after its
  Operation detaches, so a retried stop sees the turn complete. After an
  invalid-request interrupt rejection the Daemon also accepts an idle status on
  the same thread. Terminal cleanup and process exit checks still apply.

- A Pi assistant message with `stopReason: "aborted"` interrupts the turn.
  A scheduler cancellation resumes the same Run only after the native turn
  stops for that cancellation and cleanup is confirmed. If Pi reports an abort
  while the cancellation RPC is pending, the Daemon gives Pi a bounded grace
  period to report whether the cancellation stopped that turn. An independent Pi
  abort ends the Run as interrupted, including when a yield arrives late, unless
  the managed extension previously reported an unexecutable pre-run or mid-run
  compaction with `abortRequested: true` via `linger.compaction_failure` (then
  the Daemon classifies the abort as `failed` with `context_too_long` /
  `contextWindowExceeded`, while caller/scheduler cancellation still takes
  precedence).
- For every completed Pi assistant turn with usage data, the managed extension
  (`tools/pi-mcp.mjs`) emits fire-and-forget `linger.kv_cache` status telemetry
  and the Daemon logs `pi.turn.kv_cache` (`operation_id`, 0-based `turn_index`,
  `provider`, `model`, `engine` distinguishing `polystrata`, `mlx`, `llama.cpp`, and
  cloud/provider IDs, `input_tokens`, `cache_read_tokens`, `cache_write_tokens`,
  `prompt_tokens`, `output_tokens`, `kv_hit_ratio`, and `deferred_tools_loaded`)
  without mutating prompts, tool declarations, or request routing.
- On Pi, managed loopback MCP servers (including `computer`, which exposes
  `ui_exec` with a compact OS-scoped static stub and `ui_reset`, injecting the
  full `ui_guide` playbook lazily on the first `ui_exec` call) default to
  `exposure: "direct"` and reorder lexicographically at the tail of `tools[]`
  (`applyOrderedActiveTools`), while `--tools` retains `tool_search,mcp__*` for
  deferred-server and rolling-upgrade compatibility and `pi-mcp.mjs` strips
  `tool_search` whenever no deferred server is configured so `WarmupPiPrefix`
  and every turn of a Run declare an identical static tool schema.

- Default tests use deterministic providers and real fixture child processes;
  they never call a live model.
- Process-test watchdogs are harness budgets for loaded developer machines, not
  product startup or shutdown SLAs. Do not add retries or weaken lifecycle,
  process-identity, or cleanup assertions to handle timing variance.
- A wire request never supplies a local path, executable, environment, or
  credential. Resolve canonical workspace grants before invoking an
  installed Runtime provider.
- The `feishu_mail` Computer tool (`localtools.FeishuMail`) runs the owner's
  own lark-cli for TeamHub's Feishu Mail. It finds lark-cli where Runtime
  discovery looks (`provider.ExecutableCandidates`: PATH, `~/.local/bin`,
  `~/.claude/local`, `~/.npm-global/bin`, and `%APPDATA%\npm` on Windows) or
  where its installers put it, and runs
  the native binary beside npm's Node launcher, so Node need not be on a
  short Daemon PATH. A request names only a
  method and an API path under `/open-apis/mail/v1/user_mailboxes/me`, never
  lark-cli's other Feishu scopes. A started login's device code stays in the
  Daemon's memory under the caller's login name, so a restart drops it and
  the owner connects again. Results carry lark-cli's error type, subtype,
  Feishu code, never a decision made from its message; a
  `config` error, a lark-cli never set up with a Feishu app, is
  `not_configured`.
- Do not commit runtime state, PID files, sockets, logs, credentials, or build
  output.
- On macOS, Computer Use enforces window-only per-app approval (`once`, `task`,
  or `always` scopes resolved by TeamHub; protected system privacy apps in
  `permission.ProtectedMacAppBundleIDs` are always denied). `localtools`
  resolves every app-targeted tool call, batch (`run_actions`), and script
  (`run_script`) to its macOS bundle ID (`internal/linger/localtools/cua_app_target.go`),
  fails closed on mixed-app or unresolved targets, and enforces an in-script
  allowlist in `cua_script.go`. Isolated anti-bot browser profiles share the
  virtual bundle ID `com.heylinger.isolated-antibot-browser` (kept in sync with
  `apps/teamhub/internal/permissionreview/card.go`), while everyday Chrome stays
  scoped to `com.google.Chrome` unless an isolated profile `Directory` is
  configured.
- Active macOS Computer Use windows are registered with the bundled
  `LingerWindowShare.app` helper (`apps/desktop/packaging/mac/linger-window-share.swift`),
  supervised by `internal/linger/localtools/window_share_darwin.go` to hold
  native ScreenCaptureKit per-window capture streams (displaying macOS's
  system menu bar screen-sharing indicator with no custom border overlay) and
  report active apps and stop commands to the Desktop purple tray indicator
  (`apps/desktop/src/main/tray.ts`, `tray-icon.ts`, `tray-menu.ts`). The same
  helper binary also exposes a ScreenCaptureKit-free `--query-daemon` JSON-line
  mode used by `internal/linger/localtools/cua_mac_query_darwin.go` (mirrored in
  embedded `mac_cg_query_darwin.swift` for unbundled developer runs, with
  automatic fallback to `/usr/bin/osascript`).
- The bundled sculpted purple `cua-driver` cursor theme lives at
  `apps/computer/assets/cursor-themes/com.heylinger.cursor.purple.cua-theme`
  and is deterministically regenerated via
  `python3 apps/computer/scripts/build-linger-cursor-theme.py --cua-driver <path-to-cua-driver>`.

- `internal/linger/webaccess` owns the local anonymous web-access engine and
  authenticated loopback bridge (`127.0.0.1:0`, bearer token persisted in
  `0600` `<StateDirectory>/runtime/web-access.json` and forwarded to Agent
  Runtime environments as `LINGER_WEB_ACCESS_CONFIG`, with
  `LINGER_WEB_ACCESS_CONFIG/p` in `WSLENV` on Windows):
  - **CH2 (`anonymous_headless` + `multi_engine_search`)**: lazily starts one
    system Chrome/Edge/Chromium in `--headless=new --incognito` on a throwaway
    Snap-safe profile deleted on idle exit or shutdown, serves per-request
    isolated CDP BrowserContexts with separate open (`openSem`) and search
    (`searchSem`, `maxConcurrentSearchPages = 3`) semaphore lanes so
    multi-engine searches never starve page-open requests, blocks every
    intranet, loopback, link-local, ULA, and cloud-IMDS host or redirect via
    CDP `Fetch.enable`, and runs a 2-phase HTTP-first `searchFunnel` (L1 SWR
    cache 3m/15m + singleflight coalescing + per-engine CAPTCHA/error circuit
    breakers with single half-open probes and paced DuckDuckGo concurrency):
    Phase 1 executes local HTTP keyless free sources (`duckduckgo`, `you`) from
    the user's own IP and returns immediately when the quality gate passes
    (zero browser slots); Phase 2 escalates to parallel multi-engine headless
    search (`google`, `bing`, `baidu`, `brave_web`, `sogou`, `yahoo`, `yandex`)
    only when HTTP-first fails or returns insufficient results, merging with
    consensus + RRF ranking, opaque-redirect-safe deduplication, and per-host
    diversity capping (bypassed on `--site`).
  - **CH3 (`anonymous_window`)**: opens a single throwaway zero-CDP real
    desktop browser window (never passing `--remote-debugging-port` or
    `--remote-debugging-pipe`), preflights public redirects before launch,
    reads rendered page/SERP signals through the OS accessibility tree, deletes
    its temporary profile on exit, and fails closed with `desktop_unavailable`
    when no unlocked desktop session exists.
  - **CH4 logged-in zero-CDP window (`POST /v1/web/login-open`,
    `logged_in_window`)**: re-verifies the active `(Human, Agent, eTLD+1)`
    grant directly with TeamHub via the Daemon's trusted `clicredential.Store`
    (never trusting caller-supplied TeamHub URLs and verifying the caller's
    Agent token in constant time), enforces centralized per-site limits
    (`SiteBudgetConfig`: 50 pages/task, 300 pages/day persisted in `0600`
    `<StateDirectory>/runtime/web-site-budgets.json`), serializes reads on the
    persistent zero-CDP `agent-chrome` profile with calm human pacing, NEVER
    passes CDP flags (`--remote-debugging-port`/`--remote-debugging-pipe`), and
    NEVER falls back to CDP when the page requires sign-in, captcha, or is
    unreadable.

## Release Versioning

- A deployment ships the Computer built from its own commit inside the
  node-services image, and a Daemon upgrades whenever its bundle's
  `app-sha256` differs from the Agent's `target_release`. A Daemon
  change therefore needs no version bump to reach Computers.
- Bump `apps/computer/package.json` only when raising the version
  floor or when the Agent Service must tell a release that decodes a new
  optional `runner.welcome` field or a new Agent frame from one that rejects
  it (the Daemon decodes frames strictly and closes the connection on an
  unknown one), or when the Web must tell a release whose CLI has a new
  command from one that lacks it. The package version is the source for the
  bundled CLI and Go Daemon `ReleaseVersion`; it is used for display, the
  floor, those fields and frames, and those CLI commands, never to trigger or
  order upgrades.
- A Daemon can outlive its Agent Service release: a desktop upgrade replaces
  the Daemon while the installed services keep running until the owner
  updates them. A Daemon-to-Agent frame family added within protocol 2 is
  sent only when `runner.welcome`'s `service_features` names it.
- Before reporting a Daemon update as delivered, distinguish an image that
  carries the new build from an existing Computer that has actually upgraded
  (its active bundle's `app-sha256`).

## Verification

- During iteration, run the focused `@linger/computer` test. Before
  delivery, run `make check BASE=<target-branch>` from the repository root; it
  includes `check-computer`. Also run `make check-computer-release` for bundle
  source, package, shared Runtime, or generated Runner Gateway changes. Run `make check-scripts-heavy` only for installer,
  uninstaller, release generator, publish, or image paths;
  ordinary Computer tests, fixtures, documentation, and example configuration
  do not require the full installer lifecycle gate. CI runs
  `make check-computer-go` (the daemon's Go unit tests) when `local-daemon/`
  changes, and `check (computer-go-windows)` builds every daemon package for
  Windows and tests only `cmd/linger-computer-launcher`, `cmd/linger-pi-launcher`, `cmd/linger-teamhub-launcher`, `internal/computercli`,
  `internal/computerconfig`, `internal/localmodels`, and `internal/process`
  there; other packages (`internal/uiruntime`, `internal/provider/native`, and
  so on) are not tested on Windows in CI. The rest of `check-computer` stays
  local. CI does not replace the
  corresponding local verification.
- When installer or lifecycle behavior changes, verify it under a temporary
  HOME (`make check-scripts-heavy`). Preserve install, safety-failure, rollback, and release
  integrity coverage unless an explicit equivalent replacement is documented.
- Go checks for `local-daemon/` must run from that module with focused tests,
  then through `make check-computer`.
